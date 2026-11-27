import { Router, type IRouter, type Request } from "express";
import { db } from "@workspace/db";
import {
  patientReportsTable,
  reportSharesTable,
  signaturesTable,
  patientsTable,
  testsTable,
  clinicSettingsTable,
  reportTemplatesTable,
  radiologyStudiesTable,
  radiologyInstitutionalStylesTable,
  pacsSettingsTable,
} from "@workspace/db/schema";
import { eq, and, desc, sql, ilike, or, isNull, isNotNull, inArray } from "drizzle-orm";
import {
  freezeReportPresentation, getReportPresentationFreeze, parseExplicitTemplateParam, resolveTemplateForRender,
  resolveTemplateRecordForRender, SignedPresentationCertificateError,
  resolvePublishedTemplateForSigning, signedPresentationRefusalBody,
  captureLetterpadHeaderForSigning,
} from "../lib/presentationTemplateStore";
import type { CopyType, TemplateVersionRecord } from "../lib/presentationTemplateModel";

/** The transaction a signing door is running in, or the pool when a caller has
 *  no transaction to lend. Threading it through the freeze and the audit entry is
 *  what makes a signature and its certificate one atomic event. */
type ReportsTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
import { sendReportDelivery } from "./whatsapp";
import crypto from "node:crypto";
import {
  whatsappSettingsTable,
  radiologyShareLinksTable,
} from "@workspace/db/schema";
import { sendReportEmail } from "../email";
import { requireStaffAuth, FULL_ACCESS_ROLES, type StaffAuthRequest } from "../middleware/requireStaffAuth";
import { hookConsumeOnReportVerified } from "../lib/inventoryConsumption";
import { nextDocumentCounter } from "../lib/documentNumberCounters";
import {
  PageCountBusy,
  renderHtmlPageCount,
  renderHtmlToPdf,
  respondPdfRendererUnavailable,
} from "../lib/htmlToPdf";
import { convertPdfToPdfA, ghostscriptBin } from "../lib/pdfArchive";
import {
  buildSpinalCanalApTableHtml,
  buildSpinalCanalApTextBlock,
  loadCanalApProvenanceForStudy,
} from "../lib/spinalCanalApTable";
import { insertCanalTableIntoBody } from "@workspace/measurements";
import { extractCareCanalApProvenance } from "../lib/structuredJsonColumn";
import { pinnedCanalApBlock } from "../lib/structuredReport/renderer";
import { isObstetricUsgStudy } from "../lib/usgModality";
import {
  ACCESSION_ROW_LABEL,
  applyDemographyOverridesToIdentity,
  captureReportIdentity,
  captureSignerDisplay,
  effectiveReportIdentity,
  effectiveSignerDisplay,
  loadReportIdentityForRender,
  patientFactsFromMaster,
  type FrozenReportIdentity,
  type ReportIdentityTarget,
  signerDisplayFromStyle,
} from "../lib/reportStudyIdentity";
import { checkPcpndtFormFCompliance, PCPNDT_OVERRIDE_ROLES } from "../lib/pcpndtCompliance";
import {
  aiReviewStateUnavailableError,
  checkUnreviewedAiFinalize,
  unreviewedAiFinalizeError,
} from "../lib/reportComposer/unreviewedAiGuard";
// ── Ticket D5 — structured signed-report path (flag-gated, legacy default) ───
import {
  radiologyReportDraftsTable,
  radiologyWorklistTable,
  reportFindingInstancesTable,
  radiologyQuickFindingsTable,
  auditLogsTable,
  patientReportAmendmentsTable,
  radiologyReportPresentationFreezeTable,
  radiologyPacsArchiveRevisionsTable,
} from "@workspace/db/schema";
// ── Ticket D7 — structured amendment chain ───────────────────────────────────
import {
  prepareStructuredAmendment,
  type AmendmentParent,
} from "../lib/radiologyD1AmendmentWriter";
import { asc } from "drizzle-orm";
import { isFeatureEnabledServer } from "../lib/featureFlags";
import {
  RadiologyIdentityError,
  assertCombinedSiblingSamePatient,
  bindRadiologyReportIdentity,
  claimWorklistForFinalize,
  isRadiologyReportType,
  loadDemographyOverridesForSignedReport,
  type BoundRadiologyIdentity,
} from "../lib/radiologyIdentity";
import {
  canStructuredSign,
  canStructuredVerify,
  SIGN_DENY_ROLES,
  prepareStructuredFinalReport,
  buildFinalD1Source,
  parseDraftImpression,
  STRUCTURED_RENDERER_VERSION,
  type FinalWorklistRow,
} from "../lib/radiologyD1FinalWriter";
import { verifyContentSha256 } from "../lib/structuredReport/hash";
import {
  authorizeSignatureBlock,
  classifySignedReportPatch,
  isSignedArtifact,
  resolveSignerIdentity,
} from "../lib/signedArtifactGuard";
import {
  renderReportDocument,
  formatReportDateShort,
  reportAuthority,
  type ReportDocumentModel, type ReportKeyImageModel, type ReportParameterRow, type ReportPatientRow, type ReportSignatureModel,
} from "../lib/reportPresentation";
import {
  resolveReportPrintKeyImagesDetailed,
  freezeUncoveredImageRefsForSign,
  frozenIntegrityBannerHtml,
  unresolvedDraftBannerHtml,
} from "../lib/frozenKeyImages";
import {
  freezeForSignSafely,
  type FrozenImageSignOutcome,
} from "../lib/frozenKeyImageSignOutcome";
import {
  REPORT_HEADER_SCALE_KEY,
  REPORT_LOGO_SCALE_KEY,
  REPORT_FOOTER_SCALE_KEY,
} from "../lib/reportLetterheadScale";
import {
  applyInstitutionalTemplateOverrides,
  buildReportSurfaceCss,
  DEFAULT_INSTITUTIONAL_STYLE,
  effectiveFormatNudge,
  parseReportFormatNudge,
  withLetterpadHeader,
  type ReportFormatNudge,
} from "../lib/institutionalReportStyle";
import {
  materializeFindings,
  CatalogStoreFindingResolver,
  type MaterializationOutput,
} from "../lib/radiologyFindingMaterializer";
import { DrizzleCatalogStore } from "../lib/radiologyCatalog/drizzleStore";
import { DrizzleStructuredReportCatalogPort } from "../lib/structuredReport/catalogAccess";
import { validateStructuredReport } from "../lib/structuredReport/validator";
import { noFindingsCatalogPort } from "../lib/radiologyD1DraftWriter";
import { UnavailableAiRulesRegistryPort } from "../lib/structuredReport/aiRulesRegistry";
import { canonicalHashPayload, computeChainHash, auditLog } from "../lib/audit";
import {
  classifySignedReportBody,
  readContentOverride,
  signedContentRefusal,
  type SignedReportContentClassification,
} from "../lib/signedReportContentGuard";
// BEND-1 — durable D10 re-delivery obligations + shared recipient masking.
import { maskRecipient } from "../lib/redeliveryRules";
import { whatsappSendVerdict } from "../lib/reportDeliveryReceipts";
import { createObligationsForAmendment, completeObligationsForDelivery, isRedeliveryAutoSendEnabled } from "../lib/redeliveryObligations";
import { enqueueRadiologyJob } from "../lib/radiologyJobs";
import { REDELIVERY_SEND_JOB } from "../lib/radiologyJobHandlers";
import { radiologyRedeliveryObligationsTable } from "@workspace/db/schema";
// ── Ticket D6 — structured read path (flag-gated, legacy display default) ───
import { readStructuredReport, type StructuredReadResult } from "../lib/radiologyStructuredRead";
// ── Ticket D8 — canonical amendment-chain resolution (read-only) ─────────────
import {
  resolveReportVersion,
  type ResolvedReportVersion,
  type ResolveMode,
} from "../lib/radiologyReportVersion";

export const patientReportsRouter: IRouter = Router();
export const signaturesRouter: IRouter = Router();
// Public — no auth. Mounted at /api/p/r in routes/index.ts. Used by patient
// WhatsApp links to download a verified report PDF without staff sign-in.
export const publicReportsRouter: IRouter = Router();

// One-time startup backfill: clear any publicToken values that were minted
// before the publicTokenExpiresAt column existed. Those tokens have no expiry
// and the public download route now treats NULL expiry as expired, so clearing
// the token field simply makes the rejection explicit and immediate.
export async function backfillExpirePublicTokens(): Promise<void> {
  // Only target rows that already have a token but lack an expiry — rows that
  // never had a public token need no change and should not be touched.
  const result = await db.update(patientReportsTable)
    .set({ publicToken: null, publicTokenExpiresAt: null })
    .where(and(isNotNull(patientReportsTable.publicToken), isNull(patientReportsTable.publicTokenExpiresAt)));
  // result.rowCount may or may not be defined depending on driver version
  const count = (result as unknown as { rowCount?: number }).rowCount ?? 0;
  if (count > 0) {
    // Use process.stdout to avoid circular import with logger
    process.stdout.write(`[startup] Cleared ${count} legacy public token(s) without expiry\n`);
  }
}

// AUTO_SHARE_TTL_MS: links minted automatically (e.g. on WhatsApp delivery) last
// 72 hours. Explicit /public-link requests always rotate immediately.
const AUTO_SHARE_TTL_MS = 72 * 60 * 60 * 1000;

// ensurePublicToken — used by auto-share paths (WhatsApp on verify) and by
// the patient portal (session-authenticated "view my report" links).
// Reuses an existing token only if it is still valid; otherwise rotates.
export async function ensurePublicToken(reportId: number): Promise<string | null> {
  const [row] = await db.select().from(patientReportsTable).where(eq(patientReportsTable.id, reportId));
  if (!row) return null;
  const now = new Date();
  const tokenStillValid =
    row.publicToken &&
    row.publicTokenExpiresAt &&
    row.publicTokenExpiresAt > now;
  if (tokenStillValid) return row.publicToken!;
  const token = crypto.randomBytes(24).toString("base64url");
  const expiresAt = new Date(now.getTime() + AUTO_SHARE_TTL_MS);
  const [updated] = await db.update(patientReportsTable)
    .set({ publicToken: token, publicTokenExpiresAt: expiresAt })
    .where(eq(patientReportsTable.id, reportId))
    .returning();
  return updated?.publicToken ?? token;
}

/** Public base URL for report links built without an HTTP request to derive
 *  them from (matches the identical pattern in radiologyJobHandlers.ts's
 *  publicBaseUrl(), used for the WhatsApp/email delivery links this report's
 *  QR now points at the same way). */
function qrPublicBaseUrl(): string | null {
  const raw = process.env.PUBLIC_BASE_URL || process.env.APP_PUBLIC_URL || "";
  return raw ? raw.replace(/\/+$/, "") : null;
}

/**
 * R1.4 — a REAL, scannable QR code (PNG data: URL) encoding the report's
 * own public verification link — the same tokenized /api/p/r/:token/pdf
 * link WhatsApp/email delivery already sends, generated server-side with the
 * `qrcode` package (already used elsewhere in this codebase for bills/kiosk/
 * UPI QR codes). Replaces a static placeholder box that encoded nothing.
 *
 * Only ever generated for a report that is actually publicly downloadable
 * (verified/delivered — the same statuses the public pdf route itself
 * requires) so a scan can never land on a 403 "not yet finalized" page; a
 * draft/pending report renders with no QR block at all rather than a QR
 * pointing at a link that doesn't work yet. Failure-tolerant like every
 * other optional presentation element (key images, logo): a QR generation
 * or token-mint problem must never block printing.
 */
async function generateReportQrDataUrl(reportId: number, status: string): Promise<string | null> {
  if (status !== "verified" && status !== "delivered") return null;
  const base = qrPublicBaseUrl();
  if (!base) return null;
  try {
    const token = await ensurePublicToken(reportId);
    if (!token) return null;
    const QRCode = await import("qrcode");
    return await QRCode.toDataURL(`${base}/api/p/r/${token}/pdf`, {
      errorCorrectionLevel: "M", margin: 1, width: 200,
      color: { dark: "#000000", light: "#ffffff" },
    });
  } catch {
    return null;
  }
}

// rotatePublicToken — always issues a fresh token with a new expiry.
// Called by the explicit POST /patient-reports/:id/public-link endpoint so
// that every share request invalidates the previous link.
async function rotatePublicToken(reportId: number): Promise<{ token: string; expiresAt: Date } | null> {
  const [row] = await db.select().from(patientReportsTable).where(eq(patientReportsTable.id, reportId));
  if (!row) return null;
  const token = crypto.randomBytes(24).toString("base64url");
  const expiresAt = new Date(Date.now() + AUTO_SHARE_TTL_MS);
  await db.update(patientReportsTable)
    .set({ publicToken: token, publicTokenExpiresAt: expiresAt })
    .where(eq(patientReportsTable.id, reportId));
  return { token, expiresAt };
}

// Defense-in-depth: enforce staff authentication at the router level.
// The print/pdf/share endpoints render patient PHI into HTML; the create/patch
// endpoints store parameters whose flag values are interpolated into HTML.
// Neither must be reachable without a valid staff session.
patientReportsRouter.use(requireStaffAuth);
signaturesRouter.use(requireStaffAuth);

// ────────────────────────────────────────────────────────────────────────────
// Ticket D6 — structured read path (flag-gated; legacy display is the default)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Run the D6 read pipeline for one patient_reports row when the read flag is
 * on and the row is a radiology report carrying structured_json. Returns null
 * whenever the display must be the stored legacy body with no diagnostics
 * attached (flag off / not radiology / no structured document) — callers then
 * behave byte-identically to the pre-D6 route. NEVER writes anything.
 */
