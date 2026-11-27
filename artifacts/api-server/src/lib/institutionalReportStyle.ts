/**
 * institutionalReportStyle.ts — maps clinic Style settings
 * (radiology_institutional_styles) onto the shared report renderer.
 *
 * Presentation only: produces a customCss fragment and shallow template
 * overrides (logo / signature / DICOM placement, fonts, heading decoration,
 * line gap, findings emphasis, letterhead sizes, header rule). Never touches
 * clinical wording.
 */

import { defaultHeaderCfg, type RenderableTemplate } from "./reportPresentation";
import { usesCareLetterpad } from "./careLetterheadChrome";
import {
  buildLetterheadScaleCss,
  coerceHeaderScale,
  coerceLogoScale,
  HEADER_CONTACT_PX,
  HEADER_NAME_PX,
  HEADER_TAGLINE_PX,
  LOGO_PX,
  type HeaderScale,
  type LetterheadScaleInput,
  type LogoScale,
} from "./reportLetterheadScale";

export const LOGO_POSITIONS = ["left", "center", "right"] as const;
export type LogoPosition = (typeof LOGO_POSITIONS)[number];

export const TEXT_ALIGNS = ["left", "center", "right"] as const;
export type TextAlign = (typeof TEXT_ALIGNS)[number];

export const SIGNATURE_POSITIONS = ["left", "center", "right"] as const;
export type SignaturePosition = (typeof SIGNATURE_POSITIONS)[number];

export const IMAGE_PLACEMENTS = ["inline", "side-panel", "end"] as const;
export type ImagePlacement = (typeof IMAGE_PLACEMENTS)[number];

export const KEY_IMAGE_FITS = ["contain", "cover"] as const;
export type KeyImageFit = (typeof KEY_IMAGE_FITS)[number];

export const KEY_IMAGE_ASPECTS = ["square", "fill"] as const;
export type KeyImageAspect = (typeof KEY_IMAGE_ASPECTS)[number];

export const DEMOGRAPHY_ALIGNS = ["extreme_right", "mid"] as const;
export type DemographyAlign = (typeof DEMOGRAPHY_ALIGNS)[number];

export const HEADING_STYLES = ["plain", "bold", "underlined", "bold_underlined"] as const;
export type HeadingStyle = (typeof HEADING_STYLES)[number];

export const ABNORMAL_EMPHASIS = ["none", "bold_abnormal", "bold_impression", "bold_both"] as const;
export type AbnormalEmphasis = (typeof ABNORMAL_EMPHASIS)[number];

export const SPACING_PRESETS = ["compact", "standard", "comfortable"] as const;
export type SpacingPreset = (typeof SPACING_PRESETS)[number];

export const FONT_SIZE_PRESETS = ["small", "standard", "large"] as const;
export type FontSizePreset = (typeof FONT_SIZE_PRESETS)[number];

export const STUDY_TITLE_STYLES = ["plain", "underlined", "bar"] as const;
export type StudyTitleStyle = (typeof STUDY_TITLE_STYLES)[number];

export const HEADER_RULE_THICKNESSES = ["thin", "medium", "thick", "extra"] as const;
export type HeaderRuleThickness = (typeof HEADER_RULE_THICKNESSES)[number];

export const HEADER_RULE_COLORS = ["accent", "black", "slate", "navy"] as const;
export type HeaderRuleColor = (typeof HEADER_RULE_COLORS)[number];

/** Short keys stored in DB → CSS font-family stacks (approved / safe). */
export const REPORT_FONT_KEYS = {
  segoe: "'Segoe UI', Helvetica, Arial, sans-serif",
  helvetica: "Helvetica, Arial, sans-serif",
  arial: "Arial, sans-serif",
  georgia: "Georgia, 'Times New Roman', serif",
  times: "'Times New Roman', Times, serif",
  palatino: "'Palatino Linotype', Georgia, serif",
  verdana: "Verdana, Geneva, sans-serif",
  tahoma: "Tahoma, Geneva, sans-serif",
  courier: "'Courier New', Courier, monospace",
} as const;
export type ReportFontKey = keyof typeof REPORT_FONT_KEYS;

