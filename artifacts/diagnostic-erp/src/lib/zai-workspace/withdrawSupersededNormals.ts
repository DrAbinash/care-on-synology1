/**
 * RULING 3 (#174) — the whole-report doors withdraw a contradictory normal FINDING.
 *
 * The Quick Select click door has always done this: a box for a slot retires the
 * scaffold's normal sentence for that slot, keeps every other level's normal, and
 * leaves the radiologist's own wording alone. Measured on the shipped catalogue before
 * this module (tmp/census2b.txt), the two whole-report doors never asked the question:
 *
 *  · Full Normal Format re-materialised the slot it had just withdrawn — L4-L5 disc
 *    contour came back as both prose AND a live ledger row (39/39 normal lines), so the
 *    Findings section declared that disc normal three lines above the herniation.
 *  · the two-format merge wrote the pair's Findings as prose with NO ledger row, so the
 *    contradicting normal arrived unowned and survived save/reload (39/39 after reload).
 *
 * Both doors now consult the live observation ledger through `prepareNormalSupersession`
 * — the click door's own rule, extracted rather than copied. Nothing here reads a
 * keyword list, and nothing here can retire a whole anatomical section: the unit of
 * withdrawal is one baseline slot row, and a row is only touched when every sentence it
 * authored is (a) superseded by a structured observation the report already carries and
 * (b) actually present as a line of the prose this door is about to write. Text and
 * ledger cannot diverge, because one function returns both halves.
 *
 * The withdrawal is a SUSPENSION, not a deletion. A suspended row keeps its
 * `templates`, goes `stale` with an empty `lastRendered`, and the sentence is recorded on
 * the abnormal observation that caused it (`claimRetiredBaselines`) — which is exactly
 * what `removeObservation` reads to put a normal back when the finding is deselected. So
 * "deselect the herniation and the L4-L5 normal returns, and stays gone while a second
 * finding still contradicts it" holds for all four doors on the one shipped mechanism.
 *
 * What a door cannot prove it owns, it keeps and names. `retained` is the ambiguous case
 * the ruling forbids solving by deletion — curated wording, wording another live finding
 * wrote — and it goes to the canvas review banner. A contradicted sentence that is not in
 * the prose this door is writing is not a contradiction it introduces, so it is skipped
 * without a warning rather than reported as one.
 */

import {
  isSystemNormalPatch, reportAssertsAbnormality,
} from "@/lib/conceptCanon/normalImpression";
import { assertsAbnormality, assertsNormalStatement, positivelyAssertsAbnormality } from "@/lib/generateLocalImpression";
import { globalNormalsSupersededBy } from "@/lib/conceptCanon/contentPacks";
import { canonicalConceptTokens } from "@/lib/conceptCanon/conceptCanon";
import {
  contributionPresent, conceptsNamedInText, extractLevel, hasStructuredOwnership,
  lateralityMentionedInSentence, liveContributionKeys, ownershipFromObservation,
  conceptsAssertedIn, type CanonicalObservation,
} from "@/lib/observationSlot";
import { CONTRADICTED_NORMAL_RETAINED_HINT } from "@/lib/observationLedger";
import {
  prepareNormalSupersession, type NormalSupersessionOwner, type PathologyIncoming, type PathologyOwnership,
} from "@/lib/pathologyPatch";
import { normalizeForDedupe, splitToSentences, type InsertSource } from "@/lib/reportFieldMerge";
import { materializeFormatBaseline } from "./fullReportBaseline";
import type { ReportFormat } from "./types";
import type { AppliedPathologyPatch } from "./store";

/** A baseline slot as `materializeFormatBaseline` produces it. */
export type NormalBaselineRow = {
  id: string;
  observation?: CanonicalObservation;
  templates: PathologyIncoming;
  lastRendered?: PathologyIncoming;
  stale?: boolean;
  protected?: boolean;
  /** Carried through so a merge door can put the row on the ledger as it stands. */
  ownership?: PathologyOwnership;
  source?: InsertSource;
  replacedBaseline?: { findings: string[]; impression: string[] };
};

/**
 * The live abnormal observations that may retire a normal sentence. Stale rows are
 * excluded (their contribution is not on the page), as are baseline rows and the
 * study-wide normal itself — those are the sentences under judgement, not judges.
 *
 * Each carries its ledger id so the door can record the retirement ON the observation
 * that caused it, which is where `removeLedgerObservation` looks for what a deselection
 * is allowed to put back.
 */
export type AbnormalSlotOwner = NormalSupersessionOwner & { id: string };

export function abnormalSlotOwners(
  patches: readonly Pick<AppliedPathologyPatch, "id" | "ownership" | "templates" | "observation" | "stale">[],
): AbnormalSlotOwner[] {
  const out: AbnormalSlotOwner[] = [];
  for (const p of patches) {
    if (p.stale) continue;
    if (p.observation?.role === "baseline") continue;
    if (isSystemNormalPatch(p as AppliedPathologyPatch)) continue;
    const o = p.observation;
    if (!o || !hasStructuredOwnership(o)) continue;
    out.push({
      id: p.id,
      concept: o.concept,
      level: o.level,
      laterality: o.laterality,
      anatomicalSection: o.anatomicalSection,
      baselineReplaces: p.ownership.baselineReplaces ?? "",
      ownText: `${p.templates.findings ?? ""} ${p.templates.impression ?? ""}`,
    });
  }
  return out;
}

