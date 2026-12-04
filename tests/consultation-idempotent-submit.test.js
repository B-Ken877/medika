/**
 * Issue #40 — idempotent consultation submission for a consumed payment.
 *
 * Reported bug: "Gen yon konfli — enfòmasyon sa a egziste deja" shown right
 * after a successful (simulated) payment. Root cause (audited, not guessed):
 * two rapid taps on the submit button both passed the STATE-based
 * `submitting` guard (React state updates are async — both clicks saw
 * `false`), producing two submissions with the SAME verified payment; the
 * loser hit the payments.consultation_id uniqueness gate and surfaced the
 * generic 409 while the winner HAD created the consultation.
 *
 * ISSUE #156 RETARGET: the patient self-service POST /api/consultations is
 * RETIRED. Replay now lives in the SHARED agent-assisted booking contract
 * (src/agent-assisted-booking.js) and in the member-device confirm route:
 * the agent raises the member_device payment request, and the member's
 * confirm (double-tap, device retry, refresh) replays the consultation the
 * payment bought. The server half is proven here with real flows and a real
 * race; the 23505 partial-unique-index referee keeps "at most one
 * consultation" even when two confirms interleave.
 */
'use strict';

process.env.REQUIRE_PAYMENT = 'true';
process.env.PAYMENT_SIMULATION = 'true';
process.env.PAYMENT_SIMULATION_TEST_USERNAME = 't.patient';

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
  // Issue #156: an authorized, routable agent workforce is part of the
  // fixture — payment requests are raised by the agent during a live session.
  token.agent = await h.loginToken(r, 't.agent');
  token.admin = await h.loginToken(r, 't.admin');
  await r.post('/api/agent/ops/agents')
    .set('Authorization', `Bearer ${token.admin}`).send({ username: 't.agent', employeeRef: 'EMP-40' });
  await r.post('/api/agent/shift/start').set('Authorization', `Bearer ${token.agent}`);
  await r.post('/api/agent/presence').set('Authorization', `Bearer ${token.agent}`).send({ availability: 'available' });
  await r.post('/api/agent/presence/heartbeat').set('Authorization', `Bearer ${token.agent}`).send({});
});

afterAll(async () => {
  await h.closeAll();
});

// Issue #60: the database enforces ONE blocking consultation per patient —
// each test starts from released slots. Same-payment replay (issue #40)
// still works: every test here creates its own payment request first.
beforeEach(async () => {
  const { query } = await import('../src/db.js').then((m) => (m.default ?? m));
  await query(`UPDATE consultations SET status = 'TERMINE', updated_at = now()
                WHERE status IN ('RECHERCHE_MEDECIN','EN_COURS')`);
});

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

/** Agent fills the intake + specialty (+ optional doctor pick). */
async function fillIntake(sessionId, specialty = 'Medecine Generale', doctorId = null, description = 'sentòm tès idempotans') {
  const intake = await r.post(`/api/agent/sessions/${sessionId}/intake`)
    .set('Authorization', `Bearer ${token.agent}`)
    .send({ description, urgencyLevel: 'Moyenne', specialty });
  expect(intake.status).toBe(200);
  if (doctorId) {
    const pick = await r.post(`/api/agent/sessions/${sessionId}/doctor`)
      .set('Authorization', `Bearer ${token.agent}`).send({ doctorId });
    expect(pick.status).toBe(200);
  }
  return intake.body.price;
}

/** Agent raises the member_device payment request (server-priced). */
async function raisePaymentRequest(sessionId) {
  const created = await r.post(`/api/agent/sessions/${sessionId}/payment-request`)
    .set('Authorization', `Bearer ${token.agent}`).send({});
  expect(created.status).toBe(201);
  return created.body;
}

/** Wrap a session up so the agent is routable again for the next test. */
async function completeSession(sessionId, outcome = 'consultation_initiated') {
  await r.post(`/api/agent/sessions/${sessionId}/call/end`)
    .set('Authorization', `Bearer ${token.agent}`).send({});
  await r.post(`/api/agent/sessions/${sessionId}/complete`)
    .set('Authorization', `Bearer ${token.agent}`).send({ outcome });
}

const PAY_BODY = { phoneNumber: '+509 3700 0000', pin: '1234' };

