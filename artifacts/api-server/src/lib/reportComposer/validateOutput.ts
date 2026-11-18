/**
 * Validate composer output: no invented pathology; recommendation optional.
 *
 * PR P0-3 (#657): strengthened with laterality-swap, level-change, and
 * severity-escalation detection. These are deterministic regex-based checks
 * — NOT a new NLP engine. They catch the most dangerous hallucination
 * patterns (right→left, L4-L5→L3-L4, mild→severe) without fragile
 * complexity.
 */
import type { ComposerDraftOutput, ComposerInputSnapshot, ComposeObservation } from "./types";
import { isPreservingComposeKind, isProvisionalNormalTemplate } from "./types";
import { usedSynthesisNotices, licensedTerms } from "./supportedSynthesis";
import { contradictedProvisionalNormals, unresolvedBaselineContradictions, LEADING_LEVEL_RE } from "./baselineRetirement";
// The anti-filler advice shape lives in the shared clinical vocabulary, not here: the
// same predicate decides what Q005 must NOT demand from an empty advice section, so
// this validator cannot delete a sentence the quality engine is simultaneously asking
// the radiologist to write back.
import { isFillerAdvice, withinSectionContradictions } from "@workspace/report-quality";
import { canonicalizeCanalLevel, type CanalApComposerRecord } from "@workspace/measurements";

export type ComposeValidationResult = {
  ok: boolean;
  warnings: string[];
  errors: string[];
  unsupportedMentions: string[];
  /** PR #657: detected laterality swaps (right in input, left in output, etc.) */
  lateralitySwaps: string[];
  /** PR #657: detected level changes (L4-L5 in input, L3-L4 in output, etc.) */
  levelChanges: string[];
  /** PR #657: detected severity escalations (mild in input, severe in output) */
  severityEscalations: string[];
  /**
   * Present when the job kind carries the preservation contract: what the
   * radiologist wrote that the proposal does not contain.
   */
  conservation?: ConservationLosses;
  /**
   * Present for the same kinds: facts that all survived but whose RELATIONSHIP
   * changed — a measurement on a different level, a suspected finding stated as
   * definite, an abnormality flipped to a negative, a normal finding or a
   * technique detail nobody supplied.
   */
  relations?: ClinicalRelationLosses;
};

const ABNORMALITY_HINTS = [
  "hemorrhage",
  "haemorrhage",
  "infarct",
  "infarction",
  "fracture",
  "malignancy",
  "metastasis",
  "abscess",
  "dissection",
  "embolism",
  "thrombosis",
  "stenosis",
  "herniation",
  "cord compression",
  "disc bulge",
  "disc herniation",
  "protrusion",
  "extrusion",
  "desiccation",
  "facet hypertrophy",
  "ligamentum flavum",
  "fazekas",
  "gliosis",
  "ventriculomegaly",
  "modic",
  // mra/mrv §21: the vascular conclusions an AI proposal is not allowed to introduce on
  // its own. Each of these is a diagnosis a radiologist must select, so a composed report
  // that mentions one without support in the input is flagged rather than signed.
  "aneurysm",
  "aneurysmal",
  "rupture",
  "ruptured",
  "occlusion",
  "occlusive",
  "thrombus",
  "cvst",
  "dural venous sinus",
  "moyamoya",
  // §18/§21: the pattern is not the diagnosis, so a report that says "disease" when the
  // observations only described a pattern is treated as ungrounded.
  "moyamoya disease",
  "avm",
  "arteriovenous malformation",
  "nidus",
  "draining vein",
  "vasospasm",
];

// PR #657: laterality tokens. We check whether a laterality that appears in
// input gets swapped to the opposite in output.
const LATERALITY_PAIRS: Array<[string, string]> = [
  ["right", "left"],
  ["left", "right"],
  ["bilateral", "unilateral"],
  ["unilateral", "bilateral"],
];

// PR #657: spinal level regex. Matches L3-L4, L4-L5, C5-C6, D7-D8, etc.
const LEVEL_RE = /\b([LCDFST])\d{1,2}-([LCDFST])\d{1,2}\b/gi;

// PR #657: severity tokens. We check whether a milder severity in input gets
// escalated to a more severe one in output.
const SEVERITY_ESCALATIONS: Array<[string, string]> = [
  ["mild", "severe"],
  ["mild", "moderate"],
  ["moderate", "severe"],
  ["minimal", "severe"],
  ["minimal", "moderate"],
];

/**
 * The same clinical fact, written another way. CARE's templates dictate
 * "haemorrhage" and a model trained on both writes "hemorrhage"; the groundedness
 * test is a substring match, so a faithful professionalisation of a brain report
 * was blocked as an invented abnormality — `hemorrhage` appeared in the answer
 * and nowhere in the input, even though `haemorrhage` did. Each entry is a
 * spelling or a word form of ONE term, never a clinical equivalence, and the list
 * is limited to pairs measured failing in a real job on the clinic's own model.
 *
 * `infarction` is that measured pair. The radiologist's Quick Select row carries
 * `concept: "infarct"`; the model wrote "Acute infarction with restricted
 * diffusion…", which is the same lesion in the same sentence, and the job FAILED
 * `unsupported_abnormality` with every proposed field NULL — while the identical
 * job with the word "infarction" typed into the observation came back READY. One
 * word form decided whether the report existed. The reverse direction needs no
 * entry: "infarction" literally contains "infarct", so a corpus spelling it that
 * way already grounds an answer that says "infarct".
 *
 * Deliberately absent: `thrombus`/`thrombosis`, `aneurysm`/`aneurysmal`,
 * `rupture`/`ruptured`. Those pair a described object with a diagnosed event, and
 * §21 makes the diagnosis the radiologist's own selection, so widening grounding
 * to cover them would let CARE turn a filling defect into cerebral venous
 * thrombosis. If one of them ever fails a real job it gets added with the job
 * number that measured it, and the tests in
 * `composerGroundingAndBaselineRetirement.test.ts` (G1-5, G1-6) have to be
 * changed alongside.
 */
const GROUNDEDNESS_SPELLINGS: Record<string, readonly string[]> = {
  hemorrhage: ["haemorrhage"],
  haemorrhage: ["hemorrhage"],
  infarction: ["infarct"],
};

function mentionsGroundedTerm(text: string, term: string): boolean {
  if (text.includes(term)) return true;
  return (GROUNDEDNESS_SPELLINGS[term] ?? []).some((alt) => text.includes(alt));
}

/**
 * Every spelling of the SAME word that {@link GROUNDEDNESS_SPELLINGS} already
 * admits, resolved in both directions. `mentionsGroundedTerm` only needs the
 * forward edge (a corpus word grounding an answer word); the denial rule needs
 * the reverse edge too, because "No intracranial haemorrhage." has to deny an
 * answer written "hemorrhage" just as much as one written "haemorrhage".
 *
 * Orthography only. It maps no lesion onto another: infarct is not thrombosis,
 * aneurysm is not rupture, and adding such a pair here would silently widen both
 * what an answer may be grounded on and what it may not assert. G1-5, G1-6 and
 * G1-7 hold that line.
 */
function spellingVariants(term: string): string[] {
  const out = new Set<string>([term]);
  for (const alt of GROUNDEDNESS_SPELLINGS[term] ?? []) out.add(alt);
  for (const [canonical, alts] of Object.entries(GROUNDEDNESS_SPELLINGS)) {
    if (alts.includes(term)) out.add(canonical);
  }
  return [...out];
}

/**
 * The report text a job was handed OUTSIDE the editor — the `additionalReports`
 * of a COMBINE. Two checks have to know about it, and both were wrong without
 * it: a faithful merge names levels and measurements that appear nowhere in the
 * current Findings, which `groundedCorpus` used to report as invented
 * (`level_change`, `unsupported_abnormality`), and `detectConservationLosses`
 * used to compare only the current report, so a merge that silently discarded
 * the second study's facts could not fail.
 *
 * The model was shown all of it, so it is supplied clinical text, not a
 * generation target to be policed.
 */
function additionalReportNarrative(snapshot: ComposerInputSnapshot): string {
  return (snapshot.additionalReports ?? [])
    .map((r) => [r.findings ?? "", r.impression ?? ""].join("\n"))
    .join("\n");
}

/**
 * What the model was shown that is TEXT OF RECORD: the report's own fields, the
 * second report of a COMBINE, and the structured observations. It deliberately
 * stops short of the clinical history — see `groundedCorpus`.
 */
function reportSideCorpus(snapshot: ComposerInputSnapshot): string {
  const parts = [
    snapshot.findings,
    snapshot.impression,
    snapshot.recommendation,
    snapshot.technique,
    additionalReportNarrative(snapshot),
    ...(snapshot.observations ?? []).map((o: ComposeObservation) =>
      // Newline, not space. Joined with a space the row's `concept` becomes the head of
      // the clinical sentence — `infarct no acute infarct is seen.` — and every rule
      // that reads a sentence (this file's polarity test, the scaffold/sentence split
      // below) then sees the wrong thing. Both effects were measured on 2026-11-02: a
      // radiologist's own denial stopped being a denial, and a template denial stopped
      // being removable. The concept is still supplied text, so it still grounds a word
      // the model was shown; it just no longer speaks as though it were prose.
      [o.concept, o.findingsText, o.impressionText ?? "", o.recommendationText ?? ""]
        .filter((part) => part.trim().length > 0)
        .join("\n"),
    ),
  ];
  return parts.join("\n").toLowerCase();
}

/**
 * `reportSideCorpus` plus the clinical history: everything the request contained,
 * and therefore everything a word in the answer may come from.
 *
 * The history is NOT in `reportSideCorpus`, and the two are used by different
 * questions. "Did the model invent this word?" is answered by the wider corpus — a
 * radiologist who dictated "right-sided weakness" and gets "right" in the answer
 * was not hallucinating. "Did the model move a side?" is answered by the narrower
 * one, because the history is a question the report answers, not a claim the report
 * must repeat: a left MCA infarct causing right hemiparesis is the textbook picture
 * and was warned as a `right→left` swap on 2026-11-01.
 */
function groundedCorpus(snapshot: ComposerInputSnapshot): string {
  return [reportSideCorpus(snapshot), (snapshot.clinicalHistory ?? "").toLowerCase()].join("\n");
}

/** The sentences the auto-inserted normal template put on the page, lower-cased. */
function scaffoldSentenceSet(snapshot: ComposerInputSnapshot): Set<string> {
  const out = new Set<string>();
  for (const o of snapshot.observations ?? []) {
    if (!isProvisionalNormalTemplate(o)) continue;
    // The row's concept travels with it. A baseline row named `infarct` is the same
    // unreviewed statement as its sentence "No acute infarct is seen.", and leaving
    // the identifier in the corpus let that identifier ground a diagnosis — the word
    // appeared, so the invented infarct looked supplied.
    for (const text of [o.concept, o.findingsText, o.impressionText ?? "", o.recommendationText ?? ""]) {
      for (const sentence of splitReportSentences(text.toLowerCase())) {
        const one = sentence.replace(/\s+/g, " ").trim();
        if (one) out.add(one);
      }
    }
  }
  return out;
}

/**
 * What the RADIOLOGIST said, as opposed to what the template said when he opened the
 * examination. Same corpus minus the scaffold's own sentences, matched whole-sentence
 * after whitespace normalisation.
 *
 * PR #1257 established that the ledger always knew which rows were scaffolding; the
 * composer boundary destroyed that, and #1257 restored it into the snapshot. This is
 * the second half: a provisional normal is not clinical ground truth, so it cannot be
 * used either to prove an abnormality word was supplied or to declare one denied.
 * Without this, `No acute infarct is seen.` grounds an invented infarct (measured
 * 2026-11-02: a draft asserting one on a normal study came back READY with no
 * warning), and the same sentence would refuse every real stroke report once the
 * denial rule sees it.
 */
function withoutScaffoldSentences(text: string, scaffold: Set<string>): string {
  return splitReportSentences(text)
    .filter((sentence) => {
      const one = sentence.replace(/\s+/g, " ").trim();
      return one.length > 0 && !scaffold.has(one);
    })
    .join("\n");
}

function authoredCorpus(snapshot: ComposerInputSnapshot): string {
  return withoutScaffoldSentences(groundedCorpus(snapshot), scaffoldSentenceSet(snapshot));
}

/**
 * The same claims with an observation's `concept` token left out.
 *
 * `reportSideCorpus` joins concept and prose with a space, so a Quick Select or voice
 * row named `infarct` contributes the bare word "infarct" to the sentence the denial
 * detector reads — and `findDeniedFindings` calls anything with no denial cue in front
 * of it an affirmation. Measured 2026-11-02: `No acute infarct.` authored by the
 * radiologist himself, with a draft asserting one, returned NO error at all, because
 * the row's own identity had disarmed the rule that exists to stop exactly that. The
 * concept stays in the grounding corpus (a catalogue word is a word he chose) and goes
 * here, because a denial is a clinical statement and an identifier is not one.
 */
function authoredClaimsCorpus(snapshot: ComposerInputSnapshot): string {
  const claims = [
    snapshot.findings ?? "",
    snapshot.impression ?? "",
    snapshot.recommendation ?? "",
    snapshot.technique ?? "",
    additionalReportNarrative(snapshot),
    (snapshot.observations ?? [])
      .filter((o) => !isProvisionalNormalTemplate(o))
      .map((o) => [o.findingsText, o.impressionText ?? "", o.recommendationText ?? ""].join(" "))
      .join("\n"),
    snapshot.clinicalHistory ?? "",
  ].join("\n").toLowerCase();
  return withoutScaffoldSentences(claims, scaffoldSentenceSet(snapshot));
}

/**
 * A sentence that OPENS with a denial cue is a negative whatever its length — the
 * allowance below needs that, because `termPolarity`'s 40-character window does not
 * reach far enough back for "No diffusion restriction to suggest acute infarct."
 */
const SENTENCE_HEAD_DENIED_RE =
  /^\s*(?:no|not|without|absent|negative|free of|clear of|denies|denied)\b/i;

/**
 * Is this abnormality word in the draft only ever NEGATED, on the strength of a normal
 * the template itself asserted?
 *
 * Taking the scaffold out of the grounding corpus is what stops an invented diagnosis
 * hiding behind `No acute infarct is seen.` — and it would also refuse a faithful
 * report, because the draft has to be allowed to keep saying the normal the template
 * wrote. So a term the draft never asserts is allowed when the template named it:
 * `No acute infarct is seen.` carried over, or reworded as `No diffusion restriction to
 * suggest acute infarct.`
 *
 * The negation test is deliberately wider than `termPolarity` alone. That helper looks
 * for a denial cue within 40 characters in front of the term, which is right for
 * deciding what a report CLAIMS and too tight here: "No diffusion restriction to
 * suggest acute infarct." puts its cue 48 characters from the term, so the medicine is
 * a negative and the window reads an assertion.
 *
 * A term the template never named stays ungrounded even when negated, so an invented
 * reassurance — "No fracture." in an MRI brain that never discussed bone — is refused.
 */
function preservedScaffoldNegation(output: string, scaffoldText: string, hint: string): boolean {
  if (!mentionsGroundedTerm(scaffoldText, hint)) return false;
  let sawMention = false;
  for (const sentence of claimSentences(output)) {
    const lower = sentence.toLowerCase();
    if (!mentionsGroundedTerm(lower, hint)) continue;
    sawMention = true;
    if (SENTENCE_HEAD_DENIED_RE.test(lower)) continue;
    if (termPolarity(lower, hint) === "negative") continue;
    return false;
  }
  return sawMention;
}

const MEASUREMENT_TOKEN_RE = /\b\d+(?:\.\d+)?\s*(?:mm|cm|ml|cc|hu)\b/gi;

function extractMeasurementTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(MEASUREMENT_TOKEN_RE)) {
    if (m[0]) out.add(m[0].toLowerCase().replace(/\s+/g, ""));
  }
  return out;
}

function detectMissingMeasurements(inputCorpus: string, outputText: string): string[] {
  const input = extractMeasurementTokens(inputCorpus);
  const output = extractMeasurementTokens(outputText);
  const missing: string[] = [];
  for (const t of input) {
    if (!output.has(t)) missing.push(t);
  }
  return missing;
}

/**
 * Extract all laterality tokens from a text (case-insensitive).
 * Returns a Set of normalized tokens: "right", "left", "bilateral", "unilateral".
 */
function extractLateralityTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  for (const pair of LATERALITY_PAIRS) {
    for (const t of pair) {
      // Word-boundary match to avoid matching "right" inside "brightness".
      const re = new RegExp(`\\b${t}\\b`, "gi");
      if (re.test(lower)) tokens.add(t);
    }
  }
  return tokens;
}

/**
 * Extract all spinal levels from a text (e.g. L3-L4, L4-L5, C5-C6).
 * Returns a Set of normalized uppercase levels.
 */
function extractLevels(text: string): Set<string> {
  const levels = new Set<string>();
  const matches = text.matchAll(LEVEL_RE);
  for (const m of matches) {
    if (m[0]) levels.add(m[0].toUpperCase());
  }
  return levels;
}

/**
 * Check for laterality swaps between input and output.
 *
 * A swap is flagged when the output contains a laterality token that is the
 * OPPOSITE of a token present in the input, AND the input's token does NOT
 * appear in the output.
 *
 * Example: input has "right infarct", output has "left infarct" and NOT "right"
 * → flagged as a right→left swap.
 */
function detectLateralitySwaps(inputCorpus: string, outputText: string): string[] {
  const swaps: string[] = [];
  const inputTokens = extractLateralityTokens(inputCorpus);
  const outputTokens = extractLateralityTokens(outputText);
  for (const [a, b] of LATERALITY_PAIRS) {
    if (inputTokens.has(a) && outputTokens.has(b) && !outputTokens.has(a)) {
      swaps.push(`${a}→${b}`);
    }
  }
  return swaps;
}

/**
 * A side the ADVICE names that nothing supplied.
 *
 * Not {@link detectLateralitySwaps}, for two measured reasons. It is a swap test over
 * findings+impression+advice concatenated, so a Findings that still says "right"
 * satisfies `outputTokens.has(a)` and hides a "left" the advice introduced on its own:
 * a right-sided DVT advised as "Repeat Doppler of the LEFT lower limb in one week"
 * came back ok=true with no swap and no error, and its only signal was the same
 * advisory warning the correct advice produced. And a swap test false-fires on prose
 * that is right — mri-brain-infarct and ct-brain-subdural both already trip it on
 * their CLEAN text, because a right-sided infarct with left-sided weakness in the
 * history is the correct contralateral picture, not a swap.
 *
 * "Introduced" is the same question {@link detectLevelChanges} already asks of a
 * spinal level, so the advice is now read the way the rest of this file reads a fact
 * the AI was not given. Measured on the golden corpus: 0 of 20 correct
 * recommendations name a side nothing supplied.
 *
 * Grounding includes each observation's structured laterality slot, not only its
 * prose. {@link groundedCorpus} reads concept/findingsText/impressionText/
 * recommendationText, so a side the radiologist picked from a laterality chip and
 * never typed would otherwise be reported as invented.
 */
function ungroundedSidesInAdvice(
  snapshot: ComposerInputSnapshot,
  corpus: string,
  advice: string,
): string[] {
  const supplied = extractLateralityTokens(corpus);
  for (const o of snapshot.observations ?? []) {
    for (const t of extractLateralityTokens(o.laterality ?? "")) supplied.add(t);
  }
  return [...extractLateralityTokens(advice)].filter((t) => !supplied.has(t));
}

/**
 * Check for spinal level changes between input and output.
 *
 * A level change is flagged when the output contains a level that was NOT
 * present in the input. This catches "L4-L5 in input → L3-L4 in output"
 * hallucinations.
 */
function detectLevelChanges(inputCorpus: string, outputText: string): string[] {
  const inputLevels = extractLevels(inputCorpus);
  const outputLevels = extractLevels(outputText);
  const changes: string[] = [];
  for (const ol of outputLevels) {
    if (!inputLevels.has(ol)) {
      changes.push(ol);
    }
  }
  return changes;
}

/**
 * Check for severity escalations between input and output.
 *
 * An escalation is flagged when the input contains a milder severity and the
 * output contains a more severe one (and the milder one is NOT in the output).
 *
 * Example: input "mild disc bulge" → output "severe disc bulge" (and no "mild")
 * → flagged as mild→severe escalation.
 */
function detectSeverityEscalations(inputCorpus: string, outputText: string): string[] {
  const escalations: string[] = [];
  for (const [mild, severe] of SEVERITY_ESCALATIONS) {
    const inputHasMild = new RegExp(`\\b${mild}\\b`, "i").test(inputCorpus);
    const outputHasSevere = new RegExp(`\\b${severe}\\b`, "i").test(outputText);
    const outputHasMild = new RegExp(`\\b${mild}\\b`, "i").test(outputText);
    if (inputHasMild && outputHasSevere && !outputHasMild) {
      escalations.push(`${mild}→${severe}`);
    }
  }
  return escalations;
}

function slotKey(o: ComposeObservation): string {
  const norm = (s: string | null | undefined) =>
    (s ?? "").replace(/\r\n/g, "\n").replace(/[ \t]+/g, " ").trim().toLowerCase();
  return `${norm(o.region)}|${norm(o.concept)}|${norm(o.level)}|${norm(o.laterality)}`;
}

function oppositeLaterality(lat: string): string | null {
  const l = lat.toLowerCase();
  if (l === "right") return "left";
  if (l === "left") return "right";
  return null;
}

/**
 * Definite (hard-fail) clinical mutations using canonical observation slots.
 * Returns only unambiguous cases; ambiguous multi-lesion stays advisory-only.
 */
export function detectDefiniteClinicalMutations(
  snapshot: ComposerInputSnapshot,
  draft: ComposerDraftOutput,
): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const observations = snapshot.observations ?? [];
  const output = [draft.findings, draft.impression, draft.recommendation].join("\n");
  const outputLower = output.toLowerCase();
  const scaffold = [
    snapshot.findings,
    snapshot.impression,
    snapshot.technique,
    additionalReportNarrative(snapshot),
  ].join("\n");
  const suppliedLevels = new Set<string>();
  for (const lv of extractLevels(
    [
      scaffold,
      ...observations.map((o) => [o.level, o.findingsText, o.impressionText].filter(Boolean).join(" ")),
    ].join("\n"),
  )) {
    suppliedLevels.add(lv);
  }

  // 1) Unique supplied measurement disappears or changes
  const inputMeasurements = extractMeasurementTokens(
    [
      scaffold,
      ...observations.map((o) => [o.findingsText, o.impressionText].filter(Boolean).join(" ")),
    ].join("\n"),
  );
  const outputMeasurements = extractMeasurementTokens(output);
  if (inputMeasurements.size === 1) {
    const only = [...inputMeasurements][0]!;
    if (!outputMeasurements.has(only)) {
      errors.push("measurement_mutation");
      warnings.push(`Unique supplied measurement '${only}' was dropped or changed.`);
    }
  } else if (inputMeasurements.size > 1) {
    // Multiple measurements: hard-fail only when ALL unique tokens from a single
    // observation slot disappear; otherwise remain advisory (handled elsewhere).
    for (const o of observations) {
      const obsTokens = extractMeasurementTokens(
        [o.findingsText, o.impressionText ?? ""].join(" "),
      );
      if (obsTokens.size !== 1) continue;
      const tok = [...obsTokens][0]!;
      // Unique across entire input?
      let count = 0;
      for (const t of inputMeasurements) if (t === tok) count += 1;
      // extractMeasurementTokens is a Set so uniqueness is global
      const appearsInOther = observations.some((other) => {
        if (other === o) return false;
        return extractMeasurementTokens(
          [other.findingsText, other.impressionText ?? ""].join(" "),
        ).has(tok);
      });
      if (!appearsInOther && !outputMeasurements.has(tok)) {
        // Only hard-fail if this was the sole occurrence of this measurement token
        // and the slot is uniquely identifiable.
        const sameConcept = observations.filter((x) => slotKey(x) === slotKey(o));
        if (sameConcept.length === 1) {
          errors.push("measurement_mutation");
          warnings.push(`Supplied measurement '${tok}' for slot ${slotKey(o)} was dropped or changed.`);
        }
      }
    }
  }

  // 2) Single-observation right↔left swap (definite)
  const lateralityObs = observations.filter(
    (o) => o.laterality && /^(right|left)$/i.test(o.laterality.trim()),
  );
  if (lateralityObs.length === 1) {
    const o = lateralityObs[0]!;
    const from = o.laterality!.trim().toLowerCase();
    const to = oppositeLaterality(from);
    if (to) {
      const outputHasTo = new RegExp(`\\b${to}\\b`, "i").test(outputLower);
      const outputHasFrom = new RegExp(`\\b${from}\\b`, "i").test(outputLower);
      if (outputHasTo && !outputHasFrom) {
        errors.push("laterality_swap");
        warnings.push(`Definite laterality swap detected: ${from}→${to}.`);
      }
    }
  }

  // 3) Output spinal level absent from all supplied observations/scaffold
  const outputLevels = extractLevels(output);
  const introduced = [...outputLevels].filter((lv) => !suppliedLevels.has(lv));
  if (introduced.length > 0 && suppliedLevels.size > 0) {
    errors.push("level_change");
    warnings.push(
      `Output spinal level absent from supplied observations/scaffold: ${introduced.join(", ")}.`,
    );
  }

  // 4) mild→severe / moderate→severe within the same canonical observation slot
  for (const o of observations) {
    const sev = (o.severity ?? "").trim().toLowerCase();
    if (!sev) continue;
    const sameSlotPeers = observations.filter((x) => slotKey(x) === slotKey(o));
    if (sameSlotPeers.length !== 1) continue; // ambiguous multi-slot
    for (const [mild, severe] of [
      ["mild", "severe"],
      ["moderate", "severe"],
      ["minimal", "severe"],
    ] as const) {
      if (sev !== mild) continue;
      const level = (o.level ?? "").trim();
      const concept = (o.concept ?? "").trim();
      // Require the severe token near the same level/concept in output, and
      // the original mild severity for this slot to be absent.
      const severeNearSlot = level
        ? new RegExp(`${severe}[\\s\\S]{0,40}${level.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}|${level.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]{0,40}${severe}`, "i")
        : new RegExp(`\\b${severe}\\b`, "i");
      const mildPresent = new RegExp(`\\b${mild}\\b`, "i").test(outputLower);
      if (severeNearSlot.test(output) && !mildPresent) {
        // If another observation already supplies `severe` at a different slot, skip (not definite).
        const otherSevere = observations.some(
          (x) => slotKey(x) !== slotKey(o) && (x.severity ?? "").toLowerCase() === severe,
        );
        if (!otherSevere) {
          errors.push("severity_escalation");
          warnings.push(
            `Definite severity escalation in slot ${slotKey(o)}: ${mild}→${severe}` +
              (concept ? ` (${concept})` : "") +
              ".",
          );
        }
      }
    }
  }

  return { errors, warnings };
}

/**
 * ──────────────────── THE CANONICAL CANAL RECORD ────────────────────
 *
 * Every measurement rule above reads PROSE on both sides: the numbers the
 * radiologist typed, against the numbers the answer contains. That is the whole
 * story when the numbers live in the text, and no story at all when they do not.
 * Since RIS-013 the canal AP diameters are recorded in a measurement grid and
 * persisted in `structured_json.careCanalApProvenance`, and the signed report's
 * canal table is printed FROM THAT RECORD — so a draft could restate a disc's
 * diameter wrongly, or state one for a level the record refuses to answer for, and
 * reach READY with the table underneath it saying something else. One patient, two
 * diameters, and no check that could see it.
 *
 * These rules take the record as the input instead. The projection
 * (`canalApComposerReadings`) is the same fold the print preparers answer through,
 * so what is enforced here is what the report will actually print.
 *
 * The exemption that keeps an honest draft alive: a number the RADIOLOGIST already
 * dictated is not the AI's invention. If the prose and the record disagreed before
 * this job ran, the table wins in the printed report and the radiologist resolves
 * the disagreement — refusing to professionalise their own sentence is not a
 * remedy, it is an outage. So both hard rules compare against the input claims.
 */

/** A sentence about the canal, in whichever words CARE's templates use. */
const CANAL_CLAIM_MENTION_RE =
  /\b(?:spinal\s+)?canal\b|\bthecal\s+sac\b|\bAP\s+diamet\w*|\bAPD\b/i;

/** One diameter stated in millimetres. */
const CANAL_MM_RE = /\b\d+(?:\.\d+)?\s*mm\b/gi;

function canalMmNumbers(text: string): Set<number> {
  const out = new Set<number>();
  for (const m of (text ?? "").matchAll(CANAL_MM_RE)) {
    const n = Number((m[0] ?? "").match(/\d+(?:\.\d+)?/)?.[0]);
    if (Number.isFinite(n)) out.add(n);
  }
  return out;
}

/**
 * The canal diameters a text attributes to exactly ONE level.
 *
 * Deliberately that narrow. A sentence with two levels or two numbers ("the canal
 * measures 12, 11 and 9 mm at L1-L2, L2-L3 and L3-L4") is normal dictation, and
 * pairing them by position is how a validator starts firing on correct reports —
 * the failure mode this file has been hardened against. Such a sentence is left to
 * the rules that already read the numbers themselves.
 */
function canalClaimsByLevel(
  text: string,
): Array<{ level: string; mm: number; sentence: string }> {
  const out: Array<{ level: string; mm: number; sentence: string }> = [];
  for (const sentence of claimSentences(text)) {
    if (!CANAL_CLAIM_MENTION_RE.test(sentence)) continue;
    const numbers = [...canalMmNumbers(sentence)];
    if (numbers.length !== 1) continue;
    const levels = new Set<string>();
    for (const token of extractConservationLevels(sentence)) {
      const canonical = canonicalizeCanalLevel(token.canonical);
      if (canonical) levels.add(canonical);
    }
    if (levels.size !== 1) continue;
    out.push({ level: [...levels][0]!, mm: numbers[0]!, sentence });
  }
  return out;
}

export type CanonicalCanalFindings = {
  errors: string[];
  warnings: string[];
  /** Canonical diameters the answer never states. Advisory by design. */
  unstatedLevels: string[];
};

/**
 * Compare a draft against the canonical canal record, independently of prose.
 *
 * `inputText` is everything the radiologist supplied (their report and their
 * observations); `outputText` is what the model wrote.
 */
export function detectCanonicalCanalDivergences(
  canalAp: CanalApComposerRecord,
  inputText: string,
  outputText: string,
): CanonicalCanalFindings {
  const errors: string[] = [];
  const warnings: string[] = [];
  const unstatedLevels: string[] = [];
  if (canalAp.isEmpty) return { errors, warnings, unstatedLevels };

  const inputClaims = new Set(canalClaimsByLevel(inputText).map((c) => `${c.level}|${c.mm}`));

  for (const claim of canalClaimsByLevel(outputText)) {
    // The radiologist said it first, so the answer is not the thing that changed it.
    if (inputClaims.has(`${claim.level}|${claim.mm}`)) continue;
    const reading = canalAp.readings.find((r) => r.level === claim.level);
    if (reading) {
      if (Number(reading.valueMm) !== claim.mm) {
        if (!errors.includes("canal_measurement_mutation")) errors.push("canal_measurement_mutation");
        warnings.push(
          `Canal AP diameter changed at ${claim.level}: the record holds ${reading.valueMm} mm, `
            + `the draft states ${claim.mm} mm ("${claim.sentence.trim()}"). The signed table prints `
            + "the record, so this report would carry two diameters for one disc.",
        );
      }
      continue;
    }
    if (canalAp.declinedLevels.includes(claim.level)) {
      if (!errors.includes("canal_measurement_invented")) errors.push("canal_measurement_invented");
      warnings.push(
        `Canal AP diameter stated for ${claim.level}, a level the canonical record refuses to `
          + `answer for (${claim.mm} mm in "${claim.sentence.trim()}"). Nothing is measured there, `
          + "so nothing may be reported there.",
      );
    }
  }

  // A canonical diameter the answer never mentions. Advisory, because the prompt
  // explicitly tells the model NOT to restate every level — the table prints them —
  // so silence is the instructed behaviour, not a fault. What was missing is that it
  // used to be invisible; this names it for the radiologist.
  const outputNumbers = canalMmNumbers(outputText);
  for (const reading of canalAp.readings) {
    if (outputNumbers.has(Number(reading.valueMm))) continue;
    unstatedLevels.push(`${reading.level} (${reading.valueMm} mm)`);
  }
  if (unstatedLevels.length > 0) {
    warnings.push(
      "Canal AP diameters the report will print but this draft does not mention: "
        + `${unstatedLevels.join(", ")}.`,
    );
  }

  return { errors, warnings, unstatedLevels };
}

