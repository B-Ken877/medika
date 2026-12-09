# Issue #158 — Full end-to-end simulated day, visual audit, and defect review

**Date:** 2026-12-09 · **Commit under audit:** `cc6f760` (PR #157 merge, main) · **Branch:** `audit/issue-158-e2e`
**Auditor environment:** Linux sandbox, Node 24, embedded PostgreSQL 17.5 (repo devDependency), API `server.js` on :3000, `medika-web` (Next 14) on :4100, `medika-admin` (Next 14) on :4000, `agent-browser` (headless Chromium) for the UI walk-through.
**Data:** 100% synthetic accounts (`audit.*`) and fixtures (`DEMO-AUDIT-…` doctors, simulation pharmacy/courier). No real patient/doctor/payment/pharmacy/WhatsApp traffic. No real transfers — payments ran on the product's built-in simulation path (`PAYMENT_SIMULATION=1 PAYMENT_SIMULATION_OPEN=1`, local only).

---

## 1. Executive summary

**Verdict: PASS with no confirmed product defects found in scope.** The full operating day — patient request through agent handling, both payment paths (member-device simulation and the manual four-eyes MonCash chain), doctor consultation lifecycle, prescription, medication ordering, simulated delivery, courier leg, wallet accounting, admin reconciliation — executed end-to-end with correct state transitions, idempotency, role isolation, and consistent cross-view data. Every previously identified invariant (agent-only entry #156, payment controls #151, uniqueness #60, replay #40, routing/park #79) held under live exercise.

**Top risks (unchanged by this audit, mostly owner-side):**
1. **Production functional verification remains BLOCKED** from the sandbox (no Vercel log access; `medikahaiti.site` is the legacy VPS host; the Vercel deployment URL is authentication-protected). Migration 019 was verified in schema locally (19/19 applied, `requested_doctor_id` present) and auto-migrate is the verified 018 mechanism — but the production runtime log line `[auto-migrate] 19 migration(s) applied` still needs an owner-side check.
2. **Android has no Gradle/SDK in this sandbox** — the mobile app's new `AgentAssistScreen` navigation is verified by full-source reference sweep only (no residual intake/PaymentActivity references), not by a compiled build.
3. **Waiting-for-doctor reroute latency:** when the specialty pool is exhausted, a consultation parks in `RECHERCHE_MEDECIN` until the waiting-retry timer (`reroute_after`, minutes) fires on the next lifecycle sweep. Correct by design, but operationally a small specialty pool (1–2 doctors) means long human waits — an owner-side capacity consideration, not a code defect.

**Code changes made by this audit:** none required — zero confirmed P0/P1/P2 product defects. Every initial FAIL traced to audit-harness artifacts (wrong payload shapes, polling only one agent, unavailability of fixture doctors for the specialty) or to documented design decisions (anti-enumeration `200 + null` on foreign consultation reads, login throttling, delivery billing state split). The journey scripts are committed under `docs/audit/issue-158/scripts/` for reproducibility.

---

## 2. Route / role / flow matrix (exercised)

| Flow | Patient | Agent | Supervisor | Doctor | Admin | Result |
| --- | --- | --- | --- | --- | --- | --- |
| Login (+ throttle) | PASS | PASS | PASS | PASS | PASS | 429 limiter engages on repeated attempts — token fallback from fixtures used, behavior documented |
| Retired `POST /api/consultations` | 403 + guidance (×3 incl. fabricated payment metadata) | n/a | n/a | n/a | n/a | PASS — no consultation row created (DB-verified) |
| Doctor directory + profile CTA | PASS (UI) | n/a | n/a | n/a | PASS (admin list) | PASS — single agent-assist CTA, preference carried |
| Assist request create / repeat / invalid pref | PASS (idempotent; invalid 400) | n/a | n/a | n/a | n/a | PASS |
| Shift + presence + offer routing | n/a | PASS | n/a | n/a | n/a | PASS — offer → accept; second agent 409 |
| Intake + specialty + price | n/a | PASS | n/a | n/a | n/a | PASS — 750 HTG from price list; guard requires intake + specialty before payment |
| Payment: member_device (simulation) | confirm → 201 + consultation | n/a | n/a | n/a | n/a | PASS — replay returns same id + `replayed: true` |
| Payment: manual_external (four-eyes) | device confirm refused 409 | record → pending_verification | verify (≠ recorder) → verified | n/a | n/a | PASS — self-verify 403, bogus method 400, wrong-state 409 |
| Finalize → booking (+ replay) | n/a | PASS | n/a | n/a | n/a | PASS — same consultationId on replay; one-active invariant holds |
| Doctor decline → reroute → waiting-retry | n/a | n/a | n/a | PASS | n/a | PASS — REJECTED offer, reroute/`reroute_after` timer, no lost requests |
| Doctor accept → chat → read → prescribe → TERMINE | chat PASS | n/a | n/a | PASS | n/a | PASS — structured prescription; patient reads prescription |
| Wallet / earnings | n/a | n/a | n/a | PASS | PASS (finance) | PASS — 750 gross / 250 fee / 500 net ×3, AVAILABLE |
| Medication order + quote (simulation) | PASS | n/a | n/a | n/a | PASS (admin view) | PASS — REQUESTED → QUOTED (lazy sim engine) → ACCEPTED |
| Medication payment (simulation) | create + verify + idempotent re-verify | n/a | n/a | n/a | n/a | PASS — no double-charge |
| Delivery + courier leg | confirm → DELIVERED | n/a | n/a | n/a | PASS (livraisons) | PASS — strict state machine (out-of-band events 409/400; idempotency key via header) |
| Role isolation | cross-read `200+null` (anti-enumeration, documented); cross-write 404; patient cannot read agent session (403) | agent session readable only by assignee | n/a | doctors see own consultations only | admin sees all | PASS |
| Offer expiry / cancellation | request recoverable + cancellable | offers TTL-limited | n/a | n/a | n/a | PASS — no stuck or lost requests |
| Admin reconciliation | — | — | — | — | PASS | PASS — counts/states consistent across patient/agent/doctor/admin views |

---

## 3. The simulated day (chronological, all times UTC, synthetic data)

| Time | Actor | Action | Result (evidence) |
| --- | --- | --- | --- |
| 09:00 | All | Six synthetic sign-ins | 200 ×6; later reruns hit the login 429 throttle — limiter works |
| 09:02 | Agents 1–2 | `POST /agent/shift/start` + `POST /agent/presence{available}` | Shifts active to 22:46; presence `available` |
| 09:05 | Patient 1 | Retired endpoint probe ×3 (plain / payment metadata / repeat) | 403 + Creole guidance each time; zero rows created |
| 09:10 | Patient 1 | `GET /doctors` | 12 doctors with DEMO licenses; preference target `audit_doctor1` |
| 09:15 | Patient 1 | `POST /assist/requests{preferredDoctorId}` + repeat | 201 → same session on repeat (`existing:true`); preference recorded (`doctor_preference_recorded`) |
| 09:16 | Patient 2 | Invalid `preferredDoctorId` | 400 |
| 09:30 | Agent 1 | Queue poll → offer → accept; agent 2 duplicate accept | Offer `expires_at` +45 s; accept 200; second accept 409 |
| 09:35 | Agent 1 | Session detail | `requestedDoctor` exposed (preference ≠ booking, audit trail present) |
| 09:40 | Agent 1 | Intake (reason/description/urgency/specialty) + payment request | Intake guard then price 750 HTG; `member_device` request created |
| 09:45 | Patient 1 → Agent 1 → Supervisor | Device confirm (pin+phone) → **consultation `cons_fb050b80` created** | Simulation verify → shared booking contract; replay `replayed:true` |
| 09:50 | Patient 2 / Agent 2 / Supervisor | **Manual chain**: manual_external request → device confirm refused → record `AUDIT-MC-2002` → self-verify 403 → bogus method 400 → supervisor verify → finalize → `cons_ce2aeed8` | 16/16 PASS in `journey2b`; replay same id; DB: exactly 1 active consultation per patient; history preserved (2 total for patient 1) |
| 11:00 | Doctor (seed_05) | Declines `cons_8964f5a2` offer | 200 → REJECTED; back to `RECHERCHE_MEDECIN`; reroute parked (specialty pool exhausted) until `reroute_after` |
| 11:05 | Doctor 1 | Waiting-retry fires (`retried:1`) → re-offer → accept → chat → structured prescription | Consultation `TERMINE`; prescription readable by patient |
| 11:20 | Doctor 1 | Second consult (`cons_8964f5a2`) accept → chat → prescribe | `TERMINE` |
| 11:40 | Patient 2 | Medication order (address/city/zone/phone) → sim quote → accept → sim payment create+verify | `REQUESTED→QUOTED→ACCEPTED→PAID`; re-verify idempotent |
| 12:10 | Courier (sim) | Delivery assigned; courier sees job; out-of-band events refused; patient confirms | `DELIVERED` + `delivered_at`; order stays `PAID` (billing terminal state, by design) |
| 12:30 | Patient 1 | Second order, full courier chain probed (`journey3c`) | State machine strict: `PHARMACY_PREPARING→…→AWAITING_CONFIRMATION`; invalid 400/409; confirm → `DELIVERED` |
| 13:00 | Admin | stats / consultations / finance / agents views | Consistent with DB (3 TERMINE, 3 PAID payments, 3 DELIVERED deliveries) |
| 14:00 | Patient 2 | Offer-expiry probe: request → offered (`connecting`) → cancel | Never lost; patient can recover/cancel |
| End | — | Reconciliation queries | See §5 |

---

## 4. Visual audit (real screenshots, headless Chromium)

**Desktop 1440×900 and mobile 390×844** (PWA install prompt observed working; `/ws` realtime connected on the assist page — "Ou konekte ak yon ajan Medika", agent name displayed).

Captured (delivered as audit artifacts alongside this PR; horizontal-overflow probe run on every page: `no h-overflow`):

| File | Role · screen · viewport |
| --- | --- |
| `patient-login-desktop-1440.png` / `patient-login-mobile-390.png` | Patient · login (Creole) · both |
| `patient-dashboard-desktop-1440.png` / `patient-dashboard-mobile-390.png` | Patient · dashboard: single "Kòmanse yon konsiltasyon" entry, history, quick access · both |
| `patient-entry-click-desktop-1440.png` | Patient · entry button "N ap prepare apèl la…" transitional state |
| `patient-assist-waiting-desktop-1440.png` / `patient-assist-mobile-390.png` | Patient · **agent-assist page, realtime connected, callback form (disabled until valid input)** · both |
| `patient-consult-redirect-desktop-1440.png` | Patient · `/app/consult` → server redirect → `/app/assist` (agent-only entry in the real UI) |
| `patient-doctors-desktop-1440.png` / `patient-doctor-profile-desktop-1440.png` | Patient · directory with prices; profile CTA "Pale ak yon ajan sou doktè sa a" |
| `patient-consultations-desktop-1440.png` / `patient-consultations-mobile-390.png` | Patient · history with status + prescription links · both |
| `patient-consultation-chat-desktop-1440.png` / `patient-consultation-mobile-390.png` | Patient · consultation detail: chat, prescription export (PNG/PDF), medication + delivery tracking · both |
| `patient-notifications-desktop-1440.png` | Patient · notification center (14 unread after the day's events) |
| `doctor-home-desktop-1440.png`, `doctor-requests-desktop-1440.png`, `doctor-earnings-desktop-1440.png` | Doctor · portal home, request queue, wallet ("Revni mwen", cycle + history) |
| `agent-console-desktop-1440.png` / `agent-console-mobile-390.png` | Agent · console: shift status, incoming requests, callbacks, active session, day stats · both |
| `admin-login-desktop-1440.png`, `admin-dashboard-desktop-1440.png` / `admin-dashboard-mobile-390.png`, `admin-consultations-desktop-1440.png`, `admin-finance-desktop-1440.png`, `admin-agents-desktop-1440.png` | Admin · French UI: overview cards, consultation table (patients/doctors/urgency/status), finance, agents · both |

**Findings:** layout, spacing, contrast and touch targets read well in both Creole and French; brand is green/white throughout (no blue); roles are clearly identified ("PY Pasyan…", "AY Ajan…", doctor "Espas doktè a", admin "Médecins"); every screen has an obvious next action; empty/loading states render correctly; no horizontal overflow at 390 px. **No visual defects requiring code changes were found.** Guessed URLs (`/app/doctor/requests`, `/app/doctor/wallet`) 404 correctly — the real routes are `/app/consultations` and `/app/wallet` (navigation links verified).

---

## 5. End-of-day operational reconciliation (synthetic-run counts, DB-queried)

| Item | Value |
| --- | --- |
| Requests received (assist sessions created) | 5 (3 progressed to booking; 2 cancelled: expiry probe + reroute probe) |
| Consultations created | 3 — all `TERMINE` (patient 1 ×2, patient 2 ×1); zero duplicates; zero stuck states |
| Payment requests | 2 `member_device` + 1 `manual_external` → 3 `paid` (four-eyes chain closed) |
| Payments | 3 × `PAID` (750 HTG each) |
| Doctor earnings | 3 × {gross 750, platform fee 250, net 500, `AVAILABLE`, payout_id null} — cycle accounting consistent |
| Medication orders | 3 × `PAID` (billing terminal; delivery tracked separately by design) |
| Deliveries | 3 × `DELIVERED` with `delivered_at` |
| Chat messages | 9 (patient+doctor both sides; system messages preserved) |
| Notification outbox | 39 `queued`, 1 `suppressed` (read-in-conversation suppression) — durable queue intact |
| Migrations | 19/19 applied; `agent_sessions.requested_doctor_id` present (019 verified in schema) |
| Unresolved queue items at close of day | 0 |

---

## 6. Verification commands and results (exact)

| Check | Command | Result |
| --- | --- | --- |
| Root tests | `npx vitest run` (repo root) | **57 files / 657 tests passed** |
| Web tests | `cd medika-web && npx vitest run` | **49 files / 617 tests passed** |
| Type check | `cd medika-web && npx tsc --noEmit` | **clean** |
| Web production build | `cd medika-web && npx next build` | **OK** (static + dynamic routes compiled) |
| Admin production build | `cd medika-admin && npm install && npx next build && npx next start -p 4000` | **OK** (served; audited at :4000) |
| Android build | Gradle/SDK | **BLOCKED** — no Android SDK in sandbox; full-source reference sweep clean (no residual intake/PaymentActivity/booking references) |
| Migration 019 | `scripts/migrate.js` + `information_schema` check | 19/19 applied; column present |
| UI walk-through | `agent-browser` (headless Chromium) | 20+ screenshots, 2 viewports, 4 roles; overflow probes clean |

## 7. Defect register

**Confirmed product defects requiring code changes: 0.**

Harness artifacts (investigated and resolved during the audit — documented so future auditors don't repeat them):

1. Journey 1 first run: payment-request 409 — intake description + specialty are mandatory before payment (correct product guard; script payload fixed).
2. Confirm 400 — patient confirm requires 4-digit `pin` + valid `phoneNumber` (correct; script fixed).
3. Offer routing "0 offers" — agents need shift **and** fresh presence, and an agent with an active session is excluded from routing (correct; harness heartbeat + wrap-up added).
4. `paymentMethod` body key ignored — the create route takes `method` (`member_device` | `manual_external`); wrong key yields the default, which is why a "manual" request was momentarily device-payable (script fixed; API behaves as designed).
5. Doctor reroute not instant — parked with `reroute_after` until the waiting-retry timer + lifecycle sweep (by design; re-offer evidenced `retried:1`).
6. Courier event 400s — events use `event_type` with the strict enum and the key must be the `Idempotency-Key` HTTP header (correct; script fixed).
7. Order status after delivery — `medication_orders` stays `PAID` while `medication_deliveries` reaches `DELIVERED` (billing vs logistics split, by design; admin views join both).

**Observations (no change requested):**
- Foreign-consultation reads return `200` with a `null` body — deliberate anti-enumeration (`hides existence`), data never leaks. Writes correctly 404.
- Login throttling engages quickly under repeated attempts — good; document the window for support staff.
- Waiting-retry latency for thin specialty pools — capacity consideration, not a defect.

## 8. Owner action list (NOT production-verified)

1. Confirm in **Vercel runtime logs** that `[auto-migrate] 19 migration(s) applied at cold start` on the next production deploy (same mechanism verified for 018; schema verified locally in this audit).
2. Run the DEPLOYMENT.md sanity curls against the **real production origin** (the sandbox can only reach the legacy VPS host `medikahaiti.site`, which 404s `/api/health`; the Vercel deployment URL requires authentication).
3. Android: run the Gradle/CI build and a device smoke test of the new agent-only flow (`AgentAssistScreen`) before the next app release.
4. External services (real MonCash, WhatsApp, pharmacies, video provider): **NOT TESTED** by design — requires their sandbox credentials and a safe test environment; the product's simulation paths used here are the documented safe substitutes.
5. VAPID/web-push keys: push subscription endpoints were not exercised with real keys in this run (outbox queue verified instead).

## 9. Reproducibility

Journey scripts (self-contained, synthetic accounts only, local embedded PostgreSQL):
`docs/audit/issue-158/scripts/issue158-boot-pg.js`, `issue158-seed-users.js`, `issue158-journey1.js` (patient+agent device-payment day), `issue158-journey1b.js` (confirm-replay + first manual attempt), `issue158-journey2.js` (doctor lifecycle + wallet + wrap-up), `issue158-journey2b.js` (manual four-eyes chain), `issue158-journey3.js` (decline/reroute/admin/expiry), `issue158-journey3b.js` / `issue158-journey3c.js` (medication + courier chains).

Environment: embedded PostgreSQL :5500 → `DATABASE_URL=postgres://postgres:postgres@localhost:5500/medika`; API `DATABASE_URL=… PAYMENT_SIMULATION=1 PAYMENT_SIMULATION_OPEN=1 node server.js` (:3000); `medika-web` `next dev -p 4100`; `medika-admin` `next start -p 4000`. Evidence JSON: `journey*-evidence.json` (request/response pairs per step).
