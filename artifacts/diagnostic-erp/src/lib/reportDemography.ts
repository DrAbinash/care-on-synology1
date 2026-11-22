/**
 * reportDemography.ts — the ONE canonical report-demography model.
 *
 * Used by the Reporting Workspace header/editor, Preview/Word/PDF export,
 * and (after finalize) any shared report output. Do NOT fork per-surface
 * formatting: callers pass this object through and `buildDemographyHeaderHtml`
 * renders the single authoritative header block.
 *
 * Merge precedence (highest → lowest):
 *   1. Radiologist manual edit (workspace demography override)
 *   2. ERP / billing / patient-master values (queue row + patient record)
 *   3. DICOM worklist row / dicomMetadata (PatientAge, PatientSex, …)
 */

import { formatAgeForPrint, isPlausibleAgeYears, isSentinelDob, yearsFromDob } from "./age";
import { studyDateToISO } from "./dateRangePresets";
import { sanitizeDicomSex } from "@workspace/pathology";

export interface ReportDemography {
  patientName: string;
  /** Display-ready age string (e.g. "45 Yrs", "6 Mo"). Never blank when any source has age. */
  age: string;
  /** "M" | "F" | "O" (normalized) */
  sex: string;
  patientId: string;
  uhid: string;
  accessionNumber: string;
  studyDescription: string;
  /** Display-ready study date (dd/mm/yyyy for machine inputs — see
   *  `formatStudyDateForPrint`). Matches the server-rendered report headers
   *  so the workspace preview and the server PDF never disagree. */
  studyDate: string;
  referringDoctor: string;
  dateOfBirth: string;
}

/** Machine study-date forms (DICOM compact "20261022", ISO "2026-10-22") → the
 * display format every server-rendered report header already prints (dd/mm/yyyy).
 *
 * Parity rules, mirroring the server's reportPresentation.readStudyDate:
 *  - a typed dd/mm/yyyy passes through unchanged;
 *  - any other slashed value is refused rather than positionally guessed;
 *  - a calendar-invalid machine date (20261301) passes through unchanged;
 *  - free text with letters ("22 Oct 2026") is display text already — untouched.
 * Without this, the worklist detail's raw DICOM date printed as "DATE: 20261022"
 * on every client surface (demography card, preview pane, print popup, Word and
 * client PDF export) while the server-rendered PDF said "22/10/2026".
 */
