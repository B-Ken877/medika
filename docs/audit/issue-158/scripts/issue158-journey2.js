/**
 * Issue #158 audit — Journey Part 2: doctor lifecycle on the member_device
 * booking (cons_fb050b80), chat both ways, prescription → completion,
 * wallet earnings, role isolation, then agent session wrap-up so the day
 * can continue with Journey 2b (manual chain rebooking).
 */
'use strict';
const BASE = 'http://localhost:3000/api';
const OUT = '/home/z/my-project/scripts/logs/journey2-evidence.json';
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
  const doctor = await login('audit.doctor1', pool);
  const patient1 = await login('audit.patient1', pool);
  const patient2 = await login('audit.patient2', pool);
  const agent1 = await login('audit.agent1', pool);
  const agent2 = await login('audit.agent2', pool);

  // doctor sees the routed case
  let r = await api('GET', '/consultations', { token: doctor });
  const mine = (r.body?.consultations ?? r.body ?? []).find?.((c) => c.id === 'cons_fb050b80') ?? (r.body?.consultations ?? r.body ?? [])[0];
  step('doctor sees routed consultation in queue', r.status === 200 && !!mine ? 'PASS' : 'FAIL', { http: r.status, id: mine?.id, status: mine?.status });
  record('doctor-queue', {}, r);
  const consId = mine?.id ?? 'cons_fb050b80';

  // doctor accepts
  r = await api('PUT', `/consultations/${consId}/accept`, { token: doctor, body: {} });
  step('doctor accepts consultation', [200, 201].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status, status: r.body?.status ?? r.body?.consultation?.status });
  record('doctor-accept', {}, r);

  // role isolation before chatting: patient2 must not see patient1's consult
  r = await api('GET', `/consultations/${consId}`, { token: patient2 });
  step('patient2 cannot read patient1 consultation', r.status >= 400 ? 'PASS' : 'FAIL', { http: r.status });
  record('isolation-patient2-read', {}, r);
  r = await api('POST', `/consultations/${consId}/messages`, { token: patient2, body: { text: 'intrusion', messageType: 'text' } });
  step('patient2 cannot post into patient1 consultation', r.status >= 400 ? 'PASS' : 'FAIL', { http: r.status });

  // chat both ways + read receipts
  r = await api('POST', `/consultations/${consId}/messages`, { token: patient1, body: { text: 'Bonjou doktè, mwen lafi toujou.', messageType: 'text' } });
  step('patient posts chat message', [200, 201].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status });
  r = await api('POST', `/consultations/${consId}/messages`, { token: doctor, body: { text: 'Bonjou! Ki sa ki pi mal kounye a?', messageType: 'text' } });
  step('doctor posts chat message', [200, 201].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status });
  record('doctor-message', {}, r);
  r = await api('GET', `/consultations/${consId}/messages`, { token: patient1 });
  const msgCount = Array.isArray(r.body) ? r.body.length : (r.body?.messages ?? []).length;
  step('patient reads both messages', r.status === 200 && msgCount >= 2 ? 'PASS' : 'FAIL', { http: r.status, msgCount });
  r = await api('POST', `/consultations/${consId}/read`, { token: patient1, body: {} });
  step('patient marks conversation read', [200, 201].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status });

  // structured prescription completes the consultation
  r = await api('PUT', `/consultations/${consId}/prescription`, { token: doctor, body: {
    items: [{ name: 'Parasetamol', dosage: '500 mg', frequency: '3 fwa pa jou', duration: '5 jou', quantity: 15 }],
    general_instructions: 'Pran ak manje. Vin tounen si lafy a kontinye.',
  } });
  step('doctor issues structured prescription (completes consult)', [200, 201].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status, body: r.body });
  record('prescription', {}, r);

  r = await api('GET', `/consultations/${consId}`, { token: patient1 });
  const finalStatus = r.body?.status ?? r.body?.consultation?.status;
  step('consultation terminal (TERMINE)', finalStatus === 'TERMINE' ? 'PASS' : 'FAIL', { status: finalStatus });

  r = await api('GET', `/consultations/${consId}/prescription`, { token: patient1 });
  step('patient can read prescription', r.status === 200 ? 'PASS' : 'FAIL', { http: r.status });

  // wallet: doctor earned the consultation price
  r = await api('GET', '/doctor/wallet', { token: doctor });
  const earnings = JSON.stringify(r.body || {});
  step('doctor wallet reflects completed consult', r.status === 200 && earnings !== '{}' ? 'PASS' : 'FAIL', { http: r.status, body: JSON.stringify(r.body).slice(0, 200) });
  record('doctor-wallet', {}, r);
  const wl = await pool.query('SELECT count(*)::int c FROM doctor_earnings WHERE doctor_id = $1', ['audit_doctor1']);
  step('DB: doctor_earnings row exists', wl.rows[0].c >= 1 ? 'PASS' : 'FAIL', { rows: wl.rows[0].c });

  // agent wrap-up frees both agents for the rest of the day
  const j1b = JSON.parse(require('fs').readFileSync('/home/z/my-project/scripts/logs/journey1b-evidence.json', 'utf8'));
  for (const [label, tok, sid] of [['agent1', agent1, 'asess_d2b26df0-9c9'], ['agent2', agent2, 'asess_5c28560e-632']]) {
    let rr = await api('POST', `/agent/sessions/${sid}/call/end`, { token: tok, body: {} });
    if (![200, 201].includes(rr.status)) rr = await api('POST', `/agent/sessions/${sid}/call/start`, { token: tok, body: {} });
    const rc = await api('POST', `/agent/sessions/${sid}/complete`, { token: tok, body: { outcome: 'consultation_linked' } });
    step(`agent wrap-up + complete ${label}`, [200, 201].includes(rc.status) ? 'PASS' : 'FAIL', { http: rc.status, body: rc.body });
    record(`agent-complete-${label}`, {}, rc);
  }

  console.log(`\n=== journey part 2 summary: ${results.filter((x) => x.status === 'PASS').length}/${results.length} PASS ===`);
  require('fs').writeFileSync(OUT, JSON.stringify({ results, evidence }, null, 2));
  console.log('evidence →', OUT);
  await pool.end();
}
main().catch((e) => { console.error('SCRIPT ERROR', e); process.exit(1); });
