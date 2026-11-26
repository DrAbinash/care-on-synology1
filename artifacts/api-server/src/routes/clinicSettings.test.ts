import { describe, expect, test, vi, beforeEach } from "vitest";

// Regression coverage for: PUT /api/clinic-settings returning 400 after
// login, with no server-side visibility into which field/type triggered it.
//
// Approach: rather than spinning up a full HTTP server (no supertest
// dependency in this repo), we reach into the Express Router's internal
// stack to grab the actual PUT "/" handler function and invoke it directly
// with a fake req/res — the same technique already used implicitly by
// Express itself, just without the HTTP transport in between. This lets us
// assert, for the *exact* payload shapes the frontend Settings page sends
// (see artifacts/diagnostic-erp/src/pages/Settings.tsx), that the endpoint
// accepts them (no 400), and that when a payload genuinely is malformed we
// get both a clear 400 error message AND a server-side console.warn log
// (the logging added specifically so future incidents like this are
// diagnosable from container logs instead of guesswork).

let currentRow: Record<string, unknown>;
let updateSetCalls: Record<string, unknown>[];

vi.mock("@workspace/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        limit: async () => [currentRow],
      }),
    }),
    update: () => ({
      set: (vals: Record<string, unknown>) => {
        updateSetCalls.push(vals);
        return {
          where: () => ({
            returning: async () => [{ ...currentRow, ...vals }],
          }),
        };
      },
    }),
    insert: () => ({
      values: (v: Record<string, unknown>) => ({
        returning: async () => [{ id: 1, ...v }],
      }),
    }),
  },
  clinicSettingsTable: { id: "id" },
}));

function getPutHandler(router: any) {
  const layer = router.stack.find(
    (l: any) => l.route && l.route.path === "/" && l.route.methods.put
  );
  if (!layer) throw new Error("PUT / handler not found on clinicSettingsRouter");
  // Last handler in the route's stack is the actual route function.
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle;
}

