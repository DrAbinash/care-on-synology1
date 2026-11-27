import { describe, expect, it } from "vitest";
import { HttpError } from "@/lib/fetchApi";
import {
  arrivalLine,
  attachRefusalCode,
  attachUrl,
  candidateBasis,
  candidateLine,
  candidatesUrl,
  canAttachPatientRole,
  flagTexts,
  heldPatientName,
  needsOverrideReason,
  ATTACH_PATIENT_MISMATCH,
  type AttachPatientAnswer,
  type PatientCandidateRow,
} from "./attachPatient";

/**
 * The client half of the attach-a-patient lane, pinned as a decision table.
 *
 * The rules that decide whether an attach may be written are the server's and are
 * pinned in `api-server/src/lib/pacs/patientAttach.test.ts` and by
 * `routes/attachPatient.request.test.ts` over real HTTP. What is pinned here is
 * what the doctor is shown and what leaves the browser — including the way this
 * module could quietly become a hazard: dropping the rows that disagree with the
 * demographics, so the one piece of evidence that argues against a click vanishes.
 */

function row(over: Partial<PatientCandidateRow> = {}): PatientCandidateRow {
  return {
    patientId: 11,
    uhid: "90011",
    name: "Ramaswamy Iyer",
    dateOfBirth: "1968-04-02",
    gender: "male",
    phone: "9000000011",
    nameSimilarity: 1,
    reasons: ["name is the same"],
    flags: [],
    ...over,
  };
}

function answer(over: Partial<AttachPatientAnswer> = {}): AttachPatientAnswer {
  return {
    candidates: [],
    arrival: { patientName: "RAMASWAMY^IYER^", dicomPatientId: null, age: "58 Y", sex: "M" },
    heldPatient: null,
    linkedBillPatient: null,
    ...over,
  };
}

describe("the URLs the dialog asks the server over", () => {
  it("sends the typed query as one encoded parameter and nothing else", () => {
    expect(candidatesUrl(42, "")).toBe("/api/radiology/pacs-worklist/42/patient-candidates");
    expect(candidatesUrl(42, "   ")).toBe("/api/radiology/pacs-worklist/42/patient-candidates");
    expect(candidatesUrl(42, "R. Sundaram")).toBe(
      "/api/radiology/pacs-worklist/42/patient-candidates?q=R.%20Sundaram",
    );
    // A wildcard must not survive as a wildcard in the query string either.
    expect(candidatesUrl(42, "100%_off")).toContain("q=100%25_off");
    expect(attachUrl(42)).toBe("/api/radiology/pacs-worklist/42/attach-patient");
  });
});

describe("what a press sends", () => {
  it("reads the server's machine code off the refusal, not its sentence", () => {
    expect(attachRefusalCode(new HttpError("Nothing was attached: …", 409, { code: ATTACH_PATIENT_MISMATCH })))
      .toBe(ATTACH_PATIENT_MISMATCH);
    // A refusal whose body carries no code must not be treated as the case this
    // dialog can answer with a reason box.
    expect(attachRefusalCode(new HttpError("boom", 409, {}))).toBeNull();
    expect(attachRefusalCode(new HttpError("boom", 409, { code: "" }))).toBeNull();
    expect(attachRefusalCode(new HttpError("boom", 409, null))).toBeNull();
    expect(attachRefusalCode(new Error("plain"))).toBeNull();
    expect(attachRefusalCode("a string")).toBeNull();
  });
});

