import { afterEach, describe, expect, it, vi } from "vitest";
import { hashText, normalizeForHash } from "./types";

/**
 * The clinic LAN serves the ERP over plain HTTP, and WebCrypto's
 * `crypto.subtle` exists only in secure contexts. Before the pure-JS fallback
 * existed, every compose press threw inside `hashText` there and enqueue
 * swallowed it — no POST, no busy state, no visible toast. These tests pin
 * the fallback to the same digests `crypto.subtle` produces and the server's
 * `createHash("sha256")` mirror (`api-server/src/lib/reportComposer/snapshot.ts`)
 * compares against.
 */

async function subtleDigestHex(text: string, truncate: boolean): Promise<string> {
  const data = new TextEncoder().encode(normalizeForHash(text));
  const buf = await crypto.subtle.digest("SHA-256", data);
  const hex = Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return truncate ? hex.slice(0, 32) : hex;
}

/** Runs `hashText` with `crypto.subtle` removed, as on an insecure origin. */
async function hashTextWithoutSubtle(text: string): Promise<string> {
  const fake = {} as Crypto;
  vi.stubGlobal("crypto", fake);
  try {
    return await hashText(text);
  } finally {
    vi.unstubAllGlobals();
  }
}

describe("hashText on an insecure origin (crypto.subtle absent)", () => {
  const nistVectors: Array<[string, string]> = [
    // SHA-256("") — NIST FIPS 180-4
    ["", "e3b0c44298fc1c149afbf4c8996fb924"],
    // SHA-256("abc")
    ["abc", "ba7816bf8f01cfea414140de5dae2223"],
    // SHA-256 of the 56-byte two-block vector, truncated to 32
    [
      "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
      "248d6a61d20638b8e5c026930c3e6039",
    ],
  ];

  for (const [input, expected] of nistVectors) {
    it(`produces the NIST digest for ${JSON.stringify(input.slice(0, 20))}`, async () => {
      expect(await hashTextWithoutSubtle(input)).toBe(expected);
    });
  }

  // 55 is the largest length that fits with padding in one block; 56 spills
  // into an extra length block; 64 is exactly one block; 65 spills again.
  const boundaryLengths = [0, 1, 31, 32, 33, 55, 56, 63, 64, 65, 111, 112, 127, 128, 129, 5000];

  for (const len of boundaryLengths) {
    it(`matches the WebCrypto digest for a ${len}-byte message`, async () => {
      let s = "";
      for (let i = 0; i < len; i++) s += String.fromCharCode(33 + ((i * 7) % 94));
      expect(await hashTextWithoutSubtle(s)).toBe(await subtleDigestHex(s, true));
    });
  }

  it("matches WebCrypto for unicode and CRLF report text", async () => {
    const s =
      "FAZEKAS GRADE 2, SENILE CHANGES\r\n\r\n   Pituitary:   Normal.  Posterior pituitary bright spot on T1W — no change.\r\nमस्तिष्क: कोई तीव्र असामान्यता नहीं।";
    expect(await hashTextWithoutSubtle(s)).toBe(await subtleDigestHex(s, true));
  });

  it("applies the same normalizeForHash before hashing (CRLF, spaces, trim)", async () => {
    const raw = "  Alpha\r\nBeta   Gamma  ";
    const normalized = normalizeForHash(raw);
    expect(await hashTextWithoutSubtle(raw)).toBe(await subtleDigestHex(normalized, true));
    expect(normalized).toBe("Alpha\nBeta Gamma"); // sanity: CRLF→LF, collapse, trim
  });
});

describe("hashText with WebCrypto available (secure contexts)", () => {
  it("still returns the WebCrypto digest, unchanged", async () => {
    expect(await hashText("abc")).toBe("ba7816bf8f01cfea414140de5dae2223");
  });

  it("both paths agree on a realistic findings document", async () => {
    const findings = [
      "Ventricles and cisterns are normal in size and position.",
      "Periventricular confluent white matter hyperintensities — FAZEKAS GRADE 2.",
      "Senile changes: mild generalized cortical atrophy.",
      "No acute infarct, haemorrhage or mass lesion.",
      "Paranasal sinuses clear.",
    ].join("\n");
    expect(await hashText(findings)).toBe(await subtleDigestHex(findings, true));
    expect(await hashText(findings)).toBe(await hashTextWithoutSubtle(findings));
  });
});