export interface InstitutionalReportStyle {
  headingStyle?: string | null;
  subheadingStyle?: string | null;
  abnormalEmphasis?: string | null;
  spacing?: string | null;
  lineGap?: string | null;
  printLayout?: string | null;
  margins?: string | null;
  fontSize?: string | null;
  fontFamily?: string | null;
  logoPosition?: string | null;
  signaturePosition?: string | null;
  imagePlacement?: string | null;
  /** Key-image object-fit inside the port: contain | cover */
  keyImageFit?: string | null;
  /** Key-image port shape: square (1:1) | fill (stretch to rail height) */
  keyImageAspect?: string | null;
  /** AGE/SEX + DATE: extreme_right | mid */
  demographyAlign?: string | null;
  studyTitleStyle?: string | null;
  logoScale?: string | null;
  clinicNameScale?: string | null;
  addressScale?: string | null;
  nameAlign?: string | null;
  addressAlign?: string | null;
  headerRuleEnabled?: boolean | null;
  headerRuleThickness?: string | null;
  headerRuleColor?: string | null;
  showDigitalSignature?: boolean | null;
  showQrVerification?: boolean | null;
}

export function coerceLogoPosition(raw: unknown): LogoPosition {
  return LOGO_POSITIONS.includes(raw as LogoPosition) ? (raw as LogoPosition) : "left";
}

export function coerceTextAlign(raw: unknown, fallback: TextAlign = "left"): TextAlign {
  return TEXT_ALIGNS.includes(raw as TextAlign) ? (raw as TextAlign) : fallback;
}

export function coerceSignaturePosition(raw: unknown): SignaturePosition {
  return SIGNATURE_POSITIONS.includes(raw as SignaturePosition) ? (raw as SignaturePosition) : "right";
}

export function coerceImagePlacement(raw: unknown): ImagePlacement {
  return IMAGE_PLACEMENTS.includes(raw as ImagePlacement) ? (raw as ImagePlacement) : "inline";
}

export function coerceKeyImageFit(raw: unknown): KeyImageFit {
  return KEY_IMAGE_FITS.includes(raw as KeyImageFit) ? (raw as KeyImageFit) : "contain";
}

export function coerceKeyImageAspect(raw: unknown): KeyImageAspect {
  return KEY_IMAGE_ASPECTS.includes(raw as KeyImageAspect) ? (raw as KeyImageAspect) : "square";
}

export function coerceDemographyAlign(raw: unknown): DemographyAlign {
  return DEMOGRAPHY_ALIGNS.includes(raw as DemographyAlign) ? (raw as DemographyAlign) : "extreme_right";
}

export function coerceHeadingStyle(raw: unknown): HeadingStyle {
  return HEADING_STYLES.includes(raw as HeadingStyle) ? (raw as HeadingStyle) : "underlined";
}

export function coerceAbnormalEmphasis(raw: unknown): AbnormalEmphasis {
  return ABNORMAL_EMPHASIS.includes(raw as AbnormalEmphasis) ? (raw as AbnormalEmphasis) : "bold_abnormal";
}

export function coerceSpacing(raw: unknown): SpacingPreset {
  return SPACING_PRESETS.includes(raw as SpacingPreset) ? (raw as SpacingPreset) : "standard";
}

export function coerceFontSize(raw: unknown): FontSizePreset {
  return FONT_SIZE_PRESETS.includes(raw as FontSizePreset) ? (raw as FontSizePreset) : "standard";
}

export function coerceStudyTitleStyle(raw: unknown): StudyTitleStyle {
  return STUDY_TITLE_STYLES.includes(raw as StudyTitleStyle) ? (raw as StudyTitleStyle) : "underlined";
}

export function coerceFontFamilyKey(raw: unknown): ReportFontKey {
  return raw != null && String(raw) in REPORT_FONT_KEYS ? (String(raw) as ReportFontKey) : "arial";
}

export function resolveFontFamilyCss(raw: unknown): string {
  return REPORT_FONT_KEYS[coerceFontFamilyKey(raw)];
}

export function coerceHeaderRuleThickness(raw: unknown): HeaderRuleThickness {
  return HEADER_RULE_THICKNESSES.includes(raw as HeaderRuleThickness)
    ? (raw as HeaderRuleThickness)
    : "medium";
}

export function coerceHeaderRuleColor(raw: unknown): HeaderRuleColor {
  return HEADER_RULE_COLORS.includes(raw as HeaderRuleColor) ? (raw as HeaderRuleColor) : "accent";
}

