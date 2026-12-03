#!/usr/bin/env node
/**
 * Render the two staff reconciliation slips from the clinic's printed pair and
 * measure them, without a server, a database or a deploy.
 *
 *   node scripts/preview-staff-reconciliation.mjs
 *
 * Writes tmp/staff-recon-preview/: one PNG + one PDF + one JSON measurement per
 * case. Geometry comes from the repo's own buildStaffDayCloseSlipHtml, run in
 * real Chromium under print media — not from reading the template.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "tmp", "staff-recon-preview");
mkdirSync(outDir, { recursive: true });

const slipTs = path.join(
  root,
  "artifacts",
  "diagnostic-erp",
  "src",
  "lib",
  "staffDayCloseSlip.ts",
);

// Strip types with the installed esbuild, then import the real module.
const require_ = createRequire(import.meta.url);
const esbuildDir = path.join(
  root,
  "node_modules",
  ".pnpm",
  "esbuild@0.27.3",
  "node_modules",
  "esbuild",
);
const esbuild = require_(esbuildDir);
const shim = path.join(outDir, "_slip.mjs");
// Bundled, not just transpiled: the slip imports ./dayCloseVocabulary, and a bare
// transform leaves that relative import dangling outside the source tree.
await esbuild.build({
  entryPoints: [slipTs],
  outfile: shim,
  bundle: true,
  format: "esm",
  platform: "neutral",
  logLevel: "error",
});
const { buildStaffDayCloseSlipHtml } = await import(pathToFileURL(shim).href);

// The slip footer buckets (3 Dec 2026): the quiet shape prints the anchor alone.
const QUIET_ACTIVITY = {
  billsEditedModified: 0,
  amountTestEdits: 0,
  referralEdits: 0,
  cancellations: 0,
  refunds: 0,
  bookReroutes: 0,
  deletions: 0,
  otherChanges: 0,
  reprints: 0,
};

// IST is +05:30, so 3:38 pm IST = 10:08 UTC and 3:28 pm IST = 09:58 UTC.
const cases = [
  {
    key: "suraj-234",
    label: "Closure #234 — SURAJ JHA (1-day window, dues collected)",
    closure: {
      id: 234,
      userName: "SURAJ JHA",
      closureDate: "2026-10-11",
      closedAt: "2026-10-11T10:08:00.000Z",
      coveredFromTs: "2026-10-10T10:08:00.000Z",
      coveredToTs: "2026-10-11T10:08:00.000Z",
      expectedCash: "106350",
      expectedUpi: "90100",
      expectedCard: "0",
      expectedCheque: "0",
      expectedOther: "0",
      totalBilled: "189950",
      totalDue: "6500",
      actualCash: "106350",
      actualUpi: "90100",
      actualCard: "0",
      actualCheque: "0",
      actualOther: "0",
      totalActual: "196450",
      variance: "0",
      drawerStatus: "balanced",
      denominations: null,
      denominationTotal: null,
      printActivity: {
        dueReceived: 13700,
        cancelledBillsAmount: 0,
        refundsAmount: 700,
        discountsGiven: 400,
        discountBills: [],
        activityCounts: QUIET_ACTIVITY,
        voucherEditsCount: 0,
        expenseDetails: [],
        totalExpenses: 0,
        cashExpenses: 0,
        digitalExpenses: 0,
      },
    },
  },
  {
    key: "vijay-233",
    label: "Closure #233 — VIJAY YADAV (3-day window, no dues collected)",
    closure: {
      id: 233,
      userName: "VIJAY YADAV",
      closureDate: "2026-10-11",
      closedAt: "2026-10-11T09:58:00.000Z",
      coveredFromTs: "2026-10-08T09:58:00.000Z",
      coveredToTs: "2026-10-11T09:58:00.000Z",
      expectedCash: "70150",
      expectedUpi: "53525",
      expectedCard: "0",
      expectedCheque: "0",
      expectedOther: "0",
      totalBilled: "125675",
      totalDue: "0",
      actualCash: "70150",
      actualUpi: "53525",
      actualCard: "0",
      actualCheque: "0",
      actualOther: "0",
      totalActual: "123675",
      variance: "0",
      drawerStatus: "balanced",
      denominations: null,
      denominationTotal: null,
      printActivity: {
        dueReceived: 0,
        cancelledBillsAmount: 0,
        refundsAmount: 2000,
        discountsGiven: 2325,
        discountBills: [],
        activityCounts: QUIET_ACTIVITY,
        voucherEditsCount: 0,
        expenseDetails: [],
        totalExpenses: 0,
        cashExpenses: 0,
        digitalExpenses: 0,
      },
    },
  },
  {
    key: "sanjeev-427",
    label: "Closure #427 — SANJEEV KUMAR, 3 Dec: 3 referral renames, 1 cancel, 2 refunds, 2 re-prints",
    closure: {
      id: 427,
      userName: "SANJEEV KUMAR",
      closureDate: "2026-12-03",
      closedAt: "2026-12-03T12:00:00.000Z",
      coveredFromTs: "2026-12-02T12:18:00.000Z",
      coveredToTs: "2026-12-03T12:00:00.000Z",
      expectedCash: "41200",
      expectedUpi: "18550",
      expectedCard: "0",
      expectedCheque: "0",
      expectedOther: "0",
      totalBilled: "56750",
      totalDue: "3000",
      totalExpected: "59750",
      billsCount: 88,
      paymentsCount: 91,
      actualCash: "41200",
      actualUpi: "18550",
      actualCard: "0",
      actualCheque: "0",
      actualOther: "0",
      totalActual: "59750",
      variance: "0",
      varianceNote: "",
      notes: "",
      drawerStatus: "not_physically_verified",
      denominations: { d500: 40, d200: 36, d100: 30, d50: 16, d20: 14, d10: 10, coins: 22 },
      denominationTotal: "33420",
      printActivity: {
        dueReceived: 6000,
        cancelledBillsAmount: 1500,
        refundsAmount: 2000,
        discountsGiven: 1250,
        discountBills: [],
        activityCounts: {
          billsEditedModified: 4,
          amountTestEdits: 0,
          referralEdits: 3,
          cancellations: 1,
          refunds: 2,
          bookReroutes: 0,
          deletions: 0,
          otherChanges: 0,
          reprints: 2,
        },
        voucherEditsCount: 0,
        expenseDetails: [
          { id: 1, amount: 500, category: "Tea", description: "Canteen", paymentMode: "cash" },
          { id: 2, amount: 150, category: "Newspaper", description: "", paymentMode: "cash" },
        ],
        totalExpenses: 650,
        cashExpenses: 650,
        digitalExpenses: 0,
      },
    },
  },
  {
    key: "worst-case",
    label: "Worst case — every heading non-zero, 10 expenses, both notes, full denomination list",
    closure: {
      id: 428,
      userName: "STAFF WITH EVERY ACTION",
      closureDate: "2026-12-03",
      closedAt: "2026-12-03T12:00:00.000Z",
      coveredFromTs: "2026-11-30T12:00:00.000Z",
      coveredToTs: "2026-12-03T12:00:00.000Z",
      expectedCash: "158850",
      expectedUpi: "67000",
      expectedCard: "12000",
      expectedCheque: "5000",
      expectedOther: "1500",
      totalBilled: "226700",
      totalDue: "14700",
      totalExpected: "241400",
      billsCount: 312,
      paymentsCount: 401,
      actualCash: "158850",
      actualUpi: "67000",
      actualCard: "12000",
      actualCheque: "5000",
      actualOther: "1500",
      totalActual: "241400",
      variance: "-500",
      varianceNote: "Short by Rs. 500 — verified against the counter CCTV at 6:10 pm.",
      notes: "Cash handed to the owner along with the closing slip. Please count in front of me.",
      drawerStatus: "mismatch",
      denominations: { d500: 100, d200: 80, d100: 120, d50: 90, d20: 60, d10: 45, coins: 312 },
      denominationTotal: "158850",
      printActivity: {
        dueReceived: 29700,
        cancelledBillsAmount: 4500,
        refundsAmount: 3200,
        discountsGiven: 4850,
        discountBills: [],
        activityCounts: {
          billsEditedModified: 37,
          amountTestEdits: 12,
          referralEdits: 9,
          cancellations: 4,
          refunds: 5,
          bookReroutes: 3,
          deletions: 1,
          otherChanges: 3,
          reprints: 14,
        },
        voucherEditsCount: 6,
        expenseDetails: Array.from({ length: 10 }, (_, i) => ({
          id: i + 1,
          amount: 100 + i * 57,
          category: ["Tea", "Newspaper", "Stationery", "Courier", "Water", "Cleaning", "Film", "Print", "Taxi", "Snacks"][i],
          description: i % 3 === 0 ? "Counter purchase, bill attached" : "",
          paymentMode: i % 2 ? "upi" : "cash",
        })),
        totalExpenses: 3015,
        cashExpenses: 1500,
        digitalExpenses: 1515,
      },
    },
  },
];

const HEADING_LABELS = [
  "BILLS EDITED/MODIFIED", "AMOUNT / TEST EDITS", "REFERRAL NAME EDITS",
  "CANCELLATIONS", "REFUNDS", "BOOK RE-ROUTES", "BILLS DELETED",
  "OTHER BILL CHANGES", "VOUCHER EDITS", "RECEIPTS RE-PRINTED",
];

const MM = 96 / 25.4; // CSS px per millimetre
const A5_W = Math.round(148 * MM);
const A5_H = Math.round(210 * MM);

const playwright = require_(path.join(root, "node_modules", "playwright"));

// A synthetic wordmark at the clinic's real letterhead geometry: production
// logo_data_url is a 1540x430 RGBA PNG held as 798,610 chars (read from
// clinic_settings on 3 Dec). A square stand-in cannot measure an aspect problem
// — the box this fills is what the sheet carries.
async function makeLogo(browser) {
  const p = await browser.newPage({ viewport: { width: 1540, height: 430 } });
  await p.setContent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="1540" height="430" viewBox="0 0 1540 430">
       <rect width="1540" height="430" fill="#f3ece4"/>
       <circle cx="150" cy="215" r="95" fill="none" stroke="#0f766e" stroke-width="22"/>
       <text x="300" y="190" font-family="Arial" font-size="170" font-weight="900" fill="#1f2937">CARE</text>
       <text x="300" y="330" font-family="Arial" font-size="105" font-weight="700" fill="#0f766e">DIAGNOSTICS</text>
     </svg>`,
    { waitUntil: "networkidle" },
  );
  const buf = await p.locator("svg").screenshot({ type: "png" });
  await p.close();
  return `data:image/png;base64,${buf.toString("base64")}`;
}

/**
 * The letterhead as the printer receives it. getBoundingClientRect() reports the
 * CSS box, and object-fit shrinks the artwork inside that box, so only the PDF
 * content stream carries the truth: the cm matrix in front of the image's Do
 * operator. That matrix is in Chromium's 300-dpi PDF space, not in points —
 * MediaBox says 420 pt for this A5 sheet while the drawn content sits 4.1667x
 * larger — so 300/96 = 3.125 units per CSS px. Measured identical at
 * deviceScaleFactor 1 and 2 (tmp/dc-logo-sweep.cjs), i.e. the divisor belongs to
 * the writer and not to the viewport or the raster scale.
 */
