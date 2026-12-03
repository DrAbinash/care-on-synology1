import { describe, expect, it } from "vitest";
import {
  buildStaffActivityRows,
  buildStaffActivityLines,
  countStaffBillActivity,
  netClinicCash,
  BILL_AUDIT_OPERATIONAL_CHANGE_TYPES,
} from "./staffActivityAttribution";

function cashPay(name: string, amount: number) {
  return {
    recordedByName: name,
    amount,
    method: "cash",
    isCash: true,
    isDigital: false,
    isKnown: true,
  };
}
function upiPay(name: string, amount: number) {
  return {
    recordedByName: name,
    amount,
    method: "upi",
    isCash: false,
    isDigital: true,
    isKnown: true,
  };
}
function cardPay(name: string, amount: number) {
  return {
    recordedByName: name,
    amount,
    method: "card",
    isCash: false,
    isDigital: true,
    isKnown: true,
  };
}

describe("BILL_AUDIT_OPERATIONAL_CHANGE_TYPES", () => {
  it("excludes bill_created and payment_collected from activity-log Bill Edits", () => {
    expect(BILL_AUDIT_OPERATIONAL_CHANGE_TYPES).toContain("bill_created");
    expect(BILL_AUDIT_OPERATIONAL_CHANGE_TYPES).toContain("payment_collected");
    expect(BILL_AUDIT_OPERATIONAL_CHANGE_TYPES).toContain("referral");
  });
});

describe("buildStaffActivityRows — User1 create/collect, User2 cancel/refund", () => {
  const bills = [
    { createdByName: "User1", totalAmount: 11500, status: "cancelled" },
  ];
  const cancelledByActor = [
    { cancelledByName: "User2", totalAmount: 11500 },
  ];
  const payments = [cashPay("User1", 11500), cashPay("User2", -11500)];

  it("keeps User1 bills created + cash collected after User2 cancels/refunds", () => {
    const rows = buildStaffActivityRows({
      staffNames: ["User1", "User2"],
      bills,
      cancelledByActor,
      payments,
    });
    const u1 = rows.find((r) => r.name === "User1")!;
    expect(u1.billsCreated).toBe(11500);
    expect(u1.cashCollected).toBe(11500);
    expect(u1.billsCancelled).toBe(0);
    expect(u1.cashRefunded).toBe(0);
  });

  it("attributes cancel + refund only to User2", () => {
    const rows = buildStaffActivityRows({
      staffNames: ["User1", "User2"],
      bills,
      cancelledByActor,
      payments,
    });
    const u2 = rows.find((r) => r.name === "User2")!;
    expect(u2.billsCreated).toBe(0);
    expect(u2.cashCollected).toBe(0);
    expect(u2.billsCancelled).toBe(11500);
    expect(u2.cashRefunded).toBe(11500);
  });

  it("clinic net cash is collections − refunds = 0", () => {
    expect(netClinicCash(11500, 11500)).toBe(0);
  });
});

describe("same user does all actions", () => {
  it("shows create, collect, cancel, refund on one staff", () => {
    const rows = buildStaffActivityRows({
      staffNames: ["Sanjeev"],
      bills: [{ createdByName: "Sanjeev", totalAmount: 11500, status: "cancelled" }],
      cancelledByActor: [{ cancelledByName: "Sanjeev", totalAmount: 11500 }],
      payments: [cashPay("Sanjeev", 11500), cashPay("Sanjeev", -11500)],
    });
    const s = rows[0]!;
    expect(s.billsCreated).toBe(11500);
    expect(s.cashCollected).toBe(11500);
    expect(s.billsCancelled).toBe(11500);
    expect(s.cashRefunded).toBe(11500);
  });
});

