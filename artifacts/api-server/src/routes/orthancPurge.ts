/**
 * Admin Orthanc purge API — preview + execute by StudyDate period.
 * Mounted at /api/radiology behind requireStaffAuth.
 *
 * requireAdminRole is attached PER ROUTE below, never as a router-wide
 * `use()`. This router shares the bare "/radiology" mount prefix with the
 * whole radiology namespace, and Express runs a router-wide middleware for
 * every request that enters the router — before route matching decides this
 * router does not handle it. As a blanket guard it answered 403 "Admin access
 * required" to every non-admin request for /api/radiology/*, including the
 * Reporting Workspace's own draft save. Route-scoped, it guards the purge
 * endpoints and nothing else.
 */

import { Router } from "express";
import { inArray } from "drizzle-orm";
import { db } from "@workspace/db";
import { pacsSettingsTable } from "@workspace/db/schema";
import { requireAdminRole, type StaffAuthRequest } from "../middleware/requireStaffAuth";
import {
  PURGE_CONFIRM_PHRASE,
  PURGE_HARD_CAP,
  PURGE_SAMPLE_LIMIT,
  findOrthancStudiesForPurge,
  resolvePurgePeriod,
  runOrthancPurge,
  type PurgePreset,
} from "../lib/pacs/orthancPurge";
import {
  RETENTION_POLICY_KEYS,
  RETENTION_PREVIEW_DEFAULT_MIN_AGE_MINUTES,
  RETENTION_PREVIEW_MAX_STUDIES,
  collectRetentionCandidates,
  evaluateRetentionPolicy,
  shapeRetentionPreview,
} from "../lib/pacs/orthancRetentionPlan";
import { auditLog } from "../lib/audit";
import { logger } from "../lib/logger";

export const orthancPurgeRouter = Router();

function parseBody(req: StaffAuthRequest): {
  preset?: PurgePreset;
  dateFrom?: string;
  dateTo?: string;
  confirm?: boolean;
  confirmPhrase?: string;
  forceLarge?: boolean;
} {
  const body = (req.body ?? {}) as Record<string, unknown>;
  return {
    preset: typeof body.preset === "string" ? (body.preset as PurgePreset) : undefined,
    dateFrom: typeof body.dateFrom === "string" ? body.dateFrom : undefined,
    dateTo: typeof body.dateTo === "string" ? body.dateTo : undefined,
    confirm: body.confirm === true,
    confirmPhrase: typeof body.confirmPhrase === "string" ? body.confirmPhrase : undefined,
    forceLarge: body.forceLarge === true,
  };
}

