/**
 * Which model binary answered — the cached reader.
 *
 * `model_digest` was NULL on every draft row in the clinic's database (measured
 * 2026-11-28, 634 rows), because its only producer, the gateway's `resolveDigest`,
 * reads `ai_model_capabilities`, and nothing in the repo has ever written a row
 * there. So `aiComparison`'s `modelChanged` could not become true, the manifest's
 * `model_version` never carried the `@digest` its own comment promises, and a
 * re-pulled `gemma3:12b` was indistinguishable from the one that produced last
 * month's drafts — while the clinic's own Ollama box reports the digest on
 * `/api/tags` for the asking.
 *
 * This module is the asking: one probe per (endpoint, tag), cached, and null on any
 * failure. It never infers a digest and never substitutes another model's.
 */
import { probeOllamaModelDigest } from "@workspace/ai-providers";
import { getCached, setCached, invalidateCachedPrefix } from "../ttlCache";

/** A pulled model's digest changes only when someone runs `ollama pull`. */
const PINNED_TTL_MS = 15 * 60_000;
/** "The box would not say" is re-asked sooner than "the box said". */
const UNKNOWN_TTL_MS = 60_000;
const CACHE_PREFIX = "aiModelDigest:ollama:";
/** Same budget the capability probe uses: a wedged box must not hold a draft. */
const PROBE_TIMEOUT_MS = 3000;

/** Test-only: drop cached digests so a case starts from the probe. */
export function __resetModelDigestCacheForTests(): void {
  invalidateCachedPrefix(CACHE_PREFIX);
}

/**
 * The digest for one tag on one endpoint, or null when it is not established.
 * Cached either way: an overnight draft must not pay a probe per study, and a
 * re-pull is visible on the next probe rather than after a restart.
 */
export async function cachedOllamaModelDigest(
  endpointUrl: string | null | undefined,
  model: string | null | undefined,
): Promise<string | null> {
  const endpoint = (endpointUrl || "").replace(/\/$/, "");
  const name = (model || "").trim();
  if (!endpoint || !name) return null;

  const key = `${CACHE_PREFIX}${endpoint}:${name}`;
  const cached = getCached<string | null>(key);
  if (cached !== undefined) return cached;

  // A provenance question must never cost the clinic an answer it already has. The
  // probe below resolves rather than rejects, but this is the seam where a draft
  // would die if that ever stopped being true — which is the #1494 shape: the
  // instrument that records whether validation ran was itself the thing discarding
  // the drafts.
  let digest: string | null = null;
  try {
    const probe = await probeOllamaModelDigest(endpoint, name, PROBE_TIMEOUT_MS);
    digest = probe.status === "pinned" ? probe.digest : null;
  } catch {
    digest = null;
  }
  setCached(key, digest, digest ? PINNED_TTL_MS : UNKNOWN_TTL_MS);
  return digest;
}
