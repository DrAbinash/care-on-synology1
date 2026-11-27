// ============================================================================
// One press in the inbox has to fix this referral AND teach the catalogue —
// item 1, request level.
//
// The screenshot that started this: an inbox line reading "Serum Electrolytes —
// unmapped", Accept greyed out, and the clerk typing the same CARE test by hand
// for the next eight referrals from the same ward. The endpoint that could have
// ended that (`POST /api/hope-referrals/:id/map-test`, with `persistMapping`)
// already existed; nothing in the ERP ever called it, and the panel that was
// supposed to report "nothing pending" counted rows of a status the ingest path
// never writes.
//
// So the load-bearing assertion here is the LAST one on the persistMapping test:
// a NEW referral carrying the same HOPE wording comes back already mapped. The
// picker is only worth shipping if the second referral needs nobody.
//
// Synthetic patients and synthetic test names; marker-scoped; nothing contacts
// HOPE. Request level rather than a source grep, per AGENTS.md.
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
  packageTestsTable,
  packagesTable,
  portalSessionsTable,
  serviceCatalogueMappingSynonymsTable,
  serviceCatalogueMappingsTable,
  testsTable,
  usersTable,
} from "@workspace/db/schema";
import { eq, inArray, like } from "drizzle-orm";
import { hashApiKey } from "../middleware/requireIntegrationPartnerAuth";
import { normalizeTestName } from "../services/integration/normalize";
import { createTestApp, hasDatabaseUrl } from "../testSupport/apiTestApp";

const MARKER = randomUUID().slice(0, 8);
const PARTNER_CODE = `VMAP${MARKER.slice(0, 4).toUpperCase()}`;
const RAW_KEY = `intgk_vmap_${MARKER}${randomUUID().replace(/-/g, "")}`;
const PHONE = `9${String(Date.now()).slice(-9)}`;

/** The HOPE-side wording, deliberately NOT a CARE test name. */
const HOPE_NAME = `Electrolytes Panel Raw ${MARKER}`;
const HOPE_NAME_ONEOFF = `One Off Line ${MARKER}`;
const HOPE_NAME_COMBO = `Dengue Combo Screen ${MARKER}`;

/** CARE-side targets the clerk picks out of the picker. */
const CARE_TEST_NAME = `Vitest Serum Electrolytes ${MARKER}`;
const CARE_PKG_NAME = `Vitest Fever Profile ${MARKER}`;

const INBOUND = "/api/integration/v1/diagnostic-referrals";
const INBOX = "/api/hope-referrals";

type Seeded = { referralId: number; itemId: number; uuid: string };

