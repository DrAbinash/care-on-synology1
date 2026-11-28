import { describe, it, expect } from "vitest";
import {
  decideInteropExport,
  draftCarriesContent,
  type ExportCandidate,
} from "./interopExportGate";

/**
 * The gate that decides whether an AI provisional report may leave as DICOM SR or
 * FHIR. Before this, the only rule was `validated = true`, and that boolean was
 * `DEFAULT true` in the schema and a hardcoded `true` in the writer — so the gate's
 * one input was a constant. These cases are the shapes that follows: a validated row
 * a validated row with nothing in it, an unvalidated row with real text in it, and
 * the version ordering a study actually accumulates overnight.
 */

const c = (version: number, validated: boolean, readable: boolean): ExportCandidate => ({
  version,
  validated,
  readable,
});

describe("decideInteropExport refuses for the reason it refuses", () => {
  it("says nothing was drafted when there is no draft at all", () => {
    const d = decideInteropExport({ drafts: [] });
    expect(d.exportable).toBe(false);
    expect(d.reason).toBe("NO_DRAFT");
    expect(d.detail).toMatch(/No AI draft exists/);
    // A refusal never selects a version.
    expect(d.version).toBeNull();
  });

  it("distinguishes 'never validated' from 'nothing drafted'", () => {
    const d = decideInteropExport({ drafts: [c(2, false, true), c(1, false, true)] });
    expect(d.exportable).toBe(false);
    expect(d.reason).toBe("NONE_VALIDATED");
    // The operator must be able to see there WAS content that the contract refused.
    expect(d.detail).toMatch(/2 draft version\(s\) exist and none is validated/);
  });

  it("refuses a validated row that carries no report, naming the version", () => {
    const d = decideInteropExport({ drafts: [c(1, true, false)] });
    expect(d.exportable).toBe(false);
    expect(d.reason).toBe("NO_READABLE_TEXT");
    expect(d.detail).toMatch(/newest validated version \(v1\)/);
    expect(d.detail).toMatch(/would be an empty document/);
    // One version: no dangling "the other 0 validated version(s)".
    expect(d.detail).not.toMatch(/other 0/);
  });

  it("counts the other empty validated versions when there are several", () => {
    const d = decideInteropExport({ drafts: [c(4, true, false), c(3, true, false), c(2, true, false)] });
    expect(d.reason).toBe("NO_READABLE_TEXT");
    expect(d.detail).toMatch(/v4/);
    expect(d.detail).toMatch(/other 2 validated version\(s\)/);
  });
});

describe("decideInteropExport picks the newest validated version that has content", () => {
  it("ships the newest validated version when it carries text", () => {
    const d = decideInteropExport({ drafts: [c(3, true, true), c(2, true, true), c(1, true, false)] });
    expect(d).toEqual({ exportable: true, version: 3, skippedEmpty: 0, reason: null, detail: null });
  });

  it("falls back past an empty newest version instead of shipping an empty report", () => {
    // The shape the old default produced after a bad regeneration: v2 was stored
    // empty, v1 holds the real report. The old gate exported v2 — an empty SR.
    const d = decideInteropExport({ drafts: [c(2, true, false), c(1, true, true)] });
    expect(d.exportable).toBe(true);
    expect(d.version).toBe(1);
    expect(d.skippedEmpty).toBe(1);
  });

  it("counts every empty validated version it stepped over", () => {
    const d = decideInteropExport({
      drafts: [c(5, true, false), c(4, true, false), c(3, true, false), c(2, true, true), c(1, true, true)],
    });
    expect(d.version).toBe(2);
    expect(d.skippedEmpty).toBe(3);
  });

  it("ignores unvalidated versions even when they carry text", () => {
    // A validated-but-empty study never falls back to a draft the contract refused:
    // `validated` still means the contract accepted it, and content is the second
    // question, not a replacement for it.
    const d = decideInteropExport({ drafts: [c(3, false, true), c(2, true, false), c(1, true, true)] });
    expect(d.version).toBe(1);
    expect(d.skippedEmpty).toBe(1);
  });

  it("does not need the rows in any particular order", () => {
    const d = decideInteropExport({ drafts: [c(1, true, true), c(4, true, false), c(3, true, true)] });
    expect(d.version).toBe(3);
  });
});

describe("an explicit version request is answered about that version", () => {
  it("exports it when it is validated and carries content", () => {
    const d = decideInteropExport({ requestedVersion: 2, drafts: [c(3, true, true), c(2, true, true)] });
    expect(d).toEqual({ exportable: true, version: 2, skippedEmpty: 0, reason: null, detail: null });
  });

  it("never falls back to an older version", () => {
    // The caller asked "export v4"; answering with v1 would put a different report on
    // the wire than the one being compared, and the caller cannot see the substitution.
    const d = decideInteropExport({ requestedVersion: 4, drafts: [c(4, true, false), c(1, true, true)] });
    expect(d.exportable).toBe(false);
    expect(d.reason).toBe("NO_READABLE_TEXT");
    expect(d.detail).toMatch(/version 4/);
  });

  it("says when the requested version was never drafted, and how many were", () => {
    const d = decideInteropExport({ requestedVersion: 9, drafts: [c(2, true, true), c(1, true, true)] });
    expect(d.reason).toBe("NO_DRAFT");
    expect(d.detail).toMatch(/version 9 was never drafted/);
    expect(d.detail).toMatch(/2 version\(s\) exist/);
  });

  it("says when the requested version exists but was never validated", () => {
    const d = decideInteropExport({ requestedVersion: 1, drafts: [c(1, false, true)] });
    expect(d.reason).toBe("NONE_VALIDATED");
    expect(d.detail).toMatch(/version 1 is not validated/);
  });

  it("treats version 0 as a real request, not as 'no version given'", () => {
    // `version ? …` would silently widen a request for v0 into a study-wide pick.
    const d = decideInteropExport({ requestedVersion: 0, drafts: [c(1, true, true)] });
    expect(d.reason).toBe("NO_DRAFT");
    expect(d.detail).toMatch(/version 0 was never drafted/);
  });
});

describe("draftCarriesContent asks the report builder's question", () => {
  it("accepts findings with real text", () => {
    expect(draftCarriesContent({ findings: [{ key: "f0", text: "No acute intracranial abnormality." }] })).toBe(true);
  });

  it("accepts an impression alone — a normal study says something", () => {
    expect(draftCarriesContent({ findings: [], impression: ["Normal MRI of the brain."] })).toBe(true);
  });

  it("accepts measurements alone", () => {
    expect(draftCarriesContent({ findings: [], impression: [], measurements: [{ id: "m0", value: 6, unit: "mm" }] })).toBe(true);
  });

  it("refuses whitespace and empty strings, which render as nothing", () => {
    expect(draftCarriesContent({ findings: [{ key: "f0", text: "   \n " }], impression: [""] })).toBe(false);
  });

  it("refuses a stored row that carries no keys at all", () => {
    expect(draftCarriesContent({ findings: [], measurements: [], impression: [] })).toBe(false);
    expect(draftCarriesContent({})).toBe(false);
    expect(draftCarriesContent(null)).toBe(false);
    expect(draftCarriesContent(undefined)).toBe(false);
  });

  it("does not crash on a draft_json that is not an object", () => {
    expect(draftCarriesContent("gemma3 said nothing")).toBe(false);
    expect(draftCarriesContent(42)).toBe(false);
    // A JSON scalar parses to an object-shaped value with non-array fields; the gate
    // must read those as absent, not as content.
    expect(draftCarriesContent({ findings: "none", impression: null, measurements: 3 })).toBe(false);
  });
});
