/**
 * The pull-side reconcile contract, tested where it is defined.
 *
 * WHY THIS EXISTS
 * A device that mis-reads this answer flips a bill it has never reconciled to
 * RECONCILED and stops telling anyone about it. That is the one failure mode
 * this contract was added to prevent, so the parser's refusals matter more than
 * its happy path: a truncated answer, a foreign format, a duplicated uuid or a
 * missing `imported` boolean must all throw rather than default to something
 * plausible.
 */
import { describe, expect, it } from "vitest";
import { UnsupportedContractError } from "./master";
import {
  IMPORT_STATUS_FORMAT,
  IMPORT_STATUS_MAX_IDS,
  chunkEmergencyImportUuids,
  parseEmergencyImportStatus,
  pendingEmergencyImportUuids,
} from "./importStatus";

const U1 = "11111111-1111-4111-8111-111111111111";
const U2 = "22222222-2222-4222-8222-222222222222";
const U3 = "33333333-3333-4333-8333-333333333333";

function body(over: Record<string, unknown> = {}) {
  return {
    format: IMPORT_STATUS_FORMAT,
    serverTime: "2026-11-17T11:40:00.000Z",
    checked: 2,
    imported: 1,
    notImported: 1,
    malformed: 0,
    items: [
      {
        emergencyTransactionUuid: U1,
        imported: true,
        careBillId: 14515,
        billNumber: "20261134379",
        carePatientId: 21836,
        matchClass: "EXACT_MATCH",
        importMethod: "CSV",
        importedAt: "2026-11-17T11:38:00.000Z",
        originalEmgBillNumber: "EMG-20261117-00001",
      },
      { emergencyTransactionUuid: U2, imported: false },
      ...((over.items as unknown[] | undefined) ?? []),
    ],
    ...over,
  };
}

describe("CARE_EMERGENCY_IMPORT_STATUS_V1", () => {
  it("reads an imported bill with the CARE bill number attached", () => {
    const r = parseEmergencyImportStatus(body());
    expect(r.items[0]).toMatchObject({
      emergencyTransactionUuid: U1,
      imported: true,
      careBillId: 14515,
      billNumber: "20261134379",
      matchClass: "EXACT_MATCH",
      originalEmgBillNumber: "EMG-20261117-00001",
    });
    expect(r.items[1].imported).toBe(false);
    expect(r.checked).toBe(2);
  });

  it("normalises an unanswered item to nulls instead of leaving the device's own keys in place", () => {
    const r = parseEmergencyImportStatus(body());
    // CARE's false branch carries no PHI and no ids; the parser must not invent any.
    expect(r.items[1]).toEqual({
      emergencyTransactionUuid: U2,
      imported: false,
      careBillId: null,
      billNumber: null,
      carePatientId: null,
      matchClass: null,
      importMethod: null,
      importedAt: null,
      originalEmgBillNumber: null,
    });
  });

  it("keeps a recorded-but-unbilled import distinguishable from a clean import", () => {
    const r = parseEmergencyImportStatus(
      body({
        items: [
          {
            emergencyTransactionUuid: U3,
            imported: true,
            careBillId: null,
            billNumber: null,
            matchClass: "CONFLICT",
            importMethod: "JSON",
            importedAt: "2026-11-17T11:38:00.000Z",
            originalEmgBillNumber: "EMG-20261117-00002",
          },
        ],
        checked: 1,
        imported: 1,
        notImported: 0,
      }),
    );
    expect(r.items[0].imported).toBe(true);
    expect(r.items[0].careBillId).toBeNull();
    expect(r.items[0].matchClass).toBe("CONFLICT");
  });

  it("drops an unknown match class rather than passing a label it never agreed to", () => {
    const r = parseEmergencyImportStatus(
      body({
        items: [{ emergencyTransactionUuid: U3, imported: true, matchClass: "SOMETHING_NEW", careBillId: 1 }],
      }),
    );
    expect(r.items[0].matchClass).toBeNull();
    // The import itself is still reported, because that is the fact the device acts on.
    expect(r.items[0].imported).toBe(true);
  });

  it("refuses a body that does not name this format", () => {
    for (const bad of [
      { ...body(), format: "CARE_EMERGENCY_IMPORT_STATUS_V2" },
      { ...body(), format: undefined },
      null,
      [],
      "not an object",
    ]) {
      expect(() => parseEmergencyImportStatus(bad), JSON.stringify(bad)).toThrow(UnsupportedContractError);
    }
  });

  it("refuses an items array it cannot fully vouch for", () => {
    expect(() => parseEmergencyImportStatus({ ...body(), items: undefined })).toThrow(/items array/);
    // A uuid the device never sent, or a non-uuid, cannot be trusted as an answer.
    expect(() => parseEmergencyImportStatus({ ...body(), items: [{ emergencyTransactionUuid: "banana", imported: false }] })).toThrow(/emergencyTransactionUuid/);
    expect(() =>
      parseEmergencyImportStatus({ ...body(), items: [{ emergencyTransactionUuid: U1, imported: "yes" }] }),
    ).toThrow(/imported/);
    // Two answers for one uuid — the device would flip on whichever it found first.
    expect(() =>
      parseEmergencyImportStatus({
        ...body(),
        items: [
          { emergencyTransactionUuid: U1, imported: true, careBillId: 1, billNumber: "A" },
          { emergencyTransactionUuid: U1, imported: false },
        ],
      }),
    ).toThrow(/twice/);
  });

  it("recovers honest counters when CARE omits them", () => {
    const { checked: _c, imported: _i, notImported: _n, malformed: _m, ...noCounts } = body();
    const r = parseEmergencyImportStatus(noCounts);
    expect(r.checked).toBe(2);
    expect(r.imported).toBe(1);
    expect(r.notImported).toBe(1);
    expect(r.malformed).toBe(0);
  });

  it("lists what a device still owes CARE, ignoring voids and repeats", () => {
    expect(
      pendingEmergencyImportUuids([
        { emergencyTransactionUuid: U1, status: "PENDING" },
        { emergencyTransactionUuid: U1, status: "PENDING" },
        { emergencyTransactionUuid: U2, status: "RECONCILED" },
        { emergencyTransactionUuid: U3, status: "VOID" },
        { emergencyTransactionUuid: "not-a-uuid", status: "PENDING" },
      ]),
    ).toEqual([U1]);
  });

  it("pages itself to CARE's per-call ceiling instead of being refused", () => {
    const ids = Array.from({ length: IMPORT_STATUS_MAX_IDS * 2 + 5 }, (_, i) => `id-${i}`);
    const chunks = chunkEmergencyImportUuids(ids);
    expect(chunks.every((c) => c.length <= IMPORT_STATUS_MAX_IDS)).toBe(true);
    expect(chunks.map((c) => c.length)).toEqual([IMPORT_STATUS_MAX_IDS, IMPORT_STATUS_MAX_IDS, 5]);
    expect(chunks.flat()).toEqual(ids);
    expect(chunkEmergencyImportUuids([])).toEqual([]);
    // A device asking for a wider page than CARE will ever answer is clamped to
    // it, so the caller's own number cannot make CARE 400 the whole reconcile.
    const wide = chunkEmergencyImportUuids(ids, IMPORT_STATUS_MAX_IDS + 500);
    expect(wide.map((c) => c.length)).toEqual(chunks.map((c) => c.length));
  });
});
