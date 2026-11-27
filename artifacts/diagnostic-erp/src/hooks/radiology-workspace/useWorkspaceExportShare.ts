/**
 * Word/PDF/print export, teaching-case save, WhatsApp share, and verify/countersign
 * for RadiologyReportingWorkspace. Phase 3 extraction — behavior unchanged.
 */

import {
  useCallback, useMemo, useRef, useState,
  type Dispatch, type MutableRefObject, type SetStateAction,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/fetchApi";
import { demographyFromPrintHtml, exportRadiologyReportToWord, safeFileNamePart } from "@/lib/radiologyReportWordExport";
import { readWordPaper } from "@/lib/wordPaperPreference";
import { exportRadiologyReportToPdf, keyImagesForExport } from "@/lib/radiologyReportPdfExport";
import type { ReportKeyImage, PrintSettings } from "@/lib/reportPdfGenerator";
import {
  buildLivePrintBodyHtml,
  finalizePrintPreviewHtml,
} from "@/lib/radiologyReportPrintLiveMerge";
import { activeStandardLetterhead, type PresentationTemplatesPayload } from "@/lib/careLetterpadChrome";
import {
  buildPreviewHtml,
  formatReportExportError,
  type ReportHeadingCase,
  type ReportSectionSpacing,
  type ReportImpressionStyle,
} from "@/lib/radiologyReportPreviewHtml";
import type { PrintClinic } from "@/lib/reportPdfGenerator";
import {
  type ReportLayoutKey,
  quickSelectLayoutKey,
  reportLayoutTemplateQuery,
} from "@/components/radiology/ReportLayoutQuickSelect";
import type { ReportImageRef } from "@/lib/reportImageRefs";
import { BROWSER_DICOMWEB_BASE } from "@/lib/browserDicomWeb";
import {
  canalApLevelsFromCanonicalRecord,
  canalApToPdfRows,
  mergeCanalApLevels,
  normalizeDiscLevel,
} from "@/lib/spineCanalAp";
import { canVerifyReport } from "@/lib/workspaceReportState";
import { loadSignerOfRecord, signedReportDisplayState, signedReportPrintUrl } from "@/lib/radiologyReportLifecycle";
import { loadPrintSettings } from "@/lib/reportPdfGenerator";
import {
  NO_PRINT_FORMAT_ADJUSTMENT,
  adjustPrintFormat,
  adjustmentForReport,
  formatReportKey,
  printFormatQuery,
  setPrintFormatStep,
  type FormatField,
  type PrintFormatAdjustment,
} from "@/lib/reportPrintFormat";
import { useWorkspace } from "@/lib/zai-workspace/store";
import { useSignatureReopen } from "@/hooks/radiology-workspace/useSignatureReopen";
import { readWorkspaceClinicalTexts } from "@/lib/zai-workspace/workspaceClinicalTexts";
import { detectCriticalFindings } from "@/lib/criticalResults";
import { criticalCommsEnabled } from "@/lib/criticalResultCommsFlag";
import type { ReportDemography } from "@/lib/reportDemography";
import type { FieldProvenanceMap } from "@/lib/reportFieldMerge";

/** P2-3/P3-3 — the Print-settings switches that reach the server render.
 *  `wmOpacity` rides the URLs that actually draw the draft watermark (the Word
 *  door's draft fetch); `showDate=false` rides every draft preview/print URL.
 *  Read at call time — print settings are a localStorage preference, not
 *  reactive state the hook tracks. */
const serverRenderPreferenceQs = (opts?: { withWatermark?: boolean }): string => {
  const settings: PrintSettings = loadPrintSettings();
  const parts: string[] = [];
  if (settings.header.showDate === false) parts.push("showDate=false");
  if (opts?.withWatermark && Number.isFinite(settings.watermarkOpacity)) {
    parts.push(`wmOpacity=${settings.watermarkOpacity}`);
  }
  return parts.length ? `&${parts.join("&")}` : "";
};

/** What the Print nudge dialog shows. `elapsedMinutes` is null when no
 *  session SLA clock is running for the study (e.g. the workspace was reloaded
 *  after the finding was detected) — the dialog then says so instead of
 *  inventing a number. */
export interface PrintCriticalNudge {
  labels: string[];
  elapsedMinutes: number | null;
  slaMinutes: number;
}

export type UseWorkspaceExportShareOptions = {
  studyId: number | undefined;
  draftId: number | null | undefined;
  previewLayoutOverride: ReportLayoutKey | null;
  saveDraft: (opts?: { silent?: boolean }) => Promise<number | null>;
  ensureDraftOnce: () => Promise<number | null>;
  /** The editor's dirty flag — D-22's save-before-print needs it. */
  dirty: boolean;
  /** Signed/finalized content lock — a locked study prints without a doomed save. */
  contentLocked: boolean;
  /** The critical-result communication checklist (the same `{ phoned }` signal
   *  the finalize gate reads). Print consults it exactly as finalize does, so
   *  the two doors cannot disagree about whether a critical finding was
   *  communicated. */
  checklistComm: { phoned: boolean; annotated: boolean; dispatched: boolean };
  toast: ReturnType<typeof import("@/hooks/use-toast").useToast>["toast"];
  qc: ReturnType<typeof useQueryClient>;
  workflow: {
    currentRow: {
      patientId?: number | null;
      patientName?: string | null;
      accessionNumber?: string | null;
      studyDescription?: string | null;
      modality?: string | null;
      studyId?: number | null;
      studyDate?: string | null;
      referringDoctor?: string | null;
      reportId?: number | null;
      /** radiology_worklist.status — finalization, which is not signing. */
      status?: string | null;
      sex?: string | null;
      age?: string | null;
    } | null;
  };
  existingDraft: { finalReportId?: number | null } | null | undefined;
  canonicalDemography: ReportDemography;
  studyNameForExport: string;
  /**
   * The booked examination, independent of the applied report format's title.
   * Used only for the documented-region sentence: `studyNameForExport` follows
   * the format, and a format titled for the narrower documented region would
   * otherwise leave the PDF saying nothing about what was booked.
   */
  bookedStudyNameForExport: string | null;
  clinicalHistoryText: string;
  techniqueText: string;
  findingsText: string;
  impressionText: string;
  recommendationText: string;
  useStructured: boolean;
  findingsMap: Record<string, { normal: boolean; text: string }>;
  impressionStyle: ReportImpressionStyle;
  headingCase: ReportHeadingCase;
  sectionSpacing: ReportSectionSpacing;
  showLetterpadHeader: boolean;
  signerLine: string;
  findingsProvenance: FieldProvenanceMap;
  impressionProvenance: FieldProvenanceMap;
  /**
   * The frozen key-image rows, in store order. The caption is the stored record's
   * own — Download PDF labels an image with it and prints nothing when it is
   * empty, so this stays one list rather than an image list plus a label list.
   * `id`/`sopInstanceUid` travel with it because an attachment whose pixels cannot
   * be read has to be identified by something other than a caption.
   */
  frozenKeyImages: Array<{
    id: number;
    includeInReport: boolean;
    sortOrder: number;
    imageUrl: string;
    caption: string;
    sopInstanceUid?: string | null;
    /** Part of the picture's identity — the frozen/ref dedupe (SOP + frame)
     *  answers with both, exactly like the server's imageIdentityKey. */
    frameNumber?: number | null;
  }>;
  doctorsCatalog: { name: string; degree?: string | null }[];
  session: {
    user?: {
      name?: string | null;
      role?: string | null;
      permissions?: string[];
    } | null;
  } | null | undefined;
  sessionFresh: { user?: { name?: string | null } | null } | null | undefined;
  canVerifyRef: MutableRefObject<boolean>;
  verifyActionRef: MutableRefObject<(() => void) | null>;
  linkedReportIdRef: MutableRefObject<number | null>;
  setWhatsappShareOpen: Dispatch<SetStateAction<boolean>>;
};

export function useWorkspaceExportShare(opts: UseWorkspaceExportShareOptions) {
  const {
    studyId, draftId, previewLayoutOverride, saveDraft, ensureDraftOnce, toast, qc,
    dirty, contentLocked, checklistComm,
    workflow, existingDraft, canonicalDemography, studyNameForExport,
    bookedStudyNameForExport,
    clinicalHistoryText, techniqueText, findingsText, impressionText, recommendationText,
    useStructured, findingsMap, impressionStyle, headingCase, sectionSpacing,
    showLetterpadHeader, signerLine, findingsProvenance, impressionProvenance,
    frozenKeyImages, doctorsCatalog, session, sessionFresh,
    canVerifyRef, verifyActionRef, linkedReportIdRef, setWhatsappShareOpen,
  } = opts;

  // Alias for verbatim PDF body (doctorsCatalogQ.data)
  const doctorsCatalogQ = { data: doctorsCatalog };

  const [exportingWord, setExportingWord] = useState(false);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [printingLikeFinal, setPrintingLikeFinal] = useState(false);
  const [confirmVerify, setConfirmVerify] = useState(false);
  const [verifyBusy, setVerifyBusy] = useState(false);
  /**
   * The critical-finding communication nudge at Print: set when the radiologist
   * pressed Print on a report that DESCRIBES a critical finding (live detector,
   * the same input the finalize gate uses) whose communication checklist does
   * not record a call. A NUDGE, not a block — "Print anyway" proceeds — because
   * the print happens before finalize and legitimate reasons exist to hand the
   * referring clinician a printed copy WHILE making the call. Null = no nudge.
   */
  const [printCriticalNudge, setPrintCriticalNudge] = useState<PrintCriticalNudge | null>(null);
  /**
   * D-06 — whether THIS study's report row carries an authorized signature,
   * mirror-of-record style (the same linkedReportIdRef pattern): set from the
   * `signedReport` memo below so the export callbacks read the row's own
   * state at click time, not reactive state captured at render. Fail-safe
   * default true (unauthorized → DRAFT watermark), because only a signature
   * actually on record may print clean.
   */
  const unsignedDraftRef = useRef(true);

  /**
   * The Print Preview typography adjustment for the report currently open.
   *
   * Held as `{ key, adjustment }` rather than a bare number because the
   * workspace is reused when the next study is opened: a size chosen to fit
   * yesterday's lumbar spine must not silently apply to today's brain. The key
   * is checked on read (see `adjustmentForReport`), so a stale adjustment is
   * no adjustment — and nothing is written to localStorage, which is what made
   * the control this replaces one shared setting for every report on the
   * workstation. Session-only by design: the owner asked for a report-specific
   * deviation from Settings, not a second persisted preference.
   */
  const [printFormatStore, setPrintFormatStore] = useState<{
    key: string;
    adjustment: PrintFormatAdjustment;
  } | null>(null);
  /**
   * Click-time mirror of the current adjustment, kept in the same way this hook
   * already keeps `linkedReportIdRef`: the export callbacks are declared above
   * the derivation below, so they cannot list it in a dependency array — and a
   * value captured at first render would export the size of a previous report.
   */
  const printFormatRef = useRef<PrintFormatAdjustment>(NO_PRINT_FORMAT_ADJUSTMENT);

// ─── Preview typography: which report, and its ± steps ─────────────────────
// Derived HERE, above `buildClientPreviewHtml` and the export callbacks, for one
// reason: the fallback preview is a `useCallback`, so a size it cannot LIST in a
// dependency array is a size that never redraws. That is the same defect this
// module exists to close, in the degraded path — the button moved, the document
// did not. `linkedReportId` travels with it because `formatReportKey` needs it.
const linkedReportId = useMemo(() => {
  const row = workflow.currentRow as { reportId?: number | null } | null | undefined;
  const draft = existingDraft as { finalReportId?: number | null } | null | undefined;
  return draft?.finalReportId ?? row?.reportId ?? null;
}, [workflow.currentRow, existingDraft]);
linkedReportIdRef.current = linkedReportId;

/** The report the typography adjustment belongs to: its row, else the draft, else the study. */
const printFormatKey = formatReportKey({ linkedReportId, draftId, studyId });
const printFormat = adjustmentForReport(printFormatKey, printFormatStore);
printFormatRef.current = printFormat;
const stepPrintFormat = useCallback((field: FormatField, delta: number) => {
  if (!printFormatKey) return;
  setPrintFormatStore({
    key: printFormatKey,
    adjustment: adjustPrintFormat(adjustmentForReport(printFormatKey, printFormatStore), field, delta),
  });
}, [printFormatKey, printFormatStore]);

/** The size picker's write: the same field, set to the step it shows rather than
 *  nudged by one. One pathway means one stored shape, so every door — and the size
 *  frozen at sign time — reads either control's choice identically. */
const setPrintFormat = useCallback((field: FormatField, value: number) => {
  if (!printFormatKey) return;
  setPrintFormatStore({
    key: printFormatKey,
    adjustment: setPrintFormatStep(adjustmentForReport(printFormatKey, printFormatStore), field, value),
  });
}, [printFormatKey, printFormatStore]);

// ─── Word/PDF export (legacy layout path + Classic/Premium) ────────────────
const { data: presentationTemplates } = useQuery<PresentationTemplatesPayload>({
  queryKey: ["presentation-templates"],
  queryFn: () => api.get("/api/radiology/presentation-templates"),
  staleTime: 60_000,
});
const clinicReportLayout = quickSelectLayoutKey(presentationTemplates?.active?.standard);
const reportLayout = previewLayoutOverride ?? clinicReportLayout;

const { data: clinicSettings } = useQuery<PrintClinic>({
  queryKey: ["clinic-settings"],
  queryFn: () => api.get("/api/clinic-settings/branding"),
  staleTime: 5 * 60_000,
});

const { data: imageRefs = [] } = useQuery<ReportImageRef[]>({
  queryKey: ["report-image-references", draftId],
  queryFn: () => api.get(`/api/radiology/report-generator/image-references?draftId=${draftId}`),
  enabled: !!draftId,
});

/** SOP + frame of the printable frozen rows — the identities the client
 *  hydrate needs to mirror the server's case-B merge (a covered ref is
 *  skipped, a frozen cell keeps its slot). Identity only, never pixels. */
const frozenKeyImageIdentities = useMemo(
  () => frozenKeyImages
    .filter((img) => img.includeInReport)
    .map((img) => ({ sopInstanceUid: img.sopInstanceUid ?? null, frameNumber: img.frameNumber ?? null })),
  [frozenKeyImages],
);

/** The frozen rows' pixels as data URLs — ONE collector for both export doors,
 *  lifted out of the PDF door so the Word door can carry the same pictures
 *  instead of none at all. Every row comes back whether its pixels did or not
 *  (empty src = the honest "could not be read" cell), and identity rides with
 *  the pixels so the SOP+frame dedupe has both halves. */
const fetchFrozenKeyImageDataUrls = useCallback(async (): Promise<ReportKeyImage[]> => {
  const frozen = frozenKeyImages
    .filter((img) => img.includeInReport)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  if (frozen.length === 0) return [];
  return Promise.all(
    frozen.map(async (img): Promise<ReportKeyImage> => {
      const carries = {
        caption: img.caption.trim(),
        attachmentId: img.id,
        sopInstanceUid: img.sopInstanceUid ?? null,
        frameNumber: img.frameNumber ?? null,
      };
      try {
        // Authenticated blob, no credential in the URL. `fetch` can send
        // the Bearer header, and the guarded key-image mount accepts it
        // (with the /radiology permission) precisely so that callers like
        // this one never need a grant. A stored key image is PHI-bearing
        // pixels and is no longer fetched anonymously.
        const blob = await api.getBlob(img.imageUrl);
        const src = await new Promise<string>((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ""));
          reader.onerror = () => resolve("");
          reader.readAsDataURL(blob);
        });
        return { src, ...carries };
      } catch {
        return { src: "", ...carries };
      }
    }),
  );
}, [frozenKeyImages]);

