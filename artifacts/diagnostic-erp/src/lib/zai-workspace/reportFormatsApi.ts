/**
 * Client API for server-backed whole-report formats.
 * Server is authoritative after migrate/hydrate; localStorage is cache only.
 */

import { api } from "@/lib/fetchApi";
import type { ReportFormat } from "./types";
import {
  DEFAULT_REPORT_FORMATS,
  cacheFormatsLocally,
  hydrateFormat,
  isServerFormatsAuthoritative,
  markServerFormatsAuthoritative,
  overlayLocalFormatFlags,
  payloadForApi,
  readLocalFormatsCache,
} from "./report-formats-library";
import { formatsMissingOnServer } from "./reportFormatSync";
import { clinicalSavePayload } from "./fullReportFormat";
import { validateBaselineManifest } from "./fullReportBaseline";
import { structuredTemplateToNormalFormat, type StructuredNormalRow } from "./structuredNormalFormats";
import { studyRegionToBodyPart } from "@/lib/pickStructuredTemplate";
import { canonicalContentRegion } from "@/lib/reportingStudyContext";
import { templateCatalogModality } from "@/lib/radiologyTemplateModality";

export type FormatSaveInput = Omit<ReportFormat, "id" | "createdAt" | "updatedAt">;

/** Only clinical format fields cross this boundary; never patient/header/images. */
export function prepareFormatDraft(input: FormatSaveInput, source?: ReportFormat | null): FormatSaveInput {
  const draft: FormatSaveInput = {
    ...clinicalSavePayload(input),
    // A format's bodyPart is matched against the study's canonical region, so a
    // spine alias saved here ("C Spine", "Lumbar Spine") would make the format
    // invisible to the very region it was written from, and grow one library row
    // per spelling. This used to be done at the only call site; it belongs here,
    // where create, update and the report-only draft all pass.
    bodyPart: canonicalContentRegion(input.bodyPart) || input.bodyPart,
    diagnosisTags: input.diagnosisTags.map((tag) => tag.trim()).filter(Boolean),
    favorite: input.favorite,
    usageCount: input.usageCount,
    techniqueFragments: input.techniqueFragments,
    baselineManifest: input.baselineManifest,
  };
  // A fragment is a claim about the source technique, not a second invisible body.
  if (source && draft.technique !== source.technique) draft.techniqueFragments = undefined;
  if (source && (draft.bodyPart !== source.bodyPart || draft.modality !== source.modality)) {
    draft.baselineManifest = undefined;
  }
  if (draft.baselineManifest) {
    const manifest = draft.baselineManifest;
    // Retain only unchanged, independently valid ownership. Edited prose is narrative,
    // not permission to assign the old normal concept to a new sentence.
    const observations = manifest.observations.filter((entry) => validateBaselineManifest({
      ...draft, baselineManifest: { ...manifest, observations: [entry] },
    }, draft.bodyPart).ok);
    draft.baselineManifest = observations.length ? { ...manifest, observations } : undefined;
    if (draft.baselineManifest && !validateBaselineManifest(draft, draft.bodyPart).ok) {
      draft.baselineManifest = undefined;
    }
  }
  return draft;
}

export function canUpdateReportFormat(source: ReportFormat | null | undefined): boolean {
  return Boolean(source && (source.structuredTemplateId != null || /^[1-9]\d*$/.test(source.id)));
}

/** The structured source does not have these fields. Never pretend it saved them. */
export function structuredFormatUpdateUnavailable(input: FormatSaveInput): string | null {
  if (input.clinicalHistory.trim() || input.reportTitle?.trim() || input.diagnosisTags.length) {
    return "Structured sources do not store Clinical History, printed heading or diagnosis tags here. Use Apply to this report or Save as new for those fields.";
  }
  if (!input.findings.trim() || !input.impression.trim()) {
    return "A structured normal source needs both Findings and Impression.";
  }
  const bodyPart = studyRegionToBodyPart(input.bodyPart);
  const candidate = structuredTemplateToNormalFormat({
    id: 1, templateName: input.name, modality: templateCatalogModality(input.modality),
    bodyPart: bodyPart ?? "", studyType: input.protocolScope ?? "", sectionsJson: null,
    defaultFindings: input.findings, defaultImpression: input.impression,
  }, "");
  return candidate ? null : "This modality or region cannot be represented by the structured normal source. Use Save as new.";
}