export function formatStudyDateForPrint(raw: string | null | undefined): string {
  const s = String(raw ?? "").trim();
  if (!s) return s;
  // A slashed value is display text already — or an ambiguous order we refuse
  // to guess positionally (same rule the server's readStudyDate applies).
  if (s.includes("/")) return s;
  // Free text with letters ("22 Oct 2026") is display text already. The only
  // machine forms allowed through are digits, ISO dashes and DICOM time
  // separators, so "2026-10-22T15:30:00" still converts.
  if (/[^0-9T:.\-]/.test(s)) return s;
  const iso = studyDateToISO(s);
  if (!iso) return s;
  const [y, m, d] = iso.split("-");
  const [yy, mm, dd] = [Number(y), Number(m), Number(d)];
  if (yy < 1900 || yy > 2200 || mm < 1 || mm > 12 || dd < 1 || dd > 31) return s;
  const probe = new Date(yy, mm - 1, dd);
  if (probe.getFullYear() !== yy || probe.getMonth() !== mm - 1 || probe.getDate() !== dd) return s;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(dd)}/${pad(mm)}/${yy}`;
}

/** DICOM PatientAge tag value ("045Y", "006M", "012D", …) → display string. */
export function dicomAgeToDisplay(raw: string | null | undefined): string {
  const s = String(raw ?? "").trim().toUpperCase();
  const m = /^(\d+)\s*([YMD])$/.exec(s);
  if (!m) return "";
  const n = parseInt(m[1], 10);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (m[2] === "Y") return isPlausibleAgeYears(n) ? `${n} Yrs` : "";
  if (m[2] === "M") return `${n} Mo`;
  return `${n} D`;
}

/** DICOM PatientSex ("M"/"F"/"O"/"MALE"/…) → single-letter normalized. */
export function normalizeSex(raw: string | null | undefined): string {
  return sanitizeDicomSex(raw) ?? "";
}

type SourceBag = Record<string, unknown> | null | undefined;

function pick(...vals: Array<unknown>): string {
  for (const v of vals) {
    const s = String(v ?? "").trim();
    if (s) return s;
  }
  return "";
}

function firstNonEmptyAge(...vals: Array<unknown>): string {
  // Try parsing each value through dicomAgeToDisplay (handles "045Y" → "45 Yrs" etc.)
  for (const v of vals) {
    const raw = String(v ?? "").trim();
    if (!raw) continue;
    const parsed = dicomAgeToDisplay(raw);
    if (parsed) return parsed;
  }
  // Fallback: accept display ages ("34 Yrs", "6 Mo") and bare plausible year numbers
  for (const v of vals) {
    const s = String(v ?? "").trim();
    if (!s || s === "0" || /^0\s*(yrs?|years?|mo|months?|d|days?)?$/i.test(s)) continue;
    const display = s.match(/^(\d+)\s*(yrs?|years?|mo|months?|d|days?)$/i);
    if (display) {
      const n = Number(display[1]);
      const unit = display[2].toLowerCase();
      if (unit.startsWith("y")) {
        if (!isPlausibleAgeYears(n)) continue;
        return `${n} Yrs`;
      }
      if (unit.startsWith("m")) return `${n} Mo`;
      return `${n} D`;
    }
    const years = parseInt(s, 10);
    if (Number.isFinite(years) && !/[a-z]/i.test(s) && isPlausibleAgeYears(years)) {
      return `${years} Yrs`;
    }
  }
  return "";
}

const DEGREE_RE = /\b(md|mbbs|ms|mch|m\.ch|dnb|dm|frcr|frcs|frcp|mrcp|dmrd|fcps)\b/i;

/** MRI/billing sometimes type "DR.SANJAY KUMAR" into Acc No. instead of a work-id. */
export function accessionLooksLikeReferringDoctor(raw: string | null | undefined): boolean {
  const s = String(raw ?? "").trim();
  if (!s) return false;
  if (/^ACC[-_]/i.test(s)) return false;
  if (/^\d{4,}$/.test(s.replace(/[-\s]/g, ""))) return false;
  const spaced = s.replace(/\s+/g, " ");
  if (/^dr\.?\s*/i.test(spaced)) return true;
  if (/^dr[A-Z.]/i.test(s)) return true;
  const letters = (s.match(/[A-Za-z]/g) || []).length;
  const digits = (s.match(/\d/g) || []).length;
  const words = spaced.split(/[\s.^]+/).filter(Boolean);
  if (DEGREE_RE.test(s) && words.length >= 2 && digits <= 2 && letters >= 6) return true;
  return false;
}

function titleCaseName(raw: string): string {
  return raw
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => {
      if (/^[A-Z]\.?$/.test(w)) return w.toUpperCase();
      if (/^[A-Z]{2,4}$/.test(w)) return w;
      if (DEGREE_RE.test(w)) return w.toUpperCase().replace(/\.$/, "");
      return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
    })
    .join(" ");
}

/** True for PACS/self-referral placeholders that must never print as REF. BY. */
export function isJunkReferringDoctor(raw: string | null | undefined): boolean {
  const s = String(raw ?? "")
    .replace(/\^+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (!s) return true;
  // Strip leading Dr. for matching
  const body = s.replace(/^dr\.?\s*/i, "").trim();
  if (!body) return true;
  if (/^(self|walk[\s-]*in|na|n\/a|none|-|—|–|\.)$/i.test(body)) return true;
  // "SELF ONLINE", "SELF WB", "DR. SELF WB", "self referral", etc.
  if (/^self(\s|$|[-_/])/i.test(body)) return true;
  if (/\bself\b/.test(body) && /\b(online|wb|web|portal|app|referral)\b/.test(body)) return true;
  return false;
}

/** "DR.SANJAY KUMAR MD" → "Dr. Sanjay Kumar, MD" */
export function formatReferringDoctorDisplay(raw: string | null | undefined): string {
  const s = String(raw ?? "").replace(/\^+/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return "";
  if (isJunkReferringDoctor(s)) return "";

  let body = s;
  let hadDr = false;
  if (/^dr\.?\s+/i.test(body)) {
    hadDr = true;
    body = body.replace(/^dr\.?\s+/i, "").trim();
  } else if (/^dr\.?[A-Z]/i.test(body.replace(/\s+/g, ""))) {
    hadDr = true;
    body = body.replace(/^dr\.?/i, "").trim();
  }

  const tokens = body.split(/[\s,]+/).filter(Boolean);
  const degrees: string[] = [];
  const nameParts: string[] = [];
  for (const tok of tokens) {
    if (DEGREE_RE.test(tok.replace(/\./g, ""))) {
      const pretty = tok.replace(/\./g, "").toUpperCase();
      if (!degrees.includes(pretty)) degrees.push(pretty);
    } else if (!/^dr\.?$/i.test(tok)) {
      nameParts.push(tok);
    }
  }
  const core = titleCaseName(nameParts.join(" "));
  if (!core) return hadDr ? `Dr. ${s.replace(/^dr\.?\s*/i, "").trim()}` : s;
  const withDr = hadDr || /^dr/i.test(s) ? `Dr. ${core}` : core;
  return degrees.length ? `${withDr}, ${degrees.join(", ")}` : withDr;
}

/** Doctors-master name + degree for REF. BY, chips, and report headers. */
export function formatDoctorWithDegree(name: string, degree?: string | null): string {
  const formatted = formatReferringDoctorDisplay(name);
  const deg = String(degree ?? "").replace(/\s+/g, " ").trim();
  if (!deg || !formatted) return formatted;
  const hay = formatted.toLowerCase();
  if (hay.includes(deg.toLowerCase())) return formatted;
  const tokens = deg.split(/[\s,;/]+/).filter((t) => t.length > 1);
  if (tokens.length > 0 && tokens.every((t) => hay.includes(t.toLowerCase()))) return formatted;
  return `${formatted}, ${deg}`;
}

export function reconcileAccessionVsReferringDoctor(input: {
  accessionNumber?: string | null;
  referringDoctor?: string | null;
}): { accessionNumber: string; referringDoctor: string } {
  const accession = String(input.accessionNumber ?? "").trim();
  let referring = String(input.referringDoctor ?? "").trim();
  if (isJunkReferringDoctor(referring)) referring = "";
  if (!referring && accessionLooksLikeReferringDoctor(accession) && !isJunkReferringDoctor(accession)) {
    return { accessionNumber: "", referringDoctor: formatReferringDoctorDisplay(accession) };
  }
  if (referring) referring = formatReferringDoctorDisplay(referring);
  if (accessionLooksLikeReferringDoctor(accession)) {
    return { accessionNumber: "", referringDoctor: referring };
  }
  return { accessionNumber: accession, referringDoctor: referring };
}

function nameKey(raw: string): string {
  return raw.toLowerCase().replace(/^dr\.?\s*/i, "").replace(/[^a-z]/g, "");
}

/** Strip degree tokens so "Dr. Sanjay Kumar, MD" and "SANJAY KUMAR" share a key. */
function stripDegreeTokens(raw: string): string {
  return String(raw ?? "").replace(/\b(md|mbbs|ms|mch|m\.ch|dnb|dm|frcr|frcs|frcp|mrcp|dmrd|fcps)\b/gi, " ");
}

export type DoctorCatalogRow = { name: string; degree?: string | null };

/** Build catalog labels from Settings → Doctors (name + degree column). */
export function doctorCatalogLabels(
  doctors: DoctorCatalogRow[] | null | undefined,
): string[] {
  if (!doctors?.length) return [];
  return doctors
    .map((d) => formatDoctorWithDegree(d.name, d.degree))
    .filter((label) => label.length > 0);
}

/**
 * If a unique Settings → Doctors row matches, return that label (includes degree).
 * Prefer exact name-key match; only then allow unique prefix/contains matches.
 * Ambiguous matches leave the current string unchanged.
 */
export function enrichReferringDoctorFromCatalog(
  current: string,
  catalogNames: string[] | null | undefined,
): string {
  const cur = String(current ?? "").trim();
  if (!cur || !catalogNames?.length) return cur;
  const key = nameKey(stripDegreeTokens(cur));
  if (key.length < 3) return cur;

  const scored = catalogNames
    .map((n) => {
      const label = String(n ?? "").trim();
      if (!label) return null;
      const k = nameKey(stripDegreeTokens(label));
      if (!k) return null;
      let score = 0;
      if (k === key) score = 100;
      else if (k.startsWith(key) || key.startsWith(k)) score = 50;
      else if (k.includes(key) || key.includes(k)) score = 25;
      return score > 0 ? { label, score } : null;
    })
    .filter((x): x is { label: string; score: number } => x != null);

  // Catalog labels are already formatDoctorWithDegree(name, degree) — return
  // them as-is. Re-running formatReferringDoctorDisplay would treat words inside
  // the degree (e.g. "DM Neurology", "MD Radiodiagnosis") as name tokens and
  // drop/mangle the Settings → Doctors degree column.
  const exact = scored.filter((x) => x.score === 100);
  if (exact.length === 1) return exact[0]!.label;
  if (exact.length > 1) return cur;

  const strong = scored.filter((x) => x.score >= 50);
  if (strong.length === 1) return strong[0]!.label;

  // Unique contains-match: DICOM often appends specialty ("SHIVANGI NEUROLOGY")
  // while Settings → Doctors stores the short name + degree separately.
  const weak = scored.filter((x) => x.score >= 25);
  if (weak.length === 1) return weak[0]!.label;

  return cur;
}

/** Look up Settings → Doctors degree for a radiologist / doctor display name. */
export function resolveDoctorDegreeFromCatalog(
  name: string,
  doctors: DoctorCatalogRow[] | null | undefined,
): string {
  const key = nameKey(stripDegreeTokens(name));
  if (!key || key.length < 3 || !doctors?.length) return "";
  const matches = doctors.filter((d) => {
    const k = nameKey(stripDegreeTokens(d.name));
    return k && (k === key || k.startsWith(key) || key.startsWith(k));
  });
  if (matches.length !== 1) return "";
  return String(matches[0]!.degree ?? "").replace(/\s+/g, " ").trim();
}

/** Enrich from structured doctors-master rows (Settings → Doctors). */
export function enrichReferringDoctorFromDoctors(
  current: string,
  doctors: DoctorCatalogRow[] | null | undefined,
): string {
  return enrichReferringDoctorFromCatalog(current, doctorCatalogLabels(doctors));
}

/**
 * Merge ERP + DICOM into one canonical demography object. ERP wins for any
 * field it has; DICOM only fills gaps. `overrides` (radiologist edits) always win.
 */
export function mergeReportDemography(input: {
  erp?: SourceBag;
  dicom?: SourceBag;
  overrides?: Partial<ReportDemography> | null;
  referringDoctorCatalog?: string[] | null;
}): ReportDemography {
  const erp = input.erp ?? {};
  const dicom = (input.dicom ?? {}) as Record<string, unknown>;
  const dicomMeta = (dicom.dicomMetadata as Record<string, unknown> | undefined) ?? {};

  const base: ReportDemography = {
    patientName: pick(
      erp.patientName,
      erp.name,
      dicom.patientName,
      dicomMeta.PatientName,
    ),
    age: firstNonEmptyAge(
      erp.age,
      erp.patientAge,
      dicomAgeToDisplay(dicom.age as string),
      dicomAgeToDisplay(dicomMeta.PatientAge as string),
    ),
    sex: pick(
      normalizeSex(erp.sex as string),
      normalizeSex(erp.gender as string),
      normalizeSex(dicom.sex as string),
      normalizeSex(dicomMeta.PatientSex as string),
    ),
    patientId: pick(erp.patientId, erp.dicomPatientId, dicom.dicomPatientId, dicomMeta.PatientID),
    // A patient primary key is a Postgres sequence value, not a clinic UHID, and
    // a report must not print one as if it were. The UHID arrives as text from
    // the patients master; a text patient code is still accepted because that
    // is what older callers hand in.
    uhid: pick(erp.uhid, typeof erp.patientId === "number" ? "" : erp.patientId),
    accessionNumber: pick(erp.accessionNumber, dicom.accessionNumber, dicomMeta.AccessionNumber),
    studyDescription: pick(erp.studyDescription, erp.testName, dicom.studyDescription, dicomMeta.StudyDescription),
    studyDate: pick(erp.studyDate, dicom.studyDate, dicomMeta.StudyDate),
    referringDoctor: pick(
      isJunkReferringDoctor(erp.referringDoctor as string) ? "" : erp.referringDoctor,
      isJunkReferringDoctor(dicom.referringDoctor as string) ? "" : dicom.referringDoctor,
      isJunkReferringDoctor(dicomMeta.ReferringPhysicianName as string) ? "" : dicomMeta.ReferringPhysicianName,
    ),
    dateOfBirth: isSentinelDob(pick(erp.dateOfBirth, dicomMeta.PatientBirthDate))
      ? ""
      : pick(erp.dateOfBirth, dicomMeta.PatientBirthDate),
  };

  const ov = input.overrides ?? {};
  const out = { ...base };
  for (const k of Object.keys(out) as Array<keyof ReportDemography>) {
    const v = ov[k];
    if (v != null && String(v).trim() !== "") out[k] = String(v);
  }
  // The one display-format decision for the whole model — applies to the merged
  // value AND to a radiologist's typed override alike, so no surface can print
  // the raw machine form the sources hand in.
  out.studyDate = formatStudyDateForPrint(out.studyDate);
  // A-2 — the same decision for DOB. The letterpad and the Word export printed
  // the raw source form (ISO `1990-05-12`, or the DICOM tag's `19900512`) while
  // the client PDF and the server letterpad formatted theirs, so one report's
  // STUDY | DOB identity row read differently on different surfaces — the exact
  // row P1-1/P2-5 added for identity verification. One rule at the merge, and
  // every downstream surface (card, letterpad, preview, print patch, Word, PDF,
  // server letterhead) inherits the display form.
  out.dateOfBirth = formatStudyDateForPrint(out.dateOfBirth);
  // A-5 — a typed age override goes through the same normalizer the sources go
  // through: "45" prints "45 Yrs" like every merged age, not a bare number on
  // the AGE/SEX line. Applied AFTER the override loop like the date decisions,
  // so an unparseable free-text age ("about eight months") is kept verbatim
  // instead of being dropped — an override the normalizer cannot read is the
  // radiologist's wording, not a blank.
  out.age = firstNonEmptyAge(out.age) || out.age;
  const reconciled = reconcileAccessionVsReferringDoctor({
    accessionNumber: out.accessionNumber,
    referringDoctor: out.referringDoctor,
  });
  out.accessionNumber = reconciled.accessionNumber;
  out.referringDoctor = enrichReferringDoctorFromCatalog(
    reconciled.referringDoctor,
    input.referringDoctorCatalog,
  );
  return out;
}

function escDemographyHtml(v: string): string {
  return String(v ?? "")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

/** True when a demography field should appear on printed/exported reports. */
export function hasDemographyValue(v: string | null | undefined): boolean {
  return String(v ?? "").trim().length > 0;
}

/** "45 Yrs / F" or whichever parts exist — empty when both age and sex are blank. */
export function formatDemographyAgeSexLine(age: string | null | undefined, sex: string | null | undefined): string {
  const a = String(age ?? "").trim();
  const s = String(sex ?? "").trim();
  if (!a && !s) return "";
  if (a && s) return `${a} / ${s}`;
  return a || s;
}

/** Classic NAME / AGE/SEX / ACC line(s) — omit labels with no value. */
export function buildClassicDemographyHeaderParts(d: {
  patientName?: string | null;
  age?: string | null;
  sex?: string | null;
  uhid?: string | null;
  patientId?: string | null;
  accessionNumber?: string | null;
  referringDoctor?: string | null;
  studyDate?: string | null;
}): { line1: string; line2: string } {
  const line1Parts: string[] = [];
  if (hasDemographyValue(d.patientName)) {
    line1Parts.push(`NAME: ${escDemographyHtml(String(d.patientName).trim())}`);
  }
  const ageSex = formatDemographyAgeSexLine(d.age, d.sex).replace(/\s*\/\s*/g, "/");
  if (ageSex) line1Parts.push(`AGE/SEX: ${escDemographyHtml(ageSex)}`);
  const uhid = String(d.uhid ?? d.patientId ?? "").trim();
  if (uhid) line1Parts.push(`UHID: ${escDemographyHtml(uhid)}`);
  if (hasDemographyValue(d.accessionNumber)) {
    line1Parts.push(`ACC: ${escDemographyHtml(String(d.accessionNumber).trim())}`);
  }

  const line2Parts: string[] = [];
  if (hasDemographyValue(d.referringDoctor)) {
    line2Parts.push(`REF. BY: ${escDemographyHtml(String(d.referringDoctor).trim())}`);
  }
  if (hasDemographyValue(d.studyDate)) {
    line2Parts.push(`DATE: ${escDemographyHtml(String(d.studyDate).trim())}`);
  }

  return {
    line1: line1Parts.join(" &nbsp;&nbsp; "),
    line2: line2Parts.join(" &nbsp;&nbsp; "),
  };
}

export function buildClassicDemographyHeaderHtml(d: {
  patientName?: string | null;
  age?: string | null;
  sex?: string | null;
  uhid?: string | null;
  patientId?: string | null;
  accessionNumber?: string | null;
  referringDoctor?: string | null;
  studyDate?: string | null;
}): string {
  const { line1, line2 } = buildClassicDemographyHeaderParts(d);
  return [line1, line2]
    .filter(Boolean)
    .map((line) => `<p style="margin:0 0 2px;"><strong>${line}</strong></p>`)
    .join("\n");
}

/** Header block shared by Preview / Word / PDF / print (table layout).
 *  The `demography-header` class carries no CSS: it is the token
 *  `radiologyReportWordExport.ts` reads to recognise this grid as page furniture
 *  rather than report content, so Word does not print the identity twice. */
export function buildDemographyHeaderHtml(d: ReportDemography): string {
  const esc = escDemographyHtml;
  const name = hasDemographyValue(d.patientName)
    ? esc(d.patientName).toUpperCase()
    : "—";
  const refLine = hasDemographyValue(d.referringDoctor)
    ? `<span style="font-size:13px;">REF. BY: <strong>${esc(d.referringDoctor).toUpperCase()}</strong></span>`
    : "";
  const ageSex = formatDemographyAgeSexLine(d.age, d.sex);
  const ageSexLine = ageSex
    ? `<strong style="font-size:15px;">${esc(ageSex)}</strong>`
    : "";
  const metaParts: string[] = [];
  // P3-2 — the table-layout header names the UHID too, so both fallback header
  // styles identify the patient the same way the letterpad and the PDF do.
  if (hasDemographyValue(d.uhid ?? d.patientId)) {
    metaParts.push(`UHID: <strong>${esc(String(d.uhid ?? d.patientId)).toUpperCase()}</strong>`);
  }
  if (hasDemographyValue(d.dateOfBirth)) {
    metaParts.push(`DOB: <strong>${esc(d.dateOfBirth)}</strong>`);
  }
  if (hasDemographyValue(d.studyDate)) {
    metaParts.push(`DATE: <strong>${esc(d.studyDate)}</strong>`);
  }
  if (hasDemographyValue(d.accessionNumber)) {
    metaParts.push(`ACC: <strong>${esc(d.accessionNumber)}</strong>`);
  }
  const metaLine = metaParts.length
    ? `<span style="font-size:13px;">${metaParts.join(" · ")}</span>`
    : "";
  const leftSub = refLine ? `<br/>${refLine}` : "";
  const rightSub = metaLine ? `<br/>${metaLine}` : "";
  return `
