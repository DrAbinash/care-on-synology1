/**
 * The learner's client boundary, run through the real hook (#82 round).
 *
 * `useVoiceSession` already knew how to preview a dictation, let the radiologist
 * type in it, and insert what he kept. What it did not keep was the distinction
 * the whole feature depends on: the text the preview OPENED with versus the text
 * that was ACCEPTED. `editableText` moves under his keystrokes, so a learner
 * wired to it alone would compare a sentence against itself and learn nothing
 * forever. That is what `shownText` is for, and these tests are its proof.
 *
 * The four doors are pinned:
 *   - accept after typing   → one report, (what was shown, what was kept)
 *   - accept without typing → equal text, which the reporter drops
 *   - cancel                → nothing
 *   - the re-gate refuses   → nothing (the correction never reached the report,
 *                             so it is not evidence that the engine was wrong)
 * A spoken COMMAND must also not be reported: only dictation prose is a
 * vocabulary signal, and "save draft" is not a spelling.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVoiceSession, type VoiceExecutionResult } from "./useVoiceSession";
import { VOICE_SETTING_DEFAULTS, type VoiceSettings, type TranscribeCapabilities } from "@/lib/voiceTranscription";
import type { VoiceContext } from "@/lib/voiceSafetyPolicy";
import type { ParsedVoiceCommand } from "@/lib/voiceCommandGrammar";

function hostContainer(): HTMLElement {
  const document = Object.assign(new EventTarget(), {
    nodeType: 9, activeElement: null, documentElement: null,
  });
  const window = Object.assign(new EventTarget(), {
    document,
    HTMLIFrameElement: class {},
    setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
    clearInterval: (id: unknown) => clearInterval(id as ReturnType<typeof setInterval>),
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>),
    __voiceInjectedTranscripts: [] as Array<string | { text: string; confidence?: number }>,
  });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
  }) as unknown as HTMLElement;
}

type Session = ReturnType<typeof useVoiceSession>;

let root: Root | null = null;
let result: Session | null = null;
const execute = vi.fn<(parse: ParsedVoiceCommand) => VoiceExecutionResult>(() => ({ ok: true }));
const onDictationKept = vi.fn<(shown: string, kept: string) => void>();

const settings: VoiceSettings = { ...VOICE_SETTING_DEFAULTS, enabled: true };
const capabilities: TranscribeCapabilities = { server: false, local: false };

const CONTEXT: VoiceContext = {
  studyId: 41,
  dirty: false, isLocked: false, lockedByOther: false, lockLost: false, canVerify: false,
  structuredFindings: false, requiresCatalogConfirm: () => false,
  viewerAvailable: true, confirmationPolicy: "standard",
};

function Probe({ context = CONTEXT, studyId = 41 }: { context?: VoiceContext; studyId?: number }) {
  result = useVoiceSession({
    studyId,
    settings,
    capabilities,
    onDictationKept: (shown, kept) => onDictationKept(shown, kept),
    getContext: () => context,
    execute: (parse) => execute(parse),
    onAudit: () => {},
  });
  return null;
}

async function render(context?: VoiceContext, studyId?: number) {
  await act(async () => {
    root!.render(createElement(Probe, {
      ...(context ? { context } : {}),
      ...(studyId ? { studyId } : {}),
    }));
  });
}

async function settle() {
  await act(async () => { await Promise.resolve(); });
}

/** The field microphone's click, then release, then let the accept settle. */
async function dictateInto(target: "findings" | "impression", transcript: string) {
  (window.__voiceInjectedTranscripts as unknown[]).push(transcript);
  await act(async () => {
    result!.setMode("dictation");
    result!.setDictationTarget(target);
    result!.startListening("toggle");
  });
  await act(async () => { result!.stopListening(); });
  await settle();
}

