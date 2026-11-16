/**
 * Request-level: "how many times did this staff member close their drawer on
 * the 15th?"
 *
 * The drawer card on My Daily Summary answers with one row (the API's
 * `.limit(1)` in buildDrawerStatusPayload), so a cashier who pressed Close
 * three times shows one close and the other two are invisible. These tests seed
 * three closes on one IST day plus one on the next and pin the four things that
 * make the new count trustworthy: it counts the right day, it does not bleed
 * across days, a reopened close still counts as a press, and a cashier cannot
 * read anyone else's history through the admin route.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { createTestApp, hasDatabaseUrl } from "../testSupport/apiTestApp";
import { db } from "@workspace/db";
import { portalSessionsTable, usersTable, userDayClosuresTable } from "@workspace/db/schema";
import { inArray, like } from "drizzle-orm";
import { randomUUID } from "node:crypto";

const DAY_1 = "2026-11-15";
const DAY_2 = "2026-11-16";

describe.skipIf(!hasDatabaseUrl())("drawer close count for a date range", () => {
  let app: Express;
  const marker = `vitest-dcc-${randomUUID().slice(0, 8)}`;
  const staffName = `Sanjeev Kumar ${marker}`;
  const adminName = `Dr Abinash Kumar ${marker}`;
  const staffToken = `vitest-staff-${randomUUID()}`;
  const adminToken = `vitest-admin-${randomUUID()}`;
  const closureIds: number[] = [];

  const asStaff = (req: request.Test) => req.set("Authorization", `Bearer ${staffToken}`);
  const asAdmin = (req: request.Test) => req.set("Authorization", `Bearer ${adminToken}`);

  async function insertUser(name: string, role: string, pin: string) {
    const [user] = await db
      .insert(usersTable)
      .values({
        name,
        email: `${name.split(" ")[0].toLowerCase()}-${marker}@vitest.invalid`,
        username: `${name.split(" ")[0].toLowerCase()}-${marker}-${pin}`,
        role,
        permissions: JSON.stringify([]),
        pin,
        isActive: true,
      })
      .returning();
    return user;
  }

  /** One press of Close = one row. Mirrors what /my-close persists. */
  async function insertClose(opts: {
    userName: string;
    closureDate: string;
    closedAt: string;
    expected: string;
    actual: string;
    drawerStatus?: string;
  }) {
    const [row] = await db
      .insert(userDayClosuresTable)
      .values({
        userName: opts.userName,
        closureDate: opts.closureDate,
        closedAt: new Date(opts.closedAt),
        coveredFromTs: new Date(opts.closedAt),
        coveredToTs: new Date(opts.closedAt),
        totalExpected: opts.expected,
        totalActual: opts.actual,
        variance: String(Number(opts.actual) - Number(opts.expected)),
        drawerStatus: opts.drawerStatus ?? "balanced",
      })
      .returning();
    closureIds.push(row.id);
    return row;
  }

  beforeAll(async () => {
    app = await createTestApp();

    const staff = await insertUser(staffName, "receptionist", "1111");
    const admin = await insertUser(adminName, "admin", "2222");

    await db.insert(portalSessionsTable).values([
      {
        token: staffToken,
        scope: "staff",
        subjectId: staff.id,
        subjectName: staff.name,
        expiresAt: new Date(Date.now() + 3_600_000),
      },
      {
        token: adminToken,
        scope: "staff",
        subjectId: admin.id,
        subjectName: admin.name,
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    ]);

    // Three closes on the 15th — the real scenario — one of them later reopened
    // for review, which is still a press of Close.
    await insertClose({ userName: staffName, closureDate: DAY_1, closedAt: `${DAY_1}T04:00:00Z`, expected: "1000.00", actual: "1000.00" });
    await insertClose({ userName: staffName, closureDate: DAY_1, closedAt: `${DAY_1}T10:00:00Z`, expected: "2000.00", actual: "1900.00", drawerStatus: "mismatch" });
    await insertClose({ userName: staffName, closureDate: DAY_1, closedAt: `${DAY_1}T20:00:00Z`, expected: "500.00",  actual: "500.00",  drawerStatus: "reopened" });
    // And one on the 16th, which must never leak into the 15th's count.
    await insertClose({ userName: staffName, closureDate: DAY_2, closedAt: `${DAY_2}T10:00:00Z`, expected: "700.00",  actual: "700.00" });
  }, 120_000);

  afterAll(async () => {
    if (closureIds.length > 0) {
      await db.delete(userDayClosuresTable).where(inArray(userDayClosuresTable.id, closureIds)).catch(() => {});
    }
    await db.delete(portalSessionsTable).where(inArray(portalSessionsTable.token, [staffToken, adminToken])).catch(() => {});
    await db.delete(usersTable).where(like(usersTable.email, `%${marker}@vitest.invalid`)).catch(() => {});
  }, 60_000);

  it("counts every close of the requested day, newest first, reopened included", async () => {
    const res = await asStaff(request(app).get("/api/day-close/my-drawer-closes"))
      .query({ from: DAY_1, to: DAY_1 })
      .expect(200);

    expect(res.body.userName).toBe(staffName);
    expect(res.body.count).toBe(3);
    expect(res.body.closes).toHaveLength(3);
    expect(res.body.truncated).toBe(false);

    // Newest first, so the first line is the one the drawer card also shows.
    const times = res.body.closes.map((c: { closedAt: string }) => new Date(c.closedAt).getTime());
    expect([...times].sort((a, b) => b - a)).toEqual(times);

    // A close that was reopened for review still happened.
    expect(res.body.closes.map((c: { drawerStatus: string }) => c.drawerStatus)).toContain("reopened");
  });

  it("does not bleed the next day's close into the requested day", async () => {
    // The whole point of filtering on closure_date rather than reading the
    // latest row: without this, "3" would silently become "4" on the 16th.
    const day1 = await asStaff(request(app).get("/api/day-close/my-drawer-closes"))
      .query({ from: DAY_1, to: DAY_1 })
      .expect(200);
    const day2 = await asStaff(request(app).get("/api/day-close/my-drawer-closes"))
      .query({ from: DAY_2, to: DAY_2 })
      .expect(200);
    const both = await asStaff(request(app).get("/api/day-close/my-drawer-closes"))
      .query({ from: DAY_1, to: DAY_2 })
      .expect(200);

    expect(day1.body.count).toBe(3);
    expect(day2.body.count).toBe(1);
    expect(both.body.count).toBe(4);
    expect(both.body.closes.every((c: { closureDate: string }) => c.closureDate === DAY_1 || c.closureDate === DAY_2))
      .toBe(true);
  });

  it("reports the money each close carried, not just that it happened", async () => {
    const res = await asStaff(request(app).get("/api/day-close/my-drawer-closes"))
      .query({ from: DAY_1, to: DAY_1 })
      .expect(200);

    const mismatched = res.body.closes.find((c: { drawerStatus: string }) => c.drawerStatus === "mismatch");
    expect(mismatched.totalExpected).toBe(2000);
    expect(mismatched.totalActual).toBe(1900);
    expect(mismatched.variance).toBe(-100);
  });

  it("lets an owner/admin read the same history for a selected staff member", async () => {
    const res = await asAdmin(
      request(app).get(`/api/day-close/staff-drawer-closes/${encodeURIComponent(staffName)}`),
    )
      .query({ from: DAY_1, to: DAY_1 })
      .expect(200);

    expect(res.body.userName).toBe(staffName);
    expect(res.body.count).toBe(3);
  });

  it("refuses a cashier the admin route to someone else's history", async () => {
    const res = await asStaff(
      request(app).get(`/api/day-close/staff-drawer-closes/${encodeURIComponent(adminName)}`),
    )
      .query({ from: DAY_1, to: DAY_1 })
      .expect(403);
    expect(JSON.stringify(res.body)).toMatch(/owner\/admin/i);
  });

  it("scopes /my-drawer-closes to the caller even when they are an admin", async () => {
    // The admin's own drawer has no closes. If this route ever took the name
    // from the query instead of the session, the filtered-staff view would show
    // someone else's count under the admin's own name.
    const res = await asAdmin(request(app).get("/api/day-close/my-drawer-closes"))
      .query({ from: DAY_1, to: DAY_1 })
      .expect(200);

    expect(res.body.userName).toBe(adminName);
    expect(res.body.count).toBe(0);
    expect(res.body.closes).toEqual([]);
  });

  it("rejects a malformed or reversed range instead of returning everything", async () => {
    // No range = an unbounded read of one person's whole close history, so the
    // route has to fail closed rather than default to "all".
    const missing = await asStaff(request(app).get("/api/day-close/my-drawer-closes")).expect(400);
    expect(JSON.stringify(missing.body)).toMatch(/YYYY-MM-DD/);

    await asStaff(request(app).get("/api/day-close/my-drawer-closes"))
      .query({ from: "15-11-2026", to: "15-11-2026" })
      .expect(400);

    await asStaff(request(app).get("/api/day-close/my-drawer-closes"))
      .query({ from: DAY_2, to: DAY_1 })
      .expect(400);

    await asAdmin(
      request(app).get(`/api/day-close/staff-drawer-closes/${encodeURIComponent(staffName)}`),
    ).query({ from: DAY_1 }).expect(400);
  });

  it("leaves the drawer card's single-snapshot answer untouched by the new route", async () => {
    // Guard against the two boxes being merged: the card must still return the
    // one latest close shape, not the list shape.
    const res = await asStaff(request(app).get("/api/day-close/my-drawer-status")).expect(200);
    expect(res.body.userName).toBe(staffName);
    expect(Array.isArray(res.body.closes)).toBe(false);
    expect(res.body).toHaveProperty("drawerStatus");
  });
});
