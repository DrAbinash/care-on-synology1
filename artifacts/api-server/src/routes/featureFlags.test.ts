import { describe, expect, test, vi, beforeEach } from "vitest";

// Ticket T0.1 coverage: GET is unauthenticated-agnostic (auth is enforced by
// the requireStaffAuth mount in routes/index.ts, not re-tested here), PATCH
// validates its body, 404s on a key nothing declares, and — critically — is
// gated by requireAdminRole regardless of the caller's per-user permissions
// array.
//
// Phase 10 adds the other half of PATCH's answer to a missing row: a key the
// radiology registry declares gets created, a key nobody reads stays a 404.
//
// Follows the same no-HTTP-server technique already used in
// clinicSettings.test.ts: reach into the Express Router's internal stack to
// invoke the real handler function directly (no supertest dependency in
// this repo).

let allRows: Array<{ key: string; enabled: boolean; description: string; updatedBy: string | null; updatedAt: string }>;
let selectOneResult: typeof allRows;
let limitQueue: Array<typeof allRows> = [];
let updateSetCalls: Record<string, unknown>[];
let updatedRow: (typeof allRows)[number] | null;
let insertCalls: Record<string, unknown>[];

vi.mock("@workspace/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        orderBy: async () => allRows,
        where: () => ({
          limit: async () => {
            if (limitQueue.length > 0) return limitQueue.shift()!;
            return selectOneResult;
          },
        }),
      }),
    }),
    update: () => ({
      set: (vals: Record<string, unknown>) => {
        updateSetCalls.push(vals);
        return {
          where: () => ({
            returning: async () => (updatedRow ? [{ ...updatedRow, ...vals }] : []),
          }),
        };
      },
    }),
    // What PATCH reaches when the declared key has no row: drizzle writes the values and
    // RETURNING gives the row back, so echoing `vals` is the faithful stand-in.
    insert: () => ({
      values: (vals: Record<string, unknown>) => {
        insertCalls.push(vals);
        return { returning: async () => [{ ...vals }] };
      },
    }),
  },
  featureFlagsTable: {
    key: "key", enabled: "enabled", description: "description",
    updatedBy: "updated_by", updatedAt: "updated_at",
  },
}));

const invalidateFeatureFlagCache = vi.fn();
vi.mock("../lib/featureFlags", () => ({
  invalidateFeatureFlagCache: () => invalidateFeatureFlagCache(),
}));

