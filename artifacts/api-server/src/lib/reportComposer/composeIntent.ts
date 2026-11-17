/**
 * ONE AI action, decided from what the study actually holds.
 *
 * The reporting screen used to ask the radiologist to choose the engine before
 * asking it for a draft: a Mode radio with "Draft from Observations" and "Draft
 * with Selected Images", and the second one is meaningless until key images are
 * frozen. A study with findings and three selected pictures needs both halves of
 * the job — analyse the pictures, compare them with what was written, consolidate
 * — and no radio says that. So this module answers the question the button should
 * have been answering all along, from the frozen snapshot rather than from a
 * control: what is there to compose FROM, and therefore what kind of compose is
 * being asked for.
 *
 * THREE RULES, IN ORDER
 *  1. Nothing to compose from → refuse. A model given an empty report writes a
 *     report about nothing, and a draft that looks complete is worse than a
 *     button that said no. The resolver answers `refuse` for every caller,
 *     because the classification is one rule; `enqueueComposeJob` then refuses
 *     the passes CARE starts for itself (rule 3, or a timer), and lets a human's
 *     explicit mode keep the legacy behaviour it already has contracts for.
 *  2. Content only → TEXT_ONLY. Pixels only → SELECTED_IMAGES. Both →
 *     SELECTED_IMAGES, because the images are the part a text-only run cannot
 *     see; the narrative then rides along in the same prompt and the model is
 *     told to reconcile them (`composeEngine.buildUserPrompt`).
 *  3. This resolver is consulted ONLY when the caller says CARE may choose
 *     (`modeSource: "auto"`). An explicit mode is an instruction from a human and
 *     is never overwritten here — the same reason `ComposerAiModeSchema` is not
 *     widened to "AUTO" on the wire: the wire carries the DECISION, and the
 *     provenance row records who made it.
 *
 * What counts as content is the part worth arguing about, so it is stated here
 * rather than implied by code: an auto-inserted Complete-Normal template is NOT
 * content, in either of the two forms it reaches a snapshot. As ledger rows it is
 * `isProvisionalNormalTemplate` (the same predicate the ledger and
 * `normalTemplateProvenance.test.ts` use); as prose it is a sentence the
 * workspace attributes only to a normal-template origin, which is what
 * `hasAuthoredNarrative` reads. Both forms matter because the format writes both:
 * the rows AND the paragraphs they render into. A report of nothing but template
 * scaffolding is rule 1, and pressing the button on it must say so.
 *
 * The client mirrors this module in
 * `diagnostic-erp/src/lib/reportComposer/composeIntent.ts` for the label it shows
 * BEFORE the click; `composeIntentParity.test.ts` pins the two against each other.
 * The server's answer is the one that runs.
 */
import {
  isProvisionalNormalTemplate,
  type ComposerAiMode,
  type ComposerInputSnapshot,
} from "./types";

export const COMPOSE_INTENT_BASES = [
  "findings_only",
  "images_only",
  "findings_and_images",
  "nothing_to_compose",
] as const;

export type ComposeIntentBasis = (typeof COMPOSE_INTENT_BASES)[number];

export type ComposeIntentAction =
  | "organise_and_polish"
  | "analyse_images"
  | "analyse_compare_consolidate"
  | "refuse";

export type ComposeIntent = {
  basis: ComposeIntentBasis;
  /** The mode this content implies. Never applied to an explicit request. */
  aiMode: ComposerAiMode;
  action: ComposeIntentAction;
  /** Confirmed (non-scaffold) observation rows in the snapshot. */
  confirmedObservations: number;
  /** A radiologist wrote narrative text in Findings / Impression / Recommendation —
   * prose the workspace attributes to something other than a normal template. */
  hasNarrative: boolean;
  /** Frozen key images carried by the snapshot. */
  imageCount: number;
  /**
   * The boxes hold text, and every sentence of it came from a normal template.
   * Separated from `hasNarrative` because the refusal has to be worded for the
   * radiologist who is looking at a full Findings box and being told there is
   * nothing there — "no findings" would read as a fault in the reader, not as a
   * statement about who wrote the text.
   */
  templateProseOnly: boolean;
};

const blank = (s: string | null | undefined): boolean => !(s ?? "").trim();

