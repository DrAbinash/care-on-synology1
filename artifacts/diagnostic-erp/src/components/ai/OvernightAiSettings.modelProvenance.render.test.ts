/**
 * @vitest-environment node
 */
import { describe, it, expect, beforeAll } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import OvernightAiSettings from "./OvernightAiSettings";

/** Mirrors api-server's `ModelProvenance` — the packages are not linked in CI. */
type ModelProvenance = {
  tag: string;
  drafts: number;
  rowsWithDigest: number;
  distinctDigests: number;
  lastDraftDigest: string | null;
  lastDraftAt: string | null;
  currentDigest: string | null;
  windowHours: number;
  verdict: string;
  verdictLabel: string;
};

/**
 * The clinic re-pulls models on the box that runs them, and until #1507 no draft
 * recorded which binary it used. This renders the panel itself so the wire is proven
 * end to end: the diagnostics payload's `modelProvenance` becomes a count AND a
 * sentence, in the tone the verdict deserves.
 *
 * A source grep cannot show that — the key can exist in the file while the JSX renders
 * `—` forever, which is the failure this lane keeps hitting.
 */

const CHANGED: ModelProvenance = {
  tag: "gemma3:12b",
  drafts: 27,
  rowsWithDigest: 26,
  distinctDigests: 2,
  lastDraftDigest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  lastDraftAt: "2026-11-28T20:05:00.000Z",
  currentDigest: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  windowHours: 24,
  verdict: "CHANGED",
  verdictLabel:
    "The box's current gemma3:12b binary (bbbbbbbbbbbb) is not the one the newest draft in the last 24 h recorded (aaaaaaaaaaaa, written 2026-11-28 20:05 UTC). Drafts already on the shelf came from the old one; new ones will come from the new one. 2 different binaries produced drafts inside this window.",
};

const HEALTHY: ModelProvenance = {
  tag: "gemma3:12b",
  drafts: 27,
  rowsWithDigest: 27,
  distinctDigests: 1,
  lastDraftDigest: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  lastDraftAt: "2026-11-28T20:05:00.000Z",
  currentDigest: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  windowHours: 24,
  verdict: "UNCHANGED",
  verdictLabel:
    "The newest draft in the last 24 h recorded the same binary the box runs for gemma3:12b now (bbbbbbbbbbbb), written 2026-11-28 20:05 UTC.",
};

const LOST: ModelProvenance = {
  ...HEALTHY,
  rowsWithDigest: 17,
  distinctDigests: 1,
  lastDraftDigest: null,
  verdict: "DIGEST_LOST",
  verdictLabel:
    "17 of 27 draft(s) in the last 24 h record a binary but the newest one does not, while the box reports gemma3:12b at bbbbbbbbbbbb. Either that draft was answered by a different provider (which records no Ollama digest) or the digest stopped being read; drafts from here on are unattributed.",
};

beforeAll(() => {
  // Nothing here should reach the network; a real fetch would make the render
  // depend on a server that is not running.
  globalThis.fetch = (() => Promise.reject(new Error("the panel must render from cache"))) as typeof fetch;
});

function renderWith(modelProvenance: ModelProvenance | null) {
  const qc = new QueryClient();
  qc.setQueryData(["ai-modality-policies"], []);
  qc.setQueryData(["ai-scheduler-config"], { nightStart: 22, nightEnd: 6, maxConcurrentJobs: 1 });
  qc.setQueryData(["ai-queue"], { items: [] });
  qc.setQueryData(["ai-night-batch-preview"], {});
  qc.setQueryData(["feature-flags", "ff_radiology_ai"], true);
  qc.setQueryData(["ai-overnight-diagnostics"], {
    worker: "HEALTHY",
    nightWindow: "inactive",
    clinicPeak: "inactive",
    localAi: "reachable",
    model: "gemma3:12b",
    queueDepth: 0,
    draftYield: null,
    modelProvenance,
  });
  return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(OvernightAiSettings)));
}

function leaf(html: string, testid: string) {
  return html.match(new RegExp(`data-testid="${testid}"[^>]*>([\\s\\S]*?)</(?:span|p)>`))?.[1] ?? "";
}

/** The element's own opening tag — where its colour class lives. `leaf()` drops the
 *  attributes, so a tone asserted against it could only ever come from a descendant. */
function openingTag(html: string, testid: string) {
  return html.match(new RegExp(`<(?:p|span)[^<]*?data-testid="${testid}"[^>]*>`))?.[0] ?? "";
}

describe("the overnight panel states which model binary made the drafts", () => {
  it("renders the coverage the diagnostics payload carries", () => {
    const html = renderWith(CHANGED);
    const badge = leaf(html, "diagnostics-model-provenance");
    expect(badge).toContain("Drafts naming a model binary (24 h)");
    expect(badge).toContain("26/27");
    // The tone is read off this badge's own class, not the page: an unchanged night
    // also renders, and a page-wide grep would pass on the yield badge's red.
    expect(badge).toContain("text-red-700");
  });

  it("renders the sentence, not only the number", () => {
    const detail = leaf(renderWith(CHANGED), "diagnostics-model-provenance-detail");
    // An operator needs both digests: the number says coverage, the sentence says the
    // binary behind tonight's reports is not the one on the box.
    expect(detail).toContain("bbbbbbbbbbbb");
    expect(detail).toContain("aaaaaaaaaaaa");
    expect(detail).toContain("came from the old one");
    expect(detail).toContain("2 different binaries");
  });

  it("reads calmly when the box and the newest draft agree", () => {
    const html = renderWith(HEALTHY);
    const badge = leaf(html, "diagnostics-model-provenance");
    expect(badge).toContain("27/27");
    expect(badge).not.toMatch(/text-red-700/);
    expect(badge).toContain("text-foreground");
    expect(leaf(html, "diagnostics-model-provenance-detail")).toContain("same binary the box runs");
    // Calm means the sentence is not shouting either: a red line under a green number
    // is how an operator learns to ignore the panel.
    expect(openingTag(html, "diagnostics-model-provenance-detail")).toContain("text-muted-foreground");
    expect(openingTag(html, "diagnostics-model-provenance-detail")).not.toMatch(/text-red-700/);
  });

  it("alarms when the lane stops recording a binary mid-window", () => {
    const html = renderWith(LOST);
    expect(leaf(html, "diagnostics-model-provenance")).toContain("17/27");
    expect(leaf(html, "diagnostics-model-provenance")).toContain("text-red-700");
    expect(openingTag(html, "diagnostics-model-provenance-detail")).toContain("text-red-700");
    expect(leaf(html, "diagnostics-model-provenance-detail")).toContain("unattributed");
  });

  it("shows an em dash instead of a reassuring zero before the payload has one", () => {
    const html = renderWith(null);
    const badge = leaf(html, "diagnostics-model-provenance");
    expect(badge).toContain("—");
    // Absence must not render as 0/0, which reads "a quiet night" on a night whose
    // diagnostics call failed.
    expect(badge).not.toContain("0/0");
    expect(leaf(html, "diagnostics-model-provenance-detail")).toBe("");
  });
});