const FONT_PX: Record<FontSizePreset, string> = {
  small: "12.5px",
  standard: "14px",
  large: "16px",
};

const MARGIN_CSS: Record<string, string> = {
  narrow: "14mm 10mm",
  standard: "14mm",
  wide: "20mm 25mm",
};

const LINE_HEIGHT: Record<SpacingPreset, string> = {
  compact: "1.25",
  standard: "1.45",
  comfortable: "1.7",
};

const LINE_GAP: Record<SpacingPreset, string> = {
  compact: "2px",
  standard: "8px",
  comfortable: "14px",
};

const SECTION_GAP: Record<SpacingPreset, string> = {
  compact: "6px",
  standard: "12px",
  comfortable: "18px",
};

const RULE_PX: Record<HeaderRuleThickness, number> = {
  thin: 1,
  medium: 2,
  thick: 3,
  extra: 5,
};

const RULE_COLOR: Record<HeaderRuleColor, string> = {
  accent: "#1e1b4b",
  black: "#111111",
  slate: "#64748b",
  navy: "#1e3a8a",
};

function headingDecorationCss(style: HeadingStyle, selector: string): string {
  switch (style) {
    case "plain":
      return `
      ${selector} {
        font-weight: 500 !important;
        text-decoration: none !important;
        border-bottom: none !important;
      }`;
    case "bold":
      return `
      ${selector} {
        font-weight: 800 !important;
        text-decoration: none !important;
        border-bottom: none !important;
      }`;
    case "underlined":
      return `
      ${selector} {
        font-weight: 600 !important;
        text-decoration: underline !important;
        text-underline-offset: 3px !important;
        border-bottom: none !important;
      }`;
    case "bold_underlined":
    default:
      return `
      ${selector} {
        font-weight: 800 !important;
        text-decoration: underline !important;
        text-underline-offset: 3px !important;
        border-bottom: none !important;
      }`;
  }
}

function studyTitleCss(style: StudyTitleStyle): string {
  switch (style) {
    case "plain":
      return `
      .study-title-bar {
        text-decoration: none !important;
        background: transparent !important;
        clear: none !important;
      }`;
    case "bar":
      return `
      .study-title-bar {
        text-decoration: none !important;
      }`;
    case "underlined":
    default:
      return `
      .study-title-bar {
        text-decoration: underline !important;
        text-underline-offset: 4px !important;
        background: transparent !important;
      }`;
  }
}

function logoPositionCss(pos: LogoPosition): string {
  switch (pos) {
    case "center":
      return `
      .hdr-inner {
        flex-direction: column !important;
        align-items: center !important;
        text-align: center !important;
        gap: 8px !important;
      }
      .hdr-inner .hdr-brand { flex: 0 1 auto !important; }
      .hdr-inner .contact {
        margin-left: 0 !important;
        margin-right: 0 !important;
        width: 100%;
      }`;
    case "right":
      return `
      .hdr-inner { flex-direction: row-reverse !important; }
      .hdr-inner .contact {
        margin-left: 0 !important;
        margin-right: auto !important;
      }`;
    case "left":
    default:
      return `
      .hdr-inner { flex-direction: row !important; }
      .hdr-inner .contact { margin-left: auto !important; margin-right: 0 !important; }`;
  }
}

function nameAlignCss(align: TextAlign): string {
  return `
      .hdr-inner .hdr-brand { text-align: ${align} !important; }
      .hdr-inner .name, .hdr-inner .tagline { text-align: ${align} !important; }`;
}

function addressAlignCss(align: TextAlign): string {
  return `
      .hdr-inner .contact { text-align: ${align} !important; }
      .hdr-address-bar { text-align: ${align} !important; }`;
}

function letterheadSizeCss(
  logoScale: LogoScale,
  nameScale: HeaderScale,
  addressScale: HeaderScale,
): string {
  const logoPx = LOGO_PX[logoScale];
  const namePx = HEADER_NAME_PX[nameScale];
  const contactPx = HEADER_CONTACT_PX[addressScale];
  const taglinePx = HEADER_TAGLINE_PX[nameScale];
  const addressBarPx = HEADER_CONTACT_PX[addressScale];
  const contactLineHeight = addressScale === "standard" ? 1.4 : 1.5;
  return `
      /* Letterhead sizes (Style settings) */
      .hdr img.logo { width: ${logoPx}px !important; height: ${logoPx}px !important; }
      .hdr .name { font-size: ${namePx}px !important; }
      .hdr .tagline { font-size: ${taglinePx}px !important; }
      .hdr .contact { font-size: ${contactPx}px !important; line-height: ${contactLineHeight} !important; }
      .hdr-address-bar { font-size: ${addressBarPx}px !important; line-height: ${contactLineHeight} !important; }`;
}

