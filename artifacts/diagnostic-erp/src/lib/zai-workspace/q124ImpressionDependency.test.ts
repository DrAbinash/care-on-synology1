/**
 * The Impression "re-read" dependency must arm on a within-section self-contradiction
 * (Q124) — the same defect the live quality validator already flags.
 *
 * `sectionsContradict` (what the dependency read) is the union of laterality +
 * cross-section contradictions only. A section that both denies and asserts the SAME
 * fact ("No acute infarct. Acute infarct…") is invisible to the cross-section rule,
 * because the section also carries a standing mention, so the pairing never sees a
 * pure denial. Q124 (`withinSectionContradictions`) reads a section against itself and
 * is wired into reportValidator and the canonical tier — but not, before this, into
 * the dependency. Measured: a self-contradicting Impression raised Q124 in the
 * validator yet left `impressionNeedsRefresh` false, so the Conclusion reached the
 * sign dialog unflagged.
 *
 * The fix adds the within-section reading to the dependency (workspace layer only; the
 * shared report-quality contract is untouched). These tests pin the arm, the absence
 * of over-fire on a correct normal report, and that a recorded review still silences it.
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

const SELF_IMP = "No acute infarct. Acute infarct in the right MCA territory.";
const FINDINGS_INFARCT = "Acute infarct in the right MCA territory.";

describe("the dependency arms on a within-section self-contradiction", () => {
  it("flags a self-contradicting Impression the cross-section rule cannot see", () => {
    const d = dep(FINDINGS_INFARCT, SELF_IMP);
    expect(d.needsRefresh).toBe(true);
    expect(d.reasons).toContain("impression-contradicts-findings");
  });

  it("flags a self-contradicting Findings section", () => {
    const d = dep(SELF_IMP, FINDINGS_INFARCT);
    expect(d.needsRefresh).toBe(true);
    expect(d.reasons).toContain("impression-contradicts-findings");
  });

  it("does not flag a correct normal brain report", () => {
    const findings = "No acute infarct. No restricted diffusion on DWI/ADC. Basal ganglia are normal in signal.";
    const d = dep(findings, "Normal MRI of the brain.");
    expect(d.needsRefresh).toBe(false);
    expect(d.reasons).not.toContain("impression-contradicts-findings");
  });

  it("a recorded review of this exact pairing still silences the arm", () => {
    const basis = {
      findingsSignature: clinicalContentSignature(FINDINGS_INFARCT),
      impressionFingerprint: impressionFingerprint(SELF_IMP),
      recordedBy: "review" as const,
    };
    const d = dep(FINDINGS_INFARCT, SELF_IMP, basis);
    expect(d.reasons).not.toContain("impression-contradicts-findings");
  });
});

describe("the store banner follows the same rule", () => {
  beforeEach(() => {
    useWorkspace.setState({ ...emptyClinicalState() } as never);
  });

  it("typing a self-contradicting Impression arms the banner, and Keep clears it", () => {
    const S = () => useWorkspace.getState();
    S().setField("findings", FINDINGS_INFARCT, { source: "manual" });
    S().setField("impression", SELF_IMP, { source: "manual" });
    expect(S().impressionNeedsRefresh).toBe(true);
    expect(S().impressionDependencyReasons).toContain("impression-contradicts-findings");

    S().markImpressionReviewed();
    expect(S().impressionNeedsRefresh).toBe(false);
  });
});