/**
 * PR 2 — one AI action, and the two halves of it must mean the same thing.
 *
 * `composeIntent.ts` exists twice: the server's copy decides the mode that runs,
 * the client's copy decides the sentence on the button and in "what will be
 * sent". That duplication is deliberate (a browser cannot await a round trip to
 * label its own control) and it is only safe while the two agree, so this file
 * feeds BOTH the same snapshots and refuses the smallest divergence — exactly how
 * `normalTemplateProvenance.test.ts` pins `isProvisionalNormalTemplate` and
 * `composeStudyContext.test.ts` pins the hash canon.
 *
 * The cases are not arbitrary: each one is a line of the owner's PR 2 spec.
 *  - findings only → organise and polish
 *  - images only → analyse images
 *  - findings + images → analyse, compare and consolidate
 *  - nothing → refuse, and say why
 * plus the case that makes "nothing" mean something: a Complete-Normal format
 * auto-inserts a dozen rows, the page looks full, and there is still nothing a
 * model may compose from.
 */
import { describe, expect, it } from "vitest";
import {
  composeIntentLine as clientLine,
  countConfirmedObservations as clientCountConfirmed,
  hasAuthoredNarrative as clientHasAuthored,
  resolveComposeIntent as clientResolve,
} from "@/lib/reportComposer/composeIntent";
import { mapInsertSourceToComposeSource } from "@/lib/reportComposer/composeObservations";
import { normalizeForDedupe, type InsertSource } from "@/lib/reportFieldMerge";
import {
  NORMAL_TEMPLATE_SENTENCE_SOURCES as serverTemplateSources,
  composeIntentEvidence as serverEvidence,
  composeIntentLine as serverLine,
  countConfirmedObservations as serverCountConfirmed,
  hasAuthoredNarrative as serverHasAuthored,
  resolveComposeIntent as serverResolve,
} from "../../../../api-server/src/lib/reportComposer/composeIntent";
import type { ComposeObservation, ComposerInputSnapshot } from "@/lib/reportComposer/types";

const finding = (over: Partial<ComposeObservation> = {}): ComposeObservation => ({
  concept: "disc_contour",
  source: "quick-select",
  findingsText: "Posterior disc protrusion at L4-L5, left paramedian.",
  region: "LS Spine",
  level: "L4-L5",
  laterality: "left",
  ...over,
});

const scaffold = (n: number): ComposeObservation[] =>
  Array.from({ length: n }, (_, i) => ({
    concept: `normal_${i + 1}`,
    source: "normal-template" as const,
    role: "baseline" as const,
    findingsText: `Normal statement ${i + 1}.`,
  }));

const img = (keyImageId: number) => ({ keyImageId, caption: `Series ${keyImageId}` });

/**
 * The Findings/Impression boxes of a study nobody has written into, as the
 * Complete-Normal format leaves them, with the workspace's own per-sentence
 * attribution beside them. Keyed with `normalizeForDedupe` — the real producer's
 * keyer — so a resolver that normalized a sentence a different way would look at
 * an empty map entry and call the template's prose authored.
 */
const TEMPLATE_LINES = [
  "Normal lumbar lordosis is maintained.",
  "L4-L5: No significant disc bulge or protrusion is seen.",
];
const TEMPLATE_IMPRESSION = "Normal MRI of the lumbosacral spine.";

const provenanceOf = (lines: string[]): Record<string, string[]> =>
  Object.fromEntries(lines.map((line) => [normalizeForDedupe(line), ["template"]]));

const templateProse = (over: Partial<ComposerInputSnapshot> = {}): ComposerInputSnapshot => ({
  findings: TEMPLATE_LINES.join("\n"),
  impression: TEMPLATE_IMPRESSION,
  fieldProvenanceSummary: {
    findings: provenanceOf(TEMPLATE_LINES),
    impression: provenanceOf([TEMPLATE_IMPRESSION]),
  },
  ...over,
});

/** Every member of the client's `InsertSource` union, as the composer sees it. */
const ALL_INSERT_SOURCES: InsertSource[] = [
  "manual", "quick-select", "quick-findings", "protocol", "template", "quick-normal",
  "template-a", "template-b", "structured-template", "structured-template-candidate",
  "macro", "abnormal-pattern", "companion", "ai-draft", "radiologist-voice", "system",
];

