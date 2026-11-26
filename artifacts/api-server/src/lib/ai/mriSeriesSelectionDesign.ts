/**
 * Representative MRI image selection — DESIGN / AUDIT.
 *
 * HISTORY: this file used to describe a selector that was blind to protocol
 * metadata. That is no longer true, and the change was made on measured facts
 * from this clinic's own PACS, not on a textbook sequence table:
 *
 *   Electronic film (owner ruling, 2026-11-26 — "better to set somehow to
 *   electronic films"). The scanner's print bridge writes the layout the
 *   radiologist chose back into the SAME study as a Secondary Capture series
 *   named `Electronic film_<yyyyMMddHHmmss>`, SeriesNumber 8001-8003.
 *   Census over Orthanc, read-only, 2026-11-26 17:41-17:45 IST(+5:30):
 *     - 24 Nov: 23/23 MR studies carry one; 25 Nov: 22/23; 26 Nov: 18/19.
 *     - 6 days: 104 distinct MR studies with a film series, 107 film series
 *       (a study re-printing a film is why some carry more than one).
 *     - instances per film series 1-6, median 4; SOP class
 *       1.2.840.10008.5.1.4.1.1.7 (Secondary Capture); native 4199×5099,
 *       ~2.9 MB JPEG each before CARE resizes.
 *   Selection takes the newest session, then fills the remaining budget with
 *   acquisition sequences, localizers last.
 *
 *   Series names come from the live protocol distribution (1,496 non-film MR
 *   series, 22-26 Nov): `t2 axial` 83, `t1 axial` 77, `gre scout` 74 (+ i/ii/iii
 *   variants 25/23/25), `t1 sag` 72, `epi dwi tra b0` 62, `…b1000` 61, `…ADC`
 *   61, `flair-axial` 61, `swi tra {m,MinIP,LocalP,SWI}` 58 each, `3d swi 1` 57,
 *   `t2 cor` 57, spine `t2 sag l/c/d spine`, `t-spine easyscout *`, body
 *   `t1/t2 fse *`, `stir *`, and 33× `new series1` (an unnamed localizer-ish
 *   leftover). `sequenceRank()` in studyImageSelection.ts orders those tiers.
 *
 *   Why a film is not simply "fewer pixels": measured on the clinic AI PC
 *   (`gemma3:12b`, /api/generate prompt_eval_count) a synthetic image costed
 *   292 tokens at 256 px AND at 1536 px — this model class resamples every image
 *   to a fixed vision grid, so raising a film sheet's resolution from 512×622 to
 *   843×1024 costs no extra context. It does cost 213 KB instead of 90 KB of
 *   JPEG, and ~133 ms of sharp per sheet (both measured inside `care-api`).
 *   The open question is the opposite one: a 3×3 sheet gets the SAME 256 vision
 *   tokens as one slice, so a sheet may say less per panel than a per-sequence
 *   set. That is settled by a witnessed draft, not by argument.
 *
 * Target architecture (eventual):
 *   Study → Electronic film if present → ranked sequences to fill the budget →
 *           fit within context/GPU budget → qwen/gemma → draft
 */

export interface SeriesSelectionAuditRow {
  seriesUid: string;
  seriesNumber: number | null;
  seriesDescription: string | null;
  instanceCount: number;
  /** What current modality-aware logic would pick from this series. */
  wouldPickCount: number;
  selectionNote: string;
}

export interface OvernightSelectionAudit {
  strategy: "modality-aware";
  maxSlicesPerSeries: 3;
  historicalHardCap: 20;
  contextBudgetCap: number;
  effectiveMaxImages: number;
  seriesAudited: SeriesSelectionAuditRow[];
  totalWouldSelect: number;
  warnings: string[];
  proposedNextSteps: string[];
  /** Count of `Electronic film*` series found in this study. */
  electronicFilmSeriesCount: number;
  /** Frames the film rule would contribute, before any sequence is ranked. */
  filmFramesWouldSelect: number;
  /** Localizer series pushed behind the budget by the new rule. */
  localizersHeldBack: number;
}

const CROSS_SECTIONAL = new Set(["CT", "MR", "MRI", "PT", "NM"]);
const MAX_SLICES_PER_SERIES = 3;

