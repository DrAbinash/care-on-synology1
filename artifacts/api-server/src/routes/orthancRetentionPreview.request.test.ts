/**
 * The admin-only "what would arming delete" endpoint, at request level.
 *
 * Four things are pinned here, and the last one is the reason the file exists:
 * a preview whose own code path could delete is not a preview. The Orthanc stub
 * below records every call the sweep makes, and the assertions require all of
 * them to be GETs, so a future change that reaches for DELETE fails here rather
 * than in the archive — which has no backup.
 *
 * The rest is the authorization shape that was already burned once on this
 * router (see radiologyNamespaceAuth.request.test.ts): requireAdminRole is
 * attached per route, so this endpoint is admin-only while the rest of
 * /api/radiology/* stays reachable, and the refusal happens before any Orthanc
 * traffic.
 *
 * Skipped without DATABASE_URL; in CI it runs against the postgres:16 service.
 */
import { afterEach, afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  pacsSettingsTable,
  portalSessionsTable,
  usersTable,
} from "@workspace/db/schema";
import { createTestApp, hasDatabaseUrl } from "../testSupport/apiTestApp";

const dbReady = hasDatabaseUrl();
const maybe = dbReady ? describe : describe.skip;

const URL = "/api/radiology/orthanc/retention-preview";
const ADMIN_GATE_BODY = "Admin access required";
const KEYS = [
  "orthanc_auto_retention_enabled",
  "orthanc_retention_keep_studies",
  "orthanc_retention_cleanup_trigger",
  "orthanc_retention_preview_only",
];

const marker = `rprev-${randomUUID().slice(0, 8)}`;
const adminToken = `vitest-rprev-adm-${randomUUID()}`;
const radiologistToken = `vitest-rprev-rad-${randomUUID()}`;
const STUB_BASE = "http://orthanc.stub.test:8042";

// Five studies arriving a day apart. keep=2 of a 5-study store is the shape the
// panel has to describe: three named losses, not a vague "it will tidy up".
const ARRIVALS: Record<string, string> = {
  "st-1": "20260101T090000",
  "st-2": "20260102T090000",
  "st-3": "20260103T090000",
  "st-4": "20260104T090000",
  "st-5": "20260105T090000",
};

let app: Express;
let adminId = 0;
let radiologistId = 0;
const savedEnv: Record<string, string | undefined> = {};

async function putSetting(key: string, value: string): Promise<void> {
  await db.delete(pacsSettingsTable).where(eq(pacsSettingsTable.key, key));
  await db.insert(pacsSettingsTable).values({ key, value, category: "orthanc", isSecret: false });
}

async function clearSettings(): Promise<void> {
  await db.delete(pacsSettingsTable).where(inArray(pacsSettingsTable.key, KEYS));
}

async function readSetting(key: string): Promise<string | null> {
  const rows = await db
    .select({ value: pacsSettingsTable.value })
    .from(pacsSettingsTable)
    .where(and(eq(pacsSettingsTable.key, key), eq(pacsSettingsTable.category, "orthanc")));
  return rows.length ? rows[0].value : null;
}

/** Orthanc double: answers /studies and /studies/{id}, and remembers the verb. */
function stubOrthanc() {
  return vi.fn(async (input: unknown, init?: { method?: string }) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "");
    const method = init?.method ?? "GET";
    if (path === "/studies") {
      return { ok: true, status: 200, json: async () => Object.keys(ARRIVALS) };
    }
    const id = path.replace("/studies/", "");
    if (ARRIVALS[id]) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          LastUpdate: ARRIVALS[id],
          MainDicomTags: { StudyInstanceUID: `1.2.826.0.stub.${id}` },
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });
}

