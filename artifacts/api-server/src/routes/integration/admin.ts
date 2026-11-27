// ============================================================================
// Integration admin console API. Mounted with requireStaffAuth + requireAdminRole.
//   • Provision inbound partners (issue/rotate hashed API keys — shown once).
//   • Manage the service catalogue mapping layer (unmapped review, retire).
//   • Failed-integrations view (dead/failed outbox) + manual retry + reconcile.
// Additive; touches no frozen surface.
// ============================================================================
import { Router } from "express";
import { z } from "zod";
import { and, asc, desc, eq, inArray, or, ilike, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  integrationPartnersTable,
  serviceCatalogueMappingsTable,
  serviceCatalogueMappingSynonymsTable,
  integrationOutboxTable,
  integrationDeliveryAttemptsTable,
} from "@workspace/db";
import type { StaffAuthRequest } from "../../middleware/requireStaffAuth";
import { generateIntegrationKey, hashApiKey, ALLOWED_INTEGRATION_PERMISSIONS } from "../../middleware/requireIntegrationPartnerAuth";
import { normalizeTestName } from "../../services/integration/normalize";
import { describeTarget, ensureManualMapping } from "../../services/integration/catalogueMapping";
import { applyMappingToUnmappedItems, listUnmappedItemNames } from "../../services/integration/referralRemap";
import { retryOutboxEvent, dispatchPendingOutbox } from "../../services/integration/outbox";
import { probeCallbackRoute } from "../../services/integration/callbackProbe";
import { classifyCallbackError } from "../../lib/callbackFailure";
import { reconcileResults } from "../../services/integration/resultsEmitter";
import { reconcileStatuses } from "../../services/integration/statusReconciler";
import { escalateCriticalResults } from "../../services/integration/criticalEscalation";

export const integrationAdminRouter = Router();
const staffName = (req: StaffAuthRequest) => req.staffSession?.subjectName ?? "admin";

/** Plain-language labels for the admin UI (doctor-friendly). */
export const INTEGRATION_PERMISSION_LABELS: Record<string, { label: string; hint: string }> = {
  "diagnostic_referral:create": { label: "Receive lab orders from Hope", hint: "Hope can send prescribed investigations to CARE." },
  "diagnostic_referral:update": { label: "Update referrals from Hope", hint: "Hope can amend a pending referral." },
  "diagnostic_referral:cancel": { label: "Cancel referrals from Hope", hint: "Hope can cancel a referral before it is fulfilled." },
  "diagnostic_referral:read": { label: "Read referral status", hint: "Hope can query referral progress." },
  "diagnostic_result:acknowledge": { label: "Acknowledge critical results", hint: "Hope clinicians can ack critical values back to CARE." },
  "whatsapp:enqueue": { label: "Send WhatsApp from Hope Hospital", hint: "Hope uses CARE's WhatsApp number for follow-ups & billing (one bill, no duplicate API)." },
};

export const HOPE_DEFAULT_PERMISSIONS = [...ALLOWED_INTEGRATION_PERMISSIONS];

integrationAdminRouter.get("/permissions", (_req, res) => {
  res.json({
    permissions: [...ALLOWED_INTEGRATION_PERMISSIONS].map((id) => ({
      id,
      label: INTEGRATION_PERMISSION_LABELS[id]?.label ?? id,
      hint: INTEGRATION_PERMISSION_LABELS[id]?.hint ?? "",
    })),
    hopeDefaults: HOPE_DEFAULT_PERMISSIONS,
  });
});

// ── Partners ─────────────────────────────────────────────────────────────────
integrationAdminRouter.get("/partners", async (_req, res) => {
  const rows = await db.select().from(integrationPartnersTable).orderBy(desc(integrationPartnersTable.createdAt));
  res.json({ partners: rows.map((p) => ({ id: p.id, code: p.code, name: p.name, direction: p.direction, keyPrefix: p.keyPrefix, callbackUrl: p.callbackUrl, sourceOrgCode: p.sourceOrgCode, permissions: p.permissions, rateLimitPerMin: p.rateLimitPerMin, isActive: p.isActive, lastUsedAt: p.lastUsedAt }) ) });
});

