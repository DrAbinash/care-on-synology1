import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as http from "node:http";

// Mock @workspace/ai-providers to avoid the @workspace/db import chain
// (which requires DATABASE_URL). The test uses a real HTTP server on 127.0.0.1,
// so we delegate hardenedLocalRequest to globalThis.fetch.
vi.mock("@workspace/ai-providers", () => ({
  hardenedLocalRequest: async (url: string, init?: RequestInit) => {
    const response = await globalThis.fetch(url, init);
    return { response, boundIp: "127.0.0.1", originalHost: new URL(url).host };
  },
}));

import {
  fetchOllamaPs,
  formatPsSummary,
  unloadAndWaitUntilAbsent,
  waitUntilModelAbsent,
} from "./ollamaRunnerDiagnostics";

// The clinic runs TWO RTX 3050s (8 GB + 6 GB). Ollama 0.35.0's GET /api/ps has
// no per-accumulator field, so a single VRAM number silently implied "one card"
// and hid which runner sat where. These tests pin the reporting to what the
// server actually tells us: per-runner always, per-device only if reported.

let server: http.Server;
let port: number;

beforeEach(async () => {
  server = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as any).port;
});

afterEach(() => {
  server.close();
});

describe("fetchOllamaPs", () => {
  it("keeps every runner's own VRAM and context, so two cards stay separable", async () => {
    server.removeAllListeners("request");
    server.on("request", (req, res) => {
      if (req.url?.endsWith("/api/ps")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          models: [
            { name: "qwen3-vl:8b", size: 6e9, size_vram: 5.2e9, context_length: 16384, expires_at: "2026-10-05T12:00:00Z", done: true },
            { name: "qwen3-vl:8b", size: 6e9, size_vram: 4.8e9, options: { num_ctx: 8192 }, expires_at: "2026-10-05T12:01:00Z", done: false },
          ],
        }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    const ps = await fetchOllamaPs(`http://127.0.0.1:${port}`);
    expect(ps.ok).toBe(true);
    expect(ps.runnerCount).toBe(2);
    expect(ps.runners.map((r) => r.sizeVramBytes)).toEqual([5.2e9, 4.8e9]);
    expect(ps.runners.map((r) => r.contextLength)).toEqual([16384, 8192]);
    expect(ps.totalSizeVramBytes).toBeCloseTo(1e10, -6);
  });

  it("records no device when the server reports none, instead of guessing", async () => {
    server.removeAllListeners("request");
    server.on("request", (req, res) => {
      if (req.url?.endsWith("/api/ps")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "gemma3:4b", size_vram: 3e6 }] }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    const ps = await fetchOllamaPs(`http://127.0.0.1:${port}`);
    expect(ps.runners[0].device).toBeNull();
  });

  it("carries a device label through when a server does report one", async () => {
    server.removeAllListeners("request");
    server.on("request", (req, res) => {
      if (req.url?.endsWith("/api/ps")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          models: [
            { name: "qwen3-vl:8b", size_vram: 5e9, device: "CUDA 0" },
            { name: "qwen3-vl:8b", size_vram: 4e9, device: "CUDA 1" },
          ],
        }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    const ps = await fetchOllamaPs(`http://127.0.0.1:${port}`);
    expect(ps.runners.map((r) => r.device)).toEqual(["CUDA 0", "CUDA 1"]);
  });

  it("joins a devices[] list rather than dropping it", async () => {
    server.removeAllListeners("request");
    server.on("request", (req, res) => {
      if (req.url?.endsWith("/api/ps")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "qwen3:30b", size_vram: 9e9, devices: ["CUDA 0", "CUDA 1"] }] }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    const ps = await fetchOllamaPs(`http://127.0.0.1:${port}`);
    expect(ps.runners[0].device).toBe("CUDA 0+CUDA 1");
  });

  it("is PHI-free in the summary", async () => {
    server.removeAllListeners("request");
    server.on("request", (req, res) => {
      if (req.url?.endsWith("/api/ps")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "qwen3-vl:8b", size_vram: 5e9, context_length: 4096 }] }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    const ps = await fetchOllamaPs(`http://127.0.0.1:${port}`);
    const s = formatPsSummary(ps);
    expect(s).not.toMatch(/patient|FINDINGS|base64|MRN|accession/i);
  });
});

describe("formatPsSummary — the aggregate admits what it is", () => {
  const base = {
    capturedAt: new Date().toISOString(),
    ok: true as const,
    httpStatus: 200,
    expiresAt: null,
    done: null,
    sizeBytes: null,
  };

  it("labels a multi-runner total as a sum and says the per-GPU split is absent", () => {
    const s = formatPsSummary({
      ...base,
      runnerCount: 2,
      totalSizeVramBytes: 11e9,
      runners: [
        { ...base, model: "qwen3-vl:8b", sizeVramBytes: 5e9, contextLength: 4096, device: null },
        { ...base, model: "qwen3-vl:8b", sizeVramBytes: 6e9, contextLength: 8192, device: null },
      ],
    } as never);
    expect(s).toContain("sumVramAcrossRunners=10490MiB");
    expect(s).not.toMatch(/totalVram=/);
    expect(s).toContain("no per-GPU split");
    // Both slots remain individually readable.
    expect(s).toContain("ctx=4096");
    expect(s).toContain("ctx=8192");
  });

  it("prints the device per runner when known, and then drops the caveat", () => {
    const s = formatPsSummary({
      ...base,
      runnerCount: 2,
      totalSizeVramBytes: 9e9,
      runners: [
        { ...base, model: "qwen3-vl:8b", sizeVramBytes: 5e9, contextLength: 4096, device: "CUDA 0" },
        { ...base, model: "qwen3:30b", sizeVramBytes: 4e9, contextLength: 8192, device: "CUDA 1" },
      ],
    } as never);
    expect(s).toContain("qwen3-vl:8b[4768MiB,ctx=4096@CUDA 0]");
    expect(s).toContain("qwen3:30b[3815MiB,ctx=8192@CUDA 1]");
    expect(s).not.toContain("no per-GPU split");
  });

  it("adds nothing misleading for a single runner", () => {
    const s = formatPsSummary({
      ...base,
      runnerCount: 1,
      totalSizeVramBytes: 5e9,
      runners: [{ ...base, model: "gemma3:4b", sizeVramBytes: 5e9, contextLength: 4096, device: null }],
    } as never);
    expect(s).toContain("ps=1");
    expect(s).not.toContain("per-GPU");
  });
});

// The self-test's clean-runner leg waited a fixed 20 s for a runner the server intended
// to keep for 5 minutes, so it failed on EVERY run and the residency/context evidence the
// overnight budget is sized from did not exist (measured 26 Nov 16:44:59–16:45:20Z,
// selfTestId 255fae53: unload ok=true, runner still ctx=16384 / 6851MiB, expires_at ~4 min
// out, 20.1 s wait, RUNNER_NOT_CLEARED before any request was sent). These cover the
// WIRING, not just the planner: if waitUntilModelAbsent stopped consulting the planner the
// pure tests would stay green while the clinic's leg went back to failing every night.
describe("waitUntilModelAbsent — the budget comes from the server's own expiry", () => {
  const MODEL = "qwen3-vl:8b";

  /** Serves /api/ps from a resident runner that optionally self-releases at `releaseAfterMs`. */
  function serveRunner(opts: {
    expiresAt: (now: number) => string;
    releaseAfterMs?: number;
    contextLength?: number;
  }): { polls: () => number; startedAt: number } {
    const startedAt = Date.now();
    let pollCount = 0;
    server.removeAllListeners("request");
    server.on("request", (req, res) => {
      if (req.url?.endsWith("/api/generate")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      if (req.url?.endsWith("/api/ps")) {
        pollCount += 1;
        const released = opts.releaseAfterMs != null && Date.now() - startedAt >= opts.releaseAfterMs;
        const models = released
          ? []
          : [
              {
                name: MODEL,
                size_vram: 6_850_000_000,
                context_length: opts.contextLength ?? 16384,
                expires_at: opts.expiresAt(Date.now()),
              },
            ];
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ models }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    return { polls: () => pollCount, startedAt };
  }

  const url = () => `http://127.0.0.1:${port}`;

  it("waits out a future expiry and reports the runner gone, instead of timing early", async () => {
    const srv = serveRunner({ expiresAt: (now) => new Date(now + 600).toISOString(), releaseAfterMs: 500 });
    const r = await waitUntilModelAbsent({
      endpointUrl: url(),
      model: MODEL,
      timeoutMs: 100,
      ceilingMs: 5_000,
      pollMs: 100,
    });
    // The fixed 100 ms budget is what made the real leg fail: it must have been replaced.
    expect(r.waitSource).toBe("runner-expires-at");
    expect(r.timeoutMs).toBeGreaterThan(100);
    expect(r.absent).toBe(true);
    // 450 not 500: the release is observed at the first poll at or after 500 ms, and the
    // elapsed figure is measured from inside the function, a hair after the mock was wired.
    expect(r.elapsedMs).toBeGreaterThanOrEqual(450);
    expect(srv.polls()).toBeGreaterThan(1);
  });

  it("caps an expiry-aware wait at the ceiling rather than hanging on a far date", async () => {
    const srv = serveRunner({ expiresAt: (now) => new Date(now + 3_600_000).toISOString() });
    const r = await waitUntilModelAbsent({
      endpointUrl: url(),
      model: MODEL,
      timeoutMs: 100,
      ceilingMs: 400,
      pollMs: 100,
    });
    expect(r.waitSource).toBe("runner-expires-at");
    expect(r.timeoutMs).toBeLessThanOrEqual(400 + 100);
    expect(r.absent).toBe(false);
    expect(r.elapsedMs).toBeLessThan(2_000);
    // Still polling on the server's own terms: the expiry never came, so residency is reported.
    expect(r.residency?.contextLength).toBe(16384);
    expect(srv.polls()).toBeGreaterThan(1);
  });

  it("does not extend the wait for an expiry the server already blew", async () => {
    serveRunner({ expiresAt: (now) => new Date(now - 5_000).toISOString() });
    const r = await waitUntilModelAbsent({
      endpointUrl: url(),
      model: MODEL,
      timeoutMs: 120,
      ceilingMs: 60_000,
      pollMs: 50,
    });
    // An expiry in the past says the server is already evicting; it does not license a
    // wait measured in minutes, which is what a naive `expires_at - now` would produce.
    expect(r.waitSource).toBe("fixed");
    expect(r.timeoutMs).toBe(120);
    expect(r.absent).toBe(false);
    expect(r.residency?.contextLength).toBe(16384);
    // The bug this pins: re-arming the FIXED budget on every poll moves the deadline
    // forward each time, so a 120 ms wait creeps to the 60 s ceiling. One request must not
    // turn into a minute of polling on a leg that runs three times per self-test.
    expect(r.elapsedMs).toBeLessThan(5_000);
  });

  it("adopts an expiry that only appears after the first poll, and stays under the ceiling", async () => {
    // One read per /api/ps: the first (the pre-loop fetch) reports a blown expiry, so the
    // plan starts fixed; every later one reports the timer the unload actually started.
    let reads = 0;
    const srv = serveRunner({
      expiresAt: (now) => {
        reads += 1;
        return new Date(reads <= 1 ? now - 5_000 : now + 1_000).toISOString();
      },
      releaseAfterMs: 900,
    });
    const r = await waitUntilModelAbsent({
      endpointUrl: url(),
      model: MODEL,
      timeoutMs: 100,
      ceilingMs: 2_000,
      pollMs: 100,
    });
    expect(reads).toBeGreaterThan(1);
    expect(r.waitSource).toBe("runner-expires-at");
    expect(r.absent).toBe(true);
    expect(r.timeoutMs).toBeLessThanOrEqual(2_000);
    expect(r.elapsedMs).toBeGreaterThanOrEqual(800);
    expect(srv.polls()).toBeGreaterThan(1);
  });
});

describe("unloadAndWaitUntilAbsent — which outcome actually happened", () => {
  const MODEL = "qwen3-vl:8b";

  it("calls a resident runner at the requested ctx by its real name, and does not call it a clearance", async () => {
    server.removeAllListeners("request");
    server.on("request", (req, res) => {
      if (req.url?.endsWith("/api/generate")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      if (req.url?.endsWith("/api/ps")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          models: [
            { name: MODEL, size_vram: 6_850_000_000, context_length: 4096,
              expires_at: new Date(Date.now() + 60_000).toISOString() },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const r = await unloadAndWaitUntilAbsent({
      endpointUrl: `http://127.0.0.1:${port}`,
      model: MODEL,
      requestedNumCtx: 4096,
      waitTimeoutMs: 100,
      waitCeilingMs: 300,
      pollMs: 100,
    });
    expect(r.disposition).toBe("resident-matching-ctx");
    // `ok` keeps its old, narrower meaning: the runner was NOT confirmed absent.
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("requested num_ctx=4096");
    expect(r.detail).toContain("probing it rather than waiting it out");
    expect(r.detail).not.toContain("unload+absent ok");
  });

  it("keeps an unload that actually clears the runner on the old, shorter path", async () => {
    server.removeAllListeners("request");
    server.on("request", (req, res) => {
      if (req.url?.endsWith("/api/generate")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      if (req.url?.endsWith("/api/ps")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ models: [] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const r = await unloadAndWaitUntilAbsent({
      endpointUrl: `http://127.0.0.1:${port}`,
      model: MODEL,
      requestedNumCtx: 4096,
      waitTimeoutMs: 100,
    });
    expect(r.disposition).toBe("absent");
    expect(r.ok).toBe(true);
    expect(r.detail).toContain("unload+absent ok");
    expect(r.wait.waitSource).toBe("fixed");
  });
});
