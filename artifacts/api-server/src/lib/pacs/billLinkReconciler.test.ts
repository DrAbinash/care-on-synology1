/**
 * The nightly bill-link reconciler's scheduling decision, tested without a
 * database.
 *
 * What is worth testing here is not the linking — that is
 * `xrayPrintForwardBillLink.request.test.ts`, against real rows. It is the four
 * answers that decide whether an automated pass over patient records happens at
 * all: has the slot arrived, does the owner's kill switch allow it, has today
 * already been done, and is another pass still running. Each is a way for a
 * scheduled job to be silently wrong, and each fires *without* touching a study,
 * so none of them is visible in the linking tests.
 *
 * Reads and writes go through the same in-memory relation the backup scheduler
 * tests use, so the `key = $1 AND category = $2` predicates are honoured rather
 * than waved through. That matters most for the at-most-once stamp: a mock that
 * answered every read with every row would report a stamp the code never wrote,
 * and a reconciler that ran all night would look exactly like one that ran once.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { insertRow, projectRows, selectRows, updateRows } from "../../testSupport/inMemoryRelation";

const harness = vi.hoisted(() => ({
  settingsRows: [] as Record<string, unknown>[],
  verifyCalls: [] as Array<{ from: string; to: string; actor: string }>,
  verifyImpl: null as null | ((from: string, to: string, actor: string) => Promise<unknown>),
  /** Stands in for a database that cannot answer a settings read. */
  readsThrow: false,
  idSeq: 1,
}));

vi.mock("@workspace/db", () => ({
  db: {
    select: (columns?: Record<string, unknown>) => ({
      from: (table: unknown) => ({
        where: (clause?: unknown) => ({
          limit: async (n: number) => {
            if (harness.readsThrow) throw new Error("database unreachable");
            const matched = selectRows(table, harness.settingsRows, clause);
            // Whole rows when the caller named no columns, as drizzle does.
            const projected = columns ? projectRows(matched, columns, table) : matched;
            return projected.slice(0, n);
          },
        }),
      }),
    }),
    insert: () => ({
      // The reconciler never reads the row back, so there is no `returning()` leg
      // here — unlike the backup ledger this harness was lifted from.
      values: async (values: Record<string, unknown>) => {
        if (harness.readsThrow) throw new Error("database unreachable");
        insertRow(harness.settingsRows, { ...values }, harness.idSeq++);
      },
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: async (clause?: unknown) => {
          if (harness.readsThrow) throw new Error("database unreachable");
          updateRows(harness.settingsRows, values, clause);
        },
      }),
    }),
  },
}));

vi.mock("./billingVsPacsSummary", () => ({
  verifyBillingVsPacsLinks: async (from: string, to: string, actor: string) => {
    harness.verifyCalls.push({ from, to, actor });
    if (!harness.verifyImpl) throw new Error("test did not install a verify implementation");
    return harness.verifyImpl(from, to, actor);
  },
}));

vi.mock("../logger", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {} },
}));

const OK_RESULT = { attempted: 4, linked: 2, alreadyLinked: 0, failed: 2, sampleFailures: [], summary: {} };

// 19:00 IST is 13:30 UTC on the same calendar day; the container clock is UTC.
const AT_SLOT = new Date("2026-11-18T13:30:00Z");
const BEFORE_SLOT = new Date("2026-11-18T13:00:00Z");
const LATE_SAME_DAY = new Date("2026-11-18T17:30:00Z"); // 23:00 IST the same evening
const NEXT_DAY = new Date("2026-11-19T13:31:00Z");

const ENABLED_KEY = "bill_link_reconciler_enabled";
const SLOT_KEY = "bill_link_reconciler_last_run_ist_date";

function putSetting(key: string, value: string, category = "pacs"): void {
  insertRow(harness.settingsRows, { key, value, category }, harness.idSeq++);
}

