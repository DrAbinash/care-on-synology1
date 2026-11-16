import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * The request-level suite proves the count is computed correctly. This pins the
 * wiring that suite cannot reach: that My Daily Summary actually asks for it,
 * for the same person the drawer card shows, and prints the number.
 *
 * The defect this guards against is the silent one — a correct endpoint that no
 * page calls, or one that reads the admin route while the card reads the self
 * route, so the two boxes disagree depending on who is logged in.
 */
describe("My Daily Summary lists every drawer close in the filtered range", () => {
  const api = readFileSync(join(__dirname, "day-close.ts"), "utf8");
  const ui = readFileSync(
    join(__dirname, "../../../diagnostic-erp/src/pages/MyDailySummary.tsx"),
    "utf8",
  );

  it("API counts on closure_date over a validated range, on both the self and admin route", () => {
    expect(api).toContain('dayCloseRouter.get("/my-drawer-closes"');
    expect(api).toContain('dayCloseRouter.get("/staff-drawer-closes/:userName"');
    // The count must be a calendar-day count, not "every close ever".
    expect(api).toMatch(/gte\(userDayClosuresTable\.closureDate, from\)/);
    expect(api).toMatch(/lte\(userDayClosuresTable\.closureDate, to\)/);
    // And the admin twin must keep its gate — the self route has no userName
    // parameter, so a missing gate here is the whole leak.
    expect(api).toMatch(/"\/staff-drawer-closes\/:userName", requireOwnerOrAdmin/);
  });

  it("UI calls the route that matches whoever the drawer card is showing", () => {
    expect(ui).toContain("/api/day-close/staff-drawer-closes/");
    expect(ui).toContain("/api/day-close/my-drawer-closes");
    // One scope decision for both boxes: the same drawerStaffName that picks the
    // drawer, and the range the page is filtered to.
    expect(ui).toMatch(/queryKey: \["drawer-close-history", drawerStaffName \?\? "self", from, to]/);
    expect(ui).toContain("DrawerCloseHistoryStrip");
    expect(ui).toContain("Closed {history.count}×");
  });

  it("UI states plainly that the drawer card above shows only the newest close", () => {
    // Without this line the two boxes read as a contradiction: "3 closes" next
    // to a card describing one window.
    expect(ui).toContain("The card above shows only the newest one");
    expect(ui).toContain("follows the date filter above");
  });
});