function headerRuleCss(
  enabled: boolean,
  thickness: HeaderRuleThickness,
  colorKey: HeaderRuleColor,
): string {
  if (!enabled) {
    return `
      .hdr { border-bottom: none !important; }
      .hdr-rule { display: none !important; }
      .hdr-address-bar { border-bottom: none !important; }`;
  }
  const px = RULE_PX[thickness];
  const color = RULE_COLOR[colorKey];
  return `
      .hdr { border-bottom: none !important; }
      .hdr-address-bar { border-bottom: none !important; }
      .hdr-rule {
        display: block !important;
        border: none !important;
        border-top: ${px}px solid ${color} !important;
        margin: 4px 0 10px !important;
        height: 0 !important;
      }`;
}

function signaturePositionCss(pos: SignaturePosition): string {
  const justify =
    pos === "left" ? "flex-start" : pos === "center" ? "center" : "flex-end";
  return `
      .sigs { justify-content: ${justify} !important; }`;
}

function findingsEmphasisCss(emphasis: AbnormalEmphasis): string {
  if (emphasis === "none") {
    return `
      .body strong, .body b, .impression strong, .impression b {
        font-weight: inherit !important;
      }
      .findings-abnormal, .abnormal-term {
        font-weight: inherit !important;
      }`;
  }
  const boldFindings = emphasis === "bold_abnormal" || emphasis === "bold_both";
  const boldImpression = emphasis === "bold_impression" || emphasis === "bold_both";
  return `
      ${boldFindings ? `
      .body .findings-abnormal, .body .abnormal-term, .body strong.findings-abnormal {
        font-weight: 800 !important;
      }` : `
      .body .findings-abnormal, .body .abnormal-term {
        font-weight: inherit !important;
      }`}
      ${boldImpression ? `
      .impression, .impression strong, .impression li {
        font-weight: 700 !important;
      }` : ""}`;
}

/** Key-image port shape + fit — Style settings override (defaults: square + contain). */
export function keyImageLayoutCss(style: InstitutionalReportStyle | null | undefined): string {
  const fit = coerceKeyImageFit(style?.keyImageFit);
  const aspect = coerceKeyImageAspect(style?.keyImageAspect);
  if (aspect === "fill") {
    return `
      .image-panel-side .image-cell { aspect-ratio: auto !important; flex: 1 1 0 !important; width: 100% !important; max-width: none !important; }
      .image-viewport { aspect-ratio: auto !important; flex: 1 1 0 !important; min-height: 18mm !important; }
      .image-viewport .dicom-img { object-fit: ${fit} !important; }
    `;
  }
  return `
      .content-area.has-side-images > .image-panel-side { vertical-align: top !important; height: auto !important; }
      .image-panel-side.image-panel-keyrail { height: auto !important; min-height: 0 !important; }
      .image-panel-side[data-image-count="1"] { --ki-size: 48mm !important; }
      .image-panel-side[data-image-count="2"] { --ki-size: 40mm !important; }
      .image-panel-side[data-image-count="3"] { --ki-size: 32mm !important; }
      .image-panel-side[data-image-count="4"] { --ki-size: 26mm !important; }
      .image-panel-side[data-image-count="5"] { --ki-size: 22mm !important; }
      .image-panel-side[data-image-count="6"] { --ki-size: 18mm !important; }
      .image-panel-side .image-cell {
        flex: 0 0 auto !important;
        /* The SQUARE belongs to the port, not to the tile. A 1/1 ratio on the cell
           left a caption zero space and the cell's overflow:hidden clipped it out
           of the print entirely — the words were in the HTML and never on paper. */
        width: min(100%, var(--ki-size, 48mm)) !important;
        max-width: 100% !important;
        align-self: flex-start !important;
      }
      .image-viewport {
        flex: 0 0 auto !important;
        aspect-ratio: 1 / 1 !important;
        height: auto !important;
        min-height: 0 !important;
      }
      .image-viewport .dicom-img { object-fit: ${fit} !important; }
    `;
}

