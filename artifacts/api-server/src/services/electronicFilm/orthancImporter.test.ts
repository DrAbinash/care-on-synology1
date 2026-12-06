// ============================================================================
// Orthanc film sweep — the query shapes, ordering and sizing this design was
// chosen on. Every fixture mirrors a response measured on the live PACS
// (2026-12-06): expand-find rows, store-order instances, 4199x5099 renders.
// ============================================================================
import { describe, it, expect } from "vitest";
import {
  planFilmSweepDates,
  findElectronicFilmSeries,
  readFilmStudy,
  readFilmSheetIds,
  renderFilmPages,
  dicomDateToIso,
  filmStampDate,
  orthancDateKey,
  ORTHANC_FILM_SERIES_MATCH,
} from "./orthancImporter";
import { buildFilmPdf } from "./filmPdf";

type Call = { url: string; init?: RequestInit };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const BASE = "http://orthanc.test:8042";

function seriesRow(over: Record<string, unknown> = {}) {
  return {
    ID: "series-1",
    ParentStudy: "study-1",
    IsStable: true,
    MainDicomTags: {
      SeriesInstanceUID: "1.2.840.113619.2.55.3.1234.5678",
      SeriesDescription: "Electronic film_20261205140242",
      Modality: "MR",
      SeriesNumber: "8002",
      ...((over.MainDicomTags as Record<string, unknown>) || {}),
    },
    ...over,
  };
}

describe("planFilmSweepDates", () => {
  const now = new Date(2026, 11, 6, 16, 30);

  it("covers today plus the lookback, newest first", () => {
    expect(planFilmSweepDates(now, 3)).toEqual(["20261206", "20261205", "20261204", "20261203"]);
  });

  it("crosses the month boundary by calendar day, not by arithmetic on the key", () => {
    expect(planFilmSweepDates(new Date(2026, 11, 1), 2)).toEqual(["20261201", "20261130", "20261129"]);
  });

  it("sweeps today alone when the lookback is zero", () => {
    expect(planFilmSweepDates(now, 0)).toEqual(["20261206"]);
  });

  it("stays bounded so a bad setting cannot ask for a full PACS scan", () => {
    expect(planFilmSweepDates(now, 999)).toHaveLength(15);
    expect(planFilmSweepDates(now, -5)).toHaveLength(1);
    expect(planFilmSweepDates(now, Number.NaN)).toHaveLength(1);
  });

  it("writes the YYYYMMDD key Orthanc's StudyDate index stores", () => {
    expect(orthancDateKey(new Date(2026, 0, 9))).toBe("20260109");
  });
});

describe("dicomDateToIso / filmStampDate", () => {
  it("reads a DICOM compact date as the ISO form the artifact column holds", () => {
    expect(dicomDateToIso("20261205")).toBe("2026-12-05");
    expect(dicomDateToIso("")).toBeNull();
    expect(dicomDateToIso(null)).toBeNull();
    expect(dicomDateToIso("2026-12-05")).toBe("2026-12-05");
  });

  it("reads the film's own creation stamp out of the series description", () => {
    const d = filmStampDate("Electronic film_20261205140242");
    expect(d).toBeTruthy();
    expect(d!.getFullYear()).toBe(2026);
    expect(d!.getMonth()).toBe(11);
    expect(d!.getDate()).toBe(5);
    expect(d!.getHours()).toBe(14);
    expect(d!.getMinutes()).toBe(2);
  });

  it("returns null when the description carries no stamp", () => {
    expect(filmStampDate("Electronic film")).toBeNull();
    expect(filmStampDate(undefined)).toBeNull();
  });
});

