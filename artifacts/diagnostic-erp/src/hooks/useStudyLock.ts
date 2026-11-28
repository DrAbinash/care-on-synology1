import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/fetchApi";

/**
 * useStudyLock — Ticket M1.6A: owns the canonical workspace's study lock.
 *
 * Lifecycle: claims the study when it becomes current (visible in the status
 * bar — never silent), heartbeats on a bounded interval while the lock is
 * held (default TTL 300s → refresh every TTL/3, floor 30s), stops on
 * unmount / study change / finalize, releases explicitly when the page
 * navigates away safely, and treats SERVER EXPIRY as authoritative — a
 * closed browser or dead network simply stops heartbeating and the lock
 * lapses for others to reclaim.
 *
 * A TRANSPORT failure is not a server verdict, so it never ends the loop: the
 * timer re-issues whichever call failed, fast for the first minute and then at
 * the heartbeat pace, until the server answers. Only its EXPIRED / NOT_OWNED
 * reply makes the lock "lost".
 *
 * Every response is guarded against study switches: a reply for a study
 * that is no longer current is ignored (stale-async, Phase 7).
 */

export type StudyLockStatus =
  | "idle"            // no study / lock feature not engaged yet
  | "claiming"
  | "mine"
  | "locked-by-other"
  | "expired-lost"    // we held it, heartbeat lapsed/expired — reclaim needed
  | "completed"       // study already REPORT_FINAL/DELIVERED — no claim needed
  | "connection-lost" // heartbeat/claim unreachable — lock may expire
  | "not-found";

export interface StudyLockView {
  worklistId: number;
  status: string;
  patientId: number | null;
  assignedRadiologist: string | null;
  lockUserId: number | null;
  lockUserName: string | null;
  lockTime: string | null;
  lockLastActivityAt: string | null;
  lockExpiresAt: string | null;
  lockTtlSeconds: number;
}

interface LockApiResult {
  success: boolean;
  outcome: string;
  lock: StudyLockView | null;
}

/** The two calls that can fail at the transport level, and must be re-issued
 *  as themselves: a retried CLAIM can only take a free study, a retried
 *  HEARTBEAT can only refresh one we already hold. Neither steals. Written out
 *  as literal paths because "the hook owns the lock transport" is pinned
 *  (canonicalWorkspaceRouting.test.ts) and a built path would hide it. */
type LockTransport = "claim" | "heartbeat";

const LOCK_PATH: Record<LockTransport, (target: number) => string> = {
  claim: (target) => `/api/radiology/worklist-lock/${target}/claim`,
  heartbeat: (target) => `/api/radiology/worklist-lock/${target}/heartbeat`,
};

const MIN_HEARTBEAT_MS = 30_000;
const DEFAULT_HEARTBEAT_MS = 100_000; // TTL default 300s / 3
const RECONNECT_PROBE_MS = 5_000;
/** ~60 s of fast probes, then drop to the heartbeat pace so a laptop that has
 *  been asleep for hours keeps its recovery path without hammering a dead NAS. */
const FAST_PROBE_LIMIT = 12;

function heartbeatIntervalMs(ttlSeconds: number | null | undefined): number {
  return ttlSeconds != null && Number.isFinite(ttlSeconds)
    ? Math.max(MIN_HEARTBEAT_MS, Math.floor((ttlSeconds * 1000) / 3))
    : DEFAULT_HEARTBEAT_MS;
}

