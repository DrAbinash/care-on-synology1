/**
 * Structured image selection — pure logic (Phase P1 / Gate G6).
 *
 * No DB, no network — the Orthanc fetch/render lives in studyImageFetch.ts.
 *
 * ONE rule, two callers. `planSeriesPick()` is the decision; `selectImageAnchors()`
 * applies it to an instance manifest (the overnight lane) and the interactive
 * draft route applies it to its own QIDO loop. Both therefore hand the model the
 * same frames, in this order (owner ruling 2026-11-26, evidence in
 * mriSeriesSelectionDesign.ts):
 *   1. the study's Electronic film series — the layout the radiologist chose to
 *      print, written back into the study as a Secondary Capture series;
 *   2. ranked acquisition sequences (FLAIR/DWI+ADC/SWI/T1/T2 before the rest),
 *      a few evenly-spaced slices each;
 *   3. localizer scouts only when nothing else is left.
 *
 * And the film is an enhancement, never a dependency: a study with no Electronic
 * film series (measured 3 of 65 recent MR studies) plans straight from step 2,
 * because a film with `instanceCount: 0` is planned at `take: 0` and never eats
 * the budget. `planTopUp()` is the second half of that promise for the paths that
 * fetch bytes as they plan — the interactive draft route and the self-test that
 * mirrors it — where a sheet Orthanc refuses to draw returns its frame to the
 * next-ranked sequence. The overnight lane needs neither: it plans against a full
 * instance manifest, so `planSeriesPick()` already knows what each series has.
 */
import type { InstanceRef } from "./studySnapshot";

/** An image reference with full provenance — what the Evidence Store anchors on. */
export interface ImageAnchor {
  seriesUid: string;
  sopUid: string;
  frameNumber: number;
  /**
   * True when this frame came from an Electronic film series: a whole printed
   * sheet (measured 4199×5099), not one slice, so the renderer must not shrink
   * it like a slice or its panels become unreadable.
   */
  isElectronicFilm?: boolean;
}

export interface SelectedImage extends ImageAnchor {
  imageData: string; // base64 JPEG
}

export type SelectionStrategy = "representative" | "modality-aware";

// Cross-sectional modalities where multiple slices per series add signal.
const CROSS_SECTIONAL = new Set(["CT", "MR", "PT", "NM"]);
const MAX_SLICES_PER_SERIES = 3;

/** Measured on this clinic's Orthanc 2026-11-26: `Electronic film_20261126170018`. */
const ELECTRONIC_FILM = /electronic[_\s-]*film/i;
/** The name ends in the capture instant, so the newest session sorts highest. */
const FILM_STAMP = /(\d{14})\s*$/;
/** Scout/localizer/synthetic reformats — the strings this scanner actually writes. */
const LOCALIZER = /scout|localiz|easyscout|localp|stitching|synthetic|phase[-\s]?contrast|locator/i;

export interface SeriesShape {
  seriesUid: string;
  seriesNumber?: number | null;
  seriesDescription?: string | null;
  /** `null` = the caller does not know yet (it has not listed the instances). */
  instanceCount?: number | null;
}

export interface SeriesPick extends SeriesShape {
  /** Frames this series contributes, 0 = held back by the budget. */
  take: number;
  film: boolean;
  localizer: boolean;
  rank: number;
  reason: string;
}

/**
 * Clinical rank for an acquisition sequence, lower being more useful in a brain
 * or spine draft, from this site's own protocol names (1,496 MR series, 22-26
 * Nov 2026): `flair-axial`, `epi dwi tra b0/b1000/ADC`, `swi tra *`, `t1 axial`,
 * `t2 axial` are the reportable ones; `gre scout` and `* easyscout *` are not.
 */
export function sequenceRank(seriesDescription: string | undefined | null): number {
  const d = (seriesDescription ?? "").toLowerCase();
  if (!d.trim()) return 5;
  if (/flair/.test(d)) return 0;
  if (/dwi|adc|trace|b[\d]{3,4}/.test(d)) return 1;
  if (/swi/.test(d)) return 2;
  if (/(^|[^a-z])t1/.test(d)) return 3;
  if (/(^|[^a-z])t2|stir|tse|fse|ssfse/.test(d)) return 4;
  return 5;
}

