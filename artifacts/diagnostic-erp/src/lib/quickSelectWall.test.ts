import { describe, expect, it } from "vitest";
import type {
  QuickClinicalHistoryChip,
  QuickFinding,
  QuickMeasurement,
  QuickProtocol,
  QuickStudyTab,
} from "@/components/radiology/QuickFindingsPanel";
import {
  buildQuickSelectWall,
  filingChoicesForName,
  filterQuickSelectWall,
  proposeStudyTabForBox,
  wallSectionsFor,
  type WallInput,
} from "./quickSelectWall";

const tab = (id: number, name: string, over: Partial<QuickStudyTab> = {}): QuickStudyTab => ({
  id, name, sortOrder: id, isActive: true, techniqueText: "", normalText: "", ...over,
});

const box = (id: number, over: Partial<QuickFinding> = {}): QuickFinding => ({
  id,
  studyType: "",
  studyTabId: null,
  label: `Box ${id}`,
  findingText: "",
  impressionText: "",
  techniqueText: "",
  recommendationText: "",
  icdCode: null,
  tags: "",
  suggests: "",
  properties: "",
  category: null,
  anatomicalSection: "",
  conflictGroup: "",
  baselineReplaces: "",
  concept: "",
  questionsJson: "[]",
  sortOrder: 0,
  isActive: true,
  ...over,
} as QuickFinding);

const protocol = (id: number, over: Partial<QuickProtocol> = {}): QuickProtocol => ({
  id, name: `Protocol ${id}`, studyType: "", studyTabId: null, modality: "", checklistJson: "[]",
  techniqueText: "", normalText: "", recommendationText: "", requiredMeasurements: "",
  isGoldStandard: false, isDefault: false, sortOrder: 0, isActive: true, ...over,
} as QuickProtocol);

const chip = (id: number, over: Partial<QuickClinicalHistoryChip> = {}): QuickClinicalHistoryChip => ({
  id, studyType: "", studyTabId: null, displayLabel: `Chip ${id}`, insertedText: "", sortOrder: 0,
  isActive: true, isSystem: false, ...over,
} as QuickClinicalHistoryChip);

const measurement = (id: number, over: Partial<QuickMeasurement> = {}): QuickMeasurement => ({
  id, studyType: "", label: `Measurement ${id}`, templateText: "", unit: "mm", sortOrder: 0,
  isActive: true, ...over,
});

const input = (over: Partial<WallInput> = {}): WallInput => ({
  tabs: [], findings: [], protocols: [], chips: [], measurements: [], ...over,
});

describe("wallSectionsFor — the text decides, not `field`", () => {
  it("lists a box under every section whose sentence is non-empty, in report order", () => {
    expect(wallSectionsFor(box(1, {
      recommendationText: "Follow up in 6 months.",
      impressionText: "Acute infarct.",
      findingText: "Restricted diffusion.",
      techniqueText: "MR with DWI.",
    }))).toEqual(["technique", "findings", "impression", "recommendation"]);
  });

  it("ignores whitespace-only columns", () => {
    expect(wallSectionsFor(box(2, { findingText: "Real.", impressionText: "   " }))).toEqual(["findings"]);
  });

  it("keeps a box that writes nothing visible under Findings", () => {
    expect(wallSectionsFor(box(3, { findingText: "", impressionText: "" }))).toEqual(["findings"]);
  });

  it("does not treat an Impression-only box as writing nothing", () => {
    const group = buildQuickSelectWall(input({
      tabs: [tab(1, "Brain")],
      findings: [box(4, { studyType: "Brain", studyTabId: 1, impressionText: "No acute abnormality." })],
    })).groups[0]!;
    expect(group.sections.impression).toHaveLength(1);
    expect(group.sections.findings).toHaveLength(0);
  });
});

