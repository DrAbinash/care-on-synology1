/**
 * Behaviour pins for the attach-a-patient lane's decision module.
 *
 * The lane exists because `bindRadiologyReportIdentity` refuses to finalize a
 * worklist row with no `patient_id` (409 PATIENT_UNMATCHED) and the only door
 * that could set one — Match Center's link-study — copies the patient off a
 * BILLED study. An arrival that resolved to nobody and was never booked has no
 * bill to copy from, so it stays unfinalizable. Census 25 Nov: 28% of radiology
 * arrivals end there.
 *
 * What these tests hold the module to, in order of how badly a mistake costs:
 *  - a wrong-patient attach is the worst outcome available, so the evidence and
 *    the contradictions travel with every candidate and nothing that disagrees
 *    is filtered out of the list;
 *  - the list is a ranking, never an assignment — no threshold in here may
 *    decide that CARE picked a patient by itself;
 *  - the order must be reproducible, or the top row teaches the radiologist
 *    nothing;
 *  - moving a row that already names a patient needs the same written reason the
 *    link-study door needs, and the case the route used to miss — no patient on
 *    the row, but a linked bill that names one — must not be writable silently
 *    either, because it lands on STUDY_PATIENT_MISMATCH at finalize.
 *
 * Pure module: no db, no express, no clock from the environment. Route wiring is
 * pinned by routes/attachPatient.request.test.ts, which runs over HTTP against a
 * real Postgres.
 */
import { describe, expect, it } from "vitest";
import {
  ATTACH_PATIENT_MISMATCH,
  canAttachPatient,
  evaluateAttachPatientGate,
  ilikePattern,
  nameSearchTokens,
  parseArrivalAge,
  patientAgeYears,
  rankPatientCandidates,
  PATIENT_CANDIDATE_LIMIT,
  NAME_SEARCH_TOKEN_LIMIT,
  type AttachPatientGateDecision,
  type PatientCandidateInput,
} from "./patientAttach";

const TODAY = new Date("2026-11-28T00:00:00Z");

/**
 * The refusal arm, narrowed.
 *
 * `AttachPatientGateDecision` carries `code` and `message` only on the refuse leg,
 * so a test that reads them off the union does not typecheck — and vitest never
 * types, so it would stay green here and go red in CI's static job. Narrowing by
 * throwing (rather than casting) keeps the assertion honest: a gate that stopped
 * refusing fails here with the decision it actually made, not a undefined read.
 */
function refused(out: AttachPatientGateDecision): { code: string; message: string } {
  if (out.decision !== "refuse") throw new Error("expected a refusal, got " + JSON.stringify(out));
  return out;
}

function patient(over: Partial<PatientCandidateInput> = {}): PatientCandidateInput {
  return {
    id: 1,
    uhid: "UH-0001",
    firstName: "Ramaswamy",
    lastName: "Iyer",
    dateOfBirth: "1968-05-14",
    gender: "M",
    phone: "9000000001",
    ageValue: 58,
    ageUnit: "Y",
    ...over,
  };
}

