import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
  describeComposeFailure,
  failedComposeNotice,
} from "./jobStatusNotice";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../../../..");
const COMPOSER_DIR = resolve(REPO, "artifacts/api-server/src/lib/reportComposer");

/**
 * U15 regression pins: a FAILED compose job must produce a destructive,
 * retry-directing toast. Before U15 the terminal-status list included FAILED
 * but the toast block sat entirely inside the READY/STALE_READY branch, so a
 * failed compose was silent unless the AI tab happened to be open.
 */
describe("failedComposeNotice (U15: FAILED compose is announced, not silent)", () => {
  it("returns a destructive notice carrying the server's safeError", () => {
    const n = failedComposeNotice({ status: "FAILED", safeError: "model_timeout after 90s" });
    expect(n).not.toBeNull();
    expect(n!.variant).toBe("destructive");
    expect(n!.title).toBe("AI composition failed");
    expect(n!.description).toContain("model_timeout after 90s");
    expect(n!.description).toContain("unchanged");
    expect(n!.description.toLowerCase()).toContain("retry");
  });

  it("still explains the outcome when safeError is null/blank", () => {
    const n = failedComposeNotice({ status: "FAILED", safeError: null });
    expect(n).not.toBeNull();
    expect(n!.description).toContain("unchanged");
    expect(n!.description.toLowerCase()).toContain("retry");
    expect(failedComposeNotice({ status: "FAILED", safeError: "   " })).not.toBeNull();
  });

  it("stays silent for every non-FAILED terminal or active status", () => {
    for (const status of [
      "QUEUED", "COMPOSING", "READY", "STALE_READY", "APPLIED",
      "DISCARDED", "CANCELLED", "OBSOLETE", "NONE",
    ]) {
      expect(failedComposeNotice({ status, safeError: "boom" })).toBeNull();
    }
  });
});

/**
 * E2 — a refusal a clinician can act on.
 *
 * The panel used to print `(selected_images_total_size)` and nothing else. The key
 * is kept — it is the audit row's identifier and the only string that can be quoted
 * to support — but the first line has to say what happened and the second what to
 * click, because the person reading it is a radiologist mid-list, not the engineer
 * who wrote the resolver.
 */
