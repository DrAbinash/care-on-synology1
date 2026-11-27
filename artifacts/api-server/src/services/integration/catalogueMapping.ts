// ============================================================================
// Canonical catalogue mapping resolver: HOPE test code/name → CARE test(s) or
// package. DETERMINISTIC ONLY (brief §6): exact source_code, then exact
// normalized source_name, then exact normalized synonym. No fuzzy/free-text
// fallback — an unresolved item becomes `unmapped` and lands in the admin
// review queue, it is never silently guessed.
// ============================================================================
import { and, eq, sql, inArray } from "drizzle-orm";
import {
  serviceCatalogueMappingsTable,
  serviceCatalogueMappingSynonymsTable,
  testsTable,
  packagesTable,
  packageTestsTable,
} from "@workspace/db";
import type { Executor } from "./db";
import { normalizeTestName } from "./normalize";

export interface MapInput {
  sourceSystem: string; // "HOPE"
  sourceCode?: string | null;
  sourceName: string;
  sourceModality?: string | null; // lab | radiology hint
}

export interface MappedTarget {
  mappingId: number;
  careTestId: number | null;
  carePackageId: number | null;
  careDisplayName: string | null;
  department: string | null;
  modality: string | null;
  mappingType: string;
}

export interface MapResult {
  status: "mapped" | "unmapped";
  matchedBy: "code" | "name" | "synonym" | "none";
  targets: MappedTarget[];
}

function toTargets(rows: (typeof serviceCatalogueMappingsTable.$inferSelect)[]): MappedTarget[] {
  return rows.map((m) => ({
    mappingId: m.id,
    careTestId: m.careTestId ?? null,
    carePackageId: m.carePackageId ?? null,
    careDisplayName: m.careDisplayName ?? null,
    department: m.department ?? null,
    modality: m.modality ?? null,
    mappingType: m.mappingType,
  }));
}

const ACTIVE = (sourceSystem: string) =>
  and(
    eq(serviceCatalogueMappingsTable.sourceSystem, sourceSystem),
    eq(serviceCatalogueMappingsTable.mappingStatus, "active"),
    eq(serviceCatalogueMappingsTable.isActive, true),
  );

export async function resolveTest(exec: Executor, input: MapInput): Promise<MapResult> {
  // 1) Exact source_code (strongest). Ordered for the same reason as the name query
  // below: a code shared by two ACTIVE rows is a 1:many panel, and `targets[0]` is
  // the row the ingest path books.
  const code = (input.sourceCode ?? "").trim();
  if (code) {
    const rows = await exec
      .select()
      .from(serviceCatalogueMappingsTable)
      .where(and(ACTIVE(input.sourceSystem), eq(serviceCatalogueMappingsTable.sourceCode, code)))
      .orderBy(serviceCatalogueMappingsTable.id);
    if (rows.length > 0) return { status: "mapped", matchedBy: "code", targets: toTargets(rows) };
  }

  // 2) Exact normalized name.
  // `targets[0]` is what the ingest path books (a referral item row holds one
  // care_test_id), so an unordered result set would let the same HOPE line bill
  // a different CARE test on a different day. Ordering by id pins the pick to the
  // oldest mapping — the one somebody confirmed first.
  const norm = normalizeTestName(input.sourceName);
  if (norm) {
    const rows = await exec
      .select()
      .from(serviceCatalogueMappingsTable)
      .where(and(ACTIVE(input.sourceSystem), eq(serviceCatalogueMappingsTable.sourceNameNormalized, norm)))
      .orderBy(serviceCatalogueMappingsTable.id);
    if (rows.length > 0) return { status: "mapped", matchedBy: "name", targets: toTargets(rows) };

    // 3) Synonym / abbreviation match.
    const synRows = await exec
      .select({ mappingId: serviceCatalogueMappingSynonymsTable.mappingId })
      .from(serviceCatalogueMappingSynonymsTable)
      .where(eq(serviceCatalogueMappingSynonymsTable.synonymNormalized, norm));
    const ids = [...new Set(synRows.map((r) => r.mappingId))];
    if (ids.length > 0) {
      const rows2 = await exec
        .select()
        .from(serviceCatalogueMappingsTable)
        .where(and(ACTIVE(input.sourceSystem), inArray(serviceCatalogueMappingsTable.id, ids)))
        .orderBy(serviceCatalogueMappingsTable.id);
      if (rows2.length > 0) return { status: "mapped", matchedBy: "synonym", targets: toTargets(rows2) };
    }
  }

  return { status: "unmapped", matchedBy: "none", targets: [] };
}

/**
 * Expand a mapped target into concrete CARE test ids for order creation. A test
 * target yields [testId]; a package target expands to its member tests via
 * package_tests. Returns active test ids only.
 */
export async function expandTargetToTestIds(exec: Executor, target: MappedTarget): Promise<number[]> {
  if (target.careTestId) {
    const [t] = await exec.select({ id: testsTable.id, active: testsTable.isActive }).from(testsTable).where(eq(testsTable.id, target.careTestId)).limit(1);
    return t && t.active ? [t.id] : [];
  }
  if (target.carePackageId) {
    // package_tests join table maps package → member tests.
    const rows = await exec.execute(
      sql`SELECT pt.test_id AS test_id FROM package_tests pt JOIN diagnostic_tests dt ON dt.id = pt.test_id WHERE pt.package_id = ${target.carePackageId} AND dt.is_active = true`,
    );
    // drizzle node-postgres returns { rows }
    const list = (rows as unknown as { rows?: Array<{ test_id: number }> }).rows ?? (rows as unknown as Array<{ test_id: number }>);
    return (list as Array<{ test_id: number }>).map((r) => Number(r.test_id)).filter((n) => Number.isFinite(n));
  }
  return [];
}

