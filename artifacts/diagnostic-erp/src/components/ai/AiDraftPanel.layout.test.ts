import { readFileSync, readdirSync, statSync } from "node:fs";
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

  it("ReportingWorkspace wires AI Draft into Orient and floats no draft panel", () => {
    const src = readWorkspaceSrc();
    expect(src).toContain("aiDraftStudyInstanceUid=");
    expect(src).toContain("onStageAiProposal={stageAiProposal}");
    // Positive control: without it, "nothing in the tree floats a draft panel"
    // would still pass on a tree where the rail mount had been deleted entirely.
    expect(src).toContain("<CopilotRail");
    expect(src).not.toMatch(/<AiDraftPanel[\s\S]*?composerReviewOnly/);
    expect(src).not.toMatch(/<AiDraftPanel/);
    // This used to read `expect(src).not.toContain("fixed bottom-4 right-4")`.
    // The corner is no longer empty: the sticky AI Report Assistant dock mounts
    // there on purpose, so a CSS-string ban would forbid the assistant rather
    // than the AI Draft overlay this guard is about. The invariant is the mount,
    // and the assistant is pinned positively below.
    const overlays = read("components/radiology/workspace/WorkspaceOverlays.tsx");
    expect(overlays).toMatch(/fixed bottom-4 right-4 z-40[\s\S]*?<ReportComposerAssistant/);
    // Comments stripped: this file's own history note quotes the pattern textually.
    // A mount behind `{false && …}` renders nowhere while every string above still
    // matches, so the dead-gate ban is what makes the placement assertion mean
    // "the radiologist sees it" rather than "the source mentions it".
    const overlaysLive = overlays
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^[ \t]*\/\/.*$/gm, "");
    expect(overlaysLive).not.toMatch(/\{\s*false\s*&&/);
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

const PANEL = "components/ai/AiDraftPanel.tsx";

/** Every occurrence of `needle`, not just the first a `toContain` would accept. */
function count(src: string, needle: string): number {
  let n = 0;
  let i = src.indexOf(needle);
  while (i !== -1) {
    n++;
    i = src.indexOf(needle, i + needle.length);
  }
  return n;
}

/**
 * The body of `const NAME = async (…) => { … }`, brace-matched rather than budgeted,
 * so an assertion about `act` cannot be satisfied — or falsified — by code below it.
 * The open brace is taken after the `=>`, because the parameter list can itself carry
 * an inline object type (`act = async (finding: { key: string … })`).
 */
function fnBody(src: string, name: string): string {
  const at = src.indexOf(`const ${name} = async (`);
  expect(at, `${name} is not declared as an async arrow`).toBeGreaterThan(-1);
  const arrow = src.indexOf("=>", at);
  const open = src.indexOf("{", arrow);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(open, i + 1);
    }
  }
  throw new Error(`${name}: unbalanced braces`);
}

/** Every non-test file under src that mentions `needle`, as src-relative paths. */
function filesMentioning(needle: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const abs = join(dir, entry);
      if (statSync(abs).isDirectory()) walk(abs);
      else if (/\.(ts|tsx)$/.test(entry) && !/\.(test|spec)\./.test(entry)) {
        if (readFileSync(abs, "utf8").includes(needle)) {
          out.push(abs.slice(root.length + 1).replace(/\\/g, "/"));
        }
      }
    }
  };
  walk(root);
  return out.sort();
}

