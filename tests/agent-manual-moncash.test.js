/**
 * Phase 1 MANUAL external MonCash workflow — END-TO-END (migration 018,
 * issue #151 §7-§10).
 *
 * There is NO MonCash API here: the agent initiates the transaction offline
 * from an approved device, the member authorizes privately on their own
 * phone, the agent records the transaction REFERENCE, and a SUPERVISOR
 * (four-eyes: never the recording agent) independently verifies it before
 * the booking can be finalized. Covers: state machine, duplicate reference
 * rejection (request-level AND payments-level), amount mismatch parking,
 * credential-field refusal, idempotent finalize, handoff (agent + queue),
 * the supervisor review queue, and the honest member-side states.
 */
'use strict';

process.env.NODE_ENV = 'test';
process.env.REQUIRE_PAYMENT = 'true';
process.env.PAYMENT_SIMULATION_OPEN = 'true';
process.env.JWT_SECRET = 'agent-manual-moncash-test-0123456789abcdef0123456789abcdef';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
const h = await import('./helpers');

let r, users, token = {};

beforeAll(async () => {
  ({ request: r } = await h.setup());
  await h.resetDb();
  users = await h.createFixtureUsers();
  for (const u of ['t.patient', 't.patient2', 't.patient3']) token[u] = await h.loginToken(r, u);
  token.patient = token['t.patient'];
  token.patient2 = token['t.patient2'];
  token.patient3 = token['t.patient3'];
  token.agent = await h.loginToken(r, 't.agent');
  token.agent2 = await h.loginToken(r, 't.agent2');
  token.supervisor = await h.loginToken(r, 't.supervisor');
  token.admin = await h.loginToken(r, 't.admin');
  token.doctor = await h.loginToken(r, 't.doctor');
  await r.post('/api/agent/ops/agents').set('Authorization', `Bearer ${token.admin}`).send({ username: 't.agent', employeeRef: 'EMP-1' });
  await r.post('/api/agent/ops/agents').set('Authorization', `Bearer ${token.admin}`).send({ username: 't.agent2', employeeRef: 'EMP-2' });
  // Agent 1 fully routable. Agent 2 has a shift but stays OFFLINE unless a
  // test explicitly brings them online — routing must be deterministic.
  await r.post('/api/agent/shift/start').set('Authorization', `Bearer ${token.agent}`);
  await r.post('/api/agent/presence').set('Authorization', `Bearer ${token.agent}`).send({ availability: 'available' });
  await r.post('/api/agent/presence/heartbeat').set('Authorization', `Bearer ${token.agent}`).send({});
  await r.post('/api/agent/shift/start').set('Authorization', `Bearer ${token.agent2}`);
  await r.post('/api/agent/presence/heartbeat').set('Authorization', `Bearer ${token.agent2}`).send({});
});

afterAll(async () => {
  await h.closeAll();
});

/** Bring an agent onto the board (Available + fresh heartbeat). */
async function agentAvailable(agentToken) {
  await r.post('/api/agent/presence').set('Authorization', `Bearer ${agentToken}`).send({ availability: 'available' });
  await r.post('/api/agent/presence/heartbeat').set('Authorization', `Bearer ${agentToken}`).send({});
}

/** Take an agent off the board without ending their shift. */
async function agentOnBreak(agentToken) {
  await r.post('/api/agent/presence').set('Authorization', `Bearer ${agentToken}`).send({ availability: 'on_break' });
}

