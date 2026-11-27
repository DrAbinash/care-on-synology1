import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseVoiceSettings, parseVoiceUserPrefs, mergeVoiceSettings, resolveProviderChoice,
  createVoiceProvider, engineBadge, providerUnavailableHint,
  VOICE_SETTING_DEFAULTS, VOICE_USER_PREF_DEFAULTS,
  type VoiceProviderKind,
} from "./voiceTranscription";

// Ticket M1.6B2 Phase 3 + M1.6B3 — the pure provider-selection, settings and
// per-user merge rules. (The capture paths hit browser APIs and the real
// transcription routes — covered by the real-browser verification.)

describe("resolveProviderChoice — the ticket's preference order", () => {
  const env = (over: Partial<{ localAvailable: boolean; serverAvailable: boolean; webSpeechSupported: boolean; injectedPresent: boolean }> = {}) => ({
    localAvailable: false, serverAvailable: false, webSpeechSupported: false, injectedPresent: false, ...over,
  });

  it("auto: clinic engines only — a browser that COULD transcribe is not one the clinic configured", () => {
    expect(resolveProviderChoice("auto", env({ localAvailable: true, serverAvailable: true, webSpeechSupported: true }))).toBe("local");
    expect(resolveProviderChoice("auto", env({ serverAvailable: true, webSpeechSupported: true }))).toBe("server");
    // Web Speech ships the audio to the browser vendor. Auto refuses it, so the
    // clinic learns no engine exists instead of dictating into a third-party cloud.
    expect(resolveProviderChoice("auto", env({ webSpeechSupported: true }))).toBeNull();
    expect(resolveProviderChoice("auto", env())).toBeNull();
  });

  it("explicit provider settings are honored — honestly null when unavailable", () => {
    expect(resolveProviderChoice("local", env({ localAvailable: true }))).toBe("local");
    expect(resolveProviderChoice("local", env({ serverAvailable: true, webSpeechSupported: true }))).toBeNull();
    expect(resolveProviderChoice("server", env({ serverAvailable: true }))).toBe("server");
    expect(resolveProviderChoice("server", env({ webSpeechSupported: true }))).toBeNull();
    expect(resolveProviderChoice("browser", env({ webSpeechSupported: true }))).toBe("webspeech");
    expect(resolveProviderChoice("browser", env({ localAvailable: true }))).toBeNull();
    // Opting in explicitly still wins over a configured clinic engine — that is
    // the whole point of making it a choice rather than a fallback.
    expect(resolveProviderChoice("browser", env({ localAvailable: true, serverAvailable: true, webSpeechSupported: true }))).toBe("webspeech");
  });

  it("an injected test queue overrides everything (harness-only global)", () => {
    expect(resolveProviderChoice("auto", env({ injectedPresent: true }))).toBe("injected");
    expect(resolveProviderChoice("local", env({ localAvailable: true, injectedPresent: true }))).toBe("injected");
  });
});

describe("engineBadge — what the workspace pill states about the live engine", () => {
  const kinds: VoiceProviderKind[] = ["local", "server", "webspeech", "injected"];

  it("flags exactly the engines whose audio leaves the clinic", () => {
    expect(engineBadge("local").cloud).toBe(false);
    expect(engineBadge("injected").cloud).toBe(false);
    expect(engineBadge("server").cloud).toBe(true);
    expect(engineBadge("webspeech").cloud).toBe(true);
  });

  it("keeps the label short enough for the header row and states where audio goes", () => {
    for (const kind of kinds) {
      const badge = engineBadge(kind);
      expect(badge.short.length).toBeGreaterThan(0);
      expect(badge.short.length).toBeLessThanOrEqual(16);
      expect(badge.privacy.length).toBeGreaterThan(20);
    }
    expect(engineBadge("server").privacy).toMatch("leaves the clinic");
    expect(engineBadge("webspeech").privacy).toMatch("leaves the clinic");
    expect(engineBadge("local").privacy).toMatch("clinic network");
  });

  it("says so honestly when there is no engine at all", () => {
    const none = engineBadge(null);
    expect(none.short).toBe("No STT");
    expect(none.cloud).toBe(false);
    expect(none.privacy).toMatch("No speech engine");
  });
});

