/**
 * Consultations + messages + consultation notes routes.
 *
 * Consultation creation is AGENT-ASSISTED ONLY (issue #156): the patient-role
 * POST /api/consultations endpoint is retired and answers a typed refusal
 * pointing to the human-assistance flow. The authorized creation path is the
 * internal agent-assisted booking contract (src/agent-assisted-booking.js),
 * guarded by the #151 payment controls (server-verified payment, four-eyes
 * review, one-active referees, transaction-reference uniqueness).
 */
'use strict';

const express = require('express');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const consultationsRepo = require('../repos/consultations');
const attachmentsRepo = require('../repos/attachments');
const usersRepo = require('../repos/users');
const notesRepo = require('../repos/notes');
const prescriptionsRepo = require('../repos/prescriptions');
const walletRepo = require('../repos/wallet');
const lifecycle = require('../consultation-lifecycle');
const notifications = require('../notifications/emit');
const { query } = require('../db');
const { config } = require('../config');
const { authenticate, requireRole } = require('../auth');
const { badRequest, notFound, conflict, serviceUnavailable } = require('../errors');
const {
  createAttachmentMiddleware,
  storePrivateAttachment,
  cleanupStoredAttachment,
  signLocalAttachmentUrl,
  verifyLocalAttachmentSignature,
  localAttachmentPath,
  sanitizeFilename,
  newUploadRequestId,
  logUploadDiagnostic,
  SIGNED_URL_TTL_SECONDS,
} = require('../uploads');

const router = express.Router();

function notifyConsultationUpdate(req, consultation) {
  const hub = req.app.locals.hub;
  if (!hub) return;
  const event = { type: 'consultation:updated', ...consultationsRepo.consToApi(consultation) };
  if (consultation.patient_id) hub.publishToUser(consultation.patient_id, event);
  if (consultation.doctor_id) hub.publishToUser(consultation.doctor_id, event);
}

// ─── POST /api/consultations — RETIRED (issue #156) ──────────────────────────
//
// The human Medika agent is now the ONLY consultation entry point (issue #156,
// superseding the self-service intake that #151 had kept). A patient-role
// client can no longer create a consultation directly — neither from the
// current PWA/Android builds, nor from an old install, a stale deep link, or
// a crafted request. This endpoint keeps its exact path and answers with a
// consistent, typed business-rule refusal that points the patient to the
// human-assistance flow, so old clients degrade honestly instead of 404ing.
//
// The authorized creation path is INTERNAL: the agent-assisted booking
// contract (src/agent-assisted-booking.js) — reached only after the #151
// payment controls pass (verified payment, four-eyes review, one-active
// referees). It never routes through this HTTP endpoint, so refusing it
// cannot block the agent workflow, doctor acceptance, or admin operations.
router.post('/consultations', authenticate, requireRole('patient'), (req, res) => {
  return res.status(403).json({
    error: 'Konsiltasyon yo kreye sèlman avèk èd yon ajan Medika kounye a. Tape "Pale ak yon ajan Medika" pou mande yon ajan — ajan an ap ranpli tout bagay avèk ou.',
    agentAssisted: true,
    assistancePath: '/app/assist',
  });
});

// ─── GET routes ──────────────────────────────────────────────────────────────

router.get('/consultations', authenticate, async (req, res, next) => {
  try {
    // Opportunistic deadline enforcement (throttled, fire-and-forget):
    // offer timeouts, 5-hour expiries and waiting-state retries are applied
    // whenever anyone reads the list, so state stays fresh even without a
    // scheduler. Never blocks or fails the read.
    lifecycle.enforceDueDeadlines(req.app.locals.hub);
    const rows = await consultationsRepo.listForUser(req.user);
    res.json(await attachLiveIdentity(rows));
  } catch (err) { next(err); }
});