describe("describeComposeFailure (E2: every refusal is a sentence, never a bare code)", () => {
  it("states a reason and an action for the image-accounting codes the resolver emits", () => {
    for (const code of [
      "selected_images_empty",
      "selected_images_limit",
      "selected_images_duplicate",
      "selected_images_unresolved",
      "selected_images_ownership_unverified",
      "selected_images_cross_draft",
      "selected_images_cross_study",
      "selected_images_path_rejected",
      "selected_images_mime",
      "selected_images_unreadable",
      "selected_images_size",
      "selected_images_total_size",
    ]) {
      const said = describeComposeFailure(code);
      expect(said.known, code).toBe(true);
      expect(said.headline.length, code).toBeGreaterThan(20);
      expect(said.action, code).toContain(" ");
      expect(said.text).toContain(`(${code})`);
    }
  });

  it("says plainly when nothing left the clinic", () => {
    // The clinic's privacy rule is that these refusals are the CONTROL working.
    // Wording them as a fault sends the operator to change a setting that is
    // protecting the patient.
    for (const code of [
      "cloud_vision_not_allowed",
      "cloud_image_sources_not_attested",
      "cloud_image_provenance_unverified",
      "cloud_image_not_verifiable",
      "cloud_image_not_verified",
      "cloud_image_verification_incomplete",
      "cloud_image_mime_not_allowed",
      "cloud_provider_not_allowed",
      "raw_dicom_upload_forbidden",
      "local_provider_url_points_to_cloud",
    ]) {
      const said = describeComposeFailure(code);
      expect(said.known, code).toBe(true);
      // The accepted vocabulary of containment. A privacy refusal that only says
      // "not allowed" leaves the operator guessing whether the picture went out
      // before the refusal, so every one of these states where the pixels are.
      expect(said.headline + said.action, code).toMatch(
        /nothing was sent|no picture left|nothing left|inside the clinic|in this clinic|never leaves|refused to send/,
      );
    }
  });

  it("explains a provider that failed rather than the number it failed with", () => {
    const timeout = describeComposeFailure("ollama_timeout");
    expect(timeout.known).toBe(true);
    expect(timeout.headline).toMatch(/too long/);

    // `${provider}_http_${status}` is built at call time, so no table can hold it.
    const rateLimited = describeComposeFailure("ollama_http_429");
    expect(rateLimited.known).toBe(true);
    expect(rateLimited.headline).toMatch(/rate-limit/i);
    const auth = describeComposeFailure("deepseek_http_401");
    expect(auth.known).toBe(true);
    expect(auth.headline).toMatch(/credentials/i);
    const gone = describeComposeFailure("qwen_http_503");
    expect(gone.known).toBe(true);
    expect(gone.text).toContain("(qwen_http_503)");
    expect(gone.headline).toMatch(/503/);

    const noKey = describeComposeFailure("openai_api_key_not_configured");
    expect(noKey.known).toBe(true);
    const disabled = describeComposeFailure("gemini_provider_disabled");
    expect(disabled.known).toBe(true);
    expect(disabled.headline).toMatch(/switched off/i);
  });

  it("never suggests an automatic substitution", () => {
    // Requirement 2: CARE must not move a draft from local Ollama to a cloud model,
    // or swap the model, on its own. A sentence that offered "let CARE pick another"
    // would make this file the thing that recommends the prohibited act, so every
    // action names a door the operator opens.
    for (const [code, said] of Object.entries(COMPOSE_CODES_FOR_PROSE)) {
      const combined = `${said.headline} ${said.action}`.toLowerCase();
      expect(combined, code).not.toMatch(/\bautomatically\b/);
      expect(combined, code).not.toMatch(/\blet care (pick|switch|choose|change)\b/);
      expect(combined, code).not.toMatch(/\bcare will (switch|fall back|route) (it|you|this)\b/);
      expect(combined, code).not.toMatch(/\bswitch(ing)? to (a|the) cloud\b/);
      // A privacy refusal must never propose turning the privacy switch off.
      if (/^cloud_/.test(code)) {
        expect(combined, code).not.toMatch(/disable (the )?(consent|attestation|confirmation)/);
      }
    }
  });

  it("explains an unknown code without swallowing it", () => {
    const said = describeComposeFailure("brand_new_refusal");
    expect(said.known).toBe(false);
    expect(said.headline).toBe("AI composition failed — report unchanged.");
    expect(said.text).toContain("(brand_new_refusal)");
    expect(said.text).not.toBe("(brand_new_refusal)");
  });

  it("carries the server's own sentence alongside the mapped one", () => {
    // The guard's message names the exact switch and address; the table entry names
    // the kind of problem. Showing both is what let a real operator fix a real
    // endpoint (see composeFailureReason.test.ts F3).
    const said = describeComposeFailure(
      "composer_endpoint_blocked",
      'Private/LAN addresses require "Local / LAN mode" to be enabled (192.168.1.250)',
    );
    expect(said.serverDetail).toContain("192.168.1.250");
    expect(said.text).toContain("192.168.1.250");
    expect(said.text).toContain("(composer_endpoint_blocked)");
  });

  it("treats an absent code as a failure, not as a silent success", () => {
    expect(describeComposeFailure(null).known).toBe(false);
    expect(describeComposeFailure("   ").text).toContain("unchanged");
    expect(describeComposeFailure(undefined).code).toBe("");
  });

  /**
   * The real gate: every `safeError` the composer can put on a FAILED job row must
   * have a sentence, or a family the pattern rules above already cover.
   *
   * Read from the server's own source rather than from this file's memory, because
   * the failure that produced a bare code was a new resolver reason somebody added
   * while forgetting the panel exists. A test that only checked the codes written in
   * 2026 cannot catch the one added next month.
   */
  it("covers every safeError literal the report composer emits", () => {
    const literals = new Set<string>();
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const abs = resolve(dir, entry.name);
        if (entry.isDirectory()) {
          walk(abs);
          continue;
        }
        if (!entry.name.endsWith(".ts") || entry.name.includes(".test.")) continue;
        const src = readFileSync(abs, "utf8");
        for (const match of src.matchAll(/safeError:\s*"([a-z0-9_]+)"/g)) {
          literals.add(match[1]);
        }
      }
    };
    walk(COMPOSER_DIR);

    // Emitted outside the composer job path, or already carrying its own
    // clinician-facing `error` sentence, so not this table's to translate.
    const notAComposeFailure = new Set([
      "cancelled_by_user", // status CANCELLED, and no code path prints it
      "report_finalized", // status OBSOLETE, not FAILED
      // A /vision-trial diagnostics row. The trial endpoint answers the operator
      // directly and writes nothing to a job, so translating it here would be a
      // sentence no reader has.
      "cloud_vision_trial_not_confirmed",
    ]);

    const unmapped = [...literals]
      .filter((code) => !notAComposeFailure.has(code))
      .filter((code) => !describeComposeFailure(code).known)
      .sort();
    expect(unmapped, `refusals with no clinician-facing sentence: ${unmapped.join(", ")}`).toEqual([]);
    expect(literals.size).toBeGreaterThan(20);
  });
});

