// text/houseFormat.ts — CARE's printed report format, read on the finished draft.
//
// WHY THIS READS THE DRAFT RATHER THAN THE WRITE SIDE. Everything else in this
// package looks at what a reporter MEANT (a level, a side, a measurement). This
// module looks at the page: text that arrives in a section it does not belong to,
// markup that will reach the paper as characters, headings for sections CARE does
// not print, and identity details typed into the body. None of it is a clinical
// error, and all of it lands on a signed document — an AI draft accepted into
// Findings with its own "IMPRESSION:" heading still prints, and a referrer reads
// the paper, not the editor.
//
// WHAT THE PRINTED SURFACES ACTUALLY RENDER — the whole basis for Q125, measured
// off the two renderers rather than assumed:
//   • `api-server/src/lib/reportPresentation.ts`, the live print body, the
//     browser's `reportPdfGenerator.ts` and the screen preview all fold the same
//     two marks through `text/inlineEmphasis.ts`: `/\*\*([^*]+)\*\*|__([^_]+)__/g`,
//     where `**` is bold and `__` is UNDERLINE. Nothing else is honoured: there is
//     no code span, no link, no italic, and the pass is not re-run over what it
//     just produced, so `**__X__**` becomes `<strong>__X__</strong>` — bold text
//     with visible underscores.
//   • Only FINDINGS is parsed as a document (`diagnostic-erp/src/lib/
//     findingsDocument.ts`, consumed at `radiologyReportPreviewHtml.ts:251` and
//     `reportPdfGenerator.ts:448`). It understands `#`–`###`, a line that is
//     exactly `Label:` and `|` tables. Every other section is drawn as prose, so
//     a `##` in Technique prints a `#`-pair, and so does a `####` in Findings —
//     `HEADING_MD` is `/^#{1,3}\s*(.+?)\s*#*\s*$/`, which keeps the fourth `#`
//     inside the heading text.
//   • `normalizeImpressionBullet` strips a typed `1.`, `-`, `•` or `*` list
//     marker because the impression box is a textarea and every surface re-adds
//     its own. A typed list marker is therefore never a leak, and no rule here
//     flags one.
//
// Deliberately NOT flagged, because both renderers handle it and CARE's own house
// format asks for it: `**bold**`, `__underlined__` and `**__both__**`. The nested
// form prints as bold with stray underscores today — that is a defect in the
// renderers, not in the report, and marking up every heading the clinic asks for
// would train a radiologist to ignore this panel.
//
// THE MEASURED FALSE-POSITIVE FLOOR IS ZERO. Every pattern below was run over 316
// report-body values (29,003 characters) taken from the ten-examination golden
// corpus, the shipped Quick Select tiles, `radiologyMasterTemplates.ts` and
// `radiologyReportingDefaults.ts` — the prose CARE actually prints. No pattern
// matched once outside a synthetic control text written to arm it, and the harness
// asserts that control arms all of them, so a pattern that could never fire was
// caught rather than shipped. The durable version of that measurement is
// `clinicalGolden/houseFormatCorpus.test.ts`, which runs these rules over every
// gold report in the corpus.
//
// WARN ONLY, like the rest of this tier. A format defect costs 5 points and says
// something; it never blocks a save. Autosave writes every 30 seconds and
// ARCHITECTURE.md §8.1 / the rule-authoring guide §9 reserve blocking for the
// owner.

import type { ReportProseFields } from "./placeholders";

export type HouseFormatRuleId = "Q125" | "Q126" | "Q127" | "Q128";

export interface HouseFormatIssue {
  ruleId: HouseFormatRuleId;
  /** The reporter-facing sentence. Also what the parity harness compares. */
  message: string;
}

interface PrintedField {
  key: keyof ReportProseFields;
  label: string;
  /** Only Findings reaches the page through `parseFindingsDocument`, so only
   *  there do `#`–`###` become a real heading instead of two printed characters. */
  parsedAsDocument: boolean;
  /** Clinical history legitimately quotes the referral, so the referrer's name
   *  and the outside-date line are read in the clinical sections only. */
  scanIdentity: boolean;
}

