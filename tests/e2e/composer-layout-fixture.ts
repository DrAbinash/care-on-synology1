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
  staffRole = staff.role,
) {
  const session = { ...staff, role: staffRole };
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
  /** Every write the pencil is allowed to make to the reusable library. */
  const libraryWrites: { method: string; path: string; body: any }[] = [];
  let reads = 0;
  let revision = 1;
  let locked = false;
  let nextFindingId = 900399;
  let nextProtocolId = 900499;
  let nextChocolateId = 900599;
  let nextFormatId = 910599;
  /**
   * The clinic catalogue the editors read and write. Mutable and deliberately
   * small: a journey asserts what landed HERE, not what the DOM looked like, so
   * a save that only changed the screen cannot pass.
   */
  const catalog = {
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
    findings: mri
      ? [
          { ...syntheticComposerFinding },
          {
            id: 900302,
            studyType: "Brain",
            studyTabId: 900201,
            label: "Synthetic focal finding",
            findingText: "A synthetic focal finding is present in the left frontal lobe.",
            impressionText: "Synthetic focal finding.",
            techniqueText: "",
            recommendationText: "",
            icdCode: null,
            tags: "",
            suggests: "",
            properties: "",
            category: null,
            anatomicalSection: "Brain",
            conflictGroup: "",
            baselineReplaces: "",
            concept: "",
            field: "findings",
            scopeModality: "MR",
            mnemonic: "",
            questionsJson: "[]",
            sortOrder: 1,
            isActive: true,
          },
        ]
      : [],
    protocols: mri
      ? [
          {
            id: 900401,
            name: "Synthetic MRI Brain routine",
            studyType: "Brain",
            studyTabId: 900201,
            modality: "MR",
            checklistJson: JSON.stringify([{ item: "Posterior fossa", done: false }]),
            // Deliberately NOT the draft's own technique sentence: a journey has to
            // be able to tell the catalogue wording from the report wording.
            techniqueText: "Synthetic MRI brain protocol sequence set from the catalogue.",
            normalText: "",
            recommendationText: "Synthetic protocol recommendation.",
            requiredMeasurements: "",
            isGoldStandard: false,
            isDefault: true,
            sortOrder: 0,
            isActive: true,
          },
        ]
      : [],
    measurements: [],
    clinicalHistory: [],
    chocolate: mri
      ? [
          {
            id: 900601,
            modality: "MR",
            bodyPart: "Brain",
            groupName: "brain",
            shortName: "Synthetic macro box",
            findingText: "A synthetic macro sentence sits in the reusable library.",
            impressionText: null,
            isCritical: false,
            sortOrder: 0,
            // No clientKey: hydrate gives this device the `srv_900601` tile id.
            clientKey: null,
            anatomicalSection: "",
            conflictGroup: "",
            baselineReplaces: "",
            supportsLaterality: false,
            sectionsOwned: "findings",
          },
        ]
      : [],
    formats: [
      {
        id: 910501,
        name: "Synthetic brain format",
        modality: "MR",
        bodyPart: "Brain",
        diagnosisTags: ["normal"],
        clinicalHistory: "",
        technique: "Synthetic MRI brain technique fragment.",
        findings: "Synthetic format findings.",
        impression: "Synthetic format impression.",
        recommendation: "",
        reportTitle: "MRI BRAIN PLAIN",
        protocolScope: "Plain",
        isCommon: false,
      },
    ] as Record<string, any>[],
  };
  const favorites: { findingId: number }[] = [];
  const usageWrites: number[] = [];
  /** Server-derived badges the strip and editor read; synthetic boxes are the clinic's own. */
  const wireFinding = (f: Record<string, any>) => ({
    ...f,
    provenance: "your-box",
    hasFactoryDefault: false,
  });
  const findingFromBody = (
    body: Record<string, any>,
    tab: { id: number; name: string },
    id: number,
  ) => ({
    id,
    studyType: tab.name,
    studyTabId: tab.id,
    label: String(body.label).trim(),
    findingText: body.findingText ?? "",
    impressionText: body.impressionText ?? "",
    techniqueText: body.techniqueText ?? "",
    recommendationText: body.recommendationText ?? "",
    icdCode: body.icdCode ?? null,
    tags: body.tags ?? "",
    suggests: body.suggests ?? "",
    properties: body.properties ?? "",
    category: body.category ?? null,
    anatomicalSection: body.anatomicalSection ?? "",
    conflictGroup: body.conflictGroup ?? "",
    baselineReplaces: body.baselineReplaces ?? "",
    concept: body.concept ?? "",
    field: body.field ?? "findings",
    scopeModality: body.scopeModality ?? "",
    mnemonic: body.mnemonic ?? "",
    sonKind: body.sonKind ?? "",
    parentId: body.parentId ?? null,
    questionsJson: body.questionsJson ?? "[]",
    sortOrder: Number(body.sortOrder) || 0,
    isActive: body.isActive !== false,
  });
  const findingLabelClash = (studyType: string, label: string, exceptId?: number) =>
    catalog.findings.find(
      (f) =>
        f.id !== exceptId &&
        f.studyType === studyType &&
        f.label.trim().toLowerCase() === label.trim().toLowerCase(),
    );
  const protocolFromBody = (
    body: Record<string, any>,
    tab: { id: number; name: string },
    id: number,
  ) => ({
    id,
    name: String(body.name).trim(),
    studyType: tab.name,
    studyTabId: tab.id,
    modality: body.modality ?? "",
    checklistJson: body.checklistJson ?? "[]",
    techniqueText: body.techniqueText ?? "",
    normalText: body.normalText ?? "",
    recommendationText: body.recommendationText ?? "",
    requiredMeasurements: body.requiredMeasurements ?? "",
    isGoldStandard: body.isGoldStandard === true,
    isDefault: body.isDefault === true,
    sortOrder: Number(body.sortOrder) || 0,
    isActive: body.isActive !== false,
  });
  const protocolNameClash = (name: string, studyTabId: number, exceptId?: number) =>
    catalog.protocols.find(
      (x) =>
        x.id !== exceptId &&
        x.studyTabId === studyTabId &&
        x.name.trim().toLowerCase() === name.trim().toLowerCase(),
    );
  /** Mirrors the server payload the strip's 409 branch reads. */
  const protocolConflict = (row: Record<string, any>) => ({
    error: `A Technique named '${row.name}' already exists for ${row.studyType}.`,
    code: "DUPLICATE_PROTOCOL_NAME",
    name: row.name,
    studyTabId: row.studyTabId,
    studyType: row.studyType,
    existingId: row.id,
  });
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
    { staff: session },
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
    // The bootstrap sync answers with the library the server already holds. An
    // empty answer would look like a successful migrate and wipe it from the
    // client cache, leaving the format picker with nothing to edit.
    if (method === "POST" && p === "/api/radiology/report-formats/migrate")
      return json({
        items: catalog.formats.map((f) => ({ ...f, id: String(f.id) })),
        imported: 0,
        skipped: 0,
        authoritative: true,
      });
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
          lockUserId: locked ? session.id : null,
          lockUserName: locked ? session.name : null,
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
    // ── The reusable library ──────────────────────────────────────────────────
    // Reads serve the mutable catalog and writes mutate it, so a journey can
    // prove a save reached the library — or prove it deliberately did not.
    if (method === "GET" && p === "/api/radiology/quick-select")
      return json({
        tabs: catalog.tabs,
        findings: catalog.findings.map(wireFinding),
        measurements: catalog.measurements,
        protocols: catalog.protocols,
        clinicalHistory: catalog.clinicalHistory,
        impressions: [],
        recommendations: [],
      });
    if (method === "GET" && p === "/api/radiology/quick-select/favorites")
      return json(favorites);
    const favoriteMatch = p.match(
      /^\/api\/radiology\/quick-select\/favorites\/(\d+)$/,
    );
    if (favoriteMatch) {
      const findingId = Number(favoriteMatch[1]);
      if (method === "POST") {
        if (!favorites.some((f) => f.findingId === findingId))
          favorites.push({ findingId });
        return json({ ok: true }, 201);
      }
      if (method === "DELETE") {
        const i = favorites.findIndex((f) => f.findingId === findingId);
        if (i >= 0) favorites.splice(i, 1);
        return json({ ok: true });
      }
    }
    if (method === "GET" && p === "/api/radiology/quick-select/usage")
      return json(usageWrites.map((findingId) => ({ findingId, useCount: 1 })));
    const usageMatch = p.match(/^\/api\/radiology\/quick-select\/usage\/(\d+)$/);
    if (method === "POST" && usageMatch) {
      usageWrites.push(Number(usageMatch[1]));
      return json({ ok: true, useCount: usageWrites.length });
    }
    if (method === "POST" && p === "/api/radiology/quick-select/findings") {
      const body = request.postDataJSON() ?? {};
      libraryWrites.push({ method, path: p, body });
      const label = String(body.label ?? "").trim();
      if (!label) return json({ error: "label is required" }, 400);
      const tab = catalog.tabs.find(
        (t) => t.id === body.studyTabId || t.name === body.studyType,
      );
      if (!tab)
        return json(
          { error: "studyTabId or studyType must resolve to a Study Tab" },
          400,
        );
      if (findingLabelClash(tab.name, label))
        return json(
          {
            error:
              "A finding with that label already exists for this study type",
          },
          409,
        );
      const row = findingFromBody({ ...body, label }, tab, ++nextFindingId);
      catalog.findings.push(row);
      return json({ ...wireFinding(row), warnings: [] }, 201);
    }
    const findingMatch = p.match(/^\/api\/radiology\/quick-select\/findings\/(\d+)$/);
    if (method === "PATCH" && findingMatch) {
      const id = Number(findingMatch[1]);
      const index = catalog.findings.findIndex((f) => f.id === id);
      if (index < 0) return json({ error: "Quick finding not found" }, 404);
      const body = request.postDataJSON() ?? {};
      libraryWrites.push({ method, path: p, body });
      const existing = catalog.findings[index];
      const label =
        typeof body.label === "string" && body.label.trim()
          ? body.label.trim()
          : existing.label;
      const clash = findingLabelClash(existing.studyType, label, id);
      if (clash)
        return json(
          {
            error:
              "A finding with that label already exists for this study type",
          },
          409,
        );
      const row = {
        ...existing,
        ...Object.fromEntries(
          Object.entries(body).filter(
            ([key]) =>
              key !== "id" &&
              key !== "studyTabId" &&
              key !== "studyType" &&
              existing[key] !== undefined,
          ),
        ),
        label,
      };
      catalog.findings[index] = row;
      return json({ ...wireFinding(row), warnings: [] });
    }
    if (method === "POST" && p === "/api/radiology/quick-select/protocols") {
      const body = request.postDataJSON() ?? {};
      libraryWrites.push({ method, path: p, body });
      const name = String(body.name ?? "").trim();
      if (!name) return json({ error: "name is required" }, 400);
      const tab = catalog.tabs.find(
        (t) => t.id === body.studyTabId || t.name === body.studyType,
      );
      if (!tab)
        return json(
          { error: "studyTabId or studyType must resolve to a Study Tab" },
          400,
        );
      const clash = protocolNameClash(name, tab.id);
      if (clash) return json(protocolConflict(clash), 409);
      const row = protocolFromBody({ ...body, name }, tab, ++nextProtocolId);
      if (row.isDefault)
        catalog.protocols.forEach(
          (x) => (x.isDefault = x.studyTabId === row.studyTabId ? false : x.isDefault),
        );
      catalog.protocols.push(row);
      return json(row, 201);
    }
    const protocolMatch = p.match(
      /^\/api\/radiology\/quick-select\/protocols\/(\d+)$/,
    );
    if (method === "PATCH" && protocolMatch) {
      const id = Number(protocolMatch[1]);
      const index = catalog.protocols.findIndex((x) => x.id === id);
      if (index < 0) return json({ error: "Protocol not found" }, 404);
      const body = request.postDataJSON() ?? {};
      libraryWrites.push({ method, path: p, body });
      const existing = catalog.protocols[index];
      const name =
        typeof body.name === "string" && body.name.trim()
          ? body.name.trim()
          : existing.name;
      const clash = protocolNameClash(name, existing.studyTabId, id);
      if (clash) return json(protocolConflict(clash), 409);
      const row = { ...existing, ...body, id, name };
      catalog.protocols[index] = row;
      if (row.isDefault)
        catalog.protocols.forEach(
          (x, i) =>
            (x.isDefault = i === index ? true : x.studyTabId === row.studyTabId ? false : x.isDefault),
        );
      return json(row);
    }
    if (method === "GET" && p === "/api/radiology/chocolate-findings") {
      const modality = url.searchParams.get("modality");
      const bodyPart = url.searchParams.get("bodyPart");
      return json(
        catalog.chocolate.filter(
          (r) =>
            (!modality || r.modality === modality) &&
            (!bodyPart || r.bodyPart === bodyPart),
        ),
      );
    }
    if (method === "POST" && p === "/api/radiology/chocolate-findings") {
      const body = request.postDataJSON() ?? {};
      libraryWrites.push({ method, path: p, body });
      const row = { ...body, id: ++nextChocolateId };
      catalog.chocolate.push(row);
      return json(row, 201);
    }
    const chocolateMatch = p.match(
      /^\/api\/radiology\/chocolate-findings\/(\d+)$/,
    );
    if (chocolateMatch && ["PATCH", "DELETE"].includes(method)) {
      const id = Number(chocolateMatch[1]);
      const index = catalog.chocolate.findIndex((r) => r.id === id);
      if (method === "DELETE") {
        libraryWrites.push({ method, path: p, body: null });
        if (index >= 0) catalog.chocolate.splice(index, 1);
        return json({ ok: true });
      }
      if (index < 0) return json({ error: "Chocolate finding not found" }, 404);
      const body = request.postDataJSON() ?? {};
      libraryWrites.push({ method, path: p, body });
      const row = { ...catalog.chocolate[index], ...body, id };
      catalog.chocolate[index] = row;
      return json(row);
    }
    if (method === "GET" && p === "/api/radiology/report-formats")
      return json({
        items: catalog.formats.map((f) => ({ ...f, id: String(f.id) })),
        total: catalog.formats.length,
      });
    if (method === "POST" && p === "/api/radiology/report-formats") {
      const body = request.postDataJSON() ?? {};
      libraryWrites.push({ method, path: p, body });
      const row = { id: ++nextFormatId, ...body };
      catalog.formats.push(row);
      return json({ ...row, id: String(row.id) }, 201);
    }
    const formatMatch = p.match(/^\/api\/radiology\/report-formats\/(\d+)$/);
    if (formatMatch && ["PUT", "DELETE"].includes(method)) {
      const id = Number(formatMatch[1]);
      const index = catalog.formats.findIndex((f) => f.id === id);
      if (method === "DELETE") {
        libraryWrites.push({ method, path: p, body: null });
        if (index >= 0) catalog.formats.splice(index, 1);
        return json({ ok: true });
      }
      if (index < 0) return json({ error: "Report format not found" }, 404);
      const body = request.postDataJSON() ?? {};
      libraryWrites.push({ method, path: p, body });
      const row = { ...catalog.formats[index], ...body, id };
      catalog.formats[index] = row;
      return json({ ...row, id: String(row.id) });
    }
    const formatUseMatch = p.match(
      /^\/api\/radiology\/report-formats\/(\d+)\/use$/,
    );
    if (method === "POST" && formatUseMatch)
      return json({ ok: true, useCount: 1 });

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
        "/api/dicom-studies/new": { studies: [], serverTime: new Date().toISOString() },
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
    libraryWrites,
    usageWrites,
    get catalog() {
      return catalog;
    },
    get draft() {
      return draft;
    },
    get reads() {
      return reads;
    },
  };
}
