/**
 * Issue #158 audit — create clearly-synthetic fixture accounts in the LOCAL
 * audit database using the repo's own repo layer + password hashing
 * (mirrors tests/helpers.js createFixtureUsers, with audit-prefixed ids).
 *
 *   DATABASE_URL=postgres://postgres:postgres@localhost:5500/medika \
 *     node /home/z/my-project/scripts/issue158-seed-users.js
 */
'use strict';
process.chdir('/home/z/my-project/medika');

async function main() {
  const usersRepo = await import('/home/z/my-project/medika/src/repos/users.js').then((m) => m.default ?? m);
  const { hashPassword } = await import('/home/z/my-project/medika/src/auth.js').then((m) => m.default ?? m);
  const pw = hashPassword('Audit-Day-2026!');
  const mk = async (id, username, role, extra = {}) => {
    const u = await usersRepo.create({
      id, username, password_hash: pw, role,
      name: extra.name || `User ${username}`, email: extra.email ?? null, phone: extra.phone ?? null,
      age: extra.age ?? 30, gender: extra.gender || 'Homme', specialty: extra.specialty,
      license_number: extra.license_number, location: extra.location,
      hospital: extra.hospital, biography: extra.biography,
    });
    console.log(`${u ? 'created' : 'EXISTS '} ${role.padEnd(16)} ${username}`);
  };

  await mk('audit_admin', 'audit.admin', 'admin', { name: 'Audansè Sinetik' });
  await mk('audit_doctor1', 'audit.doctor1', 'doctor', {
    name: 'Doktè Sinetik Yon', specialty: 'Medecine Generale', license_number: 'DEMO-AUDIT-001',
    hospital: 'Hopital Sinetik', location: 'Port-au-Prince',
    biography: 'PROFIL DEMONSTRATION (audit #158) — doktè sa pa egziste; lisans se yon repo sinonim.',
  });
  await mk('audit_doctor2', 'audit.doctor2', 'doctor', {
    name: 'Doktè Sinetik De', specialty: 'Kardioloji', license_number: 'DEMO-AUDIT-002',
    hospital: 'Hopital Sinetik', location: 'Cap-Haitien',
    biography: 'PROFIL DEMONSTRATION (audit #158) — doktè sa pa egziste; lisans se yon repo sinonim.',
  });
  await mk('audit_patient1', 'audit.patient1', 'patient', { name: 'Pasyan Sinetik Yon', email: 'audit.patient1@medika.local', phone: '+509 3000 0001', age: 34, gender: 'Femme' });
  await mk('audit_patient2', 'audit.patient2', 'patient', { name: 'Pasyan Sinetik De', email: 'audit.patient2@medika.local', phone: '+509 3000 0002' });
  await mk('audit_agent1', 'audit.agent1', 'agent', { name: 'Ajan Sinetik Yon' });
  await mk('audit_agent2', 'audit.agent2', 'agent', { name: 'Ajan Sinetik De' });
  await mk('audit_supervisor', 'audit.supervisor', 'agent_supervisor', { name: 'Sipèvizè Sinetik' });
  console.log('password for ALL audit accounts: Audit-Day-2026!');
}

main().catch((e) => { console.error(e); process.exit(1); });
