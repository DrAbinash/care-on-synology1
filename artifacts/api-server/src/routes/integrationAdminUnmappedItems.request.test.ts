// ============================================================================
// The "test names CARE could not price" queue has to count reality — item 2,
// request level.
//
// The admin screen used to answer "Nothing pending." from a query on rows a
// referral never becomes, while every referral in the screenshot was blocked on
// an unmapped line. The two numbers came from different tables. The queue now
// reads `diagnostic_referral_items` where `item_status = 'unmapped'`, and
// resolving one name backfills the referrals that are already stuck.
//
// The backfill has to stop at the closed ones: rewriting a CANCELLED or DELIVERED
// referral would claim a booking that never happened. Both halves of that rule are
// asserted with the SAME wording on an open and a closed referral — with only one
// of the two present, an unfiltered UPDATE would pass by accident.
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
  portalSessionsTable,
  serviceCatalogueMappingSynonymsTable,
  serviceCatalogueMappingsTable,
  testsTable,
  usersTable,
} from "@workspace/db/schema";
import { and, eq, inArray, like } from "drizzle-orm";
import { hashApiKey } from "../middleware/requireIntegrationPartnerAuth";
import { normalizeTestName } from "../services/integration/normalize";
import { createTestApp, hasDatabaseUrl } from "../testSupport/apiTestApp";

const MARKER = randomUUID().slice(0, 8);
const PARTNER_CODE = `VQUE${MARKER.slice(0, 4).toUpperCase()}`;
const RAW_KEY = `intgk_vque_${MARKER}${randomUUID().replace(/-/g, "")}`;
const PHONE = `9${String(Date.now()).slice(-9)}`;

// One wording shared by four lines (what a ward actually sends), one wording that
// sits on both a cancelled and an open referral, one kept for the no-backfill run.
const NAME_SHARED = `Thyroid Profile Quantitative ${MARKER}`;
const NAME_CLOSED = `Cardiac Risk Markers ${MARKER}`;
const NAME_NOMAP = `Vitamin D Assay Total ${MARKER}`;
const NAME_OTHER = `Zebrafish Clarity Assay ${MARKER}`;
const NAME_PAIR = `CSF Culture Serial ${MARKER}`;

const INBOUND = "/api/integration/v1/diagnostic-referrals";
const ADMIN = "/api/integration/admin";

type QueueItem = {
  sourceTestName: string;
  itemCount: number;
  referralCount: number;
  hasUrgent: boolean;
  firstSeen: string | null;
  activeMappings: Array<{ id: number }>;
  draftMappings: Array<{ id: number }>;
};

/** Items stored with exactly this HOPE wording, optionally on one referral. */
function bySourceName(sourceTestName: string, referralId?: number) {
  return referralId
    ? and(eq(diagnosticReferralItemsTable.sourceTestName, sourceTestName), eq(diagnosticReferralItemsTable.referralId, referralId))
    : eq(diagnosticReferralItemsTable.sourceTestName, sourceTestName);
}

