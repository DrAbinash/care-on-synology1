/**
 * Back-dated return attribution.
 *
 * Money and paperwork move on different days. A test cancelled on 6 Dec rewrites
 * `bills.total_amount` — a figure the 1 Dec report reads live — while the refund
 * is stamped with its own `payments.created_at` and therefore belongs to 6 Dec.
 * The result on the creator's closed day is a real, wanted amber difference
 * between "what this day's bills say is collectible" and "what this day's payment
 * records say was taken in". Owner ruling 2026-12-06: that difference stays — it
 * is how he learns a back-date return happened. What was missing is the label.
 *
 * So this module moves no rupees. It only answers, per row:
 *   · which later return sits behind the difference,
 *   · how it was settled (the till, or the bank), and
 *   · who originally collected that money and on which clinic day.
 *
 * The settlement split is the point of the whole file. A ₹350 return made over
 * UPI never touched anyone's cash drawer, but because it shrinks the billing side
 * it prints under "Expected Physical Cash in Counter" as if it did. Naming the
 * settlement turns a false till accusation into a bank-line note, without
 * changing a single number.
 *
 * Day comparisons use Asia/Kolkata, never UTC: 19:30Z on 7 Oct is 01:00 IST on
 * 8 Oct, and a refund at that instant belongs to the 8th.
 */

import { classifyPaymentMethod, isPhysicalCash } from "./paymentMethodClassifier";
import { describeRefundNote, type RefundKind } from "./dailySummaryCollectible";

/** How the money physically moved, from the shared classifier — never guessed. */
export type ReturnSettlement = "cash" | "digital" | "unknown";

/**
 * `isDigitalSettlement` is "recognized and not cash", so this covers upi, card,
 * gateway, bank, cheque and insurance — everything that cannot leave the till.
 * An unrecognized string is reported as such rather than defaulted to either.
 */
export function settlementOf(method: string | null | undefined): ReturnSettlement {
  if (!classifyPaymentMethod(method).isKnown) return "unknown";
  if (isPhysicalCash(method)) return "cash";
  return "digital";
}

