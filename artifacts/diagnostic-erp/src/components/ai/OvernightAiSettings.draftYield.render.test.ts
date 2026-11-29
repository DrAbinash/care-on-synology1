/**
 * @vitest-environment node
 */
import { describe, it, expect, beforeAll } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import OvernightAiSettings from "./OvernightAiSettings";

/** Mirrors api-server's `DraftYield` — the packages are not linked in CI. */
type DraftYield = {
  drafts: number;
  attested: number;
  validated: number;
  skippedValidation: number;
  noUsableText: number;
  inconsistent: number;
  windowHours: number;
  verdict: string;
  verdictLabel: string;
};

/**
 * The 100-day outage was invisible because no screen asked whether a draft had
 * been validated — every job reported success, and the queue looked healthy. This
 * renders the panel itself (react-dom/server, no DOM environment needed) so the
 * wire is proven end to end: the diagnostics payload's `draftYield` becomes a
 * number AND a sentence the operator can read, in the tone its verdict deserves.
 *
 * A source grep cannot show that: the key can exist in the file while the JSX
 * renders `—` forever, which is the failure this whole lane keeps hitting.
 */

const NOT_VALIDATING: DraftYield = {
  drafts: 27,
  attested: 27,
  validated: 0,
  skippedValidation: 27,
  noUsableText: 0,
  inconsistent: 0,
  windowHours: 24,
  verdict: "NOT_VALIDATING",
  verdictLabel:
    "0 of 27 draft(s) in the last 24 h were validated, so none is exportable and none is sign-out-able: 27 never reached the validation contract and 0 came back with no readable report text.",
};

const HEALTHY: DraftYield = {
  drafts: 27,
  attested: 27,
  validated: 27,
  skippedValidation: 0,
  noUsableText: 0,
  inconsistent: 0,
  windowHours: 24,
  verdict: "VALIDATING",
  verdictLabel: "All 27 draft(s) in the last 24 h were validated and carry readable report text.",
};

beforeAll(() => {
  // Nothing here should reach the network; a real fetch would make the render
  // depend on a server that is not running.
  globalThis.fetch = (() => Promise.reject(new Error("the panel must render from cache"))) as typeof fetch;
});

function renderWith(draftYield: DraftYield | null) {
  const qc = new QueryClient();
  qc.setQueryData(["ai-modality-policies"], []);
  qc.setQueryData(["ai-scheduler-config"], { nightStart: 22, nightEnd: 6, maxConcurrentJobs: 1 });
  qc.setQueryData(["ai-queue"], { items: [] });
  qc.setQueryData(["ai-night-batch-preview"], {});
  qc.setQueryData(["feature-flags", "ff_radiology_ai"], true);
  qc.setQueryData(["ai-overnight-diagnostics"], {
    worker: "HEALTHY",
    nightWindow: "active",
    clinicPeak: "inactive",
    localAi: "reachable",
    model: "gemma3:12b",
    queueDepth: 0,
    lastSuccessfulDraftAt: "2026-11-28T20:00:00+05:30",
    draftYield,
  });
  return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(OvernightAiSettings)));
}

function leaf(html: string, testid: string) {
  return html.match(new RegExp(`data-testid="${testid}"[^>]*>([\\s\\S]*?)</(?:span|p)>`))?.[1] ?? "";
}

describe("the overnight panel states the draft yield", () => {
  it("renders the count the diagnostics payload carries", () => {
    const html = renderWith(NOT_VALIDATING);
    const count = leaf(html, "diagnostics-draft-yield");
    expect(count).toContain("Drafts validated (24 h)");
    expect(count).toContain("0/27");
    expect(html).toContain("text-red-700");
  });

  it("renders the sentence, not just the number", () => {
    const html = renderWith(NOT_VALIDATING);
    const detail = leaf(html, "diagnostics-draft-yield-detail");
    // An operator needs the cause, because "0" alone reads as "quiet night".
    expect(detail).toContain("never reached the validation contract");
    expect(detail).toContain("none is exportable");
  });

  it("reads calmly when every draft was validated", () => {
    const html = renderWith(HEALTHY);
    const count = leaf(html, "diagnostics-draft-yield");
    expect(count).toContain("27/27");
    expect(count).not.toMatch(/text-red-700/);
    expect(leaf(html, "diagnostics-draft-yield-detail")).toContain("All 27 draft(s)");
  });

  it("shows an em dash instead of a reassuring zero before the payload has one", () => {
    const html = renderWith(null);
    const count = leaf(html, "diagnostics-draft-yield");
    expect(count).toContain("Drafts validated (24 h)");
    // Absence must not render as 0/0, which is the shape that reads "no traffic"
    // on a night that produced 27 unvalidated drafts.
    expect(count).toContain("—");
    expect(leaf(html, "diagnostics-draft-yield-detail")).toBe("");
  });
});
