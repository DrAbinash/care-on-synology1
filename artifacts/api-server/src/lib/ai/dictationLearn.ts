/**
 * dictationLearn.ts — closes the loop between what the speech engine heard and
 * what the radiologist kept, so the same mistake is not repeated forever.
 *
 * WHY THIS EXISTS. Whisper is a frozen model: on this clinic's network nobody
 * retrains it, and nothing about `large-v3-turbo` changes between two dictations.
 * It does, however, bias its decoding toward the vocabulary present in the text
 * it is given as `initial_prompt`, and CARE already sends one
 * (RADIOLOGY_WHISPER_PROMPT). So the only way this engine can "learn" is for the
 * seed to grow with the words THIS radiologist keeps having to fix by hand — plus
 * a deterministic substitution pass for the ones that are already proven.
 *
 * THE LOOP, in the two directions it needs to go:
 *   harvest  (shownText, keptText) → term pairs worth learning   [extractCorrections]
 *   apply    learned pairs → a bigger bias prompt + normaliser    [buildDictationPrompt,
 *                                                                  applyLearnedFixes]
 *
 * WHAT MAY NEVER BE LEARNED, and why each rule is here:
 *   * A pair where either side is a laterality, a negation, or a number. Those
 *     carry clinical meaning. "left"→"right" is not a spelling fix, and an
 *     automatic rewrite of one would put a wrong side in a signed report.
 *   * A pair whose MISHEARD side contains known radiology vocabulary
 *     (SEED_VOCABULARY / CLINICAL_EXTRA). If the engine wrote a real clinical word
 *     and the radiologist wrote something else there, that is a change of
 *     finding — `hypointense`→`hyperintense`, `T2`→`T1`, `ill-defined`→
 *     `poorly-defined`. Refused outright, never proposed.
 *   * A pair whose two sides are not phonetically close. "small"→"mild" is a
 *     rewording preference, and a mis-hearing is by definition close to what was
 *     spoken. Without this gate the learner would bake the radiologist's style
 *     into everybody's dictation.
 *   * A kept word that does not look like clinical vocabulary. This is also the
 *     patient-identity guard: a name is not an eponym, not an acronym and has no
 *     clinical suffix, so a dictation in which the engine mangled a name never
 *     puts that name into the prompt everyone else sends. Words that fail ONLY
 *     this test are still stored, as `pending`, for one-press approval in
 *     Settings — the gate is conservative, not final.
 *
 * Only the two words are ever stored (misheard + term, with a count). The
 * sentences around them are discarded by the caller: the learner keeps
 * vocabulary, not text.
 */

import { SEED_VOCABULARY } from "./radiologyDictationVocab";

export interface LearnedPair {
  /** What the engine wrote, e.g. "the cal". */
  misheard: string;
  /** What the radiologist kept, in the case he kept it, e.g. "thecal sac". */
  term: string;
}

export type RefusalReason =
  | "case_only"
  | "not_a_word"
  | "too_long"
  | "meaning_word"
  | "misheard_is_a_term"
  | "not_similar"
  | "not_clinical";

export interface RefusedPair extends LearnedPair {
  reason: RefusalReason;
}

export interface HarvestResult {
  /** Safe to store, and safe to switch on once seen MIN_OCCURRENCES times. */
  learnable: LearnedPair[];
  /** Kept for review but never applied without an explicit approval. */
  pending: LearnedPair[];
  /** Never stored. Named so the caller can say why something was not learned. */
  refused: RefusedPair[];
}

/** A one-off slip is a slip. Two identical corrections is a pattern. */
export const MIN_OCCURRENCES = 2;

/** Whisper's prompt window is ~224 tokens and it keeps only the LAST of them.
 *  The built-in seed measures 92 words / 700 chars ≈ 125 tokens (proven to fit:
 *  it transcribed a real 17 s dictation accurately), which leaves roughly 95
 *  tokens of room. These caps hold the combined prompt at that margin; exact
 *  token counts are not measurable on this box, so words and chars are. */