/** Does any narrative box hold text at all — template-written or not? */
const hasProse = (s: ComposerInputSnapshot): boolean =>
  !blank(s.findings) || !blank(s.impression) || !blank(s.recommendation);

/** The narrative fields a radiologist writes in, in the order the report prints them. */
const NARRATIVE_FIELDS = ["findings", "impression", "recommendation"] as const;

/**
 * The workspace sentence origins that only ever write an auto-inserted normal.
 *
 * This is CARE's own classification, not a new one: `mapInsertSourceToComposeSource`
 * in `diagnostic-erp/src/lib/reportComposer/composeObservations.ts` collapses exactly
 * these five tokens to the observation source `"normal-template"`, and
 * `composeIntentParity.test.ts` pins this list against that switch — including the
 * requirement that nothing else in `InsertSource` belongs here.
 *
 * `protocol`, `structured-template` and `structured-template-candidate` are
 * deliberately ABSENT. The MRI level canvas writes every one of its rows under
 * `structured-template`, real disc bulges and canal stenoses included, so that
 * family needs the row's `role` to say what it is; a sentence carrying one of those
 * tokens is treated as authored until something better than a shared word proves
 * otherwise. Under-refusing costs a draft someone can reject; over-refusing silences
 * a clinician's own findings.
 */
export const NORMAL_TEMPLATE_SENTENCE_SOURCES: readonly string[] = [
  "template",
  "template-a",
  "template-b",
  "quick-normal",
  "system",
];

/**
 * Mirrors `normalizeForDedupe` in `diagnostic-erp/src/lib/reportFieldMerge.ts`, which
 * is how the client keys a sentence in `fieldProvenanceSummary` — and the same
 * normalization `baselineRetirement.ts` uses for the retirement it matches on whole
 * sentences. Case and punctuation are formatting; they are not two statements.
 */
function normalizeSentenceKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Every sentence in one narrative field, keyed the way the provenance map keys them. */
function sentenceKeys(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    for (const raw of line.split(/(?<=[.!?])\s+/)) {
      const key = normalizeSentenceKey(raw);
      if (key) out.push(key);
    }
  }
  return out;
}

/**
 * Did a person write any of this prose?
 *
 * "The Findings box is not empty" was the old answer, and it is measurably wrong.
 * Opening a cervical MRI with no report of record auto-applies the Complete-Normal
 * format; the frozen snapshot of that study held 46 Findings sentences and 2
 * Impression sentences, every one of them attributed to `template` and not one
 * observation row that was not a baseline, and the resolver still called it
 * `findings_only` — a button that promised to organise findings nobody had written,
 * in a report whose every sentence the format wrote.
 *
 * `fieldProvenanceSummary` is how the workspace answers that question about its own
 * text: one entry per sentence, listing which sources contributed it. So the prose
 * is content when at least one sentence has an origin that is not a normal
 * template — including a sentence the map does not mention, and including a field
 * with no map at all. That fail-open direction is the whole design: absent
 * attribution is an older client, a hand-built request or a hydrated draft whose
 * provenance did not survive, and refusing on those would take the composer away
 * from a radiologist who may have every finding in the world typed into it. The
 * legacy empty-report enqueue contracts in `composePersistence.request.test.ts`
 * depend on the same reading.
 */
export function hasAuthoredNarrative(s: ComposerInputSnapshot): boolean {
  for (const field of NARRATIVE_FIELDS) {
    const text = s[field] ?? "";
    if (blank(text)) continue;
    const map = s.fieldProvenanceSummary?.[field];
    if (!map) return true;
    for (const key of sentenceKeys(text)) {
      const sources = map[key];
      if (!sources || sources.length === 0) return true;
      if (!sources.every((src) => NORMAL_TEMPLATE_SENTENCE_SOURCES.includes(src))) return true;
    }
  }
  return false;
}

/**
 * Did a human put anything clinical in this report?
 *
 * Narrative prose counts — prose the workspace attributes to a person, not to the
 * normal format that filled the box when the study opened. An observation row counts
 * unless it is provisional template scaffolding. Blank-and-scaffold is the state in
 * which an AI draft has no subject, which is why the answer is deliberately not "the
 * report is empty" — a report can look full of text and still have nothing composed.
 */
export function hasComposableContent(s: ComposerInputSnapshot): boolean {
  return hasAuthoredNarrative(s) || countConfirmedObservations(s) > 0;
}

