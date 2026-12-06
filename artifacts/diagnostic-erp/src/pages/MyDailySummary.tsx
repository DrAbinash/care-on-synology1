import { useState, useMemo, useEffect, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/fetchApi";
import { readStaffSession, FULL_ACCESS_ROLES, normalizeRole } from "@/lib/staffSession";
import PageHeader from "@/components/PageHeader";
import { InfrastructurePulseStrip } from "@/components/InfrastructurePulseStrip";
import { BillingPeakMonitorPanel } from "@/pages/BillingPeakMonitor";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Link } from "wouter";
import { SummaryExportToolbar, formatExportAmount } from "@/components/SummaryExport";
import type { ExportConfig, ExportSection, ExportTable } from "@/components/SummaryExport";
import { buildReconciliationLedger, simpleLedgerRows } from "@/lib/reconciliationLedger";
import { explainBackdatedReturns, returnOriginLabel } from "@/lib/backdatedReturnLabels";
import { SummaryDrilldownModal, type DrilldownType } from "@/components/SummaryDrilldownModal";
import BillingVsPacsKpi from "@/components/BillingVsPacsKpi";
import ModalityBillingKpi from "@/components/ModalityBillingKpi";
import type { ModalityBillingSummary } from "@/components/ModalityBillingKpi";
import LowStockKpi from "@/components/LowStockKpi";
import { FINANCIAL_QUERY_OPTIONS } from "@/lib/queryConfig";
import { PostClosureLoudAlert, SameDayAfterCloseBadge } from "@/components/PostClosureLoudAlert";
import { RefundActivityTable, billRaisedOnAnotherDay } from "@/components/RefundActivityTable";
import {
  IndianRupee, Wallet, Banknote, Smartphone, TrendingDown, RotateCcw,
  XCircle, FileEdit, Clock, Calendar, RefreshCw, Tag, CheckCircle2,
  ArrowRight, Users, Percent, Receipt, Lock, AlertTriangle, ShieldCheck,
  ChevronRight, ChevronDown, ChevronUp, Info, AlertCircle, Calculator, Save,
  Package, ScanSearch, ScanLine, Gauge, Printer,
} from "lucide-react";

// ─── Types ────────────────────────────────────────────────────────────────────


type MyDailySummarySummary = {
  grossBilling: number;
  grossBilledIncludingCancelled: number;
  cancelledOnMyBills: number;
  netCollectedOnMyBills: number;
  outstanding: number;
  refundsAndCancellations: number;
  refundAmount: number;
  refundsWithoutCancellationAmount: number;
  refundsWithoutCancellationCount: number;
  /** Refunds this staff recorded on bills they cancelled — excluded from collectible. */
  refundsOnBillsCancelledByMe?: number;
  /** Refunds on bills created this period that are cancelled — alias of canceller-scoped exclusion. */
  refundsOnCancelledBillsCreatedInPeriod: number;
  /** Server-computed collectible — prefer over local recompute. */
  collectible?: number;
  cancelledAmount: number;
  cashExpenses: number;
  digitalExpenses: number;
  totalExpenses: number;
  totalReceived: number;
  digitalCollection: number;
  cashIn: number;
  digitalIn: number;
  cashRefunded: number;
  digitalRefunded: number;
  /** Clinic net cash = cash collected − cash refunded. */
  netClinicCash?: number;
  netDigital: number;
  cashCollection: number;
  physicalCashInHand: number;
  discountsGiven: number;
  duesCollectedTotal: number;
  duesBillsCount: number;
  cancellationCount: number;
  cancelledByOthersCount: number;
  cancelledBySelfCount: number;
  billCount: number;
  closingCashBalance: number;
  // Suspense/exception bucket — see DAILY_FINANCIAL_RECONCILIATION_SPECIFICATION.md §22.3
  suspensePaymentCount?: number;
  suspensePaymentAmount?: number;
  suspenseRefundCount?: number;
  suspenseRefundAmount?: number;
  /**
   * Returns made AFTER this period on bills raised INSIDE it — the rows behind the
   * amber difference. Labels only: none of the figures above is built from them.
   * Split by settlement because a UPI return cannot empty a cash drawer, yet it
   * moves the billing side exactly as a cash one does.
   */
  laterReturnCount?: number;
  laterReturnTotal?: number;
  laterReturnCash?: number;
  laterReturnDigital?: number;
  laterReturnUnknown?: number;
};

/** A return made after the viewed period, as the server sends it. */
type LaterReturn = {
  paymentId: number;
  billId: number;
  billNumber: string;
  /** Negative, exactly as stored. */
  amount: number;
  absAmount: number;
  method: string;
  settlement: "cash" | "digital" | "unknown";
  refundKind?: string;
  reason?: string | null;
  /** Who physically handed the money back. */
  recordedBy: string | null;
  /** Who raised the bill — whose closed day is showing the difference. */
  billCreator?: string | null;
  createdAt: string;
  billCreatedAt: string;
  /** IST day strings: the return's own day, and the bill's. */
  returnDay: string;
  billDay: string;
};

/** Billing collectible follows who cancelled, not who created. */
function collectibleParts(s: MyDailySummarySummary) {
  const cancelled = s.cancelledAmount;
  const refundsExcluded = s.refundsOnBillsCancelledByMe ?? s.refundsOnCancelledBillsCreatedInPeriod ?? 0;
  const totalRefunds = s.cashRefunded + s.digitalRefunded;
  const refundsForCollectible = Math.max(0, totalRefunds - refundsExcluded);
  const collectibleLocal = s.grossBilledIncludingCancelled
    + s.duesCollectedTotal
    - cancelled
    - refundsForCollectible
    - s.outstanding;
  return { cancelled, refundsExcluded, totalRefunds, refundsForCollectible, collectibleLocal };
}

type MyDailySummaryData = {
  staffName: string;
  isFiltered: boolean;
  from: string;
  to: string;
  /** Emergency bills the desk handed CARE that CARE never turned into a bill. */
  emergencyImport?: {
    openCount: number;
    openAmount: number;
    items: {
      emergencyTransactionUuid: string;
      emergencyBillNumber: string;
      clinicDay: string;
      reason: string;
      netAmount: number;
      patientLabel: string | null;
      entryStaffName: string;
      attempts: number;
      lastSeenAt: string;
    }[];
  };
  staffNames: string[];
  summary: MyDailySummarySummary;
  byMethod: Record<string, number>;
  bills: {
    id: number;
    billNumber: string;
    patientName: string;
    totalAmount: number;
    paidAmount: number;
    balanceAmount: number;
    discount: number;
    status: string;
    referringDoctor: string | null;
    createdAt: string;
  }[];
  payments: {
    id: number;
    billId: number;
    billNumber: string;
    amount: number;
    method: string;
    patientName: string | null;
    referringDoctor: string | null;
    createdAt: string;
    billCreatedAt: string;
  }[];
  suspensePayments?: {
    id: number;
    billId: number;
    billNumber: string | null;
    amount: number;
    rawMethod: string;
    recordedByName: string | null;
    createdAt: string;
  }[];
  billEdits: {
    id: number;
    billId: number;
    billNumber: string;
    editedBy: string;
    reason: string;
    changeType: string;
    oldValue: string | null;
    newValue: string | null;
    createdAt: string;
  }[];
  referralEdits: {
    id: number;
    billId: number;
    billNumber: string;
    editedBy: string;
    reason: string;
    changeType: string;
    oldValue: string | null;
    newValue: string | null;
    createdAt: string;
  }[];
  reprintEdits: {
    id: number;
    billId: number;
    billNumber: string;
    editedBy: string;
    reason: string;
    changeType: string;
    oldValue: string | null;
    newValue: string | null;
    totalAmount: number;
    patientName: string;
    referringDoctor: string | null;
    createdAt: string;
  }[];
  duesBills: {
    billId: number;
    billNumber: string;
    patientName: string;
    referringDoctor: string | null;
    createdByName: string | null;
    totalAmount: number;
    duesCollected: number;
    remainingDues: number;
    billStatus: string;
  }[];
  outstandingBills: {
    billId: number;
    billNumber: string;
    patientName: string;
    referringDoctor: string | null;
    createdByName: string | null;
    totalAmount: number;
    paidAmount: number;
    outstanding: number;
    status: string;
  }[];
  voucherEdits: {
    id: number;
    voucherId: number;
    changeType: string;
    reason: string;
    oldValue: string | null;
    newValue: string | null;
    editedBy: string;
    createdAt: string;
  }[];
  refunds: {
    id: number;
    billId: number;
    billNumber?: string;
    amount: number;
    method: string;
    recordedBy: string | null;
    patientName?: string;
    referringDoctor?: string | null;
    billStatus?: string | null;
    /** What kind of refund this was, read out of the payment note server-side. */
    refundKind?: "cancellation" | "test-cancel" | "test-swap" | "refund" | "other";
    /** The reason typed at the counter, or null when none was recorded. */
    reason?: string | null;
    /**
     * Whose collection this money is going back to, from the server's own reading
     * of the bill's earlier payments. `backdatedReturn` is the badge: today's drawer
     * is paying for an earlier clinic day's transaction.
     */
    collectedBy?: string | null;
    collectedAmount?: number;
    collectedDay?: string;
    collectedExtraDays?: number;
    otherCollectors?: number;
    backdatedReturn?: boolean;
    createdAt: string;
    billCreatedAt: string;
  }[];
  /**
   * Returns made after this period on bills raised inside it — the rows behind the
   * amber difference. Presentation only; no figure above is derived from them.
   */
  laterReturns?: LaterReturn[];
  cancelledByMe: {
    id: number;
    billNumber: string;
    totalAmount: number;
    originalCreator: string;
    cancelledByName?: string | null;
    patientName?: string;
    referringDoctor?: string | null;
    cancelledAt: string;
  }[];
  cashExpenseItems?: {
    expenseId: string;
    category: string;
    description: string;
    amount: number;
    paymentMode: string;
    paidTo: string | null;
    approvedBy: string | null;
    createdBy?: string | null;
    createdAt: string;
  }[];
  discountBills: {
    billId: number;
    billNumber: string;
    patientName: string;
    referringDoctor: string | null;
    createdByName: string | null;
    totalAmount: number;
    grossAmount: number;
    discountGiven: number;
    balanceAmount: number;
    discountReason: string | null;
    discountReasonNote: string | null;
    status: string;
  }[];
  byStaff?: {
    name: string;
    billsCreated?: number;
    cashCollected?: number;
    billsCancelled?: number;
    grossBilled: number;
    activeBilling: number;
    cancelled: number;
    outstanding: number;
    netCollected: number;
    billCount: number;
    cashIn: number;
    digitalIn: number;
    cashRefunded: number;
    digitalRefunded: number;
    netCash: number;
    netDigital: number;
    totalReceived: number;
    cashExpenses: number;
    digitalExpenses: number;
    totalExpenses: number;
    physicalCashInHand: number;
    duesCollected: number;
    discountsGiven: number;
    cancellationCount: number;
  }[];
};

type PostClosureActivity = {
  closedAt: string | null;
  closureId?: number;
  bills: { id: number; billNumber: string; totalAmount: number; paidAmount: number; status: string; createdAt: string; sameDayAfterClose?: boolean }[];
  payments: { id: number; billId: number; billNumber?: string | null; amount: number; method: string; patientName?: string | null; referringDoctor?: string | null; createdAt: string; sameDayAfterClose?: boolean }[];
  billTotal: number;
  paymentTotal: number;
  sameDayBillCount?: number;
  sameDayBillTotal?: number;
  sameDayPaymentCount?: number;
  sameDayPaymentTotal?: number;
};

/** Subset of /api/day-close/staff-status used for all-staff post-closure on this page. */
type StaffStatusPostClosure = {
  billCount: number;
  billTotal: number;
  paymentCount: number;
  paymentTotal: number;
  sameDayBillCount: number;
  sameDayBillTotal: number;
  sameDayPaymentCount: number;
  sameDayPaymentTotal: number;
};

type StaffStatusUserRow = {
  userName: string;
  postClosure?: StaffStatusPostClosure | null;
};

type StaffStatusResult = {
  users: StaffStatusUserRow[];
};

type DrawerStatus = {
  drawerStatus:
    | "open"
    | "balanced"
    | "not_physically_verified"
    | "mismatch"
    | "approved"
    | "closed"
    | "reopened";
  userName: string;
  coveredFromTs: string | null;
  coveredToTs: string;
  expectedCash: number;
  countedCash: number | null;
  cashVariance: number | null;
  expectedDigital: number;
  countedDigital: number | null;
  digitalVariance: number | null;
  expectedTotal: number;
  actualTotal: number | null;
  totalVariance: number | null;
  closedAt: string | null;
  closedBy: string | null;
  handoverNote: string | null;
  approvedByName: string | null;
  approvalNote: string | null;
  closureId?: number;
};

/** /api/day-close/{my,staff-drawer-closes} — every close in the filtered range. */
type DrawerCloseHistoryRow = {
  id: number;
  closureDate: string;
  closedAt: string;
  coveredFromTs: string | null;
  coveredToTs: string;
  drawerStatus: string;
  totalExpected: number;
  totalActual: number;
  variance: number;
};

type DrawerCloseHistory = {
  userName: string;
  from: string;
  to: string;
  count: number;
  truncated: boolean;
  closes: DrawerCloseHistoryRow[];
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

function todayISO(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}
function daysAgoISO(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}
function fmt(n: number) {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(n);
}
function fmtTime(iso: string) {
  try { return new Date(iso).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true }); }
  catch { return ""; }
}
function fmtIst(iso: string | null) {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" });
}

// ─── Drawer Status Config ─────────────────────────────────────────────────────

type DrawerStatusKey =
  | "open"
  | "balanced"
  | "not_physically_verified"
  | "mismatch"
  | "approved"
  | "closed"
  | "reopened";

const DRAWER_STATUS_CONFIG: Record<DrawerStatusKey, {
  label: string;
  border: string;
  headerBg: string;
  badgeBg: string;
  badgeText: string;
  icon: React.ElementType;
}> = {
  open: {
    label: "Open",
    border: "border-blue-300 dark:border-blue-700",
    headerBg: "bg-gradient-to-r from-blue-600 to-blue-700",
    badgeBg: "bg-blue-100 dark:bg-blue-900/40",
    badgeText: "text-blue-700 dark:text-blue-300",
    icon: Clock,
  },
  balanced: {
    label: "Balanced",
    border: "border-green-300 dark:border-green-700",
    headerBg: "bg-gradient-to-r from-green-600 to-emerald-600",
    badgeBg: "bg-green-100 dark:bg-green-900/40",
    badgeText: "text-green-700 dark:text-green-300",
    icon: CheckCircle2,
  },
  mismatch: {
    label: "Mismatch",
    border: "border-red-300 dark:border-red-700",
    headerBg: "bg-gradient-to-r from-red-600 to-red-700",
    badgeBg: "bg-red-100 dark:bg-red-900/40",
    badgeText: "text-red-700 dark:text-red-300",
    icon: AlertTriangle,
  },
  approved: {
    label: "Approved",
    border: "border-amber-300 dark:border-amber-700",
    headerBg: "bg-gradient-to-r from-amber-600 to-orange-600",
    badgeBg: "bg-amber-100 dark:bg-amber-900/40",
    badgeText: "text-amber-700 dark:text-amber-300",
    icon: ShieldCheck,
  },
  closed: {
    label: "Closed",
    border: "border-emerald-400 dark:border-emerald-600",
    headerBg: "bg-gradient-to-r from-emerald-700 to-green-800",
    badgeBg: "bg-emerald-100 dark:bg-emerald-900/40",
    badgeText: "text-emerald-700 dark:text-emerald-300",
    icon: Lock,
  },
  reopened: {
    label: "Reopened",
    border: "border-orange-300 dark:border-orange-700",
    headerBg: "bg-gradient-to-r from-orange-500 to-amber-600",
    badgeBg: "bg-orange-100 dark:bg-orange-900/40",
    badgeText: "text-orange-700 dark:text-orange-300",
    icon: AlertTriangle,
  },
  // The money was never counted, so nothing is verified — but the drawer is
  // closed and its window has advanced. Amber, not green: the old binary
  // rendering would have shown this as "Mismatch — variance ₹0.00".
  not_physically_verified: {
    label: "Not Physically Verified",
    border: "border-amber-300 dark:border-amber-700",
    headerBg: "bg-gradient-to-r from-amber-500 to-yellow-600",
    badgeBg: "bg-amber-100 dark:bg-amber-900/40",
    badgeText: "text-amber-800 dark:text-amber-200",
    icon: AlertTriangle,
  },
};

// ─── Emergency bills CARE did not import ──────────────────────────────────────
// Renders only when CARE actually holds an open exception for the range. An
// empty day shows nothing here — this strip exists to say "money is missing",
// so it must never appear as a routine panel.

