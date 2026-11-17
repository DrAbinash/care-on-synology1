/**
 * I4 — attaching a picture that no viewer capture door can reach.
 *
 * Until now a key image could enter a report in exactly two ways: the viewport
 * capture button and the Orthanc series picker. Both need CARE's own viewer to be
 * showing the image. A screenshot taken outside it — an outside hospital's film
 * photograph, an image on a referred patient's phone, a frame from a viewer the
 * bridge cannot read — had no door at all, and the radiologist's alternative was
 * to paste it into a Word document, which is precisely the workflow the MRI
 * Word-retirement ruling is trying to end.
 *
 * So the strip accepts a file and a clipboard paste. What it does NOT do is
 * invent a new kind of image: both doors post `sourceType: "UPLOAD"`, the same
 * label the legacy report page's upload already used, which
 * `PATIENT_DERIVED_IMAGE_SOURCES` (`lib/ai-providers/src/cloudImagePolicy.ts`)
 * already classifies as the patient's own pixels. That is what keeps a pasted
 * picture inside the clinic's cloud-egress rules instead of outside them —
 * an intake path that relabelled images as operator-supplied would be the widest
 * privacy hole in this feature, and it is the reason `OPERATOR_SUPPLIED` is not
 * accepted from this route at all.
 *
 * Only the classification lives here. The upload itself goes through
 * `uploadFrozenKeyImage`, the same helper both existing doors use.
 */

/** Mirrors `MAX_KEY_IMAGE_BYTES` in `routes/radiology-report-generator.ts:179`. */
export const KEY_IMAGE_INTAKE_MAX_BYTES = 8 * 1024 * 1024;

/** Mirrors `ALLOWED_IMAGE_MIME` in the same route. */
const INTAKE_MIME_BY_EXTENSION: Record<string, "image/jpeg" | "image/png" | "image/webp"> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

/**
 * The types a browser may declare for a picture CARE can store.
 *
 * `image/jpg` and `image/pjpeg` are not typos: Windows registers them, and a file
 * picked from disk arrives with whatever the OS said. All three mean JPEG, which is
 * also the only spelling the server's `ALLOWED_IMAGE_MIME` accepts — so the declared
 * type is normalised here rather than passed through to a 400.
 */
const INTAKE_MIME_BY_DECLARATION: Record<string, "image/jpeg" | "image/png" | "image/webp"> = {
  "image/jpeg": "image/jpeg",
  "image/jpg": "image/jpeg",
  "image/pjpeg": "image/jpeg",
  "image/png": "image/png",
  "image/webp": "image/webp",
};

/**
 * The declared types that mean "the browser knows nothing", so the extension is the
 * only evidence left. An explicit but different type is never overridden: a part
 * declared `application/pdf` named `brain.jpg` is a PDF, and relabelling it would
 * store the bytes under a MIME the server then trusts (the stored filename extension
 * comes from `file.mimetype`, not from the name).
 */
const UNKNOWN_DECLARATIONS = new Set(["", "application/octet-stream"]);

export type IntakeImage = {
  /** The bytes, re-typed when the browser gave the file no usable MIME. */
  file: File;
  mime: "image/jpeg" | "image/png" | "image/webp";
  filename: string;
};

export type IntakeRejection =
  /** Nothing in the selection or clipboard is a picture CARE can store. */
  | "not-an-image"
  /** A TIFF/BMP/HEIC/PDF: storable, but no vision model in this build reads it. */
  | "unsupported-format"
  /** Over the server's own inbound cap; refusing here beats a 400 after the upload. */
  | "too-large"
  /** An empty selection — a 0-byte file that would pass every other rule. */
  | "empty"
  /** The paste carried text as well as a picture, so the text paste was left alone. */
  | "clipboard-has-text";

/**
 * What one picked file or pasted blob is allowed to become.
 *
 * A screenshot arrives as `image/png` with a name like `image.png`; a file chosen
 * from disk can arrive with an empty `type` (the browser guessed nothing), so the
 * extension is the fallback and the File is rebuilt with the resolved type —
 * multer's `fileFilter` reads the MIME the client sends, and an empty one is a 400
 * that tells the radiologist nothing.
 */
export function classifyIntakeImage(
  input: { name?: string; type?: string; size?: number } | null | undefined,
): { ok: true; image: IntakeImage } | { ok: false; reason: IntakeRejection } {
  if (!input) return { ok: false, reason: "not-an-image" };
  const declared = (input.type ?? "").trim().toLowerCase();
  const extension = ((input.name ?? "").match(/\.([a-z0-9]+)$/i)?.[1] ?? "").toLowerCase();

  // What the browser declared, taken at face value whenever it declared something.
  let mime: "image/jpeg" | "image/png" | "image/webp" | null =
    INTAKE_MIME_BY_DECLARATION[declared] ?? null;
  // Only a silent declaration lets the filename speak for the bytes.
  if (!mime && UNKNOWN_DECLARATIONS.has(declared)) {
    mime = INTAKE_MIME_BY_EXTENSION[extension] ?? null;
  }

  if (!mime) {
    const namedLikeAPicture = UNKNOWN_DECLARATIONS.has(declared)
      && ["tiff", "tif", "heic", "heif", "bmp", "gif", "raw", "pdf"].includes(extension);
    if (declared.startsWith("image/") || namedLikeAPicture) {
      return { ok: false, reason: "unsupported-format" };
    }
    return { ok: false, reason: "not-an-image" };
  }

  const size = Number.isFinite(input.size) ? (input.size as number) : 0;
  if (size <= 0) return { ok: false, reason: "empty" };
  if (size > KEY_IMAGE_INTAKE_MAX_BYTES) return { ok: false, reason: "too-large" };

  const filename = (input.name ?? "").trim() || `key-image.${extension || "png"}`;
  return {
    ok: true,
    image: {
      // A File with the wrong or missing type is relabelled rather than refused:
      // the bytes are what the server reads, and the type only decides whether the
      // request is accepted at all.
      file: filename === input.name && declared === mime
        ? (input as File)
        : new File([input as Blob], filename, { type: mime }),
      mime,
      filename,
    },
  };
}

