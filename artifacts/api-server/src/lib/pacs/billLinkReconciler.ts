/**
 * billLinkReconciler.ts — one automatic second look at films that arrived
 * before their bill did.
 *
 * The intake path asks `autoLinkBilledStudyForWorklist` the moment a study
 * lands. When the answer is "no billed study matches", the patient has usually
 * not reached the bill desk yet — measured on production for the 10 days to
 * 18 Nov, of the unlinked rows that do carry a name-matching bill within a day,
 * 16 of 21 US, 7 of 24 CT and 5 of 21 MR had that bill created *after* the film
 * arrived. Those rows stay unlinked until someone presses Verify on My Daily
 * Summary.
 *
 * This is that press, on a schedule. It deliberately reuses
 * `verifyBillingVsPacsLinks` rather than writing a second loop, so the nightly
 * pass and the admin button can never disagree about what linking means — they
 * share the same lanes, floors, ambiguity refusals and the guard that refuses to
 * overwrite an APPROVED Match Center association belonging to another patient.
 */
import { db } from "@workspace/db";
import { pacsSettingsTable } from "@workspace/db/schema";
import { and, eq } from "drizzle-orm";
import { logger } from "../logger";
import { istHourMinute, todayIST } from "../istDate";
import { verifyBillingVsPacsLinks } from "./billingVsPacsSummary";

export const BILL_LINK_RECONCILER_ACTOR = "bill-link-reconciler";
/**
 * 19:00 IST — the owner's choice: after the evening outpatient batch has been
 * billed, and while the day's staff are still around to notice a YELLOW link
 * that needs confirming.
 */
export const BILL_LINK_RECONCILER_SLOT_IST = "19:00";
/** Kill switch, read from pacs_settings: "false" | "0" | "off" stops the run. */
export const BILL_LINK_RECONCILER_ENABLED_KEY = "bill_link_reconciler_enabled";
const LAST_RUN_KEY = "bill_link_reconciler_last_run_ist_date";
const SETTING_CATEGORY = "pacs";
/**
 * Two IST days, not one: a film pushed at 23:50 is billed the next morning, and
 * a single-day window would have passed over it already. Rows older than this
 * are the backlog, and the backlog is the admin button's job, not a nightly one.
 */
export const BILL_LINK_RECONCILER_LOOKBACK_DAYS = 2;

export type BillLinkReconcileOutcome =
  | { ran: false; reason: "disabled" | "before-slot" | "already-run-today" | "already-running" | "failed" }
  | {
      ran: true;
      from: string;
      to: string;
      attempted: number;
      linked: number;
      alreadyLinked: number;
      failed: number;
    };

async function readSetting(key: string): Promise<string> {
  const [row] = await db
    .select({ value: pacsSettingsTable.value })
    .from(pacsSettingsTable)
    .where(and(eq(pacsSettingsTable.key, key), eq(pacsSettingsTable.category, SETTING_CATEGORY)))
    .limit(1);
  return (row?.value ?? "").trim().toLowerCase();
}

/**
 * Off only when the setting explicitly says so — the owner asked for this run,
 * so an absent row means on. A database that cannot answer is treated as "off":
 * a scheduler that cannot read its own kill switch should not be running.
 */
export async function isBillLinkReconcilerEnabled(): Promise<boolean> {
  let raw: string;
  try {
    raw = await readSetting(BILL_LINK_RECONCILER_ENABLED_KEY);
  } catch (err) {
    logger.warn({ err }, "Bill-link reconciler could not read its kill switch; skipping this tick");
    return false;
  }
  return raw !== "false" && raw !== "0" && raw !== "off";
}

async function readLastRunIstDate(): Promise<string> {
  try {
    return await readSetting(LAST_RUN_KEY);
  } catch (err) {
    // Unreadable slot state means "not yet run today", which retries on the next
    // tick. Re-running a pass that already happened is safe — the lane reports an
    // already-linked row instead of linking it twice.
    logger.warn({ err }, "Bill-link reconciler could not read its last-run slot");
    return "";
  }
}

async function stampLastRunIstDate(istDate: string): Promise<void> {
  const [row] = await db
    .select({ id: pacsSettingsTable.id })
    .from(pacsSettingsTable)
    .where(and(eq(pacsSettingsTable.key, LAST_RUN_KEY), eq(pacsSettingsTable.category, SETTING_CATEGORY)))
    .limit(1);
  if (row) {
    await db.update(pacsSettingsTable).set({ value: istDate }).where(eq(pacsSettingsTable.id, row.id));
  } else {
    await db
      .insert(pacsSettingsTable)
      .values({ key: LAST_RUN_KEY, value: istDate, category: SETTING_CATEGORY });
  }
}

/** Calendar-day arithmetic on a YYYY-MM-DD string, independent of server TZ. */
function shiftIstDate(ymd: string, days: number): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function slotHasPassed(now: Date, slot: string): boolean {
  const [hour, minute] = slot.split(":").map(Number);
  const { hour: nowHour, minute: nowMinute } = istHourMinute(now);
  return nowHour > hour || (nowHour === hour && nowMinute >= minute);
}

/**
 * Two passes overlapping would be the one way this job could mislink: both read
 * the same study as unclaimed and attach it to two different films. The tick is
 * every minute and the pass walks hundreds of rows, so overlap is possible
 * without this guard rather than merely theoretical.
 */
let inFlight = false;

export async function runBillLinkReconcilerIfDue(now: Date = new Date()): Promise<BillLinkReconcileOutcome> {
  // The claim has to sit ahead of every await, not just around the pass itself.
  // An async function runs its synchronous prefix at the call site, so a guard
  // placed after the kill-switch and slot reads lets a second tick get that far
  // before the first one has claimed anything — two callers, one unstamped day,
  // two overlapping passes. Measured: with the claim below those reads, both
  // calls reached the linking loop.
  if (inFlight) return { ran: false, reason: "already-running" };
  if (!slotHasPassed(now, BILL_LINK_RECONCILER_SLOT_IST)) return { ran: false, reason: "before-slot" };

  inFlight = true;
  try {
    if (!(await isBillLinkReconcilerEnabled())) return { ran: false, reason: "disabled" };

    const istDate = todayIST(now);
    if (await readLastRunIstDate() === istDate) return { ran: false, reason: "already-run-today" };

    const from = shiftIstDate(istDate, -(BILL_LINK_RECONCILER_LOOKBACK_DAYS - 1));
    const result = await verifyBillingVsPacsLinks(from, istDate, BILL_LINK_RECONCILER_ACTOR);
    // Stamped only after a completed pass, so a crash mid-run retries on the
    // next tick instead of writing off the day.
    await stampLastRunIstDate(istDate);
    logger.info(
      {
        from,
        to: istDate,
        attempted: result.attempted,
        linked: result.linked,
        alreadyLinked: result.alreadyLinked,
        failed: result.failed,
      },
      "Nightly bill-link reconciler finished",
    );
    return {
      ran: true,
      from,
      to: istDate,
      attempted: result.attempted,
      linked: result.linked,
      alreadyLinked: result.alreadyLinked,
      failed: result.failed,
    };
  } catch (err) {
    logger.error({ err }, "Nightly bill-link reconciler failed; nothing was stamped, next tick retries");
    return { ran: false, reason: "failed" };
  } finally {
    inFlight = false;
  }
}
