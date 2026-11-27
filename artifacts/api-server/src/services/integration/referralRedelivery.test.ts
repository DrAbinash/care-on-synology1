import { describe, expect, it } from "vitest";
import { AMENDABLE_STATUSES, isAmendable, lineKeys, normalizeLineName, planRedelivery } from "./referralRedelivery";

// The fixture is the production referral this fix exists for, measured 2026-11-27:
// Care accepted four lines at 17:41:55Z, the visit was re-saved at 17:45:25Z, and
// the second delivery (eight lines) hit the replay path and was discarded. Only
// investigation names are reproduced — no patient identifier of any kind.
const STORED_FOUR = [
  { name: "CBC/B SUGAR/B UREA/S CREATININE/TSH", code: null },
  { name: "X-RAY CERVICAL SPINE AP/LAT", code: null },
  { name: "X-RAY LUMBOSACRAL SPINE AP/LAT", code: null },
  { name: "X-RAY CHEST PA", code: null },
];
const RESENT_EIGHT = [
  ...STORED_FOUR,
  { name: "MRI BRAIN PLAIN", code: null },
  { name: "USG WHOLE ABDOMEN", code: null },
  { name: "2D ECHO", code: null },
  { name: "ECG", code: null },
];

describe("planRedelivery — the re-sent prescription", () => {
  it("finds the four lines the first delivery could not have contained", () => {
    const plan = planRedelivery(STORED_FOUR, RESENT_EIGHT);
    expect(plan.kept).toBe(4);
    expect(plan.additions.map((a) => a.name)).toEqual(["MRI BRAIN PLAIN", "USG WHOLE ABDOMEN", "2D ECHO", "ECG"]);
    expect(plan.withdrawn).toEqual([]);
  });

  it("carries the incoming line's own fields through, because the inserter needs them", () => {
    const incoming = [
      { name: "X-RAY CHEST PA", code: null, modality: "radiology", category: "xray" },
      { name: "MRI BRAIN PLAIN", code: "MRIBP", modality: "mr", category: "mri" },
    ];
    const plan = planRedelivery([{ name: "X-RAY CHEST PA", code: null }], incoming);
    expect(plan.additions).toEqual([{ name: "MRI BRAIN PLAIN", code: "MRIBP", modality: "mr", category: "mri" }]);
  });

  it("adds nothing when the same list is re-sent, so a retry cannot duplicate a line", () => {
    expect(planRedelivery(STORED_FOUR, STORED_FOUR).additions).toEqual([]);
    expect(planRedelivery(STORED_FOUR, STORED_FOUR).kept).toBe(4);
    // and twice more — a poller delivers the same body repeatedly
    expect(planRedelivery(RESENT_EIGHT, RESENT_EIGHT).additions).toEqual([]);
  });

  it("matches on name when the retry added a code, and on code when it dropped the name", () => {
    expect(planRedelivery([{ name: "CBC", code: null }], [{ name: "CBC", code: "CBC" }]).additions).toEqual([]);
    expect(planRedelivery([{ name: "CBC", code: "CBC" }], [{ name: "", code: "CBC" }]).additions).toEqual([]);
  });

  it("is blind to case and run-together spacing, which is what a re-typed line looks like", () => {
    expect(planRedelivery([{ name: "MRI BRAIN PLAIN", code: null }], [{ name: "mri  brain   plain ", code: null }]).additions).toEqual([]);
    expect(normalizeLineName("  usg   whole  abdomen ")).toBe("USG WHOLE ABDOMEN");
  });

  it("reports a line the new sheet no longer declares instead of deleting it", () => {
    const plan = planRedelivery(RESENT_EIGHT, STORED_FOUR);
    expect(plan.additions).toEqual([]);
    expect(plan.withdrawn).toEqual(["MRI BRAIN PLAIN", "USG WHOLE ABDOMEN", "2D ECHO", "ECG"]);
  });

  it("counts one addition when a delivery repeats a line, and ignores a blank one", () => {
    const plan = planRedelivery([], [
      { name: "ECG", code: null },
      { name: "ecg", code: null },
      { name: "   ", code: null },
      { name: "", code: "   " },
    ]);
    expect(plan.additions.map((a) => a.name)).toEqual(["ECG"]);
    expect(plan.ignored).toBe(2);
    expect(plan.kept).toBe(1);
  });

  it("keys a line by both fields so either alone can prove it is already stored", () => {
    expect(lineKeys({ name: "ECG", code: "ecg " })).toEqual(["code:ECG", "name:ECG"]);
    expect(lineKeys({ name: null, code: null })).toEqual([]);
  });
});

describe("isAmendable — the same door the PUT /amend route uses", () => {
  it("is exactly the list inbound.ts already gates an amendment on", () => {
    // Equivalence pin for moving the literal out of the route: the seven intake
    // states a source may still edit, and nothing that has an order behind it.
    expect([...AMENDABLE_STATUSES].sort()).toEqual([
      "OFFERED_TO_CARE", "PATIENT_ACCEPTED", "PATIENT_CONTACTED", "PRESCRIBED", "RECEIVED_BY_CARE", "SENT_TO_CARE",
    ].sort());
  });

  it("stops at the first status that has money or a booking behind it", () => {
    for (const s of ["CARE_ORDER_CREATED", "PARTIALLY_BOOKED", "BILLED", "PAID", "SAMPLE_COLLECTED", "REPORTED", "DELIVERED", "CANCELLED", "EXPIRED"]) {
      expect(isAmendable(s), s).toBe(false);
    }
    expect(isAmendable("RECEIVED_BY_CARE")).toBe(true);
    expect(isAmendable("not-a-status")).toBe(false);
  });
});
