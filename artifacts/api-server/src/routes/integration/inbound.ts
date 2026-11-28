// ============================================================================
// Inbound inter-org API (HOPE → CARE), v1. Mounted WITHOUT staff auth; each
// route self-applies requireIntegrationPartnerAuth with its declared, code-fixed
// permission. Versioned contract — see docs/hope-care-integration/04_API_CONTRACT.md.
// ============================================================================
import { Router } from "express";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  diagnosticReferralsTable,
  diagnosticReferralItemsTable,
  externalResultLinksTable,
  testsTable,
  packagesTable,
} from "@workspace/db";
import {
  requireIntegrationPartnerAuth,
  type IntegrationPartnerAuthRequest,
} from "../../middleware/requireIntegrationPartnerAuth";
import { ingestReferral, type ReferralIngestInput } from "../../services/integration/referralIngest";
import { normalizeAgePair } from "../../services/integration/normalize";
import { isAmendable } from "../../services/integration/referralRedelivery";
import { writeReferralEvent } from "../../services/integration/audit";
import { assertTransition, isReferralStatus } from "../../services/integration/referralStateMachine";
import type { ReferralStatus } from "@workspace/db";
import { sendWhatsAppNow, type WaMessagePurpose } from "../../services/whatsapp/WhatsAppOutbox";

export const integrationInboundRouter = Router();

// 1.1 added the optional orderedItemCount completeness anchor and accepts a
// fractional patient.age. Nothing in 1.0 changed, and a 1.0 sender is still
// accepted (both fields are nullable), so this is a version stamp for the contract
// document, not a gate.
const CONTRACT_VERSION = "1.1";

// ── Health (open) ────────────────────────────────────────────────────────────
integrationInboundRouter.get("/health", (_req, res) => {
  res.json({ ok: true, service: "care-integration-inbound", contractVersion: CONTRACT_VERSION });
});

// ── Schemas ──────────────────────────────────────────────────────────────────
const TestSchema = z.object({
  code: z.string().trim().optional().nullable(),
  name: z.string().trim().min(1, "test name required"),
  modality: z.string().trim().optional().nullable(), // lab | radiology
  category: z.string().trim().optional().nullable(),
});

const CreateReferralSchema = z.object({
  referralUuid: z.string().trim().optional().nullable(),
  idempotencyKey: z.string().trim().optional().nullable(),
  source: z.object({
    org: z.string().trim().min(1),
    patientId: z.string().trim().min(1),
    encounterId: z.string().trim().optional().nullable(),
    /** Optional clinical context label — Care does not bill differently for OPD vs IPD. */
    encounterType: z.enum(["opd", "ipd"]).optional().nullable(),
    prescriptionId: z.string().trim().optional().nullable(),
    user: z.string().trim().optional().nullable(),
    /**
     * How many investigations the sender counted. Optional: CARE must still
     * accept an older partner's payload, and a missing count is a gap in the
     * contract, not a reason to refuse a prescription.
     */
    orderedItemCount: z.number().int().positive().optional().nullable(),
  }),
  /**
   * The same count, at the level the deployed sender actually writes it. 1.1
   * documented `source.orderedItemCount`, and reading only that place made the
   * completeness guard compare NULL against itself: inert on every referral in
   * production. Both spellings are accepted, so the guard works whichever the
   * partner uses and a mismatch is a real signal rather than a silence.
   */
  orderedItemCount: z.number().int().positive().optional().nullable(),
  patient: z.object({
    name: z.string().trim().min(1),
    firstName: z.string().trim().optional().nullable(),
    lastName: z.string().trim().optional().nullable(),
    /**
     * Not `.int()`: HOPE stores age as a decimal precisely because the counter
     * enters 4.5 yrs for an infant, and the alternative it offers reception is
     * typing months into a years box. Refusing 6.5 refused the prescription. The
     * pair is re-expressed losslessly by normalizeAgePair before it is stored.
     */
    age: z.number().nonnegative().optional().nullable(),
    ageUnit: z.string().trim().optional().nullable(),
    dob: z.string().trim().optional().nullable(),
    gender: z.string().trim().optional().nullable(),
    phone: z.string().trim().optional().nullable(),
    address: z.string().trim().optional().nullable(),
    email: z.string().trim().optional().nullable(),
  }),
  referringDoctor: z.object({
    id: z.string().trim().optional().nullable(),
    name: z.string().trim().optional().nullable(),
    specialization: z.string().trim().optional().nullable(),
    registrationNo: z.string().trim().optional().nullable(),
  }).optional(),
  clinical: z.object({
    department: z.string().trim().optional().nullable(),
    history: z.string().trim().optional().nullable(),
    provisionalDiagnosis: z.string().trim().optional().nullable(),
    pregnancyStatus: z.string().trim().optional().nullable(),
  }).optional(),
  priority: z.enum(["routine", "urgent", "emergency"]).optional(),
  requestedDate: z.string().trim().optional().nullable(),
  consent: z.object({ status: z.string().trim().optional().nullable(), metadata: z.unknown().optional() }).optional(),
  attachments: z.array(z.unknown()).optional(),
  notes: z.string().trim().optional().nullable(),
  tests: z.array(TestSchema).min(1, "at least one test is required"),
});

