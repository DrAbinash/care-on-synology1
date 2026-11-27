/**
 * reportPageCount.ts — the only sentence the page-count readout is allowed to
 * print, decided away from the component so it can be tested without a browser,
 * a database or a React tree.
 *
 * WHY THE NUMBER IS THE SERVER'S AND NEVER AN ARITHMETIC ON THIS ONE. "How many
 * sheets is this?" is a question about the printer's paginator. Measured 28 Nov
 * against this repo's own renderer — 48 synthetic letter-pad reports across prose
 * length, the ± Font/Spacing steps, the draft and signed foot band and the
 * measurements table — a workstation-side height model agreed with the real PDF
 * on 45 of 48, and every one of the three misses was a page SHORT. The client
 * already has such a model (`measureIframeDocHeight` in ReportExportPanel), and it
 * is what makes the preview scroll, but a control whose whole job is "will this fit
 * on the sheet I want" cannot be optimistic in one direction and silent in the
 * other. So the number is rendered by the server's Chromium over the very HTML the
 * preview is painted from, and this module only says what that answer means.
 *
 * WHAT THE NUMBER IS A COUNT OF, AND WHAT IT IS NOT. A draft page carries no
 * signature block: nothing authorizes it, so no name, qualification, registration
 * number or timestamp is printed on it. The signed copy adds that band — measured
 * on the owner's own two PDFs, 17.2 mm of sheet for `DRAFT (not signed)` against
 * 41.4 mm for a signed block, on a letter-pad sheet pinned at 290 mm — and that
 * difference is what turned his first one-page report into a two-page one between
 * proofing and signing. So a draft's count is honestly the DRAFT's length and the
 * readout says which document it measured instead of implying a prediction.
 * Predicting the signed page from a draft rendered "as if signed" is refused by
 * `draftPreviewNamesNoSigner.request.test.ts`, and it would name a signer on a
 * document no one has authorized anyway.
 */

/** The query parameter the two preview doors read. One name, one value, so a
 *  door's contract cannot drift from the surface that calls it. */
export const PAGE_COUNT_QUERY_PARAM = "pageCount";

/**
 * The count URL is the preview URL the pane is already showing plus one
 * parameter — never a second URL assembled from separately-read settings. A
 * number computed over a different document than the one on screen is a
 * coincidence, not a measurement.
 */
export function pageCountQueryUrl(previewUrl: string | null): string | null {
  return previewUrl ? `${previewUrl}&${PAGE_COUNT_QUERY_PARAM}=1` : null;
}

/** What the server answers: the page count of the document it just built, and
 *  how many key images it managed to draw into it. */
export type PageCountAnswer = {
  pages: number;
  cached?: boolean;
  keyImageCount?: number | null;
};

/** Which document the number belongs to. */
export type PageCountSubject = "signed" | "draft";

export type PageCountTone = "fits" | "tight" | "over" | "pending" | "refused";

export type PageCountReadout = {
  /** The chip's own words. */
  label: string;
  /** The full sentence behind them (the tooltip, and the screen-reader label). */
  detail: string;
  tone: PageCountTone;
};

/** The clinic's rule, as the owner set it: most reports on one page, every
 *  report on at most two. A third sheet is not a tighter layout — it is the rule
 *  being broken, and the chip must not colour it the same as a two. */
export const MAX_REPORT_PAGES = 2;

/** The refusal names the server's page-count doors answer with. */
export const PAGE_COUNT_REFUSALS = {
  PDF_RENDERER_NO_BROWSER: "This server has no headless Chromium to measure a page with, so nothing was printed or delivered.",
  PDF_RENDERER_LAUNCH_FAILED: "The server's Chromium would not start, so the page could not be measured. Try again in a moment.",
  /** A 501 whose body this side could not read: the renderer refused, and which
   *  half of the refusal it was is not knowable from here. */
  PDF_RENDERER_UNAVAILABLE: "This server could not render the document, so it could not measure it. Nothing was printed or delivered.",
  PAGE_COUNT_BUSY: "Another page is being measured on the server right now. Try again in a moment.",
  PAGE_COUNT_PREVIEW_ONLY: "A page count is a preview question, and this request was not a preview.",
} as const;