/** A suspended slot plus the observations it was suspended for — the restore authority. */
export type SuspendedNormalRow = NormalBaselineRow & { withdrawnBy: string[] };

/**
 * What a whole-report door does with its contradicted normals: `suspended` are withdrawn,
 * `retained` are the ones it could not withdraw and must therefore name on the canvas.
 */
export type NormalWithdrawal = {
  incoming: string;
  withheld: string[];
  suspended: SuspendedNormalRow[];
  retained: { sentence: string; slot: string; reason: string }[];
};

/**
 * A baseline slot that this door judged: `retained` null means withdrawn, non-null means
 * kept and named, carrying the fence that kept it.
 */
type JudgedBaselineRow = {
  row: NormalBaselineRow;
  withdrawnBy: string[];
  units: string[];
  retained: string | null;
};

const rowUnits = (row: NormalBaselineRow): string[] => splitToSentences(row.templates.findings ?? "");

/**
 * The one door-facing call. Returns the prose to write, the sentences withheld from it,
 * and the rows to carry as suspended — together, so a door can never withdraw text it
 * cannot account for or suspend a row whose sentence it failed to remove.
 *
 * Matching is at SENTENCE granularity because the merge door re-cuts the pair's Findings
 * at punctuation: a baseline slot authored as one statement can arrive as two lines, and
 * a whole-row line match would silently refuse to withdraw it.
 */
export function withdrawSupersededNormals(opts: {
  /** The Findings prose this door is about to contribute. */
  incoming: string;
  /** The baseline slots this door would otherwise declare. */
  baselineRows: readonly NormalBaselineRow[];
  /** The report as it stands, which owns the abnormal observations. */
  livePatches: readonly AppliedPathologyPatch[];
  /** The door's own abnormality verdict — a genuinely normal report withdraws nothing. */
  assertsAbnormality: boolean;
}): NormalWithdrawal {
  const keep = (): NormalWithdrawal => ({
    incoming: opts.incoming, withheld: [], suspended: [], retained: [],
  });
  if (!opts.assertsAbnormality) return keep();
  const owners = abnormalSlotOwners(opts.livePatches);
  if (owners.length === 0) return keep();
  // A sentence another live observation rendered belongs to that observation; the same
  // Phase 5 eviction fence the click door applies.
  const held = liveContributionKeys(opts.livePatches);
  const page = new Set(splitToSentences(opts.incoming).map((s) => normalizeForDedupe(s)));
  // One prepared judge per owner: the rule is the click door's, and deriving its compound
  // concepts again for every sentence of every slot would make a whole-report door cost the
  // square of the report.
  const judges = owners.map((o) => ({ id: o.id, judge: prepareNormalSupersession(o) }));
  const retired = opts.baselineRows
    .map((row): JudgedBaselineRow | null => {
      if (row.observation?.role !== "baseline") return null;
      const units = rowUnits(row);
      // Whole rows only: a partially superseded normal keeps speaking, because half a
      // sentence is not something this system is ever entitled to delete.
      if (units.length === 0) return null;
      const ownersFor = judges.filter((j) => units.every((u) => j.judge(u)));
      if (ownersFor.length === 0) return null;
      const withdrawnBy = ownersFor.map((j) => j.id);
      // A slot whose sentence is not in the prose this door is about to write is not a
      // contradiction this door introduces — the page simply will not carry it. Silently
      // skipping it is the only honest option: warning about it would tell the
      // radiologist about a clash that is not on his screen.
      if (!units.every((u) => page.has(normalizeForDedupe(u)))) return null;
      // Everything below this line is a fence, not a judgement: the sentence IS on the
      // page, it IS contradicted, and this door is choosing to keep it. That is the
      // ambiguous case the ruling names, so it is reported rather than swallowed.
      if (row.protected) return { row, withdrawnBy, units, retained: "curated or hand-written" as const };
      const heldUnit = units.find((u) => held.has(normalizeForDedupe(u)));
      if (heldUnit) return { row, withdrawnBy, units, retained: "another live finding wrote it" as const };
      return { row, withdrawnBy, units, retained: null };
    })
    .filter((hit): hit is JudgedBaselineRow => hit !== null);
  const blocked = retired.filter((hit) => hit.retained !== null).map((hit) => ({
    sentence: hit.units.join(" "),
    // The banner prints this as the bold label, so it names the clinical slot at issue
    // rather than a vocabulary token the radiologist has never seen.
    slot: `${hit.row.observation?.level || hit.row.observation?.region || "this exam"} · ${hit.row.observation?.concept ?? "finding"}`,
    reason: hit.retained as string,
  }));
  const withdrawn = retired.filter((hit) => hit.retained === null);
  if (withdrawn.length === 0) return { ...keep(), retained: blocked };
  const gone = new Set(withdrawn.flatMap((hit) => hit.units.map((u) => normalizeForDedupe(u))));
  const incoming = opts.incoming
    .split(/\r?\n/)
    .map((line) => {
      const sentences = splitToSentences(line);
      if (sentences.length === 0) return line;
      const survivors = sentences.filter((s) => !gone.has(normalizeForDedupe(s)));
      if (survivors.length === sentences.length) return line;
      if (survivors.length === 0) return "";
      const indent = line.slice(0, line.length - line.trimStart().length);
      return indent + survivors.join(" ");
    })
    .join("\n");
  return {
    incoming,
    withheld: withdrawn.flatMap((hit) => hit.units),
    // The suspension shape `removeObservation` restores from.
    suspended: withdrawn.map((hit) => ({
      ...hit.row,
      withdrawnBy: hit.withdrawnBy,
      stale: true as const,
      lastRendered: { ...(hit.row.lastRendered ?? hit.row.templates), findings: "", impression: "" },
    })),
    retained: blocked,
  };
}

