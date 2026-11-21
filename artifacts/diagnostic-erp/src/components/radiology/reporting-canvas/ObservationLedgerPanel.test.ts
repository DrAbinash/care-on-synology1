import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppliedPathologyPatch } from "@/lib/zai-workspace/store";
import {
  deriveObservationBadges,
  hasFullObservationContribution,
  ObservationLedgerPanel,
} from "./ObservationLedgerPanel";

const FINDINGS = "A well-defined lesion in the left upper lobe abutting the pleura measures 4 mm. No effusion.";
const IMPRESSION = "Left upper lobe lesion measuring 4 mm.";

function patch(overrides: Partial<AppliedPathologyPatch> = {}): AppliedPathologyPatch {
  return {
    id: "lesion",
    ownership: { anatomicalSection: "lung", conflictGroup: "lesion" },
    templates: { findings: FINDINGS, impression: IMPRESSION },
    lastRendered: { findings: FINDINGS, impression: IMPRESSION },
    source: "quick-findings",
    ...overrides,
  };
}

describe("full observation contribution matching", () => {
  it("matches the complete contribution among other report sentences", () => {
    expect(hasFullObservationContribution(`No consolidation. ${FINDINGS} Heart size is normal.`, FINDINGS)).toBe(true);
  });

  it("tolerates case, repeated spaces, tabs, nonbreaking spaces and line wrapping", () => {
    expect(hasFullObservationContribution(
      `  ${FINDINGS.toUpperCase().replace(/ /g, "\n\t\u00a0  ")}  `,
      FINDINGS,
    )).toBe(true);
  });

  it("tolerates a final sentence stop without removing decimal points", () => {
    expect(hasFullObservationContribution("Lesion measures 1.4 mm.", "Lesion measures 1.4 mm")).toBe(true);
    expect(hasFullObservationContribution("Lesion measures 1.4 mm", "Lesion measures 1.4 mm.")).toBe(true);
  });

  it.each([
    "Parenchyma:\n",
    "  BRAIN PARENCHYMA: \r\n\t",
    "Findings:\nOther findings.\nParenchyma:\n",
  ])("matches the whole contribution after a newline heading %j", (prefix) => {
    expect(hasFullObservationContribution(`${prefix}${FINDINGS}`, FINDINGS)).toBe(true);
    expect(deriveObservationBadges(patch(), `${prefix}${FINDINGS}`)).toEqual(["STRUCTURED", "WIRED"]);
  });

  it.each(["C5-C6", "C7-T1", "T11-T12", "D11-D12", "T12-L1", "L4-L5", "L5-S1", "L4"])(
    "matches a contribution after the spine level %s",
    (level) => {
      const contribution = "Disc bulge measures 1.4 mm. No canal stenosis.";
      expect(hasFullObservationContribution(`${level}: ${contribution}`, contribution)).toBe(true);
      expect(hasFullObservationContribution(`Alignment is normal. ${level}: ${contribution}`, contribution)).toBe(true);
      expect(hasFullObservationContribution(`Disc levels:\n${level}:\n${contribution}`, contribution)).toBe(true);
    },
  );

  it("allows wrapping in either text without dropping negation or later sentences", () => {
    const contribution = "No left pleural effusion. A lesion measures 1.4 mm.";
    const wrapped = "No\nleft pleural effusion.\nA lesion measures\n1.4 mm.";
    expect(hasFullObservationContribution(`Pleura:\n${wrapped}`, contribution)).toBe(true);
    expect(hasFullObservationContribution(`Pleura:\n${contribution}`, wrapped)).toBe(true);
    expect(hasFullObservationContribution(`Pleura:\n${wrapped.replace("No\n", "")}`, contribution)).toBe(false);
    expect(hasFullObservationContribution(`Pleura:\n${wrapped}`, contribution.replace("No ", ""))).toBe(false);
  });

  it.each(["", "Pleura:\n", "L4-L5: "])("rejects qualifier-only suffix matches after %j", (prefix) => {
    for (const qualifier of ["No", "Not", "Without", "Right", "Left", "Bilateral"]) {
      for (const separator of [" ", "\n", "\r\n", ": ", ":\n"]) {
        expect(hasFullObservationContribution(`${prefix}${qualifier}${separator}nodule.`, "Nodule.")).toBe(false);
      }
    }
  });

  it.each(["Parenchyma: ", "Note: ", "Q4-Q5: ", "L0-L1: ", "L6-L7: ", "C8-C9: ", "T13-T14: "])(
    "does not treat an arbitrary inline label or invalid spine level as a boundary: %j",
    (prefix) => {
      expect(hasFullObservationContribution(`${prefix}Disc bulge.`, "Disc bulge.")).toBe(false);
    },
  );

  it.each(["Parenchyma:\n", "L4-L5: "])("retains exact clinical wording after %j", (prefix) => {
    const contribution = "Left lesion measures 1.4 mm. No effusion.";
    for (const changed of [
      contribution.replace("1.4", "14"),
      contribution.replace("1.4", "1 4"),
      contribution.replace("mm", "cm"),
      contribution.replace("Left", "Right"),
      contribution.replace("No effusion.", "Small effusion."),
      contribution.replace(" No effusion.", ""),
      contribution.replace("No effusion.", "No effusion is present."),
    ]) {
      expect(hasFullObservationContribution(`${prefix}${changed}`, contribution)).toBe(false);
    }
  });

  it("rejects a changed measurement beyond the old 40/48-character prefixes", () => {
    const changed = FINDINGS.replace("4 mm", "14 mm");
    expect(changed.slice(0, 48)).toBe(FINDINGS.slice(0, 48));
    expect(hasFullObservationContribution(changed, FINDINGS)).toBe(false);
    expect(deriveObservationBadges(patch(), changed)).toEqual(["STRUCTURED", "PARTIAL"]);
  });

  it("requires the whole contribution, not just its first sentence", () => {
    expect(hasFullObservationContribution(FINDINGS.replace(" No effusion.", ""), FINDINGS)).toBe(false);
    expect(hasFullObservationContribution(FINDINGS.replace("No effusion.", "Small effusion."), FINDINGS)).toBe(false);
  });

  it.each([
    ["4 mm", "14 mm"],
    ["4 mm", "1.4 mm"],
    ["1.4 mm", "14 mm"],
    ["14 mm", "1.4 mm"],
    ["1.4 mm", "1 4 mm"],
    ["4 mm", "4 cm"],
    ["4 mm", "4 mm2"],
    ["4 mm", "4 mm²"],
    ["4 mm", "4 mmHg"],
    ["4 mm", "-4 mm"],
    ["4 mm", "4 mm/s"],
    ["4 mm", "4 mm³"],
    ["Left nodule.", "Right nodule."],
    ["Left nodule.", "No left nodule."],
    ["Left nodule.", "No\nleft nodule."],
    ["No left nodule.", "Left nodule."],
    ["Left nodule.", "Left nodule is absent."],
    ["Nodule.", "Micronodule."],
    ["Nodule.", "Nodules."],
  ])("does not equate %s with %s", (contribution, reportText) => {
    expect(hasFullObservationContribution(reportText, contribution)).toBe(false);
  });

  it("escapes regex metacharacters and retains measurement punctuation", () => {
    const contribution = "Lesion (left): 4 × 1.4 mm [AP].";
    expect(hasFullObservationContribution(contribution, contribution)).toBe(true);
    expect(hasFullObservationContribution(contribution.replace("1.4", "1x4"), contribution)).toBe(false);
  });

  it.each([undefined, "", " \n\t ", "."])("does not link an empty contribution %s", (contribution) => {
    expect(hasFullObservationContribution(FINDINGS, contribution)).toBe(false);
  });

  it("does not link an absent report field", () => {
    expect(hasFullObservationContribution("", FINDINGS)).toBe(false);
  });
});

