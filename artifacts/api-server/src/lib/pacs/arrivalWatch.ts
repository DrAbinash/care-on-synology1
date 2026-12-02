/**
 * arrivalWatch.ts — alerts when a modality books but stops producing studies.
 *
 * `care-erp-sync` already shouts when *Orthanc* is unreachable, and the puller
 * watchdog already shouts when the DIMSE agent stops heartbeating. Neither covers
 * the failure that actually happened on 2026-12-02: a console left the LAN, so
 * Orthanc stayed perfectly healthy and simply had nothing new to hand over. The
 * ERP's own rows were the only evidence, and nothing read them — US stopped
 * arriving at 11:10 IST and 14 studies landed inside 9 minutes at 13:22, when the
 * link came back and the held queue flushed.
 *
 * The decisions live in `arrivalWatchRules.ts` and are tested there without a
 * database; this file only reads, writes and shouts.
 *
 * One `pacs_settings` row holds the open episodes, so two processes running the
 * same schedule (cron.ts is started by both index.ts and worker.ts) cannot each
 * declare the same outage. An advisory lock closes the window between reading
 * that row and writing it back.
 */
import { db, pool } from "@workspace/db";
import {
  pacsLogsTable,
  pacsSettingsTable,
  radiologyStudiesTable,
  radiologyWorklistTable,
} from "@workspace/db/schema";
import { and, eq, sql } from "drizzle-orm";
import { logger } from "../logger";
import { clinicDayBoundsIST, dateToISTString } from "../istDate";
import {
  ARRIVAL_WATCH_DEFAULT_GRACE_MINUTES,
  ARRIVAL_WATCH_DEFAULT_MIN_OWED,
  planArrivalWatch,
  resolveGraceMinutes,
  resolveMinOwed,
  type ArrivalWatchState,
  type ModalitySignal,
} from "./arrivalWatchRules";

export const ARRIVAL_WATCH_ENABLED_KEY = "arrival_watch_enabled";
export const ARRIVAL_WATCH_GRACE_KEY = "arrival_watch_grace_minutes";
export const ARRIVAL_WATCH_MIN_OWED_KEY = "arrival_watch_min_owed";
export const ARRIVAL_WATCH_STATE_KEY = "arrival_watch_state";
const SETTING_CATEGORY = "pacs";
const LOCK_KEY = "care:arrival-watch";
export const ARRIVAL_WATCH_SOURCE = "arrival-watch";
export const ARRIVAL_WATCH_EVENT_SILENT = "MODALITY_NO_ARRIVALS";
export const ARRIVAL_WATCH_EVENT_RESUMED = "MODALITY_ARRIVALS_RESUMED";

/** What the sonographer's console is called, so the alert reads in clinic words. */
const MODALITY_LABELS: Record<string, string> = {
  US: "Ultrasound (USG)",
  CR: "X-ray (CR)",
  DX: "X-ray (DX)",
  CT: "CT",
  MR: "MRI",
};
function label(modality: string): string {
  const upper = (modality ?? "").trim().toUpperCase();
  return MODALITY_LABELS[upper] ? `${MODALITY_LABELS[upper]} (${upper})` : upper || "(unknown)";
}

type Outcome =
  | { ran: false; reason: "disabled" | "locked" | "failed"; detail?: string }
  | { ran: true; alerts: string[]; recoveries: string[]; graceMinutes: number };

/** Off only when the owner says so; an unreadable kill switch means do not run. */
async function readSetting(key: string): Promise<string> {
  const [row] = await db
    .select({ value: pacsSettingsTable.value })
    .from(pacsSettingsTable)
    .where(and(eq(pacsSettingsTable.key, key), eq(pacsSettingsTable.category, SETTING_CATEGORY)))
    .limit(1);
  return (row?.value ?? "").trim();
}

async function writeSetting(key: string, value: string): Promise<void> {
  const [row] = await db
    .select({ id: pacsSettingsTable.id })
    .from(pacsSettingsTable)
    .where(and(eq(pacsSettingsTable.key, key), eq(pacsSettingsTable.category, SETTING_CATEGORY)))
    .limit(1);
  if (row) {
    await db.update(pacsSettingsTable).set({ value }).where(eq(pacsSettingsTable.id, row.id));
  } else {
    await db.insert(pacsSettingsTable).values({ key, value, category: SETTING_CATEGORY });
  }
}

function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  const maybe = result as { rows?: T[] };
  return maybe?.rows ?? [];
}

function asDate(value: unknown): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Per modality: how many of today's appointments are stuck, how many of those fell
 * due *after* the console last sent anything, and when that was. Both counts are
 * needed because they answer different questions — see `ModalitySignal`.
 *
 * Stuck is keyed on `scheduled_at`, not `created_at`, in both directions. A slot
 * booked at 20:00 last evening for 08:35 today belongs to today's list of debts,
 * and an examination is only overdue once its appointment time has passed —
 * otherwise the watch reports an outage the minute reception creates the row.
 *
 * Arrivals are looked back 24 h past the start of the scanning day: the clinic
 * opens with yesterday's films still in flight, and a window that began at
 * midnight would read a healthy morning as an outage.
 */
