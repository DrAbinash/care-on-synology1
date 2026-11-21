import type { QuickFinding, QuickStudyTab } from "@/components/radiology/QuickFindingsPanel";
import { parseQuestions, type StructuredFindingInput } from "./structuredFindings";

export type QuickFindingEditorDraft = Pick<QuickFinding,
  "studyType" | "label" | "findingText" | "impressionText" | "techniqueText" |
  "recommendationText" | "anatomicalSection" | "conflictGroup" | "baselineReplaces" | "tags"
>;

export function quickFindingLibraryPayload(
  original: QuickFinding | null,
  draft: QuickFindingEditorDraft,
  tabs: Pick<QuickStudyTab, "id" | "name">[],
  defaultField = "findings",
  copy = false,
) {
  const studyType = draft.studyType.trim();
  const studyTabId = tabs.find((tab) => tab.name === studyType)?.id
    ?? (original?.studyType === studyType ? original.studyTabId : undefined);
  return {
    findingText: draft.findingText,
    impressionText: draft.impressionText,
    techniqueText: draft.techniqueText,
    recommendationText: draft.recommendationText,
    anatomicalSection: draft.anatomicalSection,
    conflictGroup: draft.conflictGroup,
    baselineReplaces: draft.baselineReplaces,
    tags: draft.tags,
    studyType,
    studyTabId,
    label: copy && draft.label.trim() === original?.label.trim()
      ? `${draft.label.trim()} (copy)` : draft.label.trim(),
    icdCode: original?.icdCode ?? null,
    suggests: original?.suggests ?? "",
    properties: original?.properties ?? "",
    category: original?.category ?? null,
    concept: original?.concept ?? "",
    questionsJson: original?.questionsJson ?? "[]",
    field: original?.field ?? defaultField,
    mnemonic: original?.mnemonic ?? "",
    scopeModality: original?.scopeModality ?? "",
    parentId: original?.parentId ?? null,
    sonKind: original?.sonKind ?? "",
    sortOrder: original?.sortOrder ?? 0,
    isActive: original?.isActive ?? true,
  };
}

export function quickFindingReportDraft(
  box: QuickFinding,
  saved?: StructuredFindingInput,
): QuickFinding {
  return {
    ...box,
    structuredInput: {
      catalogKey: saved?.catalogKey ?? `qf-${box.id}`,
      label: box.label,
      questions: parseQuestions(box.questionsJson),
      values: { ...saved?.values },
      templates: {
        anatomicalSection: box.anatomicalSection,
        findingText: box.findingText,
        impressionText: box.impressionText,
        techniqueText: box.techniqueText,
        recommendationText: box.recommendationText,
      },
      levelFromRegion: saved?.levelFromRegion,
    },
  };
}