/**
 * The print body rebuilt from ONE moment — the live store's texts (read at
 * click time, the same rule D-22 applies to save-before-print) paired with
 * the structured map from this render. The 300 ms-debounced memo below is
 * for the preview chrome; merging IT into a clicked print could regress the
 * body below what the just-saved draft carries, because the mirror lags the
 * store by up to the debounce window.
 */
const livePrintBodyHtmlAtClick = useCallback(() => {
  const live = readWorkspaceClinicalTexts();
  return buildLivePrintBodyHtml({
    clinicalHistory: live.clinicalHistoryText,
    technique: live.techniqueText,
    rawFindings: live.findingsText,
    findingsMap: useStructured ? findingsMap : {},
    useStructured,
    impression: live.impressionText.split("\n").filter(Boolean),
    recommendation: live.recommendationText,
    impressionStyle,
    headingCase,
  });
}, [useStructured, findingsMap, impressionStyle, headingCase]);

const livePrintBodyHtml = useMemo(
  () =>
    buildLivePrintBodyHtml({
      clinicalHistory: clinicalHistoryText,
      technique: techniqueText,
      rawFindings: findingsText,
      findingsMap: useStructured ? findingsMap : {},
      useStructured,
      impression: impressionText.split("\n").filter(Boolean),
      recommendation: recommendationText,
      impressionStyle,
      headingCase,
    }),
  [
    clinicalHistoryText, techniqueText, findingsText, findingsMap, useStructured,
    impressionText, recommendationText, impressionStyle, headingCase,
  ],
);

