/**
 * One-click AI Pipeline Self-Test — diagnostic only.
 *
 * Probe order (fail-closed):
 *   Endpoint resolution invariant (health = inference = overnight)
 *   → Ollama health → Orthanc health → image fetch
 *   → Direct 1-image /api/generate + /api/chat
 *   → Provider 1-image → CARE 1-image
 *   → only then context / residency / scaling probes
 *
 * Never creates/finalizes clinical reports, never bulk-enqueues.
 */
import { randomUUID } from "node:crypto";
import { db } from "@workspace/db";
import { pacsSettingsTable, radiologyWorklistTable } from "@workspace/db/schema";
import { and, desc, eq, isNotNull, or, sql } from "drizzle-orm";
import {
  buildOllamaChatPayload,
  CANONICAL_LOCAL_CHAT_VISION_MODEL,
  CANONICAL_OLLAMA_ENDPOINT,
  estimateBase64DecodedBytes,
  formatFetchNetworkError,
  generateAiForTask,
  hardenedLocalRequest,
  loadProviderConfig,
  probeOllamaReachable,
  probeOpenAiCompatibleModels,
  resolveOllamaInferenceEndpoint,
  resolveTaskRoute,
} from "@workspace/ai-providers";
import { resolveLocalAiRuntime } from "../aiPipeline/runtimeConfig";
import { resolveComposerRuntime } from "../voiceReportComposer/runtimeConfig";
import { validateOllamaUrl } from "../ssrf/ollamaUrlGuard";
import { composerReadinessSteps } from "./composerReadinessChecks";
import { DRAFT_SAFETY_CLAUSES } from "./draftPromptSafety";
import { orthancAuthHeaders, resolveOrthancBaseFromSources, FILM_SHEET_MAX_SIDE_PX } from "./studyImageFetch";
import {
  chosenInstances,
  planSeriesPick,
  planTopUp,
  remainingInstances,
  type SeriesPick,
} from "./studyImageSelection";
import type { InstanceRef } from "./studySnapshot";
import { logger } from "../logger";
import {
  assertDiagnosticReportPhiSafe,
  buildFullCareStages,
  buildProviderOnlyStages,
  deriveSelfTestFinal,
  parseDraftSections,
  selfTestSafetyContract,
  type PathProbeResult,
  type PipelineStageResult,
  type SelfTestFinal,
} from "./aiPipelineSelfTestLogic";
import {
  classifyContextBudgetCheck,
  estimateVisionPromptTokens,
  maxImagesForContextBudget,
  parseOllamaContextExceeded,
  resolveInteractiveDraftNumCtx,
  visionTokensPerImageForModel,
} from "./contextBudget";
import { OVERNIGHT_NUM_PREDICT_TOKENS } from "./productionVisionPolicy";
import {
  classifyResourceFailure,
  parseGpuOutOfMemory,
} from "./providerResourceErrors";
import {
  fetchOllamaPs,
  formatPsSummary,
  unloadAndWaitUntilAbsent,
  unloadOllamaModel,
  type OllamaPsSnapshot,
} from "./ollamaRunnerDiagnostics";
import {
  isRunnerContamination,
  type RunnerDisposition,
} from "./runnerAbsenceWait";
import {
  decideGpuContextProbeAction,
  formatGpuContextDiagnosticReport,
  GPU_CONTEXT_CLEAN_RUNNER_MATRIX,
  psSummaryOrNull,
  type GpuContextHardStop,
  type GpuContextProbeRow,
} from "./gpuContextCleanRunner";
import { summarizeVisionTokenBudget, suggestDiagnosticNumCtx } from "./visionImageTokens";
import { auditOvernightImageSelection } from "./mriSeriesSelectionDesign";
import { assertEndpointResolutionIdentity } from "./endpointResolutionInvariant";
import { getOvernightVisionInferenceOptions } from "./overnightVisionConfig";

export type SelfTestStepStatus = "pending" | "running" | "pass" | "fail" | "skip";

export interface SelfTestStep {
  id: string;
  group: string;
  name: string;
  status: SelfTestStepStatus;
  detail: string;
  elapsedMs?: number;
}

export interface AiPipelineSelfTestResult {
  id: string;
  status: "queued" | "running" | "completed";
  final: SelfTestFinal;
  summary: string;
  steps: SelfTestStep[];
  probes: PathProbeResult[];
  stagesByProbe: Record<string, PipelineStageResult[]>;
  technical: Record<string, unknown>;
  startedAt: string;
  finishedAt: string | null;
  progressLabel: string;
  safety: ReturnType<typeof selfTestSafetyContract>;
}

type JobRecord = AiPipelineSelfTestResult & { _timer?: ReturnType<typeof setTimeout> };

const JOBS = new Map<string, JobRecord>();
let latestSelfTestId: string | null = null;
const JOB_TTL_MS = 60 * 60 * 1000;
const MAX_JOBS = 20;

/** Short connectivity / residency probe — avoid burning hundreds of output tokens. */
const INFRA_PROBE_PROMPT = [
  "Infrastructure probe only. Look at the supplied medical image(s).",
  'Return ONLY compact JSON, no other text: {"image_visible":true,"modality":"MRI"}',
].join(" ");

/** Same instruction block as POST /api/ai-reporting/draft (production-shaped). */
const DRAFT_PROMPT = [
  "Provide a detailed radiology report based on the supplied imaging.",
  "",
  "=== INSTRUCTION ===",
  "Generate a refined radiology report.",
  "Do NOT use wording from a different modality or body region.",
  DRAFT_SAFETY_CLAUSES,
  "Return ONLY two sections:",
  "FINDINGS: (structured findings)",
  "IMPRESSION: (concise impression)",
  "Do not include any other text or explanations.",
  "",
  "This is a diagnostic self-test. Do not invent patient demographics.",
].join("\n");

/** Cap diagnostic generation — enough for infra JSON sighting with think:false. */
const INFRA_NUM_PREDICT = 256;

function upsertStep(job: JobRecord, step: SelfTestStep): void {
  const idx = job.steps.findIndex((s) => s.id === step.id);
  if (idx >= 0) job.steps[idx] = step;
  else job.steps.push(step);
  job.progressLabel = `${step.group}: ${step.name} — ${step.status}`;
}

function pruneJobs(): void {
  const now = Date.now();
  for (const [id, job] of JOBS) {
    const t = new Date(job.finishedAt ?? job.startedAt).getTime();
    if (now - t > JOB_TTL_MS) JOBS.delete(id);
  }
  while (JOBS.size > MAX_JOBS) {
    const oldest = [...JOBS.entries()].sort(
      (a, b) => new Date(a[1].startedAt).getTime() - new Date(b[1].startedAt).getTime(),
    )[0];
    if (oldest) JOBS.delete(oldest[0]);
    else break;
  }
}

async function resolveOrthancBase(): Promise<string | null> {
  const rows = await db
    .select({ key: pacsSettingsTable.key, value: pacsSettingsTable.value })
    .from(pacsSettingsTable);
  const val = (key: string) => rows.find((r) => r.key === key)?.value ?? null;
  return resolveOrthancBaseFromSources({
    envInternal: process.env.ORTHANC_INTERNAL_URL,
    envPublic: process.env.ORTHANC_URL,
    orthancBaseUrl: val("orthanc_base_url"),
    orthancUrl: val("orthanc_url"),
    orthancDicomWebUrl: val("orthanc_dicomweb_url"),
  });
}

export interface RecentMriStudyOption {
  worklistId: number;
  studyInstanceUid: string;
  modality: string;
  studyDescription: string | null;
  accessionNumber: string | null;
}

/** Admin picker: recent MRI worklist rows (ids only — no patient names). */
export async function listRecentMriStudies(limit = 20): Promise<RecentMriStudyOption[]> {
  const rows = await db
    .select({
      id: radiologyWorklistTable.id,
      studyInstanceUID: radiologyWorklistTable.studyInstanceUID,
      modality: radiologyWorklistTable.modality,
      studyDescription: radiologyWorklistTable.studyDescription,
      accessionNumber: radiologyWorklistTable.accessionNumber,
    })
    .from(radiologyWorklistTable)
    .where(
      and(
        isNotNull(radiologyWorklistTable.studyInstanceUID),
        or(
          sql`upper(${radiologyWorklistTable.modality}) in ('MR','MRI')`,
          sql`upper(coalesce(${radiologyWorklistTable.studyDescription}, '')) like '%MRI%'`,
        ),
      ),
    )
    .orderBy(desc(radiologyWorklistTable.id))
    .limit(Math.min(50, Math.max(1, limit)));

  return rows
    .filter((r) => !!r.studyInstanceUID)
    .map((r) => ({
      worklistId: r.id,
      studyInstanceUid: r.studyInstanceUID!,
      modality: r.modality ?? "MR",
      studyDescription: r.studyDescription ?? null,
      accessionNumber: r.accessionNumber ?? null,
    }));
}

async function pickRecentMri(studyInstanceUid?: string): Promise<{
  worklistId: number;
  studyInstanceUid: string;
  modality: string;
} | null> {
  if (studyInstanceUid?.trim()) {
    const [row] = await db
      .select({
        id: radiologyWorklistTable.id,
        studyInstanceUID: radiologyWorklistTable.studyInstanceUID,
        modality: radiologyWorklistTable.modality,
      })
      .from(radiologyWorklistTable)
      .where(eq(radiologyWorklistTable.studyInstanceUID, studyInstanceUid.trim()))
      .limit(1);
    if (row?.studyInstanceUID) {
      return {
        worklistId: row.id,
        studyInstanceUid: row.studyInstanceUID,
        modality: row.modality ?? "MR",
      };
    }
    // Allow direct Orthanc UID even if not on worklist
    return {
      worklistId: 0,
      studyInstanceUid: studyInstanceUid.trim(),
      modality: "MR",
    };
  }
  const list = await listRecentMriStudies(15);
  const first = list[0];
  if (!first) return null;
  return {
    worklistId: first.worklistId,
    studyInstanceUid: first.studyInstanceUid,
    modality: first.modality,
  };
}

type DcmTag = { Value?: (string | { Alphabetic?: string })[] };
type DcmEntry = Record<string, DcmTag>;

function tagStr(entry: DcmEntry | undefined, tag: string): string {
  const v = entry?.[tag]?.Value?.[0];
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && "Alphabetic" in v) return String(v.Alphabetic ?? "");
  return "";
}

export interface SelectedImageMeta {
  seriesUid: string;
  instanceUid: string;
  seriesDescription: string;
  byteSize: number;
  width: number | null;
  height: number | null;
  selectionReason: string;
  jpegBase64: string;
}

/**
 * Mirror POST /api/ai-reporting/draft image selection — ONE rule with the route,
 * so this instrument cannot report a payload the draft path no longer builds
 * (`planSeriesPick` + `chosenInstances`, representative strategy, maxImages).
 * The film sheets come first, then one frame per ranked sequence, scouts last.
 */
