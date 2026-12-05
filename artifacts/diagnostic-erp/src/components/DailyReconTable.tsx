import { Fragment } from "react";
import { buildReconciliation, type ReconciliationRowKind } from "@/lib/dailySummaryReconciliation";

function inr(n: number) {
  return "₹" + n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

const RECON_ROW_BG: Record<ReconciliationRowKind, string> = {
  in: "#f0fdf4",
  out: "#fef2f2",
  total: "#dcfce7",
  info: "#fef9f0",
};

const RECON_ROW_COLOR: Record<ReconciliationRowKind, string> = {
  in: "#166534",
  out: "#dc2626",
  total: "#14532d",
  info: "#92400e",
};

/**
 * The Daily Reconciliation & Cash Flow statement. Every row that is subtracted
 * here is money that physically moved; bill-axis figures (cancellations,
 * discounts) are printed as information, because a bill that was cancelled and
 * refunded the same day must leave the drawer once, not twice.
 */
export function DailyReconTable({ recon }: { recon: ReturnType<typeof buildReconciliation> }) {
  return (
    <div style={{ overflowX: "auto" }}>
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
        <thead>
          <tr style={{ background: "#f1f5f9" }}>
            <th colSpan={2} style={{ border: "1px solid black", padding: "8px 12px", textAlign: "left", fontWeight: 700 }}>Item</th>
            <th style={{ border: "1px solid black", padding: "8px 12px", textAlign: "right", fontWeight: 700 }}>Amount</th>
          </tr>
        </thead>
        <tbody>
          {recon.sections.map((section) => {
            // The drawer's formula caption is read off its own rows, so a row
            // added here cannot quietly disappear from the explanation — and
            // non-breaking spaces keep the row labels matchable in tests.
            const caption =
              section.key === "drawer"
                ? "= " +
                  section.rows
                    .filter((r) => r.kind === "in" || r.kind === "out")
                    .map((r) => (r.kind === "out" ? "− " : "") + r.label.replace(/ /g, "\u00a0"))
                    .join(" ")
                : "";
            return (
              <Fragment key={section.key}>
                <tr>
                  <td colSpan={3} style={{ border: "1px solid black", padding: "7px 12px", background: "#e2e8f0", fontWeight: 700, fontSize: 12, letterSpacing: "0.04em", textTransform: "uppercase", color: "#1e293b" }}>
                    {section.title}
                  </td>
                </tr>
                {section.rows.map((row) => {
                  const isFinal = section.key === "drawer" && row.kind === "total";
                  return (
                    <tr key={row.key} style={{ background: isFinal ? "#1e293b" : RECON_ROW_BG[row.kind] }}>
                      <td colSpan={2} style={{ border: isFinal ? "3px solid black" : "1px solid black", padding: isFinal ? "10px 12px" : "6px 12px", fontWeight: row.kind === "total" ? 700 : 400, color: isFinal ? "#ffffff" : "#0f172a" }}>
                        {isFinal ? "💵 " : ""}{row.label}
                        {row.note && (
                          <span style={{ fontSize: 10, marginLeft: 6, fontStyle: "italic", color: isFinal ? "#cbd5e1" : "#6b7280" }}>
                            ({row.note})
                          </span>
                        )}
                        {isFinal && (
                          <div style={{ fontSize: 10, fontWeight: 400, opacity: 0.72, marginTop: 2 }}>
                            {caption}
                          </div>
                        )}
                      </td>
                      <td style={{ border: isFinal ? "3px solid black" : "1px solid black", padding: isFinal ? "10px 12px" : "6px 12px", textAlign: "right", fontWeight: row.kind === "total" ? 700 : 400, fontSize: isFinal ? 16 : 13, color: isFinal ? "#bbf7d0" : RECON_ROW_COLOR[row.kind] }}>
                        {row.kind === "out" && row.amount > 0 ? `− ${inr(row.amount)}` : inr(row.amount)}
                      </td>
                    </tr>
                  );
                })}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