describe("buildQuickSelectWall — one group per study", () => {
  const wall = buildQuickSelectWall(input({
    tabs: [
      tab(3, "LS Spine", { sortOrder: 3 }),
      tab(1, "Brain", { sortOrder: 1 }),
      tab(2, "Thyroid", { sortOrder: 2, isActive: false }),
    ],
    findings: [
      box(10, { studyType: "Brain", studyTabId: 1, label: "Infarct", findingText: "DWI bright.", impressionText: "Infarct." }),
      box(11, { studyType: "Brain", studyTabId: 1, label: "Normal", findingText: "Unremarkable." }),
      // Renamed tab: the denormalised name is stale, the id is authoritative.
      box(12, { studyType: "Old brain name", studyTabId: 1, label: "Atrophy", findingText: "Volume loss." }),
      // The factory's sentinel for "offered under every region".
      box(13, { studyType: "", label: "Normal study", impressionText: "No acute abnormality." }),
      box(14, { studyType: "Thyroid", studyTabId: 2, label: "Colloid goitre", findingText: "Enlarged gland." }),
      box(15, { studyType: "Chest", studyTabId: null, label: "Pneumothorax", findingText: "No lung marking peripherally." }),
      // A name that matches a tab case-insensitively is the same study, not a stray.
      box(16, { studyType: "brain", studyTabId: null, label: "Seizure protocol", findingText: "Hippocampal sclerosis." }),
      box(17, { studyType: "LS Spine", studyTabId: 3, label: "Disc bulge" }),
    ],
    protocols: [protocol(90, { studyType: "Brain", studyTabId: 1, name: "MRI Brain Trauma" })],
    chips: [chip(80, { studyType: "Brain", studyTabId: 1, displayLabel: "Headache" })],
    // Measurements carry no study_tab_id at all, so they key off the name.
    measurements: [measurement(70, { studyType: "Thyroid", label: "Thyroid lobe" })],
  }));

  it("orders active studies first, then every-study boxes, then unfiled, then switched-off", () => {
    expect(wall.groups.map((g) => [g.name, g.status])).toEqual([
      ["Brain", "active"],
      ["LS Spine", "active"],
      ["Every study", "shared"],
      ["Chest", "unfiled"],
      ["Thyroid", "hidden"],
    ]);
  });

  it("groups by study_tab_id, so a renamed tab keeps its boxes together", () => {
    // All four carry sortOrder 0, so the tie-break is the label: the list has to
    // come out the same on every reload, not in whatever order the seed inserted.
    expect(wall.groups[0]!.sections.findings.map((e) => e.box.label))
      .toEqual(["Atrophy", "Infarct", "Normal", "Seizure protocol"]);
  });

  it("honours sortOrder ahead of the label", () => {
    const ordered = buildQuickSelectWall(input({
      tabs: [tab(1, "Brain")],
      findings: [
        box(40, { studyType: "Brain", studyTabId: 1, label: "Zebra", findingText: "Z.", sortOrder: 1 }),
        box(41, { studyType: "Brain", studyTabId: 1, label: "Aardvark", findingText: "A.", sortOrder: 2 }),
      ],
    })).groups[0]!;
    expect(ordered.sections.findings.map((e) => e.box.label)).toEqual(["Zebra", "Aardvark"]);
  });

  it("counts each box once even when it is listed under two sections", () => {
    expect(wall.groups[0]!.boxCount).toBe(4);
    expect(wall.groups[0]!.sections.impression).toHaveLength(1);
  });

  it("separates what a study can reach from what it cannot", () => {
    expect(wall.reachable.map((g) => g.name)).toEqual(["Brain", "LS Spine", "Every study"]);
    expect(wall.collapsed.map((g) => g.name)).toEqual(["Chest", "Thyroid"]);
    // 15 (unfiled Chest) + 14 (switched-off Thyroid tab) + 17 (writes nothing,
    // still reachable) is NOT reachable only for the first two.
    expect(wall.unreachableBoxCount).toBe(2);
    expect(wall.totalBoxCount).toBe(8);
  });

  it("carries each study's protocols, chips and measurements into its group", () => {
    const brain = wall.groups[0]!;
    expect(brain.protocols.map((p) => p.name)).toEqual(["MRI Brain Trauma"]);
    expect(brain.chips.map((c) => c.displayLabel)).toEqual(["Headache"]);
    const thyroid = wall.groups.find((g) => g.name === "Thyroid")!;
    expect(thyroid.measurements.map((m) => m.label)).toEqual(["Thyroid lobe"]);
  });

  it("says which section the reporting strip offers a box in", () => {
    const wall2 = buildQuickSelectWall(input({
      tabs: [tab(1, "Brain")],
      findings: [box(20, {
        studyType: "Brain", studyTabId: 1, field: "impression",
        findingText: "Right MCA territory restriction.", impressionText: "Acute infarct.",
      })],
    }));
    const group = wall2.groups[0]!;
    expect(group.sections.findings[0]!.offeredHere).toBe(false);
    expect(group.sections.impression[0]!.offeredHere).toBe(true);
  });

  it("marks the box that writes no sentence anywhere instead of hiding it", () => {
    const wall3 = buildQuickSelectWall(input({
      tabs: [tab(1, "LS Spine")],
      findings: [box(21, { studyType: "LS Spine", studyTabId: 1, label: "Levels", sonKind: "list" })],
    }));
    expect(wall3.groups[0]!.sections.findings[0]!.writesNothing).toBe(true);
  });
});

