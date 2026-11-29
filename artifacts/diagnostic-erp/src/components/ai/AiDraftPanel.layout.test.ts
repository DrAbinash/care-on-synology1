import { readFileSync, readdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");

function read(rel: string) {
  return readFileSync(resolve(root, rel), "utf8");
}

/** Phase 4: AI Draft wiring lives in shell components, not the composition root. */
function readWorkspaceSrc(): string {
  const chunks = [read("pages/RadiologyReportingWorkspace.tsx")];
  for (const dir of ["hooks/radiology-workspace", "components/radiology/workspace"]) {
    for (const name of readdirSync(join(root, dir))) {
      if (name.endsWith(".ts") || name.endsWith(".tsx")) {
        chunks.push(readFileSync(join(root, dir, name), "utf8"));
      }
    }
  }
  return chunks.join("\n");
}

describe("AI Draft placement in reporting workspace", () => {
  it("AiDraftPanel supports an in-flow rail variant (not only floating)", () => {
    const src = read("components/ai/AiDraftPanel.tsx");
    expect(src).toContain('variant?: "floating" | "rail"');
    expect(src).toContain('variant === "rail"');
    expect(src).toContain('data-testid="ai-draft-panel"');
    expect(src).toContain("data-variant={variant}");
  });

  it("Orient CopilotRail embeds AiDraftPanel as rail variant", () => {
    const src = read("components/radiology/zai-workspace/copilot-rail.tsx");
    expect(src).toContain('from "@/components/ai/AiDraftPanel"');
    expect(src).toContain('variant="rail"');
    expect(src).toContain("onStageAiProposal");
    expect(src).toMatch(/stage === "orient" && <>[\s\S]*?<AiDraftPanel variant="rail"/);
  });

  it("ReportingWorkspace wires AI Draft into Orient and does not float it bottom-right", () => {
    const src = readWorkspaceSrc();
    expect(src).toContain("aiDraftStudyInstanceUid=");
    expect(src).toContain("onStageAiProposal={stageAiProposal}");
    expect(src).not.toMatch(/<AiDraftPanel[\s\S]*?composerReviewOnly/);
    expect(src).not.toContain("fixed bottom-4 right-4");
  });

  it("Reporting Tools AI pane is isolated so a draft crash cannot blank the workspace", () => {
    const src = readWorkspaceSrc();
    expect(src).toMatch(/ai:\s*\(\s*<ModuleErrorBoundary[\s\S]*?<CopilotRail/);
  });

  it("an empty draft names its cause instead of bare 'No grounded findings.'", () => {
    const src = read("components/ai/AiDraftPanel.tsx");
    expect(src).toContain('data-testid="ai-draft-empty-reason"');
    // The sentence comes from the API, not composed in the component: one vocabulary
    // shared with the worklist card (`/api/ai/draft` composes it server-side).
    expect(src).toContain("draft.emptyReasonLabel");
    // A draft that carries an impression is usable; a stale pointer label for it
    // must not render, or the panel would contradict its own impression list.
    expect(src).toMatch(/impression\.length === 0 && draft\.emptyReasonLabel/);
  });
});

describe("a queued AI draft is followed through by the panel that queued it", () => {
  const src = read("components/ai/AiDraftPanel.tsx").replace(/\r\n/g, "\n");

  /** The brace-matched block that opens after `marker`, so a pin can name one arm. */
  function blockAfter(marker: string): string {
    const at = src.indexOf(marker);
    expect(at, `anchor missing: ${marker}`).toBeGreaterThanOrEqual(0);
    const open = src.indexOf("{", at);
    let depth = 0;
    for (let j = open; j < src.length; j += 1) {
      if (src[j] === "{") depth += 1;
      else if (src[j] === "}") {
        depth -= 1;
        if (depth === 0) return src.slice(open, j + 1);
      }
    }
    throw new Error(`unbalanced block for: ${marker}`);
  }

  it("the watch is started only by an accepted press", () => {
    // `enqueued: false` is a refusal — "master flag off", a duplicate notice, a deferral.
    // Polling after one would end in "still no AI draft" printed over the real answer.
    expect(src).toMatch(/if \(outcome\?\.enqueued && arrivalToken\.current === tokenAtPress\) \{\n\s*watchForDraft\(/);
    expect(src.split("watchForDraft(").length - 1).toBe(1);
  });

  it("both draft reads survive: the open and the follow-up", () => {
    // One call site would mean the watch replaced the mount load (so a fresh study shows a
    // stale blank) or the mount load was left alone (so nothing ever refetched).
    expect(src.split(".getDraft(").length - 1).toBe(2);
    expect(src).toContain("const verdict = judgeArrival({");
  });

  it("every write from a poll is guarded by the watch that owns the panel", () => {
    const tick = blockAfter("const tick = async () => {");
    expect(tick).toMatch(/catch \{\n(?:.*\n)*?\s*\}\n\s*if \(!mine\(\)\) return;/);
    expect(tick).toContain("if (!mine()) return;");
  });

  it("a study switch, a modality switch and an unmount all stop it", () => {
    expect(src).toMatch(/return stopArrivalWatch;\n\s*\}, \[studyInstanceUid, modality, stopArrivalWatch\]\);/);
    // Stopping means invalidating, not only clearing the timer: a GET already in flight has
    // to be unable to write, or the answer for the last film lands on this one.
    expect(blockAfter("const stopArrivalWatch = useCallback(() => {")).toMatch(/arrivalToken\.current \+= 1;\s*if \(arrivalTimer\.current != null\)/);
  });

  it("a newer draft is offered, never swapped in under the radiologist", () => {
    const arm = blockAfter('if (verdict.kind === "newer_version" && fetched) {');
    expect(arm).toContain("setNewerDraft(fetched);");
    expect(arm).not.toContain("setDraft(");
    expect(src).toContain('data-testid="ai-draft-show-newer"');
    expect(src).toMatch(/onClick=\{showNewerDraft\}/);
    // The first draft for an empty panel IS safe to place directly.
    expect(blockAfter('if (verdict.kind === "arrived" && fetched) {')).toContain("setDraft(fetched);");
  });

  it("the arrival line is not cleared by the arrival it reports", () => {
    // The P5 reset effect fires on `draft?.draftId` — exactly when an arrival writes. If it
    // also reset `arrival`, the "has arrived" sentence would delete itself on every success.
    const reset = blockAfter("useEffect(() => {\n    setHandled({});");
    expect(reset).toContain("setGenerateNote(null);");
    expect(reset).not.toContain("setArrival(");
    expect(src).toMatch(/setArrival\(null\);\n\s*setNewerDraft\(null\);\n\s*return stopArrivalWatch;/);
  });

  it("the watch terminates instead of polling for the life of the tab", () => {
    const tick = blockAfter("const tick = async () => {");
    const stop = tick.indexOf('if (verdict.kind === "expired") return;');
    const rearm = tick.indexOf("arrivalTimer.current = setTimeout(");
    expect(stop).toBeGreaterThanOrEqual(0);
    expect(rearm).toBeGreaterThan(stop);
    expect(src).toContain("ARRIVAL_POLL_MS");
  });

  it("the follow-up is tied to the job the server named", () => {
    expect(src).toMatch(/watchForDraft\(shownAtPress, outcome\.jobId \?\? null, uid\)/);
    const client = read("lib/aiClient.ts").replace(/\r\n/g, "\n");
    expect(client).toMatch(/api\.post<\{ enqueued: boolean; reason: string; jobId\?: number \| null \}>\(`\/api\/ai\/generate`/);
  });

  it("the line knows whether a draft was already open when the button was pressed", () => {
    expect(src).toContain("const hasDraft = shownDraftId != null;");
    expect(src).toMatch(/pollErrors, hasDraft \}\)/);
    expect(src).toMatch(/describeArrival\(\{ kind: "waiting" \}, \{ jobId, hasDraft \}\)/);
  });

  it("there is exactly one arrival surface, in this panel", () => {
    const files: string[] = [];
    for (const dir of readdirSync(join(root, "components"))) {
      const p = join(root, "components", dir);
      try {
        for (const name of readdirSync(p)) {
          if (!/\.(ts|tsx)$/.test(name) || name.includes(".test.")) continue;
          const text = readFileSync(join(p, name), "utf8");
          if (text.includes('data-testid="ai-draft-arrival"')) files.push(`components/${dir}/${name}`);
        }
      } catch {
        /* not a directory */
      }
    }
    expect(files).toEqual(["components/ai/AiDraftPanel.tsx"]);
  });
});