const buildClientPreviewHtml = useCallback(
  (unsignedDraft: boolean) =>
    buildPreviewHtml({
      patientName: canonicalDemography.patientName,
      age: canonicalDemography.age,
      sex: canonicalDemography.sex,
      uhid: canonicalDemography.uhid,
      accessionNumber: canonicalDemography.accessionNumber,
      referringDoctor: canonicalDemography.referringDoctor,
      studyDate: canonicalDemography.studyDate,
      // P1-1/P2-5 — the corrections print on the fallback preview header too.
      studyDescription: canonicalDemography.studyDescription,
      dateOfBirth: canonicalDemography.dateOfBirth,
      headerStyle: reportLayout === "care-classic" ? "classic" : "table",
      studyName: studyNameForExport,
      technique: techniqueText,
      clinicalHistory: clinicalHistoryText,
      findingsMap: useStructured ? findingsMap : {},
      rawFindings: findingsText,
      useStructured,
      impression: impressionText.split("\n").filter(Boolean),
      recommendation: recommendationText,
      imageRefs,
      headingCase,
      sectionSpacing,
      printFormat,
      impressionStyle,
      signerLine,
      findingsProvenance,
      impressionProvenance,
      // X-4 — the Word door's client fallback (and any preview built for an
      // unsigned draft from the screen) carries the DRAFT — NOT SIGNED mark the
      // server render would draw, so a fallback .docx can never masquerade as
      // a final document while the same draft's PDF carries the mark.
      unsignedDraft,
    }),
  [
    canonicalDemography, studyNameForExport, techniqueText, clinicalHistoryText,
    findingsText, impressionText, recommendationText, imageRefs,
    headingCase, sectionSpacing, printFormat, impressionStyle, signerLine, reportLayout,
    useStructured, findingsMap, findingsProvenance, impressionProvenance,
  ],
);

const previewHtml = useMemo(
  () => buildClientPreviewHtml(false),
  [buildClientPreviewHtml],
);

/**
 * E-9 — the one authorization reader every export/print door shares. The PDF
 * door always read the record first; the Word door read it only after its
 * server render succeeded, and its blanket catch then fell back to live editor
 * text with authorized=false — a SIGNED report whose render failed transiently
 * exported as an unsigned-looking Word file that could disagree with its own
 * PDF (#815's "one report, two printed forms" defect, in the error path).
 * Every door now asks the record at click time; a FAILED read is never
 * treated as "checked, and unsigned".
 */
const readExportAuthorization = useCallback(async () => {
  const reportId = linkedReportIdRef.current;
  const view = await loadSignerOfRecord(reportId);
  return {
    reportId,
    view,
    signed: view.signerOfRecord !== null,
    readFailed: view.readFailed,
  };
}, [linkedReportIdRef]);

