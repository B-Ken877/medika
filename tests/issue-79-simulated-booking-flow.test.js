/**
 * Issue #79 regression tests — "simulated payment succeeds but consultation
 * is not created".
 *
 * ISSUE #156 RETARGET: the patient self-service POST /api/consultations is
 * RETIRED, so the journey can no longer be driven over HTTP. Every issue-#79
 * / #40 / #60 behavioral assertion is preserved by driving the SHARED
 * agent-assisted booking contract DIRECTLY at the unit level —
 * booking.finalizeBookingFromPaymentRequest({ request, session, paymentRow,
 * patient, actorId, hub }) — the exact function both HTTP paths call
 * (routes/assist.js member-device confirm + routes/agent.js manual
 * finalize). Fixtures mirror what the live flow builds: a PAID payment row,
 * an assistance session with agent-captured intake (payment requests require
 * a session_id), and a pending agent_payment_requests row pointing at the
 * payment.
 *
 * Worker env mirrors the reported production condition (beta allowlist on a
 * TRUE production deployment, no MonCash credentials):
 *   NODE_ENV=production, VERCEL_ENV=production, PAYMENT_SIMULATION=true,
 *   MONCASH_MODE=sandbox, PAYMENT_SIMULATION_TEST_USERNAME=t.patient,
 *   PAYMENT_SIMULATION_BETA_USERNAMES=t.patient2.
 *
 * Acceptance criteria proven here:
 *   - exact-payload booking (agent-captured intake) succeeds → persisted,
 *     payment consumed by exactly that consultation, session linked, visible
 *     to patient AND doctor;
 *   - the no-chosen-doctor / null-age variants still book;
 *   - doctor-busy 409 → payment stays PAID + UNATTACHED → the SAME payment
 *     completes the booking later (money never lost);
 *   - already-active 409 (with existing_id) → same recovery;
 *   - underpayment (amount < price) → typed 409 "insuffisant" consuming
 *     nothing;
 *   - double-submit → the 23505 / attach referees keep AT MOST one
 *     consultation;
 *   - a POST-commit routing failure still leaves the booking persisted +
 *     parked in the retryable waiting state — never lost.
 */
'use strict';

process.env.PAYMENT_SIMULATION = 'true';
process.env.MONCASH_MODE = 'sandbox';
process.env.REQUIRE_PAYMENT = 'true';
process.env.MONCASH_CLIENT_ID = '';
process.env.MONCASH_CLIENT_SECRET = '';
process.env.NODE_ENV = 'production';
process.env.VERCEL_ENV = 'production';
process.env.PAYMENT_SIMULATION_TEST_USERNAME = 't.patient';
process.env.PAYMENT_SIMULATION_BETA_USERNAMES = 't.patient2';
process.env.JWT_SECRET = 'issue79-test-secret-0123456789abcdef0123456789abcdef';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const h = await import('./helpers');

const __dirname79 = path.dirname(fileURLToPath(import.meta.url));
// agent-assisted-booking.js does `require('./consultation-lifecycle')`
// natively (vitest externalizes CJS) — patch THAT instance, the same object
// the booking contract holds, for the post-commit routing-failure tests.
const bookingRequire = createRequire(path.resolve(__dirname79, '../src/agent-assisted-booking.js'));
const lifecycle = bookingRequire('./consultation-lifecycle.js');

const importCjs = (p) => import(p).then((m) => m.default ?? m);
const db = () => importCjs('../src/db.js');
const paymentsRepo = () => importCjs('../src/repos/payments.js');
const paymentRequestsRepo = () => importCjs('../src/repos/agent-payment-requests.js');
const opsRepo = () => importCjs('../src/repos/agent-ops.js');
const usersRepo = () => importCjs('../src/repos/users.js');
const consultationsRepo = () => importCjs('../src/repos/consultations.js');
const specialtiesRepo = () => importCjs('../src/repos/specialties.js');

const AGENT_ID = 'agent_t1';
let booking;

beforeAll(async () => {
  booking = await importCjs('../src/agent-assisted-booking.js');
  await h.resetDb();
  await h.createFixtureUsers();
});

afterAll(async () => {
  await h.closeAll();
});

// Release every active consultation slot (the one-active invariant is
// DB-enforced; tests that need a clean slate terminate current bookings).
async function terminateActiveConsultations() {
  const { query } = await db();
  await query(`UPDATE consultations SET status = 'TERMINE', updated_at = now()
                WHERE status IN ('RECHERCHE_MEDECIN','EN_COURS')`);
}

afterEach(async () => {
  await terminateActiveConsultations();
});

