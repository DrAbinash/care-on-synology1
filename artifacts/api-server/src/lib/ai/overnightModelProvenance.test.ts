/**
 * The provenance classifier is the sentence the clinic's AI panel reads about which
 * model wrote its drafts. The cases are the shapes the lane actually produces at a
 * cutover: rows with no digest yet, a box that will not answer, a night that spans a
 * re-pull, and the outage state where the newest draft silently stops recording one.
 *
 * What every case guards is the same thing: no verdict may be built on absence. A
 * panel that reads green because two unknowns happen to match is the panel that read
 * green through ~100 days of unvalidated drafts (#1494).
 */
import { describe, it, expect } from "vitest";
import {
  classifyOvernightModelProvenance,
  shortDigest,
  type ModelProvenanceCounts,
} from "./overnightModelProvenance";

const TAG = "gemma3:12b";
const DIGEST_A = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const DIGEST_B = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function counts(over: Partial<ModelProvenanceCounts> = {}): ModelProvenanceCounts {
  return {
    tag: TAG,
    drafts: 0,
    rowsWithDigest: 0,
    distinctDigests: 0,
    lastDraftDigest: null,
    lastDraftAt: null,
    currentDigest: null,
    ...over,
  };
}

describe("shortDigest", () => {
  it("reads a sha as twelve characters without the prefix", () => {
    expect(shortDigest(DIGEST_A)).toBe("aaaaaaaaaaaa");
    expect(shortDigest("   ")).toBe("—");
    expect(shortDigest(null)).toBe("—");
    expect(shortDigest(undefined)).toBe("—");
    // A digest that is shorter than the display window must not render as empty.
    expect(shortDigest("abc")).toBe("abc");
  });
});

