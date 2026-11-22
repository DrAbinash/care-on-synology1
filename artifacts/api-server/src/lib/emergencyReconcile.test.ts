import { describe, expect, it } from "vitest";
import {
  buildEmergencyOrderNotes,
  clinicDayBoundsIst,
  emergencyClientRef,
  emergencyOrderClientRef,
  emergencyPaymentReferences,
  mapEmergencyGender,
  parseEmergencyPhoneMatchScope,
  synthesizeDob,
} from "./emergencyReconcileHelpers";
import { SOURCE } from "@workspace/emergency-billing";

describe("emergency reconcile helpers", () => {
  it("uses emg:uuid as CARE bill client_ref", () => {
    expect(emergencyClientRef("11111111-1111-4111-8111-111111111111")).toBe(
      "emg:11111111-1111-4111-8111-111111111111",
    );
    expect(emergencyOrderClientRef("11111111-1111-4111-8111-111111111111")).toBe(
      "emg-ord:11111111-1111-4111-8111-111111111111",
    );
  });

  it("maps sex conservatively", () => {
    expect(mapEmergencyGender("M")).toBe("male");
    expect(mapEmergencyGender("female")).toBe("female");
    expect(mapEmergencyGender("")).toBe("other");
  });

  it("synthesizes DOB from age when missing", () => {
    expect(synthesizeDob({ dateOfBirth: "1984-02-01", ageValue: 40, ageUnit: "years" })).toBe("1984-02-01");
    const dob = synthesizeDob({ dateOfBirth: null, ageValue: 10, ageUnit: "years", at: new Date("2026-08-14T00:00:00.000Z") });
    expect(dob.startsWith("2016-")).toBe(true);
  });

  it("clinicDayBoundsIst uses Asia/Kolkata calendar day (not whole-history)", () => {
    // 2026-08-19 22:30 UTC = 2026-08-20 04:00 IST → dayKey 2026-08-20
    const b = clinicDayBoundsIst("2026-08-19T22:30:00.000Z");
    expect(b.dayKey).toBe("2026-08-20");
    expect(b.startUtc.toISOString()).toBe("2026-08-19T18:30:00.000Z");
    expect(b.endUtc.toISOString()).toBe("2026-08-20T18:30:00.000Z");
    expect(parseEmergencyPhoneMatchScope(undefined)).toBe("day");
    expect(parseEmergencyPhoneMatchScope("all")).toBe("all");
    expect(parseEmergencyPhoneMatchScope("day")).toBe("day");
  });

  it("embeds LOCAL_EMERGENCY provenance in order notes", () => {
    const notes = buildEmergencyOrderNotes({
      emergencyTransactionUuid: "11111111-1111-4111-8111-111111111111",
      emergencyBillNumber: "EMG-20260814-00001",
      emergencySessionUuid: "22222222-2222-4222-8222-222222222222",
      status: "PENDING",
      createdAt: "2026-08-14T04:51:00.000Z",
      createdByStaffId: 3,
      createdByStaffName: "Reception",
      patient: {
        carePatientId: 1, uhid: "P-00001", firstName: "A", lastName: "B",
        sex: "M", ageValue: 1, ageUnit: "years", dateOfBirth: null, mobile: "9",
      },
      referringDoctorId: null,
      referringDoctorName: null,
      lines: [],
      grossAmount: 0, discountAmount: 0, discountReason: null, netAmount: 0,
      amountReceived: 0, dueAmount: 0, payments: [], notes: null, tariffSyncedAt: null,
    });
    expect(notes).toContain(`source=${SOURCE}`);
    expect(notes).toContain("EMG-20260814-00001");
    expect(notes).toContain("11111111-1111-4111-8111-111111111111");
  });

  // EMG-20261122-00006: a cash + UPI emergency bill died on
  // idx_payments_bill_reference_uq inside the import transaction, and the
  // resulting 23505 was reported to the desk as "already reconciled".
  it("gives every payment split its own reference", () => {
    expect(emergencyPaymentReferences("EMG-20261122-00006", [{ referenceNumber: null }])).toEqual([
      "EMG-20261122-00006",
    ]);
    const refs = emergencyPaymentReferences("EMG-20261122-00006", [
      { referenceNumber: null },
      { referenceNumber: null },
      { referenceNumber: "UPI-9F31" },
    ]);
    expect(refs).toEqual(["EMG-20261122-00006-1", "EMG-20261122-00006-2", "UPI-9F31-3"]);
    expect(new Set(refs).size).toBe(refs.length);
  });

  it("does not double the EMG- prefix it is handed", () => {
    const [only] = emergencyPaymentReferences("EMG-20261122-00006", [{ referenceNumber: undefined }]);
    expect(only).not.toMatch(/^EMG-EMG-/);
  });

  it("keeps a reference the desk already captured", () => {
    expect(
      emergencyPaymentReferences("EMG-20261122-00007", [{ referenceNumber: "  ARIC2311  " }]),
    ).toEqual(["ARIC2311"]);
  });
});