describe("rankPatientCandidates — which patient this film most likely is", () => {
  const arrival = { patientName: "RAMASWAMY IYER", age: "58 Y", sex: "M" };

  it("1. puts the patient whose UHID is the PatientID on the film first, and says why", () => {
    const out = rankPatientCandidates(
      { ...arrival, dicomPatientId: "UH-0002" },
      [
        patient(),
        patient({ id: 2, uhid: "UH-0002", firstName: "Vandana", lastName: "Rao", gender: "F", ageValue: 41, ageUnit: "Y" }),
      ],
      { today: TODAY },
    );
    expect(out[0].uhid).toBe("UH-0002");
    expect(out[0].reasons.join(" |")).toContain("is the PatientID on the film");
    // …and the demographics that disagree are printed, not filtered away.
    expect(out[0].flags.length).toBeGreaterThan(0);
  });

  it("1b. ranks a carried UHID above a full demographic agreement, and keeps both visible", () => {
    // The ordering rule the row above depends on. The intake path calls an exact
    // PatientID→UHID hit MATCHED on its own, so a candidate list that buried it
    // under three agreeing typed fields would rank the film's identity below the
    // scanner's.
    const out = rankPatientCandidates(
      { patientName: "RAMASWAMY IYER", dicomPatientId: "UH-0002", age: "58 Y", sex: "M" },
      [patient(), patient({ id: 2, uhid: "UH-0002", firstName: "Zoraida", lastName: "Quill", gender: "O", ageValue: null, ageUnit: null, dateOfBirth: null })],
      { today: TODAY },
    );
    expect(out[0].uhid).toBe("UH-0002");
    expect(out[1].reasons).toContain("name is the same");
  });

  it("2. calls an identical name the same and a partial one close, in words", () => {
    const exact = rankPatientCandidates(arrival, [patient()], { today: TODAY })[0];
    expect(exact.reasons).toContain("name is the same");
    expect(exact.nameSimilarity).toBeGreaterThanOrEqual(0.92);

    const partial = rankPatientCandidates(
      { patientName: "RAMASWAMY I", age: "58 Y", sex: "M" },
      [patient()],
      { today: TODAY },
    )[0];
    expect(partial.reasons.some((r) => /^name is close \(\d+%\)$/.test(r))).toBe(true);
    expect(partial.nameSimilarity).toBeLessThan(exact.nameSimilarity);
  });

  it("3. still SHOWS a candidate the demographics contradict, with the contradiction on it", () => {
    // The whole point of flags: a filter that hid rows whose age or sex disagreed
    // would hide the one row that is right when the modality typed the wrong age,
    // and the radiologist would never see it.
    const out = rankPatientCandidates(
      { patientName: "RAMASWAMY IYER", age: "8 Y", sex: "F" },
      [patient()],
      { today: TODAY },
    );
    expect(out).toHaveLength(1);
    expect(out[0].flags).toContain("AGE_MISMATCH");
    expect(out[0].flags).toContain("SEX_MISMATCH");
    expect(out[0].score).toBeGreaterThan(0);
  });

  it("4. flags a name nothing corroborates instead of dropping it", () => {
    const weak = rankPatientCandidates(
      { patientName: "ZBLAQQIK QIZZYX", age: null, sex: null },
      [patient()],
      { today: TODAY },
    );
    expect(weak).toHaveLength(1);
    expect(weak[0].flags).toContain("NAME_WEAK");

    // A blank name in the master scores nothing. It still has to appear — with
    // the flag on it — because the register is the thing being searched.
    const blank = rankPatientCandidates(
      { patientName: "ZBLAQQIK QIZZYX", age: null, sex: null },
      [patient({ firstName: "", lastName: "" })],
      { today: TODAY },
    );
    expect(blank).toHaveLength(1);
    expect(blank[0].flags).toContain("NAME_NOT_CORROBORATED");
  });

  it("5. orders two equal rows the same way however the pool arrives", () => {
    const twin = (n: number, uhid: string): PatientCandidateInput =>
      patient({ id: n, uhid, firstName: "Ganesan", lastName: "Trichy", gender: "M", phone: `90000000${n}` });
    const a = rankPatientCandidates(arrival, [twin(11, "UH-B"), twin(10, "UH-A")], { today: TODAY });
    const b = rankPatientCandidates(arrival, [twin(10, "UH-A"), twin(11, "UH-B")], { today: TODAY });
    expect(a.map((r) => r.patientId)).toEqual(b.map((r) => r.patientId));
    // UHID before row id, so the answer is the UHID the clinic typed, not the
    // order Postgres happened to return.
    expect(a[0].uhid).toBe("UH-A");
  });

  it("6. credits the name the radiologist actually searched for", () => {
    const out = rankPatientCandidates(
      { patientName: "SOMETHING ELSE", age: null, sex: null },
      [patient({ firstName: "Vandana", lastName: "Rao" })],
      { today: TODAY, query: "vandana rao" },
    );
    expect(out[0].reasons).toContain("matches the name you searched");
  });

  it("7. caps the list and keeps at least one row", () => {
    const pool = Array.from({ length: 20 }, (_, i) =>
      patient({ id: i + 1, uhid: `UH-${String(i).padStart(3, "0")}`, phone: `9${i}` }),
    );
    expect(rankPatientCandidates(arrival, pool, { today: TODAY })).toHaveLength(PATIENT_CANDIDATE_LIMIT);
    expect(rankPatientCandidates(arrival, pool, { today: TODAY, limit: 3 })).toHaveLength(3);
    expect(rankPatientCandidates(arrival, pool, { today: TODAY, limit: 0 })).toHaveLength(1);
  });

  it("8. agrees on age from months on either side of the comparison", () => {
    const inMonths = rankPatientCandidates(
      { patientName: "RAMASWAMY IYER", age: "700 M", sex: "M" },
      [patient()],
      { today: TODAY },
    )[0];
    expect(inMonths.reasons.some((r) => r.startsWith("age agrees"))).toBe(true);

    const fromDob = rankPatientCandidates(
      { patientName: "RAMASWAMY IYER", age: "58 Y", sex: "M" },
      [patient({ ageValue: null, ageUnit: null, dateOfBirth: "1968-05-14" })],
      { today: new Date("2026-11-28T00:00:00Z") },
    )[0];
    expect(fromDob.reasons.some((r) => r.startsWith("age agrees"))).toBe(true);
  });

  it("9. does not decide anything on its own — the score is shown, never acted on", () => {
    // A carried UHID, the same name, an agreeing age and sex: as close as this
    // module ever gets to certainty. It still returns a candidate for a human to
    // press, and no field on it says the software may attach it.
    const out = rankPatientCandidates(
      { patientName: "RAMASWAMY IYER", dicomPatientId: "UH-0001", age: "58 Y", sex: "M" },
      [patient()],
      { today: TODAY },
    );
    expect(out).toHaveLength(1);
    expect(out[0].score).toBe(90 + 40 + 15 + 10);
    expect(out[0]).not.toHaveProperty("autoAttach");
    expect(out[0]).not.toHaveProperty("selected");
  });
});

