/**
 * Preview of what the care-pacs retention sidecar would delete — reads Orthanc,
 * writes nothing.
 *
 * `buildRetentionPlan` is a line-for-line mirror of `build_plan` in
 * care-pacs/orthanc-retention/orthanc_retention.py. It has to stay one: a
 * preview that disagrees with the executor about which studies survive is worse
 * than no preview, because the admin reads this panel to decide whether to arm
 * the real purge. Same ordering (Orthanc `LastUpdate` ascending, i.e. ARRIVAL
 * time, not DICOM StudyDate), same stop-at-first-protected-study, same reason
 * strings, same arithmetic (`needToDelete = count - keep`,
 * `wouldRemain = count - victims`).
 */

import { logger } from "../logger";

/**
 * Reads the same env as `getOrthancRestBase`/`orthancAuthHeaders` in
 * ./orthancPurge.ts rather than importing them: that module pulls in `@workspace/db`
 * at load time, and this one holds the planner the admin panel reasons about, so
 * it has to be importable — and testable — without a database behind it. The same
 * three-line env read already exists independently in ./orthancPurge.ts,
 * ../ai/studyImageFetch.ts and ../radiologyDeploymentDiagnostics.ts.
 */
function orthancRestBase(): string | null {
  const raw = (process.env.ORTHANC_INTERNAL_URL || process.env.ORTHANC_URL || "").trim();
  return raw ? raw.replace(/\/+$/, "") : null;
}

