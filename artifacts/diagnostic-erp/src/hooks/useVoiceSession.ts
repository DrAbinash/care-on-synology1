/**
 * useVoiceSession — Ticket M1.6B2 Phase 2/8.
 *
 * The ONE voice pipeline for the canonical Reporting Workspace:
 *   capture → transcription → normalization → parse → safety → preview →
 *   EXECUTE VIA THE WORKSPACE ADAPTER (which routes workflow intents through
 *   the M1.5 command dispatcher) → feedback.
 *
 * The hook owns NO workflow logic: parsing lives in lib/voiceCommandGrammar,
 * classification/gating in lib/voiceSafetyPolicy, staleness/keys in
 * lib/voiceSessionState, providers in lib/voiceTranscription. Every
 * transcription result is bound to {studyId, nonce} at capture start; results
 * arriving after a study switch are DISCARDED, never executed (Phase 5).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  parseVoiceTranscript, normalizeDictationText, describeIntent, describeVoiceGrammar,
  isVoiceControlCommand,
  type ParsedVoiceCommand, type DictationTarget,
} from "@/lib/voiceCommandGrammar";
import {
  evaluateVoiceCommand, shouldAuditVoiceCommand,
  type VoiceContext, type VoiceSafetyVerdict,
} from "@/lib/voiceSafetyPolicy";
import { isStaleVoiceResult, deriveVoiceUiState, voiceUiStatusLabel, type VoiceCaptureBinding } from "@/lib/voiceSessionState";
import {
  createVoiceProvider, resolveProviderChoice, isWebSpeechSupported, isInjectedProviderPresent,
  providerUnavailableHint,
  type TranscriptionSession, type VoiceProviderKind, type VoiceSettings, type TranscribeCapabilities,
} from "@/lib/voiceTranscription";
import { normalizeRadiologyDictation } from "@/lib/voiceDictationNormalize";
import type { VoicePolishOutcome } from "@/lib/voiceDictationPolish";

export type VoiceAuditOutcome = "executed" | "cancelled" | "rejected";

export interface VoiceExecutionResult {
  ok: boolean;
  message?: string;
  /** Inverse of a voice-made edit (single level) — Phase 6 undo. */
  undo?: (() => void) | null;
  undoLabel?: string;
}

export interface VoicePending {
  parse: ParsedVoiceCommand;
  verdict: VoiceSafetyVerdict;
  /** Editable text for dictation intents (Phase 9: transcript stays editable
   *  before insertion). Normalized for display; raw is on parse.rawTranscript. */
  editableText: string | null;
  /** The text this preview OPENED with, before any typing. `editableText` moves
   *  as he edits, so without this the difference the learner needs — what the
   *  engine produced versus what the radiologist kept — is lost the moment he
   *  touches the box. */
  shownText: string | null;
  /** Un-normalized engine transcript for the active dictation session. */
  rawTranscript?: string | null;
  /** Set when the dictated text went through the optional AI cleanup pass, so
   *  the preview can say which engine touched it and whether it left the clinic. */
  polish?: VoicePolishOutcome | null;
}

export interface UseVoiceSessionOptions {
  studyId: number | undefined;
  settings: VoiceSettings;
  capabilities: TranscribeCapabilities;
  /** Fresh workspace context — consulted at parse time AND again at execute
   *  time (context can change while a preview is open). */
  getContext: () => VoiceContext;
  /** The workspace adapter: workflow intents MUST dispatch through the M1.5
   *  command dispatcher; edits go through the same setters buttons use. */
  execute: (parse: ParsedVoiceCommand) => VoiceExecutionResult;
  onAudit: (commandType: "finalize" | "verify", outcome: VoiceAuditOutcome) => void;
  /**
   * Optional polish for dictation text. Prefer deterministic normalization
   * only — do NOT wire an autonomous rewriting model here for clinical safety.
   * The caller owns the guard rails this implies: a conservative endpoint-side
   * safety gate, and a deadline short enough that a slow local model degrades
   * to the deterministic text instead of stalling the preview.
   */
  cleanupDictation?: (raw: string) => Promise<VoicePolishOutcome>;
  /**
   * Called after a dictation preview is ACCEPTED, with the text the preview
   * opened with and the text that was kept — the one signal that says "the
   * engine mis-heard this and here is the right word". Reporting is the caller's
   * job (it owns the API client) and must be fire-and-forget: the dictation is
   * already inserted by the time this runs, and a learning report that throws
   * would look like a failed save.
   */
  onDictationKept?: (shownText: string, keptText: string) => void;
}