type ListResponse = { items: ReportFormat[]; total: number };
type MigrateResponse = {
  imported: number;
  skipped: number;
  items: ReportFormat[];
  authoritative: boolean;
};

function asFormats(items: unknown): ReportFormat[] {
  if (!Array.isArray(items)) return [];
  return overlayLocalFormatFlags(
    items
      .filter((x): x is Partial<ReportFormat> & { name: string } => Boolean(x && typeof x === "object" && (x as ReportFormat).name))
      .map((x) => hydrateFormat(x)),
    readLocalFormatsCache(),
  );
}

/** Fetch server library; cache locally. Does not migrate. */
export async function fetchReportFormatsFromServer(): Promise<ReportFormat[]> {
  const res = await api.get<ListResponse>("/api/radiology/report-formats");
  const items = asFormats(res?.items);
  cacheFormatsLocally(items);
  if (items.length > 0) markServerFormatsAuthoritative();
  return items;
}

function confirmedFormat(row: ReportFormat, input: FormatSaveInput): ReportFormat {
  if (!row?.id || !/^[1-9]\d*$/.test(String(row.id))) throw new Error("Server did not return a saved format identity.");
  return {
    ...hydrateFormat({ ...row, id: String(row.id) }),
    favorite: input.favorite ?? row.favorite,
    techniqueFragments: input.techniqueFragments,
  };
}

function cacheConfirmedFormat(format: ReportFormat): void {
  cacheFormatsLocally([...readLocalFormatsCache().filter((f) => f.id !== format.id), format]);
  markServerFormatsAuthoritative();
}

export async function createReportFormatOnServer(input: FormatSaveInput): Promise<ReportFormat> {
  const draft = prepareFormatDraft(input);
  // payloadForApi is an allow-list: even a runtime input carrying id cannot reuse it.
  const row = await api.post<ReportFormat>("/api/radiology/report-formats", payloadForApi(draft));
  const format = confirmedFormat(row, draft);
  cacheConfirmedFormat(format);
  return format;
}

export async function updateReportFormatOnServer(source: ReportFormat, input: FormatSaveInput): Promise<ReportFormat> {
  if (source.structuredTemplateId != null || !canUpdateReportFormat(source)) {
    throw new Error("This format must be saved through its source or saved as a new format.");
  }
  const draft = prepareFormatDraft(input, source);
  const row = await api.put<ReportFormat>(`/api/radiology/report-formats/${source.id}`, {
    ...payloadForApi(draft),
    // Explicit null clears invalid ownership; omission would preserve it in PUT.
    baselineManifest: draft.baselineManifest ?? null,
  });
  if (String(row?.id) !== source.id) throw new Error("Server returned a different format identity.");
  const format = confirmedFormat(row, draft);
  cacheConfirmedFormat(format);
  return format;
}

type StructuredFormatSource = StructuredNormalRow & { formatVersion?: number; previousVersions?: string };

/** PATCH the actual Templates row, preserving sections, macros, flags and version history. */
export async function updateStructuredFormatOnServer(source: ReportFormat, input: FormatSaveInput): Promise<StructuredNormalRow> {
  const id = source.structuredTemplateId;
  if (!Number.isInteger(id) || Number(id) <= 0) throw new Error("Missing structured source identity.");
  const unavailable = structuredFormatUpdateUnavailable(input);
  if (unavailable) throw new Error(unavailable);
  const url = `/api/radiology/structured-report-templates/${id}`;
  const original = await api.get<StructuredFormatSource>(url);
  if (original?.id !== id) throw new Error("Structured source not found.");
  // Do not adapt/rebuild the schema: preserve unknown metadata and existing fields.
  const doc = JSON.parse(original.sectionsJson || "{}");
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("Invalid source sections; repair them in Templates first.");
  const techniqueChanged = input.technique !== source.technique || input.recommendation !== source.recommendation;
  const sectionsJson = techniqueChanged
    ? JSON.stringify({ ...doc, technique: input.technique, recommendation: input.recommendation })
    : original.sectionsJson;
  const previous = JSON.parse(original.previousVersions || "[]");
  if (!Array.isArray(previous)) throw new Error("Invalid source version history; repair it in Templates first.");
  const row = await api.patch<StructuredFormatSource>(url, {
    templateName: input.name,
    modality: templateCatalogModality(input.modality),
    bodyPart: studyRegionToBodyPart(input.bodyPart),
    studyType: input.protocolScope || null,
    defaultFindings: input.findings,
    defaultImpression: input.impression,
    ...(techniqueChanged ? {
      sectionsJson,
      formatVersion: (original.formatVersion ?? 1) + 1,
      previousVersions: JSON.stringify((previous.at(-1)?.sectionsJson === original.sectionsJson ? previous : [...previous, {
        formatVersion: original.formatVersion ?? 1, sectionsJson: original.sectionsJson, archivedAt: new Date().toISOString(),
      }]).slice(-20)),
    } : {}),
  });
  if (row?.id !== id) throw new Error("Server returned a different structured source identity.");
  return row;
}

