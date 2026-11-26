/**
 * In-process heartbeat for the radiology job drain (overnight AI consumer).
 * No new queue. Lets diagnostics tell STOPPED/STALE from a green Ollama probe.
 */

export type RadiologyJobConsumerStatus =
  | "HEALTHY"
  | "STOPPED"
  | "STALE"
  | "PEAK_HOLD"
  | "HELD_LEGACY"
  | "OUT_OF_WINDOW"
  | "STARVED"
  | "PAUSED"
  | "OPS_UNREADABLE";

export type RadiologyJobConsumerHeartbeat = {
  registered: boolean;
  registeredAt: string | null;
  lastCronTickAt: string | null;
  lastTickAt: string | null;
  lastClaimAt: string | null;
  lastClaimedJobId: number | null;
  lastClaimedType: string | null;
  lastOutcome: string | null;
  lastError: string | null;
  lastPeak: boolean;
  lastAiBlocked: boolean;
  lastDueAi: number | null;
  lastRan: number;
  /**
   * Why the last completed tick declined to claim, or null when it tried.
   * Without it a pause and a config-read failure both look like an ordinary
   * quiet minute, so the diagnostics could only answer STALE or HEALTHY.
   */
  lastSkippedReason: string | null;
};

const STALE_MS = 150_000; // 2.5 minutes — cron is every 60s

let hb: RadiologyJobConsumerHeartbeat = emptyHeartbeat();

function emptyHeartbeat(): RadiologyJobConsumerHeartbeat {
  return {
    registered: false,
    registeredAt: null,
    lastCronTickAt: null,
    lastTickAt: null,
    lastClaimAt: null,
    lastClaimedJobId: null,
    lastClaimedType: null,
    lastOutcome: null,
    lastError: null,
    lastPeak: false,
    lastAiBlocked: false,
    lastDueAi: null,
    lastRan: 0,
    lastSkippedReason: null,
  };
}

export function resetRadiologyJobConsumerHeartbeatForTests(): void {
  hb = emptyHeartbeat();
}

export function markRadiologyJobConsumerRegistered(at = new Date()): void {
  hb = {
    ...hb,
    registered: true,
    registeredAt: at.toISOString(),
  };
}

export function recordRadiologyJobCronTick(args: {
  at?: Date;
  peak: boolean;
  aiBlocked: boolean;
  dueAi: number;
  ran: number;
  claimedJobId?: number | null;
  claimedType?: string | null;
  outcome?: string | null;
  error?: string | null;
  /** The tick's `skipped` reason, or null/omitted when the tick reached the claim path. */
  skipped?: string | null;
}): void {
  const at = args.at ?? new Date();
  const iso = at.toISOString();
  const claimed = args.claimedJobId != null;
  hb = {
    ...hb,
    lastCronTickAt: iso,
    lastTickAt: iso,
    lastPeak: args.peak,
    lastAiBlocked: args.aiBlocked,
    lastDueAi: args.dueAi,
    lastRan: args.ran,
    lastError: args.error ?? null,
    lastSkippedReason: args.skipped ?? null,
    ...(claimed
      ? {
          lastClaimAt: iso,
          lastClaimedJobId: args.claimedJobId ?? null,
          lastClaimedType: args.claimedType ?? null,
          lastOutcome: args.outcome ?? null,
        }
      : {}),
  };
}

export function recordRadiologyJobTickResult(args: {
  at?: Date;
  ran: Array<{ id: number; operationType: string; outcome: string }>;
  error?: string | null;
}): void {
  const at = args.at ?? new Date();
  const iso = at.toISOString();
  const ai = args.ran.find((r) => r.operationType === "ai_shadow_pipeline") ?? args.ran[0];
  hb = {
    ...hb,
    lastTickAt: iso,
    lastRan: args.ran.length,
    lastError: args.error ?? hb.lastError,
    ...(ai
      ? {
          lastClaimAt: iso,
          lastClaimedJobId: ai.id,
          lastClaimedType: ai.operationType,
          lastOutcome: ai.outcome,
        }
      : {}),
  };
}

export function getRadiologyJobConsumerHeartbeat(): RadiologyJobConsumerHeartbeat {
  return { ...hb };
}

