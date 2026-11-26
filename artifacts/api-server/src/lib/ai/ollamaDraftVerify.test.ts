import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../featureFlags", () => ({
  isFeatureEnabledServer: vi.fn(async () => true),
}));

vi.mock("../aiPipeline/runtimeConfig", () => ({
  resolveLocalAiRuntime: vi.fn(async () => ({
    ollamaBaseUrl: "http://172.16.1.140:11434",
    ollamaEnabled: true,
    modelStandard: "qwen3-vl:8b",
    localChatVisionModel: "qwen3-vl:8b",
    ollamaUrlSource: "canonical",
    modelStandardSource: "canonical",
    timeoutFastSeconds: 30,
  })),
}));

vi.mock("@workspace/db", () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        orderBy: vi.fn(() => ({
          limit: vi.fn(async () => [{
            ollamaEnabled: true,
            ollamaBaseUrl: "http://172.16.1.140:11434",
            ollamaModel: "qwen3-vl:8b",
            ollamaLocalOnly: true,
          }]),
        })),
      })),
    })),
  },
  clinicSettingsTable: {},
}));

vi.mock("./overnightVisionConfig", () => ({
  getOvernightVisionInferenceOptions: vi.fn(async () => ({
    model: "qwen3-vl:8b",
    endpointUrl: "http://172.16.1.140:11434",
    numCtx: 16384,
    think: false,
    temperature: 0.1,
    concurrency: 1,
  })),
}));

const mockQuery = vi.fn(async (_opts?: unknown) => ({ success: true, text: "AI_DRAFT_VERIFY_OK" }));
const mockHardenedLocalRequest = vi.fn(async (_url: string, _init?: RequestInit) => ({
  response: {
    ok: true,
    status: 200,
    json: async () => ({ models: [{ name: "qwen3-vl:8b" }] }),
  },
}));
vi.mock("@workspace/ai-providers", () => ({
  probeOllamaReachable: vi.fn(async () => ({ reachable: true, error: null })),
  createAiProvider: vi.fn(async () => ({
    query: (opts: unknown) => mockQuery(opts),
    testConnection: vi.fn(),
  })),
  hardenedLocalRequest: (url: string, opts?: RequestInit) => mockHardenedLocalRequest(url, opts),
}));

vi.mock("./clinicalConfigService", () => ({
  AI_MASTER_FLAG: "ff_radiology_ai",
  getSchedulerConfig: vi.fn(async () => ({
    draftTiming: "on_arrival",
    nightStart: "23:00",
    nightEnd: "06:00",
    quietStart: "08:00",
    quietEnd: "20:00",
    maxConcurrentJobs: 2,
    gpuLimitPercent: 90,
    cpuLimitPercent: 80,
    skipFinalizedReports: true,
    skipUnchangedStudies: true,
  })),
  getModalityPolicies: vi.fn(async () => [
    { modality: "MR", mode: "immediate" },
    { modality: "CT", mode: "immediate" },
  ]),
}));

vi.mock("./shadowPipeline", () => ({
  AI_SHADOW_PIPELINE_JOB: "ai_shadow_pipeline",
}));

vi.mock("../radiologyJobs", () => ({
  jobBacklogCounts: vi.fn(async () => ({ pending: 0, running: 0, deadLetter: 0 })),
  listDeadLetterJobs: vi.fn(async () => []),
}));

vi.mock("../ssrf/ollamaUrlGuard", () => ({
  validateOllamaUrl: vi.fn(() => ({ ok: true, url: new URL("http://172.16.1.140:11434") })),
}));

describe("runOllamaAiDraftVerify", () => {
  beforeEach(async () => {
    mockQuery.mockClear();
    mockHardenedLocalRequest.mockClear();
    const hb = await import("../radiologyJobConsumerHeartbeat");
    hb.resetRadiologyJobConsumerHeartbeatForTests();
    hb.markRadiologyJobConsumerRegistered();
    hb.recordRadiologyJobCronTick({
      peak: false,
      aiBlocked: false,
      dueAi: 0,
      ran: 0,
    });
  });

  it("passes when master flag, ollama, and canonical vision model are ready", async () => {
    const { runOllamaAiDraftVerify } = await import("./ollamaDraftVerify");
    const result = await runOllamaAiDraftVerify({ runDraft: true });
    expect(result.ok).toBe(true);
    expect(result.blockingFailed).toBe(false);
    expect(mockQuery).toHaveBeenCalled();
    const modelCheck = result.checks.find((c) => c.name.includes("Canonical local"));
    expect(modelCheck?.status).toBe("PASS");
    expect(modelCheck?.detail).toContain("qwen3-vl:8b");
    expect(modelCheck?.detail).toContain("172.16.1.140");
    const worker = result.checks.find((c) => c.name === "Overnight worker");
    expect(worker?.status).toBe("PASS");
  });

  /**
   * Production 26 Nov: with the overnight lane paused by the operator and 2,456
   * jobs waiting, this panel answered FAIL + "blocking failure(s) must be fixed
   * before redeploy". A redeploy cannot lift a pause, so the advice sent someone
   * to rebuild a working container. The pause must read as a choice.
   */
  it("treats an operator pause as a choice, not a blocking failure", async () => {
    const hb = await import("../radiologyJobConsumerHeartbeat");
    hb.recordRadiologyJobCronTick({
      peak: true,
      aiBlocked: true,
      dueAi: 0,
      ran: 0,
      skipped: "overnight_paused",
    });
    const jobs = await import("../radiologyJobs");
    vi.mocked(jobs.jobBacklogCounts).mockResolvedValueOnce({
      pending: 2456,
      running: 0,
      deadLetter: 1943,
    });
    const { runOllamaAiDraftVerify } = await import("./ollamaDraftVerify");
    const result = await runOllamaAiDraftVerify({ runDraft: false });
    expect(result.ok).toBe(true);
    expect(result.blockingFailed).toBe(false);
    const worker = result.checks.find((c) => c.name === "Overnight worker");
    expect(worker?.status).toBe("WARNING");
    expect(worker?.detail).toMatch(/PAUSED/);
    expect(worker?.blocking).toBe(false);
    expect(worker?.remediation).toMatch(/Overnight AI Paused/);
    expect(worker?.remediation).not.toMatch(/[Rr]edeploy CARE API/);
    const backlog = result.checks.find((c) => c.name === "Shadow pipeline backlog");
    expect(backlog?.status).toBe("WARNING");
    expect(backlog?.blocking).toBe(false);
  });

  it("fails when the queue has pending jobs and the consumer is not registered", async () => {
    const hb = await import("../radiologyJobConsumerHeartbeat");
    hb.resetRadiologyJobConsumerHeartbeatForTests();
    const jobs = await import("../radiologyJobs");
    vi.mocked(jobs.jobBacklogCounts).mockResolvedValueOnce({
      pending: 3693,
      running: 0,
      deadLetter: 658,
    });
    const { runOllamaAiDraftVerify } = await import("./ollamaDraftVerify");
    const result = await runOllamaAiDraftVerify({ runDraft: false });
    expect(result.ok).toBe(false);
    expect(result.blockingFailed).toBe(true);
    const worker = result.checks.find((c) => c.name === "Overnight worker");
    expect(worker?.status).toBe("FAIL");
    expect(worker?.detail).toMatch(/STOPPED/);
    const backlog = result.checks.find((c) => c.name === "Shadow pipeline backlog");
    expect(backlog?.status).toBe("FAIL");
  });
});
