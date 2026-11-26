import { describe, expect, it } from "vitest";
import {
  chosenInstances,
  isElectronicFilmSeries,
  isLocalizerSeries,
  planSeriesPick,
  planTopUp,
  remainingInstances,
  sequenceRank,
  selectImageAnchors,
  type SeriesShape,
} from "./studyImageSelection";
import type { InstanceRef } from "./studySnapshot";

function series(seriesUid: string, modality: string, seriesNumber: number, count: number): InstanceRef[] {
  return Array.from({ length: count }, (_, k) => ({
    seriesUid,
    sopUid: `${seriesUid}-I${k + 1}`,
    modality,
    seriesNumber,
    instanceNumber: k + 1,
  }));
}

describe("structured image selection (Gate G6)", () => {
  it("every anchor carries series + SOP + frame provenance", () => {
    const anchors = selectImageAnchors(series("S1", "US", 1, 5));
    expect(anchors.length).toBeGreaterThan(0);
    for (const a of anchors) {
      expect(a.seriesUid).toBeTruthy();
      expect(a.sopUid).toBeTruthy();
      expect(a.frameNumber).toBe(1);
    }
  });

  it("representative strategy picks the single middle instance per series", () => {
    const anchors = selectImageAnchors(series("S1", "US", 1, 5), { strategy: "representative" });
    expect(anchors).toHaveLength(1);
    expect(anchors[0].sopUid).toBe("S1-I3"); // middle of 5
  });

  it("modality-aware takes multiple slices from a cross-sectional (CT/MR) series", () => {
    const anchors = selectImageAnchors(series("S1", "CT", 1, 20), { strategy: "modality-aware", modality: "CT" });
    expect(anchors.length).toBe(3); // MAX_SLICES_PER_SERIES
    expect(new Set(anchors.map((a) => a.sopUid)).size).toBe(3); // distinct slices
  });

  it("modality-aware takes one representative for a projection modality (CR/US/MG)", () => {
    const anchors = selectImageAnchors(series("S1", "CR", 1, 10), { strategy: "modality-aware", modality: "CR" });
    expect(anchors).toHaveLength(1);
  });

  it("respects the maxImages cap across many series", () => {
    const many: InstanceRef[] = [];
    for (let s = 1; s <= 30; s++) many.push(...series(`S${s}`, "US", s, 3));
    const anchors = selectImageAnchors(many, { maxImages: 20 });
    expect(anchors.length).toBeLessThanOrEqual(20);
  });

  it("visits series in a stable order (seriesNumber then UID)", () => {
    const mixed = [...series("Sb", "US", 2, 1), ...series("Sa", "US", 1, 1)];
    const anchors = selectImageAnchors(mixed, { strategy: "representative" });
    expect(anchors.map((a) => a.seriesUid)).toEqual(["Sa", "Sb"]);
  });

  it("returns nothing for an empty study", () => {
    expect(selectImageAnchors([])).toEqual([]);
  });

  it("skips instances missing a SOP UID", () => {
    const bad: InstanceRef[] = [{ seriesUid: "S1", sopUid: "", modality: "US", seriesNumber: 1, instanceNumber: 1 }];
    expect(selectImageAnchors(bad)).toEqual([]);
  });
});

/**
 * Names below are this clinic's real protocol strings as counted in Orthanc on
 * 2026-11-26 (1,496 non-film MR series over 22-26 Nov), with synthetic UIDs.
 */
function named(
  seriesUid: string,
  description: string,
  seriesNumber: number,
  count: number,
): InstanceRef[] {
  return Array.from({ length: count }, (_, k) => ({
    seriesUid,
    sopUid: `${seriesUid}-I${k + 1}`,
    modality: "MR",
    seriesNumber,
    instanceNumber: k + 1,
    seriesDescription: description,
  }));
}

function shapes(instances: InstanceRef[]): SeriesShape[] {
  const by = new Map<string, SeriesShape>();
  for (const i of instances) {
    const cur = by.get(i.seriesUid);
    if (cur) cur.instanceCount = (cur.instanceCount ?? 0) + 1;
    else {
      by.set(i.seriesUid, {
        seriesUid: i.seriesUid,
        seriesNumber: i.seriesNumber ?? null,
        seriesDescription: i.seriesDescription ?? null,
        instanceCount: 1,
      });
    }
  }
  return [...by.values()];
}

