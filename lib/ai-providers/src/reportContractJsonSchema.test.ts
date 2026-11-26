/**
 * The provisional-report contract now exists twice: as the zod schema the server
 * validates with, and as the JSON Schema Ollama decodes against. Those two must
 * not drift — a schema that is looser than the validator produces answers the
 * model was told are fine and the gate then rejects, which is the exact shape of
 * the 26 Nov overnight failure (7 drafts, provider-OK, zero findings, no reason).
 *
 * So each case here is asserted against BOTH sides, and a case only passes when
 * they agree. The one deliberate disagreement is named in its own test.
 */
import { describe, it, expect } from "vitest";
import {
  provisionalReportSchema,
  PROVISIONAL_REPORT_JSON_SCHEMA,
  projectSchemaForProvider,
} from "./reportContract";

type JsonNode = Record<string, unknown>;

/**
 * Enough of JSON Schema for THIS schema: object/property/required, array/items,
 * string/number/integer/boolean, and enum. Written here rather than pulled from a
 * package because no JSON-Schema validator is a dependency of this workspace, and
 * CI does not gain one for a test.
 */
function schemaViolations(node: unknown, schema: JsonNode, path = "$"): string[] {
  const out: string[] = [];
  const type = schema.type as string | undefined;
  if (type === "object") {
    if (node === null || typeof node !== "object" || Array.isArray(node)) {
      return [`${path}: not an object`];
    }
    const props = (schema.properties ?? {}) as Record<string, JsonNode>;
    for (const key of (schema.required ?? []) as string[]) {
      if (!(key in (node as JsonNode))) out.push(`${path}.${key}: required`);
    }
    for (const [key, sub] of Object.entries(props)) {
      if (key in (node as JsonNode)) out.push(...schemaViolations((node as JsonNode)[key], sub, `${path}.${key}`));
    }
    return out;
  }
  if (type === "array") {
    if (!Array.isArray(node)) return [`${path}: not an array`];
    const items = schema.items as JsonNode | undefined;
    if (items) node.forEach((el, i) => out.push(...schemaViolations(el, items, `${path}[${i}]`)));
    return out;
  }
  if (Array.isArray(schema.enum)) {
    if (!schema.enum.includes(node)) out.push(`${path}: not in enum`);
    return out;
  }
  if (type === "string" || type === "number" || type === "integer" || type === "boolean") {
    const isNum = typeof node === "number";
    const ok =
      type === "string" ? typeof node === "string"
        : type === "boolean" ? typeof node === "boolean"
          : isNum && (type !== "integer" || Number.isInteger(node));
    if (!ok) out.push(`${path}: expected ${type}`);
  }
  return out;
}

const conforms = {
  studyContext: { studyInstanceUid: "ST1", modality: "MR", imageCount: 2 },
  findings: [
    {
      key: "f1",
      text: "Left hippocampal T2 hyperintensity.",
      laterality: "left",
      negated: false,
      evidence: [{ findingKey: "f1", evidenceType: "image", seriesInstanceUid: "S1", frameNumber: 12, confidence: 80 }],
    },
  ],
  measurements: [{ id: "SIZE", value: 5.2, unit: "mm" }],
  impression: ["Findings suggest hippocampal sclerosis — radiologist review required."],
};

describe("PROVISIONAL_REPORT_JSON_SCHEMA mirrors the zod contract", () => {
  it("accepts a conforming draft on both sides", () => {
    expect(provisionalReportSchema.safeParse(conforms).success).toBe(true);
    expect(schemaViolations(conforms, PROVISIONAL_REPORT_JSON_SCHEMA)).toEqual([]);
  });

  it.each([
    ["a finding with no text", { ...conforms, findings: [{ key: "f1" }] }],
    ["a finding key that is not a string", { ...conforms, findings: [{ key: 7, text: "x" }] }],
    ["a laterality outside the four values", { ...conforms, findings: [{ key: "f1", text: "x", laterality: "unilateral" }] }],
    ["an evidence anchor with no findingKey", { ...conforms, findings: [{ key: "f1", text: "x", evidence: [{ evidenceType: "image" }] }] }],
    ["an evidence type that is not image/measurement/heatmap", { ...conforms, findings: [{ key: "f1", text: "x", evidence: [{ findingKey: "f1", evidenceType: "vibes" }] }] }],
    ["an impression that is one long string", { ...conforms, impression: "everything normal" }],
    ["an impression holding objects instead of strings", { ...conforms, impression: [{ text: "normal" }] }],
    ["a measurement with no unit", { ...conforms, measurements: [{ id: "SIZE", value: 5 }] }],
    ["findings as an object instead of an array", { ...conforms, findings: { f1: "x" } }],
  ])("both sides reject %s", (_label, doc) => {
    expect(provisionalReportSchema.safeParse(doc).success).toBe(false);
    expect(schemaViolations(doc, PROVISIONAL_REPORT_JSON_SCHEMA).length).toBeGreaterThan(0);
  });

  it("is stricter than zod on purpose about the two arrays a clinician reads", () => {
    // zod gives findings/impression a `.default([])`, so an answer that omits them
    // validates. The schema REQUIRES both keys, because constrained decoding then
    // cannot hand back an object with no impression to review. This is the one
    // place the two deliberately differ, so it is pinned rather than discovered.
    const bare = { studyContext: { studyInstanceUid: "ST1" } };
    expect(provisionalReportSchema.safeParse(bare).success).toBe(true);
    expect(schemaViolations(bare, PROVISIONAL_REPORT_JSON_SCHEMA).length).toBeGreaterThan(0);
  });

  it("leaves studyContext optional, because the repair pass fills it from the request", () => {
    // Rule 2 of the draft prompt forbids inventing a Study UID, and the model was
    // never told this study's UID — requiring it would force the fabrication.
    const withoutContext = { findings: [], measurements: [], impression: ["review"] };
    expect(schemaViolations(withoutContext, PROVISIONAL_REPORT_JSON_SCHEMA)).toEqual([]);
    expect(
      provisionalReportSchema.safeParse({ studyContext: { studyInstanceUid: "ST1" }, ...withoutContext }).success,
    ).toBe(true);
  });

  it("hands the projection the same object, so no caller can send the old four-key stub", () => {
    expect(projectSchemaForProvider("ollama").schema).toBe(PROVISIONAL_REPORT_JSON_SCHEMA);
    expect(projectSchemaForProvider("openai").schema).toBe(PROVISIONAL_REPORT_JSON_SCHEMA);
  });
});
