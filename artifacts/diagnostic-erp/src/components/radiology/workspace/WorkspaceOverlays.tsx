/**
 * WorkspaceOverlays — Phase 4 JSX extraction (behavior unchanged).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
// @ts-nocheck — Phase 4 vm bag; domain types live in clinical UI hook.
import type { RadiologyWorkspaceVm } from "./types";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/fetchApi";
import { getClinicDateIst } from "@/lib/careTime";
import {
  shouldOfferBackupRestore, normalizeImpressionLines,
  canVerifyReport,
} from "@/lib/workspaceReportState";
import { restoreProvenanceForContext } from "@/lib/aiAttributionRestore";
import FinalizeSignDialog from "@/components/radiology/FinalizeSignDialog";
import { PcpndtFormFFinalizeStep } from "@/components/radiology/PcpndtFormFFinalizeStep";
import { ReportComposerAssistant } from "@/components/radiology/ReportComposerAssistant";
import { ModuleErrorBoundary } from "@/components/ModuleErrorBoundary";
import { composerIdentityConflict } from "@/lib/pacsMatchIdentity";
import { WhatsAppReportShareDialog } from "@/components/radiology/WhatsAppReportShareDialog";
import ReportingShortcutHelp from "@/components/radiology/ReportingShortcutHelp";
import StructuredFindingDialog from "@/components/radiology/StructuredFindingDialog";
import StudyLocalFindingEditDialog, {
  type StudyLocalTextOverride,
} from "@/components/radiology/StudyLocalFindingEditDialog";
import {
  AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle,
  AlertDialogDescription, AlertDialogFooter, AlertDialogAction, AlertDialogCancel,
} from "@/components/ui/alert-dialog";
import { useWorkspace, formatSignOff, lookupProfile, EMPTY_FIELD_PROVENANCE, type WorkspaceStore } from "@/lib/zai-workspace/store";
import type { Study, MeasurementRow, PriorStudy } from "@/lib/zai-workspace/types";
import { CopilotRail } from "@/components/radiology/zai-workspace/copilot-rail";
import { LinkStudyDialog } from "@/components/radiology/LinkStudyDialog";
import { AttachPatientDialog } from "@/components/radiology/AttachPatientDialog";
import {
  canForceReleaseStudyLock,
  defaultReadingQueueDatePreset,
  visibleTabRefetchInterval,
} from "@/lib/workspaceGuards";
import {
  extractLinkedStudyFromStructuredJson,
  findingsSectionFromStudy,
  linkedStudyPayload,
} from "@/lib/multiStudyReport";
import { InterruptChannelCard } from "@/components/radiology/zai-workspace/interrupt-card";
import { criticalCommsEnabled } from "@/lib/criticalResultCommsFlag";
import { MergePreviewDialog } from "@/components/radiology/zai-workspace/merge-preview-dialog";
import { ConfirmOverwriteDialog } from "@/components/radiology/zai-workspace/confirm-overwrite-dialog";
import { SaveAsFormatDialog } from "@/components/radiology/zai-workspace/save-as-format-dialog";
import { MacroEditorDialog } from "@/components/radiology/zai-workspace/macro-editor-dialog";
import { MacroPromptPopover } from "@/components/radiology/zai-workspace/macro-prompt-popover";
import { CommandPalette as ZaiCommandPalette } from "@/components/radiology/zai-workspace/command-palette";
import {
  Lock, AlertTriangle, ChevronLeft, ChevronRight, ChevronDown, Pause, Clock, Sparkles, ShieldCheck,
  Brain, Activity, Zap, Share2, Eye, PanelLeftClose, PanelLeftOpen,
  PanelRightClose, PanelRightOpen,
  CheckCircle2, Save,
  Maximize2, Columns2, Monitor, Archive, Keyboard, AppWindow, MessageCircle, Hospital,
  Trash2, MonitorPlay, Plus, Undo2, Link2,
} from "lucide-react";
import { signedReportBadge } from "@/lib/radiologyReportLifecycle";

/** Colour only. What each signature state may CLAIM is decided by
 *  `signedReportBadge()` in the lib, where the wording is testable. */
const SIGNATURE_TONE_CLASS: Record<ReturnType<typeof signedReportBadge>["tone"], string> = {
  success: "bg-gradient-to-r from-emerald-500 via-emerald-600 to-emerald-700 shadow-emerald-500/40 ring-emerald-300/50",
  // Amber, not emerald: the report exists and the study is closed, but no
  // signature backs it. Not rose either — that is reserved for having no report.
  warning: "bg-gradient-to-r from-amber-500 via-amber-600 to-amber-700 shadow-amber-500/40 ring-amber-300/50",
  danger: "bg-gradient-to-r from-rose-500 via-rose-600 to-rose-700 shadow-rose-500/40 ring-rose-300/50",
  neutral: "bg-gradient-to-r from-slate-500 via-slate-600 to-slate-700 shadow-slate-500/40 ring-slate-300/50",
};


