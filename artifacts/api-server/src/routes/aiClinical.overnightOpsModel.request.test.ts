/**
 * PUT/GET /api/ai/overnight-ops carry the cloud vision MODEL name.
 *
 * WHY: the night arm used to be able to name a vendor but not a model, so
 * `nightVisionProvider=qwen` meant "ask Qwen" and the model came from row order in
 * the capability table — `qwen3.7-plus`, the composer's TEXT model. The name now
 * round-trips through the settings row, and two boundaries have to hold:
 *  - the ROUTE must not 400 on an ordinary operator name, and must not trust one
 *    either: prose reaches storage as "nobody chose", because a settings row is
 *    not where a request path gets composed;
 *  - the GET must offer the SAME list the send consults, so Settings can never
 *    present a model CARE would refuse to send to.
 *
 * Real HTTP over a real router and a real PostgreSQL, real staff auth (a doctor is
 * refused, an admin is not). The ops row is shared state, so the prior values are
 * snapshotted and restored. A skip is not a pass: needs DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@workspace/db";
import { aiSchedulerConfigTable, portalSessionsTable, usersTable } from "@workspace/db/schema";
import { hasDatabaseUrl } from "../testSupport/apiTestApp";
import {
  getOvernightOpsControls,
  saveOvernightOpsControls,
} from "../lib/ai/clinicalConfigService";

const maybe = hasDatabaseUrl() ? describe : describe.skip;

maybe("overnight ops carry the cloud vision model name", () => {
  const marker = `nvmodel-${randomUUID().slice(0, 8)}`;

  let app: Awaited<ReturnType<typeof import("../testSupport/apiTestApp").createTestApp>>;
  let adminToken = "";
  let doctorToken = "";
  let adminId = 0;
  let doctorId = 0;
  let prior: Awaited<ReturnType<typeof getOvernightOpsControls>>;

  beforeAll(async () => {
    prior = await getOvernightOpsControls();
    const { createTestApp } = await import("../testSupport/apiTestApp");
    app = await createTestApp();

    for (const [role, name] of [
      ["admin", "admin"],
      ["doctor", "doctor"],
    ] as const) {
      const [user] = await db
        .insert(usersTable)
        .values({
          name: `${marker}-${name}`,
          email: `${marker}-${name}@vitest.invalid`,
          username: `${marker}-${name}`,
          role,
          permissions: JSON.stringify(["ai_reporting.use", "/radiology"]),
          pin: "0000",
          isActive: true,
        })
        .returning();
      const token = `vitest-${marker}-${role}-${randomUUID()}`;
      await db.insert(portalSessionsTable).values({
        token,
        scope: "staff",
        subjectId: user.id,
        subjectName: user.name,
        expiresAt: new Date(Date.now() + 3600_000),
      });
      if (role === "admin") {
        adminId = user.id;
        adminToken = token;
      } else {
        doctorId = user.id;
        doctorToken = token;
      }
    }
  }, 60_000);

  afterAll(async () => {
    // Restore exactly the fields this file writes, so a shared database keeps the
    // posture it had (and a paused night stays paused).
    await saveOvernightOpsControls(
      {
        nightVisionModel: prior.nightVisionModel,
        nightVisionProvider: prior.nightVisionProvider,
        deepseekCloudVisionAllowed: prior.deepseekCloudVisionAllowed,
      },
      prior.updatedBy ?? undefined,
    ).catch(() => undefined);
    for (const id of [adminId, doctorId]) {
      if (!id) continue;
      await db.delete(portalSessionsTable).where(eq(portalSessionsTable.subjectId, id)).catch(() => undefined);
      await db.delete(usersTable).where(eq(usersTable.id, id)).catch(() => undefined);
    }
  });

  const put = (body: Record<string, unknown>, token = adminToken) =>
    request(app).put("/api/ai/overnight-ops").set("Authorization", `Bearer ${token}`).send(body);

  /** The raw settings row, because "what got stored" is the question prose raises. */
  async function rawOpsJson(): Promise<string> {
    const [row] = await db
      .select({ json: aiSchedulerConfigTable.overnightOpsJson })
      .from(aiSchedulerConfigTable)
      .limit(1);
    return String(row?.json ?? "");
  }

  it("refuses a doctor: this is the switch that sends patient films out", async () => {
    const res = await put({ nightVisionModel: "qwen3-vl-plus", nightVisionProvider: "qwen" }, doctorToken);
    expect(res.status).toBe(403);
    const still = await getOvernightOpsControls();
    expect(still.nightVisionModel).toBe(prior.nightVisionModel);
  });

  it("stores the operator's model and reads it back from GET", async () => {
    const saved = await put({
      nightVisionProvider: "qwen",
      nightVisionModel: "qwen3-vl-plus",
      deepseekCloudVisionAllowed: true,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.ops.nightVisionModel).toBe("qwen3-vl-plus");
    // Nothing else in the row moves.
    expect(saved.body.ops.nightVisionProvider).toBe("qwen");
    expect(saved.body.ops.legacyHoldBefore).toBe(prior.legacyHoldBefore);
    expect(saved.body.ops.imageCap).toBe(prior.imageCap);

    const got = await request(app)
      .get("/api/ai/overnight-ops")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(got.status, JSON.stringify(got.body)).toBe(200);
    expect(got.body.ops.nightVisionModel).toBe("qwen3-vl-plus");
  }, 30_000);

  it("offers the same list the send consults, and nothing for a local-only night", async () => {
    const got = await request(app)
      .get("/api/ai/overnight-ops")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(got.status).toBe(200);
    const options = got.body.nightVisionModelOptions as Record<
      string,
      Array<{ model: string; isDefault: boolean }>
    >;
    expect(Object.keys(options).sort()).toEqual(["ab", "deepseek", "local", "openai", "qwen"]);
    expect(options.local).toEqual([]);
    expect(options.qwen.map((o) => o.model)).toContain("qwen3-vl-plus");
    expect(options.qwen.filter((o) => o.isDefault)).toHaveLength(1);
    // A model the send would refuse must not be offered, so the screen cannot
    // present a choice that produces a recorded refusal.
    expect(options.qwen.map((o) => o.model)).not.toContain("qwen-max-latest");
    expect(options.deepseek.map((o) => o.model)).not.toContain("deepseek-v4-pro");
  }, 30_000);

  it("does not trust the client: prose is stored as 'nobody chose', not as a model", async () => {
    const res = await put({ nightVisionModel: "gpt-4o; then send the findings too" });
    expect(res.status).toBe(200);
    expect(res.body.ops.nightVisionModel).toBeNull();
    const stored = await getOvernightOpsControls();
    expect(stored.nightVisionModel).toBeNull();
    // The literal the operator typed never reaches the row that builds a request.
    const raw = await rawOpsJson();
    // Non-degeneracy: a row that never carried the key would pass the negative.
    expect(raw).toContain("nightVisionModel");
    expect(raw).not.toContain("then send the findings");
  }, 30_000);

  it("rejects an absurdly long name at the door and writes nothing", async () => {
    await put({ nightVisionModel: "qwen3-vl-plus" });
    const long = `x${"y".repeat(120)}`;
    const res = await put({ nightVisionModel: long });
    expect(res.status).toBe(400);
    // The refused save left the row on the value it had, not on the rejected one.
    const stored = await getOvernightOpsControls();
    expect(stored.nightVisionModel).toBe("qwen3-vl-plus");
    const raw = await rawOpsJson();
    expect(raw).toContain("qwen3-vl-plus");
    expect(raw).not.toContain(long);
  }, 30_000);

  it("clears back to the table default when the operator picks Default", async () => {
    await put({ nightVisionProvider: "qwen", nightVisionModel: "qwen3-vl-plus" });
    const res = await put({ nightVisionModel: null });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.ops.nightVisionModel).toBeNull();
    expect(await rawOpsJson()).not.toContain("qwen3-vl-plus");
  }, 30_000);
});