const CreatePartnerSchema = z.object({
  code: z.string().trim().min(2).max(32),
  name: z.string().trim().min(2),
  sourceOrgCode: z.string().trim().optional(),
  callbackUrl: z.string().trim().url().optional().nullable(),
  permissions: z.array(z.string()).optional(),
  isActive: z.boolean().optional(),
});
integrationAdminRouter.post("/partners", async (req: StaffAuthRequest, res) => {
  const parsed = CreatePartnerSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid body", details: parsed.error.issues }); return; }
  const perms = (parsed.data.permissions ?? HOPE_DEFAULT_PERMISSIONS).filter((p) => ALLOWED_INTEGRATION_PERMISSIONS.has(p));
  const rawKey = generateIntegrationKey();
  try {
    const [partner] = await db.insert(integrationPartnersTable).values({
      code: parsed.data.code.toUpperCase(),
      name: parsed.data.name,
      sourceOrgCode: (parsed.data.sourceOrgCode ?? parsed.data.code).toUpperCase(),
      callbackUrl: parsed.data.callbackUrl ?? null,
      keyHash: hashApiKey(rawKey),
      keyPrefix: rawKey.slice(0, 14),
      permissions: perms as never,
      isActive: parsed.data.isActive ?? true,
      createdBy: staffName(req),
    }).returning();
    // The raw key is returned ONCE and never stored in plaintext.
    res.status(201).json({ partner: { id: partner.id, code: partner.code, keyPrefix: partner.keyPrefix }, apiKey: rawKey, note: "Store this key now — it is shown only once." });
  } catch (e) {
    if ((e as { code?: string })?.code === "23505") { res.status(409).json({ error: `Partner code '${parsed.data.code}' already exists.` }); return; }
    throw e;
  }
});

integrationAdminRouter.post("/partners/:id/rotate-key", async (req, res) => {
  const id = Number(req.params.id);
  const rawKey = generateIntegrationKey();
  const [updated] = await db.update(integrationPartnersTable).set({ keyHash: hashApiKey(rawKey), keyPrefix: rawKey.slice(0, 14) }).where(eq(integrationPartnersTable.id, id)).returning();
  if (!updated) { res.status(404).json({ error: "Partner not found" }); return; }
  res.json({ apiKey: rawKey, keyPrefix: updated.keyPrefix, note: "Store this key now — it is shown only once." });
});

const UpdatePartnerSchema = z.object({ isActive: z.boolean().optional(), callbackUrl: z.string().url().nullable().optional(), permissions: z.array(z.string()).optional(), rateLimitPerMin: z.number().int().positive().optional() });
integrationAdminRouter.put("/partners/:id", async (req, res) => {
  const id = Number(req.params.id);
  const parsed = UpdatePartnerSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid body" }); return; }
  const set: Record<string, unknown> = {};
  if (parsed.data.isActive !== undefined) set.isActive = parsed.data.isActive;
  if (parsed.data.callbackUrl !== undefined) set.callbackUrl = parsed.data.callbackUrl;
  if (parsed.data.rateLimitPerMin !== undefined) set.rateLimitPerMin = parsed.data.rateLimitPerMin;
  if (parsed.data.permissions) set.permissions = parsed.data.permissions.filter((p) => ALLOWED_INTEGRATION_PERMISSIONS.has(p)) as never;
  const [updated] = await db.update(integrationPartnersTable).set(set).where(eq(integrationPartnersTable.id, id)).returning();
  if (!updated) { res.status(404).json({ error: "Partner not found" }); return; }
  res.json({ ok: true });
});

// ── Catalogue mappings ───────────────────────────────────────────────────────
integrationAdminRouter.get("/mappings", async (req, res) => {
  const status = String(req.query.status ?? "");
  const search = String(req.query.search ?? "").trim();
  const conds: ReturnType<typeof eq>[] = [];
  if (status) conds.push(eq(serviceCatalogueMappingsTable.mappingStatus, status));
  if (search) conds.push(or(ilike(serviceCatalogueMappingsTable.sourceName, `%${search}%`), ilike(serviceCatalogueMappingsTable.sourceCode, `%${search}%`)) as ReturnType<typeof eq>);
  const rows = await db.select().from(serviceCatalogueMappingsTable).where(conds.length ? and(...conds) : undefined).orderBy(desc(serviceCatalogueMappingsTable.createdAt)).limit(500);
  res.json({ mappings: rows });
});

