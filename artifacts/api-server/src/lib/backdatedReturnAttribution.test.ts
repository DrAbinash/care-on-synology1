import { describe, expect, it } from "vitest";
import {
  attributeReturnToCollection,
  buildLaterReturnRows,
  istDay,
  settlementOf,
  sumReturnsBySettlement,
  type CollectionSource,
  type LaterReturnSource,
} from "./backdatedReturnAttribution";

const identity = (m: string | null | undefined) => m ?? "";

function row(over: Partial<LaterReturnSource> = {}): LaterReturnSource {
  return {
    paymentId: 1,
    billId: 100,
    billNumber: "BILL-100",
    amount: "-350",
    method: "cash",
    notes: "REFUND (test cancel): patient went to another centre",
    recordedByName: "Receptionist-Two",
    createdByName: "Receptionist-One",
    createdAt: "2026-12-06T04:30:00Z",
    billCreatedAt: "2026-12-01T04:30:00Z",
    ...over,
  };
}

describe("settlementOf — which line of the reconciliation a return belongs to", () => {
  it("puts literal cash on the drawer side", () => {
    expect(settlementOf("cash")).toBe("cash");
    expect(settlementOf(" CASH ")).toBe("cash");
  });

  it("puts every recognised non-cash mode on the settlement side", () => {
    for (const m of ["upi", "card", "cheque", "insurance", "bank", "neft"]) {
      expect(settlementOf(m), `${m} is not drawer cash`).toBe("digital");
    }
  });

  it("keeps a gateway-qualified string off the cash side", () => {
    // The historic trap: "Online (ICICI Orange Pay)" failed an exact "online"
    // match and was counted as till money.
    expect(settlementOf("Online (ICICI Orange Pay)")).toBe("digital");
    expect(settlementOf("Web booking (Razorpay)")).toBe("digital");
  });

  it("calls an unrecognised method unknown instead of guessing", () => {
    expect(settlementOf("paypal-extra")).toBe("unknown");
    expect(settlementOf(null)).toBe("unknown");
    expect(settlementOf("")).toBe("unknown");
  });
});

describe("istDay — clinic days, not server days", () => {
  it("buckets an evening UTC instant into the next IST day", () => {
    // 19:30Z on 7 Oct is 01:00 IST on 8 Oct.
    expect(istDay("2026-10-07T19:30:00Z")).toBe("2026-10-08");
    expect(istDay("2026-10-07T18:00:00Z")).toBe("2026-10-07");
  });

  it("says nothing for a missing or unreadable instant", () => {
    expect(istDay(null)).toBe("");
    expect(istDay("not-a-date")).toBe("");
  });
});

describe("buildLaterReturnRows — the rows behind a back-dated difference", () => {
  it("keeps the sign and adds the magnitude the label prints", () => {
    const [r] = buildLaterReturnRows([row()], identity);
    expect(r.amount).toBe(-350);
    expect(r.absAmount).toBe(350);
    expect(r.method).toBe("cash");
    expect(r.settlement).toBe("cash");
    expect(r.recordedBy).toBe("Receptionist-Two");
    // All-staff view: the bill's own creator is who the amber difference lands on.
    expect(r.billCreator).toBe("Receptionist-One");
  });

  it("drops anything that is not money going out", () => {
    const rows = buildLaterReturnRows(
      [row({ amount: "1500" }), row({ paymentId: 2, amount: "0" }), row({ paymentId: 3, amount: "-0.00001" })],
      identity,
    );
    expect(rows).toHaveLength(0);
  });

  it("labels a missing bill number by its id rather than printing blank", () => {
    const [r] = buildLaterReturnRows([row({ billNumber: null, createdByName: null })], identity);
    expect(r.billNumber).toBe("#100");
    expect(r.billCreator).toBeNull();
  });

  it("carries the note's own kind and the typed reason", () => {
    const [r] = buildLaterReturnRows(
      [row({ notes: "REFUND on cancellation: wrong test ordered" })],
      identity,
    );
    expect(r.refundKind).toBe("cancellation");
    expect(r.reason).toBe("wrong test ordered");
  });

  it("pairs the bill's day with the return's day so back-dating is visible", () => {
    const [r] = buildLaterReturnRows([row()], identity);
    expect(r.billDay).toBe("2026-12-01");
    expect(r.returnDay).toBe("2026-12-06");
  });

  it("lists the newest return first", () => {
    const rows = buildLaterReturnRows(
      [
        row({ paymentId: 1, createdAt: "2026-12-06T04:30:00Z" }),
        row({ paymentId: 2, createdAt: "2026-12-08T04:30:00Z" }),
        row({ paymentId: 3, createdAt: "2026-12-07T04:30:00Z" }),
      ],
      identity,
    );
    expect(rows.map((r) => r.paymentId)).toEqual([2, 3, 1]);
  });

  it("applies the caller's method formatting so one screen says UPI, another Web booking", () => {
    const [r] = buildLaterReturnRows(
      [row({ method: "Online (Razorpay)" })],
      (m) => (m ?? "").replace(/^Online/i, "Web booking"),
    );
    expect(r.method).toBe("Web booking (Razorpay)");
    expect(r.settlement).toBe("digital");
  });
});

