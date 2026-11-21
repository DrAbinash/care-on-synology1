/**
 * structuredFindings — the Structured Finding Assistant's pure core.
 *
 * It generalises the abnormality property model (side/severity/level) into a
 * fully CONFIGURABLE set of per-finding "questions" (label, options, default,
 * required) and generates the finding / impression text from the answered
 * values. The generated text then flows through the EXISTING Smart Findings
 * Engine (the findingsMap section flip) — no second reporting engine.
 *
 * Text templates support:
 *   - {key}            — substituted with the value for that question
 *   - [ … {key} … ]    — an OPTIONAL clause, dropped whole when any of its keys
 *                        is null-like ("Normal" / "None" / "" / "Nil" / …), so
 *                        the sentence stays grammatical without dropdowns for
 *                        absent features.
 * The anatomical section may itself be templated (e.g. "{level}") so one
 * generic "Disc Bulge" finding maps to the selected level's section.
 */

import { stripUnfilledMeasurements } from "./unfilledMeasurements";

export type StructuredQuestion = {
  key: string;
  label: string;
  type: "select" | "text";
  options: string[];
  default: string;
  required: boolean;
  sortOrder: number;
};

export type StructuredFindingInput = {
  catalogKey: string;
  label: string;
  questions: StructuredQuestion[];
  values: Record<string, string>;
  templates: {
    anatomicalSection: string;
    findingText: string;
    impressionText: string;
    techniqueText: string;
    recommendationText: string;
  };
  levelFromRegion?: boolean;
};

export function coerceStructuredFindingInput(raw: unknown): StructuredFindingInput | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const input = raw as StructuredFindingInput;
  if (typeof input.catalogKey !== "string" || typeof input.label !== "string"
    || !Array.isArray(input.questions) || !input.values || typeof input.values !== "object"
    || !input.templates || typeof input.templates !== "object") return undefined;
  const keys = ["anatomicalSection", "findingText", "impressionText", "techniqueText", "recommendationText"] as const;
  if (keys.some((key) => typeof input.templates[key] !== "string")) return undefined;
  return {
    catalogKey: input.catalogKey,
    label: input.label,
    questions: parseQuestions(JSON.stringify(input.questions)),
    values: Object.fromEntries(Object.entries(input.values).filter(([, value]) => typeof value === "string")),
    templates: Object.fromEntries(keys.map((key) => [key, input.templates[key]])) as StructuredFindingInput["templates"],
    levelFromRegion: input.levelFromRegion === true,
  };
}

/** Values treated as "absent" — they drop their optional clause and render as
 *  empty in a bare {key}. Case-insensitive. */
const NULLISH = new Set(["", "normal", "none", "nil", "no", "n/a", "na", "-", "absent", "not seen", "unremarkable"]);
function isNullish(v: string | undefined): boolean {
  return NULLISH.has((v ?? "").trim().toLowerCase());
}

/** Parse the JSON question definitions stored on a finding (safe / ordered). */
export function parseQuestions(json: string | null | undefined): StructuredQuestion[] {
  if (!json) return [];
  let arr: unknown;
  try { arr = JSON.parse(json); } catch { return []; }
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((q): q is Record<string, unknown> => !!q && typeof (q as { key?: unknown }).key === "string" && !!(q as { key: string }).key)
    .map((q, i) => ({
      key: String(q.key),
      label: typeof q.label === "string" && q.label ? q.label : String(q.key),
      type: q.type === "text" ? "text" as const : "select" as const,
      options: Array.isArray(q.options) ? q.options.map((o) => String(o)) : [],
      default: typeof q.default === "string" ? q.default : "",
      required: q.required === true,
      sortOrder: Number.isFinite(Number(q.sortOrder)) ? Number(q.sortOrder) : i,
    }))
    .sort((a, b) => a.sortOrder - b.sortOrder);
}

/** Fill a template: resolve [optional clauses] then {key} placeholders, then
 *  tidy grammar. Null-like values drop their clause / render empty. */
