/**
 * CARE → emergency-device import status contract (the pull leg of reconciliation).
 *
 * WHY THIS EXISTS
 * The push leg — CARE POSTing `{device}/api/internal/mark-reconciled` after an
 * import — can only work for a device CARE can dial back. Measured on the
 * 2026-11-17 drill: a USB stick serves itself on 127.0.0.1, the configured NAS
 * address had been dead since 19 Sept, and the stick has no mark-reconciled
 * route at all, so CARE's own ledger said RECONCILED while the device still
 * showed PENDING. The device has to ask, because a device that can reach CARE
 * can always be answered even when CARE can never reach it.
 *
 * The response is identifiers only — bill number, patient id, match class,
 * import method, timestamp. No names, no amounts, no PIN material — because the
 * caller authenticates with the same shared fetch token that already reads the
 * whole master snapshot, and the answer is useless to a device that must not
 * learn PHI.
 *
 * `parseEmergencyImportStatus` is deliberately strict: a device that guesses at
 * a shape it did not agree to would flip a still-unbilled bill to RECONCILED,
 * which is exactly the failure this contract is meant to make impossible.
 */
import { UnsupportedContractError } from "./master";
import { isValidUuid } from "./numbering";
import type { ImportMethod, PatientMatchClass } from "./types";

export const IMPORT_STATUS_FORMAT = "CARE_EMERGENCY_IMPORT_STATUS_V1" as const;
/** One device's whole open day is a few hundred bills; past this it must page. */
export const IMPORT_STATUS_MAX_IDS = 2000;

export const IMPORT_STATUS_MATCH_CLASSES = ["EXACT_MATCH", "PROBABLE_MATCH", "NEW_PATIENT", "CONFLICT"] as const;

export interface EmergencyImportStatusItem {
  emergencyTransactionUuid: string;
  imported: boolean;
  /** Null on an imported:true row only when CARE recorded the bill without creating one (conflict held for review). */
  careBillId: number | null;
  billNumber: string | null;
  carePatientId: number | null;
  matchClass: PatientMatchClass | null;
  importMethod: ImportMethod | null;
  importedAt: string | null;
  originalEmgBillNumber: string | null;
}

export interface EmergencyImportStatusResponse {
  format: typeof IMPORT_STATUS_FORMAT;
  serverTime: string;
  /** Unique, valid UUIDs CARE actually looked up. */
  checked: number;
  imported: number;
  notImported: number;
  /** Entries rejected as not-a-UUID — counted, never trusted. */
  malformed: number;
  items: EmergencyImportStatusItem[];
}

function asNullableInt(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : null;
}

function asNullableString(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/**
 * Validate one item as CARE's answer. `items` is the only list a device acts on,
 * so anything it cannot name is refused instead of treated as "not imported".
 */
function parseItem(raw: unknown, index: number): EmergencyImportStatusItem {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new UnsupportedContractError(`import status item ${index} is not an object`);
  }
  const obj = raw as Record<string, unknown>;
  const uuid = typeof obj.emergencyTransactionUuid === "string" ? obj.emergencyTransactionUuid.trim() : "";
  if (!isValidUuid(uuid)) {
    throw new UnsupportedContractError(`import status item ${index} has no valid emergencyTransactionUuid`);
  }
  if (typeof obj.imported !== "boolean") {
    throw new UnsupportedContractError(`import status item ${index} does not answer imported as true or false`);
  }
  if (!obj.imported) {
    return {
      emergencyTransactionUuid: uuid,
      imported: false,
      careBillId: null,
      billNumber: null,
      carePatientId: null,
      matchClass: null,
      importMethod: null,
      importedAt: null,
      originalEmgBillNumber: null,
    };
  }
  const matchClass = asNullableString(obj.matchClass);
  return {
    emergencyTransactionUuid: uuid,
    imported: true,
    careBillId: asNullableInt(obj.careBillId),
    billNumber: asNullableString(obj.billNumber),
    carePatientId: asNullableInt(obj.carePatientId),
    matchClass: matchClass && (IMPORT_STATUS_MATCH_CLASSES as readonly string[]).includes(matchClass)
      ? (matchClass as PatientMatchClass)
      : null,
    importMethod: asNullableString(obj.importMethod) as ImportMethod | null,
    importedAt: asNullableString(obj.importedAt),
    originalEmgBillNumber: asNullableString(obj.originalEmgBillNumber),
  };
}

/** Throws UnsupportedContractError (HTTP 409 upstream) rather than returning a partial answer. */
export function parseEmergencyImportStatus(raw: unknown): EmergencyImportStatusResponse {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new UnsupportedContractError(
      `Import status must be a ${IMPORT_STATUS_FORMAT} object, not ${raw === null ? "null" : typeof raw}`,
    );
  }
  const obj = raw as Record<string, unknown>;
  if (obj.format !== IMPORT_STATUS_FORMAT) {
    throw new UnsupportedContractError(
      `Unsupported import status format: ${String(obj.format ?? "(none)")}. This build understands ${IMPORT_STATUS_FORMAT}.`,
    );
  }
  if (!Array.isArray(obj.items)) {
    throw new UnsupportedContractError("Import status is missing its items array");
  }
  const items = obj.items.map(parseItem);
  const seen = new Set(items.map((i) => i.emergencyTransactionUuid));
  if (seen.size !== items.length) {
    throw new UnsupportedContractError("Import status answers the same emergencyTransactionUuid twice");
  }
  const imported = items.filter((i) => i.imported).length;
  return {
    format: IMPORT_STATUS_FORMAT,
    serverTime: asNullableString(obj.serverTime) ?? new Date().toISOString(),
    checked: Number.isInteger(obj.checked) ? (obj.checked as number) : items.length,
    imported: Number.isInteger(obj.imported) ? (obj.imported as number) : imported,
    notImported: Number.isInteger(obj.notImported) ? (obj.notImported as number) : items.length - imported,
    malformed: Number.isInteger(obj.malformed) ? (obj.malformed as number) : 0,
    items,
  };
}

/**
 * What a device still owes CARE: bills that are neither voided nor already
 * reconciled. Void rows are excluded because CARE will never import them.
 */
export function pendingEmergencyImportUuids(rows: Array<{ emergencyTransactionUuid: string; status: string }>): string[] {
  return [
    ...new Set(
      rows
        .filter((r) => r.status !== "VOID" && r.status !== "RECONCILED")
        .map((r) => r.emergencyTransactionUuid)
        .filter(isValidUuid),
    ),
  ];
}

/** Split a device's pending list into calls CARE will answer (see IMPORT_STATUS_MAX_IDS). */
export function chunkEmergencyImportUuids(uuids: string[], size = IMPORT_STATUS_MAX_IDS): string[][] {
  const width = Math.max(1, Math.min(size, IMPORT_STATUS_MAX_IDS));
  const out: string[][] = [];
  for (let i = 0; i < uuids.length; i += width) out.push(uuids.slice(i, i + width));
  return out;
}
