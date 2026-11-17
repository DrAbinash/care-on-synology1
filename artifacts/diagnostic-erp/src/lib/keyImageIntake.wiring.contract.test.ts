/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * PR1 — the image-intake doors are wired, not merely written.
 *
 * This workspace has no component-rendering harness, so a component's behaviour can
 * only be bound the way the rest of this repo does it (see
 * `radiologistUxPhaseC.contract.test.ts`): an assertion anchored on a syntactic
 * marker, bounded to the function it is inside. That is worth doing here because
 * every defect this file pins is a wiring one, not a logic one — the classifier in
 * `keyImageIntake.ts` is unit-tested to death, and a perfect classifier behind a
 * listener that never fires, or behind an upload that enrols the picture in the AI
 * draft by itself, is still the feature not working.
 *
 * The cross-artifact assertions derive their expected values from the server's own
 * literals rather than repeating them. An intake that offered HEIC because someone
 * added it to a dropdown two directories away would otherwise look consistent to a
 * test that hardcoded the same three formats twice.
 */
const HERE = dirname(fileURLToPath(import.meta.url)); // artifacts/diagnostic-erp/src/lib
const ERP_SRC = resolve(HERE, "..");
const REPO = resolve(HERE, "../../../..");
const read = (p: string) => readFileSync(p, "utf8");

const src = (...p: string[]) => read(resolve(ERP_SRC, ...p));

const rail = src("components", "radiology", "FrozenKeyImagesRail.tsx");
const intake = src("lib", "keyImageIntake.ts");
const clinicalUi = src("hooks", "radiology-workspace", "useWorkspaceClinicalUi.tsx");
const legacyPage = src("pages", "RadiologyReportGenerator.tsx");

const serverRoute = read(resolve(REPO, "artifacts/api-server/src/routes/radiology-report-generator.ts"));
const cloudPolicy = read(resolve(REPO, "lib/ai-providers/src/cloudImagePolicy.ts"));

/** The `attachIntake` callback, from its declaration to the paste effect below it. */
function intakeBody(): string {
  const start = rail.indexOf("const attachIntake");
  const end = rail.indexOf("Ctrl+V for a screenshot", start);
  expect(start, "attachIntake is gone").toBeGreaterThan(-1);
  expect(end, "the intake callback's end marker moved").toBeGreaterThan(start);
  return rail.slice(start, end);
}

/** The document `paste` handler, from its declaration to the removeEventListener. */
function pasteBody(): string {
  const start = rail.indexOf("const onPaste =");
  const end = rail.indexOf('document.removeEventListener("paste"', start);
  expect(start, "the paste handler is gone").toBeGreaterThan(-1);
  expect(end, "the paste listener is not removed on unmount").toBeGreaterThan(start);
  return rail.slice(start, end);
}

