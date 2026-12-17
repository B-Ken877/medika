/**
 * ZEGOCLOUD call-token route, specialty pricing, and health endpoints.
 *
 * ZEGO is the sole video-call provider. Tokens are generated server-side;
 * the ServerSecret is never returned to clients or written to logs.
 * The shared authorization funnel verifies consultation membership and
 * active lifecycle status before issuing a room- and stream-scoped token.
 */
'use strict';

const express = require('express');
const consultationsRepo = require('../repos/consultations');
const specialtiesRepo = require('../repos/specialties');
const { config } = require('../config');
const { zegoCallGrant } = require('../zego');
const { authenticate } = require('../auth');

const router = express.Router();
const ZEGO_TOKEN_TTL_SECONDS = 3600;

/**
 * Fail-closed validation of the client-visible engine endpoint (issue #68).
 * The browser constructs `new ZegoExpressEngine(appId, server)` with this
 * value; anything that is not a WebSocket URL (an https:// console page, a
 * pasted dashboard URL, a typo, stray whitespace handled upstream) would
 * otherwise fail opaquely at runtime. Returns null when usable, otherwise
 * the SAME clear, actionable error the token route returns as 503 — no
 * LiveKit fallback, no partial configuration.
 * @param {string} rawUrl trimmed ZEGOCLOUD_SERVER_URL value ('' allowed —
 *   the missing-configuration check above owns that case).
 */
function zegoServerUrlProblem(rawUrl) {
  const INVALID = 'ZEGOCLOUD_SERVER_URL invalide — doit etre une URL WebSocket (wss://…) telle que fournie par la console ZEGO';
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return INVALID;
  }
  if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') return INVALID;
  return null;
}

router.post('/call/token', authenticate, async (req, res, next) => {
  try {
    const { consultationId } = req.body || {};
    if (!consultationId) return res.status(400).json({ error: 'consultationId required' });

    const consultation = await consultationsRepo.findById(String(consultationId));
    if (!consultation ||
        (consultation.patient_id !== req.user.id && consultation.doctor_id !== req.user.id)) {
      return res.status(403).json({ error: 'Not part of this consultation' });
    }

    if (!config.zegoCloudAppId || !config.zegoCloudServerUrl || !config.zegoCloudServerSecret) {
      return res.status(503).json({
        error: 'ZEGOCLOUD non configure (ZEGOCLOUD_APP_ID / ZEGOCLOUD_SERVER_URL / ZEGOCLOUD_SERVER_SECRET requis)',
      });
    }

    // Issue #68: an invalid (non-WebSocket) endpoint must fail CLOSED here
    // with a clear, actionable error — never mint a token the browser engine
    // cannot use, and never fall back to any other provider.
    const serverUrlProblem = zegoServerUrlProblem(config.zegoCloudServerUrl);
    if (serverUrlProblem) {
      return res.status(503).json({ error: serverUrlProblem });
    }

    if (consultation.status !== 'EN_COURS') {
      return res.status(403).json({ error: 'Appel indisponible pour cette consultation' });
    }

    const roomName = 'medika_' + consultationId;
    const streamId = `medika_${consultationId}_${req.user.id}`;
    let token;
    try {
      token = zegoCallGrant({
        appId: config.zegoCloudAppId,
        serverSecret: config.zegoCloudServerSecret,
        userId: req.user.id,
        roomName,
        streamId,
        ttlSeconds: ZEGO_TOKEN_TTL_SECONDS,
      });
    } catch (err) {
      return res.status(503).json({
        error: 'ZEGOCLOUD non configure (ZEGOCLOUD_SERVER_SECRET invalide — 32 caracteres requis)',
      });
    }

    return res.json({
      provider: 'zego',
      token,
      url: config.zegoCloudServerUrl,
      roomName,
      participantIdentity: req.user.id,
      streamId,
      appId: config.zegoCloudAppId,
      tokenTtlSeconds: ZEGO_TOKEN_TTL_SECONDS,
    });
  } catch (err) {
    next(err);
  }
});

// ─── Public specialty pricing (used by the Android payment flow) ───────────

router.get('/specialties/prices', async (req, res, next) => {
  try {
    const specialties = await specialtiesRepo.list();
    res.json(specialties.map((s) => ({ id: s.id, name: s.name, price: s.price })));
  } catch (err) { next(err); }
});

