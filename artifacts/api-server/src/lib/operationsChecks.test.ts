import { describe, it, expect } from "vitest";
import {
  CHECK_DEFS, buildOperationsReport, DEFAULT_THRESHOLDS, parseDaemonState, parseGuardState,
  parseBackupFreshnessState, parseCertFreshnessState, parseStaticPinsState,
  type OpsCtx, type OpsDaemonState, type OpsGuardState, type OpsBackupFreshnessState,
  type OpsCertFreshnessState, type OpsStaticPinsState,
  type ProbeResult,
} from "./operationsChecks";
import { runOneCheck, type OpsCheck } from "./operationsHealth";

const NOW = new Date("2026-07-21T12:00:00.000Z");

function defById(id: string) {
  const d = CHECK_DEFS.find((c) => c.id === id);
  if (!d) throw new Error(`no check def ${id}`);
  return d;
}

/** A fully-stubbed context; override per test. */
function ctx(overrides: Partial<OpsCtx> = {}): OpsCtx {
  return {
    now: NOW,
    mode: "cli",
    baseUrl: "http://api.local:8080",
    query: async () => [],
    probe: async (): Promise<ProbeResult> => ({ ok: true, status: 200, ms: 5 }),
    env: () => undefined,
    version: { version: "2.0.0", build: "1", releaseName: "Radiology Stability", commit: "abc12345", branch: "main", buildTime: "2026-07-20", nodeEnv: "production", uptimeSeconds: 42 },
    poolStats: null,
    orthanc: { baseUrl: null, headers: {}, configured: false },
    ollama: { baseUrl: null, model: "qwen3-vl:8b", configured: false },
    localOpenAi: { baseUrl: null, model: null, configured: false, enabled: true },
    ohifUrl: null,
    publicBaseUrl: null,
    displayToken: "tok",
    n8nUrl: null,
    paymentGatewayConfigured: null,
    storageDir: null,
    diskFree: null,
    guardState: null,
    daemonState: null,
    backupFreshness: null,
    certFreshness: null,
    staticPins: null,
    thresholds: DEFAULT_THRESHOLDS,
    ...overrides,
  };
}

const OPTS = { includeOptional: true, timeoutMs: 500, now: NOW };
async function run(id: string, c: OpsCtx): Promise<OpsCheck> {
  return runOneCheck(defById(id), c, OPTS);
}

