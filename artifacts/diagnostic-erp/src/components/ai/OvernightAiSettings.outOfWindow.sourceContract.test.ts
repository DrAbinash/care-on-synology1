/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * "Out of window" is the number that tells an operator why a due job will never be
 * drafted even after they press Release all. It only works if the field the panel
 * reads is the field the server counts and returns — a badge wired to a key nobody
 * writes renders `0/0` and actively reassures. The ERP has no DOM test environment,
 * so this binds the three ends of that wire instead.
 */
describe("overnight out-of-window surface (source contract)", () => {
  const component = readFileSync(join(__dirname, "OvernightAiSettings.tsx"), "utf8");
  const apiSrc = join(__dirname, "..", "..", "..", "..", "api-server", "src");
  const counts = readFileSync(join(apiSrc, "lib", "ai", "legacyBacklogHold.ts"), "utf8");
  const routes = readFileSync(join(apiSrc, "routes", "aiClinical.ts"), "utf8");

  it("shows the count for both pending and retrying, from the fields the server returns", () => {
    const badge = component.match(/data-testid="out-of-window-count">([\s\S]*?)<\/div>/)?.[1] ?? "";
    expect(badge).toMatch(/Out of window:/);
    expect(badge).toContain("legacy.outOfWindowPending");
    expect(badge).toContain("legacy.outOfWindowRetrying");
    // The same keys must exist on the producer, or the badge reads 0/0 forever.
    expect(counts).toMatch(/outOfWindowPending: number;/);
    expect(counts).toMatch(/outOfWindowRetrying: number;/);
    expect(counts).toMatch(/outOfWindowPending: row\?\.out_of_window_pending/);
    expect(routes).toMatch(/legacyBacklog: c\.legacy/);
  });

  it("explains that Release all does NOT widen the window", () => {
    const note = component.match(/data-testid="out-of-window-note">([\s\S]*?)<\/p>/)?.[1] ?? "";
    expect(note).toMatch(/outside the Study age window/i);
    expect(note).toMatch(/Release all legacy backlog/, "must name the button an operator will reach for");
    expect(note).toMatch(/clears the\s*\n?\s*cutover hold only/i);
    expect(note).toMatch(/Widen the window/i);
    expect(
      component,
      "the note must appear only while jobs are actually excluded, not as standing noise",
    ).toMatch(
      /Number\(legacy\.outOfWindowPending \?\? 0\) \+ Number\(legacy\.outOfWindowRetrying \?\? 0\) > 0 \? \(\s*\n?\s*<p[\s\S]{0,80}out-of-window-note/,
    );
  });

  it("counts what stays excluded inside the release_all confirmation", () => {
    // A static warning would have said "everything becomes claimable" while the drain
    // silently refused 2,472 of them — the number has to come from the same counts.
    expect(component).toMatch(/const excluded = Number\(legacy\.outOfWindowPending \?\? 0\)/);
    // Anchored on this button's own opening words: the panel has several confirms, and
    // an unanched match silently reads a different one.
    const confirm = component.match(/window\.confirm\(\s*`(Release ALL legacy backlog[\s\S]*?)`/)?.[1] ?? "";
    expect(confirm, "no release_all confirmation text was found").not.toBe("");
    expect(confirm).toMatch(/only those inside the Study age window/i);
    expect(confirm).toContain("${String(excluded)}");
    expect(confirm).toMatch(/stay unreleased/i);
  });

  it("names the window the worker status was decided under", () => {
    const diag = component.match(/data-testid="diagnostics-out-of-window">([\s\S]*?)<\/span>/)?.[1] ?? "";
    expect(diag).toContain("diagnostics.outOfWindowPending");
    expect(diag).toContain("diagnostics.outOfWindowRetrying");
    expect(routes).toMatch(/studyAgeWindow: c\.claimWindow\.window/);
    expect(component).toMatch(/OUT_OF_WINDOW/);
  });
});
