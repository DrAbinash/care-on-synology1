/**
 * ReportingToolsRail — Phase 4 JSX extraction (behavior unchanged).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
// @ts-nocheck — Phase 4 vm bag; domain types live in clinical UI hook.
import type { RadiologyWorkspaceVm } from "./types";
import { REPORTING_TOOLS_MAX_PCT } from "@/lib/reportPreviewPrefs";
import {
  ResizableHandle, ResizablePanel,
} from "@/components/ui/resizable";
import { Button } from "@/components/ui/button";
import PrintImagePicker from "@/components/radiology/PrintImagePicker";
import ReportImagePicker from "@/components/radiology/ReportImagePicker";
import ReportImagePanel from "@/components/radiology/ReportImagePanel";
import ComparisonPanel from "@/components/radiology/ComparisonPanel";
import FollowUpPanel from "@/components/radiology/FollowUpPanel";
import QuickFindingsPanel, { type QuickFinding } from "@/components/radiology/QuickFindingsPanel";
import {
  StructuredFormatPanel,
  formatHasStructuredFields,
  useDebouncedCallback,
} from "@/components/radiology/StructuredFormatPanel";
import {
  adaptSectionsJson,
  allNormalFindingsMap,
  extractCareStructuredFormatState,
  generateFromValues,
  labeledLinesFromMap,
  planStructuredFindingsUpdate,
  stripExactChunks,
  toDraftFormatState,
  type StructuredValues,
} from "@/lib/structuredFormat";
import PriorComparisonToolbar from "@/components/radiology/PriorComparisonToolbar";
import ViewerMeasurementsBanner from "@/components/radiology/ViewerMeasurementsBanner";
import { isMriLumbarReportingContext } from "@/lib/mriLumbarRegions";
import {
  isMriCervicalReportingContext,
  isMriDorsalReportingContext,
  isMriDorsoLumbarReportingContext,
} from "@/lib/mriSpineCanvasRegions";
import {
  isBrainMeasuresReportingContext,
  isCtBrainReportingContext,
  isMriBrainReportingContext,
  isXrayCervicalReportingContext,
  isXrayChestReportingContext,
  isXrayLsReportingContext,
} from "@/lib/reportingStudyContext";
import { buildLumbarLevelApplyBundle, deriveCanvasNarrativeState, ledgerSeverityContradiction, structuredCanalApContradiction } from "@/lib/mriLumbarLevelState";
import { buildCervicalLevelApplyBundle } from "@/lib/mriCervicalLevelState";
import { buildDorsalLevelApplyBundle } from "@/lib/mriDorsalLevelState";
import { MriLumbarSubMasterPanel } from "@/components/radiology/reporting-canvas/MriLumbarSubMasterPanel";
import { MriDorsalSubMasterPanel } from "@/components/radiology/reporting-canvas/MriDorsalSubMasterPanel";
import { MriDorsoLumbarCanvas } from "@/components/radiology/reporting-canvas/MriDorsoLumbarCanvas";
import { MriDorsoLumbarSubMasterPanel } from "@/components/radiology/reporting-canvas/MriDorsoLumbarSubMasterPanel";
import { DorsoLumbarApCanalMeasurements } from "@/components/radiology/reporting-canvas/DorsoLumbarApCanalMeasurements";
import { SpineScreeningPanel } from "@/components/radiology/reporting-canvas/SpineScreeningPanel";
import {
  AnchorRail,
  BrainMeasuresStrip,
  CoverageCockpit,
  FindingComposer,
  GhostLayer,
  MriBrainCanvas,
  MriLumbarCanvas,
  MriCervicalCanvas,
  MriDorsalCanvas,
  ObservationLedgerPanel,
  SpineApCanalMeasurements,
  XrayChestCanvas,
  XrayCervicalCanvas,
  XrayLsSpineCanvas,
  useFindingComposerDraft,
} from "@/components/radiology/reporting-canvas";
import LegacyBox, { type LegacyBoxTab } from "@/components/radiology/LegacyBox";
import { ReportComposerAssistant } from "@/components/radiology/ReportComposerAssistant";
import { composerIdentityConflict } from "@/lib/pacsMatchIdentity";
import {
  ReportingToolsPanel,
  type QuickInsertSource,
  type ReportingToolsTab,
} from "@/components/radiology/ReportingToolsPanel";
import UsgCompanionPanel from "@/components/radiology/UsgCompanionPanel";
import ObDashboardStrip from "@/components/radiology/ObDashboardStrip";
import FindingsAnatomyChips from "@/components/radiology/FindingsAnatomyChips";
import FindingsAnatomyStrip from "@/components/radiology/FindingsAnatomyStrip";
import { ModuleErrorBoundary } from "@/components/ModuleErrorBoundary";
import { useWorkspace, useWorkspaceSelector, formatSignOff, lookupProfile, EMPTY_FIELD_PROVENANCE, type WorkspaceStore } from "@/lib/zai-workspace/store";
import { CopilotRail } from "@/components/radiology/zai-workspace/copilot-rail";
import { PersonalTemplateRail } from "@/components/radiology/zai-workspace/personal-template-rail";
import { ReportFormatPicker } from "@/components/radiology/zai-workspace/report-format-picker";
import { QuickSelectStrip } from "@/components/radiology/zai-workspace/quick-select-strip";
import { ChocolateBoxMacros } from "@/components/radiology/zai-workspace/chocolate-box-macros";
import { BROWSER_DICOMWEB_BASE } from "@/lib/browserDicomWeb";
import {
  Lock, AlertTriangle, ChevronLeft, ChevronRight, ChevronDown, Pause, Clock, Sparkles, ShieldCheck,
  Brain, Activity, Zap, Share2, Eye, PanelLeftClose, PanelLeftOpen,
  PanelRightClose, PanelRightOpen,
  CheckCircle2, Save,
  Maximize2, Columns2, Monitor, Archive, Keyboard, AppWindow, MessageCircle, Hospital,
  Trash2, MonitorPlay, Plus, Undo2, Link2, ListPlus,
} from "lucide-react";


/**
 * U2 — the snippet-macro vocabulary, visible and editable. Each chip opens the
 * macro editor (openMacroEditor) so a radiologist can create, edit or delete
 * macros from the workspace instead of only consuming the seeded ones.
 */
