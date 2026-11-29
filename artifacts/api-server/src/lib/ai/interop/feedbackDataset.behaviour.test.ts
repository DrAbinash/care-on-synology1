/**
 * What order the AI feedback dataset export emits its records in.
 *
 * `getFeedbackDataset` backs `GET /api/ai/interop/feedback-dataset` (admin-gated:
 * routes/aiInterop.ts:132, mounted at routes/index.ts:797 behind staff auth and the
 * /radiology permission). The route hands the object to `res.json` verbatim and no
 * frontend fetches it, so the response body is the readable form of this dataset —
 * and `buildFeedbackDataset` pushes records in the order it is handed and sorts
 * nothing, so the service's SELECT was the whole order contract. It specified none.
 *
 * Measured on a scratch Postgres, and published as ranges over repeated trials rather than single
 * samples, because a rerun of the first probe's headline number came back different (tmp-fbd-race2.cjs
 * and tmp-fbd-evidence.cjs, neither committed; five reads per stage inside each trial). Concurrency
 * alone is enough, in the shape the app uses — one single-row INSERT per press: 4 backends × 250 rows
 * left 975–994 of their 1,000 rows at a different index than an id-sorted read puts them, in all five
 * trials (2 backends: 0–493 of 500; 8: 1,712–1,981 of 2,000). Rewriting rows in a 6,000-row fixture
 * moved 5,999 of 6,000 off position, the same figure in each of three trials, and a delete followed by
 * VACUUM left 4,499 of 4,500 there. A single-stream fresh load was the one ordered case (0), and the
 * five reads agreed inside every trial, so this is a stable wrong order rather than a flaky one: the
 * record order tracks the table's physical layout, so two exports of the same logical data differ in
 * nearly every line — which is the only reason to take two.
 *
 * What the app does today, because it bounds the harm: feedback rows are only ever INSERTed
 * (draftService.ts:111, one per request) and the panel's accept-all posts them through an awaited
 * loop (AiDraftPanel.tsx:122), so one study's own rows do keep their insertion order. The unfiltered
 * read of this endpoint — the whole table, every study and station — does not.
 *
 * One measurement trap, because it is how the first pass got the attribution wrong: a read of ONLY
 * the rewritten rows came back perfectly id-ordered (0 of 1,500, in all three trials), since an UPDATE
 * appends new tuple versions in scan order. The divergence lives in a mixed read, which is what this
 * endpoint's unfiltered form is: every study and every station in one response.
 *
 * The case below reproduces that mixed shape with a deliberately tiny fixture: update half the rows
 * and their new versions are appended, so a seq scan yields them after the untouched ones. With the
 * ORDER BY removed, `emits records in creation order` is the assertion that fails, and it fails on
 * 20 of the 24 rows: the export comes back k0,k2,k4,k6,k8,k10,k1,k3,k5,k7,k9,k12,k14,k16,k18,k20,
 * k11,k13,k15,k17,k19,k21,k22,k23 — updated tuples surfacing in runs after the untouched ones —
 * where an id-sorted read gives k0…k23. Both sequences read straight from the database, not inferred.
 */
import { randomUUID } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { db } from "@workspace/db";
import { aiDraftFeedbackTable } from "@workspace/db/schema";
import { and, asc, eq } from "drizzle-orm";
import { getFeedbackDataset } from "./interopService";
import { hasDatabaseUrl } from "../../../testSupport/apiTestApp";

const SUITE = hasDatabaseUrl() ? describe : describe.skip;

const marker = `vitest-fbd-${randomUUID().slice(0, 8)}`;
const UID = `1.2.840.fbd.${marker}`;
const ROWS = 24;
const HALF = ROWS / 2;

async function idOrder(): Promise<string[]> {
  const rows = await db
    .select({ id: aiDraftFeedbackTable.id, findingKey: aiDraftFeedbackTable.findingKey })
    .from(aiDraftFeedbackTable)
    .where(eq(aiDraftFeedbackTable.studyInstanceUid, UID))
    .orderBy(asc(aiDraftFeedbackTable.id));
  return rows.map((r) => r.findingKey ?? "");
}

