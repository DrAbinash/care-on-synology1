import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  materializeAcceptedText,
  AI_COMPOSE_STATUS_STYLE,
  composeStatusDisplay,
  isDeterministicComposeFallback,
  composeDegradedReason,
  composeImagesLoaded,
  DETERMINISTIC_FALLBACK_WARNING,
  computeSnapshotHashes,
  COMPOSER_MAX_SELECTED_KEY_IMAGES,
  COMPOSER_TIMEOUT_SECONDS_MIN,
  COMPOSER_TIMEOUT_SECONDS_DEFAULT,
  COMPOSER_TIMEOUT_SECONDS_MAX,
  type TrackedChange,
  type ComposerInputSnapshot,
} from "./types";

describe("client reportComposer materialize", () => {
  it("never embeds HTML from proposed text into materialize helpers", () => {
    const changes: TrackedChange[] = [
      {
        id: "1",
        source: "AI_COMPOSER",
        changeType: "REPLACE",
        field: "FINDINGS",
        originalText: "old",
        proposedText: "new clinical text",
        reviewState: "ACCEPTED",
        clinicalSignificance: false,
        clinicalSignificanceReasons: [],
        createdAt: new Date().toISOString(),
      },
    ];
    const out = materializeAcceptedText({
      currentFindings: "old",
      currentImpression: "",
      currentRecommendation: "",
      changes,
    });
    expect(out.findings).toBe("new clinical text");
    expect(out.findings).not.toMatch(/</);
  });

  it("has distinct compose status labels from overnight vision", () => {
    expect(AI_COMPOSE_STATUS_STYLE.READY.label).toBe("AI READY");
    expect(AI_COMPOSE_STATUS_STYLE.STALE_READY.label).toBe("AI STALE");
  });

  it("shows FALLBACK DRAFT instead of AI READY when deterministic fallback was used", () => {
    const ready = composeStatusDisplay("READY", { fallbackUsed: true, model: "deterministic" });
    expect(ready.label).toBe("FALLBACK DRAFT");
    expect(ready.isFallbackDraft).toBe(true);

    const aiReady = composeStatusDisplay("READY", { fallbackUsed: false, model: "qwen3:14b" });
    expect(aiReady.label).toBe("AI READY");
    expect(aiReady.isFallbackDraft).toBe(false);

    expect(isDeterministicComposeFallback({
      fallbackUsed: true,
      model: "deterministic",
      validation: { warnings: ["deterministic_fallback"] },
    })).toBe(true);
    expect(DETERMINISTIC_FALLBACK_WARNING).toMatch(/Local AI was not used/);
  });
});

describe("client selected-image snapshot hashing", () => {
  const base: ComposerInputSnapshot = {
    modality: "MR",
    region: "Brain",
    regions: ["Brain"],
    bodyPart: "BRAIN",
    family: "brain",
    protocol: "Plain",
    reportTitle: "MRI BRAIN PLAIN",
    clinicalHistory: "",
    technique: "",
    findings: "Fazekas grade 1.",
    impression: "Mild CSVD.",
    recommendation: "",
    observations: [],
    jobKindHint: "FULL_REPORT",
    aiMode: "TEXT_ONLY",
  };

  it("TEXT_ONLY default max selected images is 4", () => {
    expect(COMPOSER_MAX_SELECTED_KEY_IMAGES).toBe(4);
  });

  it("selected key images change inputHash but not reportRevision", async () => {
    const a = await computeSnapshotHashes({
      ...base,
      aiMode: "SELECTED_IMAGES",
      selectedKeyImages: [{ keyImageId: 1, caption: "FLAIR" }],
    });
    const b = await computeSnapshotHashes({
      ...base,
      aiMode: "SELECTED_IMAGES",
      selectedKeyImages: [{ keyImageId: 1, caption: "FLAIR updated" }],
    });
    expect(a.inputHash).not.toBe(b.inputHash);
    expect(a.reportRevision).toBe(b.reportRevision);
  });

  it("does not persist base64 in snapshot shape used for hashing", async () => {
    const snap: ComposerInputSnapshot = {
      ...base,
      aiMode: "SELECTED_IMAGES",
      selectedKeyImages: [{ keyImageId: 9, caption: "sagittal T2" }],
    };
    expect(JSON.stringify(snap)).not.toMatch(/data:image|base64,/i);
    const h = await computeSnapshotHashes(snap);
    expect(h.inputHash).toMatch(/^[a-f0-9]{32}$/);
  });
});

describe("the fallback reason the banner prints", () => {
  /**
   * `provenance.degradedReason` is the only trace of WHY a draft is mechanical that
   * reaches the browser — the job service stores `safeError: null` on the READY path.
   * The client prints the server's sentence verbatim and never substitutes a guess of
   * its own: the guess is what told an operator whose model had merely timed out to go
   * and configure a model that was already configured.
   */
  it("prints the server's sentence verbatim, trimmed", () => {
    const reason =
      "The local model did not answer within the compose timeout, so no AI wrote this draft.";
    expect(
      composeDegradedReason({
        validation: { provenance: { degradedReason: `  ${reason}  ` } },
      }),
    ).toBe(reason);
  });

  it("returns empty rather than inventing a reason", () => {
    // Empty is the signal the caller uses to fall back to its own generic wording, so
    // it must mean "the server wrote nothing" and nothing else.
    const jobs = [
      null,
      undefined,
      {},
      { validation: null },
      { validation: {} },
      { validation: { provenance: {} } },
      { validation: { provenance: { degradedReason: null } } },
      { validation: { provenance: { degradedReason: "   " } } },
      { validation: "READY" },
    ];
    for (const job of jobs) {
      expect(composeDegradedReason(job as never), JSON.stringify(job) ?? "null").toBe("");
    }
  });

  it("is a printer, not a classifier", () => {
    // If the server ever sends a bare code again the client shows it as-is. Adding a
    // translation table here would put a second copy of the server's reasons in the
    // ERP tree, free to drift from the code that knows what the adapter returned.
    expect(
      composeDegradedReason({ validation: { provenance: { degradedReason: "ollama_timeout" } } }),
    ).toBe("ollama_timeout");
  });
});