export function fillStructuredTemplate(template: string, values: Record<string, string>): string {
  if (!template) return "";
  // 1. Optional clauses: keep only when every key inside resolves non-null.
  let t = template.replace(/\[([^[\]]*)\]/g, (_m, clause: string) => {
    const keys = Array.from(clause.matchAll(/\{(\w+)\}/g)).map((m) => m[1]);
    if (keys.length && keys.some((k) => isNullish(values[k]))) return "";
    return clause;
  });
  // 2. Substitute remaining placeholders. A null-like answer renders nothing, and an
  // ALL-CAPS label in front of an empty slot goes with it: CT "Acute Infarct" is
  // authored "…in keeping with an acute infarct. ASPECTS {aspects}." with the ASPECTS
  // text question defaulting to "", and the bare word "ASPECTS." printed on the page
  // is a score of nothing — measured live, it reached the report inside the box's own
  // ledger sentence, so it was also what deselection took away. The label only leaves
  // with an EMPTY slot, and the space in front of an answered one is never touched
  // ("at {level}" must stay "at L4-L5", not "atL4-L5").
  t = t.replace(
    /\b([A-Z][A-Z0-9]+(?:[ -][A-Z0-9]+)*)\s*\{(\w+)\}/g,
    (_m: string, label: string, k: string) => {
      const v = (values[k] ?? "").trim();
      return isNullish(v) ? "" : `${label} ${v}`;
    },
  );
  t = t.replace(/\{(\w+)\}/g, (_m: string, k: string) => {
    const v = (values[k] ?? "").trim();
    return isNullish(v) ? "" : v;
  });
  // 3. Grammar cleanup, and no unfilled authored blank leaves this door either.
  t = stripUnfilledMeasurements(
    t
      .replace(/\(\s*\)/g, "")
      .replace(/\s{2,}/g, " ")
      .replace(/\s+([,.;:])/g, "$1")
      .replace(/,\s*(and\b|with\b|causing\b)/gi, " $1")
      .replace(/\s*,\s*\./g, ".")
      .replace(/\.\s*\./g, ".")
      .trim(),
  ).text;
  if (t) t = t[0].toUpperCase() + t.slice(1);
  return t;
}

/** Resolve a (possibly templated) section label against the answered values. */
export function resolveSection(sectionTemplate: string | null | undefined, values: Record<string, string>): string {
  const s = (sectionTemplate ?? "").trim();
  if (!s.includes("{")) return s;
  return s.replace(/\{(\w+)\}/g, (_m, k: string) => (values[k] ?? "").trim()).trim();
}

/**
 * Initial answers for a finding's questions: session memory → default → first
 * option → "", EXCEPT that a required choice never opens already-chosen.
 *
 * The shipped ultrasound catalogue is the reason. Every renal box the clinic's
 * Quick Select seeds — `#79 Renal Calculus [KUB]`, `#80 Hydronephrosis [KUB]`,
 * `#164 Ureteric Calculus [KUB]` and the three CT KUB boxes — carries the side
 * question as
 * `{"key":"side","options":["right","left","bilateral"],"default":"right","required":true}`.
 * The dialog has a correct "Required: Side" gate (`missingRequired`), but this
 * function handed every one of those boxes a pre-ticked "right", so the gate
 * could never fire: open the box, type a size, press Enter, and the report says
 * "…is noted in the right kidney" for a patient nobody laterised. A required
 * choice is exactly the field the radiologist is being asked for, so it opens
 * blank, the dialog shows "—" and names it in red, and Apply waits.
 *
 * Optional choices keep the default → first-option pre-fill: that convenience is
 * what the dialog's Enter-to-apply is built around, and a pre-chosen optional
 * adjective cannot contradict an examination the way a pre-chosen side can.
 * Memory still wins for required fields within one study — "remembered for the
 * next one" is the point of the dialog — and memory itself is cleared when the
 * study changes (`useReportingStudySetup`).
 */
export function initialValues(questions: StructuredQuestion[], memory: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const q of questions) {
    if (q.required && q.options.length > 0) {
      out[q.key] = memory[q.key] ?? "";
      continue;
    }
    out[q.key] = memory[q.key] ?? (q.default || (q.options[0] ?? ""));
  }
  return out;
}

/** Labels of required questions still unanswered. */
export function missingRequired(questions: StructuredQuestion[], values: Record<string, string>): string[] {
  return questions.filter((q) => q.required && !(values[q.key] ?? "").trim()).map((q) => q.label);
}

