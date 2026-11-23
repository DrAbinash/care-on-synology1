import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import QuickSelectWallView, { type WallActions, type WallMacroSet } from "./QuickSelectWall";
import type {
  QuickClinicalHistoryChip,
  QuickFinding,
  QuickMeasurement,
  QuickProtocol,
  QuickStudyTab,
} from "./QuickFindingsPanel";
import { buildQuickSelectWall, type WallInput } from "@/lib/quickSelectWall";

/**
 * The wall rendered, not the wall described.
 *
 * `renderToStaticMarkup` runs the real component with the real React in the
 * repository's node test environment, and every assertion here reads the HTML it
 * produced. A read-model test can prove `WALL_SECTION_ORDER` is right; it cannot
 * prove the card that came out of the component put the Impression rows under an
 * Impression heading, or that a box writing four sections appears four times.
 *
 * What a node render cannot do is interact. The query is component state, so
 * "typing opens every study it hits" and "clicking the box reveals the
 * switched-off studies" are proven in the browser, not here. What is pinned here
 * is the state those controls start FROM: the first study open and no other, a
 * switched-off study's wording off the page until its box is opened, and a
 * misfiled study name on the page as the decision it is.
 */

// The ERP's tsconfig says `jsx: "preserve"`, so what esbuild hands vitest is
// `React.createElement(…)` with `React` left free — the same global stub
// `ObservationLedgerPanel.test.ts` installs, and the reason every render below
// happens inside an `it` rather than in the `describe` body: a hook runs no
// sooner than the tests do.
beforeAll(() => vi.stubGlobal("React", React));
afterAll(() => vi.unstubAllGlobals());

const noop = () => {};
const actions = new Proxy({}, { get: () => noop }) as unknown as WallActions;

const tab = (id: number, name: string, over: Partial<QuickStudyTab> = {}): QuickStudyTab => ({
  id, name, sortOrder: id, isActive: true, techniqueText: "", normalText: "", ...over,
});

const box = (id: number, over: Partial<QuickFinding> = {}): QuickFinding => ({
  id, studyType: "", studyTabId: null, label: `Box ${id}`, findingText: "", impressionText: "",
  techniqueText: "", recommendationText: "", icdCode: null, tags: "", suggests: "", properties: "",
  category: null, anatomicalSection: "", conflictGroup: "", baselineReplaces: "", concept: "",
  mnemonic: "", scopeModality: "", questionsJson: "[]", sortOrder: 0, isActive: true, ...over,
} as QuickFinding);

const protocol = (id: number, name: string, studyType: string): QuickProtocol => ({
  id, name, studyType, studyTabId: null, modality: "MR", checklistJson: '["Skull"]',
  techniqueText: "", normalText: "", recommendationText: "", requiredMeasurements: "",
  isGoldStandard: false, isDefault: true, sortOrder: 0, isActive: true,
} as QuickProtocol);

const chip = (id: number, studyType: string, displayLabel: string): QuickClinicalHistoryChip => ({
  id, studyType, displayLabel, insertedText: `${displayLabel} clinically.`, sortOrder: 0, isActive: true,
} as QuickClinicalHistoryChip);

const measurement = (id: number, studyType: string): QuickMeasurement => ({
  id, studyType, label: "Vertebral body height", templateText: "___ mm", unit: "mm",
  sortOrder: 0, isActive: true,
} as QuickMeasurement);

const wall = (over: Partial<WallInput> = {}) => buildQuickSelectWall(
  { tabs: [], findings: [], protocols: [], chips: [], measurements: [], ...over },
);

const markup = (over: Partial<WallInput> = {}, macros?: Record<string, WallMacroSet>) => renderToStaticMarkup(
  createElement(QuickSelectWallView, { wall: wall(over), tabs: over.tabs ?? [], actions, macros }),
);

/** The offset of a rendered heading, so ordering can be asserted, or a hard fail. */
const at = (html: string, label: string): number => {
  const i = html.indexOf(`>${label}<`);
  expect(i, `“${label}” is not rendered at all`).toBeGreaterThan(-1);
  return i;
};