describe("the image count a job's request carried", () => {
  /**
   * `provenance.imagesLoaded` is what lets a refusal remedy tell the truth about
   * which path ran: the server writes a real count only when images went out, and
   * `0` only on the text path. Reading `0` into a job whose provenance is missing
   * would hand an old row a remedy for a knob it never had.
   */
  it("reads the count the server wrote into provenance", () => {
    expect(composeImagesLoaded({ validation: { provenance: { imagesLoaded: 7 } } })).toBe(7);
    expect(composeImagesLoaded({ validation: { provenance: { imagesLoaded: 0 } } })).toBe(0);
  });

  it("returns undefined rather than inventing a zero", () => {
    const jobs = [
      null,
      undefined,
      {},
      { validation: null },
      { validation: {} },
      { validation: { provenance: {} } },
      { validation: { provenance: { imagesLoaded: null } } },
      { validation: { provenance: { imagesLoaded: "3" } } },
    ];
    for (const job of jobs) {
      expect(composeImagesLoaded(job as never), JSON.stringify(job) ?? "null").toBeUndefined();
    }
  });
});

/**
 * The timeout band this screen offers is a mirror of the server's, and the
 * mirror is the defect: the Settings input used to carry `min={10} max={120}`
 * hand-written next to a route that validated `10–120` in a third file and a
 * resolver that clamped in a fourth. Whichever copy an edit reached last
 * decided what an operator could ask for — and after #1440/#1442 gave the
 * Composer a 16,384-token window measured at 107 s cold on the clinic box, the
 * band no longer covered the request CARE itself was willing to make.
 *
 * The server-side behaviour is proven in
 * `api-server/src/lib/voiceReportComposer/runtimeConfig.timeoutBand.test.ts`
 * and `api-server/src/routes/clinicSettings.test.ts`. What is checked here is
 * only that the client's three numbers are the server's, since the ERP cannot
 * import them (that module pulls in the database).
 */
const here = dirname(fileURLToPath(import.meta.url));
/** Normalised so a CRLF Windows checkout pins the same source as Linux CI. */
function readSrc(rel: string): string {
  return readFileSync(join(here, rel), "utf8").replace(/\r\n/g, "\n");
}
function readServer(rel: string): string {
  return readSrc(join("../../../..", "api-server/src", rel));
}

function declaredConst(src: string, name: string): number | null {
  // Located by prefix, not by an interpolated regex: a `d`-prefixed escape in a
  // template literal silently matches nothing, and would report a constant that
  // is plainly present as "the server deleted it".
  const prefix = `export const ${name} =`;
  const line = src.split("\n").find((l) => l.startsWith(prefix));
  if (!line) return null;
  const value = line.slice(prefix.length).replace(/;.*$/, "").trim();
  return /^\d+$/.test(value) ? Number(value) : null;
}

describe("COMPOSER_TIMEOUT_SECONDS_* is a mirror of the server's band", () => {
  const serverSrc = readServer("lib/voiceReportComposer/runtimeConfig.ts");

  it("min, default and max each equal the server's declaration", () => {
    for (const [name, clientValue] of [
      ["COMPOSER_TIMEOUT_SECONDS_MIN", COMPOSER_TIMEOUT_SECONDS_MIN],
      ["COMPOSER_TIMEOUT_SECONDS_DEFAULT", COMPOSER_TIMEOUT_SECONDS_DEFAULT],
      ["COMPOSER_TIMEOUT_SECONDS_MAX", COMPOSER_TIMEOUT_SECONDS_MAX],
    ] as const) {
      const serverValue = declaredConst(serverSrc, name);
      expect(serverValue, `server no longer declares ${name}`).toBe(clientValue);
    }
  });

  it("the mirror is not a copy of the OLD band", () => {
    // Without this, a client that reverted to 10–120 while the server kept 10–300
    // still fails no assertion above only if the server file was edited too.
    expect(COMPOSER_TIMEOUT_SECONDS_MAX).toBeGreaterThan(120);
    expect(COMPOSER_TIMEOUT_SECONDS_DEFAULT).toBe(90);
  });

  it("the composer's Timeout (sec) box reads the constants instead of re-typing the range", () => {
    const page = readSrc("../../pages/AiReportingSettings.tsx");
    // Scoped to this one control on purpose. The same file carries a second
    // slider — `ollamaTimeoutSeconds`, the per-action Ollama timeout — and a
    // file-wide "no max={120} anywhere" grep reports THAT control as this
    // change's defect. Different lane, different route bound (5–300), not
    // covered here.
    const at = page.indexOf('Timeout (sec)');
    expect(at, "composer timeout input not found on the Settings screen").toBeGreaterThan(-1);
    const box = page.slice(at, at + 700);
    expect(box).toContain("min={COMPOSER_TIMEOUT_SECONDS_MIN}");
    expect(box).toContain("max={COMPOSER_TIMEOUT_SECONDS_MAX}");
    expect(box).not.toMatch(/max=\{120\}/);
    expect(box).not.toMatch(/min=\{10\}/);
  });
});
