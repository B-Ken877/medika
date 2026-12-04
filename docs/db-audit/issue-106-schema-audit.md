# Issue #106 — Phase 1 read-only audit (production schema / migration mismatch)

**Status: static (repo-side) lane COMPLETE · live (database) lane BLOCKED pending owner-side verification · no production system was touched.**

Audited commit: `8b2030e` (current `main`, production deployment READY per Vercel commit-status 2026-11-05T21:35:52Z). Every statement below is traceable to a file in this repo at that commit; live-database statements are restricted to what issue #106 itself reported and are re-derivable only by the owner.

---

## 1. Method

- Read every migration file `001`–`013` in full (no filename inference).
- Read `scripts/migrate.js` in full and its full git history (`--follow`).
- Inspected `vercel.json`, root `package.json` scripts, `.github/workflows/*`, `server.js` startup, `.env.example`, `docs/DEPLOYMENT.md`.
- Mapped each production runtime error reported in #106 to the exact SQL in `src/`.
- Reconciled the reported production table count against the schema objects the recorded migrations create.

---

## 2. Production state reconciliation (strong internal consistency)

Reported production facts (#106): PostgreSQL 18.6, **12 public tables**, `schema_migrations` = {`001_init.sql`, `002_messaging_upgrade.sql`, `003_message_client_id.sql`, `006_doctor_verification.sql`}.

Schema objects created by 001–003 + 006:

| Source | Objects |
|---|---|
| `001_init.sql` | `schema_migrations`, `users`, `specialties`, `consultations`, `messages`, `payments`, `tickets`, `ticket_messages`, `consultation_notes`, `medical_histories` (10 tables) |
| `002_messaging_upgrade.sql` | `consultation_attachments` (+1 → 11) |
| `003_message_client_id.sql` | column only |
| `006_doctor_verification.sql` | `verification_audit_log` (+1 → **12**) |

**12 = exactly the reported production count.** The reported history and reported table census are mutually consistent — the inspected database is a coherent `001+002+003+006` state. This makes "the audit inspected a random unrelated database" unlikely, though #106's step-2 identity confirmation is still mandatory before any write (§9).

## 3. Migration mechanism (how migrations actually run)

- `scripts/migrate.js` (148 lines, **never modified since creation** — verified via `git log --follow`):
  - applies `db/migrations/*.sql` in **lexicographic filename order**;
  - per file: `BEGIN` → execute → `INSERT INTO schema_migrations (id) VALUES ($1)` → `COMMIT` — **each migration is transactional**; a partial failure rolls back that file completely;
  - **stops on the first failure** (`break`, exit code 1) — it never skips a failed file and never records a file that did not apply;
  - records the **filename** as the id (matches the production history format);
  - after the loop (even after a failure) it still seeds specialties/admin — noteworthy but harmless.
- **No deploy-time migration hook exists**: `vercel.json` defines the three services (`web`, `admin`, `api`) with no `buildCommand` migrations; `server.js` never runs migrations at boot; the two GitHub workflows (`consultation-deadlines.yml`, `notification-dispatch.yml`) are HTTP schedulers only. **Migrations reach production exclusively via a manual `DATABASE_URL=… npm run migrate`.**

## 4. Per-migration analysis (004–013)

| # | File | Objects / changes | Additive? | Data-mutating? | Destructive? | Lock risk | Error mapped (§7) |
|---|---|---|---|---|---|---|---|
| 004 | consultation_lifecycle | `consultations` +`offer_deadline`/`accepted_at`/`expires_at`/`reroute_after` (all NULL-able), status CHECK re-added admitting `EXPIRE`, `consultation_offers` table, 3 partial indexes | yes | no | no (CHECK keeps all legacy values) | brief CHECK re-validation on `consultations` | E3 (42703) |
| 005 | doctor_wallet_payouts | `payouts`, `doctor_earnings` + 4 indexes | yes | no | no | low | — (wallet features silently degraded) |
| 006 | doctor_verification | `users` +`verification_status`/`verified_at`/`verified_by` + CHECK, `verification_audit_log` | yes | no | no | low | — (**already applied in prod**) |
| 007 | push_notifications | `push_subscriptions`, `notification_outbox`, `notifications`, `notification_preferences` | yes | no | no | low | E1 |
| 008 | one_active_consultation | `consultations` +`close_reason`, 2 plpgsql functions, 2 partial unique indexes | yes | **YES — `reconcile_duplicate_active_consultations()` closes duplicate blocking consultations to `EXPIRE` + inserts a system message** (rerunnable, aggregate-only logging, nothing deleted) | no | row locks on blocking rows; brief | — (uniqueness rule not yet enforced) |
| 009 | prescription_documents | `prescription_documents` + 3 indexes (incl. one-active-per-consultation unique) | yes | no | no | low | E4 |
| 010 | medication_orders | `partner_pharmacies`, `medication_orders`, `pharmacy_quotes`, `medication_order_events` | yes | no | no | low | E5 |
| 011 | medication_payments | `medication_payments`; CHECK replace on `medication_orders.status` (+`PAID`) and `medication_order_events.event_type` (+`PAYMENT_VERIFIED`) | yes | no | no | brief CHECK re-validation | E5 |
| 012 | medication_payment_hardening | `medication_payments` +4 cols; CHECK widen (`REVIEW`); index | yes | **YES — backfill `UPDATE medication_payments SET quote_id=…` guarded by `quote_id IS NULL`** (no-op on empty table) | no | low | E5 |
| 013 | medika_delivery_operations | `users.role` CHECK +`delivery`; `delivery_zones` (+1 **INACTIVE** seed row, fail-closed), `medication_orders` +`delivery_city`/`delivery_zone_id`, `medication_deliveries`, `medication_delivery_events`, `medication_delivery_expenses`, `medication_delivery_budgets` | yes | **YES — inserts one INACTIVE zone row** (`ON CONFLICT DO NOTHING`; nothing serviceable until an admin activates) | no | brief CHECK re-validation on `users` | E2 |

No migration issues destructive SQL (`DROP TABLE`, `DELETE`, column drops). All object creation is `IF NOT EXISTS`-guarded; constraint drops are `IF EXISTS`. All amounts remain integer HTG; no financial invariants weakened.

## 5. Dependency / order map (why filename order is the repair order)

```
001 → 002 → 003 → [004 → 008] (008 sets status='EXPIRE'; requires 004's CHECK)
                → [006]        (independent: touches users only)
       005                    (independent: users/consultations/payments from 001)
       007                    (independent: users only)
       009 → 010 → 011 → 012 (FK chain: prescription_documents → medication_orders → payments/hardening)
                    010 → 013 (medication_orders FK + users CHECK)
```

- **004, 005, 006 are mutually independent** (consultations vs new tables vs users). Therefore replaying `004`, `005` on a database where `006` is already recorded — in filename order, exactly what the existing runner does (it skips recorded ids) — is schema-safe. No out-of-order hazard exists anywhere in this chain **provided filename order is respected**.
- The runner requires no code change for the repair.

## 6. The 006 anomaly (006 recorded; 004/005 absent)

The current runner **cannot** have produced this history in a single pass: it applies in filename order and stops at the first failure. A run that reached `006` necessarily recorded `004`/`005` first. Since `git log --name-status` shows the files were added once, in order (004/005 in `90a1883`, 006 in `04360ef`), and never renamed or deleted, plausible explanations are:

1. **Out-of-band application**: an operator applied `006` directly (e.g., during the trust-feature rollout) — via psql — and inserted its id into `schema_migrations` in the runner's format (or a tool did).
2. **A historical failure + manual workaround**: 004 (or 005) failed on production data at the time, and the operator manually applied only 006.
3. History-table timestamps would disambiguate: if `applied_at(006)` is **not** between `applied_at(003)` and `applied_at(007)` — or 006's `applied_at` predates 004's commit date — out-of-band application is proven. **Requires the live read-only query (§9, Q3).**

Notably, the observed runtime errors are consistent with 004/005 being absent **and** 006 being present (§7), so the anomaly is real state, not an inspection artifact.

## 7. Runtime error → missing object mapping (verified against source at `8b2030e`)

| # | Observed production error | Exact code | Missing object | Migration |
|---|---|---|---|---|
| E1 | `GET /api/notifications/unread` — DatabaseError ×20 | `src/routes/notifications.js:139` `SELECT count(*)::int FROM notifications WHERE user_id=$1 AND read_at IS NULL` (also `:132`) | `notifications` table | **007** |
| E2 | `GET /api/delivery-zones` — DatabaseError ×5 | `src/routes/medication-orders.js:36` → reads `delivery_zones` | `delivery_zones` table | **013** |
| E3 | Opportunistic lifecycle enforcement — `42703 undefined column` ×5 | `src/consultation-lifecycle.js:120-155` writes `offer_deadline` / `reroute_after` on `consultations` | 4 columns from **004**; amplified every 10 min by the GitHub Actions deadline scheduler hitting the same endpoints |
| E4 | Consultation prescription endpoints — DatabaseError | `src/repos/prescriptions.js:175,196` reads/inserts `prescription_documents` | `prescription_documents` table | **009** |
| E5 | Consultation medication-order endpoints — DatabaseError | `src/repos/medication-orders.js:428,438,533,604` uses `medication_orders`; quote/payment flows use `pharmacy_quotes`, `medication_payments` | tables of **010/011/012** |

Also degraded (no error observed yet): doctor wallet/payouts ledger absent (005) → earnings never materialize; one-active-consultation invariant not enforced (008); push subscriptions/outbox absent (007).

## 8. Constraint-naming pre-flight (repair-safety check)

Later migrations drop constraints by explicit name (`consultations_status_check` in 004, `users_role_check` in 013, `medication_orders_status_check` / `medication_order_events_event_type_check` in 011/012, `medication_payments_status_check` in 012). On any database built by this chain in filename order, PostgreSQL auto-names inline single-column CHECKs exactly `<table>_<column>_check`, so the `DROP … IF EXISTS` + re-`ADD` pairs behave correctly. **Pre-flight requirement before repair (live, read-only):** confirm the actual constraint names in the production catalog (§9, Q4) — a database whose constraints carry collision-suffixed names would make a `DROP IF EXISTS` a silent no-op and leave a stale stricter CHECK alongside the new one (e.g., status `EXPIRE` or role `delivery` would then fail at runtime).

## 9. Open items requiring the owner (live lane of phase 1 — steps 2–3)

The agent has no Vercel/Neon access and must never handle or reveal credentials. Requested (non-secret, read-only):

- **Q1 (identity):** confirm which Neon project/branch/database is wired to the Vercel **production** environment (`DATABASE_URL`, Production scope). Non-secret identifiers only (project name/id, branch name, database name, region).
- **Q2 (preferred execution path):** create a **Neon branch** of the production database and grant the agent access to that branch, or run the phase-1 queries below on the owner's side. A branch gives the repair a full-fidelity rehearsal target with zero production risk.
- **Q3 (history + anomaly):** `SELECT id, applied_at FROM schema_migrations ORDER BY applied_at;`
- **Q4 (catalog pre-flight):** constraint names + table census:
  `SELECT conrelid::regclass AS tbl, conname FROM pg_constraint WHERE contype='c' AND connamespace='public'::regnamespace ORDER BY 1,2;`
  and `SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY 1;`
- **Q5 (column presence):** `SELECT column_name FROM information_schema.columns WHERE table_name='consultations' AND column_name IN ('offer_deadline','accepted_at','expires_at','reroute_after','close_reason');` — expected: 0 rows now, 5 after repair.

## 10. Phase 2 repair plan (draft — NOT executed; approval gate applies)

1. **Rehearsal on a Neon branch of production** (Q2): run `npm run migrate` against the branch. Expected: applies `004, 005, 007, 008, 009, 010, 011, 012, 013` in filename order; skips recorded `001, 002, 003, 006`. Zero failures expected; 008's reconcile reports aggregate kept/cancelled counts on branch data.
2. **Data-impact review on the branch**: inspect 008's cancelled rows (status `EXPIRE`, `close_reason='duplicate_open_consultation'`), 012's backfilled `quote_id`s, 013's single INACTIVE seed row. No deletions anywhere.
3. **Apply to production** only after explicit owner approval, via the existing runner (`DATABASE_URL=… npm run migrate`) — no new runner, no automatic hook. Estimated duration: seconds-to-low-minutes total; longest statements are CHECK re-validations on `users`/`consultations` (small tables). Downtime: none expected; brief row locks during 008's reconcile of blocking rows.
4. **Rollback / recovery**: Neon branch restore point / backup verified **before** starting (issue-mandated). Each migration commits atomically; a mid-run failure leaves all previously committed migrations in place and the failed one fully rolled back — re-running after correction resumes cleanly (recorded ids are skipped).
5. **Post-migration verification (read-only)**: Q3/Q4/Q5 re-queries; then endpoint smoke tests: unread notifications, delivery-zones, lifecycle enforcement (no 42703), prescription issuance/retrieval on a test consultation, medication-order + quote + MonCash payment flow with existing payment records untouched, patient/doctor consultation workflows.
6. **Runtime confirmation**: Vercel production logs show no new DatabaseError/42703 occurrences after repair.

## 11. Local-validation note

The agent sandbox has no local PostgreSQL and installing one is not possible in this environment; the Neon-branch rehearsal (§10.1) is strictly stronger than a local test database because it rehearses against real production data shape. This satisfies the issue's "local/test-database validation" lane as soon as the branch exists.

---

## 12. Addendum (2026-12-02): the code lane moved — `auto-migrate` landed on `main`

Sections §3 and §11 above were written at commit `8b2030e`. Since then, `main` has changed in ways that materially affect this incident:

1. **`src/auto-migrate.js` + `db/migrations-bundle.js` now exist** (added with the agent-operations work, PRs #142–#149). Every API cold start — including production — applies all migrations absent from `schema_migrations`, each in its own transaction under `pg_advisory_xact_lock(813622010)`, re-checked under the lock, fail-open (the gate opens even on failure, with a precise log line), `AUTO_MIGRATE=0` opt-out. `create-app.js` gates every request on it. **The §3 conclusion "migrations reach production exclusively via manual `npm run migrate`" is therefore obsolete.** Unless production has not redeployed since this landed, the next cold start IS the repair: the observed out-of-order history (001, 002, 003, 006 recorded) is handled by design — pending files apply in filename order, recorded ids are skipped, and the audit's dependency map (§5) shows no out-of-order hazard in that direction (004/005 are independent of the recorded 006).
2. **Migrations 014–018 are new since the audit** and are part of the pending set production will receive:

| # | File | Content | Additive? | Data-mutating? | Notes |
|---|---|---|---|---|---|
| 014 | medika_flow_simulation | simulation pharmacy + courier seed, delivery budget column | yes | **YES — seeds `PHARMA_SIM_DEMO` pharmacy row + `USER_SIM_LIVREUR` user** (simulation infrastructure, `ON CONFLICT DO NOTHING`) | test/dev-facing, harmless to keep |
| 015 | agent_operations | agent contact-center schema: profiles, shifts, presence, sessions, queue, assignments, callbacks, events/notes (audit trail) | yes | no | new feature area (PRs #142–#149) |
| 016 | consultation_channel | `consultations.channel TEXT DEFAULT 'SELF'` | yes | no | no CHECK constraint (documented values only) |
| 017 | agent_payment_requests | member-device payment requests + agent-captured intake columns | yes | no | partial unique referees |
| 018 | agent_manual_moncash | Phase 1 manual external MonCash (issue #151): `payment_method`, `transaction_ref` (+ unique partial index), four-eyes verification columns (DB CHECK), statuses `pending_external/pending_verification/verified/needs_review`, `expires_at` DROP NOT NULL | yes | no | widens `uq_agent_payment_pending` to all money-in-flight statuses |

3. **The test suite now covers the healing path** (`tests/auto-migrate.test.js` boots the real `server.js` against fresh databases; `tests/migrations-bundle.test.js` guards bundle drift).

**What this changes in the incident posture:** the repair may already have effectively happened (or will happen automatically at the next production cold start). That does NOT close the issue — §9's owner items remain mandatory (identity confirmation of the exact Neon project behind Vercel production, history timestamps, runtime-log confirmation that the E1–E5 errors stopped) — but it changes the risk question from "how do we apply the repair" to "has the repair already self-applied, and did it succeed".

## 13. Rehearsal evidence (2026-12-02, no production access used)

`scripts/rehearse-production-migration-state.js` reproduces the observed production state on a throwaway embedded PostgreSQL (schema_migrations = exactly {001, 002, 003, 006}) and rehearses BOTH repair lanes. Actual run result — **all checks passed**:

- **Lane A — manual runner** (`scripts/migrate.js`, the audit's §10 mechanism): applied `004, 005, 007, 008, 009, 010, 011, 012, 013, 014, 015, 016, 017, 018` in filename order, skipping the recorded four; final history == all 18 files; specialties seeded; no admin seeded.
- **Lane B — auto-migrate cold start** (`server.js` boot): healthy; applied exactly the 14 pending migrations; same final history.
- **E1–E5 objects all present after repair** (`notifications`, `delivery_zones`, `consultations.offer_deadline`/`reroute_after`, `prescription_documents`, `medication_orders`, `medication_payments`, plus `agent_payment_requests` and the 018 columns).
- **§8 constraint-name pre-flight PASSES**: `consultations_status_check`, `users_role_check`, `medication_orders_status_check`, `medication_order_events_event_type_check`, `medication_payments_status_check`, `agent_payment_requests_status_check`, `agent_payment_requests_four_eyes_check`, `agent_payment_requests_verification_method_check` all exist under exactly those names after the chain applies — the `DROP … IF EXISTS` + re-`ADD` pairs behave correctly on any database built by this chain.
- 008's `reconcile_duplicate_active_consultations()` present. Public table count after repair: 43.

Residual uncertainty (unchanged from §6/§9): the rehearsal proves the chain heals a database that matches the REPORTED production state; it cannot prove the live database matches that report. Q1 (identity), Q3 (history timestamps), Q4 (live constraint names) and the post-repair Vercel log check therefore remain the closing evidence for §14/Definition of done.

## 14. Revised action plan

1. **Owner confirms identity** (§9 Q1) and runs Q3–Q5 read-only queries (or grants a Neon branch) — non-secret results posted here.
2. If production has already cold-started since the auto-migrate change: check Vercel logs for `[auto-migrate] applied …` / `[auto-migrate] FAILED …` lines. Any `FAILED` line names the migration + error code — do NOT retry blindly; post it here.
3. If production has NOT yet self-healed: no manual action is strictly required — the next deploy applies the same sequence rehearsed in §13. If manual control is preferred (owner's call, per the §2 approval gate): `DATABASE_URL=… npm run migrate` applies exactly the lane-A sequence; rehearsal evidence says zero failures are expected.
4. Post-repair: re-run Q3–Q5 (expected: 18 rows in schema_migrations; 43 public tables; the §13 object/constraint list), then endpoint smoke tests (unread notifications, delivery-zones, prescription retrieval, medication order, one-active guard) and confirm Vercel runtime logs no longer show the E1–E5 failures.
5. Note for review: the observed 006-anomaly (§6) remains explained only after Q3's `applied_at` timestamps — no longer a repair blocker (order-independence proven in rehearsal), but still required for the incident record.

---

## 15. Live production verification (2026-12-04)

The historical production observation in §2/§13 remains the original incident snapshot. This section records the subsequent read-only inspection and the completed production repair.

### Database identity evidence

- Vercel project: `medika`, Git-linked to `B-Ken877/medika`.
- Neon project: `floral-tooth-20370420`; production branch: `main` (`br-nameless-shadow-b88w9dmn`).
- This Neon project contains Vercel-created preview branches for the Medika PR refs, parented to `main`, and the expected Medika schema (43 public base tables). This is the strongest available linkage evidence for the production database.
- Vercel masks the integration-backed `DATABASE_NEON_PROJECT_ID` value, so a direct string comparison could not be performed. No database credentials were read or disclosed.

### Final production schema state

- `schema_migrations` contains **001–018**. Migration `018_agent_manual_moncash.sql` was recorded at **2026-12-04 17:34:42.843 UTC**.
- Public base-table count remains **43**.
- The `agent_payment_requests.transaction_ref` column exists.
- The unique index `uq_agent_payment_transaction_ref` exists.
- Both `agent_payment_requests_four_eyes_check` and `agent_payment_requests_verification_method_check` exist.
- The five consultation lifecycle columns (`offer_deadline`, `accepted_at`, `expires_at`, `reroute_after`, `close_reason`) remain present.
- The historical 006 ordering anomaly remains visible: 006 was applied on 2026-10-28, before 004/005 on 2026-11-09. It did not prevent the completed 018 migration.

### Cold-start failure and repair

The first production deployment of PR #152 logged `[auto-migrate] failed: Connection terminated due to connection timeout`. The migration gate was fail-open, so `/api/health` still returned 200 while migration 018 remained unapplied. The subsequent database-backed specialty-price endpoint worked, consistent with a transient cold-start connection timeout.

PR #154 added bounded retries for known transient PostgreSQL transport/startup errors around the migration-history read and each migration transaction. Permanent SQL/authentication errors are not retried, and a migration is reported as applied only after COMMIT succeeds. The same retry-enabled code applied 018 on the isolated Vercel preview branch before production rollout.

### Production deployment smoke checks

Production deployment `dpl_3aKVFZxVVoD9z2zdWrLw9nzLatUK` (main commit `570dc0bc218933dcf1eeadfecd879534dffc54c6`) reached READY. After its cold start:

- `GET /api/health` → **200 OK**.
- `GET /api/specialties/price?specialty=Cardiologie` → **200**, price `1500`.
- `GET /api/agent/ops/review` without credentials → **401 Missing authorization header**, the expected authorization response rather than a server error.
- A direct read-only catalog query confirmed migrations 001–018 and all 018 objects listed above.

No production SQL was run manually; the application's automatic migration runner applied 018. The initial timeout was observed in runtime logs. The final deployment's runtime-log query returned no entries, so the database catalog and endpoint checks are the evidence of successful repair.

