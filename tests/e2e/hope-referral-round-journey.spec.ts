// Browser proof for the HOPE referral round: the inbox mapping picker, the honest
// unmapped queue on the admin page, the dead-letter wording, and the cosmetic fixes.
//
// Synthetic wire only — no API, no Postgres. Every read the two pages make is
// answered here, and the writes mutate this file's own state so a later read
// reflects them: a picker that only changed the DOM would fail, and so would one
// whose payload the server would have rejected.
//
// Run it from two shells:
//   artifacts/diagnostic-erp  →  vite --config vite.config.ts --port 5273 --host 127.0.0.1
//   repo root                 →  E2E_BASE_URL=http://127.0.0.1:5273 \
//                                  node node_modules/@playwright/test/cli.js test \
//                                  tests/e2e/hope-referral-round-journey.spec.ts --project=chromium
// The guard below pins the ORIGIN only — it cannot tell which checkout is being
// served there, and a stale Vite from another worktree on the same port answers
// just as well. Check it before reading a failure:
//   curl -s "http://127.0.0.1:<port>/src/pages/HopeReferrals.tsx" | grep -c persistMapping
// must print 1.
//
// The two strings that carry item 4 (the dead-letter explanation) are produced by
// the REAL classifier, imported from the api-server. `callbackFailure.ts` has no
// imports of its own, so it loads here without touching DATABASE_URL. Hand-writing
// those sentences would have let the browser proof certify wording production never
// emits — the exact way a fake transport shape once stayed green.
import { test, expect, type BrowserContext, type TestInfo } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { classifyCallbackError } from "../../artifacts/api-server/src/lib/callbackFailure";

const BASE_URL = process.env.E2E_BASE_URL ?? "";
const ISOLATED_VITE = /^http:\/\/127\.0\.0\.1:(527[3-9]|52[89][0-9])$/.test(BASE_URL);
if (!ISOLATED_VITE)
  throw new Error(
    "Set E2E_BASE_URL to a dedicated isolated Vite on 127.0.0.1:5273-5299 — this rig never launches the backend webServer.",
  );

const REFERRAL_ID = 4101;
/** What the 2026-11-27 prescription actually looked like: 8 ordered, 4 received. */
const ORDERED = 8;
const RECEIVED = 4;

type Item = {
  id: number; lineNo: number; sourceTestCode: string | null; sourceTestName: string;
  careTestId: number | null; carePackageId: number | null; careDisplayName: string | null;
  department: string | null; modality: string | null; itemStatus: string;
  resolvedTestIds: number[]; careModality: string;
};