const isFilm = (d: string | null | undefined) => /electronic[_\s-]*film/i.test(d ?? "");
const isLocalizer = (d: string | null | undefined) =>
  !isFilm(d) &&
  /scout|localiz|easyscout|localp|stitching|synthetic|phase[-\s]?contrast|locator/i.test(d ?? "");

/** Mirrors studyImageSelection.sequenceRank — kept here so the audit can be read
 *  without importing the selector's runtime types into a report. */
function rankOf(d: string | null | undefined): number {
  const s = (d ?? "").toLowerCase();
  if (!s.trim()) return 5;
  if (/flair/.test(s)) return 0;
  if (/dwi|adc|trace|b[\d]{3,4}/.test(s)) return 1;
  if (/swi/.test(s)) return 2;
  if (/(^|[^a-z])t1/.test(s)) return 3;
  if (/(^|[^a-z])t2|stir|tse|fse|ssfse/.test(s)) return 4;
  return 5;
}

/** The 14-digit capture instant in `Electronic film_20261126170018`. */
function filmStampOf(d: string | null | undefined): number {
  const m = /(\d{14})\s*$/.exec((d ?? "").trim());
  return m ? Number(m[1]) : 0;
}

/**
 * Audit what the CURRENT overnight selector would do given series metadata.
 * Pure — does not fetch Orthanc or call Ollama.
 */
