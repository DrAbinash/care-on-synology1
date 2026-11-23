import { ChevronDown, ChevronRight, ArrowDown, ArrowUp, Copy, Pencil, Plus, RotateCcw, Search, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import type {
  QuickClinicalHistoryChip,
  QuickFinding,
  QuickMeasurement,
  QuickProtocol,
  QuickStudyTab,
} from "@/components/radiology/QuickFindingsPanel";
import { quickSelectBoxField } from "@/lib/zai-workspace/quickSelectBoxCatalogue";
import {
  WALL_SECTION_LABEL,
  WALL_SECTION_ORDER,
  filterQuickSelectWall,
  filingChoicesForName,
  wallSectionText,
  type QuickSelectWall,
  type WallBoxEntry,
  type WallGroup,
  type WallSection,
} from "@/lib/quickSelectWall";

/**
 * The Quick Select wall, rendered.
 *
 * One card per study, and inside it the report sections in the order the report
 * is read: Technique, Findings, Impression, Recommendation. Every card laid open
 * at once is the whole catalogue, so the cards are an accordion — the study names
 * are the index, one card open at a time, and the study it lands on is the one
 * open so the page arrives showing a report. A search is the exception: while a
 * query is live every study it hit opens, because finding the button is the whole
 * point of searching.
 *
 * The two ways a button can be unreachable are treated differently, because the
 * admin's relationship to them differs. A study tab he switched off was his
 * decision, its wording is safe, and it waits behind a box that opens. A row
 * filed under a study name no tab has is a misfiling nobody chose and no report
 * can ever open, so it is shown as the decision it is — the name, how many
 * buttons hang on it, and the shortlist to file them under.
 *
 * The rows show the sentence for their OWN section, not the box's findings text.
 * A button that writes a Finding and an Impression is listed twice, and the two
 * rows say different things — which is what the admin has to see to curate it.
 *
 * Mutations stay in the page that owns the queries; this component is told what
 * exists and reports which control was pressed.
 */

export interface WallActions {
  newFinding(studyType: string, section?: WallSection): void;
  editFinding(box: QuickFinding): void;
  deleteFinding(box: QuickFinding): void;
  toggleFinding(box: QuickFinding, isActive: boolean): void;
  restoreFinding(box: QuickFinding): void;
  newProtocol(studyType: string): void;
  editProtocol(protocol: QuickProtocol): void;
  deleteProtocol(protocol: QuickProtocol): void;
  toggleProtocol(protocol: QuickProtocol, isActive: boolean): void;
  duplicateProtocol(protocol: QuickProtocol): void;
  setDefaultProtocol(protocol: QuickProtocol): void;
  /** Reorder within one study's protocol list — the wall grouped them already. */
  moveProtocol(list: QuickProtocol[], index: number, dir: -1 | 1): void;
  restoreProtocolDefaults(studyType: string): void;
  newChip(studyType: string): void;
  editChip(chip: QuickClinicalHistoryChip): void;
  deleteChip(chip: QuickClinicalHistoryChip): void;
  toggleChip(chip: QuickClinicalHistoryChip, isActive: boolean): void;
  moveChip(list: QuickClinicalHistoryChip[], index: number, dir: -1 | 1): void;
  restoreChipDefaults(studyType: string): void;
  newMeasurement(studyType: string): void;
  editMeasurement(measurement: QuickMeasurement): void;
  deleteMeasurement(measurement: QuickMeasurement): void;
  editTab(tab: QuickStudyTab): void;
  toggleTab(tab: QuickStudyTab, isActive: boolean): void;
  /** Move boxes that name no study tab onto a real, switched-on one. */
  fileBoxes(boxes: QuickFinding[], tab: QuickStudyTab): void;
  /**
   * The Findings macro boxes the workspace shows above the editor. They are the
   * second authored store on this page, so the wall lists them where the admin
   * expects them — under the study they belong to — and hands the press back to
   * the page that owns the editor.
   */
  newMacro(setKey: string, studyName: string): void;
  editMacro(tile: WallMacroTile, setKey: string, studyName: string): void;
  resetMacros(setKey: string, studyName: string): void;
}

export type WallMacroTile = {
  id: string;
  label: string;
  text: string;
  /** Written here rather than shipped. */
  custom?: boolean;
  /** One press writes several linked observations, so its text is a summary. */
  bundle?: boolean;
};

export type WallMacroSet = { key: string; label: string; tiles: WallMacroTile[] };

const PROVENANCE_STYLE: Record<string, string> = {
  "built-in": "border-muted-foreground/30 text-muted-foreground",
  "your-version": "border-amber-500/50 text-amber-700 bg-amber-500/10",
  "your-box": "border-primary/40 text-primary",
};

const preview = (value: string) => (value.length > 160 ? `${value.slice(0, 157)}…` : value);

/** `1 button`, `2 buttons` — the wall counts things the admin can act on. */
const tally = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Reorder inside one study. The wall already split the list by study, so unlike
 * the flat page these two buttons can simply move within the list they are
 * given — no same-study run to bound, and a box whose `study_type` still holds
 * a tab's old name moves like any other.
 */
function MoveButtons<T extends { id: number }>({
  list, index, onMove,
}: { list: T[]; index: number; onMove: (dir: -1 | 1) => void }) {
  return (
    <div className="flex shrink-0 flex-col opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
      <button
        disabled={index === 0}
        onClick={() => onMove(-1)}
        className="text-muted-foreground hover:text-primary disabled:opacity-20"
        title="Move up"
      >
        <ArrowUp size={11} />
      </button>
      <button
        disabled={index === list.length - 1}
        onClick={() => onMove(1)}
        className="text-muted-foreground hover:text-primary disabled:opacity-20"
        title="Move down"
      >
        <ArrowDown size={11} />
      </button>
    </div>
  );
}

function BoxRow({ entry, actions }: { entry: WallBoxEntry; actions: WallActions }) {
  const { box, section, offeredHere, writesNothing, childOf } = entry;
  const text = wallSectionText(box, section);
  // `clinicalHistory` is a section the strip has but the report-order wall does
  // not list, so it is named in full rather than mapped onto Findings.
  const own = quickSelectBoxField(box);
  const ownLabel = own === "clinicalHistory" ? "Clinical history" : WALL_SECTION_LABEL[own];
  return (
    <div
      className={`group flex items-start gap-2 py-1.5 ${box.isActive ? "" : "opacity-50"}`}
      data-testid={`qs-wall-box-${box.id}-${section}`}
    >
      <span className="w-44 shrink-0 truncate text-sm font-medium" title={box.label}>{box.label}</span>
      {box.provenance && (
        <span
          data-testid={`quick-finding-provenance-${box.id}`}
          className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] ${PROVENANCE_STYLE[box.provenance]}`}
          title={
            box.provenance === "built-in"
              ? "Shipped wording, untouched. Edits here make it yours."
              : box.provenance === "your-version"
                ? "You edited this button. The current shipped wording is one press away with the restore button."
                : "Your clinic wrote this button — there is no shipped version to restore."
          }
        >
          {box.provenance === "built-in" ? "Built-in" : box.provenance === "your-version" ? "Your version" : "Your box"}
        </span>
      )}
      {childOf && (
        <span className="shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] text-muted-foreground" title={`Only offered when “${childOf}” is picked`}>
          under {childOf}
        </span>
      )}
      {box.anatomicalSection && (
        <span className="shrink-0 rounded-full border border-primary/40 px-1.5 py-0.5 text-[9px] text-primary" title="Structured section this finding flips">
          § {box.anatomicalSection}
        </span>
      )}
      {!offeredHere && (
        <span
          className="shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] text-muted-foreground"
          title="The workspace shows this button in that section's strip — its own Report section field decides which, not its text."
        >
          offered in {ownLabel}
        </span>
      )}
      <span className="flex-1 truncate text-xs text-muted-foreground" title={text}>
        {writesNothing
          ? <em className="not-italic text-amber-700">writes no sentence{box.sonKind ? ` (structured ${box.sonKind})` : ""}</em>
          : preview(text)}
      </span>
      <div className="flex shrink-0 items-center gap-1.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
        <Switch
          checked={box.isActive}
          onCheckedChange={(v) => actions.toggleFinding(box, v)}
          className="scale-75"
          title={box.isActive ? "On — the workspace offers this button" : "Off — the workspace hides it"}
        />
        {box.provenance === "your-version" && (
          <button
            data-testid={`quick-finding-restore-${box.id}`}
            title="Restore the CURRENT shipped wording for this button. Your text is replaced; the button stays in place, stays yours to edit, and its position and active state are untouched."
            onClick={() => {
              if (window.confirm(`Restore "${box.label}" to the shipped wording? Your edits to this button's text are replaced with the current shipped version. The button is not deleted or moved.`)) {
                actions.restoreFinding(box);
              }
            }}
            className="text-muted-foreground hover:text-primary"
          >
            <RotateCcw size={13} />
          </button>
        )}
        <button onClick={() => actions.editFinding(box)} className="text-muted-foreground hover:text-primary" title="Edit"><Pencil size={13} /></button>
        <button
          onClick={() => { if (window.confirm(`Delete "${box.label}"?`)) actions.deleteFinding(box); }}
          className="text-muted-foreground hover:text-destructive"
          title="Delete"
        >
          <Trash2 size={13} />
        </button>
      </div>
    </div>
  );
}

