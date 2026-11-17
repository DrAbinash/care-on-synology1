/**
 * I2 — one unreadable picture no longer discards the rest of the selection.
 *
 * Measured against the clinic's own storage: a key-image row can outlive its bytes.
 * #1280 found 42 of 46 captures missing from the container layer, and a compose
 * against such a row used to answer `selected_images_unreadable` for the WHOLE job,
 * so the two pictures that were present never reached the model either, and the
 * refusal named none of them. The radiologist saw "AI failed", not "image #41 is
 * gone and the draft you are reviewing came from the other two".
 *
 * This is a DB + real-filesystem suite on purpose. Every branch below is a
 * condition on a stored file — a deleted byte blob, an over-cap JPEG, a URL whose
 * name fails the path guard — and a mock of `fs.readFile` would test my guess at
 * those conditions rather than the conditions.
 *
 * Skips without DATABASE_URL. A skipped file is not a pass: check the run's
 * `[SKIP]` line before reporting green.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  radiologyReportDraftsTable,
  radiologyReportKeyImagesTable,
} from "@workspace/db/schema";
import { hasDatabaseUrl } from "../../testSupport/apiTestApp";
import { FROZEN_KEY_IMAGE_DIR } from "../frozenKeyImages";
import {
  COMPOSER_MAX_IMAGE_BYTES,
  COMPOSER_MAX_TOTAL_IMAGE_BYTES,
  resolveSelectedKeyImagesForCompose,
} from "./resolveSelectedKeyImages";
import { parseComposerSnapshot } from "./types";
import type { KeyImageOwnershipContext } from "./keyImageOwnership";

// A real 1×1 JPEG. The composer's own gate is the filename's extension, but bytes
// that could not be a picture would make the test a lie about a clinic capture.
const JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAGcP//Z",
  "base64",
);

const dbReady = hasDatabaseUrl();

describe.skipIf(!dbReady)("SELECTED_IMAGES partial use (DB, real files)", () => {
  const marker = `partial-${randomUUID().slice(0, 8)}`;
  const writtenFiles: string[] = [];
  const imageIds: number[] = [];
  let draftId = 0;
  let foreignDraftId = 0;

  const ownership: KeyImageOwnershipContext = {
    draftId: 0,
    studyId: 50,
    worklistId: 900,
    patientId: 7,
    draftStudyId: 50,
    draftWorklistId: 900,
    draftPatientId: 7,
  };

  async function writeFile(name: string, bytes: Buffer): Promise<string> {
    await fs.mkdir(FROZEN_KEY_IMAGE_DIR, { recursive: true });
    const abs = path.join(FROZEN_KEY_IMAGE_DIR, name);
    await fs.writeFile(abs, bytes);
    writtenFiles.push(abs);
    return `/uploads/radiology-key-images/${name}`;
  }

  async function addRow(imageUrl: string, caption: string): Promise<number> {
    const [row] = await db
      .insert(radiologyReportKeyImagesTable)
      .values({
        draftId,
        studyId: 50,
        patientId: 7,
        imageUrl,
        thumbnailUrl: imageUrl,
        caption,
        sourceType: "UPLOAD",
      })
      .returning();
    imageIds.push(row.id);
    return row.id;
  }

  /** A selection in the order the radiologist clicked it. */
  function snapshotFor(ids: number[]) {
    return parseComposerSnapshot({
      studyId: 50,
      worklistId: 900,
      aiMode: "SELECTED_IMAGES",
      findings: "Fazekas grade 1.",
      impression: "",
      recommendation: "",
      observations: [],
      selectedKeyImages: ids.map((keyImageId) => ({ keyImageId, caption: "" })),
    });
  }

  let goodA = 0;
  let goodB = 0;
  let missingFileId = 0;
  let pathRejectedId = 0;
  let oversizeId = 0;
  let foreignPatientImageId = 0;
  const bigIds: number[] = [];

  beforeAll(async () => {
    const [draft] = await db
      .insert(radiologyReportDraftsTable)
      .values({
        status: "DRAFT",
        studyName: `Partial ${marker}`,
        modality: "MR",
        studyId: 50,
        patientId: 7,
        worklistId: 900,
        rawFindings: "x",
        impression: "[]",
      })
      .returning();
    draftId = draft.id;
    ownership.draftId = draftId;

    const [foreign] = await db
      .insert(radiologyReportDraftsTable)
      .values({
        status: "DRAFT",
        studyName: `Foreign ${marker}`,
        modality: "MR",
        studyId: 999,
        patientId: 999,
        worklistId: 999,
        rawFindings: "y",
        impression: "[]",
      })
      .returning();
    foreignDraftId = foreign.id;

    goodA = await addRow(await writeFile(`${marker}-a.jpg`, JPEG), "good a");
    goodB = await addRow(await writeFile(`${marker}-b.jpg`, JPEG), "good b");

    // The exact production shape: the row survived, the bytes did not.
    const doomedUrl = await writeFile(`${marker}-gone.jpg`, JPEG);
    missingFileId = await addRow(doomedUrl, "deleted after attaching");
    const doomedAbs = path.join(FROZEN_KEY_IMAGE_DIR, `${marker}-gone.jpg`);
    await fs.unlink(doomedAbs);
    writtenFiles.splice(writtenFiles.indexOf(doomedAbs), 1);

    // A name the path guard refuses — no file needed, it is never opened.
    pathRejectedId = await addRow(`/uploads/radiology-key-images/${marker}-notes.txt`, "not a picture");

    oversizeId = await addRow(
      await writeFile(`${marker}-huge.jpg`, Buffer.alloc(COMPOSER_MAX_IMAGE_BYTES + 1, 0x41)),
      "over the per-image cap",
    );

    // Four images that individually pass the per-image cap but together cross the
    // cap for one request.
    const each = Math.floor(COMPOSER_MAX_IMAGE_BYTES * 0.9);
    for (let i = 0; i < 4; i += 1) {
      const id = await addRow(
        await writeFile(`${marker}-total-${i}.jpg`, Buffer.alloc(each, 0x42)),
        `large ${i}`,
      );
      bigIds.push(id);
    }

    const foreignUrl = await writeFile(`${marker}-foreign.jpg`, JPEG);
    const [foreignRow] = await db
      .insert(radiologyReportKeyImagesTable)
      .values({
        draftId: foreignDraftId,
        studyId: 999,
        patientId: 999,
        imageUrl: foreignUrl,
        thumbnailUrl: foreignUrl,
        caption: "another patient",
        sourceType: "UPLOAD",
      })
      .returning();
    foreignPatientImageId = foreignRow.id;
    imageIds.push(foreignPatientImageId);
  });

  afterAll(async () => {
    if (imageIds.length) {
      await db
        .delete(radiologyReportKeyImagesTable)
        .where(inArray(radiologyReportKeyImagesTable.id, imageIds));
    }
    for (const id of [draftId, foreignDraftId]) {
      if (id) await db.delete(radiologyReportDraftsTable).where(eq(radiologyReportDraftsTable.id, id));
    }
    for (const f of writtenFiles) await fs.unlink(f).catch(() => undefined);
  });

  it("reads the good images and reports the one it could not", async () => {
    const r = await resolveSelectedKeyImagesForCompose({
      snapshot: snapshotFor([goodA, missingFileId, goodB]),
      ownership,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.images.map((i) => i.keyImageId).sort()).toEqual([goodA, goodB].sort());
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0].keyImageId).toBe(missingFileId);
    expect(r.skipped[0].reason).toBe("unreadable");
    expect(r.selectedKeyImageIds).toEqual([goodA, missingFileId, goodB]);
  });

  it("keeps the skipped count and the loaded count honest", async () => {
    // The panel's sentence is `${images.length} of ${selectedKeyImageIds.length}`.
    // If either drifted, a draft would claim pictures it never saw.
    const r = await resolveSelectedKeyImagesForCompose({
      snapshot: snapshotFor([goodA, missingFileId, pathRejectedId, goodB]),
      ownership,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.images).toHaveLength(2);
    expect(r.selectedKeyImageIds).toHaveLength(4);
    expect(r.skipped).toHaveLength(2);
    expect(r.skipped.map((s) => s.reason)).toEqual(["unreadable", "path_rejected"]);
  });

  it("names the dropped image by id, never by a path or its bytes", async () => {
    // `detail` is written into the job row and read by the panel. A filesystem
    // path in a clinician-facing field is an information leak and useless besides.
    const r = await resolveSelectedKeyImagesForCompose({
      snapshot: snapshotFor([goodA, missingFileId, oversizeId]),
      ownership,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    for (const s of r.skipped) {
      expect(s.detail.length).toBeGreaterThan(10);
      expect(s.detail).not.toMatch(/[\\/]/);
      expect(s.detail).not.toContain("radiology-key-images");
      expect(s.detail).not.toContain(marker);
    }
    expect(r.skipped.find((s) => s.keyImageId === oversizeId)?.reason).toBe("size");
  });

  it("still refuses a selection that contains another patient's image", async () => {
    // This is the one branch that must NOT drop-and-continue. A cross-patient
    // reference left in the selection is invisible on the review screen, so the
    // quiet choice was the wrong one: the job is refused outright.
    const r = await resolveSelectedKeyImagesForCompose({
      snapshot: snapshotFor([goodA, foreignPatientImageId, goodB]),
      ownership,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.safeError).toMatch(/ownership_unverified|cross_draft|cross_study/);
  });

  it("refuses with the reason that actually applies when nothing could be read", async () => {
    const r = await resolveSelectedKeyImagesForCompose({
      snapshot: snapshotFor([missingFileId, pathRejectedId]),
      ownership,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.safeError).toBe("selected_images_unreadable");
    expect(r.detail).toContain("2");
    expect(r.selectedKeyImageIds).toEqual([missingFileId, pathRejectedId]);
  });

  it("reports the format reason when a single unreadable image is the whole selection", async () => {
    const r = await resolveSelectedKeyImagesForCompose({
      snapshot: snapshotFor([oversizeId]),
      ownership,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.safeError).toBe("selected_images_size");
    // The single-image sentence quotes the size the operator could otherwise only
    // get from the server log.
    expect(r.detail).toMatch(/2\.5 MB/);
  });

  it("drops only the image that crosses the total request cap", async () => {
    const r = await resolveSelectedKeyImagesForCompose({
      snapshot: snapshotFor(bigIds),
      ownership,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.images).toHaveLength(3);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0].keyImageId).toBe(bigIds[3]);
    expect(r.skipped[0].reason).toBe("total_size");
    let loaded = 0;
    for (const img of r.images) loaded += img.bytes;
    expect(loaded).toBeLessThanOrEqual(COMPOSER_MAX_TOTAL_IMAGE_BYTES);
  });

  it("attaches provenance to every image it did read", async () => {
    const r = await resolveSelectedKeyImagesForCompose({
      snapshot: snapshotFor([goodA, missingFileId]),
      ownership,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    for (const img of r.images) {
      expect(img.sourceType).toBe("UPLOAD");
      expect(img.mimeType).toBe("image/jpeg");
      expect(img.base64.length).toBeGreaterThan(0);
    }
  });
});

describe("SELECTED_IMAGES partial use (DB gate)", () => {
  it("documents whether DATABASE_URL was available", () => {
    if (!dbReady) {
      console.warn("[SKIP] DATABASE_URL unset — selected-images partial-use tests did not run");
    }
    expect(typeof dbReady).toBe("boolean");
  });
});
