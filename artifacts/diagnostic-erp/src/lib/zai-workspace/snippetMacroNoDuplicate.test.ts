/**
 * A typed `:snippet` macro must obey the same no-duplicate contract as every
 * other insertion door.
 *
 * `applyMacroWithValues` assembled `before + expansion + " " + after` and wrote
 * it straight into the field, bypassing `mergeReportFieldContentWithProvenance`
 * — the dedupe layer Quick Select, the chocolate tiles, templates, companions
 * and the accepted AI ghost all go through. So pressing a macro whose sentence
 * was already in the report wrote that sentence a SECOND time, while every
 * other door collapses an identical insert to a no-op.
 *
 * These tests pin the shared contract for the snippet lane: an expansion that
 * the field already states (under the same normalization the merge layer uses)
 * is not written again; the trigger token is still consumed; a genuinely new
 * sentence still lands at the cursor; and the radiologist's own text is never
 * removed.
 */
import { beforeEach, describe, expect, it } from "vitest";

import { useWorkspace } from "@/lib/zai-workspace/store";
import { emptyClinicalState } from "@/lib/zai-workspace/clinicalStateReset";
import { normalizeForDedupe } from "@/lib/reportFieldMerge";
import type { SnippetMacro } from "@/lib/zai-workspace/types";

const SENTENCE = "No focal cortical or subcortical signal abnormality is seen.";

function macro(template: string): SnippetMacro {
  return {
    id: "macro-nodup",
    trigger: "nl",
    label: "No lesion",
    template,
    variables: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function armAtTrigger(text: string, template = SENTENCE) {
  const withTrigger = `${text}:nl`;
  useWorkspace.setState({ findingsText: withTrigger } as never);
  useWorkspace
    .getState()
    .setActiveMacroPrompt({ macro: macro(template), field: "findings", startPos: text.length });
}

function countOccurrences(haystack: string, needle: string): number {
  const h = normalizeForDedupe(haystack);
  const n = normalizeForDedupe(needle);
  if (!n) return 0;
  let count = 0;
  let idx = h.indexOf(n);
  while (idx !== -1) {
    count++;
    idx = h.indexOf(n, idx + n.length);
  }
  return count;
}

beforeEach(() => {
  useWorkspace.setState({ ...emptyClinicalState() } as never);
});

describe("a snippet macro never duplicates a sentence the report already states", () => {
  it("does not write the expansion again when it is already present verbatim", () => {
    armAtTrigger(`${SENTENCE} `);
    useWorkspace.getState().applyMacroWithValues({});
    const text = useWorkspace.getState().findingsText;
    expect(countOccurrences(text, SENTENCE), "the sentence appears exactly once").toBe(1);
    expect(text, "the trigger token was consumed").not.toContain(":nl");
  });

  it("collapses an expansion that differs only in case/punctuation", () => {
    armAtTrigger("no focal cortical or subcortical signal abnormality is seen. ");
    useWorkspace.getState().applyMacroWithValues({});
    const text = useWorkspace.getState().findingsText;
    expect(countOccurrences(text, SENTENCE), "normalization-equivalent counts as present").toBe(1);
    expect(text).not.toContain(":nl");
  });

  it("still inserts a genuinely new sentence at the cursor", () => {
    armAtTrigger("Ventricles and sulci are normal for age. ");
    useWorkspace.getState().applyMacroWithValues({});
    const text = useWorkspace.getState().findingsText;
    expect(text).toContain(SENTENCE);
    expect(text).toContain("Ventricles and sulci are normal for age.");
    expect(countOccurrences(text, SENTENCE)).toBe(1);
    expect(text).not.toContain(":nl");
  });

  it("never removes the radiologist's existing text when it suppresses a duplicate", () => {
    const own = "The radiologist typed this observation himself. ";
    armAtTrigger(`${own}${SENTENCE} `);
    useWorkspace.getState().applyMacroWithValues({});
    const text = useWorkspace.getState().findingsText;
    expect(text, "his own sentence survives").toContain("The radiologist typed this observation himself.");
    expect(countOccurrences(text, SENTENCE)).toBe(1);
  });

  it("consumes the trigger even when the expansion is suppressed", () => {
    armAtTrigger(`${SENTENCE} `);
    useWorkspace.getState().applyMacroWithValues({});
    expect(useWorkspace.getState().findingsText).not.toContain(":nl");
    expect(useWorkspace.getState().activeMacroPrompt).toBe(null);
  });
});