/**
 * The two-format merge door's view of the same decision: the pair's own baseline slots,
 * then the withdrawal above. Read by `applyMergedResult` AND by the Merge Preview, so the
 * sentence struck through on screen is the sentence that never reaches the page.
 *
 * It runs the report's own abnormality verdict internally, exactly as the Impression guard
 * does, because a preview and an Apply that each passed their own copy of that boolean are
 * two decisions wearing one name.
 */
export function mergedFindingsWithdrawal(opts: {
  merged: string;
  formats: readonly ReportFormat[];
  region: string;
  livePatches: readonly AppliedPathologyPatch[];
  fields: { findings: string; impression: string };
}): NormalWithdrawal {
  const rows = opts.formats.flatMap((f) => materializeFormatBaseline(f, opts.region || f.bodyPart).map((p) => ({
    id: p.id,
    observation: p.observation,
    templates: p.templates,
    lastRendered: p.lastRendered,
    protected: p.protected,
    ownership: ownershipFromObservation(p.observation),
    source: p.source,
    replacedBaseline: p.replacedBaseline,
  })));
  return withdrawSupersededNormals({
    incoming: opts.merged,
    baselineRows: rows,
    livePatches: opts.livePatches,
    assertsAbnormality: reportAssertsAbnormality(opts.livePatches, opts.fields),
  });
}

/**
 * Record the retirement ON the observation that caused it.
 *
 * A deselection restores what the removed observation declares — `replacedBaseline`
 * plus the canonical claim set — and `removeLedgerObservation` then filters the result
 * against the observations that are STILL selected. That is the shipped mechanism for
 * "bring the normal back when the finding goes away", and it is keyed on the abnormal
 * row, not on the door that withdrew the sentence. A whole-report door that withheld a
 * normal without writing this down leaves a suspended row whose prose never returns
 * (measured: withdraw at the merge door, deselect the herniation, the L4-L5 normal came
 * back as a live ledger row with no text on the page). So the door says, on the
 * observation's own record, which sentences it withdrew for that observation's sake.
 */
export function claimRetiredBaselines<T extends {
  id: string;
  stale?: boolean;
  replacedBaseline?: { findings: string[]; impression: string[] };
}>(patches: readonly T[], suspended: readonly SuspendedNormalRow[]): T[] {
  if (suspended.length === 0) return [...patches];
  return patches.map((p) => {
    // A stale row's own contribution is not on the page, so it is not standing behind
    // anything and must not become the reason a normal comes back.
    if (p.stale) return p;
    const sentences = suspended
      .filter((row) => row.withdrawnBy.includes(p.id))
      .flatMap((row) => rowUnits(row));
    if (sentences.length === 0) return p;
    return {
      ...p,
      replacedBaseline: {
        findings: [...new Set([...(p.replacedBaseline?.findings ?? []), ...sentences])],
        impression: [...(p.replacedBaseline?.impression ?? [])],
      },
    };
  });
}

/**
 * Arm the canvas review banner for the contradicted normals a door had to KEEP, without
 * discarding warnings the click door already armed. Names the sentence, the slot and the
 * reason — the ruling's own remedy for ambiguous ownership is that he reads it, not that
 * the system decides for him.
 */
export function retainedNormalReviewWarnings(
  prior: readonly { sentence: string; token: string; hint: string }[],
  retained: readonly { sentence: string; slot: string; reason: string }[],
): { sentence: string; token: string; hint: string }[] {
  if (retained.length === 0) return [...prior];
  // One sentence gets one line, keyed on the sentence alone. Two things make the token
  // useless as part of the key: the sibling rule and this rule name the same clash under
  // different token spellings ("midline" vs "this exam · midline"), and a warning this
  // rule already armed is stored with its own " — kept, …" tail, so keying on the stored
  // string let the Generate door append a second identical line under the click door's.
  // Measured on the Aneurysm → Glioma recurrence pair, where both doors are right about
  // the same parenchyma normal.
  const bare = (s: string) => {
    const cut = s.indexOf(" — kept, ");
    return cut < 0 ? s : s.slice(0, cut);
  };
  const keyOf = (sentence: string) => normalizeForDedupe(bare(sentence));
  const named = new Set(prior.map((w) => keyOf(w.sentence)));
  const out = [...prior];
  for (const r of retained) {
    if (named.has(keyOf(r.sentence))) continue;
    named.add(keyOf(r.sentence));
    out.push({
      token: r.slot,
      sentence: `${r.sentence} — kept, ${r.reason}.`,
      hint: CONTRADICTED_NORMAL_RETAINED_HINT,
    });
  }
  return out;
}

