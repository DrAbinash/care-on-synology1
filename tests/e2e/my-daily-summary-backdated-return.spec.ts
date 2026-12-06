/**
 * my-daily-summary-backdated-return.spec.ts — LIVE BROWSER PROOF that the labelled
 * difference renders, and that no rupee moved on the way.
 *
 * Read-only: nothing in the repo or on the clinic systems changes. Driven on the
 * repo's synthetic rig at 127.0.0.1:5273 with every /api call mocked, so no backend
 * and no database is involved.
 *
 * Two payloads, because the request suite proves the server splits this story over
 * two screens (my-daily-summary.backdatedReturn.request.test.ts):
 *
 *   payload()       — One's closed day. ₹10,000 handed over, ₹17,000 collectible
 *                     left after two ₹1,500 test-cancels made two days later by
 *                     Receptionist Two, one in cash and one over UPI. Expected
 *                     ₹7,000 against ₹10,000 actual, so the figure is −₹3,000 and
 *                     that figure must NOT change. One's day carries no refund rows.
 *   payerPayload()  — Two's own day: ₹10,000 collected, ₹1,500 of One's earlier
 *                     money handed back, so ₹8,500 in the drawer against ₹10,000
 *                     expected. Here the badge is on the refund row itself.
 *
 * T1 the creator's closed day labels the figure, splits it, and keeps the rupees
 * T2 the same day with an unrecognised method stays red and asks for a check
 * T3 the payer's day badges the back-dated row with whose money went back
 * T4 a day with no later returns keeps today's sentence word for word
 * T5 readability: the added lines wrap inside the panel at 1366 and 1024
 * T6 a same-day refund on the payer's day carries no badge — the control
 *
 * Screenshots land in tmp/my-daily-summary-backdated-return.
 */
import { test, expect, type Page, type Route } from "@playwright/test";
import { mkdirSync } from "node:fs";

const BASE = process.env.E2E_BASE_URL || "http://127.0.0.1:5273";
if (!/127\.0\.0\.1:52(7[3-9]|8\d|9\d)/.test(BASE)) {
  throw new Error("Set E2E_BASE_URL to a dedicated isolated Vite on 127.0.0.1:5273+ — this rig never launches the backend webServer.");
}
const SHOTS = "tmp/my-daily-summary-backdated-return";
mkdirSync(SHOTS, { recursive: true });

test.setTimeout(180_000);
test.describe.configure({ mode: "serial" });

const ONE = "Receptionist One";
const TWO = "Receptionist Two";
const DAY = "2026-12-02";
const LATER = "2026-12-04";