describe.skipIf(!hasDatabaseUrl())("inbox test mapping — request level", () => {
  let app: Express;
  let careTestId = 0;
  let carePkgId = 0;
  let mapped: Seeded | null = null;
  let oneOff: Seeded | null = null;
  const adminToken = `${MARKER}-adm`;
  const nurseToken = `${MARKER}-nur`;
  const asAdmin = { Authorization: `Bearer ${adminToken}` };
  const asNurse = { Authorization: `Bearer ${nurseToken}` };
  const asPartner = { Authorization: `Bearer ${RAW_KEY}` };

  /** Send a referral as the partner would, and hand back its unmapped item. */
  async function receiveReferral(testName: string): Promise<Seeded> {
    const uuid = randomUUID();
    const res = await request(app).post(INBOUND).set(asPartner).send({
      referralUuid: uuid,
      idempotencyKey: `${uuid}-v1`,
      source: { org: PARTNER_CODE, patientId: `${MARKER}-${uuid.slice(0, 4)}`, user: "dr.vitest" },
      patient: { name: `Vitest Mapping ${MARKER}`, age: 38, gender: "F", phone: PHONE },
      tests: [{ name: testName }],
    });
    expect(res.status, res.text).toBe(201);
    return { referralId: res.body.referralId, itemId: res.body.items[0].id, uuid };
  }

  beforeAll(async () => {
    app = await createTestApp();
    const [test] = await db.insert(testsTable).values({
      code: `${MARKER}-T`,
      name: CARE_TEST_NAME,
      category: "Biochemistry",
      price: "350",
      duration: "15",
      department: "Pathology",
      isActive: true,
    }).returning();
    careTestId = test.id;
    const [member] = await db.insert(testsTable).values({
      code: `${MARKER}-T2`,
      name: `Vitest Typhoid IgM ${MARKER}`,
      category: "Immunology",
      price: "450",
      duration: "20",
      department: "Pathology",
      isActive: true,
    }).returning();
    const [pkg] = await db.insert(packagesTable).values({
      packageCode: `${MARKER}-P`,
      name: CARE_PKG_NAME,
      price: "900",
      isActive: true,
    }).returning();
    carePkgId = pkg.id;
    await db.insert(packageTestsTable).values([
      { packageId: carePkgId, testId: test.id },
      { packageId: carePkgId, testId: member.id },
    ]);

    await db.insert(integrationPartnersTable).values({
      code: PARTNER_CODE,
      name: `Vitest partner ${MARKER}`,
      keyHash: hashApiKey(RAW_KEY),
      sourceOrgCode: PARTNER_CODE,
      permissions: ["diagnostic_referral:create"],
      isActive: true,
    });

    const [admin] = await db.insert(usersTable).values({
      name: `Vitest Receptionist ${MARKER}`,
      email: `${MARKER}@vitest.invalid`,
      username: `${MARKER}-adm`,
      role: "admin",
      permissions: JSON.stringify([]),
      pin: "0000",
      isActive: true,
    }).returning();
    const [nurse] = await db.insert(usersTable).values({
      name: `Vitest Nurse ${MARKER}`,
      email: `${MARKER}-nur@vitest.invalid`,
      username: `${MARKER}-nur`,
      role: "nurse",
      // No /hope-referrals grant: the mapping write must sit behind it.
      permissions: JSON.stringify(["/reports"]),
      pin: "0000",
      isActive: true,
    }).returning();
    await db.insert(portalSessionsTable).values([
      { token: adminToken, scope: "staff", subjectId: admin.id, subjectName: admin.name, expiresAt: new Date(Date.now() + 3_600_000) },
      { token: nurseToken, scope: "staff", subjectId: nurse.id, subjectName: nurse.name, expiresAt: new Date(Date.now() + 3_600_000) },
    ]);

    mapped = await receiveReferral(HOPE_NAME);
    oneOff = await receiveReferral(HOPE_NAME_ONEOFF);
  }, 180_000);

  afterAll(async () => {
    if (!hasDatabaseUrl()) return;
    const refs = await db
      .select({ id: diagnosticReferralsTable.id, uuid: diagnosticReferralsTable.referralUuid })
      .from(diagnosticReferralsTable)
      .where(like(diagnosticReferralsTable.sourcePatientId, `${MARKER}%`));
    if (refs.length) {
      const ids = refs.map((r) => r.id);
      await db.delete(diagnosticReferralEventsTable).where(inArray(diagnosticReferralEventsTable.referralId, ids));
      await db.delete(diagnosticReferralItemsTable).where(inArray(diagnosticReferralItemsTable.referralId, ids));
    }
    await db.delete(diagnosticReferralsTable).where(like(diagnosticReferralsTable.sourcePatientId, `${MARKER}%`));
    if (refs.length) {
      await db.delete(integrationOutboxTable).where(inArray(integrationOutboxTable.correlationId, refs.map((r) => r.uuid)));
    }
    const maps = await db
      .select({ id: serviceCatalogueMappingsTable.id })
      .from(serviceCatalogueMappingsTable)
      .where(like(serviceCatalogueMappingsTable.sourceName, `%${MARKER}%`));
    if (maps.length) {
      await db.delete(serviceCatalogueMappingSynonymsTable).where(inArray(serviceCatalogueMappingSynonymsTable.mappingId, maps.map((m) => m.id)));
    }
    await db.delete(serviceCatalogueMappingsTable).where(like(serviceCatalogueMappingsTable.sourceName, `%${MARKER}%`));
    await db.delete(packageTestsTable).where(eq(packageTestsTable.packageId, carePkgId));
    await db.delete(packagesTable).where(eq(packagesTable.id, carePkgId));
    await db.delete(testsTable).where(like(testsTable.code, `${MARKER}%`));
    await db.delete(integrationPartnerAuditLogTable).where(like(integrationPartnerAuditLogTable.partnerCode, PARTNER_CODE));
    await db.delete(integrationPartnersTable).where(eq(integrationPartnersTable.code, PARTNER_CODE));
    await db.delete(portalSessionsTable).where(like(portalSessionsTable.token, `${MARKER}%`));
    await db.delete(usersTable).where(like(usersTable.username, `${MARKER}%`));
  }, 60_000);

  it("searches the CARE catalogue so the desk picks an id instead of typing a name", async () => {
    const res = await request(app).get(`${INBOX}/catalogue`).set(asAdmin).query({ q: MARKER });
    expect(res.status, res.text).toBe(200);
    expect(res.body.tests.map((t: { id: number }) => t.id)).toContain(careTestId);
    const picked = res.body.tests.find((t: { id: number }) => t.id === careTestId);
    // The row must carry what the badge and the order handoff read.
    expect(picked).toMatchObject({ name: CARE_TEST_NAME, code: `${MARKER}-T`, department: "Pathology" });

    const pkgs = res.body.packages.filter((p: { id: number }) => p.id === carePkgId);
    expect(pkgs.length, "a combo line can only be mapped if packages are searchable too").toBe(1);
    // testCount is what tells the clerk a package covers several tests.
    expect(pkgs[0].testCount).toBe(2);
    expect(pkgs[0].code).toBe(`${MARKER}-P`);

    // An unrelated query must not leak the seeded production catalogue wholesale.
    const none = await request(app).get(`${INBOX}/catalogue`).set(asAdmin).query({ q: `${MARKER}-zzz-none` });
    expect(none.status).toBe(200);
    expect(none.body.tests).toEqual([]);
    expect(none.body.packages).toEqual([]);
  });

  it("maps this referral and seeds the catalogue in one press", async () => {
    const res = await request(app)
      .post(`${INBOX}/${mapped!.referralId}/map-test`)
      .set(asAdmin)
      .send({ itemId: mapped!.itemId, careTestId, persistMapping: true });
    expect(res.status, res.text).toBe(200);
    expect(res.body.itemStatus).toBe("mapped");
    expect(res.body.persisted, "the response has to say whether the next referral is fixed too").toBe(true);
    expect(res.body.mappingId).toBeGreaterThan(0);

    const [item] = await db
      .select()
      .from(diagnosticReferralItemsTable)
      .where(eq(diagnosticReferralItemsTable.id, mapped!.itemId));
    expect(item.itemStatus).toBe("mapped");
    expect(item.careTestId).toBe(careTestId);
    // Before this route stored a name the badge read "mapped" with nothing beside it.
    expect(item.careDisplayName).toBe(CARE_TEST_NAME);
    expect(item.mappingId, "the item is not linked to the mapping it was resolved by").not.toBeNull();

    const [ref] = await db
      .select({ mappingStatus: diagnosticReferralsTable.mappingStatus })
      .from(diagnosticReferralsTable)
      .where(eq(diagnosticReferralsTable.id, mapped!.referralId));
    expect(ref.mappingStatus).toBe("all_mapped");

    const [cat] = await db
      .select()
      .from(serviceCatalogueMappingsTable)
      .where(eq(serviceCatalogueMappingsTable.id, res.body.mappingId));
    expect(cat, "mappingId was returned but no catalogue row exists — the press lied").toBeDefined();
    expect(cat.mappingStatus).toBe("active");
    expect(cat.isActive).toBe(true);
    expect(cat.sourceSystem).toBe(PARTNER_CODE);
    expect(cat.sourceNameNormalized).toBe(normalizeTestName(HOPE_NAME));
    expect(cat.careTestId).toBe(careTestId);
    expect(cat.createdBy, "an unattributed active mapping cannot be reviewed later").toBeTruthy();

    const syns = await db
      .select({ id: serviceCatalogueMappingSynonymsTable.id })
      .from(serviceCatalogueMappingSynonymsTable)
      .where(eq(serviceCatalogueMappingSynonymsTable.mappingId, res.body.mappingId));
    expect(syns.length, "no synonym stored, so the next referral written slightly differently is unmapped again")
      .toBeGreaterThan(0);
  });

  it("resolves the next referral with the same wording without anyone touching it", async () => {
    const next = await receiveReferral(HOPE_NAME);
    const [res] = await db
      .select()
      .from(diagnosticReferralItemsTable)
      .where(eq(diagnosticReferralItemsTable.id, next.itemId));
    expect(res.itemStatus, "the picker fixed one referral and left the queue where it was")
      .toBe("mapped");
    expect(res.careTestId).toBe(careTestId);
    expect(res.careDisplayName).toBe(CARE_TEST_NAME);

    const [ref] = await db
      .select({ mappingStatus: diagnosticReferralsTable.mappingStatus })
      .from(diagnosticReferralsTable)
      .where(eq(diagnosticReferralsTable.id, next.referralId));
    expect(ref.mappingStatus).toBe("all_mapped");
  });

  it("maps only this referral when persistMapping is off, and says so", async () => {
    const res = await request(app)
      .post(`${INBOX}/${oneOff!.referralId}/map-test`)
      .set(asAdmin)
      .send({ itemId: oneOff!.itemId, careTestId });
    expect(res.status, res.text).toBe(200);
    expect(res.body.persisted, "a one-off fix reported as a durable mapping teaches the desk to trust a lie")
      .toBe(false);
    expect(res.body.mappingId).toBeNull();

    const [item] = await db
      .select()
      .from(diagnosticReferralItemsTable)
      .where(eq(diagnosticReferralItemsTable.id, oneOff!.itemId));
    expect(item.itemStatus).toBe("mapped");
    expect(item.careTestId).toBe(careTestId);

    const stale = await db
      .select({ id: serviceCatalogueMappingsTable.id })
      .from(serviceCatalogueMappingsTable)
      .where(eq(serviceCatalogueMappingsTable.sourceNameNormalized, normalizeTestName(HOPE_NAME_ONEOFF)));
    expect(stale, "persistMapping:false must not write a catalogue row").toEqual([]);

    const next = await receiveReferral(HOPE_NAME_ONEOFF);
    const [again] = await db
      .select({ itemStatus: diagnosticReferralItemsTable.itemStatus })
      .from(diagnosticReferralItemsTable)
      .where(eq(diagnosticReferralItemsTable.id, next.itemId));
    expect(again.itemStatus).toBe("unmapped");
  });

  it("maps a combo line to a package and still shows the clerk what it became", async () => {
    const combo = await receiveReferral(HOPE_NAME_COMBO);
    const res = await request(app)
      .post(`${INBOX}/${combo.referralId}/map-test`)
      .set(asAdmin)
      .send({ itemId: combo.itemId, carePackageId: carePkgId, persistMapping: true });
    expect(res.status, res.text).toBe(200);
    expect(res.body.persisted).toBe(true);

    const [item] = await db
      .select()
      .from(diagnosticReferralItemsTable)
      .where(eq(diagnosticReferralItemsTable.id, combo.itemId));
    expect(item.carePackageId).toBe(carePkgId);
    expect(item.careTestId).toBeNull();
    expect(item.careDisplayName, "the +combo advice in the inbox reads this field").toBe(CARE_PKG_NAME);

    // The detail route expands the package into the test ids the order will carry.
    const detail = await request(app).get(`${INBOX}/${combo.referralId}`).set(asAdmin);
    expect(detail.status).toBe(200);
    expect(detail.body.items[0].resolvedTestIds).toEqual(expect.arrayContaining([careTestId]));
    expect(detail.body.items[0].resolvedTestIds.length).toBe(2);
  });

  it("refuses a target that does not exist instead of storing a dangling mapping", async () => {
    const res = await request(app)
      .post(`${INBOX}/${mapped!.referralId}/map-test`)
      .set(asAdmin)
      .send({ itemId: mapped!.itemId, careTestId: 999_999_999, persistMapping: true });
    expect(res.status, res.text).toBe(400);
    expect(res.body.error).toMatch(/not found/i);
  });

  it("will not map an item belonging to a different referral", async () => {
    const res = await request(app)
      .post(`${INBOX}/${oneOff!.referralId}/map-test`)
      .set(asAdmin)
      .send({ itemId: mapped!.itemId, careTestId, persistMapping: true });
    expect(res.status, "cross-referral write succeeded: it re-pointed another desk's item").toBe(404);
  });

  it("keeps the mapping write behind the inbox permission", async () => {
    const res = await request(app)
      .post(`${INBOX}/${mapped!.referralId}/map-test`)
      .set(asNurse)
      .send({ itemId: mapped!.itemId, careTestId, persistMapping: true });
    expect([401, 403]).toContain(res.status);
    const anon = await request(app).get(`${INBOX}/catalogue`).query({ q: MARKER });
    expect([401, 403]).toContain(anon.status);
  });

  it("is reachable at /catalogue rather than 400 as if it were a referral id", async () => {
    // `/:id` casts its param with Number(); the catalogue route is mounted first
    // precisely so this reads as a list.
    const res = await request(app).get(`${INBOX}/catalogue`).set(asAdmin);
    expect(res.status, res.text).toBe(200);
    expect(Array.isArray(res.body.tests)).toBe(true);
    expect(res.body.query).toBe("");
  });
});
