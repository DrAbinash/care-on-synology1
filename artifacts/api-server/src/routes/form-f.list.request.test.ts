/**
 * GET /api/form-f/list must not carry the ID-card images.
 *
 * Measured on production 26 Nov 2026: `form_f_records` held 3,044 records whose
 * images are stored as base64 `data:` URLs in text columns — 997 MB of TOAST
 * against 1.2 MB of inline heap, 1,415 image-bearing rows, largest single value
 * 1,415,451 bytes. The list route read every column and `res.json()` had to
 * concatenate them into one string, which crosses V8's maximum string length:
 * the register answered HTTP 500 with `RangeError: Invalid string length` on
 * EVERY unfiltered load (four occurrences in one 30-hour log window, unrelated
 * to the host IO storm that day).
 *
 * So the list projects every column EXCEPT the three image columns, and the
 * form hydrates images for the one record being edited from GET /api/form-f/:id.
 * Both halves are pinned here, over real HTTP and a real PostgreSQL — a grep of
 * the route source would have stayed green through the whole defect.
 */
import { describe, expect, test, beforeAll, afterAll, vi } from "vitest";
import express, { type Express } from "express";
import request from "supertest";
import { getTableColumns, eq } from "drizzle-orm";
import { db, formFRecordsTable } from "@workspace/db";
import { hasDatabaseUrl } from "../testSupport/apiTestApp";

// The mount applies the staff gate for the real server; these tests pin the
// payload contract, so the gate is stood aside exactly as
// form-f.register.test.ts does.
vi.mock("../middleware/requireStaffAuth", () => ({
  requireStaffPermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  requireAdminRole: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../lib/ocr/idCardPipeline", () => ({ runIdCardOcrPipeline: vi.fn(), SERVER_BLUR_WARNING_THRESHOLD: 0 }));
vi.mock("../lib/ocr/ocrProviderResolver", () => ({ resolveOcrProvider: vi.fn(), maskEndpointUrl: vi.fn() }));
vi.mock("./whatsapp", () => ({ sendTextMessageRaw: vi.fn(), resolveNumber: vi.fn(), normalizePhone: vi.fn() }));

const dbAvailable = hasDatabaseUrl();

/** Synthetic, not a decodable image: the route only ever moves the bytes. */
const BLOB = `data:image/png;base64,${"A".repeat(1_500_000)}`;
const IMAGE_COLUMNS = ["idCardImageUrl", "idCardFrontUrl", "idCardBackUrl"];

describe.skipIf(!dbAvailable)("GET /api/form-f/list payload", () => {
  let app: Express;
  let marker = "";
  let withImageId = 0;
  let plainId = 0;

  beforeAll(async () => {
    marker = `Vitest FormF ${Date.now()}`;
    app = express();
    app.use(express.json({ limit: "25mb" }));
    const { default: formFRouter } = await import("./form-f");
    app.use("/api/form-f", formFRouter);

    const [imaged] = await db
      .insert(formFRecordsTable)
      .values({
        patientName: `${marker} Imaged`,
        husbandFatherName: `${marker} Guardian`,
        mobile: "9999900002",
        billNumber: marker,
        ultrasoundResult: "Normal",
        idCardImageUrl: BLOB,
        idCardFrontUrl: BLOB,
        idCardBackUrl: BLOB,
        idCardVerified: true,
      })
      .returning();
    const [plain] = await db
      .insert(formFRecordsTable)
      .values({
        patientName: `${marker} Plain`,
        husbandFatherName: `${marker} Guardian`,
        mobile: "9999900003",
        billNumber: marker,
        ultrasoundResult: "Abnormal: test finding",
      })
      .returning();
    withImageId = imaged.id;
    plainId = plain.id;
  }, 60_000);

  afterAll(async () => {
    for (const id of [withImageId, plainId]) {
      if (id) await db.delete(formFRecordsTable).where(eq(formFRecordsTable.id, id));
    }
  });

  test("a 1.5 MB stored image never reaches the list payload", async () => {
    const res = await request(app).get("/api/form-f/list").query({ search: marker, searchBy: "husbandFatherName" });
    expect(res.status).toBe(200);
    expect(res.body.map((r: { patientName: string }) => r.patientName).sort()).toEqual([
      `${marker} Imaged`,
      `${marker} Plain`,
    ]);
    // The bytes are gone from the wire, not just nulled out: 3 x 1.5 MB of image
    // would put this response over 4 MB.
    expect(res.text.length).toBeLessThan(100_000);
    expect(res.text).not.toContain("base64");
    for (const row of res.body) {
      for (const col of IMAGE_COLUMNS) expect(row).not.toHaveProperty(col);
    }
  });

  test("the unfiltered list — the call that returned 500 — answers and projects every non-image column", async () => {
    const res = await request(app).get("/api/form-f/list");
    expect(res.status).toBe(200);
    const mine = res.body.find((r: { id: number }) => r.id === withImageId);
    expect(mine).toBeTruthy();
    // The register grid and the edit form both read these, so they must survive
    // the projection. Derived from the schema, so a column added later has to be
    // returned here or this test says so.
    const expected = Object.keys(getTableColumns(formFRecordsTable)).filter((k) => !IMAGE_COLUMNS.includes(k));
    expect(Object.keys(mine).sort()).toEqual([...expected].sort());
    expect(mine.ultrasoundResult).toBe("Normal");
    expect(mine.idCardVerified).toBe(true);
    // A record with no images still lists normally.
    expect(res.body.find((r: { id: number }) => r.id === plainId)?.ultrasoundResult).toBe("Abnormal: test finding");
  });

  test("GET /api/form-f/:id still returns the images the form hydrates from", async () => {
    const res = await request(app).get(`/api/form-f/${withImageId}`);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(withImageId);
    expect(res.body.idCardFrontUrl?.length).toBeGreaterThan(1_000_000);
    expect(res.body.idCardBackUrl?.length).toBeGreaterThan(1_000_000);
    expect(res.body.idCardImageUrl?.length).toBeGreaterThan(1_000_000);
  });
});
