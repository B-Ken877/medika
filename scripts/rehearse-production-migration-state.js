#!/usr/bin/env node
/**
 * Issue #106 rehearsal — reproduce the OBSERVED production migration state
 * on a throwaway embedded PostgreSQL and prove the repair is safe BEFORE
 * anyone touches production.
 *
 * Production state (issue #106): schema_migrations contains ONLY
 *   001_init.sql, 002_messaging_upgrade.sql, 003_message_client_id.sql,
 *   006_doctor_verification.sql
 * i.e. 004/005 and everything after 006 was never applied (out-of-order
 * history: 006 recorded while 004/005 are absent).
 *
 * Two repair lanes are rehearsed against that exact state:
 *   A. the repo's manual runner (`scripts/migrate.js`) — the mechanism the
 *      audit's repair plan uses;
 *   B. the cold-start auto-migration (`src/auto-migrate.js` via server.js) —
 *      what production now does automatically at the next deploy/cold start.
 *
 * For each lane the script verifies:
 *   - the final schema_migrations history is exactly the full filename set
 *     (the runner skips the recorded four, applies the rest in order);
 *   - the objects behind every reported production error (E1-E5 in the
 *     audit) exist: notifications, delivery_zones, the 004 lifecycle columns
 *     on consultations, prescription_documents, medication_orders/payments;
 *   - the constraint names later migrations DROP/ADD by name actually exist
 *     with those names (audit §8 pre-flight: a name mismatch would make a
 *     DROP IF EXISTS a silent no-op and leave a stale stricter CHECK);
 *   - 008's one-active reconciliation function exists.
 *
 * NOTHING here touches production: the whole rehearsal runs on a private,
 * ephemeral PostgreSQL instance in a temp directory, deleted on exit.
 *
 *   node scripts/rehearse-production-migration-state.js
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { randomInt } = require('crypto');
const EmbeddedPostgres = require('embedded-postgres').default;
const { Pool } = require('pg');

const REPO_ROOT = path.join(__dirname, '..');
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'db', 'migrations');

const PROD_STATE = [
  '001_init.sql',
  '002_messaging_upgrade.sql',
  '003_message_client_id.sql',
  '006_doctor_verification.sql',
];

const ALL_MIGRATIONS = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();

// The objects behind the reported production runtime errors (audit §7).
const ERROR_OBJECTS = {
  'notifications (E1)': `SELECT to_regclass('public.notifications') IS NOT NULL`,
  'delivery_zones (E2)': `SELECT to_regclass('public.delivery_zones') IS NOT NULL`,
  'consultations.offer_deadline (E3)': `SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='consultations' AND column_name='offer_deadline')`,
  'consultations.reroute_after (E3)': `SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='consultations' AND column_name='reroute_after')`,
  'prescription_documents (E4)': `SELECT to_regclass('public.prescription_documents') IS NOT NULL`,
  'medication_orders (E5)': `SELECT to_regclass('public.medication_orders') IS NOT NULL`,
  'medication_payments (E5)': `SELECT to_regclass('public.medication_payments') IS NOT NULL`,
  'agent_payment_requests (017)': `SELECT to_regclass('public.agent_payment_requests') IS NOT NULL`,
  '018 transaction_ref column': `SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='agent_payment_requests' AND column_name='transaction_ref')`,
};

// Constraint names that migrations DROP/ADD by explicit name (audit §8).
const NAMED_CONSTRAINTS = [
  'consultations_status_check',           // 004
  'users_role_check',                     // 013
  'medication_orders_status_check',       // 011/012
  'medication_order_events_event_type_check', // 011/012
  'medication_payments_status_check',     // 012
  'agent_payment_requests_status_check',  // 018
  'agent_payment_requests_four_eyes_check',   // 018
  'agent_payment_requests_verification_method_check', // 018
];

let failures = 0;
function ok(cond, label) {
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}`);
  if (!cond) failures += 1;
}

/** Simulate the observed production state: apply ONLY the four recorded
 *  migrations, recorded in the runner's own format (filename as id). */
async function seedProductionState(dbUrl) {
  const pool = new Pool({ connectionString: dbUrl });
  try {
    await pool.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`
    );
    for (const file of PROD_STATE) {
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query(`INSERT INTO schema_migrations (id) VALUES ($1)`, [file]);
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    }
  } finally {
    await pool.end();
  }
}

async function appliedSet(dbUrl) {
  const pool = new Pool({ connectionString: dbUrl });
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY)`);
    const { rows } = await pool.query(`SELECT id FROM schema_migrations`);
    return rows.map((r) => r.id).sort();
  } finally {
    await pool.end();
  }
}