describe("overnight model provenance verdict", () => {
  it("says nothing can be judged without a resolved tag", () => {
    expect(classifyOvernightModelProvenance(counts({ tag: "  ", drafts: 30, rowsWithDigest: 30, lastDraftDigest: DIGEST_A, currentDigest: DIGEST_A }), 24).verdict)
      .toBe("NOT_CONFIGURED");
    // An unresolved tag must not fall through into UNCHANGED on matching digests.
    expect(classifyOvernightModelProvenance(counts({ tag: "" }), 24).verdictLabel).toMatch(/No overnight model tag is resolved/);
  });

  it("separates an empty window from a working lane, in both directions of the probe", () => {
    const withBox = classifyOvernightModelProvenance(counts({ currentDigest: DIGEST_A }), 24);
    expect(withBox.verdict).toBe("NO_DRAFTS");
    expect(withBox.verdictLabel).toMatch(/No draft in the last 24 h/);
    expect(withBox.verdictLabel).toMatch(/aaaaaaaaaaaa/);

    const silentBox = classifyOvernightModelProvenance(counts(), 24);
    expect(silentBox.verdict).toBe("NO_DRAFTS");
    expect(silentBox.verdictLabel).toMatch(/not reporting a current digest either/);
  });

  it("calls an unchanged binary only when both sides actually reported one", () => {
    const y = classifyOvernightModelProvenance(
      counts({ drafts: 12, rowsWithDigest: 12, distinctDigests: 1, lastDraftDigest: DIGEST_A, currentDigest: DIGEST_A, lastDraftAt: "2026-11-28T10:30:00.000Z" }),
      24,
    );
    expect(y.verdict).toBe("UNCHANGED");
    expect(y.verdictLabel).toMatch(/same binary the box runs for gemma3:12b now \(aaaaaaaaaaaa\)/);
    // Marked UTC: the panel's own clock is IST and an unmarked stamp gets read wrong.
    expect(y.verdictLabel).toMatch(/written 2026-11-28 10:30 UTC/);
  });

  it("treats two spellings of one digest as one binary, not a re-pull", () => {
    const y = classifyOvernightModelProvenance(
      counts({ drafts: 5, rowsWithDigest: 5, distinctDigests: 1, lastDraftDigest: "sha256:AbCd1234", currentDigest: "SHA256:abcd1234" }),
      24,
    );
    expect(y.verdict).toBe("UNCHANGED");
    // And two digests of one length still differ.
    expect(classifyOvernightModelProvenance(
      counts({ drafts: 5, rowsWithDigest: 5, distinctDigests: 2, lastDraftDigest: "sha256:AbCd1234", currentDigest: "sha256:abcd1235" }),
      24,
    ).verdict).toBe("CHANGED");
  });

  it("names a re-pull and what it costs", () => {
    const y = classifyOvernightModelProvenance(
      counts({ drafts: 9, rowsWithDigest: 9, distinctDigests: 2, lastDraftDigest: DIGEST_A, currentDigest: DIGEST_B, lastDraftAt: new Date("2026-11-28T02:00:00.000Z") }),
      24,
    );
    expect(y.verdict).toBe("CHANGED");
    expect(y.verdictLabel).toMatch(/is not the one the newest draft/);
    expect(y.verdictLabel).toMatch(/bbbbbbbbbbbb/);
    expect(y.verdictLabel).toMatch(/written 2026-11-28 02:00 UTC/);
    expect(y.verdictLabel).toMatch(/came from the old one/);
  });

  it("says pre-digest rows are not yet recorded rather than unchanged", () => {
    const y = classifyOvernightModelProvenance(counts({ drafts: 40, rowsWithDigest: 0, currentDigest: DIGEST_A }), 24);
    expect(y.verdict).toBe("NOT_RECORDED_YET");
    expect(y.verdictLabel).toMatch(/none of the 40 draft\(s\) in the last 24 h/);
    expect(y.verdictLabel).toMatch(/The next draft will carry it/);
  });

  it("flags the lane going unattributed again, and says so with the box silent too", () => {
    const boxAnswering = classifyOvernightModelProvenance(
      counts({ drafts: 20, rowsWithDigest: 17, distinctDigests: 1, lastDraftDigest: null, currentDigest: DIGEST_A }),
      24,
    );
    expect(boxAnswering.verdict).toBe("DIGEST_LOST");
    expect(boxAnswering.verdictLabel).toMatch(/17 of 20 draft\(s\)/);
    expect(boxAnswering.verdictLabel).toMatch(/the box reports gemma3:12b at aaaaaaaaaaaa/);

    const boxSilentToo = classifyOvernightModelProvenance(
      counts({ drafts: 20, rowsWithDigest: 17, distinctDigests: 1, lastDraftDigest: null, currentDigest: null }),
      24,
    );
    expect(boxSilentToo.verdict).toBe("DIGEST_LOST");
    expect(boxSilentToo.verdictLabel).toMatch(/not reporting a current digest either/);
    // It must not claim the drafts came from the tag it was asked about.
    expect(boxSilentToo.verdictLabel).not.toMatch(/records binary/);
  });

  it("keeps a recorded draft visible when the box stops answering", () => {
    const y = classifyOvernightModelProvenance(
      counts({ drafts: 6, rowsWithDigest: 6, distinctDigests: 1, lastDraftDigest: DIGEST_A, currentDigest: null, lastDraftAt: "2026-11-28T01:00:00.000Z" }),
      24,
    );
    expect(y.verdict).toBe("BOX_SILENT");
    expect(y.verdictLabel).toMatch(/records binary aaaaaaaaaaaa, written 2026-11-28 01:00 UTC/);
    expect(y.verdictLabel).toMatch(/a re-pull since then would not be visible/);
  });

  it("refuses to distinguish the model at all when neither side speaks", () => {
    const y = classifyOvernightModelProvenance(counts({ drafts: 15 }), 24);
    expect(y.verdict).toBe("NOTHING_ESTABLISHED");
    expect(y.verdictLabel).toMatch(/Neither the box nor any of the 15 draft\(s\)/);
  });

  it("says out loud when one window spans more than one binary", () => {
    const y = classifyOvernightModelProvenance(
      counts({ drafts: 30, rowsWithDigest: 30, distinctDigests: 3, lastDraftDigest: DIGEST_A, currentDigest: DIGEST_A }),
      24,
    );
    expect(y.verdict).toBe("UNCHANGED");
    // The newest draft matching the box does not mean the window was one model.
    expect(y.verdictLabel).toMatch(/3 different binaries produced drafts inside this window/);

    expect(classifyOvernightModelProvenance(
      counts({ drafts: 30, rowsWithDigest: 30, distinctDigests: 1, lastDraftDigest: DIGEST_A, currentDigest: DIGEST_A }),
      24,
    ).verdictLabel).not.toMatch(/different binaries/);
  });

  it("clamps nonsense counts instead of printing them", () => {
    const y = classifyOvernightModelProvenance(counts({ drafts: -4, rowsWithDigest: -2, distinctDigests: -1 }), 24);
    expect(y.drafts).toBe(0);
    expect(y.rowsWithDigest).toBe(0);
    expect(y.distinctDigests).toBe(0);
    expect(y.verdict).toBe("NO_DRAFTS");
    expect(y.verdictLabel).not.toMatch(/-4/);
  });

  it("survives an unreadable draft timestamp instead of throwing", () => {
    const y = classifyOvernightModelProvenance(
      counts({ drafts: 3, rowsWithDigest: 3, distinctDigests: 1, lastDraftDigest: DIGEST_A, currentDigest: DIGEST_A, lastDraftAt: "not a date" }),
      24,
    );
    expect(y.verdict).toBe("UNCHANGED");
    expect(y.verdictLabel).not.toMatch(/written/);
    expect(y.verdictLabel).not.toMatch(/UTC/);
  });

  it("returns normalised values and the window it was called with", () => {
    const y = classifyOvernightModelProvenance(
      counts({ tag: `  ${TAG}  `, drafts: 2, rowsWithDigest: 2, distinctDigests: 1, lastDraftDigest: `  ${DIGEST_A} `, currentDigest: DIGEST_B }),
      12,
    );
    expect(y.tag).toBe(TAG);
    expect(y.lastDraftDigest).toBe(DIGEST_A);
    expect(y.windowHours).toBe(12);
    expect(y.verdictLabel).toMatch(/last 12 h/);
  });
});