describe("filterQuickSelectWall — find the button wherever it lives", () => {
  const wall = buildQuickSelectWall(input({
    tabs: [tab(1, "Brain"), tab(2, "Thyroid", { isActive: false })],
    findings: [
      box(30, { studyType: "Brain", studyTabId: 1, label: "Infarct", findingText: "DWI bright." }),
      box(31, { studyType: "Brain", studyTabId: 1, label: "Normal", findingText: "Unremarkable." }),
      box(32, { studyType: "Thyroid", studyTabId: 2, label: "Thyroid nodule", mnemonic: "TN", findingText: "Solid nodule." }),
    ],
    protocols: [protocol(90, { studyType: "Brain", studyTabId: 1, name: "MRI Brain Trauma" })],
  }));

  it("keeps only the boxes whose wording matches, and drops studies with none", () => {
    const searched = filterQuickSelectWall(wall, "infarct");
    expect(searched.groups.map((g) => [g.name, g.boxCount])).toEqual([["Brain", 1]]);
    expect(searched.groups[0]!.sections.findings.map((e) => e.box.label)).toEqual(["Infarct"]);
  });

  it("searches the switched-off studies too, because that is where the box is", () => {
    const searched = filterQuickSelectWall(wall, "nodule");
    expect(searched.groups.map((g) => g.name)).toEqual(["Thyroid"]);
    expect(searched.collapsed.map((g) => g.name)).toEqual(["Thyroid"]);
  });

  it("matches the mnemonic the chip shows", () => {
    expect(filterQuickSelectWall(wall, "tn").groups.map((g) => g.name)).toEqual(["Thyroid"]);
  });

  it("shows the whole study when the query names it, protocols included", () => {
    const searched = filterQuickSelectWall(wall, "brain");
    const brain = searched.groups.find((g) => g.name === "Brain")!;
    expect(brain.boxCount).toBe(2);
    expect(brain.protocols).toHaveLength(1);
  });

  it("leaves the unfiltered wall alone for an empty query", () => {
    expect(filterQuickSelectWall(wall, "   ")).toBe(wall);
  });
});

/**
 * The matcher is scored against the clinic's own catalogue, read live off
 * `GET /api/radiology/quick-select`: the tab names below are the actual strings,
 * along with the names some boxes carry that no tab answers to. A matcher that
 * only passes invented fixtures is how a "match by name" rule ends up filing
 * Pneumothorax under the PA view.
 */
