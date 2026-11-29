import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Behaviour lives in interopExportIdempotency.test.ts (the rules) and
// interopExportIdempotency.behaviour.test.ts (what Postgres stores). These pins hold the
// parts a behaviour test cannot see: that the read-then-write really runs inside one
// transaction, that the content comparison really happens in the database rather than on
// a JavaScript string a future edit could drift from what was stored, and that the
// recovery the reuse message names — the queue card's retry — still exists.

const here = dirname(fileURLToPath(import.meta.url));
/** Normalised so a CRLF Windows checkout pins the same source as Linux CI. */
function readSrc(rel: string): string {
  return readFileSync(join(here, rel), "utf8").replace(/\r\n/g, "\n");
}

const SERVICE = readSrc("./interopService.ts");
const PURE = readSrc("./interopExportIdempotency.ts");
const QUEUE_ROUTE = readSrc("../../../routes/smartRadiology.ts");
const INTEROP_ROUTE = readSrc("../../../routes/aiInterop.ts");
const QUEUE_CARD = readSrc("../../../../../diagnostic-erp/src/components/smartRadiology/SmartRadiologyCards.tsx");

/** One exported function's source, so a pin cannot be satisfied by a different function
 *  in the same file that happens to contain the same line. */
function fnBody(name: string, src: string): string {
  const start = src.indexOf(`export async function ${name}`);
  if (start === -1) throw new Error(`${name} is no longer an exported async function`);
  const next = src.indexOf("\nexport ", start + 1);
  return src.slice(start, next === -1 ? src.length : next);
}

function count(hay: string, needle: string): number {
  return hay.split(needle).length - 1;
}

const SR = fnBody("exportStructuredReport", SERVICE);
const FHIR = fnBody("exportFhir", SERVICE);

/** The queue card's own POST handler, so a pin cannot be satisfied by the retry route
 *  that lives three lines below it. */
function cardPost(): string {
  const start = QUEUE_ROUTE.indexOf('router.post("/dicom-sr-export"');
  if (start === -1) throw new Error('router.post("/dicom-sr-export") is gone');
  const end = QUEUE_ROUTE.indexOf("router.patch(", start);
  return QUEUE_ROUTE.slice(start, end === -1 ? QUEUE_ROUTE.length : end);
}

