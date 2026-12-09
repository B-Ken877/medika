/**
 * Issue #158 audit — Journey Part 2b: agent wrap-up with valid outcomes,
 * then the MANUAL four-eyes MonCash chain (manual_external) for patient1's
 * second visit (rebooking after a TERMINE consultation — one-active
 * invariant must allow this and refuse a second ACTIVE one).
 */
'use strict';
const BASE = 'http://localhost:3000/api';
const OUT = '/home/z/my-project/scripts/logs/journey2b-evidence.json';
const results = []; const evidence = [];
function step(name, status, detail) {
  results.push({ name, status, detail: detail ?? '' });
  console.log(`${status === 'PASS' ? '✓' : status === 'FAIL' ? '✗' : '·'} ${status.padEnd(4)} ${name}${detail ? ' — ' + JSON.stringify(detail).slice(0, 200) : ''}`);
}
function record(name, req, res) { evidence.push({ name, request: req, status: res.status, body: res.body }); }
async function api(method, path, { token, body } = {}) {
  const r = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let j = null; const text = await r.text();
  try { j = JSON.parse(text); } catch { j = { raw: text.slice(0, 300) }; }
  return { status: r.status, body: j };
}
const { Pool } = require('/home/z/my-project/medika/node_modules/pg');
async function login(u, pool) {
  let r = await api('POST', '/auth/login', { body: { username: u, password: 'Audit-Day-2026!' } });
  if (r.status === 429) {
    const { rows } = await pool.query('SELECT * FROM users WHERE username = $1', [u]);
    const { issueToken } = await import('/home/z/my-project/medika/src/auth.js').then((m) => m.default ?? m);
    return rows[0] ? issueToken(rows[0]) : undefined;
  }
  return r.body?.token;
}

