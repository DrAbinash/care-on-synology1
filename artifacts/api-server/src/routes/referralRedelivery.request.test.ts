// ============================================================================
// Re-delivered referrals must reconcile their item list — item 6, request level.
//
// Measured on production 2026-11-27: Care accepted four investigations at
// 17:41:55Z, the doctor re-saved the prescription at 17:45:25Z, and the second
// delivery — the same referral, eight investigations — reached Care at 17:45:54Z
// and was discarded, because the receiver short-circuits on referral_uuid and
// never looked at the lines. HOPE marked the row `sent`, so both screens said
// the referral was received complete. Care still holds four rows for a twelve-
// investigation sheet.
//
// Proven through the router rather than a source grep (AGENTS.md: a grep stayed
// green while the endpoint under it returned 500 on every call).
//
// Synthetic patients, synthetic test names, marker-scoped rows, nothing here
// contacts HOPE.
// ============================================================================
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { randomUUID } from "node:crypto";
import { db } from "@workspace/db";
import {
  diagnosticReferralEventsTable,
  diagnosticReferralItemsTable,
  diagnosticReferralsTable,
  integrationOutboxTable,
  integrationPartnerAuditLogTable,
  integrationPartnersTable,
} from "@workspace/db/schema";
import { eq, inArray, like } from "drizzle-orm";
import { hashApiKey } from "../middleware/requireIntegrationPartnerAuth";
import { createTestApp, hasDatabaseUrl } from "../testSupport/apiTestApp";

const MARKER = `vitem${randomUUID().slice(0, 6)}`;
const URL = "/api/integration/v1/diagnostic-referrals";
const PARTNER_CODE = MARKER.toUpperCase();
const RAW_KEY = `intgk_${MARKER}_${randomUUID().replace(/-/g, "")}`;

/** What the first delivery carried (the four Care kept). */
const KEPT = [
  { code: `${MARKER}-a`, name: `Serum Electrolytes ${MARKER}`, modality: "lab" },
  { code: `${MARKER}-b`, name: `Renal Function Panel ${MARKER}`, modality: "lab" },
  { code: `${MARKER}-c`, name: `Blood Glucose Fasting ${MARKER}`, modality: "lab" },
  { code: `${MARKER}-d`, name: `Lipid Profile ${MARKER}`, modality: "lab" },
];
const ADDED = [
  { code: `${MARKER}-e`, name: `MRI Brain Plain ${MARKER}`, modality: "radiology" },
  { code: `${MARKER}-f`, name: `USG Whole Abdomen ${MARKER}`, modality: "radiology" },
  { code: `${MARKER}-g`, name: `2D Echo ${MARKER}`, modality: "radiology" },
  { code: `${MARKER}-h`, name: `ECG ${MARKER}`, modality: "radiology" },
];

function body(uuid: string, tests: Array<Record<string, unknown>>, over: Record<string, unknown> = {}) {
  return {
    referralUuid: uuid,
    idempotencyKey: uuid,
    source: {
      org: PARTNER_CODE,
      patientId: `${MARKER}-uhid-${String(over.caseTag ?? "x")}`,
      encounterId: `${MARKER}-enc`,
      prescriptionId: `${MARKER}-rx`,
      user: "dr.vitest",
      ...(over.orderedItemCount != null ? { orderedItemCount: over.orderedItemCount } : {}),
    },
    patient: { name: `Vitest Redelivery ${MARKER}`, age: 41, gender: "M", phone: `9${String(Date.now()).slice(-9)}` },
    referringDoctor: { id: `${MARKER}-doc`, name: `Vitest Referrer ${MARKER}` },
    clinical: { department: "General Medicine", history: "Synthetic case for re-delivery reconciliation." },
    tests,
    ...(over.statusNote ? { notes: over.statusNote } : {}),
  };
}

async function itemsOf(referralId: number) {
  return db
    .select({
      lineNo: diagnosticReferralItemsTable.lineNo,
      name: diagnosticReferralItemsTable.sourceTestName,
      status: diagnosticReferralItemsTable.itemStatus,
    })
    .from(diagnosticReferralItemsTable)
    .where(eq(diagnosticReferralItemsTable.referralId, referralId))
    .orderBy(diagnosticReferralItemsTable.lineNo);
}

async function eventsOf(referralId: number) {
  return db.select().from(diagnosticReferralEventsTable).where(eq(diagnosticReferralEventsTable.referralId, referralId));
}