function installWire() {
  const origin = new URL(BASE_URL).origin;
  const session = {
    id: 900099,
    name: "Synthetic Admin Operator",
    email: "synthetic-admin@example.invalid",
    role: "admin",
    permissions: ["/hope-referrals", "/diagnostic-integration"],
    maxDiscount: null,
  };

  const items: Item[] = [
    {
      id: 7101, lineNo: 1, sourceTestCode: "MRB", sourceTestName: "MRI BRAIN WITH CONTRAST",
      careTestId: null, carePackageId: null, careDisplayName: null,
      department: "MRI", modality: "MR", itemStatus: "unmapped", resolvedTestIds: [], careModality: "",
    },
    {
      id: 7102, lineNo: 2, sourceTestCode: "CBCTSH", sourceTestName: "CBC + B SUGAR + TSH",
      careTestId: null, carePackageId: null, careDisplayName: null,
      department: "PATHOLOGY", modality: "LAB", itemStatus: "unmapped", resolvedTestIds: [], careModality: "",
    },
    {
      id: 7103, lineNo: 3, sourceTestCode: "XRLS", sourceTestName: "XRAY LUMBAR SPINE AP LAT",
      careTestId: null, carePackageId: null, careDisplayName: null,
      department: "XRAY", modality: "XR", itemStatus: "unmapped", resolvedTestIds: [], careModality: "",
    },
    {
      id: 7104, lineNo: 4, sourceTestCode: "ECG", sourceTestName: "ECG",
      careTestId: null, carePackageId: null, careDisplayName: null,
      department: "CARDIAC", modality: "ECG", itemStatus: "unmapped", resolvedTestIds: [], careModality: "",
    },
  ];

  /** Rows the inbox picker is allowed to create — asserted, because "the next
   *  referral maps itself" is the whole point of `persistMapping: true`. */
  const catalogueWrites: { method: string; path: string; body: unknown }[] = [];
  const mapWrites: { itemId: number; body: Record<string, unknown> }[] = [];
  const retryPresses: number[] = [];

  const deadDnsError = "fetch failed: ENOTFOUND: getaddrinfo ENOTFOUND hope_hospital_app";
  const deadRejectedError = "http_500";
  const abandonedError = "delivery_abandoned";
  const outbox = [
    {
      id: 9001, eventType: "diagnostic_referral.status_updated", eventVersion: "1",
      correlationId: "HOPE-REF-4101", status: "dead", attempts: 8, maxAttempts: 8,
      lastError: deadDnsError, nextAttemptAt: null, sentAt: null,
      createdAt: "2026-11-27T18:10:00.000Z",
      errorHelp: classifyCallbackError(deadDnsError),
    },
    {
      id: 9002, eventType: "diagnostic_report.finalised", eventVersion: "1",
      correlationId: "HOPE-REF-4088", status: "dead", attempts: 8, maxAttempts: 8,
      lastError: deadRejectedError, nextAttemptAt: null, sentAt: null,
      createdAt: "2026-11-27T18:40:00.000Z",
      errorHelp: classifyCallbackError(deadRejectedError),
    },
    {
      id: 9003, eventType: "diagnostic_referral.received", eventVersion: "1",
      correlationId: "HOPE-REF-4102", status: "sending", attempts: 3, maxAttempts: 8,
      lastError: abandonedError, nextAttemptAt: "2026-11-27T18:50:00.000Z", sentAt: null,
      createdAt: "2026-11-27T18:45:00.000Z",
      errorHelp: classifyCallbackError(abandonedError),
    },
  ];

  const unmappedItems = [
    {
      sourceTestName: "MRI BRAIN WITH CONTRAST", sourceTestCode: "MRB", sourceModality: "MR",
      itemCount: 4, referralCount: 2, hasUrgent: true,
      firstSeen: "2026-11-26T09:12:00.000Z", lastSeen: "2026-11-27T18:02:00.000Z",
      activeMappings: [], draftMappings: [],
    },
    {
      sourceTestName: "CBC + B SUGAR + TSH", sourceTestCode: "CBCTSH", sourceModality: "LAB",
      itemCount: 1, referralCount: 1, hasUrgent: false,
      firstSeen: "2026-11-27T17:40:00.000Z", lastSeen: "2026-11-27T17:40:00.000Z",
      activeMappings: [{ id: 55, careTestId: null, carePackageId: 4501, careDisplayName: "Diabetes Screen Package" }],
      draftMappings: [],
    },
  ];

  const probeHelp = classifyCallbackError(deadDnsError);
  const probe = {
    attempted: true,
    partnerCode: "HOPE",
    host: "hope_hospital_app",
    reachable: false,
    httpStatus: null,
    durationMs: 14,
    token: "fetch failed: ENOTFOUND: getaddrinfo ENOTFOUND hope_hospital_app",
    help: probeHelp,
    // `callbackProbe.ts` sets `summary: help?.meaning ?? …`, so the card's first
    // line is the classifier's sentence. Its own wording is pinned by
    // `src/services/integration/callbackProbe.test.ts`; here it is only rendered.
    summary: probeHelp?.meaning ?? "The probe failed.",
  };

  type RefEvent = {
    id: number; eventType: string; actorName: string | null; organisation: string | null;
    reason: string | null; createdAt: string;
    payload?: { added?: number; addedNames?: string[]; withdrawn?: string[]; wouldAdd?: string[]; storedItemCount?: number } | null;
  };

  const events: RefEvent[] = [
    { id: 1, eventType: "referral.received", actorName: null, organisation: "HOPE", reason: null, createdAt: "2026-11-27T18:02:00.000Z" },
    { id: 2, eventType: "referral.item_count_mismatch", actorName: "system", organisation: "CARE", reason: "sender_count_differs_from_received_items", createdAt: "2026-11-27T18:02:01.000Z" },
  ];

  const detail = () => ({
    referral: {
      id: REFERRAL_ID, referralUuid: "synthetic-4101-0000-000000000000",
      status: "RECEIVED_BY_CARE", matchStatus: "matched",
      mappingStatus: items.some((i) => i.itemStatus === "unmapped") ? "unmapped" : "all_mapped",
      patientName: "Synthetic Test Patient", patientFirstName: "Synthetic", patientLastName: "Test",
      patientAge: 46, patientAgeUnit: "Y", patientDob: null,
      patientGender: "F", patientPhone: "9000000001", patientAddress: null, patientEmail: null,
      sourcePatientId: "UHID900004", sourceEncounterId: "ENC-77",
      // HOPE's staff master stores the title INSIDE the name — that is what made
      // the inbox print "Dr Dr. …".
      referringDoctorName: "Dr. Q. Synthetic", referringDoctorSpecialization: "Neurology",
      department: "Neurology",
      clinicalHistory: "Neck pain\nLeft arm paresthesia\nGiddiness since 3 days",
      provisionalDiagnosis: "R51.9 — Headache, unspecified G43.9 — Migraine, unspecified",
      priority: "urgent", careOrderId: null, carePatientId: 8801,
      expectedItemCount: ORDERED,
    },
    items,
    events,
    patientMatch: { outcome: "matched", confidence: 96, method: "phone_exact", candidates: [] },
    carePatient: { id: 8801, patientId: "P-08801", name: "Synthetic Test Patient", phone: "9000000001" },
  });

  const requests: { method: string; path: string; action: string }[] = [];
  const blocked: string[] = [];

  return {
    session,
    items,
    events,
    catalogueWrites,
    mapWrites,
    retryPresses,
    requests,
    blocked,
    outbox,
    unmappedItems,
    probe,
    deadDnsError,
    state: () => detail(),
    counts: () => ({
      unmapped: items.filter((i) => i.itemStatus === "unmapped").length,
      mapped: items.filter((i) => i.itemStatus === "mapped").length,
    }),
  };
}