/**
 * The slots a sentence only accepts a NUMBER into, left without an answer.
 *
 * `missingRequired` above asks the authoring form whether a question was ticked
 * required, and the CT Brain "Midline Shift" box never was: its `shift` question
 * is `{"key":"shift","label":"Shift (mm)","type":"text","default":""}` with no
 * `required`, so the dialog's own gate could not fire and Apply wrote
 * "There is midline shift of mm to the left." into Findings and
 * "Midline shift of mm to the left." into Impression — measured in the browser on
 * the acceptance rig, and confirmed in the `radiology_report_drafts` row after
 * Save. A sentence that puts a unit directly after a slot is asking for a
 * measurement whatever the checkbox says, so this reads the sentence.
 *
 * Optional clauses are excluded: `[… {size} mm]` is dropped whole when its key is
 * null-like (step 1 of `fillStructuredTemplate`), and a size the radiologist chose
 * not to give is a clinical decision, not a hole. Only a slot the sentence cannot
 * drop is refused.
 */
const MEASUREMENT_UNIT = "mm|cm|cc|mL|ml|mg|kg|g|weeks?|months?|years?|days?|hours?|minutes?|degrees?";
const MEASUREMENT_SLOT = new RegExp(
  `\\{\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*\\}\\s*(${MEASUREMENT_UNIT})\\b`,
  "gi",
);

export type UnansweredMeasurement = { key: string; label: string; unit: string };

export function unansweredStructuredMeasurements(
  templates: readonly (string | null | undefined)[],
  questions: StructuredQuestion[],
  values: Record<string, string>,
): UnansweredMeasurement[] {
  const labelOf = new Map(questions.map((q) => [q.key, q.label]));
  const found: UnansweredMeasurement[] = [];
  const seen = new Set<string>();
  for (const template of templates) {
    const required = (template ?? "").replace(/\[[^[\]]*\]/g, " ");
    for (const match of required.matchAll(MEASUREMENT_SLOT)) {
      const key = match[1];
      if (seen.has(key) || (values[key] ?? "").trim()) continue;
      seen.add(key);
      found.push({ key, label: labelOf.get(key) ?? key, unit: match[2] });
    }
  }
  return found;
}

export type StructuredRender = {
  section: string;
  finding: string;
  impression: string;
  technique: string;
  recommendation: string;
};

/** Generate the report contributions for a structured finding from its values. */
export function generateStructuredFinding(
  f: { anatomicalSection: string; findingText: string; impressionText: string; techniqueText: string; recommendationText: string },
  values: Record<string, string>,
): StructuredRender {
  return {
    section: resolveSection(f.anatomicalSection, values),
    finding: fillStructuredTemplate(f.findingText, values),
    impression: fillStructuredTemplate(f.impressionText, values),
    technique: fillStructuredTemplate(f.techniqueText, values),
    recommendation: fillStructuredTemplate(f.recommendationText, values),
  };
}

// ── Settings editor model ────────────────────────────────────────────────────
// The admin "Structured questions" sub-editor works on a slightly friendlier
// shape than the runtime StructuredQuestion: dropdown options are a single
// comma-separated string (so typing a comma never fights a controlled
// re-parse), and display order is implicit in array position. These pure
// helpers convert between that editing shape and the persisted questionsJson.
// They live here (alias-free) so they are unit-testable under the root config,
// same reasoning as quickSelectFindingsPayload.ts.

export interface EditableQuestion {
  key: string;
  label: string;
  type: "select" | "text";
  options: string;   // comma-separated while editing; split on serialize
  default: string;
  required: boolean;
}

/** Lenient parse — preserves array order, tolerates malformed JSON (→ []). */
export function parseEditableQuestions(value: string): EditableQuestion[] {
  let arr: unknown;
  try {
    arr = JSON.parse(value || "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(arr)) return [];
  return arr.map((raw) => {
    const q = (raw ?? {}) as Record<string, unknown>;
    return {
      key: String(q.key ?? ""),
      label: String(q.label ?? ""),
      type: q.type === "text" ? "text" : "select",
      options: Array.isArray(q.options) ? q.options.map((o) => String(o)).join(", ") : "",
      default: String(q.default ?? ""),
      required: !!q.required,
    };
  });
}

/** Serialize editable rows back to the StructuredQuestion[] shape the engine
 *  consumes. Display order becomes sortOrder; a blank label falls back to the
 *  key; free-text questions drop any options. */
export function serializeQuestions(qs: EditableQuestion[]): string {
  return JSON.stringify(
    qs.map((q, i) => ({
      key: q.key.trim(),
      label: q.label.trim() || q.key.trim(),
      type: q.type,
      options: q.type === "text" ? [] : q.options.split(",").map((o) => o.trim()).filter(Boolean),
      default: q.default.trim(),
      required: q.required,
      sortOrder: i + 1,
    })),
  );
}
