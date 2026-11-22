/**
 * Which sheet the Word copy is printed on.
 *
 * The clinic runs two kinds of paper at the reporting station:
 *
 * - `"pad"` — the pre-printed CARE letter-pad, whose top ~42 mm already carries
 *   the logo and the centre name. The .docx must leave that space EMPTY; printing
 *   the letterhead again lands it below the pad's own and reads as a misprint
 *   (owner ruling 2026-11-22). This is the default.
 * - `"blank"` — plain white paper. The .docx prints the CARE letterhead itself,
 *   the way the PDF and the screen doors do.
 *
 * The choice is a property of the workstation and the sheet loaded in it, not of
 * the report, so it lives in this browser beside the other per-station export
 * settings (`care-report-last-export-format`) rather than in the server's
 * preference row — which is what the PDF door's Header switch writes.
 *
 * The Word door reads this at click time rather than being handed a value, so
 * what prints always matches the switch as he left it, even if the panel that
 * drew it has since unmounted.
 */
export type WordPaper = "pad" | "blank";

export const WORD_PAPER_STORAGE_KEY = "care-report-word-paper";

/** The stored paper, or the pad when nothing usable is stored.
 *  Anything unrecognised falls back to the pad on purpose: the safe failure is
 *  the blank header he prints every day, not a letterhead doubled under the
 *  pad's own. */
export function readWordPaper(): WordPaper {
  try {
    return window.localStorage.getItem(WORD_PAPER_STORAGE_KEY) === "blank" ? "blank" : "pad";
  } catch {
    return "pad";
  }
}

export function writeWordPaper(paper: WordPaper): void {
  try {
    window.localStorage.setItem(WORD_PAPER_STORAGE_KEY, paper);
  } catch {
    /* non-fatal — the next read falls back to the pad */
  }
}