const handleExportWord = useCallback(async () => {
  setExportingWord(true);
  try {
    // X-3/E-9 — the authorization is read FIRST, the same click-time rule the
    // PDF door applies: it decides which document this is before anything is
    // fetched. The old order read the signer only after the server render
    // succeeded, and the blanket catch then fell back to live editor text with
    // authorized=false — a SIGNED report whose render failed transiently
    // exported as an unsigned-looking Word file that could disagree with its
    // own PDF ("one report, two printed forms", in the error path).
    const auth = await readExportAuthorization();
    if (auth.readFailed) {
      toast({
        title: "Export stopped — authorization could not be verified",
        description: "The report's signing record could not be read, so nothing was exported. Check the connection and try again.",
        variant: "destructive",
      });
      return;
    }
    const authorized = auth.signed;
    // True only when the .docx body comes from the record's own server render.
    // A signed report may leave this door exclusively through that path.
    let servedFromRecord = false;
    let html = previewHtml;
    // Prefer server-rendered letter-pad layout when a draft/report exists.
    if ((reportLayout === "care-premium" || reportLayout === "care-classic") && (draftId || auth.reportId)) {
      // A failed/empty server render is a failure to reproduce the record, not
      // a silent pass to live editor text.
      let serverRenderFailed = false;
      try {
        await saveDraft({ silent: true });
        const templateQs = reportLayoutTemplateQuery(reportLayout);
        // headingCase rides along so the server-rendered base agrees with the
        // live-merge case the client composes over it — one document, one case.
        const styleQs = `impressionStyle=${encodeURIComponent(impressionStyle)}&headingCase=${encodeURIComponent(headingCase)}`;
        const formatQs = printFormatQuery(printFormatRef.current);
        const url = auth.reportId
          ? `/api/patient-reports/${auth.reportId}/print?preview=true&${templateQs}&${styleQs}${formatQs}`
          : `/api/radiology/report-generator/drafts/${draftId}/print-preview?${templateQs}&${styleQs}${formatQs}${serverRenderPreferenceQs({ withWatermark: true })}`;
        const serverHtml = await api.get<string>(url);
        if (typeof serverHtml === "string" && serverHtml.trim()) {
          // Same rule the PDF door applies, read at the moment of export:
          // once a signing record exists, the words are the record's, not the
          // screen's. Merging live editor text over a signed report's print HTML
          // produced a Word file of a signed report that carried no signer at all
          // while its own PDF carried the authorized name, registration number and
          // timestamp — one authorized report with two printed forms.
          // "Could not check" is not "checked, and unsigned"; and for a signed
          // record the artifact render above is now the only path out.
          const live = readWorkspaceClinicalTexts();
          html = await finalizePrintPreviewHtml(serverHtml, {
            authorizedArtifact: authorized,
            livePrintBodyHtml: livePrintBodyHtmlAtClick(),
            findingsText: live.findingsText,
            impressionText: live.impressionText,
            dicomWebBase: BROWSER_DICOMWEB_BASE,
            imageRefs,
            frozenKeyImageIdentities,
            includeProvenanceChrome: false,
            demography: {
              patientName: canonicalDemography.patientName,
              age: canonicalDemography.age,
              sex: canonicalDemography.sex,
              referringDoctor: canonicalDemography.referringDoctor,
              studyDate: canonicalDemography.studyDate,
              uhid: canonicalDemography.uhid,
              patientId: canonicalDemography.patientId,
              accessionNumber: canonicalDemography.accessionNumber,
              // P1-1/P2-5 — the patched letterpad identity row carries the
              // corrected study description and the DOB, matching the server.
              studyDescription: canonicalDemography.studyDescription,
              dateOfBirth: canonicalDemography.dateOfBirth,
            },
          });
          servedFromRecord = true;
        } else {
          serverRenderFailed = true;
        }
      } catch {
        serverRenderFailed = true;
      }
      if (serverRenderFailed && authorized) {
        // X-3 — a signed report's words are the record's. Falling back to live
        // editor text here would export a .docx with no signer and no
        // registration number that can disagree with the report's own PDF.
        toast({
          title: "Export stopped — the signed report's print page could not be rendered",
          description: "Nothing was exported: the authorized document could not be reproduced, and a live-text copy would not be the report that was signed. Try again, or download the signed PDF.",
          variant: "destructive",
        });
        return;
      }
    }
    if (!servedFromRecord) {
      // X-4 — the client fallback for an unsigned draft now carries the same
      // DRAFT — NOT SIGNED watermark markup the server draws (and the Word
      // parser reads), so a .docx built from the screen never masquerades as
      // a final document while the same draft's PDF carries the mark.
      html = buildClientPreviewHtml(!authorized);
    }
    // The SAME picture set the PDF door draws: frozen pixels keep their slots
    // and every uncovered picker ref is fetched live. A SIGNED study carries
    // its artifact's frozen pictures only — resurrecting the refs the signed
    // document deliberately excluded would print a different document than
    // the one that was authorized (#815's rule, the same one the server
    // resolver enforces for signed reprints).
    const frozenDataUrls = await fetchFrozenKeyImageDataUrls();
    const keyImages = authorized
      ? frozenDataUrls
      : await keyImagesForExport(BROWSER_DICOMWEB_BASE, imageRefs, frozenDataUrls);
    const fileName = `${safeFileNamePart(workflow.currentRow?.patientName ?? "patient")}_${safeFileNamePart(workflow.currentRow?.accessionNumber ?? "report")}`;
    // A signed report prints the identity it was signed with. `authorized` already
    // decides that the WORDS come from the artifact (finalizePrintPreviewHtml hands
    // it back byte for byte); the header alone was built from the live patients
    // master, which is how one signed report came to carry two patient names —
    // measured: PDF "NAME: SYNACCEPT ACASE16", Word "NAME: SYNACCEPT ACASE32".
    // For a draft there is no record to honour, so the screen stays the authority.
    const recordIdentity = authorized ? demographyFromPrintHtml(html) : {};
    const headerValue = (ofRecord: string | undefined, live: string | undefined) =>
      ofRecord && ofRecord.trim() ? ofRecord : live;
    await exportRadiologyReportToWord(html, fileName, {
      patientName: headerValue(recordIdentity.patientName, canonicalDemography.patientName),
      age: headerValue(recordIdentity.age, canonicalDemography.age),
      sex: headerValue(recordIdentity.sex, canonicalDemography.sex),
      referringDoctor: headerValue(recordIdentity.referringDoctor, canonicalDemography.referringDoctor),
      studyDate: headerValue(recordIdentity.studyDate, canonicalDemography.studyDate),
      uhid: headerValue(recordIdentity.uhid, canonicalDemography.uhid),
      accessionNumber: headerValue(recordIdentity.accessionNumber, canonicalDemography.accessionNumber),
      // P1-1/P2-5 — the corrections reach the Word demography table's
      // STUDY | DOB row; a signed report prefers the record's own values.
      studyDescription: headerValue(recordIdentity.studyDescription, canonicalDemography.studyDescription),
      dateOfBirth: headerValue(recordIdentity.dateOfBirth, canonicalDemography.dateOfBirth),
      chrome: activeStandardLetterhead(presentationTemplates),
      // Which sheet the .docx goes on is read at the click, from this browser's
      // paper switch — so what prints matches the switch as he left it, even if
      // the panel that drew it unmounted since.
      //
      // Default is the pre-printed pad: the ~42 mm under the top margin stays
      // EMPTY, because the clinic's letter-pad already carries the CARE logo and
      // centre name there — printing them again lands them half an inch below the
      // pad's own and reads as a misprint (owner ruling 2026-11-22). Choosing
      // blank paper makes Word print the letterhead itself, the way the PDF does,
      // so the same report can go out on either stock.
      //
      // This is NOT the Header ON/OFF switch: that one drives the PDF and screen
      // doors, which are printed on plain paper and must carry the letterhead
      // themselves. Tying Word to it is what produced the doubled logo.
      physicalLetterpad: readWordPaper() === "pad",
      // The size this report was stepped to, read at the same click. The `html`
      // below already carries it — it is fetched with these very steps on the query
      // string — but a .docx is assembled from parsed blocks, so the page's stylesheet
      // never reaches the file. Without this the sheet was the clinic default however
      // the radiologist had sized the page he approved.
      format: printFormatRef.current,
      keyImages,
    });
  } catch (err) {
    toast({
      title: "Export failed",
      description: formatReportExportError(err, "Word"),
      variant: "destructive",
    });
  } finally {
    setExportingWord(false);
  }
}, [
  workflow.currentRow, previewHtml, toast, reportLayout, draftId, canonicalDemography,
  presentationTemplates, saveDraft, impressionStyle, headingCase, imageRefs,
  fetchFrozenKeyImageDataUrls, frozenKeyImageIdentities, livePrintBodyHtmlAtClick,
  readExportAuthorization, buildClientPreviewHtml,
]);

