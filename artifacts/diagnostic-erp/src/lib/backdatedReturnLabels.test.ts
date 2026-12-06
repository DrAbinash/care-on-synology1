/**
 * backdatedReturnLabels.test.ts — the amber figure has to explain itself.
 *
 * Owner ruling 2026-12-06: the difference on a closed day stays. A cross-day refund
 * leaves the refunding staff's drawer, not the creator's, and deleting the figure
 * would delete the only signal that a back-date return happened. So the change under
 * test is wording, and wording has its own failure modes:
 *
 *   · a UPI return must not read as missing cash (the whole point of the split),
 *   · an unexplained remainder must not be excused by the rows that do exist,
 *   · and no sentence may be invented when the server found nothing to say.
 *
 * The tests therefore pin the sentences, the rupee halves, and the honesty guard —
 * each with a control that would fail if the split collapsed to "assume cash".
 */

import { describe, expect, it } from "vitest";
import {
  dayLabel,
  daysApart,
  explainBackdatedReturns,
  returnOriginLabel,
  type LaterReturnRow,
} from "./backdatedReturnLabels";

const row = (over: Partial<LaterReturnRow> = {}): LaterReturnRow => ({
  billNumber: "BILL-1",
  absAmount: 1500,
  method: "cash",
  settlement: "cash",
  recordedBy: "Receptionist-Two",
  returnDay: "2026-12-05",
  billDay: "2026-12-04",
  ...over,
});

describe("dayLabel / daysApart — an IST day string is not a Date", () => {
  it("formats a day without letting the machine's timezone move it", () => {
    expect(dayLabel("2026-12-05")).toBe("5 Dec");
    expect(dayLabel("2026-01-01")).toBe("1 Jan");
    expect(dayLabel("2026-12-31")).toBe("31 Dec");
  });

  it("says nothing about a value it cannot read", () => {
    for (const bad of ["", "not-a-day", "2026-13-05", "2026-00-10", "2026-12", null, undefined]) {
      expect(dayLabel(bad as string), `dayLabel(${String(bad)})`).toBe("");
    }
  });

  it("counts whole days between two clinic days", () => {
    expect(daysApart("2026-12-04", "2026-12-05")).toBe(1);
    expect(daysApart("2026-12-01", "2026-12-06")).toBe(5);
    expect(daysApart("2026-12-05", "2026-12-05")).toBe(0);
    // Reversed order is reported, not silently made positive.
    expect(daysApart("2026-12-05", "2026-12-04")).toBe(-1);
    expect(daysApart("garbage", "2026-12-04")).toBe(0);
  });
});