/**
 * A refusal, in one line, with no patient data in it. `path` and `code` are the
 * only two fields of a zod issue that identify the defect; `message` can quote
 * the rejected value, which for a referral payload is a name or a phone number.
 */
function summariseIssues(issues: z.ZodIssue[]): string {
  return issues
    .slice(0, 8)
    .map((i) => `${i.path.join(".") || "<body>"}:${i.code}`)
    .join(", ") + (issues.length > 8 ? ` (+${issues.length - 8} more)` : "");
}

// ── POST /diagnostic-referrals — create/receive a referral (idempotent) ──────
integrationInboundRouter.post("/diagnostic-referrals", requireIntegrationPartnerAuth("diagnostic_referral:create"), async (req: IntegrationPartnerAuthRequest, res) => {
  const parsed = CreateReferralSchema.safeParse(req.body);
  if (!parsed.success) {
    // Every other rejection on this route leaves a trace; this one used to be
    // silent, so a partner's dead-lettered outbox row said only `http_400` and
    // the reason existed nowhere on the CARE side. Names, phone numbers and the
    // payload itself stay out of it: the field path and the zod issue code are
    // enough to say what was wrong.
    console.warn(
      `[integration] 400 invalid referral payload from partner=${req.integrationPartner?.sourceOrgCode ?? "?"}: ${summariseIssues(parsed.error.issues)}`,
    );
    res.status(400).json({ error: "Invalid referral payload", details: parsed.error.issues });
    return;
  }
  const b = parsed.data;
  const partner = req.integrationPartner!;

  // Source-organisation check (defence in depth): the credential's org must
  // match the payload's declared source org.
  if (b.source.org.toUpperCase() !== partner.sourceOrgCode.toUpperCase()) {
    res.status(403).json({ error: `Source organisation '${b.source.org}' does not match this credential's organisation '${partner.sourceOrgCode}'.` });
    return;
  }

  const encounterNote = b.source.encounterType
    ? `[${b.source.encounterType.toUpperCase()}]`
    : null;
  const agePair = normalizeAgePair(b.patient.age, b.patient.ageUnit);
  const input: ReferralIngestInput = {
    referralUuid: b.referralUuid ?? null,
    idempotencyKey: b.idempotencyKey ?? null,
    sourceOrg: b.source.org.toUpperCase(),
    sourcePatientId: b.source.patientId,
    sourceEncounterId: b.source.encounterId ?? null,
    sourcePrescriptionId: b.source.prescriptionId ?? null,
    expectedItemCount: b.orderedItemCount ?? b.source.orderedItemCount ?? null,
    createdBy: b.source.user ?? null,
    patient: {
      name: b.patient.name,
      firstName: b.patient.firstName ?? null,
      lastName: b.patient.lastName ?? null,
      age: agePair.age,
      ageUnit: agePair.ageUnit,
      dob: b.patient.dob ?? null,
      gender: b.patient.gender ?? null,
      phone: b.patient.phone ?? null,
      address: b.patient.address ?? null,
      email: b.patient.email ?? null,
    },
    referringDoctor: b.referringDoctor ? {
      sourceId: b.referringDoctor.id ?? null,
      name: b.referringDoctor.name ?? null,
      specialization: b.referringDoctor.specialization ?? null,
      registrationNo: b.referringDoctor.registrationNo ?? null,
    } : undefined,
    department: b.clinical?.department ?? null,
    clinicalHistory: b.clinical?.history ?? null,
    provisionalDiagnosis: b.clinical?.provisionalDiagnosis ?? null,
    pregnancyStatus: b.clinical?.pregnancyStatus ?? null,
    priority: b.priority ?? "routine",
    requestedDate: b.requestedDate ?? null,
    consentStatus: b.consent?.status ?? null,
    consentMetadata: b.consent?.metadata ?? null,
    attachments: b.attachments ?? [],
    notes: [encounterNote, b.notes].filter(Boolean).join(" ").trim() || null,
    items: b.tests.map((t) => ({ testCode: t.code ?? null, testName: t.name, modality: t.modality ?? null, category: t.category ?? null })),
    partnerId: partner.id,
  };

  try {
    const result = await ingestReferral(input);
    res.status(result.replayed ? 200 : 201).json({
      referralUuid: result.referralUuid,
      referralId: result.referralId,
      status: result.status,
      matchStatus: result.matchStatus,
      mappingStatus: result.mappingStatus,
      replayed: result.replayed,
      // HOPE can log its own loss: CARE counted fewer rows than the sender said
      // it prescribed, which is the splitter defect surfacing at the far end.
      expectedItemCount: result.expectedItemCount,
      receivedItemCount: result.items.length,
      itemCountMismatch: result.itemCountMismatch,
      // Non-zero only when this delivery extended a referral already received.
      itemsAdded: result.itemsAdded,
      items: result.items,
      contractVersion: CONTRACT_VERSION,
    });
  } catch (e) {
    console.error("[integration] ingest failed:", (e as Error)?.message);
    res.status(500).json({ error: "Failed to record referral" });
  }
});