describe("the wall renders study-first, in report order", () => {
  const oneStudyReachableOneSwitchedOff = () => markup({
    tabs: [tab(1, "Brain"), tab(2, "Thyroid", { isActive: false })],
    findings: [
      box(1, {
        studyType: "Brain", studyTabId: 1, label: "Infarct", provenance: "built-in",
        techniqueText: "MR with DWI.", findingText: "Restricted diffusion.",
        impressionText: "Acute infarct.", recommendationText: "Clinical correlation.",
      }),
      box(2, { studyType: "Thyroid", studyTabId: 2, label: "Colloid goitre", findingText: "Enlarged gland." }),
    ],
    protocols: [protocol(9, "MRI Brain Trauma", "Brain")],
  });

  it("lists the four sections in the order the report reads them, inside the study", () => {
    const html = oneStudyReachableOneSwitchedOff();
    const study = html.indexOf(">Brain<");
    expect(study, "the study name is the card's own heading").toBeGreaterThan(-1);
    const protocols = at(html, "Protocols");
    expect(study).toBeLessThan(protocols);
    expect(protocols).toBeLessThan(at(html, "Technique"));
    expect(at(html, "Technique")).toBeLessThan(at(html, "Findings"));
    expect(at(html, "Findings")).toBeLessThan(at(html, "Impression"));
    expect(at(html, "Impression")).toBeLessThan(at(html, "Recommendation"));
  });

  it("shows each row the sentence of the section it sits under", () => {
    // The four strings are distinct, so their presence proves the rows read
    // section text and did not all fall back to `findingText`.
    const html = oneStudyReachableOneSwitchedOff();
    expect(html).toContain("MR with DWI.");
    expect(html).toContain("Restricted diffusion.");
    expect(html).toContain("Acute infarct.");
    expect(html).toContain("Clinical correlation.");
  });

  it("lists a box under every section it writes, keyed by section", () => {
    const html = oneStudyReachableOneSwitchedOff();
    expect(html.match(/qs-wall-box-1-/g)?.length).toBe(4);
    for (const section of ["technique", "findings", "impression", "recommendation"]) {
      expect(html).toContain(`qs-wall-box-1-${section}`);
    }
  });

  it("keeps the shipped provenance badge on the row", () => {
    const html = oneStudyReachableOneSwitchedOff();
    expect(html).toContain("quick-finding-provenance-1");
    expect(html).toContain("Built-in");
  });

  it("lists the study's protocols in their own block, above Technique", () => {
    const html = oneStudyReachableOneSwitchedOff();
    const p = html.indexOf("MRI Brain Trauma");
    expect(p).toBeGreaterThan(at(html, "Protocols"));
    expect(p).toBeLessThan(at(html, "Technique"));
  });

  it("opens the study it lands on and no other", () => {
    // 23 studies laid out open is the flat list again with headings on it.
    const html = markup({
      tabs: [tab(1, "Brain"), tab(2, "Spine")],
      findings: [
        box(3, { studyType: "Brain", studyTabId: 1, findingText: "No acute infarct." }),
        box(4, { studyType: "Spine", studyTabId: 2, findingText: "No canal stenosis." }),
      ],
    });
    expect(html).toContain("No acute infarct.");
    expect(html).not.toContain("No canal stenosis.");
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-expanded="false"');
  });

  it("hides a switched-off study's buttons behind a box that opens", () => {
    const html = oneStudyReachableOneSwitchedOff();
    expect(html).toContain("1 study switched off");
    expect(html).toContain("(1 button)");
    expect(html).toContain('aria-expanded="false"');
    // Closed by default: the switched-off study's own wording is not on screen,
    // and neither is its card — it is not merely hidden by CSS.
    expect(html).toContain("qs-wall-toggle-tab:1");
    expect(html).not.toContain("qs-wall-toggle-tab:2");
    expect(html).not.toContain("Colloid goitre");
    expect(html).not.toContain("Enlarged gland.");
    // …and the box says so before anyone opens it.
    expect(html).toContain("nothing here is deleted either way");
  });
});