/** Synthetic studies only — no name, no accession, no real report text. */
const CASES: Array<[string, ComposerInputSnapshot]> = [
  ["empty report", {}],
  ["whitespace findings", { findings: "   \n  " }],
  ["prose only", { findings: "Mild lumbar spondylosis with a left paramedian disc protrusion." }],
  ["impression only", { impression: "Early degenerative change." }],
  ["recommendation only", { recommendation: "Clinical correlation." }],
  ["one confirmed observation", { observations: [finding()] }],
  ["template scaffolding only", { observations: scaffold(12) }],
  ["scaffolding plus a real finding", { observations: [...scaffold(12), finding()] }],
  [
    "confirmed row with blank wording",
    { observations: [{ concept: "x", findingsText: "   ", source: "manual" }] },
  ],
  ["images only", { selectedKeyImages: [img(1), img(2)] }],
  [
    "findings and images",
    { findings: "Left paramedian disc protrusion L4-L5.", selectedKeyImages: [img(1)] },
  ],
  [
    "observations and images",
    { observations: [finding()], selectedKeyImages: [img(7), img(8), img(9)] },
  ],
  [
    "scaffolding and images (no confirmed finding)",
    { observations: scaffold(12), selectedKeyImages: [img(4)] },
  ],
  // Rule 1 in its prose form: the format wrote the boxes, the map says so, and
  // there is still nothing a model may compose from.
  ["template prose only", templateProse()],
  [
    "template prose plus a hand-typed sentence",
    templateProse({
      findings: `${TEMPLATE_LINES.join("\n")}\nThere is a C5-C6 disc herniation.`,
      fieldProvenanceSummary: {
        findings: {
          ...provenanceOf(TEMPLATE_LINES),
          [normalizeForDedupe("There is a C5-C6 disc herniation.")]: ["manual"],
        },
        impression: provenanceOf([TEMPLATE_IMPRESSION]),
      },
    }),
  ],
  [
    "template prose the map does not mention",
    templateProse({
      fieldProvenanceSummary: { findings: provenanceOf(TEMPLATE_LINES) },
    }),
  ],
  ["template prose with no attribution at all", { findings: TEMPLATE_LINES.join("\n") }],
  [
    "template prose plus baseline rows only",
    templateProse({ observations: scaffold(12) }),
  ],
  [
    "template prose plus one confirmed finding row",
    templateProse({ observations: [finding()] }),
  ],
  ["template prose plus one image", templateProse({ selectedKeyImages: [img(3)] })],
  [
    "explicit TEXT_ONLY still carrying images",
    { findings: "Text.", aiMode: "TEXT_ONLY", selectedKeyImages: [img(1)] },
  ],
  ["empty image list", { findings: "Text.", selectedKeyImages: [] }],
];

