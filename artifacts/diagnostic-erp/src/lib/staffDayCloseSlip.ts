/**
 * Staff / My Day Close print slip — compact A5 reconciliation receipt
 * (matches handwritten clinic slip: bold type, two-column summary + denominations).
 */

import {
  DRAWER_STATUS_NOT_VERIFIED,
  FIRST_CLOSE_WINDOW_TEXT,
  drawerStatusLabel,
} from "./dayCloseVocabulary";

/**
 * Mirrors `BILL_AUDIT_OPERATIONAL_CHANGE_TYPES`' neighbour in
 * api-server/src/lib/staffActivityAttribution.ts. The two packages cannot share
 * a module, so `staffDayCloseEmail.test.ts` pins these labels and order against
 * the server's copy — the printed paper and the emailed one must never disagree.
 */
export type StaffBillActivityCounts = {
  billsEditedModified: number;
  amountTestEdits: number;
  referralEdits: number;
  cancellations: number;
  refunds: number;
  bookReroutes: number;
  deletions: number;
  otherChanges: number;
  reprints: number;
};

type StaffActivityLine = {
  key: keyof StaffBillActivityCounts | "voucherEditsCount";
  label: string;
  sub: boolean;
  always?: boolean;
  suffix?: string;
};

const STAFF_ACTIVITY_LINES: readonly StaffActivityLine[] = [
  {
    key: "billsEditedModified",
    label: "BILLS EDITED/MODIFIED",
    sub: false,
    // The one line that prints even on a quiet day: its presence proves the
    // count ran, so a zero is a claim rather than an omission.
    always: true,
    // The category lines below are per action, so a bill cancelled AND refunded
    // appears in two of them but once here. Say so on the paper.
    suffix: " (distinct bills)",
  },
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

/**
 * The footer block, built once so the slip and the email print the same words.
 * A re-print is deliberately NOT inside the edited/modified number: nothing on
 * the bill changed. It gets its own line because the clerk still used a sheet.
 */
export function buildStaffActivityLines(
  activity: Pick<StaffPrintActivity, "activityCounts" | "voucherEditsCount">,
): StaffActivityPrintLine[] {
  const lines: StaffActivityPrintLine[] = [];
  for (const line of STAFF_ACTIVITY_LINES) {
    const value = line.key === "voucherEditsCount"
      ? activity.voucherEditsCount
      : activity.activityCounts[line.key];
    if (!line.always && !(value > 0)) continue;
    lines.push({ label: line.label, value, sub: line.sub, suffix: line.suffix });
  }
  return lines;
}

export type StaffSlipClinic = {
  name?: string;
  logoDataUrl?: string | null;
  dayCloseAutoPrint?: boolean;
};

export type StaffPrintActivity = {
  dueReceived?: number;
  cancelledBillsAmount?: number;
  refundsAmount?: number;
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
  activityCounts: StaffBillActivityCounts;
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

export type StaffSlipClosure = {
  id: number;
  userName?: string;
  closureDate: string;
  closedAt: string;
  coveredFromTs: string | null;
  coveredToTs?: string | null;
  expectedCash: string | number;
  expectedUpi: string | number;
  expectedCard: string | number;
  expectedCheque: string | number;
  expectedOther: string | number;
  totalExpected: string | number;
  totalBilled: string | number;
  totalDue: string | number;
  billsCount: number;
  paymentsCount: number;
  actualCash: string | number;
  actualUpi: string | number;
  actualCard: string | number;
  actualCheque: string | number;
  actualOther: string | number;
  totalActual: string | number;
  variance: string | number;
  varianceNote?: string | null;
  notes?: string | null;
  drawerStatus?: string;
  /** Optional — when supplied, shown on slip; hidden when zero. */
  totalRefunds?: string | number;
  /** Optional — dues collected against older bills in this window; hidden when zero. */
  dueReceived?: string | number;
  denominations?: null | {
    d500: number; d200: number; d100: number;
    d50: number; d20: number; d10: number; coins: number;
  };
  denominationTotal?: string | number | null;
  printActivity?: StaffPrintActivity | null;
};

const DENOM_ROWS = [
  { key: "d500" as const, label: "500", value: 500 },
  { key: "d200" as const, label: "200", value: 200 },
  { key: "d100" as const, label: "100", value: 100 },
  { key: "d50" as const, label: "50", value: 50 },
  { key: "d20" as const, label: "20", value: 20 },
  { key: "d10" as const, label: "10", value: 10 },
  { key: "coins" as const, label: "Coins", value: 1 },
];

function n(v: unknown): number {
  return Number(v ?? 0) || 0;
}

function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function inr(v: number): string {
  return new Intl.NumberFormat("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(v);
}

function fmtIstDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Kolkata",
  });
}