router.get('/specialties/price', async (req, res, next) => {
  try {
    const { specialty } = req.query;
    if (!specialty) return res.status(400).json({ error: 'specialty query param required' });
    const price = await specialtiesRepo.priceFor(String(specialty));
    res.json({ specialty: String(specialty), price });
  } catch (err) { next(err); }
});

// ─── Health ──────────────────────────────────────────────────────────────────

router.get('/health', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

// ─── Call system diagnostics (owner request: "calling system not working") ──
// A GET any authenticated staff/user can run to answer "is the calling system
// healthy?" WITHOUT driving a full call. Reports the three failure classes
// seen in production:
//   1. unconfigured        — ZEGOCLOUD_* env vars missing (503 on token)
//   2. unreachable         — the engine endpoint's host does not resolve
//                            (ZegoCloud removes the per-app access DNS when
//                            the account is frozen — e.g. free package
//                            expired after 30 days / 10,000 minutes). The
//                            browser engine then fails every loginRoom
//                            opaquely; this endpoint makes that visible.
//   3. ok                  — configuration present and the endpoint host
//                            resolves. (DNS reachability is necessary, not
//                            sufficient: a frozen account can also reject at
//                            login with 1000000101 — but the DNS check alone
//                            catches the frozen-account case we hit.)
// The appId is client-visible by design (the engine needs it); the secret is
// NEVER included — only booleans about its presence/shape.
router.get('/call/diagnostics', authenticate, async (req, res) => {
  const appId = config.zegoCloudAppId;
  const serverUrl = config.zegoCloudServerUrl;
  const secretPresent = typeof config.zegoCloudServerSecret === 'string' && config.zegoCloudServerSecret.length === 32;

  if (!appId || !serverUrl || !secretPresent) {
    return res.json({
      status: 'unconfigured',
      appIdConfigured: Boolean(appId),
      serverUrlConfigured: Boolean(serverUrl),
      secretConfigured: secretPresent,
      hint: 'ZEGOCLOUD_APP_ID / ZEGOCLOUD_SERVER_URL / ZEGOCLOUD_SERVER_SECRET manke nan konfigirasyon sèvè a.',
    });
  }
  const urlProblem = zegoServerUrlProblem(serverUrl);
  if (urlProblem) {
    return res.json({ status: 'misconfigured', problem: urlProblem, hint: 'ZEGOCLOUD_SERVER_URL pa bon — li dwe yon URL WebSocket (wss://…) konsòl ZEGO a bay.' });
  }

  // Resolve the endpoint host (the engine's loginRoom target). A NXDOMAIN
  // here means ZegoCloud is not serving this app — the frozen/expired
  // account signature.
  let host = null;
  try { host = new URL(serverUrl).hostname; } catch { host = null; }
  if (!host) {
    return res.json({ status: 'misconfigured', problem: 'URL pa ka analize.', hint: 'ZEGOCLOUD_SERVER_URL pa bon.' });
  }
  let dns = null;
  try {
    const { Resolver } = require('dns').promises;
    const resolver = new Resolver();
    dns = await resolver.resolve4(host).then((a) => ({ ok: true, addresses: a.slice(0, 2) })).catch((e) => ({ ok: false, code: e.code || 'ERROR' }));
  } catch (e) {
    dns = { ok: false, code: 'DNS_ERROR' };
  }
  if (!dns.ok) {
    return res.json({
      status: 'unreachable',
      appId,
      host,
      dnsCode: dns.code,
      hint: 'Domèn sèvè apèl ZEGO a pa rezolu (DNS ' + dns.code + '). Si kont ZEGOCLOUD ou a frize (pake gratis 30 jou / 10,000 minit fini), konsòl la pa sèvi app sa a ankò — ranouvle pake a oswa fè upgrade nan konsòl ZEGOCLOUD, apre sa tcheke ankò.',
    });
  }
  return res.json({
    status: 'ok',
    appId,
    host,
    hint: 'Konfigirasyon apèl la sanble bon.',
  });
});

module.exports = router;
// Exported for direct unit tests of the fail-closed configuration gate.
module.exports.zegoServerUrlProblem = zegoServerUrlProblem;