async function openActiveSession(patientToken, agentToken) {
  // Routing determinism: presence ordering is `updated_at ASC` (the
  // least-recently-updated available agent is offered first) and the stale
  // window is 45s — so refresh the receiving agent FIRST, then only the
  // other agent's heartbeat (availability untouched). This keeps the offer
  // on `agentToken` and both heartbeats fresh for the whole file run.
  await agentAvailable(agentToken);
  const other = agentToken === token.agent ? token.agent2 : token.agent;
  await r.post('/api/agent/presence/heartbeat').set('Authorization', `Bearer ${other}`).send({});
  const reqRes = await r.post('/api/assist/requests')
    .set('Authorization', `Bearer ${patientToken}`).send({ language: 'ht' });
  expect(reqRes.status).toBe(201);
  const sessionId = reqRes.body.sessionId;
  const queue = await r.get('/api/agent/queue').set('Authorization', `Bearer ${agentToken}`);
  const offer = queue.body.offers.find((o) => o.sessionId === sessionId);
  expect(offer).toBeTruthy();
  const accept = await r.post(`/api/agent/assignments/${offer.assignmentId}/accept`)
    .set('Authorization', `Bearer ${agentToken}`);
  expect(accept.body.status).toBe('active');
  return sessionId;
}

/** Intake + specialty (+ optional doctor pick) so a payment request is allowed. */
async function fillIntake(sessionId, specialty = 'Medecine Generale', agentToken = token.agent) {
  const intake = await r.post(`/api/agent/sessions/${sessionId}/intake`)
    .set('Authorization', `Bearer ${agentToken}`)
    .send({ description: 'Vant fè mal depi maten, gen kè malsen.', urgencyLevel: 'Moyenne', specialty });
  expect(intake.status).toBe(200);
  return intake.body.price;
}

