/**
 * Keep SQL bind values out of the logs, keep everything that explains the failure.
 *
 * drizzle-orm's `DrizzleQueryError` builds its message as
 * `Failed query: <sql>\nparams: <the bound values joined by commas>` (see
 * `drizzle-orm/errors.js` — `super(\`Failed query: ${query}\nparams: ${params}\`)`) and pino
 * then appends `": <cause message>"` to that same string. The bound values ARE row data: a
 * staff name, a patient's phone, a report's free text. Measured in production on 23 Nov:
 * 97 records in one day carried them — median 4,304 characters each, 391,181 characters in
 * total — and these logs are a plain json-file on shared storage.
 *
 * So the values are withheld and nothing else is: the SQL text (it uses `$1`-style
 * placeholders, so it carries no row data), how many values were bound, the Postgres
 * verdict fields, and the cause's message — which is the one sentence that says WHY the
 * query failed ("timeout exceeded when trying to connect") and was the entire point of the
 * 23 Nov diagnosis. Removing it to buy privacy would trade a real outage for a hypothetical one.
 *
 * This module imports nothing so a test can run it without a database or a server.
 */

const MARKER = "\nparams: ";
/** pino's own error serializer puts the values under these keys as well as in the message. */
const SEGMENT_ENDS = ["\n    at ", "\ncaused by: "];

export type ErrorLike = { params?: unknown; query?: unknown; message?: unknown };

/** The exact string drizzle interpolated after the marker, or null if this is not that shape. */
export function boundValuesOf(err: unknown): string | null {
  const params = (err as ErrorLike | null)?.params;
  if (!Array.isArray(params)) return null;
  return params.map((value) => String(value)).join(",");
}

function labelFor(err: unknown): string {
  const params = (err as ErrorLike | null)?.params;
  return Array.isArray(params)
    ? `[${params.length} bound value${params.length === 1 ? "" : "s"} withheld]`
    : "[bound values withheld]";
}

/**
 * Replace every `\nparams: …` segment in `text`.
 *
 * When `values` matches what sits at the marker the cut is exact, so the cause text pino
 * appended after it survives. When the shape is not recognised the segment is still censored —
 * bounded by a stack frame or a `caused by:` line if one follows, otherwise to the end —
 * because failing towards withholding is the direction that cannot leak.
 */
export function withholdBoundValues(text: string, values: string | null, label: string): string {
  let out = "";
  let rest = text;
  for (;;) {
    const at = rest.indexOf(MARKER);
    if (at === -1) {
      out += rest;
      return out;
    }
    const start = at + MARKER.length;
    let end = rest.length;
    if (values && values.length > 0 && rest.startsWith(values, start)) {
      end = start + values.length;
    } else {
      const stops = SEGMENT_ENDS.map((s) => rest.indexOf(s, start)).filter((i) => i !== -1);
      end = stops.length ? Math.min(...stops) : rest.length;
    }
    out += rest.slice(0, at) + MARKER + label;
    rest = rest.slice(end);
  }
}

/** Withhold the values bound to `err` from `text`, using `err`'s own `params` array. */
export function withholdFromError(err: unknown, text: string): string {
  return withholdBoundValues(text, boundValuesOf(err), labelFor(err));
}

/**
 * pino error serializer: same output as the standard one, with the bound values withheld.
 *
 * `query` is left as it is — placeholders only. `params` becomes the label rather than being
 * deleted, so a reader can tell the values existed and were withheld here on purpose, instead
 * of wondering whether the query really ran with none.
 */
export function withholdValuesInError(
  err: unknown,
  stdErr: (e: unknown) => Record<string, unknown>,
): Record<string, unknown> {
  const out = stdErr(err);
  if (typeof out.message === "string") out.message = withholdFromError(err, out.message);
  if (typeof out.stack === "string") out.stack = withholdFromError(err, out.stack);
  if (Object.prototype.hasOwnProperty.call(out, "params")) {
    out.params = labelFor(err);
  }
  return out;
}