/**
 * Live profile identity enrichment (owner request, Nov 2026 — "consistent
 * user profiles everywhere"). Consultation rows carry a patient_name
 * SNAPSHOT frozen at creation; this pass attaches patient_identity /
 * doctor_identity read from the users table at request time, so profile
 * updates show up everywhere without touching stored rows.
 *
 * Privacy: identitiesFor() returns name/avatar/role (+ specialty/hospital
 * for doctors only) — never email/phone/biography. Every row here was
 * already authorized for the viewer AND already exposes patient_name, so
 * the live identity widens nothing. Degradation is graceful on purpose: an
 * enrichment failure logs and leaves null identities (clients fall back to
 * snapshots) — it never fails the read.
 */
async function attachLiveIdentity(rowsOrRow) {
  const rows = Array.isArray(rowsOrRow) ? rowsOrRow : [rowsOrRow];
  const ids = new Set();
  for (const row of rows) {
    if (row?.patient_id) ids.add(row.patient_id);
    if (row?.doctor_id) ids.add(row.doctor_id);
  }
  let map = new Map();
  try {
    map = await usersRepo.identitiesFor([...ids]);
  } catch (err) {
    console.error('[consultations] identity enrichment failed:', err.code || err.constructor?.name);
  }
  for (const row of rows) {
    row.patient_identity = map.get(row.patient_id) ?? null;
    row.doctor_identity = map.get(row.doctor_id) ?? null;
  }
  return rowsOrRow;
}

router.get('/consultations/:id', authenticate, async (req, res, next) => {
  try {
    lifecycle.enforceDueDeadlines(req.app.locals.hub);
    const c = await consultationsRepo.findById(req.params.id);
    if (!c) return res.json(null); // legacy: null (200), hides existence
    if (req.user.role !== 'admin' && c.patient_id !== req.user.id && c.doctor_id !== req.user.id) {
      return res.json(null);
    }
    res.json(await attachLiveIdentity(consultationsRepo.consToApi(c)));
  } catch (err) { next(err); }
});

router.get('/consultations/:id/messages', authenticate, async (req, res, next) => {
  try {
    const c = await consultationsRepo.findById(req.params.id);
    if (!c) return res.status(404).json({ error: 'Not found' });
    if (req.user.role !== 'admin' && c.patient_id !== req.user.id && c.doctor_id !== req.user.id) {
      return res.status(404).json({ error: 'Not found' });
    }
    res.json(await consultationsRepo.listMessages(req.params.id));
  } catch (err) { next(err); }
});

/**
 * POST /api/consultations/:id/messages — ADDITIVE endpoint (not in the legacy
 * server): same semantics as the WS message:send frame, over REST. Gives
 * clients (e.g. a future Android update) a WS-independent send path and makes
 * concurrent-send behavior testable.
 */
