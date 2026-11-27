/**
 * The fifth door — the workspace's client-side "Download PDF", drawn by
 * `reportPdfGenerator.ts` — on the clinic's pre-printed CARE letter pad.
 *
 * The pad prints its own foot: the radiologist's name baselines at 264.3 mm from
 * the top edge of the sheet and its capitals start at 260.5, the degree at 269.0,
 * the navy services bar at 275.7 and 281.2 – 283.3, the disclaimer to 292.0
 * (measured on the owner's scan, `CARE LETTERPAD A4.pdf`, whose page is US
 * Letter — 279.4 mm — and is therefore multiplied by 297 / 279.4 to land on A4).
 * This door drew all of that again — a typed name and
 * designation, its own navy strip and its own disclaimer — over the printed
 * copy, slightly out of register. "FOOTER BAND ON PAD SHOULD ONLY HAVE SIGN
 * BECAUSE ITS ALREADY PRE PRINTED WITH DR. SUGANDHA PRIYADARSHINI WITH DEGREE"
 * — the owner, 27 Nov, the same sitting that produced the header measurement in
 * `institutionalReportStyle.letterpadPaper.test.ts`.
 *
 * Deleting the ink is only half of it. The band is anchored to whatever sits
 * under it, so with the software's strip gone the mark would have slid down to
 * 282 mm — onto the pad's printed services bar. Test 2 measures exactly that
 * counterfactual, and test 1 is the fix: the mark stops above every line the
 * paper carries.
 *
 * The paper is a flag of its own (`physicalLetterpad`), not `header.enabled`:
 * the letterhead toggle is the *station's* preference and every non-radiology
 * page this generator prints shares it, so keying the foot to that toggle would
 * have un-signed the echo and fetal documents of a clinic that prints without a
 * letterhead. Test 3 pins the difference.
 *
 * Assertions read the produced PDF's own text operators (`BT … Td (…) Tj ET`)
 * and its `addImage` calls, so the contract is proven on the file the clinic
 * gets rather than on the source that makes it.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { jsPDF } from "jspdf";

import {
  DEFAULT_PRINT_SETTINGS,
  generateReportPDF,
  type PrintSettings,
  type ReportData,
  type ReportSignerOfRecord,
} from "./reportPdfGenerator";
import { CARE_LETTERPAD_PREPRINTED_FOOT_TOP_MM } from "./careLetterpadChrome";

/** A 1 × 1 transparent PNG — synthetic, and the only picture these tests draw. */
const SIGNATURE_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const SIGNER = "Dr. Synthetic Signer";
const QUALIFICATION = "DNB Radiodiagnosis";
const REGISTRATION_NO = "SYN-4402";

/** A clause from each pre-printed foot line, so a partial match still names the
 *  line that leaked. */
const SERVICES_ROW = "MULTI SLICE CT SCAN";
const DISCLAIMER_CLAUSE = "not for medico-legal purpose";

function record(over: Partial<ReportSignerOfRecord> = {}): ReportSignerOfRecord {
  return {
    name: SIGNER,
    qualification: QUALIFICATION,
    registrationNo: REGISTRATION_NO,
    imageDataUrl: SIGNATURE_PNG,
    ...over,
  };
}

const BASE_REPORT: ReportData = {
  patientName: "SYNTHETIC PATIENT",
  age: "41 Y",
  sex: "M",
  studyDate: "20261127",
  referringDoctor: "Dr Referring",
  accessionNumber: "SYN-PF-ACC-0001",
  uhid: "SYN-PF-UHID-0001",
  modality: "MRI",
  bodyPart: "MRI BRAIN",
  findings: "No acute intracranial abnormality.",
  impression: "Normal MRI brain.",
};

/** What `radiologyReportPdfExport.ts` passes when the Header chip says the
 *  sheet is a pad: no letterhead ink, and the footer switch off with it. */
const PAD_SETTINGS: PrintSettings = {
  ...DEFAULT_PRINT_SETTINGS,
  show: { ...DEFAULT_PRINT_SETTINGS.show, keyImages: false },
  header: { ...DEFAULT_PRINT_SETTINGS.header, enabled: false },
  footer: { ...DEFAULT_PRINT_SETTINGS.footer, enabled: false },
};

/**
 * (image, format, x, y, width, height, …) — the positional form
 * `reportPdfGenerator` calls. `Parameters<jsPDF["addImage"]>` would resolve to
 * the options-object overload, which is a different shape and records nothing.
 */
