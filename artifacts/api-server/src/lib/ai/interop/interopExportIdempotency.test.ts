import { describe, it, expect } from "vitest";
import {
  decideQueueHandoff,
  decideSrDocument,
  queueClause,
  queueNote,
  retryMissingNote,
  retryNote,
  RETRY_ID_HINT,
  srClause,
  type QueueCandidate,
  type SrDocCandidate,
} from "./interopExportIdempotency";

/**
 * What one press is allowed to write.
 *
 * `exportStructuredReport` used to insert on every call and never look at what was
 * already there, so three presses of one unchanged AI draft produced three
 * `dicom_sr_documents` rows and three pending `dicom_sr_export_queue` rows all holding
 * the same content (measured: 3 rows / 1 distinct `content_json`, 3 rows / 1 distinct
 * `measurements_json`). Each queue row is the record of one send, so a row that is repeated
 * is a send repeated — by whatever hands it to PACS, which today is nothing in this
 * repository: see the header of `interopExportIdempotency.ts` for that measurement.
 *
 * These cases pin the answers the two doors depend on, including the one that is
 * easy to get wrong in the safe-looking direction: reusing a row whose attempt FAILED
 * would strand the report, because nothing re-drives a failed row, so a failure must
 * produce a new row instead.
 */

const doc = (
  id: number,
  status: string,
  contentMatches = true,
): SrDocCandidate => ({ id, status, contentMatches });

const queued = (
  id: number,
  exportStatus: string,
  contentMatches = true,
  targetMatches = contentMatches,
): QueueCandidate => ({ id, exportStatus, contentMatches, targetMatches });

describe("decideSrDocument", () => {
  it("creates when the study has no SR document at all", () => {
    const d = decideSrDocument([]);
    expect(d.action).toBe("create");
    expect(d.action === "create" && d.reason).toBe("no_previous");
  });

  it("reuses an identical report that is still outstanding", () => {
    const d = decideSrDocument([doc(24, "pending")]);
    expect(d).toEqual({ action: "reuse", candidate: doc(24, "pending"), delivered: false });
  });

  it("reuses an identical report that was already stored, and calls it delivered", () => {
    const d = decideSrDocument([doc(24, "stored")]);
    expect(d.action).toBe("reuse");
    expect(d.action === "reuse" && d.delivered).toBe(true);
  });

  it("reuses an identical report that reached the agent but is not confirmed yet", () => {
    // `encoded` is between pending and stored (schema/aiInterop.ts:26). Writing a second
    // document for it would strand two rows for one delivered SR.
    const d = decideSrDocument([doc(31, "encoded")]);
    expect(d.action).toBe("reuse");
    expect(d.action === "reuse" && d.delivered).toBe(false);
  });

  it("writes again when the only identical row failed", () => {
    // The retry case, and the one a naive "same content ⇒ reuse" rule gets wrong: a
    // failed row is a dead attempt, and reusing it means the operator's second press
    // silently does nothing.
    const d = decideSrDocument([doc(24, "failed")]);
    expect(d.action).toBe("create");
    expect(d.action === "create" && d.reason).toBe("previous_failed");
  });

  it("writes again when an unknown status cannot be shown to be outstanding", () => {
    const d = decideSrDocument([doc(24, "error")]);
    expect(d.action).toBe("create");
    expect(d.action === "create" && d.reason).toBe("previous_failed");
  });

  it("prefers a live identical row over a newer failed one", () => {
    const d = decideSrDocument([doc(25, "failed"), doc(24, "pending")]);
    expect(d.action).toBe("reuse");
    expect(d.action === "reuse" && d.candidate.id).toBe(24);
  });

  it("creates when the content changed", () => {
    const d = decideSrDocument([doc(24, "stored", false)]);
    expect(d.action).toBe("create");
    expect(d.action === "create" && d.reason).toBe("content_changed");
  });

  it("reuses the newest identical row, not the newest row", () => {
    // v3 was drafted after v2 was exported, then the operator pressed again on v2.
    const d = decideSrDocument([doc(31, "pending", false), doc(30, "stored", false), doc(29, "pending")]);
    expect(d.action === "reuse" && d.candidate.id).toBe(29);
  });

  it("reuses the newest row when two carry the same live report", () => {
    // Real after an agent failure: #30 is the newer attempt, #29 the original. Reusing
    // #29 would point the operator at a row the queue card no longer shows first.
    const d = decideSrDocument([doc(30, "pending"), doc(29, "stored")]);
    expect(d.action).toBe("reuse");
    expect(d.action === "reuse" && d.candidate.id).toBe(30);
  });
});

