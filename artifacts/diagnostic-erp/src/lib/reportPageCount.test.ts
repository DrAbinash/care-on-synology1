/**
 * The page-count readout's words.
 *
 * The number itself is the server's (`api-server/src/lib/htmlToPdf.ts`), and the
 * reason it is the server's is measured there: a workstation-side height model
 * agreed with the real PDF on 45 of 48 documents and was wrong in one direction
 * only — a page short. This file holds what the surface is allowed to say about
 * the answer it gets back, because the difference between "Draft: 1 page" and a
 * blank box beside `Font` is the difference between a radiologist stepping the
 * size and a radiologist finding out at the printer.
 *
 * The refusal shapes are the real `HttpError` / `NetworkError` classes from
 * `lib/fetchApi`, built the way that client builds them, rather than hand-made
 * error objects: a classifier written against an invented shape is exactly the
 * case where a green test sat behind a door that answered 502.
 */
import { describe, expect, it } from "vitest";
import { HttpError, NetworkError } from "@/lib/fetchApi";
import {
  MAX_REPORT_PAGES,
  PAGE_COUNT_QUERY_PARAM,
  countPaintedKeyImages,
  describePageCount,
  pageCountQueryUrl,
  pageCountRefusalCode,
  type PageCountAnswer,
} from "./reportPageCount";

const answer = (pages: number, keyImageCount: number | null = null): PageCountAnswer =>
  keyImageCount === null ? { pages, cached: false } : { pages, cached: false, keyImageCount };

const base = {
  subject: "draft" as const,
  serverBacked: true,
  counting: false,
  error: null,
  visibleKeyImageCount: 0,
};

describe("the count URL is the preview URL plus one question", () => {
  it("appends the parameter the doors read, and asks nothing of a page that has no server", () => {
    expect(pageCountQueryUrl("/api/patient-reports/7/print?preview=true&fontSizeSteps=-2"))
      .toBe(`/api/patient-reports/7/print?preview=true&fontSizeSteps=-2&${PAGE_COUNT_QUERY_PARAM}=1`);
    expect(pageCountQueryUrl(null)).toBeNull();
  });
});

describe("what the number is a count of", () => {
  it("names the document the measurement was taken on", () => {
    const draft = describePageCount({ ...base, answer: answer(1) });
    const signed = describePageCount({ ...base, subject: "signed", answer: answer(1) });
    expect(draft?.label).toBe("Draft: 1 page");
    expect(signed?.label).toBe("Signed: 1 page");
    // Plural only when there is more than one sheet to count.
    expect(describePageCount({ ...base, answer: answer(2) })?.label).toBe("Draft: 2 pages");
  });

  it("tells the draft's truth: its own page has no signature block", () => {
    // The signed band is 41.4 mm against a draft slot's 17.2 mm on a sheet pinned
    // at 290 mm, which is what turned one approved page into two between proofing
    // and signing. A draft count that did not say so would be a prediction.
    const draft = describePageCount({ ...base, answer: answer(1) });
    expect(draft?.detail).toContain("no signature block");
    expect(draft?.detail).toContain("after signing");
    expect(draft?.detail).not.toMatch(/\bwill (be|be on)\b/);
  });

  it("says the signed number is the printed one, not an estimate", () => {
    const signed = describePageCount({ ...base, subject: "signed", answer: answer(2) });
    expect(signed?.detail).toContain("this is what the printer makes");
    expect(signed?.detail).not.toContain("signature block");
  });
});

describe("the clinic's two-page rule, as a colour", () => {
  it("is green at one, amber at two and red beyond", () => {
    expect(describePageCount({ ...base, answer: answer(1) })?.tone).toBe("fits");
    expect(describePageCount({ ...base, answer: answer(MAX_REPORT_PAGES) })?.tone).toBe("tight");
    expect(describePageCount({ ...base, answer: answer(MAX_REPORT_PAGES + 1) })?.tone).toBe("over");
    expect(describePageCount({ ...base, answer: answer(MAX_REPORT_PAGES + 2) })?.tone).toBe("over");
  });

  it("names the sheets it is over by, and the control that fixes it", () => {
    const over = describePageCount({ ...base, answer: answer(4) });
    expect(over?.detail).toContain("2 sheets");
    expect(over?.detail).toContain("Font or Spacing");
    expect(describePageCount({ ...base, answer: answer(3) })?.detail).toContain("1 sheet");
  });
});