async function fetchDraftShapedImages(
  orthancBase: string,
  studyUid: string,
  maxImages: number,
  modality?: string,
): Promise<{
  ok: boolean;
  seriesCount: number;
  images: SelectedImageMeta[];
  totalImageBytes: number;
  detail: string;
  fetchElapsedMs: number;
  /** Frames that came from an `Electronic film` series. */
  filmSheetsSelected: number;
  seriesForAudit: Array<{
    seriesUid: string;
    seriesNumber: number | null;
    seriesDescription: string | null;
    instanceCount: number;
  }>;
}> {
  const t0 = Date.now();
  const base = orthancBase.replace(/\/$/, "");
  const auth = orthancAuthHeaders();
  const dicomWeb = `${base}/dicom-web`;
  const empty = {
    ok: false,
    seriesCount: 0,
    images: [] as SelectedImageMeta[],
    totalImageBytes: 0,
    detail: "fetch failed",
    fetchElapsedMs: 0,
    filmSheetsSelected: 0,
    seriesForAudit: [] as Array<{
      seriesUid: string;
      seriesNumber: number | null;
      seriesDescription: string | null;
      instanceCount: number;
    }>,
  };

  const seriesResp = await fetch(`${dicomWeb}/studies/${encodeURIComponent(studyUid)}/series`, {
    headers: { ...auth, Accept: "application/json" },
  }).catch(() => null);

  let seriesList: DcmEntry[] = [];
  if (seriesResp?.ok) {
    seriesList = (await seriesResp.json().catch(() => [])) as DcmEntry[];
  } else {
    empty.fetchElapsedMs = Date.now() - t0;
    empty.detail = "DICOMweb series list failed";
    return empty;
  }

  const cap = Math.min(maxImages, 20);

  // Every series is listed once: the audit needs each instance count, and so
  // does the plan (a film's take IS its sheet count).
  type SeriesRow = {
    seriesUid: string;
    seriesNumber: number | null;
    /** Raw (0008,103E). `null` when Orthanc sent none — the audit warns on that. */
    seriesDescription: string | null;
    refs: InstanceRef[];
  };
  const rows: SeriesRow[] = [];

  for (const series of seriesList) {
    const seriesUID = tagStr(series, "0020000E");
    if (!seriesUID) continue;
    const numberRaw = tagStr(series, "00200011");
    const seriesNumber = numberRaw && Number.isFinite(Number(numberRaw)) ? Number(numberRaw) : null;

    const instancesResp = await fetch(
      `${dicomWeb}/studies/${encodeURIComponent(studyUid)}/series/${encodeURIComponent(seriesUID)}/instances`,
      { headers: { ...auth, Accept: "application/json" } },
    ).catch(() => null);
    if (!instancesResp?.ok) continue;
    const instances = (await instancesResp.json().catch(() => [])) as DcmEntry[];

    const refs: InstanceRef[] = instances
      .map((i) => {
        const n = tagStr(i, "00200013");
        return {
          seriesUid: seriesUID,
          sopUid: tagStr(i, "00080018"),
          ...(n && Number.isFinite(Number(n)) ? { instanceNumber: Number(n) } : {}),
        };
      })
      .filter((r) => !!r.sopUid)
      .sort((a, b) => (a.instanceNumber ?? 0) - (b.instanceNumber ?? 0));

    rows.push({
      seriesUid: seriesUID,
      seriesNumber,
      seriesDescription: tagStr(series, "0008103E") || null,
      refs,
    });
  }

  const seriesForAudit = rows.map((r) => ({
    seriesUid: r.seriesUid,
    seriesNumber: r.seriesNumber,
    seriesDescription: r.seriesDescription,
    instanceCount: r.refs.length,
  }));

  const picks = planSeriesPick(
    rows.map((r) => ({
      seriesUid: r.seriesUid,
      seriesNumber: r.seriesNumber,
      seriesDescription: r.seriesDescription,
      instanceCount: r.refs.length,
    })),
    { modality: modality ?? "", maxImages: cap, strategy: "representative" },
  );

  const rowsByUid = new Map(rows.map((r) => [r.seriesUid, r]));
  const images: SelectedImageMeta[] = [];
  let filmSheetsSelected = 0;
  const usedSopUids = new Set<string>();
  const deliveredBySeriesUid: Record<string, number> = {};

  async function pushOne(pick: SeriesPick, inst: InstanceRef, sheetCount: number): Promise<void> {
    const rendered = await fetch(
      `${dicomWeb}/studies/${encodeURIComponent(studyUid)}/series/${encodeURIComponent(pick.seriesUid)}/instances/${encodeURIComponent(inst.sopUid)}/rendered`,
      { headers: { ...auth, Accept: "image/jpeg" } },
    ).catch(() => null);
    if (!rendered?.ok) return;

    try {
      const rawArr = new Uint8Array(await rendered.arrayBuffer());
      let b64: string;
      let byteLen = rawArr.byteLength;
      let width: number | null = null;
      let height: number | null = null;
      try {
        const sharp = (await import("sharp")).default;
        const resized = await sharp(rawArr)
          .resize(
            pick.film
              ? {
                  width: FILM_SHEET_MAX_SIDE_PX,
                  height: FILM_SHEET_MAX_SIDE_PX,
                  fit: "inside",
                  withoutEnlargement: true,
                }
              : { width: 512, withoutEnlargement: true },
          )
          .jpeg({ quality: 80 })
          .toBuffer();
        const meta = await sharp(resized).metadata();
        width = meta.width ?? null;
        height = meta.height ?? null;
        b64 = resized.toString("base64");
        byteLen = resized.byteLength;
      } catch {
        b64 = Buffer.from(rawArr).toString("base64");
      }
      if (pick.film) filmSheetsSelected += 1;
      usedSopUids.add(inst.sopUid);
      deliveredBySeriesUid[pick.seriesUid] = (deliveredBySeriesUid[pick.seriesUid] ?? 0) + 1;
      images.push({
        seriesUid: pick.seriesUid,
        instanceUid: inst.sopUid,
        seriesDescription: (pick.seriesDescription || "series").slice(0, 120),
        byteSize: byteLen,
        width,
        height,
        selectionReason: `${pick.reason} — ${pick.film ? "sheet" : "instance"} ${inst.instanceNumber ?? "?"} of ${sheetCount}`,
        jpegBase64: b64,
      });
    } catch {
      return;
    }
  }

  async function runPass(passPicks: SeriesPick[], secondPass: boolean): Promise<void> {
    for (const pick of passPicks) {
      if (images.length >= cap) break;
      if (pick.take <= 0) continue;
      const row = rowsByUid.get(pick.seriesUid);
      if (!row?.refs.length) continue;
      const chosen = (
        secondPass ? remainingInstances(row.refs, usedSopUids) : chosenInstances(pick, row.refs)
      ).slice(0, cap - images.length);
      for (const inst of chosen) {
        if (images.length >= cap) break;
        await pushOne(pick, inst, row.refs.length);
      }
    }
  }

  await runPass(picks, false);

  // Same fallback the draft route runs: a film sheet that Orthanc will not render
  // must return its frame to the ranked sequences, not shrink the payload. Without
  // this the instrument would report a 6-image selection the real draft never sent.
  const deficit = cap - images.length;
  if (deficit > 0) {
    const remainingBySeriesUid: Record<string, number> = {};
    for (const pick of picks) {
      const left = remainingInstances(rowsByUid.get(pick.seriesUid)?.refs ?? [], usedSopUids).length;
      if (left > 0) remainingBySeriesUid[pick.seriesUid] = left;
    }
    await runPass(planTopUp(picks, { deliveredBySeriesUid, remainingBySeriesUid, deficit }), true);
  }

  const totalImageBytes = images.reduce((a, i) => a + i.byteSize, 0);
  return {
    ok: images.length > 0,
    seriesCount: seriesList.length,
    images,
    totalImageBytes,
    detail: images.length
      ? `selected ${images.length}/${cap} (series available ${seriesList.length}, film sheets ${filmSheetsSelected})`
      : "no rendered images",
    fetchElapsedMs: Date.now() - t0,
    filmSheetsSelected,
    seriesForAudit,
  };
}

async function directGenerate(opts: {
  endpoint: string;
  model: string;
  jpegBase64: string;
}): Promise<{
  ok: boolean;
  httpStatus: number;
  elapsedMs: number;
  responseLength: number;
  requestBodyBytes: number;
  thinkingLength: number;
  finishReason: string | null;
  totalDurationNs: number | null;
  loadDurationNs: number | null;
  promptEvalCount: number | null;
  evalCount: number | null;
  error?: string;
}> {
  const body = {
    model: opts.model,
    prompt: INFRA_PROBE_PROMPT,
    images: [opts.jpegBase64],
    stream: false,
    think: false,
    options: { num_predict: INFRA_NUM_PREDICT },
  };
  const bodyJson = JSON.stringify(body);
  const t0 = Date.now();
  try {
    // SECURITY: Bind to validated IP and reject redirects for infra probe.
    const { response: resp } = await hardenedLocalRequest(`${opts.endpoint.replace(/\/$/, "")}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: bodyJson,
      signal: AbortSignal.timeout(180_000),
    });
    const elapsedMs = Date.now() - t0;
    if (!resp.ok) {
      const detail = await resp.text().catch(() => "");
      return {
        ok: false,
        httpStatus: resp.status,
        elapsedMs,
        responseLength: 0,
        requestBodyBytes: Buffer.byteLength(bodyJson, "utf8"),
        thinkingLength: 0,
        finishReason: null,
        totalDurationNs: null,
        loadDurationNs: null,
        promptEvalCount: null,
        evalCount: null,
        error: `Ollama /api/generate ${resp.status}${detail ? `: ${detail.slice(0, 160)}` : ""}`,
      };
    }
    const data = (await resp.json()) as {
      response?: string;
      thinking?: string;
      done_reason?: string;
      total_duration?: number;
      load_duration?: number;
      prompt_eval_count?: number;
      eval_count?: number;
    };
    const text = (data.response ?? "").trim();
    return {
      ok: text.length > 0,
      httpStatus: resp.status,
      elapsedMs,
      responseLength: text.length,
      requestBodyBytes: Buffer.byteLength(bodyJson, "utf8"),
      thinkingLength: (data.thinking ?? "").length,
      finishReason: data.done_reason ?? null,
      totalDurationNs: typeof data.total_duration === "number" ? data.total_duration : null,
      loadDurationNs: typeof data.load_duration === "number" ? data.load_duration : null,
      promptEvalCount: typeof data.prompt_eval_count === "number" ? data.prompt_eval_count : null,
      evalCount: typeof data.eval_count === "number" ? data.eval_count : null,
    };
  } catch (err) {
    return {
      ok: false,
      httpStatus: 0,
      elapsedMs: Date.now() - t0,
      responseLength: 0,
      requestBodyBytes: Buffer.byteLength(bodyJson, "utf8"),
      thinkingLength: 0,
      finishReason: null,
      totalDurationNs: null,
      loadDurationNs: null,
      promptEvalCount: null,
      evalCount: null,
      error: err instanceof Error
        ? formatFetchNetworkError(err, `${opts.endpoint.replace(/\/$/, "")}/api/generate`).slice(0, 300)
        : String(err).slice(0, 300),
    };
  }
}

/** Production-shaped /api/chat (same payload builder as OllamaProvider + draft path). */
async function directChatProductionShaped(opts: {
  endpoint: string;
  model: string;
  jpegBase64: string;
}): Promise<{
  ok: boolean;
  httpStatus: number;
  elapsedMs: number;
  responseLength: number;
  requestBodyBytes: number;
  thinkSent: boolean;
  thinkValue: boolean | null;
  thinkingLength: number;
  finishReason: string | null;
  totalDurationNs: number | null;
  loadDurationNs: number | null;
  promptEvalCount: number | null;
  evalCount: number | null;
  error?: string;
}> {
  // Draft path sends explicit think:false for qwen3-vl (chain-of-thought must not eat output budget).
  const payload = buildOllamaChatPayload({
    model: opts.model,
    prompt: INFRA_PROBE_PROMPT,
    images: [opts.jpegBase64],
    maxTokens: INFRA_NUM_PREDICT,
    think: false,
  });
  const thinkSent = Object.prototype.hasOwnProperty.call(payload, "think");
  const thinkValue = thinkSent ? Boolean(payload.think) : null;
  const bodyJson = JSON.stringify(payload);
  const t0 = Date.now();
  try {
    // SECURITY: Bind to validated IP and reject redirects for infra probe.
    const { response: resp } = await hardenedLocalRequest(`${opts.endpoint.replace(/\/$/, "")}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: bodyJson,
      signal: AbortSignal.timeout(180_000),
    });
    const elapsedMs = Date.now() - t0;
    if (!resp.ok) {
      const detail = await resp.text().catch(() => "");
      return {
        ok: false,
        httpStatus: resp.status,
        elapsedMs,
        responseLength: 0,
        requestBodyBytes: Buffer.byteLength(bodyJson, "utf8"),
        thinkSent,
        thinkValue,
        thinkingLength: 0,
        finishReason: null,
        totalDurationNs: null,
        loadDurationNs: null,
        promptEvalCount: null,
        evalCount: null,
        error: `Ollama /api/chat ${resp.status}${detail ? `: ${detail.slice(0, 160)}` : ""}`,
      };
    }
    const data = (await resp.json()) as {
      message?: { content?: string; thinking?: string };
      response?: string;
      done_reason?: string;
      total_duration?: number;
      load_duration?: number;
      prompt_eval_count?: number;
      eval_count?: number;
    };
    const text = (data.message?.content ?? data.response ?? "").trim();
    return {
      ok: text.length > 0,
      httpStatus: resp.status,
      elapsedMs,
      responseLength: text.length,
      requestBodyBytes: Buffer.byteLength(bodyJson, "utf8"),
      thinkSent,
      thinkValue,
      thinkingLength: (data.message?.thinking ?? "").length,
      finishReason: data.done_reason ?? null,
      totalDurationNs: typeof data.total_duration === "number" ? data.total_duration : null,
      loadDurationNs: typeof data.load_duration === "number" ? data.load_duration : null,
      promptEvalCount: typeof data.prompt_eval_count === "number" ? data.prompt_eval_count : null,
      evalCount: typeof data.eval_count === "number" ? data.eval_count : null,
    };
  } catch (err) {
    return {
      ok: false,
      httpStatus: 0,
      elapsedMs: Date.now() - t0,
      responseLength: 0,
      requestBodyBytes: Buffer.byteLength(bodyJson, "utf8"),
      thinkSent,
      thinkValue,
      thinkingLength: 0,
      finishReason: null,
      totalDurationNs: null,
      loadDurationNs: null,
      promptEvalCount: null,
      evalCount: null,
      error: err instanceof Error
        ? formatFetchNetworkError(err, `${opts.endpoint.replace(/\/$/, "")}/api/chat`).slice(0, 300)
        : String(err).slice(0, 300),
    };
  }
}