orthancPurgeRouter.post("/orthanc/purge/preview", requireAdminRole, async (req, res) => {
  try {
    const parsed = parseBody(req as StaffAuthRequest);
    const period = resolvePurgePeriod(parsed);
    const found = await findOrthancStudiesForPurge(period, { max: PURGE_HARD_CAP + 1 });
    if (found.error) {
      res.status(502).json({ error: found.error, period });
      return;
    }
    const overCap = found.hits.length > PURGE_HARD_CAP;
    res.json({
      period,
      count: overCap ? PURGE_HARD_CAP : found.hits.length,
      truncated: found.truncated || overCap,
      hardCap: PURGE_HARD_CAP,
      requiresForceLarge: overCap,
      sample: found.hits.slice(0, PURGE_SAMPLE_LIMIT).map((h) => ({
        orthancId: h.orthancId,
        studyInstanceUID: h.studyInstanceUID,
        accessionNumber: h.accessionNumber,
        patientName: h.patientName,
        modality: h.modality,
        studyDate: h.studyDate,
        studyDescription: h.studyDescription,
      })),
      note: overCap
        ? `More than ${PURGE_HARD_CAP} studies match. Narrow the range or confirm with forceLarge.`
        : undefined,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(400).json({ error: message });
  }
});

orthancPurgeRouter.post("/orthanc/purge", requireAdminRole, async (req, res) => {
  const staffReq = req as StaffAuthRequest;
  try {
    const parsed = parseBody(staffReq);
    if (!parsed.confirm || parsed.confirmPhrase !== PURGE_CONFIRM_PHRASE) {
      res.status(400).json({
        error: `Confirmation required. Send confirm: true and confirmPhrase: "${PURGE_CONFIRM_PHRASE}"`,
      });
      return;
    }
    const period = resolvePurgePeriod(parsed);
    const result = await runOrthancPurge({
      period,
      forceLarge: parsed.forceLarge,
      actorUserId: staffReq.staffSession?.subjectId ?? null,
      actorName: staffReq.staffSession?.subjectName ?? null,
      actorRole: staffReq.staffSession?.role ?? null,
    });
    res.json({
      ok: true,
      ...result,
      confirmPhrase: PURGE_CONFIRM_PHRASE,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err }, "Orthanc purge failed");
    const status = /more than|Narrow the date|forceLarge/i.test(message) ? 400 : 500;
    res.status(status).json({ error: message });
  }
});

// ── POST /api/radiology/orthanc/retention-preview ────────────────────────────
// "If I arm auto-retention with these numbers, which studies go?" Reads every
// study's Orthanc LastUpdate and runs the sidecar's own planner over it. Touches
// nothing: the sweep issues GETs only, and no setting is written here.
//
// One sweep at a time. This is the same Orthanc that is answering the clinic's
// viewer requests, and a double-click would otherwise stack two ~8,000-study
// metadata reads on it.
let retentionSweepInFlight = false;

orthancPurgeRouter.post("/orthanc/retention-preview", requireAdminRole, async (req, res) => {
  if (retentionSweepInFlight) {
    res.status(409).json({ error: "A retention preview is already running. Wait for it to finish." });
    return;
  }
  retentionSweepInFlight = true;
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rows = await db
      .select({ key: pacsSettingsTable.key, value: pacsSettingsTable.value })
      .from(pacsSettingsTable)
      .where(inArray(pacsSettingsTable.key, Object.values(RETENTION_POLICY_KEYS)));
    const stored = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    const policy = evaluateRetentionPolicy(stored);

    // An override is allowed so a candidate policy can be previewed before it is
    // saved. It cannot arm anything: the sidecar reads pacs_settings, not this
    // request, so previewing keep=1 changes no behaviour on the NAS.
    const requestedKeep = Number(body.keepStudies);
    const requestedTrigger = Number(body.cleanupTrigger);
    const usingRequest =
      Number.isInteger(requestedKeep) && requestedKeep > 0 &&
      Number.isInteger(requestedTrigger) && requestedTrigger > 0;
    const keep = usingRequest ? requestedKeep : Number(stored[RETENTION_POLICY_KEYS.keep]);
    const trigger = usingRequest ? requestedTrigger : Number(stored[RETENTION_POLICY_KEYS.trigger]);
    const minAgeRaw = Number(body.minAgeMinutes);
    const minAgeMinutes = Number.isInteger(minAgeRaw) && minAgeRaw >= 0
      ? minAgeRaw
      : RETENTION_PREVIEW_DEFAULT_MIN_AGE_MINUTES;

    if (!Number.isInteger(keep) || keep <= 0 || !Number.isInteger(trigger) || trigger <= keep) {
      res.status(400).json({
        error:
          "Nothing to preview: keep and trigger must be whole numbers with trigger above keep. " +
          "Save both retention numbers, or send keepStudies and cleanupTrigger with this request.",
        policyConfigured: policy.policyConfigured,
      });
      return;
    }

    const swept = await collectRetentionCandidates();
    if (swept.error) {
      res.status(502).json({ error: `Orthanc preview failed: ${swept.error}`, elapsedMs: swept.elapsedMs });
      return;
    }

    const shaped = shapeRetentionPreview(
      {
        keep,
        trigger,
        minAgeMinutes,
        numberSource: usingRequest ? "request" : "pacs_settings",
        numbersFromStore: {
          keepStudies: stored[RETENTION_POLICY_KEYS.keep] ?? null,
          cleanupTrigger: stored[RETENTION_POLICY_KEYS.trigger] ?? null,
        },
      },
      {
        enabled: policy.enabled,
        dryRun: policy.dryRun,
        policyConfigured: policy.policyConfigured,
      },
      swept,
    );
    const caveats: string[] = [
      "Ordered by Orthanc LastUpdate — the time a study arrived, not its DICOM StudyDate. " +
        "Which studies survive cannot be read off a date range.",
      `The protected window used here is ${minAgeMinutes}min. What actually applies is the sidecar's ` +
        "own MIN_STUDY_AGE_MINUTES in its container environment, which ERP cannot read.",
    ];
    if (shaped.partial) {
      caveats.push(
        `The metadata sweep stopped at ${RETENTION_PREVIEW_MAX_STUDIES} studies, so the deletable ` +
          "count is a floor, not the answer.",
      );
    }
    if (shaped.skipped > 0) {
      caveats.push(
        `${shaped.skipped} stud${shaped.skipped === 1 ? "y has" : "ies have"} no readable LastUpdate. ` +
          "The sidecar skips those too, so they are counted but never chosen.",
      );
    }
    if (policy.enabled && policy.dryRun) {
      caveats.push(
        "Auto-retention is armed but preview-only is still on, so the sidecar is logging this plan " +
          "and deleting nothing.",
      );
    }
    res.json({ ...shaped, caveats });

    void auditLog({
      userId: (req as StaffAuthRequest).staffSession?.subjectId ?? undefined,
      userName: (req as StaffAuthRequest).staffSession?.subjectName ?? "system",
      role: (req as StaffAuthRequest).staffSession?.role ?? "admin",
      action: "orthanc_retention_preview",
      module: "radiology",
      entityType: "orthanc_studies",
      newValue: JSON.stringify({
        keep,
        trigger,
        minAgeMinutes,
        numberSource: usingRequest ? "request" : "pacs_settings",
        count: shaped.plan.count,
        wouldDelete: shaped.plan.victimsTotal,
        deferred: shaped.plan.deferredTotal,
        wouldRemain: shaped.plan.wouldRemain,
      }),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err }, "Orthanc retention preview failed");
    res.status(500).json({ error: message });
  } finally {
    retentionSweepInFlight = false;
  }
});
