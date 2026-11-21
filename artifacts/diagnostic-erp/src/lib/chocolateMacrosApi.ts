/**
 * Sync workspace chocolate macros ↔ radiology_chocolate_findings.
 * Server is authoritative for custom/owned tiles; localStorage remains cache.
 */

import { api } from "@/lib/fetchApi";
import {
  defaultsForKey,
  listedChocolateBoxSets,
  loadChocolateTiles,
  saveChocolateTiles,
  type ChocolateTile,
} from "./findingsMacros";
import {
  chocolateSetToBodyPart,
  chocolateSetToModality,
} from "./chocolateMacroOwnership";

const SERVER_FLAG = "care-rad-chocolate-boxes-server-v1";

export type ServerChocolateFinding = {
  id: number;
  modality: string;
  bodyPart: string;
  groupName: string;
  shortName: string;
  findingText: string;
  impressionText: string | null;
  isCritical: boolean;
  sortOrder: number;
  clientKey: string | null;
  anatomicalSection: string;
  conflictGroup: string;
  baselineReplaces: string;
  supportsLaterality: boolean;
  sectionsOwned: string;
};

export function isChocolateServerAuthoritative(): boolean {
  try {
    return localStorage.getItem(SERVER_FLAG) === "1";
  } catch {
    return false;
  }
}

function markChocolateServerAuthoritative(): void {
  try {
    localStorage.setItem(SERVER_FLAG, "1");
  } catch { /* ignore */ }
}

function sectionsOwnedList(raw: string | undefined): ChocolateTile["sectionsOwned"] {
  const parts = (raw ?? "findings").split(",").map((s) => s.trim()).filter(Boolean);
  const allowed = new Set(["findings", "impression", "recommendation", "technique"]);
  return parts.filter((p): p is NonNullable<ChocolateTile["sectionsOwned"]>[number] => allowed.has(p));
}

/** Only shipped bundle definitions can be reconstructed on another device.
 * The endpoint has no observations field; custom bundles/copies must not be flattened.
 */
export function chocolateTileReuseRestriction(setKey: string, tile: ChocolateTile): string | null {
  if (!tile.observations?.length) return null;
  const builtin = defaultsForKey(setKey).find((candidate) => candidate.id === tile.id);
  if (builtin?.observations?.length
    && JSON.stringify(builtin.observations) === JSON.stringify(tile.observations)
    && builtin.text === tile.text && builtin.impressionText === tile.impressionText) return null;
  return "The server cannot store linked observations. Bundle copies and custom bundle saves are unavailable; use report/observation editing for report-specific changes.";
}

function serverRowToTile(row: ServerChocolateFinding): ChocolateTile {
  const builtin = defaultsForKey(row.groupName).find((tile) => tile.id === row.clientKey);
  return {
    // Reattach shipped components even when this device has no previous cache.
    ...(builtin?.observations?.length ? {
      observations: builtin.observations,
      concept: builtin.concept,
    } : {}),
    id: row.clientKey || `srv_${row.id}`,
    label: row.shortName,
    text: row.findingText,
    impressionText: row.impressionText ?? undefined,
    serverId: row.id,
    isCritical: row.isCritical,
    sortOrder: row.sortOrder,
    anatomicalSection: row.anatomicalSection || undefined,
    conflictGroup: row.conflictGroup || undefined,
    baselineReplaces: row.baselineReplaces || undefined,
    supportsLaterality: row.supportsLaterality,
    sectionsOwned: sectionsOwnedList(row.sectionsOwned),
    custom: true,
    legacyAppend: !(row.anatomicalSection || row.conflictGroup || row.baselineReplaces),
  };
}

function tileToServerPayload(setKey: string, tile: ChocolateTile) {
  return {
    modality: chocolateSetToModality(setKey),
    bodyPart: chocolateSetToBodyPart(setKey),
    groupName: setKey,
    shortName: tile.label,
    findingText: tile.text,
    impressionText: tile.impressionText ?? null,
    clientKey: tile.id,
    anatomicalSection: tile.anatomicalSection ?? "",
    conflictGroup: tile.conflictGroup ?? "",
    baselineReplaces: tile.baselineReplaces ?? "",
    supportsLaterality: Boolean(tile.supportsLaterality),
    sectionsOwned: (tile.sectionsOwned ?? ["findings"]).join(","),
    // Do not reset server metadata when an older cache does not carry it.
    ...(tile.isCritical !== undefined ? { isCritical: tile.isCritical } : {}),
    ...(tile.sortOrder !== undefined ? { sortOrder: tile.sortOrder } : {}),
  };
}

function mergeServerTile(tile: ChocolateTile, row: ServerChocolateFinding): ChocolateTile {
  const synced = serverRowToTile(row);
  return {
    ...tile,
    ...synced,
    id: tile.id,
    concept: tile.concept ?? synced.concept,
    observations: tile.observations ?? synced.observations,
    legacyAppend: tile.legacyAppend ?? synced.legacyAppend,
  };
}