export function isElectronicFilmSeries(seriesDescription: string | undefined | null): boolean {
  return ELECTRONIC_FILM.test(seriesDescription ?? "");
}

export function isLocalizerSeries(seriesDescription: string | undefined | null): boolean {
  const d = seriesDescription ?? "";
  return !isElectronicFilmSeries(d) && LOCALIZER.test(d.toLowerCase());
}

function filmStampOf(seriesDescription: string | undefined | null): number {
  const m = FILM_STAMP.exec((seriesDescription ?? "").trim());
  return m ? Number(m[1]) : 0;
}

/**
 * Decide how many frames each series contributes, in the order they should be
 * sent. Deterministic: ties break on SeriesNumber then UID, and only the newest
 * Electronic film session is used (an older one repeats the same layouts).
 * `instanceCount: null` series are planned as if they had enough frames, because
 * a caller that has not listed instances yet cannot know — `take` is then an
 * upper bound, not a promise.
 */
export function planSeriesPick(
  series: SeriesShape[],
  opts: { modality?: string; maxImages: number; strategy?: SelectionStrategy } = { maxImages: 20 },
): SeriesPick[] {
  const maxImages = Math.min(Math.max(0, opts.maxImages), 40);
  const strategy = opts.strategy ?? "modality-aware";
  const modality = (opts.modality ?? "").toUpperCase();
  const crossSectional = strategy === "modality-aware" && CROSS_SECTIONAL.has(modality);

  const films = series.filter((s) => isElectronicFilmSeries(s.seriesDescription));
  const newestFilm = films
    .slice()
    .sort((a, b) => filmStampOf(b.seriesDescription) - filmStampOf(a.seriesDescription) || a.seriesUid.localeCompare(b.seriesUid))[0]
    ?.seriesUid ?? null;

  const order: SeriesShape[] = [];
  if (newestFilm) {
    order.push(series.find((s) => s.seriesUid === newestFilm)!);
  }
  const others = series.filter((s) => !isElectronicFilmSeries(s.seriesDescription));
  // Only the newest film session is ever sent, so the older captures drop out.
  const nonNewestFilms = films.filter((s) => s.seriesUid !== newestFilm);
  const rankKey = (s: SeriesShape) => (isLocalizerSeries(s.seriesDescription) ? 1 : 0);
  order.push(
    ...others.sort((a, b) => {
      const la = rankKey(a);
      const lb = rankKey(b);
      if (la !== lb) return la - lb;
      const ra = sequenceRank(a.seriesDescription);
      const rb = sequenceRank(b.seriesDescription);
      if (ra !== rb) return ra - rb;
      return (a.seriesNumber ?? 0) - (b.seriesNumber ?? 0) || a.seriesUid.localeCompare(b.seriesUid);
    }),
    ...nonNewestFilms,
  );

  let remaining = maxImages;
  const picks: SeriesPick[] = [];
  for (const s of order) {
    const film = isElectronicFilmSeries(s.seriesDescription);
    const localizer = isLocalizerSeries(s.seriesDescription);
    const rank = sequenceRank(s.seriesDescription);
    const known = typeof s.instanceCount === "number" ? Math.max(0, Math.floor(s.instanceCount)) : null;
    let take = 0;
    let reason = "";

    if (remaining <= 0) {
      reason = "budget already spent by the film and higher-ranked sequences";
    } else if (film && s.seriesUid === newestFilm) {
      // A sheet IS one image: send every sheet the radiologist printed.
      take = known === null ? remaining : Math.min(known, remaining);
      reason = `Electronic film — the frames chosen for printing (${take} sheet(s))`;
    } else if (film) {
      reason = "older Electronic film session — newest one already carries these layouts";
    } else if (localizer && others.some((o) => !isLocalizerSeries(o.seriesDescription) && !isElectronicFilmSeries(o.seriesDescription))) {
      // Applies to BOTH strategies: dropping a scout is not a slice-count decision.
      reason = "localizer/scout — held behind every named sequence";
    } else if (strategy === "representative") {
      take = known === null ? Math.min(1, remaining) : Math.min(known > 0 ? 1 : 0, remaining);
      reason = "representative strategy: one middle instance";
    } else if (crossSectional) {
      take = known === null ? Math.min(MAX_SLICES_PER_SERIES, remaining) : Math.min(known > MAX_SLICES_PER_SERIES ? MAX_SLICES_PER_SERIES : 1, remaining);
      reason = `cross-sectional rank ${rank}: up to ${MAX_SLICES_PER_SERIES} evenly spaced`;
    } else {
      take = known === null ? Math.min(1, remaining) : Math.min(known > 0 ? 1 : 0, remaining);
      reason = `single middle instance, rank ${rank}`;
    }

    remaining -= take;
    picks.push({ ...s, take, film, localizer, rank, reason });
  }
  return picks;
}

