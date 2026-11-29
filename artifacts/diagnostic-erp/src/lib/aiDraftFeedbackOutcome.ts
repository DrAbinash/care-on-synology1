/**
 * What the AI Draft panel shows when a feedback record did not land.
 *
 * `POST /api/ai/draft/:id/feedback` (`lib/aiClient.ts:121`) is the telemetry the AI
 * feedback dataset is built from, and the panel has always awaited it inside a bare
 * `catch {}`: a 500, a 403 or a dropped connection looked exactly like a recorded
 * press. The radiologist's own action on the report (stage/insert) is independent of
 * that call and must never be blocked by it — so the fix is not to fail the press,
 * it is to keep the unsent record, name it, and offer the same press again.
 *
 * Kept out of the component because the press is an async state transition and this
 * package has no DOM test environment (no `jsdom`/`happy-dom`/`@testing-library` in
 * the store, and `react-dom/server` cannot drive one): the wording is a clinical-trust
 * surface and belongs where a test can assert every branch, and the ledger is pure
 * state transitions a test can pin without a DOM. What the component decides — where
 * the box appears and that the two POST paths use this ledger — is pinned by the
 * source contract in `components/ai/AiDraftPanel.layout.test.ts`.
 */
import type { DraftAction } from "./aiDraftBinding";

/** One press whose feedback the server never received. */
export interface PendingFeedback {
  /** The draft the press was made on. The retry POSTs to this id, not to whatever is loaded now. */
  draftId: number;
  /** The finding's own key, kept so the retry sends the same body rather than parsing the ledger key. */
  findingKey: string;
  action: DraftAction;
  studyInstanceUid: string;
  editedText?: string;
}

export type FeedbackLedger = Record<string, PendingFeedback>;

/**
 * Finding keys are positional (`f0`, `f1`…) and are re-used by every draft, so the
 * draft id is part of the key: a press against draft 7 and a press against draft 9
 * are two records, and the panel can tell which one it is showing.
 */
export function feedbackKey(draftId: number, findingKey: string): string {
  return `${draftId}::${findingKey}`;
}

/** Returns a NEW ledger — the caller's state is never mutated in place. */
export function recordFeedbackFailure(
  ledger: FeedbackLedger,
  key: string,
  entry: PendingFeedback,
): FeedbackLedger {
  return { ...ledger, [key]: entry };
}

/** Idempotent: clearing a key that is not pending returns the same object. */
export function clearFeedbackFailure(ledger: FeedbackLedger, key: string): FeedbackLedger {
  if (!(key in ledger)) return ledger;
  const { [key]: _removed, ...rest } = ledger;
  return rest;
}

/**
 * Only the presses made on the draft currently on screen may be counted or retried.
 * A POST that settles after the radiologist switched studies writes into the ledger,
 * but its `draftId` no longer matches and the next study's panel says nothing about it
 * — otherwise patient B's panel would report an unsent record from patient A.
 */
export function pendingForDraft(
  ledger: FeedbackLedger,
  draftId: number | null | undefined,
): PendingFeedback[] {
  if (draftId == null) return [];
  return Object.values(ledger).filter((entry) => entry.draftId === draftId);
}

/** `null` at zero — an empty ledger must render no box, no sentence, no lie. */
export function describeFeedbackFailures(count: number): string | null {
  if (!(count > 0)) return null;
  return count === 1
    ? "Your action on the report stands, but 1 AI feedback record did not reach the server."
    : `Your actions on the report stand, but ${count} AI feedback records did not reach the server.`;
}