describe("Net Cash Available — CASH ONLY", () => {
  it("1. ₹11,500 cash collected and fully refunded → Net Cash Available ₹0", () => {
    const rows = buildStaffActivityRows({
      staffNames: ["A"],
      bills: [{ createdByName: "A", totalAmount: 11500, status: "cancelled" }],
      cancelledByActor: [{ cancelledByName: "A", totalAmount: 11500 }],
      payments: [cashPay("A", 11500), cashPay("A", -11500)],
    });
    expect(netClinicCash(rows[0]!.cashCollected, rows[0]!.cashRefunded)).toBe(0);
  });

  it("2. ₹11,500 UPI collected and fully refunded → Net Cash Available stays ₹0", () => {
    const rows = buildStaffActivityRows({
      staffNames: ["A"],
      bills: [{ createdByName: "A", totalAmount: 11500, status: "cancelled" }],
      cancelledByActor: [{ cancelledByName: "A", totalAmount: 11500 }],
      payments: [upiPay("A", 11500), upiPay("A", -11500)],
    });
    expect(rows[0]!.cashCollected).toBe(0);
    expect(rows[0]!.cashRefunded).toBe(0);
    expect(rows[0]!.digitalCollected).toBe(11500);
    expect(rows[0]!.digitalRefunded).toBe(11500);
    expect(netClinicCash(rows[0]!.cashCollected, rows[0]!.cashRefunded)).toBe(0);
  });

  it("3. ₹11,500 card collection without refund → Net Cash Available stays ₹0", () => {
    const rows = buildStaffActivityRows({
      staffNames: ["A"],
      bills: [{ createdByName: "A", totalAmount: 11500, status: "paid" }],
      cancelledByActor: [],
      payments: [cardPay("A", 11500)],
    });
    expect(rows[0]!.cashCollected).toBe(0);
    expect(netClinicCash(rows[0]!.cashCollected, rows[0]!.cashRefunded)).toBe(0);
  });

  it("4. ₹10,000 cash + ₹1,500 UPI → Net Cash Available ₹10,000", () => {
    const rows = buildStaffActivityRows({
      staffNames: ["A"],
      bills: [{ createdByName: "A", totalAmount: 11500, status: "paid" }],
      cancelledByActor: [],
      payments: [cashPay("A", 10000), upiPay("A", 1500)],
    });
    expect(rows[0]!.cashCollected).toBe(10000);
    expect(rows[0]!.digitalCollected).toBe(1500);
    expect(netClinicCash(rows[0]!.cashCollected, rows[0]!.cashRefunded)).toBe(10000);
  });

  it("5. Refund ₹2,000 cash from ₹11,500 cash collection → Net Cash Available ₹9,500", () => {
    const rows = buildStaffActivityRows({
      staffNames: ["A"],
      bills: [{ createdByName: "A", totalAmount: 11500, status: "paid" }],
      cancelledByActor: [],
      payments: [cashPay("A", 11500), cashPay("A", -2000)],
    });
    expect(netClinicCash(rows[0]!.cashCollected, rows[0]!.cashRefunded)).toBe(9500);
  });

  it("6. multiple partial cash refunds sum correctly", () => {
    const rows = buildStaffActivityRows({
      staffNames: ["A"],
      bills: [{ createdByName: "A", totalAmount: 11500, status: "paid" }],
      cancelledByActor: [],
      payments: [cashPay("A", 11500), cashPay("A", -1000), cashPay("A", -500), cashPay("A", -500)],
    });
    expect(rows[0]!.cashRefunded).toBe(2000);
    expect(netClinicCash(rows[0]!.cashCollected, rows[0]!.cashRefunded)).toBe(9500);
  });

  it("7. failed/pending refunds (no payment row written) do not reduce Net Cash Available", () => {
    // Only completed refunds insert a negative payment row. No row → no effect.
    const rows = buildStaffActivityRows({
      staffNames: ["A"],
      bills: [{ createdByName: "A", totalAmount: 11500, status: "paid" }],
      cancelledByActor: [],
      payments: [cashPay("A", 11500)],
    });
    expect(netClinicCash(rows[0]!.cashCollected, rows[0]!.cashRefunded)).toBe(11500);
  });

  it("8. reversed refund (positive cash payment) restores Net Cash Available", () => {
    const rows = buildStaffActivityRows({
      staffNames: ["A"],
      bills: [{ createdByName: "A", totalAmount: 11500, status: "paid" }],
      cancelledByActor: [],
      payments: [
        cashPay("A", 11500),
        cashPay("A", -2000),
        cashPay("A", 2000),
      ],
    });
    expect(rows[0]!.cashCollected).toBe(13500);
    expect(rows[0]!.cashRefunded).toBe(2000);
    expect(netClinicCash(rows[0]!.cashCollected, rows[0]!.cashRefunded)).toBe(11500);
  });
});

