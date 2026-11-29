import { describe, expect, it } from "vitest";
import {
  clearFeedbackFailure,
  describeFeedbackFailures,
  feedbackKey,
  pendingForDraft,
  recordFeedbackFailure,
  type FeedbackLedger,
} from "./aiDraftFeedbackOutcome";

const press = (over: Partial<Parameters<typeof recordFeedbackFailure>[2]> = {}) => ({
  draftId: 7,
  findingKey: "f0",
  action: "accept" as const,
  studyInstanceUid: "1.2.3",
  ...over,
});

describe("aiDraftFeedbackOutcome", () => {
  it("names an unsent feedback record without blaming the clinician", () => {
    expect(describeFeedbackFailures(1)).toBe(
      "Your action on the report stands, but 1 AI feedback record did not reach the server.",
    );
    expect(describeFeedbackFailures(3)).toBe(
      "Your actions on the report stand, but 3 AI feedback records did not reach the server.",
    );
  });

  it("says nothing at zero — an empty ledger must render no box", () => {
    expect(describeFeedbackFailures(0)).toBeNull();
    expect(describeFeedbackFailures(-1)).toBeNull();
  });

  it("counts the unsent records, not the pressed ones", () => {
    const ledger = recordFeedbackFailure({}, feedbackKey(7, "f0"), press());
    expect(Object.keys(ledger)).toEqual(["7::f0"]);
    expect(ledger["7::f0"]).toEqual(press());
  });

  it("replaces the same finding on the same draft rather than duplicating it", () => {
    let ledger = recordFeedbackFailure({}, feedbackKey(7, "f0"), press({ action: "accept" }));
    ledger = recordFeedbackFailure(ledger, feedbackKey(7, "f0"), press({
      action: "edit",
      editedText: "Mild degenerative change.",
    }));
    expect(Object.keys(ledger)).toEqual(["7::f0"]);
    expect(ledger["7::f0"].action).toBe("edit");
    expect(ledger["7::f0"].editedText).toBe("Mild degenerative change.");
  });

  it("carries the draft and the finding so a retry rebuilds the original request", () => {
    const ledger = recordFeedbackFailure({}, feedbackKey(7, "f2"), press({
      findingKey: "f2",
      action: "reject",
    }));
    const entry = ledger["7::f2"];
    expect({
      url: `/api/ai/draft/${entry.draftId}/feedback`,
      body: {
        studyInstanceUid: entry.studyInstanceUid,
        findingKey: entry.findingKey,
        action: entry.action,
        editedText: entry.editedText,
      },
    }).toEqual({
      url: "/api/ai/draft/7/feedback",
      body: {
        studyInstanceUid: "1.2.3",
        findingKey: "f2",
        action: "reject",
        editedText: undefined,
      },
    });
  });

  it("separates the same finding key across draft versions", () => {
    // Finding keys are positional (`f0`…), so draft 9's "f0" is not draft 7's "f0".
    // Without the draft id in the key the second press overwrites the first, and the
    // retry then sends one verdict — to whichever draft the panel happens to show.
    let ledger = recordFeedbackFailure({}, feedbackKey(7, "f0"), press({ action: "accept" }));
    ledger = recordFeedbackFailure(ledger, feedbackKey(9, "f0"), press({
      draftId: 9,
      action: "reject",
      studyInstanceUid: "4.5.6",
    }));
    expect(Object.keys(ledger).sort()).toEqual(["7::f0", "9::f0"]);
    expect(pendingForDraft(ledger, 7).map((p) => p.action)).toEqual(["accept"]);
    expect(pendingForDraft(ledger, 9).map((p) => p.action)).toEqual(["reject"]);
  });

  it("clearing a key that is not pending returns the ledger untouched", () => {
    const ledger = recordFeedbackFailure({}, feedbackKey(7, "f0"), press());
    expect(clearFeedbackFailure(ledger, feedbackKey(7, "f9"))).toBe(ledger);
  });

  it("clearing a pending key removes only that key", () => {
    let ledger = recordFeedbackFailure({}, feedbackKey(7, "f0"), press());
    ledger = recordFeedbackFailure(ledger, feedbackKey(7, "f1"), press({ findingKey: "f1" }));
    expect(Object.keys(clearFeedbackFailure(ledger, feedbackKey(7, "f1")))).toEqual(["7::f0"]);
  });

  describe("pendingForDraft", () => {
    const ledger: FeedbackLedger = {
      "7::f0": press(),
      "9::f0": press({ draftId: 9, action: "reject", studyInstanceUid: "4.5.6" }),
    };

    it("shows only the draft on screen, so a late write cannot follow the clinician to the next study", () => {
      expect(pendingForDraft(ledger, 9)).toHaveLength(1);
      expect(pendingForDraft(ledger, 9)[0].studyInstanceUid).toBe("4.5.6");
    });

    it("says nothing when no draft is loaded — there is nothing to retry against", () => {
      expect(pendingForDraft(ledger, null)).toEqual([]);
      expect(pendingForDraft(ledger, undefined)).toEqual([]);
    });

    it("says nothing for a draft that has no unsent records", () => {
      expect(describeFeedbackFailures(pendingForDraft(ledger, 11).length)).toBeNull();
    });
  });
});