vi.mock("../lib/redisClient", () => ({
  redisGet: async () => null,
  redisSet: async () => undefined,
  redisDel: async () => undefined,
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getRouteHandler(router: any, method: "get" | "patch", path: string) {
  const layer = router.stack.find(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (l: any) => l.route && l.route.path === path && l.route.methods[method],
  );
  if (!layer) throw new Error(`${method.toUpperCase()} ${path} handler not found`);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle;
}

function makeRes() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res: any = {
    statusCode: 200,
    body: undefined,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
    set(_name: string, _value: string) { return this; },
  };
  return res;
}

describe("GET /api/feature-flags", () => {
  beforeEach(() => {
    allRows = [
      { key: "ff_radiology_structured_core", enabled: false, description: "x", updatedBy: null, updatedAt: "2026-01-01T00:00:00.000Z" },
      { key: "ff_radiology_render_v2", enabled: false, description: "y", updatedBy: null, updatedAt: "2026-01-01T00:00:00.000Z" },
    ];
    invalidateFeatureFlagCache.mockClear();
  });

  test("returns every seeded flag, all defaulting to disabled", async () => {
    const { default: featureFlagsRouter } = await import("./featureFlags");
    const handler = getRouteHandler(featureFlagsRouter, "get", "/");
    const res = makeRes();
    await handler({}, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toHaveLength(2);
    expect(res.body.every((f: { enabled: boolean }) => f.enabled === false)).toBe(true);
  });

  test("annotates each flag with a wired boolean from the radiology registry", async () => {
    const { default: featureFlagsRouter } = await import("./featureFlags");
    const handler = getRouteHandler(featureFlagsRouter, "get", "/");
    const res = makeRes();
    await handler({}, res);
    const byKey = Object.fromEntries(
      (res.body as Array<{ key: string; wired: boolean }>).map((f) => [f.key, f.wired]),
    );
    // structured_core is wired; render_v2 is explicitly not.
    expect(byKey.ff_radiology_structured_core).toBe(true);
    expect(byKey.ff_radiology_render_v2).toBe(false);
  });
});

describe("PATCH /api/feature-flags/:key", () => {
  beforeEach(() => {
    selectOneResult = [{ key: "ff_radiology_structured_core", enabled: false, description: "x", updatedBy: null, updatedAt: "2026-01-01T00:00:00.000Z" }];
    limitQueue = [];
    updatedRow = selectOneResult[0];
    updateSetCalls = [];
    insertCalls = [];
    invalidateFeatureFlagCache.mockClear();
  });

  test("flips a known flag on and stamps updatedBy from the session", async () => {
    const { default: featureFlagsRouter } = await import("./featureFlags");
    const handler = getRouteHandler(featureFlagsRouter, "patch", "/:key");
    const req = { params: { key: "ff_radiology_structured_core" }, body: { enabled: true }, staffSession: { subjectName: "Dr. Admin" } };
    const res = makeRes();
    await handler(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.enabled).toBe(true);
    expect(updateSetCalls[0]).toMatchObject({ enabled: true, updatedBy: "Dr. Admin" });
    expect(updateSetCalls[0].updatedAt).toBeInstanceOf(Date);
    // The cache must be invalidated so the very next isFeatureEnabledServer()
    // call in this same process reads the fresh value.
    expect(invalidateFeatureFlagCache).toHaveBeenCalledTimes(1);
  });

  test("rejects enabling an unwired radiology flag with 400, never touches the DB", async () => {
    selectOneResult = [{ key: "ff_radiology_render_v2", enabled: false, description: "y", updatedBy: null, updatedAt: "2026-01-01T00:00:00.000Z" }];
    updatedRow = selectOneResult[0];
    const { default: featureFlagsRouter } = await import("./featureFlags");
    const handler = getRouteHandler(featureFlagsRouter, "patch", "/:key");
    const req = { params: { key: "ff_radiology_render_v2" }, body: { enabled: true }, staffSession: { subjectName: "Dr. Admin" } };
    const res = makeRes();
    await handler(req, res);

    expect(res.statusCode).toBe(400);
    expect(String(res.body?.error ?? "")).toMatch(/not wired/i);
    expect(updateSetCalls).toHaveLength(0);
    expect(invalidateFeatureFlagCache).not.toHaveBeenCalled();
  });

  test("allows disabling an unwired flag (cleanup) without error", async () => {
    selectOneResult = [{ key: "ff_radiology_render_v2", enabled: true, description: "y", updatedBy: null, updatedAt: "2026-01-01T00:00:00.000Z" }];
    updatedRow = selectOneResult[0];
    const { default: featureFlagsRouter } = await import("./featureFlags");
    const handler = getRouteHandler(featureFlagsRouter, "patch", "/:key");
    const req = { params: { key: "ff_radiology_render_v2" }, body: { enabled: false }, staffSession: { subjectName: "Dr. Admin" } };
    const res = makeRes();
    await handler(req, res);

    expect(res.statusCode).toBe(200);
    expect(updateSetCalls[0]).toMatchObject({ enabled: false });
  });

  test("rejects enabling catalog when structured_core dependency is off", async () => {
    const catalog = { key: "ff_radiology_catalog", enabled: false, description: "catalog", updatedBy: null, updatedAt: "2026-01-01T00:00:00.000Z" };
    const core = { key: "ff_radiology_structured_core", enabled: false, description: "core", updatedBy: null, updatedAt: "2026-01-01T00:00:00.000Z" };
    limitQueue = [[catalog], [core]];
    updatedRow = catalog;
    const { default: featureFlagsRouter } = await import("./featureFlags");
    const handler = getRouteHandler(featureFlagsRouter, "patch", "/:key");
    const req = { params: { key: "ff_radiology_catalog" }, body: { enabled: true }, staffSession: { subjectName: "Dr. Admin" } };
    const res = makeRes();
    await handler(req, res);

    expect(res.statusCode).toBe(400);
    expect(String(res.body?.error ?? "")).toMatch(/structured_core/i);
    expect(res.body?.missingDependencies).toEqual(["ff_radiology_structured_core"]);
    expect(updateSetCalls).toHaveLength(0);
  });

  test("rejects a non-boolean enabled value with 400, never touches the DB", async () => {
    const { default: featureFlagsRouter } = await import("./featureFlags");
    const handler = getRouteHandler(featureFlagsRouter, "patch", "/:key");
    const req = { params: { key: "ff_radiology_structured_core" }, body: { enabled: "yes" }, staffSession: { subjectName: "Dr. Admin" } };
    const res = makeRes();
    await handler(req, res);

    expect(res.statusCode).toBe(400);
    expect(updateSetCalls).toHaveLength(0);
    expect(invalidateFeatureFlagCache).not.toHaveBeenCalled();
  });

  test("404s, naming the key, when no row exists and no code declares the flag", async () => {
    selectOneResult = []; // no row found for this key
    const { default: featureFlagsRouter } = await import("./featureFlags");
    const handler = getRouteHandler(featureFlagsRouter, "patch", "/:key");
    const req = { params: { key: "ff_does_not_exist" }, body: { enabled: true }, staffSession: { subjectName: "Dr. Admin" } };
    const res = makeRes();
    await handler(req, res);

    expect(res.statusCode).toBe(404);
    expect(String(res.body?.error ?? "")).toMatch(/ff_does_not_exist/);
    expect(updateSetCalls).toHaveLength(0);
    // The insert path below is only for keys the registry declares; inventing a row for a
    // key nothing reads would turn the flag list into a wish list.
    expect(insertCalls).toHaveLength(0);
  });

  // Phase 10 — a declared key whose seed never landed. Eleven ff_radiology_usg_* rows are
  // absent from a deployed database and `add_radiology_feature_flags.sql` can never re-run
  // (docker/db-patch-entrypoint.sh skips files the ledger already recorded "current"), so
  // the old 404 was a dead end: the flag read OFF, nothing said so, and no switch existed.
  test("creates the row when a declared, wired flag has none, and reports it", async () => {
    selectOneResult = []; // no row for this key
    const { default: featureFlagsRouter } = await import("./featureFlags");
    const handler = getRouteHandler(featureFlagsRouter, "patch", "/:key");
    const req = { params: { key: "ff_radiology_usg_ob_canonical" }, body: { enabled: true }, staffSession: { subjectName: "Dr. Admin" } };
    const res = makeRes();
    await handler(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.enabled).toBe(true);
    expect(res.body.wired).toBe(true);
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0]).toMatchObject({
      key: "ff_radiology_usg_ob_canonical",
      enabled: true,
      updatedBy: "Dr. Admin",
    });
    expect(insertCalls[0].updatedAt).toBeInstanceOf(Date);
    // The description comes from the registry, so an admin sees what they just turned on
    // instead of a blank row they cannot interpret later.
    const { RADIOLOGY_FLAG_REGISTRY } = await import("../lib/radiologyFeatureFlagRegistry");
    const entry = RADIOLOGY_FLAG_REGISTRY.find((e) => e.key === "ff_radiology_usg_ob_canonical");
    expect(insertCalls[0].description).toBe(entry?.purpose);
    expect(updateSetCalls).toHaveLength(0);
    expect(invalidateFeatureFlagCache).toHaveBeenCalledTimes(1);
  });

  test("stamps 'system' as updatedBy when creating a row without a session name", async () => {
    selectOneResult = [];
    const { default: featureFlagsRouter } = await import("./featureFlags");
    const handler = getRouteHandler(featureFlagsRouter, "patch", "/:key");
    const req = { params: { key: "ff_radiology_usg_report_to_pacs" }, body: { enabled: true }, staffSession: {} };
    const res = makeRes();
    await handler(req, res);

    expect(res.statusCode).toBe(200);
    expect(insertCalls[0]).toMatchObject({ updatedBy: "system" });
  });

  test("will not create a row for a declared flag that is not wired", async () => {
    selectOneResult = [];
    const { default: featureFlagsRouter } = await import("./featureFlags");
    const handler = getRouteHandler(featureFlagsRouter, "patch", "/:key");
    const req = { params: { key: "ff_radiology_render_v2" }, body: { enabled: true }, staffSession: { subjectName: "Dr. Admin" } };
    const res = makeRes();
    await handler(req, res);

    expect(res.statusCode).toBe(400);
    expect(String(res.body?.error ?? "")).toMatch(/not wired/i);
    expect(insertCalls).toHaveLength(0);
    expect(updateSetCalls).toHaveLength(0);
    expect(invalidateFeatureFlagCache).not.toHaveBeenCalled();
  });

  test("still refuses on unmet dependencies when the flag has no row yet", async () => {
    const core = { key: "ff_radiology_structured_core", enabled: false, description: "core", updatedBy: null, updatedAt: "2026-01-01T00:00:00.000Z" };
    limitQueue = [[core]]; // dep lookup; the flag's own row select then finds nothing
    selectOneResult = [];
    const { default: featureFlagsRouter } = await import("./featureFlags");
    const handler = getRouteHandler(featureFlagsRouter, "patch", "/:key");
    const req = { params: { key: "ff_radiology_catalog" }, body: { enabled: true }, staffSession: { subjectName: "Dr. Admin" } };
    const res = makeRes();
    await handler(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.body?.missingDependencies).toEqual(["ff_radiology_structured_core"]);
    expect(insertCalls).toHaveLength(0);
  });

  test("falls back to 'system' as updatedBy if the session name is missing", async () => {
    const { default: featureFlagsRouter } = await import("./featureFlags");
    const handler = getRouteHandler(featureFlagsRouter, "patch", "/:key");
    const req = { params: { key: "ff_radiology_structured_core" }, body: { enabled: true }, staffSession: {} };
    const res = makeRes();
    await handler(req, res);

    expect(updateSetCalls[0]).toMatchObject({ updatedBy: "system" });
  });

  test("the route is wired with requireAdminRole ahead of the handler", async () => {
    const { default: featureFlagsRouter } = await import("./featureFlags");
    const layer = featureFlagsRouter.stack.find(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (l: any) => l.route && l.route.path === "/:key" && l.route.methods.patch,
    );
    if (!layer || !layer.route) throw new Error("PATCH /:key route not found on featureFlagsRouter");
    expect(layer.route.stack).toHaveLength(2); // [requireAdminRole, handler]
  });
});

describe("requireAdminRole gate (the actual middleware, invoked directly)", () => {
  test("blocks a non-admin staff session with 403 and never calls next()", async () => {
    const { requireAdminRole } = await import("../middleware/requireStaffAuth");
    const req = { staffSession: { role: "receptionist" } };
    const res = makeRes();
    const next = vi.fn();
    requireAdminRole(req as never, res, next);

    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  test("allows an admin session through to next()", async () => {
    const { requireAdminRole } = await import("../middleware/requireStaffAuth");
    const req = { staffSession: { role: "admin" } };
    const res = makeRes();
    const next = vi.fn();
    requireAdminRole(req as never, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.body).toBeUndefined();
  });
});