describe("the budget remedy knows whether the request had images at all", () => {
  /**
   * The server raises the budget refusal on BOTH paths: the vision path with a real
   * image count (production has recorded 3/3/1/4 — the combined remedy is right for
   * those and stays), and the text path with `imagesLoaded: 0`, where no image was
   * ever sent and "Select fewer images" names a knob nobody turned. The job row's
   * own provenance is the discriminator: an explicit 0 narrows the remedy, and
   * anything else — including an old job with no provenance at all — keeps the
   * combined sentence.
   */
  const budget = "composer_context_budget_exceeded";

  it("keeps the combined remedy when the request's images are unknown", () => {
    expect(describeComposeFailure(budget).action).toContain("Select fewer images");
    expect(describeComposeFailure(budget, null, {}).action).toContain("Select fewer images");
    expect(describeComposeFailure(budget, null, { imagesLoaded: undefined }).action).toContain(
      "Select fewer images",
    );
  });

  it("drops the images clause when the request provably carried none", () => {
    const said = describeComposeFailure(budget, null, { imagesLoaded: 0 });
    expect(said.action).toBe("Ask an administrator to raise the Report Composer context size.");
    expect(said.text).toContain(`(${budget})`);
  });

  it("keeps the combined remedy for a request that carried images", () => {
    expect(describeComposeFailure(budget, null, { imagesLoaded: 12 }).action).toContain(
      "Select fewer images",
    );
  });

  it("leaves every other code's action alone, whatever the image count", () => {
    // Only the budget code declares a no-images remedy; this pins that scope.
    for (const code of ["composer_output_truncated", "selected_images_total_size", "ollama_timeout"]) {
      const said = describeComposeFailure(code, null, { imagesLoaded: 0 });
      expect(said.action, code).not.toBe(
        "Ask an administrator to raise the Report Composer context size.",
      );
    }
  });

  it("the FAILED toast reads the same discrimination from the job row", () => {
    const noImages = failedComposeNotice({
      status: "FAILED",
      safeError: budget,
      validation: { provenance: { imagesLoaded: 0 } },
    });
    expect(noImages!.description).toContain(
      "Ask an administrator to raise the Report Composer context size.",
    );
    expect(noImages!.description).not.toContain("Select fewer images");

    const withImages = failedComposeNotice({
      status: "FAILED",
      safeError: budget,
      validation: { provenance: { imagesLoaded: 12 } },
    });
    expect(withImages!.description).toContain("Select fewer images");

    // A job that predates provenance is not known to be image-free.
    const legacy = failedComposeNotice({ status: "FAILED", safeError: budget });
    expect(legacy!.description).toContain("Select fewer images");
  });
});

/** The prose every refusal is held to, gathered once so the loop above stays readable. */
const COMPOSE_CODES_FOR_PROSE: Record<string, { headline: string; action: string }> = {};
for (const code of [
  "composer_model_not_configured",
  "composer_provider_not_supported",
  "composer_provider_not_configured",
  "composer_endpoint_blocked",
  "selected_images_empty",
  "selected_images_limit",
  "selected_images_ownership_unverified",
  "selected_images_cross_study",
  "selected_images_mime",
  "selected_images_size",
  "selected_images_total_size",
  "selected_images_unreadable",
  "cloud_vision_not_allowed",
  "cloud_image_sources_not_attested",
  "cloud_image_provenance_unverified",
  "cloud_image_not_verifiable",
  "cloud_image_not_verified",
  "cloud_provider_not_allowed",
  "raw_dicom_upload_forbidden",
  "model_not_vision_capable",
  "vision_model_required",
  "vision_capability_unverified",
  "composer_num_ctx_insufficient",
  "composer_context_budget_exceeded",
  "local_openai_compatible_endpoint_not_configured",
  "local_openai_compatible_endpoint_blocked",
  "local_provider_url_points_to_cloud",
  "ollama_unreachable",
  "ollama_timeout",
  "empty_model_response",
  "composer_output_truncated",
  "malformed_json",
  "empty_final_content",
  "selection_edit_answer_truncated",
  "compose_failed",
  "ollama_http_429",
  "ollama_http_404",
  "deepseek_api_key_not_configured",
  "gemini_provider_disabled",
]) {
  const said = describeComposeFailure(code);
  if (!said.known) throw new Error(`test list references an unmapped code: ${code}`);
  COMPOSE_CODES_FOR_PROSE[code] = { headline: said.headline, action: said.action };
}