/** AGE/SEX + DATE flush to the right edge of the demography block. */
export function demographyAlignCss(style: InstitutionalReportStyle | null | undefined): string {
  const align = coerceDemographyAlign(style?.demographyAlign);
  if (align === "mid") {
    return `
      .letterpad-demo .ld-right { text-align: left !important; }
    `;
  }
  return `
      .letterpad-demo .ld-right { text-align: right !important; white-space: nowrap !important; }
      .letterpad-demo .ld-left { text-align: left !important; }
    `;
}

/**
 * A per-report typography nudge, applied on top of the clinic's Style settings.
 *
 * This exists because the settings ladder is coarse — three font sizes and three
 * spacings for every report in the clinic — while the thing a radiologist is
 * actually looking at is ONE report that will not fit on its page. Steps are
 * relative, never absolute, so Settings stays the default and an adjustment is
 * only ever a deviation from it for the report it was made on.
 *
 * The nudge is applied here, in the one function that turns a style row into CSS,
 * rather than in a caller: the print preview, the server PDF, the public PDF and
 * the draft preview all already reach typography through
 * `buildInstitutionalStyleCss`, so a second place to compute sizes is exactly the
 * bug this module keeps being asked to fix.
 */
export type ReportFormatNudge = { fontSizeSteps?: number; spacingSteps?: number };

/** One click is one point of type; four clicks either way is the whole reachable range. */
const FONT_STEP_PX = 1;
const LINE_HEIGHT_STEP = 0.05;
const GAP_STEP_PX = 3;
const SECTION_GAP_STEP_PX = 4;
export const MAX_FORMAT_STEPS = 4;

function clampSteps(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-MAX_FORMAT_STEPS, Math.min(MAX_FORMAT_STEPS, Math.round(n)));
}

/** Normalise whatever arrived on a request — query string or JSON body. Absent,
 *  unparseable, or zero in both directions → no nudge. */
export function parseReportFormatNudge(request: unknown): ReportFormatNudge | null {
  const q = request as Record<string, unknown> | undefined;
  if (!q) return null;
  const fontSizeSteps = clampSteps(q.fontSizeSteps);
  const spacingSteps = clampSteps(q.spacingSteps);
  if (!fontSizeSteps && !spacingSteps) return null;
  return { fontSizeSteps, spacingSteps };
}

function px(css: string, fallback: number): number {
  const n = Number.parseFloat(css);
  return Number.isFinite(n) ? n : fallback;
}

export function hasFormatNudge(nudge: ReportFormatNudge | null | undefined): boolean {
  return !!nudge && ((nudge.fontSizeSteps ?? 0) !== 0 || (nudge.spacingSteps ?? 0) !== 0);
}

/**
 * Which typography the document prints at — the frozen-or-live decision that
 * `effectiveReportIdentity` and `effectiveSignerDisplay` already make for the
 * patient half and the signer half of the same snapshot.
 *
 * A signed report answers this from its own signing event. The ± steps were the
 * radiologist's last edit before they pressed Sign: they proofed the page, found
 * it would not fit, and made it fit. Freezing them is what lets the signed PDF be
 * THAT document; dropping them, which is what this path used to do, means the one
 * page previewed on screen becomes two pages as soon as the signature lands.
 *
 * So: the frozen steps win when there are any; a signed document with no frozen
 * steps prints as it did before the capture existed (no nudge — reprinting a
 * signed report must never be re-typeset by whatever a caller happened to pass);
 * and a draft follows the live request, unchanged.
 */
export function effectiveFormatNudge({
  frozenFormat,
  isSigned,
  liveFormat,
}: {
  frozenFormat?: ReportFormatNudge | null;
  isSigned: boolean;
  liveFormat?: ReportFormatNudge | null;
}): ReportFormatNudge | null {
  if (frozenFormat) return frozenFormat;
  return isSigned ? null : (liveFormat ?? null);
}

