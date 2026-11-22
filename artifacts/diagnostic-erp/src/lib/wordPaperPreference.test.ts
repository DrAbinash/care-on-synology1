import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WORD_PAPER_STORAGE_KEY, readWordPaper, writeWordPaper } from "./wordPaperPreference";

// The exporter's own suite proves what each paper value DOES to the archive; this
// file is about the switch itself — that an absent, junk or unreadable store lands
// on the pad rather than printing a second CARE logo under the pad's own.
function stubStorage(initial: Record<string, string> = {}, opts: { throwOnRead?: boolean } = {}) {
  const store = new Map(Object.entries(initial));
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => {
        if (opts.throwOnRead) throw new Error("SecurityError: storage is blocked");
        return store.has(key) ? store.get(key)! : null;
      },
      setItem: (key: string, value: string) => void store.set(key, value),
    },
  });
  return store;
}

describe("the Word paper switch", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("defaults to the pre-printed pad when this browser has never chosen", () => {
    stubStorage();
    expect(readWordPaper()).toBe("pad");
  });

  it("reads the stored plain-paper choice back", () => {
    stubStorage({ [WORD_PAPER_STORAGE_KEY]: "blank" });
    expect(readWordPaper()).toBe("blank");
  });

  it("falls back to the pad for any value it does not recognise", () => {
    // An older build, a hand-edited store, or a typo must not silently put the
    // letterhead on a pad that already carries one.
    for (const junk of ["", " ", "PLAIN", "Pad", "true", "1", "undefined", "null"]) {
      stubStorage({ [WORD_PAPER_STORAGE_KEY]: junk });
      expect(readWordPaper(), `stored value ${JSON.stringify(junk)}`).toBe("pad");
    }
  });

  it("falls back to the pad when storage is not reachable at all", () => {
    // A private-mode / blocked-storage browser must still print the daily case.
    stubStorage({}, { throwOnRead: true });
    expect(readWordPaper()).toBe("pad");
  });

  it("writes what the click chose, so the next mount reads it back", () => {
    const store = stubStorage();
    writeWordPaper("blank");
    expect(store.get(WORD_PAPER_STORAGE_KEY)).toBe("blank");
    expect(readWordPaper()).toBe("blank");
    writeWordPaper("pad");
    expect(readWordPaper()).toBe("pad");
  });

  it("survives a failed write without throwing at the switch", () => {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: () => null,
        setItem: () => {
          throw new Error("QuotaExceeded");
        },
      },
    });
    expect(() => writeWordPaper("blank")).not.toThrow();
    expect(readWordPaper()).toBe("pad");
  });

  it("is keyed per browser beside the other export switches, not in the server row", () => {
    // Pinned because the server's report-preference row already carries the
    // `showLetterpadHeader` boolean the PDF door writes. Reusing that column for
    // Word is the wiring the owner's ruling reversed: one switch, two papers,
    // and a logo printed on top of a logo.
    expect(WORD_PAPER_STORAGE_KEY).toBe("care-report-word-paper");
  });
});
