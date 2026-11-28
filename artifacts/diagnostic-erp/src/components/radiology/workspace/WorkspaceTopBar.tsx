/**
 * WorkspaceTopBar — Phase 4 JSX extraction (behavior unchanged).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
// @ts-nocheck — Phase 4 vm bag; domain types live in clinical UI hook.
import type { RadiologyWorkspaceVm } from "./types";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
} from "@/components/ui/dropdown-menu";
import { api } from "@/lib/fetchApi";
import VoiceCommandBar from "@/components/radiology/VoiceCommandBar";
import SmartDictationPanel from "@/components/radiology/SmartDictationPanel";
import { Input } from "@/components/ui/input";
import { useWorkspace, formatSignOff, lookupProfile, EMPTY_FIELD_PROVENANCE, type WorkspaceStore } from "@/lib/zai-workspace/store";
import type { Study, MeasurementRow, PriorStudy } from "@/lib/zai-workspace/types";
import {
  REPORT_SECTIONS,
  countAssisted,
  nextActiveSection,
  nextFindingsTool,
  sectionStatuses,
  summarizeDemography,
  summarizeFieldText,
  summarizeFindings,
  summarizeImpression,
  summarizeRecommendation,
  summarizeRefDoctor,
  summarizeRegion,
  summarizeReport,
  summarizeTechnique,
  type FindingsToolId,
  type ReportSectionId,
} from "@/lib/reportSectionAccordion";
import {
  canForceReleaseStudyLock,
  canTrialEditSignedReport,
  defaultReadingQueueDatePreset,
  visibleTabRefetchInterval,
} from "@/lib/workspaceGuards";
import {
  defaultModeState,
  resolveLayoutRatioPreset,
  type LayoutRatioPreset,
} from "@/lib/workspaceLayoutPrefs";
import { canPrintLikeFinal } from "@/components/radiology/ReportExportPanel";
import { CriticalSlaTimer } from "@/components/radiology/zai-workspace/critical-sla-timer";
import { criticalCommsEnabled } from "@/lib/criticalResultCommsFlag";
import {
  Lock, AlertTriangle, ChevronLeft, ChevronRight, ChevronDown, Pause, Clock, Sparkles, ShieldCheck,
  Brain, Activity, Zap, Share2, Eye, PanelLeftClose, PanelLeftOpen,
  PanelRightClose, PanelRightOpen,
  CheckCircle2, Save, Printer, RefreshCw,
  Maximize2, Columns2, Monitor, FileText, Archive, Keyboard, AppWindow, MessageCircle, Hospital,
  Trash2, MonitorPlay, Plus, Undo2, Link2, MoreHorizontal, RotateCcw, UserPlus,
} from "lucide-react";
import { canAttachPatientRole } from "@/lib/attachPatient";


export function WorkspaceTopBar({ vm }: { vm: RadiologyWorkspaceVm }) {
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
    applyLayoutRatioPreset,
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
    linkedReportId,
    linkedReportIdRef,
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
    resetToCalmLayout,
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
    setComposerAiMode,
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
    setAttachPatientOpen,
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
    setStagedAiProposals,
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
    smartDictation,
    smartDictationEligible,
    smartDictationOpen,
    setSmartDictationOpen,
    smartDictationRegion,
    draftDictatedReportWithAi,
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

  /** Which one-click ratio the panels currently match. Derived, never stored:
   *  all three buttons share the `split` mode and differ only by the viewer
   *  share they leave behind, so this is one read of the same field
   *  `mountViewerPct` sizes the panel from — the highlight cannot drift from
   *  the geometry, and a dragged width lights the preset it is closest to. */
  const activeRatioPreset = resolveLayoutRatioPreset(
    layoutMode,
    layoutPrefs.byMode[layoutMode] ?? defaultModeState(layoutMode),
  );

  return (
    <>
      {/* ─── Top chrome ─── */}
      {/* ─── Top chrome — CALM LAYOUT 2026-11-16 ───
          Three clusters left to right: identity/status (what am I reporting
          on, is it saved), clinical actions (navigate, dictate, save), and
          layout controls (modes, panels). Document-delivery and workstation
          actions (Print, Share, Hope, Teaching, Park, Voice, palette, Link
          Study, Verify) moved into the overflow menu — they stay reachable
          and keyboard-navigable without owning bar width on a laptop.

          The header wraps instead of clipping: measured at 1366 the header box
          is 1158px (the app nav owns 208px) while its content scrolled to
          1186px at rest and 1564-1612px while dictating, and a clipped control
          is still clickable — focusing it scrolls the overflow-hidden shell and
          pans the whole workspace sideways. So one row from ~1712px of column
          width, a second row for the layout controls on a laptop. The identity
          cluster is `min-w-0 flex-1` and the layout cluster `shrink-0`; the
          clinical-actions cluster is neither — it has to wrap on its own too
          (see `clinical-actions-cluster` below), because its content alone was
          1169.59px against that same 1158px box. Nothing is ever off-screen, and
          nothing is hidden. */}
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1.5 xl:gap-x-3 border-b border-emerald-200/60 px-3 xl:px-4 py-2.5 bg-gradient-to-r from-emerald-50/80 via-card to-card shadow-sm">
        <div className="flex items-center gap-2 shrink-0">
          <div className="flex h-7 w-7 items-center justify-center rounded-md bg-gradient-to-br from-emerald-400 via-emerald-500 to-emerald-700 shadow-md shadow-emerald-500/30 ring-1 ring-emerald-300/50">
            <Brain className="h-4 w-4 text-white" />
          </div>
          <div className="hidden 2xl:block">
            <div className="text-xs font-bold leading-none bg-gradient-to-r from-emerald-700 to-emerald-600 bg-clip-text text-transparent">Z.ai RadReporting</div>
            <div className="text-[9px] text-emerald-600/70 leading-none mt-0.5 font-medium">World's best reporting workspace</div>
          </div>
        </div>
        <div className="h-5 w-px bg-border mx-0.5 shrink-0" />
        {study && (
          <div className="flex items-center gap-2 min-w-0 flex-1" data-testid="study-identity-cluster">
            <span className="rounded px-1.5 py-0.5 text-[10px] font-bold text-white shrink-0"
              style={{ background: study.modality === "MR" ? "oklch(0.55 0.18 280)" : study.modality === "CT" ? "oklch(0.55 0.18 220)" : study.modality === "US" ? "oklch(0.6 0.15 180)" : "oklch(0.6 0.12 60)" }}>
              {study.modality}
            </span>
            <span className="text-xs font-semibold truncate">{studyNameForExport}</span>
            {studySetup.activeProtocol && (
              <Badge variant="outline" className="text-[9px] shrink-0 hidden xl:inline-flex" title="Auto-selected protocol from DICOM">
                {studySetup.activeProtocol.name}
              </Badge>
            )}
            {studySetup.studyRegions.length > 0 && (
              <span className="text-[9px] text-muted-foreground shrink-0 hidden xl:inline" title="Selected study regions">
                · {studySetup.studyRegions.join(" + ")}
              </span>
            )}
            <span className="text-[10px] text-muted-foreground truncate">
              · {canonicalDemography.patientName || study.patient?.name || "Unknown"}
              {canonicalDemography.age
                ? ` (${canonicalDemography.age}${canonicalDemography.sex ? `/${canonicalDemography.sex}` : ""})`
                : canonicalDemography.sex
                  ? ` (${canonicalDemography.sex})`
                  : ""}
            </span>
            {isDirty && (
              <Badge variant="outline" className="text-[9px] bg-amber-50 text-amber-800 border-amber-200 shrink-0" data-testid="dirty-badge">
                Unsaved
              </Badge>
            )}
            {lastSavedAt && !isDirty && (
              <span className="text-[9px] text-muted-foreground shrink-0" title={lastSavedAt.toLocaleString()}>
                Saved {lastSavedAt.toLocaleTimeString()}
              </span>
            )}
            {findingsPct > 0 && (
              <span className={`text-[9px] font-mono px-1 rounded shrink-0 ${findingsPct >= 80 ? "bg-emerald-100 text-emerald-700" : "bg-muted text-muted-foreground"}`}
                title="Findings completion (preload fires at 80%)">{findingsPct}%</span>
            )}
            {/* Report flow progress dots — Technique → Findings → Impression → Recommendation */}
            {(techniqueText.trim() || findingsText.trim() || impressionText.trim() || recommendationText.trim()) && (
              <div className="flex items-center gap-0.5 shrink-0" title="Report section progress">
                {([['T', techniqueText], ['F', findingsText], ['I', impressionText], ['R', recommendationText]] as const).map(([l, v], i) => (
                  <span key={l} className={`w-1.5 h-1.5 rounded-full ${v.trim() ? "bg-emerald-500" : "bg-muted-foreground/25"}`} title={`${l === 'T' ? 'Technique' : l === 'F' ? 'Findings' : l === 'I' ? 'Impression' : 'Recommendation'}${v.trim() ? ' ✓' : ' —'}`} />
                ))}
              </div>
            )}
          </div>
        )}
        <div className="h-5 w-px bg-border mx-0.5 shrink-0" />
        {/* Clinical actions — navigation, dictation, voice, save */}
        <div className="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full" data-testid="clinical-actions-cluster">
          <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={goPrevStudy} title="Previous (history)">
            <ChevronLeft className="h-3.5 w-3.5 mr-0.5" /> Prev
          </Button>
          <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={goNextStudy} title="Next study">
            Next <ChevronRight className="h-3.5 w-3.5 ml-0.5" />
          </Button>
        <div className="flex items-center gap-1.5 shrink-0 mx-1" data-testid="compact-patient-picker">
          <Input
            value={patientJumpFilter}
            onChange={(e) => setPatientJumpFilter(e.target.value)}
            placeholder="Search patient…"
            aria-label="Search patient"
            className="h-7 w-36 text-[10px] px-2"
            data-testid="queue-patient-filter"
          />
          {/* F-37 (audit): the select used to be permanently value="" — it
              worked as a menu but never showed state, and every jump
              re-rendered back to the placeholder. Show the active study when
              it is in the jumpable queue; otherwise the placeholder keeps its
              current-patient fallback for out-of-queue studies. */}
          <select
            className="h-7 min-w-[9rem] max-w-[16rem] text-[10px] border rounded-md px-1.5 bg-background"
            value={
              studyId != null && jumpQueue.some((s: Study) => String(s.id) === String(studyId))
                ? String(studyId)
                : ""
            }
            data-testid="queue-jump"
            aria-label="Select patient"
            onChange={(e) => {
              const id = e.target.value;
              if (id) openStudyGuarded(id);
              setPatientJumpFilter("");
            }}
          >
            <option value="">
              {study?.patient?.name
                ? `${study.patient.name.slice(0, 28)}${study.patient.name.length > 28 ? "…" : ""}`
                : `Patients (${jumpQueue.length})`}
            </option>
            {jumpQueue.map((s: Study) => (
              <option key={s.id} value={s.id}>
                {s.patient?.name ?? "Unknown"} · {s.modality} · {s.accession}
              </option>
            ))}
          </select>
        </div>
          {/* Smart Dictation — six MRI examinations only (Task 15 Part E) */}
          {smartDictationEligible && (
            <Button
              size="sm"
              variant="outline"
              className="h-7 px-2 text-[11px] gap-1 shrink-0"
              data-testid="smart-dictation-launch"
              onClick={() => setSmartDictationOpen(true)}
              title={`Smart Dictation (${smartDictationRegion ?? ""}) — dictate multiple findings, one consolidated preview, apply everything, then correct conversationally`}
            >
              <Sparkles size={12} className="text-violet-500" />
              Smart Dictation
              {smartDictation.pendingCount > 0 && (
                <span className="ml-0.5 rounded-full bg-violet-100 text-violet-700 px-1.5 text-[9px] font-semibold" data-testid="smart-dictation-pending-badge">
                  {smartDictation.pendingCount}
                </span>
              )}
            </Button>
          )}
          {smartDictationEligible && (
            <SmartDictationPanel
              vm={smartDictation}
              open={smartDictationOpen}
              onOpenChange={setSmartDictationOpen}
              studyRegion={smartDictationRegion}
              onDraftWithAi={draftDictatedReportWithAi}
              examLabel={workflow.currentRow?.studyDescription ?? worklistDetailQ.data?.studyDescription ?? "MRI"}
              micSupported={voiceSession.enabled && voiceSession.uiState !== "unsupported"}
              micListening={voiceSession.capturing}
              onMicToggle={() => {
                // The panel mic IS the workspace voice session in dictation
                // mode — a completed capture routes into the smart session
                // (the VM routing effect picks it up while the panel is open).
                if (!voiceSession.enabled) return;
                if (voiceSession.mode !== "dictation") voiceSession.setMode("dictation");
                if (voiceSession.dictationTarget !== "findings") {
                  voiceSession.setDictationTarget("findings");
                }
                voiceSession.toggleListening();
              }}
            />
          )}
          {/* Existing VoiceCommandBar */}
          {voiceSession.enabled && (
            <VoiceCommandBar
              voice={voiceSession}
              embedded
              composerPreview={voiceComposer.preview}
              composerComposing={voiceComposer.composing}
              composerError={voiceComposer.error}
              phraseFallbackAvailable={voiceComposer.phraseFallbackAvailable}
              onComposerApply={applyVoiceComposerWithUndo}
              onComposerDiscard={voiceComposer.discardPreview}
              onComposerPhraseFallback={() => void voiceComposer.requestPhraseFallback()}
              onComposerEditRaw={insertRawDictation}
              onAddAsFinding={dictateAddAsFinding}
              onAddAsNote={dictateAddAsNote}
            />
          )}
          {/* Save button */}
          <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => void saveDraft()} disabled={!isOnline}>
            <Save className="h-3.5 w-3.5 mr-1" /> Save
          </Button>
        </div>
        <div className="h-5 w-px bg-border mx-0.5 shrink-0" />
        {/* Layout controls — one-click ratios, then the panel toggles.
            CALM LAYOUT 2026-11-17: the four mode buttons became three ratio
            buttons. What he asks for is "more image" or "more report", not
            "switch to mode split" — so the three are sizes written into the
            split mode's remembered `byMode` pair, which keeps the splitter drag
            memory, the reload behaviour and the Alt+\ of the mode they sit on.
            The modes no ratio can express — hide the viewer, send the images to
            a second monitor, and Viewer+ with its automatic hand-back of the
            width when writing starts — moved one click deeper into the overflow
            menu rather than away. See LAYOUT_RATIO_TARGETS for why the ratio
            buttons deliberately do NOT ride those modes. */}
        <div className="flex items-center gap-1.5 shrink-0" data-testid="layout-controls-cluster">
          <div
            className="flex items-center rounded-md border border-emerald-200 overflow-hidden text-[10px] shadow-sm"
            data-testid="layout-ratio-selector"
            role="group"
            aria-label="Viewer and report width"
          >
            {([
              { preset: "balanced" as LayoutRatioPreset, label: "Balanced", icon: <Columns2 className="h-3 w-3" />, title: "Balanced — about 55% images / 45% report (default)" },
              { preset: "images" as LayoutRatioPreset, label: "Image Focus", icon: <Monitor className="h-3 w-3" />, title: "Image Focus — about 65% images / 35% report" },
              { preset: "report" as LayoutRatioPreset, label: "Report Focus", icon: <FileText className="h-3 w-3" />, title: "Report Focus — about 40% images / 60% report" },
            ]).map((p) => (
              <button
                key={p.preset}
                type="button"
                title={p.title}
                data-testid={`layout-preset-${p.preset}`}
                onClick={() => applyLayoutRatioPreset(p.preset)}
                className={`inline-flex items-center gap-1 px-2 py-1.5 border-r last:border-r-0 border-emerald-200/60 transition-colors ${activeRatioPreset === p.preset ? "bg-gradient-to-b from-emerald-500 to-emerald-600 text-white shadow-sm" : "hover:bg-emerald-50 text-foreground"}`}
                aria-pressed={activeRatioPreset === p.preset}
              >
                {p.icon}{p.label}
              </button>
            ))}
          </div>
          <Button
            size="sm"
            variant="ghost"
            className="h-7 w-7 p-0"
            title={leftCollapsed ? "Expand Reading Queue (Q)" : "Collapse Reading Queue (Q)"}
            aria-label={leftCollapsed ? "Expand Reading Queue" : "Collapse Reading Queue"}
            data-testid="toggle-left-panel"
            onClick={() => (leftCollapsed ? leftPanelRef.current?.expand() : leftPanelRef.current?.collapse())}
          >
            {leftCollapsed ? <PanelLeftOpen className="h-3.5 w-3.5" /> : <PanelLeftClose className="h-3.5 w-3.5" />}
          </Button>
          <Button
            size="sm"
            variant={rightCollapsed ? "outline" : "secondary"}
            className="h-7 px-2 text-xs"
            title={rightCollapsed ? "Open Reporting Tools" : "Close Reporting Tools"}
            data-testid="toggle-right-panel"
            onClick={() => {
              if (rightCollapsed) openReportingTools(reportingToolsTab);
              else rightPanelRef.current?.collapse();
            }}
          >
            {rightCollapsed ? <PanelRightOpen className="mr-1 h-3.5 w-3.5" /> : <PanelRightClose className="mr-1 h-3.5 w-3.5" />}
            Reporting Tools
          </Button>
        </div>
        {/* Overflow — document delivery + workstation actions. Keyboard-navigable
            (Radix menu); every item keeps the testid its top-bar button had. */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="ghost" className="h-7 w-7 p-0" data-testid="topbar-more-actions" title="More report actions" aria-label="More report actions">
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuItem
              data-testid="link-study-button"
              title={linkedStudy ? `Linked: ${linkedStudy.title}` : "Link a second study into this report"}
              onClick={() => setLinkStudyOpen(true)}
            >
              <Link2 className="h-3.5 w-3.5 mr-2" />
              {linkedStudy ? linkedStudy.title : "Link Study"}
            </DropdownMenuItem>
            {/* The other half of the same decision: link the examination the desk
                billed, or name the patient a film arrived with no bill for. Shown
                only to the roles whose press the server accepts, and the route is
                the one that decides — this gate only keeps a refusal out of his way. */}
            {canAttachPatientRole(role) && (
              <DropdownMenuItem
                data-testid="attach-patient-button"
                disabled={!studyId}
                title="This film has no billed study: search the register and attach the patient it belongs to"
                onClick={() => setAttachPatientOpen(true)}
              >
                <UserPlus className="h-3.5 w-3.5 mr-2" />
                Attach Patient
              </DropdownMenuItem>
            )}
            {/* Paper. The same action as the one in Layout / Export — one
                implementation, one route (reportPrintRoute contract pins it). */}
            {canPrintLikeFinal({ onPrintLikeFinal: handlePrintLikeFinal, linkedReportId }) && (
              <DropdownMenuItem
                data-testid="btn-workspace-print"
                onClick={() => void handlePrintLikeFinal()}
                disabled={!isOnline || printingLikeFinal}
                title="Print the report on the final layout — saves it first, no DRAFT watermark"
              >
                {printingLikeFinal ? <RefreshCw className="h-3.5 w-3.5 mr-2 animate-spin" /> : <Printer className="h-3.5 w-3.5 mr-2" />}
                Print
              </DropdownMenuItem>
            )}
            <DropdownMenuItem data-testid="btn-workspace-whatsapp-share" onClick={handleShare} title="Share report PDF via WhatsApp" className="text-emerald-700">
              <MessageCircle className="h-3.5 w-3.5 mr-2" /> Share
            </DropdownMenuItem>
            <DropdownMenuItem
              data-testid="send-report-to-hope"
              title="Send signed report to Hope ERP"
              disabled={!studyId || sendHopeBusy}
              onClick={() => {
                void (async () => {
                  setSendHopeBusy(true);
                  try {
                    const reportId = linkedReportIdRef.current;
                    const r = await api.post<{
                      ok?: boolean;
                      alreadySent?: boolean;
                      error?: string;
                      code?: string;
                    }>("/api/internal/radiology/send-report-to-hope", {
                      reportId: reportId ?? undefined,
                      worklistId: studyId,
                    });
                    if (!r?.ok) {
                      toast({
                        title: "Could not send to Hope",
                        description: r?.error ?? "Link a Hope referral or finalize the report first.",
                        variant: "destructive",
                      });
                      return;
                    }
                    toast({
                      title: r.alreadySent ? "Already on Hope" : "Sent to Hope",
                      description: "Report appears under Hope investigations for this patient.",
                    });
                  } catch (err) {
                    toast({
                      title: "Could not send to Hope",
                      description: err instanceof Error ? err.message : "Unknown error",
                      variant: "destructive",
                    });
                  } finally {
                    setSendHopeBusy(false);
                  }
                })();
              }}
            >
              <Hospital className="h-3.5 w-3.5 mr-2" />
              {sendHopeBusy ? "Sending…" : "Hope"}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={handleSaveTeachingCase}>
              <Eye className="h-3.5 w-3.5 mr-2" /> Teaching
            </DropdownMenuItem>
            {/* Park — F-38 (audit): workstation-local only. The title and the
                toast set expectations: colleagues still see the study pending. */}
            <DropdownMenuItem onClick={() => { if (studyId) { (workflow as any).park(studyId, ""); toast({ title: "Parked on this workstation", description: "Hidden from this workstation's reading queue only — colleagues still see the study as pending.", duration: 6000 }); } }} title="Park (Ctrl+Shift+K) — hides the study in THIS workstation's queue only">
              <Pause className="h-3.5 w-3.5 mr-2" /> Park
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => {
                focusVoiceBar();
                if (voiceSession.enabled) voiceSession.toggleListening();
              }}
              title="Focus Care voice bar / toggle listen (Ctrl+Shift+V)"
            >
              <Brain className="h-3.5 w-3.5 mr-2" /> Voice
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => useWorkspace.getState().toggleCommandPalette()}>
              <Sparkles className="h-3.5 w-3.5 mr-2" /> Command palette
              <span className="ml-auto text-[9px] text-muted-foreground font-mono">⌘K</span>
            </DropdownMenuItem>
            {/* Verify / countersign (legacy) */}
            {canShowVerify && (
              <DropdownMenuItem
                data-testid="verify-report"
                disabled={verifyBusy}
                onClick={() => void handleVerifyReport()}
                title={verifyGate.reason ?? "Countersign / verify"}
                className="text-indigo-800"
              >
                <ShieldCheck className="h-3.5 w-3.5 mr-2" />
                {verifyBusy ? "Verifying…" : "Verify"}
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            {/* The four layout modes, kept reachable because two of them are not
                ratios at all: `reportFocus` hides the embedded viewer completely
                and `dualScreen` moves the images to a second monitor, while
                `viewerFocus` is the mode that folds the queue away and hands the
                width back to the report the moment writing starts — which is the
                opposite promise to the Image Focus ratio button. Picking a mode
                here also re-arms the automatic pane-focus, which a ratio click
                deliberately leaves disarmed. */}
            <DropdownMenuLabel className="px-2 py-1 text-[9px] font-semibold uppercase tracking-wide text-muted-foreground">
              Layout modes
            </DropdownMenuLabel>
            {([
              { mode: "reportFocus" as const, label: "Hide the viewer", icon: <Maximize2 className="h-3.5 w-3.5 mr-2" />, shortcut: "Alt+\\", title: "Report Focus — hide the embedded viewer, report only" },
              { mode: "split" as const, label: "Split", icon: <Columns2 className="h-3.5 w-3.5 mr-2" />, shortcut: null, title: "OHIF / WADO images + editor" },
              { mode: "viewerFocus" as const, label: "Viewer+", icon: <Monitor className="h-3.5 w-3.5 mr-2" />, shortcut: null, title: "Viewer+ — fold the queue for a larger embedded viewer; the report takes the width back when you type" },
              { mode: "dualScreen" as const, label: "Dual screen", icon: <AppWindow className="h-3.5 w-3.5 mr-2" />, shortcut: null, title: "Dual Screen — Open Study popup + full editor" },
            ]).map((m) => (
              <DropdownMenuItem
                key={m.mode}
                data-testid={`layout-mode-${m.mode}`}
                title={m.title}
                className={layoutMode === m.mode ? "font-semibold text-emerald-700" : undefined}
                onClick={() => setLayoutMode(m.mode, { reenableAutoFocus: true })}
              >
                {m.icon}
                {m.label}
                {m.shortcut && <DropdownMenuShortcut>{m.shortcut}</DropdownMenuShortcut>}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            {/* Reset to Calm Layout (P3.18): panel splits, preview fold state and
                the AI-assistant pref go back to defaults; reload re-mounts every
                panel. Customized layouts stay untouched until this is pressed. */}
            <DropdownMenuItem
              data-testid="reset-calm-layout"
              onClick={resetToCalmLayout}
              title="Reset panels, preview and AI assistant to the calm defaults and reload"
            >
              <RotateCcw className="h-3.5 w-3.5 mr-2" />
              Reset to calm layout
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {/* The SLA clock is part of the optional critical-result COMMUNICATION
            workflow. The store already refuses to start it when
            ff_radiology_critical_result_comms is off; this second gate covers
            a clock that was started while the flag was on and is still
            running when an admin turns the flag off mid-session. */}
        {criticalCommsEnabled() && criticalSlaStartedAt && <CriticalSlaTimer />}
        <div className="hidden 2xl:flex items-center gap-1 text-[10px] text-emerald-700/80 px-2 py-1 rounded bg-emerald-50/70 border border-emerald-200/60 shrink-0">
          <Activity className="h-3 w-3" />
          <span className="font-mono">{Math.floor(sessionMin / 60)}h {sessionMin % 60}m</span>
          <span className="text-emerald-400/60">·</span>
          <span className="text-emerald-600 font-semibold">{completedCount} signed</span>
        </div>
      </header>

      {/* ─── Lock status bar ─── */}
      {isLocked && (
        <div className="flex items-center gap-2 px-3 py-1.5 bg-amber-50 border-b border-amber-200 text-xs text-amber-800">
          <Lock className="h-3 w-3" />
          Study locked by {studyLock.ownerName}. Expires {studyLock.expiresAt ? new Date(studyLock.expiresAt).toLocaleTimeString() : "soon"}.
          {canForceReleaseStudyLock(isOwner, role, studyLock.ownerId, myUserId) && (
            <Button size="sm" variant="outline" className="h-5 text-[10px] ml-auto" onClick={() => studyLock.forceRelease(String(studyId))}>
              Force release
            </Button>
          )}
        </div>
      )}
      {lockLost && (
        <div className="flex items-center gap-2 px-3 py-1.5 bg-rose-50 border-b border-rose-200 text-xs text-rose-800">
          <AlertTriangle className="h-3 w-3" />
          Lock lost — connection issue. Your changes may not be saved. <Button size="sm" variant="outline" className="h-5 text-[10px] ml-auto" onClick={() => studyLock.claim()}>Reclaim</Button>
        </div>
      )}
      {/* PCPNDT gate warning */}
      {isObUsg && pcpndtCompliance && !pcpndtCompliance.compliant && (
        <div className="flex items-center gap-2 px-3 py-1.5 bg-amber-50 border-b border-amber-200 text-xs text-amber-950">
          <AlertTriangle className="h-3 w-3" />
          Form F required{pcpndtMissing.length ? `: ${pcpndtMissing.join(", ")}` : ""}. Finalize opens Form F in-flow — Legacy Box remains a fallback.
          <Button size="sm" variant="outline" className="h-5 text-[10px] ml-auto" onClick={() => setFormFFinalizeOpen(true)}>
            Open Form F
          </Button>
        </div>
      )}
      {isObUsg && pcpndtCompliance?.compliant === true && (
        <div className="flex items-center gap-2 px-3 py-1 bg-gradient-to-r from-emerald-50 to-emerald-100/60 border-b border-emerald-200 text-[11px] text-emerald-800 font-medium">
          <ShieldCheck className="h-3 w-3" /> Form F complete
        </div>
      )}


    </>
  );
}
