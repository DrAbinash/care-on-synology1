/**
 * The decision half of the arrival watch — no database, no email.
 *
 * A modality that stops sending is invisible here: the console keeps working for
 * the sonographer, the queue fills on the machine, and the ERP simply has fewer
 * rows. Measured 2026-12-02, the GE Voluson left the LAN from 11:10 to 13:22 IST
 * — 14 studies landed inside 9 minutes when the link came back, which is what a
 * held queue looks like — while CT, MRI and X-ray kept landing normally. Nothing
 * in either repo noticed: `care-erp-sync` only reports *its own* Orthanc being
 * unreadable, and Orthanc was perfectly readable. The only evidence that exists
 * is that bookings kept being made while films stopped.
 *
 * Three rules stand between that signal and a job that gets switched off:
 *
 * 1. Something must actually be owed, from *today's* bookings and by *appointment
 *    slot*. The plain "scheduled with no UID" population is useless as a trigger:
 *    6,056 ultrasound rows and 2,633 CR rows sat in that state on 2026-12-02, the
 *    oldest from July. A booking made an hour ago for a 08:35 slot is not an
 *    outage either, so the clock on an examination starts at its slot, not at the
 *    moment reception typed it.
 * 2. Silence is counted from the start of the scanning day at the earliest. A
 *    console's last film is often yesterday evening; without the clip, the first
 *    booking each morning would report a 12-hour silence on a healthy machine.
 * 3. A minimum number of examinations must be stuck *behind the silence itself*.
 *    Measured live on 2026-12-02 at 14:42 IST, X-ray had been quiet for 111 minutes
 *    with 5 examinations overdue on the day — and only 1 of those 5 was booked after
 *    the console last sent anything. That is an ordinary afternoon, and a rule keyed
 *    on the day's overdue count reports it as an outage. The day-wide residue is
 *    dominated by bookings nobody ever closed: 45 ultrasound rows were overdue that
 *    same morning on a modality receiving films every few minutes, and none of them
 *    had a study anywhere in `radiology_worklist`. What made 2 December real was the
 *    38 examinations that piled up after 11:10 and had no film until 13:22; the
 *    largest attributable pile in the fortnight before it was 1.
 */

export const ARRIVAL_WATCH_DEFAULT_GRACE_MINUTES = 45;
export const ARRIVAL_WATCH_MIN_GRACE_MINUTES = 10;
export const ARRIVAL_WATCH_MAX_GRACE_MINUTES = 720;
/** Stuck examinations needed before a silence is worth an email. See note 3. */
export const ARRIVAL_WATCH_DEFAULT_MIN_OWED = 5;
export const ARRIVAL_WATCH_MIN_OWED_FLOOR = 1;
export const ARRIVAL_WATCH_MAX_OWED_CEILING = 50;

/** What one modality looks like right now, straight out of the two aggregates. */
export interface ModalitySignal {
  modality: string;
  /**
   * Examinations booked on the current scanning day whose slot is already past
   * the grace window and which have still produced no study. Diagnostic context for
   * the message, not the trigger: this population is dominated by bookings nobody
   * ever closed. See rule 3.
   */
  stuck: number;
  /**
   * How much of `stuck` fell due only after the console last sent anything — the
   * part of the debt the silence actually explains, and what the alert is gated on.
   */
  owedSinceSilence: number;
  /** When the PACS last handed this ERP a new study of this modality. */
  lastArrivalAt: Date | null;
}

/** An outage already reported and not yet recovered, keyed by modality. */
export interface OpenEpisode {
  anchor: string;
  alertedAt: string;
}

export type ArrivalWatchState = Record<string, OpenEpisode>;

export interface SilenceFiring {
  modality: string;
  minutes: number;
  stuck: number;
  owedSinceSilence: number;
  lastArrivalAt: Date | null;
  anchor: string;
}

export interface SilenceRecovery {
  modality: string;
  /** How long the silence actually ran, read off the episode anchor. Null when the
   * debt was cleared some other way, which is a dropped episode, not a recovery. */
  minutes: number | null;
  lastArrivalAt: Date | null;
  /** "arrived" = a study landed and ended the silence. "cleared" = the stuck
   * examinations fell below the floor without one (done on another machine, or
   * the row was closed by hand), so there is no outage duration to report. */
  reason: "arrived" | "cleared";
}

export interface SilencePlan {
  fire: SilenceFiring[];
  recover: SilenceRecovery[];
  /** The state to persist so the next tick knows what has already been said. */
  state: ArrivalWatchState;
}