/**
 * Which sheet the document prints on, applied to the template that renders it.
 *
 * `false` is the radiologist's Header-OFF switch: the clinic's pre-printed pad
 * carries the CARE wordmark, the address and the phone lines across the top of
 * the sheet already, so the software must put no ink there. It must not move the
 * report up into that band either — which is what the switch used to do, because
 * its only effect was to delete the header's height along with its text. `blank`
 * keeps the measured band and drops the ink, so the same report is the same
 * layout on either sheet.
 *
 * Only the letter-pad templates have a pre-printed sibling to agree with, so a
 * clinic-branded template is returned untouched.
 */
export function withLetterpadHeader(
  template: RenderableTemplate,
  headerShown: boolean | null,
): RenderableTemplate {
  if (headerShown !== false) return template;
  if (!usesCareLetterpad(template)) return template;
  return {
    ...template,
    headerCfg: { ...(template.headerCfg ?? defaultHeaderCfg(template)), blank: true },
  };
}

/**
 * The sizes the Style font tier means on the letter-pad prose. `standard` is the
 * size the chrome has always pinned (10pt), so a clinic on the default tier
 * prints exactly what it printed before; the tiers either side of it move the
 * prose by a point. Measured 27 Nov on the clinic's own style row, all three
 * tiers produced byte-identical print geometry while the pin held — the control
 * did nothing on the surface the clinic actually prints.
 */
const LETTERPAD_FONT_PT: Record<FontSizePreset, number> = { small: 9, standard: 10, large: 11 };

export function letterpadBodyFontSizePt(
  style: InstitutionalReportStyle | null | undefined,
): number {
  return LETTERPAD_FONT_PT[coerceFontSize(style?.fontSize)];
}

/**
 * Style → Font size stated where the letter-pad can actually see it. The chrome
 * fragment is appended after this one, so at `.letterpad .body` specificity its
 * pin wins; the same `body` ancestor the ± step uses is what makes the tier
 * reach the page.
 *
 * Nothing is emitted for the tier the chrome already pins, so a clinic on the
 * default setting gets the same bytes as before this control worked.
 */
export function buildLetterpadFontCss(
  style: InstitutionalReportStyle | null | undefined,
): string {
  const pt = letterpadBodyFontSizePt(style);
  if (pt === LETTERPAD_FONT_PT.standard) return "";
  return `
      /* Style → Font size, against the letter-pad's own body pin */
      body .letterpad .body { font-size: ${pt}pt !important; }
    `;
}

/**
 * The per-report ± step, stated against the letter-pad's body size rather than
 * the `body, .body` override the chrome outranks. Only emitted when a step was
 * actually taken, and after `buildLetterpadFontCss`, so a step composes with the
 * clinic's tier instead of replacing it.
 */
export function buildLetterpadFormatCss(
  format: ReportFormatNudge | null | undefined,
  basePt: number = LETTERPAD_FONT_PT.standard,
): string {
  const steps = clampSteps(format?.fontSizeSteps);
  if (!steps) return "";
  // `body .letterpad .body` rather than `.letterpad .body`: the chrome CSS is
  // appended AFTER this fragment, so at equal specificity its pinned
  // `!important` rule wins regardless of who emits last. One ancestor selector
  // makes the step deterministic without depending on stylesheet order.
  // The sign is written out (`- 2px`, not `+-2px`) so no parser has to guess.
  const sign = steps > 0 ? "+" : "-";
  return `
      /* Print Preview typography step, measured from the letter-pad's body size */
      body .letterpad .body { font-size: calc(${basePt}pt ${sign} ${Math.abs(steps)}px) !important; }
    `;
}

/**
 * Build the institutional customCss fragment appended last by renderReportDocument.
 * Always returns a string (may be empty when style is null).
 */
