import { Router } from "express";
import { db, featureFlagsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { requireStaffAuth, requireAdminRole, type StaffAuthRequest } from "../middleware/requireStaffAuth";
import { invalidateFeatureFlagCache } from "../lib/featureFlags";
import { RADIOLOGY_FLAG_REGISTRY } from "../lib/radiologyFeatureFlagRegistry";
import { redisGet, redisSet, redisDel } from "../lib/redisClient";

// Ticket T0.1 — server-side feature flag backbone. GET is available to any
// authenticated staff member (the frontend hydrates ff_radiology_* keys on
// every load); mutations are hard-gated admin/super_admin only via
// requireAdminRole, independent of the per-user permissions array — matches
// the precedent in routes/radiologyQuickFindings.ts.
const router = Router();

const WIRED_BY_KEY = new Map(RADIOLOGY_FLAG_REGISTRY.map((e) => [e.key, e.wired]));

function isWired(key: string): boolean {
  // Non-radiology flags (or unknown keys) stay toggleable.
  if (!WIRED_BY_KEY.has(key)) return true;
  return WIRED_BY_KEY.get(key) === true;
}

router.use(requireStaffAuth);

router.get("/", async (_req, res) => {
  try {
    // Redis cache: this is the #1 most-called endpoint in production (76% of
    // all requests). Cache the full flag list for 60s so 300+ polls/minute
    // become 1 DB query/minute. Redis miss → DB query → backfill cache.
    const CACHE_KEY = "feature-flags:all";
    const CACHE_TTL = 60; // seconds

    const cached = await redisGet(CACHE_KEY);
    if (cached) {
      res.set("X-Cache", "HIT");
      res.json(JSON.parse(cached));
      return;
    }

    const rows = await db.select().from(featureFlagsTable).orderBy(featureFlagsTable.key);
    const payload = rows.map((r) => ({ ...r, wired: isWired(r.key) }));

    // Backfill cache (best-effort, don't block response)
    void redisSet(CACHE_KEY, JSON.stringify(payload), CACHE_TTL);

    res.set("X-Cache", "MISS");
    res.json(payload);
  } catch (err) {
    // Layout hydrates flags on every page — a missing table must not 500 the ERP shell.
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: message, message });
  }
});

router.patch("/:key", requireAdminRole, async (req: StaffAuthRequest, res) => {
  const key = String(req.params.key);
  const { enabled } = req.body ?? {};
  if (typeof enabled !== "boolean") {
    res.status(400).json({ error: "enabled must be a boolean" });
    return;
  }

  if (enabled && !isWired(key)) {
    res.status(400).json({
      error: `Flag "${key}" is not wired — enabling it has no product effect yet. See Flight Deck → Ops Flags.`,
    });
    return;
  }

  const registryEntry = RADIOLOGY_FLAG_REGISTRY.find((e) => e.key === key);
  if (enabled && registryEntry && registryEntry.dependsOn.length > 0) {
    const missing: string[] = [];
    for (const dep of registryEntry.dependsOn) {
      const [depRow] = await db
        .select()
        .from(featureFlagsTable)
        .where(eq(featureFlagsTable.key, dep))
        .limit(1);
      if (!depRow?.enabled) missing.push(dep);
    }
    if (missing.length > 0) {
      res.status(400).json({
        error: `Cannot enable "${key}" until dependencies are enabled: ${missing.join(", ")}`,
        missingDependencies: missing,
      });
      return;
    }
  }

  const [existing] = await db.select().from(featureFlagsTable).where(eq(featureFlagsTable.key, key)).limit(1);
  if (!existing) {
    // The registry is code-backed, so a declared key names a switch that real code
    // reads. Creating the row here is the supported way to turn it on when the seed
    // never landed — a deployed database skips any migration file it has already
    // recorded as "current" (docker/db-patch-entrypoint.sh _ledger_state), so a row
    // its original batch missed cannot be added by re-running that batch. Stopping at
    // 404 instead meant the flag read OFF with no way to switch it on and no message
    // saying so. The wired and dependency gates above already ran, so an inert flag
    // still cannot be enabled and a flag cannot be enabled ahead of its dependencies.
    if (registryEntry) {
      const [created] = await db
        .insert(featureFlagsTable)
        .values({
          key,
          enabled,
          description: registryEntry.purpose,
          updatedBy: req.staffSession?.subjectName ?? "system",
          updatedAt: new Date(),
        })
        .returning();

      invalidateFeatureFlagCache();
      void redisDel("feature-flags:all");
      res.json({ ...created, wired: isWired(key) });
      return;
    }

    res.status(404).json({
      error: `No row for "${key}" and no code declares it — nothing in the product reads this key, so there is nothing to turn on.`,
    });
    return;
  }

  const [updated] = await db
    .update(featureFlagsTable)
    .set({
      enabled,
      updatedBy: req.staffSession?.subjectName ?? "system",
      updatedAt: new Date(),
    })
    .where(eq(featureFlagsTable.key, key))
    .returning();

  invalidateFeatureFlagCache();
  // Invalidate Redis cache so the next GET fetches fresh data
  void redisDel("feature-flags:all");
  res.json({ ...updated, wired: isWired(key) });
});

export default router;