function fmtIstTime(iso: string | null | undefined): string {
  if (!iso) return "";
  return new Date(iso).toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
    timeZone: "Asia/Kolkata",
  });
}

function emptyActivity(): StaffPrintActivity {
  return {
    dueReceived: 0,
    cancelledBillsAmount: 0,
    refundsAmount: 0,
    discountsGiven: 0,
    discountBills: [],
    activityCounts: {
      billsEditedModified: 0,
      amountTestEdits: 0,
      referralEdits: 0,
      cancellations: 0,
      refunds: 0,
      bookReroutes: 0,
      deletions: 0,
      otherChanges: 0,
      reprints: 0,
    },
    voucherEditsCount: 0,
    expenseDetails: [],
    totalExpenses: 0,
    cashExpenses: 0,
    digitalExpenses: 0,
  };
}

function summaryLine(label: string, amount: number, opts?: { strong?: boolean; subtotal?: boolean; emphasize?: boolean }): string {
  const cls = opts?.strong
    ? "line strong"
    : opts?.subtotal
      ? "line subtotal"
      : opts?.emphasize
        ? "line emphasize"
        : "line";
  return `<div class="${cls}"><span class="lbl">${esc(label)}</span><span class="val">${esc(inr(amount))}</span></div>`;
}

function methodLine(label: string, amount: number, always = false): string {
  if (!always && amount === 0) return "";
  return `<div class="line method"><span class="lbl">${esc(label)}</span><span class="val">${esc(inr(amount))}</span></div>`;
}

