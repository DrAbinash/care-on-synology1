// ============================================================================
// The age contract and the sender's count — request level, tasks #14 and #15.
//
// On 28 Nov 2026 a HOPE prescription for a six-year-old never reached CARE. The
// referral row sat in HOPE's outbox as `dead / http_400`, and CARE's side of the
// transaction was a silent 400: no log line, nothing to read back. The payload
// was `patient.age = 6.5` against a validator that demanded `.int()` — CARE's
// own column is an integer, HOPE's is a decimal, and the counter types 4.5 yrs
// for a child precisely because rounding it is a lie.
//
// Two things had to change, and both are proven through the router here rather
// than by grepping the schema, because a source grep stayed green on this very
// route while it returned 400 on every send (AGENTS.md).
//   • a fractional pair is re-expressed one step down the ladder — 6.5 yrs is 78
//     months, never 7 — and the unit travels to the inbox;
//   • the completeness count is read wherever the sender writes it. HOPE puts
//     `orderedItemCount` at the top level; #1489 read `source.orderedItemCount`,
//     so `expected_item_count` was NULL on every referral in production and the
//     guard could never fire.
//
// Synthetic patients, synthetic test names, marker-scoped rows, nothing here
// contacts HOPE.
// ============================================================================
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
  portalSessionsTable,
  usersTable,
} from "@workspace/db/schema";
import { eq, inArray, like } from "drizzle-orm";
import { hashApiKey } from "../middleware/requireIntegrationPartnerAuth";
import { createTestApp, hasDatabaseUrl } from "../testSupport/apiTestApp";

const MARKER = `vitag${randomUUID().slice(0, 6)}`;
const INBOUND = "/api/integration/v1/diagnostic-referrals";
const INBOX = "/api/hope-referrals";
const PARTNER_CODE = MARKER.toUpperCase();
const RAW_KEY = `intgk_${MARKER}_${randomUUID().replace(/-/g, "")}`;
const PHONE = `9${String(Date.now()).slice(-9)}`;
const PATIENT_NAME = `Vitest Agechild ${MARKER}`;

const FOUR_TESTS = [
  { code: `${MARKER}-a`, name: `Serum Electrolytes ${MARKER}` },
  { code: `${MARKER}-b`, name: `Renal Function Panel ${MARKER}` },
  { code: `${MARKER}-c`, name: `Blood Glucose Fasting ${MARKER}` },
  { code: `${MARKER}-d`, name: `Lipid Profile ${MARKER}` },
];

/** The payload as the deployed sender writes it: count at the top level. */
function body(over: Record<string, unknown> = {}) {
  return {
    source: { org: PARTNER_CODE, patientId: `${MARKER}-uhid`, encounterId: `${MARKER}-enc`, user: "dr.vitest" },
    patient: { name: PATIENT_NAME, age: 6.5, ageUnit: "years", gender: "F", phone: PHONE },
    referringDoctor: { id: `${MARKER}-doc`, name: `Vitest Referrer ${MARKER}` },
    orderedItemCount: FOUR_TESTS.length,
    tests: FOUR_TESTS,
    ...over,
  };
}

async function stored(uuid: string) {
  const [row] = await db
    .select({
      age: diagnosticReferralsTable.patientAge,
      ageUnit: diagnosticReferralsTable.patientAgeUnit,
      dob: diagnosticReferralsTable.patientDob,
      expected: diagnosticReferralsTable.expectedItemCount,
    })
    .from(diagnosticReferralsTable)
    .where(eq(diagnosticReferralsTable.referralUuid, uuid))
    .limit(1);
  return row;
}

