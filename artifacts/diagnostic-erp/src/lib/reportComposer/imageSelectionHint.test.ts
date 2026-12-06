/**
 * Stage 2 (b) — an empty image selection has to say WHY, and WHERE to fix it.
 *
 * The assistant used to render one number ("AI-selected images: 0") and grey out the
 * image radio with no reason attached. A zero there means two entirely different
 * things — nothing is attached to this report, or frames are sitting in the rail
 * unchosen — and the radiologist goes to different buttons for each. These pins keep
 * those apart, keep the pending read from being reported as an empty study, and keep
 * the sentence pointing at the one control that actually attaches a frame.
 *
 * The panel is not render-tested in this rig (see keyImageUseLine.test.ts), so these
 * cover the sentence; `ReportRefinement.sourceContract.test.ts` pins it into the markup.
 */
import { describe, expect, it } from "vitest";
import { COMPOSER_MAX_SELECTED_KEY_IMAGES } from "@/lib/reportComposer/types";
import { imageSelectionHint } from "@/components/radiology/ReportComposerAssistant";

describe("imageSelectionHint (nothing is sent that nobody ticked)", () => {
  it("stays silent as soon as a frame is chosen", () => {
    expect(imageSelectionHint({ selectedCount: 1, availableCount: 1 })).toBeNull();
    expect(imageSelectionHint({ selectedCount: 4, availableCount: 40 })).toBeNull();
  });

  it("tells an attached-but-unchosen study apart from one with no images", () => {
    const unchosen = imageSelectionHint({ selectedCount: 0, availableCount: 12 })!;
    const none = imageSelectionHint({ selectedCount: 0, availableCount: 0 })!;
    expect(unchosen).toContain("12 images attached to this report, none chosen");
    expect(none).toMatch(/No images are attached to this report yet/);
    expect(unchosen).not.toBe(none);
  });

  it("never reports an unread study as an empty one", () => {
    const line = imageSelectionHint({ selectedCount: 0, availableCount: null })!;
    expect(line).not.toMatch(/0 images/);
    expect(line).not.toMatch(/No images are attached/);
    expect(line).toMatch(/still reading/);
  });

  it("points at the Key Images rail as the only place a frame gets chosen", () => {
    for (const availableCount of [0, 6, null] as Array<number | null>) {
      expect(imageSelectionHint({ selectedCount: 0, availableCount })).toMatch(/Key Images rail/);
    }
  });

  it("quotes the real cap instead of a number someone typed here", () => {
    const line = imageSelectionHint({ selectedCount: 0, availableCount: 30 })!;
    expect(line).toContain(`up to ${COMPOSER_MAX_SELECTED_KEY_IMAGES}`);
    expect(COMPOSER_MAX_SELECTED_KEY_IMAGES).toBeGreaterThan(0);
  });

  it("says the selection is the egress gate, not a hint", () => {
    expect(imageSelectionHint({ selectedCount: 0, availableCount: 3 })).toMatch(
      /only ticked images are sent/,
    );
    expect(imageSelectionHint({ selectedCount: 0, availableCount: 0 })).toMatch(
      /nothing reaches the AI until you tick it/,
    );
  });

  it("gets the plural right at one image", () => {
    expect(imageSelectionHint({ selectedCount: 0, availableCount: 1 })).toContain("1 image attached");
    expect(imageSelectionHint({ selectedCount: 0, availableCount: 2 })).toContain("2 images attached");
  });
});
