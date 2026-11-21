/**
 * Publish readiness for the clinic's public site.
 *
 * `site_pages.status` and `site_settings.is_published` are two independent
 * switches, and `/` is the `home` slug (falling back to whichever published
 * page sorts first). Before this guard an admin could flip the site flag over
 * zero published pages, or over a homepage with nothing switched on, and get a
 * green "Site published" toast while visitors saw a Page-not-found screen or an
 * empty one — his own preview could not show him the difference because it reads
 * drafts. Contact details are warned about rather than blocked, because only the
 * clinic knows its own phone number: a guard that invents one is worse than an
 * empty field.
 *
 * Runs without a database: the decision is pure, and the rest reads source.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  blockerMessage,
  enabledSectionCount,
  evaluatePublish,
  type PublishInput,
} from "./sitePublishGuard";

const here = dirname(fileURLToPath(import.meta.url));

// A Windows working tree is CRLF and the anchors below span lines, so the
// sources are normalised before they are matched.
function readSrc(rel: string): string {
  return readFileSync(join(here, rel), "utf8").replace(/\r\n/g, "\n");
}

const clinic = (f: string) => readSrc(`../../../clinic-site/src/${f}`);
const builderUi = () => readSrc("../../../diagnostic-erp/src/pages/Website.tsx");
const publishRoute = () => readSrc("../routes/website.ts");

const REACHABLE = {
  contactEmail: "contact@care.test",
  contactPhone: "+917000000000",
  whatsappNumber: "917000000000",
  address: "Ranchi, Jharkhand",
};

/** A section as the builder saves it: `enabled` is always typed by a human. */
const LIVE_SECTIONS = '[{"id":"s1","type":"hero","enabled":true,"config":{}}]';

function live(input: Partial<PublishInput> = {}): PublishInput {
  return {
    livePages: 2,
    homepage: { status: "published", sections: LIVE_SECTIONS },
    contact: { ...REACHABLE },
    ...input,
  };
}

const codes = (issues: { code: string }[]) => issues.map((i) => i.code);

describe("what publishing is allowed to claim", () => {
  it("refuses a site that has no page published", () => {
    const decision = evaluatePublish(live({ livePages: 0 }));
    expect(codes(decision.blockers)).toEqual(["no_live_pages"]);
    expect(decision.blockers[0].message).toMatch(/Published switch/i);
  });

  it("refuses a front door that is still a draft", () => {
    const drafted = evaluatePublish(live({ homepage: { status: "draft", sections: LIVE_SECTIONS } }));
    expect(codes(drafted.blockers)).toContain("homepage_not_live");
    expect(drafted.blockers[0].message).toMatch(/still a draft/i);
  });

  it("names a missing homepage differently from a drafted one", () => {
    const missing = evaluatePublish(live({ homepage: null }));
    expect(codes(missing.blockers)).toContain("homepage_not_live");
    expect(missing.blockers[0].message).toMatch(/no Home page/i);
  });

  it("describes the front door the way the router actually behaves", () => {
    // clinic-site does not show a blank page when `home` is unpublished — it
    // serves list[0]. A message claiming "nothing" would be a lie staff stop
    // believing, so the fallback is pinned here rather than assumed.
    expect(clinic("App.tsx")).toMatch(/return list\[0\] \?\? null;/);
    for (const homepage of [null, { status: "draft", sections: LIVE_SECTIONS }]) {
      const [blocker] = evaluatePublish(live({ homepage })).blockers;
      expect(blocker.message).toMatch(/sorts first/);
      expect(blocker.message).not.toMatch(/show nothing|nothing to serve/);
    }
  });

  it("refuses a published homepage whose sections are all switched off", () => {
    const off = evaluatePublish(
      live({ homepage: { status: "published", sections: '[{"type":"hero","enabled":false}]' } }),
    );
    expect(codes(off.blockers)).toEqual(["homepage_blank"]);
  });

  it("treats unparseable or empty section text as no content", () => {
    for (const sections of ["", "[]", "null", "{not json", "not json at all", "13", '"hero"']) {
      const decision = evaluatePublish(live({ homepage: { status: "published", sections } }));
      expect(codes(decision.blockers), JSON.stringify(sections)).toContain("homepage_blank");
    }
  });

  it("publishes a live homepage with one enabled section and says nothing is wrong", () => {
    const decision = evaluatePublish(live());
    expect(decision.blockers).toEqual([]);
    expect(decision.warnings).toEqual([]);
  });

  it("warns about contact gaps but never blocks on them", () => {
    const decision = evaluatePublish(
      live({ contact: { contactEmail: "", contactPhone: "  ", whatsappNumber: "", address: "" } }),
    );
    expect(decision.blockers).toEqual([]);
    expect(codes(decision.warnings)).toEqual(["unreachable", "no_emergency_number", "no_address"]);
  });

  it("only warns about the emergency number when there is no phone", () => {
    const withPhone = evaluatePublish(live({ contact: { ...REACHABLE, address: "" } }));
    expect(codes(withPhone.warnings)).toEqual(["no_address"]);
    const whatsappOnly = evaluatePublish(live({ contact: { ...REACHABLE, contactPhone: "" } }));
    expect(codes(whatsappOnly.warnings)).not.toContain("unreachable");
    expect(codes(whatsappOnly.warnings)).toContain("no_emergency_number");
  });

  it("reads the contact fields the settings row actually has", () => {
    // A warning computed from a renamed column would always fire and mean
    // nothing, so the four names are pinned to the schema.
    const schema = readSrc("../../../../lib/db/src/schema/siteSettings.ts");
    for (const column of ["contactEmail", "contactPhone", "whatsappNumber", "address"]) {
      expect(schema).toMatch(new RegExp(`\\b${column}: text\\(`));
    }
  });
});