function BlockHeader({
  title, count, addLabel, onAdd, onRestore, restoreTitle,
}: {
  title: string;
  count: number;
  addLabel: string;
  onAdd: () => void;
  onRestore?: () => void;
  restoreTitle?: string;
}) {
  return (
    <div className="mb-1 flex items-center gap-2">
      <h5 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{title}</h5>
      <span className="text-[10px] text-muted-foreground">{count}</span>
      <div className="ml-auto flex items-center gap-1">
        {onRestore && (
          <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px]" onClick={onRestore} title={restoreTitle}>
            <RotateCcw size={11} /> Restore defaults
          </Button>
        )}
        <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px]" onClick={onAdd}>
          <Plus size={11} /> {addLabel}
        </Button>
      </div>
    </div>
  );
}

function ProtocolRow({
  protocol, list, index, actions,
}: {
  protocol: QuickProtocol;
  list: QuickProtocol[];
  index: number;
  actions: WallActions;
}) {
  const items = (() => {
    try { return (JSON.parse(protocol.checklistJson) as string[]).length; } catch { return 0; }
  })();
  return (
    <div className={`group flex items-center gap-2 py-1.5 ${protocol.isActive ? "" : "opacity-50"}`} data-testid={`qs-wall-protocol-${protocol.id}`}>
      <MoveButtons list={list} index={index} onMove={(dir) => actions.moveProtocol(list, index, dir)} />
      <button
        onClick={() => actions.setDefaultProtocol(protocol)}
        className={`shrink-0 text-sm leading-none ${protocol.isDefault ? "text-amber-500" : "text-muted-foreground/30 hover:text-amber-500"}`}
        title={protocol.isDefault ? "Default protocol for this study — click to unset" : "Set as the default protocol for this study"}
      >◉</button>
      <span className="w-52 shrink-0 truncate text-sm" title={protocol.name}>
        {protocol.isGoldStandard ? "★ " : ""}{protocol.name}
        {protocol.isDefault && <span className="ml-1 text-[9px] text-amber-600">(default)</span>}
      </span>
      <span className="flex-1 truncate text-xs text-muted-foreground" title={protocol.techniqueText}>
        {preview(protocol.techniqueText) || `${items} checklist items`}
      </span>
      <div className="flex shrink-0 items-center gap-1.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
        <Switch checked={protocol.isActive} onCheckedChange={(v) => actions.toggleProtocol(protocol, v)} className="scale-75" />
        <button onClick={() => actions.editProtocol(protocol)} className="text-muted-foreground hover:text-primary" title="Edit"><Pencil size={13} /></button>
        <button onClick={() => actions.duplicateProtocol(protocol)} className="text-muted-foreground hover:text-primary" title="Duplicate"><Copy size={13} /></button>
        <button
          onClick={() => {
            if (window.confirm(`Delete protocol "${protocol.name}"?\n\nExisting finalized reports keep the exact Technique text they were saved with and are NOT affected — this only removes the protocol from future selection.`)) {
              actions.deleteProtocol(protocol);
            }
          }}
          className="text-muted-foreground hover:text-destructive"
          title="Delete"
        >
          <Trash2 size={13} />
        </button>
      </div>
    </div>
  );
}

