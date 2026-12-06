/**
 * backdatedReturnLabels.ts — words for the amber figure, never a repair of it.
 *
 * Owner ruling 2026-12-06: when Sanjeev hands back money Ashok collected two days
 * ago, it leaves Sanjeev's drawer and has nothing to do with Ashok's, who already
 * closed and handed over. The difference that appears on Ashok's closed day is
 * therefore kept on purpose — it is the only signal that a back-date return
 * happened at all. What was missing is the sentence that says what it is.
 *
 * Two sentences are missing, and this module produces both:
 *
 *   · which returns caused it, and
 *   · how much of it could possibly be a cash shortage. A ₹1,500 return made over
 *     UPI shrinks the billing side of a closed day exactly like a cash return
 *     does, so it printed as a till problem while no note left any drawer. Only
 *     the `cash` half can be missing money in a counter, and it is missing from
 *     the drawer of whoever paid it out.
 *
 * Nothing here adds, subtracts or re-signs a rupee that the server did not
 * already report. `residual` exists so a label can never excuse a real shortage:
 * if the rows do not account for the whole difference, this says so.
 */

/** A return made after the viewed period on a bill raised inside it (server row). */
export type LaterReturnRow = {
  billNumber: string;
  /** Positive magnitude, as the server reports it. */
  absAmount: number;
  method: string;
  /** "cash" left a drawer; "digital" could not; "unknown" needs the method fixed. */
  settlement: "cash" | "digital" | "unknown";
  recordedBy?: string | null;
  /** IST day strings ("2026-12-05"). Written by the server, never recomputed here. */
  returnDay?: string;
  billDay?: string;
};

export type ReturnExplanation = {
  count: number;
  total: number;
  cash: number;
  digital: number;
  unknown: number;
  /** The only part that can be money missing from a counter. */
  tillExposure: number;
  /** Difference left over after these rows, never below zero. */
  residual: number;
  fullyExplained: boolean;
  /**
   * The day's difference is accounted for by returns and none of it sits under a
   * method this system cannot read, so nothing here needs a hand-count on THIS
   * day. The cash half still needs counting — in the drawer that paid it out.
   */
  counterClear: boolean;
  headline: string;
  verify: string;
  /** "₹1,500 cash · ₹1,500 UPI / card / bank" — the halves, omitting the empty one. */
  splitLine: string;
  /** One line per return, capped, so a panel never grows without bound. */
  lines: string[];
};

const SETTLEMENT_WORDS: Record<LaterReturnRow["settlement"], string> = {
  cash: "cash",
  digital: "UPI / card / bank",
  unknown: "method needs review",
};

function inr(n: number): string {
  return `₹${new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 }).format(Math.round(Math.abs(n)))}`;
}

/** "2026-12-05" → "5 Dec". Parsed, not Date-parsed: a UTC midnight must not shift. */
export function dayLabel(day: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day ?? "").trim());
  if (!m) return "";
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const month = Number(m[2]);
  if (month < 1 || month > 12) return "";
  return `${Number(m[3])} ${months[month - 1]}`;
}