SUITE("the feedback dataset export is ordered by the query, not by the heap", () => {
  beforeAll(async () => {
    for (let i = 0; i < ROWS; i++) {
      await db.insert(aiDraftFeedbackTable).values({
        draftId: 900001,
        studyInstanceUid: UID,
        // Alternating actions so the rewritten half is interleaved by id, not contiguous, and
        // so `accept` rows stay untouched: wasEdited is action==="edit" OR edited_text set.
        action: i % 2 ? "ignore" : "accept",
        // Un-padded on purpose: k0, k1, k10, k11 … is not the order these rows were created
        // in, so a lexicographic sort anywhere in this path fails the order assertion below
        // instead of hiding behind keys that happen to sort the same way ids do.
        findingKey: `k${i}`,
        promptVersion: "p-1",
        modelVersion: "m-1",
      } as any);
    }
    // The perturbation: every `ignore` row gets text, so Postgres moves those tuple versions
    // to the end of the heap while their ids stay scattered through the sequence.
    await db
      .update(aiDraftFeedbackTable)
      .set({ editedText: "reworded after the draft was accepted" })
      .where(and(eq(aiDraftFeedbackTable.studyInstanceUid, UID), eq(aiDraftFeedbackTable.action, "ignore")));
  }, 180_000);

  afterAll(async () => {
    await db.delete(aiDraftFeedbackTable).where(eq(aiDraftFeedbackTable.studyInstanceUid, UID)).catch(() => {});
  });

  it("emits records in creation order after the table has been edited", async () => {
    const dataset = await getFeedbackDataset({ studyInstanceUid: UID });
    expect(dataset.records).toHaveLength(ROWS);
    // Before the ORDER BY this is what fails: the seq scan returns the untouched rows first
    // and the updated ones last, so the emitted keys run evens-then-odds.
    expect(dataset.records.map((r) => r.findingKey)).toEqual(await idOrder());
  });

  it("is judged against a table that was really rewritten", async () => {
    // Keeps the case above from going vacuous: if the UPDATE matched nothing, the heap would
    // already be in id order and the assertion would pass with no ORDER BY at all. `wasEdited`
    // comes from the export itself, so this proves the rewritten half exists without
    // re-reading the table through the same ordering the fix introduced.
    const dataset = await getFeedbackDataset({ studyInstanceUid: UID });
    expect(dataset.records.filter((r) => r.wasEdited).length).toBe(HALF);
    expect(dataset.records.filter((r) => !r.wasEdited).length).toBe(HALF);
  });

  it("exports the same bytes twice", async () => {
    // Stability within one physical layout — the probe measured five consecutive reads
    // agreeing, and this is the assertion that documents it. It passed before the fix too:
    // the defect is a layout that changes under editing, not a read that changes under
    // nothing. What it does protect is a future sort that is not deterministic (an order
    // taken from map iteration, say), which would break diffing all over again.
    const first = await getFeedbackDataset({ studyInstanceUid: UID });
    const second = await getFeedbackDataset({ studyInstanceUid: UID });
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });

  it("keeps a filtered export a subsequence of the whole one", async () => {
    const all = (await getFeedbackDataset({ studyInstanceUid: UID })).records.map((r) => r.findingKey);
    const ignored = (await getFeedbackDataset({ studyInstanceUid: UID, action: "ignore" }))
      .records.map((r) => r.findingKey);
    expect(ignored.length).toBe(HALF);
    expect(ignored.length).toBeLessThan(all.length);
    let cursor = -1;
    for (const key of ignored) {
      const at = all.indexOf(key);
      expect(at).toBeGreaterThan(cursor);
      cursor = at;
    }
  });

  it("counts the same totals whichever way the rows are ordered", async () => {
    // The reason this fix is order-only: `stats` is built by tallying, so binding the order
    // cannot move a number. If a future edit sorts records before counting them, this stays
    // green and the export's totals remain the same contract they always were.
    const dataset = await getFeedbackDataset({ studyInstanceUid: UID });
    expect(dataset.stats.total).toBe(ROWS);
    expect(dataset.stats.byAction.accept).toBe(HALF);
    expect(dataset.stats.byAction.ignore).toBe(HALF);
    expect(dataset.stats.acceptRate).toBe(0.5);
    // Every `ignore` row carries edited_text, so all of them count as edited.
    expect(dataset.stats.editRate).toBe(0.5);
    expect(dataset.stats.byPromptVersion["p-1"]).toBe(ROWS);
    expect(dataset.stats.byModelVersion["m-1"]).toBe(ROWS);
  });
});