describe("observation badges", () => {
  it("retains manual, stale and source badges independently of the text link", () => {
    const row = patch({ protected: true, stale: true, source: "ai-draft" });
    expect(deriveObservationBadges(row, FINDINGS.toUpperCase())).toEqual(["MANUAL", "NEEDS REFRESH", "AI", "WIRED"]);
    expect(deriveObservationBadges(row, FINDINGS.replace("4 mm", "14 mm")))
      .toEqual(["MANUAL", "NEEDS REFRESH", "AI", "PARTIAL"]);
  });

  it.each([
    ["radiologist-voice", "VOICE"],
    ["structured-template", "STRUCTURED"],
    ["macro", "MACRO"],
    ["companion", "MEASUREMENT"],
  ] as const)("preserves the %s source badge", (source, badge) => {
    expect(deriveObservationBadges(patch({ source }), FINDINGS)).toEqual([badge, "WIRED"]);
  });

  it("does not invent a link badge when Findings has no generated contribution", () => {
    expect(deriveObservationBadges(patch({ lastRendered: {} }), FINDINGS)).toEqual(["STRUCTURED"]);
  });
});

describe("ledger per-field text links", () => {
  beforeAll(() => vi.stubGlobal("React", React));
  afterAll(() => vi.unstubAllGlobals());

  function render(row = patch(), findingsText = FINDINGS, impressionText = IMPRESSION) {
    return renderToStaticMarkup(React.createElement(ObservationLedgerPanel, {
      patches: [row],
      findingsText,
      impressionText,
      selectedId: row.id,
      onSelect: () => {},
      onEdit: () => {},
      onToggleImpression: () => {},
      keyImageCounts: { [row.id]: 2 },
      measurementChips: { [row.id]: "4 mm" },
      impressionDisabled: true,
    }));
  }

  function link(markup: string, field: "findings" | "impression") {
    return markup.match(new RegExp(`data-testid="ledger-${field}-link-lesion"[^>]*>([^<]*)</span>`))?.[1];
  }

  function checkbox(markup: string) {
    return markup.match(/<input[^>]*data-testid="ledger-impression-lesion"[^>]*>/)?.[0];
  }

  it("shows missing Impression text even while participation remains checked", () => {
    const markup = render(patch(), FINDINGS, "");
    expect(link(markup, "findings")).toBe("Findings: linked");
    expect(link(markup, "impression")).toBe("Impression: missing/changed");
    expect(checkbox(markup)).toContain('checked=""');
    expect(markup).toContain("Include in Impression");
    expect(markup).toContain("<summary class=\"cursor-pointer\">Generated Impression</summary>");
    expect(markup).toContain(`data-testid="ledger-generated-impression-lesion">${IMPRESSION}</p>`);
    expect(markup).not.toContain("<details open");
  });

  it("shows changed Impression measurement separately from linked Findings", () => {
    const markup = render(patch(), FINDINGS, IMPRESSION.replace("4 mm", "14 mm"));
    expect(link(markup, "findings")).toBe("Findings: linked");
    expect(link(markup, "impression")).toBe("Impression: missing/changed");
    expect(checkbox(markup)).toContain('checked=""');
  });

  it("links heading-wrapped fields while keeping changed laterality missing", () => {
    const findings = `Parenchyma:\n${FINDINGS.replace("lesion in", "lesion\nin")}`;
    const markup = render(patch(), findings, `Impression:\n${IMPRESSION}`);
    expect(link(markup, "findings")).toBe("Findings: linked");
    expect(link(markup, "impression")).toBe("Impression: linked");
    const changed = render(patch(), findings.replace("left", "right"), `Impression:\n${IMPRESSION}`);
    expect(link(changed, "findings")).toBe("Findings: missing/changed");
    expect(link(changed, "impression")).toBe("Impression: linked");
  });

  it("links level-prefixed fields but not negated wrapped suffixes", () => {
    const contribution = "Disc bulge measures 1.4 mm.";
    const row = patch({ lastRendered: { findings: contribution, impression: contribution } });
    const markup = render(row, `L4-L5: ${contribution}`, `L4-L5: ${contribution}`);
    expect(link(markup, "findings")).toBe("Findings: linked");
    expect(link(markup, "impression")).toBe("Impression: linked");
    const changed = render(row, `L4-L5: No\n${contribution}`, `L4-L5: ${contribution.replace("1.4", "14")}`);
    expect(link(changed, "findings")).toBe("Findings: missing/changed");
    expect(link(changed, "impression")).toBe("Impression: missing/changed");
    expect(deriveObservationBadges(row, `L4-L5: No\n${contribution}`)).toEqual(["STRUCTURED", "PARTIAL"]);
  });

  it("shows changed Findings even when Impression remains linked", () => {
    const markup = render(patch(), FINDINGS.replace("4 mm", "14 mm"), IMPRESSION);
    expect(link(markup, "findings")).toBe("Findings: missing/changed");
    expect(link(markup, "impression")).toBe("Impression: linked");
  });

  it("distinguishes no generated Impression from missing report text without using the template", () => {
    const markup = render(patch({ lastRendered: { findings: FINDINGS } }), FINDINGS, IMPRESSION);
    expect(link(markup, "impression")).toBe("Impression: no generated text");
    expect(checkbox(markup)).not.toContain('checked=""');
    expect(markup).toContain("No generated Impression text.");
  });

  it("preserves manual/stale flags, evidence chips, selection and locked controls", () => {
    const markup = render(patch({ protected: true, stale: true }));
    expect(link(markup, "findings")).toBe("Findings: linked");
    expect(link(markup, "impression")).toBe("Impression: linked");
    expect(markup).toContain(">MANUAL</span>");
    expect(markup).toContain(">STALE</span>");
    expect(markup).toContain(">SELECTED</span>");
    expect(markup).toContain('data-testid="ledger-key-image-badge-lesion"');
    expect(markup).toContain('data-testid="ledger-measurement-badge-lesion"');
    expect(markup).toContain('data-testid="ledger-edit-lesion" disabled=""');
    expect(checkbox(markup)).toContain('disabled=""');
  });
});
