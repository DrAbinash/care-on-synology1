import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parse } from "yaml";

// nginx must reach the api without asking Docker's embedded DNS for a name.
//
// On 2026-11-22 at 08:39:52 IST the ERP answered 502 on every /api/* for 27
// minutes while the api container was healthy the whole time: it served
// 200 {"status":"ok"} on its own address in 2.3 ms, and /api/health/schema in
// 8.7 ms, so its Postgres and Redis were connected too. dockerd had been
// restarted by DSM's watchdog and wedged in `activating` (state D, 53 flat
// threads, 30 s of CPU in 29 minutes), and Docker's embedded DNS — 127.0.0.11
// — is served BY dockerd. nginx resolved the name at request time through
// that resolver, so every proxied location 502'd while /nginx-health kept
// returning 200: `docker ps` reported care-web healthy for the whole outage.
//
// Two things have to hold for that class of outage to be impossible:
//
//   1. nginx must not depend on a resolver at all. A literal upstream name is
//      resolved by the system resolver (getaddrinfo) ONCE, at config load, and
//      glibc and musl both read /etc/hosts before they ever ask a DNS server.
//      So the name is answered from the file the container was handed.
//
//   2. The address in that file must be the address the api container
//      actually has. docker-compose.override.yml pins it, and the two must
//      not drift apart.
//
// The form that must not come back is the variable upstream
// (`set $api_upstream "api:8080"` plus `resolver 127.0.0.11`): it defers
// resolution to request time and puts the embedded DNS back on the request
// path, which is the failure these files exist to remove.

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, "..", "..", "..", "..");
const conf = readFileSync(join(REPO, "docker", "nginx.conf"), "utf8");

/**
 * The config documents the bug it fixes, so absence assertions must run
 * against directives only — otherwise they match the explanation.
 */
const directives = conf
  .split("\n")
  .filter((l) => !l.trimStart().startsWith("#"))
  .join("\n");

/** Every proxy_pass target in the file, in order. */
function proxyPassTargets(): string[] {
  return [...directives.matchAll(/^\s*proxy_pass\s+(\S+?);/gm)].map(
    (m) => m[1],
  );
}

/**
 * The body of one location block, by its literal `location …` prefix, with
 * comments stripped so assertions cannot match the explanation written above
 * the very directive they forbid.
 */
function locationBlock(header: string): string {
  const at = directives.indexOf(`location ${header} {`);
  expect(at, `expected a \`${header}\` location`).toBeGreaterThan(-1);
  let depth = 0;
  for (
    let i = at + `location ${header} {`.length;
    i < directives.length;
    i += 1
  ) {
    if (directives[i] === "{") depth += 1;
    else if (directives[i] === "}") {
      if (depth === 0) return directives.slice(at, i + 1);
      depth -= 1;
    }
  }
  throw new Error(`unterminated location block: ${header}`);
}

describe("the api upstream is resolved from /etc/hosts, never from a resolver", () => {
  test("no resolver is configured — a resolver puts the embedded DNS back on the request path", () => {
    // The operator's gate is a plain grep over the file, comments included:
    //   grep -cE '^[[:space:]]*(resolver|resolver_timeout)[[:space:]]' docker/nginx.conf
    // It must print 0. 127.0.0.11 is docker's embedded DNS: it exists only
    // while dockerd is serving, which is exactly what failed.
    expect(conf).not.toMatch(/^\s*resolver\s/m);
    expect(conf).not.toMatch(/^\s*resolver_timeout\s/m);
    expect(directives).not.toMatch(/^\s*resolver\b/m);
  });

  test("the upstream is not a variable — that would defer resolution to request time", () => {
    // `set $api_upstream "api:8080"` with a resolver made nginx re-resolve
    // every 10 s and follow the address. That is the right behaviour for a
    // name whose address docker chooses, and the wrong behaviour for one
    // docker no longer chooses: it puts a resolver on the request path.
    expect(directives).not.toMatch(/\$api_upstream/);
    expect(directives).not.toMatch(/^\s*set\s+\$/m);
  });

  test("the upstream is named, so /etc/hosts can answer it", () => {
    // A literal upstream name is resolved by getaddrinfo at config load.
    // glibc reads /etc/hosts before DNS (nsswitch: files dns) and musl has no
    // nsswitch at all and always reads the file first, so the address comes
    // from the container's own hosts file and no DNS query is made.
    expect(directives).toMatch(/proxy_pass\s+http:\/\/api:8080;/);
  });

  test("all five proxied locations name the same upstream", () => {
    // Four original routes plus the guarded key-image prefix. Any further
    // proxied location is a deliberate change to this assertion, not an
    // accident inside one of the blocks above.
    const targets = proxyPassTargets();
    expect(targets.length, "expected the five proxied locations").toBe(5);
    for (const target of targets) {
      expect(target, `proxy_pass ${target} must name the api upstream`).toBe(
        "http://api:8080",
      );
    }
  });
});

