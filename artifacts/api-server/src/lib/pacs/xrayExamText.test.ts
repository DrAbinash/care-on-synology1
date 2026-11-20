/**
 * Does this film and this bill name the same body part?
 *
 * The film side is the Filmplus console's own flattened text (`C-SpineAP`), the
 * bill side is the catalogue's prose (`X-RAY CERVICAL SPINE AP/LAT`), and both
 * strings are copied from production rows measured on 19 Nov 2026 — the eight
 * descriptions that made up the unlinked CR/DX population and the four bill names
 * they belonged to.
 *
 * What is being protected: the word-level leg in `matchingEngine` cannot join
 * these two because they share no token, and that is why two bills for one
 * patient on one day tie and the gap rule refuses both. The region leg is what
 * breaks that tie, so it has to be right about which parts are the same part —
 * and equally right about staying silent when a side names nothing.
 */
import { describe, expect, it } from "vitest";
import {
  EXAM_REGION_MISMATCH_PREFIX,
  EXAM_REGION_REASON,
  compareExamText,
  examRegions,
  examTokens,
} from "./xrayExamText";

describe("examTokens", () => {
  it("undoes the console's camelCase flattening", () => {
    expect(examTokens("Chest-AbdPA")).toEqual(["CHEST", "ABD", "PA"]);
    expect(examTokens("Ped. ChestPA")).toEqual(["PED", "CHEST", "PA"]);
    expect(examTokens("AbdomenSupine KUB")).toEqual(["ABDOMEN", "SUPINE", "KUB"]);
    expect(examTokens("SinusesWaters")).toEqual(["SINUSES", "WATERS"]);
  });

  it("glues a single-letter prefix to the word it qualifies", () => {
    // `C-Spine` is one concept; splitting it at the hyphen would leave a stray
    // `C` and a bare `SPINE`, and a bare spine deliberately names nothing.
    expect(examTokens("C-SpineAP")).toEqual(["CSPINE", "AP"]);
    expect(examTokens("L-SpineAP")).toEqual(["LSPINE", "AP"]);
  });

  it("keeps a real hyphenated word in prose", () => {
    expect(examTokens("X-RAY LS SPINE AP/LAT")).toEqual(["XRAY", "LS", "SPINE", "AP", "LAT"]);
  });

  it("returns nothing for nothing", () => {
    expect(examTokens(null)).toEqual([]);
    expect(examTokens("   ")).toEqual([]);
  });
});

describe("examRegions", () => {
  it("reads each measured film description", () => {
    expect(examRegions("C-SpineAP")).toEqual(["CERVICAL_SPINE"]);
    expect(examRegions("L-SpineAP")).toEqual(["LUMBAR_SPINE"]);
    expect(examRegions("Ped. ChestPA")).toEqual(["CHEST"]);
    expect(examRegions("Chest-AbdPA")).toEqual(["CHEST", "ABDOMEN"]);
    expect(examRegions("AbdomenSupine KUB")).toEqual(["ABDOMEN"]);
    expect(examRegions("SkullLAT")).toEqual(["SKULL"]);
    expect(examRegions("SinusesWaters")).toEqual(["SINUSES"]);
    expect(examRegions("FingersAP")).toEqual(["WRIST_HAND"]);
    expect(examRegions("AnkleAP")).toEqual(["LEG_ANKLE_FOOT"]);
    expect(examRegions("AbdomenErect AP")).toEqual(["ABDOMEN"]);
  });

  it("reads each measured bill name", () => {
    expect(examRegions("X-RAY CERVICAL SPINE AP/LAT")).toEqual(["CERVICAL_SPINE"]);
    expect(examRegions("CHEST X-RAY")).toEqual(["CHEST"]);
    expect(examRegions("X-RAY KUB")).toEqual(["ABDOMEN"]);
    expect(examRegions("X-RAY PNS")).toEqual(["SINUSES"]);
    expect(examRegions("X-RAY LS SPINE")).toEqual(["LUMBAR_SPINE"]);
    expect(examRegions("X-RAY SKULL LAT")).toEqual(["SKULL"]);
  });

  it("does not treat a bare SPINE as a region", () => {
    // C-Spine, D-Spine and LS Spine are three different films. Calling them one
    // region would link the wrong one with confidence.
    expect(examRegions("X-RAY SPINE")).toEqual([]);
    expect(examRegions("SPINE AP/LAT")).toEqual([]);
  });

  it("does not treat a projection or a print artefact as a region", () => {
    expect(examRegions("XRAY AP/LAT")).toEqual([]);
    expect(examRegions("X RAY ERECT/SUPINE")).toEqual([]);
    // Every Orthanc print forward carries this description, so a region read out
    // of it would be invented.
    expect(examRegions("Print Job dicom:1.2.826.0.1.3680043.8.498.1234567890123456789012")).toEqual([]);
    expect(examRegions("SELFTEST only")).toEqual([]);
  });

  it("separates the thoracic spine from the chest", () => {
    // THORAX is a chest alias and THORACIC is a spine alias: a dorsal-spine film
    // must not agree with a chest bill.
    expect(examRegions("X-RAY THORACIC SPINE")).toEqual(["THORACIC_SPINE"]);
    expect(examRegions("X-RAY DORSAL SPINE")).toEqual(["THORACIC_SPINE"]);
  });

  it("keeps one spine concept per name, not one per neighbour", () => {
    // The cross-word false positives, both measured against the first version of
    // this dictionary: `CERVICAL SPINE` joined is `CERVICALSPINE`, which contains
    // `LSPINE`, and `THORACIC SPINE` contains `CSPINE`. A leg meant to separate
    // the patient's cervical film from his lumbar one cannot do it if each bill
    // claims three spines.
    expect(examRegions("X-RAY CERVICAL SPINE AP/LAT")).toEqual(["CERVICAL_SPINE"]);
    expect(examRegions("X-RAY LUMBAR SPINE AP")).toEqual(["LUMBAR_SPINE"]);
    expect(examRegions("X-RAY THORACIC SPINE")).not.toContain("CERVICAL_SPINE");
    expect(examRegions("X-RAY CERVICAL SPINE")).not.toContain("LUMBAR_SPINE");
  });

  it("reaches one concept through the console's hyphen as through the desk's space", () => {
    // `LS SPINE`, `L-S SPINE` and `LSSPINE` are one request written three ways.
    expect(examRegions("X-RAY LS SPINE")).toEqual(["LUMBAR_SPINE"]);
    expect(examRegions("L-S SPINE AP")).toEqual(["LUMBAR_SPINE"]);
    expect(examRegions("LSSPINEAP")).toEqual(["LUMBAR_SPINE"]);
    expect(examRegions("L-SpineAP")).toEqual(["LUMBAR_SPINE"]);
  });
});

