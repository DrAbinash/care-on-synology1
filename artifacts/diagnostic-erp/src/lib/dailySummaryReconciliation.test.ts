import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildReconciliation,
  type ReconciliationInput,
  type ReconciliationRow,
} from "./dailySummaryReconciliation";
import { DailyReconTable } from "../components/DailyReconTable";

/**
 * Every figure below was read from production `care-db` on 2026-12-06 for the
 * IST day 2026-12-05, clinic-wide (no staff filter — the rows the All-Staff
 * page fetches from /api/daily-summary?date=2026-12-05):
 *
 *   payments.created_at on 05 Dec, collectible rows:
 *     cash   in  ₹2,62,550  (51 rows)      digital in ₹87,200 (33 rows)
 *     cash  out  ₹ 2,200    ( 1 row — payment 18841, note "REFUND on
 *                             cancellation:" on bill 2026120970 / id 16900)
 *   bills.created_at on 05 Dec:
 *     128 non-cancelled: Σ subtotal ₹3,97,100 − Σ discount ₹6,800
 *                        = Σ total_amount ₹3,90,300 (0 rows differ)
 *     1 cancelled: bill 16900, total ₹2,200, paid ₹0, refund ₹2,200
 *   expense_payments.created_at on 05 Dec: none.
 *   No payment row that day carried an unrecognized method → suspense ₹0.
 */
const PROD_05_DEC: ReconciliationInput = {
  newBillingCollected: 349750,
  oldDuesCollected: 0,
  totalReceived: 349750,
  cancelledBillsAmount: 2200,
  discountsGiven: 6800,
  sameDayRefunds: 2200,
  backdatedRefunds: 0,
  totalRefunded: 2200,
  cashCollection: 262550,
  cashRefunded: 2200,
  cashExpenses: 0,
  digitalExpenses: 0,
  totalExpenses: 0,
  digitalCollection: 87200,
  netDigitalCollection: 87200,
  suspensePaymentAmount: 0,
  physicalCashInHand: 260350,
};

function rowsIn(input: ReconciliationInput, key: string): ReconciliationRow[] {
  return buildReconciliation(input).sections.find((s) => s.key === key)!.rows;
}

function rowsOf(key: string): ReconciliationRow[] {
  return rowsIn(PROD_05_DEC, key);
}

function signed(rows: ReconciliationRow[]): number {
  return rows.reduce(
    (s, r) => (r.kind === "in" ? s + r.amount : r.kind === "out" ? s - r.amount : s),
    0,
  );
}

describe("All-Staff reconciliation · the drawer line", () => {
  it("reports the ₹2,60,350 the drawer holds, not the ₹2,51,350 the old formula printed", () => {
    expect(buildReconciliation(PROD_05_DEC).expectedPhysicalCash).toBe(260350);
  });

  it("takes cash from the server instead of re-deriving it in the browser", () => {
    // The single-source rule: this page has no cash formula of its own any more,
    // so a changed server number reaches the page unchanged.
    expect(
      buildReconciliation({ ...PROD_05_DEC, physicalCashInHand: 999 }).expectedPhysicalCash,
    ).toBe(999);
  });

  it("prints drawer rows that add up to the line they end on", () => {
    const drawer = rowsOf("drawer");
    const total = drawer.find((r) => r.kind === "total")!;
    expect(signed(drawer.filter((r) => r.kind !== "total"))).toBe(total.amount);
    expect(total.amount).toBe(buildReconciliation(PROD_05_DEC).expectedPhysicalCash);
  });
});

describe("a bill cancelled and refunded is deducted once", () => {
  // bill 2026120970: ₹2,200 in as cash payment 18835 at 09:50, ₹2,200 back out
  // as cash payment 18841 at 10:17, same staff, same day. The drawer is short
  // ₹2,200 — never ₹4,400.
  it("moves only when money actually moves", () => {
    const neverPaidCancellation: ReconciliationInput = {
      ...PROD_05_DEC,
      cashCollection: PROD_05_DEC.cashCollection - 2200,
      cashRefunded: 0,
      physicalCashInHand: PROD_05_DEC.physicalCashInHand - 2200,
      sameDayRefunds: 0,
      totalRefunded: 0,
      totalReceived: PROD_05_DEC.totalReceived - 2200,
    };
    expect(buildReconciliation(neverPaidCancellation).expectedPhysicalCash).toBe(
      PROD_05_DEC.physicalCashInHand - 2200,
    );
  });

  it("is unmoved by the bill-axis cancellation total", () => {
    // The old formula subtracted cancelledBillsAmount AND totalRefunded, so
    // raising the cancelled figure alone changed the cash line. It must not.
    expect(
      buildReconciliation({ ...PROD_05_DEC, cancelledBillsAmount: 0 }).expectedPhysicalCash,
    ).toBe(buildReconciliation(PROD_05_DEC).expectedPhysicalCash);
    expect(
      buildReconciliation({ ...PROD_05_DEC, cancelledBillsAmount: 999999 }).expectedPhysicalCash,
    ).toBe(buildReconciliation(PROD_05_DEC).expectedPhysicalCash);
  });

  it("is unmoved by a discount that was already off the bill total", () => {
    // 128 of 128 active bills on 05 Dec satisfy total_amount = subtotal −
    // discount, so the ₹6,800 never reached the drawer.
    expect(
      buildReconciliation({ ...PROD_05_DEC, discountsGiven: 0 }).expectedPhysicalCash,
    ).toBe(buildReconciliation(PROD_05_DEC).expectedPhysicalCash);
  });

  it("shows cancellation and discount as information, never as a deduction", () => {
    const info = rowsOf("informational");
    expect(info.map((r) => r.key)).toEqual(
      expect.arrayContaining(["cancelled", "discounts"]),
    );
    for (const row of info) expect(row.kind).toBe("info");
    // Nothing in the deducted section carries a bill-axis amount.
    const deductedKeys = rowsOf("drawer")
      .filter((r) => r.kind === "out")
      .map((r) => r.key);
    expect(deductedKeys).toEqual(["cashRefund", "cashExpense"]);
  });

  it("keeps every refund rupee visible in exactly one place", () => {
    const returns = rowsOf("returns");
    const split =
      returns.find((r) => r.key === "sameDay")!.amount +
      returns.find((r) => r.key === "backdated")!.amount;
    expect(split).toBe(returns.find((r) => r.key === "refundTotal")!.amount);
    expect(split).toBe(PROD_05_DEC.totalRefunded);
  });
});

