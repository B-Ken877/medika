/**
 * Issue #156 — the human agent is the ONLY consultation entry point.
 *
 * Backend contract locked here:
 *  - POST /api/consultations (the patient self-service route) is RETIRED:
 *    it answers 403 {error (Creole), agentAssisted: true, assistancePath:
 *    '/app/assist'} for patients — with or without payment metadata / fabricated
 *    transaction ids — and creates ZERO consultations and ZERO payments rows;
 *  - other roles (doctor) are refused by the requireRole('patient') gate;
 *  - the doctor PREFERENCE carry-through (migration 019): the member's
 *    preferred doctor from POST /api/assist/requests is stored on the
 *    assistance session (requested_doctor_id), audited via the
 *    'doctor_preference_recorded' session event, updatable on the SAME
 *    session (no duplicate session), and surfaced to the agent in the
 *    agent-authorized session detail (requestedDoctor).
 */
'use strict';

process.env.NODE_ENV = 'test';
process.env.REQUIRE_PAYMENT = 'true';
process.env.PAYMENT_SIMULATION_OPEN = 'true'; // beta: everyone can simulate
process.env.JWT_SECRET = 'issue156-test-secret-0123456789abcdef0123456789abcdef';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
const h = await import('./helpers');

let r, users, token = {};
let query;

beforeAll(async () => {
  ({ request: r } = await h.setup());
  query = await import('../src/db.js').then((m) => (m.default ?? m).query);
  await h.resetDb();
  users = await h.createFixtureUsers();
  token.patient = await h.loginToken(r, 't.patient');
  token.doctor = await h.loginToken(r, 't.doctor');
  token.agent = await h.loginToken(r, 't.agent');
  token.admin = await h.loginToken(r, 't.admin');
  // Authorize the agent profile (setup pattern from tests/agent-payment-request.test.js).
  await r.post('/api/agent/ops/agents')
    .set('Authorization', `Bearer ${token.admin}`).send({ username: 't.agent', employeeRef: 'EMP-156' });
  // One fully routable agent.
  await r.post('/api/agent/shift/start').set('Authorization', `Bearer ${token.agent}`);
  await r.post('/api/agent/presence').set('Authorization', `Bearer ${token.agent}`).send({ availability: 'available' });
  await r.post('/api/agent/presence/heartbeat').set('Authorization', `Bearer ${token.agent}`).send({});
});

afterAll(async () => {
  await h.closeAll();
});

/** Walk a session from assist request to an ACTIVE session for a patient. */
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

describe('POST /api/consultations is retired for patients (issue #156)', () => {
  it('a patient posting WITHOUT payment metadata gets 403 agentAssisted and NOTHING is created', async () => {
    const res = await r.post('/api/consultations')
      .set('Authorization', `Bearer ${token.patient}`)
      .send({ description: 'Manual intake attempt', specialtyNeeded: 'Medecine Generale', urgencyLevel: 'Moyenne' });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ agentAssisted: true, assistancePath: '/app/assist' });
    expect(typeof res.body.error).toBe('string');
    expect(res.body.error.length).toBeGreaterThan(0); // non-empty Creole guidance

    // Nothing was created for the patient — no consultation, no payment.
    const { rows } = await query(
      `SELECT (SELECT COUNT(*)::int FROM consultations WHERE patient_id = $1) AS cons,
              (SELECT COUNT(*)::int FROM payments WHERE patient_id = $1) AS pay`,
      [users.patient.id]);
    expect(rows[0].cons).toBe(0);
    expect(rows[0].pay).toBe(0);
  });

  it('payment metadata (orderId + fabricated transaction ids) changes NOTHING — still 403, still zero rows', async () => {
    const res = await r.post('/api/consultations')
      .set('Authorization', `Bearer ${token.patient}`)
      .send({
        description: 'Attempt with fabricated payment metadata',
        specialtyNeeded: 'Cardiologie', urgencyLevel: 'Haute',
        orderId: 'FABRICATED_ORDER_156',
        transactionId: 'FAB-TX-156',
        moncash_transaction_id: 'MC-FAB-156',
      });
    expect(res.status).toBe(403);
    expect(res.body.agentAssisted).toBe(true);
    expect(res.body.assistancePath).toBe('/app/assist');

    const { rows } = await query(
      `SELECT (SELECT COUNT(*)::int FROM consultations WHERE patient_id = $1) AS cons,
              (SELECT COUNT(*)::int FROM payments WHERE patient_id = $1) AS pay,
              (SELECT COUNT(*)::int FROM payments WHERE order_id = 'FABRICATED_ORDER_156') AS fab`,
      [users.patient.id]);
    expect(rows[0].cons).toBe(0);
    expect(rows[0].pay).toBe(0);
    expect(rows[0].fab).toBe(0);
  });

  it('a DOCTOR token is refused by the requireRole gate (403)', async () => {
    const res = await r.post('/api/consultations')
      .set('Authorization', `Bearer ${token.doctor}`)
      .send({ description: 'doctor attempt', specialtyNeeded: 'Medecine Generale' });
    expect(res.status).toBe(403);
  });
});