function inkRectMm(pdf) {
  const text = pdf.toString("latin1");
  const re = /stream\r?\n/g;
  let m;
  while ((m = re.exec(text))) {
    const at = m.index + m[0].length;
    const end = text.indexOf("endstream", at);
    if (end < 0) continue;
    let body;
    try {
      body = zlib.inflateSync(Buffer.from(text.slice(at, end), "latin1")).toString("latin1");
    } catch {
      continue;
    }
    for (const doRef of body.matchAll(/\/[A-Za-z0-9]+\s+Do/g)) {
      // Colour and pattern operators sit between the matrix and the draw.
      const before = body.slice(Math.max(0, doRef.index - 240), doRef.index);
      const mx = [...before.matchAll(/(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+cm/g)].pop();
      if (!mx) continue;
      const wPx = Math.abs(Number(mx[1])) / 3.125;
      const hPx = Math.abs(Number(mx[4])) / 3.125;
      return { wMm: +(wPx / MM).toFixed(1), hMm: +(hPx / MM).toFixed(1), leftMm: +(Number(mx[5]) / 3.125 / MM).toFixed(1) };
    }
  }
  return null;
}


const variants = [
  { tag: "with-logo", clinic: (logo) => ({ name: "Care Diagnostics", logoDataUrl: logo }) },
  { tag: "no-logo", clinic: () => ({ name: "Care Diagnostics" }) },
  { tag: "broken-logo", clinic: () => ({ name: "Care Diagnostics", logoDataUrl: "data:image/png;base64,AAAA" }) },
];

const report = [];

const browser = await playwright.chromium.launch();
const logo = await makeLogo(browser);

for (const c of cases) {
  for (const v of variants) {
    const html = buildStaffDayCloseSlipHtml(
      c.closure,
      v.clinic(logo),
      c.closure.userName,
    );
    const file = `${c.key}__${v.tag}.html`;
    writeFileSync(path.join(outDir, file), html);

    const page = await browser.newPage({
      viewport: { width: A5_W, height: A5_H },
      deviceScaleFactor: 2,
    });
    await page.goto(pathToFileURL(path.join(outDir, file)).href, {
      waitUntil: "networkidle",
    });
    await page.emulateMedia({ media: "print" });
    await page.waitForTimeout(150);

    const m = await page.evaluate(() => {
      const r = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return {
          x: +b.x.toFixed(1),
          y: +b.y.toFixed(1),
          w: +b.width.toFixed(1),
          h: +b.height.toFixed(1),
        };
      };
      const img = document.querySelector("img.logo");
      return {
        top: r(".top"),
        logo: r("img.logo") || r(".logo-ph"),
        logoKind: img
          ? img.naturalWidth > 0 ? "img" : "broken"
          : document.querySelector(".logo-ph") ? "placeholder" : "none",
        logoNatural: img ? { nw: img.naturalWidth, nh: img.naturalHeight, complete: img.complete } : null,
        h1: r(".brand h1"),
        slip: r(".slip"),
        footer: r(".footer"),
        footerLines: [
          ...document.querySelectorAll(".footer > div, .footer .foot-cats > div"),
        ]
          .filter((d) => !d.classList.contains("foot-cats"))
          .map((d) => d.textContent.trim()),
        lastFooterBottom: (() => {
          const rows = document.querySelectorAll(".footer > div");
          const last = rows[rows.length - 1];
          return last ? +last.getBoundingClientRect().bottom.toFixed(1) : null;
        })(),
        formulaNote: r(".cols .note"),
        formulaNoteText: document.querySelector(".cols .note")?.textContent?.trim() ?? null,
        docHeight: document.documentElement.scrollHeight,
        bodyHeight: document.body.scrollHeight,
      };
    });

    const pdf = await page.pdf({
      width: "148mm",
      height: "210mm",
      printBackground: true,
      margin: { top: "6mm", bottom: "6mm", left: "6mm", right: "6mm" },
    });
    const shot = await page.screenshot({ fullPage: true, type: "png" });

    const base = `${c.key}__${v.tag}`;
    writeFileSync(path.join(outDir, `${base}.pdf`), pdf);
    writeFileSync(path.join(outDir, `${base}.png`), shot);
    // Only a variant that really embedded an artwork gets an ink figure: a stream
    // always carries some other XObject's `cm` (a background form came out as
    // 0.1 x 0.1 mm), and an instrument that reports ink for a sheet with no image
    // is the one that teaches the wrong lesson.
    const ink = m.logoKind === "img" ? inkRectMm(pdf) : null;

    // Count PDF pages by scanning for /Type /Page (not /Pages).
    const pdfStr = pdf.toString("latin1");
    const pageCount = (pdfStr.match(/\/Type\s*\/Page[^s]/g) || []).length;

    // Which sheets carry a heading. On-screen geometry cannot show a page break
    // at all, so this reads the paper: headings on two sheets means the hisab
    // block was torn in half and the clerk signs only part of what he did.
    let pagesWithHeadings = null;
    try {
      const txt = execFileSync(
        "pdftotext",
        ["-layout", path.join(outDir, `${base}.pdf`), "-"],
        { encoding: "latin1" },
      );
      pagesWithHeadings = txt
        .split("\f")
        .filter((p) => p.trim())
        .map((p) => HEADING_LABELS.filter((h) => p.includes(h)).length);
    } catch {
      /* no pdftotext on this machine — the page count above still stands */
    }

    report.push({
      case: c.key,
      variant: v.tag,
      logoKind: m.logoKind,
      logoNatural: m.logoNatural,
      // The CSS box and the ink differ under object-fit, and only the ink is on
      // the sheet the owner reads.
      logoBoxPx: m.logo ? `${m.logo.w}x${m.logo.h}` : null,
      logoInkW: ink?.wMm ?? null,
      logoInkH: ink?.hMm ?? null,
      logoInkLeftMm: ink?.leftMm ?? null,
      topRowHeight: m.top?.h ?? null,
      h1TopY: m.h1?.y ?? null,
      slipHeight: m.slip?.h ?? null,
      docHeight: m.docHeight,
      footerHeight: m.footer?.h ?? null,
      footerLineCount: m.footerLines?.length ?? 0,
      lastFooterBottom: m.lastFooterBottom ?? null,
      // The paper's own bottom edge: .slip carries 6mm of page margin below it,
      // so a footer ending past this line is the part the printer drops.
      footerWithinA5: (m.lastFooterBottom ?? 0) <= A5_H - Math.round(6 * MM),
      footerLines: m.footerLines ?? [],
      pagesWithHeadings,
      footerTorn: pagesWithHeadings === null ? null : pagesWithHeadings.filter((n) => n > 0).length > 1,
      a5ContentHeightPx: A5_H - Math.round(12 * MM),
      overflowsA5: (m.slip?.h ?? 0) > A5_H - Math.round(12 * MM),
      pdfPages: pageCount,
      formulaNotePresent: m.formulaNote !== null,
      formulaNoteHeight: m.formulaNote?.h ?? null,
      pdfBytes: pdf.length,
    });
    await page.close();
  }
}
await browser.close();

