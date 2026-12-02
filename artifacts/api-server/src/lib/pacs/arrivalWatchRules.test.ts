/**
 * The arrival watch's silence rules, tested without a database.
 *
 * What is worth testing here is the shape of the three failure modes this job
 * could have: crying on every tick because 6,056 never-closed ultrasound rows are
 * technically "scheduled", firing every morning because a console's last film was
 * yesterday evening, or announcing one real outage 400 times and being switched off
 * by an owner who cannot hear it over the noise. None of these is visible in an
 * intake test, because in all of them every study did arrive correctly.
 *
 * The numbers in the fixtures are the ones measured on production for the 14 days
 * to 2026-12-02, which is what makes them adversarial rather than illustrative.
 */
import { describe, expect, it } from "vitest";
import {
  ARRIVAL_WATCH_DEFAULT_GRACE_MINUTES,
  ARRIVAL_WATCH_DEFAULT_MIN_OWED,
  ARRIVAL_WATCH_MAX_GRACE_MINUTES,
  ARRIVAL_WATCH_MAX_OWED_CEILING,
  ARRIVAL_WATCH_MIN_GRACE_MINUTES,
  ARRIVAL_WATCH_MIN_OWED_FLOOR,
  episodeAnchor,
  planArrivalWatch,
  resolveGraceMinutes,
  resolveMinOwed,
  silenceMinutes,
  type ArrivalWatchState,
  type ModalitySignal,
} from "./arrivalWatchRules";

const DAY_START = new Date("2026-12-02T00:00:00+05:30"); // 2026-12-01T18:30:00Z
const NOW = new Date("2026-12-02T09:00:00Z"); // 14:30 IST, 870 min into the scanning day
const GRACE = 45;
const MIN_OWED = 5;

function signal(over: Partial<ModalitySignal> & { modality: string }): ModalitySignal {
  return {
    // The day-wide residue, which is not what fires the alert.
    stuck: MIN_OWED,
    // At the alert floor by default: a test that does not override this proves the
    // silence rule is what fired, not the count of examinations owed since it.
    owedSinceSilence: MIN_OWED,
    // An arrival 10 minutes ago: healthy baseline.
    lastArrivalAt: new Date(NOW.getTime() - 10 * 60_000),
    ...over,
  };
}

function opts(over: Partial<{ graceMinutes: number; minOwed: number; now: Date; dayStart: Date }> = {}) {
  return { graceMinutes: GRACE, minOwed: MIN_OWED, now: NOW, dayStart: DAY_START, ...over };
}

