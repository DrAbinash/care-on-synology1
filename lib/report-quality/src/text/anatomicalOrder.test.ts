/**
 * One cranio-caudal order, shared by the Impression sorter and the Composer.
 *
 * The reason this table lives here is that two surfaces now ask the same question, and
 * the second one asks it about text the radiologist is going to sign. So the tests are
 * in two halves: the migrated comparator must answer EXACTLY as the shipped one did
 * (half one — a reorder that silently changes which sentence prints first is a
 * production change dressed as a refactor), and the ordering the Composer needs must
 * actually put the anatomy in anatomical order without ever losing or inventing a row
 * (half two).
 *
 * Every case is synthetic prose. None of it is a patient.
 */
import { describe, expect, it } from "vitest";
import {
  anatomicalSortKey,
  compareAnatomical,
  levelSortKey,
  namesSpineLevel,
  orderAnatomically,
} from "./anatomicalOrder";

/**
 * `levelSortKey` verbatim as it stood in
 * `artifacts/diagnostic-erp/src/lib/impressionPriority.ts` before it moved here. Copied
 * on purpose: a control that imports the module under test proves nothing about the
 * table it replaced.
 */
const SHIPPED_LEVEL_BASES = { c: 100, t: 200, l: 300, s: 400 } as const;
function shippedLevelSortKey(line: string): number {
  const m = /\b([ctls])\s*(\d{1,2})\b/i.exec((line ?? "").trim());
  if (!m) return Number.MAX_SAFE_INTEGER;
  const letter = m[1]!.toLowerCase() as keyof typeof SHIPPED_LEVEL_BASES;
  return SHIPPED_LEVEL_BASES[letter] + Number(m[2]);
}

const EVERY_LEVEL = [
  ...["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8"],
  ...Array.from({ length: 13 }, (_, i) => `T${i + 1}`),
  ...Array.from({ length: 6 }, (_, i) => `L${i + 1}`),
  ...Array.from({ length: 5 }, (_, i) => `S${i + 1}`),
];

const PROSE = [
  "L4-L5: Disc bulge with bilateral lateral recess narrowing.",
  "L5-S1 broad-based posterior protrusion, 4 mm.",
  "C5-C6 left foraminal disc protrusion contacting the exiting root.",
  "T12-L1 compression fracture with mild loss of height.",
  "Small L2 listhesis.",
  "No significant disc bulge or protrusion is seen.",
  "The visualised lung bases are clear.",
  "Conus ends normally at L1.",
  "Mild facet arthropathy at multiple levels.",
  "s3",
  "L 4",
  "S12",
  "",
  "PLIF at L4-5",
];

describe("the moved comparator is the shipped comparator", () => {
  it("answers identically for every cervical, thoracic, lumbar and sacral level", () => {
    for (const level of EVERY_LEVEL) {
      expect(levelSortKey(level), level).toBe(shippedLevelSortKey(level));
    }
  });

  it("answers identically for the sentences a real report carries", () => {
    for (const line of PROSE) {
      expect(levelSortKey(line), line).toBe(shippedLevelSortKey(line));
    }
  });

  it("keeps the cranio-caudal ordering the Impression sorter depends on", () => {
    const ordered = [
      "S1",
      "L5-S1 broad-based posterior protrusion.",
      "L4-L5 disc bulge.",
      "T12-L1 fracture.",
      "C5-C6 protrusion.",
      "C1",
    ].sort((a, b) => levelSortKey(a) - levelSortKey(b));
    expect(ordered.map((x) => levelSortKey(x))).toEqual([...ordered.map((x) => levelSortKey(x))].sort((a, b) => a - b));
    expect(ordered[0]).toBe("C1");
    expect(ordered[ordered.length - 1]).toBe("S1");
  });

  it("still sends an unlevelled sentence last, which is where a summary belongs", () => {
    expect(levelSortKey("No significant abnormality is seen.")).toBe(Number.MAX_SAFE_INTEGER);
    expect(namesSpineLevel("L4-L5 disc bulge.")).toBe(true);
    expect(namesSpineLevel("The lung bases are clear.")).toBe(false);
  });
});

describe("anatomicalSortKey reads the structured row before the prose", () => {
  it("takes the row's own level when it has one", () => {
    const key = anatomicalSortKey({
      region: "LS Spine",
      level: "L4-L5",
      text: "Facet arthropathy at L5-S1, per the wording.",
    });
    expect(key.level).toBe(levelSortKey("L4"));
  });

  it("falls back to the level named in the sentence when the field was never resolved", () => {
    const key = anatomicalSortKey({ region: "LS Spine", level: "", text: "Broad-based disc bulge at L5-S1." });
    expect(key.level).toBe(levelSortKey("L5"));
  });

  it("puts the brain above the spine and the cervical above the lumbar", () => {
    const brain = anatomicalSortKey({ region: "Brain" });
    const cervical = anatomicalSortKey({ region: "Cervical Spine", level: "C5-C6" });
    const lumbar = anatomicalSortKey({ region: "LS Spine", level: "L4-L5" });
    const cmp = (a: typeof brain, b: typeof brain) => compareAnatomical(a, b);
    expect(cmp(brain, cervical)).toBeLessThan(0);
    expect(cmp(cervical, lumbar)).toBeLessThan(0);
  });
});

describe("orderAnatomically arranges rows without touching what they say", () => {
  const rows = [
    { id: "s1", region: "LS Spine", level: "L5-S1", text: "Broad-based posterior protrusion." },
    { id: "s2", region: "LS Spine", level: "L4-L5", text: "Disc bulge with lateral recess narrowing." },
    { id: "s3", region: "LS Spine", level: "", text: "Mild facet arthropathy at multiple levels." },
    { id: "s4", region: "LS Spine", level: "L1-L2", text: "Conus ends normally." },
  ];

  it("orders by level, not by the order the boxes were clicked", () => {
    expect(orderAnatomically(rows).map((r) => r.id)).toEqual(["s4", "s2", "s1", "s3"]);
  });

  it("loses nothing and invents nothing", () => {
    const out = orderAnatomically(rows);
    expect(out).toHaveLength(rows.length);
    expect([...out].sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      [...rows].sort((a, b) => a.id.localeCompare(b.id)),
    );
  });

  it("is stable: equal anatomy keeps the supplied chronology", () => {
    const twins = [
      { id: "first", region: "LS Spine", level: "L4-L5", text: "Disc bulge." },
      { id: "second", region: "LS Spine", level: "L4-L5", text: "Facet hypertrophy." },
    ];
    expect(orderAnatomically(twins).map((r) => r.id)).toEqual(["first", "second"]);
    expect(orderAnatomically([...twins].reverse()).map((r) => r.id)).toEqual(["second", "first"]);
  });

  it("is a no-op when nothing in the set names an anatomy", () => {
    const flat = [
      { id: "a", region: "", level: "", text: "Study performed without contrast." },
      { id: "b", region: "", level: "", text: "Patient tolerated the examination well." },
      { id: "c", region: "", level: "", text: "No prior images for comparison." },
    ];
    expect(orderAnatomically(flat).map((r) => r.id)).toEqual(["a", "b", "c"]);
  });

  it("reads the level out of prose when the row carries no structured field", () => {
    const proseOnly = [
      { id: "low", region: "LS Spine", text: "L5-S1 disc protrusion contacts the traversing root." },
      { id: "high", region: "LS Spine", text: "L3-L4 disc bulge." },
    ];
    expect(orderAnatomically(proseOnly).map((r) => r.id)).toEqual(["high", "low"]);
  });
});