const BRAIN_STUDY: InstanceRef[] = [
  ...named("S-scout", "gre scout", 1, 5),
  ...named("S-t1ax", "T1_AXIAL", 301, 20),
  ...named("S-t2ax", "T2 AXIAL", 401, 25),
  ...named("S-flair", "FLAIR-Axial", 501, 22),
  ...named("S-dwi", "epi_dwi_tra_b1000", 601, 18),
  ...named("S-adc", "epi_dwi_tra_ADC", 602, 18),
  ...named("S-swi", "SWI_TRA_SWI", 701, 24),
  ...named("S-film", "Electronic film_20261126170018", 8002, 4),
];

/** Series order in which frames actually reached the model, first occurrence only. */
function firstSeenOrder(anchors: { seriesUid: string }[]): string[] {
  const order: string[] = [];
  for (const a of anchors) if (!order.includes(a.seriesUid)) order.push(a.seriesUid);
  return order;
}

describe("Electronic film first (owner ruling 2026-11-26)", () => {
  it("sends every sheet of the film before any acquisition series", () => {
    const anchors = selectImageAnchors(BRAIN_STUDY, { modality: "MR", maxImages: 6 });
    expect(anchors.filter((a) => a.isElectronicFilm).map((a) => a.sopUid))
      .toEqual(["S-film-I1", "S-film-I2", "S-film-I3", "S-film-I4"]);
    expect(anchors.slice(0, 4).every((a) => a.isElectronicFilm)).toBe(true);
  });

  it("spends only what is left of the budget on sequences after the film", () => {
    const anchors = selectImageAnchors(BRAIN_STUDY, { modality: "MR", maxImages: 6 });
    expect(anchors).toHaveLength(6);
    expect(anchors.filter((a) => a.isElectronicFilm)).toHaveLength(4);
    // 2 slots remain, and the highest-ranked sequence takes both as real slices.
    expect(firstSeenOrder(anchors.filter((a) => !a.isElectronicFilm))).toEqual(["S-flair"]);
    expect(anchors.filter((a) => !a.isElectronicFilm).map((a) => a.sopUid))
      .toEqual(["S-flair-I8", "S-flair-I15"]);
  });

  it("takes the newest film session, not an older capture of the same layout", () => {
    const two = [
      ...named("S-film-old", "Electronic film_20261126110000", 8001, 6),
      ...named("S-film-new", "Electronic film_20261126190000", 8002, 3),
      ...named("S-flair", "FLAIR-Axial", 501, 20),
    ];
    const anchors = selectImageAnchors(two, { modality: "MR", maxImages: 4 });
    expect(anchors.map((a) => a.sopUid)).toEqual(["S-film-new-I1", "S-film-new-I2", "S-film-new-I3", "S-flair-I11"]);
    expect(anchors.some((a) => a.seriesUid === "S-film-old")).toBe(false);
  });

  it("drops the scout while named sequences can still carry the budget", () => {
    const anchors = selectImageAnchors(BRAIN_STUDY, { modality: "MR", maxImages: 20 });
    expect(anchors).toHaveLength(20);
    expect(anchors.some((a) => a.seriesUid === "S-scout")).toBe(false);
    expect(anchors.filter((a) => a.isElectronicFilm)).toHaveLength(4);

    // Even with budget left over, the scout is held back while named sequences exist.
    const scout = planSeriesPick(shapes(BRAIN_STUDY), { modality: "MR", maxImages: 40 })
      .find((p) => p.seriesUid === "S-scout")!;
    expect(scout.take).toBe(0);
    expect(scout.localizer).toBe(true);
    expect(scout.reason).toContain("localizer");
  });

  it("falls back to the scout when the study has nothing else to send", () => {
    const onlyScout = BRAIN_STUDY.filter((i) => i.seriesUid === "S-scout");
    const anchors = selectImageAnchors(onlyScout, { modality: "MR", maxImages: 20 });
    expect(anchors).toHaveLength(3);
    expect(anchors.every((a) => a.seriesUid === "S-scout")).toBe(true);
  });

  it("ranks FLAIR, DWI/ADC and SWI ahead of T1/T2 when there is no film", () => {
    const noFilm = BRAIN_STUDY.filter((i) => !i.seriesUid.startsWith("S-film"));
    const order = firstSeenOrder(selectImageAnchors(noFilm, { modality: "MR", maxImages: 20 }));
    expect(order).toEqual(["S-flair", "S-dwi", "S-adc", "S-swi", "S-t1ax", "S-t2ax"]);
    expect(order.includes("S-scout")).toBe(false);
  });

  it("keeps the old acquisition-order behaviour when Orthanc sends no descriptions", () => {
    const blind = selectImageAnchors(series("S1", "MR", 1, 20), { modality: "MR", maxImages: 20 });
    expect(blind).toHaveLength(3);
    expect(blind.every((a) => !a.isElectronicFilm)).toBe(true);
  });

  // The interactive draft has a 6-frame ceiling, so it asks for breadth: one
  // frame per named sequence rather than three from two of them.
  it("covers one frame per sequence in representative mode, and still drops the scout", () => {
    const anchors = selectImageAnchors(BRAIN_STUDY, {
      modality: "MR",
      maxImages: 6,
      strategy: "representative",
    });
    expect(anchors).toHaveLength(6);
    expect(anchors.filter((a) => a.isElectronicFilm)).toHaveLength(4);
    expect(firstSeenOrder(anchors)).toEqual(["S-film", "S-flair", "S-dwi"]);
    expect(anchors.some((a) => a.seriesUid === "S-scout")).toBe(false);
  });

  it("holds the scout back in representative mode as well", () => {
    const noFilm = BRAIN_STUDY.filter((i) => !i.seriesUid.startsWith("S-film"));
    const order = firstSeenOrder(
      selectImageAnchors(noFilm, { modality: "US", maxImages: 20, strategy: "representative" }),
    );
    expect(order).toEqual(["S-flair", "S-dwi", "S-adc", "S-swi", "S-t1ax", "S-t2ax"]);
  });

  it("plans a study it has not listed instances for, and says why", () => {
    const plan = planSeriesPick(
      [
        { seriesUid: "F", seriesDescription: "Electronic film_20261126170018", seriesNumber: 8002 },
        { seriesUid: "A", seriesDescription: "gre scout", seriesNumber: 1 },
        { seriesUid: "B", seriesDescription: "FLAIR-Axial", seriesNumber: 501 },
      ],
      { modality: "MR", maxImages: 6 },
    );
    expect(plan.map((p) => [p.seriesUid, p.take])).toEqual([["F", 6], ["B", 0], ["A", 0]]);
    expect(plan[0].film).toBe(true);
    expect(plan[0].reason).toContain("Electronic film");
    expect(plan.find((p) => p.seriesUid === "A")!.localizer).toBe(true);
  });

  it("recognises the film and scout names this scanner actually writes", () => {
    expect(isElectronicFilmSeries("Electronic film_20261124182926")).toBe(true);
    expect(isElectronicFilmSeries("gre scout")).toBe(false);
    expect(isLocalizerSeries("III gre scout")).toBe(true);
    expect(isLocalizerSeries("T-spine EasyScout Cor MPR")).toBe(true);
    expect(isLocalizerSeries("SWI_TRA_LocalP")).toBe(true);
    expect(isLocalizerSeries("SWI_TRA_MinIP")).toBe(false);
    expect(isLocalizerSeries("Electronic film_20261126170018")).toBe(false);
    expect(sequenceRank("epi_dwi_tra_b0")).toBe(1);
    expect(sequenceRank("FLAIR-Axial")).toBe(0);
    expect(sequenceRank("T2_SAG L SPINE")).toBe(4);
    expect(sequenceRank("new series1")).toBe(5);
  });
});