/** IST calendar day, e.g. "2026-12-06". Empty string for an unreadable instant. */
export function istDay(instant: Date | string | null | undefined): string {
  if (!instant) return "";
  const d = instant instanceof Date ? instant : new Date(instant);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

/** A negative `payments` row on a bill created inside the viewed period. */
export type LaterReturnSource = {
  paymentId: number;
  billId: number;
  billNumber: string | null;
  amount: number | string;
  method: string | null;
  notes: string | null;
  recordedByName: string | null;
  /** Who raised the bill. Only differs from `recordedByName` in the all-staff view. */
  createdByName?: string | null;
  createdAt: Date | string;
  billCreatedAt: Date | string;
};

export type LaterReturnRow = {
  paymentId: number;
  billId: number;
  billNumber: string;
  /** Negative, exactly as stored. The list never re-signs money. */
  amount: number;
  absAmount: number;
  method: string;
  settlement: ReturnSettlement;
  refundKind: RefundKind;
  reason: string | null;
  /** Who physically handed the money back. */
  recordedBy: string | null;
  /** Who raised the bill — the person whose closed day is showing the difference. */
  billCreator: string | null;
  createdAt: string;
  billCreatedAt: string;
  /** IST day the return was made, and the IST day the bill was raised. */
  returnDay: string;
  billDay: string;
};

/**
 * Rows + totals for "money returned AFTER this period on bills raised INSIDE it".
 *
 * The caller's query already scopes bills to the period; this function only
 * classifies, so a wrong window can never be hidden by a friendly default.
 * Non-negative amounts are dropped rather than shown as a return.
 */
export function buildLaterReturnRows(
  rows: LaterReturnSource[],
  formatMethod: (m: string | null | undefined) => string,
): LaterReturnRow[] {
  const out: LaterReturnRow[] = [];
  for (const r of rows) {
    const amount = Number(r.amount);
    if (!Number.isFinite(amount) || amount >= -0.0001) continue;
    const note = describeRefundNote(r.notes);
    out.push({
      paymentId: r.paymentId,
      billId: r.billId,
      billNumber: r.billNumber ?? `#${r.billId}`,
      amount,
      absAmount: Math.abs(amount),
      method: formatMethod(r.method),
      settlement: settlementOf(r.method),
      refundKind: note.kind,
      reason: note.reason,
      recordedBy: r.recordedByName ?? null,
      billCreator: r.createdByName ?? null,
      createdAt: toIso(r.createdAt),
      billCreatedAt: toIso(r.billCreatedAt),
      returnDay: istDay(r.createdAt),
      billDay: istDay(r.billCreatedAt),
    });
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export type ReturnTotals = {
  count: number;
  total: number;
  cash: number;
  digital: number;
  unknown: number;
};

export function sumReturnsBySettlement(rows: LaterReturnRow[]): ReturnTotals {
  const t: ReturnTotals = { count: rows.length, total: 0, cash: 0, digital: 0, unknown: 0 };
  for (const r of rows) {
    t.total += r.absAmount;
    if (r.settlement === "cash") t.cash += r.absAmount;
    else if (r.settlement === "digital") t.digital += r.absAmount;
    else t.unknown += r.absAmount;
  }
  return t;
}

/** A positive `payments` row on the same bill, any date, any recorder. */
export type CollectionSource = {
  billId: number;
  amount: number | string;
  recordedByName: string | null;
  createdAt: Date | string;
};

export type CollectionAttribution = {
  /** Who took the money in — the person whose drawer held it. */
  collectedBy: string | null;
  /** Amount that person collected on this bill up to the refund instant. */
  collectedAmount: number;
  /** IST day of their largest single collection (the one being refunded). */
  collectedDay: string;
  /** Extra IST days they collected on, so the label can say "+1 more day". */
  extraDays: number;
  /** The refund is on a different clinic day than the collection it funds. */
  backdated: boolean;
  /** Other people who also collected on this bill before the refund. */
  otherCollectors: number;
};

/**
 * Which collection a return is giving money back from.
 *
 * Only money collected AT OR BEFORE the refund instant can be what it refunds —
 * a later collection on the same bill is a different event. Among those, the
 * largest contributor is named: in the clinic's own words, "today Sanjeev
 * refunded money Ashok collected 2 days back". If nobody collected anything on
 * the bill before the return, this says nothing rather than inventing a person.
 */
export function attributeReturnToCollection(
  refund: { billId: number; createdAt: Date | string },
  collectionsByBill: Map<number, CollectionSource[]>,
): CollectionAttribution | null {
  const rows = collectionsByBill.get(refund.billId);
  if (!rows || rows.length === 0) return null;
  const refundAt = instantOf(refund.createdAt);
  if (refundAt === null) return null;

  type Agg = { total: number; dayTotals: Map<string, number>; earliest: number };
  const byPerson = new Map<string, Agg>();
  for (const c of rows) {
    const amount = Number(c.amount);
    if (!Number.isFinite(amount) || amount <= 0.0001) continue;
    const at = instantOf(c.createdAt);
    if (at === null || at > refundAt) continue;
    const person = (c.recordedByName ?? "").trim() || "Unknown";
    const agg = byPerson.get(person) ?? { total: 0, dayTotals: new Map(), earliest: at };
    agg.total += amount;
    agg.earliest = Math.min(agg.earliest, at);
    const day = istDay(c.createdAt);
    agg.dayTotals.set(day, (agg.dayTotals.get(day) ?? 0) + amount);
    byPerson.set(person, agg);
  }
  if (byPerson.size === 0) return null;

  // Largest contribution wins; an exact tie falls to whoever collected first,
  // because that is the money that was sitting in the drawer longest.
  let bestName = "";
  let best: Agg | null = null;
  for (const [name, agg] of byPerson) {
    if (
      !best
      || agg.total > best.total + 0.0001
      || (Math.abs(agg.total - best.total) <= 0.0001 && agg.earliest < best.earliest)
    ) {
      best = agg;
      bestName = name;
    }
  }
  if (!best) return null;

  // The day shown is the biggest single collection by that person — the one this
  // return is giving back, not the sum of everything they ever took.
  let topDay = "";
  let topAmount = -1;
  for (const [day, amt] of best.dayTotals) {
    if (amt > topAmount) {
      topAmount = amt;
      topDay = day;
    }
  }

  const returnDay = istDay(refund.createdAt);
  return {
    collectedBy: bestName === "Unknown" ? null : bestName,
    collectedAmount: best.total,
    collectedDay: topDay,
    extraDays: Math.max(0, best.dayTotals.size - 1),
    backdated: !!returnDay && !!topDay && returnDay !== topDay,
    otherCollectors: byPerson.size - 1,
  };
}

function instantOf(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}
