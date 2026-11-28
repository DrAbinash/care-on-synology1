/**
 * The shipped-library false-positive round: four narrowings of the clinical-text
 * reading, each bought by a measured Q124 hit on a shipped report format's own
 * untouched prose (8 hits over 5 formats; 7 fixed here, the LS-spine screening
 * tension is genuine and pinned as still firing below).
 *
 * Every narrowing is paired with the true positive it must NOT silence — a
 * denial and an assertion of the SAME fact still report.
 */
import { describe, expect, it } from "vitest";
import { clinicalOccurrenceDetails } from "./clinicalTerms";
import { withinSectionContradictions } from "./findingsImpression";

const labels = (text: string) =>
  clinicalOccurrenceDetails(text).map((o) => `${o.label}:${o.state}`);

describe("presupposed location — the place a denied property was looked for is not denied", () => {
  it("reads the NCC format's lesion as asserted, the diffusion finding as denied", () => {
    const got = labels("No restricted diffusion within the lesion on DWI/ADC.");
    expect(got).toContain("lesion:asserted");
    expect(got).toContain("restricted diffusion:denied");
  });

  it("works without the article and with the other locative prepositions", () => {
    expect(labels("No restricted diffusion in lesion.")).toContain("lesion:asserted");
    expect(labels("No hemorrhage inside the collection.")).toContain("collection:asserted");
  });

  it("still denies the entity the negation directly governs", () => {
    expect(labels("No lesion in the right frontal lobe.")).toContain("lesion:denied");
    expect(labels("No acute infarct, hemorrhage, or mass lesion.")).toContain("lesion:denied");
  });

  it("still denies from after the term", () => {
    expect(labels("The lesion is not seen.")).toContain("lesion:denied");
  });

  it("quiets the NCC format while a real diffusion disagreement still reports", () => {
    expect(
      withinSectionContradictions(
        "Solitary ring-enhancing lesion in the left frontal lobe on post-contrast T1W images. No restricted diffusion within the lesion on DWI/ADC.",
        "",
      ),
    ).toEqual([]);
    const fired = withinSectionContradictions(
      "Restricted diffusion within the lesion. No restricted diffusion.",
      "",
    );
    expect(fired.some((c) => c.ruleId === "Q124")).toBe(true);
  });
});

describe("subset words — mass and pleomorphic clear a member, not the set", () => {
  it("quiets the Fazekas 1 format's blanket denial beside its punctate lesions", () => {
    expect(
      withinSectionContradictions(
        "Few punctate T2/FLAIR hyperintense white matter lesions in bilateral periventricular and deep white matter. No acute infarct, hemorrhage, or mass lesion. No confluent lesions.",
        "",
      ),
    ).toEqual([]);
  });

  it("still reports a mass lesion denied and asserted", () => {
    const fired = withinSectionContradictions("No mass lesion. Mass lesion present.", "");
    expect(fired.some((c) => c.ruleId === "Q124")).toBe(true);
  });

  it("quiets the BI-RADS 2 format's pleomorphic denial beside coarse calcifications", () => {
    expect(
      withinSectionContradictions(
        "Two well-circumscribed oval masses with coarse calcifications in the left breast, upper outer quadrant. No pleomorphic microcalcifications.",
        "",
      ),
    ).toEqual([]);
  });

  it("still reports pleomorphic microcalcifications denied and asserted", () => {
    const fired = withinSectionContradictions(
      "No pleomorphic microcalcifications. Pleomorphic microcalcifications present.",
      "",
    );
    expect(fired.some((c) => c.ruleId === "Q124")).toBe(true);
  });
});

describe("compression — the cord, the thecal sac and a bone are three structures", () => {
  it("labels thecal sac compression as its own finding, not a cord compression", () => {
    const got = labels("Diffuse disc bulge at C5-C6 with anterior thecal sac compression.");
    expect(got).toContain("thecal sac compression:asserted");
    expect(got).not.toContain("cord compression:asserted");
  });

  it("still reads a bare cord-context compression as cord compression", () => {
    expect(
      labels("Cervical cord shows normal signal intensity with no evidence of compression or myelopathic changes."),
    ).toContain("cord compression:denied");
    expect(labels("There is cord compression at C4-C5.")).toContain("cord compression:asserted");
  });

  it("keeps thecal sac indentation on the cord-compression reading it shipped with", () => {
    expect(labels("Disc bulge causing thecal sac indentation.")).toContain("cord compression:asserted");
  });

  it("quiets the cervical disc-bulge format in both sections", () => {
    expect(
      withinSectionContradictions(
        "Diffuse disc bulge at C5-C6 with anterior thecal sac compression. Cervical cord shows normal signal intensity with no evidence of compression or myelopathic changes.",
        "",
      ),
    ).toEqual([]);
    expect(
      withinSectionContradictions(
        "",
        "Loss of cervical lordosis with diffuse disc bulge at C5-C6 causing anterior thecal sac compression. No cord compression.",
      ),
    ).toEqual([]);
  });

  it("still reports cord compression denied and asserted, and thecal sac compression denied and asserted", () => {
    expect(
      withinSectionContradictions("Cord compression is present. No cord compression.", "").some(
        (c) => c.ruleId === "Q124",
      ),
    ).toBe(true);
    expect(
      withinSectionContradictions(
        "Anterior thecal sac compression. No thecal sac compression.",
        "",
      ).some((c) => c.ruleId === "Q124"),
    ).toBe(true);
  });

  it("reads a compression deformity as a fracture, not a cord compression", () => {
    const got = labels("Wedge compression deformity of D12 vertebral body with reduced height and anterior wedging.");
    expect(got).toContain("fracture:asserted");
    expect(got).not.toContain("cord compression:asserted");
    expect(labels("Compression collapse of D12.")).toContain("fracture:asserted");
  });

  it("quiets the dorsal compression-fracture format in both sections", () => {
    expect(
      withinSectionContradictions(
        "Wedge compression deformity of D12 vertebral body with reduced height and anterior wedging. No cord compression.",
        "",
      ),
    ).toEqual([]);
    expect(
      withinSectionContradictions(
        "",
        "Compression fracture of D12 dorsal vertebral body with marrow edema. No canal compromise or cord compression.",
      ),
    ).toEqual([]);
  });

  it("still reports a bone finding denied and asserted", () => {
    expect(
      withinSectionContradictions(
        "Wedge compression deformity of D12 vertebral body. No fracture.",
        "",
      ).some((c) => c.ruleId === "Q124"),
    ).toBe(true);
  });
});

/**
 * The one hit the sweep keeps on purpose: "No significant spinal canal stenosis"
 * beside "Mild to moderate canal stenosis" is one fact described twice with a
 * genuine clinical tension — "significant" grades how much, it does not pick out
 * a subset, so the reading must keep reporting it. The shipped screening format
 * carries that tension in its own prose; the census test names it as the single
 * allowed hit rather than silencing the rule for it.
 */
describe("the LS-spine screening tension stays reportable", () => {
  it("still fires on no-significant beside mild-to-moderate stenosis", () => {
    const fired = withinSectionContradictions(
      "Mild to moderate canal stenosis at L4-L5 and L5-S1. No significant spinal canal stenosis or cord signal changes.",
      "",
    );
    expect(fired.some((c) => c.ruleId === "Q124")).toBe(true);
  });
});