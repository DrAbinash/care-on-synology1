// ============================================================================
// Referral completeness guard — item 3, request level.
//
// The prescription HOPE printed listed eight investigations; the referral CARE
// received carried four rows. Neither side could see it, because CARE counted
// what arrived and treated that as the truth. The contract now carries the
// sender's own count (`source.orderedItemCount`) and CARE records the
// disagreement — while STILL ACCEPTING the referral. A missing line is a
// patient-safety problem; a 400 would make it worse, because the prescription
// stays real and still has to be worked.
//
// Proven through the router, not a source grep: AGENTS.md is explicit that a
// grep stayed green while the endpoint under it returned 500 on every call.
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
// A phone that cannot collide with a seeded patient in the shared test DB.
const PHONE = `9${String(Date.now()).slice(-9)}`;
const RAW_KEY = `intgk_${MARKER}_${randomUUID().replace(/-/g, "")}`;

/** Four rows against a sender count of eight — the shape the symptom arrived in. */
const SHORT_ITEMS = [
  { code: `${MARKER}-a`, name: `Serum Electrolytes ${MARKER}` },
  { code: `${MARKER}-b`, name: `Renal Function Panel ${MARKER}` },
  { code: `${MARKER}-c`, name: `Blood Glucose Fasting ${MARKER}` },
  { code: `${MARKER}-d`, name: `Lipid Profile ${MARKER}` },
];

function body(over: Record<string, unknown> = {}) {
  return {
    source: {
      org: PARTNER_CODE,
      patientId: `${MARKER}-uhid`,
      encounterId: `${MARKER}-enc`,
      prescriptionId: `${MARKER}-rx`,
      user: "dr.vitest",
    },
    patient: { name: `Vitest Completeness ${MARKER}`, age: 41, gender: "M", phone: PHONE },
    referringDoctor: { id: `${MARKER}-doc`, name: `Vitest Referrer ${MARKER}` },
    clinical: { department: "General Medicine", history: "Synthetic case for the count guard." },
    tests: SHORT_ITEMS,
    ...over,
  };
}