// ── GET /diagnostic-referrals/:uuid — status polling ─────────────────────────
integrationInboundRouter.get("/diagnostic-referrals/:uuid", requireIntegrationPartnerAuth("diagnostic_referral:read"), async (req: IntegrationPartnerAuthRequest, res) => {
  const [ref] = await db.select().from(diagnosticReferralsTable).where(eq(diagnosticReferralsTable.referralUuid, String(req.params.uuid))).limit(1);
  if (!ref || ref.sourceOrg.toUpperCase() !== req.integrationPartner!.sourceOrgCode.toUpperCase()) {
    res.status(404).json({ error: "Referral not found" });
    return;
  }
  const items = await db.select().from(diagnosticReferralItemsTable).where(eq(diagnosticReferralItemsTable.referralId, ref.id));
  res.json({
    referralUuid: ref.referralUuid,
    status: ref.status,
    matchStatus: ref.matchStatus,
    mappingStatus: ref.mappingStatus,
    items: items.map((it) => ({ sourceTestName: it.sourceTestName, itemStatus: it.itemStatus })),
    contractVersion: CONTRACT_VERSION,
  });
});

// ── PUT /diagnostic-referrals/:uuid — amend a pending referral ───────────────
const UpdateSchema = z.object({
  clinical: z.object({ history: z.string().optional().nullable(), provisionalDiagnosis: z.string().optional().nullable() }).optional(),
  priority: z.enum(["routine", "urgent", "emergency"]).optional(),
  notes: z.string().optional().nullable(),
});
integrationInboundRouter.put("/diagnostic-referrals/:uuid", requireIntegrationPartnerAuth("diagnostic_referral:update"), async (req: IntegrationPartnerAuthRequest, res) => {
  const parsed = UpdateSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid update", details: parsed.error.issues }); return; }
  const [ref] = await db.select().from(diagnosticReferralsTable).where(eq(diagnosticReferralsTable.referralUuid, String(req.params.uuid))).limit(1);
  if (!ref || ref.sourceOrg.toUpperCase() !== req.integrationPartner!.sourceOrgCode.toUpperCase()) { res.status(404).json({ error: "Referral not found" }); return; }
  // Only amendable before CARE has created an order (brief §14). Same door a
  // re-delivery reconciles through — one list, two call sites.
  if (!isAmendable(ref.status)) {
    res.status(409).json({ error: `Referral can no longer be amended from HOPE (status ${ref.status}). Use cancellation/amendment workflow.` });
    return;
  }
  await db.update(diagnosticReferralsTable).set({
    clinicalHistory: parsed.data.clinical?.history ?? ref.clinicalHistory,
    provisionalDiagnosis: parsed.data.clinical?.provisionalDiagnosis ?? ref.provisionalDiagnosis,
    priority: parsed.data.priority ?? ref.priority,
    notes: parsed.data.notes ?? ref.notes,
  }).where(eq(diagnosticReferralsTable.id, ref.id));
  await writeReferralEvent(db, { referralId: ref.id, eventType: "referral.updated", actorType: "partner", organisation: ref.sourceOrg, reason: "amended_from_source", payload: parsed.data });
  res.json({ referralUuid: ref.referralUuid, status: ref.status, updated: true });
});