describe("a row tells the truth about what the workspace will do", () => {
  it("says which section's strip offers the box when that is not this one", () => {
    const html = markup({
      tabs: [tab(1, "Brain")],
      findings: [box(6, {
        studyType: "Brain", studyTabId: 1, label: "Infarct", field: "impression",
        findingText: "DWI bright.", impressionText: "Acute infarct.",
      })],
    });
    expect(html).toContain("offered in Impression");
    expect(html).not.toContain("offered in Findings");
  });

  it("marks a structured child that writes no sentence, and names its parent", () => {
    const html = markup({
      tabs: [tab(1, "LS Spine")],
      findings: [
        box(7, { studyType: "LS Spine", studyTabId: 1, label: "Disc bulge", findingText: "Bulges." }),
        box(8, { studyType: "LS Spine", studyTabId: 1, label: "L4-L5", parentId: 7, sonKind: "level" }),
      ],
    });
    expect(html).toContain("writes no sentence (structured level)");
    expect(html).toContain("under Disc bulge");
  });

  it("keeps a box the clinic edited restorable in its own row", () => {
    const html = markup({
      tabs: [tab(1, "Brain")],
      findings: [box(11, {
        studyType: "Brain", studyTabId: 1, label: "Infarct", provenance: "your-version",
        findingText: "My own wording.",
      })],
    });
    expect(html).toContain("quick-finding-restore-11");
    expect(html).toContain("Your version");
  });
});

describe("the study's own content sits in its card", () => {
  const withChipsAndMeasurements = () => markup({
    tabs: [tab(1, "LS Spine")],
    findings: [box(12, { studyType: "LS Spine", studyTabId: 1, label: "Normal", findingText: "No stenosis." })],
    chips: [chip(21, "LS Spine", "Low back pain")],
    measurements: [measurement(31, "LS Spine")],
  });

  it("lists clinical-history chips after the report sections", () => {
    // This box writes only a Finding, so Impression and Recommendation render no
    // block at all — the order that must hold either way is sections, then chips.
    const html = withChipsAndMeasurements();
    expect(at(html, "Findings")).toBeLessThan(at(html, "Clinical history chips"));
    expect(html).toContain("Low back pain");
  });

  it("lists measurements last, with their unit", () => {
    const html = withChipsAndMeasurements();
    expect(at(html, "Clinical history chips")).toBeLessThan(at(html, "Measurements"));
    expect(html).toContain("Vertebral body height");
    expect(html).toContain(">mm<");
  });

  it("still offers the Protocols block to a reachable study that has none", () => {
    // This study has no protocol authored, and the block is where "Restore
    // defaults" lives — hiding it would hide the only way to get one.
    const html = withChipsAndMeasurements();
    expect(at(html, "Protocols")).toBeGreaterThan(-1);
    expect(html).toContain("New protocol");
  });
});

describe("a box that names no study tab is a decision, not a dead row", () => {
  const stray = () => markup({
    tabs: [tab(1, "X-Ray Chest PA"), tab(2, "X-Ray Chest AP"), tab(3, "Brain")],
    findings: [
      // A filed study for the wall to land on, so the misfiled card below it is
      // on screen because the decision is locked open — not because it happened
      // to be the first group.
      box(8, { studyType: "X-Ray Chest PA", studyTabId: 1, label: "Normal", findingText: "No consolidation." }),
      box(9, { studyType: "Chest", studyTabId: null, label: "Pneumothorax", findingText: "No lung markings." }),
    ],
  });

  it("names the misfiling on the page itself, not inside a box to open", () => {
    const html = stray();
    expect(html).toContain("qs-wall-unfiled");
    expect(html).toContain("1 button is filed under a study name no tab has");
    expect(html).toContain("No study tab is named “Chest”");
    expect(html).toContain("no study tab has this name");
    // The card has no disclosure at all: nothing has to be opened to see it.
    expect(html).not.toContain("qs-wall-toggle-unfiled:chest");
  });

  it("counts what it says: one button, not one buttons", () => {
    const html = stray();
    expect(html).not.toContain("1 buttons");
    expect(html).toContain("so 1 button filed under it reaches no report.");
    expect(html).toContain("Files it. No wording changes.");
  });

  it("offers the shortlist, and only the shortlist", () => {
    const html = stray();
    expect(html).toContain("qs-file-unfiled:chest");
    // Both chest films are offered and nothing else is, so the choice is real and
    // the radiologist's answer is what files the row.
    expect(html).toContain('<option value="1">X-Ray Chest PA</option>');
    expect(html).toContain('<option value="2">X-Ray Chest AP</option>');
    expect(html).not.toContain('<option value="3">Brain</option>');
  });
});