describe("decideQueueHandoff", () => {
  it("creates when nothing is queued for the study", () => {
    const d = decideQueueHandoff([]);
    expect(d.action === "create" && d.reason).toBe("no_previous");
  });

  it.each(["pending", "in_progress", "retrying"])(
    "does not queue a second DIMSE push that is already %s",
    (exportStatus) => {
      const d = decideQueueHandoff([queued(1, exportStatus)]);
      expect(d.action).toBe("reuse");
      expect(d.action === "reuse" && d.delivered).toBe(false);
    },
  );

  it("does not queue a second push of content PACS already has", () => {
    const d = decideQueueHandoff([queued(1, "exported")]);
    expect(d.action === "reuse" && d.delivered).toBe(true);
  });

  it("queues a fresh attempt after the agent failed the row", () => {
    const d = decideQueueHandoff([queued(1, "failed")]);
    expect(d.action === "create" && d.reason).toBe("previous_failed");
  });

  it("queues a different report", () => {
    const d = decideQueueHandoff([queued(1, "pending", false)]);
    expect(d.action === "create" && d.reason).toBe("content_changed");
  });

  it("reuses an identical row even when a newer unrelated row exists", () => {
    const d = decideQueueHandoff([queued(9, "pending", false), queued(4, "pending")]);
    expect(d.action === "reuse" && d.candidate.id).toBe(4);
  });

  it("takes the newest pending push when two are outstanding", () => {
    const d = decideQueueHandoff([queued(9, "pending"), queued(4, "in_progress")]);
    expect(d.action === "reuse" && d.candidate.id).toBe(9);
  });

  it("queues again for content aimed at a different PACS destination", () => {
    const d = decideQueueHandoff([queued(5, "pending", true, false)]);
    expect(d.action === "create" && d.reason).toBe("target_changed");
  });

  it("will not answer a default-archive press with a row bound to another PACS", () => {
    // Measured against Postgres: without the destination in the identity, this press reused
    // the retargeted `exported` row and wrote nothing, so the SR the operator asked for was
    // never sent anywhere and the detail line read "already delivered".
    const d = decideQueueHandoff([queued(5, "exported", true, false)]);
    expect(d.action).toBe("create");
  });

  it("still prefers a row that matches content AND destination", () => {
    const d = decideQueueHandoff([queued(9, "pending", true, false), queued(4, "pending")]);
    expect(d.action === "reuse" && d.candidate.id).toBe(4);
  });

  it("calls a dead row for this destination a retry, not a destination change", () => {
    const d = decideQueueHandoff([queued(9, "failed", true, false), queued(4, "failed")]);
    expect(d.action === "create" && d.reason).toBe("previous_failed");
  });
});

