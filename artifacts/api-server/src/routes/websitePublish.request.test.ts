/**
 * Publishing the public site, over real HTTP against a real database.
 *
 * AGENTS.md is explicit that route behaviour belongs in a `*.request.test.ts`
 * rather than a source-text grep, because a grep stayed green while the route
 * returned 500 to every call. `sitePublishGuard.test.ts` pins the decision and
 * the ordering inside the handler; this file proves the wiring that only
 * executes: the guard sits behind `requireStaffAuth` + the `/website` module
 * permission, a refused publish answers 400 carrying the blocker and warning
 * lists, and — the claim the whole feature rests on — a refused publish leaves
 * `site_settings` byte-for-byte as it was.
 *
 * This suite MUTATES the singleton `site_settings` row and the reserved `home`
 * slug, so it refuses to run rather than pretend on a database that already has
 * website content: `beforeAll` fails loudly, before touching anything, if
 * `site_pages` has any row. Nothing in the repo seeds that table (only
 * `POST /website/pages` writes it), so CI's migrate-built database is empty and
 * passes; a development copy that has been used is not, and must not be
 * published over. `afterAll` deletes the pages it created and restores the
 * settings row (or removes it when this suite created it).
 *
 * Cases share one database and run in declaration order: `beforeEach` resets
 * `site_pages` so each one starts from a known page set, and the last two
 * depend on the publish that precedes them.
 *
 * Skips when DATABASE_URL is unset. A skip is not a pass.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Express } from "express";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import { db, sitePagesTable, siteSettingsTable } from "@workspace/db";
import { portalSessionsTable, usersTable } from "@workspace/db/schema";
import { getOrCreateSettings } from "./website";
import { evaluatePublish } from "../lib/sitePublishGuard";
import { createTestApp, hasDatabaseUrl } from "../testSupport/apiTestApp";

const ONE_ON = '[{"id":"h1","type":"hero","enabled":true,"config":{}}]';
const ALL_OFF = '[{"id":"h1","type":"hero","enabled":false,"config":{}}]';
/** What the builder leaves behind when a human never touched the switch. */
const NO_FLAG = '[{"id":"h1","type":"hero","config":{}}]';

type SettingsRow = typeof siteSettingsTable.$inferSelect;

const codesOf = (body: { blockers?: { code: string }[] }) =>
  (body.blockers ?? []).map((b) => b.code);