/**
 * The owner's condition on the film rule: it is an enhancement, never a
 * dependency. Measured 2026-11-26, 3 of 65 recent MR studies have no Electronic
 * film series at all, and a Secondary Capture sheet is the one thing in this
 * pipeline Orthanc can be asked for and refuse to draw — so both have to leave
 * the draft with the same frames it would have got without the film.
 */
describe("Electronic film absent or unusable — fallback", () => {
  const NO_FILM = BRAIN_STUDY.filter((r) => r.seriesUid !== "S-film");

  it("a study with no film series sends the ranked sequences, full budget", () => {
    const anchors = selectImageAnchors(NO_FILM, { modality: "MR", maxImages: 6, strategy: "representative" });
    expect(anchors).toHaveLength(6);
    expect(anchors.some((a) => a.isElectronicFilm)).toBe(false);
    expect(firstSeenOrder(anchors)).toEqual(["S-flair", "S-dwi", "S-adc", "S-swi", "S-t1ax", "S-t2ax"]);
  });

  it("a film series with zero instances is planned at zero and never starves the rest", () => {
    const plan = planSeriesPick(
      [
        { seriesUid: "S-film", seriesNumber: 8002, seriesDescription: "Electronic film_20261126170018", instanceCount: 0 },
        ...shapes(NO_FILM),
      ],
      { modality: "MR", maxImages: 6, strategy: "representative" },
    );
    expect(plan.find((p) => p.seriesUid === "S-film")!.take).toBe(0);
    expect(plan.filter((p) => p.take > 0).map((p) => p.seriesUid))
      .toEqual(["S-flair", "S-dwi", "S-adc", "S-swi", "S-t1ax", "S-t2ax"]);
  });

  it("gives an unreadable film's frames to the sequences that got none, breadth first", () => {
    const picks = planSeriesPick(shapes(BRAIN_STUDY), { modality: "MR", maxImages: 6, strategy: "representative" });
    expect(picks.find((p) => p.seriesUid === "S-film")!.take).toBe(4);

    // The film was asked for 4 sheets and drew none; FLAIR and DWI each sent one.
    const top = planTopUp(picks, {
      deliveredBySeriesUid: { "S-flair": 1, "S-dwi": 1 },
      remainingBySeriesUid: {
        "S-film": 4, "S-flair": 21, "S-dwi": 17, "S-adc": 18,
        "S-swi": 24, "S-t1ax": 19, "S-t2ax": 24, "S-scout": 4,
      },
      deficit: 6 - 2,
    });
    expect(top.map((p) => [p.seriesUid, p.take])).toEqual([
      ["S-adc", 1], ["S-swi", 1], ["S-t1ax", 1], ["S-t2ax", 1],
    ]);
    expect(top.every((p) => p.seriesUid !== "S-film")).toBe(true);
    expect(top.every((p) => !p.localizer)).toBe(true);
    expect(top[0].reason).toContain("fallback");
  });

  it("replaces a lost frame with the next-ranked sequence, not a second FLAIR slice", () => {
    const picks = planSeriesPick(shapes(NO_FILM), { modality: "MR", maxImages: 3, strategy: "representative" });
    expect(picks.filter((p) => p.take > 0).map((p) => p.seriesUid)).toEqual(["S-flair", "S-dwi", "S-adc"]);

    // FLAIR and DWI sent; the ADC series was asked and drew nothing.
    const remaining: Record<string, number> = {};
    for (const p of picks) remaining[p.seriesUid] = p.instanceCount ?? 0;
    const top = planTopUp(picks, {
      deliveredBySeriesUid: { "S-flair": 1, "S-dwi": 1 },
      remainingBySeriesUid: remaining,
      deficit: 1,
    });
    expect(top.map((p) => [p.seriesUid, p.take])).toEqual([["S-swi", 1]]);
    expect(top.some((p) => p.seriesUid === "S-adc")).toBe(false);
  });

  it("sends a scout as the last resort when only the scout has frames left", () => {
    const picks = planSeriesPick(shapes(BRAIN_STUDY), { modality: "MR", maxImages: 6, strategy: "representative" });
    const top = planTopUp(picks, {
      deliveredBySeriesUid: { "S-film": 2 },
      remainingBySeriesUid: { "S-scout": 3 },
      deficit: 2,
    });
    expect(top.map((p) => [p.seriesUid, p.take])).toEqual([["S-scout", 2]]);
  });

  it("never repeats a frame: fallback instances exclude what was already sent, middle-out", () => {
    const refs = named("S-flair", "FLAIR-Axial", 501, 9);
    const first = chosenInstances({ film: false, take: 1 }, refs);
    expect(first.map((i) => i.sopUid)).toEqual(["S-flair-I5"]);

    const left = remainingInstances(refs, new Set(first.map((i) => i.sopUid)));
    expect(left.map((i) => i.sopUid)).toEqual([
      "S-flair-I4", "S-flair-I6", "S-flair-I3", "S-flair-I7", "S-flair-I2", "S-flair-I8", "S-flair-I1", "S-flair-I9",
    ]);
    expect(left.some((i) => i.sopUid === "S-flair-I5")).toBe(false);
  });

  it("returns no fallback when the budget is already full", () => {
    const picks = planSeriesPick(shapes(BRAIN_STUDY), { modality: "MR", maxImages: 6, strategy: "representative" });
    expect(planTopUp(picks, { deliveredBySeriesUid: {}, remainingBySeriesUid: { "S-adc": 18 }, deficit: 0 })).toEqual([]);
    expect(planTopUp(picks, { deliveredBySeriesUid: {}, remainingBySeriesUid: {}, deficit: 4 })).toEqual([]);
  });
});
