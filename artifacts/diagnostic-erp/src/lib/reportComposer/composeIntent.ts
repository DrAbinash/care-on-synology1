/**
 * Client mirror of `api-server/src/lib/reportComposer/composeIntent.ts`.
 *
 * The unified "Draft with AI" button has to say what it will do BEFORE the click,
 * and the only honest source for that sentence is the same derivation the server
 * runs on the frozen snapshot after it. Two independent guesses about what a
 * report contains is how a control ends up promising image analysis on a study
 * with no images selected — which is precisely the label defect the old Mode
 * radio carried.
 *
 * So: this file re-implements the rule, and `composeIntentParity.test.ts` pins
 * the two implementations against the same cases. The SERVER's answer is the one
 * that runs; when the two disagree, that is a defect in here, never a hint that
 * the server should bend.
 *
 * Kept deliberately free of imports from the store, React or the network so it
 * can be executed by a plain unit test and reused by the preview panel, the
 * button label and the "what will be sent" evidence line without one of them
 * dragging in the others. The two pure libs it does read are the sentence
 * normalization the workspace uses to KEY its provenance (`reportFieldMerge`) and
 * the source classifier the observation adapter uses (`composeObservations`), so
 * this mirror cannot invent a third answer to "did a person write this sentence".
 */
import type { InsertSource } from "@/lib/reportFieldMerge";
import { normalizeForDedupe, splitToSentences } from "@/lib/reportFieldMerge";
import type { ComposerInputSnapshot } from "./types";
import { isProvisionalNormalTemplate, mapInsertSourceToComposeSource } from "./composeObservations";

export const COMPOSE_INTENT_BASES = [
  "findings_only",
  "images_only",
  "findings_and_images",
  "nothing_to_compose",
] as const;

export type ComposeIntentBasis = (typeof COMPOSE_INTENT_BASES)[number];

/**
 * What the panel's Mode control can be set to. `AUTO` is the unified action: one
 * button, and CARE decides which kind of draft this study needs. It is a question
 * about the snapshot, never a value inside it — the wire only ever carries the two
 * modes below, because a job that says "automatic" is a job nobody can audit.
 */
export type ComposeModeChoice = "TEXT_ONLY" | "SELECTED_IMAGES" | "AUTO";

export type ComposeIntentAction =
  | "organise_and_polish"
  | "analyse_images"
  | "analyse_compare_consolidate"
  | "refuse";

export type ComposeIntent = {
  basis: ComposeIntentBasis;
  aiMode: "TEXT_ONLY" | "SELECTED_IMAGES";
  action: ComposeIntentAction;
  confirmedObservations: number;
  /** A radiologist wrote narrative text — prose the workspace attributes to
   * something other than a normal template. */
  hasNarrative: boolean;
  imageCount: number;
  /** The boxes hold text and every sentence of it came from a normal template, so
   * the refusal has to be worded for someone looking at a full Findings box. */
  templateProseOnly: boolean;
};

const blank = (s: string | null | undefined): boolean => !(s ?? "").trim();

/** Does any narrative box hold text at all — template-written or not? */
const hasProse = (s: ComposerInputSnapshot): boolean =>
  !blank(s.findings) || !blank(s.impression) || !blank(s.recommendation);

const NARRATIVE_FIELDS = ["findings", "impression", "recommendation"] as const;

/**
 * Mirror of the server's `NORMAL_TEMPLATE_SENTENCE_SOURCES`, expressed as CARE's
 * own classifier rather than as a second list: a sentence origin is scaffolding
 * exactly when the observation adapter would call it `"normal-template"`.
 * `composeIntentParity.test.ts` pins the two against each other token by token.
 */
function sentenceSourceIsNormalTemplate(source: string): boolean {
  return mapInsertSourceToComposeSource(source as InsertSource) === "normal-template";
}

/**
 * Mirror of `hasAuthoredNarrative`: prose counts when the workspace's own
 * per-sentence attribution says a person (or a tile, or a dictation, or an
 * accepted draft) put it there. Text with no attribution — a field missing from
 * `fieldProvenanceSummary`, or a sentence the map does not list — counts as
 * authored too, because the alternative is a disabled button on a radiologist's
 * own findings, which is the worse of the two errors by a wide margin.
 */
export function hasAuthoredNarrative(s: ComposerInputSnapshot): boolean {
  for (const field of NARRATIVE_FIELDS) {
    const text = s[field] ?? "";
    if (blank(text)) continue;
    const map = s.fieldProvenanceSummary?.[field];
    if (!map) return true;
    for (const sentence of splitToSentences(text)) {
      const sources = map[normalizeForDedupe(sentence)];
      if (!sources || sources.length === 0) return true;
      if (!sources.every(sentenceSourceIsNormalTemplate)) return true;
    }
  }
  return false;
}

/** Confirmed, non-scaffold observation rows — mirror of the server's counter. */
export function countConfirmedObservations(s: ComposerInputSnapshot): number {
  return (s.observations ?? []).filter(
    (o) => !isProvisionalNormalTemplate(o) && !blank(o.findingsText),
  ).length;
}

export function countSelectedKeyImages(s: ComposerInputSnapshot): number {
  return (s.selectedKeyImages ?? []).length;
}

/** Mirror of `hasComposableContent`: authored prose or a confirmed observation. */
export function hasComposableContent(s: ComposerInputSnapshot): boolean {
  return hasAuthoredNarrative(s) || countConfirmedObservations(s) > 0;
}

export function resolveComposeIntent(s: ComposerInputSnapshot): ComposeIntent {
  const confirmedObservations = countConfirmedObservations(s);
  const hasNarrative = hasAuthoredNarrative(s);
  const templateProseOnly = !hasNarrative && hasProse(s);
  const imageCount = countSelectedKeyImages(s);
  const hasContent = hasNarrative || confirmedObservations > 0;

  if (!hasContent && imageCount === 0) {
    return { basis: "nothing_to_compose", aiMode: "TEXT_ONLY", action: "refuse", confirmedObservations, hasNarrative, imageCount, templateProseOnly };
  }
  if (!hasContent) {
    return { basis: "images_only", aiMode: "SELECTED_IMAGES", action: "analyse_images", confirmedObservations, hasNarrative, imageCount, templateProseOnly };
  }
  if (imageCount === 0) {
    return { basis: "findings_only", aiMode: "TEXT_ONLY", action: "organise_and_polish", confirmedObservations, hasNarrative, imageCount, templateProseOnly };
  }
  return { basis: "findings_and_images", aiMode: "SELECTED_IMAGES", action: "analyse_compare_consolidate", confirmedObservations, hasNarrative, imageCount, templateProseOnly };
}

/** Mirror of `composeIntentLine` — the one sentence the control and the preview show. */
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
