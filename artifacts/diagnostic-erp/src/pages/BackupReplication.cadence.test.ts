/**
 * The restore-proof cadence is a setting, so the browser must not keep its own copy of the rules.
 *
 * The failure this pins is the ordinary one: a select whose option list is typed out again in the
 * front end. The scheduler would go on honouring `lib/restoreVerifySchedulePure.ts` while the page
 * offered whatever was written here, and the two would disagree silently. So the options come down
 * in the payload, and this test reads both sides to prove neither side grew a second list.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const page = readFileSync(join(HERE, "BackupReplication.tsx"), "utf8");
const route = readFileSync(join(HERE, "..", "..", "..", "api-server", "src", "routes", "backupReplication.ts"), "utf8");
const apiCron = readFileSync(join(HERE, "..", "..", "..", "api-server", "src", "cron.ts"), "utf8");

describe("restore-proof cadence control", () => {
  it("renders the choices the server offered instead of a second list", () => {
    expect(page).toContain("scheduleOptions");
    expect(page).toMatch(/status\.restoreVerification\.scheduleOptions\.map/);
    // The words the scheduler uses — if they were retyped here, a preset change would show up as a
    // label the server no longer honours.
    expect(page).not.toContain("Every day at 04:30");
    expect(page).not.toContain("Weekly, Monday 04:30");
  });

  it("writes through the audited settings endpoint, not a bespoke route", () => {
    expect(page).toContain('api.post("/api/radiology/pacs-settings"');
    expect(page).toContain('key: "restore_verify_schedule"');
    expect(page).toContain('category: "backup"');
    // POST /pacs-settings records oldValue/newValue/changedBy; a new route would have to re-add that.
    expect(page).toContain('reason: "Restore-proof cadence changed on the Backup & Replication page"');
  });

  it("sends the options and the next occurrence down with the proof", () => {
    expect(route).toContain("scheduleOptions: RESTORE_VERIFY_SCHEDULE_OPTIONS");
    expect(route).toContain("restoreVerifyCadenceState()");
    expect(apiCron).toContain("cron.schedule(\"* * * * *\"");
    expect(apiCron).toContain("fireRestoreVerificationTick()");
  });

  it("says what the proof next runs, so a change is visible without waiting for it", () => {
    expect(page).toContain("nextRunAt");
    expect(page).toContain("cadenceLabel");
    // The times on this page are read in the server's zone on purpose; a cadence rendered in the
    // browser's zone would claim the proof fires three and a half hours before it does.
    expect(page).toMatch(/fmtDateTime\(new Date\(status\.restoreVerification\.nextRunAt\)\)/);
  });
});