describe("the evidence printed on each row", () => {
  it("gives every flag the server can send a plain-words sentence", () => {
    expect(flagTexts(["NAME_WEAK", "AGE_MISMATCH", "SEX_MISMATCH", "NAME_NOT_CORROBORATED"]))
      .toEqual([
        "the name on the film is only loosely like this one",
        "the age on the film disagrees",
        "the sex on the film disagrees",
        "nothing in the film's name matches this one",
      ]);
  });

  it("prints an unknown flag instead of hiding it", () => {
    // A server that grows a fifth contradiction must not become invisible because
    // this file is older than it is.
    expect(flagTexts(["UHID_IS_STALE"])).toEqual(["UHID_IS_STALE"]);
  });

  it("splits what agrees from what disagrees, in that order", () => {
    const basis = candidateBasis(row({
      reasons: ["UHID 90011 is the PatientID on the film", "age agrees (58 Y)"],
      flags: ["SEX_MISMATCH"],
    }));
    expect(basis.for).toEqual(["UHID 90011 is the PatientID on the film", "age agrees (58 Y)"]);
    expect(basis.against).toEqual(["the sex on the film disagrees"]);
  });

  it("never drops a candidate for disagreeing with the film", () => {
    // The whole reason `candidateBasis` returns rather than filters: the row that
    // contradicts the demographics is often the right patient, because the
    // modality keyed the age wrong, not the register.
    const contradictory = row({ flags: ["NAME_NOT_CORROBORATED", "AGE_MISMATCH", "SEX_MISMATCH"] });
    const basis = candidateBasis(contradictory);
    expect(basis.against).toHaveLength(3);
    expect(contradictory.patientId).toBe(11);
  });

  it("identifies a candidate by UHID, because two patients can share a name", () => {
    expect(candidateLine(row())).toBe(
      "Ramaswamy Iyer · UHID 90011 · DOB 1968-04-02 · sex male · phone 9000000011",
    );
    expect(candidateLine(row({ uhid: "", dateOfBirth: null, gender: null, phone: null })))
      .toBe("Ramaswamy Iyer · UHID —");
    expect(candidateLine(row({ name: "" }))).toContain("(no name recorded)");
  });
});

describe("when a press needs a written reason", () => {
  it("asks nothing of the un-billed arrival this lane exists for", () => {
    expect(needsOverrideReason(row(), answer())).toBe(false);
  });

  it("asks nothing when the press names the patient the row already holds", () => {
    const held = answer({ heldPatient: { patientId: 11, name: "Ramaswamy Iyer" } });
    expect(needsOverrideReason(row(), held)).toBe(false);
  });

  it("asks when the row names someone else", () => {
    const held = answer({ heldPatient: { patientId: 12, name: "Ramaswamy Iyengar" } });
    expect(needsOverrideReason(row(), held)).toBe(true);
  });

  it("asks when only the billed study names someone else", () => {
    // The leg a row's own `patient_id` is silent about: attaching past it is what
    // produces a STUDY_PATIENT_MISMATCH at finalize.
    const billed = answer({ linkedBillPatient: { patientId: 12, name: "Ramaswamy Iyengar" } });
    expect(needsOverrideReason(row(), billed)).toBe(true);
    expect(needsOverrideReason(row({ patientId: 12 }), billed)).toBe(false);
  });

  it("prefers the row's own patient when both exist", () => {
    const both = answer({
      heldPatient: { patientId: 11, name: "Ramaswamy Iyer" },
      linkedBillPatient: { patientId: 12, name: "Ramaswamy Iyengar" },
    });
    expect(needsOverrideReason(row(), both)).toBe(false);
    expect(heldPatientName(both)).toBe("Ramaswamy Iyer");
  });

  it("names the bill's patient when the row holds none", () => {
    const billed = answer({ linkedBillPatient: { patientId: 12, name: "Ramaswamy Iyengar" } });
    expect(heldPatientName(billed)).toBe("Ramaswamy Iyengar");
    expect(heldPatientName(answer())).toBeNull();
  });
});

describe("the line that says what the film itself claims", () => {
  it("prints the demographics the modality sent, including an unresolvable PatientID", () => {
    expect(arrivalLine({ patientName: "RAMASWAMY^IYER^", dicomPatientId: "90011", age: "58 Y", sex: "M" }))
      .toBe("RAMASWAMY^IYER^ · age 58 Y · sex M · PatientID 90011");
    expect(arrivalLine({ patientName: "RAMASWAMY^IYER^" }))
      .toBe("RAMASWAMY^IYER^ · no PatientID");
  });

  it("says the name is missing rather than printing a blank", () => {
    expect(arrivalLine({ patientName: "   " })).toBe("(no name on the film) · no PatientID");
    expect(arrivalLine(null)).toBeNull();
    expect(arrivalLine(undefined)).toBeNull();
  });
});

describe("who the button is shown to", () => {
  it("matches the server's list, and only decides visibility", () => {
    expect(["doctor", "admin", "super_admin", " Doctor "].map(canAttachPatientRole))
      .toEqual([true, true, true, true]);
    // Registration may open the radiology module; naming the patient a report is
    // signed against is not theirs to do.
    for (const role of ["reception", "technician", "nurse", "patient", "", null, undefined]) {
      expect(canAttachPatientRole(role)).toBe(false);
    }
  });
});