/** The server's shape for One's closed day, minus the labels this change adds. */
function payload(overrides: Record<string, unknown> = {}) {
  const returns = (overrides.laterReturns as unknown[]) ?? [
    {
      paymentId: 9101, billId: 7101, billNumber: "BILL-CASH-SYN", amount: -1500, absAmount: 1500,
      method: "Cash", settlement: "cash", refundKind: "test-cancel",
      reason: "synthetic · test cancelled later, family could not attend",
      recordedBy: TWO, billCreator: ONE,
      createdAt: `${LATER}T04:00:00.000Z`, billCreatedAt: `${DAY}T06:30:00.000Z`,
      returnDay: LATER, billDay: DAY,
    },
    {
      paymentId: 9102, billId: 7102, billNumber: "BILL-UPI-SYN", amount: -1500, absAmount: 1500,
      method: "UPI", settlement: "digital", refundKind: "test-cancel",
      reason: "synthetic · test cancelled later, rescheduled",
      recordedBy: TWO, billCreator: ONE,
      createdAt: `${LATER}T06:15:00.000Z`, billCreatedAt: `${DAY}T06:45:00.000Z`,
      returnDay: LATER, billDay: DAY,
    },
  ];
  return {
    staffName: ONE,
    isFiltered: false,
    from: DAY,
    to: DAY,
    staffNames: [ONE, TWO],
    summary: {
      grossBilling: 17000, grossBilledIncludingCancelled: 17000,
      cancelledOnMyBills: 0, netCollectedOnMyBills: 17000,
      outstanding: 0, refundAmount: 0, refundsAndCancellations: 0,
      refundsWithoutCancellationAmount: 0, refundsWithoutCancellationCount: 0,
      refundsOnBillsCancelledByMe: 0, refundsOnCancelledBillsCreatedInPeriod: 0,
      collectible: 17000, cancelledAmount: 0,
      cashExpenses: 0, digitalExpenses: 0, totalExpenses: 0,
      totalReceived: 20000, digitalCollection: 10000,
      cashIn: 10000, digitalIn: 10000, cashRefunded: 0, digitalRefunded: 0,
      netClinicCash: 10000, netDigital: 10000, cashCollection: 10000,
      physicalCashInHand: 10000,
      discountsGiven: 0, duesCollectedTotal: 0, duesBillsCount: 0,
      cancellationCount: 0, cancelledByOthersCount: 0, cancelledBySelfCount: 0,
      billCount: 2, closingCashBalance: 10000,
      suspensePaymentCount: 0, suspensePaymentAmount: 0,
      suspenseRefundCount: 0, suspenseRefundAmount: 0,
      laterReturnCount: returns.length,
      laterReturnTotal: 3000, laterReturnCash: 1500,
      laterReturnDigital: 1500, laterReturnUnknown: 0,
      ...(overrides.summary as object),
    },
    byMethod: { cash: 10000, upi: 10000 },
    bills: [], payments: [], suspensePayments: [], billEdits: [], referralEdits: [],
    reprintEdits: [], duesBills: [], discountBills: [], outstandingBills: [], voucherEdits: [],
    cancelledByMe: [], cashExpenseItems: [], digitalExpenseItems: [],
    byStaff: [], byDoctor: [],
    laterReturns: returns,
    // The request suite proves One's day carries no refund rows: the money left a
    // different drawer. Feeding this screen rows it never receives would let the
    // badge test pass on a fixture the server cannot produce.
    refunds: (overrides.refunds as unknown[]) ?? [],
    ...(overrides.top as object),
  };
}

/**
 * Two's day: ₹10,000 collected in cash and ₹1,500 of it handed back on an old bill,
 * so the drawer holds ₹8,500 against ₹10,000 expected. The difference is the owner's
 * −350 case — it stays on the payer's screen, and the row badge names where the
 * money came from.
 */
function payerPayload(refundRows: unknown[]) {
  const cashBack = refundRows.reduce(
    (t: number, r) => t + (String((r as { method?: string }).method).toLowerCase() === "cash"
      ? Math.abs(Number((r as { amount?: number }).amount)) : 0),
    0,
  );
  return {
    staffName: TWO,
    isFiltered: false,
    from: LATER,
    to: LATER,
    staffNames: [ONE, TWO],
    summary: {
      grossBilling: 10000, grossBilledIncludingCancelled: 10000,
      cancelledOnMyBills: 0, netCollectedOnMyBills: 10000,
      outstanding: 0, refundAmount: cashBack, refundsAndCancellations: cashBack,
      refundsWithoutCancellationAmount: cashBack, refundsWithoutCancellationCount: refundRows.length,
      refundsOnBillsCancelledByMe: 0, refundsOnCancelledBillsCreatedInPeriod: 0,
      collectible: 10000, cancelledAmount: 0,
      cashExpenses: 0, digitalExpenses: 0, totalExpenses: 0,
      totalReceived: 10000, digitalCollection: 0,
      cashIn: 10000, digitalIn: 0, cashRefunded: cashBack, digitalRefunded: 0,
      netClinicCash: 10000 - cashBack, netDigital: 0, cashCollection: 10000,
      physicalCashInHand: 10000 - cashBack,
      discountsGiven: 0, duesCollectedTotal: 0, duesBillsCount: 0,
      cancellationCount: 0, cancelledByOthersCount: 0, cancelledBySelfCount: 0,
      billCount: 1, closingCashBalance: 10000 - cashBack,
      suspensePaymentCount: 0, suspensePaymentAmount: 0,
      suspenseRefundCount: 0, suspenseRefundAmount: 0,
      laterReturnCount: 0, laterReturnTotal: 0, laterReturnCash: 0,
      laterReturnDigital: 0, laterReturnUnknown: 0,
    },
    byMethod: { cash: 10000 },
    bills: [], payments: [], suspensePayments: [], billEdits: [], referralEdits: [],
    reprintEdits: [], duesBills: [], discountBills: [], outstandingBills: [], voucherEdits: [],
    cancelledByMe: [], cashExpenseItems: [], digitalExpenseItems: [],
    byStaff: [], byDoctor: [],
    laterReturns: [],
    refunds: refundRows,
  };
}

