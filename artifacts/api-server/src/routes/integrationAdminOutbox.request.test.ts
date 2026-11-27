// ============================================================================
// PR-I9 — the admin outbox list must show the report that gave up.
//
// `GET /api/integration/admin/outbox` (routes/integration/admin.ts:186-192) reads
// `ORDER BY created_at DESC LIMIT 200`. That is the newest-first shape of a news
// feed applied to a failure queue: once more than 200 rows match the filter, the
// event that DEAD-LETTERED three weeks ago is not on the page at all, and the
// screen — the only place a human can go to look for undelivered Hope reports —
// reads as if the backlog were the ordinary retrying kind. An event CARE stopped
// retrying is indistinguishable from silence.
//
// Request level, not a source grep: AGENTS.md is explicit that route behaviour is
// proven through the router, because a grep stayed green while the endpoint under
// it returned 500 on every call.
//
// Synthetic rows only; nothing here contacts HOPE.
// ============================================================================
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { randomUUID } from "node:crypto";
import { db } from "@workspace/db";
import { integrationOutboxTable, integrationDeliveryAttemptsTable, integrationPartnersTable, portalSessionsTable, usersTable } from "@workspace/db/schema";
import { eq, inArray, like } from "drizzle-orm";
import { createTestApp, hasDatabaseUrl } from "../testSupport/apiTestApp";

const MARKER = `pr-i9-admin-${randomUUID().slice(0, 8)}`;
const URL = "/api/integration/admin/outbox";
const NEWER_RETRYING = 220; // > the route's own LIMIT of 200
// The exact string production carried on 2026-11-27 for 23 dead letters.
const DNS_ERROR = "fetch failed: ENOTFOUND: getaddrinfo ENOTFOUND hope_hospital_app";

