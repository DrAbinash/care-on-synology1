/**
 * Staff Activity row builder — action-based attribution (immutable per actor).
 *
 * Bills Created  → bill_created_by (createdByName)
 * Cash Collected → payment_collected_by (recordedByName, amount > 0, cash)
 * Bills Cancelled → bill_cancelled_by (cancelledByName)
 * Cash Refunded  → refund_processed_by (recordedByName, amount < 0, cash)
 *
 * Cancellation by User2 must NOT reduce User1's Bills Created or Cash Collected.
 */

export type StaffActivityBill = {
  createdByName: string | null;
  totalAmount: number | string;
  status: string;
};

export type StaffActivityCancel = {
  cancelledByName: string | null;
  totalAmount: number | string;
};

export type StaffActivityPayment = {
  recordedByName: string | null;
  amount: number | string;
  method: string | null;
  isCash: boolean;
  isDigital: boolean;
  isKnown: boolean;
};

export type StaffActivityRow = {
  name: string;
  billsCreated: number;
  cashCollected: number;
  digitalCollected: number;
  billsCancelled: number;
  cashRefunded: number;
  digitalRefunded: number;
  billCreateCount: number;
  cancellationCount: number;
};

export function buildStaffActivityRows(opts: {
  staffNames: string[];
  bills: StaffActivityBill[];
  cancelledByActor: StaffActivityCancel[];
  payments: StaffActivityPayment[];
}): StaffActivityRow[] {
  return opts.staffNames.map((name) => {
    const created = opts.bills.filter((b) => b.createdByName === name);
    const cancelled = opts.cancelledByActor.filter((b) => b.cancelledByName === name);
    const payPos = opts.payments.filter(
      (p) => p.recordedByName === name && Number(p.amount) > 0 && p.isKnown,
    );
    const payNeg = opts.payments.filter(
      (p) => p.recordedByName === name && Number(p.amount) < 0 && p.isKnown,
    );

    return {
      name,
      billsCreated: created.reduce((s, b) => s + Number(b.totalAmount), 0),
      billCreateCount: created.length,
      cashCollected: payPos.reduce((s, p) => s + (p.isCash ? Number(p.amount) : 0), 0),
      digitalCollected: payPos.reduce((s, p) => s + (p.isDigital ? Number(p.amount) : 0), 0),
      billsCancelled: cancelled.reduce((s, b) => s + Number(b.totalAmount), 0),
      cancellationCount: cancelled.length,
      cashRefunded: payNeg.reduce((s, p) => s + (p.isCash ? Math.abs(Number(p.amount)) : 0), 0),
      digitalRefunded: payNeg.reduce((s, p) => s + (p.isDigital ? Math.abs(Number(p.amount)) : 0), 0),
    };
  });
}

/** Clinic net cash from cash collections − cash refunds (not a per-staff drawer balance). */
export function netClinicCash(cashCollected: number, cashRefunded: number): number {
  return cashCollected - cashRefunded;
}

/**
 * Bill audit changeTypes that are operational events (create/pay/cancel/refund),
 * not document edits. Excluded from "Bill Edits" in My Activity Log / Control Logs.
 * PR #358 added bill_created + payment_collected for cash reconciliation — those
 * must not flood the edits tab.
 */
export const BILL_AUDIT_OPERATIONAL_CHANGE_TYPES = [
  "bill_created",
  "payment_collected",
  "referral",
  "bill_cancelled",
  "refund_processed",
  "tests_cancelled_cascade",
] as const;

/**
 * Staff Reconciliation slip buckets.
 *
 * The array above decides what a *screen* hides; it cannot also decide what the
 * owner holds a clerk to, because it was built for control logs that have no
 * reprint tab (see my-daily-summary.ts). The slip needs the opposite question:
 * of the bills this person touched after creating them, what did they change?
 * So the slip buckets its own vocabulary here rather than editing that array —
 * adding `reprint` to it would silently blank the Day Close and Dashboard
 * control logs, which is exactly why it was left out in the first place.
 *
 * A change type missing from both sets lands in `otherChanges` on purpose: an
 * unrecognised audit verb must never vanish from a signed paper unnoticed.
 */
export type StaffBillActivityBucket =
  | "amountTestEdits"
  | "referralEdits"
  | "cancellations"
  | "refunds"
  | "bookReroutes"
  | "deletions";