describe("providerUnavailableHint — the refusal names the switch that decides it", () => {
  it("each setting points at its own remedy", () => {
    expect(providerUnavailableHint("auto")).toMatch("Transcription provider");
    expect(providerUnavailableHint("auto")).toMatch("Browser (Web Speech API)");
    expect(providerUnavailableHint("local")).toMatch("local STT server");
    expect(providerUnavailableHint("server")).toMatch("AI-provider key");
    expect(providerUnavailableHint("browser")).toMatch("Chrome or Edge");
  });
});

describe("voice engine surface — the settings copy cannot promise what the resolver does", () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const read = (rel: string) => readFileSync(resolve(root, rel), "utf8");

  it("the Auto option no longer advertises the browser it refuses to use", () => {
    const settings = read("src/pages/RadiologySettingsCenter.tsx");
    expect(settings).toMatch('<option value="auto">Auto (local → server, clinic engines only)</option>');
    expect(settings).not.toMatch(/Auto \(local → server → browser\)/);
    expect(settings).toMatch("Auto never uses the browser");
    // The privacy fact and the refusal are both printed where the choice is made.
    expect(settings).toMatch("engineBadge(effectiveProvider).privacy");
    expect(settings).toMatch("providerUnavailableHint(voice.provider)");
  });

  it("the engine pill renders in every layout, not only the standalone bar", () => {
    const bar = read("src/components/radiology/VoiceCommandBar.tsx");
    // The workspace's only render site passes `embedded`, so the old `!embedded`
    // guard on this chip meant the engine was never named while voice was in use.
    expect(bar).not.toMatch("voice-provider");
    expect(bar).not.toMatch(/!embedded\s*&&\s*\(/);
    expect(bar).toMatch('data-testid="voice-engine"');
    expect(bar).toMatch("engineBadge(voice.providerKind)");
  });
});

describe("parseVoiceSettings — pacs_settings rows → typed settings", () => {
  it("defaults when nothing is stored", () => {
    expect(parseVoiceSettings(undefined)).toEqual(VOICE_SETTING_DEFAULTS);
    expect(parseVoiceSettings([])).toEqual(VOICE_SETTING_DEFAULTS);
  });

  it("parses stored rows and rejects junk values back to defaults", () => {
    const rows = [
      { key: "voice_enabled", value: "false" },
      { key: "voice_provider", value: "local" },
      { key: "voice_language", value: "en-US" },
      { key: "voice_ptt_key", value: "off" },
      { key: "voice_auto_punctuation", value: "false" },
      { key: "voice_default_mode", value: "dictation" },
      { key: "voice_confirmation_policy", value: "strict" },
      { key: "voice_input_device", value: "mic-42" },
      { key: "voice_segment_seconds", value: "5" },
    ];
    expect(parseVoiceSettings(rows)).toEqual({
      enabled: false, provider: "local", language: "en-US", pttKey: "off",
      autoPunctuation: false, defaultMode: "dictation", confirmationPolicy: "strict",
      inputDeviceId: "mic-42", segmentSeconds: 5,
    });
    expect(parseVoiceSettings([
      { key: "voice_provider", value: "skynet" },
      { key: "voice_default_mode", value: "??" },
      { key: "voice_confirmation_policy", value: "" },
      { key: "voice_ptt_key", value: "F13" },
      { key: "voice_segment_seconds", value: "999" },   // out of range → off
    ])).toEqual({ ...VOICE_SETTING_DEFAULTS, segmentSeconds: 0 });
    expect(parseVoiceSettings([{ key: "voice_segment_seconds", value: "1" }]).segmentSeconds).toBe(0); // <2s → off
  });

  it("segmented capture is ON unless the clinic turns it off", () => {
    // The audit held the mic and watched a report field that never moved: with
    // the row absent the old default was 0, which means one upload on release,
    // so nothing appears while speaking and the microphone reads as broken.
    expect(VOICE_SETTING_DEFAULTS.segmentSeconds).toBe(3);
    expect(parseVoiceSettings([]).segmentSeconds).toBe(3);
    expect(parseVoiceSettings([{ key: "voice_segment_seconds", value: "" }]).segmentSeconds).toBe(3);
    // A stored "0" is a deliberate opt-out, not an absence.
    expect(parseVoiceSettings([{ key: "voice_segment_seconds", value: "0" }]).segmentSeconds).toBe(0);
    expect(parseVoiceSettings([{ key: "voice_segment_seconds", value: "8" }]).segmentSeconds).toBe(8);
    // What that changes for the operator: hands-free is only offered by a
    // provider that can stream, so the default is what makes the button live.
    expect(createVoiceProvider("server").supportsContinuous(parseVoiceSettings([]))).toBe(true);
    expect(createVoiceProvider("server").supportsContinuous(
      { ...VOICE_SETTING_DEFAULTS, segmentSeconds: 0 })).toBe(false);
  });
});

