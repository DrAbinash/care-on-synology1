import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Why this exists: the USB stick is a second repository that carries its own copy
// of CARE's emergency contracts, and CARE's CI cannot see it. The shared library is
// hash-guarded from the stick side, but the /api/emergency-bridge/* routes are not
// vendored at all — they have to be mirrored by hand in the stick's src/server.ts.
// This test is the one tripwire inside CARE that fires when a route moves and the
// runbook — the only place anyone is going to look during an outage — still describes
// the old surface.

const routeSrc = readFileSync(new URL("./emergencyBridge.ts", import.meta.url), "utf8");
const runbook = readFileSync(
  new URL("../../../../docs/CARE_EMERGENCY_PENDRIVE_SYNC_RUNBOOK.md", import.meta.url),
  "utf8",
);

type RegisteredRoute = { path: string; needsFetchToken: boolean };

function registeredRoutes(src: string): RegisteredRoute[] {
  const out: RegisteredRoute[] = [];
  for (const line of src.split("\n")) {
    const m = /^emergencyBridgeRouter\.(?:get|post|put|patch|delete)\(\s*"([^"]+)"/.exec(line);
    if (!m) continue;
    out.push({ path: m[1]!, needsFetchToken: line.includes("requireEmergencyFetchToken") });
  }
  return out;
}

function documentedRoutes(md: string): string[] {
  const m = /<!--\s*PENDRIVE-BRIDGE-ROUTES:([^]*?)-->/.exec(md);
  if (!m) throw new Error("PENDRIVE-BRIDGE-ROUTES marker missing from the runbook");
  return m[1]!.trim().split(/\s+/).filter(Boolean);
}

describe("pendrive sync runbook source contract", () => {
  const routes = registeredRoutes(routeSrc);

  it("finds the routes at all (a regex that stopped matching must not pass silently)", () => {
    expect(routes.length).toBeGreaterThanOrEqual(6);
  });

  it("the runbook lists exactly the routes the bridge registers", () => {
    expect(documentedRoutes(runbook).sort()).toEqual(routes.map((r) => r.path).sort());
  });

  it("only /health answers without the shared fetch token", () => {
    const open = routes.filter((r) => !r.needsFetchToken).map((r) => r.path);
    expect(open).toEqual(["/health"]);
  });

  it("the runbook still tells someone how to actually refresh a stick", () => {
    expect(runbook).toContain("disaster-care-erp-pendrive");
    expect(runbook).toContain("node scripts/sync-vendor.mjs");
    expect(runbook).toContain("npm run pack");
    expect(runbook).toContain("CARE_ULTRA_EMERGENCY_SEED_");
    expect(runbook).toContain("Do not delete `data/`");
  });
});