describe("money that leaves through something other than the drawer", () => {
  // 05 Dec had no clinic expenses, which is exactly why a formula that mixed
  // expenses into the cash line could look plausible for so long.
  it("still adds up when cash expenses exist", () => {
    const withExpenses: ReconciliationInput = {
      ...PROD_05_DEC,
      cashExpenses: 1500,
      digitalExpenses: 500,
      totalExpenses: 2000,
      physicalCashInHand: PROD_05_DEC.physicalCashInHand - 1500,
    };
    const recon = buildReconciliation(withExpenses);
    const drawer = rowsIn(withExpenses, "drawer");
    expect(signed(drawer.filter((r) => r.kind !== "total"))).toBe(recon.expectedPhysicalCash);
    expect(recon.expectedPhysicalCash).toBe(258850);
  });

  it("prints the cash half of expenses once, as the drawer's own deduction", () => {
    const expenses = rowsOf("expenses");
    expect(expenses.map((r) => r.key)).toEqual(["expenseCash", "expenseDigital", "expenseTotal"]);
    const drawerCashExpense = rowsOf("drawer").find((r) => r.key === "cashExpense")!;
    expect(expenses.find((r) => r.key === "expenseCash")!.amount).toBe(drawerCashExpense.amount);
  });

  it("shows a refund paid through UPI on the digital side and leaves the drawer alone", () => {
    // ₹2,200 of the refund in this fixture was cash. Had it been UPI, the drawer
    // would hold every rupee the server says it holds.
    const digitalRefund: ReconciliationInput = {
      ...PROD_05_DEC,
      cashRefunded: 0,
      physicalCashInHand: PROD_05_DEC.physicalCashInHand + 2200,
      digitalCollection: PROD_05_DEC.digitalCollection + 2200,
    };
    const digital = rowsIn(digitalRefund, "digital");
    expect(digital.find((r) => r.key === "digitalRefund")!.amount).toBe(2200);
    expect(buildReconciliation(digitalRefund).expectedPhysicalCash).toBe(262550);
  });
});

/**
 * One `<tr>…</tr>` of static markup, addressed by a needle that must appear
 * exactly once. The drawer's formula caption reprints its own row labels with
 * non-breaking inner spaces, so a plain label still addresses one row only —
 * and this helper fails loudly if that ever stops being true.
 */
function rowMarkup(html: string, needle: string): string {
  const rows = html.split("<tr").filter((r) => r.includes(needle));
  if (rows.length !== 1) {
    throw new Error(`expected exactly one row containing "${needle}", got ${rows.length}`);
  }
  return rows[0];
}

describe("the statement as the browser renders it", () => {
  // The drawer's formula caption reprints its row labels with non-breaking
  // spaces, so a plain-label needle below addresses the row and not the caption.
  const html = renderToStaticMarkup(
    createElement(DailyReconTable, { recon: buildReconciliation(PROD_05_DEC) }),
  );

  it("prints the drawer figure, and cannot print the double-counted one", () => {
    expect(html).toContain("₹2,60,350.00");
    expect(html).not.toContain("₹2,51,350.00");
  });

  it("subtracts the refund that left in cash and nothing that never arrived", () => {
    expect(rowMarkup(html, "Cash handed back as refunds")).toContain("− ₹2,200.00");
    // Bill-axis figures carry an amount but never a minus sign.
    expect(rowMarkup(html, "Cancelled bills")).not.toMatch(/−\s*₹/);
    expect(rowMarkup(html, "Cancelled bills")).toContain("₹2,200.00");
    expect(rowMarkup(html, "Discounts given")).not.toMatch(/−\s*₹/);
    expect(html.match(/−\s*₹6,800\.00/g) ?? []).toHaveLength(0);
  });

  it("does not treat digital settlement as cash leaving the drawer", () => {
    expect(html.match(/−\s*₹87,200\.00/g) ?? []).toHaveLength(0);
    expect(rowMarkup(html, "Digital collected")).toContain("₹87,200.00");
  });

  it("states each section total once", () => {
    expect(rowMarkup(html, "Expected physical cash")).toContain("₹2,60,350.00");
    expect(rowMarkup(html, "Total refunds")).toContain("₹2,200.00");
    expect(rowMarkup(html, "Total received")).toContain("₹3,49,750.00");
    expect(rowMarkup(html, "Total expenses")).toContain("₹0.00");
  });

  it("explains the drawer line with exactly the rows it deducts", () => {
    const NBSP = String.fromCharCode(160);
    const caption = rowMarkup(html, "Expected physical cash").match(/= [^<]*/)![0];
    for (const row of rowsOf("drawer")) {
      if (row.kind === "total") continue;
      expect(caption).toContain(row.label.replace(/ /g, NBSP));
    }
    // Two minus signs on the line, two deduction rows on the page. A third would
    // mean the paper subtracts something the module does not.
    expect(caption.match(/−/g) ?? []).toHaveLength(2);
  });
});