describe("M1.6B3 — per-radiologist overrides merge (tighten-only)", () => {
  const clinic = { ...VOICE_SETTING_DEFAULTS, enabled: true, confirmationPolicy: "standard" as const };

  it("parseVoiceUserPrefs tolerates junk and missing fields", () => {
    expect(parseVoiceUserPrefs(null)).toEqual(VOICE_USER_PREF_DEFAULTS);
    expect(parseVoiceUserPrefs({ enabledOverride: "on-always", pttKey: 7 })).toEqual(VOICE_USER_PREF_DEFAULTS);
    expect(parseVoiceUserPrefs({ enabledOverride: "off", language: "hi-IN" }))
      .toEqual({ ...VOICE_USER_PREF_DEFAULTS, enabledOverride: "off", language: "hi-IN" });
  });

  it("inherit everywhere → clinic settings unchanged", () => {
    expect(mergeVoiceSettings(clinic, VOICE_USER_PREF_DEFAULTS)).toEqual(clinic);
    expect(mergeVoiceSettings(clinic, null)).toEqual(clinic);
  });

  it("enabled can only be turned OFF by the user, never on", () => {
    expect(mergeVoiceSettings(clinic, { ...VOICE_USER_PREF_DEFAULTS, enabledOverride: "off" }).enabled).toBe(false);
    const clinicOff = { ...clinic, enabled: false };
    // there is no user value that re-enables a clinic-disabled voice layer
    expect(mergeVoiceSettings(clinicOff, VOICE_USER_PREF_DEFAULTS).enabled).toBe(false);
    expect(mergeVoiceSettings(clinicOff, { ...VOICE_USER_PREF_DEFAULTS, enabledOverride: "inherit" }).enabled).toBe(false);
  });

  it("confirmation policy can only get stricter", () => {
    expect(mergeVoiceSettings(clinic, { ...VOICE_USER_PREF_DEFAULTS, confirmationPolicy: "strict" }).confirmationPolicy).toBe("strict");
    const strictClinic = { ...clinic, confirmationPolicy: "strict" as const };
    // user "inherit" cannot weaken a strict clinic
    expect(mergeVoiceSettings(strictClinic, VOICE_USER_PREF_DEFAULTS).confirmationPolicy).toBe("strict");
  });

  it("personal ergonomics override; provider/segments stay clinic-owned", () => {
    const merged = mergeVoiceSettings(
      { ...clinic, pttKey: "Space", defaultMode: "command", language: "en-IN", autoPunctuation: true, segmentSeconds: 5, provider: "server" },
      { ...VOICE_USER_PREF_DEFAULTS, pttKey: "off", defaultMode: "dictation", language: "hi-IN", autoPunctuation: "off", inputDevice: "mic-9" },
    );
    expect(merged.pttKey).toBe("off");
    expect(merged.defaultMode).toBe("dictation");
    expect(merged.language).toBe("hi-IN");
    expect(merged.autoPunctuation).toBe(false);
    expect(merged.inputDeviceId).toBe("mic-9");
    // clinic-owned knobs pass through untouched — no per-user override exists
    expect(merged.provider).toBe("server");
    expect(merged.segmentSeconds).toBe(5);
  });
});