/**
 * The image a paste event carries, or null when the paste is not ours to take.
 *
 * The text rule is the point. A clipboard holding `text/plain` is somebody's
 * dictation, examination text or report snippet, and the caret was probably in a
 * findings box when they pressed Ctrl+V. Attaching a picture alongside it — or,
 * worse, letting this handler fire for a paste the text box was meant to receive —
 * makes the report's own intake unpredictable, so a paste that carries text is
 * left entirely to the browser.
 */
export function imageFromPaste(items: readonly DataTransferItem[]):
  | { ok: true; file: File }
  | { ok: false; reason: IntakeRejection } {
  let image: File | null = null;
  let hasText = false;
  for (const item of items) {
    if (item.kind !== "file") {
      if (item.kind === "string" && item.type === "text/plain") hasText = true;
      continue;
    }
    const file = item.getAsFile();
    if (!file) continue;
    if (!file.type.startsWith("image/")) continue;
    // First image wins. A clipboard carrying two pictures is not a thing any
    // screenshot tool produces, and guessing which one the radiologist meant is
    // worse than taking the one they put there first.
    image ??= file;
  }
  if (!image) return { ok: false, reason: "not-an-image" };
  if (hasText) return { ok: false, reason: "clipboard-has-text" };
  return { ok: true, file: image };
}

/**
 * What an intake refusal says.
 *
 * Every branch states that nothing was saved, because the upload is one POST that
 * either inserted the row or did not — the same rule `describeKeyImageUploadFailure`
 * holds for a failed send.
 */
export function describeIntakeRejection(
  reason: IntakeRejection,
): { title: string; description: string } {
  if (reason === "too-large") {
    return {
      title: "Picture too large",
      description: `Nothing was saved — the limit is ${Math.floor(KEY_IMAGE_INTAKE_MAX_BYTES / (1024 * 1024))} MB. Capture a smaller view, or crop it in the viewer first.`,
    };
  }
  if (reason === "unsupported-format") {
    return {
      title: "Format not supported",
      description:
        "Nothing was saved — CARE stores JPEG, PNG and WebP. Convert it, or capture the frame from the viewer instead.",
    };
  }
  if (reason === "empty") {
    return {
      title: "Picture is empty",
      description:
        "Nothing was saved — the file held no image. Take the screenshot again, or choose the file once more.",
    };
  }
  if (reason === "clipboard-has-text") {
    return {
      title: "Paste left as text",
      description:
        "The clipboard held typed text as well as a picture, so the text was pasted where it was going and no image was attached. Use Attach picture to pick the screenshot.",
    };
  }
  return {
    title: "Nothing to attach",
    description: "The clipboard did not hold a picture, so nothing was attached.",
  };
}

/** Input types that receive typed text, so a paste aimed at one is not ours. */
const EDITABLE_INPUT_TYPES = new Set([
  "text", "search", "url", "email", "tel", "password", "number", "date", "datetime-local",
]);

/**
 * Whether a paste event landed in something that takes words.
 *
 * This is the guard that keeps the intake from stealing dictation. A radiologist
 * pasting an outside report into the findings box is using the clipboard for
 * text, and an image that also happens to be on the clipboard must not be
 * attached, or taken as the paste, in that case.
 *
 * A checkbox is deliberately NOT editable: the strip's own AI ticks are
 * checkboxes, and a handler that skipped them would go silent exactly when the
 * radiologist is working in the strip and wants the next screenshot.
 */
export function isEditablePasteTarget(target: EventTarget | null): boolean {
  const el = target as
    | (HTMLElement & { tagName?: string; type?: string; isContentEditable?: boolean })
    | null;
  if (!el || typeof el.tagName !== "string") return false;
  const tag = el.tagName.toLowerCase();
  if (tag === "textarea") return true;
  if (tag === "input") return EDITABLE_INPUT_TYPES.has((el.type ?? "text").toLowerCase());
  return el.isContentEditable === true;
}

/** The caption an attached picture is stored with.
 *
 * Deliberately NOT the filename: a file from an outside hospital is often named
 * for its patient, and writing that string into this report's caption would put a
 * possibly-different patient's name into the clinical record through an intake
 * path nobody reviewed. The radiologist can edit the caption afterwards — that is
 * a deliberate act, with the name on screen in front of them.
 */
export function intakeCaption(origin: "paste" | "file"): string {
  return origin === "paste" ? "Pasted screenshot" : "Attached picture";
}

/** The multipart field names `POST /key-images` reads for this path. */
export function buildIntakeForm(
  image: IntakeImage,
  opts: { draftId: number; origin: "paste" | "file" },
): FormData {
  const fd = new FormData();
  fd.append("image", image.file, image.filename);
  fd.append("draftId", String(opts.draftId));
  // Patient-derived pixels, exactly as the legacy upload page labels them, so the
  // cloud egress policy treats a pasted screenshot with the same suspicion as a
  // DICOM frame.
  fd.append("sourceType", "UPLOAD");
  fd.append("caption", intakeCaption(opts.origin));
  fd.append("captionManual", "false");
  fd.append("includeInReport", "true");
  fd.append("capturedAt", new Date().toISOString());
  return fd;
}
