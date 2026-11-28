/**
 * The shipped-library contradiction census. Every Quick Select tile, report
 * format and snippet macro (default expansion) is swept through the live
 * contradiction rules, because a shipped text that arms a contradiction on its
 * own is a false positive the radiologist meets on every press of that tile —
 * the Fazekas class. Measured 2026-11-28 over 175 tiles / 62 formats / 21
 * snippets: 8 Q124 hits, 7 of them vocabulary false positives fixed in
 * @workspace/report-quality (see shippedFormatVocabulary.test.ts there).
 *
 * The ONE allowed hit below is not a vocabulary problem: the LS-spine screening
 * format says "No significant spinal canal stenosis" beside "Mild to moderate
 * canal stenosis" — one fact described twice with a genuine tension a review
 * should clear. "Significant" grades magnitude, it does not pick out a subset,
 * so the rule is right to report it and the format's prose is what owes the
 * edit. The allowlist is exact (source + id + rule) and is asserted to STILL
 * FIRE, so it cannot rot into a blanket exemption: if the format is reworded or
 * the rule changes, this test fails and the entry must be re-justified.
 */
import { describe, expect, it } from "vitest";
import {
  findingsImpressionContradictions,
  lateralityContradictions,
  withinSectionContradictions,
} from "@workspace/report-quality";
import { DEFAULT_QUICK_SELECT_TILES } from "./quick-select-library";
import { DEFAULT_REPORT_FORMATS } from "./report-formats-library";
import { DEFAULT_SNIPPET_MACROS } from "./snippet-macros-library";
import { expandMacro } from "./types";

type Hit = { source: string; id: string; rule: string; message: string };

const ALLOWED: ReadonlyArray<{ source: string; id: string; rule: string }> = [
  { source: "format-self", id: "MRI LS Spine + Whole Spine Screening", rule: "Q124" },
];

describe("shipped library contradiction census", () => {
  it("every shipped text is quiet on its own except the one named genuine tension", () => {
    const hits: Hit[] = [];
    const push = (source: string, id: string, cs: { ruleId: string; message: string }[]) => {
      for (const c of cs) hits.push({ source, id, rule: c.ruleId, message: c.message });
    };

    for (const t of DEFAULT_QUICK_SELECT_TILES) {
      const label = `${t.field}/${t.label}`;
      if (t.field === "impression") {
        push("tile-self", label, withinSectionContradictions("", t.sentence));
      } else {
        push("tile-self", label, withinSectionContradictions(t.sentence, ""));
      }
      if (t.impressionSentence && t.field !== "impression") {
        push("tile-pair-fi", label, findingsImpressionContradictions(t.sentence, t.impressionSentence));
        push("tile-pair-lat", label, lateralityContradictions(t.sentence, t.impressionSentence));
        push("tile-pair-within", label, withinSectionContradictions(t.sentence, t.impressionSentence));
      }
    }

    for (const f of DEFAULT_REPORT_FORMATS) {
      push("format-self", f.name, withinSectionContradictions(f.findings ?? "", f.impression ?? ""));
      push("format-pair-fi", f.name, findingsImpressionContradictions(f.findings ?? "", f.impression ?? ""));
      push("format-pair-lat", f.name, lateralityContradictions(f.findings ?? "", f.impression ?? ""));
    }

    for (const m of DEFAULT_SNIPPET_MACROS) {
      push("snippet-default", m.trigger, withinSectionContradictions(expandMacro(m, {}), ""));
    }

    // Non-degenerate: the sweep must actually have read the libraries.
    expect(DEFAULT_QUICK_SELECT_TILES.length).toBeGreaterThan(100);
    expect(DEFAULT_REPORT_FORMATS.length).toBeGreaterThan(50);
    expect(DEFAULT_SNIPPET_MACROS.length).toBeGreaterThan(10);

    const unexpected = hits.filter(
      (h) => !ALLOWED.some((a) => a.source === h.source && a.id === h.id && a.rule === h.rule),
    );
    expect(
      unexpected,
      unexpected.map((h) => `${h.source} [${h.id}] ${h.rule}: ${h.message}`).join("\n"),
    ).toEqual([]);

    // Every allowed entry must still fire — an exemption for a hit that no
    // longer exists is a stale allowlist, not a justification.
    for (const a of ALLOWED) {
      expect(
        hits.some((h) => h.source === a.source && h.id === a.id && h.rule === a.rule),
        `allowed hit no longer fires: ${a.source} [${a.id}] ${a.rule} — remove the entry`,
      ).toBe(true);
    }
  });
});