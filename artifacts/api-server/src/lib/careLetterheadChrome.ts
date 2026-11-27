/**
 * CARE Diagnostics letter-pad chrome — the printed-pad logo + St. Francis
 * address that Classic/Premium reports use.
 *
 * Lives in its own module so presentation-template seeds can pin the same
 * object the renderer reads, without a reportPresentation ↔ seeds cycle.
 * Radiology Settings → Report Style templates own these fields; clinic CRM
 * and the Report Letterhead Size dropdown do not.
 */

export const CARE_LETTERPAD = {
  kind: "care-letterpad" as const,
  clinicName: "CARE DIAGNOSTICS",
  /** Same wrap as generateReportPDF (jsPDF split of the printed pad). */
  addressLine1: "Near Bajla Mahila College, St. Francis School Road, Castair's Town, DEOGHAR-814 112",
  addressLine2: "(JHARKHAND)",
  address: "Near Bajla Mahila College, St. Francis School Road, Castair's Town, DEOGHAR-814 112 (JHARKHAND)",
  phones: "75490 99099, 99734 97200",
  email: "care.deoghar@gmail.com",
  website: "www.caredeoghar.com",
  logoHeight: "22mm",
  addressFontSize: "7.2pt",
  logoSrc: "/care-diagnostics-letterhead-logo.png",
  radiologist: "Dr. Sugandha Priyadarshini",
  credentials: "MD (Radiodiagnosis & Medical Imaging)",
  servicesRow1: "MULTI SLICE CT SCAN  |  3D/4D ULTRA SOUND  |  COLOUR DOPPLER  |  MAMMOGRAPHY  |  ECHO  |  DIGITAL X-RAY  |  ECG/EEG",
  servicesRow2: "PATHOLAB  |  OPG  |  TMT  |  NCV/EMG  |  ELASTOGRAPHY/ FIBROSCAN  |  UPPER GI ENDOSCOPY  |  HSG  |  BARIUM STUDY  |  TVS",
  disclaimer: "Radiological diagnosis is not always conclusive & often vary with clinical course of the disease or response to treatment. This report is not for medico-legal purpose.",
} as const;

/**
 * Where the pre-printed pad's own chrome sits, measured ON the sheet.
 *
 * The clinic prints on two kinds of paper. Plain A4 carries nothing, so the
 * software draws the wordmark and the address itself — the Header ON path, and
 * it is unchanged here. The pad carries them already, and the Header switch
 * going OFF has always meant "do not print them again". It has never meant
 * "move the report up into them", which is what deleting the band does: the
 * patient line lands on the printed address.
 *
 * Measured 27 Nov on the owner's own scan of a pad (`CARE LETTERPAD A4.pdf`,
 * Adobe Scan) and normalised to A4 first: that scan's own page is US Letter
 * (MediaBox 544.5 × 792 pt = 279.4 mm tall), so every figure below is the
 * sheet's millimetres × 297 / 279.4 = 1.0630, and anyone re-measuring without
 * that step reads ~6 % low. The words come out of the scan's invisible text
 * layer, each line by the baseline the sheet places it on: the wordmark's ink
 * runs from ~9.7 mm down to its 28.4 mm baseline, the address line baselines at
 * 34.2 mm and the phone / email line at 40.6 mm with 3.9 mm of glyph, so the
 * printed header's last ink is ~41.6 mm counting descenders. At the other end
 * the name baselines at 264.3 mm (cap top 260.5), the degree at 269.0, the
 * services bar's two rows at 275.7 and 281.2 – 283.3 and the disclaimer at
 * 287.8 – 289.8 then 292.0.
 *
 * The number below is what the renderer reserves so a report printed on the pad
 * stays inside the blank window the paper leaves it. The sheet's own `@page`
 * margin is 4 mm, so a 44 mm band puts the first printed line — the patient row
 * — at ~50 mm from the top edge, ~8 mm clear of the 41.6 mm the pad's phone line
 * reaches. It is a constant, not a setting, because it describes a physical
 * object the clinic owns; a reprint of the pad with a different layout changes
 * this line and nothing else.
 *
 * The foot band was deliberately left unreserved for as long as the pad path
 * had only one surface to defend: the same bytes become the emailed PDF, the
 * PACS copy and the public link, where no paper is involved and the services
 * bar and the disclaimer have to be on the page. The owner ruled the other way
 * on 27 Nov — "footer band on pad should only have sign because its already
 * pre printed with Dr. Sugandha Priyadarshini with degree" — and accepts the
 * back-and-forth ("we want only forward changes, even if it changes back we are
 * not concerned"), so `CARE_LETTERPAD_PREPRINTED_FOOT_MM` below now reserves it
 * too, and a report signed on pad paper carries the mark, the status stamp and
 * the QR in its electronic copies instead of the typed identity, the bar and
 * the disclaimer.
 */