const handleExportPdf = useCallback(async () => {
  setExportingPdf(true);
  try {
    // The authorization is read BEFORE anything is fetched or drawn, because it
    // decides which document this is. A report with a signing record downloads the
    // artifact the server froze when it was signed, so the words under the name are
    // the words that name authorized. Anything else — a draft, an unsigned row, a
    // page with no report behind it — is still drawn here from the screen, exactly
    // as it was before.
    // E-9 — read through the one reader every door shares; the order (first,
    // before any fetch) is this door's own rule and is unchanged.
    const auth = await readExportAuthorization();
    const authorizedReportId = auth.reportId;
    const { signerOfRecord, unsigned, readFailed } = auth.view;
    // A failed read is not a verified-unsigned row: drawing from the screen
    // here produced a DRAFT-watermarked PDF of a study that HAS a signer.
    // Nothing is exported until the authorization can actually be checked.
    if (readFailed) {
      toast({
        title: "Export stopped — authorization could not be verified",
        description: "The report's signing record could not be read, so nothing was exported. Check the connection and try again.",
        variant: "destructive",
      });
      return;
    }
    if (signerOfRecord && authorizedReportId != null) {
      // Same file Report Hub's Download PDF produces, from the same route: one
      // signed report must not have two printed forms in one clinic.
      const stem = (canonicalDemography.accessionNumber || canonicalDemography.patientName || "report")
        .replace(/[^a-zA-Z0-9\-_]/g, "_")
        .toLowerCase();
      await api.downloadFile(`/api/patient-reports/${authorizedReportId}/pdf`, `${stem}.pdf`);
      return;
    }
    // Click-time texts, not the 300 ms-debounced mirror: a PDF exported within
    // the debounce window of the last keystroke used to silently omit the
    // newest sentences (the mirror exists for chrome, not for persistence —
    // the same rule readWorkspaceClinicalTexts documents).
    const live = readWorkspaceClinicalTexts();
    let measurements: Array<{ label: string; value: string }> = [];
    const spinalKey = workflow.currentRow?.studyId ?? studyId;
    if (spinalKey) {
      try {
        // Two stores, one answer — the same fold the signed body prints from. This
        // call used to read only `spinal_measurements`, the legacy generator's rows,
        // so a number typed into the reporting workspace's grid was absent from the
        // PDF the radiologist exported even though the printed page carried it. Then
        // it picked ONE segment by study hint, which dropped the other half of a
        // Dorso-Lumbar study. Both stores are folded through the canonical record,
        // and the level list comes from the shared print plan, so the export cannot
        // disagree with the signed report about which number a level carries (owner
        // DECISIONS 1 and 2, 2026-10-17).
        const rows = await api.get<Array<{ vertebraLevel: string; canalAP: string | null }>>(
          `/api/radiology/report-generator/spinal-measurements?studyId=${spinalKey}`,
        );
        const legacy = new Map<string, string>();
        for (const r of rows) {
          const value = r.canalAP?.trim();
          if (value) legacy.set(normalizeDiscLevel(r.vertebraLevel) ?? r.vertebraLevel, value);
        }
        measurements = canalApToPdfRows(mergeCanalApLevels(
          legacy,
          canalApLevelsFromCanonicalRecord(useWorkspace.getState().canalApProvenance),
        ));
      } catch { /* omit measurements section */ }
    }
    const frozenDataUrls = await fetchFrozenKeyImageDataUrls();
    // Who this PDF may say authorized it: read above, before the document was
    // chosen. Reaching here with a record means the id was missing, and the door
    // refuses a record it cannot name an artifact for.
    await exportRadiologyReportToPdf({
      patientName: canonicalDemography.patientName,
      age: canonicalDemography.age,
      sex: canonicalDemography.sex,
      accessionNumber: canonicalDemography.accessionNumber,
      uhid: canonicalDemography.uhid,
      studyDate: canonicalDemography.studyDate,
      referringDoctor: canonicalDemography.referringDoctor,
      // P1-1/P2-5 — the corrections print on the client PDF's letterpad
      // identity row, matching the server render and the Word export.
      studyDescription: canonicalDemography.studyDescription,
      dateOfBirth: canonicalDemography.dateOfBirth,
      modality: workflow.currentRow?.modality ?? "",
      bodyPart: workflow.currentRow?.studyDescription ?? "",
      clinicalHistory: live.clinicalHistoryText,
      technique: live.techniqueText,
      useStructured,
      findingsMap: useStructured ? findingsMap : {},
      rawFindings: live.findingsText,
      impression: live.impressionText.split("\n").filter(Boolean),
      recommendation: live.recommendationText,
      studyName: studyNameForExport,
      bookedStudyName: bookedStudyNameForExport,
      headingCase,
      impressionStyle,
      dicomWebBase: BROWSER_DICOMWEB_BASE,
      imageRefs,
      frozenKeyImages: frozenDataUrls,
      clinic: clinicSettings ?? null,
      letterhead: activeStandardLetterhead(presentationTemplates),
      showLetterpadHeader,
      measurements,
      doctorsCatalog: doctorsCatalogQ.data ?? [],
      // The signer-authority fields (merged #1088): who may authorize this
      // document, and whether anything has. At this point in the door a signed
      // report has already been redirected to its frozen artifact above, so
      // these carry the draft/unsigned state.
      signerOfRecord,
      unsigned,
      authorizedReportId,
      // D-06 — read from the report row's own signing state at export time
      // (the same `signedReportDisplayState` the badge reads): an unauthorized
      // document exports with the DRAFT watermark. Omitted/unknown/not-signed
      // all count unauthorized, so only a signature actually on record prints
      // clean. Signer identity is not decided here — it is #1088's fields
      // above; this flag only drives the watermark through
      // draftAwarePrintSettings.
      unsignedDraft: unsignedDraftRef.current,
      // Read at export time, like the reporting context above: this is the
      // transition history of the study being printed, not reactive UI state.
      regionTransitions: useWorkspace.getState().regionTransitions,
      // The size this report was stepped to — the same click-time read the Word
      // door above makes. This door draws the PDF itself in jsPDF rather than
      // fetching the sized print page, so without this the page the radiologist
      // approved to fit one sheet exported at the clinic's Style tier and grew
      // past it.
      format: printFormatRef.current,
    });
  } catch (err) {
    toast({
      title: "Export failed",
      description: formatReportExportError(err, "PDF"),
      variant: "destructive",
    });
  } finally {
    setExportingPdf(false);
  }
}, [
  canonicalDemography, clinicalHistoryText, techniqueText, findingsText,
  impressionText, recommendationText, studyNameForExport, headingCase,
  imageRefs, clinicSettings, toast, workflow.currentRow,
  useStructured, findingsMap, presentationTemplates, showLetterpadHeader,
  studyId, doctorsCatalogQ.data, fetchFrozenKeyImageDataUrls,
  readExportAuthorization,
]);

