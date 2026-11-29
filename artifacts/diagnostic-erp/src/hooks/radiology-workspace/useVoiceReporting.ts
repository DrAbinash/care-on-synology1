/**
 * Voice session + V-04 catalog-match adapter for RadiologyReportingWorkspace.
 * Phase 2 extraction — A2 (structuredFindings) + V-04 pending-preview preserved.
 *
 * V-04 contract:
 *   - Explicit `quick-select` select/remove → immediate chip toggle via handleQuickToggleRef.
 *   - Prose `dictate` that catalog-matches → requiresCatalogConfirm → CONFIRM_REQUIRED
 *     pending-preview in useVoiceSession; only after confirm does execute apply chips
 *     via applyCatalogAfterConfirmRef (never handleQuickToggle on the dictate path).
 */

import {
  useCallback, useMemo, useRef, useState,
  type Dispatch, type MutableRefObject, type RefObject, type SetStateAction,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/fetchApi";
import { useVoiceSession, type VoiceExecutionResult } from "@/hooks/useVoiceSession";
import { requestDictationPolish } from "@/lib/voiceDictationPolish";
import { reportDictationCorrection } from "@/lib/dictationLearning";
import {
  parseVoiceSettings, parseVoiceUserPrefs, mergeVoiceSettings,
  fetchTranscribeCapabilities, type TranscribeCapabilities, type VoiceSettings,
} from "@/lib/voiceTranscription";
import {
  normalizeDictationText, describeIntent,
  type ParsedVoiceCommand, type ViewerOp,
} from "@/lib/voiceCommandGrammar";
import {
  matchQuickFindingBySpokenTerm,
  resolveQuickFindingFromSpeech,
} from "@/lib/resolveQuickFindingFromSpeech";
import { trackWorkspaceEvent } from "@/lib/reportingTelemetry";
import { matchStudyCombination, buildCombination, combinationInserts } from "@/lib/studyCombinations";
import { useWorkspace } from "@/lib/zai-workspace/store";
import type { EmbeddedViewerHandle } from "@/components/EmbeddedWadoViewer";
import type { ImperativePanelHandle } from "react-resizable-panels";
import type { QuickFinding } from "@/components/radiology/QuickFindingsPanel";
import type { LegacyBoxTab } from "@/components/radiology/LegacyBox";
import type { DispatchResult } from "@/lib/workspaceCommands";
import type { QuickToggleOutcome } from "@/lib/zai-workspace/quickSelectTilePayload";
import {
  describeQuickSelectOutcome, summarizeCatalogApplyOutcomes,
} from "@/lib/voiceInsertionFeedback";

export type UseVoiceReportingOptions = {
  studyId: number | undefined;
  allowEditSigned: boolean;
  useStructured: boolean;
  isFinalized: boolean;
  studyLockStatus: string;
  worklistStatus: string | null | undefined;
  focusReportField: (field: "findings" | "impression" | "technique" | "clinicalHistory" | "recommendation") => void;
  embeddedViewerRef: RefObject<EmbeddedViewerHandle | null>;
  rightPanelRef: RefObject<ImperativePanelHandle | null>;
  commandDispatcherRef: MutableRefObject<{ dispatch: (cmd: string) => DispatchResult } | null>;
  canVerifyRef: MutableRefObject<boolean>;
  openLegacyTabRef: MutableRefObject<(tab: LegacyBoxTab) => void>;
  /** Shared with Quick Select UI — templates loaded by the workspace. */
  quickFindingTemplatesRef: MutableRefObject<QuickFinding[]>;
  selectedQuickIdsRef: MutableRefObject<Set<number>>;
  /** Explicit select/remove finding intents only. */
  handleQuickToggleRef: MutableRefObject<(finding: QuickFinding, nowSelected: boolean) => QuickToggleOutcome>;
  /**
   * Post-confirm ledger apply for V-04 catalog-matching prose.
   * Same implementation as Quick Select toggle on the page, but a distinct ref
   * so the dictate path never calls handleQuickToggle.
   */
  applyCatalogAfterConfirmRef: MutableRefObject<(finding: QuickFinding, nowSelected: boolean) => QuickToggleOutcome>;
};

export function useVoiceReporting(opts: UseVoiceReportingOptions) {
  const {
    studyId, allowEditSigned, useStructured, isFinalized, studyLockStatus, worklistStatus,
    focusReportField, embeddedViewerRef, rightPanelRef, commandDispatcherRef, canVerifyRef,
    openLegacyTabRef, quickFindingTemplatesRef, selectedQuickIdsRef, handleQuickToggleRef,
    applyCatalogAfterConfirmRef,
  } = opts;

  const { data: pacsSettingsRows } = useQuery<Array<{ id: number; key: string; value: string | null; category: string }>>({
    queryKey: ["pacs-settings"],
    queryFn: () => api.get("/api/radiology/pacs-settings"),
    staleTime: 5 * 60_000,
  });
  const clinicVoiceSettings = useMemo(() => parseVoiceSettings(pacsSettingsRows), [pacsSettingsRows]);
  const autoCollapseQueueOnStudyOpen = useMemo(() => {
    const row = pacsSettingsRows?.find((r) => r.key === "auto_collapse_queue_on_study_open");
    if (!row || row.value == null || String(row.value).trim() === "") return true;
    const v = String(row.value).trim().toLowerCase();
    return v === "true" || v === "1" || v === "yes";
  }, [pacsSettingsRows]);

  // The AI dictation cleanup is the clinic's decision, not the code's: the
  // endpoint refuses every call until this row says "true", and the ERP does not
  // even start the request while it is off.
  const aiDictationPolishEnabled = useMemo(
    () => String(pacsSettingsRows?.find((r) => r.key === "voice_ai_polish_enabled")?.value ?? "").trim() === "true",
    [pacsSettingsRows],
  );

  const { data: voiceUserPrefsRaw } = useQuery<unknown>({
    queryKey: ["voice-user-preferences"],
    queryFn: () => api.get("/api/radiology/report-generator/voice-preferences"),
    enabled: clinicVoiceSettings.enabled,
    staleTime: 5 * 60_000,
  });
  const voiceSettings: VoiceSettings = useMemo(
    () => mergeVoiceSettings(clinicVoiceSettings, voiceUserPrefsRaw ? parseVoiceUserPrefs(voiceUserPrefsRaw) : null),
    [clinicVoiceSettings, voiceUserPrefsRaw],
  );
  const { data: voiceCapabilities = { server: false, local: false } } = useQuery<TranscribeCapabilities>({
    queryKey: ["voice-transcribe-status"],
    queryFn: fetchTranscribeCapabilities,
    enabled: voiceSettings.enabled,
    staleTime: 5 * 60_000,
  });

  const [qsExternalSearch, setQsExternalSearch] = useState<{ seq: number; term: string } | null>(null);
  const voiceParkReasonRef = useRef<string | null>(null);
  const voiceComposerComposeRef = useRef<(text: string, genImp?: boolean) => Promise<void>>(async () => {});

  const executeVoiceCommand = useCallback((parse: ParsedVoiceCommand): VoiceExecutionResult => {
    const intent = parse.intent;
    if (!intent) return { ok: false, message: "Nothing to execute" };

    if (intent.type === "cancel") return { ok: true, message: "Cancelled" };
    if (intent.type === "confirm") return { ok: false, message: "Nothing to confirm" };
    if (intent.type === "handsfree") return { ok: false, message: "Hands-free is controlled from the voice bar" };
    if (intent.type === "viewer-unsupported") {
      return { ok: false, message: `The embedded viewer does not support ${intent.capability}` };
    }

    if (intent.type === "dictate") {
      const state = useWorkspace.getState();
      if (state.isFinalized && !allowEditSigned) {
        return { ok: false, message: "Report is finalized — read-only" };
      }
      if (studyLockStatus === "locked-by-other") {
        return { ok: false, message: "Study is locked by another user — read-only" };
      }
      const text = normalizeDictationText(intent.text, { autoPunctuation: voiceSettings.autoPunctuation });
      if (!text) return { ok: false, message: "Nothing to insert" };
      const mode = intent.mode;
      const voiceSource = "radiologist-voice" as const;
      if (intent.target === "findings") {
        if (mode === "append") {
          // V-04: catalog-matching prose is CONFIRM_REQUIRED via requiresCatalogConfirm
          // (pending-preview in useVoiceSession). This execute branch only runs after
          // confirmPending — never silent chip toggle. Negated hits ("no fatty liver")
          // resolve to zero-match and fall through to narrative append.
          const catalog = quickFindingTemplatesRef.current;
          const resolved = resolveQuickFindingFromSpeech(text, catalog);
          if (resolved.status === "ambiguous") {
            return {
              ok: false,
              message: `Multiple findings match “${resolved.matchedVia}”: ${resolved.candidates.slice(0, 3).map((c) => c.label).join(" · ")} — say the full name`,
            };
          }
          if (resolved.status === "matches") {
            const applied: QuickFinding[] = [];
            const withheld: string[] = [];
            const awaiting: string[] = [];
            for (const hit of resolved.findings) {
              const f = catalog.find((c) => c.id === hit.finding.id);
              if (!f) continue;
              if (!selectedQuickIdsRef.current.has(f.id)) {
                // The toggle answers with the overlay's own verdict, and everything
                // this branch does next — the sentence it speaks, the use it counts,
                // the undo it hands back — is a claim that the write landed. A refusal
                // is not a failure to save: the boundary already raised a toast naming
                // why (an unresolved parameter, a sentence already in the report). This
                // has to agree with it.
                const outcome = applyCatalogAfterConfirmRef.current(f, true);
                if (outcome === "applied") applied.push(f);
                else if (outcome === "pending") awaiting.push(f.label);
                else withheld.push(f.label);
              }
            }
            const report = summarizeCatalogApplyOutcomes(
              applied.map((a) => a.label), withheld, awaiting,
            );
            // `null` is the already-selected case, not a refusal: it falls through
            // to inserting the dictated words as text, exactly as this path always
            // has.
            if (report) {
              if (applied.length > 0) {
                trackWorkspaceEvent({
                  type: "voice_catalog_apply",
                  studyId: studyId ?? null,
                  meta: { count: applied.length, labels: applied.map((a) => a.label).join("|") },
                });
                return {
                  ...report,
                  undo: () => {
                    for (const f of applied) applyCatalogAfterConfirmRef.current(f, false);
                  },
                  undoLabel: "voice catalog findings",
                };
              }
              // Nothing landed, so no use is counted and no undo is offered for a
              // sentence that was never written.
              return report;
            }
          }
        }
        const prev = state.findingsText;
        if (mode === "replace") state.replaceField("findings", text, voiceSource);
        else state.mergeField("findings", text, voiceSource);
        return {
          ok: true,
          message: `${mode === "replace" ? "Replaced" : "Appended to"} findings`,
          undo: () => useWorkspace.getState().setField("findings", prev),
          undoLabel: "findings edit",
        };
      }
      if (intent.target === "impression") {
        const prev = state.impressionText;
        if (mode === "replace") state.replaceField("impression", text, voiceSource);
        else state.mergeField("impression", text, voiceSource);
        return {
          ok: true,
          message: `${mode === "replace" ? "Replaced" : "Appended to"} impression`,
          undo: () => useWorkspace.getState().setField("impression", prev),
          undoLabel: "impression edit",
        };
      }
      if (intent.target === "recommendation") {
        const prev = state.recommendationText;
        if (mode === "replace") state.replaceField("recommendation", text, voiceSource);
        else state.mergeField("recommendation", text, voiceSource);
        return {
          ok: true,
          message: `${mode === "replace" ? "Replaced" : "Appended to"} recommendation`,
          undo: () => useWorkspace.getState().setField("recommendation", prev),
          undoLabel: "recommendation edit",
        };
      }
      if (intent.target === "technique") {
        const prev = state.techniqueText;
        if (mode === "replace") state.replaceField("technique", text, voiceSource);
        else state.mergeField("technique", text, voiceSource);
        return {
          ok: true,
          message: `${mode === "replace" ? "Replaced" : "Appended to"} technique`,
          undo: () => useWorkspace.getState().setField("technique", prev),
          undoLabel: "technique edit",
        };
      }
      const prev = state.clinicalHistoryText;
      if (mode === "replace") state.replaceField("clinicalHistory", text, voiceSource);
      else state.mergeField("clinicalHistory", text, voiceSource);
      return {
        ok: true,
        message: `${mode === "replace" ? "Replaced" : "Appended to"} clinical history`,
        undo: () => useWorkspace.getState().setField("clinicalHistory", prev),
        undoLabel: "history edit",
      };
    }

    if (intent.type === "workflow") {
      if (intent.command === "generate-impression") {
        void voiceComposerComposeRef.current("generate impression", true);
        return { ok: true, message: "Composing impression preview…" };
      }
      if (intent.command === "park") voiceParkReasonRef.current = intent.reason ?? "";
      if (intent.command === "focus-findings") {
        focusReportField("findings");
        return { ok: true, message: describeIntent(intent) };
      }
      if (intent.command === "focus-impression") {
        focusReportField("impression");
        return { ok: true, message: describeIntent(intent) };
      }
      const res = commandDispatcherRef.current?.dispatch(intent.command);
      if (intent.command === "park") voiceParkReasonRef.current = null;
      if (!res) return { ok: false, message: "Command dispatcher unavailable" };
      return res.executed
        ? { ok: true, message: describeIntent(intent) }
        : { ok: false, message: `Command not available (${res.reason ?? "unknown"})` };
    }

    if (intent.type === "viewer") {
      const h = embeddedViewerRef.current;
      if (!h) return { ok: false, message: "Embedded viewer is not open for this study" };
      const ops: Record<ViewerOp, () => void> = {
        "next-image": () => h.nextFrame(),
        "previous-image": () => h.prevFrame(),
        "zoom-in": () => h.zoomIn(),
        "zoom-out": () => h.zoomOut(),
        "reset-view": () => h.resetView(),
      };
      ops[intent.op]();
      return { ok: true, message: describeIntent(intent) };
    }

    if (intent.type === "quick-select") {
      if (intent.action === "search") {
        setQsExternalSearch((prev) => ({ seq: (prev?.seq ?? 0) + 1, term: intent.term }));
        openLegacyTabRef.current("library");
        rightPanelRef.current?.expand();
        return { ok: true, message: `Searching quick findings for “${intent.term}”` };
      }
      const templates = quickFindingTemplatesRef.current;
      if (!templates.length) {
        return { ok: false, message: "Quick findings are not loaded yet — open Clinic Quick Select once" };
      }
      const selected = selectedQuickIdsRef.current;
      const pool = intent.action === "remove" ? templates.filter((f) => selected.has(f.id)) : templates;
      const matched = matchQuickFindingBySpokenTerm(intent.term, templates, { pool });
      if (matched.status === "zero-match") {
        return {
          ok: false,
          message: intent.action === "remove"
            ? `No selected finding matches “${intent.term}”`
            : `No quick finding matches “${intent.term}”`,
        };
      }
      if (matched.status === "ambiguous") {
        return {
          ok: false,
          message: `Multiple findings match “${intent.term}”: ${matched.candidates.slice(0, 3).map((f) => f.label).join(" · ")} — say the full name`,
        };
      }
      const f = templates.find((t) => t.id === matched.finding.id);
      if (!f) return { ok: false, message: `No quick finding matches “${intent.term}”` };
      const nowSelected = intent.action === "select";
      if (nowSelected && selected.has(f.id)) return { ok: true, message: `“${f.label}” is already selected` };
      // Everything a past tense claims: the report, the use it rewards, and an
      // undo that would take back a sentence that was never written. The toggle
      // has answered with the boundary's own verdict since the parameter contract,
      // and this door threw it away.
      const report = describeQuickSelectOutcome(
        handleQuickToggleRef.current(f, nowSelected), f.label, nowSelected,
      );
      if (!report.ok) return report;
      return {
        ...report,
        undo: () => handleQuickToggleRef.current(f, !nowSelected),
        undoLabel: `quick finding ${nowSelected ? "selection" : "removal"}`,
      };
    }

    if (intent.type === "quick-modifier") {
      return {
        ok: false,
        message: "Quick modifiers need a selected structured finding — use Clinic Quick Select chips first",
      };
    }

    if (intent.type === "combination") {
      const combo = matchStudyCombination(intent.term);
      if (!combo) return { ok: false, message: `No study combination matches “${intent.term}”` };
      const assembled = buildCombination(combo.templateIds);
      if (!assembled) return { ok: false, message: `Could not assemble “${combo.label}”` };
      const inserts = combinationInserts(assembled);
      const state = useWorkspace.getState();
      const prev = {
        findings: state.findingsText,
        impression: state.impressionText,
        technique: state.techniqueText,
        recommendation: state.recommendationText,
      };
      if (inserts.technique) state.mergeField("technique", inserts.technique, "protocol");
      for (const block of inserts.findingsBlocks) {
        const text = `${block.heading}\n${block.text}`.trim();
        useWorkspace.getState().mergeField("findings", text, "protocol");
      }
      for (const line of inserts.impression) {
        useWorkspace.getState().mergeField("impression", line, "protocol");
      }
      if (inserts.recommendation) {
        useWorkspace.getState().mergeField("recommendation", inserts.recommendation, "protocol");
      }
      return {
        ok: true,
        message: `Applied ${combo.label}`,
        undo: () => {
          const s = useWorkspace.getState();
          s.setField("findings", prev.findings);
          s.setField("impression", prev.impression);
          s.setField("technique", prev.technique);
          s.setField("recommendation", prev.recommendation);
        },
        undoLabel: "combination insert",
      };
    }

    return { ok: false, message: "Unrecognized voice intent" };
  }, [
    voiceSettings.autoPunctuation, focusReportField, allowEditSigned, studyLockStatus, studyId,
    quickFindingTemplatesRef, selectedQuickIdsRef, handleQuickToggleRef, applyCatalogAfterConfirmRef,
    commandDispatcherRef, embeddedViewerRef, openLegacyTabRef, rightPanelRef,
  ]);

  const cleanupDictation = useCallback(
    (raw: string) => requestDictationPolish(raw, (body) => api.post("/api/ai/transcribe/polish", body)),
    [],
  );

  // The learner's only input: what the preview showed versus what he kept. Not
  // awaited — the dictation is already in the report by the time this runs, and
  // a learning report must never look like a failed save.
  const onDictationKept = useCallback(
    (shownText: string, keptText: string) => {
      void reportDictationCorrection(shownText, keptText, (body) => api.post("/api/ai/dictation/learning", body));
    },
    [],
  );

  const voiceSession = useVoiceSession({
    studyId: studyId ?? undefined,
    settings: voiceSettings,
    capabilities: voiceCapabilities,
    cleanupDictation: aiDictationPolishEnabled ? cleanupDictation : undefined,
    onDictationKept,
    getContext: () => ({
      studyId: studyId ?? null,
      dirty: useWorkspace.getState().isDirty,
      isLocked: studyLockStatus === "locked-by-other" || isFinalized
        || (worklistStatus === "REPORT_FINAL" && !allowEditSigned),
      lockedByOther: studyLockStatus === "locked-by-other",
      lockLost: studyLockStatus === "expired-lost" || studyLockStatus === "connection-lost",
      canVerify: canVerifyRef.current,
      // A2 — live structured mode (never hardcoded false).
      structuredFindings: useStructured,
      // V-04 — catalog-matching prose → CONFIRM_REQUIRED pending-preview before execute.
      requiresCatalogConfirm: (text) => {
        const r = resolveQuickFindingFromSpeech(text, quickFindingTemplatesRef.current);
        return r.status === "matches" || r.status === "ambiguous";
      },
      viewerAvailable: embeddedViewerRef.current != null,
      confirmationPolicy: voiceSettings.confirmationPolicy,
    }),
    execute: executeVoiceCommand,
    onAudit: (commandType, outcome) => {
      api.post("/api/radiology/voice-command-audit", { commandType, studyId, outcome }).catch((err) => console.warn("[VoiceAudit] Failed:", err));
    },
  });

  const focusVoiceBar = useCallback(() => {
    // FEW-CLICKS (pass 2): the shortcut (Ctrl+Shift+V) and the top-bar button
    // are both NAMED "Focus Care voice bar" — but this only scrolled, leaving
    // Enter/Space dead on whatever element happened to hold focus. Scroll AND
    // focus: the Listen toggle is the target (the same action the shortcut's
    // second half performs), any enabled control in the bar is the fallback,
    // and a fully-disabled bar (voice off) still just scrolls.
    const bar = document.querySelector<HTMLElement>("[data-testid='voice-command-bar']");
    bar?.scrollIntoView({
      block: "nearest",
      behavior: "smooth",
    });
    const target =
      bar?.querySelector<HTMLElement>("[data-testid='voice-toggle']:not([disabled])")
      ?? bar?.querySelector<HTMLElement>("button:not([disabled])");
    target?.focus();
  }, []);

  // Voice PTT / confirm-pending / cancel keys moved to useWorkspaceCommands
  // (Phase 4) — single keydown chain, voiceKeyAction first. Do not re-add
  // listeners here (double-mount).

  return {
    pacsSettingsRows,
    autoCollapseQueueOnStudyOpen,
    voiceSettings,
    voiceCapabilities,
    voiceSession,
    focusVoiceBar,
    qsExternalSearch,
    setQsExternalSearch: setQsExternalSearch as Dispatch<SetStateAction<{ seq: number; term: string } | null>>,
    voiceParkReasonRef,
    voiceComposerComposeRef,
    executeVoiceCommand,
  };
}
