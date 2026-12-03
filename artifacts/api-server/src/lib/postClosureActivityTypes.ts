import type { StaffBillActivityCounts } from "./staffActivityAttribution";

/** Shared between day-close routes and staff day-close email builder. */
export type StaffPrintActivity = {
  /** Payments in this window on bills created before the window (old dues). */
  dueReceived: number;
  /** Bills this staff cancelled in the window (any original bill date). */
  cancelledBillsAmount: number;
  /**
   * Refunds this staff recorded in the window, excluding auto-refunds on bills
   * they themselves cancelled (those are already in cancelledBillsAmount).
   */
  refundsAmount: number;
  discountsGiven: number;
  discountBills: Array<{
    billId: number;
    billNumber: string;
    patientName: string;
    totalAmount: number;
    discountGiven: number;
    grossAmount: number;
    discountReason: string | null;
    discountReasonNote: string | null;
  }>;
  /**
   * What this staff member did to bills after issuing them, as distinct-bill
   * counts per action. Replaces the old single edit count, which was
   * `billEdits.length + voucherEdits.length` and therefore printed receipt
   * re-prints as edits while hiding cancellations, refunds and referral
   * renames — the rows the SQL exclusion list filtered out before they could
   * reach the slip.
   */
  activityCounts: StaffBillActivityCounts;
  /** Distinct vouchers this staff edited in the window (voucher_audits). */
  voucherEditsCount: number;
  expenseDetails: Array<{
    id: number;
    amount: number;
    category: string;
    description: string;
    paymentMode: string;
  }>;
  totalExpenses: number;
  cashExpenses: number;
  digitalExpenses: number;
};
