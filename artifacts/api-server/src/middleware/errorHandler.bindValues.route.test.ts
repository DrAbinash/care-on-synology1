import { describe, expect, test, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";
import { DrizzleQueryError } from "drizzle-orm/errors";

/**
 * The global handler logged the SQL and its VALUES.
 *
 * It writes `message: err.message` and `stack: err.stack` as plain string fields, so pino's
 * `err` serializer never sees them and cannot withhold anything — measured as 3 of the 97
 * production records that carried bind values on 23 Nov (the other 94 came through the
 * serializer and are covered by `lib/logScrub.test.ts`). This file proves the handler itself
 * scrubs, at both emit sites: the log record and the development response body.
 *
 * The logger is mocked with a REAL pino instance writing to an in-process sink, so the
 * assertion lands on the line the handler produced rather than on a stub's call arguments.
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

const BILL_NAME = "SYNTHETIC-STAFF-NAME";
const BILL_PHONE = "9804400000";
const REPORT_TEXT = "SYNTHETIC REPORT FREE TEXT";
const USER_ID = "SYNTHETIC-USER-ID-4242";
const POOL_TIMEOUT = "timeout exceeded when trying to connect";

async function appThrowing(thrown: unknown): Promise<express.Express> {
  const { errorHandler } = await import("./errorHandler");
  const app = express();
  app.get("/probe", () => {
    throw thrown;
  });
  app.use(errorHandler);
  return app;
}

async function record(): Promise<Record<string, unknown>> {
  await new Promise((resolve) => setImmediate(resolve));
  expect(harness.lines).toHaveLength(1);
  return JSON.parse(harness.lines[0]) as Record<string, unknown>;
}

beforeEach(() => {
  harness.lines.length = 0;
});

describe("the record the handler writes", () => {
  test("carries the SQL and the reason, and not the bill's own values", async () => {
    const err = new DrizzleQueryError(
      "select sum(grand_total) from bills where patient_phone = $1 and staff_name = $2",
      [BILL_PHONE, BILL_NAME],
      new Error(POOL_TIMEOUT),
    );

    const res = await request(await appThrowing(err)).get("/probe");
    expect(res.status).toBe(500);

    const line = harness.lines[0];
    const parsed = await record();
    expect(line).not.toContain(BILL_PHONE);
    expect(line).not.toContain(BILL_NAME);
    expect(String(parsed.message)).toContain("bills");
    expect(String(parsed.message)).toContain("$1");
    expect(String(parsed.message)).toContain("2 bound values withheld");
    expect(String(parsed.stack)).toContain("    at ");
    expect(String(parsed.stack)).not.toContain(BILL_PHONE);
  });

  test("a second set of values nested in the cause chain is withheld too", async () => {
    // drizzle errors wrapping drizzle errors: the inner query's values reach the log as the
    // cause's own message, which is a third field the `err` serializer cannot reach.
    const inner = new DrizzleQueryError(
      "insert into patient_reports (text) values ($1)",
      [REPORT_TEXT],
      new Error(POOL_TIMEOUT),
    );
    const outer = new DrizzleQueryError("select 1 from users", [USER_ID], inner);

    await request(await appThrowing(outer)).get("/probe");

    const parsed = await record();
    const line = harness.lines[0];
    expect(line).not.toContain(REPORT_TEXT);
    expect(line).not.toContain(USER_ID);
    const causes = parsed.causes as Record<string, unknown>[];
    expect(causes[0].message).toContain("patient_reports");
    expect(causes[0].message).toContain("1 bound value withheld");
    expect(String(causes[0].message)).not.toContain(REPORT_TEXT);
    // The chain is walked to the driver's own sentence, which is the reason for the outage.
    expect(causes[1].message).toBe(POOL_TIMEOUT);
  });

  test("an error that is not drizzle's is logged exactly as it always was", async () => {
    const err = new Error('duplicate key value violates unique constraint "bills_invoice_no_key"');
    await request(await appThrowing(err)).get("/probe");
    const parsed = await record();
    expect(parsed.message).toBe(err.message);
  });
});

describe("what the handler answers", () => {
  let nodeEnv: string | undefined;

  beforeEach(() => {
    nodeEnv = process.env.NODE_ENV;
  });

  afterEach(() => {
    process.env.NODE_ENV = nodeEnv;
  });

  test("the development body no longer repeats the values back", async () => {
    process.env.NODE_ENV = "development";
    const err = new DrizzleQueryError("select * from patients where phone = $1", [BILL_PHONE], new Error(POOL_TIMEOUT));
    const res = await request(await appThrowing(err)).get("/probe");
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(BILL_PHONE);
    expect(res.body.detail).toContain("1 bound value withheld");
    expect(res.body.causes[0].message).toBe(POOL_TIMEOUT);
  });

  test("production still answers the generic sentence and nothing else", async () => {
    process.env.NODE_ENV = "production";
    const err = new DrizzleQueryError("select * from patients where phone = $1", [BILL_PHONE], new Error(POOL_TIMEOUT));
    const res = await request(await appThrowing(err)).get("/probe");
    expect(res.body).toEqual({ error: "Internal server error" });
    await record();
    expect(harness.lines[0]).not.toContain(BILL_PHONE);
  });
});
