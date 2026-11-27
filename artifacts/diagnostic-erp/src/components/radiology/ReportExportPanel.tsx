/**
 * ReportExportPanel — Classic / Premium layout, style prefs, live preview,
 * and Word/PDF export controls for the reporting workspace.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { FileDown, Printer, RefreshCw, Eye, Maximize2, ShieldCheck, ImageOff } from "lucide-react";
import { api } from "@/lib/fetchApi";
import { useKeyedDebouncedValue } from "@/hooks/useDebouncedValue";
import { finalizePrintPreviewHtml } from "@/lib/radiologyReportPrintLiveMerge";
import type { FieldProvenanceMap } from "@/lib/reportFieldMerge";
import ReportLayoutQuickSelect, {
  type ReportLayoutKey,
  reportLayoutTemplateQuery,
} from "@/components/radiology/ReportLayoutQuickSelect";
import type {
  ReportHeadingCase,
  ReportImpressionStyle,
} from "@/lib/radiologyReportPreviewHtml";
import {
  FONT_SIZE_CHOICES,
  MAX_PRINT_FORMAT_STEPS,
  NO_PRINT_FORMAT_ADJUSTMENT,
  printFormatQuery,
  type FormatField,
  type PrintFormatAdjustment,
} from "@/lib/reportPrintFormat";
import { loadPrintSettings } from "@/lib/reportPdfGenerator";
import {
  countPaintedKeyImages,
  describePageCount,
  pageCountQueryUrl,
  type PageCountAnswer,
  type PageCountReadout,
  type PageCountTone,
} from "@/lib/reportPageCount";
import { readWordPaper, writeWordPaper, type WordPaper } from "@/lib/wordPaperPreference";

/**
 * When the real print button appears.
 *
 * A draft id used to be required, but the handler saves the draft itself — so on
 * a study nobody has touched yet, the one action that reaches paper was missing
 * for the first thirty seconds, which is about how long a normal report takes to
 * read.
 *
 * U23 — a signed report keeps its print button too: runPrintLikeFinal routes
 * it to the frozen signed artifact (see the comment inside the helper).
 */
export function canPrintLikeFinal(input: {
  onPrintLikeFinal?: (() => void | Promise<unknown>) | null;
}): boolean {
  // U23 — the signed-report gate moved OUT of this helper on purpose. The old
  // rule hid the print button once a report was signed, but runPrintLikeFinal
  // (useWorkspaceExportShare) already routes an authorized report to the
  // server-frozen signed artifact and refuses to live-merge over it — the gate
  // only removed the affordance and sent the radiologist to Report Hub for a
  // reprint. The button now stays; the artifact routing stays pinned in
  // reportPrintRoute.test.ts ("a signed report prints the artifact that was
  // signed").
  return Boolean(input.onPrintLikeFinal);
}

/** One A4 page at 96dpi — minimum preview height when measurement is unavailable. */
const MIN_PREVIEW_PAGE_PX = 1122;
/** E-13 — where the last-used export format (Word vs PDF) is remembered. */
const LAST_EXPORT_FORMAT_KEY = "radiology_export_last_format";

/** Section-9 preview debounce: keystrokes settle before the preview refetches
 *  (and re-saves the draft). Same window as the findings editor's own mirror. */
const SERVER_PREVIEW_TEXT_DEBOUNCE_MS = 350;

function measureIframeDocHeight(iframe: HTMLIFrameElement | null): number {
  if (!iframe) return MIN_PREVIEW_PAGE_PX;
  try {
    const doc = iframe.contentDocument;
    if (!doc) return MIN_PREVIEW_PAGE_PX;
    const pages = doc.querySelectorAll(".care-doc-page");
    if (pages.length > 0) {
      let total = 0;
      pages.forEach((p) => {
        total += (p as HTMLElement).offsetHeight || 0;
      });
      if (total > 0) return Math.max(total, MIN_PREVIEW_PAGE_PX);
    }
    return Math.max(
      doc.body?.scrollHeight ?? 0,
      doc.body?.offsetHeight ?? 0,
      doc.documentElement?.scrollHeight ?? 0,
      doc.documentElement?.offsetHeight ?? 0,
      MIN_PREVIEW_PAGE_PX,
    );
  } catch {
    return MIN_PREVIEW_PAGE_PX;
  }
}

/** Wheel on nested workspace columns is stolen by parents — drive scrollTop on the pane. */
function usePreviewWheelScroll(
  ref: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  deps: unknown[],
) {
  useEffect(() => {
    if (!enabled) return;
    const el = ref.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (el.scrollHeight <= el.clientHeight + 1) return;
      e.preventDefault();
      e.stopPropagation();
      el.scrollTop += e.deltaY;
    };
    el.addEventListener("wheel", onWheel, { passive: false, capture: true });
    return () => el.removeEventListener("wheel", onWheel, { capture: true });
  }, [enabled, ref, ...deps]);
}