describe("planArrivalWatch", () => {
  it("fires when examinations pile up behind a silence", () => {
    // 2026-12-02, the real event: US silent 133 minutes with 38 booked examinations
    // due inside the gap, then 14 studies landing inside 9 minutes when the link
    // came back.
    const plan = planArrivalWatch(
      [
        signal({
          modality: "US",
          lastArrivalAt: new Date(NOW.getTime() - 133 * 60_000),
          stuck: 45,
          owedSinceSilence: 38,
        }),
      ],
      {},
      opts(),
    );
    expect(plan.fire).toHaveLength(1);
    expect(plan.fire[0]).toMatchObject({ modality: "US", minutes: 133, stuck: 45, owedSinceSilence: 38 });
    expect(plan.recover).toEqual([]);
  });

  it("never fires for a modality with nothing owed, however stale its scheduled rows are", () => {
    // The live trap: 6,056 US rows and 2,633 CR rows sat status='scheduled' with no
    // study UID on 2026-12-02, the oldest from July. A trigger on that population
    // alerts on a hundred rows a day that mean nothing. The silence here runs past
    // the grace window on purpose — with a fresh arrival this fixture would pass
    // even with the owed rule deleted.
    const plan = planArrivalWatch(
      [
        signal({
          modality: "US",
          stuck: 0,
          owedSinceSilence: 0,
          lastArrivalAt: new Date(NOW.getTime() - 30 * 60 * 60_000),
        }),
      ],
      {},
      opts(),
    );
    expect(plan.fire).toEqual([]);
  });

  it("stays quiet on an ordinary afternoon for a slow console", () => {
    // Measured live on the shipping query, 2026-12-02 14:42 IST: X-ray had sent
    // nothing for 111 minutes with 5 examinations overdue on the day — and only 1 of
    // those 5 fell due after the last film. A rule keyed on the day's residue (or on
    // the gap alone: CR had 32 gaps of 45+ minutes in the fortnight to this date, CT
    // 52, DX 27) reports that healthy machine as an outage, which is how this feature
    // would get switched off.
    const plan = planArrivalWatch(
      [
        signal({
          modality: "CR",
          lastArrivalAt: new Date(NOW.getTime() - 111 * 60_000),
          stuck: 5,
          owedSinceSilence: 1,
        }),
      ],
      {},
      opts(),
    );
    expect(plan.fire).toEqual([]);
    expect(plan.recover).toEqual([]);
  });

  it("does not count the overnight closure as silence", () => {
    // A console that last sent at 23:54 has been "silent" for 12 hours by midday on
    // a healthy day. Clipping at the scanning-day start is what keeps the first
    // appointment of the morning from reporting an outage.
    const lateNight = new Date(DAY_START.getTime() - 6 * 60_000);
    expect(silenceMinutes({ modality: "US", stuck: 5, owedSinceSilence: 5, lastArrivalAt: lateNight }, NOW, DAY_START)).toBe(870);
    const plan = planArrivalWatch([signal({ modality: "US", lastArrivalAt: lateNight })], {}, opts());
    expect(plan.fire).toHaveLength(1);
    expect(plan.fire[0].minutes).toBe(870);
  });

  it("stays quiet while studies keep landing, even with a backlog on the books", () => {
    const plan = planArrivalWatch([signal({ modality: "US", stuck: 56 })], {}, opts());
    expect(plan.fire).toEqual([]);
    expect(plan.recover).toEqual([]);
  });

  it("reports one outage once, not on every tick", () => {
    const lastSeen = new Date(NOW.getTime() - 133 * 60_000);
    const first = planArrivalWatch([signal({ modality: "US", lastArrivalAt: lastSeen })], {}, opts());
    expect(first.fire).toHaveLength(1);
    expect(first.fire[0].minutes).toBe(133);
    // Fifteen minutes later the same study is still the newest thing the console
    // has sent: a longer silence, the same episode.
    const later = planArrivalWatch(
      [signal({ modality: "US", lastArrivalAt: lastSeen })],
      first.state,
      opts({ now: new Date(NOW.getTime() + 15 * 60_000) }),
    );
    expect(later.fire).toEqual([]);
    expect(later.recover).toEqual([]);
    expect(later.state.US).toEqual(first.state.US);
  });

  it("recovers exactly once when a study lands after the alert", () => {
    const fired = planArrivalWatch(
      [signal({ modality: "US", lastArrivalAt: new Date(NOW.getTime() - 133 * 60_000) })],
      {},
      opts(),
    );
    const landed = new Date(NOW.getTime() + 60_000);
    const recovered = planArrivalWatch(
      [signal({ modality: "US", lastArrivalAt: landed })],
      fired.state,
      opts({ now: landed }),
    );
    expect(recovered.fire).toEqual([]);
    expect(recovered.recover).toEqual([
      // 133 minutes of silence at the alert + the minute before the new study = the
      // length the owner is told, not the 0 minutes since this tick.
      { modality: "US", minutes: 134, lastArrivalAt: landed, reason: "arrived" },
    ]);
    expect(recovered.state.US).toBeUndefined();

    // A further tick with the same arrival says nothing twice.
    const after = planArrivalWatch([signal({ modality: "US", lastArrivalAt: landed })], recovered.state, opts({ now: landed }));
    expect(after.recover).toEqual([]);
    expect(after.fire).toEqual([]);
  });

  it("says the debt was cleared, not that a film arrived, when only the count fell", () => {
    // An episode can end without the console sending anything: the examinations were
    // done on another machine, or the desk closed the rows. Reporting "sending
    // again" would be a lie the owner acts on.
    const lastSeen = new Date(NOW.getTime() - 133 * 60_000);
    const fired = planArrivalWatch([signal({ modality: "US", lastArrivalAt: lastSeen })], {}, opts());
    const cleared = planArrivalWatch([signal({ modality: "US", lastArrivalAt: lastSeen, stuck: 1, owedSinceSilence: 1 })], fired.state, opts());
    expect(cleared.fire).toEqual([]);
    expect(cleared.recover).toEqual([
      { modality: "US", minutes: null, lastArrivalAt: lastSeen, reason: "cleared" },
    ]);
    expect(cleared.state.US).toBeUndefined();
  });

  it("treats a second outage after the recovery as a new episode", () => {
    const landedAt = new Date("2026-12-02T09:00:00Z");
    const state: ArrivalWatchState = {};
    const first = planArrivalWatch(
      [signal({ modality: "US", lastArrivalAt: new Date(landedAt.getTime() - 133 * 60_000) })],
      state,
      opts({ now: landedAt }),
    );
    const back = new Date(landedAt.getTime() + 2 * 60_000);
    const recovered = planArrivalWatch([signal({ modality: "US", lastArrivalAt: landedAt })], first.state, opts({ now: back }));
    expect(recovered.recover).toHaveLength(1);
    // An hour and a half after that study, nothing new has come: a new episode,
    // anchored on a different arrival, so it is allowed to shout again.
    const again = planArrivalWatch(
      [signal({ modality: "US", lastArrivalAt: landedAt })],
      recovered.state,
      opts({ now: new Date(landedAt.getTime() + 90 * 60_000) }),
    );
    expect(again.fire).toHaveLength(1);
    expect(again.fire[0].anchor).not.toEqual(first.fire[0].anchor);
    expect(again.fire[0].minutes).toBe(90);
  });

  it("carries the attributable count separately from the day's whole debt", () => {
    // Measured on production 2026-12-02 at 14:35 IST, with ultrasound healthy: 45
    // rows on the day were past their slot and had no film anywhere in
    // radiology_worklist — that is what an un-closed booking looks like, not an
    // outage. Only the examinations that fell due after the last arrival belong to
    // the silence being reported, so the plan has to keep the two apart rather than
    // putting the inflated number in front of the owner.
    const plan = planArrivalWatch(
      [
        signal({
          modality: "US",
          lastArrivalAt: new Date(NOW.getTime() - 133 * 60_000),
          stuck: 45,
          owedSinceSilence: 6,
        }),
      ],
      {},
      opts(),
    );
    expect(plan.fire).toHaveLength(1);
    expect(plan.fire[0]).toMatchObject({ stuck: 45, owedSinceSilence: 6, minutes: 133 });
  });

  it("counts a modality that has never sent anything today from the start of the day", () => {
    // 870 minutes into the scanning day, so this is well past any grace window —
    // the first hours of a freshly installed console must not read as healthy.
    const plan = planArrivalWatch([signal({ modality: "MR", lastArrivalAt: null })], {}, opts());
    expect(plan.fire).toHaveLength(1);
    expect(plan.fire[0].minutes).toBe(870);
  });

  it("changes the episode anchor when a new study lands, so the old one can be attributed", () => {
    const a = episodeAnchor({ modality: "US", stuck: 1, owedSinceSilence: 1, lastArrivalAt: new Date("2026-12-02T08:00:00Z") }, DAY_START);
    const b = episodeAnchor({ modality: "US", stuck: 1, owedSinceSilence: 1, lastArrivalAt: new Date("2026-12-02T08:30:00Z") }, DAY_START);
    const never = episodeAnchor({ modality: "US", stuck: 1, owedSinceSilence: 1, lastArrivalAt: null }, DAY_START);
    expect(a).not.toEqual(b);
    expect(never).toBe(`day:${DAY_START.toISOString()}`);
  });

  it("handles every modality independently", () => {
    const silent = (mins: number) => new Date(NOW.getTime() - mins * 60_000);
    const plan = planArrivalWatch(
      [
        // Outage: silent and owed a queue.
        signal({ modality: "US", lastArrivalAt: silent(133), stuck: 45, owedSinceSilence: 38 }),
        // Healthy: a fresh film.
        signal({ modality: "CT", lastArrivalAt: silent(4) }),
        // Ordinary quiet afternoon for a slow console: silent, but barely owed anything.
        signal({ modality: "CR", lastArrivalAt: silent(200), stuck: 3, owedSinceSilence: 3 }),
        // Silent long enough, but the day's list is settled.
        signal({ modality: "MR", lastArrivalAt: silent(200), stuck: 0, owedSinceSilence: 0 }),
      ],
      {},
      opts(),
    );
    expect(plan.fire.map((f) => f.modality)).toEqual(["US"]);
  });

  it("lets the owner raise the floor without a code change", () => {
    // Same signals, stricter setting: only the pile-up still qualifies. Tuning this
    // is a pacs_settings row, not a redeploy.
    const signals = [
      signal({ modality: "US", lastArrivalAt: new Date(NOW.getTime() - 133 * 60_000), stuck: 38, owedSinceSilence: 38 }),
      signal({ modality: "CT", lastArrivalAt: new Date(NOW.getTime() - 133 * 60_000), stuck: 6, owedSinceSilence: 6 }),
    ];
    expect(planArrivalWatch(signals, {}, opts({ minOwed: 5 })).fire.map((f) => f.modality)).toEqual(["US", "CT"]);
    expect(planArrivalWatch(signals, {}, opts({ minOwed: 20 })).fire.map((f) => f.modality)).toEqual(["US"]);
  });
});