export const PROMPT_BUDGET = { maxTerms: 12, maxWords: 150, maxChars: 1200 } as const;

/** Substitution pass safety: a two-letter "misheard" would match everywhere. */
export const MIN_MISHEARD_CHARS = 3;
export const MAX_APPLIED_PAIRS = 200;

/** Words whose ONLY job in a report is clinical meaning. A correction of one of
 *  these, standing alone, is a change of finding and never a vocabulary lesson. */
const MEANING_WORDS = new Set([
  "mild", "moderate", "severe", "small", "large", "acute", "chronic", "normal", "abnormal",
  "single", "multiple", "and", "or", "the", "a", "an", "of", "is", "are", "was", "were",
  "on", "in", "to", "mm", "cm", "ml", "cc", "kg",
]);

/** Checked anywhere inside a pair: a correction that touches a side or a
 *  negation is refused outright, however few other words it carries. */
const HARD_MEANING_WORDS = new Set([
  "left", "right", "no", "not", "none", "without", "absent", "negative", "positive",
  "bilateral", "unilateral", "ipsilateral", "contralateral",
]);


/** Endings that mean the word names a disease, a procedure or a finding. */
const CLINICAL_SUFFIX = /(?:itis|osis|oma|megaly|pathy|ectomy|otomy|ostomy|stasis|paresis|plegia|malacia|sclerosis|trophy|plasty|penia|rrhea|emias?|myelia|phaly|genesis|plasia|edema|oedema|ectasia)$/i;

/** Anatomy and sequence words a real dictation uses that the built-in seed does
 *  not happen to spell out. Deliberately a list of things, not of styles. */
const CLINICAL_EXTRA = new Set(`
meniscus labrum acetabulum humerus femur tibia fibula radius ulna patella calcaneus talus navicular
pisiform lunate scaphoid trapezium trapezoid capitate hamate sacrum coccyx pedicle lamina uncinate facet
endplate vertebra vertebral disc discs cord conus cauda equina thecal foramen foramina ligamentum tendon
tendinous supraspinatus infraspinatus subscapularis teres deltoid biceps triceps gluteus iliopsoas
quadratus gastrocnemius soleus tibialis peroneus flexor extensor abductor adductor aponeurosis
parenchyma cortex cortical medulla medullary hilum pelvis calyx calyces ureter urethra thyroid
parotid submandibular sublingual adrenal prostate uterus myometrium endometrium fallopian adnexa
spleen pancreas gallbladder hepatic biliary pancreatic esophagus trachea larynx pharynx
orbit globe optic ethmoid sphenoid frontal temporal parietal occipital cerebellum cerebellar
brainstem midbrain pons thalamus hypothalamus basal ganglia hippocampus amygdala insula putamen
caudate ventricle ventricular sulci gyri gyrus fissure cistern sella diaphragma
hyperintensity hypointensity isointensity susceptibility angiography venography perfusion
stenosis occlusion thrombosis aneurysm herniation protrusion extrusion sequestration
myelopathy radiculopathy spondylosis spondylolisthesis discitis osteomyelitis
fracture dislocation sprain strain effusion collection abscess cyst cystic lesion
mass tumor tumour nodule nodular calcification calcified ossification
hepatomegaly splenomegaly lymphadenopathy ascites pleural effusion
`.trim().split(/\s+/));

/**
 * Does `word` look like radiology vocabulary rather than a name, a date or
 * ordinary English? True means it is safe to broadcast to every future
 * transcription; false means a human decides.
 */
