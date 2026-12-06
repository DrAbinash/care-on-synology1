/**
 * AI Report Assistant — compact panel inside existing Reporting Workspace.
 * Review colors are render-time only; clinical text stays plain (Guard 4).
 */
import { useEffect, useState } from "react";
import { Bot, Check, Loader2, RefreshCw, Trash2, X, Eye, EyeOff, AlertTriangle, Minus, Maximize2, Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ComposeJobView, TrackedChange } from "@/lib/reportComposer/types";
import {
  AI_COMPOSE_STATUS_STYLE,
  COMPOSER_MAX_SELECTED_KEY_IMAGES,
  composeDegradedReason,
  composeStatusDisplay,
  DETERMINISTIC_FALLBACK_WARNING,
  isDeterministicComposeFallback,
} from "@/lib/reportComposer/types";
import type { ComposerInputPreview } from "@/lib/reportComposer/composerInputPreview";
import { composerInputSummaryLine } from "@/lib/reportComposer/composerInputPreview";
import { describeComposeFailure } from "@/lib/reportComposer/jobStatusNotice";
import {
  composeIntentLine,
  type ComposeIntent,
  type ComposeModeChoice,
} from "@/lib/reportComposer/composeIntent";
import { shouldSubmitAiInstructionKey } from "@/lib/aiInstructionKeys";
import type { ComposerIdentityConflict } from "@/lib/pacsMatchIdentity";

/** How many validation warnings the panel renders before asking the radiologist to open the rest. */
const WARNING_RENDER_CAP = 8;

type Props = {
  job: ComposeJobView | null;
  /**
   * E-5 — the worklist row currently open in the workspace. When the loaded
   * job belongs to a different row (a regression in the reopen reset would be
   * the only cause — A-1 fixes that at the source), the panel refuses to show
   * or act on the foreign draft instead of rendering another study's proposed
   * text under this study's identity.
   */
  studyWorklistId?: number | null;
  busy: boolean;
  reviewOpen: boolean;
  showAiChanges: boolean;
  isFinalized: boolean;
  minimized?: boolean;
  onMinimizedChange?: (minimized: boolean) => void;
  /**
   * Drafting mode. `AUTO` (the default) is the unified action: the radiologist
   * presses one button and CARE chooses between the two wire modes from what this
   * report actually holds. It is not a third kind of request — nothing reaches a
   * provider that the radiologist could not have asked for by hand.
   */
  aiMode: ComposeModeChoice;
  onAiModeChange: (mode: ComposeModeChoice) => void;
  /**
   * What `AUTO` resolves to right now, derived from the same snapshot the compose
   * will freeze. Rendered only as an explanation of the button; the server re-runs
   * the rule on the frozen input and its answer is the one that executes.
   */
  composeIntent?: ComposeIntent;
  primaryRegionLabel: string;
  selectedKeyImageCount: number;
  /**
   * How many images this report currently has attached at all — the size of the
   * pool the radiologist can pick from, read from the same Key Images query the rail
   * uses. Null while that read is pending or has failed, which the hint below must
   * not report as "no images".
   */
  availableKeyImageCount?: number | null;
  /**
   * PER-REQUEST CLOUD-IMAGE CONSENT — the clinician's confirmation that the
   * selected images may leave the clinic for this draft. Shown whenever the draft
   * would carry images (chosen by hand, or by CARE under `AUTO`) and the provider
   * may be cloud; the compose button stays disabled until it is checked. Withdrawn
   * automatically whenever the images, mode or provider change (see
   * useWorkspaceClinicalUi).
   */
  imageConsentConfirmed: boolean;
  onImageConsentChange: (confirmed: boolean) => void;
  /** False only when the session selector names a genuinely local provider. */
  cloudVisionPossible: boolean;
  /**
   * The frozen AI input, projected from the canonical observation ledger. Null until the
   * radiologist previews it, and null again as soon as anything clinical changes — a
   * preview that could go stale on its own would be worse than no preview.
   */
  inputPreview: ComposerInputPreview | null;
  /** Builds the preview from the live ledger. Sends nothing to any provider. */
  onPreview: () => void;
  /**
   * Session-only AI model options from configured/enabled providers.
   * Empty/default uses Settings Model Routing.
   */
  sessionModelOptions?: Array<{ value: string; label: string; provider: string; model: string }>;
  sessionModelValue?: string;
  onSessionModelChange?: (value: string) => void;
  onCompose: () => void;
  onImpression: () => void;
  /** Cancels a QUEUED/COMPOSING job through the server's own discard path
   *  (which marks it CANCELLED / `cancelled_by_user`). */
  onComposeCancel: () => void;
  /** True while a review action (accept-all / reject-all / apply) is in flight —
   *  the action bar disables instead of looking frozen over a slow link. */
  reviewBusy?: boolean;
  onToggleReview: (open: boolean) => void;
  onToggleShowChanges: (on: boolean) => void;
  onAcceptChange: (id: string) => void;
  onRejectChange: (id: string) => void;
  /** U20 — edit a proposed change's text before Apply (sets reviewState EDITED). */
  onEditTextChange: (id: string, text: string) => void;
  onAcceptAll: () => void;
  onRejectAll: () => void;
  onApply: () => void;
  onDiscard: () => void;
  onRegenerate: () => void;
  microInstruction: string;
  onMicroInstructionChange: (v: string) => void;
  onMicroSubmit: () => void;
  /**
   * This study's PACS ↔ ERP patient-identity verdict, carried from the worklist
   * row that is already loaded — the same score My Collection shows and the same
   * matching engine that produced it. Null when the match is green, has been
   * approved, or the study is not linked to a billed patient yet, and then the
   * panel says nothing about identity at all.
   */
  identityConflict?: ComposerIdentityConflict | null;
};