/** What the reconciler actually wrote, read straight out of the relation. */
function stampedSlot(): string | undefined {
  return harness.settingsRows.find((r) => r.key === SLOT_KEY)?.value as string | undefined;
}

/**
 * Run every promise the harness queued, without releasing the parked pass. A
 * macrotask is what does it: Node drains the whole microtask queue first, and
 * every settings read here settles on a microtask.
 */
function drain(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("bill-link reconciler scheduling", () => {
  beforeEach(() => {
    harness.settingsRows.length = 0;
    harness.verifyCalls.length = 0;
    harness.readsThrow = false;
    harness.idSeq = 1;
    harness.verifyImpl = async () => OK_RESULT;
    vi.resetModules();
  });

  const load = async () => await import("./billLinkReconciler");

  it("does nothing before 19:00 IST", async () => {
    const { runBillLinkReconcilerIfDue } = await load();
    expect(await runBillLinkReconcilerIfDue(BEFORE_SLOT)).toEqual({ ran: false, reason: "before-slot" });
    expect(harness.verifyCalls).toHaveLength(0);
  });

  it("runs at the slot over yesterday and today, under its own actor", async () => {
    const { runBillLinkReconcilerIfDue } = await load();
    const outcome = await runBillLinkReconcilerIfDue(AT_SLOT);

    expect(outcome).toEqual({
      ran: true,
      from: "2026-11-17",
      to: "2026-11-18",
      attempted: 4,
      linked: 2,
      alreadyLinked: 0,
      failed: 2,
    });
    // The actor is what separates a machine link from the desk pressing Verify in
    // the audit trail, so it is part of the contract rather than a label.
    expect(harness.verifyCalls).toEqual([{ from: "2026-11-17", to: "2026-11-18", actor: "bill-link-reconciler" }]);
    expect(stampedSlot()).toBe("2026-11-18");
  });

  it("runs once per day however many ticks pass afterwards", async () => {
    const { runBillLinkReconcilerIfDue } = await load();
    expect((await runBillLinkReconcilerIfDue(AT_SLOT)).ran).toBe(true);
    // Later ticks the same evening are the normal case — this is checked every minute.
    expect(await runBillLinkReconcilerIfDue(LATE_SAME_DAY)).toEqual({ ran: false, reason: "already-run-today" });
    expect(harness.verifyCalls).toHaveLength(1);
  });

  it("runs again the next day, on the IST date rather than a row count", async () => {
    const { runBillLinkReconcilerIfDue } = await load();
    await runBillLinkReconcilerIfDue(AT_SLOT);
    const outcome = await runBillLinkReconcilerIfDue(NEXT_DAY);
    if (!outcome.ran) throw new Error(`expected a run, got ${JSON.stringify(outcome)}`);
    expect(outcome.from).toBe("2026-11-18");
    expect(outcome.to).toBe("2026-11-19");
    expect(stampedSlot()).toBe("2026-11-19");
  });

  it("catches up when the container was down at 19:00", async () => {
    // The slot is "has 19:00 passed today", not "is it 19:00", so a NAS restart
    // at 18:55 still reconciles when the API comes back at 23:00.
    const { runBillLinkReconcilerIfDue } = await load();
    expect((await runBillLinkReconcilerIfDue(LATE_SAME_DAY)).ran).toBe(true);
    expect(harness.verifyCalls).toHaveLength(1);
  });

  it.each(["false", "0", "off"])("stops for the owner with %s in pacs_settings", async (value) => {
    putSetting(ENABLED_KEY, value);
    const { runBillLinkReconcilerIfDue } = await load();
    expect(await runBillLinkReconcilerIfDue(AT_SLOT)).toEqual({ ran: false, reason: "disabled" });
    expect(harness.verifyCalls).toHaveLength(0);
    // A skipped day must not consume the day, so switching back on still runs.
    expect(stampedSlot()).toBeUndefined();
  });

  it("runs when the setting says true, which is what an absent row means too", async () => {
    const { isBillLinkReconcilerEnabled, runBillLinkReconcilerIfDue } = await load();
    expect(await isBillLinkReconcilerEnabled()).toBe(true);
    putSetting(ENABLED_KEY, "true");
    expect(await isBillLinkReconcilerEnabled()).toBe(true);
    expect((await runBillLinkReconcilerIfDue(AT_SLOT)).ran).toBe(true);
  });

  it("refuses to run when it cannot read its own kill switch", async () => {
    // Fail-closed on purpose: a setting the code cannot see must not default to
    // "keep doing the thing the owner may have just tried to stop".
    harness.readsThrow = true;
    const { isBillLinkReconcilerEnabled, runBillLinkReconcilerIfDue } = await load();
    expect(await isBillLinkReconcilerEnabled()).toBe(false);
    expect(await runBillLinkReconcilerIfDue(AT_SLOT)).toEqual({ ran: false, reason: "disabled" });
    expect(harness.verifyCalls).toHaveLength(0);
  });

  it("leaves the day unclaimed when the pass throws, so the next tick retries", async () => {
    harness.verifyImpl = async () => {
      throw new Error("boom");
    };
    const { runBillLinkReconcilerIfDue } = await load();
    expect(await runBillLinkReconcilerIfDue(AT_SLOT)).toEqual({ ran: false, reason: "failed" });
    expect(stampedSlot()).toBeUndefined();
  });

  it("never overlaps itself, because two passes could claim the same unlinked bill", async () => {
    // Held in an object, not a bare `let`: TypeScript ignores assignments made
    // inside a callback, so a `let` set here stays narrowed to `null` and the
    // `throw` guard below would leave it typed as `never`.
    const parked: { release: ((value: unknown) => void) | null } = { release: null };
    harness.verifyImpl = () =>
      new Promise((resolve) => {
        parked.release = resolve;
      });

    const { runBillLinkReconcilerIfDue } = await load();
    const first = runBillLinkReconcilerIfDue(AT_SLOT);
    const second = await runBillLinkReconcilerIfDue(AT_SLOT);

    // The first call is deliberately NOT awaited: it is still suspended at the
    // kill-switch and slot reads, which is exactly the window a real second tick
    // falls into. Letting it reach the linking call is therefore a separate step,
    // not something the assertion above implies.
    await drain();

    expect(second).toEqual({ ran: false, reason: "already-running" });
    // One call into the loop, not two. The day stamp cannot be what refused the
    // second one here — it is only written after a pass completes, and this pass
    // is still parked mid-flight.
    expect(harness.verifyCalls).toHaveLength(1);

    if (!parked.release) throw new Error("the pass never started");
    parked.release(OK_RESULT);
    expect((await first).ran).toBe(true);
    // And the guard releases afterwards rather than wedging the job forever. The
    // parking implementation goes first: it exists to hold one pass mid-flight,
    // and the next tick has to be a pass that actually finishes.
    harness.verifyImpl = async () => OK_RESULT;
    expect((await runBillLinkReconcilerIfDue(NEXT_DAY)).ran).toBe(true);
  });

  it("reads its settings from the pacs category only", async () => {
    // A row of the same name in another category is a different setting: the MWL
    // kill switch already lives under "mwl", and a collision would let one switch
    // stop the other's job.
    putSetting(ENABLED_KEY, "false", "mwl");
    const { isBillLinkReconcilerEnabled } = await load();
    expect(await isBillLinkReconcilerEnabled()).toBe(true);
    putSetting(ENABLED_KEY, "false");
    expect(await isBillLinkReconcilerEnabled()).toBe(false);
  });

  it("keeps its slot read in the same category it stamps", async () => {
    putSetting(SLOT_KEY, "2026-11-18", "mwl");
    const { runBillLinkReconcilerIfDue } = await load();
    // The stamp under "mwl" must not be read as "already done today".
    expect((await runBillLinkReconcilerIfDue(AT_SLOT)).ran).toBe(true);
    expect(harness.verifyCalls).toHaveLength(1);
  });
});