describe("sumReturnsBySettlement — the split that stops a UPI return reading as a till short", () => {
  it("splits one difference into drawer money and settlement money", () => {
    const rows = buildLaterReturnRows(
      [
        row({ paymentId: 1, amount: "-350", method: "cash" }),
        row({ paymentId: 2, amount: "-1200", method: "upi" }),
        row({ paymentId: 3, amount: "-500", method: "paypal-extra" }),
      ],
      identity,
    );
    const t = sumReturnsBySettlement(rows);
    expect(t).toEqual({ count: 3, total: 2050, cash: 350, digital: 1200, unknown: 500 });
  });

  it("is all zeros when there is nothing to explain", () => {
    expect(sumReturnsBySettlement([])).toEqual({ count: 0, total: 0, cash: 0, digital: 0, unknown: 0 });
  });

  it("never lets the settlement half leak into the cash half", () => {
    const t = sumReturnsBySettlement(
      buildLaterReturnRows([row({ amount: "-350", method: "upi" })], identity),
    );
    expect(t.cash).toBe(0);
    expect(t.digital).toBe(350);
  });
});

function collection(over: Partial<CollectionSource> = {}): CollectionSource {
  return {
    billId: 100,
    amount: "1500",
    recordedByName: "Receptionist-One",
    createdAt: "2026-12-01T04:30:00Z",
    ...over,
  };
}

const byBill = (rows: CollectionSource[]) => {
  const m = new Map<number, CollectionSource[]>();
  for (const r of rows) {
    m.set(r.billId, [...(m.get(r.billId) ?? []), r]);
  }
  return m;
};

