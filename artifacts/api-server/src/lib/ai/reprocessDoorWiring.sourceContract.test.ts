/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * `selectReprocessAdmissions` is fully unit-tested, so the remaining risk is not the
 * rule — it is the weekly sweep going back to enqueueing every manifest row it read.
 * That wiring cannot be covered by a local behaviour test: `runScheduledReprocessing`
 * needs the master flag on, manifest rows and a resolvable study, and it enqueues
 * real jobs. These pins fail if the door is stepped around again.
 */
describe("reprocess door wiring (source contract)", () => {
  const service = readFileSync(join(__dirname, "schedulerService.ts"), "utf8");
  const cron = readFileSync(join(__dirname, "..", "..", "cron.ts"), "utf8");

  function reprocessBody(src: string) {
    const start = src.indexOf("export async function runScheduledReprocessing");
    expect(start, "runScheduledReprocessing is gone").toBeGreaterThan(-1);
    // The return type opens a multi-line `Promise<{…}>`, so the first line-initial `}`
    // is the type's own brace, not the end of the function. The next top-level doc
    // comment is.
    const end = src.indexOf("\n/**", start);
    expect(end, "no top-level block follows runScheduledReprocessing").toBeGreaterThan(start);
    return src.slice(start, end);
  }

  it("asks the door which studies may be re-enqueued, and loops over its answer", () => {
    const body = reprocessBody(service);
    expect(body).toMatch(/selectReprocessAdmissions\(rows, \{/);
    expect(body).toContain("window: cfg.studyAgeWindow");
    expect(body).toMatch(/for \(const uid of uids\) \{/);
    expect(body, "iterating rows again would re-open the bulk-retry hole").not.toMatch(/for \(const r of rows\) \{/);
  });

  it("reports what the window refused instead of calling it a stalled worker", () => {
    expect(service).toMatch(/skippedWindow: number;/);
    expect(cron).toMatch(/r\.skippedWindow/);
    expect(cron).toMatch(/outside it not re-enqueued/);
  });
});