async function readSignals(
  dayStart: Date,
  dayEnd: Date,
  graceMinutes: number,
): Promise<ModalitySignal[]> {
  const lookBack = new Date(dayStart.getTime() - 24 * 60 * 60 * 1000);
  const result = await db.execute(sql`
    WITH arr AS (
      SELECT upper(modality) AS m, max(created_at) AS last_arrival
        FROM ${radiologyWorklistTable}
       WHERE created_at >= ${lookBack}
       GROUP BY 1
    ), sch AS (
      SELECT upper(modality) AS m, scheduled_at
        FROM ${radiologyStudiesTable}
       WHERE status = 'scheduled'
         AND scheduled_at >= ${dayStart} AND scheduled_at <= ${dayEnd}
         AND scheduled_at <= now() - (${graceMinutes} * interval '1 minute')
    ), keys AS (
      SELECT m FROM arr UNION SELECT m FROM sch
    )
    SELECT keys.m AS modality,
           count(sch.scheduled_at)::int AS stuck,
           count(*) FILTER (
             WHERE sch.scheduled_at > greatest(coalesce(arr.last_arrival, ${dayStart}), ${dayStart})
           )::int AS "owedSinceSilence",
           max(arr.last_arrival) AS "lastArrivalAt"
      FROM keys
      LEFT JOIN arr ON arr.m = keys.m
      LEFT JOIN sch ON sch.m = keys.m
     GROUP BY keys.m
  `);
  return rowsOf<Record<string, unknown>>(result)
    .map((r) => ({
      modality: String(r.modality ?? "").toUpperCase(),
      stuck: Number(r.stuck ?? 0),
      owedSinceSilence: Number(r.owedSinceSilence ?? 0),
      lastArrivalAt: asDate(r.lastArrivalAt),
    }))
    // A modality with no arrivals in the window and nothing overdue has nothing to
    // say; keeping it would let an empty aggregate open an episode on a modality
    // nobody booked today.
    .filter((s) => s.modality !== "" && (s.stuck > 0 || s.lastArrivalAt !== null));
}

async function readState(): Promise<ArrivalWatchState> {
  const raw = await readSetting(ARRIVAL_WATCH_STATE_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: ArrivalWatchState = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const episode = v as { anchor?: unknown; alertedAt?: unknown };
      if (typeof episode?.anchor === "string") {
        out[k] = { anchor: episode.anchor, alertedAt: String(episode.alertedAt ?? "") };
      }
    }
    return out;
  } catch {
    // A corrupt value means "nothing has been reported yet", which is the honest
    // reading: a real outage gets announced rather than silenced by bad JSON.
    logger.warn({ key: ARRIVAL_WATCH_STATE_KEY }, "arrival-watch: state row unreadable, starting clean");
    return {};
  }
}

function stateChanged(before: ArrivalWatchState, after: ArrivalWatchState): boolean {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const k of keys) {
    if (before[k]?.anchor !== after[k]?.anchor) return true;
    if (before[k]?.alertedAt !== after[k]?.alertedAt) return true;
  }
  return false;
}

async function logEvent(
  severity: "error" | "info",
  eventType: string,
  message: string,
  modality: string,
): Promise<void> {
  try {
    await db.insert(pacsLogsTable).values({
      message,
      severity,
      source: ARRIVAL_WATCH_SOURCE,
      eventType,
      logType: "dicom-event",
      modality,
    });
  } catch (err) {
    logger.warn({ err, eventType }, "arrival-watch: could not write the pacs_logs row");
  }
}

function silentMessage(
  modality: string,
  minutes: number,
  stuck: number,
  owedSinceSilence: number,
  lastArrivalAt: Date | null,
): string {
  const last = lastArrivalAt ? dateToISTString(lastArrivalAt) + " IST" : "nothing so far in this window";
  // Both counts, because they mean different things and only one of them is this
  // outage's doing: an un-closed booking from 09:00 sits in `stuck` whatever the
  // console is doing, and quoting it alone overstates the incident.
  const attributable =
    owedSinceSilence === stuck
      ? `${stuck} examination${stuck === 1 ? " is" : "s are"}`
      : `${owedSinceSilence} examination${owedSinceSilence === 1 ? " is" : "s are"} — out of ${stuck} overdue on the day —`;
  return (
    `${label(modality)} has sent no study for ${minutes} minutes. ` +
    `${attributable} booked on this scanning day, past their appointment slot, and have not arrived. ` +
    `Last study received from this modality: ${last}. ` +
    `Orthanc and the ERP bridge are healthy — the queue is on the console side, so check its ` +
    `network connection and its DICOM send queue, not the PACS.`
  );
}

let inFlight = false;

