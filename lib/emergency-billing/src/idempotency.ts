import type { EmergencyImportOutcome, ImportBatchResult } from "./types";

export function emptyImportResult(): ImportBatchResult {
  return {
    supplied: 0,
    imported: 0,
    alreadyReconciled: 0,
    created: 0,
    duplicates: 0,
    failures: 0,
    conflicts: 0,
    skippedReview: 0,
    failureDetails: [],
    outcomes: [],
  };
}

export interface OutcomeIdentity {
  emergencyBillNumber?: string;
  careBillId?: number | null;
}

/** Same UUID uploaded N times must never create extra CARE bills. */
export function applyIdempotentOutcome(
  result: ImportBatchResult,
  outcome: "created" | "already_reconciled" | "duplicate" | "failure" | "conflict" | "review",
  uuid?: string,
  error?: string,
  identity?: OutcomeIdentity,
): ImportBatchResult {
  const next = {
    ...result,
    supplied: result.supplied + 1,
    failureDetails: [...result.failureDetails],
    outcomes: [...result.outcomes],
  };
  if (outcome === "created") {
    next.created += 1;
    next.imported += 1;
  } else if (outcome === "already_reconciled") {
    next.alreadyReconciled += 1;
    next.duplicates += 1;
  } else if (outcome === "duplicate") {
    next.duplicates += 1;
    next.alreadyReconciled += 1;
  } else if (outcome === "failure") {
    next.failures += 1;
    if (uuid) next.failureDetails.push({ uuid, error: error ?? "import failed" });
  } else if (outcome === "conflict") {
    next.conflicts += 1;
  } else {
    next.skippedReview += 1;
  }
  // The counters say how many; only a named row per bill lets the sending
  // device — or a human — prove what happened to THIS bill.
  if (uuid && identity?.emergencyBillNumber) {
    next.outcomes.push({
      emergencyTransactionUuid: uuid,
      emergencyBillNumber: identity.emergencyBillNumber,
      outcome: outcome === "failure" ? "failed" : outcome === "duplicate" ? "already_reconciled" : outcome,
      careBillId: outcome === "created" || outcome === "already_reconciled" || outcome === "duplicate"
        ? identity.careBillId ?? null
        : null,
      error: error ?? null,
    });
  }
  return next;
}

/** The only outcomes that mean "CARE holds this bill" — what a device may mark synced from. */
export function isImportedOutcome(outcome: EmergencyImportOutcome): boolean {
  return outcome.outcome === "created" || outcome.outcome === "already_reconciled";
}