export function buildStaffDayCloseSlipHtml(
  c: StaffSlipClosure,
  clinic: StaffSlipClinic,
  staffLabel?: string,
): string {
  const activity = c.printActivity ?? emptyActivity();
  const who = staffLabel || c.userName || "Staff";
  const clinicName = (clinic?.name || "CARE DIAGNOSTICS").toUpperCase();
  const logoHtml = clinic?.logoDataUrl
    ? `<img class="logo" src="${esc(clinic.logoDataUrl)}" alt="" />`
    : "";

  const totalBilled = n(c.totalBilled);
  const outstanding = n(c.totalDue);
  const discounts = n(activity.discountsGiven);
  const refunds = n(activity.refundsAmount ?? c.totalRefunds);
  const duesCollected = n(activity.dueReceived ?? c.dueReceived);
  const cancelledBills = n(activity.cancelledBillsAmount);
  const expense = n(activity.totalExpenses);
  const subtotal = totalBilled + duesCollected;
  const expected = subtotal - cancelledBills - refunds - outstanding - expense;
  const variance = n(c.variance);

  const closedAt = c.coveredToTs ?? c.closedAt;
  const headerWhen = `${fmtIstDate(closedAt)} ${fmtIstTime(closedAt)}`.trim();
  // A window is one span, printed as one span. The old slip printed the start
  // DATE and the end TIME — and the end time is the same instant as the header —
  // so a carry-forward window that began on the 6th and closed on the 7th read on
  // paper as a reconciliation "of the 7th and the 6th". That is exactly what the
  // cashier reported from the live clinic on 2026-10-13.
  const windowLine = c.coveredFromTs
    ? `${fmtIstDate(c.coveredFromTs)} ${fmtIstTime(c.coveredFromTs)} → ${fmtIstDate(closedAt)} ${fmtIstTime(closedAt)}`
    : `${FIRST_CLOSE_WINDOW_TEXT} → ${fmtIstDate(closedAt)} ${fmtIstTime(closedAt)}`;

  const denoms = c.denominations;
  const denomLines = denoms
    ? DENOM_ROWS.filter(({ key }) => n(denoms[key]) > 0)
        .map(({ key, label, value }) => {
          const count = n(denoms[key]);
          const lineTotal = key === "coins" ? count : count * value;
          if (key === "coins") {
            return `<div class="denom">${esc(label)} = ${esc(inr(lineTotal))}</div>`;
          }
          return `<div class="denom">${esc(label)} × ${count} = ${esc(inr(lineTotal))}</div>`;
        })
        .join("")
    : "";

  const denomTotal = n(c.denominationTotal);
  const denomBlock = denomLines
    ? `${denomLines}<div class="denom total">${esc(inr(denomTotal))}</div>`
    : `<div class="denom muted">—</div>`;

  // All headings sit in one two-column block: this paper shares a 210 mm sheet
  // with the money rows, and nine headings must not cost nine lines. Measured by
  // scripts/preview-staff-reconciliation.mjs.
  const activityLinesHtml = `<div class="foot-cats">${buildStaffActivityLines(activity)
    .map((l) => {
      const text = `${esc(l.label)} → ${l.value}${l.suffix ? esc(l.suffix) : ""}`;
      return l.sub ? `<div class="ind">${text}</div>` : `<div>${text}</div>`;
    })
    .join("")}</div>`;
  const expenseLines = activity.expenseDetails
    .map((e, i) => {
      const label = [e.category, e.description].filter(Boolean).join(" — ") || "Expense";
      return `<div class="expense"><span class="exp-no">${i + 1}.</span> ${esc(label)} <span class="exp-amt">Rs. ${esc(inr(e.amount))}</span></div>`;
    })
    .join("");

  const methodBlock = [
    methodLine("UPI", n(c.expectedUpi), true),
    methodLine("CASH", n(c.expectedCash), true),
    methodLine("CARD", n(c.expectedCard)),
    methodLine("CHEQUE", n(c.expectedCheque)),
    methodLine("OTHER", n(c.expectedOther)),
  ].join("");

  const varianceHtml = c.drawerStatus === DRAWER_STATUS_NOT_VERIFIED
    // The paper the cashier signs must not say "Balanced" when nobody counted:
    // variance zero here only means the form was submitted as the system filled
    // it, which is the exact condition the clinic mistook for a verified drawer.
    ? `<div class="note warn">Not Physically Verified — the cash was not counted</div>`
    : variance === 0
      ? `<div class="note ok">Balanced — no variance</div>`
      : `<div class="note warn">Variance ${variance < 0 ? "short" : "surplus"}: ${esc(inr(Math.abs(variance)))}</div>`;

  return `<!doctype html><html><head><meta charset="utf-8"><title>Staff Reconciliation ${esc(c.closureDate)}</title>
<style>
  @page { size: 148mm 210mm; margin: 12mm 6mm 6mm; }
  * { box-sizing: border-box; }
  body {
    font-family: Arial, Helvetica, sans-serif;
    color: #000;
    margin: 0;
    padding: 0;
    font-size: 15px;
    font-weight: 600;
    line-height: 1.35;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  /* The clinic's printer clips anything sitting in the top band, so the header is
     held clear by content padding as well as by the @page margin. */
  .slip { width: 100%; max-width: 136mm; margin: 0 auto; padding-top: 3mm; }
  .top {
    display: flex;
    align-items: center;
    gap: 8px;
    border-bottom: 3px solid #000;
    padding-bottom: 6px;
    margin-bottom: 6px;
  }
  /* The letterhead is a wide wordmark (the clinic's file is 1540x430). A forced
     square shrinks it inside itself: measured on produced paper, 90x90 printed
     the mark at 23.8 x 6.6 mm — a smudge under the rule. Maxima keep the aspect,
     and 90px height is what the header row already reserves, so this costs no
     sheet. Width stops at 180px: at 210 the "Reconciles …" line wraps and the
     row grows 112.2 -> 127 px. Bills print the same file up to 74 x 21 mm. */
  .logo { max-width: 180px; max-height: 90px; object-fit: contain; flex-shrink: 0; }
  .brand { flex: 1; text-align: center; }
  .brand h1 { margin: 0; font-size: 22px; font-weight: 900; letter-spacing: 0.04em; }
  .brand .sub { font-size: 13px; font-weight: 700; margin-top: 2px; }
  .brand .who { font-size: 14px; font-weight: 800; margin-top: 4px; text-transform: uppercase; }
  .brand .when { font-size: 12px; font-weight: 700; color: #222; }
  .brand .window { font-size: 11px; font-weight: 700; color: #444; }
  .cols {
    display: flex;
    gap: 10px;
    border-bottom: 3px solid #000;
    padding-bottom: 8px;
    margin-bottom: 8px;
  }
  .col { flex: 1; min-width: 0; }
  .col-h {
    font-size: 13px;
    font-weight: 900;
    text-transform: uppercase;
    border-bottom: 2px solid #000;
    padding-bottom: 3px;
    margin-bottom: 5px;
  }
  .line {
    display: flex;
    justify-content: space-between;
    gap: 6px;
    padding: 2px 0;
    font-size: 14px;
    font-weight: 700;
    border-bottom: 1px solid #ccc;
  }
  .line.subtotal {
    border-top: 1px solid #000;
    border-bottom: 1px solid #000;
    margin-top: 2px;
    padding-top: 3px;
    font-weight: 800;
  }
  .line.strong {
    border-top: 3px double #000;
    border-bottom: 3px double #000;
    margin-top: 4px;
    padding-top: 4px;
    font-size: 15px;
    font-weight: 900;
  }
  .line.emphasize {
    background: #fff7ed;
    border-bottom: 2px solid #000;
    font-weight: 900;
    padding: 3px 2px;
  }
  .line.method { font-size: 14px; font-weight: 800; }
  .lbl { flex: 1; }
  .val { white-space: nowrap; font-variant-numeric: tabular-nums; text-align: right; }
  .denom {
    font-size: 14px;
    font-weight: 800;
    padding: 2px 0;
    font-variant-numeric: tabular-nums;
    border-bottom: 1px dashed #999;
  }
  .denom.total {
    border-top: 2px solid #000;
    border-bottom: none;
    margin-top: 4px;
    padding-top: 4px;
    font-size: 16px;
    font-weight: 900;
    text-align: right;
  }
  .denom.muted { color: #666; font-weight: 700; }
  .section {
    margin-top: 8px;
    padding-top: 4px;
    border-top: 2px solid #000;
  }
  .section-h {
    font-size: 14px;
    font-weight: 900;
    text-transform: uppercase;
    margin-bottom: 4px;
  }
  .expense {
    font-size: 14px;
    font-weight: 700;
    padding: 2px 0 2px 8px;
  }
  .exp-no { font-weight: 900; }
  .exp-amt { float: right; font-weight: 900; font-variant-numeric: tabular-nums; }
  .exp-total {
    border-top: 2px solid #000;
    margin-top: 4px;
    padding-top: 4px;
    font-size: 15px;
    font-weight: 900;
    text-align: right;
  }
  .note {
    margin-top: 8px;
    padding: 5px 6px;
    border: 2px solid #000;
    font-size: 13px;
    font-weight: 800;
  }
  .note.ok { background: #f0fdf4; }
  .note.warn { background: #fef2f2; }
  .footer {
    margin-top: 10px;
    padding-top: 6px;
    border-top: 2px solid #000;
    font-size: 12px;
    font-weight: 800;
    text-align: left;
    /* The whole hisab block moves to the next sheet together. Without this a
       tall slip tears the category list in half, and the clerk signs a page
       that shows only part of what he did. */
    break-inside: avoid;
  }
  .foot-cats {
    font-size: 11px;
    font-weight: 700;
    line-height: 1.15;
    column-count: 2;
    column-gap: 8px;
  }
  .foot-cats > div { break-inside: avoid; }
  .foot-cats .ind { padding-left: 8px; }
  .footer .meta {
    font-size: 11px;
    font-weight: 700;
    text-align: center;
    margin-top: 8px;
    color: #333;
  }
</style></head><body>
<div class="slip">
  <div class="top">
    ${logoHtml}
    <div class="brand">
      <h1>${esc(clinicName)}</h1>
      <div class="sub">Staff Reconciliation</div>
      <div class="who">${esc(who)}</div>
      <div class="when">${esc(headerWhen)}</div>
      <div class="window">Reconciles ${esc(windowLine)}</div>
    </div>
  </div>

  <div class="cols">
    <div class="col">
      <div class="col-h">Summary</div>
      ${summaryLine("Total Bill Gen", totalBilled)}
      ${summaryLine("Dues Collected", duesCollected, { emphasize: duesCollected > 0 })}
      ${summaryLine("Subtotal", subtotal, { subtotal: true })}
      ${summaryLine("Cancelled bills", cancelledBills)}
      ${summaryLine("Refunds", refunds)}
      ${summaryLine("Outstanding", outstanding)}
      ${summaryLine("Expense", expense)}
      ${summaryLine("Expected", expected, { strong: true })}
      ${methodBlock}
    </div>
    <div class="col">
      <div class="col-h">Cash Count</div>
      ${denomBlock}
    </div>
  </div>

  ${activity.expenseDetails.length > 0 ? `
  <div class="section">
    <div class="section-h">Expense details</div>
    ${expenseLines}
  </div>` : ""}

  ${varianceHtml}
  ${c.varianceNote ? `<div class="note">${esc(c.varianceNote)}</div>` : ""}
  ${c.notes ? `<div class="note">${esc(c.notes)}</div>` : ""}

  <div class="footer">
    ${activityLinesHtml}
    <div>DISCOUNTS GIVEN → Rs. ${esc(inr(discounts))}</div>
    <div class="meta">
      Closure #${c.id}${c.drawerStatus ? ` · ${esc(drawerStatusLabel(c.drawerStatus))}` : ""}
      · Printed ${esc(new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }))} IST
    </div>
  </div>
</div>
</body></html>`;
}