describe("resolveMinOwed", () => {
  it("defaults when the setting is absent or nonsense", () => {
    expect(resolveMinOwed("")).toBe(ARRIVAL_WATCH_DEFAULT_MIN_OWED);
    expect(resolveMinOwed(null)).toBe(ARRIVAL_WATCH_DEFAULT_MIN_OWED);
    expect(resolveMinOwed("seven")).toBe(ARRIVAL_WATCH_DEFAULT_MIN_OWED);
    // 0 would fire on an idle modality with nothing owed, so it is not a usable
    // value and falls back rather than silencing the count rule entirely.
    expect(resolveMinOwed("0")).toBe(ARRIVAL_WATCH_DEFAULT_MIN_OWED);
    expect(resolveMinOwed("-3")).toBe(ARRIVAL_WATCH_DEFAULT_MIN_OWED);
  });

  it("takes a usable value and clamps an extreme one", () => {
    expect(resolveMinOwed("1")).toBe(ARRIVAL_WATCH_MIN_OWED_FLOOR);
    expect(resolveMinOwed("2")).toBe(2);
    expect(resolveMinOwed("9999")).toBe(ARRIVAL_WATCH_MAX_OWED_CEILING);
  });
});

describe("resolveGraceMinutes", () => {
  it("defaults when the setting is absent or nonsense", () => {
    expect(resolveGraceMinutes("")).toBe(ARRIVAL_WATCH_DEFAULT_GRACE_MINUTES);
    expect(resolveGraceMinutes(null)).toBe(ARRIVAL_WATCH_DEFAULT_GRACE_MINUTES);
    expect(resolveGraceMinutes("soon")).toBe(ARRIVAL_WATCH_DEFAULT_GRACE_MINUTES);
    expect(resolveGraceMinutes("0")).toBe(ARRIVAL_WATCH_DEFAULT_GRACE_MINUTES);
    expect(resolveGraceMinutes("-5")).toBe(ARRIVAL_WATCH_DEFAULT_GRACE_MINUTES);
  });

  it("takes a usable value and clamps an extreme one", () => {
    expect(resolveGraceMinutes("20")).toBe(20);
    expect(resolveGraceMinutes("1")).toBe(ARRIVAL_WATCH_MIN_GRACE_MINUTES);
    expect(resolveGraceMinutes("99999")).toBe(ARRIVAL_WATCH_MAX_GRACE_MINUTES);
  });
});
