// ============================================================================
// Import the UIH console's electronic films from Orthanc, not from a print PC.
//
// Measured on the live PACS 2026-12-06, from inside care-api:
//   - `Electronic film_<yyyymmddhhmmss>` series are Modality MR, Manufacturer
//     UIH, SeriesNumber 8002, 1-9 instances, and each instance is a 4199x5099
//     composite film sheet. 8 series existed on the day this was written; 8-25/day
//     across the sampled months. `tools/find` with an exact description answers 0 —
//     the stamp is part of the value, so only the `Electronic film*` wildcard matches.
//   - The date-bounded find costs 16-64 ms. The same wildcard with no StudyDate
//     took 112 s against the whole film family, so the sweep is always date-bounded.
//   - `/rendered?type=image/jpeg` answers a 1-component b-w JPEG of 2.99 MB in
//     188-650 ms, and ignores `?size=` (4199x5099 came back at every value tried), so
//     downsampling belongs to CARE: the same sheet resized to 1600 px is 450 kB.
//   - `/series/{id}/instances?expand=1` answers in 3-6 ms but in store order
//     (InstanceNumber 4,5,1,2,3 for a 5-sheet film), so pages are sorted by
//     InstanceNumber before they become PDF pages.
//   - 17 of the 18 film studies from one day are already in radiology_studies
//     with an accession, so STUDY_UID matching attaches them without operator
//     work. `electronic_film_artifacts` had 0 rows the day this was written: the
//     DicomToWindows bridge route reaches her print PC only, and that PC does not
//     hold the reconstructed film.
// ============================================================================
import { randomUUID, createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db, electronicFilmArtifactsTable } from "@workspace/db";
import { getOrthancBaseUrl, orthancAuthHeaders } from "../../lib/ai/studyImageFetch";
import { isElectronicFilmSeries } from "../../lib/ai/studyImageSelection";
import { getElectronicFilmSettings } from "./settings";
import { matchElectronicFilmToStudy } from "./matcher";
import { mintFilmAccessToken, storeElectronicFilmBytes } from "./storage";
import { enqueueElectronicFilmToHope } from "./hopeEmitter";
import { supersedePreviousVersions, resolveFilmVersionForStudy } from "./poller";
import { buildFilmPdf, type FilmPdfPage } from "./filmPdf";

export const ORTHANC_FILM_SOURCE_SYSTEM = "ORTHANC";
/** `tools/find` needs the wildcard: the console appends the creation stamp. */
export const ORTHANC_FILM_SERIES_MATCH = "Electronic film*";
const FIND_TIMEOUT_MS = 30_000;
const INSTANCE_TIMEOUT_MS = 30_000;
const RENDER_TIMEOUT_MS = 120_000;

type FetchLike = typeof fetch;

export interface OrthancFilmSeries {
  orthancSeriesId: string;
  seriesUid: string;
  seriesDescription: string;
  modality: string | null;
  seriesNumber: string | null;
  orthancStudyId: string;
  isStable: boolean;
}

export interface OrthancFilmStudy {
  studyUid: string;
  accessionNumber: string | null;
  studyDate: string | null;
  studyDescription: string | null;
  patientId: string | null;
}

export interface OrthancFilmImportResult {
  discovered: number;
  imported: number;
  matchRequired: number;
  skipped: number;
  errors: number;
}

