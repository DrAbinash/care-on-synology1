/**
 * @vitest-environment node
 */
import { describe, expect, it, beforeAll } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import OvernightAiSettings, { NightVisionModelSelect } from "./OvernightAiSettings";

/**
 * The night lane can now name WHICH cloud model its frames are sent to. The choice
 * and its four helper sentences are state, hydrated from the wire by an effect —
 * and `renderToStaticMarkup` never runs effects, so the panel itself can only be
 * proven for its un-hydrated states. That is why the choosing control is
 * presentational and mounted directly here: every branch of the sentence renders
 * from real markup, not from a source grep.
 *
 * What each proof buys the clinic:
 *  - the Default option must NAME the model the vendor picks, because that default
 *    is a row-order accident (`qwen3.7-plus`, the composer TEXT model) and an
 *    operator who reads only "Default" cannot know a text model is what an image
 *    trial would get;
 *  - a stored name the capability table no longer lists must be visible as
 *    off-list, with the refusal sentence — silence there would read as "it will
 *    still send";
 *  - on a LOCAL ONLY night the control must not appear at all: a cloud-model
 *    chooser beside "LOCAL ONLY (default)" invites a setting that does nothing.
 */

const QWEN_OPTIONS = [
  { model: "qwen3.7-plus", displayName: "Qwen3.7-Plus (Model Studio)", isDefault: true },
  { model: "qwen3-vl-plus", displayName: "Qwen3-VL-Plus (Alibaba Cloud Vision)", isDefault: false },
];

function renderSelect(stored: string, options = QWEN_OPTIONS) {
  return renderToStaticMarkup(
    createElement(NightVisionModelSelect, {
      options,
      stored,
      onChange: () => undefined,
    }),
  );
}

beforeAll(() => {
  globalThis.fetch = (() => Promise.reject(new Error("the panel must render from cache"))) as typeof fetch;
});

describe("the night arm's cloud vision model control", () => {
  it("on Default, names the model the vendor would pick — never a bare 'Default'", () => {
    const html = renderSelect("");
    expect(html).toContain("Cloud vision model");
    expect(html).toContain("Default (qwen3.7-plus)");
    expect(html).not.toContain("(not vision-listed)");
    expect(html).toContain("for Qwen that is its text model, not the vision one");
    // Every listed model is reachable, by its display name.
    for (const o of QWEN_OPTIONS) {
      expect(html).toContain(o.displayName);
    }
  });

  it("on a listed choice, says where the images go and drops the default warning", () => {
    const html = renderSelect("qwen3-vl-plus");
    expect(html).toContain("Patient images go to qwen3-vl-plus");
    expect(html).toContain("A model listed here is the only way this send is allowed");
    expect(html).not.toContain("for Qwen that is its text model");
    expect(html).not.toContain("(not vision-listed)");
  });

  it("on an unlisted choice, shows it and says the lane refuses rather than sends", () => {
    const html = renderSelect("qwen-max-latest");
    expect(html).toContain("qwen-max-latest (not vision-listed)");
    expect(html).toContain("The night lane will refuse to send to it");
    expect(html).toContain("no patient image leaves until a listed model is chosen");
    expect(html).not.toContain("Patient images go to qwen-max-latest");
  });

  it("pads and case never create a false off-list", () => {
    const html = renderSelect("  QWEN3-VL-Plus ");
    expect(html).not.toContain("(not vision-listed)");
    expect(html).toContain("Patient images go to qwen3-vl-plus");
  });
});

describe("the panel around the control", () => {
  function renderPanel(opsPayload: Record<string, unknown> | undefined) {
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
      modelProvenance: null,
    });
    qc.setQueryData(["ai-overnight-ops"], opsPayload);
    return renderToStaticMarkup(
      createElement(QueryClientProvider, { client: qc }, createElement(OvernightAiSettings)),
    );
  }

  it("still renders the provider box when the wire carries no model options", () => {
    const html = renderPanel({
      ops: { paused: false, imageCap: "auto", visionCtx: "current", safeMode: false },
      effectivePolicy: { model: "gemma3:12b" },
    });
    expect(html).toContain("Night Vision Provider (experimental)");
    // An old server that predates this field must not be rendered as a promise.
    expect(html).not.toContain("Cloud vision model");
  });

  it("offers no cloud-model chooser for a LOCAL ONLY night", () => {
    const html = renderPanel({
      ops: { paused: false, safeMode: false },
      nightVisionModelOptions: { local: [], deepseek: QWEN_OPTIONS, qwen: QWEN_OPTIONS },
      effectivePolicy: { model: "gemma3:12b" },
    });
    expect(html).toContain("LOCAL ONLY (default)");
    expect(html).not.toContain("Cloud vision model");
    // The lists ARE on the wire — only the mode selects them — so the absence is the
    // gate's work, not the payload's.
    expect(html).not.toContain("Qwen3-VL-Plus (Alibaba Cloud Vision)");
  });
});
