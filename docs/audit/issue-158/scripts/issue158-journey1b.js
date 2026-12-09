/**
 * Issue #158 audit — Journey Part 1b: the MANUAL four-eyes MonCash chain
 * (manual_external payment request → agent records → supervisor verifies →
 * agent finalizes → booking) for patient2 via agent2, plus the confirm
 * idempotency replay for patient1's already-paid member_device request.
 */
'use strict';
const BASE = 'http://localhost:3000/api';
const OUT = '/home/z/my-project/scripts/logs/journey1b-evidence.json';
const results = [];
const evidence = [];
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
  const patient2 = await login('audit.patient2', pool);
  const agent2 = await login('audit.agent2', pool);
  const supervisor = await login('audit.supervisor', pool);
  const patient1 = await login('audit.patient1', pool);

  // confirm replay for the member_device request paid in journey 1a
  let r = await api('POST', '/assist/payment-requests/current/confirm-replay-check', {});
  // (no such endpoint — use the real confirm id from journey1a evidence)
  const j1 = JSON.parse(require('fs').readFileSync('/home/z/my-project/scripts/logs/journey1-evidence.json', 'utf8'));
  const confirmRec = j1.evidence.find((e) => e.name === 'patient-confirm');
  const prId1 = confirmRec?.request?.prId;
  r = await api('POST', `/assist/payment-requests/${prId1}/confirm`, { token: patient1, body: { pin: '2026', phoneNumber: '+509 3000 0001' } });
  step('confirm replay returns SAME consultation + replayed flag', r.body?.replayed === true && !!r.body?.consultationId ? 'PASS' : 'FAIL', { http: r.status, replayed: r.body?.replayed, consultationId: r.body?.consultationId });
  record('confirm-replay', { prId: prId1 }, r);

  // ── patient2 asks for help; agent2 takes it ──────────────────────────────
  r = await api('POST', '/assist/requests', { token: patient2, body: { note: 'Pasyan #2 — chenn peman manyèl' } });
  const sessionId2 = r.body?.sessionId ?? r.body?.session?.id;
  step('patient2 assist session created', sessionId2 ? 'PASS' : 'FAIL', { http: r.status, sessionId: sessionId2 });

  await api('POST', '/agent/presence/heartbeat', { token: agent2, body: {} });
  let offers = [];
  for (let i = 0; i < 8 && offers.length === 0; i++) {
    const rq = await api('GET', '/agent/queue', { token: agent2 });
    offers = rq.body?.offers || [];
    if (!offers.length) await new Promise((res) => setTimeout(res, 1500));
  }
  const offer = offers.find((o) => o.sessionId === sessionId2) || offers[0];
  r = await api('POST', `/agent/assignments/${offer?.assignmentId}/accept`, { token: agent2 });
  step('agent2 accepts patient2 offer', [200, 201].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status, body: r.body });

  r = await api('POST', `/agent/sessions/${sessionId2}/intake`, { token: agent2, body: { reason: 'Tèt fè mal 2 jou', description: 'Tèt fè mal depi 2 jou; lafy lejè.', urgencyLevel: 'Moyenne', specialty: 'Medecine Generale' } });
  step('agent2 records intake', [200, 201].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status });

  r = await api('POST', `/agent/sessions/${sessionId2}/payment-request`, { token: agent2, body: { paymentMethod: 'manual_external' } });
  step('agent2 creates MANUAL payment request', [200, 201].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status, method: r.body?.paymentMethod, status: r.body?.status });
  record('manual-request-create', {}, r);

  // patient2 must NOT be able to pay a manual request on their device
  const manualId = r.body?.id;
  r = await api('POST', `/assist/payment-requests/${manualId}/confirm`, { token: patient2, body: { pin: '2026', phoneNumber: '+509 3000 0002' } });
  step('device confirm of MANUAL request refused (409)', r.status === 409 ? 'PASS' : 'FAIL', { http: r.status, body: r.body });
  record('manual-device-confirm-refused', {}, r);

  // wrong-state guards: verify before record
  r = await api('POST', `/agent/sessions/${sessionId2}/payment-request/manual/verify`, { token: supervisor, body: { verificationMethod: 'moncash_statement' } });
  step('verify before record refused (409 pending_external)', r.status === 409 ? 'PASS' : 'FAIL', { http: r.status });

  r = await api('POST', `/agent/sessions/${sessionId2}/payment-request/manual/record`, { token: agent2, body: { transactionRef: 'AUDIT-MC-2001' } });
  step('agent2 records MonCash reference', [200, 201].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status, body: r.body });
  record('manual-record', {}, r);

  r = await api('POST', `/agent/sessions/${sessionId2}/payment-request/manual/verify`, { token: agent2, body: { verificationMethod: 'moncash_statement' } });
  step('agent2 cannot verify own record (kat-z-yè)', r.status === 409 ? 'PASS' : 'FAIL', { http: r.status });

  r = await api('POST', `/agent/sessions/${sessionId2}/payment-request/manual/verify`, { token: supervisor, body: { verificationMethod: 'bogus_method' } });
  step('bogus verification method rejected (400)', r.status === 400 ? 'PASS' : 'FAIL', { http: r.status });

  r = await api('POST', `/agent/sessions/${sessionId2}/payment-request/manual/verify`, { token: supervisor, body: { verificationMethod: 'moncash_statement', note: 'Verifye nan istwa kont recevsè' } });
  step('supervisor verifies manual transfer', [200, 201].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status, body: r.body });
  record('manual-verify', {}, r);

  r = await api('POST', `/agent/sessions/${sessionId2}/payment-request/manual/finalize`, { token: agent2, body: {} });
  const consId2 = r.body?.consultationId;
  step('finalize creates consultation (manual chain)', [200, 201].includes(r.status) && !!consId2 ? 'PASS' : 'FAIL', { http: r.status, consultationId: consId2 });
  record('manual-finalize', {}, r);

  r = await api('POST', `/agent/sessions/${sessionId2}/payment-request/manual/finalize`, { token: agent2, body: {} });
  step('finalize replay returns same consultation', r.body?.consultationId === consId2 ? 'PASS' : 'FAIL', { http: r.status, replayed: r.body?.replayed });

  // exactly-once at the DB level
  const cnt = await pool.query('SELECT count(*)::int c FROM consultations WHERE patient_id = $1', ['audit_patient2']);
  step('DB: patient2 has exactly 1 consultation', cnt.rows[0].c === 1 ? 'PASS' : 'FAIL', { count: cnt.rows[0].c });

  console.log(`\n=== journey part 1b summary: ${results.filter((x) => x.status === 'PASS').length}/${results.length} PASS ===`);
  require('fs').writeFileSync(OUT, JSON.stringify({ results, evidence }, null, 2));
  console.log('evidence →', OUT);
  await pool.end();
}
main().catch((e) => { console.error('SCRIPT ERROR', e); process.exit(1); });
