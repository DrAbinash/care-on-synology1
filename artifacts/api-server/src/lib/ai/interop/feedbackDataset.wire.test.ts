/**
 * Source pins for the feedback dataset export's order.
 *
 * The behaviour is in feedbackDataset.behaviour.test.ts, which needs a database. These pins
 * hold the two things that test cannot see from the outside: that the single SELECT carries
 * the ORDER BY (so the unfiltered whole-table read is ordered too, not just the filtered one),
 * and that the route still hands the object straight to res.json instead of re-ordering it.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
/** Normalised so a CRLF Windows checkout pins the same source as Linux CI. */
function readSrc(rel: string): string {
  return readFileSync(join(here, rel), "utf8").replace(/\r\n/g, "\n");
}

const SERVICE = readSrc("./interopService.ts");
const SHAPER = readSrc("./feedbackDataset.ts");
const SCHEMA = readSrc("../../../../../../lib/db/src/schema/aiClinicalConfig.ts");
const ROUTE = readSrc("../../../routes/aiInterop.ts");

/** One exported function's source, so a pin cannot be satisfied by another function in the
 *  same file that happens to contain the same line — getInteropStatus orders four reads too. */
function fnBody(name: string, src: string): string {
  const start = src.indexOf(`export async function ${name}`);
  if (start === -1) throw new Error(`${name} is no longer an exported async function`);
  const next = src.indexOf("\nexport ", start + 1);
  return src.slice(start, next === -1 ? src.length : next);
}

/** The sync exported function that shapes the rows. */
function pureBody(name: string, src: string): string {
  const start = src.indexOf(`export function ${name}`);
  if (start === -1) throw new Error(`${name} is no longer an exported function`);
  const next = src.indexOf("\nexport ", start + 1);
  return src.slice(start, next === -1 ? src.length : next);
}

function count(hay: string, needle: string): number {
  return hay.split(needle).length - 1;
}

const FBD = fnBody("getFeedbackDataset", SERVICE);

describe("the feedback dataset read is ordered once, for both filter shapes", () => {
  it("carries exactly one ORDER BY", () => {
    // Two would mean the order was bolted on inside one branch, and the other branch is the
    // unfiltered whole-table read that the admin panel actually uses.
    expect(count(FBD, ".orderBy(")).toBe(1);
  });

  it("applies it to the read, after the conditional WHERE, not inside a branch", () => {
    expect(FBD).toContain(
      [
        "    .where(conds.length ? and(...conds) : undefined)",
        "    .orderBy(asc(aiDraftFeedbackTable.id));",
      ].join("\n"),
    );
  });

  it("orders by the column that cannot tie", () => {
    // `id` is the serial primary key, so no two rows share it and the order is total.
    expect(SCHEMA).toContain('id: serial("id").primaryKey()');
    expect(FBD).toContain("asc(aiDraftFeedbackTable.id)");
  });

  it("does not fall back on a timestamp, which is only unique per transaction", () => {
    // now() is transaction-stable, so rows written in one transaction share created_at to the
    // microsecond and an order over it is partial. No caller does that today — the only writer
    // is draftService.ts:111, one insert per feedback request — so this is a guard against a
    // future bulk writer, not a defect measured in the clinic.
    expect(FBD).not.toMatch(/orderBy\([^)]*CreatedAt\)/);
  });
});

describe("nothing downstream reorders what the query returned", () => {
  it("the shaper preserves the order it is handed", () => {
    // This is why the query is the contract: buildFeedbackDataset pushes into `records` as it
    // iterates and never sorts. If a future version sorts, the export stays deterministic but
    // this pin has to be rewritten deliberately rather than by accident.
    const body = pureBody("buildFeedbackDataset", SHAPER);
    expect(count(body, ".push(")).toBe(1);
    expect(body).not.toMatch(/\.sort\(/);
    expect(body).not.toMatch(/\.toSorted\(/);
  });

  it("the route hands the dataset straight to res.json", () => {
    expect(ROUTE).toContain("res.json(await getFeedbackDataset({ studyInstanceUid: uid, action }))");
  });
});
