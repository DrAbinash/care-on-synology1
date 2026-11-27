// ============================================================================
// What a stored outbox error actually means, in words the operator can act on.
//
// `integration_outbox.last_error` holds one of a known set of strings written by
// the dispatcher in `services/integration/outbox.ts`:
//   `http_<status>`               — Hope answered, and refused (line ~430)
//   `fetch failed: <CODE>: …`     — the transport never got an answer; the real
//                                   reason is the errno inside it (deliveryErrorReason)
//   `timeout`                     — the abort fired before Hope responded
//   `delivery_not_configured`     — no callback URL or signing secret (line ~369)
//   `delivery_abandoned`          — a worker claimed the row and never reported back
//   `manual_retry`                — an operator pressed Retry; not a failure at all
//
// The screen used to print that raw token in a 180-pixel truncated cell. On
// 2026-11-27 the clinic had 23 dead letters reading
// `fetch failed: ENOTFOUND: getaddrinfo ENOTFOUND hope_hospital_app`, and nothing
// on the screen said that this is a Docker DNS gap rather than Hope being down —
// so the operator pressed Retry, watched it go dead again, and had no way to tell
// the two apart. This module turns each token into "what happened" + "what fixes
// it". Pure: no imports, so it runs in a test without a database.
// ============================================================================

export type CallbackFailureKind =
  | "dns"
  | "refused"
  | "unroutable"
  | "timeout"
  | "tls"
  | "rejected"
  | "not_accepted"
  | "not_configured"
  | "abandoned"
  | "requeued"
  | "unknown";

export interface CallbackFailureHelp {
  kind: CallbackFailureKind;
  meaning: string;
  fix: string;
  /** True when CARE never reached Hope, so a retry is safe to press. */
  reachedHope: boolean;
}

/** Keeps the raw errno text in a sentence the error cell can actually show. */
function short(detail: string): string {
  const d = detail.trim();
  return d.length > 120 ? `${d.slice(0, 117)}…` : d;
}

/**
 * errno → words. Matched on the code, not on a whole message: `fetch` puts the
 * code in `err.cause.code` and the message alongside it, so the suffix varies
 * (`getaddrinfo ENOTFOUND x`, `connect ECONNREFUSED 172.18.0.5:3000`).
 */
const CODES: Array<{ re: RegExp; kind: CallbackFailureKind; meaning: (detail: string) => string; fix: string }> = [
  {
    re: /ENOTFOUND|EAI_AGAIN/,
    kind: "dns",
    meaning: (d) => `CARE could not look up the address for Hope (${short(d)}). No request left the building — Hope was never asked.`,
    fix: "A container name (like `hope_hospital_app`) only resolves on the Docker network that registered it. Either attach `care-api` to that network, or put an address CARE can resolve in the callback URL. Pressing Retry cannot fix this.",
  },
  {
    re: /ECONNREFUSED/,
    kind: "refused",
    meaning: (d) => `CARE reached the host but nothing was listening on that port (${short(d)}).`,
    fix: "Check that Hope's app is up and published to the host in the callback URL — a stopped container refuses, a stopped Docker daemon times out.",
  },
  {
    re: /EHOSTUNREACH|ENETUNREACH|ENETDOWN/,
    kind: "unroutable",
    meaning: (d) => `CARE had no route to Hope's address (${short(d)}).`,
    fix: "The callback host is on a network `care-api` is not attached to. Add the network, or point the URL at an address on one it has.",
  },
  {
    re: /ETIMEDOUT|ESOCKETTIMEDOUT|ECONNRESET|socket hang up/,
    kind: "timeout",
    meaning: (d) => `The connection to Hope died before it answered (${short(d)}).`,
    fix: "Hope may have been restarting, or a proxy between the two dropped the connection. Retry once; if it repeats, test the connection from the Hope server itself.",
  },
  {
    re: /unable to verify the first certificate|self[- ]signed|certificate has expired|CERT_ALT_NAME|HOSTNAME isn.t certified|unable to get local issuer|DEPTH_ZERO/,
    kind: "tls",
    meaning: () => "CARE reached Hope over HTTPS but rejected its certificate.",
    fix: "Install a certificate the CARE server trusts on the callback host, or use the plain-HTTP address on the private network. Do not disable TLS verification.",
  },
];