async function runGenerateAiForTaskProbe(opts: {
  label: string;
  model: string;
  endpointUrl: string;
  images: string[];
  imageFetchMs: number;
  imageFetchOk: boolean;
  fullPipeline: boolean;
  /** When undefined, omit num_ctx (legacy draft bug). When set, send options.num_ctx. */
  numCtx?: number | null;
  configuredNumCtx?: number | null;
  /** Use short INFRA_PROBE_PROMPT + tiny num_predict (default true for provider-only). */
  infraPrompt?: boolean;
  /** Capture /api/ps before & after; optional unload before request. */
  captureRunners?: boolean;
  unloadBefore?: boolean;
}): Promise<PathProbeResult> {
  const probeStartedAt = new Date().toISOString();
  const imageBytes = opts.images.reduce((s, i) => s + estimateBase64DecodedBytes(i), 0);
  const useInfra = opts.infraPrompt ?? !opts.fullPipeline;
  const prompt = useInfra ? INFRA_PROBE_PROMPT : DRAFT_PROMPT;
  const estimatedRequestTokens = estimateVisionPromptTokens({
    imageCount: opts.images.length,
    promptLength: prompt.length,
    tokensPerImage: visionTokensPerImageForModel(opts.model),
  });

  if (!opts.imageFetchOk || opts.images.length === 0) {
    const stages = opts.fullPipeline
      ? buildFullCareStages({
          imageFetchOk: false,
          imageFetchMs: opts.imageFetchMs,
          providerReturned: false,
          providerElapsedMs: 0,
          httpStatus: null,
          safeError: "no images",
          parserSuccess: null,
          candidateCount: null,
          jsonParseOk: null,
        })
      : buildProviderOnlyStages({
          imageFetchOk: false,
          imageFetchMs: opts.imageFetchMs,
          providerReturned: false,
          providerElapsedMs: 0,
          httpStatus: null,
          safeError: "no images",
        });
    const probeCompletedAt = new Date().toISOString();
    return {
      label: opts.label,
      pass: false,
      model: opts.model,
      endpoint: opts.endpointUrl,
      imageCount: 0,
      totalImageBytes: 0,
      requestBodyBytes: null,
      elapsedMs: opts.imageFetchMs,
      httpStatus: null,
      responseLength: 0,
      parserSuccess: null,
      candidateCount: null,
      safeError: "image fetch failed",
      stages,
      configuredNumCtx: opts.configuredNumCtx ?? null,
      requestedNumCtx: opts.numCtx ?? null,
      estimatedRequestTokens,
      usableOutput: false,
      timing: {
        probeStartedAt,
        providerRequestStartedAt: null,
        providerCompletedAt: null,
        probeCompletedAt,
      },
    };
  }

  let runnersBefore: OllamaPsSnapshot | null = null;
  let runnersAfter: OllamaPsSnapshot | null = null;
  let runnerClearedBeforeRequest: boolean | null = null;
  let runnerDisposition: RunnerDisposition | null = null;
  let unloadWaitDetail: string | null = null;
  if (opts.captureRunners || opts.unloadBefore) {
    runnersBefore = await fetchOllamaPs(opts.endpointUrl);
  }
  if (opts.unloadBefore) {
    const cleared = await unloadAndWaitUntilAbsent({
      endpointUrl: opts.endpointUrl,
      model: opts.model,
      requestedNumCtx: opts.numCtx ?? null,
    });
    runnerClearedBeforeRequest = cleared.disposition === "absent";
    runnerDisposition = cleared.disposition;
    unloadWaitDetail = cleared.detail;
    runnersBefore = cleared.wait.lastPs;
    if (isRunnerContamination(cleared.disposition)) {
      const probeCompletedAt = new Date().toISOString();
      return {
        label: opts.label,
        pass: false,
        model: opts.model,
        endpoint: opts.endpointUrl,
        imageCount: opts.images.length,
        totalImageBytes: imageBytes,
        requestBodyBytes: null,
        elapsedMs: Date.now() - Date.parse(probeStartedAt),
        httpStatus: null,
        responseLength: 0,
        parserSuccess: null,
        candidateCount: null,
        safeError: `STOP — runner residency invalidates the probe (${cleared.detail})`,
        stages: [],
        configuredNumCtx: opts.configuredNumCtx ?? null,
        requestedNumCtx: opts.numCtx ?? null,
        estimatedRequestTokens,
        usableOutput: false,
        errorCode: "RUNNER_NOT_CLEARED",
        runnerDisposition: cleared.disposition,
        unloadWaitDetail,
        timing: {
          probeStartedAt,
          providerRequestStartedAt: null,
          providerCompletedAt: null,
          probeCompletedAt,
        },
        runnersBefore: runnersBefore ?? undefined,
        runnersAfter: runnersBefore ?? undefined,
        runnerClearedBeforeRequest: false,
      };
    }
  }

  const callOpts: {
    model: string;
    endpointUrl: string;
    numCtx?: number;
    maxTokens?: number;
    think?: boolean;
  } = {
    model: opts.model,
    endpointUrl: opts.endpointUrl,
  };
  if (opts.numCtx != null && Number.isFinite(opts.numCtx)) {
    callOpts.numCtx = Math.floor(opts.numCtx);
  }
  callOpts.think = false;
  if (useInfra) {
    callOpts.maxTokens = INFRA_NUM_PREDICT;
  }

  const providerRequestStartedAt = new Date().toISOString();
  const t0 = Date.now();
  const aiResult = await generateAiForTask(
    "radiology_draft",
    prompt,
    opts.images,
    callOpts,
  );
  const providerCompletedAt = new Date().toISOString();
  const elapsedMs = Date.now() - t0;

  if (opts.captureRunners || opts.unloadBefore) {
    runnersAfter = await fetchOllamaPs(opts.endpointUrl);
  }

  const d = aiResult.diagnostics;
  const providerReturned = aiResult.success;
  const parsed = providerReturned && !useInfra ? parseDraftSections(aiResult.text ?? "") : null;
  const ctxErr = parseOllamaContextExceeded(aiResult.error ?? d?.errorMessage ?? "");
  const gpuErr = parseGpuOutOfMemory(aiResult.error ?? d?.errorMessage ?? "");
  const classified = classifyResourceFailure({
    success: providerReturned,
    httpStatus: d?.httpStatus ?? null,
    errorCode: d?.errorCode ?? (ctxErr ? "CONTEXT_BUDGET_EXCEEDED" : gpuErr ? "GPU_OUT_OF_MEMORY" : null),
    errorMessage: aiResult.error ?? d?.errorMessage ?? null,
    responseLength: d?.responseLength ?? (aiResult.text?.length ?? 0),
    parserSuccess: parsed?.parserSuccess ?? null,
    thinkingLength: d?.thinkingLength ?? null,
    evalCount: d?.ollamaEvalCount ?? null,
    numPredict: callOpts.maxTokens ?? null,
    finishReason: d?.finishReason ?? null,
    // The self-test is meant to be the same resolution path as the draft job, so it has to
    // see the same two counters: without them a probe that filled the window is reported as
    // one that spent its answer budget, and the panel then recommends the wrong fix.
    promptEvalCount: d?.ollamaPromptEvalCount ?? null,
    numCtx: opts.numCtx ?? null,
  });
  const errorCode =
    classified.code === "OK" || classified.code === "UNKNOWN"
      ? d?.errorCode ?? (ctxErr ? "CONTEXT_BUDGET_EXCEEDED" : gpuErr ? "GPU_OUT_OF_MEMORY" : null)
      : classified.code;

  let usableOutput: boolean | null = null;
  if (providerReturned && useInfra) {
    const text = (aiResult.text ?? "").trim();
    usableOutput =
      /"image_visible"\s*:\s*true/i.test(text) ||
      (/image_visible/i.test(text) && text.length > 0) ||
      text.length >= 8;
  } else if (providerReturned && parsed) {
    usableOutput = parsed.parserSuccess && parsed.candidateCount > 0;
  } else {
    usableOutput = false;
  }

  const safeError = providerReturned
    ? null
    : errorCode === "CONTEXT_BUDGET_EXCEEDED"
      ? `CONTEXT_BUDGET_EXCEEDED requestTokens=${d?.ollamaRequestTokens ?? ctxErr?.requestTokens} availableContext=${d?.ollamaAvailableContext ?? ctxErr?.availableContext}`
      : errorCode === "GPU_OUT_OF_MEMORY"
        ? `GPU_OUT_OF_MEMORY ${(aiResult.error ?? d?.errorMessage ?? "").slice(0, 220)}`
        : (d?.errorMessage ?? aiResult.error ?? "provider failed").slice(0, 400);

  const probeCompletedAt = new Date().toISOString();
  const common = {
    model: d?.model ?? opts.model,
    endpoint: d?.resolvedEndpoint ?? opts.endpointUrl,
    imageCount: d?.numberOfImages ?? opts.images.length,
    totalImageBytes: d?.totalImageBytes ?? imageBytes,
    requestBodyBytes: d?.requestBodyBytes ?? null,
    elapsedMs,
    httpStatus: d?.httpStatus ?? (providerReturned ? 200 : 502),
    responseLength: d?.responseLength ?? (aiResult.text?.length ?? 0),
    thinkSent: d?.thinkSent ?? false,
    thinkValue: d?.thinkValue ?? null,
    thinkingLength: d?.thinkingLength ?? null,
    finishReason: d?.finishReason ?? null,
    ollamaTotalDurationNs: d?.ollamaTotalDurationNs ?? null,
    ollamaLoadDurationNs: d?.ollamaLoadDurationNs ?? null,
    ollamaPromptEvalCount: d?.ollamaPromptEvalCount ?? null,
    ollamaEvalCount: d?.ollamaEvalCount ?? null,
    requestNumPredict: callOpts.maxTokens ?? null,
    configuredNumCtx: opts.configuredNumCtx ?? null,
    requestedNumCtx: d?.requestedNumCtx ?? opts.numCtx ?? null,
    ollamaAvailableContext: d?.ollamaAvailableContext ?? ctxErr?.availableContext ?? null,
    ollamaRequestTokens: d?.ollamaRequestTokens ?? ctxErr?.requestTokens ?? null,
    errorCode,
    estimatedRequestTokens,
    usableOutput,
    timing: {
      probeStartedAt,
      providerRequestStartedAt,
      providerCompletedAt,
      probeCompletedAt,
    },
    runnersBefore: runnersBefore ?? undefined,
    runnersAfter: runnersAfter ?? undefined,
    runnerClearedBeforeRequest,
    runnerDisposition,
    unloadWaitDetail,
  };

  if (!opts.fullPipeline) {
    const stages = buildProviderOnlyStages({
      imageFetchOk: true,
      imageFetchMs: opts.imageFetchMs,
      providerReturned,
      providerElapsedMs: elapsedMs,
      httpStatus: d?.httpStatus ?? null,
      safeError,
    });
    return {
      label: opts.label,
      pass: providerReturned && (usableOutput !== false),
      parserSuccess: null,
      candidateCount: null,
      safeError,
      stages,
      ...common,
    };
  }

  const parserSuccess = parsed?.parserSuccess ?? false;
  const candidateCount = parsed?.candidateCount ?? 0;
  const stages = buildFullCareStages({
    imageFetchOk: true,
    imageFetchMs: opts.imageFetchMs,
    providerReturned,
    providerElapsedMs: elapsedMs,
    httpStatus: d?.httpStatus ?? null,
    safeError,
    parserSuccess: providerReturned ? parserSuccess : null,
    candidateCount: providerReturned ? candidateCount : null,
    jsonParseOk: providerReturned ? (parsed?.jsonParseOk ?? null) : null,
  });
  const pass = providerReturned && parserSuccess && candidateCount > 0;
  return {
    label: opts.label,
    pass,
    parserSuccess: providerReturned ? parserSuccess : null,
    candidateCount: providerReturned ? candidateCount : null,
    safeError: pass
      ? null
      : !providerReturned
        ? safeError
        : "parser/final_shape failed — empty or unusable draft sections",
    stages,
    ...common,
  };
}

