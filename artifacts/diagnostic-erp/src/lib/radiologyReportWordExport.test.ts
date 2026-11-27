import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { deflateSync } from "node:zlib";
import { chromium } from "playwright";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import {
  exportRadiologyReportToWord,
  parseInlineHtml,
  parseReportHtmlToBlocks,
  safeFileNamePart,
} from "./radiologyReportWordExport";
import {
  renderReportDocument, resolvePresentationTemplate, type ReportDocumentModel,
} from "../../../api-server/src/lib/reportPresentation";
import { saveAs } from "file-saver";

vi.mock("file-saver", () => ({ saveAs: vi.fn() }));
import {
  buildPreviewHtml,
  type BuildPreviewHtmlOpts,
} from "./radiologyReportPreviewHtml";

// Word export must handle every shape buildPreviewHtml() can produce.
const BASE_OPTS: BuildPreviewHtmlOpts = {
  patientName: "Ramesh Kumar",
  age: "45",
  sex: "M",
  accessionNumber: "ACC-20260726-CT-001",
  referringDoctor: "Dr. Sharma",
  studyDate: "26-Jul-2026",
  studyName: "CT Brain Plain",
  technique: "Axial CT sections of the brain were obtained.",
  clinicalHistory: "Headache x 3 days",
  findingsMap: {},
  rawFindings: "",
  useStructured: false,
  impression: [],
  recommendation: "",
  imageRefs: [],
};

/**
 * A real PNG of exactly the pixel size asked for, assembled from raw scanlines
 * the way `reportPdfGenerator.allKeyImages.test.ts` in this package already does.
 * Not sharp: sharp is a dependency of `api-server` alone, so `import("sharp")`
 * resolves on a developer machine that walks the hoisted tree but fails CI,
 * where each package sees only what it declares. The fixtures below are read for
 * their IHDR dimensions only, so the pixel content is deliberately uniform.
 */
function solidPng(width: number, height: number): string {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) raw[y * (width * 3 + 1)] = 0; // filter byte
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolour
  const crc = (b: Buffer) => {
    let c = ~0;
    for (const byte of b) {
      c ^= byte;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return ~c >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(body), 0);
    return Buffer.concat([len, body, c]);
  };
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

describe("parseInlineHtml — real segments from real escHtml() output", () => {
  test("plain text with no markup", () => {
    expect(parseInlineHtml("Normal study.")).toEqual([{ text: "Normal study.", bold: undefined, italic: undefined }]);
  });

  test("bold wraps the whole segment (findings-map label:value line)", () => {
    const segs = parseInlineHtml("<strong>Lung fields:</strong> clear");
    expect(segs[0]).toMatchObject({ text: "Lung fields:", bold: true });
    expect(segs[1]).toMatchObject({ text: " clear", bold: undefined });
  });

  test("<br/> becomes an isBreak segment, splitting multi-line findings", () => {
    const segs = parseInlineHtml("Line one<br/>Line two<br/>Line three");
    expect(segs.map((s) => s.isBreak ? "<BR>" : s.text)).toEqual(["Line one", "<BR>", "Line two", "<BR>", "Line three"]);
  });

  test("em WITH attributes is recognized — buildPreviewHtml's actual empty-findings placeholder", () => {
    // buildPreviewHtml's real literal output for "no findings entered" is
    // `<em style='color:#aaa;'>…</em>` — an ATTRIBUTED <em>, not a bare one.
    // A bare-tag-only pattern leaves the whole opening tag as literal text,
    // so a draft exported before findings are filled in — the single most
    // common moment to export — would show a raw `<em style=...>` tag to
    // the reader instead of italic text. This is the regression guard for
    // that bug (caught by this test during development, then fixed).
    const segs = parseInlineHtml("<em style='color:#aaa;'>No findings entered.</em>");
    expect(segs).toEqual([{ text: "No findings entered.", bold: undefined, italic: true }]);
  });

  test("bare em (the impression placeholder's actual shape) is also recognized", () => {
    const segs = parseInlineHtml("<em>Draft impression — not verified.</em>");
    expect(segs).toEqual([{ text: "Draft impression — not verified.", bold: undefined, italic: true }]);
  });

  test("HTML entities from escHtml() are decoded back to real characters", () => {
    const segs = parseInlineHtml("Ref &amp; Sons &lt;attn&gt; &quot;Dr&quot; &nbsp;A&nbsp;B");
    expect(segs[0].text).toBe('Ref & Sons <attn> "Dr"  A B');
  });
});