function ChipRow({
  chip, list, index, actions,
}: {
  chip: QuickClinicalHistoryChip;
  list: QuickClinicalHistoryChip[];
  index: number;
  actions: WallActions;
}) {
  return (
    <div className={`group flex items-center gap-2 py-1 ${chip.isActive ? "" : "opacity-50"}`} data-testid={`qs-wall-chip-${chip.id}`}>
      <MoveButtons list={list} index={index} onMove={(dir) => actions.moveChip(list, index, dir)} />
      <span className="inline-flex shrink-0 items-center rounded-full border bg-background px-2 py-0.5 text-[10px] font-medium">{chip.displayLabel}</span>
      <span className="flex-1 truncate text-xs text-muted-foreground" title={chip.insertedText}>{preview(chip.insertedText)}</span>
      <div className="flex shrink-0 items-center gap-1.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
        <Switch checked={chip.isActive} onCheckedChange={(v) => actions.toggleChip(chip, v)} className="scale-75" />
        <button onClick={() => actions.editChip(chip)} className="text-muted-foreground hover:text-primary" title="Edit"><Pencil size={13} /></button>
        <button
          onClick={() => { if (window.confirm(`Delete clinical-history chip "${chip.displayLabel}"?`)) actions.deleteChip(chip); }}
          className="text-muted-foreground hover:text-destructive"
          title="Delete"
        >
          <Trash2 size={13} />
        </button>
      </div>
    </div>
  );
}