/**
 * ──────────────────────────────── CLINICAL CONSERVATION ────────────────────────────────
 *
 * Every other rule in this file asks "did the AI ADD something it was not told?".
 * A professionalize / refine / combine job has the opposite duty, and CARE had no
 * check for it at all: "did the answer keep everything the radiologist wrote?"
 *
 * That gap was silent by construction. The refinement prompt used to withhold the
 * back half of the report, and a dropped measurement was an advisory warning
 * (`validateComposerOutput` line ~430) that still let the job reach READY and be
 * accepted into the report of record. A 2,400-character lumbar report asked to be
 * "made more professional" could come back with three of its five canal
 * diameters, and nothing anywhere said so.
 *
 * So for the kinds whose contract is preservation, facts that were IN the input
 * text are required IN the output text. Numbers and vertebral levels are counted,
 * not paraphrased — they are the two classes of radiology content where a
 * rewording is never an excuse for an omission.
 */

const MEASUREMENT_UNIT = String.raw`(?:mm|cm|ml|cc|hu)`;
const MEASUREMENT_SINGLE_RE = new RegExp(
  String.raw`\b\d+(?:\.\d+)?\s*${MEASUREMENT_UNIT}\b`,
  "gi",
);
/**
 * A comma list sharing one unit — how dictated measurements actually arrive:
 * "AP canal 12, 11, 9, 10, 13 mm". The single-value regex above reads only
 * "13 mm" from that string, which is why five measurements used to be protected
 * as one.
 *
 * The separators are deliberately loose because a professionalised report writes
 * the same dictation as "12, 11, 9, 10 and 13 mm", and a guard that fails an
 * honest rewrite is worse than no guard. What holds the looseness in check is the
 * comma requirement below: "the patient is 45 and 12 mm of stenosis" and
 * "bulge at L4-L5 and 8 mm canal" must not be read as measurement series.
 */
const MEASUREMENT_SERIES_RE = new RegExp(
  String.raw`\b(\d+(?:\.\d+)?(?:\s*,\s*\d+(?:\.\d+)?)+(?:\s+(?:and|or|&)\s+\d+(?:\.\d+)?)?)\s*(${MEASUREMENT_UNIT})\b`,
  "gi",
);

/** L4-L5, L4-5, L4/5, L4 to L5, C5-C6, C7-T1. Groups: letter, n1, optional 2nd letter, n2. */
const LEVEL_PAIR_RE = /\b([lcdst])(\d{1,2})\s*(?:-|–|—|\/|\bto\b)\s*([lcdst])?(\d{1,2})\b/gi;
/** L5, S1, T12 — after pairs are removed, so "L4-L5" does not also demand "L4". */
const LEVEL_SINGLE_RE = /\b([lcdst])(\d{1,2})\b/gi;

function normMeasurement(value: string, unit: string): string {
  return `${value.replace(/\s+/g, "")}${unit.toLowerCase()}`;
}

export function extractConservationMeasurements(text: string): Set<string> {
  const raw = text ?? "";
  const out = new Set<string>();
  for (const m of raw.matchAll(MEASUREMENT_SINGLE_RE)) {
    const hit = m[0] ?? "";
    const value = hit.match(/\d+(?:\.\d+)?/)?.[0];
    const unit = hit.match(/(mm|cm|ml|cc|hu)/i)?.[1];
    if (value && unit) out.add(normMeasurement(value, unit));
  }
  for (const m of raw.matchAll(MEASUREMENT_SERIES_RE)) {
    const list = m[1] ?? "";
    const unit = m[2] ?? "";
    for (const part of list.split(/\s*(?:,|\band\b|\bor\b|&)\s*/i)) {
      const value = part.match(/\d+(?:\.\d+)?/)?.[0];
      if (value) out.add(normMeasurement(value, unit));
    }
  }
  return out;
}

/**
 * Level tokens, normalised so "L4-5", "L4/L5", "l4 to l5" and "L4-L5" are the
 * same fact: the input is allowed to be sloppy and the output is not allowed to
 * lose the level. `components` holds the two singles a pair implies, which is
 * what lets the checker accept "at L4 and L5" as preservation of "L4-L5".
 */
export type ConservationLevelToken = { canonical: string; components: string[] };

export function extractConservationLevels(text: string): ConservationLevelToken[] {
  const raw = text ?? "";
  const out: ConservationLevelToken[] = [];
  const seen = new Set<string>();
  let rest = raw;
  for (const m of raw.matchAll(LEVEL_PAIR_RE)) {
    const openLetter = (m[1] ?? "").toUpperCase();
    const first = m[2] ?? "";
    const closeLetter = (m[3] ?? "").toUpperCase() || openLetter;
    const second = m[4] ?? "";
    if (!openLetter || !first || !second) continue;
    const canonical = `${openLetter}${first}-${second}`;
    if (!seen.has(canonical)) {
      seen.add(canonical);
      out.push({
        canonical,
        components: [`${openLetter}${first}`, `${closeLetter}${second}`],
      });
    }
    rest = rest.split(m[0]).join(" ");
  }
  for (const m of rest.matchAll(LEVEL_SINGLE_RE)) {
    const letter = (m[1] ?? "").toUpperCase();
    const num = m[2] ?? "";
    if (!letter || !num) continue;
    const canonical = `${letter}${num}`;
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    out.push({ canonical, components: [] });
  }
  return out;
}

/**
 * Severity and morphology are the two remaining classes of fact a rewrite has
 * no licence to restate into something else. Each entry is a CLINICAL CLASS with
 * the wordings CARE's own templates and dictated text use for it, so "recess
 * narrowing" rewritten as "recess stenosis" survives, while "mild" rewritten as
 * "severe" or "bulge" rewritten as "extrusion" is an omission of what was
 * dictated. The classes are deliberately small: a synonym list wide enough to
 * fold "protrusion" into "extrusion" would fold two different operations.
 */
const CONSERVED_SEVERITY: ReadonlyArray<readonly [string, readonly string[], string?]> = [
  ["mild", ["mild", "minimal", "slight", "early"]],
  ["moderate", ["moderate", "moderately"]],
  ["severe", ["severe", "marked", "significant", "gross", "profound"]],
];

const CONSERVED_MORPHOLOGY: ReadonlyArray<readonly [string, readonly string[], string?]> = [
  ["bulge", ["bulge", "bulging", "bulged"]],
  ["protrusion", ["protrusion", "protruding"]],
  ["extrusion", ["extrusion", "extruded"]],
  ["sequestration", ["sequestration", "sequestered", "migrated fragment"]],
  ["diffuse", ["diffuse", "circumferential"]],
  ["broad-based", ["broad-based", "broad based", "sessile", "wide-based"]],
  ["focal", ["focal", "localised", "localized"]],
  ["stenosis", ["stenosis", "narrowing", "narrowed"]],
  ["facet hypertrophy", ["hypertrophy", "hypertrophied", "arthropathy", "arthrosis"], "facet"],
  ["flavum hypertrophy", ["hypertrophy", "hypertrophied", "thickening", "thickened", "enlargement", "enlarged"], "flavum|ligament"],
  ["compression", ["compression", "compressing", "compressed", "impingement", "effacement", "effaced"]],
  ["oedema", ["oedema", "edema", "swelling"]],
  ["desiccation", ["desiccation", "desiccated", "dehydration", "dewatered"]],
  // The claims §2 names that are not a morphology word but must survive just the
  // same. Each is `near`-scoped to its structure so one claim cannot satisfy
  // another: "foraminal narrowing" is not preserved by "recess narrowing".
  ["cord compression", ["compression", "compressed", "effaced", "impingement"], "cord"],
  ["cord signal abnormality", ["abnormal signal", "signal abnormality", "abnormal cord signal", "abnormal signal intensity", "myelopathy", "cord oedema", "cord edema", "cord signal change"], "cord"],
  ["root involvement", ["compressing", "compression", "effacing", "displacing", "involving", "impinging", "contact"], "root"],
  ["foraminal narrowing", ["narrowing", "narrowed", "stenosis", "reduced", "compromised", "effacement"], "foramin"],
  ["canal diameter", ["canal", "thecal sac"], ""],
  ["midline shift", ["shift", "displacement", "deviation"], "midline"],
  ["DWI restriction", ["restriction", "restricted diffusion", "bright dwi", "high dwi"], "dwi|adc|restriction"],
];

/**
 * Where a lesion is. Anatomical attribution is part of the finding: a 2.4 cm
 * "left MCA territory" infarct rewritten as a "right MCA infarct" keeps its size
 * and its laterality word and is still a different patient's scan. Each entry is
 * one term with the wordings that mean it; only terms actually present in the
 * input are demanded of the output.
 *
 * Segment words ("lumbar", "cervical", "sacral") are deliberately NOT here. The
 * level checks already demand L4-L5 and friends, the snapshot carries the region
 * as structured data, and a rewrite is allowed to name the same part of the body
 * differently — guarding the word would refuse honest reports for a fact that is
 * already protected twice.
 */
const ANATOMICAL_LOCATION_TERMS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["MCA", ["mca", "middle cerebral"]],
  ["ACA", ["aca", "anterior cerebral"]],
  ["PCA", ["pca", "posterior cerebral"]],
  ["basal ganglia", ["basal ganglia", "basal ganglion"]],
  ["thalamus", ["thalamus", "thalamic"]],
  ["hypothalamus", ["hypothalamus", "hypothalamic"]],
  ["periventricular", ["periventricular", "periventricular region"]],
  ["subcortical", ["subcortical", "sub-cortical"]],
  ["deep white matter", ["deep white matter"]],
  ["centrum semiovale", ["centrum semiovale"]],
  ["cortical", ["cortical", "cortex"]],
  ["temporal", ["temporal"]],
  ["frontal", ["frontal"]],
  ["parietal", ["parietal"]],
  ["occipital", ["occipital"]],
  ["insular", ["insular", "insula"]],
  ["cerebellar", ["cerebellar", "cerebellum"]],
  ["brainstem", ["brainstem", "brain stem", "pontine", "pons", "medullary", "midbrain"]],
  ["posterior fossa", ["posterior fossa"]],
  ["parasagittal", ["parasagittal"]],
  ["sylvian", ["sylvian"]],
  ["cavernous", ["cavernous"]],
  ["sellar region", ["sellar", "suprasellar", "sello-suprasellar", "sellasuprasellar"]],
  ["foraminal", ["foraminal", "foramen", "foramina"]],
  ["lateral recess", ["lateral recess", "recess"]],
  ["central canal", ["central canal", "spinal canal", "thecal sac"]],
  ["paracentral", ["paracentral", "para-central"]],
  ["paramedian", ["paramedian", "para-median"]],
];

/**
 * Terms the uncertainty rule follows. Wider than `ABNORMALITY_HINTS` on purpose:
 * the hint list gates INVENTION, where a synonym the validator does not know
 * would block an honest draft, while this list only ever compares a sentence the
 * radiologist already hedged against the same word in the answer, so a missed
 * synonym loses detection power rather than refusing a good report.
 */
const UNCERTAINTY_TRACKED_TERMS: readonly string[] = [
  ...ABNORMALITY_HINTS,
  "oedema",
  "edema",
  "swelling",
  "mass effect",
  "midline shift",
  "empyema",
  "demyelination",
  "demyelinating",
  "hydrocephalus",
  "venous thrombosis",
  "arterial occlusion",
  "cerebritis",
  "meningitis",
];

/**
 * A grading scale is a measurement. "Fazekas grade 2" rewritten as "Fazekas
 * grade 1" changes the clinical grade while keeping the word, so the number
 * beside the scale name is compared, not the scale name alone.
 */
const GRADE_RE = /\b(fazekas|matsubara|fisher grade|mcdr)\b[^\d]{0,12}(\d+|[ivx]+)\b/gi;

/**
 * Class membership. Without `near`, a class is present when any alias appears
 * anywhere. With `near`, an alias only counts inside a sentence that also names
 * the structure it belongs to — which is how one synonym pair is allowed without
 * allowing the wrong one.
 */
function mentionsAnyClass(text: string, words: readonly string[], near?: string): boolean {
  const wordRe = (w: string) =>
    new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
  if (!near) return words.some((w) => wordRe(w).test(text));
  const nearRe = new RegExp(`\\b(?:${near})\\b`, "i");
  return claimSentences(text).some(
    (sentence) => nearRe.test(sentence) && words.some((w) => wordRe(w).test(sentence)),
  );
}

/** Did a whole section that had content come back empty? */
function droppedSections(input: ComposerInputSnapshot, draft: ComposerDraftOutput): string[] {
  const out: string[] = [];
  if ((input.findings ?? "").trim() && !draft.findings.trim()) out.push("FINDINGS");
  if ((input.impression ?? "").trim() && !draft.impression.trim()) out.push("IMPRESSION");
  return out;
}

export type ConservationLosses = {
  droppedMeasurements: string[];
  droppedLevels: string[];
  droppedLaterality: string[];
  droppedSeverity: string[];
  droppedMorphology: string[];
  droppedLocations: string[];
  changedGrades: string[];
  droppedSections: string[];
  /** Facts carried only by the observation list, not the narrative. Advisory. */
  observationOnlyLosses: string[];
  errors: string[];
  warnings: string[];
};

/**
 * What the preserving kinds were given in their own report text, and what came
 * back. Narrative facts (Findings/Impression) are demanded; facts that appear
 * only in the structured observation list are reported, because a legitimate
 * restructure can move or fold them.
 */
export function detectConservationLosses(
  snapshot: ComposerInputSnapshot,
  draft: ComposerDraftOutput,
): ConservationLosses {
  const inputNarrative = [
    snapshot.findings ?? "",
    snapshot.impression ?? "",
    // For a COMBINE, the merged report is part of what must survive. For every
    // other preserving kind this is empty and the check is unchanged.
    additionalReportNarrative(snapshot),
  ].join("\n");
  const outputText = [draft.findings, draft.impression].join("\n");
  const obsNarrative = (snapshot.observations ?? [])
    .map((o) => [o.findingsText, o.impressionText ?? "", o.measurement ?? ""].join(" "))
    .join("\n");

  const errors: string[] = [];
  const warnings: string[] = [];

  const inM = extractConservationMeasurements(inputNarrative);
  const outM = extractConservationMeasurements(outputText);
  const droppedMeasurements = [...inM].filter((t) => !outM.has(t));
  if (droppedMeasurements.length > 0) {
    errors.push("measurement_dropped");
    warnings.push(
      `Dropped measurement(s) the radiologist had written: ${droppedMeasurements.join(", ")}.`,
    );
  }

  const inLevels = extractConservationLevels(inputNarrative);
  const outLevels = extractConservationLevels(outputText);
  const outCanonical = new Set(outLevels.map((t) => t.canonical));
  const outSingles = new Set<string>();
  for (const t of outLevels) {
    outSingles.add(t.canonical);
    for (const c of t.components) outSingles.add(c);
  }
  const droppedLevels = inLevels
    .filter((t) => {
      // A pair counts as preserved when the output states the pair, or states
      // both of its levels separately — "at L4 and L5" is not an omission of
      // "L4-L5", and reading it as one would fail honest rewrites.
      if (outCanonical.has(t.canonical)) return false;
      if (t.components.length === 2) {
        const [a, b] = t.components;
        if (outSingles.has(a ?? "") && outSingles.has(b ?? "")) return false;
      }
      return true;
    })
    .map((t) => t.canonical);
  if (droppedLevels.length > 0) {
    errors.push("level_dropped");
    warnings.push(
      `Dropped vertebral/disc level(s) the radiologist had written: ${[...new Set(droppedLevels)].join(", ")}.`,
    );
  }

  const inLat = extractLateralityTokens(inputNarrative);
  const outLat = extractLateralityTokens(outputText);
  const droppedLaterality = [...inLat].filter((t) => !outLat.has(t));
  if (droppedLaterality.length > 0) {
    errors.push("laterality_dropped");
    warnings.push(
      `Dropped laterality the radiologist had written: ${droppedLaterality.join(", ")}.`,
    );
  }

  const droppedSeverity = CONSERVED_SEVERITY.filter(
    ([, words, near]) =>
      mentionsAnyClass(inputNarrative, words, near) && !mentionsAnyClass(outputText, words, near),
  ).map(([name]) => name);
  if (droppedSeverity.length > 0) {
    errors.push("severity_dropped");
    warnings.push(
      `Dropped severity the radiologist had stated: ${droppedSeverity.join(", ")}.`,
    );
  }

  const droppedMorphology = CONSERVED_MORPHOLOGY.filter(
    ([, words, near]) =>
      mentionsAnyClass(inputNarrative, words, near) && !mentionsAnyClass(outputText, words, near),
  ).map(([name]) => name);
  if (droppedMorphology.length > 0) {
    errors.push("morphology_dropped");
    warnings.push(
      `Dropped disc/lesion morphology the radiologist had stated: ${droppedMorphology.join(", ")}.`,
    );
  }

  const droppedLocations = ANATOMICAL_LOCATION_TERMS.filter(
    ([, words]) => mentionsAnyClass(inputNarrative, words) && !mentionsAnyClass(outputText, words),
  ).map(([name]) => name);
  if (droppedLocations.length > 0) {
    errors.push("location_dropped");
    warnings.push(
      `Dropped anatomical location the radiologist had written: ${droppedLocations.join(", ")}.`,
    );
  }

  // A grade is a measurement. The scale name surviving while its number changes
  // ("Fazekas grade 2" → "Fazekas grade 1") reads like a preserved finding and is
  // not one, so the number is compared beside the scale that carried it.
  const gradesIn = new Map<string, string>();
  for (const m of inputNarrative.matchAll(GRADE_RE)) {
    if (m[1] && m[2]) gradesIn.set(m[1].toLowerCase(), m[2].toUpperCase());
  }
  const gradesOut = new Map<string, string>();
  for (const m of outputText.matchAll(GRADE_RE)) {
    if (m[1] && m[2]) gradesOut.set(m[1].toLowerCase(), m[2].toUpperCase());
  }
  const changedGrades: string[] = [];
  for (const [scale, value] of gradesIn) {
    const out = gradesOut.get(scale);
    if (out === value) continue;
    changedGrades.push(`${scale} ${value}→${out ?? "absent"}`);
  }
  if (changedGrades.length > 0) {
    errors.push("grade_changed");
    warnings.push(`Grading scale altered: ${changedGrades.join(", ")}.`);
  }

  const sections = droppedSections(snapshot, draft);
  if (sections.length > 0) {
    errors.push("section_dropped");
    warnings.push(`Section(s) came back empty although the report had content in them: ${sections.join(", ")}.`);
  }

  const obsOnly: string[] = [];
  for (const t of extractConservationMeasurements(obsNarrative)) {
    if (!outM.has(t) && !inM.has(t)) obsOnly.push(t);
  }
  if (obsOnly.length > 0) {
    warnings.push(
      `Observation measurement(s) not present in the proposal (advisory): ${obsOnly.join(", ")}.`,
    );
  }

  return {
    droppedMeasurements,
    droppedLevels,
    droppedLaterality,
    droppedSeverity,
    droppedMorphology,
    droppedLocations,
    changedGrades,
    droppedSections: sections,
    observationOnlyLosses: obsOnly,
    errors,
    warnings,
  };
}