<table class="demography-header" style="width:100%;border-collapse:collapse;margin:0 0 6px;font-size:14px;">
  <tr>
    <td style="text-align:left;vertical-align:top;padding:0;"><strong style="font-size:16px;">${name}</strong>${leftSub}</td>
    <td style="text-align:right;vertical-align:top;padding:0;white-space:nowrap;">${ageSexLine}${rightSub}</td>
  </tr>
</table>`.trim();
}

/** CARE letter-pad demography table (NAME | AGE/SEX, REFD. BY | DATE, UHID | ACCESSION,
 *  and — when the study carries them — STUDY | DOB: P1-1/P2-5, the demography
 *  card's study-description and DOB corrections must print on every surface). */
export function buildLetterpadDemographyHtml(d: {
  patientName?: string | null;
  age?: string | null;
  sex?: string | null;
  referringDoctor?: string | null;
  studyDate?: string | null;
  uhid?: string | null;
  patientId?: string | null;
  accessionNumber?: string | null;
  dateOfBirth?: string | null;
  studyDescription?: string | null;
}): string {
  const esc = escDemographyHtml;
  const name = String(d.patientName ?? "").trim();
  const ageSex = formatDemographyAgeSexLine(d.age, d.sex);
  const ref = formatReferringDoctorDisplay(d.referringDoctor);
  const dateStr = String(d.studyDate ?? "").trim();
  // The identifiers that tie the sheet back to the study. `uhid` falls back to
  // patientId exactly as buildClassicDemographyHeaderParts does, so the two
  // header styles name the same number for the same patient.
  const uhid = String(d.uhid ?? d.patientId ?? "").trim();
  const accession = String(d.accessionNumber ?? "").trim();
  const cell = (label: string, value: string, boldValue = false) =>
    value
      ? `<strong>${esc(label)}</strong> ${boldValue ? `<strong>${esc(value)}</strong>` : esc(value)}`
      : "";
  // A row the data cannot fill is not drawn at all: "ACCESSION:" followed by
  // nothing invites a reader to believe the study has no accession.
  const idRow = uhid || accession
    ? `
    <tr>
      <td class="ld-left">${cell("UHID:", uhid.toUpperCase())}</td>
      <td class="ld-right">${cell("ACCESSION:", accession.toUpperCase())}</td>
    </tr>`
    : "";
  // P1-1/P2-5 — the corrected study description and the DOB, mirroring the
  // server letterpad block so the patched preview/print/Word agree with the
  // signed sheet. Row appears only when at least one value exists.
  const studyDesc = String(d.studyDescription ?? "").trim();
  const dob = String(d.dateOfBirth ?? "").trim();
  const studyDobRow = studyDesc || dob
    ? `
    <tr>
      <td class="ld-left">${cell("STUDY:", studyDesc)}</td>
      <td class="ld-right">${cell("DOB:", dob)}</td>
    </tr>`
    : "";
  return `<table class="letterpad-demo">
    <tr>
      <td class="ld-left">${cell("NAME:", name.toUpperCase(), true)}</td>
      <td class="ld-right">${cell("AGE/SEX:", ageSex.toUpperCase())}</td>
    </tr>
    <tr>
      <td class="ld-left">${cell("REFD. BY:", ref.toUpperCase())}</td>
      <td class="ld-right">${cell("DATE:", dateStr)}</td>
    </tr>${idRow}${studyDobRow}
  </table>
  <div class="letterpad-demo-rule"></div>`;
}

/**
 * Replace server letterpad-demo block with client canonical demography so
 * Print Preview / Print like final match PDF export (age + REF. BY).
 */
export function patchLetterpadDemographyHtml(
  html: string,
  d: {
    patientName?: string | null;
    age?: string | null;
    sex?: string | null;
    referringDoctor?: string | null;
    studyDate?: string | null;
    uhid?: string | null;
    patientId?: string | null;
    accessionNumber?: string | null;
    dateOfBirth?: string | null;
    studyDescription?: string | null;
  },
): string {
  if (!html?.includes("letterpad-demo")) return html;
  const block = buildLetterpadDemographyHtml(d);
  // Replace existing letterpad-demo table (+ optional rule) in one shot.
  const replaced = html.replace(
    /<table\b[^>]*\bletterpad-demo\b[^>]*>[\s\S]*?<\/table>\s*(?:<div class="letterpad-demo-rule"><\/div>)?/i,
    block,
  );
  return replaced;
}

/** Resolve display age for a queue row + optional patient-master record. */
export function resolveDisplayAge(
  erp: { age?: unknown; patientAge?: unknown } | null | undefined,
  patientMaster: { dateOfBirth?: string | null; ageValue?: number | null; ageUnit?: string | null } | null | undefined,
  dicomAge?: string | null,
  studyDate?: string | null,
): string {
  // Patient master (registration) wins when present — worklist/DICOM ages are
  // often stale or wrong (e.g. modality age tag), which showed as incorrect
  // AGE/SEX in the reporting demography block.
  //
  // Within the master, the SERVER's precedence applies (api-server/src/lib/
  // reportAge.ts formatAgeAtExamination — the rule every durable report prints
  // by): date of birth evaluated AT the examination first, the registration's
  // stated (ageValue, ageUnit) only when no usable DOB exists. The stated age
  // is the age as of REGISTRATION — recorded once, with no date attached — so
  // it cannot stay correct on a backlog study the way a birthday can. The
  // client used to print the stated age first, and a patient carrying both
  // fields (a backfilled DOB beside a stale ageValue) printed two different
  // ages on two surfaces of one report.
  if (patientMaster) {
    const dob = isSentinelDob(patientMaster.dateOfBirth) ? "" : patientMaster.dateOfBirth;
    const asOf = examinationAsOf(studyDate);
    // Server parity (reportAge.ageYearsBetween): a DOB can only be evaluated
    // AGAINST a day, and the server refuses to read the clock — with no usable
    // examination date the DOB branch yields and the stated age decides. The
    // client used to evaluate the DOB at TODAY here, so a backlog study with a
    // blank studyDate printed one age on the card and another on the signed
    // report. A slashed study date is refused rather than guessed — see
    // examinationAsOf — and lands in the same yield.
    const fromDob = dob && asOf ? yearsFromDob(dob, asOf) : null;
    if (fromDob != null) return `${fromDob} Yrs`;
    const fromStated = formatAgeForPrint(
      {
        ...patientMaster,
        dateOfBirth: "",
      },
      // The stated age is returned as recorded either way, but the same asOf is
      // kept for signature parity with the DOB branch above (formatAgeForPrint
      // only reads it for a DOB, which was cleared here). A slashed study date
      // is refused rather than guessed — see examinationAsOf.
      asOf,
    );
    if (fromStated) return fromStated;
  }
  const fromErp = firstNonEmptyAge(erp?.age, erp?.patientAge);
  if (fromErp) return fromErp;
  return dicomAgeToDisplay(dicomAge);
}

function examinationAsOf(studyDate: string | null | undefined): string | null {
  const raw = String(studyDate ?? "").trim();
  if (!raw || raw.includes("/")) return null;
  return studyDateToISO(raw);
}

// ── PR #1171: draft-envelope round-trip for the radiologist's corrections ────
//
// The Demography card's corrections used to be radiologist-local component
// state: the preview, the client PDF and the Word export showed them, and then
// they evaporated — the save-draft payload carried nothing, the server
// re-derived identity from the registration master at sign, and a reopen
// showed a blank card. They now ride the draft's structured_json envelope
// (key `careDemographyOverrides`, the same additive envelope key pattern as
// linkedStudy / spineReporting / reportFormatIdentity), and the sign-time
// identity capture folds them into the frozen half.

/** The Demography card's eight editable fields (ReportDemographyCard.FIELDS). */
export const DEMOGRAPHY_OVERRIDE_FIELDS = [
  "patientName",
  "age",
  "sex",
  "uhid",
  "studyDescription",
  "studyDate",
  "referringDoctor",
  "dateOfBirth",
] as const satisfies readonly (keyof ReportDemography)[];

/**
 * Read the report-specific demography corrections back out of a stored draft
 * envelope. Only non-empty trimmed strings count — the same rule
 * `mergeReportDemography` applies to overrides, so a blank stored value can
 * never blank a real canonical value on reopen.
 */
export function extractDemographyOverridesFromStructuredJson(column: unknown): Partial<ReportDemography> {
  if (typeof column !== "object" || column === null || Array.isArray(column)) return {};
  const raw = (column as Record<string, unknown>).careDemographyOverrides;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const out: Partial<ReportDemography> = {};
  for (const field of DEMOGRAPHY_OVERRIDE_FIELDS) {
    const v = (raw as Record<string, unknown>)[field];
    if (typeof v !== "string") continue;
    const trimmed = v.trim();
    if (!trimmed) continue;
    (out as Record<string, string>)[field] = trimmed;
  }
  return out;
}