export const CARE_LETTERPAD_PREPRINTED_HEADER_MM = 44;

/**
 * What a report printed on the pad keeps empty at the BOTTOM of the sheet, mm.
 *
 * Measured on the same scan, normalised the same way. This foot's FIRST INK is
 * the printed name's capitals at 260.5 mm — that line baselines at 264.3 mm with
 * 5.2 mm of glyph, so ~3.8 mm of it sits above the baseline and anchoring to the
 * baseline would drop our mark into the letters. Then the degree at 269.0, the
 * services bar at 275.7 and 281.2 – 283.3, and the disclaimer to ~292.8. Below
 * 260.5 mm the paper is already written; the mark belongs above it, which is
 * where she signs.
 *
 * It is a reserve, not just a deletion, because the band is bottom-anchored:
 * the print page pins the sheet to exactly the printable height (290 mm inside
 * an `@page` margin of 4 mm / 3 mm) and aligns its `tfoot` cell to the bottom,
 * so emptying the band of the ink it duplicated slides the mark DOWN onto the
 * printed services bar. Printable area ends at 4 + 290 = 294 mm and the paper's
 * foot runs from 260.5 mm to that edge, so 33.5 mm of the band was already the
 * pad's. The reserve is 35 mm = those 33.5 mm plus 1.5 mm of air, which puts the
 * mark's bottom edge at 259.0 mm. Because the ink it replaces measured the same
 * 33.5 mm, the band costs the page 1.5 mm and not 35.
 *
 * Two things the pad does NOT pre-print leave the signed report with this
 * change, because the ruling was "only have sign": the registration number and
 * the signing timestamp. The sign date stays on the page as the status stamp,
 * and both survive in the database record and behind the verification QR.
 */
export const CARE_LETTERPAD_PREPRINTED_FOOT_MM = 35;

/** Template-definition subset (no logoSrc / combined address — those stay renderer-only). */
export const CARE_LETTERPAD_TEMPLATE_FIELDS = {
  kind: CARE_LETTERPAD.kind,
  clinicName: CARE_LETTERPAD.clinicName,
  addressLine1: CARE_LETTERPAD.addressLine1,
  addressLine2: CARE_LETTERPAD.addressLine2,
  phones: CARE_LETTERPAD.phones,
  email: CARE_LETTERPAD.email,
  website: CARE_LETTERPAD.website,
  logoHeight: CARE_LETTERPAD.logoHeight,
  addressFontSize: CARE_LETTERPAD.addressFontSize,
  radiologist: CARE_LETTERPAD.radiologist,
  credentials: CARE_LETTERPAD.credentials,
  servicesRow1: CARE_LETTERPAD.servicesRow1,
  servicesRow2: CARE_LETTERPAD.servicesRow2,
  disclaimer: CARE_LETTERPAD.disclaimer,
} as const;

export type CareLetterheadChrome = {
  kind?: "care-letterpad" | "clinic";
  clinicName?: string;
  addressLine1?: string;
  addressLine2?: string;
  phones?: string;
  email?: string;
  website?: string;
  logoHeight?: string;
  addressFontSize?: string;
  radiologist?: string;
  credentials?: string;
  servicesRow1?: string;
  servicesRow2?: string;
  disclaimer?: string;
};

/** CARE defaults overlaid with template.letterhead — literals widen to string. */
export type ResolvedLetterheadChrome = {
  [K in keyof typeof CARE_LETTERPAD]: K extends "kind" ? "care-letterpad" | "clinic" : string;
};