describe("a count is refused in the server's own words, never as a blank", () => {
  it("reads the code out of the body the door writes", () => {
    for (const code of ["PDF_RENDERER_NO_BROWSER", "PDF_RENDERER_LAUNCH_FAILED", "PAGE_COUNT_BUSY", "PAGE_COUNT_PREVIEW_ONLY"] as const) {
      const err = new HttpError("refused", code === "PAGE_COUNT_BUSY" ? 409 : code === "PAGE_COUNT_PREVIEW_ONLY" ? 400 : 501, { error: "said", code });
      expect(pageCountRefusalCode(err), code).toBe(code);
      const readout = describePageCount({ ...base, answer: null, error: err });
      expect(readout?.tone).toBe("refused");
      expect(readout?.label).toBe("Pages: not measured");
      expect(readout?.detail.length).toBeGreaterThan(20);
    }
  });

  it("falls back to the status when a proxy rewrote the body", () => {
    // 502-class gateway answers reach this side as NetworkError with a status and
    // no body; 409/501 from HttpError without one.
    expect(pageCountRefusalCode(new NetworkError("unavailable", 501))).toBe("PDF_RENDERER_UNAVAILABLE");
    expect(pageCountRefusalCode(new HttpError("Busy", 409))).toBe("PAGE_COUNT_BUSY");
    expect(pageCountRefusalCode(new Error("something else"))).toBeNull();
  });

  it("prints a plain not-measured for a reason this side cannot see", () => {
    const readout = describePageCount({ ...base, answer: null, error: new HttpError("Report not found", 404) });
    expect(readout).toEqual({
      label: "Pages: not measured",
      detail: "The server did not measure this document, so no page count is shown.",
      tone: "refused",
    });
  });

  it("says the busy refusal is worth another press, and the browserless one is not", () => {
    expect(describePageCount({ ...base, answer: null, error: new HttpError("x", 409, { code: "PAGE_COUNT_BUSY" }) })?.detail)
      .toContain("Try again in a moment");
    expect(describePageCount({ ...base, answer: null, error: new HttpError("x", 501, { code: "PDF_RENDERER_NO_BROWSER" }) })?.detail)
      .toContain("nothing was printed or delivered");
  });
});

describe("when there is no number to show, show nothing", () => {
  it("renders no readout over the workstation's own degraded page", () => {
    // A count here would be the optimistic arithmetic this control replaced.
    expect(describePageCount({ ...base, serverBacked: false, answer: answer(2) })).toBeNull();
  });

  it("waits for the server rather than guessing", () => {
    expect(describePageCount({ ...base, answer: null, counting: true })).toEqual({
      label: "Pages…",
      detail: "Measuring how many sheets this document breaks into.",
      tone: "pending",
    });
    expect(describePageCount({ ...base, answer: null, counting: false, error: null })).toBeNull();
  });
});

describe("the images the count is of", () => {
  it("counts the cells the page paints, which is what the renderer emits per image", () => {
    const html = `<figure class="image-cell"><img src="x"></figure>`
      + `<figure class="image-cell image-cell-pending"><img src=""></figure>`;
    expect(countPaintedKeyImages(html)).toBe(2);
    expect(countPaintedKeyImages("<div>no images</div>")).toBe(0);
    expect(countPaintedKeyImages(null)).toBe(0);
  });

  it("names the shortfall when the server drew fewer than the screen shows", () => {
    const readout = describePageCount({
      ...base,
      answer: answer(2, 1),
      visibleKeyImageCount: 3,
    });
    expect(readout?.detail).toContain("screen shows 3 images");
    expect(readout?.detail).toContain("this render drew 1");
  });

  it("says nothing about images when the server drew every one", () => {
    const equal = describePageCount({ ...base, answer: answer(1, 2), visibleKeyImageCount: 2 });
    const more = describePageCount({ ...base, answer: answer(1, 3), visibleKeyImageCount: 2 });
    expect(equal?.detail).not.toContain("images but");
    expect(more?.detail).not.toContain("images but");
  });
});