describe.skipIf(!hasDatabaseUrl())("referral item-count guard — request level", () => {
  let app: Express;
  const asPartner = { Authorization: `Bearer ${RAW_KEY}` };

  beforeAll(async () => {
    app = await createTestApp();
    await db.insert(integrationPartnersTable).values({
      code: PARTNER_CODE,
      name: `Vitest partner ${MARKER}`,
      keyHash: hashApiKey(RAW_KEY),
      keyPrefix: RAW_KEY.slice(0, 12),
      sourceOrgCode: PARTNER_CODE,
      permissions: ["diagnostic_referral:create", "diagnostic_referral:read"],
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

  it("records the count the sender declared and still accepts a short referral", async () => {
    const uuid = randomUUID();
    const res = await request(app)
      .post(URL)
      .set(asPartner)
      .send(body({ referralUuid: uuid, idempotencyKey: `${uuid}-v1`, source: { ...body().source, orderedItemCount: 8 } }));

    // The whole point: a disagreeing count is a flag, never a refusal.
    expect(res.status, res.text).toBe(201);
    expect(res.body.replayed).toBe(false);
    expect(res.body.referralUuid).toBe(uuid);
    expect(res.body.expectedItemCount).toBe(8);
    expect(res.body.receivedItemCount).toBe(4);
    expect(res.body.itemCountMismatch).toBe(true);
    expect(res.body.contractVersion).toBe("1.1");

    const [row] = await db
      .select({ expected: diagnosticReferralsTable.expectedItemCount })
      .from(diagnosticReferralsTable)
      .where(eq(diagnosticReferralsTable.referralUuid, uuid));
    expect(row?.expected, "the ack said 8 but the referral row did not store it, so the inbox banner has nothing to read")
      .toBe(8);
  });

  it("writes an audit event naming the gap, so the inbox and the history agree", async () => {
    const uuid = randomUUID();
    const res = await request(app)
      .post(URL)
      .set(asPartner)
      .send(body({ referralUuid: uuid, idempotencyKey: `${uuid}-v1`, source: { ...body().source, orderedItemCount: 8 } }));
    expect(res.status, res.text).toBe(201);

    const events = await db
      .select()
      .from(diagnosticReferralEventsTable)
      .where(eq(diagnosticReferralEventsTable.referralId, res.body.referralId));
    const mismatch = events.find((e) => e.eventType === "referral.item_count_mismatch");
    expect(mismatch, "no event means nobody downstream can tell a lost line from an eight-test prescription that was always four")
      .toBeDefined();
    expect(mismatch!.reason).toBe("sender_count_differs_from_received_items");
    expect(mismatch!.actorType).toBe("system");
    expect(mismatch!.payload).toMatchObject({ expectedItemCount: 8, receivedItemCount: 4 });

    // The ack CARE sends back must carry the same numbers, or HOPE logs a clean
    // delivery for a referral its own sender flagged.
    const [outbox] = await db
      .select()
      .from(integrationOutboxTable)
      .where(eq(integrationOutboxTable.correlationId, uuid));
    expect(outbox?.payload).toMatchObject({
      expectedItemCount: 8,
      receivedItemCount: 4,
      itemCountMismatch: true,
    });
  });

  it("reports no mismatch when the counts agree", async () => {
    const uuid = randomUUID();
    const res = await request(app)
      .post(URL)
      .set(asPartner)
      .send(body({ referralUuid: uuid, idempotencyKey: `${uuid}-v1`, source: { ...body().source, orderedItemCount: SHORT_ITEMS.length } }));
    expect(res.status, res.text).toBe(201);
    expect(res.body.itemCountMismatch).toBe(false);
    const events = await db
      .select({ eventType: diagnosticReferralEventsTable.eventType })
      .from(diagnosticReferralEventsTable)
      .where(eq(diagnosticReferralEventsTable.referralId, res.body.referralId));
    expect(events.some((e) => e.eventType === "referral.item_count_mismatch")).toBe(false);
  });

  it("accepts a contract-1.0 sender that says nothing about counts", async () => {
    const uuid = randomUUID();
    const res = await request(app)
      .post(URL)
      .set(asPartner)
      .send(body({ referralUuid: uuid, idempotencyKey: `${uuid}-v1` }));
    expect(res.status, res.text).toBe(201);
    // Silence is a gap in the contract, not evidence of a lost test.
    expect(res.body.expectedItemCount).toBeNull();
    expect(res.body.itemCountMismatch, "a missing count must not be scored as a mismatch")
      .toBe(false);
    const [row] = await db
      .select({ id: diagnosticReferralsTable.id })
      .from(diagnosticReferralsTable)
      .where(eq(diagnosticReferralsTable.referralUuid, uuid));
    const events = await db
      .select({ eventType: diagnosticReferralEventsTable.eventType })
      .from(diagnosticReferralEventsTable)
      .where(eq(diagnosticReferralEventsTable.referralId, row!.id));
    expect(events.some((e) => e.eventType === "referral.item_count_mismatch")).toBe(false);
  });

  it("keeps flagging the gap on an idempotent replay", async () => {
    const uuid = randomUUID();
    const first = await request(app)
      .post(URL)
      .set(asPartner)
      .send(body({ referralUuid: uuid, idempotencyKey: `${uuid}-v1`, source: { ...body().source, orderedItemCount: 8 } }));
    expect(first.status).toBe(201);
    const again = await request(app)
      .post(URL)
      .set(asPartner)
      .send(body({ referralUuid: uuid, idempotencyKey: `${uuid}-v1`, source: { ...body().source, orderedItemCount: 8 } }));
    expect(again.status, again.text).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect(again.body.itemCountMismatch, "a resend that re-reads only the header row would drop the flag the desk has to act on")
      .toBe(true);
    expect(again.body.receivedItemCount).toBe(4);
  });

  it("refuses an unauthenticated send, so the flag cannot be forged", async () => {
    const res = await request(app).post(URL).send(body());
    expect([401, 403]).toContain(res.status);
  });
});
