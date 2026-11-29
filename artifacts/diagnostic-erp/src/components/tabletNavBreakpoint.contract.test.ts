/**
 * The shell's navigation must switch at one breakpoint, and it must be Tailwind's
 * `lg` (1024px) — the width where an in-flow sidebar fits.
 *
 * WHY THIS FILE EXISTS. `Layout.tsx` gated the hamburger and the off-canvas drawer
 * on `useIsMobile()` (768px) while the sidebar's own classes returned to the layout
 * at `lg:` (1024px). Between the two — 768…1023px, which is a tablet in portrait and
 * a phone in landscape — neither path rendered: there was no hamburger, and the
 * off-screen sidebar (its `fixed` overridden by a stray `relative` in the same class
 * string) still reserved 208px of the owner's screen as a blank left band.
 *
 * What is pinned here is the wiring that made that possible: the shell reads one
 * predicate, that predicate equals CSS `lg`, no CSS `lg:` variant is left in the
 * shell to disagree with it, and the in-flow sidebar carries no off-canvas
 * positioning of its own.
 *
 * What it CANNOT prove is stated rather than assumed: this package has no render
 * harness (`@testing-library/react` is not installed), so a green run here is not a
 * rendered page. The geometry was measured in a real browser instead — Playwright at
 * 8 widths against a stubbed API, before and after, printed in the PR.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const read = (abs: string) => readFileSync(abs, "utf8").replace(/\r\n/g, "\n");

const LAYOUT = read(join(here, "Layout.tsx"));
const HOOK = read(join(here, "../hooks/use-mobile.tsx"));
const CSS = read(join(here, "../index.css"));

/** Every occurrence, not the first a `toContain` would accept. */
function count(src: string, needle: string): number {
  let n = 0;
  for (let i = src.indexOf(needle); i !== -1; i = src.indexOf(needle, i + 1)) n += 1;
  return n;
}

/** `window.innerWidth < 1024` must be the same line Tailwind draws at `lg`. */
describe("the navigation breakpoint is Tailwind's lg", () => {
  it("defines the shell breakpoint as 1024 and listens one pixel below it", () => {
    expect(count(HOOK, "const DESKTOP_BREAKPOINT = 1024")).toBe(1);
    expect(count(HOOK, "window.innerWidth < DESKTOP_BREAKPOINT")).toBe(1);
    expect(count(HOOK, "(max-width: ${DESKTOP_BREAKPOINT - 1}px)")).toBe(1);
    expect(count(HOOK, "export function useIsBelowLg()")).toBe(1);
  });

  it("has no tailwind override that would move lg away from 1024px", () => {
    // Tailwind v4 ships lg = 64rem. An override in @theme would silently un-sync
    // the JS predicate from the CSS, which is exactly the defect this guards.
    expect(count(CSS, "--breakpoint-lg")).toBe(0);
  });
});

describe("the shell gates on that predicate alone", () => {
  it("no longer reads the 768px hook", () => {
    expect(count(LAYOUT, "isMobile")).toBe(0);
    expect(count(LAYOUT, "useIsBelowLg")).toBe(2); // import + call
  });

  it("keeps no lg: variant in the shell that the JS predicate does not know about", () => {
    expect(LAYOUT).not.toMatch(/\blg:/);
  });

  it("gates the hamburger header, the drawer and the overlay on compactNav", () => {
    const toggle = LAYOUT.indexOf('id="mobile-sidebar-toggle"');
    expect(toggle).toBeGreaterThan(-1);
    const beforeToggle = LAYOUT.slice(Math.max(0, toggle - 700), toggle);
    expect(count(beforeToggle, "{compactNav && (")).toBe(1);
    expect(beforeToggle).toContain("<header");

    // The drawer is the only off-canvas element, and it is rendered only when compact.
    expect(count(LAYOUT, '"-translate-x-full"')).toBe(1);
    const drawer = LAYOUT.indexOf('"-translate-x-full"');
    const beforeDrawer = LAYOUT.slice(Math.max(0, drawer - 700), drawer);
    expect(count(beforeDrawer, "{compactNav && (")).toBe(1);

    // Widening past lg must retire the open drawer, or it stays stuck behind the sidebar.
    expect(count(LAYOUT, "if (!compactNav && sidebarOpen) setSidebarOpen(false);")).toBe(1);
    expect(count(LAYOUT, "}, [compactNav, sidebarOpen]);")).toBe(1);
  });
});

describe("the in-flow sidebar holds its column and paints in it", () => {
  it("is positioned by flow, not by an off-canvas transform", () => {
    const asideStart = LAYOUT.indexOf("!compactNav && (");
    expect(asideStart).toBeGreaterThan(-1);
    const asideTag = LAYOUT.slice(asideStart, LAYOUT.indexOf(">", LAYOUT.indexOf("<aside", asideStart)) + 1);
    expect(count(asideTag, "<aside")).toBe(1);
    // `relative` anchors the gradient glow orbs the sidebar paints absolutely.
    expect(asideTag).toContain('"relative z-30 flex flex-col');
    for (const offCanvas of ["fixed", "absolute", "inset-y-0", "left-0", "translate-x", "lg:static"]) {
      expect(asideTag).not.toContain(offCanvas);
    }
  });
});