/**
 * Branding carries the letterhead logo *and* the auto-print switch, so it has to
 * be resolved before a slip is built — printing whatever was in hand at click
 * time sent reconciliation slips to staff with no logo. A slow or failed
 * branding request must still not block closing the day, so this gives up after
 * `timeoutMs` and prints without the logo.
 */
export async function resolveStaffSlipClinic(
  load: () => Promise<StaffSlipClinic>,
  timeoutMs = 3000,
): Promise<StaffSlipClinic> {
  const timeout = new Promise<StaffSlipClinic>((resolve) => {
    setTimeout(() => resolve({}), timeoutMs);
  });
  try {
    return await Promise.race([load(), timeout]);
  } catch {
    return {};
  }
}

export function openStaffDayClosePrint(
  c: StaffSlipClosure,
  clinic: StaffSlipClinic,
  staffLabel?: string,
): Window | null {
  const html = buildStaffDayCloseSlipHtml(c, clinic, staffLabel);
  const w = window.open("", "_blank", "width=520,height=760");
  if (!w) {
    alert("Pop-up blocked. Allow pop-ups to print the day-close slip.");
    return null;
  }
  w.document.open();
  w.document.write(html);
  w.document.close();
  return w;
}

export function autoPrintStaffDayClose(
  c: StaffSlipClosure,
  clinic: StaffSlipClinic,
  staffLabel?: string,
): void {
  const w = openStaffDayClosePrint(c, clinic, staffLabel);
  if (!w) return;
  const runPrint = () => {
    try {
      w.focus();
      w.print();
    } catch {
      /* print UI may already be open */
    }
    setTimeout(() => {
      try {
        w.close();
      } catch {
        /* ignore */
      }
    }, 800);
  };
  if (w.document.readyState === "complete") {
    runPrint();
  } else {
    w.onload = runPrint;
  }
}