describe("partial refund", () => {
  it("attributes ₹2000 refund only to refunding user; bill created stays full", () => {
    const rows = buildStaffActivityRows({
      staffNames: ["User1", "User2"],
      bills: [{ createdByName: "User1", totalAmount: 11500, status: "paid" }],
      cancelledByActor: [],
      payments: [cashPay("User1", 11500), cashPay("User2", -2000)],
    });
    const u1 = rows.find((r) => r.name === "User1")!;
    const u2 = rows.find((r) => r.name === "User2")!;
    expect(u1.billsCreated).toBe(11500);
    expect(u1.cashCollected).toBe(11500);
    expect(u1.cashRefunded).toBe(0);
    expect(u2.cashRefunded).toBe(2000);
    expect(u2.billsCancelled).toBe(0);
    expect(netClinicCash(11500, 2000)).toBe(9500);
  });
});

describe("cancel without refund", () => {
  it("shows cancellation under canceller, no cash refund", () => {
    const rows = buildStaffActivityRows({
      staffNames: ["User1", "User2"],
      bills: [{ createdByName: "User1", totalAmount: 5000, status: "cancelled" }],
      cancelledByActor: [{ cancelledByName: "User2", totalAmount: 5000 }],
      payments: [upiPay("User1", 5000)],
    });
    const u2 = rows.find((r) => r.name === "User2")!;
    expect(u2.billsCancelled).toBe(5000);
    expect(u2.cashRefunded).toBe(0);
  });
});

describe("date-range independence (action timestamps)", () => {
  it("Monday collection vs Tuesday refund stay separate when callers pass range-scoped events", () => {
    const monday = buildStaffActivityRows({
      staffNames: ["User1"],
      bills: [{ createdByName: "User1", totalAmount: 11500, status: "paid" }],
      cancelledByActor: [],
      payments: [cashPay("User1", 11500)],
    });
    expect(monday[0]!.cashCollected).toBe(11500);
    expect(monday[0]!.cashRefunded).toBe(0);

    const tuesday = buildStaffActivityRows({
      staffNames: ["User2"],
      bills: [],
      cancelledByActor: [{ cancelledByName: "User2", totalAmount: 11500 }],
      payments: [cashPay("User2", -11500)],
    });
    expect(tuesday[0]!.billsCreated).toBe(0);
    expect(tuesday[0]!.billsCancelled).toBe(11500);
    expect(tuesday[0]!.cashRefunded).toBe(11500);
    expect(netClinicCash(0, 11500)).toBe(-11500);
  });
});

/**
 * The Staff Reconciliation footer buckets (3 Dec 2026).
 *
 * Sanjeev's slip for closure #427 printed "BILLS EDITED/MODIFIED → 2" while that
 * day he had cancelled 1 bill, refunded 2 and renamed a referral on 3 — the 2 it
 * printed were receipt re-prints. The old query excluded every operational change
 * type, so cancellations/refunds/referrals were invisible and only reprints
 * survived. These buckets are the owner's stated reading order for a clerk's
 * hisab: counts per action, one anchor line for distinct bills touched.
 */
const touched = (...changeTypes: string[]) => ({ changeTypes });

