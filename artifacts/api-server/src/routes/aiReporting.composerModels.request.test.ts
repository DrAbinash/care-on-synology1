/**
 * PR1 (E1/E3/V1) — the reporting model picker is built from exactly one response, so
 * this is the request-level proof of what that response is allowed to say.
 *
 * A unit test of `composerModelOptions` can only show that the helper obeys the list
 * it is handed. The three things that actually decide whether a radiologist can pick
 * a working vision model live in this route instead: which durable cache it reads
 * (`clinic_settings.ollama_known_models`, written by the Local AI page's own
 * `/api/tags` probe), which of CARE's providers it marks as drivable by the composer
 * at all, and whose session may see the endpoint address. A cloud provider that was
 * handed the machine's local tags, or a LAN address returned to every staff session,
 * is invisible to a helper test — both only exist at this boundary.
 *
 * Everything seeded here is synthetic: loopback endpoints, tag names that exist on no
 * real machine, and rows put back the way they were found.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  aiProviderSettingsTable,
  clinicSettingsTable,
  portalSessionsTable,
  usersTable,
} from "@workspace/db/schema";
import { hasDatabaseUrl } from "../testSupport/apiTestApp";

const maybe = hasDatabaseUrl() ? describe : describe.skip;

/**
 * The composer's own provider list (`parseComposerProviderName`), written out rather
 * than imported, so a provider quietly added to that union has to be noticed HERE as
 * well: the Settings screen would otherwise mark it unselectable while the engine
 * could drive it.
 */
const COMPOSER_PROVIDERS = [
  "deepseek",
  "openai",
  "ollama",
  "qwen",
  "zai",
  "local_openai_compatible",
];

/** Providers CARE lists that the composer cannot drive. */
const NON_COMPOSER_PROVIDERS = ["gemini", "anthropic"];

const LOCAL_PROVIDERS = ["ollama", "local_openai_compatible"];

type ModelRow = {
  modelId: string;
  displayName: string;
  vision: "yes" | "no" | "unconfirmed";
  local: boolean;
  configured: boolean;
  experimental: boolean;
};

type ProviderOut = {
  provider: string;
  isEnabled: boolean;
  hasApiKey: boolean;
  hasEndpointUrl: boolean;
  defaultModel: string | null;
  endpointUrl: string | null;
  execution: "LOCAL" | "CLOUD";
  composerSupported: boolean;
  models: ModelRow[];
};

type SettingsBody = {
  global: Record<string, unknown>;
  providers: Record<string, ProviderOut>;
};

/** A tag no Ollama anywhere reports and no registry row names. */
const MACHINE_TAG = `vitest-tagged-${randomUUID().slice(0, 8)}:9b`;

/** A configured model CARE's name table has never heard of. */
const UNKNOWN_CONFIGURED_TAG = `vitest-configured-${randomUUID().slice(0, 8)}:1b`;

/** Loopback on a port nothing listens on — a synthetic address, never the clinic's. */
const LOCAL_ENDPOINT = "http://127.0.0.1:41134";