/** The print itself — the pre-existing save-then-print flow, reached directly
 *  when no nudge applies and from the nudge dialog's "Print anyway". Declared
 *  before the wrapper so its identity can go in the wrapper's deps array. */
const runPrintLikeFinal = useCallback(async () => {
  // Open the popup BEFORE any await. Popup blockers key off the transient
  // user-activation of the click, and the save + preview round-trips below can
  // outlast it — a blocked popup AFTER those awaits wasted the save and
  // forced an allow-popups + re-click trip (the pre-fix flow). Opened first,
  // the tab just sits blank for the fetch, and every abort path below closes
  // it so nothing blank outlives a failed print.
  const w = window.open("", "_blank");
  if (!w) {
    toast({ title: "Popup blocked", description: "Allow popups for this site to print.", variant: "destructive" });
    return;
  }
  // A signed study's paper is the artifact the server froze at signing. The visible
  // print doors are gated off once a report is authorized, but the keyboard door
  // (Ctrl/⌘+P, command palette, voice) is not — and it used to run this body
  // unchanged, so the one action a radiologist reaches for without looking printed
  // a PREVIEW — NOT SIGNED copy of a report that had a signature on it. Same rule,
  // same source of truth as the Word and PDF doors: ask the record who signed it.
  // A failed read is not "nobody signed" — it prints nothing, like the other doors.
  // E-9 — read through the one reader every door shares.
  const auth = await readExportAuthorization();
  if (auth.reportId != null) {
    if (auth.readFailed) {
      w.close();
      toast({
        title: "Print stopped — authorization could not be verified",
        description: "The report's signing record could not be read, so nothing was printed. Check the connection and try again.",
        variant: "destructive",
      });
      return;
    }
    const artifactUrl = signedReportPrintUrl({
      reportId: auth.reportId,
      authorized: auth.signed,
    });
    if (artifactUrl) {
      try {
        const signedHtml = await api.get<string>(artifactUrl);
        if (typeof signedHtml !== "string" || !signedHtml.trim()) {
          throw new Error("The signed report returned nothing to print");
        }
        // No live-editor merge here, by design: the frozen artifact's words are the
        // record's, and merging the screen over them is what made one report exist
        // in two printed forms (the same rule #1085 set for Word).
        w.document.open();
        w.document.write(signedHtml);
        w.document.close();
        w.focus();
        // E-10 — the server logged this print when the artifact was fetched;
        // once the dialog closes, refetch the report detail so the
        // "printed ×N" badge this workspace shows is the server's own count.
        w.addEventListener("afterprint", () => {
          const reportId = linkedReportIdRef.current;
          if (reportId != null) {
            void qc.invalidateQueries({ queryKey: ["workspace-final-report", reportId] });
          }
        });
      } catch (err) {
        w.close();
        toast({
          title: "Signed report could not be printed",
          description: err instanceof Error ? err.message : "The report is signed; print it from Report Hub.",
          variant: "destructive",
        });
      }
      return;
    }
  }
  // D-22 — print what is persisted, not what only the editor remembers. The
  // server print-preview below renders the SAVED draft and then merges the
  // editor's live text over it, so an unsaved study printed a document whose
  // persisted twin was missing the newest sentences — and when that merge
  // failed, a stale preview silently. A dirty, writable study is therefore
  // saved first, and a failed save ABORTS the print: a red toast is honest, a
  // print of a version that is not on the server is not. A signed study
  // (contentLocked) prints without a save attempt — there is nothing to save
  // and the attempt is certain to be refused.
  let saved: number | null = null;
  if (dirty && !contentLocked) {
    saved = await saveDraft({ silent: true });
    if (saved == null) {
      w.close();
      toast({
        title: "Save before print",
        description: "The report could not be saved, so nothing was printed. Save the report, then print.",
        variant: "destructive",
      });
      return;
    }
  }
  let id = draftId;
  // The mandatory save above just CREATED the draft and returned its id; the
  // render closure's draftId is still null until the setState re-renders, and
  // spending a second ensureDraftOnce() here inserted a duplicate row for the
  // same worklist on the first print of a never-saved study.
  if (!id) id = saved ?? await ensureDraftOnce();
  if (!id) {
    w.close();
    toast({ title: "Could not save draft", description: "Print-like-final needs a saved draft.", variant: "destructive" });
    return;
  }
  setPrintingLikeFinal(true);
  try {
    const templateQs = reportLayoutTemplateQuery(reportLayout);
    const styleQs = `impressionStyle=${encodeURIComponent(impressionStyle)}`;
    // The per-report typography the radiologist stepped the preview to must
    // reach the paper too; without it here the print came out at the clinic
    // default and did not match the preview it was approved from. This comment
    // used to claim the Word export "already carried it" — it did not: measured
    // 27 Nov, a .docx built at no steps and one built at Font +4 / Spacing +4 had
    // byte-identical `document.xml`, because the blocks the sheet is assembled from
    // carry no stylesheet. `handleExportWord` now passes the same pair to the .docx.
    const formatQs = printFormatQuery(printFormatRef.current);
    const url = `/api/radiology/report-generator/drafts/${id}/print-preview?autoPrint=true&likeFinal=true&${templateQs}&${styleQs}&${formatQs}${serverRenderPreferenceQs()}`;
    let html = await api.get<string>(url);
    if (typeof html !== "string" || !html.trim()) {
      throw new Error("Empty print preview");
    }
    // Merge unsaved editor text into server layout; hydrate key images client-side.
    // The body is rebuilt from the live moment (see livePrintBodyHtmlAtClick) —
    // not the 300 ms-debounced memo — so the print can never regress below the
    // draft D-22 just saved.
    const live = readWorkspaceClinicalTexts();
    html = await finalizePrintPreviewHtml(html, {
      livePrintBodyHtml: livePrintBodyHtmlAtClick(),
      findingsText: live.findingsText,
      impressionText: live.impressionText,
      dicomWebBase: BROWSER_DICOMWEB_BASE,
      imageRefs,
      frozenKeyImageIdentities,
      includeProvenanceChrome: false,
      demography: {
        patientName: canonicalDemography.patientName,
        age: canonicalDemography.age,
        sex: canonicalDemography.sex,
        referringDoctor: canonicalDemography.referringDoctor,
        studyDate: canonicalDemography.studyDate,
        uhid: canonicalDemography.uhid,
        patientId: canonicalDemography.patientId,
        accessionNumber: canonicalDemography.accessionNumber,
        // X-2 — same identity fields the Word door passes at its own patch
        // (handleExportWord): demography-card edits do not set the clinical
        // dirty flag, so the conditional save above does not run — without
        // these two members a draft whose only recent edit was the STUDY/DOB
        // correction printed the stale identity row on paper.
        studyDescription: canonicalDemography.studyDescription,
        dateOfBirth: canonicalDemography.dateOfBirth,
      },
    });
    w.document.open();
    w.document.write(html);
    w.document.close();
    w.focus();
  } catch (err) {
    w.close();
    toast({
      title: "Print preview failed",
      description: err instanceof Error ? err.message : "Could not open print layout.",
      variant: "destructive",
    });
  } finally {
    setPrintingLikeFinal(false);
  }
}, [
  draftId, reportLayout, ensureDraftOnce, toast, imageRefs, impressionStyle,
  canonicalDemography, frozenKeyImageIdentities, livePrintBodyHtmlAtClick,
  dirty, contentLocked, saveDraft,
  readExportAuthorization,
]);