describe("parseReportHtmlToBlocks — against a faithful mirror of buildPreviewHtml()", () => {
  test("raw (non-structured) findings with a plain impression", () => {
    const html = buildPreviewHtml({
      ...BASE_OPTS,
      rawFindings: "No acute intracranial hemorrhage.\nVentricles normal.",
      impression: ["No acute abnormality"],
      impressionStyle: "plain",
      recommendation: "Clinical correlation advised.",
    });
    const blocks = parseReportHtmlToBlocks(html);

    // Document order: the NAME/AGE/SEX/ACC and REF-BY/DATE header lines are
    // two plain <p> paragraphs BEFORE the <h2> study-name heading — the
    // patient header is not itself a heading block.
    const studyHeading = blocks.find((b) => b.type === "heading1");
    expect(studyHeading).toMatchObject({ type: "heading1", text: "CT Brain Plain" });
    const headings = blocks.filter((b) => b.type === "heading2").map((b) => (b as { text: string }).text);
    expect(headings).toEqual(["TECHNIQUE", "CLINICAL HISTORY", "FINDINGS / OBSERVATION", "IMPRESSION", "RECOMMENDATION"]);

    const findingsPara = blocks.find(
      (b) => b.type === "paragraph" && (b as { segments: { text: string }[] }).segments.some((s) => s.text.includes("Ventricles normal")),
    );
    expect(findingsPara, "the raw multi-line findings text must survive intact").toBeTruthy();
    // The \n between the two sentences became <br/> in buildPreviewHtml — must
    // round-trip as an isBreak segment, not vanish or merge the lines.
    const segs = (findingsPara as { segments: { isBreak?: boolean }[] }).segments;
    expect(segs.some((s) => s.isBreak)).toBe(true);

    const impressionPara = blocks.find(
      (b) => b.type === "paragraph" && (b as { segments: { text: string }[] }).segments.some((s) => s.text.includes("No acute abnormality")),
    );
    expect(impressionPara).toBeTruthy();
  });

  test("structured findings (findingsMap) render each region as its own paragraph, abnormal bolded", () => {
    const html = buildPreviewHtml({
      ...BASE_OPTS,
      useStructured: true,
      findingsMap: {
        "Lung Fields": { normal: true, text: "" },
        "Cardiac Silhouette": { normal: false, text: "Mildly enlarged." },
      },
      impression: ["Mild cardiomegaly"],
      impressionStyle: "bulleted",
    });
    const blocks = parseReportHtmlToBlocks(html);

    // Region labels go through fmtHeading(label, "all_caps") (the default
    // headingCase) before rendering, so the printed text is "LUNG FIELDS",
    // not "Lung Fields".
    const paragraphs = blocks.filter((b) => b.type === "paragraph") as Array<{ type: "paragraph"; segments: { text: string; bold?: boolean }[] }>;
    const lungPara = paragraphs.find((p) => p.segments.some((s) => s.text.includes("LUNG FIELDS")));
    expect(lungPara, "normal region must still print its own line").toBeTruthy();
    expect(lungPara!.segments.some((s) => s.text.includes("Normal."))).toBe(true);

    const cardiacPara = paragraphs.find((p) => p.segments.some((s) => s.text.includes("Mildly enlarged")));
    expect(cardiacPara, "abnormal region text must survive").toBeTruthy();
    expect(cardiacPara!.segments.some((s) => s.bold), "abnormal finding text is bolded in the source HTML").toBe(true);

    const impressionList = blocks.find((b) => b.type === "list") as { type: "list"; ordered: boolean; items: { text: string }[][] } | undefined;
    expect(impressionList, "bulleted impression must parse as a list block").toBeTruthy();
    expect(impressionList!.ordered).toBe(false);
    expect(impressionList!.items[0].map((s) => s.text).join("")).toContain("Mild cardiomegaly");
  });

  test("numbered impression style parses as an ordered list", () => {
    const html = buildPreviewHtml({
      ...BASE_OPTS,
      impression: ["Finding A", "Finding B"],
      impressionStyle: "numbered",
    });
    const blocks = parseReportHtmlToBlocks(html);
    const list = blocks.find((b) => b.type === "list") as { type: "list"; ordered: boolean; items: unknown[][] } | undefined;
    expect(list).toBeTruthy();
    expect(list!.ordered).toBe(true);
    expect(list!.items).toHaveLength(2);
  });

  test("key images render as a list block, ordered by displayOrder, KEY images marked", () => {
    const html = buildPreviewHtml({
      ...BASE_OPTS,
      imageRefs: [
        { displayOrder: 1, description: "Sagittal T2", isKeyImage: false },
        { displayOrder: 0, description: "Axial mid-ventricle", isKeyImage: true },
      ],
    });
    const blocks = parseReportHtmlToBlocks(html);
    const imagesHeading = blocks.find((b) => b.type === "heading2" && (b as { text: string }).text.includes("KEY IMAGES"));
    expect(imagesHeading).toBeTruthy();
    const list = blocks.find((b) => b.type === "list") as { type: "list"; items: { text: string }[][] } | undefined;
    expect(list).toBeTruthy();
    // Sorted by displayOrder, so the isKeyImage:true item (displayOrder 0)
    // comes first and is marked "(KEY)", even though it was passed second.
    const itemTexts = list!.items.map((item) => item.map((s) => s.text).join(""));
    expect(itemTexts[0]).toContain("Image 1 (KEY): Axial mid-ventricle");
    expect(itemTexts[1]).toContain("Image 2: Sagittal T2");
  });

  test("section-heading and study-title-bar from the print renderer are parsed", () => {
    const html = `<div class="study-title-bar">MRI CERVICAL SPINE</div>
      <div class="section-heading">Technique</div><p>T1W and T2W sagittal.</p>
      <div class="section-heading">Findings</div><p>Cervical lordosis maintained.</p>`;
    const blocks = parseReportHtmlToBlocks(html);
    expect(blocks.find((b) => b.type === "heading1")).toMatchObject({ text: "MRI CERVICAL SPINE" });
    expect(blocks.filter((b) => b.type === "heading2").map((b) => (b as { text: string }).text))
      .toEqual(["Technique", "Findings"]);
  });

  test("section dividers (<hr>) between header/body/footer are preserved", () => {
    const html = buildPreviewHtml(BASE_OPTS);
    const blocks = parseReportHtmlToBlocks(html);
    // Three: after the patient-header block, after clinical history (before
    // Findings), and near the footer before the disclaimer line.
    const dividerCount = blocks.filter((b) => b.type === "divider").length;
    expect(dividerCount, "buildPreviewHtml emits exactly three <hr> separators").toBe(3);
  });

  test("an empty draft still produces a complete, non-crashing document with real placeholder text (not raw tags)", () => {
    const html = buildPreviewHtml(BASE_OPTS);
    const blocks = parseReportHtmlToBlocks(html);
    expect(blocks.length).toBeGreaterThan(5);

    const paragraphs = blocks.filter((b) => b.type === "paragraph") as Array<{ type: "paragraph"; segments: { text: string; italic?: boolean }[] }>;
    const findingsPlaceholder = paragraphs.find((p) => p.segments.some((s) => s.text.includes("No findings entered")));
    const impressionPlaceholder = paragraphs.find((p) => p.segments.some((s) => s.text.includes("Draft impression")));

    expect(findingsPlaceholder, "empty-findings placeholder must appear as real text").toBeTruthy();
    expect(impressionPlaceholder, "empty-impression placeholder must appear as real text").toBeTruthy();
    // The regression this guards: neither placeholder's text may contain a
    // literal, unparsed HTML tag — that would mean the attributed <em> leaked
    // through as visible text in the exported document.
    for (const p of [findingsPlaceholder!, impressionPlaceholder!]) {
      for (const seg of p.segments) expect(seg.text).not.toMatch(/[<>]/);
    }
    expect(findingsPlaceholder!.segments.some((s) => s.italic)).toBe(true);
    expect(impressionPlaceholder!.segments.some((s) => s.italic)).toBe(true);
  });
});

describe("safeFileNamePart", () => {
  test("strips characters that are unsafe in a filename", () => {
    expect(safeFileNamePart("Ramesh Kumar / CT Brain: 2026-07-26")).toBe("Ramesh_Kumar_CT_Brain_2026-07-26");
  });

  test("never returns an empty string", () => {
    expect(safeFileNamePart("///???")).toBe("report");
  });

  test("caps length so a pathological name cannot break a downstream file write", () => {
    const long = "a".repeat(500);
    expect(safeFileNamePart(long).length).toBeLessThanOrEqual(80);
  });
});

