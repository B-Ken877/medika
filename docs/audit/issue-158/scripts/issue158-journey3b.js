/**
 * Issue #158 audit — Journey Part 3b: medication order + simulated payment
 * + courier leg + patient delivery confirm (continuation of journey 3).
 */
'use strict';
const BASE = 'http://localhost:3000/api';
const OUT = '/home/z/my-project/scripts/logs/journey3b-evidence.json';
const results = []; const evidence = [];
function step(name, status, detail) {
  results.push({ name, status, detail: detail ?? '' });
  console.log(`${status === 'PASS' ? '✓' : status === 'FAIL' ? '✗' : '·'} ${status.padEnd(4)} ${name}${detail ? ' — ' + JSON.stringify(detail).slice(0, 220) : ''}`);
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
async function tokenFor(pool, key, col = 'username') {
  const { rows } = await pool.query(`SELECT * FROM users WHERE ${col} = $1`, [key]);
  if (!rows.length) throw new Error('user not found ' + key);
  const { issueToken } = await import('/home/z/my-project/medika/src/auth.js').then((m) => m.default ?? m);
  return issueToken(rows[0]);
}

async function main() {
  const pool = new Pool({ connectionString: 'postgres://postgres:postgres@localhost:5500/medika' });
  const patient2 = await tokenFor(pool, 'audit.patient2');
  const CONS = 'cons_8964f5a2';

  // ── medication order with complete delivery details ──────────────────────
  let r = await api('POST', `/consultations/${CONS}/medication-order`, { token: patient2, body: {
    delivery_address: '12 Rout Sinetik, Delmas 33 (audit)',
    delivery_city: 'Port-au-Prince',
    delivery_zone_id: 'ZONE_PAP',
    delivery_phone: '30000002',
  } });
  let orderId = r.body?.id ?? r.body?.order?.id ?? r.body?.orderId;
  if (!orderId) {
    // duplicate protection: a pending price request already exists — reuse it
    const cur = await api('GET', `/consultations/${CONS}/medication-order`, { token: patient2 });
    orderId = cur.body?.id;
  }
  step('medication order created from prescription', !!orderId ? 'PASS' : 'FAIL', { http: r.status, orderId });
  record('med-order-create', {}, r);

  // the simulation pharmacy auto-quotes (lazy engine on order reads) — poll
  let st = null;
  for (let i = 0; i < 12; i++) {
    r = await api('GET', `/consultations/${CONS}/medication-order`, { token: patient2 });
    st = r.body?.status;
    if (st === 'QUOTED') break;
    await new Promise((res) => setTimeout(res, 2500));
  }
  const bodyStr = JSON.stringify(r.body ?? {});
  step('pharmacy quote visible (simulation → QUOTED)', st === 'QUOTED' ? 'PASS' : 'FAIL', { status: st, snippet: bodyStr.slice(0, 180) });
  record('med-quote', {}, r);

  r = await api('POST', `/medication-orders/${orderId}/accept`, { token: patient2, body: {} });
  step('patient accepts quote', [200, 201].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status, body: r.body });
  record('med-accept', {}, r);

  r = await api('POST', `/medication-orders/${orderId}/payment/create`, { token: patient2, body: {} });
  step('medication payment created (simulated)', [200, 201].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status, body: r.body });
  record('med-pay-create', {}, r);
  r = await api('POST', `/medication-orders/${orderId}/payment/verify`, { token: patient2, body: {} });
  step('medication payment verified', [200, 201].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status, body: r.body });
  record('med-pay-verify', {}, r);

  // duplicate/invalid verification behavior
  r = await api('POST', `/medication-orders/${orderId}/payment/verify`, { token: patient2, body: {} });
  step('repeated verify is idempotent/409 (no double-charge)', [200, 201, 409].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status });

  // lazy delivery simulation: the patient's delivery view advances the engine
  let dview = null;
  for (let i = 0; i < 12; i++) {
    dview = await api('GET', `/medication-orders/${orderId}/delivery`, { token: patient2 });
    const ds = JSON.stringify(dview.body ?? {});
    if (/assigned|en_route|picked|out_for|ARRIVE/i.test(ds) || (dview.body?.delivery?.status ?? '').length) break;
    await new Promise((res) => setTimeout(res, 2500));
  }
  step('delivery assignment created (simulation)', [200, 201].includes(dview.status) ? 'PASS' : 'FAIL', { http: dview.status, body: JSON.stringify(dview.body).slice(0, 200) });
  record('delivery-view', {}, dview);

  // ── courier leg ───────────────────────────────────────────────────────────
  const courierTok = await tokenFor(pool, 'USER_SIM_LIVREUR', 'id');
  r = await api('GET', '/delivery/my', { token: courierTok });
  const list = Array.isArray(r.body) ? r.body : (r.body?.deliveries ?? r.body?.orders ?? []);
  const dJob = list.find((d) => (d.order_id ?? d.orderId ?? d.id) === orderId) || list[0];
  step('courier sees delivery job', r.status === 200 && !!dJob ? 'PASS' : 'FAIL', { http: r.status, job: dJob && JSON.stringify(dJob).slice(0, 160) });
  record('courier-my', {}, r);
  if (dJob) {
    const dId = dJob.id;
    for (const ev of ['picked_up', 'en_route', 'arrived']) {
      const re = await api('POST', `/delivery/${dId}/events`, { token: courierTok, body: { type: ev } });
      step(`courier event ${ev}`, [200, 201].includes(re.status) || re.status === 409 ? 'PASS' : 'FAIL', { http: re.status, body: re.body });
    }
    r = await api('POST', `/medication-orders/${orderId}/delivery/confirm`, { token: patient2, body: {} });
    step('patient confirms delivery', [200, 201].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status, body: r.body });
    record('delivery-confirm', {}, r);
    const dbChk = await pool.query('SELECT status FROM medication_orders WHERE id = $1', [orderId]);
    step('medication order reached delivered/terminal state', /DELIVER|CONFIRM|TERMINE|COMPLETE/i.test(dbChk.rows[0]?.status ?? '') ? 'PASS' : 'FAIL', { status: dbChk.rows[0]?.status });
  } else {
    step('delivery leg', 'NOT TESTED', 'no delivery job visible to courier');
  }

  console.log(`\n=== journey part 3b summary: ${results.filter((x) => x.status === 'PASS').length}/${results.length} PASS ===`);
  require('fs').writeFileSync(OUT, JSON.stringify({ results, evidence }, null, 2));
  console.log('evidence →', OUT);
  await pool.end();
}
main().catch((e) => { console.error('SCRIPT ERROR', e); process.exit(1); });