describe('manual external MonCash — AUTO-CONFIRM (migrations 018+020, issue #151)', () => {
  let sessionId, requestId, consultationId, price;
  const REF = 'MC-4471002903';

  it('happy path: manual request → finalize refused pre-record → record AUTO-CONFIRMS → payments row PAID', async () => {
    sessionId = await openActiveSession(token.patient, token.agent);
    price = await fillIntake(sessionId, 'Medecine Generale');

    // The manual request carries the SERVER-derived specialty price, no TTL
    // (the hold policy is an open owner decision — never invented here).
    const created = await r.post(`/api/agent/sessions/${sessionId}/payment-request`)
      .set('Authorization', `Bearer ${token.agent}`)
      .send({ method: 'manual_external' });
    expect(created.status).toBe(201);
    requestId = created.body.id;
    expect(created.body.status).toBe('pending_external');
    expect(created.body.paymentMethod).toBe('manual_external');
    expect(created.body.amount).toBe(price);
    expect(created.body.currency).toBe('HTG');
    expect(created.body.expiresAt).toBeNull();

    // One money-in-flight request per member — across BOTH methods.
    const dup = await r.post(`/api/agent/sessions/${sessionId}/payment-request`)
      .set('Authorization', `Bearer ${token.agent}`).send({ method: 'manual_external' });
    expect(dup.status).toBe(409);
    const dupPopup = await r.post(`/api/agent/sessions/${sessionId}/payment-request`)
      .set('Authorization', `Bearer ${token.agent}`).send({});
    expect(dupPopup.status).toBe(409);

    // The member sees the honest money-in-flight state (no popup, no PIN).
    const current = await r.get('/api/assist/payment-requests/current')
      .set('Authorization', `Bearer ${token.patient}`);
    expect(current.status).toBe(200);
    expect(current.body.status).toBe('pending_external');
    expect(current.body.paymentMethod).toBe('manual_external');
    expect(current.body.amount).toBe(price);

    // The member-device confirm must refuse a manual request.
    const payAttempt = await r.post(`/api/assist/payment-requests/${requestId}/confirm`)
      .set('Authorization', `Bearer ${token.patient}`)
      .send({ phoneNumber: '+509 3712 0000', pin: '1234' });
    expect(payAttempt.status).toBe(409);

    // Finalize before the reference is recorded is refused.
    const early = await r.post(`/api/agent/sessions/${sessionId}/payment-request/manual/finalize`)
      .set('Authorization', `Bearer ${token.agent}`);
    expect(early.status).toBe(409);
    expect(early.body.status).toBe('pending_external');
  });

  it('safety: credential fields refused, malformed references refused', async () => {
    const pinAttempt = await r.post(`/api/agent/sessions/${sessionId}/payment-request/manual/record`)
      .set('Authorization', `Bearer ${token.agent}`)
      .send({ transactionRef: REF, pin: '1234' });
    expect(pinAttempt.status).toBe(400);
    const otpAttempt = await r.post(`/api/agent/sessions/${sessionId}/payment-request/manual/verify`)
      .set('Authorization', `Bearer ${token.supervisor}`)
      .send({ verificationMethod: 'moncash_statement', otp: '555555' });
    expect(otpAttempt.status).toBe(400);
    const badRef = await r.post(`/api/agent/sessions/${sessionId}/payment-request/manual/record`)
      .set('Authorization', `Bearer ${token.agent}`)
      .send({ transactionRef: 'no spaces allowed here!!' });
    expect(badRef.status).toBe(400);
    // Nothing was recorded — the request is still pending_external.
    const detail = await r.get(`/api/agent/sessions/${sessionId}`).set('Authorization', `Bearer ${token.agent}`);
    expect(detail.body.paymentRequest.status).toBe('pending_external');
    expect(detail.body.paymentRequest.transactionRef).toBeNull();
  });

  it('record AUTO-CONFIRMS: pending_external → verified (agent_auto), payments row PAID, no supervisor wait', async () => {
    const record = await r.post(`/api/agent/sessions/${sessionId}/payment-request/manual/record`)
      .set('Authorization', `Bearer ${token.agent}`)
      .send({ transactionRef: REF, paidPhone: '+509 3712 3456' });
    expect(record.status).toBe(201);
    expect(record.body.status).toBe('verified');
    expect(record.body.verificationMethod).toBe('agent_auto');

    const detail = await r.get(`/api/agent/sessions/${sessionId}`).set('Authorization', `Bearer ${token.agent}`);
    expect(detail.body.paymentRequest.status).toBe('verified');
    expect(detail.body.paymentRequest.verificationMethod).toBe('agent_auto');
    expect(detail.body.paymentRequest.transactionRef).toBe(REF);
    const types = detail.body.events.map((e) => e.type);
    expect(types).toContain('manual_payment_request_created');
    expect(types).toContain('manual_transaction_recorded');
    expect(types).toContain('manual_payment_verified');

    // The member sees the confirmed state immediately.
    const current = await r.get('/api/assist/payment-requests/current')
      .set('Authorization', `Bearer ${token.patient}`);
    expect(current.body.status).toBe('verified');

    // The payments row went PAID with the reference (not simulated).
    const { query } = await import('../src/db.js');
    const pay = await query(`SELECT status, transaction_id, simulated, verified_amount FROM payments WHERE order_id = $1`, [detail.body.paymentRequest.orderId]);
    expect(pay.rows[0].status).toBe('PAID');
    expect(pay.rows[0].transaction_id).toBe(REF);
    expect(pay.rows[0].simulated).toBe(false);
    expect(pay.rows[0].verified_amount).toBe(price);
  });

  it('legacy verify path: four-eyes still enforced on pending_verification rows (repo-level)', async () => {
    // Auto-confirm is the DEFAULT now, but the verify endpoint stays for
    // legacy rows and review reconciliation. Build a legacy
    // pending_verification row directly through the repo (the pre-020
    // record behavior), then exercise four-eyes against it.
    const { recordTransactionRef } = await import('../src/repos/agent-payment-requests.js');
    await agentAvailable(token.agent2);
    const s = await openActiveSession(token.patient3, token.agent2);
    await fillIntake(s, 'Medecine Generale', token.agent2);
    const created = await r.post(`/api/agent/sessions/${s}/payment-request`)
      .set('Authorization', `Bearer ${token.agent2}`).send({ method: 'manual_external' });
    expect(created.status).toBe(201);
    const legacy = await recordTransactionRef(created.body.id, {
      transactionRef: 'MC-7777777777', enteredBy: 'agent_sup1',
    });
    expect(legacy.status).toBe('pending_verification');

    // Whoever recorded the reference can never be the verifier (route + DB).
    const self = await r.post(`/api/agent/sessions/${s}/payment-request/manual/verify`)
      .set('Authorization', `Bearer ${token.supervisor}`)
      .send({ verificationMethod: 'moncash_statement' });
    expect(self.status).toBe(409);

    // Only supervisors reach the endpoint at all…
    const byAgent = await r.post(`/api/agent/sessions/${s}/payment-request/manual/verify`)
      .set('Authorization', `Bearer ${token.agent2}`)
      .send({ verificationMethod: 'moncash_statement' });
    expect(byAgent.status).toBe(403);
    const byDoctor = await r.post(`/api/agent/sessions/${s}/payment-request/manual/verify`)
      .set('Authorization', `Bearer ${token.doctor}`)
      .send({ verificationMethod: 'moncash_statement' });
    expect(byDoctor.status).toBe(403);
    const byPatient = await r.post(`/api/agent/sessions/${s}/payment-request/manual/record`)
      .set('Authorization', `Bearer ${token.patient3}`)
      .send({ transactionRef: 'MC-x' });
    expect(byPatient.status).toBe(403);

    // …and the verification method is a closed enum.
    const badMethod = await r.post(`/api/agent/sessions/${s}/payment-request/manual/verify`)
      .set('Authorization', `Bearer ${token.admin}`)
      .send({ verificationMethod: 'trusting_the_agent' });
    expect(badMethod.status).toBe(400);

    // A supervisor OTHER than the recorder verifies fine (four-eyes OK).
    const ok = await r.post(`/api/agent/sessions/${s}/payment-request/manual/verify`)
      .set('Authorization', `Bearer ${token.admin}`)
      .send({ verificationMethod: 'receiving_account_history' });
    expect(ok.status).toBe(201);
    expect(ok.body.status).toBe('verified');

    // Cleanup while the request is verified (supervisor-managed cancel).
    await r.post(`/api/agent/sessions/${s}/payment-request/cancel`)
      .set('Authorization', `Bearer ${token.admin}`);
    await r.post(`/api/agent/sessions/${s}/complete`)
      .set('Authorization', `Bearer ${token.agent2}`).send({ outcome: 'payment_pending' });
  });

  it('role gate: patients can never record or verify', async () => {
    const byPatient = await r.post(`/api/agent/sessions/${sessionId}/payment-request/manual/record`)
      .set('Authorization', `Bearer ${token.patient}`)
      .send({ transactionRef: 'MC-x' });
    expect(byPatient.status).toBe(403);
  });

  it('finalize creates the consultation FOR THE MEMBER (agent intake carried over)', async () => {
    const finalize = await r.post(`/api/agent/sessions/${sessionId}/payment-request/manual/finalize`)
      .set('Authorization', `Bearer ${token.agent}`);
    expect(finalize.status).toBe(201);
    expect(finalize.body.success).toBe(true);
    consultationId = finalize.body.consultationId;
    expect(consultationId).toBeTruthy();

    const cons = await r.get(`/api/consultations/${consultationId}`)
      .set('Authorization', `Bearer ${token.patient}`);
    expect(cons.status).toBe(200);
    expect(cons.body.patient_id).toBe('patient_t1');
    expect(cons.body.description).toContain('Vant fè mal');
    expect(cons.body.urgency_level).toBe('Moyenne');
    expect(cons.body.specialty_needed).toBe('Medecine Generale');
    expect(cons.body.channel).toBe('AGENT');

    const detail = await r.get(`/api/agent/sessions/${sessionId}`).set('Authorization', `Bearer ${token.agent}`);
    expect(detail.body.paymentRequest.status).toBe('paid');
    expect(detail.body.paymentRequest.consultationId).toBe(consultationId);
    expect(detail.body.session.consultationId).toBe(consultationId);
    const types = detail.body.events.map((e) => e.type);
    expect(types).toContain('manual_booking_finalized');
    expect(types).toContain('consultation_linked');
  });

  it('idempotent: finalizing again replays the SAME consultation', async () => {
    const again = await r.post(`/api/agent/sessions/${sessionId}/payment-request/manual/finalize`)
      .set('Authorization', `Bearer ${token.agent}`);
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect(again.body.consultationId).toBe(consultationId);

    // Wrap-up: the booking is done — the agent completes the session and is
    // routable again.
    await r.post(`/api/agent/sessions/${sessionId}/call/end`).set('Authorization', `Bearer ${token.agent}`).send({});
    const done = await r.post(`/api/agent/sessions/${sessionId}/complete`)
      .set('Authorization', `Bearer ${token.agent}`)
      .send({ outcome: 'consultation_booked', outcomeNote: 'Peman MonCash manyèl verifye pa sipèvizè' });
    expect(done.status).toBe(200);
    const me = await r.get('/api/agent/me').set('Authorization', `Bearer ${token.agent}`);
    expect(me.body.presence.availability).toBe('available');
  });

  it('duplicate transaction reference → rejected AND parked in needs_review', async () => {
    const s2 = await openActiveSession(token.patient2, token.agent);
    await fillIntake(s2, 'Cardiologie');
    const created = await r.post(`/api/agent/sessions/${s2}/payment-request`)
      .set('Authorization', `Bearer ${token.agent}`).send({ method: 'manual_external' });
    expect(created.status).toBe(201);
    const record = await r.post(`/api/agent/sessions/${s2}/payment-request/manual/record`)
      .set('Authorization', `Bearer ${token.agent}`)
      .send({ transactionRef: REF }); // SAME reference as journey 1
    expect(record.status).toBe(409);
    expect(record.body.needsReview).toBe(true);

    const detail = await r.get(`/api/agent/sessions/${s2}`).set('Authorization', `Bearer ${token.agent}`);
    expect(detail.body.paymentRequest.status).toBe('needs_review');
    expect(detail.body.paymentRequest.reviewReason).toBe('duplicate_transaction_reference');

    // The supervisor review queue lists it with the minimum context.
    const review = await r.get('/api/agent/ops/review').set('Authorization', `Bearer ${token.supervisor}`);
    expect(review.status).toBe(200);
    const entry = review.body.needsReview.find((x) => x.requestId === created.body.id);
    expect(entry).toBeTruthy();
    expect(entry.patientName).toBe('Pat Deux');
    expect(entry.reviewReason).toBe('duplicate_transaction_reference');
    // Security: the duplicate reference was NEVER persisted on the request.
    expect(entry.transactionRef).toBeNull();
    // Agents cannot see the review queue.
    const forbidden = await r.get('/api/agent/ops/review').set('Authorization', `Bearer ${token.agent}`);
    expect(forbidden.status).toBe(403);

    // Reconciliation: the supervisor cancels the disputed request, freeing
    // the member's money-in-flight slot.
    const cancel = await r.post(`/api/agent/sessions/${s2}/payment-request/cancel`)
      .set('Authorization', `Bearer ${token.supervisor}`);
    expect(cancel.status).toBe(200);
    const after = await r.get(`/api/agent/sessions/${s2}`).set('Authorization', `Bearer ${token.agent}`);
    expect(after.body.paymentRequest.status).toBe('cancelled');
    await r.post(`/api/agent/sessions/${s2}/complete`)
      .set('Authorization', `Bearer ${token.agent}`).send({ outcome: 'payment_pending' });
  });

  it('pending_verification cancel is supervisor-only (legacy row); agent withdraws pending_external freely', async () => {
    const { recordTransactionRef } = await import('../src/repos/agent-payment-requests.js');
    const s3 = await openActiveSession(token.patient2, token.agent);
    await fillIntake(s3);
    const created = await r.post(`/api/agent/sessions/${s3}/payment-request`)
      .set('Authorization', `Bearer ${token.agent}`).send({ method: 'manual_external' });
    expect(created.status).toBe(201);
    await recordTransactionRef(created.body.id, { transactionRef: 'MC-9988776655', enteredBy: 'agent_t1' });
    const agentCancel = await r.post(`/api/agent/sessions/${s3}/payment-request/cancel`)
      .set('Authorization', `Bearer ${token.agent}`);
    expect(agentCancel.status).toBe(403);
    const supCancel = await r.post(`/api/agent/sessions/${s3}/payment-request/cancel`)
      .set('Authorization', `Bearer ${token.supervisor}`);
    expect(supCancel.status).toBe(200);
    await r.post(`/api/agent/sessions/${s3}/complete`)
      .set('Authorization', `Bearer ${token.agent}`).send({ outcome: 'patient_cancelled' });
  });

  it('amount mismatch: a price change before recording parks the request in needs_review (never confirms)', async () => {
    const s4 = await openActiveSession(token.patient2, token.agent);
    const priceBefore = await fillIntake(s4, 'Cardiologie');
    const created = await r.post(`/api/agent/sessions/${s4}/payment-request`)
      .set('Authorization', `Bearer ${token.agent}`).send({ method: 'manual_external' });
    expect(created.status).toBe(201);

    const { query } = await import('../src/db.js');
    await query(`UPDATE specialties SET price = price + 500 WHERE name = 'Cardiologie'`);
    const record = await r.post(`/api/agent/sessions/${s4}/payment-request/manual/record`)
      .set('Authorization', `Bearer ${token.agent}`)
      .send({ transactionRef: 'MC-5544332211' });
    expect(record.status).toBe(409);
    expect(record.body.needsReview).toBe(true);
    await query(`UPDATE specialties SET price = $1 WHERE name = 'Cardiologie'`, [priceBefore]);

    const detail = await r.get(`/api/agent/sessions/${s4}`).set('Authorization', `Bearer ${token.agent}`);
    expect(detail.body.paymentRequest.status).toBe('needs_review');
    expect(detail.body.paymentRequest.reviewReason).toBe('amount_mismatch');
    await r.post(`/api/agent/sessions/${s4}/payment-request/cancel`)
      .set('Authorization', `Bearer ${token.supervisor}`);
    await r.post(`/api/agent/sessions/${s4}/complete`)
      .set('Authorization', `Bearer ${token.agent}`).send({ outcome: 'payment_pending' });
  });

  it('payments-level duplicate: a reference that already bought a self-service payment cannot auto-confirm', async () => {
    // A REAL (non-simulated) payment row already carries this transaction id.
    const { query } = await import('../src/db.js');
    await query(
      `INSERT INTO payments (order_id, patient_id, amount, status, transaction_id, verified_amount, simulated)
       VALUES ('ORD_SELF_1', 'patient_t2', 500, 'PAID', 'MC-1122334455', 500, false)`,
    );
    const s5 = await openActiveSession(token.patient2, token.agent);
    await fillIntake(s5, 'Medecine Generale');
    const created = await r.post(`/api/agent/sessions/${s5}/payment-request`)
      .set('Authorization', `Bearer ${token.agent}`).send({ method: 'manual_external' });
    expect(created.status).toBe(201);
    const record = await r.post(`/api/agent/sessions/${s5}/payment-request/manual/record`)
      .set('Authorization', `Bearer ${token.agent}`)
      .send({ transactionRef: 'MC-1122334455' });
    expect(record.status).toBe(409);
    expect(record.body.needsReview).toBe(true);
    const detail = await r.get(`/api/agent/sessions/${s5}`).set('Authorization', `Bearer ${token.agent}`);
    expect(detail.body.paymentRequest.status).toBe('needs_review');
    await r.post(`/api/agent/sessions/${s5}/payment-request/cancel`)
      .set('Authorization', `Bearer ${token.supervisor}`);
    await r.post(`/api/agent/sessions/${s5}/complete`)
      .set('Authorization', `Bearer ${token.agent}`).send({ outcome: 'payment_pending' });
    await query(`DELETE FROM payments WHERE order_id = 'ORD_SELF_1'`);
  });

  it('a stale manual request on an ENDED session never haunts the member (no popup, no block)', async () => {
    // The pre-auto-confirm demo left a pending_verification row behind; its
    // session ended long ago. The member's /current must NOT surface it on
    // refresh, and it must NOT block a NEW payment request in the next
    // session (money-in-flight is scoped to live sessions).
    const { recordTransactionRef } = await import('../src/repos/agent-payment-requests.js');
    const sOld = await openActiveSession(token.patient2, token.agent);
    await fillIntake(sOld, 'Medecine Generale');
    const created = await r.post(`/api/agent/sessions/${sOld}/payment-request`)
      .set('Authorization', `Bearer ${token.agent}`).send({ method: 'manual_external' });
    expect(created.status).toBe(201);
    await recordTransactionRef(created.body.id, { transactionRef: 'MC-OLD-LEGACY-01', enteredBy: 'agent_t1' });

    // While the session is live the member still sees the request…
    let cur = await r.get('/api/assist/payment-requests/current')
      .set('Authorization', `Bearer ${token.patient2}`);
    expect(cur.body.status).toBe('pending_verification');

    // …and once the session ENDS, the stale row stops surfacing.
    await r.post(`/api/agent/sessions/${sOld}/call/end`).set('Authorization', `Bearer ${token.agent}`).send({});
    const done = await r.post(`/api/agent/sessions/${sOld}/complete`)
      .set('Authorization', `Bearer ${token.agent}`).send({ outcome: 'payment_pending' });
    expect(done.status).toBe(200);
    cur = await r.get('/api/assist/payment-requests/current')
      .set('Authorization', `Bearer ${token.patient2}`);
    expect(cur.body.status).toBe('none');

    // …and it does not block a NEW payment request in the next session.
    const sNew = await openActiveSession(token.patient2, token.agent);
    await fillIntake(sNew, 'Medecine Generale');
    const fresh = await r.post(`/api/agent/sessions/${sNew}/payment-request`)
      .set('Authorization', `Bearer ${token.agent}`).send({ method: 'manual_external' });
    expect(fresh.status).toBe(201);
    await r.post(`/api/agent/sessions/${sNew}/payment-request/cancel`)
      .set('Authorization', `Bearer ${token.agent}`);
    await r.post(`/api/agent/sessions/${sNew}/complete`)
      .set('Authorization', `Bearer ${token.agent}`).send({ outcome: 'payment_pending' });
  });

  it('no automatic expiry: a manual request past any wall-clock time stays pending_external', async () => {
    const s6 = await openActiveSession(token.patient2, token.agent);
    await fillIntake(s6);
    const created = await r.post(`/api/agent/sessions/${s6}/payment-request`)
      .set('Authorization', `Bearer ${token.agent}`).send({ method: 'manual_external' });
    expect(created.status).toBe(201);
    const { query } = await import('../src/db.js');
    await query(`UPDATE agent_payment_requests SET created_at = now() - interval '2 hours' WHERE id = $1`, [created.body.id]);
    // The member's poll runs the lazy expireDue() sweep — manual rows survive.
    const current = await r.get('/api/assist/payment-requests/current')
      .set('Authorization', `Bearer ${token.patient2}`);
    expect(current.body.status).toBe('pending_external');
    await r.post(`/api/agent/sessions/${s6}/payment-request/cancel`)
      .set('Authorization', `Bearer ${token.agent}`);
    await r.post(`/api/agent/sessions/${s6}/complete`)
      .set('Authorization', `Bearer ${token.agent}`).send({ outcome: 'patient_cancelled' });
  });
});