// ── POST /diagnostic-referrals/:uuid/cancel ──────────────────────────────────
integrationInboundRouter.post("/diagnostic-referrals/:uuid/cancel", requireIntegrationPartnerAuth("diagnostic_referral:cancel"), async (req: IntegrationPartnerAuthRequest, res) => {
  const reason = typeof req.body?.reason === "string" ? req.body.reason : "cancelled_by_source";
  const [ref] = await db.select().from(diagnosticReferralsTable).where(eq(diagnosticReferralsTable.referralUuid, String(req.params.uuid))).limit(1);
  if (!ref || ref.sourceOrg.toUpperCase() !== req.integrationPartner!.sourceOrgCode.toUpperCase()) { res.status(404).json({ error: "Referral not found" }); return; }
  if (!isReferralStatus(ref.status)) { res.status(409).json({ error: "Referral in unknown state" }); return; }
  try {
    assertTransition(ref.status as ReferralStatus, "CANCELLED");
  } catch {
    // Already billed / sampled / reported — cannot silently cancel (brief §14).
    res.status(409).json({ error: `Referral cannot be cancelled from HOPE at status ${ref.status}. It is already in fulfilment; use CARE's cancellation/amendment workflow.`, status: ref.status });
    return;
  }
  await db.transaction(async (tx) => {
    await tx.update(diagnosticReferralsTable).set({ status: "CANCELLED" }).where(eq(diagnosticReferralsTable.id, ref.id));
    await writeReferralEvent(tx, { referralId: ref.id, eventType: "referral.cancelled", fromStatus: ref.status, toStatus: "CANCELLED", actorType: "partner", organisation: ref.sourceOrg, reason });
  });
  res.json({ referralUuid: ref.referralUuid, status: "CANCELLED" });
});

// ── POST /diagnostic-referrals/:uuid/acknowledge — HOPE acks a critical result ─
integrationInboundRouter.post("/diagnostic-referrals/:uuid/acknowledge", requireIntegrationPartnerAuth("diagnostic_result:acknowledge"), async (req: IntegrationPartnerAuthRequest, res) => {
  const { resultLinkId, acknowledgedBy, method } = req.body ?? {};
  const [ref] = await db.select().from(diagnosticReferralsTable).where(eq(diagnosticReferralsTable.referralUuid, String(req.params.uuid))).limit(1);
  if (!ref || ref.sourceOrg.toUpperCase() !== req.integrationPartner!.sourceOrgCode.toUpperCase()) { res.status(404).json({ error: "Referral not found" }); return; }
  if (resultLinkId) {
    const [link] = await db
      .select({ id: externalResultLinksTable.id, referralId: externalResultLinksTable.referralId })
      .from(externalResultLinksTable)
      .where(eq(externalResultLinksTable.id, Number(resultLinkId)))
      .limit(1);
    if (!link || link.referralId !== ref.id) {
      res.status(409).json({ error: "resultLinkId does not belong to this referral", code: "RESULT_LINK_MISMATCH" });
      return;
    }
    await db
      .update(externalResultLinksTable)
      .set({ criticalAckStatus: "acknowledged", criticalAckBy: typeof acknowledgedBy === "string" ? acknowledgedBy : "HOPE", criticalAckAt: new Date() })
      .where(and(eq(externalResultLinksTable.id, link.id), eq(externalResultLinksTable.referralId, ref.id)));
  }
  await writeReferralEvent(db, { referralId: ref.id, eventType: "result.acknowledged", actorType: "partner", organisation: ref.sourceOrg, actorName: typeof acknowledgedBy === "string" ? acknowledgedBy : null, reason: typeof method === "string" ? method : null });
  res.json({ acknowledged: true });
});