function probeToStep(probe: PathProbeResult, group: string, id: string, name: string): SelfTestStep {
  const stageHint = probe.stages
    .filter((s) => s.status === "fail")
    .map((s) => `${s.id}: ${s.detail}`)
    .slice(0, 2)
    .join("; ");
  const psBefore = probe.runnersBefore
    ? formatPsSummary(probe.runnersBefore as OllamaPsSnapshot)
    : null;
  const psAfter = probe.runnersAfter
    ? formatPsSummary(probe.runnersAfter as OllamaPsSnapshot)
    : null;
  return {
    id,
    group,
    name,
    status: probe.pass ? "pass" : "fail",
    elapsedMs: probe.elapsedMs,
    detail: [
      probe.pass ? "PASS" : "FAIL",
      probe.errorCode && probe.errorCode !== "OK" ? probe.errorCode : null,
      `images=${probe.imageCount}`,
      `bytes=${probe.totalImageBytes}`,
      probe.requestBodyBytes != null ? `bodyBytes=${probe.requestBodyBytes}` : null,
      `requestedNumCtx=${probe.requestedNumCtx ?? "NOT_SENT"}`,
      probe.estimatedRequestTokens != null ? `estTokens=${probe.estimatedRequestTokens}` : null,
      probe.ollamaRequestTokens != null ? `requestTokens=${probe.ollamaRequestTokens}` : null,
      probe.ollamaAvailableContext != null ? `availableCtx=${probe.ollamaAvailableContext}` : null,
      `HTTP ${probe.httpStatus ?? "?"}`,
      `respLen=${probe.responseLength}`,
      probe.ollamaEvalCount != null ? `eval=${probe.ollamaEvalCount}` : null,
      probe.usableOutput != null ? `usable=${probe.usableOutput}` : null,
      probe.parserSuccess != null ? `parser=${probe.parserSuccess}` : null,
      probe.candidateCount != null ? `candidates=${probe.candidateCount}` : null,
      probe.timing
        ? `t0=${probe.timing.probeStartedAt} req=${probe.timing.providerRequestStartedAt} done=${probe.timing.providerCompletedAt} end=${probe.timing.probeCompletedAt}`
        : null,
      psBefore,
      psAfter,
      probe.safeError,
      stageHint || null,
    ]
      .filter(Boolean)
      .join(" · "),
  };
}

async function runGpuContextMatrixSection(opts: {
  job: JobRecord;
  probes: PathProbeResult[];
  model: string;
  endpoint: string;
  img6: string[];
  fetchElapsedMs: number;
  configuredNumCtx: number;
  worklistId?: number | null;
  modality?: string | null;
}): Promise<{ hardStop: GpuContextHardStop; rows: GpuContextProbeRow[]; report: string }> {
  const { job, probes, model, endpoint, img6 } = opts;
  const gpuRows: GpuContextProbeRow[] = [];
  let gpuHardStop: GpuContextHardStop = "none";
  for (const cell of GPU_CONTEXT_CLEAN_RUNNER_MATRIX) {
    const decision = decideGpuContextProbeAction({
      cell,
      prior: gpuRows,
      availableImageCount: img6.length,
      hardStop: gpuHardStop,
    });
    gpuHardStop = decision.hardStop;
    if (decision.action === "skip") {
      upsertStep(job, {
        id: cell.id,
        group: "GPU/context clean runner",
        name: `${cell.imageCount} img @${cell.numCtx}${cell.optional ? " (optional)" : ""}`,
        status: "skip",
        detail: decision.reason ?? "SKIP",
      });
      gpuRows.push({
        id: cell.id,
        imageCount: cell.imageCount,
        numCtx: cell.numCtx,
        optional: Boolean(cell.optional),
        skipped: true,
        skipReason: decision.reason,
        pass: null,
        httpStatus: null,
        elapsedMs: null,
        estimatedRequestTokens: null,
        ollamaRequestTokens: null,
        ollamaAvailableContext: null,
        errorCode: null,
        gpuOutOfMemory: false,
        contextBudgetExceeded: false,
        outputBudgetExhausted: false,
        responseLength: null,
        parserSuccess: null,
        candidateCount: null,
        usableOutput: null,
        psBefore: null,
        psAfter: null,
        runnerClearedBeforeRequest: null,
        runnerDisposition: null,
      });
      continue;
    }

    upsertStep(job, {
      id: cell.id,
      group: "GPU/context clean runner",
      name: `${cell.imageCount} img @${cell.numCtx}${cell.optional ? " (optional)" : ""}`,
      status: "running",
      detail: "unload → wait /api/ps absent → probe",
    });
    const slice = img6.slice(0, cell.imageCount);
    const est = estimateVisionPromptTokens({
      imageCount: cell.imageCount,
      promptLength: INFRA_PROBE_PROMPT.length,
      tokensPerImage: visionTokensPerImageForModel(model),
    });
    const gp = await runGenerateAiForTaskProbe({
      label: `GPU/context ${cell.imageCount}@${cell.numCtx}`,
      model,
      endpointUrl: endpoint,
      images: slice,
      imageFetchMs: opts.fetchElapsedMs,
      imageFetchOk: true,
      fullPipeline: false,
      numCtx: cell.numCtx,
      configuredNumCtx: opts.configuredNumCtx,
      infraPrompt: true,
      captureRunners: true,
      unloadBefore: true,
    });
    probes.push(gp);
    upsertStep(
      job,
      probeToStep(gp, "GPU/context clean runner", cell.id, `${cell.imageCount} img @${cell.numCtx}`),
    );
    const row: GpuContextProbeRow = {
      id: cell.id,
      imageCount: cell.imageCount,
      numCtx: cell.numCtx,
      optional: Boolean(cell.optional),
      skipped: false,
      skipReason: null,
      pass: gp.pass,
      httpStatus: gp.httpStatus,
      elapsedMs: gp.elapsedMs,
      estimatedRequestTokens: gp.estimatedRequestTokens ?? est,
      ollamaRequestTokens: gp.ollamaRequestTokens ?? null,
      ollamaAvailableContext: gp.ollamaAvailableContext ?? null,
      errorCode: gp.errorCode ?? null,
      gpuOutOfMemory: gp.errorCode === "GPU_OUT_OF_MEMORY",
      contextBudgetExceeded: gp.errorCode === "CONTEXT_BUDGET_EXCEEDED",
      outputBudgetExhausted: gp.errorCode === "OUTPUT_BUDGET_EXHAUSTED",
      responseLength: gp.responseLength,
      parserSuccess: gp.parserSuccess,
      candidateCount: gp.candidateCount,
      usableOutput: gp.usableOutput ?? null,
      psBefore: psSummaryOrNull(gp.runnersBefore as OllamaPsSnapshot | undefined),
      psAfter: psSummaryOrNull(gp.runnersAfter as OllamaPsSnapshot | undefined),
      runnerClearedBeforeRequest: gp.runnerClearedBeforeRequest ?? null,
      runnerDisposition: gp.runnerDisposition ?? null,
    };
    gpuRows.push(row);
    if (gp.errorCode === "GPU_OUT_OF_MEMORY" || gp.errorCode === "RUNNER_NOT_CLEARED") {
      gpuHardStop =
        gp.errorCode === "RUNNER_NOT_CLEARED" ? "runner_not_cleared" : "gpu_out_of_memory";
      try {
        await unloadOllamaModel({ endpointUrl: endpoint, model });
      } catch {
        /* best-effort */
      }
    }
  }

  const report = formatGpuContextDiagnosticReport({
    selfTestId: job.id,
    model,
    endpoint,
    worklistId: opts.worklistId,
    modality: opts.modality,
    availableImageCount: img6.length,
    hardStop: gpuHardStop,
    rows: gpuRows,
    productionDefaultsChanged: false,
  });
  return { hardStop: gpuHardStop, rows: gpuRows, report };
}

/** Assert sequential await: previous probe completed before next started. */
function assertSequentialProbeTimings(probes: PathProbeResult[]): {
  ok: boolean;
  violations: string[];
} {
  const violations: string[] = [];
  for (let i = 1; i < probes.length; i++) {
    const prev = probes[i - 1]!;
    const cur = probes[i]!;
    const prevEnd = prev.timing?.probeCompletedAt;
    const curStart = cur.timing?.probeStartedAt;
    if (!prevEnd || !curStart) continue;
    if (new Date(curStart).getTime() < new Date(prevEnd).getTime()) {
      violations.push(
        `overlap: "${cur.label}" started ${curStart} before "${prev.label}" completed ${prevEnd}`,
      );
    }
  }
  return { ok: violations.length === 0, violations };
}

