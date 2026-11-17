/**
 * POST /api/emergency-bridge/import-status — the pull leg that lets a USB
 * emergency stick learn which of its PENDING bills CARE has already turned into
 * real ones.
 *
 * WHY THIS EXISTS
 * The only existing signal was CARE pushing
 * `{DS225+ base URL}/api/internal/mark-reconciled` back to the device. Measured
 * on the 2026-11-17 drill: that push could never have worked — the stick serves
 * itself on 127.0.0.1, the configured NAS address has been dead since 19 Sept,
 * and the stick has no `mark-reconciled` route at all. So bills sat PENDING on
 * the device for two months while CARE's own ledger said RECONCILED. The device
 * has to ask, because CARE can always reach a device that can reach CARE and
 * cannot ever reach one that cannot.
 *
 * The checks below are the ones a device actually depends on: an imported uuid
 * answers with the CARE bill number, an un-imported one answers honestly as
 * false instead of being silently dropped from the response, junk and repeats
 * are counted rather than trusted, and nothing is answered without the shared
 * fetch token. A source-text assertion would stay green with any of those
 * inverted.
 *
 * DATABASE_ONLY: skipped without DATABASE_URL, like every *.request.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { randomUUID } from "node:crypto";
import { db } from "@workspace/db";
import { IMPORT_STATUS_FORMAT, type EmergencyImportStatusResponse } from "@workspace/emergency-billing";
import {
  billsTable,
  emergencyImportedTransactionsTable,
  emergencyNasConfigTable,
  ordersTable,
  patientsTable,
} from "@workspace/db/schema";
import { eq, like } from "drizzle-orm";
import { createTestApp, hasDatabaseUrl } from "../testSupport/apiTestApp";

const dbAvailable = hasDatabaseUrl();
const RUN = randomUUID().slice(0, 8);

/** Written to id=1 for the run and restored afterwards — see afterAll. */
const TEST_TOKEN = `impstatus-${randomUUID()}`;
const WRONG_TOKEN = `wrong-${randomUUID()}`;

const POST = "/api/emergency-bridge/import-status";

/** Two uuids this run inserts; two CARE never heard of. */
const UUID_WITH_BILL = randomUUID();
const UUID_WITHOUT_BILL = randomUUID();
const UUID_UNKNOWN = randomUUID();

const EMG_WITH_BILL = `EMG-20261117-${RUN.slice(0, 5)}`;
const EMG_WITHOUT_BILL = `EMG-20261117-9${RUN.slice(0, 4)}`;

let patientId = 0;
let billId = 0;
let billNumber = "";
let priorConfig: typeof emergencyNasConfigTable.$inferSelect | null = null;

async function postIds(ids: unknown[], token = TEST_TOKEN) {
  return request(app)
    .post(POST)
    .set("Content-Type", "application/json")
    .set("X-Emergency-Fetch-Token", token)
    .send({ emergencyTransactionUuids: ids });
}

type StatusItem = EmergencyImportStatusResponse["items"][number];
type StatusBody = { items?: StatusItem[] };

/** Fails with the answer it got, so a missing item never reads as a passing assertion. */
function itemOf(body: StatusBody, uuid: string): StatusItem {
  const found = (body.items ?? []).find((i) => i.emergencyTransactionUuid === uuid);
  if (!found) throw new Error(`no item for ${uuid} in ${JSON.stringify(body).slice(0, 500)}`);
  return found;
}

function itemAt(body: StatusBody, index: number): StatusItem {
  const found = (body.items ?? [])[index];
  if (!found) throw new Error(`no item at ${index} in ${JSON.stringify(body).slice(0, 500)}`);
  return found;
}

let app: Express;

