// ============================================================================
// Re-delivery reconciliation (pure — imports nothing, so a test can run it
// without a database).
//
// A prescription is re-sent whenever HOPE re-saves the visit: the doctor adds
// lines after the first delivery already landed. CARE's receiver is idempotent
// on referral_uuid, and being idempotent about the HEADER while ignoring the
// ITEMS silently throws away the added investigations — the referral still
// reads "Received by Care" with a shorter list than the sheet. This module
// answers the only question that matters: which lines in the new delivery are
// not in the stored list yet?
// ============================================================================

/** A referral line as either side sees it. Extra fields pass through untouched. */
export interface RedeliveryLine {
  name?: string | null;
  code?: string | null;
}

/**
 * Statuses at which the source may still change the list. Once CARE has an
 * order, adding lines behind a finished booking is a billing event, not an
 * intake event, so the re-delivery is recorded and refused. Same rule as
 * PUT /diagnostic-referrals/:uuid (amend) — one authority, two call sites.
 */
export const AMENDABLE_STATUSES: readonly string[] = [
  "PRESCRIBED", "OFFERED_TO_CARE", "SENT_TO_CARE", "RECEIVED_BY_CARE",
  "PATIENT_CONTACTED", "PATIENT_ACCEPTED",
];

export function isAmendable(status: string): boolean {
  return AMENDABLE_STATUSES.includes(status);
}

export function normalizeLineName(name?: string | null): string {
  return (name ?? "").replace(/\s+/g, " ").trim().toUpperCase();
}

/**
 * Every key a line can be recognised by. Both the name and the code are
 * returned because a re-save may add a code the first delivery did not carry
 * (or vice versa) while meaning the same investigation — matching on one field
 * only would insert a duplicate line for the same test.
 */
export function lineKeys(line: RedeliveryLine): string[] {
  const keys: string[] = [];
  const code = (line.code ?? "").trim().toUpperCase();
  if (code) keys.push(`code:${code}`);
  const name = normalizeLineName(line.name);
  if (name) keys.push(`name:${name}`);
  return keys;
}

export interface RedeliveryPlan<T> {
  /** Incoming lines CARE has never stored, in the order they arrived. */
  additions: T[];
  /** Incoming lines already stored (matched, not inserted again). */
  kept: number;
  /** Stored lines the new delivery no longer declares. Reported, never deleted. */
  withdrawn: string[];
  /** Blank-name lines dropped from the incoming list. */
  ignored: number;
}

export function planRedelivery<S extends RedeliveryLine, T extends RedeliveryLine>(stored: S[], incoming: T[]): RedeliveryPlan<T> {
  const storedKeys = new Set<string>();
  for (const s of stored) for (const k of lineKeys(s)) storedKeys.add(k);

  const seen = new Set<string>();
  const additions: T[] = [];
  let kept = 0;
  let ignored = 0;
  for (const inc of incoming) {
    const keys = lineKeys(inc);
    if (!keys.length) {
      ignored++;
      continue;
    }
    if (keys.some((k) => storedKeys.has(k))) {
      kept++;
      continue;
    }
    // Two identical new lines in one delivery are one new line: the second has
    // nothing to reconcile against yet, so dedupe on the incoming side too.
    if (keys.some((k) => seen.has(k))) {
      kept++;
      continue;
    }
    for (const k of keys) seen.add(k);
    additions.push(inc);
  }

  const incomingKeys = new Set<string>();
  for (const inc of incoming) for (const k of lineKeys(inc)) incomingKeys.add(k);
  const withdrawn: string[] = [];
  for (const s of stored) {
    const keys = lineKeys(s);
    if (keys.length && !keys.some((k) => incomingKeys.has(k))) {
      withdrawn.push(normalizeLineName(s.name) || (s.code ?? "").trim());
    }
  }

  return { additions, kept, withdrawn, ignored };
}