describe.skipIf(!hasDatabaseUrl())("POST /api/website/publish (HTTP + DB)", () => {
  const marker = `vitest-pub-${randomUUID().slice(0, 8)}`;
  let app: Express;
  let token = "";
  let userId = 0;
  let otherToken = "";
  let otherUserId = 0;
  const pageIds: number[] = [];
  /** The singleton as it was before this suite ran, or null when absent. */
  let before: SettingsRow | null = null;
  /** The contact half of the decision, predicted from the row that exists. */
  let expectedWarnings: { code: string; message: string }[] = [];

  async function addPage(slug: string, status: string, sections: string): Promise<void> {
    const [page] = await db
      .insert(sitePagesTable)
      .values({ slug, title: `Vitest ${slug} ${marker}`, status, sections })
      .returning();
    pageIds.push(page.id);
  }

  async function dropPages(): Promise<void> {
    if (pageIds.length === 0) return;
    await db.delete(sitePagesTable).where(inArray(sitePagesTable.id, pageIds));
    pageIds.length = 0;
  }

  async function readSettings(): Promise<SettingsRow | undefined> {
    const [row] = await db.select().from(siteSettingsTable).where(eq(siteSettingsTable.id, 1));
    return row;
  }

  const publishAs = (bearer: string) =>
    request(app)
      .post("/api/website/publish")
      .set("Authorization", `Bearer ${bearer}`)
      .send({});

  /** The route's own path, so the tests cannot silently bypass its middleware. */
  const publish = () => publishAs(token);

  beforeAll(async () => {
    app = await createTestApp();

    const strays = await db
      .select({ id: sitePagesTable.id })
      .from(sitePagesTable)
      .limit(1);
    // A `home` row or any published page belongs to somebody else's site: this
    // suite cannot restore what it overwrote, so it refuses the database rather
    // than quietly failing the cases that need an empty one.
    if (strays.length > 0) {
      throw new Error(
        `site_pages is not empty (row ${strays[0].id} exists) — this suite writes the reserved "home" slug and the publish flag, so run it only against a migrate-built development database.`,
      );
    }

    before = (await readSettings()) ?? null;
    const settings = await getOrCreateSettings();
    // Contact gaps depend on values only this installation knows, so the suite
    // predicts them from the live row instead of asserting a list from nowhere.
    expectedWarnings = evaluatePublish({
      livePages: 1,
      homepage: { status: "published", sections: ONE_ON },
      contact: settings,
    }).warnings;

    const [staff] = await db
      .insert(usersTable)
      .values({
        name: `Vitest Website Editor ${marker}`,
        email: `web-${marker}@vitest.invalid`,
        username: `web-${marker}`,
        // Not a full-access role: the point is that an ordinary desk holding
        // only the `/website` module reaches the guard through the real chain.
        role: "receptionist",
        permissions: JSON.stringify(["/website"]),
        pin: "1111",
        isActive: true,
      })
      .returning();
    userId = staff.id;
    token = `vitest-${marker}`;
    await db.insert(portalSessionsTable).values({
      token,
      scope: "staff",
      subjectId: staff.id,
      subjectName: staff.name,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });

    const [noWebsite] = await db
      .insert(usersTable)
      .values({
        name: `Vitest Bill Desk ${marker}`,
        email: `bill-${marker}@vitest.invalid`,
        username: `bill-${marker}`,
        role: "cashier",
        permissions: JSON.stringify(["/billing"]),
        pin: "2222",
        isActive: true,
      })
      .returning();
    otherUserId = noWebsite.id;
    otherToken = `vitest-bill-${marker}`;
    await db.insert(portalSessionsTable).values({
      token: otherToken,
      scope: "staff",
      subjectId: noWebsite.id,
      subjectName: noWebsite.name,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
  });

  beforeEach(dropPages);

  afterAll(async () => {
    await dropPages();
    for (const bearer of [token, otherToken]) {
      if (bearer) await db.delete(portalSessionsTable).where(eq(portalSessionsTable.token, bearer));
    }
    for (const id of [userId, otherUserId]) {
      if (id) await db.delete(usersTable).where(eq(usersTable.id, id));
    }
    if (before) {
      await db
        .update(siteSettingsTable)
        .set({
          isPublished: before.isPublished,
          lastPublishedAt: before.lastPublishedAt,
          publishedRevision: before.publishedRevision,
          updatedAt: before.updatedAt,
        })
        .where(eq(siteSettingsTable.id, 1));
    } else {
      // Absent before us; the publish flow created it, so take it back.
      await db.delete(siteSettingsTable).where(eq(siteSettingsTable.id, 1));
    }
  });

  it("refuses both an anonymous call and one from a desk without the website module", async () => {
    const anon = await request(app).post("/api/website/publish").send({});
    expect(anon.status).toBe(401);
    expect(anon.body.error).toMatch(/authentication required/i);

    const prior = await readSettings();
    const denied = await publishAs(otherToken);
    expect(denied.status).toBe(403);
    // A refused permission is not a partial publish either.
    expect(await readSettings()).toEqual(prior);
  });

  it("refuses an empty site and leaves the settings row exactly as it was", async () => {
    const prior = await readSettings();
    const res = await publish();
    expect(res.status).toBe(400);
    expect(codesOf(res.body)).toEqual(["no_live_pages", "homepage_not_live"]);
    expect(res.body.error).toMatch(/^Can't publish yet — /);
    expect(res.body.warnings).toEqual(expectedWarnings);
    expect(await readSettings()).toEqual(prior);
  });

  it("refuses a drafted Home even when another page is live, and names the fallback", async () => {
    await addPage(`${marker}-about`, "published", ONE_ON);
    await addPage("home", "draft", ONE_ON);

    const prior = await readSettings();
    const res = await publish();
    expect(res.status).toBe(400);
    expect(codesOf(res.body)).toEqual(["homepage_not_live"]);
    expect(res.body.blockers[0].message).toMatch(/sorts first/);
    expect(await readSettings()).toEqual(prior);
  });

  it("distinguishes a missing Home from a drafted one", async () => {
    await addPage(`${marker}-about`, "published", ONE_ON);

    const res = await publish();
    expect(res.status).toBe(400);
    expect(codesOf(res.body)).toEqual(["homepage_not_live"]);
    expect(res.body.blockers[0].message).toMatch(/no Home page/i);
  });

  it("refuses a published Home whose sections are all switched off", async () => {
    await addPage("home", "published", ALL_OFF);

    const prior = await readSettings();
    const res = await publish();
    expect(res.status).toBe(400);
    expect(codesOf(res.body)).toEqual(["homepage_blank"]);
    expect(await readSettings()).toEqual(prior);
  });

  it("refuses unparsable section text rather than calling it content", async () => {
    await addPage("home", "published", "{not json");

    const res = await publish();
    expect(res.status).toBe(400);
    expect(codesOf(res.body)).toEqual(["homepage_blank"]);
  });

  it("publishes a Home page whose only section has no enabled key at all", async () => {
    // The port hazard, over HTTP: clinic-site normalises a missing `enabled` to
    // true (types.ts:88) and draws that section, so refusing here would block a
    // site whose visitors really do see content.
    await addPage("home", "published", NO_FLAG);

    const res = await publish();
    expect(res.status).toBe(200);
    expect(res.body.isPublished).toBe(true);
  });

  it("publishes a live site, advances the revision by one, and reports what visitors get", async () => {
    await addPage(`${marker}-about`, "published", ONE_ON);
    await addPage("home", "published", ONE_ON);

    const prior = await readSettings();
    const res = await publish();
    expect(res.status).toBe(200);
    expect(res.body.isPublished).toBe(true);
    expect(res.body.publishedRevision).toBe((prior?.publishedRevision ?? 0) + 1);
    expect(res.body.publishedPages).toBe(2);
    // Contact gaps are the clinic's own to fill, so they travel as warnings and
    // never as blockers — and the route's list must match the guard's decision.
    expect(res.body.warnings).toEqual(expectedWarnings);
    expect(codesOf(res.body)).toEqual([]);

    const after = await readSettings();
    expect(after?.isPublished).toBe(true);
    expect(after?.publishedRevision).toBe((prior?.publishedRevision ?? 0) + 1);
    expect(after?.lastPublishedAt).toBeInstanceOf(Date);
  });

  it("refuses again after a successful publish without moving the flag or the revision", async () => {
    // The state the previous case left behind: published, revision advanced,
    // pages now gone again because beforeEach cleared them. A refusal must not
    // look like a publish in either half — the flag stays as the clinic set it,
    // and the revision the builder shows does not roll back or creep.
    const held = await readSettings();
    expect(held?.isPublished).toBe(true);
    expect((held?.publishedRevision ?? 0)).toBeGreaterThan(0);

    const res = await publish();
    expect(res.status).toBe(400);
    expect(codesOf(res.body)).toEqual(["no_live_pages", "homepage_not_live"]);
    expect(await readSettings()).toEqual(held);
  });
});