/** Merge server rows for a set into local tiles (server wins on matching clientKey). */
export function mergeChocolateTilesWithServer(
  local: ChocolateTile[],
  serverRows: ServerChocolateFinding[],
  setKey: string,
): ChocolateTile[] {
  const forSet = serverRows.filter((r) => r.groupName === setKey || r.bodyPart === chocolateSetToBodyPart(setKey));
  if (forSet.length === 0) return local.map((t) => ({ ...t }));
  const byKey = new Map(forSet.map((r) => [r.clientKey || `srv_${r.id}`, r]));
  const used = new Set<string>();
  const merged: ChocolateTile[] = local.map((t) => {
    const row = byKey.get(t.id);
    if (!row) return { ...t };
    used.add(t.id);
    return mergeServerTile(t, row);
  });
  for (const row of forSet) {
    const key = row.clientKey || `srv_${row.id}`;
    if (used.has(key)) continue;
    merged.push(serverRowToTile(row));
  }
  return merged;
}

export async function fetchChocolateFindingsFromServer(opts?: {
  modality?: string;
  bodyPart?: string;
}): Promise<ServerChocolateFinding[]> {
  const q = new URLSearchParams();
  if (opts?.modality) q.set("modality", opts.modality);
  if (opts?.bodyPart) q.set("bodyPart", opts.bodyPart);
  const qs = q.toString();
  const rows = await api.get<ServerChocolateFinding[]>(
    `/api/radiology/chocolate-findings${qs ? `?${qs}` : ""}`,
  );
  return Array.isArray(rows) ? rows : [];
}

export async function upsertChocolateTileOnServer(
  setKey: string,
  tile: ChocolateTile,
): Promise<ChocolateTile> {
  const restriction = chocolateTileReuseRestriction(setKey, tile);
  if (restriction) throw new Error(restriction);
  const payload = tileToServerPayload(setKey, tile);
  if (tile.serverId) {
    const row = await api.patch<ServerChocolateFinding>(
      `/api/radiology/chocolate-findings/${tile.serverId}`,
      payload,
    );
    return mergeServerTile(tile, row);
  }
  // Dedupe by clientKey among existing
  const existing = await fetchChocolateFindingsFromServer({
    modality: payload.modality,
    bodyPart: payload.bodyPart,
  });
  const match = existing.find((r) => r.clientKey === tile.id);
  if (match) {
    const row = await api.patch<ServerChocolateFinding>(
      `/api/radiology/chocolate-findings/${match.id}`,
      payload,
    );
    return mergeServerTile(tile, row);
  }
  const row = await api.post<ServerChocolateFinding>("/api/radiology/chocolate-findings", payload);
  markChocolateServerAuthoritative();
  return mergeServerTile(tile, row);
}

/**
 * Delete a tile's server row so the next hydrate does not resurrect it.
 *
 * The workspace editor's delete used to remove only the localStorage copy, and
 * `hydrateChocolateMacrosFromServer` re-appends every server row the local cache
 * is missing — so a deleted macro box came back on the next workspace open.
 * Resolution mirrors `upsertChocolateTileOnServer`: the row is found by
 * `serverId` when the cache carries one, else by `clientKey`; a tile that was
 * never synced has no server row and deleting it locally is already complete.
 */
export async function deleteChocolateTileOnServer(
  setKey: string,
  tile: Pick<ChocolateTile, "id" | "serverId">,
): Promise<void> {
  let serverId = tile.serverId ?? null;
  if (serverId == null) {
    const existing = await fetchChocolateFindingsFromServer({
      modality: chocolateSetToModality(setKey),
      bodyPart: chocolateSetToBodyPart(setKey),
    });
    serverId = existing.find((r) => r.clientKey === tile.id)?.id ?? null;
  }
  if (serverId == null) return; // never synced — nothing to delete server-side
  await api.delete(`/api/radiology/chocolate-findings/${serverId}`);
}

/**
 * Push local custom tiles missing on server; pull server into local cache.
 * Does not delete browser data until server write succeeds per tile.
 */
export async function hydrateChocolateMacrosFromServer(): Promise<void> {
  let serverRows: ServerChocolateFinding[] = [];
  try {
    serverRows = await fetchChocolateFindingsFromServer();
  } catch {
    return; // offline — keep local cache; do not claim authoritative
  }

  for (const set of listedChocolateBoxSets()) {
    const local = loadChocolateTiles(set.key);
    const merged = mergeChocolateTilesWithServer(local, serverRows, set.key);
    // Push custom tiles not yet on server
    const next: ChocolateTile[] = [];
    for (const tile of merged) {
      const onServer = serverRows.some(
        (r) => r.clientKey === tile.id || (tile.serverId != null && r.id === tile.serverId),
      );
      if (tile.custom && !onServer) {
        try {
          next.push(await upsertChocolateTileOnServer(set.key, tile));
        } catch {
          next.push(tile);
        }
      } else {
        next.push(tile);
      }
    }
    saveChocolateTiles(set.key, next);
  }
  markChocolateServerAuthoritative();
}