export function resolveLetterheadChrome(template: { id?: string; letterhead?: CareLetterheadChrome }): ResolvedLetterheadChrome {
  const overlay = template.letterhead ?? {};
  return { ...CARE_LETTERPAD, ...overlay, kind: overlay.kind ?? CARE_LETTERPAD.kind };
}

export function usesCareLetterpad(template: { id?: string; letterhead?: { kind?: string } }): boolean {
  if (template.letterhead?.kind === "clinic") return false;
  if (template.letterhead?.kind === "care-letterpad") return true;
  return template.id === "care-premium" || template.id === "care-classic";
}

/**
 * Letter-pad header metrics from the presentation template (Settings Center).
 * Appended after Style/letterhead-scale CSS so Classic/Premium keep the ERP PDF
 * wordmark unless the template itself changes logoHeight / addressFontSize.
 */
export function letterPadErpPdfLockCss(chrome: CareLetterheadChrome = CARE_LETTERPAD): string {
  const logoH = chrome.logoHeight || CARE_LETTERPAD.logoHeight;
  const addrPt = chrome.addressFontSize || CARE_LETTERPAD.addressFontSize;
  return `
    /* Presentation-template letter-pad header (Radiology Settings → Report Style) */
    @page { margin: 4mm 6mm 3mm 6mm !important; }
    .letterpad .hdr {
      padding: 0 !important;
      gap: 0 !important;
      background: #fff !important;
      border: none !important;
      border-bottom: none !important;
      align-items: flex-start !important;
      overflow: visible !important;
    }
    .letterpad .hdr::before { display: none !important; }
    .letterpad .hdr-inner,
    .letterpad .hdr-inner.letterpad-bill {
      display: flex !important;
      flex-direction: row !important;
      align-items: flex-start !important;
      justify-content: space-between !important;
      gap: 8mm !important;
      width: 100% !important;
      padding: 0 !important;
    }
    .letterpad .hdr img.logo,
    .letterpad .letterpad-bill img.logo {
      width: auto !important;
      height: ${logoH} !important;
      max-width: 65mm !important;
      max-height: ${logoH} !important;
      object-fit: contain !important;
      object-position: left top !important;
    }
    .letterpad .hdr .contact,
    .letterpad .letterpad-bill .contact,
    .letterpad .letterpad-addr-right {
      max-width: none !important;
      width: auto !important;
      flex: 1 1 auto !important;
      margin: 4mm 0 0 0 !important;
      text-align: right !important;
      font-family: Helvetica, Arial, sans-serif !important;
      font-size: ${addrPt} !important;
      line-height: 3.1mm !important;
      font-weight: 400 !important;
      color: #141414 !important;
      text-transform: none !important;
      letter-spacing: 0 !important;
    }
    .letterpad .hdr-rule {
      display: block !important;
      border: none !important;
      border-top: 0.35mm solid #141414 !important;
      margin: 2mm 0 0 !important;
      height: 0 !important;
    }
    /* Kill presentation-template letter-spacing that turns CLINICAL into C L I N I C A L */
    .letterpad .section-heading,
    .letterpad .study-title-bar,
    .letterpad .study-title,
    .letterpad h3,
    .letterpad .image-panel-heading,
    .letterpad .body,
    .letterpad .body p,
    .letterpad .body span {
      letter-spacing: 0 !important;
      word-spacing: normal !important;
    }
    .letterpad .body {
      text-align: left !important;
      white-space: pre-wrap !important;
    }
    .letterpad .letterpad-demo-wrap { padding: 3.5mm 0 0 !important; }
    .letterpad .letterpad-demo {
      font-family: Helvetica, Arial, sans-serif !important;
      font-size: 9.5pt !important;
      color: #000 !important;
      table-layout: fixed !important;
      width: 100% !important;
    }
    .letterpad .letterpad-demo .ld-right { text-align: right !important; white-space: nowrap !important; width: 38% !important; }
    .letterpad .letterpad-demo .ld-left { text-align: left !important; width: 62% !important; overflow-wrap: anywhere !important; }
    .letterpad .body { font-size: 10pt !important; }
  `;
}