export async function deleteReportFormatOnServer(id: string): Promise<void> {
  await api.delete(`/api/radiology/report-formats/${id}`);
  cacheFormatsLocally(readLocalFormatsCache().filter((f) => f.id !== id));
}

export async function bumpReportFormatUsage(id: string): Promise<void> {
  try {
    await api.post(`/api/radiology/report-formats/${id}/use`, {});
  } catch {
    /* non-fatal ranking */
  }
}

/**
 * One-time import of browser library (and seed defaults if nothing local).
 * Preserves localStorage until server confirms; then marks server authoritative
 * and refreshes cache from server items (no divergent permanent dual-write).
 */
export async function migrateLocalReportFormatsToServer(): Promise<{
  formats: ReportFormat[];
  imported: number;
  skipped: number;
}> {
  const local = readLocalFormatsCache();
  const seedSource = local.length > 0 ? local : DEFAULT_REPORT_FORMATS;
  let serverItems: ReportFormat[] = [];
  try {
    serverItems = await fetchReportFormatsFromServer();
  } catch {
    // Offline — keep local/defaults; do not claim authoritative.
    return { formats: seedSource, imported: 0, skipped: 0 };
  }

  const missing = formatsMissingOnServer(seedSource, serverItems);
  if (missing.length === 0) {
    markServerFormatsAuthoritative();
    cacheFormatsLocally(serverItems.length > 0 ? serverItems : seedSource);
    return { formats: serverItems.length > 0 ? serverItems : seedSource, imported: 0, skipped: seedSource.length };
  }

  const res = await api.post<MigrateResponse>("/api/radiology/report-formats/migrate", {
    formats: missing.map(payloadForApi),
  });
  const items = asFormats(res?.items);
  markServerFormatsAuthoritative();
  cacheFormatsLocally(items);
  // Keep original browser key intact as historical backup (still readable).
  return { formats: items, imported: res?.imported ?? 0, skipped: res?.skipped ?? 0 };
}

/**
 * Bootstrap for workspace: migrate once if needed, else hydrate from server.
 * Offline → cached/local only (never invents a second permanent source).
 */
export async function hydrateReportFormatsLibrary(): Promise<ReportFormat[]> {
  if (isServerFormatsAuthoritative()) {
    try {
      const server = await fetchReportFormatsFromServer();
      const requiredOwned = DEFAULT_REPORT_FORMATS.filter((f) => f.baselineManifest);
      const missingOwned = formatsMissingOnServer(requiredOwned, server);
      if (missingOwned.length === 0) return server;
      // Additive rollout of curated Standard Normal formats. The migrate API
      // dedupes by identity and never deletes or rewrites clinic formats.
      const res = await api.post<MigrateResponse>("/api/radiology/report-formats/migrate", {
        formats: missingOwned.map(payloadForApi),
      });
      const items = asFormats(res?.items);
      cacheFormatsLocally(items);
      return items;
    } catch {
      const cached = readLocalFormatsCache();
      return cached.length > 0 ? cached : DEFAULT_REPORT_FORMATS;
    }
  }
  try {
    const { formats } = await migrateLocalReportFormatsToServer();
    return formats;
  } catch {
    return loadOfflineFormats();
  }
}

function loadOfflineFormats(): ReportFormat[] {
  const cached = readLocalFormatsCache();
  return cached.length > 0 ? cached : DEFAULT_REPORT_FORMATS;
}
