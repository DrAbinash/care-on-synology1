import { describe, it, expect } from "vitest";
import { parseVoiceTranscript } from "./voiceCommandGrammar";
import { evaluateVoiceCommand, shouldAuditVoiceCommand, type VoiceContext } from "./voiceSafetyPolicy";

// Ticket M1.6B2 Phase 5/6 — safety classes + context gates. Voice is only
// ever MORE restrictive than keyboard/mouse: the dispatcher handlers keep
// their own guards underneath these.

const ctx = (over: Partial<VoiceContext> = {}): VoiceContext => ({
  studyId: 7, dirty: false, isLocked: false, lockedByOther: false, lockLost: false,
  canVerify: true, structuredFindings: false, viewerAvailable: true,
  confirmationPolicy: "standard",
  ...over,
});

const evaluate = (phrase: string, c: VoiceContext = ctx()) =>
  evaluateVoiceCommand(parseVoiceTranscript(phrase), c);

describe("safety classes (Phase 6)", () => {
  it("SAFE_IMMEDIATE: focus fields, search, refresh, close panel, viewer ops", () => {
    for (const phrase of ["focus findings", "focus impression", "quick search", "close panel", "refresh queue", "search finding disc", "zoom in", "open study"]) {
      const v = evaluate(phrase);
      expect(v.safetyClass, phrase).toBe("SAFE_IMMEDIATE");
      expect(v.requiresConfirmation, phrase).toBe(false);
    }
  });

  it("M1.6B3 — session-control intents (confirm/sleep/wake) are SAFE_IMMEDIATE and never context-blocked", () => {
    const locked = ctx({ isLocked: true, lockedByOther: true, lockLost: true, canVerify: false });
    for (const phrase of ["confirm", "go to sleep", "wake up"]) {
      const v = evaluate(phrase, locked);
      expect(v.safetyClass, phrase).toBe("SAFE_IMMEDIATE");
      expect(v.blocked, phrase).toBeNull();
    }
  });

  it("REVERSIBLE_EDIT: append text, quick select/remove, modifiers, park/unpark, save, clean next/previous", () => {
    for (const phrase of ["add finding trace effusion", "impression stable", "select finding disc bulge", "remove finding disc bulge", "laterality left", "park study", "unpark", "save draft", "next study", "previous study"]) {
      const v = evaluate(phrase);
      expect(v.safetyClass, phrase).toBe("REVERSIBLE_EDIT");
      expect(v.requiresConfirmation, phrase).toBe(false);
    }
  });

  it("CONFIRM_REQUIRED: replace text, DIRTY next/previous, reload, verify", () => {
    for (const phrase of ["replace findings with normal study", "replace impression with clear"]) {
      expect(evaluate(phrase).safetyClass, phrase).toBe("CONFIRM_REQUIRED");
    }
    expect(evaluate("next study", ctx({ dirty: true })).safetyClass).toBe("CONFIRM_REQUIRED");
    expect(evaluate("previous study", ctx({ dirty: true })).safetyClass).toBe("CONFIRM_REQUIRED");
    expect(evaluate("reload current").safetyClass).toBe("CONFIRM_REQUIRED");
    expect(evaluate("verify report").safetyClass).toBe("CONFIRM_REQUIRED");
    expect(evaluate("verify report").requiresConfirmation).toBe(true);
    // MRI PR 4 — applying a combined template always previews + confirms.
    const combo = evaluate("combine brain and cervical");
    expect(combo.safetyClass).toBe("CONFIRM_REQUIRED");
    expect(combo.requiresConfirmation).toBe(true);
    expect(combo.confirmViaEnterAllowed).toBe(true);
  });

  it("HIGH_RISK: finalize/sign — confirmation required and Enter NEVER confirms", () => {
    for (const phrase of ["finalize", "sign report", "sign off"]) {
      const v = evaluate(phrase);
      expect(v.safetyClass, phrase).toBe("HIGH_RISK");
      expect(v.requiresConfirmation, phrase).toBe(true);
      expect(v.confirmViaEnterAllowed, phrase).toBe(false);
    }
    // CONFIRM_REQUIRED still allows Enter — only HIGH_RISK excludes it.
    expect(evaluate("verify report").confirmViaEnterAllowed).toBe(true);
  });

  it("strict policy also confirms REVERSIBLE_EDIT, never SAFE_IMMEDIATE", () => {
    const strict = ctx({ confirmationPolicy: "strict" });
    expect(evaluate("add finding x", strict).requiresConfirmation).toBe(true);
    expect(evaluate("select finding disc bulge", strict).requiresConfirmation).toBe(true);
    expect(evaluate("focus findings", strict).requiresConfirmation).toBe(false);
  });
});