maybe("GET /api/ai-reporting/settings — what the model picker is allowed to be built from", () => {
  let app: Awaited<ReturnType<typeof import("../testSupport/apiTestApp").createTestApp>>;
  let reader = "";
  let configurator = "";
  const marker = `vits1-${randomUUID().slice(0, 8)}`;
  const actorLabels: string[] = [];

  /** Existing provider rows, with the two columns this file changes. */
  const providerBackups: Array<{
    id: number;
    defaultModel: string | null;
    endpointUrl: string | null;
  }> = [];
  /** Provider rows that did not exist before this file and must not survive it. */
  const createdProviderIds: number[] = [];
  const createdClinicIds: number[] = [];

  async function makeActor(name: string, role: string, permissions: string[]): Promise<string> {
    const token = `vitest-token-${randomUUID()}`;
    const label = `${marker}-${name}`;
    actorLabels.push(label);
    const [user] = await db
      .insert(usersTable)
      .values({
        name: label,
        email: `${label}@vitest.invalid`,
        username: label,
        role,
        permissions: JSON.stringify(permissions),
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

  /**
   * Set one provider row's composer-relevant columns and remember how to undo it.
   *
   * `loadProviderConfigs` reads `provider = <name>` with no ordering, so a second
   * inserted row would make the response a coin toss. This updates the row that is
   * already there, which is also the only way a real clinic changes these fields.
   */
  async function setProviderRow(
    provider: string,
    values: { defaultModel?: string | null; endpointUrl?: string | null },
  ): Promise<void> {
    const [row] = await db
      .select({
        id: aiProviderSettingsTable.id,
        defaultModel: aiProviderSettingsTable.defaultModel,
        endpointUrl: aiProviderSettingsTable.endpointUrl,
      })
      .from(aiProviderSettingsTable)
      .where(eq(aiProviderSettingsTable.provider, provider))
      .limit(1);
    if (row) {
      if (!providerBackups.some((b) => b.id === row.id)) providerBackups.push(row);
      await db
        .update(aiProviderSettingsTable)
        .set(values as Partial<typeof aiProviderSettingsTable.$inferInsert>)
        .where(eq(aiProviderSettingsTable.id, row.id));
      return;
    }
    const [inserted] = await db
      .insert(aiProviderSettingsTable)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .values({ provider, isEnabled: true, ...values } as any)
      .returning({ id: aiProviderSettingsTable.id });
    createdProviderIds.push(inserted.id);
  }

  /**
   * What the clinic's own Ollama reported, as the Local AI page stores it: a JSON
   * string on `clinic_settings`, and the route reads the NEWEST row.
   *
   * Suites run against one shared database, and several of them insert a clinic
   * settings row, so "newest" is not something an insert can claim. Writing the row
   * and then re-checking who is newest is the only way this file can know the cache
   * it is testing is the cache the route read — a stale row would otherwise make the
   * tag cases fail on a busy runner and pass alone.
   */
  async function writeKnownTags(tags: string[] | string): Promise<void> {
    const known = typeof tags === "string" ? tags : JSON.stringify(tags);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const [row] = await db
        .insert(clinicSettingsTable)
        .values({ name: `${marker} clinic`, ollamaKnownModels: known })
        .returning({ id: clinicSettingsTable.id });
      createdClinicIds.push(row.id);
      const [newest] = await db
        .select({ maxId: sql<number>`max(${clinicSettingsTable.id})` })
        .from(clinicSettingsTable);
      if (Number(newest?.maxId ?? 0) === row.id) return;
      // Somebody else wrote a settings row inside this window; their row is what the
      // route would read, so go round again rather than assert on the wrong cache.
      await db.delete(clinicSettingsTable).where(eq(clinicSettingsTable.id, row.id));
      createdClinicIds.pop();
    }
    throw new Error("clinic_settings kept gaining newer rows — the tag cache is not testable here");
  }

  async function settings(token: string): Promise<{ status: number; body: SettingsBody }> {
    const res = await request(app)
      .get("/api/ai-reporting/settings")
      .set("Authorization", `Bearer ${token}`);
    return { status: res.status, body: res.body as SettingsBody };
  }

  beforeAll(async () => {
    const { createTestApp } = await import("../testSupport/apiTestApp");
    app = await createTestApp();
    // A radiologist who may use AI reporting and may not configure it — the session
    // the picker is actually rendered for.
    reader = await makeActor("reader", "doctor", ["ai_reporting.use"]);
    configurator = await makeActor("configure", "admin", ["/radiology"]);
  });

  afterAll(async () => {
    for (const b of providerBackups) {
      await db
        .update(aiProviderSettingsTable)
        .set({ defaultModel: b.defaultModel, endpointUrl: b.endpointUrl })
        .where(eq(aiProviderSettingsTable.id, b.id))
        .catch(() => undefined);
    }
    for (const id of createdProviderIds) {
      await db
        .delete(aiProviderSettingsTable)
        .where(eq(aiProviderSettingsTable.id, id))
        .catch(() => undefined);
    }
    for (const id of createdClinicIds) {
      await db
        .delete(clinicSettingsTable)
        .where(eq(clinicSettingsTable.id, id))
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
        /* the actor insert never landed */
      }
      if (userId) {
        await db.delete(usersTable).where(eq(usersTable.id, userId)).catch(() => undefined);
      }
    }
  });

  it("refuses an anonymous caller instead of answering with an empty provider list", async () => {
    const res = await request(app).get("/api/ai-reporting/settings");
    expect(res.status).toBe(401);
    expect(res.body?.providers).toBeUndefined();
  });

  it("marks exactly the composer's providers as selectable, and names no models for the rest", async () => {
    const { status, body } = await settings(reader);
    expect(status).toBe(200);

    for (const name of [...COMPOSER_PROVIDERS, ...NON_COMPOSER_PROVIDERS]) {
      expect(body.providers[name], `provider ${name} missing from the payload`).toBeTruthy();
    }
    for (const name of COMPOSER_PROVIDERS) {
      expect(body.providers[name].composerSupported, name).toBe(true);
      expect(Array.isArray(body.providers[name].models), name).toBe(true);
    }
    // The point of the flag: a provider the composer cannot drive is not offered as
    // though it could be, and its row carries no model list to pick from. A picker
    // built from `Object.keys(providers)` alone would otherwise offer Gemini and
    // Anthropic and leave the radiologist choosing a provider that answers with an
    // error the composer never explains.
    for (const name of NON_COMPOSER_PROVIDERS) {
      expect(body.providers[name].composerSupported, name).toBe(false);
      expect(body.providers[name].models, name).toEqual([]);
    }
  });

  it("states every model row in the three honest vision states, and never calls a cloud model local", async () => {
    const { body } = await settings(reader);
    for (const [name, p] of Object.entries(body.providers)) {
      for (const m of p.models) {
        expect(["yes", "no", "unconfirmed"], `${name}/${m.modelId}`).toContain(m.vision);
        expect(m.modelId.trim().length, name).toBeGreaterThan(0);
        // `local: true` is the picker's word for "this stays inside the clinic", so
        // it must be impossible on a cloud row — that label on a remote model is how
        // PHI gets sent while the screen implies it will not.
        if (m.local) expect(LOCAL_PROVIDERS, `${name}/${m.modelId}`).toContain(name);
        // "unconfirmed" means "Ollama can be asked" (`/api/show`), and only the local
        // runtime can be asked, so no other provider may use that state.
        if (m.vision === "unconfirmed") expect(name, m.modelId).toBe("ollama");
      }
      expect(p.execution, name).toBe(LOCAL_PROVIDERS.includes(name) ? "LOCAL" : "CLOUD");
    }
  });

  it("offers the registry's local vision model even with no tag cache written", async () => {
    const { body } = await settings(reader);
    const rows = body.providers.ollama.models;
    const ids = rows.map((m) => m.modelId);
    // Nothing was seeded for this case, so this is the plain install: CARE's own
    // name table must still be enough to pick a model that can read images.
    expect(ids).toContain("qwen3-vl:8b");
    expect(rows.find((m) => m.modelId === "qwen3-vl:8b")?.vision).toBe("yes");
    expect(ids).toContain("qwen3:14b");
    // A text-only local model stays on the list rather than vanishing. Hiding it
    // would leave the radiologist unable to choose a model they can legitimately
    // want for prose, and with no screen to ask why it cannot take images.
    expect(rows.find((m) => m.modelId === "qwen3:14b")?.vision).toBe("no");
  });

  it("puts the machine's reported tags in the local picker and nowhere else", async () => {
    await setProviderRow("ollama", { endpointUrl: LOCAL_ENDPOINT });
    await writeKnownTags([MACHINE_TAG]);

    const { status, body } = await settings(configurator);
    expect(status).toBe(200);

    const local = body.providers.ollama.models.find((m) => m.modelId === MACHINE_TAG);
    if (!local) throw new Error("the tag the machine reported is missing from the local picker");
    expect(local.vision).toBe("unconfirmed");
    expect(local.local).toBe(true);
    expect(local.configured).toBe(false);

    // The regression this exists for: the tag cache describes ONE Ollama install, so
    // folding it into a cloud provider's rows offered a local tag name to a remote
    // endpoint — the wrong-model substitution the routing rules exist to prevent,
    // and invisible unless the route itself is asked for its lists.
    for (const [name, p] of Object.entries(body.providers)) {
      if (name === "ollama") continue;
      expect(
        p.models.map((m) => m.modelId),
        `${name} must not list a local Ollama tag`,
      ).not.toContain(MACHINE_TAG);
    }
  });

  it("keeps a configured tag CARE has never heard of selectable instead of dropping it", async () => {
    await setProviderRow("ollama", {
      endpointUrl: LOCAL_ENDPOINT,
      defaultModel: UNKNOWN_CONFIGURED_TAG,
    });

    const { body } = await settings(configurator);
    const row = body.providers.ollama.models.find((m) => m.modelId === UNKNOWN_CONFIGURED_TAG);
    if (!row) throw new Error("the configured model vanished from the picker");
    expect(row.configured).toBe(true);
    expect(row.vision).toBe("unconfirmed");
    // Flagged, not hidden: the row sits alongside the registry's own with the one in
    // use marked, so exactly one row can be the picker's default.
    expect(body.providers.ollama.models.filter((m) => m.configured)).toHaveLength(1);
    expect(body.providers.ollama.defaultModel).toBe(UNKNOWN_CONFIGURED_TAG);
  });

  it("reads an unparseable tag cache as an empty list, never as a wider door", async () => {
    await writeKnownTags("{not json the local page wrote");

    const { status, body } = await settings(configurator);
    expect(status).toBe(200);
    const ids = body.providers.ollama.models.map((m) => m.modelId);
    // The cache row the route reads is the unreadable one, so it contributes
    // nothing — including the tag written by the case above, which lives on an
    // older row.
    expect(ids).not.toContain(MACHINE_TAG);
    // And a broken cache cannot invent rows either: the registry list is intact.
    expect(ids).toContain("qwen3-vl:8b");
    expect(ids.every((i) => i.trim().length > 0)).toBe(true);
  });

  it("shows a reader where the data goes without handing them the address", async () => {
    await setProviderRow("ollama", { endpointUrl: LOCAL_ENDPOINT });

    const r = await settings(reader);
    expect(r.status).toBe(200);
    expect(r.body.providers.ollama.hasEndpointUrl).toBe(true);
    expect(
      r.body.providers.ollama.endpointUrl,
      "endpoint leaked to a non-configuring session",
    ).toBeNull();

    const c = await settings(configurator);
    expect(c.body.providers.ollama.endpointUrl).toBe(LOCAL_ENDPOINT);

    // The same rule has to hold for every provider's row, or the one gated field
    // becomes documentation rather than a control.
    for (const p of Object.values(r.body.providers)) {
      expect(p.endpointUrl, p.provider).toBeNull();
      expect(typeof p.hasApiKey, p.provider).toBe("boolean");
    }
  });

  it("carries the cloud credential state as a flag and never as a key", async () => {
    const { body } = await settings(configurator);
    const json = JSON.stringify(body);
    // An admin on this screen already sees every AI setting; even so, the payload is
    // built from `hasApiKey`, and this is what keeps it that way if a later reader
    // of the row starts returning the column.
    expect(json).not.toMatch(/"apiKey"\s*:\s*"sk-/);
    expect(json).not.toContain("encryptedApiKey");
    for (const p of Object.values(body.providers)) {
      expect(typeof p.hasApiKey, p.provider).toBe("boolean");
    }
  });
});