export function WorkspaceOverlays({ vm }: { vm: RadiologyWorkspaceVm }) {
  const {
    _commandDispatcher,
    _handleFrictionlessSaveAndNext,
    abnormalHighlight,
    acceptStructuredImpressionCandidate,
    accordionProps,
    activateReportSection,
    activeAnchor,
    activeFindingsAnatomy,
    activeFindingsTool,
    activeReportSection,
    activeReportSectionRef,
    activeStudyId,
    aiAssistantMinimized,
    aiFinalizeBypassRef,
    aiFinalizeGate,
    aiProviderSettingsForComposer,
    aiSelectedKeyImageIds,
    allowEditSigned,
    appendFindings,
    appliedFormatName,
    appliedFormatReportTitle,
    appliedNormalFormatName,
    appliedPathologyPatches,
    applyCatalogAfterConfirmRef,
    applyStagedAiProposals,
    applyStructuredGeneration,
    applyStudyLocalEdit,
    applyVoiceComposerWithUndo,
    autoCollapseQueueOnStudyOpen,
    autoLinkNotifiedRef,
    autoRevealKeyRef,
    autoSaveStatus,
    blockedQuickFindingIds,
    bootstrapAppliedThisOpen,
    canShowVerify,
    canUndoStartReport,
    canVerifyRef,
    canalApByLevel,
    canonicalDemography,
    captureBusy,
    captureSavedDraft,
    catalogQuickFindings,
    checklistComm,
    clinicSettings,
    clinicalHistoryChips,
    clinicalHistoryStudyTabs,
    clinicalHistoryText,
    commandDispatcherRef,
    compactAccordion,
    companionEligible,
    completedCount,
    composerAiMode,
    setComposerAiMode,
    composerBanner,
    composerConfig,
    composerCtx,
    composerDraft,
    composerKeyImagesQ,
    composerPrimaryRegionLabel,
    composerQuickFindings,
    composerRegion,
    composerReportTitle,
    composerSelectedKeyImages,
    composerSessionModelKey,
    composerImageConsent,
    setComposerImageConsent,
    composerCloudVisionPossible,
    composerSessionModelOptions,
    composerSessionResolved,
    confirmImpressionReplace,
    confirmVerify,
    confirmedReplaceImpression,
    confirmedVerifyReport,
    contentLocked,
    copilotLearning,
    copilotPrefs,
    coverageMarks,
    criticalNote,
    criticalSlaStartedAt,
    datePreset,
    demographyOverrides,
    dictateAddAsFinding,
    dictateAddAsNote,
    dictationTranscript,
    discardStagedAiProposals,
    doctorsCatalogQ,
    draftBackup,
    draftHydratedStudyId,
    draftId,
    draftIdRef,
    embeddedViewerRef,
    ensureDraftOnce,
    enterClinicalEditorFocus,
    enterClinicalEditorFocusRef,
    enterReportingFocusMode,
    enterReportingFocusModeRef,
    enterViewerPaneFocus,
    exclusiveReportSections,
    exclusiveReportSectionsRef,
    existingDraft,
    exportingPdf,
    exportingWord,
    fatigueCardDismissed,
    feedbackAfterAbnormalApply,
    finalizeFlow,
    finalizeReport,
    findingsAssistedCount,
    findingsLintCount,
    findingsMap,
    findingsPct,
    findingsProvenance,
    findingsText,
    focusClinicalEditor,
    focusReportField,
    focusVoiceBar,
    formFContinueFinalizeRef,
    formFFinalizeOpen,
    frozenKeyImages,
    frozenKeyImagesQ,
    goNextStudy,
    goPrevStudy,
    handleEditBeforeInsert,
    handleExportPdf,
    handleExportWord,
    handleGenerateLocalImpression,
    handleOuterPanelLayout,
    handlePrintLikeFinal,
    confirmedPrintLikeFinal,
    printCriticalNudge,
    setPrintCriticalNudge,
    handleQuickToggle,
    handleQuickToggleRef,
    handleRefreshImpressionFromFindings,
    handleSaveTeachingCase,
    handleShare,
    handleStartReport,
    handleUndoLastAbnormal,
    handleVerifyReport,
    headerToggleTimerRef,
    headingCase,
    imageRefs,
    impressionContradictionWarnings,
    impressionManuallyEdited,
    impressionNeedsRefresh,
    impressionProvenance,
    impressionStyle,
    impressionText,
    insertRawDictation,
    isCritical,
    isCtModality,
    isDirty,
    isFinalized,
    isLoadingExistingDraft,
    isLocked,
    isMobile,
    isMriModality,
    isObUsg,
    isOnline,
    isOwner,
    isTabVisible,
    isUltrasound,
    jumpQueue,
    keyImageCounts,
    keyImageFilterObsId,
    lastClinicalTarget,
    lastPatchSnapshot,
    lastQuickRenderedRef,
    lastSavedAt,
    lastStructuredFindingsLinesRef,
    layoutMode,
    layoutPrefs,
    leaveDialogOpen,
    leavePromptReasonRef,
    leaveResolverRef,
    ledgerHydrationWarning,
    leftCollapsed,
    leftPanelRef,
    legacyTab,
    linkStudyOpen,
    attachPatientOpen,
    setAttachPatientOpen,
    linkedReportId,
    linkedReportIdRef,
    signedReport,
    signatureReopen,
    linkedStudy,
    liveDictationText,
    livePrintBodyHtml,
    lockLost,
    macroRecentIds,
    markMacroRecent,
    markPaletteRecent,
    measurementChips,
    microInstruction,
    modalityDeepLinkAppliedRef,
    modalityRaw,
    mriWarmBrowserTargets,
    mriWarmCountLabel,
    mriWarmStatus,
    myName,
    myUserId,
    navigate,
    normalBootstrapDoneRef,
    observationLabels,
    ohifTargetOriginRef,
    ohifUnavailable,
    onStudySwitchPageReset,
    openComposerForObservation,
    openLegacyTab,
    openLegacyTabRef,
    openReportingTools,
    openReportingToolsRef,
    openStudy,
    openStudyGuarded,
    openStudyRef,
    ownershipReviewWarnings,
    pacsSettingsRows,
    paletteFavourites,
    paletteRecent,
    paneManualOverrideRef,
    patientJumpFilter,
    patientMasterQ,
    pcpndtBlocked,
    pcpndtBlockedRef,
    pcpndtCompliance,
    pcpndtMissing,
    pendingStructuredPopulateRef,
    persistAiAssistantMinimized,
    persistDatePreset,
    persistQueueModality,
    persistQueueSort,
    personalTemplates,
    prefsSyncedRef,
    preloadTriggered,
    presentationTemplates,
    previewHtml,
    previewLayoutOverride,
    primaryFindingsSection,
    printingLikeFinal,
    protectedQuickLabels,
    qc,
    qsExternalSearch,
    qualityScore,
    queueDateRange,
    queueModality,
    queueSort,
    quickFindingTemplatesRef,
    quickInsertSource,
    quickSide,
    quickSideMountedRef,
    readingSession,
    recommendationChips,
    recommendationText,
    referringDoctorName,
    reportComposer,
    reportImagesOpen,
    reportLayout,
    reportLayoutLabel,
    reportNeedsStart,
    reportPanelRef,
    reportingToolsTab,
    requestFrozenKeyImageCapture,
    requestOhifAnnotatedCapture,
    resolveLeaveChoice,
    restoredDraftForStudyRef,
    rightCollapsed,
    rightPanelRef,
    role,
    saveDraft,
    saveDraftRef,
    saveGenerationRef,
    scheduleStructuredApply,
    scheduleStructuredDraftSave,
    sectionCollapsePrefs,
    sectionMeta,
    sectionSpacing,
    sectionStatus,
    selectFindingsTool,
    selectStudy,
    selectedClinicalHistoryTab,
    selectedObservationId,
    selectedQuickIds,
    selectedQuickIdsRef,
    sendHopeBusy,
    session,
    sessionFresh,
    sessionMin,
    sessionStartedAt,
    sessionTick,
    setAbnormalHighlight,
    setActiveFindingsAnatomy,
    setActiveReportSection,
    setAiAssistantMinimized,
    setAiFinalizeGate,
    setAiSelectedKeyImageIds,
    setAllowEditSigned,
    setAppliedNormalFormatName,
    setBootstrapAppliedThisOpen,
    setCanUndoStartReport,
    setCaptureBusy,
    setChecklistComm,
    setComposerBanner,
    setComposerDraft,
    setComposerQuickFindings,
    setComposerSessionModelKey,
    setConfirmImpressionReplace,
    setConfirmVerify,
    setCriticalNote,
    setDatePreset,
    setDemographyOverrides,
    setDraftHydratedStudyId,
    setFindingsMap,
    setFormFFinalizeOpen,
    setHeadingCase,
    setImpressionStyle,
    setIsCritical,
    setKeyImageFilterObsId,
    setLastClinicalTarget,
    setLastSavedAt,
    setLastSavedAtRef,
    setLayoutMode,
    setLayoutPrefs,
    setLeaveDialogOpen,
    setLeftCollapsed,
    setLegacyTab,
    setLinkStudyOpen,
    setMicroInstruction,
    setPatientJumpFilter,
    setPersonalTemplates,
    setPreviewLayoutOverride,
    setQsExternalSearch,
    setQueueModality,
    setQueueSort,
    setQuickInsertSource,
    setQuickSide,
    setReadingSession,
    setReportImagesOpen,
    setReportingToolsTab,
    setRightCollapsed,
    setSectionCollapsePrefs,
    setSectionSpacing,
    setSelectedQuickIds,
    setSendHopeBusy,
    setSessionTick,
    setShortcutHelpOpen,
    setShowLetterpadHeader,
    setStartingCanvasExpanded,
    setStructuredValues,
    setStudies,
    setStudyDetailsOpen,
    setStudyLocalEdit,
    setTemplateRailCollapsed,
    setUseStructured,
    setViewerColumnExpanded,
    setViewerFocus,
    setWhatsappShareOpen,
    shortcutHelpOpen,
    showEmbeddedViewer,
    showFatigue,
    showLetterpadHeader,
    signOffProfiles,
    signerLine,
    stageAiProposal,
    stagedAiProposals,
    startReportUndoRef,
    startingCanvasExpanded,
    structuredFormatDrivingRef,
    structuredTouchedRef,
    structuredValues,
    structuredViewerMeasurements,
    studies,
    study,
    studyDetailsOpen,
    studyId,
    studyLocalEdit,
    studyLock,
    studyNameForExport,
    studyReadyStatus,
    studyRegion,
    studySetup,
    studySetupSetters,
    studyTextOverridesRef,
    techniqueProvenance,
    techniqueText,
    templatePanelRef,
    templateRailCollapsed,
    toast,
    togglePaletteFavourite,
    triggerAiImpression,
    undoLastAbnormalEnabled,
    undoStartReport,
    useStructured,
    verifyActionRef,
    verifyBusy,
    verifyGate,
    viewerColumnExpanded,
    viewerFocusMode,
    viewerPanelRef,
    viewportWidthPx,
    voiceCapabilities,
    voiceComposer,
    voiceComposerComposeRef,
    voiceParkReasonRef,
    voiceSession,
    voiceSettings,
    warmMriTodayYesterday,
    whatsappShareOpen,
    workflow,
    worklistDetailQ,
    workspaceEntry,
  } = vm;

  // What the completion chip may SAY, from the report row's own signature
  // witnesses — never from `linkedReportId` being set. A finalize that created
  // the row and could not sign it leaves a bound, unsigned row behind, and the
  // id-based test used to celebrate that as "Report signed" in green three
  // seconds after the toast had said "Report saved but NOT signed". The words
  // come from `signedReportBadge()` in the lib, where they are testable; only
  // the colour classes live here.
  //
  // The lock chip stays for every state because the lock is real in each: POST
  // /save-draft answers REPORT_LOCKED once the worklist row carries a reportId
  // (radiologyIdentity.ts:498) and once the study is marked final at all (:506).
  // What changes is what it promises — "an administrator" is the remedy for a
  // signature, "sign it" is the remedy for a row that has none, and a study with
  // no report behind it has neither to correct.
  const signatureBadge = signedReportBadge(signedReport.state, signedReport.signedByName);
  const SignatureIcon = signatureBadge.tone === "success" ? ShieldCheck : AlertTriangle;

  return (
    <>
      <WhatsAppReportShareDialog
        open={whatsappShareOpen}
        onOpenChange={setWhatsappShareOpen}
        reportId={linkedReportId}
        fallbackPhone={(workflow.currentRow as { patientPhone?: string | null } | null)?.patientPhone ?? study?.patient?.phone ?? null}
        fallbackPatientName={workflow.currentRow?.patientName ?? study?.patient?.name ?? null}
        canVerify={canShowVerify}
        verifierName={session?.user?.name ?? null}
        onSent={() => {
          void qc.invalidateQueries({ queryKey: ["workspace-final-report"] });
        }}
      />
      {/* AI Draft lives in Orient (CopilotRail) — not a floating overlay */}
      {/*
       * ── AI Report Assistant: the sticky corner dock ──────────────────────────
       * Background text Report Composer — assistant artifact until Apply.
       *
       * This mount used to be `{false && (…)}` dead JSX: the assistant was live
       * only inside Reporting Tools → AI, i.e. two clicks and a rail-tab away
       * from the report it edits. The owner asked for the box pinned bottom-right
       * and always present — he dictates the findings, picks a few images and
       * wants CARE to type. So the rail copy is gone and this is the one
       * instance — a second assistant card in the DOM is a duplicate control
       * surface, not a feature (two Refine boxes over one instruction is exactly
       * how the rail and this overlay used to diverge).
       *
       * "Always visible" is honoured by the minimize affordance, not by refusing
       * to collapse: expanded is the first-visit default now
       * (`lib/aiAssistantPrefs`), and either state survives reload and study
       * switch. Max-height is capped so a long change-review list scrolls inside
       * the card instead of pushing the Apply button off-screen.
       */}
      {studyId != null && (
      <div
        className={`fixed bottom-4 right-4 z-40 shadow-lg pointer-events-auto ${
          aiAssistantMinimized
            ? "w-auto max-w-[calc(100vw-2rem)]"
            : "max-h-[calc(100vh-2rem)] w-[min(520px,calc(100vw-2rem))] overflow-y-auto"
        }`}
        data-testid="ai-assistant-dock"
      >
        {/* Isolated for the same reason the tools-rail AI pane is: an assistant
            that throws must blank its own card, not the reporting workspace. */}
        <ModuleErrorBoundary
          resetKey={`ai-dock-${workflow.currentRow?.studyInstanceUID ?? studyId ?? "none"}`}
        >
        {stagedAiProposals.length > 0 && (
          <div
            className="mb-2 flex items-center gap-2 rounded-md border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-[11px] text-indigo-950"
            data-testid="staged-ai-proposals-bar"
          >
            <span className="flex-1 min-w-0 truncate">
              {stagedAiProposals.length} AI proposal{stagedAiProposals.length === 1 ? "" : "s"} staged
            </span>
            <Button
              type="button"
              size="sm"
              className="h-6 text-[10px]"
              onClick={() => void applyStagedAiProposals()}
              data-testid="staged-ai-apply"
            >
              Apply
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 text-[10px]"
              onClick={discardStagedAiProposals}
              data-testid="staged-ai-discard"
            >
              Discard
            </Button>
          </div>
        )}
        <ReportComposerAssistant
          job={reportComposer.job}
          studyWorklistId={studyId ?? null}
          busy={reportComposer.busy}
          reviewOpen={reportComposer.reviewOpen}
          showAiChanges={reportComposer.showAiChanges}
          isFinalized={isFinalized}
          minimized={aiAssistantMinimized}
          onMinimizedChange={persistAiAssistantMinimized}
          aiMode={composerAiMode}
          composeIntent={reportComposer.composeIntent}
          onAiModeChange={setComposerAiMode}
          primaryRegionLabel={composerPrimaryRegionLabel}
          selectedKeyImageCount={composerSelectedKeyImages.length}
          availableKeyImageCount={composerKeyImagesQ.data?.items?.length ?? null}
          imageConsentConfirmed={composerImageConsent}
          onImageConsentChange={setComposerImageConsent}
          cloudVisionPossible={composerCloudVisionPossible}
          inputPreview={reportComposer.inputPreview}
          onPreview={() => void reportComposer.previewInput()}
          sessionModelOptions={composerSessionModelOptions}
          sessionModelValue={composerSessionModelKey}
          onSessionModelChange={setComposerSessionModelKey}
          onCompose={() => void reportComposer.composeFull()}
          onImpression={() => void reportComposer.composeImpression()}
          onComposeCancel={() => void reportComposer.cancelCompose()}
          reviewBusy={reportComposer.reviewBusy}
          onToggleReview={reportComposer.setReviewOpen}
          onToggleShowChanges={reportComposer.setShowAiChanges}
          onAcceptChange={(id) => void reportComposer.acceptChange(id)}
          onRejectChange={(id) => void reportComposer.rejectChange(id)}
          onEditTextChange={reportComposer.editChange}
          onAcceptAll={() => void reportComposer.acceptAllPending()}
          onRejectAll={() => void reportComposer.rejectAllPending()}
          onApply={() => void reportComposer.applyAccepted()}
          onDiscard={() => void reportComposer.discard()}
          onRegenerate={() => void reportComposer.regenerate()}
          microInstruction={microInstruction}
          onMicroInstructionChange={setMicroInstruction}
          identityConflict={composerIdentityConflict(workflow.currentRow)}
          onMicroSubmit={() => {
            const instr = microInstruction.trim();
            if (!instr) return;
            // The instruction goes to the model as written, through the same
            // `refineReport()` the command palette and the rail use: it reads the
            // selection itself and picks the target field by containment, rather
            // than classifying the sentence here and refining the first 800
            // characters of Findings.
            // The typed sentence survives a failed run: enqueue resolves null
            // exactly when the failure toast fired, and only a real jobId
            // clears the box.
            void reportComposer.refineReport(instr).then((jobId) => {
              if (jobId != null) setMicroInstruction("");
            });
          }}
        />
        </ModuleErrorBoundary>
      </div>
      )}
      {aiFinalizeGate === "pending" ? (
        <div className="fixed bottom-14 left-1/2 z-50 w-[min(520px,calc(100vw-2rem))] -translate-x-1/2 rounded-md border border-amber-300 bg-amber-50 p-3 text-[11px] shadow-xl" data-testid="ai-finalize-gate">
          <p className="font-semibold text-amber-950">AI suggestions remain unreviewed.</p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            <Button type="button" size="sm" className="h-7 text-[10px]" onClick={() => { openReportingTools("ai"); reportComposer.setReviewOpen(true); }}>
              Review in Reporting Tools
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 text-[10px]"
              onClick={() => {
                void (async () => {
                  await reportComposer.rejectAllPending();
                  aiFinalizeBypassRef.current = true;
                  setAiFinalizeGate("idle");
                  void finalizeReport();
                })();
              }}
            >
              Reject remaining and continue
            </Button>
            <Button type="button" size="sm" variant="ghost" className="h-7 text-[10px]" onClick={() => setAiFinalizeGate("idle")}>
              Cancel finalize
            </Button>
          </div>
        </div>
      ) : null}
      <ZaiCommandPalette
        // U23 — always wired: runPrintLikeFinal routes a signed report to the
        // frozen artifact itself, so the palette entry no longer disappears
        // after signing.
        onPrintReport={() => void handlePrintLikeFinal()}
        onFinalize={() => void finalizeReport()}
        // A-03 — the palette's Navigate commands run the workspace dispatcher, exactly
        // like ⌃↵ / N / Ctrl+Shift+P do, so a palette click and a keystroke cannot put
        // the workspace into two different study states.
        onNextStudy={() => _commandDispatcher?.next?.()}
        onParkStudy={() => _commandDispatcher?.park?.()}
        // U13/U14 — Previous/Save/Verify/Refresh join the palette through the
        // same dispatcher the keyboard uses (save and verify are async; the
        // dispatcher fires them without blocking, matching ⌃S/⌃↵ behavior).
        onPreviousStudy={() => _commandDispatcher?.previous?.()}
        onSaveDraft={() => void saveDraft()}
        onVerify={() => _commandDispatcher?.verify?.()}
        onRefreshQueue={() => _commandDispatcher?.refresh?.()}
      />
      <LinkStudyDialog
        open={linkStudyOpen}
        onOpenChange={setLinkStudyOpen}
        currentStudyId={studyId ?? null}
        currentPatientId={
          workflow.currentRow?.patientId
          ?? worklistDetailQ.data?.patientId
          ?? null
        }
        queue={workflow.fullQueue ?? []}
        linkedStudyId={linkedStudy?.studyId ?? null}
        onUnlink={() => useWorkspace.getState().clearLinkedStudy()}
        onSelect={(row) => {
          if (!studyId) return;
          const primary = findingsSectionFromStudy({
            studyId,
            modality: workflow.currentRow?.modality,
            studyDescription: workflow.currentRow?.studyDescription,
            region: studySetup.matchedStudyRegion,
            accessionNumber: workflow.currentRow?.accessionNumber,
            studyInstanceUID: workflow.currentRow?.studyInstanceUID,
          });
          const linked = findingsSectionFromStudy({
            studyId: row.id,
            modality: row.modality,
            studyDescription: row.studyDescription,
            accessionNumber: row.accessionNumber,
            studyInstanceUID: row.studyInstanceUID,
          });
          useWorkspace.getState().setLinkedStudies(primary, linked);
          toast({ title: "Study linked", description: `${primary.title} and ${linked.title} share this report.` });
        }}
      />
      {/* The doctor's own press for the arrival that has no bill to link. The route
          re-checks his role and recomputes the evidence; this only writes the row's
          patient and re-reads what the screen shows about it. */}
      <AttachPatientDialog
        open={attachPatientOpen}
        onOpenChange={setAttachPatientOpen}
        worklistId={studyId ?? null}
        onAttached={({ overridden }) => {
          void worklistDetailQ.refetch();
          _commandDispatcher?.refresh?.();
          toast({
            title: overridden ? "Patient attached, with the reason you wrote" : "Patient attached",
            description:
              "This arrival now names a CARE patient, so it can be signed. Nothing was signed, sent or "
              + "printed by that press, and your draft is unchanged.",
          });
        }}
      />
      <FinalizeSignDialog
        open={finalizeFlow.open}
        input={finalizeFlow.input}
        onResolve={finalizeFlow.resolve}
        onCancel={finalizeFlow.cancel}
      />
      {/* The interrupt card is the critical-result COMMUNICATION workflow's
          popup. store.recomputeCopilot is the only producer of a
          kind:"interrupt" notification and already refuses to push one when
          ff_radiology_critical_result_comms is off; this gate also covers a
          card that was on screen when an admin turned the flag off. */}
      {criticalCommsEnabled() && <InterruptChannelCard />}

      {studyLocalEdit && (
        <StudyLocalFindingEditDialog
          finding={studyLocalEdit}
          initial={studyTextOverridesRef.current.get(studyLocalEdit.id) ?? null}
          onApply={applyStudyLocalEdit}
          onCancel={() => setStudyLocalEdit(null)}
        />
      )}
      <MergePreviewDialog />
      <ConfirmOverwriteDialog />
      <SaveAsFormatDialog />
      <MacroEditorDialog />
      <MacroPromptPopover />
      <ReportingShortcutHelp open={shortcutHelpOpen} onClose={() => setShortcutHelpOpen(false)} />
      {studySetup.structuredDialog && (
        <StructuredFindingDialog
          finding={studySetup.structuredDialog.finding}
          initialValues={studySetup.structuredDialogInitial(studySetup.structuredDialog)}
          editing={studySetup.structuredDialog.editing}
          onApply={(values) => studySetup.applyStructuredDialog(values, selectedQuickIds, handleQuickToggle)}
          onRemove={() => studySetup.removeStructuredFinding(studySetup.structuredDialog!.finding, selectedQuickIds, handleQuickToggle)}
          onCancel={() => studySetup.setStructuredDialog(null)}
        />
      )}

      {/* ─── Zero-Click Read Loop completion chip ─── */}
      {(isFinalized || workflow.currentRow?.status === "REPORT_FINAL") && (
        <div className="fixed bottom-16 left-1/2 -translate-x-1/2 z-30 animate-in slide-in-from-bottom-2">
          <div className={`flex items-center gap-2 rounded-full px-4 py-2 text-white shadow-2xl ring-2 ${SIGNATURE_TONE_CLASS[signatureBadge.tone]}`}
            data-testid="report-outcome-badge"
            data-signature-state={signedReport.state}
          >
            <SignatureIcon className="h-4 w-4" />
            <span className="text-sm font-semibold">
              {signatureBadge.label}
            </span>
            {/* The correction path. An "Edit report" button used to sit here; it
                flipped allowEditSigned and the server refused everything it
                promised — the draft write answered REPORT_LOCKED and re-finalize
                returned the existing row untouched — so the radiologist retyped
                the report and signed a document that never changed. This one does
                the thing the server agrees to: it withdraws the signature through
                the audited route in lib/reportSignatureWithdrawal.ts, with the
                reason prefilled and the audit row attributed, and the editors are
                open afterwards because the row really is a draft again.
                `lib/signatureReopen.ts` decides whether the button appears and
                what it says; the wording lives there so it is testable, and the
                clinic's "Lock report after Final sign-off" switch withholds it. */}
            <span
              className="ml-1 rounded-full bg-white/15 px-2 py-0.5 text-[10px] font-medium text-white/90"
              data-testid="signed-report-lock"
              title={signatureReopen.control.offer
                ? signatureBadge.lockTitle
                : `${signatureBadge.lockTitle} ${signatureReopen.control.note}`}
            >
              {signatureBadge.lock}
            </span>
            {signatureReopen.control.offer && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="signed-report-reopen"
                disabled={signatureReopen.busy}
                title={signatureReopen.control.note}
                onClick={() => void signatureReopen.withdraw()}
                className="h-6 rounded-full border-white/40 bg-white/15 px-2 text-[10px] font-semibold text-white hover:bg-white/25 hover:text-white"
              >
                {signatureReopen.control.label}
              </Button>
            )}
            {readingSession.enabled && !allowEditSigned && (
              <><span className="text-[10px] opacity-80">· auto-advancing...</span>
              <ChevronRight className="h-4 w-4 animate-pulse" /></>
            )}
          </div>
        </div>
      )}

      {/* ─── Fatigue-aware session view ─── */}
      {showFatigue && (
        <div className="fixed bottom-16 right-4 z-30 w-72 animate-in slide-in-from-bottom-2">
          <div className="rounded-xl border border-sky-300 bg-sky-50 p-3 shadow-xl">
            <div className="flex items-start gap-2">
              <Clock className="h-4 w-4 text-sky-600 mt-0.5" />
              <div className="flex-1">
                <div className="text-sm font-semibold text-sky-800">Reading session: {Math.floor(sessionMin / 60)}h {sessionMin % 60}min</div>
                <div className="text-[11px] text-sky-700 mt-0.5">You've been signing for 90 min. Consider the 20-20-20 rule.</div>
                <div className="mt-2 flex gap-1.5">
                  <Button size="sm" className="h-6 text-[10px] bg-sky-600 hover:bg-sky-700" onClick={() => useWorkspace.getState().dismissFatigueCard()}>
                    <Sparkles className="h-2.5 w-2.5 mr-1" /> Break
                  </Button>
                  <Button size="sm" variant="outline" className="h-6 text-[10px] border-sky-300 text-sky-700" onClick={() => useWorkspace.getState().dismissFatigueCard()}>
                    Dismiss
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ─── Draft restore banner ─── */}
      {draftBackup.restoreAvailable && shouldOfferBackupRestore(
        draftBackup.peek(),
        existingDraft?.updatedAt ?? null,
        {
          clinicalHistory: clinicalHistoryText,
          rawFindings: findingsText,
          impression: impressionText,
          recommendation: recommendationText,
          // The server draft's structured cards (JSON string column) — so a
          // backup whose only difference is card edits still offers a restore.
          findingsSections: existingDraft?.findingsSections ?? null,
        },
      ) && (
        <div className="fixed top-4 right-4 z-30 w-80 rounded-lg border border-amber-300 bg-amber-50 p-3 shadow-xl">
          <div className="text-xs font-semibold text-amber-800">
            {contentLocked ? "Local backup for a signed report" : "Unsaved draft found"}
          </div>
          <div className="text-[10px] text-amber-700 mt-1">
            {contentLocked
              ? "This report is signed, so the backup cannot be restored into it. Discard removes it from this workstation."
              : "A local backup is newer than the server draft."}
          </div>
          <div className="flex gap-1.5 mt-2">
            {/* Restore writes through setEditorContent, which the signed-report
                boundary exempts because it is also how a signed report's own text
                reaches the editor on open — so no refusal would fire here, for a
                report signed in this session or in another one. The banner still
                shows when locked: useStudyFinalize clears the backup after
                signing, but a report signed on another workstation never runs
                that, and Discard is the only path left that removes it.

                The second argument is the report's recorded authorship, read here
                before the write: without it every restored sentence — including
                one CARE knows came from the model — is stamped as typed by a
                person. `aiAttributionRestore` decides which sentences may carry
                that mark, and the store re-checks the study itself.

                Structured cards ride along on the same click: prose alone
                would restore half the report and silently drop every card edit
                the backup captured. */}
            {!contentLocked && (
              <Button size="sm" className="h-6 text-[10px]" onClick={() => { const r = draftBackup.peek(); if (r) { useWorkspace.getState().setEditorContent({ findings: r.rawFindings ?? "", impression: normalizeImpressionLines(r.impression).join("\n"), recommendation: r.recommendation ?? "", technique: r.technique ?? "", clinicalHistory: r.clinicalHistory ?? "" }, restoreProvenanceForContext({ studyId: studyId ?? null, hydratedStudyId: draftHydratedStudyId, patientId: workflow.currentRow?.patientId ?? null, draftId: draftId ?? null }, useWorkspace.getState().fieldProvenance)); if (r.findingsSections) { setFindingsMap(r.findingsSections); setUseStructured(r.useStructured ?? true); } } }}>Restore</Button>
            )}
            <Button size="sm" variant="ghost" className="h-6 text-[10px]" onClick={() => draftBackup.discard()}>Discard</Button>
          </div>
        </div>
      )}

      {/* ─── PCPNDT Form F (in-flow finalize step) ─── */}
      <AlertDialog open={formFFinalizeOpen} onOpenChange={(open) => {
        setFormFFinalizeOpen(open);
        if (!open) formFContinueFinalizeRef.current = false;
      }}>
        <AlertDialogContent className="max-w-lg">
          <AlertDialogHeader>
            <AlertDialogTitle>PCPNDT Form F</AlertDialogTitle>
            <AlertDialogDescription>
              Complete Form F for this obstetric ultrasound, then continue finalize. Cancel keeps your report work.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {workflow.currentRow?.patientId != null && (
            <PcpndtFormFFinalizeStep
              prefill={{
                patientId: Number(workflow.currentRow.patientId),
                patientName: workflow.currentRow.patientName ?? canonicalDemography?.patientName ?? "Patient",
                age: canonicalDemography?.age != null ? String(canonicalDemography.age) : "",
                address: (workflow.currentRow as { patientAddress?: string }).patientAddress ?? "",
                husbandFatherName: "",
                centreName: (clinicSettings as { name?: string } | undefined)?.name,
                registrationNo: (clinicSettings as { pcpndtRegistrationNo?: string } | undefined)?.pcpndtRegistrationNo,
                doctorName: sessionFresh?.user?.name ?? session?.user?.name ?? "",
                procedure: workflow.currentRow.studyDescription ?? "Obstetric Ultrasound",
                // Stage 1A: prefill default only — the CARE business date, never
                // the workstation clock. A date already carried by the study
                // arrives through `prefill` above and wins over this.
                procedureDate: getClinicDateIst() ?? "",
                referredBy: canonicalDemography.referringDoctor || (workflow.currentRow as { referringDoctor?: string }).referringDoctor || "Self",
                fetalUsgStudyId: Number(workflow.currentRow.id),
              }}
              missing={pcpndtMissing}
              onCancel={() => {
                formFContinueFinalizeRef.current = false;
                setFormFFinalizeOpen(false);
              }}
              onSaved={async () => {
                await qc.invalidateQueries({ queryKey: ["pcpndt-compliance", workflow.currentRow?.patientId] });
                // Re-fetch to confirm compliant before continuing
                try {
                  const fresh = await api.get<{ compliant?: boolean }>(`/api/patient-reports/pcpndt-compliance/${workflow.currentRow!.patientId}`);
                  if (fresh?.compliant !== true) {
                    toast({ title: "Form F saved but still incomplete", description: "Review required fields, then try finalize again.", variant: "destructive" });
                    return;
                  }
                } catch {
                  toast({ title: "Could not verify Form F", description: "Finalize will not proceed until compliance is confirmed.", variant: "destructive" });
                  return;
                }
                formFContinueFinalizeRef.current = true;
                setFormFFinalizeOpen(false);
                void finalizeReport();
              }}
            />
          )}
        </AlertDialogContent>
      </AlertDialog>

      {/* ─── Confirm: Replace Impression ─── */}
      <AlertDialog open={confirmImpressionReplace} onOpenChange={setConfirmImpressionReplace}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Replace impression?</AlertDialogTitle>
            <AlertDialogDescription>The current impression text will be replaced with a summary generated from your findings.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={confirmedReplaceImpression}>Replace</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* ─── Confirm: Verify / Countersign ─── */}
      <AlertDialog open={confirmVerify} onOpenChange={setConfirmVerify}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Verify (countersign) report?</AlertDialogTitle>
            <AlertDialogDescription>This records you as the verifying radiologist: {sessionFresh?.user?.name ?? "current user"}.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirmedVerifyReport()}>Verify</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* ─── Critical-finding communication nudge at Print ─── */}
      {/* The nudge state is only ever set under the comms flag (see
          useWorkspaceExportShare), so the dialog cannot appear for a centre
          running without the workflow; the flag read here keeps that a property
          of the render rather than of the setter. */}
      {criticalCommsEnabled() && printCriticalNudge && (
        <AlertDialog
          open
          onOpenChange={(o) => { if (!o) setPrintCriticalNudge(null); }}
        >
          <AlertDialogContent data-testid="print-critical-nudge">
            <AlertDialogHeader>
              <AlertDialogTitle>Critical finding not yet communicated</AlertDialogTitle>
              <AlertDialogDescription>
                This report describes {printCriticalNudge.labels.join(", ")}. The communication checklist does not
                record a call to the referring clinician
                {printCriticalNudge.elapsedMinutes != null
                  ? ` — ${printCriticalNudge.elapsedMinutes} min of the ${printCriticalNudge.slaMinutes} min critical SLA have elapsed`
                  : ""}
                . Printing is not blocked; communicating before (or while) printing is the safe order.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter className="flex-col sm:flex-row gap-2">
              <AlertDialogCancel onClick={() => setPrintCriticalNudge(null)}>Communicate first</AlertDialogCancel>
              <AlertDialogAction
                data-testid="print-critical-nudge-print-anyway"
                onClick={() => void confirmedPrintLikeFinal()}
              >
                Print anyway
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}

      {/* ─── Unified leave: Save & leave / Discard / Stay ─── */}
      <AlertDialog
        open={leaveDialogOpen}
        onOpenChange={(open) => {
          if (!open && leaveResolverRef.current) {
            resolveLeaveChoice("stay");
          } else {
            setLeaveDialogOpen(open);
          }
        }}
      >
        <AlertDialogContent data-testid="leave-dirty-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Unsaved changes</AlertDialogTitle>
            <AlertDialogDescription>
              {leavePromptReasonRef.current}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="flex-col sm:flex-row gap-2">
            <AlertDialogCancel onClick={() => resolveLeaveChoice("stay")}>
              Stay
            </AlertDialogCancel>
            <Button
              type="button"
              variant="outline"
              onClick={() => resolveLeaveChoice("discard")}
              data-testid="leave-discard"
            >
              Discard
            </Button>
            <AlertDialogAction
              onClick={() => resolveLeaveChoice("save_and_leave")}
              data-testid="leave-save"
            >
              Save & leave
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
