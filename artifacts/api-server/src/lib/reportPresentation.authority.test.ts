/**
 * The authority a signed report prints — pinned RED-first for the defect the
 * owner reported on 2026-11-22: a report he had SIGNED still printed
 * "PRELIMINARY — pending verification" to the referrer.
 *
 * One decision, three derived lines: the status chip, the footer bar and the
 * identity table's Status row. The route used to take the last two straight from
 * the lifecycle slug, so fixing only the chip would have left the same report
 * able to say PENDING VERIFICATION one line above it. Measured on the renderers
 * of both CARE templates, the chip is the authority line a radiology document
 * actually prints — so that is what the render cases below assert, and the other
 * two are pinned at the call sites, which is where they would come back.
 *
 * The call sites are pinned below, because a second copy of the decision growing
 * back inline is how a signed document ends up hedging about itself again.
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

import {
  renderReportDocument,
  reportAuthority,
  resolvePresentationTemplate,
  type ReportDocumentModel,
} from "./reportPresentation";

// en-IN rendering of the same instant the document would show, computed in the
// test process so the assertion never depends on which zone CI runs in.
const label = (iso: string) => new Date(iso).toLocaleString("en-IN");

const SIGNED_AT = "2026-11-22T07:55:51";
const VERIFIED_AT = "2026-11-22T09:12:04";

describe("reportAuthority — a signed report is final", () => {
  test("signed, never verified: the chip prints SIGNED with the hour, as a final document", () => {
    expect(reportAuthority({ status: "pending_verification", signedAt: SIGNED_AT }).stamp).toEqual({
      kind: "verified",
      label: `SIGNED on ${label(SIGNED_AT)}`,
    });
  });

  test("the words PRELIMINARY and pending verification are gone from every line it prints", () => {
    const { stamp, statusLabel } = reportAuthority({ status: "pending_verification", signedAt: SIGNED_AT });
    for (const printed of [stamp.label, statusLabel]) {
      expect(printed).not.toMatch(/preliminary/i);
      expect(printed).not.toMatch(/pending/i);
      expect(printed).not.toMatch(/verif/i);
    }
    // `pending` is the amber chip; a final document wears the green one.
    expect(stamp.kind).not.toBe("pending");
  });

  test("the identity table and the footer read SIGNED, not the lifecycle slug", () => {
    expect(reportAuthority({ status: "pending_verification", signedAt: SIGNED_AT }).statusLabel).toBe("SIGNED");
  });

  test("verified still reads VERIFIED on both lines, and verification wins over the signature time", () => {
    const out = reportAuthority({ status: "verified", verifiedAt: VERIFIED_AT, signedAt: SIGNED_AT });
    expect(out.stamp).toEqual({ kind: "verified", label: `VERIFIED on ${label(VERIFIED_AT)}` });
    expect(out.statusLabel).toBe("VERIFIED");
  });

  test("nothing authorized it: the draft keeps its own status on both lines", () => {
    const out = reportAuthority({ status: "draft", signedAt: null, verifiedAt: null });
    expect(out.stamp).toEqual({ kind: "draft", label: "DRAFT (not signed)" });
    expect(out.statusLabel).toBe("DRAFT");
  });

  test("a Date from the row formats like the string form", () => {
    expect(reportAuthority({ signedAt: new Date(SIGNED_AT) }))
      .toEqual(reportAuthority({ signedAt: SIGNED_AT }));
  });
});

describe("the route asks the one rule — it does not re-decide for itself", () => {
  const route = readFileSync(
    new URL("../routes/patient-reports.ts", import.meta.url),
    "utf8",
  );

  test("the authority is taken from the record once, and both status lines read it", () => {
    expect(route).toContain("const authority = reportAuthority(r);");
    expect(route).toContain("const stamp: ReportDocumentModel[\"stamp\"] = authority.stamp;");
    expect(route).toContain("{ label: \"Status\", value: authority.statusLabel }");
    expect(route).toContain("statusLabel: authority.statusLabel,");
  });

  test("no status slug is uppercased into a printed line any more", () => {
    // The slug is a lifecycle key, not sentence material: printing it is what
    // turned `pending_verification` into a caveat on a signed report.
    expect(route).not.toContain("status.replace(/_/g");
  });

  test("PRELIMINARY appears nowhere in the report route", () => {
    // Split so this file's own needle cannot satisfy its own grep.
    expect(route).not.toContain(`PRELIM${"INARY"}`);
  });
});

describe("the signed document a patient is handed — rendered, not reasoned about", () => {
  // The rule proven on the HTML every server surface shares (staff PDF,
  // public/WhatsApp PDF, email share, PACS archive, browser print).
  function signedDocumentHtml(templateId: string): string {
    const authority = reportAuthority({ status: "pending_verification", signedAt: SIGNED_AT });
    const model: ReportDocumentModel = {
      reportNumber: "RPT-20261122-001",
      studyTitle: "MRI BRAIN (PLAIN)",
      typeLabel: "RADIOLOGY",
      statusLabel: authority.statusLabel,
      clinic: { name: "Care Diagnostics", tagline: "", address: "Deoghar", phone: "06432-1234", email: "", website: "" },
      patientRows: [
        { label: "Name", value: "Test Patient" },
        { label: "Status", value: authority.statusLabel },
      ],
      bodyHtml: "<div class=\"section-heading\">FINDINGS</div><p>No acute infarct.</p>",
      stamp: authority.stamp,
      signatures: [{ name: "Dr. Asha Rao", qualification: "MD (Radiodiagnosis)", label: "Signed:", whenLabel: "" }],
      generatedAtLabel: "",
    };
    return renderReportDocument(model, resolvePresentationTemplate(templateId));
  }

  for (const templateId of ["care-classic", "care-premium"]) {
    test(`the ${templateId} page wears the green SIGNED chip and no hedge`, () => {
      const html = signedDocumentHtml(templateId);
      // Measured: the chip is the line a radiology document actually prints for
      // its authority — the identity block and the footer carry the patient and
      // the clinic, not the lifecycle slug.
      expect(html).toContain(`<div class="stamp verified">SIGNED on ${label(SIGNED_AT)}</div>`);
      expect(html).not.toMatch(/preliminary/i);
      expect(html).not.toMatch(/pending verification/i);
      expect(html).not.toMatch(/class="stamp pending"/);
    });
  }
});