export type VoicePhase = "idle" | "requesting-permission" | "listening" | "processing";
export type VoiceTrouble = { kind: "permission" | "offline" | "error"; message: string } | null;

export function useVoiceSession(options: UseVoiceSessionOptions) {
  // Options in a ref: callbacks always see the CURRENT render's state without
  // re-arming capture effects (the adapter closes over live workspace state).
  const optsRef = useRef(options);
  optsRef.current = options;

  const { settings, capabilities, studyId } = options;

  const providerKind: VoiceProviderKind | null = useMemo(
    () => resolveProviderChoice(settings.provider, {
      localAvailable: capabilities.local,
      serverAvailable: capabilities.server,
      webSpeechSupported: isWebSpeechSupported(),
      injectedPresent: isInjectedProviderPresent(),
    }),
    [settings.provider, capabilities.local, capabilities.server],
  );
  const enabled = settings.enabled && providerKind != null;
  /** Hands-free needs a provider that can stream utterances (webspeech and
   *  injected always can; recorder providers only with live segments on). */
  const handsFreeCapable = enabled && providerKind != null &&
    createVoiceProvider(providerKind).supportsContinuous(settings);

  const [phase, setPhase] = useState<VoicePhase>("idle");
  const [trouble, setTrouble] = useState<VoiceTrouble>(null);
  const [interim, setInterim] = useState("");
  const [lastTranscript, setLastTranscript] = useState("");
  const [pending, setPending] = useState<VoicePending | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [mode, setMode] = useState<"command" | "dictation">(settings.defaultMode);
  const [dictationTarget, setDictationTarget] = useState<DictationTarget>("findings");
  const [captureTrigger, setCaptureTrigger] = useState<"ptt" | "toggle" | null>(null);
  const [lastUndo, setLastUndo] = useState<{ label: string; run: () => void } | null>(null);
  // M1.6B3 — hands-free continuous session: utterances stream through the
  // same parse→safety→preview pipeline; "go to sleep"/"wake up" pause and
  // resume, "cancel" exits, spoken "confirm" applies NON-high-risk previews.
  const [handsFree, setHandsFree] = useState(false);
  const [asleep, setAsleep] = useState(false);
  const asleepRef = useRef(false);
  const pendingRef = useRef<VoicePending | null>(null);
  pendingRef.current = pending;
  // PR #1174 — mode and target as refs: the provider session binds its
  // onResult to the handleFinalTranscript closure that existed at start
  // time, so a mode/target selected in the SAME TICK as startListening
  // (FieldCareMic's click does exactly that: setMode + setDictationTarget +
  // startListening) used to route the utterance with the PREVIOUS values —
  // dictation prose parsed as a command, or the wrong field's dictation. The
  // refs are read at RESULT time, which is always after the re-render the
  // setters scheduled, so the mode the radiologist selected is the one that
  // routes. Mid-capture switches in the command bar therefore also route per
  // the current selection rather than a start-time freeze.
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const dictationTargetRef = useRef(dictationTarget);
  dictationTargetRef.current = dictationTarget;

  const sessionRef = useRef<TranscriptionSession | null>(null);
  const nonceRef = useRef(0);
  const bindingRef = useRef<VoiceCaptureBinding>({ studyId: null, nonce: 0 });
  /** Supersedes an in-flight AI cleanup the way nonceRef supersedes a capture:
   *  bumped by every new dictation, by Cancel and by a fresh recording, so a slow
   *  model can never drop its answer into a preview the operator has moved on from. */
  const dictationSeqRef = useRef(0);

  const auditIfNeeded = useCallback((parse: ParsedVoiceCommand, outcome: VoiceAuditOutcome) => {
    if (!shouldAuditVoiceCommand(parse.intent)) return;
    const intent = parse.intent;
    if (intent?.type === "workflow" && (intent.command === "finalize" || intent.command === "verify")) {
      optsRef.current.onAudit(intent.command, outcome);
    }
  }, []);

  /** Execute NOW — re-gates against fresh context first (never trusts the
   *  context from preview time). Returns whether the edit actually landed. */
  const executeNow = useCallback((parse: ParsedVoiceCommand) => {
    const ctx = optsRef.current.getContext();
    const verdict = evaluateVoiceCommand(parse, ctx);
    if (verdict.blocked) {
      setFeedback(`✗ ${verdict.blocked}`);
      auditIfNeeded(parse, "rejected");
      return false;
    }
    const result = optsRef.current.execute(parse);
    setFeedback(result.ok ? `✓ ${result.message ?? "Done"}` : `✗ ${result.message ?? "Could not execute"}`);
    if (result.ok && result.undo) setLastUndo({ label: result.undoLabel ?? "voice edit", run: result.undo });
    auditIfNeeded(parse, result.ok ? "executed" : "rejected");
    return result.ok;
  }, [auditIfNeeded]);

  const confirmPending = useCallback((via: "click" | "enter" | "voice") => {
    setPending((prev) => {
      if (!prev) return null;
      if (prev.verdict.blocked || !prev.parse.intent) return prev; // blocked previews only dismiss
      // Enter AND spoken "confirm" share the same gate — never HIGH_RISK.
      if (via !== "click" && !prev.verdict.confirmViaEnterAllowed) return prev;
      let parse = prev.parse;
      if (prev.editableText != null && parse.intent?.type === "dictate") {
        parse = {
          ...parse,
          intent: { ...parse.intent, text: prev.editableText },
          parameters: { ...parse.parameters, text: prev.editableText },
        };
      }
      const shown = prev.shownText, kept = prev.editableText;
      const report = parse.intent?.type === "dictate" && shown != null && kept != null
        ? () => optsRef.current.onDictationKept?.(shown, kept)
        : null;
      // Execute after the state update settles — executeNow re-gates anyway.
      window.setTimeout(() => {
        // Only a correction the report ACTUALLY took is a lesson: if the
        // re-gate refused, nothing was kept and there is nothing to learn.
        if (executeNow(parse)) report?.();
      }, 0);
      return null;
    });
  }, [executeNow]);

  /** Route a parse: blocked/ambiguous/confirm → preview; safe → execute. */
  const handleParsed = useCallback((parse: ParsedVoiceCommand) => {
    // Session-level control intents never reach the workspace adapter.
    if (parse.intent?.type === "confirm") {
      const p = pendingRef.current;
      if (!p) { setFeedback("Nothing to confirm"); return; }
      if (!p.verdict.confirmViaEnterAllowed || p.verdict.blocked) {
        setFeedback("✗ This command cannot be confirmed by voice — use the Confirm button");
        return;
      }
      confirmPending("voice");
      return;
    }
    if (parse.intent?.type === "handsfree") {
      setFeedback("Hands-free mode is off — use the Hands-free button first");
      return;
    }
    const ctx = optsRef.current.getContext();
    const verdict = evaluateVoiceCommand(parse, ctx);
    if (verdict.blocked || parse.confidenceBand !== "CLEAR" || verdict.requiresConfirmation) {
      const dictateText = parse.intent?.type === "dictate" ? parse.intent.text : null;
      setPending({
        parse, verdict,
        editableText: dictateText,
        shownText: dictateText,
      });
      if (verdict.blocked) auditIfNeeded(parse, "rejected");
      return;
    }
    executeNow(parse);
  }, [executeNow, auditIfNeeded, confirmPending]);

  /**
   * THE dictation door. Both capture paths — the field microphone's single
   * utterance and the hands-free stream — come through here, so a clinic that
   * turns the optional AI cleanup on cannot get polished text from one button and
   * raw text from the other. Deterministic normalisation always runs; the cleanup
   * is an overlay that may only replace the text when it really polished.
   *
   * `capture` distinguishes the two only in what happens to the meter: a single
   * utterance ends the recording (idle), hands-free keeps listening.
   */
  const previewDictation = useCallback((transcript: string, capture: "single" | "handsfree") => {
    const current = optsRef.current;
    const { rawTranscript, normalizedTranscript } = normalizeRadiologyDictation(transcript);
    const baseText = normalizeDictationText(normalizedTranscript, { autoPunctuation: current.settings.autoPunctuation });
    const seq = ++dictationSeqRef.current;
    const open = (text: string, polishOutcome: VoicePolishOutcome | null = null) => {
      if (seq !== dictationSeqRef.current) return;
      const parse: ParsedVoiceCommand = {
        rawTranscript,
        normalizedTranscript: text,
        intent: { type: "dictate", target: dictationTargetRef.current, mode: "append", text },
        parameters: { text },
        confidenceBand: "CLEAR",
        alternatives: [],
        parseErrors: [],
      };
      setPending({
        parse,
        verdict: evaluateVoiceCommand(parse, current.getContext()),
        editableText: text,
        // What the preview opened with. Everything he types after this is a
        // correction of the engine's wording, which is what the learner wants.
        shownText: text,
        rawTranscript,
        polish: polishOutcome,
      });
      setFeedback(null);
      if (capture === "single") setPhase("idle");
    };
    const polish = current.cleanupDictation;
    if (!polish) { open(baseText); return; }
    if (capture === "single") setPhase("processing");
    setFeedback("Cleaning dictation…");
    // A cleanup that THROWS synchronously (not just one that rejects) must not
    // take the dictated sentence with it, so the call itself is inside the guard.
    let request: Promise<VoicePolishOutcome>;
    try {
      request = Promise.resolve(polish(baseText));
    } catch {
      open(baseText);
      return;
    }
    void request
      // Only a REAL polish may replace the deterministic text. On a refusal
      // the endpoint answers with its own normalizer, which knows nothing of
      // CARE's house spellings or unit table — taking it would silently undo
      // normalizeRadiologyDictation for the one utterance that failed a gate.
      .then((outcome) => open(
        outcome?.polished && (outcome.text || "").trim() ? outcome.text.trim() : baseText,
        outcome ?? null,
      ))
      .catch(() => open(baseText));
  }, []);

  const handleFinalTranscript = useCallback((transcript: string, providerConfidence: number | null, bound: VoiceCaptureBinding) => {
    setInterim("");
    setCaptureTrigger(null);
    const current = optsRef.current;
    if (isStaleVoiceResult(bound, current.studyId ?? null, nonceRef.current)) {
      setPhase("idle");
      if (transcript) setFeedback("Discarded voice input from a previous study");
      return;
    }
    setLastTranscript(transcript);
    if (!transcript.trim()) {
      setPhase("idle");
      setFeedback("Heard nothing — try again");
      return;
    }
    if (modeRef.current === "dictation") {
      // A control phrase spoken with the field microphone open is still a
      // control phrase: "save draft" must save, not be typed into Findings.
      // Only whole utterances that are pure commands qualify (every grammar
      // rule is ^…$-anchored), and isVoiceControlCommand keeps the prose-shaped
      // rules out of the interception.
      const spoken = parseVoiceTranscript(transcript, { providerConfidence });
      if (isVoiceControlCommand(spoken.intent)) {
        setPhase("idle");
        handleParsed(spoken);
        return;
      }
      // Dictation mode: whole utterance → deterministic normalize → editable preview.
      // NEVER auto-submit. Optional cleanupDictation must stay conservative (no AI rewrite).
      previewDictation(transcript, "single");
      return;
    }
    setPhase("idle");
    handleParsed(parseVoiceTranscript(transcript, { providerConfidence }));
  }, [handleParsed, previewDictation]);

  const startListening = useCallback((trigger: "ptt" | "toggle") => {
    // Double-click / rapid Start must never create two recognizers.
    if (!enabled || !providerKind || sessionRef.current) return;
    // A fresh capture supersedes any open preview.
    setPending((prev) => {
      if (prev) auditIfNeeded(prev.parse, "cancelled");
      return null;
    });
    setTrouble(null);
    setFeedback(null);
    setLastTranscript("");
    setInterim("");
    setPhase("requesting-permission");
    nonceRef.current += 1;
    dictationSeqRef.current += 1;
    const bound: VoiceCaptureBinding = { studyId: optsRef.current.studyId ?? null, nonce: nonceRef.current };
    bindingRef.current = bound;
    setCaptureTrigger(trigger);
    const provider = createVoiceProvider(providerKind);
    sessionRef.current = provider.start(
      {
        lang: optsRef.current.settings.language,
        deviceId: optsRef.current.settings.inputDeviceId,
        // Live segmented interim text for recorder providers (M1.6B3).
        segmentSeconds: optsRef.current.settings.segmentSeconds,
      },
      {
        onInterim: (text) => setInterim(text),
        onStatus: (s) => {
          if (s === "listening") setPhase("listening");
          if (s === "processing") setPhase("processing");
        },
        onResult: (r) => {
          sessionRef.current = null;
          handleFinalTranscript(r.transcript, r.providerConfidence, bound);
        },
        onError: (message, opts) => {
          sessionRef.current = null;
          setPhase("idle");
          setInterim("");
          setCaptureTrigger(null);
          setTrouble({ kind: opts?.permission ? "permission" : opts?.offline ? "offline" : "error", message });
        },
      },
    );
  }, [enabled, providerKind, handleFinalTranscript, auditIfNeeded]);

  const stopListening = useCallback(() => {
    // Explicit Stop terminates recognition; provider prevents auto-restart.
    sessionRef.current?.stop();
  }, []);

  const toggleListening = useCallback(() => {
    if (sessionRef.current && !handsFree) stopListening();
    else if (!sessionRef.current) startListening("toggle");
  }, [startListening, stopListening, handsFree]);

  // ── M1.6B3 — hands-free continuous session ────────────────────────────────

  /** One utterance from the continuous stream: session-control intents are
   *  handled here; everything else runs the normal pipeline. While a preview
   *  is pending, only confirm / cancel / sleep / wake are honored. */
  const handleUtterance = useCallback((transcript: string, providerConfidence: number | null, bound: VoiceCaptureBinding) => {
    const current = optsRef.current;
    if (isStaleVoiceResult(bound, current.studyId ?? null, nonceRef.current)) return;
    if (!transcript.trim()) return;
    setLastTranscript(transcript);
    const parse = parseVoiceTranscript(transcript, { providerConfidence });
    const intent = parse.intent;
    if (intent?.type === "handsfree") {
      asleepRef.current = intent.action === "sleep";
      setAsleep(asleepRef.current);
      setFeedback(asleepRef.current ? "Asleep — say “wake up” to resume" : "✓ Awake — listening for commands");
      return;
    }
    if (asleepRef.current) {
      setFeedback(`Asleep — ignored “${transcript}” (say “wake up” to resume)`);
      return;
    }
    if (intent?.type === "cancel") {
      // Exit hands-free AND drop any pending preview (audited as cancelled) —
      // spoken cancel must behave exactly like Escape.
      setPending((prev) => {
        if (prev) auditIfNeeded(prev.parse, "cancelled");
        return null;
      });
      stopHandsFreeRef.current();
      return;
    }
    if (intent?.type === "confirm") {
      const p = pendingRef.current;
      if (!p) { setFeedback("Nothing to confirm"); return; }
      if (!p.verdict.confirmViaEnterAllowed || p.verdict.blocked) {
        setFeedback("✗ This command cannot be confirmed by voice — click Confirm");
        return;
      }
      confirmPending("voice");
      return;
    }
    if (pendingRef.current) {
      setFeedback(`Confirm or cancel the pending command first (heard: “${transcript}”)`);
      return;
    }
    if (modeRef.current === "dictation" && !isVoiceControlCommand(intent)) {
      previewDictation(transcript, "handsfree");
      return;
    }
    handleParsed(parse);
  }, [handleParsed, confirmPending, auditIfNeeded, previewDictation]);

  const startHandsFree = useCallback(() => {
    if (!handsFreeCapable || !providerKind || sessionRef.current) return;
    setPending(null);
    setTrouble(null);
    setFeedback("✓ Hands-free on — say “go to sleep” to pause, “cancel” to exit");
    setLastTranscript("");
    nonceRef.current += 1;
    dictationSeqRef.current += 1;
    const bound: VoiceCaptureBinding = { studyId: optsRef.current.studyId ?? null, nonce: nonceRef.current };
    bindingRef.current = bound;
    asleepRef.current = false;
    setAsleep(false);
    setHandsFree(true);
    const provider = createVoiceProvider(providerKind);
    sessionRef.current = provider.start(
      {
        lang: optsRef.current.settings.language,
        deviceId: optsRef.current.settings.inputDeviceId,
        segmentSeconds: optsRef.current.settings.segmentSeconds,
        continuous: true,
      },
      {
        onInterim: (text) => setInterim(text),
        onStatus: (s) => { if (s === "listening") setPhase("listening"); },
        onResult: (r) => handleUtterance(r.transcript, r.providerConfidence, bound),
        onError: (message, opts) => {
          sessionRef.current = null;
          setHandsFree(false);
          setAsleep(false);
          setPhase("idle");
          setInterim("");
          setTrouble({ kind: opts?.permission ? "permission" : opts?.offline ? "offline" : "error", message });
        },
      },
    );
  }, [handsFreeCapable, providerKind, handleUtterance]);

  const stopHandsFree = useCallback(() => {
    sessionRef.current?.stop();
    sessionRef.current = null;
    nonceRef.current += 1;
    dictationSeqRef.current += 1;
    setHandsFree(false);
    setAsleep(false);
    asleepRef.current = false;
    setPhase("idle");
    setInterim("");
    setFeedback("Hands-free off");
  }, []);
  const stopHandsFreeRef = useRef(stopHandsFree);
  stopHandsFreeRef.current = stopHandsFree;

  const toggleHandsFree = useCallback(() => {
    if (handsFree) stopHandsFree();
    else startHandsFree();
  }, [handsFree, startHandsFree, stopHandsFree]);

  /** Cancel everything: abort capture (incl. hands-free), drop preview —
   *  nothing executes. */
  const cancel = useCallback(() => {
    sessionRef.current?.abort();
    sessionRef.current = null;
    nonceRef.current += 1; // any in-flight result is now stale
    dictationSeqRef.current += 1; // …including an in-flight AI cleanup
    setPhase("idle");
    setInterim("");
    setCaptureTrigger(null);
    setHandsFree(false);
    setAsleep(false);
    asleepRef.current = false;
    setPending((prev) => {
      if (prev) auditIfNeeded(prev.parse, "cancelled");
      return null;
    });
  }, [auditIfNeeded]);

  const updatePendingText = useCallback((text: string) => {
    setPending((prev) => (prev ? { ...prev, editableText: text } : prev));
  }, []);

  /** Re-parse a suggested alternative phrase (deterministic — same grammar). */
  const chooseAlternative = useCallback((phrase: string) => {
    setPending(null);
    handleParsed(parseVoiceTranscript(phrase));
  }, [handleParsed]);

  const undoLast = useCallback(() => {
    setLastUndo((prev) => {
      if (prev) {
        prev.run();
        setFeedback(`Undid: ${prev.label}`);
      }
      return null;
    });
  }, []);

  // Study switch: abort capture, drop previews — Patient A's dictation must
  // never silently enter Patient B's report (P0).
  const prevStudyRef = useRef(studyId);
  useEffect(() => {
    if (prevStudyRef.current === studyId) return;
    const hadUnsaved = pendingRef.current != null || Boolean(sessionRef.current);
    prevStudyRef.current = studyId;
    sessionRef.current?.abort();
    sessionRef.current = null;
    nonceRef.current += 1;
    setPhase("idle");
    setInterim("");
    setLastTranscript("");
    setCaptureTrigger(null);
    setHandsFree(false);
    setAsleep(false);
    asleepRef.current = false;
    setPending(null);
    setTrouble(null);
    setFeedback(hadUnsaved ? "Study changed — previous dictation discarded" : null);
    setLastUndo(null);
  }, [studyId]);

  // Abort on unmount — no auto-restart after teardown.
  useEffect(() => () => { sessionRef.current?.abort(); }, []);

  const capturing = phase === "listening" || phase === "processing" || phase === "requesting-permission";

  const uiState = deriveVoiceUiState({
    enabled,
    providerKind,
    phase,
    trouble,
    hasPendingPreview: pending != null,
  });
  const statusLabel = voiceUiStatusLabel(uiState, trouble?.kind);

  return {
    enabled,
    providerKind,
    providerLabel: providerKind ? createVoiceProvider(providerKind).label : providerUnavailableHint(settings.provider),
    phase,
    uiState,
    statusLabel,
    capturing,
    captureTrigger,
    trouble,
    interim,
    lastTranscript,
    pending,
    feedback,
    mode,
    setMode,
    dictationTarget,
    setDictationTarget,
    startListening,
    stopListening,
    toggleListening,
    // M1.6B3 — hands-free continuous mode
    handsFree,
    asleep,
    handsFreeCapable,
    startHandsFree,
    stopHandsFree,
    toggleHandsFree,
    cancel,
    confirmPending,
    updatePendingText,
    chooseAlternative,
    undoAvailable: lastUndo != null,
    undoLabel: lastUndo?.label ?? null,
    undoLast,
    help: describeVoiceGrammar(),
    describeIntent,
  };
}

export type VoiceSession = ReturnType<typeof useVoiceSession>;