describe("the reuse decision wraps the write", () => {
  it("reads and writes inside one transaction", () => {
    // Without the transaction the advisory lock is a session lock that outlives the
    // statement, and the read-then-insert is exactly the race that was measured.
    expect(SR).toContain("db.transaction(async (tx)");
    expect(count(SR, ".insert(dicomSrDocumentsTable)")).toBe(1);
    expect(count(SR, ".insert(dicomSrExportQueueTable)")).toBe(1);
  });

  it("takes a per-study transaction-scoped advisory lock before it reads", () => {
    expect(SR).toMatch(/pg_advisory_xact_lock\(hashtext\(/);
    // Namespaced, so an SR export cannot collide with the audit-chain lock or a backup
    // job lock that hashes a different string to the same 32-bit key.
    expect(SR).toMatch(/hashtext\(\$\{`care_erp_sr_export:\$\{studyInstanceUid\}`\}\)/);
    // The lock is transaction-scoped: taking it outside a transaction would leak it.
    expect(SR.indexOf("pg_advisory_xact_lock")).toBeGreaterThan(SR.indexOf("db.transaction("));
  });

  it("asks the pure module before either insert", () => {
    expect(SR).toContain("decideSrDocument(");
    expect(SR).toContain("decideQueueHandoff(");
    expect(SR.indexOf('docDecision.action === "reuse"')).toBeLessThan(SR.indexOf(".insert(dicomSrDocumentsTable)"));
    expect(SR.indexOf('queueDecision.action === "reuse"')).toBeLessThan(SR.indexOf(".insert(dicomSrExportQueueTable)"));
  });

  it("still refuses before it writes anything", () => {
    // The leg-6 invariant, re-pinned against the new shape of this function.
    expect(SR.indexOf("export refused")).toBeLessThan(SR.indexOf(".insert(dicomSrDocumentsTable)"));
  });

  it("bounds both candidate reads", () => {
    expect(count(SR, ".limit(MAX_CANDIDATES_SCANNED)")).toBe(2);
    expect(count(SR, ".orderBy(desc(")).toBe(2);
  });

  it("feeds the decision newest-first, which is what makes it pick the newest match", () => {
    // `decideSrDocument`/`decideQueueHandoff` take the first live match, so an ascending
    // read would silently turn the rule into "reuse the oldest row".
    expect(SR).toContain(".orderBy(desc(dicomSrDocumentsTable.id))");
    expect(SR).toContain(".orderBy(desc(dicomSrExportQueueTable.id))");
    expect(SR).not.toMatch(/\.orderBy\(\s*(asc|dicomSr\w+Table\.id)\s*\)/);
  });
});

describe("content identity is decided by the database", () => {
  it("compares the SR tree as jsonb, not as a JavaScript string", () => {
    expect(SR).toContain("${payload}::jsonb");
    expect(SR).not.toMatch(/\.contentJson\s*===/);
    expect(SR).not.toContain("md5(");
  });

  it("stores and compares the same serialized payload", () => {
    // The queue column is TEXT, so a re-serialised object would never equal the stored
    // string. One `payload` on both sides is what keeps the rule from going inert.
    expect(SR).toContain("measurementsJson: payload");
    expect(SR).toContain("${payload}`");
    expect(SR).not.toContain("measurementsJson: JSON.stringify(tree)");
  });
});

describe("a queue row's identity includes where the SR is sent", () => {
  it("tests all three destination columns in the candidate read", () => {
    // The lane inserts none of these, so only a row with all three NULL is the same send.
    expect(SR).toContain("pacsDestinationAeTitle} IS NULL");
    expect(SR).toContain("pacsDestinationHost} IS NULL");
    expect(SR).toContain("pacsDestinationPort} IS NULL");
  });

  it("requires both halves of the identity before it reuses", () => {
    expect(PURE).toContain("c.contentMatches && c.targetMatches");
    expect(PURE).toContain('"target_changed"');
  });
});

describe("the operator's sentence comes from the pure module", () => {
  it("never claims a write from a literal", () => {
    // A hard-coded "persisted (#N)" is how a press that wrote nothing used to read like
    // one that did.
    expect(SR).not.toMatch(/`SR content/);
    expect(SR).toContain("srClause(built.version, docDecision, srDocumentId)");
    expect(SR).toContain("queueClause(");
  });

  it("keeps the no-linked-study sentence a caller can still match", () => {
    expect(PURE).toContain("; no linked radiology study to enqueue DIMSE export");
  });
});

describe("the status panel lists every read newest-first", () => {
  const STATUS = fnBody("getInteropStatus", SERVICE);

  it("orders all four reads", () => {
    // An unordered SELECT has no guaranteed row order. Measured: the same three document
    // rows came back as [247, 250, 249] and then [247, 249, 250] on consecutive runs.
    expect(count(STATUS, ".orderBy(desc(")).toBe(4);
    for (const table of ["dicomSrDocumentsTable", "encapsulatedPdfExportsTable", "mppsEventsTable", "storageCommitmentsTable"]) {
      expect(STATUS).toContain(`.orderBy(desc(${table}.id))`);
    }
  });

  it("orders by the unique insertion key, not by a timestamp rows can share", () => {
    expect(STATUS).not.toMatch(/orderBy\(desc\(\w+Table\.createdAt\)\)/);
  });

  it("still hands the array to the caller untouched, so the order is the contract", () => {
    expect(INTEROP_ROUTE).toContain("res.json(await getInteropStatus(uid))");
  });
});

describe("the FHIR log stays append-only, on purpose", () => {
  it("records every press", () => {
    expect(count(FHIR, ".insert(fhirExportLogTable)")).toBe(1);
    expect(FHIR).not.toMatch(/decideSrDocument|decideQueueHandoff/);
  });

  it("says why in the file, so the asymmetry is a decision and not an oversight", () => {
    expect(SERVICE.slice(0, SERVICE.indexOf("export async function exportFhir")))
      .toContain("Deliberately NOT deduplicated");
  });
});

describe("the recovery a reuse message names exists", () => {
  it("keeps the queue retry route that re-drives an exported row", () => {
    expect(QUEUE_ROUTE).toContain('router.patch("/dicom-sr-export/:id/retry"');
    expect(QUEUE_ROUTE).toContain('exportStatus: "retrying"');
  });

  it("keeps the card button that calls it", () => {
    expect(QUEUE_CARD).toContain("/api/smart-radiology/dicom-sr-export/");
    expect(QUEUE_CARD).toContain("/retry");
  });
});

describe("the card's own press goes through the same rule", () => {
  const CARD = cardPost();

  it("contends with the AI lane on one lock key", () => {
    // Two doors write this queue. Different key strings would let a card press and an AI
    // export for the same study read the same empty candidate list and both insert —
    // which is the exact race the advisory lock exists to close.
    expect(SERVICE).toContain("care_erp_sr_export:");
    expect(CARD).toContain("care_erp_sr_export:");
    expect(CARD).toMatch(/hashtext\(\$\{lockKey\}\)/);
    // A study's UID is what both keys carry, so they collide on purpose.
    expect(CARD).toContain("radiologyStudiesTable.studyInstanceUid");
    // A study with no UID still gets a stable key that cannot be a real DICOM UID.
    expect(CARD).toContain("db:${studyId}");
  });

  it("locks, reads, decides, and only then writes", () => {
    expect(CARD).toContain("db.transaction(async (tx)");
    expect(CARD.indexOf("pg_advisory_xact_lock")).toBeLessThan(CARD.indexOf(".insert(dicomSrExportQueueTable)"));
    expect(CARD.indexOf("decideQueueHandoff(")).toBeLessThan(CARD.indexOf(".insert(dicomSrExportQueueTable)"));
    expect(count(CARD, ".insert(dicomSrExportQueueTable)")).toBe(1);
  });

  it("reads the same bound, newest-first, from the same module", () => {
    // One constant in the pure module, imported by both doors: two numbers would let a
    // press behind a long history reach a different answer than a press in the other lane.
    expect(SERVICE).toContain('} from "./interopExportIdempotency"');
    expect(QUEUE_ROUTE).toContain('from "../lib/ai/interop/interopExportIdempotency"');
    expect(SERVICE).not.toMatch(/const MAX_CANDIDATES_SCANNED/);
    expect(count(CARD, ".limit(MAX_CANDIDATES_SCANNED)")).toBe(1);
    expect(CARD).toContain(".orderBy(desc(dicomSrExportQueueTable.id))");
  });

  it("compares the send by content and destination, with NULLs matching", () => {
    // Every one of these columns is nullable. With `=`, a default-archive press compares
    // NULL against NULL, gets NULL, and never matches the row it is repeating.
    for (const col of ["pacsDestinationAeTitle", "pacsDestinationHost", "pacsDestinationPort", "measurementsJson"]) {
      expect(CARD).toContain(`${col}} IS NOT DISTINCT FROM`);
    }
    expect(CARD).not.toMatch(/measurementsJson} = /);
  });

  it("answers a reuse with a different status than a write, and takes its sentence from the module", () => {
    // 201 for a press that wrote nothing is what made the card claim a second export.
    expect(CARD).toContain("outcome.reused ? 200 : 201");
    expect(CARD).toContain("queueNote(decision,");
    expect(count(CARD, "queueNote(decision,")).toBe(2);
    expect(CARD).not.toMatch(/note:\s*`/);
  });
});

describe("the retry door refuses to report a press that did nothing", () => {
  const start = QUEUE_ROUTE.indexOf('router.patch("/dicom-sr-export/:id/retry"');
  const end = QUEUE_ROUTE.indexOf("\nexport default router", start);
  const R = QUEUE_ROUTE.slice(start, end);

  it("exists and is the last route in the file", () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
  });

  it("validates the path param before it touches the database", () => {
    // Ordered, not merely present: the whole defect was a NaN reaching Postgres, so a guard
    // that runs after the query would still 500.
    expect(R.indexOf("/^\\d+$/.test(req.params.id)")).toBeGreaterThan(-1);
    expect(R.indexOf("/^\\d+$/.test(req.params.id)")).toBeLessThan(R.indexOf("db.update(dicomSrExportQueueTable)"));
    expect(R).toContain("res.status(400).json({ error: RETRY_ID_HINT })");
  });

  it("answers a press that matched no row with a 404", () => {
    expect(R).toContain("res.status(404).json({ error: retryMissingNote(id) })");
    // `res.json(undefined)` is how a 200 with an empty body was produced; the fix must not
    // leave a second bare return behind it. Counted on the object-spread form because the
    // handler's own comment names the old call.
    expect(R).not.toContain("res.json(row)");
    expect(count(R, "res.json({")).toBe(1);
  });

  it("lets Postgres count the attempt, not JavaScript", () => {
    expect(R).toContain("exportAttemptCount: sql`");
    expect(R).toContain("${dicomSrExportQueueTable.exportAttemptCount} + 1");
    expect(R).not.toMatch(/exportAttemptCount:\s*\w+\.\w*\s*\+\s*1/);
  });

  it("attributes the press without stealing the row's creator", () => {
    expect(R).toContain('action: "sr_export_retried"');
    expect(count(R, "await audit(req,")).toBe(1);
    // The audit row is the only place a retryer can be recorded: the queue row's
    // requestedById/Name belong to the press that created it (pinned in PR #1513), so a
    // handler that overwrote them would silently re-attribute the original send.
    expect(R).not.toContain("requestedById");
    expect(R).not.toContain("requestedByName");
  });

  it("takes its sentence from the pure module", () => {
    expect(R).toContain("retryNote(row)");
    expect(R).not.toMatch(/note:\s*`/);
  });
});

describe("the pure module stays pure", () => {
  it("imports nothing that needs a database", () => {
    expect(PURE).not.toContain("@workspace/db");
    expect(PURE).not.toContain("drizzle");
    expect(count(PURE, "\nimport ")).toBe(0);
  });
});
