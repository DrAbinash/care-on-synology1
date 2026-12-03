/**
 * The owner's Daily Collection Reconciliation Report — the A4 sheet the day
 * closes with. It lives here rather than inside DayClose.tsx for the same
 * reason the staff slip does: a page-local template cannot be rendered by a
 * test or by scripts/preview-staff-reconciliation.mjs, and this paper is signed
 * by a human, so its layout has to be measurable before it is changed.
 */

export type DailyReportClinic = {
  name?: string;
  logoDataUrl?: string | null;
  dayCloseAutoPrint?: boolean;
};

export type DailyReportClosure = {
  id: number;
  closureDate: string;
  closedByName: string;
  coveredFromTs: string | null;
  coveredToTs: string;
  expectedCash: string; expectedUpi: string; expectedCard: string; expectedCheque: string; expectedOther: string;
  actualCash: string; actualUpi: string; actualCard: string; actualCheque: string; actualOther: string;
  variance: string; varianceNote: string;
  billsCount: number; paymentsCount: number;
  totalExpected: string; totalActual: string;
  staffBreakdown: {
    userName: string;
    cash: number; upi: number; card: number; cheque: number; other: number; total: number;
  }[];
  totalBilled?: string;
  totalRefunds?: string;
  totalExpenses?: string;
  totalDue?: string;
  testSummary?: { testName: string; category: string; count: number; total: number }[];
  expenseDetails?: { amount: number; category: string; description: string }[];
  refundDetails?: { billNumber: string; patientName: string; totalAmount: number; refundAmount: number }[];
};

const inr = (n: number) =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(n);

const fmtIst = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" }) : "—";

function n(v: string | number | undefined | null): number {
  return Number(v ?? 0) || 0;
}

