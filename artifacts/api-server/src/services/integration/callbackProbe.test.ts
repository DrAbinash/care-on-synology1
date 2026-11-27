// The probe is the only thing on the Hope connection screen that makes a claim about
// the network, so its claims are pinned here against a stubbed fetch: a probe that
// reports "reachable" for a name that does not resolve would be worse than the raw
// ENOTFOUND string it replaced, because it would be a lie an operator acted on.
//
// Only `deliveryConfigFor` is stubbed. `deliveryErrorReason` comes from the real module,
// so the token the probe classifies is byte-for-byte the one the dispatcher stores in
// `integration_outbox.last_error` — a hand-written fake here would let the probe and the
// dead letter drift into two different sentences about one fault, which is the defect.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

process.env.DATABASE_URL ||= "postgres://test:test@localhost:5432/test_integration";

vi.mock("./outbox", async () => {
  const actual = await vi.importActual<typeof import("./outbox")>("./outbox");
  return { ...actual, deliveryConfigFor: vi.fn() };
});

// Imported inside beforeAll, not statically: `./outbox` pulls `@workspace/db`, whose
// module scope throws on a missing DATABASE_URL before a hoisted static import would
// let line 8 run. Nothing here connects — the fake URL only satisfies that check.
let probeCallbackRoute: typeof import("./callbackProbe").probeCallbackRoute;
let mockConfig: ReturnType<typeof vi.fn>;

beforeAll(async () => {
  probeCallbackRoute = (await import("./callbackProbe")).probeCallbackRoute;
  const outbox = await import("./outbox");
  mockConfig = outbox.deliveryConfigFor as unknown as ReturnType<typeof vi.fn>;
});

const CONFIGURED = { code: "HOPE", cfg: { url: "http://hope_hospital_app:3000/api/care/events", secret: "s3cr3t-never-echoed" } };

function transportError(code: string, message: string) {
  const err = new TypeError("fetch failed") as TypeError & { cause: unknown };
  err.cause = Object.assign(new Error(message), { code });
  return err;
}

describe("probeCallbackRoute — what the screen is allowed to claim", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("refuses to probe when no URL is configured, and says why", async () => {
    mockConfig.mockResolvedValue({ code: "HOPE", cfg: { url: null, secret: "x" } });
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const r = await probeCallbackRoute(1);
    expect(fetchSpy, "an unconfigured route must not be probed at all").not.toHaveBeenCalled();
    expect(r.attempted).toBe(false);
    expect(r.reachable).toBe(false);
    expect(r.httpStatus).toBeNull();
    expect(r.help?.kind).toBe("not_configured");
  });

  it("treats a missing secret as unconfigured, exactly as the dispatcher does", async () => {
    mockConfig.mockResolvedValue({ code: "HOPE", cfg: { url: "http://hope:3000/events", secret: null } });
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const r = await probeCallbackRoute(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(r.help?.kind).toBe("not_configured");
    // The distinction an operator needs: the address is set, the key is not.
    expect(r.summary).toMatch(/no signing secret/i);
    expect(r.host).toBe("hope:3000");
  });

  it("reports a 404 as REACHABLE, never as a refusal of the report", async () => {
    mockConfig.mockResolvedValue(CONFIGURED);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("not found", { status: 404 })));
    const r = await probeCallbackRoute(1);
    expect(r.reachable).toBe(true);
    expect(r.httpStatus).toBe(404);
    expect(r.help, "no failure to explain — the probe never claimed to deliver").toBeNull();
    expect(r.summary).toMatch(/signed POST/i);
    expect(r.summary).not.toMatch(/Hope accepted|delivered/i);
  });

  it("sends no signature, no secret and no event body", async () => {
    mockConfig.mockResolvedValue(CONFIGURED);
    const fetchSpy = vi.fn().mockResolvedValue(new Response("", { status: 405 }));
    vi.stubGlobal("fetch", fetchSpy);
    await probeCallbackRoute(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(CONFIGURED.cfg.url);
    expect(init.method).toBe("GET");
    expect(init.body ?? "").toBe("");
    const headers = new Headers(init.headers);
    expect(headers.get("x-care-signature")).toBeNull();
    expect(headers.get("authorization")).toBeNull();
    expect(JSON.stringify(init)).not.toContain("s3cr3t-never-echoed");
  });

  it("classifies a DNS failure with the same words the dead letter carries", async () => {
    mockConfig.mockResolvedValue(CONFIGURED);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(transportError("ENOTFOUND", "getaddrinfo ENOTFOUND hope_hospital_app")));
    const r = await probeCallbackRoute(1);
    expect(r.reachable).toBe(false);
    expect(r.httpStatus).toBeNull();
    expect(r.help?.kind).toBe("dns");
    expect(r.summary).toBe(r.help!.meaning);
    expect(r.help!.fix).toMatch(/docker network/i);
  });

  it("never echoes the callback URL's path", async () => {
    // The path is an integration endpoint on a partner's server; the screen only needs
    // host:port to show what it is pointing at.
    mockConfig.mockResolvedValue({ code: "HOPE", cfg: { url: "http://hope:3000/internal/care/events?token=abc", secret: "x" } });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(transportError("ECONNREFUSED", "connect ECONNREFUSED 172.18.0.5:3000")));
    const r = await probeCallbackRoute(1);
    expect(r.host).toBe("hope:3000");
    expect(JSON.stringify(r)).not.toContain("internal/care/events");
    expect(JSON.stringify(r)).not.toContain("token=abc");
  });

  it("a refused connection is not reported as a DNS problem", async () => {
    mockConfig.mockResolvedValue(CONFIGURED);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(transportError("ECONNREFUSED", "connect ECONNREFUSED 172.18.0.5:3000")));
    const r = await probeCallbackRoute(1);
    expect(r.help?.kind).toBe("refused");
    expect(r.summary).not.toMatch(/look up/i);
  });

  it("an aborted probe is reported as a timeout with no HTTP status", async () => {
    mockConfig.mockResolvedValue(CONFIGURED);
    const abort = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abort));
    const r = await probeCallbackRoute(1);
    expect(r.token).toBe("timeout");
    expect(r.help?.kind).toBe("timeout");
    expect(r.reachable).toBe(false);
    expect(r.httpStatus).toBeNull();
  });

  it("records how long it took, because an operator reads that as Hope being slow", async () => {
    mockConfig.mockResolvedValue(CONFIGURED);
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => {
      await new Promise((res) => setTimeout(res, 20));
      return new Response("", { status: 200 });
    }));
    const r = await probeCallbackRoute(1);
    expect(r.durationMs).toBeGreaterThanOrEqual(15);
    expect(r.summary).toContain(`${r.durationMs} ms`);
  });

  it("passes the partner id through to the config lookup it is meant to share", async () => {
    mockConfig.mockResolvedValue({ code: "HOPE", cfg: { url: null, secret: null } });
    await probeCallbackRoute(7);
    expect(mockConfig).toHaveBeenCalledWith(7);
    await probeCallbackRoute(null);
    expect(mockConfig).toHaveBeenLastCalledWith(null);
  });
});