export async function runArrivalWatchIfDue(now: Date = new Date()): Promise<Outcome> {
  if (inFlight) return { ran: false, reason: "locked" };
  inFlight = true;

  const client = await pool.connect();
  try {
    const lock = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock(hashtext($1)) AS locked",
      [LOCK_KEY],
    );
    if (!lock.rows[0]?.locked) return { ran: false, reason: "locked" };

    try {
      const rawEnabled = (await readSetting(ARRIVAL_WATCH_ENABLED_KEY)).toLowerCase();
      if (rawEnabled === "false" || rawEnabled === "0" || rawEnabled === "off") {
        return { ran: false, reason: "disabled" };
      }

      const graceMinutes = resolveGraceMinutes(await readSetting(ARRIVAL_WATCH_GRACE_KEY));
      const minOwed = resolveMinOwed(await readSetting(ARRIVAL_WATCH_MIN_OWED_KEY));
      const { startUtc, endUtc } = clinicDayBoundsIST(now);
      const signals = await readSignals(startUtc, endUtc, graceMinutes);
      const before = await readState();
      const plan = planArrivalWatch(signals, before, { graceMinutes, minOwed, now, dayStart: startUtc });

      for (const f of plan.fire) {
        const message = silentMessage(f.modality, f.minutes, f.stuck, f.owedSinceSilence, f.lastArrivalAt);
        await logEvent("error", ARRIVAL_WATCH_EVENT_SILENT, message, f.modality);
        logger.error(
          { modality: f.modality, minutes: f.minutes, stuck: f.stuck, owedSinceSilence: f.owedSinceSilence },
          message,
        );
        try {
          const { sendAlertEmail } = await import("../../email");
          await sendAlertEmail({
            subject: `⚠️ ${label(f.modality)} silent for ${f.minutes} min — ${f.owedSinceSilence} booked since then, none arrived`,
            html:
              `<p><strong>Care Diagnostics — Automated Alert</strong></p>` +
              `<p>${message.replace(/</g, "&lt;")}</p>` +
              `<p><strong>What to check, in order:</strong></p><ul>` +
              `<li>The console's own DICOM queue screen — a full queue or a red network icon is the answer.</li>` +
              `<li>Whether the machine is on the LAN at all from the NAS: <code>docker exec care-orthanc curl -s -m 20 -X POST http://127.0.0.1:8042/modalities/&lt;name&gt;/echo</code></li>` +
              `<li>A loose cable or a switched port. Every other modality continuing normally points here.</li>` +
              `</ul>` +
              `<p>Nothing is lost while the console holds the studies: they send themselves once the ` +
              `link is back, and the ERP intake cursor keeps its place.</p>` +
              `<p style="color:#888;font-size:12px">Fires once per outage and recovers automatically when a ` +
              `study lands. Grace window: ${graceMinutes} minutes ` +
              `(default ${ARRIVAL_WATCH_DEFAULT_GRACE_MINUTES}; set pacs_settings ${ARRIVAL_WATCH_GRACE_KEY} to change it). ` +
              `Needs at least ${minOwed} examinations due since the last film to fire — quiet modalities like ` +
              `CR and CT routinely go hours between films, and only a pile-up building *behind* a silence ` +
              `means a console is off the network, rather than nobody being booked ` +
              `(pacs_settings ${ARRIVAL_WATCH_MIN_OWED_KEY}, default ${ARRIVAL_WATCH_DEFAULT_MIN_OWED}). ` +
              `${ARRIVAL_WATCH_ENABLED_KEY}=false stops it.</p>`,
          });
        } catch (err) {
          // The pacs_logs error row is the primary signal; mail is best effort.
          logger.warn({ err, modality: f.modality }, "arrival-watch: alert email failed");
        }
      }

      for (const r of plan.recover) {
        const how = r.reason === "arrived"
          ? `a study landed at ${r.lastArrivalAt ? dateToISTString(r.lastArrivalAt) + " IST" : "now"}`
          : `the stuck examinations fell below the alert floor without a study landing ` +
            `(closed by hand, done on another machine, or cancelled)`;
        const message =
          `${label(r.modality)} arrival watch closed — ${how}` +
          (r.minutes != null ? ` after ${r.minutes} minutes of silence.` : `.`) +
          ` The earlier silence alert on this modality is closed.`;
        await logEvent("info", ARRIVAL_WATCH_EVENT_RESUMED, message, r.modality);
        logger.info({ modality: r.modality, reason: r.reason }, message);
      }

      if (stateChanged(before, plan.state)) {
        await writeSetting(ARRIVAL_WATCH_STATE_KEY, JSON.stringify(plan.state));
      }

      return {
        ran: true,
        alerts: plan.fire.map((f) => `${f.modality}:${f.minutes}m`),
        recoveries: plan.recover.map((r) => `${r.modality}:${r.reason}`),
        graceMinutes,
      };
    } finally {
      client.query("SELECT pg_advisory_unlock(hashtext($1))", [LOCK_KEY]).catch(() => {});
    }
  } catch (err) {
    logger.warn({ err }, "arrival-watch: tick failed");
    return { ran: false, reason: "failed", detail: err instanceof Error ? err.message : String(err) };
  } finally {
    client.release();
    inFlight = false;
  }
}