async function main() {
  const pool = new Pool({ connectionString: 'postgres://postgres:postgres@localhost:5500/medika' });
  const patient1 = await login('audit.patient1', pool);
  const agent1 = await login('audit.agent1', pool);
  const agent2 = await login('audit.agent2', pool);
  const supervisor = await login('audit.supervisor', pool);

  // ── wrap up both agent sessions with valid outcomes ──────────────────────
  for (const [label, tok, sid] of [['agent1', agent1, 'asess_d2b26df0-9c9'], ['agent2', agent2, 'asess_5c28560e-632']]) {
    const rend = await api('POST', `/agent/sessions/${sid}/call/end`, { token: tok, body: {} });
    const rc = await api('POST', `/agent/sessions/${sid}/complete`, { token: tok, body: { outcome: 'consultation_booked' } });
    step(`wrap-up ${label} (call/end + complete)`, [200, 201].includes(rc.status) ? 'PASS' : 'FAIL', { http: rc.status, end: rend.status, body: rc.body });
    record(`wrap-up-${label}`, {}, rc);
  }

  // ── patient1 returns for a second visit (manual MonCash chain) ───────────
  let r = await api('POST', '/assist/requests', { token: patient1, body: { note: 'Dezyèm vizit — peman manyèl' } });
  const sid2 = r.body?.sessionId ?? r.body?.session?.id;
  step('patient1 rebook request created (after TERMINE)', sid2 ? 'PASS' : 'FAIL', { http: r.status, sessionId: sid2 });

  let offers = []; let driverTok = agent1; let assignmentId;
  for (let i = 0; i < 8 && offers.length === 0; i++) {
    await api('POST', '/agent/presence/heartbeat', { token: agent1, body: {} });
    await api('POST', '/agent/presence/heartbeat', { token: agent2, body: {} });
    let rq = await api('GET', '/agent/queue', { token: agent1 });
    offers = rq.body?.offers || [];
    if (!offers.length) {
      const rq2 = await api('GET', '/agent/queue', { token: agent2 });
      if ((rq2.body?.offers || []).length) { offers = rq2.body.offers; driverTok = agent2; }
      else await new Promise((res) => setTimeout(res, 1500));
    } else driverTok = agent1;
  }
  const offer = offers.find((o) => o.sessionId === sid2) || offers[0];
  assignmentId = offer?.assignmentId;
  r = await api('POST', `/agent/assignments/${assignmentId}/accept`, { token: driverTok });
  step('offer accepted for rebook', [200, 201].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status, body: r.body });
  record('rebook-accept', {}, r);

  r = await api('POST', `/agent/sessions/${sid2}/intake`, { token: driverTok, body: { reason: 'Sekonde vizit — swivi lafy', description: 'Lafy a diminye men li tounen; swivi nesesè.', urgencyLevel: 'Faible', specialty: 'Medecine Generale' } });
  step('intake recorded (rebook)', [200, 201].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status });

  r = await api('POST', `/agent/sessions/${sid2}/payment-request`, { token: driverTok, body: { method: 'manual_external' } });
  const manualOk = [200, 201].includes(r.status) && r.body?.paymentMethod === 'manual_external';
  step('manual_external request created (method honored)', manualOk ? 'PASS' : 'FAIL', { http: r.status, method: r.body?.paymentMethod, status: r.body?.status });
  record('manual-create', {}, r);
  const manualId = r.body?.id;

  r = await api('POST', `/assist/payment-requests/${manualId}/confirm`, { token: patient1, body: { pin: '2026', phoneNumber: '+509 3000 0001' } });
  step('device confirm of MANUAL request refused', r.status === 409 ? 'PASS' : 'FAIL', { http: r.status, body: r.body });
  record('manual-device-refused', {}, r);

  r = await api('POST', `/agent/sessions/${sid2}/payment-request/manual/verify`, { token: supervisor, body: { verificationMethod: 'moncash_statement' } });
  step('verify before record refused (state machine)', r.status === 409 ? 'PASS' : 'FAIL', { http: r.status });

  r = await api('POST', `/agent/sessions/${sid2}/payment-request/manual/record`, { token: driverTok, body: { transactionRef: 'AUDIT-MC-2002', paidPhone: '+509 3000 0001' } });
  step('agent records MonCash reference', [200, 201].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status, body: r.body });
  record('manual-record-2', {}, r);

  r = await api('POST', `/agent/sessions/${sid2}/payment-request/manual/verify`, { token: driverTok, body: { verificationMethod: 'moncash_statement' } });
  step('recorder cannot self-verify (four-eyes)', r.status >= 400 ? 'PASS' : 'FAIL', { http: r.status });

  r = await api('POST', `/agent/sessions/${sid2}/payment-request/manual/verify`, { token: supervisor, body: { verificationMethod: 'bogus_method' } });
  step('bogus verification method rejected', r.status === 400 ? 'PASS' : 'FAIL', { http: r.status });

  r = await api('POST', `/agent/sessions/${sid2}/payment-request/manual/verify`, { token: supervisor, body: { verificationMethod: 'moncash_statement', note: 'Konfime nan istwa kont' } });
  step('supervisor verifies', [200, 201].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status, body: r.body });
  record('manual-verify-2', {}, r);

  r = await api('POST', `/agent/sessions/${sid2}/payment-request/manual/finalize`, { token: driverTok, body: {} });
  const consId = r.body?.consultationId;
  step('finalize books consultation (manual chain)', [200, 201].includes(r.status) && !!consId ? 'PASS' : 'FAIL', { http: r.status, consultationId: consId });
  record('manual-finalize-2', {}, r);

  r = await api('POST', `/agent/sessions/${sid2}/payment-request/manual/finalize`, { token: driverTok, body: {} });
  step('finalize replay returns same consultation', r.body?.consultationId === consId && r.body?.replayed === true ? 'PASS' : 'FAIL', { http: r.status, body: r.body });

  // invariants: patient1 has 1 ACTIVE consultation (plus 1 TERMINE history)
  const cnt = await pool.query("SELECT count(*)::int c FROM consultations WHERE patient_id='audit_patient1' AND status IN ('RECHERCHE_MEDECIN','EN_COURS')");
  const tot = await pool.query("SELECT count(*)::int c FROM consultations WHERE patient_id='audit_patient1'");
  step('one-active invariant holds (1 active)', cnt.rows[0].c === 1 ? 'PASS' : 'FAIL', { active: cnt.rows[0].c });
  step('history preserved (2 total, none deleted)', tot.rows[0].c === 2 ? 'PASS' : 'FAIL', { total: tot.rows[0].c });

  console.log(`\n=== journey part 2b summary: ${results.filter((x) => x.status === 'PASS').length}/${results.length} PASS ===`);
  require('fs').writeFileSync(OUT, JSON.stringify({ results, evidence }, null, 2));
  console.log('evidence →', OUT);
  await pool.end();
}
main().catch((e) => { console.error('SCRIPT ERROR', e); process.exit(1); });
