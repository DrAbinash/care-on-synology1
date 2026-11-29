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
