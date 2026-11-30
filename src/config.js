/**
 * Central environment configuration.
 *
 * All secrets come from environment variables — nothing is hardcoded.
 * Boot-time safety checks (assertProductionSafety) enforce that unsafe
 * combinations (e.g. payment simulation in production) refuse to start.
 */
'use strict';

const env = (name, fallback) => {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
};
const bool = (name, fallback) => {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
};

const isProduction = () => process.env.NODE_ENV === 'production';

/**
 * Deployment-stage detection for payment simulation gating.
 *
 * On Vercel, VERCEL_ENV is a platform-injected system variable
 * ('development' | 'preview' | 'production') that cannot be overridden from
 * project settings, and PREVIEW deployments build with NODE_ENV=production —
 * so NODE_ENV alone cannot distinguish a Preview from a Production
 * deployment. When VERCEL_ENV is present it is authoritative; any UNKNOWN
 * value fails CLOSED (treated as production — simulation stays disabled).
 * Off Vercel (legacy VPS, local dev, tests) NODE_ENV remains the signal.
 */
function isProductionDeployment() {
  const vercelEnv = process.env.VERCEL_ENV;
  if (vercelEnv !== undefined && vercelEnv !== '') {
    return vercelEnv !== 'preview' && vercelEnv !== 'development';
  }
  return isProduction();
}

