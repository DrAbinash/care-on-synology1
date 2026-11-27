/**
 * The optional AI dictation cleanup, run through the real hook (#46).
 *
 * The endpoint already existed and the hook already accepted a `cleanupDictation`
 * option — nothing ever passed it, so the feature was inert. Wiring it up raises
 * two questions a unit test on the endpoint cannot answer:
 *
 *   1. Whose text wins? Only a REAL polish may replace the deterministic CARE
 *      normalisation; a refusal must not hand back the endpoint's own generic
 *      normalizer, which knows nothing of house spellings or the unit table.
 *   2. Does it apply to both dictation doors? A cleanup that ran on the field
 *      microphone but not on hands-free would be worse than none: the same words,
 *      spelled two ways, in one report.
 *
 * A slow model also must not be able to drop its answer into a preview the
 * operator has moved on from, so the supersede and cancel cases are pinned too.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVoiceSession, type VoiceExecutionResult } from "./useVoiceSession";
import type { VoicePolishOutcome } from "@/lib/voiceDictationPolish";
import { VOICE_SETTING_DEFAULTS, type VoiceSettings, type TranscribeCapabilities } from "@/lib/voiceTranscription";
import type { VoiceContext } from "@/lib/voiceSafetyPolicy";
import type { ParsedVoiceCommand } from "@/lib/voiceCommandGrammar";

type Deferred = { promise: Promise<VoicePolishOutcome>; resolve: (o: VoicePolishOutcome) => void; reject: (e: Error) => void };

function deferred(): Deferred {
  let resolve!: (o: VoicePolishOutcome) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<VoicePolishOutcome>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function hostContainer(): HTMLElement {
  const document = Object.assign(new EventTarget(), {
    nodeType: 9, activeElement: null, documentElement: null,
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
const execute = vi.fn<(parse: ParsedVoiceCommand) => VoiceExecutionResult>(() => ({ ok: true }));
const cleanupDictation = vi.fn<(raw: string) => Promise<VoicePolishOutcome>>(async (raw) => ({
  text: raw, polished: false, engine: null, reason: "disabled",
}));

const settings: VoiceSettings = { ...VOICE_SETTING_DEFAULTS, enabled: true };
const capabilities: TranscribeCapabilities = { server: false, local: false };

function Probe() {
  result = useVoiceSession({
    studyId: 41,
    settings,
    capabilities,
    cleanupDictation: (raw) => cleanupDictation(raw),
    getContext: (): VoiceContext => ({
      studyId: 41,
      dirty: false, isLocked: false, lockedByOther: false, lockLost: false, canVerify: false,
      structuredFindings: false, requiresCatalogConfirm: () => false,
      viewerAvailable: true, confirmationPolicy: "standard",
    }),
    execute: (parse) => execute(parse),
    onAudit: () => {},
  });
  return null;
}

async function render() {
  await act(async () => { root!.render(createElement(Probe)); });
}

async function settle() {
  await act(async () => { await Promise.resolve(); });
}

/** The field microphone's click, then release. */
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
  cleanupDictation.mockImplementation(async (raw) => ({
    text: raw, polished: false, engine: null, reason: "disabled",
  }));
  root = createRoot(hostContainer());
});

