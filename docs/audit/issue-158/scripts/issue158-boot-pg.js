/**
 * Issue #158 audit — boot a PERSISTENT embedded PostgreSQL for local
 * end-to-end audit (mirrors tests/global-setup.js but keeps the server
 * running after this script exits: persistent: true, fixed port 5500,
 * dedicated data dir).
 *
 *   node /home/z/my-project/scripts/issue158-boot-pg.js
 *
 * Then migrations + admin seeding run via the repo's own scripts/migrate.js
 * (ADMIN_USERNAME/ADMIN_PASSWORD), and doctors via scripts/seed-doctors.js.
 */
'use strict';
const fs = require('fs');
const path = require('path');

// Run from the repo dir so embedded-postgres resolves from medika/node_modules.
process.chdir('/home/z/my-project/medika');
const EmbeddedPostgres = require('/home/z/my-project/medika/node_modules/embedded-postgres/dist/index.js').default;

const DATA_DIR = '/tmp/medika-audit-pg-data';
const PORT = 5500;

async function main() {
  if (fs.existsSync(path.join(DATA_DIR, 'postgresql.conf'))) {
    console.log(`[boot] PostgreSQL data dir already initialised at ${DATA_DIR}`);
    console.log(`[boot] If a server is already running on :${PORT}, reuse it.`);
    console.log('DATABASE_URL=postgres://postgres:postgres@localhost:5500/medika');
    return;
  }
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  const pg = new EmbeddedPostgres({
    databaseDir: DATA_DIR,
    user: 'postgres',
    password: 'postgres',
    port: PORT,
    persistent: true, // keep running after this process exits
    initdbFlags: ['--lc-messages=C'],
  });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('medika');
  console.log(`[boot] embedded PostgreSQL running persistently on :${PORT}`);
  console.log('DATABASE_URL=postgres://postgres:postgres@localhost:5500/medika');
}

main().catch((e) => { console.error(e); process.exit(1); });
