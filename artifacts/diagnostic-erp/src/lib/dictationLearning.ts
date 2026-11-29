/**
 * dictationLearning.ts — the client half of "the engine learns my corrections".
 *
 * One call per ACCEPTED dictation: the text the preview showed against the text
 * that was actually kept. The server harvests term pairs from that difference
 * (`api-server/src/lib/ai/dictationLearn.ts` holds the rules) and never stores
 * the sentences themselves.
 *
 * Kept free of imports, exactly like voiceDictationPolish.ts, so a test can pass
 * a stub POST and assert what a correction reports without a React tree, a store
 * or the API-client graph.
 */

export interface DictationHarvestResponse {
  learnable: number;
  pending: number;
  refused: Array<{ reason: string }>;
}

/** Identical text is not a correction, and an unchanged preview is the common
 *  case: reporting it would be one useless POST per dictation. Comparison is
 *  case-insensitive because re-capitalising is not a vocabulary lesson either —
 *  the server-side harvest would discard it anyway. */
export function isDictationCorrection(shown: string, kept: string): boolean {
  const a = (shown ?? "").trim(), b = (kept ?? "").trim();
  return Boolean(a) && Boolean(b) && a.toLowerCase() !== b.toLowerCase();
}

/**
 * Fire-and-forget by design. A learning report is not part of the save: it must
 * never delay, block, or fail the dictation the radiologist just accepted, so
 * every failure path here — thrown, rejected, timed out, malformed — resolves to
 * `false` and is swallowed. The `timeout` is generous precisely because nothing
 * waits on it except a test.
 */
export async function reportDictationCorrection(
  shown: string,
  kept: string,
  post: (body: { shownText: string; keptText: string }) => Promise<unknown>,
  timeoutMs = 3000,
): Promise<boolean> {
  if (!isDictationCorrection(shown, kept)) return false;
  let timer = 0;
  try {
    const raced = await Promise.race([
      post({ shownText: shown, keptText: kept }),
      new Promise<null>((resolve) => { timer = window.setTimeout(() => resolve(null), timeoutMs); }),
    ]);
    if (raced == null) return false;
    const r = raced as Record<string, unknown>;
    return Number(r.learnable) > 0 || Number(r.pending) > 0;
  } catch {
    return false;
  } finally {
    if (timer) window.clearTimeout(timer);
  }
}
