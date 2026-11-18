import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import { MASTER_FORMAT, stampMasterSnapshot, type MasterDataSnapshot } from "@workspace/emergency-billing";
import { buildUsbSeedZip, seedPatientLimit, usbSeedZipFilename } from "./emergencyUsbSeed";

function samplePatient(id: number) {
  return {
    id, patientId: `P-0000${id}`, firstName: "Abc", lastName: "Def", phone: "9000000000",
    gender: "M", dateOfBirth: null, ageValue: 30, ageUnit: "years",
  };
}

async function readmeOf(patients: MasterDataSnapshot["patients"]) {
  const zip = await JSZip.loadAsync(await buildUsbSeedZip({ ...sampleSnap(), patients }));
  return zip.file("README.txt")!.async("string");
}

function sampleSnap() {
  return stampMasterSnapshot({
    syncedAt: "2026-08-14T11:35:00.000Z",
    services: [{ id: 1, code: "MRI-BR", name: "MRI Brain, contrast", category: "MRI", price: 4000, isActive: true }],
    doctors: [{ id: 2, name: 'Dr. "A" Patel', specialization: "Radiology" }],
    patients: [],
    staff: [{
      id: 1, name: "Owner", username: "owner", role: "super_admin",
      pinHash: "hash", maxDiscount: 100, permissions: null,
    }],
    discountReasons: [],
  });
}

describe("USB catalogue seed zip", () => {
  it("names the download with IST calendar date", () => {
    expect(usbSeedZipFilename(new Date("2026-08-14T18:30:00.000Z"))).toBe("CARE_ULTRA_EMERGENCY_SEED_20260815.zip");
  });

  it("contains tests.csv, doctors.csv, master JSON — not a billing CSV", async () => {
    const buf = await buildUsbSeedZip(sampleSnap());
    const zip = await JSZip.loadAsync(buf);
    const names = Object.keys(zip.files).sort();
    expect(names).toEqual([
      "README.txt",
      "seed/",
      "seed/CARE_EMERGENCY_MASTER_V1.json",
      "seed/doctors.csv",
      "seed/tests.csv",
    ].sort());
    const tests = await zip.file("seed/tests.csv")!.async("string");
    expect(tests).toMatch(/^id,code,name,category,price,is_active\n/);
    expect(tests).not.toContain("emergency_transaction_uuid");
    const json = JSON.parse(await zip.file("seed/CARE_EMERGENCY_MASTER_V1.json")!.async("string"));
    expect(json.format).toBe(MASTER_FORMAT);
    expect(json.staff[0].pinHash).toBe("hash");
    const readme = await zip.file("README.txt")!.async("string");
    expect(readme).toMatch(/NOT a bill import/i);
  });
});

describe("seedPatientLimit", () => {
  it("honours patients=0 as a request for no patient cache", () => {
    expect(seedPatientLimit("0")).toBe(0);
    expect(seedPatientLimit("false")).toBe(0);
  });

  it("keeps CARE's default cache when the query is absent or malformed", () => {
    expect(seedPatientLimit(undefined)).toBeUndefined();
    expect(seedPatientLimit("")).toBeUndefined();
    expect(seedPatientLimit("5000")).toBeUndefined();
    expect(seedPatientLimit(["0"])).toBeUndefined();
  });
});

describe("USB seed README", () => {
  it("counts the patients that shipped and only warns about names when they did", async () => {
    const withCache = await readmeOf([samplePatient(1)]);
    expect(withCache).toContain("Patients: 1");
    expect(withCache).toContain("Contains patient names and staff PIN hashes");

    const withoutCache = await readmeOf([]);
    expect(withoutCache).toContain("Patients: 0");
    expect(withoutCache).toContain("No patient cache in this seed");
    expect(withoutCache).not.toContain("Contains patient names");
  });
});