const BILL_AUDIT_BUCKET_BY_CHANGE_TYPE: Record<string, StaffBillActivityBucket> = {
  discount: "amountTestEdits",
  totalAmount: "amountTestEdits",
  subtotal: "amountTestEdits",
  taxAmount: "amountTestEdits",
  due_date: "amountTestEdits",
  balance_waived: "amountTestEdits",
  test_swapped: "amountTestEdits",
  // Both hyphenations exist in the code and in released history.
  "tests-cancelled": "amountTestEdits",
  "test-cancelled": "amountTestEdits",
  referral: "referralEdits",
  bill_cancelled: "cancellations",
  cancelled: "cancellations",
  // The cascade row is written in the same transaction, for the same bill, by
  // the same actor as its cancellation — counting bills keeps it from doubling.
  tests_cancelled_cascade: "cancellations",
  refund_processed: "refunds",
  refund: "refunds",
  ledger_moved: "bookReroutes",
  deleted: "deletions",
};

/**
 * The footer block, in the order the owner reads it. Mirrored in
 * `artifacts/diagnostic-erp/src/lib/staffDayCloseSlip.ts` because the two
 * packages share no module; `staffDayCloseEmail.test.ts` pins labels + order so
 * the emailed reconciliation can never print different words than the paper.
 */
export const STAFF_ACTIVITY_LINES: readonly {
  key: keyof StaffBillActivityCounts | "voucherEditsCount";
  label: string;
  sub: boolean;
  always?: boolean;
  suffix?: string;
}[] = [
  { key: "billsEditedModified", label: "BILLS EDITED/MODIFIED", sub: false, always: true, suffix: " (distinct bills)" },
  { key: "amountTestEdits", label: "AMOUNT / TEST EDITS", sub: true },
  { key: "referralEdits", label: "REFERRAL NAME EDITS", sub: true },
  { key: "cancellations", label: "CANCELLATIONS", sub: true },
  { key: "refunds", label: "REFUNDS", sub: true },
  { key: "bookReroutes", label: "BOOK RE-ROUTES", sub: true },
  { key: "deletions", label: "BILLS DELETED", sub: true },
  { key: "otherChanges", label: "OTHER BILL CHANGES", sub: true },
  { key: "voucherEditsCount", label: "VOUCHER EDITS", sub: true },
  { key: "reprints", label: "RECEIPTS RE-PRINTED", sub: false },
];

export type StaffActivityPrintLine = { label: string; value: number; sub: boolean; suffix?: string };

/** Zero-count category lines are hidden; the anchor line always prints. */
export function buildStaffActivityLines(
  counts: StaffBillActivityCounts,
  voucherEditsCount: number,
): StaffActivityPrintLine[] {
  const lines: StaffActivityPrintLine[] = [];
  for (const line of STAFF_ACTIVITY_LINES) {
    const value = line.key === "voucherEditsCount" ? voucherEditsCount : counts[line.key];
    if (!line.always && !(value > 0)) continue;
    lines.push({ label: line.label, value, sub: line.sub, suffix: line.suffix });
  }
  return lines;
}

/** A re-print is not a modification, and advisory rows are not actions at all. */
const BILL_AUDIT_NON_ACTION_CHANGE_TYPES = new Set([
  "bill_created",
  "payment_collected",
  "reprint",
  "subtotal_mismatch_warning",
  "discount_override_warning",
  "overpayment_flagged",
]);

export type StaffBillActivityCounts = {
  /** Distinct bills changed after issue — a bill in two buckets counts once. */
  billsEditedModified: number;
  amountTestEdits: number;
  referralEdits: number;
  cancellations: number;
  refunds: number;
  bookReroutes: number;
  deletions: number;
  otherChanges: number;
  /** Re-print events, not distinct bills: a receipt printed 3 times used 3 sheets. */
  reprints: number;
};

/**
 * Bucket one row per touched bill (all its audit verbs, repeats included) into
 * slip counts. Pure, so a slip can be proven without a database.
 */
export function countStaffBillActivity(
  billsTouched: Array<{ changeTypes: readonly string[] }>,
): StaffBillActivityCounts {
  const counts: StaffBillActivityCounts = {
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

  for (const { changeTypes } of billsTouched) {
    const buckets = new Set<StaffBillActivityBucket | "otherChanges">();
    for (const changeType of changeTypes) {
      if (changeType === "reprint") counts.reprints += 1;
      else if (BILL_AUDIT_NON_ACTION_CHANGE_TYPES.has(changeType)) continue;
      else buckets.add(BILL_AUDIT_BUCKET_BY_CHANGE_TYPE[changeType] ?? "otherChanges");
    }
    for (const bucket of buckets) counts[bucket] += 1;
    if (buckets.size > 0) counts.billsEditedModified += 1;
  }

  return counts;
}
