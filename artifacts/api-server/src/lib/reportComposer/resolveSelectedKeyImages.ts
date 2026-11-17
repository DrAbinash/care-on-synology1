/**
 * Secure resolution of frozen key images for SELECTED_IMAGES compose mode.
 * Never trusts client URLs; never logs image bytes.
 * Ownership is verified against authoritative draft/study context from the DB.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { db } from "@workspace/db";
import { radiologyReportKeyImagesTable } from "@workspace/db/schema";
import { inArray } from "drizzle-orm";
import {
  COMPOSER_MAX_SELECTED_KEY_IMAGES,
  type ComposerInputSnapshot,
  type SelectedKeyImageRef,
} from "./types";
import {
  isSafeKeyImageFilename,
  resolveKeyImageDiskPath,
  FROZEN_KEY_IMAGE_URL_PREFIX,
} from "../frozenKeyImages";
import {
  verifyKeyImageRowOwnership,
  type KeyImageOwnershipContext,
} from "./keyImageOwnership";

export const COMPOSER_MAX_IMAGE_BYTES = 2_500_000;
export const COMPOSER_MAX_TOTAL_IMAGE_BYTES = 8_000_000;

/** Why one selected image could not be used while the rest of the selection could. */
export type SkippedComposeImageReason =
  | "path_rejected"
  | "mime"
  | "unreadable"
  | "size"
  | "total_size";

export type SkippedComposeImage = {
  keyImageId: number;
  reason: SkippedComposeImageReason;
  /** Clinician-facing sentence. Never a path and never the bytes. */
  detail: string;
};

export type ResolvedComposeImage = {
  keyImageId: number;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  /** Raw base64 without data: prefix — for Ollama message.images only. */
  base64: string;
  bytes: number;
  observationId: string | null;
  caption: string;
  /**
   * `radiology_report_key_images.source_type`. `UNKNOWN` when the row does not
   * say, which the egress policy reads as patient-derived rather than as clearance.
   */
  sourceType: string;
};

export type ResolveComposeImagesResult =
  | {
      ok: true;
      images: ResolvedComposeImage[];
      selectedKeyImageIds: number[];
      linkedObservationIds: string[];
      /**
       * Selected images CARE could not read, in the order they were dropped.
       * A draft built from two of three requested pictures must say so — an
       * omitted image is clinically invisible otherwise, and the radiologist
       * would review the draft believing every picture they picked was used.
       */
      skipped: SkippedComposeImage[];
    }
  | {
      ok: false;
      safeError: string;
      detail?: string;
      selectedKeyImageIds: number[];
    };

function mimeFromFilename(name: string): "image/jpeg" | "image/png" | "image/webp" | null {
  const lower = name.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  return null;
}

/**
 * Resolve and load selected frozen key images for a compose job.
 * Re-validates ownership against authoritative draft/study/worklist/patient context.
 */
