import { describe, it, expect } from "vitest";
import {
  normalizeRadiologyDictation,
  normalizeRadiologyDictationIdempotent,
  normalizeSpokenSpinalLevels,
  normalizeSpokenMeasurements,
  normalizeHouseSpellings,
  applySpokenPunctuationCommands,
  BRITISH_SPELLINGS,
  NEGATION_GUARD_PHRASES,
} from "./voiceDictationNormalize";

describe("spoken spinal levels", () => {
  it("normalizes L four L five / C five C six / D eleven D twelve / L five S one", () => {
    expect(normalizeSpokenSpinalLevels("disc at L four L five")).toContain("L4-L5");
    expect(normalizeSpokenSpinalLevels("C five C six")).toBe("C5-C6");
    expect(normalizeSpokenSpinalLevels("D eleven D twelve")).toBe("D11-D12");
    expect(normalizeSpokenSpinalLevels("T eleven T twelve")).toBe("T11-T12");
    expect(normalizeSpokenSpinalLevels("L five S one")).toBe("L5-S1");
  });

  it("normalizes L four five only when adjacent levels", () => {
    expect(normalizeSpokenSpinalLevels("at L four five")).toContain("L4-L5");
    expect(normalizeSpokenSpinalLevels("C six seven")).toContain("C6-C7");
    // Do not invent far-apart levels
    expect(normalizeSpokenSpinalLevels("L one five")).toBe("L one five");
  });

  it("never invents a level absent from the transcript", () => {
    expect(normalizeSpokenSpinalLevels("mild disc bulge")).toBe("mild disc bulge");
  });
});

describe("spoken measurements", () => {
  it("converts decimal word measurements", () => {
    expect(normalizeSpokenMeasurements("six point six millimeters")).toBe("6.6 mm");
    expect(normalizeSpokenMeasurements("twelve point seven millimeters")).toBe("12.7 mm");
    expect(normalizeSpokenMeasurements("four point eight centimeters")).toBe("4.8 cm");
    expect(normalizeSpokenMeasurements("eight millimeters")).toBe("8 mm");
  });

  it("formats × dimensions", () => {
    expect(normalizeSpokenMeasurements("twenty six point nine by twenty four point zero millimeters"))
      .toMatch(/26\.9 × 24\.0 mm/);
    expect(normalizeSpokenMeasurements("26.9 by 24.0 millimeters")).toBe("26.9 × 24.0 mm");
  });

  it("never hallucinates a different measurement value", () => {
    expect(normalizeSpokenMeasurements("6.6 mm")).toBe("6.6 mm");
  });

  it("converts BOTH dimensions, not just the one nearest the unit", () => {
    // The single-number pass used to convert only "three", leaving
    // "four by 3 mm" to be signed into a report.
    expect(normalizeSpokenMeasurements("four by three millimeters")).toBe("4 × 3 mm");
    expect(normalizeSpokenMeasurements("twenty six point nine by twenty four point zero millimeters"))
      .toBe("26.9 × 24.0 mm");
    expect(normalizeSpokenMeasurements("8x6 centimeters")).toBe("8 × 6 cm");
  });

  it("does not glue the separator when no unit follows the decimal", () => {
    // "26.9by 24.0 mm" is what an eaten \s* produced once the space was the
    // only thing separating the number from "by".
    expect(normalizeSpokenMeasurements("26.9 by 24.0 millimeters")).toBe("26.9 × 24.0 mm");
  });

  it("prints the units CARE prints: HU, cc, mL", () => {
    expect(normalizeSpokenMeasurements("fifty hounsfield units")).toBe("50 HU");
    expect(normalizeSpokenMeasurements("forty cubic centimeters")).toBe("40 cc");
    expect(normalizeSpokenMeasurements("twelve milliliters")).toBe("12 mL");
    // A short unit must keep its own dimension: 12 ml is a volume, not a length.
    expect(normalizeSpokenMeasurements("12 ml of free fluid")).toBe("12 mL of free fluid");
    expect(normalizeSpokenMeasurements("2 cc calcified nodule")).toBe("2 cc calcified nodule");
    // Bare "cubic centimetres" must be claimed before the centimetre pass runs,
    // or the report reads "cubic cm".
    expect(normalizeSpokenMeasurements("measured in cubic centimeters")).toBe("measured in cc");
  });
});

describe("CARE house spellings", () => {
  it("converts the American forms the speech engine prints", () => {
    expect(normalizeHouseSpellings("cerebral edema with mass effect")).toBe("cerebral oedema with mass effect");
    expect(normalizeHouseSpellings("an enhancing tumor with hemorrhage")).toBe(
      "an enhancing tumour with haemorrhage",
    );
    expect(normalizeHouseSpellings("ischemic changes and anemia")).toBe("ischaemic changes and anaemia");
    expect(normalizeHouseSpellings("a hematoma, hematogenous spread")).toBe("a haematoma, haematogenous spread");
  });

  it("keeps the capitalisation of the word it rewrites", () => {
    expect(normalizeHouseSpellings("Edema is present. tumor noted, edema noted.")).toBe(
      "Oedema is present. tumour noted, oedema noted.",
    );
  });

  it("leaves hemi- words and other terms alone", () => {
    // hemisphere / hemoglobin / hemothorax are CARE's own house forms; converting
    // them would be inventing a spelling nobody dictated.
    expect(normalizeHouseSpellings("right cerebral hemisphere haemoglobin normal")).toBe(
      "right cerebral hemisphere haemoglobin normal",
    );
    expect(normalizeHouseSpellings("no hemothorax")).toBe("no hemothorax");
  });

  it("is idempotent and runs inside the full normalize", () => {
    const out = normalizeRadiologyDictation("Edema around the tumor is ischemic.").normalizedTranscript;
    expect(out).toBe("Oedema around the tumour is ischaemic.");
    expect(normalizeRadiologyDictationIdempotent("Edema around the tumor is ischemic.")).toBe(out);
    for (const american of Object.keys(BRITISH_SPELLINGS)) {
      expect(BRITISH_SPELLINGS[american]).not.toMatch(/hemi/);
    }
  });

  it("does not touch a negation phrase it is guarding", () => {
    for (const phrase of NEGATION_GUARD_PHRASES) {
      expect(normalizeHouseSpellings(phrase)).toBe(phrase);
    }
  });
});