/**
 * One sentence of this examination's approved normal, as the format's manifest carries
 * it. Structural, so a door can pass `baselineManifest.observations` straight in.
 */
export type ScaffoldNormalRow = {
  field: string;
  concept: string;
  conflictGroup?: string;
  anatomicalSection?: string;
  level?: string;
  renderedText: string;
};

/**
 * A vertebra, a root or a sacral segment named as a bare number.
 *
 * `extractLevel` resolves disc spaces ("C5-C6", "L4 L5", "L4L5") and says nothing
 * about "C6", so a sentence pinned to one site the parser cannot resolve must not be
 * read as a claim about every site. See `proseContradictedBaselines`.
 */
const UNPARSED_SITE_RE = /\b[CcTtLlSs]\s?\d{1,2}\b/;

/** Is `generic` nothing but a word inside a more specific claim the same statement makes? */
function subsumedIn(generic: string, asserted: readonly string[]): boolean {
  const genericTokens = canonicalConceptTokens(generic);
  return asserted.some((other) => {
    if (other === generic) return false;
    return canonicalConceptTokens(other).some((specific) => {
      const words = specific.split(/\s+/).filter(Boolean);
      return genericTokens.some((g) => {
        const run = g.split(/\s+/).filter(Boolean);
        if (run.length === 0 || run.length >= words.length) return false;
        return words.some((_, i) => run.every((w, j) => words[i + j] === w));
      });
    });
  });
}

/**
 * Which claim this statement makes about the anatomy the normal sentence speaks for.
 * `null` is the answer for a statement that says nothing about that slot.
 *
 * Two arms only, because those are the two the click door has:
 *  - the statement names the slot's own anatomy ("hemorrhage" against the hemorrhage
 *    normal), bounded to that slot's region — an unbounded scan makes the attribution
 *    region-blind, so a shared word ("effusion", "edema", "fracture") would reach any
 *    normal the caller happens to pass in. Measured against the shipped catalogue, no
 *    box sentence is caught by that fence today (removing the host argument changes no
 *    retirement across 201 box sentences, tmp/p02/census-m4.tsv vs census-branch2.tsv);
 *    it stays because `conceptsAssertedIn` takes a host precisely to answer this question;
 *  - or it names a concept whose `GLOBAL_NORMAL_SUPERSESSION` entry covers the slot,
 *    the curated contract for whole-examination normals ("fazekas" against "Brain
 *    parenchyma shows normal signal intensity…", which never spells "parenchyma").
 *
 * The second arm asks one more question the click door gets for free from its tile:
 * that the contract-bearing concept is the statement's OWN claim and not a word inside
 * a more specific one. `GLOBAL_NORMAL_SUPERSESSION` deliberately has no key for the
 * extra-axial collections, and "subdural hematoma" contains the alias "hematoma", so a
 * scan that treated every attributed concept as declared re-imported `hemorrhage` and
 * deleted the parenchyma normal of a patient whose brain tissue is normal. Measured:
 * without this fence the typed door retires the parenchyma normal for three boxes the
 * shipped catalogue ships — Subdural hematoma, Epidural hematoma and Subarachnoid
 * hemorrhage — and the clicked versions of all three leave it standing
 * (tmp/p02/census-m1.tsv vs census-branch2.tsv, 201 box sentences through the real store).
 */
function conceptClaimedFor(line: string, normalConcept: string): string | null {
  const asserted = conceptsAssertedIn(line, normalConcept);
  if (asserted.includes(normalConcept)) return normalConcept;
  for (const c of asserted) {
    if (!globalNormalsSupersededBy(c).includes(normalConcept)) continue;
    if (subsumedIn(c, asserted)) continue;
    return c;
  }
  return null;
}

/**
 * The click door's own judge, fed from a sentence instead of from a tile.
 *
 * Laterality comes from the sentence because the shipped judge refuses a normal pinned
 * to the opposite side. Passing it empty threw that refusal away: it was first measured on
 * the pelvis format, where "Moderate effusion in the right hip joint." deleted "Left hip
 * joint is normally aligned…", and it is pinned below on a concept the canon does resolve
 * (a right-frontal haemorrhage leaves the left-frontal normal standing). No anatomical
 * section and no baseline contract are supplied: those are the tile's declared facts, and
 * inventing them for prose would be a claim about the author's intent that this door
 * cannot make.
 */