writeFileSync(
  path.join(outDir, "measurements.json"),
  JSON.stringify({ cases: cases.map((c) => ({ key: c.key, label: c.label })), report }, null, 2),
);

console.log(`\nRendered ${report.length} variants into ${outDir}\n`);
const pad = (s, n) => String(s).padEnd(n);
console.log(
  pad("case", 14) + pad("variant", 14) + pad("logo", 13) + pad("box", 9) +
  pad("inkMm", 13) + pad("topH", 7) +
  pad("h1Y", 7) + pad("slipH", 8) + pad("docH", 7) + pad("overA5", 9) +
  pad("pages", 7) + pad("footH", 7) + pad("lines", 6) + pad("footFit", 8) +
  pad("torn", 7) + "noteH",
);
for (const r of report) {
  console.log(
    pad(r.case, 14) + pad(r.variant, 14) + pad(r.logoKind, 13) + pad(r.logoBoxPx ?? "-", 9) +
    pad(r.logoInkW ? `${r.logoInkW}x${r.logoInkH}` : "-", 13) + pad(r.topRowHeight, 7) +
    pad(r.h1TopY, 7) + pad(r.slipHeight, 8) + pad(r.docHeight, 7) +
    pad(r.overflowsA5 ? "YES" : "no", 9) + pad(r.pdfPages, 7) +
    pad(r.footerHeight, 7) + pad(r.footerLineCount, 6) +
    pad(r.footerWithinA5 ? "yes" : "NO", 8) +
    pad(r.footerTorn === null ? "?" : r.footerTorn ? "YES" : "no", 7) +
    (r.formulaNoteHeight ?? "-"),
  );
}

// The footer text as Chromium laid it out — the words are the point, not just
// the geometry, so the worst case is printed line by line.
for (const key of ["sanjeev-427", "worst-case"]) {
  const r = report.find((x) => x.case === key && x.variant === "with-logo");
  if (!r) continue;
  console.log(`\n${key} footer:\n  ${r.footerLines.join("\n  ")}`);
}
console.log("\nOpen tmp/staff-recon-preview/index.html to compare the renders.\n");

const idx = report
  .map(
    (r) =>
      `<h3>${r.case} · ${r.variant} · logo=${r.logoKind}${r.logoInkW ? ` · ink ${r.logoInkW}×${r.logoInkH} mm` : ""} · ${r.pdfPages} sheet(s) · note=${r.formulaNotePresent ? "shown" : "hidden"}</h3>
       <img src="${r.case}__${r.variant}.png" />`,
  )
  .join("\n");
writeFileSync(
  path.join(outDir, "index.html"),
  `<!doctype html><meta charset=utf-8><title>Staff reconciliation renders</title>
<body style="font-family:Arial;background:#eee;margin:0;padding:16px">
<h2>Staff reconciliation — measured renders (no server, no DB, no deploy)</h2>
${idx}</body>`,
);