describe.skipIf(!hasDatabaseUrl())("unmapped-item queue — request level", () => {
  let app: Express;
  let careTestId = 0;
  let closedReferralId = 0;
  const admin = { Authorization: "" };
  const nurse = { Authorization: "" };
  const uuids: string[] = [];
  const referralIds: number[] = [];

  async function receive(names: string[], priority = "routine"): Promise<number> {
    const uuid = randomUUID();
    const res = await request(app).post(INBOUND).set({ Authorization: `Bearer ${RAW_KEY}` }).send({
      referralUuid: uuid,
      idempotencyKey: `${uuid}-v1`,
      source: { org: PARTNER_CODE, patientId: `${MARKER}-${uuid.slice(0, 4)}` },
      patient: { name: `Vitest Queue ${MARKER}`, age: 52, gender: "M", phone: PHONE },
      priority,
      tests: names.map((name) => ({ name })),
    });
    expect(res.status, res.text).toBe(201);
    uuids.push(uuid);
    referralIds.push(res.body.referralId);
    return res.body.referralId;
  }

  async function queue(): Promise<{ items: QueueItem[]; truncated: boolean }> {
    const res = await request(app).get(`${ADMIN}/unmapped-items`).set(admin);
    expect(res.status, res.text).toBe(200);
    return res.body;
  }

  const find = (items: QueueItem[], name: string) => items.find((i) => i.sourceTestName === name);

  beforeAll(async () => {
    app = await createTestApp();
    const [test] = await db.insert(testsTable).values({
      code: `${MARKER}-T`,
      name: `Vitest Thyroid Profile ${MARKER}`,
      category: "Endocrinology",
      price: "600",
      duration: "20",
      department: "Pathology",
      isActive: true,
    }).returning();
    careTestId = test.id;
    await db.insert(integrationPartnersTable).values({
      code: PARTNER_CODE,
      name: `Vitest partner ${MARKER}`,
      keyHash: hashApiKey(RAW_KEY),
      sourceOrgCode: PARTNER_CODE,
      permissions: ["diagnostic_referral:create"],
      isActive: true,
    });
    const [adm] = await db.insert(usersTable).values({
      name: `Vitest Integration Admin ${MARKER}`,
      email: `${MARKER}@vitest.invalid`,
      username: `${MARKER}-adm`,
      role: "admin",
      permissions: JSON.stringify([]),
      pin: "0000",
      isActive: true,
    }).returning();
    const [nur] = await db.insert(usersTable).values({
      name: `Vitest Queue Nurse ${MARKER}`,
      email: `${MARKER}-nur@vitest.invalid`,
      username: `${MARKER}-nur`,
      role: "nurse",
      permissions: JSON.stringify(["/reports"]),
      pin: "0000",
      isActive: true,
    }).returning();
    const adminToken = `${MARKER}-adm-${randomUUID()}`;
    const nurseToken = `${MARKER}-nur-${randomUUID()}`;
    await db.insert(portalSessionsTable).values([
      { token: adminToken, scope: "staff", subjectId: adm.id, subjectName: adm.name, expiresAt: new Date(Date.now() + 3_600_000) },
      { token: nurseToken, scope: "staff", subjectId: nur.id, subjectName: nur.name, expiresAt: new Date(Date.now() + 3_600_000) },
    ]);
    admin.Authorization = `Bearer ${adminToken}`;
    nurse.Authorization = `Bearer ${nurseToken}`;

    await receive([NAME_SHARED, NAME_SHARED, NAME_SHARED], "urgent");
    await receive([NAME_SHARED]);
    closedReferralId = await receive([NAME_CLOSED]);
    await receive([NAME_CLOSED]);
    await db
      .update(diagnosticReferralsTable)
      .set({ status: "CANCELLED" })
      .where(eq(diagnosticReferralsTable.id, closedReferralId));
    await receive([NAME_NOMAP]);
  }, 180_000);

  afterAll(async () => {
    if (!hasDatabaseUrl()) return;
    if (referralIds.length) {
      await db.delete(diagnosticReferralEventsTable).where(inArray(diagnosticReferralEventsTable.referralId, referralIds));
      await db.delete(diagnosticReferralItemsTable).where(inArray(diagnosticReferralItemsTable.referralId, referralIds));
    }
    await db.delete(diagnosticReferralsTable).where(like(diagnosticReferralsTable.sourcePatientId, `${MARKER}%`));
    if (uuids.length) {
      await db.delete(integrationOutboxTable).where(inArray(integrationOutboxTable.correlationId, uuids));
    }
    const maps = await db
      .select({ id: serviceCatalogueMappingsTable.id })
      .from(serviceCatalogueMappingsTable)
      .where(like(serviceCatalogueMappingsTable.sourceName, `%${MARKER}%`));
    if (maps.length) {
      await db.delete(serviceCatalogueMappingSynonymsTable).where(inArray(serviceCatalogueMappingSynonymsTable.mappingId, maps.map((m) => m.id)));
    }
    await db.delete(serviceCatalogueMappingsTable).where(like(serviceCatalogueMappingsTable.sourceName, `%${MARKER}%`));
    await db.delete(testsTable).where(eq(testsTable.id, careTestId));
    await db.delete(integrationPartnerAuditLogTable).where(like(integrationPartnerAuditLogTable.partnerCode, PARTNER_CODE));
    await db.delete(integrationPartnersTable).where(eq(integrationPartnersTable.code, PARTNER_CODE));
    await db.delete(portalSessionsTable).where(like(portalSessionsTable.token, `${MARKER}%`));
    await db.delete(usersTable).where(like(usersTable.username, `${MARKER}%`));
  }, 60_000);

  it("counts the unmapped lines that are actually blocking referrals", async () => {
    const body = await queue();
    const shared = find(body.items, NAME_SHARED);
    expect(shared, "the panel reports a clear queue while four lines sit unmapped — the shipped defect")
      .toBeDefined();
    expect(shared!.itemCount).toBe(4);
    expect(shared!.referralCount).toBe(2);
    expect(shared!.hasUrgent, "an urgent referral counted as routine hides the one that needs a person").toBe(true);
    expect(shared!.firstSeen).toBeTruthy();
    expect(body.truncated).toBe(false);
  });

  it("counts a wording on a closed referral only for the referral still open", async () => {
    const body = await queue();
    const closed = find(body.items, NAME_CLOSED);
    expect(closed, "the shared wording vanished from the queue").toBeDefined();
    // Present on ONE open and ONE cancelled referral; the queue must say 1.
    expect(closed!.itemCount, "a cancelled referral was counted as work to do").toBe(1);
    expect(closed!.referralCount).toBe(1);
  });

  it("shows an existing active mapping next to the line it would resolve", async () => {
    const [seeded] = await db.insert(serviceCatalogueMappingsTable).values({
      sourceSystem: PARTNER_CODE,
      sourceName: NAME_NOMAP,
      sourceNameNormalized: normalizeTestName(NAME_NOMAP),
      careTestId,
      careDisplayName: `Vitest Thyroid Profile ${MARKER}`,
      department: "Pathology",
      modality: "Pathology",
      mappingType: "one_to_one",
      mappingStatus: "active",
      confidence: "100",
      isActive: true,
      createdBy: "vitest-seed",
    }).returning({ id: serviceCatalogueMappingsTable.id });

    const q = await queue();
    const row = find(q.items, NAME_NOMAP);
    expect(row).toBeDefined();
    expect(row!.activeMappings.map((m) => m.id)).toContain(seeded.id);
    expect(row!.draftMappings).toEqual([]);
  });

  it("backfills every open referral sharing the wording in one press", async () => {
    const before = await db
      .select({ id: diagnosticReferralItemsTable.id, referralId: diagnosticReferralItemsTable.referralId })
      .from(diagnosticReferralItemsTable)
      .where(bySourceName(NAME_SHARED));
    expect(before.length).toBe(4);
    const refIds = [...new Set(before.map((b) => b.referralId))];

    const res = await request(app)
      .post(`${ADMIN}/unmapped-items/resolve`)
      .set(admin)
      .send({ sourceSystem: PARTNER_CODE, sourceName: NAME_SHARED, careTestId });
    expect(res.status, res.text).toBe(200);
    expect(res.body.mappingId).toBeGreaterThan(0);
    expect(res.body.reusedMapping).toBe(false);
    expect(res.body.items, "pressed once, and the queue says it resolved nothing").toBe(4);
    expect(res.body.referrals).toBe(2);

    const items = await db
      .select()
      .from(diagnosticReferralItemsTable)
      .where(inArray(diagnosticReferralItemsTable.id, before.map((b) => b.id)));
    expect(items.every((i) => i.itemStatus === "mapped")).toBe(true);
    expect(items.every((i) => i.careTestId === careTestId)).toBe(true);
    // A mapped item with a null display name is what made the badge read
    // "mapped" beside an empty cell.
    expect(items.every((i) => !!i.careDisplayName)).toBe(true);
    expect(items.every((i) => !!i.changedBy)).toBe(true);

    const refs = await db
      .select({ mappingStatus: diagnosticReferralsTable.mappingStatus })
      .from(diagnosticReferralsTable)
      .where(inArray(diagnosticReferralsTable.id, refIds));
    expect(refs.every((r) => r.mappingStatus === "all_mapped")).toBe(true);

    // Each referral records that a catalogue decision, not the desk, moved it.
    const events = await db
      .select()
      .from(diagnosticReferralEventsTable)
      .where(and(
        eq(diagnosticReferralEventsTable.eventType, "test.mapped_from_catalogue"),
        inArray(diagnosticReferralEventsTable.referralId, refIds),
      ));
    expect(events.length).toBe(2);
    expect(events.every((e) => e.actorType === "staff")).toBe(true);
    expect(events[0].payload).toMatchObject({ careTestId, itemsResolved: expect.any(Number) });

    const body = await queue();
    expect(find(body.items, NAME_SHARED), "a resolved name is still offered as work to do").toBeUndefined();
  });

  it("refuses to rewrite a closed referral even though the wording matches", async () => {
    const res = await request(app)
      .post(`${ADMIN}/unmapped-items/resolve`)
      .set(admin)
      .send({ sourceSystem: PARTNER_CODE, sourceName: NAME_CLOSED, careTestId });
    expect(res.status, res.text).toBe(200);
    expect(res.body.items, "the backfill counted the cancelled line as one it fixed").toBe(1);
    expect(res.body.referrals).toBe(1);

    const [closedItem] = await db
      .select()
      .from(diagnosticReferralItemsTable)
      .where(bySourceName(NAME_CLOSED, closedReferralId));
    expect(closedItem.itemStatus, "a cancelled referral was remapped onto a test nobody booked").toBe("unmapped");
    expect(closedItem.careTestId).toBeNull();
    const [closedRef] = await db
      .select({ status: diagnosticReferralsTable.status, mappingStatus: diagnosticReferralsTable.mappingStatus })
      .from(diagnosticReferralsTable)
      .where(eq(diagnosticReferralsTable.id, closedReferralId));
    expect(closedRef.status).toBe("CANCELLED");
    expect(closedRef.mappingStatus).toBe("unmapped");

    // And the open referral with the same wording WAS fixed.
    const all = await db
      .select({ itemStatus: diagnosticReferralItemsTable.itemStatus, referralId: diagnosticReferralItemsTable.referralId })
      .from(diagnosticReferralItemsTable)
      .where(bySourceName(NAME_CLOSED));
    expect(all.length).toBe(2);
    const mappedRefIds = all.filter((i) => i.itemStatus === "mapped").map((i) => i.referralId);
    expect(mappedRefIds.length).toBe(1);
    expect(mappedRefIds).not.toContain(closedReferralId);
  });

  it("can seed the mapping without touching any referral", async () => {
    const res = await request(app)
      .post(`${ADMIN}/unmapped-items/resolve`)
      .set(admin)
      .send({ sourceSystem: PARTNER_CODE, sourceName: NAME_NOMAP, careTestId, applyToOpenReferrals: false });
    expect(res.status, res.text).toBe(200);
    expect(res.body.items).toBe(0);
    expect(res.body.referrals).toBe(0);
    const [item] = await db
      .select({ itemStatus: diagnosticReferralItemsTable.itemStatus })
      .from(diagnosticReferralItemsTable)
      .where(bySourceName(NAME_NOMAP));
    expect(item.itemStatus, "asked for the mapping only, and the queue was rewritten anyway").toBe("unmapped");

    // Re-running reuses the row instead of stacking a second active mapping.
    const again = await request(app)
      .post(`${ADMIN}/unmapped-items/resolve`)
      .set(admin)
      .send({ sourceSystem: PARTNER_CODE, sourceName: NAME_NOMAP, careTestId, applyToOpenReferrals: false });
    expect(again.status).toBe(200);
    expect(again.body.reusedMapping).toBe(true);
  });

  it("will not answer for a different partner's wording", async () => {
    const referralId = await receive([NAME_OTHER]);
    const res = await request(app)
      .post(`${ADMIN}/unmapped-items/resolve`)
      .set(admin)
      .send({ sourceSystem: "SOMEOTHERORG", sourceName: NAME_OTHER, careTestId });
    expect(res.status, res.text).toBe(200);
    expect(res.body.items, "a mapping written for another org rewrote this partner's referrals").toBe(0);
    const [item] = await db
      .select({ itemStatus: diagnosticReferralItemsTable.itemStatus })
      .from(diagnosticReferralItemsTable)
      .where(bySourceName(NAME_OTHER, referralId));
    expect(item.itemStatus).toBe("unmapped");
  });

  it("rejects a resolve with no target instead of writing a mapping to nothing", async () => {
    const noTarget = await request(app)
      .post(`${ADMIN}/unmapped-items/resolve`)
      .set(admin)
      .send({ sourceName: NAME_PAIR });
    expect(noTarget.status).toBe(400);
    const ghost = await request(app)
      .post(`${ADMIN}/unmapped-items/resolve`)
      .set(admin)
      .send({ sourceName: NAME_PAIR, careTestId: 999_999_999 });
    expect(ghost.status).toBe(400);
    expect(ghost.body.error).toMatch(/not found/i);
  });

  it("keeps the whole admin surface off non-admins", async () => {
    const list = await request(app).get(`${ADMIN}/unmapped-items`).set(nurse);
    expect([401, 403]).toContain(list.status);
    const anon = await request(app).get(`${ADMIN}/unmapped-items`);
    expect([401, 403]).toContain(anon.status);
    const write = await request(app)
      .post(`${ADMIN}/unmapped-items/resolve`)
      .set(nurse)
      .send({ sourceSystem: PARTNER_CODE, sourceName: NAME_PAIR, careTestId });
    expect([401, 403]).toContain(write.status);
  });

  it("offers the biggest blocker first", async () => {
    await receive([NAME_PAIR, NAME_PAIR, NAME_PAIR, NAME_PAIR, NAME_PAIR]);
    const body = await queue();
    const pair = find(body.items, NAME_PAIR);
    expect(pair, "the five-line backlog is missing from the queue").toBeDefined();
    expect(pair!.itemCount).toBe(5);
    expect(pair!.referralCount).toBe(1);
    const counts = body.items.map((i) => Number(i.itemCount));
    expect(counts, "the queue is not worst-first, so the biggest blocker sits below the fold")
      .toEqual([...counts].sort((a, b) => b - a));
    expect(body.items[0].itemCount).toBeGreaterThanOrEqual(5);
  });
});