function makeRes() {
  const res: any = {
    statusCode: 200,
    body: undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

describe("PUT /api/clinic-settings — accepts real frontend payload shapes", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    currentRow = { id: 1, name: "Care Diagnostics" };
    updateSetCalls = [];
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  test("ClinicInfoTab payload (name/tagline/address/... minus quickTestIds/formFTestIds)", async () => {
    const { default: clinicSettingsRouter } = await import("./clinicSettings");
    const handler = getPutHandler(clinicSettingsRouter);
    const req = {
      body: {
        name: "Care Diagnostics",
        tagline: "Diagnostic & Pathology Services",
        address: "Deoghar",
        registeredAddress: "Deoghar",
        email: "info@example.com",
        phone: "9999999999",
        website: "https://example.com",
        gstin: "22AAAAA0000A1Z5",
        footerNote: "Thank you.",
        logoDataUrl: null,
        sidebarTheme: "navy",
        // Fields present on the full settings object but not part of any
        // known validated field list — must be silently ignored, not 400.
        id: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    };
    const res = makeRes();
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("Online Booking tab payload (payment gateway toggles + JSON-as-text fields)", async () => {
    const { default: clinicSettingsRouter } = await import("./clinicSettings");
    const handler = getPutHandler(clinicSettingsRouter);
    const req = {
      body: {
        onlineBookingEnabled: true,
        vipQueueEnabled: false,
        razorpayKeyId: "",
        onlineBookingLedgerId: 1,
        payuEnabled: false,
        payuMerchantKey: "",
        phonepeEnabled: false,
        phonepeMerchantId: "",
        bharatpeEnabled: false,
        bharatpeMerchantId: "",
        cashfreeEnabled: false,
        cashfreeAppId: "",
        iciciEnabled: true,
        iciciMerchantId: "100000000455452",
        iciciAggregatorId: "100000000455451",
        iciciSecretKey: "",
        upiQrEnabled: false,
        upiVpa: "",
        upiQrImageUrl: "",
        onlineBookingAllowedTestIds: "[]",
        onlineBookingAllowedPackageIds: "[]",
        onlineBookingServices: "{}",
        serviceImages: "{}",
        serviceImagesEnabled: false,
        vipPercentage: "50.00",
        disclaimerText: "",
        disclaimerRefundPercentage: 90,
        disclaimerCancellationWindowHours: 24,
        disclaimerDisplayPosition: "bottom",
        disclaimerFontSize: "sm",
        disclaimerEnabled: true,
      },
    };
    const res = makeRes();
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("Form F tab payload (formFTestIds/formFBillingPrompt/etc.)", async () => {
    const { default: clinicSettingsRouter } = await import("./clinicSettings");
    const handler = getPutHandler(clinicSettingsRouter);
    const req = {
      body: {
        formFTestIds: JSON.stringify([1, 2, 3]),
        formFBillingPrompt: false,
        formFAddressRequired: true,
        formFGuardianRequired: true,
        serviceImages: "{}",
      },
    };
    const res = makeRes();
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("sidebar theme quick-save payload ({ sidebarTheme })", async () => {
    const { default: clinicSettingsRouter } = await import("./clinicSettings");
    const handler = getPutHandler(clinicSettingsRouter);
    const req = { body: { sidebarTheme: "violet" } };
    const res = makeRes();
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("REGRESSION: a genuine type mismatch (boolean field sent as string) is rejected with a clear message AND logged server-side", async () => {
    const { default: clinicSettingsRouter } = await import("./clinicSettings");
    const handler = getPutHandler(clinicSettingsRouter);
    const req = { body: { onlineBookingEnabled: "true" } }; // string, not boolean
    const res = makeRes();
    await handler(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ error: "onlineBookingEnabled must be a boolean" });
    // The fix for item 5: every 400 must be logged server-side with the
    // field/message and the set of keys the client actually sent, so a
    // future incident is diagnosable from container logs alone.
    expect(warnSpy).toHaveBeenCalledWith(
      "[PUT /api/clinic-settings] rejected 400:",
      "onlineBookingEnabled must be a boolean",
      "| received body keys:",
      ["onlineBookingEnabled"]
    );
  });

  test("REGRESSION: an invalid sidebarTheme value is rejected with a clear message AND logged server-side", async () => {
    const { default: clinicSettingsRouter } = await import("./clinicSettings");
    const handler = getPutHandler(clinicSettingsRouter);
    const req = { body: { sidebarTheme: "not-a-real-theme" } };
    const res = makeRes();
    await handler(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/sidebarTheme must be one of/);
    expect(warnSpy).toHaveBeenCalled();
  });

  test("unknown/extra fields the backend doesn't recognize are ignored, not rejected", async () => {
    const { default: clinicSettingsRouter } = await import("./clinicSettings");
    const handler = getPutHandler(clinicSettingsRouter);
    const req = { body: { someFieldThatDoesNotExist: "whatever", name: "Care Diagnostics" } };
    const res = makeRes();
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    // The unknown field must never reach the DB update payload.
    expect(updateSetCalls[0]).not.toHaveProperty("someFieldThatDoesNotExist");
  });
});

/**
 * THREE PLACES, ONE NUMBER
 *
 * What this route will accept, what `resolveComposerRuntime` clamps the stored
 * row to, and the ceiling a context refusal names as "raise me" all describe
 * the same bound, and a clinic can only follow that advice if all three move
 * together. They used to be three hand-copied `8192`s. Importing
 * `COMPOSER_LOCAL_MAX_NUM_CTX` here means the accepted range can no longer be
 * changed without changing the planner that promises it.
 */
describe("POST /api/clinic-settings/ollama — ollamaComposerNumCtx is bounded by the composer planner", () => {
  beforeEach(() => {
    currentRow = { id: 1, name: "Care Diagnostics" };
    updateSetCalls = [];
  });

  // The AI tab posts to `POST /api/clinic-settings/ollama`, not the generic PUT
  // — which is exactly how the two bound-checks drifted apart in the first
  // place, so the test reaches for the route the Settings screen uses.
  async function postOllama(body: Record<string, unknown>) {
    const { default: clinicSettingsRouter } = await import("./clinicSettings");
    const layer = (clinicSettingsRouter as any).stack.find(
      (l: any) => l.route && l.route.path === "/ollama" && l.route.methods.post,
    );
    if (!layer) throw new Error("POST /ollama handler not found on clinicSettingsRouter");
    const stack = layer.route.stack;
    const handler = stack[stack.length - 1].handle;
    const res = makeRes();
    await handler({ body }, res);
    return res;
  }

  test("the planner ceiling itself is accepted and persisted", async () => {
    const { COMPOSER_LOCAL_MAX_NUM_CTX } = await import(
      "../lib/reportComposer/composerContextBudget"
    );
    const res = await postOllama({ ollamaComposerNumCtx: COMPOSER_LOCAL_MAX_NUM_CTX });
    expect(res.statusCode).toBe(200);
    expect(updateSetCalls[0]).toMatchObject({ ollamaComposerNumCtx: COMPOSER_LOCAL_MAX_NUM_CTX });
  });

  test("one above the ceiling is refused, and the message names the ceiling", async () => {
    const { COMPOSER_LOCAL_MAX_NUM_CTX } = await import(
      "../lib/reportComposer/composerContextBudget"
    );
    const res = await postOllama({ ollamaComposerNumCtx: COMPOSER_LOCAL_MAX_NUM_CTX + 1 });
    expect(res.statusCode).toBe(400);
    expect(String(res.body.error)).toMatch(new RegExp(String(COMPOSER_LOCAL_MAX_NUM_CTX)));
    expect(updateSetCalls).toEqual([]);
  });

  test("a window below the 2048 floor is refused rather than clamped silently", async () => {
    const res = await postOllama({ ollamaComposerNumCtx: 1024 });
    expect(res.statusCode).toBe(400);
    expect(updateSetCalls).toEqual([]);
  });
});

/**
 * The composer's timeout band, posted through the route the AI tab uses.
 *
 * `resolveComposerRuntime` now asks for up to `COMPOSER_LOCAL_MAX_NUM_CTX`
 * (16,384) tokens and #1442 measured that draft at 107 s cold on the clinic's
 * own box, but this route refused anything above 120 s — so the time the
 * largest legitimate request needs was not reachable from any screen, and the
 * clamp that would have applied it lived in a different file. Both halves are
 * now imported from `voiceReportComposer/runtimeConfig`, and these cases use
 * that import rather than a literal, so the route can no longer offer a band
 * the resolver does not honour.
 */
describe("POST /api/clinic-settings/ollama — ollamaComposerTimeoutSeconds is the resolver's band", () => {
  beforeEach(() => {
    currentRow = { id: 1, name: "Care Diagnostics" };
    updateSetCalls = [];
  });

  async function postOllama(body: Record<string, unknown>) {
    const { default: clinicSettingsRouter } = await import("./clinicSettings");
    const layer = (clinicSettingsRouter as any).stack.find(
      (l: any) => l.route && l.route.path === "/ollama" && l.route.methods.post,
    );
    if (!layer) throw new Error("POST /ollama handler not found on clinicSettingsRouter");
    const stack = layer.route.stack;
    const handler = stack[stack.length - 1].handle;
    const res = makeRes();
    await handler({ body }, res);
    return res;
  }

  test("the band is wider than the 120 s it used to stop at", async () => {
    // Non-degeneracy: without this, every case below passes identically on the
    // old 10–120 band, and the test would be reporting agreement between two
    // copies of a number rather than the change.
    const { COMPOSER_TIMEOUT_SECONDS_MAX } = await import(
      "../lib/voiceReportComposer/runtimeConfig"
    );
    expect(COMPOSER_TIMEOUT_SECONDS_MAX).toBeGreaterThan(120);
  });

  test("the ceiling itself is accepted and persisted", async () => {
    const { COMPOSER_TIMEOUT_SECONDS_MAX } = await import(
      "../lib/voiceReportComposer/runtimeConfig"
    );
    const res = await postOllama({ ollamaComposerTimeoutSeconds: COMPOSER_TIMEOUT_SECONDS_MAX });
    expect(res.statusCode).toBe(200);
    expect(updateSetCalls[0]).toMatchObject({
      ollamaComposerTimeoutSeconds: COMPOSER_TIMEOUT_SECONDS_MAX,
    });
  });

  test("180 s — refused before this change — is now stored verbatim", async () => {
    const res = await postOllama({ ollamaComposerTimeoutSeconds: 180 });
    expect(res.statusCode).toBe(200);
    expect(updateSetCalls[0]).toMatchObject({ ollamaComposerTimeoutSeconds: 180 });
  });

  test("one above the ceiling is refused, and the message names the ceiling", async () => {
    const { COMPOSER_TIMEOUT_SECONDS_MAX, COMPOSER_TIMEOUT_SECONDS_MIN } = await import(
      "../lib/voiceReportComposer/runtimeConfig"
    );
    const res = await postOllama({ ollamaComposerTimeoutSeconds: COMPOSER_TIMEOUT_SECONDS_MAX + 1 });
    expect(res.statusCode).toBe(400);
    expect(String(res.body.error)).toMatch(new RegExp(String(COMPOSER_TIMEOUT_SECONDS_MAX)));
    expect(String(res.body.error)).toMatch(new RegExp(String(COMPOSER_TIMEOUT_SECONDS_MIN)));
    expect(updateSetCalls).toEqual([]);
  });

  test("a timeout below the floor is refused rather than clamped silently", async () => {
    const res = await postOllama({ ollamaComposerTimeoutSeconds: 9 });
    expect(res.statusCode).toBe(400);
    expect(updateSetCalls).toEqual([]);
  });

  test("the band this route enforces is the band the resolver applies", async () => {
    // Refuses at MAX+1 and accepts at MAX is only meaningful if the resolver's
    // clamp ceiling is the same number; otherwise a stored 300 reaches the
    // AbortSignal as 120 and the setting does nothing.
    const route = await postOllama({ ollamaComposerTimeoutSeconds: 300 });
    expect(route.statusCode).toBe(200);
    const { COMPOSER_TIMEOUT_SECONDS_MAX } = await import(
      "../lib/voiceReportComposer/runtimeConfig"
    );
    expect(COMPOSER_TIMEOUT_SECONDS_MAX).toBe(300);
  });
});

describe("PUT /api/clinic-settings — billPrintSettingsJson (clinic-wide Billing Print settings blob)", () => {
  beforeEach(() => {
    currentRow = { id: 1, name: "Care Diagnostics" };
    updateSetCalls = [];
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  test("accepts a valid JSON object string and persists it verbatim", async () => {
    const { default: clinicSettingsRouter } = await import("./clinicSettings");
    const handler = getPutHandler(clinicSettingsRouter);
    const blob = JSON.stringify({ defaultPaperSize: "A4", printMarginMm: 2, adminLock: true });
    const res = makeRes();
    await handler({ body: { billPrintSettingsJson: blob } }, res);
    expect(res.statusCode).toBe(200);
    expect(updateSetCalls[0].billPrintSettingsJson).toBe(blob);
  });

  test("rejects a non-string value", async () => {
    const { default: clinicSettingsRouter } = await import("./clinicSettings");
    const handler = getPutHandler(clinicSettingsRouter);
    const res = makeRes();
    await handler({ body: { billPrintSettingsJson: { defaultPaperSize: "A4" } } }, res);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/billPrintSettingsJson/);
  });

  test("rejects malformed JSON", async () => {
    const { default: clinicSettingsRouter } = await import("./clinicSettings");
    const handler = getPutHandler(clinicSettingsRouter);
    const res = makeRes();
    await handler({ body: { billPrintSettingsJson: "{not json" } }, res);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/valid JSON/);
  });

  test("rejects JSON that is not an object (array)", async () => {
    const { default: clinicSettingsRouter } = await import("./clinicSettings");
    const handler = getPutHandler(clinicSettingsRouter);
    const res = makeRes();
    await handler({ body: { billPrintSettingsJson: "[1,2,3]" } }, res);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/JSON object/);
  });

  test("rejects an oversized blob (> 8KB)", async () => {
    const { default: clinicSettingsRouter } = await import("./clinicSettings");
    const handler = getPutHandler(clinicSettingsRouter);
    const res = makeRes();
    await handler({ body: { billPrintSettingsJson: JSON.stringify({ pad: "x".repeat(9000) }) } }, res);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/max 8KB/);
  });

  test("Admin Lock ON rejects non-admin PUT of billPrintSettingsJson", async () => {
    currentRow = {
      id: 1,
      name: "Care Diagnostics",
      billPrintSettingsJson: JSON.stringify({ adminLock: true, defaultPaperSize: "A5-landscape" }),
    };
    const { default: clinicSettingsRouter } = await import("./clinicSettings");
    const handler = getPutHandler(clinicSettingsRouter);
    const res = makeRes();
    await handler(
      {
        body: { billPrintSettingsJson: JSON.stringify({ adminLock: false, defaultPaperSize: "A4" }) },
        staffSession: { role: "reception", subjectId: 2, subjectName: "Counter", permissions: [], maxDiscount: null, id: 1 },
      },
      res,
    );
    expect(res.statusCode).toBe(403);
    expect(res.body.error).toMatch(/Admin Locked/i);
    expect(updateSetCalls).toHaveLength(0);
  });

  test("Admin Lock ON still allows admin to change / unlock", async () => {
    currentRow = {
      id: 1,
      name: "Care Diagnostics",
      billPrintSettingsJson: JSON.stringify({ adminLock: true, defaultPaperSize: "A5-landscape" }),
    };
    const { default: clinicSettingsRouter } = await import("./clinicSettings");
    const handler = getPutHandler(clinicSettingsRouter);
    const blob = JSON.stringify({ adminLock: false, defaultPaperSize: "A4" });
    const res = makeRes();
    await handler(
      {
        body: { billPrintSettingsJson: blob },
        staffSession: { role: "admin", subjectId: 1, subjectName: "Admin", permissions: [], maxDiscount: null, id: 1 },
      },
      res,
    );
    expect(res.statusCode).toBe(200);
    expect(updateSetCalls[0].billPrintSettingsJson).toBe(blob);
  });

  test("bookingTimeSlots preserves maxBookings and modality", async () => {
    const { default: clinicSettingsRouter } = await import("./clinicSettings");
    const handler = getPutHandler(clinicSettingsRouter);
    const slots = [
      { value: "10:00 – 11:00", label: "MRI 10–11 AM", maxBookings: 3, modality: "mri" },
    ];
    const res = makeRes();
    await handler({ body: { bookingTimeSlots: JSON.stringify(slots) } }, res);
    expect(res.statusCode).toBe(200);
    expect(updateSetCalls[0]?.bookingTimeSlots).toBe(JSON.stringify(slots));
  });
});
