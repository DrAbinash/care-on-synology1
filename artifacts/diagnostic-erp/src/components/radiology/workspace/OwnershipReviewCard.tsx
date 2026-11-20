/**
 * The findings-side "kept statement" banner (withdrawSupersededNormals' retained
 * warnings) in its compact form: one row with a count and a Dismiss, the full
 * hint + per-sentence map behind "details".
 *
 * It sits in the findings section body directly under the fill-height editor,
 * inside a body whose vertical budget the editor's own floor already strains —
 * the full 4–6 line card was part of why the squeezed editor spilled over it.
 */
import { useState } from "react";

export function OwnershipReviewCard({
  warnings,
  onDismiss,
}: {
  warnings: ReadonlyArray<{ sentence: string; token: string; hint: string }>;
  onDismiss: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (warnings.length === 0) return null;
  const n = warnings.length;
  return (
    <div
      data-testid="unowned-sibling-warning"
      className="mt-1.5 rounded-md border border-amber-200 bg-amber-50/80 px-2 py-1 text-[10px] text-amber-950"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate font-semibold" title={warnings[0]?.hint}>
          {n === 1
            ? "1 kept statement here contradicts a selected finding — review before signing"
            : `${n} kept statements here contradict a selected finding — review before signing`}
        </span>
        <span className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            className="underline"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
            data-testid="unowned-sibling-details-toggle"
          >
            {expanded ? "hide" : "details"}
          </button>
          <button type="button" className="underline" onClick={onDismiss} data-testid="unowned-sibling-dismiss">
            Dismiss
          </button>
        </span>
      </div>
      {expanded ? (
        <>
          <p className="mt-0.5 text-amber-900/80">Kept as written — not deleted. Nearby sentence may now conflict.</p>
          <p className="mt-0.5 text-amber-900/80" data-testid="unowned-sibling-hint">
            {warnings[0]?.hint}
          </p>
          <ul className={`mt-1 space-y-0.5 ${n > 2 ? "max-h-16 overflow-y-auto" : ""}`}>
            {warnings.map((w, i) => (
              <li key={`${w.token}-${i}`} data-testid={`unowned-sibling-warning-${i}`}>
                <span className="font-semibold">“{w.token}”</span>
                {" — "}
                <span>{w.sentence}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}
