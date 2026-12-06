/**
 * MyDailySummary.backdatedReturn.test.ts — the amber figure keeps its rupees and
 * gains a sentence.
 *
 * Owner ruling 2026-12-06: a return made on a later day must still show as a
 * difference on the closed day whose bill it refunds. Ashok handed his drawer over
 * two days ago; when Sanjeev pays back money Ashok collected, the money leaves
 * Sanjeev's drawer, and deleting Ashok's figure would erase the only signal that a
 * back-date return happened. So this change is allowed to add words and is not
 * allowed to move a single rupee — which is what the guards below are for.
 *
 * Two kinds of proof, matching this package's habit (no DOM harness here):
 *
 *   1. The strings the panel prints, built through the real label module from
 *      server-shaped rows, so a re-worded sentence is caught as a behaviour change
 *      rather than a diff.
 *   2. Source contracts on every place the difference is shown. Each pin counts its
 *      call sites, because "the figure is computed once and printed three times" is
 *      exactly the shape that lets one of the three go stale — and the third one is
 *      the line a cashier reads while counting notes.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  explainBackdatedReturns,
  returnOriginLabel,
  type LaterReturnRow,
} from "@/lib/backdatedReturnLabels";

const pageSrc = readFileSync(resolve(__dirname, "./MyDailySummary.tsx"), "utf8");
const tableSrc = readFileSync(
  resolve(__dirname, "../components/RefundActivityTable.tsx"),
  "utf8",
);

/** Slice a block out of the page by its own comment markers, never by a budget. */
function block(src: string, startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker);
  const end = src.indexOf(endMarker, start + 1);
  expect(start, `${startMarker} is missing — the block was renamed or deleted`).toBeGreaterThanOrEqual(0);
  expect(end, `${endMarker} is missing — the slice has no end`).toBeGreaterThan(start);
  const text = src.slice(start, end);
  expect(text.length, `${startMarker} sliced to nothing`).toBeGreaterThan(120);
  return text;
}

const countOf = (haystack: string, needle: string) => haystack.split(needle).length - 1;

/** The owner's own case, as the server now sends it: ₹3,000 short on a closed day,
 *  half of it a UPI return that never touched a drawer. */
function ashokDay(): LaterReturnRow[] {
  return [
    {
      billNumber: "BILL-427",
      absAmount: 1500,
      method: "Cash",
      settlement: "cash",
      recordedBy: "Sanjeev",
      returnDay: "2026-12-05",
      billDay: "2026-12-03",
    },
    {
      billNumber: "BILL-431",
      absAmount: 1500,
      method: "UPI",
      settlement: "digital",
      recordedBy: "Sanjeev",
      returnDay: "2026-12-05",
      billDay: "2026-12-03",
    },
  ];
}

