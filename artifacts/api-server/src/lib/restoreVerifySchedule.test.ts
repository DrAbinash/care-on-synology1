/**
 * The verify cadence as an admin setting — the rules that decide WHEN a restore proof is due,
 * without a database.
 *
 * The numbers these tests hold are the ones measured on the NAS 2026-11-23: the four enabled
 * backup jobs fire at 02:00 / 02:15 / 03:30 / 03:45, their dumps take 3 s to 18.6 min, and the
 * hardcoded weekly verify minute was 03:30 — the same minute as a pg_dump. A verify preset that
 * lands inside that window competes with the very artifact it is about to restore.
 */
import { describe, expect, it } from "vitest";
import {
  RESTORE_VERIFY_OFF,
  RESTORE_VERIFY_PRESET_CRON,
  RESTORE_VERIFY_SCHEDULE_DEFAULT,
  RESTORE_VERIFY_SCHEDULE_OPTIONS,
  describeRestoreVerifyCadence,
  nextRestoreVerifyOccurrence,
  normalizeRestoreVerifySchedule,
  restoreVerifyCronText,
  restoreVerifyStaleHours,
} from "./restoreVerifySchedulePure";
import { KEYWORD_SCHEDULES } from "./backupSchedule";

describe("the verify presets sit outside the nightly backup window", () => {
  it("does not reuse the backup scheduler's keywords, which all mean 02:00", () => {
    // Both DAILY keywords would be legal cron; only the verify one may sit after the backups.
    expect(KEYWORD_SCHEDULES.DAILY).toBe("0 2 * * *");
    expect(RESTORE_VERIFY_PRESET_CRON.DAILY).not.toBe(KEYWORD_SCHEDULES.DAILY);
    expect(RESTORE_VERIFY_PRESET_CRON.WEEKLY).not.toBe(KEYWORD_SCHEDULES.WEEKLY);
  });

  it.each(Object.entries(RESTORE_VERIFY_PRESET_CRON))("%s fires at or after 04:00", (_name, cron) => {
    const hour = Number(cron.split(/\s+/)[1]);
    expect(hour).toBeGreaterThanOrEqual(4);
  });

  it("is not the 03:30 minute the old hardcoded schedule used", () => {
    // 03:30 was backup job #3's own minute on the live NAS.
    for (const cron of Object.values(RESTORE_VERIFY_PRESET_CRON)) {
      expect(cron).not.toBe("30 3 * * 1");
    }
  });
});

describe("normalizeRestoreVerifySchedule", () => {
  it("honours the exact word OFF and nothing that merely looks like it", () => {
    expect(normalizeRestoreVerifySchedule("OFF")).toBe(RESTORE_VERIFY_OFF);
    expect(normalizeRestoreVerifySchedule(" off ")).toBe(RESTORE_VERIFY_OFF);
    // A blank box must not stop the clinic's only restore proof.
    expect(normalizeRestoreVerifySchedule("")).toBe(RESTORE_VERIFY_SCHEDULE_DEFAULT);
    expect(normalizeRestoreVerifySchedule(null)).toBe(RESTORE_VERIFY_SCHEDULE_DEFAULT);
    expect(normalizeRestoreVerifySchedule(undefined)).toBe(RESTORE_VERIFY_SCHEDULE_DEFAULT);
  });

  it("reduces nonsense to the default rather than to never", () => {
    expect(normalizeRestoreVerifySchedule("yes please")).toBe(RESTORE_VERIFY_SCHEDULE_DEFAULT);
    expect(normalizeRestoreVerifySchedule("MONTHLY")).toBe(RESTORE_VERIFY_SCHEDULE_DEFAULT);
    expect(normalizeRestoreVerifySchedule("0 4 * *")).toBe(RESTORE_VERIFY_SCHEDULE_DEFAULT);
  });

  it("accepts a real cron expression so an operator is not limited to the presets", () => {
    expect(normalizeRestoreVerifySchedule("15 5 * * 2,4")).toBe("15 5 * * 2,4");
    expect(restoreVerifyCronText("15 5 * * 2,4")).toBe("15 5 * * 2,4");
  });
});

describe("describeRestoreVerifyCadence", () => {
  it("states each option the way the page lists it", () => {
    expect(describeRestoreVerifyCadence("DAILY")).toBe("Daily at 04:30");
    expect(describeRestoreVerifyCadence("WEEKLY")).toBe("Weekly on Monday at 04:30");
    expect(describeRestoreVerifyCadence(RESTORE_VERIFY_OFF)).toMatch(/^Off/);
  });

  it("describes every option it offers", () => {
    for (const option of RESTORE_VERIFY_SCHEDULE_OPTIONS) {
      expect(describeRestoreVerifyCadence(option.value)).not.toBe(option.value);
    }
  });
});

describe("nextRestoreVerifyOccurrence", () => {
  const now = new Date(2026, 10, 23, 9, 0, 0); // Monday 09:00, local

  it("gives the next 04:30 for DAILY and the next Monday 04:30 for WEEKLY", () => {
    const daily = nextRestoreVerifyOccurrence("DAILY", now)!;
    expect(daily.getHours()).toBe(4);
    expect(daily.getMinutes()).toBe(30);
    expect(daily.getDate()).toBe(24);

    const weekly = nextRestoreVerifyOccurrence("WEEKLY", now)!;
    expect(weekly.getDay()).toBe(1);
    expect(weekly.getDate()).toBe(30);
    expect(weekly.getHours()).toBe(4);
  });

  it("has no occurrence at all when switched off", () => {
    expect(nextRestoreVerifyOccurrence(RESTORE_VERIFY_OFF, now)).toBeNull();
  });
});

describe("restoreVerifyStaleHours", () => {
  const now = new Date(2026, 10, 23, 9, 0, 0);

  it("warns one missed occurrence plus half again", () => {
    expect(restoreVerifyStaleHours("DAILY", now)).toBe(36);
  });

  it("keeps the 7-day window the dashboard has always used for weekly and slower", () => {
    expect(restoreVerifyStaleHours("WEEKLY", now)).toBe(7 * 24);
    expect(restoreVerifyStaleHours("0 4 1 * *", now)).toBe(7 * 24);
    expect(restoreVerifyStaleHours(RESTORE_VERIFY_OFF, now)).toBe(7 * 24);
  });

  it("never gets tighter than 36h, so a fast cadence does not warn on a healthy night", () => {
    expect(restoreVerifyStaleHours("*/30 * * * *", now)).toBe(36);
  });
});