function proseFalsifiesNormal(line: string, concept: string, normalText: string): boolean {
  return prepareNormalSupersession({
    concept,
    level: extractLevel(line),
    laterality: lateralityMentionedInSentence(line),
    anatomicalSection: "",
    baselineReplaces: "",
    ownText: line,
  })(normalText);
}

/**
 * Which of this examination's approved normals the radiologist's OWN sentences falsify.
 *
 * Every door except this one asks a structured question: which slot does the clicked
 * box own, and does that slot's normal still say it is normal? A dictated or typed
 * sentence is not a ledger row, so it has no slot, and the whole-report door therefore
 * refuses to judge it — `abnormalSlotOwners` needs `hasStructuredOwnership`. What the
 * Generate path did instead was ask one narrow question of free text: `which disc level
 * does this name?` (professionalReport.ts `levelsContradictedByUnexplainedLines`). That
 * is exactly right for a spine and useless inside the skull, where nothing carries a
 * level: measured on the Oct 4 MRI Brain trial, typing the small-vessel sentence and
 * pressing Generate left "Brain parenchyma shows normal signal intensity with preserved
 * grey-white differentiation." standing above the finding that contradicts it, while
 * clicking the shipped Fazekas box retired the same sentence. One report, both
 * statements, and the difference was only how the words got there.
 *
 * This is the same decision made with the rule the rest of the product already uses —
 * no vocabulary of its own. Each abnormal sentence is attributed through
 * `conceptsAssertedIn`, the oracle the catalogue tests measure against, and the claimed
 * concept is run through `prepareNormalSupersession`, the click door's judge extracted.
 * So a sentence retires only what the click door would retire for the same clinical
 * statement, at whole-sentence granularity, and nothing else.
 */
export function proseContradictedBaselines(
  rows: readonly ScaffoldNormalRow[],
  lines: readonly string[],
): Set<string> {
  const claims = lines.filter((l) => assertsAbnormality(l));
  const out = new Set<string>();
  if (claims.length === 0) return out;
  for (const row of rows) {
    if (row.field !== "findings") continue;
    const text = row.renderedText.trim();
    if (!text) continue;
    const rowLevel = (row.level ?? "").trim();
    for (const line of claims) {
      const level = extractLevel(line);
      // A sentence about "C6" names a site this parser cannot resolve, so it cannot be
      // attributed to any level's normal at all — including C6's own. Failing closed
      // leaves the report holding both statements, which is the defect's lesser form and
      // strictly better than deleting the normal of a level nobody described. Measured:
      // "Nerve root compression C6" retired the root normals of all six disc spaces.
      if (rowLevel !== "" && level === "" && UNPARSED_SITE_RE.test(line)) continue;
      const claimed = conceptClaimedFor(line, row.concept);
      if (!claimed) continue;
      if (proseFalsifiesNormal(line, claimed, text)) {
        out.add(row.renderedText);
        break;
      }
    }
  }
  return out;
}

/**
 * The normal statements on this page that a normal-falsifying sentence also on this page
 * contradicts — whatever their source, and whether or not any door could remove them.
 *
 * `withdrawSupersededNormals`'s own rule is that what a door cannot prove it owns, it
 * keeps and NAMES. This is that half for free text: two claims that cannot both be true
 * stay exactly where they are, and the canvas review banner says so.
 *
 * There is deliberately no exemption for wording the examination's approved format owns.
 * Retiring a scaffold normal is a two-step act: this engine judges the contradiction, then
 * asks the ledger to remove the sentence, and the second step can fail for reasons the
 * first cannot see — the row has no applied patch to remove, or the radiologist wrote the
 * same sentence himself so the ledger fence protects it. An exemption keyed on the manifest
 * would then swear the contradiction was resolved while the page still carried both
 * statements, which is the silent outcome this whole rule exists to prevent. The ordering
 * is what makes the exemption unnecessary: callers run this AFTER the removal, so a normal
 * that was reconciled is no longer on the page to be named.
 *
 * A hand-written normal has no manifest row to name its slot, so the slot is read off
 * the sentence itself with `conceptsNamedInText`, and the same two-arm claim test
 * `proseContradictedBaselines` uses decides whether the abnormal sentence falsifies it.
 * One rule, two directions: a normal this door may delete is never also reported as
 * kept, and a normal it may not delete is never silently deleted.
 */