describe("section counting", () => {
  it("counts a section as enabled unless it is literally disabled", () => {
    expect(enabledSectionCount('[{"type":"hero"},{"type":"stats","enabled":false}]')).toBe(1);
    expect(enabledSectionCount([{ type: "hero" }, { type: "faq", enabled: true }])).toBe(2);
    expect(enabledSectionCount([{ enabled: false }])).toBe(0);
  });

  it("counts nothing for input the renderer cannot parse", () => {
    for (const sections of [null, undefined, "", "[]", "null", "{not json", "13", '"hero"']) {
      expect(enabledSectionCount(sections), JSON.stringify(sections)).toBe(0);
    }
  });

  it("drops entries that are not objects, the way the renderer does", () => {
    expect(enabledSectionCount('["hero",null,42,{"type":"hero"}]')).toBe(1);
  });

  it("agrees with the public renderer about what counts as content", () => {
    // The renderer's rule is two-stage, and the middle case is the one a naive
    // copy of `.filter((s) => s.enabled)` gets wrong: parseSections() defaults
    // a missing `enabled` to true, so an `enabled`-less section IS drawn and
    // must not block a publish.
    const types = clinic("types.ts");
    expect(types).toMatch(/enabled: s\.enabled !== false,/);
    expect(clinic("App.tsx")).toMatch(/parseSections\(page\.sections\)\.filter\(\(s\) => s\.enabled\)/);
    expect(clinic("sections.tsx")).toMatch(/if \(!section\.enabled\) return null;/);
    expect(enabledSectionCount('[{"type":"hero"}]')).toBe(1);
  });
});

describe("the message a toast can show", () => {
  it("states one blocker plainly", () => {
    expect(blockerMessage([{ code: "no_live_pages", message: "Nothing is published." }])).toBe(
      "Can't publish yet — Nothing is published.",
    );
    expect(blockerMessage([])).toBe("");
  });

  it("keeps every blocker when there is more than one", () => {
    const decision = evaluatePublish(live({ livePages: 0, homepage: null }));
    expect(decision.blockers).toHaveLength(2);
    const joined = blockerMessage(decision.blockers);
    for (const blocker of decision.blockers) {
      expect(joined).toContain(blocker.message);
    }
    expect(joined.startsWith("Can't publish yet — ")).toBe(true);
  });
});

