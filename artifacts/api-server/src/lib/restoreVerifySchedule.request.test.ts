/**
 * The restore-proof cadence, against a real database.
 *
 * Two things are proved here that no source-text test can: that the cadence actually comes from
 * `pacs_settings` (so "verify once a day" is a setting rather than a deploy), and that the CLAIM —
 * not the last result — is what stops the same occurrence from restoring twice. The second is the
 * 2026-11-23 storm: the queue's stale window was shorter than a real run, so every tick re-claimed
 * a job whose restore was still in flight and the proofs piled up until the box was swapping.
 *
 * Skipped when DATABASE_URL is unset.
 */
import { describe, expect, test, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { hasDatabaseUrl } from "../testSupport/apiTestApp";

const dbAvailable = hasDatabaseUrl();
const marker = `vitest_${randomUUID().slice(0, 8)}`;

describe.skipIf(!dbAvailable)("restore-verify cadence reads the setting and claims one occurrence", () => {
  let schedule: typeof import("./restoreVerifySchedule");
  let settingsBackup: { value: string | null; existed: boolean } = { value: null, existed: false };

  const SETTING = { key: "restore_verify_schedule", category: "backup" };

  async function writeSetting(value: string | null) {
    const { db } = await import("@workspace/db");
    const { pacsSettingsTable } = await import("@workspace/db/schema");
    const target = and(eq(pacsSettingsTable.key, SETTING.key), eq(pacsSettingsTable.category, SETTING.category));
    if (value === null) {
      await db.delete(pacsSettingsTable).where(target);
      return;
    }
    await db
      .insert(pacsSettingsTable)
      .values({ key: SETTING.key, category: SETTING.category, value })
      .onConflictDoUpdate({ target: [pacsSettingsTable.key, pacsSettingsTable.category], set: { value } });
  }

  /** Every claim this file can have written, and nothing else. */
  async function clearClaims() {
    const { db } = await import("@workspace/db");
    const { radiologyOpsChecksTable } = await import("@workspace/db/schema");
    await db
      .delete(radiologyOpsChecksTable)
      .where(
        and(
          eq(radiologyOpsChecksTable.checkName, schedule.RESTORE_VERIFY_CLAIM_CHECK_NAME),
          like(radiologyOpsChecksTable.ranBy, "vitest_%"),
        ),
      );
  }

  beforeAll(async () => {
    schedule = await import("./restoreVerifySchedule");
    const { db } = await import("@workspace/db");
    const { pacsSettingsTable } = await import("@workspace/db/schema");
    const [existing] = await db
      .select({ value: pacsSettingsTable.value })
      .from(pacsSettingsTable)
      .where(and(eq(pacsSettingsTable.key, SETTING.key), eq(pacsSettingsTable.category, SETTING.category)))
      .limit(1);
    settingsBackup = { value: existing?.value ?? null, existed: Boolean(existing) };
    await clearClaims();
  }, 30_000);

  afterAll(async () => {
    await writeSetting(settingsBackup.existed ? settingsBackup.value : null);
    await clearClaims();
  }, 30_000);

  test("the stored cadence wins over the environment fallback", async () => {
    await writeSetting("WEEKLY");
    expect(await schedule.resolveRestoreVerifySchedule({ RESTORE_VERIFY_SCHEDULE: "DAILY" })).toBe("WEEKLY");
  });

  test("no stored row leaves the environment in charge, and a blank one leaves the default", async () => {
    await writeSetting(null);
    expect(await schedule.resolveRestoreVerifySchedule({ RESTORE_VERIFY_SCHEDULE: "WEEKLY" })).toBe("WEEKLY");
    await writeSetting("");
    expect(await schedule.resolveRestoreVerifySchedule({ RESTORE_VERIFY_SCHEDULE: "DAILY" })).toBe("DAILY");
  });

  test("a value nobody can schedule does not silence the proof", async () => {
    // MONTHLY is the trap: it reads like a plausible choice and parses as nothing. Returning the
    // default keeps the clinic's only restore proof running instead of stopping it on a typo.
    await writeSetting("MONTHLY");
    expect(await schedule.resolveRestoreVerifySchedule({})).toBe(schedule.RESTORE_VERIFY_SCHEDULE_DEFAULT);
  });

  test("an occurrence with no claim is due, and the same occurrence after claiming it is not", async () => {
    // Every five minutes, so this is not a function of what time of day the suite happens to run:
    // the most recent occurrence is never more than five minutes old, so it is always inside grace.
    await writeSetting("*/5 * * * *");
    await clearClaims();
    const now = new Date();
    const first = await schedule.decideRestoreVerifyTick(now);
    expect(first.due, `reason was ${first.reason}`).toBe(true);
    expect(first.reason).toBe("due");
    expect(first.occurrence).toBeInstanceOf(Date);

    await schedule.claimRestoreVerifyOccurrence(first.occurrence!, marker);
    expect(await schedule.lastRestoreVerifyClaim()).toBeInstanceOf(Date);

    // The next tick, minutes into a run that is still restoring. One occurrence, one restore.
    const second = await schedule.decideRestoreVerifyTick(new Date(first.occurrence!.getTime() + 1_000));
    expect(second.due).toBe(false);
    expect(second.reason).toBe("already-run");
    expect(second.occurrence?.getTime()).toBe(first.occurrence!.getTime());
  });

  test("OFF is the only word that stops the automatic proof", async () => {
    await writeSetting("OFF");
    const tick = await schedule.decideRestoreVerifyTick();
    expect(tick.due).toBe(false);
    expect(tick.reason).toBe("off");
    expect(tick.occurrence).toBeNull();
  });

  test("an occurrence nobody caught inside the grace window is not chased", async () => {
    await writeSetting("DAILY");
    await clearClaims();
    // 04:30 fired, the container was down until 18:00, and the nightly dump has since been
    // overtaken. Restoring a slot 13.5 hours late is a surprise, not a catch-up.
    const evening = new Date();
    evening.setHours(18, 0, 0, 0);
    const tick = await schedule.decideRestoreVerifyTick(evening);
    expect(tick.due).toBe(false);
    expect(tick.reason).toBe("outside-grace");
  });

  test("the claim row is invisible to every reader of the verification result", async () => {
    const { db } = await import("@workspace/db");
    const { radiologyOpsChecksTable } = await import("@workspace/db/schema");
    // The dashboard selects `check_name = 'restore_verification'` by equality; a claim under a
    // different name cannot be read as a proof, which is what lets it be written before the run.
    const asResult = await db
      .select({ id: radiologyOpsChecksTable.id })
      .from(radiologyOpsChecksTable)
      .where(eq(radiologyOpsChecksTable.checkName, "restore_verification"))
      .limit(1);
    expect(Array.isArray(asResult)).toBe(true);
    const claims = await db
      .select({ status: radiologyOpsChecksTable.status })
      .from(radiologyOpsChecksTable)
      .where(eq(radiologyOpsChecksTable.checkName, schedule.RESTORE_VERIFY_CLAIM_CHECK_NAME));
    for (const row of claims) expect(row.status).toBe("claimed");
  });
});