describe('session handoff (issue #151 §10)', () => {
  it('handoff requires a reason and a valid, available target', async () => {
    // Agent 2 takes a session first (deterministic: agent 1 steps off).
    await agentOnBreak(token.agent);
    await agentAvailable(token.agent2);
    const sBusy = await openActiveSession(token.patient2, token.agent2);
    await agentAvailable(token.agent); // agent 2 is busy again → routing back to agent 1
    const s = await openActiveSession(token.patient3, token.agent);

    const noReason = await r.post(`/api/agent/sessions/${s}/handoff`)
      .set('Authorization', `Bearer ${token.agent}`).send({ toAgentId: 'agent_t2' });
    expect(noReason.status).toBe(400);
    const badTarget = await r.post(`/api/agent/sessions/${s}/handoff`)
      .set('Authorization', `Bearer ${token.agent}`)
      .send({ toAgentId: 'doctor_t1', reason: 'wrong role target' });
    expect(badTarget.status).toBe(400);

    // Busy-target refusal: agent_t2 is live on another call.
    const busy = await r.post(`/api/agent/sessions/${s}/handoff`)
      .set('Authorization', `Bearer ${token.agent}`)
      .send({ toAgentId: 'agent_t2', reason: 'target is on a call' });
    expect(busy.status).toBe(409);
    expect(busy.body.error).toMatch(/sesyon aktif/i);

    // Free the target, then the transfer succeeds.
    await r.post(`/api/agent/sessions/${sBusy}/complete`)
      .set('Authorization', `Bearer ${token.agent2}`).send({ outcome: 'unresolved' });
    const transfer = await r.post(`/api/agent/sessions/${s}/handoff`)
      .set('Authorization', `Bearer ${token.agent}`)
      .send({ toAgentId: 'agent_t2', reason: 'Break imedyat — pwoblèm teknik' });
    expect(transfer.status).toBe(200);
    expect(transfer.body.mode).toBe('agent');
    expect(transfer.body.toAgentId).toBe('agent_t2');

    // The previous agent lost ordinary access; the new agent owns it.
    const oldView = await r.get(`/api/agent/sessions/${s}`).set('Authorization', `Bearer ${token.agent}`);
    expect(oldView.status).toBe(403);
    const newView = await r.get(`/api/agent/sessions/${s}`).set('Authorization', `Bearer ${token.agent2}`);
    expect(newView.status).toBe(200);
    expect(newView.body.events.map((e) => e.type)).toContain('session_transferred');

    // Supervisor can also reassign (receiving agent must be free).
    const back = await r.post(`/api/agent/sessions/${s}/handoff`)
      .set('Authorization', `Bearer ${token.supervisor}`)
      .send({ toAgentId: 'agent_t1', reason: 'Retou nan ajan orijinal la' });
    expect(back.status).toBe(200);
    expect(back.body.toAgentId).toBe('agent_t1');
    await r.post(`/api/agent/sessions/${s}/complete`)
      .set('Authorization', `Bearer ${token.agent}`).send({ outcome: 'transferred' });
  });

  it('handoff to the QUEUE releases the session honestly (patient back to waiting)', async () => {
    // Deterministic routing: only agent 1 is on the board.
    await agentOnBreak(token.agent2);
    const s = await openActiveSession(token.patient2, token.agent);
    const release = await r.post(`/api/agent/sessions/${s}/handoff`)
      .set('Authorization', `Bearer ${token.agent}`)
      .send({ reason: 'Vakans mwen fini — sesyon an tounen nan ke a' });
    expect(release.status).toBe(200);
    expect(release.body.mode).toBe('queue');
    // The engine immediately re-offers the released session — an honest
    // waiting/offered state, never "connected" to the departed agent.
    expect(['waiting', 'offered']).toContain(release.body.status);

    const detail = await r.get(`/api/agent/sessions/${s}`).set('Authorization', `Bearer ${token.supervisor}`);
    expect(detail.status).toBe(200);
    // The engine may re-offer between the two reads — both are honest
    // pre-acceptance states owned by the QUEUE, never a stale agent.
    expect(['waiting', 'offered']).toContain(detail.body.session.status);
    const types = detail.body.events.map((e) => e.type);
    expect(types).toContain('session_transferred');

    // The patient cancels the re-queued request (allowed while waiting/offered).
    const cancel = await r.post('/api/assist/requests/current/cancel')
      .set('Authorization', `Bearer ${token.patient2}`);
    expect(cancel.status).toBe(200);
  });
});
