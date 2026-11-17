/**
 * I5 — the panel says how many pictures the model actually saw.
 *
 * `resolveSelectedKeyImagesForCompose` now drops one unreadable image and keeps
 * the rest, so `selectedCount` (the radiologist's clicks) and the images behind the
 * draft can differ. A draft built from two of three pictures must not claim three,
 * because "the study does not show X" and "the model was not given X" look identical
 * on screen otherwise. These pins cover the sentence, not the markup — the panel is
 * not render-tested in this rig (see composeFailureReason.test.ts).
 */
import { describe, expect, it } from "vitest";
import { keyImageUseLine } from "@/components/radiology/ReportComposerAssistant";

const skip = (keyImageId: number, detail = "Its file is missing from storage or could not be opened.") => ({
  keyImageId,
  reason: "unreadable",
  detail,
});

describe("keyImageUseLine (I5: partial image use is announced)", () => {
  it("stays silent when every selected image was read", () => {
    expect(keyImageUseLine({ selectedCount: 3 })).toBeNull();
    expect(keyImageUseLine({ selectedCount: 3, skippedImages: [] })).toBeNull();
  });

  it("counts the pictures the model was given, not the pictures that were clicked", () => {
    const line = keyImageUseLine({
      selectedCount: 3,
      imagesLoaded: 2,
      skippedImages: [skip(41)],
    })!;
    expect(line).toContain("2 of 3 selected images were used");
    expect(line).toContain("1 could not be read");
  });

  it("falls back to clicked-minus-dropped when the server sent no loaded count", () => {
    const line = keyImageUseLine({ selectedCount: 4, skippedImages: [skip(7), skip(8)] })!;
    expect(line).toContain("2 of 4 selected images were used");
    expect(line).toContain("2 could not be read");
  });

  it("names each dropped image with the server's own reason", () => {
    const line = keyImageUseLine({
      selectedCount: 2,
      imagesLoaded: 1,
      skippedImages: [
        skip(9, "Its file format is not one a vision model can read."),
        skip(10, "It is 3.2 MB, over the 2.5 MB per-image limit."),
      ],
    })!;
    expect(line).toContain("#9");
    expect(line).toContain("not one a vision model can read");
    expect(line).toContain("#10");
    expect(line).toContain("over the 2.5 MB per-image limit");
  });

  it("never quotes a filesystem path or a byte blob back to the clinic", () => {
    const line = keyImageUseLine({ selectedCount: 1, imagesLoaded: 0, skippedImages: [skip(1)] })!;
    expect(line).not.toMatch(/[\\/]/);
    expect(line).not.toContain("radiology-key-images");
  });

  it("agrees with itself on one image and on several", () => {
    const one = keyImageUseLine({ selectedCount: 1, skippedImages: [skip(1)] })!;
    expect(one).toContain("did not see it");
    expect(one).not.toMatch(/did not see its/);
    const several = keyImageUseLine({ selectedCount: 3, skippedImages: [skip(1), skip(2)] })!;
    expect(several).toContain("did not see them");
  });

  it("leaves the radiologist the one sentence that changes what they do next", () => {
    const line = keyImageUseLine({ selectedCount: 2, imagesLoaded: 1, skippedImages: [skip(1)] })!;
    expect(line).toMatch(/absent from this draft may simply be absent from the pictures/);
  });
});