export function useStudyLock(studyId: number | undefined, opts: { enabled: boolean }) {
  const { enabled } = opts;
  const [status, setStatus] = useState<StudyLockStatus>("idle");
  const [lockView, setLockView] = useState<StudyLockView | null>(null);
  /** The study every in-flight request belongs to — replies for any other
   *  study are dropped (stale-async guard). */
  const activeStudyRef = useRef<number | undefined>(undefined);
  const heartbeatTimerRef = useRef<number | null>(null);
  /** Non-null exactly while `status === "connection-lost"`: the call the
   *  reconnect loop owes the server. */
  const retryTransportRef = useRef<LockTransport | null>(null);
  /** State, not a ref, because crossing the fast-probe budget has to re-arm the
   *  timer at the slower pace. */
  const [reconnectProbes, setReconnectProbes] = useState(0);
  /** One outstanding call at a time: a fetch that hangs (rather than answering
   *  502) must not turn a 5 s probe loop into a pile-up. */
  const inFlightRef = useRef(false);
  const statusRef = useRef<StudyLockStatus>("idle");
  statusRef.current = status;

  const stopHeartbeat = useCallback(() => {
    if (heartbeatTimerRef.current != null) {
      window.clearInterval(heartbeatTimerRef.current);
      heartbeatTimerRef.current = null;
    }
  }, []);

  const applyOutcome = useCallback((forStudy: number, result: LockApiResult | null, transport: LockTransport) => {
    if (activeStudyRef.current !== forStudy) return; // stale — a different study is current now
    if (!result) {
      // Nothing is known to have changed server-side: the draft text is
      // untouched and the lock may well still be ours. Measured on the 28 Nov
      // cutover — two heartbeat POSTs answered 502 inside a 77 s window, and a
      // loop that stopped there let a still-valid lock lapse at its 300 s TTL
      // while the radiologist kept reporting.
      retryTransportRef.current = transport;
      setStatus("connection-lost");
      return;
    }
    retryTransportRef.current = null;
    setReconnectProbes(0);
    setLockView(result.lock);
    switch (result.outcome) {
      case "CLAIMED":
      case "ALREADY_OWNED":
      case "EXPIRED_AND_RECLAIMED":
      case "REFRESHED":
        setStatus("mine");
        break;
      case "LOCKED_BY_OTHER":
        setStatus("locked-by-other");
        break;
      case "COMPLETED":
        setStatus("completed");
        break;
      case "NOT_FOUND":
        setStatus("not-found");
        break;
      case "EXPIRED":
      case "NOT_OWNED":
        // Our lock lapsed (heartbeat came back too late). Do NOT auto-steal:
        // the radiologist explicitly reclaims — someone else may be mid-claim.
        setStatus(transport === "heartbeat" ? "expired-lost" : "idle");
        break;
      default:
        // The server answered something unrecognised. Ask again rather than
        // freezing the bar: this stays a transport-shaped failure, so the
        // reconnect loop keeps running and a later good answer still heals it.
        retryTransportRef.current = transport;
        setStatus("connection-lost");
    }
  }, []);

  const postLock = useCallback(async (transport: LockTransport, target: number) => {
    let result: LockApiResult | null = null;
    inFlightRef.current = true;
    try {
      // Typed outcomes always arrive on 200 (transport errors only throw).
      // fetchApi has already spent its own retries by the time it throws here.
      result = await api.post<LockApiResult>(LOCK_PATH[transport](target), {});
    } catch {
      result = null;
    } finally {
      inFlightRef.current = false;
    }
    applyOutcome(target, result, transport);
  }, [applyOutcome]);

  const claim = useCallback(async (forStudy?: number) => {
    const target = forStudy ?? activeStudyRef.current;
    if (target == null) return;
    setStatus((prev) => (prev === "mine" ? prev : "claiming"));
    await postLock("claim", target);
  }, [postLock]);

  /** One turn of the timer. Dispatches on refs, not on a captured status, so a
   *  tick that fires between a response and the re-render it causes cannot send
   *  a request for a state that has already moved on. */
  const probe = useCallback(() => {
    const target = activeStudyRef.current;
    if (target == null || inFlightRef.current) return;
    const owed = retryTransportRef.current;
    if (owed) setReconnectProbes((n) => n + 1);
    else if (statusRef.current !== "mine") return;
    void postLock(owed ?? "heartbeat", target);
  }, [postLock]);

  /** Explicit safe release (navigation away). Fire-and-forget: on failure the
   *  TTL expiry cleans up; nothing else depends on the response. */
  const release = useCallback((forStudy?: number) => {
    const target = forStudy ?? activeStudyRef.current;
    if (target == null || statusRef.current !== "mine") return;
    void api.post(`/api/radiology/worklist-lock/${target}/release`, {}).catch(() => { /* expiry is authoritative */ });
  }, []);

  const forceRelease = useCallback(async (reason: string | null): Promise<boolean> => {
    const target = activeStudyRef.current;
    if (target == null) return false;
    try {
      await api.post(`/api/radiology/worklist-lock/${target}/force-release`, { reason });
      await claim(target);
      return true;
    } catch {
      return false;
    }
  }, [claim]);

  // Claim on study entry; stop + reset on study change/unmount.
  useEffect(() => {
    activeStudyRef.current = studyId;
    stopHeartbeat();
    retryTransportRef.current = null;
    setReconnectProbes(0);
    setLockView(null);
    if (studyId == null || !enabled) {
      setStatus("idle");
      return;
    }
    void claim(studyId);
    return () => {
      stopHeartbeat();
    };
  }, [studyId, enabled, claim, stopHeartbeat]);

  // The timer holds the study open in BOTH live states: refreshing a lock we
  // hold, and asking again after a transport failure. Only a SERVER verdict
  // (expired-lost, locked-by-other, completed, not-found) ends it.
  useEffect(() => {
    stopHeartbeat();
    if (studyId == null || !enabled) return;
    const recovering = status === "connection-lost";
    if (status !== "mine" && !recovering) return;
    const intervalMs = recovering && reconnectProbes < FAST_PROBE_LIMIT
      ? RECONNECT_PROBE_MS
      : heartbeatIntervalMs(lockView?.lockTtlSeconds);
    heartbeatTimerRef.current = window.setInterval(() => { probe(); }, intervalMs);
    return stopHeartbeat;
  }, [studyId, enabled, status, reconnectProbes, lockView?.lockTtlSeconds, probe, stopHeartbeat]);

  // Recovery signals: a NIC coming back or the tab becoming visible again must
  // answer now instead of waiting out the probe interval.
  useEffect(() => {
    if (status !== "connection-lost") return;
    const wake = () => probe();
    const onVisibility = () => {
      if (document.visibilityState !== "hidden") probe();
    };
    window.addEventListener("online", wake);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("online", wake);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [status, probe]);

  return {
    status,
    lockView,
    ownerName: lockView?.lockUserName ?? null,
    ownerId: lockView?.lockUserId ?? null,
    expiresAt: lockView?.lockExpiresAt ?? null,
    claim: () => claim(),
    release,
    forceRelease,
  };
}