async function executeSelfTest(
  job: JobRecord,
  opts: { studyInstanceUid?: string; suite?: "full" | "gpu_context" },
): Promise<void> {
  job.status = "running";
  job.final = "RUNNING";
  const technical: Record<string, unknown> = {
    safety: selfTestSafetyContract(),
  };
  const probes: PathProbeResult[] = [];

  try {
    upsertStep(job, {
      id: "runtime",
      group: "Runtime",
      name: "CARE API runtime config",
      status: "running",
      detail: "Resolving…",
    });
    const runtime = await resolveLocalAiRuntime(true);
    const orthancBase = await resolveOrthancBase();
    const taskRoute = await resolveTaskRoute("radiology_draft");
    const prov = await loadProviderConfig(taskRoute?.provider ?? "ollama");
    const model =
      taskRoute?.model ||
      runtime.localChatVisionModel ||
      runtime.modelVision ||
      CANONICAL_LOCAL_CHAT_VISION_MODEL;
    const endpoint = runtime.ollamaBaseUrl || CANONICAL_OLLAMA_ENDPOINT;
    technical.ollamaEndpoint = endpoint;
    technical.model = model;
    technical.orthancEndpoint = orthancBase;
    technical.provider = taskRoute?.provider ?? prov?.provider ?? "ollama";
    technical.taskRoute = taskRoute;
    technical.configuredNumCtx = runtime.ollamaNumCtx;
    technical.draftPathThinkNote =
      "POST /api/ai-reporting/draft now sends explicit options.num_ctx (previously omitted → Ollama ~4096 default).";
    const draftCtxPlan = resolveInteractiveDraftNumCtx({
      configuredNumCtx: runtime.ollamaNumCtx,
      imageCount: 6,
      draftNumCtxOverride: process.env.OLLAMA_DRAFT_NUM_CTX
        ? Number(process.env.OLLAMA_DRAFT_NUM_CTX)
        : null,
    });
    technical.interactiveDraftNumCtxPlan = draftCtxPlan;
    const overnightBudget = maxImagesForContextBudget({
      numCtx: runtime.ollamaNumCtx,
      hardCap: 20,
      // The same reserve the lane caps with, so this readout and the policy below cannot
      // disagree about how many films overnight will send.
      outputReserveTokens: OVERNIGHT_NUM_PREDICT_TOKENS,
      // And the same per-film price, for the same reason: a qwen3-vl sheet costs 4,161
      // tokens, not the 1,076 this readout used to print for every model on the box.
      tokensPerImage: visionTokensPerImageForModel(model),
    });
    technical.overnightImageBudget = {
      ...overnightBudget,
      estimatedTokensIf20: estimateVisionPromptTokens({ imageCount: 20, tokensPerImage: visionTokensPerImageForModel(model) }),
      estimatedTokensAtCap: estimateVisionPromptTokens({ imageCount: overnightBudget.maxImages, tokensPerImage: visionTokensPerImageForModel(model) }),
      note: "Overnight was hard-capped at 20; now capped by context budget to avoid mass abandonments.",
    };
    upsertStep(job, {
      id: "runtime",
      group: "Runtime",
      name: "CARE API runtime config",
      status: endpoint && orthancBase ? "pass" : "fail",
      detail: `Ollama ${endpoint} · model ${model} · Orthanc ${orthancBase ?? "MISSING"} · configuredNumCtx=${runtime.ollamaNumCtx} · draftNumCtx→${draftCtxPlan.requestedNumCtx} · overnightMaxImages→${overnightBudget.maxImages}`,
    });

    // ── Fail-closed: health / inference / overnight must resolve identical endpoint ──
    upsertStep(job, {
      id: "endpoint-invariant",
      group: "Runtime",
      name: "Endpoint resolution invariant",
      status: "running",
      detail: "Comparing health / inference / overnight…",
    });
    const inferenceResolved = await resolveOllamaInferenceEndpoint();
    const overnightVision = await getOvernightVisionInferenceOptions();
    let providerMirrorEndpoint: string | null = null;
    try {
      const { getProviderEndpointUrl } = await import("@workspace/ai-providers");
      providerMirrorEndpoint = (await getProviderEndpointUrl("ollama"))?.replace(/\/$/, "") || null;
    } catch {
      providerMirrorEndpoint = null;
    }
    const endpointInvariant = assertEndpointResolutionIdentity({
      resolvedHealthEndpoint: endpoint,
      resolvedInferenceEndpoint: inferenceResolved.endpointUrl,
      resolvedOvernightEndpoint: overnightVision.endpointUrl,
    });
    const mirrorNorm = providerMirrorEndpoint?.replace(/\/$/, "").toLowerCase() ?? null;
    const clinicNorm = endpoint.replace(/\/$/, "").toLowerCase();
    technical.endpointResolution = {
      resolvedHealthEndpoint: endpoint,
      resolvedInferenceEndpoint: inferenceResolved.endpointUrl,
      resolvedOvernightEndpoint: overnightVision.endpointUrl,
      canonicalClinicEndpoint: endpoint,
      providerMirrorEndpoint,
      effectiveInferenceEndpoint: inferenceResolved.endpointUrl,
      providerMirrorStatus:
        mirrorNorm && mirrorNorm !== clinicNorm ? "STALE MIRROR — ignored" : mirrorNorm ? "in_sync" : "unavailable",
      inferenceSource: inferenceResolved.source,
      rejectedCandidate: inferenceResolved.rejectedCandidate,
      rejectReason: inferenceResolved.rejectReason,
      invariant: endpointInvariant,
    };
    if (!endpointInvariant.ok) {
      upsertStep(job, {
        id: "endpoint-invariant",
        group: "Runtime",
        name: "Endpoint resolution invariant",
        status: "fail",
        detail: `ENDPOINT_RESOLUTION_MISMATCH · health=${endpointInvariant.resolvedHealthEndpoint} · inference=${endpointInvariant.resolvedInferenceEndpoint} · overnight=${endpointInvariant.resolvedOvernightEndpoint}`,
      });
      job.final = "FAIL";
      job.summary =
        "FAIL — ENDPOINT_RESOLUTION_MISMATCH (aborted before image/GPU probes). " +
        `health=${endpointInvariant.resolvedHealthEndpoint} inference=${endpointInvariant.resolvedInferenceEndpoint} overnight=${endpointInvariant.resolvedOvernightEndpoint}`;
      job.technical = technical;
      return;
    }
    upsertStep(job, {
      id: "endpoint-invariant",
      group: "Runtime",
      name: "Endpoint resolution invariant",
      status: "pass",
      detail: `Identical endpoint ${endpoint}`,
    });

    // Provider-aware reachability for the provider the draft route actually
    // uses. The /api/tags check below is Ollama-native and proves nothing about
    // an OpenAI-wire local server, which answers GET <baseURL>/models instead.
    if (technical.provider === "local_openai_compatible") {
      upsertStep(job, {
        id: "routed-provider-health",
        group: "Runtime",
        name: "Routed local provider (OpenAI-wire)",
        status: "running",
        detail: "GET <endpoint>/models…",
      });
      const routedBase = (prov?.endpointUrl ?? "").trim().replace(/\/$/, "");
      // No key is read here: this step only asks whether the server answers.
      const listing = await probeOpenAiCompatibleModels(routedBase, { apiKey: "" });
      const servesModel = listing.models.includes(model);
      technical.routedProviderHealth = {
        endpoint: routedBase || null,
        reachable: listing.reachable,
        httpStatus: listing.httpStatus,
        modelCount: listing.models.length,
        servesRoutedModel: servesModel,
        error: listing.error,
      };
      const status = !routedBase
        ? "fail"
        : listing.reachable
          ? "pass"
          : listing.httpStatus === 401 || listing.httpStatus === 403
            ? "pass"
            : "fail";
      upsertStep(job, {
        id: "routed-provider-health",
        group: "Runtime",
        name: "Routed local provider (OpenAI-wire)",
        status: status as "pass" | "fail",
        detail: !routedBase
          ? "route points at local_openai_compatible but no endpoint URL is saved"
          : !listing.reachable && (listing.httpStatus === 401 || listing.httpStatus === 403)
            ? `alive — GET /models needs a key (${listing.error}); saved key is used by inference`
            : !listing.reachable
              ? `${listing.error} at ${routedBase}/models`
              : servesModel
                ? `${listing.models.length} model(s) served, ${model} present (${listing.latencyMs}ms)`
                : `${listing.models.length} model(s) served, ${model} NOT listed`,
      });
    }

    upsertStep(job, {
      id: "ollama-health",
      group: "Runtime",
      name: "Ollama health",
      status: "running",
      detail: "GET /api/tags…",
    });
    const probeTags = await probeOllamaReachable(endpoint, 6000);
    const hasModel = (probeTags.models ?? []).some(
      (m) => m === model || m.startsWith(`${model}:`) || m.includes("qwen3-vl"),
    );
    technical.qwenInstalled = hasModel;
    upsertStep(job, {
      id: "ollama-health",
      group: "Runtime",
      name: "Ollama health",
      status: probeTags.reachable && hasModel ? "pass" : "fail",
      detail: probeTags.reachable
        ? hasModel
          ? `GET /api/tags OK — ${model} present`
          : `${model} NOT found`
        : probeTags.error ?? "unreachable",
    });

    // ── Report Composer readiness ────────────────────────────────────────────
    // Everything above proves the overnight IMAGE pipeline. The Composer is a
    // different model, timeout and route, and its failure mode is silent — it
    // returns a mechanical draft instead of an error — so a clinic could pass
    // every step above and still read fallback drafts for months.
    //
    // Deliberately placed BEFORE the Orthanc gate below: it needs no images and
    // no PACS, so a clinic with Orthanc down still learns whether its Composer
    // is configured. It reuses the /api/tags listing already fetched, so it adds
    // no request and no GPU time. These steps are advisory — `deriveSelfTestFinal`
    // reads only the named image probes, so a Composer misconfiguration cannot
    // flip the overall verdict.
    const composerRuntime = await resolveComposerRuntime(true);
    let composerRouteProvider: string | null = null;
    let composerRouteModel: string | null = null;
    try {
      // The Model Routing key a text FULL_REPORT compose reads, spelled out rather
      // than taken from `composerTaskKeys("FULL_REPORT", "TEXT_ONLY")`. That function
      // lives in composeEngine, and importing composeEngine pulls every provider
      // adapter into this module's graph — heavier coupling than one routing key is
      // worth, and it broke the closed `@workspace/ai-providers` mock in
      // aiPipelineSelfTest.format.test.ts. reportingAssistant.provider.test.ts pins
      // the function's return value, so the two cannot drift without a red test.
      const route = await resolveTaskRoute("report_composer");
      if (route?.provider?.trim()) {
        composerRouteProvider = route.provider.trim();
        composerRouteModel = (route.model ?? "").trim() || null;
      }
    } catch {
      // Model Routing unreadable: report the clinic default, as composeEngine does.
      composerRouteProvider = null;
    }
    const composerGuard = validateOllamaUrl(composerRuntime.endpoint, composerRuntime.localOnly);
    const composerSteps = composerReadinessSteps({
      routedProvider: composerRouteProvider,
      routedModel: composerRouteModel,
      enabled: composerRuntime.enabled,
      model: composerRuntime.model,
      fallbackModel: composerRuntime.fallbackModel,
      endpoint: composerRuntime.endpoint,
      timeoutMs: composerRuntime.timeoutMs,
      endpointGuardOk: composerGuard.ok,
      endpointGuardReason: composerGuard.ok ? null : composerGuard.reason,
      reachable: probeTags.reachable,
      installedModels: probeTags.models ?? [],
      probeError: probeTags.error ?? null,
    });
    for (const step of composerSteps) upsertStep(job, step);
    technical.composerReadiness = {
      routedProvider: composerRouteProvider,
      routedModel: composerRouteModel,
      model: composerRuntime.model || null,
      fallbackModel: composerRuntime.fallbackModel,
      endpoint: composerRuntime.endpoint,
      endpointSource: composerRuntime.endpointSource,
      timeoutSeconds: Math.round(composerRuntime.timeoutMs / 1000),
      numCtx: composerRuntime.numCtx,
      localOnly: composerRuntime.localOnly,
      enabled: composerRuntime.enabled,
      endpointGuardOk: composerGuard.ok,
      installedComposerModel: composerSteps.find((s) => s.id === "composer-model-installed")?.status ?? null,
    };

    upsertStep(job, {
      id: "orthanc-health",
      group: "Runtime",
      name: "Orthanc health",
      status: "running",
      detail: "GET /system…",
    });
    let orthancOk = false;
    if (orthancBase) {
      const sys = await fetch(`${orthancBase.replace(/\/$/, "")}/system`, {
        headers: { ...orthancAuthHeaders(), Accept: "application/json" },
        signal: AbortSignal.timeout(8000),
      }).catch(() => null);
      orthancOk = Boolean(sys?.ok);
      technical.orthancSystemHttp = sys?.status ?? 0;
    }
    upsertStep(job, {
      id: "orthanc-health",
      group: "Runtime",
      name: "Orthanc health",
      status: orthancOk ? "pass" : "fail",
      detail: orthancOk ? `GET /system ${technical.orthancSystemHttp}` : "failed",
    });

    if (!orthancOk || !orthancBase) {
      job.final = "FAIL";
      job.summary = "FAIL — Orthanc unreachable";
      return;
    }

    const study = await pickRecentMri(opts.studyInstanceUid);
    if (!study) {
      upsertStep(job, {
        id: "mri-study",
        group: "Image path",
        name: "MRI study found",
        status: "fail",
        detail: "Could not run image test — no eligible MRI found.",
      });
      const derived = deriveSelfTestFinal({
        noMri: true,
        directGeneratePass: null,
        directChatPass: null,
        providerOnly1Pass: null,
        providerOnly6Pass: null,
        fullCare1Pass: null,
        fullCare6Pass: null,
      });
      job.final = derived.final;
      job.summary = derived.summary;
      return;
    }
    technical.worklistId = study.worklistId;
    technical.studyInstanceUid = study.studyInstanceUid;
    technical.modality = study.modality;
    upsertStep(job, {
      id: "mri-study",
      group: "Image path",
      name: "MRI study found",
      status: "pass",
      detail: `worklist #${study.worklistId || "n/a"} · ${study.modality}`,
    });

    upsertStep(job, {
      id: "image-fetch",
      group: "Image path",
      name: "Draft-shaped image selection",
      status: "running",
      detail: "Fetching the Electronic film, then one frame per ranked sequence (up to 6)…",
    });
    const fetched = await fetchDraftShapedImages(
      orthancBase,
      study.studyInstanceUid,
      6,
      study.modality,
    );
    const visionTokenSummary = summarizeVisionTokenBudget({
      imageCount: fetched.images.length,
      dimensions: fetched.images.map((i) => ({
        width: i.width,
        height: i.height,
        byteSize: i.byteSize,
      })),
    });
    technical.imageSelection = {
      seriesCount: fetched.seriesCount,
      selectedCount: fetched.images.length,
      filmSheetsSelected: fetched.filmSheetsSelected,
      totalImageBytes: fetched.totalImageBytes,
      perImageByteSizes: fetched.images.map((i) => i.byteSize),
      perImageDimensions: fetched.images.map((i) => ({
        width: i.width,
        height: i.height,
        bytes: i.byteSize,
        seriesDescription: i.seriesDescription,
      })),
      seriesDescriptions: fetched.images.map((i) => i.seriesDescription),
      selectionReasons: fetched.images.map((i) => i.selectionReason),
      seriesUids: fetched.images.map((i) => i.seriesUid),
      instanceUids: fetched.images.map((i) => i.instanceUid),
      fetchElapsedMs: fetched.fetchElapsedMs,
      detail: fetched.detail,
      visionTokenSummary,
      note: "JPEG byte size is not the context budget; see visionTokenSummary.",
    };
    technical.overnightSelectionAudit = auditOvernightImageSelection({
      modality: study.modality,
      contextBudgetMaxImages: overnightBudget.maxImages,
      series: fetched.seriesForAudit,
    });
    technical.productionDefaultsUnchanged = {
      interactiveDraftStillPrefers8192: true,
      overnightConfiguredNumCtx: runtime.ollamaNumCtx,
      numCtx16384NotForcedAsFix: true,
      note: "Do NOT treat a single 16384 PASS after 8192 OOM as proof that 16384 is the correct default.",
    };
    upsertStep(job, {
      id: "image-fetch",
      group: "Image path",
      name: "Draft-shaped image selection",
      status: fetched.ok ? "pass" : "fail",
      detail: fetched.ok
        ? `${fetched.images.length} images (${fetched.filmSheetsSelected} film sheet(s)) · ${Math.round(fetched.totalImageBytes / 1024)} KB total · dims ${fetched.images
            .map((i) => `${i.width ?? "?"}x${i.height ?? "?"}`)
            .join(",")} · estTokens≈${visionTokenSummary.empiricalEstimateTokens} · ${fetched.seriesCount} series`
        : fetched.detail,
      elapsedMs: fetched.fetchElapsedMs,
    });
    if (!fetched.ok) {
      job.final = "FAIL";
      job.summary = "FAIL — could not fetch rendered MRI JPEG(s)";
      return;
    }

    const img1 = [fetched.images[0]!.jpegBase64];
    const img6 = fetched.images.map((i) => i.jpegBase64);
    const bytes1 = fetched.images[0]!.byteSize;

    const baselinePs = await fetchOllamaPs(endpoint);
    technical.ollamaPsBaseline = baselinePs;
    upsertStep(job, {
      id: "ollama-ps-baseline",
      group: "Runtime",
      name: "Ollama /api/ps baseline",
      status: baselinePs.ok ? "pass" : "fail",
      detail: formatPsSummary(baselinePs),
    });

    // Operator path: GPU/context clean-runner only (paste report back for review).
    if (opts.suite === "gpu_context") {
      const { hardStop, rows, report } = await runGpuContextMatrixSection({
        job,
        probes,
        model,
        endpoint,
        img6,
        fetchElapsedMs: fetched.fetchElapsedMs,
        configuredNumCtx: runtime.ollamaNumCtx,
        worklistId: study.worklistId,
        modality: study.modality,
      });
      technical.gpuContextCleanRunner = {
        matrix: GPU_CONTEXT_CLEAN_RUNNER_MATRIX,
        results: rows,
        hardStop,
        productionDefaultsChanged: false,
        report,
      };
      technical.suite = "gpu_context";
      technical.productionDefaultsUnchanged = {
        ...((technical.productionDefaultsUnchanged as object) ?? {}),
        gpuContextSuiteOnly: true,
      };
      const anyPass = rows.some((r) => !r.skipped && r.pass);
      const anyOom = rows.some((r) => r.gpuOutOfMemory);
      const anyCtx = rows.some((r) => r.contextBudgetExceeded);
      job.final = anyOom || hardStop !== "none" ? "PARTIAL" : anyPass ? "PASS" : "FAIL";
      job.summary = `GPU/context clean runner · hardStop=${hardStop} · OOM=${anyOom} · CTX=${anyCtx} · productionDefaultsChanged=false`;
      return;
    }

    // A. Direct /api/generate 1 image
    upsertStep(job, {
      id: "direct-generate",
      group: "Direct Ollama",
      name: "/api/generate 1 image",
      status: "running",
      detail: "…",
    });
    const genStarted = new Date().toISOString();
    const gen = await directGenerate({ endpoint, model, jpegBase64: img1[0]! });
    const genDone = new Date().toISOString();
    const genProbe: PathProbeResult = {
      label: "Direct /api/generate 1 image",
      pass: gen.ok,
      model,
      endpoint,
      imageCount: 1,
      totalImageBytes: bytes1,
      requestBodyBytes: gen.requestBodyBytes,
      elapsedMs: gen.elapsedMs,
      httpStatus: gen.httpStatus,
      responseLength: gen.responseLength,
      parserSuccess: null,
      candidateCount: null,
      safeError: gen.error ?? null,
      stages: [],
      thinkSent: true,
      thinkValue: false,
      thinkingLength: gen.thinkingLength,
      finishReason: gen.finishReason,
      ollamaTotalDurationNs: gen.totalDurationNs,
      ollamaLoadDurationNs: gen.loadDurationNs,
      ollamaPromptEvalCount: gen.promptEvalCount,
      ollamaEvalCount: gen.evalCount,
      usableOutput: gen.ok,
      requestNumPredict: INFRA_NUM_PREDICT,
      timing: {
        probeStartedAt: genStarted,
        providerRequestStartedAt: genStarted,
        providerCompletedAt: genDone,
        probeCompletedAt: genDone,
      },
    };
    probes.push(genProbe);
    upsertStep(job, probeToStep(genProbe, "Direct Ollama", "direct-generate", "/api/generate 1 image"));

    // B. Direct /api/chat production-shaped (think:false — matches draft path)
    upsertStep(job, {
      id: "direct-chat",
      group: "Direct Ollama",
      name: "/api/chat 1 image (think:false)",
      status: "running",
      detail: "…",
    });
    const chatStarted = new Date().toISOString();
    const chat = await directChatProductionShaped({
      endpoint,
      model,
      jpegBase64: img1[0]!,
    });
    const chatDone = new Date().toISOString();
    const chatProbe: PathProbeResult = {
      label: "Direct /api/chat 1 image (think:false)",
      pass: chat.ok,
      model,
      endpoint,
      imageCount: 1,
      totalImageBytes: bytes1,
      requestBodyBytes: chat.requestBodyBytes,
      elapsedMs: chat.elapsedMs,
      httpStatus: chat.httpStatus,
      responseLength: chat.responseLength,
      parserSuccess: null,
      candidateCount: null,
      safeError: chat.error ?? null,
      stages: [],
      thinkSent: chat.thinkSent,
      thinkValue: chat.thinkValue,
      thinkingLength: chat.thinkingLength,
      finishReason: chat.finishReason,
      ollamaTotalDurationNs: chat.totalDurationNs,
      ollamaLoadDurationNs: chat.loadDurationNs,
      ollamaPromptEvalCount: chat.promptEvalCount,
      ollamaEvalCount: chat.evalCount,
      usableOutput: chat.ok,
      requestNumPredict: INFRA_NUM_PREDICT,
      timing: {
        probeStartedAt: chatStarted,
        providerRequestStartedAt: chatStarted,
        providerCompletedAt: chatDone,
        probeCompletedAt: chatDone,
      },
    };
    probes.push(chatProbe);
    upsertStep(
      job,
      probeToStep(chatProbe, "Direct Ollama", "direct-chat", "/api/chat 1 image (think:false)"),
    );
    technical.thinkBehavior = {
      draftPathSendsThinkFalse: true,
      directGenerateSentThinkFalse: true,
      directGenerateThinkingLength: gen.thinkingLength,
      directChatThinkSent: chat.thinkSent,
      directChatThinkValue: chat.thinkValue,
      directChatThinkingLength: chat.thinkingLength,
      infraNumPredict: INFRA_NUM_PREDICT,
      note:
        "Draft + self-test send think:false on /api/chat. OUTPUT_BUDGET_EXHAUSTED when eval hits num_predict with empty content.",
    };

    // C. Provider-only 1 image (production-shaped num_ctx) — infra prompt
    const prod1Ctx = resolveInteractiveDraftNumCtx({
      configuredNumCtx: runtime.ollamaNumCtx,
      imageCount: 1,
      draftNumCtxOverride: process.env.OLLAMA_DRAFT_NUM_CTX
        ? Number(process.env.OLLAMA_DRAFT_NUM_CTX)
        : null,
    });
    upsertStep(job, {
      id: "provider-1",
      group: "Provider-only",
      name: "generateAiForTask 1 image",
      status: "running",
      detail: "…",
    });
    const p1 = await runGenerateAiForTaskProbe({
      label: "Provider-only 1 image",
      model,
      endpointUrl: endpoint,
      images: img1,
      imageFetchMs: fetched.fetchElapsedMs,
      imageFetchOk: true,
      fullPipeline: false,
      numCtx: prod1Ctx.requestedNumCtx,
      configuredNumCtx: runtime.ollamaNumCtx,
      infraPrompt: true,
      captureRunners: true,
    });
    probes.push(p1);
    upsertStep(job, probeToStep(p1, "Provider-only", "provider-1", "generateAiForTask 1 image"));

    let gpuOomSeen = p1.errorCode === "GPU_OUT_OF_MEMORY";

    // CARE 1-image — before any multi-image / context / residency scaling probes
    upsertStep(job, {
      id: "full-1",
      group: "Full CARE pipeline",
      name: "draft path 1 image",
      status: "running",
      detail: "…",
    });
    const f1 = await runGenerateAiForTaskProbe({
      label: "Full CARE pipeline 1 image",
      model,
      endpointUrl: endpoint,
      images: img1,
      imageFetchMs: fetched.fetchElapsedMs,
      imageFetchOk: true,
      fullPipeline: true,
      numCtx: prod1Ctx.requestedNumCtx,
      configuredNumCtx: runtime.ollamaNumCtx,
      infraPrompt: false,
      captureRunners: true,
      unloadBefore: true,
    });
    probes.push(f1);
    upsertStep(job, probeToStep(f1, "Full CARE pipeline", "full-1", "draft path 1 image"));
    gpuOomSeen = gpuOomSeen || f1.errorCode === "GPU_OUT_OF_MEMORY";

    // D. Provider-only up to 6 — LEGACY (num_ctx NOT sent) to prove CONTEXT_BUDGET_EXCEEDED
    upsertStep(job, {
      id: "provider-6-legacy",
      group: "Context probes",
      name: `6 images num_ctx=NOT_SENT (legacy)`,
      status: "running",
      detail: "…",
    });
    const p6legacy = await runGenerateAiForTaskProbe({
      label: "Provider-only 6 images num_ctx=NOT_SENT",
      model,
      endpointUrl: endpoint,
      images: img6,
      imageFetchMs: fetched.fetchElapsedMs,
      imageFetchOk: true,
      fullPipeline: false,
      numCtx: null,
      configuredNumCtx: runtime.ollamaNumCtx,
      infraPrompt: true,
      captureRunners: true,
    });
    probes.push(p6legacy);
    upsertStep(
      job,
      probeToStep(p6legacy, "Context probes", "provider-6-legacy", "6 images num_ctx=NOT_SENT (legacy)"),
    );
    gpuOomSeen = gpuOomSeen || p6legacy.errorCode === "GPU_OUT_OF_MEMORY";

    // ── GPU/CONTEXT CLEAN-RUNNER MATRIX (diagnostic only; no production default changes) ──
    const {
      hardStop: gpuHardStop,
      rows: gpuRows,
      report: gpuReport,
    } = await runGpuContextMatrixSection({
      job,
      probes,
      model,
      endpoint,
      img6,
      fetchElapsedMs: fetched.fetchElapsedMs,
      configuredNumCtx: runtime.ollamaNumCtx,
      worklistId: study.worklistId,
      modality: study.modality,
    });
    technical.gpuContextCleanRunner = {
      matrix: GPU_CONTEXT_CLEAN_RUNNER_MATRIX,
      results: gpuRows,
      hardStop: gpuHardStop,
      productionDefaultsChanged: false,
      report: gpuReport,
    };
    technical.cleanIsolatedContextProof = {
      results: gpuRows,
      productionDefaultChanged: false,
      note: "Replaced by GPU/context clean runner matrix — diagnostic only.",
    };
    technical.ctx8192Vs16384 = {
      hypothesis:
        "Clean unload→ps-absent probes isolate residency vs true OOM. Do not treat 16384 PASS as a production default.",
      cleanMatrix: gpuRows,
      productionDefaultChanged: false,
    };

    const p68192 = probes.find((p) => p.label.includes("6@8192") || (p.label.includes("num_ctx=8192") && p.imageCount === 6));
    const p616384 = probes.find((p) => p.label.includes("6@16384") || (p.label.includes("num_ctx=16384") && p.imageCount === 6));

    // ── Image-count scaling bench kept light (same MRI) — still unload between ──
    const scaleCounts = [1, 2, 3, 4, 6].filter((n) => n <= img6.length);
    const scalingResults: Array<Record<string, unknown>> = [];
    let scalingStoppedForOom = gpuHardStop === "gpu_out_of_memory";

    for (const n of scaleCounts) {
      if (scalingStoppedForOom) {
        upsertStep(job, {
          id: `scale-${n}`,
          group: "Scaling bench",
          name: `${n} images`,
          status: "skip",
          detail: "SKIP — prior GPU_OUT_OF_MEMORY; refused to enlarge further",
        });
        scalingResults.push({ imageCount: n, skipped: true, reason: "GPU_OUT_OF_MEMORY" });
        continue;
      }

      const slice = img6.slice(0, n);
      const est = estimateVisionPromptTokens({
        imageCount: n,
        promptLength: INFRA_PROBE_PROMPT.length,
        tokensPerImage: visionTokensPerImageForModel(model),
      });
      const numCtx = suggestDiagnosticNumCtx(est);
      upsertStep(job, {
        id: `scale-${n}`,
        group: "Scaling bench",
        name: `${n} images (num_ctx=${numCtx})`,
        status: "running",
        detail: `estTokens≈${est} · unload → ps absent before request`,
      });
      const sp = await runGenerateAiForTaskProbe({
        label: `Scaling bench ${n} images`,
        model,
        endpointUrl: endpoint,
        images: slice,
        imageFetchMs: fetched.fetchElapsedMs,
        imageFetchOk: true,
        fullPipeline: false,
        numCtx,
        configuredNumCtx: runtime.ollamaNumCtx,
        infraPrompt: true,
        captureRunners: true,
        unloadBefore: true,
      });
      probes.push(sp);
      upsertStep(
        job,
        probeToStep(sp, "Scaling bench", `scale-${n}`, `${n} images (num_ctx=${numCtx})`),
      );
      scalingResults.push({
        imageCount: n,
        imageBytes: slice.reduce((s, b) => s + estimateBase64DecodedBytes(b), 0),
        estimatedRequestTokens: est,
        requestedNumCtx: numCtx,
        httpStatus: sp.httpStatus,
        elapsedMs: sp.elapsedMs,
        promptEvalCount: sp.ollamaPromptEvalCount,
        evalCount: sp.ollamaEvalCount,
        thinkingLength: sp.thinkingLength,
        candidateCount: sp.candidateCount,
        cudaOom: sp.errorCode === "GPU_OUT_OF_MEMORY",
        contextExceeded: sp.errorCode === "CONTEXT_BUDGET_EXCEEDED",
        errorCode: sp.errorCode,
        usableOutput: sp.usableOutput,
        dimensions: fetched.images.slice(0, n).map((i) => `${i.width ?? "?"}x${i.height ?? "?"}`),
      });
      if (sp.errorCode === "GPU_OUT_OF_MEMORY" || sp.errorCode === "RUNNER_NOT_CLEARED") {
        scalingStoppedForOom = true;
        await unloadOllamaModel({ endpointUrl: endpoint, model });
      }
    }
    technical.imageCountScalingBench = {
      results: scalingResults,
      stoppedForGpuOom: scalingStoppedForOom,
      note: "Diagnostic only; does not change production defaults.",
    };

    // ── PRODUCTION AUTO POLICY — exact overnight worker policy right now ──
    upsertStep(job, {
      id: "production-auto-policy",
      group: "Production Auto Policy",
      name: "overnight-identical policy probe",
      status: "running",
      detail: "resolveProductionOvernightVisionPolicy → preflight → gateway",
    });
    const { preflightReduceImagesForContext } = await import("./productionVisionPolicy");
    const { gatewayInferenceProvider } = await import("./gatewayInferenceProvider");
    const overnight = await getOvernightVisionInferenceOptions(true);
    const policy = overnight.policy;
    technical.productionAutoPolicyResolved = {
      model: policy.model,
      endpointUrl: policy.endpointUrl,
      numCtx: policy.numCtx,
      numCtxSource: policy.numCtxSource,
      maxImages: policy.maxImages,
      imageCapReason: policy.imageCapReason,
      safeMode: policy.safeMode,
      overnightPaused: policy.overnightPaused,
      reason: policy.reason,
      configuredNumCtx: policy.configuredNumCtx,
    };
    let prodPolicyPass = false;
    let prodPolicyDetail = "";
    if (policy.overnightPaused) {
      prodPolicyDetail = `SKIPPED — overnight paused: ${policy.pauseReason}`;
      upsertStep(job, {
        id: "production-auto-policy",
        group: "Production Auto Policy",
        name: "overnight-identical policy probe",
        status: "skip",
        detail: prodPolicyDetail,
      });
    } else {
      await unloadOllamaModel({ endpointUrl: policy.endpointUrl, model: policy.model });
      const psBefore = await fetchOllamaPs(policy.endpointUrl);
      let selected = fetched.images.slice(0, policy.maxImages);
      const pre = preflightReduceImagesForContext({
        requestedImages: selected.length,
        numCtx: policy.numCtx,
        promptLength: 3500,
        outputReserveTokens: policy.maxTokens,
        tokensPerImage: policy.tokensPerImage,
      });
      selected = selected.slice(0, pre.selectedImages);
      const anchors = selected.map((img, idx) => ({
        seriesUid: img.seriesUid,
        sopUid: img.instanceUid,
        frameNumber: 1,
        imageData: img.jpegBase64,
      }));
      const tProd0 = Date.now();
      const out = await gatewayInferenceProvider.infer({
        studyInstanceUid: study.studyInstanceUid,
        modality: study.modality,
        imageAnchors: anchors.map(({ seriesUid, sopUid, frameNumber }) => ({
          seriesUid,
          sopUid,
          frameNumber,
        })),
        images: anchors,
        // No `imageConsent`: an operator running a self-test is checking the
        // pipeline, not authorising this patient's frames for a cloud provider.
        // The run's own audit row is stamped with its timestamp, so the caller is
        // identified by kind rather than by a fabricated id.
        jobReference: "ai_self_test",
      });
      const elapsed = Date.now() - tProd0;
      const psAfter = await fetchOllamaPs(policy.endpointUrl);
      const candidates = out.draft.findings.length + out.draft.impression.length;
      const resourceFail = out.provenance.resourceFailureCode ?? null;
      prodPolicyPass = !resourceFail && candidates > 0;
      prodPolicyDetail = [
        prodPolicyPass ? "PASS" : "FAIL",
        `model=${policy.model}`,
        `num_ctx=${policy.numCtx}`,
        `requestedImages=${fetched.images.length}`,
        `selectedImages=${selected.length}`,
        `preflight=${pre.reasonForReduction ?? "none"}`,
        `resource=${resourceFail ?? "none"}`,
        `findings=${out.draft.findings.length}`,
        `impression=${out.draft.impression.length}`,
        `candidates=${candidates}`,
        `elapsedMs=${elapsed}`,
        formatPsSummary(psBefore),
        formatPsSummary(psAfter),
      ].join(" · ");
      technical.productionAutoPolicyResult = {
        pass: prodPolicyPass,
        requestedImages: fetched.images.length,
        selectedImages: selected.length,
        preflight: pre,
        resourceFailureCode: resourceFail,
        findingCount: out.draft.findings.length,
        impressionCount: out.draft.impression.length,
        candidateCount: candidates,
        elapsedMs: elapsed,
        degraded: out.provenance.degraded,
        detail: out.provenance.detail,
        runnersBefore: psBefore,
        runnersAfter: psAfter,
      };
      probes.push({
        label: "PRODUCTION AUTO POLICY",
        pass: prodPolicyPass,
        model: policy.model,
        endpoint: policy.endpointUrl,
        imageCount: selected.length,
        totalImageBytes: selected.reduce((s, i) => s + i.byteSize, 0),
        requestBodyBytes: null,
        elapsedMs: elapsed,
        httpStatus: out.provenance.httpStatus ?? (prodPolicyPass ? 200 : 502),
        responseLength: JSON.stringify(out.draft).length,
        parserSuccess: candidates > 0,
        candidateCount: candidates,
        safeError: resourceFail ? `${resourceFail}: ${out.provenance.detail}` : null,
        stages: [],
        errorCode: resourceFail,
        requestedNumCtx: policy.numCtx,
        configuredNumCtx: policy.configuredNumCtx,
        usableOutput: candidates > 0,
        runnersBefore: psBefore,
        runnersAfter: psAfter,
      });
      upsertStep(job, {
        id: "production-auto-policy",
        group: "Production Auto Policy",
        name: "overnight-identical policy probe",
        status: prodPolicyPass ? "pass" : "fail",
        detail: prodPolicyDetail,
        elapsedMs: elapsed,
      });
    }

    const prod6Ctx = resolveInteractiveDraftNumCtx({
      configuredNumCtx: runtime.ollamaNumCtx,
      imageCount: img6.length,
      draftNumCtxOverride: process.env.OLLAMA_DRAFT_NUM_CTX
        ? Number(process.env.OLLAMA_DRAFT_NUM_CTX)
        : null,
    });

    // G. Provider-only 6 with production draft num_ctx (skip if unrecovered OOM)
    let p6: PathProbeResult;
    if (scalingStoppedForOom || gpuHardStop === "gpu_out_of_memory" || gpuHardStop === "runner_not_cleared") {
      p6 = {
        label: `Provider-only ${img6.length} images (production draft num_ctx)`,
        pass: false,
        model,
        endpoint,
        imageCount: img6.length,
        totalImageBytes: fetched.totalImageBytes,
        requestBodyBytes: null,
        elapsedMs: 0,
        httpStatus: null,
        responseLength: 0,
        parserSuccess: null,
        candidateCount: null,
        safeError:
          gpuHardStop === "runner_not_cleared"
            ? "SKIPPED — the clean-runner leg never got an absent runner, so this probe was refused rather than run on top of a resident KV cache"
            : "SKIPPED after GPU_OUT_OF_MEMORY — refused overlapping/enlarged residency risk",
        stages: [],
        // The two stops are different faults with different fixes; printing the OOM label
        // on a residency stop sent the operator to the VRAM settings for a scheduler problem.
        errorCode: gpuHardStop === "runner_not_cleared" ? "RUNNER_NOT_CLEARED" : "GPU_OUT_OF_MEMORY",
        requestedNumCtx: prod6Ctx.requestedNumCtx,
        configuredNumCtx: runtime.ollamaNumCtx,
      };
      upsertStep(job, {
        id: "provider-6",
        group: "Provider-only",
        name: `generateAiForTask ${img6.length} images (draft num_ctx=${prod6Ctx.requestedNumCtx})`,
        status: "skip",
        detail: p6.safeError!,
      });
    } else {
      upsertStep(job, {
        id: "provider-6",
        group: "Provider-only",
        name: `generateAiForTask ${img6.length} images (draft num_ctx=${prod6Ctx.requestedNumCtx})`,
        status: "running",
        detail: "…",
      });
      p6 = await runGenerateAiForTaskProbe({
        label: `Provider-only ${img6.length} images (production draft num_ctx)`,
        model,
        endpointUrl: endpoint,
        images: img6,
        imageFetchMs: fetched.fetchElapsedMs,
        imageFetchOk: true,
        fullPipeline: false,
        numCtx: prod6Ctx.requestedNumCtx,
        configuredNumCtx: runtime.ollamaNumCtx,
        infraPrompt: true,
        captureRunners: true,
        unloadBefore: true,
      });
      probes.push(p6);
      upsertStep(
        job,
        probeToStep(
          p6,
          "Provider-only",
          "provider-6",
          `generateAiForTask ${img6.length} images (draft num_ctx=${prod6Ctx.requestedNumCtx})`,
        ),
      );
    }

    technical.contextBudgetCheck = classifyContextBudgetCheck({
      configuredNumCtx: runtime.ollamaNumCtx,
      requestedNumCtx: prod6Ctx.requestedNumCtx,
      availableContext: p6.ollamaAvailableContext ?? p6legacy.ollamaAvailableContext ?? null,
      requestTokens: p6.ollamaRequestTokens ?? p6legacy.ollamaRequestTokens ?? null,
      estimatedTokens: estimateVisionPromptTokens({
        imageCount: img6.length,
        promptLength: INFRA_PROBE_PROMPT.length,
        tokensPerImage: visionTokensPerImageForModel(model),
      }),
    });

    // H. Full CARE 1 image already ran before context/residency scaling (see above).

    // I. Full CARE up to 6 with production num_ctx
    let f6: PathProbeResult;
    if (f1.errorCode === "GPU_OUT_OF_MEMORY") {
      await unloadOllamaModel({ endpointUrl: endpoint, model });
      f6 = {
        label: `Full CARE pipeline ${img6.length} images`,
        pass: false,
        model,
        endpoint,
        imageCount: img6.length,
        totalImageBytes: fetched.totalImageBytes,
        requestBodyBytes: null,
        elapsedMs: 0,
        httpStatus: null,
        responseLength: 0,
        parserSuccess: null,
        candidateCount: null,
        safeError: "SKIPPED after GPU_OUT_OF_MEMORY on 1-image full path",
        stages: [],
        errorCode: "GPU_OUT_OF_MEMORY",
        requestedNumCtx: prod6Ctx.requestedNumCtx,
      };
      upsertStep(job, {
        id: "full-6",
        group: "Full CARE pipeline",
        name: `draft path ${img6.length} images (num_ctx=${prod6Ctx.requestedNumCtx})`,
        status: "skip",
        detail: f6.safeError!,
      });
    } else {
      upsertStep(job, {
        id: "full-6",
        group: "Full CARE pipeline",
        name: `draft path ${img6.length} images (num_ctx=${prod6Ctx.requestedNumCtx})`,
        status: "running",
        detail: "…",
      });
      f6 = await runGenerateAiForTaskProbe({
        label: `Full CARE pipeline ${img6.length} images`,
        model,
        endpointUrl: endpoint,
        images: img6,
        imageFetchMs: fetched.fetchElapsedMs,
        imageFetchOk: true,
        fullPipeline: true,
        numCtx: prod6Ctx.requestedNumCtx,
        configuredNumCtx: runtime.ollamaNumCtx,
        infraPrompt: false,
        captureRunners: true,
        unloadBefore: true,
      });
      probes.push(f6);
      upsertStep(
        job,
        probeToStep(
          f6,
          "Full CARE pipeline",
          "full-6",
          `draft path ${img6.length} images (num_ctx=${prod6Ctx.requestedNumCtx})`,
        ),
      );
    }

    job.probes = probes;
    job.stagesByProbe = Object.fromEntries(probes.map((p) => [p.label, p.stages]));

    const seq = assertSequentialProbeTimings(probes);
    technical.sequentialProbeProof = seq;
    if (!seq.ok) {
      logger.error({ violations: seq.violations, selfTestId: job.id }, "self-test probe overlap detected");
    }

    const contextBudgetExceeded =
      p6legacy.errorCode === "CONTEXT_BUDGET_EXCEEDED" ||
      Boolean(parseOllamaContextExceeded(p6legacy.safeError));

    const derived = deriveSelfTestFinal({
      noMri: false,
      directGeneratePass: genProbe.pass,
      directChatPass: chatProbe.pass,
      providerOnly1Pass: p1.pass,
      providerOnly6Pass: p6.pass,
      fullCare1Pass: f1.pass,
      fullCare6Pass: f6.pass,
      contextProbe8192Pass: p68192?.pass ?? null,
      contextProbe16384Pass: p616384?.pass ?? null,
      contextBudgetExceeded,
      gpuContextHardStop: gpuHardStop,
    });
    job.final = derived.final;
    job.summary = seq.ok
      ? `${derived.summary}${prodPolicyPass ? " · Production Auto Policy PASS" : prodPolicyDetail ? ` · Production Auto Policy: ${prodPolicyDetail.slice(0, 120)}` : ""}`
      : `${derived.summary} · SEQUENTIAL_VIOLATION: ${seq.violations.join("; ")}`;
  } catch (err) {
    const msg = err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
    logger.error({ err, selfTestId: job.id }, "ai pipeline self-test crashed");
    upsertStep(job, {
      id: "crash",
      group: "Runtime",
      name: "Self-test error",
      status: "fail",
      detail: msg,
    });
    job.final = "FAIL";
    job.summary = `FAIL — self-test error: ${msg}`;
    technical.crash = msg;
  } finally {
    // Drop image payloads from memory references in technical
    technical.jpegHeld = false;
    job.technical = technical;
    job.probes = probes;
    job.stagesByProbe = Object.fromEntries(probes.map((p) => [p.label, p.stages]));
    job.status = "completed";
    job.finishedAt = new Date().toISOString();
  }
}