/**
 * ─────────────────────────────── CLINICAL RELATIONS ───────────────────────────────
 *
 * Everything above counts facts: is "8.2mm" still present, is "left" still present.
 * Counting cannot catch the four failures the owner named, because each of them
 * keeps every token and changes the medicine anyway:
 *
 *   canal 8.2 mm at L4-L5        →  canal 8.2 mm at L5-S1   (same number, other level)
 *   suspected acute infarct      →  acute infarct           (same lesion, higher certainty)
 *   cord was never mentioned     →  the cord is normal      (an invented negative)
 *   field strength never stated  →  performed at 3T         (an invented examination)
 *   non-contrast study           →  post-contrast images    (a different examination)
 *   documented disc extrusion    →  no disc extrusion       (a flipped polarity)
 *
 * So these rules compare RELATIONSHIPS between two texts rather than membership.
 * Each one is written to stay quiet unless the change is definite: a rewrite that
 * loses the level along with the measurement is caught by `level_dropped` and not
 * claimed twice here, a hedge that survives under a different hedging word is not
 * an escalation, and a negative the radiologist actually dictated ("No significant
 * central canal stenosis documented.") is grounded text, never an invention.
 */

/** A claim lives in a sentence; a rewrite may move it but not detach it. */
function claimSentences(text: string): string[] {
  // Dictated findings run together with semicolons ("L4-5 bulge; L5-S1 extrusion"),
  // and a measurement's anatomical owner is only knowable inside one level clause,
  // so the relation rules read a finer sentence than the prose-preservation rules
  // need. Same splitter, one extra boundary — not a second implementation.
  return splitReportSentences(text, true);
}

/**
 * Which levels each measurement is stated next to, sentence by sentence.
 *
 * Levels are kept as TOKENS, not flattened into their component vertebrae: the
 * pair L4-L5 and the pair L5-S1 share L5, and comparing flattened sets would
 * read "8.2 mm moved from L4-L5 to L5-S1" as a preserved fact. A pair still
 * matches when the answer states its two vertebrae separately in the same
 * sentence, which is the rewrite the level rules already allow.
 */
function measurementLevelFacts(text: string): Map<string, ConservationLevelToken[]> {
  const facts = new Map<string, ConservationLevelToken[]>();
  for (const sentence of claimSentences(text)) {
    const measurements = extractConservationMeasurements(sentence);
    if (measurements.size === 0) continue;
    const tokens = extractConservationLevels(sentence);
    for (const m of measurements) {
      const existing = facts.get(m) ?? [];
      for (const t of tokens) if (!existing.some((x) => x.canonical === t.canonical)) existing.push(t);
      facts.set(m, existing);
    }
  }
  return facts;
}

/** Was this level token stated in the sentence, or written as its two vertebrae? */
function levelTokenPresent(token: ConservationLevelToken, present: ConservationLevelToken[]): boolean {
  if (present.some((p) => p.canonical === token.canonical)) return true;
  if (token.components.length !== 2) return false;
  return token.components.every((c) => present.some((p) => p.canonical === c));
}

/**
 * When ONE sentence dictates several measurements, which level pair each number
 * sits nearest to.
 *
 * `measurementLevelFacts` pairs every measurement in a sentence with every level
 * in it, which is right for the one-fact-per-line dictation CARE usually gets and
 * is exactly why a canal run is invisible to `measurement_repositioned`: measured
 * on this branch, "11.8 mm at L1-L2, 12.3 mm at L2-L3" against a dictated
 * "12.3 mm at L1-L2, 11.8 mm at L2-L3" keeps every number, every level and every
 * cross-product pair, and swaps which vertebra is stenosed.
 *
 * Deliberately narrow, because the failure mode of this whole file is over-rejecting
 * honest prose: it only resolves a sentence with at least TWO measurements and at
 * least TWO level pairs, and it only compares PAIR spellings. A run written as a
 * list, or as "12.3 mm between L1 and L2", resolves to nothing here and stays with
 * the rules that already handle it.
 */
function pairedMeasurementLevels(text: string): Map<string, ConservationLevelToken> {
  const out = new Map<string, ConservationLevelToken>();
  for (const sentence of claimSentences(text)) {
    const measurements: Array<{ value: string; at: number }> = [];
    for (const m of sentence.matchAll(MEASUREMENT_SINGLE_RE)) {
      const hit = m[0] ?? "";
      const value = hit.match(/\d+(?:\.\d+)?/)?.[0];
      const unit = hit.match(/(mm|cm|ml|cc|hu)/i)?.[1];
      if (!value || !unit || m.index === undefined) continue;
      measurements.push({ value: normMeasurement(value, unit), at: m.index });
    }
    if (measurements.length < 2) continue;
    const levels: Array<{ token: ConservationLevelToken; at: number }> = [];
    const seen = new Set<string>();
    for (const m of sentence.matchAll(LEVEL_PAIR_RE)) {
      const openLetter = (m[1] ?? "").toUpperCase();
      const first = m[2] ?? "";
      const closeLetter = (m[3] ?? "").toUpperCase() || openLetter;
      const second = m[4] ?? "";
      if (!openLetter || !first || !second || m.index === undefined) continue;
      const canonical = `${openLetter}${first}-${second}`;
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      levels.push({
        token: { canonical, components: [`${openLetter}${first}`, `${closeLetter}${second}`] },
        at: m.index,
      });
    }
    if (levels.length < 2) continue;
    // Pair each number with the nearest level that FOLLOWS it — "12.3 mm at
    // L1-L2" — and refuse to resolve a sentence that is not in that idiom. Two
    // numbers landing on the same level, or one with no level after it, means the
    // dictation is shaped like "at L1-L2 and L2-L3 the canal measures 12.3 mm and
    // 11.8 mm", and guessing there would fire on honest prose.
    const resolved: Array<{ value: string; token: ConservationLevelToken }> = [];
    for (const measurement of measurements) {
      const following = levels.filter((l) => l.at > measurement.at).sort((a, b) => a.at - b.at)[0];
      if (!following || resolved.some((r) => r.token.canonical === following.token.canonical)) {
        resolved.length = 0;
        break;
      }
      resolved.push({ value: measurement.value, token: following.token });
    }
    for (const r of resolved) out.set(r.value, r.token);
  }
  return out;
}

/**
 * Wording that says the radiologist is not committing to the finding. Turning one
 * of these into a plain assertion is a clinical change, not a stylistic one — it
 * is the difference between "operate now" and "operate if it proves out".
 */
const HEDGE_RE =
  /\b(?:suspected|suspect|suspicion for|likely|probable|possibly|possible|indeterminate|equivocal|query|cannot be excluded|cannot exclude|not excluded|no evidence to exclude|suggestive of|suggests|may represent|may reflect|cannot exclude|differential(?: diagnosis)?(?: includes)?|consider(?:ing)?|rule out|r\/o|work-up for|question of|early|evolving)\b/i;

/** Negation immediately before a term is what makes a sentence a negative claim. */
const NEGATION_BEFORE_TERM =
  /\b(?:no|not|without|absent|negative|denies|excluded|free|clear of)\b[\s\S]{0,40}$/i;

/**
 * Where a term first appears, in either of its accepted spellings. Using
 * `indexOf(term)` alone would report "not found" for a sentence that says
 * "haemorrhage" while the term being tested is "hemorrhage", and the caller
 * would then read that sentence as an unhedged, unnegated assertion.
 */function firstTermIndex(lower: string, term: string): number {
  let found = -1;
  for (const variant of [term, ...(GROUNDEDNESS_SPELLINGS[term] ?? [])]) {
    const at = lower.indexOf(variant);
    if (at >= 0 && (found < 0 || at < found)) found = at;
  }
  return found;
}

/**
 * Is the radiologist committing to this term, denying it, or not mentioning it?
 *
 * Exported because reference-knowledge retrieval asks the same question of the same words: a term
 * that appears only inside a denial must not be allowed to pull a positive-pathology reporting rule
 * in front of the model. Grounding and retrieval sharing one negation rule is the point — two
 * definitions of "the radiologist did not say this" would eventually disagree.
 */
export function termPolarity(text: string, term: string): "positive" | "negative" | "absent" {
  let sawPositive = false;
  let sawNegative = false;
  for (const sentence of claimSentences(text)) {
    const lower = sentence.toLowerCase();
    const at = firstTermIndex(lower, term);
    if (at < 0) continue;
    const head = lower.slice(0, at + term.length);
    if (NEGATION_BEFORE_TERM.test(head)) sawNegative = true;
    else sawPositive = true;
  }
  if (sawPositive) return "positive";
  return sawNegative ? "negative" : "absent";
}

/**
 * Is this word only ever DENIED in the text — never asserted?
 *
 * The same two-cue test `preservedScaffoldNegation` uses, one function so that the pass which
 * decides whether a reference rule may be retrieved and the pass that decides whether the output
 * is grounded cannot diverge on what a negative is. `termPolarity`'s 40-character window reads an
 * assertion out of "No diffusion restriction to suggest acute infarct." (cue 48 characters away),
 * so a sentence that OPENS with a denial counts too — after the leading level is stripped, because
 * "L4-L5: No disc bulge." is the way CARE's spine normals are written.
 */
export function termOnlyDenied(text: string, term: string): boolean {
  let sawMention = false;
  for (const sentence of claimSentences(text)) {
    const lower = sentence.toLowerCase();
    if (firstTermIndex(lower, term) < 0) continue;
    sawMention = true;
    if (SENTENCE_HEAD_DENIED_RE.test(lower.replace(LEADING_LEVEL_RE, ""))) continue;
    if (termPolarity(lower, term) === "negative") continue;
    return false;
  }
  return sawMention;
}

/**
 * Anatomy CARE reports on, each entry a label and every wording that means the
 * same structure. Used only to decide whether a NORMALITY claim names something
 * the radiologist never mentioned at all.
 *
 * The alias list is not cosmetic. Measured live on the clinic AI PC (11 Oct 2026),
 * three of eighteen model answers were BLOCKED for "inventing" a normal spinal
 * cord whose report had dictated `Cord signal normal.` and `no cord signal
 * abnormality` — the model wrote the longer name, the flat stem list compared the
 * longer name, and the medicine was identical. A structure is therefore
 * considered discussed when ANY wording for it appears, and only the label is
 * reported. Aliases are added only where the short form cannot mean a different
 * structure in CARE's body sites: `cord` here, but not a bare `root`, which in a
 * brain report is nothing of the sort. `vertebral` and `carotid` were tried and
 * taken back — the next live run blocked a lumbar report for "inventing a normal
 * vertebral artery" because the model wrote "at the L1 vertebral level", which is
 * a vertebra, not an artery.
 */
const CONSTRUCTED_STRUCTURES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["conus", ["conus"]],
  ["spinal cord", ["spinal cord", "cord"]],
  ["cauda equina", ["cauda equina", "cauda"]],
  ["nerve root", ["nerve root"]],
  ["thecal sac", ["thecal sac", "thecal"]],
  ["ventricles", ["ventricl"]],
  ["midline", ["midline"]],
  ["falx", ["falx"]],
  ["brainstem", ["brainstem", "brain stem"]],
  ["cerebellum", ["cerebell"]],
  ["circle of Willis", ["circle of willis"]],
  ["internal carotid artery", ["internal carotid"]],
  ["vertebral artery", ["vertebral artery"]],
  ["basilar artery", ["basilar"]],
  ["dural sinus", ["dural sinus", "dural venous"]],
  ["sulci", ["sulci", "sulcal"]],
  ["gyri", ["gyri", "gyral"]],
  ["sellar region / pituitary", ["sellar", "sella", "pituitary"]],
  ["optic pathways", ["optic", "orbit"]],
  ["mastoids", ["mastoid"]],
  ["maxillary sinuses", ["maxillary"]],
  ["paranasal sinuses", ["paranasal"]],
  ["middle ear", ["middle ear"]],
  ["spinal canal", ["canal"]],
  ["neural foramina", ["foramin"]],
] as const;

const NORMALITY_RE =
  /\b(?:normal|normals?|unremarkable|preserved|maintained|patent|patency|within normal limits|wnl|no signal abnormality|no abnormal signal|no lesion|clear|free of disease|intact|negative)\b/i;

/** Examination facts a report may state but may never invent. */
const FIELD_STRENGTH_RE = new RegExp(String.raw`\b(\d(?:\.\d)?)\s*(?:t|tesla)(?![a-z0-9])`, "gi");
const SEQUENCE_RE =
  /\b(?:t1\s*(?:w|weighted)?|t2\s*(?:w|weighted)?|stir|flair|dwi|adc|swi|gre|dti|t2\s*star|b1000|asl|mra|mrv)\b/gi;
const COMPARISON_RE =
  /\b(?:comparison|compared)\b[\s\S]{0,60}?\b(?:with|to)\b[\s\S]{0,40}?\b(?:ct|x[- ]?ray|radiograph|usg|ultrasound|pet|prior|previous|recent|mr)\b|\bprior (?:ct|mr[ai]?v?|usg|x[- ]?ray|study)\b|\bprevious (?:ct|mr[ai]?v?|study)\b/gi;

const CONTRAST_GIVEN_RE =
  /\b(?:with contrast|contrast administration|contrast media|gadolinium|gadopentetate|post[- ]?contrast|postcontrast|contrast[- ]enhanced|enhanced images|enhanced sequences|iv contrast)\b/i;
const CONTRAST_WITHHELD_RE =
  /\b(?:non[- ]?contrast|unenhanced|without contrast|no contrast|no gadolinium|without gadolinium|pre[- ]?contrast only)\b/i;

