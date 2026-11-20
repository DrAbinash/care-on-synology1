/**
 * The console's PatientID is a key, not a number — and the proof is that it
 * repeats the film's own day and month.
 *
 * Every string below is copied from a production `radiology_worklist.dicom_patient_id`
 * on an unlinked CR/DX row (10 days to 19 Nov 2026), so a change that stops
 * parsing one of these shapes is visible as a film losing its route to a bill,
 * not as a unit-test edit.
 *
 * Pure: no database, no clock. The month is taken from the film's StudyDate, so
 * nothing here can be influenced by what a bill claims.
 */
import { describe, expect, it } from "vitest";
import {
  CONSOLE_KEY_MIN_DIGITS,
  CONSOLE_KEY_REASON_HEAD,
  consoleKeyNamesBill,
  consoleStudyKeyMatch,
  parseConsoleStudyKey,
} from "./consoleStudyKey";

const NOV_10 = "20261110";

describe("parseConsoleStudyKey", () => {
  it("reads the day, the month and the number out of a plain key", () => {
    expect(parseConsoleStudyKey("10NOV90002", NOV_10)).toEqual({
      day: 10,
      month: "NOV",
      uhidDigits: "90002",
    });
  });

  it("keeps the UHID's first digit inside the number, not inside the month", () => {
    // The regression this file exists for. A generic `([A-Z0-9]{2,4})(\d{3,})`
    // split is greedy, so on every plain row it took `NOV9` as the month and
    // left `0002` as the number — no letter stands for a 9, so `NOV9` is not a
    // month, and the leg returned null for 100% of the population it was written
    // for. Nothing failed; the leg simply never fired.
    expect(parseConsoleStudyKey("10NOV90002", NOV_10)?.uhidDigits).toBe("90002");
    expect(parseConsoleStudyKey("13NOV90004", "20261113")?.uhidDigits).toBe("90004");
    expect(parseConsoleStudyKey("18NOV90005", "20261118")?.uhidDigits).toBe("90005");
  });

  it("accepts the shapes the console really sends", () => {
    // Spaces from the panel's field width, lowercase month, scrambled month.
    expect(parseConsoleStudyKey("19 NOV 90011", "20261119")?.uhidDigits).toBe("90011");
    expect(parseConsoleStudyKey("11nov90006", "20261111")?.uhidDigits).toBe("90006");
    expect(parseConsoleStudyKey("12N0V90007", "20261112")?.uhidDigits).toBe("90007");
    expect(parseConsoleStudyKey("10NOV 90008", NOV_10)?.uhidDigits).toBe("90008");
  });

  it("refuses a key whose day is not the film's day", () => {
    // The day and month are checked against the film alone. A key that names a
    // different day is somebody else's booking string, not this exposure.
    expect(parseConsoleStudyKey("11NOV90002", NOV_10)).toBeNull();
  });

  it("refuses a key whose month is not the film's month", () => {
    expect(parseConsoleStudyKey("10DEC90002", NOV_10)).toBeNull();
    expect(parseConsoleStudyKey("10OCT90002", NOV_10)).toBeNull();
  });

  it("refuses a truncated tail rather than guessing the digits", () => {
    // Measured: `17NOV9011` is a 5-digit UHID cut by the panel's field width, and
    // all ten 4-digit tails resolve to no patient at all. A short tail that
    // happens to spell a real UHID is how a film lands on a stranger's bill.
    expect(CONSOLE_KEY_MIN_DIGITS).toBe(5);
    expect(parseConsoleStudyKey("17NOV9011", "20261117")).toBeNull();
    expect(parseConsoleStudyKey("10NOV00", NOV_10)).toBeNull();
  });

  it("refuses everything that is not a console key", () => {
    for (const raw of [
      "P-90003", // CARE's own UHID, no day or month
      "90003", // a bare number
      "UNKNOWN", // the OCR placeholder
      "", // no PatientID
      "10-NOV-90002-EXTRA", // a key with something glued after it
      "E42561-26-08-27-129", // the ultrasound console's format
    ]) {
      expect(parseConsoleStudyKey(raw, NOV_10), raw).toBeNull();
    }
  });

  it("refuses a film with no usable date, because the month cannot be checked", () => {
    expect(parseConsoleStudyKey("10NOV90002", null)).toBeNull();
    expect(parseConsoleStudyKey("10NOV90002", "")).toBeNull();
    // Without the date the key is an unverifiable string, and an unverified key
    // is exactly the authority this leg must not have.
  });

  it("reads an ISO study date as well as a DICOM one", () => {
    expect(parseConsoleStudyKey("10NOV90002", "2026-11-10")?.uhidDigits).toBe("90002");
  });

  it("handles the months whose letters carry digit twins", () => {
    expect(parseConsoleStudyKey("05SEP90007", "20260905")?.uhidDigits).toBe("90007");
    expect(parseConsoleStudyKey("05S3P90007", "20260905")).toBeNull();
    // 3 is not a twin of P: only O, I and S have panel twins.
    expect(parseConsoleStudyKey("21JAN90009", "20260121")?.uhidDigits).toBe("90009");
    expect(parseConsoleStudyKey("21MAY90009", "20260521")?.uhidDigits).toBe("90009");
  });

  it("cannot be reached by a purely numeric PatientID", () => {
    // Every month needs at least one letter with no digit twin (J, N, V, L, Y…),
    // so a run of digits can never spell a month and a bare number stays a bare
    // number instead of becoming a key.
    expect(parseConsoleStudyKey("10190002", NOV_10)).toBeNull();
  });
});

describe("consoleKeyNamesBill", () => {
  const key = parseConsoleStudyKey("10NOV90002", NOV_10)!;

  it("matches the UHID's digits with the prefix ignored", () => {
    expect(consoleKeyNamesBill(key, "P-90003")).toBe(false);
    expect(consoleKeyNamesBill(key, "P-90002")).toBe(true);
    expect(consoleKeyNamesBill(key, "90002")).toBe(true);
  });

  it("does not zero-strip or pad", () => {
    // `dicomPatientIdPkSafety.test.ts` pins that 0042 is not 42. The same rule
    // applies here: a key that needs a digit added or removed is not this key.
    expect(consoleKeyNamesBill(key, "090002")).toBe(false);
    expect(consoleKeyNamesBill(key, "1234")).toBe(false);
    expect(consoleKeyNamesBill(key, null)).toBe(false);
    expect(consoleKeyNamesBill(null, "P-90002")).toBe(false);
  });
});

describe("consoleStudyKeyMatch", () => {
  it("returns no reason when the bill is not that patient", () => {
    expect(consoleStudyKeyMatch("10NOV90002", NOV_10, "P-99999")).toBeNull();
  });

  it("says which day, month and number it proved", () => {
    const hit = consoleStudyKeyMatch("10NOV90002", NOV_10, "P-90002")!;
    expect(hit.reason.startsWith(CONSOLE_KEY_REASON_HEAD)).toBe(true);
    expect(hit.reason).toContain("NOV 10");
    expect(hit.reason).toContain("90002");
  });

  it("is not the id-key reason string", () => {
    // `classifyMatchLane` and `xrayAutoGreen` both treat "Patient ID / UHID
    // matches exactly" as a key the modality echoed back to us. This leg is not
    // that, and must not be allowed to move a row into the id_keys lane.
    const hit = consoleStudyKeyMatch("10NOV90002", NOV_10, "P-90002")!;
    expect(hit.reason).not.toContain("Patient ID / UHID matches exactly");
    expect(hit.reason).not.toContain("Accession");
  });
});
