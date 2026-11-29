/**
 * The API's validation rejections put the human reason in `details` and a
 * machine token in `error`, but the desk toasts render only `error` — so a
 * cashier sees "Invalid request" for a response that already names the exact
 * test, e.g. "One or more testIds refer to discontinued (inactive) tests: 105".
 */

type DetailLike = { message?: unknown };

export function describeValidationFailure(error: unknown): string | null {
  const details = (error as { details?: unknown } | null | undefined)?.details;
  if (!Array.isArray(details)) return null;
  const lines = details
    .map((d) => {
      const m = (d as DetailLike | null | undefined)?.message;
      return typeof m === "string" ? m.trim() : "";
    })
    .filter((m) => m.length > 0);
  if (lines.length === 0) return null;
  return lines.length > 3 ? `${lines.slice(0, 3).join("; ")} (+${lines.length - 3} more)` : lines.join("; ");
}