describe.skipIf(!hasDatabaseUrl())("re-delivered referral reconciliation — request level", () => {
  let app: Express;
  const asPartner = { Authorization: `Bearer ${RAW_KEY}` };
  const post = (payload: Record<string, unknown>) => request(app).post(URL).set(asPartner).send(payload);

  beforeAll(async () => {
    app = await createTestApp();
    await db.insert(integrationPartnersTable).values({
      code: PARTNER_CODE,
      name: `Vitest partner ${MARKER}`,
      keyHash: hashApiKey(RAW_KEY),
      keyPrefix: RAW_KEY.slice(0, 12),
      sourceOrgCode: PARTNER_CODE,
      permissions: ["diagnostic_referral:create", "diagnostic_referral:read", "diagnostic_referral:update"],
      isActive: true,
    });
  }, 120_000);

  afterAll(async () => {
    if (!hasDatabaseUrl()) return;
    const refs = await db
      .select({ id: diagnosticReferralsTable.id, uuid: diagnosticReferralsTable.referralUuid })
      .from(diagnosticReferralsTable)
      .where(like(diagnosticReferralsTable.sourcePatientId, `${MARKER}%`));
    const ids = refs.map((r) => r.id);
    if (ids.length) {
      await db.delete(diagnosticReferralEventsTable).where(inArray(diagnosticReferralEventsTable.referralId, ids));
      await db.delete(diagnosticReferralItemsTable).where(inArray(diagnosticReferralItemsTable.referralId, ids));
    }
    const uuidList = refs.map((r) => r.uuid);
    if (uuidList.length) {
      await db.delete(integrationOutboxTable).where(inArray(integrationOutboxTable.correlationId, uuidList));
    }
    await db.delete(diagnosticReferralsTable).where(like(diagnosticReferralsTable.sourcePatientId, `${MARKER}%`));
    await db.delete(integrationPartnerAuditLogTable).where(like(integrationPartnerAuditLogTable.partnerCode, PARTNER_CODE));
    await db.delete(integrationPartnersTable).where(like(integrationPartnersTable.code, PARTNER_CODE));
  }, 60_000);

  it("lands the four lines a re-save added, and says so in the response", async () => {
    const uuid = randomUUID();
    const first = await post(body(uuid, KEPT, { caseTag: "grow" }));
    expect(first.status, first.text).toBe(201);
    expect(first.body.receivedItemCount).toBe(4);

    const again = await post(body(uuid, [...KEPT, ...ADDED], { caseTag: "grow" }));
    expect(again.status, again.text).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect(again.body.itemsAdded, "this is the number that was thrown away in production")
      .toBe(4);
    expect(again.body.receivedItemCount).toBe(8);

    const rows = await itemsOf(first.body.referralId);
    expect(rows).toHaveLength(8);
    expect(rows.map((r) => r.lineNo)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(rows.slice(4).map((r) => r.name)).toEqual(ADDED.map((a) => a.name));
    // Added lines are numbered after the existing ones, never renumbered: the
    // desk quotes line numbers to the referrer.
    expect(rows.slice(0, 4).map((r) => r.name)).toEqual(KEPT.map((k) => k.name));
  });

  it("keeps the additions in the queue a staff member has to work", async () => {
    const uuid = randomUUID();
    const first = await post(body(uuid, KEPT, { caseTag: "queue" }));
    const again = await post(body(uuid, [...KEPT, ...ADDED], { caseTag: "queue" }));
    expect(again.status).toBe(200);

    const rows = await itemsOf(first.body.referralId);
    expect(rows.filter((r) => r.status === "unmapped")).toHaveLength(8);
    const [ref] = await db
      .select({ mappingStatus: diagnosticReferralsTable.mappingStatus })
      .from(diagnosticReferralsTable)
      .where(eq(diagnosticReferralsTable.id, first.body.referralId));
    expect(ref!.mappingStatus).toBe("unmapped");
    expect(again.body.mappingStatus).toBe("unmapped");
  });

  it("writes one audit event naming what arrived late, and one receipt only", async () => {
    const uuid = randomUUID();
    const first = await post(body(uuid, KEPT, { caseTag: "audit" }));
    const again = await post(body(uuid, [...KEPT, ...ADDED], { caseTag: "audit" }));
    expect(again.status).toBe(200);
    const id = first.body.referralId;

    const events = await eventsOf(id);
    expect(events.filter((e) => e.eventType === "referral.received")).toHaveLength(1);
    const rec = events.find((e) => e.eventType === "referral.redelivery_reconciled");
    expect(rec, "an invisible fix is the same dead end as a missing one").toBeDefined();
    expect(rec!.actorType).toBe("partner");
    expect(rec!.reason).toBe("redelivery_after_source_edit");
    expect(rec!.payload).toMatchObject({
      added: 4,
      addedNames: ADDED.map((a) => a.name),
      storedItemCount: 8,
    });

    // Exactly one ack to HOPE — a re-delivery must not emit a second receipt.
    const acks = await db
      .select({ id: integrationOutboxTable.id })
      .from(integrationOutboxTable)
      .where(eq(integrationOutboxTable.correlationId, uuid));
    expect(acks).toHaveLength(1);
  });

  it("is idempotent against a poller that re-sends the same body again", async () => {
    const uuid = randomUUID();
    const first = await post(body(uuid, KEPT, { caseTag: "repeat" }));
    const full = [...KEPT, ...ADDED];
    const second = await post(body(uuid, full, { caseTag: "repeat" }));
    expect(second.status).toBe(200);
    expect(second.body.itemsAdded).toBe(4);

    for (let i = 0; i < 3; i++) {
      const retry = await post(body(uuid, full, { caseTag: "repeat" }));
      expect(retry.status).toBe(200);
      expect(retry.body.itemsAdded, "a retry loop must not multiply the same prescription line")
        .toBe(0);
      expect(retry.body.receivedItemCount).toBe(8);
    }
    expect(await itemsOf(first.body.referralId)).toHaveLength(8);
  });

  it("does not duplicate a line the retry only re-typed or gave a code to", async () => {
    const uuid = randomUUID();
    const first = await post(body(uuid, [{ code: null, name: `MRI Brain Plain ${MARKER}`, modality: "radiology" }], { caseTag: "retype" }));
    const again = await post(body(uuid, [
      { code: `${MARKER}-e`, name: ` mri  brain  plain ${MARKER.toUpperCase()} `, modality: "radiology" },
    ], { caseTag: "retype" }));
    expect(again.status).toBe(200);
    expect(again.body.itemsAdded, "same investigation, different spacing and a late code — still one line")
      .toBe(0);
    expect(await itemsOf(first.body.referralId)).toHaveLength(1);
  });

  it("adopts the newer sender count so the completeness guard reads the current sheet", async () => {
    const uuid = randomUUID();
    const first = await post(body(uuid, KEPT, { caseTag: "count", orderedItemCount: 4 }));
    expect(first.body.itemCountMismatch).toBe(false);

    const again = await post(body(uuid, [...KEPT, ...ADDED], { caseTag: "count", orderedItemCount: 12 }));
    expect(again.status).toBe(200);
    expect(again.body.expectedItemCount).toBe(12);
    expect(again.body.receivedItemCount).toBe(8);
    expect(again.body.itemCountMismatch, "reconciling must not silence the guard: eight stored against a declared twelve is still a gap")
      .toBe(true);
  });

  it("reports an investigation the new sheet dropped without deleting the row", async () => {
    const uuid = randomUUID();
    const first = await post(body(uuid, [...KEPT, ...ADDED], { caseTag: "shrink" }));
    const again = await post(body(uuid, KEPT.slice(0, 2), { caseTag: "shrink" }));
    expect(again.status).toBe(200);
    expect(again.body.itemsAdded).toBe(0);

    const rows = await itemsOf(first.body.referralId);
    expect(rows, "a dropped line may already be billed; the desk decides, the receiver never deletes")
      .toHaveLength(8);
    const events = await eventsOf(first.body.referralId);
    const rec = events.find((e) => e.eventType === "referral.redelivery_reconciled");
    expect(rec?.payload).toMatchObject({
      added: 0,
      // The sheet went from eight lines to two, so six are named — in stored
      // line order, upper-cased because that is how the matcher keys them.
      withdrawn: [KEPT[2].name, KEPT[3].name, ...ADDED.map((a) => a.name)].map((n) => n.toUpperCase()),
    });
  });

  it("refuses to add lines once the referral is in fulfilment, and records the refusal", async () => {
    const uuid = randomUUID();
    const first = await post(body(uuid, KEPT, { caseTag: "billed" }));
    const id = first.body.referralId;
    await db.update(diagnosticReferralsTable).set({ status: "CARE_ORDER_CREATED" }).where(eq(diagnosticReferralsTable.id, id));

    const again = await post(body(uuid, [...KEPT, ...ADDED], { caseTag: "billed" }));
    expect(again.status, again.text).toBe(200);
    expect(again.body.itemsAdded).toBe(0);
    expect(again.body.receivedItemCount).toBe(4);
    expect(await itemsOf(id)).toHaveLength(4);

    const events = await eventsOf(id);
    const refused = events.find((e) => e.eventType === "referral.redelivery_refused");
    expect(refused, "a late line still has to reach a human, just not the order").toBeDefined();
    expect(refused!.reason).toBe("not_amendable_at_CARE_ORDER_CREATED");
    expect(refused!.payload).toMatchObject({ wouldAdd: ADDED.map((a) => a.name) });
  });

  it("leaves a plain duplicate untouched — no writes, no events, no noise", async () => {
    const uuid = randomUUID();
    const first = await post(body(uuid, KEPT, { caseTag: "silent" }));
    const id = first.body.referralId;
    const before = await eventsOf(id);
    const again = await post(body(uuid, KEPT, { caseTag: "silent" }));
    expect(again.status).toBe(200);
    expect(again.body.itemsAdded).toBe(0);
    const after = await eventsOf(id);
    expect(after).toHaveLength(before.length);
  });

  it("still answers an unauthenticated resend with a refusal, not a partial write", async () => {
    const uuid = randomUUID();
    const first = await post(body(uuid, KEPT, { caseTag: "auth" }));
    const anon = await request(app).post(URL).send(body(uuid, [...KEPT, ...ADDED], { caseTag: "auth" }));
    expect([401, 403]).toContain(anon.status);
    expect(await itemsOf(first.body.referralId)).toHaveLength(4);
  });
});