async function accept() {
  await act(async () => { result!.confirmPending("click"); });
  // The report is deliberately made after the insert, on a timer — the accept
  // must settle first, and nothing may wait on it.
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

beforeEach(() => {
  vi.clearAllMocks();
  root = createRoot(hostContainer());
});

afterEach(async () => {
  await act(async () => { root!.unmount(); });
  result = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Spoken so the preview opens as dictation prose (autoPunctuation adds the stop).
 *  The normaliser fixes capitalisation and punctuation but cannot re-join a
 *  garbled word boundary, so the preview really does open carrying "the cal" —
 *  which is what makes the kept text a vocabulary lesson rather than a no-op. */
const SPOKEN = "the the cal sac is patent";
const SHOWN_TEXT = "The the cal sac is patent.";

describe("what the preview remembers", () => {
  it("carries the opened text alongside the editable one", async () => {
    await render();
    await dictateInto("findings", SPOKEN);

    const pending = result!.pending!;
    expect(pending.parse.intent?.type).toBe("dictate");
    expect(pending.editableText).toBe(SHOWN_TEXT);
    expect(pending.shownText, "a preview that forgets its own starting text cannot be compared to it")
      .toBe(SHOWN_TEXT);
  });

  it("moves only editableText as he types, so the difference survives", async () => {
    await render();
    await dictateInto("findings", SPOKEN);
    const typed = "The thecal sac is patent, with no canal stenosis.";
    await act(async () => { result!.updatePendingText(typed); });

    expect(result!.pending?.editableText).toBe(typed);
    expect(result!.pending?.shownText).toBe(SHOWN_TEXT);
  });
});

describe("accepting a dictation", () => {
  it("reports what was shown against what was kept", async () => {
    await render();
    await dictateInto("findings", SPOKEN);
    const typed = "The thecal sac is patent, with no canal stenosis.";
    await act(async () => { result!.updatePendingText(typed); });
    await accept();

    expect(execute).toHaveBeenCalledTimes(1);
    // The inserted text is the typed one…
    expect(execute.mock.calls[0][0].parameters.text).toBe(typed);
    // …and the report names BOTH, in the right order.
    expect(onDictationKept).toHaveBeenCalledTimes(1);
    expect(onDictationKept).toHaveBeenCalledWith(SHOWN_TEXT, typed);
    expect(result!.pending).toBeNull();
  });

  it("reports an untouched preview as shown === kept, which the reporter drops", async () => {
    await render();
    await dictateInto("findings", SPOKEN);
    await accept();

    expect(onDictationKept).toHaveBeenCalledTimes(1);
    const [shown, kept] = onDictationKept.mock.calls[0];
    expect(shown).toBe(kept);
  });

  it("reports nothing when Cancel closed the preview", async () => {
    await render();
    await dictateInto("findings", SPOKEN);
    await act(async () => { result!.updatePendingText("whatever he typed"); });
    await act(async () => { result!.cancel(); });
    await settle();

    expect(onDictationKept).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("reports nothing when the re-gate refused the insert", async () => {
    // The context is consulted AGAIN at execute time, and a study that locked
    // between preview and accept means the text never entered the report.
    // Learning from that would invent a correction the radiologist never made.
    await render();
    await dictateInto("findings", SPOKEN);
    await act(async () => { result!.updatePendingText("The thecal sac is patent and normal."); });
    await render({ ...CONTEXT, isLocked: true });
    await accept();

    expect(execute).not.toHaveBeenCalled();
    expect(onDictationKept).not.toHaveBeenCalled();
  });

  it("reports nothing when the workspace says the insert failed", async () => {
    execute.mockImplementation(() => ({ ok: false, message: "Field is signed" }));
    await render();
    await dictateInto("findings", SPOKEN);
    await act(async () => { result!.updatePendingText("The thecal sac is patent and normal."); });
    await accept();

    expect(onDictationKept, "a correction the report did not take is not evidence").not.toHaveBeenCalled();
  });

  it("does not report a spoken command as a vocabulary lesson", async () => {
    await render();
    (window.__voiceInjectedTranscripts as unknown[]).push("save draft");
    await act(async () => {
      result!.setMode("command");
      result!.startListening("toggle");
    });
    await act(async () => { result!.stopListening(); });
    await settle();
    await accept();

    expect(onDictationKept).not.toHaveBeenCalled();
  });
});

/**
 * A preview can also be opened by the alternative-phrase path, and a study switch
 * must not leak one patient's dictation into another's report. Neither may fire a
 * learning report: the first is the same text the engine already produced, the
 * second never reached any report.
 */
describe("the paths that must stay silent", () => {
  it("says nothing when the study changed under an open preview", async () => {
    await render();
    await dictateInto("findings", SPOKEN);
    await act(async () => { result!.updatePendingText("The thecal sac is patent and normal."); });
    // The switch goes through the hook's own `studyId`, which is what the reset
    // effect is keyed on — a context edit alone is not a study change.
    await render({ ...CONTEXT, studyId: 42 }, 42);
    await settle();

    expect(result!.pending).toBeNull();
    expect(onDictationKept).not.toHaveBeenCalled();
  });

  it("says nothing while the preview is being dismissed", async () => {
    await render();
    await dictateInto("findings", SPOKEN);
    await act(async () => { result!.cancel(); });
    await act(async () => { result!.cancel(); });
    await settle();
    expect(onDictationKept).not.toHaveBeenCalled();
  });
});
