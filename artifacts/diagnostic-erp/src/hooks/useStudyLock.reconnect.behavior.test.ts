/**
 * The study lock must survive a transport failure it did not cause.
 *
 * Measured on the 28 Nov cutover: two `POST /api/radiology/worklist-lock/15048/heartbeat`
 * answered 502 inside a 77-second window. `fetchApi` had already spent its own
 * three retries by then, so the hook was the last line of defence — and the
 * heartbeat effect was gated on `status === "mine"`. A 502 set "connection-lost",
 * which tore the interval down and never re-armed it, so the lock lapsed at its
 * 300 s TTL while the radiologist kept reporting, and the workspace sat under a
 * red "Lock lost — connection issue" bar (WorkspaceTopBar.tsx:946 → `lockLost`
 * → useWorkspaceClinicalUi.tsx:968 → the finalize block in
 * voiceSafetyPolicy.ts:144) until a human pressed Reclaim.
 *
 * Four rules, witnessed at runtime rather than by grepping the file:
 *   • a transport failure is not a verdict — the loop keeps asking, and heals;
 *   • it re-issues the CALL THAT FAILED, so a retry can never take a study the
 *     server has since handed to someone else;
 *   • only the SERVER's EXPIRED / NOT_OWNED answer ends the loop — no auto-steal;
 *   • the fast retry is bounded, and `online` / a visible tab shortcut it.
 *
 * No jsdom: ReactDOM mounts a null-rendering probe over a stub window whose
 * setInterval is instrumented, so "what pace is armed next" is a readable
 * number, not an inference (same probe pattern as
 * useSmartDictation.studyBinding.behavior.test.ts).
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useStudyLock, type StudyLockView } from "./useStudyLock";

const transport = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("@/lib/fetchApi", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/fetchApi")>(),
  api: transport,
}));

const TTL = 300;
const HEARTBEAT_MS = (TTL * 1000) / 3; // 100 s — the pace the server's TTL asks for
const FAST_MS = 5_000;
const FAST_LIMIT = 12;
const STUDY = 15048;
const OTHER = 15049;

type Response = { success: boolean; outcome: string; lock: StudyLockView | null };

function lockFor(worklistId: number): StudyLockView {
  return {
    worklistId,
    status: "REPORTING",
    patientId: 7,
    assignedRadiologist: null,
    lockUserId: 3,
    lockUserName: "Dr Me",
    lockTime: null,
    lockLastActivityAt: null,
    lockExpiresAt: new Date(Date.now() + TTL * 1000).toISOString(),
    lockTtlSeconds: TTL,
  };
}

function answer(outcome: string, worklistId = STUDY): Response {
  return { success: true, outcome, lock: outcome === "LOCKED_BY_OTHER" || outcome === "EXPIRED" ? { ...lockFor(worklistId), lockUserId: 9, lockUserName: "Dr Other" } : lockFor(worklistId) };
}

const ok = (outcome: string, worklistId?: number) => async () => answer(outcome, worklistId);
const down = () => Promise.reject(new Error("Server temporarily unavailable (502)"));

function pathOf(call: unknown[]): string {
  return String(call[0]);
}
function legOf(path: string): string {
  return path.split("/").pop() ?? path;
}

let root: Root;
let intervals: { id: number; cb: () => void; ms: number }[];
let nextTimerId = 1;
let env: { window: EventTarget & Record<string, any>; document: EventTarget & Record<string, any> };
type Hook = ReturnType<typeof useStudyLock>;
let result: Hook;

function Probe({ studyId }: { studyId: number | undefined }) {
  result = useStudyLock(studyId, { enabled: true });
  return null;
}

async function flush() {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

/** The legs the hook asked for, in order — "claim" / "heartbeat" / "release". */
function legs(): string[] {
  return transport.post.mock.calls.map((c) => legOf(pathOf(c)));
}

/** The interval pace currently armed. Empty means the loop is dead. */
function armed(): number[] {
  return intervals.map((t) => t.ms);
}

async function render(studyId: number | undefined = STUDY) {
  await act(async () => {
    root.render(createElement(Probe, { studyId }));
    await flush();
  });
}

/** Fire the armed timer once and let its response land. */
async function tick(index = 0) {
  const timer = intervals[index];
  if (!timer) throw new Error(`no timer armed (armed=${JSON.stringify(armed())}, legs=${legs().join(",")})`);
  await act(async () => {
    timer.cb();
    await flush();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  transport.post.mockReset();
  intervals = [];
  const document = Object.assign(new EventTarget(), {
    nodeType: 9,
    activeElement: null,
    documentElement: null,
    visibilityState: "visible",
  });
  const window = Object.assign(new EventTarget(), {
    document,
    HTMLIFrameElement: class {},
    setInterval: (cb: () => void, ms: number) => {
      const id = nextTimerId++;
      intervals.push({ id, cb, ms });
      return id;
    },
    clearInterval: (id: number) => {
      intervals = intervals.filter((t) => t.id !== id);
    },
  });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  env = { window, document };
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
  });
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  vi.unstubAllGlobals();
});