describe("the Findings macro boxes the workspace shows are listed inside their study", () => {
  const brainStudy = () => ({
    tabs: [tab(1, "Brain")],
    findings: [box(20, { studyType: "Brain", studyTabId: 1, label: "Normal", findingText: "No acute infarct." })],
  });
  const brainMacros = (): Record<string, WallMacroSet> => ({
    "tab:1": {
      key: "brain",
      label: "Brain",
      tiles: [
        { id: "infarct", label: "Infarct", text: "Restricted diffusion in the MCA territory." },
        { id: "bundle", label: "Trauma bundle", text: " multifocal haemorrhages …", bundle: true },
        { id: "local", label: "My clinic box", text: "Custom wording.", custom: true },
      ],
    },
  });

  it("puts the macro block after the report sections and before the chips", () => {
    const html = markup(
      { ...brainStudy(), chips: [chip(30, "Brain", "Headache")] },
      brainMacros(),
    );
    expect(at(html, "Findings")).toBeLessThan(at(html, "Findings macros"));
    expect(at(html, "Findings macros")).toBeLessThan(at(html, "Clinical history chips"));
  });

  it("shows each macro tile with its insert text, and flags a bundle", () => {
    const html = markup(brainStudy(), brainMacros());
    expect(html).toContain("qs-wall-macro-infarct");
    expect(html).toContain("Restricted diffusion in the MCA territory.");
    expect(html).toContain("qs-wall-macro-bundle");
    // The bundle badge says one press writes several linked observations, so
    // the row's text is not the whole story.
    expect(html).toContain("linked observations");
    // A custom box says so, and the wording is stated once.
    expect(html).toContain("qs-wall-macro-local");
    expect(html).toContain("written here");
  });

  it("says where the macros are saved, because the admin cannot infer it", () => {
    const html = markup(brainStudy(), brainMacros());
    expect(html).toContain("Saved in this browser, not on the server");
    // The buttons above live on the server; the wording has to draw the line.
    expect(html).toContain("the buttons above are the clinic");
  });

  it("does not render a macro block on a study that resolves to no set", () => {
    // A thyroid study resolves to no built-in macro set, and the page passes
    // no macro entry for its key. Hiding the block keeps the admin from seeing
    // an empty "Findings macros" heading per study.
    const html = markup({
      tabs: [tab(2, "Thyroid")],
      findings: [box(21, { studyType: "Thyroid", studyTabId: 2, label: "Colloid goitre", findingText: "Enlarged gland." })],
    }, brainMacros());
    expect(html).not.toContain("qs-wall-section-macros");
  });

  it("hides the macro block for a switched-off study — the workspace does not show its macros either", () => {
    const html = markup({
      tabs: [tab(1, "Brain"), tab(2, "Thyroid", { isActive: false })],
      findings: [
        box(20, { studyType: "Brain", studyTabId: 1, findingText: "No acute infarct." }),
        box(21, { studyType: "Thyroid", studyTabId: 2, findingText: "Enlarged gland." }),
      ],
    }, {
      "tab:1": { key: "brain", label: "Brain", tiles: [{ id: "infarct", label: "Infarct", text: "Restricted diffusion." }] },
      "tab:2": { key: "thyroid", label: "Thyroid", tiles: [{ id: "nodule", label: "Nodule", text: "Dominant nodule." }] },
    });
    // Brain is on and open — its macro appears.
    expect(html).toContain("qs-wall-macro-infarct");
    // Thyroid is off and locked closed — neither its macro row nor the label
    // is on screen: same rule as its buttons.
    expect(html).not.toContain("qs-wall-macro-nodule");
    expect(html).not.toContain("Dominant nodule.");
  });
});
