import type { BrowserContext } from "@playwright/test";

export const STUDY_ID = 900001;
export const DRAFT_ID = 900101;
export type ComposerStudyContext = "chest" | "mri-brain";
export const syntheticComposerFinding = {
  id: 900301, studyType: "Brain", studyTabId: 900201,
  label: "Synthetic focal lesion", findingText: "A focal lesion in the {site} measures {size} mm.[ It shows {enhancement} enhancement.]",
  impressionText: "{size} mm lesion in the {site}.", techniqueText: "", recommendationText: "",
  icdCode: null, tags: "", suggests: "", properties: "", category: null,
  anatomicalSection: "Brain lesion", conflictGroup: "synthetic focal lesion", baselineReplaces: "", concept: "",
  field: "findings", scopeModality: "MR", mnemonic: "SYN-LESION", sortOrder: 0, isActive: true,
  questionsJson: JSON.stringify([
    { key: "site", label: "Site", type: "select", options: ["left frontal lobe", "right parietal lobe"], default: "left frontal lobe", required: true, sortOrder: 0 },
    { key: "size", label: "Size (mm)", type: "text", options: [], default: "10", required: false, sortOrder: 1 },
    { key: "enhancement", label: "Enhancement", type: "select", options: ["ring", "homogeneous"], default: "ring", required: false, sortOrder: 2 },
  ]),
};
export const initialTexts = {
  findings:
    "Synthetic layout fixture. The lungs are clear. No pleural effusion or pneumothorax. Cardiomediastinal contours are within normal limits.",
  impression: "Synthetic study without acute cardiopulmonary abnormality.",
  recommendation:
    "Synthetic follow-up recommendation for browser verification only.",
  technique: "Synthetic PA chest radiograph.",
};
const staff = {
  id: 900099,
  name: "Synthetic Layout Radiologist",
  email: "layout@example.invalid",
  role: "radiologist",
  permissions: ["/radiology", "/reports"],
  maxDiscount: null,
};
const token = (revision: number) =>
  `dr1:${revision.toString(16).padStart(32, "0")}`;

