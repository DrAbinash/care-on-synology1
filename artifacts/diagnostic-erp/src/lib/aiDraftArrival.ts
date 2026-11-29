/**
 * What the AI Draft panel does after a "Generate Draft with AI" press that worked.
 *
 * `POST /api/ai/generate` answers `{ enqueued: true, jobId, reason }` and the panel said
 * "Queued". Nothing else happened: `loadDraft()` has exactly one caller (the enablement /
 * study-switch effect in `components/ai/AiDraftPanel.tsx`), so the promise was only ever
 * fulfilled by leaving the film and coming back. Meanwhile the drain that does the work
 * claims a job every minute (`cron.ts:217`, `cron.schedule("* * * * *")` at `:220`) at
 * concurrency 1 (`cron.ts:387` clamps `aiMax` to 1, applied as `concurrencyByType` at `:438`),
 * so a draft routinely lands while the radiologist is still looking at
 * "No AI draft yet for this study."
 *
 * The decisions worth having outside the component:
 *  - whether a fetched draft counts as news, given what was on screen AT THE PRESS;
 *  - that a NEWER draft is offered, never swapped in — `handled` (which findings were
 *    accepted/rejected) resets on `draft?.draftId`, so silently replacing a draft the
 *    radiologist is mid-review on would mark their own decisions as un-made;
 *  - the terminal sentence, which states what was checked and what this panel cannot see.
 *
 * It is kept pure because this package has no DOM test environment (no `jsdom`,
 * `happy-dom` or `@testing-library/react` in the store, and `react-dom/server` cannot
 * drive an async poll): where the box renders and that the press starts the watch are
 * pinned by the source contract in `components/ai/AiDraftPanel.layout.test.ts`.
 */

/** Cadence of the watch. Short enough to catch a drain tick, long enough to be free. */
export const ARRIVAL_POLL_MS = 20_000;

/**
 * How long one press is watched. ~5 of the drain's own minute ticks, which is a
 * courtesy window, not a service level: the queue runs one film at a time and can be
 * hundreds deep, so running out of budget says nothing about the job having failed.
 */
export const ARRIVAL_BUDGET_MS = 5 * 60_000;

export type ArrivalVerdict =
  | { kind: "waiting" }
  /** Nothing was on screen at the press and a draft is there now: the promise is kept. */
  | { kind: "arrived" }
  /** A draft WAS on screen and the server now reports a different one. */
  | { kind: "newer_version" }
  /** The budget ran out with no change on screen. */
  | { kind: "expired" };

export function judgeArrival(opts: {
  /** The `draftId` that was on screen when the button was pressed, or null for none. */
  shownDraftId: number | null;
  /** What the latest poll returned (`null` = still no draft row, or the poll failed). */
  fetchedDraftId: number | null;
  elapsedMs: number;
}): ArrivalVerdict {
  const outOfBudget = opts.elapsedMs >= ARRIVAL_BUDGET_MS;
  if (opts.fetchedDraftId != null && opts.fetchedDraftId !== opts.shownDraftId) {
    // News outranks the deadline: a draft that lands on the final poll is not "expired".
    return { kind: opts.shownDraftId == null ? "arrived" : "newer_version" };
  }
  return outOfBudget ? { kind: "expired" } : { kind: "waiting" };
}

/** "40 s", "1 min", "1 min 20 s", "5 min" — never "0 s", never a decimal minute. */
export function formatWaited(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total} s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return seconds === 0 ? `${minutes} min` : `${minutes} min ${seconds} s`;
}

function jobTail(jobId: number | null | undefined): string {
  return jobId == null ? "" : ` (job #${jobId})`;
}

export function describeArrival(
  verdict: ArrivalVerdict,
  ctx: { jobId?: number | null; waitedMs?: number; pollErrors?: number; hasDraft?: boolean } = {},
): string {
  const job = jobTail(ctx.jobId);
  // Only ever a reading of this panel's own clock. It must not become a promise about
  // when the draft lands, which is why no sentence below states a deadline.
  const sofar = ctx.waitedMs && ctx.waitedMs > 0 ? ` — ${formatWaited(ctx.waitedMs)} so far` : "";
  const waited = ctx.waitedMs && ctx.waitedMs > 0 ? `${formatWaited(ctx.waitedMs)} ` : "";
  const open = Boolean(ctx.hasDraft);
  // A poll that never reached the server is not an answer about the draft, and saying
  // "waiting" as if the checks had landed would hide a dead backend behind a live-looking
  // panel — the same class of omission the feedback ledger exists for.
  const errors = ctx.pollErrors ?? 0;
  const unreachable = errors > 0
    ? ` ${errors === 1 ? "1 check" : `${errors} checks`} did not reach the server.`
    : "";
  // What the panel genuinely cannot tell from `GET /api/ai/draft`: it 204s for "queued and
  // still running" exactly as it 204s for "the pipeline gave up", and `ai_draft_status` is not
  // on this surface — `artifacts/api-server/src/lib/ai/overnightAiDraftStatus.ts:5-6` says
  // PENDING itself "covers queued, running,
  // retrying, and failed-but-not-abandoned". So no branch may claim the film IS or IS NOT
  // still queued: the panel can report only what it read back. Naming the limit is the
  // honest half of the sentence, and the switch-and-back is the one recovery it can offer.
  const blind = ` This panel cannot see whether the pipeline is running, deferred to the night batch, or failed.`;
  const door = ` Switch to another film and back to check again.`;

  switch (verdict.kind) {
    case "waiting": {
      const tail = open
        ? ` The one on screen stays open; the queue claims one film at a time, once a minute.`
        : ` The queue claims one film at a time, once a minute.`;
      return `${open ? "Waiting for a newer AI draft" : "Waiting for the AI draft"}${job}${sofar}.${tail}${unreachable}`;
    }
    case "arrived":
      return `The AI draft has arrived${job}. Review it below.${unreachable}`;
    case "newer_version":
      return `A newer AI draft for this film has arrived${job}, while a draft is already open.`
        + ` Nothing was swapped: showing it would clear which findings you have already accepted.`
        + ` Open it when you are ready.${unreachable}`;
    case "expired":
      return open
        ? `No newer AI draft has arrived ${waited}after that press${job}.`
          + ` The draft on screen is the latest the server has returned for this film.` + blind + door + unreachable
        : `Still no AI draft ${waited}after that press${job}.` + blind + door + unreachable;
  }
}