export function buildInstitutionalStyleCss(
  style: InstitutionalReportStyle | null | undefined,
  opts?: { skipLetterheadChrome?: boolean; format?: ReportFormatNudge | null },
): string {
  const layoutExtras = `${keyImageLayoutCss(style)}${demographyAlignCss(style)}`;
  if (!style) return layoutExtras;

  const spacing = coerceSpacing(style.lineGap ?? style.spacing);
  const fontSize = coerceFontSize(style.fontSize);
  const fontSteps = clampSteps(opts?.format?.fontSizeSteps);
  const gapSteps = clampSteps(opts?.format?.spacingSteps);
  const fs = `${px(FONT_PX[fontSize], 14) + fontSteps * FONT_STEP_PX}px`;
  const lineHt = (px(LINE_HEIGHT[spacing], 1.45) + gapSteps * LINE_HEIGHT_STEP).toFixed(2);
  const lineGap = `${px(LINE_GAP[spacing], 8) + gapSteps * GAP_STEP_PX}px`;
  const sectionGap = `${px(SECTION_GAP[spacing], 12) + gapSteps * SECTION_GAP_STEP_PX}px`;
  const fontFamily = resolveFontFamilyCss(style.fontFamily);
  const heading = coerceHeadingStyle(style.headingStyle);
  const subheading = coerceHeadingStyle(style.subheadingStyle ?? style.headingStyle);
  const studyTitle = coerceStudyTitleStyle(style.studyTitleStyle);
  const logoPos = coerceLogoPosition(style.logoPosition);
  const nameAlign = coerceTextAlign(style.nameAlign, logoPos === "center" ? "center" : "left");
  const addressAlign = coerceTextAlign(style.addressAlign, "center");
  const sigPos = coerceSignaturePosition(style.signaturePosition);
  const abnormal = coerceAbnormalEmphasis(style.abnormalEmphasis);
  const logoScale = coerceLogoScale(style.logoScale);
  const nameScale = coerceHeaderScale(style.clinicNameScale);
  const addressScale = coerceHeaderScale(style.addressScale);
  const ruleEnabled = style.headerRuleEnabled !== false;
  const ruleThickness = coerceHeaderRuleThickness(style.headerRuleThickness);
  const ruleColor = coerceHeaderRuleColor(style.headerRuleColor);
  const marginVal = MARGIN_CSS[style.margins ?? "standard"] ?? MARGIN_CSS.standard;
  const skipChrome = opts?.skipLetterheadChrome === true;

  let css = `
      /* Institutional report style overrides */
      ${skipChrome ? "" : `@page { size: A4; margin: ${marginVal}; }`}
      body, .body {
        font-family: ${fontFamily} !important;
        font-size: ${fs} !important;
        line-height: ${lineHt} !important;
      }
      ${skipChrome ? `
      .patient-section, .study-title-bar, .section-heading,
      .impression, .sigbox, .ftr, .image-panel {
        font-family: ${fontFamily} !important;
      }` : `
      .hdr .name, .hdr .tagline, .hdr .contact, .hdr-address-bar,
      .patient-section, .study-title-bar, .section-heading,
      .impression, .sigbox, .ftr, .image-panel {
        font-family: ${fontFamily} !important;
      }`}
      .body p, .body div, .body li {
        margin-top: 0 !important;
        margin-bottom: ${lineGap} !important;
      }
      .section-heading, .image-panel-heading {
        margin-top: ${sectionGap} !important;
        margin-bottom: ${lineGap} !important;
      }
      ${headingDecorationCss(heading, ".section-heading")}
      ${headingDecorationCss(subheading, ".image-panel-heading, .body h3, .body h4, .subheading")}
      ${studyTitleCss(studyTitle)}
      ${skipChrome ? "" : logoPositionCss(logoPos)}
      ${skipChrome ? "" : nameAlignCss(nameAlign)}
      ${skipChrome ? "" : addressAlignCss(addressAlign)}
      ${skipChrome ? "" : letterheadSizeCss(logoScale, nameScale, addressScale)}
      ${skipChrome ? "" : headerRuleCss(ruleEnabled, ruleThickness, ruleColor)}
      ${signaturePositionCss(sigPos)}
      ${findingsEmphasisCss(abnormal)}
      ${keyImageLayoutCss(style)}
      ${demographyAlignCss(style)}
    `;

  if (style.printLayout === "half_page") {
    css += `
      body { height: 50% !important; border: 1px dashed #ccc !important; padding: 10px !important; }
    `;
  }

  return css;
}

/**
 * Shallow-clone a resolved template and apply institutional layout overrides
 * (DICOM image placement, signature visibility, QR). Does not mutate input.
 */
