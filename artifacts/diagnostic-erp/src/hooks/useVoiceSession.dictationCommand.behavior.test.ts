/**
 * A control phrase spoken while the FIELD MICROPHONE is open (dictation mode)
 * must execute, not be typed into the field. The field mic's click sequence is
 * setMode("dictation") + setDictationTarget(...) + startListening(...) in one
 * tick, so the utterance arrives with mode === "dictation" and the old code
 * handed the whole transcript to the dictation preview — "save draft" landed in
 * Findings as prose, and the radiologist had to Cancel, switch modes, and say it
 * again.
 *
 * These tests run the real hook against the deterministic injected provider and
 * assert which of the two doors the utterance went through. The prose-shaped
 * grammar rules must keep going to dictation: losing a dictated finding is worse
 * than a command that has to be repeated.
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
    nodeType: 9,
    activeElement: null,
    documentElement: null,
  });
  const window = Object.assign(new EventTarget(), {
    document,
    HTMLIFrameElement: class {},
    setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
    clearInterval: (id: unknown) => clearInterval(id as ReturnType<typeof setInterval>),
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
const execute = vi.fn<(parse: ParsedVoiceCommand) => VoiceExecutionResult>(() => ({ ok: true, message: "done" }));

const settings: VoiceSettings = { ...VOICE_SETTING_DEFAULTS, enabled: true };
const capabilities: TranscribeCapabilities = { server: false, local: false };

function Probe() {
  const session = useVoiceSession({
    studyId: 41,
    settings,
    capabilities,
    getContext: (): VoiceContext => ({
      studyId: 41,
      dirty: false,
      isLocked: false,
      lockedByOther: false,
      lockLost: false,
      canVerify: false,
      structuredFindings: false,
      requiresCatalogConfirm: () => false,
      viewerAvailable: true,
      confirmationPolicy: "standard",
    }),
    execute: (parse) => execute(parse),
    onAudit: () => {},
  });
  result = session;
  return null;
}

async function render() {
  await act(async () => {
    root!.render(createElement(Probe));
  });
}

async function settle() {
  await act(async () => { await Promise.resolve(); });
}

/** The field microphone's exact click, then the utterance, then release. */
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

describe("a command spoken while the field mic is open (#45)", () => {
  it("“save draft” executes the workflow instead of typing it into Findings", async () => {
    await render();
    await dictateInto("findings", "save draft");

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0].intent).toEqual({ type: "workflow", command: "save" });
    // It must NOT have opened a dictation preview carrying the words.
    const pending = result!.pending;
    expect(pending?.parse.intent?.type === "dictate").toBe(false);
    expect((pending?.editableText ?? "").toLowerCase()).not.toContain("save draft");
  });

  it("“next image” navigates, and the field never sees the words", async () => {
    await render();
    await dictateInto("impression", "next image");
    expect(execute.mock.calls[0][0].intent).toEqual({ type: "viewer", op: "next-image" });
  });

  it("clinical prose still previews as dictation into the chosen field", async () => {
    await render();
    const prose = "There is a subtle abnormality within the mid portion of the Achilles tendon";
    await dictateInto("impression", prose);

    expect(execute).not.toHaveBeenCalled();
    // autoPunctuation is on in the defaults, so the preview carries the full stop.
    expect(result!.pending?.parse.intent).toEqual({
      type: "dictate",
      target: "impression",
      mode: "append",
      text: `${prose}.`,
    });
    expect(result!.pending?.editableText).toContain("Achilles");
  });

  it("the prose-shaped rules stay dictation: “measure …”, “severity …”, “add findings …”", async () => {
    await render();
    for (const [utterance, needle] of [
      ["measure the lesion at six millimeters", "6 mm"],
      ["severity mild", "Severity mild"],
      ["add findings a 3 mm lesion", "3 mm lesion"],
    ] as const) {
      execute.mockClear();
      await dictateInto("findings", utterance);
      expect(execute, utterance).not.toHaveBeenCalled();
      const pending = result!.pending;
      expect(pending?.parse.intent?.type, utterance).toBe("dictate");
      expect(pending?.editableText, utterance).toContain(needle);
      await act(async () => { result!.cancel(); });
      await settle();
    }
  });
});

/**
 * The continuous stream takes a different door (handleUtterance), and it had the
 * same defect: wake/sleep/cancel/confirm were honored, but any other command
 * spoken while the mode was dictation fell through to the field as prose.
 */
describe("hands-free dictation with a command spoken into the stream (#45)", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  async function handsFreeDictation() {
    await render();
    await act(async () => {
      result!.setMode("dictation");
      result!.setDictationTarget("findings");
    });
    await act(async () => { result!.startHandsFree(); });
    expect(result!.handsFree).toBe(true);
  }

  async function speak(transcript: string) {
    (window.__voiceInjectedTranscripts as unknown[]).push(transcript);
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    await settle();
  }

  it("“save draft” spoken between sentences executes", async () => {
    await handsFreeDictation();
    await speak("save draft");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0].intent).toEqual({ type: "workflow", command: "save" });
    await act(async () => { result!.stopHandsFree(); });
  });

  it("a spoken sentence still dictates into the field, unpunctuated prose and all", async () => {
    await handsFreeDictation();
    await speak("there is a small focal lesion in the right lobe of the liver");
    expect(execute).not.toHaveBeenCalled();
    expect(result!.pending?.parse.intent?.type).toBe("dictate");
    expect(result!.pending?.editableText).toContain("focal lesion");
    await act(async () => { result!.stopHandsFree(); });
  });
});
