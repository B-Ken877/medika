/**
 * Beta-payment-simulation tests (issue #77) — allowlisted beta testers on a
 * TRUE production deployment.
 *
 * Worker env mirrors the reported production condition exactly:
 *   NODE_ENV=production, VERCEL_ENV=production (a real production deploy),
 *   PAYMENT_SIMULATION=true, MONCASH_MODE=sandbox, NO MonCash credentials,
 *   PAYMENT_SIMULATION_TEST_USERNAME=t.patient   (legacy single test account)
 *   PAYMENT_SIMULATION_BETA_USERNAMES=t.patient2 (reversible beta allowlist)
 *
 * This is the exact configuration under which the reported bug happened:
 * every beta tester OUTSIDE the single test username fell through to the real
 * MonCash branch and got an honest-but-useless 503 ("payment service
 * unavailable"). These tests prove:
 *   - allowlisted beta testers complete create → verify → consultation
 *     continuation on production without MonCash credentials;
 *   - the legacy single test username still works;
 *   - NON-allowlisted users still fail closed (503) — client-supplied flags,
 *     forged usernames-in-body, or stale simulated rows cannot flip them;
 *   - simulated rows stay distinguishable (simulated=true, SIM- ids);
 *   - the boot guard refuses a production deployment with simulation but NO
 *     allowlisted account, and accepts either mechanism alone;
 *   - the rollback path (revoking the allowlist at runtime) restores
 *     fail-closed immediately.
 */
'use strict';

// These MUST be set before src/config.js loads in this worker (static imports
// are hoisted — src modules are only loaded through the dynamic helpers).
process.env.PAYMENT_SIMULATION = 'true';
process.env.MONCASH_MODE = 'sandbox';
process.env.REQUIRE_PAYMENT = 'true';
process.env.MONCASH_CLIENT_ID = ''; // no real credentials → provider path fails closed
process.env.NODE_ENV = 'production';
process.env.VERCEL_ENV = 'production'; // TRUE production deployment (issue #77 surface)
process.env.PAYMENT_SIMULATION_TEST_USERNAME = 't.patient';
// Spacing + duplicate-entry tolerance: t.patient is in BOTH variables.
process.env.PAYMENT_SIMULATION_BETA_USERNAMES = ' t.patient2 , t.patient,';
process.env.JWT_SECRET = 'beta-sim-test-secret-0123456789abcdef0123456789abcdef';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
const h = await import('./helpers');

let r, users, token = {};

beforeAll(async () => {
  ({ request: r } = await h.setup());
  await h.resetDb();
  users = await h.createFixtureUsers();
  // A third patient who is NOT in any simulation allowlist (the doctors get
  // 403 from /consultations before the payment gate even runs).
  const usersRepo = await import('../src/repos/users.js').then((m) => m.default ?? m);
  const { hashPassword } = await import('../src/auth.js').then((m) => m.default ?? m);
  await usersRepo.create({
    id: 'patient_t3', username: 't.patient3', role: 'patient',
    password_hash: hashPassword('Passw0rd!'), name: 'Pat Three',
    age: 30, gender: 'Homme',
  });
  users.patient3 = { id: 'patient_t3', username: 't.patient3' };
  token.patient = await h.loginToken(r, 't.patient'); // legacy test username
  token.patient2 = await h.loginToken(r, 't.patient2'); // beta allowlist
  token.patient3 = await h.loginToken(r, 't.patient3'); // NOT allowlisted
  token.doctor = await h.loginToken(r, 't.doctor'); // NOT allowlisted
  // Issue #156: consultation creation is AGENT-ASSISTED ONLY — the
  // reworked beta-journey describe drives the member-device confirm path,
  // so an authorized, routable agent workforce is part of the fixture.
  token.agent = await h.loginToken(r, 't.agent');
  token.admin = await h.loginToken(r, 't.admin');
  await r.post('/api/agent/ops/agents')
    .set('Authorization', `Bearer ${token.admin}`).send({ username: 't.agent', employeeRef: 'EMP-77' });
  await r.post('/api/agent/shift/start').set('Authorization', `Bearer ${token.agent}`);
  await r.post('/api/agent/presence').set('Authorization', `Bearer ${token.agent}`).send({ availability: 'available' });
  await r.post('/api/agent/presence/heartbeat').set('Authorization', `Bearer ${token.agent}`).send({});
});

