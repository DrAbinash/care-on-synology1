/** localStorage preference for AI Report Assistant minimized state. */
export const AI_ASSISTANT_MINIMIZED_KEY = "care_ai_assistant_minimized";

/**
 * - stored "0" → expanded
 * - stored "1" → minimized
 * - missing / other → expanded
 *
 * The first-visit default is expanded because the assistant is the corner dock
 * for the dictation-and-type workflow, and a box that opens minimized is a box
 * that has to be found before it can be used. Minimize is still remembered, so
 * anyone who collapses it once is not re-opened on the next study.
 */
export function readAiAssistantMinimizedPreference(
  storage: Pick<Storage, "getItem"> | null | undefined,
): boolean {
  try {
    const v = storage?.getItem(AI_ASSISTANT_MINIMIZED_KEY);
    return v === "1";
  } catch {
    return false;
  }
}

export function writeAiAssistantMinimizedPreference(
  storage: Pick<Storage, "setItem"> | null | undefined,
  minimized: boolean,
): void {
  try {
    storage?.setItem(AI_ASSISTANT_MINIMIZED_KEY, minimized ? "1" : "0");
  } catch {
    /* private mode / quota */
  }
}
