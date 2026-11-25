import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Browser } from "playwright";
import {
  PdfRendererUnavailable,
  pdfRendererRefusal,
  renderHtmlToPdf,
  resetPdfRendererProbeForTests,
} from "./htmlToPdf";

/**
 * Which failure means what, tested against the messages Playwright itself
 * writes rather than ones typed into a fixture.
 *
 * That distinction is the point. The renderer keys on the producer's words, so a
 * fixture that invented a plausible string could stay green while real
 * browserless images produced the other verdict — the same way the route test
 * for a 502 stayed green while the real fetch threw a NetworkError. So both
 * genuine messages below are captured by launching for real and keeping the
 * Error the library actually threw, and the mocked launch is only the delivery
 * mechanism that lets the module under test see it on demand.
 *
 * `htmlToPdf.capability.test.ts` holds the arms that need a real browser; this
 * file holds the ones that need a real FAILURE, which is the state production
 * was in and the state a CI machine with a pruned cache could be in again.
 */

const mocks = vi.hoisted(() => ({
  launchImpl: null as null | ((options: { executablePath?: string }) => Promise<unknown>),
  realLaunch: null as null | ((options: { executablePath?: string }) => Promise<unknown>),
}));

vi.mock("playwright", async (importOriginal) => {
  const actual = (await importOriginal()) as {
    chromium: { launch: (options?: { executablePath?: string }) => Promise<unknown> };
  };
  mocks.realLaunch = (options) => actual.chromium.launch(options);
  return {
    ...actual,
    chromium: {
      ...actual.chromium,
      launch: (options: { executablePath?: string }) =>
        (mocks.launchImpl ?? mocks.realLaunch!)(options),
    },
  };
});

const here = dirname(fileURLToPath(import.meta.url));

/** Launch for real and keep the Error the library actually threw. */
async function genuineLaunchFailure(executablePath: string): Promise<Error> {
  let caught: unknown;
  let launched = false;
  try {
    await mocks.realLaunch!({ executablePath });
    launched = true;
  } catch (err) {
    caught = err;
  }
  expect(launched, `a launch at ${executablePath} is expected to fail`).toBe(false);
  expect(caught).toBeInstanceOf(Error);
  return caught as Error;
}

/** A path that is not there: the library's own missing-executable words. */
function genuineMissingExecutableError(): Promise<Error> {
  return genuineLaunchFailure(join(here, "no-such-browser"));
}

/** A file that exists but is not executable: the library's own spawn error. */
function genuineSpawnError(): Promise<Error> {
  return genuineLaunchFailure(join(here, "htmlToPdf.ts"));
}

function fakeBrowser(pdf = async () => Buffer.from("%PDF-1.4 fake")) {
  const calls = { setContent: [] as unknown[][], pdf: [] as unknown[][], close: 0 };
  const page = {
    setContent: async (...a: unknown[]) => calls.setContent.push(a),
    pdf: async (...a: unknown[]) => {
      calls.pdf.push(a);
      return pdf();
    },
  };
  const browser = {
    newPage: async () => page,
    close: async () => {
      calls.close++;
    },
  };
  return { browser: browser as unknown as Browser, calls };
}