function SnippetMacroChips() {
  const macros = useWorkspaceSelector((s) => s.snippetMacros ?? []);
  if (macros.length === 0) {
    return <p className="text-[10px] text-muted-foreground">No snippet macros yet — create one above.</p>;
  }
  return (
    <div className="flex flex-wrap gap-1">
      {macros.map((m) => (
        <button
          key={m.id}
          type="button"
          onClick={() => useWorkspace.getState().openMacroEditor(m)}
          title={m.label + (m.custom ? " — click to edit" : " (built-in) — click to view/copy")}
          className="rounded-md border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 font-mono text-[9px] text-emerald-800 hover:bg-emerald-100"
          data-testid={`snippet-macro-chip-${m.trigger}`}
        >
          :{m.trigger}
        </button>
      ))}
    </div>
  );
}


export function ReportingToolsRail({ vm, stacked = false, onResize }: {
  vm: RadiologyWorkspaceVm;
  stacked?: boolean;
  onResize?: (size: number) => void;
}) {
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
    handleQuickToggle,
    handleQuickToggleRef,
    handleRefreshImpressionFromFindings,
    handleSaveTeachingCase,
    handleShare,
    handleStartReport,
    handleUndoLastAbnormal,
    handleUpdateQuickInstance,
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
    quickInstances,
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

  // The four canal AP gates, computed once with the SAME predicates and the SAME
  // full argument set the structured-pane canvases use, so the Measure tab mounts
  // exactly the tables the current examination earns (and never a second copy).
  const canalApGateArgs = {
    modality: workflow.currentRow?.modality,
    region: studySetup.matchedStudyRegion,
    family: studySetup.studyContext?.family,
    spineSegment: studySetup.studyContext?.spineSegment,
    protocolName: studySetup.activeProtocol?.name ?? null,
    studyDescription: workflow.currentRow?.studyDescription ?? null,
  };
  const canalApLumbar = isMriLumbarReportingContext(canalApGateArgs);
  const canalApCervical = isMriCervicalReportingContext(canalApGateArgs);
  const canalApDorsal = isMriDorsalReportingContext(canalApGateArgs);
  const canalApDorsoLumbar = isMriDorsoLumbarReportingContext(canalApGateArgs);
  const canalApAny = canalApLumbar || canalApCervical || canalApDorsal || canalApDorsoLumbar;

  return (
    <>
              <ResizableHandle />
              {/* ONE progressive-disclosure Reporting Tools surface. */}
              <ResizablePanel
                defaultSize={3}
                minSize={stacked ? 36 : 22}
                maxSize={REPORTING_TOOLS_MAX_PCT}
                collapsible
                collapsedSize={3}
                ref={rightPanelRef}
                onResize={onResize}
                onCollapse={() => setRightCollapsed(true)}
                onExpand={() => setRightCollapsed(false)}
              >
                <div className="h-full min-h-0">
                  {rightCollapsed ? (
                    <button
                      type="button"
                      className={`flex h-full w-full items-center justify-center gap-2 text-emerald-600 hover:bg-emerald-50 transition-colors ${stacked ? "px-3" : "flex-col py-3"}`}
                      onClick={() => openReportingTools(reportingToolsTab)}
                      title="Open Reporting Tools"
                      data-testid="right-panel-expand"
                    >
                      <PanelRightOpen className="h-4 w-4" />
                      <span className="text-[9px] font-semibold tracking-wider uppercase text-emerald-700" style={{ writingMode: stacked ? "horizontal-tb" : "vertical-rl" }}>
                        Tools
                      </span>
                    </button>
                  ) : (
                    <ReportingToolsPanel
                      activeTab={reportingToolsTab}
                      onTabChange={setReportingToolsTab}
                      quickSource={quickInsertSource}
                      onQuickSourceChange={setQuickInsertSource}
                      onClose={() => rightPanelRef.current?.collapse()}
                      disabled={contentLocked}
                      tabBadge={{
                        // The AI tab badge: the number of tracked changes still
                        // PENDING, or — for a draft with nothing tracked — 1 while
                        // a READY/STALE_READY job waits with its review closed.
                        // Either way the tab itself says "something waits here".
                        ai: reportComposer.pendingCount > 0
                          ? reportComposer.pendingCount
                          : (reportComposer.job && ["READY", "STALE_READY"].includes(reportComposer.job.status) && !reportComposer.reviewOpen ? 1 : 0),
                      }}
                      panes={{
                        "quick-insert": (
                          <div className="space-y-2" data-testid="quick-insert">
                            {quickInsertSource === "quick-select" ? (
                              <>
                                <FindingsAnatomyChips
                                  findings={catalogQuickFindings}
                                  selectedStudyTabId={studySetup.selectedStudyTabId}
                                  selectedStudyTabName={studySetup.matchedStudyRegion}
                                  activeAnatomy={activeFindingsAnatomy}
                                  onAnatomyChange={setActiveFindingsAnatomy}
                                  disabled={contentLocked}
                                  sticky
                                />
                                {/* The chips select a section; this is the section. It was mounted
                                    only in the canvas's retired inline-assistance block, so the
                                    navigation had nothing to navigate and a level chip like L1-L2
                                    showed the radiologist no finding tile at all. Same catalogue,
                                    same selection, same write path as QuickFindingsPanel below. */}
                                <FindingsAnatomyStrip
                                  findings={catalogQuickFindings}
                                  selectedStudyTabId={studySetup.selectedStudyTabId}
                                  selectedStudyTabName={studySetup.matchedStudyRegion}
                                  activeAnatomy={activeFindingsAnatomy}
                                  selectedIds={selectedQuickIds}
                                  blockedIds={blockedQuickFindingIds}
                                  onToggle={handleQuickToggle}
                                  onFindingClick={(f) => studySetup.handleFindingClick(f, selectedQuickIds, handleQuickToggle)}
                                  disabled={contentLocked}
                                />
                                <QuickSelectStrip
                                  field="findings"
                                  bodyPart={studySetup.matchedStudyRegion}
                                  anatomyFilter={activeFindingsAnatomy}
                                  disabled={contentLocked}
                                  onToggle={handleQuickToggle}
                                  onAfterPick={() => feedbackAfterAbnormalApply()}
                                  onStructuredPick={(b) =>
                                    studySetup.handleFindingClick(b, selectedQuickIds, handleQuickToggle)
                                  }
                                />
                              </>
                            ) : null}
                            {quickInsertSource === "quick-add" ? (
                              <QuickFindingsPanel
                                selectedIds={selectedQuickIds}
                                blockedIds={blockedQuickFindingIds}
                                onToggle={handleQuickToggle}
                                onFindingClick={(f) => studySetup.handleFindingClick(f, selectedQuickIds, handleQuickToggle)}
                                onEditBeforeInsert={handleEditBeforeInsert}
                                side={quickSide}
                                onSideChange={setQuickSide}
                                instances={quickInstances}
                                onUpdateInstance={handleUpdateQuickInstance}
                                disabled={contentLocked}
                                initialStudyHint={studySetup.studyHint || null}
                                selectedRegions={studySetup.studyRegions}
                                onRegionToggle={studySetup.handleRegionToggle}
                                compactRegions
                                isAdmin={isOwner}
                                activeProtocolId={studySetup.activeProtocol?.id ?? null}
                                onProtocolChange={studySetup.requestProtocolChange}
                                onChecklistChange={studySetup.handleChecklistChange}
                                onMeasurement={(template, value) => appendFindings(template.replace(/\{value\}/gi, value).replace(/\{val\}/gi, value))}
                                onInsertNormals={appendFindings}
                                onAcceptLearnedSuggestion={(text) => useWorkspace.getState().mergeField("recommendation", text, "quick-findings")}
                                onFindingsLoaded={(findings) => {
                                  quickFindingTemplatesRef.current = findings;
                                  setComposerQuickFindings(findings);
                                }}
                                externalSearch={qsExternalSearch}
                                selectedStudyTabId={studySetup.selectedStudyTabId}
                                selectedStudyTabName={studySetup.matchedStudyRegion}
                                clinicalHistoryText={clinicalHistoryText}
                              />
                            ) : null}
                            {quickInsertSource === "macros" ? (
                              <>
                                {/* U2 — the snippet-macro editor (openMacroEditor) was
                                    mounted but had ZERO call sites: a radiologist could
                                    use the seeded :trigger macros but never create, edit
                                    or delete one from the workspace. This surface makes
                                    the vocabulary reachable — and lists what exists. */}
                                <div className="rounded-md border border-border bg-muted/30 p-2 space-y-1.5">
                                  <div className="flex items-center justify-between gap-2">
                                    <p className="text-[10px] leading-tight text-muted-foreground">
                                      Text snippets with variables: type a{" "}
                                      <code className="rounded bg-muted px-1">:trigger</code> in Findings / Impression / Recommendation, then fill every field and press Enter.
                                    </p>
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="outline"
                                      className="h-7 shrink-0 text-[10px] gap-1"
                                      onClick={() => useWorkspace.getState().openMacroEditor(null)}
                                      data-testid="manage-snippet-macros"
                                    >
                                      <ListPlus className="h-3 w-3" /> New :macro
                                    </Button>
                                  </div>
                                  <SnippetMacroChips />
                                </div>
                                <ChocolateBoxMacros
                                  setKey={studySetup.chocolateBoxSet.key}
                                  label={studySetup.chocolateBoxSet.label}
                                  disabled={contentLocked}
                                  onInsert={studySetup.applyChocolateTile}
                                  onRemoveBundle={(bundleId) => useWorkspace.getState().removeMacroBundle(bundleId)}
                                />
                              </>
                            ) : null}
                            {quickInsertSource === "snippets" ? (
                              <PersonalTemplateRail
                                collapsed={false}
                                onToggleCollapsed={() => rightPanelRef.current?.collapse()}
                                templates={personalTemplates}
                                onTemplatesChange={setPersonalTemplates}
                                activeTarget={lastClinicalTarget}
                                getFieldText={(target) => target === "findings"
                                  ? useWorkspace.getState().findingsText
                                  : useWorkspace.getState().impressionText}
                                setFieldText={(target, text) => {
                                  useWorkspace.getState().setField(target, text);
                                  focusClinicalEditor(target);
                                }}
                                studyContext={studySetup.studyContext}
                                disabled={contentLocked}
                              />
                            ) : null}
                            {quickInsertSource === "composer" ? (
                              <FindingComposer
                                region={composerRegion}
                                quickFindings={composerQuickFindings.length ? composerQuickFindings : quickFindingTemplatesRef.current}
                                draft={composerDraft}
                                onDraftChange={(d) => {
                                  setComposerDraft(d);
                                  if (!d.editingId) setComposerBanner(null);
                                }}
                                disabled={contentLocked}
                                banner={composerBanner}
                                onApplied={(status) => {
                                  if (status === "applied") {
                                    setComposerBanner(null);
                                    feedbackAfterAbnormalApply();
                                  }
                                  if (status === "pending") {
                                    toast({ title: "Confirm replacement", description: "Same-slot finding needs confirmation." });
                                  }
                                  if (status === "refused") {
                                    toast({
                                      title: "Finding not added",
                                      description:
                                        "Nothing was written to this report. The finding you were editing belongs to the study that was open before this one — add it again if it is this patient's.",
                                      variant: "destructive",
                                    });
                                  }
                                }}
                              />
                            ) : null}
                          </div>
                        ),
                        structured: (
                          <div className="space-y-3">
                            {/* StructuredFormatPanel returns null when the selected
                                format has no fields, which left this tab looking
                                broken and gave no way to tell "nothing chosen" from
                                "nothing available". Free typing is still open in the
                                report body, so say that rather than show a void. */}
                            {!studySetup.selectedTemplate ? (
                              <div
                                className="rounded border border-slate-200 bg-slate-50 px-2 py-1.5 text-[10px] text-slate-700"
                                data-testid="r2-structured-no-format"
                              >
                                No report format matched this study, so there is nothing
                                to fill in here. Type the report in the body — the study
                                region and its format are chosen on the Region/Study step.
                              </div>
                            ) : null}
                            <StructuredFormatPanel
                              sectionsJson={studySetup.selectedTemplate?.sectionsJson}
                              values={structuredValues}
                              disabled={contentLocked}
                              onValuesChange={(next) => {
                                structuredTouchedRef.current = true;
                                setStructuredValues(next);
                                scheduleStructuredDraftSave();
                              }}
                              onLoadAllNormals={() => {
                                structuredTouchedRef.current = true;
                                const doc = adaptSectionsJson(studySetup.selectedTemplate?.sectionsJson);
                                setStructuredValues({});
                                setFindingsMap(allNormalFindingsMap(doc));
                                setUseStructured(true);
                                scheduleStructuredDraftSave();
                              }}
                              onAcceptImpression={acceptStructuredImpressionCandidate}
                            />
                            {/* The spine canvases mount on this pane; their AP canal tables mount
                                once on the Measure tab, gated on the same predicates. They are NOT
                                duplicated here — the canal tables inside the retired `{false && (`
                                block in `ReportCanvas.tsx` render nowhere, and must not be
                                resurrected there. The brain pair above closes that same gap
                                (audit F-01): it used to be reachable only inside that retired
                                block, which is why a green source-text test could still mean an
                                invisible UI. `mriBrainCanvasPlacement.test.ts` now pins the pair
                                to THIS pane and forbids dead `{false &&` gates in this file. */}
                            {/* MRI Brain's 16 sub-master palettes and the BrainMeasuresStrip
                                mount HERE, on the live rail — the same tier as the lumbar /
                                cervical / dorsal / chest canvases below. They used to exist
                                only inside the retired `{false && (}` block in
                                `ReportCanvas.tsx`, which never renders, so a routine MRI
                                Brain study showed no palette at all while a green
                                source-text contract test kept reporting the feature as
                                healthy (audit F-01). `MriBrainCanvas` is MRI-only, so it keeps
                                its own narrower predicate: a CT brain gets the measures
                                strip and not the MRI tiles. Palette above the strip — pick
                                findings, then score them.

                                Modality/studyDescription come from currentRow with the
                                worklistDetail fallback the rest of the workspace already
                                uses (useWorkspaceClinicalUi:1267): on a deep link the
                                reading queue may not contain the study, currentRow is
                                null, and without the fallback BOTH brain predicates pass
                                on family alone — offering MRI sequence tiles on a CT head. */}
                            {isBrainMeasuresReportingContext({
                              modality: workflow.currentRow?.modality ?? worklistDetailQ.data?.modality,
                              region: studySetup.matchedStudyRegion,
                              family: studySetup.studyContext?.family,
                              studyDescription: workflow.currentRow?.studyDescription ?? worklistDetailQ.data?.studyDescription ?? null,
                            }) ? (
                              <>
                                {isMriBrainReportingContext({
                                  modality: workflow.currentRow?.modality ?? worklistDetailQ.data?.modality,
                                  region: studySetup.matchedStudyRegion,
                                  family: studySetup.studyContext?.family,
                                  studyDescription: workflow.currentRow?.studyDescription ?? worklistDetailQ.data?.studyDescription ?? null,
                                }) && !isCtBrainReportingContext({
                                  modality: workflow.currentRow?.modality ?? worklistDetailQ.data?.modality,
                                  region: studySetup.matchedStudyRegion,
                                  family: studySetup.studyContext?.family,
                                  studyDescription: workflow.currentRow?.studyDescription ?? worklistDetailQ.data?.studyDescription ?? null,
                                }) ? (
                                  <div data-testid="r2-brain-canvas-rail">
                                    <MriBrainCanvas
                                      disabled={contentLocked}
                                      region={studySetup.matchedStudyRegion ?? "Brain"}
                                    />
                                  </div>
                                ) : null}
                                <BrainMeasuresStrip
                                  disabled={contentLocked}
                                  region={studySetup.matchedStudyRegion ?? "Brain"}
                                />
                              </>
                            ) : null}
                            {isMriLumbarReportingContext({
                              modality: workflow.currentRow?.modality,
                              region: studySetup.matchedStudyRegion,
                              family: studySetup.studyContext?.family,
                              spineSegment: studySetup.studyContext?.spineSegment,
                              protocolName: studySetup.activeProtocol?.name ?? null,
                              studyDescription: workflow.currentRow?.studyDescription ?? null,
                            }) ? (
                              <>
                                <MriLumbarCanvas
                                  patches={appliedPathologyPatches}
                                  findingsText={findingsText}
                                  disabled={contentLocked}
                                  canalApByLevel={canalApByLevel}
                                  onFocusRegion={(key) => useWorkspace.getState().touchCoverageViewed(key)}
                                  onApplyLevel={(level, regionKey, sel) => {
                                    const { bundleId, observations } = buildLumbarLevelApplyBundle({
                                      level,
                                      sel,
                                      region: studySetup.matchedStudyRegion ?? "LS Spine",
                                    });
                                    if (observations.length > 0) {
                                      useWorkspace.getState().applyMacroBundle({ bundleId, observations });
                                      useWorkspace.getState().setCoverageMark(regionKey, "partial");
                                    }
                                  }}
                                  onInsertRegionPhrase={(regionKey, phrase, concept) => {
                                    useWorkspace.getState().applyPathologyOverlay({
                                      id: `r2-region-${regionKey}-${concept}`,
                                      incoming: { findings: phrase },
                                      templates: { findings: phrase },
                                      ownership: { anatomicalSection: regionKey, conflictGroup: concept, concept },
                                      source: "structured-template",
                                      region: studySetup.matchedStudyRegion ?? "LS Spine",
                                      concept,
                                      label: `${regionKey} ${concept}`,
                                      findingsText: phrase,
                                    });
                                  }}
                                />
                                {/* F-02 (audit): the sub-master panels keep side/mm/level/
                                    conus/vertebra/direction scratch in plain useState and the
                                    workspace is not remounted between studies, so patient A's
                                    typed row used to sit under patient B's name and the next tile
                                    click wrote it into B's observation. Keying each panel by the
                                    active study remounts it — every scratch field resets with
                                    the patient. */}
                                <MriLumbarSubMasterPanel
                                  key={`lumbar-submaster-${activeStudyId ?? "none"}`}
                                  disabled={contentLocked}
                                  ledgerRegion={studySetup.matchedStudyRegion ?? "LS Spine"}
                                />
                              </>
                            ) : null}
                            {isMriCervicalReportingContext({
                              modality: workflow.currentRow?.modality,
                              region: studySetup.matchedStudyRegion,
                              family: studySetup.studyContext?.family,
                              spineSegment: studySetup.studyContext?.spineSegment,
                              protocolName: studySetup.activeProtocol?.name ?? null,
                              studyDescription: workflow.currentRow?.studyDescription ?? null,
                            }) ? (
                              <>
                                <MriCervicalCanvas
                                  patches={appliedPathologyPatches}
                                  findingsText={findingsText}
                                  disabled={contentLocked}
                                  canalApByLevel={canalApByLevel}
                                  onFocusRegion={(key) => useWorkspace.getState().touchCoverageViewed(key)}
                                  onApplyLevel={(level, regionKey, sel) => {
                                    const { bundleId, observations } = buildCervicalLevelApplyBundle({
                                      level,
                                      sel,
                                      region: studySetup.matchedStudyRegion ?? "Cervical Spine",
                                    });
                                    if (observations.length > 0) {
                                      useWorkspace.getState().applyMacroBundle({ bundleId, observations });
                                      useWorkspace.getState().setCoverageMark(regionKey, "partial");
                                    }
                                  }}
                                  onInsertRegionPhrase={(regionKey, phrase, concept) => {
                                    useWorkspace.getState().applyPathologyOverlay({
                                      id: `r2-cerv-region-${regionKey}-${concept}`,
                                      incoming: { findings: phrase },
                                      templates: { findings: phrase },
                                      ownership: { anatomicalSection: regionKey, conflictGroup: concept, concept },
                                      source: "structured-template",
                                      region: studySetup.matchedStudyRegion ?? "Cervical Spine",
                                      concept,
                                      label: `${regionKey} ${concept}`,
                                      findingsText: phrase,
                                    });
                                  }}
                                />
                              </>
                            ) : null}
                            {isMriDorsalReportingContext({
                              modality: workflow.currentRow?.modality,
                              region: studySetup.matchedStudyRegion,
                              family: studySetup.studyContext?.family,
                              spineSegment: studySetup.studyContext?.spineSegment,
                              protocolName: studySetup.activeProtocol?.name ?? null,
                              studyDescription: workflow.currentRow?.studyDescription ?? null,
                            }) ? (
                              <MriDorsalCanvas
                                patches={appliedPathologyPatches}
                                findingsText={findingsText}
                                disabled={contentLocked}
                                onFocusRegion={(key) => useWorkspace.getState().touchCoverageViewed(key)}
                                onApplyLevel={(level, regionKey, sel) => {
                                  const { bundleId, observations } = buildDorsalLevelApplyBundle({
                                    level,
                                    sel,
                                    region: studySetup.matchedStudyRegion ?? "Dorsal Spine",
                                  });
                                  if (observations.length > 0) {
                                    useWorkspace.getState().applyMacroBundle({ bundleId, observations });
                                    useWorkspace.getState().setCoverageMark(regionKey, "partial");
                                  }
                                }}
                                onInsertRegionPhrase={(regionKey, phrase, concept) => {
                                  useWorkspace.getState().applyPathologyOverlay({
                                    id: `r2-dors-region-${regionKey}-${concept}`,
                                    incoming: { findings: phrase },
                                    templates: { findings: phrase },
                                    ownership: { anatomicalSection: regionKey, conflictGroup: concept, concept },
                                    source: "structured-template",
                                    region: studySetup.matchedStudyRegion ?? "Dorsal Spine",
                                    concept,
                                    label: `${regionKey} ${concept}`,
                                    findingsText: phrase,
                                  });
                                }}
                              />
                            ) : null}
                            {/* X-ray Chest clinical sub-master — views/adequacy
                first, palettes, devices, measures and comparison, all writing
                through the existing ledger. */}
                            {isXrayChestReportingContext({
                              modality: workflow.currentRow?.modality,
                              region: studySetup.matchedStudyRegion,
                              family: studySetup.studyContext?.family,
                              studyDescription: workflow.currentRow?.studyDescription ?? null,
                            }) ? (
                              <XrayChestCanvas
                                disabled={contentLocked}
                                region={studySetup.matchedStudyRegion ?? "Chest"}
                                patientAge={workflow.currentRow?.age ?? null}
                              />
                            ) : null}
                            {/* X-ray Cervical Spine clinical sub-master — the same
                ledger path as the chest canvas, with odontoid / oblique /
                flexion-extension gating and the cervical measurement panels. */}
                            {isXrayCervicalReportingContext({
                              modality: workflow.currentRow?.modality,
                              region: studySetup.matchedStudyRegion,
                              family: studySetup.studyContext?.family,
                              studyDescription: workflow.currentRow?.studyDescription ?? null,
                            }) ? (
                              <XrayCervicalCanvas
                                disabled={contentLocked}
                                region={studySetup.matchedStudyRegion ?? "Cervical Spine"}
                                patientAge={workflow.currentRow?.age ?? null}
                              />
                            ) : null}
                            {/* MRI Dorsal Spine clinical sub-master — the fourteen V3 palettes,
                                the level-detail form and the dorsal AP canal table, all on the
                                same ledger as the spine level rows above. */}
                            {isMriDorsalReportingContext({
                              modality: workflow.currentRow?.modality,
                              region: studySetup.matchedStudyRegion,
                              family: studySetup.studyContext?.family,
                              spineSegment: studySetup.studyContext?.spineSegment,
                              protocolName: studySetup.activeProtocol?.name ?? null,
                              studyDescription: workflow.currentRow?.studyDescription ?? null,
                            }) ? (
                              <>
                                {/* Dorsal V3 palettes sit on the same ledger as the level rows above.
                                    F-02 (audit): study-scoped key — see the lumbar panel. */}
                                <MriDorsalSubMasterPanel
                                  key={`dorsal-submaster-${activeStudyId ?? "none"}`}
                                  disabled={contentLocked}
                                  ledgerRegion={studySetup.matchedStudyRegion ?? "Dorsal Spine"}
                                />
                              </>
                            ) : null}
                            {isMriDorsoLumbarReportingContext({
                              modality: workflow.currentRow?.modality,
                              region: studySetup.matchedStudyRegion,
                              family: studySetup.studyContext?.family,
                              spineSegment: studySetup.studyContext?.spineSegment,
                              protocolName: studySetup.activeProtocol?.name ?? null,
                              studyDescription: workflow.currentRow?.studyDescription ?? null,
                            }) ? (
                              <>
                                {/*
                                  One dedicated Dorso-Lumbar examination: the canvas lists the
                                  acquired levels and the panel holds the fourteen palettes.
                                  Both read the same coverage resolver, and every write goes to
                                  the one ledger. The AP canal table sits on the Measure tab,
                                  gated on this same predicate — one entry point, not two.
                                */}
                                <MriDorsoLumbarCanvas
                                  patches={appliedPathologyPatches}
                                  disabled={contentLocked}
                                  onSelectLevel={(level) => useWorkspace.getState().touchCoverageViewed(level)}
                                />
                                <MriDorsoLumbarSubMasterPanel
                                  key={`dorsolumbar-submaster-${activeStudyId ?? "none"}`}
                                  disabled={contentLocked}
                                  ledgerRegion={studySetup.matchedStudyRegion ?? undefined}
                                />
                              </>
                            ) : null}
                            {studySetup.studyContext?.family === "spine" ? (
                              <SpineScreeningPanel
                                disabled={contentLocked}
                                ledgerRegion={studySetup.matchedStudyRegion ?? "LS Spine"}
                                billed={{
                                  name: studySetup.testName ?? null,
                                  studyDescription: workflow.currentRow?.studyDescription ?? null,
                                  protocolName: studySetup.activeProtocol?.name ?? null,
                                  reportTitle: studySetup.selectedTemplate?.name ?? null,
                                }}
                              />
                            ) : null}
                            {/* X-ray Lumbosacral Spine clinical sub-master — the same
                ledger path, with the numbering basis / LSTV resolver in front of
                every level claim, plus pars, coverage, flexion-extension, Cobb and
                hardware gating. */}
                            {isXrayLsReportingContext({
                              modality: workflow.currentRow?.modality,
                              region: studySetup.matchedStudyRegion,
                              family: studySetup.studyContext?.family,
                              studyDescription: workflow.currentRow?.studyDescription ?? null,
                            }) ? (
                              <XrayLsSpineCanvas
                                disabled={contentLocked}
                                region={studySetup.matchedStudyRegion ?? "LS Spine"}
                              />
                            ) : null}
                            <ObservationLedgerPanel
                              patches={appliedPathologyPatches}
                              findingsText={findingsText}
                              impressionText={impressionText}
                              selectedId={selectedObservationId}
                              keyImageCounts={keyImageCounts}
                              measurementChips={measurementChips}
                              impressionDisabled={contentLocked}
                              onSelect={(id) => useWorkspace.getState().setSelectedObservationId(id)}
                              onEdit={openComposerForObservation}
                              onOpenKeyImages={(id) => {
                                setKeyImageFilterObsId(id);
                                useWorkspace.getState().setSelectedObservationId(id);
                              }}
                              onJumpToMeasurement={() => openReportingTools("measurements")}
                              onToggleImpression={(id, include) => {
                                useWorkspace.getState().setObservationImpressionParticipation(id, include);
                              }}
                            />
                          </div>
                        ),
                        measurements: (
                          <div className="space-y-3">
                            {workflow.currentRow?.studyInstanceUID ? (
                              <ViewerMeasurementsBanner
                                studyInstanceUID={workflow.currentRow.studyInstanceUID}
                                disabled={contentLocked}
                                onInsertAll={(lines) => lines.forEach(appendFindings)}
                                onOpenMeasureTab={() => setReportingToolsTab("measurements")}
                              />
                            ) : null}
                            {/* ONE canal AP entry point, on the tab a radiologist already
                                expects. Each gated table mounts here and nowhere else. */}
                            <details
                              className="rounded border border-border p-2"
                              data-testid="canal-ap-measurements-section"
                            >
                              <summary className="cursor-pointer font-semibold">AP Canal Measurements (mm)</summary>
                              <div className="mt-2 space-y-2">
                                {canalApLumbar ? <SpineApCanalMeasurements segment="lumbar" disabled={contentLocked} /> : null}
                                {canalApCervical ? <SpineApCanalMeasurements segment="cervical" disabled={contentLocked} /> : null}
                                {canalApDorsal ? <SpineApCanalMeasurements segment="dorsal" disabled={contentLocked} /> : null}
                                {canalApDorsoLumbar ? <DorsoLumbarApCanalMeasurements disabled={contentLocked} /> : null}
                                {canalApAny ? null : (
                                  <p
                                    className="text-[10px] text-muted-foreground"
                                    data-testid="canal-ap-measurements-none"
                                  >
                                    This examination has no disc-level canal AP table.
                                  </p>
                                )}
                              </div>
                            </details>
                            {draftId ? (
                              <>
                                <ReportImagePicker
                                  draftId={draftId}
                                  studyId={studyId ?? null}
                                  studyInstanceUID={workflow.currentRow?.studyInstanceUID ?? null}
                                  disabled={contentLocked}
                                  onEnsureDraft={isLocked ? undefined : () => saveDraft({ silent: true })}
                                  hideSelectedList
                                />
                                <ReportImagePanel
                                  draftId={draftId}
                                  dicomWebBase={BROWSER_DICOMWEB_BASE}
                                  disabled={contentLocked}
                                  layout="stack"
                                />
                                <PrintImagePicker
                                  studyInstanceUID={workflow.currentRow?.studyInstanceUID ?? null}
                                  disabled={contentLocked}
                                />
                              </>
                            ) : <p className="text-xs text-muted-foreground">Save a draft to manage report images.</p>}
                          </div>
                        ),
                        priors: workflow.currentRow ? (
                          <div className="space-y-3">
                            <PriorComparisonToolbar
                              patientId={workflow.currentRow.patientId ?? 0}
                              excludeStudyId={workflow.currentRow.studyId ?? studyId ?? undefined}
                              modality={workflow.currentRow.modality ?? ""}
                              studyDescription={workflow.currentRow.studyDescription ?? ""}
                              comparisonMissing={false}
                              disabled={contentLocked}
                              onInsertFindings={appendFindings}
                              onOpenPriorTab={() => setReportingToolsTab("priors")}
                            />
                            <ComparisonPanel
                              patientId={workflow.currentRow.patientId ?? undefined}
                              excludeStudyId={workflow.currentRow.studyId ?? studyId ?? undefined}
                              currentModality={workflow.currentRow.modality ?? ""}
                              currentStudyDescription={workflow.currentRow.studyDescription ?? ""}
                              currentFindings={findingsText}
                              onInsertFindings={appendFindings}
                              onInsertImpression={(text) => useWorkspace.getState().mergeField("impression", text, "template")}
                              onSelectPrior={(prior) => {
                                if (prior?.dateIso) appendFindings(`Compared with prior study dated ${String(prior.dateIso).slice(0, 10)}.`);
                              }}
                            />
                            <ModuleErrorBoundary>
                              <FollowUpPanel
                                patientId={workflow.currentRow.patientId ?? null}
                                currentFindings={findingsText}
                                currentImpression={impressionText}
                                onCopyFindings={(text) => useWorkspace.getState().setField("findings", text)}
                                onCopyImpression={(lines) => useWorkspace.getState().setField("impression", lines.join("\n"))}
                              />
                            </ModuleErrorBoundary>
                            {isUltrasound ? (
                              <ObDashboardStrip
                                studyId={studyId ?? workflow.currentRow.studyId}
                                onApplyToReport={appendFindings}
                              />
                            ) : null}
                            {companionEligible && workflow.currentRow.studyInstanceUID ? (
                              <ModuleErrorBoundary resetKey={String(workflow.currentRow.studyInstanceUID)}>
                                <UsgCompanionPanel
                                  studyInstanceUID={workflow.currentRow.studyInstanceUID}
                                  studyId={studyId ?? undefined}
                                  patientId={workflow.currentRow.patientId ?? undefined}
                                  disabled={contentLocked}
                                  templateSelected={studySetup.selectedTemplateId != null}
                                  protocolSelected={!!studySetup.activeProtocol}
                                  historyPresent={clinicalHistoryText.trim().length > 0}
                                  quickFindingsSelected={selectedQuickIds.size > 0}
                                  copilotClear
                                  userEdited={isDirty || !!lastSavedAt}
                                  reportSaved={!!lastSavedAt}
                                  reportFinalized={isFinalized || workflow.currentRow.status === "REPORT_FINAL"}
                                  currentTechnique={techniqueText}
                                  currentFindings={findingsText}
                                  currentImpression={impressionText.split("\n").filter(Boolean)}
                                  currentRecommendation={recommendationText}
                                  protocolTechnique={studySetup.activeProtocol?.techniqueText ?? null}
                                  protocolNormals={studySetup.activeProtocol?.normalText ?? null}
                                  protocolRecommendation={studySetup.activeProtocol?.recommendationText ?? null}
                                  selectedFindingIds={[...selectedQuickIds]}
                                  region={studySetup.matchedStudyRegion}
                                  checklistRemaining={studySetup.activeProtocol ? studySetup.checklistRemaining : []}
                                  autoPopulatedBlocks={studySetup.companionLedger}
                                  onAutoPopulate={studySetup.handleCompanionAutoPopulate}
                                  onOpenTab={(tab) => {
                                    if (tab === "measurements" || tab === "measure") openReportingTools("measurements");
                                    else if (tab === "templates" || tab === "library") openReportingTools("templates");
                                    else if (tab === "copilot") openReportingTools("ai");
                                    else if (tab === "prior") openReportingTools("priors");
                                    else openReportingTools("more");
                                  }}
                                />
                              </ModuleErrorBoundary>
                            ) : null}
                          </div>
                        ) : null,
                        templates: (
                          <div className="space-y-2 text-xs">
                            <p className="rounded border border-emerald-200 bg-emerald-50 p-2 text-emerald-900">
                              Full Report is selected and applied from the Starting Canvas above the clinical editors.
                            </p>
                            <details className="rounded border border-border p-2">
                              <summary className="cursor-pointer font-semibold">Advanced format merge</summary>
                              <div className="mt-2"><ReportFormatPicker /></div>
                            </details>
                          </div>
                        ),
                        ai: (
                          <ModuleErrorBoundary resetKey={`ai-tools-${workflow.currentRow?.studyInstanceUID ?? studyId ?? "none"}`}>
                          <div className="space-y-3">
                          <CopilotRail
                            spinalStudyId={workflow.currentRow?.studyId ?? studyId ?? null}
                            draftId={draftId ?? null}
                            patientId={workflow.currentRow?.patientId ?? null}
                            worklistId={studyId ?? null}
                            studyInstanceUID={workflow.currentRow?.studyInstanceUID ?? null}
                            regionHint={studySetup.matchedStudyRegion}
                            measureDisabled={contentLocked}
                            aiDraftStudyInstanceUid={workflow.currentRow?.studyInstanceUID ?? null}
                            aiDraftModality={workflow.currentRow?.modality ?? null}
                            onStageAiProposal={stageAiProposal}
                            hideReportFormats
                          />
                          {stagedAiProposals.length > 0 ? (
                            <div className="flex items-center gap-2 rounded-md border border-indigo-200 bg-indigo-50 p-2 text-[11px]">
                              <span className="flex-1">{stagedAiProposals.length} proposal(s) staged</span>
                              <Button size="sm" className="h-6 text-[10px]" onClick={() => void applyStagedAiProposals()}>Apply</Button>
                              <Button size="sm" variant="ghost" className="h-6 text-[10px]" onClick={discardStagedAiProposals}>Discard</Button>
                            </div>
                          ) : null}
                          <ReportComposerAssistant
                            job={reportComposer.job}
                            studyWorklistId={studyId ?? null}
                            busy={reportComposer.busy}
                            reviewOpen={reportComposer.reviewOpen}
                            showAiChanges={reportComposer.showAiChanges}
                            isFinalized={isFinalized}
                            minimized={false}
                            onMinimizedChange={() => undefined}
                            aiMode={composerAiMode}
                            composeIntent={reportComposer.composeIntent}
                            onAiModeChange={setComposerAiMode}
                            primaryRegionLabel={composerPrimaryRegionLabel}
                            selectedKeyImageCount={composerSelectedKeyImages.length}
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
                              // The instruction goes to the model as written. It used to be
                              // matched against /translat|shorten|expand/ and defaulted to
                              // REPHRASE, which turned "add a canal measurement table" into a
                              // request to rephrase, and refined only the first 800 characters
                              // of Findings.
                              //
                              // The typed sentence survives a failed run: enqueue resolves
                              // null exactly when the failure toast fired, and only a real
                              // jobId clears the box — a radiologist whose refine failed
                              // used to find the instruction gone and no job behind it.
                              void reportComposer.refineReport(instr).then((jobId) => {
                                if (jobId != null) setMicroInstruction("");
                              });
                            }}
                          />
                          </div>
                          </ModuleErrorBoundary>
                        ),
                        more: (
                          <div className="space-y-3">
                          <ModuleErrorBoundary>
                            <LegacyBox
                              activeTab={legacyTab}
                              onTabChange={setLegacyTab}
                              worklistId={studyId ?? null}
                              studyId={studyId ?? null}
                              patientId={workflow.currentRow?.patientId ?? null}
                              orderId={(workflow.currentRow as { orderId?: number | null } | null)?.orderId ?? null}
                              draftId={draftId ?? null}
                              studyInstanceUID={workflow.currentRow?.studyInstanceUID ?? null}
                              accessionNumber={workflow.currentRow?.accessionNumber ?? null}
                              modality={workflow.currentRow?.modality ?? null}
                              studyDescription={workflow.currentRow?.studyDescription ?? null}
                              bodyPart={(workflow.currentRow as { bodyPart?: string | null } | null)?.bodyPart ?? null}
                              region={studySetup.matchedStudyRegion}
                              findingsText={findingsText}
                              impressionText={impressionText}
                              recommendationText={recommendationText}
                              techniqueText={techniqueText}
                              clinicalHistoryText={clinicalHistoryText}
                              selectedFindingLabels={[]}
                              criticalMarked={isCritical}
                              criticalCommunicated={checklistComm.phoned}
                              isAdmin={isOwner}
                              disabled={contentLocked}
                              currentUserId={myUserId}
                              onAppendFindings={appendFindings}
                              onAppendImpression={(text) => useWorkspace.getState().mergeField("impression", text, "template")}
                              onAppendRecommendation={(text) => useWorkspace.getState().mergeField("recommendation", text, "template")}
                              onSetFindings={(text) => useWorkspace.getState().setField("findings", text)}
                              onSetImpression={(text) => useWorkspace.getState().setField("impression", text)}
                              onSetTechnique={(text) => useWorkspace.getState().setField("technique", text)}
                              onApplyReport={(r) => {
                                if (r.findingsText) useWorkspace.getState().mergeField("findings", r.findingsText, "template");
                                r.impressionLines?.forEach((line) => useWorkspace.getState().mergeField("impression", line, "template"));
                                if (r.technique) useWorkspace.getState().mergeField("technique", r.technique, "template");
                              }}
                              excludeTabs={["copilot", "print", "templates", "measurements", "ai"]}
                            />
                          </ModuleErrorBoundary>
                          </div>
                        ),
                      }}
                    />
                  )}
                </div>
              </ResizablePanel>

    </>
  );
}