/** "Print anyway" from the nudge dialog: clears the nudge and runs the print
 *  with the same save-before-print guarantees as an unnudged print. */
const confirmedPrintLikeFinal = useCallback(async () => {
  setPrintCriticalNudge(null);
  await runPrintLikeFinal();
}, [runPrintLikeFinal]);

const handlePrintLikeFinal = useCallback(async () => {
  // ── Critical-finding communication nudge ──
  // The finalize gate already refuses to sign an uncommunicated critical
  // finding, but Print is an EARLIER door on the same report (the clinic's
  // chain runs ... Recommendation → Print → finalize): the paper copy is how
  // the finding reaches the referring clinician's hands, so this is the last
  // moment a reminder costs nothing. Gated on the comms flag exactly like
  // every other workflow surface, and skipped for a signed study — finalize
  // already demanded the communication for it, and a reprint must not nag.
  if (criticalCommsEnabled() && !contentLocked) {
    // Read the LIVE moment, like runPrintLikeFinal's own body one callback up:
    // findingsText/impressionText are the 300 ms-debounced mirrors, and a
    // critical finding typed in the window before the click dodged the
    // reminder. The finalize gate re-detects from live text, so signing stays
    // gated — this closes the gap for the print-time reminder itself.
    const live = readWorkspaceClinicalTexts();
    const hits = detectCriticalFindings(live.findingsText, [live.impressionText]);
    if (hits.length > 0 && !checklistComm.phoned) {
      const ws = useWorkspace.getState();
      const start = ws.activeStudyId ? (ws.criticalSlaStarts[ws.activeStudyId] ?? null) : null;
      setPrintCriticalNudge({
        labels: hits.map((h) => h.label),
        elapsedMinutes: start != null ? Math.max(0, Math.floor((Date.now() - start) / 60_000)) : null,
        slaMinutes: ws.criticalSlaMinutes,
      });
      return;
    }
  }
  await runPrintLikeFinal();
}, [checklistComm, contentLocked, runPrintLikeFinal]);

// ─── Teaching case save ─────────────────────────────────────────────────────
const handleSaveTeachingCase = useCallback(async () => {
  if (!studyId) return;
  try {
    const live = readWorkspaceClinicalTexts();
    await api.post("/api/teaching-cases/generate-from-report", {
      studyId,
      findings: live.findingsText,
      impression: live.impressionText,
      modality: workflow.currentRow?.modality,
      studyDescription: workflow.currentRow?.studyDescription,
      patientName: workflow.currentRow?.patientName,
    });
    toast({ title: "Saved as teaching case" });
  } catch (err) { toast({ title: "Teaching case save failed", description: err instanceof Error ? err.message : "Unknown error", variant: "destructive" }); }
}, [studyId, toast, workflow.currentRow]);

// The report this workspace is on (`linkedReportId`) and its typography
// adjustment (`printFormat`, `stepPrintFormat`, `setPrintFormat`) are derived
// above `buildClientPreviewHtml`, not here — that builder has to LIST the
// adjustment in its dependency array or a Font press cannot redraw the
// fallback. See the block under "── Preview typography ──" near the top.

// ─── Report share (WhatsApp) — dialog with phone + verify-then-send ─────────
const handleShare = useCallback(() => {
  const reportId = linkedReportIdRef.current;
  if (!reportId) {
    toast({
      title: "Finalize the report first",
      description: "WhatsApp send needs a signed patient report. Use Finalize, then Share.",
      variant: "destructive",
    });
    return;
  }
  setWhatsappShareOpen(true);
}, [toast]);

