/**
 * Ghost-request guards (agent-queue bug): a request nobody is serving must
 * (a) NEVER be re-offered to an agent who already declined it, and (b) be
 * retired honestly after the waiting TTL — it must not haunt the queue
 * forever. Both halves run through the real HTTP app + DB.
 *
 * Reported production symptoms this file pins:
 *  - a phantom request sat in the agent queue and could not be refused:
 *    "Refize" was followed by an instant re-offer of the SAME request to the
 *    SAME (only) agent — declineOffer → status 'waiting' → routeSession →
 *    candidates[0] = the same agent again.
 *  - the queue count never went down: waiting sessions have no TTL.
 */
process.env.NODE_ENV = 'test';
process.env.ASSIST_WAITING_TTL_SECONDS = '3'; // seconds — fast retirement in tests
process.env.AGENT_OFFER_WINDOW_SECONDS = '3600'; // offers do not expire mid-test
process.env.AGENT_PRESENCE_STALE_SECONDS = '3600'; // presence stays fresh

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
const h = await import('./helpers');

let r, users, token = {};
const q = async (sql, params = []) => {
  const { query } = await import('../src/db.js');
  return query(sql, params);
};

beforeAll(async () => {
  ({ request: r } = await h.setup());
  await h.resetDb();
  users = await h.createFixtureUsers();
  token.agent = await h.loginToken(r, 't.agent');
  token.agent2 = await h.loginToken(r, 't.agent2');
  token.patient = await h.loginToken(r, 't.patient');
  token.patient2 = await h.loginToken(r, 't.patient2');
});

afterAll(async () => { await h.closeAll(); });

/** Cached bearer header per token (helpers' authHeader re-logs-in on every
 *  call — fine elsewhere, but the queue polls here would throttle login). */
const authCache = new Map();
async function authH(tok) {
  if (!authCache.has(tok)) authCache.set(tok, { Authorization: `Bearer ${tok}` });
  return authCache.get(tok);
}

async function agentAvailable(tok) {
  const sh = await r.post('/api/agent/shift/start').set(await authH(tok));
  expect([200, 201]).toContain(sh.status); // 201 fresh shift, 200 already active
  const pres = await r.post('/api/agent/presence').set(await authH(tok)).send({ availability: 'available' });
  expect(pres.status).toBe(200);
}

async function firstOffer(tok) {
  const d = await r.get('/api/agent/queue').set(await authH(tok));
  expect(d.status).toBe(200);
  return (d.body.offers || [])[0] || null;
}

async function waitFor(fn, attempts = 20, delayMs = 250) {
  for (let i = 0; i < attempts; i++) {
    const v = await fn();
    if (v) return v;
    await new Promise((res) => setTimeout(res, delayMs));
  }
  return null;
}

describe('declining a request never re-offers it to the same agent', () => {
  it('a lone agent declines → the request leaves THEIR queue and parks in waiting', async () => {
    await agentAvailable(token.agent);

    const ask = await r.post('/api/assist/requests').set(await authH(token.patient))
      .send({ description: 'ghost repro', language: 'ht', urgencyLevel: 'Moyenne' });
    expect([200, 201]).toContain(ask.status);

    const offer = await waitFor(() => firstOffer(token.agent));
    expect(offer).toBeTruthy();
    expect(offer.sessionId).toBe(ask.body.sessionId);

    const dec = await r.post(`/api/agent/assignments/${offer.assignmentId}/decline`).set(await authH(token.agent));
    expect(dec.status).toBe(200);
    expect(dec.body.declined).toBe(true);
    expect(dec.body.rerouted).toBe(false); // NOT re-offered to the decliner

    // The queue no longer shows it to this agent — the "impossible to
    // refuse" loop is gone.
    const gone = await waitFor(async () => {
      const o = await firstOffer(token.agent);
      return o && o.sessionId === ask.body.sessionId ? null : o === null ? 'gone' : null;
    });
    expect(gone).toBe('gone');

    // The session is honestly WAITING (not offered to the decliner again).
    const sess = (await q(`SELECT status FROM agent_sessions WHERE id = $1`, [ask.body.sessionId])).rows[0];
    expect(sess.status).toBe('waiting');
  });

  it('a SECOND agent coming online gets the parked request (not the decliner)', async () => {
    await agentAvailable(token.agent2);
    const offer = await waitFor(() => firstOffer(token.agent2));
    expect(offer).toBeTruthy();

    // The decliner never sees it again.
    const dec = await firstOffer(token.agent);
    expect(dec ? dec.sessionId : null).not.toBe(offer.sessionId);

    // Clean up: agent2 declines too → all agents refused → stays waiting.
    const dec2 = await r.post(`/api/agent/assignments/${offer.assignmentId}/decline`).set(await authH(token.agent2));
    expect(dec2.status).toBe(200);
    expect(dec2.body.rerouted).toBe(false);
  });
});

describe('waiting TTL retires ghost requests honestly', () => {
  it('a waiting session older than the TTL completes as unresolved and leaves the queue count', async () => {
    const before = (await q(`SELECT COUNT(*)::int AS n FROM agent_queue_entries WHERE status = 'waiting'`)).rows[0].n;
    expect(before).toBeGreaterThan(0); // the parked request from above

    // Backdate the session past the TTL so the sweep retires it now.
    await q(`UPDATE agent_sessions SET created_at = now() - interval '10 seconds' WHERE status = 'waiting'`);

    const d = await r.get('/api/agent/queue').set(await authH(token.agent)); // sweep runs here
    expect(d.status).toBe(200);

    const sess = (await q(`SELECT status, outcome FROM agent_sessions WHERE status IN ('waiting','offered')`)).rows;
    expect(sess).toHaveLength(0); // nothing left waiting
    const retired = (await q(`SELECT outcome FROM agent_sessions WHERE outcome = 'unresolved'`)).rows;
    expect(retired.length).toBeGreaterThan(0);
    const after = (await q(`SELECT COUNT(*)::int AS n FROM agent_queue_entries WHERE status = 'waiting'`)).rows[0].n;
    expect(after).toBe(0);
    expect(d.body.queueWaiting).toBe(0);
  });

  it('a FRESH waiting request is NOT retired by the sweep (only past-TTL ones)', async () => {
    const ask = await r.post('/api/assist/requests').set(await authH(token.patient2))
      .send({ description: 'fresh request', language: 'ht', urgencyLevel: 'Moyenne' });
    expect([200, 201]).toContain(ask.status);

    const d = await r.get('/api/agent/queue').set(await authH(token.agent));
    expect(d.status).toBe(200);

    const sess = (await q(`SELECT status FROM agent_sessions WHERE id = $1`, [ask.body.sessionId])).rows[0];
    expect(['waiting', 'offered']).toContain(sess.status); // alive
  });
});
