import { describe, expect, test } from "vitest";
import {
  buildDailyCollectionReportHtml,
  type DailyReportClosure,
} from "./dayCloseSummarySlip";

/** A day close of the shape the desk actually hands over: three clerks, one
 *  refund, one expense, and a drawer that balances. */
const sample: DailyReportClosure = {
  id: 512,
  closureDate: "2026-12-03",
  closedByName: "Sanjeev Kumar",
  coveredFromTs: "2026-12-02T18:30:00.000Z",
  coveredToTs: "2026-12-03T18:31:00.000Z",
  expectedCash: "12000.00", expectedUpi: "4500.50", expectedCard: "8000.00", expectedCheque: "0.00", expectedOther: "250.00",
  actualCash: "12000.00", actualUpi: "4500.50", actualCard: "8000.00", actualCheque: "0.00", actualOther: "250.00",
  variance: "0.00", varianceNote: "",
  billsCount: 42, paymentsCount: 39,
  totalExpected: "24750.50", totalActual: "24750.50",
  staffBreakdown: [
    { userName: "Sanjeev Kumar", cash: 5000, upi: 1200.5, card: 3000, cheque: 0, other: 0, total: 9200.5 },
    { userName: "Suraj Jha", cash: 7000, upi: 3300, card: 5000, cheque: 0, other: 250, total: 15550 },
  ],
  totalBilled: "132900.00",
  totalRefunds: "3500.00",
  totalExpenses: "1200.00",
  totalDue: "21400.00",
  testSummary: [{ testName: "MRI Brain Plain", category: "MRI", count: 4, total: 12000 }],
  expenseDetails: [{ amount: 700, category: "Stationery", description: "Film & printer ink" }],
  refundDetails: [{ billNumber: "BILL-10231", patientName: "Rahul S.", totalAmount: 2500, refundAmount: 1500 }],
};

/** The `.logo {` rule, isolated so a forced square cannot hide in another rule. */
function logoRule(html: string) {
  const at = html.indexOf(".logo {");
  expect(at, "the letterhead must keep its own rule").toBeGreaterThan(-1);
  return html.slice(at, html.indexOf("}", at));
}

describe("buildDailyCollectionReportHtml", () => {
  test("the owner's A4 report carries the clinic's letterhead", () => {
    const html = buildDailyCollectionReportHtml(sample, {
      name: "Care Diagnostics",
      logoDataUrl: "data:image/png;base64,abc",
    });
    expect(html).toContain('<img class="logo" src="data:image/png;base64,abc"');
    expect(html).toContain("@page { size: A4 portrait; margin: 10mm; }");
  });

  test("a missing branding prints no letterhead and no placeholder box", () => {
    const html = buildDailyCollectionReportHtml(sample, {});
    expect(html).not.toContain("<img");
    expect(html).not.toContain("logo-ph");
    // The title still has to say who the sheet belongs to, and production's
    // clinic_settings.name is blank, so the fallback is what the clinic reads.
    expect(html).toContain("<h1>Diagnostic Centre</h1>");
  });

  test("the letterhead keeps the wordmark's aspect instead of a forced box", () => {
    const html = buildDailyCollectionReportHtml(sample, { logoDataUrl: "data:image/png;base64,abc" });
    const rule = logoRule(html);
    // This is the defect class that printed the staff slip's mark at 23.8 x 6.6 mm:
    // a fixed width AND height make the artwork shrink inside its own box.
    expect(rule).not.toMatch(/(?:^|[;\s])width:\s*\d/);
    expect(rule).not.toMatch(/(?:^|[;\s])height:\s*\d/);
    expect(rule).toMatch(/object-fit:\s*contain/);
    // 200 x 80 is what the produced A4 was measured at (tmp/dc-logo-sweep.cjs):
    // the clinic's 1540x430 wordmark lands at 52.9 x 14.8 mm for 0.8 px of header,
    // while 240 px costs 12 px and 280 px costs 23 px on a sheet that is already
    // 23 px short of one page.
    expect(rule).toContain("max-width:200px");
    expect(rule).toContain("max-height:80px");
  });

  test("the mark sits left of the title and the title keeps its own column", () => {
    const html = buildDailyCollectionReportHtml(sample, { logoDataUrl: "data:image/png;base64,abc" });
    const header = html.slice(html.indexOf(".header {"), html.indexOf(".brand {"));
    expect(header).toContain("display:flex");
    expect(header).toContain("align-items:center");
    const brand = html.slice(html.indexOf(".brand {"), html.indexOf(".header h1"));
    expect(brand).toContain("flex:1");
    expect(brand).toContain("text-align:center");
    expect(html.indexOf('<img class="logo"')).toBeLessThan(html.indexOf('<div class="brand">'));
  });

  test("the header never lets branding inject markup", () => {
    const html = buildDailyCollectionReportHtml(sample, {
      name: "Care <script>alert(1)</script>",
      logoDataUrl: 'data:image/png;base64,abc" onload="evil()',
    });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain('onload="evil()');
    expect(html).toContain("Care &lt;script&gt;");
  });

  test("the extraction kept the money and the window the close covers", () => {
    const html = buildDailyCollectionReportHtml(sample, { name: "Care Diagnostics" });
    expect(html).toContain("Daily Collection Reconciliation Report");
    expect(html).toContain("Closed by Sanjeev Kumar");
    expect(html).toContain("₹1,32,900");
    expect(html).toContain("Balanced");
    expect(html).toContain("MRI Brain Plain");
    expect(html).toContain("BILL-10231");
    expect(html).toContain("Closure #512");
  });
});
