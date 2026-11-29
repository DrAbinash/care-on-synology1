/**
 * Maps operations health checks to daily-summary infrastructure pulse pills.
 */
export type PulseTone = "green" | "red" | "amber" | "grey";

export type OpsCheckStatus = "PASS" | "WARNING" | "FAIL" | "SKIPPED" | "UNKNOWN";

export interface OpsCheckLike {
  id: string;
  status: OpsCheckStatus;
  message: string;
}

export interface PulseItemConfig {
  key: string;
  label: string;
  checkIds: string[];
  detailsHref?: string;
}

/**
 * Server Health Ribbon items for Clinic Systems.
 * Healthy ICICI Pay uses semantic GREEN (product name "Orange Pay" is not a status colour).
 */
export const INFRASTRUCTURE_PULSE_ITEMS: PulseItemConfig[] = [
  { key: "care_erp", label: "CARE ERP", checkIds: ["app.responding"] },
  { key: "care_db", label: "CARE DB", checkIds: ["db.connect"] },
  {
    key: "desk_bills",
    label: "Desk Bills",
    // Money the counter handed over as a provisional receipt and the ledger has
    // never heard of. Not infrastructure — but it is the one CARE-side failure
    // that is invisible to every financial report in the clinic, so it belongs
    // on the same strip as the lights that catch what the reports cannot.
    checkIds: ["billing.unreplayed_desk_bills"],
    detailsHref: "/radiology/operational-health",
  },
  {
    key: "orthanc",
    label: "Orthanc/PACS",
    // Delivery, not freshness: a closed clinic and a dead bridge look identical
    // in "last sync" age, so orthanc.sync_fresh stays a details-panel row.
    checkIds: ["orthanc.reachable", "orthanc.sync_divergence", "radiology.sync_worker"],
    detailsHref: "/radiology/operational-health",
  },
  { key: "backup", label: "Backup", checkIds: ["backup.age"], detailsHref: "/radiology/operational-health" },
  {
    key: "backup_verify",
    label: "Backup Verify",
    checkIds: ["backup.restore_verified"],
    detailsHref: "/radiology/operational-health",
  },
  {
    key: "backup_freshness",
    label: "Backup Dumps",
    // Written by a container outside CARE that holds no credentials and mounts
    // the dump tree read-only. backup.age above reads CARE's own ledger, which
    // the failing job is the thing that writes: 19-23 Nov stayed green there
    // while this gate was the only signal that went red.
    checkIds: ["ops.backup_freshness"],
    detailsHref: "/radiology/operational-health",
  },
  {
    key: "docker_daemon",
    label: "Docker Daemon",
    // dockerd rather than the containers: it is the one layer whose failures
    // land after closing and are found by the desk in the morning, and its
    // sample comes from the host, so this light stays truthful during the
    // outage it reports.
    checkIds: ["ops.docker_daemon"],
    detailsHref: "/radiology/operational-health",
  },
  {
    key: "recovery_guard",
    label: "Auto-Recovery",
    // Reads the host-side guard's own tick record, so a crontab line silently
    // dropped by a DSM Task Scheduler save goes red before the next overnight
    // incident instead of being discovered as an outage.
    checkIds: ["ops.recovery_guard"],
    detailsHref: "/radiology/operational-health",
  },
  {
    key: "certificate",
    label: "LAN Certs",
    // A pinned desk has no fallback address, so an expired LAN certificate is a
    // hard TLS error on the counter's screen rather than a redirect. The renewal
    // job's own OK only proves installed==served and never reads acme.sh's exit
    // code, so this reads the days left and how old that measurement is from the
    // guard's tick record — the number, not the word.
    checkIds: ["ops.cert_freshness"],
    detailsHref: "/radiology/operational-health",
  },
  {
    key: "container_pins",
    label: "Container Pins",
    // The Docker Daemon tile says the daemon is wedged; this says whether the ERP
    // will notice. Its static addresses and per-container /etc/hosts entries are
    // what keep the api on Postgres when dockerd cannot serve DNS, and compose
    // drops them silently the moment anything runs it with a -f argument — no
    // warning, no error, and every HTTP surface stays green while it lasts.
    // Measured 2026-11-29: one such recreate left care-api and care-web unpinned
    // for a day, with the config_files label as the only trace.
    checkIds: ["ops.static_addressing"],
    detailsHref: "/radiology/operational-health",
  },
  { key: "ollama", label: "Local AI", checkIds: ["ai.ollama"], detailsHref: "/settings/radiology?tab=reporting" },
  { key: "ocr", label: "OCR", checkIds: ["integ.ocr_worker"], detailsHref: "/settings/radiology?tab=reporting" },
  {
    key: "icici",
    label: "ICICI Pay",
    checkIds: ["integ.icici_orange"],
    detailsHref: "/settings?tab=online-booking",
  },
];

const STATUS_RANK: Record<OpsCheckStatus, number> = {
  FAIL: 4,
  WARNING: 3,
  UNKNOWN: 2,
  SKIPPED: 1,
  PASS: 0,
};

export function toneFromStatuses(statuses: OpsCheckStatus[]): PulseTone {
  if (statuses.length === 0) return "grey";
  const active = statuses.filter((s) => s !== "SKIPPED");
  if (active.length === 0) return "grey";
  const worst = active.reduce((max, s) => Math.max(max, STATUS_RANK[s]), 0);
  const worstStatus = (Object.keys(STATUS_RANK) as OpsCheckStatus[]).find((k) => STATUS_RANK[k] === worst);
  if (worstStatus === "FAIL") return "red";
  if (worstStatus === "WARNING" || worstStatus === "UNKNOWN") return "amber";
  return "green";
}

export interface PulsePill {
  key: string;
  label: string;
  tone: PulseTone;
  message: string;
  detailsHref?: string;
  shouldBlink: boolean;
}

export function buildInfrastructurePulse(checks: OpsCheckLike[]): PulsePill[] {
  const byId = new Map(checks.map((c) => [c.id, c]));
  return INFRASTRUCTURE_PULSE_ITEMS.map((item) => {
    const matched = item.checkIds.map((id) => byId.get(id)).filter(Boolean) as OpsCheckLike[];
    const statuses = matched.map((m) => m.status);
    const tone = toneFromStatuses(statuses);
    const message = matched.length === 0
      ? "Check not available"
      : matched.map((m) => m.message).join(" · ");
    const shouldBlink = tone === "red" || tone === "amber";
    return {
      key: item.key,
      label: item.label,
      tone,
      message,
      detailsHref: item.detailsHref,
      shouldBlink,
    };
  });
}
