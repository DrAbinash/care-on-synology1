import { pgTable, text, serial, timestamp, integer, jsonb, numeric, uniqueIndex, index, boolean } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { billsTable } from "./bills";
import { patientsTable } from "./patients";

/**
 * CARE-side Emergency Billing reconciliation.
 * DS225+ stores the live emergency DB separately; these tables only record
 * imports into canonical CARE billing (idempotent on emergency_transaction_uuid).
 */
export const emergencyReconciliationBatchesTable = pgTable("emergency_reconciliation_batches", {
  id: serial("id").primaryKey(),
  batchUuid: text("batch_uuid").notNull().unique(),
  emergencySessionUuid: text("emergency_session_uuid"),
  sourceNas: text("source_nas"),
  importMethod: text("import_method").notNull(), // NAS_API | CSV | JSON
  suppliedCount: integer("supplied_count").notNull().default(0),
  importedCount: integer("imported_count").notNull().default(0),
  alreadyImportedCount: integer("already_imported_count").notNull().default(0),
  conflictCount: integer("conflict_count").notNull().default(0),
  failureCount: integer("failure_count").notNull().default(0),
  skippedReviewCount: integer("skipped_review_count").notNull().default(0),
  resultJson: jsonb("result_json"),
  importedBy: text("imported_by").notNull(),
  importedByUserId: integer("imported_by_user_id"),
  importedAt: timestamp("imported_at", { withTimezone: true }).notNull().defaultNow(),
});

export const emergencyImportedTransactionsTable = pgTable("emergency_imported_transactions", {
  id: serial("id").primaryKey(),
  emergencyTransactionUuid: text("emergency_transaction_uuid").notNull().unique(),
  originalEmgBillNumber: text("original_emg_bill_number").notNull(),
  emergencySessionUuid: text("emergency_session_uuid"),
  careBillId: integer("care_bill_id").references(() => billsTable.id),
  carePatientId: integer("care_patient_id").references(() => patientsTable.id),
  matchClass: text("match_class"),
  importMethod: text("import_method").notNull(),
  batchId: integer("batch_id").references(() => emergencyReconciliationBatchesTable.id),
  originalCreatedAt: timestamp("original_created_at", { withTimezone: true }),
  originalStaff: text("original_staff"),
  importedBy: text("imported_by").notNull(),
  importedAt: timestamp("imported_at", { withTimezone: true }).notNull().defaultNow(),
  payloadJson: jsonb("payload_json"),
}, (t) => ({
  uuidUq: uniqueIndex("emergency_imported_txn_uuid_uq").on(t.emergencyTransactionUuid),
}));

export const emergencyNasConfigTable = pgTable("emergency_nas_config", {
  id: serial("id").primaryKey(),
  baseUrl: text("base_url"),
  fetchToken: text("fetch_token"),
  fetchTokenSet: boolean("fetch_token_set").notNull().default(false),
  lastFetchAt: timestamp("last_fetch_at", { withTimezone: true }),
  lastMasterPushAt: timestamp("last_master_push_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  updatedBy: text("updated_by"),
});

export const emergencyMasterPushLogTable = pgTable("emergency_master_push_log", {
  id: serial("id").primaryKey(),
  pushedAt: timestamp("pushed_at", { withTimezone: true }).notNull().defaultNow(),
  initiatedBy: text("initiated_by").notNull(), // MANUAL | SCHEDULER | EVENT
  userName: text("user_name"),
  userId: integer("user_id"),
  targetUrl: text("target_url"),
  snapshotFormat: text("snapshot_format"),
  snapshotVersion: integer("snapshot_version"),
  serviceCount: integer("service_count"),
  doctorCount: integer("doctor_count"),
  patientCount: integer("patient_count"),
  staffCount: integer("staff_count"),
  success: boolean("success").notNull(),
  errorMessage: text("error_message"),
});

export const emergencyPatientResolutionsTable = pgTable("emergency_patient_resolutions", {
  id: serial("id").primaryKey(),
  emergencyTransactionUuid: text("emergency_transaction_uuid").notNull().unique(),
  action: text("action").notNull(), // select_existing | create_new
  carePatientId: integer("care_patient_id").references(() => patientsTable.id),
  carePatientLabel: text("care_patient_label"),
  resolvedByStaffId: integer("resolved_by_staff_id"),
  resolvedByStaffName: text("resolved_by_staff_name").notNull(),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }).notNull().defaultNow(),
  note: text("note"),
}, (t) => ({
  uuidUq: uniqueIndex("emergency_patient_resolutions_uuid_uq").on(t.emergencyTransactionUuid),
}));

export type EmergencyPatientResolution = typeof emergencyPatientResolutionsTable.$inferSelect;

/**
 * An emergency bill the desk handed CARE that CARE did NOT turn into a bill.
 *
 * The desk's own `sync_status` is a claim about a request it made, not about a
 * row CARE wrote, so it cannot be the source of truth for "is this money in the
 * ledger?" — on 2026-11-22 three bills were marked synced there and exist
 * nowhere here. This table is written by the importer itself, in the same pass
 * that counts the batch, so an open row means CARE definitively has no bill for
 * that emergency transaction. `My Daily Summary` reads it.
 *
 * One open row per transaction (partial unique index); resolved rows stay for
 * the audit trail, so a bill that failed four times and then imported shows
 * three resolved rows and no open one.
 */
export const emergencyImportExceptionsTable = pgTable("emergency_import_exceptions", {
  id: serial("id").primaryKey(),
  emergencyTransactionUuid: text("emergency_transaction_uuid").notNull(),
  emergencyBillNumber: text("emergency_bill_number").notNull(),
  /** Asia/Kolkata calendar day the emergency bill was raised on — the day the desk staff is accountable for. */
  clinicDay: text("clinic_day").notNull(),
  status: text("status").notNull().default("open"), // open | resolved
  reason: text("reason").notNull(),
  netAmount: numeric("net_amount").notNull(),
  patientLabel: text("patient_label"),
  entryStaffName: text("entry_staff_name").notNull(),
  sourceDevice: text("source_device"),
  batchId: integer("batch_id").references(() => emergencyReconciliationBatchesTable.id),
  careBillId: integer("care_bill_id").references(() => billsTable.id),
  resolution: text("resolution"),
  attempts: integer("attempts").notNull().default(1),
  firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
}, (t) => ({
  openUq: uniqueIndex("emergency_import_exceptions_open_uq")
    .on(t.emergencyTransactionUuid)
    .where(sql`${t.status} = 'open'`),
  dayStatusIdx: index("emergency_import_exceptions_day_status_idx").on(t.clinicDay, t.status),
}));

export type EmergencyImportException = typeof emergencyImportExceptionsTable.$inferSelect;