export function unreconcilableNormalSentences(
  findingsText: string,
  scaffoldRows: readonly ScaffoldNormalRow[],
): { sentence: string; slot: string; reason: string }[] {
  const sentences = splitToSentences(findingsText);
  const normals = sentences.filter(assertsNormalStatement);
  const claims = sentences.filter(assertsAbnormality);
  if (normals.length === 0 || claims.length === 0) return [];
  const scaffold = new Map<string, ScaffoldNormalRow>();
  for (const row of scaffoldRows) {
    if (row.field !== "findings") continue;
    const key = normalizeForDedupe(row.renderedText);
    if (!scaffold.has(key)) scaffold.set(key, row);
  }
  const out: { sentence: string; slot: string; reason: string }[] = [];
  for (const normal of normals) {
    const owned = scaffold.get(normalizeForDedupe(normal));
    const slots = owned ? [owned.concept] : conceptsNamedInText(normal);
    if (slots.length === 0) continue;
    const normalLevel = extractLevel(normal);
    outer: for (const line of claims) {
      if (normalLevel !== "" && extractLevel(line) === "" && UNPARSED_SITE_RE.test(line)) continue;
      for (const slot of slots) {
        const claimed = conceptClaimedFor(line, slot);
        if (!claimed) continue;
        if (proseFalsifiesNormal(line, claimed, normal)) {
          out.push(owned
            ? {
                sentence: normal,
                slot: `${(owned.level ?? "").trim() || "this exam"} · ${owned.concept}`,
                reason: "it is this examination's approved normal, and this door could not remove it",
              }
            : {
                sentence: normal,
                slot: "your own wording",
                reason: "you wrote it and no approved format row owns this wording",
              });
          break outer;
        }
      }
    }
  }
  return out;
}

/**
 * The approved normals THIS press falsifies and the page still prints.
 *
 * `unreconcilableNormalSentences` judges the whole finished page, which is right for a
 * door that composes a whole report and wrong for a door that writes one sentence: run
 * on every click it would arm its banner for a contradiction two earlier presses left
 * behind, and the radiologist would read the warning as noise about a tile he has not
 * touched. So the click door asks the narrower question — of the sentences this press
 * just wrote, which falsify a normal that is still on the page afterwards — and that is
 * intersection of two rules already shipped and already measured: `proseContradictedBaselines`
 * (what this prose retires) and `unreconcilableNormalSentences` (what is still printed and
 * still contradicted). A normal this click did retire has left the page, so it cannot be
 * named twice; a normal this click falsifies and could not remove is named whether the
 * reason was a box with no concept, a fence around his own typed wording, or no applied
 * row to delete.
 *
 * Overlap with the ledger's sibling rule is expected and handled at the door, not here:
 * `detectUnownedSiblingConflicts` matches a page sentence only when it carries an explicit
 * negation and shares a distinctive word with the pressed text, so it names
 * "No midline shift is seen." and cannot see "…are normal in size and configuration." at
 * all. This rule is keyed on the canon's concept, so it reaches the second while doubling
 * the first — the caller drops a sentence the sibling line already carries.
 */
export function pressKeptContradictedNormals(
  scaffoldRows: readonly ScaffoldNormalRow[],
  pressedText: string,
  findingsAfter: string,
): { sentence: string; slot: string; reason: string }[] {
  const falsified = proseContradictedBaselines(scaffoldRows, splitToSentences(pressedText));
  if (falsified.size === 0) return [];
  return unreconcilableNormalSentences(findingsAfter, scaffoldRows)
    .filter((w) => falsified.has(w.sentence));
}

/**
 * A clicked normal is a claim to test, not a claim to insert (owner ruling, 2026-10-19:
 * "a normal tile must not reintroduce a statement that contradicts an active abnormal
 * observation").
 *
 * The click door has always tested the page against the INCOMING claim — that is how an
 * abnormal clicked second retires the normal that is already there. It never tested the
 * reverse direction, so the same two tiles resolved differently by click order: normal
 * then abnormal retired the normal; abnormal then normal re-added it beside itself. The
 * click-order census pinned exactly seven such cross-group pairs
 * (quickSelectClickOrderCensus.test.ts, 2026-10-16 measurement), all of them a baseline
 * normal clicked LAST re-adding its sentence next to an abnormal already on the page.
 *
 * This is the reverse-direction half, and it reuses the SAME rule the retirement half
 * uses — `abnormalSlotOwners` + `prepareNormalSupersession`, the click door's own judge
 * extracted for the whole-report doors — so the two directions cannot drift. A sentence
 * of the incoming claim that a live abnormal observation already owns is withheld from
 * the prose; the sentences it does not own survive, because half a claim is not this
 * system's to delete.
 *
 * The gate is the claim's own character, not its source: only a claim that asserts no
 * abnormality is a normal claim. An abnormal tile that carries a normal clause inside
 * its own finding ("...No midline shift.") keeps the T1/T2 contract — printed and named
 * on the review banner, never silently deleted — because that clause travels with a
 * finding the radiologist clicked, and suppressing it would delete part of a finding.
 */
export type WithheldIncomingNormal = {
  perSentence: Array<{
    sentence: string;
    field: "findings" | "impression";
    ownerIds: string[];
  }>;
};