export function dicomDateToIso(raw: string | null | undefined): string | null {
  const s = (raw || "").trim();
  if (!/^\d{8}$/.test(s)) return s || null;
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

/**
 * The console bakes the film's own creation time into the series description.
 * DICOM times are wall-clock with no zone, so it is parsed as server-local like
 * every other timestamp this pipeline writes.
 */
export function filmStampDate(seriesDescription: string | null | undefined): Date | null {
  const m = (seriesDescription || "").match(/(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\s*$/);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Orthanc's own day key for a find query: YYYYMMDD, no separators. */
export function orthancDateKey(d: Date): string {
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
}

/** Today plus the lookback days, newest first — the reconstruction can trail the scan. */
export function planFilmSweepDates(now: Date, lookbackDays: number): string[] {
  const days = Math.max(0, Math.min(14, Math.floor(lookbackDays) || 0));
  const out: string[] = [];
  for (let i = 0; i <= days; i++) {
    out.push(orthancDateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)));
  }
  return out;
}

function headers(): Record<string, string> {
  return { ...orthancAuthHeaders(), Accept: "application/json" };
}

export async function findElectronicFilmSeries(
  base: string,
  dateKeys: string[],
  fetchImpl: FetchLike = fetch,
): Promise<OrthancFilmSeries[]> {
  const found: OrthancFilmSeries[] = [];
  for (const StudyDate of dateKeys) {
    const res = await fetchImpl(`${base}/tools/find`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({
        Level: "Series",
        Query: { SeriesDescription: ORTHANC_FILM_SERIES_MATCH, StudyDate },
        Expand: true,
      }),
      signal: AbortSignal.timeout(FIND_TIMEOUT_MS),
    }).catch(() => null);
    if (!res?.ok) continue;
    const rows = (await res.json().catch(() => [])) as Array<Record<string, unknown>>;
    for (const row of Array.isArray(rows) ? rows : []) {
      const tags = (row.MainDicomTags || {}) as Record<string, string>;
      const seriesUid = (tags.SeriesInstanceUID || "").trim();
      const description = tags.SeriesDescription || "";
      if (!seriesUid || !isElectronicFilmSeries(description)) continue;
      found.push({
        orthancSeriesId: String(row.ID || ""),
        seriesUid,
        seriesDescription: description,
        modality: (tags.Modality || "").trim() || null,
        seriesNumber: (tags.SeriesNumber || "").trim() || null,
        orthancStudyId: String(row.ParentStudy || ""),
        isStable: row.IsStable !== false,
      });
    }
  }
  return found;
}

export async function readFilmStudy(
  base: string,
  orthancStudyId: string,
  fetchImpl: FetchLike = fetch,
): Promise<OrthancFilmStudy | null> {
  if (!orthancStudyId) return null;
  const res = await fetchImpl(`${base}/studies/${encodeURIComponent(orthancStudyId)}`, {
    headers: headers(),
    signal: AbortSignal.timeout(INSTANCE_TIMEOUT_MS),
  }).catch(() => null);
  if (!res?.ok) return null;
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const tags = (body?.MainDicomTags || {}) as Record<string, string>;
  const patient = (body?.PatientMainDicomTags || {}) as Record<string, string>;
  const studyUid = (tags.StudyInstanceUID || "").trim();
  if (!studyUid) return null;
  return {
    studyUid,
    accessionNumber: (tags.AccessionNumber || "").trim() || null,
    studyDate: dicomDateToIso(tags.StudyDate),
    studyDescription: (tags.StudyDescription || "").trim() || null,
    patientId: (patient.PatientID || "").trim() || null,
  };
}

/** Film sheets in page order. Orthanc returns instances in store order, not layout order. */
export async function readFilmSheetIds(
  base: string,
  orthancSeriesId: string,
  fetchImpl: FetchLike = fetch,
): Promise<string[]> {
  const res = await fetchImpl(`${base}/series/${encodeURIComponent(orthancSeriesId)}/instances?expand=1`, {
    headers: headers(),
    signal: AbortSignal.timeout(INSTANCE_TIMEOUT_MS),
  }).catch(() => null);
  if (!res?.ok) return [];
  const rows = (await res.json().catch(() => [])) as Array<{ ID?: string; MainDicomTags?: { InstanceNumber?: string } }>;
  if (!Array.isArray(rows)) return [];
  return rows
    .map((r) => ({ id: String(r.ID || ""), n: Number(r.MainDicomTags?.InstanceNumber) }))
    .filter((r) => r.id)
    .sort((a, b) => (Number.isFinite(a.n) ? a.n : Number.MAX_SAFE_INTEGER) - (Number.isFinite(b.n) ? b.n : Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id))
    .map((r) => r.id);
}

