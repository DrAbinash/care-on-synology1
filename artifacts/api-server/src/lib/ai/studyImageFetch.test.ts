import { describe, expect, it } from "vitest";
import {
  instancesFromDicomWeb,
  instancesFromOrthancRest,
  resolveOrthancBaseFromSources,
  stripOrthancBase,
} from "./studyImageFetchCore";
import { selectImageAnchors } from "./studyImageSelection";

describe("overnight Orthanc URL resolution", () => {
  it("prefers ORTHANC_INTERNAL_URL (Docker) over public LAN and DB keys", () => {
    expect(resolveOrthancBaseFromSources({
      envInternal: "http://care-orthanc:8042/",
      envPublic: "http://172.16.1.139:8042",
      orthancBaseUrl: "http://localhost:8042",
    })).toBe("http://care-orthanc:8042");
  });

  it("falls back to orthanc_url when orthanc_base_url is empty (seeded key)", () => {
    expect(resolveOrthancBaseFromSources({
      envInternal: "",
      orthancBaseUrl: "",
      orthancUrl: "http://care-orthanc:8042",
      orthancDicomWebUrl: "http://care-orthanc:8042/dicom-web",
    })).toBe("http://care-orthanc:8042");
  });

  it("strips /dicom-web suffix", () => {
    expect(stripOrthancBase("http://pacs.local/dicom-web")).toBe("http://pacs.local");
  });
});

describe("Orthanc REST expanded instances", () => {
  it("maps ParentSeries + SOPInstanceUID into InstanceRef with orthanc id", () => {
    const out = instancesFromOrthancRest({
      instances: [{
        ID: "inst-1",
        ParentSeries: "ser-1",
        MainDicomTags: { SOPInstanceUID: "1.2.3.SOP", InstanceNumber: "12" },
      }],
      seriesById: {
        "ser-1": { ID: "ser-1", MainDicomTags: { SeriesInstanceUID: "1.2.3.SER", Modality: "MR", SeriesNumber: "4" } },
      },
    });
    expect(out).toEqual([{
      seriesUid: "1.2.3.SER",
      sopUid: "1.2.3.SOP",
      modality: "MR",
      seriesNumber: 4,
      instanceNumber: 12,
      numberOfFrames: undefined,
      orthancInstanceId: "inst-1",
    }]);
  });
});

describe("DICOMweb QIDO mapping", () => {
  it("reads standard tag numbers", () => {
    const series = [{
      "0020000E": { Value: ["1.2.SER"] },
      "00080060": { Value: ["MR"] },
      "00200011": { Value: ["1"] },
    }];
    const instances = [{
      "00080018": { Value: ["1.2.SOP"] },
      "00200013": { Value: ["7"] },
    }];
    expect(instancesFromDicomWeb(series, [{ seriesUid: "1.2.SER", instances }])).toEqual([{
      seriesUid: "1.2.SER",
      sopUid: "1.2.SOP",
      modality: "MR",
      seriesNumber: 1,
      instanceNumber: 7,
      numberOfFrames: undefined,
    }]);
  });

  it("carries the series-level (0008,103E) name onto every instance", () => {
    const series = [{
      "0020000E": { Value: ["1.2.FILM"] },
      "00080060": { Value: ["MR"] },
      "00200011": { Value: ["8002"] },
      "0008103E": { Value: ["Electronic film_20261126170018"] },
    }];
    const instances = [
      { "00080018": { Value: ["a"] }, "00200013": { Value: ["1"] } },
      { "00080018": { Value: ["b"] }, "00200013": { Value: ["2"] } },
    ];
    const out = instancesFromDicomWeb(series, [{ seriesUid: "1.2.FILM", instances }]);
    expect(out.map((i) => i.seriesDescription)).toEqual([
      "Electronic film_20261126170018",
      "Electronic film_20261126170018",
    ]);
  });

  it("reads an instance-level description when the series row omits it", () => {
    const out = instancesFromDicomWeb(
      [{ "0020000E": { Value: ["1.2.SER"] }, "00080060": { Value: ["MR"] } }],
      [{ seriesUid: "1.2.SER", instances: [{ "00080018": { Value: ["a"] }, "0008103E": { Value: ["FLAIR-Axial"] } }] }],
    );
    expect(out[0].seriesDescription).toBe("FLAIR-Axial");
  });
});

describe("Orthanc REST series description", () => {
  it("reads SeriesDescription off the series, and keeps it absent when blank", () => {
    const out = instancesFromOrthancRest({
      instances: [
        { ID: "i1", ParentSeries: "s1", MainDicomTags: { SOPInstanceUID: "1.2.SOP" } },
        { ID: "i2", ParentSeries: "s2", MainDicomTags: { SOPInstanceUID: "1.3.SOP" } },
      ],
      seriesById: {
        s1: { ID: "s1", MainDicomTags: { SeriesInstanceUID: "1.2.SER", SeriesDescription: "Electronic film_20261124182926" } },
        s2: { ID: "s2", MainDicomTags: { SeriesInstanceUID: "1.3.SER", SeriesDescription: "  " } },
      },
    });
    expect(out[0].seriesDescription).toBe("Electronic film_20261124182926");
    expect(out[1].seriesDescription).toBeUndefined();
  });
});

describe("name plumbing reaches the film rule", () => {
  it("selects the film sheets off QIDO-shaped metadata", () => {
    const seriesList = [
      { "0020000E": { Value: ["SER-SCOUT"] }, "00080060": { Value: ["MR"] }, "00200011": { Value: ["1"] }, "0008103E": { Value: ["gre scout"] } },
      { "0020000E": { Value: ["SER-FLAIR"] }, "00080060": { Value: ["MR"] }, "00200011": { Value: ["501"] }, "0008103E": { Value: ["FLAIR-Axial"] } },
      { "0020000E": { Value: ["SER-FILM"] }, "00080060": { Value: ["MR"] }, "00200011": { Value: ["8002"] }, "0008103E": { Value: ["Electronic film_20261126170018"] } },
    ];
    const instancesOf = (n: number) =>
      Array.from({ length: n }, (_, k) => ({ "00080018": { Value: [`SOP-${k + 1}`] }, "00200013": { Value: [String(k + 1)] } }));
    const refs = instancesFromDicomWeb(seriesList, [
      { seriesUid: "SER-SCOUT", instances: instancesOf(5) },
      { seriesUid: "SER-FLAIR", instances: instancesOf(20) },
      { seriesUid: "SER-FILM", instances: instancesOf(4) },
    ]);
    const anchors = selectImageAnchors(refs, { modality: "MR", maxImages: 6 });
    expect(anchors.slice(0, 4).every((a) => a.isElectronicFilm && a.seriesUid === "SER-FILM")).toBe(true);
    expect(anchors.some((a) => a.seriesUid === "SER-SCOUT")).toBe(false);
  });
});
