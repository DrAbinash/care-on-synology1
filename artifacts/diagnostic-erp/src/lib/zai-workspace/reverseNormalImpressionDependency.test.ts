/**
 * The Impression "re-read" dependency must arm on a whole-study normal claim in the
 * Findings beside an asserted abnormality in the Impression — the REVERSE of the
 * direction it already read.
 *
 * The study-normal arm compared abnormal-Findings against a normal-Impression only.
 * The validator's normal-vs-abnormal rule (reportValidator medicalConsistencyWarnings)
 * reads BOTH directions, so a report whose Findings say "Normal MRI of the brain."
 * while the Impression concludes "Acute infarct in the right MCA territory." raised
 * three contradiction warnings on the badge yet left `impressionNeedsRefresh` false.
 * Measured before the fix: needsRefresh=false, reasons=[].
 *
 * The fix mirrors the validator using the same shared vocabulary. These tests pin both
 * directions, the absence of over-fire on a correctly normal report and on a consistent
 * abnormal one, and that a recorded review still silences the arm.
 */
import { beforeEach, describe, expect, it } from "vitest";

import {
  evaluateImpressionDependency,
  impressionFingerprint,
} from "../observationLedger";
import { clinicalContentSignature } from "@workspace/report-quality";
import { useWorkspace } from "./store";
import { emptyClinicalState } from "./clinicalStateReset";

const dep = (findings: string, impression: string, basis?: Parameters<typeof evaluateImpressionDependency>[0]["basis"]) =>
  evaluateImpressionDependency({ findings, impression, patches: [], provenance: {}, basis });

const NORMAL_FINDINGS = "Normal MRI of the brain.";
const ABNORMAL_IMPRESSION = "Acute infarct in the right MCA territory.";

describe("the dependency arms on a normal claim beside an abnormality in either direction", () => {
  it("flags normal Findings with an abnormal Impression (the reverse direction)", () => {
    const d = dep(NORMAL_FINDINGS, ABNORMAL_IMPRESSION);
    expect(d.needsRefresh).toBe(true);
    expect(d.reasons).toContain("impression-contradicts-findings");
  });

  it("still flags abnormal Findings with a normal Impression (the original direction)", () => {
    const d = dep(ABNORMAL_IMPRESSION, NORMAL_FINDINGS);
    expect(d.needsRefresh).toBe(true);
    expect(d.reasons).toContain("impression-contradicts-findings");
  });

  it("does not flag a correctly normal report", () => {
    const d = dep(NORMAL_FINDINGS, "Normal MRI of the brain.");
    expect(d.needsRefresh).toBe(false);
    expect(d.reasons).not.toContain("impression-contradicts-findings");
  });

  it("does not flag a consistent abnormal report", () => {
    const d = dep(ABNORMAL_IMPRESSION, ABNORMAL_IMPRESSION);
    expect(d.reasons).not.toContain("impression-contradicts-findings");
  });

  it("a recorded review of this exact pairing still silences the arm", () => {
    const basis = {
      findingsSignature: clinicalContentSignature(NORMAL_FINDINGS),
      impressionFingerprint: impressionFingerprint(ABNORMAL_IMPRESSION),
      recordedBy: "review" as const,
    };
    const d = dep(NORMAL_FINDINGS, ABNORMAL_IMPRESSION, basis);
    expect(d.reasons).not.toContain("impression-contradicts-findings");
  });
});

describe("the store banner follows the same rule", () => {
  beforeEach(() => {
    useWorkspace.setState({ ...emptyClinicalState() } as never);
  });

  it("a normal Findings beside an abnormal Impression arms the banner, and Keep clears it", () => {
    const S = () => useWorkspace.getState();
    S().setField("findings", NORMAL_FINDINGS, { source: "manual" });
    S().setField("impression", ABNORMAL_IMPRESSION, { source: "manual" });
    expect(S().impressionNeedsRefresh).toBe(true);
    expect(S().impressionDependencyReasons).toContain("impression-contradicts-findings");

    S().markImpressionReviewed();
    expect(S().impressionNeedsRefresh).toBe(false);
  });
});