describe("findElectronicFilmSeries", () => {
  it("asks for the wildcard description bounded by StudyDate, never an unbounded scan", async () => {
    const calls: Call[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return jsonResponse([seriesRow()]);
    }) as unknown as typeof fetch;

    const out = await findElectronicFilmSeries(BASE, ["20261206", "20261205"], fetchImpl);
    expect(calls).toHaveLength(2);
    expect(out).toHaveLength(2);
    const asked: string[] = [];
    for (const c of calls) {
      expect(c.url).toBe(`${BASE}/tools/find`);
      const body = JSON.parse(String(c.init?.body));
      expect(body.Level).toBe("Series");
      expect(body.Expand).toBe(true);
      expect(body.Query.SeriesDescription).toBe(ORTHANC_FILM_SERIES_MATCH);
      expect(body.Query.StudyDate).toMatch(/^\d{8}$/);
      asked.push(body.Query.StudyDate);
    }
    expect(asked).toEqual(["20261206", "20261205"]);
    expect(JSON.parse(String(calls[0].init?.body)).Query).not.toHaveProperty("Modality");
  });

  it("carries the ids the next hop needs and the stability flag the sweep honours", async () => {
    const fetchImpl = (async () => jsonResponse([
      seriesRow(),
      seriesRow({ ID: "series-2", IsStable: false }),
    ])) as unknown as typeof fetch;
    const out = await findElectronicFilmSeries(BASE, ["20261206"], fetchImpl);
    expect(out.map((s) => [s.orthancSeriesId, s.isStable])).toEqual([["series-1", true], ["series-2", false]]);
    expect(out[0].orthancStudyId).toBe("study-1");
    expect(out[0].modality).toBe("MR");
    expect(out[0].seriesNumber).toBe("8002");
  });

  it("drops rows that are not films and rows with no series UID", async () => {
    const fetchImpl = (async () => jsonResponse([
      seriesRow(),
      seriesRow({ ID: "printjob", MainDicomTags: { SeriesInstanceUID: "1.2.3", SeriesDescription: "DICOM Print Job", Modality: "CR" } }),
      seriesRow({ ID: "nouid", MainDicomTags: { SeriesDescription: "Electronic film_20261206000000" } }),
    ])) as unknown as typeof fetch;
    const out = await findElectronicFilmSeries(BASE, ["20261206"], fetchImpl);
    expect(out.map((s) => s.orthancSeriesId)).toEqual(["series-1"]);
  });

  it("keeps the other days when one find fails", async () => {
    let n = 0;
    const fetchImpl = (async () => {
      n += 1;
      return n === 1 ? new Response("nope", { status: 500 }) : jsonResponse([seriesRow({ ID: `s${n}` })]);
    }) as unknown as typeof fetch;
    const out = await findElectronicFilmSeries(BASE, ["20261206", "20261205", "20261204"], fetchImpl);
    expect(out).toHaveLength(2);
  });

  it("survives a transport failure on a day", async () => {
    const fetchImpl = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    await expect(findElectronicFilmSeries(BASE, ["20261206"], fetchImpl)).resolves.toEqual([]);
  });
});

describe("readFilmStudy", () => {
  it("maps the study tags the artifact row and matcher consume", async () => {
    const fetchImpl = (async () => jsonResponse({
      MainDicomTags: { StudyInstanceUID: "1.2.3.4.5", AccessionNumber: "MRI-1042", StudyDate: "20261205", StudyDescription: "MRI LUMBAR SPINE" },
      PatientMainDicomTags: { PatientID: " 77881 ", PatientName: "do not read me" },
    })) as unknown as typeof fetch;
    const study = await readFilmStudy(BASE, "study-1", fetchImpl);
    expect(study).toEqual({
      studyUid: "1.2.3.4.5",
      accessionNumber: "MRI-1042",
      studyDate: "2026-12-05",
      studyDescription: "MRI LUMBAR SPINE",
      patientId: "77881",
    });
  });

  it("refuses a study with no UID rather than filing an unattachable film", async () => {
    const fetchImpl = (async () => jsonResponse({ MainDicomTags: { AccessionNumber: "X" } })) as unknown as typeof fetch;
    expect(await readFilmStudy(BASE, "study-1", fetchImpl)).toBeNull();
    expect(await readFilmStudy(BASE, "", fetchImpl)).toBeNull();
  });

  it("treats a blank accession as absent", async () => {
    const fetchImpl = (async () => jsonResponse({
      MainDicomTags: { StudyInstanceUID: "1.2.3", AccessionNumber: "   " },
      PatientMainDicomTags: {},
    })) as unknown as typeof fetch;
    expect((await readFilmStudy(BASE, "study-1", fetchImpl))?.accessionNumber).toBeNull();
  });
});