/**
 * Build a complete booking context the way the member-device confirm does:
 * a PAID payment fixture, an assistance session with the agent-captured
 * intake, and a pending agent_payment_requests row pointing at the payment.
 */
async function makeBookingContext({ patientId, specialty = 'Medecine Generale', amount = null, doctorId = null, description = 'vètij, tout room an vire', urgency = 'Moyenne' }) {
  const price = await specialtiesRepo().then((s) => s.priceFor(specialty));
  const paidAmount = amount ?? price;
  const orderId = `MC_79_${Math.random().toString(36).slice(2, 10)}`;
  const paymentRow = await h.createPaidPaymentFixture({ patientId, orderId, amount: paidAmount });
  // uq_agent_session_live: ONE live session per patient — close any live one
  // a previous test left behind (terminal transition, nothing deleted).
  const { query } = await db();
  await query(
    `UPDATE agent_sessions SET status = 'completed', ended_at = now()
      WHERE patient_id = $1 AND status IN ('waiting','offered','active','wrap_up')`,
    [patientId],
  );
  // uq_agent_payment_pending (widened): ONE money-in-flight request per
  // member — retire any in-flight request a previous test left behind.
  await query(
    `UPDATE agent_payment_requests SET status = 'cancelled', updated_at = now()
      WHERE patient_id = $1 AND status IN ('pending','pending_external','pending_verification','verified')`,
    [patientId],
  );
  const session = await opsRepo().then((o) => o.createSession({
    id: `as79_${Math.random().toString(36).slice(2, 12)}`, patientId,
  }));
  await opsRepo().then((o) => o.updateSession(session.id, {
    intake_description: description,
    urgency_level: urgency,
    specialty,
  }));
  // Re-read: the contract consumes the session row AS PASSED (the live paths
  // hand it a fresh sessionById read).
  const freshSession = await opsRepo().then((o) => o.sessionById(session.id));
  const request = await paymentRequestsRepo().then((r) => r.create({
    id: `apr79_${Math.random().toString(36).slice(2, 12)}`,
    sessionId: session.id, patientId, doctorId, specialty, amount: paidAmount,
    orderId, createdBy: AGENT_ID, expiresAt: new Date(Date.now() + 600_000),
  }));
  const patient = await usersRepo().then((u) => u.findById(patientId));
  return { request, session: freshSession, paymentRow, patient, orderId, price, paidAmount, specialty, description, urgency };
}

/** Drive the shared contract exactly like routes/assist.js + routes/agent.js do. */
async function finalize(ctx) {
  return booking.finalizeBookingFromPaymentRequest({
    request: ctx.request, session: ctx.session, paymentRow: ctx.paymentRow,
    patient: ctx.patient, actorId: AGENT_ID, hub: null,
  });
}

describe('exact-payload booking flow through the shared contract', () => {
  it('booking succeeds with the exact agent-captured payload: persisted, payment consumed, session linked, visible to patient AND doctor', async () => {
    const ctx = await makeBookingContext({ patientId: 'patient_t1', doctorId: 'doctor_t1' });
    const result = await finalize(ctx);
    expect(result.ok).toBe(true);
    const consultationId = result.consultationId;
    expect(consultationId).toMatch(/^cons_/);

    // Persisted with the agent-captured intake payload + AGENT channel.
    const repo = await consultationsRepo();
    const cons = await repo.findById(consultationId);
    expect(cons.description).toBe(ctx.description);
    expect(cons.urgency_level).toBe(ctx.urgency);
    expect(cons.specialty_needed).toBe(ctx.specialty);
    expect(cons.patient_id).toBe('patient_t1');
    expect(cons.doctor_id).toBe('doctor_t1');
    expect(cons.channel).toBe('AGENT');

    // The payment was consumed by exactly that consultation (PAID + attached).
    const row = await paymentsRepo().then((p) => p.findByOrderId(ctx.orderId));
    expect(row.consultation_id).toBe(consultationId);
    expect(row.status).toBe('PAID');
    expect(row.simulated).toBe(true);

    // The request is paid and the assistance session linked.
    const reqRow = await paymentRequestsRepo().then((r) => r.byId(ctx.request.id));
    expect(reqRow.status).toBe('paid');
    expect(reqRow.consultation_id).toBe(consultationId);
    const session = await opsRepo().then((o) => o.sessionById(ctx.session.id));
    expect(session.consultation_id).toBe(consultationId);

    // Visible in the patient AND doctor workflows (listForUser).
    const mine = await repo.listForUser(ctx.patient);
    expect(mine.some((c) => c.id === consultationId)).toBe(true);
    const doctor = await usersRepo().then((u) => u.findById('doctor_t1'));
    const docList = await repo.listForUser(doctor);
    expect(docList.some((c) => c.id === consultationId)).toBe(true);
  });

  it('the UI-variant bookings still work: no chosen doctor and a null patient age both book', async () => {
    // The simulated UI never needed a doctor pick — and sends patientAge null
    // when the age is unknown. The shared contract books both honestly.
    const { query } = await db();
    await query(`UPDATE users SET age = NULL WHERE id = 'patient_t2'`);
    const ctx = await makeBookingContext({ patientId: 'patient_t2' });
    const result = await finalize(ctx);
    expect(result.ok).toBe(true);

    const repo = await consultationsRepo();
    const cons = await repo.findById(result.consultationId);
    expect(cons.patient_id).toBe('patient_t2');
    expect(cons.description).toBe(ctx.description);
    expect(cons.patient_age).toBeNull();

    // Routed post-commit: either offered to an available doctor or parked in
    // the retryable waiting state — the booking is never left unrouted AND
    // unparked.
    const { rows } = await query(
      `SELECT doctor_id, reroute_after, status FROM consultations WHERE id = $1`,
      [result.consultationId],
    );
    expect(rows[0].status).toBe('RECHERCHE_MEDECIN');
    expect(rows[0].doctor_id !== null || rows[0].reroute_after !== null).toBe(true);
  });
});

