/**
 * The no-duplicate contract — the one implementation the workspace's
 * reportFieldMerge re-exports and the save-draft route applies to stored Findings.
 *
 * The control matters as much as the collapse: a block with no provably-duplicate
 * sentence must come back BYTE-FOR-BYTE (layout included), and two sentences that
 * merely resemble each other — a different grade, a different polarity — are two
 * statements and both stand.
 */
import { describe, expect, it } from "vitest";
import { collapseDuplicateSentences, normalizeForDedupe, splitToSentences } from "./dedupe";
import { clinicalContentSignature } from "./clinicalTerms";

describe("normalizeForDedupe — case, punctuation and whitespace are formatting", () => {
  it("keys two spellings of one sentence identically", () => {
    expect(normalizeForDedupe("No acute infarct.")).toBe(normalizeForDedupe("no acute infarct"));
    expect(normalizeForDedupe("No  acute\tinfarct!")).toBe("no acute infarct");
  });

  it("keeps different words different", () => {
    expect(normalizeForDedupe("Mild canal stenosis.")).not.toBe(normalizeForDedupe("Moderate canal stenosis."));
  });
});

describe("splitToSentences — newline and sentence boundaries", () => {
  it("splits a paragraph and a list the same way", () => {
    expect(splitToSentences("One. Two.\nThree.")).toEqual(["One.", "Two.", "Three."]);
  });
});

describe("collapseDuplicateSentences — only provably identical sentences collapse", () => {
  it("keeps the first occurrence verbatim and drops the later copy", () => {
    const out = collapseDuplicateSentences(
      "No acute infarct is identified.\nVentricles are normal in size.\nno acute infarct is identified",
    );
    expect(out).toBe("No acute infarct is identified.\nVentricles are normal in size.");
  });

  it("collapses a duplicate that differs only in case and punctuation", () => {
    const out = collapseDuplicateSentences("Few punctate lesions. few punctate lesions");
    expect(out).toBe("Few punctate lesions.");
  });

  it("keeps order and every distinct sentence", () => {
    const out = collapseDuplicateSentences("A first sentence here.\nA second sentence here.\nA first sentence here.\nA third sentence here.");
    expect(out).toBe("A first sentence here.\nA second sentence here.\nA third sentence here.");
  });

  it("is idempotent — a second pass changes nothing", () => {
    const once = collapseDuplicateSentences("One sentence stands.\nOne sentence stands.\nAnother sentence stands.");
    expect(collapseDuplicateSentences(once)).toBe(once);
  });
});

describe("collapseDuplicateSentences — the controls", () => {
  it("returns a duplicate-free block byte-for-byte, layout included", () => {
    const clean = "The brain parenchyma shows normal signal. Ventricles are normal for age.\n";
    expect(collapseDuplicateSentences(clean)).toBe(clean);
  });

  it("keeps two grades of one finding — they are two statements", () => {
    const pair = "Mild canal stenosis.\nModerate canal stenosis.";
    expect(collapseDuplicateSentences(pair)).toBe(pair);
  });

  it("keeps a denial beside an assertion — polarity is not formatting", () => {
    const pair = "No acute infarct.\nAcute infarct.";
    expect(collapseDuplicateSentences(pair)).toBe(pair);
  });

  it("leaves an empty or punctuation-only block as sent", () => {
    expect(collapseDuplicateSentences("")).toBe("");
    expect(collapseDuplicateSentences("!!!")).toBe("!!!");
  });
});

/**
 * The stored observation ledger keys its impression basis on
 * clinicalContentSignature(findings). The signature is a SET of clinical tokens,
 * so a duplicate sentence contributes only tokens its kept copy already
 * contributes — the server's collapse cannot move the basis the client stored.
 * This is the text/ledger-consistency pin for the save-draft safety net.
 */
describe("collapseDuplicateSentences — the stored basis survives the collapse", () => {
  const cases = [
    "No acute infarct is identified.\nVentricles are normal in size.\nno acute infarct is identified",
    "Few punctate T2/FLAIR hyperintense lesions, Fazekas grade 1. No confluent lesions.\nFew punctate T2/FLAIR hyperintense lesions, Fazekas grade 1.",
    "Disc bulge at L4-L5 with 4 mm canal stenosis.\nDisc bulge at L4-L5 with 4 mm canal stenosis.\nNo nerve root compression.",
  ];
  for (const [i, text] of cases.entries()) {
    it(`case ${i + 1}: signature unchanged after collapse`, () => {
      const collapsed = collapseDuplicateSentences(text);
      expect(collapsed).not.toBe(text);
      expect(clinicalContentSignature(collapsed)).toBe(clinicalContentSignature(text));
    });
  }
});