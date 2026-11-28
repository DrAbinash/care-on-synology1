# HOPE ↔ CARE Diagnostic Referral — API & Event Contract v1.1

All endpoints are additive and versioned. Inbound (HOPE→CARE) is served by CARE
at `/api/integration/v1`; outbound (CARE→HOPE) is delivered by CARE's outbox to a
partner-configured callback URL. Breaking changes bump the major version and a
new path segment (`/api/integration/v2`).

---

## 1. Authentication

### Inbound (HOPE → CARE)
* Header: `Authorization: Bearer intgk_...`
* The key is issued once via the CARE admin console (`POST /api/integration/admin/partners`),
  stored only as a SHA-256 hash, and scoped to a code-fixed permission allowlist:
  `diagnostic_referral:{create,update,cancel,read}`, `diagnostic_result:acknowledge`.
* Every attempt (allowed or denied) is written to `integration_partner_audit_log`.
* Defence in depth: the payload's `source.org` must equal the credential's `sourceOrgCode`.

### Outbound (CARE → HOPE)
* CARE signs each callback: headers `X-CARE-Event-Id`, `X-CARE-Event-Type`,
  `X-CARE-Timestamp` (unix seconds), `X-CARE-Signature: sha256=<hmac>`.
* `hmac = HMAC_SHA256(secret, "<timestamp>.<rawBody>")` (hex). Secret is read from
  `INTEGRATION_HOPE_SIGNING_SECRET` on the CARE host — never stored in the DB.
* HOPE must verify the signature, reject timestamps older than its skew window
  (replay protection), and dedupe on `eventId` (idempotent receiver).

---

## 2. Inbound endpoints

### `POST /api/integration/v1/diagnostic-referrals`  · `diagnostic_referral:create`
Create/receive a referral. **Idempotent** on `referralUuid` (immutable) and
`idempotencyKey` (per delivery). A repeat returns `200` with `replayed:true`; a
first receipt returns `201`. A repeat is not ignored: its `tests` array is
reconciled against the stored lines — see §2b.

Request:
```jsonc
{
  "referralUuid": "b3c1…",           // optional; CARE generates if absent
  "idempotencyKey": "b3c1…-v1",      // optional
  "source": {
    "org": "HOPE",                    // must match the credential's org
    "patientId": "UHID000123",        // HOPE patients.uhid
    "encounterId": "OPD-2026-0456",   // HOPE opd_visits.visit_no
    "prescriptionId": "RX-789",       // HOPE diagnostic_orders.order_no / prescription id
    "user": "dr.rajesh",              // HOPE prescriber username (created_by)
    "orderedItemCount": 3             // contract 1.1, optional — see §2a below
  },
  "orderedItemCount": 3,              // where the deployed sender actually writes it — §2a
  "patient": {
    "name": "Rajesh Kumar",
    "age": 34, "ageUnit": "years",    // HOPE has no DOB; CARE synthesises one.
                                      // `age` may be fractional (4.5) — see §2c
    "gender": "M",
    "phone": "9876543210",
    "address": "…", "email": "…"      // optional
  },
  "referringDoctor": {
    "id": "D-12", "name": "Dr. Sunita Rao",
    "specialization": "General Medicine", "registrationNo": "MH-45678"
  },
  "clinical": {
    "department": "General Medicine",
    "history": "Fever 5 days, fatigue",
    "provisionalDiagnosis": "? Enteric fever",
    "pregnancyStatus": null
  },
  "priority": "routine",              // routine | urgent | emergency
  "requestedDate": "2026-07-22T09:30:00Z",
  "consent": { "status": "verbal", "metadata": {} },
  "attachments": [],
  "notes": "Patient prefers morning collection",
  "tests": [
    { "code": "CBC", "name": "Complete Blood Count", "modality": "lab" },
    { "code": "LFT", "name": "Liver Function Test", "modality": "lab" },
    { "code": "USGWA", "name": "USG Whole Abdomen", "modality": "radiology" }
  ]
}
```
Response `201`:
```jsonc
{
  "referralUuid": "b3c1…", "referralId": 42, "status": "RECEIVED_BY_CARE",
  "matchStatus": "confirmed|probable|conflict|new",
  "mappingStatus": "all_mapped|partial|unmapped",
  "replayed": false,
  "items": [ { "id": 1, "sourceTestName": "Complete Blood Count", "itemStatus": "mapped", "careTestId": 55, "carePackageId": null } ],
  "expectedItemCount": 3,       // echoed back, null when the sender omitted it
  "receivedItemCount": 3,       // rows CARE actually stored
  "itemCountMismatch": false,
  "contractVersion": "1.1"
}
```

### 2a. `orderedItemCount` — the completeness anchor (contract 1.1)