type Wire = ReturnType<typeof installWire>;

async function serveWire(context: BrowserContext, wire: Wire) {
  await context.addInitScript((staff) => {
    window.localStorage.setItem(
      "erp_session",
      JSON.stringify({ token: "synthetic-hope-round-not-a-real-jwt", user: staff }),
    );
  }, wire.session);

  await context.routeWebSocket(/.*/, (socket) => {
    if (new URL(socket.url()).host === new URL(BASE_URL).host)
      socket.send(JSON.stringify({ type: "connected" }));
    else {
      wire.blocked.push(`WEBSOCKET ${socket.url()}`);
      socket.close();
    }
  });

  const PAGES = ["/hope-referrals", "/diagnostic-integration"];
  const STATIC_API_DEFAULTS: Record<string, unknown> = {
    "/api/health": { status: "ok" },
    "/api/version": { version: "synthetic-hope-round", gitCommit: "synthetic" },
    "/api/portal/staff-session": { user: wire.session },
    "/api/sync/status": { online: true, pending: 0 },
    "/api/feature-flags": [],
    "/api/clinic-settings/branding": { clinicName: "Synthetic Browser Fixture" },
    "/api/time/now": {
      clinicDateIst: "2026-11-27",
      serverNowIso: new Date().toISOString(),
      businessDayEndUtcIso: new Date(Date.now() + 86_400_000).toISOString(),
    },
    "/api/super-admin/usb/status": { present: false, valid: false },
    "/api/radiology/pacs-settings": [],
    "/api/dicom-studies/new": { studies: [], serverTime: new Date().toISOString() },
    "/api/notifications": [],
    "/api/nav/recents": [],
  };

  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const p = url.pathname;
    const method = request.method();
    const entry = { method, path: p, action: "blocked" };
    wire.requests.push(entry);
    const json = async (body: unknown, status = 200) => {
      entry.action = "mock";
      await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    };
    if (method === "HEAD" && url.origin === "https://caredeoghar.com" && p === "/index.html") {
      // The shell probes a known public origin for connectivity. Answer locally and
      // never connect: granting a general exception would let this rig reach prod.
      entry.action = "connectivity-probe";
      return route.fulfill({ status: 200, body: "" });
    }
    if (url.origin !== new URL(BASE_URL).origin) {
      wire.blocked.push(`${method} ${url.href}`);
      entry.action = "off-origin";
      return route.abort("blockedbyclient");
    }
    if (method === "GET" && Object.hasOwn(STATIC_API_DEFAULTS, p))
      return json(STATIC_API_DEFAULTS[p]);

    // ── Inbox reads ──────────────────────────────────────────────────────────
    if (method === "GET" && p === "/api/hope-referrals/stats")
      return json({ new: 1, urgent: 1, today: 1, unmapped: 1, awaiting_billing: 0, sync_errors: 3 });
    if (method === "GET" && p === "/api/hope-referrals")
      return json({
        referrals: [{
          id: REFERRAL_ID, referralUuid: "synthetic-4101-0000-000000000000",
          patientName: "Synthetic Test Patient", patientPhone: "9000000001",
          sourcePatientId: "UHID900004", patientAge: 46, patientGender: "F",
          referringDoctorName: "Dr. Q. Synthetic", department: "Neurology",
          priority: "urgent", status: "RECEIVED_BY_CARE", matchStatus: "matched",
          mappingStatus: wire.counts().unmapped > 0 ? "unmapped" : "all_mapped",
          testCount: wire.items.length, receivedAt: "2026-11-27T18:02:00.000Z",
        }],
      });
    if (method === "GET" && p === `/api/hope-referrals/${REFERRAL_ID}`) return json(wire.state());
    if (method === "GET" && p === "/api/hope-referrals/catalogue")
      return json({
        tests: [
          { id: 4401, code: "MRBRAIN", name: "MRI Brain", department: "MRI", price: "6500" },
          { id: 4402, code: "TSH", name: "Thyroid Stimulating Hormone", department: "PATHOLOGY", price: "450" },
        ],
        packages: [
          { id: 4501, code: "DMSCR", name: "Diabetes Screen Package", price: "1200", testCount: 5 },
        ],
        query: url.searchParams.get("q") ?? "",
      });

    // ── Inbox write: map this line AND seed the catalogue ───────────────────
    if (method === "POST" && p === `/api/hope-referrals/${REFERRAL_ID}/map-test`) {
      const body = (request.postDataJSON() ?? {}) as { itemId?: number; careTestId?: number; carePackageId?: number; persistMapping?: boolean };
      entry.action = "mock-write";
      wire.mapWrites.push({ itemId: Number(body.itemId), body });
      const item = wire.items.find((i) => i.id === body.itemId);
      if (!item) return json({ error: "Item not found" }, 404);
      const test = body.careTestId
        ? { id: body.careTestId, name: body.careTestId === 4401 ? "MRI Brain" : "Thyroid Stimulating Hormone", modality: body.careTestId === 4401 ? "MR" : "LAB" }
        : null;
      const pkg = body.carePackageId ? { id: body.carePackageId, name: "Diabetes Screen Package" } : null;
      if (!test && !pkg) return json({ error: "careTestId or carePackageId required" }, 400);
      item.itemStatus = "mapped";
      item.careTestId = test?.id ?? null;
      item.carePackageId = pkg?.id ?? null;
      item.careDisplayName = test?.name ?? pkg?.name ?? null;
      item.careModality = test?.modality ?? "LAB";
      item.resolvedTestIds = pkg ? [4404, 4405, 4406, 4407, 4408] : [test!.id];
      const persisted = body.persistMapping === true;
      if (persisted) {
        wire.catalogueWrites.push({ method, path: p, body });
      }
      return json({
        itemId: item.id, itemStatus: "mapped",
        mappingId: persisted ? 9901 : null, persisted,
        careDisplayName: item.careDisplayName,
      });
    }

    // ── Admin reads ─────────────────────────────────────────────────────────
    if (method === "GET" && p === "/api/integration/admin/outbox")
      return json({ events: wire.outbox });
    if (method === "GET" && p === "/api/integration/admin/partners")
      return json({
        partners: [{
          id: 12, code: "HOPE", name: "Hope NeuroTrauma Hospital", isActive: true,
          keyPrefix: "synthetic", lastUsedAt: "2026-11-27T18:02:00.000Z",
          permissions: ["referral:write"],
          callbackUrl: "http://hope_hospital_app:3000/api/care/events",
        }],
      });
    if (method === "GET" && p === "/api/integration/admin/permissions")
      return json({
        permissions: [
          { id: "referral:write", label: "Send referrals into CARE", hint: "Creates the inbox rows." },
          { id: "whatsapp:enqueue", label: "Send patient WhatsApp through CARE", hint: "Uses CARE's Meta number." },
        ],
        hopeDefaults: ["referral:write"],
      });
    if (method === "GET" && p === "/api/integration/admin/mappings")
      return json({ mappings: [] });
    if (method === "GET" && p === "/api/integration/admin/unmapped-items")
      return json({ items: wire.unmappedItems, truncated: false });
    if (method === "GET" && p === "/api/integration/admin/callback-probe")
      return json({ probe: wire.probe });
    const attemptsMatch = p.match(/^\/api\/integration\/admin\/outbox\/(\d+)\/attempts$/);
    if (method === "GET" && attemptsMatch)
      return json({
        attempts: [
          { id: 1, attemptNo: 1, status: "failed", httpStatus: null, error: wire.deadDnsError, responseBody: null, createdAt: "2026-11-27T18:03:00.000Z", errorHelp: classifyCallbackError(wire.deadDnsError) },
          { id: 2, attemptNo: 2, status: "failed", httpStatus: null, error: wire.deadDnsError, responseBody: null, createdAt: "2026-11-27T18:09:00.000Z", errorHelp: classifyCallbackError(wire.deadDnsError) },
        ],
      });
    const retryMatch = p.match(/^\/api\/integration\/admin\/outbox\/(\d+)\/retry$/);
    if (method === "POST" && retryMatch) {
      entry.action = "mock-write";
      const id = Number(retryMatch[1]);
      wire.retryPresses.push(id);
      const row = wire.outbox.find((e) => e.id === id);
      return json({ previousError: row?.lastError ?? null, errorHelp: classifyCallbackError(row?.lastError) });
    }
    if (method === "POST" && p === "/api/integration/admin/unmapped-items/resolve") {
      entry.action = "mock-write";
      const body = (request.postDataJSON() ?? {}) as Record<string, unknown>;
      wire.catalogueWrites.push({ method, path: p, body });
      const name = String(body.sourceName ?? "");
      const hit = wire.unmappedItems.find((i) => i.sourceTestName === name);
      return json({ items: hit?.itemCount ?? 0, referrals: hit?.referralCount ?? 0, reusedMapping: true });
    }
    if (method === "POST" && p === "/api/integration/admin/dispatch-outbox")
      return json({ claimed: 0, sent: 0, failed: 0, dead: 0 });
    if (method === "POST" && p === "/api/integration/admin/reconcile-results")
      return json({ checked: 0, updated: 0 });

    // Documents and Vite statics are the only other things allowed through.
    if (
      (method === "GET" || method === "HEAD") &&
      (PAGES.includes(p) ||
        p === "/index.html" ||
        /^\/(?:@vite\/|@react-refresh$|@fs\/|src\/|node_modules\/)/.test(p) ||
        /^\/(?:favicon\.(?:ico|svg)|favicon-32x32\.png|vite\.svg)$/.test(p))
    ) {
      entry.action = "vite";
      return route.continue();
    }
    entry.action = "unmocked";
    wire.blocked.push(`${method} ${url.href}`);
    return json({ error: `unmocked ${method} ${p}` }, 500);
  });
}