describe("PR 2 — the client and server intent resolvers are one rule", () => {
  it.each(CASES)("both mirrors answer identically for: %s", (_name, snapshot) => {
    const client = clientResolve(snapshot);
    const server = serverResolve(snapshot as never);
    expect(client).toEqual(server);
    expect(clientLine(client)).toBe(serverLine(server));
    expect(clientCountConfirmed(snapshot)).toBe(serverCountConfirmed(snapshot as never));
  });

  it("the four spec arms land on the four bases", () => {
    expect(clientResolve({ findings: "Text." }).action).toBe("organise_and_polish");
    expect(clientResolve({ selectedKeyImages: [img(1)] }).action).toBe("analyse_images");
    expect(
      clientResolve({ findings: "Text.", selectedKeyImages: [img(1)] }).action,
    ).toBe("analyse_compare_consolidate");
    expect(clientResolve({ observations: scaffold(12) }).action).toBe("refuse");
  });

  it("images decide the mode, because a text-only run cannot see them", () => {
    expect(clientResolve({ findings: "Text.", selectedKeyImages: [img(1)] }).aiMode)
      .toBe("SELECTED_IMAGES");
    expect(clientResolve({ findings: "Text." }).aiMode).toBe("TEXT_ONLY");
    // The resolver reports what the CONTENT implies. A human's explicit
    // TEXT_ONLY + frozen images is honoured by `enqueueComposeJob`, which never
    // consults this for an explicit request — the mode below is the suggestion,
    // not an override, and it is why the server keeps `modeSource` separate.
    expect(clientResolve({ findings: "Text.", aiMode: "TEXT_ONLY", selectedKeyImages: [img(1)] }).aiMode)
      .toBe("SELECTED_IMAGES");
  });

  it("a template-complete report is refused, not drafted", () => {
    const intent = clientResolve({ findings: "Ventricles are normal.", observations: scaffold(12) });
    // Narrative prose is prose: it composes. The refusal is for the state where
    // NOTHING was written by a person at all.
    expect(intent.basis).toBe("findings_only");
    expect(clientResolve({ observations: scaffold(12) }).basis).toBe("nothing_to_compose");
    expect(clientResolve({}).basis).toBe("nothing_to_compose");
  });

  it("the refusal sentence names the next step instead of staying silent", () => {
    expect(clientLine(clientResolve({}))).toMatch(/Nothing to compose/i);
    expect(clientLine(clientResolve({}))).toMatch(/add findings or select an image/i);
  });

  it("the label counts what it says it will use", () => {
    const both = clientResolve({
      observations: [...scaffold(12), finding()],
      selectedKeyImages: [img(1), img(2)],
    });
    const line = clientLine(both);
    expect(line).toContain("1 observation");
    expect(line).toContain("2 selected images");
    expect(line).toMatch(/compare with/i);
    expect(line).toMatch(/consolidate/i);
    // The scaffold never appears as a count of findings nobody confirmed.
    expect(line).not.toContain("13");
  });

  it("template prose is scaffolding in either mirror, and the refusal says who wrote it", () => {
    const client = clientResolve(templateProse());
    const server = serverResolve(templateProse() as never);
    expect(clientHasAuthored(templateProse())).toBe(false);
    expect(serverHasAuthored(templateProse() as never)).toBe(false);
    expect(client.basis).toBe("nothing_to_compose");
    expect(server.basis).toBe(client.basis);
    // `templateProseOnly` is what tells the panel this radiologist is looking at a
    // full Findings box, so the sentence it shows names the template instead of
    // telling him he has no findings.
    expect(client.templateProseOnly).toBe(true);
    expect(clientLine(client)).toMatch(/normal template/i);
    expect(clientLine(client)).toBe(serverLine(server));
    // A genuinely empty report keeps the original wording — the two refusals are
    // different statements and must not read the same.
    expect(clientResolve({}).templateProseOnly).toBe(false);
    expect(clientLine(clientResolve({}))).toBe(
      "Nothing to compose — add findings or select an image first.",
    );
  });

  it("attribution a person contributed is narrative, however template-like the wording", () => {
    const typed = templateProse({
      findings: `${TEMPLATE_LINES.join("\n")}\nThere is a C5-C6 disc herniation.`,
      fieldProvenanceSummary: {
        findings: {
          ...provenanceOf(TEMPLATE_LINES),
          [normalizeForDedupe("There is a C5-C6 disc herniation.")]: ["manual"],
        },
        impression: provenanceOf([TEMPLATE_IMPRESSION]),
      },
    });
    expect(clientHasAuthored(typed)).toBe(true);
    expect(serverHasAuthored(typed as never)).toBe(true);
    expect(clientResolve(typed).basis).toBe("findings_only");
    expect(clientResolve(typed).templateProseOnly).toBe(false);

    // Every origin that is not the normal template is an authored statement — a
    // tile, a dictation, a structured canvas row, a companion line, an accepted or
    // pending AI draft. `mapInsertSourceToComposeSource` draws that line for the
    // observation rows and this rule draws it for prose, and the two must not
    // disagree about the same sentence.
    for (const source of ALL_INSERT_SOURCES) {
      if (mapInsertSourceToComposeSource(source) === "normal-template") continue;
      const map = {
        findings: {
          ...provenanceOf(TEMPLATE_LINES),
          [normalizeForDedupe(TEMPLATE_LINES[0])]: [source],
        },
        impression: provenanceOf([TEMPLATE_IMPRESSION]),
      };
      const intent = clientResolve(templateProse({ fieldProvenanceSummary: map }));
      expect(intent.basis, source).toBe("findings_only");
      expect(intent.templateProseOnly, source).toBe(false);
    }
  });

  it("prose the attribution cannot explain composes, which is the fail-open half of the rule", () => {
    // No map at all: an older workstation or a hand-built request.
    expect(clientHasAuthored({ findings: TEMPLATE_LINES.join("\n") })).toBe(true);
    expect(serverHasAuthored({ findings: TEMPLATE_LINES.join("\n") } as never)).toBe(true);
    // A map that covers Findings but not the Impression the format also wrote.
    expect(clientHasAuthored(templateProse({ fieldProvenanceSummary: { findings: provenanceOf(TEMPLATE_LINES) } })))
      .toBe(true);
    // A blank report is not "template prose" — there is nothing to attribute.
    expect(clientResolve({}).templateProseOnly).toBe(false);
  });

  it("images still carry a template-only report into the image arm", () => {
    const intent = clientResolve(templateProse({ selectedKeyImages: [img(3)] }));
    expect(intent.basis).toBe("images_only");
    expect(intent.aiMode).toBe("SELECTED_IMAGES");
    expect(clientLine(intent)).toMatch(/no findings written yet/);
  });

  it("the server's normal-template token list is CARE's own classifier, token for token", () => {
    // The two mirrors share this rule with the observation adapter: a sentence
    // origin is scaffolding exactly when the row adapter would call it
    // `normal-template`. Pinned against the real switch, so adding a token there
    // without saying so here (or vice versa) fails this line rather than drifting.
    const derived = ALL_INSERT_SOURCES.filter(
      (source) => mapInsertSourceToComposeSource(source) === "normal-template",
    );
    expect([...serverTemplateSources].sort()).toEqual(derived.sort());
    expect(derived).toContain("template");
    expect(derived).toContain("system");
    // The structured canvas writes real abnormalities under these tokens, so they
    // must NEVER join the scaffolding family.
    expect(derived).not.toContain("structured-template");
    expect(derived).not.toContain("protocol");
    expect(derived).not.toContain("companion");
  });

  it("the server's provenance shape carries the same verdict the resolver gave", () => {
    const snapshot = { findings: "Text.", selectedKeyImages: [img(1), img(2)] } as never;
    const evidence = serverEvidence(snapshot);
    const intent = serverResolve(snapshot);
    expect(evidence.basis).toBe(intent.basis);
    expect(evidence.action).toBe(intent.action);
    expect(evidence.imageCount).toBe(intent.imageCount);
    // Nothing stamped the request, so the row says so rather than inventing a
    // human press.
    expect(evidence.modeSource).toBe("unknown");
    expect(evidence.dispatch).toBe("manual");
  });
});
