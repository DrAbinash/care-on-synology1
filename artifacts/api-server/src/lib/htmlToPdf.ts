/**
 * htmlToPdf.ts — render already-built report HTML into a real PDF via a
 * headless Chromium.
 *
 * Measured 2026-11-25 on the running production api image: this function could
 * not run there at all. `playwright` 1.62.1 is installed and requireable, but
 * the image has no browser — `chromium.launch()` answered
 * "Executable doesn't exist at /root/.cache/ms-playwright/chromium_headless_shell-…".
 * The base stage installs with `pnpm install --ignore-scripts`, which skips
 * Playwright's own download step, and the runtime stage copies only
 * `node_modules`, never a browser cache. So every door below answered 500, and
 * `radiology_pacs_archive_revisions` has 0 rows with exactly one study reading
 * `pacs_archive_status = failed`: server-rendered PDFs have never worked here.
 *
 * Which is why a missing browser is a NAMED refusal rather than a crash. The
 * doors must never leave a report reading delivered when no bytes were produced
 * (D4), and a bare Express 500 gave the clinic nothing to act on. The refusal
 * follows `lib/pdfArchive.ts`, which already answers 501 when the server has no
 * Ghostscript — same shape, same reason: a document that cannot be made
 * honestly is better refused than fabricated.
 *
 * HOW existence is decided, and why it is not a path check. The first draft of
 * this file probed `chromium.executablePath()` and gated on `existsSync`. That
 * is the wrong binary. `executablePath()` reports the FULL Chromium
 * (`…/chromium-1234/chrome-win64/chrome.exe` measured here), while a headless
 * launch resolves a different executable: `getExecutableName()` in
 * playwright-core 1.62.1 returns `options.headless ? "chromium-headless-shell"
 * : "chromium"`. So an image that installs only the headless shell — which is
 * what the Dockerfile now does, and what `renderHtmlToPdf` launches — would have
 * read as "no browser" forever and every door would have returned the new 501
 * instead of the PDF it can now really make. A green test on the old probe would
 * not have caught that; the check has to be the launch itself.
 *
 * So: launch, and classify. "…doesn't exist…" is the browserless image, and is
 * remembered for the life of the process (no browser appears under a running
 * server without a restart, and the next request should not pay for another
 * spawn). Every other launch failure is `launch_failed` and is NOT remembered —
 * a busy NAS that cannot fork one more process deserves a retry on the next
 * request, not a 501 until the next deploy.
 *
 * `preferCSSPageSize: true` lets the report template's own `@page`/`@media
 * print` CSS (reportPresentation.ts) drive page size and margins, exactly as
 * a browser would when printing the same HTML via the existing /print route
 * — no separate page-size config to keep in sync here.
 */

import { existsSync } from "node:fs";
import type { Response } from "express";
import { chromium, type Browser } from "playwright";

/** Why this server cannot produce a PDF right now. */
export type PdfRendererFailure = "no_browser" | "launch_failed";

/**
 * Thrown when the PDF could not be rendered because the server has no usable
 * headless Chromium. The message is fixed text: no HTML, no patient data, and
 * no endpoint or path detail from the underlying error.
 */
export class PdfRendererUnavailable extends Error {
  readonly pdfRendererFailure: PdfRendererFailure;
  constructor(failure: PdfRendererFailure) {
    super(
      failure === "no_browser"
        ? "This PDF was not produced: the server has no headless Chromium to render it with. Nothing was marked delivered."
        : "This PDF was not produced: the server's headless Chromium did not start. Nothing was marked delivered.",
    );
    this.name = "PdfRendererUnavailable";
    this.pdfRendererFailure = failure;
  }
}

/**
 * Where an operator points the renderer at a Chromium the machine already has,
 * for the same reason `pdfArchive.ts` has `CARE_GHOSTSCRIPT_BIN`. It is passed to
 * `launch` as `executablePath`, so it selects the binary rather than merely
 * vetoing a probe — a knob that only refused would still have rendered with
 * whatever Playwright picked.
 */
function configuredExecutablePath(): string {
  return (process.env.CARE_CHROMIUM_PATH ?? "").trim();
}

/** A launch error that means "there is no browser here", Playwright's own words. */
function isMissingExecutable(message: string): boolean {
  return /doesn't exist/i.test(message);
}

/**
 * The remembered browserless verdict, or null when this process has not been
 * told it cannot render. Cached because the reason is a property of the image,
 * not of the moment; `launch_failed` deliberately never lands here.
 */
let browserlessVerdict: PdfRendererUnavailable | null = null;

/** The refusal this process is holding, if any — for ops surfaces and tests. */
export function pdfRendererRefusal(): PdfRendererUnavailable | null {
  return browserlessVerdict;
}

async function launchChromium(): Promise<Browser> {
  const override = configuredExecutablePath();
  if (override && !existsSync(override)) {
    // A configured path that is not there is the browserless image wearing a
    // different costume; say so before spawning anything.
    throw new PdfRendererUnavailable("no_browser");
  }
  try {
    return await chromium.launch({
      ...(override ? { executablePath: override } : {}),
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
  } catch (err) {
    if (err instanceof PdfRendererUnavailable) throw err;
    // The refusal is categorised, not forwarded: the reason Playwright gives
    // carries a filesystem path, and a path is not something to answer a
    // clinician with.
    const failure = isMissingExecutable(String((err as Error)?.message ?? ""))
      ? "no_browser"
      : "launch_failed";
    if (failure === "no_browser") browserlessVerdict ??= new PdfRendererUnavailable(failure);
    throw browserlessVerdict ?? new PdfRendererUnavailable(failure);
  }
}

export async function renderHtmlToPdf(html: string): Promise<Buffer> {
  if (browserlessVerdict) throw browserlessVerdict;

  const browser = await launchChromium();
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: "networkidle" });
    return await page.pdf({ printBackground: true, preferCSSPageSize: true });
  } finally {
    await browser.close();
  }
}

/**
 * Answer the refusal a caller can act on, and report whether this error WAS the
 * refusal. Returns false for anything else, so the caller rethrows and keeps
 * whatever status its own error handling gives.
 *
 * Call this BEFORE any share row, delivery stamp or audit line: the point of the
 * typed error is that no bytes means no delivery, and a 501 that still stamps
 * `delivered` would be worse than the 500 it replaces.
 */
export function respondPdfRendererUnavailable(res: Response, err: unknown): boolean {
  if (!(err instanceof PdfRendererUnavailable)) return false;
  res.status(501).json({
    error: err.message,
    code:
      err.pdfRendererFailure === "no_browser" ? "PDF_RENDERER_NO_BROWSER" : "PDF_RENDERER_LAUNCH_FAILED",
  });
  return true;
}

/** Test hook: forget the cached verdict (the server process caches for life). */
export function resetPdfRendererProbeForTests(): void {
  browserlessVerdict = null;
}