describe("request-forwarding behaviour is unchanged", () => {
  test("no proxy_pass appends $request_uri — it would ignore rewrites", () => {
    for (const target of proxyPassTargets()) {
      expect(
        target,
        "$request_uri silently proxies the pre-rewrite URI",
      ).not.toContain("$request_uri");
    }
  });

  test("no proxy_pass carries a URI part — it would drop the query string", () => {
    // An explicit URI part is passed as-is and $args is not appended:
    // /health?probe=1 would reach the API as /health.
    for (const target of proxyPassTargets()) {
      expect(target, `proxy_pass ${target} must be bare`).toMatch(
        /^http:\/\/api:8080$/,
      );
    }
  });

  test("the five proxied locations are still the expected ones", () => {
    // Guards against the change accidentally adding or removing a proxied
    // route while the assertions above still pass.
    for (const loc of [
      "location /api/",
      "location ^~ /uploads/radiology-key-images/",
      "location ^~ /uploads/",
      "location ^~ /super-admin-portal/",
      "location = /health",
    ]) {
      expect(directives).toContain(loc);
    }
  });

  test("/nginx-health is still answered by nginx itself, never proxied", () => {
    // The web container's HEALTHCHECK hits this. It must stay independent of
    // the api container — and note it stays 200 during an upstream outage,
    // which is why this bug was invisible to `docker ps`.
    const idx = directives.indexOf("location = /nginx-health");
    expect(idx).toBeGreaterThan(-1);
    // Bound the slice at the NEXT location, or a fixed window would spill into
    // the `location = /health` block that follows and read its proxy_pass.
    const next = directives.indexOf("location ", idx + 1);
    const block = directives.slice(idx, next === -1 ? undefined : next);
    expect(block).toContain("return 200");
    expect(block).not.toContain("proxy_pass");
  });

  test("the X-Forwarded-Proto map and per-location headers are untouched", () => {
    // rpFromReq() builds WebAuthn's expectedOrigin from this header; the map
    // exists so a fronting TLS terminator's "https" is not overwritten.
    expect(directives).toMatch(
      /map \$http_x_forwarded_proto \$forwarded_proto/,
    );
    const forwarded = [
      ...directives.matchAll(
        /proxy_set_header\s+X-Forwarded-Proto\s+\$forwarded_proto;/g,
      ),
    ];
    expect(
      forwarded.length,
      "every proxied location must forward the mapped scheme",
    ).toBe(5);
  });
});

/**
 * The caching posture of the guarded patient-image prefix.
 *
 * `^~ /uploads/` says `expires 30d` + `Cache-Control: public, immutable`,
 * which is right for gallery photos and logos and wrong for radiology key
 * images: those bytes are patient content, served only with a per-file grant
 * or a session holding /radiology
 * (artifacts/api-server/src/lib/radiologyKeyImageStatic.ts), and the api
 * already answers them with `Cache-Control: private, max-age=300`.
 *
 * The failure mode this pins is silent and nginx-specific. `add_header`
 * APPENDS rather than replaces, so a `public, immutable` surviving on this
 * prefix would not override the upstream header — the client would get both,
 * and a shared cache is entitled to satisfy the `public` half. Separately, a
 * location that declares even one `add_header` of its own loses every
 * server-level header (X-Frame-Options, CSP frame-ancestors, nosniff, HSTS),
 * which is why adding a caching directive here would quietly strip the
 * security headers too. So the correct shape is a block that says nothing
 * about caching at all and lets the api's own answer through.
 */
describe("patient key images are never published to shared caches", () => {
  const guarded = locationBlock("^~ /uploads/radiology-key-images/");
  const publicUploads = locationBlock("^~ /uploads/");

  test("the guarded prefix is a location of its own, more specific than /uploads/", () => {
    // `^~` is load-bearing, and this was measured on nginx:alpine rather than
    // reasoned about. Drop it to a plain prefix location and the server-level
    // image regex (`~* \.(…|jpg|…)$`) wins over the prefix match instead: the
    // request never reaches the api's admission middleware at all, and nginx
    // serves the file straight out of the public site root with
    // `public, immutable` for 30 days — an unauthenticated public fallback,
    // strictly worse than the cache header this block exists to remove.
    expect(guarded).toContain("location ^~ /uploads/radiology-key-images/ {");
  });

  test("the guarded location declares no caching directive of any kind", () => {
    // Each of these would either override or duplicate the api's own
    // `Cache-Control: private, max-age=300`, and `add_header` additionally
    // drops every server-level security header for this location.
    for (const directive of [
      "expires",
      "add_header",
      "proxy_cache",
      "proxy_hide_header",
    ]) {
      expect(
        [...guarded.matchAll(new RegExp(`^\\s*${directive}\\s`, "gm"))].length,
        `${directive} in the key-image block would override or duplicate the api's Cache-Control`,
      ).toBe(0);
    }
    expect(guarded).not.toMatch(/Cache-Control/i);
    expect(guarded).not.toMatch(/\bpublic\b/);
    expect(guarded).not.toMatch(/immutable/);
  });

  test("the guarded location is not the public-caching block", () => {
    // Two independent failure modes: deleting the exception, and pasting the
    // /uploads/ caching lines into it.
    expect(publicUploads).toMatch(/^\s*expires\s+30d;/m);
    expect(publicUploads).toMatch(
      /add_header\s+Cache-Control\s+"public, immutable";/,
    );
    expect(guarded).not.toContain("public, immutable");
  });
});