describe("a transport failure is not a verdict about the lock", () => {
  it("one 502 on a heartbeat heals itself, with no human pressing Reclaim", async () => {
    transport.post.mockImplementationOnce(ok("CLAIMED"));
    await render();
    expect(result.status).toBe("mine");
    expect(armed()).toEqual([HEARTBEAT_MS]);

    // The cutover: nginx answers 502 after fetchApi's own retries are spent.
    transport.post.mockImplementationOnce(down);
    await tick();
    expect(legs()).toEqual(["claim", "heartbeat"]);
    expect(result.status).toBe("connection-lost");
    // The loop is still alive, and it is asking sooner than the heartbeat pace.
    expect(armed()).toEqual([FAST_MS]);

    // The LAN comes back. Nothing else happens — no press, no navigation.
    transport.post.mockImplementation(ok("REFRESHED"));
    await tick();
    expect(result.status).toBe("mine");
    expect(armed()).toEqual([HEARTBEAT_MS]);
  });

  it("the lock view keeps its server-side expiry across the outage", async () => {
    transport.post.mockImplementationOnce(ok("CLAIMED"));
    await render();
    const expires = result.expiresAt;
    expect(expires).not.toBeNull();

    transport.post.mockImplementationOnce(down);
    await tick();
    expect(result.status).toBe("connection-lost");
    // Not cleared, not re-derived from a client clock: still what the server said.
    expect(result.expiresAt).toBe(expires);
    expect(result.ownerName).toBe("Dr Me");
  });

  it("an outcome the hook does not recognise is retried, not frozen", async () => {
    transport.post.mockImplementationOnce(ok("CLAIMED"));
    await render();
    transport.post.mockImplementationOnce(ok("SOMETHING_NEW"));
    await tick();
    expect(result.status).toBe("connection-lost");
    expect(armed()).toEqual([FAST_MS]);

    transport.post.mockImplementation(ok("REFRESHED"));
    await tick();
    expect(result.status).toBe("mine");
  });
});

describe("a retry re-issues the call that failed, so it can never steal", () => {
  it("a claim that never reached the server is retried as a claim", async () => {
    transport.post.mockImplementationOnce(down);
    await render();
    expect(result.status).toBe("connection-lost");
    expect(legs()).toEqual(["claim"]);

    transport.post.mockImplementationOnce(ok("CLAIMED"));
    await tick();
    expect(legs()).toEqual(["claim", "claim"]);
    expect(result.status).toBe("mine");
  });

  it("a colleague took the study in the meantime, and the retry accepts that", async () => {
    // The study was free when we opened it; the claim was lost; someone else
    // claimed it during our outage. Retrying the claim must land on the
    // server's LOCKED_BY_OTHER, not on a local assumption that we still hold it.
    transport.post.mockImplementationOnce(down);
    await render();
    transport.post.mockImplementationOnce(ok("LOCKED_BY_OTHER"));
    await tick();
    expect(legs()).toEqual(["claim", "claim"]);
    expect(result.status).toBe("locked-by-other");
    expect(result.ownerName).toBe("Dr Other");
    // Terminal: a human decides what to do about a colleague's study.
    expect(armed()).toEqual([]);
  });
});

describe("only the server may say the lock is lost", () => {
  it("an EXPIRED heartbeat stops the loop instead of auto-reclaiming", async () => {
    transport.post.mockImplementationOnce(ok("CLAIMED"));
    await render();
    transport.post.mockImplementationOnce(ok("EXPIRED"));
    await tick();
    expect(result.status).toBe("expired-lost");
    // Dead loop: someone else may be mid-claim, so only a press may take it.
    expect(armed()).toEqual([]);

    transport.post.mockImplementationOnce(ok("CLAIMED"));
    await act(async () => { result.claim(); await flush(); });
    expect(legs()).toEqual(["claim", "heartbeat", "claim"]);
    expect(result.status).toBe("mine");
    expect(armed()).toEqual([HEARTBEAT_MS]);
  });

  it("a NOT_OWNED heartbeat is the same terminal verdict", async () => {
    transport.post.mockImplementationOnce(ok("CLAIMED"));
    await render();
    transport.post.mockImplementationOnce(ok("NOT_OWNED"));
    await tick();
    expect(result.status).toBe("expired-lost");
    expect(armed()).toEqual([]);
  });
});