export type ReportExportPanelProps = {
  draftId: number | null;
  linkedReportId?: number | null;
  /**
   * X-9 — whether the linked row is SIGNED. The preview's live merge used to
   * gate on `Boolean(linkedReportId)` (has a row), conflating finalized-but-
   * unsigned rows with signed ones — so the preview refused the merge exactly
   * on the studies still being revised, while the print door live-merges them.
   * Signed rows keep the frozen artifact (no merge); unsigned rows merge live,
   * like the print door.
   */
  linkedReportSigned?: boolean;
  /**
   * E-10 — paper copies the SERVER has recorded (report_shares, channel
   * "print"). Shown beside Print as "printed ×N" so a reprint is visible
   * instead of silent; refreshed by the print door's afterprint.
   */
  printShareCount?: number;
  previewHtml: string;
  reportLayout: ReportLayoutKey;
  clinicActiveLayout?: string | null;
  onLayoutChange: (key: ReportLayoutKey) => void;
  headingCase: ReportHeadingCase;
  onHeadingCaseChange: (v: ReportHeadingCase) => void;
  impressionStyle: ReportImpressionStyle;
  onImpressionStyleChange: (v: ReportImpressionStyle) => void;
  onExportWord: () => void | Promise<void>;
  onExportPdf: () => void | Promise<void>;
  /** Draft-only: open print preview without the DRAFT watermark. */
  onPrintLikeFinal?: () => void | Promise<void>;
  /** Double-click preview → jump to an editor section in the workspace. */
  onEditSection?: (field: "clinicalHistory" | "technique" | "findings" | "impression" | "recommendation") => void;
  /** Sign/finalize from the enlarged preview (same action as workspace header). */
  onFinalize?: () => void | Promise<void>;
  finalizeDisabled?: boolean;
  finalizeLabel?: string;
  exportingWord?: boolean;
  exportingPdf?: boolean;
  printingLikeFinal?: boolean;
  disabled?: boolean;
  /** Selected image refs — hydrate preview when Orthanc is unreachable from the API. */
  imageRefs?: import("@/lib/reportImageRefs").ReportImageRef[];
  frozenKeyImages?: import("./FrozenKeyImagesRail").FrozenKeyImage[];
  dicomWebBase?: string | null;
  /** Toggle CARE letterpad header (logo + address) on/off for pre-printed letterheads. */
  showLetterpadHeader?: boolean;
  onShowLetterpadHeaderChange?: (v: boolean) => void;
  /**
   * Per-report typography adjustment, in steps relative to the clinic's Style
   * settings. Sent to the server on the preview URL, which is the only place a
   * size can actually take effect: this iframe shows server-rendered HTML.
   */
  printFormat?: PrintFormatAdjustment;
  /** True once a signature is on record — the report prints as it was signed. */
  printFormatLocked?: boolean;
  onPrintFormatStep?: (field: FormatField, delta: number) => void;
  /** The same field written absolutely, for the size picker. Both writers land in the
   *  one `PrintFormatAdjustment` every door reads, which is what makes this a pathway
   *  rather than a second control. */
  onPrintFormatSet?: (field: FormatField, value: number) => void;
  /** Live editor body merged into server print HTML (unsaved typing still prints). */
  livePrintBodyHtml?: string;
  findingsText?: string;
  impressionText?: string;
  findingsProvenance?: FieldProvenanceMap;
  impressionProvenance?: FieldProvenanceMap;
  /** Client canonical demography — patches the letterpad block (AGE/SEX,
   *  REFD. BY, DATE and the UHID/ACCESSION identifiers) on preview. Callers
   *  must pass `uhid`/`patientId`/`accessionNumber` too: the patch rebuilds
   *  the whole table, so identifiers left out here are stripped from the
   *  on-screen preview even though the server HTML (and the durable PDF)
   *  print them. */
  demography?: {
    patientName?: string | null;
    age?: string | null;
    sex?: string | null;
    referringDoctor?: string | null;
    studyDate?: string | null;
    uhid?: string | null;
    patientId?: string | null;
    accessionNumber?: string | null;
    /** P1-1/P2-5 — the corrected study description and the DOB reach the
     *  fallback preview header and the patched letterpad row. */
    studyDescription?: string | null;
    dateOfBirth?: string | null;
  };
  /** Save draft before fetching server print layout (keeps DB in sync). */
  onEnsureDraftSaved?: () => Promise<number | null>;
  /**
   * Fold this column away. The preview is a column of its own now, so closing it is a
   * layout action owned by the column, not a flag inside the panel: this panel is
   * mounted exactly while the column is open, and the strip that reopens it is the
   * column's.
   */
  onCollapseColumn?: () => void;
};

/**
 * One −/+ pair for a report-scoped typography step, with the current step as
 * the reset button.
 *
 * `0` means "whatever the clinic's Style settings say", so the number in the
 * middle is a deviation from Settings rather than an absolute size — and
 * clicking it removes the deviation. Nothing is persisted here: see
 * `lib/reportPrintFormat` for why the adjustment is session-scoped and keyed
 * to one report.
 */
function FormatStepper({
  label,
  hint,
  steps,
  locked,
  onStep,
  testId,
}: {
  label: string;
  hint: string;
  steps: number;
  locked: boolean;
  onStep: (delta: number) => void;
  testId: string;
}) {
  const caption = locked
    ? "This report is signed, so it prints exactly as it was signed."
    : hint;
  const small = "h-6 w-5 px-0 text-[11px] leading-none";
  return (
    <span className="inline-flex items-center gap-0.5" data-testid={testId} title={caption}>
      <span className="text-[10px] text-muted-foreground">{label}</span>
      <Button
        size="sm"
        variant="ghost"
        className={small}
        disabled={locked || steps <= -MAX_PRINT_FORMAT_STEPS}
        onClick={() => onStep(-1)}
        aria-label={`${label}: smaller`}
      >
        &minus;
      </Button>
      <Button
        size="sm"
        variant={steps === 0 ? "ghost" : "outline"}
        className="h-6 w-7 px-0 text-[10px] tabular-nums"
        disabled={locked || steps === 0}
        onClick={() => onStep(-steps)}
        aria-label={`${label}: ${steps === 0 ? "at the Settings default" : "back to the Settings default"}`}
      >
        {steps > 0 ? `+${steps}` : steps}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        className={small}
        disabled={locked || steps >= MAX_PRINT_FORMAT_STEPS}
        onClick={() => onStep(1)}
        aria-label={`${label}: larger`}
      >
        +
      </Button>
    </span>
  );
}