function EmergencyImportAlert({ data }: { data: MyDailySummaryData | undefined }) {
  const [open, setOpen] = useState(false);
  const em = data?.emergencyImport;
  if (!em || em.openCount === 0) return null;
  const plural = em.openCount === 1 ? "" : "s";
  return (
    <div
      data-testid="emergency-import-alert"
      className="rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/25 shadow-sm overflow-hidden"
    >
      <button type="button" onClick={() => setOpen((v) => !v)} className="w-full flex items-start gap-2 px-4 py-2.5 text-left">
        <AlertTriangle size={14} className="text-rose-600 dark:text-rose-400 mt-0.5 shrink-0" />
        <span className="flex-1">
          <span className="block text-[13px] font-bold text-rose-700 dark:text-rose-300">
            {em.openCount} emergency bill{plural} not imported · {fmt(em.openAmount)}
          </span>
          <span className="block text-[11px] text-rose-600/90 dark:text-rose-400/90">
            The emergency desk sent {em.openCount === 1 ? "it" : "these"} to CARE and CARE holds no bill for{" "}
            {em.openCount === 1 ? "it" : "them"} — this money is not in the ledger. Retry the sync from the
            emergency desk; the alert clears on its own once CARE has the bill.
          </span>
        </span>
        {open
          ? <ChevronUp size={13} className="text-rose-500 shrink-0 mt-0.5" />
          : <ChevronDown size={13} className="text-rose-500 shrink-0 mt-0.5" />}
      </button>

      {open && (
        <div className="px-4 pb-3">
          <div className="space-y-1">
            {em.items.map((it) => (
              <div
                key={it.emergencyTransactionUuid}
                className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-0.5 border-t border-rose-200 dark:border-rose-900 pt-1 text-[11px]"
              >
                <span className="font-bold text-rose-700 dark:text-rose-300">{it.emergencyBillNumber}</span>
                <span className="tabular-nums font-bold text-rose-700 dark:text-rose-300 text-right">{fmt(it.netAmount)}</span>
                <span className="text-rose-700/90 dark:text-rose-300/90 truncate">
                  {it.patientLabel || "—"} · {it.entryStaffName} · {it.clinicDay}
                </span>
                <span className="text-rose-600/80 dark:text-rose-400/80 text-right">
                  {it.attempts > 1 ? `${it.attempts} attempts` : "1 attempt"}
                </span>
                <span className="col-span-2 text-rose-600/90 dark:text-rose-400/90 break-words">{it.reason}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Drawer Status Card ───────────────────────────────────────────────────────

function DrawerStatusCard({
  status,
  isOwner,
  staffLabel,
}: {
  status: DrawerStatus;
  isOwner: boolean;
  staffLabel?: string | null;
}) {
  const cfg = DRAWER_STATUS_CONFIG[status.drawerStatus] ?? DRAWER_STATUS_CONFIG.open;
  const StatusIcon = cfg.icon;
  const isClosed = status.drawerStatus !== "open" && status.drawerStatus !== "reopened";
  const hasMismatch = status.drawerStatus === "mismatch";
  const whose = staffLabel?.trim() || status.userName || "My";
  const windowNote =
    status.drawerStatus === "open"
      ? "Live shift window since the last close — not the calendar day above, and not changed by the date filter."
      : status.drawerStatus === "reopened"
        ? "Reopened for review — counted stays fixed at close time while expected grows live. Not changed by the date filter."
        : "Frozen snapshot of one shift window — not the calendar day above, and not changed by the date filter.";

  function VarCell({ label, expected, counted, variance }: {
    label: string; expected: number; counted: number | null; variance: number | null;
  }) {
    const v = variance ?? 0;
    const varColor = v === 0 ? "text-green-600 dark:text-green-400"
      : v < 0 ? "text-red-600 dark:text-red-400"
      : "text-amber-600 dark:text-amber-400";
    return (
      <div className="min-w-0">
        <div className="text-[10px] font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-1">{label}</div>
        <div className="grid grid-cols-3 gap-x-2 text-xs">
          <div>
            <div className="text-[10px] text-gray-400">Expected</div>
            <div className="font-bold tabular-nums text-gray-800 dark:text-gray-200">{fmt(expected)}</div>
          </div>
          <div>
            <div className="text-[10px] text-gray-400">Counted</div>
            <div className="font-bold tabular-nums text-gray-800 dark:text-gray-200">
              {counted !== null ? fmt(counted) : <span className="text-gray-400">—</span>}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-gray-400">Variance</div>
            <div className={`font-bold tabular-nums ${counted !== null ? varColor : "text-gray-400"}`}>
              {counted !== null
                ? v === 0 ? "✓" : `${v < 0 ? "−" : "+"}${fmt(Math.abs(v))}`
                : "—"}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={`bg-white dark:bg-card border-2 ${cfg.border} rounded-xl shadow-md overflow-hidden`}>
      {/* Header */}
      <div className={`${cfg.headerBg} px-4 py-3 flex items-center justify-between`}>
        <div className="flex items-center gap-2">
          <StatusIcon size={16} className="text-white" />
          <div>
            <h3 className="text-sm font-extrabold text-white">{whose} Drawer Close Status</h3>
            <p className="text-[11px] text-white/80" data-testid="drawer-window-note">
              {windowNote}
            </p>
          </div>
        </div>
        <span className={`px-2.5 py-1 rounded-full text-xs font-bold ${cfg.badgeBg} ${cfg.badgeText}`}>
          {cfg.label}
        </span>
      </div>

      {/* Mismatch warning */}
      {hasMismatch && (
        <div className="flex items-center gap-2 px-4 py-2 bg-red-50 dark:bg-red-950/30 border-b border-red-200 dark:border-red-800">
          <AlertTriangle size={13} className="text-red-600 shrink-0" />
          <p className="text-xs text-red-700 dark:text-red-300 font-semibold">
            Cash mismatch detected — awaiting admin review.
          </p>
        </div>
      )}

      {/* Body */}
      <div className="p-4 space-y-3">
        <div className="text-[11px] text-muted-foreground bg-muted/30 rounded-md px-2.5 py-1.5 border border-border/60">
          Window covered: <span className="font-medium text-foreground">{fmtIst(status.coveredFromTs)}</span>
          {" → "}
          <span className="font-medium text-foreground">{fmtIst(status.coveredToTs)}</span>
          {status.closedAt ? <> · Closed {fmtIst(status.closedAt)} (the moment Close was pressed)</> : null}
        </div>
        {isClosed && (
          <p className="text-[11px] text-muted-foreground" data-testid="drawer-next-window-note">
            Billing was never blocked: anything after the close time automatically opens the next window
            (the live “Since last close” box). No reopen is needed to keep billing on the same day —
            a reopen is only for reviewing this snapshot.
          </p>
        )}
        {/* Cash + Digital breakdown */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3 bg-gray-50 dark:bg-muted/20 rounded-lg border border-gray-100 dark:border-card-border">
          <VarCell
            label="Cash"
            expected={status.expectedCash}
            counted={status.countedCash}
            variance={status.cashVariance}
          />
          <VarCell
            label="Digital (UPI / Card / Other)"
            expected={status.expectedDigital}
            counted={status.countedDigital}
            variance={status.digitalVariance}
          />
        </div>

        {/* Total row */}
        <div className="grid grid-cols-3 gap-2 p-3 bg-gray-900 dark:bg-gray-950 rounded-lg text-white">
          <div>
            <div className="text-[10px] text-gray-400 font-semibold uppercase tracking-wide">Expected</div>
            <div className="text-base font-extrabold tabular-nums">{fmt(status.expectedTotal)}</div>
          </div>
          <div>
            <div className="text-[10px] text-gray-400 font-semibold uppercase tracking-wide">Actual</div>
            <div className="text-base font-extrabold tabular-nums">
              {status.actualTotal !== null ? fmt(status.actualTotal) : <span className="text-gray-500">—</span>}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-gray-400 font-semibold uppercase tracking-wide">Variance</div>
            <div className={`text-base font-extrabold tabular-nums ${
              status.totalVariance === null ? "text-gray-500"
              : status.totalVariance === 0 ? "text-green-400"
              : status.totalVariance < 0 ? "text-red-400"
              : "text-amber-400"
            }`}>
              {status.totalVariance === null
                ? "—"
                : status.totalVariance === 0
                  ? "Balanced"
                  : `${status.totalVariance < 0 ? "−" : "+"}${fmt(Math.abs(status.totalVariance))}`}
            </div>
          </div>
        </div>

        {/* Meta row */}
        {isClosed && (
          <div className="grid grid-cols-2 gap-2 text-xs">
            {status.closedAt && (
              <div>
                <div className="text-[10px] text-gray-400 uppercase font-semibold">Closed At</div>
                <div className="font-medium text-gray-700 dark:text-gray-300">{fmtIst(status.closedAt)}</div>
              </div>
            )}
            {status.approvedByName && (
              <div>
                <div className="text-[10px] text-gray-400 uppercase font-semibold">Approved By</div>
                <div className="font-medium text-gray-700 dark:text-gray-300">{status.approvedByName}</div>
              </div>
            )}
            {status.handoverNote && (
              <div className="col-span-2 p-2 bg-muted/30 border rounded text-[11px] text-gray-600 dark:text-gray-400">
                <span className="font-semibold">Handover note:</span> {status.handoverNote}
              </div>
            )}
          </div>
        )}

        {/* Actions */}
        <div className="flex items-center gap-2 pt-1">
          {!isClosed || status.drawerStatus === "reopened" ? (
            <Link href="/my-day-close">
              <Button size="sm" className="bg-blue-700 hover:bg-blue-800 text-white text-xs flex items-center gap-1.5">
                <Lock size={12} /> Close My Drawer
              </Button>
            </Link>
          ) : (
            <Button size="sm" disabled className="text-xs flex items-center gap-1.5 opacity-60">
              <Lock size={12} /> Drawer Closed
            </Button>
          )}
          {isOwner && (
            <Link href="/day-close">
              <Button size="sm" variant="outline" className="text-xs flex items-center gap-1.5">
                View Full Day Close <ChevronRight size={12} />
              </Button>
            </Link>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Drawer Close History (how many times Close was pressed) ─────────────────
//
// One row of user_day_closures = one press of Close. The DrawerStatusCard above
// deliberately shows only the NEWEST of them (.limit(1) in the API), so a
// cashier who closed three times on the 15th looks like someone who closed once.
// This strip lists every close in the range the page is filtered to — the one
// drawer box on this screen that obeys the date filter, because "did he close
// three times on the 15th" is a calendar-day question, not a shift-window one.
function DrawerCloseHistoryStrip({
  history,
  staffLabel,
  periodLabel,
}: {
  history: DrawerCloseHistory;
  staffLabel?: string | null;
  periodLabel: string;
}) {
  const whose = staffLabel?.trim() || history.userName || "My";

  return (
    <div className="bg-white dark:bg-card border-2 border-gray-300 dark:border-card-border rounded-xl shadow-md overflow-hidden">
      <div className="px-4 py-3 bg-gradient-to-r from-slate-700 to-slate-800 flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2">
          <Receipt size={16} className="text-amber-300 shrink-0" />
          <div>
            <h3 className="text-sm font-extrabold text-white">{whose} — drawer closes</h3>
            <p className="text-[11px] text-white/80" data-testid="drawer-close-history-note">
              {periodLabel} · one line per press of Close · follows the date filter above
            </p>
          </div>
        </div>
        <span
          className="px-2.5 py-1 rounded-full bg-white/15 text-white text-xs font-bold shrink-0 tabular-nums"
          data-testid="drawer-close-count"
        >
          Closed {history.count}×
        </span>
      </div>

      <div className="p-4">
        {history.count === 0 ? (
          <p className="text-xs text-muted-foreground">
            No drawer was closed in this range. The card above still shows the live shift window,
            which is not the same thing as a close.
          </p>
        ) : (
          <>
            <div className="w-full max-w-full min-w-0 overflow-x-auto overscroll-x-contain touch-pan-x">
              <table className="w-full text-sm min-w-[46rem]">
                <thead className="text-left text-[11px] text-muted-foreground uppercase border-b bg-muted/30">
                  <tr>
                    <th className="px-2 py-1.5">Closed at</th>
                    <th className="px-2 py-1.5">Window covered</th>
                    <th className="px-2 py-1.5 text-right" title="What the software collected in this slip's window">Collected</th>
                    <th className="px-2 py-1.5 text-right" title="What was physically counted and handed over">Counted</th>
                    <th className="px-2 py-1.5 text-right">Variance</th>
                    <th className="px-2 py-1.5">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {history.closes.map((c) => {
                    const cfg = DRAWER_STATUS_CONFIG[c.drawerStatus as DrawerStatusKey] ?? DRAWER_STATUS_CONFIG.closed;
                    return (
                      <tr key={c.id} className="border-b last:border-b-0">
                        <td className="px-2 py-1.5 text-xs whitespace-nowrap font-medium">{fmtIst(c.closedAt)}</td>
                        <td className="px-2 py-1.5 text-xs whitespace-nowrap text-muted-foreground">
                          {fmtIst(c.coveredFromTs)} → {fmtIst(c.coveredToTs)}
                        </td>
                        <td className="px-2 py-1.5 text-right tabular-nums text-xs text-muted-foreground">{fmt(c.totalExpected)}</td>
                        <td className="px-2 py-1.5 text-right tabular-nums text-xs font-semibold">{fmt(c.totalActual)}</td>
                        <td className={`px-2 py-1.5 text-right tabular-nums text-xs font-semibold ${
                          Math.abs(c.variance) < 0.005 ? "text-green-600 dark:text-green-400"
                          : c.variance < 0 ? "text-red-600 dark:text-red-400"
                          : "text-amber-600 dark:text-amber-400"
                        }`}>
                          {Math.abs(c.variance) < 0.005
                            ? "✓"
                            : `${c.variance < 0 ? "−" : "+"}${fmt(Math.abs(c.variance))}`}
                        </td>
                        <td className="px-2 py-1.5">
                          <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold whitespace-nowrap ${cfg.badgeBg} ${cfg.badgeText}`}>
                            {cfg.label}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {history.truncated && (
              <p className="text-[11px] text-amber-700 dark:text-amber-400 mt-2">
                Showing the newest {history.count} closes in this range — there are more. Narrow the
                dates to see the rest.
              </p>
            )}

            <p className="text-[11px] text-muted-foreground mt-3">
              {history.count === 1
                ? "One close in this range, so the card above is that close."
                : `${history.count} closes in this range. The card above shows only the newest one — each line here is its own frozen snapshot, and the money in between sits in the live window.`}
            </p>
          </>
        )}
      </div>
    </div>
  );
}

// ─── Small Components ─────────────────────────────────────────────────────────

// ─── Card color themes — solid, dark gradient fills so every KPI card reads
// with the same visual weight (previously only 3 "filled" cards were bold;
// the rest were washed-out pastel, so this raises them all to match).
// Mapping (per spec, unchanged): Cash/collected money -> green, Digital -> teal,
// Expenses -> red, Outstanding -> orange, Collectible -> blue,
// Discounts -> purple, Cancellations -> pink, everything else -> slate/indigo.
const KPI_THEMES = {
  green:  { bg: "bg-gradient-to-br from-emerald-600 to-emerald-700",  icon: "bg-white/20 text-white", label: "text-white/85", value: "text-white", sub: "text-white/75" },
  teal:   { bg: "bg-gradient-to-br from-teal-600 to-cyan-700",        icon: "bg-white/20 text-white", label: "text-white/85", value: "text-white", sub: "text-white/75" },
  red:    { bg: "bg-gradient-to-br from-rose-600 to-rose-700",        icon: "bg-white/20 text-white", label: "text-white/85", value: "text-white", sub: "text-white/75" },
  orange: { bg: "bg-gradient-to-br from-orange-600 to-amber-700",     icon: "bg-white/20 text-white", label: "text-white/85", value: "text-white", sub: "text-white/75" },
  blue:   { bg: "bg-gradient-to-br from-blue-600 to-blue-700",        icon: "bg-white/20 text-white", label: "text-white/85", value: "text-white", sub: "text-white/75" },
  purple: { bg: "bg-gradient-to-br from-purple-600 to-purple-700",    icon: "bg-white/20 text-white", label: "text-white/85", value: "text-white", sub: "text-white/75" },
  pink:   { bg: "bg-gradient-to-br from-pink-600 to-rose-700",        icon: "bg-white/20 text-white", label: "text-white/85", value: "text-white", sub: "text-white/75" },
  slate:  { bg: "bg-gradient-to-br from-slate-600 to-slate-700",      icon: "bg-white/20 text-white", label: "text-white/85", value: "text-white", sub: "text-white/75" },
  indigo: { bg: "bg-gradient-to-br from-indigo-600 to-indigo-700",    icon: "bg-white/20 text-white", label: "text-white/85", value: "text-white", sub: "text-white/75" },
} as const;
type KpiTheme = keyof typeof KPI_THEMES;

function MiniKpi({ icon: Icon, label, value, sub, theme, onClick }: {
  icon: React.ElementType; label: string; value: string | number; sub?: string;
  theme: KpiTheme; onClick?: () => void;
}) {
  const t = KPI_THEMES[theme];
  return (
    <div
      onClick={onClick}
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={onClick ? (e) => { if (e.key === "Enter" || e.key === " ") onClick(); } : undefined}
      className={`h-full flex flex-col justify-between ${t.bg} text-white rounded-xl p-4 shadow-md transition-all ${
        onClick ? "cursor-pointer hover:shadow-lg hover:-translate-y-0.5 active:translate-y-0" : ""
      }`}
    >
      <div className="flex items-start justify-between gap-2.5">
        <div className="min-w-0 flex-1">
          <p className={`text-[11px] font-medium uppercase tracking-wider leading-tight line-clamp-2 ${t.label}`}>{label}</p>
          <p className={`mt-1.5 text-xl font-bold leading-none tabular-nums ${t.value}`}>{value}</p>
          {sub && <p className={`mt-1.5 text-[11px] leading-snug ${t.sub}`}>{sub}</p>}
        </div>
        <div className={`p-2 rounded-lg shrink-0 basis-8 flex items-center justify-center ${t.icon}`}>
          <Icon size={15} />
        </div>
      </div>
    </div>
  );
}

// ─── Solid-filled KPI — reserved for the numbers that matter most at a
// glance (Expected Physical Cash, Total Expenses, Net Digital Collection,
// Collectible Amount). Deliberately louder than MiniKpi so the eye lands
// here first, with the exact same padding/radius/shadow discipline. ───────
function MiniKpiFilled({ icon: Icon, label, value, sub, solid, onClick }: {
  icon: React.ElementType; label: string; value: string | number; sub?: string;
  solid: "green" | "red" | "teal" | "blue"; onClick?: () => void;
}) {
  const styles = {
    green: "bg-gradient-to-br from-emerald-600 to-emerald-700",
    red:   "bg-gradient-to-br from-rose-600 to-rose-700",
    teal:  "bg-gradient-to-br from-teal-600 to-cyan-700",
    blue:  "bg-gradient-to-br from-blue-600 to-indigo-700",
  }[solid];
  return (
    <div
      onClick={onClick}
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={onClick ? (e) => { if (e.key === "Enter" || e.key === " ") onClick(); } : undefined}
      className={`h-full flex flex-col justify-between ${styles} text-white rounded-xl p-4 shadow-md transition-all ${
        onClick ? "cursor-pointer hover:shadow-lg hover:-translate-y-0.5 active:translate-y-0" : ""
      }`}
    >
      <div className="flex items-start justify-between gap-2.5">
        <div className="min-w-0 flex-1">
          <p className="text-[11px] font-medium uppercase tracking-wider leading-tight line-clamp-2 text-white/85">{label}</p>
          <p className="mt-1.5 text-2xl font-extrabold leading-none tabular-nums">{value}</p>
          {sub && <p className="mt-1.5 text-[11px] text-white/80 leading-snug">{sub}</p>}
        </div>
        <div className="p-2 rounded-lg shrink-0 basis-8 flex items-center justify-center bg-white/20">
          <Icon size={16} />
        </div>
      </div>
    </div>
  );
}

// ─── Subtle flow arrow between primary KPI cards ─────────────────────────
function FlowArrow() {
  return (
    <div className="hidden xl:flex items-center justify-center flex-shrink-0 w-0 relative z-10 self-center">
      <span className="flex items-center justify-center w-7 h-7 rounded-full bg-white dark:bg-card border border-gray-200 dark:border-card-border text-gray-400 shadow-sm -mx-3.5">
        <ArrowRight size={13} strokeWidth={2.5} />
      </span>
    </div>
  );
}

// ─── Compact paired row: Cash / Digital side-by-side ────────────────────

function CompactRow({ label, cash, digital, isDeduct }: {
  label: string; cash: number; digital: number; isDeduct?: boolean;
}) {
  const sign = isDeduct ? "−" : "";
  return (
    <div className="flex items-center justify-between py-1.5">
      <span className="text-sm font-medium text-gray-700 dark:text-gray-300">
        {label}
        <span className="block text-[11px] font-normal text-gray-400 dark:text-gray-500 mt-0.5 leading-none">
          Cash / Digital
        </span>
      </span>
      <div className="flex items-center gap-4 text-sm font-semibold tabular-nums">
        <span className={isDeduct ? "text-red-600 dark:text-red-400" : "text-gray-800 dark:text-gray-200"}>
          {sign}{fmt(cash)}
        </span>
        <span className="text-gray-300 dark:text-gray-600">/</span>
        <span className={isDeduct ? "text-red-600 dark:text-red-400" : "text-gray-800 dark:text-gray-200"}>
          {sign}{fmt(digital)}
        </span>
      </div>
    </div>
  );
}

// ─── Single-value accounting row ──────────────────────────────────────────

function RecRow({ label, value, type, note }: {
  label: string; value: number; type: "start" | "deduct" | "result" | "final"; note?: string;
}) {
  const isDeduct = type === "deduct";
  const isFinal = type === "final";
  const isResult = type === "result";
  return (
    <div className={`flex items-center justify-between ${isFinal ? "py-2.5" : isResult ? "py-2" : "py-1.5"}`}>
      <span className={
        isFinal ? "text-sm font-extrabold text-gray-900 dark:text-foreground" :
        isResult ? "text-sm font-bold text-gray-900 dark:text-foreground" :
        isDeduct ? "text-sm font-medium text-red-600 dark:text-red-400 pl-4" :
        "text-sm font-medium text-gray-700 dark:text-gray-300"
      }>
        {label}
        {note && <span className="text-[11px] font-normal text-gray-400 dark:text-gray-500 ml-1.5">({note})</span>}
      </span>
      <span className={`tabular-nums font-bold ${
        isFinal ? "text-xl text-blue-800 dark:text-blue-300" :
        isResult ? "text-base text-green-700 dark:text-green-400" :
        isDeduct ? "text-sm text-red-600 dark:text-red-400" :
        "text-sm text-gray-800 dark:text-gray-200"
      }`}>
        {isDeduct ? `−\u2009${fmt(value)}` : fmt(value)}
      </span>
    </div>
  );
}

// ─── Major section divider ────────────────────────────────────────────────

function MajorDivider({ color }: { color: "emerald" | "blue" | "purple" | "violet" | "slate" }) {
  const map = {
    emerald: "border-t-[1.5px] border-emerald-400 dark:border-emerald-700 shadow-[0_1px_2px_rgba(16,185,129,0.12)]",
    blue:    "border-t-[1.5px] border-blue-500 dark:border-blue-700 shadow-[0_1px_2px_rgba(59,130,246,0.12)]",
    purple:  "border-t-[1.5px] border-purple-500 dark:border-purple-700 shadow-[0_1px_2px_rgba(168,85,247,0.12)]",
    violet:  "border-t-[1.5px] border-violet-400 dark:border-violet-700 shadow-[0_1px_2px_rgba(139,92,246,0.12)]",
    slate:   "border-t-[1.5px] border-slate-400 dark:border-slate-700 shadow-[0_1px_2px_rgba(100,116,139,0.12)]",
  };
  return <div className={`my-2 ${map[color]}`} />;
}

function MinorDivider() {
  return <div className="my-1 border-t border-dashed border-gray-300 dark:border-gray-600" />;
}

// ─── Formula helper ─────────────────────────────────────────────────────────

function FormulaHint({ text }: { text: string }) {
  return (
    <p className="text-[11px] text-gray-400 dark:text-gray-500 mt-0.5 leading-tight tabular-nums">
      = {text}
    </p>
  );
}

// ─── Compact accounting row used inside UnifiedReconciliationPanel ────────────

function ARow({
  label, value, sign, bold, highlight, indent, note, dimmed,
}: {
  label: string;
  value: number;
  sign?: "+" | "−" | "=" | "  ";
  bold?: boolean;
  highlight?: "green" | "red" | "amber" | "blue" | "slate";
  indent?: boolean;
  note?: string;
  dimmed?: boolean;
}) {
  const hlVal: Record<string, string> = {
    green:  "text-emerald-700 dark:text-emerald-400",
    red:    "text-red-600 dark:text-red-400",
    amber:  "text-amber-600 dark:text-amber-400",
    blue:   "text-blue-700 dark:text-blue-300",
    slate:  "text-slate-500 dark:text-slate-400",
  };
  const hlRow: Record<string, string> = {
    green:  "bg-emerald-50/60 dark:bg-emerald-950/20",
    red:    "bg-red-50/40 dark:bg-red-950/20",
    amber:  "bg-amber-50/60 dark:bg-amber-950/20",
    blue:   "bg-blue-50/60 dark:bg-blue-950/20",
    slate:  "",
  };
  const valColor = highlight ? hlVal[highlight] : (dimmed ? "text-gray-400 dark:text-gray-500" : "text-gray-800 dark:text-gray-200");
  const rowBg = highlight ? hlRow[highlight] : "";
  const labelColor = dimmed
    ? "text-gray-400 dark:text-gray-500 italic"
    : bold
      ? "text-gray-900 dark:text-foreground font-semibold"
      : "text-gray-600 dark:text-gray-400";

  return (
    <div className={`flex items-baseline justify-between py-[3px] px-3 ${rowBg}`}>
      <span className={`text-[12px] leading-tight ${labelColor} ${indent ? "pl-4" : ""} min-w-0 flex-1 pr-4`}>
        {sign && (
          <span className="inline-block w-3 text-center text-gray-400 dark:text-gray-500 mr-1 shrink-0">
            {sign}
          </span>
        )}
        {label}
        {note && (
          <span className="text-[10px] text-gray-400 dark:text-gray-500 ml-1.5 font-normal not-italic">
            {note}
          </span>
        )}
      </span>
      <span className={`text-[13px] tabular-nums shrink-0 ${bold ? "font-bold" : "font-medium"} ${valColor}`}>
        {fmt(value)}
      </span>
    </div>
  );
}

function ASectionDivider({ color }: { color: "emerald" | "slate" | "red" | "blue" | "amber" }) {
  const cls: Record<string, string> = {
    emerald: "border-emerald-300 dark:border-emerald-700",
    slate:   "border-slate-200 dark:border-slate-700",
    red:     "border-red-300 dark:border-red-700",
    blue:    "border-blue-300 dark:border-blue-700",
    amber:   "border-amber-300 dark:border-amber-700",
  };
  return <div className={`border-t ${cls[color]} mx-3`} />;
}


type ReconAggPair = [string, number];
type ReconBillLine = {
  key: string | number;
  billId?: number;
  billNumber?: string;
  primary: string;
  amount: number;
  meta?: string | null;
};

/** Aggregate amount by a string key (staff / referral / category). */
function aggregateByKey<T>(
  rows: T[],
  keyOf: (row: T) => string,
  amountOf: (row: T) => number,
): ReconAggPair[] {
  const map = new Map<string, number>();
  for (const row of rows) {
    const k = keyOf(row) || "Unknown";
    map.set(k, (map.get(k) ?? 0) + amountOf(row));
  }
  return Array.from(map.entries()).sort((a, b) => b[1] - a[1]);
}

const RECON_ACCENT = {
  amber: {
    row: "bg-amber-50/80 dark:bg-amber-950/25",
    label: "text-amber-700 dark:text-amber-400",
    value: "text-amber-600 dark:text-amber-400",
    border: "border-amber-200 dark:border-amber-800",
    divide: "divide-amber-200 dark:divide-amber-800",
    title: "text-amber-700 dark:text-amber-400",
  },
  red: {
    row: "bg-red-50/50 dark:bg-red-950/20",
    label: "text-red-700 dark:text-red-400",
    value: "text-red-600 dark:text-red-400",
    border: "border-red-200 dark:border-red-800",
    divide: "divide-red-200 dark:divide-red-800",
    title: "text-red-700 dark:text-red-400",
  },
  emerald: {
    row: "bg-emerald-50/50 dark:bg-emerald-950/20",
    label: "text-emerald-800 dark:text-emerald-400",
    value: "text-emerald-700 dark:text-emerald-400",
    border: "border-emerald-200 dark:border-emerald-800",
    divide: "divide-emerald-200 dark:divide-emerald-800",
    title: "text-emerald-800 dark:text-emerald-400",
  },
} as const;

type ReconAccent = keyof typeof RECON_ACCENT;

/** Expandable reconciliation line + By Staff / By Referral / Individual Bills panel (mirrors Discounts Given). */
function ExpandableReconRow({
  label,
  value,
  sign,
  note,
  accent,
  expanded,
  onToggle,
  canExpand,
  byStaff,
  byReferral,
  byReferralTitle = "By Referral Doctor",
  individuals,
  emptyHint,
  indent,
}: {
  label: string;
  value: number;
  sign?: "+" | "−" | "=" | "  ";
  note?: string;
  accent: ReconAccent;
  expanded: boolean;
  onToggle: () => void;
  canExpand: boolean;
  byStaff: ReconAggPair[];
  byReferral: ReconAggPair[];
  byReferralTitle?: string;
  individuals: ReconBillLine[];
  emptyHint?: string;
  indent?: boolean;
}) {
  const a = RECON_ACCENT[accent];
  const hasDetail = byStaff.length > 0 || byReferral.length > 0 || individuals.length > 0;
  const clickable = canExpand && (hasDetail || value > 0);
  const slug = label.toLowerCase().replace(/\s+/g, "-");

  return (
    <>
      <div
        className={`flex items-center justify-between py-[3px] px-3 ${a.row} ${clickable ? "cursor-pointer group" : ""}`}
        onClick={() => clickable && onToggle()}
        title={clickable ? "Click to expand drill-down" : undefined}
        data-testid={`recon-expand-${slug}`}
        data-expanded={expanded ? "true" : "false"}
      >
        <span className={`text-[12px] font-semibold ${a.label} ${indent ? "pl-4" : ""} flex items-center gap-1.5 min-w-0 flex-1 pr-2`}>
          {sign && (
            <span className="inline-block w-3 text-center text-gray-400 dark:text-gray-500 mr-1 shrink-0 font-normal">
              {sign}
            </span>
          )}
          {label}
          {note && (
            <span className="text-[10px] font-normal opacity-80 truncate">
              {note}
            </span>
          )}
        </span>
        <div className="flex items-center gap-1.5 shrink-0">
          <span className={`text-[13px] tabular-nums font-bold ${a.value}`}>
            {fmt(value)}
          </span>
          {clickable && (
            expanded
              ? <ChevronUp size={11} className={a.value} />
              : <ChevronDown size={11} className={a.value} />
          )}
        </div>
      </div>

      {canExpand && expanded && hasDetail && (
        <div className={`mx-3 mb-1 border ${a.border} rounded-lg overflow-hidden`} data-testid={`recon-drilldown-${slug}`}>
          {(byStaff.length > 0 || byReferral.length > 0) && (
            <div className={`grid grid-cols-2 ${a.divide} divide-x`}>
              <div className="p-2">
                <p className={`text-[10px] font-bold ${a.title} uppercase tracking-wide mb-1`}>By Staff</p>
                {byStaff.length === 0 ? (
                  <p className="text-[10px] text-muted-foreground italic">—</p>
                ) : byStaff.map(([name, amt]) => (
                  <div key={name} className="flex justify-between items-center py-0.5">
                    <span className="text-[11px] text-gray-600 dark:text-gray-400 truncate">{name}</span>
                    <span className={`text-[11px] tabular-nums font-semibold ${a.value} ml-2 shrink-0`}>{fmt(amt)}</span>
                  </div>
                ))}
              </div>
              <div className="p-2">
                <p className={`text-[10px] font-bold ${a.title} uppercase tracking-wide mb-1`}>{byReferralTitle}</p>
                {byReferral.length === 0 ? (
                  <p className="text-[10px] text-muted-foreground italic">—</p>
                ) : byReferral.map(([doc, amt]) => (
                  <div key={doc} className="flex justify-between items-center py-0.5">
                    <span className="text-[11px] text-gray-600 dark:text-gray-400 truncate">{doc}</span>
                    <span className={`text-[11px] tabular-nums font-semibold ${a.value} ml-2 shrink-0`}>{fmt(amt)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
          {individuals.length > 0 && (
            <div className={`border-t ${a.border} px-2 py-1`}>
              <p className={`text-[10px] font-bold ${a.title} uppercase tracking-wide mb-1`}>
                {byStaff.length || byReferral.length ? "Individual Bills" : "Line Items"}
              </p>
              <div className="max-h-36 overflow-y-auto space-y-0.5">
                {individuals.map((b) => (
                  <div key={b.key} className="flex items-center gap-2 text-[11px]">
                    {b.billId != null && b.billNumber ? (
                      <Link href={`/billing/${b.billId}`} className="text-blue-600 dark:text-blue-400 hover:underline font-medium shrink-0">
                        {b.billNumber}
                      </Link>
                    ) : b.billNumber ? (
                      <span className="font-medium shrink-0 text-gray-700 dark:text-gray-300">{b.billNumber}</span>
                    ) : null}
                    <span className="text-gray-600 dark:text-gray-400 truncate flex-1">{b.primary}</span>
                    <span className={`tabular-nums font-semibold ${a.value} shrink-0`}>{fmt(b.amount)}</span>
                    {b.meta ? (
                      <span className="text-gray-400 dark:text-gray-500 shrink-0 hidden sm:inline">{b.meta}</span>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
      {canExpand && expanded && !hasDetail && (
        <div className="px-3 py-0.5">
          <span className={`text-[10px] italic pl-4 ${a.label} opacity-70`}>
            {emptyHint ?? "No line items for this period"}
          </span>
        </div>
      )}
    </>
  );
}

// ─── Unified Daily Financial Reconciliation Panel (Bloomberg-density) ─────────
//
// Replaces: DailyFinancialReconciliation + "My Billing" card + "My Cashbox" card
//           + DailyReconciliationAndCashFlow table.
//
// FORMULA:
//   Gross Bills Generated (post-discount)
//   + Old Dues Collected
//   = Total Revenue Activity
//   − Cancelled Bills (cancelled BY this staff today — any original bill date)
//   − Today's Refunds (excluding auto-refunds on bills this staff cancelled)
//   − Outstanding Dues
//   = Collectible Amount
//   − Digital Collection (net of digital refunds)   → went to bank
//   − Cash Expenses (approved by this staff)         → physically paid out
//   = Expected Physical Cash in Counter
//
//   Target: expectedCash should equal physicalCashInHand = cashIn − cashRefunded − cashExpenses
//   (the backend's authoritative, always-correct figure — same value shown by the
//   "Expected Physical Cash" KPI card). Everything above it is a from-billing
//   cross-check, not a second source of truth; if it ever disagrees with
//   physicalCashInHand, that's a bug in this cross-check, not a real cash
//   shortage — treat physicalCashInHand as correct.
//
//   One disagreement is not a bug. A return made on a LATER day against a bill
//   raised inside this period shrinks the billing side here while the money leaves
//   the drawer of whoever paid it out today. Owner ruling 2026-12-06: that figure
//   stays, because it is the only signal that a back-date return happened at all —
//   so it is labelled, never netted. See lib/backdatedReturnLabels.ts.
//
//   OWNERSHIP: cancellation belongs to whoever cancelled (cancelledByName),
//   not whoever created the bill. Vijay creates+collects ₹3400; Abinash
//   cancels and pays the refund → Abinash's Cancelled Bills / expected cash,
//   not Vijay's. An old bill cancelled today also hits the canceller's today.
//   Same rule for partial test cancel (REFUND (test cancel)): restore creator
//   gross by the refund amount; canceller takes cancelledAmount + excluded refund.
//
// ATTRIBUTION RULE (confirmed correct in backend):
//   cashIn          = SUM(payments.amount > 0) WHERE recordedByName = thisStaff
//   cashRefunded    = SUM(abs(payments.amount < 0)) WHERE recordedByName = thisStaff
//   cashExpenses    = SUM(expenses.amount) WHERE approved_by = thisStaff
//   Staff B's refund on Staff A's bill → deducted from Staff B's expectedCash, NOT Staff A's.
//   This is the correct business rule and is already implemented in the backend.

function UnifiedReconciliationPanel({
  summary: s,
  byMethod,
  discountBills,
  duesBills,
  outstandingBills,
  cancelledByMe,
  refunds,
  laterReturns,
  cashExpenseItems,
  isOwner,
  exportConfig,
  staffName,
  periodLabel,
}: {
  summary: MyDailySummarySummary;
  byMethod: Record<string, number>;
  discountBills: MyDailySummaryData["discountBills"];
  duesBills: MyDailySummaryData["duesBills"];
  outstandingBills: MyDailySummaryData["outstandingBills"];
  cancelledByMe: MyDailySummaryData["cancelledByMe"];
  refunds: MyDailySummaryData["refunds"];
  laterReturns: NonNullable<MyDailySummaryData["laterReturns"]>;
  cashExpenseItems: NonNullable<MyDailySummaryData["cashExpenseItems"]>;
  isOwner: boolean;
  exportConfig: ExportConfig | null;
  staffName: string;
  periodLabel: string;
}) {
  const [digitalExpanded, setDigitalExpanded] = useState(false);
  const [discountExpanded, setDiscountExpanded] = useState(false);
  const [duesExpanded, setDuesExpanded] = useState(false);
  const [cancelledExpanded, setCancelledExpanded] = useState(false);
  const [refundsExpanded, setRefundsExpanded] = useState(false);
  const [outstandingExpanded, setOutstandingExpanded] = useState(false);
  const [expensesExpanded, setExpensesExpanded] = useState(false);

  // Cancelled Bills = bills this staff cancelled today (any original date).
  // Refunds on those same bills are excluded so cancel+auto-refund is one hit.
  const { cancelled, refundsExcluded: refundsExcludedFromCollectible, refundsForCollectible, collectibleLocal } = collectibleParts(s);
  const collectible    = s.collectible ?? collectibleLocal;
  const netDigital     = s.digitalIn - s.digitalRefunded;
  const expectedCash   = collectible - netDigital - s.cashExpenses;
  // expectedCash ≡ s.physicalCashInHand = cashIn − cashRefunded − cashExpenses
  // The billing-side calculation and the payment-side calculation converge here.
  const mismatch       = expectedCash - s.physicalCashInHand;
  const balanced       = Math.abs(mismatch) <= 0.01;

  // What the amber figure is made of. This reads `mismatch` and changes nothing:
  // a labelled difference and an unlabelled one are the same rupees. The owner
  // keeps the figure on purpose — it is how a back-date return becomes visible on
  // a day that has already closed — so the job here is to say which returns caused
  // it and how much of it could possibly be cash missing from a counter.
  const returnStory = useMemo(
    () => explainBackdatedReturns(laterReturns, mismatch),
    [laterReturns, mismatch],
  );

  const simpleLedger = useMemo(() => buildReconciliationLedger({
    staffName,
    periodLabel,
    grossBilledIncludingCancelled: s.grossBilledIncludingCancelled,
    oldDuesCollected: s.duesCollectedTotal,
    cancelledAmount: s.cancelledAmount,
    cashRefunded: s.cashRefunded,
    digitalRefunded: s.digitalRefunded,
    refundsOnBillsCancelledByMe: s.refundsOnBillsCancelledByMe ?? s.refundsOnCancelledBillsCreatedInPeriod,
    outstanding: s.outstanding,
    digitalIn: s.digitalIn,
    cashIn: s.cashIn,
    cashExpenses: s.cashExpenses,
    physicalCashInHand: s.physicalCashInHand,
  }), [s, staffName, periodLabel]);

  const [simpleExpanded, setSimpleExpanded] = useState(false);

  // ── Digital method split for the collapsible row ──────────────────────────
  const digitalMethods = Object.entries(byMethod)
    .filter(([m]) => !["cash"].includes(m.toLowerCase()))
    .sort(([, a], [, b]) => b - a);

  // ── Discount aggregates for the drill-down ────────────────────────────────
  const discountTotal = s.discountsGiven;
  const discountPct   = s.grossBilledIncludingCancelled > 0
    ? ((discountTotal / (s.grossBilledIncludingCancelled + discountTotal)) * 100).toFixed(1)
    : "0.0";

  // Per-staff discount (owner only)
  const byStaffDiscount = useMemo(() => {
    if (!isOwner || !discountBills.length) return [];
    return aggregateByKey(discountBills, (b) => b.createdByName ?? "Unknown", (b) => b.discountGiven);
  }, [discountBills, isOwner]);

  // Per-doctor discount (owner only)
  const byDoctorDiscount = useMemo(() => {
    if (!isOwner || !discountBills.length) return [];
    return aggregateByKey(discountBills, (b) => b.referringDoctor ?? "No referral", (b) => b.discountGiven);
  }, [discountBills, isOwner]);

  const cancelledIds = useMemo(() => new Set(cancelledByMe.map((c) => c.id)), [cancelledByMe]);

  // Refunds that count toward collectible (exclude cancel-linked auto-refunds).
  const refundsForPanel = useMemo(() => {
    return refunds
      .filter((r) => !cancelledIds.has(r.billId))
      .map((r) => ({ ...r, absAmount: Math.abs(Number(r.amount)) }));
  }, [refunds, cancelledIds]);

  // How much of this staff's refund total is money somebody else collected on an
  // earlier day. Read off the server's badge, not recomputed from dates.
  const backdatedRefunds = useMemo(
    () => refundsForPanel.filter((r) => r.backdatedReturn),
    [refundsForPanel],
  );
  const backdatedRefundCount = backdatedRefunds.length;
  const backdatedRefundAmount = backdatedRefunds.reduce((t, r) => t + r.absAmount, 0);

  const duesByStaff = useMemo(
    () => (isOwner ? aggregateByKey(duesBills, (b) => b.createdByName ?? "Unknown", (b) => b.duesCollected) : []),
    [duesBills, isOwner],
  );
  const duesByDoctor = useMemo(
    () => (isOwner ? aggregateByKey(duesBills, (b) => b.referringDoctor ?? "No referral", (b) => b.duesCollected) : []),
    [duesBills, isOwner],
  );
  const cancelledByStaff = useMemo(
    () => (isOwner
      ? aggregateByKey(cancelledByMe, (b) => b.cancelledByName ?? b.originalCreator ?? "Unknown", (b) => b.totalAmount)
      : []),
    [cancelledByMe, isOwner],
  );
  const cancelledByDoctor = useMemo(
    () => (isOwner
      ? aggregateByKey(cancelledByMe, (b) => b.referringDoctor ?? "No referral", (b) => b.totalAmount)
      : []),
    [cancelledByMe, isOwner],
  );
  const refundsByStaff = useMemo(
    () => (isOwner ? aggregateByKey(refundsForPanel, (b) => b.recordedBy ?? "Unknown", (b) => b.absAmount) : []),
    [refundsForPanel, isOwner],
  );
  const refundsByDoctor = useMemo(
    () => (isOwner
      ? aggregateByKey(refundsForPanel, (b) => b.referringDoctor ?? "No referral", (b) => b.absAmount)
      : []),
    [refundsForPanel, isOwner],
  );
  const outstandingByStaff = useMemo(
    () => (isOwner ? aggregateByKey(outstandingBills, (b) => b.createdByName ?? "Unknown", (b) => b.outstanding) : []),
    [outstandingBills, isOwner],
  );
  const outstandingByDoctor = useMemo(
    () => (isOwner
      ? aggregateByKey(outstandingBills, (b) => b.referringDoctor ?? "No referral", (b) => b.outstanding)
      : []),
    [outstandingBills, isOwner],
  );
  const expensesByStaff = useMemo(
    () => (isOwner ? aggregateByKey(cashExpenseItems, (b) => b.approvedBy ?? "Unknown", (b) => b.amount) : []),
    [cashExpenseItems, isOwner],
  );
  const expensesByCategory = useMemo(
    () => aggregateByKey(cashExpenseItems, (b) => b.category || "Uncategorized", (b) => b.amount),
    [cashExpenseItems],
  );

  return (
    <div className="bg-white dark:bg-card border border-gray-200 dark:border-card-border rounded-xl shadow-sm overflow-hidden">

      {/* ── Header ── */}
      <div className="px-4 py-2.5 bg-gradient-to-r from-slate-800 to-slate-900 flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2">
          <Calculator size={14} className="text-amber-400 shrink-0" />
          <span className="text-[13px] font-bold text-white tracking-wide uppercase">
            Daily Financial Reconciliation
          </span>
        </div>
        <div className="flex items-center gap-3">
          {/* Export toolbar — compact variant for panel header */}
          <SummaryExportToolbar
            config={exportConfig}
            emailEndpoint="/api/dashboard/my-daily-summary/send-email"
            compact
          />
          {/* Balance status badge */}
          {balanced ? (
            <span className="flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-500/25 text-emerald-300 text-[11px] font-bold shrink-0">
              <CheckCircle2 size={10} /> Balanced · ₹0
            </span>
          ) : (
            <span
              className="flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-red-500/25 text-red-300 text-[11px] font-bold shrink-0"
              data-testid="cash-mismatch-badge"
              title={returnStory.count > 0 ? `${returnStory.headline}. ${returnStory.verify}` : "Expected Cash ≠ Actual Cash"}
            >
              <AlertTriangle size={10} />
              {mismatch > 0 ? "Surplus" : "Short"} ₹{Math.abs(mismatch).toFixed(0)}
              {returnStory.count > 0 && (
                <span className="font-semibold normal-case tracking-normal opacity-80">
                  · {returnStory.count} return{returnStory.count > 1 ? "s" : ""} on later days
                </span>
              )}
            </span>
          )}
        </div>
      </div>

      {/* ── Mismatch alert strip ──
          The figure itself is never repaired here. Owner ruling 2026-12-06: a return
          made on a later day must keep showing on the closed day it refunds, because
          that difference is the only signal that a back-date return happened. What
          this adds is which returns they were, and how much of the difference could
          possibly be money missing from a counter. */}
      {!balanced && (
        <div
          data-testid="cash-mismatch-alert"
          className={`px-4 py-1.5 border-b flex items-start gap-2 ${
            returnStory.count > 0 && returnStory.counterClear
              ? "bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800"
              : "bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800"
          }`}
        >
          <AlertTriangle
            size={12}
            className={`shrink-0 mt-0.5 ${
              returnStory.count > 0 && returnStory.counterClear
                ? "text-amber-600 dark:text-amber-400"
                : "text-red-600 dark:text-red-400"
            }`}
          />
          <div className="min-w-0">
            <span
              className={`block text-[12px] font-semibold ${
                returnStory.count > 0 && returnStory.counterClear
                  ? "text-amber-700 dark:text-amber-300"
                  : "text-red-700 dark:text-red-300"
              }`}
            >
              Expected Cash ≠ Actual Cash
              {returnStory.count > 0
                ? ` — ${returnStory.headline}`
                : " — verify counter before close"}
            </span>
            {returnStory.count > 0 && (
              <>
                <span className="block text-[11px] text-gray-600 dark:text-gray-400 mt-0.5">
                  {returnStory.verify}
                </span>
                <span className="block text-[11px] font-semibold tabular-nums text-gray-700 dark:text-gray-300 mt-0.5">
                  {returnStory.splitLine}
                </span>
                {returnStory.lines.map((line) => (
                  <span key={line} className="block text-[10px] text-gray-500 dark:text-gray-400 tabular-nums">
                    · {line}
                  </span>
                ))}
              </>
            )}
          </div>
        </div>
      )}

      <div className="py-1">

        {/* ══ SECTION A: BILLING ══════════════════════════════════════════════ */}
        <div className="px-3 pt-1 pb-0.5">
          <span className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest">
            Billing
          </span>
        </div>

        <ARow
          label="Gross Bills Generated"
          value={s.grossBilledIncludingCancelled}
          note="post-discount"
          bold
        />

        {/* Discounts — prominent amber KPI */}
        <div
          className="flex items-center justify-between py-[3px] px-3 bg-amber-50/80 dark:bg-amber-950/25 cursor-pointer group"
          onClick={() => isOwner && setDiscountExpanded((e) => !e)}
          title={isOwner ? "Click to expand discount drill-down" : undefined}
        >
          <span className="text-[12px] text-amber-700 dark:text-amber-400 font-semibold pl-4 flex items-center gap-1.5">
            <Tag size={10} className="shrink-0" />
            Discounts Given
            <span className="text-[10px] font-normal text-amber-500">
              ({discountPct}% of gross)
            </span>
            <span className="text-[10px] font-normal text-amber-500 ml-1">
              · informational only — already deducted in bill totals
            </span>
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <span className="text-[13px] tabular-nums font-bold text-amber-600 dark:text-amber-400">
              {fmt(discountTotal)}
            </span>
            {isOwner && (
              discountExpanded
                ? <ChevronUp size={11} className="text-amber-500" />
                : <ChevronDown size={11} className="text-amber-500" />
            )}
          </div>
        </div>

        {/* Discount drill-down — owner / admin only */}
        {isOwner && discountExpanded && discountBills.length > 0 && (
          <div className="mx-3 mb-1 border border-amber-200 dark:border-amber-800 rounded-lg overflow-hidden">
            <div className="grid grid-cols-2 divide-x divide-amber-200 dark:divide-amber-800">
              {/* By staff */}
              <div className="p-2">
                <p className="text-[10px] font-bold text-amber-700 dark:text-amber-400 uppercase tracking-wide mb-1">By Staff</p>
                {byStaffDiscount.map(([name, amt]) => (
                  <div key={name} className="flex justify-between items-center py-0.5">
                    <span className="text-[11px] text-gray-600 dark:text-gray-400 truncate">{name}</span>
                    <span className="text-[11px] tabular-nums font-semibold text-amber-600 dark:text-amber-400 ml-2 shrink-0">{fmt(amt)}</span>
                  </div>
                ))}
              </div>
              {/* By referral doctor */}
              <div className="p-2">
                <p className="text-[10px] font-bold text-amber-700 dark:text-amber-400 uppercase tracking-wide mb-1">By Referral Doctor</p>
                {byDoctorDiscount.map(([doc, amt]) => (
                  <div key={doc} className="flex justify-between items-center py-0.5">
                    <span className="text-[11px] text-gray-600 dark:text-gray-400 truncate">{doc}</span>
                    <span className="text-[11px] tabular-nums font-semibold text-amber-600 dark:text-amber-400 ml-2 shrink-0">{fmt(amt)}</span>
                  </div>
                ))}
              </div>
            </div>
            <div className="border-t border-amber-200 dark:border-amber-800 px-2 py-1">
              <p className="text-[10px] font-bold text-amber-700 dark:text-amber-400 uppercase tracking-wide mb-1">Individual Bills</p>
              <div className="max-h-36 overflow-y-auto space-y-0.5">
                {discountBills.map((b) => (
                  <div key={b.billId} className="flex items-center gap-2 text-[11px]">
                    <Link href={`/billing/${b.billId}`} className="text-blue-600 dark:text-blue-400 hover:underline font-medium shrink-0">
                      {b.billNumber}
                    </Link>
                    <span className="text-gray-600 dark:text-gray-400 truncate flex-1">{b.patientName}</span>
                    <span className="tabular-nums font-semibold text-amber-600 dark:text-amber-400 shrink-0">{fmt(b.discountGiven)}</span>
                    {b.discountReason && (
                      <span className="text-gray-400 dark:text-gray-500 shrink-0 hidden sm:inline">{b.discountReason}</span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
        {!isOwner && discountBills.length > 0 && (
          <div className="px-3 py-0.5">
            <span className="text-[10px] text-amber-500 dark:text-amber-600 italic pl-4">
              Detailed breakdown visible to Owner / Admin only
            </span>
          </div>
        )}

        <ExpandableReconRow
          label="Old Dues Collected"
          value={s.duesCollectedTotal}
          sign="+"
          note="· payments on prior-day bills"
          accent="emerald"
          expanded={duesExpanded}
          onToggle={() => setDuesExpanded((e) => !e)}
          canExpand={isOwner || duesBills.length > 0}
          byStaff={duesByStaff}
          byReferral={duesByDoctor}
          individuals={duesBills.map((b) => ({
            key: b.billId,
            billId: b.billId,
            billNumber: b.billNumber,
            primary: b.patientName,
            amount: b.duesCollected,
            meta: b.referringDoctor,
          }))}
          indent
        />

        <ASectionDivider color="emerald" />
        <ARow label="Total Revenue Activity" value={s.grossBilledIncludingCancelled + s.duesCollectedTotal} sign="=" bold highlight="green" />

        {/* ══ SECTION B: DEDUCTIONS ══════════════════════════════════════════ */}
        <div className="px-3 pt-2 pb-0.5">
          <span className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest">
            Deductions
          </span>
        </div>

        <ExpandableReconRow
          label="Cancelled Bills"
          value={cancelled}
          sign="−"
          note="· cancelled today (incl. older bills)"
          accent="red"
          expanded={cancelledExpanded}
          onToggle={() => setCancelledExpanded((e) => !e)}
          canExpand={isOwner || cancelledByMe.length > 0}
          byStaff={cancelledByStaff}
          byReferral={cancelledByDoctor}
          individuals={cancelledByMe.map((b) => ({
            key: b.id,
            billId: b.id,
            billNumber: b.billNumber,
            primary: b.patientName ?? b.originalCreator,
            amount: b.totalAmount,
            meta: b.referringDoctor ?? `Created by ${b.originalCreator}`,
          }))}
          indent
        />
        <ExpandableReconRow
          label="Refunds"
          value={refundsForCollectible}
          sign="−"
          note={
            [
              refundsExcludedFromCollectible > 0
                ? `· excl. ${fmt(refundsExcludedFromCollectible)} already in Cancelled`
                : "· not already in Cancelled Bills",
              backdatedRefundCount > 0
                ? `· ${backdatedRefundCount} of them, totalling ${fmt(backdatedRefundAmount)}, collected by someone else on an earlier day`
                : "",
            ].filter(Boolean).join(" ")
          }
          accent="red"
          expanded={refundsExpanded}
          onToggle={() => setRefundsExpanded((e) => !e)}
          canExpand={isOwner || refundsForPanel.length > 0}
          byStaff={refundsByStaff}
          byReferral={refundsByDoctor}
          individuals={refundsForPanel.map((r) => ({
            key: r.id,
            billId: r.billId,
            billNumber: r.billNumber ?? `#${r.billId}`,
            primary: r.patientName ?? r.recordedBy ?? "Refund",
            amount: r.absAmount,
            meta: returnOriginLabel(r) ? `${r.method} · ${returnOriginLabel(r)}` : r.method,
          }))}
          indent
        />
        <ExpandableReconRow
          label="Outstanding Dues"
          value={s.outstanding}
          sign="−"
          note="· balance on today's bills"
          accent="red"
          expanded={outstandingExpanded}
          onToggle={() => setOutstandingExpanded((e) => !e)}
          canExpand={isOwner || outstandingBills.length > 0}
          byStaff={outstandingByStaff}
          byReferral={outstandingByDoctor}
          individuals={outstandingBills.map((b) => ({
            key: b.billId,
            billId: b.billId,
            billNumber: b.billNumber,
            primary: b.patientName,
            amount: b.outstanding,
            meta: b.referringDoctor,
          }))}
          indent
        />


        <ASectionDivider color="blue" />
        <ARow label="Collectible Amount" value={collectible} sign="=" bold highlight="blue" />
        <p className="px-3 pb-1 text-[10px] text-muted-foreground leading-snug">
          Cancellation belongs to whoever cancelled, not whoever created the bill. Cash and refunds follow who recorded them.
        </p>

        {/* ══ SECTION C: COLLECTION SPLIT ════════════════════════════════════ */}
        <div className="px-3 pt-2 pb-0.5">
          <span className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest">
            Collection
          </span>
        </div>

        {/* Digital Collection — single row with expand toggle */}
        <div
          className="flex items-center justify-between py-[3px] px-3 cursor-pointer hover:bg-gray-50 dark:hover:bg-muted/10"
          onClick={() => setDigitalExpanded((e) => !e)}
        >
          <span className="text-[12px] text-gray-600 dark:text-gray-400 pl-4 flex items-center gap-1.5 min-w-0 flex-1">
            <span className="inline-block w-3 text-center text-gray-400 mr-1">−</span>
            Digital Collection
            <span className="text-[10px] text-gray-400 ml-1">
              (net · UPI / Card / Online)
            </span>
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <span className="text-[13px] tabular-nums font-medium text-gray-800 dark:text-gray-200">
              {fmt(netDigital)}
            </span>
            {digitalExpanded
              ? <ChevronUp size={11} className="text-gray-400" />
              : <ChevronDown size={11} className="text-gray-400" />
            }
          </div>
        </div>

        {/* Digital split — only when expanded */}
        {digitalExpanded && (
          <div className="mx-3 mb-1 border border-gray-200 dark:border-card-border rounded-md overflow-hidden">
            {digitalMethods.filter(([, v]) => Math.abs(v) > 0).map(([method, value]) => (
              <div key={method} className="flex items-center justify-between px-3 py-0.5 border-b border-gray-100 dark:border-gray-800 last:border-0">
                <span className="text-[11px] text-gray-500 dark:text-gray-400 capitalize">{method}</span>
                <span className="text-[11px] tabular-nums font-medium text-gray-700 dark:text-gray-300">{fmt(value)}</span>
              </div>
            ))}
            {s.digitalRefunded > 0 && (
              <div className="flex items-center justify-between px-3 py-0.5 bg-red-50/40 dark:bg-red-950/10">
                <span className="text-[11px] text-red-500 dark:text-red-400">Digital Refunds</span>
                <span className="text-[11px] tabular-nums font-medium text-red-600 dark:text-red-400">−{fmt(s.digitalRefunded)}</span>
              </div>
            )}
            <div className="flex items-center justify-between px-3 py-0.5 bg-gray-50 dark:bg-muted/20 font-semibold">
              <span className="text-[11px] text-gray-700 dark:text-gray-300">Net Digital</span>
              <span className="text-[11px] tabular-nums text-gray-800 dark:text-gray-200">{fmt(netDigital)}</span>
            </div>
          </div>
        )}

        <ExpandableReconRow
          label="Cash Expenses"
          value={s.cashExpenses}
          sign="−"
          note="· cash paid out by this staff"
          accent="red"
          expanded={expensesExpanded}
          onToggle={() => setExpensesExpanded((e) => !e)}
          canExpand={isOwner || cashExpenseItems.length > 0}
          byStaff={expensesByStaff}
          byReferral={expensesByCategory}
          byReferralTitle="By Category"
          individuals={cashExpenseItems.map((e) => ({
            key: e.expenseId,
            billNumber: e.expenseId,
            primary: e.description || e.category,
            amount: e.amount,
            meta: e.paidTo ? `Paid to ${e.paidTo}` : e.approvedBy,
          }))}
          indent
        />

        {/* ══ FINAL: EXPECTED CASH ════════════════════════════════════════════ */}
        <ASectionDivider color="slate" />
        <div className={`flex items-center justify-between py-2 px-3 ${balanced ? "bg-emerald-50 dark:bg-emerald-950/20" : "bg-red-50 dark:bg-red-950/20"}`}>
          <span className="text-[13px] font-bold text-gray-900 dark:text-foreground">
            Expected Physical Cash in Counter
            <span className="block text-[10px] font-normal text-gray-500 dark:text-gray-400 mt-0.5">
              Calendar day (IST) · Cash In − Cash Refunds − Cash Expenses — not the shift drawer total below
            </span>
          </span>
          <div className="text-right shrink-0">
            <span className={`text-[18px] font-extrabold tabular-nums ${balanced ? "text-emerald-700 dark:text-emerald-400" : "text-red-700 dark:text-red-400"}`}>
              {fmt(expectedCash)}
            </span>
            {!balanced && (
              <span className="block text-[11px] tabular-nums font-semibold text-red-600 dark:text-red-400 mt-0.5">
                {mismatch > 0 ? "+" : "−"}₹{Math.abs(mismatch).toFixed(0)} vs payment records
              </span>
            )}
            {!balanced && returnStory.count > 0 && (
              <span
                className="block text-[10px] font-semibold text-amber-700 dark:text-amber-400 mt-0.5"
                data-testid="cash-mismatch-split"
              >
                {returnStory.splitLine || `${returnStory.count} later-day return${returnStory.count > 1 ? "s" : ""}`}
              </span>
            )}
          </div>
        </div>

      </div>

      {/* ── Simple handwritten-style ledger (print / export via Simple buttons) ── */}
      <div className="border-t border-gray-200 dark:border-card-border">
        <button
          type="button"
          className="w-full px-4 py-2 flex items-center justify-between text-left bg-amber-50/60 dark:bg-amber-950/20 hover:bg-amber-50 dark:hover:bg-amber-950/30"
          onClick={() => setSimpleExpanded((e) => !e)}
        >
          <span className="text-[11px] font-bold text-amber-800 dark:text-amber-300 uppercase tracking-wide">
            Simple Ledger (handwritten formula)
          </span>
          {simpleExpanded ? <ChevronUp size={12} className="text-amber-600" /> : <ChevronDown size={12} className="text-amber-600" />}
        </button>
        {simpleExpanded && (
          <div className="px-4 py-3 bg-white dark:bg-card space-y-1.5 text-[12px] font-mono">
            <div className="flex justify-between"><span>Bills (after discount)</span><span className="font-bold tabular-nums">{fmt(simpleLedger.grossBills)}</span></div>
            <div className="flex justify-between text-emerald-700 dark:text-emerald-400"><span>+ Old dues collected</span><span className="font-bold tabular-nums">{fmt(simpleLedger.oldDuesCollected)}</span></div>
            <div className="border-t border-dashed border-gray-300 my-1" />
            <div className="flex justify-between font-bold bg-slate-100 dark:bg-slate-800 px-2 py-0.5 rounded"><span>TOTAL</span><span className="tabular-nums">{fmt(simpleLedger.revenueTotal)}</span></div>
            <div className="flex justify-between text-red-700 dark:text-red-400">
              <span>− Cancel / Refund / Outstanding</span>
              <span className="font-bold tabular-nums">{fmt(simpleLedger.deductionsTotal)}</span>
            </div>
            <div className="text-[10px] text-gray-500 pl-2">
              ({fmt(simpleLedger.cancelled)} + {fmt(simpleLedger.refundsForCollectible)} + {fmt(simpleLedger.outstanding)})
            </div>
            <div className="flex justify-between font-bold bg-slate-100 dark:bg-slate-800 px-2 py-0.5 rounded"><span>COLLECTIBLE</span><span className="tabular-nums">{fmt(simpleLedger.collectible)}</span></div>
            <div className="flex justify-between text-blue-700 dark:text-blue-400"><span>− UPI / Digital (net)</span><span className="font-bold tabular-nums">{fmt(simpleLedger.digitalNet)}</span></div>
            <div className="border-t-2 border-slate-800 dark:border-slate-200 my-1" />
            <div className="flex justify-between font-extrabold text-base bg-slate-900 text-emerald-300 px-2 py-1 rounded">
              <span>CASH IN COUNTER</span>
              <span className="tabular-nums">{fmt(simpleLedger.physicalCashInHand)}</span>
            </div>
            <p className="text-[10px] text-gray-500 pt-1">
              Cashbox: {fmt(simpleLedger.cashReceived)} − {fmt(simpleLedger.cashRefunded)} − {fmt(simpleLedger.cashExpenses)} = {fmt(simpleLedger.physicalCashInHand)}
            </p>
            {Math.abs(simpleLedger.commonStaffMistake - simpleLedger.physicalCashInHand) > 0.01 && (
              <div className="mt-2 rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/30 px-2 py-1.5 text-[10px] text-amber-900 dark:text-amber-200">
                <strong>Common mistake:</strong> Cash+Digital−Refund−Outstanding = {fmt(simpleLedger.commonStaffMistake)} — this is <em>not</em> cash in counter.
                Outstanding is unpaid bill balance; do not subtract it again after totalling collections.
              </div>
            )}
          </div>
        )}
      </div>

      {/* ── Attribution footnote ── */}
      <div className="px-4 py-1.5 bg-slate-50 dark:bg-slate-900/20 border-t border-gray-100 dark:border-card-border">
        <p className="text-[10px] text-gray-400 dark:text-gray-500 leading-tight">
          Cash accountability: refunds and expenses are attributed to the staff member who <em>performed</em> them, not the original bill creator.
          Billing metrics follow the bill creator.
        </p>
      </div>
    </div>
  );
}


// ─── Daily Financial Reconciliation (REMOVED — replaced by UnifiedReconciliationPanel) ───────
// ─── DailyReconciliationAndCashFlow (REMOVED — merged into UnifiedReconciliationPanel) ──────
// ─── Warning Chips ────────────────────────────────────────────────────────────


// ─── Warning Chips ────────────────────────────────────────────────────────────

function DrawerChips({ status }: { status: DrawerStatus | undefined }) {
  if (!status) return null;

  const chips: { label: string; bg: string; text: string; icon: React.ElementType }[] = [];

  if (status.drawerStatus === "open") {
    chips.push({ label: "Drawer Open", bg: "bg-blue-100 dark:bg-blue-900/40", text: "text-blue-700 dark:text-blue-300", icon: Clock });
  }
  if (status.drawerStatus === "balanced") {
    chips.push({ label: "Drawer Balanced", bg: "bg-green-100 dark:bg-green-900/40", text: "text-green-700 dark:text-green-300", icon: CheckCircle2 });
  }
  if (status.drawerStatus === "not_physically_verified") {
    chips.push({ label: "Not Physically Verified", bg: "bg-amber-100 dark:bg-amber-900/40", text: "text-amber-800 dark:text-amber-200", icon: AlertTriangle });
  }
  if (status.drawerStatus === "mismatch") {
    chips.push({ label: "Cash Mismatch", bg: "bg-red-100 dark:bg-red-900/40", text: "text-red-700 dark:text-red-300", icon: AlertTriangle });
  }
  if (status.cashVariance !== null && status.cashVariance !== 0 && status.drawerStatus !== "open") {
    chips.push({ label: "Cash Mismatch", bg: "bg-red-100 dark:bg-red-900/40", text: "text-red-700 dark:text-red-300", icon: AlertTriangle });
  }
  if (status.digitalVariance !== null && status.digitalVariance !== 0 && status.drawerStatus !== "open") {
    chips.push({ label: "Digital Mismatch", bg: "bg-orange-100 dark:bg-orange-900/40", text: "text-orange-700 dark:text-orange-300", icon: AlertTriangle });
  }
  if (
    status.drawerStatus === "closed"
    || status.drawerStatus === "balanced"
    || status.drawerStatus === "not_physically_verified"
  ) {
    chips.push({ label: "Day Closed", bg: "bg-emerald-100 dark:bg-emerald-900/40", text: "text-emerald-700 dark:text-emerald-300", icon: Lock });
  }
  if (status.drawerStatus === "open") {
    chips.push({ label: "Close Pending", bg: "bg-amber-100 dark:bg-amber-900/40", text: "text-amber-700 dark:text-amber-300", icon: AlertTriangle });
  }
  if (status.drawerStatus === "approved") {
    chips.push({ label: "Mismatch Approved", bg: "bg-amber-100 dark:bg-amber-900/40", text: "text-amber-700 dark:text-amber-300", icon: ShieldCheck });
  }

  // Deduplicate by label
  const seen = new Set<string>();
  const unique = chips.filter((c) => { if (seen.has(c.label)) return false; seen.add(c.label); return true; });

  if (unique.length === 0) return null;

  return (
    <div className="flex flex-wrap gap-2">
      {unique.map((chip) => {
        const ChipIcon = chip.icon;
        return (
          <span key={chip.label} className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold ${chip.bg} ${chip.text}`}>
            <ChipIcon size={11} />
            {chip.label}
          </span>
        );
      })}
    </div>
  );
}

// ─── Post-Closure Activity (loud ribbon; tables collapsed by default) ────────

// ─── Unified Activity Log (replaces Control Logs + Bill Activity by Me) ───────

type ActivityTab = "bill-edits" | "referral-edits" | "reprints" | "voucher-edits" | "cancellations" | "refunds";

function MyActivityLog({ data }: { data: MyDailySummaryData | undefined }) {
  const [tab, setTab] = useState<ActivityTab>("bill-edits");
  if (!data) return null;

  const billEdits = data.billEdits ?? [];
  const referralEdits = data.referralEdits ?? [];
  const reprintEdits = data.reprintEdits ?? [];
  const voucherEdits = data.voucherEdits ?? [];
  const cancellations = data.cancelledByMe ?? [];
  const refunds = data.refunds ?? [];
  const totalActivity =
    billEdits.length + referralEdits.length + reprintEdits.length +
    voucherEdits.length + cancellations.length + refunds.length;

  if (totalActivity === 0) return (
    <div className="bg-white dark:bg-card border border-gray-200 dark:border-card-border rounded-xl p-5 text-sm text-gray-500 text-center">
      No bill edits, reprints, cancellations, or refunds in this period.
    </div>
  );

  const tabs: { id: ActivityTab; label: string; count: number }[] = [
    { id: "bill-edits", label: "Bill Edits", count: billEdits.length },
    { id: "referral-edits", label: "Referral Name edit", count: referralEdits.length },
    { id: "reprints", label: "Reprints", count: reprintEdits.length },
    { id: "voucher-edits", label: "Voucher Edits", count: voucherEdits.length },
    { id: "cancellations", label: "Cancellations", count: cancellations.length },
    { id: "refunds", label: "Refunds", count: refunds.length },
  ];

  return (
    <div className="bg-white dark:bg-card border border-gray-200 dark:border-card-border rounded-xl shadow-sm overflow-hidden">
      <div className="px-4 py-3 border-b border-gray-100 dark:border-card-border flex items-center justify-between">
        <h3 className="text-sm font-bold text-gray-900 dark:text-foreground flex items-center gap-2">
          <FileEdit size={14} className="text-purple-600" /> My Activity Log
          <span className="text-xs font-normal text-gray-500 ml-1">— selected calendar dates (IST, midnight–midnight)</span>
        </h3>
        <span className="text-xs font-bold text-gray-500">{totalActivity} total</span>
      </div>
      <div className="flex border-b border-gray-100 dark:border-card-border overflow-x-auto">
        {tabs.map((t) => (
          <button key={t.id} onClick={() => setTab(t.id)}
            className={`px-4 py-2.5 text-xs font-semibold border-b-2 transition-colors whitespace-nowrap ${tab === t.id ? "border-primary text-primary" : "border-transparent text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-foreground"}`}>
            {t.label}
            {t.count > 0 && (
              <span className={`ml-1.5 px-1.5 py-0.5 rounded-full text-[10px] font-bold ${tab === t.id ? "bg-primary/10 text-primary" : "bg-gray-100 dark:bg-muted text-gray-600"}`}>
                {t.count}
              </span>
            )}
          </button>
        ))}
      </div>
      <div className="max-h-80 overflow-y-auto">
        {/* Bill Edits — rich table */}
        {tab === "bill-edits" && (
          billEdits.length === 0 ? (
            <p className="px-4 py-6 text-sm text-gray-500 text-center">No bill edits in this period.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-gray-50 dark:bg-muted/30 sticky top-0">
                  <tr>
                    <th className="px-3 py-2 text-left font-semibold text-gray-700 dark:text-gray-300 whitespace-nowrap">Bill #</th>
                    <th className="px-3 py-2 text-left font-semibold text-gray-700 dark:text-gray-300 whitespace-nowrap">Type</th>
                    <th className="px-3 py-2 text-left font-semibold text-gray-700 dark:text-gray-300">Old → New</th>
                    <th className="px-3 py-2 text-left font-semibold text-gray-700 dark:text-gray-300">Reason</th>
                    <th className="px-3 py-2 text-left font-semibold text-gray-700 dark:text-gray-300 whitespace-nowrap">Time</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-card-border">
                  {billEdits.map((e) => (
                    <tr key={e.id} className="hover:bg-purple-50/50 dark:hover:bg-muted/20">
                      <td className="px-3 py-2 font-semibold whitespace-nowrap">
                        <Link href={`/billing/${e.billId}`} className="text-primary hover:underline">{e.billNumber}</Link>
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        {e.changeType ? (
                          <span className={`px-1.5 py-0.5 rounded font-semibold text-[10px] ${
                            e.changeType === "cancelled" || e.changeType === "bill_cancelled" ? "bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300" :
                            e.changeType === "reprint" ? "bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300" :
                            e.changeType === "refund" || e.changeType === "refund_processed" ? "bg-orange-100 dark:bg-orange-900/30 text-orange-700 dark:text-orange-300" :
                            e.changeType === "bill_created" || e.changeType === "payment_collected" ? "bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300" :
                            e.changeType === "discount" ? "bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300" :
                            "bg-purple-100 dark:bg-purple-900/30 text-purple-700 dark:text-purple-300"
                          }`}>
                            {e.changeType}
                          </span>
                        ) : <span className="text-gray-400">—</span>}
                      </td>
                      <td className="px-3 py-2 text-gray-600 dark:text-gray-400 max-w-[140px]">
                        {(e.oldValue || e.newValue) ? (
                          <span className="flex items-center gap-1 flex-wrap">
                            {e.oldValue && <span className="line-through text-red-500">{e.oldValue}</span>}
                            {e.oldValue && e.newValue && <ArrowRight size={9} className="text-gray-400 flex-shrink-0" />}
                            {e.newValue && <span className="text-green-700 dark:text-green-400 font-semibold">{e.newValue}</span>}
                          </span>
                        ) : <span className="text-gray-400">—</span>}
                      </td>
                      <td className="px-3 py-2 text-gray-600 dark:text-gray-400 max-w-[140px] truncate">{e.reason || "—"}</td>
                      <td className="px-3 py-2 text-gray-500 whitespace-nowrap">
                        <span className="flex items-center gap-1"><Clock size={10} />{fmtTime(e.createdAt)}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        )}
        {/* Referral Name Edits — rich table */}
        {tab === "referral-edits" && (
          referralEdits.length === 0 ? (
            <p className="px-4 py-6 text-sm text-gray-500 text-center">No referral name edits in this period.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-gray-50 dark:bg-muted/30 sticky top-0">
                  <tr>
                    <th className="px-3 py-2 text-left font-semibold text-gray-700 dark:text-gray-300 whitespace-nowrap">Bill #</th>
                    <th className="px-3 py-2 text-left font-semibold text-gray-700 dark:text-gray-300">Old → New</th>
                    <th className="px-3 py-2 text-left font-semibold text-gray-700 dark:text-gray-300">Reason</th>
                    <th className="px-3 py-2 text-left font-semibold text-gray-700 dark:text-gray-300 whitespace-nowrap">Time</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-card-border">
                  {referralEdits.map((e) => (
                    <tr key={e.id} className="hover:bg-teal-50/50 dark:hover:bg-teal-950/20">
                      <td className="px-3 py-2 font-semibold whitespace-nowrap">
                        <Link href={`/billing/${e.billId}`} className="text-primary hover:underline">{e.billNumber}</Link>
                      </td>
                      <td className="px-3 py-2 text-gray-600 dark:text-gray-400 max-w-[200px]">
                        <span className="flex items-center gap-1 flex-wrap">
                          {e.oldValue && <span className="line-through text-red-500">{e.oldValue}</span>}
                          {e.oldValue && e.newValue && <ArrowRight size={9} className="text-gray-400 flex-shrink-0" />}
                          {e.newValue && <span className="text-teal-700 dark:text-teal-400 font-semibold">{e.newValue}</span>}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-gray-600 dark:text-gray-400 max-w-[160px] truncate">{e.reason || "—"}</td>
                      <td className="px-3 py-2 text-gray-500 whitespace-nowrap">
                        <span className="flex items-center gap-1"><Clock size={10} />{fmtTime(e.createdAt)}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        )}
        {/* Reprints — the desk reprinting a bill the patient already took.
            A reprint changes no money, so it only ever shows up here; it is
            the record of who handed out a second copy and why. */}
        {tab === "reprints" && (
          reprintEdits.length === 0 ? (
            <p className="px-4 py-6 text-sm text-gray-500 text-center">No reprints in this period.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-gray-50 dark:bg-muted/30 sticky top-0">
                  <tr>
                    <th className="px-3 py-2 text-left font-semibold text-gray-700 dark:text-gray-300 whitespace-nowrap">Bill #</th>
                    <th className="px-3 py-2 text-left font-semibold text-gray-700 dark:text-gray-300">Patient</th>
                    <th className="px-3 py-2 text-left font-semibold text-gray-700 dark:text-gray-300 whitespace-nowrap">Reprint</th>
                    <th className="px-3 py-2 text-left font-semibold text-gray-700 dark:text-gray-300">Reason</th>
                    <th className="px-3 py-2 text-right font-semibold text-gray-700 dark:text-gray-300 whitespace-nowrap">Bill Total</th>
                    <th className="px-3 py-2 text-left font-semibold text-gray-700 dark:text-gray-300 whitespace-nowrap">Time</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-card-border">
                  {reprintEdits.map((e) => (
                    <tr key={e.id} className="hover:bg-amber-50/50 dark:hover:bg-muted/20">
                      <td className="px-3 py-2 font-semibold whitespace-nowrap">
                        <Link href={`/billing/${e.billId}`} className="text-primary hover:underline">{e.billNumber}</Link>
                      </td>
                      <td className="px-3 py-2 text-gray-600 dark:text-gray-400 max-w-[200px]">
                        <span className="block truncate">{e.patientName || "—"}</span>
                        <span className="block truncate text-[10px] text-gray-400">
                          {e.referringDoctor || "No referral"}
                        </span>
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 font-semibold text-[10px]">
                          <Printer size={9} />
                          {e.newValue || "reprint"}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-gray-600 dark:text-gray-400 max-w-[180px] truncate">{e.reason || "—"}</td>
                      <td className="px-3 py-2 text-right text-gray-700 dark:text-gray-300 font-semibold whitespace-nowrap">{fmt(e.totalAmount)}</td>
                      <td className="px-3 py-2 text-gray-500 whitespace-nowrap">
                        <span className="flex items-center gap-1"><Clock size={10} />{fmtTime(e.createdAt)}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        )}
        {/* Voucher Edits — list */}
        {tab === "voucher-edits" && (
          voucherEdits.length === 0 ? (
            <p className="px-4 py-6 text-sm text-gray-500 text-center">No voucher edits in this period.</p>
          ) : (
            <div className="divide-y divide-gray-100 dark:divide-card-border">
              {voucherEdits.map((e, i) => (
                <div key={i} className="px-4 py-2.5 flex items-start gap-3 hover:bg-gray-50 dark:hover:bg-muted/20">
                  <FileEdit size={13} className="mt-0.5 text-indigo-500 flex-shrink-0" />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[10px] px-1.5 py-0.5 rounded font-semibold bg-indigo-100 text-indigo-700">Voucher</span>
                      <span className="text-xs font-semibold text-gray-800 dark:text-foreground">#{e.voucherId}</span>
                      <span className="text-xs text-gray-700 dark:text-gray-300 font-semibold">{e.editedBy}</span>
                      <span className="text-[10px] text-gray-500">{fmtTime(e.createdAt)}</span>
                    </div>
                    {e.reason && <p className="text-xs text-gray-500 mt-0.5 truncate">{e.reason}</p>}
                  </div>
                </div>
              ))}
            </div>
          )
        )}
        {/* Cancellations — list */}
        {tab === "cancellations" && (
          cancellations.length === 0 ? (
            <p className="px-4 py-6 text-sm text-gray-500 text-center">No cancellations in this period.</p>
          ) : (
            <div className="divide-y divide-gray-100 dark:divide-card-border">
              {cancellations.map((c, i) => (
                <div key={i} className="px-4 py-2.5 flex items-center gap-3 hover:bg-gray-50 dark:hover:bg-muted/20">
                  <XCircle size={13} className="text-rose-500 flex-shrink-0" />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-semibold text-gray-800 dark:text-foreground">{c.billNumber}</span>
                      <span className="text-xs text-gray-500">created by {c.originalCreator}</span>
                      <span className="text-[10px] text-gray-500">{fmtTime(c.cancelledAt)}</span>
                    </div>
                    <p className="text-xs text-rose-600 font-semibold">{fmt(c.totalAmount)}</p>
                    {/* Sent by the server for every cancelled bill and previously
                        discarded — the point of the row is whose study it was. */}
                    <p className="text-[10px] text-gray-500 truncate">
                      {c.patientName || "—"}
                      <span className="text-gray-400"> · </span>
                      {c.referringDoctor || "No referral"}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          )
        )}
        {/* Refunds — the shared table, the same one the Dashboard control logs use */}
        {tab === "refunds" && (
          refunds.length === 0 ? (
            <p className="px-4 py-6 text-sm text-gray-500 text-center">No refunds in this period.</p>
          ) : (
            <RefundActivityTable refunds={refunds} testId="activity-refunds-table" />
          )
        )}
      </div>
    </div>
  );
}

// ─── Collapsible secondary boxes (collapsed by default) ───────────────────────

function SummaryCollapsibleBox({
  title,
  icon,
  headerRight,
  summary,
  children,
  testId,
  defaultOpen = false,
  subtitle,
}: {
  title: string;
  icon?: ReactNode;
  headerRight?: ReactNode;
  /** Crisp totals always visible on the header (collapsed or open). */
  summary?: ReactNode;
  children: ReactNode;
  testId?: string;
  /** When true, panel starts expanded. */
  defaultOpen?: boolean;
  subtitle?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div
      className="bg-white dark:bg-card border border-gray-200 dark:border-card-border rounded-xl shadow-sm overflow-hidden"
      data-testid={testId}
      data-collapsed={!open ? "true" : "false"}
    >
      <div className="flex items-stretch">
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          className="flex-1 min-w-0 flex items-center justify-between gap-3 px-4 py-3 text-left hover:bg-gray-50 dark:hover:bg-muted/20 transition-colors"
          aria-expanded={open}
        >
          <div className="min-w-0">
            <h3 className="text-sm font-bold text-gray-900 dark:text-foreground flex items-center gap-2 min-w-0">
              {icon}
              <span className="truncate">{title}</span>
            </h3>
            {subtitle && (
              <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-0.5 truncate pl-6">
                {subtitle}
              </p>
            )}
          </div>
          <div className="flex items-center gap-3 shrink-0">
            {summary}
            {open
              ? <ChevronUp size={18} className="text-gray-400 shrink-0" />
              : <ChevronDown size={18} className="text-gray-400 shrink-0" />}
          </div>
        </button>
        {headerRight && (
          <div className="flex items-center pr-4 shrink-0">
            {headerRight}
          </div>
        )}
      </div>
      {open && (
        <div className="border-t border-gray-100 dark:border-card-border">
          {children}
        </div>
      )}
    </div>
  );
}

// ─── My Daily Summary Page ────────────────────────────────────────────────────

const LS_STAFF_FILTER_KEY = "my_daily_summary_staff_filter";

export default function MyDailySummary() {
  const session = readStaffSession();
  const myName = session?.user.name ?? "";
  const isOwner = FULL_ACCESS_ROLES.has(normalizeRole(session?.user.role ?? ""));
  const isSuperAdmin = normalizeRole(session?.user.role ?? "") === "super_admin";

  const today = todayISO();
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(today);

  const savedFilter = typeof window !== "undefined" ? window.localStorage.getItem(LS_STAFF_FILTER_KEY) : null;
  const initialFilter = isSuperAdmin
    ? (savedFilter !== null ? savedFilter : "")
    : "";
  const [staffFilter, setStaffFilter] = useState(initialFilter);
  const [drilldownType, setDrilldownType] = useState<DrilldownType | null>(null);
  const [financialDetailsOpen, setFinancialDetailsOpen] = useState(false);

  function saveStaffFilter(name: string) {
    setStaffFilter(name);
    try { window.localStorage.setItem(LS_STAFF_FILTER_KEY, name); } catch { /* ignore */ }
  }

  function setPreset(fromDaysAgo: number, toDaysAgo: number) {
    setFrom(daysAgoISO(fromDaysAgo));
    setTo(daysAgoISO(toDaysAgo));
  }

  const queryParams = new URLSearchParams({ from, to });
  if (isSuperAdmin && staffFilter.trim()) queryParams.set("staffName", staffFilter.trim());

  const { data, isLoading, refetch } = useQuery<MyDailySummaryData>({
    queryKey: ["my-daily-summary", from, to, staffFilter],
    queryFn: () => api.get(`/api/dashboard/my-daily-summary?${queryParams}`),
    ...FINANCIAL_QUERY_OPTIONS,
  });

  const { data: clinicSettings } = useQuery<{ name?: string; logoDataUrl?: string | null }>({
    queryKey: ["clinic-settings-export"],
    queryFn: () => api.get("/api/clinic-settings"),
    staleTime: 5 * 60_000,
  });

  // Staff who had bills, payments, or cancellations in the selected date range.
  const staffFilterList = data?.staffNames ?? [];

  useEffect(() => {
    if (!isSuperAdmin || !staffFilter.trim() || !data) return;
    if (!data.staffNames.includes(staffFilter.trim())) {
      saveStaffFilter("");
    }
  }, [isSuperAdmin, staffFilter, data]);

  // Drawer status — when a super-admin filters to a staff member, fetch THAT
  // staff's drawer (same pattern as post-closure). Previously always hit
  // /my-drawer-status for the logged-in admin, so Vijay's calendar-day KPIs
  // sat above Abinash's frozen drawer snapshot and looked like a shortage.
  const drawerStaffName = isSuperAdmin && staffFilter.trim() ? staffFilter.trim() : null;
  const drawerQ = useQuery<DrawerStatus>({
    queryKey: ["drawer-status", drawerStaffName ?? "self"],
    queryFn: () =>
      drawerStaffName
        ? api.get<DrawerStatus>(`/api/day-close/staff-drawer-status/${encodeURIComponent(drawerStaffName)}`)
        : api.get<DrawerStatus>("/api/day-close/my-drawer-status"),
    // Super-admin "All Staff" has no single drawer — skip the card there.
    enabled: !isSuperAdmin || !!staffFilter.trim(),
    ...FINANCIAL_QUERY_OPTIONS,
  });

  // How many times this person actually pressed Close in the filtered range.
  // Scoped by the same drawerStaffName as drawerQ, so the count always belongs
  // to the drawer on screen, but it is deliberately the one drawer box here that
  // READS from/to — the card above ignores the filter on purpose, and "did he
  // close three times on the 15th" cannot be answered without it.
  const closeHistoryQ = useQuery<DrawerCloseHistory>({
    queryKey: ["drawer-close-history", drawerStaffName ?? "self", from, to],
    queryFn: () => {
      const params = new URLSearchParams({ from, to }).toString();
      return api.get<DrawerCloseHistory>(
        drawerStaffName
          ? `/api/day-close/staff-drawer-closes/${encodeURIComponent(drawerStaffName)}?${params}`
          : `/api/day-close/my-drawer-closes?${params}`,
      );
    },
    enabled: !isSuperAdmin || !!staffFilter.trim(),
    ...FINANCIAL_QUERY_OPTIONS,
  });

  // Post-closure activity — scoped to the staff this page is showing.
  // All-staff (owner) view uses /staff-status merged into Staff Activity instead
  // of a single loud alert for the logged-in admin.
  const postClosureStaffName = isSuperAdmin && staffFilter.trim() ? staffFilter.trim() : myName;
  const showIndividualPostClosure = !isOwner || !!staffFilter.trim();
  const postClosureQ = useQuery<PostClosureActivity>({
    queryKey: ["post-closure-activity", postClosureStaffName],
    queryFn: () =>
      isSuperAdmin && staffFilter.trim()
        ? api.get<PostClosureActivity>(`/api/day-close/staff-post-closure-activity/${encodeURIComponent(postClosureStaffName)}`)
        : api.get<PostClosureActivity>("/api/day-close/my-post-closure-activity"),
    enabled: showIndividualPostClosure,
    ...FINANCIAL_QUERY_OPTIONS,
  });

  // All-staff post-closure overview (same source as admin Day Close orange banner).
  const staffStatusQ = useQuery<StaffStatusResult>({
    queryKey: ["day-close-staff-status"],
    queryFn: () => api.get<StaffStatusResult>("/api/day-close/staff-status"),
    enabled: isOwner && !staffFilter.trim(),
    ...FINANCIAL_QUERY_OPTIONS,
  });
  const staffWithPostClosure = useMemo(
    () =>
      (staffStatusQ.data?.users ?? [])
        .filter((u) => u.postClosure && (u.postClosure.billCount > 0 || u.postClosure.paymentCount > 0))
        .map((u) => ({ userName: u.userName, postClosure: u.postClosure! })),
    [staffStatusQ.data],
  );
  const postClosureByStaff = useMemo(() => {
    const m = new Map<string, StaffStatusPostClosure>();
    for (const row of staffWithPostClosure) m.set(row.userName, row.postClosure);
    return m;
  }, [staffWithPostClosure]);

  // Same query key as ModalityBillingKpi — shared cache for the collapsed header summary.
  const modalityBillingQ = useQuery<ModalityBillingSummary>({
    queryKey: ["modality-billing", from, to],
    queryFn: () =>
      api.get(`/api/dashboard/my-daily-summary/modality-billing?from=${from}&to=${to}`),
    enabled: isOwner,
    ...FINANCIAL_QUERY_OPTIONS,
  });

  // Day Close open window preview — the live window of the SAME person the
  // drawer card below shows. `drawerStaffName` is the one scope decision on this
  // screen and both boxes now read it: previously this box always called
  // /my-preview, so a super-admin filtered to Sanjeev saw their own ₹0 window
  // sitting directly above Sanjeev's closed ₹2,43,000 drawer and the pair read
  // as one empty drawer. /staff-preview/:userName is the admin-gated twin of
  // /my-preview and returns the same shape.
  const myPreviewQ = useQuery<{
    userName: string;
    coveredFromTs: string | null;
    coveredToTs: string;
    billsCount: number;
    paymentsCount: number;
    totalBilled: number;
    totalDue: number;
    expected: { cash: number; upi: number; card: number; cheque: number; other: number; total: number; count: number };
    sameDayAfterPriorClose?: { billCount: number; billTotal: number };
    bills: Array<{
      id: number;
      billNumber: string;
      patientName: string;
      totalAmount: number;
      paidAmount: number;
      balanceAmount: number;
      discount: number;
      status: string;
      referringDoctor: string | null;
      createdByName: string;
      createdAt: string;
      sameDayAfterPriorClose?: boolean;
    }>;
  }>({
    queryKey: ["my-day-close-preview", drawerStaffName ?? "self"],
    queryFn: () => api.get(
      drawerStaffName
        ? `/api/day-close/staff-preview/${encodeURIComponent(drawerStaffName)}`
        : "/api/day-close/my-preview",
    ),
    // Super-admin "All Staff" has no single open window — skipped for the same
    // reason drawerQ is, so the box can never show the admin's own drawer while
    // every other number on the page is clinic-wide.
    enabled: !isSuperAdmin || !!staffFilter.trim(),
    refetchInterval: 60_000,
    staleTime: 30_000,
  });

  const s = data?.summary;

  const statusColors: Record<string, string> = {
    paid: "#16a34a", partial: "#d97706", pending: "#dc2626", cancelled: "#94a3b8",
  };

  const methodLabels: Record<string, string> = {
    cash: "Cash", upi: "UPI", card: "Card", bank: "Bank Transfer",
    cheque: "Cheque", neft: "NEFT/RTGS", online: "Online",
  };

  const amt = (n: number) => formatExportAmount(n);

  const exportConfig = useMemo<ExportConfig | null>(() => {
    if (!s || !data) return null;

    const parts = collectibleParts(s);
    const collectible      = s.collectible ?? parts.collectibleLocal;
    const totalRefunds     = parts.totalRefunds;
    const refundsForCollectible = parts.refundsForCollectible;
    const netDigital       = s.digitalIn - s.digitalRefunded;
    const expectedCash     = collectible - netDigital - s.cashExpenses;
    const mismatch         = expectedCash - s.physicalCashInHand;
    const balanced         = Math.abs(mismatch) <= 0.01;
    const discountPct      = (s.grossBilledIncludingCancelled + s.discountsGiven) > 0
      ? ((s.discountsGiven / (s.grossBilledIncludingCancelled + s.discountsGiven)) * 100).toFixed(1) + "%"
      : "0.0%";

    const digitalLines = Object.entries(data.byMethod)
      .filter(([, v]) => Math.abs(v) > 0)
      .sort(([, a], [, b]) => b - a)
      .map(([method, value]) => [
        method.charAt(0).toUpperCase() + method.slice(1),
        amt(value),
      ] as [string, string]);

    const sections: ExportSection[] = [
      {
        title: "Billing (Income)",
        layout: "half",
        metrics: [
          ["Gross Bills Generated", amt(s.grossBilledIncludingCancelled)],
          ["Discounts Given", `${amt(s.discountsGiven)} (${discountPct})`],
          ["Old Dues Collected", amt(s.duesCollectedTotal)],
          ["Total Revenue Activity", amt(s.grossBilledIncludingCancelled + s.duesCollectedTotal)],
        ],
      },
      {
        title: "Deductions (Expense)",
        layout: "half",
        metrics: [
          ["Cancelled Bills", amt(parts.cancelled)],
          ["Refunds (Cash)", amt(s.cashRefunded)],
          ["Refunds (Digital)", amt(s.digitalRefunded)],
          ["Total Refunds", amt(totalRefunds)],
          ["Outstanding Dues", amt(s.outstanding)],
        ],
      },
      {
        title: "Collection",
        layout: "half",
        metrics: [
          ["Collectible Amount", amt(collectible)],
          ["Digital Collection (net)", amt(netDigital)],
          ["Cash Expenses", amt(s.cashExpenses)],
        ],
      },
    ];

    if (digitalLines.length > 0) {
      sections.push({
        title: "Payment Methods",
        layout: "half",
        metrics: [
          ...digitalLines,
          ["Net Digital", amt(netDigital)],
        ],
      });
    }

    sections.push({
      title: "Cash Reconciliation",
      layout: "full",
      metrics: [
        ["Cash Received", amt(s.cashIn)],
        ["Less: Cash Refunded", amt(s.cashRefunded)],
        ["Less: Cash Expenses", amt(s.cashExpenses)],
        ["Expected Physical Cash", amt(s.physicalCashInHand)],
        ["Billing cross-check", amt(expectedCash)],
        ["Variance", balanced
          ? "Rs.0 - Balanced OK"
          : `${mismatch > 0 ? "+" : "-"}Rs.${Math.abs(mismatch).toLocaleString("en-IN")} ${mismatch > 0 ? "(Surplus)" : "(Short)"}`],
      ],
    });

    // Discount drill-down — owner only (condensed side-by-side with payment methods when possible)
    if (isOwner && data.discountBills.length > 0) {
      const byStaffMap = new Map<string, number>();
      const byDoctorMap = new Map<string, number>();
      for (const b of data.discountBills) {
        const staff = b.createdByName ?? "Unknown";
        byStaffMap.set(staff, (byStaffMap.get(staff) ?? 0) + b.discountGiven);
        const doc = b.referringDoctor ?? "No referral";
        byDoctorMap.set(doc, (byDoctorMap.get(doc) ?? 0) + b.discountGiven);
      }
      const topStaff = Array.from(byStaffMap.entries()).sort((a, b) => b[1] - a[1]).slice(0, 3);
      const topDoctor = Array.from(byDoctorMap.entries()).sort((a, b) => b[1] - a[1]).slice(0, 3);
      sections.push({
        title: `Discounts (${discountPct})`,
        layout: "half",
        metrics: [
          ...topStaff.map(([name, v]) => [`Staff: ${name}`, amt(v)] as [string, string]),
          ...topDoctor.map(([doc, v]) => [`Doctor: ${doc}`, amt(v)] as [string, string]),
          ["Total Discounts", amt(s.discountsGiven)],
        ],
      });
    }

    const tables: ExportTable[] = [];

    const emergencyOpen = data.emergencyImport;
    if (emergencyOpen && emergencyOpen.openCount > 0) {
      tables.push({
        title: `Emergency bills not imported (${emergencyOpen.openCount} · ${amt(emergencyOpen.openAmount)})`,
        headers: ["Emergency bill", "Clinic day", "Patient", "Entered by", "Amount", "Attempts", "Why it failed"],
        rows: emergencyOpen.items.map((it) => [
          it.emergencyBillNumber,
          it.clinicDay,
          it.patientLabel || "-",
          it.entryStaffName,
          amt(it.netAmount),
          String(it.attempts),
          it.reason,
        ]),
      });
    }

    if (isOwner && data.discountBills.length > 0) {
      tables.push({
        title: "Discounted Bills",
        headers: ["Bill #", "Patient", "Staff", "Gross", "Discount", "Net", "Reason"],
        rows: data.discountBills.map((b) => [
          b.billNumber,
          b.patientName,
          b.createdByName ?? "-",
          amt(b.grossAmount),
          amt(b.discountGiven),
          amt(b.totalAmount),
          [b.referringDoctor, b.discountReason].filter(Boolean).join(" / ") || "-",
        ]),
      });
    }

    if (data.byStaff && data.byStaff.length > 0) {
      tables.push({
        title: "Staff Activity (action-based — not personal shortage)",
        headers: ["Staff", "Bills Created", "Cash Collected", "Bills Cancelled", "Cash Refunded", "Digital Collected", "Digital Refunded"],
        rows: data.byStaff.map((st) => [
          st.name,
          amt(st.billsCreated ?? st.grossBilled),
          amt(st.cashCollected ?? st.cashIn),
          amt(st.billsCancelled ?? st.cancelled),
          amt(st.cashRefunded),
          amt(st.digitalIn),
          amt(st.digitalRefunded),
        ]),
      });
    }

    return {
      title: "Daily Financial Reconciliation",
      subtitle: `${data.staffName} | ${from === to ? from : `${from} -> ${to}`}`,
      sections,
      tables,
      clinicName: clinicSettings?.name ?? "Care Diagnostics ERP",
      logoDataUrl: clinicSettings?.logoDataUrl ?? null,
      simpleLedger: simpleLedgerRows(
        buildReconciliationLedger({
          staffName: data.staffName,
          periodLabel: from === to ? from : `${from} to ${to}`,
          grossBilledIncludingCancelled: s.grossBilledIncludingCancelled,
          oldDuesCollected: s.duesCollectedTotal,
          cancelledAmount: s.cancelledAmount,
          cashRefunded: s.cashRefunded,
          digitalRefunded: s.digitalRefunded,
          refundsOnBillsCancelledByMe: s.refundsOnBillsCancelledByMe ?? s.refundsOnCancelledBillsCreatedInPeriod,
          outstanding: s.outstanding,
          digitalIn: s.digitalIn,
          cashIn: s.cashIn,
          cashExpenses: s.cashExpenses,
          physicalCashInHand: s.physicalCashInHand,
        }),
        amt,
      ),
    };
  }, [s, data, from, to, isOwner, clinicSettings?.name, clinicSettings?.logoDataUrl]);

  return (
    <div
      className="h-full min-h-0 overflow-y-auto overflow-x-hidden"
      data-testid="my-daily-summary-page"
    >
      <PageHeader
        title="My Daily Summary"
        subtitle={data ? `${data.staffName} • ${from === to ? from : `${from} → ${to}`}` : "Personal financial summary"}
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <Link href="/expenses">
              <Button
                size="sm"
                variant="outline"
                className="h-8 text-xs font-semibold flex items-center gap-1.5 border-rose-200 text-rose-700 hover:bg-rose-50 dark:border-rose-900 dark:text-rose-300 dark:hover:bg-rose-950/40"
                title="Record or review expenses"
              >
                <TrendingDown size={13} />
                Expense
              </Button>
            </Link>
            <SummaryExportToolbar
              config={exportConfig}
              emailEndpoint="/api/dashboard/my-daily-summary/send-email"
            />
            <button onClick={() => { void refetch(); }} className="flex items-center gap-1.5 text-xs text-gray-600 hover:text-primary transition-colors">
              <RefreshCw size={13} /> Refresh
            </button>
          </div>
        }
      />

      <div className="px-4 sm:px-6 pb-10 space-y-5">
      <EmergencyImportAlert data={data} />
      {isOwner && <InfrastructurePulseStrip />}

      {/* ── Date Range Picker ── */}
      <div className="bg-white dark:bg-card border border-gray-200 dark:border-card-border rounded-xl p-4 shadow-sm space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2 flex-1 flex-wrap">
            <Calendar size={14} className="text-gray-500 flex-shrink-0" />
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="h-8 w-36 text-sm" />
            <span className="text-gray-500 text-sm">→</span>
            <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="h-8 w-36 text-sm" />
            <div className="flex gap-1.5 flex-wrap ml-2">
              {[
                { label: "Today", fromAgo: 0, toAgo: 0 },
                { label: "Yesterday", fromAgo: 1, toAgo: 1 },
                { label: "Day Before", fromAgo: 2, toAgo: 2 },
                { label: "7 Days", fromAgo: 6, toAgo: 0 },
                { label: "1 Month", fromAgo: 29, toAgo: 0 },
              ].map((p) => (
                <Button key={p.label} variant="outline" size="sm" className="h-8 text-xs px-3" onClick={() => setPreset(p.fromAgo, p.toAgo)}>
                  {p.label}
                </Button>
              ))}
            </div>
          </div>
        </div>

        <p className="text-[11px] text-gray-500 dark:text-gray-400" data-testid="window-legend">
          KPIs, Money flow and My Activity Log use these calendar dates (IST, midnight–midnight).
          The drawer card, the “Since last close” box and the orange after-close alerts show drawer
          windows instead — they are labelled LIVE or frozen and do not follow these dates.
        </p>

        {isSuperAdmin && staffFilterList.length > 0 && (
          <div>
            <div className="flex items-center gap-1.5 text-xs font-semibold text-gray-500 dark:text-gray-400 mb-1.5">
              <Users size={12} /> Staff
            </div>
            <div className="flex gap-1.5 overflow-x-auto pb-1 no-scrollbar">
              <button
                type="button"
                onClick={() => saveStaffFilter("")}
                className={`flex-shrink-0 flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold transition-all whitespace-nowrap ${
                  staffFilter === ""
                    ? "bg-primary border-primary text-white shadow-sm"
                    : "border-gray-300 dark:border-card-border bg-white dark:bg-card text-gray-700 dark:text-gray-300 hover:border-primary hover:text-primary"
                }`}
              >
                All Staff / Total
              </button>
              {staffFilterList.map((name) => {
                const isSelected = staffFilter === name;
                return (
                  <button
                    key={name}
                    type="button"
                    onClick={() => saveStaffFilter(isSelected ? "" : name)}
                    className={`flex-shrink-0 rounded-full border px-3 py-1 text-xs font-semibold transition-all whitespace-nowrap ${
                      isSelected
                        ? "bg-primary border-primary text-white shadow-sm"
                        : "border-gray-300 dark:border-card-border bg-white dark:bg-card text-gray-700 dark:text-gray-300 hover:border-primary hover:text-primary"
                    }`}
                  >
                    {name}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {data?.isFiltered && (
          <p className="text-xs text-blue-600 font-semibold">
            Showing data for: <span className="font-bold">{data.staffName}</span>
          </p>
        )}
      </div>

      {/* ── Loading State ── */}
      {isLoading && (
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="h-24 bg-gray-100 dark:bg-muted/30 rounded-xl animate-pulse" />
          ))}
        </div>
      )}

      {/* ── Finance cluster (directly under date/staff filters) ───────────
            Money flow → Financial Details → Daily Financial Reconciliation.
            Collectible math matches UnifiedReconciliationPanel (refunds on
            same-period cancelled bills excluded from double-subtract). */}
      {s && (
        <>
          {(() => {
            const parts = collectibleParts(s);
            const totalRefunds = parts.totalRefunds;
            const refundsForCollectible = parts.refundsForCollectible;
            const cancelLinkedRefunds = Math.max(0, totalRefunds - s.refundsWithoutCancellationAmount);
            const collectible = s.collectible ?? parts.collectibleLocal;
            const totalBillsCount = (s.billCount ?? 0) + (s.cancelledByOthersCount ?? 0) + (s.cancelledBySelfCount ?? 0);
            const avgBillValue = totalBillsCount > 0 ? s.grossBilledIncludingCancelled / totalBillsCount : 0;
            return (
              <>
                {/* Primary KPIs — money flow at a glance.
                    Mobile/tablet: equal grid. Desktop: flow strip with arrows. */}
                <div className="space-y-2">
                  <p className="text-[11px] font-bold uppercase tracking-widest text-gray-400 dark:text-gray-500 px-0.5">
                    Money flow
                    <span className="ml-2 font-medium normal-case tracking-normal text-gray-400">
                      Bills → Outstanding → Collectible → Digital → Expected cash
                    </span>
                  </p>
                  <div className="flex flex-wrap xl:flex-nowrap items-stretch gap-3">
                    <div className="w-[calc(50%-0.375rem)] sm:w-[calc(33.333%-0.5rem)] xl:w-auto xl:flex-1 min-w-0">
                      <MiniKpi
                        icon={IndianRupee}
                        label="Total Bills Generated"
                        value={fmt(s.grossBilledIncludingCancelled)}
                        sub={`${totalBillsCount} bills`}
                        theme="indigo"
                        onClick={() => setDrilldownType("totalBills")}
                      />
                    </div>
                    <FlowArrow />
                    <div className="w-[calc(50%-0.375rem)] sm:w-[calc(33.333%-0.5rem)] xl:w-auto xl:flex-1 min-w-0">
                      <MiniKpi
                        icon={Wallet}
                        label="Outstanding (unpaid)"
                        value={fmt(s.outstanding)}
                        sub="Balance still due on open bills — not dues collected"
                        theme="orange"
                        onClick={() => setDrilldownType("outstandingDues")}
                      />
                    </div>
                    <FlowArrow />
                    <div className="w-[calc(50%-0.375rem)] sm:w-[calc(33.333%-0.5rem)] xl:w-auto xl:flex-[1.15] min-w-0">
                      <MiniKpiFilled
                        icon={Calculator}
                        label="Collectible Amount"
                        value={fmt(collectible)}
                        sub={
                          s.duesCollectedTotal > 0
                            ? `Bills ${fmt(s.grossBilledIncludingCancelled)} + Dues collected ${fmt(s.duesCollectedTotal)}` +
                              (s.outstanding > 0 || (s.cancelledAmount ?? 0) > 0
                                ? " (− cancel/outstanding/refunds)"
                                : " — matches slip Expected when expenses/refunds/outstanding are ₹0")
                            : "What should be in hand + bank"
                        }
                        solid="blue"
                        onClick={() => setDrilldownType("collectibleAmount")}
                      />
                    </div>
                    <FlowArrow />
                    <div className="w-[calc(50%-0.375rem)] sm:w-[calc(33.333%-0.5rem)] xl:w-auto xl:flex-1 min-w-0">
                      <MiniKpiFilled
                        icon={Smartphone}
                        label="Net Digital Collection"
                        value={fmt(s.netDigital)}
                        sub={`Gross ${fmt(s.digitalCollection)} − Refunded ${fmt(s.digitalRefunded)}`}
                        solid="teal"
                        onClick={() => setDrilldownType("netDigitalCollection")}
                      />
                    </div>
                    <FlowArrow />
                    <div className="w-[calc(50%-0.375rem)] sm:w-[calc(33.333%-0.5rem)] xl:w-auto xl:flex-[1.35] min-w-0">
                      <MiniKpiFilled
                        icon={Banknote}
                        label="Net Cash Available"
                        value={fmt(s.netClinicCash ?? (s.cashIn - s.cashRefunded))}
                        sub={`Collected ${fmt(s.cashIn)} − Refunded ${fmt(s.cashRefunded)} · clinic drawer net`}
                        solid="green"
                        onClick={() => setDrilldownType("expectedPhysicalCash")}
                      />
                    </div>
                  </div>
                  <p className="text-[11px] text-gray-500 dark:text-gray-400 px-0.5">
                    After cash expenses: {fmt(s.physicalCashInHand)}
                    {s.cashExpenses > 0 ? ` (expenses ${fmt(s.cashExpenses)})` : " (no cash expenses)"}
                  </p>
                </div>

                {/* Financial Details — collapsible; all remaining metrics kept */}
                <div className="rounded-xl border border-gray-200 dark:border-card-border bg-white dark:bg-card shadow-sm overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setFinancialDetailsOpen((o) => !o)}
                    className="w-full flex items-center justify-between gap-3 px-4 py-3 text-left hover:bg-gray-50 dark:hover:bg-muted/20 transition-colors"
                    aria-expanded={financialDetailsOpen}
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-gray-800 dark:text-foreground">Financial Details</p>
                      <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-0.5">
                        Received, discounts, refunds, cancellations, dues, expenses &amp; average bill
                      </p>
                    </div>
                    {financialDetailsOpen
                      ? <ChevronUp size={18} className="text-gray-400 shrink-0" />
                      : <ChevronDown size={18} className="text-gray-400 shrink-0" />}
                  </button>

                  {financialDetailsOpen && (
                    <div className="border-t border-gray-100 dark:border-card-border p-3">
                      <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-3 items-stretch">
                        <MiniKpi
                          icon={CheckCircle2}
                          label="Total Received"
                          value={fmt(s.totalReceived)}
                          sub="All payments collected"
                          theme="green"
                          onClick={() => setDrilldownType("totalReceived")}
                        />
                        <MiniKpi
                          icon={Tag}
                          label="Discounts Given"
                          value={fmt(s.discountsGiven)}
                          sub={s.grossBilling > 0 ? `${((s.discountsGiven / s.grossBilling) * 100).toFixed(1)}% of billing` : ""}
                          theme="purple"
                          onClick={() => setDrilldownType("discountsGiven")}
                        />
                        <MiniKpi
                          icon={RefreshCw}
                          label="Refunds"
                          value={fmt(totalRefunds)}
                          sub={`No-cancel ${fmt(s.refundsWithoutCancellationAmount)} · On cancelled ${fmt(cancelLinkedRefunds)}`}
                          theme="orange"
                          onClick={() => setDrilldownType("refundsWithoutCancellation")}
                        />
                        <MiniKpi
                          icon={XCircle}
                          label="Cancellation Count"
                          value={String(s.cancellationCount)}
                          sub={s.cancellationCount > 0 ? `${fmt(s.cancelledAmount)} written off today` : "None"}
                          theme="pink"
                          onClick={() => setDrilldownType("cancellationCount")}
                        />
                        <MiniKpi
                          icon={RotateCcw}
                          label="Cancellations (₹)"
                          value={fmt(s.cancelledAmount)}
                          sub="Cancelled by this staff today"
                          theme="pink"
                          onClick={() => setDrilldownType("cancellations")}
                        />
                        <MiniKpi
                          icon={Receipt}
                          label="Dues Collected"
                          value={fmt(s.duesCollectedTotal)}
                          sub={`${s.duesBillsCount} old bill${s.duesBillsCount !== 1 ? "s" : ""} settled`}
                          theme="green"
                          onClick={() => setDrilldownType("duesCollected")}
                        />
                        <MiniKpiFilled
                          icon={TrendingDown}
                          label="Total Expenses"
                          value={fmt(s.totalExpenses)}
                          sub={`Cash ${fmt(s.cashExpenses)} / Digital ${fmt(s.digitalExpenses)}`}
                          solid="red"
                          onClick={() => setDrilldownType("totalExpenses")}
                        />
                        <MiniKpi
                          icon={IndianRupee}
                          label="Average Bill Value"
                          value={fmt(avgBillValue)}
                          sub={`Across ${totalBillsCount} bill${totalBillsCount !== 1 ? "s" : ""}`}
                          theme="slate"
                          onClick={() => setDrilldownType("averageBillValue")}
                        />
                      </div>
                    </div>
                  )}
                </div>
              </>
            );
          })()}

          {/* ── Suspense / Exception Bucket — payments or refunds whose method
                could not be classified as cash or digital. Excluded from every
                figure above; needs admin correction. See
                DAILY_FINANCIAL_RECONCILIATION_SPECIFICATION.md §22.3. Only
                rendered when there is something to review. */}
          {((s.suspensePaymentCount ?? 0) > 0 || (s.suspenseRefundCount ?? 0) > 0) && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-950/20 dark:border-amber-800 px-4 py-3">
              <div className="flex items-center gap-2 text-sm font-semibold text-amber-800 dark:text-amber-400">
                <Info size={15} />
                Needs review — unrecognized payment method
              </div>
              <p className="text-xs text-amber-700 dark:text-amber-500 mt-1">
                {(s.suspensePaymentCount ?? 0) + (s.suspenseRefundCount ?? 0)} transaction(s) totalling{" "}
                {fmt((s.suspensePaymentAmount ?? 0) + (s.suspenseRefundAmount ?? 0))} have a payment method this dashboard
                doesn't recognize. They are <strong>excluded from Cash and Digital Collection above</strong> — not
                assumed to be either — until corrected.
              </p>
              {data?.suspensePayments && data.suspensePayments.length > 0 && (
                <div className="mt-2 rounded-md border border-amber-200 dark:border-amber-800 overflow-hidden">
                  <table className="w-full text-xs">
                    <thead className="bg-amber-100/60 dark:bg-amber-900/30 text-amber-800 dark:text-amber-400">
                      <tr>
                        <th className="text-left px-2 py-1 font-medium">Bill</th>
                        <th className="text-left px-2 py-1 font-medium">Amount</th>
                        <th className="text-left px-2 py-1 font-medium">Raw method</th>
                        <th className="text-left px-2 py-1 font-medium">Recorded by</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.suspensePayments.map((p) => (
                        <tr key={p.id} className="border-t border-amber-200 dark:border-amber-800/60">
                          <td className="px-2 py-1">
                            {p.billId ? <Link href={`/billing/${p.billId}`} className="underline">{p.billNumber || `#${p.billId}`}</Link> : "—"}
                          </td>
                          <td className="px-2 py-1 tabular-nums">{fmt(p.amount)}</td>
                          <td className="px-2 py-1 font-mono">{p.rawMethod || "(blank)"}</td>
                          <td className="px-2 py-1">{p.recordedByName || "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* ══ DAILY FINANCIAL RECONCILIATION — Single Compact Panel ══════
              Replaces: DailyFinancialReconciliation (Panel 1)
                        "My Billing" card
                        "My Cashbox" card
                        DailyReconciliationAndCashFlow (Panel 2)
              Owner-approved decision: one panel, compact density, collapsed
              digital split, discounts prominent + role-gated drill-down.
          ════════════════════════════════════════════════════════════════ */}
          <UnifiedReconciliationPanel
            summary={s}
            byMethod={data.byMethod}
            discountBills={data.discountBills}
            duesBills={data.duesBills}
            outstandingBills={data.outstandingBills}
            cancelledByMe={data.cancelledByMe}
            refunds={data.refunds}
            laterReturns={data.laterReturns ?? []}
            cashExpenseItems={data.cashExpenseItems ?? []}
            isOwner={isOwner}
            exportConfig={exportConfig}
            staffName={data.staffName}
            periodLabel={from === to ? from : `${from} → ${to}`}
          />
        </>
      )}

      {/* Imaging & Pathology Billed — after dated finance cluster */}
      {isOwner && (
        <SummaryCollapsibleBox
          title="Imaging & Pathology Billed"
          icon={<ScanLine size={14} className="text-sky-600" />}
          testId="imaging-billed"
          subtitle={`${from === to
            ? from.split("-").reverse().join("-")
            : `${from} → ${to}`} · clinic-wide · modality/service-wise billing`}
          summary={
            modalityBillingQ.data ? (
              <div
                className="flex flex-col items-end gap-0.5 text-right"
                data-testid="imaging-billed-summary"
              >
                <span className="text-base sm:text-lg font-black tabular-nums text-sky-900 dark:text-sky-100 leading-none">
                  {new Intl.NumberFormat("en-IN", {
                    style: "currency",
                    currency: "INR",
                    maximumFractionDigits: 0,
                  }).format(modalityBillingQ.data.totals.grossBilling)}
                </span>
                <span className="text-[10px] font-bold uppercase tracking-wide text-sky-700/80 dark:text-sky-300/80">
                  {modalityBillingQ.data.totals.testCount} tests/cases ·{" "}
                  {modalityBillingQ.data.totals.billCount} bill
                  {modalityBillingQ.data.totals.billCount === 1 ? "" : "s"}
                </span>
              </div>
            ) : undefined
          }
        >
          <ModalityBillingKpi from={from} to={to} hideHeader />
        </SummaryCollapsibleBox>
      )}

      {/* ── Post-closure (single-staff / non-owner). All-staff orange lives in Staff Activity. ── */}
      {showIndividualPostClosure && postClosureQ.data && (
        <PostClosureLoudAlert
          data={postClosureQ.data}
          scopeLabel={isSuperAdmin && staffFilter.trim() ? `${postClosureStaffName}'s drawer` : "Your drawer"}
          note="LIVE since the last close — ignores the date filter above; these rows belong to the next window."
        />
      )}

      {/* ── Drawer actions (below finance — Close My Drawer lives here) ── */}
      {/* ── Drawer Status Warning Chips ── */}
      {drawerQ.data && <DrawerChips status={drawerQ.data} />}

      {/* ── Day Close Open Window Quick View ── */}
      {myPreviewQ.data && (
        <div className="bg-white dark:bg-card border border-blue-200 dark:border-blue-800 rounded-xl p-4 shadow-sm space-y-4">
          <div className="flex items-center gap-2 flex-wrap">
            <div className="w-2 h-2 rounded-full bg-blue-500 animate-pulse" />
            <h3 className="text-sm font-bold text-gray-800 dark:text-gray-100">
              {/* Whose window this is, always on screen: the box follows the
                  staff filter, and an unlabelled row of zeros above a cashier's
                  closed drawer reads as that cashier's empty drawer. */}
              Since last close (Live)
              <span className="ml-1.5 font-black text-blue-700 dark:text-blue-300" data-testid="live-window-owner">
                · {myPreviewQ.data.userName || drawerStaffName || "You"}
              </span>
            </h3>
            <span className="text-xs text-gray-500 dark:text-gray-400 flex-1 min-w-[12rem]" data-testid="live-window-range">
              {myPreviewQ.data.coveredFromTs
                ? `${new Date(myPreviewQ.data.coveredFromTs).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", day: "numeric", month: "short" })} — now · LIVE next window, ignores the date filter above`
                : "Since start — now · LIVE next window, ignores the date filter above"}
            </span>
            {drawerStaffName ? (
              // Another person's window cannot be closed from here: /my-day-close
              // records counted cash against the SIGNED-IN user's drawer. The
              // handover close for a staff member lives on the Day Close screen.
              <Link href="/day-close">
                <Button
                  size="sm"
                  className="h-8 bg-blue-700 hover:bg-blue-800 text-white text-xs font-semibold flex items-center gap-1.5 shrink-0"
                  title={`${drawerStaffName}'s drawer is closed from Day Close, where the counted cash is recorded against their name`}
                  data-testid="live-window-close-other"
                >
                  <Lock size={12} /> Close {drawerStaffName}'s Drawer
                </Button>
              </Link>
            ) : (
              <Link href="/my-day-close">
                <Button size="sm" className="h-8 bg-blue-700 hover:bg-blue-800 text-white text-xs font-semibold flex items-center gap-1.5 shrink-0">
                  <Lock size={12} /> Close My Drawer
                </Button>
              </Link>
            )}
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
            <div className="bg-blue-50 dark:bg-blue-950/30 rounded-lg p-2.5">
              <div className="text-xs text-gray-500 dark:text-gray-400">Bills</div>
              <div className="text-lg font-bold text-blue-700 dark:text-blue-300">{myPreviewQ.data.billsCount}</div>
              <div className="text-xs text-gray-400">₹{myPreviewQ.data.totalBilled.toFixed(0)} billed</div>
            </div>
            <div className="bg-green-50 dark:bg-green-950/30 rounded-lg p-2.5">
              <div className="text-xs text-gray-500 dark:text-gray-400">Payments</div>
              <div className="text-lg font-bold text-green-700 dark:text-green-300">{myPreviewQ.data.paymentsCount}</div>
              <div className="text-xs text-gray-400">₹{myPreviewQ.data.expected.total.toFixed(0)} collected</div>
            </div>
            <div className="bg-amber-50 dark:bg-amber-950/30 rounded-lg p-2.5">
              <div className="text-xs text-gray-500 dark:text-gray-400">Total Due</div>
              <div className="text-lg font-bold text-amber-700 dark:text-amber-300">₹{myPreviewQ.data.totalDue.toFixed(0)}</div>
              <div className="text-xs text-gray-400">outstanding</div>
            </div>
            <div className="bg-violet-50 dark:bg-violet-950/30 rounded-lg p-2.5">
              <div className="text-xs text-gray-500 dark:text-gray-400">Expected Cash</div>
              <div className="text-lg font-bold text-violet-700 dark:text-violet-300">₹{myPreviewQ.data.expected.cash.toFixed(0)}</div>
              <div className="text-xs text-gray-400">in hand</div>
            </div>
          </div>

          <p className="text-[11px] text-gray-500 dark:text-gray-400" data-testid="live-window-next-note">
            This window opened automatically at the last close (this staff's own close or the clinic's
            Close Day, whichever is later). It becomes the next frozen drawer snapshot when Close is pressed.
          </p>

          {/* ── Open Window Bills Table ── */}
          {myPreviewQ.data.bills && myPreviewQ.data.bills.length > 0 && (
            <div>
              <div className="flex items-center justify-between mb-2 gap-2 flex-wrap">
                <h4 className="text-xs font-bold text-gray-600 dark:text-gray-300 uppercase tracking-wide">Bills in Open Window</h4>
                <div className="flex items-center gap-2">
                  {(myPreviewQ.data.sameDayAfterPriorClose?.billCount ?? 0) > 0 && (
                    <span className="text-[10px] font-black uppercase tracking-wide text-orange-800 dark:text-orange-200 bg-orange-100 dark:bg-orange-950/50 px-2 py-0.5 rounded border border-orange-300 dark:border-orange-700">
                      {myPreviewQ.data.sameDayAfterPriorClose!.billCount} same-day after prior close · ₹
                      {myPreviewQ.data.sameDayAfterPriorClose!.billTotal.toFixed(0)}
                    </span>
                  )}
                  <span className="text-xs text-gray-400">{myPreviewQ.data.bills.length} bill{myPreviewQ.data.bills.length !== 1 ? "s" : ""}</span>
                </div>
              </div>
              <div className="overflow-x-auto snap-x">
                <table className="w-full text-xs min-w-[900px]">
                  <thead className="bg-gray-50 dark:bg-muted/30">
                    <tr>
                      {["Bill #", "Patient", "Total", "Paid", "Balance", "Discount", "Status", "Window mark", "Referral Doctor", "Created By"].map((h) => (
                        <th key={h} className="px-2 py-2 text-left font-semibold text-gray-700 dark:text-gray-300 whitespace-nowrap">{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 dark:divide-card-border">
                    {myPreviewQ.data.bills.map((b) => (
                      <tr
                        key={b.id}
                        className={
                          b.sameDayAfterPriorClose
                            ? "bg-orange-50/90 dark:bg-orange-950/25 hover:bg-orange-100/80 dark:hover:bg-orange-950/40"
                            : "hover:bg-gray-50 dark:hover:bg-muted/20"
                        }
                      >
                        <td className="px-2 py-2 font-semibold">
                          <Link href={`/billing/${b.id}`} className="text-primary hover:underline">{b.billNumber}</Link>
                        </td>
                        <td className="px-2 py-2 text-gray-800 dark:text-foreground font-semibold">{b.patientName}</td>
                        <td className="px-2 py-2 font-semibold text-gray-900 dark:text-foreground tabular-nums">{fmt(b.totalAmount)}</td>
                        <td className="px-2 py-2 text-green-700 dark:text-green-400 tabular-nums">{fmt(b.paidAmount)}</td>
                        <td className="px-2 py-2 tabular-nums" style={{ color: b.balanceAmount > 0 ? "#dc2626" : "#16a34a" }}>{fmt(b.balanceAmount)}</td>
                        <td className="px-2 py-2 text-amber-600 tabular-nums">{b.discount > 0 ? fmt(b.discount) : "—"}</td>
                        <td className="px-2 py-2">
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-bold capitalize"
                            style={{ background: `${statusColors[b.status] ?? "#94a3b8"}22`, color: statusColors[b.status] ?? "#94a3b8" }}>
                            {b.status}
                          </span>
                        </td>
                        <td className="px-2 py-2 whitespace-nowrap">
                          {b.sameDayAfterPriorClose ? (
                            <SameDayAfterCloseBadge />
                          ) : (
                            <span className="text-[10px] font-semibold text-slate-500 uppercase">New window</span>
                          )}
                        </td>
                        <td className="px-2 py-2 text-gray-700 dark:text-gray-300 whitespace-nowrap">
                          {b.referringDoctor ? b.referringDoctor : <span className="text-gray-400">—</span>}
                        </td>
                        <td className="px-2 py-2 text-gray-600 dark:text-gray-400 whitespace-nowrap">{b.createdByName}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="bg-gray-50 dark:bg-muted/30 border-t-2 border-gray-200 dark:border-card-border">
                    <tr>
                      <td className="px-2 py-2 font-bold text-gray-800 dark:text-foreground" colSpan={2}>Total ({myPreviewQ.data.bills.length} bills)</td>
                      <td className="px-2 py-2 font-bold tabular-nums text-gray-900 dark:text-foreground">{fmt(myPreviewQ.data.bills.reduce((s, b) => s + b.totalAmount, 0))}</td>
                      <td className="px-2 py-2 font-bold tabular-nums text-green-700">{fmt(myPreviewQ.data.bills.reduce((s, b) => s + b.paidAmount, 0))}</td>
                      <td className="px-2 py-2 font-bold tabular-nums text-red-600">{fmt(myPreviewQ.data.bills.reduce((s, b) => s + b.balanceAmount, 0))}</td>
                      <td className="px-2 py-2 font-bold tabular-nums text-amber-600">{fmt(myPreviewQ.data.bills.reduce((s, b) => s + b.discount, 0))}</td>
                      <td colSpan={4} />
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {s && (
        <>
          {/* ── Drawer Close Status Card ── */}
          {drawerQ.data && (
            <DrawerStatusCard
              status={drawerQ.data}
              isOwner={isOwner}
              staffLabel={drawerStaffName}
            />
          )}

          {/* ── How many times Close was pressed in the filtered range ── */}
          {closeHistoryQ.data && (
            <DrawerCloseHistoryStrip
              history={closeHistoryQ.data}
              staffLabel={drawerStaffName}
              periodLabel={from === to ? from : `${from} → ${to}`}
            />
          )}

          {/* ── Staff Activity + all-staff post-closure (merged) ── */}
          {((data?.byStaff && data.byStaff.length > 0) || staffWithPostClosure.length > 0) && (
            <div
              className={`rounded-xl shadow-sm overflow-hidden border ${
                staffWithPostClosure.length > 0
                  ? "border-orange-500 dark:border-orange-400 ring-2 ring-orange-200/70 dark:ring-orange-900/40"
                  : "border-gray-200 dark:border-card-border bg-white dark:bg-card"
              }`}
              data-testid="staff-activity-panel"
            >
              {staffWithPostClosure.length > 0 && (() => {
                const totalBills = staffWithPostClosure.reduce((s, r) => s + r.postClosure.billCount, 0);
                const totalAmt = staffWithPostClosure.reduce((s, r) => s + r.postClosure.billTotal, 0);
                const sameDayBills = staffWithPostClosure.reduce((s, r) => s + r.postClosure.sameDayBillCount, 0);
                return (
                  <div
                    className="px-4 py-3 bg-gradient-to-r from-orange-600 to-amber-500 text-white flex flex-wrap items-center gap-3"
                    role="alert"
                    data-testid="staff-post-closure-overview"
                  >
                    <AlertTriangle size={18} className="flex-shrink-0" />
                    <div className="min-w-0 flex-1">
                      <p className="font-black uppercase text-sm tracking-wide">
                        Staff billed after their drawer close
                      </p>
                      <p className="text-xs text-orange-50 font-medium mt-0.5">
                        {staffWithPostClosure.length} staff · {totalBills} bill{totalBills !== 1 ? "s" : ""} ({fmt(totalAmt)}) after close
                        {sameDayBills > 0 ? ` · ${sameDayBills} same-day after close` : ""} — next window, not closed drawer · LIVE since last close (ignores the date filter above)
                      </p>
                    </div>
                    <div className="flex items-center gap-2 flex-shrink-0">
                      <div className="hidden sm:flex flex-col items-end leading-tight" data-testid="staff-post-closure-overview-summary">
                        <span className="text-xl font-black tabular-nums">{totalBills}</span>
                        <span className="text-[10px] font-bold uppercase opacity-90">new bills</span>
                        <span className="text-sm font-black tabular-nums">{fmt(totalAmt)}</span>
                      </div>
                      <Link href="/day-close">
                        <Button
                          size="sm"
                          variant="secondary"
                          className="h-8 text-xs font-bold bg-white text-orange-800 hover:bg-orange-50 border-0"
                        >
                          Day Close
                        </Button>
                      </Link>
                    </div>
                  </div>
                );
              })()}

              <div className="bg-white dark:bg-card">
                <div className="px-4 py-3 border-b border-gray-100 dark:border-card-border bg-gray-50 dark:bg-muted/30 flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h3 className="text-sm font-bold text-gray-900 dark:text-foreground flex items-center gap-2 flex-wrap">
                      <Users size={14} className="text-emerald-600" /> Staff Activity
                      {staffWithPostClosure.length > 0 && (
                        <span className="px-2 py-0.5 rounded-full bg-orange-600 text-white text-[10px] font-black uppercase tracking-wide flex items-center gap-1">
                          <AlertTriangle size={10} /> {staffWithPostClosure.length} billed after close
                        </span>
                      )}
                    </h3>
                    <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-0.5">
                      Each action stays with the person who did it. Cancel/refund by someone else does not erase the original bill or collection.
                      {staffWithPostClosure.length > 0
                        ? " Main columns use the selected calendar dates; orange After close is LIVE since each staff's last close — not in the closed drawer, and not filtered by the dates above."
                        : " This is not a personal cash-shortage or amount-payable table."}
                    </p>
                  </div>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-gray-50 dark:bg-muted/30 sticky top-0">
                      <tr>
                        <th className="px-3 py-2 text-left font-semibold text-gray-700 dark:text-gray-300 whitespace-nowrap">Staff</th>
                        <th className="px-3 py-2 text-right font-semibold text-gray-700 dark:text-gray-300 whitespace-nowrap">Bills Created</th>
                        <th className="px-3 py-2 text-right font-semibold text-gray-700 dark:text-gray-300 whitespace-nowrap">Cash Collected</th>
                        <th className="px-3 py-2 text-right font-semibold text-gray-700 dark:text-gray-300 whitespace-nowrap">Bills Cancelled</th>
                        <th className="px-3 py-2 text-right font-semibold text-gray-700 dark:text-gray-300 whitespace-nowrap">Cash Refunded</th>
                        <th className="px-3 py-2 text-right font-semibold text-gray-700 dark:text-gray-300 whitespace-nowrap">Digital Collected</th>
                        <th className="px-3 py-2 text-right font-semibold text-gray-700 dark:text-gray-300 whitespace-nowrap">Digital Refunded</th>
                        <th
                          className="px-3 py-2 text-left font-semibold text-orange-800 dark:text-orange-200 whitespace-nowrap"
                          title="Live since each staff's last drawer close — belongs to the next window; ignores the date filter"
                        >
                          After close <span className="ml-1 px-1 py-0.5 rounded bg-orange-600 text-white text-[9px] font-black uppercase">Live</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100 dark:divide-card-border">
                      {(() => {
                        const activityByName = new Map((data?.byStaff ?? []).map((st) => [st.name, st]));
                        const names = Array.from(
                          new Set([
                            ...(data?.byStaff ?? []).map((st) => st.name),
                            ...staffWithPostClosure.map((r) => r.userName),
                          ]),
                        ).sort((a, b) => {
                          const aPc = postClosureByStaff.has(a) ? 1 : 0;
                          const bPc = postClosureByStaff.has(b) ? 1 : 0;
                          if (aPc !== bPc) return bPc - aPc;
                          return a.localeCompare(b);
                        });
                        return names.map((name) => {
                          const st = activityByName.get(name);
                          const pc = postClosureByStaff.get(name);
                          const billsCreated = st ? (st.billsCreated ?? st.grossBilled) : 0;
                          const cashCollected = st ? (st.cashCollected ?? st.cashIn) : 0;
                          const billsCancelled = st ? (st.billsCancelled ?? st.cancelled) : 0;
                          return (
                            <tr
                              key={name}
                              className={
                                pc
                                  ? "bg-orange-50/80 dark:bg-orange-950/20 hover:bg-orange-100/70 dark:hover:bg-orange-950/30"
                                  : "hover:bg-emerald-50/40 dark:hover:bg-muted/20"
                              }
                              data-testid={pc ? `staff-activity-after-close-${name}` : undefined}
                            >
                              <td className="px-3 py-2 font-semibold whitespace-nowrap text-gray-800 dark:text-gray-200">
                                {isSuperAdmin ? (
                                  <button
                                    type="button"
                                    onClick={() => saveStaffFilter(name)}
                                    className="text-left hover:text-primary hover:underline"
                                    title="Filter My Daily Summary to this staff"
                                  >
                                    {name}
                                  </button>
                                ) : (
                                  name
                                )}
                              </td>
                              <td className="px-3 py-2 text-right tabular-nums text-gray-700 dark:text-gray-300">
                                {st ? fmt(billsCreated) : "—"}
                              </td>
                              <td className="px-3 py-2 text-right tabular-nums text-blue-700 dark:text-blue-400">
                                {st ? fmt(cashCollected) : "—"}
                              </td>
                              <td className="px-3 py-2 text-right tabular-nums text-red-600 dark:text-red-400">
                                {st && billsCancelled > 0 ? fmt(billsCancelled) : st ? "—" : "—"}
                              </td>
                              <td className="px-3 py-2 text-right tabular-nums text-orange-600 dark:text-orange-400">
                                {st && st.cashRefunded > 0 ? fmt(st.cashRefunded) : st ? "—" : "—"}
                              </td>
                              <td className="px-3 py-2 text-right tabular-nums text-violet-700 dark:text-violet-400">
                                {st && st.digitalIn > 0 ? fmt(st.digitalIn) : st ? "—" : "—"}
                              </td>
                              <td className="px-3 py-2 text-right tabular-nums text-violet-500 dark:text-violet-400">
                                {st && st.digitalRefunded > 0 ? fmt(st.digitalRefunded) : st ? "—" : "—"}
                              </td>
                              <td className="px-3 py-2 whitespace-nowrap">
                                {pc ? (
                                  <div className="flex flex-col gap-1 items-start">
                                    <span className="tabular-nums font-bold text-orange-900 dark:text-orange-100">
                                      {pc.billCount} bill{pc.billCount !== 1 ? "s" : ""} · {fmt(pc.billTotal)}
                                    </span>
                                    {pc.sameDayBillCount > 0 && <SameDayAfterCloseBadge />}
                                  </div>
                                ) : (
                                  <span className="text-gray-400">—</span>
                                )}
                              </td>
                            </tr>
                          );
                        });
                      })()}
                      {(data?.byStaff?.length ?? 0) > 0 && (
                        <tr className="bg-gray-100 dark:bg-gray-900/40 font-bold border-t-2 border-gray-200 dark:border-gray-700">
                          <td className="px-3 py-2 whitespace-nowrap text-gray-900 dark:text-gray-100">TOTAL (Clinic)</td>
                          <td className="px-3 py-2 text-right tabular-nums">{fmt(data!.byStaff!.reduce((a, st) => a + (st.billsCreated ?? st.grossBilled), 0))}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{fmt(data!.byStaff!.reduce((a, st) => a + (st.cashCollected ?? st.cashIn), 0))}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{fmt(data!.byStaff!.reduce((a, st) => a + (st.billsCancelled ?? st.cancelled), 0))}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{fmt(data!.byStaff!.reduce((a, st) => a + st.cashRefunded, 0))}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{fmt(data!.byStaff!.reduce((a, st) => a + st.digitalIn, 0))}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{fmt(data!.byStaff!.reduce((a, st) => a + st.digitalRefunded, 0))}</td>
                          <td className="px-3 py-2 tabular-nums font-black text-orange-800 dark:text-orange-200">
                            {staffWithPostClosure.length > 0
                              ? `${staffWithPostClosure.reduce((a, r) => a + r.postClosure.billCount, 0)} · ${fmt(staffWithPostClosure.reduce((a, r) => a + r.postClosure.billTotal, 0))}`
                              : "—"}
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
                {s && (
                  <div className="px-4 py-2 bg-emerald-50/80 dark:bg-emerald-950/20 border-t border-emerald-100 dark:border-emerald-900 text-[12px]">
                    <span className="font-bold text-emerald-800 dark:text-emerald-300">Net Cash Available (clinic): </span>
                    <span className="tabular-nums font-extrabold text-emerald-900 dark:text-emerald-200">
                      {fmt((s.netClinicCash ?? (s.cashIn - s.cashRefunded)))}
                    </span>
                    <span className="text-gray-500 dark:text-gray-400 ml-2">
                      = Cash collected {fmt(s.cashIn)} − Cash refunded {fmt(s.cashRefunded)}
                    </span>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ── My Activity Log (Bill Edits + Voucher Edits + Cancellations + Refunds) ── */}
          <MyActivityLog data={data} />
        </>
      )}

      {/* ── Dues Collected ── */}
      {data && data.duesBills.length > 0 && (
        <div className="bg-white dark:bg-card border border-teal-200 dark:border-teal-800 rounded-xl shadow-sm overflow-hidden">
          <div className="px-4 py-3 border-b border-teal-100 dark:border-teal-800 flex items-center justify-between bg-teal-50 dark:bg-teal-900/20">
            <h3 className="text-sm font-bold text-teal-900 dark:text-teal-200 flex items-center gap-2">
              <Receipt size={14} className="text-teal-600" /> Dues Collected
              <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-teal-200 dark:bg-teal-800 text-teal-800 dark:text-teal-200">
                {data.duesBills.length} bills
              </span>
            </h3>
            <span className="text-xs font-bold text-teal-700 dark:text-teal-300 tabular-nums">
              Total collected: {fmt(data.duesBills.reduce((s, b) => s + b.duesCollected, 0))}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-teal-50 dark:bg-teal-900/10">
                <tr>
                  {["Bill #", "Patient Name", "Referral Doctor", "Created By", "Bill Total", "Dues Collected", "Still Pending"].map((h) => (
                    <th key={h} className="px-3 py-2.5 text-left font-semibold text-teal-800 dark:text-teal-300 whitespace-nowrap">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-teal-50 dark:divide-teal-900/20">
                {data.duesBills.map((b) => (
                  <tr key={b.billId} className="hover:bg-teal-50/60 dark:hover:bg-teal-900/10">
                    <td className="px-3 py-2 font-semibold whitespace-nowrap">
                      <Link href={`/billing/${b.billId}`} className="text-primary hover:underline">{b.billNumber}</Link>
                    </td>
                    <td className="px-3 py-2 font-semibold text-gray-800 dark:text-foreground">{b.patientName}</td>
                    <td className="px-3 py-2 text-gray-700 dark:text-gray-300 whitespace-nowrap">
                      {b.referringDoctor ?? <span className="text-gray-400">—</span>}
                    </td>
                    <td className="px-3 py-2 text-gray-600 dark:text-gray-400 whitespace-nowrap text-[11px]">
                      {b.createdByName ?? <span className="text-gray-400">—</span>}
                    </td>
                    <td className="px-3 py-2 tabular-nums text-gray-900 dark:text-foreground font-semibold">{fmt(b.totalAmount)}</td>
                    <td className="px-3 py-2 tabular-nums font-bold text-teal-700 dark:text-teal-400">{fmt(b.duesCollected)}</td>
                    <td className="px-3 py-2 tabular-nums">
                      {b.remainingDues > 0 ? (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300 font-semibold">
                          {fmt(b.remainingDues)}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-green-100 dark:bg-green-900/40 text-green-700 dark:text-green-400 font-semibold">
                          Cleared ✓
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="bg-teal-50 dark:bg-teal-900/10 border-t-2 border-teal-200 dark:border-teal-800">
                <tr>
                  <td className="px-3 py-2 font-bold text-teal-800 dark:text-teal-300" colSpan={5}>
                    Total ({data.duesBills.length} bills)
                  </td>
                  <td className="px-3 py-2 font-bold tabular-nums text-teal-700 dark:text-teal-300">
                    {fmt(data.duesBills.reduce((s, b) => s + b.duesCollected, 0))}
                  </td>
                  <td className="px-3 py-2 font-bold tabular-nums text-amber-600 dark:text-amber-400">
                    {data.duesBills.some((b) => b.remainingDues > 0)
                      ? fmt(data.duesBills.reduce((s, b) => s + b.remainingDues, 0))
                      : <span className="text-green-600 dark:text-green-400">All cleared</span>}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      )}

      {/* ── Outstanding Bills ── */}
      {data && data.outstandingBills.length > 0 && (
        <div className="bg-white dark:bg-card border border-orange-200 dark:border-orange-800 rounded-xl shadow-sm overflow-hidden">
          <div className="px-4 py-3 border-b border-orange-100 dark:border-orange-800 flex items-center justify-between bg-orange-50 dark:bg-orange-900/20">
            <h3 className="text-sm font-bold text-orange-900 dark:text-orange-200 flex items-center gap-2">
              <AlertCircle size={14} className="text-orange-600" /> Outstanding Bills
              <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-orange-200 dark:bg-orange-800 text-orange-800 dark:text-orange-200">
                {data.outstandingBills.length} bills
              </span>
            </h3>
            <span className="text-xs font-bold text-orange-700 dark:text-orange-300 tabular-nums">
              Total outstanding: {fmt(data.outstandingBills.reduce((s, b) => s + b.outstanding, 0))}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-orange-50 dark:bg-orange-900/10">
                <tr>
                  {["Bill #", "Patient Name", "Referral Doctor", "Created By", "Bill Total", "Paid Amount", "Outstanding"].map((h) => (
                    <th key={h} className="px-3 py-2.5 text-left font-semibold text-orange-800 dark:text-orange-300 whitespace-nowrap">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-orange-50 dark:divide-orange-900/20">
                {data.outstandingBills.map((b) => (
                  <tr key={b.billId} className="hover:bg-orange-50/60 dark:hover:bg-orange-900/10">
                    <td className="px-3 py-2 font-semibold whitespace-nowrap">
                      <Link href={`/billing/${b.billId}`} className="text-primary hover:underline">{b.billNumber}</Link>
                    </td>
                    <td className="px-3 py-2 font-semibold text-gray-800 dark:text-foreground">{b.patientName}</td>
                    <td className="px-3 py-2 text-gray-700 dark:text-gray-300 whitespace-nowrap">
                      {b.referringDoctor ?? <span className="text-gray-400">—</span>}
                    </td>
                    <td className="px-3 py-2 text-gray-600 dark:text-gray-400 whitespace-nowrap text-[11px]">
                      {b.createdByName ?? <span className="text-gray-400">—</span>}
                    </td>
                    <td className="px-3 py-2 tabular-nums text-gray-900 dark:text-foreground font-semibold">{fmt(b.totalAmount)}</td>
                    <td className="px-3 py-2 tabular-nums text-green-600 dark:text-green-400">{fmt(b.paidAmount)}</td>
                    <td className="px-3 py-2 tabular-nums font-bold text-orange-700 dark:text-orange-400">
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-orange-100 dark:bg-orange-900/40 text-orange-800 dark:text-orange-300 font-semibold">
                        {fmt(b.outstanding)}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="bg-orange-50 dark:bg-orange-900/10 border-t-2 border-orange-200 dark:border-orange-800">
                <tr>
                  <td className="px-3 py-2 font-bold text-orange-800 dark:text-orange-300" colSpan={4}>
                    Total ({data.outstandingBills.length} bills)
                  </td>
                  <td className="px-3 py-2 font-bold tabular-nums text-gray-900 dark:text-foreground">
                    {fmt(data.outstandingBills.reduce((s, b) => s + b.totalAmount, 0))}
                  </td>
                  <td className="px-3 py-2 font-bold tabular-nums text-green-600 dark:text-green-400">
                    {fmt(data.outstandingBills.reduce((s, b) => s + b.paidAmount, 0))}
                  </td>
                  <td className="px-3 py-2 font-bold tabular-nums text-orange-700 dark:text-orange-300">
                    {fmt(data.outstandingBills.reduce((s, b) => s + b.outstanding, 0))}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      )}

      {/* ── Discounts Given — detailed table (Owner / Admin only) ── */}
      {isOwner && data && data.discountBills.length > 0 && (() => {
        const discBills = data.discountBills;
        const totalGross = discBills.reduce((s, b) => s + b.grossAmount, 0);
        const totalDiscount = discBills.reduce((s, b) => s + b.discountGiven, 0);
        const totalPending = discBills.reduce((s, b) => s + b.balanceAmount, 0);
        return (
          <div className="bg-white dark:bg-card border border-amber-200 dark:border-amber-800 rounded-xl shadow-sm overflow-hidden">
            <div className="px-4 py-3 border-b border-amber-100 dark:border-amber-800 flex items-center justify-between bg-amber-50 dark:bg-amber-900/20">
              <h3 className="text-sm font-bold text-amber-900 dark:text-amber-200 flex items-center gap-2">
                <Percent size={14} className="text-amber-600" /> Discounts Given
                <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-200 dark:bg-amber-800 text-amber-800 dark:text-amber-200">
                  {discBills.length} bills
                </span>
              </h3>
              <span className="text-xs font-bold text-amber-700 dark:text-amber-300 tabular-nums">
                Total discount: {fmt(totalDiscount)}
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-amber-50 dark:bg-amber-900/10">
                  <tr>
                    {["Bill #", "Patient Name", "Referral Doctor", "Bill Total", "Discount Given", "Reason", "Still Pending"].map((h) => (
                      <th key={h} className="px-3 py-2.5 text-left font-semibold text-amber-800 dark:text-amber-300 whitespace-nowrap">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-amber-50 dark:divide-amber-900/20">
                  {discBills.map((b) => {
                    const pct = b.grossAmount > 0 ? ((b.discountGiven / b.grossAmount) * 100).toFixed(1) : "0.0";
                    return (
                      <tr key={b.billId} className="hover:bg-amber-50/60 dark:hover:bg-amber-900/10">
                        <td className="px-3 py-2 font-semibold whitespace-nowrap">
                          <Link href={`/billing/${b.billId}`} className="text-primary hover:underline">{b.billNumber}</Link>
                        </td>
                        <td className="px-3 py-2 font-semibold text-gray-800 dark:text-foreground">{b.patientName}</td>
                        <td className="px-3 py-2 text-gray-700 dark:text-gray-300 whitespace-nowrap">
                          {b.referringDoctor ?? <span className="text-gray-400">—</span>}
                        </td>
                        <td className="px-3 py-2 tabular-nums text-gray-900 dark:text-foreground font-semibold">{fmt(b.grossAmount)}</td>
                        <td className="px-3 py-2 tabular-nums font-bold text-amber-600 dark:text-amber-400">
                          {fmt(b.discountGiven)}
                          <span className="ml-1 text-[10px] font-normal text-amber-500 dark:text-amber-400">({pct}%)</span>
                        </td>
                        <td className="px-3 py-2 text-gray-700 dark:text-gray-300 whitespace-nowrap max-w-[200px]">
                          <div className="flex flex-col gap-0.5">
                            <span>{b.discountReason ?? <span className="text-gray-400">—</span>}</span>
                            {b.discountReasonNote && (
                              <span className="text-[10px] text-amber-600 dark:text-amber-400 italic truncate" title={b.discountReasonNote}>
                                Note: {b.discountReasonNote}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-2 tabular-nums">
                          {b.balanceAmount > 0 ? (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300 font-semibold">
                              {fmt(b.balanceAmount)}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-green-100 dark:bg-green-900/40 text-green-700 dark:text-green-400 font-semibold">
                              Cleared ✓
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot className="bg-amber-50 dark:bg-amber-900/10 border-t-2 border-amber-200 dark:border-amber-800">
                  <tr>
                    <td className="px-3 py-2 font-bold text-amber-800 dark:text-amber-300" colSpan={3}>
                      Total ({discBills.length} bills)
                    </td>
                    <td className="px-3 py-2 font-bold tabular-nums text-gray-900 dark:text-foreground">{fmt(totalGross)}</td>
                    <td className="px-3 py-2 font-bold tabular-nums text-amber-600 dark:text-amber-400">{fmt(totalDiscount)}</td>
                    <td />
                    <td className="px-3 py-2 font-bold tabular-nums text-amber-600 dark:text-amber-400">
                      {totalPending > 0
                        ? fmt(totalPending)
                        : <span className="text-green-600 dark:text-green-400">All cleared</span>}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        );
      })()}

      {/* Secondary boxes — collapsible, collapsed by default, below Discounts Given */}
      {data && data.payments.length > 0 && (
        <SummaryCollapsibleBox
          title="Payments Collected by Me"
          icon={<Wallet size={14} className="text-green-600" />}
          testId="payments-collected-by-me"
        >
          <div className="divide-y divide-gray-100 dark:divide-card-border">
            {data.payments.map((p) => (
              <div key={p.id} className="flex items-center justify-between px-4 py-2.5 hover:bg-gray-50 dark:hover:bg-muted/20">
                <div className="flex items-center gap-3 min-w-0">
                  <Banknote size={13} className="text-green-500 flex-shrink-0" />
                  <div className="min-w-0">
                    <Link href={`/billing/${p.billId}`} className="text-xs font-semibold text-primary hover:underline">{p.billNumber}</Link>
                    {(() => {
                      const oldBillDay = billRaisedOnAnotherDay(p.billCreatedAt, p.createdAt);
                      return oldBillDay ? (
                        <span
                          className="ml-1.5 px-1.5 py-0.5 rounded text-[9px] font-semibold bg-gray-100 text-gray-600 dark:bg-muted dark:text-gray-300"
                          title={`Bill raised on ${oldBillDay}`}
                        >
                          of {oldBillDay}
                        </span>
                      ) : null;
                    })()}
                    <p className="text-[10px] text-gray-500 truncate">
                      {p.patientName || "Unknown"}
                      {p.referringDoctor ? ` · ${p.referringDoctor}` : " · No referral"}
                      {" · "}
                      {fmtTime(p.createdAt)}
                    </p>
                  </div>
                </div>
                <div className="text-right">
                  <p className="text-xs font-bold text-green-700 dark:text-green-400 tabular-nums">{fmt(p.amount)}</p>
                  <p className="text-[10px] text-gray-500 capitalize">{p.method}</p>
                </div>
              </div>
            ))}
          </div>
        </SummaryCollapsibleBox>
      )}

      {data && data.bills.length > 0 && (
        <SummaryCollapsibleBox
          title="Bills Created by Me"
          icon={<IndianRupee size={14} className="text-emerald-600" />}
          headerRight={
            <Link href="/billing" className="text-xs font-semibold text-primary hover:underline flex items-center gap-1">
              All bills <ArrowRight size={11} />
            </Link>
          }
          testId="bills-created-by-me"
        >
          <div className="overflow-x-auto snap-x">
            <table className="w-full text-xs min-w-[800px]">
              <thead className="bg-gray-50 dark:bg-muted/30">
                <tr>
                  {["Bill #", "Patient", "Total", "Paid", "Balance", "Discount", "Status", "Referral Doctor"].map((h) => (
                    <th key={h} className="px-3 py-2.5 text-left font-semibold text-gray-700 dark:text-gray-300 whitespace-nowrap">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-card-border">
                {data.bills.map((b) => (
                  <tr key={b.id} className="hover:bg-gray-50 dark:hover:bg-muted/20">
                    <td className="px-3 py-2 font-semibold">
                      <Link href={`/billing/${b.id}`} className="text-primary hover:underline">{b.billNumber}</Link>
                    </td>
                    <td className="px-3 py-2 text-gray-800 dark:text-foreground font-semibold">{b.patientName}</td>
                    <td className="px-3 py-2 font-semibold text-gray-900 dark:text-foreground tabular-nums">{fmt(b.totalAmount)}</td>
                    <td className="px-3 py-2 text-green-700 dark:text-green-400 tabular-nums">{fmt(b.paidAmount)}</td>
                    <td className="px-3 py-2 tabular-nums" style={{ color: b.balanceAmount > 0 ? "#dc2626" : "#16a34a" }}>{fmt(b.balanceAmount)}</td>
                    <td className="px-3 py-2 text-amber-600 tabular-nums">{b.discount > 0 ? fmt(b.discount) : "—"}</td>
                    <td className="px-3 py-2">
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-bold capitalize"
                        style={{ background: `${statusColors[b.status] ?? "#94a3b8"}22`, color: statusColors[b.status] ?? "#94a3b8" }}>
                        {b.status}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-gray-700 dark:text-gray-300 whitespace-nowrap">
                      {b.referringDoctor ? b.referringDoctor : <span className="text-gray-400">—</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="bg-gray-50 dark:bg-muted/30 border-t-2 border-gray-200 dark:border-card-border">
                <tr>
                  <td className="px-3 py-2 font-bold text-gray-800 dark:text-foreground" colSpan={2}>Total ({data.bills.length} bills)</td>
                  <td className="px-3 py-2 font-bold tabular-nums text-gray-900 dark:text-foreground">{fmt(data.bills.reduce((s, b) => s + b.totalAmount, 0))}</td>
                  <td className="px-3 py-2 font-bold tabular-nums text-green-700">{fmt(data.bills.reduce((s, b) => s + b.paidAmount, 0))}</td>
                  <td className="px-3 py-2 font-bold tabular-nums text-red-600">{fmt(data.bills.reduce((s, b) => s + b.balanceAmount, 0))}</td>
                  <td className="px-3 py-2 font-bold tabular-nums text-amber-600">{fmt(data.bills.reduce((s, b) => s + b.discount, 0))}</td>
                  <td colSpan={2} />
                </tr>
              </tfoot>
            </table>
          </div>
        </SummaryCollapsibleBox>
      )}

      {isOwner && (
        <>
          <SummaryCollapsibleBox
            title="Inventory"
            icon={<Package size={14} className="text-amber-600" />}
            headerRight={
              <Link href="/inventory" className="text-[11px] font-semibold text-primary hover:underline whitespace-nowrap">
                Open Inventory →
              </Link>
            }
            testId="inventory-low-stock"
          >
            <LowStockKpi hideHeader />
          </SummaryCollapsibleBox>

          <SummaryCollapsibleBox
            title="Imaging vs PACS"
            icon={<ScanSearch size={14} className="text-violet-600" />}
            headerRight={
              <Link href="/radiology/my-collection?filter=unbilled" className="text-[11px] font-semibold text-primary hover:underline whitespace-nowrap">
                Match Center →
              </Link>
            }
            testId="imaging-vs-pacs"
          >
            <BillingVsPacsKpi from={from} to={to} hideHeader />
          </SummaryCollapsibleBox>

          <SummaryCollapsibleBox
            title="Clinic Peak / Billing Lane"
            icon={<Gauge size={14} className="text-primary" />}
            testId="my-daily-billing-peak"
          >
            <div className="p-3">
              <BillingPeakMonitorPanel compact hideTitle />
            </div>
          </SummaryCollapsibleBox>
        </>
      )}

      {/* Empty state */}
      {!isLoading && data && data.bills.length === 0 && data.payments.length === 0 && (
        <div className="bg-white dark:bg-card border border-gray-200 dark:border-card-border rounded-xl p-10 text-center">
          <IndianRupee size={36} className="text-gray-300 mx-auto mb-3" />
          <p className="font-semibold text-gray-700 dark:text-gray-300">No activity found</p>
          <p className="text-sm text-gray-500 mt-1">No bills or payments for {data.staffName} in this period.</p>
        </div>
      )}

      {/* Drill-down modal — reuses this page's own date range + staff filter */}
      <SummaryDrilldownModal
        type={drilldownType}
        from={from}
        to={to}
        staffName={isSuperAdmin && staffFilter.trim() ? staffFilter.trim() : null}
        onClose={() => setDrilldownType(null)}
      />
      </div>
    </div>
  );
}
