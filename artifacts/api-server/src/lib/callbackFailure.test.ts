import { describe, expect, it } from "vitest";
import { callbackHost, classifyCallbackError } from "./callbackFailure";

// The vocabulary is fixed by the producer, not invented here. Every string below is
// written by `services/integration/outbox.ts`: `delivery_not_configured` (:369),
// `http_<status>` (:430), `delivery_abandoned` (:282), `manual_retry` (:542), and
// anything at all from `deliveryErrorReason` (:519) which joins
// `message: cause.code: cause.message`.
describe("classifyCallbackError — the six tokens the dispatcher writes", () => {
  it("a DNS failure says the request never left CARE", () => {
    const o = classifyCallbackError("fetch failed: ENOTFOUND: getaddrinfo ENOTFOUND hope_hospital_app");
    expect(o).not.toBeNull();
    expect(o!.kind).toBe("dns");
    expect(o!.reachedHope, "a retry is only safe to advertise when nothing was delivered").toBe(false);
    expect(o!.meaning).toMatch(/could not look up/i);
    expect(o!.meaning).toMatch(/never asked|no request left/i);
    expect(o!.fix).toMatch(/docker network/i);
    // The whole point of the PR: Retry must not be the advice.
    expect(o!.fix).toMatch(/Retry cannot fix this|Pressing Retry/i);
  });

  it("EAI_AGAIN is the same class as ENOTFOUND", () => {
    expect(classifyCallbackError("fetch failed: EAI_AGAIN: getaddrinfo EAI_AGAIN hope.local")?.kind).toBe("dns");
  });

  it("a refused connection is a different fault from an unroutable one", () => {
    expect(classifyCallbackError("fetch failed: ECONNREFUSED: connect ECONNREFUSED 172.18.0.5:3000")?.kind).toBe("refused");
    expect(classifyCallbackError("fetch failed: EHOSTUNREACH: connect EHOSTUNREACH 10.0.0.9:443")?.kind).toBe("unroutable");
    expect(classifyCallbackError("fetch failed: ENETUNREACH: connect ENETUNREACH")?.kind).toBe("unroutable");
  });

  it("the abort timeout and a socket that died are not reported as a Hope refusal", () => {
    expect(classifyCallbackError("timeout")?.kind).toBe("timeout");
    expect(classifyCallbackError("timeout")?.reachedHope).toBe(false);
    expect(classifyCallbackError("fetch failed: ECONNRESET: socket hang up")?.kind).toBe("timeout");
    expect(classifyCallbackError("fetch failed: ETIMEDOUT: connect ETIMEDOUT")?.kind).toBe("timeout");
  });

  it("a bad certificate is named as a certificate problem", () => {
    expect(classifyCallbackError("fetch failed: unable to verify the first certificate")?.kind).toBe("tls");
    expect(classifyCallbackError("fetch failed: self-signed certificate")?.kind).toBe("tls");
    expect(classifyCallbackError("fetch failed: certificate has expired")?.kind).toBe("tls");
  });

  it("http_<status> means Hope really answered", () => {
    const o = classifyCallbackError("http_502");
    expect(o?.kind).toBe("not_accepted");
    expect(o?.reachedHope).toBe(true);
    expect(o?.meaning).toMatch(/502/);
  });

  it("an auth refusal points at the key, not at the network", () => {
    for (const code of [401, 403]) {
      const o = classifyCallbackError(`http_${code}`);
      expect(o?.kind, String(code)).toBe("rejected");
      expect(o?.reachedHope).toBe(true);
      expect(o?.fix).toMatch(/key|secret/i);
      expect(o?.fix).not.toMatch(/docker network/i);
    }
  });

  it("a 404 is a wrong URL, and is not filed under credentials", () => {
    const o = classifyCallbackError("http_404");
    expect(o?.kind).toBe("rejected");
    expect(o?.meaning).toMatch(/404/);
    expect(o?.fix).toMatch(/path|URL/i);
  });

  it("a 409/422 is Hope refusing this payload, not the connection", () => {
    for (const code of [409, 422]) {
      const o = classifyCallbackError(`http_${code}`);
      expect(o?.kind, String(code)).toBe("not_accepted");
      expect(o?.fix).toMatch(/attempt history/i);
      expect(o?.fix, "must not send the operator to rotate keys for a payload refusal").not.toMatch(/rotate/i);
    }
  });

  it("delivery_not_configured does not blame Hope", () => {
    const o = classifyCallbackError("delivery_not_configured");
    expect(o?.kind).toBe("not_configured");
    expect(o?.reachedHope).toBe(false);
    expect(o?.meaning).toMatch(/never sent/i);
    expect(o?.fix).toMatch(/callback url/i);
  });

  it("delivery_abandoned names a CARE-side interruption", () => {
    const o = classifyCallbackError("delivery_abandoned");
    expect(o?.kind).toBe("abandoned");
    expect(o?.meaning).toMatch(/worker/i);
  });

  it("manual_retry and an empty error are not failures at all", () => {
    // Retry writes `manual_retry` into last_error while the row is pending. Rendering it
    // as an error would put a red "unknown failure" on every row an operator touched.
    expect(classifyCallbackError("manual_retry")).toBeNull();
    expect(classifyCallbackError(null)).toBeNull();
    expect(classifyCallbackError("")).toBeNull();
    expect(classifyCallbackError(undefined)).toBeNull();
  });

  it("an unrecognised token quotes itself instead of inventing a cause", () => {
    const o = classifyCallbackError("some_future_error");
    expect(o?.kind).toBe("unknown");
    expect(o?.meaning).toContain("some_future_error");
  });

  it("never copies the whole raw string into a 300-char transport error", () => {
    const long = `fetch failed: ENOTFOUND: ${"x".repeat(400)}`;
    const o = classifyCallbackError(long);
    expect(o?.kind).toBe("dns");
    expect((o?.meaning ?? "").length).toBeLessThan(500);
  });
});

describe("classifyCallbackError — shapes the producer can really emit", () => {
  it("a bare code with no message still classifies", () => {
    // deliveryErrorReason pushes `cause.code` on its own when the cause has no message.
    expect(classifyCallbackError("ENOTFOUND")?.kind).toBe("dns");
    expect(classifyCallbackError("ECONNREFUSED")?.kind).toBe("refused");
  });

  it("a prefix-less fetch rejection is unknown, not silently dns", () => {
    const o = classifyCallbackError("fetch failed");
    expect(o?.kind).toBe("unknown");
    expect(o?.meaning).toContain("fetch failed");
  });

  it("http_ followed by anything but exactly three digits is not read as a status", () => {
    // Anchoring matters: an unanchored /http_(\d+)/ turns `http_4040` into status 4040
    // and advertises a Hope refusal that never happened.
    expect(classifyCallbackError("http_4040")?.kind).toBe("unknown");
  });

  it("a DNS failure whose text also says connect is still dns", () => {
    const o = classifyCallbackError("fetch failed: getaddrinfo ENOTFOUND hope_hospital_app");
    expect(o?.kind).toBe("dns");
  });
});

describe("callbackHost", () => {
  it("reads the host out of a valid URL and nothing out of a broken one", () => {
    expect(callbackHost("http://hope_hospital_app:3000/api/care/events")).toBe("hope_hospital_app:3000");
    expect(callbackHost("https://hope.example.org/events")).toBe("hope.example.org");
    expect(callbackHost("not a url")).toBeNull();
    expect(callbackHost(null)).toBeNull();
  });
});
