/**
 * Whether the public site may honestly be marked published.
 *
 * Publishing here is two switches: a site flag (`site_settings.is_published`)
 * and a per-page draft/published column (`site_pages.status`), and `/` is the
 * `home` slug — falling back to whichever published page sorts first when that
 * row is missing or drafted. Flipping the site flag used to succeed no matter
 * what sat behind it, so staff got a green "Site published" toast while visitors
 * got a Page-not-found screen or somebody else's page as the homepage — the
 * author could not tell, because the builder's own preview reads drafts. This
 * module is the single place that decides what "published" is allowed to claim.
 *
 * It imports nothing so a test can run it without a database or a browser, the
 * same reason `defaultHomeSectionsJson` is pure.
 */

export interface HomepageRow {
  status: string;
  /** The `site_pages.sections` text, or an already-parsed array. */
  sections: unknown;
}

export interface PublishInput {
  /** Count of rows in `site_pages` with status = published. */
  livePages: number;
  /** The `home` row, or null when the site has no homepage at all. */
  homepage: HomepageRow | null;
  contact: {
    contactEmail?: string | null;
    contactPhone?: string | null;
    whatsappNumber?: string | null;
    address?: string | null;
  };
}

export interface PublishIssue {
  code: string;
  message: string;
}

export interface PublishDecision {
  blockers: PublishIssue[];
  warnings: PublishIssue[];
}

function parseArray(raw: string): unknown[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Sections are stored as one JSON array of { id, type, enabled, order, config }.
 * `parseSections()` (clinic-site/src/types.ts:88) defaults a missing `enabled`
 * to true (`s.enabled !== false`) and drops entries that are not objects, and
 * only the normalised result is tested for truthiness (App.tsx:148, and
 * sections.tsx:1007 per section). So a section with no `enabled` key IS drawn,
 * and a counting rule copied straight off that `.filter((s) => s.enabled)`
 * would refuse a homepage the visitor can actually see content on. This mirrors
 * the two-stage normalisation instead; `sitePublishGuard.test.ts` pins both
 * sides against the renderer's own source.
 */
export function enabledSectionCount(sections: unknown): number {
  const list =
    typeof sections === "string" ? parseArray(sections) : Array.isArray(sections) ? sections : [];
  let count = 0;
  for (const section of list) {
    if (
      section &&
      typeof section === "object" &&
      (section as { enabled?: unknown }).enabled !== false
    ) {
      count++;
    }
  }
  return count;
}

const blank = (value: unknown) => !String(value ?? "").trim();

export function evaluatePublish(input: PublishInput): PublishDecision {
  const blockers: PublishIssue[] = [];
  const warnings: PublishIssue[] = [];
  const contact = input.contact ?? {};

  if (!(input.livePages > 0)) {
    blockers.push({
      code: "no_live_pages",
      message:
        "No page is published, so visitors would get the Page-not-found screen. Turn on a page's Published switch in the Pages tab first.",
    });
  }

  // `/` serves the row whose slug is `home`, and clinic-site/src/App.tsx falls
  // back to list[0] when no published `home` exists — so a drafted front door is
  // not a blank site, it is some other page opening as the homepage. Still
  // refused: the admin's claim is about the page he built, and silently serving
  // whichever row sorts first is the same surprise in a different clothes.
  if (!input.homepage || input.homepage.status !== "published") {
    blockers.push({
      code: "homepage_not_live",
      message: input.homepage
        ? "Home is still a draft, so the site would open on whichever published page sorts first rather than on the homepage. Publish the Home page."
        : "This site has no Home page, so the site would open on whichever published page sorts first. Create one from the Pages tab.",
    });
  } else if (enabledSectionCount(input.homepage.sections) === 0) {
    blockers.push({
      code: "homepage_blank",
      message:
        "Home is published but has no sections switched on, so visitors would see only a header and a footer.",
    });
  }

  // Contact details are warnings only: only the clinic knows its own phone
  // number, and a guard that invents one is worse than a blank field.
  if (blank(contact.contactPhone) && blank(contact.whatsappNumber) && blank(contact.contactEmail)) {
    warnings.push({
      code: "unreachable",
      message: "No phone, WhatsApp or email is set, so a visitor cannot contact the clinic from this site at all.",
    });
  }
  if (blank(contact.contactPhone)) {
    warnings.push({
      code: "no_emergency_number",
      message: "Contact Phone is empty, so a visitor in an emergency has no number to dial from this site.",
    });
  }
  if (blank(contact.address)) {
    warnings.push({ code: "no_address", message: "Address is empty, so visitors have no way to find the centre." });
  }

  return { blockers, warnings };
}

/** The sentence a client with no room for a list still shows usefully. */
export function blockerMessage(blockers: PublishIssue[]): string {
  const [first, ...rest] = blockers;
  if (!first) return "";
  return rest.length
    ? `Can't publish yet — ${first.message} Also: ${rest.map((b) => b.message).join(" Also: ")}`
    : `Can't publish yet — ${first.message}`;
}
