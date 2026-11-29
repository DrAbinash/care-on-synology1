/**
 * `gemma3:12b` is a moving name. `ollama pull` replaces what it points at, and the
 * clinic's audit columns cannot see that happen: `ai_shadow_drafts.model_digest` is
 * NULL on every row in the clinic's database (measured 2026-11-28), so
 * `aiComparison`'s `modelChanged` can never become true and a draft gives no answer
 * to "which weights wrote this". The box itself reports the digest on `/api/tags` —
 * the only local endpoint that does, since `/api/show` carries no digest field — and
 * these are the cases for reading it.
 *
 * The suite is driven against a real loopback server rather than a stubbed fetch
 * because the probe runs on the hardened transport (DNS-pinned, redirect-rejecting),
 * which a `global.fetch` mock would bypass and therefore prove nothing about.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "node:http";

const { probeOllamaModelDigest } = await import("./index");

type ModelEntry = { name?: string; model?: string; digest?: unknown };

let server: http.Server;
let port = 0;
let models: ModelEntry[] = [];
let status = 200;
let rawBody: string | null = null;
let urls: string[] = [];

const endpoint = () => `http://127.0.0.1:${String(port)}`;

beforeEach(async () => {
  models = [];
  status = 200;
  rawBody = null;
  urls = [];
  server = http.createServer((req, res) => {
    urls.push(req.url ?? "");
    if (req.url?.endsWith("/api/tags")) {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(rawBody ?? JSON.stringify({ models }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});

afterEach(() => {
  server.close();
});

describe("probeOllamaModelDigest", () => {
  it("returns the digest of the exact tag asked for", async () => {
    models = [
      { name: "qwen3-vl:8b", digest: "sha256:1111111111111111" },
      { name: "gemma3:12b", digest: "sha256:2222222222222222" },
    ];
    const probe = await probeOllamaModelDigest(endpoint(), "gemma3:12b");
    expect(probe).toEqual({ status: "pinned", digest: "sha256:2222222222222222" });
    expect(urls).toEqual(["/api/tags"]);
  });

  it("resolves a bare tag through its :latest entry", async () => {
    // Config may say `gemma3`; the listing names the same model `gemma3:latest`.
    models = [{ name: "gemma3:latest", model: "gemma3:latest", digest: "sha256:3333" }];
    const probe = await probeOllamaModelDigest(`${endpoint()}/`, "gemma3");
    expect(probe).toEqual({ status: "pinned", digest: "sha256:3333" });
  });

  it("refuses a prefix match instead of claiming a neighbour's binary", async () => {
    // The mis-attribution this whole probe exists to prevent: `qwen3-vl:8b` and
    // `qwen3-vl:8b-instruct` are different models, and only the second is pulled.
    models = [{ name: "qwen3-vl:8b-instruct", digest: "sha256:4444" }];
    const probe = await probeOllamaModelDigest(endpoint(), "qwen3-vl:8b");
    expect(probe.status).toBe("not_reported");
    expect((probe as { reason: string }).reason).toContain("qwen3-vl:8b");
  });

  it("says not_reported when the server gives the entry no digest", async () => {
    models = [{ name: "gemma3:12b" }, { name: "gemma3:4b", digest: "  " }];
    const absent = await probeOllamaModelDigest(endpoint(), "gemma3:12b");
    const blank = await probeOllamaModelDigest(endpoint(), "gemma3:4b");
    // An empty string would become a digest-shaped lie downstream.
    expect(absent.status).toBe("not_reported");
    expect(blank.status).toBe("not_reported");
  });

  it("trims the digest it does report", async () => {
    models = [{ name: "gemma3:12b", digest: "  sha256:5555  " }];
    expect(await probeOllamaModelDigest(endpoint(), "gemma3:12b")).toEqual({
      status: "pinned",
      digest: "sha256:5555",
    });
  });

  it("calls a non-200 a failed probe, not an unpinned model", async () => {
    status = 500;
    const probe = await probeOllamaModelDigest(endpoint(), "gemma3:12b");
    expect(probe.status).toBe("probe_failed");
    expect((probe as { reason: string }).reason).toContain("500");
  });

  it("does not hang or throw when the box never answers", async () => {
    // Port 1 is closed on loopback: this is the shape of an Ollama container that is
    // restarting while the overnight lane is drafting.
    const probe = await probeOllamaModelDigest("http://127.0.0.1:1", "gemma3:12b", 800);
    expect(probe.status).toBe("probe_failed");
  }, 10_000);

  it("never opens a socket for a model nobody named", async () => {
    const probe = await probeOllamaModelDigest(endpoint(), "   ");
    expect(probe.status).toBe("not_reported");
    expect(urls).toEqual([]);
  });

  it("survives a body that is not the shape it expects", async () => {
    rawBody = '{"models": null}';
    expect((await probeOllamaModelDigest(endpoint(), "gemma3:12b")).status).toBe("not_reported");
    rawBody = "not json at all";
    expect((await probeOllamaModelDigest(endpoint(), "gemma3:12b")).status).toBe("probe_failed");
  });
});