export function applyInstitutionalTemplateOverrides(
  template: RenderableTemplate,
  style: InstitutionalReportStyle | null | undefined,
): RenderableTemplate {
  if (!style) return template;

  const imagePlacement = coerceImagePlacement(style.imagePlacement);
  // Style UI "Inline with findings" is the letter-pad right rail (jsPDF /
  // Arhan MRI). Mapping it to after-body `inline` dumped a 2-up SELECTED
  // IMAGES gallery onto page 2 (PREVIEW-19). Only "end" stacks after the body.
  const layoutPlacement = imagePlacement === "end" ? "inline" : "side-panel";

  const next: RenderableTemplate = {
    ...template,
    layout: {
      ...template.layout,
      imagePlacement: layoutPlacement,
    },
    imagePanelCfg: {
      placement: layoutPlacement,
      panelWidthMm: template.imagePanelCfg?.panelWidthMm ?? 64,
    },
    headerCfg: {
      ...(template.headerCfg ?? {
        show: true,
        showLogo: true,
        showTagline: true,
        showContact: true,
        style: "underlined" as const,
      }),
      ...(usesCareLetterpad(template) ? {} : { logoPosition: coerceLogoPosition(style.logoPosition) }),
    },
    signatureCfg: {
      show: template.signatureCfg?.show ?? true,
      showImage:
        style.showDigitalSignature === false
          ? false
          : (template.signatureCfg?.showImage ?? true),
      align: coerceSignaturePosition(style.signaturePosition),
    },
    studyTitleCfg: {
      style:
        coerceStudyTitleStyle(style.studyTitleStyle) === "bar"
          ? "bar"
          : "plain",
    },
    qrCfg: {
      show: style.showQrVerification === false ? false : (template.qrCfg?.show ?? true),
    },
    spacingCfg: {
      lineHeight: LINE_HEIGHT[coerceSpacing(style.lineGap ?? style.spacing)],
      sectionGap: SECTION_GAP[coerceSpacing(style.lineGap ?? style.spacing)],
    },
    bodyLineHeight: LINE_HEIGHT[coerceSpacing(style.lineGap ?? style.spacing)],
  };

  return next;
}

/**
 * CSS appended to renderReportDocument for a print/preview surface.
 * CARE letter-pad templates skip the square-logo scale dropdown and Style
 * header chrome (logo position/size, address align, header rule, @page) —
 * those come from definition.letterhead instead.
 */
export function buildReportSurfaceCss(
  template: { id?: string; letterhead?: { kind?: string } },
  instStyle: InstitutionalReportStyle | null | undefined,
  scale?: LetterheadScaleInput,
  format?: ReportFormatNudge | null,
): string {
  const skipChrome = usesCareLetterpad(template);
  let css = "";
  if (!skipChrome) {
    css += buildLetterheadScaleCss(scale ?? {});
  }
  css += buildInstitutionalStyleCss(instStyle, { skipLetterheadChrome: skipChrome, format });
  if (skipChrome) {
    // Tier first, step second: both land on `body .letterpad .body`, so the
    // later rule wins and the ± step is measured from the tier below it.
    css += buildLetterpadFontCss(instStyle);
    css += buildLetterpadFormatCss(format, letterpadBodyFontSizePt(instStyle));
  }
  return css;
}

/** Defaults used by GET when no DB row exists and by Style UI presets. */
export const DEFAULT_INSTITUTIONAL_STYLE = {
  presetName: "Care Diagnostics Default",
  sectionOrder: "Technique,Findings,Impression",
  showClinicalHistory: true,
  showComparison: true,
  showRecommendation: true,
  showCriticalCommunication: true,
  showMeasurements: true,
  headingStyle: "underlined",
  subheadingStyle: "underlined",
  abnormalEmphasis: "bold_abnormal",
  spacing: "standard",
  lineGap: "standard",
  printLayout: "letterhead",
  margins: "standard",
  fontSize: "standard",
  fontFamily: "arial",
  logoPosition: "left",
  signaturePosition: "right",
  imagePlacement: "inline",
  studyTitleStyle: "underlined",
  logoScale: "large",
  clinicNameScale: "large",
  addressScale: "large",
  nameAlign: "left",
  addressAlign: "center",
  headerRuleEnabled: true,
  headerRuleThickness: "medium",
  headerRuleColor: "accent",
  showRadiologistName: true,
  showDegree: true,
  showRegNumber: true,
  showDigitalSignature: true,
  showTimestamp: true,
  showQrVerification: true,
  keyImageFit: "contain",
  keyImageAspect: "square",
  demographyAlign: "extreme_right",
} as const;