describe("the labelled difference — Ashok's closed day", () => {
  const story = explainBackdatedReturns(ashokDay(), -3000);

  it("names the returns and who paid them out", () => {
    expect(story.count).toBe(2);
    expect(story.headline).toContain("₹3,000");
    expect(story.headline).toContain("5 Dec");
    expect(story.headline).toContain("bills raised on 3 Dec");
    expect(story.headline).toContain("Sanjeev");
  });

  it("splits the figure so only the cash half is a till problem — the UPI fix", () => {
    expect(story.cash).toBeCloseTo(1500, 2);
    expect(story.digital).toBeCloseTo(1500, 2);
    expect(story.tillExposure).toBeCloseTo(1500, 2);
    expect(story.splitLine).toBe("₹1,500 cash · ₹1,500 UPI / card / bank");
    expect(story.verify).toContain("Count only the cash half at the counter");
    expect(story.verify).toContain("never reached a drawer");
  });

  it("is fully explained, so the strip may go amber without hiding a shortage", () => {
    expect(story.residual).toBeCloseTo(0, 2);
    expect(story.fullyExplained).toBe(true);
  });

  it("lists each return on its own line, newest first as the server sorted them", () => {
    expect(story.lines).toHaveLength(2);
    expect(story.lines[0]).toContain("BILL-427");
    expect(story.lines[0]).toContain("cash");
    expect(story.lines[0]).toContain("2 days after the bill");
    expect(story.lines[1]).toContain("BILL-431");
    expect(story.lines[1]).toContain("UPI / card / bank");
  });

  it("keeps demanding a counter check when the rows do not cover the figure", () => {
    const half = explainBackdatedReturns(ashokDay().slice(0, 1), -3000);
    expect(half.fullyExplained).toBe(false);
    expect(half.residual).toBeCloseTo(1500, 2);
    expect(half.verify).toContain("not explained by a return");
    expect(half.verify).toContain("still needs the counter checked");
  });

  it("says plainly when no drawer money moved at all", () => {
    const digitalOnly = explainBackdatedReturns(
      [ashokDay()[1]],
      -1500,
    );
    expect(digitalOnly.verify).toContain("none of it is drawer cash");
    expect(digitalOnly.splitLine).toContain("UPI / card / bank");
    expect(digitalOnly.splitLine).not.toContain("cash ·");
  });

  it("never lets an unrecognised method be counted as till money", () => {
    const odd = explainBackdatedReturns(
      [{ ...ashokDay()[0], method: "Temples", settlement: "unknown" }],
      -1500,
    );
    expect(odd.tillExposure).toBeCloseTo(0, 2);
    expect(odd.unknown).toBeCloseTo(1500, 2);
    // …and it must not be waved off as non-cash either, or an unrecognised method
    // would be a free label for a real shortage.
    expect(odd.verify).toContain("unrecognised method");
    expect(odd.verify).not.toContain("none of it is drawer cash");
  });

  it("stays silent — and keeps today's sentence — when nothing was returned later", () => {
    const none = explainBackdatedReturns([], -500);
    expect(none.count).toBe(0);
    expect(none.headline).toBe("");
    expect(none.verify).toBe("");
    expect(none.splitLine).toBe("");
    expect(none.lines).toHaveLength(0);
  });
});