/**
 * "Composing… 42 s" — the one live signal a slow model owes the radiologist.
 * The server already returns `startedAt`; nothing displayed it. The clock is
 * the browser's, so it is honest about elapsed time even when it disagrees
 * with the server's absolute clock by a little.
 */
function ComposeElapsedTicker({ job }: { job: ComposeJobView }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  if (job.status !== "QUEUED" && job.status !== "COMPOSING") return null;
  const from = Date.parse(job.startedAt ?? job.createdAt);
  if (!Number.isFinite(from)) return null;
  const secs = Math.max(0, Math.floor((now - from) / 1000));
  return (
    <span
      className="text-[10px] text-muted-foreground tabular-nums"
      data-testid="ai-compose-elapsed"
      title="Elapsed since the job was requested. The composer timeout is configured in Settings."
    >
      {job.status === "QUEUED" ? "Queued" : "Composing"}… {secs}s
    </span>
  );
}

function statusBadge(job: ComposeJobView | null, statusOverride?: string) {
  const status = statusOverride ?? job?.status ?? "NONE";
  const cfg = job
    ? composeStatusDisplay(status, {
        fallbackUsed: job.fallbackUsed,
        model: job.model,
        validation: job.validation,
      })
    : AI_COMPOSE_STATUS_STYLE[status] ?? AI_COMPOSE_STATUS_STYLE.NONE;
  return (
    <span
      className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-semibold ${cfg.color}`}
      data-testid="ai-compose-status-badge"
      data-fallback-draft={"isFallbackDraft" in cfg ? String(cfg.isFallbackDraft) : "false"}
    >
      {cfg.label}
    </span>
  );
}

function ChangeRow({
  c,
  showColors,
  onAccept,
  onReject,
  onEditText,
  disabled,
}: {
  c: TrackedChange;
  showColors: boolean;
  onAccept: () => void;
  onReject: () => void;
  /** U20 — commit the edited proposed text (parent marks the row EDITED). */
  onEditText: (text: string) => void;
  disabled: boolean;
}) {
  const addCls = showColors ? "text-emerald-700 dark:text-emerald-300 bg-emerald-50/80 dark:bg-emerald-950/30" : "";
  const delCls = showColors ? "text-amber-800 dark:text-amber-200 line-through bg-amber-50/60 dark:bg-amber-950/20" : "line-through opacity-70";
  // U20 — edit-before-apply. Local textarea state; Save calls back into the
  // hook's editChange, which marks the row EDITED (treated as accepted by
  // materializeAcceptedText, and preserved through the Apply-time refresh).
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(c.proposedText);
  return (
    <div className="rounded-md border p-2 space-y-1.5 text-xs" data-testid={`ai-change-${c.id}`}>
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold uppercase tracking-wide text-[10px] text-muted-foreground">
          {c.field} · {c.changeType} · {c.reviewState}
        </span>
        {c.clinicalSignificance && (
          <span className="inline-flex items-center gap-1 rounded bg-red-100 text-red-800 border border-red-300 px-1.5 py-0.5 text-[10px] font-bold">
            <AlertTriangle className="h-3 w-3" /> CLINICALLY SIGNIFICANT
          </span>
        )}
      </div>
      {c.clinicalSignificanceReasons?.length > 0 && (
        <ul className="text-[10px] text-red-700 list-disc pl-4">
          {c.clinicalSignificanceReasons.slice(0, 6).map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}
      {c.originalText ? (
        <div>
          <div className="text-[10px] font-medium text-muted-foreground">CURRENT / WILL REMOVE</div>
          <p className={`whitespace-pre-wrap rounded px-1.5 py-1 ${delCls}`}>{c.originalText}</p>
        </div>
      ) : null}
      <div>
        <div className="text-[10px] font-medium text-muted-foreground">{c.reviewState === "EDITED" ? "AI PROPOSED — EDITED BY YOU" : "AI PROPOSED"}</div>
        {editing ? (
          <div className="space-y-1">
            <textarea
              className="w-full min-h-[4rem] rounded border bg-background px-1.5 py-1 text-xs leading-4"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              data-testid={`ai-change-edit-${c.id}`}
            />
            <div className="flex gap-1.5">
              <Button type="button" size="sm" className="h-7 text-[10px] gap-1" disabled={disabled} onClick={() => { onEditText(draft); setEditing(false); }}>
                <Check className="h-3 w-3" /> Save edit
              </Button>
              <Button type="button" size="sm" variant="ghost" className="h-7 text-[10px]" onClick={() => { setDraft(c.proposedText); setEditing(false); }}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <p className={`whitespace-pre-wrap rounded px-1.5 py-1 ${addCls}`}>{c.proposedText}</p>
        )}
      </div>
      {c.reviewState === "PENDING" && !editing && (
        <div className="flex gap-1.5 pt-0.5">
          <Button type="button" size="sm" className="h-7 text-[10px] gap-1" disabled={disabled} onClick={onAccept}>
            <Check className="h-3 w-3" /> Accept
          </Button>
          <Button type="button" size="sm" variant="outline" className="h-7 text-[10px] gap-1" disabled={disabled} onClick={onReject}>
            <X className="h-3 w-3" /> Reject
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 text-[10px] gap-1"
            disabled={disabled}
            onClick={() => { setDraft(c.proposedText); setEditing(true); }}
            title="Edit the proposed text before applying — fixing one word should not require Apply-then-edit in the report"
          >
            <Pencil className="h-3 w-3" /> Edit
          </Button>
        </div>
      )}
      {c.reviewState === "EDITED" && !editing && (
        <div className="flex gap-1.5 pt-0.5">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 text-[10px] gap-1"
            disabled={disabled}
            onClick={() => { setDraft(c.proposedText); setEditing(true); }}
            title="Edit the proposed text again before applying"
          >
            <Pencil className="h-3 w-3" /> Edit again
          </Button>
        </div>
      )}
    </div>
  );
}

type ReferenceKnowledgeEntry = {
  address: string;
  file: string;
  id: number;
  title?: string;
  version: string;
  chars: number;
};

function provenanceFromJob(job: ComposeJobView | null): {
  aiMode?: string;
  model?: string;
  personaVersion?: string;
  imagesLoaded?: number;
  selectedKeyImageIds?: number[];
  skippedImages?: SkippedKeyImageProvenance[];
  degradedReason?: string | null;
  referenceKnowledge?: ReferenceKnowledgeEntry[];
  referenceKnowledgeNote?: string;
  warnings?: string[];
} {
  const v = job?.validation as
    | {
        provenance?: {
          aiMode?: string;
          model?: string;
          personaVersion?: string;
          imagesLoaded?: number;
          selectedKeyImageIds?: number[];
          skippedImages?: SkippedKeyImageProvenance[];
          degradedReason?: string | null;
          referenceKnowledge?: ReferenceKnowledgeEntry[];
          referenceKnowledgeNote?: string;
        };
        warnings?: string[];
      }
    | null
    | undefined;
  return {
    ...(v?.provenance ?? {}),
    warnings: v?.warnings,
  };
}

/** One selected image the model never saw, as the server recorded it. */
type SkippedKeyImageProvenance = {
  keyImageId: number;
  reason: string;
  detail: string;
};

/**
 * "3 images selected" is a statement about the radiologist's clicks, and until now
 * it was also the only image count the panel showed. When a file could not be read
 * the draft was built from fewer pictures than that line claimed, and a finding the
 * model never saw is indistinguishable from a finding the study does not have. So
 * the partial case is said out loud, with the server's own reason per image.
 */
export function keyImageUseLine(p: {
  selectedCount: number;
  imagesLoaded?: number;
  skippedImages?: SkippedKeyImageProvenance[];
}): string | null {
  const skipped = p.skippedImages ?? [];
  if (!skipped.length) return null;
  const used = p.imagesLoaded ?? Math.max(0, p.selectedCount - skipped.length);
  const which = skipped
    .map((s) => `#${s.keyImageId} — ${s.detail}`)
    .join("; ");
  const one = skipped.length === 1;
  return (
    `${used} of ${p.selectedCount} selected images were used — ` +
    `${skipped.length} could not be read, so the AI did not see ${one ? "it" : "them"}: ${which}. ` +
    `Anything absent from this draft may simply be absent from the pictures it was given.`
  );
}

/**
 * The sentence behind an empty image selection.
 *
 * "AI-selected images: 0" plus a greyed-out radio is the whole story the panel used
 * to tell, and it is not actionable: a zero means either that nothing has been
 * attached to this report or that frames are sitting in the rail unchosen, and those
 * send the radiologist to different buttons. So the two are told apart, using the
 * rail's own count, and the rail is named as the place a frame is chosen.
 *
 * Naming the place matters more than it sounds. Images reach a model only through a
 * click on that rail — nothing here selects on the radiologist's behalf — so when a
 * case needs pixels in the draft, this panel has to point at the one control that
 * puts them there.
 */
export function imageSelectionHint(p: {
  selectedCount: number;
  availableCount: number | null;
}): string | null {
  if (p.selectedCount > 0) return null;
  if (p.availableCount === null) {
    return "No images chosen for this draft. The Key Images rail under the viewer is still reading this study — tick the frames once it lists them.";
  }
  if (p.availableCount === 0) {
    return "No images are attached to this report yet. Capture a frame or pick from PACS in the Key Images rail under the viewer; nothing reaches the AI until you tick it here.";
  }
  const plural = p.availableCount === 1 ? "" : "s";
  return (
    `${p.availableCount} image${plural} attached to this report, none chosen. ` +
    `Tick up to ${COMPOSER_MAX_SELECTED_KEY_IMAGES} in the Key Images rail under the viewer — ` +
    `only ticked images are sent.`
  );
}

/**
 * One line telling the reviewing radiologist which of the clinic's own documents the model had in
 * front of it. Reference material, never findings — the wording says so, and each section carries its
 * document SHA so a reviewer can check the text against the version that was actually used.
 */
function referenceKnowledgeLine(p: {
  referenceKnowledge?: ReferenceKnowledgeEntry[];
  referenceKnowledgeNote?: string;
}): string {
  const sections = p.referenceKnowledge ?? [];
  if (sections.length) {
    return `Reference knowledge: ${sections.length} section(s) from CARE's own documents — `
      + sections.map((s) => `${s.file}#${s.id}${s.title ? ` ${s.title}` : ""} (v ${s.version.slice(0, 12)})`).join("; ");
  }
  return `Reference knowledge: none — ${p.referenceKnowledgeNote ?? "not recorded for this run"}`;
}

export function ReportComposerAssistant(props: Props) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const [warningsExpanded, setWarningsExpanded] = useState(false);
  const sources = props.job?.sources ?? {};
  const sourceLine = [
    sources["quick-select"] ? `Quick Select ${sources["quick-select"]}` : null,
    sources["quick-findings"] ? `Quick Findings ${sources["quick-findings"]}` : null,
    sources.macro ? `Macros ${sources.macro}` : null,
    sources.manual ? `Manual ${sources.manual}` : null,
    sources.voice ? `Voice ${sources.voice}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const canApply =
    props.job &&
    ["READY"].includes(props.job.status) &&
    !props.isFinalized;

  // E-5 — belt-and-braces on A-1: the hook now drops the previous study's job
  // on the switch itself; if a job still arrives for another row (any future
  // regression of that reset, or a stale poll), the panel says so instead of
  // showing the foreign draft. Numbers only — a null worklistId on either side
  // means "unknown", and unknown never blocks review.
  const foreignStudy =
    typeof props.studyWorklistId === "number" &&
    typeof props.job?.worklistId === "number" &&
    props.job.worklistId !== props.studyWorklistId;

  const selectedImagesDisabled = props.selectedKeyImageCount <= 0;
  /**
   * The mode this draft would actually use. Under `AUTO` that is CARE's reading of
   * the report, not the radio's position — and the panel has to say so, because a
   * button labelled "Generate Professional Report" that quietly sends pixels to a
   * cloud model is exactly the silent destination change this workspace promises
   * never to make.
   */
  const effectiveMode: "TEXT_ONLY" | "SELECTED_IMAGES" =
    props.aiMode === "AUTO" ? props.composeIntent?.aiMode ?? "TEXT_ONLY" : props.aiMode;
  /**
   * The one AI action with nothing to act on, held as the intent itself so the
   * sentence on the button and the gate on the click cannot disagree about which
   * draft is being refused. Gated on `AUTO`, and the server refuses the same
   * combination (`nothing_to_compose`, only when CARE chose the mode or started
   * the pass): choosing an explicit mode is a human instruction, and drafting into
   * an empty report from there is legacy composer behaviour this panel may not
   * take away.
   */
  const refusing =
    props.aiMode === "AUTO" && props.composeIntent && props.composeIntent.action === "refuse"
      ? props.composeIntent
      : null;
  /**
   * The per-request consent is demanded only when pixels could leave the clinic:
   * image mode, images actually selected, and a provider that is (or may be —
   * routing decides) cloud. A local provider keeps the old one-click flow.
   * `effectiveMode`, not `aiMode`: choosing automatic must not be a way to get an
   * image draft out without the checkbox.
   */
  const imageConsentRequired =
    effectiveMode === "SELECTED_IMAGES"
    && props.cloudVisionPossible
    && props.selectedKeyImageCount > 0;
  const provenance = provenanceFromJob(props.job);
  const warningList = provenance.warnings ?? [];
  // Null unless the server reported images it could not read — see keyImageUseLine.
  const partialImageUse = keyImageUseLine({
    selectedCount: props.selectedKeyImageCount,
    imagesLoaded: provenance.imagesLoaded,
    skippedImages: provenance.skippedImages,
  });
  // Shown only when the pressed button would be blocked for want of an image.
  const imageHint =
    effectiveMode === "SELECTED_IMAGES"
      ? imageSelectionHint({
          selectedCount: props.selectedKeyImageCount,
          availableCount: props.availableKeyImageCount ?? null,
        })
      : null;
  const isFallbackDraft = isDeterministicComposeFallback(props.job);
  // The server's own sentence for why this draft is mechanical, printed verbatim.
  // The banner used to carry one hardcoded cause — "configure a model" — for every
  // fallback, so a model that was configured and had simply timed out was told to
  // go and configure itself.
  const fallbackReason = composeDegradedReason(props.job);
  // Which model the NEXT click would use, read from the live selector — the preview can
  // only report the provider that was frozen when the preview was taken.
  const sessionChoice = (props.sessionModelOptions ?? []).find(
    (o) => o.value === (props.sessionModelValue ?? ""),
  );
  const liveProviderLabel =
    sessionChoice?.label ?? "Clinic default routing (AI Settings → Model Routing)";

  if (props.minimized) {
    return (
      <button
        type="button"
        className="inline-flex items-center gap-2 rounded-full border border-sky-300 bg-sky-50 px-3 py-2 text-xs font-semibold text-sky-900 shadow-md hover:bg-sky-100"
        data-testid="ai-report-assistant-minimized"
        title="Expand AI Report Assistant"
        onClick={() => props.onMinimizedChange?.(false)}
      >
        <Bot className="h-3.5 w-3.5" />
        AI Assistant
        {props.job ? statusBadge(props.job) : statusBadge(null, "NONE")}
        <Maximize2 className="h-3 w-3 opacity-70" />
      </button>
    );
  }

  return (
    <div
      className="rounded-xl border border-sky-200 bg-gradient-to-r from-sky-50/80 to-white dark:from-sky-950/20 dark:to-background p-3 space-y-2"
      data-testid="ai-report-assistant"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Bot className="h-4 w-4 text-sky-700 shrink-0" />
          <div className="min-w-0">
            <p className="text-sm font-semibold truncate">AI Report Assistant</p>
            <p className="text-[10px] text-muted-foreground truncate">
              {sourceLine || "Radiologist-guided composition — never auto-signs"}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {props.job ? statusBadge(props.job) : statusBadge(null, "NONE")}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 w-7 p-0"
            title="Minimize"
            data-testid="ai-report-assistant-minimize"
            onClick={() => props.onMinimizedChange?.(true)}
          >
            <Minus className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {props.identityConflict && (
        <div
          className={`rounded-md border px-2 py-1.5 space-y-1 text-[11px] ${
            props.identityConflict.score === "YELLOW"
              ? "border-amber-300 bg-amber-50 text-amber-900 dark:bg-amber-950/30"
              : "border-rose-300 bg-rose-50 text-rose-900 dark:bg-rose-950/30"
          }`}
          data-testid="composer-identity-conflict"
          data-match-score={props.identityConflict.score}
        >
          <p className="flex items-center gap-1.5 font-semibold">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            Patient identity is not confirmed for this study
          </p>
          <p>
            The DICOM study and the billed order it was matched to disagree
            ({props.identityConflict.score} match, decision{" "}
            {props.identityConflict.decision}). Confirm the patient in My
            Collection before composing or signing — a report drafted here will
            be filed against that order's patient.
          </p>
          {props.identityConflict.warnings.length > 0 && (
            <ul className="list-disc pl-4 space-y-0.5">
              {props.identityConflict.warnings.slice(0, 6).map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="rounded-md border bg-white/70 dark:bg-background/40 px-2 py-1.5 space-y-1" data-testid="ai-compose-mode">
        <div className="flex flex-wrap items-center gap-2 text-[10px]">
          <span className="font-semibold text-muted-foreground uppercase tracking-wide">Mode</span>
          <label className="inline-flex items-center gap-1 cursor-pointer">
            <input
              type="radio"
              name="ai-compose-mode"
              checked={props.aiMode === "AUTO"}
              onChange={() => props.onAiModeChange("AUTO")}
              data-testid="ai-mode-auto"
            />
            Let CARE choose
          </label>
          <label className="inline-flex items-center gap-1 cursor-pointer">
            <input
              type="radio"
              name="ai-compose-mode"
              checked={props.aiMode === "TEXT_ONLY"}
              onChange={() => props.onAiModeChange("TEXT_ONLY")}
              data-testid="ai-mode-observations"
            />
            Draft from Observations
          </label>
          <label
            className={`inline-flex items-center gap-1 ${selectedImagesDisabled ? "opacity-50" : "cursor-pointer"}`}
            title={
              selectedImagesDisabled
                ? "No images are ticked for this draft — tick them in the Key Images rail under the viewer"
                : undefined
            }
          >
            <input
              type="radio"
              name="ai-compose-mode"
              checked={props.aiMode === "SELECTED_IMAGES"}
              disabled={selectedImagesDisabled}
              onChange={() => props.onAiModeChange("SELECTED_IMAGES")}
              data-testid="ai-mode-selected-images"
            />
            Draft with Selected Images
          </label>
        </div>
        {props.aiMode === "AUTO" && props.composeIntent && (
          <p
            className="text-[10px] text-muted-foreground"
            data-testid="ai-compose-intent"
            data-compose-basis={props.composeIntent.basis}
          >
            {composeIntentLine(props.composeIntent)}
          </p>
        )}
        {(props.sessionModelOptions?.length ?? 0) > 0 && (
          <div className="flex flex-wrap items-center gap-2 text-[10px] pt-0.5" data-testid="ai-session-model">
            <span className="font-semibold text-muted-foreground uppercase tracking-wide">AI Model</span>
            <select
              className="h-7 max-w-[220px] rounded border bg-background px-1.5 text-[11px]"
              value={props.sessionModelValue ?? ""}
              onChange={(e) => props.onSessionModelChange?.(e.target.value)}
              data-testid="ai-session-model-select"
            >
              <option value="">Default (Settings routing)</option>
              {props.sessionModelOptions!.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <span className="text-muted-foreground">Session only — does not change clinic Settings</span>
          </div>
        )}
        {imageConsentRequired && (
          <label
            className="flex items-start gap-1.5 rounded border border-amber-300 bg-amber-50/70 px-2 py-1.5 text-[10px] leading-4 text-amber-900 dark:border-amber-700 dark:bg-amber-950/30 dark:text-amber-200"
            data-testid="ai-image-consent"
          >
            <input
              type="checkbox"
              className="mt-0.5"
              checked={props.imageConsentConfirmed}
              onChange={(e) => props.onImageConsentChange(e.target.checked)}
              data-testid="ai-image-consent-checkbox"
            />
            <span>
              <span className="font-semibold">Cloud image transmission</span> — I confirm these{" "}
              {props.selectedKeyImageCount} patient image
              {props.selectedKeyImageCount === 1 ? "" : "s"} may be sent to the selected cloud
              vision model for this draft. The images are checked on-premises for burned-in
              identifiers before anything leaves; my confirmation is recorded with this job.
            </span>
          </label>
        )}
        <p className="text-[10px] text-muted-foreground">
          Region: <span className="font-medium text-foreground">{props.primaryRegionLabel}</span>
          {" · "}
          Images on this draft:{" "}
          <span className="font-medium text-foreground" data-testid="ai-selected-image-count">
            {props.selectedKeyImageCount} / {COMPOSER_MAX_SELECTED_KEY_IMAGES}
          </span>
        </p>
        {imageHint && (
          <p
            className="rounded border border-sky-200 bg-sky-50/80 px-1.5 py-1 text-[10px] leading-4 text-sky-900 dark:border-sky-800 dark:bg-sky-950/30 dark:text-sky-200"
            data-testid="ai-image-select-hint"
          >
            {imageHint}
          </p>
        )}
        {partialImageUse && (
          <p
            className="rounded border border-orange-300 bg-orange-50 px-1.5 py-1 text-[10px] leading-4 text-orange-900"
            data-testid="ai-key-images-partial"
            role="status"
          >
            {partialImageUse}
          </p>
        )}
        <p className="text-[10px] text-muted-foreground">
          Selected images support the draft; radiologist observations remain authoritative.
        </p>
      </div>

      <div className="rounded-md border bg-white/70 dark:bg-background/40 px-2 py-1.5 space-y-1" data-testid="ai-input-preview-wrap">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <p className="text-[10px] text-muted-foreground" data-testid="ai-input-summary">
            {props.inputPreview ? (
              <>
                AI input: <span className="font-medium text-foreground">{composerInputSummaryLine(props.inputPreview)}</span>
                {props.inputPreview.screening ? " · screening study" : ""}
              </>
            ) : (
              "AI input not previewed yet — it is built from your confirmed findings."
            )}
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 text-[10px] gap-1"
            disabled={props.busy || props.isFinalized}
            onClick={() => {
              props.onPreview();
              setPreviewOpen(true);
            }}
            data-testid="ai-preview-input"
          >
            <Eye className="h-3 w-3" />
            Preview AI Input
          </Button>
        </div>
        <p className="text-[10px] text-muted-foreground" data-testid="ai-input-provider">
          Generate will use: <span className="font-medium text-foreground">{liveProviderLabel}</span>
          {props.inputPreview ? (
            <>
              {" · "}frozen in this preview:{" "}
              <span className="font-medium text-foreground">{props.inputPreview.providerLabel}</span>
            </>
          ) : null}
        </p>
        {props.inputPreview && previewOpen && (
          <div className="space-y-1" data-testid="ai-input-preview">
            <p className="text-[10px] font-medium text-foreground">
              Clinical snapshot preview — what CARE freezes and composes from. This is not the
              provider-bound payload: a cloud request passes CARE&apos;s PHI gate on top of it,
              which can redact text or refuse the send.
            </p>
            <pre className="max-h-56 overflow-y-auto whitespace-pre-wrap rounded bg-muted/60 p-2 text-[10px] leading-4">
              {props.inputPreview.text}
            </pre>
            <p className="text-[10px] text-muted-foreground">
              Nothing has been sent. Generating always builds a fresh frozen snapshot; if anything
              clinical changes, this preview is dropped and an earlier draft becomes stale.
              {" · "}revision {props.inputPreview.reportRevision} · input {props.inputPreview.inputHash}
            </p>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 text-[10px] gap-1"
              onClick={() => setPreviewOpen(false)}
            >
              <EyeOff className="h-3 w-3" /> Hide
            </Button>
          </div>
        )}
      </div>

      <div className="flex flex-wrap gap-1.5">
        <Button
          type="button"
          size="sm"
          className="h-8 text-xs gap-1"
          disabled={
            props.busy ||
            props.isFinalized ||
            !!refusing ||
            (effectiveMode === "SELECTED_IMAGES" && selectedImagesDisabled) ||
            (imageConsentRequired && !props.imageConsentConfirmed)
          }
          title={
            refusing
              ? composeIntentLine(refusing)
              : effectiveMode === "SELECTED_IMAGES" && selectedImagesDisabled
                ? "No images are ticked for this draft — tick them in the Key Images rail under the viewer"
                : imageConsentRequired && !props.imageConsentConfirmed
                  ? "Confirm the cloud image transmission above before drafting"
                  : undefined
          }
          onClick={props.onCompose}
          data-testid="compose-in-background"
        >
          {props.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Bot className="h-3.5 w-3.5" />}
          {effectiveMode === "SELECTED_IMAGES" ? "Draft with Selected Images" : "Generate Professional Report"}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-8 text-xs"
          disabled={props.busy || props.isFinalized}
          onClick={props.onImpression}
          title="Generate Impression is always text-only"
        >
          Generate Impression
        </Button>
        {props.job && ["QUEUED", "COMPOSING"].includes(props.job.status) && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 text-xs gap-1"
            onClick={props.onComposeCancel}
            data-testid="ai-compose-cancel"
            title="Stop this job — nothing has been written to the report"
          >
            <X className="h-3.5 w-3.5" /> Cancel
          </Button>
        )}
        {props.job && <ComposeElapsedTicker job={props.job} />}
        {props.job && ["READY", "STALE_READY"].includes(props.job.status) && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-8 text-xs"
            onClick={() => props.onToggleReview(!props.reviewOpen)}
          >
            {props.reviewOpen ? "Hide Review" : "Review Draft"}
          </Button>
        )}
      </div>

      <div className="space-y-1" data-testid="ai-micro-command-wrap">
        <label htmlFor="ai-micro-command" className="block text-[10px] font-medium text-muted-foreground">
          Refine Report — tell CARE AI what to change
        </label>
        <div className="flex gap-1.5 items-end">
          <textarea
            id="ai-micro-command"
            className="flex-1 min-h-[4.5rem] max-h-[10.5rem] resize-none rounded-md border bg-background px-2 py-1.5 text-xs leading-5 overflow-y-auto"
            rows={3}
            placeholder="e.g. Make it more professional · organise the findings by level · add the canal measurement table · shorten the impression · remove the duplicated conclusion"
            value={props.microInstruction}
            onChange={(e) => {
              props.onMicroInstructionChange(e.target.value);
              const el = e.target;
              el.style.height = "auto";
              const maxPx = 10.5 * 16; // ~7 lines
              el.style.height = `${Math.min(Math.max(el.scrollHeight, 4.5 * 16), maxPx)}px`;
            }}
            onKeyDown={(e) => {
              if (shouldSubmitAiInstructionKey(e)) {
                e.preventDefault();
                e.stopPropagation();
                if (!props.isFinalized && props.microInstruction.trim()) props.onMicroSubmit();
              }
            }}
            disabled={props.isFinalized}
            data-testid="ai-micro-command"
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 text-xs shrink-0"
            disabled={props.isFinalized || !props.microInstruction.trim()}
            onClick={props.onMicroSubmit}
            data-testid="ai-micro-run"
          >
            Refine Report
          </Button>
        </div>
        <p className="text-[10px] text-muted-foreground">Ctrl/⌘+Enter to run · Enter for a new line</p>
      </div>

      {foreignStudy && props.job && (
        <div
          className="rounded-md border border-amber-300 bg-amber-50 text-amber-950 p-2 text-[11px]"
          data-testid="ai-foreign-study-guard"
        >
          <p className="font-semibold">AI draft for a different study</p>
          <p>
            This draft was composed for worklist #{props.job.worklistId}, not the study open now.
            Nothing of it is shown or applied here — switch to that study to review it.
          </p>
        </div>
      )}

      {!foreignStudy && props.job?.safeError && props.job.status === "FAILED" && (() => {
        // The machine key is the audit row's identifier, so it stays visible — but it is
        // no longer the whole sentence. A radiologist has to learn from this panel which
        // door is shut and what to click, not that some string called
        // `cloud_image_sources_not_attested` exists.
        const said = describeComposeFailure(props.job.safeError, provenance.degradedReason, {
          imagesLoaded: provenance.imagesLoaded,
        });
        return (
          <div
            className="rounded-md border border-red-200 bg-red-50 px-2 py-1.5 text-[11px] text-red-950 space-y-0.5"
            data-testid="ai-compose-failed"
            role="alert"
          >
            <p className="font-semibold">{said.headline}</p>
            {said.action && <p>{said.action}</p>}
            <p className="text-[10px] text-red-800">
              The report is unchanged.
              {said.serverDetail ? ` ${said.serverDetail}` : ""}
              {said.code ? ` (${said.code})` : ""}
            </p>
          </div>
        );
      })()}

      {!foreignStudy && props.job?.status === "FAILED" && (provenance.warnings?.length ?? 0) > 0 && (
        <div className="rounded-md border border-red-300 bg-red-50 text-red-950 p-2 text-[11px] space-y-0.5" data-testid="ai-compose-failure-reason">
          <p className="font-semibold">Why CARE refused this draft</p>
          <ul className="list-disc pl-4">
            {provenance.warnings!.slice(0, 6).map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      )}

      {!foreignStudy && props.job?.status === "STALE_READY" && (
        <div className="rounded-md border border-orange-300 bg-orange-50 text-orange-950 p-2 text-[11px]">
          <strong>STALE</strong> — report, observations, study context, or image selection changed since this draft. Compare or Regenerate. Blind apply is blocked.
        </div>
      )}

      {!foreignStudy && isFallbackDraft && ["READY", "STALE_READY"].includes(props.job?.status ?? "") && (
        <div
          className="rounded-md border border-amber-300 bg-amber-50 text-amber-950 p-2 text-[11px]"
          data-testid="ai-fallback-draft-warning"
        >
          <p className="font-semibold">FALLBACK DRAFT</p>
          <p>{fallbackReason || DETERMINISTIC_FALLBACK_WARNING}</p>
          <p className="text-[10px] text-amber-800/90 mt-0.5">
            {fallbackReason
              ? "Review/apply still available."
              : "Configure Local AI → Report Composer model (e.g. qwen3:14b) to use Ollama. Review/apply still available."}
          </p>
        </div>
      )}

      {warningList.length > 0 && (
        <div className="rounded-md border border-amber-300 bg-amber-50 text-amber-950 p-2 text-[11px] space-y-0.5" data-testid="ai-validation-warnings">
          {/* The list is capped so a long validation run cannot push Apply off the panel, but the
              cap used to hide its own remainder: measured in Chromium on a twelve-warning draft,
              eight rendered, four were simply not there, and the panel read as a complete review.
              A contradiction the radiologist cannot see is a contradiction silently accepted, so
              the remainder is counted in the heading and one click opens it. */}
          <p className="font-semibold" data-testid="ai-validation-warnings-heading">
            Validation warnings
            {warningsExpanded
              ? ` — all ${warningList.length} shown`
              : warningList.length > WARNING_RENDER_CAP
                ? ` (showing ${WARNING_RENDER_CAP} of ${warningList.length})`
                : warningList.length > 1
                  ? ` (${warningList.length})`
                  : ""}
          </p>
          <ul className="list-disc pl-4">
            {(warningsExpanded ? warningList : warningList.slice(0, WARNING_RENDER_CAP)).map((w) => (
              <li key={w} data-testid="ai-validation-warning-item">{w}</li>
            ))}
          </ul>
          {warningList.length > WARNING_RENDER_CAP && (
            <button
              type="button"
              onClick={() => setWarningsExpanded((v) => !v)}
              className="underline font-medium hover:text-amber-900"
              data-testid="ai-validation-warnings-toggle"
            >
              {warningsExpanded ? "Show fewer warnings" : `Show ${warningList.length - WARNING_RENDER_CAP} more warnings`}
            </button>
          )}
        </div>
      )}

      {!foreignStudy && (props.job?.draft?.unresolvedQuestions?.length ?? 0) > 0 && (
        <div className="rounded-md border border-sky-300 bg-sky-50 text-sky-950 p-2 text-[11px] space-y-0.5" data-testid="ai-unresolved-questions">
          <p className="font-semibold">CARE AI did not guess — it is asking you</p>
          <ul className="list-disc pl-4">
            {props.job!.draft!.unresolvedQuestions!.slice(0, 8).map((q) => (
              <li key={q}>{q}</li>
            ))}
          </ul>
        </div>
      )}

      {props.reviewOpen && props.job && !foreignStudy && (
        <div className="space-y-2 border-t pt-2" data-testid="ai-report-review">
          <div className="text-[10px] text-muted-foreground space-y-0.5" data-testid="ai-compose-provenance">
            <p>
              Provenance: {provenance.aiMode === "SELECTED_IMAGES" ? "Selected images" : "Observations only"}
              {provenance.model ? ` · model ${provenance.model}` : props.job.model ? ` · model ${props.job.model}` : ""}
              {provenance.personaVersion ? ` · ${provenance.personaVersion}` : ""}
              {typeof provenance.imagesLoaded === "number" ? ` · images loaded ${provenance.imagesLoaded}` : ""}
            </p>
            <p data-testid="ai-compose-reference-knowledge">{referenceKnowledgeLine(provenance)}</p>
            <p className="font-medium text-foreground">
              {isFallbackDraft ? "Fallback Draft — Requires Radiologist Review" : "AI Draft — Requires Radiologist Review"}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 text-[10px] gap-1"
              onClick={() => props.onToggleShowChanges(!props.showAiChanges)}
            >
              {props.showAiChanges ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
              {props.showAiChanges ? "Show AI Changes: ON" : "Show AI Changes: OFF"}
            </Button>
            <Button type="button" size="sm" variant="outline" className="h-7 text-[10px]" disabled={props.reviewBusy || props.isFinalized} onClick={props.onAcceptAll}>
              {props.reviewBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : null} Accept Revision
            </Button>
            <Button type="button" size="sm" variant="outline" className="h-7 text-[10px]" disabled={props.reviewBusy || props.isFinalized} onClick={props.onRejectAll}>
              Reject all
            </Button>
            <Button type="button" size="sm" variant="outline" className="h-7 text-[10px] gap-1" disabled={props.busy || props.isFinalized} onClick={props.onRegenerate}>
              <RefreshCw className="h-3 w-3" /> Regenerate
            </Button>
            <Button type="button" size="sm" variant="ghost" className="h-7 text-[10px] gap-1 text-red-700" disabled={props.reviewBusy || props.isFinalized} onClick={props.onDiscard}>
              <Trash2 className="h-3 w-3" /> Discard Revision
            </Button>
          </div>

          <div className="max-h-64 overflow-y-auto space-y-2">
            {(props.job.trackedChanges ?? []).map((c) => (
              <ChangeRow
                key={c.id}
                c={c}
                showColors={props.showAiChanges}
                disabled={props.isFinalized}
                onAccept={() => props.onAcceptChange(c.id)}
                onReject={() => props.onRejectChange(c.id)}
                onEditText={(text) => props.onEditTextChange(c.id, text)}
              />
            ))}
            {(props.job.trackedChanges ?? []).length === 0 && (
              <div className="text-[11px] text-muted-foreground space-y-1">
                <p className="font-medium">AI PROPOSED — this draft carries no tracked changes</p>
                <div className="max-h-40 overflow-y-auto rounded bg-muted/40 p-1.5 space-y-1">
                  <p><span className="text-muted-foreground">AI proposed findings:</span> {props.job.proposedFindings ?? ""}</p>
                  <p><span className="text-muted-foreground">AI proposed impression:</span> {props.job.proposedImpression ?? ""}</p>
                  {Boolean(props.job.proposedRecommendation) && (
                    <p><span className="text-muted-foreground">AI proposed recommendation:</span> {props.job.proposedRecommendation}</p>
                  )}
                </div>
                <p className="text-[10px]">Every row above is the AI&apos;s text. Your current report text is untouched until Apply.</p>
              </div>
            )}
          </div>

          <Button
            type="button"
            className="w-full h-8 text-xs"
            disabled={!canApply}
            onClick={props.onApply}
            data-testid="ai-apply-accepted"
          >
            Apply accepted changes
          </Button>
          <p className="text-[10px] text-muted-foreground">
            Print / PDF always use accepted black text only. Review colors never leave this panel.
          </p>
        </div>
      )}
    </div>
  );
}