/** A ₹1,500 cash return Two made today against a bill One collected on 2 Dec. */
function backdatedRow() {
  return {
    id: 9101, billId: 7101, billNumber: "BILL-CASH-SYN", amount: -1500, method: "Cash",
    recordedBy: TWO, patientName: "Synthetic Patient", referringDoctor: null,
    billStatus: "paid", refundKind: "test-cancel", reason: "synthetic · cancelled later",
    collectedBy: ONE, collectedAmount: 10000, collectedDay: DAY, collectedExtraDays: 0,
    otherCollectors: 0, backdatedReturn: true,
    createdAt: `${LATER}T04:00:00.000Z`, billCreatedAt: `${DAY}T06:30:00.000Z`,
  };
}

/** The control: the same staff, the same money, but collected on this very day. */
function sameDayRow() {
  return {
    id: 9104, billId: 7104, billNumber: "BILL-TODAY-SYN", amount: -500, method: "Cash",
    recordedBy: TWO, patientName: "Synthetic Patient", referringDoctor: null,
    billStatus: "paid", refundKind: "refund", reason: "synthetic · same day",
    collectedBy: TWO, collectedAmount: 10000, collectedDay: LATER, collectedExtraDays: 0,
    otherCollectors: 0, backdatedReturn: false,
    createdAt: `${LATER}T09:00:00.000Z`, billCreatedAt: `${LATER}T08:00:00.000Z`,
  };
}

async function rig(page: Page, body: unknown, who: string = ONE) {
  await page.context().addInitScript((s) => {
    window.localStorage.setItem("erp_session", JSON.stringify(s));
  }, {
    token: "synthetic-token",
    user: {
      id: 900001, name: who, email: `${who.split(" ").pop()}@synthetic.invalid`,
      username: who.toLowerCase().replace(/\s+/g, "-"),
      role: "receptionist", permissions: ["/dashboard", "/my-daily-summary", "/billing", "/orders"],
      maxDiscount: null,
    },
  });
  const answer = (route: Route, obj: unknown) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(obj) });
  // Catch-all first: a specific route registered later wins over it.
  await page.context().route("**/api/**", (r) => answer(r, {}));
  await page.context().route("**/api/dashboard/my-daily-summary**", (r) => answer(r, body));
  await page.context().route("**/api/clinic-settings**", (r) => answer(r, { name: "Synthetic Diagnostics" }));
  // The page mounts a day-close strip alongside the reconciliation panel. Unmocked,
  // its undefined totals throw and the whole route renders nothing.
  await page.context().route("**/api/day-close/my-preview**", (r) => answer(r, {
    totalBilled: 0, totalCollected: 0, totalDue: 0,
    expected: { total: 0, cash: 0, digital: 0 }, sameDayAfterPriorClose: null, bills: [],
  }));
  await page.context().route("**/api/day-close/my-drawer-status**", (r) => answer(r, {
    status: "open", drawerStatus: "open", expectedCash: 0, countedCash: null, cashVariance: 0,
    expectedDigital: 0, countedDigital: null, digitalVariance: 0, collections: [], closedAt: null,
  }));
  await page.context().route("**/api/day-close/my-drawer-closes**", (r) => answer(r, { closes: [], count: 0 }));
  await page.context().route("**/api/day-close/my-post-closure-activity**", (r) => answer(r, { items: [], hasActivity: false }));
}