// ─── Verify / countersign (legacy D9) — additive; does not replace Finalize ─
const { data: finalReport } = useQuery<{
  id?: number;
  signedByName?: string | null;
  /** The three witnesses `isSignedArtifact` counts — signed_at, the status
   *  list, and a D5 structured document whose audit signature is final. A
   *  D5-signed row keeps the schema-default `status: "draft"`, so status alone
   *  sees neither of the last two. */
  signedAt?: string | Date | null;
  structuredJson?: { audit?: { signature?: { state?: string } } } | null;
  status?: string | null;
  lifecycle?: { state?: string; structuredSigned?: boolean; superseded?: boolean };
  version?: { superseded?: boolean };
}>({
  queryKey: ["workspace-final-report", linkedReportId],
  queryFn: () => api.get(`/api/patient-reports/${linkedReportId}`),
  enabled: !!linkedReportId,
});

/**
 * What the workspace is allowed to SAY about the report behind this study.
 *
 * Read from the server's own row, never inferred from `linkedReportId`: a
 * report row can exist and be bound while the signature did not happen (no
 * active signature on file, or 2+ and ambiguous — `autoSignReport` declines
 * rather than guess an author). The badge and the finalize button used to key
 * on the id alone, so an unsigned row read "Report signed" in green while the
 * toast three seconds earlier had said "Report saved but NOT signed".
 */
/**
 * E-10 — paper copies the server has recorded for this report: one
 * report_shares row (channel "print") per signed-artifact print fetch, read
 * from the report detail this hook already holds. The badge this feeds shows
 * the count beside Print; an afterprint invalidation refreshes it.
 */
const printShareCount = useMemo(() => {
  const shares = (finalReport as { shares?: Array<{ channel?: string | null }> } | null | undefined)?.shares;
  if (!Array.isArray(shares)) return 0;
  return shares.filter((sh) => sh?.channel === "print").length;
}, [finalReport]);

const signedReport = useMemo(() => {
  // One read of the queue row for the whole workspace. `signedElsewhereControlLock`
  // keeps this count pinned because a second hand-rolled `REPORT_FINAL` check
  // somewhere else can disagree with `contentLocked`, which prefers the detail
  // query — so the caption is taken from here rather than recomputed in the
  // canvas, and the badge and the button cannot tell two stories about one study.
  const studyFinal =
    workflow.currentRow?.status === "REPORT_FINAL" || workflow.currentRow?.status === "DELIVERED";
  return {
    ...signedReportDisplayState({
      reportId: linkedReportId,
      report: (finalReport as Record<string, unknown> | null | undefined) ?? null,
      studyFinal,
    }),
    studyFinal,
  };
}, [linkedReportId, finalReport, workflow.currentRow]);
unsignedDraftRef.current = signedReport.state !== "signed";

/**
 * A signed report prints as it was signed. The server already refuses the
 * typography nudge for any row with a signature on record, so the control is
 * disabled here instead of offering a click that changes nothing — and the
 * reason is stated in the preview, because "the buttons do not work" reads
 * exactly like a broken feature.
 */
const printFormatLocked = signedReport.state === "signed";

/**
 * The way back from a signature, offered in the same chip that says the report
 * is locked. Reads the row's own witnesses through `reopenControl`, and
 * withdraws through the audited route — see `lib/signatureReopen.ts`.
 */
const signatureReopen = useSignatureReopen({
  reportId: linkedReportId,
  report: finalReport
    ? {
        status: finalReport.status ?? null,
        signedAt: finalReport.signedAt ?? null,
        signedByName: finalReport.signedByName ?? null,
        structuredJson: finalReport.structuredJson ?? null,
        structuredSigned: finalReport.lifecycle?.structuredSigned,
      }
    : null,
  qc,
  toast,
});

const verifyGate = useMemo(
  () => canVerifyReport(
    {
      subjectName: session?.user?.name ?? undefined,
      role: session?.user?.role ?? undefined,
      permissions: (session?.user as { permissions?: string[] } | undefined)?.permissions,
    },
    finalReport ?? null,
  ),
  [session, finalReport],
);
const reportSuperseded = Boolean(finalReport?.version?.superseded || finalReport?.lifecycle?.superseded);
const canShowVerify = Boolean(finalReport) && verifyGate.allowed && !reportSuperseded;
canVerifyRef.current = canShowVerify;

const handleVerifyReport = useCallback(async () => {
  if (!finalReport || verifyBusy) return;
  const targetId = finalReport.id ?? linkedReportId;
  if (!targetId) return;
  setConfirmVerify(true);
}, [finalReport, verifyBusy, linkedReportId]);

const confirmedVerifyReport = useCallback(async () => {
  setConfirmVerify(false);
  setVerifyBusy(true);
  try {
    const targetId = finalReport?.id ?? linkedReportId;
    if (!targetId) return;
    await api.post(`/api/patient-reports/${targetId}/verify`, {
      verifiedByName: sessionFresh?.user?.name ?? undefined,
    });
    toast({ title: "Report verified" });
    void qc.invalidateQueries({ queryKey: ["workspace-final-report"] });
  } catch (err) {
    toast({
      title: "Verify failed",
      description: err instanceof Error ? err.message : "Error",
      variant: "destructive",
    });
  } finally {
    setVerifyBusy(false);
  }
}, [finalReport, linkedReportId, sessionFresh, toast, qc]);

verifyActionRef.current = () => {
  if (canShowVerify && !verifyBusy) void handleVerifyReport();
};

  return {
    exportingWord,
    exportingPdf,
    printingLikeFinal,
    presentationTemplates,
    clinicSettings,
    imageRefs,
    clinicReportLayout,
    reportLayout,
    livePrintBodyHtml,
    previewHtml,
    handleExportWord,
    handleExportPdf,
    handlePrintLikeFinal,
    confirmedPrintLikeFinal,
    printCriticalNudge,
    setPrintCriticalNudge,
    handleSaveTeachingCase,
    handleShare,
    linkedReportId,
    linkedReportIdRef,
    finalReport,
    signedReport,
    signatureReopen,
    /**
     * E-10 — paper copies the SERVER has already recorded for this report
     * (report_shares rows with channel "print" — one is logged on every
     * signed-artifact print fetch). Read from the report detail the workspace
     * already holds, so the badge is the server's count, not the tab's.
     */
    printShareCount,
    verifyGate,
    canShowVerify,
    handleVerifyReport,
    confirmedVerifyReport,
    confirmVerify,
    setConfirmVerify,
    verifyBusy,
    printFormat,
    printFormatLocked,
    stepPrintFormat,
    setPrintFormat,
  };
}
