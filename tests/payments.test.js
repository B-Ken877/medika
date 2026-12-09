/**
 * Payment flow tests (simulation mode — strictly dev/sandbox only).
 *
 * Covers: MonCash contract shapes (Android PaymentActivity + web payment.ts),
 * idempotent verify, payment-gated consultation creation, amount validation,
 * double-spend prevention, fail-closed behavior without credentials, and the
 * production boot guard for simulation.
 */
'use strict';

// These MUST be set before src/config.js loads in this worker.
process.env.PAYMENT_SIMULATION = 'true';
process.env.MONCASH_MODE = 'sandbox';
process.env.REQUIRE_PAYMENT = 'true';
process.env.MONCASH_CLIENT_ID = ''; // no real credentials → provider path fails closed

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
const h = await import('./helpers');

let r, users, token = {};

beforeAll(async () => {
  ({ request: r } = await h.setup());
  await h.resetDb();
  users = await h.createFixtureUsers();
  token.patient = await h.loginToken(r, 't.patient');
  token.patient2 = await h.loginToken(r, 't.patient2');
  token.doctor = await h.loginToken(r, 't.doctor');
  // Issue #156: consultation creation is AGENT-ASSISTED ONLY. The reworked
  // payment-gated describe drives the member-device confirm path, so an
  // authorized, routable agent workforce is part of the fixture.
  token.agent = await h.loginToken(r, 't.agent');
  token.admin = await h.loginToken(r, 't.admin');
  await r.post('/api/agent/ops/agents')
    .set('Authorization', `Bearer ${token.admin}`).send({ username: 't.agent', employeeRef: 'EMP-7' });
  await r.post('/api/agent/shift/start').set('Authorization', `Bearer ${token.agent}`);
  await r.post('/api/agent/presence').set('Authorization', `Bearer ${token.agent}`).send({ availability: 'available' });
  await r.post('/api/agent/presence/heartbeat').set('Authorization', `Bearer ${token.agent}`).send({});
});

afterAll(async () => {
  await h.closeAll();
});

// Issue #60: the database enforces ONE blocking consultation per patient —
// each test starts from released slots so creation tests are independent.
// The invariant itself is exercised in tests/consultation-uniqueness.test.js.
beforeEach(async () => {
  const { query } = await import('../src/db.js').then((m) => (m.default ?? m));
  await query(`UPDATE consultations SET status = 'TERMINE', updated_at = now()
                WHERE status IN ('RECHERCHE_MEDECIN','EN_COURS')`);
});

const ORDER = 'MC_1770000000000_doctor_t1';

// ── Agent-assisted flow helpers (issue #156: the only consultation entry) ────

/** Open an ACTIVE assistance session for a patient (agent accepts the call). */
async function openActiveSession(patientToken) {
  const reqRes = await r.post('/api/assist/requests')
    .set('Authorization', `Bearer ${patientToken}`).send({ language: 'ht' });
  expect(reqRes.status).toBe(201);
  const sessionId = reqRes.body.sessionId;
  const queue = await r.get('/api/agent/queue').set('Authorization', `Bearer ${token.agent}`);
  const offer = queue.body.offers.find((o) => o.sessionId === sessionId);
  expect(offer).toBeTruthy();
  const accept = await r.post(`/api/agent/assignments/${offer.assignmentId}/accept`)
    .set('Authorization', `Bearer ${token.agent}`);
  expect(accept.body.status).toBe('active');
  return sessionId;
}

/** Agent fills the intake (+ optional doctor pick) on a live session. */
async function fillIntake(sessionId, specialty = 'Medecine Generale', doctorId = null) {
  const intake = await r.post(`/api/agent/sessions/${sessionId}/intake`)
    .set('Authorization', `Bearer ${token.agent}`)
    .send({ description: 'fièvre depi yè', urgencyLevel: 'Moyenne', specialty });
  expect(intake.status).toBe(200);
  if (doctorId) {
    const pick = await r.post(`/api/agent/sessions/${sessionId}/doctor`)
      .set('Authorization', `Bearer ${token.agent}`).send({ doctorId });
    expect(pick.status).toBe(200);
  }
  return intake.body.price;
}