export type ClinicalRelationLosses = {
  repositionedMeasurements: string[];
  lostUncertainty: string[];
  polarityFlips: string[];
  inventedNormals: string[];
  inventedTechnique: string[];
  contrastClaims: string[];
  /** Two supplied reports stating opposite things about the same finding — a
   * warning, never an error, because a newer study superseding an older one is
   * often the reason they are being combined. */
  sourceContradictions: string[];
  errors: string[];
  warnings: string[];
};

function fieldStrengths(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(FIELD_STRENGTH_RE)) {
    const value = (m[1] ?? "").trim();
    if (value) out.add(`${value.toLowerCase()}t`);
  }
  return out;
}

function sequenceNames(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(SEQUENCE_RE)) {
    const name = (m[0] ?? "").toLowerCase().replace(/\s*(w|weighted)$/u, "").replace(/\s+/g, "");
    if (name) out.add(name);
  }
  return out;
}

/**
 * What the answer did to the RELATIONSHIPS between facts, not just the facts.
 *
 * @param inputClaims everything the radiologist supplied as clinical text (narrative
 * + observation rows + the added report of a COMBINE).
 * @param techniqueCorpus the above plus Technique and Protocol — what the examination
 * itself was, which is the only place an AI may read field strength from.
 * @param scope `rewrite` is a preserving kind, whose whole contract is to keep what
 * it was handed, so a measurement changing anatomical owner is a fault. `draft` is
 * FULL_REPORT/IMPRESSION, which is allowed to restructure prose — but it is no more
 * allowed to invent field strength, contrast, a normal finding or a certainty the
 * radiologist did not state.
 */
export function detectClinicalRelationLosses(
  snapshot: ComposerInputSnapshot,
  draft: ComposerDraftOutput,
  scope: "rewrite" | "draft" = "rewrite",
): ClinicalRelationLosses {
  const narrative = [
    snapshot.findings ?? "",
    snapshot.impression ?? "",
    additionalReportNarrative(snapshot),
  ].join("\n");
  const obsText = (snapshot.observations ?? [])
    .map((o) =>
      [o.level, o.laterality, o.severity, o.measurement, o.findingsText, o.impressionText]
        .filter(Boolean)
        .join(" "),
    )
    .join("\n");
  const inputClaims = `${narrative}\n${obsText}`;
  const outputClaims = [draft.findings, draft.impression, draft.recommendation].join("\n");
  const techniqueCorpus = [
    snapshot.technique ?? "",
    snapshot.protocol ?? "",
    inputClaims,
  ].join("\n");

  const errors: string[] = [];
  const warnings: string[] = [];
  const repositionedMeasurements: string[] = [];
  const lostUncertainty: string[] = [];
  const polarityFlips: string[] = [];
  const inventedNormals: string[] = [];
  const inventedTechnique: string[] = [];
  const contrastClaims: string[] = [];

  // 1) A measurement may not change anatomical owner. (Rewrite contract only.)
  const emptyLevelFacts = new Map<string, ConservationLevelToken[]>();
  const emptyPairs = new Map<string, ConservationLevelToken>();
  const inFacts = scope === "rewrite" ? measurementLevelFacts(inputClaims) : emptyLevelFacts;
  const outFacts = scope === "rewrite" ? measurementLevelFacts(outputClaims) : emptyLevelFacts;
  for (const [measurement, inLevels] of inFacts) {
    if (inLevels.length === 0) continue;
    const outLevels = outFacts.get(measurement);
    // No level next to the number in the answer is not a repositioning — that is
    // `level_dropped`'s job, and claiming both would double-count one fault.
    if (!outLevels || outLevels.length === 0) continue;
    if (inLevels.some((t) => levelTokenPresent(t, outLevels))) continue;
    repositionedMeasurements.push(
      `${measurement}: ${inLevels.map((t) => t.canonical).join("/")} → ${outLevels
        .map((t) => t.canonical)
        .join("/")}`,
    );
  }

  // 1b) Several measurements dictated in one sentence: each number keeps the
  // level it was stated against.
  const inPairs = scope === "rewrite" ? pairedMeasurementLevels(inputClaims) : emptyPairs;
  const outPairs = scope === "rewrite" ? pairedMeasurementLevels(outputClaims) : emptyPairs;
  for (const [measurement, inLevel] of inPairs) {
    const outLevel = outPairs.get(measurement);
    // One side resolved to nothing (a list, or vertebrae spelled out) is not a
    // swap — rule 1 and `level_dropped` own those shapes.
    if (!outLevel) continue;
    if (levelTokenPresent(inLevel, [outLevel]) || levelTokenPresent(outLevel, [inLevel])) continue;
    const label = `${measurement}: ${inLevel.canonical} → ${outLevel.canonical}`;
    if (!repositionedMeasurements.some((r) => r.startsWith(`${measurement}:`))) {
      repositionedMeasurements.push(label);
    }
  }
  // One owner for the refusal, after both arms have reported: deleting this block
  // turns both relation rules off, which is the only honest way for a mutation
  // test to show that a duplicated push would have hidden it.
  if (repositionedMeasurements.length > 0) {
    errors.push("measurement_repositioned");
    warnings.push(
      `Measurement(s) moved to a different anatomical level: ${repositionedMeasurements.join("; ")}.`,
    );
  }

  // 2) A hedged finding must stay hedged.
  for (const sentence of claimSentences(inputClaims)) {
    if (!HEDGE_RE.test(sentence)) continue;
    const lower = sentence.toLowerCase();
    for (const hint of UNCERTAINTY_TRACKED_TERMS) {
      if (!lower.includes(hint)) continue;
      const outputSentences = claimSentences(outputClaims).filter((s) =>
        mentionsGroundedTerm(s.toLowerCase(), hint),
      );
      if (outputSentences.length === 0) continue; // gone missing → conservation catches it
      if (outputSentences.some((s) => HEDGE_RE.test(s))) continue;
      lostUncertainty.push(hint);
    }
  }
  if (lostUncertainty.length > 0) {
    errors.push("certainty_escalation");
    warnings.push(
      `Suspected/likely findings stated as definite: ${[...new Set(lostUncertainty)].join(", ")}.`,
    );
  }

  // 3) A documented abnormality may not come back as a negative.
  //
  // The reverse direction — a denied finding reappearing as asserted — is owned
  // by `denied_finding_asserted` above, which reads the same terms with a stricter
  // per-sentence rule and reaches every kind, narrative fields and rows alike.
  // Checking it here too would report one inverted finding as two separate faults
  // and give the radiologist two sentences to read for one decision.
  for (const hint of ABNORMALITY_HINTS) {
    const inPolarity = termPolarity(inputClaims, hint);
    const outPolarity = termPolarity(outputClaims, hint);
    if (inPolarity === "positive" && outPolarity === "negative") polarityFlips.push(`${hint}→negated`);
  }
  if (polarityFlips.length > 0) {
    errors.push("clinical_polarity_flip");
    warnings.push(`Findings whose presence/absence was reversed: ${[...new Set(polarityFlips)].join(", ")}.`);
  }

  // 4) A normality claim about anatomy nobody mentioned is an invented finding.
  const inputLower = inputClaims.toLowerCase();
  for (const sentence of claimSentences(outputClaims)) {
    if (!NORMALITY_RE.test(sentence)) continue;
    const lower = sentence.toLowerCase();
    for (const [label, aliases] of CONSTRUCTED_STRUCTURES) {
      if (!aliases.some((a) => new RegExp(`\\b${a}`, "i").test(lower))) continue;
      if (aliases.some((a) => new RegExp(`\\b${a}`, "i").test(inputLower))) continue;
      inventedNormals.push(label);
    }
  }
  if (inventedNormals.length > 0) {
    errors.push("invented_normal_finding");
    warnings.push(
      `Normal findings added for anatomy the supplied report never mentioned: ${[...new Set(inventedNormals)].join(", ")}.`,
    );
  }

  // 4b) The other direction rule 4 cannot see: the draft asserts a NORMAL about
  // anatomy the supplied report DOES mention — but only as abnormal. The alias
  // check above licenses the sentence because "foraminal" matches "foramin",
  // yet a draft that keeps "left foraminal narrowing indenting the traversing
  // left L5 nerve root" and adds "Normal L4-L5 and L5-S1 neural foramina" has
  // contradicted itself about the same structures (measured in the wild: a
  // real-model draft carried exactly that pair with no warning at all).
  // Advisory, never an error: normals can be legitimately broader than the
  // abnormality ("other levels are normal"), so an error would discard drafts
  // that only need one reconciling sentence.
  const normalAgainstAbnormal: string[] = [];
  for (const sentence of claimSentences(outputClaims)) {
    if (!NORMALITY_RE.test(sentence)) continue;
    const lower = sentence.toLowerCase();
    for (const [label, aliases] of CONSTRUCTED_STRUCTURES) {
      if (!aliases.some((a) => new RegExp(`\\b${a}`, "i").test(lower))) continue;
      for (const inSentence of claimSentences(inputClaims)) {
        const inLower = inSentence.toLowerCase();
        if (!aliases.some((a) => new RegExp(`\\b${a}`, "i").test(inLower))) continue;
        // The supplied sentence itself grants the normal (mixed or normal
        // wording): ambiguous, so neither direction may judge it.
        if (NORMALITY_RE.test(inSentence)) break;
        if (!ABNORMALITY_HINTS.some((h) => inLower.includes(h))) continue;
        if (!normalAgainstAbnormal.includes(label)) normalAgainstAbnormal.push(label);
        break;
      }
    }
  }
  if (normalAgainstAbnormal.length > 0) {
    warnings.push(
      `The draft states a normal for ${[...new Set(normalAgainstAbnormal)].join(", ")}, `
      + "which the supplied report describes as abnormal. Reconcile the two before applying — "
      + "a normal the findings contradict is not a finding that went away.",
    );
  }

  // 5) The examination itself may not be embellished.
  for (const fs of fieldStrengths(outputClaims)) {
    if (!fieldStrengths(techniqueCorpus).has(fs)) inventedTechnique.push(fs.toUpperCase());
  }
  for (const seq of sequenceNames(outputClaims)) {
    if (!sequenceNames(techniqueCorpus).has(seq)) inventedTechnique.push(seq.toUpperCase());
  }
  const outputComparisons = (outputClaims.match(COMPARISON_RE) ?? []).length;
  const inputComparisons = (techniqueCorpus.match(COMPARISON_RE) ?? []).length;
  if (outputComparisons > inputComparisons) inventedTechnique.push("comparison study");
  if (inventedTechnique.length > 0) {
    errors.push("technique_invention");
    warnings.push(
      `Technique details stated that the supplied study does not support: ${[...new Set(inventedTechnique)].join(", ")}.`,
    );
  }

  // 6) Contrast is a different examination, not a style choice.
  const inputGiven = CONTRAST_GIVEN_RE.test(techniqueCorpus);
  const inputHeld = CONTRAST_WITHHELD_RE.test(techniqueCorpus);
  const outputGiven = CONTRAST_GIVEN_RE.test(outputClaims);
  const outputHeld = CONTRAST_WITHHELD_RE.test(outputClaims);
  if (!inputGiven && outputGiven) contrastClaims.push("contrast was given");
  if (inputGiven && !inputHeld && outputHeld && !outputGiven) contrastClaims.push("contrast was withheld");
  if (inputHeld && !inputGiven && outputGiven && !outputHeld) contrastClaims.push("contrast was given");
  if (contrastClaims.length > 0) {
    errors.push("contrast_status_changed");
    warnings.push(`Contrast status changed against the supplied study: ${[...new Set(contrastClaims)].join("; ")}.`);
  }

  // 7) Two supplied reports that disagree about the same finding are a clinical
  // fact in themselves.
  //
  // A combination merges two corpora, and every rule above reads them as ONE
  // input. So when the open study says "no disc extrusion" and the added report
  // says there is one, an answer that keeps only the positive side passes
  // `clinical_polarity_flip` (the merged corpus is positive) and passes
  // conservation (the term survived) — the disagreement simply vanishes, and a
  // printed report can carry one side of a contradiction nobody reconciled.
  //
  // This does not refuse it, and that is deliberate. A follow-up legitimately
  // supersedes an older study, which is often exactly why the two are being
  // combined; blocking it would be the over-rejection this validator's history is
  // full of. What the machine owes the radiologist is the sentence: which finding,
  // and what each side said. The decision is theirs, and it is now visible.
  const addedNarrative = additionalReportNarrative(snapshot);
  const sourceContradictions: string[] = [];
  if (addedNarrative.trim().length > 0) {
    const openStudy = `${snapshot.findings ?? ""}\n${snapshot.impression ?? ""}\n${obsText}`;
    for (const hint of ABNORMALITY_HINTS) {
      const a = termPolarity(openStudy, hint);
      const b = termPolarity(addedNarrative, hint);
      if (a === "absent" || b === "absent" || a === b) continue;
      sourceContradictions.push(`${hint}: ${a} in the study being reported, ${b} in the report added`);
    }
    if (sourceContradictions.length > 0) {
      warnings.push(
        `The two reports disagree, and the merge must not hide it: ${[...new Set(sourceContradictions)].join("; ")}.`,
      );
    }
  }

  return {
    repositionedMeasurements,
    lostUncertainty: [...new Set(lostUncertainty)],
    polarityFlips: [...new Set(polarityFlips)],
    inventedNormals: [...new Set(inventedNormals)],
    inventedTechnique: [...new Set(inventedTechnique)],
    contrastClaims: [...new Set(contrastClaims)],
    sourceContradictions: [...new Set(sourceContradictions)],
    errors,
    warnings,
  };
}

/**
 * ──────────────────── OBSERVATION PRESERVATION ────────────────────
 *
 * `detectConservationLosses` compares token sets across entire input vs output.
 * A report can lose a complete observation while its constituent words survive
 * elsewhere — "Bilateral facet arthropathy at L4-L5" deleted, but "facet" appears
 * in another sentence and "L4-L5" appears in three more. The token-level check
 * sees no loss. This rule checks each narrative-backed observation individually:
 * does the output contain at least one sentence that preserves this observation's
 * clinical facts (level + morphology + laterality)?
 *
 * An observation is "narrative-backed" when its key content words appear in the
 * input Findings/Impression — the radiologist dictated this fact and it was
 * structured into an observation. Ledger-only rows (whose words don't appear in
 * the narrative) are skipped: a preserving rewrite has no duty to prose the
 * radiologist never wrote.
 *
 * TRANSLATE is excluded even though it is a preserving kind: cross-language
 * rewording makes word-level matching meaningless. OBSERVATIONS is excluded
 * because its answer is structured rows, not prose.
 */

const OBSERVATION_STOP_WORDS = new Set([
  "with", "from", "that", "this", "were", "been", "have", "will", "each",
  "which", "their", "there", "about", "would", "could", "should", "also",
  "into", "more", "than", "other", "some", "very", "when", "what", "your",
  "just", "over", "such", "take", "these", "then", "them", "those",
  "through", "under", "where", "while", "being", "does", "done",
  "going", "here", "how", "much", "must", "need", "never", "only", "shall",
  "still", "thus", "upon", "used", "using", "write", "written",
  "noted", "seen", "observed", "demonstrated", "present",
  "evidence", "regional", "generalized", "generalised", "change", "changes",
  "within", "without", "suggest", "suggests", "consistent", "compatible",
  "secondary", "associated", "remarkable", "unremarkable", "significant",
  "significant", "moderate", "mild", "severe",
]);

function observationContentWords(text: string): string[] {
  return (text.toLowerCase().match(/[a-z]{5,}/g) ?? []).filter((w) => !OBSERVATION_STOP_WORDS.has(w));
}

function activeMorphologyInText(text: string): Array<{ name: string; words: readonly string[]; near?: string }> {
  const active: Array<{ name: string; words: readonly string[]; near?: string }> = [];
  for (const [name, words, near] of CONSERVED_MORPHOLOGY) {
    if (mentionsAnyClass(text, words, near)) {
      active.push({ name, words, near });
    }
  }
  return active;
}

