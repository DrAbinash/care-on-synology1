/**
 * CARE's own record of emergency bills it was handed and did NOT import.
 *
 * The emergency desk reports what it asked CARE to do; only CARE can say what
 * actually exists. These rows are written by the importer itself, in the same
 * pass that counts the batch, so an open row is CARE stating that it holds no
 * bill for that emergency transaction — which is what My Daily Summary shows.
 */
import { db } from "@workspace/db";
import {
  billsTable,
  emergencyImportExceptionsTable,
  emergencyImportedTransactionsTable,
} from "@workspace/db";
import { and, asc, eq, gte, lte, sql } from "drizzle-orm";
import { emergencyClientRef } from "./emergencyReconcileHelpers";

/** CARE's bill for this emergency transaction, if one exists at all. */
export async function findImportedCareBillId(uuid: string): Promise<number | null> {
  const [tracked] = await db
    .select({ careBillId: emergencyImportedTransactionsTable.careBillId })
    .from(emergencyImportedTransactionsTable)
    .where(eq(emergencyImportedTransactionsTable.emergencyTransactionUuid, uuid))
    .limit(1);
  if (tracked?.careBillId != null) return tracked.careBillId;

  const [bill] = await db
    .select({ id: billsTable.id })
    .from(billsTable)
    .where(and(eq(billsTable.clientRef, emergencyClientRef(uuid)), sql`${billsTable.status} != 'cancelled'`))
    .limit(1);
  return bill?.id ?? null;
}

export interface EmergencyImportExceptionInput {
  emergencyTransactionUuid: string;
  emergencyBillNumber: string;
  clinicDay: string;
  reason: string;
  netAmount: number;
  patientLabel: string | null;
  entryStaffName: string;
  sourceDevice: string | null;
  batchId: number | null;
}

/**
 * Drizzle prefixes every database error with the whole failing statement, so
 * the words that name the cause ("duplicate key value violates unique
 * constraint ...") sit at the END. Keeping the head would store the SQL and
 * throw away the reason, which is the one thing this column exists for.
 */
function describeFailureReason(reason: string): string {
  const clean = reason.replace(/\s+/g, " ").trim();
  if (clean.length <= 500) return clean;
  return `…${clean.slice(-500)}`;
}

/**
 * Upsert the open exception for this bill. A repeat failure refreshes the
 * reason and bumps `attempts` instead of stacking identical rows, so the
 * desk's retry loop cannot bury the alert under noise.
 */
export async function recordEmergencyImportException(input: EmergencyImportExceptionInput): Promise<void> {
  const reason = describeFailureReason(input.reason);
  await db
    .insert(emergencyImportExceptionsTable)
    .values({
      emergencyTransactionUuid: input.emergencyTransactionUuid,
      emergencyBillNumber: input.emergencyBillNumber,
      clinicDay: input.clinicDay,
      status: "open",
      reason,
      netAmount: input.netAmount.toFixed(2),
      patientLabel: input.patientLabel,
      entryStaffName: input.entryStaffName,
      sourceDevice: input.sourceDevice,
      batchId: input.batchId,
      lastSeenAt: new Date(),
    })
    .onConflictDoUpdate({
      target: emergencyImportExceptionsTable.emergencyTransactionUuid,
      targetWhere: sql`${emergencyImportExceptionsTable.status} = 'open'`,
      set: {
        reason,
        netAmount: input.netAmount.toFixed(2),
        clinicDay: input.clinicDay,
        patientLabel: input.patientLabel,
        entryStaffName: input.entryStaffName,
        sourceDevice: input.sourceDevice,
        batchId: input.batchId,
        lastSeenAt: new Date(),
        attempts: sql`${emergencyImportExceptionsTable.attempts} + 1`,
      },
    });
}

/** Called when CARE genuinely holds the bill — the alert must leave the summary. */
export async function resolveEmergencyImportException(
  uuid: string,
  careBillId: number | null,
  resolution: string,
): Promise<void> {
  await db
    .update(emergencyImportExceptionsTable)
    .set({ status: "resolved", resolvedAt: new Date(), careBillId, resolution })
    .where(
      and(
        eq(emergencyImportExceptionsTable.emergencyTransactionUuid, uuid),
        eq(emergencyImportExceptionsTable.status, "open"),
      ),
    );
}

export interface OpenEmergencyImportExceptionRow {
  emergencyTransactionUuid: string;
  emergencyBillNumber: string;
  clinicDay: string;
  reason: string;
  netAmount: number;
  patientLabel: string | null;
  entryStaffName: string;
  attempts: number;
  lastSeenAt: string;
}

export interface OpenEmergencyImportExceptions {
  openCount: number;
  openAmount: number;
  items: OpenEmergencyImportExceptionRow[];
}

function emptyOpenExceptions(): OpenEmergencyImportExceptions {
  return { openCount: 0, openAmount: 0, items: [] };
}

/**
 * Open exceptions inside an inclusive Asia/Kolkata clinic-day range.
 * `staffName === null` means every staff member's bills (owner / all-staff view).
 */
export async function listOpenEmergencyImportExceptions(opts: {
  from: string;
  to: string;
  staffName: string | null;
}): Promise<OpenEmergencyImportExceptions> {
  const rows = await db
    .select({
      emergencyTransactionUuid: emergencyImportExceptionsTable.emergencyTransactionUuid,
      emergencyBillNumber: emergencyImportExceptionsTable.emergencyBillNumber,
      clinicDay: emergencyImportExceptionsTable.clinicDay,
      reason: emergencyImportExceptionsTable.reason,
      netAmount: emergencyImportExceptionsTable.netAmount,
      patientLabel: emergencyImportExceptionsTable.patientLabel,
      entryStaffName: emergencyImportExceptionsTable.entryStaffName,
      attempts: emergencyImportExceptionsTable.attempts,
      lastSeenAt: emergencyImportExceptionsTable.lastSeenAt,
    })
    .from(emergencyImportExceptionsTable)
    .where(
      and(
        eq(emergencyImportExceptionsTable.status, "open"),
        gte(emergencyImportExceptionsTable.clinicDay, opts.from),
        lte(emergencyImportExceptionsTable.clinicDay, opts.to),
        ...(opts.staffName
          ? [sql`lower(${emergencyImportExceptionsTable.entryStaffName}) = lower(${opts.staffName})`]
          : []),
      ),
    )
    .orderBy(asc(emergencyImportExceptionsTable.clinicDay), asc(emergencyImportExceptionsTable.emergencyBillNumber))
    .limit(200);

  if (!rows.length) return emptyOpenExceptions();
  return {
    openCount: rows.length,
    openAmount: rows.reduce((s, r) => s + Number(r.netAmount), 0),
    items: rows.map((r) => ({
      ...r,
      netAmount: Number(r.netAmount),
      lastSeenAt: (r.lastSeenAt ?? new Date()).toISOString(),
    })),
  };
}
