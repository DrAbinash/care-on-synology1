import { describe, expect, test } from "vitest";
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// Three things that all showed up as "the LAN software is down" on 2026-11-16,
// while the NAS, the api container and the database were healthy throughout.
//
// 1. TYPING THE ERP WITHOUT ITS TRAILING SLASH LEFT THE BUILDING.
//    `location = /erp { return 301 /erp/; }` produced
//        Location: http://192.168.1.137/erp/
//    not http://192.168.1.137:8888/erp/. nginx builds an absolute Location
//    from $host plus the port THIS server listens on — :80 inside the
//    container, which is published as :8888 outside. Port 80 on that address
//    is an unrelated site, so the staff got a 404 somewhere else in the house
//    and the ERP looked broken. `absolute_redirect off` keeps the Location a
//    bare path, and the browser resolves it against the origin it already used.
//
// 2. THE BARE LAN ADDRESS IS THE MARKETING SITE, NOT THE ERP.
//    192.168.1.137:8888/ serves clinic-site, which then renders its own
//    "Page not found" shell for staff who expected billing. The signpost map
//    redirects exactly one request shape — private-IP Host and path "/" — to
//    /erp/. Everything else, including the internet-facing site on its
//    hostname, is untouched.
//
// 3. A DEAD WAN LINK MEANT A BLANK WHITE ERP PAGE.
//    index.html loaded fonts.googleapis.com/css2 as a render-blocking
//    stylesheet. The app shell, JS, CSS and API all came from the NAS, but
//    first paint waited on a font CSS whose DNS could not resolve. The service
//    worker cannot cover this: sw.js skips cross-origin precaching, so a
//    remote font is the one asset an offline ERP can never serve from cache.
//    Inter is now self-hosted, and the rupee sign is why there are two files:
//    U+20B9 falls in latin-ext (U+20A0-20AB), not in latin.

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, "..", "..", "..", "..");
const conf = readFileSync(join(REPO, "docker", "nginx.conf"), "utf8");

const ER = join(REPO, "artifacts", "diagnostic-erp");
const erpHtml = readFileSync(join(ER, "index.html"), "utf8");
const erpCss = readFileSync(join(ER, "src", "index.css"), "utf8");

/**
 * The config documents the bugs it fixes, so an absence assertion must run
 * against directives only — otherwise it matches its own explanation.
 */
const directives = conf
  .split("\n")
  .filter((l) => !l.trimStart().startsWith("#"))
  .join("\n");

/** The map body for a given output variable, comments already stripped. */
function mapBody(varName: string): string {
  const re = new RegExp(`map [^\\n]*\\${varName} \\{`, "m");
  const at = directives.search(re);
  expect(at, `expected a map producing ${varName}`).toBeGreaterThan(-1);
  const m = directives.match(re)![0];
  let depth = 0;
  for (let i = at + m.length; i < directives.length; i += 1) {
    if (directives[i] === "{") depth += 1;
    else if (directives[i] === "}") {
      if (depth === 0) return directives.slice(at, i + 1);
      depth -= 1;
    }
  }
  throw new Error(`unterminated map for ${varName}`);
}

describe("redirects keep the port the staff typed", () => {
  test("absolute_redirect off is set at server level", () => {
    expect(directives).toMatch(/^\s*absolute_redirect\s+off;/m);
    const serverStart = directives.indexOf("server {");
    const at = directives.search(/^\s*absolute_redirect\s+off;/m);
    expect(serverStart, "server block must exist").toBeGreaterThan(-1);
    expect(at, "absolute_redirect must appear after `server {`").toBeGreaterThan(serverStart);
  });

  test("no redirect in the file hands out an absolute http:// URL", () => {
    // A single `return 30x http://…` would drop :8888 again, and it reads
    // correctly in a diff — this is the whole bug in one character pair.
    const returns = [...directives.matchAll(/return\s+3\d\d\s+("?https?:\/\/[^"\s;]+)/g)];
    expect(returns.map((m) => m[1])).toEqual([]);
  });

  test("/erp still redirects to /erp/ — that is what must now stay on :8888", () => {
    const at = directives.indexOf("location = /erp {");
    expect(at, "the bare /erp location must still exist").toBeGreaterThan(-1);
    const block = directives.slice(at, directives.indexOf("}", at));
    expect(block).toMatch(/return\s+301\s+\/erp\/;/);
  });
});