export async function resolveSelectedKeyImagesForCompose(opts: {
  snapshot: ComposerInputSnapshot;
  ownership: KeyImageOwnershipContext;
}): Promise<ResolveComposeImagesResult> {
  const refs = opts.snapshot.selectedKeyImages ?? [];
  const ids = refs.map((r) => r.keyImageId);
  const selectedKeyImageIds = [...ids];

  if (ids.length === 0) {
    return {
      ok: false,
      safeError: "selected_images_empty",
      detail: "SELECTED_IMAGES mode requires at least one selected key image.",
      selectedKeyImageIds,
    };
  }
  if (ids.length > COMPOSER_MAX_SELECTED_KEY_IMAGES) {
    return {
      ok: false,
      safeError: "selected_images_limit",
      detail: `At most ${COMPOSER_MAX_SELECTED_KEY_IMAGES} key images may be selected.`,
      selectedKeyImageIds,
    };
  }
  if (new Set(ids).size !== ids.length) {
    return {
      ok: false,
      safeError: "selected_images_duplicate",
      detail: "Duplicate key image IDs are not allowed.",
      selectedKeyImageIds,
    };
  }

  if (opts.ownership.draftId == null && opts.ownership.studyId == null) {
    return {
      ok: false,
      safeError: "selected_images_ownership_unverified",
      detail: "Cannot verify key-image ownership without an authoritative draft or study.",
      selectedKeyImageIds,
    };
  }

  const rows = await db
    .select()
    .from(radiologyReportKeyImagesTable)
    .where(inArray(radiologyReportKeyImagesTable.id, ids));

  if (rows.length !== ids.length) {
    return {
      ok: false,
      safeError: "selected_images_unresolved",
      detail: "One or more selected key images were not found.",
      selectedKeyImageIds,
    };
  }

  const byId = new Map(rows.map((r) => [r.id, r]));
  const images: ResolvedComposeImage[] = [];
  const skipped: SkippedComposeImage[] = [];
  const linkedObservationIds: string[] = [];
  let totalBytes = 0;

  for (const ref of refs) {
    const row = byId.get(ref.keyImageId);
    if (!row) {
      return {
        ok: false,
        safeError: "selected_images_unresolved",
        selectedKeyImageIds,
      };
    }

    const owned = verifyKeyImageRowOwnership(
      {
        id: row.id,
        draftId: row.draftId ?? null,
        studyId: row.studyId ?? null,
        patientId: row.patientId ?? null,
      },
      opts.ownership,
    );
    // An image belonging to a DIFFERENT patient is never dropped-and-continued.
    // Skipping it would be the quieter choice, and the wrong one: the selection
    // then carries a wrong-patient reference that the review screen never sees.
    // A refusal names the event in the job row.
    if (!owned.ok) {
      return {
        ok: false,
        safeError: owned.safeError,
        detail: owned.detail,
        selectedKeyImageIds,
      };
    }

    // Never use client caption/UID metadata as ownership evidence — only for prompt context.
    //
    // Everything below this line is an STORAGE/FORMAT condition on ONE picture, not a
    // security verdict, so it drops that picture and keeps the rest. The old code
    // returned on the first failure, which meant one stale file — a capture whose
    // bytes never landed on this container's layer, a 20-year-old JPEG over the size
    // cap — discarded the two good images the radiologist also selected, and the
    // refusal named none of them.
    const unusable = (reason: SkippedComposeImageReason, detail: string) =>
      skipped.push({ keyImageId: row.id, reason, detail });

    const abs = resolveKeyImageDiskPath(row.imageUrl);
    if (!abs) {
      unusable(
        "path_rejected",
        "Its file location failed CARE's safety checks, so it was not read.",
      );
      continue;
    }
    const base = path.basename(abs);
    if (!isSafeKeyImageFilename(base) || !abs.includes("radiology-key-images")) {
      unusable(
        "path_rejected",
        "Its file location failed CARE's safety checks, so it was not read.",
      );
      continue;
    }
    const mime = mimeFromFilename(base);
    if (!mime) {
      unusable("mime", "Its file format is not one a vision model can read.");
      continue;
    }

    let buf: Buffer;
    try {
      buf = await fs.readFile(abs);
    } catch {
      unusable(
        "unreadable",
        "Its file is missing from storage or could not be opened.",
      );
      continue;
    }
    if (buf.byteLength <= 0 || buf.byteLength > COMPOSER_MAX_IMAGE_BYTES) {
      unusable(
        "size",
        `It is ${
          buf.byteLength <= 0
            ? "empty"
            : `${(buf.byteLength / 1_000_000).toFixed(1)} MB`
        }, over the ${COMPOSER_MAX_IMAGE_BYTES / 1_000_000} MB per-image limit.`,
      );
      continue;
    }
    if (totalBytes + buf.byteLength > COMPOSER_MAX_TOTAL_IMAGE_BYTES) {
      unusable(
        "total_size",
        "Together with the images already loaded it exceeds the total size allowed for one request.",
      );
      continue;
    }
    totalBytes += buf.byteLength;

    const obsId = row.observationId ?? null;
    if (obsId) linkedObservationIds.push(obsId);

    images.push({
      keyImageId: row.id,
      mimeType: mime,
      base64: buf.toString("base64"),
      bytes: buf.byteLength,
      observationId: obsId,
      caption: (row.caption ?? ref.caption ?? "").trim(),
      // Provenance travels with the bytes. Without it the egress policy can only
      // ask "how many images", which cannot tell a radiologist's screenshot of a
      // real patient from a phantom an operator typed in — and Stage 1's answer
      // for the first one is "it does not leave the building".
      sourceType: (row.sourceType ?? "UNKNOWN").trim() || "UNKNOWN",
    });
  }

  // Nothing usable survived. The old single-image code is back, so an operator
  // reading the job sees the same code as before for the same overall condition —
  // just now chosen from what actually happened to each picture.
  if (images.length === 0) {
    const first = skipped[0];
    const safeError =
      first?.reason === "mime"
        ? "selected_images_mime"
        : first?.reason === "size"
          ? "selected_images_size"
          : first?.reason === "total_size"
            ? "selected_images_total_size"
            : "selected_images_unreadable";
    return {
      ok: false,
      safeError,
      detail:
        selectedKeyImageIds.length === 1
          ? `Selected key image ${first ? "was unusable: " + first.detail : "could not be read"}.`
          : `None of the ${selectedKeyImageIds.length} selected key images could be read — ${skipped
              .map((s) => s.detail.toLowerCase())
              .join("; ")}.`,
      selectedKeyImageIds,
    };
  }

  return {
    ok: true,
    images,
    selectedKeyImageIds,
    linkedObservationIds: [...new Set(linkedObservationIds)],
    skipped,
  };
}

/** Pure helpers exported for unit tests (no DB). */
export function assertSelectedKeyImageRefsSafe(refs: SelectedKeyImageRef[]): string | null {
  if (refs.length > COMPOSER_MAX_SELECTED_KEY_IMAGES) return "selected_images_limit";
  const ids = refs.map((r) => r.keyImageId);
  if (new Set(ids).size !== ids.length) return "selected_images_duplicate";
  for (const r of refs) {
    if (!Number.isFinite(r.keyImageId) || r.keyImageId <= 0) return "selected_images_invalid_id";
  }
  return null;
}

export function isComposerKeyImageUrl(url: string): boolean {
  return typeof url === "string" && url.startsWith(FROZEN_KEY_IMAGE_URL_PREFIX);
}