type ImageCall = [
  image: string,
  format: string,
  x: number,
  y: number,
  width: number,
  height: number,
  ...rest: unknown[],
];

/** jsPDF writes user space in points with the origin at the page's BOTTOM-left,
 *  while its own API takes mm from the top. The coordinates have to be flipped
 *  back before they mean the same thing as the pad measurement. These renders
 *  are A4 portrait, the sheet the pad is. */
const PT_PER_MM = 72 / 25.4;
const PAGE_HEIGHT_MM = 297;

function render(options: {
  settings?: PrintSettings;
  physicalLetterpad?: boolean;
  signerOfRecord?: ReportSignerOfRecord | null;
  unsigned?: boolean;
}): {
  text: string;
  /** Every drawn string with the mm coordinate of its baseline, top-down. */
  items: Array<{ y: number; text: string }>;
  /** The signature mark's own box: jsPDF measures mm from the page's top edge,
   *  so `bottom` is the last row of ink the printer lays down for it. */
  marks: Array<{ y: number; bottom: number }>;
  imageCount: number;
} {
  const doc = new jsPDF({ unit: "mm", format: "a4", orientation: "portrait" });
  const images: ImageCall[] = [];
  const originalAddImage = doc.addImage.bind(doc);
  // The overload set makes a positional call look like an options object to the
  // type system, so the forward goes through the rest form it actually is.
  doc.addImage = ((...call: ImageCall): jsPDF => {
    images.push(call);
    return (originalAddImage as (...args: unknown[]) => jsPDF)(...call);
  }) as typeof doc.addImage;

  generateReportPDF(
    {
      ...BASE_REPORT,
      signerOfRecord: options.signerOfRecord ?? null,
      unsigned: options.unsigned === true,
    },
    options.settings ?? PAD_SETTINGS,
    null,
    { save: false, doc, physicalLetterpad: options.physicalLetterpad },
  );

  const pdf = Buffer.from(doc.output("arraybuffer")).toString("latin1");
  const items: Array<{ y: number; text: string }> = [];
  for (const block of pdf.split(/\bBT\b/).slice(1)) {
    const body = block.split(/\bET\b/)[0];
    for (const m of body.matchAll(/([\d.-]+) ([\d.-]+) Td\s*\(((?:[^()]|\([^)]*\))*)\) Tj/g)) {
      items.push({
        y: PAGE_HEIGHT_MM - Number(m[2]) / PT_PER_MM,
        text: m[3]!.replace(/\\([()])/g, "$1"),
      });
    }
  }
  // (imageData, format, x, y, width, height, …)
  const marks = images
    .filter((call) => call[0] === SIGNATURE_PNG)
    .map((call) => ({ y: Number(call[3]), bottom: Number(call[3]) + Number(call[5]) }));
  return {
    text: items.map((d) => d.text).join(" ").replace(/\s+/g, " "),
    items,
    marks,
    imageCount: (pdf.match(/\/Subtype\s*\/Image/g) ?? []).length,
  };
}