export function getAiPipelineSelfTest(id: string): AiPipelineSelfTestResult | null {
  const job = JOBS.get(id);
  if (!job) return null;
  const { _timer: _t, ...rest } = job;
  return rest;
}

/** Reconnect after refresh — active or most recent self-test in this process. */
export function getLatestAiPipelineSelfTest(): AiPipelineSelfTestResult | null {
  if (!latestSelfTestId) return null;
  return getAiPipelineSelfTest(latestSelfTestId);
}

export function startAiPipelineSelfTest(opts: {
  studyInstanceUid?: string;
  /** full = entire pipeline; gpu_context = clean-runner matrix only (paste-back diagnostics). */
  suite?: "full" | "gpu_context";
} = {}): AiPipelineSelfTestResult {
  pruneJobs();
  const id = randomUUID();
  const suite = opts.suite === "gpu_context" ? "gpu_context" : "full";
  const job: JobRecord = {
    id,
    status: "queued",
    final: "RUNNING",
    summary: suite === "gpu_context" ? "Queued GPU/context clean runner…" : "Queued…",
    steps: [],
    probes: [],
    stagesByProbe: {},
    technical: { suite, productionDefaultsChanged: false },
    startedAt: new Date().toISOString(),
    finishedAt: null,
    progressLabel: "Queued",
    safety: selfTestSafetyContract(),
  };
  JOBS.set(id, job);
  latestSelfTestId = id;
  setImmediate(() => {
    void executeSelfTest(job, { studyInstanceUid: opts.studyInstanceUid, suite });
  });
  const { _timer: _t, ...rest } = job;
  return rest;
}