const CreateMappingSchema = z.object({
  sourceSystem: z.string().trim().default("HOPE"),
  sourceCode: z.string().trim().optional().nullable(),
  sourceName: z.string().trim().min(1),
  sourceModality: z.string().trim().optional().nullable(),
  careTestId: z.number().int().positive().optional().nullable(),
  carePackageId: z.number().int().positive().optional().nullable(),
  careDisplayName: z.string().trim().optional().nullable(),
  department: z.string().trim().optional().nullable(),
  modality: z.string().trim().optional().nullable(),
  specimenType: z.string().trim().optional().nullable(),
  mappingType: z.string().trim().optional(),
  mappingStatus: z.enum(["active", "pending_review", "retired"]).optional(),
  synonyms: z.array(z.string()).optional(),
});
integrationAdminRouter.post("/mappings", async (req: StaffAuthRequest, res) => {
  const parsed = CreateMappingSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid body", details: parsed.error.issues }); return; }
  if (!parsed.data.careTestId && !parsed.data.carePackageId && (parsed.data.mappingStatus ?? "pending_review") === "active") {
    res.status(400).json({ error: "An active mapping must target a CARE test or package." }); return;
  }
  const created = await db.transaction(async (tx) => {
    const [m] = await tx.insert(serviceCatalogueMappingsTable).values({
      sourceSystem: parsed.data.sourceSystem.toUpperCase(),
      sourceCode: parsed.data.sourceCode ?? null,
      sourceName: parsed.data.sourceName,
      sourceNameNormalized: normalizeTestName(parsed.data.sourceName),
      sourceModality: parsed.data.sourceModality ?? null,
      careTestId: parsed.data.careTestId ?? null,
      carePackageId: parsed.data.carePackageId ?? null,
      careDisplayName: parsed.data.careDisplayName ?? null,
      department: parsed.data.department ?? null,
      modality: parsed.data.modality ?? null,
      specimenType: parsed.data.specimenType ?? null,
      mappingType: parsed.data.mappingType ?? (parsed.data.carePackageId ? "one_to_package" : "one_to_one"),
      mappingStatus: parsed.data.mappingStatus ?? "pending_review",
      confidence: "100",
      createdBy: staffName(req),
    }).returning();
    for (const syn of parsed.data.synonyms ?? []) {
      if (syn.trim()) await tx.insert(serviceCatalogueMappingSynonymsTable).values({ mappingId: m.id, synonym: syn.trim(), synonymNormalized: normalizeTestName(syn) }).catch(() => {});
    }
    return m;
  });
  res.status(201).json({ mapping: created });
});

integrationAdminRouter.put("/mappings/:id", async (req, res) => {
  const id = Number(req.params.id);
  const schema = z.object({ mappingStatus: z.enum(["active", "pending_review", "retired"]).optional(), careTestId: z.number().int().positive().nullable().optional(), carePackageId: z.number().int().positive().nullable().optional(), isActive: z.boolean().optional() });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid body" }); return; }
  const set: Record<string, unknown> = { ...parsed.data };
  if (parsed.data.mappingStatus === "retired") set.effectiveTo = new Date();
  const [updated] = await db.update(serviceCatalogueMappingsTable).set(set).where(eq(serviceCatalogueMappingsTable.id, id)).returning();
  if (!updated) { res.status(404).json({ error: "Mapping not found" }); return; }
  res.json({ mapping: updated });
});