describe('failure paths stay recoverable and legible (no lost payments)', () => {
  it('doctor-busy 409 leaves the payment PAID + UNATTACHED; the SAME payment books later', async () => {
    // First patient occupies the doctor.
    await h.createConsultationFixture({ patientId: 'patient_t3', doctorId: 'doctor_t1', status: 'EN_COURS' });

    // Second member pays, then the request carries the SAME (now busy) doctor.
    const ctx = await makeBookingContext({ patientId: 'patient_t1', doctorId: 'doctor_t1' });
    const rejected = await finalize(ctx);
    expect(rejected.ok).toBe(false);
    expect(rejected.status).toBe(409);
    expect(rejected.body.error).toContain('okipe');

    // The payment was NOT consumed: PAID, no consultation attached, and the
    // request keeps its state so the agent can resolve it deliberately.
    let row = await paymentsRepo().then((p) => p.findByOrderId(ctx.orderId));
    expect(row.status).toBe('PAID');
    expect(row.consultation_id).toBeNull();
    let reqRow = await paymentRequestsRepo().then((r) => r.byId(ctx.request.id));
    expect(reqRow.status).toBe('pending');

    // The doctor frees up → the SAME payment completes the booking.
    await terminateActiveConsultations();
    const retry = await finalize(ctx);
    expect(retry.ok).toBe(true);
    row = await paymentsRepo().then((p) => p.findByOrderId(ctx.orderId));
    expect(row.consultation_id).toBe(retry.consultationId);
    reqRow = await paymentRequestsRepo().then((r) => r.byId(ctx.request.id));
    expect(reqRow.status).toBe('paid');
  });

  it('already-active 409 carries existing_id and the payment books once the slot frees', async () => {
    const active = await h.createConsultationFixture({ patientId: 'patient_t2' });
    const ctx = await makeBookingContext({ patientId: 'patient_t2', doctorId: 'doctor_t2' });
    const rejected = await finalize(ctx);
    expect(rejected.ok).toBe(false);
    expect(rejected.status).toBe(409);
    expect(rejected.body.existing_id).toBe(active.id);
    expect(rejected.body.existing_status).toBe('RECHERCHE_MEDECIN');

    // The PAID payment is kept for reconciliation — never silently consumed.
    const row = await paymentsRepo().then((p) => p.findByOrderId(ctx.orderId));
    expect(row.status).toBe('PAID');
    expect(row.consultation_id).toBeNull();

    await terminateActiveConsultations();
    const retry = await finalize(ctx);
    expect(retry.ok).toBe(true);
    expect(retry.consultationId).toMatch(/^cons_/);
  });

  it('underpayment (amount < price) is rejected with the exact required amount (409) and consumes nothing', async () => {
    const price = await specialtiesRepo().then((s) => s.priceFor('Medecine Generale'));
    const ctx = await makeBookingContext({ patientId: 'patient_t1', doctorId: 'doctor_t1', amount: price - 1 });
    const before = await db().then((m) => m.query(
      `SELECT count(*)::int AS n FROM consultations WHERE patient_id = 'patient_t1' AND description = $1`,
      [ctx.description],
    ));
    const rejected = await finalize(ctx);
    expect(rejected.ok).toBe(false);
    expect(rejected.status).toBe(409);
    expect(rejected.body.error).toContain('insuffisant');
    expect(rejected.body.error).toContain(String(ctx.price));

    // The payment stays PAID + UNATTACHED, and no consultation was created.
    const row = await paymentsRepo().then((p) => p.findByOrderId(ctx.orderId));
    expect(row.status).toBe('PAID');
    expect(row.consultation_id).toBeNull();
    const { rows } = await db().then((m) => m.query(
      `SELECT count(*)::int AS n FROM consultations WHERE patient_id = 'patient_t1' AND description = $1`,
      [ctx.description],
    ));
    expect(Number(rows[0].n)).toBe(Number(before.rows[0].n)); // nothing NEW was created
  });

  it('double-submit of the SAME payment (two parallel finalizations) yields ONE consultation — no duplicates', async () => {
    const ctx = await makeBookingContext({ patientId: 'patient_t2', doctorId: 'doctor_t2' });
    const before = await db().then((m) => m.query(
      `SELECT count(*)::int AS n FROM consultations WHERE patient_id = 'patient_t2' AND description = $1`,
      [ctx.description],
    ));
    const [a, b] = await Promise.all([finalize(ctx), finalize(ctx)]);

    // The contract's referees (patient slot partial unique index + payment
    // attach) mean every outcome points at the SAME consultation: a winner,
    // and a loser that either replays it or gets the typed 409 carrying its
    // existing_id — never a second consultation, never a 500.
    const okResults = [a, b].filter((r) => r.ok);
    expect(okResults.length).toBeGreaterThanOrEqual(1);
    const winnerId = okResults[0].consultationId;
    for (const res of [a, b]) {
      if (res.ok) {
        expect(res.consultationId).toBe(winnerId);
      } else {
        expect(res.status).toBe(409);
        expect(res.body.existing_id).toBe(winnerId);
      }
    }

    // Exactly ONE consultation exists for the payment.
    const { rows } = await db().then((m) => m.query(
      `SELECT count(*)::int AS n FROM consultations WHERE patient_id = 'patient_t2' AND description = $1`,
      [ctx.description],
    ));
    expect(Number(rows[0].n)).toBe(Number(before.rows[0].n) + 1); // exactly ONE new consultation
  });
});

