/**
 * Whether a repeated "Export structured report" press may write again.
 *
 * Pure: no database, no clock, no Drizzle, no provider. `interopService` reads the
 * study's existing SR document rows and its existing DIMSE queue rows (each carrying a
 * `contentMatches` boolean and, for the queue, a `targetMatches`, all computed by Postgres,
 * so the comparison is structural jsonb
 * equality rather than a string the caller has to reproduce) and maps them to the
 * candidate shapes below; every branch of the decision lives here so it can be tested
 * without a server.
 *
 * It exists because the export wrote unconditionally. `exportStructuredReport` inserted
 * a `dicom_sr_documents` row and a `dicom_sr_export_queue` row on every call and never
 * looked at what was already there, so pressing the button three times on one unchanged
 * AI draft produced — measured on this repo's own schema, three sequential calls and two
 * overlapping ones:
 *
 *   3 `dicom_sr_documents` rows, 1 distinct `content_json` (ids 24/25/26, all `pending`)
 *   3 `dicom_sr_export_queue` rows, 1 distinct `measurements_json` (ids 1/2/3, all `pending`)
 *   2 overlapping presses: 2 more documents and 2 more queue rows (queue 3 → 5)
 *
 * The queue rows are the part that leaves the database. The DICOM agent drains
 * `dicom_sr_export_queue` and C-STOREs whatever it finds, so three identical pending rows
 * are three SR instances stored onto the patient's study in PACS — a duplicate that
 * cannot be taken back by a re-press, and one the ERP's own "DICOM SR Export Queue" card
 * then shows as three separate exports of one report. The document rows break the other
 * direction: `getInteropStatus` lists every row, so "3 SR documents" after three presses
 * is indistinguishable from three genuinely different exports, and nothing says which of
 * them the agent advanced.
 *
 * So a press is only allowed to write when it would carry information that is not
 * already on disk:
 *
 *   same content, still outstanding   → reuse the row, write nothing
 *   same content, already delivered   → reuse the row, write nothing, say it was delivered
 *   same content, previous attempt failed → write a new row (a failure must stay retryable)
 *   same content, different PACS destination → write a new row (a different send)
 *   different content (new draft version, edited report) → write a new row
 *
 * The destination line was not in the first cut of this rule, and the omission was worse
 * than a duplicate: measured against Postgres, a press aimed at the default archive reused
 * a row that had been pointed at a second PACS and wrote NOTHING — one queue row where two
 * belong, and an operator's detail line reading "already queued". A queue row is a send, and
 * a send is content + destination.
 */

/** A candidate row from `dicom_sr_documents`, newest first. */
export type SrDocCandidate = {
  id: number;
  status: string;
  /** Postgres said this row's `content_json` equals the tree about to be written. */
  contentMatches: boolean;
};

/** A candidate row from `dicom_sr_export_queue`, newest first.
 *
 *  `targetMatches` is not decoration: a queue row says WHERE the SR goes
 *  (`pacs_destination_ae_title` / `host` / `port`), so two rows with identical content and
 *  different destinations are two different sends. Reusing across them would answer a
 *  press meant for the default archive with a row bound to a second PACS — the study
 *  gets one SR, the operator's line says "already queued", and nothing is ever sent
 *  where the operator asked. */
export type QueueCandidate = {
  id: number;
  exportStatus: string;
  contentMatches: boolean;
  targetMatches: boolean;
};

/** Statuses that mean "the agent has not got this yet, or got it and we must not
 *  push it a second time". Anything else is a dead attempt. */
const SR_DELIVERED_OR_OUTSTANDING = new Set(["pending", "encoded", "stored"]);

/** `dicom_sr_export_queue.export_status` is `pending | in_progress | exported | failed |
 *  retrying` (schema/smartRadiology.ts:326). Every one of those except `failed` means the
 *  content is either still waiting for the agent or already with it. */
const QUEUE_DELIVERED_OR_OUTSTANDING = new Set([
  "pending",
  "in_progress",
  "retrying",
  "exported",
]);

export type CreateReason = "no_previous" | "content_changed" | "target_changed" | "previous_failed";