async function attachWireLog(info: TestInfo, wire: Wire) {
  const path = info.outputPath("wire-log.json");
  await writeFile(
    path,
    JSON.stringify(
      {
        requests: wire.requests,
        blocked: wire.blocked,
        mapWrites: wire.mapWrites,
        catalogueWrites: wire.catalogueWrites,
        retryPresses: wire.retryPresses,
      },
      null,
      2,
    ),
  );
  await info.attach("wire-log.json", { path, contentType: "application/json" });
}

async function attachShot(page: import("@playwright/test").Page, info: TestInfo, name: string, locator?: import("@playwright/test").Locator) {
  const path = info.outputPath(`${name}.png`);
  if (locator) await locator.screenshot({ path });
  else await page.screenshot({ path });
  await info.attach(name, { path, contentType: "image/png" });
}

test.describe("HOPE referral round — rendered in Chromium", () => {
  test("inbox: counts the missing lines, splits the history, never doubles the title", async ({ page, context }, info) => {
    const wire = installWire();
    await serveWire(context, wire);
    await page.goto("/hope-referrals");
    await page.getByRole("heading", { name: "HOPE Referrals" }).waitFor();

    // Cosmetic pass (item 5) on the list card.
    const card = page.locator("button", { hasText: "Synthetic Test Patient" }).first();
    const cardText = (await card.innerText()).replace(/\s+/g, " ");
    expect(cardText).toContain("Dr. Q. Synthetic");
    expect(cardText).not.toMatch(/Dr\s+Dr\.?/);
    await attachShot(page, info, "01-list-card", card);

    await card.click();
    const detailPane = page.locator("div.rounded-lg.border-slate-200").last();
    await detailPane.getByText("UHID900004").waitFor();

    // Item 3: the completeness guard renders the sender's own count.
    const banner = detailPane.locator("div", { hasText: "Hope prescribed" }).last();
    await expect(banner).toContainText(`Hope prescribed ${ORDERED} investigations; CARE received ${RECEIVED}.`);
    await expect(banner).toContainText("Lines are missing");
    await attachShot(page, info, "02-mismatch-banner", banner);

    // Item 5: newline-separated history becomes bullets, and the run-on ICD string
    // splits into two diagnoses. Two <ul>s share one container, so the counts are
    // taken per list — a single flattened count would pass even if the diagnosis
    // block had no bullets at all.
    const facts = detailPane.locator("div.bg-slate-50").first();
    const lists = facts.locator("ul");
    await expect(lists).toHaveCount(2);
    const historyItems = lists.nth(0).locator("li");
    await expect(historyItems).toHaveCount(3);
    await expect(historyItems.nth(0)).toHaveText("Neck pain");
    await expect(historyItems.nth(2)).toHaveText("Giddiness since 3 days");
    const dxItems = lists.nth(1).locator("li");
    await expect(dxItems).toHaveCount(2);
    await expect(dxItems.nth(0)).toHaveText("R51.9 — Headache, unspecified");
    await expect(dxItems.nth(1)).toHaveText("G43.9 — Migraine, unspecified");
    await expect(facts).toContainText("Provisional Dx");
    // The collapsed run-on is what the clinician used to read as one diagnosis, so
    // the proof is the boundary itself: two boxes, not one paragraph.
    const factsText = await facts.innerText();
    expect(factsText).toMatch(/unspecified\s*\n\s*G43\.9/);
    expect(factsText).toMatch(/Neck pain\s*\n\s*Left arm paresthesia/);
    await attachShot(page, info, "03-history-and-dx", facts);

    // The disabled Accept button has to explain itself: four lines CARE cannot
    // price, and the sentence names the count the button reads.
    await expect(detailPane.getByText("4 tests not mapped to a CARE item")).toBeVisible();
    await expect(detailPane.getByText("4 unmapped")).toBeVisible();
    await expect(detailPane.getByRole("button", { name: /Accept all & create CARE order/ })).toBeDisabled();
    await attachShot(page, info, "04-detail-full", detailPane);

    await attachWireLog(info, wire);
    expect(wire.blocked, `off-origin / unmocked traffic: ${wire.blocked.join(", ")}`).toEqual([]);
  });

  test("inbox: a re-send that added investigations lands them and says so", async ({ page, context }, info) => {
    const wire = installWire();
    await serveWire(context, wire);
    await page.goto("/hope-referrals");
    await page.getByRole("heading", { name: "HOPE Referrals" }).waitFor();
    const detailPane = page.locator("div.rounded-lg.border-slate-200").last();

    await page.locator("button", { hasText: "Synthetic Test Patient" }).first().click();
    await detailPane.getByText("UHID900004").waitFor();
    // Before: four lines against eight prescribed. Red, and only red.
    await expect(detailPane.locator("div", { hasText: "Hope prescribed" }).last())
      .toContainText(`CARE received ${RECEIVED}`);
    await expect(detailPane.locator("div.bg-orange-50")).toHaveCount(0);
    await attachShot(page, info, "14-before-redelivery", detailPane);

    // The delivery Care used to discard: the same referral re-sent after the
    // doctor added lines, plus the reconcile event the receiver writes for them.
    const late = [
      { id: 7105, lineNo: 5, code: "CTHEAD", name: "CT HEAD WITHOUT CONTRAST" },
      { id: 7106, lineNo: 6, code: "USGKUB", name: "USG KUB" },
      { id: 7107, lineNo: 7, code: "ECHO2D", name: "2D ECHO" },
      { id: 7108, lineNo: 8, code: "PFT", name: "PULMONARY FUNCTION TEST" },
    ];
    for (const l of late) {
      wire.items.push({
        id: l.id, lineNo: l.lineNo, sourceTestCode: l.code, sourceTestName: l.name,
        careTestId: null, carePackageId: null, careDisplayName: null,
        department: null, modality: null, itemStatus: "unmapped", resolvedTestIds: [], careModality: "",
      });
    }
    wire.events.push({
      id: 3, eventType: "referral.redelivery_reconciled", actorName: null, organisation: "HOPE",
      reason: "redelivery_after_source_edit", createdAt: "2026-11-27T18:06:00.000Z",
      payload: { added: late.length, addedNames: late.map((l) => l.name), withdrawn: [], storedItemCount: 8 },
    });

    await page.reload();
    await page.getByRole("heading", { name: "HOPE Referrals" }).waitFor();
    await page.locator("button", { hasText: "Synthetic Test Patient" }).first().click();
    await detailPane.getByText("UHID900004").waitFor();

    // After: every added line is workable, so the picker is offered eight times —
    // the number the desk would have billed for if the re-send had stayed lost.
    await expect(detailPane.getByRole("button", { name: "map this test" })).toHaveCount(8);
    // One element per added line: the row prints the name AND its source code, so
    // an exact-text match would never find it.
    for (const l of late) await expect(detailPane.getByText(l.name, { exact: false })).toHaveCount(1);

    // The red alarm is gone because the referral is now complete, and what is left
    // is the sentence that tells the desk the list grew after they read the sheet.
    await expect(detailPane.getByText("Hope prescribed 8 investigations")).toHaveCount(0);
    const banner = detailPane.locator("div.bg-orange-50");
    await expect(banner).toHaveCount(1);
    await expect(banner).toContainText("Hope re-sent this prescription and added 4 more investigations.");
    await expect(banner).toContainText("map them before creating the order");
    await attachShot(page, info, "15-redelivery-banner", banner);

    // And the fact is in the trail it came from, not only in the banner.
    await expect(detailPane.getByText("referral.redelivery_reconciled")).toBeVisible();
    await attachShot(page, info, "16-redelivery-trail", detailPane);

    // The other two sentences of the same notice, and the reason the count is
    // summed: the API returns the trail newest-first, so a `find` would read the
    // OLDEST re-delivery as the current one. Appending proves order-independence.
    wire.events.push({
      id: 4, eventType: "referral.redelivery_reconciled", actorName: null, organisation: "HOPE",
      reason: "redelivery_after_source_edit", createdAt: "2026-11-27T18:12:00.000Z",
      payload: { added: 1, addedNames: ["SERUM CALCIUM"], withdrawn: ["ECG"], storedItemCount: 9 },
    });
    wire.events.push({
      id: 5, eventType: "referral.redelivery_refused", actorName: null, organisation: "HOPE",
      reason: "not_amendable_at_CARE_ORDER_CREATED", createdAt: "2026-11-27T18:20:00.000Z",
      payload: { wouldAdd: ["BONE DENSITOMETRY"] },
    });

    await page.reload();
    await page.getByRole("heading", { name: "HOPE Referrals" }).waitFor();
    await page.locator("button", { hasText: "Synthetic Test Patient" }).first().click();
    await detailPane.getByText("UHID900004").waitFor();
    const banner2 = detailPane.locator("div.bg-orange-50");
    await expect(banner2).toContainText("added 5 more investigations");
    await expect(banner2).toContainText("no longer asks for 1 of these lines");
    await expect(banner2).toContainText("carried 1 investigation Care did not add");
    await expect(banner2).toContainText("Add it to the order in Care instead");
    await expect(detailPane.getByText("referral.redelivery_refused")).toBeVisible();
    await attachShot(page, info, "17-redelivery-all-three", banner2);

    await attachWireLog(info, wire);
    expect(wire.blocked, `off-origin / unmocked traffic: ${wire.blocked.join(", ")}`).toEqual([]);
  });

  test("inbox: one press maps the line and writes the catalogue row", async ({ page, context }, info) => {
    const wire = installWire();
    await serveWire(context, wire);
    await page.goto("/hope-referrals");
    await page.locator("button", { hasText: "Synthetic Test Patient" }).first().click();
    const detailPane = page.locator("div.rounded-lg.border-slate-200").last();
    await detailPane.getByText("UHID900004").waitFor();

    const firstUnmapped = detailPane.getByText("MRI BRAIN WITH CONTRAST").first();
    await firstUnmapped.waitFor();
    await detailPane.getByRole("button", { name: "map this test" }).first().click();

    const picker = detailPane.locator("div.border-blue-200").first();
    await expect(picker.getByText("this choice is also saved for future Hope referrals")).toBeVisible();
    await picker.getByPlaceholder("Search CARE tests or packages…").fill("MRI");
    // The package badge reads the route's `testCount` — the field whose SQL
    // correlation bug made every package advertise 0 tests.
    await expect(detailPane.getByText("package · 5 tests")).toBeVisible();
    await attachShot(page, info, "05-picker", picker);

    await picker.getByRole("button", { name: /MRI Brain/ }).click();

    await expect.poll(() => wire.mapWrites.length).toBe(1);
    const sent = wire.mapWrites[0];
    expect(sent.body).toEqual({ itemId: 7101, careTestId: 4401, persistMapping: true });
    expect(wire.catalogueWrites).toHaveLength(1);

    // The row the server just mapped re-renders from its own state.
    await expect(detailPane.getByText("→ CARE: MRI Brain").first()).toBeVisible();
    // One line left unmapped, so the queue badge drops from 2 to 1 while Accept
    // becomes live — the mapped line is now bookable.
    await expect(detailPane.getByText("3 unmapped")).toBeVisible();
    await expect(detailPane.getByRole("button", { name: /Accept all & create CARE order/ })).toBeEnabled();
    await expect(detailPane.getByText("4 tests not mapped to a CARE item")).toHaveCount(0);
    await expect(page.getByText(/Mapped, and saved in the catalogue/)).toBeVisible();
    await attachShot(page, info, "06-after-mapping", detailPane);

    await attachWireLog(info, wire);
    expect(wire.blocked, `off-origin / unmocked traffic: ${wire.blocked.join(", ")}`).toEqual([]);
  });

  test("admin: the queue names the unmapped lines instead of saying nothing is pending", async ({ page, context }, info) => {
    const wire = installWire();
    await serveWire(context, wire);
    await page.goto("/diagnostic-integration");
    const panel = page.locator("section", { hasText: "Hope test names CARE could not price" }).last();
    await expect(panel.getByText("Hope test names CARE could not price")).toBeVisible();
    await expect(panel.getByText("2 names")).toBeVisible();

    // The old panel counted only catalogue rows already drafted, so it announced
    // "Nothing pending." over a queue of stuck referrals.
    await expect(panel.getByText("Nothing pending — every test name")).toHaveCount(0);
    const mri = panel.locator("div.rounded-md.border", { hasText: "MRI BRAIN WITH CONTRAST" }).first();
    await expect(mri.getByText("4 lines on 2 referrals")).toBeVisible();
    await expect(mri.getByText("urgent", { exact: true })).toBeVisible();
    await expect(mri.getByRole("button", { name: "Map this name" })).toBeVisible();

    const combo = panel.locator("div.rounded-md.border", { hasText: "CBC + B SUGAR + TSH" }).first();
    await expect(combo.getByText("The catalogue already knows this name (Diabetes Screen Package)")).toBeVisible();
    await expect(combo.getByRole("button", { name: "Apply existing mapping" })).toBeVisible();
    await attachShot(page, info, "07-unmapped-queue", panel);

    await combo.getByRole("button", { name: "Apply existing mapping" }).click();
    const resolver = panel.locator("input[placeholder='Search CARE tests or packages…']");
    await expect(resolver).toBeVisible();
    await expect(panel.getByText("names several investigations together")).toBeVisible();
    await panel.getByRole("button", { name: /Diabetes Screen Package/ }).click();
    await expect.poll(() => wire.catalogueWrites.length).toBe(1);
    expect(wire.catalogueWrites[0].body).toMatchObject({
      sourceName: "CBC + B SUGAR + TSH",
      carePackageId: 4501,
    });
    await expect(
      page.getByText("Saved in the catalogue and applied to 1 pending test line"),
    ).toBeVisible();
    await attachShot(page, info, "08-resolved", panel);

    await attachWireLog(info, wire);
    expect(wire.blocked, `off-origin / unmocked traffic: ${wire.blocked.join(", ")}`).toEqual([]);
  });

  test("admin: a dead letter says the address never resolved, and Retry says it will not help", async ({ page, context }, info) => {
    const wire = installWire();
    await serveWire(context, wire);
    await page.goto("/diagnostic-integration");

    await page.getByRole("button", { name: /Generate new API key/ }).first().waitFor();
    const advanced = page.locator("details").filter({ hasText: "Sync errors & advanced tools" }).first();
    await advanced.locator("summary").click();

    const dnsRow = advanced.locator("tr", { hasText: "diagnostic_referral.status_updated" }).first();
    await expect(dnsRow.getByText(deadDnsMeaning(), { exact: false })).toBeVisible();
    await expect(dnsRow.getByText("A container name", { exact: false })).toBeVisible();
    await expect(dnsRow.getByText("Pressing Retry cannot fix this", { exact: false })).toBeVisible();
    await expect(dnsRow.getByText("fetch failed: ENOTFOUND", { exact: false })).toBeVisible();

    // The rejected-by-Hope row must read differently, or the sentence is a stamp.
    const rejectedRow = advanced.locator("tr", { hasText: "diagnostic_report.finalised" }).first();
    await expect(rejectedRow.getByText("Hope answered", { exact: false })).toBeVisible();
    await expect(rejectedRow.getByText("Pressing Retry cannot fix this")).toHaveCount(0);
    await attachShot(page, info, "09-dead-letters", advanced.locator("table"));

    // The banner is one element whose text is replaced on every action, so both
    // sentences below are read from the same node. Selecting it by its own classes
    // (not by `div` + hasText) is what keeps the negative assertions honest: an
    // ancestor matching the same phrase would also contain the table cell carrying
    // the OTHER row's wording, and "not a network gap" could never be proven.
    const banner = page.locator("div.bg-green-50.text-green-800");

    await dnsRow.getByRole("button", { name: "Retry" }).click();
    await expect.poll(() => wire.retryPresses).toEqual([9001]);
    await expect(banner).toContainText("the last failure happened before any request reached Hope");
    await expect(banner).toContainText("could not look up the address");
    await expect(banner).toContainText("Pressing Retry cannot fix this");
    await expect(banner).not.toContainText("The connection worked");
    await attachShot(page, info, "10-retry-toast", banner);

    // The other polarity of the same sentence. A row Hope answered with a 500 IS a
    // delivery that reached Hope, so reusing the network wording for it would tell
    // the operator the connection is broken when the screen's own row says it works.
    await rejectedRow.getByRole("button", { name: "Retry" }).click();
    await expect.poll(() => wire.retryPresses).toEqual([9001, 9002]);
    await expect(banner).toContainText("Re-queued. The connection worked");
    await expect(banner).toContainText("Hope answered 500");
    await expect(banner).not.toContainText("Pressing Retry cannot fix this");
    await expect(banner).not.toContainText("before any request reached Hope");
    await attachShot(page, info, "10b-retry-toast-refused", banner);

    // "open the attempt history" is only an instruction if the control exists.
    await dnsRow.getByRole("button", { name: "History" }).click();
    await expect(page.getByText("#1", { exact: false }).first()).toBeVisible();
    await attachShot(page, info, "11-attempt-history", advanced.locator("table"));

    await advanced.getByRole("button", { name: /Test connection to Hope/ }).click();
    const probeCard = page
      .locator("div.rounded-md.border")
      .filter({ hasText: "Not reachable from CARE's server" })
      .first();
    await expect(probeCard.getByText("Not reachable from CARE's server")).toBeVisible();
    await expect(probeCard.getByText(deadDnsMeaning(), { exact: false })).toBeVisible();
    await expect(probeCard.getByText("What to do:", { exact: false })).toBeVisible();
    await expect(probeCard.getByText("never that Hope accepted a report")).toBeVisible();
    await attachShot(page, info, "12-probe-card", probeCard);

    await attachWireLog(info, wire);
    expect(wire.blocked, `off-origin / unmocked traffic: ${wire.blocked.join(", ")}`).toEqual([]);
  });

  test("shell: the footer stops claiming a bill queue that never existed", async ({ page, context }, info) => {
    const wire = installWire();
    await serveWire(context, wire);
    await page.goto("/hope-referrals");
    await page.getByRole("heading", { name: "HOPE Referrals" }).waitFor();
    // `lastSyncedAt` is the offline BILL queue; a desk that never lost the server
    // has no queue, so the footer used to read "Last sync: Never" while the API
    // answered every few seconds.
    const footer = page.locator("aside").getByText(/Last checked:/).first();
    await expect(footer).toBeVisible({ timeout: 15_000 });
    await expect(page.locator("aside").getByText("Last sync: Never")).toHaveCount(0);
    await attachShot(page, info, "13-sync-footer", footer.locator("xpath=ancestor::div[1]"));
    await attachWireLog(info, wire);
    expect(wire.blocked, `off-origin / unmocked traffic: ${wire.blocked.join(", ")}`).toEqual([]);
  });
});

function deadDnsMeaning(): string {
  const help = classifyCallbackError("fetch failed: ENOTFOUND: getaddrinfo ENOTFOUND hope_hospital_app");
  if (!help) throw new Error("classifier no longer explains ENOTFOUND — the proof would be vacuous");
  return help.meaning;
}
