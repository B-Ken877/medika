/**
 * ONLY LIVE CALLS CAN BE OPENED (investor-demo fix, 2026-12).
 *
 * The agent must never be able to open the audio room for a session that is
 * not genuinely live:
 *   A — the patient cancelled while the offer was pending → the offer can no
 *       longer be accepted and call/start is refused;
 *   B — the patient entered the call and hung up BEFORE the agent answered →
 *       the session is wrap_up and call/start is refused (409, honest copy —
 *       never a 500);
 *   C — the patient entered the call and silently dropped (tab closed) → the
 *       session is still ACTIVE by design; call/start passes the live gate
 *       (any non-403/409 response proves it reached the token layer).
 */
'use strict';

process.env.NODE_ENV = 'test';
process.env.REQUIRE_PAYMENT = 'true';
process.env.JWT_SECRET = 'ghost-call-live-only-test-0123456789abcdef0123456789abcdef';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
const h = await import('./helpers');

let r, token = {};

beforeAll(async () => {
  ({ request: r } = await h.setup());
  await h.resetDb();
  const users = await h.createFixtureUsers();
  for (const u of ['t.patient', 't.patient2', 't.patient3']) token[u] = await h.loginToken(r, u);
  token.patient = token['t.patient'];
  token.patient2 = token['t.patient2'];
  token.patient3 = token['t.patient3'];
  token.agent = await h.loginToken(r, 't.agent');
  token.agent2 = await h.loginToken(r, 't.agent2');
  await r.post('/api/agent/shift/start').set('Authorization', `Bearer ${token.agent}`);
  await r.post('/api/agent/shift/start').set('Authorization', `Bearer ${token.agent2}`);
});

afterAll(async () => {
  await h.closeAll();
});

/** Deterministic offer on `agentToken`: refresh THEM first, heartbeat the other. */
async function routableAgent(agentToken) {
  await r.post('/api/agent/presence').set('Authorization', `Bearer ${agentToken}`).send({ availability: 'available' });
  await r.post('/api/agent/presence/heartbeat').set('Authorization', `Bearer ${agentToken}`).send({});
  const other = agentToken === token.agent ? token.agent2 : token.agent;
  await r.post('/api/agent/presence/heartbeat').set('Authorization', `Bearer ${other}`).send({});
}

async function newSession(patientToken) {
  const reqRes = await r.post('/api/assist/requests').set('Authorization', `Bearer ${patientToken}`).send({ language: 'ht' });
  expect(reqRes.status).toBe(201);
  return reqRes.body.sessionId;
}

async function offerFor(sessionId, agentToken) {
  const queue = await r.get('/api/agent/queue').set('Authorization', `Bearer ${agentToken}`);
  return (queue.body.offers || []).find((o) => o.sessionId === sessionId) || null;
}

describe('only live calls can be opened', () => {
  it('A: patient cancel pre-accept → offer dead, call/start refused', async () => {
    await routableAgent(token.agent);
    const sessionId = await newSession(token.patient);
    const offer = await offerFor(sessionId, token.agent);
    expect(offer).toBeTruthy();

    const cancel = await r.post('/api/assist/requests/current/cancel')
      .set('Authorization', `Bearer ${token.patient}`).send({});
    expect(cancel.status).toBe(200);

    const accept = await r.post(`/api/agent/assignments/${offer.assignmentId}/accept`)
      .set('Authorization', `Bearer ${token.agent}`).send({});
    expect(accept.status).toBe(409);

    const start = await r.post(`/api/agent/sessions/${sessionId}/call/start`)
      .set('Authorization', `Bearer ${token.agent}`).send({});
    expect([403, 409]).toContain(start.status);
  });

  it('B: patient hangs up pre-answer → wrap_up, agent call/start refused (409, not 500)', async () => {
    await routableAgent(token.agent);
    const sessionId = await newSession(token.patient2);
    const offer = await offerFor(sessionId, token.agent);
    expect(offer).toBeTruthy();
    const accept = await r.post(`/api/agent/assignments/${offer.assignmentId}/accept`)
      .set('Authorization', `Bearer ${token.agent}`).send({});
    expect(accept.status).toBe(200);

    // The patient enters the call screen (token fetch) — with no ZEGO env in
    // tests this honestly 503s, but the ENTRY is what the hang-up simulates.
    await r.get(`/api/assist/sessions/${sessionId}/call-token`)
      .set('Authorization', `Bearer ${token.patient2}`);
    const hangUp = await r.post(`/api/assist/sessions/${sessionId}/call-end`)
      .set('Authorization', `Bearer ${token.patient2}`).send({});
    expect(hangUp.status).toBe(200);
    expect(hangUp.body.status).toBe('wrap_up');

    const start = await r.post(`/api/agent/sessions/${sessionId}/call/start`)
      .set('Authorization', `Bearer ${token.agent}`).send({});
    expect(start.status).toBe(409);
    expect(start.body.error).toContain('pa aktif');
  });

  it('C: patient entered, silent drop → session still live, call/start passes the gate', async () => {
    await routableAgent(token.agent);
    const sessionId = await newSession(token.patient3);
    const offer = await offerFor(sessionId, token.agent);
    expect(offer).toBeTruthy();
    const accept = await r.post(`/api/agent/assignments/${offer.assignmentId}/accept`)
      .set('Authorization', `Bearer ${token.agent}`).send({});
    expect(accept.status).toBe(200);

    const start = await r.post(`/api/agent/sessions/${sessionId}/call/start`)
      .set('Authorization', `Bearer ${token.agent}`).send({});
    // No ZEGO env in tests → 503 at the config check, which sits AFTER the
    // live-session gate: anything but 403/409 proves the session passed it.
    expect([403, 409]).not.toContain(start.status);

    // Brief #5 guards during a LIVE session: shift end and break actions are
    // honest typed 409s (ApiError conflict) — never a generic 500.
    const endShift = await r.post('/api/agent/shift/end')
      .set('Authorization', `Bearer ${token.agent}`).send({});
    expect(endShift.status).toBe(409);
    expect(endShift.body.error).toContain('sesyon aktif');
    const breakStart = await r.post('/api/agent/shift/break/start')
      .set('Authorization', `Bearer ${token.agent}`).send({});
    expect(breakStart.status).toBe(409);

    await r.post(`/api/agent/sessions/${sessionId}/call/end`)
      .set('Authorization', `Bearer ${token.agent}`).send({});
    await r.post(`/api/agent/sessions/${sessionId}/complete`)
      .set('Authorization', `Bearer ${token.agent}`).send({ outcome: 'payment_pending' });
  });
});