type SeriesGroup = SeriesShape & { instances: InstanceRef[] };

function groupSeries(instances: InstanceRef[]): SeriesGroup[] {
  const bySeries = new Map<string, InstanceRef[]>();
  for (const i of instances) {
    if (!i.seriesUid || !i.sopUid) continue;
    if (!bySeries.has(i.seriesUid)) bySeries.set(i.seriesUid, []);
    bySeries.get(i.seriesUid)!.push(i);
  }
  return [...bySeries.entries()].map(([seriesUid, insts]) => {
    const sorted = insts.slice().sort((a, b) => (a.instanceNumber ?? 0) - (b.instanceNumber ?? 0));
    return {
      seriesUid,
      seriesNumber: sorted[0]?.seriesNumber ?? null,
      seriesDescription: (sorted.find((i) => i.seriesDescription)?.seriesDescription ?? "").trim() || null,
      instanceCount: sorted.length,
      instances: sorted,
    };
  });
}

/** Evenly-spaced positions through a series — deterministic, never the same slice twice. */
function spreadIndices(length: number, take: number): number[] {
  const n = Math.max(1, Math.min(take, length));
  const out: number[] = [];
  for (let k = 0; k < n; k++) out.push(Math.floor(((k + 1) * length) / (n + 1)));
  return [...new Set(out)];
}

/**
 * Which instances one planned series actually contributes, given its sorted list.
 *
 * Exported because the interactive draft route plans against a QIDO series list
 * it has not counted yet, so it materialises the plan one series at a time. Both
 * callers therefore hand the model the same frames: whole sheets for a film,
 * evenly-spaced slices for a multi-frame sequence, the middle instance otherwise.
 */
export function chosenInstances(
  pick: { film: boolean; take: number },
  instancesSortedByNumber: InstanceRef[],
): InstanceRef[] {
  const insts = instancesSortedByNumber.filter((i) => i.sopUid);
  if (pick.take <= 0 || insts.length === 0) return [];
  if (pick.film) return insts.slice(0, pick.take);
  if (pick.take > 1 && insts.length > MAX_SLICES_PER_SERIES) {
    return spreadIndices(insts.length, pick.take).map((k) => insts[k]);
  }
  return [insts[Math.floor(insts.length / 2)]];
}

/**
 * Instances a series can still give, excluding ones already sent, ordered
 * middle-out so a fallback frame is the most representative of what is left.
 */
export function remainingInstances(
  instancesSortedByNumber: InstanceRef[],
  usedSopUids: ReadonlySet<string>,
): InstanceRef[] {
  const mid = (instancesSortedByNumber.length - 1) / 2;
  return instancesSortedByNumber
    .map((inst, idx) => ({ inst, idx }))
    .filter(({ inst }) => inst.sopUid && !usedSopUids.has(inst.sopUid))
    .sort(
      (a, b) =>
        Math.abs(a.idx - mid) - Math.abs(b.idx - mid) ||
        a.idx - b.idx ||
        a.inst.sopUid.localeCompare(b.inst.sopUid),
    )
    .map(({ inst }) => inst);
}

/**
 * The fallback for a study whose Electronic film cannot be used.
 *
 * `planSeriesPick()` commits the frame budget to the film because a sheet IS one
 * image (measured 1-6 sheets per study). That is right while the sheets render
 * and wrong when they do not: a Secondary Capture sheet Orthanc refuses to draw
 * would otherwise cost the draft 4 of its 6 frames and leave ADC/SWI/T1/T2 at
 * zero — the film-first rule making the draft *worse* than the old scout
 * ordering on exactly the studies the film broke on.
 *
 * So the caller reports what each series actually delivered and the unspent
 * frames are handed out again in rank order, breadth first (a sequence that got
 * nothing comes before a second slice of one that did), and never to a series
 * that was asked and delivered zero, because that is the one that just failed.
 */