describe("punctuation commands are context-aware", () => {
  it("maps full stop / comma / new line", () => {
    expect(applySpokenPunctuationCommands("Hello full stop")).toContain("Hello.");
    expect(applySpokenPunctuationCommands("a comma b")).toMatch(/a, b/);
    expect(applySpokenPunctuationCommands("line one new line line two")).toContain("\n");
  });

  it("does not turn anatomical colon into punctuation", () => {
    expect(applySpokenPunctuationCommands("The colon appears mildly thickened.")).toMatch(/colon appears/i);
    expect(applySpokenPunctuationCommands("The colon appears mildly thickened.")).not.toMatch(/The\s*:/);
  });

  it("still allows bare colon as a command", () => {
    expect(applySpokenPunctuationCommands("Impression colon mild stenosis")).toMatch(/Impression:\s*mild/);
  });
});

describe("radiology clinical dictation examples", () => {
  const n = (s: string) => normalizeRadiologyDictation(s).normalizedTranscript;

  it("Spine", () => {
    expect(n("Mild diffuse disc bulge at L four L five causing bilateral neural foraminal narrowing."))
      .toMatch(/L4-L5/);
    expect(n("Grade 1 anterolisthesis of L4 over L5.")).toMatch(/anterolisthesis/i);
    expect(n("AP spinal canal diameter at L4-L5 measures six point seven millimeters."))
      .toMatch(/6\.7 mm/);
    expect(n("No significant spinal canal stenosis.")).toMatch(/^No significant spinal canal stenosis/i);
  });

  it("Brain", () => {
    expect(n("Fazekas grade 2 small vessel ischemic changes.")).toMatch(/Fazekas Grade 2/);
    expect(n("Acute diffusion restricting infarct in the right parietal region.")).toMatch(/diffusion/);
    expect(n("No diffusion restriction is seen.")).toMatch(/^No diffusion restriction is seen/i);
  });

  it("Abdomen / USG", () => {
    expect(n("Right renal calculus measuring six point six millimeters with mild hydronephrosis."))
      .toMatch(/6\.6 mm/);
    expect(n("Collection measures 26.9 by 24.0 millimeters.")).toMatch(/26\.9 × 24\.0 mm/);
    expect(n("Common bile duct measures eight millimeters. No choledocholithiasis."))
      .toMatch(/8 mm/);
  });

  it("Additional normalization", () => {
    expect(n("C five C six")).toBe("C5-C6");
    expect(n("D eleven D twelve")).toBe("D11-D12");
    expect(n("L five S one")).toBe("L5-S1");
    expect(n("T one hyperintense and T two hyperintense lesion.")).toMatch(/T1 hyperintense and T2 hyperintense/);
  });
});

describe("negation absolute safety", () => {
  for (const phrase of NEGATION_GUARD_PHRASES) {
    it(`preserves “${phrase}”`, () => {
      const out = normalizeRadiologyDictation(phrase).normalizedTranscript.toLowerCase();
      // Core negation tokens must remain
      expect(out).toMatch(/\b(no|not|without|absent|negative)\b/);
      expect(out).toContain(phrase.toLowerCase().replace(/\s+/g, " ").split(" ").slice(0, 2).join(" "));
    });
  }

  it("does not invert clinical negation sentences", () => {
    for (const s of [
      "No diffusion restriction is seen.",
      "No significant spinal canal stenosis.",
      "No focal lesion is identified.",
      "No hydronephrosis.",
      "Without cord compression.",
      "No evidence of choledocholithiasis.",
    ]) {
      const out = normalizeRadiologyDictation(s).normalizedTranscript;
      expect(out.toLowerCase()).toMatch(/^(no|without)\b/);
    }
  });
});

describe("idempotence and raw/normalized separation", () => {
  it("normalize(normalize(t)) === normalize(t)", () => {
    const samples = [
      "Mild disc bulge at L four L five measuring six point six millimeters full stop",
      "The colon appears mildly thickened.",
      "T one and flair hyperintensity",
      "No evidence of choledocholithiasis.",
    ];
    for (const s of samples) {
      const once = normalizeRadiologyDictation(s).normalizedTranscript;
      expect(normalizeRadiologyDictationIdempotent(s)).toBe(once);
    }
  });

  it("preserves rawTranscript separately", () => {
    const raw = "L four L five six point six millimeters";
    const r = normalizeRadiologyDictation(raw);
    expect(r.rawTranscript).toBe(raw);
    expect(r.normalizedTranscript).not.toBe(raw);
    expect(r.normalizedTranscript).toMatch(/L4-L5/);
    expect(r.normalizedTranscript).toMatch(/6\.6 mm/);
  });
});
