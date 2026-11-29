/**
 * The client half of the dictation learner, with a stub POST and no React —
 * the same shape voiceDictationPolish.test.ts uses, for the same reason: the
 * only contract here is "one accepted dictation reports at most one correction,
 * and nothing about it can fail the save".
 *
 * The branch that matters most is the identical-text one. Every dictation the
 * radiologist accepts WITHOUT editing is the common case, and a learner that
 * POSTed those would send a sentence of a real report to the server on every
 * single utterance for no reason at all.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isDictationCorrection, reportDictationCorrection } from "./dictationLearning";

/** `window` does not exist in the node test environment; the module only needs
 *  the two timer functions off it. */
function stubWindow() {
  vi.stubGlobal("window", {
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>),
  });
}

const SHOWN = "The the cal sac is patent.";
const KEPT = "The thecal sac is patent.";

beforeEach(() => { stubWindow(); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("what counts as a correction", () => {
  it("takes a changed word", () => {
    expect(isDictationCorrection(SHOWN, KEPT)).toBe(true);
  });

  it("ignores an untouched preview, and blank text on either side", () => {
    expect(isDictationCorrection(KEPT, KEPT)).toBe(false);
    expect(isDictationCorrection(`${KEPT}  `, `  ${KEPT}`)).toBe(false);
    expect(isDictationCorrection("", KEPT)).toBe(false);
    expect(isDictationCorrection(SHOWN, "   ")).toBe(false);
  });

  it("ignores a re-capitalisation, which is not a vocabulary lesson", () => {
    expect(isDictationCorrection("there is edema.", "There is edema.")).toBe(false);
  });
});

describe("a correction that is reported", () => {
  it("posts both texts and reports what the server stored", async () => {
    const post = vi.fn(async () => ({ learnable: 1, pending: 0, refused: [] }));
    expect(await reportDictationCorrection(SHOWN, KEPT, post)).toBe(true);
    expect(post).toHaveBeenCalledWith({ shownText: SHOWN, keptText: KEPT });
  });

  it("counts a pair held for review as a report that happened", async () => {
    const post = vi.fn(async () => ({ learnable: 0, pending: 1, refused: [] }));
    expect(await reportDictationCorrection(SHOWN, KEPT, post)).toBe(true);
  });

  it("says nothing was learned when every difference was refused", async () => {
    const post = vi.fn(async () => ({ learnable: 0, pending: 0, refused: [{ reason: "meaning_word" }] }));
    expect(await reportDictationCorrection(SHOWN, KEPT, post)).toBe(false);
  });

  it("never posts for an unchanged preview", async () => {
    const post = vi.fn(async () => ({ learnable: 0, pending: 0, refused: [] }));
    expect(await reportDictationCorrection(KEPT, KEPT, post)).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });
});

describe("a learning report that cannot be completed", () => {
  it("swallows a rejection", async () => {
    const post = vi.fn(async () => { throw new Error("offline"); });
    expect(await reportDictationCorrection(SHOWN, KEPT, post)).toBe(false);
  });

  it("swallows a malformed body instead of throwing into the accept path", async () => {
    expect(await reportDictationCorrection(SHOWN, KEPT, async () => "not json")).toBe(false);
    expect(await reportDictationCorrection(SHOWN, KEPT, async () => null)).toBe(false);
    expect(await reportDictationCorrection(SHOWN, KEPT, async () => ({}))).toBe(false);
  });

  it("gives up on its own deadline rather than hanging", async () => {
    // A POST that never answers is the LAN-drop case. The caller already fired
    // this and forget about it, so the promise still has to settle.
    const never = () => new Promise<never>(() => undefined);
    expect(await reportDictationCorrection(SHOWN, KEPT, never, 20)).toBe(false);
  });

  it("clears its timer when the answer wins the race", async () => {
    const clear = vi.spyOn(window, "clearTimeout");
    await reportDictationCorrection(SHOWN, KEPT, async () => ({ learnable: 1 }));
    expect(clear).toHaveBeenCalledTimes(1);
  });
});

/**
 * This is the assertion that keeps the feature honest about PHI: the client sends
 * the two sentences and nothing else — no study id, no patient field, no name.
 * Whatever the server does with them, what LEAVES the workstation is bounded.
 */
describe("what leaves the workstation", () => {
  it("sends exactly two fields", async () => {
    const post = vi.fn(async (_body: { shownText: string; keptText: string }) => ({ learnable: 1 }));
    await reportDictationCorrection(SHOWN, KEPT, post);
    const body = post.mock.calls[0]?.[0] ?? {};
    expect(Object.keys(body).sort()).toEqual(["keptText", "shownText"]);
  });
});