describe("the pad foot on the client PDF door", () => {
  it("draws the mark and nothing else, and stops above the pad's own printed foot", () => {
    const { text, marks, imageCount } = render({ signerOfRecord: record(), physicalLetterpad: true });

    // The identity the sheet carries is gone from this door's bytes as well as
    // from the print page's: not hidden, absent, so it cannot reach the text
    // layer of a PDF that gets e-mailed or uploaded to PACS.
    expect(text).not.toContain(SIGNER);
    expect(text).not.toContain(QUALIFICATION);
    expect(text).not.toContain(`Reg. No: ${REGISTRATION_NO}`);
    expect(text).not.toContain(SERVICES_ROW);
    expect(text).not.toContain(DISCLAIMER_CLAUSE);
    // The demography and the report itself are untouched — this is the foot.
    expect(text).toContain("SYNTHETIC PATIENT");
    expect(text).toContain("No acute intracranial abnormality.");

    expect(marks).toHaveLength(1);
    // The file carries a picture. This jsPDF build embeds a transparent PNG as
    // an image plus its soft mask — two XObjects for one mark — so the count
    // only proves presence; `marks` is what names which picture went in.
    expect(imageCount).toBeGreaterThan(0);
    // The mark is drawn 36 × 14 mm, so its bottom edge is the band's last row
    // of ink. It has to clear 260.5 mm, where the paper's own name BEGINS — not
    // its 264.3 mm baseline, which sits inside the printed capitals.
    expect(marks[0]!.bottom).toBeLessThanOrEqual(CARE_LETTERPAD_PREPRINTED_FOOT_TOP_MM);
    // …and not because it was stranded a line higher than the paper needs, nor
    // pushed off the sheet: it rides just above the printed ink.
    expect(marks[0]!.bottom).toBeGreaterThanOrEqual(CARE_LETTERPAD_PREPRINTED_FOOT_TOP_MM - 3);
  });

  it("would have landed on the printed bar without the paper anchor", () => {
    // The counterfactual, as a measurement: the same sheet, the same mark, the
    // same settings — and no paper flag, so the band keeps anchoring to the
    // software's navy strip at 282 mm, which on a pad is the printed services
    // bar. This is the shape the fix removes. The identity lines are left out of
    // this record so the mark's own box, not the text above it, is what the
    // assertion is about.
    const { marks } = render({ signerOfRecord: record({ qualification: null, registrationNo: null }) });
    expect(marks).toHaveLength(1);
    expect(marks[0]!.bottom).toBeGreaterThan(CARE_LETTERPAD_PREPRINTED_FOOT_TOP_MM);
  });

  it("does not let the station's letterhead toggle strip an identity the pad is not", () => {
    // The other callers — Echo, Fetal, Doppler, the legacy radiology page — pass
    // no paper flag. A station that prints them with the letterhead off saves
    // toner; it does not sign on CARE's pad, so its typed name must stay.
    const { text } = render({
      settings: {
        ...PAD_SETTINGS,
        signature: {
          ...PAD_SETTINGS.signature,
          name: SIGNER,
          qualification: QUALIFICATION,
          registrationNo: REGISTRATION_NO,
          showRegistrationNo: true,
          imageDataUrl: null,
        },
      },
    });
    expect(text).toContain(SIGNER);
    expect(text).toContain(QUALIFICATION);
    expect(text).toContain(`Reg. No: ${REGISTRATION_NO}`);
  });

  it("still says NOT SIGNED on pad paper, above the printed foot", () => {
    // "Only have sign" is about duplicating her name and designation. A draft
    // nobody has authorized is not an identity — the pad prints nothing that
    // could stand in for it, so this door keeps saying it.
    const out = render({ signerOfRecord: null, unsigned: true, physicalLetterpad: true });
    expect(out.text).toContain("NOT SIGNED");
    expect(out.text).not.toContain(SIGNER);
    expect(out.marks).toHaveLength(0);
    expect(out.imageCount).toBe(0);
    const notSigned = out.items.find((d) => d.text === "NOT SIGNED")!;
    expect(notSigned.y).toBeLessThanOrEqual(CARE_LETTERPAD_PREPRINTED_FOOT_TOP_MM);
    expect(notSigned.y).toBeGreaterThan(240);
  });

  it("types no name over the printed one when the record carries no mark", () => {
    // A signature block saved without a handwriting image used to print the
    // typed name in that space. On the pad it now contributes nothing, which is
    // the same rule the print page's `signaturesHtml` applies.
    const { text, marks, imageCount } = render({
      signerOfRecord: record({ imageDataUrl: null }),
      physicalLetterpad: true,
    });
    expect(marks).toHaveLength(0);
    expect(imageCount).toBe(0);
    expect(text).not.toContain(SIGNER);
    expect(text).not.toContain(QUALIFICATION);
    expect(text).not.toContain("NOT SIGNED");
  });

  it("reaches this door through the paper flag, from the chip, all three ways", () => {
    // `physicalLetterpad` is read by the generator, so it has to be written by
    // the one caller that owns the paper choice — and written from the same
    // decision that already suppresses the letterhead and the bar, or a sheet
    // can be anchored as a pad while still drawing the strip under it.
    const exportSrc = readFileSync(new URL("./radiologyReportPdfExport.ts", import.meta.url), "utf8");
    expect(exportSrc).toMatch(/const padPaper = input\.showLetterpadHeader === false;/);
    expect(exportSrc).toContain("enabled: !padPaper,");
    expect(exportSrc).toContain("enabled: padPaper ? false : settings.footer.enabled,");
    expect(exportSrc).toContain("physicalLetterpad: padPaper,");

    const genSrc = readFileSync(new URL("./reportPdfGenerator.ts", import.meta.url), "utf8");
    expect(genSrc).toContain("const padPaper = opts?.physicalLetterpad === true;");
    expect(genSrc).not.toMatch(/const padPaper = !settings\.header\.enabled/);
  });
});