describe("proposeStudyTabForBox — scored on the stranded names in production", () => {
  const ACTIVE_TABS = [
    tab(1, "Brain"), tab(2, "Cervical Spine"), tab(3, "Dorsal Spine"), tab(4, "LS Spine"),
    tab(5, "Whole Spine"), tab(6, "Spine"), tab(7, "Dorso-Lumbar Spine"), tab(8, "Whole Abdomen"),
    tab(9, "CT Brain Plain"), tab(10, "CT Brain Contrast"), tab(11, "CT Stroke"),
    tab(12, "CT Angiography Brain"), tab(13, "CT Trauma"), tab(14, "X-Ray Chest PA"),
    tab(15, "X-Ray Chest AP"), tab(16, "X-Ray KUB"), tab(17, "X-Ray Knee"), tab(18, "X-Ray Clavicle"),
    tab(19, "X-Ray Cervical Spine"), tab(20, "X-Ray Dorsal Spine"), tab(21, "X-Ray Lumbar Spine"),
    tab(22, "Head & Neck"), tab(23, "LS SPINE L4-5 MILD & L5-S1 SEVERE"),
    // The two the stranded rows name most often, switched off.
    tab(100, "Knee", { isActive: false }), tab(101, "Chest X-Ray", { isActive: false }),
  ];

  it("files the views-only name under the examination that exists", () => {
    expect(proposeStudyTabForBox({ studyType: "X-Ray Knee AP/Lat" }, ACTIVE_TABS)?.name).toBe("X-Ray Knee");
  });

  it("refuses a name several switched-on studies share, rather than picking one", () => {
    expect(proposeStudyTabForBox({ studyType: "Chest" }, ACTIVE_TABS)).toBeNull();
    expect(proposeStudyTabForBox({ studyType: "OB" }, ACTIVE_TABS)).toBeNull();
    expect(proposeStudyTabForBox({ studyType: "PNS" }, ACTIVE_TABS)).toBeNull();
  });

  it("never files the every-study sentinel", () => {
    expect(proposeStudyTabForBox({ studyType: "" }, ACTIVE_TABS)).toBeNull();
  });

  it("never re-files a row that already has a tab", () => {
    expect(proposeStudyTabForBox({ studyType: "X-Ray Knee AP/Lat", studyTabId: 100 }, ACTIVE_TABS)).toBeNull();
  });

  it("will not file a box under a switched-off tab, where it would stay unreachable", () => {
    const tabs = [tab(1, "Brain"), tab(2, "CT Chest Plain", { isActive: false })];
    expect(proposeStudyTabForBox({ studyType: "CT Chest" }, tabs)).toBeNull();
  });
});

/**
 * The decision panel has to show every study the stranded name could mean, and
 * only those: a 23-row dropdown for "Chest" is the same water again.
 */
describe("filingChoicesForName — the shortlist behind each decision", () => {
  const TABS = [
    tab(1, "Brain"), tab(2, "X-Ray Chest PA"), tab(3, "X-Ray Chest AP"), tab(4, "X-Ray Knee"),
    tab(5, "Knee", { isActive: false }),
  ];

  it("preselects the only study a views-only name can mean", () => {
    const choice = filingChoicesForName("X-Ray Knee AP/Lat", TABS);
    expect(choice.proposal?.name).toBe("X-Ray Knee");
    expect(choice.candidates.map((t) => t.name)).toEqual(["X-Ray Knee"]);
  });

  it("lists both chest films and preselects neither", () => {
    const choice = filingChoicesForName("Chest", TABS);
    expect(choice.candidates.map((t) => t.name)).toEqual(["X-Ray Chest PA", "X-Ray Chest AP"]);
    expect(choice.proposal).toBeNull();
  });

  it("never offers a switched-off study as somewhere to file a box", () => {
    for (const name of ["X-Ray Knee AP/Lat", "Chest"]) {
      expect(filingChoicesForName(name, TABS).candidates.every((t) => t.isActive)).toBe(true);
    }
  });

  it("falls back to every switched-on study when the name means nothing to the matcher", () => {
    const choice = filingChoicesForName("OB", TABS);
    expect(choice.proposal).toBeNull();
    expect(choice.candidates.map((t) => t.name)).toEqual(["Brain", "X-Ray Chest PA", "X-Ray Chest AP", "X-Ray Knee"]);
  });

  it("keeps the every-study sentinel out of the decisions", () => {
    expect(filingChoicesForName("", TABS).candidates).toEqual([]);
  });
});