export function looksLikeClinicalVocabulary(word: string, asWritten = word): boolean {
  const lower = word.toLowerCase().replace(/[^a-z-]/g, "");
  if (!lower) return false;
  if (SEED_VOCABULARY.has(lower)) return true;
  if (CLINICAL_EXTRA.has(lower)) return true;
  if (CLINICAL_SUFFIX.test(lower)) return true;
  // An acronym as the radiologist wrote it: FLAIR, DWI, MSK, L4.
  if (/^[A-Z][A-Z0-9]{1,4}$/.test(asWritten.trim())) return true;
  return false;
}

/** Normalized Levenshtein similarity, 0 (nothing alike) to 1 (identical). */
export function similarity(a: string, b: string): number {
  const s = a.toLowerCase(), t = b.toLowerCase();
  if (s === t) return 1;
  if (!s.length || !t.length) return 0;
  let prev = new Array<number>(t.length + 1);
  let curr = new Array<number>(t.length + 1);
  for (let j = 0; j <= t.length; j++) prev[j] = j;
  for (let i = 1; i <= s.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= t.length; j++) {
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1));
    }
    [prev, curr] = [curr, prev];
  }
  return 1 - prev[t.length] / Math.max(s.length, t.length);
}

/** Word tokens, with digits and punctuation kept as their own tokens so a
 *  changed measurement shows up as a difference instead of vanishing. */
