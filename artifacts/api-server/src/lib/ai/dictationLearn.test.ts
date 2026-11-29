/**
 * dictationLearn.test.ts — the safety contract of the dictation learner.
 *
 * This suite is the reason the learner is allowed to run in a clinic at all.
 * Every case below is a correction a radiologist could actually make, and the
 * assertion is about what the learner is permitted to DO with it on the next
 * dictation: learn silently, wait for a human, or never learn.
 *
 * Pure module: no database, no network, no engine.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  applyLearnedFixes, buildDictationPrompt, classifyPair, decideState, extractCorrections,
  hardRefusal, looksLikeClinicalVocabulary, MIN_OCCURRENCES, PROMPT_BUDGET, similarity,
} from "./dictationLearn";
import { RADIOLOGY_WHISPER_PROMPT } from "./radiologyDictationVocab";

const learnableOf = (shown: string, kept: string) => extractCorrections(shown, kept).learnable;

describe("harvest — what a correction teaches", () => {
  it("learns a spaced mis-hearing of a word the engine split", () => {
    expect(learnableOf("The the cal sac is patent.", "The thecal sac is patent.")).toEqual([
      { misheard: "the cal", term: "thecal" },
    ]);
  });

  it("learns an eponym it kept mangling", () => {
    const pairs = learnableOf("Fleckas grade 2 periventricular change.", "Fazekas grade 2 periventricular change.");
    expect(pairs).toEqual([{ misheard: "Fleckas", term: "Fazekas" }]);
  });

  it("stores the term exactly as he wrote it, hyphen and all", () => {
    expect(learnableOf("a well defined collection.", "a well-defined collection.")).toEqual([
      { misheard: "well defined", term: "well-defined" },
    ]);
  });

  it("returns nothing when he only re-capitalised or re-punctuated", () => {
    const out = extractCorrections("The CAL SAC is patent", "the cal sac is patent");
    expect(out.learnable).toEqual([]);
    expect(out.pending).toEqual([]);
  });

  it("reports a pure deletion without inventing a term for it", () => {
    const out = extractCorrections("There is no evidence of anything.", "No evidence of anything.");
    expect(out.learnable).toEqual([]);
    expect(out.pending).toEqual([]);
    expect(out.refused.every((r) => r.reason === "not_a_word")).toBe(true);
  });
});

describe("harvest — what it must never learn", () => {
  it("refuses a laterality change: that is a wrong report, not a wrong spelling", () => {
    const out = extractCorrections("A left sided lesion.", "A right sided lesion.");
    expect(out.learnable).toEqual([]);
    expect(out.pending).toEqual([]);
    expect(out.refused.map((r) => r.reason)).toContain("meaning_word");
  });

  it("refuses a negation the radiologist removed", () => {
    const out = extractCorrections("No restricted diffusion.", "Not restricted diffusion.");
    expect(out.learnable).toEqual([]);
    expect(out.refused.map((r) => r.reason)).toContain("meaning_word");
  });

  it("refuses swapping one real signal word for another", () => {
    const out = extractCorrections("A hypointense focus.", "A hyperintense focus.");
    expect(out.learnable).toEqual([]);
    expect(out.pending).toEqual([]);
    expect(out.refused.map((r) => r.reason)).toContain("misheard_is_a_term");
  });

  it("refuses a sequence number", () => {
    const out = extractCorrections("Cord signal at C5 C6.", "Cord signal at C6 C7.");
    expect(out.learnable).toEqual([]);
  });

  it("refuses a measurement it was told wrongly", () => {
    const out = extractCorrections("A 3.5 mm focus.", "A 3.25 mm focus.");
    expect(out.learnable).toEqual([]);
    expect(out.refused.map((r) => r.reason)).toContain("not_a_word");
  });

  it("refuses a stylistic reword that merely reads better", () => {
    const out = extractCorrections("A ill-defined collection.", "An poorly-defined collection.");
    expect(out.learnable).toEqual([]);
    expect(out.pending).toEqual([]);
    expect(out.refused.map((r) => r.reason)).toContain("misheard_is_a_term");
  });

  it("refuses a word that happens to be a common English adjective", () => {
    expect(classifyPair("small", "mild")).toEqual({ ok: false, reason: "meaning_word" });
  });

  it("will not put a patient name in everybody's prompt", () => {
    // What Whisper may do with an uncommon Indian name is mangle it; what the
    // learner must NOT do is store the kept form as vocabulary.
    const out = extractCorrections("The vinod sac is patent.", "The thecal sac is patent.");
    expect(out.learnable).toEqual([]);
    expect(out.pending).toEqual([]);
    expect(out.refused.map((r) => r.reason)).toContain("not_similar");
  });

  it("holds a pair its vocabulary lists do not recognise for a human", () => {
    // A real term, close enough to pass the phonetic gate, and in none of the
    // lists: exactly the class that must not self-activate.
    const out = extractCorrections("A polymicrogyra focus.", "A polymicrogyria focus.");
    expect(out.learnable).toEqual([]);
    expect(out.pending).toEqual([{ misheard: "polymicrogyra", term: "polymicrogyria" }]);
  });
});

describe("hardRefusal — the line no approval may cross", () => {
  it("blocks digits, empty sides, and runs too long to be a word", () => {
    expect(hardRefusal("2 x 3 cm", "2x3cm")).toBe("not_a_word");
    expect(hardRefusal("disc", "")).toBe("not_a_word");
    expect(hardRefusal("there is no focal", "focal")).toBe("too_long");
  });

  it("blocks a side or a negation even inside a longer phrase", () => {
    expect(hardRefusal("on the left", "on the right")).toBe("meaning_word");
    expect(hardRefusal("with oedema", "no oedema")).toBe("meaning_word");
  });

  it("blocks a case-only difference", () => {
    expect(hardRefusal("FLAIR", "flair")).toBe("case_only");
  });
});

describe("looksLikeClinicalVocabulary", () => {
  it("accepts seed words, anatomy, clinical endings and acronyms", () => {
    expect(looksLikeClinicalVocabulary("hyperintense")).toBe(true);
    expect(looksLikeClinicalVocabulary("meniscus")).toBe(true);
    expect(looksLikeClinicalVocabulary("syringomyelia")).toBe(true);
    expect(looksLikeClinicalVocabulary("MSK", "MSK")).toBe(true);
  });

  it("rejects ordinary English and name-shaped words", () => {
    expect(looksLikeClinicalVocabulary("quickly")).toBe(false);
    expect(looksLikeClinicalVocabulary("vinod")).toBe(false);
    expect(looksLikeClinicalVocabulary("hospital")).toBe(false);
  });
});

describe("buildDictationPrompt — the ~224-token window is a real budget", () => {
  it("sends the seed untouched when nothing has been learned", () => {
    const out = buildDictationPrompt(RADIOLOGY_WHISPER_PROMPT, []);
    expect(out.prompt).toBe(RADIOLOGY_WHISPER_PROMPT);
    expect(out.used).toEqual([]);
  });

  it("does not pay twice for a term the seed already carries", () => {
    const out = buildDictationPrompt(RADIOLOGY_WHISPER_PROMPT, ["Fazekas", "thecal sac"]);
    expect(out.used).toEqual([]);
    expect(out.dropped.map((d) => d.why)).toEqual(["already_in_seed", "already_in_seed"]);
  });

  it("appends the learned terms once, deduped, in the order offered", () => {
    const out = buildDictationPrompt("MRI dictation.", ["syringomyelia", "Syringomyelia", "hemimetencephaly"]);
    expect(out.used).toEqual(["syringomyelia", "hemimetencephaly"]);
    expect(out.prompt).toBe("MRI dictation. Clinic terms: syringomyelia, hemimetencephaly.");
  });

  it("caps the term count and names what it left out", () => {
    const terms = Array.from({ length: 30 }, (_, i) => `duct${i}oma`);
    const out = buildDictationPrompt(RADIOLOGY_WHISPER_PROMPT, terms);
    expect(out.used.length).toBe(PROMPT_BUDGET.maxTerms);
    expect(out.dropped.filter((d) => d.why === "budget").length).toBe(terms.length - PROMPT_BUDGET.maxTerms);
  });

  it("keeps the whole prompt inside the measured budget at the worst case", () => {
    const terms = Array.from({ length: 40 }, (_, i) => `an${i}encephalomyelopathy`);
    const out = buildDictationPrompt(RADIOLOGY_WHISPER_PROMPT, terms);
    const words = (out.prompt.match(/\S+/g) ?? []).length;
    expect(words).toBeLessThanOrEqual(PROMPT_BUDGET.maxWords);
    expect(out.prompt.length).toBeLessThanOrEqual(PROMPT_BUDGET.maxChars);
  });

  it("never lets the seed itself be pushed out of the window", () => {
    const out = buildDictationPrompt(RADIOLOGY_WHISPER_PROMPT, ["ependymoma", "gliomatosis", "hemingqiella"]);
    expect(out.prompt.startsWith(RADIOLOGY_WHISPER_PROMPT)).toBe(true);
  });
});

describe("applyLearnedFixes", () => {
  it("rewrites the mis-hearing and nothing else", () => {
    expect(applyLearnedFixes("The the cal sac is patent.", [{ misheard: "the cal", term: "thecal" }]))
      .toBe("The thecal sac is patent.");
  });

  it("applies a term a human approved even though it is not recognisable vocabulary", () => {
    expect(applyLearnedFixes("A polymicrogyra focus.", [{ misheard: "polymicrogyra", term: "polymicrogyria" }]))
      .toBe("A polymicrogyria focus.");
  });

  it("refuses to apply a learned pair that touches a side, whatever the table says", () => {
    const text = "A left renal cyst.";
    expect(applyLearnedFixes(text, [{ misheard: "left", term: "right" }])).toBe(text);
  });

  it("will not splice into the middle of a longer word", () => {
    expect(applyLearnedFixes("The calcaneus is normal.", [{ misheard: "cal", term: "thecal" }]))
      .toBe("The calcaneus is normal.");
  });

  it("matches the hyphenated form of a spaced term", () => {
    expect(applyLearnedFixes("A hyper-intense focus.", [{ misheard: "hyper intense", term: "hyperintense" }]))
      .toBe("A hyperintense focus.");
  });

  it("resolves overlapping pairs longest-first", () => {
    const pairs = [{ misheard: "the cal", term: "thecal" }, { misheard: "the cal sac", term: "thecal sac" }];
    expect(applyLearnedFixes("the cal sac is fine", pairs)).toBe("thecal sac is fine");
  });

  it("leaves text untouched when there is nothing learned", () => {
    expect(applyLearnedFixes("Normal study.", [])).toBe("Normal study.");
  });
});

describe("activation", () => {
  it("waits for the second sighting of the same mistake", () => {
    expect(MIN_OCCURRENCES).toBe(2);
    expect(decideState(1)).toBe("pending");
    expect(decideState(2)).toBe("active");
  });

  it("honours an explicit approval on the first sighting", () => {
    expect(decideState(1, true)).toBe("active");
  });
});

describe("similarity", () => {
  it("is 1 for identical text and near 0 for unrelated", () => {
    expect(similarity("thecal", "thecal")).toBe(1);
    expect(similarity("vinod", "thecal")).toBeLessThan(0.4);
  });
});

it("stays a pure module: no database, no network, no state", () => {
  const src = readFileSync(fileURLToPath(import.meta.url).replace(/\.test\.ts$/, ".ts"), "utf8");
  const imports = [...src.matchAll(/^import .*$/gm)].map((m) => m[0]);
  expect(imports).toEqual([`import { SEED_VOCABULARY } from "./radiologyDictationVocab";`]);
  expect(src).not.toMatch(/fetch\(|pg|drizzle|process\.env/);
});
