/**
 * Pure half of the restore-verify cadence: the rules that decide WHEN a restore proof is due,
 * with no database, no clock of its own and no email — same split as
 * `pacs/mwlWorklistRetentionPure.ts`.
 *
 * The numbers these rules hold were measured on the NAS 2026-11-23: the four enabled backup jobs
 * fire at 02:00 (FULL), 02:15 (DB), 03:30 (DB) and 03:45 (CONFIG), their dumps take 3 s to 18.6
 * min, and the hardcoded weekly verify minute was 03:30 — the same minute as a pg_dump. A verify
 * that lands inside that window competes with the very artifact it is about to restore, so every
 * preset here sits at 04:30: after the nightly window has closed, hours before the clinic opens.
 */
import {
  describeSchedule,
  lastOccurrence,
  nextOccurrence,
  parseCronFields,
  toCronExpression,
} from "./backupSchedule";

export const RESTORE_VERIFY_SCHEDULE_KEY = "restore_verify_schedule";
export const RESTORE_VERIFY_SCHEDULE_CATEGORY = "backup";
/** The setting an untouched install runs on. */
export const RESTORE_VERIFY_SCHEDULE_DEFAULT = "DAILY";
/** The only keyword that means "never on my own". */
export const RESTORE_VERIFY_OFF = "OFF";

/**
 * Keyword → cron. Deliberately NOT `KEYWORD_SCHEDULES`: those keywords all mean 02:00, which is
 * inside the backup window above, and the backup scheduler's meaning is not this file's to change.
 */
export const RESTORE_VERIFY_PRESET_CRON: Readonly<Record<string, string>> = {
  DAILY: "30 4 * * *",
  WEEKLY: "30 4 * * 1",
};

/** What the admin page offers. Any cron this file can parse is also accepted, so a hand-set
 *  expression keeps working the way `backup_jobs.schedule` does. */
export const RESTORE_VERIFY_SCHEDULE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "DAILY", label: "Every day at 04:30 (after the nightly backups)" },
  { value: "WEEKLY", label: "Weekly, Monday 04:30" },
  { value: RESTORE_VERIFY_OFF, label: "Off — verify only when I click Verify Backup" },
];

/**
 * Reduce a stored setting to something the scheduler can honour.
 *
 * Unreadable input returns `fallback`, never OFF: a blank text box or a typo must not silently
 * stop the clinic's only restore proof. OFF is honoured only as the exact word, because switching
 * the check off is a decision rather than a mistype. A valid cron expression is honoured verbatim,
 * which is what lets an operator pick a slot the presets do not offer without a deploy.
 */
export function normalizeRestoreVerifySchedule(
  raw: unknown,
  fallback: string = RESTORE_VERIFY_SCHEDULE_DEFAULT,
): string {
  const text = typeof raw === "string" ? raw.trim().toUpperCase() : "";
  if (!text) return fallback;
  if (text === RESTORE_VERIFY_OFF) return RESTORE_VERIFY_OFF;
  if (RESTORE_VERIFY_PRESET_CRON[text]) return text;
  const expression = toCronExpression(text);
  if (expression && parseCronFields(expression)) return text;
  return fallback;
}

/** The cron this schedule runs on, or null when it is switched off. */
export function restoreVerifyCronText(schedule: string): string | null {
  if (schedule === RESTORE_VERIFY_OFF) return null;
  return RESTORE_VERIFY_PRESET_CRON[schedule] ?? toCronExpression(schedule);
}

/** The words an operator reads instead of a cron expression. */
export function describeRestoreVerifyCadence(schedule: string): string {
  if (schedule === RESTORE_VERIFY_OFF) return "Off — only when Verify Backup is clicked";
  const cron = restoreVerifyCronText(schedule);
  return describeSchedule(cron) ?? `Cron ${cron}`;
}

export function nextRestoreVerifyOccurrence(schedule: string, after: Date): Date | null {
  const cron = restoreVerifyCronText(schedule);
  if (!cron) return null;
  const fields = parseCronFields(cron);
  return fields ? nextOccurrence(fields, after) : null;
}

/**
 * How old a proof has to be before the dashboard stops calling it current.
 *
 * One missed occurrence plus half again, so a daily check warns at 36 h while a weekly one keeps
 * the 7-day window this dashboard has always used. Never looser than 7 days — that would let a
 * raised cadence look worse than it is — and never tighter than 36 h, which would warn on a
 * perfectly healthy nightly run.
 */
export function restoreVerifyStaleHours(schedule: string, now: Date = new Date()): number {
  const CLAMP_MIN_HOURS = 36;
  const CLAMP_MAX_HOURS = 7 * 24;
  const cron = restoreVerifyCronText(schedule);
  if (!cron) return CLAMP_MAX_HOURS;
  const fields = parseCronFields(cron);
  if (!fields) return CLAMP_MAX_HOURS;
  const previous = lastOccurrence(fields, now);
  if (!previous) return CLAMP_MAX_HOURS;
  const upcoming = nextOccurrence(fields, previous);
  if (!upcoming) return CLAMP_MAX_HOURS;
  const intervalHours = (upcoming.getTime() - previous.getTime()) / 3_600_000;
  return Math.min(CLAMP_MAX_HOURS, Math.max(CLAMP_MIN_HOURS, Math.round(intervalHours * 1.5)));
}