describe("the page prints the labels at every place the difference is shown", () => {
  // Three sites show the figure; the pin has to name all three, because a count of
  // one would still pass on a page where two of them had been re-written away.
  it("shows the figure from the same expression at all three sites", () => {
    expect(countOf(pageSrc, "Math.abs(mismatch).toFixed(0)")).toBe(2);
    expect(countOf(pageSrc, '{mismatch > 0 ? "Surplus" : "Short"}')).toBe(1);
    expect(countOf(pageSrc, '{mismatch > 0 ? "+" : "−"}')).toBe(1);
  });

  it("never re-computes the difference to make the label fit", () => {
    // Scoped to the on-screen panel: the export block below rebuilds the same
    // formula for the printed slip, which this change deliberately does not touch.
    const panel = block(pageSrc, "//   = Expected Physical Cash in Counter", "const exportConfig = useMemo");
    const writes = panel.match(/^\s*(?:const|let|var)\s+mismatch\s*=|(?<![=!<>])\bmismatch\s*=(?!=)/gm) ?? [];
    expect(writes, `the difference is written ${writes.length} times: ${writes.join(" | ")}`).toHaveLength(1);
    expect(writes[0].replace(/\s+/g, " ").trim()).toBe("const mismatch =");
    expect(panel).toMatch(/const mismatch\s*=\s*expectedCash - s\.physicalCashInHand;/);
    expect(panel).not.toMatch(/\bmismatch\s*[-+*]=/);
    expect(panel).not.toMatch(/\bexpectedCash\s*[-+*]=/);
    // And the label module is not allowed to reach for the money it describes: it
    // returns strings built from the server's own magnitudes, never a new total.
    const labelSrc = readFileSync(resolve(__dirname, "../lib/backdatedReturnLabels.ts"), "utf8");
    expect(labelSrc).not.toMatch(/physicalCashInHand|collectible|expectedCash/);
    // Non-degeneracy control: the same pattern does fire on the panel, so the
    // assertion above is a check and not a regex that matches nothing anywhere.
    const asOperand = (src: string) => src.match(/expectedCash\s*[-+*]\s*/g) ?? [];
    expect(asOperand(panel)).toHaveLength(1);
    expect(asOperand(labelSrc)).toHaveLength(0);
  });

  it("labels the header badge and the alert strip, and keeps the raw figure", () => {
    const badge = block(pageSrc, "data-testid=\"cash-mismatch-badge\"", "{/* ── Mismatch alert strip ──");
    expect(badge).toContain('title={returnStory.count > 0 ? `${returnStory.headline}. ${returnStory.verify}`');
    expect(badge).toContain("{returnStory.count} return{returnStory.count > 1 ? \"s\" : \"\"} on later days");

    const strip = block(pageSrc, "data-testid=\"cash-mismatch-alert\"", "<div className=\"py-1\">");
    expect(strip).toContain("Expected Cash ≠ Actual Cash");
    expect(strip).toContain("` — ${returnStory.headline}`");
    expect(strip).toContain('" — verify counter before close"');
    expect(strip).toContain("{returnStory.verify}");
    expect(strip).toContain("{returnStory.splitLine}");
    expect(strip).toContain("returnStory.lines.map");
    // The colour may soften only when the day is cleared of a hand-count, which an
    // unrecognised method prevents.
    expect(countOf(strip, "returnStory.counterClear")).toBe(3);
    expect(strip).not.toContain("returnStory.fullyExplained");
  });

  it("carries the split under the final expected-cash chip", () => {
    const chip = block(pageSrc, "Expected Physical Cash in Counter", "{/* ── Simple handwritten-style ledger");
    expect(chip).toContain('{mismatch > 0 ? "+" : "−"}₹{Math.abs(mismatch).toFixed(0)} vs payment records');
    expect(chip).toContain("data-testid=\"cash-mismatch-split\"");
    expect(chip).toContain("{returnStory.splitLine}");
  });

  it("builds the story from the server's rows and the figure it explains", () => {
    expect(pageSrc).toMatch(
      /explainBackdatedReturns\(laterReturns, mismatch\)/,
    );
    expect(pageSrc).toContain("laterReturns={data.laterReturns ?? []}");
  });

  it("counts the back-dated half on the Refunds row it belongs to", () => {
    const row = block(pageSrc, "label=\"Refunds\"", "label=\"Outstanding Dues\"");
    expect(row).toContain("collected by someone else on an earlier day");
    expect(row).toContain("returnOriginLabel(r)");
    expect(row).toContain("backdatedRefundCount > 0");
  });
});

describe("the refund table badges whose money is going back", () => {
  const refund = {
    backdatedReturn: true,
    collectedBy: "Ashok",
    collectedDay: "2026-12-03",
    collectedAmount: 10000,
  };

  it("reads \"collected by Ashok on 3 Dec\"", () => {
    expect(returnOriginLabel(refund)).toBe("collected by Ashok on 3 Dec");
  });

  it("is silent on a same-day return, which has no earlier drawer to name", () => {
    expect(returnOriginLabel({ ...refund, backdatedReturn: false })).toBeNull();
    expect(returnOriginLabel({})).toBeNull();
  });

  it("says what it knows when the other half is missing", () => {
    expect(returnOriginLabel({ ...refund, collectedDay: "" })).toBe("collected by Ashok");
    expect(returnOriginLabel({ ...refund, collectedBy: null })).toBe("collected on 3 Dec");
    expect(returnOriginLabel({ backdatedReturn: true })).toBeNull();
  });

  it("renders the badge in the shared table the Dashboard uses too", () => {
    expect(tableSrc).toContain('import { returnOriginLabel } from "@/lib/backdatedReturnLabels"');
    expect(tableSrc).toContain("const origin = returnOriginLabel(r);");
    expect(tableSrc).toContain("back-dated · {origin}");
    expect(tableSrc).toContain("collectedBy?: string | null");
    expect(tableSrc).toContain("backdatedReturn?: boolean");
    // The existing day-attribution badge must survive the new one untouched.
    expect(tableSrc).toContain("billRaisedOnAnotherDay(r.billCreatedAt, r.createdAt)");
  });
});