router.post('/consultations/:id/messages', authenticate, async (req, res, next) => {
  try {
    const c = await consultationsRepo.findById(req.params.id);
    if (!c) return res.status(404).json({ error: 'Not found' });
    if (c.patient_id !== req.user.id && c.doctor_id !== req.user.id) {
      return res.status(404).json({ error: 'Not found' });
    }
    const { text, messageType, fileUrl, duration, fileSize, clientMsgId } = req.body || {};
    const type = messageType || 'text';
    const trimmedText = typeof text === 'string' ? text.trim() : '';
    if (!trimmedText && type !== 'voice' && type !== 'image' && type !== 'video' && type !== 'file') {
      return res.status(400).json({ error: 'Message text required' });
    }
    // Client correlation id (migration 003): same validation as the WS frame —
    // a string of 1..64 chars. Invalid shapes are IGNORED (treated as absent),
    // matching hub behavior; no new error paths for legacy clients.
    const correlationId =
      typeof clientMsgId === 'string' && clientMsgId.length > 0 && clientMsgId.length <= 64
        ? clientMsgId
        : null;
    const msg = await consultationsRepo.createMessage({
      consultation_id: req.params.id,
      sender_id: req.user.id,
      sender_name: req.user.name,
      text: trimmedText,
      message_type: type,
      file_url: fileUrl || null,
      duration: duration ?? null,
      file_size: fileSize ?? null,
      client_msg_id: correlationId,
    });
    // Read-aware suppression (owner request) — SAME contract as the WS path:
    // the durable notification is enqueued (awaited; emit never throws) BEFORE
    // any live delivery, so the recipient's read receipt can never race ahead
    // of the outbox row it must suppress. "Actively viewing" is
    // per-CONVERSATION (a live socket inside THIS consultation); generic WS
    // connectivity is NOT proof of reading and never suppresses push by
    // itself. Rows queued while the recipient views the exact conversation
    // carry a grace window — suppressed by their read receipt, dispatched
    // normally if the message remains unread (nothing is silently lost).
    const hub = req.app.locals.hub;
    const recipientId = c.patient_id === req.user.id ? c.doctor_id : c.patient_id;
    if (recipientId) {
      const viewingExact = hub
        ? hub.isUserViewingConsultation(recipientId, String(req.params.id))
        : false;
      const { MESSAGE_PUSH_GRACE_SECONDS } = require('../realtime/hub');
      await notifications.emit({
        userId: recipientId,
        eventType: 'message:new',
        idempotencyKey: `message:${Number(msg.id)}`,
        title: notifications.COPY.messageNew.title,
        body: notifications.COPY.messageNew.body,
        url: `/app/consultations/${req.params.id}`,
        push: true,
        pushDelaySeconds: viewingExact ? MESSAGE_PUSH_GRACE_SECONDS : 0,
      });
      if (hub) {
        const envelope = require('../realtime/hub').messageEnvelope(msg, { clientMsgId: correlationId || undefined });
        hub.publishToUser(req.user.id, envelope);
        hub.publishToUser(recipientId, envelope);
      }
    }
    res.status(201).json(consultationsRepo.msgToApi(msg));
  } catch (err) { next(err); }
});

// ─── Read receipts ─────────────────────────────────────────────────────────

/**
 * POST /api/consultations/:id/read — mark the OTHER participant's unread,
 * non-system messages as read (authenticated caller = reader, never the
 * payload). Atomic + idempotent in PostgreSQL; answers with the persisted
 * state and relays ONE compact `messages:read` event to the original sender
 * through the hub (authorized participant only — cross-instance via Redis
 * when configured, exactly like message:new).
 */
router.post('/consultations/:id/read', authenticate, async (req, res, next) => {
  try {
    const c = await consultationsRepo.findById(req.params.id);
    if (!c) return res.status(404).json({ error: 'Not found' });
    if (c.patient_id !== req.user.id && c.doctor_id !== req.user.id) {
      // Legacy hiding convention: participants-only resources answer 404.
      return res.status(404).json({ error: 'Not found' });
    }
    const counterpartId = c.patient_id === req.user.id ? c.doctor_id : c.patient_id;
    if (!counterpartId) {
      return res.json({ consultationId: req.params.id, readerId: req.user.id, messageIds: [], readAt: null });
    }
    const { messageIds, readAt } = await consultationsRepo.markIncomingRead({
      consultationId: req.params.id,
      readerId: req.user.id,
      counterpartId,
    });
    if (messageIds.length) {
      const hub = req.app.locals.hub;
      if (hub) {
        hub.publishToUser(counterpartId, {
          type: 'messages:read',
          consultationId: req.params.id,
          readerId: req.user.id,
          messageIds,
          readAt,
        });
      }
      // Read-aware push suppression (owner request): the reader just proved
      // they are in the conversation and received the messages — any STILL
      // QUEUED push rows for exactly these messages (grace rows from the
      // viewing path) are marked suppressed so no redundant push goes out.
      // Delivered/processing rows are untouched (already sent to the push
      // service — nothing to undo). The update is ownership-scoped: the
      // notification rows suppressed here are the READER'S OWN
      // (user_id = reader), which is exactly whose device would have buzzed.
      // AWAITED and non-fatal: suppression is part of the read's persisted
      // semantics, and the recipient's client may mark-read within moments
      // of receiving the live message — the response must never report a
      // read while a suppressible push row is still queued.
      const keys = messageIds.map((id) => `message:${Number(id)}`);
      await query(
        `UPDATE notification_outbox
            SET status = 'suppressed', last_error_code = 'read_in_conversation',
                attempts = attempts + 1, updated_at = now()
          WHERE user_id = $1 AND idempotency_key = ANY($2::text[])
            AND status IN ('queued', 'retryable')`,
        [req.user.id, keys]
      ).catch((err) => {
        console.error('[consultations] read-suppression failed:', err.code || err.constructor?.name);
      });
    }
    res.json({ consultationId: req.params.id, readerId: req.user.id, messageIds, readAt });
  } catch (err) { next(err); }
});