// ── The review queue that reflects reality ─────────────────────────────────
// This panel used to read "Nothing pending." from `GET /mappings?status=pending
// _review`. Inbound ingest never writes a `pending_review` row — it stores the
// unresolved line as `diagnostic_referral_items.item_status='unmapped'` — so the
// query could only ever return rows an admin had typed by hand, and the panel
// stayed all-clear while referral after referral sat unsolvable in the inbox.
// Count the lines that are actually stuck instead.
integrationAdminRouter.get("/unmapped-items", async (_req, res) => {
  const { items: stuck, truncated } = await listUnmappedItemNames(db);
  const norms = [...new Set(stuck.map((s) => normalizeTestName(s.sourceTestName)))];
  const related = norms.length
    ? await db
        .select({
          id: serviceCatalogueMappingsTable.id,
          sourceSystem: serviceCatalogueMappingsTable.sourceSystem,
          sourceNameNormalized: serviceCatalogueMappingsTable.sourceNameNormalized,
          mappingStatus: serviceCatalogueMappingsTable.mappingStatus,
          isActive: serviceCatalogueMappingsTable.isActive,
          careTestId: serviceCatalogueMappingsTable.careTestId,
          carePackageId: serviceCatalogueMappingsTable.carePackageId,
          careDisplayName: serviceCatalogueMappingsTable.careDisplayName,
        })
        .from(serviceCatalogueMappingsTable)
        .where(inArray(serviceCatalogueMappingsTable.sourceNameNormalized, norms))
    : [];

  const byNorm = new Map<string, typeof related>();
  for (const m of related) {
    const bucket = byNorm.get(m.sourceNameNormalized) ?? [];
    bucket.push(m);
    byNorm.set(m.sourceNameNormalized, bucket);
  }

  res.json({
    items: stuck.map((s) => {
      const rel = byNorm.get(normalizeTestName(s.sourceTestName)) ?? [];
      const active = rel.filter((m) => m.mappingStatus === "active" && m.isActive);
      return {
        ...s,
        // An ACTIVE mapping next to a still-unmapped line means the catalogue
        // already knows the answer and only this referral has to be re-run —
        // one "Apply" press, not a fresh judgement call.
        activeMappings: active,
        // A non-ACTIVE mapping next to a still-unmapped line: somebody started this
        // mapping and never approved it, so the answer may already exist as a draft.
        draftMappings: rel.filter((m) => !(m.mappingStatus === "active" && m.isActive)),
      };
    }),
    truncated,
  });
});

const ResolveUnmappedSchema = z.object({
  sourceSystem: z.string().trim().optional(),
  sourceName: z.string().trim().min(1),
  sourceCode: z.string().trim().optional().nullable(),
  sourceModality: z.string().trim().optional().nullable(),
  careTestId: z.number().int().positive().optional(),
  carePackageId: z.number().int().positive().optional(),
  applyToOpenReferrals: z.boolean().optional(),
});
integrationAdminRouter.post("/unmapped-items/resolve", async (req: StaffAuthRequest, res) => {
  const parsed = ResolveUnmappedSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid body", details: parsed.error.issues }); return; }
  if (!parsed.data.careTestId && !parsed.data.carePackageId) {
    res.status(400).json({ error: "careTestId or carePackageId required" }); return;
  }
  const target = await describeTarget(db, { careTestId: parsed.data.careTestId, carePackageId: parsed.data.carePackageId });
  if (!target) {
    res.status(400).json({ error: parsed.data.careTestId ? "CARE test not found" : "CARE package not found" });
    return;
  }
  const sourceSystem = (parsed.data.sourceSystem ?? "HOPE").toUpperCase();

  const result = await db.transaction(async (tx) => {
    const ensured = await ensureManualMapping(tx, {
      sourceSystem,
      sourceName: parsed.data.sourceName,
      sourceCode: parsed.data.sourceCode ?? null,
      sourceModality: parsed.data.sourceModality ?? null,
      careTestId: parsed.data.careTestId ?? null,
      carePackageId: parsed.data.carePackageId ?? null,
      careDisplayName: target.careDisplayName,
      department: target.department,
      modality: target.modality,
      createdBy: staffName(req),
    });
    const backfill = parsed.data.applyToOpenReferrals === false
      ? { items: 0, referrals: 0 }
      : await applyMappingToUnmappedItems(tx, {
          sourceSystem,
          sourceName: parsed.data.sourceName,
          target: {
            mappingId: ensured.mappingId,
            careTestId: parsed.data.careTestId ?? null,
            carePackageId: parsed.data.carePackageId ?? null,
            careDisplayName: target.careDisplayName,
            department: target.department,
            modality: target.modality,
          },
          actor: staffName(req),
        });
    return { mappingId: ensured.mappingId, reusedMapping: ensured.reused, ...backfill };
  });

  res.json(result);
});