describe("explainBackdatedReturns — the split a closed day is missing", () => {
  it("splits the difference into the half that can be cash and the half that cannot", () => {
    const e = explainBackdatedReturns(
      [row(), row({ billNumber: "BILL-2", method: "upi", settlement: "digital" })],
      -3000,
    );
    expect(e.count).toBe(2);
    expect(e.total).toBe(3000);
    expect(e.cash).toBe(1500);
    expect(e.digital).toBe(1500);
    // The till can only be short by the cash half.
    expect(e.tillExposure).toBe(1500);
    expect(e.verify).toContain("Count only the cash half at the counter");
  });

  it("says a digital-only return moved no drawer cash", () => {
    const e = explainBackdatedReturns(
      [row({ method: "upi", settlement: "digital", absAmount: 350 })],
      -350,
    );
    expect(e.cash).toBe(0);
    expect(e.tillExposure).toBe(0);
    expect(e.verify).toContain("none of it is drawer cash");
    // Positive control: without the split this sentence would be the generic
    // "verify counter before close" the change exists to replace.
    expect(e.verify).not.toContain("Count only the cash half");
  });

  it("clears the counter only when every rupee is accounted for", () => {
    const settled = explainBackdatedReturns(
      [row({ method: "upi", settlement: "digital" }), row()],
      -3000,
    );
    // Ashok's closed day needs no recount: the ₹1,500 cash half left Sanjeev's
    // drawer on Sanjeev's day, and the UPI half never was drawer money.
    expect(settled.counterClear).toBe(true);
    const odd = explainBackdatedReturns(
      [row({ billNumber: "BILL-9", method: "paypal-extra", settlement: "unknown" })],
      -1500,
    );
    expect(odd.fullyExplained).toBe(true);
    expect(odd.counterClear).toBe(false);
    const unexplained = explainBackdatedReturns([row()], -5000);
    expect(unexplained.counterClear).toBe(false);
  });

  it("keeps an unrecognised method out of the cash half", () => {
    const e = explainBackdatedReturns([row({ method: "paypal-extra", settlement: "unknown" })], -1500);
    expect(e.cash).toBe(0);
    expect(e.unknown).toBe(1500);
    expect(e.digital).toBe(0);
    // An unknown method is not allowed to be read as cash by default…
    expect(e.tillExposure).toBe(0);
    // …and it is not allowed to be read as "definitely not cash" either: that would
    // let a ₹1,500 shortage be labelled away by a method nobody recognises.
    expect(e.verify).toContain("unrecognised method");
    expect(e.verify).not.toContain("none of it is drawer cash");
    expect(e.verify).toContain("Check how that one was paid before ruling the counter out");
  });

  it("counts the cash half and still flags the unrecognised one", () => {
    const e = explainBackdatedReturns(
      [row(), row({ billNumber: "BILL-9", method: "paypal-extra", settlement: "unknown" })],
      -3000,
    );
    expect(e.cash).toBe(1500);
    expect(e.unknown).toBe(1500);
    expect(e.verify).toContain("Count the cash half at the counter");
    expect(e.verify).toContain("check the method on the rest");
    expect(e.splitLine).toBe("₹1,500 cash · ₹1,500 unrecognised");
  });

  it("names the money, the day, and the drawer that paid it out", () => {
    const e = explainBackdatedReturns([row(), row({ billNumber: "BILL-2", settlement: "digital" })], -3000);
    expect(e.headline).toContain("₹3,000");
    expect(e.headline).toContain("on 5 Dec");
    expect(e.headline).toContain("bills raised on 4 Dec");
    expect(e.headline).toContain("Receptionist-Two");
    // And the mixed case tells the counter which half to count.
    expect(e.verify).toContain("₹1,500 in cash");
    expect(e.verify).toContain("₹1,500 back over UPI / card / bank");
    expect(e.verify).toContain("Count only the cash half");
  });

  it("per-row lines carry the bill, the amount, the settlement and the gap", () => {
    const e = explainBackdatedReturns([row({ settlement: "digital", method: "upi" })], -1500);
    expect(e.lines).toHaveLength(1);
    expect(e.lines[0]).toContain("BILL-1");
    expect(e.lines[0]).toContain("₹1,500");
    expect(e.lines[0]).toContain("UPI / card / bank");
    expect(e.lines[0]).toContain("paid out by Receptionist-Two");
    expect(e.lines[0]).toContain("1 day after the bill");
  });

  it("stops at four rows and says how many more there are", () => {
    const many = Array.from({ length: 7 }, (_, i) => row({ billNumber: `BILL-${i}` }));
    const e = explainBackdatedReturns(many, -7 * 1500);
    expect(e.count).toBe(7);
    expect(e.total).toBe(7 * 1500);
    expect(e.lines).toHaveLength(5);
    expect(e.lines[4]).toBe("+3 more");
  });

  it("puts each settlement in its own part of the split line", () => {
    const mixed = explainBackdatedReturns(
      [row(), row({ billNumber: "BILL-2", method: "upi", settlement: "digital" })],
      -3000,
    );
    expect(mixed.splitLine).toBe("₹1,500 cash · ₹1,500 UPI / card / bank");
    // The empty halves are omitted rather than printed as ₹0, and an unrecognised
    // method is named as such instead of joining the cash half.
    expect(explainBackdatedReturns([row()], -1500).splitLine).toBe("₹1,500 cash");
    expect(
      explainBackdatedReturns([row({ settlement: "unknown", method: "paypal-extra" })], -1500).splitLine,
    ).toBe("₹1,500 unrecognised");
  });

  it("refuses to explain a difference it cannot account for", () => {
    const e = explainBackdatedReturns([row()], -5000);
    expect(e.fullyExplained).toBe(false);
    expect(e.residual).toBe(3500);
    expect(e.verify).toContain("₹3,500 of the difference is not explained by a return");
    // The control: a fully explained difference must not carry that sentence.
    const ok = explainBackdatedReturns([row()], -1500);
    expect(ok.fullyExplained).toBe(true);
    expect(ok.residual).toBe(0);
    expect(ok.verify).not.toContain("not explained by a return");
  });

  it("reads only the magnitude of the difference, so it cannot disagree with the panel", () => {
    const up = explainBackdatedReturns([row()], 1500);
    const down = explainBackdatedReturns([row()], -1500);
    expect(up.residual).toBe(down.residual);
    expect(up.fullyExplained).toBe(down.fullyExplained);
  });

  it("stays silent when there is nothing to say", () => {
    const e = explainBackdatedReturns([], -350);
    expect(e).toMatchObject({ count: 0, total: 0, cash: 0, digital: 0, unknown: 0 });
    expect(e.headline).toBe("");
    expect(e.verify).toBe("");
    expect(e.lines).toEqual([]);
    // A balanced day is balanced; no rows must not manufacture an explanation.
    expect(explainBackdatedReturns([], 0).fullyExplained).toBe(true);
    expect(explainBackdatedReturns([row({ absAmount: 0 })], -1500).count).toBe(0);
  });

  it("names more than one payer instead of blaming the first row", () => {
    const e = explainBackdatedReturns([
      row({ recordedBy: "Receptionist-Two" }),
      row({ billNumber: "BILL-2", recordedBy: "Receptionist-Three" }),
    ], -3000);
    expect(e.headline).toContain("Receptionist-Two and 1 other");
  });
});

describe("returnOriginLabel — the payer's row says whose money is going back", () => {
  it("names the collector and the day, but only for a back-dated return", () => {
    expect(returnOriginLabel({ backdatedReturn: true, collectedBy: "Receptionist-One", collectedDay: "2026-12-04" }))
      .toBe("collected by Receptionist-One on 4 Dec");
    expect(returnOriginLabel({ backdatedReturn: false, collectedBy: "Receptionist-One", collectedDay: "2026-12-04" }))
      .toBeNull();
  });

  it("says what it knows when the server found only half", () => {
    expect(returnOriginLabel({ backdatedReturn: true, collectedDay: "2026-12-04" })).toBe("collected on 4 Dec");
    expect(returnOriginLabel({ backdatedReturn: true, collectedBy: "Receptionist-One" })).toBe("collected by Receptionist-One");
    expect(returnOriginLabel({ backdatedReturn: true })).toBeNull();
    expect(returnOriginLabel({})).toBeNull();
  });
});