/** Classify a resolved item as pathology vs radiology from its department/modality. */
export function classifyModality(department?: string | null, modality?: string | null): "pathology" | "radiology" {
  const d = `${department ?? ""} ${modality ?? ""}`.toLowerCase();
  if (/x-?ray|usg|ultra|sono|ct|mri|mammo|dexa|bmd|radiolog|imaging|doppler|scan/.test(d)) return "radiology";
  return "pathology";
}

/**
 * What a clerk-confirmed target should look like on the referral item row: the
 * name to show and the department that decides pathology vs radiology. A package
 * has no department of its own, so it borrows its first active member's.
 * Returns null when the id does not exist, which the routes turn into a 400.
 */
export async function describeTarget(
  exec: Executor,
  target: { careTestId?: number | null; carePackageId?: number | null },
): Promise<{ careDisplayName: string; department: string | null; modality: string | null } | null> {
  if (target.careTestId) {
    const [t] = await exec
      .select({ name: testsTable.name, department: testsTable.department })
      .from(testsTable)
      .where(eq(testsTable.id, target.careTestId))
      .limit(1);
    if (!t) return null;
    return { careDisplayName: t.name, department: t.department, modality: t.department };
  }
  if (target.carePackageId) {
    const [p] = await exec
      .select({ name: packagesTable.name })
      .from(packagesTable)
      .where(eq(packagesTable.id, target.carePackageId))
      .limit(1);
    if (!p) return null;
    const [member] = await exec
      .select({ department: testsTable.department })
      .from(packageTestsTable)
      .innerJoin(testsTable, eq(testsTable.id, packageTestsTable.testId))
      .where(and(eq(packageTestsTable.packageId, target.carePackageId), eq(testsTable.isActive, true)))
      .limit(1);
    return { careDisplayName: p.name, department: member?.department ?? null, modality: member?.department ?? null };
  }
  return null;
}

export interface EnsureManualMappingInput {
  sourceSystem: string;
  sourceName: string;
  sourceCode?: string | null;
  sourceModality?: string | null;
  careTestId?: number | null;
  carePackageId?: number | null;
  careDisplayName?: string | null;
  department?: string | null;
  modality?: string | null;
  createdBy: string;
}

/**
 * Persist a clerk-confirmed mapping, idempotently.
 *
 * The same HOPE line arrives on every referral, so a control that inserts a row
 * per click grows the catalogue into dozens of identical ACTIVE entries for one
 * name. Re-use an existing row that points this exact source name at this exact
 * target instead. A *different* target still inserts, because several ACTIVE rows
 * sharing a source name is this table's documented way to express a panel.
 */
export async function ensureManualMapping(
  exec: Executor,
  input: EnsureManualMappingInput,
): Promise<{ mappingId: number; reused: boolean }> {
  const norm = normalizeTestName(input.sourceName);
  const conds: ReturnType<typeof eq>[] = [
    eq(serviceCatalogueMappingsTable.sourceSystem, input.sourceSystem),
    eq(serviceCatalogueMappingsTable.sourceNameNormalized, norm),
    eq(serviceCatalogueMappingsTable.mappingStatus, "active"),
    eq(serviceCatalogueMappingsTable.isActive, true),
    input.careTestId
      ? eq(serviceCatalogueMappingsTable.careTestId, input.careTestId)
      : eq(serviceCatalogueMappingsTable.carePackageId, input.carePackageId!),
  ];
  const [dup] = await exec
    .select({ id: serviceCatalogueMappingsTable.id })
    .from(serviceCatalogueMappingsTable)
    .where(and(...conds))
    .limit(1);
  if (dup) return { mappingId: dup.id, reused: true };

  const [m] = await exec
    .insert(serviceCatalogueMappingsTable)
    .values({
      sourceSystem: input.sourceSystem,
      sourceCode: input.sourceCode ?? null,
      sourceName: input.sourceName,
      sourceNameNormalized: norm,
      sourceModality: input.sourceModality ?? null,
      careTestId: input.careTestId ?? null,
      carePackageId: input.carePackageId ?? null,
      careDisplayName: input.careDisplayName ?? null,
      department: input.department ?? null,
      modality: input.modality ?? null,
      mappingType: input.carePackageId ? "one_to_package" : "one_to_one",
      mappingStatus: "active",
      confidence: "100",
      createdBy: input.createdBy,
    })
    .returning({ id: serviceCatalogueMappingsTable.id });

  // The spoken/typed source name becomes a synonym so a later referral that
  // differs only in punctuation or case still resolves.
  await exec
    .insert(serviceCatalogueMappingSynonymsTable)
    .values({ mappingId: m.id, synonym: input.sourceName, synonymNormalized: norm })
    .catch(() => {});

  return { mappingId: m.id, reused: false };
}