// ── Failed integrations (outbox) ─────────────────────────────────────────────
// Stuck first, oldest first. `ORDER BY created_at DESC` made this list a news
// feed: with more than 200 matching rows, the event that DEAD-LETTERED weeks ago
// was not on the page at all — while the retrying ones, which need nobody, filled
// it. A queue of failures has to surface the failure a person has to act on,
// measured at 200 pending rows + 1 dead: the dead row was absent (see
// integrationAdminOutbox.request.test.ts).
integrationAdminRouter.get("/outbox", async (req, res) => {
  const status = String(req.query.status ?? "");
  const conds: ReturnType<typeof eq>[] = [];
  if (status) conds.push(inArray(integrationOutboxTable.status, status.split(",")) as ReturnType<typeof eq>);
  const stuckFirst = sql`CASE ${integrationOutboxTable.status}
      WHEN 'dead' THEN 0
      WHEN 'sending' THEN 1
      WHEN 'pending' THEN 2
      ELSE 3 END`;
  const rows = await db.select().from(integrationOutboxTable).where(conds.length ? and(...conds) : undefined)
    .orderBy(stuckFirst, asc(integrationOutboxTable.createdAt), asc(integrationOutboxTable.id))
    .limit(200);
  // `errorHelp` turns the stored token into what happened and what fixes it, in the
  // same words the Test-connection probe uses. The raw `lastError` stays on the row:
  // it is the evidence, and a paraphrase must not be the only thing left.
  res.json({ events: rows.map((e) => ({ ...e, errorHelp: classifyCallbackError(e.lastError) })) });
});

integrationAdminRouter.get("/outbox/:id/attempts", async (req, res) => {
  const id = Number(req.params.id);
  const rows = await db.select().from(integrationDeliveryAttemptsTable).where(eq(integrationDeliveryAttemptsTable.outboxId, id)).orderBy(desc(integrationDeliveryAttemptsTable.createdAt));
  res.json({ attempts: rows.map((a) => ({ ...a, errorHelp: classifyCallbackError(a.error) })) });
});

/**
 * Retry, and say what the row was failing on. An operator who just pressed Retry on a
 * DNS failure needs to be told that nothing was fixed, not shown "Event re-queued
 * for delivery." — which is true and useless, and is how 23 rows got re-queued twice.
 */
integrationAdminRouter.post("/outbox/:id/retry", async (req, res) => {
  const id = Number(req.params.id);
  const [before] = await db
    .select({ status: integrationOutboxTable.status, lastError: integrationOutboxTable.lastError, attempts: integrationOutboxTable.attempts, maxAttempts: integrationOutboxTable.maxAttempts, partnerId: integrationOutboxTable.partnerId })
    .from(integrationOutboxTable)
    .where(eq(integrationOutboxTable.id, id))
    .limit(1);
  if (!before) { res.status(404).json({ error: "Event not found" }); return; }
  await retryOutboxEvent(id);
  res.json({ ok: true, previousStatus: before.status, previousError: before.lastError, errorHelp: classifyCallbackError(before.lastError) });
});

// ── Test connection (the callback route CARE itself delivers through) ─────────
// Read-only, admin-only, and it takes no URL: the only address it can probe is the one
// already configured for the partner, so this is not a general-purpose fetch.
integrationAdminRouter.get("/callback-probe", async (req, res) => {
  const partnerIdRaw = req.query.partnerId;
  const partnerId = partnerIdRaw == null || partnerIdRaw === "" ? null : Number(partnerIdRaw);
  if (partnerId != null && !Number.isFinite(partnerId)) { res.status(400).json({ error: "partnerId must be a number" }); return; }
  try {
    const probe = await probeCallbackRoute(partnerId);
    res.json({ probe });
  } catch (e) {
    // Never forward a transport message here: it can carry the URL including any
    // userinfo, and the secret is never part of a probe.
    res.status(502).json({ probe: { attempted: false, reachable: false, summary: "The probe could not run. Check the callback URL and signing secret on the partner." } });
  }
});

// Manual dispatch / reconcile triggers (also driven by cron).
integrationAdminRouter.post("/dispatch-outbox", async (_req, res) => {
  const r = await dispatchPendingOutbox({ limit: 50 });
  res.json(r);
});
integrationAdminRouter.post("/reconcile-results", async (_req, res) => {
  const statuses = await reconcileStatuses({ limit: 100 });
  const results = await reconcileResults({ limit: 100 });
  const escalations = await escalateCriticalResults({ limit: 50 });
  res.json({ statuses, results, escalations });
});