describe("context gates (Phase 5)", () => {
  it("edits blocked while locked by another user — with the read-only reason", () => {
    const locked = ctx({ isLocked: true, lockedByOther: true });
    for (const phrase of ["add finding x", "select finding disc", "remove finding disc", "laterality left", "save", "replace impression with y", "combine brain and cervical"]) {
      expect(evaluate(phrase, locked).blocked, phrase).toMatch(/locked by another user/i);
    }
    // reading/navigation stays allowed
    expect(evaluate("focus findings", locked).blocked).toBeNull();
    expect(evaluate("next study", locked).blocked).toBeNull();
    expect(evaluate("search finding disc", locked).blocked).toBeNull();
  });

  it("finalized report blocks edits with the finalized reason", () => {
    const done = ctx({ isLocked: true });
    expect(evaluate("add finding x", done).blocked).toMatch(/finalized/i);
    expect(evaluate("finalize", done).blocked).toMatch(/already finalized/i);
  });

  it("voice finalize blocked on foreign lock AND on lost lock", () => {
    expect(evaluate("finalize", ctx({ lockedByOther: true, isLocked: true })).blocked).toMatch(/locked by another user/i);
    expect(evaluate("finalize", ctx({ lockLost: true })).blocked).toMatch(/lock expired/i);
  });

  it("verify blocked without permission (server re-enforces regardless)", () => {
    expect(evaluate("verify report", ctx({ canVerify: false })).blocked).toMatch(/not available/i);
    expect(evaluate("verify report", ctx({ canVerify: true })).blocked).toBeNull();
  });

  it("findings dictation blocked in structured mode; impression/recommendation still fine", () => {
    const structured = ctx({ structuredFindings: true });
    expect(evaluate("add finding x", structured).blocked).toMatch(/structured mode/i);
    expect(evaluate("impression stable", structured).blocked).toBeNull();
    expect(evaluate("add recommendation follow up", structured).blocked).toBeNull();
  });

  // A2 safety matrix — documents Phase-2 `structuredFindings: useStructured` contract.
  it("A2 matrix: structured-on blocks free dictate; quick-select intents still allowed", () => {
    const structured = ctx({ structuredFindings: true });
    expect(evaluate("add finding fatty liver", structured).blocked).toMatch(/structured mode/i);
    expect(evaluate("replace findings with normal", structured).blocked).toMatch(/structured mode/i);
    expect(evaluate("select finding disc bulge", structured).blocked).toBeNull();
    expect(evaluate("remove finding disc bulge", structured).blocked).toBeNull();
    expect(evaluate("search finding disc", structured).blocked).toBeNull();
  });

  it("A2 matrix: structured-off leaves free dictate and quick-select unchanged", () => {
    const off = ctx({ structuredFindings: false });
    expect(evaluate("add finding fatty liver", off).blocked).toBeNull();
    expect(evaluate("select finding disc bulge", off).blocked).toBeNull();
    expect(evaluate("remove finding disc bulge", off).blocked).toBeNull();
  });

  it("V-04 A1: catalog-matching findings append requires confirm; select stays immediate", () => {
    const withCatalog = ctx({
      requiresCatalogConfirm: (text) => /fatty liver/i.test(text),
    });
    expect(evaluate("add finding fatty liver", withCatalog).requiresConfirmation).toBe(true);
    expect(evaluate("add finding fatty liver", withCatalog).safetyClass).toBe("CONFIRM_REQUIRED");
    expect(evaluate("select finding fatty liver", withCatalog).requiresConfirmation).toBe(false);
    expect(evaluate("add finding ethmoid thickening", withCatalog).requiresConfirmation).toBe(false);
  });

  it("viewer ops blocked when the embedded viewer is not mounted; unsupported ops always blocked", () => {
    expect(evaluate("zoom in", ctx({ viewerAvailable: false })).blocked).toMatch(/not open/i);
    expect(evaluate("zoom in", ctx({ viewerAvailable: true })).blocked).toBeNull();
    expect(evaluate("window brain").blocked).toMatch(/does not support/i);
    expect(evaluate("length measurement").blocked).toMatch(/does not support/i);
  });
});