describe("the bare LAN address signposts to the ERP", () => {
  const body = mapBody("$care_lan_signpost");

  // Rather than grep the pattern for shapes we hope are in it, run the real
  // regex nginx would run over the same "$host$uri" nginx would build. $host
  // is lowercase and never carries the port, so ":8888" is not in the key.
  const entries = [...body.matchAll(/"(~\^[^"]*)"\s+(\d+);/g)];
  expect(entries.length, "exactly one signpost pattern").toBe(1);
  const signposted = (host: string, uri: string): boolean => {
    const re = new RegExp(entries[0][1].slice(1));
    return re.test(`${host}${uri}`);
  };

  test("the map is at http level (a map inside server{} is [emerg])", () => {
    expect(directives.indexOf("map \"$host$uri\" $care_lan_signpost {")).toBeLessThan(
      directives.indexOf("server {"),
    );
  });

  test("default is 0, so nothing is redirected unless the pattern says so", () => {
    expect(body).toMatch(/^\s*default\s+0;/m);
  });

  test.each([
    ["192.168.1.137", "/"],
    ["192.168.1.250", "/"],
    ["172.16.1.140", "/"],
    ["172.16.1.122", "/"],
    ["10.0.0.5", "/"],
    ["100.64.5.6", "/"],
    ["100.127.9.9", "/"],
  ])("a bare private address %s%s is sent to the ERP", (host, uri) => {
    expect(signposted(host, uri)).toBe(true);
  });

  test.each([
    // The web container's HEALTHCHECK polls /nginx-health. If this pattern ever
    // loosened from the exact root to a prefix, that check would start getting
    // a 302 and care-web would go unhealthy on a config edit that looks harmless.
    ["192.168.1.137", "/nginx-health"],
    ["192.168.1.137", "/health"],
    ["192.168.1.137", "/erp/"],
    ["192.168.1.137", "/api/whoami"],
    ["192.168.1.137", "/uploads/logo.png"],
    // Hostnames are never signposted: the DSM/Cloudflare proxy forwards
    // Host: caredeoghar.com, and internet visitors must still get the public
    // marketing site at "/".
    ["caredeoghar.com", "/"],
    ["www.caredeoghar.com", "/"],
    // Not an RFC1918/CGNAT shape at all.
    ["localhost", "/"],
    ["192.168.1.1370", "/"],
    ["100.63.9.9", "/"],
    ["100.128.0.1", "/"],
    ["172.17.0.1", "/"],
    ["8.8.8.8", "/"],
    // And never for a path that is not the root.
    ["192.168.1.137", ""],
    ["192.168.1.137", "/erp"],
  ])("%s%s is left exactly as it was", (host, uri) => {
    expect(signposted(host, uri)).toBe(false);
  });

  test("the redirect is a 302, not a cached 301", () => {
    // A 301 here would be remembered per-origin by the browser and could not
    // be undone by a config change without clearing every staff PC's cache.
    const at = directives.indexOf("if ($care_lan_signpost) {");
    expect(at, "the server-level signpost if must exist").toBeGreaterThan(-1);
    const block = directives.slice(at, directives.indexOf("}", at));
    expect(block).toMatch(/return\s+302\s+\/erp\/;/);
    expect(block).not.toMatch(/301/);
  });

  test("the if sits inside server{}, where it is evaluated", () => {
    const serverStart = directives.indexOf("server {");
    const at = directives.indexOf("if ($care_lan_signpost) {");
    expect(at).toBeGreaterThan(serverStart);
  });

  test("no other signpost-shaped redirect was added", () => {
    // Exactly one server-level `if` in the file; the /api/ one is nested in a
    // location and is checked by nginxLegacyLedgerResetBlock.test.ts.
    expect([...directives.matchAll(/^\s{4}if \(\$care_lan_signpost\) \{/gm)].length).toBe(1);
  });
});

describe("the ERP loads with no internet", () => {
  test("diagnostic-erp/index.html references no remote host at all", () => {
    // Any scheme-ful link in the shell is a render-blocking dependency the
    // service worker will not precache (sw.js skips cross-origin requests).
    const urls = [...erpHtml.matchAll(/https?:\/\/[^\s"']+/g)].map((m) => m[0]);
    expect(urls, `unexpected remote references: ${urls.join(", ")}`).toEqual([]);
  });

  test("the font-CDN hostnames appear nowhere, so the operator grep returns zero", () => {
    // The pre-flight check is
    //   grep -rc 'googleapis\|gstatic' artifacts/diagnostic-erp/index.html
    //     artifacts/diagnostic-erp/src/index.css dist/public/
    // — whole files, comments included — so the explanation must not spell out
    // the thing it forbids. Same reason nginxUpstreamResolution.test.ts refuses
    // to let a comment contain the literal upstream it retired.
    for (const [name, text] of [["index.html", erpHtml], ["src/index.css", erpCss]] as const) {
      expect(text, `${name} names the font CDN even in a comment`).not.toMatch(/googleapis|gstatic/);
    }
  });

  test("the font files Google was serving are in the repo", () => {
    for (const file of ["inter-latin-var.woff2", "inter-latin-ext-var.woff2"]) {
      const p = join(ER, "src", "fonts", "inter", file);
      const buf = readFileSync(p);
      // wOF2 = the woff2 signature. A 404 HTML page saved as .woff2 is the
      // usual way this goes wrong, and it typechecks and builds fine until
      // the browser silently falls back to another font.
      expect(buf.subarray(0, 4).toString("latin1"), `${file} must be a woff2`).toBe("wOF2");
      expect(statSync(p).size, `${file} is too small to be a real subset`).toBeGreaterThan(10_000);
    }
  });

  test("index.css declares both subsets as the variable font", () => {
    const faces = [...erpCss.matchAll(/@font-face\s*\{[^}]*\}/g)].map((m) => m[0]);
    const inter = faces.filter((f) => /font-family:\s*'Inter'/.test(f));
    expect(inter.length, "one @font-face per subset").toBe(2);
    for (const face of inter) {
      // 400 700 is the variable axis range. A single weight here means the
      // file Google served was the static 400 instance, and every 500/600/700
      // heading in the app gets faux-bolded instead.
      expect(face).toMatch(/font-weight:\s*400 700;/);
      expect(face, "never block first paint for a font we now ship ourselves").toMatch(/font-display:\s*swap;/);
      expect(face).toMatch(/format\('woff2'\)/);
    }
  });

  test("the rupee sign is covered", () => {
    // U+20B9 sits in latin-ext's U+20A0-20AB, not in latin. This is the whole
    // reason two files ship instead of one: trim the latin-ext @font-face and
    // every ₹ in the billing screens changes font without any build error.
    const ranges = [...erpCss.matchAll(/unicode-range:([^;]*);/g)].map((m) => m[1]);
    const coversRupee = ranges.some((r) => /U\+20A0-20AB/.test(r));
    expect(coversRupee, "no unicode-range covers U+20B9 (₹)").toBe(true);
  });

  test("the fonts are imported with relative paths so vite hashes them", () => {
    // A hand-copied file under public/ would be served with
    // `Cache-Control: public, immutable` by the /erp/ asset regex and a
    // replaced font would never reach a browser that already cached it.
    const urls = [...erpCss.matchAll(/src:\s*url\('([^']+)'\)/g)].map((m) => m[1]);
    expect(urls.length).toBe(2);
    for (const url of urls) {
      expect(url, "must resolve from src/ so vite content-hashes it").toMatch(/^\.\/fonts\/inter\/.*\.woff2$/);
    }
  });
});

describe("nothing else moved", () => {
  test("the proxied route count is still five", () => {
    // nginxUpstreamResolution.test.ts pins this; repeating the cheap form
    // here because adding a `proxy_pass` to the signpost would be a silent
    // way to re-freeze the api upstream at boot.
    expect([...directives.matchAll(/^\s*proxy_pass\s+(\S+?);/gm)].length).toBe(5);
  });

  test("/nginx-health is still served by nginx with a 200", () => {
    const idx = directives.indexOf("location = /nginx-health");
    const next = directives.indexOf("location ", idx + 1);
    const block = directives.slice(idx, next === -1 ? undefined : next);
    expect(block).toContain("return 200");
  });
});