function sentenceCoversObservation(
  sentence: string,
  obs: ComposeObservation,
  activeClasses: Array<{ name: string; words: readonly string[]; near?: string }>,
): boolean {
  const obsLevels = extractConservationLevels(
    [obs.level ?? "", obs.findingsText, obs.impressionText ?? ""].join(" "),
  );
  const hasLevelRequirement = obsLevels.length > 0 || (obs.level && obs.level.trim().length > 0);

  if (hasLevelRequirement) {
    const obsLevelSet = new Set<string>();
    for (const t of obsLevels) {
      obsLevelSet.add(t.canonical);
      for (const c of t.components) obsLevelSet.add(c);
    }
    if (obs.level && obs.level.trim()) {
      for (const t of extractConservationLevels(obs.level)) {
        obsLevelSet.add(t.canonical);
        for (const c of t.components) obsLevelSet.add(c);
      }
    }
    const sentLevels = new Set<string>();
    for (const t of extractConservationLevels(sentence)) {
      sentLevels.add(t.canonical);
      for (const c of t.components) sentLevels.add(c);
    }
    const hasLevel = [...obsLevelSet].some((lv) => sentLevels.has(lv));
    if (!hasLevel) return false;
  }

  if (activeClasses.length > 0) {
    const hasMorph = activeClasses.some((cls) => mentionsAnyClass(sentence, cls.words, cls.near));
    if (!hasMorph) return false;
  } else {
    const obsWords = new Set(observationContentWords(obs.findingsText));
    if (obsWords.size === 0) return true;
    const sentWords = new Set(observationContentWords(sentence));
    let overlap = 0;
    for (const w of obsWords) if (sentWords.has(w)) overlap++;
    const threshold = Math.min(2, obsWords.size);
    if (overlap < threshold) return false;
  }

  return true;
}

/**
 * ──────────────────── TEMPLATE ANATOMY COMPLETENESS ────────────────────
 *
 * The examination opens as its approved normal, so the input the composer is handed
 * carries every anatomy the clinic expects to read about. A draft is allowed to reword
 * that anatomy — that is the job — and `detectDroppedObservations` deliberately does not
 * run on `FULL_REPORT`, because a report being built from observations restructures its
 * prose and every sentence of the scaffold would look "dropped".
 *
 * Nothing else compared the anatomy the study SUPPLIED against the anatomy the draft
 * KEPT, so an eighteen-sentence report and a three-sentence one validated identically.
 * The browser leg measured what that costs: a draft carrying only the dictated
 * abnormalities reached the radiologist with `errors: []` and 11 of the 16 brain stems
 * absent — parenchyma, thalami, brainstem, cerebellum, haemorrhage, midline, sellar,
 * flow voids, orbits, sinuses, mastoids (`t2r-testf-evidence.log`, checks F6 and F16,
 * identical in 2 of 2 runs). A report that stops saying the brainstem is normal does not
 * say the brainstem is abnormal; it stops reporting it, and the reader cannot tell which
 * happened.
 *
 * Advisory, one line, naming what is missing — never an error. A draft is not withheld
 * for restructuring its prose, and an alarm on every normal report is the failure this
 * class of validator is already known for (see `unresolvedBaselineContradictions`'s G4-15
 * control). What is contradicted by the radiologist's own text is not missing: it was
 * retired on purpose, by `contradictedProvisionalNormals`, and is excluded here.
 */

/**
 * Words that name a state or a manner rather than a part, so they cannot be what a
 * sentence is about. Deliberately short, and deliberately not a clinical vocabulary: the
 * anchor of "The orbits are unremarkable." is `orbits`, and if a draft has no `orbits`
 * anywhere it did not report the orbits.
 */
const ANATOMY_STATE_WORDS = new Set([
  "normal", "normals", "unremarkable", "preserved", "maintained", "patent", "intact",
  "grossly", "visualised", "visualized", "appear", "appears", "apparent", "seen", "shown",
  "identified", "demonstrated", "noted", "observed", "present", "evidence", "without",
  "within", "there", "their", "this", "that", "both", "each", "some", "such", "other",
  "more", "most", "also", "only", "near", "along", "across", "between", "which", "while",
  "significant", "significance", "remarkable", "clear", "well", "fully", "mildly",
  "region", "regions", "area", "areas", "structure", "structures",
]);

/** The anatomy word a template sentence is about: its first named part. */
function anatomyAnchor(sentence: string): string {
  for (const word of sentence.toLowerCase().match(/[a-z]{4,}/g) ?? []) {
    if (ANATOMY_STATE_WORDS.has(word)) continue;
    return word;
  }
  return "";
}

/**
 * Does the draft speak about that anatomy, under any ending?
 *
 * The template writes "Ventricular system … is normal" and a faithful report says "The
 * ventricles, sulci and basal cisterns are prominent"; the scaffold says "Cerebellar
 * hemispheres" and the draft may say "cerebellum". Matching the anchor exactly would call
 * both of those a deleted anatomy, which is the alarm this rule must not produce.
 *
 * SIX letters, and the case that set it is cerebellar/cerebral: at five the anchor
 * `cereb-` is satisfied by "generalized cerebral volume loss", so a report that said
 * nothing whatever about the posterior fossa was told its cerebellum was fine. Six
 * separates them (`cerebe` vs `cerebr`) and still joins every inflection this corpus uses
 * — ventric-ular/ventricles, thalam-ic/thalamus, mastoid, orbit. Below six the match stays
 * exact, so `flow` cannot be answered by some other word beginning `flo`.
 */
function mentionsAnatomy(anchor: string, output: string): boolean {
  if (output.includes(anchor)) return true;
  if (anchor.length < 6) return false;
  return new RegExp(`\\b${anchor.slice(0, 6)}[a-z]*\\b`).test(output);
}

/** Which supplied template anatomies the drafted Findings never mentions. */
export function omittedTemplateAnatomy(
  snapshot: ComposerInputSnapshot,
  draft: ComposerDraftOutput,
): string[] {
  const output = `${draft.findings ?? ""}\n${draft.impression ?? ""}`.toLowerCase();
  if (!output.trim()) return [];
  // Contradicted is not omitted. The retirement module already decided, on the
  // radiologist's own words, which normals this report replaced; naming one of them here
  // would tell him about a sentence he removed on purpose.
  const contradicted = new Set(
    contradictedProvisionalNormals(snapshot).map((hit) => hit.concept).filter(Boolean),
  );
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const o of snapshot.observations ?? []) {
    if (!isProvisionalNormalTemplate(o)) continue;
    const sentence = (o.findingsText ?? "").trim();
    if (!sentence) continue;
    const label = (o.concept || "").replace(/_/g, " ").trim();
    if (!label || contradicted.has(o.concept ?? "") || seen.has(label)) continue;
    const anchor = anatomyAnchor(sentence);
    if (!anchor || mentionsAnatomy(anchor, output)) continue;
    seen.add(label);
    missing.push(label);
  }
  return missing;
}

export function detectDroppedObservations(
  snapshot: ComposerInputSnapshot,
  draft: ComposerDraftOutput,
): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];

  const kind = snapshot.jobKindHint ?? null;
  if (!kind || !isPreservingComposeKind(kind) || kind === "TRANSLATE") {
    return { errors, warnings };
  }

  const inputNarrative = [
    snapshot.findings ?? "",
    snapshot.impression ?? "",
    additionalReportNarrative(snapshot),
  ].join("\n");
  // Observations' findingsText came from the input findings, so they must
  // survive in the output findings. The impression is a summary section —
  // an observation mentioned there but dropped from findings is still lost.
  const outputText = draft.findings;

  if (!outputText.trim()) return { errors, warnings };

  const outputSentences = claimSentences(outputText);
  const inputLower = inputNarrative.toLowerCase();
  const observations = snapshot.observations ?? [];

  for (const obs of observations) {
    if (!obs.findingsText || !obs.findingsText.trim()) continue;

    const obsWords = observationContentWords(obs.findingsText);
    if (obsWords.length === 0) continue;
    const narrativeHits = obsWords.filter((w) => inputLower.includes(w));
    const threshold = Math.min(2, obsWords.length);
    if (narrativeHits.length < threshold) continue;

    const activeClasses = activeMorphologyInText(obs.findingsText);
    const covered = outputSentences.some((sentence) =>
      sentenceCoversObservation(sentence, obs, activeClasses),
    );

    if (!covered) {
      if (!errors.includes("observation_dropped")) errors.push("observation_dropped");
      const label = obs.concept || obs.findingsText.slice(0, 80);
      warnings.push(`Observation dropped from output: "${label}".`);
    }
  }

  return { errors, warnings };
}

/**
 * The CONFIRMED rows this draft does not speak about, named.
 *
 * `detectDroppedObservations` above refuses to run on `FULL_REPORT`, and the reason is
 * sound for the scaffold: a report being written from observations restructures its
 * prose, so demanding every sentence reappear would fail every honest draft — which is
 * why the template half of that gap is `omittedTemplateAnatomy`, an advisory. The
 * other half had no owner at all. A row the radiologist SELECTED is not the format's
 * starting document: it is a claim he made about this patient, and when a draft stops
 * mentioning it the report is quieter about that abnormality, which a reader cannot
 * tell from one that resolved.
 *
 * Advisory, one line, naming what is absent — deliberately not an error. An error
 * discards the draft, and discarding it would delete every other finding in it to
 * punish a restructure this rule can only guess about. What the coverage test is, is
 * the shipped one: `sentenceCoversObservation` asks whether one sentence of the draft
 * states this row's level (when it has one) and its morphology or two of its content
 * words, so a faithful merge of three rows into one sentence covers all three, and a
 * row nobody folded in is the only thing that comes back unrepresented.
 *
 * A row that only arrived as scaffolding never appears here: `isProvisionalNormalTemplate`
 * is the same provenance split the prompt uses, so an auto-inserted normal cannot raise
 * an alarm on the reports that legitimately drop it.
 */
export function unrepresentedSelectedObservations(
  snapshot: ComposerInputSnapshot,
  draft: ComposerDraftOutput,
): string[] {
  const output = `${draft.findings ?? ""}\n${draft.impression ?? ""}`.trim();
  if (!output) return [];
  const sentences = claimSentences(output);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const obs of snapshot.observations ?? []) {
    if (isProvisionalNormalTemplate(obs)) continue;
    const text = (obs.findingsText ?? "").trim();
    if (!text) continue;
    const activeClasses = activeMorphologyInText(text);
    if (sentences.some((sentence) => sentenceCoversObservation(sentence, obs, activeClasses))) continue;
    // The shipped test pairs the row's content with one of its level tokens, and for the
    // hard `observation_dropped` rule that is right: there the prose was supposed to
    // survive, so a sentence about L3-L4 must not be credited with L5-S1's finding.
    // Composing a whole report rewrites the sentences, though, and a spanning row loses
    // its label on the way — measured, not guessed: with the level column set the way the
    // ERP's own level block sets it (`level: "L1-S1"` for a lumbar-lordosis row), the
    // draft's faithful "Loss of lumbar lordosis." fails that pairing and the advisory
    // calls a stated finding lost. So the content gets one more reading here, and only
    // one: a sentence that claims NO level at all cannot be about the wrong level, so it
    // may credit the row on content alone. A sentence naming a different level still
    // cannot, which is the whole reason the pairing exists.
    const levelBlind: ComposeObservation = { ...obs, level: null };
    if (
      sentences.some(
        (sentence) =>
          extractConservationLevels(sentence).length === 0 &&
          sentenceCoversObservation(sentence, levelBlind, activeClasses),
      )
    ) {
      continue;
    }
    const what = (obs.concept ?? "").replace(/_/g, " ").trim() || text.slice(0, 80);
    const level = (obs.level ?? "").trim();
    const label = level ? `${what} (${level})` : what;
    if (seen.has(label)) continue;
    seen.add(label);
    out.push(label);
  }
  return out;
}

/**
 * Shorthand a radiologist dictates for a structure whose canonical name the
 * structured proposal should use. Grounding compares facts, not characters:
 * without this, a faithful row for "LF hypertrophy" is deleted because the
 * dictation never spelled out "ligamentum flavum".
 *
 * Deliberately tiny, and limited to abbreviations CARE itself already treats as
 * the same fact (`MriLumbarLevelBlock.tsx:467` labels the tile "LF hypertrophy"
 * and writes the phrase "Ligamentum flavum hypertrophy is noted."). A wrong
 * expansion would licence an invented finding, which is the exact failure the
 * grounding below exists to prevent.
 */
const DICTATION_ABBREVIATIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bLF\b/gi, "ligamentum flavum"],
  [/\bPLL\b/gi, "posterior longitudinal ligament"],
];

function expandDictationAbbreviations(text: string): string {
  let out = text;
  for (const [pattern, expansion] of DICTATION_ABBREVIATIONS) {
    out = out.replace(pattern, expansion);
  }
  return out;
}

/**
 * Operation 1 grounding: a proposed observation row may only contain what the
 * dictation actually said.
 *
 * Rows are DROPPED, not failed, because one invented row should not throw away
 * the four faithful ones the radiologist wants — and because a dropped row is
 * reported by name, so the omission is visible rather than silent. What may not
 * happen is a proposal that quietly becomes the canonical ledger: a level the
 * dictation never mentioned, or a canal diameter that appeared from the model's
 * expectation of what an L4-5 bulge usually measures, is exactly the class of
 * fabrication every other rule in this file exists to stop.
 */
export function pruneUngroundedObservationRows(
  snapshot: ComposerInputSnapshot,
  draft: ComposerDraftOutput,
): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const rows = draft.observations ?? [];
  const dictation = snapshot.findings ?? "";
  const dictationLevels = new Set(extractConservationLevels(dictation).map((t) => t.canonical));
  const dictationMeasurements = extractConservationMeasurements(dictation);
  const dictationNumbers = new Set(
    (dictation.match(/\d+(?:\.\d+)?/g) ?? []).map((n) => n),
  );
  const dictationLower = expandDictationAbbreviations(dictation).toLowerCase();

  const kept: NonNullable<ComposerDraftOutput["observations"]> = [];
  for (const row of rows) {
    const rowText = [row.concept, row.findingsText, row.impressionText ?? ""].join(" ");
    const problems: string[] = [];

    for (const level of extractConservationLevels([row.level ?? "", rowText].join(" "))) {
      if (!dictationLevels.has(level.canonical)) problems.push(`level ${level.canonical}`);
    }
    for (const lat of ["right", "left", "bilateral", "unilateral"]) {
      const inRow =
        (row.laterality ?? "").toLowerCase().includes(lat) ||
        extractLateralityTokens(rowText).has(lat);
      const inDictation =
        dictationLower.includes(lat) || extractLateralityTokens(dictation).has(lat);
      if (inRow && !inDictation) problems.push(`laterality ${lat}`);
    }
    const measurement = (row.measurement ?? "").trim();
    if (measurement) {
      const nums = measurement.match(/\d+(?:\.\d+)?/g) ?? [];
      for (const n of nums) {
        if (!dictationNumbers.has(n)) problems.push(`measurement ${measurement}`);
      }
      for (const token of extractConservationMeasurements(measurement)) {
        if (!dictationMeasurements.has(token)) problems.push(`measurement ${token}`);
      }
    }
    const narrativeLower = `${row.findingsText ?? ""} ${row.impressionText ?? ""}`.toLowerCase();
    const conceptLower = (row.concept ?? "").toLowerCase();
    const labelOnly: string[] = [];
    for (const hint of ABNORMALITY_HINTS) {
      if (!rowText.toLowerCase().includes(hint)) continue;
      if (mentionsGroundedTerm(dictationLower, hint)) continue;
      // Grounded on the finding, not on the radiologist's vocabulary. A dictation
      // of "L4-5 diffuse bulge" normalised to the canonical concept "diffuse disc
      // bulge" is the whole point of Operation 1, so the phrase match alone would
      // delete faithful rows. The head noun ("bulge") is the fact being asserted;
      // if the dictation never names it, the row claims an abnormality that was
      // never dictated and it goes. The cost of the looser rule is a row that
      // restates a negation as a finding, which is what the separate
      // severity/level/laterality checks and the radiologist's own review screen
      // are for — an observation row is a proposal, never a report.
      const head = hint.trim().split(/\s+/).slice(-1)[0];
      if (head && dictationLower.includes(head)) continue;
      // …and when the unsupported word is only in the LABEL, deleting the row
      // deletes the dictated text with it. Measured live on the clinic AI PC
      // (11 Oct 2026): `qwen3:14b` proposed the concept "canal stenosis" over the
      // dictated row text "Canal 8.2 mm", the row was dropped as ungrounded, and
      // the 8.2 mm left the report — the conservation rule then correctly failed
      // the job for a loss the pruner itself caused. A concept is vocabulary the
      // model is supposed to supply; the narrative is what the radiologist said.
      if (!narrativeLower.includes(hint) && conceptLower.includes(hint)) {
        labelOnly.push(hint);
        continue;
      }
      problems.push(`finding "${hint}"`);
    }

    if (problems.length > 0) {
      warnings.push(
        `Observation dropped as ungrounded (${[...new Set(problems)].join(", ")}): `
          + `"${(row.findingsText || row.concept).slice(0, 120)}"`,
      );
      continue;
    }
    if (labelOnly.length > 0) {
      warnings.push(
        `Observation kept, but its concept "${row.concept}" is wording the dictation never `
        + `used (${[...new Set(labelOnly)].join(", ")}) while its text is dictated content: `
        + `"${(row.findingsText || "").slice(0, 120)}" — review the label before accepting.`,
      );
    }
    kept.push(row);
  }

  if (kept.length !== rows.length) {
    draft.observations = kept;
  }
  if (rows.length === 0) {
    errors.push("no_observations_returned");
    warnings.push("The model returned no observation rows for this dictation.");
  } else if (kept.length === 0) {
    errors.push("no_grounded_observations");
    warnings.push("Every proposed observation was ungrounded in the dictation, so none were kept.");
  }
  return { errors, warnings };
}

