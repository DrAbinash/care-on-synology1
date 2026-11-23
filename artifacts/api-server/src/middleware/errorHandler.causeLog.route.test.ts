import { describe, expect, test, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";

/**
 * The global error handler destroyed the one field that names why a 500 happened.
 *
 * Measured on the 23 Nov array-write stall: every record this handler wrote carried
 * `"cause":{}`. Not "sometimes" — every one. So the API log could show that a query
 * failed and what the SQL was, but not why, and the pool-acquisition verdict had to be
 * reconstructed from Postgres counters instead of from the log line the app already wrote.
 *
 * Why `{}`: an `Error` keeps `message`/`stack` as non-enumerable own properties, and pino
 * only unwraps an error handed to it under the `err` key. `cause: err.cause` is a plain
 * object property holding an Error, so it serialises to an empty object. And the reason
 * genuinely lives only there — drizzle-orm 0.45.2 `errors.js:10-19` builds
 * `Failed query: …\nparams: …` as the message and moves the driver's error to `.cause`,
 * so pg-pool 3.13.0 `index.js:224`'s `timeout exceeded when trying to connect` (the
 * statement of "all 25 pool connections were held by a stalled disc, this request never
 * got one") is invisible in `message`.
 *
 * These tests run over a REAL pino instance writing to an in-process sink, because the
 * defect is in the serialised line, not in the argument passed to `logger.error`: a
 * stubbed logger would have gone green with `"cause":{}` still in production's logs.
 *
 * The captured fields are a deliberate whitelist. `detail`, `hint`, `where` and
 * `internalQuery` quote actual row values (a foreign-key failure prints the offending key,
 * and Postgres names the column contents in `detail`), and this repo's logs are a
 * docker json-file on shared storage — so they are excluded, and asserted excluded, here.
 */

const harness = vi.hoisted(() => ({ lines: [] as string[] }));

vi.mock("../lib/logger", async () => {
  const pino = (await import("pino")).default;
  const { Writable } = await import("node:stream");
  const sink = new Writable({
    write(chunk, _encoding, callback) {
      harness.lines.push(String(chunk));
      callback();
    },
  });
  return { logger: pino({ level: "info" }, sink) };
});

/** drizzle-orm 0.45.2 `errors.js:10` — `new DrizzleQueryError(query, params, cause)`. */
function drizzleQueryError(query: string, params: string, cause: Error): Error {
  const err = new Error(`Failed query: ${query}\nparams: ${params}`, { cause });
  err.name = "DrizzleQueryError";
  return err;
}

/** pg-protocol's `DatabaseError`: the verdict arrives as own properties, not in the message. */
function pgDatabaseError(message: string, fields: Record<string, string>): Error {
  const err = new Error(message);
  err.name = "DatabaseError";
  for (const [key, value] of Object.entries(fields)) {
    (err as unknown as Record<string, string>)[key] = value;
  }
  return err;
}

async function appThrowing(thrown: unknown): Promise<express.Express> {
  const { errorHandler } = await import("./errorHandler");
  const app = express();
  app.use(express.json());
  app.get("/probe", () => {
    throw thrown;
  });
  app.post("/probe", () => {
    throw thrown;
  });
  app.use(errorHandler);
  return app;
}

/** The single record the handler wrote, parsed from real pino output. */
async function loggedRecord(): Promise<Record<string, unknown>> {
  // pino writes synchronously into a Writable, but give the stream one turn to flush so a
  // future async transport cannot turn a missing line into a passed assertion.
  await new Promise((resolve) => setImmediate(resolve));
  expect(harness.lines).toHaveLength(1);
  return JSON.parse(harness.lines[0]) as Record<string, unknown>;
}

function causesOf(record: Record<string, unknown>): Record<string, unknown>[] {
  return record["causes"] as Record<string, unknown>[];
}

let nodeEnv: string | undefined;

beforeEach(() => {
  nodeEnv = process.env.NODE_ENV;
  harness.lines.length = 0;
});

afterEach(() => {
  process.env.NODE_ENV = nodeEnv;
});

describe("the reason a query failed reaches the log line", () => {
  test("a pool-acquisition timeout names itself instead of serialising to {}", async () => {
    // Exactly the 23 Nov 11:41Z shape: saturated disc → checkpoints back-to-back → all 25
    // pool connections held → the next request never gets one.
    const poolTimeout = new Error("timeout exceeded when trying to connect");
    const err = drizzleQueryError(
      "select sum(grand_total) from bills where bill_date = $1",
      "2026-11-23",
      poolTimeout,
    );

    const res = await request(await appThrowing(err)).get("/probe");
    expect(res.status).toBe(500);

    const record = await loggedRecord();
    const line = harness.lines[0];
    expect(line).not.toContain('"cause":{}');
    expect(causesOf(record)).toHaveLength(1);
    expect(causesOf(record)[0]["message"]).toBe("timeout exceeded when trying to connect");
    expect(causesOf(record)[0]["name"]).toBe("Error");
    expect(line).toContain("timeout exceeded when trying to connect");
  });

  test("a Postgres verdict keeps code/table/constraint and drops the fields that quote row values", async () => {
    const secretDetail = "Failing row contains (42, SYNTHETIC-ROW-VALUE, 500.00).";
    const err = new Error("insert or update failed", {
      cause: pgDatabaseError("duplicate key value violates unique constraint", {
        severity: "ERROR",
        code: "23505",
        table: "bills",
        constraint: "bills_invoice_no_key",
        detail: secretDetail,
        hint: "SYNTHETIC-HINT-VALUE",
        where: "SYNTHETIC-WHERE-VALUE",
        internalQuery: "SYNTHETIC-INTERNAL-QUERY-VALUE",
      }),
    });

    await request(await appThrowing(err)).get("/probe");

    const record = await loggedRecord();
    const line = harness.lines[0];
    const cause = causesOf(record)[0];
    expect(cause["code"]).toBe("23505");
    expect(cause["table"]).toBe("bills");
    expect(cause["constraint"]).toBe("bills_invoice_no_key");
    expect(cause["severity"]).toBe("ERROR");
    expect(cause["name"]).toBe("DatabaseError");
    for (const sentinel of [
      "SYNTHETIC-ROW-VALUE",
      "SYNTHETIC-HINT-VALUE",
      "SYNTHETIC-WHERE-VALUE",
      "SYNTHETIC-INTERNAL-QUERY-VALUE",
    ]) {
      expect(line).not.toContain(sentinel);
    }
  });

  test("a cause that is a bare string is still captured", async () => {
    // Some drivers and hand-rolled wrappers set `cause` to a string, not an Error.
    await request(await appThrowing(new Error("request failed", { cause: "socket hang up" })))
      .get("/probe");

    const record = await loggedRecord();
    expect(causesOf(record)).toEqual([{ name: null, message: "socket hang up" }]);
  });

  test("a chain deeper than the bound is truncated, not printed in full", async () => {
    const err = new Error("level-0", {
      cause: new Error("level-1", {
        cause: new Error("level-2", { cause: new Error("level-3", { cause: new Error("level-4") }) }),
      }),
    });

    await request(await appThrowing(err)).get("/probe");

    const record = await loggedRecord();
    expect(causesOf(record).map((c) => c["message"])).toEqual(["level-1", "level-2", "level-3"]);
  });

  test("an error with no cause logs an empty chain and no bogus field", async () => {
    await request(await appThrowing(new Error("manual failure"))).get("/probe");

    const record = await loggedRecord();
    expect(causesOf(record)).toEqual([]);
    expect(harness.lines[0]).not.toContain('"cause":{}');
  });
});

describe("what the client is told", () => {
  test("in production the 500 body stays generic — the cause text is not sent to the browser", async () => {
    process.env.NODE_ENV = "production";
    const err = drizzleQueryError(
      "select * from radiology_lesions where study_uid = $1",
      "1.2.826.0.1",
      new Error("timeout exceeded when trying to connect"),
    );

    const res = await request(await appThrowing(err)).get("/probe");
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "Internal server error" });
    expect(JSON.stringify(res.body)).not.toContain("timeout exceeded");
    // The operator still gets the reason, but only server-side.
    const record = await loggedRecord();
    expect(causesOf(record)[0]["message"]).toBe("timeout exceeded when trying to connect");
  });

  test("outside production the body carries the cause chain too", async () => {
    process.env.NODE_ENV = "development";
    const err = drizzleQueryError("select 1", "", new Error("timeout exceeded when trying to connect"));

    const res = await request(await appThrowing(err)).get("/probe");
    expect(res.status).toBe(500);
    expect(res.body["causes"]).toHaveLength(1);
    expect(res.body["causes"][0]["message"]).toBe("timeout exceeded when trying to connect");
    expect(typeof res.body["stack"]).toBe("string");
  });

  test("express's own malformed-JSON error still answers 400 with its clean message", async () => {
    // Control for the change: this handler maps body-parser's `entity.parse.failed` to a
    // 400 and a readable message. Real broken bytes, not a hand-built error object.
    process.env.NODE_ENV = "production";
    const { errorHandler } = await import("./errorHandler");
    const app = express();
    app.use(express.json());
    app.post("/probe", (_req, res) => {
      res.status(200).json({ ok: true });
    });
    app.use(errorHandler);

    const res = await request(app).post("/probe").type("json").send('{"a": 1,,}');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Request body is not valid JSON." });
    const record = await loggedRecord();
    expect(record["status"]).toBe(400);
    expect(record["bodyParserType"]).toBe("entity.parse.failed");
  });
});