describe("Word export letterpad + body fonts (clinic sample contract)", () => {
  test("body TextRuns use 12pt (size 24) and workspace always requests physical letterpad", () => {
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const { resolve } = require("node:path") as typeof import("node:path");
    const wordSrc = readFileSync(resolve(__dirname, "./radiologyReportWordExport.ts"), "utf8");
    // Phase 3: Word export lives in useWorkspaceExportShare.
    const workspaceSrc = [
      readFileSync(resolve(__dirname, "../pages/RadiologyReportingWorkspace.tsx"), "utf8"),
      readFileSync(
        resolve(__dirname, "../hooks/radiology-workspace/useWorkspaceExportShare.ts"),
        "utf8",
      ),
    ].join("\n");
    // Body paragraphs / list items must set half-points explicitly (Word default
    // ~11pt looked tiny next to the clinic CT Brain .doc sample). The third
    // argument is the impression's bold override, so the pin is on the size, not
    // on the call being argument-exact.
    //
    // Since the ± steps the size is `wordBodySizeHp(format)`, which returns the
    // same 24 at no steps, so what this guard actually protects is unchanged: a
    // call that drops the size argument altogether and inherits Word's default.
    // `pinned ?` is the signature/closing-statement branch, which holds the base
    // size while the prose around it steps, so it is listed as a shape rather
    // than folded into a loose `[^,)]` wildcard — that would go green on any
    // second argument, including one that is not a size. The bytes themselves are
    // pinned by `radiologyReportWordExport.approvedSize.test.ts`, which reads
    // `<w:sz>` out of a produced .docx.
    expect(wordSrc).toMatch(/runsFor\(block\.segments,\s*(?:pinned \? WORD_BODY_SIZE_HP : bodyHp|24|WORD_BODY_SIZE_HP|bodyHp)\b[,)]/);
    // List items are built twice — once for a numbered impression, once for a
    // bullet — and a single `toMatch` is satisfied by either, which is how a
    // mutation that stripped the size from ONE of them stayed green. So the rule
    // is per call site: every `runsFor(item,` must be followed by an explicit
    // size, and the count is read off the file rather than hardcoded, so adding a
    // third branch cannot silently re-open the hole.
    const itemCalls = (wordSrc.match(/runsFor\(item,/g) ?? []).length;
    expect(itemCalls).toBeGreaterThan(0);
    const itemSized = (
      wordSrc.match(/runsFor\(item,\s*(?:24|WORD_BODY_SIZE_HP|bodyHp)\b[,)]/g) ?? []
    ).length;
    expect(itemSized).toBe(itemCalls);
    expect(wordSrc).toMatch(/convertMillimetersToTwip\(42\)/);
    // Word is the pad's copy, so its header space stays empty whatever the
    // Header ON/OFF switch says. The switch still drives the PDF and screen
    // doors, which print on plain paper and must carry the letterhead
    // themselves. Owner ruling 2026-11-22, reversing the earlier wiring
    // (`physicalLetterpad: !showLetterpadHeader`), which put a second CARE logo
    // under the one the clinic's letter-pad already has printed — measured in
    // his export as a 1 in top margin plus an embedded word/header1.xml.
    // Plain paper is reachable now, but only through Word's own paper switch,
    // whose default is the pad — so Word still may never be tied to the
    // `showLetterpadHeader` boolean the PDF door writes.
    expect(workspaceSrc).toMatch(/physicalLetterpad:\s*readWordPaper\(\)\s*===\s*"pad"/);
    expect(workspaceSrc).not.toMatch(/physicalLetterpad:\s*!showLetterpadHeader/);
    expect(workspaceSrc).not.toMatch(/physicalLetterpad:\s*showLetterpadHeader\b/);
  });
});

/**
 * The sheet a referrer keeps has to say which examination it is. Print and PDF both
 * draw UHID + ACCESSION; the .docx is the artefact the clinic actually edits and
 * re-sends, so the same two identifiers have to be in the file it produces — read
 * out of the packed archive, not out of the options object.
 */
describe("the .docx carries the study identifiers", () => {
  const require = createRequire(import.meta.url);
  const JSZip = createRequire(require.resolve("docx"))("jszip");
  const HTML = "<h3>FINDINGS</h3><p>Ventricles normal. No acute hemorrhage.</p>";

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(saveAs).mockClear();
  });

  async function parts(opts: Parameters<typeof exportRadiologyReportToWord>[2]) {
    vi.stubGlobal("Image", class {
      naturalWidth = 1;
      naturalHeight = 1;
      onload: (() => void) | null = null;
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    });
    await exportRadiologyReportToWord(HTML, "identifier-check", opts);
    expect(saveAs).toHaveBeenCalledTimes(1);
    const [blob] = vi.mocked(saveAs).mock.calls[0];
    const archive = await JSZip.loadAsync(await (blob as Blob).arrayBuffer());
    const document = await archive.file("word/document.xml").async("string");
    const headerName = Object.keys(archive.files).find((n) => /^word\/header\d*\.xml$/.test(n));
    const header = headerName ? await archive.file(headerName).async("string") : "";
    // Word splits a label and its value into separate runs; join the text first.
    const text = (xml: string) =>
      (xml.match(/<w:t[^>]*>([^<]*)<\/w:t>/g) ?? []).map((t) => t.replace(/<[^>]+>/g, "")).join(" ")
        .replace(/\s+/g, " ").trim();
    return { document: text(document), header: text(header), headerPart: !!headerName };
  }

  const demography = {
    patientName: "Ramesh Kumar", age: "45", sex: "M",
    referringDoctor: "Dr. Sharma", studyDate: "26-Jul-2026",
  };

  test("UHID and accession number are written, each once", async () => {
    const { document, header } = await parts({
      ...demography, uhid: "SYNP0014", accessionNumber: "SYNRC6314", physicalLetterpad: true,
    });
    const all = `${document} ${header}`;
    expect(all).toContain("UHID: SYNP0014");
    expect(all).toContain("ACCESSION: SYNRC6314");
    expect(all.match(/UHID:/g)).toHaveLength(1);
    expect(all.match(/ACCESSION:/g)).toHaveLength(1);
    // The four cells the clinic already reads are untouched by the new row.
    expect(all).toContain("NAME: RAMESH KUMAR");
  });

  test("an identifier the record does not have prints as nothing, never as a bare label", async () => {
    const { document, header } = await parts({
      ...demography, uhid: "", accessionNumber: "", physicalLetterpad: true,
    });
    const all = `${document} ${header}`;
    expect(all).not.toContain("UHID:");
    expect(all).not.toContain("ACCESSION:");
    expect(all).toContain("NAME: RAMESH KUMAR");
  });

  test("only one identifier survives when the print HTML already drew it", async () => {
    // `finalizePrintPreviewHtml` patches the client demography block over the
    // server's, identifiers included. Word re-renders them in its own header, so a
    // parsed copy must be dropped rather than printed twice on one sheet.
    const html = "<p>UHID: SYNP0014</p><p>ACCESSION: SYNRC6314</p>" + HTML;
    const { all } = await exportCapture(html);
    expect(all.match(/UHID:/g)).toHaveLength(1);
    expect(all.match(/ACCESSION:/g)).toHaveLength(1);
  });

  test("the draft preview's own identity table prints once, on either sheet", async () => {
    // The Word door for a draft parses `buildPreviewHtml()` — the HTML the screen
    // shows. Its canonical demography header is a `<table>` carrying the name,
    // age/sex, referring doctor and the identifiers, and until it was classed as
    // page furniture the parser read it as report content, so Word printed it next
    // to the exporter's own identity block: two NAME rows, two AGE/SEX rows, two
    // REFD. BY rows on one sheet (owner screenshot, 2026-11-22). The header is the
    // screen's copy of the letterhead, and Word draws its own, so exactly one of
    // each has to survive — whichever sheet he chose.
    const html = buildPreviewHtml(BASE_OPTS);
    for (const physicalLetterpad of [true, false]) {
      const { all } = await exportCapture(html, physicalLetterpad);
      // The exporter's own grid, once — and the screen's spelling ("REF. BY:")
      // nowhere, because that copy is the header the exporter replaced.
      expect(all.match(/RAMESH KUMAR/g)).toHaveLength(1);
      expect(all.match(/NAME: RAMESH KUMAR/g)).toHaveLength(1);
      expect(all.match(/AGE\/SEX:/g)).toHaveLength(1);
      expect(all.match(/REFD\. BY:/g)).toHaveLength(1);
      expect(all.match(/DATE:/g)).toHaveLength(1);
      expect(all).not.toContain("REF. BY:");
    }
  });

  test("Header ON embeds the hospital letterhead in the page header", async () => {
    const { header, headerPart, document } = await parts({
      ...demography, uhid: "SYNP0014", accessionNumber: "SYNRC6314", physicalLetterpad: false,
    });
    expect(headerPart).toBe(true);
    expect(header).toContain("Phone: 75490 99099, 99734 97200");
    expect(header).toContain("www.caredeoghar.com");
    expect(header).toContain("UHID: SYNP0014");
    // With the chrome in the page header the body carries the report, not a second
    // demography block.
    expect(document).not.toContain("NAME: RAMESH KUMAR");
  });

  test("Header OFF keeps the pre-printed letter-pad layout", async () => {
    const { headerPart, document } = await parts({
      ...demography, uhid: "SYNP0014", accessionNumber: "SYNRC6314", physicalLetterpad: true,
    });
    expect(headerPart).toBe(false);
    expect(document).toContain("NAME: RAMESH KUMAR");
    expect(document).toContain("UHID: SYNP0014");
  });

  async function exportCapture(html: string, physicalLetterpad = true) {
    vi.stubGlobal("Image", class {
      naturalWidth = 1;
      naturalHeight = 1;
      onload: (() => void) | null = null;
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    });
    vi.mocked(saveAs).mockClear();
    await exportRadiologyReportToWord(html, "duplicate-check", {
      ...demography, uhid: "SYNP0014", accessionNumber: "SYNRC6314", physicalLetterpad,
    });
    const [blob] = vi.mocked(saveAs).mock.calls[0];
    const archive = await JSZip.loadAsync(await (blob as Blob).arrayBuffer());
    // Word splits a label and its value into separate runs, and the identity can
    // live in the body (pad) or in the page header (plain paper), so read both
    // parts and join the runs before counting.
    const text = (xml: string) =>
      (xml.match(/<w:t[^>]*>([^<]*)<\/w:t>/g) ?? []).map((t) => t.replace(/<[^>]+>/g, "")).join(" ")
        .replace(/\s+/g, " ").trim();
    const document = text(await archive.file("word/document.xml").async("string"));
    const headerName = Object.keys(archive.files).find((n) => /^word\/header\d*\.xml$/.test(n));
    const header = headerName ? text(await archive.file(headerName).async("string")) : "";
    return { document, header, all: `${document} ${header}` };
  }
});