// ─── Private consultation attachments ───────────────────────────────────────

/** Participant-or-404 consultation guard shared by the attachment routes. */
async function loadConsultationForAttachment(req, res) {
  const c = await consultationsRepo.findById(req.params.id);
  if (!c) { res.status(404).json({ error: 'Not found' }); return null; }
  if (c.patient_id !== req.user.id && c.doctor_id !== req.user.id) {
    res.status(404).json({ error: 'Not found' });
    return null;
  }
  return c;
}

/**
 * POST /api/consultations/:id/attachments — private, consultation-scoped
 * upload for medical media. Authenticated participants only; the
 * consultation must be EN_COURS (the same permission that gates sending
 * messages). Stored PRIVATELY (Blob access:'private' / opaque dev path);
 * the client receives only an opaque API path to put in the message.
 */
router.post('/consultations/:id/attachments', authenticate, (req, res, next) => {
  const reqId = newUploadRequestId();
  createAttachmentMiddleware()(req, res, async (err) => {
    try {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({ error: `Fichye a twò gwo (maksimòm ${config.maxUploadMb}Mo)` });
        }
        if (err.code === 'LIMIT_UNEXPECTED_FILE') {
          return res.status(400).json({ error: 'Type de fichier non autorisé' });
        }
        return res.status(400).json({ error: 'Upload invalide' });
      }
      if (!req.file) return res.status(400).json({ error: 'No file provided' });

      const c = await loadConsultationForAttachment(req, res);
      if (!c) return;
      if (c.status !== 'EN_COURS') {
        return res.status(409).json({ error: 'Consultation non active' });
      }

      const attachmentId = 'att_' + uuidv4().substring(0, 12);
      const stored = await storePrivateAttachment({
        file: req.file,
        consultationId: req.params.id,
        attachmentId,
        reqId,
      });
      let row;
      try {
        row = await attachmentsRepo.create({
          id: attachmentId,
          consultation_id: req.params.id,
          uploader_id: req.user.id,
          storage: stored.storage,
          blob_pathname: stored.blobPathname,
          filename: sanitizeFilename(req.file.originalname),
          mimetype: req.file.mimetype,
          size: req.file.size,
        });
      } catch (dbErr) {
        // The bytes reached storage but the registry insert failed: remove
        // the now-UNTRACKED private file so no orphaned medical media stays
        // behind, then surface the original failure.
        await cleanupStoredAttachment({ storage: stored.storage, blobPathname: stored.blobPathname, reqId });
        logUploadDiagnostic(reqId, 'attachment_registry_failed', {
          category: dbErr && dbErr.constructor ? dbErr.constructor.name : 'unknown',
        });
        throw dbErr;
      }
      res.status(201).json({
        attachmentId: row.id,
        url: `/api/consultations/${encodeURIComponent(row.consultation_id)}/attachments/${encodeURIComponent(row.id)}`,
        filename: row.filename,
        mimetype: row.mimetype,
        size: Number(row.size),
      });
    } catch (e) {
      next(e);
    }
  });
});

/**
 * GET /api/consultations/:id/attachments/:aid/url — participant-authorized,
 * short-lived signed access. Membership is re-checked on EVERY request; the
 * answer carries only the expiring grant, never storage keys or tokens.
 */