describe('idempotent consultation submission (issue #40)', () => {
  const state = {};

  it('two racing confirms with the SAME payment request create AT MOST one consultation (no duplicate)', async () => {
    const sessionId = await openActiveSession(token.patient);
    await fillIntake(sessionId, 'Medecine Generale', users.doctor.id);
    const request = await raisePaymentRequest(sessionId);

    // TWO racing confirms (the double-tap shape).
    const [a, b] = await Promise.all([
      r.post(`/api/assist/payment-requests/${request.id}/confirm`)
        .set('Authorization', `Bearer ${token.patient}`).send(PAY_BODY),
      r.post(`/api/assist/payment-requests/${request.id}/confirm`)
        .set('Authorization', `Bearer ${token.patient}`).send(PAY_BODY),
    ]);

    // Every outcome points at the SAME consultation: a winner (201/200
    // replay) and a loser that either replays (200/201 + replayed) or gets
    // the typed 409 carrying the winner's existing_id — never a 500, never
    // a second consultation.
    const consultationIds = [];
    for (const res of [a, b]) {
      if (res.status === 200 || res.status === 201) {
        expect(res.body.success).toBe(true);
        consultationIds.push(res.body.consultationId);
      } else {
        expect(res.status).toBe(409);
        expect(res.body.existing_id).toBeTruthy();
        consultationIds.push(res.body.existing_id);
      }
    }
    expect(new Set(consultationIds).size).toBe(1);

    // Exactly ONE consultation exists for the payment.
    const list = await r.get('/api/consultations').set('Authorization', `Bearer ${token.patient}`);
    const mine = list.body.filter((c) => c.description === 'sentòm tès idempotans');
    expect(mine.length).toBe(1);

    state.sessionId = sessionId;
    state.requestId = request.id;
    state.consultationId = consultationIds[0];
    await completeSession(sessionId);
  });

  it('a LATER retry (refresh / back / re-send) also replays instead of erroring', async () => {
    // The patient retries long after the race settled — same paid request.
    const retry = await r.post(`/api/assist/payment-requests/${state.requestId}/confirm`)
      .set('Authorization', `Bearer ${token.patient}`).send(PAY_BODY);
    expect(retry.status).toBe(200);
    expect(retry.body.consultationId).toBe(state.consultationId);
    expect(retry.body.replayed).toBe(true);
  });

  it('a payment request owned by ANOTHER patient is still rejected (no cross-patient confirm)', async () => {
    const sessionId = await openActiveSession(token.patient);
    await fillIntake(sessionId, 'Medecine Generale', users.doctor.id);
    const request = await raisePaymentRequest(sessionId);

    // patient2 tries to confirm patient1's request.
    const res = await r.post(`/api/assist/payment-requests/${request.id}/confirm`)
      .set('Authorization', `Bearer ${token.patient2}`).send(PAY_BODY);
    expect(res.status).toBe(404); // "Demann peman pa jwenn" — ownership enforced

    await r.post(`/api/agent/sessions/${sessionId}/payment-request/cancel`)
      .set('Authorization', `Bearer ${token.agent}`);
    await completeSession(sessionId, 'patient_cancelled');
  });

  it('an UNVERIFIED (non-simulated) payment still fails closed (replay/booking is only for verified ones)', async () => {
    const sessionId = await openActiveSession(token.patient);
    await fillIntake(sessionId, 'Medecine Generale', users.doctor.id, 'san verifikasyon');
    const request = await raisePaymentRequest(sessionId);
    const detail = await r.get(`/api/agent/sessions/${sessionId}`)
      .set('Authorization', `Bearer ${token.agent}`);
    const orderId = detail.body.paymentRequest.orderId;

    // The payments row is NOT verified yet (PENDING) and is stripped of its
    // simulation flag — exactly the "not a verified test payment" state the
    // confirm path must refuse.
    const { query } = await import('../src/db.js').then((m) => (m.default ?? m));
    await query(`UPDATE payments SET simulated = false WHERE order_id = $1`, [orderId]);

    const res = await r.post(`/api/assist/payment-requests/${request.id}/confirm`)
      .set('Authorization', `Bearer ${token.patient}`).send(PAY_BODY);
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('peman tès');

    // Nothing was consumed: the row is not PAID, no consultation exists.
    const { rows } = await query(
      `SELECT status, consultation_id FROM payments WHERE order_id = $1`, [orderId],
    );
    expect(rows[0].status).not.toBe('PAID');
    expect(rows[0].consultation_id).toBeNull();
    const list = await r.get('/api/consultations').set('Authorization', `Bearer ${token.patient}`);
    expect((list.body || []).filter((c) => c.description === 'san verifikasyon').length).toBe(0);

    await r.post(`/api/agent/sessions/${sessionId}/payment-request/cancel`)
      .set('Authorization', `Bearer ${token.agent}`);
    await completeSession(sessionId, 'patient_cancelled');
  });
});