/**
 * Render each sheet through Orthanc and downsample it. A sheet whose render or
 * encode fails is dropped rather than aborting the film — a 3-page film is worth
 * importing when the 4th page would not decode.
 */
export async function renderFilmPages(
  base: string,
  instanceIds: string[],
  maxSidePx: number,
  fetchImpl: FetchLike = fetch,
): Promise<FilmPdfPage[]> {
  const sharp = (await import("sharp")).default;
  const side = Math.max(256, Math.min(4096, Math.floor(maxSidePx) || 1600));
  const pages: FilmPdfPage[] = [];
  for (const id of instanceIds) {
    const res = await fetchImpl(
      `${base}/instances/${encodeURIComponent(id)}/rendered?type=image/jpeg&quality=90`,
      { headers: { ...orthancAuthHeaders(), Accept: "image/jpeg" }, signal: AbortSignal.timeout(RENDER_TIMEOUT_MS) },
    ).catch(() => null);
    if (!res?.ok) continue;
    const raw = Buffer.from(await res.arrayBuffer().catch(() => new ArrayBuffer(0)));
    if (raw.length === 0) continue;
    try {
      const jpeg = await sharp(raw)
        .resize({ width: side, height: side, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 82 })
        .toBuffer();
      const info = await sharp(jpeg).metadata();
      if (!info.width || !info.height) continue;
      pages.push({ jpeg, width: info.width, height: info.height, channels: info.channels ?? 3 });
    } catch {
      continue;
    }
  }
  return pages;
}

async function alreadyImported(seriesUid: string): Promise<boolean> {
  const [row] = await db
    .select({ id: electronicFilmArtifactsTable.id })
    .from(electronicFilmArtifactsTable)
    .where(and(
      eq(electronicFilmArtifactsTable.sourceSystem, ORTHANC_FILM_SOURCE_SYSTEM),
      eq(electronicFilmArtifactsTable.sourceJobKey, seriesUid),
    ))
    .limit(1);
  return !!row;
}

/**
 * One Orthanc film series → one `electronic_film_artifacts` row with a PDF of its
 * sheets. The row is written only once final bytes exist: `(source_system,
 * source_job_key)` is unique, so a row recorded over a transient Orthanc failure
 * would blacklist that film from every later sweep.
 */
export async function importOrthancFilmSeries(
  series: OrthancFilmSeries,
  study: OrthancFilmStudy,
  pages: FilmPdfPage[],
  autoSendHope: boolean,
): Promise<{ status: "STORED" | "MATCH_REQUIRED" | "EMPTY" | "FAILED"; id?: number; error?: string }> {
  if (pages.length === 0) return { status: "EMPTY" };
  let pdf: Buffer;
  try {
    pdf = buildFilmPdf(pages);
  } catch (e) {
    return { status: "FAILED", error: `pdf_build: ${(e as Error)?.message || "failed"}`.slice(0, 200) };
  }

  const jobKey = series.seriesUid;
  const mimeType = "application/pdf";
  const hash = createHash("sha256").update(pdf).digest("hex");
  const version = await resolveFilmVersionForStudy(study.studyUid, hash);
  const stored = storeElectronicFilmBytes(pdf, { jobKey, mimeType, version });

  const [created] = await db
    .insert(electronicFilmArtifactsTable)
    .values({
      sourceSystem: ORTHANC_FILM_SOURCE_SYSTEM,
      sourceJobKey: jobKey,
      ingestStatus: "FETCHED",
      studyInstanceUid: study.studyUid,
      accessionNumber: study.accessionNumber,
      dicomPatientId: study.patientId,
      modality: series.modality,
      studyDescription: study.studyDescription,
      studyDate: study.studyDate,
      imageCount: pages.length,
      pageCount: pages.length,
      sourceCreatedAt: filmStampDate(series.seriesDescription),
      identitySummary: study.accessionNumber ? "ACCESSION_PRESENT" : "NO_ACCESSION",
      correlationId: randomUUID(),
      accessToken: mintFilmAccessToken(),
      mimeType,
      filePath: stored.filePath,
      fileName: stored.fileName,
      artifactHash: stored.artifactHash,
      version,
    })
    .returning();

  const match = await matchElectronicFilmToStudy({
    studyInstanceUid: study.studyUid,
    accessionNumber: study.accessionNumber,
    modality: series.modality,
    studyDate: study.studyDate,
    dicomPatientId: study.patientId,
  });

  if (match.status === "MATCHED" && match.studyId) {
    await supersedePreviousVersions(match.studyId, created.id);
    await db
      .update(electronicFilmArtifactsTable)
      .set({
        ingestStatus: "STORED",
        studyId: match.studyId,
        orderId: match.orderId,
        patientId: match.patientId,
        matchMethod: match.matchMethod,
        matchedAt: new Date(),
        matchLocked: true,
        isCurrent: true,
        updatedAt: new Date(),
      })
      .where(eq(electronicFilmArtifactsTable.id, created.id));
    if (autoSendHope) await enqueueElectronicFilmToHope(created.id);
    return { status: "STORED", id: created.id };
  }

  await db
    .update(electronicFilmArtifactsTable)
    .set({ ingestStatus: "MATCH_REQUIRED", isCurrent: true, updatedAt: new Date() })
    .where(eq(electronicFilmArtifactsTable.id, created.id));
  return { status: "MATCH_REQUIRED", id: created.id };
}

