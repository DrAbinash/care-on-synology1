/**
 * The yield classifier is the sentence the clinic's own AI panel reads. These
 * cases are the shapes the overnight lane has actually produced, including the
 * one that went unnoticed for ~100 days: jobs succeeding, queue draining, and
 * zero drafts validated.
 */
import { describe, it, expect } from "vitest";
import { classifyOvernightDraftYield, type DraftYieldCounts } from "./overnightDraftYield";

function counts(over: Partial<DraftYieldCounts> = {}): DraftYieldCounts {
  return {
    drafts: 0,
    attested: 0,
    validated: 0,
    skippedValidation: 0,
    noUsableText: 0,
    inconsistent: 0,
    ...over,
  };
}

describe("overnight draft yield verdict", () => {
  it("says there is nothing to judge when no draft was written", () => {
    const y = classifyOvernightDraftYield(counts(), 24);
    expect(y.verdict).toBe("NO_TRAFFIC");
    // Not green-by-absence: an empty window is not the lane working.
    expect(y.verdictLabel).toMatch(/not the same as the lane working/);
  });

  it("refuses to read pre-attestation rows as a passing night", () => {
    const y = classifyOvernightDraftYield(counts({ drafts: 40 }), 24);
    // A build older than the attestation fix cannot answer the question, and
    // pretending otherwise is how 634 rows of `validated = true` stayed unread.
    expect(y.verdict).toBe("NOT_ATTESTED");
    expect(y.verdictLabel).toMatch(/older than the attestation fix/);
  });

  it("calls the 100-day outage out loud", () => {
    const y = classifyOvernightDraftYield(
      counts({ drafts: 199, attested: 199, skippedValidation: 199 }),
      24,
    );
    expect(y.verdict).toBe("NOT_VALIDATING");
    expect(y.verdictLabel).toMatch(/^0 of 199 draft\(s\) in the last 24 h were validated/);
    expect(y.verdictLabel).toContain("199 never reached the validation contract");
  });

  it("separates a skipped validation from a model that said nothing", () => {
    const y = classifyOvernightDraftYield(
      counts({ drafts: 10, attested: 10, skippedValidation: 7, noUsableText: 3 }),
      24,
    );
    expect(y.verdict).toBe("NOT_VALIDATING");
    expect(y.verdictLabel).toContain("7 never reached the validation contract");
    expect(y.verdictLabel).toContain("3 came back with no readable report text");
  });

  it("reports a partial night without hiding either cause", () => {
    const y = classifyOvernightDraftYield(
      counts({ drafts: 20, attested: 20, validated: 12, skippedValidation: 5, noUsableText: 3 }),
      24,
    );
    expect(y.verdict).toBe("PARTIAL");
    expect(y.verdictLabel).toContain("12 of 20");
    expect(y.verdictLabel).toContain("5 skipped validation");
    expect(y.verdictLabel).toContain("3 produced no readable text");
  });

  it("says the lane is working only when every draft was validated", () => {
    const y = classifyOvernightDraftYield(counts({ drafts: 6, attested: 6, validated: 6 }), 24);
    expect(y.verdict).toBe("VALIDATING");
    expect(y.verdictLabel).toContain("All 6 draft(s)");
  });

  it("names a row whose column contradicts its own attestation", () => {
    const y = classifyOvernightDraftYield(
      counts({ drafts: 4, attested: 4, validated: 2, skippedValidation: 2, inconsistent: 2 }),
      24,
    );
    // The exact state that hid the outage: `validated = true` with no evidence
    // behind it. A partial rollout must show up here, not be averaged away.
    expect(y.verdictLabel).toContain("2 row(s) claim validated while their own attestation contradicts it");
  });

  it("does not let a negative count produce a nonsense sentence", () => {
    const y = classifyOvernightDraftYield(counts({ drafts: -5, attested: -1, validated: -2 }), 24);
    expect(y.drafts).toBe(0);
    expect(y.attested).toBe(0);
    expect(y.validated).toBe(0);
    expect(y.verdict).toBe("NO_TRAFFIC");
  });
});
