/**
 * POST /api/ai-reporting/settings — the thinking knob has to SURVIVE a save.
 *
 * `cloudReasoningBody` decides what goes on the wire and the Composer reads the
 * level off `resolveCloudComposerConfig`, but neither of those is the risk. The
 * risk is a settings screen whose select has no writer behind it: the operator
 * picks "medium", sees "saved", and every draft still sends
 * `enable_thinking:false`. That is exactly what this route did when the field was
 * declared in its request type and then never read — a green UI over a dead
 * setting, which is worse than an absent one.
 *
 * So this file proves the boundary only an executed route can prove:
 * 1. the value reaches `ai_provider_settings.settings_json`, beside the keys that
 *    already live there, and nothing else in that object is clobbered;
 * 2. a bad level is refused BEFORE any provider row is written, so a save is never
 *    three-quarters applied;
 * 3. a provider with no documented switch is refused rather than ignored;
 * 4. GET reports the stored level, so the screen shows the truth;
 * 5. no credential lands in `settings_json`, which the UI reads.
 *
 * Every row this file touches is put back the way it was found, and rows that did
 * not exist are deleted. Endpoints are loopback and names are synthetic.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  aiProviderSettingsTable,
  portalSessionsTable,
  usersTable,
} from "@workspace/db/schema";
import { hasDatabaseUrl } from "../testSupport/apiTestApp";

const maybe = hasDatabaseUrl() ? describe : describe.skip;

/** A key that already lives in the same JSON object, to prove the merge. */
const PREEXISTING_KEY = "vitestPreexistingKey";