const config = {
  env: process.env.NODE_ENV || 'development',
  isProduction,

  port: parseInt(env('PORT', '3000'), 10),

  // ─── Database ──────────────────────────────────────────────────────────────
  databaseUrl: env('DATABASE_URL', 'postgres://medika:medika@localhost:5432/medika'),
  // Managed providers (Neon/Supabase/RDS) require TLS. Local dev does not.
  databaseSsl: (() => {
    const explicit = process.env.DATABASE_SSL;
    if (explicit !== undefined) return bool('DATABASE_SSL', true);
    const u = env('DATABASE_URL', '');
    return !/localhost|127\.0\.0\.1/.test(u);
  })(),

  // ─── Auth ──────────────────────────────────────────────────────────────────
  jwtSecret: env('JWT_SECRET', 'dev-insecure-secret-change-me'),
  jwtExpiresDays: parseInt(env('JWT_EXPIRES_DAYS', '30'), 10),

  // ─── CORS ──────────────────────────────────────────────────────────────────
  // Comma-separated browser origins allowed to call the API cross-origin.
  // Native clients (Android/OkHttp) send no Origin header and are always allowed.
  corsOrigins: env('CORS_ORIGINS', '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),

  // ─── ZEGOCLOUD (the sole video-call provider) ──────────────────────────────
  // APP_ID and SERVER_URL are client-visible (the browser engine needs both);
  // SERVER_SECRET and APP_SIGN are server-only and must NEVER reach client
  // bundles or logs. Use the intended ZEGO project credentials in each scope.
  zegoCloudAppId: (() => {
    const raw = env('ZEGOCLOUD_APP_ID', '');
    if (!raw) return 0;
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  })(),
  zegoCloudServerUrl: env('ZEGOCLOUD_SERVER_URL', '').trim(), // public WS endpoint from the ZEGO console; trimmed so validation and the engine see the same value
  zegoCloudServerSecret: env('ZEGOCLOUD_SERVER_SECRET', ''), // backend only; exactly 32 chars
  zegoCloudAppSign: env('ZEGOCLOUD_APP_SIGN', ''),        // backend only; unused by token04 auth

  // ─── MonCash payments ──────────────────────────────────────────────────────
  moncashMode: env('MONCASH_MODE', 'sandbox'), // 'sandbox' | 'production'
  moncashClientId: env('MONCASH_CLIENT_ID', ''),
  moncashClientSecret: env('MONCASH_CLIENT_SECRET', ''),
  paymentSimulation: bool('PAYMENT_SIMULATION', false),
  // Open beta simulation: EVERY authenticated user may run the isolated
  // simulated payment in ANY deployment stage (including production). This is
  // the CODE DEFAULT during the beta period ("all accounts are beta testers",
  // owner brief Dec 2026): a beta deployment works with zero payment
  // configuration instead of quietly 503-ing for everyone but the allowlisted
  // owner. The switch stays server-side (nothing client-side can enable or
  // disable it) and it still refuses to run when the real MonCash production
  // mode is configured (simulationAllowed). Set PAYMENT_SIMULATION_OPEN=false
  // to fall back to the allowlist-gated behavior (PAYMENT_SIMULATION plus the
  // test username and/or the beta allowlist below) — no code change needed.
  paymentSimulationOpen: bool('PAYMENT_SIMULATION_OPEN', true),
  // Exact username resolved from the authenticated DB user; never trust client input.
  paymentSimulationTestUsername: env('PAYMENT_SIMULATION_TEST_USERNAME', '').trim(),
  // Issue #77 — explicit, reversible BETA allowlist: comma-separated exact
  // usernames, each resolved server-side from the authenticated DB user (the
  // client can never assert membership). Empty by default → behavior is
  // unchanged (safe default). Revoke one tester by removing their username
  // from the variable (or unset the variable) — they fall back to the real
  // MonCash path on the next request. No code change, no migration, no
  // cleanup: simulated rows stay flagged `simulated = true` forever.
  paymentSimulationBetaUsernames: env('PAYMENT_SIMULATION_BETA_USERNAMES', '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  requirePayment: bool('REQUIRE_PAYMENT', isProduction()),
  // Agent-initiated payment request TTL (migration 017): how long the popup
  // stays actionable on the member's device before it expires and the agent
  // must send it again. Bounded below so a misconfig can never create
  // effectively non-expiring payment requests.
  agentPaymentRequestTtlSeconds: Math.max(
    60,
    parseInt(env('AGENT_PAYMENT_REQUEST_TTL_SECONDS', '600'), 10) || 600,
  ),

  // ─── Uploads ───────────────────────────────────────────────────────────────
  blobReadWriteToken: env('BLOB_READ_WRITE_TOKEN', ''),
  legacyUploadsOrigin: env('LEGACY_UPLOADS_ORIGIN', ''), // e.g. https://medikahaiti.site
  maxUploadMb: parseInt(env('MAX_UPLOAD_MB', '4'), 10),  // Vercel body limit is 4.5MB
  localUploadsDir: env('LOCAL_UPLOADS_DIR', ''),

  // ─── Realtime fan-out (optional) ───────────────────────────────────────────
  redisUrl: env('REDIS_URL', ''),

  // ─── Business ──────────────────────────────────────────────────────────────
  platformFee: parseInt(env('PLATFORM_FEE', '250'), 10),

  // ─── Agent operations (consultation assistance contact center) ────────────
  // Targeted agent offer window; expired offers return the request to the
  // queue for the next eligible agent (assignment timeout, brief #7).
  agentOfferWindowSeconds: parseInt(env('AGENT_OFFER_WINDOW_SECONDS', '45'), 10),
  // A presence row older than this is stale — the agent is NOT routable
  // until the next heartbeat (a disconnected browser never stays routable).
  agentPresenceStaleSeconds: parseInt(env('AGENT_PRESENCE_STALE_SECONDS', '45'), 10),
  // Default scheduled shift length; shifts may run later (an active session
  // is never force-terminated at shift end, brief #5).
  agentShiftHours: parseInt(env('AGENT_SHIFT_HOURS', '6'), 10),
  // Callback retry policy (configurable, never hardcoded — brief #8).
  callbackMaxAttempts: parseInt(env('CALLBACK_MAX_ATTEMPTS', '3'), 10),
  callbackRetryMinutes: parseInt(env('CALLBACK_RETRY_MINUTES', '30'), 10),

  // ─── Consultation request lifecycle (issue #25) ────────────────────────────
  // Server-authoritative deadlines. Values are minutes/hours so tests and
  // staged rollouts can tune them; the product defaults are exactly the
  // specified 1 hour and 5 hours.
  offerWindowMinutes: parseInt(env('OFFER_WINDOW_MINUTES', '60'), 10),
  consultationExpiryHours: parseInt(env('CONSULTATION_EXPIRY_HOURS', '5'), 10),
  rerouteRetryMinutes: parseInt(env('REROUTE_RETRY_MINUTES', '15'), 10),
  // Issue #71: ONE gentle pre-expiration reminder per party, emitted by the
  // deadline processor when an EN_COURS consultation's expires_at falls
  // within this many minutes. Delivery is idempotent by the notification
  // idempotency_key (no schema change, no duplicate on repeated scans) and
  // respects the existing per-category notification preferences at dispatch.
  // It is a calm heads-up, NOT a deadline change and NOT a live timer.
  expiryReminderMinutes: parseInt(env('EXPIRY_REMINDER_MINUTES', '45'), 10),
  // Issue #60: bounded pending-request timeout. A RECHERCHE_MEDECIN request
  // older than this many hours is expired by the deadline processor (with a
  // visible system message and close_reason='pending_timeout') so no pending
  // request is stuck indefinitely. In-progress (EN_COURS) consultations are
  // NEVER expired by this knob — their five-hour deadline
  // (consultationExpiryHours) is a separate, deliberate product rule.
  pendingExpiryHours: parseInt(env('PENDING_EXPIRY_HOURS', '4'), 10),
  // NOTE: CRON_SECRET (the shared secret for /api/crons/* — the scheduled
  // deadline processor) is deliberately NOT snapshotted here: the route reads
  // the environment at request time so it can be rotated without a redeploy.

  // ─── Seeding ───────────────────────────────────────────────────────────────
  adminUsername: env('ADMIN_USERNAME', ''),
  adminPassword: env('ADMIN_PASSWORD', ''),
  seedDemo: bool('SEED_DEMO', false),
  demoPassword: env('DEMO_PASSWORD', 'demo1234'),
};

/**
 * Refuse to boot in production when the configuration is unsafe.
 * Called from server.js at startup (never at module import — tests import
 * modules with development defaults).
 */
function assertProductionSafety() {
  if (!isProduction()) return;
  const problems = [];
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    problems.push('JWT_SECRET must be set to a strong random value (>= 32 chars)');
  }
  if (!process.env.DATABASE_URL) {
    problems.push('DATABASE_URL is required');
  }
  if (
    (config.paymentSimulation || config.paymentSimulationOpen) &&
    isProductionDeployment() &&
    !config.paymentSimulationOpen &&
    !config.paymentSimulationTestUsername &&
    config.paymentSimulationBetaUsernames.length === 0
  ) {
    // Simulation on production must always be SCOPED: OPEN to every
    // authenticated user (the code default during the beta period —
    // PAYMENT_SIMULATION_OPEN defaults true), or, when an operator opts out
    // with PAYMENT_SIMULATION_OPEN=false, bound to server-verified usernames
    // (the legacy single test username and/or the issue #77 beta allowlist).
    // Routes must call simulationAllowed(req.user), never the global form.
    problems.push(
      'Payment simulation on production requires PAYMENT_SIMULATION_OPEN (beta: everyone) or PAYMENT_SIMULATION_TEST_USERNAME/PAYMENT_SIMULATION_BETA_USERNAMES'
    );
  }
  if (config.seedDemo) {
    problems.push('SEED_DEMO must NOT be enabled when NODE_ENV=production');
  }
  if (config.moncashMode === 'production' && (!config.moncashClientId || !config.moncashClientSecret)) {
    problems.push('MONCASH_MODE=production requires MONCASH_CLIENT_ID and MONCASH_CLIENT_SECRET');
  }
  if (problems.length) {
    throw new Error('Refusing to start in production:\n  - ' + problems.join('\n  - '));
  }
}

/** True when MonCash credentials are usable. */
function moncashConfigured() {
  return Boolean(config.moncashClientId && config.moncashClientSecret);
}

/** Simulation is allowed only when sandbox mode is configured (NEVER against
 * real MonCash: mode=production always fails closed).
 * Deployment stage comes from isProductionDeployment() — VERCEL_ENV-aware so
 * Vercel Preview deployments (NODE_ENV=production, VERCEL_ENV=preview) can
 * run the isolated simulation for everyone. True production runs the OPEN
 * beta by default (paymentSimulationOpen defaults to true in code — every
 * authenticated user, owner brief Dec 2026); set PAYMENT_SIMULATION_OPEN=false
 * to restore the allowlist-gated behavior: the legacy single test username
 * (PAYMENT_SIMULATION_TEST_USERNAME) and/or the reversible beta allowlist
 * (PAYMENT_SIMULATION_BETA_USERNAMES) (issue #77). The username always comes
 * from the authenticated DB user — client input can never assert membership,
 * and removing a username revokes access immediately.
 *
 * opts.medication — medication-order payments keep the EXPLICIT opt-in
 * semantics everywhere (dev included): they are a real-money flow (pharmacy
 * quotes, delivery) and must never silently become a simulation just because
 * the consultation open beta is the code default. They ride the isolated
 * simulation only when PAYMENT_SIMULATION or PAYMENT_SIMULATION_OPEN is set
 * explicitly in the environment. */
function simulationAllowed(user, opts = {}) {
  const simulationEnabled = config.paymentSimulation || config.paymentSimulationOpen;
  if (!simulationEnabled || config.moncashMode === 'production') return false;
  if (opts.medication) {
    const explicitMaster = process.env.PAYMENT_SIMULATION !== undefined && config.paymentSimulation;
    const explicitOpen = process.env.PAYMENT_SIMULATION_OPEN !== undefined && config.paymentSimulationOpen;
    if (!explicitMaster && !explicitOpen) return false;
  }
  if (!isProductionDeployment()) return true;
  const username = user && typeof user.username === 'string' ? user.username : null;
  if (!username) return false;
  // Open beta: every authenticated user may run the isolated simulation —
  // no per-user allowlist during the beta (code default).
  if (config.paymentSimulationOpen) return true;
  if (config.paymentSimulationTestUsername && username === config.paymentSimulationTestUsername) {
    return true;
  }
  return config.paymentSimulationBetaUsernames.includes(username);
}

module.exports = { config, assertProductionSafety, moncashConfigured, simulationAllowed, isProduction, isProductionDeployment };