describe("the retry is bounded, and recoverable signals shorten it", () => {
  it("twelve fast probes, then the server's own heartbeat pace", async () => {
    transport.post.mockImplementationOnce(ok("CLAIMED"));
    await render();
    transport.post.mockImplementation(down);

    await tick(); // the heartbeat that failed
    for (let i = 0; i < FAST_LIMIT - 1; i++) await tick();
    expect(armed()).toEqual([FAST_MS]);
    await tick();
    expect(armed()).toEqual([HEARTBEAT_MS]);
    // 1 claim + 1 failed heartbeat + 12 fast probes, and not one more.
    expect(transport.post.mock.calls.length).toBe(1 + 1 + FAST_LIMIT);

    // Still probing, just quietly — a laptop that woke after midnight recovers.
    transport.post.mockImplementation(ok("REFRESHED"));
    await tick();
    expect(result.status).toBe("mine");
    expect(armed()).toEqual([HEARTBEAT_MS]);
  });

  it("the browser coming back online probes now, not on the interval", async () => {
    transport.post.mockImplementationOnce(ok("CLAIMED"));
    await render();
    transport.post.mockImplementationOnce(down);
    await tick();
    expect(result.status).toBe("connection-lost");
    const before = transport.post.mock.calls.length;

    transport.post.mockImplementation(ok("REFRESHED"));
    await act(async () => {
      env.window.dispatchEvent(new Event("online"));
      await flush();
    });
    expect(transport.post.mock.calls.length).toBe(before + 1);
    expect(result.status).toBe("mine");
  });

  it("a tab made visible again probes, and a hidden one does not", async () => {
    transport.post.mockImplementationOnce(ok("CLAIMED"));
    await render();
    transport.post.mockImplementationOnce(down);
    await tick();
    const before = transport.post.mock.calls.length;

    env.document.visibilityState = "hidden";
    await act(async () => {
      env.document.dispatchEvent(new Event("visibilitychange"));
      await flush();
    });
    expect(transport.post.mock.calls.length).toBe(before);

    env.document.visibilityState = "visible";
    transport.post.mockImplementation(ok("REFRESHED"));
    await act(async () => {
      env.document.dispatchEvent(new Event("visibilitychange"));
      await flush();
    });
    expect(result.status).toBe("mine");
  });

  it("a probe that is still outstanding is not stacked behind it", async () => {
    transport.post.mockImplementationOnce(ok("CLAIMED"));
    await render();

    let release: (r: Response) => void = () => {};
    transport.post.mockImplementationOnce(() => new Promise<Response>((yes) => { release = yes; }));
    const timer = intervals[0];
    await act(async () => { timer.cb(); });
    expect(result.status).toBe("mine"); // no answer yet
    expect(transport.post.mock.calls.length).toBe(2);

    // The fast loop would fire twice more in this window; the socket is one deep.
    await tick();
    await tick();
    expect(transport.post.mock.calls.length).toBe(2);

    await act(async () => { release(answer("EXPIRED")); await flush(); });
    expect(result.status).toBe("expired-lost");
    expect(transport.post.mock.calls.length).toBe(2);
  });
});

describe("the loop obeys the study on screen", () => {
  it("a late answer for a study that is no longer current never heals it", async () => {
    let release: (r: Response) => void = () => {};
    transport.post.mockImplementationOnce(() => new Promise<Response>((yes) => { release = yes; }));
    await render(STUDY);
    expect(legs()).toEqual(["claim"]);
    expect(result.status).toBe("claiming");

    // Navigation while study A's claim is still in flight.
    transport.post.mockImplementationOnce(ok("CLAIMED", OTHER));
    await render(OTHER);
    expect(result.status).toBe("mine");
    expect(result.lockView?.worklistId).toBe(OTHER);

    await act(async () => { release(answer("REFRESHED", STUDY)); await flush(); });
    // Dropped: the bar keeps reporting the study on screen, not a claim for the
    // one that was left behind.
    expect(result.status).toBe("mine");
    expect(result.lockView?.worklistId).toBe(OTHER);
    expect(armed()).toEqual([HEARTBEAT_MS]);
  });

  it("unmounting stops every probe", async () => {
    transport.post.mockImplementationOnce(ok("CLAIMED"));
    await render();
    transport.post.mockImplementationOnce(down);
    await tick();
    expect(armed()).toEqual([FAST_MS]);

    await act(async () => { root.unmount(); });
    expect(armed()).toEqual([]);
    expect(transport.post.mock.calls.length).toBe(2);
  });

  it("the legs stay the four the hook owns, on the study that is current", async () => {
    transport.post.mockImplementationOnce(ok("CLAIMED"));
    await render();
    transport.post.mockImplementationOnce(down);
    await tick();
    await tick();
    for (const call of transport.post.mock.calls) {
      expect(pathOf(call)).toContain(`/api/radiology/worklist-lock/${STUDY}/`);
    }
    expect(legs()).toEqual(["claim", "heartbeat", "heartbeat"]);
  });
});