function MeasurementRow({ measurement, actions }: { measurement: QuickMeasurement; actions: WallActions }) {
  return (
    <div className={`group flex items-center gap-2 py-1 ${measurement.isActive ? "" : "opacity-50"}`} data-testid={`qs-wall-measurement-${measurement.id}`}>
      <span className="w-44 shrink-0 truncate text-sm font-medium" title={measurement.label}>{measurement.label}</span>
      <span className="flex-1 truncate text-xs text-muted-foreground" title={measurement.templateText}>{preview(measurement.templateText)}</span>
      <span className="shrink-0 text-[10px] text-muted-foreground">{measurement.unit}</span>
      <div className="flex shrink-0 items-center gap-1.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
        <button onClick={() => actions.editMeasurement(measurement)} className="text-muted-foreground hover:text-primary" title="Edit"><Pencil size={13} /></button>
        <button
          onClick={() => { if (window.confirm(`Delete measurement "${measurement.label}"?`)) actions.deleteMeasurement(measurement); }}
          className="text-muted-foreground hover:text-destructive"
          title="Delete"
        >
          <Trash2 size={13} />
        </button>
      </div>
    </div>
  );
}

/**
 * One Findings macro box. Its text is what one press inserts at the cursor, so
 * the row shows that text rather than a section sentence — and a bundle says so,
 * because its text is only a summary of the linked observations.
 */