describe("a failed AI feedback press is visible and retryable", () => {
  const src = read(PANEL);

  it("no press swallows the POST any more", () => {
    // The defect this lane fixes was literally a comment: `catch { /* feedback is
    // best-effort; never blocks the radiologist */ }`. A 500 and a recorded press were
    // indistinguishable, and the AI feedback dataset silently lost the verdict.
    expect(src).not.toContain("best-effort");
    expect(count(src, "} catch { /*")).toBe(0);
    // Positive control for the two greps above: a file with zero feedback calls would
    // pass them vacuously, which is how a removed call site reads as a fixed bug.
    expect(count(src, "aiClient.feedback(")).toBe(2);
  });

  it("the settling press records the failure against the draft it was pressed on", () => {
    const act = fnBody(src, "act");
    expect(act).toContain("recordFeedbackFailure(");
    expect(act).toContain("clearFeedbackFailure(");
    expect(act).toContain("feedbackKey(draft.draftId, finding.key)");
    // Both halves matter: a ledger that only ever grew would accuse a radiologist of an
    // unsent record after a later press on the same finding succeeded.
    expect(act.indexOf("clearFeedbackFailure(")).toBeLessThan(act.indexOf("recordFeedbackFailure("));
  });

  it("staging the report is never undone or delayed by the telemetry POST", () => {
    const act = fnBody(src, "act");
    expect(act.indexOf("onStageProposal?.({")).toBeLessThan(act.indexOf("aiClient.feedback("));
    // The catch records; it must not roll the stage back or re-throw into the press.
    expect(act).not.toMatch(/catch[\s\S]*?(onStageProposal|onInsertText)\b/);
  });

  it("the retry re-sends the original request, not one rebuilt from the draft on screen", () => {
    const retry = fnBody(src, "retryFeedback");
    // Stated honestly: this is a FORM pin, not a demonstrated behaviour. Because the
    // retry only ever runs over `pendingForDraft(…, draft?.draftId)`, every entry it
    // touches already has `entry.draftId === draft.draftId`, so swapping in
    // `draft.draftId` changes nothing observable — the browser proof confirms it does
    // not (the mutant survives). It is pinned because the day the render scoping moves,
    // the binding is what keeps a press attributed to the draft the radiologist made it
    // on, which is the row the AI feedback dataset is audited against.
    expect(retry).toContain("aiClient.feedback(entry.draftId");
    expect(retry).not.toContain("aiClient.feedback(draft.draftId");
    expect(retry).toContain("findingKey: entry.findingKey");
    expect(retry).toContain("editedText: entry.editedText");
    // Only the current draft's entries are retried, so a stale entry cannot be sent to a
    // draft the radiologist is no longer looking at.
    expect(retry).toContain("pendingForDraft(feedbackPending, draft?.draftId)");
  });

  it("the box counts the draft on screen, so an in-flight failure cannot follow the clinician to the next study", () => {
    // Without the draft filter, a POST that settles after a study switch renders
    // "your action stands, but 1 record did not reach the server" on a patient whose
    // report was never touched.
    expect(count(src, "pendingForDraft(feedbackPending, draft?.draftId)")).toBe(2);
    expect(src).toContain("const unsentFeedback = pendingForDraft(feedbackPending, draft?.draftId);");
    expect(src).toMatch(/\{unsentFeedback\.length > 0 && \(/);
    expect(src).toContain("describeFeedbackFailures(unsentFeedback.length)");
    // The unscoped count must never reach the sentence.
    expect(src).not.toContain("describeFeedbackFailures(Object.keys");
  });

  it("an unsent record is never silently dropped", () => {
    // Clearing the ledger on a study switch would recreate the original loss: the
    // radiologist leaves, comes back, and the failed press is simply gone. Draft
    // scoping at the render boundary is what keeps it off the next patient instead.
    expect(src).not.toContain("setFeedbackPending({})");
  });

  it("offers exactly one retry door, and only this component can open it", () => {
    expect(count(src, 'data-testid="ai-feedback-failure"')).toBe(1);
    expect(count(src, 'data-testid="ai-feedback-retry"')).toBe(1);
    expect(filesMentioning('data-testid="ai-feedback-retry"')).toEqual([PANEL]);
    // The per-finding buttons vanish once a finding reads as handled, so this button is
    // the only way back — a disabled-forever state is the same silence as the old catch.
    expect(src).toMatch(/disabled=\{feedbackRetrying\}/);
    expect(src).toContain('feedbackRetrying ? "Retrying…"');
  });
});
