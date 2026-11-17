/**
 * The conservation advisory has one audience: the radiologist, in the review row, before Apply.
 *
 * `unrepresentedSelectedObservations` (api-server `validateOutput.ts`) names a selected finding the
 * draft stops mentioning — the C3 half of this PR, and the only machine that can see a dropped
 * finding on a whole-report draft. It emits a string. Everything before this file proved the string
 * is produced; nothing proved it is *seen*: the panel that prints `job.validation.warnings` had no
 * test of its own, which is exactly how a payload field that never reaches the screen survives
 * review. So these tests call the real component (the house style in this folder: hooks mocked, the
 * element tree walked) and assert the advisory lands in the amber box, that the box's own
 * twelve-warning incident is covered — a capped list must count what it does not show — and that a
 * clean draft does not train the eye on an empty alarm.
 *
 * The strings are the clinic's own synthetic wording. None of it is a patient.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (value: unknown) => [typeof value === "function" ? value() : value, vi.fn()],
  useMemo: (factory: () => unknown) => factory(),
  useCallback: (callback: unknown) => callback,
  useEffect: vi.fn(),
}));

import { ReportComposerAssistant } from "./ReportComposerAssistant";
import type { ComposeJobView } from "@/lib/reportComposer/types";

/** The advisory exactly as `validateOutput.ts:2537` composes it. */
const ADVISORY =
  "Selected findings that are not in this draft: L4-L5 disc bulge. Check nothing was left out " +
  "— a finding the report stops mentioning is not a finding that went away.";

function jobWithValidation(validation: Record<string, unknown>): ComposeJobView {
  return {
    id: 7,
    status: "READY",
    model: "qwen3:14b",
    sources: { "quick-findings": "4" },
    draft: { findings: "Lumbar spine normal alignment.", impression: "Normal study." },
    validation: { ok: true, warnings: [], ...validation },
  } as unknown as ComposeJobView;
}

function props(over: Record<string, unknown> = {}) {
  return {
    job: null,
    busy: false,
    reviewOpen: true,
    showAiChanges: false,
    isFinalized: false,
    aiMode: "TEXT_ONLY",
    onAiModeChange: () => {},
    primaryRegionLabel: "LS Spine",
    selectedKeyImageCount: 0,
    imageConsentConfirmed: false,
    onImageConsentChange: () => {},
    cloudVisionPossible: false,
    inputPreview: null,
    onPreview: () => {},
    onCompose: () => {},
    onImpression: () => {},
    onToggleReview: () => {},
    onToggleShowChanges: () => {},
    onAcceptChange: () => {},
    onRejectChange: () => {},
    onAcceptAll: () => {},
    onRejectAll: () => {},
    onApply: () => {},
    onDiscard: () => {},
    onRegenerate: () => {},
    microInstruction: "",
    onMicroInstructionChange: () => {},
    onMicroSubmit: () => {},
    ...over,
  } as unknown as Parameters<typeof ReportComposerAssistant>[0];
}

/** All text nodes under the element with this data-testid, joined. */
function textOfTestId(node: unknown, testId: string): string | undefined {
  if (Array.isArray(node)) {
    for (const n of node) {
      const found = textOfTestId(n, testId);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (!node || typeof node !== "object") return undefined;
  const el = node as { props?: Record<string, unknown> };
  const propsOf = el.props ?? {};
  if (propsOf["data-testid"] === testId) return joinText(propsOf["children"]);
  return textOfTestId(propsOf["children"], testId);
}

function joinText(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(joinText).join("");
  const el = node as { props?: { children?: unknown } };
  return joinText(el.props?.children);
}

/** Every rendered warning, in the order the panel prints them. */
function warningItems(node: unknown): string[] {
  const out: string[] = [];
  const walk = (n: unknown): void => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== "object") return;
    const el = n as { props?: Record<string, unknown> };
    if (el.props?.["data-testid"] === "ai-validation-warning-item") {
      out.push(joinText(el.props["children"]));
    }
    walk(el.props?.["children"]);
  };
  walk(node);
  return out;
}

beforeEach(() => {
  vi.stubGlobal("React", React);
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("the review row shows what a whole-report draft left out", () => {
  it("prints the conservation advisory verbatim in the warnings box", () => {
    const tree = ReportComposerAssistant(
      props({ job: jobWithValidation({ warnings: [ADVISORY] }) }),
    );
    const box = textOfTestId(tree, "ai-validation-warnings");
    expect(box, "the amber box must exist when the draft dropped a selected finding").toBeDefined();
    // Verbatim, not paraphrased: the sentence names the finding and says what to do with it, and a
    // rewritten summary is how "a finding the report stops mentioning" becomes a shrug.
    expect(box).toContain("Selected findings that are not in this draft: L4-L5 disc bulge.");
    expect(box).toContain("not a finding that went away");
    expect(warningItems(tree)).toEqual([ADVISORY]);
  });

  it("counts the advisory when the render cap hides it, so a capped list is never a complete review", () => {
    // The panel shows 8 and says so. This is the twelve-warning case measured in Chromium, where
    // four warnings simply were not there and the panel read as a finished review.
    const others = Array.from({ length: 8 }, (_, i) => `Impression mentions ${i + 1} level(s) not described in Findings.`);
    const tree = ReportComposerAssistant(
      props({ job: jobWithValidation({ warnings: [...others, ADVISORY] }) }),
    );
    const heading = textOfTestId(tree, "ai-validation-warnings-heading");
    expect(heading).toContain("showing 8 of 9");
    const shown = warningItems(tree);
    expect(shown).toHaveLength(8);
    expect(shown, "the advisory may be the one past the cap — then the heading must have counted it").not.toContain(ADVISORY);
    // Nothing is asserted about the advisory being readable here; what is asserted is that the panel
    // cannot claim to be complete while it is not.
    expect(heading).not.toMatch(/all 9 shown/);
  });

  it("shows the advisory with the review row collapsed, so hiding the diff cannot hide the drop", () => {
    // Measured, not assumed: unlike the reference-knowledge line, which lives inside the review
    // block, this box is printed outside it. That is the right way round for a warning — a
    // collapsed diff is a state the radiologist arrives in, not one they have opted into.
    const closed = textOfTestId(
      ReportComposerAssistant(props({ reviewOpen: false, job: jobWithValidation({ warnings: [ADVISORY] }) })),
      "ai-validation-warnings",
    );
    expect(closed).toContain("Selected findings that are not in this draft: L4-L5 disc bulge.");
    const open = textOfTestId(
      ReportComposerAssistant(props({ reviewOpen: true, job: jobWithValidation({ warnings: [ADVISORY] }) })),
      "ai-validation-warnings",
    );
    expect(open).toBe(closed);
  });

  it("prints no box at all for a draft that dropped nothing", () => {
    const tree = ReportComposerAssistant(props({ job: jobWithValidation({ warnings: [] }) })
    );
    expect(textOfTestId(tree, "ai-validation-warnings")).toBeUndefined();
    // …and the same is true when the server recorded no validation at all, which is what an older
    // job row looks like. An empty amber box on every draft is how this warning stops being read.
    const bare = ReportComposerAssistant(props({ job: { ...jobWithValidation({}), validation: undefined } as unknown as ComposeJobView }));
    expect(textOfTestId(bare, "ai-validation-warnings")).toBeUndefined();
  });
});