/** `http_<status>` — Hope answered and refused. */
const HTTP = /^http_(\d{3})$/;

function httpHelp(status: number): CallbackFailureHelp {
  if (status === 401 || status === 403) {
    return {
      kind: "rejected",
      meaning: `Hope answered ${status}: it received the event but did not accept the credentials.`,
      fix: "The signing secret or API key on the two sides no longer match. Rotate the key on the Hope connection screen and paste the new value into Hope's `CARE_PARTNER_KEY`.",
      reachedHope: true,
    };
  }
  if (status === 404) {
    return {
      kind: "rejected",
      meaning: "Hope answered 404: the callback path in the URL does not exist on that server.",
      fix: "The URL points at a host that is up but not at CARE's integration receiver. Check the full path, including whether it needs the reverse proxy's prefix.",
      reachedHope: true,
    };
  }
  if (status === 409 || status === 422) {
    return {
      kind: "not_accepted",
      meaning: `Hope answered ${status}: it received the event and refused this particular payload.`,
      fix: "Open the attempt history for this row — the response body carries Hope's reason. This is a data problem, not a connection problem, and retrying sends the same refusal.",
      reachedHope: true,
    };
  }
  if (status >= 500) {
    return {
      kind: "not_accepted",
      meaning: `Hope answered ${status}: its server faulted while handling the event.`,
      fix: "Hope's own logs hold the exception. CARE will keep retrying on the backoff curve until the attempts run out.",
      reachedHope: true,
    };
  }
  return {
    kind: "not_accepted",
    meaning: `Hope answered ${status}, which CARE does not treat as delivered.`,
    fix: "Check the attempt history for the response body.",
    reachedHope: true,
  };
}

/**
 * `raw` is the value of `integration_outbox.last_error` (or an attempt row's
 * `error`). Returns null for the states that are not failures — a sent row has
 * `last_error = NULL`, and `manual_retry` is what a press writes, not a fault.
 */
export function classifyCallbackError(raw: string | null | undefined): CallbackFailureHelp | null {
  const text = (raw ?? "").trim();
  if (!text) return null;
  if (text === "manual_retry") return null;

  if (text === "delivery_not_configured") {
    return {
      kind: "not_configured",
      meaning: "CARE has no callback URL or no signing secret for this partner, so it never sent anything.",
      // The code is written generically on purpose: this classifier does not know which
      // partner it is describing, and naming HOPE's variable here would be a lie for the
      // next partner that reuses the queue.
      fix: "Set the partner's callback URL on the Hope connection screen (or INTEGRATION_<CODE>_CALLBACK_URL) and the matching INTEGRATION_<CODE>_SIGNING_SECRET. This does not spend retry budget — the row goes out on its own once configured.",
      reachedHope: false,
    };
  }
  if (text === "delivery_abandoned") {
    return {
      kind: "abandoned",
      meaning: "A CARE worker claimed this event and stopped reporting on it, so the lease expired and another worker took it back.",
      fix: "Usually a deploy or a container restart mid-delivery. One attempt was charged. If it repeats without a deploy, the API process is being killed during dispatch.",
      reachedHope: false,
    };
  }

  const http = HTTP.exec(text);
  if (http) return httpHelp(Number(http[1]));

  for (const entry of CODES) {
    const m = entry.re.exec(text);
    if (m) {
      return {
        kind: entry.kind,
        meaning: entry.meaning(text.replace(/^fetch failed:\s*/i, "")),
        fix: entry.fix,
        reachedHope: false,
      };
    }
  }

  if (/^timeout$/i.test(text)) {
    return {
      kind: "timeout",
      meaning: "CARE gave up waiting for Hope: the request was sent and no answer came back inside the dispatch timeout.",
      fix: "Hope's receiver may be blocked on its own database, or the response is being held by a proxy. Test the connection below to see if it answers now.",
      reachedHope: false,
    };
  }

  return {
    kind: "unknown",
    meaning: `CARE recorded: ${short(text)}`,
    fix: "Open the attempt history for this row to see every response Hope gave.",
    reachedHope: false,
  };
}

/** The host CARE is actually trying to reach, for the "test connection" affordance. */
export function callbackHost(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}