/** Wrap a session up so the agent is routable again for the next test. */
async function completeSession(sessionId, outcome = 'consultation_initiated') {
  await r.post(`/api/agent/sessions/${sessionId}/call/end`)
    .set('Authorization', `Bearer ${token.agent}`).send({});
  await r.post(`/api/agent/sessions/${sessionId}/complete`)
    .set('Authorization', `Bearer ${token.agent}`).send({ outcome });
}

describe('POST /payment/api/payment/create (legacy Android path)', () => {
  it('accepts the legacy mount path and returns { success, redirectUrl }', async () => {
    const res = await r.post('/payment/api/payment/create')
      .set('Authorization', `Bearer ${token.patient}`)
      .send({ orderId: ORDER, amount: 750 });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.redirectUrl).toContain('/payment/simulated?orderId=');
  });

  it('also serves the canonical /api/payment/create path', async () => {
    const res = await r.post('/api/payment/create')
      .set('Authorization', `Bearer ${token.patient}`)
      .send({ orderId: 'MC_other_1', amount: 1000 });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('rejects duplicate orderIds (409)', async () => {
    const res = await r.post('/api/payment/create')
      .set('Authorization', `Bearer ${token.patient}`)
      .send({ orderId: ORDER, amount: 750 });
    expect(res.status).toBe(409);
  });

  it('requires authentication', async () => {
    const res = await r.post('/api/payment/create').send({ orderId: 'MC_x', amount: 100 });
    expect(res.status).toBe(401);
  });

  it('rejects invalid amounts', async () => {
    for (const amount of [0, -5, 'abc', null]) {
      const res = await r.post('/api/payment/create')
        .set('Authorization', `Bearer ${token.patient}`)
        .send({ orderId: `MC_bad_${String(Math.random())}`, amount });
      expect(res.status).toBe(400);
    }
  });
});

describe('POST /api/payment/verify (Android contract)', () => {
  it('returns { success:true, payment:{ status:"completed", transactionId } }', async () => {
    const res = await r.post('/api/payment/verify')
      .set('Authorization', `Bearer ${token.patient}`)
      .send({ orderId: ORDER });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.payment.status).toBe('completed'); // Android checks this exact value
    expect(res.body.payment.transactionId).toMatch(/^SIM-/);
    expect(res.body.transactionId).toBe(res.body.payment.transactionId); // web alias
  });

  it('is idempotent — verifying twice returns the same transaction', async () => {
    const first = await r.post('/api/payment/verify')
      .set('Authorization', `Bearer ${token.patient}`).send({ orderId: ORDER });
    const second = await r.post('/api/payment/verify')
      .set('Authorization', `Bearer ${token.patient}`).send({ orderId: ORDER });
    expect(second.body.success).toBe(true);
    expect(second.body.payment.transactionId).toBe(first.body.payment.transactionId);
  });

  it('404 for unknown orders', async () => {
    const res = await r.post('/api/payment/verify')
      .set('Authorization', `Bearer ${token.patient}`).send({ orderId: 'MC_does_not_exist' });
    expect(res.status).toBe(404);
  });

  it('a different patient cannot verify someone else\'s order', async () => {
    token.patient2 = token.patient2 || await h.loginToken(r, 't.patient2');
    const res = await r.post('/api/payment/verify')
      .set('Authorization', `Bearer ${token.patient2}`).send({ orderId: ORDER });
    expect(res.status).toBe(404);
  });
});