describe.skipIf(!hasDatabaseUrl())("referral age contract + sender count — request level", () => {
  let app: Express;
  const asPartner = { Authorization: `Bearer ${RAW_KEY}` };
  const staffToken = `${MARKER}-adm`;
  const asStaff = { Authorization: `Bearer ${staffToken}` };
  const uuids: string[] = [];

  async function send(over: Record<string, unknown> = {}) {
    const uuid = randomUUID();
    uuids.push(uuid);
    const res = await request(app).post(INBOUND).set(asPartner).send(body({ referralUuid: uuid, idempotencyKey: `${uuid}-v1`, ...over }));
    return { uuid, res };
  }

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
    const [admin] = await db.insert(usersTable).values({
      name: `Vitest Receptionist ${MARKER}`,
      email: `${MARKER}@vitest.invalid`,
      username: `${MARKER}-adm`,
      role: "admin",
    }).returning();
    await db.insert(portalSessionsTable).values({
      token: staffToken, scope: "staff", subjectId: admin.id, subjectName: admin.name, expiresAt: new Date(Date.now() + 3_600_000),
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
    await db.delete(diagnosticReferralsTable).where(like(diagnosticReferralsTable.sourcePatientId, `${MARKER}%`));
    await db.delete(integrationOutboxTable).where(inArray(integrationOutboxTable.correlationId, uuids));
    await db.delete(portalSessionsTable).where(eq(portalSessionsTable.token, staffToken));
    await db.delete(usersTable).where(eq(usersTable.username, `${MARKER}-adm`));
    await db.delete(integrationPartnerAuditLogTable).where(like(integrationPartnerAuditLogTable.partnerCode, PARTNER_CODE));
    await db.delete(integrationPartnersTable).where(eq(integrationPartnersTable.code, PARTNER_CODE));
  }, 60_000);

  it("accepts 6.5 years and stores it as 78 months", async () => {
    const { uuid, res } = await send();
    expect(res.status, res.text).toBe(201);

    const row = await stored(uuid);
    expect(row?.age, "78, not 7: rounding a child's age up is the data loss the validator caused in the other direction")
      .toBe(78);
    expect(row?.ageUnit).toBe("months");
    // The synthetic DOB stays Jan-1 of the birth year, as documented: 78 months
    // is 6 years and a half, floored to 6.
    expect(row?.dob).toBe(`${new Date().getFullYear() - 6}-01-01`);
  });

  it("carries the unit to the inbox list, which is where a bare 78 would mislead", async () => {
    const { res } = await send();
    expect(res.status, res.text).toBe(201);

    const list = await request(app).get(`${INBOX}?search=${MARKER}`).set(asStaff);
    expect(list.status, list.text).toBe(200);
    const mine = (list.body.referrals ?? []).find((r: { referralUuid: string }) => r.referralUuid === res.body.referralUuid);
    expect(mine, "the referral did not appear in the inbox list at all").toBeDefined();
    expect(mine.patientAge).toBe(78);
    expect(mine.patientAgeUnit, "78 with no unit beside it reads as a seventy-eight-year-old")
      .toBe("months");
  });

  it("leaves a whole-year age exactly as it arrived", async () => {
    const { uuid, res } = await send({
      patient: { name: PATIENT_NAME, age: 41, ageUnit: "years", gender: "M", phone: PHONE },
    });
    expect(res.status, res.text).toBe(201);
    const row = await stored(uuid);
    expect([row?.age, row?.ageUnit]).toEqual([41, "years"]);
  });

  it("stores fractional months and days in their own finer unit", async () => {
    const months = await send({ patient: { name: PATIENT_NAME, age: 1.5, ageUnit: "months", gender: "M", phone: PHONE } });
    expect(months.res.status, months.res.text).toBe(201);
    expect([ (await stored(months.uuid))?.age, (await stored(months.uuid))?.ageUnit ]).toEqual([45, "days"]);

    // 0.03 years is ~11 days. Stepping to months would round to 0 and erase the
    // child's age entirely, so the ladder keeps going while the value is nothing.
    const tiny = await send({ patient: { name: PATIENT_NAME, age: 0.03, ageUnit: "years", gender: "F", phone: PHONE } });
    expect(tiny.res.status, tiny.res.text).toBe(201);
    const tinyRow = await stored(tiny.uuid);
    expect(tinyRow?.ageUnit).toBe("days");
    expect(tinyRow?.age).toBeGreaterThan(0);
  });

  it("honours the sender's count when it is written at the top level", async () => {
    // Eight prescribed, four rows in the payload: the shape of the 27 Nov
    // symptom. Before this fix CARE read only `source.orderedItemCount`, so the
    // count was NULL and the guard was inert on every referral.
    const { uuid, res } = await send({ orderedItemCount: 8 });
    expect(res.status, res.text).toBe(201);
    expect(res.body.expectedItemCount).toBe(8);
    expect(res.body.receivedItemCount).toBe(4);
    expect(res.body.itemCountMismatch).toBe(true);
    expect((await stored(uuid))?.expected, "the ack flagged it but the row did not store it, so the inbox banner has nothing to read")
      .toBe(8);

    const events = await db
      .select({ eventType: diagnosticReferralEventsTable.eventType })
      .from(diagnosticReferralEventsTable)
      .where(eq(diagnosticReferralEventsTable.referralId, res.body.referralId));
    expect(events.some((e) => e.eventType === "referral.item_count_mismatch")).toBe(true);
  });

  it("still reads the documented 1.1 location, and prefers the top level when both are sent", async () => {
    const nestedOnly = await send({ orderedItemCount: null, source: { ...body().source, orderedItemCount: 8 } });
    expect(nestedOnly.res.status, nestedOnly.res.text).toBe(201);
    expect(nestedOnly.res.body.expectedItemCount).toBe(8);

    const both = await send({ orderedItemCount: 6, source: { ...body().source, orderedItemCount: 8 } });
    expect(both.res.status, both.res.text).toBe(201);
    expect(both.res.body.expectedItemCount, "two counts in one payload is a sender bug; the level the deployed sender writes must win")
      .toBe(6);
  });

  it("refuses an impossible age and says why, in a line with no patient data in it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const named = (issues: Array<{ path: (string | number)[] }>) => (issues ?? []).some((i) => i.path.join(".") === "patient.age");

      const negative = await send({ patient: { name: PATIENT_NAME, age: -1, ageUnit: "years", gender: "F", phone: PHONE } });
      expect(negative.res.status).toBe(400);
      expect(named(negative.res.body.details), `the 400 body must name the field: ${JSON.stringify(negative.res.body.details)}`).toBe(true);

      const text = warn.mock.calls.map((c) => String(c[0])).join("\n");
      expect(text).toContain("400 invalid referral payload");
      expect(text).toContain("patient.age");
      expect(text, "the refusal line must survive without quoting a name, a phone number or the payload")
        .not.toMatch(new RegExp(`${PATIENT_NAME}|${PHONE}`));

      const notANumber = await send({ patient: { name: PATIENT_NAME, age: "six", gender: "F", phone: PHONE } });
      expect(notANumber.res.status).toBe(400);
      expect(named(notANumber.res.body.details)).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});
