import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it, test, vi } from "vitest";
import { chromium } from "playwright";
import {
  PdfRendererUnavailable,
  pdfRendererRefusal,
  renderHtmlToPdf,
  resetPdfRendererProbeForTests,
  respondPdfRendererUnavailable,
} from "./htmlToPdf";

/**
 * Server-rendered PDFs are the last step of "finalize without Word", and the
 * production image shipped with no Chromium at all: every door threw an
 * unlabelled 500 while the report could still be stamped delivered. These tests
 * cover the halves of the fix — a renderer that launches whatever the image
 * really has, an operator override that selects the binary instead of merely
 * vetoing a guess, and a refusal that is named, carries no patient text, and
 * happens before any bookkeeping.
 *
 * What is proved where:
 *  - This file runs against a real Playwright on this machine, including real
 *    launches that fail for real reasons, so no error shape is invented here.
 *  - `htmlToPdf.classification.test.ts` feeds this module's launch the genuine
 *    messages Playwright produces when no browser is installed, and pins which
 *    verdicts are remembered.
 *  - `htmlToPdf.environment.test.ts` pins that the Dockerfile installs a browser
 *    into the runtime layer and that CI installs one before Vitest — so neither
 *    the fix nor the real arm below can be silently inert.
 *
 * The headless shell specifically is not exercised here: this box has the full
 * Chromium, and the shell path is not derivable from a public API. It is
 * exercised by the Dockerfile's own build gate, which runs after `--only-shell`
 * with nothing else installed, and by the pin in this file that the renderer
 * never gates on `executablePath()` — the report of the FULL browser, which in a
 * shell-only image does not exist and would have read as "no browser" forever.
 */

const here = dirname(fileURLToPath(import.meta.url));
const readSrc = (rel: string) => readFileSync(join(here, rel), "utf8").replace(/\r\n/g, "\n");

const REPORT_HTML = [
  "<!doctype html><html><head><style>",
  "@page { size: A4; margin: 15mm; }",
  "h1 { font-size: 15pt; }",
  "</style></head><body>",
  "<h1>MRI LUMBAR SPINE</h1>",
  "<p>FINDINGS: Disc degeneration at L4-L5 with a right paracentral protrusion.</p>",
  "<p>IMPRESSION: L4-L5 right paracentral disc protrusion.</p>",
  "</body></html>",
].join("");

const defaultBrowser = (() => {
  try {
    return chromium.executablePath();
  } catch {
    return "";
  }
})();

describe("renderHtmlToPdf with the browser this machine really has", () => {
  beforeEach(() => {
    resetPdfRendererProbeForTests();
    delete process.env.CARE_CHROMIUM_PATH;
  });

  it.runIf(existsSync(defaultBrowser))(
    "produces a text-bearing PDF, not a blank page",
    async () => {
      const pdf = await renderHtmlToPdf(REPORT_HTML);
      expect(Buffer.isBuffer(pdf)).toBe(true);
      expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
      // Glyph programs embedded: a Chromium without fonts still answers %PDF and
      // prints nothing, which is the failure a clinic notices only on paper.
      expect(pdf.toString("latin1")).toContain("FontFile");
      expect(pdf.length).toBeGreaterThan(5_000);
    },
    60_000,
  );

  it.runIf(existsSync(defaultBrowser))(
    "renders the same document when CARE_CHROMIUM_PATH names a real binary",
    async () => {
      // The override has to SELECT the binary, not just permit one. A knob that
      // only fed a probe would keep rendering with whatever Playwright picked and
      // would leave an operator believing they had moved the renderer.
      process.env.CARE_CHROMIUM_PATH = defaultBrowser;
      resetPdfRendererProbeForTests();
      const pdf = await renderHtmlToPdf(REPORT_HTML);
      expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
      expect(pdf.toString("latin1")).toContain("FontFile");
    },
    60_000,
  );

  it("refuses a configured browser that is not there, before spawning anything", async () => {
    process.env.CARE_CHROMIUM_PATH = join(here, "definitely-not-a-browser");
    resetPdfRendererProbeForTests();
    const err = await renderHtmlToPdf(REPORT_HTML).catch((e) => e);
    expect(err).toBeInstanceOf(PdfRendererUnavailable);
    expect((err as PdfRendererUnavailable).pdfRendererFailure).toBe("no_browser");
    expect(err.message).not.toContain("definitely-not-a-browser");
  });

  it("reports a browser that will not start as itself, from a real failed exec", async () => {
    // A file that exists but is not an executable: Playwright's own spawn error,
    // not a hand-written one. It is a startup failure, not a missing browser, and
    // the difference is what decides whether the next request retries.
    process.env.CARE_CHROMIUM_PATH = join(here, "htmlToPdf.ts");
    resetPdfRendererProbeForTests();
    const err = await renderHtmlToPdf(REPORT_HTML).catch((e) => e);
    expect(err).toBeInstanceOf(PdfRendererUnavailable);
    expect((err as PdfRendererUnavailable).pdfRendererFailure).toBe("launch_failed");
    // Not remembered: a transient failure must not become a 501 until the next
    // deploy, so this arm is never written into the cached verdict.
    expect(pdfRendererRefusal()).toBeNull();
    const again = await renderHtmlToPdf(REPORT_HTML).catch((e) => e);
    expect((again as PdfRendererUnavailable).pdfRendererFailure).toBe("launch_failed");
  }, 30_000);
});