describe("readFilmSheetIds", () => {
  it("orders sheets by InstanceNumber because Orthanc returns store order", async () => {
    const measured = [
      { ID: "i1", MainDicomTags: { InstanceNumber: "1", SOPInstanceUID: "1.2.3.4.5.1" } },
      { ID: "i4", MainDicomTags: { InstanceNumber: "4", SOPInstanceUID: "1.2.3.4.5.4" } },
      { ID: "i3", MainDicomTags: { InstanceNumber: "3", SOPInstanceUID: "1.2.3.4.5.3" } },
      { ID: "i2", MainDicomTags: { InstanceNumber: "2", SOPInstanceUID: "1.2.3.4.5.2" } },
    ];
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      return jsonResponse(measured);
    }) as unknown as typeof fetch;
    expect(await readFilmSheetIds(BASE, "series-1", fetchImpl)).toEqual(["i1", "i2", "i3", "i4"]);
    expect(calls[0]).toBe(`${BASE}/series/series-1/instances?expand=1`);
  });

  it("puts unnumbered instances last instead of dropping them", async () => {
    const fetchImpl = (async () => jsonResponse([
      { ID: "x", MainDicomTags: {} },
      { ID: "y", MainDicomTags: { InstanceNumber: "2" } },
    ])) as unknown as typeof fetch;
    expect(await readFilmSheetIds(BASE, "series-1", fetchImpl)).toEqual(["y", "x"]);
  });

  it("answers empty when the series listing fails", async () => {
    expect(await readFilmSheetIds(BASE, "s", (async () => new Response("", { status: 404 })) as unknown as typeof fetch)).toEqual([]);
  });
});

describe("renderFilmPages", () => {
  async function sheet(width: number, height: number): Promise<Buffer> {
    const sharp = (await import("sharp")).default;
    return sharp({ create: { width, height, channels: 3, background: { r: 90, g: 90, b: 90 } } })
      .grayscale()
      .jpeg({ quality: 90 })
      .toBuffer();
  }

  it("downsamples a film sheet to the configured longest side", async () => {
    const sharp = (await import("sharp")).default;
    const raw = await sheet(2000, 2400);
    const fetchImpl = (async () => new Response(raw, { status: 200, headers: { "content-type": "image/jpeg" } })) as unknown as typeof fetch;
    const pages = await renderFilmPages(BASE, ["i1"], 1600, fetchImpl);
    expect(pages).toHaveLength(1);
    const meta = await sharp(pages[0].jpeg).metadata();
    expect(Math.max(meta.width!, meta.height!)).toBe(1600);
    expect(pages[0].width).toBe(meta.width);
    expect(pages[0].height).toBe(meta.height);
    expect(pages[0].channels).toBe(meta.channels);
  });

  it("never enlarges a small sheet", async () => {
    const sharp = (await import("sharp")).default;
    const raw = await sheet(640, 800);
    const fetchImpl = (async () => new Response(raw, { status: 200, headers: { "content-type": "image/jpeg" } })) as unknown as typeof fetch;
    const [page] = await renderFilmPages(BASE, ["i1"], 1600, fetchImpl);
    const meta = await sharp(page.jpeg).metadata();
    expect(Math.max(meta.width!, meta.height!)).toBe(800);
  });

  it("keeps the sheets it can render when one fails", async () => {
    const raw = await sheet(900, 1200);
    const fetchImpl = (async (url: string) => {
      if (url.includes("bad")) return new Response("gone", { status: 500 });
      return new Response(raw, { status: 200, headers: { "content-type": "image/jpeg" } });
    }) as unknown as typeof fetch;
    const pages = await renderFilmPages(BASE, ["good", "bad", "good2"], 1024, fetchImpl);
    expect(pages).toHaveLength(2);
  });

  it("renders through the Orthanc instance URL with an explicit JPEG type", async () => {
    const raw = await sheet(500, 600);
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      return new Response(raw, { status: 200, headers: { "content-type": "image/jpeg" } });
    }) as unknown as typeof fetch;
    await renderFilmPages(BASE, ["inst%2F1"], 1024, fetchImpl);
    expect(calls[0]).toContain(`${BASE}/instances/inst%252F1/rendered?type=image/jpeg`);
  });

  it("produces a PDF with one page per rendered sheet", async () => {
    const raw = await sheet(1200, 1500);
    const fetchImpl = (async () => new Response(raw, { status: 200, headers: { "content-type": "image/jpeg" } })) as unknown as typeof fetch;
    const pages = await renderFilmPages(BASE, ["a", "b"], 1024, fetchImpl);
    const pdf = buildFilmPdf(pages);
    expect(pdf.subarray(0, 8).toString("latin1")).toBe("%PDF-1.4");
    expect(pdf.toString("latin1")).toContain("/Type /Pages /Count 2");
  });
});