/**
 * The named refusal behind an error, or null when nothing names it.
 *
 * Read off three shapes in order of how much they know: the body's `code`, which
 * every one of these doors writes; then the status, for a refusal that reached the
 * client through a proxy that rewrote the body; then nothing, which is the honest
 * answer and prints a plain "not measured" rather than a guess about a reason this
 * side cannot see.
 */
export function pageCountRefusalCode(error: unknown): string | null {
  const body = (error as { details?: unknown } | null | undefined)?.details as
    | { code?: unknown }
    | undefined;
  if (typeof body?.code === "string") return body.code;
  const err = error as { status?: number; answeredStatus?: number | null } | null | undefined;
  const status = err?.status ?? err?.answeredStatus ?? null;
  if (status === 409) return "PAGE_COUNT_BUSY";
  if (status === 501) return "PDF_RENDERER_UNAVAILABLE";
  if (status === 400) return "PAGE_COUNT_PREVIEW_ONLY";
  return null;
}

/**
 * Key images actually painted on the page the radiologist is looking at.
 *
 * Counted in the HTML rather than read off the picker, because the picker can hold
 * a film the report excludes and the merge step can supply a film the server could
 * not reach — the number that matters is what is on the sheet. `image-cell` is the
 * figure the renderer emits per image (including a cell whose pixels never
 * arrived), which is what `keyImageCount` counts server-side, so the two are the
 * same unit.
 */
export function countPaintedKeyImages(html: string | null | undefined): number {
  if (!html) return 0;
  return (html.match(/class="image-cell/g) ?? []).length;
}

export function describePageCount(input: {
  /** The last answer this document earned, or null while none exists. */
  answer: PageCountAnswer | null;
  /** Signed artifact or draft — the two print different foot bands. */
  subject: PageCountSubject;
  /** The preview on screen is the server's own document. When it is the
   *  workstation's degraded client render there is no server page to count, and
   *  a number invented here would be the optimistic arithmetic this control
   *  exists to replace: so the readout renders nothing at all. */
  serverBacked: boolean;
  counting: boolean;
  error: unknown;
  /** Images on the page the radiologist is looking at. The number the server
   *  measured is carried by `answer.keyImageCount`, so the two cannot drift. */
  visibleKeyImageCount: number;
}): PageCountReadout | null {
  if (!input.serverBacked) return null;

  const answer = input.answer;
  if (!answer) {
    if (input.error) {
      const code = pageCountRefusalCode(input.error);
      const known = code ? PAGE_COUNT_REFUSALS[code as keyof typeof PAGE_COUNT_REFUSALS] : undefined;
      return {
        label: "Pages: not measured",
        detail: known
          ?? "The server did not measure this document, so no page count is shown.",
        tone: "refused",
      };
    }
    if (input.counting) {
      return {
        label: "Pages…",
        detail: "Measuring how many sheets this document breaks into.",
        tone: "pending",
      };
    }
    return null;
  }

  const subjectLabel = input.subject === "signed" ? "Signed" : "Draft";
  const pages = answer.pages;
  const tone: PageCountTone =
    pages <= 1 ? "fits" : pages === MAX_REPORT_PAGES ? "tight" : "over";
  const sentences: string[] = [
    input.subject === "signed"
      ? "Measured by the server's renderer on this signed copy itself, so this is what the printer makes."
      : "Measured on this draft page. A draft prints no signature block, so the signed copy can be a sheet longer — read this number again after signing.",
  ];
  if (pages > MAX_REPORT_PAGES) {
    sentences.unshift(`Over the clinic's two-page rule by ${pages - MAX_REPORT_PAGES} ${pages - MAX_REPORT_PAGES === 1 ? "sheet" : "sheets"}: step Font or Spacing down until it fits.`);
  }
  const counted = answer.keyImageCount;
  if (typeof counted === "number" && input.visibleKeyImageCount > counted) {
    sentences.push(
      `The screen shows ${input.visibleKeyImageCount} ${input.visibleKeyImageCount === 1 ? "image" : "images"} but this render drew ${counted}, so the count is of the page with ${counted}.`,
    );
  }
  return {
    label: `${subjectLabel}: ${pages} ${pages === 1 ? "page" : "pages"}`,
    detail: sentences.join(" "),
    tone,
  };
}