export function deriveRadiologyJobConsumerHealth(
  snap: RadiologyJobConsumerHeartbeat,
  opts: {
    now?: Date;
    queueDepth: number;
    running: number;
    nightWindow: boolean;
    /**
     * Claimable (post–legacy-hold) due jobs. When provided, STARVED uses this
     * instead of raw queueDepth / lastDueAi so held legacy backlog cannot
     * paint the worker red.
     */
    eligibleDueAi?: number | null;
    /** Pre-cutover held pending+retrying (informational). */
    heldLegacyDue?: number | null;
    /**
     * Due jobs the operator's study-age window excludes from claiming. When this,
     * not a stall, is why nothing is claimed it must be named — the queue looks
     * full and the worker looks idle.
     */
    outOfWindowDue?: number | null;
    /** Label for the window that excludes them, e.g. `study age window last_48h (since …)`. */
    claimWindowLabel?: string;
  },
): { status: RadiologyJobConsumerStatus; detail: string } {
  const now = opts.now ?? new Date();
  const eligibleDue =
    opts.eligibleDueAi != null && Number.isFinite(opts.eligibleDueAi)
      ? Math.max(0, Math.floor(opts.eligibleDueAi))
      : null;
  const heldLegacy =
    opts.heldLegacyDue != null && Number.isFinite(opts.heldLegacyDue)
      ? Math.max(0, Math.floor(opts.heldLegacyDue))
      : 0;
  const outOfWindow =
    opts.outOfWindowDue != null && Number.isFinite(opts.outOfWindowDue)
      ? Math.max(0, Math.floor(opts.outOfWindowDue))
      : 0;
  // Prefer explicit eligible count; fall back to heartbeat lastDueAi then queueDepth.
  const dueForStarve =
    eligibleDue != null ? eligibleDue : (snap.lastDueAi ?? opts.queueDepth);

  if (!snap.registered) {
    return {
      status: "STOPPED",
      detail: "Overnight job consumer is not registered in this process — pending jobs will never be claimed",
    };
  }
  // A live running claim means the consumer already moved pending → running.
  // Do not call that STALE just because the tick waits on Ollama (up to 10 min).
  if (opts.running > 0) {
    return {
      status: "HEALTHY",
      detail: `Consumer polling; ${opts.running} job(s) running`,
    };
  }
  if (!snap.lastCronTickAt) {
    const registeredMs = snap.registeredAt ? now.getTime() - Date.parse(snap.registeredAt) : 0;
    if (registeredMs > STALE_MS) {
      return {
        status: "STOPPED",
        detail: "Consumer registered but has never polled — drain timer did not fire",
      };
    }
    return {
      status: "HEALTHY",
      detail: "Consumer registered; waiting for first drain tick",
    };
  }
  const tickAge = now.getTime() - Date.parse(snap.lastCronTickAt);
  if (tickAge > STALE_MS) {
    return {
      status: "STALE",
      detail: `Last consumer poll was ${Math.round(tickAge / 1000)}s ago (expected every 60s)`,
    };
  }
  // A paused lane still ticks every 60s, so it survives the STALE test above and
  // used to fall through to HEALTHY. Name the decline instead of the symptom.
  if (snap.lastSkippedReason === "overnight_paused") {
    return {
      status: "PAUSED",
      detail: "Overnight AI is paused by the operator — the drain polls but claims nothing until the pause is cleared",
    };
  }
  if (snap.lastSkippedReason === "ops_unreadable_fail_closed") {
    return {
      status: "OPS_UNREADABLE",
      detail: "Overnight AI holds on purpose because the ops controls could not be read (fail-closed) — jobs are not being claimed",
    };
  }
  if (snap.lastAiBlocked && snap.lastPeak && opts.queueDepth > 0 && opts.running === 0) {
    return {
      status: "PEAK_HOLD",
      detail: "Clinic peak hours — AI drain paused (concurrency 0); queued overnight jobs wait until peak ends",
    };
  }
  // Held-only backlog is expected after cutover — not STARVED. It is checked first
  // because a pre-cutover row is also, trivially, outside a rolling age window.
  if (
    opts.nightWindow
    && dueForStarve === 0
    && heldLegacy > 0
    && opts.running === 0
    && !snap.lastAiBlocked
  ) {
    return {
      status: "HELD_LEGACY",
      detail: `HELD LEGACY — ${heldLegacy} pre-cutover job(s) held; 0 eligible to claim (expected, healthy)`,
    };
  }
  // Due jobs the study-age window excludes are expected too — the drain is idle
  // by the operator's own setting, not starved. Say which setting.
  if (
    opts.nightWindow
    && dueForStarve === 0
    && outOfWindow > 0
    && opts.running === 0
    && !snap.lastAiBlocked
  ) {
    return {
      status: "OUT_OF_WINDOW",
      detail: `OUT OF WINDOW — ${outOfWindow} due job(s) older than ${opts.claimWindowLabel ?? "the configured study age window"}; 0 eligible to claim (widen the window, or release jobs by id)`,
    };
  }
  if (
    opts.nightWindow
    && dueForStarve > 0
    && opts.running === 0
    && !snap.lastAiBlocked
    && snap.lastRan === 0
  ) {
    return {
      status: "STARVED",
      detail: `${dueForStarve} eligible due AI job(s) and running=0 after a live poll that claimed nothing — claim path did not start a shadow job`,
    };
  }
  return {
    status: "HEALTHY",
    detail: snap.lastRan > 0
      ? `Consumer polling; last tick ran ${snap.lastRan} job(s)`
      : "Consumer polling every minute",
  };
}