/**
 * What an episode is identified by. A study landing changes it, so the recovery
 * row can be attributed to the outage it ended rather than to a timestamp.
 */
export function episodeAnchor(signal: ModalitySignal, dayStart: Date): string {
  return signal.lastArrivalAt
    ? `arr:${signal.lastArrivalAt.toISOString()}`
    : `day:${dayStart.toISOString()}`;
}

/**
 * Minutes since the last arrival, never counting hours from before the scanning
 * day opened — the clinic was shut then and no console was expected to send.
 */
export function silenceMinutes(signal: ModalitySignal, now: Date, dayStart: Date): number {
  const lastArrival = signal.lastArrivalAt ? signal.lastArrivalAt.getTime() : 0;
  const reference = Math.max(lastArrival, dayStart.getTime());
  return Math.max(0, Math.floor((now.getTime() - reference) / 60_000));
}

/**
 * How long an open episode ran, measured the way it was opened: the anchor holds
 * the instant the modality last sent something, so the length does not depend on
 * when the alert happened to be written.
 */
export function episodeLengthMinutes(
  open: OpenEpisode,
  signal: ModalitySignal,
  now: Date,
  dayStart: Date,
): number {
  const raw = open.anchor.startsWith("arr:")
    ? open.anchor.slice(4)
    : open.anchor.startsWith("day:")
      ? open.anchor.slice(4)
      : "";
  const started = raw ? new Date(raw) : null;
  if (!started || Number.isNaN(started.getTime())) return silenceMinutes(signal, now, dayStart);
  const ended = signal.lastArrivalAt ?? now;
  return Math.max(0, Math.floor((ended.getTime() - started.getTime()) / 60_000));
}

export function planArrivalWatch(
  signals: ModalitySignal[],
  state: ArrivalWatchState,
  opts: { graceMinutes: number; minOwed: number; now: Date; dayStart: Date },
): SilencePlan {
  const { graceMinutes, minOwed, now, dayStart } = opts;
  const fire: SilenceFiring[] = [];
  const recover: SilenceRecovery[] = [];
  const next: ArrivalWatchState = { ...state };

  for (const signal of signals) {
    const anchor = episodeAnchor(signal, dayStart);
    const minutes = silenceMinutes(signal, now, dayStart);
    const silent = signal.owedSinceSilence >= minOwed && minutes >= graceMinutes;
    const open = state[signal.modality];

    if (silent && (!open || open.anchor !== anchor)) {
      fire.push({
        modality: signal.modality,
        minutes,
        stuck: signal.stuck,
        owedSinceSilence: signal.owedSinceSilence,
        lastArrivalAt: signal.lastArrivalAt,
        anchor,
      });
      next[signal.modality] = { anchor, alertedAt: now.toISOString() };
      continue;
    }

    if (!silent && open) {
      // A different anchor means a study actually landed, which is the recovery
      // the owner was promised. The same anchor with less debt means the backlog
      // went away behind the scenes — say so, rather than claiming a film arrived.
      const arrived = open.anchor !== anchor;
      delete next[signal.modality];
      recover.push({
        modality: signal.modality,
        minutes: arrived ? episodeLengthMinutes(open, signal, now, dayStart) : null,
        lastArrivalAt: signal.lastArrivalAt,
        reason: arrived ? "arrived" : "cleared",
      });
    }
    // silent && open.anchor === anchor: already reported, and still true. Say nothing.
  }

  return { fire, recover, state: next };
}

/** Settings hygiene: an empty or absurd grace value must not silence the watch. */
export function resolveGraceMinutes(raw: string | null | undefined): number {
  const n = Number.parseInt((raw ?? "").trim(), 10);
  if (!Number.isFinite(n) || n <= 0) return ARRIVAL_WATCH_DEFAULT_GRACE_MINUTES;
  return Math.min(ARRIVAL_WATCH_MAX_GRACE_MINUTES, Math.max(ARRIVAL_WATCH_MIN_GRACE_MINUTES, n));
}

export function resolveMinOwed(raw: string | null | undefined): number {
  const n = Number.parseInt((raw ?? "").trim(), 10);
  if (!Number.isFinite(n) || n <= 0) return ARRIVAL_WATCH_DEFAULT_MIN_OWED;
  return Math.min(
    ARRIVAL_WATCH_MAX_OWED_CEILING,
    Math.max(ARRIVAL_WATCH_MIN_OWED_FLOOR, n),
  );
}