describe("the route asks the guard before it writes", () => {
  const publishBody = () => {
    const route = publishRoute();
    const at = route.indexOf('websiteRouter.post("/publish"');
    expect(at, "the publish route was renamed or removed").toBeGreaterThanOrEqual(0);
    const end = route.indexOf('websiteRouter.post("/unpublish"', at);
    expect(end).toBeGreaterThan(at);
    return route.slice(at, end);
  };

  it("refuses the publish without touching is_published", () => {
    const body = publishBody();
    const guard = body.indexOf("evaluatePublish(");
    const refuse = body.indexOf("status(400)");
    const write = body.indexOf("isPublished: true");
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(refuse).toBeGreaterThan(guard);
    expect(write).toBeGreaterThan(refuse);
    expect(body).toContain("homepage ?? null");
    expect(body.indexOf("sitePagesTable.status")).toBeLessThan(guard);
    // The two reads the guard needs must precede the guard itself, and the
    // refusal must actually stop the handler — a `return` that drifted below the
    // write would refuse the publish AND mark the site published.
    const ret = body.indexOf("return;", refuse);
    expect(ret, "a refused publish fell through into the write").toBeGreaterThan(refuse);
    expect(ret).toBeLessThan(body.indexOf(".update(siteSettingsTable)", refuse));
  });

  it("counts published pages rather than trusting the site flag", () => {
    const body = publishBody();
    expect(body).toMatch(/status: sitePagesTable\.status/);
    expect(body).toMatch(/eq\(sitePagesTable\.status, "published"\)/);
    expect(body).toMatch(/eq\(sitePagesTable\.slug, "home"\)/);
    expect(body).toMatch(/count\(\*\)::int/);
  });

  it("answers the refusal with the lists, not only a sentence", () => {
    const body = publishBody();
    const refusal = body.slice(body.indexOf("status(400)")).match(/^status\(400\)\.json\(\{([\s\S]*?)\}\);/);
    expect(refusal, "publish no longer answers with a structured blocker list").not.toBeNull();
    expect(refusal![1]).toContain("error: blockerMessage(decision.blockers)");
    expect(refusal![1]).toContain("blockers: decision.blockers");
    expect(refusal![1]).toContain("warnings: decision.warnings");
    expect(body).toContain("publishedPages: livePages, warnings: decision.warnings");
  });

  it("logs both outcomes so a refused publish is findable server-side", () => {
    const body = publishBody();
    expect(body).toMatch(/req\.log\.warn\([\s\S]*?"Public site publish refused"/);
    expect(body).toMatch(/req\.log\.info\([\s\S]*?"Public site published"/);
  });
});

describe("the builder shows the guard's answer", () => {
  it("toasts the server's sentence when a publish is refused", () => {
    // api.post rejects with HttpError, whose message is the response's `error`
    // field, so without an onError the button would look dead.
    const src = builderUi();
    const at = src.indexOf("function PublishTab");
    expect(at, "the Publish tab was renamed or removed").toBeGreaterThanOrEqual(0);
    const nextFn = src.indexOf("\nfunction ", at + 1);
    const tab = nextFn === -1 ? src.slice(at) : src.slice(at, nextFn);
    expect(tab).toContain('"/api/website/publish"');
    expect(tab).toMatch(/onError: \(e: Error\) => toast\(\{ title: "Can't publish yet", description: e\.message/);
  });

  it("surfaces warnings on a successful publish", () => {
    const src = builderUi();
    expect(src).toMatch(/const warnings = s\.warnings \?\? \[\];/);
    expect(src).toMatch(/Still worth fixing: \$\{warnings\.map\(\(w\) => w\.message\)\.join\(" "\)\}/);
  });

  it("does not claim a page count the server did not report", () => {
    expect(builderUi()).toMatch(/typeof s\.publishedPages === "number"/);
  });
});