let sweepInFlight = false;

export async function pollOrthancFilmJobs(
  deps: { fetchImpl?: FetchLike; now?: Date } = {},
): Promise<OrthancFilmImportResult> {
  const result: OrthancFilmImportResult = { discovered: 0, imported: 0, matchRequired: 0, skipped: 0, errors: 0 };
  if (sweepInFlight) return result;
  const settings = await getElectronicFilmSettings();
  // `auto_import` is the DicomToWindows switch this pipeline was built around, so
  // the Orthanc sweep answers to its own switch and Integration ON — otherwise one
  // labelled control would silently govern two sources.
  if (!settings.integrationEnabled || !settings.orthancImportEnabled) return result;

  const base = await getOrthancBaseUrl();
  if (!base) {
    console.warn("[electronic-film] orthanc films skipped: no Orthanc URL");
    return result;
  }
  const fetchImpl = deps.fetchImpl ?? fetch;
  const dates = planFilmSweepDates(deps.now ?? new Date(), settings.orthancLookbackDays);

  sweepInFlight = true;
  try {
    const series = await findElectronicFilmSeries(base, dates, fetchImpl);
    for (const s of series) {
      if (!s.orthancSeriesId || !s.orthancStudyId || !s.isStable) { result.skipped++; continue; }
      if (await alreadyImported(s.seriesUid)) { result.skipped++; continue; }
      result.discovered++;
      try {
        const study = await readFilmStudy(base, s.orthancStudyId, fetchImpl);
        if (!study) {
          result.errors++;
          console.warn("[electronic-film] orthanc film has no readable parent study", s.orthancSeriesId);
          continue;
        }
        const ids = await readFilmSheetIds(base, s.orthancSeriesId, fetchImpl);
        const pages = await renderFilmPages(base, ids, settings.orthancPageMaxSidePx, fetchImpl);
        const outcome = await importOrthancFilmSeries(s, study, pages, settings.autoSendHope);
        if (outcome.status === "STORED") result.imported++;
        else if (outcome.status === "MATCH_REQUIRED") result.matchRequired++;
        else if (outcome.status === "EMPTY") {
          result.skipped++;
          console.warn("[electronic-film] orthanc film rendered no sheets, retrying next sweep", s.orthancSeriesId);
        } else {
          result.errors++;
          console.error("[electronic-film] orthanc film rejected", s.orthancSeriesId, outcome.error);
        }
      } catch (e) {
        result.errors++;
        console.error("[electronic-film] orthanc film import failed", (e as Error)?.message);
      }
    }
  } finally {
    sweepInFlight = false;
  }
  return result;
}