describe.skipIf(!hasDatabaseUrl())("integration admin outbox list — request level", () => {
  let app: Express;
  const adminToken = `${MARKER}-adm-${randomUUID()}`;
  const nurseToken = `${MARKER}-nurse-${randomUUID()}`;
  const deadIds: number[] = [];
  let dnsRowId = 0;
  let probePartnerId = 0;

  const asAdmin = { Authorization: `Bearer ${adminToken}` };
  const asNurse = { Authorization: `Bearer ${nurseToken}` };

  beforeAll(async () => {
    app = await createTestApp();
    const [admin] = await db.insert(usersTable).values({
      name: `Delivery Admin ${MARKER}`,
      email: `${MARKER}@vitest.invalid`,
      username: `${MARKER}-user`,
      role: "admin",
      permissions: JSON.stringify([]),
      pin: "0000",
      isActive: true,
    }).returning();
    const [nurse] = await db.insert(usersTable).values({
      name: `Nurse ${MARKER}`,
      email: `${MARKER}-nurse@vitest.invalid`,
      username: `${MARKER}-nurse`,
      role: "nurse",
      permissions: JSON.stringify(["/reports"]),
      pin: "0000",
      isActive: true,
    }).returning();
    await db.insert(portalSessionsTable).values([
      { token: adminToken, scope: "staff", subjectId: admin.id, subjectName: admin.name, expiresAt: new Date(Date.now() + 3_600_000) },
      { token: nurseToken, scope: "staff", subjectId: nurse.id, subjectName: nurse.name, expiresAt: new Date(Date.now() + 3_600_000) },
    ]);

    // One abandoned report, a queue of younger retrying rows behind it, and three
    // freshly delivered rows on top — which is exactly what a newest-first list
    // shows an operator: the healthy end of the queue.
    const [abandoned] = await db.insert(integrationOutboxTable).values({
      eventId: `${MARKER}-dead`,
      eventType: "diagnostic_report.finalised",
      eventVersion: "1.0",
      idempotencyKey: `${MARKER}-dead-key`,
      correlationId: `${MARKER}-dead-referral`,
      aggregateId: `${MARKER}-dead-referral`,
      destinationOrg: "HOPE",
      payload: {},
      status: "dead",
      attempts: 8,
      maxAttempts: 8,
      lastError: "http_500",
      nextAttemptAt: new Date(Date.now() - 30 * 86_400_000),
      createdAt: new Date(Date.now() - 30 * 86_400_000),
    }).returning({ id: integrationOutboxTable.id });
    deadIds.push(abandoned.id);

    // The fault the clinic actually had: the address never resolved, so no report ever
    // left CARE. Younger than the 500 above, so the existing ordering assertions
    // ("the dead row an operator must act on sorts first, oldest dead first") still
    // hold — and that is itself the point: both dead rows must be on the page.
    const [undeliverable] = await db.insert(integrationOutboxTable).values({
      eventId: `${MARKER}-dns`,
      eventType: "diagnostic_report.finalised",
      eventVersion: "1.0",
      idempotencyKey: `${MARKER}-dns-key`,
      correlationId: `${MARKER}-dns-referral`,
      aggregateId: `${MARKER}-dns-referral`,
      destinationOrg: "HOPE",
      payload: {},
      status: "dead",
      attempts: 8,
      maxAttempts: 8,
      lastError: DNS_ERROR,
      nextAttemptAt: new Date(Date.now() - 20 * 86_400_000),
      createdAt: new Date(Date.now() - 20 * 86_400_000),
    }).returning({ id: integrationOutboxTable.id });
    deadIds.push(undeliverable.id);
    dnsRowId = undeliverable.id;

    await db.insert(integrationDeliveryAttemptsTable).values({
      outboxId: undeliverable.id,
      attemptNo: 1,
      status: "failure",
      httpStatus: null,
      responseBody: null,
      error: DNS_ERROR,
      durationMs: 12,
    });

    // A partner row of our own, with NO callback URL, so the probe route is exercised
    // without ever touching a network. `deliveryConfigFor` prefers an
    // INTEGRATION_<code>_CALLBACK_URL override, and this code cannot collide with one.
    const [partner] = await db.insert(integrationPartnersTable).values({
      code: `VPROBE${Math.floor(Math.random() * 1e6)}`.slice(0, 16),
      name: `Probe Partner ${MARKER}`,
      sourceOrgCode: "VITEST",
      callbackUrl: null,
      isActive: true,
    }).returning({ id: integrationPartnersTable.id });
    probePartnerId = partner.id;

    const row = (i: number, status: "pending" | "sent") => ({      eventId: `${MARKER}-${status}-${i}`,
      eventType: "diagnostic_report.finalised",
      eventVersion: "1.0",
      idempotencyKey: `${MARKER}-${status}-${i}-key`,
      correlationId: `${MARKER}-${status}-${i}`,
      aggregateId: `${MARKER}-${status}-${i}`,
      destinationOrg: "HOPE",
      payload: {},
      status,
      attempts: 1,
      maxAttempts: 8,
      lastError: status === "sent" ? null : "http_503",
      // A minute apart so created_at ordering is strictly newest-first here.
      createdAt: new Date(Date.now() - i * 60_000),
      nextAttemptAt: new Date(Date.now() + 60_000),
    });
    await db.insert(integrationOutboxTable).values(
      [...Array.from({ length: NEWER_RETRYING }, (_, i) => row(i, "pending")),
       ...[0, 1, 2].map((i) => row(i, "sent"))]);
  }, 120_000);

  afterAll(async () => {
    if (!hasDatabaseUrl()) return;
    // Attempt rows carry no marker column, so they go by the parent id — and they have
    // to go FIRST, or the FK holds the outbox delete and a later run sees my rows.
    const mine = await db
      .select({ id: integrationOutboxTable.id })
      .from(integrationOutboxTable)
      .where(like(integrationOutboxTable.correlationId, `${MARKER}%`));
    const ids = mine.map((m) => m.id);
    if (ids.length) {
      await db.delete(integrationDeliveryAttemptsTable).where(inArray(integrationDeliveryAttemptsTable.outboxId, ids));
    }
    await db.delete(integrationOutboxTable).where(like(integrationOutboxTable.correlationId, `${MARKER}%`));
    if (probePartnerId) await db.delete(integrationPartnersTable).where(eq(integrationPartnersTable.id, probePartnerId));
    await db.delete(portalSessionsTable).where(like(portalSessionsTable.token, `${MARKER}%`));
    await db.delete(usersTable).where(like(usersTable.username, `${MARKER}%`));
  }, 60_000);

  it("surfaces the dead-lettered report even when 200+ newer rows match the filter", async () => {
    const res = await request(app).get(URL).set(asAdmin).query({ status: "dead,pending,sending" });
    expect(res.status, res.text).toBe(200);
    const events = res.body.events as Array<{ id: number; status: string }>;
    expect(events.length, "the list came back empty, so the ordering assertion below proves nothing")
      .toBeGreaterThan(0);
    const hit = events.find((e) => e.id === deadIds[0]);
    expect(hit,
      `the report CARE gave up on is missing from the first ${events.length} rows of `
      + `${events.length} returned (newest-first + LIMIT 200 buries it: `
      + `${events.filter((e) => e.status === "pending").length} retrying rows were returned instead)`)
      .toBeDefined();
    expect(hit!.status).toBe("dead");
    expect(events[0].id, `an operator's first row should be the one that needs a person, got ${events[0].status}`)
      .toBe(deadIds[0]);
  });

  it("keeps the delivered rows out of the way of the ones that need attention", async () => {
    const res = await request(app).get(URL).set(asAdmin).query({ status: "dead,pending,sending,sent" });
    expect(res.status).toBe(200);
    const events = res.body.events as Array<{ status: string }>;
    const firstSent = events.findIndex((e) => e.status === "sent");
    const lastUnresolved = events.map((e) => e.status).lastIndexOf("pending");
    if (firstSent !== -1 && lastUnresolved !== -1) {
      expect(lastUnresolved, "a delivered event was ranked above an undelivered one")
        .toBeLessThan(firstSent);
    }
  });

  it("still refuses a non-admin, because this list carries report payloads", async () => {
    const res = await request(app).get(URL).set(asNurse).query({ status: "dead" });
    expect(res.status).not.toBe(200);
    expect([401, 403]).toContain(res.status);
  });

  // ── Item 4: the queue has to say what the failure WAS ──────────────────────
  //
  // 23 dead letters reading `fetch failed: ENOTFOUND … hope_hospital_app` sat on this
  // screen with a Retry button and a truncated raw token. The token was correct and
  // useless: nothing distinguished "Hope refused my report" from "CARE's container cannot
  // resolve that name", so the operator pressed Retry, watched it go dead again, and had
  // no way to learn that no request had ever left CARE. These run through the real
  // router because the claim is about what the endpoint returns.
  type Row = { id: number; lastError: string | null; errorHelp: { kind: string; meaning: string; fix: string; reachedHope: boolean } | null };

  it("derives errorHelp from lastError on every row, and keeps the raw token", async () => {
    const res = await request(app).get(URL).set(asAdmin).query({ status: "dead" });
    expect(res.status, res.text).toBe(200);
    const rows = res.body.events as Row[];
    expect(rows.length, "no dead rows came back, so the errorHelp assertions prove nothing")
      .toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.errorHelp, `row ${r.id} (${r.lastError}) got no explanation`).not.toBeNull();
      expect(r.lastError, "the stored evidence must survive alongside the paraphrase").toBeTruthy();
    }
  });

  it("calls an unresolvable host a name problem and refuses to blame Hope", async () => {
    const res = await request(app).get(URL).set(asAdmin).query({ status: "dead" });
    const row = (res.body.events as Row[]).find((e) => e.lastError === DNS_ERROR);
    expect(row, "the ENOTFOUND row is missing from the dead-letter list").toBeDefined();
    expect(row!.errorHelp!.kind).toBe("dns");
    // The distinction that decides whether a person presses Retry: nothing was sent.
    expect(row!.errorHelp!.reachedHope).toBe(false);
    expect(row!.errorHelp!.meaning).toMatch(/never asked|no request left/i);
    expect(row!.errorHelp!.fix).toMatch(/docker network|resolve/i);
    // Two faults must not collapse into one sentence: an HTTP 500 DID reach Hope.
    const http = (res.body.events as Row[]).find((e) => e.lastError === "http_500");
    expect(http?.errorHelp?.reachedHope, "a 500 came back from Hope, so it is not a transport gap").toBe(true);
    expect(http?.errorHelp?.kind).toBe("not_accepted");
  });

  it("explains each attempt row too, not only the current state of the event", async () => {
    const res = await request(app).get(`${URL}/${dnsRowId}/attempts`).set(asAdmin);
    expect(res.status, res.text).toBe(200);
    const attempts = res.body.attempts as Row[];
    expect(attempts).toHaveLength(1);
    expect(attempts[0].errorHelp?.kind).toBe("dns");
  });

  it("tells a Retry what the row was failing on, instead of only confirming the re-queue", async () => {
    const res = await request(app).post(`${URL}/${dnsRowId}/retry`).set(asAdmin).send({});
    expect(res.status, res.text).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.previousError).toBe(DNS_ERROR);
    expect(res.body.errorHelp?.kind).toBe("dns");
    // "Event re-queued for delivery." was the whole message before: true, and the reason
    // the same press happened three times over.
    expect(res.body.errorHelp?.fix).toBeTruthy();
  });

  it("re-queues the event it just explained", async () => {
    const [row] = await db
      .select({ status: integrationOutboxTable.status, attempts: integrationOutboxTable.attempts })
      .from(integrationOutboxTable)
      .where(eq(integrationOutboxTable.id, dnsRowId));
    expect(row.status).toBe("pending");
    expect(row.attempts, "Retry without resetting the budget dead-letters on the first failure again")
      .toBe(0);
  });

  it("404s a retry for an event that does not exist", async () => {
    const res = await request(app).post(`${URL}/-1/retry`).set(asAdmin).send({});
    expect(res.status).toBe(404);
  });

  it("probes only a configured route, and never fetches without one", async () => {
    // A partner with no callback URL: the probe must classify that as a configuration
    // gap. A URL here would make CI dial out, so this fixture is deliberately empty —
    // `fetch` is not called at all on this path.
    const res = await request(app).get("/api/integration/admin/callback-probe")
      .set(asAdmin).query({ partnerId: probePartnerId });
    expect(res.status, res.text).toBe(200);
    expect(res.body.probe.attempted).toBe(false);
    expect(res.body.probe.reachable).toBe(false);
    expect(res.body.probe.help.kind).toBe("not_configured");
    expect(res.body.probe.summary).toMatch(/no callback address/i);
    // Structural, not a substring grep: the probe reads the same row the dispatcher
    // signs with, so the guarantee is that the response carries no credential field.
    expect(Object.keys(res.body.probe).sort()).toEqual(
      ["attempted", "durationMs", "help", "host", "httpStatus", "partnerCode", "reachable", "summary", "token"].sort(),
    );
    expect(res.body.probe.help.fix).not.toMatch(/VPROBE|key_hash|[0-9a-f]{32}/);
  });

  it("rejects a non-numeric partnerId instead of probing the default partner", async () => {
    const res = await request(app).get("/api/integration/admin/callback-probe")
      .set(asAdmin).query({ partnerId: "catalogue" });
    expect(res.status).toBe(400);
  });

  it("keeps the probe behind the same admin gate as the queue", async () => {
    const res = await request(app).get("/api/integration/admin/callback-probe").set(asNurse);
    expect([401, 403]).toContain(res.status);
  });
});