describe("real Word archive preserves the server's signature and image evidence", () => {
  // Reuse docx's installed ZIP reader without adding a test-only dependency.
  const require = createRequire(import.meta.url);
  const JSZip = createRequire(require.resolve("docx"))("jszip");
  const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBz0AAAAASUVORK5CYII=";
  const keyImages = [{ src: PNG, caption: "Axial key image" }];
  const model: ReportDocumentModel = {
    reportNumber: "SYNTHETIC-WORD", studyTitle: "CT BRAIN", typeLabel: "RADIOLOGY",
    statusLabel: "SIGNED", clinic: { name: "Synthetic clinic" }, patientRows: [],
    bodyHtml: "<h3>FINDINGS</h3><p>No acute hemorrhage. Ventricles normal.</p>",
    keyImages: keyImages.map((image) => ({ ...image, displayOrder: 0 })),
    signatures: [{
      name: "Dr. O'Neil & Rao", qualification: 'MD (Radiology) & DNB "Gold"',
      role: "Consultant radiologist", registrationNo: "REG-123/XY",
      label: "Signed: ", whenLabel: "21 Oct 2026, 14:35 IST",
    }],
    stamp: { kind: "verified", label: "SIGNED" }, generatedAtLabel: "",
  };
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(saveAs).mockClear();
  });

  async function documentXml(html: string): Promise<string> {
    // Only the browser image probe and download are mocked, not docx/Packer.
    vi.stubGlobal("Image", class {
      naturalWidth = 1;
      naturalHeight = 1;
      onload: (() => void) | null = null;
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    });
    await exportRadiologyReportToWord(html, "synthetic-report", { physicalLetterpad: true, keyImages });
    expect(saveAs).toHaveBeenCalledTimes(1);
    const [blob, filename] = vi.mocked(saveAs).mock.calls[0];
    expect(filename).toBe("synthetic-report.docx");
    expect(blob).toBeInstanceOf(Blob);
    const archive = await JSZip.loadAsync(await (blob as Blob).arrayBuffer());
    const xml = await archive.file("word/document.xml").async("string");
    expect(xml).toContain("No acute hemorrhage. Ventricles normal.");
    expect(xml).toContain("Axial key image");
    expect(xml.match(/<w:drawing>/g)).toHaveLength(1);
    expect(xml).toContain("<a:blip r:embed=");
    expect(Object.keys(archive.files).some((name) => name.startsWith("word/media/") && name.endsWith(".png"))).toBe(true);
    return xml;
  }

  test("premium server HTML exports its signer, qualification, registration and timestamp", async () => {
    const html = renderReportDocument(model, resolvePresentationTemplate("care-premium"));
    expect(html).toContain('class="signame"');
    expect(html).toContain('class="sigmeta sigwhen"');
    const xml = await documentXml(html);
    expect(xml).toContain("Dr. O&apos;Neil &amp; Rao");
    expect(xml).toContain("MD (Radiology) &amp; DNB &quot;Gold&quot;");
    expect(xml).toContain("Consultant radiologist");
    expect(xml).toContain("Reg. No: REG-123/XY");
    expect(xml).toContain("Signed: 21 Oct 2026, 14:35 IST");
    expect(xml.match(/21 Oct 2026, 14:35 IST/g)).toHaveLength(1);
    expect(xml).not.toContain("NOT SIGNED");
    expect(xml).not.toMatch(/&lt;\/?(?:div|span|strong)\b/);
  });

  test.each(["care-premium", "care-classic"])("%s unsigned renderer marker survives without any signer", async (templateId) => {
    // Deliberately leave signatures populated: the server withholds them.
    const html = renderReportDocument({ ...model, signerUnsigned: true }, resolvePresentationTemplate(templateId));
    expect(html).toContain('class="signot">NOT SIGNED');
    const xml = await documentXml(html);
    expect(xml).toContain("NOT SIGNED");
    expect(xml).not.toContain("O&apos;Neil");
    expect(xml).not.toContain("REG-123/XY");
    expect(xml).not.toContain("21 Oct 2026");
    expect(xml).not.toContain("Sugandha"); // no configured letterpad signer
  });

  test("exact signature class tokens accept surrounding classes, strip markup, and reject lookalikes", async () => {
    const html = renderReportDocument({ ...model, signatures: [] }, {
      ...resolvePresentationTemplate("care-premium"), signatureCfg: { show: false, showImage: false },
    }) + `
      <div class="before signame after"><span>Server-only name</span></div>
      <div class='sigmeta extra'><strong>Server qualification</strong></div>
      <div class="extra sigwhen">Server timestamp</div>
      <div class="signame-extra">Not a signer</div>
      <div class="x-sigmeta">Not metadata</div>
      <div class="sigwhenish">Not a timestamp</div>
      <div class="signotice">Not unsigned</div>`;
    const xml = await documentXml(html);
    expect(xml).toContain("Server-only name");
    expect(xml).toContain("Server qualification");
    expect(xml).toContain("Server timestamp");
    expect(xml).not.toMatch(/Not a signer|Not metadata|Not a timestamp|Not unsigned/);
    expect(xml).not.toMatch(/&lt;\/?(?:div|span|strong)\b/);
    expect(xml).not.toContain("Sugandha");
  });
});

/**
 * The signature box and column, read out of a produced .docx.
 *
 * The owner measured the two doors disagreeing on one signature: Word printed
 * his ~6 cm mark, the printed page a small one under the name, and the name
 * itself stood at the left margin while the sign sat at the right. The rule is
 * the print page's (reportPresentation.ts): `.sigbox .sigimg img` is
 * `max-width:180px; max-height:50px; object-fit:contain`, and
 * `.letterpad .sigbox { text-align:right }` over `.sigmeta { margin:0 }`.
 * A source-text grep cannot show either, so this builds the archive and reads
 * the extent Word was handed and the alignment of the paragraph that carries
 * the signer's name.
 */