const text = (page: Page, sel: string) => page.locator(sel).first().innerText();

/** Load the day and fail loudly if the panel never rendered. */
async function visit(page: Page, body: unknown, who: string = ONE) {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await rig(page, body, who);
  await page.goto(`${BASE}/my-daily-summary`, { waitUntil: "networkidle" });
  await expect(page.getByTestId("cash-mismatch-badge")).toBeVisible();
  expect(errors, "the page threw while rendering").toEqual([]);
}

/** The activity log opens on Bill Edits, so the refund table needs its tab. */
async function openRefundsTab(page: Page) {
  const tab = page.getByRole("button", { name: /Refunds/ });
  await expect(tab).toHaveCount(1);
  await tab.click();
  await expect(page.getByTestId("activity-refunds-table")).toBeVisible();
}

test("T1 the closed day labels the amber figure and keeps its rupees", async ({ page }) => {
  await visit(page, payload());

  await expect(page.getByTestId("cash-mismatch-alert")).toBeVisible();

  // The figure is exactly what the unlabelled panel showed: Short ₹3000.
  const badge = page.getByTestId("cash-mismatch-badge");
  await expect(badge).toContainText("Short ₹3000");
  await expect(badge).toContainText("2 returns on later days");
  await expect(badge).toHaveAttribute("title", /₹3,000 was handed back on 4 Dec/);

  const alert = await text(page, '[data-testid="cash-mismatch-alert"]');
  expect(alert).toContain("Expected Cash ≠ Actual Cash");
  expect(alert).toContain("₹3,000 was handed back on 4 Dec against bills raised on 2 Dec — by Receptionist Two");
  expect(alert).toContain("₹1,500 in cash, which left Receptionist Two's drawer");
  expect(alert).toContain("₹1,500 back over UPI / card / bank, which never reached a drawer");
  expect(alert).toContain("Count only the cash half at the counter");
  expect(alert).toContain("₹1,500 cash · ₹1,500 UPI / card / bank");
  expect(alert).toContain("BILL-CASH-SYN");
  expect(alert).toContain("BILL-UPI-SYN");
  expect(alert).toContain("2 days after the bill");
  // Today's generic instruction is gone only because the rows explain it.
  expect(alert).not.toContain("verify counter before close");
  // No rupee of the panel's own arithmetic was rewritten by the labels.
  expect(alert).not.toMatch(/Expected Cash.*₹0/);

  const split = page.getByTestId("cash-mismatch-split");
  await expect(split).toHaveText("₹1,500 cash · ₹1,500 UPI / card / bank");
  await expect(page.locator("text=−₹3000 vs payment records")).toBeVisible();
  await expect(page.locator("text=₹7,000").first()).toBeVisible();

  await page.screenshot({ path: `${SHOTS}/t1-closed-day.png`, fullPage: false });
});

test("T2 an unrecognised method stays red and demands a check", async ({ page }) => {
  await visit(page, payload({
    laterReturns: [
      {
        paymentId: 9103, billId: 7103, billNumber: "BILL-ODD-SYN", amount: -3000, absAmount: 3000,
        method: "Synthwallet", settlement: "unknown", refundKind: "refund",
        reason: "synthetic · method this system does not read",
        recordedBy: TWO, billCreator: ONE,
        createdAt: `${LATER}T05:00:00.000Z`, billCreatedAt: `${DAY}T06:30:00.000Z`,
        returnDay: LATER, billDay: DAY,
      },
    ],
  }));
  const alert = page.getByTestId("cash-mismatch-alert");
  await expect(alert).toContainText("under an unrecognised method, which is not counted as cash");
  await expect(alert).toContainText("Check how that one was paid before ruling the counter out");
  await expect(alert).not.toContainText("none of it is drawer cash");
  // The strip keeps the un-cleared colour: amber is only for a cleared counter.
  const classes = (await alert.getAttribute("class")) ?? "";
  expect(classes).toContain("bg-red-50");
  await page.screenshot({ path: `${SHOTS}/t2-unrecognised.png` });
});