describe("Orthanc connectivity — the four distinct states", () => {
  it("not configured → SKIPPED (never a false FAIL)", async () => {
    const c = await run("orthanc.reachable", ctx({ orthanc: { baseUrl: null, headers: {}, configured: false } }));
    expect(c.status).toBe("SKIPPED");
  });
  it("unreachable (no response) → FAIL 'unavailable'", async () => {
    const c = await run("orthanc.reachable", ctx({
      orthanc: { baseUrl: "http://care-orthanc:8042", headers: {}, configured: true },
      probe: async () => ({ ok: false, status: null, ms: 2000, error: "ECONNREFUSED" }),
    }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toMatch(/unavailable/i);
  });
  it("reachable but auth failed (401) → FAIL 'authentication failed'", async () => {
    const c = await run("orthanc.reachable", ctx({
      orthanc: { baseUrl: "http://care-orthanc:8042", headers: {}, configured: true },
      probe: async () => ({ ok: false, status: 401, ms: 10 }),
    }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toMatch(/authentication failed/i);
  });
  it("reachable 200 with Version → PASS", async () => {
    const c = await run("orthanc.reachable", ctx({
      orthanc: { baseUrl: "http://care-orthanc:8042", headers: {}, configured: true },
      probe: async () => ({ ok: true, status: 200, ms: 8, json: { Version: "1.12.4" } }),
    }));
    expect(c.status).toBe("PASS");
    expect(c.message).toContain("1.12.4");
    expect(c.metadata?.version).toBe("1.12.4");
  });
});

describe("Sync freshness vs last-DICOM — 'no recent study' is never a FAIL", () => {
  it("no synced studies → SKIPPED", async () => {
    const c = await run("orthanc.sync_fresh", ctx({ query: async () => [{ m: null, n: 0 }] }));
    expect(c.status).toBe("SKIPPED");
  });
  it("stale sync past threshold → WARNING (not FAIL)", async () => {
    const old = new Date(NOW.getTime() - 90 * 60000).toISOString(); // 90 min
    const c = await run("orthanc.sync_fresh", ctx({ query: async () => [{ m: old, n: 3 }] }));
    expect(c.status).toBe("WARNING");
    expect(c.message).toMatch(/1h 30m/);
  });
  it("fresh sync → PASS", async () => {
    const recent = new Date(NOW.getTime() - 5 * 60000).toISOString();
    const c = await run("orthanc.sync_fresh", ctx({ query: async () => [{ m: recent, n: 3 }] }));
    expect(c.status).toBe("PASS");
  });
  it("orthanc.sync_fresh reads radiology_worklist, never dicom_studies", async () => {
    // dicom_studies.sync_status is only written by the study manager's manual
    // retry button, so a check against it reported SKIPPED for ever while the
    // Orthanc bridge delivered normally into radiology_worklist.
    let sql = "";
    const recent = new Date(NOW.getTime() - 5 * 60000).toISOString();
    const c = await run("orthanc.sync_fresh", ctx({
      query: async (text) => { sql = text; return [{ m: recent, n: 3 }]; },
    }));
    expect(sql).toContain("radiology_worklist");
    expect(sql).not.toContain("dicom_studies");
    expect(c.status).toBe("PASS");
  });
  it("radiology.last_dicom reads the intake table the Orthanc path writes", async () => {
    let sql = "";
    const old = new Date(NOW.getTime() - 200 * 60000).toISOString();
    const c = await run("radiology.last_dicom", ctx({
      query: async (text) => { sql = text; return [{ m: old }]; },
    }));
    expect(sql).toContain("radiology_worklist");
    expect(sql).not.toContain("dicom_studies");
    expect(c.status).toBe("WARNING");
  });
  it("no study ever received → SKIPPED, never FAIL", async () => {
    const c = await run("radiology.last_dicom", ctx({ query: async () => [{ m: null }] }));
    expect(c.status).toBe("SKIPPED");
  });
});

/** One Orthanc QIDO-RS study. PS3.15 JSON: tag uppercase, `vr` lower, `Value` capital. */
function orthancStudy(uid: string, studyDate: string, studyTime?: string) {
  return {
    "0020000D": { vr: "UI", Value: [uid] },
    "00080020": { vr: "DA", Value: [studyDate] },
    ...(studyTime ? { "00080030": { vr: "TM", Value: [studyTime] } } : {}),
  };
}

const ORTHANC_CFG = { baseUrl: "http://care-orthanc:8042", headers: {}, configured: true };

describe("orthanc.sync_divergence — is Orthanc actually delivering into the ERP", () => {
  it("Orthanc unconfigured → SKIPPED (never a FAIL)", async () => {
    const c = await run("orthanc.sync_divergence", ctx());
    expect(c.status).toBe("SKIPPED");
  });

  it("Orthanc does not answer → UNKNOWN, not a fabricated PASS", async () => {
    const c = await run("orthanc.sync_divergence", ctx({
      orthanc: ORTHANC_CFG,
      probe: async () => ({ ok: false, status: null, ms: 3000, error: "ETIMEDOUT" }),
    }));
    expect(c.status).toBe("UNKNOWN");
  });

  it("a 200 that is not a study list → UNKNOWN (a proxy login page is not an empty PACS)", async () => {
    for (const json of [undefined, "<html>sign in</html>", { Error: "unauthorized" }]) {
      const c = await run("orthanc.sync_divergence", ctx({
        orthanc: ORTHANC_CFG,
        probe: async () => ({ ok: true, status: 200, ms: 6, json }),
      }));
      expect(c.status).toBe("UNKNOWN");
    }
  });

  it("Orthanc answers 401 for the study window → UNKNOWN, not 'nothing to deliver'", async () => {
    const c = await run("orthanc.sync_divergence", ctx({
      orthanc: ORTHANC_CFG,
      probe: async () => ({ ok: true, status: 401, ms: 6 }),
    }));
    expect(c.status).toBe("UNKNOWN");
  });

  it("every due study in the worklist → PASS", async () => {
    const c = await run("orthanc.sync_divergence", ctx({
      orthanc: ORTHANC_CFG,
      probe: async () => ({
        ok: true, status: 200, ms: 6,
        json: [orthancStudy("1.2.3.10", "20260721", "090000"), orthancStudy("1.2.3.11", "20260720", "230000")],
      }),
      query: async () => [{ study_instance_uid: "1.2.3.10" }, { study_instance_uid: "1.2.3.11" }],
    }));
    expect(c.status).toBe("PASS");
    expect(c.metadata?.missing).toBe(0);
    expect(c.metadata?.due).toBe(2);
  });

  it("a study that is in Orthanc but never reached the worklist → FAIL naming the count", async () => {
    const c = await run("orthanc.sync_divergence", ctx({
      orthanc: ORTHANC_CFG,
      probe: async () => ({
        ok: true, status: 200, ms: 6,
        json: [orthancStudy("1.2.3.10", "20260721", "090000"), orthancStudy("1.2.3.11", "20260720", "230000")],
      }),
      query: async () => [{ study_instance_uid: "1.2.3.10" }],
    }));
    expect(c.status).toBe("FAIL");
    expect(c.metadata?.missing).toBe(1);
    expect(c.message).toContain("1 of 2");
    expect(c.recommendedAction).toMatch(/care-erp-sync/);
  });

  it("a study scanned inside the polling grace is NOT treated as lost", async () => {
    // Orthanc marks a study stable and care-erp-sync polls /changes every 60s,
    // so an absent brand-new study is normal. Counting it would flash red on
    // every examination.
    const c = await run("orthanc.sync_divergence", ctx({
      orthanc: ORTHANC_CFG,
      probe: async () => ({ ok: true, status: 200, ms: 6, json: [orthancStudy("1.2.3.99", "20260721", "114500")] }),
      query: async () => [],
    }));
    expect(c.status).toBe("SKIPPED");
    expect(c.message).toMatch(/not due|no Orthanc study/i);
  });

  it("date-only precision: a study dated today is still in flight", async () => {
    const c = await run("orthanc.sync_divergence", ctx({
      orthanc: ORTHANC_CFG,
      probe: async () => ({ ok: true, status: 200, ms: 6, json: [orthancStudy("1.2.3.99", "20260721")] }),
      query: async () => [],
    }));
    expect(c.status).toBe("SKIPPED");
  });

  it("date-only precision: a study dated yesterday is overdue", async () => {
    const c = await run("orthanc.sync_divergence", ctx({
      orthanc: ORTHANC_CFG,
      probe: async () => ({ ok: true, status: 200, ms: 6, json: [orthancStudy("1.2.3.99", "20260720")] }),
      query: async () => [],
    }));
    expect(c.status).toBe("FAIL");
    expect(c.metadata?.missing).toBe(1);
  });

  it("studies with no readable UID → UNKNOWN, never a vacuous '0 missing'", async () => {
    // The trap this exists to refuse: an empty comparison is not a clean one.
    const c = await run("orthanc.sync_divergence", ctx({
      orthanc: ORTHANC_CFG,
      probe: async () => ({
        ok: true, status: 200, ms: 6,
        json: [{ ID: "abc" }, { ID: "def" }],
      }),
      query: async () => [],
    }));
    expect(c.status).toBe("UNKNOWN");
    expect(c.message).not.toMatch(/0 missing|all 0/);
  });

  it("an empty Orthanc window → SKIPPED", async () => {
    const c = await run("orthanc.sync_divergence", ctx({
      orthanc: ORTHANC_CFG,
      probe: async () => ({ ok: true, status: 200, ms: 6, json: [] }),
    }));
    expect(c.status).toBe("SKIPPED");
  });

  it("Orthanc lists nothing but the ERP received a study minutes ago → UNKNOWN, not a quiet PACS", async () => {
    // The false all-clear this guards: a StudyDate range this Orthanc does not
    // understand answers with an empty array, which is indistinguishable from a
    // genuinely empty PACS unless the ERP side is consulted.
    const recent = new Date(NOW.getTime() - 10 * 60000).toISOString();
    let crossCheckSql = "";
    const c = await run("orthanc.sync_divergence", ctx({
      orthanc: ORTHANC_CFG,
      probe: async () => ({ ok: true, status: 200, ms: 6, json: [] }),
      query: async (text) => {
        if (text.includes("max(created_at)")) { crossCheckSql = text; return [{ m: recent }]; }
        return [];
      },
    }));
    expect(c.status).toBe("UNKNOWN");
    expect(c.message).toMatch(/either that StudyDate range is not answering as expected, or what arrived here carries a DICOM date outside/);
    // The tie-breaker has to read the intake table: dicom_studies is empty on
    // this pathway, so consulting it would make every quiet window look broken.
    expect(crossCheckSql).toContain("radiology_worklist");
    expect(crossCheckSql).not.toContain("dicom_studies");
  });

  // A PASS is only a statement about the studies that could be matched, so the
  // ones Orthanc returned without a readable UID + date must be said out loud.
  it("a clean delivery still names the studies it could not compare", async () => {
    const c = await run("orthanc.sync_divergence", ctx({
      orthanc: ORTHANC_CFG,
      probe: async () => ({
        ok: true, status: 200, ms: 6,
        json: [orthancStudy("1.2.3.10", "20260721", "090000"), { ID: "x" }, { ID: "y" }],
      }),
      query: async () => [{ study_instance_uid: "1.2.3.10" }],
    }));
    expect(c.status).toBe("PASS");
    expect(c.message).toContain("2 returned without a readable UID + StudyDate were not compared");
    expect(c.metadata?.undated).toBe(2);
  });

  it("a delivery failure names the studies it could not compare too", async () => {
    const c = await run("orthanc.sync_divergence", ctx({
      orthanc: ORTHANC_CFG,
      probe: async () => ({
        ok: true, status: 200, ms: 6,
        json: [orthancStudy("1.2.3.10", "20260721", "090000"), { ID: "x" }],
      }),
      query: async () => [],
    }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toContain("1 returned without a readable UID + StudyDate were not compared");
  });

  it("Orthanc lists nothing and the ERP has received nothing inside the window → SKIPPED, not UNKNOWN", async () => {
    for (const m of [new Date(NOW.getTime() - 3 * 86400000).toISOString(), null]) {
      const c = await run("orthanc.sync_divergence", ctx({
        orthanc: ORTHANC_CFG,
        probe: async () => ({ ok: true, status: 200, ms: 6, json: [] }),
        query: async (text) => (text.includes("max(created_at)") ? [{ m }] : []),
      }));
      expect(c.status).toBe("SKIPPED");
    }
  });

  it("queries the worklist by parameter, and bounds Orthanc by StudyDate", async () => {
    let sql = "";
    let params: unknown[] | undefined;
    let url = "";
    const c = await run("orthanc.sync_divergence", ctx({
      orthanc: ORTHANC_CFG,
      probe: async (u) => {
        url = u;
        return { ok: true, status: 200, ms: 6, json: [orthancStudy("1.2.3.10", "20260721", "090000")] };
      },
      query: async (text, p) => { sql = text; params = p; return []; },
    }));
    expect(c.status).toBe("FAIL");
    expect(sql).toContain("radiology_worklist");
    expect(sql).toContain("= ANY($1::text[])");
    expect(params).toEqual([["1.2.3.10"]]); // bound as a parameter, never interpolated
    expect(sql).not.toContain("1.2.3.10");
    expect(url).toContain("/dicom-web/studies?StudyDate=20260719-20260721");
    // One comparison must fit the details panel's 4.5-second probe budget, so the
    // window is capped rather than "however many studies exist".
    expect(url).toContain("&limit=100");
    expect(url).not.toContain("query=StudyDate"); // the native form is unproven on this deployment
  });
});

describe("radiology.sync_failures — the failure ledger the PACS agents really write", () => {
  it("reads pacs_logs, not dicom_studies.sync_status", async () => {
    let sql = "";
    const c = await run("radiology.sync_failures", ctx({
      query: async (text) => { sql = text; return [{ c: 0 }]; },
    }));
    expect(sql).toContain("pacs_logs");
    expect(sql).not.toContain("dicom_studies");
    expect(c.status).toBe("PASS");
  });
  it("an error reported in the last 24h → WARNING", async () => {
    const c = await run("radiology.sync_failures", ctx({ query: async () => [{ c: 2 }] }));
    expect(c.status).toBe("WARNING");
    expect(c.message).toContain("2 PACS errors");
  });
});

describe("Optional integrations — SKIPPED when unconfigured, not FAIL", () => {
  it("n8n unset → SKIPPED", async () => {
    const c = await run("integ.n8n", ctx({ n8nUrl: null }));
    expect(c.status).toBe("SKIPPED");
  });
  it("n8n configured + reachable → PASS", async () => {
    const c = await run("integ.n8n", ctx({ n8nUrl: "http://n8n:5678/healthz", probe: async () => ({ ok: true, status: 200, ms: 3 }) }));
    expect(c.status).toBe("PASS");
  });
  it("optional check excluded when includeOptional=false → SKIPPED", async () => {
    const c = await runOneCheck(defById("integ.n8n"), ctx({ n8nUrl: "http://n8n:5678" }), { ...OPTS, includeOptional: false });
    expect(c.status).toBe("SKIPPED");
  });
});

describe("Queue routes", () => {
  it("200/401 → PASS (route mounted)", async () => {
    expect((await run("queue.usg", ctx({ probe: async () => ({ ok: true, status: 200, ms: 4 }) }))).status).toBe("PASS");
    expect((await run("queue.mri", ctx({ probe: async () => ({ ok: false, status: 401, ms: 4 }) }))).status).toBe("PASS");
  });
  it("5xx → WARNING", async () => {
    const c = await run("queue.ct", ctx({ probe: async () => ({ ok: false, status: 503, ms: 4 }) }));
    expect(c.status).toBe("WARNING");
  });
  it("server mode → SKIPPED (CLI-probed)", async () => {
    const c = await run("queue.usg", ctx({ mode: "server", baseUrl: null }));
    expect(c.status).toBe("SKIPPED");
  });
});

describe("Application checks", () => {
  it("missing required config → FAIL with the missing keys (never values)", async () => {
    const c = await run("app.config", ctx({ env: (k) => (k === "DATABASE_URL" ? "x" : undefined) }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toMatch(/JWT_SECRET/);
    expect(c.message).toMatch(/SESSION_SECRET/);
    expect(c.metadata?.missing).toEqual(["JWT_SECRET", "SESSION_SECRET"]);
  });
  it("all config present → PASS", async () => {
    const c = await run("app.config", ctx({ env: () => "set" }));
    expect(c.status).toBe("PASS");
  });
  it("version with a real commit → PASS and carries metadata", async () => {
    const c = await run("app.version", ctx());
    expect(c.status).toBe("PASS");
    expect(c.metadata?.commit).toBe("abc12345");
    expect(c.metadata?.version).toBe("2.0.0");
  });
  it("version with unknown commit → WARNING", async () => {
    const c = await run("app.version", ctx({ version: { ...ctx().version, commit: "unknown" } }));
    expect(c.status).toBe("WARNING");
  });
  it("non-production NODE_ENV → WARNING", async () => {
    const c = await run("app.production_mode", ctx({ version: { ...ctx().version, nodeEnv: "development" } }));
    expect(c.status).toBe("WARNING");
  });
  it("API liveness probe fail in CLI mode → FAIL", async () => {
    const c = await run("app.responding", ctx({ probe: async () => ({ ok: false, status: null, ms: 2000 }) }));
    expect(c.status).toBe("FAIL");
  });
});

describe("Auth guard check (CLI)", () => {
  it("admin endpoint returns 401 for anon → PASS", async () => {
    const c = await run("auth.admin_guard", ctx({ probe: async () => ({ ok: false, status: 401, ms: 5 }) }));
    expect(c.status).toBe("PASS");
  });
  it("admin endpoint returns 200 for anon → FAIL (not protected!)", async () => {
    const c = await run("auth.admin_guard", ctx({ probe: async () => ({ ok: true, status: 200, ms: 5 }) }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toMatch(/not protected/i);
  });
});

describe("buildOperationsReport — end to end with a fake ctx", () => {
  it("DB failure surfaces required checks as UNKNOWN and overall UNKNOWN, never throws", async () => {
    const report = await buildOperationsReport(
      ctx({ query: async () => { throw new Error("connect ECONNREFUSED postgres://erp:pw@db:5432/x"); }, orthanc: { baseUrl: null, headers: {}, configured: false } }),
      { includeOptional: false, timeoutMs: 500, trigger: "cli" },
    );
    // db.connect is required and errored → UNKNOWN → overall UNKNOWN (no required FAIL here).
    const dbConnect = report.checks.find((c) => c.id === "db.connect")!;
    expect(dbConnect.status).toBe("UNKNOWN");
    expect(dbConnect.message).not.toContain("pw@"); // secret scrubbed
    expect(["UNKNOWN", "FAIL"]).toContain(report.overall);
    expect(report.summary.total).toBe(report.checks.length);
    expect(report.version.version).toBe("2.0.0");
  });

  it("a healthy happy-path (all DB reads succeed, Orthanc PASS) → overall PASS", async () => {
    const healthy = ctx({
      env: (k) => (["DATABASE_URL", "JWT_SECRET", "SESSION_SECRET"].includes(k) ? "set" : undefined),
      orthanc: { baseUrl: "http://care-orthanc:8042", headers: {}, configured: true },
      query: async (text) => {
        if (text.includes("information_schema.tables")) {
          return ["users", "portal_sessions", "patients", "bills", "radiology_worklist", "radiology_report_drafts", "patient_reports"].map((t) => ({ table_name: t }));
        }
        if (text.includes("schema_deploy_state")) return [{ key: "db_patch_ok", value: "true" }, { key: "schema_verify_status", value: "full_pass" }];
        if (text.includes("radiology_worklist") && text.includes("= ANY($1::text[])")) return [{ study_instance_uid: "1.2.3.10" }];
        if (text.includes("radiology_worklist") && text.includes("max(created_at)")) return [{ m: new Date(NOW.getTime() - 60000).toISOString(), n: 2 }];
        if (text.includes("backup_job_logs")) return [{ created_at: new Date(NOW.getTime() - 3600000).toISOString(), size_bytes: 1048576 }];
        if (text.includes("restore_verification")) {
          return [{
            status: "pass",
            ran_at: new Date(NOW.getTime() - 3600000).toISOString(),
            detail: { steps: [{ name: "restore", ok: true, detail: "ok" }] },
          }];
        }
        return [{ c: 0, ok: 1 }];
      },
      probe: async (url) => {
        if (url.includes("/dicom-web/studies?StudyDate")) {
          return { ok: true, status: 200, ms: 4, json: [orthancStudy("1.2.3.10", "20260721", "090000")] };
        }
        if (url.includes("/system")) return { ok: true, status: 200, ms: 6, json: { Version: "1.12.4" } };
        if (url.includes("/api/admin/operations/health")) return { ok: false, status: 401, ms: 3 }; // anon correctly rejected
        return { ok: true, status: 200, ms: 4 };
      },
    });
    const report = await buildOperationsReport(healthy, { includeOptional: false, timeoutMs: 500, trigger: "cli" });
    expect(report.overall).toBe("PASS");
    expect(report.summary.fail).toBe(0);
    expect(report.checks.find((c) => c.id === "orthanc.reachable")!.status).toBe("PASS");
    expect(report.checks.find((c) => c.id === "orthanc.sync_divergence")!.status).toBe("PASS");
  });
});

describe("AI / radiology operational checks (§8 dashboard integration)", () => {
  it("ai.ollama SKIPPED when not configured (manual reporting unaffected)", async () => {
    const c = await run("ai.ollama", ctx());
    expect(c.status).toBe("SKIPPED");
  });

  it("ai.ollama PASS when reachable and the configured model is pulled", async () => {
    const c = await run("ai.ollama", ctx({
      ollama: { baseUrl: "http://172.16.1.140:11434", model: "qwen3-vl:8b", configured: true },
      probe: async () => ({ ok: true, status: 200, ms: 5, json: { models: [{ name: "qwen3-vl:8b" }, { name: "gpt-oss:20b" }] } }),
    }));
    expect(c.status).toBe("PASS");
    expect(c.message).toContain("qwen3-vl:8b");
  });

  it("ai.ollama WARNING when reachable but the configured model is not pulled", async () => {
    const c = await run("ai.ollama", ctx({
      ollama: { baseUrl: "http://172.16.1.140:11434", model: "qwen3-vl:8b", configured: true },
      probe: async () => ({ ok: true, status: 200, ms: 5, json: { models: [{ name: "gpt-oss:20b" }] } }),
    }));
    expect(c.status).toBe("WARNING");
    expect(c.recommendedAction).toContain("ollama pull qwen3-vl:8b");
  });

  it("ai.ollama WARNING (not FAIL) when unreachable — reporting must keep working", async () => {
    const c = await run("ai.ollama", ctx({
      ollama: { baseUrl: "http://172.16.1.140:11434", model: "qwen3-vl:8b", configured: true },
      probe: async () => ({ ok: false, status: null, ms: 5000, error: "timeout" }),
    }));
    expect(c.status).toBe("WARNING");
    expect(c.required).toBe(false);
  });

  it("ai.ollama is NOT failed by an unreachable local OpenAI-compatible server", async () => {
    const c = await run("ai.ollama", ctx({
      ollama: { baseUrl: "http://172.16.1.140:11434", model: "qwen3-vl:8b", configured: true },
      localOpenAi: { baseUrl: "http://192.168.1.250:8080/v1", model: "bonsai", configured: true, enabled: true },
      probe: async (url) =>
        url.includes("/models")
          ? { ok: false, status: null, ms: 5 }
          : { ok: true, status: 200, ms: 5, json: { models: [{ name: "qwen3-vl:8b" }] } },
    }));
    expect(c.status).toBe("PASS");
  });

  describe("ai.local_openai_compatible — the OpenAI-wire local server is asked its own way", () => {
  const LOCAL = { baseUrl: "http://192.168.1.250:8080/v1", model: "bonsai", configured: true, enabled: true };

  it("SKIPPED when the clinic never configured one", async () => {
    const c = await run("ai.local_openai_compatible", ctx());
    expect(c.status).toBe("SKIPPED");
  });

  it("SKIPPED, with the route consequence stated, when it is configured but switched off", async () => {
    const c = await run("ai.local_openai_compatible", ctx({ localOpenAi: { ...LOCAL, enabled: false } }));
    expect(c.status).toBe("SKIPPED");
    expect(c.message).toContain("switched off");
  });

  it("probes GET <endpoint>/models and never /api/tags", async () => {
    const urls: string[] = [];
    await run("ai.local_openai_compatible", ctx({
      localOpenAi: LOCAL,
      probe: async (url) => {
        urls.push(url);
        return { ok: true, status: 200, ms: 3, json: { data: [{ id: "bonsai" }] } };
      },
    }));
    expect(urls).toEqual(["http://192.168.1.250:8080/v1/models"]);
    expect(urls.some((u) => u.includes("/api/tags"))).toBe(false);
  });

  it("PASS when reachable and the saved model is served", async () => {
    const c = await run("ai.local_openai_compatible", ctx({
      localOpenAi: LOCAL,
      probe: async () => ({ ok: true, status: 200, ms: 4, json: { data: [{ id: "bonsai" }, { id: "other" }] } }),
    }));
    expect(c.status).toBe("PASS");
    expect(c.message).toContain("bonsai is served");
  });

  it("WARNING when the endpoint is down — and it is a warning, not a hard fail", async () => {
    const c = await run("ai.local_openai_compatible", ctx({
      localOpenAi: LOCAL,
      probe: async () => ({ ok: false, status: null, ms: 4 }),
    }));
    expect(c.status).toBe("WARNING");
    expect(c.recommendedAction).toContain("Model Routing");
  });

  it("PASS on 401 — the server is alive; the saved key is used by inference, not this probe", async () => {
    const c = await run("ai.local_openai_compatible", ctx({
      localOpenAi: LOCAL,
      probe: async () => ({ ok: true, status: 401, ms: 4 }),
    }));
    expect(c.status).toBe("PASS");
    expect(c.metadata).toMatchObject({ modelListing: "auth_required" });
  });

  it("WARNING on 404 — usually a base URL missing the /v1 suffix", async () => {
    const c = await run("ai.local_openai_compatible", ctx({
      localOpenAi: LOCAL,
      probe: async () => ({ ok: true, status: 404, ms: 4 }),
    }));
    expect(c.status).toBe("WARNING");
    expect(c.recommendedAction).toContain("/v1");
  });

  it("WARNING when reachable but the saved model is not the one served", async () => {
    const c = await run("ai.local_openai_compatible", ctx({
      localOpenAi: LOCAL,
      probe: async () => ({ ok: true, status: 200, ms: 4, json: { models: [{ name: "something-else" }] } }),
    }));
    expect(c.status).toBe("WARNING");
    expect(c.message).toContain("NOT served");
  });
});

  it("queue/lock checks WARN on failures and are UNKNOWN when the table is absent", async () => {
    const withFailures = ctx({ query: async () => [{ n: 3 }] });
    expect((await run("ai.job_queue", withFailures)).status).toBe("WARNING");
    expect((await run("radiology.pacs_return", withFailures)).status).toBe("WARNING");
    expect((await run("radiology.study_locks", withFailures)).status).toBe("WARNING");

    const clean = ctx({ query: async () => [{ n: 0 }] });
    expect((await run("ai.job_queue", clean)).status).toBe("PASS");
    expect((await run("radiology.pacs_return", clean)).status).toBe("PASS");

    const noTable = ctx({ query: async () => { throw new Error('relation "ai_job_queue" does not exist'); } });
    expect((await run("ai.job_queue", noTable)).status).toBe("SKIPPED");
  });
});

describe("ops.recovery_guard — is the unattended recovery still armed?", () => {
  const tick = (rc: string, minutesAgo: number, lockStreak = 0): OpsGuardState => ({
    rc,
    atSeconds: NOW.getTime() / 1000 - minutesAgo * 60,
    lockStreak,
  });
  const guard = (s: OpsGuardState | null) => ctx({ guardState: () => s });

  it("no guard directory on this host → SKIPPED, not a false alarm", async () => {
    expect((await run("ops.recovery_guard", ctx({ guardState: null }))).status).toBe("SKIPPED");
  });

  it("mounted but no readable tick record → UNKNOWN with the install hint", async () => {
    const c = await run("ops.recovery_guard", guard(null));
    expect(c.status).toBe("UNKNOWN");
    expect(c.recommendedAction).toContain("recover-guard.sh");
  });

  it("rc=0 two minutes ago → PASS 'armed'", async () => {
    const c = await run("ops.recovery_guard", guard(tick("0", 2)));
    expect(c.status).toBe("PASS");
    expect(c.message).toMatch(/armed/);
    expect(c.metadata).toMatchObject({ ageMinutes: 2, rc: "0", lockStreak: 0 });
  });

  // The reason the light exists: a DSM Task Scheduler save rewrites
  // /etc/crontab and silently drops the hand-added line, after which the guard
  // simply stops being called and nothing else reports it.
  it("a tick older than the threshold → FAIL naming the crontab entry", async () => {
    const c = await run("ops.recovery_guard", guard(tick("0", 16)));
    expect(c.status).toBe("FAIL");
    expect(c.message).toMatch(/not ticked in 16 min/);
    expect(c.recommendedAction).toMatch(/\/etc\/crontab/);
  });

  it("the threshold is the boundary, not decoration: 15 min is still armed", async () => {
    expect((await run("ops.recovery_guard", guard(tick("0", DEFAULT_THRESHOLDS.guardStaleMinutes)))).status).toBe("PASS");
  });

  // Ordering proof. A disarmed guard ALSO looks stale, because refusing the tick
  // means never rewriting the status file. Checking staleness first would send
  // him hunting a cron problem he does not have.
  it("a FAILED recovery (rc 5-8) reports the failure, never bare staleness", async () => {
    for (const rc of ["5", "6", "7", "8"]) {
      const c = await run("ops.recovery_guard", guard(tick(rc, 90)));
      expect(c.status).toBe("FAIL");
      expect(c.message).toContain(`rc=${rc}`);
      expect(c.message).toMatch(/disarmed/);
      expect(c.message).not.toMatch(/crontab entry is gone/);
    }
  });

  it("rc=4 / rc=9 → WARNING: the guard saw something it deliberately does not act on", async () => {
    expect((await run("ops.recovery_guard", guard(tick("4", 3)))).status).toBe("WARNING");
    expect((await run("ops.recovery_guard", guard(tick("9", 3)))).status).toBe("WARNING");
  });

  // 11, 12 and 13 are codes recover-guard.sh has been writing for weeks while
  // this panel called them "unexpected rc=". A light that contradicts the script
  // it reports on sends him reading shell instead of trusting the tile, so each
  // one is pinned to the leg it names.
  it("rc=11/12/13 each name their own leg instead of reading as a broken guard", async () => {
    const eleven = await run("ops.recovery_guard", guard(tick("11", 3)));
    expect(eleven.status).toBe("WARNING");
    expect(eleven.message).toMatch(/dockerd does not answer/);
    expect(eleven.message).not.toMatch(/unexpected/);
    expect(eleven.recommendedAction).toContain("recover-stalled-daemon.sh");

    const twelve = await run("ops.recovery_guard", guard(tick("12", 3)));
    expect(twelve.status).toBe("WARNING");
    expect(twelve.message).toMatch(/imaging viewer/);
    expect(twelve.recommendedAction).toContain("care-ohif");

    const thirteen = await run("ops.recovery_guard", guard(tick("13", 3)));
    expect(thirteen.status).toBe("WARNING");
    expect(thirteen.message).toMatch(/HOPE bill desk/);
    expect(thirteen.message).not.toMatch(/unexpected/);
    expect(thirteen.recommendedAction).toContain("hope_hospital_db");
  });

  // The property the whole exit-code split rests on: 13 describes HOPE, and a
  // HOPE fault must never read as though CARE's database repair failed. The
  // disarm sentence is the exact one rc=5/6/7/8 prints, so it is quoted rather
  // than pattern-matched on the word "disarmed" — 12 and 13 say "NOT disarmed",
  // which is the correct message and the wrong grep.
  it("none of 11/12/13 is reported as a disarmed database mutation", async () => {
    const DISARMED = /is disarmed and will not touch the clinic again/;
    for (const rc of ["11", "12", "13"]) {
      const c = await run("ops.recovery_guard", guard(tick(rc, 3)));
      expect(c.message, rc).not.toMatch(DISARMED);
      expect(c.status, rc).not.toBe("PASS");
    }
    // And the two legs that stay armed say so, because "the guard is disarmed"
    // and "the guard declined this one leg" are different things to act on.
    for (const rc of ["12", "13"]) {
      const c = await run("ops.recovery_guard", guard(tick(rc, 3)));
      expect(c.message, rc).toMatch(/NOT disarmed/);
    }
  });

  it("rc=3 is a deploy standing down, until the streak says the lock is stale", async () => {
    const one = await run("ops.recovery_guard", guard(tick("3", 3, 1)));
    expect(one.status).toBe("PASS");
    expect(one.message).toMatch(/standing down/i);

    // Measured 2026-11-29: a routine deploy.sh held the lock for 14 consecutive
    // blocked ticks (70 min), because the lock covers the whole build and not
    // just the recreate. At the old bound of 6 this tile went red for the last
    // hour of a healthy deploy — so the measured duration is pinned here as the
    // bug report, and the bound cannot silently drop below it again.
    const longDeploy = await run("ops.recovery_guard", guard(tick("3", 3, 14)));
    expect(longDeploy.status).toBe("PASS");
    expect(longDeploy.message).toMatch(/standing down/i);

    // A blocked guard still ticks and still rewrites its record, so the streak
    // is the only thing that can distinguish "deploy in progress" from "stale
    // lock, guard silently disabled".
    const stuck = await run("ops.recovery_guard", guard(tick("3", 2, DEFAULT_THRESHOLDS.guardLockStuckTicks)));
    expect(stuck.status).toBe("FAIL");
    expect(stuck.message).toMatch(/stale lock/i);
    expect(stuck.recommendedAction).toContain("/tmp/care-deploy.lock");
    expect(DEFAULT_THRESHOLDS.guardLockStuckTicks).toBeGreaterThan(14);
  });

  it("rc=3 AND quiet is a cron problem, not a lock problem", async () => {
    const c = await run("ops.recovery_guard", guard(tick("3", 120, 1)));
    expect(c.status).toBe("FAIL");
    expect(c.message).toMatch(/crontab entry is gone/);
    expect(c.message).not.toMatch(/stale lock/i);
  });

  it("a clock ahead of the guard never renders a negative age", async () => {
    const c = await run("ops.recovery_guard", guard(tick("0", -5)));
    expect(c.metadata).toMatchObject({ ageMinutes: 0 });
    expect(c.status).toBe("PASS");
  });

  it("an unexpected rc is not silently green", async () => {
    const c = await run("ops.recovery_guard", guard(tick("10", 3)));
    expect(c.status).toBe("UNKNOWN");
    expect(c.message).toContain("rc=10");
  });

  it("the report carries the check so the daily summary can paint it", async () => {
    const report = await buildOperationsReport(
      ctx({ guardState: () => tick("0", 1) }),
      { includeOptional: true, timeoutMs: 500, trigger: "admin" },
    );
    expect(report.checks.map((k) => k.id)).toContain("ops.recovery_guard");
  });
});

describe("parseGuardState — only the guard's own three-field line means armed", () => {
  it("accepts the format recover-guard.sh writes", () => {
    expect(parseGuardState("0 1794503718 0\n")).toEqual({ rc: "0", atSeconds: 1794503718, lockStreak: 0 });
  });

  it("rejects anything that is not exactly rc epoch streak", () => {
    for (const bad of ["", "0", "0 1794503718", "0 abc 0", "x 1794503718 0", "0 1794503718 0 9", "0 -5 0", "NaN NaN NaN"]) {
      expect(parseGuardState(bad), bad).toBeNull();
    }
  });
});

const SAMPLE_AT = NOW.getTime() / 1000;

/**
 * The key=value text docker-daemon-probe.sh renames into place, defaults first
 * and overrides last. Written as TEXT rather than hand-built objects on
 * purpose: the script and this parser are deployed independently (the script
 * lives on the NAS checkout, the parser inside the image), so a test that
 * invented its own field names would stay green while the real record parsed to
 * null every tick and the light read UNKNOWN forever.
 */
function daemonSample(over: Record<string, string | number> = {}): string {
  const f: Record<string, string | number> = {
    at: SAMPLE_AT,
    ping: "ok",
    ping_rc: 0,
    ping_http: 200,
    ping_ms: 4,
    daemon_start: SAMPLE_AT - 30 * 3600,
    host_boot: SAMPLE_AT - 5 * 86400,
    down_since: 0,
    live_restore: "on",
    server_version: "24.0.2",
    containers_seen: 4,
    containers_running: 4,
    stamps: "care-db:2026-11-12T16:32:52Z care-api:2026-11-12T16:32:55Z",
    ev_at: 0,
    ev_kind: "none",
    ev_open: 0,
    ev_dark_s: "unknown",
    ev_stamps: "unknown",
    ev_live_restore: "unknown",
    ev_server_version: "unknown",
    ...over,
  };
  return Object.entries(f).map(([k, v]) => `${k}=${v}\n`).join("");
}

describe("ops.docker_daemon — can this page answer 'what did the daemon do last night'?", () => {
  const daemon = (over: Record<string, string | number> = {}): OpsCtx =>
    ctx({ daemonState: (): OpsDaemonState | null => parseDaemonState(daemonSample(over)) });

  it("no probe record on this host → SKIPPED (a dev box is not a silent daemon)", async () => {
    const c = await run("ops.docker_daemon", ctx({ daemonState: null }));
    expect(c.status).toBe("SKIPPED");
    expect(c.message).toMatch(/this light is for the NAS deploy/);
  });

  it("directory mounted but no readable record → UNKNOWN with the run-it-once proof", async () => {
    const c = await run("ops.docker_daemon", ctx({ daemonState: () => null }));
    expect(c.status).toBe("UNKNOWN");
    expect(c.recommendedAction).toContain("docker-daemon-probe.sh");
  });

  it("the probe's healthy output → PASS naming uptime, engine, live-restore and containers", async () => {
    const c = await run("ops.docker_daemon", daemon());
    expect(c.status).toBe("PASS");
    expect(c.message).toMatch(/dockerd has been up 30 h, engine 24\.0\.2, live-restore on, 4\/4 ERP containers running/);
    expect(c.metadata).toMatchObject({ ageMinutes: 0, ping: "ok", liveRestore: "on", eventKind: "none" });
  });

  it("live-restore unreadable is stated as unreadable, never assumed on", async () => {
    const c = await run("ops.docker_daemon", daemon({ live_restore: "unknown" }));
    expect(c.status).toBe("PASS");
    expect(c.message).toMatch(/live-restore unreadable \(not assumed to be on\)/);
  });

  // The probe's word for "I could not read that" is the literal `unknown`. As a
  // version string it would reach the page as "engine unknown", which reads as a
  // version number — so it is the ABSENCE of the fact, and the clause drops out.
  it("an unreadable engine version is left out of the sentence, not printed as a version", async () => {
    const c = await run("ops.docker_daemon", daemon({
      server_version: "unknown", ev_server_version: "unknown", daemon_start: "unknown",
    }));
    expect(c.status).toBe("PASS");
    expect(c.message).not.toMatch(/engine unknown/);
    expect(c.message).toMatch(/the daemon's start instant was unreadable/);
    expect(c.metadata).toMatchObject({ serverVersion: null });
  });

  it("a tick that could not read the containers does not report zero of them running", async () => {
    const c = await run("ops.docker_daemon", daemon({ containers_seen: "unknown", containers_running: "unknown" }));
    expect(c.status).toBe("PASS");
    expect(c.message).toMatch(/ERP containers unreadable on that tick/);
    expect(c.metadata).toMatchObject({ containersRunning: null, containersSeen: null });
  });

  // The failure mode this light shares with the guard's: saving a Task Scheduler
  // job rewrites /etc/crontab from DSM's own database, the hand-added line
  // disappears, and the file stops changing while still saying "ok" inside it.
  it("a sample nobody refreshed is a FAIL about the cron line", async () => {
    const c = await run("ops.docker_daemon", daemon({ at: SAMPLE_AT - 16 * 60 }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toMatch(/has not written a sample in 16 min/);
    expect(c.recommendedAction).toMatch(/\/etc\/crontab/);
  });

  // Ordering proof, in the same direction as the guard's: a two-hour-old "down"
  // record would otherwise report a live outage that ended while he was asleep.
  it("staleness outranks the recorded state — a stale 'down' must not read as a live outage", async () => {
    const c = await run("ops.docker_daemon", daemon({
      at: SAMPLE_AT - 120 * 60, ping: "down", ping_rc: 7, down_since: SAMPLE_AT - 119 * 60,
    }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toMatch(/crontab entry is gone/);
    expect(c.message).not.toMatch(/dockerd is not answering/);
  });

  it("the threshold is the boundary, not decoration: daemonStaleMinutes is still fresh", async () => {
    const c = await run("ops.docker_daemon", daemon({ at: SAMPLE_AT - DEFAULT_THRESHOLDS.daemonStaleMinutes * 60 }));
    expect(c.status).toBe("PASS");
  });

  it("a proved refusal → FAIL, carrying the reason containers can look healthy anyway", async () => {
    const c = await run("ops.docker_daemon", daemon({ ping: "down", ping_rc: 7, down_since: SAMPLE_AT - 200 }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toMatch(/dockerd is not answering \(no reply for 3 m 20 s\) — curl rc=7/);
    expect(c.message).toMatch(/embedded DNS that resolves "api" for care-web is served by dockerd/);
    expect(c.recommendedAction).toContain("recover-after-daemon-restart.sh --check");
  });

  it("a refusal whose window the probe never saw says so instead of claiming 0 s dark", async () => {
    const c = await run("ops.docker_daemon", daemon({ ping: "down", ping_rc: 28, down_since: 0 }));
    expect(c.status).toBe("FAIL");
    expect(c.message).not.toMatch(/no reply for/);
    expect(c.metadata).toMatchObject({ darkSeconds: null });
  });

  // `unknown` is the probe's own failure (no curl in cron's PATH, missing socket
  // path, a tool that errored). Painting that red would send him off to restart
  // a daemon that is answering, which is how a daemon reload becomes an outage.
  it("a probe that could not tell is UNKNOWN — not an outage, not health", async () => {
    const c = await run("ops.docker_daemon", daemon({ ping: "unknown", ping_rc: 127, ping_http: "000" }));
    expect(c.status).toBe("UNKNOWN");
    expect(c.message).toMatch(/could not tell whether dockerd answers \(curl rc=127\)/);
    expect(c.message).not.toMatch(/is not answering/);
    expect(c.recommendedAction).toContain("--unix-socket");
  });

  it("live-restore off is a FAIL while everything answers — that is the 2026-11-10 shape", async () => {
    const c = await run("ops.docker_daemon", daemon({ live_restore: "off" }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toMatch(/live-restore is OFF in the running daemon, engine 24\.0\.2/);
    expect(c.message).not.toMatch(/And it happened/);
    expect(c.recommendedAction).toMatch(/approved window/);
  });

  it("live-restore off AND last night's restart reports both, with the event's age", async () => {
    const c = await run("ops.docker_daemon", daemon({
      live_restore: "off", ev_at: SAMPLE_AT - 3600, ev_kind: "daemon", ev_dark_s: 60, ev_live_restore: "off",
    }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toMatch(/live-restore is OFF/);
    expect(c.message).toMatch(/And it happened: dockerd restarted 1h ago and did not answer for 1 m 0 s/);
  });

  it("a restart the daemon came back from is a WARNING all morning, with the dark length named as unknown", async () => {
    const c = await run("ops.docker_daemon", daemon({ ev_at: SAMPLE_AT - 11 * 3600, ev_kind: "daemon", ev_live_restore: "on" }));
    expect(c.status).toBe("WARNING");
    expect(c.message).toMatch(/dockerd restarted 11h ago and the probe never saw it refuse, so how long it was dark is unknown/);
    expect(c.message).toMatch(/stamps could not be compared/);
    expect(c.recommendedAction).toContain("docker-daemon-events");
  });

  // Not naming the cause is the honest reading: the recovery script's own
  // restart and a deploy's recreate change the same stamps a daemon kill does.
  it("a measured window and changed stamps are reported, and the cause is left un-named", async () => {
    const c = await run("ops.docker_daemon", daemon({
      ev_at: SAMPLE_AT - 3600, ev_kind: "stall", ev_dark_s: 34 * 60 + 49, ev_stamps: "2/4", ev_live_restore: "on",
    }));
    expect(c.status).toBe("WARNING");
    expect(c.message).toMatch(/stopped answering and recovered without becoming a new process 1h ago and did not answer for 34 m 49 s/);
    expect(c.message).toMatch(/2\/4 ERP containers have a different start stamp across it/);
    expect(c.message).toMatch(/reports the change and names no cause/);
  });

  it("a NAS boot is told apart from a dockerd restart", async () => {
    const c = await run("ops.docker_daemon", daemon({ ev_at: SAMPLE_AT - 2 * 3600, ev_kind: "boot" }));
    expect(c.status).toBe("WARNING");
    expect(c.message).toMatch(/the NAS rebooted, and dockerd came up with it 2h ago/);
  });

  it("an engine change across the incident reads as the package upgrade it probably was", async () => {
    const c = await run("ops.docker_daemon", daemon({ ev_at: SAMPLE_AT - 3600, ev_kind: "daemon", ev_server_version: "20.10.3" }));
    expect(c.status).toBe("WARNING");
    expect(c.message).toMatch(/the engine also changed \(20\.10\.3 at the event, 24\.0\.2 now\)/);
  });

  it("a window the probe opened but never saw close says that, rather than implying it ended", async () => {
    const c = await run("ops.docker_daemon", daemon({ ev_at: SAMPLE_AT - 3600, ev_kind: "daemon", ev_open: 1, ev_live_restore: "on" }));
    expect(c.status).toBe("WARNING");
    expect(c.message).toMatch(/still marks that window open although dockerd answers now/);
  });

  it("an incident older than the notice window drops to PASS but is still named", async () => {
    const c = await run("ops.docker_daemon", daemon({ ev_at: SAMPLE_AT - 30 * 3600, ev_kind: "daemon" }));
    expect(c.status).toBe("PASS");
    expect(c.message).toMatch(/last daemon incident 30h ago, outside the 24 h notice window/);
  });

  it("the report carries the light, and optional means it can never fail a deploy", async () => {
    expect(defById("ops.docker_daemon").required).toBe(false);
    const report = await buildOperationsReport(
      daemon({ ping: "down", ping_rc: 7, down_since: SAMPLE_AT - 60 }),
      { includeOptional: true, timeoutMs: 500, trigger: "admin" },
    );
    expect(report.checks.map((k) => k.id)).toContain("ops.docker_daemon");
    expect(report.checks.find((k) => k.id === "ops.docker_daemon")?.status).toBe("FAIL");
  });
});

describe("parseDaemonState — only the probe's own record counts as a sample", () => {
  it("accepts the full output docker-daemon-probe.sh renames into place", () => {
    const s = parseDaemonState(daemonSample());
    expect(s).not.toBeNull();
    expect(s).toMatchObject({
      atSeconds: SAMPLE_AT,
      ping: "ok",
      pingRc: 0,
      daemonStart: SAMPLE_AT - 30 * 3600,
      liveRestore: "on",
      serverVersion: "24.0.2",
      containersRunning: 4,
      containersSeen: 4,
      downSince: null,
      event: { atSeconds: null, kind: "none", open: false, darkSeconds: null, stamps: null },
    });
  });

  // `at` and `ping` are load-bearing: without them the sample cannot be dated
  // or said to describe the daemon at all, and a truncated rename or a future
  // format must surface as UNKNOWN, never as a green light.
  it("rejects a record that is missing or lies about either load-bearing field", () => {
    for (const bad of ["", "ping=ok", "at=0\nping=ok", "at=abc\nping=ok", "at=-5\nping=ok",
      "at=1794500000", "at=1794500000\nping=maybe", "at=1794500000\nping="]) {
      expect(parseDaemonState(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("reads the probe's zero and unknown sentinels as 'nothing happened', not as 1970", () => {
    const s = parseDaemonState(daemonSample({ down_since: 0, ev_at: 0, ev_dark_s: "unknown", ev_stamps: "unknown" }));
    expect(s?.downSince).toBeNull();
    expect(s?.event.atSeconds).toBeNull();
    expect(s?.event.darkSeconds).toBeNull();
    expect(s?.event.stamps).toBeNull();
  });

  it("reads the probe's 'unknown' free-text fields as absent, not as the word", () => {
    const s = parseDaemonState(daemonSample({
      server_version: "unknown", ev_server_version: "unknown", daemon_start: "unknown", host_boot: "unknown",
    }));
    expect(s?.serverVersion).toBeNull();
    expect(s?.event.serverVersion).toBeNull();
    expect(s?.daemonStart).toBeNull();
    expect(s?.hostBoot).toBeNull();
  });

  it("parses a changed-stamp ratio and refuses to invent one out of prose", () => {
    expect(parseDaemonState(daemonSample({ ev_stamps: "2/4" }))?.event.stamps).toEqual({ changed: 2, compared: 4 });
    expect(parseDaemonState(daemonSample({ ev_stamps: "2 of 4" }))?.event.stamps).toBeNull();
    expect(parseDaemonState(daemonSample({ ev_stamps: "-1/4" }))?.event.stamps).toBeNull();
  });

  it("tolerates CRLF, because the record is written by sh on the NAS and read in a container", () => {
    expect(parseDaemonState(daemonSample({ ping: "down" }).replace(/\n/g, "\r\n"))?.ping).toBe("down");
  });

  it("an ev_kind this version does not know degrades to 'none' instead of losing the sample", () => {
    const s = parseDaemonState(daemonSample({ ev_at: SAMPLE_AT - 60, ev_kind: "some_future_kind" }));
    expect(s?.event.kind).toBe("none");
    expect(s?.atSeconds).toBe(SAMPLE_AT);
  });
});

// ── billing.unreplayed_desk_bills: the ladder the Daily Summary reads ────────
// The check's whole job is to turn announcements-without-a-bill into a colour.
// A fake query is enough because the SQL itself is exercised at request level
// (deskBillAnnouncements.request.test.ts) against a real Postgres.
describe("billing.unreplayed_desk_bills", () => {
  const totals = (over: Record<string, unknown> = {}) => ({
    announced_total: 0,
    outstanding_count: 0,
    outstanding_amount: "0",
    oldest_seconds: null,
    ...over,
  });

  /** Two statements: the aggregate, then the row page when anything is open. */
  function queryWith(totalsRow: Record<string, unknown>, rows: Array<Record<string, unknown>> = []) {
    return async (text: string): Promise<Array<Record<string, unknown>>> => {
      if (/LIMIT\s+\d+/.test(text)) return rows;
      return [totalsRow];
    };
  }

  it("a database without the witness table is UNKNOWN, never a green light", async () => {
    const missing = Object.assign(new Error('relation "desk_bill_announcements" does not exist'), { code: "42P01" });
    const c = await run("billing.unreplayed_desk_bills", ctx({
      query: async () => { throw missing; },
    }));
    expect(c.status).toBe("UNKNOWN");
    expect(c.message).toMatch(/not present/i);
  });

  it("zero announcements is a DIFFERENT green from nothing-outstanding", async () => {
    const never = await run("billing.unreplayed_desk_bills", ctx({ query: queryWith(totals()) }));
    expect(never.status).toBe("PASS");
    expect(never.message).toMatch(/never been announced|no offline bill/i);

    const allDelivered = await run("billing.unreplayed_desk_bills", ctx({
      query: queryWith(totals({ announced_total: 7 })),
    }));
    expect(allDelivered.status).toBe("PASS");
    expect(allDelivered.message).toContain("7");
    expect(allDelivered.message).toMatch(/ledger/i);
  });

  it("one unmatched announcement inside the window is a WARNING, not a FAIL", async () => {
    const c = await run("billing.unreplayed_desk_bills", ctx({
      query: queryWith(totals({
        announced_total: 3,
        outstanding_count: 1,
        outstanding_amount: "1250.00",
        oldest_seconds: 45 * 60,
      })),
    }));
    expect(c.status).toBe("WARNING");
    expect(c.message).toContain("1 bill");
    expect(c.metadata?.outstandingCount).toBe(1);
    expect(c.metadata?.outstandingAmount).toBe(1250);
  });

  it("past deskBillFailAfterMinutes it is a FAIL, because the replay is not coming", async () => {
    const past = DEFAULT_THRESHOLDS.deskBillFailAfterMinutes * 60 + 60;
    const c = await run("billing.unreplayed_desk_bills", ctx({
      query: queryWith(totals({
        announced_total: 5,
        outstanding_count: 2,
        outstanding_amount: "3000.50",
        oldest_seconds: past,
      })),
    }));
    expect(c.status).toBe("FAIL");
    expect(c.recommendedAction).toMatch(/desk|provisional/i);
  });

  it("names the workstation the desk has to walk to", async () => {
    const c = await run("billing.unreplayed_desk_bills", ctx({
      query: queryWith(
        totals({ announced_total: 2, outstanding_count: 2, outstanding_amount: "800", oldest_seconds: 60 * 60 }),
        [
          { client_ref: "a", workstation: "desk-pc-1", total_amount: "500", unsynced_seconds: 3600 },
          { client_ref: "b", workstation: "desk-pc-1", total_amount: "300", unsynced_seconds: 3700 },
        ],
      ),
    }));
    expect(c.metadata?.workstations).toEqual(["desk-pc-1"]);
    expect(c.message).toContain("desk-pc-1");
  });

  it("the grace window it uses is the shared threshold, not its own number", async () => {
    let seen = "";
    const c = await run("billing.unreplayed_desk_bills", ctx({
      query: async (text) => { seen = text; return [totals()]; },
      thresholds: { ...DEFAULT_THRESHOLDS, deskBillGraceMinutes: 3 },
    }));
    expect(c.status).toBe("PASS");
    expect(seen).toContain("3 * INTERVAL '1 minute'");
  });
});

/**
 * The exact shape /volume1/docker/care-deploy-logs/backup-freshness-state holds
 * once the gate renames its temp into place: the record's own metadata first,
 * then a `<app>=<verdict>` line followed by its `<app>_age_hours` partner — one
 * pair per app in FRESHNESS_APPS, and the literal -1 wherever the gate could not
 * compute an age because there was no file to time. Written by BusyBox sh inside
 * a postgres:16-alpine container, read by node in another one.
 */
function freshnessSample(over: Record<string, string | number> = {}): string {
  const f: Record<string, string | number> = {
    at: SAMPLE_AT,
    rc: 0,
    limit_hours: 26,
    care: "fresh",
    care_age_hours: 1,
    hope: "fresh",
    hope_age_hours: 1,
    ...over,
  };
  return Object.entries(f).map(([k, v]) => `${k}=${v}\n`).join("");
}

describe("ops.backup_freshness — did the bystander gate actually look at the dumps?", () => {
  const gate = (over: Record<string, string | number> = {}): OpsCtx =>
    ctx({ backupFreshness: (): OpsBackupFreshnessState | null => parseBackupFreshnessState(freshnessSample(over)) });

  it("no gate record on this host → SKIPPED (a dev box is not a clinic with dead backups)", async () => {
    const c = await run("ops.backup_freshness", ctx({ backupFreshness: null }));
    expect(c.status).toBe("SKIPPED");
    expect(c.message).toMatch(/this light is for the NAS deploy/);
  });

  it("directory mounted but no readable record → UNKNOWN naming the container", async () => {
    const c = await run("ops.backup_freshness", ctx({ backupFreshness: () => null }));
    expect(c.status).toBe("UNKNOWN");
    expect(c.recommendedAction).toContain("erp-backup-freshness");
  });

  it("the gate's own OK line → PASS quoting the limit, and refusing to claim a copy left the box", async () => {
    const c = await run("ops.backup_freshness", gate());
    expect(c.status).toBe("PASS");
    expect(c.message).toMatch(/CARE's newest dump is 1 h old \(limit 26 h\), non-empty and hashed/);
    expect(c.message).toMatch(/not that a copy left it/);
    expect(c.message).toMatch(/Duplicati/);
    expect(c.metadata).toMatchObject({ ageMinutes: 0, stale: false, gateRc: 0, limitHours: 26 });
    expect(c.metadata?.apps).toEqual({ care: "fresh:1h", hope: "fresh:1h" });
  });

  // This is the reading that stayed unavailable 19→23 Nov: dumps four days old,
  // every in-app ledger green, Duplicati copying them out and reporting success.
  it("a dump older than the gate's limit → FAIL quoting both numbers", async () => {
    const c = await run("ops.backup_freshness", gate({ care: "stale", care_age_hours: 30, rc: 1 }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toMatch(/is stale — 30 h old against the gate's own 26 h limit/);
    expect(c.recommendedAction).toContain("erp-backup-runner");
  });

  it("no dump at all is absence, not a zero-hour-old backup", async () => {
    const c = await run("ops.backup_freshness", gate({ care: "no-dump", care_age_hours: -1, rc: 1 }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toMatch(/is not there at all/);
    expect(c.message).not.toMatch(/null h|0 h old/);
    expect(c.metadata?.apps).toMatchObject({ care: "no-dump" });
  });

  it("a dump whose hash sidecar is missing FAILs — an unhashed file is not restore evidence", async () => {
    const c = await run("ops.backup_freshness", gate({ care: "no-hash", rc: 1 }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toMatch(/no \.sha256 beside it/);
  });

  // The message must not overstate: CARE's data was fine on a morning the
  // producer died for another app only, and a red CARE light would be a lie.
  it("CARE fresh while another app breached → WARNING that names CARE as safe", async () => {
    const c = await run("ops.backup_freshness", gate({ hope: "stale", hope_age_hours: 30, rc: 1 }));
    expect(c.status).toBe("WARNING");
    expect(c.message).toBe("care=fresh (1 h old, limit 26 h) but the gate exited 1; hope=stale (30 h) also breached");
  });

  // Same ordering as the guard and daemon lights, and the same reason: a record
  // nobody refreshed cannot describe the dump tree now, however good it looks
  // inside. Here the silence is worse — the gate outlives the producer, so a
  // stopped gate is precisely the 19 Nov failure.
  it("staleness outranks a fresh verdict — an old green must not read as current health", async () => {
    const c = await run("ops.backup_freshness", gate({ at: SAMPLE_AT - 91 * 60 }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toMatch(/has not written a record in 1h 31m/);
    expect(c.message).toMatch(/erp-backup-freshness is stopped or its loop died/);
    expect(c.message).not.toMatch(/CARE's newest dump is 1 h old/);
  });

  it("the threshold is the boundary, not decoration: backupFreshnessStaleMinutes is still current", async () => {
    const c = await run("ops.backup_freshness", gate({ at: SAMPLE_AT - DEFAULT_THRESHOLDS.backupFreshnessStaleMinutes * 60 }));
    expect(c.status).toBe("PASS");
  });

  // FRESHNESS_APPS is configuration; a record that stopped naming care proves
  // nothing about CARE and must not borrow hope's verdict.
  it("a record with no care app → UNKNOWN, never a green built on an absent key", async () => {
    const c = await run("ops.backup_freshness", ctx({
      backupFreshness: () => ({
        atSeconds: SAMPLE_AT, rc: 0, limitHours: 26,
        apps: { hope: { verdict: "fresh", ageHours: 1 } },
      }),
    }));
    expect(c.status).toBe("UNKNOWN");
    expect(c.message).toMatch(/names no "care" app \(it checked hope\)/);
    expect(c.recommendedAction).toContain("FRESHNESS_APPS");
  });
});

describe("parseBackupFreshnessState — only the gate's own record counts as a check", () => {
  it("accepts the file the gate renames into place", () => {
    expect(parseBackupFreshnessState(freshnessSample())).toMatchObject({
      atSeconds: SAMPLE_AT,
      rc: 0,
      limitHours: 26,
      apps: {
        care: { verdict: "fresh", ageHours: 1 },
        hope: { verdict: "fresh", ageHours: 1 },
      },
    });
  });

  // at/rc/limit_hours are load-bearing: without them the record cannot be dated,
  // cannot say whether the gate passed, and cannot quote the limit it applied.
  // A truncated rename must surface as UNKNOWN, never as a green light.
  it("rejects a record that is missing or lies about any load-bearing field", () => {
    for (const bad of [
      "",
      "at=1795409398\nrc=0\nlimit_hours=26",                        // no app at all
      "at=1795409398\nrc=0\nlimit_hours=26\ncare_age_hours=1",       // an age with no verdict
      "rc=0\nlimit_hours=26\ncare=fresh\ncare_age_hours=1",          // undateable
      "at=0\nrc=0\nlimit_hours=26\ncare=fresh\ncare_age_hours=1",    // 1970 is not a sample
      "at=abc\nrc=0\nlimit_hours=26\ncare=fresh\ncare_age_hours=1",
      "at=1795409398\nlimit_hours=26\ncare=fresh\ncare_age_hours=1", // did it pass?
      "at=1795409398\nrc=2\nlimit_hours=26\ncare=fresh\ncare_age_hours=1", // not an exit code
      "at=1795409398\nrc=0\ncare=fresh\ncare_age_hours=1",           // no limit to quote
      "at=1795409398\nrc=0\nlimit_hours=-1\ncare=fresh\ncare_age_hours=1",
    ]) {
      expect(parseBackupFreshnessState(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("a verdict word this version does not know loses the record rather than being guessed", () => {
    expect(parseBackupFreshnessState(freshnessSample({ care: "sort-of-fresh" }))).toBeNull();
  });

  it("reads the gate's -1 age sentinel as 'no file to time', not as born this second", () => {
    const s = parseBackupFreshnessState(freshnessSample({ care: "no-dump", care_age_hours: -1, rc: 1 }));
    expect(s?.apps.care).toEqual({ verdict: "no-dump", ageHours: null });
    expect(s?.apps.hope.ageHours).toBe(1);
  });

  it("takes its app list from the file, so a third FRESHNESS_APPS entry is read", () => {
    const s = parseBackupFreshnessState(freshnessSample({ telrad: "stale", telrad_age_hours: 40 }));
    expect(Object.keys(s?.apps ?? {})).toEqual(["care", "hope", "telrad"]);
    expect(s?.apps.telrad).toEqual({ verdict: "stale", ageHours: 40 });
  });

  it("tolerates CRLF, because the record is written by sh and read in a container", () => {
    expect(parseBackupFreshnessState(freshnessSample({ rc: 1 }).replace(/\n/g, "\r\n"))?.rc).toBe(1);
  });
});

/**
 * The exact shape /volume1/docker/care-deploy-logs/cert-freshness-state holds
 * once recover-guard.sh's cert block renames its temp into place: the record's
 * own metadata, then one `<host>_verdict` / `<host>_days_left` pair per name the
 * renewal job scored. The `names`/`bad` tallies are written by the same awk that
 * read the rows, so they must track the rows below them — the parser cross-checks
 * them and discards a record that lies.
 */
function certSample(over: Record<string, string | number> = {}): string {
  const f: Record<string, string | number> = {
    at: SAMPLE_AT,
    status: "ok",
    record: "/volume1/docker/hope-lan/last-renew-status.txt",
    renew_at: SAMPLE_AT - 19 * 3600,
    renew_at_src: "record",
    renew_age_h: 19,
    names: 3,
    bad: 0,
    min_days_left: 89,
    "hope.caredeoghar.com_verdict": "OK",
    "hope.caredeoghar.com_days_left": 89,
    "ohif.caredeoghar.com_verdict": "OK",
    "ohif.caredeoghar.com_days_left": 89,
    "caredeoghar.com_verdict": "OK",
    "caredeoghar.com_days_left": 89,
    ...over,
  };
  return Object.entries(f).map(([k, v]) => `${k}=${v}\n`).join("");
}

describe("ops.cert_freshness — is the LAN certificate the pinned desks trust still good?", () => {
  const cert = (over: Record<string, string | number> = {}): OpsCtx =>
    ctx({ certFreshness: (): OpsCertFreshnessState | null => parseCertFreshnessState(certSample(over)) });

  it("no record directory on this host → SKIPPED (a dev box has no DSM certificates)", async () => {
    const c = await run("ops.cert_freshness", ctx({ certFreshness: null }));
    expect(c.status).toBe("SKIPPED");
    expect(c.message).toMatch(/this light is for the NAS deploy/);
  });

  // A guard that predates this leg has no cert block to run, which is a different
  // fact from a cert that is fine, and must not borrow the PASS wording.
  it("mounted but no parsable record → UNKNOWN naming the guard, not the certificate", async () => {
    const c = await run("ops.cert_freshness", ctx({ certFreshness: () => null }));
    expect(c.status).toBe("UNKNOWN");
    expect(c.recommendedAction).toContain("recover-guard.sh");
    expect(c.message).not.toMatch(/certificate is|clear the/);
  });

  it("three names well clear of the bound → PASS quoting the shortest and when it was measured", async () => {
    const c = await run("ops.cert_freshness", cert());
    expect(c.status).toBe("PASS");
    expect(c.message).toMatch(/3 LAN certificate\(s\) clear the 21 d bound/);
    expect(c.message).toContain("caredeoghar.com=OK(89 d)");
    expect(c.message).toMatch(/shortest 89 d, measured 19h ago by the renewal job/);
    expect(c.metadata).toMatchObject({ legAgeMinutes: 0, shortestDaysLeft: 89, warnDaysLeft: 21, staleHours: 240 });
    expect(c.metadata?.names).toMatchObject({ "caredeoghar.com": "OK:89" });
  });

  // The trap this whole leg exists for. The renewal job's OK means only
  // "installed == served"; it never reads acme.sh's exit code, so a dead token
  // keeps printing OK while the number in brackets walks toward zero. A light
  // that trusted the word would have stayed green through the 4-day state.
  it("the job's own OK over a 4-day life → FAIL on the number, not the word", async () => {
    const c = await run("ops.cert_freshness", cert({ "hope.caredeoghar.com_days_left": 4, min_days_left: 4 }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toContain("hope.caredeoghar.com=OK(4 d)");
    expect(c.message).toMatch(/under the 21 d bound/);
    expect(c.message).toMatch(/stops loading, with a certificate error/);
    expect(c.recommendedAction).toContain("renew-certs.sh");
  });

  // 21 d is three of this box's weekly cycles. At exactly the bound there are
  // still three cycles left, so the light stays green — the threshold has to be
  // load-bearing here or the whole leg is decoration.
  it("the bound is the boundary, not decoration: 21 d still passes", async () => {
    const at = await run("ops.cert_freshness", cert({ "hope.caredeoghar.com_days_left": 21, min_days_left: 21 }));
    expect(at.status).toBe("PASS");
    const under = await run("ops.cert_freshness", cert({ "hope.caredeoghar.com_days_left": 20, min_days_left: 20 }));
    expect(under.status).toBe("FAIL");
  });

  // An expired certificate is the same branch but the message must say so with
  // the real negative number rather than rounding it up to "expired recently".
  it("a negative life is quoted as a negative number, never as zero days left", async () => {
    const c = await run("ops.cert_freshness", cert({ "hope.caredeoghar.com_days_left": -3, min_days_left: -3 }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toContain("hope.caredeoghar.com=OK(-3 d)");
    expect(c.message).not.toMatch(/0 d|unknown d/);
  });

  // A FAIL row is a different fault from a short life: the renewal may have
  // written a brand-new file while DSM serves the old one from a store the job
  // never rewrote. Urgency outranks the calendar, and the action must be the
  // two-store investigation rather than "renew it".
  it("a FAIL row outranks every healthy number and names the two-store trap", async () => {
    const c = await run("ops.cert_freshness", cert({ "hope.caredeoghar.com_verdict": "FAIL", bad: 1, status: "bad-verdict" }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toContain("hope.caredeoghar.com=FAIL(89 d)");
    expect(c.message).toMatch(/not what is on disk/);
    expect(c.message).toMatch(/the shortest measurable life elsewhere is 89 d/);
    expect(c.recommendedAction).toMatch(/TWO stores/);
    expect(c.recommendedAction).toContain("grep -n");
  });

  // `unknown d` is the job's own word for a handshake that returned nothing —
  // nginx not serving that name at all. Absence of the fact, so it must not be
  // rendered as a 0-day expiry nor quietly dropped from the count.
  it("a row with no measurable life reports the absence, not a zero-day certificate", async () => {
    const c = await run("ops.cert_freshness", cert({
      "hope.caredeoghar.com_verdict": "FAIL", "hope.caredeoghar.com_days_left": "unknown",
      bad: 1, min_days_left: 89, status: "bad-verdict",
    }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toContain("hope.caredeoghar.com=FAIL(unknown d)");
    expect(c.message).toMatch(/is not what is on disk/);
    expect(c.message).toMatch(/gave the job's own handshake no certificate/);
    expect(c.message).not.toMatch(/\(0 d\)|shortest 0 d/);
    expect(c.recommendedAction).toMatch(/handshake returned nothing at all/);
    expect(c.metadata).toMatchObject({ shortestDaysLeft: 89 });
  });

  // The shape where a deleted schedule reads as a healthy clinic: 89 days of
  // life is a claim about a certificate measured 10 days ago, and if the weekly
  // job died, that number only decays. Staleness of the EVIDENCE is its own FAIL.
  it("healthy numbers from a renewal that stopped weeks ago → FAIL, and the action forces a cycle", async () => {
    const c = await run("ops.cert_freshness", cert({ renew_age_h: 241 }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toMatch(/every certificate in the record looks fine/);
    expect(c.message).toMatch(/last finished 241h ago/);
    expect(c.recommendedAction).toContain("synoschedtask --get id=3");
  });

  // Without these two flags `synoschedtask --run id=3` answers rc=0 and does
  // nothing, which is how a dead schedule survives a month of confident
  // hand-checking. Every staleness recommendation has to carry them.
  it("the force-run it recommends is the one that actually runs the job", async () => {
    const stale = await run("ops.cert_freshness", cert({ renew_age_h: 241 }));
    expect(stale.recommendedAction).toContain("synoschedtask --run id=3 check_time=0 check_status=0");
    const empty = await run("ops.cert_freshness", ctx({
      certFreshness: (): OpsCertFreshnessState => ({
        atSeconds: SAMPLE_AT, status: "no-verdicts", renewAtSeconds: SAMPLE_AT - 19 * 3600,
        renewAtSource: "record", renewAgeHours: 19, names: {}, namesCount: 0, badCount: 0,
      }),
    }));
    expect(empty.status).toBe("FAIL");
    expect(empty.message).toMatch(/scores no certificate/);
    expect(empty.recommendedAction).toContain("check_status=0");
  });

  it("the stale-record threshold is the boundary, not decoration: 240 h is still this cycle", async () => {
    expect((await run("ops.cert_freshness", cert({ renew_age_h: DEFAULT_THRESHOLDS.certRenewStaleHours }))).status).toBe("PASS");
  });

  // Days are fine and the record is current, but the leg could not date the
  // renewal at all. That is not a PASS with a hole in it and not a FAIL with
  // nothing broken, so it sits alone as a WARNING.
  it("a record that carries no usable renewal timestamp → WARNING, never a green with a gap", async () => {
    const c = await run("ops.cert_freshness", cert({
      renew_age_h: "unknown", renew_at: 0, renew_at_src: "unknown", status: "unknown-time",
    }));
    expect(c.status).toBe("WARNING");
    expect(c.message).toMatch(/all clear, but the record carries no usable timestamp \(source: unknown\)/);
    expect(c.recommendedAction).toContain("last-renew-status.txt");
  });

  // Ordering inside the low-days branch: rows beat the leg's own summary word,
  // because the failure this panel guards is the summary being wrong.
  it("a status word of ok over a 4-day row still FAILs — the panel recomputes from facts", async () => {
    const c = await run("ops.cert_freshness", cert({ status: "ok", "hope.caredeoghar.com_days_left": 4, min_days_left: 4 }));
    expect(c.status).toBe("FAIL");
    expect(c.metadata).toMatchObject({ legStatus: "ok", shortestDaysLeft: 4 });
  });

  // Same ordering the guard and daemon lights use: bad rows outrank a stale
  // record, because "renew now" is the answer to a short life and a dead
  // schedule is only the reason it got short.
  it("a short life outranks a dead schedule, so one fault reads as one line", async () => {
    const c = await run("ops.cert_freshness", cert({ renew_age_h: 900, "hope.caredeoghar.com_days_left": 4, min_days_left: 4 }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toMatch(/under the 21 d bound/);
    expect(c.message).not.toMatch(/last finished/);
  });

  // A record nobody refreshed cannot describe the certificates now, however
  // green it reads inside. UNKNOWN and not FAIL: this leg ticks inside the
  // guard's own cron line, so a stale cert record means the guard light is
  // already red for the same dead crontab entry — two reds would make one
  // fault look like two.
  it("a leg that stopped ticking → UNKNOWN quoting the guard's crontab, not a second red", async () => {
    const c = await run("ops.cert_freshness", cert({ at: SAMPLE_AT - 16 * 60 }));
    expect(c.status).toBe("UNKNOWN");
    expect(c.message).toMatch(/has not written a record in 16 min/);
    expect(c.message).toMatch(/the recovery guard's own crontab entry is the thing that died/);
    expect(c.message).not.toMatch(/OK\(89 d\)/);
  });

  it("the leg's staleness threshold is the guard's, at its boundary: 15 min is current", async () => {
    const c = await run("ops.cert_freshness", cert({ at: SAMPLE_AT - DEFAULT_THRESHOLDS.guardStaleMinutes * 60 }));
    expect(c.status).toBe("PASS");
  });

  it("a record with no scored names splits its wording between no file and an unfinished job", async () => {
    const bare = (status: OpsCertFreshnessState["status"]) => ctx({
      certFreshness: (): OpsCertFreshnessState => ({
        atSeconds: SAMPLE_AT, status, renewAtSeconds: SAMPLE_AT - 19 * 3600,
        renewAtSource: "record", renewAgeHours: 19, names: {}, namesCount: 0, badCount: 0,
      }),
    });
    const never = await run("ops.cert_freshness", bare("no-record"));
    expect(never.status).toBe("FAIL");
    expect(never.message).toMatch(/has never written its verdict file/);

    const half = await run("ops.cert_freshness", bare("no-verdicts"));
    expect(half.message).toMatch(/scores no certificate/);
    expect(half.message).not.toMatch(/has never written/);
  });
});

describe("parseCertFreshnessState — only the leg's own record counts as a measurement", () => {
  it("accepts the file the guard renames into place", () => {
    expect(parseCertFreshnessState(certSample())).toMatchObject({
      atSeconds: SAMPLE_AT,
      status: "ok",
      renewAtSeconds: SAMPLE_AT - 19 * 3600,
      renewAtSource: "record",
      renewAgeHours: 19,
      namesCount: 3,
      badCount: 0,
      names: {
        "hope.caredeoghar.com": { verdict: "OK", daysLeft: 89 },
        "caredeoghar.com": { verdict: "OK", daysLeft: 89 },
      },
    });
  });

  // The apex is a substring of its own subdomains, so a name-based map built by
  // searching would let one row answer for three. A fourth hostname proves the
  // rows are read from the file rather than matched against a list written here.
  it("reads names from the record, so a fourth hostname needs no code change", () => {
    const s = parseCertFreshnessState(certSample({
      names: 4, bad: 0,
      "desk.caredeoghar.com_verdict": "OK", "desk.caredeoghar.com_days_left": 40,
    }));
    expect(Object.keys(s?.names ?? {})).toEqual([
      "hope.caredeoghar.com", "ohif.caredeoghar.com", "caredeoghar.com", "desk.caredeoghar.com",
    ]);
    expect(s?.names["desk.caredeoghar.com"]).toEqual({ verdict: "OK", daysLeft: 40 });
  });

  it("parses the file written when the renewal job has never run", () => {
    const s = parseCertFreshnessState(
      `at=${SAMPLE_AT}\nstatus=no-record\nrecord=/volume1/docker/hope-lan/last-renew-status.txt\n` +
      "renew_at=0\nrenew_at_src=unknown\nrenew_age_h=unknown\nnames=0\nbad=0\nmin_days_left=unknown\n",
    );
    expect(s).toMatchObject({
      status: "no-record", namesCount: 0, badCount: 0,
      renewAtSeconds: null, renewAgeHours: null, renewAtSource: "unknown",
    });
    expect(s?.names).toEqual({});
  });

  // at/status are load-bearing: without them the record cannot be dated or
  // attributed, and the tallies are the only way to tell a complete rename from
  // a truncated one. Each rejection below is the same failure this panel exists
  // to prevent — a confident green over evidence that was never there.
  it("rejects a record that is missing or lies about anything load-bearing", () => {
    for (const bad of [
      "",
      "status=ok\nnames=3\nbad=0",                                                  // undateable
      "at=0\nstatus=ok\nnames=0\nbad=0",                                            // 1970 is not a tick
      "at=abc\nstatus=ok\nnames=0\nbad=0",
      `at=${SAMPLE_AT}\nnames=0\nbad=0`,                                            // no verdict at all
      `at=${SAMPLE_AT}\nstatus=sort-of-ok\nnames=0\nbad=0`,                          // a word this leg never writes
      `at=${SAMPLE_AT}\nstatus=ok\nbad=0\nhope.caredeoghar.com_verdict=OK\nhope.caredeoghar.com_days_left=89`, // names not stated
      `at=${SAMPLE_AT}\nstatus=ok\nnames=2\nbad=0\nhope.caredeoghar.com_verdict=OK\nhope.caredeoghar.com_days_left=89`, // claims 2, names 1
      `at=${SAMPLE_AT}\nstatus=ok\nnames=1\nbad=1\nhope.caredeoghar.com_verdict=OK\nhope.caredeoghar.com_days_left=89`, // calls a healthy row bad
      `at=${SAMPLE_AT}\nstatus=ok\nnames=1\nbad=0\nhope.caredeoghar.com_verdict=OK`, // its days line never made it
      `at=${SAMPLE_AT}\nstatus=ok\nnames=1\nbad=0\nhope.caredeoghar.com_verdict=sort-of-OK\nhope.caredeoghar.com_days_left=89`,
      `at=${SAMPLE_AT}\nstatus=ok\nnames=1\nbad=0\n_verdict=OK\n_days_left=89`,      // a row with no name
      `at=${SAMPLE_AT}\nstatus=ok\nnames=0\nbad=0\nrenew_at_src=maybe`,
    ]) {
      expect(parseCertFreshnessState(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("reads the leg's unknown days as the absence of a measurement, not an expiry", () => {
    const s = parseCertFreshnessState(certSample({
      names: 3, bad: 1, min_days_left: "unknown",
      "hope.caredeoghar.com_verdict": "OK", "hope.caredeoghar.com_days_left": "unknown",
    }));
    expect(s?.names["hope.caredeoghar.com"]).toEqual({ verdict: "OK", daysLeft: null });
    expect(s?.names["caredeoghar.com"].daysLeft).toBe(89);
  });

  it("tolerates a negative life, which is the fact the panel most needs", () => {
    expect(parseCertFreshnessState(certSample({ "hope.caredeoghar.com_days_left": -3, min_days_left: -3 }))
      ?.names["hope.caredeoghar.com"].daysLeft).toBe(-3);
  });

  it("tolerates CRLF, because the record is written by sh and read in a container", () => {
    expect(parseCertFreshnessState(certSample({ status: "low-days" }).replace(/\n/g, "\r\n"))?.status).toBe("low-days");
  });
});

// ── ops.static_addressing ────────────────────────────────────────────────────

/**
 * The exact field set catch_static_pins writes, in its own order. Seven graded
 * pins with three skipped is the live shape of the shipped override file: ten
 * declarations, three of them for one-shot helpers that have no container while
 * the stack sits idle.
 */
function pinSample(over: Record<string, string | number> = {}): string {
  const f: Record<string, string | number> = {
    at: SAMPLE_AT,
    status: "ok",
    file: "/volume1/docker/care-erp-github/care-on-synology1/docker-compose.override.yml",
    project: "care-erp-github",
    containers: 9,
    rows: 7,
    skipped: 3,
    stale: 0,
    missing: 0,
    wrong: 0,
    missing_rows: "",
    wrong_rows: "",
    stale_rows: "",
    ...over,
  };
  return Object.entries(f).map(([k, v]) => `${k}=${v}\n`).join("");
}

describe("ops.static_addressing — are the override file's addresses actually on the containers?", () => {
  const pins = (over: Record<string, string | number> = {}): OpsCtx =>
    ctx({ staticPins: (): OpsStaticPinsState | null => parseStaticPinsState(pinSample(over)) });

  it("no record directory on this host → SKIPPED (a dev box has no compose stack)", async () => {
    const c = await run("ops.static_addressing", ctx({ staticPins: null }));
    expect(c.status).toBe("SKIPPED");
    expect(c.message).toMatch(/this light is for the NAS deploy/);
  });

  // A guard that predates this leg has no pin block, which is a different fact
  // from a stack that is pinned, and the fix is different too (fetch + the
  // symlink, not compose).
  it("mounted but no parsable record → UNKNOWN naming the guard, not the containers", async () => {
    const c = await run("ops.static_addressing", ctx({ staticPins: () => null }));
    expect(c.status).toBe("UNKNOWN");
    expect(c.recommendedAction).toContain("recover-guard.sh");
    expect(c.recommendedAction).toContain("SYMLINK");
    expect(c.message).not.toMatch(/containers?\s+(are|hold)/);
  });

  it("every declared pin present → PASS, quoting the graded set and naming the skipped ones", async () => {
    const c = await run("ops.static_addressing", pins());
    expect(c.status).toBe("PASS");
    expect(c.message).toMatch(/all 7 graded pin\(s\) are present in 9 container\(s\) of project care-erp-github/);
    expect(c.message).toContain("3 declared for one-shot services with no container right now");
    expect(c.metadata).toMatchObject({ legStatus: "ok", graded: 7, skipped: 3, missing: 0, wrong: 0 });
  });

  // The exact shape the NAS produced on the leg's first production tick, before
  // stopped containers were excluded from grading: two patch helpers sitting exited
  // for ten days with no ExtraHosts. That is not the outage this light exists to
  // catch, and a red here would be trained out of the panel within a week.
  it("pins that are absent only from STOPPED helpers → PASS, but the sentence names them", async () => {
    const c = await run("ops.static_addressing", pins({
      containers: 6, skipped: 1, stale: 2, stale_rows: "db-patch-v2/HOST/db,schema-verify/HOST/db",
    }));
    expect(c.status).toBe("PASS");
    expect(c.metadata).toMatchObject({ graded: 7, skipped: 1, stale: 2, missing: 0 });
    expect(c.message).toContain("db-patch-v2/HOST/db, schema-verify/HOST/db");
    expect(c.message).toContain("docker start");
  });

  // Nothing in the PASS sentence should be invented when the file declares no
  // one-shot services at all — the clause is conditional on the count.
  it("leaves the one-shot clause off the message when nothing was skipped", async () => {
    const c = await run("ops.static_addressing", pins({ skipped: 0 }));
    expect(c.status).toBe("PASS");
    expect(c.message).not.toMatch(/one-shot/);
  });

  // This is the state the leg was written for: care-api recreated at 21:19 on
  // 2026-11-29 through a `-f docker-compose.yml` command, which silently stops
  // compose merging the override. The ERP answered 200 across the whole gap and
  // every other light stayed green, so FAIL is the only honest verdict — and the
  // action has to name the plain command form, since re-running the command that
  // caused it is the obvious wrong fix.
  it("the 2026-11-29 shape → FAIL that names each dropped pin and the command form that restores it", async () => {
    const c = await run("ops.static_addressing", pins({
      status: "unpinned", rows: 7, missing: 5,
      missing_rows: "api/HOST/db,api/HOST/redis,web/HOST/db,api/IP/-/192.168.112.5,web/IP/-/192.168.112.4",
    }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toContain("5 of 7 pin(s)");
    expect(c.message).toContain("api/HOST/db");
    expect(c.message).toContain("Docker's embedded DNS");
    expect(c.message).toMatch(/The ERP looks normal right now; that is the trap/);
    expect(c.recommendedAction).toContain("docker compose -p care-erp-github up -d --no-deps api web");
    expect(c.recommendedAction).toMatch(/no -f argument/);
    expect(c.recommendedAction).toContain("care-deploy.lock");
  });

  it("a pin that exists with a different address → FAIL, because a wrong name is as dead as no name", async () => {
    const c = await run("ops.static_addressing", pins({
      status: "wrong-address", wrong: 1, wrong_rows: "api/HOST/db",
    }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toContain("1 pin(s) are present in the containers but carry a different address");
    expect(c.message).toContain("api/HOST/db");
    expect(c.recommendedAction).toMatch(/which side is authoritative/);
  });

  // The override file is tracked, so an absent copy is a repairable fact about the
  // checkout rather than the running stack — and it means nothing on the box
  // declares the addresses at all, which is worse than a stale declaration.
  it("no override file at all → FAIL with the checkout that restores it", async () => {
    const c = await run("ops.static_addressing", pins({
      status: "no-file", rows: 0, skipped: 0, containers: 9,
    }));
    expect(c.status).toBe("FAIL");
    expect(c.message).toMatch(/is not at .* at all/);
    expect(c.recommendedAction).toContain("git checkout -- docker-compose.override.yml");
  });

  // ── instrument faults: each of these means the leg compared nothing, and a red
  //    for a fault the clinic cannot act on would train the desk to ignore the
  //    light that fires when the pins are genuinely gone.
  it("a daemon that answered nothing → UNKNOWN saying it compared nothing", async () => {
    const c = await run("ops.static_addressing", pins({ status: "docker-unavailable", containers: 0, rows: 0, skipped: 0 }));
    expect(c.status).toBe("UNKNOWN");
    expect(c.message).toMatch(/compared nothing/);
    expect(c.recommendedAction).toContain("--filter label=com.docker.compose.project=care-erp-github");
  });

  it("an override file the parser read no pins out of → UNKNOWN, never a clean pass", async () => {
    const c = await run("ops.static_addressing", pins({ status: "no-expectations", rows: 0, skipped: 0 }));
    expect(c.status).toBe("UNKNOWN");
    expect(c.message).toMatch(/refuses to read an empty expectation list as a healthy stack/);
    expect(c.recommendedAction).toContain("flow-style");
  });

  it("a stack with none of the declared services running → UNKNOWN, not ok", async () => {
    const c = await run("ops.static_addressing", pins({ status: "no-running-pins", rows: 0, skipped: 10, containers: 2 }));
    expect(c.status).toBe("UNKNOWN");
    expect(c.message).toMatch(/nothing to grade/);
  });

  it("a record the leg stopped writing is the guard's failure, not the stack's", async () => {
    const c = await run("ops.static_addressing", pins({ at: SAMPLE_AT - 16 * 3600 }));
    expect(c.status).toBe("UNKNOWN");
    expect(c.message).toMatch(/has not written a record in 16h/);
    expect(c.recommendedAction).toContain("/etc/crontab");
  });

  // One dead crontab line must not light up two reds, and a stale pin sample
  // cannot prove the containers are wrong right now — so the guard's own staleness
  // outranks the status word stored inside the record.
  it("staleness outranks the verdict: an old unpinned record is UNKNOWN, not FAIL", async () => {
    const stale = await run("ops.static_addressing", pins({
      at: SAMPLE_AT - (DEFAULT_THRESHOLDS.guardStaleMinutes + 1) * 60,
      status: "unpinned", missing: 5, missing_rows: "api/HOST/db,api/HOST/redis,web/HOST/db,api/IP/-/1,web/IP/-/2",
    }));
    expect(stale.status).toBe("UNKNOWN");
    expect(stale.message).not.toMatch(/embedded DNS — which dockerd serves/);

    // Exactly at the bound the record is still the guard's own current tick.
    const at = await run("ops.static_addressing", pins({
      at: SAMPLE_AT - DEFAULT_THRESHOLDS.guardStaleMinutes * 60,
    }));
    expect(at.status).toBe("PASS");
  });

  it("refuses a record whose counts disagree with its lists, so the light cannot hide pins", async () => {
    const c = await run("ops.static_addressing", ctx({
      staticPins: (): OpsStaticPinsState | null => parseStaticPinsState(pinSample({ missing: 5, missing_rows: "api/HOST/db" })),
    }));
    expect(c.status).toBe("UNKNOWN");
  });
});

describe("parseStaticPinsState — only the leg's own record counts as a comparison", () => {
  it("reads the live record shape into fields the light can grade", () => {
    const s = parseStaticPinsState(pinSample({
      status: "unpinned", missing: 2, missing_rows: "api/HOST/db,web/HOST/db",
    }));
    expect(s).toMatchObject({
      atSeconds: SAMPLE_AT,
      status: "unpinned",
      project: "care-erp-github",
      containers: 9,
      rows: 7,
      skipped: 3,
      missing: 2,
      wrong: 0,
    });
    expect(s?.missingRows).toEqual(["api/HOST/db", "web/HOST/db"]);
    expect(s?.wrongRows).toEqual([]);
  });

  it("accepts every status word the leg writes, and rejects the ones it does not", () => {
    for (const st of ["ok", "unpinned", "wrong-address", "no-file", "no-expectations",
      "no-running-pins", "docker-unavailable", "no-tally"]) {
      expect(parseStaticPinsState(pinSample({ status: st })), st).not.toBeNull();
    }
    expect(parseStaticPinsState(pinSample({ status: "fine" }))).toBeNull();
    expect(parseStaticPinsState(pinSample({ status: "OK" }))).toBeNull();
  });

  it("refuses a record it cannot cross-check", () => {
    for (const bad of [
      "",
      "at=0\nstatus=ok\ncontainers=9\nrows=7\nskipped=3\nmissing=0\nwrong=0",       // 1970 is not a tick
      `at=${SAMPLE_AT}\ncontainers=9\nrows=7\nskipped=3\nmissing=0\nwrong=0`,        // no verdict at all
      `at=${SAMPLE_AT}\nstatus=ok\nrows=7\nskipped=3\nmissing=0\nwrong=0`,           // no denominator
      `at=${SAMPLE_AT}\nstatus=ok\ncontainers=x\nrows=7\nskipped=3\nmissing=0\nwrong=0`,
      `at=${SAMPLE_AT}\nstatus=ok\ncontainers=9\nrows=-1\nskipped=3\nmissing=0\nwrong=0`,
      `at=${SAMPLE_AT}\nstatus=ok\ncontainers=9\nrows=7\nskipped=3\nmissing=5\nwrong=0\nmissing_rows=api/HOST/db`,
      `at=${SAMPLE_AT}\nstatus=ok\ncontainers=9\nrows=7\nskipped=3\nmissing=0\nwrong=2\nwrong_rows=api/IP/-/192.168.112.5`,
    ]) {
      expect(parseStaticPinsState(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("treats an empty list field as the zero it is paired with", () => {
    const s = parseStaticPinsState(pinSample());
    expect(s?.missing).toBe(0);
    expect(s?.missingRows).toEqual([]);
  });

  // The leg ships by cron symlink and this parser by container rebuild, so for one
  // deploy window the box writes a record with no `stale` key. It is the only field
  // allowed to be absent: the previous leg counted stopped helpers into `missing`,
  // and a light that answered UNKNOWN for a file it can otherwise read in full would
  // be a red caused by deploy order rather than by anything on the stack.
  it("reads a record written by a leg that has no stale field", () => {
    const old = pinSample().split("\n").filter((l) => !/^stale(_rows)?=/.test(l)).join("\n");
    const s = parseStaticPinsState(old);
    expect(s).not.toBeNull();
    expect(s?.stale).toBe(0);
    expect(s?.staleRows).toEqual([]);
  });

  it("refuses a stale count that disagrees with its own list", () => {
    expect(parseStaticPinsState(pinSample({ stale: 2, stale_rows: "db-patch-v2/HOST/db" }))).toBeNull();
    expect(parseStaticPinsState(pinSample({ stale: "x" }))).toBeNull();
    const s = parseStaticPinsState(pinSample({
      stale: 2, stale_rows: "db-patch-v2/HOST/db,schema-verify/HOST/db",
    }));
    expect(s?.staleRows).toEqual(["db-patch-v2/HOST/db", "schema-verify/HOST/db"]);
  });

  it("tolerates CRLF, because the record is written by sh and read in a container", () => {
    expect(parseStaticPinsState(pinSample({ status: "unpinned" }).replace(/\n/g, "\r\n"))?.status).toBe("unpinned");
  });
});
