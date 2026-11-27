// ============================================================================
// Backfill one confirmed catalogue mapping onto the referrals that are ALREADY
// stuck.
//
// The inbox picker fixes the referral on screen, but the same HOPE wording is
// usually sitting unmapped on a dozen others, and each one blocks Accept until a
// person touches it. Once an admin confirms the target, every still-unmapped
// item with that exact normalized name is resolved from it and each referral's
// mapping_status is recomputed. Cancelled / expired / delivered referrals are
// left alone — rewriting history on a closed referral would claim a booking that
// never happened.
// ============================================================================
import { and, eq, sql } from "drizzle-orm";
import { diagnosticReferralItemsTable, diagnosticReferralsTable } from "@workspace/db";
import { writeReferralEvent } from "./audit";
import { normalizeTestName } from "./normalize";
import type { Executor } from "./db";

export const CLOSED_REFERRAL_STATUSES = ["CANCELLED", "EXPIRED", "DELIVERED"] as const;

export interface RemapTarget {
  mappingId: number;
  careTestId: number | null;
  carePackageId: number | null;
  careDisplayName: string;
  department: string | null;
  modality: string | null;
}

export interface UnmappedItemName {
  sourceTestName: string;
  sourceTestCode: string | null;
  sourceModality: string | null;
  itemCount: number;
  referralCount: number;
  hasUrgent: boolean;
  firstSeen: string | Date | null;
  lastSeen: string | Date | null;
}

/**
 * `diagnostic_referral_items` stores the source name exactly as HOPE typed it
 * and no normalized copy, so the comparison runs in TypeScript against the same
 * `normalizeTestName` the resolver uses — a second normalizer in SQL would be a
 * second source of truth that can drift from the first.
 */
export async function applyMappingToUnmappedItems(
  exec: Executor,
  input: { sourceSystem: string; sourceName: string; target: RemapTarget; actor: string },
): Promise<{ items: number; referrals: number; itemIds: number[] }> {
  const norm = normalizeTestName(input.sourceName);

  const open = await exec
    .select({
      itemId: diagnosticReferralItemsTable.id,
      referralId: diagnosticReferralItemsTable.referralId,
      sourceTestName: diagnosticReferralItemsTable.sourceTestName,
    })
    .from(diagnosticReferralItemsTable)
    .innerJoin(
      diagnosticReferralsTable,
      eq(diagnosticReferralsTable.id, diagnosticReferralItemsTable.referralId),
    )
    .where(and(
      eq(diagnosticReferralItemsTable.itemStatus, "unmapped"),
      // Same case-insensitive comparison `inbound.ts` uses for sourceOrg: the column is
      // not constrained, and a partner that sends "hope" must not be invisible here.
      sql`upper(${diagnosticReferralsTable.sourceOrg}) = upper(${input.sourceSystem})`,
      // A closed referral is history. Marking a cancelled or already-delivered line as
      // mapped would rewrite what that referral was billed for, on the strength of a
      // catalogue edit made after it finished.
      sql`${diagnosticReferralsTable.status} NOT IN (${sql.join(
        CLOSED_REFERRAL_STATUSES.map((s) => sql`${s}`),
        sql`,`,
      )})`,
    ));

  const hits = open.filter((r) => normalizeTestName(r.sourceTestName) === norm);
  if (hits.length === 0) return { items: 0, referrals: 0, itemIds: [] };

  const target = input.target;
  for (const hit of hits) {
    await exec
      .update(diagnosticReferralItemsTable)
      .set({
        itemStatus: "mapped",
        mappingId: target.mappingId,
        careTestId: target.careTestId,
        carePackageId: target.carePackageId,
        careDisplayName: target.careDisplayName,
        department: target.department,
        modality: target.modality,
        changedBy: input.actor,
      })
      .where(eq(diagnosticReferralItemsTable.id, hit.itemId));
  }

  const referralIds = [...new Set(hits.map((h) => h.referralId))];
  for (const referralId of referralIds) {
    const all = await exec
      .select({ itemStatus: diagnosticReferralItemsTable.itemStatus })
      .from(diagnosticReferralItemsTable)
      .where(eq(diagnosticReferralItemsTable.referralId, referralId));
    const unmapped = all.filter((a) => a.itemStatus === "unmapped").length;
    const mappingStatus = unmapped === 0 ? "all_mapped" : unmapped === all.length ? "unmapped" : "partial";
    await exec
      .update(diagnosticReferralsTable)
      .set({ mappingStatus })
      .where(eq(diagnosticReferralsTable.id, referralId));
    await writeReferralEvent(exec, {
      referralId,
      eventType: "test.mapped_from_catalogue",
      actorType: "staff",
      actorName: input.actor,
      organisation: "CARE",
      payload: {
        careTestId: target.careTestId,
        carePackageId: target.carePackageId,
        careDisplayName: target.careDisplayName,
        itemsResolved: hits.filter((h) => h.referralId === referralId).length,
      },
    });
  }

  return { items: hits.length, referrals: referralIds.length, itemIds: hits.map((h) => h.itemId) };
}

/**
 * Names that are stuck right now, most-requested first.
 *
 * Returns `truncated` rather than silently capping: the panel that reads this is the
 * one claiming the mapping queue is clear, so "the first 200" has to be visible as
 * such. One row past the limit is fetched to find out.
 */
export async function listUnmappedItemNames(
  exec: Executor,
  limit = 200,
): Promise<{ items: UnmappedItemName[]; truncated: boolean }> {
  const rows = await exec.execute(
    // `min(...)` rather than `max(r.received_at)` alone so the oldest waiting
    // referral sorts first when two names have the same count.
    sql`
      SELECT i.source_test_name                                          AS source_test_name,
             min(i.source_test_code)                                     AS source_test_code,
             min(i.source_modality)                                      AS source_modality,
             count(*)                                                    AS item_count,
             count(DISTINCT i.referral_id)                               AS referral_count,
             bool_or(r.priority IN ('urgent','emergency'))               AS has_urgent,
             min(r.received_at)                                          AS first_seen,
             max(r.received_at)                                          AS last_seen
      FROM diagnostic_referral_items i
      JOIN diagnostic_referrals r ON r.id = i.referral_id
      WHERE i.item_status = 'unmapped'
        AND r.status NOT IN (${sql.join(
          CLOSED_REFERRAL_STATUSES.map((s) => sql`${s}`),
          sql`,`,
        )})
      GROUP BY i.source_test_name
      ORDER BY count(*) DESC, max(r.received_at) DESC
      LIMIT ${limit + 1}
    `,
  );
  const list = (rows as unknown as { rows?: Record<string, unknown>[] }).rows
    ?? (rows as unknown as Record<string, unknown>[]);
  const mapped = (list as Array<Record<string, unknown>>).map((r) => ({
    sourceTestName: String(r.source_test_name ?? ""),
    sourceTestCode: (r.source_test_code as string | null) ?? null,
    sourceModality: (r.source_modality as string | null) ?? null,
    itemCount: Number(r.item_count ?? 0),
    referralCount: Number(r.referral_count ?? 0),
    hasUrgent: r.has_urgent === true,
    firstSeen: r.first_seen as string | Date | null,
    lastSeen: r.last_seen as string | Date | null,
  }));
  return { items: mapped.slice(0, limit), truncated: mapped.length > limit };
}