router.get('/consultations/:id/attachments/:aid/url', authenticate, async (req, res, next) => {
  try {
    const c = await loadConsultationForAttachment(req, res);
    if (!c) return;
    const row = await attachmentsRepo.findById(req.params.aid);
    if (!row || row.consultation_id !== req.params.id) {
      return res.status(404).json({ error: 'Not found' });
    }

    if (row.storage === 'blob') {
      const { issueSignedToken, presignUrl } = require('@vercel/blob');
      const validUntil = Date.now() + SIGNED_URL_TTL_SECONDS * 1000;
      const signedToken = await issueSignedToken({
        pathname: row.blob_pathname,
        operations: ['get'],
        validUntil,
        token: config.blobReadWriteToken,
      });
      const { presignedUrl } = await presignUrl(signedToken, {
        operation: 'get',
        pathname: row.blob_pathname,
        validUntil,
        access: 'private',
      });
      return res.json({
        url: presignedUrl,
        expiresIn: SIGNED_URL_TTL_SECONDS,
        filename: row.filename,
        mimetype: row.mimetype,
        size: Number(row.size),
      });
    }

    // Local-dev storage: HMAC-signed, expiring API grant (dev parity for the
    // production signed-URL model — the static /uploads route never serves it).
    const { url } = signLocalAttachmentUrl({ consultationId: req.params.id, attachmentId: row.id });
    res.json({
      url,
      expiresIn: SIGNED_URL_TTL_SECONDS,
      filename: row.filename,
      mimetype: row.mimetype,
      size: Number(row.size),
    });
  } catch (err) { next(err); }
});

/**
 * GET /api/consultations/:id/attachments/:aid/file — streams a LOCAL-dev
 * attachment for holders of the short-lived HMAC grant. Blob-stored
 * attachments are served by the presigned Blob URL instead (this route
 * 404s for them by construction: the grant is only issued for local rows).
 */