describe("attributeReturnToCollection — whose money is going back", () => {
  it("names the collector and the day the money came in", () => {
    const a = attributeReturnToCollection(
      { billId: 100, createdAt: "2026-12-06T04:30:00Z" },
      byBill([collection()]),
    );
    expect(a).not.toBeNull();
    expect(a!.collectedBy).toBe("Receptionist-One");
    expect(a!.collectedDay).toBe("2026-12-01");
    expect(a!.collectedAmount).toBe(1500);
    expect(a!.backdated).toBe(true);
  });

  it("does not call a same-day refund back-dated", () => {
    const a = attributeReturnToCollection(
      { billId: 100, createdAt: "2026-12-01T10:00:00+05:30" },
      byBill([collection({ createdAt: "2026-12-01T09:00:00+05:30" })]),
    );
    expect(a!.backdated).toBe(false);
    expect(a!.collectedDay).toBe("2026-12-01");
  });

  it("ignores money collected after the return, which cannot be what it refunded", () => {
    expect(
      attributeReturnToCollection(
        { billId: 100, createdAt: "2026-12-06T04:30:00Z" },
        byBill([collection({ createdAt: "2026-12-08T04:30:00Z" })]),
      ),
    ).toBeNull();
  });

  it("credits the largest contributor, not the most recent one", () => {
    const a = attributeReturnToCollection(
      { billId: 100, createdAt: "2026-12-06T04:30:00Z" },
      byBill([
        collection({ recordedByName: "Receptionist-Two", amount: "400", createdAt: "2026-12-05T04:30:00Z" }),
        collection({ recordedByName: "Receptionist-One", amount: "1100" }),
      ]),
    );
    expect(a!.collectedBy).toBe("Receptionist-One");
    expect(a!.collectedAmount).toBe(1100);
    expect(a!.otherCollectors).toBe(1);
  });

  it("breaks an exact tie by whoever collected first", () => {
    const a = attributeReturnToCollection(
      { billId: 100, createdAt: "2026-12-06T04:30:00Z" },
      byBill([
        collection({ recordedByName: "Receptionist-Two", amount: "800", createdAt: "2026-12-05T04:30:00Z" }),
        collection({ recordedByName: "Receptionist-One", amount: "800", createdAt: "2026-12-01T04:30:00Z" }),
      ]),
    );
    expect(a!.collectedBy).toBe("Receptionist-One");
  });

  it("shows the biggest collection day and counts the extra ones", () => {
    const a = attributeReturnToCollection(
      { billId: 100, createdAt: "2026-12-06T04:30:00Z" },
      byBill([
        collection({ amount: "400", createdAt: "2026-12-02T04:30:00Z" }),
        collection({ amount: "1100", createdAt: "2026-12-01T04:30:00Z" }),
        collection({ amount: "300", createdAt: "2026-12-04T04:30:00Z" }),
      ]),
    );
    expect(a!.collectedDay).toBe("2026-12-01");
    expect(a!.extraDays).toBe(2);
    expect(a!.collectedAmount).toBe(1800);
  });

  it("adds a person's collections on one day before picking the day", () => {
    const a = attributeReturnToCollection(
      { billId: 100, createdAt: "2026-12-06T04:30:00Z" },
      byBill([
        collection({ amount: "300", createdAt: "2026-12-01T04:30:00Z" }),
        collection({ amount: "300", createdAt: "2026-12-01T09:30:00Z" }),
        collection({ amount: "500", createdAt: "2026-12-03T04:30:00Z" }),
      ]),
    );
    expect(a!.collectedDay).toBe("2026-12-01");
    expect(a!.extraDays).toBe(1);
  });

  it("keeps the day but drops the name when the recorder was never stored", () => {
    const a = attributeReturnToCollection(
      { billId: 100, createdAt: "2026-12-06T04:30:00Z" },
      byBill([collection({ recordedByName: null })]),
    );
    expect(a!.collectedBy).toBeNull();
    expect(a!.collectedDay).toBe("2026-12-01");
    expect(a!.backdated).toBe(true);
  });

  it("says nothing about a bill it has no collections for", () => {
    expect(attributeReturnToCollection(
      { billId: 100, createdAt: "2026-12-06T04:30:00Z" },
      byBill([collection({ billId: 999 })]),
    )).toBeNull();
    expect(attributeReturnToCollection(
      { billId: 100, createdAt: "2026-12-06T04:30:00Z" },
      new Map(),
    )).toBeNull();
  });

  it("refuses to attribute a return to refunds or blank amounts", () => {
    expect(attributeReturnToCollection(
      { billId: 100, createdAt: "2026-12-06T04:30:00Z" },
      byBill([collection({ amount: "-350" }), collection({ amount: "0" })]),
    )).toBeNull();
  });

  it("survives an unreadable refund timestamp without inventing a back-date", () => {
    expect(attributeReturnToCollection(
      { billId: 100, createdAt: "not-a-date" },
      byBill([collection()]),
    )).toBeNull();
  });
});
