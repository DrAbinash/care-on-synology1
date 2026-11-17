/**
 * anatomicalOrder.ts — one cranio-caudal order for spine levels and regions.
 *
 * Two surfaces need the same answer. The workspace Impression sorter
 * (`artifacts/diagnostic-erp/src/lib/impressionPriority.ts`) has ranked L2 before L5 and
 * cervical before lumbar since spec §37. The Background AI Report Composer needs it too:
 * every structured observation row carries `region`, `level` and `anatomicalSection`, and
 * prose assembled in the order the boxes happened to be clicked can put L5-S1 above
 * L4-L5, so the anatomy reads backwards for however the radiologist worked. A second
 * copy of the table is how the two would start to disagree about which sentence names the
 * higher level, so the key lives here and both applications import it — the same move
 * `reportingRegion.ts` documents for the region vocabulary.
 *
 * Pure TypeScript: no React, no Express, no database — the same code runs in the browser
 * bundle and in the server bundle.
 */
import { familyFromRegion, spineSegmentFromRegion } from "../reportingRegion";

/** Spine order, so a tier tie resolves L2 before L5 and cervical before lumbar. */
const LEVEL_BASES = { c: 100, t: 200, l: 300, s: 400 } as const;

/**
 * Cranio-caudal key for one sentence or level label: the first `C`/`T`/`L`/`S` number it
 * names. `L4-L5` sorts on the L4, `T12` sorts before `L1`. A line with no level in it
 * returns `Number.MAX_SAFE_INTEGER` and so sorts last within its tier, which is where a
 * summary sentence or an unlocalised finding belongs.
 */
export function levelSortKey(line: string): number {
  const m = /\b([ctls])\s*(\d{1,2})\b/i.exec((line ?? "").trim());
  if (!m) return Number.MAX_SAFE_INTEGER;
  // The character class above admits exactly these four letters.
  const letter = m[1]!.toLowerCase() as keyof typeof LEVEL_BASES;
  return LEVEL_BASES[letter] + Number(m[2]);
}

/** Does a sentence or label name a spine level at all? */
export function namesSpineLevel(text: string | null | undefined): boolean {
  return levelSortKey(text ?? "") !== Number.MAX_SAFE_INTEGER;
}

/**
 * How far down the body a region sits, for the reports that carry more than one
 * (a combined cervical + lumbar study, a whole-spine screening, a brain report that
 * mentions the upper cervical cord). Derived from the shipped region vocabulary rather
 * than a new table, so a region name the clinic adds is classified here by the same
 * reading that classifies it everywhere else. An unknown or absent region is "no
 * opinion" and sorts last, beside the unlevelled rows.
 */
const FAMILY_RANK: Record<ReturnType<typeof familyFromRegion>, number> = {
  brain: 0,
  spine: 1,
  chest: 2,
  abdomen: 3,
  unknown: 9,
};

const SEGMENT_RANK: Record<string, number> = {
  cervical: 0,
  dorsal: 1,
  dorsolumbar: 2,
  lumbar: 3,
  whole: 4,
  generic: 9,
};

export type AnatomicallyOrderable = {
  region?: string | null;
  level?: string | null;
  /** The row's own prose — the fallback when the structured `level` was never resolved. */
  text?: string | null;
};

export type AnatomicalSortKey = {
  family: number;
  segment: number;
  level: number;
  /** Supplied position, so the sort is stable and equal anatomy keeps its chronology. */
  index: number;
};

export function anatomicalSortKey(row: AnatomicallyOrderable, index = 0): AnatomicalSortKey {
  const family = FAMILY_RANK[familyFromRegion(row.region)];
  const segment = family === 1 ? SEGMENT_RANK[spineSegmentFromRegion(row.region ?? "") ?? "generic"] ?? 9 : 0;
  // The structured field first: a row picked on the MRI level canvas knows its own
  // level. The sentence is the fallback, because a dictated or Quick Select row often
  // carries the level only in its wording.
  const level = levelSortKey(row.level ?? "") !== Number.MAX_SAFE_INTEGER
    ? levelSortKey(row.level ?? "")
    : levelSortKey(row.text ?? "");
  return { family, segment, level, index };
}

export function compareAnatomical(a: AnatomicalSortKey, b: AnatomicalSortKey): number {
  return (a.family - b.family) || (a.segment - b.segment) || (a.level - b.level) || (a.index - b.index);
}

/**
 * The same rows in anatomical order. Stable, and a no-op when nothing resolves an
 * anatomy, so a report whose rows name no region and no level comes back exactly as it
 * went in — reordering prose nobody localised is not an improvement, it is a surprise.
 */
export function orderAnatomically<T extends AnatomicallyOrderable>(rows: readonly T[]): T[] {
  return rows
    .map((row, index) => ({ row, key: anatomicalSortKey(row, index) }))
    .sort((a, b) => compareAnatomical(a.key, b.key))
    .map((x) => x.row);
}