describe('post-commit routing failure never falsifies a persisted booking (issue #79 fix)', () => {
  it('routeNewConsultation throwing → booking still persisted + parked in waiting state', async () => {
    const original = lifecycle.routeNewConsultation;
    lifecycle.routeNewConsultation = async () => {
      throw Object.assign(new Error('simulated routing outage'), { code: 'ROUTING_DOWN' });
    };
    try {
      const ctx = await makeBookingContext({ patientId: 'patient_t1', doctorId: 'doctor_t1' });
      const result = await finalize(ctx);
      // The booking EXISTS and the contract reports success — never a false
      // failure after the fact (issue #79: a routing failure never falsifies
      // the persisted booking).
      expect(result.ok).toBe(true);
      const consultationId = result.consultationId;

      // Parked in the retryable waiting state: unbound from the doctor,
      // reroute_after set.
      const { rows } = await db().then((m) => m.query(
        `SELECT doctor_id, reroute_after, status FROM consultations WHERE id = $1`,
        [consultationId],
      ));
      expect(rows[0].status).toBe('RECHERCHE_MEDECIN');
      expect(rows[0].doctor_id).toBeNull(); // parked, offer pending retry
      expect(rows[0].reroute_after).not.toBeNull();

      // Persisted + payment attached.
      const row = await paymentsRepo().then((p) => p.findByOrderId(ctx.orderId));
      expect(row.consultation_id).toBe(consultationId);
      expect(row.status).toBe('PAID');
    } finally {
      lifecycle.routeNewConsultation = original;
    }
  });

  it('routing failure with a patient-chosen doctor frees the slot semantics: booking still persisted, NOT bound to the doctor', async () => {
    const original = lifecycle.routeNewConsultation;
    lifecycle.routeNewConsultation = async () => {
      throw Object.assign(new Error('simulated routing outage 2'), { code: 'ROUTING_DOWN' });
    };
    try {
      const ctx = await makeBookingContext({ patientId: 'patient_t2', doctorId: 'doctor_t2' });
      const result = await finalize(ctx);
      expect(result.ok).toBe(true);
      const cons = await consultationsRepo().then((r) => r.findById(result.consultationId));
      expect(cons).not.toBeNull();
      expect(cons.doctor_id).toBeNull(); // waiting, NOT bound to the doctor
      expect(cons.patient_id).toBe('patient_t2');
    } finally {
      lifecycle.routeNewConsultation = original;
    }
  });
});
