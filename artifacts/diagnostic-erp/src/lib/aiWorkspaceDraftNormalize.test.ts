import { describe, expect, it } from "vitest";
import { normalizeAiWorkspaceDraft } from "./aiClient";

describe("normalizeAiWorkspaceDraft", () => {
  it("maps fetchApi empty-body {} (HTTP 204) to null", () => {
    expect(normalizeAiWorkspaceDraft({})).toBeNull();
  });

  it("maps null/undefined/non-objects to null", () => {
    expect(normalizeAiWorkspaceDraft(null)).toBeNull();
    expect(normalizeAiWorkspaceDraft(undefined)).toBeNull();
    expect(normalizeAiWorkspaceDraft("x")).toBeNull();
  });

  it("rejects objects missing draft identity", () => {
    expect(normalizeAiWorkspaceDraft({ findings: [] })).toBeNull();
    expect(normalizeAiWorkspaceDraft({ draftId: 1 })).toBeNull();
  });

  it("normalizes missing findings/impression/evidence arrays", () => {
    const draft = normalizeAiWorkspaceDraft({
      draftId: 9,
      studyInstanceUid: "1.2.3",
      findings: [{ key: "f0", text: "Disc bulge" }],
    });
    expect(draft).not.toBeNull();
    expect(draft!.findings).toHaveLength(1);
    expect(draft!.findings[0]!.evidence).toEqual([]);
    expect(draft!.impression).toEqual([]);
    expect(draft!.measurements).toEqual([]);
    expect(draft!.provenance.modelVersion).toBe("unknown");
  });

  it("preserves a well-formed draft", () => {
    const draft = normalizeAiWorkspaceDraft({
      draftId: 3,
      studyInstanceUid: "uid",
      status: "shadow",
      degraded: false,
      qualityScore: 0.8,
      findings: [{ key: "f0", text: "Normal", evidence: [{ evidenceType: "image", confidence: 0.9 }] }],
      quarantinedCount: 0,
      measurements: [],
      impression: ["Normal study."],
      provenance: {
        modelVersion: "m1",
        promptVersion: "p1",
        rulesVersion: "r1",
        degraded: false,
        createdAt: "2026-01-01",
      },
    });
    expect(draft?.impression).toEqual(["Normal study."]);
    expect(draft?.findings[0]?.evidence[0]?.confidence).toBe(0.9);
    expect(draft?.provenance.modelVersion).toBe("m1");
  });

  // The reason sentence is the whole point of the panel leg: without this field the
  // panel can only say "No grounded findings." and the pipeline's named cause is lost
  // on the reporting surface.
  it("carries the empty-reason sentence through to the workspace draft", () => {
    const draft = normalizeAiWorkspaceDraft({
      draftId: 5,
      studyInstanceUid: "uid",
      emptyReasonLabel: "The model replied with text that could not be read as a structured draft.",
    });
    expect(draft?.emptyReasonLabel).toBe("The model replied with text that could not be read as a structured draft.");
  });

  it("treats a missing, non-string or whitespace-only reason as absent", () => {
    const absent = normalizeAiWorkspaceDraft({ draftId: 6, studyInstanceUid: "uid" });
    expect(absent?.emptyReasonLabel).toBeNull();
    const blank = normalizeAiWorkspaceDraft({ draftId: 7, studyInstanceUid: "uid", emptyReasonLabel: "   " });
    expect(blank?.emptyReasonLabel).toBeNull();
    const wrong = normalizeAiWorkspaceDraft({ draftId: 8, studyInstanceUid: "uid", emptyReasonLabel: 42 });
    expect(wrong?.emptyReasonLabel).toBeNull();
  });

  it("trims the reason so it renders as prose, not as padded text", () => {
    const draft = normalizeAiWorkspaceDraft({ draftId: 9, studyInstanceUid: "uid", emptyReasonLabel: "  The AI provider did not answer within the timeout.  " });
    expect(draft?.emptyReasonLabel).toBe("The AI provider did not answer within the timeout.");
  });
});
