/**
 * houseFormat.test.ts — Q125-Q128, the printed format read on the finished draft.
 *
 * Two obligations, and they pull against each other, which is why both are here:
 *
 *  1. ARMED. Each rule fires on the shape of text it was written for. A rule whose
 *     pattern can never match is worse than no rule — it is a promise nobody
 *     checks, and it is how the harness that measured these patterns had to be
 *     rewritten once already (three line-anchored needles had no `m` flag, so they
 *     reported a clean zero that meant nothing).
 *  2. SILENT on what CARE's own format asks for. `**bold**`, `__underlined__`,
 *     `**__both__**`, a `Label:` heading and a `|` table inside Findings are all
 *     either rendered or deliberately used. Flagging them would mark up every
 *     report this clinic prints, and a radiologist who is taught to ignore a
 *     warning panel cannot be shown a real one.
 *
 * The durable corpus control — these rules over every gold report in the ten-
 * examination clinical corpus — is
 * `artifacts/api-server/src/lib/clinicalGolden/houseFormatCorpus.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { RULE_CATALOG } from "../ruleCatalog";
import { houseFormatIssues, houseFormatWarnings } from "./houseFormat";

const GOLD_FINDINGS = [
  "Normal lumbar alignment. The conus terminates normally at L1 with normal signal.",
  "The lumbar discs are normal in contour and hydration. No canal stenosis.",
  "No neural foraminal narrowing. Normal marrow signal, with no destructive lesion.",
].join(" ");

const cleanReport = () => ({
  findings: GOLD_FINDINGS,
  impression: ["Normal MRI of the lumbo-sacral spine."],
  technique: "MRI lumbo-sacral spine performed without contrast: sagittal T1W, T2W and STIR.",
  recommendation: "",
  clinicalHistory: "Low back pain for 3 months, no radiculopathy.",
});

const ids = (fields: ReturnType<typeof cleanReport>) => houseFormatIssues(fields).map((i) => i.ruleId);
const only = (fields: ReturnType<typeof cleanReport>) => {
  const issues = houseFormatIssues(fields);
  expect(issues.length, `expected exactly one issue, got: ${issues.map((i) => i.message).join(" | ")}`).toBe(1);
  return issues[0];
};

describe("house format — the correct report is silent", () => {
  it("says nothing about a gold report", () => {
    expect(houseFormatIssues(cleanReport())).toEqual([]);
  });

  it("accepts the emphasis CARE's house format asks for", () => {
    // Both renderers fold these two spellings to bold, and the nested form is
    // what this clinic's headings are written in. None of them is a leak.
    const report = cleanReport();
    expect(ids({ ...report, findings: `**${report.findings}**` })).toEqual([]);
    expect(ids({ ...report, findings: `__${report.findings}__` })).toEqual([]);
    expect(ids({ ...report, findings: `**__${report.findings}__**` })).toEqual([]);
  });

  it("accepts what findingsDocument turns into a real heading or table", () => {
    const report = cleanReport();
    expect(ids({ ...report, findings: `## Disc Level Analysis\n${report.findings}` })).toEqual([]);
    expect(ids({ ...report, findings: `Disc Level Analysis:\n${report.findings}` })).toEqual([]);
    expect(ids({ ...report, findings: `| Level | Canal AP (mm) |\n| L4-L5 | 11.7 |` })).toEqual([]);
  });

  it("accepts the list markers the impression box strips and the document re-adds", () => {
    const report = cleanReport();
    expect(ids({ ...report, impression: ["1. Disc bulge at L4-L5.", "- No canal stenosis."] })).toEqual([]);
  });

  it("does not read ordinary prose that happens to begin with a section word", () => {
    // "Impression of the left kidney is normal" is a sentence, not a heading: the
    // inline form requires the colon, and the line form requires nothing else on
    // the line.
    const report = cleanReport();
    expect(ids({ ...report, findings: "Impression of the thecal sac is preserved." })).toEqual([]);
    expect(ids({ ...report, findings: "Findings of degenerative change are noted at L4-L5." })).toEqual([]);
  });
});

describe("house format — Q125, markup the printed page cannot render", () => {
  it("names a backtick", () => {
    const report = cleanReport();
    const issue = only({ ...report, findings: "The `liver` shows no lesion." });
    expect(issue.ruleId).toBe("Q125");
    expect(issue.message).toContain("backtick");
    expect(issue.message).toContain("Findings");
  });

  it("names a link, in whichever section carries it", () => {
    const report = cleanReport();
    const issue = only({ ...report, impression: ["See [ACR guidelines](https://acr.example/guidelines)."] });
    expect(issue.ruleId).toBe("Q125");
    expect(issue.message).toContain("Impression");
  });

  it("names a # heading in a section drawn as prose", () => {
    const report = cleanReport();
    const issue = only({ ...report, technique: "## MRI lumbo-sacral spine without contrast." });
    expect(issue.ruleId).toBe("Q125");
    expect(issue.message).toContain("Technique");
  });

  it("names the fourth # even in Findings, whose parser stops at three", () => {
    const report = cleanReport();
    expect(only({ ...report, findings: `#### ${report.findings}` }).ruleId).toBe("Q125");
  });

  it("names an unclosed **", () => {
    const report = cleanReport();
    const issue = only({ ...report, findings: `**${report.findings}` });
    expect(issue.ruleId).toBe("Q125");
    expect(issue.message).toContain('"**" that is never closed');
  });

  it("reports one leak per report, not one per character", () => {
    const report = cleanReport();
    const issues = houseFormatIssues({ ...report, findings: "a ` b ` ## c ## [x](y) [z](w)" });
    expect(issues.map((i) => i.ruleId)).toEqual(["Q125"]);
  });
});

describe("house format — Q126, a heading inside the wrong section", () => {
  it("catches an Impression heading pasted into Findings", () => {
    const report = cleanReport();
    const issue = only({ ...report, findings: `${report.findings}\nIMPRESSION: Disc extrusion at L4-L5.` });
    expect(issue.ruleId).toBe("Q126");
    expect(issue.message).toContain("IMPRESSION");
    expect(issue.message).toContain("Findings");
  });

  it("catches a Findings heading carried into the Impression, marked up and alone", () => {
    const report = cleanReport();
    const issue = only({ ...report, impression: ["**__FINDINGS__**", "Left L4-L5 disc extrusion."] });
    expect(issue.ruleId).toBe("Q126");
    expect(issue.message).toContain("FINDINGS");
  });

  it("catches a Technique heading inside Findings", () => {
    const report = cleanReport();
    const issue = only({ ...report, findings: `Technique:\n${report.technique}\n${report.findings}` });
    expect(issue.ruleId).toBe("Q126");
    expect(issue.message).toContain("TECHNIQUE");
  });

  it("leaves a section's own heading where the format puts it", () => {
    const report = cleanReport();
    expect(ids({ ...report, findings: `**__FINDINGS__**\n${report.findings}` })).toEqual([]);
  });

  it("still reads the foreign heading when a correct one comes first", () => {
    // The bug this pins: a Findings box that opens with its own heading and then
    // carries a pasted IMPRESSION line. Answering "that heading is in the right
    // place" for the first match used to take the field's whole reading with it,
    // and the paste reached the paper unreported.
    const report = cleanReport();
    const issue = only({ ...report, findings: `**__FINDINGS__**\n${report.findings}\nIMPRESSION: Disc extrusion.` });
    expect(issue.ruleId).toBe("Q126");
    expect(issue.message).toContain("IMPRESSION");
  });
});

describe("house format — Q127, a section CARE's report does not carry", () => {
  it.each([
    "CLINICAL INDICATION",
    "DIFFERENTIAL DIAGNOSIS",
    "DISCUSSION",
    "CONCLUSION",
    "ADVICE",
    "COMMENT",
  ])("names a %s heading and says where the content goes", (label) => {
    const report = cleanReport();
    const issue = only({ ...report, findings: `${label}:\nMechanical back pain.` });
    expect(issue.ruleId).toBe("Q127");
    expect(issue.message).toContain(label);
    // Q127 never doubles up with Q126: an unformatted section is not also a
    // misplaced one, and two sentences about the same heading is noise.
    expect(ids({ ...report, findings: `${label}:\nMechanical back pain.` })).toHaveLength(1);
  });

  it("reads a bare unformatted heading line too", () => {
    const report = cleanReport();
    const issue = only({ ...report, impression: ["Conclusion", "Normal study."] });
    expect(issue.ruleId).toBe("Q127");
  });

  it("names the section the content belongs in when the heading is elsewhere", () => {
    const report = cleanReport();
    const issue = only({ ...report, findings: `CLINICAL INDICATION:\nLow back pain for 3 months.` });
    expect(issue.message).toContain("Clinical history");
    expect(issue.message).not.toContain("already prints its own label");
  });

  it("calls the heading redundant rather than misplaced when it is already in its destination", () => {
    // A CONCLUSION line inside the Impression box is not content in the wrong
    // section — telling a radiologist to move it into the section they are typing
    // in is a sentence that means nothing.
    const report = cleanReport();
    const issue = only({ ...report, impression: [`CONCLUSION: ${report.impression[0]}`] });
    expect(issue.message).toContain("already prints its own label");
    expect(issue.message).not.toContain("belongs in the");
  });
});

describe("house format — Q128, identity and administrative detail in the body", () => {
  it.each([
    ["Referred by: Dr Rao", "referring doctor"],
    ["Refd. By Sharma", "referring doctor"],
    ["UHID: 44821", "administrative number"],
    ["Registration No: 9912", "administrative number"],
    ["Mobile: 98450 11223", "administrative number"],
    ["Dr. Sugandha Rao", "signature line"],
    ["23 SEPT 2026", "date typed in the body"],
  ])("names %s", (line, expected) => {
    const report = cleanReport();
    const issue = only({ ...report, findings: `${report.findings}\n${line}` });
    expect(issue.ruleId).toBe("Q128");
    expect(issue.message).toContain(expected);
  });

  it("reports the Findings copy before the Impression copy", () => {
    const report = cleanReport();
    const issue = only({
      ...report,
      findings: `${report.findings}\nUHID: 44821`,
      impression: ["UHID: 44821", ...report.impression],
    });
    expect(issue.message).toContain("Findings");
  });

  it("leaves the referral in the clinical history, which is where it is written", () => {
    const report = cleanReport();
    expect(ids({ ...report, clinicalHistory: "Low back pain. Referred by Dr Rao. UHID: 44821" })).toEqual([]);
  });

  it("does not read an age or a date of scan in prose as an administrative line", () => {
    const report = cleanReport();
    expect(ids({ ...report, findings: `A 45-year-old woman. The pain began on 23 September 2026. ${report.findings}` })).toEqual([]);
  });
});

describe("house format — the contract both callers share", () => {
  it("returns the same sentences the issues carry, in the same order", () => {
    const report = cleanReport();
    // One defect per rule, each on its own line: a heading is read at the start of
    // a line, which is where a pasted section title actually arrives.
    const fields = { ...report, findings: "`x`\nIMPRESSION: y\nCONCLUSION: z\nUHID: 1" };
    expect(houseFormatWarnings(fields)).toEqual(houseFormatIssues(fields).map((i) => i.message));
    expect(houseFormatIssues(fields).map((i) => i.ruleId)).toEqual(["Q125", "Q126", "Q127", "Q128"]);
  });

  it("emits ids the catalogue classifies as advisory heuristic warnings", () => {
    // The block policy: a heuristic rule may never block, and the sign dialog
    // groups on this field, so an unclassified or reclassified format rule would
    // silently move a cosmetic warning into the clinical-contradiction panel.
    const report = cleanReport();
    const issues = houseFormatIssues({ ...report, findings: "`x` IMPRESSION: y" });
    expect(issues.length).toBeGreaterThan(0);
    for (const issue of issues) {
      const entry = RULE_CATALOG[issue.ruleId as keyof typeof RULE_CATALOG];
      expect(entry).toBeDefined();
      expect(entry.significance).toBe("advisory");
      expect(entry.tier).toBe("heuristic");
      expect(entry.defaultSeverity).toBe("warning");
    }
  });

  it("says nothing about an empty report, which is Q001-Q004's job", () => {
    expect(houseFormatIssues({ findings: "", impression: [], technique: "  ", recommendation: "" })).toEqual([]);
  });
});
