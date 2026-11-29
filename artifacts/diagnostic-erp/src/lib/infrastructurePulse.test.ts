import { describe, it, expect } from "vitest";
import { buildInfrastructurePulse, toneFromStatuses } from "./infrastructurePulse";

describe("infrastructurePulse", () => {
  it("maps FAIL to red tone", () => {
    expect(toneFromStatuses(["PASS", "FAIL"])).toBe("red");
  });

  it("maps WARNING to amber", () => {
    expect(toneFromStatuses(["PASS", "WARNING"])).toBe("amber");
  });

  it("maps all SKIPPED to grey", () => {
    expect(toneFromStatuses(["SKIPPED", "SKIPPED"])).toBe("grey");
  });

  it("builds pills from check ids with separate CARE ERP / CARE DB", () => {
    const pills = buildInfrastructurePulse([
      { id: "app.responding", status: "PASS", message: "API up" },
      { id: "db.connect", status: "PASS", message: "DB ok" },
      { id: "orthanc.reachable", status: "FAIL", message: "Orthanc down" },
      { id: "ai.ollama", status: "SKIPPED", message: "not configured" },
      { id: "integ.icici_orange", status: "PASS", message: "ICICI configured" },
    ]);
    const erp = pills.find((p) => p.key === "care_erp");
    const db = pills.find((p) => p.key === "care_db");
    const orthanc = pills.find((p) => p.key === "orthanc");
    const ollama = pills.find((p) => p.key === "ollama");
    const icici = pills.find((p) => p.key === "icici");
    expect(erp?.tone).toBe("green");
    expect(erp?.label).toBe("CARE ERP");
    expect(db?.tone).toBe("green");
    expect(db?.label).toBe("CARE DB");
    expect(orthanc?.tone).toBe("red");
    expect(orthanc?.shouldBlink).toBe(true);
    expect(ollama?.tone).toBe("grey");
    // Healthy Orange Pay product uses semantic GREEN — not orange branding.
    expect(icici?.tone).toBe("green");
    expect(icici).not.toHaveProperty("accent");
  });

  // The Oct 2026 outage looked exactly like this: Orthanc answered /system
  // perfectly while 352 studies never reached the ERP. Reachability alone
  // could not have shown it.
  it("Orthanc reachable but not delivering → the Orthanc pill goes red", () => {
    const pills = buildInfrastructurePulse([
      { id: "orthanc.reachable", status: "PASS", message: "Orthanc reachable, version 1.13" },
      { id: "orthanc.sync_divergence", status: "FAIL", message: "352 Orthanc studies never reached the ERP worklist" },
    ]);
    const orthanc = pills.find((p) => p.key === "orthanc");
    expect(orthanc?.tone).toBe("red");
    expect(orthanc?.shouldBlink).toBe(true);
    expect(orthanc?.message).toContain("never reached the ERP");
  });

  it("a stale last-sync age does NOT recolour the pill — a closed clinic looks the same", () => {
    const pills = buildInfrastructurePulse([
      { id: "orthanc.reachable", status: "PASS", message: "Orthanc reachable" },
      { id: "orthanc.sync_divergence", status: "PASS", message: "all 4 Orthanc studies due are in the ERP worklist" },
      { id: "orthanc.sync_fresh", status: "WARNING", message: "no Orthanc delivery for 2 days" },
    ]);
    expect(pills.find((p) => p.key === "orthanc")?.tone).toBe("green");
  });

  // Every daemon-restart incident on record happened overnight, and the guard
  // that fixes them is armed by a hand-added /etc/crontab line that DSM's Task
  // Scheduler deletes without notice. The light has to be the tick record.
  it("Auto-Recovery pill: armed green, inactive amber, not-installed grey, gone red", () => {
    const pill = (status: "PASS" | "WARNING" | "FAIL" | "SKIPPED" | "UNKNOWN") =>
      buildInfrastructurePulse([
        { id: "ops.recovery_guard", status, message: "last tick 2 min ago" },
      ]).find((p) => p.key === "recovery_guard");

    expect(pill("PASS")?.tone).toBe("green");
    expect(pill("WARNING")?.tone).toBe("amber");
    expect(pill("UNKNOWN")?.tone).toBe("amber");
    expect(pill("SKIPPED")?.tone).toBe("grey");
    const dead = pill("FAIL");
    expect(dead?.tone).toBe("red");
    expect(dead?.shouldBlink).toBe(true);
    expect(dead?.detailsHref).toBe("/radiology/operational-health");
  });

  it("Auto-Recovery sits in the DR group of the ribbon, next to Backup Verify", () => {
    const keys = buildInfrastructurePulse([]).map((p) => p.key);
    expect(keys.indexOf("backup_verify")).toBeLessThan(keys.indexOf("recovery_guard"));
    expect(keys.indexOf("recovery_guard")).toBeLessThan(keys.indexOf("ollama"));
  });

  // "Did the daemon do something bad last night?" was answerable only by reading
  // /var/run/docker.pid mtimes over SSH, at ~09:00, after the desk had already
  // lost the morning. The pill has to be on the page the owner opens first.
  it("Docker Daemon pill: answering green, incident amber, unreprobed grey, dark red", () => {
    const pill = (status: "PASS" | "WARNING" | "FAIL" | "SKIPPED" | "UNKNOWN") =>
      buildInfrastructurePulse([
        { id: "ops.docker_daemon", status, message: "dockerd has been up 30 h" },
      ]).find((p) => p.key === "docker_daemon");

    expect(pill("PASS")?.tone).toBe("green");
    expect(pill("WARNING")?.tone).toBe("amber");
    expect(pill("UNKNOWN")?.tone).toBe("amber");
    expect(pill("SKIPPED")?.tone).toBe("grey");
    const dead = pill("FAIL");
    expect(dead?.tone).toBe("red");
    expect(dead?.shouldBlink).toBe(true);
    expect(dead?.label).toBe("Docker Daemon");
    expect(dead?.detailsHref).toBe("/radiology/operational-health");
  });

  // Immediately left of Auto-Recovery: a daemon that is dark and a guard that
  // could not fix it are one story, and reading them in the wrong order sends
  // him to the recovery script before the cause.
  it("Docker Daemon sits beside Auto-Recovery in the DR group of the ribbon", () => {
    const keys = buildInfrastructurePulse([]).map((p) => p.key);
    expect(keys.indexOf("backup_verify")).toBeLessThan(keys.indexOf("docker_daemon"));
    expect(keys.indexOf("docker_daemon")).toBeLessThan(keys.indexOf("recovery_guard"));
    expect(keys.indexOf("recovery_guard")).toBeLessThan(keys.indexOf("ollama"));
  });

  // A printed bill the ledger never received is invisible to every financial
  // report the clinic runs: the drawer holds cash no account knows about. It has
  // to be on the strip that gets read first, not buried in the details page.
  it("Desk Bills pill: delivered green, stuck amber, no witness table amber, unreplayed past the limit red", () => {
    const pill = (status: "PASS" | "WARNING" | "FAIL" | "SKIPPED" | "UNKNOWN") =>
      buildInfrastructurePulse([
        {
          id: "billing.unreplayed_desk_bills",
          status,
          message: "1 bill(s) printed at the desk but never delivered (₹400.00), oldest 5 h",
        },
      ]).find((p) => p.key === "desk_bills");

    expect(pill("PASS")?.tone).toBe("green");
    expect(pill("WARNING")?.tone).toBe("amber");
    expect(pill("UNKNOWN")?.tone).toBe("amber");
    expect(pill("SKIPPED")?.tone).toBe("grey");
    const dead = pill("FAIL");
    expect(dead?.tone).toBe("red");
    expect(dead?.shouldBlink).toBe(true);
    expect(dead?.label).toBe("Desk Bills");
    expect(dead?.detailsHref).toBe("/radiology/operational-health");
    expect(dead?.message).toContain("never delivered");
  });

  // Directly after CARE DB: the light is a statement about the ledger, so it
  // reads as part of the CARE block and not as another integration tile.
  it("Desk Bills sits inside the CARE block, between CARE DB and Orthanc", () => {
    const keys = buildInfrastructurePulse([]).map((p) => p.key);
    expect(keys.indexOf("care_db")).toBeLessThan(keys.indexOf("desk_bills"));
    expect(keys.indexOf("desk_bills")).toBeLessThan(keys.indexOf("orthanc"));
  });

  // 19→23 Nov: the backup producer sat Exited(130) for four days and backup.age
  // stayed green, because that light reads the ledger the dead job itself writes.
  // The only thing that saw it was a bystander container outside CARE — so its
  // verdict has to be on the strip, not one page further down.
  it("Backup Dumps pill: gate agrees green, other app amber, no record grey, silence red", () => {
    const pill = (status: "PASS" | "WARNING" | "FAIL" | "SKIPPED" | "UNKNOWN") =>
      buildInfrastructurePulse([
        { id: "ops.backup_freshness", status, message: "CARE's newest dump is 1 h old" },
      ]).find((p) => p.key === "backup_freshness");

    expect(pill("PASS")?.tone).toBe("green");
    expect(pill("WARNING")?.tone).toBe("amber");
    expect(pill("UNKNOWN")?.tone).toBe("amber");
    expect(pill("SKIPPED")?.tone).toBe("grey");
    const dead = pill("FAIL");
    expect(dead?.tone).toBe("red");
    expect(dead?.shouldBlink).toBe(true);
    expect(dead?.label).toBe("Backup Dumps");
    expect(dead?.detailsHref).toBe("/radiology/operational-health");
  });

  // Read in the order the evidence arrives: the dumps on the box, then whether
  // a copy left it, then the daemon that could stop both.
  it("Backup Dumps sits with the backup lights, before Docker Daemon", () => {
    const keys = buildInfrastructurePulse([]).map((p) => p.key);
    expect(keys.indexOf("backup")).toBeLessThan(keys.indexOf("backup_freshness"));
    expect(keys.indexOf("backup_freshness")).toBeLessThan(keys.indexOf("docker_daemon"));
  });

  // The cert light is deliberately NOT grey-by-absent: on a host with no record
  // directory it SKIPPEDs, which is the honest answer for a dev box, while the
  // clinic's NAS either proves the days or goes red. UNKNOWN is amber because a
  // guard that stopped ticking tells him nothing about the certificate.
  it("LAN Certs pill: days clear green, no timestamp amber, silence grey, short life red", () => {
    const pill = (status: "PASS" | "WARNING" | "FAIL" | "SKIPPED" | "UNKNOWN") =>
      buildInfrastructurePulse([
        { id: "ops.cert_freshness", status, message: "hope.caredeoghar.com=OK(4 d) — under the 21 d bound" },
      ]).find((p) => p.key === "certificate");

    expect(pill("PASS")?.tone).toBe("green");
    expect(pill("WARNING")?.tone).toBe("amber");
    expect(pill("UNKNOWN")?.tone).toBe("amber");
    expect(pill("SKIPPED")?.tone).toBe("grey");
    const dying = pill("FAIL");
    expect(dying?.tone).toBe("red");
    expect(dying?.shouldBlink).toBe(true);
    expect(dying?.label).toBe("LAN Certs");
    expect(dying?.detailsHref).toBe("/radiology/operational-health");
    expect(dying?.message).toContain("under the 21 d bound");
  });

  // Beside Auto-Recovery, because both verdicts come out of the same 5-minute
  // guard tick: when that crontab line dies the two pills go amber together, and
  // reading them as neighbours is what points at the one cause.
  it("LAN Certs follows Auto-Recovery and precedes the integration tiles", () => {
    const keys = buildInfrastructurePulse([]).map((p) => p.key);
    expect(keys.indexOf("recovery_guard")).toBeLessThan(keys.indexOf("certificate"));
    expect(keys.indexOf("certificate")).toBeLessThan(keys.indexOf("ollama"));
  });

  // The pill that would have caught 2026-11-29: a recreate through a `-f` command
  // took every extra_hosts entry off care-api and care-web, the ERP answered 200
  // across the whole day, and nothing else on this strip moved. So it reads the
  // container config through the guard's record and goes red on a dropped pin,
  // while an instrument fault (no daemon answer, no record) stays amber rather
  // than claiming the stack is unpinned.
  it("Container Pins pill: addresses on the containers green, no comparison amber, dropped pins red", () => {
    const pill = (status: "PASS" | "WARNING" | "FAIL" | "SKIPPED" | "UNKNOWN") =>
      buildInfrastructurePulse([
        {
          id: "ops.static_addressing",
          status,
          message: "5 of 7 pin(s) the override file declares are absent from the running containers (api/HOST/db)",
        },
      ]).find((p) => p.key === "container_pins");

    expect(pill("PASS")?.tone).toBe("green");
    expect(pill("WARNING")?.tone).toBe("amber");
    expect(pill("UNKNOWN")?.tone).toBe("amber");
    expect(pill("SKIPPED")?.tone).toBe("grey");
    const dropped = pill("FAIL");
    expect(dropped?.tone).toBe("red");
    expect(dropped?.shouldBlink).toBe(true);
    expect(dropped?.label).toBe("Container Pins");
    expect(dropped?.detailsHref).toBe("/radiology/operational-health");
    expect(dropped?.message).toContain("absent from the running containers");
  });

  // This pill is deliberately the neighbour of LAN Certs rather than of the
  // recovery guard: both come out of the same 5-minute tick, so when that crontab
  // line dies the two go amber together, and reading them side by side is what
  // points at the one cause instead of two faults.
  it("Container Pins follows LAN Certs and precedes the integration tiles", () => {
    const keys = buildInfrastructurePulse([]).map((p) => p.key);
    expect(keys.indexOf("certificate")).toBeLessThan(keys.indexOf("container_pins"));
    expect(keys.indexOf("container_pins")).toBeLessThan(keys.indexOf("ollama"));
  });
});
