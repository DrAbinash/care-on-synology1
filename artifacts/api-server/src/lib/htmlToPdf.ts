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

import { createHash } from "node:crypto";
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
 * ── How many pages a report document actually breaks into ──────────────────
 *
 * WHY THE ANSWER COMES FROM A RENDERED PDF. "How many pages will this be?" is a
 * question about the printer's paginator, and the only paginator that owns this
 * document is the one that lays it out: Chromium, with the report template's own
 * `@page` box, its `break-inside: avoid` bands, its orphans and widows, and its
 * repeating table head. Anything measured on screen is arithmetic over a document
 * that is NOT being paginated. Measured 28 Nov on this repo's own renderer — 48
 * synthetic letter-pad reports across prose length, the ± size steps, the draft
 * and signed foot band, and the measurements table — a workstation-side height
 * model (`ceil((tbody + tfoot) / (290mm − thead))`) agreed with the real PDF page
 * count on 45 of 48 and on every miss it was one page SHORT. A count that is
 * sometimes optimistic is the worst possible shape for this control: the owner's
 * rule is "most reports on 1 page, all on 2", and a number that says 2 while the
 * printer makes 3 is the exact defect he reported on his first real Composer
 * report ("unsigned pdf is in 1 page. as i signed, it became 2 page").
 *
 * So the count is taken from the PDF the same renderer produces for the doors
 * that deliver bytes, over the SAME HTML string the preview answers with, with
 * `preferCSSPageSize: true` — the flag that makes those bytes paginate by the
 * template's `@page` rather than by a library default. One document, one
 * paginator, one number.
 *
 * WHAT THAT COSTS, AND THE TWO RULES THAT KEEP IT AFFORDABLE. Every launch here
 * spawns a browser, and this server runs beside the clinic's PACS on one box that
 * has already stalled its Docker daemon under array pressure. So: (1) at most ONE
 * count render at a time process-wide, and a second request is REFUSED with
 * `PAGE_COUNT_BUSY` instead of queueing behind it — a queue would silently turn
 * one press into a line of browser launches, and the workstation already knows how
 * to show a busy count; (2) the answer is memoised by a hash of the document, so
 * the same page counted twice — a reload, a second tab, a re-opened study — costs
 * no browser. The cache keys and values are a hash and an integer; no patient text,
 * no report text, no HTML is retained.
 */

/** The page count a PDF states about itself, read off its own object tree.
 *  `Math.max` because a document carries one `/Type /Pages` per page tree, and
 *  an incremental update can leave an older, smaller tree in the bytes. */
export function pdfPageCount(pdf: Buffer): number {
  const text = pdf.toString("latin1");
  const counts = [...text.matchAll(/\/Type\s*\/Pages\b[\s\S]{0,120}\/Count\s+(\d+)/g)]
    .map((m) => Number(m[1]))
    .filter((n) => Number.isFinite(n));
  return counts.length ? Math.max(...counts) : 0;
}

/** Thrown when a count was asked for while another count held the browser. Not a
 *  failure of the document — the caller retries. */
export class PageCountBusy extends Error {
  readonly code = "PAGE_COUNT_BUSY";
  constructor() {
    super("A page count is already being rendered. Try again in a moment.");
    this.name = "PageCountBusy";
  }
}

let countInFlight = false;
const pageCountCache = new Map<string, number>();
const PAGE_COUNT_CACHE_MAX = 64;

function pageCountKey(html: string): string {
  return createHash("sha256").update(html).digest("base64url").slice(0, 32);
}

export type PageCountResult = { pages: number; cached: boolean };

/** Paginate one already-built report document and say how many pages it is.
 *  Throws `PdfRendererUnavailable` (the browser is not here) and `PageCountBusy`
 *  (someone else holds the browser) — both are named refusals, never a guessed
 *  number. */
export async function renderHtmlPageCount(html: string): Promise<PageCountResult> {
  if (browserlessVerdict) throw browserlessVerdict;
  const key = pageCountKey(html);
  const hit = pageCountCache.get(key);
  if (hit !== undefined) return { pages: hit, cached: true };
  if (countInFlight) throw new PageCountBusy();

  countInFlight = true;
  try {
    const pages = pdfPageCount(await renderHtmlToPdf(html));
    // A render that reports no page tree at all is not "0 pages": it is a document
    // this reader could not count, and a 0 on the surface would read as "empty
    // report". Refuse it instead of showing it.
    if (pages < 1) throw new Error("The page count could not be read from the rendered document.");
    if (pageCountCache.size >= PAGE_COUNT_CACHE_MAX) pageCountCache.delete(pageCountCache.keys().next().value as string);
    pageCountCache.set(key, pages);
    return { pages, cached: false };
  } finally {
    countInFlight = false;
  }
}

/** Test hook: forget the in-flight flag and the memoised counts. */
export function resetPageCountStateForTests(): void {
  countInFlight = false;
  pageCountCache.clear();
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