function orthancAuthHeaders(): Record<string, string> {
  const user = process.env.ORTHANC_USERNAME || "";
  const pass = process.env.ORTHANC_PASSWORD || "";
  if (!user || !pass) return {};
  return { Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}` };
}

export type RetentionCandidate = {
  studyId: string;
  uid: string;
  lastUpdate: Date;
};

export type RetentionPlanEntry = {
  studyId: string;
  uid: string;
  lastUpdate: string;
  ageMinutes: number;
  reason: string;
};

export type RetentionPlan = {
  count: number;
  keep: number;
  trigger: number;
  minAgeMinutes: number;
  armed: boolean;
  needToDelete: number;
  victims: RetentionPlanEntry[];
  deferred: RetentionPlanEntry[];
  wouldRemain: number;
  reason: string;
};

/** Rows the panel shows. The plan itself is computed over every study. */
export const RETENTION_PREVIEW_SAMPLE_LIMIT = 25;
/** Ceiling on metadata reads for one preview. The live store is ~8,000 studies. */
export const RETENTION_PREVIEW_MAX_STUDIES = 25000;
/** Parallel `/studies/{id}` reads. The sidecar reads them one at a time. */
export const RETENTION_PREVIEW_CONCURRENCY = 16;
/** The sidecar's own container default; ERP cannot read the sidecar's env. */
export const RETENTION_PREVIEW_DEFAULT_MIN_AGE_MINUTES = 60;
const PER_STUDY_TIMEOUT_MS = 15_000;

export const RETENTION_POLICY_KEYS = {
  enabled: "orthanc_auto_retention_enabled",
  keep: "orthanc_retention_keep_studies",
  trigger: "orthanc_retention_cleanup_trigger",
  previewOnly: "orthanc_retention_preview_only",
} as const;

export type RetentionPolicyState = {
  enabled: boolean;
  keepStudies: number;
  cleanupTrigger: number;
  policyConfigured: boolean;
  dryRun: boolean;
};

/**
 * The single deletion gate, shared by the internal endpoint the sidecar polls
 * and the admin preview that reports it. Two copies of this is how an armed
 * policy ends up meaning different things to the thing that deletes and the
 * thing that describes it.
 *
 * An unfilled policy is not a small policy: the sidecar falls back to its own
 * keep=500/trigger=520 when the endpoint sends nothing, so honouring the switch
 * against a store holding thousands of studies deletes down to 500 on the first
 * cycle. Deleting therefore requires both numbers as written rows; the switch
 * alone can never start a purge.
 */
export function evaluateRetentionPolicy(
  map: Record<string, string | undefined | null>,
): RetentionPolicyState {
  const keepStudies = Number(map[RETENTION_POLICY_KEYS.keep]);
  const cleanupTrigger = Number(map[RETENTION_POLICY_KEYS.trigger]);
  const policyConfigured =
    Number.isInteger(keepStudies) && keepStudies > 0 &&
    Number.isInteger(cleanupTrigger) && cleanupTrigger > keepStudies;
  return {
    enabled: policyConfigured && map[RETENTION_POLICY_KEYS.enabled] === "true",
    keepStudies: policyConfigured ? keepStudies : 0,
    cleanupTrigger: policyConfigured ? cleanupTrigger : 0,
    policyConfigured,
    // Absent means preview-only. A store that was already armed therefore does
    // not start losing studies the moment this field ships — it starts printing
    // the plan instead, and only an explicit "false" row lets it delete.
    dryRun: map[RETENTION_POLICY_KEYS.previewOnly] !== "false",
  };
}

function roundMinute(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Orthanc emits `LastUpdate` as a naive local timestamp (`20261120T134512.123`).
 * The sidecar parses it as naive and compares against naive `datetime.now()`, so
 * the two clocks are the same one. Building a local-time Date here keeps that
 * property; `Date.parse` would treat it as UTC and shift every age by the offset.
 */
export function parseOrthancLastUpdate(value: string | null | undefined): Date | null {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(?:\.(\d{1,6}))?/.exec(raw);
  if (match) {
    const [, y, mo, d, h, mi, s, frac] = match;
    const ms = frac ? Number(frac.slice(0, 3).padEnd(3, "0")) : 0;
    const date = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), ms);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const iso = new Date(raw.replace("Z", "+00:00"));
  return Number.isNaN(iso.getTime()) ? null : iso;
}

export function buildRetentionPlan(
  entries: RetentionCandidate[],
  opts: {
    count: number;
    keepStudies: number;
    cleanupTrigger: number;
    minAgeMinutes?: number;
    now?: Date;
  },
): RetentionPlan {
  const minAgeMinutes = opts.minAgeMinutes ?? RETENTION_PREVIEW_DEFAULT_MIN_AGE_MINUTES;
  const now = opts.now ?? new Date();
  const count = opts.count;

  const plan: RetentionPlan = {
    count,
    keep: opts.keepStudies,
    trigger: opts.cleanupTrigger,
    minAgeMinutes,
    armed: count > opts.cleanupTrigger,
    needToDelete: 0,
    victims: [],
    deferred: [],
    wouldRemain: count,
    reason: "",
  };

  if (!plan.armed) {
    plan.reason = `${count} studies at or below trigger ${opts.cleanupTrigger}`;
    return plan;
  }

  const ordered = [...entries].sort((a, b) => a.lastUpdate.getTime() - b.lastUpdate.getTime());
  const needToDelete = Math.max(0, count - opts.keepStudies);
  const entry = (item: RetentionCandidate): Omit<RetentionPlanEntry, "reason"> => ({
    studyId: item.studyId,
    uid: item.uid,
    lastUpdate: item.lastUpdate.toISOString(),
    ageMinutes: roundMinute((now.getTime() - item.lastUpdate.getTime()) / 60_000),
  });

  for (let i = 0; i < ordered.length; i += 1) {
    if (plan.victims.length >= needToDelete) break;
    const ageMinutes = (now.getTime() - ordered[i].lastUpdate.getTime()) / 60_000;
    if (ageMinutes < minAgeMinutes) {
      // Ascending by arrival means everything from here on is younger still, so
      // none of it is reachable this cycle — the same conclusion the deleter
      // reaches when it breaks out of its loop.
      for (const rest of ordered.slice(i)) {
        plan.deferred.push({
          ...entry(rest),
          reason: `protected: under ${minAgeMinutes}min old`,
        });
      }
      break;
    }
    plan.victims.push({
      ...entry(ordered[i]),
      reason: `oldest LastUpdate, store is over keep=${opts.keepStudies}`,
    });
  }

  plan.needToDelete = needToDelete;
  plan.wouldRemain = count - plan.victims.length;
  plan.reason =
    `${count} studies over trigger ${opts.cleanupTrigger}: ${plan.victims.length} of ` +
    `${needToDelete} eligible, ${plan.deferred.length} deferred as too recent`;
  return plan;
}

export type RetentionPreviewResult = {
  error?: string;
  count: number;
  candidates: RetentionCandidate[];
  skipped: number;
  /** True when the metadata sweep stopped at the ceiling — the plan is then a floor, not the answer. */
  partial: boolean;
  elapsedMs: number;
};

/**
 * Read every study's arrival time out of Orthanc. Read-only: the only verb used
 * here is GET, so a preview cannot delete even if the planner above is wrong.
 */
export async function collectRetentionCandidates(opts?: {
  max?: number;
  concurrency?: number;
}): Promise<RetentionPreviewResult> {
  const startedAt = Date.now();
  const max = opts?.max ?? RETENTION_PREVIEW_MAX_STUDIES;
  const concurrency = opts?.concurrency ?? RETENTION_PREVIEW_CONCURRENCY;
  const base = orthancRestBase();
  if (!base) {
    return { error: "ORTHANC_INTERNAL_URL / ORTHANC_URL not configured", count: 0, candidates: [], skipped: 0, partial: false, elapsedMs: 0 };
  }
  const auth = orthancAuthHeaders();

  let ids: string[];
  try {
    const res = await fetch(`${base}/studies`, {
      headers: auth,
      signal: AbortSignal.timeout(PER_STUDY_TIMEOUT_MS),
    });
    if (!res.ok) {
      return { error: `Orthanc /studies returned ${res.status}`, count: 0, candidates: [], skipped: 0, partial: false, elapsedMs: Date.now() - startedAt };
    }
    const body = await res.json();
    if (!Array.isArray(body)) {
      return { error: "Unexpected Orthanc /studies response", count: 0, candidates: [], skipped: 0, partial: false, elapsedMs: Date.now() - startedAt };
    }
    ids = body.map(String);
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : String(err),
      count: 0, candidates: [], skipped: 0, partial: false, elapsedMs: Date.now() - startedAt,
    };
  }

  const toInspect = ids.slice(0, max);
  const candidates: RetentionCandidate[] = [];
  let skipped = ids.length - toInspect.length;
  let next = 0;

  async function worker(): Promise<void> {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= toInspect.length) return;
      const studyId = toInspect[index];
      try {
        const res = await fetch(`${base}/studies/${encodeURIComponent(studyId)}`, {
          headers: auth,
          signal: AbortSignal.timeout(PER_STUDY_TIMEOUT_MS),
        });
        if (!res.ok) {
          skipped += 1;
          continue;
        }
        const info = (await res.json()) as Record<string, unknown>;
        const lastUpdate = parseOrthancLastUpdate(info.LastUpdate as string | undefined);
        if (!lastUpdate) {
          // The sidecar skips these too, which is why its deletable count can sit
          // below count - keep: an unreadable arrival time is not an old arrival.
          skipped += 1;
          continue;
        }
        const mt = (info.MainDicomTags as Record<string, string> | undefined) ?? {};
        candidates.push({ studyId, uid: String(mt.StudyInstanceUID ?? "").trim(), lastUpdate });
      } catch (err) {
        skipped += 1;
        logger.debug({ err, studyId }, "retention preview: study unreadable");
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(concurrency, toInspect.length)) }, () => worker()),
  );

  return {
    count: ids.length,
    candidates,
    skipped,
    partial: ids.length > toInspect.length,
    elapsedMs: Date.now() - startedAt,
  };
}

export type RetentionPreviewResponse = {
  keep: number;
  trigger: number;
  minAgeMinutes: number;
  numberSource: "request" | "pacs_settings";
  numbersFromStore: { keepStudies: string | null; cleanupTrigger: string | null };
  policy: { enabled: boolean; dryRun: boolean; policyConfigured: boolean };
  inspected: number;
  skipped: number;
  partial: boolean;
  elapsedMs: number;
  plan: Omit<RetentionPlan, "victims" | "deferred"> & {
    victimsTotal: number;
    deferredTotal: number;
    victimsSample: RetentionPlanEntry[];
    deferredSample: RetentionPlanEntry[];
    /** Arrival time of the newest study that would go — the line arming draws. */
    arrivalCut: string | null;
    sampleLimit: number;
  };
};

/** Oldest first, so the sample shows what arming would lose first. */
export function shapeRetentionPreview(
  numbers: {
    keep: number;
    trigger: number;
    minAgeMinutes: number;
    numberSource: "request" | "pacs_settings";
    numbersFromStore: { keepStudies: string | null; cleanupTrigger: string | null };
  },
  policy: { enabled: boolean; dryRun: boolean; policyConfigured: boolean },
  swept: RetentionPreviewResult,
): RetentionPreviewResponse {
  const plan = buildRetentionPlan(swept.candidates, {
    count: swept.count,
    keepStudies: numbers.keep,
    cleanupTrigger: numbers.trigger,
    minAgeMinutes: numbers.minAgeMinutes,
  });
  const { victims, deferred, ...rest } = plan;
  return {
    ...numbers,
    policy,
    inspected: swept.candidates.length,
    skipped: swept.skipped,
    partial: swept.partial,
    elapsedMs: swept.elapsedMs,
    plan: {
      ...rest,
      victimsTotal: victims.length,
      deferredTotal: deferred.length,
      victimsSample: victims.slice(0, RETENTION_PREVIEW_SAMPLE_LIMIT),
      deferredSample: deferred.slice(0, RETENTION_PREVIEW_SAMPLE_LIMIT),
      arrivalCut: victims.length ? victims[victims.length - 1].lastUpdate : null,
      sampleLimit: RETENTION_PREVIEW_SAMPLE_LIMIT,
    },
  };
}