export function countConfirmedObservations(s: ComposerInputSnapshot): number {
  return (s.observations ?? []).filter(
    (o) => !isProvisionalNormalTemplate(o) && !blank(o.findingsText),
  ).length;
}

export function countSelectedKeyImages(s: ComposerInputSnapshot): number {
  return (s.selectedKeyImages ?? []).length;
}

/**
 * The one derivation. Pure and total: every snapshot shape answers, nothing here
 * reads a database, a session or a provider, so the same input cannot produce two
 * different intents on two doors (enqueue, preview, worker).
 */
export function resolveComposeIntent(s: ComposerInputSnapshot): ComposeIntent {
  const confirmedObservations = countConfirmedObservations(s);
  const hasNarrative = hasAuthoredNarrative(s);
  const templateProseOnly = !hasNarrative && hasProse(s);
  const imageCount = countSelectedKeyImages(s);
  const hasContent = hasNarrative || confirmedObservations > 0;

  if (!hasContent && imageCount === 0) {
    return {
      basis: "nothing_to_compose",
      aiMode: "TEXT_ONLY",
      action: "refuse",
      confirmedObservations,
      hasNarrative,
      imageCount,
      templateProseOnly,
    };
  }
  if (!hasContent) {
    return {
      basis: "images_only",
      aiMode: "SELECTED_IMAGES",
      action: "analyse_images",
      confirmedObservations,
      hasNarrative,
      imageCount,
      templateProseOnly,
    };
  }
  if (imageCount === 0) {
    return {
      basis: "findings_only",
      aiMode: "TEXT_ONLY",
      action: "organise_and_polish",
      confirmedObservations,
      hasNarrative,
      imageCount,
      templateProseOnly,
    };
  }
  return {
    basis: "findings_and_images",
    aiMode: "SELECTED_IMAGES",
    action: "analyse_compare_consolidate",
    confirmedObservations,
    hasNarrative,
    imageCount,
    templateProseOnly,
  };
}

/**
 * The shape the job row carries (`provenance.composeIntent`), for every path that
 * writes one — the model run, the deterministic fallback, and the refusal that
 * still leaves a row behind. Kept next to the resolver so a settle write cannot
 * record a basis the resolver would not have derived, which is how a review row
 * would come to describe a draft that never happened.
 */
export function composeIntentEvidence(s: ComposerInputSnapshot): {
  basis: ComposeIntentBasis;
  action: ComposeIntent["action"];
  modeSource: "auto" | "explicit" | "unknown";
  dispatch: "manual" | "auto";
  confirmedObservations: number;
  imageCount: number;
} {
  const intent = resolveComposeIntent(s);
  return {
    basis: intent.basis,
    action: intent.action,
    modeSource: s.modeSource ?? "unknown",
    dispatch: s.dispatch ?? "manual",
    confirmedObservations: intent.confirmedObservations,
    imageCount: intent.imageCount,
  };
}

/**
 * The sentence the button and the preview show. Display copy lives here, beside
 * the decision it describes, so a label cannot promise an action the resolver did
 * not pick — the failure mode that made the old Mode radio say "Selected Images"
 * while the snapshot carried none.
 */
export function composeIntentLine(intent: ComposeIntent): string {
  const parts: string[] = [];
  if (intent.hasNarrative || intent.confirmedObservations > 0) {
    parts.push(
      intent.confirmedObservations > 0
        ? `${intent.confirmedObservations} observation${intent.confirmedObservations === 1 ? "" : "s"}`
        : "your written findings",
    );
  }
  const images =
    intent.imageCount > 0
      ? `${intent.imageCount} selected image${intent.imageCount === 1 ? "" : "s"}`
      : "no images";
  switch (intent.action) {
    case "refuse":
      return intent.templateProseOnly
        ? "Nothing to compose — so far only the normal template has written in this report. Add your findings or select an image."
        : "Nothing to compose — add findings or select an image first.";
    case "organise_and_polish":
      return `Organise and polish ${parts[0] ?? "the report"} · ${images}`;
    case "analyse_images":
      return `Analyse ${images} · no findings written yet`;
    case "analyse_compare_consolidate":
      return `Analyse ${images}, compare with ${parts[0] ?? "your findings"} and consolidate`;
  }
}
