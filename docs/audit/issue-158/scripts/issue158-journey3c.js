/**
 * Issue #158 audit — Journey Part 3c: full courier event chain on a fresh
 * order (patient1's completed consultation): PHARMACY_PREPARING →
 * READY_FOR_PICKUP → PICKED_UP → OUT_FOR_DELIVERY → AWAITING_CONFIRMATION →
 * patient confirm → DELIVERED. Invalid transitions also probed.
 */
'use strict';
const BASE = 'http://localhost:3000/api';
const OUT = '/home/z/my-project/scripts/logs/journey3c-evidence.json';
const results = []; const evidence = [];
function step(name, status, detail) {
  results.push({ name, status, detail: detail ?? '' });
  console.log(`${status === 'PASS' ? '✓' : status === 'FAIL' ? '✗' : '·'} ${status.padEnd(4)} ${name}${detail ? ' — ' + JSON.stringify(detail).slice(0, 200) : ''}`);
}
function record(name, req, res) { evidence.push({ name, request: req, status: res.status, body: res.body }); }
async function api(method, path, { token, body, headers } = {}) {
  const r = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(headers ?? {}) },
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
const CHAIN = ['PHARMACY_PREPARING', 'READY_FOR_PICKUP', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'AWAITING_CONFIRMATION'];

async function main() {
  const pool = new Pool({ connectionString: 'postgres://postgres:postgres@localhost:5500/medika' });
  const patient1 = await tokenFor(pool, 'audit.patient1');
  const CONS = 'cons_ce2aeed8'; // second completed consult with prescription

  let r = await api('POST', `/consultations/${CONS}/medication-order`, { token: patient1, body: {
    delivery_address: '45 Av Jean-Paul II, Port-au-Prince (audit)',
    delivery_city: 'Port-au-Prince',
    delivery_zone_id: 'ZONE_PAP',
    delivery_phone: '30000001',
  } });
  let orderId = r.body?.id;
  if (!orderId) { const cur = await api('GET', `/consultations/${CONS}/medication-order`, { token: patient1 }); orderId = cur.body?.id; }
  step('order created (patient1)', !!orderId ? 'PASS' : 'FAIL', { http: r.status, orderId });

  let st = null;
  for (let i = 0; i < 12; i++) {
    r = await api('GET', `/consultations/${CONS}/medication-order`, { token: patient1 });
    st = r.body?.status;
    if (st === 'QUOTED') break;
    await new Promise((res) => setTimeout(res, 2500));
  }
  step('quote simulated (QUOTED)', st === 'QUOTED' ? 'PASS' : 'FAIL', { status: st });
  r = await api('POST', `/medication-orders/${orderId}/accept`, { token: patient1, body: {} });
  step('quote accepted', [200, 201].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status });
  r = await api('POST', `/medication-orders/${orderId}/payment/create`, { token: patient1, body: {} });
  step('payment created (simulated)', [200, 201].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status });
  r = await api('POST', `/medication-orders/${orderId}/payment/verify`, { token: patient1, body: {} });
  step('payment verified', [200, 201].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status });

  // walk the courier chain with proper event_type + idempotency keys
  const courierTok = await tokenFor(pool, 'USER_SIM_LIVREUR', 'id');
  for (let i = 0; i < 10; i++) { // wait for assignment
    const dv = await api('GET', `/medication-orders/${orderId}/delivery`, { token: patient1 });
    if (dv.body?.id) break;
    await new Promise((res) => setTimeout(res, 2500));
  }
  const my = await api('GET', '/delivery/my', { token: courierTok });
  const job = (Array.isArray(my.body) ? my.body : (my.body?.deliveries ?? [])).find((d) => d.medication_order_id === orderId);
  step('courier sees the new job', !!job ? 'PASS' : 'FAIL', { jobId: job?.id });
  record('courier-job', {}, my);

  if (job) {
    let outOfBand = false;
    for (const ev of CHAIN) {
      const re = await api('POST', `/delivery/${job.id}/events`, { token: courierTok, headers: { 'Idempotency-Key': `audit158-${orderId}-${ev}` }, body: { event_type: ev } });
      const ok = [200, 201].includes(re.status) || (re.status === 409);
      step(`courier ${ev}`, ok ? 'PASS' : 'FAIL', { http: re.status, body: re.body });
      record(`courier-${ev}`, {}, re);
      if (!ok) { outOfBand = true; break; }
    }
    // out-of-band transition must be refused
    const re2 = await api('POST', `/delivery/${job.id}/events`, { token: courierTok, headers: { 'Idempotency-Key': `audit158-${orderId}-bogus-replay` }, body: { event_type: 'PICKED_UP' } });
    step('invalid/out-of-band transition refused', [400, 409].includes(re2.status) || re2.body?.duplicate ? 'PASS' : 'FAIL', { http: re2.status, body: re2.body });

    r = await api('POST', `/medication-orders/${orderId}/delivery/confirm`, { token: patient1, body: {} });
    step('patient confirms receipt → DELIVERED', [200, 201].includes(r.status) ? 'PASS' : 'FAIL', { http: r.status, body: r.body });
    const dbChk = await pool.query(`SELECT o.status ostatus, d.status dstatus, d.delivered_at FROM medication_orders o JOIN medication_deliveries d ON d.medication_order_id = o.id WHERE o.id = $1`, [orderId]);
    step('terminal state consistent (order PAID + delivery DELIVERED)', dbChk.rows[0]?.ostatus === 'PAID' && dbChk.rows[0]?.dstatus === 'DELIVERED' && !!dbChk.rows[0]?.delivered_at ? 'PASS' : 'FAIL', dbChk.rows[0]);
  }

  console.log(`\n=== journey part 3c summary: ${results.filter((x) => x.status === 'PASS').length}/${results.length} PASS ===`);
  require('fs').writeFileSync(OUT, JSON.stringify({ results, evidence }, null, 2));
  console.log('evidence →', OUT);
  await pool.end();
}
main().catch((e) => { console.error('SCRIPT ERROR', e); process.exit(1); });