/** Per-context synthetic wire state. NEVER fall back to a backend, even for unknown reads. */
export async function installComposerLayoutFixture(
  context: BrowserContext,
  baseURL: string,
  studyContext: ComposerStudyContext = "chest",
) {
  const origin = new URL(baseURL).origin;
  if (origin !== "http://127.0.0.1:5273")
    throw new Error("Use dedicated isolated Vite at http://127.0.0.1:5273");
  const mri = studyContext === "mri-brain";
  const modality = mri ? "MR" : "CR";
  const description = mri ? "MRI Brain" : "Chest PA";
  const texts = mri
    ? {
        ...initialTexts,
        findings:
          "Synthetic MRI layout fixture. Brain parenchymal signal is unremarkable.",
        impression:
          "Synthetic brain study without acute intracranial abnormality.",
        technique:
          "Synthetic MRI brain with T1, T2, FLAIR, DWI and ADC sequences.",
      }
    : initialTexts;
  const requests: { method: string; url: string; action: string }[] = [];
  const blocked: string[] = [];
  const saves: Record<string, any>[] = [];
  let reads = 0;
  let revision = 1;
  let locked = false;
  const study = {
    id: STUDY_ID,
    studyId: STUDY_ID,
    patientId: 900002,
    patientName: "SYNTHETIC^Layout Only",
    patientCode: "SYN-LAYOUT-900002",
    uhid: "SYN-LAYOUT-900002",
    age: "42Y",
    sex: "F",
    modality,
    studyDescription: description,
    testName: description,
    accessionNumber: "SYN-LAYOUT-900001",
    studyInstanceUID: null,
    studyDate: new Date().toISOString().slice(0, 10),
    status: "REPORT_DRAFT",
    reportId: null,
  };
  let draft: Record<string, any> = {
    id: DRAFT_ID,
    studyId: STUDY_ID,
    worklistId: STUDY_ID,
    patientId: study.patientId,
    templateId: null,
    modality,
    studyName: description,
    clinicalHistory: "Synthetic browser layout check only.",
    rawFindings: texts.findings,
    impression: JSON.stringify([texts.impression]),
    recommendation: texts.recommendation,
    findingsSections: JSON.stringify({ Technique: texts.technique }),
    formattedReportHtml: null,
    formattedReportText: null,
    structuredJson: {},
    status: "draft",
    revision: token(revision),
    updatedAt: new Date().toISOString(),
  };
  const settings: Record<string, unknown> = {};
  await context.addInitScript(
    ({ staff }) => {
      localStorage.setItem(
        "erp_session",
        JSON.stringify({
          token: "synthetic-layout-session-not-a-real-jwt",
          user: staff,
        }),
      );
      localStorage.setItem("care_auto_advance_after_finalize", "false");
    },
    { staff },
  );
  // Vite HMR is unnecessary here. A synthetic handshake avoids a misleading HMR error;
  // no socket (including DICOM/clinical sockets) connects to a server.
  await context.routeWebSocket(/.*/, (socket) => {
    if (new URL(socket.url()).host === new URL(origin).host)
      socket.send(JSON.stringify({ type: "connected" }));
    else {
      blocked.push(`WEBSOCKET ${socket.url()}`);
      socket.close();
    }
  });
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const p = url.pathname;
    const method = request.method();
    const entry = { method, url: request.url(), action: "blocked" };
    requests.push(entry);
    const json = async (body: unknown, status = 200) => {
      entry.action = "mock";
      await route.fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify(body),
      });
    };
    // The shell probes this known public origin for connectivity. Fulfill locally;
    // never connect, and never grant a general external-origin exception.
    if (
      method === "HEAD" &&
      url.origin === "https://caredeoghar.com" &&
      p === "/index.html"
    ) {
      entry.action = "mock-external-connectivity";
      return route.fulfill({
        status: 200,
        headers: { "access-control-allow-origin": "*" },
        body: "",
      });
    }
    if (url.origin !== origin) {
      blocked.push(`${method} ${url.href}`);
      return route.abort("blockedbyclient");
    }
    if (
      method === "POST" &&
      p === `/api/radiology/pacs-worklist/${STUDY_ID}/resolve-study-uid`
    )
      return json({ success: true, studyInstanceUID: null });
    if (method === "POST" && p === "/api/radiology/report-formats/migrate")
      return json({ items: [], imported: 0, skipped: 0, authoritative: true });
    if (
      method === "GET" &&
      p === `/api/radiology/report-generator/drafts/${DRAFT_ID}/print-preview`
    ) {
      entry.action = "mock";
      const escape = (v: unknown) =>
        String(v ?? "")
          .replaceAll("&", "&amp;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;");
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html><head><style>body{margin:24px;font:14px Arial} .body{line-height:1.6} .section-heading{font-weight:bold}</style></head><body><h1>Synthetic Browser Fixture</h1><div class="body"><h2>Findings</h2><p>${escape(draft.rawFindings)}</p><h2>Impression</h2><p>${escape(JSON.parse(draft.impression).join(" "))}</p><h2>Recommendation</h2><p>${escape(draft.recommendation)}</p></div></body></html>`,
      });
    }
    if (method === "HEAD" && p === "/index.html") {
      entry.action = "mock";
      return route.fulfill({ status: 200, body: "" });
    }
    if (method === "GET" && p === `/api/radiology/pacs-worklist/${STUDY_ID}`)
      return json(study);
    if (method === "GET" && p === "/api/radiology/pacs-worklist")
      return json([study]);
    if (
      method === "GET" &&
      p === `/api/internal/radiology/worklist/${STUDY_ID}`
    )
      return json(study);
    if (method === "GET" && p === `/api/patients/${study.patientId}`)
      return json({ ...study, id: study.patientId, name: study.patientName });
    if (
      method === "GET" &&
      p === "/api/radiology/report-generator/drafts" &&
      url.searchParams.get("studyId") === String(STUDY_ID)
    ) {
      reads++;
      return json({ success: true, drafts: [draft] });
    }
    if (
      method === "GET" &&
      p === `/api/radiology/report-generator/drafts/${DRAFT_ID}`
    )
      return json({ success: true, draft });
    if (
      method === "POST" &&
      p === "/api/radiology/report-generator/save-draft"
    ) {
      const body = request.postDataJSON();
      saves.push(body);
      if (
        body.id !== DRAFT_ID ||
        body.studyId !== STUDY_ID ||
        body.worklistId !== STUDY_ID ||
        body.patientId !== study.patientId
      )
        return json({ code: "FIXTURE_IDENTITY_MISMATCH" }, 400);
      if (!locked) return json({ code: "LOCKED_BY_OTHER" }, 409);
      if (body.expectedRevision !== draft.revision)
        return json({ code: "DRAFT_REVISION_CONFLICT" }, 409);
      draft = {
        ...draft,
        clinicalHistory: body.clinicalHistory,
        rawFindings: body.rawFindings,
        impression: JSON.stringify(body.impression),
        recommendation: body.recommendation,
        findingsSections: JSON.stringify({
          ...(body.findingsSections ?? {}),
          Technique: body.technique,
        }),
        structuredJson: {
          ...draft.structuredJson,
          ...(body.observationLedger ? { careObservationLedger: body.observationLedger } : {}),
        },
        revision: token(++revision),
        updatedAt: new Date().toISOString(),
      };
      return json({ success: true, draft, revision: draft.revision });
    }
    if (
      method === "POST" &&
      new RegExp(
        `^/api/radiology/worklist-lock/${STUDY_ID}/(claim|heartbeat|release)$`,
      ).test(p)
    ) {
      const release = p.endsWith("/release");
      const outcome = release
        ? "RELEASED"
        : p.endsWith("/heartbeat")
          ? "REFRESHED"
          : locked
            ? "ALREADY_OWNED"
            : "CLAIMED";
      locked = !release;
      return json({
        success: true,
        outcome,
        lock: {
          worklistId: STUDY_ID,
          patientId: study.patientId,
          status: study.status,
          lockUserId: locked ? staff.id : null,
          lockUserName: locked ? staff.name : null,
          lockTime: new Date().toISOString(),
          lockLastActivityAt: new Date().toISOString(),
          lockExpiresAt: new Date(Date.now() + 300000).toISOString(),
          lockTtlSeconds: 300,
        },
      });
    }
    if (
      ["GET", "PUT"].includes(method) &&
      [
        "/api/radiology/report-generator/preferences",
        "/api/radiology/report-generator/voice-preferences",
      ].includes(p)
    ) {
      if (method === "PUT") settings[p] = request.postDataJSON();
      return json(settings[p] ?? {});
    }
    if (method === "GET") {
      const objects: Record<string, unknown> = {
        "/api/health": { status: "ok" },
        "/api/version": { version: "synthetic-layout", gitCommit: "synthetic" },
        "/api/feature-flags": [],
        "/api/time/now": {
          clinicDateIst: study.studyDate,
          serverNowIso: new Date().toISOString(),
          businessDayEndUtcIso: new Date(Date.now() + 86400000).toISOString(),
        },
        "/api/super-admin/usb/status": { present: false, valid: false },
        "/api/portal/staff-session": { user: staff },
        "/api/radiology/quick-select": {
          tabs: mri
            ? [
                {
                  id: 900201,
                  name: "Brain",
                  sortOrder: 0,
                  isActive: true,
                  techniqueText: "",
                  normalText: "",
                },
              ]
            : [],
          protocols: [],
          findings: mri ? [syntheticComposerFinding] : [],
          measurements: [],
          clinicalHistory: [],
          impressions: [],
          recommendations: [],
        },
        "/api/radiology/presentation-templates": { templates: [], active: {} },
        "/api/clinic-settings/branding": {
          clinicName: "Synthetic Browser Fixture",
        },
        "/api/radiology/voice-report-composer/config": { enabled: false },
        "/api/ai-reporting/settings": { enabled: false },
        "/api/ai/transcribe/status": { enabled: false, available: false },
        "/api/radiology/report-composer/latest": { ok: true, job: null },
        "/api/radiology/mri-warm-cache/status": {
          enabled: false,
          running: false,
          studies: [],
        },
        "/api/sync/status": { online: true, pending: 0 },
        "/api/radiology/quick-select/favorites": [],
        "/api/radiology/quick-select/usage": [],
        "/api/radiology/chocolate-findings": [],
        "/api/radiology/report-formats": { items: [], total: 0 },
        [`/electronic-film/study/${STUDY_ID}`]: {
          current: null,
          artifacts: [],
        },
        "/electronic-film/match-required": { artifacts: [] },
        "/api/doctors": { doctors: [] },
      };
      if (Object.hasOwn(objects, p)) return json(objects[p]);
      const arrays = [
        "/api/radiology/structured-report-templates",
        "/api/radiology/pacs-settings",
        "/api/radiology/report-formats",
        "/api/radiology/report-generator/measurements",
        "/api/radiology/report-generator/image-references",
        "/api/radiology/report-generator/key-images",
        "/api/radiology/report-generator/spinal-measurements",
        "/api/signatures",
      ];
      if (arrays.includes(p)) return json([]);
    }
    // Only source/static GETs on THIS Vite origin may pass. No API/uploads or arbitrary app URL forwards.
    if (
      method === "GET" &&
      (p === `/radiology/report/${STUDY_ID}` ||
        /^\/(?:@vite\/|@react-refresh$|@fs\/|src\/|node_modules\/)/.test(p) ||
        /^\/(?:favicon\.(?:ico|svg)|favicon-32x32\.png|vite\.svg)$/.test(p))
    ) {
      entry.action = "vite-static";
      return route.continue();
    }
    blocked.push(`${method} ${url.href}`);
    await route.abort("blockedbyclient");
  });
  return {
    initialTexts: texts,
    requests,
    blocked,
    saves,
    get draft() {
      return draft;
    },
    get reads() {
      return reads;
    },
  };
}