describe("the refusal says nothing it should not", () => {
  beforeEach(() => {
    process.env.CARE_CHROMIUM_PATH = join(here, "definitely-not-a-browser");
    resetPdfRendererProbeForTests();
  });

  it("names the refusal instead of throwing Playwright's path at the caller", async () => {
    const err = await renderHtmlToPdf(REPORT_HTML).catch((e) => e);
    expect(err).toBeInstanceOf(PdfRendererUnavailable);
    expect(err.message).toContain("no headless Chromium");
    expect(err.message).not.toContain("ms-playwright");
    expect(err.message).not.toContain("chromium_headless_shell");
  });

  it("carries no part of the document it was given", async () => {
    const err = await renderHtmlToPdf(REPORT_HTML).catch((e) => e);
    expect(err.message).not.toContain("IMPRESSION");
    expect(err.message).not.toContain("L4-L5");
    expect(err.message).not.toContain("MRI");
  });
});

describe("respondPdfRendererUnavailable — the door's refusal", () => {
  beforeEach(() => resetPdfRendererProbeForTests());

  function makeRes() {
    const res = {
      statusCode: 200,
      body: undefined as unknown,
      sent: false,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: unknown) {
        this.body = payload;
        return this;
      },
      send(payload: unknown) {
        this.sent = true;
        this.body = payload;
        return this;
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return res as any;
  }

  it("answers 501 with a code and sends no bytes", () => {
    const res = makeRes();
    const handled = respondPdfRendererUnavailable(res, new PdfRendererUnavailable("no_browser"));
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(501);
    expect(res.sent).toBe(false);
    expect(res.body).toMatchObject({ code: "PDF_RENDERER_NO_BROWSER" });
    expect(String((res.body as { error: string }).error)).not.toContain("undefined");
  });

  it("labels a browser that would not start separately from one that is absent", () => {
    const res = makeRes();
    expect(respondPdfRendererUnavailable(res, new PdfRendererUnavailable("launch_failed"))).toBe(true);
    expect(res.body).toMatchObject({ code: "PDF_RENDERER_LAUNCH_FAILED" });
  });

  it("leaves every other error to the caller's own handling", () => {
    const res = makeRes();
    const other = new Error("page crashed");
    expect(respondPdfRendererUnavailable(res, other)).toBe(false);
    expect(res.statusCode).toBe(200);
    expect(res.body).toBeUndefined();
  });

  it("answers the refusal a real render actually threw, with no bytes sent", async () => {
    // The two halves composed with nothing mocked between them: the error the
    // door receives in production is what is handed back here. A door that
    // answered 200 with an empty body — or 501 while a share row was already
    // written — is the defect this test pair exists to keep out.
    process.env.CARE_CHROMIUM_PATH = join(here, "definitely-not-a-browser");
    resetPdfRendererProbeForTests();
    const err = await renderHtmlToPdf(REPORT_HTML).catch((e) => e);
    const res = makeRes();
    expect(respondPdfRendererUnavailable(res, err)).toBe(true);
    expect(res.statusCode).toBe(501);
    expect(res.sent).toBe(false);
    expect(res.body).toMatchObject({ code: "PDF_RENDERER_NO_BROWSER" });
  });
});

afterAll(() => {
  delete process.env.CARE_CHROMIUM_PATH;
  resetPdfRendererProbeForTests();
});

// ── Wiring: the doors, and the probe that must not read the wrong binary ────
describe("the PDF doors refuse before they record anything", () => {
  const staff = readSrc("../routes/patient-reports.ts");
  const daily = readSrc("../routes/reports.ts");

  /** One route's own text, sliced between two route registrations. Sliced
   * because the fact is the ORDER inside a door: `channel: "pdf"` and
   * `markDeliveredIfVerified` also appear in earlier doors, so a whole-file
   * `indexOf` compares one route's bookkeeping against another route's refusal
   * and passes or fails for the wrong reason. */
  function route(from: string, to: string): string {
    const start = staff.indexOf(from);
    expect(start, `${from} not found`).toBeGreaterThan(-1);
    const end = staff.indexOf(to, start + from.length);
    expect(end, `${to} not found after ${from}`).toBeGreaterThan(start);
    return staff.slice(start, end);
  }

  const staffPdf = route(
    'patientReportsRouter.get("/:id/pdf"',
    'publicReportsRouter.get("/:token/pdf"',
  );
  const publicPdf = route(
    'publicReportsRouter.get("/:token/pdf"',
    'patientReportsRouter.post("/:id/share"',
  );

  it("the staff door refuses before the share row and the delivered stamp", () => {
    const refusal = staffPdf.indexOf("respondPdfRendererUnavailable(res, err)");
    expect(refusal).toBeGreaterThan(-1);
    expect(staffPdf.indexOf('channel: "pdf", sharedBy')).toBeGreaterThan(refusal);
    expect(staffPdf.indexOf("markDeliveredIfVerified(servedId)")).toBeGreaterThan(refusal);
  });

  it("the public patient door refuses before its own share row and stamp", () => {
    const refusal = publicPdf.indexOf("respondPdfRendererUnavailable(res, err)");
    expect(refusal).toBeGreaterThan(-1);
    expect(publicPdf.indexOf('recipient: "public-link"')).toBeGreaterThan(refusal);
    expect(publicPdf.indexOf("markDeliveredIfVerified(servedId)")).toBeGreaterThan(refusal);
  });

  it("neither door sends PDF bytes from ahead of the refusal", () => {
    for (const door of [staffPdf, publicPdf]) {
      const refusal = door.indexOf("respondPdfRendererUnavailable(res, err)");
      // The two doors name their variable differently (`servedBytes` after the
      // PDF/A branch, `pdfBuffer` before it), so the pin is the call, not the
      // identifier it hands over.
      const send = door.search(/res\.send\(/);
      expect(send, "the door must still send its bytes on success").toBeGreaterThan(refusal);
    }
  });

  it("the day-summary door refuses without sending anything", () => {
    expect(daily).toContain("respondPdfRendererUnavailable(res, err)");
    expect(
      daily.indexOf('pdfBuffer = await renderHtmlToPdf(html)') <
        daily.indexOf('res.setHeader("Content-Type", "application/pdf")'),
    ).toBe(true);
    expect(daily).toContain(
      'import { renderHtmlToPdf, respondPdfRendererUnavailable } from "../lib/htmlToPdf"',
    );
  });

  it("the renderer never gates on the full-Chromium path a shell-only image lacks", () => {
    // Comments excluded: the header of htmlToPdf.ts quotes that call to explain
    // why it is NOT used, and a guard counting prose would fail on
    // documentation. What must be absent is the gate in the code.
    const code = readSrc("./htmlToPdf.ts")
      .split("\n")
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join("\n");
    expect(code).not.toContain("executablePath()");
    expect(code).toContain("process.env.CARE_CHROMIUM_PATH");
    // The override reaches the launch, which is the only place it can take effect.
    expect(code).toContain("executablePath: override");
  });
});