describe("compareExamText", () => {
  it("agrees across the console's flattening and the desk's prose", () => {
    expect(compareExamText("C-SpineAP", "X-RAY CERVICAL SPINE AP/LAT")).toMatchObject({
      agree: true,
      contradict: false,
    });
    expect(compareExamText("Ped. ChestPA", "CHEST X-RAY").agree).toBe(true);
    expect(compareExamText("AbdomenSupine KUB", "X-RAY KUB").agree).toBe(true);
    expect(compareExamText("SinusesWaters", "X-RAY PNS").agree).toBe(true);
    expect(compareExamText("Chest-AbdPA", "X-RAY CHEST").agree).toBe(true);
  });

  it("contradicts only when both sides named a part and none matched", () => {
    const c = compareExamText("C-SpineAP", "X-RAY KUB");
    expect(c).toMatchObject({ agree: false, contradict: true });
    expect(c.filmRegions).toEqual(["CERVICAL_SPINE"]);
    expect(c.billRegions).toEqual(["ABDOMEN"]);
  });

  it("stays silent when either side names no part", () => {
    // `XRAY AP/LAT` bills and `Print Job dicom:` forwards are the common case
    // here. Scoring nothing is right; contradicting them would take a real
    // patient's own film away from him because of a gap in the text.
    for (const pair of [
      ["C-SpineAP", "XRAY AP/LAT"],
      ["Print Job dicom:1.2.826.0.1", "X-RAY KUB"],
      ["", "CHEST X-RAY"],
      ["C-SpineAP", ""],
    ] as const) {
      expect(compareExamText(pair[0], pair[1])).toMatchObject({ agree: false, contradict: false });
    }
  });

  it("agrees when one film names two parts and the bill names one of them", () => {
    // `Chest-AbdPA` is shot as one film for two billed lines sometimes; naming
    // either part is agreement, and it must not be read as a contradiction of
    // the other.
    const c = compareExamText("Chest-AbdPA", "X-RAY KUB");
    expect(c).toMatchObject({ agree: true, contradict: false });
  });
});

describe("the region leg's contract with the matcher", () => {
  it("has its own reason string, distinct from the keyword leg", () => {
    // Two legs that push the same text would be interchangeable, and the reason
    // a row linked would depend on which one happened to be checked first.
    expect(EXAM_REGION_REASON).not.toBe("Study description matches billing test name keywords");
    expect(EXAM_REGION_MISMATCH_PREFIX).toBe("EXAM_REGION_MISMATCH");
  });
});