function tokens(text: string): string[] {
  return text.match(/[A-Za-z][A-Za-z0-9'-]*|\d+(?:[.,]\d+)?/g) ?? [];
}

const isAlphaToken = (t: string) => /^[A-Za-z][A-Za-z0-9'-]*$/.test(t);

/** Longest common subsequence as an ordered op list. */
function diff(a: string[], b: string[]): Array<{ op: "eq" | "del" | "ins"; token: string }> {
  let lo = 0;
  while (lo < a.length && lo < b.length && a[lo].toLowerCase() === b[lo].toLowerCase()) lo++;
  let hiA = a.length, hiB = b.length;
  while (hiA > lo && hiB > lo && a[hiA - 1].toLowerCase() === b[hiB - 1].toLowerCase()) { hiA--; hiB--; }
  const midA = a.slice(lo, hiA), midB = b.slice(lo, hiB);
  const out: Array<{ op: "eq" | "del" | "ins"; token: string }> = [];
  for (let i = 0; i < lo; i++) out.push({ op: "eq", token: a[i] });

  // The trimmed middle is normally a handful of words. Past that, a full DP
  // would cost more than the answer is worth: report one big replacement, which
  // classify() then refuses as a rewording.
  if (midA.length * midB.length > 250_000) {
    for (const t of midA) out.push({ op: "del", token: t });
    for (const t of midB) out.push({ op: "ins", token: t });
  } else {
    const rows = midA.length + 1, cols = midB.length + 1;
    const table = new Uint32Array(rows * cols);
    for (let i = rows - 2; i >= 0; i--) {
      for (let j = cols - 2; j >= 0; j--) {
        table[i * cols + j] = midA[i].toLowerCase() === midB[j].toLowerCase()
          ? table[(i + 1) * cols + j + 1] + 1
          : Math.max(table[(i + 1) * cols + j], table[i * cols + j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < rows - 1 && j < cols - 1) {
      if (midA[i].toLowerCase() === midB[j].toLowerCase()) { out.push({ op: "eq", token: midA[i] }); i++; j++; }
      else if (table[(i + 1) * cols + j] >= table[i * cols + j + 1]) { out.push({ op: "del", token: midA[i] }); i++; }
      else { out.push({ op: "ins", token: midB[j] }); j++; }
    }
    while (i < rows - 1) { out.push({ op: "del", token: midA[i] }); i++; }
    while (j < cols - 1) { out.push({ op: "ins", token: midB[j] }); j++; }
  }
  for (let k = hiB; k < b.length; k++) out.push({ op: "eq", token: b[k] });
  return out;
}

interface Replacement { misheard: string; term: string }

/** Adjacent del-runs and ins-runs, read as one replacement each. */
function replacements(ops: ReturnType<typeof diff>): Replacement[] {
  const out: Replacement[] = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i].op === "eq") { i++; continue; }
    const del: string[] = [], ins: string[] = [];
    while (i < ops.length && ops[i].op === "del") { del.push(ops[i].token); i++; }
    while (i < ops.length && ops[i].op === "ins") { ins.push(ops[i].token); i++; }
    if (del.length && ins.length) out.push({ misheard: del.join(" "), term: ins.join(" ") });
    else if (del.length) out.push({ misheard: del.join(" "), term: "" });
    else if (ins.length) out.push({ misheard: "", term: ins.join(" ") });
  }
  return out;
}

/**
 * The rules no approval can override: a pair that breaks one of these is not a
 * vocabulary difference at all, and applying it would edit a finding.
 */
export function hardRefusal(misheard: string, term: string): RefusalReason | null {
  const wrongTokens = tokens(misheard), rightTokens = tokens(term);
  if (!wrongTokens.length || !rightTokens.length) return "not_a_word";
  if (wrongTokens.some((t) => !isAlphaToken(t)) || rightTokens.some((t) => !isAlphaToken(t))) return "not_a_word";
  if (wrongTokens.length > 3 || rightTokens.length > 4) return "too_long";
  if (misheard.trim().toLowerCase() === term.trim().toLowerCase()) return "case_only";
  if (wrongTokens.some((t) => HARD_MEANING_WORDS.has(t.toLowerCase())) ||
      rightTokens.some((t) => HARD_MEANING_WORDS.has(t.toLowerCase()))) return "meaning_word";
  if ((wrongTokens.length === 1 && MEANING_WORDS.has(wrongTokens[0].toLowerCase())) ||
      (rightTokens.length === 1 && MEANING_WORDS.has(rightTokens[0].toLowerCase()))) return "meaning_word";
  if (rightTokens.every((t) => t.length < 3)) return "not_a_word";
  return null;
}

/**
 * One candidate pair, judged. Order is deliberate: every hard safety rule runs
 * before the clinical-vocabulary test, so the pair that needs a human is the
 * last thing considered, never the first.
 */
export function classifyPair(misheard: string, term: string): { ok: true } | { ok: false; reason: RefusalReason } {
  const hard = hardRefusal(misheard, term);
  if (hard) return { ok: false, reason: hard };
  const wrongTokens = tokens(misheard), rightTokens = tokens(term);

  const wrongJoin = wrongTokens.join("").toLowerCase();
  const rightJoin = rightTokens.join("").toLowerCase();
  // Different spacing of the same letters ("the cal" → "thecal") is a genuine
  // mis-hearing; anything else has to be close to what was spoken.
  if (wrongJoin !== rightJoin && similarity(wrongJoin, rightJoin) < 0.5) {
    return { ok: false, reason: "not_similar" };
  }
  // Some token the engine already wrote IS clinical vocabulary: replacing it is a
  // change of wording or of finding, not a spelling lesson. Checked per token —
  // a real mis-hearing sits in a span of its own, so an untouched "sac" or "cal"
  // outside the replacement window never reaches this.
  if (wrongTokens.some((t) => SEED_VOCABULARY.has(t.toLowerCase()) || CLINICAL_EXTRA.has(t.toLowerCase()))) {
    return { ok: false, reason: "misheard_is_a_term" };
  }
  return rightTokens.some((t) => looksLikeClinicalVocabulary(t, t))
    ? { ok: true }
    : { ok: false, reason: "not_clinical" };
}


/**
 * Judge every difference between the text the preview showed and the text that
 * was kept. Nothing here touches the database and nothing here stores a
 * sentence: the caller decides which of these three buckets survives.
 */
export function extractCorrections(shownText: string, keptText: string): HarvestResult {
  const result: HarvestResult = { learnable: [], pending: [], refused: [] };
  const shown = (shownText ?? "").trim(), kept = (keptText ?? "").trim();
  if (!shown || !kept) return result;
  if (shown.toLowerCase() === kept.toLowerCase()) return result;

  const seen = new Set<string>();
  for (const { misheard, term } of replacements(diff(tokens(shown), tokens(kept)))) {
    const verdict = classifyPair(misheard, term);
    const key = `${misheard.toLowerCase()}→${term.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (verdict.ok) {
      result.learnable.push({ misheard, term });
    } else if (verdict.reason === "not_clinical" && misheard && term) {
      // Worth a human look, never worth applying on its own.
      result.pending.push({ misheard, term });
    } else {
      result.refused.push({ misheard, term, reason: verdict.reason });
    }
  }
  return result;
}

/**
 * The prompt actually sent: the seed this clinic already uses, then the learned
 * terms it has not been told about yet, until the budget is spent. Terms already
 * present are dropped (they teach the model nothing twice), and what does not fit
 * is reported rather than silently lost.
 */
export function buildDictationPrompt(
  base: string,
  terms: string[],
  budget: { maxTerms: number; maxWords: number; maxChars: number } = PROMPT_BUDGET,
): { prompt: string; used: string[]; dropped: Array<{ term: string; why: "already_in_seed" | "budget" }> } {
  const trimmed = (base ?? "").trim();
  const lowerBase = trimmed.toLowerCase();
  const used: string[] = [];
  const dropped: Array<{ term: string; why: "already_in_seed" | "budget" }> = [];
  const words = (s: string) => (s.match(/\S+/g) ?? []).length;

  const seen = new Set<string>();
  for (const raw of terms) {
    const term = (raw ?? "").trim();
    if (!term) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (lowerBase.includes(key)) { dropped.push({ term, why: "already_in_seed" }); continue; }
    if (used.length >= budget.maxTerms) { dropped.push({ term, why: "budget" }); continue; }
    const candidate = [trimmed, `Clinic terms: ${[...used, term].join(", ")}.`].filter(Boolean).join(" ");
    if (words(candidate) > budget.maxWords || candidate.length > budget.maxChars) {
      dropped.push({ term, why: "budget" });
      continue;
    }
    used.push(term);
  }

  const prompt = used.length ? [trimmed, `Clinic terms: ${used.join(", ")}.`].filter(Boolean).join(" ") : trimmed;
  return { prompt, used, dropped };
}

/** Regex-escape a learned phrase and let a spoken multi-word term be hyphenated. */
function patternOf(misheard: string): RegExp {
  const parts = tokens(misheard).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`\\b(?:${parts.join("[\\s-]+")})\\b`, "gi");
}

/**
 * The second, stricter lever: an exact substitution applied to every transcript
 * after normalisation. Costs no prompt budget and cannot be ignored by the
 * engine, but can only rewrite a word the engine really did produce.
 * Longest misheard first, so "the cal sac" wins over "the cal".
 */
export function applyLearnedFixes(text: string, pairs: LearnedPair[]): string {
  if (!text || !pairs.length) return text ?? "";
  const usable = [...pairs]
    .filter((p) => p.misheard.trim().length >= MIN_MISHEARD_CHARS && p.term.trim())
    // A row the radiologist approved is applied even when it is not recognisable
    // as vocabulary to a machine — but never when it touches a side, a negation
    // or a number. That line is not delegable.
    .filter((p) => hardRefusal(p.misheard, p.term) === null)

    .sort((a, b) => b.misheard.length - a.misheard.length)
    .slice(0, MAX_APPLIED_PAIRS);

  let out = text;
  for (const p of usable) {
    out = out.replace(patternOf(p.misheard), () => p.term.trim());
  }
  return out;
}

/** Active only from the second sighting on; an approval is always honoured. */
export function decideState(occurrences: number, approved = false): "active" | "pending" {
  return approved || occurrences >= MIN_OCCURRENCES ? "active" : "pending";
}