describe("parseArrivalAge / patientAgeYears", () => {
  it("reads the forms the modalities actually send", () => {
    expect(parseArrivalAge("58 Y")).toEqual({ years: 58, exact: true });
    expect(parseArrivalAge("58Y")).toEqual({ years: 58, exact: true });
    expect(parseArrivalAge("58")).toEqual({ years: 58, exact: true });
    expect(parseArrivalAge("58 YEARS")).toEqual({ years: 58, exact: true });
    expect(parseArrivalAge("14 M")).toEqual({ years: 1, exact: false });
    expect(parseArrivalAge("14 MON")).toEqual({ years: 1, exact: false });
    expect(parseArrivalAge(null)).toBeNull();
    expect(parseArrivalAge("  ")).toBeNull();
    expect(parseArrivalAge("ADULT")).toBeNull();
  });

  it("prefers the stored age pair and falls back to the date of birth", () => {
    expect(patientAgeYears(patient({ ageValue: 30, ageUnit: "Y" }), TODAY)).toBe(30);
    expect(patientAgeYears(patient({ ageValue: 30, ageUnit: "M" }), TODAY)).toBe(2);
    expect(patientAgeYears(patient({ ageValue: null, ageUnit: null, dateOfBirth: "2000-06-01" }), TODAY)).toBe(26);
    // Birthday still to come this year.
    expect(patientAgeYears(patient({ ageValue: null, ageUnit: null, dateOfBirth: "2000-12-01" }), TODAY)).toBe(25);
    expect(patientAgeYears(patient({ ageValue: null, ageUnit: null, dateOfBirth: "not a date" }), TODAY)).toBeNull();
    expect(patientAgeYears(patient({ ageValue: null, ageUnit: null, dateOfBirth: "" }), TODAY)).toBeNull();
  });
});

describe("nameSearchTokens", () => {
  it("strips DICOM person-name separators and leads with the distinctive token", () => {
    expect(nameSearchTokens("SUNDAR^R^").slice(0, 1)).toEqual(["SUNDAR"]);
    expect(nameSearchTokens("SUNDAR^R^")).toContain("SUNDAR");
  });

  it("drops one-letter tokens, dedupes case-insensitively and caps the list", () => {
    const out = nameSearchTokens("A B^RAMESH KUMAR S, RAMESH", "extra token list beyond the cap");
    expect(out.every((t) => t.length >= 2)).toBe(true);
    expect(out.filter((t) => t.toUpperCase() === "RAMESH")).toHaveLength(1);
    expect(out).toHaveLength(NAME_SEARCH_TOKEN_LIMIT);
  });

  it("answers nothing when there is nothing to search, so the pool query cannot widen to the master", () => {
    expect(nameSearchTokens(null, undefined, "  ", "A B")).toEqual([]);
  });

  it("escapes the wildcards a typed query can carry", () => {
    expect(ilikePattern("100%_off")).toBe("%100\\%\\_off%");
    expect(ilikePattern("  a   b  ")).toBe("%a b%");
    expect(ilikePattern("")).toBe("%");
    expect(ilikePattern("sun", "prefix")).toBe("sun%");
  });
});

