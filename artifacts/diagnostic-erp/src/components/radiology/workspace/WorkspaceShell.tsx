/**
 * WorkspaceShell — ResizablePanelGroup tree + chrome (Phase 4).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
// @ts-nocheck — Phase 4 vm bag; types live in clinical UI hook.
import { useEffect, useRef, useState } from "react";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { PREVIEW_STRIP_PCT, REPORTING_TOOLS_MAX_PCT, shouldStackReportingTools, readPreviewPrefs } from "@/lib/reportPreviewPrefs";
import { mountReportPct } from "@/lib/workspaceLayoutPrefs";
import type { RadiologyWorkspaceVm } from "./types";
import { WorkspaceTopBar } from "./WorkspaceTopBar";
import { WorklistPanel } from "./WorklistPanel";
import { ViewerColumn } from "./ViewerColumn";
import { ReportCanvas } from "./ReportCanvas";
import { ReportingToolsRail } from "./ReportingToolsRail";
import { ReportLivePreviewColumn } from "./ReportLivePreviewColumn";
import { WorkspaceFooter } from "./WorkspaceFooter";

export function WorkspaceShell({ vm }: { vm: RadiologyWorkspaceVm }) {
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

  /** The Findings/Impression editor's own element. The live preview column measures it
   *  and folds itself away before it can squeeze the editors — this shell owns the
   *  layout, so it is the only place that can hand the same element to both columns. */
  const editorColumnRef = useRef<HTMLDivElement>(null);

  /** Where he left the live preview, read once at mount so the two columns' default
   *  sizes sum to 100: a group whose defaults do not is re-normalised, and the width he
   *  persisted would silently change on every reload. Writing it back is the preview
   *  column's job. */
  const [previewPrefs] = useState(() => readPreviewPrefs());
  const editorGroupRef = useRef<HTMLDivElement>(null);
  const [stackTools, setStackTools] = useState(true);
  const toolsSizesRef = useRef({
    horizontal: Math.min(REPORTING_TOOLS_MAX_PCT, Math.max(22, layoutPrefs.byMode[layoutMode].right)),
    stacked: 36,
  });
  const appliedStackToolsRef = useRef(stackTools);
  const toolsRestorePendingRef = useRef(false);
  const rememberToolsSize = (size: number) => {
    // Constraint clamping during a direction change is not a new splitter choice.
    if (appliedStackToolsRef.current !== stackTools || toolsRestorePendingRef.current || size <= 3) return;
    toolsSizesRef.current[stackTools ? "stacked" : "horizontal"] = size;
  };

  useEffect(() => {
    if (appliedStackToolsRef.current !== stackTools) {
      toolsRestorePendingRef.current = true;
      appliedStackToolsRef.current = stackTools;
    }
    // Child layout effects have now applied direction and minSize. Never expand a
    // collapsed rail to restore it; keep the restoration pending until it opens.
    const panel = rightPanelRef.current;
    if (!toolsRestorePendingRef.current || !panel || panel.isCollapsed()) return;
    panel.resize(toolsSizesRef.current[stackTools ? "stacked" : "horizontal"]);
    toolsRestorePendingRef.current = false;
  }, [stackTools, rightCollapsed, rightPanelRef]);

  useEffect(() => {
    const group = editorGroupRef.current;
    if (!group) return;
    const measure = () => {
      if (group.clientWidth <= 0) return;
      setStackTools(shouldStackReportingTools(group.clientWidth));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(group);
    return () => observer.disconnect();
  }, []);

  return (
    // #1168 bright composer — a more luminous ambient wash: emerald into sky
    // at the top-left corner, falling to the token background, so the
    // workspace opens bright instead of grey.
    <div className="flex h-screen flex-col bg-gradient-to-br from-emerald-100/50 via-emerald-50/30 to-background dark:from-emerald-950/30 dark:via-transparent overflow-hidden">
      <WorkspaceTopBar vm={vm} />
      <div className="flex-1 min-h-0">
        <ResizablePanelGroup
          direction="horizontal"
          onLayout={handleOuterPanelLayout}
        >
          <WorklistPanel vm={vm} />
          <ViewerColumn vm={vm} />
          <ResizablePanel
            ref={reportPanelRef}
            id="workspace-report"
            order={3}
            // Mount size: the SAVED reportPct (mountReportPct — viewerFocus used
            // to hardcode 32 here, which the first library layout event then
            // persisted back over a splitter drag and over the Image Focus
            // preset). Keep the sizes in step with DEFAULT_MODE_STATE and
            // LAYOUT_RATIO_TARGETS.
            defaultSize={mountReportPct(layoutPrefs, layoutMode, {
              isMobile,
              showEmbeddedViewer,
            })}
            minSize={isMobile ? 8 : 28}
          >
            {/* OWNER DECISION 2026-11-01 — viewer left, editors middle, the live
                rendered report right. It used to be a pane under the editors inside the
                report accordion, where it was invisible unless that section was open and
                it pushed the Impression editor below the fold.

                The preview is a sibling of the editor column here, not a third panel of
                the `ReportCanvas | ReportingToolsRail` group below: measured with it in
                that group, mounting a child re-normalised the group's percentages, the
                Quick Select rail jumped to its `minSize` and the preview folded to its
                strip. Wrapped in a panel of its own, every percentage the rail and the
                pane-focus machinery already speak keeps meaning what it meant. */}
            <ResizablePanelGroup direction="horizontal" className="h-full">
              <ResizablePanel
                id="workspace-editors"
                defaultSize={previewPrefs.open ? 100 - previewPrefs.widthPct : 100 - PREVIEW_STRIP_PCT}
                minSize={40}
              >
                <div ref={editorGroupRef} className="h-full min-h-0" data-testid="report-editor-tools" data-stacked={stackTools}>
                  <ResizablePanelGroup direction={stackTools ? "vertical" : "horizontal"}>
                    <ReportCanvas vm={vm} editorColumnRef={editorColumnRef} />
                    <ReportingToolsRail vm={vm} stacked={stackTools} onResize={rememberToolsSize} />
                  </ResizablePanelGroup>
                </div>
              </ResizablePanel>
              <ResizableHandle withHandle data-testid="live-preview-resize" />
              <ReportLivePreviewColumn vm={vm} editorColumnRef={editorColumnRef} editorGroupRef={editorGroupRef} toolsSizesRef={toolsSizesRef} />
            </ResizablePanelGroup>
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>
      <WorkspaceFooter vm={vm} />
    </div>
  );
}
