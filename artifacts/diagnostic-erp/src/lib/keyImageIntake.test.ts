/**
 * I4 — the key-image intake gate, tested as the privacy/safety boundary it is.
 *
 * These four rules are the whole reason a pasted screenshot is allowed into a
 * clinical report at all, so each one is pinned against the failure it prevents:
 * a picture relabelled as operator-supplied (cloud egress bypass), a patient's
 * name carried in from a filename, a paste that steals somebody's dictation, and
 * a refusal that says "upload failed" without saying nothing was saved.
 */
import { describe, expect, it } from "vitest";
import {
  KEY_IMAGE_INTAKE_MAX_BYTES,
  buildIntakeForm,
  classifyIntakeImage,
  describeIntakeRejection,
  imageFromPaste,
  intakeCaption,
  isEditablePasteTarget,
} from "./keyImageIntake";

function file(name: string, type: string, bytes = 2048): File {
  return new File([new Uint8Array(bytes)], name, { type });
}

/** A stand-in for one `ClipboardEvent.clipboardData.items` entry. */
function pasteItem(kind: "file" | "string", type: string, f?: File) {
  return {
    kind,
    type,
    getAsFile: () => f ?? null,
  } as unknown as DataTransferItem;
}

describe("classifyIntakeImage — what may become a key image", () => {
  it("accepts a screenshot that already carries its MIME", () => {
    const f = file("image.png", "image/png");
    const r = classifyIntakeImage(f);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.image.mime).toBe("image/png");
    expect(r.image.filename).toBe("image.png");
    // The same object, not a copy: no re-encode, no second allocation of pixels.
    expect(r.image.file).toBe(f);
  });

  it("relabels a disk file the browser gave no MIME, instead of 400ing on it", () => {
    // multer's fileFilter reads the type the CLIENT sends. A Windows file picked
    // from a network share routinely arrives with type "", and a 400 naming the
    // fileFilter is not a sentence a radiologist can act on.
    const r = classifyIntakeImage(file("phone-photo.JPG", ""));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.image.mime).toBe("image/jpeg");
    expect(r.image.file.type).toBe("image/jpeg");
    expect(r.image.filename).toBe("phone-photo.JPG");
  });

  it.each([
    ["image/jpeg", "jpeg"],
    ["image/jpg", "jpg"],
    ["image/pjpeg", "jpg"],
    ["image/png", "png"],
    ["image/webp", "webp"],
  ])("normalises the Windows spelling %s and sends it as the type the server accepts", (type, ext) => {
    const r = classifyIntakeImage(file(`capture.${ext}`, type));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // The route's ALLOWED_IMAGE_MIME is exactly these three spellings, and the
    // stored file extension is derived from the part's mimetype. So image/jpg has
    // to leave here as image/jpeg or the upload 400s on a type Windows invented.
    expect(r.image.mime).toBe(ext === "webp" ? "image/webp" : ext === "png" ? "image/png" : "image/jpeg");
    expect(r.image.file.type).toBe(r.image.mime);
  });

  it("does not let a filename overrule what the browser declared", () => {
    // Relabelling by extension is for a silent declaration only. A part typed
    // application/pdf named brain.jpg is a PDF, and the server trusts the type it
    // is sent when it picks the stored extension.
    const r = classifyIntakeImage(file("brain.jpg", "application/pdf"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("not-an-image");
  });

  it("names a picture format by extension when the browser said nothing", () => {
    const r = classifyIntakeImage({ name: "outside-film.tiff", type: "", size: 500 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("unsupported-format");
  });

  it("refuses a picture format no vision model in this build reads", () => {
    for (const [name, type] of [
      ["outside-film.tiff", "image/tiff"],
      ["iphone-picture.heic", "image/heic"],
      ["brain.bmp", "image/bmp"],
      ["scan.gif", "image/gif"],
    ]) {
      const r = classifyIntakeImage(file(name, type));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe("unsupported-format");
    }
  });

  it("refuses a document, not an image", () => {
    const r = classifyIntakeImage(file("outside-report.pdf", "application/pdf"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("not-an-image");
  });

  it("refuses a file with neither a usable type nor a usable extension", () => {
    expect(classifyIntakeImage({ name: "no-extension", type: "", size: 500 }).ok).toBe(false);
    expect(classifyIntakeImage(null).ok).toBe(false);
    expect(classifyIntakeImage(undefined).ok).toBe(false);
  });

  it("refuses an empty file rather than storing a 0-byte key image", () => {
    const r = classifyIntakeImage(file("blank.png", "image/png", 0));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("empty");
  });

  it("refuses at the server's own inbound cap, before the bytes go out", () => {
    // The route caps at MAX_KEY_IMAGE_BYTES. A client-side refusal at the same
    // number means the multipart body never crosses the network.
    const atLimit = KEY_IMAGE_INTAKE_MAX_BYTES;
    expect(
      classifyIntakeImage({ name: "a.png", type: "image/png", size: atLimit }).ok,
    ).toBe(true);
    const r = classifyIntakeImage({ name: "a.png", type: "image/png", size: atLimit + 1 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("too-large");
  });

  it("never invents a filename that could carry a patient identity", () => {
    const r = classifyIntakeImage({ name: "  ", type: "image/png", size: 10 });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.image.filename).toBe("key-image.png");
  });
});

describe("imageFromPaste — a picture paste and a text paste are different acts", () => {
  it("takes the picture when the clipboard holds only a picture", () => {
    const f = file("clipboard.png", "image/png");
    const r = imageFromPaste([pasteItem("file", "image/png", f)]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.file).toBe(f);
  });

  it("leaves the paste alone when the clipboard also holds typed text", () => {
    // The radiologist is pasting an outside report into a findings box. Attaching
    // the screenshot that happened to be on the clipboard first would change what
    // the report contains without anyone asking it to.
    const f = file("clipboard.png", "image/png");
    const r = imageFromPaste([
      pasteItem("string", "text/plain"),
      pasteItem("file", "image/png", f),
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("clipboard-has-text");
  });

  it("reports nothing-to-attach when the clipboard held no picture", () => {
    const r = imageFromPaste([pasteItem("string", "text/plain")]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("not-an-image");
  });

  it("ignores a pasted non-image file", () => {
    const r = imageFromPaste([
      pasteItem("file", "application/pdf", file("report.pdf", "application/pdf")),
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("not-an-image");
  });

  it("takes the first image, never a guess between two", () => {
    const first = file("first.png", "image/png");
    const second = file("second.png", "image/png");
    const r = imageFromPaste([
      pasteItem("file", "image/png", first),
      pasteItem("file", "image/png", second),
    ]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.file).toBe(first);
  });
});

describe("isEditablePasteTarget — the strip never eats dictation", () => {
  it("recognises the controls that take words", () => {
    for (const el of [
      { tagName: "TEXTAREA" },
      { tagName: "INPUT", type: "text" },
      { tagName: "INPUT" }, // an input with no type attribute defaults to text
      { tagName: "INPUT", type: "SEARCH" },
      { tagName: "DIV", isContentEditable: true },
    ]) {
      expect(isEditablePasteTarget(el as unknown as EventTarget)).toBe(true);
    }
  });

  it("does not treat the strip's own AI tick-boxes as a text target", () => {
    // If a checkbox counted as editable, the paste handler would go silent
    // exactly when the radiologist is working in the strip.
    for (const el of [
      { tagName: "INPUT", type: "checkbox" },
      { tagName: "INPUT", type: "radio" },
      { tagName: "BUTTON" },
      { tagName: "DIV" },
      { tagName: "DIV", isContentEditable: false },
    ]) {
      expect(isEditablePasteTarget(el as unknown as EventTarget)).toBe(false);
    }
  });

  it("answers false for nothing and for non-elements", () => {
    expect(isEditablePasteTarget(null)).toBe(false);
    expect(isEditablePasteTarget({} as unknown as EventTarget)).toBe(false);
    expect(isEditablePasteTarget("textarea" as unknown as EventTarget)).toBe(false);
  });
});

describe("intakeCaption — a caption is written by CARE, not by the filename", () => {
  it("states the origin and nothing else", () => {
    expect(intakeCaption("paste")).toBe("Pasted screenshot");
    expect(intakeCaption("file")).toBe("Attached picture");
  });

  it("keeps a patient-named file out of the clinical record", () => {
    // An outside hospital exports named for its patient. Whatever the filename,
    // the caption the report stores must not contain it.
    const synthetic = "SMITH-JOHN-CT-BRAIN-112233.png";
    const fd = buildIntakeForm(
      { file: file(synthetic, "image/png"), mime: "image/png", filename: synthetic },
      { draftId: 42, origin: "file" },
    );
    const caption = String(fd.get("caption"));
    expect(caption).toBe("Attached picture");
    expect(caption.toLowerCase()).not.toContain("smith");
    expect(caption).not.toContain(synthetic);
  });
});

describe("buildIntakeForm — the same intake the server already audits", () => {
  const image = {
    file: file("capture.png", "image/png"),
    mime: "image/png" as const,
    filename: "capture.png",
  };

  it("labels the picture UPLOAD, never OPERATOR_SUPPLIED", () => {
    // PATIENT_DERIVED_IMAGE_SOURCES treats UPLOAD as the patient's own pixels, so
    // a pasted screenshot falls under the clinic's cloud-egress rules. An intake
    // path that could relabel a picture as operator-supplied would let anyone with
    // a clipboard send patient images to a cloud model.
    const fd = buildIntakeForm(image, { draftId: 7, origin: "paste" });
    expect(fd.get("sourceType")).toBe("UPLOAD");
    expect(String(fd.get("sourceType"))).not.toBe("OPERATOR_SUPPLIED");
  });

  it("sends no viewer, because no viewer took this picture", () => {
    // parseViewer() accepts only frames / ohif / weasis and 400s on anything else.
    const fd = buildIntakeForm(image, { draftId: 7, origin: "file" });
    expect(fd.get("viewer")).toBeNull();
  });

  it("carries the fields the route reads and no DICOM identity", () => {
    const fd = buildIntakeForm(image, { draftId: 7, origin: "file" });
    expect(fd.get("draftId")).toBe("7");
    expect(fd.get("includeInReport")).toBe("true");
    expect(fd.get("captionManual")).toBe("false");
    expect(() => new Date(String(fd.get("capturedAt"))).toISOString()).not.toThrow();
    for (const absent of [
      "studyId",
      "patientId",
      "accessionNumber",
      "studyInstanceUid",
      "seriesInstanceUid",
      "sopInstanceUid",
      "observationId",
    ]) {
      expect(fd.get(absent)).toBeNull();
    }
  });

  it("announces that nothing was saved in every refusal", () => {
    for (const reason of [
      "not-an-image",
      "unsupported-format",
      "too-large",
      "empty",
      "clipboard-has-text",
    ] as const) {
      const said = describeIntakeRejection(reason);
      expect(said.title.trim().length).toBeGreaterThan(0);
      expect(said.description).toMatch(/Nothing was saved|nothing was attached|no image was attached/i);
    }
    // The cap quoted back to the operator is the cap the code enforced.
    expect(describeIntakeRejection("too-large").description).toContain("8 MB");
  });
});