describe("evaluateAttachPatientGate — what may be written", () => {
  const chosen = { name: "Ramaswamy Iyer" };

  it("1. attaches an arrival with no patient and no linked bill — the case the lane exists for", () => {
    const out = evaluateAttachPatientGate({
      worklistPatientId: null,
      linkedStudyPatientId: null,
      chosenPatientId: 44,
      candidate: chosen,
    });
    expect(out).toEqual({ decision: "attach", overridden: false });
  });

  it("2. attaches the patient the row already names without asking for a reason", () => {
    expect(
      evaluateAttachPatientGate({ worklistPatientId: 44, chosenPatientId: 44, candidate: chosen }),
    ).toEqual({ decision: "attach", overridden: false });
  });

  it("3. heals a row whose patient only its bill knows about, when the doctor names that same patient", () => {
    expect(
      evaluateAttachPatientGate({
        worklistPatientId: null,
        linkedStudyPatientId: 44,
        chosenPatientId: 44,
        candidate: chosen,
      }),
    ).toEqual({ decision: "attach", overridden: false });
  });

  it("4. refuses to move a row that already names a patient, under its own code", () => {
    const out = refused(
      evaluateAttachPatientGate({
        worklistPatientId: 7,
        chosenPatientId: 44,
        candidate: chosen,
      }),
    );
    expect(out.code).toBe(ATTACH_PATIENT_MISMATCH);
    expect(out.message).toContain("Nothing was attached");
    expect(out.message).toContain("overrideReason");
    // The refusal must not offer to do the thing it is refusing.
    expect(out.message).not.toContain("attached the patient");
  });

  it("5. refuses the linked-bill case too, and says the bill still names someone else", () => {
    // Without this leg the attach writes patient_id = 44 beside a study whose
    // patient is 7, and the doctor's next finalize refuses with
    // STUDY_PATIENT_MISMATCH — a harder stop than the one he pressed through.
    const out = refused(
      evaluateAttachPatientGate({
        worklistPatientId: null,
        linkedStudyPatientId: 7,
        linkedStudyPatientName: "Vandana Rao",
        chosenPatientId: 44,
        candidate: chosen,
      }),
    );
    expect(out.message).toContain("the linked bill records Vandana Rao");
    expect(out.message).toContain("STUDY_PATIENT_MISMATCH");
  });

  it("6. takes a written reason for either correction, and trims it", () => {
    const out = evaluateAttachPatientGate({
      worklistPatientId: 7,
      chosenPatientId: 44,
      candidate: chosen,
      overrideReason: "  Verified against the wristband and the referral letter.  ",
    });
    expect(out).toEqual({
      decision: "attach",
      overridden: true,
      overrideReason: "Verified against the wristband and the referral letter.",
    });
  });

  it("7. does not count whitespace or a single letter as a reason", () => {
    for (const weak of [undefined, null, "", "   ", "x", "ab", 42, { reason: "long enough" }]) {
      const out = evaluateAttachPatientGate({
        worklistPatientId: 7,
        chosenPatientId: 44,
        candidate: chosen,
        overrideReason: weak,
      });
      expect(out.decision, `reason ${JSON.stringify(weak)} is not a reason`).toBe("refuse");
    }
  });
});

describe("canAttachPatient — who presses this", () => {
  it("lets the reporting radiologist and the admin roles, and nobody else", () => {
    expect(canAttachPatient("doctor")).toBe(true);
    expect(canAttachPatient("admin")).toBe(true);
    expect(canAttachPatient("super_admin")).toBe(true);
    expect(canAttachPatient("DOCTOR")).toBe(true);
    expect(canAttachPatient("receptionist")).toBe(false);
    expect(canAttachPatient("technician")).toBe(false);
    expect(canAttachPatient(null)).toBe(false);
    expect(canAttachPatient(undefined)).toBe(false);
  });
});