async function verifyRepaired(dbUrl, label) {
  console.log(`\n[${label}] verifying repaired state`);
  const history = await appliedSet(dbUrl);
  ok(JSON.stringify(history) === JSON.stringify(ALL_MIGRATIONS),
    `schema_migrations == all ${ALL_MIGRATIONS.length} migration files`);

  const pool = new Pool({ connectionString: dbUrl });
  try {
    for (const [name, q] of Object.entries(ERROR_OBJECTS)) {
      const { rows } = await pool.query(q);
      ok(rows[0][Object.keys(rows[0])[0]] === true, `object present: ${name}`);
    }
    const { rows: cons } = await pool.query(
      `SELECT conname FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype IN ('c','u')`
    );
    const names = new Set(cons.map((r) => r.conname));
    for (const c of NAMED_CONSTRAINTS) {
      ok(names.has(c), `constraint name exists (pre-flight §8): ${c}`);
    }
    const { rows: fn } = await pool.query(
      `SELECT to_regprocedure('public.reconcile_duplicate_active_consultations()') IS NOT NULL AS ok`
    );
    ok(fn[0].ok === true, '008 reconcile function exists');
    const { rows: cnt } = await pool.query(
      `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema='public'`
    );
    console.log(`  — public tables after repair: ${cnt[0].n}`);
  } finally {
    await pool.end();
  }
}

async function createDatabase(pg, name) {
  await pg.createDatabase(name);
  const url = `postgres://postgres:postgres@localhost:${pg.options.port}/${name}`;
  return url;
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'medika-rehearse-'));
  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: 'postgres',
    password: 'postgres',
    port: 5500 + randomInt(80),
    persistent: false,
    initdbFlags: ['--lc-messages=C'],
  });
  console.log('[rehearse] booting throwaway embedded PostgreSQL …');
  await pg.initialise();
  await pg.start();

  try {
    // ── Lane A: the manual runner (scripts/migrate.js) ──────────────────────
    console.log('\n[rehearse] LANE A — manual runner (npm run migrate)');
    const dbA = await createDatabase(pg, 'rehearse_runner');
    await seedProductionState(dbA);
    console.log(`  production state seeded: ${PROD_STATE.join(', ')}`);
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'migrate.js')], {
      env: { ...process.env, DATABASE_URL: dbA, NODE_ENV: 'development' },
      stdio: 'inherit',
      cwd: REPO_ROOT,
    });
    await verifyRepaired(dbA, 'lane A');

    // ── Lane B: cold-start auto-migration (server.js) ───────────────────────
    console.log('\n[rehearse] LANE B — auto-migrate cold start (server.js)');
    const dbB = await createDatabase(pg, 'rehearse_auto');
    await seedProductionState(dbB);
    const port = 4700 + randomInt(200);
    const child = spawn(process.execPath, [path.join(REPO_ROOT, 'server.js')], {
      cwd: REPO_ROOT,
      env: { ...process.env, DATABASE_URL: dbB, PORT: String(port), NODE_ENV: 'development' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = [];
    child.stdout.on('data', (d) => out.push(String(d)));
    child.stderr.on('data', (d) => out.push(String(d)));
    const deadline = Date.now() + 30_000;
    let healthy = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (res.ok) { healthy = true; break; }
      } catch { /* not yet */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    ok(healthy, 'server boots healthy on the out-of-order database');
    await new Promise((r) => setTimeout(r, 500)); // let the gate finish logging
    child.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 300));
    const log = out.join('');
    const applied = (log.match(/\[auto-migrate\] applied (\S+\.sql)/g) || []).map((l) => l.replace('[auto-migrate] applied ', ''));
    ok(applied.length === ALL_MIGRATIONS.length - PROD_STATE.length,
      `cold start applied exactly the ${ALL_MIGRATIONS.length - PROD_STATE.length} pending migrations (got ${applied.length})`);
    await verifyRepaired(dbB, 'lane B');
    console.log('\n[rehearse] applied by cold start:', applied.join(', '));

    console.log(`\n[rehearse] ${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
  } finally {
    await pg.stop();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error('[rehearse] fatal:', err.message);
  process.exit(1);
});