export function withheldIncomingNormalSentences(opts: {
  incoming: Pick<PathologyIncoming, "findings" | "impression" | "technique" | "recommendation">;
  livePatches: readonly AppliedPathologyPatch[];
}): WithheldIncomingNormal | null {
  // Only an observation that itself asserts an abnormality can contradict a
  // normal claim. `abnormalSlotOwners` admits every structured live row that is
  // not a baseline or the system normal, and the screening regions write their
  // normals as role "screening" — so without this fence the CERVICAL copy of a
  // shared normal sentence sat as judge over the DORSAL rebuild's identical
  // wording and had it "contradicted" by itself (measured: screeningLedgerSync,
  // "leaves another region's sentences alone when one region is rebuilt", where
  // the dorsal rebuild deleted the cervical disc-herniation denial). A row whose
  // own claim asserts no abnormality is a normal claim, not a judge; the same-slot
  // machinery already decides what identical wording in one slot does.
  const owners = abnormalSlotOwners(opts.livePatches)
    .filter((o) => {
      const claim = (o.ownText ?? "").trim();
      if (!claim) return false;
      // Per sentence, not per row: the whole-string classifier accumulates cues
      // across sentence boundaries (measured: "The ventricular system is dilated,
      // consistent with hydrocephalus. No midline shift." reads as a normal claim
      // as one string, and the Hydrocephalus row lost its seat as judge). A row
      // is an abnormal claim when any sentence of its own wording asserts a
      // finding; a row whose every sentence is a normal statement is a normal
      // claim, not a judge.
      return splitToSentences(claim).some((s) => assertsAbnormality(s));
    });
  if (owners.length === 0) return null;
  const judges = owners.map((o) => ({ id: o.id, judge: prepareNormalSupersession(o) }));
  const perSentence: WithheldIncomingNormal["perSentence"] = [];
  let assertsFinding = false;
  for (const field of ["findings", "impression"] as const) {
    for (const sentence of splitToSentences(opts.incoming[field] ?? "")) {
      if (!normalizeForDedupe(sentence)) continue;
      // Abnormality is read per SENTENCE, not across the whole claim: the whole-string
      // classifier accumulates cues across sentence boundaries, so "No evidence of
      // acute infarct, hemorrhage, or mass lesion." — the second sentence of the
      // Normal brain parenchyma tile — read as an assertion once it sat beside the
      // first, and the gate refused the very tiles it exists for. One sentence at a
      // time, the denial is inside the sentence and the verdict is the judge's.
      // Two tests, in this order, decide what a sentence is:
      //
      //  1. POSITIVELY asserts a finding (`positivelyAssertsAbnormality` — a cue
      //     word that survives its own negation). Any such sentence makes the
      //     whole claim a finding claim, exempt from withholding: that is the
      //     T1/T2 contract, an abnormal tile carrying a normal clause keeps the
      //     clause, printed and named.
      //
      //  2. POSITIVELY states normality (`assertsNormalStatement` — a normal
      //     predicate or a leading denial). Only these are normal claims a judge
      //     may retire.
      //
      //  Test 2 is NOT "test 1 answered false". `assertsAbnormality` also answers
      //  false for a finding whose own cue a trailing clause denies — "Disc bulge
      //  at L4-L5 without nerve root compression." asserts the bulge and denies
      //  the root — and reading that as a suppressible normal let a live sibling
      //  in the same slot withhold the box's only sentence: the click returned
      //  "applied", the chip lit, the ledger held the row, and the page never
      //  carried the finding.
      //
      //  The gap between the two is deliberate: a sentence that names no cue and
      //  no normal word — an action line like "Immediate stroke team notification
      //  advised." — is the conservative fallback's "unrecognised, treat as a
      //  finding", which is right for deletion callers and means NEITHER a
      //  finding claim NOR a suppressible normal here (measured: the CT infarct +
      //  Stroke team undeclared pair, which must coexist, undeclaredPairPreservation).
      //  And a normal word the lists do not carry ("Bilateral breast parenchyma
      //  is symmetric.") also lands there: kept, and its owned sibling sentence
      //  still retires (measured: MG Normal breast beside a selected spiculated
      //  mass).
      if (positivelyAssertsAbnormality(sentence)) {
        assertsFinding = true;
        continue;
      }
      if (!assertsNormalStatement(sentence)) continue;
      const ownerIds = judges.filter((j) => j.judge(sentence)).map((j) => j.id);
      if (ownerIds.length > 0) perSentence.push({ sentence, field, ownerIds });
    }
  }
  // A claim that asserts a finding is a finding: its normal clauses travel with it,
  // printed and named on the review banner (siblingContradiction T1/T2), because
  // suppressing them would delete part of what the radiologist clicked.
  if (assertsFinding) return null;
  return perSentence.length > 0 ? { perSentence } : null;
}

/** The incoming claim with its withheld sentences removed; untouched fields pass through. */
export function filterWithheldFromIncoming(
  incoming: PathologyIncoming,
  withheld: WithheldIncomingNormal,
): PathologyIncoming {
  const drop = (text: string | undefined, field: "findings" | "impression"): string | undefined => {
    const taken = withheld.perSentence
      .filter((w) => w.field === field)
      .map((w) => normalizeForDedupe(w.sentence));
    if (!text || taken.length === 0) return text;
    const kept = splitToSentences(text).filter((s) => !taken.includes(normalizeForDedupe(s)));
    if (kept.length === 0) return "";
    return kept.join("\n");
  };
  return {
    ...incoming,
    findings: drop(incoming.findings, "findings"),
    impression: drop(incoming.impression, "impression"),
  };
}

