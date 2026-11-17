/**
 * Deterministic fallback composition — no Ollama / DB imports (unit-testable).
 *
 * Behavior for clinic usability when the local model is unavailable:
 * - Preserve normal scaffold Findings when present, except a normal the radiologist
 *   selected an abnormality over — see `baselineRetirement.ts`
 * - Overlay observation findings that are not already represented, in anatomical order
 * - Build Impression from observation impression contributions / findings
 * - Recommendation only from supplied recommendation / observation contributions
 */
import type { AiComposeJobKind } from "@workspace/db/schema";
import { orderAnatomically } from "@workspace/report-quality";
import { retireDeclaredBaselines } from "./baselineRetirement";
import type { ComposerDraftOutput, ComposerInputSnapshot } from "./types";

function splitKeep(text: string): string[] {
  return text.split(/\n+/).map((s) => s.trim()).filter(Boolean);
}

/** A sentence with its formatting taken off — the same identity the workspace keys a
 *  Findings sentence by (`normalizeForDedupe`, `baselineRetirement.normalizeSentence`). */
function normalizeStatement(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** What a line or a row actually says, one entry per sentence. */
function statements(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map(normalizeStatement)
    .filter(Boolean);
}

/**
 * The shortest row text that may be judged "already inside that longer sentence".
 *
 * Below this a row is a keyword, and a keyword is just as happy inside the sentence
 * that DENIES it: a row reading "disc bulge" would be swallowed by the scaffold's "No
 * significant disc bulge is seen.", and the abnormality would leave the report. The
 * floor keeps the containment test for real statements — where a row is a clause of a
 * sentence the page already carries — and refuses it for fragments.
 */
const MIN_STATEMENT_CHARS = 24;

/**
 * Is this row already on the page?
 *
 * The shipped test sliced the row to its first 48 characters and looked for that slice
 * in the prose, which gets both directions wrong at once: a row that merely BEGINS like
 * a longer one disappears ("Broad-based posterior disc bulge at L4-L5 with lateral
 * recess narrowing" hides "…with foraminal exit-canal stenosis" — a selected
 * abnormality, silently dropped), while a short fragment can match inside a sentence
 * that contradicts it. So a row counts as stated only when it is identical to one
 * sentence on the page, or contained whole inside one and long enough to be a
 * statement. Anything uncertain appends: a repeated sentence is a formatting nuisance
 * the review box shows him, a missing one is lost clinical content.
 */
function alreadyStated(stated: readonly string[], row: string): boolean {
  const needle = normalizeStatement(row);
  if (!needle) return true;
  return stated.some(
    (hay) => hay === needle || (needle.length >= MIN_STATEMENT_CHARS && hay.includes(needle)),
  );
}

/**
 * The ledger rows in the order the body has them, not the order the boxes were clicked.
 *
 * The shipped personas already ask the model to write levels cranio-caudally
 * ("Order levels L1–L2 through L5–S1 when composing multilevel Findings",
 * `persona/mriSpineLumbar.ts`), and the Impression sorter has done it since spec §37
 * (`levelSortKey`). This is the same table doing it for the deterministic arm and for
 * the rows the model is handed, so a report the radiologist assembled L5-S1-first does
 * not print backwards because of how he moved his mouse. A row naming no region and no
 * level keeps its place at the end of its group, which is where an unlocalised
 * statement belongs.
 */
function inAnatomicalOrder<T extends { region?: string | null; level?: string | null }>(
  rows: readonly T[],
  textOf: (row: T) => string,
): T[] {
  return orderAnatomically(
    rows.map((o) => ({ o, region: o.region, level: o.level, text: textOf(o) })),
  ).map((x) => x.o);
}

/** Organizes supplied observations only — never invents pathology. */
export function deterministicComposeFromSnapshot(
  snapshot: ComposerInputSnapshot,
  kind: AiComposeJobKind,
): ComposerDraftOutput {
  // No model, no rewriting. "Make this report more professional" and "combine
  // these two reports" are language tasks: assembling sentences from the
  // observation list is NOT a professionalisation of the report the radiologist
  // wrote, and passing it off as one would put mechanical prose into the report
  // of record under an Apply that looks like an accepted AI edit. The honest
  // no-AI answer is their own text back, unchanged, with the reason attached —
  // which produces zero tracked changes and therefore nothing to accept.
  // Structuring a dictation has no mechanical equivalent either. Emitting the
  // dictation as a single row would read as a structured observation and be
  // insertable into the canonical ledger, which is a clinical claim CARE did not
  // make — so the no-AI answer is an empty proposal, and the job reports why.
  if (kind === "OBSERVATIONS") {
    return {
      findings: "",
      impression: "",
      recommendation: "",
      unresolvedQuestions: [],
      warnings: ["deterministic_fallback", "deterministic_cannot_structure_dictation"],
    };
  }

  if (kind === "PROFESSIONALIZE" || kind === "COMBINE") {
    return {
      findings: snapshot.findings ?? "",
      impression: snapshot.impression ?? "",
      recommendation: snapshot.recommendation ?? "",
      unresolvedQuestions: [],
      warnings: [
        "deterministic_fallback",
        kind === "COMBINE"
          ? "deterministic_no_model_so_nothing_was_merged"
          : "deterministic_no_model_so_report_unchanged",
      ],
    };
  }

  const obs = snapshot.observations ?? [];
  const scaffold = (snapshot.findings ?? "").trim();
  // Findings are organised by anatomy; the Impression is not, on purpose. Its order is
  // clinical priority (spec §37) and is laid out by `layOutImpression` on the page, so
  // the contributions are collected here exactly as supplied.
  const orderedObs = inAnatomicalOrder(obs, (o) => o.findingsText);
  const findingsFromObs = orderedObs.map((o) => o.findingsText.trim()).filter(Boolean);

  let findings = scaffold;
  if (kind !== "IMPRESSION" && findingsFromObs.length) {
    const lines = scaffold ? splitKeep(scaffold) : [];
    const stated = lines.flatMap(statements);
    for (const f of findingsFromObs) {
      if (alreadyStated(stated, f)) continue;
      lines.push(f);
      stated.push(...statements(f));
    }
    findings = lines.join("\n");
  } else if (kind === "IMPRESSION") {
    findings = snapshot.findings;
  }

  // Uncapped, deliberately: the Findings branch above appends every observation, so
  // the old `.slice(0, 6)` let ONE draft list nine abnormalities in Findings and only
  // six in Impression. The missing three were supplied clinical text rather than a
  // summarisation choice, and nothing told the radiologist they had been dropped.
  const impressionBits = obs
    .map((o) => o.impressionText?.trim() || o.findingsText.trim())
    .filter(Boolean);
  const impression =
    kind === "FULL_REPORT" || kind === "IMPRESSION"
      ? snapshot.impression.trim()
        ? snapshot.impression
        : impressionBits.join(" ")
      : snapshot.impression;

  const recFromObs = obs
    .map((o) => o.recommendationText?.trim())
    .filter((x): x is string => Boolean(x));
  const recommendation =
    (snapshot.recommendation || "").trim() ||
    (recFromObs.length ? recFromObs[0]! : "");

  return retireDeclaredBaselines(
    {
      findings,
      impression,
      recommendation,
      unresolvedQuestions: [],
      warnings: ["deterministic_fallback"],
    },
    snapshot,
    kind,
  );
}