describe("the clipboard door fires where a screenshot actually lands", () => {
  it("listens on the document, and cleans the listener up", () => {
    expect(rail).toContain('document.addEventListener("paste", onPaste)');
    expect(rail).toContain('document.removeEventListener("paste", onPaste)');
    // Not on the strip or the hidden input: after taking a screenshot the focus is
    // wherever the radiologist last clicked, often inside the OHIF iframe, so a
    // target-scoped listener would never run for the case it exists for.
    expect(rail).not.toMatch(/Ref\.current\?\.addEventListener\("paste"/);
    expect(rail).not.toContain("onPaste={");
  });

  it("yields to a focused text field before it takes the clipboard", () => {
    const body = pasteBody();
    const guard = body.indexOf("isEditablePasteTarget(event.target)");
    expect(guard).toBeGreaterThan(-1);
    expect(body.indexOf("attachIntake"), "a picture was attached over a caret in a text box").toBeGreaterThan(guard);
    expect(body.indexOf("event.preventDefault()"), "the browser's paste was cancelled in a text field").toBeGreaterThan(guard);
    // The guard understands the fields that carry clinical text, and only those.
    expect(intake).toContain('if (tag === "textarea") return true;');
    expect(intake).toContain('EDITABLE_INPUT_TYPES.has((el.type ?? "text").toLowerCase())');
    expect(intake).toContain("el.isContentEditable === true");
  });

  it("cancels the browser's paste only for a picture it is about to save", () => {
    const body = pasteBody();
    const refusal = body.indexOf("if (!picked.ok)");
    expect(refusal).toBeGreaterThan(-1);
    // `preventDefault` after the classifier said "this is an image". Before it, a
    // clipboard of text would stop reaching the findings box the radiologist is
    // dictating into.
    expect(body.indexOf("event.preventDefault()")).toBeGreaterThan(refusal);
    expect(body.match(/void attachIntake\(picked\.file, "paste"\);/g)).toHaveLength(1);
    // A clipboard holding only text gets one sentence and is then left alone.
    expect(body).toContain('if (picked.reason === "clipboard-has-text")');
  });

  it("attaches nothing when the draft cannot take images", () => {
    const effect = rail.slice(
      rail.indexOf("Ctrl+V for a screenshot"),
      rail.indexOf('document.addEventListener("paste"'),
    );
    expect(effect).toContain("if (!draftId || disabled) return;");
    // The callback re-checks, because a listener installed before a finalize would
    // otherwise keep accepting pastes on a frozen report.
    expect(intakeBody()).toContain("if (!draftId || disabled) return;");
  });
});

describe("the file door is one control beside the doors that already exist", () => {
  it("is labelled, backed by a hidden input, and disabled while a save runs", () => {
    expect(rail).toContain('data-testid="frozen-key-images-attach"');
    expect(rail).toContain('data-testid="frozen-key-images-attach-input"');
    expect(rail).toContain('<span className="sr-only">Attach a picture from this computer</span>');
    expect(rail).toContain('type="file"');
    expect(rail).toContain("disabled={intakeBusy}");
    // I4 — the laptop rule: an icon button the size of the camera's, so attaching a
    // screenshot does not grow a second row in the strip.
    expect(rail).toContain('className="h-6 w-6 p-0 shrink-0 text-slate-700');
    // And it is not offered on a frozen report, where the server would refuse it.
    expect(rail).toContain("{!disabled ? (");
  });

  it("clears the input before the upload, so the same file can be chosen twice", () => {
    const handler = rail.slice(rail.indexOf('data-testid="frozen-key-images-attach-input"'));
    const cleared = handler.indexOf('e.target.value = "";');
    expect(cleared).toBeGreaterThan(-1);
    expect(handler.indexOf("attachIntake(file"), "choosing the same file twice fired nothing").toBeGreaterThan(cleared);
  });
});

describe("intake goes through the server's existing door, with its own label", () => {
  it("reuses uploadFrozenKeyImage instead of growing a second upload path", () => {
    const body = intakeBody();
    expect(body).toContain("buildIntakeForm(classified.image, { draftId, origin })");
    expect(body).toContain("await uploadFrozenKeyImage(");
    // One POST to that endpoint inside the workspace, in the helper the other two
    // doors already call (`ViewerColumn.tsx`, `useOhifViewerBridge.ts`).
    expect(rail.match(/fetch\("\/api\/radiology\/report-generator\/key-images"/g)).toHaveLength(1);
    const bridge = src("hooks", "radiology-workspace", "useOhifViewerBridge.ts");
    const column = src("components", "radiology", "workspace", "ViewerColumn.tsx");
    expect(bridge).toContain("await uploadFrozenKeyImage(fd)");
    expect(column).toContain("await uploadFrozenKeyImage(fd)");
    // The legacy report page keeps its own door untouched (requirement 10).
    expect(legacyPage).toContain('fetch("/api/radiology/report-generator/key-images"');
  });

  it("sends the field name multer reads, and no DICOM identity it cannot prove", () => {
    expect(serverRoute).toContain('upload.single("image")');
    expect(intake).toContain('fd.append("image", image.file, image.filename)');
    const body = intakeBody();
    // No study/series UID: a screenshot's provenance cannot be asserted by the
    // client, and the server's ownership gate would read a claimed identity as
    // evidence it has to check against a row this path has never written.
    expect(body).not.toMatch(/studyInstanceUID|seriesInstanceUID|viewer/);
  });

  it("keeps a patient's filename out of the caption", () => {
    // Screenshots and outside-hospital files are routinely named for the patient,
    // and the stored caption is clinical text on the printed report.
    expect(intake).toContain('fd.append("caption", intakeCaption(opts.origin))');
    expect(intake).toContain('return origin === "paste" ? "Pasted screenshot" : "Attached picture"');
    expect(intake).not.toMatch(/fd\.append\("caption",[^\n]*filename/);
  });

  it("labels pasted pixels patient-derived, in the words the egress gate reads", () => {
    expect(intake).toContain('fd.append("sourceType", "UPLOAD")');
    // Both lists are read from the server, so neither can drift from the other here.
    const patientSources = cloudPolicy.slice(
      cloudPolicy.indexOf("PATIENT_DERIVED_IMAGE_SOURCES = ["),
      cloudPolicy.indexOf("] as const"),
    );
    expect(patientSources).toContain('"UPLOAD"');
    const sourceTypeAt = serverRoute.indexOf("const sourceTypeRaw");
    expect(sourceTypeAt).toBeGreaterThan(-1);
    const accepted = serverRoute.slice(
      sourceTypeAt,
      serverRoute.indexOf("const studyId", sourceTypeAt),
    );
    expect(accepted).toContain('"UPLOAD"');
    // And the label that would exempt an image from that suspicion is unreachable
    // from this path. This screen has no way to prove an image is a phantom, so the
    // client must not be able to ask for the exemption either — the route does not
    // name the word at all, and anything outside its four-value list is stored as
    // `UPLOAD`.
    expect(intake).not.toMatch(/sourceType[^\n]*OPERATOR_SUPPLIED/);
    expect(accepted).not.toContain("OPERATOR_SUPPLIED");
    expect(serverRoute).not.toContain("OPERATOR_SUPPLIED");
    expect(clinicalUi).not.toContain('append("sourceType"');
  });

  it("invalidates the strip it just changed, so the picture appears without a reload", () => {
    expect(intakeBody()).toContain(
      "void qc.invalidateQueries({ queryKey: frozenKeyImagesQueryKey(draftId) });",
    );
  });

  it("tells the radiologist the picture is attached but not selected", () => {
    const body = intakeBody();
    // Attaching and enrolling are different acts. The cloud-consent checkbox is
    // worded by how many images are in the SELECTION, so an intake that also ticked
    // the box would change what leaves the building as a side effect of adding a
    // file to a report.
    expect(body).not.toMatch(/onAiSelectedIdsChange\(/);
    expect(body).not.toContain("toggleAi(");
    expect(body).toContain("it is not selected until you do");
  });

  it("says so when the server stored the image but could not prove whose it is", () => {
    const body = intakeBody();
    expect(body).toContain("if (upload.warning)");
    expect(body).toContain('title: "Image needs a check"');
    expect(body).toContain("upload.warning");
  });

  it("refuses a second attachment while the first is still writing", () => {
    const body = intakeBody();
    expect(body).toContain("if (intakeInFlight.current)");
    expect(body).toContain('title: "One picture at a time"');
    // The flag is cleared in `finally`, not on the success path only: a refused
    // upload would otherwise lock the door for the rest of the session.
    expect(body.indexOf("intakeInFlight.current = false")).toBeGreaterThan(
      body.indexOf("} finally {"),
    );
  });
});

describe("the intake's format rules are the server's, not a copy of them", () => {
  it("offers exactly the MIME types the route's fileFilter accepts", () => {
    const serverMimes = serverRoute
      .match(/const ALLOWED_IMAGE_MIME = new Set\(\[([^\]]*)\]\)/)![1]!
      .split(",")
      .map((s) => s.trim().replace(/^"|"$/g, ""))
      .sort();
    expect(serverMimes).toEqual(["image/jpeg", "image/png", "image/webp"]);

    const accept = rail.match(/accept="([^"]+)"/)![1]!.split(",").sort();
    expect(accept).toEqual(serverMimes);

    // What the classifier may resolve TO. The aliases it accepts on the way in
    // (`image/jpg`, `image/pjpeg`) normalise to one of these three, so the set is
    // taken from the map's values rather than its keys.
    const resolved = [...new Set(
      [...intake.matchAll(/": "(image\/(?:jpeg|png|webp))"/g)].map((m) => m[1]!),
    )].sort();
    expect(resolved).toEqual(serverMimes);
  });

  it("caps the size at the route's multer limit, so oversize is named before the socket", () => {
    const serverCap = Number(serverRoute.match(/const MAX_KEY_IMAGE_BYTES = (\d+) \* 1024 \* 1024/)![1]!);
    const clientCap = Number(intake.match(/KEY_IMAGE_INTAKE_MAX_BYTES = (\d+) \* 1024 \* 1024/)![1]!);
    expect(clientCap).toBe(serverCap);
    expect(intake).toContain('if (size > KEY_IMAGE_INTAKE_MAX_BYTES) return { ok: false, reason: "too-large" }');
  });
});

describe("the model picker is built from what the server said, not one saved row", () => {
  it("reads the model list, and only the providers the composer can drive", () => {
    expect(clinicalUi).toContain("const rows = p.models ?? [];");
    // The field this PR added to the payload has to be READ, or a radiologist can
    // select a provider the composer has no adapter for and be refused only after
    // choosing the images. `=== false`, not falsy: an older server sends no field
    // and its enabled providers stay listed exactly as before.
    expect(clinicalUi).toContain("if (p.composerSupported === false) continue;");
    expect(clinicalUi.match(/composerSupported/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it("keeps every model of an enabled provider selectable, with the configured one first", () => {
    expect(clinicalUi).toContain("Number(b.configured) - Number(a.configured)");
    expect(clinicalUi).toContain("value: `${p.provider}::${m.modelId}`");
    expect(clinicalUi).toContain('m.vision === "yes" ? " · reads images" : ""');
    // A text-only model is labelled by absence, not hidden — a row that vanishes
    // cannot tell anyone why it vanished.
    expect(clinicalUi).not.toMatch(/rows\.filter\(\(m\) => m\.vision/);
  });

  it("resolves the picked key back to a provider and a model, so the send names both", () => {
    expect(clinicalUi).toContain(
      "composerSessionModelOptions.find((o) => o.value === composerSessionModelKey)",
    );
    // A key that resolves to nothing must not become a guessed provider: the caller
    // gets null, and the panel says the destination is unset.
    expect(clinicalUi).toContain("if (!hit) return { provider: null, model: null };");
  });

  it("asks for the settings the picker needs, and never for a credential", () => {
    expect(clinicalUi).toContain('queryKey: ["ai-reporting-settings-composer-models"]');
    expect(clinicalUi).toContain('api.get("/api/ai-reporting/settings")');
    expect(clinicalUi).not.toMatch(/\bapiKey\b/);
  });
});