/** Scanned in this order, so a Findings problem is reported before an Impression one. */
const PRINTED_FIELDS: readonly PrintedField[] = [
  { key: "findings", label: "Findings", parsedAsDocument: true, scanIdentity: true },
  { key: "impression", label: "Impression", parsedAsDocument: false, scanIdentity: true },
  { key: "technique", label: "Technique", parsedAsDocument: false, scanIdentity: true },
  { key: "recommendation", label: "Recommendation", parsedAsDocument: false, scanIdentity: true },
  { key: "clinicalHistory", label: "Clinical history", parsedAsDocument: false, scanIdentity: false },
];

function fieldText(fields: ReportProseFields, key: keyof ReportProseFields): string {
  const value = fields[key];
  return Array.isArray(value) ? value.join("\n") : (value ?? "");
}

/** A match quoted back at a radiologist has to fit on one line. */
function clip(raw: string): string {
  const oneLine = raw.replace(/\s+/g, " ").trim();
  return oneLine.length > 48 ? `${oneLine.slice(0, 48).trimEnd()}…` : oneLine;
}

// ── Section-label reading, shared by Q126 and Q127 ──────────────────────────

/** `CLINICAL HISTORY` → `CLINICAL[ \t]+HISTORY`, so a wrapped heading still reads. */
function labelAlternation(labels: readonly string[]): string {
  return labels.map((l) => l.replace(/\s+/g, "[ \\t]+")).join("|");
}

/** A line that is nothing but the label — optional `**`/`__` emphasis, optional
 *  trailing colon. Decoration is allowed because that is exactly how a heading
 *  pasted out of another report arrives. */
function headingLinePattern(labels: readonly string[]): RegExp {
  return new RegExp(`^[ \\t*_\\-]*(?:\\*\\*|__)?[ \\t]*(${labelAlternation(labels)})[ \\t]*(?:\\*\\*|__)?[ \\t*:\\-]*$`, "gim");
}

/** A line that OPENS with the label followed by a colon — `IMPRESSION: Disc…`.
 *  The colon is required: without it, "Impression of the left kidney is normal"
 *  would read as a heading. */
function headingInlinePattern(labels: readonly string[]): RegExp {
  return new RegExp(`^[ \\t]*(?:\\*\\*|__)?[ \\t]*(${labelAlternation(labels)})[ \\t]*:[ \\t]*(?:\\*\\*|__)?[ \\t]*\\S`, "gim");
}

interface HeadingHit {
  label: string;
  index: number;
}

/**
 * Every section heading in a field, in the order they appear.
 *
 * A list rather than "the first one", because Q126 has to skip PAST a heading that
 * legitimately belongs to its own section. The first smoke run of this module
 * carried `**__FINDINGS__**` followed by a pasted `IMPRESSION:` in one Findings
 * box and reported nothing at all: the self-label matched first, answered "this
 * heading is where it belongs", and took the field's whole reading with it.
 */
function headingHits(text: string, labels: readonly string[]): HeadingHit[] {
  const hits: HeadingHit[] = [];
  for (const pattern of [headingLinePattern(labels), headingInlinePattern(labels)]) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      if (match[0] === "") {
        pattern.lastIndex += 1;
        continue;
      }
      const label = (match[1] ?? "").replace(/\s+/g, " ").toUpperCase();
      if (label) hits.push({ label, index: match.index });
    }
  }
  return hits.sort((a, b) => a.index - b.index);
}

// ── Q125 — markup the renderers do not understand ────────────────────────────

interface MarkupKind {
  label: string;
  pattern: RegExp;
}