router.get('/consultations/:id/attachments/:aid/file', async (req, res, next) => {
  try {
    const { exp, sig } = req.query;
    if (!verifyLocalAttachmentSignature({
      consultationId: req.params.id,
      attachmentId: req.params.aid,
      exp: String(exp || ''),
      sig: String(sig || ''),
    })) {
      return res.status(404).json({ error: 'Not found' });
    }
    const row = await attachmentsRepo.findById(req.params.aid);
    if (!row || row.consultation_id !== req.params.id || row.storage !== 'local') {
      return res.status(404).json({ error: 'Not found' });
    }
    const fp = localAttachmentPath(row.blob_pathname);
    await fs.promises.access(fp).catch(() => {
      throw notFound('Not found');
    });
    res.setHeader('Content-Type', row.mimetype);
    res.setHeader('Cache-Control', `private, max-age=${SIGNED_URL_TTL_SECONDS}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    fs.createReadStream(fp)
      .on('error', () => { if (!res.headersSent) res.status(404).json({ error: 'Not found' }); else res.end(); })
      .pipe(res);
  } catch (err) { next(err); }
});

// ─── Doctor actions (authorization hardened — audit H2) ─────────────────────

/**
 * PUT /api/consultations/:id/accept — atomic claim, deadline-aware (issue #25).
 * The one-hour offer window is enforced by the conditional UPDATE itself;
 * when the claim loses, the reason is diagnosed from the persisted state:
 *   * offer expired → the timeout is processed inline (reroute happens now)
 *     and the late acceptance is rejected with 410 — it can never take
 *     ownership of the consultation;
 *   * offered to someone else / waiting / no active offer → 409;
 *   * missing or terminal → 404 (legacy hiding convention).
 */
router.put('/consultations/:id/accept', authenticate, requireRole('doctor'), async (req, res, next) => {
  try {
    const accepted = await consultationsRepo.accept(req.params.id, req.user.id);
    if (accepted === 'DOCTOR_BUSY') {
      // Issue #60: the doctor-side partial unique index rejected a second
      // blocking consultation for this doctor (concurrent accept or legacy
      // data) — an honest 409, never a 500.
      return res.status(409).json({
        error: 'Ou gen deja yon konsiltasyon aktif. Fini li anvan w aksepte yon lòt.',
      });
    }
    if (!accepted) {
      const current = await consultationsRepo.findById(req.params.id);
      if (!current || current.status !== 'RECHERCHE_MEDECIN') {
        return res.status(404).json({ error: 'Not found' });
      }
      if (current.doctor_id === req.user.id && current.offer_deadline && current.offer_deadline <= new Date()) {
        // Deadline passed: process the timeout NOW so the reroute is not
        // deferred to the scheduler, then reject the late acceptance.
        const outcome = { offersExpired: 0, rerouted: 0, waiting: 0, adopted: 0, retried: 0, expired: 0, notified: 0, consultation: null, notifyNewDoctor: null };
        await lifecycle.expireOfferAndReroute(req.params.id, outcome);
        return res.status(410).json({
          error: 'Delai d\u2019acceptation depasse (1 heure). La demande a ete reorientee a un autre medecin.',
        });
      }
      if (current.doctor_id && current.doctor_id !== req.user.id) {
        return res.status(409).json({ error: 'Cette demande est actuellement offerte a un autre medecin' });
      }
      return res.status(409).json({ error: 'Cette demande n\u2019est pas disponible pour acceptation' });
    }
    const messages = await consultationsRepo.listMessages(req.params.id);
    const hasSystemMsg = messages.some((m) => m.sender_id === 'system' && m.consultation_id === req.params.id);
    if (!hasSystemMsg) {
      await consultationsRepo.createMessage({
        consultation_id: req.params.id,
        sender_id: 'system',
        sender_name: 'Systeme',
        text: `Le ${req.user.name} a accepte votre demande. La session de chat est ouverte.`,
      });
    }
    notifyConsultationUpdate(req, accepted);
    // Issue #36: patient notified of the acceptance AFTER the authoritative
    // status transition commits. Generic copy — no medical data.
    notifications.emit({
      userId: accepted.patient_id,
      eventType: 'consultation:accepted',
      idempotencyKey: `consultation:${accepted.id}:accepted`,
      ...notifications.COPY.consultationAccepted,
    });
    res.json(consultationsRepo.consToApi(accepted));
  } catch (err) { next(err); }
});

/**
 * PUT /api/consultations/:id/reject (issue #25 semantics):
 *   * the patient-chosen doctor rejecting ends the request as REFUSE
 *     (historical behavior — patient notified);
 *   * a routed-offer rejection behaves like a timeout: immediate reroute.
 */
router.put('/consultations/:id/reject', authenticate, requireRole('doctor'), async (req, res, next) => {
  try {
    const result = await lifecycle.rejectConsultation(req.params.id, req.user.id);
    if (!result) return res.status(404).json({ error: 'Not found' });
    notifyConsultationUpdate(req, result.consultation);
    const hub = req.app.locals.hub;
    if (hub && result.nextDoctor) {
      hub.publishToUser(result.nextDoctor.id, {
        type: 'consultation:new',
        id: result.consultation.id,
        patientName: result.consultation.patient_name,
        description: result.consultation.description,
        specialtyNeeded: result.consultation.specialty_needed,
        urgencyLevel: result.consultation.urgency_level,
      });
    }
    // Issue #36: the PATIENT is notified only for the definitive REFUSE
    // outcome — a reroute continues silently and the waiting/accepted event
    // carries the news instead (no contradictory spam).
    if (result.refused && result.consultation.patient_id) {
      notifications.emit({
        userId: result.consultation.patient_id,
        eventType: 'consultation:rejected',
        idempotencyKey: `consultation:${result.consultation.id}:rejected`,
        ...notifications.COPY.consultationRejected,
      });
    }
    if (result.nextDoctor) {
      notifications.emit({
        userId: result.nextDoctor.id,
        eventType: 'consultation:offer',
        idempotencyKey: `consultation:${result.consultation.id}:offer:${result.nextDoctor.id}`,
        ...notifications.COPY.consultationOffer,
      });
    }
    res.json(consultationsRepo.consToApi(result.consultation));
  } catch (err) { next(err); }
});

/**
 * PUT /api/consultations/:id/prescription (issue #82 — structured, immutable
 * prescription documents; backwards compatible with the legacy free-text API).
 *
 * Two accepted bodies, exactly one issuance per consultation:
 *  - LEGACY (older Android clients): { prescription: "free text" } — stored
 *    verbatim as both the document's general instructions and the plain-text
 *    projection, so historical clients keep seeing what the doctor typed;
 *  - STRUCTURED (web composer): { items: [{name, strength?, form?, dose?,
 *    route?, frequency?, duration?, quantity?, refills?, instructions?}],
 *    general_instructions? } — item fields are ALLOWLIST-filtered; no price
 *    or financial key can ever be persisted (issue #82).
 *
 * Server-side enforcement (never client-supplied identity):
 *  - only the ASSIGNED doctor may issue (others get the historical 404);
 *  - only while the consultation is EN_COURS; a consultation can be completed
 *    once, so a second submit answers 409 PRESCRIPTION_ALREADY_ISSUED when a
 *    document already exists (row-locked, atomic with the completion).
 */
router.put('/consultations/:id/prescription', authenticate, requireRole('doctor'), async (req, res, next) => {
  try {
    const body = req.body || {};
    const legacyText = typeof body.prescription === 'string' ? body.prescription.trim() : '';
    const structuredProvided = Object.prototype.hasOwnProperty.call(body, 'items');
    const generalInstructions = typeof body.general_instructions === 'string'
      ? body.general_instructions.trim()
      : '';

    if (!legacyText && !structuredProvided) {
      return res.status(400).json({ error: 'L’ordonnance est requise : ajoutez au moins un médicament ou du texte libre.' });
    }
    if (legacyText && structuredProvided) {
      return res.status(400).json({ error: 'Envoyez soit le texte libre, soit la liste structurée, mais pas les deux.' });
    }
    if (legacyText && legacyText.length > prescriptionsRepo.LIMITS.legacyText) {
      return res.status(400).json({ error: `Le texte de l’ordonnance ne peut pas dépasser ${prescriptionsRepo.LIMITS.legacyText} caractères.` });
    }
    if (generalInstructions.length > prescriptionsRepo.LIMITS.generalInstructions) {
      return res.status(400).json({ error: `Les instructions générales ne peuvent pas dépasser ${prescriptionsRepo.LIMITS.generalInstructions} caractères.` });
    }

    let items = [];
    if (structuredProvided) {
      const sanitized = prescriptionsRepo.sanitizeItems(body.items);
      if (!sanitized.ok) return res.status(400).json({ error: sanitized.error });
      items = sanitized.items;
    }

    const result = await prescriptionsRepo.issuePrescription({
      consultationId: req.params.id,
      doctor: req.user,
      items,
      generalInstructions,
      legacyText,
    });

    if (result.outcome === 'NOT_FOUND') return res.status(404).json({ error: 'Not found' });
    // Legacy-compatible codes: a non-assigned doctor and a non-active
    // consultation keep the historical 404 (the old repo-level guard answered
    // 404 for every non-issuable state — Android clients may branch on it).
    // Only the genuinely-new duplicate-issuance case gets the typed 409.
    if (result.outcome === 'FORBIDDEN') return res.status(404).json({ error: 'Not found' });
    if (result.outcome === 'NOT_ACTIVE') return res.status(404).json({ error: 'Not found' });
    if (result.outcome === 'ALREADY_ISSUED') {
      return res.status(409).json({
        error: 'Une ordonnance a déjà été établie pour cette consultation.',
        code: 'PRESCRIPTION_ALREADY_ISSUED',
        reference: result.document.reference,
      });
    }

    const c = result.consultation;
    await consultationsRepo.createMessage({
      consultation_id: req.params.id,
      sender_id: 'system',
      sender_name: 'Systeme',
      text: `Ordonnance redigee par ${req.user.name}. Consultation clôturée.`,
    });
    // Issue #24: a completed consultation with a verified payment becomes
    // an available earning exactly once (idempotent materialization).
    await walletRepo.materializeEarnings().catch((err) => {
      console.error('[wallet] earning materialization failed:', err.code || err.message);
    });
    notifyConsultationUpdate(req, c);
    // Issue #36: completion notifications AFTER the authoritative transition.
    // Wallet availability is a separate event emitted by materializeEarnings
    // exactly when the earnings become AVAILABLE.
    if (c.patient_id) {
      notifications.emit({
        userId: c.patient_id,
        eventType: 'consultation:completed',
        idempotencyKey: `consultation:${c.id}:completed`,
        ...notifications.COPY.consultationCompleted,
      });
    }
    res.json(consultationsRepo.consToApi(c));
  } catch (err) { next(err); }
});

/**
 * GET /api/consultations/:id/prescription (issue #82) — the active structured
 * prescription document, enriched with server-derived doctor/patient identity.
 *
 * Access: the patient of the consultation, the issuing doctor, or an admin
 * (existing authorization convention — identity comes from the authenticated
 * user and the consultation row, never from client input). A user with no
 * relation to the consultation gets 404 (no existence leak). Consultations
 * without an issued document answer 404 — historical free-text prescriptions
 * remain readable through the legacy consultations.prescription field.
 *
 * The payload contains no diagnosis/notes and no price fields by construction
 * (see the repository allowlist).
 */
router.get('/consultations/:id/prescription', authenticate, async (req, res, next) => {
  try {
    const c = await consultationsRepo.findById(req.params.id);
    if (!c) return res.status(404).json({ error: 'Not found' });
    const isParticipant = c.patient_id === req.user.id || c.doctor_id === req.user.id;
    if (!isParticipant && req.user.role !== 'admin') {
      return res.status(404).json({ error: 'Not found' });
    }
    const document = await prescriptionsRepo.getActiveForConsultation(req.params.id);
    if (!document) return res.status(404).json({ error: 'Not found' });
    res.json(document);
  } catch (err) { next(err); }
});

// ─── Consultation notes (RECONSTRUCTED endpoint — audit §3.2) ────────────────

router.get('/consultations/:id/notes', authenticate, async (req, res, next) => {
  try {
    const c = await consultationsRepo.findById(req.params.id);
    if (!c) return res.json(null);
    if (req.user.role !== 'admin' && c.patient_id !== req.user.id && c.doctor_id !== req.user.id) {
      return res.json(null);
    }
    const note = await notesRepo.findNote(req.params.id);
    res.json(note ? notesRepo.noteToApi(note) : null);
  } catch (err) { next(err); }
});

router.put('/consultations/:id/notes', authenticate, requireRole('doctor'), async (req, res, next) => {
  try {
    const c = await consultationsRepo.findById(req.params.id);
    if (!c) return res.status(404).json({ error: 'Not found' });
    if (c.doctor_id !== req.user.id) {
      return res.status(403).json({ error: 'Seul le medecin de cette consultation peut rediger les notes' });
    }
    if (!c.patient_id) return res.status(409).json({ error: 'Consultation sans patient associe' });

    const { diagnosis, symptoms, notes, prescriptions, followUp, flagAllergy } = req.body || {};
    const normalizedPrescriptions = Array.isArray(prescriptions)
      ? prescriptions.map((p) => ({
          medication: String(p?.medication || ''),
          dosage: String(p?.dosage || ''),
          duration: String(p?.duration || ''),
        }))
      : [];

    const row = await notesRepo.upsertNote({
      consultation_id: req.params.id,
      patient_id: c.patient_id,
      doctor_id: req.user.id,
      doctor_name: req.user.name,
      diagnosis: diagnosis || '',
      symptoms: symptoms || '',
      notes: notes || '',
      prescriptions: normalizedPrescriptions,
      follow_up: followUp || '',
      flag_allergy: Boolean(flagAllergy),
    });

    // Documented production behavior: notes auto-update the patient dossier.
    await notesRepo.autoUpdateFromNote(c, notesRepo.noteToApi(row));

    res.json(notesRepo.noteToApi(row));
  } catch (err) { next(err); }
});

module.exports = router;