/**
 * Where a withheld claim's surviving sentences go: right after the contribution of the
 * abnormal observation that retired the rest. That is where the other click order puts
 * them — the normal's sentence was replaced in place by the abnormal, so the survivor
 * sits in the anatomical slot the two tiles share — so anchoring there is what makes the
 * two orders print the same page, not merely the same sentences in a different order.
 * Falls back to `undefined` (generic merge) when no owner contribution is on the page.
 */
export function anchorContributionForWithheld(
  patches: readonly AppliedPathologyPatch[],
  withheld: WithheldIncomingNormal,
  findingsText: string,
): string | undefined {
  const ownerOrder: string[] = [];
  for (const w of withheld.perSentence) {
    for (const id of w.ownerIds) if (!ownerOrder.includes(id)) ownerOrder.push(id);
  }
  for (const id of ownerOrder) {
    const row = patches.find((p) => p.id === id);
    if (!row || row.stale) continue;
    const contribution = (row.lastRendered?.findings ?? row.templates?.findings ?? "").trim();
    if (contribution && contributionPresent(findingsText, contribution)) return contribution;
  }
  return undefined;
}

/**
 * The placement anchor for an ABNORMAL claim whose in-place replacement slot is
 * gone because a live sibling already retired the same baseline it contradicts.
 *
 * Two tiles can declare one baseline sentence without sharing a conflict group —
 * measured on the shipped brain catalogue: "Fazekas 1", "Lacunar infarcts" and
 * "Cerebral edema" all retire "Brain parenchyma shows normal signal intensity."
 * The first click replaces that sentence in place, so its finding prints at the
 * top of the Findings; the second click finds no slot to take over and the
 * generic merge appended its finding at the END of the report — one click order
 * with the finding leading, the other with it trailing eleven normals
 * (census 2026-10-19, the two 11-line sequence-only pairs).
 *
 * The anchor is the sibling that owns the shared slot: the live row whose
 * retirement record (replacedBaseline) carries a sentence THIS claim's own
 * judge — the same prepareNormalSupersession judge that will retire it in the
 * overlay — contradicts. Placing the incoming right after that sibling's
 * contribution is the position the other click order produces, so both orders
 * print the two findings together at the top of the page in click order, the
 * same benign swap the census already tolerates everywhere else.
 */
export function anchorAfterRetiredBaselineOwner(
  patches: readonly AppliedPathologyPatch[],
  incoming: { findings?: string; impression?: string },
  ownership: {
    concept?: string | null;
    level?: string | null;
    laterality?: string | null;
    anatomicalSection?: string | null;
    baselineReplaces?: string | null;
  },
  findingsText: string,
): string | undefined {
  const ownText = `${incoming.findings ?? ""} ${incoming.impression ?? ""}`.trim();
  if (!ownText) return undefined;
  const judge = prepareNormalSupersession({
    concept: ownership.concept ?? "",
    level: ownership.level ?? "",
    laterality: ownership.laterality ?? "",
    anatomicalSection: ownership.anatomicalSection ?? "",
    baselineReplaces: ownership.baselineReplaces ?? "",
    ownText,
  });
  for (const p of patches) {
    if (p.stale || p.observation?.role === "baseline") continue;
    const retired = p.replacedBaseline?.findings ?? [];
    const sharesSlot = retired.some((sentence) => sentence.trim() && judge(sentence.trim()));
    if (!sharesSlot) continue;
    const contribution = (p.lastRendered?.findings ?? p.templates?.findings ?? "").trim();
    if (contribution && contributionPresent(findingsText, contribution)) return contribution;
  }
  return undefined;
}

/**
 * Record a withheld sentence ON the observation that owns it — the same contract
 * `claimRetiredBaselines` writes for whole-report withdrawals, so `removeObservation`
 * (deselect) and the Mode A replay restore the normal with the one shipped mechanism.
 * Without this, deselecting the abnormal would leave the normal silent: its row is on
 * the ledger, but nothing says the abnormal retired its words.
 */
export function claimWithheldIncomingNormals<T extends {
  id: string;
  stale?: boolean;
  replacedBaseline?: { findings: string[]; impression: string[] };
}>(patches: readonly T[], withheld: WithheldIncomingNormal): T[] {
  if (withheld.perSentence.length === 0) return [...patches];
  const byOwner = new Map<string, { findings: string[]; impression: string[] }>();
  for (const w of withheld.perSentence) {
    for (const id of w.ownerIds) {
      const slot = byOwner.get(id) ?? { findings: [], impression: [] };
      slot[w.field].push(w.sentence);
      byOwner.set(id, slot);
    }
  }
  return patches.map((p) => {
    // A stale row's own contribution is not on the page, so it is not standing behind
    // anything and must not become the reason a normal comes back.
    if (p.stale) return p;
    const claim = byOwner.get(p.id);
    if (!claim) return p;
    return {
      ...p,
      replacedBaseline: {
        findings: [...new Set([...(p.replacedBaseline?.findings ?? []), ...claim.findings])],
        impression: [...new Set([...(p.replacedBaseline?.impression ?? []), ...claim.impression])],
      },
    };
  });
}
