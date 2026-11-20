/**
 * Does the arriving X-ray film and the billed test name describe the same body
 * part?
 *
 * The keyword leg in `matchingEngine` compares whole whitespace-separated words,
 * which is right for `CHEST X-RAY` against `Chest PA` and useless against what
 * this clinic's Filmplus console actually writes. Measured on production (10
 * days to 19 Nov, unlinked CR/DX worklist rows): the film descriptions are
 *   `C-SpineAP` (18 rows), `Chest-AbdPA` (29), `Ped. ChestPA` (9),
 *   `AbdomenSupine KUB` (3), `SkullLAT` (2), `SinusesWaters` (1), `FingersAP` (1),
 *   `L-SpineAP` (1)
 * and the bills they belong to read
 *   `X-RAY CERVICAL SPINE AP/LAT`, `CHEST X-RAY`, `X-RAY KUB`, `X-RAY PNS`.
 * Not one of those pairs shares a word: `C-SpineAP` is a single token that the
 * word-level leg cannot match to `CERVICAL SPINE`, so the exam carries no weight
 * at all — which is exactly why two bills for the same patient on the same day
 * tie, the gap rule refuses both, and the film stays unlinked.
 *
 * So compare *concepts* instead of words. The console flattens the request form
 * into camelCase initials and hyphens (`C-Spine`, `AbdPA`), the bill desk keeps
 * the catalogue's prose, and both name projections (AP, PA, LAT, Erect, Supine,
 * Waters) that are not body parts. The tokeniser below undoes the console's
 * flattening; the dictionary then decides which words are regions.
 *
 * Deliberately not a concept: a bare `SPINE`. `C-Spine`, `LS Spine` and
 * `D-Spine` are three different films, and calling them one region would link
 * the wrong one with confidence — worse than scoring nothing.
 *
 * Pure: no database, no clock, no DICOM reader.
 */

export const EXAM_REGION_POINTS = 20;
/** Distinct from the keyword reason so the two legs cannot substitute. */
export const EXAM_REGION_REASON = "Billed exam names the same body region as the film";
export const EXAM_REGION_MISMATCH_PREFIX = "EXAM_REGION_MISMATCH";

type RegionConcept = { key: string; aliases: string[] };

/**
 * Aliases come from the clinic's own two vocabularies — the billed test names
 * and the console's study descriptions, both measured above — plus the limb and
 * joint regions a film desk books here routinely. An alias is matched as a whole
 * token (so short codes like `KUB`, `PNS`, `HSG`, `RGU` are only ever read as
 * themselves), as a stem inside one token, or — when it is written as two words
 * — as two adjacent tokens. Never as a substring of the whole string glued:
 * that reads `LSPINE` inside `CERVICAL SPINE`.
 */
const REGION_CONCEPTS: RegionConcept[] = [
  { key: "CHEST", aliases: ["CHEST", "THORAX"] },
  { key: "ABDOMEN", aliases: ["ABDOMEN", "ABD", "KUB", "BOWEL", "BLADDER"] },
  { key: "CERVICAL_SPINE", aliases: ["CERVICAL", "CSPINE", "C SPINE", "NECK"] },
  { key: "THORACIC_SPINE", aliases: ["THORACIC", "DORSL", "DORSAL", "DSPINE", "D SPINE", "TSPINE", "T SPINE"] },
  { key: "LUMBAR_SPINE", aliases: ["LUMBAR", "LSPINE", "L SPINE", "LS SPINE"] },
  { key: "SACRUM", aliases: ["SACRUM", "COCCYX"] },
  { key: "SKULL", aliases: ["SKULL", "HEAD"] },
  { key: "MASTOID", aliases: ["MASTOID", "PETROUS"] },
  { key: "SINUSES", aliases: ["PNS", "SINUS", "SINUSES", "PARANASAL", "WATERS"] },
  { key: "ORBIT", aliases: ["ORBIT", "ORBITA", "ZYGOMA", "FACIAL BONE"] },
  { key: "TMJ", aliases: ["TMJ", "TEMPORO MANDIBULAR", "TEMPOROMANDIBULAR"] },
  { key: "OPG", aliases: ["OPG", "PAN", "PANTOMOGRAM", "ORTHOPANTOMOGRAM", "DENTAL"] },
  { key: "SHOULDER", aliases: ["SHOULDER", "CLAVICLE", "SCAPULA", "ACROMIO"] },
  { key: "ELBOW", aliases: ["ELBOW"] },
  { key: "WRIST_HAND", aliases: ["WRIST", "HAND", "FINGER", "FINGERS", "THUMB"] },
  { key: "HIP", aliases: ["HIP"] },
  { key: "PELVIS", aliases: ["PELVIS", "ILIUM"] },
  { key: "RIBS", aliases: ["RIB", "RIBS", "STERNUM"] },
  { key: "FEMUR_KNEE", aliases: ["FEMUR", "KNEE", "PATELLA"] },
  { key: "LEG_ANKLE_FOOT", aliases: ["TIBIA", "FIBULA", "LEG", "ANKLE", "FOOT", "TOE"] },
  { key: "FOREARM", aliases: ["FOREARM", "RADIUS", "ULNA"] },
  { key: "HSG", aliases: ["HSG", "HYSTEROSALPINGOGRAPHY", "HISTEROSALPINGOGRAPHY", "TUBAL"] },
  { key: "UROGRAM", aliases: ["URETHROGRAM", "RGU", "MCU", "VCUG", "IVU", "IVP"] },
  { key: "FISTULOGRAM", aliases: ["FISTULOGRAM", "SINOGRAM"] },
];