/**
 * Findings the radiologist denied AND never asserted anywhere in the input, plus
 * the sentence splitter that decides it. A denial is a cue BEFORE the term in the
 * same sentence ("No intracranial haemorrhage").
 *
 * A term the input both denies and affirms — "No significant disc bulge" next to
 * an observation "L4-5 diffuse disc bulge" — is not a denial, it is a
 * level-specific mixed finding, and treating it as a denial would refuse honest
 * reports. Only a term that NEVER appears in an affirmative input sentence counts.
 */
const DENIAL_CUE_RE = /\b(no|not|without|absence|negative|unremarkable|free)\b/i;

/**
 * The one sentence splitter in this file.
 *
 * `splitClauses` additionally breaks a dictated semicolon list into its clauses.
 * It is opt-in because the two callers ask different questions: "was this finding
 * denied?" is answered per sentence, while "which level does this number belong
 * to?" is only answerable per clause, since one dictated line often carries two
 * levels.
 */
function splitReportSentences(text: string, splitClauses = false): string[] {
  const boundary = splitClauses ? /(?<=[.;!?])\s+|\n+/ : /(?<=[.!?])\s+|\n+/;
  return (text ?? "")
    .split(boundary)
    .map((s) => s.trim())
    .filter(Boolean);
}

function findDeniedFindings(corpus: string): Set<string> {
  const denied = new Set<string>();
  const affirmed = new Set<string>();
  for (const sentence of splitReportSentences(corpus.toLowerCase())) {
    for (const hint of ABNORMALITY_HINTS) {
      if (!sentence.includes(hint)) continue;
      // EVERY occurrence, not the first one. "No acute infarct, but a chronic infarct
      // is present." both denies and asserts the same word in the same sentence;
      // reading only the first made the whole sentence a denial, which is a claim the
      // radiologist did not make.
      let deniedHere = false;
      let affirmedHere = false;
      for (let at = sentence.indexOf(hint); at >= 0; at = sentence.indexOf(hint, at + 1)) {
        if (at > 0 && DENIAL_CUE_RE.test(sentence.slice(0, at))) deniedHere = true;
        else affirmedHere = true;
      }
      if (deniedHere) denied.add(hint);
      if (affirmedHere) affirmed.add(hint);
    }
  }
  // Spelling-blind on purpose here, and only on the AFFIRMING side: an input that
  // writes the same finding one way in its denial and the other way in its
  // assertion ("No intracranial haemorrhage." beside "A small haemorrhage…") is the
  // mixed statement the paragraph above refuses to treat as a denial, whichever
  // orthography it happens to use.
  for (const term of [...denied]) {
    if (spellingVariants(term).some((v) => affirmed.has(v))) denied.delete(term);
  }
  return denied;
}

/**
 * The sentences that assert a finding the input denied — `term: sentence`, one per
 * distinct pair, so the refusal names the finding AND the wording that carries it.
 *
 * This is the one owner of "denied in, asserted out". The narrative fields and the
 * structured OBSERVATIONS rows both come through here, because a row is the same
 * medicine in a different container: `No intracranial haemorrhage.` dictating a
 * proposed row `Haemorrhage, right basal ganglia.` is the inversion the rule
 * exists for, and a check that only reads Findings/Impression would let it stand.
 *
 * The output is matched across the spellings {@link spellingVariants} admits.
 * Measured 2026-11-01: with a Findings that reads "No intracranial haemorrhage."
 * and an Impression that reads "Intracranial hemorrhage is present.", the answer
 * was grounded (GROUNDEDNESS_SPELLINGS admits both spellings), the denial rule saw
 * a different string, and the job went READY as a positive finding in a report the
 * radiologist had explicitly made negative. Changing the spelling is not a new
 * diagnosis.
 */
function deniedFindingAssertions(corpus: string, texts: string[]): string[] {
  const deniedTerms = findDeniedFindings(corpus);
  if (deniedTerms.size === 0) return [];
  const variants = new Map<string, string[]>(
    [...deniedTerms].map((term) => [term, spellingVariants(term)]),
  );
  const asserted: string[] = [];
  for (const text of texts) {
    for (const sentence of splitReportSentences(text)) {
      const lower = sentence.toLowerCase();
      for (const [term, alts] of variants) {
        if (!alts.some((a) => lower.includes(a)) || DENIAL_CUE_RE.test(lower)) continue;
        const label = `${term}: ${sentence.trim()}`;
        if (!asserted.includes(label)) asserted.push(label);
      }
    }
  }
  return asserted;
}

/**
 * Flag abnormality terms that appear in AI output but nowhere in radiologist-supplied input.
 *
 * PR #657: also detects laterality swaps, level changes, and severity escalations.
 * Draft-composer hardening: measurement drop advisories, screening wording,
 * filler recommendation clearing, impression grounding.
 *
 * `opts.kind` enables the conservation contract for the preserving task kinds.
 * Omitting it keeps the previous behaviour exactly, so every existing caller —
 * including the overnight draft path — is unchanged.
 */
