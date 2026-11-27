// ============================================================================
// "Test connection" — ask the callback route CARE really delivers to, right now.
//
// Why this exists: on 2026-11-27 the Hope connection screen showed 23 dead letters
// whose stored error was `fetch failed: ENOTFOUND: getaddrinfo ENOTFOUND
// hope_hospital_app`. Retry re-queued them, the dispatcher failed them again in the
// same way, and nothing on the screen could tell the operator that the address was
// unreachable *from inside the care-api container* while Hope itself was healthy —
// the two stacks sit on different Docker networks, so the container name does not
// resolve. The only way to find that out was a shell on the NAS.
//
// This probe answers the same question from the same place a delivery runs: it calls
// `deliveryConfigFor`, the one function that decides where events go (an environment
// override wins over the DB column there, so probing the column alone would test a
// URL CARE never uses).
//
// Two deliberate limits:
//   • It sends a GET with no signature and no secret. The receiver takes signed
//     POSTs, so a 404/405 here is SUCCESS for reachability purposes and must never
//     be reported as "Hope refused the report" — only an actual delivery attempt can
//     say that. Nothing a person can read as accepted is derived from this probe.
//   • It takes no URL argument. The address probed is the one already configured for
//     the partner; an admin endpoint that fetches whatever the browser asks is an
//     internal-network request primitive, not a diagnostic.
// ============================================================================
import { callbackHost, classifyCallbackError, type CallbackFailureHelp } from "../../lib/callbackFailure";
import { deliveryConfigFor, deliveryErrorReason } from "./outbox";

export interface CallbackProbe {
  /** False when there is nothing to probe (no URL / no secret configured). */
  attempted: boolean;
  partnerCode: string;
  /** Host+port only. The path can carry identifiers and is not echoed. */
  host: string | null;
  /** True when an HTTP response came back at all — DNS, TCP and TLS all worked. */
  reachable: boolean;
  httpStatus: number | null;
  durationMs: number;
  /** The same token `integration_outbox.last_error` would hold for this outcome. */
  token: string;
  /** Null when reachable: there is nothing to explain. */
  help: CallbackFailureHelp | null;
  summary: string;
}

const PROBE_TIMEOUT_MS = 5_000;

/**
 * A GET that reaches *any* HTTP status proves the three things an ENOTFOUND does not:
 * the name resolves, the port accepts a connection, and TLS validates. `headOk` is
 * therefore worded as reachability, never as delivery.
 */
export async function probeCallbackRoute(partnerId: number | null): Promise<CallbackProbe> {
  const { code, cfg } = await deliveryConfigFor(partnerId);
  const host = callbackHost(cfg.url);

  if (!cfg.url || !cfg.secret) {
    const token = "delivery_not_configured";
    return {
      attempted: false, partnerCode: code, host, reachable: false, httpStatus: null,
      durationMs: 0, token, help: classifyCallbackError(token),
      summary: cfg.url
        ? `CARE has a callback address (${host}) but no signing secret, so it sends nothing.`
        : "CARE has no callback address for this partner, so it sends nothing.",
    };
  }

  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(cfg.url, { method: "GET", signal: controller.signal, headers: { "x-care-probe": "1" } });
    const durationMs = Date.now() - startedAt;
    // Drained and discarded rather than left unread: an unauthenticated endpoint could
    // return a page, and nothing a person is shown here may be derived from it.
    await res.text().catch(() => "");
    return {
      attempted: true, partnerCode: code, host, reachable: true, httpStatus: res.status,
      durationMs, token: `http_${res.status}`, help: null,
      summary: res.status === 404 || res.status === 405
        ? `${host} answered HTTP ${res.status} in ${durationMs} ms. That is expected for a probe: the receiver takes signed POSTs, so the address, the port and the network path are all good.`
        : res.status >= 500
          ? `${host} answered HTTP ${res.status} in ${durationMs} ms. The network path to Hope works, but its server faulted on this request — a delivery may still succeed, so retry the dead letters.`
          : `${host} answered HTTP ${res.status} in ${durationMs} ms — the network path to Hope works.`,
    };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const token = err && typeof err === "object" && (err as Error).name === "AbortError"
      ? "timeout"
      : deliveryErrorReason(err);
    const help = classifyCallbackError(token);
    return {
      attempted: true, partnerCode: code, host, reachable: false, httpStatus: null,
      durationMs, token, help,
      summary: help?.meaning ?? `The probe failed: ${token}`,
    };
  } finally {
    clearTimeout(timer);
  }
}