describe("countStaffBillActivity — slip buckets", () => {
  it("replays Sanjeev's 3-Dec day: 4 bills touched, 3 referrals, 1 cancel, 2 refunds, 2 re-prints", () => {
    const counts = countStaffBillActivity([
      // Cancelled with its auto-refund, in the same second, plus the cascade row.
      touched("bill_created", "bill_cancelled", "refund_processed", "tests_cancelled_cascade"),
      // Refunded and then renamed to another referring doctor; receipt re-printed.
      touched("refund_processed", "referral", "reprint"),
      touched("referral"),
      touched("referral"),
      // Created, paid, re-printed later: a sheet used, nothing modified.
      touched("bill_created", "payment_collected", "reprint"),
    ]);
    expect(counts).toMatchObject({
      billsEditedModified: 4,
      referralEdits: 3,
      cancellations: 1,
      refunds: 2,
      reprints: 2,
      amountTestEdits: 0,
      bookReroutes: 0,
      deletions: 0,
      otherChanges: 0,
    });
  });

  it("counts a bill that falls in two buckets once on the anchor line", () => {
    // The anchor says "distinct bills" precisely because the category lines below
    // it can add to more than it.
    const counts = countStaffBillActivity([
      touched("discount", "referral", "bill_cancelled", "refund_processed"),
    ]);
    expect(counts.billsEditedModified).toBe(1);
    expect(counts.amountTestEdits + counts.referralEdits + counts.cancellations + counts.refunds).toBe(4);
  });

  it("counts one bucket once per bill however many rows wrote it", () => {
    // Two discount edits on one bill are one bill with an amount edit.
    const counts = countStaffBillActivity([touched("discount", "discount", "totalAmount")]);
    expect(counts.amountTestEdits).toBe(1);
    expect(counts.billsEditedModified).toBe(1);
  });

  it("counts re-print events, not re-printed bills", () => {
    // Three receipts on one bill used three sheets of paper.
    const counts = countStaffBillActivity([touched("reprint", "reprint", "reprint")]);
    expect(counts.reprints).toBe(3);
    expect(counts.billsEditedModified).toBe(0);
  });

  it("buckets the legacy spellings that released history carries", () => {
    // Any past closure can be re-printed, and older builds wrote these verbs.
    const counts = countStaffBillActivity([
      touched("refund"),
      touched("cancelled"),
      touched("tests-cancelled"),
      touched("test-cancelled"),
    ]);
    expect(counts.refunds).toBe(1);
    expect(counts.cancellations).toBe(1);
    expect(counts.amountTestEdits).toBe(2);
    expect(counts.billsEditedModified).toBe(4);
  });

  it("never lets an advisory flag look like an edit", () => {
    // These rows warn the desk; the clerk changed nothing on the bill.
    const counts = countStaffBillActivity([
      touched("subtotal_mismatch_warning"),
      touched("discount_override_warning"),
      touched("overpayment_flagged"),
      touched("bill_created", "payment_collected"),
    ]);
    expect(counts.billsEditedModified).toBe(0);
    expect(counts.otherChanges).toBe(0);
    expect(counts.reprints).toBe(0);
  });

  it("surfaces an unrecognised audit verb instead of dropping it", () => {
    const counts = countStaffBillActivity([touched("super_edit", "bill_created")]);
    expect(counts.otherChanges).toBe(1);
    expect(counts.billsEditedModified).toBe(1);
  });
});

describe("buildStaffActivityLines — what the footer prints", () => {
  const zeros = {
    billsEditedModified: 0,
    amountTestEdits: 0,
    referralEdits: 0,
    cancellations: 0,
    refunds: 0,
    bookReroutes: 0,
    deletions: 0,
    otherChanges: 0,
    reprints: 0,
  };

  it("prints the anchor line even on a quiet day", () => {
    const lines = buildStaffActivityLines(zeros, 0);
    expect(lines.map((l) => l.label)).toEqual(["BILLS EDITED/MODIFIED"]);
    expect(lines[0]!.value).toBe(0);
    // A zero here is a claim that nothing was edited, not an omission.
    expect(lines[0]!.suffix).toBe(" (distinct bills)");
  });

  it("hides a category line at zero and shows it at one", () => {
    const quiet = buildStaffActivityLines({ ...zeros, referralEdits: 0 }, 0);
    expect(quiet.map((l) => l.label)).not.toContain("REFERRAL NAME EDITS");
    const busy = buildStaffActivityLines({ ...zeros, billsEditedModified: 1, referralEdits: 1 }, 0);
    expect(busy.map((l) => l.label)).toEqual(["BILLS EDITED/MODIFIED", "REFERRAL NAME EDITS"]);
  });

  it("keeps the owner's reading order and marks which lines nest under the anchor", () => {
    const lines = buildStaffActivityLines(
      {
        billsEditedModified: 9,
        amountTestEdits: 1,
        referralEdits: 2,
        cancellations: 1,
        refunds: 1,
        bookReroutes: 1,
        deletions: 1,
        otherChanges: 1,
        reprints: 3,
      },
      4,
    );
    expect(lines.map((l) => `${l.label}=${l.value}${l.sub ? " (sub)" : ""}`)).toEqual([
      "BILLS EDITED/MODIFIED=9",
      "AMOUNT / TEST EDITS=1 (sub)",
      "REFERRAL NAME EDITS=2 (sub)",
      "CANCELLATIONS=1 (sub)",
      "REFUNDS=1 (sub)",
      "BOOK RE-ROUTES=1 (sub)",
      "BILLS DELETED=1 (sub)",
      "OTHER BILL CHANGES=1 (sub)",
      "VOUCHER EDITS=4 (sub)",
      "RECEIPTS RE-PRINTED=3",
    ]);
  });
});