export function validateComposerOutput(
  snapshot: ComposerInputSnapshot,
  draft: ComposerDraftOutput,
  opts?: {
    kind?: string | null;
    /**
     * The draft's canonical canal AP record, resolved server-side. Omitted (or an
     * empty record) means no canal checking happens, exactly as before — which is
     * why every existing caller is unchanged by it.
     */
    canalAp?: CanalApComposerRecord | null;
  },
): ComposeValidationResult {
  const warnings: string[] = [...(draft.warnings ?? [])];
  const errors: string[] = [];
  const unsupportedMentions: string[] = [];
  const lateralitySwaps: string[] = [];
  const levelChanges: string[] = [];
  const severityEscalations: string[] = [];
  const corpus = groundedCorpus(snapshot);
  const output = [draft.findings, draft.impression, draft.recommendation].join("\n").toLowerCase();

  // `authored` is the input with the auto-inserted normal template's own sentences
  // taken out; `licensed` is what §58-style synthesis those remaining sentences
  // support. Both are computed once, because three rules read them: which abnormality
  // words are grounded, which findings the input denied, and which diagnosis the
  // Impression may reach. See `authoredCorpus` for why the scaffold is not clinical
  // ground truth, and `supportedSynthesis.ts` for what a licence may never do.
  const authored = authoredCorpus(snapshot);
  const denialCorpus = authoredClaimsCorpus(snapshot);
  const isAffirmedInInput = (phrase: string) => termPolarity(authored, phrase) === "positive";
  const licensed = licensedTerms(snapshot, isAffirmedInInput);
  const scaffoldSentences = scaffoldSentenceSet(snapshot);
  const scaffoldText = [...scaffoldSentences].join("\n");
  const licensedNotices = usedSynthesisNotices(snapshot, isAffirmedInInput, output);

  // An OBSERVATIONS job answers in structured rows, not in report prose, so an
  // empty Findings and Impression is the CORRECT answer for that task and must
  // not be read as a model that said nothing.
  const isObservationTask = opts?.kind === "OBSERVATIONS";
  let conservation: ConservationLosses | undefined;
  let relations: ClinicalRelationLosses | undefined;

  if (!isObservationTask && !draft.findings.trim() && !draft.impression.trim()) {
    errors.push("empty_output");
  }

  if (isObservationTask) {
    const pruned = pruneUngroundedObservationRows(snapshot, draft);
    for (const e of pruned.errors) {
      if (!errors.includes(e)) errors.push(e);
    }
    for (const w of pruned.warnings) warnings.push(w);

    // The rows ARE the answer, so the same conservation contract is measured
    // against them. A dictation that states four facts and comes back as one row
    // is an omission, and this task's whole purpose is that nothing dictated gets
    // quietly left out. Impression and Recommendation are compared as empty on
    // both sides because this task does not answer in them.
    if (pruned.errors.length === 0) {
      const rowText = (draft.observations ?? [])
        .map((o) =>
          [o.level, o.laterality, o.severity, o.measurement, o.findingsText, o.impressionText]
            .filter(Boolean)
            .join(" "),
        )
        .join("\n");
      const rowDraft: ComposerDraftOutput = {
        ...draft,
        findings: rowText,
        impression: "",
        recommendation: "",
      };
      conservation = detectConservationLosses(
        { ...snapshot, impression: "", recommendation: "" },
        rowDraft,
      );
      for (const e of conservation.errors) {
        if (!errors.includes(e)) errors.push(e);
      }
      for (const w of conservation.warnings) warnings.push(w);

      // The same relations hold for a structured answer: a row that puts the
      // 8.2 mm canal measurement on the wrong level, or adds "conus normal" to
      // a dictation that never looked at the conus, is not a usable proposal.
      relations = detectClinicalRelationLosses(snapshot, rowDraft);
      for (const e of relations.errors) {
        if (!errors.includes(e)) errors.push(e);
      }
      for (const w of relations.warnings) warnings.push(w);

      // "A finding the input denied must not come back asserted" already has one
      // owner in this file, and that owner reads the three narrative fields —
      // which an OBSERVATIONS answer leaves empty by design. So the rows are put
      // through the same rule rather than through a second implementation of it.
      const deniedInRows = deniedFindingAssertions(denialCorpus, [rowText]);
      if (deniedInRows.length > 0) {
        if (!errors.includes("denied_finding_asserted")) errors.push("denied_finding_asserted");
        warnings.push(
          `A proposed observation asserts a finding the dictation denied: ${deniedInRows.join(" | ")}`,
        );
      }
    }
  }

  // A term the draft uses that the radiologist's own text never states is only a
  // fault when the draft is ASSERTING it. Three allowances, all narrow:
  //  - a normal the draft COPIED from the template. Those sentences come out of the
  //    draft first, because the scaffold still speaking is not the model inventing:
  //    measured 2026-11-02, case E reported `Ligamentum flavum is not hypertrophied.`
  //    as an invented abnormality, since the denial sits AFTER the term where neither
  //    `termPolarity`'s 40-character window nor a head cue can reach it. Deleting one
  //    scaffold sentence and rewriting one are the model's job and stay under this
  //    rule; repeating one verbatim is what the zero-click normal asked for.
  //  - a synthesis the knowledge pack licenses from affirmed evidence (§58), and
  //  - a reworded template normal — the negation allowance below needs the scaffold to
  //    contain the term, so an invented reassurance the template never made, like
  //    "No fracture." in an MRI brain that never discussed bone, is still refused.
  const draftBeyondScaffold = withoutScaffoldSentences(output, scaffoldSentences);
  for (const hint of ABNORMALITY_HINTS) {
    if (!draftBeyondScaffold.includes(hint)) continue;
    if (mentionsGroundedTerm(authored, hint)) continue;
    if (licensed.has(hint)) continue;
    if (preservedScaffoldNegation(draftBeyondScaffold, scaffoldText, hint)) continue;
    unsupportedMentions.push(hint);
  }

  if (unsupportedMentions.length > 0) {
    errors.push("unsupported_abnormality");
    warnings.push(
      `AI mentioned terms not grounded in supplied observations: ${unsupportedMentions.join(", ")}`,
    );
  }

  // An unreviewed normal template is not a clinical denial. "No acute infarct is
  // seen." was written by a template when the examination opened, and the radiologist
  // who dictates restricted diffusion is contradicting it, not inverting it — which is
  // the one thing this rule exists to catch. His own denials stay armed, because
  // `authoredCorpus` removes only sentences the ledger marks as scaffolding.
  const deniedAssertions = deniedFindingAssertions(denialCorpus, [
    draft.findings,
    draft.impression,
    draft.recommendation,
  ]);
  if (deniedAssertions.length > 0) {
    errors.push("denied_finding_asserted");
    warnings.push(`AI asserted a finding the input denied: ${deniedAssertions.join(" | ")}`);
  }

  // A licensed inference is exercised in the open. The radiologist reads which word
  // CARE reached, from which of his own observations, and under which knowledge
  // section — rather than a draft that quietly gained a diagnosis he has to reverse
  // engineer. Advisory by design: this is provenance, not a defect.
  for (const notice of licensedNotices) {
    if (!warnings.includes(notice)) warnings.push(notice);
  }

  // A canal diameter nobody measured. `detectCanonicalCanalDivergences` compares a
  // draft against the canonical AP record and returns immediately when that record is
  // empty — which is the state of every study where nobody opened the measurement
  // tool. Measured 2026-11-02: a draft that invented "canal AP diameter 8.2 mm" on an
  // LS spine with no record came back READY with nothing said about it, while the
  // signed table prints no such number at that disc. So the prose is checked against
  // the prose: a diameter the radiologist supplied anywhere — report, observation or
  // history — is allowed, and one he never wrote is not. Where a canonical record DOES
  // exist, that function owns the finding and this stays silent, so one fault is never
  // reported twice.
  if (!opts?.canalAp || opts.canalAp.isEmpty) {
    const suppliedMeasurements = new Set([
      ...extractMeasurementTokens(corpus),
      ...extractMeasurementTokens(
        (snapshot.observations ?? []).map((o) => o.measurement ?? "").join(" "),
      ),
    ]);
    const inventedDiameters: string[] = [];
    for (const sentence of claimSentences(output)) {
      if (!CANAL_CLAIM_MENTION_RE.test(sentence)) continue;
      for (const m of sentence.matchAll(CANAL_MM_RE)) {
        const token = (m[0] ?? "").toLowerCase().replace(/\s+/g, "");
        if (!token || suppliedMeasurements.has(token)) continue;
        inventedDiameters.push(`${m[0]} in "${sentence.trim()}"`);
      }
    }
    if (inventedDiameters.length > 0) {
      if (!errors.includes("canal_measurement_invented")) errors.push("canal_measurement_invented");
      warnings.push(
        `Canal AP diameter stated for a level nobody measured: ${inventedDiameters.join("; ")}.`,
      );
    }
  }

  // A normal the radiologist's own selected abnormality declares superseded is
  // removed from the drafted prose by `retireDeclaredBaselines`, which matches a
  // declaration on its whole sentence and refuses to guess. Where it refuses, or
  // where the task was never allowed to delete, the contradiction is still on the
  // page — so it is named here rather than left for him to notice between two
  // sentences that cannot both be true. Advisory by design: the report is not
  // withheld for something only he can decide.
  for (const w of unresolvedBaselineContradictions(draft, snapshot, opts?.kind)) {
    if (!warnings.includes(w)) warnings.push(w);
  }

  // The same-page pair the retirement path cannot resolve: one sentence of one section denies a
  // finding another sentence of the same section reports. `retireDeclaredBaselines` only removes a
  // normal that an *observation* declares superseded, so a draft that contradicts itself in prose
  // — the measured failure is "No restricted diffusion is observed on DWI/ADC." beside "Restricted
  // diffusion is noted in the right basal ganglia" — reaches the radiologist unreconciled and is
  // silently acceptable. Advisory, never an error: an error discards the draft, which would delete
  // the observations he authored to fix a sentence the rule is only guessing about. The reading is
  // the shared contract's, so the composer panel and the sign-gate badge cannot disagree about what
  // a contradiction is.
  for (const contradiction of withinSectionContradictions(draft.findings ?? "", draft.impression ?? "")) {
    if (!warnings.includes(contradiction.message)) warnings.push(contradiction.message);
  }

  // The other half of the same rule, read the other way. A normal the report replaces is
  // retired above; a normal nobody replaced and the draft never mentions is a structure
  // that stopped being reported, and the reader cannot tell that from a normal result.
  // One advisory line naming what is absent — `FULL_REPORT` only, because that is the one
  // task that composes prose from the observations it was handed.
  if (opts?.kind === "FULL_REPORT") {
    const omitted = omittedTemplateAnatomy(snapshot, draft);
    if (omitted.length > 0) {
      warnings.push(
        `Normal anatomy this examination supplied is not in the draft: ${omitted.join(", ")}. `
        + "Read the examination against it — a structure the report does not mention was not shown to be normal.",
      );
    }
    // The same rule read from the other side of the provenance split. Above: the
    // format's normals the draft stopped reporting. Here: the abnormalities he
    // selected, which the draft does not state at all.
    const unrepresented = unrepresentedSelectedObservations(snapshot, draft);
    if (unrepresented.length > 0) {
      warnings.push(
        `Selected findings that are not in this draft: ${unrepresented.join(", ")}. `
        + "Check nothing was left out — a finding the report stops mentioning is not a finding that went away.",
      );
    }
  }

  // Advisory heuristics (multi-finding false positives possible) — keep warnings.
  //
  // The swap test compares SIDES, and a side named in the reason for the
  // examination is not a claim about the study. A left MCA infarct presenting with
  // right-sided weakness is the correct contralateral picture, and on 2026-11-01 a
  // faithful report of exactly that was warned as `right→left` because the history
  // was in the corpus it compared against. The grounding rules above still read the
  // history — a word the model saw is a word it may use — but only the report's own
  // text can put a side on the record. `ungroundedSidesInAdvice` already documents
  // this false fire and was fixed for the advice path only; this is the same fault
  // on the findings/impression call.
  lateralitySwaps.push(...detectLateralitySwaps(reportSideCorpus(snapshot), output));
  if (lateralitySwaps.length > 0) {
    warnings.push(`AI may have swapped laterality (advisory): ${lateralitySwaps.join(", ")}`);
  }

  levelChanges.push(...detectLevelChanges(corpus, output));
  if (levelChanges.length > 0) {
    warnings.push(`AI may have introduced levels not in input (advisory): ${levelChanges.join(", ")}`);
  }

  severityEscalations.push(...detectSeverityEscalations(corpus, output));
  if (severityEscalations.length > 0) {
    warnings.push(`AI may have escalated severity (advisory): ${severityEscalations.join(", ")}`);
  }

  const missingMeasurements = detectMissingMeasurements(corpus, output);
  if (missingMeasurements.length > 0) {
    warnings.push(`AI may have dropped measurements (advisory): ${missingMeasurements.join(", ")}`);
  }

  // Verbatim repetition is not a second finding — it is one sentence printed twice,
  // which CARE's style rules forbid. Advisory on purpose: the radiologist decides,
  // and nothing here silently removes clinical text.
  const seenSentence = new Map<string, string>();
  const repeated: string[] = [];
  for (const field of [draft.findings, draft.impression]) {
    for (const raw of (field ?? "").split(/(?<=[.!?])\s+|\n+/)) {
      const sentence = raw.trim();
      const key = sentence.toLowerCase().replace(/[^a-z0-9]+/g, "");
      if (key.length < 24) continue; // "Normal." is not evidence of duplication
      if (seenSentence.has(key)) {
        if (!repeated.includes(seenSentence.get(key)!)) repeated.push(seenSentence.get(key)!);
      } else {
        seenSentence.set(key, sentence);
      }
    }
  }
  if (repeated.length > 0) {
    warnings.push(`AI repeated a sentence verbatim: ${repeated.join(" | ")}`);
  }

  // The same fault in its two incomplete forms, which the verbatim test cannot see. A draft that
  // copies the Findings into the Impression — whole, line by line, or cut off mid-sentence — has
  // written nothing: the section that should answer the clinical question is the paragraph that
  // described it. Advisory, as above, because the copied sentences are the radiologist's own
  // clinical content and the panel may flag them and nothing more.
  //
  // Measured before shipping, on 66 units of correct prose (20 golden-corpus reports, 46 house
  // normal templates): no fire. A word-overlap version of this test was measured first and rejected
  // — a distilled one-line Impression is made entirely of the Findings' words by definition, so it
  // marked up `ct-brain-plain.abnormal` ("Right acute subdural haematoma (12 mm) with 7 mm midline
  // shift and subfalcine herniation."), the corpus's best conclusion. Whether an Impression
  // *synthesises* is not readable from vocabulary; what is readable is that it copied.
  const copyKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const findingsKeys = (draft.findings ?? "")
    .split(/(?<=[.!?])\s+|\n+/)
    .map(copyKey)
    .filter((k) => k.length >= 24);
  const impressionSentences = (draft.impression ?? "")
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => copyKey(s).length >= 24);
  const truncated = impressionSentences.filter((s) => {
    // A closed sentence that happens to be contained is a restatement, already covered by the
    // verbatim test above. An *unclosed* one is the draft running out of the Findings mid-line.
    if (/[.!?]$/.test(s)) return false;
    const key = copyKey(s);
    return findingsKeys.some((f) => f.startsWith(key) && f.length > key.length + 4);
  });
  if (truncated.length > 0) {
    warnings.push(
      `The Impression stops inside a Findings sentence instead of concluding it: ${truncated
        .map((s) => `"${s}…"`)
        .join(" | ")}.`,
    );
  }
  const restated = impressionSentences.filter((s) => {
    const key = copyKey(s);
    return findingsKeys.some((f) => f.includes(key));
  });
  if (restated.length >= 2 && restated.length === impressionSentences.length) {
    warnings.push(
      `The Impression repeats the Findings line by line (${restated.length} lines) and adds no line of its own.`,
    );
  }

  // The third form, and the only one of the three the clinic actually reported. It is not the
  // draft copying its OWN Findings — it is the draft handing the radiologist's dictated sentence
  // back to him as a conclusion, which reads as a summary and synthesises no more than the line it
  // came from. So this compares the Impression against the INPUT it was handed, and the reason it
  // has to be the input is a measurement: against the draft's own Findings the shape is invisible
  // in both directions — no containment test separated the echo drafts from correct prose, and the
  // corpus's best one-line conclusion (`mri-brain.abnormal`, "Acute right middle cerebral artery
  // territory infarct.") shares a *higher* fraction of its Impression with its Findings (5 tokens,
  // 56%) than any of the 30 drafts did (max 8 tokens, 24%). Against the authored text the same
  // test is decisive: a run of 8+ words covering at least half the Impression fires on 5 of the 30
  // measured drafts — exactly the 5 the matrix harness independently flagged as verbatim echoes —
  // and on 0 of 66 units of correct prose (the 20 golden reports' own authored observations and
  // the 46 house normal templates, which is what the no-AI path produces).
  //
  // Advisory, and it quotes the borrowed words so he can see what was copied without reopening the
  // Findings. Nothing here touches the Impression: a flagged conclusion is still his to accept.
  const words = (s: string) => [...(s ?? "").matchAll(/[A-Za-z0-9]+/g)].map((m) => ({ w: m[0].toLowerCase(), raw: m[0] }));
  const impressionWords = words(draft.impression ?? "");
  const authoredWords = words([
    snapshot.findings ?? "",
    ...(snapshot.observations ?? []).map((o) => o.findingsText ?? ""),
  ].join("\n"));
  let borrowed = 0;
  let borrowedAt = 0;
  for (let i = 0; i < impressionWords.length; i += 1) {
    for (let j = 0; j < authoredWords.length; j += 1) {
      if (impressionWords[i].w !== authoredWords[j].w) continue;
      let k = 0;
      while (
        i + k < impressionWords.length
        && j + k < authoredWords.length
        && impressionWords[i + k].w === authoredWords[j + k].w
      ) k += 1;
      if (k > borrowed) {
        borrowed = k;
        borrowedAt = i;
      }
    }
  }
  if (borrowed >= 8 && borrowed * 2 >= impressionWords.length) {
    warnings.push(
      `The Impression copies the dictated observation instead of concluding from it: `
      + `"${impressionWords.slice(borrowedAt, borrowedAt + borrowed).map((x) => x.raw).join(" ")}" is ${borrowed} of its ${impressionWords.length} words, verbatim.`,
    );
  }

  // ── Definite clinical mutations → hard-block READY ─────────────────────
  // Conservative: only hard-fail when correlation is unambiguous via canonical
  // observation slots (region|concept|level|laterality). Bilateral / multilevel
  // / multi-lesion ambiguity remains advisory (warnings above).
  //
  // Not applied to an OBSERVATIONS answer: every rule here compares the report
  // PROSE the model wrote against the prose it was handed, and that task's
  // answer is structured rows with deliberately empty Findings and Impression.
  // Running it there turns the correct answer into "measurement_mutation". The
  // rows are guarded row-by-row, on level, laterality and measurement, by
  // `pruneUngroundedObservationRows` above.
  if (!isObservationTask) {
    const definite = detectDefiniteClinicalMutations(snapshot, draft);
    for (const e of definite.errors) {
      if (!errors.includes(e)) errors.push(e);
    }
    for (const w of definite.warnings) warnings.push(w);
  }

  // ── Canonical canal AP: the record, not the prose ───────────────────────
  // The measurement grid's numbers reach the model as a read-only block, so the
  // same record has to be what the answer is judged against — otherwise a draft
  // that restates a diameter wrongly still reaches READY above a table that says
  // something else. Skipped for an OBSERVATIONS answer, whose rows are already
  // guarded measurement-by-measurement by `pruneUngroundedObservationRows`.
  if (opts?.canalAp && !isObservationTask) {
    const canal = detectCanonicalCanalDivergences(opts.canalAp, corpus, output);
    for (const e of canal.errors) {
      if (!errors.includes(e)) errors.push(e);
    }
    for (const w of canal.warnings) warnings.push(w);
  }

  // ── A drafting kind may restructure prose, not the examination ──────────
  // FULL_REPORT and IMPRESSION are allowed to write the report in their own
  // words — that is the task. They are not allowed to invent field strength,
  // contrast, sequences, a normal finding for anatomy nobody described, or a
  // certainty the radiologist did not state, so the relation rules run there
  // too, minus the one that compares prose the draft was never asked to keep.
  if (opts?.kind && !isObservationTask && !isPreservingComposeKind(opts.kind)) {
    relations = detectClinicalRelationLosses(snapshot, draft, "draft");
    for (const e of relations.errors) {
      if (!errors.includes(e)) errors.push(e);
    }
    for (const w of relations.warnings) warnings.push(w);
  }

  // ── Conservation: nothing the radiologist wrote may go missing ──────────
  // Only for the kinds whose whole purpose is to keep the report and improve
  // its prose. A DRAFT kind (`FULL_REPORT`, `IMPRESSION`) is free to
  // restructure what it was handed, so it is not held to this. (`OBSERVATIONS`
  // was already measured against its rows above.)
  if (opts?.kind && isPreservingComposeKind(opts.kind)) {
    conservation = detectConservationLosses(snapshot, draft);
    for (const e of conservation.errors) {
      if (!errors.includes(e)) errors.push(e);
    }
    for (const w of conservation.warnings) warnings.push(w);

    relations = detectClinicalRelationLosses(snapshot, draft);
    for (const e of relations.errors) {
      if (!errors.includes(e)) errors.push(e);
    }
    for (const w of relations.warnings) warnings.push(w);
  }

  // ── Observation-level preservation: a sentence can be deleted while its
  // words survive elsewhere. The token-level conservation above cannot see
  // this; the per-observation check fills the gap. Uses jobKindHint so that
  // tests (which don't pass opts) and the real path (which does) both work.
  if (!isObservationTask) {
    const dropped = detectDroppedObservations(snapshot, draft);
    for (const e of dropped.errors) {
      if (!errors.includes(e)) errors.push(e);
    }
    for (const w of dropped.warnings) warnings.push(w);
  }

  const hasScreening = (snapshot.regions ?? []).some((r) => /screening/i.test(r))
    || /screening/i.test(snapshot.protocol ?? "")
    || /screening/i.test(snapshot.reportTitle ?? "");
  if (hasScreening) {
    const draftFindingsLower = draft.findings.toLowerCase();
    const techAndFindings = `${snapshot.technique}\n${draft.findings}`.toLowerCase();
    const hasLimitedWording = /limited[\s-]*(planar|sequence)/i.test(techAndFindings);
    const claimsFullWholeSpine = /multiplanar\s+multisequence.*whole\s+spine|whole\s+spine\s+mri/i.test(
      draftFindingsLower,
    );
    // Warn when draft Findings describe screening as a full diagnostic whole-spine
    // study, even if Technique already carries limited-sequence wording.
    if (claimsFullWholeSpine && (!hasLimitedWording || /whole\s+spine\s+mri/i.test(draftFindingsLower))) {
      warnings.push("screening_wording_may_be_missing");
    }
  }

  if (draft.recommendation.trim()) {
    if (isFillerAdvice(draft.recommendation)) {
      draft.recommendation = "";
      warnings.push("filler_recommendation_cleared");
    } else {
      // The advice is the one field that tells somebody what to do next, so a side it
      // names has to be a side the radiologist supplied. This replaces a keyword
      // search of the supplied corpus (`/follow-up|recommend|suggest|further|mri|ct|
      // repeat|correlation/`), which was not a check on the recommendation at all:
      // bare "ct" matches "duct", "intact", "correct" and "expected", so 8 of the 19
      // correct reports it passed were passed by the study's own modality word. It
      // fired on 1 of 20 correct reports and caught 1 of 20 absurd ones — the same
      // case both times — and it was silent on "Recommend CT of the abdomen and
      // pelvis" appended to a normal MRI brain, where an examination nobody mentioned
      // produced no signal whatsoever.
      const inventedSides = ungroundedSidesInAdvice(snapshot, corpus, draft.recommendation);
      if (inventedSides.length > 0) {
        errors.push("unsupported_laterality");
        warnings.push(
          `AI recommended action on a side nothing supplied: ${inventedSides.join(", ")}`,
        );
      }
    }
  }

  if (draft.impression.trim() && unsupportedMentions.length === 0) {
    const impLower = draft.impression.toLowerCase();
    const grounded = groundedCorpus({
      ...snapshot,
      findings: `${snapshot.findings}\n${draft.findings}`,
    });
    for (const hint of ABNORMALITY_HINTS) {
      if (impLower.includes(hint) && !grounded.includes(hint)) {
        // The same synthesis the grounding loop above licensed. This loop reads a
        // different corpus (the draft's own Findings count as support here), so
        // clearing a term there does not clear it here — measured on the first live
        // stroke draft, which came back READY from one rule and NULL from the other.
        if (licensed.has(hint)) continue;
        errors.push("impression_ungrounded");
        warnings.push(`Impression mentions '${hint}' not grounded in Findings/observations`);
        break;
      }
    }
  }

  // Selected-image assisted mode hardening
  if ((snapshot.aiMode ?? "TEXT_ONLY") === "SELECTED_IMAGES") {
    const selectedCount = (snapshot.selectedKeyImages ?? []).length;
    if (selectedCount === 0) {
      errors.push("selected_images_empty");
      warnings.push("Selected-image mode was requested but no key images were selected.");
    }
    const claimsComplete =
      /complete\s+(mri|study|examination)|entire\s+(mri|study)|full\s+mri\s+dataset|reviewed\s+the\s+entire/i.test(
        output,
      );
    if (claimsComplete) {
      errors.push("selected_images_claimed_complete_review");
      warnings.push("Selected-image draft claimed complete MRI review — blocked.");
    }
    if (
      /\brestricted\s+diffusion\b|\bdiffusion\s+restriction\b/i.test(output) &&
      !/\badc\b/i.test(corpus)
    ) {
      errors.push("unsupported_diffusion_restriction");
      warnings.push("Diffusion restriction claimed without ADC evidence in observations.");
    }
    if (
      /\bno\s+abnormal\s+enhancement\b|\bno\s+abnormal\s+contrast\s+enhancement\b/i.test(output) &&
      !/\benhanc|post[\s-]?contrast|gadolinium/i.test(corpus)
    ) {
      errors.push("unsupported_enhancement_claim");
      warnings.push("Enhancement claim without post-contrast evidence in observations.");
    }
    if (/\bmyelomalacia\b/i.test(output) && !/\bmyelomalacia\b/i.test(corpus)) {
      errors.push("unsupported_myelomalacia");
      warnings.push("Myelomalacia claimed without a supporting observation.");
    }
  }

  return {
    ok: errors.length === 0,
    warnings,
    errors,
    unsupportedMentions,
    lateralitySwaps,
    levelChanges,
    severityEscalations,
    ...(conservation ? { conservation } : {}),
    ...(relations ? { relations } : {}),
  };
}
