import pino from "pino";
import { withholdValuesInError } from "./logScrub";

const isProduction = process.env.NODE_ENV === "production";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  // drizzle puts the row's own values into the error it throws (`Failed query: …\nparams: …`,
  // plus `query`/`params` as separate keys), and pino's standard serializer copies all three
  // into the log line. 97 such records were measured in one production day. Values are
  // withheld; the SQL text, the Postgres verdict and the cause message are not.
  // Applies to `req.log` too: pino-http children inherit the parent's serializers.
  serializers: { err: (e) => withholdValuesInError(e, pino.stdSerializers.err) },
  redact: [
    "req.headers.authorization",
    "req.headers.cookie",
    "res.headers['set-cookie']",
  ],
  ...(isProduction
    ? {}
    : {
        transport: {
          target: "pino-pretty",
          options: { colorize: true },
        },
      }),
});