CARE stores one `diagnostic_referral_items` row per element of `tests[]`, so the array
can arrive shorter than the sheet the doctor signed. On the 27 Nov prescription one
element carried `CBC/B SUGAR/B UREA/S CREATININE/TSH` — five named tests, because a
tight slash is not a boundary to the printer either and the doctor wrote them on one
line. Any boundary the printer honours that the emitter does not has the same effect:
the pieces ship as one long un-matchable name instead of several orders. And an array
can be short for a reason that is not a defect at all — see §2b, where the first
delivery of that same prescription held four lines because the visit only had four
investigations in it at that minute.

Either way CARE cannot tell the two apart: a four-item array is indistinguishable from
an eight-line prescription that was legitimately written as four, and nothing downstream
can reconstruct what was lost, because the lost text is gone.

So the sender states what it counted. `orderedItemCount` is:

- **the number of investigations HOPE put on the prescription**, counted before
  concatenation, not the length of the array it happens to send;
- `integer > 0`, **optional**, and `null` is accepted;
- read from **either** level: the deployed sender writes it at the top of the body,
  while 1.1 documented it inside `source`. CARE takes the top level when both are
  present, because that is the one the current emitter fills. Reading only the
  documented place made this anchor `null` on every referral in production, and a
  guard that never fires is worse than no guard, because it is trusted;
- recorded verbatim on `diagnostic_referrals.expected_item_count`.

When `orderedItemCount !== tests.length`, CARE:

1. **accepts the referral anyway.** It never returns 400 or 409 for this, and it never
   drops a row. A prescription for a real patient must not be refused because a
   bookkeeping field disagrees — the failure mode of a strict check is a denied test.
2. writes `referral.item_count_mismatch` to `diagnostic_referral_events` with
   `reason: "sender_count_differs_from_received_items"`;
3. adds `itemCountMismatch: true` to the `referral.received` payload and to the
   acknowledgement it signs out through the outbox;
4. surfaces a red banner on the referral in CARE's Hope inbox naming both counts, so the
   receptionist calls Hope instead of billing four tests for an eight-test prescription.

A partner on contract 1.0 sends no count. `expected_item_count` stays `null` and the
guard reports nothing — which is the correct answer, not a passing one. The admin screen
must not render "counts agree" for a referral that never said.

Older CARE builds ignore the unknown field, so HOPE can send it today; `contractVersion`
is advisory and is echoed back unchanged in the response body and `/health`.

### 2b. A repeat delivery reconciles the item list (contract 1.1)

HOPE re-emits whenever the visit is saved again, and a doctor commonly adds
investigations after the first send. Care used to short-circuit on
`referralUuid` and return the stored referral **without looking at `tests`**, so
the added lines were discarded while HOPE marked the outbox row `sent`. Measured
on production 2026-11-27: Care accepted four lines at 17:41:55Z, the visit was
re-saved at 17:45:25Z, and the eight-line re-send that arrived at 17:45:54Z
changed nothing. Both screens said the referral was received.

A repeat delivery now:

1. matches each incoming line against the stored ones on **either** its
   normalised name or its code, so a re-typed line or a line that gained a code
   is not inserted twice;
2. inserts the lines Care has never stored, numbered after the existing ones, and
   runs the same catalogue mapping over them — so a late line appears in the
   unmapped queue like any other;
3. stores the newer `orderedItemCount` — either level, per §2a — when the sender
   declares one, so
   §2a's guard reads the current sheet rather than the first one;
4. writes `referral.redelivery_reconciled` with `added`, `addedNames`,
   `withdrawn`, `storedItemCount`, and returns `itemsAdded` in the response body;
5. shows an orange notice on the referral in the Hope inbox saying how many lines
   arrived late.

What it never does:

- **delete.** A line the newer sheet dropped is reported in `withdrawn` and kept;
  it may already be billed. Staff decline it in Care.
- **add anything once the referral is an order.** Past the `PUT … /amend` window
  (`PRESCRIBED`, `OFFERED_TO_CARE`, `SENT_TO_CARE`, `RECEIVED_BY_CARE`,
  `PATIENT_CONTACTED`, `PATIENT_ACCEPTED`) the lines are not inserted: Care writes
  `referral.redelivery_refused` with `wouldAdd` and the inbox names the count, so
  the amendment happens where the money is.
- **emit a second receipt.** One `diagnostic_referral.received` ack per referral;
  a re-delivery does not re-open the patient match or duplicate the audit receipt.

An identical body re-sent (a poller retry, a double save) adds nothing and writes
nothing.

### 2c. `patient.age` — a pair, and it may be fractional (contract 1.1)

HOPE stores age as a decimal with its own unit column, because the counter enters
`4.5 yrs` or `8 mths` for a child; CARE's `diagnostic_referrals.patient_age` is an
integer. Until 28 Nov 2026 the inbound validator demanded `.int()`, so a
six-and-a-half-year-old's prescription was refused with `400` and the referral died
in HOPE's outbox as `dead / http_400`. A decimal age is not malformed data, and the
alternative a receptionist reaches for — typing months into a years box — is worse.

What the receiver does now with `patient.age` + `patient.ageUnit`:

- any **finite, non-negative** number is accepted. Negative and non-numeric are the
  only numeric refusals, and the refusal names the field (`details[].path` =
  `patient.age`) and is logged on the CARE side without quoting the payload;
- a whole number is stored as stated, in its unit;
- a fractional pair is **re-expressed one step down the ladder, never rounded**:
  `6.5 years → 78 months`, `1.5 months → 45 days`. If the finer unit would still
  read as nothing the step repeats (`0.03 years → 11 days`), because "0 months"
  erases a neonate the same way "7 years" erases half a child;
- the unit travels with the value into the inbox list and the detail card, which
  render `78 Mo` rather than a bare `78` beside a name.

The synthetic date of birth is unchanged in shape: Jan-1 of the birth year, floored
from the pair, so `6.5 years` still resolves to `2020-01-01`.

### `GET /api/integration/v1/diagnostic-referrals/:referralUuid` · `diagnostic_referral:read`


Poll status. Returns header status, `matchStatus`, `mappingStatus`, and per-item statuses.

### `PUT /api/integration/v1/diagnostic-referrals/:referralUuid` · `diagnostic_referral:update`
Amend clinical history / provisional Dx / priority / notes **before CARE creates an
order**. `409` once the order exists (use cancellation/amendment).

### `POST /api/integration/v1/diagnostic-referrals/:referralUuid/cancel` · `diagnostic_referral:cancel`
Cancel a pending referral. `409` if it is already billed/sampled/reported (the state
machine forbids the transition) — HOPE must then use CARE's cancellation/amendment flow.

### `POST /api/integration/v1/diagnostic-referrals/:referralUuid/acknowledge` · `diagnostic_result:acknowledge`
HOPE acknowledges a critical result: `{ resultLinkId, acknowledgedBy, method }`.

### `GET /api/integration/v1/health` (open)
`{ ok: true, contractVersion: "1.1" }`. Read this before sending
`orderedItemCount`: a 1.0 build ignores the field rather than rejecting it.

---

## 3. Outbound events (CARE → HOPE callback)

Envelope (POST body to the partner callback URL):
```jsonc
{
  "eventId": "uuid",
  "eventType": "diagnostic_report.finalised",
  "eventVersion": "1.0",
  "idempotencyKey": "diagnostic_report.finalised:<referralUuid>:<reportId>",
  "correlationId": "<referralUuid>",
  "sourceOrg": "CARE", "destinationOrg": "HOPE",
  "occurredAt": "2026-07-22T…",
  "data": { … event-specific … }
}
```

| eventType | when | key `data` fields |
|---|---|---|
| `diagnostic_referral.received` | CARE stored the referral | referralUuid, status, matchStatus, mappingStatus |
| `diagnostic_order.created` | staff accepted → CARE order made | referralUuid, careOrderId, careOrderNumber, status, acceptedItems[] |
| `diagnostic_referral.cancelled` | referral cancelled at CARE | referralUuid, reason |
| `diagnostic_sample.collected` | *(Phase 2)* pathology sample collected for the order | referralUuid, careOrderId, status |
| `diagnostic_study.completed` | *(Phase 2)* radiology study performed | referralUuid, careOrderId, status |
| `diagnostic_order.item_status_changed` | *(Phase 2)* referral header advanced a milestone | referralUuid, careOrderId, status |
| `diagnostic_report.finalised` | patient_report verified/delivered | referralUuid, careOrderId, careReportId, reportNumber, resultType, reportStatus, isCritical, finalisedAt, finalisingDoctor, title, impression, reportRef, reportToken *(Phase 2)* |
| `diagnostic_result.critical` | a finalised report flagged critical | referralUuid, careReportId, reportNumber, criticalNote, resultLinkId, finalisingDoctor |

Reserved for later phases (same envelope): `diagnostic_referral.updated`,
`diagnostic_invoice.created`, `diagnostic_payment.received`,
`diagnostic_report.amended`, `diagnostic_result.acknowledged`.

Delivery guarantees: at-least-once with idempotent receiver; exponential backoff
(30s→…→1h), `maxAttempts` then dead-letter; every attempt logged to
`integration_delivery_attempts`; admin retry via
`POST /api/integration/admin/outbox/:id/retry`.

---

## 4. Staff & admin endpoints (CARE-internal, staff-session auth)

* `GET/…  /api/hope-referrals` — inbox list, `/stats`, `/:id`, and actions
  `contact-patient`, `confirm-patient`, `map-test`, `accept`, `decline`, `cancel`.
* `GET/POST/PUT /api/integration/admin/partners` — provision/rotate partner keys.
* `GET/POST/PUT /api/integration/admin/mappings` — catalogue mapping review.
* `GET /api/integration/admin/outbox`, `/:id/attempts`, `/:id/retry`,
  `POST /api/integration/admin/{dispatch-outbox,reconcile-results}`.

Every event object also carries: Event ID, version, idempotency key, timestamp,
source & destination org, referral/order identifiers, and a correlation id — per
the brief's §20 requirements.