afterAll(async () => {
  await h.closeAll();
});

const configModule = () => import('../src/config.js').then((m) => m.default ?? m);
const paymentsRepo = () => import('../src/repos/payments.js').then((m) => m.default ?? m);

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
async function fillIntake(sessionId, specialty = 'Medecine Generale', doctorId = null) {
  const intake = await r.post(`/api/agent/sessions/${sessionId}/intake`)
    .set('Authorization', `Bearer ${token.agent}`)
    .send({ description: 'koulè nan tèt, depi yè maten', urgencyLevel: 'Moyenne', specialty });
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

describe('mode discovery on production honors the beta allowlist', () => {
  it('allowlisted beta tester: GET /config → { simulated: true }', async () => {
    const res = await r.get('/api/payment/config').set('Authorization', `Bearer ${token.patient2}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ simulated: true });
  });

  it('legacy single test username still works (backward compatible)', async () => {
    const res = await r.get('/api/payment/config').set('Authorization', `Bearer ${token.patient}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ simulated: true });
  });

  it('non-allowlisted user: GET /config → { simulated: false } (fail closed)', async () => {
    const res = await r.get('/api/payment/config').set('Authorization', `Bearer ${token.doctor}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ simulated: false });
  });
});

describe('POST /create on production', () => {
  it('allowlisted beta tester gets the simulated path (no MonCash needed)', async () => {
    const res = await r.post('/api/payment/create')
      .set('Authorization', `Bearer ${token.patient2}`)
      .send({ orderId: 'MC_beta_1', amount: 750 });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.simulated).toBe(true);
    expect(res.body.redirectUrl).toContain('/payment/simulated?orderId=MC_beta_1');

    const row = await paymentsRepo().then((p) => p.findByOrderId('MC_beta_1'));
    expect(row.simulated).toBe(true);
    expect(row.status).toBe('PENDING');
    expect(row.patient_id).toBe(users.patient2.id);
  });

  it('non-allowlisted user still fails closed with 503 (root-cause regression guard)', async () => {
    const res = await r.post('/api/payment/create')
      .set('Authorization', `Bearer ${token.doctor}`)
      .send({ orderId: 'MC_beta_denied_1', amount: 750 });
    expect(res.status).toBe(503);
    expect(res.body.success).toBe(false);
    expect(res.body.simulated).toBeUndefined();
    expect(res.body.redirectUrl).toBeUndefined();
  });

  it('client-supplied simulation flags NEVER authorize a non-allowlisted user', async () => {
    const res = await r.post('/api/payment/create')
      .set('Authorization', `Bearer ${token.doctor}`)
      .send({
        orderId: 'MC_beta_denied_2',
        amount: 750,
        simulated: true,
        test: true,
        forceSimulation: true,
        sandbox: true,
        username: 't.patient2', // forging the username in the body changes nothing
        betaUser: true,
      });
    expect(res.status).toBe(503);
    expect(res.body.simulated).toBeUndefined();
  });

  it('invalid amounts are rejected for authorized testers too', async () => {
    for (const amount of [0, -5, 'abc']) {
      const res = await r.post('/api/payment/create')
        .set('Authorization', `Bearer ${token.patient2}`)
        .send({ orderId: `MC_beta_bad_${String(amount)}`, amount });
      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    }
  });

  it('duplicate orderId stays idempotent (409, no double row)', async () => {
    const first = await r.post('/api/payment/create')
      .set('Authorization', `Bearer ${token.patient2}`)
      .send({ orderId: 'MC_beta_dup', amount: 750 });
    expect(first.status).toBe(200);

    const second = await r.post('/api/payment/create')
      .set('Authorization', `Bearer ${token.patient2}`)
      .send({ orderId: 'MC_beta_dup', amount: 750 });
    expect(second.status).toBe(409);

    const all = await paymentsRepo().then((p) => p.findByOrderId('MC_beta_dup'));
    expect(all.patient_id).toBe(users.patient2.id);
  });
});

describe('POST /verify on production', () => {
  it('allowlisted beta tester verifies with a SIM- id and the row stays distinguishable', async () => {
    const res = await r.post('/api/payment/verify')
      .set('Authorization', `Bearer ${token.patient2}`)
      .send({ orderId: 'MC_beta_1' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.payment.status).toBe('completed');
    expect(res.body.payment.transactionId).toMatch(/^SIM-/);

    const row = await paymentsRepo().then((p) => p.findByOrderId('MC_beta_1'));
    expect(row.status).toBe('PAID');
    expect(row.simulated).toBe(true);
    expect(row.transaction_id).toMatch(/^SIM-/);
  });

  it('a simulated-flagged row CANNOT be verified by a non-allowlisted owner (fail closed)', async () => {
    // A row flagged simulated=true exists (e.g. created while the user was
    // still allowlisted, then revoked — the rollback scenario). Verify must
    // NOT auto-confirm it once the user is no longer authorized.
    await paymentsRepo().then((p) =>
      p.create({ order_id: 'MC_beta_revoked', patient_id: users.doctor.id, amount: 750, simulated: true })
    );
    const res = await r.post('/api/payment/verify')
      .set('Authorization', `Bearer ${token.doctor}`)
      .send({ orderId: 'MC_beta_revoked' });
    expect(res.status).toBe(503);
    expect(res.body.success).toBe(false);

    const row = await paymentsRepo().then((p) => p.findByOrderId('MC_beta_revoked'));
    expect(row.status).toBe('PENDING'); // never silently marked paid
  });

  it('ownership is enforced: another account cannot verify someone else’s order', async () => {
    const res = await r.post('/api/payment/verify')
      .set('Authorization', `Bearer ${token.patient}`)
      .send({ orderId: 'MC_beta_1' }); // owned by patient2
    expect(res.status).toBe(404);
  });

  it('a REAL (simulated=false) row never takes the simulated branch — even for a beta tester', async () => {
    await paymentsRepo().then((p) =>
      p.create({ order_id: 'MC_beta_real_row', patient_id: users.patient2.id, amount: 750, simulated: false })
    );
    const res = await r.post('/api/payment/verify')
      .set('Authorization', `Bearer ${token.patient2}`)
      .send({ orderId: 'MC_beta_real_row' });
    // The row flag and the user authorization must BOTH agree; the real
    // branch runs instead → no credentials → fail closed.
    expect(res.status).toBe(503);
    expect(res.body.success).toBe(false);
  });
});

// ISSUE #156 RETARGET: the patient self-service POST /api/consultations is
// RETIRED. The beta "consultation continuation" journey now runs through the
// agent-assisted flow: the agent raises the member_device payment request
// (which creates the PENDING simulated payments row server-side), and the
// per-user simulation authorization (simulationAllowed) gates BOTH the
// request-raise and the member-device confirm — sandbox/production fail
// closed. Allowlist membership decides who can complete the journey; it can
// NEVER turn the retired HTTP route back into a booking path.
describe('consultation continuation (the full beta journey, issue #77 acceptance)', () => {
  const state = {};

  it('allowlisted beta tester completes the agent-assisted journey — payment consumed by exactly one consultation', async () => {
    const sessionId = await openActiveSession(token.patient2);
    const price = await fillIntake(sessionId, 'Medecine Generale', users.doctor.id);
    const created = await r.post(`/api/agent/sessions/${sessionId}/payment-request`)
      .set('Authorization', `Bearer ${token.agent}`).send({});
    expect(created.status).toBe(201);
    expect(created.body.amount).toBe(price);

    const detailBefore = await r.get(`/api/agent/sessions/${sessionId}`)
      .set('Authorization', `Bearer ${token.agent}`);
    const orderId = detailBefore.body.paymentRequest.orderId;

    const confirm = await r.post(`/api/assist/payment-requests/${created.body.id}/confirm`)
      .set('Authorization', `Bearer ${token.patient2}`)
      .send({ phoneNumber: '+509 3712 0000', pin: '1234' });
    expect(confirm.status).toBe(201);
    expect(confirm.body.success).toBe(true);
    const consultationId = confirm.body.consultationId;
    expect(consultationId).toMatch(/^cons_/);

    // The payment was consumed by EXACTLY one consultation, still flagged
    // simulated.
    const row = await paymentsRepo().then((p) => p.findByOrderId(orderId));
    expect(row.consultation_id).toBe(consultationId);
    expect(row.simulated).toBe(true);
    expect(row.status).toBe('PAID');

    // The consultation carries the agent-captured intake + AGENT channel.
    const cons = await r.get(`/api/consultations/${consultationId}`)
      .set('Authorization', `Bearer ${token.patient2}`);
    expect(cons.status).toBe(200);
    expect(cons.body.status).toBe('RECHERCHE_MEDECIN');
    expect(cons.body.channel).toBe('AGENT');
    expect(cons.body.doctor_id).toBe(users.doctor.id);

    // The doctor sees the consultation through the existing workflow.
    const docList = await r.get('/api/consultations').set('Authorization', `Bearer ${token.doctor}`);
    expect((docList.body || []).some((c) => c.id === consultationId)).toBe(true);

    state.requestId = created.body.id;
    state.consultationId = consultationId;
    await completeSession(sessionId);
  });

  it('retrying the same payment replays the SAME consultation (issue #40 semantics intact)', async () => {
    const again = await r.post(`/api/assist/payment-requests/${state.requestId}/confirm`)
      .set('Authorization', `Bearer ${token.patient2}`)
      .send({ phoneNumber: '+509 3712 0000', pin: '1234' });
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect(again.body.consultationId).toBe(state.consultationId);
  });

  it('a PENDING simulated row is verified AT CONFIRM TIME for an allowlisted tester (RC4 fix)', async () => {
    // Crash-recovery path: the request was raised (which creates the payments
    // row PENDING + simulated server-side) and the app then died before the
    // member could confirm. When the member confirms later, the per-user
    // simulation gate completes the verification server-side — the row is
    // verified at confirm time, never before.
    // Release the active consultation held by the journey test (issue #60
    // one-active invariant is DB-enforced).
    const { query } = await import('../src/db.js').then((m) => (m.default ?? m));
    await query(`UPDATE consultations SET status = 'TERMINE', updated_at = now()
                  WHERE status IN ('RECHERCHE_MEDECIN','EN_COURS')`);
    const sessionId = await openActiveSession(token.patient2);
    const price = await fillIntake(sessionId, 'Medecine Generale');
    const created = await r.post(`/api/agent/sessions/${sessionId}/payment-request`)
      .set('Authorization', `Bearer ${token.agent}`).send({});
    expect(created.status).toBe(201);
    const detail = await r.get(`/api/agent/sessions/${sessionId}`)
      .set('Authorization', `Bearer ${token.agent}`);
    const orderId = detail.body.paymentRequest.orderId;

    // NO confirm yet — the row sits PENDING (crash-recovery state).
    let row = await paymentsRepo().then((p) => p.findByOrderId(orderId));
    expect(row.status).toBe('PENDING');
    expect(row.simulated).toBe(true);

    const confirm = await r.post(`/api/assist/payment-requests/${created.body.id}/confirm`)
      .set('Authorization', `Bearer ${token.patient2}`)
      .send({ phoneNumber: '+509 3712 0000', pin: '1234' });
    expect(confirm.status).toBe(201);

    row = await paymentsRepo().then((p) => p.findByOrderId(orderId));
    expect(row.status).toBe('PAID');
    expect(row.simulated).toBe(true);
    expect(row.consultation_id).toBe(confirm.body.consultationId);
    await completeSession(sessionId);
  });

  it('a NON-allowlisted patient fails closed at the request-raise — no money in flight, no payment row (503)', async () => {
    const sessionId = await openActiveSession(token.patient3);
    await fillIntake(sessionId, 'Medecine Generale');
    const created = await r.post(`/api/agent/sessions/${sessionId}/payment-request`)
      .set('Authorization', `Bearer ${token.agent}`).send({});
    // The member is the one who pays: their simulation authorization is
    // resolved from the DB user — never client input — and a non-allowlisted
    // member can never enter the payment flow (fail closed at the raise).
    expect(created.status).toBe(503);
    expect(created.body.error).toBeTruthy();

    // Honest member-side state: no popup, no money in flight.
    const current = await r.get('/api/assist/payment-requests/current')
      .set('Authorization', `Bearer ${token.patient3}`);
    expect(current.body.status).toBe('none');
    const { query } = await import('../src/db.js').then((m) => (m.default ?? m));
    const { rows } = await query(`SELECT count(*)::int AS n FROM payments WHERE patient_id = $1`, ['patient_t3']);
    expect(rows[0].n).toBe(0);
    await completeSession(sessionId, 'patient_cancelled');
  });

  it('the retired patient route answers 403 regardless of simulation rights — even allowlisted, even with a fabricated transaction id', async () => {
    // The allowlist gates the AGENT-ASSISTED confirm only; it can never turn
    // the retired self-service route back into a booking path, and a bare
    // client transaction id is no longer a server input at all.
    for (const patientToken of [token.patient2, token.patient3]) {
      const res = await r.post('/api/consultations')
        .set('Authorization', `Bearer ${patientToken}`)
        .send({
          description: 'ezzay',
          specialtyNeeded: 'Medecine Generale',
          urgencyLevel: 'Moyenne',
          transactionId: 'SANDBOX_TEST_1234567890',
          paymentAmount: 750,
          orderId: 'MC_beta_fabricated',
        });
      expect(res.status).toBe(403);
      expect(res.body.agentAssisted).toBe(true);
    }
    // The forged bare SIM- id was never registered anywhere.
    const row = await paymentsRepo().then((p) => p.findByTransactionId('SIM-ForgeD'));
    expect(row).toBeNull();
  });
});

describe('simulated vs real separation + rollback (safe default preserved)', () => {
  it('MONCASH_MODE=production disables simulation for EVERYONE (live payments preserved)', async () => {
    const { simulationAllowed, config } = await configModule();
    const prevMode = config.moncashMode;
    try {
      config.moncashMode = 'production';
      expect(simulationAllowed({ username: 't.patient2' })).toBe(false);
      expect(simulationAllowed({ username: 't.patient' })).toBe(false);
    } finally {
      config.moncashMode = prevMode;
    }
  });

  it('revoking the beta allowlist at runtime immediately fails closed (rollback path)', async () => {
    const { simulationAllowed, config } = await configModule();
    const prev = [...config.paymentSimulationBetaUsernames];
    try {
      config.paymentSimulationBetaUsernames.length = 0;
      expect(simulationAllowed({ username: 't.patient2' })).toBe(false);
      // The legacy test username is unaffected by a beta-list rollback.
      expect(simulationAllowed({ username: 't.patient' })).toBe(true);
    } finally {
      config.paymentSimulationBetaUsernames.splice(0, 0, ...prev);
    }
  });

  it('boot guard REFUSES production simulation with NO allowlisted account', async () => {
    const { assertProductionSafety, config } = await configModule();
    const prevTest = config.paymentSimulationTestUsername;
    const prevBeta = [...config.paymentSimulationBetaUsernames];
    try {
      config.paymentSimulationTestUsername = '';
      config.paymentSimulationBetaUsernames.length = 0;
      expect(() => assertProductionSafety()).toThrow(/PAYMENT_SIMULATION/);
    } finally {
      config.paymentSimulationTestUsername = prevTest;
      config.paymentSimulationBetaUsernames.splice(0, 0, ...prevBeta);
    }
  });

  it('boot guard ACCEPTS production simulation with only the beta allowlist set', async () => {
    const { assertProductionSafety, config } = await configModule();
    const prevTest = config.paymentSimulationTestUsername;
    try {
      config.paymentSimulationTestUsername = ''; // beta list alone suffices
      expect(() => assertProductionSafety()).not.toThrow();
    } finally {
      config.paymentSimulationTestUsername = prevTest;
    }
  });
});