maybe("POST /api/radiology/orthanc/retention-preview", () => {
  beforeAll(async () => {
    savedEnv.ORTHANC_INTERNAL_URL = process.env.ORTHANC_INTERNAL_URL;
    savedEnv.ORTHANC_URL = process.env.ORTHANC_URL;
    process.env.ORTHANC_INTERNAL_URL = STUB_BASE;
    delete process.env.ORTHANC_URL;

    app = await createTestApp();
    const [adm] = await db
      .insert(usersTable)
      .values({
        name: `Admin Rprev ${marker}`,
        email: `rprev-adm-${marker}@vitest.invalid`,
        username: `rprev-adm-${marker}`,
        role: "admin",
        permissions: JSON.stringify([]),
        pin: "0000",
        isActive: true,
      })
      .returning();
    adminId = adm.id;
    const [rad] = await db
      .insert(usersTable)
      .values({
        name: `Dr. Rprev ${marker}`,
        email: `rprev-rad-${marker}@vitest.invalid`,
        username: `rprev-rad-${marker}`,
        role: "radiologist",
        permissions: JSON.stringify(["/radiology"]),
        pin: "0000",
        isActive: true,
      })
      .returning();
    radiologistId = rad.id;
    await db.insert(portalSessionsTable).values([
      { token: adminToken, scope: "staff", subjectId: adminId, subjectName: `Admin Rprev ${marker}`, expiresAt: new Date(Date.now() + 3_600_000) },
      { token: radiologistToken, scope: "staff", subjectId: radiologistId, subjectName: `Dr. Rprev ${marker}`, expiresAt: new Date(Date.now() + 3_600_000) },
    ]);
  }, 60_000);

  afterAll(async () => {
    await clearSettings().catch(() => {});
    await db.delete(portalSessionsTable).where(inArray(portalSessionsTable.token, [adminToken, radiologistToken])).catch(() => {});
    await db.delete(usersTable).where(inArray(usersTable.id, [adminId, radiologistId])).catch(() => {});
    process.env.ORTHANC_INTERNAL_URL = savedEnv.ORTHANC_INTERNAL_URL;
    process.env.ORTHANC_URL = savedEnv.ORTHANC_URL;
  }, 60_000);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("refuses a non-admin, and only a non-admin", async () => {
    const res = await request(app).post(URL).set({ Authorization: `Bearer ${radiologistToken}` }).send({});
    expect(res.status, res.text).toBe(403);
    expect(res.body?.error).toBe(ADMIN_GATE_BODY);
  });

  it("refuses an unauthenticated caller", async () => {
    const res = await request(app).post(URL).send({});
    expect(res.status).toBe(401);
  });

  it("refuses to sweep when there is no usable pair, without touching Orthanc", async () => {
    // Nothing saved, nothing supplied. If this fell through to the sweep it would
    // preview against an arbitrary default instead of saying it has no policy.
    await clearSettings();
    const fetchStub = stubOrthanc();
    vi.stubGlobal("fetch", fetchStub);

    const res = await request(app).post(URL).set({ Authorization: `Bearer ${adminToken}` }).send({});
    expect(res.status, res.text).toBe(400);
    expect(String(res.body?.error)).toMatch(/trigger above keep/);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("previews the saved numbers over a GET-only sweep", async () => {
    await putSetting("orthanc_retention_keep_studies", "2");
    await putSetting("orthanc_retention_cleanup_trigger", "3");
    await putSetting("orthanc_auto_retention_enabled", "false");
    const fetchStub = stubOrthanc();
    vi.stubGlobal("fetch", fetchStub);

    const before = await readSetting("orthanc_retention_keep_studies");
    const res = await request(app).post(URL).set({ Authorization: `Bearer ${adminToken}` }).send({});
    expect(res.status, res.text).toBe(200);

    expect(res.body.numberSource).toBe("pacs_settings");
    expect(res.body.plan.count).toBe(5);
    expect(res.body.plan.armed).toBe(true);
    expect(res.body.plan.needToDelete).toBe(3);
    expect(res.body.plan.victimsTotal).toBe(3);
    expect(res.body.plan.wouldRemain).toBe(2);
    expect(res.body.plan.victimsSample.map((v: { studyId: string }) => v.studyId))
      .toEqual(["st-1", "st-2", "st-3"]);
    // The line arming draws: everything that arrived before this instant goes.
    expect(res.body.plan.arrivalCut).toBe(new Date(2026, 0, 3, 9, 0, 0, 0).toISOString());
    expect(res.body.skipped).toBe(0);
    expect(res.body.partial).toBe(false);

    // The switch state is reported, and an unarmed store cannot be armed by a
    // preview: no row was written here.
    expect(res.body.policy.enabled).toBe(false);
    expect(res.body.policy.dryRun).toBe(true);
    expect(await readSetting("orthanc_retention_keep_studies")).toBe(before);
    expect(await readSetting("orthanc_auto_retention_enabled")).toBe("false");

    const methods = fetchStub.mock.calls.map((c) => c[1]?.method ?? "GET");
    const paths = fetchStub.mock.calls.map((c) => String(c[0]).replace(/^https?:\/\/[^/]+/, ""));
    expect([...new Set(methods)]).toEqual(["GET"]);
    expect(paths).toContain("/studies");
    expect(paths.filter((p) => p.startsWith("/studies/"))).toHaveLength(5);
    // Reads every study exactly once — no N+1 re-scan of the whole list.
    expect(paths.filter((p) => p === "/studies")).toHaveLength(1);
  });

  it("lets an unsaved pair be previewed and labels where the numbers came from", async () => {
    // The point of the override: see the blast radius of keep=4 before saving it.
    // It cannot arm anything, because the sidecar reads pacs_settings, not this
    // request — which is what the saved-row assertions above also prove.
    await putSetting("orthanc_retention_keep_studies", "2");
    await putSetting("orthanc_retention_cleanup_trigger", "3");
    vi.stubGlobal("fetch", stubOrthanc());

    const res = await request(app).post(URL).set({ Authorization: `Bearer ${adminToken}` }).send({
      keepStudies: 3,
      cleanupTrigger: 4,
    });
    expect(res.status, res.text).toBe(200);
    expect(res.body.numberSource).toBe("request");
    expect(res.body.keep).toBe(3);
    expect(res.body.plan.armed).toBe(true);
    expect(res.body.plan.needToDelete).toBe(2);
    expect(res.body.plan.victimsTotal).toBe(2);
    expect(res.body.numbersFromStore).toEqual({ keepStudies: "2", cleanupTrigger: "3" });
    expect(await readSetting("orthanc_retention_keep_studies")).toBe("2");
  });

  it("says so when the policy is armed but preview-only is still holding it back", async () => {
    await putSetting("orthanc_retention_keep_studies", "2");
    await putSetting("orthanc_retention_cleanup_trigger", "3");
    await putSetting("orthanc_auto_retention_enabled", "true");
    vi.stubGlobal("fetch", stubOrthanc());

    const res = await request(app).post(URL).set({ Authorization: `Bearer ${adminToken}` }).send({});
    expect(res.status, res.text).toBe(200);
    expect(res.body.policy).toEqual({ enabled: true, dryRun: true, policyConfigured: true });
    expect(res.body.caveats.join(" ")).toMatch(/armed but preview-only/);
  });

  it("reports an Orthanc failure rather than a reassuring empty plan", async () => {
    // "0 studies, nothing to delete" is the one answer that must never be a lie
    // about an unreachable archive.
    await putSetting("orthanc_retention_keep_studies", "2");
    await putSetting("orthanc_retention_cleanup_trigger", "3");
    process.env.ORTHANC_INTERNAL_URL = "http://127.0.0.1:1";
    try {
      const res = await request(app).post(URL).set({ Authorization: `Bearer ${adminToken}` }).send({});
      expect(res.status, res.text).toBe(502);
      expect(String(res.body?.error)).toMatch(/Orthanc preview failed/);
      expect(res.body.count).toBeUndefined();
    } finally {
      process.env.ORTHANC_INTERNAL_URL = STUB_BASE;
    }
  });
});