export function auditOvernightImageSelection(opts: {
  modality: string;
  contextBudgetMaxImages: number;
  series: Array<{
    seriesUid: string;
    seriesNumber?: number | null;
    seriesDescription?: string | null;
    instanceCount: number;
  }>;
}): OvernightSelectionAudit {
  const modality = (opts.modality || "").toUpperCase();
  const cross = CROSS_SECTIONAL.has(modality);
  const effectiveMaxImages = Math.min(20, Math.max(1, opts.contextBudgetMaxImages));

  const films = opts.series
    .filter((s) => isFilm(s.seriesDescription))
    .sort((a, b) => filmStampOf(b.seriesDescription) - filmStampOf(a.seriesDescription) || a.seriesUid.localeCompare(b.seriesUid));
  // Only the newest capture session is fed; older films of the same study repeat
  // the same layouts and would spend the budget twice.
  const newestFilm = films[0]?.seriesUid ?? null;

  const rest = opts.series
    .filter((s) => !isFilm(s.seriesDescription))
    .sort((a, b) => {
      const la = isLocalizer(a.seriesDescription) ? 1 : 0;
      const lb = isLocalizer(b.seriesDescription) ? 1 : 0;
      if (la !== lb) return la - lb;
      const ra = rankOf(a.seriesDescription);
      const rb = rankOf(b.seriesDescription);
      if (ra !== rb) return ra - rb;
      return (a.seriesNumber ?? 0) - (b.seriesNumber ?? 0) || a.seriesUid.localeCompare(b.seriesUid);
    });

  let remaining = effectiveMaxImages;
  let filmFrames = 0;
  for (const f of films) {
    if (f.seriesUid !== newestFilm) continue;
    filmFrames = Math.min(Math.max(0, Math.floor(f.instanceCount)), remaining);
    remaining -= filmFrames;
  }

  const seriesAudited: SeriesSelectionAuditRow[] = [];
  let totalWouldSelect = filmFrames;
  const held = new Map<string, string>();

  for (const f of films) {
    const n = Math.max(0, Math.floor(f.instanceCount));
    seriesAudited.push({
      seriesUid: f.seriesUid,
      seriesNumber: f.seriesNumber ?? null,
      seriesDescription: f.seriesDescription ?? null,
      instanceCount: n,
      wouldPickCount: f.seriesUid === newestFilm ? filmFrames : 0,
      selectionNote:
        f.seriesUid === newestFilm
          ? `Electronic film (newest session) — every frame the radiologist laid out, up to the budget (${filmFrames} taken, ${remaining} left)`
          : "older Electronic film session — the newest one already carries these layouts",
    });
  }

  for (const s of rest) {
    const n = Math.max(0, Math.floor(s.instanceCount));
    let would = 0;
    let note = "";
    if (n <= 0) {
      note = "empty series — skipped";
    } else if (remaining <= 0) {
      note = isLocalizer(s.seriesDescription)
        ? "localizer, held back behind an exhausted budget"
        : "budget already spent by the film and higher-ranked sequences";
      if (isLocalizer(s.seriesDescription)) held.set(s.seriesUid, s.seriesDescription ?? "");
    } else if (isLocalizer(s.seriesDescription)) {
      would = 0;
      note = "localizer/scout — held behind every named sequence";
      held.set(s.seriesUid, s.seriesDescription ?? "");
    } else if (cross && n > MAX_SLICES_PER_SERIES) {
      would = Math.min(MAX_SLICES_PER_SERIES, remaining);
      note = `cross-sectional rank ${rankOf(s.seriesDescription)}: up to ${MAX_SLICES_PER_SERIES} evenly spaced (${remaining} left)`;
    } else {
      would = Math.min(1, remaining);
      note = `single middle instance, rank ${rankOf(s.seriesDescription)} (${remaining} left)`;
    }
    remaining -= would;
    totalWouldSelect += would;
    seriesAudited.push({
      seriesUid: s.seriesUid,
      seriesNumber: s.seriesNumber ?? null,
      seriesDescription: s.seriesDescription ?? null,
      instanceCount: n,
      wouldPickCount: would,
      selectionNote: note,
    });
  }

  const warnings: string[] = [];
  if (effectiveMaxImages >= 13) {
    warnings.push(
      `effectiveMaxImages=${effectiveMaxImages}: live 6-image MRI ≈6453 tokens / ~219s at num_ctx=16384 — large caps are latency- and VRAM-hostile`,
    );
  }
  if (opts.series.length > 0 && !opts.series.some((s) => (s.seriesDescription ?? "").trim())) {
    warnings.push(
      "SeriesDescription absent on audited rows — the film rule and the sequence ranking cannot apply; selection fell back to acquisition order",
    );
  }
  if (films.length === 0 && modality === "MR") {
    warnings.push(
      "no Electronic film series in this study — census 2026-11-26 measured 62/65 MR studies carry one, so a missing film is worth checking at the print bridge, not assumed",
    );
  }
  const pickedNamed = seriesAudited.filter((r) => r.wouldPickCount > 0 && (r.seriesDescription ?? "").trim());
  const starvedTier = seriesAudited.some(
    (r) => rankOf(r.seriesDescription) <= 2 && r.wouldPickCount === 0 && !isLocalizer(r.seriesDescription) && r.instanceCount > 0,
  );
  if (cross && pickedNamed.length > 0 && starvedTier && pickedNamed.every((r) => rankOf(r.seriesDescription) >= 3)) {
    warnings.push(
      "budget spent on T1/T2/later tiers while a FLAIR/DWI/SWI series went un-picked — ranking is applied, so this means the earlier tiers were already full",
    );
  }

  return {
    strategy: "modality-aware",
    maxSlicesPerSeries: MAX_SLICES_PER_SERIES,
    historicalHardCap: 20,
    contextBudgetCap: opts.contextBudgetMaxImages,
    effectiveMaxImages,
    seriesAudited,
    totalWouldSelect,
    electronicFilmSeriesCount: films.length,
    filmFramesWouldSelect: filmFrames,
    localizersHeldBack: held.size,
    warnings,
    proposedNextSteps: [
      "Witness one draft built from a film series and one built from ranked slices on the same study, then keep whichever the radiologist signs",
      "Extend the film rule to CT/US only after the same census is run for those modalities (2026-11-26: all 42 sampled film series were MR)",
      "Budget gate: film first, then 1–3 slices per ranked sequence until estimateVisionPromptTokens fits num_ctx and GPU admission",
      "Do not retry overnight backlog at 20 images; keep context budget cap and measure 1/2/3/4/6 latency on one GPU",
      "Do not set production num_ctx=16384 as the fix for 8192 CUDA OOM until /api/ps proves no runner stacking",
      "EMPIRICAL_TOKENS_PER_VISION_IMAGE=1076 is a qwen-era figure; gemma3:12b measured 292 tokens per image at every width from 256 to 1536, so the estimator over-charges this model class",
    ],
  };
}
