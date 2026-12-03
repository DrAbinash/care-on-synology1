import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { buildStaffDayCloseEmailHtml, type StaffDayCloseEmailPayload } from "./staffDayCloseEmail";
import { STAFF_ACTIVITY_LINES } from "./staffActivityAttribution";

const sample: StaffDayCloseEmailPayload = {
  clinicName: "Care Diagnostics",
  staffName: "Alice",
  closureDate: "2026-08-21",
  closedAt: new Date("2026-08-21T12:00:00.000Z"),
  coveredFromTs: new Date("2026-08-21T04:00:00.000Z"),
  coveredToTs: new Date("2026-08-21T12:00:00.000Z"),
  totalBilled: 226700,
  totalDue: 0,
  totalExpected: 225850,
  totalActual: 225850,
  variance: 0,
  expectedCash: 158850,
  expectedUpi: 67000,
  expectedCard: 0,
  expectedCheque: 0,
  expectedOther: 0,
  actualCash: 158850,
  actualUpi: 67000,
  actualCard: 0,
  actualCheque: 0,
  actualOther: 0,
  denominations: { d500: 100, d200: 0, d100: 0, d50: 0, d20: 0, d10: 0, coins: 0 },
  denominationTotal: 50000,
  varianceNote: "",
  notes: "Handover OK",
  drawerStatus: "balanced",
  closureId: 42,
  printActivity: {
    dueReceived: 0,
    cancelledBillsAmount: 0,
    refundsAmount: 0,
    discountsGiven: 850,
    discountBills: [],
    activityCounts: {
      billsEditedModified: 1,
      amountTestEdits: 1,
      referralEdits: 0,
      cancellations: 0,
      refunds: 0,
      bookReroutes: 0,
      deletions: 0,
      otherChanges: 0,
      reprints: 0,
    },
    voucherEditsCount: 0,
    expenseDetails: [
      { id: 5, amount: 100, category: "Newspaper", description: "", paymentMode: "cash" },
    ],
    totalExpenses: 100,
    cashExpenses: 100,
    digitalExpenses: 0,
  },
};