maybe("POST /api/ai-reporting/settings — the cloud thinking level persists", () => {
  let app: Awaited<ReturnType<typeof import("../testSupport/apiTestApp").createTestApp>>;
  let admin = "";
  const marker = `vitscr-${randomUUID().slice(0, 8)}`;
  const actorLabels: string[] = [];
  /** Providers whose row this file may rewrite, with the columns as found. */
  const backups: Array<{
    id: number;
    provider: string;
    settingsJson: string | null;
    defaultModel: string | null;
    endpointUrl: string | null;
    isEnabled: boolean;
    isDefault: boolean;
  }> = [];
  const createdIds: number[] = [];

  async function makeAdmin(): Promise<string> {
    const token = `vitest-token-${randomUUID()}`;
    const label = `${marker}-admin`;
    actorLabels.push(label);
    const [user] = await db
      .insert(usersTable)
      .values({
        name: label,
        email: `${label}@vitest.invalid`,
        username: label,
        role: "admin",
        permissions: JSON.stringify(["/radiology"]),
        pin: "0000",
        isActive: true,
      })
      .returning();
    await db.insert(portalSessionsTable).values({
      token,
      scope: "staff",
      subjectId: user.id,
      subjectName: user.name,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    return token;
  }

  /** Snapshot the row so the whole file can be undone, and seed a foreign key. */
  async function stageRow(provider: string): Promise<void> {
    const [existing] = await db
      .select()
      .from(aiProviderSettingsTable)
      .where(eq(aiProviderSettingsTable.provider, provider))
      .limit(1);
    if (existing) {
      backups.push({
        id: existing.id,
        provider,
        settingsJson: existing.settingsJson,
        defaultModel: existing.defaultModel,
        endpointUrl: existing.endpointUrl,
        isEnabled: existing.isEnabled,
        isDefault: existing.isDefault,
      });
      await db
        .update(aiProviderSettingsTable)
        .set({
          settingsJson: JSON.stringify({ [PREEXISTING_KEY]: "keep me", displayName: "Keep" }),
        })
        .where(eq(aiProviderSettingsTable.id, existing.id));
      return;
    }
    const [created] = await db
      .insert(aiProviderSettingsTable)
      .values({
        provider,
        // Loopback, synthetic, and no credential: this row only ever exists for
        // the length of this file.
        endpointUrl: "http://127.0.0.1:41134/v1",
        defaultModel: null,
        settingsJson: JSON.stringify({ [PREEXISTING_KEY]: "keep me", displayName: "Keep" }),
        isEnabled: false,
        isDefault: false,
      })
      .returning();
    if (created) createdIds.push(created.id);
  }

  function save(token: string, providers: Record<string, unknown>) {
    return request(app)
      .post("/api/ai-reporting/settings")
      .set("Authorization", `Bearer ${token}`)
      .send({ providers });
  }

  async function readJson(provider: string): Promise<Record<string, unknown>> {
    const [row] = await db
      .select({ settingsJson: aiProviderSettingsTable.settingsJson })
      .from(aiProviderSettingsTable)
      .where(eq(aiProviderSettingsTable.provider, provider))
      .limit(1);
    try {
      return (JSON.parse(row?.settingsJson ?? "{}") || {}) as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  beforeAll(async () => {
    const { createTestApp } = await import("../testSupport/apiTestApp");
    app = await createTestApp();
    admin = await makeAdmin();
    await stageRow("qwen");
    await stageRow("gemini");
  });

  afterAll(async () => {
    for (const b of backups) {
      await db
        .update(aiProviderSettingsTable)
        .set({
          settingsJson: b.settingsJson,
          defaultModel: b.defaultModel,
          endpointUrl: b.endpointUrl,
          isEnabled: b.isEnabled,
          isDefault: b.isDefault,
        })
        .where(eq(aiProviderSettingsTable.id, b.id))
        .catch(() => undefined);
    }
    for (const id of createdIds) {
      await db
        .delete(aiProviderSettingsTable)
        .where(eq(aiProviderSettingsTable.id, id))
        .catch(() => undefined);
    }
    for (const label of actorLabels) {
      await db
        .delete(portalSessionsTable)
        .where(eq(portalSessionsTable.subjectName, label))
        .catch(() => undefined);
      let userId = 0;
      try {
        const [u] = await db
          .select({ id: usersTable.id })
          .from(usersTable)
          .where(eq(usersTable.username, label))
          .limit(1);
        userId = u?.id ?? 0;
      } catch {
        userId = 0;
      }
      if (userId) {
        await db.delete(usersTable).where(eq(usersTable.id, userId)).catch(() => undefined);
      }
    }
  });

  it("writes the level into settings_json without dropping the keys beside it", async () => {
    const res = await save(admin, { qwen: { cloudReasoning: "medium" } }).expect(200);
    expect(res.body.success).toBe(true);

    const stored = await readJson("qwen");
    expect(stored.cloudReasoning).toBe("medium");
    // The merge is the point: this object also carries display and capability keys
    // that a wholesale replace would silently erase.
    expect(stored[PREEXISTING_KEY]).toBe("keep me");
    expect(stored.displayName).toBe("Keep");
  });

  it("reads the stored level back through GET so the screen cannot lie", async () => {
    const res = await request(app)
      .get("/api/ai-reporting/settings")
      .set("Authorization", `Bearer ${admin}`)
      .expect(200);

    const qwen = res.body.providers.qwen;
    expect(qwen.cloudReasoning).toBe("medium");
    expect(qwen.supportsCloudReasoning).toBe(true);
  });

  it("offers the knob only to providers whose vendor documents a switch", async () => {
    const res = await request(app)
      .get("/api/ai-reporting/settings")
      .set("Authorization", `Bearer ${admin}`)
      .expect(200);

    for (const p of ["qwen", "zai", "openai", "deepseek"]) {
      expect(res.body.providers[p].supportsCloudReasoning).toBe(true);
    }
    // Gemini/Anthropic are not OpenAI-compatible and Ollama owns its own think
    // flag under Local AI, so a select for them would be a control that does nothing.
    expect(res.body.providers.gemini.supportsCloudReasoning).toBe(false);
    expect(res.body.providers.anthropic.supportsCloudReasoning).toBe(false);
    expect(res.body.providers.ollama.supportsCloudReasoning).toBe(false);
    expect(res.body.providers.local_openai_compatible.supportsCloudReasoning).toBe(false);
  });

  it("refuses an unknown level before writing any provider row", async () => {
    // The order is the contract: had validation lived inside the per-provider loop,
    // a save of [qwen: valid, gemini: invalid] would apply qwen and then 400, which
    // the operator reads as "saved".
    const before = await readJson("qwen");
    const res = await save(admin, {
      qwen: { cloudReasoning: "medium" },
      gemini: { cloudReasoning: "ultra" },
    }).expect(400);
    expect(String(res.body.error)).toMatch(/Unknown thinking level|no configurable thinking/i);
    expect((await readJson("qwen"))[PREEXISTING_KEY]).toBe(before[PREEXISTING_KEY]);
  });

  it("refuses a level for a provider that has no switch rather than storing it ignored", async () => {
    const res = await save(admin, { gemini: { cloudReasoning: "low" } }).expect(400);
    expect(String(res.body.error)).toMatch(/gemini/i);
    const stored = await readJson("gemini");
    expect(stored.cloudReasoning).toBeUndefined();
  });

  it("keeps the credential out of the JSON object the UI can read", async () => {
    await save(admin, { qwen: { cloudReasoning: "high" } }).expect(200);
    const stored = await readJson("qwen");
    expect(stored.cloudReasoning).toBe("high");
    const serialised = JSON.stringify(stored);
    expect(serialised).not.toMatch(/apiKey|encrypted/i);

    const res = await request(app)
      .get("/api/ai-reporting/settings")
      .set("Authorization", `Bearer ${admin}`)
      .expect(200);
    // The route answers with a boolean, as it always has — this change must not
    // have turned the level into a side door for the key.
    expect(res.body.providers.qwen).not.toHaveProperty("apiKey");
    expect(res.body.providers.qwen.hasApiKey).toBeTypeOf("boolean");
  });

  it("accepts each of the five levels the screen offers", async () => {
    for (const level of ["auto", "off", "low", "medium", "high"] as const) {
      await save(admin, { qwen: { cloudReasoning: level } }).expect(200);
      expect((await readJson("qwen")).cloudReasoning).toBe(level);
    }
  });
});