export function formatSelfTestReport(result: AiPipelineSelfTestResult): string {
  const lines: string[] = [
    "AI PIPELINE SELF-TEST",
    `id: ${result.id}`,
    `final: ${result.final}`,
    `summary: ${result.summary}`,
    `startedAt: ${result.startedAt}`,
    `finishedAt: ${result.finishedAt ?? "—"}`,
    `safety: ${JSON.stringify(result.safety)}`,
    "",
    "=== STEPS ===",
  ];
  for (const s of result.steps) {
    const mark =
      s.status === "pass" ? "✓" : s.status === "fail" ? "✕" : s.status === "skip" ? "—" : "…";
    lines.push(`[${s.group}] ${mark} ${s.name}`);
    lines.push(`  ${s.detail}${s.elapsedMs != null ? ` (${s.elapsedMs} ms)` : ""}`);
  }
  lines.push("");
  lines.push("=== PROBES ===");
  for (const p of result.probes ?? []) {
    lines.push(`--- ${p.label} ---`);
    lines.push(`  result: ${p.pass ? "PASS" : "FAIL"}`);
    lines.push(`  model: ${p.model}`);
    lines.push(`  endpoint: ${p.endpoint}`);
    lines.push(`  imageCount: ${p.imageCount}`);
    lines.push(`  totalImageBytes: ${p.totalImageBytes}`);
    lines.push(`  requestBodyBytes: ${p.requestBodyBytes}`);
    lines.push(`  configuredNumCtx: ${p.configuredNumCtx}`);
    lines.push(`  requestedNumCtx: ${p.requestedNumCtx ?? "NOT_SENT"}`);
    lines.push(`  ollamaRequestTokens: ${p.ollamaRequestTokens}`);
    lines.push(`  ollamaAvailableContext: ${p.ollamaAvailableContext}`);
    lines.push(`  errorCode: ${p.errorCode}`);
    lines.push(`  usableOutput: ${p.usableOutput}`);
    lines.push(`  estimatedRequestTokens: ${p.estimatedRequestTokens}`);
    lines.push(`  elapsedMs: ${p.elapsedMs}`);
    lines.push(`  httpStatus: ${p.httpStatus}`);
    lines.push(`  responseLength: ${p.responseLength}`);
    lines.push(`  parserSuccess: ${p.parserSuccess}`);
    lines.push(`  candidateCount: ${p.candidateCount}`);
    lines.push(`  ollamaEvalCount: ${p.ollamaEvalCount}`);
    lines.push(`  requestNumPredict: ${p.requestNumPredict ?? "—"}`);
    lines.push(`  thinkSent: ${p.thinkSent} thinkValue: ${p.thinkValue} thinkingLength: ${p.thinkingLength}`);
    lines.push(`  finishReason: ${p.finishReason}`);
    if (p.timing) {
      lines.push(
        `  timing: started=${p.timing.probeStartedAt} req=${p.timing.providerRequestStartedAt} completed=${p.timing.providerCompletedAt} end=${p.timing.probeCompletedAt}`,
      );
    }
    lines.push(
      `  ollama: total_duration_ns=${p.ollamaTotalDurationNs} load_duration_ns=${p.ollamaLoadDurationNs} prompt_eval=${p.ollamaPromptEvalCount} eval=${p.ollamaEvalCount}`,
    );
    lines.push(`  safeError: ${p.safeError ?? "—"}`);
    for (const st of p.stages) {
      lines.push(`  stage ${st.id}: ${st.status.toUpperCase()} ${st.detail}${st.elapsedMs != null ? ` (${st.elapsedMs}ms)` : ""}`);
    }
  }
  if (result.technical?.sequentialProbeProof) {
    lines.push("");
    lines.push("=== SEQUENTIAL PROOF ===");
    lines.push(JSON.stringify(result.technical.sequentialProbeProof, null, 2));
  }
  if (result.technical?.gpuContextCleanRunner) {
    lines.push("");
    lines.push("=== GPU/CONTEXT CLEAN-RUNNER REPORT (copy this block) ===");
    const g = result.technical.gpuContextCleanRunner as { report?: string };
    lines.push(typeof g.report === "string" ? g.report : JSON.stringify(g, null, 2));
  }
  if (result.technical?.imageCountScalingBench) {
    lines.push("");
    lines.push("=== IMAGE COUNT SCALING BENCH ===");
    lines.push(JSON.stringify(result.technical.imageCountScalingBench, null, 2));
  }
  if (result.technical?.ctx8192Vs16384) {
    lines.push("");
    lines.push("=== 8192 vs 16384 (do NOT treat 16384 PASS as production fix) ===");
    lines.push(JSON.stringify(result.technical.ctx8192Vs16384, null, 2));
  }
  if (result.technical?.overnightSelectionAudit) {
    lines.push("");
    lines.push("=== OVERNIGHT SELECTION AUDIT ===");
    lines.push(JSON.stringify(result.technical.overnightSelectionAudit, null, 2));
  }
  lines.push("");
  lines.push("=== TECHNICAL (PHI-safe) ===");
  lines.push(JSON.stringify(result.technical, null, 2));

  const report = lines.join("\n");
  const safety = assertDiagnosticReportPhiSafe(report);
  if (!safety.ok) {
    return `${report}\n\nWARNING: report failed PHI-safe checks: ${safety.reasons.join(", ")}`;
  }
  return report;
}

export { assertDiagnosticReportPhiSafe, deriveSelfTestFinal, parseDraftSections };