describe("the signature is the print page's size, in the print page's column", () => {
  const require = createRequire(import.meta.url);
  const JSZip = createRequire(require.resolve("docx"))("jszip");
  const EMU_PER_PX = 9525; // docx's own transform: 1 CSS px at 96 dpi
  // The owner's own capture size, measured from the PDF's XObject.
  const SIGN_W = 228;
  const SIGN_H = 206;
  // The box the print CSS gives the mark.
  const PRINT_SIGN_BOX = { width: 180, height: 50 };

  let signaturePng = "";

  beforeAll(() => {
    // Real PNG bytes at that size, so the image probe answers from the pixels
    // the archive embeds rather than from a constant asserted here.
    signaturePng = solidPng(SIGN_W, SIGN_H);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(saveAs).mockClear();
  });

  function stubImageProbeFromPng() {
    vi.stubGlobal("Image", class {
      naturalWidth = 0;
      naturalHeight = 0;
      onload: (() => void) | null = null;
      set src(value: string) {
        const bytes = Buffer.from(value.split(",")[1] ?? "", "base64");
        // PNG IHDR: 8-byte signature, 4-byte length, "IHDR", then width and
        // height as big-endian uint32.
        this.naturalWidth = bytes.readUInt32BE(16);
        this.naturalHeight = bytes.readUInt32BE(20);
        queueMicrotask(() => this.onload?.());
      }
    });
  }

  async function archive(html: string): Promise<string> {
    stubImageProbeFromPng();
    await exportRadiologyReportToWord(html, "signature-box", { physicalLetterpad: true, keyImages: [] });
    expect(saveAs).toHaveBeenCalledTimes(1);
    const [blob] = vi.mocked(saveAs).mock.calls[0];
    const zip = await JSZip.loadAsync(await (blob as Blob).arrayBuffer());
    return await zip.file("word/document.xml").async("string");
  }

  /** The `<w:p>` that carries a given run of text, and the extent of the one
   *  picture the archive holds. */
  function paragraphWith(xml: string, needle: string): string {
    const p = xml.split(/(?=<w:p\b)/).find((chunk) => chunk.includes(needle));
    expect(p, `no paragraph carries ${JSON.stringify(needle)}`).toBeTruthy();
    return p as string;
  }

  const signedModel = (imageDataUrl: string): ReportDocumentModel => ({
    reportNumber: "SYNTHETIC-SIGN", studyTitle: "MRI BRAIN", typeLabel: "RADIOLOGY",
    statusLabel: "SIGNED", clinic: { name: "Synthetic clinic" }, patientRows: [],
    bodyHtml: "<h3>FINDINGS</h3><p>No acute hemorrhage. Ventricles normal.</p><h3>IMPRESSION</h3><p>No acute intracranial abnormality.</p>",
    keyImages: [],
    signatures: [{
      name: "Dr. O'Neil", qualification: "MD (Radiodiagnosis)", role: "Consultant Radiologist",
      registrationNo: "REG-SYNTH-1", label: "Signed:", whenLabel: " 21 Oct 2026, 14:35 IST",
      imageDataUrl,
    }],
    stamp: { kind: "verified", label: "SIGNED" }, generatedAtLabel: "",
  });

  test("the mark is contained in the print page's 180×50 box, not scaled on its longest side", async () => {
    const xml = await archive(renderReportDocument(signedModel(signaturePng), resolvePresentationTemplate("care-classic")));
    const scale = Math.min(PRINT_SIGN_BOX.width / SIGN_W, PRINT_SIGN_BOX.height / SIGN_H);
    const expected = {
      cx: Math.round(SIGN_W * scale) * EMU_PER_PX,
      cy: Math.round(SIGN_H * scale) * EMU_PER_PX,
    };
    const drawn = /<wp:extent cx="(\d+)" cy="(\d+)"/.exec(xml);
    expect(drawn, "the archive carries no picture at all").toBeTruthy();
    expect({ cx: Number(drawn![1]), cy: Number(drawn![2]) }).toEqual(expected);
    // The cap that produced the complaint would have been 220 on the long side.
    expect(Number(drawn![1])).toBeLessThan(180 * EMU_PER_PX);
    expect(Number(drawn![2])).toBeLessThanOrEqual(50 * EMU_PER_PX);
  });

  test("the signer's name and the timestamp stand in the right-hand column, tight", async () => {
    const xml = await archive(renderReportDocument(signedModel(signaturePng), resolvePresentationTemplate("care-classic")));
    for (const line of ["Dr. O&apos;Neil", "MD (Radiodiagnosis)", "Reg. No: REG-SYNTH-1", "21 Oct 2026, 14:35 IST"]) {
      expect(paragraphWith(xml, line), `${line} must sit under the mark`).toMatch(/<w:jc w:val="right"\/>/);
    }
    // The clinical body keeps its own placement — this is the signature slot,
    // not a document-wide alignment change.
    expect(paragraphWith(xml, "No acute hemorrhage")).not.toMatch(/<w:jc w:val="right"\/>/);
  });

  test("the slot ends the impression section, so a name is never printed bold", async () => {
    // IMPRESSION is the last section in that document, and the slot follows it.
    const xml = await archive(renderReportDocument(signedModel(signaturePng), resolvePresentationTemplate("care-classic")));
    const impression = paragraphWith(xml, "No acute intracranial abnormality.");
    expect(impression).toContain("<w:b/>");
    expect(paragraphWith(xml, "Dr. O&apos;Neil")).not.toContain("<w:b/>");
  });

  test("an unsigned report's NOT SIGNED mark rides the same column", async () => {
    const xml = await archive(
      renderReportDocument({ ...signedModel(signaturePng), signerUnsigned: true }, resolvePresentationTemplate("care-classic")),
    );
    expect(xml).toContain("NOT SIGNED");
    expect(paragraphWith(xml, "NOT SIGNED")).toMatch(/<w:jc w:val="right"\/>/);
    expect(xml).not.toContain("Dr. O&apos;Neil");
  });

  /** The two doors on the SAME pixels. Reading the printed page in the browser
   *  that renders the PDF is the only way to say "Word cannot disagree" — the
   *  CSS constant alone could be overridden somewhere further down the sheet. */
  test("the printed page draws that mark the same size the archive was told to draw", async () => {
    const html = renderReportDocument(signedModel(signaturePng), resolvePresentationTemplate("care-classic"));
    const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-setuid-sandbox"] });
    let painted;
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await page.setContent(html, { waitUntil: "load" });
      painted = await page.evaluate(() => {
        const img = document.querySelector(".sigbox .sigimg img");
        if (!img) return null;
        const r = img.getBoundingClientRect();
        return { width: r.width, height: r.height };
      });
    } finally {
      await browser.close();
    }
    expect(painted, "the print page drew no signature image at all").toBeTruthy();
    const xml = await archive(html);
    const drawn = /<wp:extent cx="(\d+)" cy="(\d+)"/.exec(xml);
    expect(drawn).toBeTruthy();
    // Both are CSS px at 96 dpi, so the numbers are directly comparable; the
    // tolerance is the rounding the contain fit does on each side.
    expect(Math.abs(Number(drawn![1]) / EMU_PER_PX - painted!.width)).toBeLessThanOrEqual(2);
    expect(Math.abs(Number(drawn![2]) / EMU_PER_PX - painted!.height)).toBeLessThanOrEqual(2);
  }, 30_000);
});

/**
 * Four selected captures on ONE Word page.
 *
 * The owner's words: "the images 4 of them should fill one page (smaller in
 * size image)". Measured cause: every picture was capped only by
 * `WORD_IMAGE_MAX_PX` (480 px ≈ 5 in) and stacked in its own paragraph, so four
 * 512×512 DICOM captures needed ~1,920 px of a ~870 px sheet — three pages,
 * two of them one image wide. The fix is the print rail's own rule (ports sized
 * by count) moved across the full Word column.
 *
 * These read the PRODUCED archive: how many pictures, how big each was told to
 * be, which row of which table cell it sits in, and whether the whole set fits
 * one sheet. Real Word's page count is read separately over the same bytes.
 */