describe("buildStaffDayCloseEmailHtml", () => {
  test("mirrors A5 slip: formula, cash count, footer edits/discounts, balanced footer", () => {
    const html = buildStaffDayCloseEmailHtml(sample);
    expect(html).toContain("Staff Reconciliation");
    expect(html).toContain("CARE DIAGNOSTICS");
    expect(html).toContain("Total Bill Gen");
    expect(html).toContain("Dues Collected");
    expect(html).toContain("Cancelled bills");
    expect(html).toContain("Expected");
    expect(html).toContain("Outstanding");
    expect(html).toContain("500 × 100");
    expect(html).toContain("BILLS EDITED/MODIFIED → 1 (distinct bills)");
    expect(html).toContain("AMOUNT / TEST EDITS → 1");
    expect(html).toContain("DISCOUNTS GIVEN");
    expect(html).toContain("Newspaper");
    expect(html).toContain("Balanced");
    expect(html).toContain("Closure #42");
  });

  test("Suraj arithmetic: billed + dues − refunds − outstanding = expected", () => {
    const html = buildStaffDayCloseEmailHtml({
      ...sample,
      staffName: "SURAJ JHA",
      totalBilled: 247775,
      totalDue: 4700,
      expectedUpi: 99075,
      expectedCash: 173150,
      printActivity: {
        ...sample.printActivity,
        dueReceived: 29700,
        cancelledBillsAmount: 0,
        refundsAmount: 550,
        discountsGiven: 2375,
        totalExpenses: 0,
        expenseDetails: [],
      },
    });
    expect(html).toContain("2,77,475.00"); // subtotal
    expect(html).toContain("2,72,225.00"); // expected
    expect(html).toContain("29,700.00");
    expect(html).toContain("550.00");
  });

  test("shows variance when mismatch", () => {
    const html = buildStaffDayCloseEmailHtml({
      ...sample,
      variance: -500,
      totalActual: 225350,
      drawerStatus: "mismatch",
    });
    expect(html).toContain("Short");
    expect(html).toContain("500.00");
  });

  test("an un-counted drawer is not mailed out as Balanced", () => {
    // The admin's bulk close and an untouched self-close both arrive with
    // variance 0, which used to print "Balanced" in the mail as well as on paper.
    const html = buildStaffDayCloseEmailHtml({
      ...sample,
      variance: 0,
      drawerStatus: "not_physically_verified",
    });
    expect(html).toContain("Not Physically Verified — the cash was not counted");
    expect(html).not.toContain(">Balanced<");
    expect(html).not.toContain("not_physically_verified");
  });

  test("a counted drawer keeps its Balanced line", () => {
    expect(buildStaffDayCloseEmailHtml(sample)).toContain(">Balanced<");
  });

  test("the footer says Not Physically Verified, not the column value", () => {
    const html = buildStaffDayCloseEmailHtml({
      ...sample,
      variance: 0,
      drawerStatus: "not_physically_verified",
    });
    expect(html).toMatch(/Closure #42 · Not Physically Verified/);
  });
});

/**
 * The per-category activity footer (3 Dec 2026).
 *
 * The owner reads the slip to take a clerk's hisab, and the single
 * "BILLS EDITED/MODIFIED" number was answering a different question than the one
 * he asks: Sanjeev's slip for closure #427 printed 2 — two receipt re-prints —
 * while that day he had renamed a referral on 3 bills, cancelled 1 and refunded 2.
 * The mail is the twin of the paper, so both must print the same words.
 */
const withActivity = (
  activityCounts: StaffDayCloseEmailPayload["printActivity"]["activityCounts"],
  voucherEditsCount = 0,
) =>
  buildStaffDayCloseEmailHtml({
    ...sample,
    printActivity: { ...sample.printActivity, activityCounts, voucherEditsCount },
  });

const SANJEEV_427 = {
  billsEditedModified: 4,
  amountTestEdits: 0,
  referralEdits: 3,
  cancellations: 1,
  refunds: 2,
  bookReroutes: 0,
  deletions: 0,
  otherChanges: 0,
  reprints: 2,
};

/** The footer lines, in printed order, without the rupee/discount row. */
function footerLines(html: string): string[] {
  const start = html.indexOf('font-size:13px;font-weight:800');
  expect(start, "the activity footer block must exist").toBeGreaterThan(-1);
  const end = html.indexOf("</p>", start);
  const block = html.slice(start, end);
  return [...block.matchAll(/<span style="display:block[^"]*">([^<]+)<\/span>/g)].map((m) => m[1]);
}

describe("staff day-close email — per-category activity footer", () => {
  test("replays Sanjeev's closure #427 as the owner reads it", () => {
    expect(footerLines(withActivity(SANJEEV_427))).toEqual([
      "BILLS EDITED/MODIFIED → 4 (distinct bills)",
      "REFERRAL NAME EDITS → 3",
      "CANCELLATIONS → 1",
      "REFUNDS → 2",
      "RECEIPTS RE-PRINTED → 2",
      `DISCOUNTS GIVEN → Rs. 850.00`,
    ]);
  });

  test("a heading with nothing under it is not printed", () => {
    const lines = footerLines(withActivity(SANJEEV_427));
    for (const hidden of [
      "AMOUNT / TEST EDITS",
      "BOOK RE-ROUTES",
      "BILLS DELETED",
      "OTHER BILL CHANGES",
      "VOUCHER EDITS",
    ]) {
      expect(lines.join("\n"), `${hidden} is zero on this slip`).not.toContain(hidden);
    }
  });

  test("a quiet day still prints the anchor line at zero", () => {
    const lines = footerLines(
      withActivity({
        billsEditedModified: 0,
        amountTestEdits: 0,
        referralEdits: 0,
        cancellations: 0,
        refunds: 0,
        bookReroutes: 0,
        deletions: 0,
        otherChanges: 0,
        reprints: 0,
      }),
    );
    expect(lines[0]).toBe("BILLS EDITED/MODIFIED → 0 (distinct bills)");
  });

  test("rupees stay off the new lines — only the anchor and DISCOUNTS carry money", () => {
    for (const line of footerLines(withActivity({ ...SANJEEV_427, amountTestEdits: 1, bookReroutes: 1 }, 2))) {
      if (line.startsWith("DISCOUNTS GIVEN")) continue;
      expect(line).not.toMatch(/Rs\./);
    }
  });

  test("the paper and the mail print the same words, in the same order", () => {
    // `staffDayCloseSlip.ts` mirrors this table because the two packages share no
    // module. A label renamed on one side would otherwise reach the clinic as two
    // different reports of the same day.
    const slipSrc = readFileSync(
      resolve(__dirname, "../../../diagnostic-erp/src/lib/staffDayCloseSlip.ts"),
      "utf8",
    );
    const fromSource = (src: string) => {
      const start = src.indexOf("STAFF_ACTIVITY_LINES");
      expect(start, "the slip must still declare its own line table").toBeGreaterThan(-1);
      const body = src.slice(start, src.indexOf("];", start));
      return [...body.matchAll(/\{\s*key:\s*"([^"]+)",\s*label:\s*"([^"]+)",\s*sub:\s*(true|false)([^}]*)\}/g)]
        .map((m) => [
          m[1],
          m[2],
          m[3],
          /always:\s*true/.test(m[4] ?? "") ? "always" : "",
          (m[4] ?? "").match(/suffix:\s*"([^"]*)"/)?.[1] ?? "",
        ].join("|"));
    };
    const slip = fromSource(slipSrc);
    const email = STAFF_ACTIVITY_LINES.map((l) => [
      l.key,
      l.label,
      String(l.sub),
      l.always ? "always" : "",
      l.suffix ?? "",
    ].join("|"));
    // Non-degenerate proof: the parse found every line, not none of them.
    expect(slip.length).toBe(STAFF_ACTIVITY_LINES.length);
    expect(slip.length).toBe(10);
    expect(slip).toEqual(email);
  });
});