test("T3 the payer's refund row names whose money goes back", async ({ page }) => {
  await visit(page, payerPayload([backdatedRow()]), TWO);
  // The drawer figure on THIS day is the owner's −350 case: it stays, unlabelled
  // by any return story, because the return is not on this screen's billing side.
  await expect(page.getByTestId("cash-mismatch-badge")).toContainText("₹1500");
  await expect(page.getByTestId("cash-mismatch-alert"))
    .toContainText("Expected Cash ≠ Actual Cash — verify counter before close");
  // The explanation lives on the row: the reconciliation note counts the back-dated
  // half, and the activity log badges it with the day and the collector.
  await expect(page.locator('[data-testid="recon-expand-refunds"]'))
    .toContainText("1 of them, totalling ₹1,500, collected by someone else on an earlier day");
  await openRefundsTab(page);
  const badge = page.getByTestId("activity-refunds-table-backdated");
  await expect(badge).toHaveCount(1);
  await expect(badge).toContainText("back-dated · collected by Receptionist One on 2 Dec");
  await expect(badge).toHaveAttribute("title", /Giving back ₹10,000 that was collected earlier/);
  await page.screenshot({ path: `${SHOTS}/t3-payer-row.png`, fullPage: true });
});

test("T4 no later returns keeps today's sentence word for word", async ({ page }) => {
  await visit(page, payload({
    laterReturns: [],
    summary: {
      laterReturnCount: 0, laterReturnTotal: 0, laterReturnCash: 0,
      laterReturnDigital: 0, laterReturnUnknown: 0,
    },
  }));
  const alert = page.getByTestId("cash-mismatch-alert");
  await expect(alert).toContainText("Expected Cash ≠ Actual Cash — verify counter before close");
  await expect(alert).not.toContainText("handed back");
  // Nothing is appended to the badge and no split line appears: the panel reads
  // exactly as it did before this change.
  await expect(page.getByTestId("cash-mismatch-badge")).toHaveText(/Short ₹3000\s*$/);
  await expect(page.getByTestId("cash-mismatch-split")).toHaveCount(0);
  await page.screenshot({ path: `${SHOTS}/t4-no-returns.png` });
});

test("T6 a same-day refund carries no badge — the control", async ({ page }) => {
  await visit(page, payerPayload([sameDayRow()]), TWO);
  await openRefundsTab(page);
  // Positive control: the table rendered the row, so "no badge" is an answer,
  // not an empty screen.
  await expect(page.getByTestId("activity-refunds-table")).toContainText("BILL-TODAY-SYN");
  await expect(page.getByTestId("activity-refunds-table-backdated")).toHaveCount(0);
  await expect(page.locator('[data-testid="recon-expand-refunds"]'))
    .not.toContainText("collected by someone else");
  await page.screenshot({ path: `${SHOTS}/t6-same-day.png` });
});

test("T5 the added lines wrap inside the panel, they do not widen it", async ({ page }) => {
  for (const width of [1366, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    await visit(page, payload());
    const alert = page.getByTestId("cash-mismatch-alert");
    await expect(alert).toBeVisible();
    const m = await alert.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const card = el.closest(".rounded-xl")?.getBoundingClientRect();
      return {
        innerWide: el.scrollWidth - el.clientWidth,
        boxRight: +box.right.toFixed(1),
        cardRight: card ? +card.right.toFixed(1) : null,
        viewport: window.innerWidth,
        docWide: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        lines: el.querySelectorAll("span").length,
      };
    });
    expect(m.lines, "the strip lost its extra lines").toBeGreaterThan(4);
    expect(m.innerWide, `strip scrolls sideways at ${width}`).toBeLessThanOrEqual(1);
    expect(m.docWide, `page scrolls sideways at ${width}`).toBeLessThanOrEqual(1);
    if (m.cardRight !== null) {
      expect(m.boxRight).toBeLessThanOrEqual(m.cardRight + 1);
    }
    expect(m.boxRight).toBeLessThanOrEqual(m.viewport + 1);
    await page.screenshot({ path: `${SHOTS}/t5-${width}.png` });
  }
});