/**
 * Console flattening undone, then separators to spaces.
 *
 * Order matters: camelCase boundaries are destroyed by uppercasing, and the
 * single-letter hyphen (`C-Spine`) must be glued before hyphens become spaces.
 */
export function examTokens(raw: string | null | undefined): string[] {
  const s = String(raw ?? "");
  if (!s.trim()) return [];
  const spaced = s
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([A-Z0-9])-(?=[A-Z0-9])/g, "$1");
  return spaced
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .split(" ")
    .filter(Boolean);
}

function aliasHit(alias: string, tokens: string[], tokenSet: Set<string>): boolean {
  const words = alias.toUpperCase().split(/\s+/).filter(Boolean);
  const key = words.join("");
  if (!key) return false;
  // `C-Spine` reaches us as the single glued token `CSPINE`, and `LS Spine` as
  // `LSSPINE` when the desk hyphenates it, so the space-free form is compared
  // token by token first.
  if (tokenSet.has(key)) return true;
  // Two-word aliases (`LS SPINE`, `FACIAL BONE`) are a sequence, not a substring.
  if (words.length > 1 && sequenceHit(words, tokens)) return true;
  // Stems inside one word: SINUS in SINUSES, FINGER in FINGERS, ANKLE in ANKLES.
  //
  // Deliberately never inside the whole string joined: that is what this line
  // replaced, and it matched across word boundaries — `CERVICAL SPINE` glued is
  // `CERVICALSPINE`, which contains `LSPINE`, and `THORACIC SPINE` contains
  // `CSPINE`. A cervical bill then also claimed the lumbar spine and a dorsal
  // bill also claimed the cervical, and the leg meant to break a tie between two
  // of the patient's own bills would have created false agreement between
  // different parts of the same body.
  if (key.length >= 4 && tokens.some((t) => t.includes(key))) return true;
  return false;
}

function sequenceHit(words: string[], tokens: string[]): boolean {
  for (let i = 0; i + words.length <= tokens.length; i++) {
    if (tokens.slice(i, i + words.length).join(" ") === words.join(" ")) return true;
  }
  return false;
}

/** Region concept keys named by this exam text, in dictionary order. */
export function examRegions(raw: string | null | undefined): string[] {
  const tokens = examTokens(raw);
  if (!tokens.length) return [];
  const tokenSet = new Set(tokens);
  return REGION_CONCEPTS.filter((c) => c.aliases.some((a) => aliasHit(a, tokens, tokenSet)))
    .map((c) => c.key);
}

export type ExamTextComparison = {
  filmRegions: string[];
  billRegions: string[];
  /** Both sides name at least one region and at least one region is common. */
  agree: boolean;
  /** Both sides name regions and none of them is common. */
  contradict: boolean;
};

/**
 * Silence is the third answer, and it is the common one: `XRAY AP/LAT`,
 * `X-RAY LAT` and `X RAY ERECT/SUPINE` are billed without a body part at all,
 * and a print-forward film description reads `Print Job dicom:…`. Neither side
 * may claim a region from that, so no points and no contradiction — a bill that
 * says nothing about the part must not be penalised into losing its own film.
 */
export function compareExamText(
  filmDescription: string | null | undefined,
  billTestName: string | null | undefined,
): ExamTextComparison {
  const filmRegions = examRegions(filmDescription);
  const billRegions = examRegions(billTestName);
  const shared = filmRegions.filter((r) => billRegions.includes(r));
  return {
    filmRegions,
    billRegions,
    agree: shared.length > 0,
    contradict: filmRegions.length > 0 && billRegions.length > 0 && shared.length === 0,
  };
}