/**
 * The size of THIS report's prose, chosen from one list instead of pressed for.
 *
 * WHY A PICKER AND NOT THE STEPPER. The owner's ask was a font that is "choosable
 * from UI" to make reports fit one page and never more than two. The ± stepper
 * already reached every door, but reaching the extremes from Settings takes eight
 * presses, and the range is only nine wide. One list shows all nine at once.
 *
 * WHY THE OPTIONS ARE STEPS AND NOT POINTS. Every door adds the choice to its OWN
 * base — the print page's prose, the .docx's 12 pt and the draft PDF's Style tier
 * are different sizes at zero, by the clinic's own settings — so an option labelled
 * "11 pt" would be true on one sheet and false on two. What is identical on all
 * four is the move: one step is one CSS px of prose, stated in each option's title.
 *
 * It writes the same `fontSizeSteps` the ± wrote, through `onPrintFormatSet`, so
 * nothing downstream changed: the preview URL, the print page, the size frozen at
 * sign time, the Word sheet and the draft PDF all read the one field.
 */
export function FormatSizePicker({
  label,
  hint,
  steps,
  locked,
  onChoose,
  testId,
}: {
  label: string;
  hint: string;
  steps: number;
  locked: boolean;
  onChoose: (value: number) => void;
  testId: string;
}) {
  const caption = locked
    ? "This report is signed, so it prints exactly as it was signed."
    : hint;
  return (
    <span className="inline-flex items-center gap-1" data-testid={testId} title={caption}>
      <span className="text-[10px] text-muted-foreground">{label}</span>
      <select
        className="h-6 rounded border bg-background px-1 text-[10px] tabular-nums"
        data-testid={`${testId}-select`}
        disabled={locked}
        value={String(steps)}
        onChange={(e) => onChoose(Number(e.target.value))}
        aria-label={`${label} for this report, in steps from the clinic's Style setting`}
      >
        {FONT_SIZE_CHOICES.map((choice) => (
          <option key={choice.steps} value={String(choice.steps)} title={choice.description}>
            {choice.label}
          </option>
        ))}
      </select>
    </span>
  );
}

/**
 * The pages this document will print on, beside the control that changes it.
 *
 * The words come from `describePageCount`, the only place allowed to decide what
 * the number means; this is the colour and the tooltip. One page in green is the
 * clinic's goal, two in amber is inside its rule, three or more in red is the rule
 * broken, and a refusal says so in the server's own named reason instead of
 * leaving the field blank next to a stepper he would then have to press blind.
 */
const PAGE_COUNT_TONE_CLASS: Record<PageCountTone, string> = {
  fits: "border-emerald-300 bg-emerald-50 text-emerald-800",
  tight: "border-amber-300 bg-amber-50 text-amber-900",
  over: "border-rose-300 bg-rose-50 text-rose-900 font-semibold",
  pending: "border-slate-200 bg-slate-50 text-slate-500",
  refused: "border-slate-300 bg-slate-100 text-slate-700",
};

export function PageCountChip({ readout }: { readout: PageCountReadout | null }) {
  if (!readout) return null;
  return (
    <span
      role="status"
      aria-live="polite"
      title={readout.detail}
      data-testid="report-page-count"
      data-tone={readout.tone}
      className={`inline-flex h-6 items-center rounded border px-1.5 text-[10px] leading-none tabular-nums ${PAGE_COUNT_TONE_CLASS[readout.tone]}`}
    >
      {readout.label}
    </span>
  );
}