describe("a browserless image is refused, and remembered", () => {
  beforeEach(() => {
    resetPdfRendererProbeForTests();
    delete process.env.CARE_CHROMIUM_PATH;
    mocks.launchImpl = null;
  });

  it("classifies Playwright's real missing-executable words as no_browser", async () => {
    const genuine = await genuineMissingExecutableError();
    // The key the production code reads, pinned against the producer's output.
    expect(genuine.message).toMatch(/doesn't exist/i);
    const launch = vi.fn().mockRejectedValue(new Error(genuine.message));
    mocks.launchImpl = launch;

    const err = await renderHtmlToPdf("<html></html>").catch((e) => e);
    expect(err).toBeInstanceOf(PdfRendererUnavailable);
    expect((err as PdfRendererUnavailable).pdfRendererFailure).toBe("no_browser");
    expect(launch).toHaveBeenCalledTimes(1);
    // The producer's message carries a filesystem path. It must not reach a
    // clinician, so the refusal is the module's own fixed sentence.
    expect(err.message).not.toContain(genuine.message);
    expect(err.message).not.toContain("no-such-browser");
  });

  it("short-circuits the later requests once it knows there is no browser", async () => {
    const genuine = await genuineMissingExecutableError();
    const first = vi.fn().mockRejectedValue(new Error(genuine.message));
    mocks.launchImpl = first;
    await expect(renderHtmlToPdf("<html></html>")).rejects.toBeInstanceOf(PdfRendererUnavailable);

    // A browser cannot appear under a running server, so the second request must
    // not pay for a spawn — and must not be talked into rendering by a launch
    // that has since started succeeding.
    const nowWorking = fakeBrowser();
    const second = vi.fn().mockResolvedValue(nowWorking.browser);
    mocks.launchImpl = second;
    const err2 = await renderHtmlToPdf("<html></html>").catch((e) => e);
    expect((err2 as PdfRendererUnavailable).pdfRendererFailure).toBe("no_browser");
    expect(second).not.toHaveBeenCalled();
    expect(pdfRendererRefusal()).toBe(err2);
  });

  it("does not classify a real spawn failure as a missing browser, and retries it", async () => {
    const genuine = await genuineSpawnError();
    expect(genuine.message).not.toMatch(/doesn't exist/i);
    const launch = vi.fn().mockRejectedValue(new Error(genuine.message));
    mocks.launchImpl = launch;

    const err = await renderHtmlToPdf("<html></html>").catch((e) => e);
    expect((err as PdfRendererUnavailable).pdfRendererFailure).toBe("launch_failed");
    // A busy NAS that could not fork is not a property of the image: nothing is
    // cached, so the next request tries again instead of 501-ing until restart.
    expect(pdfRendererRefusal()).toBeNull();
    await expect(renderHtmlToPdf("<html></html>")).rejects.toBeInstanceOf(PdfRendererUnavailable);
    expect(launch).toHaveBeenCalledTimes(2);
  });
});

describe("the render path it takes when the browser does start", () => {
  beforeEach(() => {
    resetPdfRendererProbeForTests();
    delete process.env.CARE_CHROMIUM_PATH;
    mocks.launchImpl = null;
  });

  it("prints with the template's own page size and always closes the browser", async () => {
    const { browser, calls } = fakeBrowser();
    const launch = vi.fn().mockResolvedValue(browser);
    mocks.launchImpl = launch;

    const pdf = await renderHtmlToPdf("<html><body>x</body></html>");
    expect(pdf.toString("latin1")).toContain("%PDF");
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({ args: ["--no-sandbox", "--disable-setuid-sandbox"] }),
    );
    expect(calls.setContent[0]).toEqual(["<html><body>x</body></html>", { waitUntil: "networkidle" }]);
    expect(calls.pdf[0][0]).toMatchObject({ printBackground: true, preferCSSPageSize: true });
    expect(calls.close).toBe(1);
  });

  it("closes the browser when the page throws, so a crash cannot leak a process", async () => {
    const { browser, calls } = fakeBrowser(async () => {
      throw new Error("Page crashed");
    });
    mocks.launchImpl = vi.fn().mockResolvedValue(browser);
    await expect(renderHtmlToPdf("<html></html>")).rejects.toThrow("Page crashed");
    expect(calls.close).toBe(1);
    // A mid-render crash is not the browserless verdict: nothing is cached.
    expect(pdfRendererRefusal()).toBeNull();
  });
});

describe("the operator override reaches the launch", () => {
  beforeEach(() => {
    resetPdfRendererProbeForTests();
    delete process.env.CARE_CHROMIUM_PATH;
    mocks.launchImpl = null;
  });

  it("passes CARE_CHROMIUM_PATH as the executable to start", async () => {
    // Any existing file serves here: what is under test is that the value
    // reaches `launch`, not that it is a binary. The capability file proves an
    // actual binary through that door renders, and that a value which does not
    // exist is refused before anything is spawned.
    const configured = join(here, "htmlToPdf.ts");
    expect(existsSync(configured)).toBe(true);
    process.env.CARE_CHROMIUM_PATH = configured;
    resetPdfRendererProbeForTests();
    const { browser } = fakeBrowser();
    const launch = vi.fn().mockResolvedValue(browser);
    mocks.launchImpl = launch;

    await renderHtmlToPdf("<html></html>");
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ executablePath: configured }));
  });

  it("launches without an executablePath when the operator set nothing", async () => {
    const { browser } = fakeBrowser();
    const launch = vi.fn().mockResolvedValue(browser);
    mocks.launchImpl = launch;
    await renderHtmlToPdf("<html></html>");
    expect(launch.mock.calls[0][0]).not.toHaveProperty("executablePath");
  });
});