/**
 * The address nginx is told to use and the address the api container is given
 * must be the same address, or the ERP proxies to nothing.
 *
 * This is the half that makes the /etc/hosts resolution above mean anything:
 * nginx reads `api` from the web container's hosts file, and that file is
 * written from the same compose override that pins the api's address.
 */
describe("the address compose pins is the address nginx resolves", () => {
  const overridePath = join(REPO, "docker-compose.override.yml");
  const override = parse(readFileSync(overridePath, "utf8")) as {
    services: Record<
      string,
      {
        networks?: { default?: { ipv4_address?: string } };
        extra_hosts?: string[];
      }
    >;
    networks: { default: { ipam: { config: { subnet: string }[] } } };
  };
  const compose = parse(
    readFileSync(join(REPO, "docker-compose.yml"), "utf8"),
  ) as {
    services: Record<string, { environment?: Record<string, string> }>;
  };

  /** The address compose pins for one service. */
  function pinnedIp(service: string): string {
    const ip = override.services[service]?.networks?.default?.ipv4_address;
    expect(
      ip,
      `${service} must have a pinned address in the override`,
    ).toBeTruthy();
    return ip as string;
  }

  /** The hosts-file entry one service is given for a peer. */
  function extraHost(service: string, peer: string): string | undefined {
    const entry = override.services[service]?.extra_hosts?.find((h) =>
      h.startsWith(`${peer}:`),
    );
    expect(
      entry,
      `${service} must be given a hosts entry for ${peer}`,
    ).toBeTruthy();
    return (entry as string).split(":")[1];
  }

  test("the override file is the one compose merges in automatically", () => {
    // `docker compose` auto-loads docker-compose.override.yml from the project
    // directory, and only from there. deploy.sh invokes compose with no -f, so
    // this file is applied on every deploy — but only under this exact name.
    expect(overridePath.endsWith(join("docker-compose.override.yml"))).toBe(
      true,
    );
  });

  test("the web container's hosts entry for the api is the api's pinned address", () => {
    expect(extraHost("web", "api")).toBe(pinnedIp("api"));
  });

  test("the api's hosts entries for Postgres and Redis are their pinned addresses", () => {
    // The api reaches both by name — DATABASE_URL says @db and REDIS_URL says
    // redis://redis — so those names have to resolve from the hosts file too,
    // or a dead embedded DNS costs the api its database and its cache.
    expect(extraHost("api", "db")).toBe(pinnedIp("db"));
    expect(extraHost("api", "redis")).toBe(pinnedIp("redis"));
  });

  test("the names the api's URLs use are the names the override maps", () => {
    const env = compose.services.api?.environment ?? {};
    expect(
      env.DATABASE_URL,
      "the api must still reach Postgres by name",
    ).toContain("@db:");
    expect(env.REDIS_URL, "the api must still reach Redis by name").toContain(
      "redis://redis:",
    );
    expect(Object.keys(override.services)).toContain("db");
    expect(Object.keys(override.services)).toContain("redis");
  });

  test("the one-shot helpers that reach Postgres by name get a hosts entry too", () => {
    // db-patch-v2, schema-verify and migrate all run `psql` against db by
    // name. A deploy runs them while the daemon is up, but pinning them costs
    // nothing and keeps a wedged daemon from failing a migration.
    for (const helper of ["db-patch-v2", "schema-verify", "migrate"]) {
      expect(
        extraHost(helper, "db"),
        `${helper} must be given a hosts entry for db`,
      ).toBe(pinnedIp("db"));
    }
  });

  test("the subnet is the one the live network already carries", () => {
    // care-erp-github_default measured 2026-11-22: 192.168.112.0/20, gateway
    // 192.168.112.1. Declaring the same subnet makes compose reuse the running
    // network; a different one makes it rebuild the network and every
    // container on it.
    expect(override.networks.default.ipam.config[0].subnet).toBe(
      "192.168.112.0/20",
    );
  });

  test("every pinned address sits inside the declared subnet and none collide", () => {
    const subnet = override.networks.default.ipam.config[0].subnet;
    const [base, bits] = subnet.split("/");
    const baseOctets = base.split(".").map(Number);
    const mask = bits === "20" ? 0xf0 : 0xff;
    const inSubnet = (ip: string) => {
      const octets = ip.split(".").map(Number);
      expect(octets).toHaveLength(4);
      expect(octets[0]).toBe(baseOctets[0]);
      expect(octets[1]).toBe(baseOctets[1]);
      expect(octets[2] & mask).toBe(baseOctets[2] & mask);
      return ip;
    };
    const addresses = ["db", "redis", "api", "web"].map((s) =>
      inSubnet(pinnedIp(s)),
    );
    expect(new Set(addresses).size, "two services share one address").toBe(
      addresses.length,
    );
  });
});