export function planTopUp(
  picks: SeriesPick[],
  opts: {
    /** Frames actually fetched per series in the first pass. */
    deliveredBySeriesUid: Record<string, number>;
    /** Instances per series still unsent (`remainingInstances().length`). */
    remainingBySeriesUid: Record<string, number>;
    /** Frames still wanted to fill the budget. */
    deficit: number;
  },
): SeriesPick[] {
  let want = Math.floor(opts.deficit);
  if (want <= 0) return [];

  const delivered = (uid: string) => opts.deliveredBySeriesUid[uid] ?? 0;
  const eligible: { pick: SeriesPick; planIndex: number }[] = [];
  picks.forEach((p, planIndex) => {
    const remaining = opts.remainingBySeriesUid[p.seriesUid] ?? 0;
    if (remaining <= 0) return;
    if (p.take > 0 && delivered(p.seriesUid) === 0) return; // asked, failed — not first
    if (!p.film && delivered(p.seriesUid) >= MAX_SLICES_PER_SERIES) return;
    eligible.push({ pick: p, planIndex });
  });
  if (eligible.length === 0) return [];

  // Breadth before depth: an untouched sequence outranks a second slice.
  eligible.sort((a, b) => {
    const aSeen = delivered(a.pick.seriesUid) > 0 ? 1 : 0;
    const bSeen = delivered(b.pick.seriesUid) > 0 ? 1 : 0;
    return aSeen - bSeen || a.planIndex - b.planIndex;
  });

  const given = new Map<string, number>();
  let progressed = true;
  while (want > 0 && progressed) {
    progressed = false;
    for (const { pick: p } of eligible) {
      if (want <= 0) break;
      const already = given.get(p.seriesUid) ?? 0;
      const ceiling = Math.min(
        opts.remainingBySeriesUid[p.seriesUid] ?? 0,
        p.film ? Number.MAX_SAFE_INTEGER : MAX_SLICES_PER_SERIES,
      );
      if (already >= ceiling) continue;
      given.set(p.seriesUid, already + 1);
      want -= 1;
      progressed = true;
    }
  }

  return eligible
    .filter(({ pick }) => (given.get(pick.seriesUid) ?? 0) > 0)
    .map(({ pick }) => ({
      ...pick,
      take: given.get(pick.seriesUid)!,
      reason: `${pick.reason} · fallback frame(s) replacing ${
        pick.film ? "an unreadable film sheet" : "a frame that could not be fetched"
      }`,
    }));
}

/**
 * Choose which instances to send to inference, with UID + frame provenance.
 * The decision is `planSeriesPick()`; this materialises it against a manifest,
 * so an Electronic film contributes whole sheets and a cross-sectional sequence
 * contributes evenly-spaced slices.
 */
export function selectImageAnchors(
  instances: InstanceRef[],
  opts: { modality?: string; maxImages?: number; strategy?: SelectionStrategy } = {},
): ImageAnchor[] {
  const groups = groupSeries(instances);
  if (groups.length === 0) return [];

  const picks = planSeriesPick(groups, {
    modality: opts.modality ?? instances.find((i) => i.modality)?.modality ?? "",
    maxImages: opts.maxImages ?? 20,
    strategy: opts.strategy,
  });

  const byUid = new Map(groups.map((g) => [g.seriesUid, g]));
  const anchors: ImageAnchor[] = [];
  for (const pick of picks) {
    if (pick.take <= 0) continue;
    const g = byUid.get(pick.seriesUid);
    if (!g?.instances.length) continue;
    for (const inst of chosenInstances(pick, g.instances)) {
      if (anchors.length >= Math.min(opts.maxImages ?? 20, 40)) break;
      anchors.push({
        seriesUid: g.seriesUid,
        sopUid: inst.sopUid,
        frameNumber: 1,
        ...(pick.film ? { isElectronicFilm: true } : {}),
      });
    }
  }
  return anchors;
}