describe.skipIf(!dbAvailable)("emergency bridge import-status (stick pulls reconcile state)", () => {
  beforeAll(async () => {
    priorConfig = (await db.select().from(emergencyNasConfigTable).where(eq(emergencyNasConfigTable.id, 1)).limit(1))[0] ?? null;
    const cfgValues = { baseUrl: "http://emergency-device.test.invalid", fetchToken: TEST_TOKEN, fetchTokenSet: true };
    await db
      .insert(emergencyNasConfigTable)
      .values({ id: 1, ...cfgValues })
      .onConflictDoUpdate({ target: emergencyNasConfigTable.id, set: cfgValues });

    const [patient] = await db
      .insert(patientsTable)
      .values({
        patientId: `IMP-${RUN}`,
        firstName: "Jharnina",
        lastName: `Soren ${RUN}`,
        dateOfBirth: "1990-01-01",
        gender: "male",
        ageValue: 36,
        ageUnit: "years",
        phone: "9000011117",
      })
      .returning();
    patientId = patient!.id;
    const [order] = await db
      .insert(ordersTable)
      .values({ orderNumber: `IMP-${RUN}-O`, patientId, status: "completed" })
      .returning();
    const [bill] = await db
      .insert(billsTable)
      .values({ billNumber: `IMP-${RUN}-B`, orderId: order!.id, patientId, totalAmount: "4000", status: "paid" })
      .returning();
    billId = bill!.id;
    billNumber = bill!.billNumber;

    await db.insert(emergencyImportedTransactionsTable).values([
      {
        emergencyTransactionUuid: UUID_WITH_BILL,
        originalEmgBillNumber: EMG_WITH_BILL,
        emergencySessionUuid: randomUUID(),
        careBillId: billId,
        carePatientId: patientId,
        matchClass: "EXACT_MATCH",
        importMethod: "CSV",
        originalStaff: "Reception Desk 2",
        importedBy: "emergency-import-status.vitest",
      },
      {
        emergencyTransactionUuid: UUID_WITHOUT_BILL,
        originalEmgBillNumber: EMG_WITHOUT_BILL,
        carePatientId: patientId,
        matchClass: "CONFLICT",
        importMethod: "JSON",
        importedBy: "emergency-import-status.vitest",
      },
    ]);

    app = await createTestApp();
  }, 120_000);

  afterAll(async () => {
    const restore = priorConfig
      ? { baseUrl: priorConfig.baseUrl, fetchToken: priorConfig.fetchToken, fetchTokenSet: priorConfig.fetchTokenSet }
      : { baseUrl: null, fetchToken: null, fetchTokenSet: false };
    if (priorConfig) {
      await db.update(emergencyNasConfigTable).set(restore).where(eq(emergencyNasConfigTable.id, 1));
    } else {
      await db.delete(emergencyNasConfigTable).where(eq(emergencyNasConfigTable.id, 1));
    }
    await db
      .delete(emergencyImportedTransactionsTable)
      .where(like(emergencyImportedTransactionsTable.importedBy, "%emergency-import-status.vitest"))
      .catch(() => {});
    await db.delete(billsTable).where(eq(billsTable.id, billId)).catch(() => {});
    await db.delete(ordersTable).where(like(ordersTable.orderNumber, `IMP-${RUN}%`)).catch(() => {});
    await db.delete(patientsTable).where(eq(patientsTable.id, patientId)).catch(() => {});
  }, 120_000);

  it("answers with the CARE bill number for a uuid it has already imported", async () => {
    const res = await postIds([UUID_WITH_BILL]);
    expect(res.status, res.text).toBe(200);
    expect(res.body.format).toBe(IMPORT_STATUS_FORMAT);
    expect(res.body.checked).toBe(1);
    expect(res.body.imported).toBe(1);
    expect(res.body.notImported).toBe(0);

    const item = itemOf(res.body, UUID_WITH_BILL);
    // The stick flips PENDING → RECONCILED off exactly these fields, so the bill
    // number is the whole point of the call, not decoration.
    expect(item.imported).toBe(true);
    expect(item.careBillId).toBe(billId);
    expect(item.billNumber).toBe(billNumber);
    expect(item.carePatientId).toBe(patientId);
    expect(item.matchClass).toBe("EXACT_MATCH");
    expect(item.importMethod).toBe("CSV");
    expect(item.originalEmgBillNumber).toBe(EMG_WITH_BILL);
    expect(typeof item.importedAt).toBe("string");
  });

  it("says false for a uuid CARE has never seen, instead of dropping it from the answer", async () => {
    const res = await postIds([UUID_UNKNOWN, UUID_WITH_BILL]);
    expect(res.status, res.text).toBe(200);
    expect(res.body.checked).toBe(2);
    expect(res.body.imported).toBe(1);
    expect(res.body.notImported).toBe(1);

    const missing = itemOf(res.body, UUID_UNKNOWN);
    expect(missing.imported).toBe(false);
    // Items come back in the order supplied so a device can zip them against its
    // own rows without re-keying.
    expect(itemAt(res.body, 0).emergencyTransactionUuid).toBe(UUID_UNKNOWN);
    expect(itemAt(res.body, 1).emergencyTransactionUuid).toBe(UUID_WITH_BILL);
  });

  it("keeps a recorded-but-unbilled import visible as such", async () => {
    const res = await postIds([UUID_WITHOUT_BILL]);
    expect(res.status, res.text).toBe(200);

    const item = itemOf(res.body, UUID_WITHOUT_BILL);
    expect(item.imported).toBe(true);
    expect(item.careBillId).toBeNull();
    // A device that only checked careBillId would call this "not imported" and
    // re-submit it forever; billNumber is NULL because the join found no bill.
    expect(item.billNumber).toBeNull();
    expect(item.matchClass).toBe("CONFLICT");
  });

  it("counts junk and repeats rather than trusting what the device sent", async () => {
    const res = await postIds([UUID_WITH_BILL, UUID_WITH_BILL, "not-a-uuid", "", null, 42]);
    expect(res.status, res.text).toBe(200);
    expect(res.body.malformed).toBe(4);
    expect(res.body.checked).toBe(1);
    expect(res.body.items).toHaveLength(1);
    expect(itemOf(res.body, UUID_WITH_BILL).imported).toBe(true);
  });

  it("refuses a body that is not an array", async () => {
    const res = await request(app)
      .post(POST)
      .set("Content-Type", "application/json")
      .set("X-Emergency-Fetch-Token", TEST_TOKEN)
      .send({ emergencyTransactionUuids: UUID_WITH_BILL });
    expect(res.status).toBe(400);
  });

  it("refuses an over-wide page instead of running an unbounded IN list", async () => {
    const res = await postIds(Array.from({ length: 2001 }, () => randomUUID()));
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("2000");
  });

  it("rejects a device that does not hold the shared fetch token", async () => {
    const noToken = await request(app).post(POST).set("Content-Type", "application/json").send({ emergencyTransactionUuids: [UUID_WITH_BILL] });
    expect(noToken.status).toBe(401);

    const badToken = await postIds([UUID_WITH_BILL], WRONG_TOKEN);
    expect(badToken.status).toBe(401);
    // A rejected call leaks nothing about which uuids exist.
    expect(badToken.body.items).toBeUndefined();
  });
});