function MacroRow({ tile, setKey, studyName, actions }: {
  tile: WallMacroTile;
  setKey: string;
  studyName: string;
  actions: WallActions;
}) {
  return (
    <div className="group flex items-start gap-2 py-1.5" data-testid={`qs-wall-macro-${tile.id}`}>
      <span className="w-44 shrink-0 truncate text-sm font-medium" title={tile.label}>{tile.label}</span>
      {tile.bundle && (
        <span className="shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] text-muted-foreground" title="One press writes several linked observations, not this sentence.">
          linked observations
        </span>
      )}
      {tile.custom && (
        <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] ${PROVENANCE_STYLE["your-box"]}`}>
          written here
        </span>
      )}
      <span className="min-w-0 flex-1 text-xs leading-5 text-muted-foreground">{preview(tile.text)}</span>
      <div className="flex shrink-0 items-center gap-1.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
        <button
          onClick={() => actions.editMacro(tile, setKey, studyName)}
          className="text-muted-foreground hover:text-primary"
          title="Edit this macro"
          data-testid={`quick-macro-edit-${tile.id}`}
        >
          <Pencil size={12} />
        </button>
      </div>
    </div>
  );
}

/**
 * One report section of one study. Technique is the exception to the "empty
 * sections do not render" rule for a study a report can reach: a study always
 * has a technique, and its header is where the section's wording starts from, so
 * it stays available even when nothing is authored yet — unless a search is
 * running, when an empty block is noise.
 */
function SectionBlock({
  section, group, actions, alwaysShow,
}: {
  section: WallSection;
  group: WallGroup;
  actions: WallActions;
  alwaysShow: boolean;
}) {
  const entries = group.sections[section];
  if (entries.length === 0 && !alwaysShow) return null;
  return (
    <div className="border-t pt-2" data-testid={`qs-wall-section-${section}`}>
      <BlockHeader
        title={WALL_SECTION_LABEL[section]}
        count={entries.length}
        addLabel="New button"
        onAdd={() => actions.newFinding(group.name, section)}
      />
      {entries.map((e) => <BoxRow key={`b${e.box.id}`} entry={e} actions={actions} />)}
      {entries.length === 0 && (
        <p className="text-[11px] text-muted-foreground">
          Nothing writes the {WALL_SECTION_LABEL[section].toLowerCase()} for this study yet.
        </p>
      )}
    </div>
  );
}

function CardTitle({ group }: { group: WallGroup }) {
  return (
    <>
      <span className="text-sm font-semibold">{group.name}</span>
      <span className="text-[10px] text-muted-foreground">{tally(group.boxCount, "button")}</span>
      {group.protocols.length > 0 && (
        <span className="text-[10px] text-muted-foreground">· {tally(group.protocols.length, "protocol")}</span>
      )}
      {group.chips.length > 0 && (
        <span className="text-[10px] text-muted-foreground">· {tally(group.chips.length, "chip", "chips")}</span>
      )}
      {group.status === "shared" && (
        <span className="rounded-full border px-1.5 py-0.5 text-[9px] text-muted-foreground" title="The shipped catalogue files these with no region, so they are offered whatever study is open.">
          every study
        </span>
      )}
      {group.status === "hidden" && (
        <span className="rounded-full border border-amber-500/50 bg-amber-500/10 px-1.5 py-0.5 text-[9px] text-amber-700">
          study switched off
        </span>
      )}
      {group.status === "unfiled" && (
        <span className="rounded-full border border-destructive/40 bg-destructive/10 px-1.5 py-0.5 text-[9px] text-destructive">
          no study tab has this name
        </span>
      )}
    </>
  );
}

function GroupCard({
  group, tabs, actions, open, onToggle, lockedOpen, searching, macroSet,
}: {
  group: WallGroup;
  tabs: QuickStudyTab[];
  actions: WallActions;
  open: boolean;
  onToggle?: () => void;
  /** Not part of the accordion: always open, and no chevron pretending otherwise. */
  lockedOpen?: boolean;
  /** A query is live, so a block with no match in it stays off the screen. */
  searching?: boolean;
  /** The Findings macro boxes this study resolves to, if any. */
  macroSet?: WallMacroSet | null;
}) {
  const tab = group.tabId != null ? tabs.find((t) => t.id === group.tabId) ?? null : null;
  const reachable = group.status === "active" || group.status === "shared";
  const choice = group.status === "unfiled" ? filingChoicesForName(group.name, tabs) : null;
  // Technique is the one section a study always has an answer for, so an empty
  // one still gets its header — but only for a study a report can reach, and not
  // while a search is running, when an empty block is noise about nothing. A
  // misfiled name gets no header at all: a protocol filed under "Chest" is as
  // unreachable as the button it would describe.
  const showEmptyTechnique = !searching && reachable;
  const sections = WALL_SECTION_ORDER.filter((section) => (
    group.sections[section].length > 0 || (section === "technique" && showEmptyTechnique)
  ));

  return (
    <section className={`rounded-xl border bg-card shadow-sm ${group.status === "hidden" ? "opacity-80" : ""}`}>
      <div className="flex flex-wrap items-center gap-2 px-4 py-2.5">
        {lockedOpen ? (
          <div className="flex flex-1 items-center gap-2 text-left">
            <CardTitle group={group} />
          </div>
        ) : (
          <button onClick={onToggle} className="flex flex-1 items-center gap-2 text-left" aria-expanded={open} data-testid={`qs-wall-toggle-${group.key}`}>
            {open
              ? <ChevronDown size={14} className="shrink-0 text-muted-foreground" />
              : <ChevronRight size={14} className="shrink-0 text-muted-foreground" />}
            <CardTitle group={group} />
          </button>
        )}
        {tab && group.status === "hidden" && (
          <Button size="sm" variant="outline" className="h-7 text-[11px]" onClick={() => actions.toggleTab(tab, true)}>
            Switch this study on
          </Button>
        )}
        {tab && (
          <button onClick={() => actions.editTab(tab)} className="text-muted-foreground hover:text-primary" title="Edit this study's auto-technique and baseline normals">
            <Pencil size={13} />
          </button>
        )}
        {reachable && (
          <Button size="sm" className="h-7" onClick={() => actions.newFinding(group.name)}>
            <Plus size={12} /> New button
          </Button>
        )}
      </div>

      {open && (
        <div className="space-y-3 px-4 pb-4">
          {group.status === "hidden" && (
            <p className="rounded-lg bg-muted/40 px-2.5 py-1.5 text-[11px] text-muted-foreground">
              Nobody can click {tally(group.boxCount, "button")}: the study tab is switched off, so no report ever opens
              this region. Switch it on and they appear in the workspace at once. Nothing here is deleted either way.
            </p>
          )}
          {group.status === "shared" && (
            <p className="rounded-lg bg-muted/40 px-2.5 py-1.5 text-[11px] text-muted-foreground">
              Shipped with no region, so the workspace offers them whatever study is open. Leave them be unless you want one of them in a single study.
            </p>
          )}
          {group.status === "unfiled" && (
            <div className="space-y-1.5 rounded-lg border border-destructive/30 bg-destructive/5 p-2.5">
              <p className="text-[11px] font-semibold">
                No study tab is named “{group.name}”, so {tally(group.boxCount, "button")} filed under it{" "}
                {group.boxCount === 1 ? "reaches" : "reach"} no report.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <label className="text-[11px] text-muted-foreground" htmlFor={`qs-file-${group.key}`}>
                  {choice?.proposal ? "The name matches one switched-on study:" : "Which study are these for?"}
                </label>
                <select
                  id={`qs-file-${group.key}`}
                  className="h-7 border-input bg-background rounded-md border px-2 text-xs"
                  value={choice?.proposal?.id ?? ""}
                  onChange={(e) => {
                    const picked = tabs.find((t) => t.id === Number(e.target.value));
                    if (picked) actions.fileBoxes(group.boxes, picked);
                  }}
                  data-testid={`qs-file-${group.key}`}
                >
                  <option value="">Choose a study…</option>
                  {(choice?.candidates ?? []).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
                <span className="text-[10px] text-muted-foreground">
                  {group.boxCount === 1 ? "Files it." : `Files all ${group.boxCount} of them.`} No wording changes.
                </span>
              </div>
            </div>
          )}

          {/* Protocols are not a report section — they are the source a study's
              Technique text is built from, so they head the card and the four
              sections follow in the order the report reads. */}
          {(group.protocols.length > 0 || showEmptyTechnique) && (
            <div className="border-t pt-2" data-testid="qs-wall-section-protocols">
              <BlockHeader
                title="Protocols"
                count={group.protocols.length}
                addLabel="New protocol"
                onAdd={() => actions.newProtocol(group.name)}
                onRestore={() => actions.restoreProtocolDefaults(group.name)}
                restoreTitle="Re-add / refresh the factory protocols for this study. Custom protocols are not touched."
              />
              {group.protocols.map((p, i) => (
                <ProtocolRow key={`p${p.id}`} protocol={p} list={group.protocols} index={i} actions={actions} />
              ))}
            </div>
          )}

          {sections.map((section) => (
            <SectionBlock
              key={section}
              section={section}
              group={group}
              actions={actions}
              alwaysShow={section === "technique" && showEmptyTechnique}
            />
          ))}

          {/* The Findings macro boxes the workspace puts above the editor. They
              are a second authored store, so the wall lists them under the study
              they resolve to instead of leaving them in a panel of their own —
              and says where they are saved, because that is the part an admin
              cannot infer from the screen. */}
          {macroSet && !searching && reachable && (
            <div className="border-t pt-2" data-testid="qs-wall-section-macros">
              <BlockHeader
                title="Findings macros"
                count={macroSet.tiles.length}
                addLabel="New macro"
                onAdd={() => actions.newMacro(macroSet.key, group.name)}
                onRestore={() => actions.resetMacros(macroSet.key, group.name)}
                restoreTitle="Discard this workstation's edits and show the built-in macro boxes again."
              />
              <p className="text-[11px] text-muted-foreground">
                The coloured boxes at the top of Findings in the reporting workspace — one press inserts this text at
                the cursor, with the first [bracket] selected for typing over. {tally(macroSet.tiles.length, "box")}{" "}
                for {macroSet.label}. Saved in this browser, not on the server, so this is what this workstation
                shows; the buttons above are the clinic's.
              </p>
              {macroSet.tiles.map((tile) => (
                <MacroRow key={tile.id} tile={tile} setKey={macroSet.key} studyName={group.name} actions={actions} />
              ))}
            </div>
          )}

          {(group.chips.length > 0 || (!searching && reachable)) && (
            <div className="border-t pt-2" data-testid="qs-wall-section-chips">
              <BlockHeader
                title="Clinical history chips"
                count={group.chips.length}
                addLabel="New chip"
                onAdd={() => actions.newChip(group.name)}
                onRestore={() => actions.restoreChipDefaults(group.name)}
                restoreTitle="Re-add / refresh the factory clinical-history chips for this study. Custom chips are not touched."
              />
              {group.chips.map((c, i) => (
                <ChipRow key={c.id} chip={c} list={group.chips} index={i} actions={actions} />
              ))}
            </div>
          )}

          {group.measurements.length > 0 && (
            <div className="border-t pt-2" data-testid="qs-wall-section-measurements">
              <BlockHeader
                title="Measurements"
                count={group.measurements.length}
                addLabel="New measurement"
                onAdd={() => actions.newMeasurement(group.name)}
              />
              {group.measurements.map((m) => <MeasurementRow key={m.id} measurement={m} actions={actions} />)}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export default function QuickSelectWallView({
  wall, tabs, actions, macros,
}: {
  wall: QuickSelectWall;
  tabs: QuickStudyTab[];
  actions: WallActions;
  /** The Findings macro boxes per study group, keyed by `group.key`. */
  macros?: Record<string, WallMacroSet>;
}) {
  const [query, setQuery] = useState("");
  // `undefined` = the admin has not chosen yet, so the first study is open and
  // the page arrives showing a report rather than 23 collapsed bars; `null` = he
  // closed it, which is a choice and must not be undone by a re-render.
  const [pickedKey, setPickedKey] = useState<string | null | undefined>(undefined);
  const [showHidden, setShowHidden] = useState(false);

  const searched = query.trim().length > 0;
  const shown = useMemo(() => filterQuickSelectWall(wall, query), [wall, query]);
  const openKey = searched ? null : pickedKey ?? wall.groups[0]?.key ?? null;

  const unfiled = shown.groups.filter((g) => g.status === "unfiled");
  const hidden = shown.groups.filter((g) => g.status === "hidden");
  const main = shown.groups.filter((g) => g.status === "active" || g.status === "shared");
  const boxCountOf = (groups: WallGroup[]) => groups.reduce((n, g) => n + g.boxCount, 0);

  const card = (group: WallGroup, lockedOpen = false) => (
    <GroupCard
      key={group.key}
      group={group}
      tabs={tabs}
      actions={actions}
      macroSet={macros?.[group.key] ?? null}
      searching={searched}
      lockedOpen={lockedOpen}
      // While searching, every study the query hit is open: a result you have to
      // click to read is the same hunt the flat list was. A locked card is never
      // closed by anything but the search it is not part of.
      open={lockedOpen || searched || openKey === group.key}
      onToggle={lockedOpen ? undefined : () => setPickedKey(openKey === group.key ? null : group.key)}
    />
  );

  return (
    <div className="space-y-3" data-testid="qs-wall">
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative">
          <Search size={13} className="absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search every button, chip and protocol…"
            className="h-8 w-72 pl-7 text-sm"
            data-testid="qs-wall-search"
          />
        </div>
        <p className="text-[11px] text-muted-foreground">
          {searched
            ? `${shown.groups.length} of ${tally(wall.groups.length, "study", "studies")} match “${query.trim()}”`
            : `${tally(wall.totalBoxCount, "button")} across ${tally(wall.reachable.length, "study", "studies")} a report can reach`}
          {wall.unreachableBoxCount > 0 && !searched
            ? ` · ${wall.unreachableBoxCount} on ${tally(wall.collapsed.length, "study", "studies")} that cannot`
            : ""}
        </p>
      </div>

      {main.map((g) => card(g))}
      {searched && main.length === 0 && unfiled.length === 0 && (
        <p className="text-sm text-muted-foreground">No button, chip or protocol in a reachable study matches “{query.trim()}”.</p>
      )}

      {/* A name no study tab answers to is a misfiling nobody chose, so it is
          shown as the decision it is: one line, one answer, no click to find it. */}
      {unfiled.length > 0 && (
        <div className="space-y-2" data-testid="qs-wall-unfiled">
          <h4 className="text-sm font-semibold">
            {tally(boxCountOf(unfiled), "button")} {boxCountOf(unfiled) === 1 ? "is" : "are"} filed under a study name no tab has
          </h4>
          <p className="text-[11px] text-muted-foreground">
            {unfiled.length === 1 ? "One study name" : `${unfiled.length} study names`} in the button list that no study tab
            answers to — the buttons filed under {unfiled.length === 1 ? "it" : "them"} cannot open in any report. Pick the
            study for each: they go into the workspace on the next report, and not a word of their text changes.
          </p>
          {unfiled.map((g) => card(g, true))}
        </div>
      )}

      {/* A switched-off study is the opposite case: the clinic turned it off on
          purpose, its wording is safe, and it belongs behind a box that opens. */}
      {hidden.length > 0 && (
        <div className="rounded-xl border border-dashed bg-muted/20 p-3 space-y-3">
          <button
            className="flex items-center gap-2 text-sm font-semibold"
            onClick={() => setShowHidden((v) => !v)}
            aria-expanded={showHidden}
            data-testid="qs-wall-hidden-toggle"
          >
            {showHidden || searched
              ? <ChevronDown size={14} className="shrink-0" />
              : <ChevronRight size={14} className="shrink-0" />}
            {tally(hidden.length, "study", "studies")} switched off
            <span className="text-[11px] font-normal text-muted-foreground">
              ({tally(boxCountOf(hidden), "button")})
            </span>
          </button>
          {!(showHidden || searched) && (
            <p className="text-[11px] text-muted-foreground">
              Their buttons are authored and waiting — nothing here is deleted either way. Open this to read them, or to
              switch the study back on.
            </p>
          )}
          {(showHidden || searched) && hidden.map((g) => card(g))}
        </div>
      )}
    </div>
  );
}