describe("non-CLEAR parses (low-confidence rule)", () => {
  it("ambiguous and unrecognized input with NO resolved reading is blocked outright", () => {
    expect(evaluate("finding pleural effusion").blocked).toMatch(/ambiguous/i);
    expect(evaluate("make me a sandwich").blocked).toMatch(/not recognized/i);
  });

  it("a low-confidence CLEAR match arrives demoted and stays UNBLOCKED but never silent", () => {
    const parse = parseVoiceTranscript("save draft", { providerConfidence: 0.2 });
    expect(parse.confidenceBand).toBe("AMBIGUOUS");
    expect(parse.parseErrors[0]).toMatch(/low speech-engine confidence/i);
    const v = evaluateVoiceCommand(parse, ctx());
    // The parse error tells the radiologist to confirm the reading; there must
    // be a Confirm button to press, and it must state the class honestly.
    expect(v.blocked).toBeNull();
    expect(v.safetyClass).toBe("REVERSIBLE_EDIT");
    expect(v.requiresConfirmation).toBe(true);
    // Neither Enter nor a spoken "confirm" clears a reading the engine was
    // unsure about — only the click on the named command does.
    expect(v.confirmViaEnterAllowed).toBe(false);
  });

  it("a demoted finalize keeps HIGH_RISK: confirmable by click, never by Enter", () => {
    const v = evaluateVoiceCommand(parseVoiceTranscript("finalize", { providerConfidence: 0.1 }), ctx());
    expect(v.blocked).toBeNull();
    expect(v.safetyClass).toBe("HIGH_RISK");
    expect(v.requiresConfirmation).toBe(true);
    expect(v.confirmViaEnterAllowed).toBe(false);
  });

  it("a demoted reading still obeys the context gates that block it", () => {
    const locked = ctx({ isLocked: true, lockedByOther: true });
    const v = evaluateVoiceCommand(parseVoiceTranscript("save draft", { providerConfidence: 0.2 }), locked);
    expect(v.blocked).toMatch(/locked by another user/i);
    expect(v.confirmViaEnterAllowed).toBe(false);
    const structured = ctx({ structuredFindings: true });
    expect(evaluateVoiceCommand(
      parseVoiceTranscript("add finding x", { providerConfidence: 0.2 }), structured,
    ).blocked).toMatch(/structured mode/i);
  });
});

describe("audit scope (Phase 11)", () => {
  it("only finalize and verify voice attempts are audited", () => {
    expect(shouldAuditVoiceCommand(parseVoiceTranscript("finalize").intent)).toBe(true);
    expect(shouldAuditVoiceCommand(parseVoiceTranscript("verify report").intent)).toBe(true);
    expect(shouldAuditVoiceCommand(parseVoiceTranscript("save draft").intent)).toBe(false);
    expect(shouldAuditVoiceCommand(parseVoiceTranscript("add finding x").intent)).toBe(false);
    expect(shouldAuditVoiceCommand(null)).toBe(false);
  });
});