async function applyStructuredRead(r: {
  id: number;
  type: string;
  body: string;
  structuredJson: unknown;
  renderEngineVersion: string | null;
  catalogVersion: string | null;
}): Promise<StructuredReadResult | null> {
  if (r.type !== "radiology" || r.structuredJson == null) return null;
  try {
    // Flag check INSIDE the try: a transient feature_flags read failure must
    // degrade to the stored legacy body, never 500 a report display.
    if (!(await isFeatureEnabledServer("ff_radiology_structured_read"))) return null;
    const catalogStore = new DrizzleCatalogStore();
    const result = await readStructuredReport(
      { body: r.body, structuredJson: r.structuredJson, renderEngineVersion: r.renderEngineVersion, catalogVersion: r.catalogVersion },
      {
        catalogPort: new DrizzleStructuredReportCatalogPort(catalogStore),
        // R14b: the finalize audit row D5 wrote for this document. entityType
        // is part of the predicate so the (entity_type, entity_id) composite
        // index serves this lookup — without it the planner has to scan every
        // 'finalize' row ever written, on every structured report display.
        auditLogLookup: async (docId, hash) => {
          const rows = await db
            .select({ newValue: auditLogsTable.newValue })
            .from(auditLogsTable)
            .where(and(
              eq(auditLogsTable.action, "finalize"),
              eq(auditLogsTable.entityType, "structured_report"),
              eq(auditLogsTable.entityId, docId),
            ))
            .limit(5);
          return rows.some((row) => (row.newValue ?? "").includes(hash));
        },
        // R14c (D7): the validator asks about the PRIOR document of an
        // amendment row. The linkage row is the proof it exists and was
        // signed-final at amend time; the parent row's live document supplies
        // the state. "Already amended" must exclude the very document being
        // read — a chain is linear, and the row on screen IS that amendment.
        amendsLookup: async (priorDocId) => {
          const [link] = await db
            .select()
            .from(patientReportAmendmentsTable)
            .where(eq(patientReportAmendmentsTable.originalDocumentId, priorDocId))
            .limit(1);
          if (!link) return null;
          const [parentRow] = await db
            .select({ structuredJson: patientReportsTable.structuredJson })
            .from(patientReportsTable)
            .where(eq(patientReportsTable.id, link.originalReportId))
            .limit(1);
          const parentDoc = parentRow?.structuredJson as { audit?: { signature?: { state?: string } } } | null;
          const state = parentDoc?.audit?.signature?.state;
          if (typeof state !== "string") return null;
          const selfDocId = (r.structuredJson as { document_id?: unknown })?.document_id;
          return {
            state,
            alreadyAmendedBy: link.amendedDocumentId === selfDocId ? null : link.amendedDocumentId,
          };
        },
      },
    );
    // Phase 5 audit: a divergence or integrity failure must leave a server-
    // side trace on EVERY surface (GET /:id and all five buildReportHtml
    // consumers inherit this single choke point). Log-only — the read path
    // never writes to the database.
    if (result.comparisonClass === "CLINICAL_DIFFERENCE" || result.comparisonClass === "INVALID_STRUCTURED_JSON") {
      console.warn("[patient-reports] D6 structured read fell back to the stored body:", JSON.stringify({
        reportId: r.id,
        comparisonClass: result.comparisonClass,
        hashVerified: result.diagnostics.hashVerified,
        fallbackReason: result.diagnostics.fallbackReason,
        divergentLines: result.diagnostics.divergentLines.length,
        validationErrors: result.diagnostics.validationErrors.map((e) => e.rule),
      }));
    }
    return result;
  } catch (err) {
    // A read-path failure must never break report display — legacy body wins.
    console.error("[patient-reports] D6 structured read failed (non-fatal, serving stored body):", err);
    return null;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Ticket D7 — structured amendment chain (helpers; route registered below)
// ────────────────────────────────────────────────────────────────────────────

export interface AmendmentChainInfo {
  rootReportId: number;
  latestReportId: number;
  superseded: boolean;
  chain: Array<{
    sequenceNumber: number;
    originalReportId: number;
    amendedReportId: number;
    amendedDocumentId: string;
    reason: string;
    amendedByName: string;
    createdAt: Date;
  }>;
}

/**
 * Ticket D8 — the D7-shaped `amendment` response key, now derived from the
 * canonical resolver's output (one chain implementation, zero duplicate
 * queries). Shape is unchanged for existing clients; null when the served
 * row has no amendment chain. `superseded` describes the row being SERVED.
 */
function amendmentKeyFromVersion(version: ResolvedReportVersion): AmendmentChainInfo | null {
  if (version.resolutionReason === "no_chain" || !version.links || version.links.length === 0) return null;
  return {
    rootReportId: version.rootReportId,
    latestReportId: version.latestReportId,
    superseded: version.resolvedSuperseded,
    chain: version.links.map((l) => ({
      sequenceNumber: l.sequenceNumber,
      originalReportId: l.originalReportId,
      amendedReportId: l.amendedReportId,
      amendedDocumentId: l.amendedDocumentId,
      reason: l.reason,
      amendedByName: l.amendedByName,
      createdAt: l.createdAt,
    })),
  };
}

/** D8 — the additive `version` metadata object every read/delivery surface
 *  reports. Never includes full rows; ids + banner facts only. */
function versionMetadata(version: ResolvedReportVersion) {
  return {
    requestedReportId: version.requestedReportId,
    resolvedReportId: version.resolvedReportId,
    rootReportId: version.rootReportId,
    latestReportId: version.latestReportId,
    sequenceNumber: version.sequenceNumber,
    totalVersions: version.totalVersions,
    superseded: version.resolvedSuperseded,
    requestedSuperseded: version.superseded,
    amendmentReason: version.amendmentReason,
    latestAmendmentReason: version.latestAmendmentReason,
    resolutionReason: version.resolutionReason,
    warnings: version.warnings,
    ...(version.chain ? { chain: version.chain } : {}),
  };
}

/** D8 Phase 7 — one structured diagnostic line per resolution that matters:
 *  a redirect, a superseded serve, or a chain-integrity warning. Read paths
 *  stay write-free; this is log-only. */
function logVersionResolution(surface: string, version: ResolvedReportVersion, context?: Record<string, unknown>) {
  if (
    version.resolvedReportId === version.requestedReportId &&
    !version.resolvedSuperseded &&
    version.warnings.length === 0
  ) return;
  console.warn("[patient-reports] D8 version resolution:", JSON.stringify({
    surface,
    requestedReportId: version.requestedReportId,
    deliveredReportId: version.resolvedReportId,
    rootReportId: version.rootReportId,
    latestReportId: version.latestReportId,
    sequenceNumber: version.sequenceNumber,
    totalVersions: version.totalVersions,
    superseded: version.resolvedSuperseded,
    historicalOverride: version.resolutionReason === "explicit_specific" || version.resolutionReason === "explicit_root",
    resolutionReason: version.resolutionReason,
    warnings: version.warnings,
    ...context,
  }));
}

/** D8 — pick the effective resolve mode for a surface: explicit query wins;
 *  otherwise default to LATEST only when the structured-final flag (the only
 *  mechanism that creates amendments) is on. Flag OFF ⇒ "specific", i.e. the
 *  exact pre-D8 behavior. A flag-read failure degrades to "specific". */
async function effectiveResolveMode(explicit: string | undefined): Promise<ResolveMode> {
  if (explicit === "latest" || explicit === "specific" || explicit === "root") return explicit;
  try {
    return (await isFeatureEnabledServer("ff_radiology_structured_final")) ? "latest" : "specific";
  } catch {
    return "specific";
  }
}

/** D8 Phase 5 — response metadata stating exactly which revision was
 *  delivered (also what file-naming keys off). Additive headers only. */
function setVersionHeaders(res: { setHeader(name: string, value: string): unknown }, version: ResolvedReportVersion) {
  res.setHeader("X-Report-Requested-Id", String(version.requestedReportId));
  res.setHeader("X-Report-Delivered-Id", String(version.resolvedReportId));
  res.setHeader("X-Report-Version", `${version.sequenceNumber}/${version.totalVersions}`);
  if (version.resolvedSuperseded) res.setHeader("X-Report-Superseded", "true");
}

/** D8 Phase 6/7 — the auditable requested-vs-delivered record for delivery
 *  surfaces. Written to the hash-chained audit log ONLY when the resolution
 *  is noteworthy (redirect, superseded serve, historical override, or chain
 *  warning); an ordinary same-id delivery stays exactly as cheap as before.
 *  auditLog never throws (fire-and-forget contract), so deliveries cannot be
 *  broken by audit failures. Signed report bytes are never touched. */
async function auditDeliveryResolution(
  surface: string,
  version: ResolvedReportVersion,
  actor: { userId?: number | null; userName?: string; role?: string },
  context?: Record<string, unknown>,
) {
  const historicalOverride =
    version.resolutionReason === "explicit_specific" || version.resolutionReason === "explicit_root";
  if (
    version.resolvedReportId === version.requestedReportId &&
    !version.resolvedSuperseded &&
    !historicalOverride &&
    version.warnings.length === 0
  ) return;
  await auditLog({
    userId: actor.userId ?? null,
    userName: actor.userName ?? "system",
    role: actor.role ?? "system",
    action: "deliver_version",
    module: "radiology",
    entityType: "patient_report",
    entityId: String(version.resolvedReportId),
    newValue: JSON.stringify({
      surface,
      requestedReportId: version.requestedReportId,
      deliveredReportId: version.resolvedReportId,
      rootReportId: version.rootReportId,
      latestReportId: version.latestReportId,
      sequenceNumber: version.sequenceNumber,
      totalVersions: version.totalVersions,
      superseded: version.resolvedSuperseded,
      historicalOverride,
      warnings: version.warnings,
      ...context,
    }),
    reason: version.resolutionReason,
  });
}

/** D8 — version-suffixed filename for saved PDFs/HTML ("where practical":
 *  only when the report actually has multiple versions). */
function versionedFilename(version: ResolvedReportVersion): string {
  const base = (version.resolvedReport.reportNumber || `report-${version.resolvedReportId}`).replace(/[^A-Za-z0-9._-]+/g, "_");
  const suffix = version.totalVersions > 1 ? `-v${version.sequenceNumber}of${version.totalVersions}${version.resolvedSuperseded ? "-SUPERSEDED" : ""}` : "";
  return `${base}${suffix}.pdf`;
}

// ── Ticket D9 — amendment verify-path hardening ──────────────────────────────

interface StructuredSignedDocShape {
  document_id: string;
  audit: {
    revision?: number;
    signature: {
      state?: string;
      signed_by?: string;
      signed_at?: string;
      signed_content_sha256?: string;
      amends_document_id?: string;
    };
  };
}

/** The row carries a signed-FINAL structured document (shape gate only —
 *  full D1 validation is D6's job; this decides which lifecycle the sign/
 *  verify routes apply). */
function structuredSignedDocOf(structuredJson: unknown): StructuredSignedDocShape | null {
  const doc = structuredJson as StructuredSignedDocShape | null;
  if (
    doc && typeof doc === "object" && !Array.isArray(doc) &&
    typeof doc.document_id === "string" &&
    doc.audit?.signature?.state === "final"
  ) return doc;
  return null;
}

/** D9 Phase 7 — hash-chained lifecycle audit record (attempts, rejections,
 *  legacy-sign refusals, signed-artifact mutations, signature withdrawals).
 *  Success events are written INSIDE the verify transaction instead, so they
 *  roll back with it. auditLog never throws. `audit_logs.action` is a free-text
 *  column with no CHECK constraint, so widening this union is not a schema
 *  change.
 *
 *  `verify_attempt`/`verify_rejected` belong to the STRUCTURED countersign path
 *  only; the legacy path audits as `legacy_verify`, so a row's action still
 *  tells you which of the two paths produced it. */
async function auditLifecycleEvent(
  action:
    | "verify_attempt"
    | "verify_rejected"
    | "legacy_verify"
    | "legacy_sign_rejected"
    | "legacy_sign"
    | "signed_mutation_rejected"
    | "critical_state_changed"
    | "critical_acknowledged"
    | "signature_withdrawn",
  actor: { userId?: number | null; userName?: string; role?: string },
  entityId: string,
  payload: Record<string, unknown>,
  reason: string,
  // `audit_logs.old_value` is documented as "JSON snapshot of previous state",
  // so this is where the state a destructive act replaced belongs.
  oldValue?: string,
  // A signing door passes its transaction so the audit row commits — or rolls
  // back — with the signature it documents. Without one the audit stays the
  // fire-and-forget helper it has always been for every other caller.
  executor?: ReportsTx,
) {
  await auditLog({
    userId: actor.userId ?? null,
    userName: actor.userName ?? "system",
    role: actor.role ?? "system",
    action,
    module: "radiology",
    entityType: "patient_report",
    entityId,
    oldValue: oldValue ?? null,
    newValue: JSON.stringify(payload),
    reason,
  }, executor);
}

// ────────────────────────────────────────────────────────────────────────────
// Signed-report content guard
//
// `patient_reports.body` is the authoritative signed artifact and is what
// reportPresentation.ts renders into the print page, the PDF, the WhatsApp link
// and the PACS archive. Nothing on the server inspected it: POST / defaults it
// to "" and POST /:id/sign checked nine conditions, none of them about the text.
// Report Hub reaches a blank signed report in three clicks — New Report sends no
// `body` at all (ReportHub.tsx:490) and SignDialog then sends only
// `{ signatureId }` (:970).
//
// The classifier is deliberately narrow: no minimum word count, no required
// sections, no opinion on correctness. It asks only whether any authored
// characters survive once markup and the template's unconditional labels are
// removed. See lib/signedReportContentGuard.ts.
// ────────────────────────────────────────────────────────────────────────────

/**
 * Pathology keeps its content in `parameters`; radiology keeps it in `body`.
 * The schema comment claiming radiology rows leave `parameters` null is out of
 * date — radiologyReportLifecycle.ts writes modality/accession there — so the
 * type column, not `parameters`, is what tells the two apart.
 */
function assessSignableContent(row: {
  type: string;
  body: string | null;
  parameters: string | null;
  testDepartment?: string | null;
}): SignedReportContentClassification | null {
  if (isRadiologyReportType(row.type, row.testDepartment)) {
    const content = classifySignedReportBody(row.body);
    return content.level === "ok" ? null : content;
  }
  if (typeof row.body === "string" && row.body.trim() !== "") return null;
  if (hasParameterContent(row.parameters)) return null;
  return classifySignedReportBody("");
}

/** Unparseable `parameters` counts as content: never refuse on a parse failure. */
function hasParameterContent(parameters: string | null): boolean {
  if (typeof parameters !== "string" || parameters.trim() === "") return false;
  try {
    const parsed: unknown = JSON.parse(parameters);
    if (Array.isArray(parsed)) return parsed.length > 0;
    return parsed !== null && typeof parsed === "object" && Object.keys(parsed).length > 0;
  } catch {
    return true;
  }
}

/**
 * D9 Phase 3 — structured countersign. Verifies a structured-SIGNED root or
 * amendment directly from its current lifecycle state (draft — legacy sign
 * is refused for these rows, the D1 signature IS the sign step).
 *
 * Guarantees:
 *  - verifier identity comes exclusively from the authenticated session;
 *  - verifier must differ from the original signer (row AND document);
 *  - content_sha256 must verify BEFORE verification — tampered documents are
 *    never countersigned;
 *  - superseded historical versions are never verified (no policy override
 *    in D9) and a corrupt chain blocks verification outright;
 *  - the signed structured document bytes are NEVER touched — only row-level
 *    verification fields + status are stamped;
 *  - row update and the hash-chained "verify" audit record commit in ONE
 *    transaction; any failure rolls both back.
 *
 * Returns {status, body} for the route to send.
 */

/**
 * The unreviewed-AI gate for BOTH verify doors (legacy countersign and the
 * structured D9 countersign). POST / and POST /:id/sign already refuse a report
 * whose study still has unreviewed composer changes; /verify is the third
 * signed-artifact door and the only one that never asked. A draft can become
 * signed, and a NEW unreviewed AI draft can appear on the same study between
 * signing and countersigning — verification must re-ask at the moment it opens
 * the door, not trust that sign checked once.
 *
 * Same lookup keys as the sign route (`patient_reports.study_id` holds the
 * worklist row id; the composer job may be scoped by either), same radiology-only
 * scope, same fail-closed 503 when the review state cannot be determined.
 */
async function unreviewedAiVerifyGate(
  existing: { id: number; type: string; studyId: number | null },
): Promise<{ blocked: false } | { blocked: true; status: number; body: Record<string, unknown> }> {
  if (!isRadiologyReportType(existing.type)) return { blocked: false };
  const aiReview = await checkUnreviewedAiFinalize({
    worklistId: existing.studyId ?? null,
    studyId: existing.studyId ?? null,
    reportId: existing.id,
  });
  if (aiReview.state === "unreviewed") {
    return { blocked: true, status: 409, body: unreviewedAiFinalizeError(aiReview.draft) };
  }
  if (aiReview.state === "unknown") {
    return { blocked: true, status: 503, body: aiReviewStateUnavailableError() };
  }
  return { blocked: false };
}

async function performStructuredVerify(
  session: NonNullable<StaffAuthRequest["staffSession"]>,
  existing: { id: number; type: string; status: string; signedByName: string | null; signatureId: number | null; structuredJson: unknown; studyId: number | null },
  doc: StructuredSignedDocShape,
  verifierSigId: number | null,
  verifierNotes: string | null,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const actor = { userId: session.subjectId, userName: session.subjectName, role: session.role };
  const revision = doc.audit.revision ?? null;
  await auditLifecycleEvent("verify_attempt", actor, doc.document_id, { reportId: existing.id, revision }, "structured_countersign");

  const authority = canStructuredVerify(session);
  if (!authority.allowed) {
    await auditLifecycleEvent("verify_rejected", actor, doc.document_id, { reportId: existing.id, revision }, authority.reason ?? "verify_authority_required");
    return { status: 403, body: { error: "verify_authority_required", detail: authority.reason } };
  }

  if (existing.status === "verified" || existing.status === "delivered") {
    return { status: 409, body: { error: "Report already verified" } };
  }

  // Unreviewed-AI gate — the same rule the sign door and the finalize door
  // already enforce, re-asked at the countersign moment. After authority (an
  // unauthorized caller is refused without learning anything about review
  // state), before the hash/chain work and the stamping transaction below.
  const aiGate = await unreviewedAiVerifyGate(existing);
  if (aiGate.blocked) {
    await auditLifecycleEvent(
      "verify_rejected",
      actor,
      doc.document_id,
      { reportId: existing.id, revision },
      aiGate.status === 409 ? "unreviewed_ai_compose_changes" : "ai_review_state_unavailable",
    );
    return { status: aiGate.status, body: aiGate.body };
  }

  // Signer/verifier distinctness — against BOTH the row-level signer and the
  // document's cryptographic signer. Session identity only; client strings
  // never participate.
  const sessionName = session.subjectName.trim().toLowerCase();
  const rowSigner = (existing.signedByName ?? "").trim().toLowerCase();
  const docSigner = (doc.audit.signature.signed_by ?? "").trim().toLowerCase();
  if (sessionName === rowSigner || sessionName === docSigner) {
    await auditLifecycleEvent("verify_rejected", actor, doc.document_id, { reportId: existing.id, revision, signer: existing.signedByName }, "verifier_must_differ_from_signer");
    return { status: 409, body: { error: "verifier_must_differ", message: "Verifier must be a different person from the signer" } };
  }

  // Integrity gate: the stored document must hash-verify before anyone
  // countersigns it.
  const hashCheck = verifyContentSha256(existing.structuredJson as Parameters<typeof verifyContentSha256>[0]);
  if (!hashCheck.ok) {
    await auditLifecycleEvent("verify_rejected", actor, doc.document_id, { reportId: existing.id, revision }, "content_hash_verification_failed");
    return { status: 409, body: { error: "structured_hash_verification_failed", message: "The stored structured document does not verify against its content hash. Verification refused; investigate before countersigning." } };
  }

  // Chain position: only the version that is (still) the newest may normally
  // become deliverable. Corrupt chains block verification outright.
  const version = await resolveReportVersion(existing.id, { mode: "specific", includeChain: true });
  if (version && version.warnings.length > 0) {
    await auditLifecycleEvent("verify_rejected", actor, doc.document_id, { reportId: existing.id, revision, warnings: version.warnings }, "chain_integrity_warning");
    return { status: 409, body: { error: "chain_integrity_warning", detail: version.warnings } };
  }
  if (version && version.superseded) {
    await auditLifecycleEvent("verify_rejected", actor, doc.document_id, { reportId: existing.id, revision, latestReportId: version.latestReportId }, "superseded_version_cannot_be_verified");
    return { status: 409, body: { error: "superseded_version_cannot_be_verified", message: "A newer signed amendment exists; verify the latest version instead.", latestReportId: version.latestReportId } };
  }

  // Optional verifier signature image — validated like the legacy path, and
  // still bound by distinctness on the signature id.
  if (verifierSigId != null) {
    const [sig] = await db.select().from(signaturesTable).where(eq(signaturesTable.id, verifierSigId));
    if (!sig) return { status: 404, body: { error: "Verifier signature not found" } };
    const auth = authorizeSignatureBlock({
      blockUserId: sig.userId,
      blockIsActive: sig.isActive,
      sessionUserId: session.subjectId,
    });
    if (!auth.ok) {
      await auditLifecycleEvent("verify_rejected", actor, doc.document_id, { reportId: existing.id, revision, signatureId: verifierSigId, blockOwnerId: sig.userId ?? null }, auth.code);
      return { status: auth.code === "signature_not_active" ? 400 : 403, body: { error: auth.code, message: auth.message } };
    }
    if (existing.signatureId && existing.signatureId === verifierSigId) {
      await auditLifecycleEvent("verify_rejected", actor, doc.document_id, { reportId: existing.id, revision }, "verifier_signature_matches_signer");
      return { status: 409, body: { error: "verifier_must_differ", message: "Verifier must be a different person from the signer" } };
    }
  }

  try {
    const updated = await db.transaction(async (tx) => {
      // Re-read inside the transaction — the pre-checks above are advisory;
      // these are authoritative.
      const [row] = await tx.select().from(patientReportsTable).where(eq(patientReportsTable.id, existing.id)).limit(1);
      if (!row) throw new AmendError(404, "report_not_found");
      if (row.status === "verified" || row.status === "delivered") throw new AmendError(409, "already_verified");
      const [link] = await tx
        .select()
        .from(patientReportAmendmentsTable)
        .where(eq(patientReportAmendmentsTable.originalReportId, existing.id))
        .limit(1);
      if (link) throw new AmendError(409, "superseded_version_cannot_be_verified", { amendedReportId: link.amendedReportId });

      const [updatedRow] = await tx.update(patientReportsTable).set({
        verifiedBySignatureId: verifierSigId,
        verifiedByName: session.subjectName, // session identity, never client input
        verifiedAt: new Date(),
        verifierNotes,
        status: "verified",
      }).where(eq(patientReportsTable.id, existing.id)).returning();

      // Hash-chained success record, same chain protocol as D5/D7 finalize.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('care_erp_audit_chain'))`);
      const [prevAudit] = await tx
        .select({ chainHash: auditLogsTable.chainHash })
        .from(auditLogsTable)
        .orderBy(desc(auditLogsTable.id))
        .limit(1);
      const previousHash = prevAudit?.chainHash ?? "";
      const createdAt = new Date();
      const newValue = JSON.stringify({
        report_id: existing.id,
        document_id: doc.document_id,
        signed_content_sha256: doc.audit.signature.signed_content_sha256 ?? null,
        verified_by: session.subjectName,
        verified_by_id: session.subjectId,
        revision,
        root_report_id: version?.rootReportId ?? existing.id,
        latest_report_id: version?.latestReportId ?? existing.id,
        sequence_number: version?.sequenceNumber ?? 1,
      });
      const canonical = canonicalHashPayload({
        userId: session.subjectId,
        userName: session.subjectName,
        role: session.role,
        action: "verify",
        module: "radiology",
        entityType: "structured_report",
        entityId: doc.document_id,
        oldValue: null,
        newValue,
        reason: "structured_countersign",
        ipAddress: "",
        userAgent: "",
        createdAt: createdAt.toISOString(),
        previousHash,
      });
      await tx.insert(auditLogsTable).values({
        userId: session.subjectId,
        userName: session.subjectName,
        role: session.role,
        action: "verify",
        module: "radiology",
        entityType: "structured_report",
        entityId: doc.document_id,
        oldValue: null,
        newValue,
        ipAddress: "",
        userAgent: "",
        reason: "structured_countersign",
        previousHash,
        chainHash: computeChainHash(canonical),
        createdAt,
      });

      return updatedRow;
    });
    hookConsumeOnReportVerified({
      id: updated.id,
      testId: updated.testId,
      verifiedByName: session.subjectName,
    });
    return {
      status: 200,
      body: {
        ...updated,
        structuredVerify: {
          documentId: doc.document_id,
          revision,
          contentSha256Verified: true,
          verifiedBy: session.subjectName,
        },
      },
    };
  } catch (err) {
    if (err instanceof AmendError) {
      await auditLifecycleEvent("verify_rejected", actor, doc.document_id, { reportId: existing.id, revision, detail: err.detail }, err.code);
      return { status: err.httpStatus, body: { error: err.code, detail: err.detail } };
    }
    await auditLifecycleEvent("verify_rejected", actor, doc.document_id, { reportId: existing.id, revision }, "verify_transaction_failed");
    return { status: 500, body: { error: "verify_transaction_failed" } };
  }
}

// Masked recipient display — moved to lib/redeliveryRules (BEND-1) so the
// durable obligation store and this read path share ONE masking rule.

/** D9 Phase 4/6 — additive lifecycle metadata for the read API. Computed
 *  only (no durable notification store yet — explicitly deferred); read-only.
 *  `version` is the D8 resolution for the row actually being served. */
async function buildLifecycleMetadata(
  row: {
    id: number;
    type: string;
    status: string;
    structuredJson: unknown;
    verifiedAt: Date | null;
    verifiedByName: string | null;
    signedByName: string | null;
    createdAt: Date;
  },
  version: ResolvedReportVersion,
) {
  const doc = structuredSignedDocOf(row.structuredJson);
  const superseded = version.resolvedSuperseded;
  const deliverable = row.status === "verified" || row.status === "delivered";
  const isAmendment = version.sequenceNumber > 1;
  const pendingVerification = !!doc && !deliverable && !superseded;
  const state = superseded
    ? "superseded"
    : row.status === "delivered"
      ? "delivered"
      : row.status === "verified"
        ? "verified"
        : pendingVerification
          ? "pending_verification"
          : isAmendment
            ? "amendment_created"
            : row.status;

  // Phase 6 — prior recipients on OLDER versions of a verified latest
  // amendment. One IN query, only when it can matter; deduped by
  // channel+recipient; recipients masked. "Completed" is inferred from a
  // sent share row on THIS latest version (the only durable mechanism that
  // exists today); acknowledged/dismissed durable state is deferred.
  let priorDeliveries: Array<{ channel: string; recipient: string | null; reportId: number; at: string | null }> = [];
  let recipientNotificationPending = false;
  if (doc && isAmendment && deliverable && !superseded && version.totalVersions > 1) {
    const olderIds = (version.chain ?? [])
      .filter((c) => c.sequenceNumber < version.sequenceNumber)
      .map((c) => c.reportId);
    if (olderIds.length > 0) {
      const shareRows = await db
        .select()
        .from(reportSharesTable)
        .where(and(
          inArray(reportSharesTable.reportId, [...olderIds, row.id]),
          eq(reportSharesTable.status, "sent"),
        ));
      const seen = new Set<string>();
      let redelivered = false;
      for (const s of shareRows) {
        if (s.reportId === row.id) { redelivered = true; continue; }
        const key = `${s.channel}:${s.recipient ?? ""}`;
        if (seen.has(key)) continue;
        seen.add(key);
        priorDeliveries.push({
          channel: s.channel,
          recipient: maskRecipient(s.recipient),
          reportId: s.reportId,
          at: s.createdAt ? new Date(s.createdAt).toISOString() : null,
        });
      }
      recipientNotificationPending = priorDeliveries.length > 0 && !redelivered;
      if (recipientNotificationPending) {
        // Phase 7 — prompt creation is observable server-side. Log-only: the
        // read path stays write-free; durable prompt state is deferred.
        console.warn("[patient-reports] D9 re-delivery prompt:", JSON.stringify({
          reportId: row.id,
          rootReportId: version.rootReportId,
          revision: version.sequenceNumber,
          priorChannels: priorDeliveries.map((p) => p.channel),
        }));
      }
    }
  }

  return {
    state,
    structuredSigned: !!doc,
    amendmentPendingVerification: !!doc && isAmendment && pendingVerification,
    pendingVerification,
    deliverable,
    superseded,
    latestVersion: !superseded,
    verifiedAt: row.verifiedAt ? new Date(row.verifiedAt).toISOString() : null,
    verifiedBy: row.verifiedByName,
    recipientNotificationPending,
    priorDeliveries,
  };
}

/** Typed HTTP failure for the amend transaction — no partial amendments:
 *  any throw rolls the whole transaction back and maps to one clear error. */
class AmendError extends Error {
  constructor(public httpStatus: number, public code: string, public detail?: unknown) {
    super(code);
    this.name = "AmendError";
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Ticket D5 — structured signed finalize (flag-gated; legacy path is default)
// ────────────────────────────────────────────────────────────────────────────

/** Typed control-flow throw for "structured path cannot proceed safely" —
 *  rolls back the transaction; the caller falls back to the legacy finalize
 *  with the reason recorded. Never silently signs divergent content. */
class StructuredFinalSkip extends Error {
  constructor(public skipCode: string, public detail?: unknown) {
    super(skipCode);
    this.name = "StructuredFinalSkip";
  }
}

interface StructuredFinalizeArgs {
  reportNumber: string;
  studyId: number;
  patientId: number;
  testId: number;
  orderTestId: number | null;
  orderId: number | null;
  billId: number | null;
  title: string;
  parameters: string | null;
  clientImpressionText: string | null;
  templateId: number | null;
  isCritical: boolean;
  criticalNote: string | null;
  presetUsed: string | null;
}

type StructuredFinalizeOutcome =
  | {
      kind: "signed";
      row: typeof patientReportsTable.$inferSelect;
      /** The draft that was signed — the freeze-at-sign step below needs it
       *  (every picker reference of THIS draft becomes part of the artifact). */
      draftId: number;
      diagnostics: Record<string, unknown>;
    }
  | { kind: "skipped"; diagnostics: Record<string, unknown> };

/**
 * The D5 signed transaction (Phase 3). ONE db.transaction:
 *  re-read draft + finding instances → materialize (D3.5) → prepare the FINAL
 *  D1 document (D2 writer, finalize mode) + D4 render + legacy-equivalence
 *  check → insert the finalize audit row (chain protocol, reserved id) →
 *  authoritative D1 validation (real R14b lookup against that row) → insert
 *  patient_reports (D4 body + structured_json + versions + server authorship)
 *  → snapshot finding instances with report_id → stamp draft.final_report_id.
 * Any skip/failure throws → the WHOLE transaction rolls back (no partial
 * signed state, audit chain intact) → caller falls back to legacy finalize.
 */
async function structuredFinalizeTransaction(
  req: StaffAuthRequest,
  args: StructuredFinalizeArgs,
): Promise<StructuredFinalizeOutcome> {
  const session = req.staffSession!;
  const signedAtIso = new Date().toISOString();

  try {
    // The signed draft's id travels out of the transaction for the
    // freeze-at-sign step (the callback's scope does not).
    let signedDraftId = 0;
    const row = await db.transaction(async (tx) => {
      // 1) Re-read the authoritative draft for this study (latest wins).
      const [draft] = await tx
        .select()
        .from(radiologyReportDraftsTable)
        .where(eq(radiologyReportDraftsTable.studyId, args.studyId))
        .orderBy(desc(radiologyReportDraftsTable.updatedAt), desc(radiologyReportDraftsTable.id))
        .limit(1);
      if (!draft) throw new StructuredFinalSkip("no_draft_for_study");
      signedDraftId = draft.id;

      // 2) Re-read current finding instances (source of truth, A3.2).
      const instances = await tx
        .select()
        .from(reportFindingInstancesTable)
        .where(eq(reportFindingInstancesTable.draftId, draft.id))
        .orderBy(asc(reportFindingInstancesTable.id));

      // 3) Worklist row → study identifiers.
      let worklist: FinalWorklistRow | null = null;
      if (draft.worklistId != null) {
        const [w] = await tx
          .select()
          .from(radiologyWorklistTable)
          .where(eq(radiologyWorklistTable.id, draft.worklistId))
          .limit(1);
        worklist = (w as FinalWorklistRow | undefined) ?? null;
      }
      const claimId = draft.worklistId ?? args.studyId;
      if (claimId) {
        await claimWorklistForFinalize(tx, claimId);
      }

      // 4) Materialize truthful D1 findings via the catalog (D3.5). Without
      //    the catalog there is nothing to sign structurally — prepare will
      //    return render_empty and this transaction rolls back to legacy.
      //
      // The canal AP table rides in as a source field, not as a body splice: the D4
      // renderer puts it into the body (structuredReport/renderer.ts) from the pinned
      // document, so the stored signed body and every later re-render of this
      // document produce the same section. A route-level splice would have made
      // D6's stored-vs-rendered comparison report a clinical difference on every
      // spine report — and left the structured finalize printing nothing at all,
      // which is the gap this closes (audit 2026-10-17 §6.1).
      const canalApKeys = [worklist?.studyId ?? null, draft.worklistId ?? args.studyId ?? null];
      const source = {
        ...buildFinalD1Source(
          draft,
          worklist,
          instances.map((r) => ({ findingId: r.findingId, structuredJson: r.structuredJson, source: r.source })),
        ),
        canalApBlock: await buildSpinalCanalApTextBlock(
          canalApKeys,
          extractCareCanalApProvenance(draft.structuredJson),
        ),
      };
      let materialized: MaterializationOutput = { findings: [], measurements: [], recommendations: [], skipped: [] };
      let catalogPort = noFindingsCatalogPort;
      if (await isFeatureEnabledServer("ff_radiology_catalog")) {
        const catalogStore = new DrizzleCatalogStore();
        const resolver = new CatalogStoreFindingResolver(catalogStore, async (qfId) => {
          const [qf] = await tx
            .select({ label: radiologyQuickFindingsTable.label })
            .from(radiologyQuickFindingsTable)
            .where(eq(radiologyQuickFindingsTable.id, qfId))
            .limit(1);
          return qf?.label ? { label: qf.label } : null;
        });
        materialized = await materializeFindings(
          source.findingSelections.map((s) => ({ findingId: s.findingId, params: s.params as Record<string, unknown>, source: s.source })),
          resolver,
          { actor: source.createdBy ?? session.subjectName, createdAtIso: source.createdAtIso },
        );
        catalogPort = new DrizzleStructuredReportCatalogPort(catalogStore);
      }

      // 5) Reserve the audit-chain row id (sequences are non-transactional, so
      //    this cannot collide even across concurrent finalizes). The id is
      //    hashed INTO the signed document (audit_log_ref), which is why it
      //    must exist before the writer runs.
      const nextvalRes = await tx.execute(
        sql`SELECT nextval(pg_get_serial_sequence('audit_logs','id')) AS id`,
      );
      const nextvalRows = (Array.isArray(nextvalRes) ? nextvalRes : (nextvalRes as { rows?: unknown[] }).rows ?? []) as Array<{ id: unknown }>;
      const auditLogRef = Number(nextvalRows[0]?.id);
      if (!Number.isFinite(auditLogRef) || auditLogRef <= 0) {
        throw new StructuredFinalSkip("audit_id_reservation_failed");
      }

      // 6) PURE preparation: final D1 document (D2 writer, finalize mode) +
      //    D4 render + legacy-equivalence verdict. Validation here runs
      //    without the audit lookup (the row is not inserted yet) — the
      //    authoritative validation with the real lookup runs at step 9.
      const prepared = await prepareStructuredFinalReport({
        source,
        materialized,
        draftLegacy: {
          rawFindings: draft.rawFindings,
          impression: parseDraftImpression(draft.impression),
          recommendation: draft.recommendation,
          clientImpressionText: args.clientImpressionText,
        },
        sign: {
          signedBy: session.subjectName,
          signedRole: session.role,
          signedById: session.subjectId,
          signedAtIso,
          auditLogRef,
        },
        validationPorts: { catalogPort, amendsLookup: async () => null },
      });
      if (!prepared.ok) {
        throw new StructuredFinalSkip(`prepare_${prepared.stage}`, {
          skipReasons: prepared.skipReasons,
          validationErrors: prepared.validationErrors,
        });
      }

      // 7) Legacy-equivalence policy (Phase 4): only sign structured content
      //    that is clinically identical (after approved formatting
      //    normalizations) to the draft's own legacy fields. Anything else
      //    falls back to the legacy finalize with the mismatch recorded.
      if (prepared.equivalence.verdict !== "equivalent") {
        throw new StructuredFinalSkip("clinical_divergence", prepared.equivalence);
      }

      // 8) Insert the finalize audit row at the reserved id, following the
      //    exact audit-chain protocol (xact-scoped chain lock → read previous
      //    chainHash → canonical payload hash → insert). `id` is not part of
      //    the hashed payload, so the explicit id does not affect the chain.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('care_erp_audit_chain'))`);
      const [prevAudit] = await tx
        .select({ chainHash: auditLogsTable.chainHash })
        .from(auditLogsTable)
        .orderBy(desc(auditLogsTable.id))
        .limit(1);
      const previousHash = prevAudit?.chainHash ?? "";
      const auditCreatedAt = new Date();
      const forwarded = req.headers["x-forwarded-for"];
      const ipAddress = typeof forwarded === "string" ? forwarded.split(",")[0].trim() : (req.ip ?? req.socket?.remoteAddress ?? "");
      const userAgent = String(req.headers["user-agent"] ?? "");
      const auditNewValue = JSON.stringify({
        document_id: prepared.document.document_id,
        signed_content_sha256: prepared.document.audit.signature.signed_content_sha256,
        report_number: args.reportNumber,
        draft_id: draft.id,
      });
      const canonical = canonicalHashPayload({
        userId: session.subjectId,
        userName: session.subjectName,
        role: session.role,
        action: "finalize",
        module: "radiology",
        entityType: "structured_report",
        entityId: prepared.document.document_id,
        oldValue: null,
        newValue: auditNewValue,
        reason: null,
        ipAddress,
        userAgent,
        createdAt: auditCreatedAt.toISOString(),
        previousHash,
      });
      await tx.insert(auditLogsTable).values({
        id: auditLogRef,
        userId: session.subjectId,
        userName: session.subjectName,
        role: session.role,
        action: "finalize",
        module: "radiology",
        entityType: "structured_report",
        entityId: prepared.document.document_id,
        oldValue: null,
        newValue: auditNewValue,
        ipAddress,
        userAgent,
        reason: null,
        previousHash,
        chainHash: computeChainHash(canonical),
        createdAt: auditCreatedAt,
      });

      // 9) AUTHORITATIVE validation — finalize mode with the REAL R14b lookup
      //    against the row just inserted. Any blocking error rolls everything
      //    back (audit row included; chain lock is xact-scoped).
      const authoritative = await validateStructuredReport(prepared.document, {
        catalog: catalogPort,
        aiRules: new UnavailableAiRulesRegistryPort(),
        mode: "finalize",
        auditLogLookup: async (docId, hash) => {
          const [row] = await tx.select().from(auditLogsTable).where(eq(auditLogsTable.id, auditLogRef)).limit(1);
          return !!row && row.action === "finalize" && row.entityId === docId && (row.newValue ?? "").includes(hash);
        },
        amendsLookup: async () => null,
      });
      if (!authoritative.ok) {
        throw new StructuredFinalSkip("d1_validation_failed", { validationErrors: authoritative.errors });
      }

      // 10) Insert the signed patient_reports row. body = D4 render;
      //     authorship = server session identity (client createdBy ignored).
      const [reportRow] = await tx.insert(patientReportsTable).values({
        reportNumber: args.reportNumber,
        type: "radiology",
        patientId: args.patientId,
        testId: args.testId,
        orderTestId: args.orderTestId,
        orderId: args.orderId,
        billId: args.billId,
        studyId: args.studyId,
        title: args.title,
        body: prepared.renderedBody,
        parameters: args.parameters,
        impression: prepared.legacyShape.impression.join("\n") || null,
        templateId: args.templateId,
        createdBy: session.subjectName,
        signedByName: session.subjectName,
        signedAt: new Date(signedAtIso),
        isCritical: args.isCritical,
        criticalNote: args.criticalNote,
        stylePresetUsed: args.presetUsed,
        structuredJson: prepared.document,
        renderEngineVersion: STRUCTURED_RENDERER_VERSION,
        templateVersion: draft.templateId,
        catalogVersion: source.catalogSchemaVersion,
      }).returning();

      // 11) Snapshot the signed finding instances with report_id. Copies carry
      //     reportId and a NULL draftId so the A4 cache / A5 drift logic
      //     (which query by draftId) never see them as live draft rows.
      if (instances.length > 0) {
        await tx.insert(reportFindingInstancesTable).values(
          instances.map((r) => ({
            draftId: null,
            reportId: reportRow.id,
            findingId: r.findingId,
            anatomicZoneId: r.anatomicZoneId,
            structureId: r.structureId,
            category: r.category,
            modality: r.modality,
            structuredJson: r.structuredJson,
            catalogVersion: r.catalogVersion,
            source: r.source,
            confirmed: r.confirmed,
            confirmedBy: r.confirmedBy,
            confirmedAt: r.confirmedAt,
          })),
        );
      }

      // 12) Promote the draft (the column's documented purpose). Draft status
      //     is deliberately untouched — nothing sets it today (legacy
      //     contract), and the workspace manages its own finalized state.
      await tx
        .update(radiologyReportDraftsTable)
        .set({ finalReportId: reportRow.id })
        .where(eq(radiologyReportDraftsTable.id, draft.id));

      if (claimId) {
        await tx
          .update(radiologyWorklistTable)
          .set({ reportId: reportRow.id, updatedAt: new Date() })
          .where(eq(radiologyWorklistTable.id, claimId));
      }

      return reportRow;
    });

    return {
      kind: "signed",
      row,
      draftId: signedDraftId,
      diagnostics: {
        attempted: true,
        signed: true,
        documentId: (row.structuredJson as { document_id?: string } | null)?.document_id,
        renderEngineVersion: STRUCTURED_RENDERER_VERSION,
      },
    };
  } catch (err) {
    if (err instanceof StructuredFinalSkip) {
      req.log?.warn?.({ skip: err.skipCode, detail: err.detail }, "D5 structured finalize skipped — falling back to legacy");
      return {
        kind: "skipped",
        diagnostics: { attempted: true, signed: false, fallback: "legacy", reason: err.skipCode, detail: err.detail },
      };
    }
    throw err; // unexpected → caller decides (falls back to legacy, reason recorded)
  }
}


// ────────────────────────────────────────────────────────────────────────────
// Signatures CRUD
// ────────────────────────────────────────────────────────────────────────────
signaturesRouter.get("/", async (_req, res) => {
  const rows = await db.select().from(signaturesTable).orderBy(desc(signaturesTable.isActive), signaturesTable.name);
  res.json(rows);
});

// Strict allowlist: PNG/JPEG base64 data URLs only. Rejects SVG (script-bearing),
// non-base64 encodings, and anything that could break out of the <img src="…"> attribute.
const SIGNATURE_DATA_URL_RE = /^data:image\/(png|jpe?g);base64,[A-Za-z0-9+/=]+$/;

signaturesRouter.post("/", async (req, res) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const name = String(b.name ?? "").trim();
  const imageDataUrl = String(b.imageDataUrl ?? "").trim();
  if (!name || !imageDataUrl) {
    res.status(400).json({ error: "name and imageDataUrl are required" });
    return;
  }
  if (!SIGNATURE_DATA_URL_RE.test(imageDataUrl)) {
    res.status(400).json({ error: "imageDataUrl must be a base64 data URL of a PNG or JPEG (no SVG)" });
    return;
  }
  const [row] = await db.insert(signaturesTable).values({
    name,
    role: String(b.role ?? "Doctor").trim() || "Doctor",
    qualification: String(b.qualification ?? "").trim(),
    registrationNo: String(b.registrationNo ?? "").trim(),
    imageDataUrl,
    isActive: b.isActive === false ? false : true,
    // Recorded from the authenticated session, never from the body: a block that
    // cannot say who created it cannot later be restricted to them.
    userId: (req as StaffAuthRequest).staffSession?.subjectId ?? null,
  }).returning();
  res.status(201).json(row);
});

/**
 * Who owns a block, for the manager routes. A block that has an owner may only be
 * changed by that owner. Blocks with `userId = null` predate ownership, so they stay
 * editable exactly as before — refusing them would lock the clinic out of its own
 * signature manager on the day this ships, before anyone has had the chance to claim
 * a block.
 */
async function blockOwnership(id: number) {
  const [existing] = await db.select().from(signaturesTable).where(eq(signaturesTable.id, id));
  return existing ? { found: true as const, userId: existing.userId, name: existing.name } : { found: false as const };
}

function refuseBlockEdit(res: { status: (n: number) => { json: (b: unknown) => void } }, owner: { userId: number | null; name: string }) {
  res.status(403).json({
    error: "signature_not_yours",
    message: `"${owner.name}" belongs to another staff account. Only its owner can change or retire it.`,
  });
}

signaturesRouter.patch("/:id", async (req, res) => {
  const id = Number(req.params.id);
  const b = (req.body ?? {}) as Record<string, unknown>;
  const owner = await blockOwnership(id);
  if (!owner.found) {
    res.status(404).json({ error: "Signature not found" });
    return;
  }
  const sessionUserId = (req as StaffAuthRequest).staffSession?.subjectId;
  if (owner.userId != null && owner.userId !== sessionUserId) {
    refuseBlockEdit(res, owner);
    return;
  }
  const updates: Record<string, unknown> = {};
  if (typeof b.name === "string") updates.name = b.name.trim();
  if (typeof b.role === "string") updates.role = b.role.trim();
  if (typeof b.qualification === "string") updates.qualification = b.qualification.trim();
  if (typeof b.registrationNo === "string") updates.registrationNo = b.registrationNo.trim();
  if (typeof b.imageDataUrl === "string" && b.imageDataUrl) {
    if (!SIGNATURE_DATA_URL_RE.test(b.imageDataUrl)) {
      res.status(400).json({ error: "imageDataUrl must be a base64 data URL of a PNG or JPEG (no SVG)" });
      return;
    }
    updates.imageDataUrl = b.imageDataUrl;
  }
  if (typeof b.isActive === "boolean") updates.isActive = b.isActive;
  if (Object.keys(updates).length === 0) {
    res.status(400).json({ error: "No fields to update" });
    return;
  }
  const [row] = await db.update(signaturesTable).set(updates).where(eq(signaturesTable.id, id)).returning();
  if (!row) {
    res.status(404).json({ error: "Signature not found" });
    return;
  }
  res.json(row);
});

signaturesRouter.delete("/:id", async (req, res) => {
  const id = Number(req.params.id);
  const owner = await blockOwnership(id);
  if (!owner.found) {
    res.status(404).json({ error: "Signature not found" });
    return;
  }
  if (owner.userId != null && owner.userId !== (req as StaffAuthRequest).staffSession?.subjectId) {
    refuseBlockEdit(res, owner);
    return;
  }
  // Soft-delete (deactivate) so existing reports retain their signature reference.
  const [row] = await db.update(signaturesTable).set({ isActive: false }).where(eq(signaturesTable.id, id)).returning();
  if (!row) {
    res.status(404).json({ error: "Signature not found" });
    return;
  }
  res.json({ ok: true });
});

// ────────────────────────────────────────────────────────────────────────────
// Reports — list + filter
// ────────────────────────────────────────────────────────────────────────────
patientReportsRouter.get("/", async (req, res) => {
  const { status, type, critical, patientId, search } = req.query as Record<string, string | undefined>;
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
  const offset = Math.max(Number(req.query.offset) || 0, 0);

  const conds = [] as ReturnType<typeof eq>[];
  if (status) conds.push(eq(patientReportsTable.status, status));
  if (type) conds.push(eq(patientReportsTable.type, type));
  if (critical === "true") conds.push(eq(patientReportsTable.isCritical, true));
  if (patientId) conds.push(eq(patientReportsTable.patientId, Number(patientId)));
  if (search && search.trim()) {
    const like = `%${search.trim()}%`;
    conds.push(or(
      ilike(patientReportsTable.reportNumber, like),
      ilike(patientReportsTable.title, like),
      ilike(patientsTable.firstName, like),
      ilike(patientsTable.lastName, like),
      ilike(patientsTable.patientId, like),
    )!);
  }

  let q = db
    .select({
      r: patientReportsTable,
      patientFirstName: patientsTable.firstName,
      patientLastName: patientsTable.lastName,
      patientCode: patientsTable.patientId,
      patientPhone: patientsTable.phone,
      patientEmail: patientsTable.email,
      testName: testsTable.name,
      testCode: testsTable.code,
    })
    .from(patientReportsTable)
    .leftJoin(patientsTable, eq(patientReportsTable.patientId, patientsTable.id))
    .leftJoin(testsTable, eq(patientReportsTable.testId, testsTable.id))
    .$dynamic();
  if (conds.length > 0) q = q.where(and(...conds));

  let countQ = db
    .select({ n: sql<number>`COUNT(*)::int` })
    .from(patientReportsTable)
    .leftJoin(patientsTable, eq(patientReportsTable.patientId, patientsTable.id))
    .leftJoin(testsTable, eq(patientReportsTable.testId, testsTable.id))
    .$dynamic();
  if (conds.length > 0) countQ = countQ.where(and(...conds));

  const [rows, [{ n: total } = { n: 0 }]] = await Promise.all([
    q.orderBy(desc(patientReportsTable.createdAt)).limit(limit).offset(offset),
    countQ,
  ]);

  const items = rows.map((row) => ({
    ...row.r,
    patientName: [row.patientFirstName, row.patientLastName].filter(Boolean).join(" "),
    patientCode: row.patientCode,
    patientPhone: row.patientPhone,
    patientEmail: row.patientEmail,
    testName: row.testName,
    testCode: row.testCode,
  }));

  // Backward-compatible: also return raw array shape via header negotiation off.
  // Frontend handles both shapes (Array.isArray check), but new shape carries pagination metadata.
  res.json({ items, total, limit, offset });
});

patientReportsRouter.get("/stats", async (_req, res) => {
  const [{ totalReports = 0, criticalUnack = 0, pendingVerification = 0, drafts = 0, deliveredToday = 0 }] = await db.execute<{
    totalReports: number; criticalUnack: number; pendingVerification: number; drafts: number; deliveredToday: number;
  }>(sql`
    SELECT
      (SELECT COUNT(*)::int FROM patient_reports) AS "totalReports",
      (SELECT COUNT(*)::int FROM patient_reports WHERE is_critical = true AND critical_acknowledged_at IS NULL) AS "criticalUnack",
      (SELECT COUNT(*)::int FROM patient_reports WHERE status = 'pending_verification') AS "pendingVerification",
      (SELECT COUNT(*)::int FROM patient_reports WHERE status = 'draft') AS "drafts",
      (SELECT COUNT(*)::int FROM patient_reports WHERE delivered_at >= NOW() - INTERVAL '24 hours') AS "deliveredToday"
  `).then((r) => (Array.isArray(r) ? r : (r as { rows: unknown[] }).rows ?? [])) as unknown as [{
    totalReports: number; criticalUnack: number; pendingVerification: number; drafts: number; deliveredToday: number;
  }];
  res.json({ totalReports, criticalUnack, pendingVerification, drafts, deliveredToday });
});

patientReportsRouter.get("/:id", async (req, res) => {
  const requestedId = Number(req.params.id);
  // Ticket D8 — canonical version resolution. Explicit ?version=latest|
  // specific|root wins (D7's ?resolve=latest is kept as an alias for
  // "latest"); otherwise clinical display defaults to the LATEST signed
  // version when ff_radiology_structured_final is on, and to the exact
  // requested row (pre-D8 behavior) when it is off. Read-only — this route
  // performs no writes regardless of resolution outcome.
  const explicitMode = typeof req.query.version === "string"
    ? req.query.version.toLowerCase()
    : req.query.resolve === "latest" ? "latest" : undefined;
  const mode = await effectiveResolveMode(explicitMode);
  const version = await resolveReportVersion(requestedId, { mode, includeChain: true });
  if (!version) {
    res.status(404).json({ error: "Report not found" });
    return;
  }
  const id = version.resolvedReportId;
  logVersionResolution("viewer_get", version);
  const [row] = await db
    .select({
      r: patientReportsTable,
      patientFirstName: patientsTable.firstName,
      patientLastName: patientsTable.lastName,
      patientCode: patientsTable.patientId,
      patientPhone: patientsTable.phone,
      patientEmail: patientsTable.email,
      patientGender: patientsTable.gender,
      patientDob: patientsTable.dateOfBirth,
      testName: testsTable.name,
      testCode: testsTable.code,
    })
    .from(patientReportsTable)
    .leftJoin(patientsTable, eq(patientReportsTable.patientId, patientsTable.id))
    .leftJoin(testsTable, eq(patientReportsTable.testId, testsTable.id))
    .where(eq(patientReportsTable.id, id));
  if (!row) {
    res.status(404).json({ error: "Report not found" });
    return;
  }
  const shares = await db.select().from(reportSharesTable).where(eq(reportSharesTable.reportId, id)).orderBy(desc(reportSharesTable.createdAt));
  // Ticket D6 — flag-gated display cutover for the viewer. Response-level
  // only (nothing is written): body is served from the validated D4 render
  // when it is IDENTICAL / APPROVED_FORMATTING_ONLY vs the stored signed
  // body; otherwise (and with the flag off) the stored body passes through
  // unchanged. Diagnostics ride along additively for audit.
  //
  // The `body` key is substituted ONLY on rows the PATCH route refuses to
  // edit (verified/delivered): editors round-trip GET /:id's `body` straight
  // back through PATCH on save, so substituting it on an editable row would
  // let a zero-edit save silently overwrite the stored signed bytes with the
  // render (adversarial-review finding, D6). On editable rows the render is
  // still available additively as `displayBody`.
  const structuredRead = await applyStructuredRead(row.r);
  const bodyImmutable = row.r.status === "verified" || row.r.status === "delivered";
  // D7 back-compat `amendment` key + D8 additive `version` metadata, both
  // describing the row actually being SERVED — derived from one resolution.
  const amendment = amendmentKeyFromVersion(version);
  // D9 — additive lifecycle metadata (pending verification, deliverability,
  // recipient re-delivery prompt). Computed only; GET stays write-free.
  const lifecycle = await buildLifecycleMetadata(row.r, version);
  res.json({
    ...row.r,
    ...(structuredRead
      ? {
          ...(bodyImmutable ? { body: structuredRead.body } : { displayBody: structuredRead.body }),
          structuredRead: structuredRead.diagnostics,
        }
      : {}),
    ...(amendment ? { amendment } : {}),
    version: versionMetadata(version),
    lifecycle,
    patientName: [row.patientFirstName, row.patientLastName].filter(Boolean).join(" "),
    patientCode: row.patientCode,
    patientPhone: row.patientPhone,
    patientEmail: row.patientEmail,
    patientGender: row.patientGender,
    patientDob: row.patientDob,
    testName: row.testName,
    testCode: row.testCode,
    shares,
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Previous reports for a patient (radiology)
// ────────────────────────────────────────────────────────────────────────────

patientReportsRouter.get("/patient/:patientId", async (req, res) => {
  const patientId = Number(req.params.patientId);
  if (!patientId) {
    res.status(400).json({ error: "patientId is required" });
    return;
  }
  const { type } = req.query as Record<string, string | undefined>;
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const offset = Math.max(Number(req.query.offset) || 0, 0);

  const conds = [eq(patientReportsTable.patientId, patientId)];
  conds.push(eq(patientReportsTable.type, type || "radiology"));

  const rows = await db
    .select({
      r: patientReportsTable,
      patientFirstName: patientsTable.firstName,
      patientLastName: patientsTable.lastName,
      testName: testsTable.name,
      testCode: testsTable.code,
    })
    .from(patientReportsTable)
    .leftJoin(patientsTable, eq(patientReportsTable.patientId, patientsTable.id))
    .leftJoin(testsTable, eq(patientReportsTable.testId, testsTable.id))
    .where(and(...conds))
    .orderBy(desc(patientReportsTable.createdAt))
    .limit(limit)
    .offset(offset);

  const [{ total = 0 }] = await db
    .select({ total: sql<number>`COUNT(*)::int` })
    .from(patientReportsTable)
    .where(and(...conds));

  res.json({
    items: rows.map((row) => ({
      ...row.r,
      patientName: [row.patientFirstName, row.patientLastName].filter(Boolean).join(" "),
      testName: row.testName,
      testCode: row.testCode,
    })),
    total,
    limit,
    offset,
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Report-number generator (RPT-YYYYMMDD-NNN)
// ────────────────────────────────────────────────────────────────────────────
function todayStamp(): string {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
}
async function nextReportNumber(): Promise<string> {
  const stamp = todayStamp();
  // Allocated, not counted. COUNT(*) of today's rows reissued a deleted report's
  // number, and when the hole sat below the highest row the recomputed count was
  // a number still in use: the UNIQUE index rejected the insert, the three
  // attempts computed the same count each time, and every later finalize that day
  // answered 500. A nextval cannot repeat, and cannot land under a stored suffix,
  // because `next_report_number_seq` seeds the day's sequence from its highest.
  // Gaps on a rolled-back finalize are the expected trade — the same one the
  // clinic's bill and order numbers already make.
  const n = await nextDocumentCounter(db, "report", stamp);
  return `RPT-${stamp}-${String(n).padStart(3, "0")}`;
}

// ────────────────────────────────────────────────────────────────────────────
// Ticket D7 — Amend: a signed structured report is superseded by a NEW signed
// row; the original row/document is never modified. One transaction, no
// partial amendments; failures return a typed error (there is no legacy
// fallback — amending is an explicit structured-path action).
// ────────────────────────────────────────────────────────────────────────────
patientReportsRouter.post("/:id/amend", async (req, res) => {
  const parentReportId = Number(req.params.id);
  const b = (req.body ?? {}) as Record<string, unknown>;
  const reason = typeof b.reason === "string" ? b.reason.trim() : "";
  const session = (req as StaffAuthRequest).staffSession;

  try {
    if (!parentReportId) throw new AmendError(400, "invalid_report_id");
    if (!reason) throw new AmendError(400, "amendment_reason_required");
    if (!(await isFeatureEnabledServer("ff_radiology_structured_final"))) {
      throw new AmendError(409, "structured_final_flag_disabled");
    }
    const authority = canStructuredSign(session ?? null);
    if (!authority.allowed) throw new AmendError(403, "sign_authority_required", authority.reason);

    const signedAtIso = new Date().toISOString();

    // PR-1 (F1) requirement 4 — an amendment IS a signature: it stamps signedAt,
    // a signer and a status on a new row that supersedes the signed parent. So the
    // presentation certificate runs first, before anything is written, and it asks
    // ONLY the presentation question: the parent's own document rules below keep
    // answering 404 / not_a_signed_structured_report / already_amended exactly as
    // clients and the audit register expect. Certifying here rather than inside the
    // transaction also keeps a refusal from becoming a rolled-back amendment plus a
    // 500; the amendment simply never starts.
    await assertPresentationReproducible();

    const outcome = await db.transaction(async (tx) => {
      // 1) Reload the signed parent row.
      const [parent] = await tx
        .select()
        .from(patientReportsTable)
        .where(eq(patientReportsTable.id, parentReportId))
        .limit(1);
      if (!parent) throw new AmendError(404, "report_not_found");
      if (parent.type !== "radiology" || parent.structuredJson == null) {
        throw new AmendError(409, "not_a_signed_structured_report");
      }
      const parentDoc = parent.structuredJson as { document_id?: string; audit?: { signature?: { state?: string } } };
      if (parentDoc?.audit?.signature?.state !== "final" || !parentDoc.document_id) {
        throw new AmendError(409, "not_a_signed_structured_report");
      }

      // Linear chain: the parent must not already be amended (authoritative
      // re-check inside the tx; the UNIQUE(original_report_id) constraint is
      // the race-proof backstop at insert time).
      const [existingLink] = await tx
        .select()
        .from(patientReportAmendmentsTable)
        .where(eq(patientReportAmendmentsTable.originalReportId, parent.id))
        .limit(1);
      if (existingLink) throw new AmendError(409, "already_amended", { amendedReportId: existingLink.amendedReportId });

      // Chain root/sequence: if the parent is itself an amendment, carry root.
      const [parentAsAmendment] = await tx
        .select()
        .from(patientReportAmendmentsTable)
        .where(eq(patientReportAmendmentsTable.amendedReportId, parent.id))
        .limit(1);
      const rootReportId = parentAsAmendment?.rootReportId ?? parent.id;
      const priorAmendmentCount = parentAsAmendment?.sequenceNumber ?? 0;
      const rootDocumentId = parentAsAmendment
        ? (await tx
            .select({ originalDocumentId: patientReportAmendmentsTable.originalDocumentId })
            .from(patientReportAmendmentsTable)
            .where(eq(patientReportAmendmentsTable.rootReportId, rootReportId))
            .orderBy(asc(patientReportAmendmentsTable.sequenceNumber))
            .limit(1)).at(0)?.originalDocumentId ?? null
        : null;

      // 2) Reload the amendment draft (the study's authoritative draft) + 3) findings.
      if (parent.studyId == null) throw new AmendError(409, "no_study_for_report");
      const [draft] = await tx
        .select()
        .from(radiologyReportDraftsTable)
        .where(eq(radiologyReportDraftsTable.studyId, parent.studyId))
        .orderBy(desc(radiologyReportDraftsTable.updatedAt), desc(radiologyReportDraftsTable.id))
        .limit(1);
      if (!draft) throw new AmendError(409, "no_amendment_draft_for_study");
      const instances = await tx
        .select()
        .from(reportFindingInstancesTable)
        .where(eq(reportFindingInstancesTable.draftId, draft.id))
        .orderBy(asc(reportFindingInstancesTable.id));

      let worklist: FinalWorklistRow | null = null;
      if (draft.worklistId != null) {
        const [w] = await tx.select().from(radiologyWorklistTable).where(eq(radiologyWorklistTable.id, draft.worklistId)).limit(1);
        worklist = (w as FinalWorklistRow | undefined) ?? null;
      }

      const canalApKeys = [worklist?.studyId ?? null, draft.worklistId ?? parent.studyId ?? null];
      const canalApFromDraft = await buildSpinalCanalApTextBlock(
        canalApKeys,
        extractCareCanalApProvenance(draft.structuredJson),
      );
      // An amendment is a NEW signed document; the parent row is left byte-untouched.
      // If the amended draft carries no canal record of its own, the table the report
      // was signed with is carried forward rather than silently dropped — a correction
      // to the impression must not be a way to lose a measured disc level.
      const source = {
        ...buildFinalD1Source(
          draft,
          worklist,
          instances.map((r) => ({ findingId: r.findingId, structuredJson: r.structuredJson, source: r.source })),
        ),
        canalApBlock: canalApFromDraft || pinnedCanalApBlock(parent.structuredJson),
      };
      let materialized: MaterializationOutput = { findings: [], measurements: [], recommendations: [], skipped: [] };
      let catalogPort = noFindingsCatalogPort;
      if (await isFeatureEnabledServer("ff_radiology_catalog")) {
        const catalogStore = new DrizzleCatalogStore();
        const resolver = new CatalogStoreFindingResolver(catalogStore, async (qfId) => {
          const [qf] = await tx
            .select({ label: radiologyQuickFindingsTable.label })
            .from(radiologyQuickFindingsTable)
            .where(eq(radiologyQuickFindingsTable.id, qfId))
            .limit(1);
          return qf?.label ? { label: qf.label } : null;
        });
        materialized = await materializeFindings(
          source.findingSelections.map((s) => ({ findingId: s.findingId, params: s.params as Record<string, unknown>, source: s.source })),
          resolver,
          { actor: source.createdBy ?? session!.subjectName, createdAtIso: source.createdAtIso },
        );
        catalogPort = new DrizzleStructuredReportCatalogPort(catalogStore);
      }

      // Reserve the NEW patient_reports id (the amendment document_id derives
      // from it — a disjoint id space from draft-derived ids) + the audit id.
      const ridRes = await tx.execute(sql`SELECT nextval(pg_get_serial_sequence('patient_reports','id')) AS id`);
      const ridRows = (Array.isArray(ridRes) ? ridRes : (ridRes as { rows?: unknown[] }).rows ?? []) as Array<{ id: unknown }>;
      const newReportId = Number(ridRows[0]?.id);
      const aidRes = await tx.execute(sql`SELECT nextval(pg_get_serial_sequence('audit_logs','id')) AS id`);
      const aidRows = (Array.isArray(aidRes) ? aidRes : (aidRes as { rows?: unknown[] }).rows ?? []) as Array<{ id: unknown }>;
      const auditLogRef = Number(aidRows[0]?.id);
      if (!Number.isFinite(newReportId) || newReportId <= 0 || !Number.isFinite(auditLogRef) || auditLogRef <= 0) {
        throw new AmendError(500, "id_reservation_failed");
      }

      // 4) Build the amendment document (pure), 5) validated below.
      const parentInput: AmendmentParent = {
        reportId: parent.id,
        patientId: parent.patientId,
        document: parent.structuredJson,
        rootDocumentId,
        rootReportId,
        priorAmendmentCount,
      };
      const prepared = await prepareStructuredAmendment({
        parent: parentInput,
        source,
        materialized,
        draftLegacy: {
          rawFindings: draft.rawFindings,
          impression: parseDraftImpression(draft.impression),
          recommendation: draft.recommendation,
          clientImpressionText: typeof b.impression === "string" ? b.impression : null,
        },
        sign: {
          signedBy: session!.subjectName,
          signedRole: session!.role,
          signedById: session!.subjectId,
          signedAtIso,
          auditLogRef,
        },
        reason,
        newReportId,
        draftPatientId: draft.patientId,
        // R14c at prepare time: the amendment doc names the parent as its
        // prior, and this tx has already verified the parent is signed-final
        // and not yet amended (pre-check above). The authoritative re-check
        // with the live linkage query runs again below, before the insert.
        validationPorts: {
          catalogPort,
          amendsLookup: async (docId) =>
            docId === parentDoc.document_id
              ? { state: parentDoc.audit!.signature!.state as string, alreadyAmendedBy: null }
              : null,
        },
      });
      if (!prepared.ok) throw new AmendError(409, `amendment_${prepared.stage}`, {
        detail: prepared.detail, skipReasons: prepared.skipReasons, validationErrors: prepared.validationErrors,
      });
      if (prepared.equivalence.verdict !== "equivalent") {
        throw new AmendError(409, "amendment_clinical_divergence", prepared.equivalence);
      }

      // Finalize audit row (chain protocol, reserved id) — R14b for the NEW doc.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('care_erp_audit_chain'))`);
      const [prevAudit] = await tx
        .select({ chainHash: auditLogsTable.chainHash })
        .from(auditLogsTable)
        .orderBy(desc(auditLogsTable.id))
        .limit(1);
      const previousHash = prevAudit?.chainHash ?? "";
      const auditCreatedAt = new Date();
      const forwarded = req.headers["x-forwarded-for"];
      const ipAddress = typeof forwarded === "string" ? forwarded.split(",")[0].trim() : (req.ip ?? req.socket?.remoteAddress ?? "");
      const userAgent = String(req.headers["user-agent"] ?? "");
      const auditNewValue = JSON.stringify({
        document_id: prepared.document.document_id,
        signed_content_sha256: prepared.document.audit.signature.signed_content_sha256,
        amends_document_id: prepared.amendment.amendsDocumentId,
        amends_report_id: parent.id,
        sequence_number: prepared.amendment.sequenceNumber,
      });
      const canonical = canonicalHashPayload({
        userId: session!.subjectId,
        userName: session!.subjectName,
        role: session!.role,
        action: "finalize",
        module: "radiology",
        entityType: "structured_report",
        entityId: prepared.document.document_id,
        oldValue: null,
        newValue: auditNewValue,
        reason,
        ipAddress,
        userAgent,
        createdAt: auditCreatedAt.toISOString(),
        previousHash,
      });
      await tx.insert(auditLogsTable).values({
        id: auditLogRef,
        userId: session!.subjectId,
        userName: session!.subjectName,
        role: session!.role,
        action: "finalize",
        module: "radiology",
        entityType: "structured_report",
        entityId: prepared.document.document_id,
        oldValue: null,
        newValue: auditNewValue,
        ipAddress,
        userAgent,
        reason,
        previousHash,
        chainHash: computeChainHash(canonical),
        createdAt: auditCreatedAt,
      });

      // 5) AUTHORITATIVE validation with the REAL lookups (R14b + R14c).
      const authoritative = await validateStructuredReport(prepared.document, {
        catalog: catalogPort,
        aiRules: new UnavailableAiRulesRegistryPort(),
        mode: "finalize",
        auditLogLookup: async (docId, hash) => {
          const [row] = await tx.select().from(auditLogsTable).where(eq(auditLogsTable.id, auditLogRef)).limit(1);
          return !!row && row.action === "finalize" && row.entityId === docId && (row.newValue ?? "").includes(hash);
        },
        amendsLookup: async (docId) => {
          if (docId !== parentDoc.document_id) return null;
          const [link] = await tx
            .select()
            .from(patientReportAmendmentsTable)
            .where(eq(patientReportAmendmentsTable.originalReportId, parent.id))
            .limit(1);
          return {
            state: parentDoc.audit!.signature!.state as string,
            alreadyAmendedBy: link ? link.amendedDocumentId : null,
          };
        },
      });
      if (!authoritative.ok) {
        throw new AmendError(409, "amendment_d1_validation_failed", { validationErrors: authoritative.errors });
      }

      // 7) Insert the NEW signed row at the reserved id.
      const reportNumber = await nextReportNumber();
      const [newRow] = await tx.insert(patientReportsTable).values({
        id: newReportId,
        reportNumber,
        type: "radiology",
        patientId: parent.patientId,
        testId: parent.testId,
        orderTestId: parent.orderTestId,
        orderId: parent.orderId,
        billId: parent.billId,
        studyId: parent.studyId,
        title: parent.title,
        body: prepared.renderedBody,
        parameters: parent.parameters,
        impression: prepared.legacyShape.impression.join("\n") || null,
        templateId: parent.templateId,
        createdBy: session!.subjectName,
        signedByName: session!.subjectName,
        signedAt: new Date(signedAtIso),
        isCritical: parent.isCritical,
        criticalNote: parent.criticalNote,
        stylePresetUsed: parent.stylePresetUsed,
        structuredJson: prepared.document,
        renderEngineVersion: STRUCTURED_RENDERER_VERSION,
        templateVersion: draft.templateId,
        catalogVersion: source.catalogSchemaVersion,
      }).returning();

      // 8) Snapshot the amendment's finding instances.
      if (instances.length > 0) {
        await tx.insert(reportFindingInstancesTable).values(
          instances.map((r) => ({
            draftId: null,
            reportId: newRow.id,
            findingId: r.findingId,
            anatomicZoneId: r.anatomicZoneId,
            structureId: r.structureId,
            category: r.category,
            modality: r.modality,
            structuredJson: r.structuredJson,
            catalogVersion: r.catalogVersion,
            source: r.source,
            confirmed: r.confirmed,
            confirmedBy: r.confirmedBy,
            confirmedAt: r.confirmedAt,
          })),
        );
      }

      // 9) Amendment linkage — UNIQUE(original_report_id) makes a concurrent
      // double-amend fail THIS insert, rolling the whole amendment back.
      await tx.insert(patientReportAmendmentsTable).values({
        originalReportId: parent.id,
        amendedReportId: newRow.id,
        rootReportId,
        originalDocumentId: parentDoc.document_id,
        amendedDocumentId: prepared.document.document_id,
        sequenceNumber: prepared.amendment.sequenceNumber,
        reason,
        amendedById: session!.subjectId,
        amendedByName: session!.subjectName,
      });

      // Draft points at the newest signed version (D5 semantics carried forward).
      await tx
        .update(radiologyReportDraftsTable)
        .set({ finalReportId: newRow.id })
        .where(eq(radiologyReportDraftsTable.id, draft.id));

      // 10) The parent row is deliberately never written. 11) Commit.
      // The freeze context rides out of the tx for the same reason the
      // structured finalize hoists draftId (#1158): the draft this amendment
      // just promoted is the one whose uncovered picker refs must be frozen
      // NOW, and variables that died with the transaction cannot be it.
      return {
        newRow,
        amendment: prepared.amendment,
        freezeCtx: {
          draftId: draft.id,
          studyId: parent.studyId,
          patientId: parent.patientId,
          accessionNumber: worklist?.accessionNumber ?? null,
        },
      };
    });

    // #815's complement for the amendment path — the same freeze-at-sign both
    // finalize paths perform. The amendment's pre-sign preview carries frozen
    // rows + live picker refs (case B); the signed amendment prints frozen-only
    // (case C), so without this call every picker image silently vanished from
    // the delivered amendment at the moment it was signed: the radiologist
    // approved a correction with pictures, and the amendment shipped without
    // them. Runs BEFORE the redelivery obligations below so an auto-send job
    // can never race the freeze and deliver the imageless artifact. A failure
    // degrades to the old behavior, is logged, and rides the response
    // additively — never thrown over a signed amendment.
    const frozenImageRefs = await freezeForSignSafely(
      () =>
        freezeUncoveredImageRefsForSign(outcome.freezeCtx.draftId, {
          studyId: outcome.freezeCtx.studyId,
          patientId: outcome.freezeCtx.patientId,
          accessionNumber: outcome.freezeCtx.accessionNumber,
          createdBy: session!.subjectName,
        }),
      (err) =>
        req.log?.error?.({ err, draftId: outcome.freezeCtx.draftId }, "freeze-at-amend failed (signed amendment unaffected)"),
    );

    // 12) Downstream state after commit — BEND-1 (D10 closure): persist the
    // re-delivery obligations this amendment creates (recipients of older
    // revisions are owed the new one) and the per-revision PACS re-archive
    // duty. Creation only — NOTHING is sent unless the default-OFF auto-send
    // policy was explicitly enabled, in which case durable jobs are queued.
    let redeliverySummary: { created: number; skipped: number; pacsPending: boolean } | null = null;
    try {
      redeliverySummary = await createObligationsForAmendment(outcome.newRow.id, {
        userId: session!.subjectId,
        userName: session!.subjectName,
        role: session!.role,
      });
      if (redeliverySummary.created > 0 && await isRedeliveryAutoSendEnabled()) {
        const open = await db
          .select({ id: radiologyRedeliveryObligationsTable.id, status: radiologyRedeliveryObligationsTable.status })
          .from(radiologyRedeliveryObligationsTable)
          .where(eq(radiologyRedeliveryObligationsTable.reportId, outcome.newRow.id));
        for (const o of open) {
          if (o.status !== "pending") continue;
          await db.update(radiologyRedeliveryObligationsTable)
            .set({ status: "queued", actedBy: "auto-send-policy", actedAt: new Date(), updatedAt: new Date() })
            .where(eq(radiologyRedeliveryObligationsTable.id, o.id));
          await enqueueRadiologyJob({
            operationType: REDELIVERY_SEND_JOB,
            entityType: "report",
            entityId: outcome.newRow.id,
            payload: { obligationId: o.id },
            idempotencyKey: `${REDELIVERY_SEND_JOB}:${o.id}`,
          });
        }
      }
    } catch (err) {
      // Obligation creation must never fail the committed amendment; the
      // reconcile repair action recovers any missed creation from the
      // immutable amendment + share history.
      req.log?.error({ err }, "BEND-1 obligation creation after amendment failed");
    }

    // The amendment is committed and is clinically real at this point. A freeze
    // that fails now cannot un-amend it, and answering 500 after the row exists
    // would be worse than answering 201 — the radiologist would retry and create a
    // second amendment. Loud, because the signed amendment then re-renders from
    // live configuration, which is the documented pre-PR-1 behaviour for this one
    // row and nothing else.
    try {
      await freezeSignedReportPresentation(outcome.newRow.id);
    } catch (err) {
      req.log?.error({ err, reportId: outcome.newRow.id },
        "presentation freeze failed after an amendment — the signed amendment re-renders from live configuration");
    }
    res.status(201).json({
      report: outcome.newRow,
      amendment: {
        ...outcome.amendment,
        amendedReportId: outcome.newRow.id,
      },
      redelivery: redeliverySummary,
      ...(frozenImageRefs ? { frozenImageRefs } : {}),
    });
  } catch (err) {
    if (err instanceof AmendError) {
      res.status(err.httpStatus).json({ error: err.code, detail: err.detail ?? null });
      return;
    }
    if (err instanceof SignedPresentationCertificateError) {
      // Same sentence the Sign door and the readiness probe give, so an
      // amendment refused for a presentation reason reads exactly like a
      // signature refused for it.
      res.status(409).json(signedPresentationRefusalBody(err.fault, err.templateKey));
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    // The UNIQUE(original_report_id) constraint firing = concurrent double-amend.
    if (/duplicate key|unique/i.test(msg)) {
      res.status(409).json({ error: "already_amended", detail: "concurrent amendment detected" });
      return;
    }
    req.log?.error({ err }, "D7 amendment transaction failed");
    res.status(500).json({ error: "amendment_failed" });
  }
});

// PCPNDT server-side finalize guard — resolves the DB-authoritative
// modality/studyDescription for a POST /api/patient-reports `studyId`,
// never trusting client-supplied values (e.g. the `parameters` blob, which
// is opaque, unvalidated JSON stored verbatim). The frontend sends
// `worklistId ?? studyId` as this field (see radiologyReportLifecycle.ts),
// so it may be either a radiology_worklist.id or a radiology_studies.id —
// try both, matching how POST /api/internal/radiology/report-status already
// resolves the same ambiguity for its own PCPNDT guard.
async function resolveWorklistRowForPcpndtGuard(
  studyIdNum: number,
): Promise<{ modality: string; studyDescription: string | null } | null> {
  const [byWorklistId] = await db
    .select({ modality: radiologyWorklistTable.modality, studyDescription: radiologyWorklistTable.studyDescription })
    .from(radiologyWorklistTable)
    .where(eq(radiologyWorklistTable.id, studyIdNum))
    .limit(1);
  if (byWorklistId) return byWorklistId;
  const [byStudyId] = await db
    .select({ modality: radiologyWorklistTable.modality, studyDescription: radiologyWorklistTable.studyDescription })
    .from(radiologyWorklistTable)
    .where(eq(radiologyWorklistTable.studyId, studyIdNum))
    .limit(1);
  return byStudyId ?? null;
}

// ────────────────────────────────────────────────────────────────────────────
// Create
// ────────────────────────────────────────────────────────────────────────────
patientReportsRouter.post("/", async (req, res) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const typeHint = String(b.type ?? "").toLowerCase();
  const studyRef = b.studyId ? Number(b.studyId) : null;
  const worklistIdIn = b.worklistId ? Number(b.worklistId) : null;
  // Only bind when the client supplies a study/worklist reference. Study-less
  // radiology create (legacy / D5 fixtures / non-workspace tools) keeps the
  // pre-hardening path intentionally — workspace finalize always sends
  // studyId/worklistId and must pass the Match Center gate. Requiring bind for
  // all type=radiology would break those study-less flows; do that as a
  // separate product decision with fixture updates.
  const shouldBindRadiology = !!(studyRef || worklistIdIn);

  let bound: BoundRadiologyIdentity | null = null;
  if (shouldBindRadiology) {
    try {
      bound = await bindRadiologyReportIdentity({
        studyRef,
        worklistId: worklistIdIn,
        patientId: b.patientId ? Number(b.patientId) : null,
        testId: b.testId ? Number(b.testId) : null,
        orderId: b.orderId ? Number(b.orderId) : null,
        orderTestId: b.orderTestId ? Number(b.orderTestId) : null,
        // Owner-approved policy A3: a billed examination with no linked images
        // finalizes only after ONE explicit radiologist confirmation collected
        // by the workspace UI (finalize dialog) — never silently.
        confirmUnlinked: b.confirmUnlinked === true,
      });
    } catch (err) {
      if (err instanceof RadiologyIdentityError) {
        res.status(err.httpStatus).json({ error: err.message, code: err.code });
        return;
      }
      throw err;
    }
  }

  const patientId = bound ? bound.patientId : Number(b.patientId);
  const testId = bound ? bound.testId : Number(b.testId);
  if (!patientId || !testId) {
    res.status(400).json({ error: "patientId and testId are required" });
    return;
  }
  const [patient] = await db.select().from(patientsTable).where(eq(patientsTable.id, patientId));
  const [test] = await db.select().from(testsTable).where(eq(testsTable.id, testId));
  if (!patient || !test) {
    res.status(404).json({ error: "Patient or test not found" });
    return;
  }
  const type = (typeHint || (test.department && /(USG|MRI|CT|X-?RAY|MAMMO|DEXA|RAD)/i.test(test.department) ? "radiology" : "pathology")).toLowerCase();

  // PCPNDT server-side finalize gate. This is the actual content-persisting
  // write (creates the signed-eligible patient_reports row) — checking here,
  // BEFORE any row is created or the D5 structured-finalize transaction
  // runs, prevents an obstetric/fetal ultrasound report's content from ever
  // being persisted or auto-signed without PCPNDT Form F compliance. Scoped
  // strictly to type === "radiology" with a resolvable worklist row, so
  // pathology/lab reports and every other radiology study (MRI, CT,
  // non-obstetric USG) are completely unaffected.
  //
  // Roadmap §1.4 step 2 (docs/usg-reporting/pcpndt-canonical-roadmap.md):
  // this is no longer a blanket block. It now runs the SAME shared Form F
  // verification the legacy usgReports.ts finalize has always enforced
  // (lib/pcpndtCompliance.ts) — a compliant obstetric study finalizes here
  // normally; a non-compliant one is refused with the exact missing fields.
  // Step 4: an admin/super_admin may override a failing check with a
  // documented reason (mirrors the legacy finalize-force gate) — audited.
  if (type === "radiology") {
    const studyIdForGuard = b.studyId ? Number(b.studyId) : null;
    const worklistRowForGuard = studyIdForGuard ? await resolveWorklistRowForPcpndtGuard(studyIdForGuard) : null;
    if (worklistRowForGuard && isObstetricUsgStudy(worklistRowForGuard.modality, worklistRowForGuard.studyDescription)) {
      const compliance = await checkPcpndtFormFCompliance(patientId);
      if (!compliance.compliant) {
        const overrideReason = typeof b.pcpndtOverrideReason === "string" ? b.pcpndtOverrideReason.trim() : "";
        const sessionRole = (req as StaffAuthRequest).staffSession?.role ?? "";
        const overrideRequested = b.pcpndtOverride === true;
        if (overrideRequested && PCPNDT_OVERRIDE_ROLES.has(sessionRole) && overrideReason.length >= 3) {
          // Audited escape hatch for exceptional cases — same roles and
          // documented-reason requirement as legacy POST /:id/finalize-force.
          const session = (req as StaffAuthRequest).staffSession;
          await auditLog({
            userId: session?.subjectId ?? null,
            userName: session?.subjectName ?? "system",
            role: sessionRole || "system",
            action: "pcpndt_override_finalize",
            module: "radiology",
            entityType: "patient_report",
            entityId: null,
            newValue: JSON.stringify({
              patientId,
              studyId: studyIdForGuard,
              complianceErrors: compliance.errors,
            }),
            reason: overrideReason,
          });
        } else {
          res.status(409).json({
            error: "pcpndt_compliance_required",
            message:
              "This is an obstetric/fetal ultrasound study and its PCPNDT Form F record is missing or incomplete. Complete and verify Form F for this patient (Form F page), then finalize again. An admin/super_admin may override with a documented reason (pcpndtOverride + pcpndtOverrideReason).",
            validationErrors: compliance.errors,
            formFId: compliance.formFId,
          });
          return;
        }
      }
    }
  }

  // Unreviewed-AI server-side finalize gate — the same rule the workspace's
  // Guard 10 applies in the browser, evaluated here so a direct API call cannot
  // skip it. Placed BEFORE any patient_reports row is created or the D5
  // structured-finalize transaction runs, so an unreviewed AI draft can never
  // reach a signed document. Studies with no composer job (the overwhelming
  // majority, and every non-AI page) fall straight through. If the check itself
  // fails the finalize is refused too (503): not being able to look is never
  // evidence that there was nothing to review.
  if (type === "radiology") {
    const aiReview = await checkUnreviewedAiFinalize({
      worklistId: bound?.worklistId ?? worklistIdIn ?? studyRef,
      studyId: studyRef,
    });
    if (aiReview.state === "unreviewed") {
      res.status(409).json(unreviewedAiFinalizeError(aiReview.draft));
      return;
    }
    if (aiReview.state === "unknown") {
      res.status(503).json(aiReviewStateUnavailableError());
      return;
    }
  }

  // Content guard — same placement rationale as the gate above: refuse BEFORE a
  // patient_reports row exists. The canonical client deliberately swallows a
  // /:id/sign failure (radiologyReportLifecycle.ts autoSignReport "Never throws:
  // a failure here must not undo the report row that was already created or
  // block the worklist flip") and then marks the study REPORT_FINAL anyway, so a
  // blank report caught only at sign time leaves a FINAL study pointing at an
  // unsigned blank draft — and re-finalizing cannot repair it, because POST /
  // answers `idempotent: true` for an already-bound worklist and discards the new
  // body. Refusing here makes the whole finalize abort while the study is still
  // editable.
  //
  // Fires only when the caller actually supplied a body. Report Hub creates a
  // draft with no `body` key at all and edits it afterwards (ReportHub.tsx:490);
  // that flow must keep working, and with nothing supplied there is nothing to
  // judge — POST /:id/sign guards it instead.
  if (typeof b.body === "string") {
    const createContent = assessSignableContent({
      type,
      body: b.body,
      parameters: typeof b.parameters === "string" ? b.parameters : null,
      testDepartment: test.department ?? null,
    });
    if (createContent && !readContentOverride(b)) {
      const createSession = (req as StaffAuthRequest).staffSession;
      await auditLog({
        userId: createSession?.subjectId ?? null,
        userName: createSession?.subjectName ?? "system",
        role: createSession?.role ?? "system",
        action: "report_content_finalize_rejected",
        module: "radiology",
        entityType: "patient_report",
        entityId: String(bound?.worklistId ?? worklistIdIn ?? studyRef ?? patientId),
        newValue: JSON.stringify({
          level: createContent.level,
          placeholders: createContent.placeholders,
          bodyLength: b.body.length,
          accessionNumber: bound?.worklist?.accessionNumber ?? null,
        }),
        reason: `report_content_${createContent.level}`,
      });
      res.status(409).json(signedContentRefusal(createContent));
      return;
    }
  }

  let presetUsed = typeof b.stylePresetUsed === "string" ? b.stylePresetUsed : null;
  if (!presetUsed && type === "radiology") {
    try {
      const [style] = await db.select({ presetName: radiologyInstitutionalStylesTable.presetName }).from(radiologyInstitutionalStylesTable).limit(1);
      if (style) {
        presetUsed = style.presetName;
      }
    } catch {
      // ignore query error
    }
  }

  // ── Ticket D5 — structured signed finalize (default OFF) ─────────────────
  // Only a radiology report tied to a study is eligible, only when
  // ff_radiology_structured_final is enabled, and only for a session with
  // real sign authority. Every ineligible/failed case falls through to the
  // legacy path below — flag OFF is byte-identical to the pre-D5 route.
  let structuredDiagnostics: Record<string, unknown> | null = null;
  const studyIdNum = bound?.worklistId ?? (b.studyId ? Number(b.studyId) : null);
  if (bound?.worklist.reportId) {
    const [existingReport] = await db
      .select()
      .from(patientReportsTable)
      .where(eq(patientReportsTable.id, bound.worklist.reportId))
      .limit(1);
    if (existingReport) {
      res.status(200).json({ ...existingReport, idempotent: true });
      return;
    }
  }

  // C1 — the pointer is not the only evidence that a study already HAS a report.
  // POST /:id/withdraw-signature deliberately clears `radiology_worklist.report_id`
  // and returns the row to `draft` so the correction can be made in place (#847),
  // and `patient_reports` carries no unique index on `study_id`. Recognising an
  // existing report only through that cleared pointer, the create path INSERTed a
  // second live row for the same study: two rows, two report numbers, both
  // signable, and Report Hub listing both (measured at request level:
  // `withdrawAndFailedSignIntegrity.request.test.ts`). The withdrawn draft is
  // found by its study key instead and written through — same row, same report
  // number, the content this finalize carries.
  //
  // Only an UNBOUND, still-unsigned `draft` is reused: a row that is signed,
  // verified, delivered or superseded is not this study's editable report, and a
  // study whose worklist still points at its row took the `idempotent` branch
  // above.
  let reuseDraftRow: typeof patientReportsTable.$inferSelect | null = null;
  if (bound && !bound.worklist.reportId) {
    const [orphan] = await db
      .select()
      .from(patientReportsTable)
      .where(
        and(
          eq(patientReportsTable.studyId, bound.worklistId),
          eq(patientReportsTable.patientId, patientId),
          eq(patientReportsTable.status, "draft"),
          isNull(patientReportsTable.signedAt),
        ),
      )
      .orderBy(desc(patientReportsTable.updatedAt))
      .limit(1);
    reuseDraftRow = orphan ?? null;
  }

  // ── PR #1170 — combined-report sibling guard (finalization safeguard) ────
  // The one write where a cross-patient combined report becomes a signed
  // clinical document is THIS one: the report row is created here (legacy)
  // or signed here (D5), and until now only the sibling's own REPORT_FINAL
  // flip was guarded — the report itself, carrying the other patient's
  // examination section in its body, was written anyway, with only a soft
  // client-side note that the flip failed. The guard reads the draft
  // envelope the finalize itself reads (latest draft for this study key) and
  // refuses the CREATE when the linked sibling provably belongs to a
  // different patient. Runs BEFORE the D5 attempt and the legacy insert, so
  // both doors are covered; no row is written on refusal.
  if (type === "radiology" && studyIdNum) {
    try {
      await assertCombinedSiblingSamePatient(studyIdNum, patientId);
    } catch (err) {
      if (err instanceof RadiologyIdentityError) {
        res.status(err.httpStatus).json({ error: err.message, code: err.code });
        return;
      }
      throw err;
    }
  }

  if (type === "radiology" && studyIdNum && (await isFeatureEnabledServer("ff_radiology_structured_final"))) {
    const session = (req as StaffAuthRequest).staffSession;
    const authority = canStructuredSign(session ?? null);
    if (!authority.allowed) {
      // Structured signing denied (typist / missing :sign grant / no session).
      // The legacy finalize below proceeds exactly as today.
      structuredDiagnostics = { attempted: false, signed: false, fallback: "legacy", reason: authority.reason };
    } else {
      // PR-1 (F1) requirement 4 — D5 structured finalize signs in its own
      // transaction, so it gets the same certificate. It runs OUTSIDE and BEFORE
      // the attempt loop on purpose: a throw from inside the loop would be caught
      // by the existing fallback handler and answered with a LEGACY report row,
      // i.e. one refused finalize would have created a second report for the same
      // study. Refusing here creates nothing.
      const certificate = await resolvePublishedTemplateForSigning({ copyType: "standard" });
      if (!certificate.ok) {
        res.status(409).json(signedPresentationRefusalBody("template", certificate.templateKey));
        return;
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        const reportNumber = await nextReportNumber();
        try {
          const outcome = await structuredFinalizeTransaction(req as StaffAuthRequest, {
            reportNumber,
            studyId: bound?.worklistId ?? studyIdNum,
            patientId,
            testId,
            orderTestId: bound?.orderTestId ?? (b.orderTestId ? Number(b.orderTestId) : null),
            orderId: bound?.orderId ?? (b.orderId ? Number(b.orderId) : null),
            billId: bound?.billId ?? (b.billId ? Number(b.billId) : null),
            title: String(b.title ?? `${test.name} — Report`).trim(),
            parameters: typeof b.parameters === "string" ? b.parameters : (b.parameters ? JSON.stringify(b.parameters) : null),
            clientImpressionText: typeof b.impression === "string" ? b.impression : null,
            templateId: b.templateId ? Number(b.templateId) : null,
            isCritical: b.isCritical === true,
            criticalNote: typeof b.criticalNote === "string" ? b.criticalNote : null,
            presetUsed,
          });
          if (outcome.kind === "signed") {
            if (bound) {
              await db
                .update(radiologyWorklistTable)
                .set({ reportId: outcome.row.id, updatedAt: new Date() })
                .where(eq(radiologyWorklistTable.id, bound.worklistId));
            }
            // #815's complement: the pre-sign preview carried frozen rows +
            // live picker refs (case B); the signed artifact prints frozen-only
            // (case C). Freezing the uncovered refs NOW — pixels fetched and
            // stored on disk — makes the signed document carry every picture
            // the radiologist approved, without making its reprints depend on
            // PACS. Failures degrade to explicit placeholder rows, never a
            // silent drop; a total failure degrades to the old behavior and
            // is reported on the response, never thrown over a signed report.
            const frozenImageRefs = await freezeForSignSafely(
              () =>
                freezeUncoveredImageRefsForSign(outcome.draftId, {
                  studyId: bound?.worklist?.studyId ?? null,
                  patientId,
                  accessionNumber: bound?.worklist?.accessionNumber ?? null,
                  createdBy: session?.subjectName ?? null,
                }),
              (err) =>
                req.log?.error?.({ err, draftId: outcome.draftId }, "freeze-at-sign failed (signed report unaffected)"),
            );
            // The finalize transaction has committed: the report is signed and the
            // worklist is closed. A presentation freeze failing here must NOT escape
            // — the catch below would classify it as a finalize fault and run the
            // legacy fallback, creating a SECOND signed row for one study. Loud
            // instead, and the certificate was already asserted BEFORE the
            // transaction, so the only way to reach this catch is the INSERT itself.
            try {
              await freezeSignedReportPresentation(outcome.row.id);
            } catch (err) {
              req.log?.error({ err, reportId: outcome.row.id },
                "presentation freeze failed after a structured finalize — the signed report re-renders from live configuration");
            }
            res.status(201).json({
              ...outcome.row,
              structuredFinal: outcome.diagnostics,
              ...(frozenImageRefs ? { frozenImageRefs } : {}),
            });
            return;
          }
          structuredDiagnostics = outcome.diagnostics;
          break; // clean skip → legacy fallback
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/duplicate key|unique/i.test(msg) && attempt < 2) continue; // fresh number, retry
          // Unexpected failure: the transaction already rolled back (no partial
          // signed state). Record it and fall back to the legacy finalize.
          req.log?.error({ err }, "D5 structured finalize transaction failed — falling back to legacy");
          structuredDiagnostics = { attempted: true, signed: false, fallback: "legacy", reason: "structured_txn_failed", error: msg };
          break;
        }
      }
    }
  }

  // A canal measurement the radiologist entered printed on the draft preview and
  // then stopped existing: the workspace composes its clinical body without the
  // table, and every signed surface — print, PDF, email share, PACS archive —
  // renders the body stored here. Spliced in at the moment the examination
  // becomes a report, so the signed document carries the numbers that were true
  // when it was signed and a measurement entered afterwards cannot rewrite it.
  // The two keys are the two the preview reads, billed study first: a report's
  // own study_id holds the WORKLIST ROW id on this path.
  //
  // The draft's canonical record is passed as the authority, because that is the
  // store the Reporting Workspace grid writes; `spinal_measurements` remains the
  // per-level fallback for rows written elsewhere. Without it, a number typed into
  // the grid and never pushed to the other store signed a report that did not
  // contain it (audit 2026-10-17 §6, measured: 8.5 mm on screen, table printed empty).
  const canalStudyKeys = [
    bound?.worklist?.studyId ?? null,
    bound?.worklistId ?? (b.studyId ? Number(b.studyId) : null),
  ];
  const canalTableHtml =
    type === "radiology"
      ? await buildSpinalCanalApTableHtml(canalStudyKeys, await loadCanalApProvenanceForStudy(canalStudyKeys))
      : "";

  // Retry on UNIQUE collision for the report number.
  for (let attempt = 0; attempt < 3; attempt++) {
    const reportNumber = await nextReportNumber();
    try {
      const insertValues = {
        reportNumber,
        type,
        patientId,
        testId,
        orderTestId: bound?.orderTestId ?? (b.orderTestId ? Number(b.orderTestId) : null),
        orderId: bound?.orderId ?? (b.orderId ? Number(b.orderId) : null),
        billId: bound?.billId ?? (b.billId ? Number(b.billId) : null),
        studyId: bound?.worklistId ?? (b.studyId ? Number(b.studyId) : null),
        title: String(b.title ?? `${test.name} — Report`).trim(),
        body: insertCanalTableIntoBody(typeof b.body === "string" ? b.body : "", canalTableHtml),
        parameters: typeof b.parameters === "string" ? b.parameters : (b.parameters ? JSON.stringify(b.parameters) : null),
        impression: typeof b.impression === "string" ? b.impression : null,
        templateId: b.templateId ? Number(b.templateId) : null,
        createdBy: typeof b.createdBy === "string" ? b.createdBy : null,
        isCritical: b.isCritical === true,
        criticalNote: typeof b.criticalNote === "string" ? b.criticalNote : null,
        stylePresetUsed: presetUsed,
      };
      // The draft the workspace adopted for this worklist row gets the same
      // final_report_id stamp the structured finalize writes, chosen the same
      // way every multi-draft picker now chooses (most recently updated, id as
      // tiebreaker). Without the stamp, the signed print resolved its pictures
      // through the worklist binding with the OLD asc(id) rule — a stale draft
      // of the same study could hand its images to a signed report.
      // C1 — the row this study already owns is written through rather than
      // duplicated. Its report number and its author are its identity and stay;
      // everything this finalize supplies is what changes.
      const { reportNumber: _reportNumber, createdBy: _createdBy, ...reusedContent } = insertValues;
      let signDraftId: number | null = null;
      const row = bound
        ? await db.transaction(async (tx) => {
            await claimWorklistForFinalize(tx, bound!.worklistId);
            const [created] = reuseDraftRow
              ? await tx
                  .update(patientReportsTable)
                  .set(reusedContent)
                  .where(eq(patientReportsTable.id, reuseDraftRow.id))
                  .returning()
              : await tx.insert(patientReportsTable).values(insertValues).returning();
            await tx
              .update(radiologyWorklistTable)
              .set({ reportId: created!.id, updatedAt: new Date() })
              .where(eq(radiologyWorklistTable.id, bound!.worklistId));
            const [stampDraft] = await tx
              .select({ id: radiologyReportDraftsTable.id })
              .from(radiologyReportDraftsTable)
              .where(eq(radiologyReportDraftsTable.worklistId, bound!.worklistId))
              .orderBy(desc(radiologyReportDraftsTable.updatedAt), desc(radiologyReportDraftsTable.id))
              .limit(1);
            if (stampDraft) {
              signDraftId = stampDraft.id;
              await tx
                .update(radiologyReportDraftsTable)
                .set({ finalReportId: created!.id })
                .where(eq(radiologyReportDraftsTable.id, stampDraft.id));
            }
            return created!;
          })
        : (await db.insert(patientReportsTable).values(insertValues).returning())[0];
      // Same freeze-at-sign as the structured path: the pre-sign preview
      // carried the picker refs; without this the signed print (case C,
      // frozen-only) dropped them at the moment of signing.
      let frozenImageRefs: FrozenImageSignOutcome | null = null;
      if (signDraftId) {
        const draftId = signDraftId;
        frozenImageRefs = await freezeForSignSafely(
          () =>
            freezeUncoveredImageRefsForSign(draftId, {
              studyId: bound?.worklist?.studyId ?? null,
              patientId,
              accessionNumber: bound?.worklist?.accessionNumber ?? null,
              createdBy: typeof b.createdBy === "string" ? b.createdBy : null,
            }),
          (err) => req.log?.error?.({ err, signDraftId: draftId }, "freeze-at-sign failed (signed report unaffected)"),
        );
      }
      // Legacy response is byte-identical when no structured attempt was made
      // (flag OFF); with the flag ON, fallback diagnostics ride along additively.
      res
        .status(201)
        .json(structuredDiagnostics || frozenImageRefs
          ? { ...row, ...(structuredDiagnostics ? { structuredFinal: structuredDiagnostics } : {}), ...(frozenImageRefs ? { frozenImageRefs } : {}) }
          : row);
      return;
    } catch (err) {
      if (err instanceof RadiologyIdentityError) {
        if (err.code === "ALREADY_FINALIZED" && bound?.worklist.reportId) {
          const [existingReport] = await db
            .select()
            .from(patientReportsTable)
            .where(eq(patientReportsTable.id, bound.worklist.reportId))
            .limit(1);
          if (existingReport) {
            res.status(200).json({ ...existingReport, idempotent: true });
            return;
          }
        }
        res.status(err.httpStatus).json({ error: err.message, code: err.code });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (!/duplicate key|unique/i.test(msg) || attempt === 2) {
        req.log?.error({ err }, "patient_reports insert failed");
        res.status(500).json({ error: "Failed to create report" });
        return;
      }
    }
  }
});

// ────────────────────────────────────────────────────────────────────────────
// Update body / parameters / critical
// ────────────────────────────────────────────────────────────────────────────
patientReportsRouter.patch("/:id", async (req, res) => {
  const id = Number(req.params.id);
  const b = (req.body ?? {}) as Record<string, unknown>;
  const [existing] = await db.select().from(patientReportsTable).where(eq(patientReportsTable.id, id));
  if (!existing) {
    res.status(404).json({ error: "Report not found" });
    return;
  }
  // ── The signed-artifact guard ──────────────────────────────────────────────
  // A signed report is a medico-legal artifact: its content, its signer and its
  // signing time are the evidence. Ordinary updates may not touch any of them.
  // Both correction routes leave an audit record; a PATCH leaves none.
  //
  // POST /:id/amend adds a new row to the chain and requires a signed structured
  // document — a shape this clinic's reporting workspace never produces, and one
  // no ERP page calls for. POST /:id/withdraw-signature is an explicit,
  // attributed un-signing, open to the signer or an administrator on a row that
  // is neither verified nor delivered nor structured-signed, and since #847 it
  // reopens the study for real: its transaction returns the report to "draft"
  // and reverts the bound worklist row to REPORT_IN_PROGRESS with reportId and
  // deliveryStatus cleared — the conditions assertDraftWritable reads.
  //
  // That asymmetry is why classifySignedReportPatch's refusal names withdrawal
  // and not amend. It is handed `signed` and `body` only, so it cannot tell the
  // amend-eligible minority from the legacy-signed majority, and the sentence it
  // returns has to be true for both. Report Hub is named because that page reads
  // the row and then says which of the two paths this one actually has.
  const signed = isSignedArtifact(existing);
  const decision = classifySignedReportPatch({
    signed,
    criticalAcknowledgedAt: existing.criticalAcknowledgedAt,
    body: b,
  });
  if (!decision.allow) {
    const session = (req as StaffAuthRequest).staffSession;
    await auditLifecycleEvent(
      "signed_mutation_rejected",
      { userId: session?.subjectId, userName: session?.subjectName, role: session?.role },
      String(id),
      { reportId: id, status: existing.status, signedAt: existing.signedAt, attempted: decision.fields },
      decision.code,
    );
    res.status(409).json({ error: decision.code, message: decision.message, fields: decision.fields });
    return;
  }

  const updates: Record<string, unknown> = {};
  if (typeof b.title === "string") updates.title = b.title.trim();
  if (typeof b.body === "string") updates.body = b.body;
  if (typeof b.impression === "string") updates.impression = b.impression;
  if (typeof b.parameters === "string") updates.parameters = b.parameters;
  if (Array.isArray(b.parameters)) updates.parameters = JSON.stringify(b.parameters);
  if (typeof b.templateId === "number") updates.templateId = b.templateId;
  if (typeof b.isCritical === "boolean") {
    updates.isCritical = b.isCritical;
    // Clearing the flag is only reachable on a row that is unsigned AND never
    // acknowledged — classifySignedReportPatch above refuses otherwise — so the
    // acknowledgement columns are already null here and are not touched.
    if (!b.isCritical) updates.criticalNote = null;
    if (signed && b.isCritical !== existing.isCritical) {
      const session = (req as StaffAuthRequest).staffSession;
      await auditLifecycleEvent(
        "critical_state_changed",
        { userId: session?.subjectId, userName: session?.subjectName, role: session?.role },
        String(id),
        { reportId: id, from: existing.isCritical, to: b.isCritical },
        b.isCritical ? "critical_escalated_on_signed_report" : "critical_downgraded_on_signed_report",
      );
    }
  }
  if (typeof b.criticalNote === "string") updates.criticalNote = b.criticalNote;
  if (Object.keys(updates).length === 0) {
    res.status(400).json({ error: "No fields to update" });
    return;
  }
  const [row] = await db.update(patientReportsTable).set(updates).where(eq(patientReportsTable.id, id)).returning();
  res.json(row);
});

// ────────────────────────────────────────────────────────────────────────────
// Signing readiness — the certificate, read-only, before anyone types
//
// requirement 6. A radiologist must not discover at 09:40, with a signed report
// in front of them, that the clinic's presentation was never published. This runs
// the SAME predicate the Sign door runs (`certifyOnly`) and writes nothing: one
// predicate for both the probe and the door is what stops a probe that says
// "ready" from being contradicted seconds later by the signature itself.
// ────────────────────────────────────────────────────────────────────────────
patientReportsRouter.get("/:id/signing-readiness", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: "invalid_report_id" });
    return;
  }
  const [existing] = await db
    .select({ id: patientReportsTable.id })
    .from(patientReportsTable)
    .where(eq(patientReportsTable.id, id))
    .limit(1);
  if (!existing) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  try {
    const record = await freezeSignedReportPresentation(id, undefined, { certifyOnly: true });
    res.json({ ready: true, templateKey: record.templateKey, templateVersion: record.version });
  } catch (err) {
    if (err instanceof SignedPresentationCertificateError) {
      res.status(200).json({ ready: false, ...signedPresentationRefusalBody(err.fault, err.templateKey) });
      return;
    }
    throw err;
  }
});

// The same certificate, asked before the report row exists.
//
// `/:id/signing-readiness` can only describe a report that has already been
// created — which is the one case the radiologist does NOT need warning about,
// because a first finalize signs a document that has no `patient_reports` id at
// the moment the sign dialog opens. The workspace therefore asks by PATIENT, the
// half the identity rule actually reads (`captureReportIdentity` resolves the
// printed name from the registration master and from nothing else).
//
// Same predicate (`certifyPresentationCertificate`), same refusal body, same
// `ready:false` over HTTP 200 as the report-scoped probe — one client type for
// both, and no way for the screen to say "ready" that the door contradicts. It
// writes nothing and blocks nothing: the door remains the thing that refuses,
// and a study whose row has no patient yet reads as an identity refusal rather
// than a 404, which is the honest answer to "can this be signed".
// ────────────────────────────────────────────────────────────────────────────
patientReportsRouter.get("/signing-readiness/:patientId", async (req, res) => {
  const patientId = Number(req.params.patientId);
  if (!Number.isInteger(patientId) || patientId <= 0) {
    res.status(400).json({ error: "invalid_patient_id" });
    return;
  }
  try {
    const { record } = await certifyPresentationCertificate({
      type: "radiology",
      patientId,
      studyId: null,
    });
    res.json({ ready: true, templateKey: record.templateKey, templateVersion: record.version });
  } catch (err) {
    if (err instanceof SignedPresentationCertificateError) {
      res.status(200).json({ ready: false, ...signedPresentationRefusalBody(err.fault, err.templateKey) });
      return;
    }
    throw err;
  }
});

// ────────────────────────────────────────────────────────────────────────────
// Sign — primary doctor signs and moves status to pending_verification
// ────────────────────────────────────────────────────────────────────────────
patientReportsRouter.post("/:id/sign", async (req, res) => {
  const id = Number(req.params.id);
  const b = (req.body ?? {}) as Record<string, unknown>;
  const signatureId = b.signatureId ? Number(b.signatureId) : null;
  // D9 defense in depth: roles that may never sign are refused up front,
  // even on the legacy path and even if the UI already hides the action.
  const session = (req as StaffAuthRequest).staffSession;
  const sessionRole = (session?.role ?? "").toLowerCase();
  if (SIGN_DENY_ROLES.has(sessionRole)) {
    await auditLifecycleEvent("legacy_sign_rejected", { userId: session?.subjectId, userName: session?.subjectName, role: session?.role }, String(id), { reportId: id }, `role_cannot_sign:${sessionRole}`);
    res.status(403).json({ error: "role_cannot_sign", message: "This role is not authorized to sign reports." });
    return;
  }
  const [existing] = await db.select().from(patientReportsTable).where(eq(patientReportsTable.id, id));
  if (!existing) {
    res.status(404).json({ error: "Report not found" });
    return;
  }
  if (existing.status === "verified" || existing.status === "delivered") {
    res.status(409).json({ error: "Report already verified" });
    return;
  }
  // D9 Phase 2 — a report carrying a signed-FINAL structured document is
  // already cryptographically signed (D5/D7 stamped row authorship from the
  // server session). Legacy sign would overwrite signedByName/signedAt/
  // signatureId with client-supplied values and misrepresent lifecycle
  // state; it is refused, and the caller is pointed at the structured
  // countersign workflow. Legacy unstructured reports are untouched.
  const signedDoc = structuredSignedDocOf(existing.structuredJson);
  if (signedDoc) {
    await auditLifecycleEvent(
      "legacy_sign_rejected",
      { userId: session?.subjectId, userName: session?.subjectName, role: session?.role },
      signedDoc.document_id,
      { reportId: id, documentId: signedDoc.document_id, signedBy: existing.signedByName },
      "structured_signed_report",
    );
    res.status(409).json({
      error: "structured_signed_report",
      message: "This report carries a signed structured document; its signature cannot be overwritten. Use POST /:id/verify to countersign it.",
    });
    return;
  }
  // Re-signing an already-signed row would overwrite signedByName and signedAt
  // and destroy the original signing instant with no trace of the first one.
  // Withdraw the signature explicitly instead — that records who un-signed it.
  if (isSignedArtifact(existing)) {
    await auditLifecycleEvent(
      "legacy_sign_rejected",
      { userId: session?.subjectId, userName: session?.subjectName, role: session?.role },
      String(id),
      { reportId: id, status: existing.status, signedAt: existing.signedAt, signedBy: existing.signedByName },
      "already_signed",
    );
    res.status(409).json({
      error: "already_signed",
      // Reaching this branch means the row carries NO signed structured
      // document (that case is refused above), and POST /:id/amend refuses
      // exactly such rows — so it must not be offered here.
      //
      // This comment used to go on to say that withdrawal "leaves the worklist
      // row REPORT_FINAL and the draft finalised, so the text is still not
      // editable". That stopped being true when the withdrawal route began
      // setting the report to "draft" and reverting the bound worklist row to
      // REPORT_IN_PROGRESS with its reportId and deliveryStatus cleared — the
      // conditions assertDraftWritable reads — so the study really is editable
      // again. The message below is deliberately unchanged all the same: the
      // radiologist here asked to SIGN, not to correct, and offering a way to
      // un-sign is an invitation they did not ask for. Where a correction is
      // what was attempted, classifySignedReportPatch's message is the one that
      // has to name the path, and it now does.
      message:
        "This report is already signed, and signing again would overwrite the original signer and signing time. "
        + "POST /:id/withdraw-signature records an attributed withdrawal; amending a legacy-signed report is not available.",
    });
    return;
  }
  // Defense in depth: signing an existing row from Report Hub / the legacy
  // pages goes through THIS route rather than POST /, so the unreviewed-AI rule
  // is applied here too. `patient_reports.study_id` holds the worklist row id
  // for workspace finalizes, and the composer job may be scoped by either.
  if (isRadiologyReportType(existing.type)) {
    const aiReview = await checkUnreviewedAiFinalize({
      worklistId: existing.studyId ?? null,
      studyId: existing.studyId ?? null,
      reportId: existing.id,
    });
    if (aiReview.state === "unreviewed") {
      res.status(409).json(unreviewedAiFinalizeError(aiReview.draft));
      return;
    }
    if (aiReview.state === "unknown") {
      res.status(503).json(aiReviewStateUnavailableError());
      return;
    }
  }
  // Content guard — the last thing standing between an empty row and a signed,
  // printable, deliverable blank report. Placed after every identity and
  // lifecycle refusal so the more specific reason wins, and before the signer is
  // resolved so a refusal never stamps authorship.
  const contentProblem = assessSignableContent({
    type: existing.type,
    body: existing.body,
    parameters: existing.parameters,
  });
  if (contentProblem) {
    const overrideReason = readContentOverride(b);
    if (!overrideReason) {
      await auditLifecycleEvent(
        "legacy_sign_rejected",
        { userId: session?.subjectId, userName: session?.subjectName, role: session?.role },
        String(id),
        {
          reportId: id,
          level: contentProblem.level,
          reasons: contentProblem.reasons,
          placeholders: contentProblem.placeholders,
          bodyLength: typeof existing.body === "string" ? existing.body.length : 0,
          // Recorded so a too-short or missing reason is distinguishable from no
          // override attempt at all.
          overrideAttempted: b.contentOverride === true,
        },
        `report_content_${contentProblem.level}`,
      );
      res.status(409).json(signedContentRefusal(contentProblem));
      return;
    }
    // Accepted override: the signer saw the warning and signed anyway. That is
    // the deliberate act the guard exists to make attributable, so it gets its
    // own audit row rather than riding inside legacy_sign's payload.
    await auditLog({
      userId: session?.subjectId ?? null,
      userName: session?.subjectName ?? "system",
      role: session?.role ?? "system",
      action: "signed_content_override",
      module: "radiology",
      entityType: "patient_report",
      entityId: String(id),
      newValue: JSON.stringify({
        reportId: id,
        level: contentProblem.level,
        placeholders: contentProblem.placeholders,
        bodyLength: typeof existing.body === "string" ? existing.body.length : 0,
      }),
      reason: overrideReason,
    });
  }

  // The signer of record comes from the server: the chosen signature block's
  // own database row, or the authenticated session subject. A name in the
  // request body is never used — it is only recorded when it differs, because a
  // client asserting somebody else's name is the mis-attribution to catch.
  let signatureName: string | null = null;
  let blockOwnedByCaller = false;
  if (signatureId) {
    const [sig] = await db.select().from(signaturesTable).where(eq(signaturesTable.id, signatureId));
    if (!sig) {
      res.status(404).json({ error: "Signature not found" });
      return;
    }
    // Two server-side facts decide this block: is it still live, and is it the
    // caller's. The first existed before; the second is the whole point — an id in a
    // request body used to be enough to authorize a report under another doctor's
    // name, qualification and registration number.
    const auth = authorizeSignatureBlock({
      blockUserId: sig.userId,
      blockIsActive: sig.isActive,
      sessionUserId: session?.subjectId,
    });
    if (!auth.ok) {
      await auditLifecycleEvent("legacy_sign_rejected",
        { userId: session?.subjectId, userName: session?.subjectName, role: session?.role },
        String(id),
        { reportId: id, signatureId, attemptedBlockName: sig.name, blockOwnerId: sig.userId ?? null },
        auth.code);
      res.status(auth.code === "signature_not_active" ? 400 : 403).json({
        error: auth.code,
        message: auth.message,
      });
      return;
    }
    blockOwnedByCaller = auth.owned;
    signatureName = sig.name;
  }
  const identity = resolveSignerIdentity({
    sessionName: session?.subjectName,
    signatureName,
    callerSuppliedName: b.signedByName,
  });
  if (!identity.name) {
    res.status(400).json({
      error: "signer_identity_unavailable",
      message: "Could not establish who is signing. Pass a signatureId, or sign in with a named staff account.",
    });
    return;
  }
  const signedAt = new Date();
  // The size the radiologist proofed the document at, in the ± Font/Spacing
  // steppers beside the Sign button. Those steps live in the browser's state, so
  // until now pressing Sign threw them away and the signed PDF re-derived its
  // page from the unfrozen default — which is exactly how a one-page draft became
  // a two-page signed report. Read here, frozen with the signature below.
  const approvedFormat = parseReportFormatNudge({
    fontSizeSteps: b.fontSizeSteps,
    spacingSteps: b.spacingSteps,
  });
  // PR-1 (F1) — one transaction for the whole signing event: the status flip, the
  // presentation freeze and the audit entry. Before this they were three separate
  // auto-committing statements with no error handling between them, so the clinic
  // could (and measurably did) end up with a signed report whose freeze failed
  // half-way — a document whose print surface re-derives from live configuration
  // while its status says someone attested it. A certificate refusal now rolls the
  // UPDATE back too, which is what makes "the report is still unsigned" true after
  // a 409 rather than merely intended.
  let row: typeof patientReportsTable.$inferSelect | undefined;
  let certificateFault: SignedPresentationCertificateError | null = null;
  try {
    row = await db.transaction(async (tx) => {
      const [updated] = await tx.update(patientReportsTable).set({
        signatureId,
        signedByName: identity.name,
        signedAt,
        status: "pending_verification",
      }).where(eq(patientReportsTable.id, id)).returning();
      if (!updated) return undefined;
      await freezeSignedReportPresentation(updated.id, tx, { format: approvedFormat });
      await auditLifecycleEvent(
        "legacy_sign",
        { userId: session?.subjectId, userName: session?.subjectName, role: session?.role },
        String(id),
        {
          reportId: id,
          signedByName: identity.name,
          identitySource: identity.source,
          signatureId,
          signedAt: signedAt.toISOString(),
          rejectedCallerName: identity.rejectedCallerName,
          // A block whose name matched no account (or more than one) stays usable and
          // says so here, so the register of unclaimed blocks is queryable and shrinks.
          blockOwnedByCaller,
        },
        `identity_source:${identity.source}`,
        undefined,
        tx,
      );
      return updated;
    });
  } catch (err) {
    if (err instanceof SignedPresentationCertificateError) certificateFault = err;
    else throw err;
  }
  if (certificateFault) {
    // The refusal itself is an event worth recording, and it is recorded OUTSIDE
    // the transaction that just rolled back — otherwise it would document nothing.
    await auditLifecycleEvent(
      "legacy_sign_rejected",
      { userId: session?.subjectId, userName: session?.subjectName, role: session?.role },
      String(id),
      { reportId: id, signatureId, fault: certificateFault.fault, templateKey: certificateFault.templateKey },
      "report_presentation_unresolved",
    );
    res.status(409).json(signedPresentationRefusalBody(certificateFault.fault, certificateFault.templateKey));
    return;
  }
  res.json(row);
});

// ────────────────────────────────────────────────────────────────────────────
// Verify — different person counter-signs and moves status to verified
// ────────────────────────────────────────────────────────────────────────────
patientReportsRouter.post("/:id/verify", async (req, res) => {
  const id = Number(req.params.id);
  const b = (req.body ?? {}) as Record<string, unknown>;
  const verifierSigId = b.signatureId ? Number(b.signatureId) : null;
  const [existing] = await db.select().from(patientReportsTable).where(eq(patientReportsTable.id, id));
  if (!existing) {
    res.status(404).json({ error: "Report not found" });
    return;
  }
  // D9 Phase 3 — structured countersign. A row carrying a signed-FINAL
  // structured document is verifiable directly from its current lifecycle
  // state (the D1 signature IS the sign step; legacy sign is refused for
  // these rows). Flag OFF falls through to the exact pre-D9 legacy guards.
  const structuredDoc = structuredSignedDocOf(existing.structuredJson);
  if (structuredDoc && (await isFeatureEnabledServer("ff_radiology_structured_final"))) {
    const session = (req as StaffAuthRequest).staffSession;
    if (!session) {
      res.status(401).json({ error: "Staff authentication required" });
      return;
    }
    const result = await performStructuredVerify(
      session,
      existing,
      structuredDoc,
      verifierSigId,
      typeof b.verifierNotes === "string" ? b.verifierNotes : null,
    );
    res.status(result.status).json(result.body);
    return;
  }
  if (existing.status === "draft") {
    res.status(409).json({ error: "Sign the report first before verifying" });
    return;
  }
  if (existing.status === "verified" || existing.status === "delivered") {
    res.status(409).json({ error: "Report already verified" });
    return;
  }
  // Defense in depth, third door: finalize and sign already refuse a report
  // whose study carries unreviewed AI suggestions — verify never asked, so a
  // draft that appeared BETWEEN signing and countersigning could be finalized
  // through this route. Same guard, same keys, same fail-closed 503.
  const legacyAiGate = await unreviewedAiVerifyGate(existing);
  if (legacyAiGate.blocked) {
    const gateSession = (req as StaffAuthRequest).staffSession;
    await auditLifecycleEvent(
      "verify_rejected",
      { userId: gateSession?.subjectId, userName: gateSession?.subjectName, role: gateSession?.role },
      String(id),
      { reportId: id, studyId: existing.studyId ?? null },
      legacyAiGate.status === 409 ? "unreviewed_ai_compose_changes" : "ai_review_state_unavailable",
    );
    res.status(legacyAiGate.status).json(legacyAiGate.body);
    return;
  }
  // The verifier of record comes from the server — the same rule the structured
  // countersign path already applies ("session identity, never client input").
  const verifySession = (req as StaffAuthRequest).staffSession;
  let verifierSignatureName: string | null = null;
  if (verifierSigId) {
    const [sig] = await db.select().from(signaturesTable).where(eq(signaturesTable.id, verifierSigId));
    if (!sig) {
      res.status(404).json({ error: "Verifier signature not found" });
      return;
    }
    // The countersign used to check neither of these: the sign route refused a
    // retired block while verify accepted one, and neither asked whether the block
    // belonged to the caller. Countersigning is the second authorization on a
    // report, so it takes the same rule.
    const auth = authorizeSignatureBlock({
      blockUserId: sig.userId,
      blockIsActive: sig.isActive,
      sessionUserId: verifySession?.subjectId,
    });
    if (!auth.ok) {
      await auditLifecycleEvent("verify_rejected",
        { userId: verifySession?.subjectId, userName: verifySession?.subjectName, role: verifySession?.role },
        String(id),
        { reportId: id, signatureId: verifierSigId, attemptedBlockName: sig.name, blockOwnerId: sig.userId ?? null },
        auth.code);
      res.status(auth.code === "signature_not_active" ? 400 : 403).json({ error: auth.code, message: auth.message });
      return;
    }
    verifierSignatureName = sig.name;
    if (existing.signatureId && existing.signatureId === verifierSigId) {
      res.status(409).json({ error: "Verifier must be a different person from the signer" });
      return;
    }
  }
  const verifierIdentity = resolveSignerIdentity({
    sessionName: verifySession?.subjectName,
    signatureName: verifierSignatureName,
    callerSuppliedName: b.verifiedByName,
  });
  if (!verifierIdentity.name) {
    res.status(400).json({
      error: "verifier_identity_unavailable",
      message: "Could not establish who is verifying. Pass a signatureId, or sign in with a named staff account.",
    });
    return;
  }
  const verifiedByName = verifierIdentity.name;
  // Block name-based bypass: even if no signatureId is provided, the verifier's
  // name must differ (case-insensitively) from the signer's recorded name.
  if (existing.signedByName && existing.signedByName.trim().toLowerCase() === verifiedByName.toLowerCase()) {
    res.status(409).json({ error: "Verifier must be a different person from the signer" });
    return;
  }
  const verifiedAt = new Date();
  const [row] = await db.update(patientReportsTable).set({
    verifiedBySignatureId: verifierSigId,
    verifiedByName,
    verifiedAt,
    verifierNotes: typeof b.verifierNotes === "string" ? b.verifierNotes : null,
    status: "verified",
  }).where(eq(patientReportsTable.id, id)).returning();

  await auditLifecycleEvent(
    "legacy_verify",
    { userId: verifySession?.subjectId, userName: verifySession?.subjectName, role: verifySession?.role },
    String(id),
    {
      reportId: id,
      verifiedByName,
      identitySource: verifierIdentity.source,
      verifiedAt: verifiedAt.toISOString(),
      rejectedCallerName: verifierIdentity.rejectedCallerName,
      outcome: "verified",
    },
    `identity_source:${verifierIdentity.source}`,
  );

  hookConsumeOnReportVerified({
    id: row.id,
    testId: row.testId,
    verifiedByName: row.verifiedByName,
  });

  // Auto-WhatsApp delivery on verify (Feature 3) — best-effort, never blocks
  // the verify response. Honours whatsapp_settings.autoSendOnVerify.
  void (async () => {
    try {
      const [wa] = await db.select().from(whatsappSettingsTable).limit(1);
      if (!wa || !wa.enabled || !wa.autoSendOnVerify) return;
      const [info] = await db
        .select({
          phone: patientsTable.phone,
          firstName: patientsTable.firstName,
          lastName: patientsTable.lastName,
          testName: testsTable.name,
        })
        .from(patientReportsTable)
        .leftJoin(patientsTable, eq(patientReportsTable.patientId, patientsTable.id))
        .leftJoin(testsTable, eq(patientReportsTable.testId, testsTable.id))
        .where(eq(patientReportsTable.id, id));
      if (!info?.phone) return;
      const token = await ensurePublicToken(id);
      const proto = req.headers["x-forwarded-proto"] || req.protocol || "https";
      const host = req.headers["x-forwarded-host"] || req.headers.host || "";
      const reportUrl = `${proto}://${host}/api/p/r/${token}/pdf`;
      // Image viewer: only for radiology reports linked to a study.
      let viewerUrl: string | null = null;
      // The viewer resolves this number as `radiology_studies.id`, but on the
      // workspace path `patient_reports.study_id` holds the WORKLIST ROW id — two
      // independent sequences, so the number can belong to another patient's study.
      // Minting over it produced a page headed with patient B's name, exam and
      // accession while offering patient A's report download (measured at request
      // level). The link is minted over a number that is RESOLVED, not the raw
      // column: the direct study reading when it is this patient's own, otherwise
      // the worklist row's own binding to the billed study — which is what keeps a
      // legitimate workspace-keyed report's viewer link working instead of merely
      // refusing it. A number that answers to somebody else on every reading gets
      // no viewer link at all; the message still carries the report PDF, keyed by
      // the report's own id, which cannot misattribute.
      let viewerStudyId: number | null = null;
      if (row.studyId && wa.includeViewerLink !== false) {
        const [studyAtNumber] = await db
          .select({ patientId: radiologyStudiesTable.patientId })
          .from(radiologyStudiesTable)
          .where(eq(radiologyStudiesTable.id, row.studyId))
          .limit(1);
        if (studyAtNumber?.patientId === row.patientId) {
          viewerStudyId = row.studyId;
        } else {
          const [worklistRow] = await db
            .select({
              patientId: radiologyWorklistTable.patientId,
              boundStudyId: radiologyWorklistTable.studyId,
            })
            .from(radiologyWorklistTable)
            .where(eq(radiologyWorklistTable.id, row.studyId))
            .limit(1);
          if (worklistRow?.patientId === row.patientId && worklistRow.boundStudyId != null) {
            const [boundStudy] = await db
              .select({ patientId: radiologyStudiesTable.patientId })
              .from(radiologyStudiesTable)
              .where(eq(radiologyStudiesTable.id, worklistRow.boundStudyId))
              .limit(1);
            if (boundStudy?.patientId === row.patientId) viewerStudyId = worklistRow.boundStudyId;
          }
        }
      }
      if (row.studyId && wa.includeViewerLink !== false && viewerStudyId != null) {
        // Reuse / mint a "patient" share link for the study viewer.
        const [existing] = await db
          .select()
          .from(radiologyShareLinksTable)
          .where(and(
            eq(radiologyShareLinksTable.studyId, viewerStudyId),
            eq(radiologyShareLinksTable.audience, "patient"),
          ))
          .orderBy(desc(radiologyShareLinksTable.createdAt))
          .limit(1);
        let viewerToken = existing && !existing.revokedAt && (!existing.expiresAt || existing.expiresAt.getTime() > Date.now())
          ? existing.token
          : null;
        if (!viewerToken) {
          viewerToken = crypto.randomBytes(24).toString("base64url");
          await db.insert(radiologyShareLinksTable).values({
            token: viewerToken,
            studyId: viewerStudyId,
            audience: "patient",
            expiresAt: new Date(Date.now() + 168 * 3600 * 1000),
          });
        }
        viewerUrl = `${proto}://${host}/api/teleradiology/share/${viewerToken}`;
      }
      const result = await sendReportDelivery({
        phone: info.phone,
        patientName: [info.firstName, info.lastName].filter(Boolean).join(" "),
        reportNumber: row.reportNumber,
        testName: info.testName ?? "Report",
        reportUrl,
        viewerUrl,
      });
      // §3 — `ok` is not evidence that Meta took the message. sendReportDelivery
      // answers ok:true when the row is durably QUEUED (a worker, a retry, or a
      // quiet-hours defer owns it), when shadow mode SUPPRESSED it, and when the
      // provider actually returned a wamid. Only the last one is a send. This path
      // used to read `ok && !skipped` as sent and flip `patient_reports.status` to
      // "delivered" — a report the patient never received was recorded as having
      // reached them, on the strength of an INSERT into wa_outbox.
      const verdict = whatsappSendVerdict(result);
      await db.insert(reportSharesTable).values({
        reportId: id, channel: "whatsapp", recipient: info.phone,
        sharedBy: "auto-on-verify",
        status: verdict,
        errorMessage: result.skipped
          ? "WhatsApp sending is disabled/suppressed"
          : verdict === "failed" ? (result.error ?? null) : null,
      }).catch(() => undefined);
      // "queued" deliberately does NOT flip the report: nothing here can say the
      // patient got it, and the webhook — the only thing that can — matches on the
      // provider message id this send does not have.
      if (verdict === "sent") {
        await db.update(patientReportsTable)
          .set({ status: "delivered", deliveredAt: new Date() })
          .where(eq(patientReportsTable.id, id))
          .catch(() => undefined);
      }
    } catch (err) {
      req.log?.error({ err }, "auto-whatsapp-on-verify failed");
    }
  })();

  res.json(row);
});

// ────────────────────────────────────────────────────────────────────────────
// Tokenized PDF / public download — staff endpoint that mints a token.
// POST /api/patient-reports/:id/public-link → { url, token }
// ────────────────────────────────────────────────────────────────────────────
patientReportsRouter.post("/:id/public-link", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const [row] = await db.select().from(patientReportsTable).where(eq(patientReportsTable.id, id));
  if (!row) { res.status(404).json({ error: "Report not found" }); return; }
  if (row.status !== "verified" && row.status !== "delivered") {
    res.status(409).json({ error: "Report must be verified before generating a public link" }); return;
  }
  const rotated = await rotatePublicToken(id);
  if (!rotated) { res.status(500).json({ error: "Could not allocate token" }); return; }
  const proto = req.headers["x-forwarded-proto"] || req.protocol || "https";
  const host = req.headers["x-forwarded-host"] || req.headers.host || "";
  res.json({ token: rotated.token, expiresAt: rotated.expiresAt.toISOString(), url: `${proto}://${host}/api/p/r/${rotated.token}/pdf` });
});

// Acknowledge a critical alert (silences the dashboard counter).
//
// The acknowledger is the authenticated session, never a name in the request
// body. This is the record that a clinician was told about a potentially
// life-threatening finding and accepted responsibility for acting on it; an
// endpoint that let the caller type any name into it made that record worth
// nothing, and let one person discharge another's obligation.
patientReportsRouter.post("/:id/acknowledge-critical", async (req, res) => {
  const id = Number(req.params.id);
  const session = (req as StaffAuthRequest).staffSession;
  const acknowledgedBy = session?.subjectName?.trim() ?? "";
  if (!acknowledgedBy) {
    res.status(401).json({
      error: "acknowledger_identity_unavailable",
      message: "Sign in with a named staff account to acknowledge a critical result.",
    });
    return;
  }
  const [existing] = await db.select().from(patientReportsTable).where(eq(patientReportsTable.id, id));
  if (!existing) {
    res.status(404).json({ error: "Report not found" });
    return;
  }
  if (!existing.isCritical) {
    res.status(409).json({
      error: "not_a_critical_report",
      message: "This report is not flagged critical, so there is nothing to acknowledge.",
    });
    return;
  }
  const criticalAcknowledgedAt = new Date();
  const [row] = await db.update(patientReportsTable).set({
    criticalAcknowledgedAt,
    criticalAcknowledgedBy: acknowledgedBy,
  }).where(eq(patientReportsTable.id, id)).returning();
  if (!row) {
    res.status(404).json({ error: "Report not found" });
    return;
  }
  await auditLifecycleEvent(
    "critical_acknowledged",
    { userId: session?.subjectId, userName: session?.subjectName, role: session?.role },
    String(id),
    {
      reportId: id,
      acknowledgedBy,
      acknowledgedAt: criticalAcknowledgedAt.toISOString(),
      reportStatus: existing.status,
      signed: isSignedArtifact(existing),
    },
    "critical_result_acknowledged",
  );
  res.json(row);
});

// ────────────────────────────────────────────────────────────────────────────
// Withdraw a signature — an attributed un-signing that reopens the study
// ────────────────────────────────────────────────────────────────────────────
// A signed report's content is immutable, so this records who took the
// signature off and why: the row keeps its content, the signature fields are
// cleared, the status returns to draft, and the hash-chained audit record keeps
// who signed it, when, and who withdrew it.
//
// What it unlocks, precisely: the report ROW becomes editable again — PATCH
// /:id then writes the corrected text and /:id/sign re-signs it — AND the study
// becomes reportable again, because the worklist row finalize bound is reverted
// in the same transaction (status back to REPORT_IN_PROGRESS, reportId and
// deliveryStatus cleared). Both halves are needed. Un-signing the row alone left
// the study permanently stuck: assertDraftWritable refuses on EITHER
// worklist.status = REPORT_FINAL OR worklist.reportId being set, so every draft
// save answered 409 REPORT_LOCKED, and POST /api/patient-reports answered
// idempotent:true off that same stale reportId instead of creating the corrected
// report. A signature removal with no correction loop behind it is not a
// correction.
//
// Deliberately NOT reverted: nothing else. In particular
// radiology_report_drafts.final_report_id IS cleared below, because leaving it
// was not a small inconsistency — it was the whole loop shut again. Its other
// writers are structuredFinalizeTransaction and POST /:id/amend, both of which
// this route refuses for a structured document, but the workspace's own finalize
// reaches the third writer (the bound-worklist branch of POST /api/patient-reports,
// :2543) and that is the shape every report this clinic signs has.
//
// Left inconsistent on purpose, and recorded in the audit row rather than
// repaired: the PACS archive still holds the PDF archived at REPORT_FINAL, and
// the signed-presentation freeze row survives. Re-finalizing re-archives the
// newest version; the freeze is onConflictDoNothing and presentation-only.
//
// Once a report is verified or delivered the signature can no longer be
// withdrawn; correction then goes through POST /:id/amend, which preserves the
// superseded version — and that route exists only for structured documents.
patientReportsRouter.post("/:id/withdraw-signature", async (req, res) => {
  const id = Number(req.params.id);
  const b = (req.body ?? {}) as Record<string, unknown>;
  const session = (req as StaffAuthRequest).staffSession;
  const actor = session?.subjectName?.trim() ?? "";
  if (!actor) {
    res.status(401).json({ error: "Staff authentication required" });
    return;
  }
  const reason = typeof b.reason === "string" ? b.reason.trim() : "";
  if (!reason) {
    res.status(400).json({ error: "reason required", message: "Say why the signature is being withdrawn." });
    return;
  }
  const [existing] = await db.select().from(patientReportsTable).where(eq(patientReportsTable.id, id));
  if (!existing) {
    res.status(404).json({ error: "Report not found" });
    return;
  }
  if (!isSignedArtifact(existing)) {
    res.status(409).json({ error: "not_signed", message: "This report is not signed." });
    return;
  }
  // Computed before the verified check: only a report carrying a signed
  // structured document can go onto the amendment chain, so a verified LEGACY
  // report must not be pointed at POST /:id/amend — that endpoint answers 409
  // not_a_signed_structured_report for it.
  const structuredDoc = structuredSignedDocOf(existing.structuredJson);
  if (existing.status === "verified" || existing.status === "delivered") {
    res.status(409).json({
      error: "already_verified",
      message: structuredDoc
        ? "A verified report cannot be un-signed. Use POST /:id/amend to create a corrected version."
        : "A verified report cannot be un-signed. This row has no signed structured document, so it cannot be amended either; a corrected report must be issued as a new one.",
    });
    return;
  }
  if (structuredDoc) {
    res.status(409).json({
      error: "structured_signed_report",
      message: "This report carries a signed structured document. Use POST /:id/amend to create a corrected version.",
    });
    return;
  }
  // Only the person who signed it, or an administrator, may withdraw it.
  const sessionRole = (session?.role ?? "").toLowerCase();
  const isSigner = (existing.signedByName ?? "").trim().toLowerCase() === actor.toLowerCase();
  if (!isSigner && !FULL_ACCESS_ROLES.has(sessionRole)) {
    await auditLifecycleEvent(
      "signature_withdrawn",
      { userId: session?.subjectId, userName: session?.subjectName, role: session?.role },
      String(id),
      { reportId: id, signedByName: existing.signedByName, outcome: "rejected" },
      "not_the_signer",
    );
    res.status(403).json({ error: "not_the_signer", message: "Only the signer or an administrator can withdraw this signature." });
    return;
  }

  const withdrawn = {
    signedByName: existing.signedByName,
    signedAt: existing.signedAt,
    signatureId: existing.signatureId,
  };

  const outcome = await db.transaction(async (tx) => {
    // Authoritative re-read — the checks above ran outside the transaction, so a
    // second concurrent withdrawal would otherwise null an already-nulled
    // signature and write a second audit row claiming it withdrew something.
    const [current] = await tx.select().from(patientReportsTable).where(eq(patientReportsTable.id, id)).limit(1);
    if (!current) throw new AmendError(404, "report_not_found");
    if (!isSignedArtifact(current)) throw new AmendError(409, "not_signed");

    const [updated] = await tx.update(patientReportsTable).set({
      signedByName: null,
      signedAt: null,
      signatureId: null,
      status: "draft",
    }).where(eq(patientReportsTable.id, id)).returning();

    // A report that no longer carries a signature must not keep a draft pinned
    // to it as final. `assertDraftWritable` refuses on `draft.finalReportId`
    // (radiologyIdentity.ts:704) and the workspace posts that draft id on every
    // autosave (`id: draftId ?? undefined`, useDraftPersistence.ts:555), so with
    // the stamp left in place the study came back to REPORT_IN_PROGRESS while
    // every save still answered "This draft has already been finalized and
    // cannot be overwritten." — a refusal that names no way out, on the route
    // whose entire purpose is to open one. The same stale pointer keeps
    // imageRefsLocked (radiologyIdentity.ts:764) holding the image picker shut
    // for an unsigned report.
    //
    // Cleared for every draft that points here, before the worklist lookup, so
    // a report with no bound worklist row is unlocked too. Re-signing re-stamps
    // it: both finalize paths write final_report_id on the draft they promote
    // (:1310 structured, :2543 bound-worklist).
    await tx
      .update(radiologyReportDraftsTable)
      .set({ finalReportId: null })
      .where(eq(radiologyReportDraftsTable.finalReportId, id));

    // Two artefacts are keyed on this report id and describe the signature that
    // just stopped existing, and the corrected report reuses this same row:
    //
    // • the frozen presentation. `freezeReportPresentation` is
    //   onConflictDoNothing over a unique report_id — "a second sign event never
    //   rewrites the first" — and the renderer prefers the freeze for the identity,
    //   the template and the signer-display flags. Left in place, a radiologist
    //   who withdraws precisely because the printed name/age/accession was wrong
    //   would sign the correction and still print the withdrawn signing's
    //   demographics. A draft has no signed identity to freeze, so it is removed
    //   and the next sign captures the corrected one.
    //
    // • the PACS archive revision. The ordinary-retry guard refuses a second
    //   upload whenever a `success` row exists for this report id
    //   (pacsArchive.ts:585-636), so re-finalizing would answer "Already archived
    //   in PACS; no second copy uploaded" while Orthanc kept serving the withdrawn
    //   PDF against the corrected text. `superseded` is the status that sweep
    //   already writes for a revision a newer one replaced; from there the next
    //   finalize uploads and records the corrected document under this row.
    await tx
      .delete(radiologyReportPresentationFreezeTable)
      .where(eq(radiologyReportPresentationFreezeTable.reportId, id));
    await tx
      .update(radiologyPacsArchiveRevisionsTable)
      .set({ status: "superseded" })
      .where(and(
        eq(radiologyPacsArchiveRevisionsTable.reportId, id),
        eq(radiologyPacsArchiveRevisionsTable.status, "success"),
      ));

    // The worklist row finalize bound this report to, looked up by reportId
    // because that pointer — not the report's studyId column — is what
    // assertDraftWritable and the idempotent-create short-circuit read.
    const [wl] = await tx
      .select({
        id: radiologyWorklistTable.id,
        status: radiologyWorklistTable.status,
        deliveryStatus: radiologyWorklistTable.deliveryStatus,
      })
      .from(radiologyWorklistTable)
      .where(eq(radiologyWorklistTable.reportId, id))
      .limit(1);

    if (!wl) return { row: updated, worklist: null };
    if (wl.status === "DELIVERED") {
      throw new AmendError(409, "already_delivered", "This study is marked delivered, so its report cannot be un-signed.");
    }

    await tx
      .update(radiologyWorklistTable)
      .set({
        status: "REPORT_IN_PROGRESS",
        reportId: null,
        // Cleared with it: canonical finalize sets READY_TO_SEND, and leaving it
        // would advertise an unsigned report as ready to hand to the patient.
        deliveryStatus: null,
        updatedAt: new Date(),
      })
      .where(eq(radiologyWorklistTable.id, wl.id));

    return {
      row: updated,
      worklist: { id: wl.id, statusFrom: wl.status, deliveryStatusFrom: wl.deliveryStatus },
    };
  }).catch((err: unknown) => {
    if (err instanceof AmendError) return { refused: err };
    throw err;
  });
  if ("refused" in outcome) {
    res.status(outcome.refused.httpStatus).json({ error: outcome.refused.code, detail: outcome.refused.detail ?? null });
    return;
  }
  const { row, worklist } = outcome;

  // The corrected report that follows a withdrawal reuses THIS row (the create
  // path's `reuseDraftRow`), so the text that was signed is about to be replaced.
  // `audit_logs` is append-only and hash-chained, and `old_value` is its
  // documented "snapshot of previous state" column, so the signed version is
  // copied there now — before anything overwrites it. The byte count and digest
  // recorded beside it make this writer's own 64KB truncation detectable rather
  // than silent.
  const signedContent = JSON.stringify({
    title: row.title ?? null,
    body: row.body ?? null,
    impression: row.impression ?? null,
    parameters: row.parameters ?? null,
  });

  await auditLifecycleEvent(
    "signature_withdrawn",
    { userId: session?.subjectId, userName: session?.subjectName, role: session?.role },
    String(id),
    {
      reportId: id,
      reason,
      withdrawn,
      outcome: "withdrawn",
      reopenedWorklist: worklist,
      signedContentBytes: Buffer.byteLength(signedContent),
      signedContentSha256: crypto.createHash("sha256").update(signedContent).digest("hex"),
    },
    reason,
    signedContent,
  );
  res.json(row);
});

// ────────────────────────────────────────────────────────────────────────────
// Print HTML — full A4 letterhead view (also serves as the PDF source)
// ────────────────────────────────────────────────────────────────────────────
function escapeHtml(s: string | null | undefined): string {
  if (s == null) return "";
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

type Param = { name: string; result?: string; value?: string; unit?: string; refRange?: string; flag?: string };

// ── Ticket D8 — version-aware artifact builder ───────────────────────────────
// Every server-rendered delivery surface (print, PDF, public-token PDF, email
// share, PACS archive) flows through here. Resolution to the LATEST signed
// version is the default (flag-gated via effectiveResolveMode); explicit
// historical access renders the exact requested row WITH a superseded
// watermark. Read-only with respect to report rows.

export interface ReportArtifactOptions {
  autoPrint?: boolean;
  useUpdatedStyle?: boolean;
  /** Diagnostic label for Phase 7 logging: print|pdf|public_pdf|email|pacs. */
  surface?: string;
  /** Explicit resolve mode; undefined → flag-gated default. */
  versionMode?: ResolveMode;
  /** Patient-facing surfaces pass ["verified","delivered"] so "latest" never
   *  resolves to a version that surface is not allowed to deliver. */
  deliverableStatuses?: string[];
  /** R1.1/R1.2 — presentation template override "key" or "key@version"
   *  (staff print/PDF only). When absent, precedence applies: frozen signed
   *  identity → copy-type active selection → standard active → care-classic. */
  templateId?: string;
  /** R1.2 — copy type demanded by the surface (public delivery → patient). */
  copyType?: CopyType;
  /**
   * Per-report typography nudge from the Print Preview control. Relative to the
   * clinic's Style settings, never persisted, and IGNORED for a signed report:
   * the artifact a signature attests prints as it was signed.
   */
  format?: ReportFormatNudge | null;
}

export interface ReportArtifact {
  html: string;
  version: ResolvedReportVersion;
}

export async function buildReportArtifact(
  reportId: number,
  opts: ReportArtifactOptions = {},
): Promise<ReportArtifact | null> {
  const mode = await effectiveResolveMode(opts.versionMode);
  const version = await resolveReportVersion(reportId, {
    mode,
    includeChain: true,
    deliverableStatuses: opts.deliverableStatuses,
  });
  if (!version) return null;
  logVersionResolution(opts.surface ?? "artifact", version);
  const html = await renderReportVersionHtml(version.resolvedReportId, opts.autoPrint === true, opts.useUpdatedStyle, version, opts.templateId, opts.copyType, opts.format);
  if (html == null) return null;
  return { html, version };
}

// R1.2 Phase 3 — record the presentation template a report was SIGNED
// under, and the patient/study identity it was signed WITH.
//
// PR-1 (F1) changed what this function DOES ON FAILURE. It used to be
// best-effort: every statement sat inside `try { … } catch { /* the freeze-less
// report falls back to the active selection */ }`, so a report could be signed
// with no freeze at all and go on rendering from live configuration — which
// means a later template publish, style edit or registration correction silently
// rewrote a document that already attests something. The owner's ruling of
// 2026-11-06 is the opposite: a signature is only worth what the document behind
// it can be reproduced as, so an unreproducible report must not be signed.
//
// Two things made that unenforceable before this rewrite:
//   - resolution never failed. `resolveTemplateRecordForRender` ends at
//     `seedByKey(DEFAULT_TEMPLATE_KEY)` and the version lookups fall back to the
//     code seed, so a freeze could record a template the clinic never published.
//     Therefore this calls `resolvePublishedTemplateForSigning`, which requires a
//     database-resident PUBLISHED version and answers `ok:false` instead of a
//     seed. Print keeps its never-throw resolution — a template fault must never
//     become a blank page; it becomes a refused signature.
//   - the swallow, above.
//
// What must be true to sign (each refusal names its own fix and writes nothing):
//   1. a published, versioned presentation template in the database;
//   2. a frozen patient identity with a name — an unnamed signed document is not
//      the document anyone signed. `captureReportIdentity` never returns null, so
//      the meaningful test is its content, not its presence.
//
// The institutional style row is captured, never required. `signerDisplayFromStyle`
// answers all-on when there is no style row (every signer line shows) and
// resolveInstitutionalStyle answers null by design for every non-radiology report
// type, so a missing style is a display preference — refusing over it would stop
// an unconfigured installation signing at all.
//
// Tolerated, deliberately: the demography-override fold below. Its own failure
// leaves the captured identity frozen and simply un-corrected, which is a
// narrower defect than refusing a clinically final report over a bookkeeping
// read — so it warns instead of blocking.
//
// `certifyOnly` is the read-only half of the same predicate, used by
// GET /:id/signing-readiness: every check runs, nothing is inserted. One
// predicate for both the probe and the door is what keeps a probe that says
// "ready" from being contradicted a second later by the signature itself.
/** PR-1 (F1) requirement 4 — the question that must be answered BEFORE a signing
 *  door runs its own document checks: is the presentation this signature would pin
 *  itself to actually published, in the database, at a version that still exists?
 *
 *  It deliberately answers ONLY that. Who signed, and whether this particular
 *  report may be signed or amended at all, stay with each door's existing rules,
 *  whose status codes (404 report_not_found, 409 already_amended,
 *  not_a_signed_structured_report) clients and the audit register already depend
 *  on. Folding those into the certificate renumbered them — measured in
 *  patient-reports.d7.test.ts — which is how this helper stays separate from
 *  `freezeSignedReportPresentation`. */
async function assertPresentationReproducible(): Promise<TemplateVersionRecord> {
  const published = await resolvePublishedTemplateForSigning({ copyType: "standard" });
  if (!published.ok) throw new SignedPresentationCertificateError(published.templateKey);
  return published.record;
}

/** The whole certificate, in one predicate: the presentation is published AND
 *  the document can say whose it is.
 *
 *  Both signing doors and both readiness probes ask THIS function, which is the
 *  only reason a probe can promise "ready" and be honoured a second later by the
 *  signature. A second, slightly cheaper predicate would be the defect: the
 *  radiologist's screen would say one thing and the door another.
 *
 *  The target is the report-row shape (`{type, studyId, patientId}`), not a
 *  report id, because the pre-finalize probe has no row yet — it asks about the
 *  document the workspace is about to create. */
async function certifyPresentationCertificate(
  report: ReportIdentityTarget | undefined,
): Promise<{ record: TemplateVersionRecord; identity: FrozenReportIdentity }> {
  const record = await assertPresentationReproducible();
  if (!report) throw new SignedPresentationCertificateError(null, "identity");
  // The identity half. Without it the renderer falls back to the LIVE
  // registration master, so correcting a name or a date of birth after signing
  // silently rewrites a document that is already signed and possibly already
  // delivered — and re-printing it years later re-derives the age from today.
  const identity = await captureReportIdentity(report);
  if (!identity?.patientName?.trim()) {
    throw new SignedPresentationCertificateError(record.templateKey, "identity");
  }
  return { record, identity };
}

export async function freezeSignedReportPresentation(
  reportId: number,
  executor?: ReportsTx,
  opts?: { certifyOnly?: boolean; format?: ReportFormatNudge | null },
): Promise<TemplateVersionRecord> {
  // Freeze the STANDARD (clinical) identity WITH its full definition, so the
  // finalized report re-renders exactly even if the version row is later lost.
  // The read rides the caller's transaction when there is one, so the certificate
  // and the signature see the same row at the same instant.
  const [report] = await (executor ?? db)
    .select({
      type: patientReportsTable.type,
      studyId: patientReportsTable.studyId,
      patientId: patientReportsTable.patientId,
      status: patientReportsTable.status,
      stylePresetUsed: patientReportsTable.stylePresetUsed,
      signatureId: patientReportsTable.signatureId,
    })
    .from(patientReportsTable)
    .where(eq(patientReportsTable.id, reportId))
    .limit(1);
  const { record, identity } = await certifyPresentationCertificate(report);

  // PR #1171 — the corrections the radiologist typed into the Demography
  // card ride the promoted draft's envelope; without this fold the frozen
  // half re-derived from the registration master and the signed report
  // printed the uncorrected values the preview had just shown corrected.
  let frozenIdentity = identity;
  try {
    frozenIdentity = applyDemographyOverridesToIdentity(
      identity,
      await loadDemographyOverridesForSignedReport({
        id: reportId,
        studyId: report.studyId,
      }),
    );
  } catch (err) {
    // Loud, because "silent" is what this file's whole history was.
    console.warn("[patient-reports] demography overrides not folded", {
      reportId,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // The six signer display flags, as the style resolution would have decided them
  // at this instant: without them a later style edit used to remove a signer's
  // name, registration number or timestamp from a document that already attests
  // them. Captured, not required — see the note above.
  const style = await resolveInstitutionalStyle(report);
  if (opts?.certifyOnly) return record;
  // Which sheet the signer prints on, as their own preference row had it at this
  // instant. Without it the signed document ignored the Header switch entirely:
  // a radiologist working on the pre-printed pad proofed a page whose top band
  // was deliberately empty, pressed Sign, and every reprint after that printed
  // the clinic's wordmark and address into the band the pad already carries.
  await freezeReportPresentation(
    reportId, record, frozenIdentity, captureSignerDisplay(style), opts?.format ?? null,
    await captureLetterpadHeaderForSigning(report.signatureId),
    executor,
  );
  return record;
}

/** Pre-D8 surface kept verbatim for existing callers: default version policy,
 *  html-only result. */
export async function buildReportHtml(reportId: number, autoPrint: boolean, useUpdatedStyle?: boolean): Promise<string | null> {
  const artifact = await buildReportArtifact(reportId, { autoPrint, useUpdatedStyle });
  return artifact ? artifact.html : null;
}

/** D8 Phase 4 — the visual safeguards. A superseded row NEVER renders without
 *  the banner + diagonal watermark; the latest amendment announces itself with
 *  version number and reason; a corrupt chain surfaces an integrity warning.
 *  Pure string building — no queries, no writes. */
function versionSafeguardHtml(version: ResolvedReportVersion): { banner: string; watermark: string } {
  const parts: string[] = [];
  let watermark = "";
  if (version.warnings.length > 0) {
    parts.push(`<div class="version-warning">⚠ AMENDMENT HISTORY WARNING — the amendment chain for this report could not be verified (${escapeHtml(version.warnings[0])}). Showing the exact requested version.</div>`);
  }
  if (version.resolvedSuperseded) {
    const superseding = version.chain?.find((c) => c.sequenceNumber === version.sequenceNumber + 1) ?? null;
    const supersedingInfo = superseding
      ? `<br/>Amended${superseding.amendedAt ? ` on ${new Date(superseding.amendedAt).toLocaleString("en-IN")}` : ""}${superseding.amendedByName ? ` by ${escapeHtml(superseding.amendedByName)}` : ""}${superseding.reason ? ` — Reason: ${escapeHtml(superseding.reason)}` : ""}`
      : "";
    parts.push(`<div class="superseded-banner">SUPERSEDED — A NEWER SIGNED AMENDMENT EXISTS<br/>This document is Version ${version.sequenceNumber} of ${version.totalVersions} and must not be used for clinical decisions. Latest version: ${escapeHtml(version.latestReport?.reportNumber ?? `#${version.latestReportId}`)}.${supersedingInfo}</div>`);
    watermark = `<div class="superseded-watermark" aria-hidden="true">SUPERSEDED</div>`;
  } else if (version.sequenceNumber > 1) {
    parts.push(`<div class="amended-banner">AMENDED REPORT — Version ${version.sequenceNumber} of ${version.totalVersions}${version.amendmentReason ? ` • Reason: ${escapeHtml(version.amendmentReason)}` : ""}<br/>This version supersedes all earlier versions. Previous versions remain on file.</div>`);
  }
  return { banner: parts.join("\n      "), watermark };
}

/** The built-in presets a signed report names in `style_preset_used` when the live
 *  style row no longer carries that name. Values are exactly as they were inline in
 *  the renderer — this is a move, not a change. */
const REPORT_STYLE_PRESETS: Record<string, any> = {
  "Care Diagnostics Default": {
    ...DEFAULT_INSTITUTIONAL_STYLE,
    presetName: "Care Diagnostics Default",
  },
  "Compact Radiology": {
    ...DEFAULT_INSTITUTIONAL_STYLE,
    presetName: "Compact Radiology",
    sectionOrder: "Technique,Findings,Impression",
    showClinicalHistory: false, showComparison: false, showRecommendation: true, showCriticalCommunication: true, showMeasurements: false,
    headingStyle: "bold", subheadingStyle: "bold", abnormalEmphasis: "bold_both", spacing: "compact", lineGap: "compact",
    printLayout: "half_page", margins: "narrow", fontSize: "small",
    logoPosition: "left", signaturePosition: "right", imagePlacement: "inline", studyTitleStyle: "plain",
    showRadiologistName: true, showDegree: true, showRegNumber: false, showDigitalSignature: true, showTimestamp: false, showQrVerification: false,
  },
  "Formal Letterpad": {
    ...DEFAULT_INSTITUTIONAL_STYLE,
    presetName: "Formal Letterpad",
    headingStyle: "bold_underlined", subheadingStyle: "underlined", abnormalEmphasis: "bold_impression",
    spacing: "comfortable", lineGap: "comfortable", studyTitleStyle: "underlined",
    logoPosition: "left", signaturePosition: "right", imagePlacement: "inline",
  },
  "Plain A4": {
    ...DEFAULT_INSTITUTIONAL_STYLE,
    presetName: "Plain A4",
    headingStyle: "plain", subheadingStyle: "plain", abnormalEmphasis: "none",
    printLayout: "a4_plain", studyTitleStyle: "plain",
  },
};

/**
 * The clinic's report style as it stands RIGHT NOW.
 *
 * Extracted unchanged from the renderer so the signing event can capture the same
 * object the renderer would have used at that instant — otherwise the frozen signer
 * flags would describe a style resolution that never produced the document.
 *
 * Note the asymmetry it preserves: a draft or pending row follows the live style row
 * whatever preset it names, while a signed row only follows the live row while that
 * row still carries the preset the report was made with; once the clinic renames or
 * replaces its style, a signed row falls back to the named built-in preset. That
 * fallback is exactly how a live edit used to leak into an already-signed document,
 * which is why the six signer flags are frozen instead (see `reportStudyIdentity`).
 */
async function resolveInstitutionalStyle(
  row: { type?: string | null; status?: string | null; stylePresetUsed?: string | null },
  useUpdatedStyle?: boolean,
): Promise<any> {
  if (row.type !== "radiology") return null;
  try {
    if (useUpdatedStyle || row.status === "draft" || row.status === "pending_verification") {
      const [active] = await db.select().from(radiologyInstitutionalStylesTable).limit(1);
      return active ?? null;
    }
    if (!row.stylePresetUsed) return null;
    const [active] = await db.select().from(radiologyInstitutionalStylesTable).limit(1);
    if (active && active.presetName === row.stylePresetUsed) return active;
    const matched = REPORT_STYLE_PRESETS[row.stylePresetUsed];
    return matched ?? null;
  } catch {
    return null;
  }
}

async function renderReportVersionHtml(reportId: number, autoPrint: boolean, useUpdatedStyle?: boolean, version?: ResolvedReportVersion, templateId?: string, copyType?: CopyType, format?: ReportFormatNudge | null): Promise<string | null> {
  const [row] = await db
    .select({
      r: patientReportsTable,
      patientFirstName: patientsTable.firstName,
      patientLastName: patientsTable.lastName,
      patientCode: patientsTable.patientId,
      patientGender: patientsTable.gender,
      patientDob: patientsTable.dateOfBirth,
      patientAgeValue: patientsTable.ageValue,
      patientAgeUnit: patientsTable.ageUnit,
      testName: testsTable.name,
      testCode: testsTable.code,
    })
    .from(patientReportsTable)
    .leftJoin(patientsTable, eq(patientReportsTable.patientId, patientsTable.id))
    .leftJoin(testsTable, eq(patientReportsTable.testId, testsTable.id))
    .where(eq(patientReportsTable.id, reportId));
  if (!row) return null;
  const r = row.r;

  // Ticket D6 — flag-gated display cutover for every server-rendered surface
  // that flows through this builder (print, PDF, public/WhatsApp PDF, email
  // share, PACS archive). Local variable only; the row/DB are never written.
  const structuredRead = await applyStructuredRead(r);
  const displayBody = structuredRead ? structuredRead.body : r.body;

  const [clinic] = await db.select().from(clinicSettingsTable).limit(1);

  // ── The identity this document names ──────────────────────────────────────
  // A signed report renders from the identity captured when it was signed, held
  // in the existing `radiology_report_presentation_freeze` snapshot. Reports
  // signed before that capture existed have no frozen half and fall back to live
  // resolution — the same documented fallback the template snapshot uses.
  //
  // The live half is NOT a bare join either. `patient_reports.study_id` holds a
  // `radiology_worklist.id` on the finalize path and a `radiology_studies.id` on
  // older rows, and those two serials collide, so the loader resolves both shapes
  // and refuses any row whose `patient_id` is not this report's patient. When
  // nothing is verified the field stays empty and its row is omitted — an
  // "Accession:" label with nothing after it would itself be a claim, and so
  // would a study date taken from another patient's scan.
  const [frozenPresentation, liveIdentity] = await Promise.all([
    getReportPresentationFreeze(r.id).catch(() => null),
    loadReportIdentityForRender(
      { type: r.type, studyId: r.studyId, patientId: r.patientId },
      patientFactsFromMaster({
        firstName: row.patientFirstName,
        lastName: row.patientLastName,
        uhid: row.patientCode,
        gender: row.patientGender,
        dateOfBirth: row.patientDob,
        ageValue: row.patientAgeValue,
        ageUnit: row.patientAgeUnit,
      }),
    ),
  ]);
  const identity = effectiveReportIdentity(frozenPresentation?.identity ?? null, liveIdentity);

  // Load institutional style if radiology report
  const instStyle = await resolveInstitutionalStyle(r, useUpdatedStyle);

  // Which parts of the signer block print. A report that was signed after this
  // capture existed shows what it showed at the signing event; a draft, and a
  // report signed before the capture, follow the clinic's style row as it is today.
  const { flags: signerFlags } = effectiveSignerDisplay(
    frozenPresentation?.signerDisplay ?? null,
    signerDisplayFromStyle(instStyle),
  );
  const {
    showRadiologistName, showDegree, showRegNumber,
    showDigitalSignature, showTimestamp, showQrVerification,
  } = signerFlags;

  // A preview typography nudge is a request-scoped choice, and a signed report
  // has already answered that question: it was authorized at a size. That size is
  // the ± steps the radiologist had the steppers on when they pressed Sign, frozen
  // in the same snapshot as the template, the identity and the signer flags, and it
  // is what every reprint of the signed document must show — which is the whole
  // reason a draft that fits one page no longer prints as two. A nudge arriving on
  // a later request is a request to re-typeset a document that has already been
  // attested, so it is dropped rather than applied and disclosed; two different
  // PDFs of one signed document is the defect this path exists to prevent.
  // `isSignedArtifact` is the same three-witness test every other signed-report
  // guard in this repo uses, and the freeze row is checked beside it because that
  // read is best-effort (`.catch(() => null)`): direct evidence of a signing event
  // counts even when the row's own columns are mid-migration.
  const formatNudge = effectiveFormatNudge({
    frozenFormat: frozenPresentation?.format ?? null,
    isSigned: !!frozenPresentation || isSignedArtifact(r),
    liveFormat: format,
  });
  const sigPrimary = r.signatureId ? (await db.select().from(signaturesTable).where(eq(signaturesTable.id, r.signatureId)))[0] : null;
  const sigVerifier = r.verifiedBySignatureId ? (await db.select().from(signaturesTable).where(eq(signaturesTable.id, r.verifiedBySignatureId)))[0] : null;

  const patientName = identity.patientName;

  // R1.1 — parameters, stamp, banners and signatures are now MODELED and the
  // shared presentation layer renders them (one pipeline, no duplicated HTML).
  let parameterRows: ReportParameterRow[] = [];
  if (r.parameters) {
    try {
      const arr = JSON.parse(r.parameters) as Param[];
      if (Array.isArray(arr)) {
        parameterRows = arr.map((p) => {
          const flag = String(p.flag ?? "normal").toLowerCase().replace(/[^a-z0-9-]/g, "");
          return {
            name: p.name,
            result: String(p.result ?? p.value ?? ""),
            unit: p.unit ?? "",
            refRange: p.refRange ?? "",
            flag: flag === "normal" ? "" : flag,
          };
        });
      }
    } catch { /* ignore parse errors */ }
  }

  const authority = reportAuthority(r);
  const stamp: ReportDocumentModel["stamp"] = authority.stamp;

  function sigModel(sig: typeof sigPrimary, fallbackName: string | null, label: string, when: Date | null): ReportSignatureModel | null {
    if (!sig && !fallbackName) return null;
    return {
      imageDataUrl: showDigitalSignature ? sig?.imageDataUrl ?? null : null,
      name: showRadiologistName ? (sig?.name ?? fallbackName ?? "") : "",
      qualification: showDegree ? sig?.qualification ?? null : null,
      role: sig?.role ?? null,
      registrationNo: showRegNumber ? sig?.registrationNo ?? null : null,
      label,
      whenLabel: when && showTimestamp ? ` ${new Date(when).toLocaleString("en-IN")}` : "",
    };
  }

  // Style chrome is built after template resolution so CARE letter-pad
  // templates skip the square-logo dropdown / Style header overrides.

  // D8 — visual safeguards for the served version (empty strings when the
  // report has no amendment chain). Semantics are FROZEN — the fragments pass
  // through the presentation layer unchanged.
  const safeguards = version ? versionSafeguardHtml(version) : { banner: "", watermark: "" };

  // R1.1 / Phase 1 — prefer frozen viewport key images; legacy Orthanc only
  // when no includeInReport frozen rows exist. Missing frozen files never
  // silently fall back to live PACS pixels.
  let keyImages: ReportKeyImageModel[] = [];
  let frozenIntegrityExtra = "";
  if (r.type === "radiology") {
    try {
      const resolved = await resolveReportPrintKeyImagesDetailed([
        version?.rootReportId ?? reportId,
        version?.resolvedReportId ?? reportId,
        reportId,
      ]);
      keyImages = resolved.images;
      if (resolved.source === "frozen" && !resolved.integrityOk) {
        frozenIntegrityExtra = frozenIntegrityBannerHtml(resolved.unavailableFrozenCount);
      }
      // The two paths that never reached a draft answer `images: []` because no
      // lookup happened, not because the study had no pictures. Print that fact.
      if (resolved.draftUnresolved) {
        frozenIntegrityExtra += unresolvedDraftBannerHtml();
      }
    } catch (err) {
      // An exception here used to leave `keyImages` empty and say nothing, which
      // is the same silent imageless print as above.
      keyImages = [];
      frozenIntegrityExtra += unresolvedDraftBannerHtml();
      console.warn("[patient-reports] key image resolution failed", {
        reportId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // R1.4 — a real scannable QR (see generateReportQrDataUrl); null for any
  // report not yet verified/delivered, or when showQrVerification is off —
  // renderReportDocument then emits no QR block at all rather than a stub.
  const qrDataUrl = showQrVerification && r.type === "radiology"
    ? await generateReportQrDataUrl(version?.resolvedReportId ?? reportId, r.status)
    : null;

  // The identity block. Every row carries the stable field key the presentation
  // layer reads, so rewording a label can no longer silently drop a demographic
  // from the printed header. Rows with nothing to say are omitted rather than
  // drawn empty: an "Accession:" or "Study Date:" with no value after it tells a
  // clinician the study has none, which this code is not entitled to claim.
  //
  // The examination date and the report date are DIFFERENT fields and are labelled
  // as such. Radiology used to print `created_at` in the single "Date" row, and
  // `rowByLabel` reads that row back under "study date" OR "date" — so a report
  // written two days after the scan named the wrong day. Non-radiology rows keep
  // their one unkeyed "Date" row exactly as it was: a pathology report has no
  // examination date to distinguish, and relabelling it would change a layout this
  // PR has no reason to touch.
  const study = identity.study;
  const reportDateRow = {
    label: "Report Date",
    value: new Date(r.createdAt).toLocaleDateString("en-IN"),
    ...(isRadiologyReportType(r.type) ? { key: "reportDate" as const } : {}),
  };
  const legacyDateRow = isRadiologyReportType(r.type)
    ? null
    : { label: "Date", value: reportDateRow.value };
  const patientRows: ReportPatientRow[] = [
    { key: "patientName", label: "Patient", value: patientName },
    { key: "uhid", label: "Patient ID", value: identity.uhid || "\u2014" },
    // Placed next to the UHID, the pair the workspace header already prints.
    ...(study.accessionNumber
      ? [{ key: "accessionNumber" as const, label: ACCESSION_ROW_LABEL, value: study.accessionNumber }]
      : []),
    // P1-1/P2-5 — the letterpad STUDY | DOB row. STUDY is the study description
    // this report froze: a radiologist's demography-card correction wins at
    // freeze time (and `identity.studyDescriptionOverridden` on the frozen
    // snapshot is the provenance marker that it was one). DOB is the frozen (or
    // live-fallback) date of birth. Rows appear only when a value exists, so
    // reports without either print exactly the identity block they printed
    // before — and non-radiology reports keep their untouched layout.
    ...(isRadiologyReportType(r.type) && study.studyDescription
      ? [{ key: "studyDescription" as const, label: "Study", value: study.studyDescription }]
      : []),
    ...(identity.dateOfBirth
      ? [{ key: "dateOfBirth" as const, label: "DOB", value: formatReportDateShort(identity.dateOfBirth) || identity.dateOfBirth }]
      : []),
    {
      key: "ageSex",
      label: "Age / Sex",
      value: `${identity.ageAtExamination}${identity.ageAtExamination && identity.sex ? " / " : ""}${identity.sex}`,
    },
    ...(study.studyDate
      ? [{ key: "studyDate" as const, label: "Study Date", value: study.studyDate }]
      : []),
    ...(study.referringDoctor
      ? [{ key: "referringDoctor" as const, label: "Referring Doctor", value: study.referringDoctor }]
      : []),
    ...(legacyDateRow ? [legacyDateRow] : [reportDateRow]),
    { key: "testName", label: "Test", value: row.testName ?? "\u2014" },
    { label: "Test Code", value: row.testCode ?? "\u2014" },
    { label: "Type", value: r.type.toUpperCase() },
    { label: "Status", value: authority.statusLabel },
  ];

  const model: ReportDocumentModel = {
    reportNumber: r.reportNumber,
    studyTitle: r.title,
    typeLabel: r.type.toUpperCase(),
    statusLabel: authority.statusLabel,
    clinic: {
      name: clinic?.name ?? "Care Diagnostics",
      tagline: clinic?.tagline ?? "",
      address: clinic?.address ?? "",
      phone: clinic?.phone ?? "",
      email: clinic?.email ?? "",
      website: clinic?.website ?? "",
      logoDataUrl: clinic?.logoDataUrl ?? null,
    },
    patientRows,
    safeguardBannerHtml: [safeguards.banner, frozenIntegrityExtra].filter(Boolean).join(""),
    safeguardWatermarkHtml: safeguards.watermark,
    isCritical: r.isCritical,
    criticalNote: r.criticalNote,
    // The .impression highlight box is a summary slot for report types whose
    // body is plain result text. Every radiology body already renders its own
    // Impression section — the workspace, command-center, USG, reporting-studio
    // and D5/D1 structured writers all emit one — and the draft print-preview
    // the radiologist approved sets no box at all. Passing the column here too
    // printed the same impression twice on the signed document, its PDF, the
    // WhatsApp link and the PACS archive. The column itself is untouched.
    impression: r.type === "radiology" ? null : r.impression,
    parameters: parameterRows,
    // Radiology bodies are trusted HTML from the frozen render pipeline;
    // everything else is escaped plain text (unchanged behavior).
    ...(r.type === "radiology" ? { bodyHtml: displayBody ?? "" } : { bodyText: displayBody ?? "" }),
    keyImages,
    stamp,
    signatures: [
      sigModel(sigPrimary, r.signedByName, "Signed:", r.signedAt as Date | null),
      sigModel(sigVerifier, r.verifiedByName, "Verified:", r.verifiedAt as Date | null),
    ].filter((s): s is ReportSignatureModel => s != null),
    // The two blocks above come from `signatureId` / `verifiedBySignatureId` on
    // this row, which is where the identity of a printed report belongs. When
    // neither is filled there is no name to print, and the renderer must be told
    // that loudly: its letter-pad fallback otherwise substitutes the layout
    // chrome's own configured radiologist under the label "Signed:", so a
    // finalize that saved the row but could not sign it — or a signature that has
    // since been withdrawn — prints an authorization nobody gave.
    signerUnsigned: !isSignedArtifact(r),
    showQrPlaceholder: showQrVerification && r.type === "radiology",
    qrDataUrl,
    footerNote: clinic?.footerNote ?? "",
    // R1.4 — a signed/verified/delivered report is a fixed historical
    // document: its footer should show WHEN IT WAS ISSUED, not the instant
    // of this particular render. Previously this was new Date() on every
    // single call, so re-printing or re-downloading the exact same signed
    // report minutes apart produced different bytes and a different visible
    // timestamp each time. Drafts/pending reports (still actively being
    // worked on, no stable issue time yet) keep showing the render instant.
    generatedAtLabel: (
      (r.status === "verified" || r.status === "delivered")
        ? (r.verifiedAt as Date | null) ?? (r.signedAt as Date | null) ?? (r.createdAt as Date | null)
        : null
    )?.toLocaleString("en-IN") ?? new Date().toLocaleString("en-IN"),
    autoPrint,
  };

  // R1.2 — deterministic template resolution: explicit staff override →
  // frozen signed identity of THIS revision → copy-type active selection →
  // standard active selection → care-classic. Never throws; a resolution
  // problem can never stop a report from printing.
  const baseTemplate = await resolveTemplateForRender({ explicit: templateId, reportId, copyType });
  // The paper is part of what was signed, like the size and the signer flags.
  // The Header switch is a property of the sheet in the printer, and the
  // radiologist set it before they proofed the page; pressing Sign used to throw
  // it away, so a report previewed on the pad's blank window printed the clinic's
  // own address on top of the pad's every time it was reprinted. Read from the
  // freeze, never from whoever is holding the print button now.
  const template = withLetterpadHeader(
    applyInstitutionalTemplateOverrides(baseTemplate, instStyle),
    frozenPresentation?.letterpadHeader ?? null,
  );

  let customStyles = "";
  try {
    const scaleRows = await db.select({ key: pacsSettingsTable.key, value: pacsSettingsTable.value })
      .from(pacsSettingsTable)
      .where(and(
        inArray(pacsSettingsTable.key, [REPORT_HEADER_SCALE_KEY, REPORT_LOGO_SCALE_KEY, REPORT_FOOTER_SCALE_KEY]),
        eq(pacsSettingsTable.category, "report"),
      ));
    const scaleVal = (k: string) => scaleRows.find((row) => row.key === k)?.value;
    customStyles += buildReportSurfaceCss(template, instStyle, {
      headerScale: scaleVal(REPORT_HEADER_SCALE_KEY),
      logoScale: scaleVal(REPORT_LOGO_SCALE_KEY),
      footerScale: scaleVal(REPORT_FOOTER_SCALE_KEY),
    }, formatNudge);
  } catch {
    customStyles += buildReportSurfaceCss(template, instStyle, undefined, formatNudge);
  }

  return renderReportDocument(model, template, { customCss: customStyles });
}

// D8 — print/PDF default to the LATEST signed version (flag-gated); explicit
// ?version=specific|root keeps exact historical access, rendered WITH the
// superseded banner + watermark. Delivery side effects (share log, delivered
// stamp, audit) always target the row actually served.
function explicitTemplateParam(req: Request): string | undefined {
  const t = typeof req.query.template === "string" ? req.query.template.trim() : "";
  return parseExplicitTemplateParam(t) ? t : undefined;
}

function explicitVersionParam(req: Request): ResolveMode | undefined {
  const v = typeof req.query.version === "string" ? req.query.version.toLowerCase() : "";
  return v === "latest" || v === "specific" || v === "root" ? v : undefined;
}

patientReportsRouter.get("/:id/print", async (req, res) => {
  const id = Number(req.params.id);
  const useUpdatedStyle = req.query.useUpdatedStyle === "true";
  // R1.1 — ?preview=true renders the SAME artifact for on-screen preview
  // WITHOUT delivery bookkeeping (no share log, no delivered stamp, no
  // delivery audit) and without the auto-print script. Presentation only.
  const previewOnly = req.query.preview === "true";
  // The page-count door. The panel asks the SAME URL it just painted, so the
  // number below is of the document on screen — not of a second copy assembled
  // here with its own choices about size and images.
  //
  // Refused BEFORE the artifact is built unless this is a preview: a count is a
  // question, and a caller that asks it of the real print door would otherwise
  // get JSON back from a request that was supposed to print, share and mark the
  // report delivered. Saying so is the only honest answer there is.
  const pageCountAsked = req.query.pageCount === "1";
  if (pageCountAsked && !previewOnly) {
    res.status(400).json({
      error: "A page count never prints, shares or delivers a report. Ask it of the preview (preview=true).",
      code: "PAGE_COUNT_PREVIEW_ONLY",
    });
    return;
  }
  const artifact = await buildReportArtifact(id, {
    autoPrint: !previewOnly, useUpdatedStyle, surface: previewOnly ? "print_preview" : "print", versionMode: explicitVersionParam(req),
    templateId: explicitTemplateParam(req),
    format: parseReportFormatNudge(req.query),
  });
  if (!artifact) {
    res.status(404).send("Report not found");
    return;
  }
  if (pageCountAsked) {
    // Nothing after this point runs: no share row, no delivered stamp, no
    // delivery audit, no auto-print script. The count renders bytes into a
    // browser and throws the bytes away; the report's delivery state is exactly
    // what it was before the question was asked.
    try {
      const { pages, cached } = await renderHtmlPageCount(artifact.html);
      res.setHeader("Cache-Control", "no-store");
      res.json({ pages, cached });
    } catch (err) {
      if (respondPdfRendererUnavailable(res, err)) return;
      if (err instanceof PageCountBusy) {
        res.status(409).json({ error: err.message, code: err.code });
        return;
      }
      throw err;
    }
    return;
  }
  const servedId = artifact.version.resolvedReportId;
  if (!previewOnly) {
    // Log a "print" share entry (best-effort).
    await db.insert(reportSharesTable).values({ reportId: servedId, channel: "print", sharedBy: (req.query.by as string) || null }).catch(() => {});
    // If the served report was verified, mark as delivered on first print.
    await markDeliveredIfVerified(servedId).catch(() => {});
    const session = (req as StaffAuthRequest).staffSession;
    await auditDeliveryResolution("print", artifact.version, { userId: session?.subjectId, userName: session?.subjectName, role: session?.role });
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  // R1.3 — patient data (incl. inlined DICOM key images) is never cacheable.
  res.setHeader("Cache-Control", "no-store");
  setVersionHeaders(res, artifact.version);
  res.send(artifact.html);
});

// PDF endpoint — the same artifact HTML the /print route serves, rendered to
// a real PDF via headless Chromium (see htmlToPdf.ts) rather than sent as
// HTML with a misleading Content-Type.
// E-12 — `?archive=1` converts the rendered PDF to PDF/A-2b via Ghostscript:
// a long-term legal-retention copy with embedded fonts and device-independent
// colour. When the server has no `gs` the door refuses (501) rather than
// serving non-archival bytes under an archival request.
patientReportsRouter.get("/:id/pdf", async (req, res) => {
  const id = Number(req.params.id);
  const useUpdatedStyle = req.query.useUpdatedStyle === "true";
  const archive = req.query.archive === "1";
  const artifact = await buildReportArtifact(id, {
    useUpdatedStyle, surface: "pdf", versionMode: explicitVersionParam(req),
    templateId: explicitTemplateParam(req),
    format: parseReportFormatNudge(req.query),
  });
  if (!artifact) {
    res.status(404).send("Report not found");
    return;
  }
  const servedId = artifact.version.resolvedReportId;
  const session = (req as StaffAuthRequest).staffSession;
  // D4 — bytes first, bookkeeping after. This route used to log the `pdf` share and
  // stamp the report `delivered` BEFORE `renderHtmlToPdf()` ran, so when headless
  // Chromium fails the clinic could record a delivery of a PDF that was never
  // produced, and the caller received an error page while the report read as
  // delivered. Measured 2026-11-25: on the production image it does not merely
  // fail under load — the image ships no browser at all, which is why the
  // refusal below is named instead of left as a 500.
  let pdfBuffer: Buffer;
  try {
    pdfBuffer = await renderHtmlToPdf(artifact.html);
  } catch (err) {
    // A server with no headless Chromium refuses here: after this line the door
    // starts recording shares and deliveries, and none of that is true without
    // bytes in hand.
    if (respondPdfRendererUnavailable(res, err)) return;
    throw err;
  }
  // E-12 — the archival conversion is part of producing the bytes: a 501/502
  // here serves nothing, so (D4 again) no share is logged and nothing is
  // marked delivered. Only a conversion that produced PDF/A bytes counts.
  let servedBytes = pdfBuffer;
  if (archive) {
    const gs = await ghostscriptBin();
    if (!gs) {
      res.status(501).json({
        error: "PDF/A conversion needs Ghostscript, which is not installed on this server. "
          + "Serve the standard PDF instead, or install Ghostscript (gs) to enable archival copies.",
      });
      return;
    }
    const converted = await convertPdfToPdfA(gs, pdfBuffer);
    if (!converted.ok) {
      res.status(502).json({ error: `PDF/A conversion failed: ${converted.message}` });
      return;
    }
    servedBytes = converted.bytes;
  }
  await db.insert(reportSharesTable).values({ reportId: servedId, channel: "pdf", sharedBy: (req.query.by as string) || null }).catch(() => {});
  await markDeliveredIfVerified(servedId).catch(() => {});
  await auditDeliveryResolution("pdf", artifact.version, { userId: session?.subjectId, userName: session?.subjectName, role: session?.role });
  res.setHeader("Content-Type", "application/pdf");
  // R1.3 — patient data (incl. inlined DICOM key images) is never cacheable.
  res.setHeader("Cache-Control", "no-store");
  const baseName = versionedFilename(artifact.version);
  res.setHeader("Content-Disposition", `inline; filename="${archive ? baseName.replace(/\.pdf$/i, "-pdfa.pdf") : baseName}"`);
  setVersionHeaders(res, artifact.version);
  res.send(servedBytes);
});

// PUBLIC tokenized PDF — no staff auth. Looked up by random token, only
// returns reports that are already verified (no drafts leak to patients).
// Tokens are time-limited: requests after publicTokenExpiresAt are rejected.
publicReportsRouter.get("/:token/pdf", async (req, res) => {
  const token = req.params.token;
  if (!token || token.length < 16) { res.status(404).send("Not found"); return; }
  const [row] = await db.select().from(patientReportsTable).where(eq(patientReportsTable.publicToken, token));
  if (!row) { res.status(404).send("Not found"); return; }
  // Reject tokens that have no expiry (legacy pre-migration tokens) or that
  // have passed their expiry. NULL expiry is treated as expired so that any
  // link minted before this expiry system was introduced cannot be replayed.
  if (!row.publicTokenExpiresAt || row.publicTokenExpiresAt < new Date()) {
    res.status(410).send("This link has expired. Please contact the clinic for a new report link."); return;
  }
  if (row.status !== "verified" && row.status !== "delivered" && row.status !== "pending_verification") {
    res.status(403).send("Report not yet finalized"); return;
  }
  const useUpdatedStyle = req.query.useUpdatedStyle === "true";
  // D8 Phase 6 — a token minted for a now-superseded report resolves to the
  // latest signed amendment by default, but ONLY to a version this surface is
  // allowed to deliver (signed/verified/delivered — drafts never leak).
  // If no newer version qualifies yet, the token's own row is served WITH the
  // superseded banner + watermark — never presented as current. Access
  // control is unchanged: the token was validated against its row above, no
  // new token is minted, no internal ids appear in the URL, and there is no
  // patient-controllable version parameter.
  const artifact = await buildReportArtifact(row.id, {
    useUpdatedStyle, surface: "public_pdf",
    deliverableStatuses: ["pending_verification", "verified", "delivered"],
    copyType: "patient",
  });
  if (!artifact) { res.status(404).send("Not found"); return; }
  const servedId = artifact.version.resolvedReportId;
  // D4 — same order as the staff route above: a patient link that produced no PDF
  // bytes is not a delivery, and must not leave a `sent` share or a `delivered`
  // report behind.
  let pdfBuffer: Buffer;
  try {
    pdfBuffer = await renderHtmlToPdf(artifact.html);
  } catch (err) {
    if (respondPdfRendererUnavailable(res, err)) return;
    throw err;
  }
  await db.insert(reportSharesTable).values({
    reportId: servedId, channel: "pdf", recipient: "public-link",
    sharedBy: "patient-link", status: "sent",
  }).catch(() => undefined);
  await markDeliveredIfVerified(servedId).catch(() => undefined);
  await auditDeliveryResolution("public_pdf", artifact.version, { userName: "patient-link", role: "public" }, { tokenReportId: row.id });
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Disposition", `inline; filename="${versionedFilename(artifact.version)}"`);
  setVersionHeaders(res, artifact.version);
  res.send(pdfBuffer);
});

async function markDeliveredIfVerified(id: number) {
  const [row] = await db.select().from(patientReportsTable).where(eq(patientReportsTable.id, id));
  if (!row) return;
  if (row.status === "verified") {
    await db.update(patientReportsTable).set({ status: "delivered", deliveredAt: new Date() }).where(eq(patientReportsTable.id, id));
  } else if (row.status === "delivered" && !row.deliveredAt) {
    await db.update(patientReportsTable).set({ deliveredAt: new Date() }).where(eq(patientReportsTable.id, id));
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Share — WhatsApp / Email
// ────────────────────────────────────────────────────────────────────────────
function reportStaffPdfUrl(req: Request, reportId: number): string {
  const proto = req.headers["x-forwarded-proto"] || req.protocol || "https";
  const host = req.headers["x-forwarded-host"] || req.headers.host || "";
  return `${proto}://${host}/api/patient-reports/${reportId}/pdf`;
}

/** Patient-openable PDF URL (public token). Falls back to staff URL only if mint fails. */
async function reportPatientPdfUrl(req: Request, reportId: number): Promise<string> {
  const token = await ensurePublicToken(reportId);
  const proto = req.headers["x-forwarded-proto"] || req.protocol || "https";
  const host = req.headers["x-forwarded-host"] || req.headers.host || "";
  if (token) return `${proto}://${host}/api/p/r/${token}/pdf`;
  return reportStaffPdfUrl(req, reportId);
}

patientReportsRouter.post("/:id/share", async (req, res) => {
  const requestedId = Number(req.params.id);
  const b = (req.body ?? {}) as Record<string, unknown>;
  const channel = String(b.channel ?? "").toLowerCase();
  if (!["whatsapp", "email", "pdf", "print"].includes(channel)) {
    res.status(400).json({ error: "channel must be whatsapp|email|pdf|print" });
    return;
  }

  // D8 — sharing targets the LATEST deliverable version by default
  // (flag-gated; never resolves to a draft). The share log, delivery stamp,
  // WhatsApp link, and email HTML all reference the row actually shared.
  const shareVersion = await resolveReportVersion(requestedId, {
    mode: await effectiveResolveMode(undefined),
    // Signed reports (pending countersign) are deliverable via WhatsApp from
    // the reporting workspace — drafts still never resolve.
    deliverableStatuses: ["pending_verification", "verified", "delivered"],
  });
  if (!shareVersion) {
    res.status(404).json({ error: "Report not found" });
    return;
  }
  const id = shareVersion.resolvedReportId;

  const [row] = await db
    .select({ r: patientReportsTable, patientPhone: patientsTable.phone, patientEmail: patientsTable.email, patientFirstName: patientsTable.firstName, patientLastName: patientsTable.lastName, testName: testsTable.name })
    .from(patientReportsTable)
    .leftJoin(patientsTable, eq(patientReportsTable.patientId, patientsTable.id))
    .leftJoin(testsTable, eq(patientReportsTable.testId, testsTable.id))
    .where(eq(patientReportsTable.id, id));
  if (!row) {
    res.status(404).json({ error: "Report not found" });
    return;
  }
  if (row.r.status !== "verified" && row.r.status !== "delivered" && row.r.status !== "pending_verification") {
    res.status(409).json({ error: "Report must be signed before sharing" });
    return;
  }

  const recipient = (typeof b.recipient === "string" && b.recipient.trim()) ||
    (channel === "whatsapp" ? row.patientPhone : channel === "email" ? row.patientEmail : null);
  const sharedBy = typeof b.sharedBy === "string" ? b.sharedBy : null;
  const patientName = [row.patientFirstName, row.patientLastName].filter(Boolean).join(" ");

  let status: "sent" | "queued" | "failed" = "sent";
  let errorMessage: string | null = null;
  let reportUrl: string | null = null;

  if (channel === "whatsapp") {
    if (!recipient) {
      res.status(400).json({ error: "No phone number on file. Provide recipient." });
      return;
    }
    // Patient-openable public PDF (same path as auto-on-verify), not the staff auth PDF.
    reportUrl = await reportPatientPdfUrl(req, id);
    const result = await sendReportDelivery({
      phone: recipient,
      patientName,
      reportNumber: row.r.reportNumber,
      testName: row.testName ?? "Radiology Report",
      reportUrl,
    });
    // §3 — Not just !result.ok: sendReportDelivery goes through wa_outbox, where
    // ok:true also covers a message that is merely QUEUED (a worker or a
    // quiet-hours defer owns it) as well as one shadow mode suppressed. Only a
    // provider message id is a send; anything less must not mark this report
    // delivered and must not complete a BEND-1 re-delivery obligation for a
    // message that has not reached anyone.
    const verdict = whatsappSendVerdict(result);
    if (verdict !== "sent") {
      status = verdict;
      errorMessage = result.skipped
        ? "WhatsApp sending is disabled/suppressed"
        : (result.error ?? (verdict === "queued" ? "Queued for sending — not yet accepted by WhatsApp" : "WhatsApp send failed"));
    }
  } else if (channel === "email") {
    if (!recipient) {
      res.status(400).json({ error: "No email on file. Provide recipient." });
      return;
    }
    // `id` is already the resolved version; "specific" renders exactly that
    // row (its banner still reflects its own chain position).
    const emailArtifact = await buildReportArtifact(id, { surface: "email", versionMode: "specific" });
    const result = await sendReportEmail({ to: recipient, subject: `Your Report: ${row.r.reportNumber}`, html: emailArtifact?.html ?? "", patientName, reportNumber: row.r.reportNumber });
    // D3 — the same evidence rule the durable job applies: an SMTP server that
    // took the message names it. `ok` with no id is acceptance-for-send, which is
    // not yet a delivery, and `sendReportEmail` now refuses an empty body outright
    // instead of mailing a sentence that carries no report.
    if (!result.ok) {
      status = "failed";
      errorMessage = result.error === "report_body_unavailable"
        ? "The report could not be rendered — nothing was emailed."
        : (result.error ?? "Email send failed");
    } else if (!result.messageId) {
      status = "queued";
      errorMessage = "Accepted by SMTP without a message id — not confirmed as delivered.";
    }
  }

  const [share] = await db.insert(reportSharesTable).values({ reportId: id, channel, recipient, sharedBy, status, errorMessage }).returning();
  if (status === "sent") await markDeliveredIfVerified(id);
  const session = (req as StaffAuthRequest).staffSession;
  await auditDeliveryResolution(`share_${channel}`, shareVersion, { userId: session?.subjectId, userName: session?.subjectName ?? sharedBy ?? "system", role: session?.role }, { recipient });
  // BEND-1 (D10) — a sent share of the chain's LATEST revision completes any
  // matching open re-delivery obligation; old-revision shares complete none.
  if (status === "sent") {
    await completeObligationsForDelivery({
      deliveredReportId: id,
      latestReportId: shareVersion.latestReportId,
      rootReportId: shareVersion.rootReportId,
      channel,
      recipient,
      actor: { userId: session?.subjectId, userName: session?.subjectName ?? sharedBy ?? "system", role: session?.role },
    }).catch((err) => req.log?.error({ err }, "BEND-1 obligation completion failed"));
  }

  // §3 — `ok` means "the desk's request was not a failure", which includes a
  // message the outbox has accepted but WhatsApp has not confirmed yet. The
  // truth of what happened travels in `status`; a queued send must not be
  // reported to the screen as an error, and must not be reported as sent.
  res.json({ ok: status !== "failed", status, share, error: status === "failed" ? errorMessage : null, reportUrl });
});

// Helper: list templates for a test (mirror of report-templates filter for convenience).
patientReportsRouter.get("/templates/:testId", async (req, res) => {
  const testId = Number(req.params.testId);
  const rows = await db.select().from(reportTemplatesTable).where(eq(reportTemplatesTable.testId, testId)).orderBy(desc(reportTemplatesTable.isDefault), reportTemplatesTable.name);
  res.json(rows);
});

// Helper: surface radiology-finalized reports as candidates so the hub can
// "promote" them into the patient_reports table without re-typing the body.
// ── PCPNDT Form F compliance status (read-only) ─────────────────────────────
// Lets the canonical Reporting Workspace show — BEFORE a finalize attempt —
// whether an obstetric study's patient has a complete, verified Form F
// record, instead of hard-blocking unconditionally. Same shared check as
// every finalize gate (lib/pcpndtCompliance.ts); returns field-presence
// status only, no Form F content. Mounted under /patient-reports so it
// carries the same /reports-family staff permission as the finalize itself.
patientReportsRouter.get("/pcpndt-compliance/:patientId", async (req, res) => {
  const patientId = Number(req.params.patientId);
  if (!Number.isInteger(patientId) || patientId <= 0) {
    res.status(400).json({ error: "valid patientId required" });
    return;
  }
  const compliance = await checkPcpndtFormFCompliance(patientId);
  res.json(compliance);
});

patientReportsRouter.get("/from-study/:studyId", async (req, res) => {
  const studyId = Number(req.params.studyId);
  const [study] = await db.select().from(radiologyStudiesTable).where(eq(radiologyStudiesTable.id, studyId));
  if (!study) {
    res.status(404).json({ error: "Study not found" });
    return;
  }
  res.json({
    patientId: study.patientId,
    testId: study.testId,
    orderTestId: study.orderTestId,
    orderId: study.orderId,
    billId: study.billId,
    studyId: study.id,
    type: "radiology" as const,
    title: `${study.modality} Report — ${study.accessionNumber}`,
    body: study.finalReport ?? study.prelimReport ?? "",
  });
});

export default patientReportsRouter;
