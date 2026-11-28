import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The clinic's reporting laptop is 1366x768. Measured live on the synthetic rig
 * (tests/e2e/topbar-clinical-actions-width.spec.ts drives the same numbers), the
 * top bar's clinical-actions cluster was wider than the space the header gives it
 * and the header's ancestor clips at `overflow-x: hidden`:
 *
 *   state         cluster width   right edge   elements past x=1366
 *   idle               1169.59       1393.59   2  (cluster, Save)
 *   listening          1548.25       1620.25   6  (cluster, bar, command row,
 *                                                           transcript, help, Save)
 *   dictation preview  1595.80       1667.80   7  (+ dictation-destinations)
 *   preview at 1600    1595.80       1667.80   2  (cluster, Save)
 *
 * Re-measured 2026-11-28 by writing main's own bytes back over the two components
 * and running the rig against them, so the table above is an artefact
 * (tmp/_47_before.log, one `BEFORE <viewport> <state>` line each), not a
 * recollection; the idle header also scrolled sideways, 1186px of content in a
 * 1158px box.
 *
 * So Save — the button that keeps the report — sat off-screen while the
 * radiologist was dictating, and the live caption they watch to know the
 * microphone is hearing them was off-screen too.
 *
 * These pins are not the proof (a class string cannot prove a pixel), but CI's
 * browser leg runs only tests/e2e/erp-smoke.spec.ts, so without them nothing in
 * the automated suite would notice the four decisions below being reverted.
 *
 * Each was mutation-checked on 2026-11-28: reverting one class string, byte for
 * byte, turned exactly one browser leg and this file red, and the file was then
 * restored by exact hash — cluster `shrink-0` → T2, column `flex-1` → T2, the
 * 4rem slot → T1, and no row `flex-wrap` → T6. The last one only bites below
 * ~950px, because the live caption is the sole shrinkable child and absorbs the
 * squeeze first; T6 reaches the widest real state (a 303px spoken-confirm
 * refusal inside the row) at the laptop's ~150% browser zoom.
 */
// Lives in src/lib, not beside the components: radiologyReportingWorkspace.testids.test.ts
// reads every .ts/.tsx under components/radiology/workspace/, so a `data-testid="voice-bar"`
// literal anywhere in that directory — including inside a test's own regex — joins the
// pinned testid inventory and turns that suite red.
const srcRoot = resolve(import.meta.dirname, "..");
const topBar = readFileSync(resolve(srcRoot, "components/radiology/workspace/WorkspaceTopBar.tsx"), "utf8");
const voiceBar = readFileSync(resolve(srcRoot, "components/radiology/VoiceCommandBar.tsx"), "utf8");

const cluster = topBar.match(/className="([^"]*)"\s+data-testid="clinical-actions-cluster"/)?.[1] ?? "";
const embeddedBar = voiceBar.match(
  /if \(embedded\) \{[\s\S]*?className="([^"]*)"\s+data-testid="voice-bar"/,
)?.[1] ?? "";
const embeddedControls = voiceBar.match(
  /className=\{`flex items-center gap-1 \$\{embedded \? "([^"]*)"/,
)?.[1] ?? "";
const embeddedTranscript = voiceBar.match(
  /italic truncate \$\{embedded \? "([^"]*)"/,
)?.[1] ?? "";

describe("clinical-actions cluster fits the clinic laptop (task #47)", () => {
  // Every subject below comes out of a regex over source text, so an empty
  // capture would make the positive assertions fail but the `not.toContain` ones
  // pass for the wrong reason. Pin the lookups first.
  it("the four class strings are found, so nothing below can pass vacuously", () => {
    expect(cluster).not.toBe("");
    expect(embeddedBar).not.toBe("");
    expect(embeddedControls).not.toBe("");
    expect(embeddedTranscript).not.toBe("");
  });

  it("the cluster wraps its own lines instead of clipping at the header edge", () => {
    expect(cluster).toContain("flex-wrap");
    expect(cluster).toContain("min-w-0");
    // max-w-full is what makes "wrap" reachable: as a `shrink-0` item the cluster
    // was sized by max-content (1169.59px) with nothing upstream to bound it, so
    // no amount of inner wrapping could bring Save back on screen.
    expect(cluster).toContain("max-w-full");
    expect(cluster).not.toContain("shrink-0");
  });

  it("the embedded voice column asks for its content width, so the cluster gives it a line", () => {
    // `flex-1` sets flex-basis:0, which makes the column always "fit" the current
    // line and therefore shrink. Measured with only this word reverted, at 1366
    // while listening, the live caption is 17.75px wide — a whole sentence
    // rendered as "t…". `grow` keeps basis auto so the cluster wraps it instead.
    expect(embeddedBar).toContain("grow");
    expect(embeddedBar).toContain("min-w-0");
    expect(embeddedBar).not.toContain("flex-1");
  });

  it("the embedded control row can wrap when the line really is too narrow", () => {
    expect(embeddedControls).toContain("flex-wrap");
    expect(embeddedControls).toContain("min-w-0");
  });

  it("an empty live-caption slot owns no width", () => {
    // The old `min-w-[4rem]` floor held 64px of nothing at rest, and the idle
    // cluster needed 1169.59px against an 1158px header — 11.59px short. Without
    // the floor the idle row is 1105.59px and stays on one line (header 125px).
    expect(embeddedTranscript).toContain("min-w-0");
    expect(embeddedTranscript).not.toContain("min-w-[4rem]");
  });
});