export type RowDecision<T extends { id: number }> =
  | { action: "reuse"; candidate: T; delivered: boolean }
  | { action: "create"; reason: CreateReason };

/** The newest row that carries this exact content and is not a dead attempt. Scanning
 *  newest-first means a re-press reuses the row an operator can see at the top of the
 *  queue card, not the oldest one. */
function pickReusable<T extends { id: number }>(
  candidates: T[],
  matches: (c: T) => boolean,
  alive: (c: T) => boolean,
  delivered: (c: T) => boolean,
): RowDecision<T> {
  const withContent = candidates.filter(matches);
  const live = withContent.filter(alive);
  if (live.length > 0) {
    return { action: "reuse", candidate: live[0], delivered: delivered(live[0]) };
  }
  if (withContent.length > 0) return { action: "create", reason: "previous_failed" };
  return { action: "create", reason: candidates.length > 0 ? "content_changed" : "no_previous" };
}

export function decideSrDocument(candidates: SrDocCandidate[]): RowDecision<SrDocCandidate> {
  return pickReusable(
    candidates,
    (c) => c.contentMatches,
    (c) => SR_DELIVERED_OR_OUTSTANDING.has(c.status),
    (c) => c.status === "stored",
  );
}

/** The queue's identity is a SEND, not a payload: same content to the same destination.
 *  Newest-first, so a re-press names the row at the top of the card. A row carrying this
 *  content for a DIFFERENT destination is not "previous work", it is a different job, so
 *  it does not suppress a new insert — it just explains why one appeared. */
export function decideQueueHandoff(candidates: QueueCandidate[]): RowDecision<QueueCandidate> {
  const sameSend = candidates.filter((c) => c.contentMatches && c.targetMatches);
  const live = sameSend.filter((c) => QUEUE_DELIVERED_OR_OUTSTANDING.has(c.exportStatus));
  if (live.length > 0) {
    return {
      action: "reuse",
      candidate: live[0],
      delivered: live[0].exportStatus === "exported",
    };
  }
  if (sameSend.length > 0) return { action: "create", reason: "previous_failed" };
  if (candidates.some((c) => c.contentMatches)) return { action: "create", reason: "target_changed" };
  return { action: "create", reason: candidates.length > 0 ? "content_changed" : "no_previous" };
}

/** The sentence about the `dicom_sr_documents` row. A press that wrote nothing must not
 *  read like a press that wrote something: this is the line the operator sees in the
 *  response and in whatever surfaces `detail`. `createdId` is only meaningful when the
 *  decision was `create`, so the caller passes the id it just inserted. */
export function srClause(
  version: number,
  decision: RowDecision<SrDocCandidate>,
  createdId: number,
): string {
  const head = `SR content from validated version v${version}`;
  if (decision.action === "create") return `${head} persisted (#${createdId})`;
  return `${head} is already persisted as document #${decision.candidate.id} (${decision.candidate.status})`;
}

/** The sentence about the DIMSE hand-off. `exported` needs its own wording because the
 *  next action differs: that content is in PACS, and re-pushing it is the queue card's
 *  retry control (`PATCH /api/smart-radiology/dicom-sr-export/:id/retry`), not a second
 *  press of the export button. */
export function queueClause(
  decision: RowDecision<QueueCandidate> | null,
  createdId: number | null,
): string {
  if (decision === null) return "; no linked radiology study to enqueue DIMSE export";
  if (decision.action === "create") {
    // Two rows for one report is the thing an operator reads as a bug, so the line that
    // creates the second one has to say why it is not a duplicate.
    return decision.reason === "target_changed"
      ? ` and enqueued for DIMSE export (#${createdId}) — the earlier row with this content is bound to a different PACS destination`
      : ` and enqueued for DIMSE export (#${createdId})`;
  }
  const { id, exportStatus } = decision.candidate;
  return decision.delivered
    ? ` and already delivered to PACS as DIMSE queue row #${id} (${exportStatus}) — retry that row to send it again`
    : ` and already queued for DIMSE export as row #${id} (${exportStatus})`;
}


