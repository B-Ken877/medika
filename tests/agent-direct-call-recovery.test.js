/**
 * Direct-call regression (patient report: "Start a consultation says the
 * call has ended without even starting").
 *
 * Root cause: agent_sessions in WRAP_UP were still "live"
 * (LIVE_STATUSES), so POST /api/assist/requests kept returning the ENDED
 * session and the direct-call screen honestly rendered the ended state the
 * moment the patient tapped Start.
 *
 * Contract now: a new request after wrap-up COMPLETES the ended session
 * (outcome patient_disconnected — queue entry serviced, agent freed) and
 * creates a FRESH session. The ended call is never resurrected.
 */
'use strict';

process.env.NODE_ENV = 'test';
process.env.REQUIRE_PAYMENT = 'true';
process.env.PAYMENT_SIMULATION_OPEN = 'true';
process.env.JWT_SECRET = 'direct-call-recovery-test-secret-0123456789abcdef';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
const h = await import('./helpers');

let r, token = {};

beforeAll(async () => {
  ({ request: r } = await h.setup());
  console.log('MARK setup done');
  await h.resetDb();
  console.log('MARK resetDb done');
  const users = await h.createFixtureUsers();
  token.patient = await h.loginToken(r, 't.patient');
  console.log('MARK patient token', typeof token.patient);
  token.agent = await h.loginToken(r, 't.agent');
  token.admin = await h.loginToken(r, 't.admin');
  // Authorize the agent profile (reports join agent_profiles).
  await r.post('/api/agent/ops/agents')
    .set('Authorization', `Bearer ${token.admin}`).send({ username: 't.agent', employeeRef: 'EMP-1' });
  console.log('MARK ops-agents done');
  await r.post('/api/agent/shift/start').set('Authorization', `Bearer ${token.agent}`);
  await r.post('/api/agent/presence').set('Authorization', `Bearer ${token.agent}`).send({ availability: 'available' });
  await r.post('/api/agent/presence/heartbeat').set('Authorization', `Bearer ${token.agent}`).send({});
});

afterAll(async () => {
  await h.closeAll();
});

describe('a new request after a WRAP_UP session starts a FRESH call', () => {
  let endedSessionId, newSessionId;

  it('patient calls, agent accepts, patient hangs up → session wrap_up', async () => {
    const req = await r.post('/api/assist/requests')
      .set('Authorization', `Bearer ${token.patient}`).send({ language: 'ht' });
    expect(req.status).toBe(201);
    endedSessionId = req.body.sessionId;

    const queue = await r.get('/api/agent/queue').set('Authorization', `Bearer ${token.agent}`);
    const offer = queue.body.offers.find((o) => o.sessionId === endedSessionId);
    const accept = await r.post(`/api/agent/assignments/${offer.assignmentId}/accept`)
      .set('Authorization', `Bearer ${token.agent}`).send({});
    expect(accept.status).toBe(200);

    // Patient hangs up in-app (the direct-call flow's end call button).
    const end = await r.post(`/api/assist/sessions/${endedSessionId}/call-end`)
      .set('Authorization', `Bearer ${token.patient}`).send({});
    expect(end.status).toBe(200);

    const cur = await r.get('/api/assist/requests/current').set('Authorization', `Bearer ${token.patient}`);
    expect(cur.body.status).toBe('wrap_up');
  });

  it('tapping Start again completes the ended session and creates a NEW one', async () => {
    const again = await r.post('/api/assist/requests')
      .set('Authorization', `Bearer ${token.patient}`).send({ language: 'ht' });
    expect([200, 201]).toContain(again.status);
    expect(again.body.existing).toBeFalsy();
    // waiting OR connecting: the freed agent (completeSession restores their
    // availability) may already have been offered the fresh session.
    expect(['waiting', 'connecting']).toContain(again.body.status);
    newSessionId = again.body.sessionId;
    expect(newSessionId).toBeTruthy();
    expect(newSessionId).not.toBe(endedSessionId);
  });

  it('the ended session is completed with an honest outcome, not resurrected', async () => {
    const { query } = await import('../src/db');
    const old = (await query('SELECT status, outcome, ended_at FROM agent_sessions WHERE id = $1', [endedSessionId])).rows[0];
    expect(old.status).toBe('completed');
    expect(old.outcome).toBe('patient_disconnected');
    expect(old.ended_at).toBeTruthy();
    const fresh = (await query('SELECT status FROM agent_sessions WHERE id = $1', [newSessionId])).rows[0];
    // The freed agent may already have been offered the fresh session —
    // any pre-active queue state is healthy; only "ended again" is not.
    expect(['waiting', 'offered', 'active']).toContain(fresh.status);
  });

  it('GET current serves the fresh session, not the ended one', async () => {
    const cur = await r.get('/api/assist/requests/current').set('Authorization', `Bearer ${token.patient}`);
    expect(cur.body.sessionId).toBe(newSessionId);
    // Patient view: waiting | connecting (offer extended) | connected.
    expect(['waiting', 'connecting', 'connected']).toContain(cur.body.status);
  });
});