// ── GET /catalogue — partner pull of Care active tests/packages (read-only) ─
// Prices are Care's own catalogue — Hope must not treat them as Hope Hospital /
// Hope Medicals billing rates. No finance coupling.
integrationInboundRouter.get("/catalogue", requireIntegrationPartnerAuth("diagnostic_referral:read"), async (_req: IntegrationPartnerAuthRequest, res) => {
  const tests = await db
    .select({
      code: testsTable.code,
      name: testsTable.name,
      category: testsTable.category,
      department: testsTable.department,
      price: testsTable.price,
      duration: testsTable.duration,
      roomNumber: testsTable.roomNumber,
      description: testsTable.description,
      isActive: testsTable.isActive,
    })
    .from(testsTable)
    .where(eq(testsTable.isActive, true));
  const packages = await db
    .select({
      code: packagesTable.packageCode,
      name: packagesTable.name,
      price: packagesTable.price,
      description: packagesTable.description,
      isActive: packagesTable.isActive,
    })
    .from(packagesTable)
    .where(eq(packagesTable.isActive, true));
  res.json({
    contractVersion: CONTRACT_VERSION,
    sourceOrg: "CARE",
    note: "Care Diagnostics catalogue only — billing remains on Care books.",
    tests,
    packages,
    exportedAt: new Date().toISOString(),
  });
});

// ── POST /whatsapp/messages — HOPE enqueues patient WhatsApp via CARE outbox ─
// prep_instructions is accepted from Hope but mapped to manual_staff_send so we
// do not need a new WhatsApp settings toggle (still Care-attributed Meta traffic).
const HOPE_WA_PURPOSES = [
  "manual_staff_send", "appointment_reminder", "report_ready", "bill_created", "prep_instructions",
] as const;

const HopeWhatsappSchema = z.object({
  recipientPhone: z.string().trim().min(1),
  messagePurpose: z.enum(HOPE_WA_PURPOSES),
  text: z.string().trim().min(1).max(4096),
  idempotencyKey: z.string().trim().optional(),
  patientId: z.number().int().positive().optional().nullable(),
  sourceOrg: z.string().trim().optional(),
});

integrationInboundRouter.post("/whatsapp/messages", requireIntegrationPartnerAuth("whatsapp:enqueue"), async (req: IntegrationPartnerAuthRequest, res) => {
  const parsed = HopeWhatsappSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid payload", details: parsed.error.flatten() });
    return;
  }
  const body = parsed.data;
  const partnerOrg = req.integrationPartner!.sourceOrgCode.toUpperCase();
  if (body.sourceOrg && body.sourceOrg.toUpperCase() !== partnerOrg) {
    res.status(403).json({ error: `sourceOrg must match partner organisation '${partnerOrg}'` });
    return;
  }

  const purpose: WaMessagePurpose =
    body.messagePurpose === "prep_instructions" ? "manual_staff_send" : body.messagePurpose;

  const result = await sendWhatsAppNow({
    recipientPhone: body.recipientPhone,
    messagePurpose: purpose,
    text: body.text,
    patientId: body.patientId ?? null,
    idempotencyKey: body.idempotencyKey,
    createdBy: `hope:${req.integrationPartner!.code}`,
  });

  if (!result.ok && !result.skipped) {
    res.status(502).json({ ok: false, error: result.error ?? "WhatsApp enqueue failed", outboxId: result.outboxId });
    return;
  }
  res.json({
    ok: true,
    skipped: result.skipped ?? false,
    messageId: result.messageId ?? null,
    outboxId: result.outboxId ?? null,
    error: result.error ?? null,
  });
});
