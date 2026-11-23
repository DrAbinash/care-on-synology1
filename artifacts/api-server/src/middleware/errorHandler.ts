import type { Request, Response, NextFunction } from "express";
import { logger } from "../lib/logger";
import { withholdFromError } from "../lib/logScrub";

/**
 * Centralised error handler for the Express API.
 *
 * Rules:
 *  - In production: NEVER return stack traces or internal error details to the client.
 *  - In development: include the stack for easier debugging.
 *  - Validation / Zod errors → 400 with a clean message.
 *  - Auth / permission errors → 401 / 403 (already handled upstream).
 *  - Everything else → 500 with a generic message.
 *
 * This middleware must be registered AFTER all routes and BEFORE any other
 * catch-all (e.g. SPA fallback) so that API errors are handled first.
 */

export interface ApiError extends Error {
  statusCode?: number;
  isValidation?: boolean;
}

/**
 * The Postgres verdict worth keeping, and nothing that can carry a row's values:
 * `detail`, `hint`, `where` and `internalQuery` quote actual data (a foreign-key
 * failure names the offending key), and this repo's logs are a docker json-file on
 * shared storage. `code` + `table` + `constraint` identify the fault without it.
 */
const CAUSE_FIELDS = ["severity", "code", "table", "constraint"] as const;

/**
 * Flatten the cause chain into plain objects.
 *
 * An `Error` has non-enumerable `message`/`stack`, so passing `err.cause` straight
 * into a log field serialises to `{}` — pino only unwraps errors under the `err`
 * key. Every 500 this handler logged between 08:00 and 18:00 IST on 23 Nov carried
 * `"cause":{}`, which is why the array-stall outage could not be named from the API
 * log alone. Depth is bounded so a pathological chain cannot make the line huge.
 */
export function describeCauseChain(err: unknown, maxDepth = 3): Record<string, unknown>[] {
  const chain: Record<string, unknown>[] = [];
  let current = (err as { cause?: unknown } | null)?.cause;
  for (let depth = 0; current && depth < maxDepth; depth++) {
    if (current instanceof Error) {
      // Each link is withheld from its OWN `params`: a drizzle error nested inside another
      // drizzle error carries a second set of row values in its message.
      const described: Record<string, unknown> = {
        name: current.name,
        message: withholdFromError(current, current.message),
      };
      for (const field of CAUSE_FIELDS) {
        const value = (current as unknown as Record<string, unknown>)[field];
        if (typeof value === "string" && value.length > 0) described[field] = value;
      }
      chain.push(described);
      current = (current as { cause?: unknown }).cause;
    } else {
      chain.push({ name: null, message: typeof current === "string" ? current : null });
      break;
    }
  }
  return chain;
}

export function errorHandler(
  err: ApiError,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  const isProd = process.env.NODE_ENV === "production";

  // Express's own body-parser (express.json()) throws errors with `.status`
  // (and sometimes `.statusCode`), e.g. malformed JSON in the request body
  // (`err.type === "entity.parse.failed"`) or a payload over the configured
  // size limit (`err.type === "entity.too.large"`). Previously this handler
  // only checked `err.statusCode`, so those errors fell through to the
  // generic 500 branch below — a client sending broken JSON saw "Internal
  // server error" instead of a clear "your request body isn't valid JSON"
  // message, which is confusing to debug from the frontend and looks like a
  // server bug rather than a malformed request.
  const bodyParserType = (err as any).type as string | undefined;
  let status = err.statusCode ?? (err as any).status ?? 500;
  let message = err.message;
  if (bodyParserType === "entity.parse.failed") {
    status = 400;
    message = "Request body is not valid JSON.";
  } else if (bodyParserType === "entity.too.large") {
    status = 413;
    message = "Request body is too large.";
  }

  // Log everything server-side so we can investigate later. The message and the stack are
  // withheld first: when the error is drizzle's, both carry the row's own values (measured 97
  // production records in one day, median 4,304 characters of them).
  logger.error({
    message: withholdFromError(err, err.message),
    stack: err.stack ? withholdFromError(err, err.stack) : undefined,
    causes: describeCauseChain(err),
    status,
    bodyParserType: bodyParserType ?? null,
    url: _req.originalUrl,
    method: _req.method,
  }, "API error caught by global handler");

  // Never leak stack traces or internal details in production.
  const response: Record<string, unknown> = { error: "Internal server error" };

  if ((status === 400 || status === 413) && message) {
    response.error = message;
  }
  if (!isProd) {
    // Withheld outside production too, because "not production" includes `pnpm dev:isolated`,
    // which by design runs against a restored copy of real production data.
    response.detail = withholdFromError(err, err.message);
    response.stack = err.stack ? withholdFromError(err, err.stack) : undefined;
    response.causes = describeCauseChain(err);
  }

  res.status(status).json(response);
}

/**
 * Express wrapper that catches async route errors and forwards them to the
 * global error handler. Use this around any route handler that returns a Promise.
 */
export function asyncHandler(fn: (req: Request, res: Response, next: NextFunction) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}
