/**
 * All-Staff Daily Summary — reconciliation module math.
 *
 * Two axes exist in this app and only one answers "how much cash is in the
 * drawer":
 *
 *   payment axis — rows in `payments` that actually moved money
 *   bill axis    — `bills.total_amount`, what was printed on a piece of paper
 *
 * A bill cancelled and refunded on the same day sits on the bill axis once
 * (cancelled) and on the payment axis once (refunded). Adding both terms to a
 * deduction list removes the same rupees twice. Discounts are the same trap
 * from the other side: `total_amount` is stored post-discount, so the discounted
 * money was never collected and cannot be deducted from what was.
 *
 * The server deleted that formula in its payment-axis fix (daily-summary.ts
 * `computeDailySummaryCashMath`); this module is the client half, and it no
 * longer computes cash at all — it prints the server's `physicalCashInHand`
 * alongside the money rows that make it up, and keeps every bill-axis figure
 * marked as information.
 */

export type ReconciliationInput = {
  newBillingCollected: number;
  oldDuesCollected: number;
  totalReceived: number;
  cancelledBillsAmount: number;
  discountsGiven: number;
  sameDayRefunds: number;
  backdatedRefunds: number;
  totalRefunded: number;
  cashCollection: number;
  cashRefunded: number;
  cashExpenses: number;
  digitalExpenses: number;
  totalExpenses: number;
  digitalCollection: number;
  netDigitalCollection: number;
  suspensePaymentAmount: number;
  physicalCashInHand: number;
};

export type ReconciliationRowKind = "in" | "out" | "total" | "info";

export type ReconciliationRow = {
  key: string;
  label: string;
  amount: number;
  kind: ReconciliationRowKind;
  note?: string;
};

export type ReconciliationSection = {
  key: string;
  title: string;
  rows: ReconciliationRow[];
};

export type Reconciliation = {
  sections: ReconciliationSection[];
  expectedPhysicalCash: number;
};

export function money(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

export function buildReconciliation(i: ReconciliationInput): Reconciliation {
  const cashRefunded = money(i.cashRefunded);
  const cashExpenses = money(i.cashExpenses);
  const digitalRefunded = Math.max(0, money(i.digitalCollection) - money(i.netDigitalCollection));
  const suspense = money(i.suspensePaymentAmount);

  // The server's number is the authority: the client does not re-derive cash.
  const expectedPhysicalCash = money(i.physicalCashInHand);

  const sections: ReconciliationSection[] = [
    {
      key: "drawer",
      title: "Cash that should be in the drawer",
      rows: [
        { key: "cashIn", label: "Cash collected", amount: money(i.cashCollection), kind: "in" },
        { key: "cashRefund", label: "Cash handed back as refunds", amount: cashRefunded, kind: "out" },
        { key: "cashExpense", label: "Cash paid out as expenses", amount: cashExpenses, kind: "out" },
        { key: "cashTotal", label: "Expected physical cash", amount: expectedPhysicalCash, kind: "total" },
      ],
    },
    {
      key: "receipts",
      title: "Money received, by what it paid for",
      rows: [
        { key: "newBilling", label: "New billing collected (bills created today)", amount: money(i.newBillingCollected), kind: "in" },
        { key: "oldDues", label: "Old dues collected (bills from earlier days)", amount: money(i.oldDuesCollected), kind: "in" },
        {
          key: "receivedTotal",
          label: "Total received",
          amount: money(i.totalReceived),
          kind: "total",
          note: "the same money as cash + digital collected, before refunds",
        },
      ],
    },
    {
      key: "returns",
      title: "Money handed back to patients",
      rows: [
        { key: "sameDay", label: "Refunds on bills created today", amount: money(i.sameDayRefunds), kind: "out" },
        { key: "backdated", label: "Refunds on bills from earlier days", amount: money(i.backdatedRefunds), kind: "out" },
        {
          key: "refundTotal",
          label: "Total refunds",
          amount: money(i.totalRefunded),
          kind: "total",
          note: "counted once each, whether or not the bill was also cancelled",
        },
      ],
    },
    {
      key: "digital",
      title: "Settlement that never reaches the drawer",
      rows: [
        { key: "digitalIn", label: "Digital collected (UPI, card, bank, gateway)", amount: money(i.digitalCollection), kind: "in" },
        { key: "digitalRefund", label: "Refunded back through a digital mode", amount: digitalRefunded, kind: "out" },
        { key: "digitalNet", label: "Net digital collection", amount: money(i.netDigitalCollection), kind: "total" },
      ],
    },
    {
      key: "expenses",
      title: "Money paid out of the till, by how it was paid",
      rows: [
        { key: "expenseCash", label: "Paid in cash", amount: cashExpenses, kind: "out" },
        { key: "expenseDigital", label: "Paid through a digital mode", amount: money(i.digitalExpenses), kind: "out" },
        {
          key: "expenseTotal",
          label: "Total expenses",
          amount: money(i.totalExpenses),
          kind: "total",
          note: "only the cash half leaves the drawer; the drawer line above already deducts it",
        },
      ],
    },
    {
      key: "informational",
      title: "Not deducted — this money is already accounted for",
      rows: [
        {
          key: "cancelled",
          label: "Cancelled bills",
          amount: money(i.cancelledBillsAmount),
          kind: "info",
          note: "an unpaid cancellation never entered the drawer; a paid one is already inside refunds",
        },
        {
          key: "discounts",
          label: "Discounts given",
          amount: money(i.discountsGiven),
          kind: "info",
          note: "bill totals are stored after discount, so this money was never collected",
        },
        ...(suspense
          ? [
              {
                key: "suspense",
                label: "Payments whose method needs review",
                amount: suspense,
                kind: "info" as ReconciliationRowKind,
                note: "held out of both the cash and the digital side until the method is corrected",
              },
            ]
          : []),
      ],
    },
  ];

  return { sections, expectedPhysicalCash };
}