export default function ReportExportPanel({
  draftId,
  linkedReportId,
  linkedReportSigned,
  printShareCount = 0,
  previewHtml,
  reportLayout,
  clinicActiveLayout,
  onLayoutChange,
  headingCase,
  onHeadingCaseChange,
  impressionStyle,
  onImpressionStyleChange,
  onExportWord,
  onExportPdf,
  onPrintLikeFinal,
  onEditSection,
  onFinalize,
  finalizeDisabled,
  finalizeLabel = "Finalize",
  exportingWord,
  exportingPdf,
  printingLikeFinal,
  disabled,
  imageRefs = [],
  frozenKeyImages = [],
  dicomWebBase = null,
  showLetterpadHeader = true,
  onShowLetterpadHeaderChange,
  printFormat = NO_PRINT_FORMAT_ADJUSTMENT,
  printFormatLocked = false,
  onPrintFormatStep,
  onPrintFormatSet,
  livePrintBodyHtml = "",
  findingsText = "",
  impressionText = "",
  findingsProvenance,
  impressionProvenance,
  demography,
  onEnsureDraftSaved,
  onCollapseColumn,
}: ReportExportPanelProps) {
  // The layout/style drawer opens closed: the rendered report is what he looks at while
  // he reads, and the controls that produce it are touched once per report.
  const [open, setOpen] = useState(false);
  const [previewRefresh, setPreviewRefresh] = useState(0);
  const [enlarged, setEnlarged] = useState(false);
  const [previewZoom, setPreviewZoom] = useState(1);
  const [editPickerOpen, setEditPickerOpen] = useState(false);
  const [docHeightPx, setDocHeightPx] = useState(MIN_PREVIEW_PAGE_PX);
  // E-13 — last-used export format (Word vs PDF). Read once on mount; an
  // unknown stored value falls back to Word, the long-standing first button.
  const [lastExportFormat, setLastExportFormat] = useState<"word" | "pdf">(() => {
    try {
      return window.localStorage.getItem(LAST_EXPORT_FORMAT_KEY) === "pdf" ? "pdf" : "word";
    } catch {
      return "word";
    }
  });
  // Which sheet the Word copy goes on. Read once on mount, from the same
  // per-browser store as the format above; anything unusable means the pad.
  // The export door re-reads it at the click, so this copy only has to show it.
  const [wordPaper, setWordPaper] = useState<WordPaper>(() => readWordPaper());
  const inlineScrollRef = useRef<HTMLDivElement>(null);
  const enlargedScrollRef = useRef<HTMLDivElement>(null);
  const inlineIframeRef = useRef<HTMLIFrameElement>(null);
  const enlargedIframeRef = useRef<HTMLIFrameElement>(null);

  const syncPreviewHeight = useCallback((iframe: HTMLIFrameElement | null) => {
    const h = measureIframeDocHeight(iframe);
    setDocHeightPx((prev) => Math.max(prev, h));
    if (iframe) iframe.style.height = `${h}px`;
  }, []);

  const editSections: Array<{ field: "clinicalHistory" | "technique" | "findings" | "impression" | "recommendation"; label: string }> = [
    { field: "clinicalHistory", label: "History" },
    { field: "technique", label: "Technique" },
    { field: "findings", label: "Findings" },
    { field: "impression", label: "Impression" },
    { field: "recommendation", label: "Recommendation" },
  ];

  const handlePreviewDoubleClick = () => {
    if (onEditSection) {
      setEditPickerOpen(true);
      setEnlarged(true);
      return;
    }
    setEnlarged(true);
  };

  /** Print Preview opens the enlarged layout iframe — never auto-print.
   *  "Print like final" is a separate button (onPrintLikeFinal). */
  const handlePrintPreviewOrEnlarge = (alsoOpenPanel = false) => {
    if (alsoOpenPanel) setOpen(true);
    setEnlarged(true);
  };

  const jumpToSection = (field: "clinicalHistory" | "technique" | "findings" | "impression" | "recommendation") => {
    onEditSection?.(field);
    setEditPickerOpen(false);
    setEnlarged(false);
  };

  const serverPreviewUrl = useMemo(() => {
    const templateQs = reportLayoutTemplateQuery(reportLayout);
    const styleQs = `impressionStyle=${encodeURIComponent(impressionStyle)}`;
    // A signed report prints as it was signed. The server would drop the nudge
    // anyway; not sending it keeps a locked report's URL exactly what it was
    // before this control existed, so the cache key does not churn either.
    const formatQs = printFormatLocked ? "" : printFormatQuery(printFormat);
    // P3-3 — the Print-settings date switch reaches the server render too, so
    // a radiologist who hides dates on the local PDF does not see them
    // reappear on the preview.
    const printSettings = loadPrintSettings();
    const dateQs = printSettings.header.showDate === false ? "&showDate=false" : "";
    if (linkedReportId) {
      return `/api/patient-reports/${linkedReportId}/print?preview=true&${templateQs}&${styleQs}${formatQs}${dateQs}`;
    }
    if (draftId) {
      // P3-7 — the preview asks for likeFinal=true: it shows exactly what
      // "Print like final" prints (PREVIEW stamp, no DRAFT watermark), instead
      // of a watermark it outgrew the moment the print door stopped using it.
      return `/api/radiology/report-generator/drafts/${draftId}/print-preview?likeFinal=true&${templateQs}&${styleQs}${formatQs}${dateQs}`;
    }
    return null;
  }, [draftId, linkedReportId, reportLayout, impressionStyle, printFormat, printFormatLocked]);

  // FEW-CLICKS (pass 2), Section-9 preview debounce: the queryKey used to carry
  // the raw editor texts, so EVERY keystroke in Findings/Impression (or a
  // demography text box) minted a new key — an immediate server refetch PLUS a
  // draft save (queryFn's onEnsureDraftSaved) per keypress. The preview is a
  // side panel reading the SAVED draft; it needs settle-freshness, not
  // keystroke-freshness. The text parts of the key debounce; deliberate acts
  // keep refetching at once (picker add/remove → imageRefs/frozenKeyImages,
  // manual refresh → previewRefresh, layout controls → serverPreviewUrl). The
  // queryFn below still merges the LIVE texts, so a fetch that does run can
  // never render behind the editor.
  //
  // RE-AUDIT pass 3: the debounce is IDENTITY-KEYED. serverPreviewUrl
  // (draftId / linkedReportId) flushes the moment the study switches, but a
  // plain debounce kept the PREVIOUS study's texts in the key for the 350 ms
  // settle window — so every in-workspace study switch minted the mixture
  // key [study-B URL, study-A texts], paid a second round-trip when the
  // debounce landed (plus a second onEnsureDraftSaved server save), and
  // cached a render under a pairing that describes no real report. Keying
  // by the saved artifact this preview reads makes the texts ADOPT on the
  // switch and debounce only within one report.
  const previewIdentityKey = `${linkedReportId ? "r" : "d"}-${linkedReportId ?? draftId ?? "none"}`;
  const debouncedLivePrintBodyHtml = useKeyedDebouncedValue(livePrintBodyHtml, previewIdentityKey, SERVER_PREVIEW_TEXT_DEBOUNCE_MS);
  const debouncedFindingsText = useKeyedDebouncedValue(findingsText, previewIdentityKey, SERVER_PREVIEW_TEXT_DEBOUNCE_MS);
  const debouncedImpressionText = useKeyedDebouncedValue(impressionText, previewIdentityKey, SERVER_PREVIEW_TEXT_DEBOUNCE_MS);
  const demographyKey = demography
    ? [
        demography.patientName ?? "",
        demography.age ?? "",
        demography.sex ?? "",
        demography.referringDoctor ?? "",
        demography.studyDate ?? "",
        demography.uhid ?? "",
        demography.patientId ?? "",
        demography.accessionNumber ?? "",
        // X-1 — the P1-1/P2-5 identity row rides the debounce key too: without
        // these two members, correcting STUDY or DOB on the demography card
        // changed nothing on the preview until some unrelated text edit fired
        // the debounce, and the radiologist finalized against a stale identity
        // row — the exact case the identity row exists to catch.
        demography.studyDescription ?? "",
        demography.dateOfBirth ?? "",
      ].join("\u0000")
    : "";
  const debouncedDemographyKey = useKeyedDebouncedValue(demographyKey, previewIdentityKey, SERVER_PREVIEW_TEXT_DEBOUNCE_MS);

  const { data: serverHtml, isFetching: serverLoading, refetch } = useQuery<string>({
    queryKey: [
      "report-export-server-preview",
      serverPreviewUrl,
      previewRefresh,
      imageRefs,
      linkedReportId ? null : frozenKeyImages,
      debouncedLivePrintBodyHtml,
      debouncedFindingsText,
      debouncedImpressionText,
      debouncedDemographyKey,
    ],
    queryFn: async () => {
      await onEnsureDraftSaved?.();
      const raw = await api.get<string>(serverPreviewUrl!);
      if (typeof raw !== "string") return "";
      return finalizePrintPreviewHtml(raw, {
        livePrintBodyHtml,
        findingsText,
        impressionText,
        findingsProvenance,
        impressionProvenance,
        dicomWebBase,
        imageRefs,
        frozenKeyImageIdentities: frozenKeyImages
          .filter((img) => img.includeInReport)
          .map((img) => ({ sopInstanceUid: img.sopInstanceUid ?? null, frameNumber: img.frameNumber ?? null })),
        demography,
        // X-9 — signed artifacts must not be rewritten with live editor text or
        // images; an unsigned finalized row MAY be merged, matching the print
        // door (the old gate `Boolean(linkedReportId)` refused the merge for
        // unsigned rows too, so the preview lagged the editor exactly on the
        // studies the radiologist was still revising).
        authorizedArtifact: linkedReportSigned === true,
      });
    },
    // The pane is always mounted while this panel is, so the query is always worth
    // running; the enlarged dialog is the other consumer of the same HTML.
    enabled: enlarged || !!serverPreviewUrl,
    staleTime: 15_000,
  });

  const showServerLayout = !!serverPreviewUrl;
  const displayHtml = showServerLayout && serverHtml ? serverHtml : previewHtml;

  // The page-count readout beside `Font`. It is the preview URL the pane just
  // painted from with `pageCount=1` on it, so the number and the page are the
  // same document — same prose, same Style row, same frozen ± steps, same images
  // the server could resolve.
  //
  // Only while the layout drawer is open, and `retry: 0`: every answer costs the
  // server a Chromium render beside the clinic's PACS on one box, so a shut
  // drawer asks nothing and a refused count is reported rather than replayed.
  // The keys are the preview's own, so the count re-measures exactly when the
  // page it describes changes and not on every keystroke.
  const pageCountUrl = useMemo(() => pageCountQueryUrl(serverPreviewUrl), [serverPreviewUrl]);
  const {
    data: pageCountAnswer,
    isFetching: pageCountFetching,
    error: pageCountError,
  } = useQuery<PageCountAnswer>({
    queryKey: [
      "report-export-page-count",
      pageCountUrl,
      previewRefresh,
      imageRefs,
      linkedReportId ? null : frozenKeyImages,
      debouncedLivePrintBodyHtml,
      debouncedFindingsText,
      debouncedImpressionText,
      debouncedDemographyKey,
    ],
    queryFn: async () => {
      // Same order as the preview: save first, then measure, so the server is
      // counting the words on the screen rather than the last saved copy.
      await onEnsureDraftSaved?.();
      return await api.get<PageCountAnswer>(pageCountUrl!);
    },
    enabled: open && !!pageCountUrl,
    staleTime: 15_000,
    retry: 0,
  });

  const pageCountReadout = describePageCount({
    answer: pageCountAnswer ?? null,
    subject: linkedReportSigned === true ? "signed" : "draft",
    serverBacked: showServerLayout,
    counting: pageCountFetching || (!pageCountAnswer && !pageCountError),
    error: pageCountError,
    visibleKeyImageCount: countPaintedKeyImages(displayHtml),
  });

  useEffect(() => {
    setDocHeightPx(MIN_PREVIEW_PAGE_PX);
    const t = window.setTimeout(() => {
      syncPreviewHeight(inlineIframeRef.current);
      if (enlarged) syncPreviewHeight(enlargedIframeRef.current);
    }, 80);
    return () => window.clearTimeout(t);
  }, [displayHtml, enlarged, syncPreviewHeight]);

  // The pane is mounted whenever this panel is: it is a column of its own now, so no
  // drawer state can collapse it away while he is still reading it. The wheel guard is
  // keyed to the pane, not to the layout drawer under it.
  usePreviewWheelScroll(inlineScrollRef, true, [displayHtml, docHeightPx]);
  usePreviewWheelScroll(enlargedScrollRef, enlarged, [displayHtml, docHeightPx, previewZoom]);

  return (
    <div className="flex flex-col h-full min-h-0 border rounded-md bg-card shadow-sm" data-testid="report-export-panel">
      <div className="flex items-center justify-between gap-2 px-2 py-1.5 border-b bg-muted/30 flex-wrap">
        <div className="flex items-center gap-3 flex-wrap">
          <button
            type="button"
            className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground inline-flex items-center gap-1"
            onClick={() => setOpen((v) => !v)}
          >
            <Eye className="h-3 w-3" />
            Report layout & export {open ? "▾" : "▸"}
          </button>
          {/* Two toggles, not one: the rendered report and the controls that produce
              it are used at different moments. He watches the first while typing and
              touches the second once per report. */}
          {/* One control, not a private flag: the column it lives in decides whether the
              rendered report is on screen, and the strip that reopens it is the column's.
              The section copy inside the accordion passes no handler — and then renders
              no button, because a "Live preview" toggle that folds a column somewhere off
              this pane is a control with nothing behind it. */}
          {onCollapseColumn ? (
            <button
              type="button"
              className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground inline-flex items-center gap-1"
              onClick={onCollapseColumn}
              title="Hide the live rendered report column"
              data-testid="live-preview-collapse"
            >
              <Eye className="h-3 w-3" />
              Live preview ▾
            </button>
          ) : null}
        </div>
        <div className="flex items-center gap-1 flex-wrap">
          {/* E-13 — the last-used export format is the primary button (and stays
              first), so the common case is one click. Persisted beside the print
              settings, same per-browser convention. */}
          <Button
            size="sm"
            variant={lastExportFormat === "word" ? "default" : "outline"}
            className="h-6 text-[10px] px-2"
            disabled={disabled || exportingWord}
            onClick={() => {
              setLastExportFormat("word");
              window.localStorage.setItem(LAST_EXPORT_FORMAT_KEY, "word");
              void onExportWord();
            }}
            title={wordPaper === "pad"
              ? "Download as Word for the pre-printed CARE letter-pad — the top space stays empty, because the pad already carries the logo and centre name"
              : "Download as Word for plain paper — the file prints the CARE letterhead (logo, centre name, address) itself"}
            data-testid="export-word"
          >
            {exportingWord ? <RefreshCw className="h-3 w-3 mr-1 animate-spin" /> : <FileDown className="h-3 w-3 mr-1" />}
            Word
          </Button>
          {/* One control for the one thing that actually changes the Word sheet: which
              paper is in the printer. Kept beside the button it governs rather than
              buried in the settings drawer, and it governs Word only — the PDF and
              screen doors keep printing on plain paper with the letterhead, which is
              what the Header ON/OFF switch below is for. */}
          <Button
            size="sm"
            variant={wordPaper === "blank" ? "default" : "ghost"}
            className="h-6 text-[10px] px-2"
            disabled={disabled || exportingWord}
            onClick={() => {
              const next: WordPaper = wordPaper === "pad" ? "blank" : "pad";
              setWordPaper(next);
              writeWordPaper(next);
            }}
            aria-pressed={wordPaper === "blank"}
            title={wordPaper === "pad"
              ? "Word prints on the pre-printed pad: the header space is left blank. Click to switch to plain paper, where Word prints the logo, centre name and address itself."
              : "Word prints on plain paper and carries the CARE letterhead. Click to switch back to the pre-printed pad, whose own header must not be printed over."}
            data-testid="toggle-word-paper"
          >
            <FileDown className="h-3 w-3 mr-1" />
            {wordPaper === "pad" ? "Word on pad" : "Word on plain paper"}
          </Button>
          <Button
            size="sm"
            variant={lastExportFormat === "pdf" ? "default" : "outline"}
            className="h-6 text-[10px] px-2"
            disabled={disabled || exportingPdf}
            onClick={() => {
              setLastExportFormat("pdf");
              window.localStorage.setItem(LAST_EXPORT_FORMAT_KEY, "pdf");
              void onExportPdf();
            }}
            title="Download PDF including selected report images"
            data-testid="export-pdf"
          >
            {exportingPdf ? <RefreshCw className="h-3 w-3 mr-1 animate-spin" /> : <Printer className="h-3 w-3 mr-1" />}
            PDF
          </Button>
          {canPrintLikeFinal({ onPrintLikeFinal }) && (
            <Button
              size="sm"
              variant="outline"
              className="h-6 text-[10px] px-2"
              disabled={disabled || printingLikeFinal}
              onClick={() => void onPrintLikeFinal?.()}
              title={linkedReportId
                ? "Print the SIGNED report — the frozen artifact exactly as signed (U23: no Report Hub trip)"
                : "Print draft using final layout (no DRAFT watermark)"}
              data-testid="print-like-final"
            >
              {printingLikeFinal ? <RefreshCw className="h-3 w-3 mr-1 animate-spin" /> : <Printer className="h-3 w-3 mr-1" />}
              {linkedReportId ? "Print signed" : "Print like final"}
            </Button>
          )}
          {/* E-10 — the server's own record of paper copies (one report_shares
              row per signed-artifact print fetch). Visible instead of silent,
              and refreshed by the print door's afterprint. */}
          {printShareCount > 0 ? (
            <span
              className="text-[9px] font-medium rounded-full px-1.5 py-0.5 bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 whitespace-nowrap"
              title={`The server has recorded ${printShareCount} print share${printShareCount === 1 ? "" : "s"} for this report (report shares, channel "print").`}
              data-testid="print-share-count"
            >
              printed ×{printShareCount}
            </span>
          ) : null}
          {onFinalize ? (
            <Button
              size="sm"
              className="h-6 text-[10px] px-2 bg-emerald-600 hover:bg-emerald-700 text-white"
              disabled={disabled || finalizeDisabled}
              onClick={() => void onFinalize()}
              title="Sign and finalize this report"
              data-testid="report-layout-finalize-btn"
            >
              <ShieldCheck className="h-3 w-3 mr-1" />
              {finalizeLabel}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            className="h-6 text-[10px] px-2"
            onClick={() => handlePrintPreviewOrEnlarge(true)}
            title="Enlarge report layout preview (does not print)"
            data-testid="report-layout-preview-enlarge-header"
          >
            <Maximize2 className="h-3 w-3 mr-1" />
            Print Preview
          </Button>
        </div>
      </div>

      {/* The live rendered report, above the controls and outside them: this is
          the thing a radiologist watches while he types, so it must not be a
          sub-item of the layout drawer it shares a section with. Its width is his,
          remembered per monitor — see readPreviewPrefs(), and ReportLivePreviewColumn,
          which decides when the column fits beside the editors at all. */}
      {(
        // The rendered report is why this column exists, so it takes the height the
        // column has and scrolls on its own, beside the editors rather than under them.
        <div
          className="relative group flex flex-col min-h-0 flex-1 p-2 pb-0 gap-2"
          data-testid="report-live-preview"
        >
          {!serverPreviewUrl && (
            <p className="text-[10px] text-amber-700 shrink-0">
              Save a draft to load the clinic print layout (letter-pad header + images). Showing a simplified preview until then.
            </p>
          )}
          {showServerLayout && serverLoading && !serverHtml && (
            <p className="text-[10px] text-muted-foreground shrink-0">Loading print layout…</p>
          )}

          <div
            ref={inlineScrollRef}
            className="flex-1 min-h-0 overflow-y-scroll overflow-x-hidden rounded border bg-white overscroll-contain touch-pan-y"
            data-testid="report-layout-preview-inline-scroll"
            onDoubleClick={handlePreviewDoubleClick}
            title={onEditSection
              ? "Scroll to review · double-click to edit a section · Enlarge for full page"
              : "Scroll to review · double-click or use Enlarge for full page"}
          >
            <iframe
              ref={inlineIframeRef}
              title="Report layout preview"
              srcDoc={displayHtml}
              className="w-full bg-white border-0 pointer-events-none block"
              style={{ height: docHeightPx, minHeight: MIN_PREVIEW_PAGE_PX }}
              onLoad={(e) => syncPreviewHeight(e.currentTarget)}
              tabIndex={-1}
              data-testid="report-layout-preview"
            />
          </div>
          <button
            type="button"
            className="absolute bottom-9 right-4 z-10 inline-flex items-center justify-center rounded bg-slate-900/70 p-1.5 text-white hover:bg-slate-900 shadow-sm"
            onClick={() => handlePrintPreviewOrEnlarge()}
            title="Open print preview in new window"
            data-testid="report-layout-preview-enlarge"
            aria-label="Print Preview"
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
          {/* No drag strip here any more: the column is resized by the separator
              `ReportLivePreviewColumn` sits behind, which is a real `role="separator"`
              with the panel group's own keyboard handling. */}
        </div>
      )}

      {open && (
        <div className="p-2 space-y-2 flex flex-col flex-1 min-h-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[10px] font-semibold text-muted-foreground shrink-0">Layout</span>
            <ReportLayoutQuickSelect
              value={reportLayout}
              activeKey={clinicActiveLayout}
              onChange={onLayoutChange}
              className="max-w-xs flex-1 min-w-[10rem]"
            />
            <div className="flex gap-1">
              <Button
                size="sm"
                variant="ghost"
                className="h-6 text-[10px]"
                onClick={() => onHeadingCaseChange(headingCase === "all_caps" ? "title_case" : "all_caps")}
              >
                {headingCase === "all_caps" ? "ALL CAPS" : "Title Case"}
              </Button>
              {/* No Spaced/Compact chip here: it was a second per-report gap axis
                  that only the degraded client preview obeyed. The clinic's choice
                  lives in report preferences and is what Spacing `Settings` means;
                  the per-report control is the stepper below. */}
              <Button
                size="sm"
                variant="ghost"
                className="h-6 text-[10px]"
                onClick={() =>
                  onImpressionStyleChange(
                    impressionStyle === "bulleted"
                      ? "numbered"
                      : impressionStyle === "numbered"
                        ? "plain"
                        : "bulleted",
                  )
                }
              >
                {impressionStyle}
              </Button>
              <FormatSizePicker
                label="Font"
                hint="Size for this report only, chosen from the nine steps the print doors accept. One step is one pixel of prose, up or down from the clinic's Style setting. It applies to the preview, the printed page, Word, PDF and the signed copy."
                steps={printFormat.fontSizeSteps}
                locked={printFormatLocked}
                onChoose={(value) => onPrintFormatSet?.("fontSize", value)}
                testId="report-print-format-font"
              />
              {/* The number that decides whether the step above was worth taking,
                  measured by the server over the document this pane is showing. */}
              <PageCountChip readout={pageCountReadout} />
              <FormatStepper
                label="Spacing"
                hint="Line and section spacing for this report only, stepped from the clinic's Style setting."
                steps={printFormat.spacingSteps}
                locked={printFormatLocked}
                onStep={(delta) => onPrintFormatStep?.("spacing", delta)}
                testId="report-print-format-spacing"
              />
              <Button
                size="sm"
                variant={showLetterpadHeader ? "default" : "ghost"}
                className="h-6 text-[10px]"
                title={showLetterpadHeader ? "Hide letterpad header (for pre-printed letterheads)" : "Show letterpad header (logo + address)"}
                onClick={() => onShowLetterpadHeaderChange?.(!showLetterpadHeader)}
                aria-pressed={showLetterpadHeader}
                data-testid="toggle-letterpad-header"
              >
                <ImageOff className={`h-3 w-3 mr-1 ${!showLetterpadHeader ? "text-amber-600" : ""}`} />
                {showLetterpadHeader ? "Header ON" : "Header OFF"}
              </Button>
              {showServerLayout && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 text-[10px]"
                  title="Refresh server premium preview"
                  onClick={() => {
                    setPreviewRefresh((n) => n + 1);
                    void refetch();
                  }}
                >
                  <RefreshCw className={`h-3 w-3 ${serverLoading ? "animate-spin" : ""}`} />
                </Button>
              )}
            </div>
          </div>
        </div>
      )}

      <Dialog open={enlarged} onOpenChange={setEnlarged}>
        <DialogContent
          className="max-w-[min(1100px,96vw)] w-[96vw] h-[92vh] p-3 gap-2 flex flex-col"
          data-testid="report-layout-preview-dialog"
        >
          <DialogHeader className="space-y-1 pr-8 shrink-0">
            <DialogTitle className="text-base">Report preview</DialogTitle>
            <DialogDescription className="text-xs">
              Full-page layout and content as it will print. Review before finalize. Esc or ✕ to close.
              {onEditSection ? " Double-click anywhere in the preview to pick a section to edit." : ""}
            </DialogDescription>
            {editPickerOpen && onEditSection && (
              <div className="flex flex-wrap gap-1 pt-1" data-testid="report-preview-edit-sections">
                {editSections.map((s) => (
                  <Button key={s.field} size="sm" variant="outline" className="h-7 text-[10px]" onClick={() => jumpToSection(s.field)}>
                    Edit {s.label}
                  </Button>
                ))}
              </div>
            )}
          </DialogHeader>
          <div className="flex items-center gap-1 shrink-0 flex-wrap">
            {onFinalize ? (
              <Button
                size="sm"
                className="h-7 text-[10px] bg-emerald-600 hover:bg-emerald-700"
                disabled={finalizeDisabled}
                onClick={() => void onFinalize()}
                data-testid="report-preview-finalize"
              >
                <ShieldCheck className="h-3.5 w-3.5 mr-1" />
                {finalizeLabel}
              </Button>
            ) : null}
            {([0.9, 1, 1.25] as const).map((z) => (
              <Button
                key={z}
                size="sm"
                variant={previewZoom === z ? "default" : "outline"}
                className="h-6 text-[10px] px-2"
                onClick={() => setPreviewZoom(z)}
              >
                {Math.round(z * 100)}%
              </Button>
            ))}
          </div>
          <div
            ref={enlargedScrollRef}
            className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden rounded border bg-slate-100 p-3 overscroll-contain touch-pan-y"
            data-testid="report-layout-preview-scroll"
            onDoubleClick={handlePreviewDoubleClick}
            title={onEditSection ? "Double-click to edit a section" : undefined}
          >
            {/* pointer-events-none: wheel/trackpad scroll the outer pane. Print
                HTML often uses overflow:hidden on body, so iframe-internal
                scroll is a dead end after Enlarge. Height follows full doc. */}
            <iframe
              ref={enlargedIframeRef}
              title="Enlarged report layout preview"
              srcDoc={displayHtml}
              className="bg-white shadow-md mx-auto border-0 pointer-events-none block"
              data-testid="report-layout-preview-enlarged"
              style={{
                zoom: previewZoom,
                width: 794,
                height: docHeightPx,
                minHeight: MIN_PREVIEW_PAGE_PX,
              }}
              onLoad={(e) => syncPreviewHeight(e.currentTarget)}
              tabIndex={-1}
            />
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
