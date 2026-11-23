import { describe, expect, test, afterAll } from "vitest";
import pino, { type Logger } from "pino";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { Writable } from "node:stream";
import {
  boundValuesOf,
  withholdBoundValues,
  withholdFromError,
  withholdValuesInError,
} from "./logScrub";

/**
 * drizzle throws the row's own values at the log line, and pino copies them out verbatim.
 *
 * Measured in production on 23 Nov: 97 records in one day carried a `\nparams:` segment —
 * 94 of them also carrying the `"params":[…]` array key, median 4,304 characters of values
 * each, 391,181 characters in total — and this repo's logs are a plain json-file on shared
 * storage. The fixtures below are the real `DrizzleQueryError` from the installed
 * `drizzle-orm/errors`, not a hand-built look-alike, because the exact shape of the segment
 * is what the withholding depends on.
 *
 * Sentinels stand in for row data. Nothing here is a real name, and the assertions are about
 * the sentinels being ABSENT from output that is otherwise complete.
 */
const NAME = "SYNTHETIC-PATIENT-NAME";
const PHONE = "9804400000";
const SQL = "insert into viewer_measurements (lesion_id, staff_name, length_mm) values ($1, $2, $3)";
const POOL_TIMEOUT = "timeout exceeded when trying to connect";

function drizzleError(values: unknown[] = [1, NAME, PHONE]): DrizzleQueryError {
  return new DrizzleQueryError(SQL, values, new Error(POOL_TIMEOUT));
}

describe("what drizzle actually puts in the error", () => {
  test("the values are interpolated into the message AND kept as an array", () => {
    const err = drizzleError();
    expect(err.message).toBe(`Failed query: ${SQL}\nparams: 1,${NAME},${PHONE}`);
    expect(boundValuesOf(err)).toBe(`1,${NAME},${PHONE}`);
  });

  test("pino's standard serializer copies all three carriers", () => {
    const out = pino.stdSerializers.err(drizzleError());
    expect(out.message).toContain(NAME);
    expect(out.stack).toContain(NAME);
    expect(out.params).toEqual([1, NAME, PHONE]);
  });
});

describe("withholding the values without losing the diagnosis", () => {
  test("the cause sentence pino appends after the values survives the cut", () => {
    const err = drizzleError();
    // Exactly the string pino writes under the `err` key: drizzle's message plus the cause.
    const text = `${err.message}: ${POOL_TIMEOUT}`;
    const scrubbed = withholdFromError(err, text);
    expect(scrubbed).not.toContain(NAME);
    expect(scrubbed).not.toContain(PHONE);
    expect(scrubbed).toContain(SQL);
    expect(scrubbed).toContain("[3 bound values withheld]");
    expect(scrubbed).toContain(POOL_TIMEOUT);
  });

  test("a single bound value is labelled as one, not as a plural", () => {
    expect(withholdFromError(drizzleError([NAME]), `Failed query: q\nparams: ${NAME}`)).toBe(
      "Failed query: q\nparams: [1 bound value withheld]",
    );
  });

  test("an unrecognised params shape is still withheld, bounded by the frames that follow", () => {
    // An error whose `params` no longer render the way the message does — the version drift
    // case. The exact cut cannot match, so the fallback must censor anyway.
    const err = new Error(`Failed query: ${SQL}\nparams: ${NAME}|${PHONE}\n    at Object.<anonymous>`);
    (err as unknown as { params: unknown[] }).params = [NAME, PHONE];
    const scrubbed = withholdFromError(err, err.message);
    expect(scrubbed).not.toContain(NAME);
    expect(scrubbed).not.toContain(PHONE);
    expect(scrubbed).toContain("    at Object.<anonymous>");
  });

  test("an error that is not drizzle's is left byte-for-byte alone", () => {
    const text = `duplicate key value violates unique constraint "bills_invoice_no_key"`;
    expect(withholdFromError(new Error(text), text)).toBe(text);
    expect(withholdFromError(new Error("no marker here"), "no marker here")).toBe("no marker here");
  });

  test("withholdValuesInError keeps every key pino kept, and blanks only the values", () => {
    const out = withholdValuesInError(drizzleError(), pino.stdSerializers.err);
    expect(out.type).toBe("DrizzleQueryError");
    expect(out.query).toBe(SQL);
    expect(out.message).not.toContain(NAME);
    expect(out.stack).not.toContain(NAME);
    expect(out.params).toBe("[3 bound values withheld]");
    expect(String(out.message)).toContain(POOL_TIMEOUT);
    expect(String(out.stack)).toContain("    at ");
  });

  test("a payload that is not an Error does not throw", () => {
    // Measured against pino 9.14: `err: undefined` never reaches a serializer and a non-object
    // is written verbatim, so the inputs that matter are plain objects and strings.
    expect(() => withholdValuesInError({}, pino.stdSerializers.err)).not.toThrow();
    expect(() => withholdValuesInError("just a string", pino.stdSerializers.err)).not.toThrow();
    expect(withholdBoundValues("nothing to cut", null, "[bound values withheld]")).toBe(
      "nothing to cut",
    );
  });
});

describe("the shipped logger is actually wired to it", () => {
  // Import order matters: production mode selects pino's plain json destination instead of the
  // pino-pretty transport, and the transport would swallow the swap below.
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk, _encoding, callback) {
      lines.push(String(chunk));
      callback();
    },
  });
  let restore: (() => void) | null = null;

  async function captureRealLogger(): Promise<{ logger: Logger; restore: () => void }> {
    const priorEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    const mod = await import("../lib/logger");
    const symbols = (pino as unknown as { symbols: Record<string, symbol> }).symbols;
    const target = mod.logger as unknown as Record<symbol, unknown>;
    const original = target[symbols.streamSym];
    restore = () => {
      target[symbols.streamSym] = original;
      process.env.NODE_ENV = priorEnv;
    };
    target[symbols.streamSym] = sink;
    return { logger: mod.logger, restore };
  }

  afterAll(() => restore?.());

  test("logger.error({ err }) writes the SQL and the reason but no row values", async () => {
    const { logger } = await captureRealLogger();
    lines.length = 0;
    logger.error({ err: drizzleError() }, "viewer-measurements: save failed");
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(NAME);
    expect(lines[0]).not.toContain(PHONE);
    // What an operator needs is all still in the line.
    expect(lines[0]).toContain(POOL_TIMEOUT);
    expect(lines[0]).toContain("viewer_measurements");
    expect(lines[0]).toContain("$1");
    expect(lines[0]).toContain("3 bound values withheld");
  });

  test("req.log — a child logger — inherits the withholding", async () => {
    const { logger } = await captureRealLogger();
    lines.length = 0;
    // pino-http gives every request a child of this logger, which is what route handlers write to.
    logger.child({ req: { id: "r1" } }).error({ err: drizzleError() }, "bills: list failed");
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(NAME);
    expect(lines[0]).toContain(POOL_TIMEOUT);
  });
});