/** Whole calendar days between two IST day strings, negative if reversed. */
export function daysApart(fromDay: string, toDay: string): number {
  const a = Date.parse(`${fromDay}T00:00:00Z`);
  const b = Date.parse(`${toDay}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

function distinct(values: string[]): string[] {
  return Array.from(new Set(values.filter(Boolean)));
}

function payers(rows: LaterReturnRow[]): string {
  const names = distinct(rows.map((r) => String(r.recordedBy ?? "").trim()));
  if (names.length === 0) return "someone at the counter";
  if (names.length === 1) return names[0];
  return `${names[0]} and ${names.length - 1} other${names.length - 2 > 0 ? "s" : ""}`;
}

/**
 * Turn the server's rows into the sentences a closed day needs.
 *
 * `difference` is the figure the panel is already showing (signed as it likes);
 * only its magnitude is used, so this can never argue with it.
 */
export function explainBackdatedReturns(
  rows: LaterReturnRow[],
  difference: number,
): ReturnExplanation {
  const kept = rows.filter((r) => Number.isFinite(Number(r.absAmount)) && Number(r.absAmount) > 0);
  const amount = (r: LaterReturnRow) => Number(r.absAmount);
  const total = kept.reduce((s, r) => s + amount(r), 0);
  const cash = kept.filter((r) => r.settlement === "cash").reduce((s, r) => s + amount(r), 0);
  const digital = kept.filter((r) => r.settlement === "digital").reduce((s, r) => s + amount(r), 0);
  const unknown = kept.filter((r) => r.settlement === "unknown").reduce((s, r) => s + amount(r), 0);

  const differenceAbs = Math.abs(Number(difference) || 0);
  const residual = Math.max(0, differenceAbs - total);
  const fullyExplained = differenceAbs <= 0.01 || residual <= 0.01;

  const returnDays = distinct(kept.map((r) => String(r.returnDay ?? "")));
  const billDays = distinct(kept.map((r) => String(r.billDay ?? "")));
  const when = returnDays.length === 1
    ? `on ${dayLabel(returnDays[0])}`
    : returnDays.length > 1
      ? `on ${returnDays.length} later days`
      : "on later days";
  const whose = billDays.length === 1
    ? `bills raised on ${dayLabel(billDays[0])}`
    : "bills raised on this day";

  const headline = kept.length
    ? `${inr(total)} was handed back ${when} against ${whose} — by ${payers(kept)}`
    : "";

  const parts: string[] = [];
  if (cash > 0.01) parts.push(`${inr(cash)} in cash, which left ${payers(kept.filter((r) => r.settlement === "cash"))}'s drawer`);
  if (digital > 0.01) parts.push(`${inr(digital)} back over ${SETTLEMENT_WORDS.digital}, which never reached a drawer`);
  if (unknown > 0.01) parts.push(`${inr(unknown)} back under an unrecognised method, which is not counted as cash`);

  // Only a wholly bank-settled day may be waved off the counter. An unrecognised
  // method is not evidence of anything, so the sentence sends it back for review
  // instead of silently agreeing that no drawer money moved.
  let verify = "";
  if (kept.length && parts.length) {
    if (cash <= 0.01 && unknown <= 0.01) {
      verify = `${parts.join("; ")} — none of it is drawer cash, so there is nothing extra to count at the counter.`;
    } else if (unknown > 0.01 && cash <= 0.01) {
      verify = `${parts.join("; ")}. Check how that one was paid before ruling the counter out.`;
    } else if (unknown > 0.01) {
      verify = `${parts.join("; ")}. Count the cash half at the counter in the drawer that paid it, and check the method on the rest.`;
    } else {
      verify = `${parts.join("; ")}. Count only the cash half at the counter, and count it in the drawer that paid it.`;
    }
  }
  if (kept.length && !fullyExplained) {
    verify = `${verify} ${inr(residual)} of the difference is not explained by a return — that part still needs the counter checked.`.trim();
  }

  const lines = kept.slice(0, 4).map((r) => {
    const gap = r.billDay && r.returnDay ? daysApart(r.billDay, r.returnDay) : 0;
    return [
      r.billNumber,
      inr(amount(r)),
      SETTLEMENT_WORDS[r.settlement] ?? r.method,
      r.recordedBy ? `paid out by ${r.recordedBy}` : "paid out at the counter",
      gap > 0 ? `${gap} day${gap > 1 ? "s" : ""} after the bill` : "",
    ].filter(Boolean).join(" · ");
  });
  if (kept.length > lines.length) lines.push(`+${kept.length - lines.length} more`);

  return {
    count: kept.length,
    total,
    cash,
    digital,
    unknown,
    tillExposure: cash,
    residual,
    fullyExplained,
    counterClear: fullyExplained && unknown <= 0.01,
    headline,
    verify,
    splitLine: [
      cash > 0.01 ? `${inr(cash)} cash` : "",
      digital > 0.01 ? `${inr(digital)} ${SETTLEMENT_WORDS.digital}` : "",
      unknown > 0.01 ? `${inr(unknown)} unrecognised` : "",
    ].filter(Boolean).join(" · "),
    lines,
  };
}

/** A refund row from the payer's own day, as the server now sends it. */
export type RefundOrigin = {
  backdatedReturn?: boolean;
  collectedDay?: string;
  collectedBy?: string | null;
  collectedAmount?: number;
};

/**
 * "collected by Ashok on 4 Dec" — what today's drawer is giving back, on the row
 * that gives it back. Null when the server found no earlier collection to point
 * at, which is the same-day case and the no-money-behind-it case alike: the table
 * then says nothing rather than guessing.
 */
export function returnOriginLabel(refund: RefundOrigin): string | null {
  if (!refund.backdatedReturn) return null;
  const day = dayLabel(refund.collectedDay);
  const who = String(refund.collectedBy ?? "").trim();
  if (!day && !who) return null;
  if (!day) return `collected by ${who}`;
  if (!who) return `collected on ${day}`;
  return `collected by ${who} on ${day}`;
}