afterEach(async () => {
  await act(async () => { root!.unmount(); });
  result = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const PROSE = "There is cerebral edema around the tumor with a 6 point 6 millimeters focus.";

describe("a dictated utterance with the cleanup switched on", () => {
  it("asks the endpoint about the DETERMINISTIC text, not the raw transcript", async () => {
    await render();
    await dictateInto("findings", PROSE);

    expect(cleanupDictation).toHaveBeenCalledTimes(1);
    const asked = cleanupDictation.mock.calls[0][0];
    // House spelling + unit table already applied before the model is consulted,
    // so the AI sees CARE's text and cannot be blamed for what normalize did.
    expect(asked).toContain("tumour");
    expect(asked).toContain("6.6 mm");
    expect(asked).not.toContain("6 point 6 millimeters");
  });

  it("offers the polished text and carries the engine to the preview", async () => {
    cleanupDictation.mockImplementation(async () => ({
      text: "There is cerebral oedema around the tumour with a 6.6 mm focus.",
      polished: true,
      engine: { provider: "ollama", model: "qwen2.5:7b", locality: "local" },
      reason: "polished",
    }));
    await render();
    await dictateInto("findings", PROSE);

    const pending = result!.pending!;
    expect(pending.editableText).toBe("There is cerebral oedema around the tumour with a 6.6 mm focus.");
    expect(pending.parse.intent?.type).toBe("dictate");
    expect(pending.polish?.reason).toBe("polished");
    expect(pending.polish?.engine?.locality).toBe("local");
    // The un-cleaned transcript stays visible so the operator can diff what changed.
    expect(pending.rawTranscript).toContain("tumor");
  });

  it("keeps CARE's normalisation when the safety gate refuses the rewrite", async () => {
    // The refusal body carries the ENDPOINT's normalizer output, which knows
    // nothing of house spellings. Taking it would silently undo #45.
    cleanupDictation.mockImplementation(async () => ({
      text: "There is cerebral edema around the tumor with a 6.6 millimeters focus.",
      polished: false,
      engine: { provider: "ollama", model: "qwen2.5:7b", locality: "local" },
      reason: "safety_gate",
    }));
    await render();
    await dictateInto("findings", PROSE);

    const pending = result!.pending!;
    expect(pending.editableText).toContain("tumour");
    expect(pending.editableText).not.toContain("6.6 millimeters");
    expect(pending.polish?.reason).toBe("safety_gate");
    expect(pending.polish?.polished).toBe(false);
  });

  it("still opens the preview when the request throws", async () => {
    cleanupDictation.mockImplementation(() => { throw new Error("offline"); });
    await render();
    await dictateInto("findings", PROSE);

    expect(result!.pending?.editableText).toContain("tumour");
    expect(result!.pending?.polish ?? null).toBeNull();
  });

  it("clears the waiting message once the text is there", async () => {
    const d = deferred();
    cleanupDictation.mockImplementation(() => d.promise);
    await render();
    (window.__voiceInjectedTranscripts as unknown[]).push(PROSE);
    await act(async () => {
      result!.setMode("dictation");
      result!.setDictationTarget("findings");
      result!.startListening("toggle");
    });
    await act(async () => { result!.stopListening(); });
    await settle();

    expect(result!.feedback).toMatch(/Cleaning dictation/);
    expect(result!.pending).toBeNull();
    expect(result!.phase).toBe("processing");

    d.resolve({ text: "Cleaned.", polished: true, engine: null, reason: "polished" });
    await settle();
    expect(result!.pending?.editableText).toBe("Cleaned.");
    expect(result!.feedback).toBeNull();
    expect(result!.phase).toBe("idle");
  });
});

describe("an answer that arrives late", () => {
  it("is dropped when a newer utterance superseded it", async () => {
    const first = deferred();
    const second = deferred();
    cleanupDictation
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    await render();
    await dictateInto("findings", "there is a small lesion in the right lobe");
    expect(result!.pending).toBeNull();

    await dictateInto("findings", "the left lobe is normal");
    first.resolve({ text: "FIRST ANSWER", polished: true, engine: null, reason: "polished" });
    await settle();
    expect(result!.pending?.editableText, "the discarded sentence must not reappear").not.toBe("FIRST ANSWER");

    second.resolve({ text: "SECOND ANSWER", polished: true, engine: null, reason: "polished" });
    await settle();
    expect(result!.pending?.editableText).toBe("SECOND ANSWER");
  });

  it("is dropped when Cancel closed the preview", async () => {
    const d = deferred();
    cleanupDictation.mockImplementation(() => d.promise);
    await render();
    await dictateInto("findings", PROSE);
    await act(async () => { result!.cancel(); });
    await settle();
    expect(result!.pending).toBeNull();

    d.resolve({ text: "LATE ANSWER", polished: true, engine: null, reason: "polished" });
    await settle();
    expect(result!.pending, "Cancel is final — a slow model cannot resurrect a preview").toBeNull();
  });
});

/**
 * The parity case. Both doors share previewDictation, so a clinic that turns the
 * cleanup on cannot get polished prose from the field microphone and raw prose
 * from hands-free in the same report.
 */
describe("hands-free dictation gets the same cleanup", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  async function speak(transcript: string) {
    (window.__voiceInjectedTranscripts as unknown[]).push(transcript);
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    await settle();
  }

  it("consults the endpoint and applies a real polish", async () => {
    cleanupDictation.mockImplementation(async (raw) => ({
      text: `${raw} [cleaned]`, polished: true,
      engine: { provider: "gemini", model: "gemini-2.5-flash", locality: "cloud" },
      reason: "polished",
    }));
    await render();
    await act(async () => {
      result!.setMode("dictation");
      result!.setDictationTarget("findings");
      result!.startHandsFree();
    });
    await speak("there is cerebral edema around the tumor");

    expect(cleanupDictation).toHaveBeenCalledTimes(1);
    expect(cleanupDictation.mock.calls[0][0]).toContain("tumour");
    await settle();
    expect(result!.pending?.editableText).toContain("[cleaned]");
    // The warning that matters most: cloud, said on the hands-free door too.
    expect(result!.pending?.polish?.engine?.locality).toBe("cloud");
    await act(async () => { result!.stopHandsFree(); });
  });

  it("keeps listening while the cleanup runs", async () => {
    const d = deferred();
    cleanupDictation.mockImplementation(() => d.promise);
    await render();
    await act(async () => {
      result!.setMode("dictation");
      result!.setDictationTarget("findings");
      result!.startHandsFree();
    });
    await speak("there is cerebral edema around the tumor");

    // Hands-free must not be knocked to "processing"/"idle" by the cleanup: the
    // microphone is still open and the meter has to say so.
    expect(result!.phase).toBe("listening");
    expect(result!.handsFree).toBe(true);

    d.resolve({ text: "Cleaned.", polished: true, engine: null, reason: "polished" });
    await settle();
    expect(result!.pending?.editableText).toBe("Cleaned.");
    expect(result!.phase).toBe("listening");
    await act(async () => { result!.stopHandsFree(); });
  });

  it("stops a landing answer when hands-free is turned off", async () => {
    const d = deferred();
    cleanupDictation.mockImplementation(() => d.promise);
    await render();
    await act(async () => {
      result!.setMode("dictation");
      result!.setDictationTarget("findings");
      result!.startHandsFree();
    });
    await speak("there is cerebral edema around the tumor");
    await act(async () => { result!.stopHandsFree(); });
    await settle();

    d.resolve({ text: "LATE ANSWER", polished: true, engine: null, reason: "polished" });
    await settle();
    expect(result!.pending).toBeNull();
  });
});

describe("with no cleanup wired (the clinic has it off)", () => {
  it("opens the preview synchronously and reports no polish", async () => {
    result = null;
    function Bare() {
      result = useVoiceSession({
        studyId: 41, settings, capabilities,
        getContext: (): VoiceContext => ({
          studyId: 41, dirty: false, isLocked: false, lockedByOther: false, lockLost: false,
          canVerify: false, structuredFindings: false, requiresCatalogConfirm: () => false,
          viewerAvailable: true, confirmationPolicy: "standard",
        }),
        execute: (parse) => execute(parse),
        onAudit: () => {},
      });
      return null;
    }
    await act(async () => { root!.render(createElement(Bare)); });
    await dictateInto("findings", PROSE);

    expect(cleanupDictation).not.toHaveBeenCalled();
    expect(result!.pending?.editableText).toContain("tumour");
    expect(result!.pending?.polish ?? null).toBeNull();
    expect(result!.phase).toBe("idle");
  });
});