describe('doctor PREFERENCE carry-through (migration 019)', () => {
  it('preferredDoctorId persists on the session, is audited, and shows in the agent session detail', async () => {
    const reqRes = await r.post('/api/assist/requests')
      .set('Authorization', `Bearer ${token.patient}`)
      .send({ language: 'ht', preferredDoctorId: users.doctor2.id });
    expect(reqRes.status).toBe(201);
    const sessionId = reqRes.body.sessionId;

    // DB: requested_doctor_id recorded on the session (migration 019).
    const { rows } = await query(
      `SELECT requested_doctor_id FROM agent_sessions WHERE id = $1`, [sessionId]);
    expect(rows[0].requested_doctor_id).toBe(users.doctor2.id);

    // The agent accepts → the agent-authorized session detail carries the
    // requested doctor card + the preference audit event.
    const queue = await r.get('/api/agent/queue').set('Authorization', `Bearer ${token.agent}`);
    const offer = queue.body.offers.find((o) => o.sessionId === sessionId);
    expect(offer).toBeTruthy();
    const accept = await r.post(`/api/agent/assignments/${offer.assignmentId}/accept`)
      .set('Authorization', `Bearer ${token.agent}`);
    expect(accept.body.status).toBe('active');

    const detail = await r.get(`/api/agent/sessions/${sessionId}`).set('Authorization', `Bearer ${token.agent}`);
    expect(detail.status).toBe(200);
    const rd = detail.body.requestedDoctor || (detail.body.session && detail.body.session.requestedDoctor);
    expect(rd).toBeTruthy();
    expect(rd.id).toBe(users.doctor2.id);
    expect(rd.name).toBe('Dr Deux');
    expect('verificationStatus' in rd).toBe(true); // surfaced; may be null for unverified fixture doctors
    expect(typeof rd.isAvailable).toBe('boolean');
    const types = detail.body.events.map((e) => e.type);
    expect(types).toContain('doctor_preference_recorded');
  });

  it('an invalid preferredDoctorId is refused with 400', async () => {
    const t2 = await h.loginToken(r, 't.patient2');
    const bad = await r.post('/api/assist/requests')
      .set('Authorization', `Bearer ${t2}`)
      .send({ language: 'ht', preferredDoctorId: 'doctor_inconnu_156' });
    expect(bad.status).toBe(400);
  });

  it('a repeat request with a DIFFERENT doctor updates the preference on the SAME session (existing, no duplicate)', async () => {
    // The patient's session is ACTIVE from the first test of this describe →
    // the repeat assist request returns the EXISTING session.
    const again = await r.post('/api/assist/requests')
      .set('Authorization', `Bearer ${token.patient}`)
      .send({ language: 'ht', preferredDoctorId: users.doctor.id });
    expect([200, 201]).toContain(again.status);
    expect(again.body.existing).toBe(true);
    const sessionId = again.body.sessionId;
    expect(sessionId).toBeTruthy();

    // SAME session, updated preference, NO duplicate session for the member.
    const { rows } = await query(
      `SELECT requested_doctor_id,
              (SELECT COUNT(*)::int FROM agent_sessions WHERE patient_id = $1) AS sessions
        FROM agent_sessions WHERE id = $2`, [users.patient.id, sessionId]);
    expect(rows[0].requested_doctor_id).toBe(users.doctor.id);
    expect(rows[0].sessions).toBe(1);

    // A second 'doctor_preference_recorded' event was appended.
    const detail = await r.get(`/api/agent/sessions/${sessionId}`).set('Authorization', `Bearer ${token.agent}`);
    expect(detail.status).toBe(200);
    const prefEvents = detail.body.events.filter((e) => e.type === 'doctor_preference_recorded');
    expect(prefEvents.length).toBe(2);
  });
});