describe("the selected images fit one Word page, sized by count", () => {
  const require = createRequire(import.meta.url);
  const JSZip = createRequire(require.resolve("docx"))("jszip");
  const EMU_PER_PX = 9525;
  // The sheet the grid is laid out on: ~6.5 in wide, ~9.1 in of body.
  const COLUMN_PX = 624;
  const BODY_HEIGHT_PX = 870;
  const CAPTION_PX = 34;

  let png512 = "";
  let png1024x768 = "";

  beforeAll(() => {
    png512 = solidPng(512, 512);
    png1024x768 = solidPng(1024, 768);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(saveAs).mockClear();
  });

  /** A probe that answers from the PNG's own IHDR, the way a browser does. */
  async function archiveWithKeyImages(keyImages: { src: string; caption: string | null }[]): Promise<string> {
    vi.stubGlobal("Image", class {
      naturalWidth = 0;
      naturalHeight = 0;
      onload: (() => void) | null = null;
      set src(value: string) {
        const bytes = Buffer.from(value.split(",")[1] ?? "", "base64");
        this.naturalWidth = bytes.readUInt32BE(16);
        this.naturalHeight = bytes.readUInt32BE(20);
        queueMicrotask(() => this.onload?.());
      }
    });
    const html = renderReportDocument(
      {
        reportNumber: "SYNTHETIC-KI", studyTitle: "MRI BRAIN", typeLabel: "RADIOLOGY",
        statusLabel: "SIGNED", clinic: { name: "Synthetic clinic" }, patientRows: [],
        bodyHtml: "<h3>FINDINGS</h3><p>No acute hemorrhage. Ventricles normal.</p>",
        keyImages: keyImages.map((image, i) => ({ ...image, displayOrder: i })),
        signatures: [], stamp: { kind: "verified", label: "SIGNED" }, generatedAtLabel: "",
      },
      resolvePresentationTemplate("care-classic"),
    );
    await exportRadiologyReportToWord(html, "key-image-grid", { physicalLetterpad: true, keyImages });
    expect(saveAs).toHaveBeenCalledTimes(1);
    const [blob] = vi.mocked(saveAs).mock.calls[0];
    const zip = await JSZip.loadAsync(await (blob as Blob).arrayBuffer());
    return await zip.file("word/document.xml").async("string");
  }

  // Built per call: `png512` only exists once beforeAll() has decoded it.
  const four = () => ["Axial T2", "Sagittal T1", "Axial DWI", "Coronal FLAIR"].map((caption) => ({ src: png512, caption }));

  function extents(xml: string) {
    return [...xml.matchAll(/<wp:extent cx="(\d+)" cy="(\d+)"/g)]
      .map((m) => ({ w: Math.round(Number(m[1]) / EMU_PER_PX), h: Math.round(Number(m[2]) / EMU_PER_PX) }));
  }

  test("four captures become a two-row grid, and every one of them is square", async () => {
    const xml = await archiveWithKeyImages(four());
    const sizes = extents(xml);
    expect(sizes).toHaveLength(4);
    expect(new Set(sizes.map((s) => `${s.w}x${s.h}`)).size).toBe(1);
    const size = sizes[0].w;
    // Two across the column, so no picture may be wider than its half-column.
    expect(size).toBeLessThanOrEqual(Math.floor(COLUMN_PX / 2));
    // …and the whole set, captions included, has to live inside one sheet.
    const stackedHeight = 2 * (size + CAPTION_PX);
    expect(stackedHeight).toBeLessThan(BODY_HEIGHT_PX);
    // The grid is a table: two rows, four picture-bearing cells, in order.
    expect((xml.match(/<w:tr\b/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect((xml.match(/<w:tc>/g) ?? []).length).toBeGreaterThanOrEqual(4);
    for (const caption of ["Axial T2", "Sagittal T1", "Axial DWI", "Coronal FLAIR"]) {
      expect(xml).toContain(caption);
    }
  });

  test("the grid starts on its own page, so the set cannot be split across sheets", async () => {
    const xml = await archiveWithKeyImages(four());
    const heading = xml.split(/(?=<w:p\b)/).find((p) => p.includes("KEY IMAGES"));
    expect(heading).toContain('<w:pageBreakBefore/>');
  });

  test("a lone capture keeps the size it always had", async () => {
    const xml = await archiveWithKeyImages([{ src: png512, caption: "Axial T2" }]);
    expect(extents(xml)).toEqual([{ w: 480, h: 480 }]);
  });

  test("a wide picture is contained, not stretched into a square port", async () => {
    const xml = await archiveWithKeyImages([
      { src: png1024x768, caption: "Axial T2" }, { src: png1024x768, caption: "Sagittal T1" },
    ]);
    const [a, b] = extents(xml);
    expect(a.w / a.h).toBeCloseTo(1024 / 768, 2);
    expect(b).toEqual(a);
    expect(a.w).toBeLessThanOrEqual(Math.floor(COLUMN_PX / 2));
  });

  test("an unreadable cell still takes its place in the grid, and names itself", async () => {
    const xml = await archiveWithKeyImages([
      { src: png512, caption: "Axial T2" }, { src: "", caption: "Sagittal T1" },
      { src: png512, caption: "Axial DWI" }, { src: png512, caption: "Coronal FLAIR" },
    ]);
    expect(extents(xml)).toHaveLength(3);
    expect(xml).toContain("IMAGE COULD NOT BE READ");
    expect(xml).toContain("Sagittal T1");
  });
});

describe("the Word copy prints on either sheet, and says which one it is for", () => {
  // The owner prints his Word reports on the clinic's letter-pad, which already
  // carries the CARE logo and centre name in the top ~42 mm. Measured on his
  // export of 22 Nov: top margin 1440 twips (1 in) and a `word/header1.xml`
  // holding the logo — the pad's own header printed a second time, below itself.
  // Plain paper is the other sheet, and it needs that header, so the door now
  // takes the choice from this browser's paper switch instead of hard-coding it.
  const require = createRequire(import.meta.url);
  const JSZip = createRequire(require.resolve("docx"))("jszip");
  const { convertMillimetersToTwip } = require("docx");

  async function padArchive(physicalLetterpad: boolean) {
    vi.mocked(saveAs).mockClear();
    vi.stubGlobal("Image", class {
      naturalWidth = 1;
      naturalHeight = 1;
      onload: (() => void) | null = null;
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    });
    await exportRadiologyReportToWord(
      buildPreviewHtml({
        ...BASE_OPTS,
        rawFindings: "No acute infarct.",
        impression: ["Normal study."],
      }),
      `letterpad-${physicalLetterpad ? "pad" : "embedded"}`,
      { physicalLetterpad, keyImages: [] },
    );
    expect(saveAs).toHaveBeenCalledTimes(1);
    const [blob, filename] = vi.mocked(saveAs).mock.calls[0];
    const zip = await JSZip.loadAsync(await (blob as Blob).arrayBuffer());
    return {
      filename: filename as string,
      entries: Object.keys(zip.files),
      xml: await zip.file("word/document.xml").async("string"),
    };
  }

  function topMarginTwips(xml: string): number {
    const m = /<w:pgMar w:top="(\d+)"/.exec(xml);
    expect(m, "the archive carries no page margins at all").toBeTruthy();
    return Number(m![1]);
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(saveAs).mockClear();
  });

  test("on the pad: no header part, no footer part, and the pad's 42 mm kept empty", async () => {
    const { entries, xml, filename } = await padArchive(true);
    expect(entries.filter((n) => /word\/(header|footer)\d*\.xml/.test(n))).toEqual([]);
    expect(topMarginTwips(xml)).toBe(convertMillimetersToTwip(42));
    // Nothing may be written into that space, so the body starts with the spacer
    // paragraph and no CARE chrome before the demography.
    expect(xml).not.toMatch(/MULTI SLICE|CT SCAN|COLOUR DOPPLER/);
    // The daily case keeps the plain name — no churn on the file he already knows.
    expect(filename).toBe("letterpad-pad.docx");
  });

  test("the embedded-header door still exists, so blanking the pad is a choice, not a broken header", async () => {
    const { entries, xml, filename } = await padArchive(false);
    expect(entries.filter((n) => /word\/header\d*\.xml/.test(n))).toHaveLength(1);
    expect(entries.filter((n) => /word\/footer\d*\.xml/.test(n))).toHaveLength(1);
    // The digital (plain-paper) door keeps Word's own default top margin.
    expect(topMarginTwips(xml)).toBeLessThan(convertMillimetersToTwip(42));
    // Marked, because both sheets can be exported for the same study minutes
    // apart and a twin he cannot tell apart is a report printed on the wrong paper.
    expect(filename).toBe("letterpad-embedded_blank-paper.docx");
  });

  test("the Word door passes this browser's paper switch, defaulting to the pad", () => {
    const src = readFileSync(
      new URL("../hooks/radiology-workspace/useWorkspaceExportShare.ts", import.meta.url),
      "utf8",
    );
    expect(src).toContain('physicalLetterpad: readWordPaper() === "pad",');
    // The pad is still the default, which is what ruling 7 asked for: an absent
    // or unusable stored value has to mean "leave the header space empty".
    expect(readFileSync(
      new URL("./wordPaperPreference.ts", import.meta.url), "utf8",
    )).toMatch(/return window\.localStorage\.getItem\(WORD_PAPER_STORAGE_KEY\) === "blank" \? "blank" : "pad"/);
    // The earlier behaviour wired Word to the same switch the PDF reads; that is
    // what put the logo on top of the pad's logo.
    expect(src).not.toContain("physicalLetterpad: !showLetterpadHeader");
    expect(src).not.toContain("physicalLetterpad: true");
    expect(src).not.toContain("physicalLetterpad: false");
  });
});

describe("the owner's fixed closing statement reaches the .docx", () => {
  // A referrer is sent this file, so the Word copy must agree with the printed one:
  // the mandated sentence present, and present exactly once. This converter is
  // deliberately neutral — the shared `documentXml()` above also asserts one specific
  // document's clinical content, which is not what these cases are about.
  async function wordXml(html: string): Promise<string> {
    vi.mocked(saveAs).mockClear();
    vi.stubGlobal("Image", class {
      naturalWidth = 1;
      naturalHeight = 1;
      onload: (() => void) | null = null;
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    });
    await exportRadiologyReportToWord(html, "closing-statement-check", {
      physicalLetterpad: true,
      keyImages: [],
    });
    expect(saveAs).toHaveBeenCalledTimes(1);
    const [blob, filename] = vi.mocked(saveAs).mock.calls[0];
    expect(filename).toBe("closing-statement-check.docx");
    // jszip is not a dependency of the ERP package — it ships inside docx's own
    // tree, which is how the suite above reaches it.
    const JSZip = createRequire(require.resolve("docx"))("jszip");
    const archive = await JSZip.loadAsync(await (blob as Blob).arrayBuffer());
    return archive.file("word/document.xml").async("string");
  }

  const count = (xml: string) =>
    (xml.match(/Please correlate with clinical findings\./g) ?? []).length;

  test("prints once on a report whose Recommendations field is empty", async () => {
    const xml = await wordXml(buildPreviewHtml({
      ...BASE_OPTS,
      rawFindings: "No acute infarct.",
      impression: ["Normal study."],
      recommendation: "",
    }));
    expect(count(xml)).toBe(1);
    expect(xml).toContain("Report issued by authorized radiologist only.");
  });

  test("prints once alongside the radiologist's own advice, which is preserved", async () => {
    const xml = await wordXml(buildPreviewHtml({
      ...BASE_OPTS,
      rawFindings: "No acute infarct.",
      impression: ["Normal study."],
      recommendation: "Repeat MRI in six weeks with contrast.",
    }));
    expect(xml).toContain("Repeat MRI in six weeks with contrast.");
    expect(count(xml)).toBe(1);
  });

  test("is not doubled when his own advice already is that sentence", async () => {
    const xml = await wordXml(buildPreviewHtml({
      ...BASE_OPTS,
      rawFindings: "No acute infarct.",
      impression: ["Normal study."],
      recommendation: "Please correlate with clinical findings.",
    }));
    expect(count(xml)).toBe(1);
  });

  // The three cases above feed the client preview, whose statement is a `<p>`. That is
  // not the document the workspace exports: `useWorkspaceExportShare.ts` fetches the
  // SERVER print HTML and hands it straight to this converter, and the server's
  // statement is a `<div class="closing-statement">`. A `<div>` matched no alternative
  // in `blockRe`, so the sentence was dropped from every exported report while all the
  // tests above stayed green. These cases are the door as it is actually wired.
  function serverPrintHtml(bodyHtml: string, typeLabel = "RADIOLOGY"): string {
    return renderReportDocument(
      {
        reportNumber: "RPT-20261027-GATE-1",
        studyTitle: "MRI LUMBOSACRAL SPINE (PLAIN)",
        typeLabel,
        statusLabel: "VERIFIED",
        clinic: { name: "Care Diagnostics", tagline: "Precision Imaging", address: "Deoghar", phone: "06432-1234" },
        patientRows: [{ label: "Patient", value: "Synthetic^Patient" }, { label: "Age / Sex", value: "51y / F" }],
        bodyHtml,
        footerNote: "Report issued by authorized radiologist only.",
        stamp: { kind: "verified", label: "VERIFIED on 27/10/2026" },
        signatures: [{ name: "Dr Asha Rao", qualification: "MD (Radiodiagnosis)", label: "Signed:", whenLabel: " 27/10/2026" }],
        generatedAtLabel: "27/10/2026, 3:04 pm",
      },
      resolvePresentationTemplate("care-premium"),
    );
  }

  const signedBody =
    '<div class="section-heading">FINDINGS</div><p>L4-L5 disc desiccation with a posterior central disc bulge;' +
    " canal AP diameter at L4-L5 is 7.1 mm. Left L5 exiting nerve root impingement is present.</p>" +
    '<div class="section-heading">IMPRESSION</div><p>L4-L5 disc bulge with left L5 radiculopathy.</p>';

  test("survives the SERVER document the workspace actually exports, once", async () => {
    const html = serverPrintHtml(signedBody);
    expect((html.match(/Please correlate with clinical findings/g) ?? []).length, "one in the HTML")
      .toBe(1);
    expect(/<div[^>]*closing-statement/i.test(html), "server shape is a div").toBe(true);
    const xml = await wordXml(html);
    expect(count(xml), "the mandated sentence reaches the .docx").toBe(1);
    expect(xml).toContain("7.1 mm");
    expect(xml).toContain("Left L5");
  });

  test("the converter never invents a second copy on a document that carries none", async () => {
    const xml = await wordXml(serverPrintHtml(signedBody).replace(
      /<div\b[^>]*closing-statement[^>]*>[\s\S]*?<\/div>/i, "",
    ));
    expect(count(xml)).toBe(0);
  });

  // The mandate is scoped to radiology: a pathology or laboratory document keeps its
  // own footer contract, and the Word copy must not acquire the sentence the server
  // never emitted for it.
  test("stays out of a pathology document", async () => {
    const html = serverPrintHtml(
      '<div class="section-heading">GROSS</div><p>Specimen received in formalin.</p>',
      "PATHOLOGY",
    );
    expect(html).not.toMatch(/class="[^"]*closing-statement/);
    expect(count(await wordXml(html))).toBe(0);
  });
});

/**
 * The impression's WEIGHT in the sheet, read out of the packed .docx.
 *
 * The owner's measurement was that the printed page bolded the impression and the
 * Word copy did not, on the same report — so the contract is not "the converter has
 * a bold branch" but "the run the referrer opens is bold". Two doors, because the
 * workspace exports the SERVER print HTML (`useWorkspaceExportShare.ts`) while a
 * preview export goes through `buildPreviewHtml`, and only the server's carries the
 * shared section mark (`lib/report-quality/src/text/impressionEmphasis.ts`). The
 * converter therefore decides from the heading TEXT, from that same vocabulary, and
 * the cases below are what stops the two doors from disagreeing again.
 */
describe("the impression prints bold in the .docx, like the findings heading", () => {
  const IMPRESSION = "L4-L5 disc bulge with left L5 radiculopathy.";

  function serverPrintHtmlForBold(bodyHtml: string): string {
    return renderReportDocument(
      {
        reportNumber: "RPT-20261122-BOLD-1",
        studyTitle: "MRI LUMBOSACRAL SPINE (PLAIN)",
        typeLabel: "RADIOLOGY",
        statusLabel: "VERIFIED",
        clinic: { name: "Care Diagnostics", tagline: "Precision Imaging", address: "Deoghar", phone: "06432-1234" },
        patientRows: [{ label: "Patient", value: "Synthetic^Patient" }, { label: "Age / Sex", value: "51y / F" }],
        bodyHtml,
        stamp: { kind: "verified", label: "VERIFIED on 22/11/2026" },
        signatures: [{ name: "Dr Asha Rao", qualification: "MD (Radiodiagnosis)", label: "Signed:", whenLabel: " 22/11/2026" }],
        generatedAtLabel: "22/11/2026, 3:04 pm",
      },
      resolvePresentationTemplate("care-classic"),
    );
  }

  async function runsFor(html: string): Promise<Array<{ text: string; bold: boolean }>> {
    vi.mocked(saveAs).mockClear();
    vi.stubGlobal("Image", class {
      naturalWidth = 1;
      naturalHeight = 1;
      onload: (() => void) | null = null;
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    });
    await exportRadiologyReportToWord(html, "impression-bold-check", { physicalLetterpad: true, keyImages: [] });
    expect(saveAs).toHaveBeenCalledTimes(1);
    const [blob] = vi.mocked(saveAs).mock.calls[0];
    const JSZip = createRequire(require.resolve("docx"))("jszip");
    const archive = await JSZip.loadAsync(await (blob as Blob).arrayBuffer());
    const xml = await archive.file("word/document.xml").async("string");
    // One run, its own bold property — not a whole-paragraph guess, and not a
    // flattened string that cannot tell `<w:b/>` from plain text.
    return (xml.match(/<w:r\b[^>]*>[\s\S]*?<\/w:r>/g) ?? [])
      .map((run) => {
        const t = run.match(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/);
        return {
          text: t ? t[1] : "",
          bold: /<w:b(?:\s[^>]*)?\/>/.test(run) || /<w:b\s[^>]*w:val="(true|1)"/.test(run),
        };
      })
      .filter((r) => r.text.trim() !== "");
  }

  function boldOf(runs: Array<{ text: string; bold: boolean }>, needle: string): boolean[] {
    return runs.filter((r) => r.text.includes(needle)).map((r) => r.bold);
  }

  test("server print HTML: the impression paragraph is bold and the findings one is not", async () => {
    const body = '<div class="section-heading">FINDINGS</div><p>Disc desiccation at L4-L5.</p>'
      + `<div class="section-heading">IMPRESSION</div><p>${IMPRESSION}</p>`
      + '<div class="section-heading">RECOMMENDATION</div><p>Neurology follow-up.</p>';
    const runs = await runsFor(serverPrintHtmlForBold(body));
    expect(runs.length, "the archive produced runs at all").toBeGreaterThan(5);
    expect(boldOf(runs, IMPRESSION), "the impression").toEqual([true]);
    expect(boldOf(runs, "Disc desiccation at L4-L5."), "findings prose").toEqual([false]);
    expect(boldOf(runs, "Neurology follow-up."), "advice prose").toEqual([false]);
    // And it is still the same sentence, once — bolding is a run property, not a
    // second copy of the section.
    expect(runs.filter((r) => r.text.includes(IMPRESSION)).length).toBe(1);
  });

  test("client preview HTML: the same verdict, because it decides from the heading text", async () => {
    const html = buildPreviewHtml({
      ...BASE_OPTS,
      technique: "MRI without contrast.",
      rawFindings: "Ventricles and sulci are age appropriate.",
      impression: [IMPRESSION],
      recommendation: "Neurology follow-up.",
    });
    const runs = await runsFor(html);
    expect(boldOf(runs, IMPRESSION), "the impression").toEqual([true]);
    // A NORMAL findings sentence, deliberately: the preview also bolds lines that
    // assert pathology (`renderFindingsDocumentHtml`'s `emphasizeAbnormal`, a
    // separate standing rule), so an abnormal sentence here would say nothing about
    // the impression. What this pins is that marking the impression does not sweep
    // the section above it into bold too.
    expect(boldOf(runs, "Ventricles and sulci are age appropriate.")).toEqual([false]);
  });

  test("an ordered impression list is bold too, including its numbers", async () => {
    const body = '<div class="section-heading">FINDINGS</div><p>Normal study.</p>'
      + '<div class="section-heading">IMPRESSION</div>'
      + "<ol><li>No acute intracranial abnormality.</li><li>Mild involution.</li></ol>";
    const runs = await runsFor(serverPrintHtmlForBold(body));
    expect(boldOf(runs, "No acute intracranial abnormality.").every(Boolean), "item text").toBe(true);
    expect(boldOf(runs, "Mild involution.").every(Boolean), "item text").toBe(true);
    expect(boldOf(runs, "1. ").every(Boolean), "the list marker carries it as well").toBe(true);
  });

  test("a normal study with no impression section bolds nothing extra", async () => {
    const runs = await runsFor(serverPrintHtmlForBold(
      '<div class="section-heading">FINDINGS</div><p>No acute infarct. Ventricles and sulci are age appropriate.</p>',
    ));
    expect(boldOf(runs, "No acute infarct. Ventricles and sulci are age appropriate.")).toEqual([false]);
  });

  test("the conclusion synonym the signing door also files under impression is bolded", async () => {
    const body = '<div class="section-heading">FINDINGS</div><p>Normal.</p>'
      + '<div class="section-heading">CONCLUSION</div><p>Mild spondylosis.</p>';
    const runs = await runsFor(serverPrintHtmlForBold(body));
    expect(boldOf(runs, "Mild spondylosis.")).toEqual([true]);
  });

  test("the section ends at the next heading, so later prose is not swept in", async () => {
    const body = '<div class="section-heading">IMPRESSION</div><p>Mild spondylosis.</p>'
      + '<div class="section-heading">RECOMMENDATION</div><p>Follow up in six weeks.</p>';
    const runs = await runsFor(serverPrintHtmlForBold(body));
    expect(boldOf(runs, "Mild spondylosis.")).toEqual([true]);
    expect(boldOf(runs, "Follow up in six weeks.")).toEqual([false]);
  });
});