export function buildDailyCollectionReportHtml(
  c: DailyReportClosure,
  clinic: DailyReportClinic,
): string {
  const esc = (s: string) => String(s).replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]!));
  const variance = n(c.variance);
  const varianceLabel = variance === 0
    ? `<span style="color:#166534;font-weight:700">Balanced</span>`
    : variance < 0
      ? `<span style="color:#991b1b;font-weight:700">Short ${esc(inr(Math.abs(variance)))}</span>`
      : `<span style="color:#92400e;font-weight:700">Surplus ${esc(inr(variance))}</span>`;

  const totalBilled = n(c.totalBilled ?? c.totalExpected);
  const totalRefunds = n(c.totalRefunds);
  const totalExpenses = n(c.totalExpenses);
  const totalDue = n(c.totalDue);
  const netCollection = totalBilled - totalRefunds - totalExpenses;
  const digitalTotal = n(c.expectedUpi) + n(c.expectedCard) + n(c.expectedCheque) + n(c.expectedOther);
  const actualCash = n(c.actualCash);
  const actualDigital = n(c.actualUpi) + n(c.actualCard) + n(c.actualCheque) + n(c.actualOther);
  const expectedCash = n(c.expectedCash);

  const staffRows = (c.staffBreakdown ?? []).map((s) => {
    const sCash = n(s.cash);
    const sUpi = n(s.upi);
    const sCard = n(s.card);
    const sCheque = n(s.cheque);
    const sOther = n(s.other);
    const sDigital = sUpi + sCard + sCheque + sOther;
    return `<tr>
      <td style="padding:6px;border-bottom:1px solid #eee">${esc(s.userName)}</td>
      <td style="padding:6px;border-bottom:1px solid #eee;text-align:right">${esc(inr(sCash))}</td>
      <td style="padding:6px;border-bottom:1px solid #eee;text-align:right">${esc(inr(sDigital))}</td>
      <td style="padding:6px;border-bottom:1px solid #eee;text-align:right;font-weight:700">${esc(inr(n(s.total)))}</td>
    </tr>`;
  }).join("");

  const refundRows = (c.refundDetails ?? []).map((r) => `<tr>
    <td style="padding:6px;border-bottom:1px solid #eee">${esc(r.billNumber)}</td>
    <td style="padding:6px;border-bottom:1px solid #eee">${esc(r.patientName)}</td>
    <td style="padding:6px;border-bottom:1px solid #eee;text-align:right">${esc(inr(n(r.totalAmount)))}</td>
    <td style="padding:6px;border-bottom:1px solid #eee;text-align:right;font-weight:700">${esc(inr(n(r.refundAmount)))}</td>
  </tr>`).join("");

  const expenseRows = (c.expenseDetails ?? []).map((e) => `<tr>
    <td style="padding:6px;border-bottom:1px solid #eee">${esc(e.category)}</td>
    <td style="padding:6px;border-bottom:1px solid #eee">${esc(e.description)}</td>
    <td style="padding:6px;border-bottom:1px solid #eee;text-align:right;font-weight:700">${esc(inr(n(e.amount)))}</td>
  </tr>`).join("");

  const testRows = (c.testSummary ?? []).map((t) => `<tr>
    <td style="padding:6px;border-bottom:1px solid #eee">${esc(t.testName)}</td>
    <td style="padding:6px;border-bottom:1px solid #eee">${esc(t.category)}</td>
    <td style="padding:6px;border-bottom:1px solid #eee;text-align:right">${t.count}</td>
    <td style="padding:6px;border-bottom:1px solid #eee;text-align:right;font-weight:700">${esc(inr(n(t.total)))}</td>
  </tr>`).join("");

  const cardBox = (label: string, value: string, accent: string) => `
    <div style="flex:1;min-width:120px;background:#fff;border-radius:6px;border:1px solid #e2e8f0;padding:10px;text-align:center">
      <div style="font-size:11px;color:#64748b;text-transform:uppercase;margin-bottom:4px">${esc(label)}</div>
      <div style="font-size:18px;font-weight:700;color:${accent}">${esc(value)}</div>
    </div>`;

  // Same rule as every other letterhead in the clinic: a wordmark with no width
  // of its own, so nothing forces it into a square it has to shrink inside.
  const logoHtml = clinic?.logoDataUrl
    ? `<img class="logo" src="${esc(clinic.logoDataUrl)}" alt="" />`
    : "";

  return `<!doctype html><html><head><meta charset="utf-8"><title>Daily Collection Report ${esc(c.closureDate)}</title>
  <style>
    @page { size: A4 portrait; margin: 10mm; }
    body { font-family: Arial, sans-serif; color:#1a1a2e; margin:0; padding:0; font-size:12px; }
    .header { display:flex; align-items:center; gap:12px; padding:8px 0; border-bottom:3px solid #1e3a5f; margin-bottom:12px; }
    /* Sized from the produced A4, not from the box: the clinic's wordmark is
       1540x430, so 200px carries it at 52.9 x 14.8 mm — wider than the staff
       slip's 47.6 mm, because the sheet is 190 mm instead of 136 mm. The header
       row already reserves 74 px of three centred lines, so a 44.7 px-tall mark
       is free and this one costs 0.8 px; 240 px costs 12 px and 280 px costs
       23 px, and this sheet is already 23 px short of fitting. */
    .logo { max-width:200px; max-height:80px; object-fit:contain; flex-shrink:0; }
    .brand { flex:1; text-align:center; }
    .header h1 { font-size:20px; margin:0; color:#1e3a5f; }
    .header .subtitle { font-size:12px; color:#64748b; margin-top:2px; }
    .section-title { background:#1e3a5f; color:#fff; font-size:12px; font-weight:700; padding:6px 10px; margin:16px 0 0; border-radius:4px 4px 0 0; }
    .table { width:100%; border-collapse:collapse; }
    .table th { background:#f1f5f9; padding:6px 8px; text-align:left; font-size:11px; font-weight:700; border-bottom:2px solid #e2e8f0; }
    .table td { padding:6px 8px; border-bottom:1px solid #f1f5f9; }
    .table td:last-child, .table th:last-child { text-align:right; }
    .card-row { display:flex; gap:8px; margin:8px 0; flex-wrap:wrap; }
    .two-col { display:flex; gap:16px; margin-top:8px; }
    .col { flex:1; }
    .col-table { width:100%; border-collapse:collapse; }
    .col-table th { background:#f1f5f9; padding:5px 8px; text-align:left; font-size:11px; font-weight:700; border-bottom:2px solid #e2e8f0; }
    .col-table td { padding:5px 8px; border-bottom:1px solid #f1f5f9; }
    .col-table td:last-child { text-align:right; font-weight:600; }
    .grand-row td { border-top:2px solid #1e3a5f; padding-top:6px; font-weight:700; font-size:13px; }
    .note { margin-top:8px; padding:6px; background:#fef9e7; border:1px dashed #d97706; font-size:11px; border-radius:4px; }
    .footer { margin-top:12px; text-align:center; font-size:10px; color:#666; padding-top:8px; border-top:1px solid #eee; }
  </style></head><body>

  <div class="header">
    ${logoHtml}
    <div class="brand">
      <h1>${esc(clinic?.name || "Diagnostic Centre")}</h1>
      <div class="subtitle">Daily Collection Reconciliation Report &middot; ${esc(c.closureDate)}</div>
      <div class="subtitle">Closed by ${esc(c.closedByName)} &middot; ${esc(fmtIst(c.coveredFromTs))} &rarr; ${esc(fmtIst(c.coveredToTs))}</div>
    </div>
  </div>

  <!-- Summary Cards -->
  <div class="card-row">
    ${cardBox("Total Billed", inr(totalBilled), "#1e3a5f")}
    ${cardBox("Cash", inr(expectedCash), "#059669")}
    ${cardBox("UPI", inr(n(c.expectedUpi)), "#2563eb")}
    ${cardBox("Card", inr(n(c.expectedCard)), "#7c3aed")}
    ${cardBox("Refunds", inr(totalRefunds), "#991b1b")}
    ${cardBox("Expenses", inr(totalExpenses), "#991b1b")}
    ${cardBox("Net Collection", inr(netCollection), "#92400e")}
    ${cardBox("Physical Cash", inr(actualCash), "#059669")}
  </div>

  <!-- Reconciliation Summary + Cash Reconciliation -->
  <div class="two-col">
    <div class="col">
      <div class="section-title">Reconciliation Summary</div>
      <table class="col-table">
        <tbody>
          <tr><td>Total Billed</td><td>${esc(inr(totalBilled))}</td></tr>
          <tr><td>Total Collected</td><td>${esc(inr(n(c.totalActual)))}</td></tr>
          <tr><td>Total Refunds</td><td>${esc(inr(totalRefunds))}</td></tr>
          <tr><td>Total Expenses</td><td>${esc(inr(totalExpenses))}</td></tr>
          <tr><td>Total Outstanding</td><td>${esc(inr(totalDue))}</td></tr>
          <tr class="grand-row"><td>Net Collection</td><td>${esc(inr(netCollection))}</td></tr>
          <tr><td>Variance</td><td>${varianceLabel}</td></tr>
        </tbody>
      </table>
    </div>
    <div class="col">
      <div class="section-title">Cash Reconciliation</div>
      <table class="col-table">
        <tbody>
          <tr><td>Net Collection</td><td>${esc(inr(netCollection))}</td></tr>
          <tr><td>Expected Cash</td><td>${esc(inr(expectedCash))}</td></tr>
          <tr><td>Actual Cash</td><td>${esc(inr(actualCash))}</td></tr>
          <tr><td>Cash Variance</td><td style="color:${actualCash - expectedCash === 0 ? "#166534" : "#991b1b"}">${esc(inr(actualCash - expectedCash))}</td></tr>
          <tr><td>Digital Total</td><td>${esc(inr(digitalTotal))}</td></tr>
          <tr><td>Actual Digital</td><td>${esc(inr(actualDigital))}</td></tr>
          <tr class="grand-row"><td>Total Collection</td><td>${esc(inr(n(c.totalActual)))}</td></tr>
        </tbody>
      </table>
    </div>
  </div>

  <!-- User Wise Collection -->
  <div class="section-title">User Wise Collection</div>
  <table class="table">
    <thead><tr><th>Staff</th><th style="text-align:right">Cash</th><th style="text-align:right">Digital</th><th style="text-align:right">Total</th></tr></thead>
    <tbody>
      ${staffRows || `<tr><td colspan="4" style="text-align:center;color:#888;padding:8px">No staff breakdown</td></tr>`}
      <tr class="grand-row"><td>Total</td><td style="text-align:right">${esc(inr(expectedCash))}</td><td style="text-align:right">${esc(inr(digitalTotal))}</td><td style="text-align:right">${esc(inr(n(c.totalActual)))}</td></tr>
    </tbody>
  </table>

  <!-- Refund Details -->
  <div class="section-title">Refund Details</div>
  <table class="table">
    <thead><tr><th>Bill #</th><th>Patient</th><th style="text-align:right">Bill Total</th><th style="text-align:right">Refund</th></tr></thead>
    <tbody>
      ${refundRows || `<tr><td colspan="4" style="text-align:center;color:#888;padding:8px">No refunds</td></tr>`}
      ${refundRows ? `<tr class="grand-row"><td colspan="3">Total Refunds</td><td style="text-align:right">${esc(inr(totalRefunds))}</td></tr>` : ""}
    </tbody>
  </table>

  <!-- Expense Details -->
  <div class="section-title">Expense Details</div>
  <table class="table">
    <thead><tr><th>Category</th><th>Description</th><th style="text-align:right">Amount</th></tr></thead>
    <tbody>
      ${expenseRows || `<tr><td colspan="3" style="text-align:center;color:#888;padding:8px">No expenses</td></tr>`}
      ${expenseRows ? `<tr class="grand-row"><td colspan="2">Total Expenses</td><td style="text-align:right">${esc(inr(totalExpenses))}</td></tr>` : ""}
    </tbody>
  </table>

  <!-- Outstanding / Dues -->
  <div class="section-title">Outstanding / Dues Details</div>
  <table class="table">
    <tbody>
      <tr><td>Total Outstanding</td><td style="text-align:right;font-weight:700">${esc(inr(totalDue))}</td></tr>
      <tr><td>Total Bills</td><td style="text-align:right;font-weight:700">${c.billsCount}</td></tr>
      <tr><td>Total Payments</td><td style="text-align:right;font-weight:700">${c.paymentsCount}</td></tr>
    </tbody>
  </table>

  <!-- Test Wise Collection Summary -->
  <div class="section-title">Test Wise Collection Summary</div>
  <table class="table">
    <thead><tr><th>Test</th><th>Category</th><th style="text-align:right">Count</th><th style="text-align:right">Total</th></tr></thead>
    <tbody>
      ${testRows || `<tr><td colspan="4" style="text-align:center;color:#888;padding:8px">No tests recorded</td></tr>`}
      ${testRows ? `<tr class="grand-row"><td colspan="3">Grand Total</td><td style="text-align:right">${esc(inr((c.testSummary ?? []).reduce((s, t) => s + n(t.total), 0)))}</td></tr>` : ""}
    </tbody>
  </table>

  ${c.varianceNote ? `<div class="note"><strong>Variance Note:</strong> ${esc(c.varianceNote)}</div>` : ""}
  <div class="footer">Printed ${esc(new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }))} IST &middot; Closure #${c.id}</div>
</body></html>`;
}