// ISSUE #156 RETARGET: the patient self-service POST /api/consultations is
// RETIRED — it answers a typed 403 refusal (agentAssisted:true) for every
// patient-role caller, and the payment gate moved into the SHARED agent-
// assisted booking contract (src/agent-assisted-booking.js) reached through
// the member-device confirm (POST /api/assist/payment-requests/:id/confirm).
// The old 402/201/replay shapes of the self-service route are re-driven where
// they now live; the pure "patient route used to do X" intents became the 403
// refusal contract.
describe('payment-gated consultation creation (REQUIRE_PAYMENT=true)', () => {
  const state = {};

  it('the retired patient route answers 403 + agentAssisted without any payment (replaces the old 402 gate)', async () => {
    const res = await r.post('/api/consultations')
      .set('Authorization', `Bearer ${token.patient}`)
      .send({ description: 'mal de tete', specialtyNeeded: 'Medecine Generale', urgencyLevel: 'Moyenne' });
    expect(res.status).toBe(403);
    expect(res.body.agentAssisted).toBe(true);
    expect(res.body.assistancePath).toBe('/app/assist');
    expect(res.body.error).toBeTruthy();
    // Nothing was created.
    const list = await r.get('/api/consultations').set('Authorization', `Bearer ${token.patient}`);
    expect((list.body || []).some((c) => c.description === 'mal de tete')).toBe(false);
  });

  it('doctors cannot create consultations via the retired route (403)', async () => {
    const res = await r.post('/api/consultations')
      .set('Authorization', `Bearer ${token.doctor}`)
      .send({ description: 'x', specialtyNeeded: 'Medecine Generale', orderId: 'whatever' });
    expect(res.status).toBe(403);
  });

  it('agent-assisted creation: a verified payment creates + links the consultation (member-device confirm)', async () => {
    const sessionId = await openActiveSession(token.patient);
    const price = await fillIntake(sessionId, 'Medecine Generale', users.doctor.id);
    const created = await r.post(`/api/agent/sessions/${sessionId}/payment-request`)
      .set('Authorization', `Bearer ${token.agent}`).send({});
    expect(created.status).toBe(201);
    expect(created.body.amount).toBe(price); // server-derived, never client-supplied

    // The session detail carries the live payment state (incl. the orderId of
    // the payments row the confirm will verify + consume).
    const detailBefore = await r.get(`/api/agent/sessions/${sessionId}`)
      .set('Authorization', `Bearer ${token.agent}`);
    expect(detailBefore.body.paymentRequest.id).toBe(created.body.id);
    const orderId = detailBefore.body.paymentRequest.orderId;

    const confirm = await r.post(`/api/assist/payment-requests/${created.body.id}/confirm`)
      .set('Authorization', `Bearer ${token.patient}`)
      .send({ phoneNumber: '+509 3700 0000', pin: '1234' });
    expect(confirm.status).toBe(201);
    expect(confirm.body.success).toBe(true);
    const consultationId = confirm.body.consultationId;
    expect(consultationId).toMatch(/^cons_/);

    // The payments row is PAID and attached to exactly that consultation.
    const { query } = await import('../src/db.js').then((m) => (m.default ?? m));
    const pay = await query(
      `SELECT status, amount, simulated, consultation_id FROM payments WHERE order_id = $1`,
      [orderId],
    );
    expect(pay.rows[0].status).toBe('PAID');
    expect(pay.rows[0].amount).toBe(price);
    expect(pay.rows[0].simulated).toBe(true);
    expect(pay.rows[0].consultation_id).toBe(consultationId);

    // The consultation carries the agent-captured intake + the AGENT channel.
    const cons = await r.get(`/api/consultations/${consultationId}`)
      .set('Authorization', `Bearer ${token.patient}`);
    expect(cons.status).toBe(200);
    expect(cons.body.status).toBe('RECHERCHE_MEDECIN');
    expect(cons.body.channel).toBe('AGENT');
    expect(cons.body.doctor_id).toBe(users.doctor.id);

    // The assistance session is linked to the consultation it bought.
    const detail = await r.get(`/api/agent/sessions/${sessionId}`)
      .set('Authorization', `Bearer ${token.agent}`);
    expect(detail.body.paymentRequest.status).toBe('paid');
    expect(detail.body.paymentRequest.consultationId).toBe(consultationId);
    expect(detail.body.session.consultationId).toBe(consultationId);
    expect(detail.body.events.map((e) => e.type)).toContain('consultation_linked');

    state.requestId = created.body.id;
    state.consultationId = consultationId;
    await completeSession(sessionId);
  });

  it('issue #40 replay: confirming the paid request again replays the SAME consultation', async () => {
    const again = await r.post(`/api/assist/payment-requests/${state.requestId}/confirm`)
      .set('Authorization', `Bearer ${token.patient}`)
      .send({ phoneNumber: '+509 3700 0000', pin: '1234' });
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect(again.body.consultationId).toBe(state.consultationId);
  });

  it('a payment request belongs to ONE member: another patient cannot confirm it (404)', async () => {
    const sessionId = await openActiveSession(token.patient);
    await fillIntake(sessionId, 'Medecine Generale');
    const created = await r.post(`/api/agent/sessions/${sessionId}/payment-request`)
      .set('Authorization', `Bearer ${token.agent}`).send({});
    expect(created.status).toBe(201);

    const foreign = await r.post(`/api/assist/payment-requests/${created.body.id}/confirm`)
      .set('Authorization', `Bearer ${token.patient2}`)
      .send({ phoneNumber: '+509 3712 0000', pin: '1234' });
    expect(foreign.status).toBe(404);

    await r.post(`/api/agent/sessions/${sessionId}/payment-request/cancel`)
      .set('Authorization', `Bearer ${token.agent}`);
    await completeSession(sessionId, 'patient_cancelled');
  });

  it('the server owns the price: request amount = specialty price, and a patient-supplied amount books nothing', async () => {
    // Replaces the old "underpaid payment → 402" test: the agent flow derives
    // the amount SERVER-side from the specialty price list, and the retired
    // patient route refuses every client-supplied booking attempt outright
    // (the underpaid guard runs server-side at finalize — see
    // tests/issue-79-simulated-booking-flow.test.js).
    const sessionId = await openActiveSession(token.patient);
    const price = await fillIntake(sessionId, 'Cardiologie');
    const created = await r.post(`/api/agent/sessions/${sessionId}/payment-request`)
      .set('Authorization', `Bearer ${token.agent}`).send({});
    expect(created.status).toBe(201);
    expect(created.body.amount).toBe(price);

    const detail = await r.get(`/api/agent/sessions/${sessionId}`)
      .set('Authorization', `Bearer ${token.agent}`);
    expect(detail.body.paymentRequest.amount).toBe(price);
    const orderId = detail.body.paymentRequest.orderId;

    const { query } = await import('../src/db.js').then((m) => (m.default ?? m));
    const pay = await query(`SELECT amount FROM payments WHERE order_id = $1`, [orderId]);
    expect(pay.rows[0].amount).toBe(price);

    const res = await r.post('/api/consultations')
      .set('Authorization', `Bearer ${token.patient}`)
      .send({
        description: 'douleur', specialtyNeeded: 'Cardiologie', urgencyLevel: 'Moyenne',
        paymentAmount: 1, orderId: created.body.orderId,
      });
    expect(res.status).toBe(403);
    expect(res.body.agentAssisted).toBe(true);

    await r.post(`/api/agent/sessions/${sessionId}/payment-request/cancel`)
      .set('Authorization', `Bearer ${token.agent}`);
    await completeSession(sessionId, 'patient_cancelled');
  });
});

describe('production boot guard for simulation', () => {
  it('PAYMENT_SIMULATION + NODE_ENV=production refuses to boot', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      // Re-import config in isolation is not possible in the same worker —
      // assert the guard function directly with production env.
      const configModule = await import('../src/config.js');
      const { assertProductionSafety } = configModule.default ?? configModule;
      expect(() => assertProductionSafety()).toThrow(/PAYMENT_SIMULATION/);
    } finally {
      process.env.NODE_ENV = prev;
    }
  });
});