describe("the sentences an operator reads", () => {
  it("says persisted only when a row was written", () => {
    const created = srClause(2, { action: "create", reason: "content_changed" }, 31);
    expect(created).toBe("SR content from validated version v2 persisted (#31)");

    const reused = srClause(2, { action: "reuse", candidate: doc(24, "pending"), delivered: false }, 31);
    expect(reused).toBe(
      "SR content from validated version v2 is already persisted as document #24 (pending)",
    );
    // The created id must not leak into a press that wrote nothing: a detail naming a
    // document that was never inserted is the same class of lie as the old empty SR.
    expect(reused).not.toContain("#31");
  });

  it("names the row and its status when the document already exists", () => {
    const stored = srClause(1, { action: "reuse", candidate: doc(44, "stored"), delivered: true }, 45);
    expect(stored).toContain("document #44 (stored)");
    expect(stored).not.toContain("(#45)");
  });

  it("keeps the no-linked-study sentence exactly as the gate shipped it", () => {
    expect(queueClause(null, null)).toBe("; no linked radiology study to enqueue DIMSE export");
  });

  it("says enqueued only when a queue row was written", () => {
    expect(queueClause({ action: "create", reason: "no_previous" }, 7)).toBe(
      " and enqueued for DIMSE export (#7)",
    );
    const reused = queueClause(
      { action: "reuse", candidate: queued(3, "pending"), delivered: false },
      3,
    );
    expect(reused).toBe(" and already queued for DIMSE export as row #3 (pending)");
    expect(reused).not.toMatch(/enqueued for DIMSE export \(#/);
  });

  it("explains the second row a destination, not the report, caused", () => {
    const moved = queueClause({ action: "create", reason: "target_changed" }, 8);
    expect(moved).toContain("and enqueued for DIMSE export (#8)");
    expect(moved).toContain("different PACS destination");
    expect(queueClause({ action: "create", reason: "content_changed" }, 8)).not.toContain("destination");
  });

  it("points at the queue retry for content PACS already has", () => {
    const delivered = queueClause(
      { action: "reuse", candidate: queued(3, "exported"), delivered: true },
      9,
    );
    expect(delivered).toContain("already delivered to PACS as DIMSE queue row #3 (exported)");
    expect(delivered).toContain("retry");
    expect(delivered).not.toContain("#9");
  });
});

describe("the sentence the SR export card reads", () => {
  // The card's button is a second door into the same queue and it has no SR-document
  // sentence to lean on, so its line has to stand alone and still name the row.
  it("says queued only when a row was written", () => {
    expect(queueNote({ action: "create", reason: "no_previous" }, 7)).toBe(
      "Queued for DIMSE export as row #7",
    );
    const changed = queueNote({ action: "create", reason: "content_changed" }, 8);
    expect(changed).toBe("Queued for DIMSE export as row #8");
    expect(changed).not.toContain("failed");
    expect(changed).not.toContain("destination");
  });

  it("says the press wrote nothing, and names the row that did", () => {
    const held = queueNote(
      { action: "reuse", candidate: queued(3, "pending"), delivered: false },
      99,
    );
    expect(held).toBe("Row #3 (pending) already holds this send — this press wrote nothing");
    // The id a press did NOT write must not appear in its own line.
    expect(held).not.toContain("#99");
  });

  it("points a delivered row at its own retry control", () => {
    const done = queueNote(
      { action: "reuse", candidate: queued(3, "exported"), delivered: true },
      99,
    );
    expect(done).toContain("Row #3 (exported) is already in PACS");
    expect(done).toContain("retry");
    expect(done).toContain("wrote nothing");
  });

  it("explains why a second row appeared", () => {
    const moved = queueNote({ action: "create", reason: "target_changed" }, 10);
    expect(moved).toContain("row #10");
    expect(moved).toContain("different PACS destination");
    const retry = queueNote({ action: "create", reason: "previous_failed" }, 11);
    expect(retry).toContain("row #11");
    expect(retry).toContain("did not export");
    expect(retry).not.toContain("destination");
  });
});

describe("the sentence the retry door reads", () => {
  it("names the row, the status it set and the attempt it counted", () => {
    const s = retryNote({ id: 7, exportStatus: "retrying", exportAttemptCount: 2 });
    expect(s).toContain("Row #7");
    expect(s).toContain("retrying");
    expect(s).toContain("attempt 2");
    // The count is the whole point of the press: an operator retrying a failed send needs to
    // see the number move, because that number is what tells an exporter to stop after N tries.
    expect(retryNote({ id: 7, exportStatus: "retrying", exportAttemptCount: 3 })).toContain("attempt 3");
  });

  it("refuses to imply that anything was sent", () => {
    const s = retryNote({ id: 7, exportStatus: "retrying", exportAttemptCount: 1 });
    expect(s).toContain("did not contact PACS");
    // Nothing in this process performs a C-STORE, so a past-tense delivery verb here would be
    // the false success the handbook names as this queue's failure mode.
    expect(s).not.toMatch(/\bsent\b|\bstored\b|\bdelivered\b|C-STORE\b/i);
  });

  it("puts the id the caller used into the refusal", () => {
    const s = retryMissingNote(4211);
    expect(s).toContain("4211");
    expect(s).toMatch(/nothing was retried/i);
    // A refusal must not read like the success sentence it replaces.
    expect(s).not.toMatch(/attempt \d/);
    expect(s).not.toContain("retrying");
  });

  it("describes a row id instead of rejecting the parse", () => {
    // The 500 this door used to throw came from Postgres being handed NaN. The replacement has
    // to be a sentence an operator can act on, so it names what an id is — and it must not
    // carry the machine word that the old failure turned on.
    expect(RETRY_ID_HINT).toMatch(/whole number/i);
    expect(RETRY_ID_HINT).not.toMatch(/NaN/i);
    expect(RETRY_ID_HINT).not.toMatch(/invalid input syntax|must be an integer/i);
  });
});