const LEAKED_MARKUP: readonly MarkupKind[] = [
  { label: "a backtick", pattern: /`/ },
  { label: "a link written as [text](address)", pattern: /\[[^\]\n]{2,}\]\([^)\n]{1,}\)/ },
];

/** Any `#` heading in a section drawn as prose; `####` and deeper even in Findings,
 *  whose document parser stops at three. */
const HEADING_MARKUP_PROSE = /^[ \t]*#{1,6}[ \t]*\S/m;
const HEADING_MARKUP_DOCUMENT = /^[ \t]*#{4,}[ \t]*\S/m;

function markupWarning(field: PrintedField, text: string): string | null {
  for (const kind of LEAKED_MARKUP) {
    const hit = text.match(kind.pattern);
    if (hit) return `The ${field.label} text contains ${kind.label} ("${clip(hit[0])}") — the printed report shows those characters, not formatting.`;
  }
  const headings = field.parsedAsDocument ? HEADING_MARKUP_DOCUMENT : HEADING_MARKUP_PROSE;
  const atx = text.match(headings);
  if (atx) return `The ${field.label} text contains a heading marked with "#" ("${clip(atx[0])}") — the printed report shows those characters, not formatting.`;
  // An odd number of `**` markers leaves the last one standing on the page.
  const boldMarkers = (text.match(/\*\*/g) ?? []).length;
  if (boldMarkers > 0 && boldMarkers % 2 === 1) {
    return `The ${field.label} text has a "**" that is never closed — the printed report shows those characters, not formatting.`;
  }
  return null;
}

// ── Q126 — a section heading inside another section's text ───────────────────

/** The labels CARE's own format owns, each with the field it heads. */
const CARE_SECTION_LABELS: readonly { label: string; owner: keyof ReportProseFields }[] = [
  { label: "TECHNIQUE", owner: "technique" },
  { label: "FINDINGS", owner: "findings" },
  { label: "IMPRESSION", owner: "impression" },
  { label: "RECOMMENDATION", owner: "recommendation" },
  { label: "CLINICAL HISTORY", owner: "clinicalHistory" },
  { label: "HISTORY", owner: "clinicalHistory" },
];

const FOREIGN_HEADING_LABELS = CARE_SECTION_LABELS.map((s) => s.label);

function ownerOfLabel(label: string): keyof ReportProseFields | undefined {
  return CARE_SECTION_LABELS.find((s) => s.label === label)?.owner;
}

function foreignHeadingWarning(field: PrintedField, text: string): string | null {
  for (const hit of headingHits(text, FOREIGN_HEADING_LABELS)) {
    // A label that heads its own section stays unflagged: CARE's format asks for a
    // marked-up section title inside the section, and `findingsDocument.ts` prints
    // it as a heading.
    if (ownerOfLabel(hit.label) === field.key) continue;
    return `The ${field.label} text repeats the "${hit.label}" heading, which belongs to another section — the printed report shows that heading twice.`;
  }
  return null;
}

// ── Q127 — a heading CARE's printed format has no section for ────────────────

/**
 * Each label carries the field its content actually belongs in, so the sentence
 * can say what to do rather than only what is wrong. Where the heading is already
 * sitting in that field, "move it" would be nonsense and the truth is that the
 * heading is redundant — the section prints its own label.
 */
const UNFORMATTED_SECTIONS: readonly {
  label: string;
  owner: keyof ReportProseFields | null;
}[] = [
  { label: "CLINICAL INDICATION", owner: "clinicalHistory" },
  { label: "DIFFERENTIAL DIAGNOSIS", owner: "impression" },
  { label: "DISCUSSION", owner: "findings" },
  { label: "CONCLUSION", owner: "impression" },
  { label: "ADVICE", owner: "recommendation" },
  { label: "COMMENT", owner: null },
];

const UNFORMATTED_LABELS = UNFORMATTED_SECTIONS.map((s) => s.label);

function unformattedSectionWarning(field: PrintedField, text: string): string | null {
  const hit = headingHits(text, UNFORMATTED_LABELS)[0];
  if (!hit) return null;
  const entry = UNFORMATTED_SECTIONS.find((s) => s.label === hit.label);
  if (!entry) return null;
  const destination = PRINTED_FIELDS.find((f) => f.key === entry.owner);
  if (destination && destination.key === field.key) {
    return `The ${field.label} text opens a "${hit.label}" heading, which CARE's printed report does not carry — that section already prints its own label.`;
  }
  return `The ${field.label} text opens a "${hit.label}" section, which CARE's printed report does not carry${
    destination ? ` — that content belongs in the ${destination.label} section` : ""
  }.`;
}

// ── Q128 — identity and administrative detail typed into the body ────────────

interface IdentityKind {
  label: string;
  pattern: RegExp;
}

/** The header block already prints all of this. Typed into the body it prints a
 *  second time, and the second copy is the one nobody edits — which is how a
 *  report ends up naming a referrer the correction was applied to in Demography. */
const IDENTITY_PATTERNS: readonly IdentityKind[] = [
  { label: "the referring doctor", pattern: /\b(?:referred[ \t]+by|referring[ \t]+(?:doctor|consultant)|refd\.?[ \t]*by)\b(?:[ \t]*[:\-])?/i },
  { label: "an administrative number", pattern: /\b(?:reg(?:istration)?\.?[ \t]*no|UHID|OP[ \t]*no|IP[ \t]*no|accession[ \t]*no|mobile|phone[ \t]*(?:no|number)|sheet[ \t]*no)\s*[:#]/i },
  { label: "a doctor's name typed as a signature line", pattern: /^[ \t]*Dr\.?[ \t]+[A-Z][a-z]+[^\n]*/m },
  { label: "a date typed in the body", pattern: /^[ \t]*\d{1,2}[\s-]+[A-Za-z]{3,9}\.?[\s-]+\d{4}[ \t]*$/im },
];

function identityWarning(field: PrintedField, text: string): string | null {
  if (!field.scanIdentity) return null;
  for (const kind of IDENTITY_PATTERNS) {
    const hit = text.match(kind.pattern);
    if (hit) return `The ${field.label} text carries ${kind.label} ("${clip(hit[0])}") — the report header already prints that, so it does not belong in the body.`;
  }
  return null;
}

// ── The one entry point ─────────────────────────────────────────────────────

/** Rule order, and the one reading each rule makes of a field. */
const HOUSE_FORMAT_RULES: readonly { ruleId: HouseFormatRuleId; read: (field: PrintedField, text: string) => string | null }[] = [
  { ruleId: "Q125", read: markupWarning },
  { ruleId: "Q126", read: foreignHeadingWarning },
  { ruleId: "Q127", read: unformattedSectionWarning },
  { ruleId: "Q128", read: identityWarning },
];

/**
 * Every house-format issue in a report, in rule order and then field order.
 *
 * One message per rule, not per occurrence — the same reasoning Q106 uses: a
 * draft with four stray `#` in it is one formatting problem, and four deductions
 * would let a cosmetic issue outweigh a wrong spinal level in the score. Both
 * consumers call this rather than assembling sentences of their own, because the
 * shadow parity harness compares the two surfaces message-for-message.
 */
export function houseFormatIssues(fields: ReportProseFields): HouseFormatIssue[] {
  const scanned = PRINTED_FIELDS
    .map((field) => ({ field, text: fieldText(fields, field.key) }))
    .filter((f) => f.text.trim());
  const issues: HouseFormatIssue[] = [];
  for (const rule of HOUSE_FORMAT_RULES) {
    for (const { field, text } of scanned) {
      const message = rule.read(field, text);
      if (!message) continue;
      issues.push({ ruleId: rule.ruleId, message });
      break;
    }
  }
  return issues;
}

/** The sentences only — what `evaluateTextTier` emits and `validateReport` pushes. */
export function houseFormatWarnings(fields: ReportProseFields): string[] {
  return houseFormatIssues(fields).map((i) => i.message);
}
