/**
 * Agent payment requests repository (migrations 017 + 018).
 *
 * Two payment methods share this table:
 *  - member_device (017): the request is raised by the AGENT during a live
 *    assistance session ("Submit Payment"), surfaced on the MEMBER's device
 *    as a payment popup, and confirmed by the member entering their phone
 *    number + 4-digit PIN (simulated MonCash — no provider API yet).
 *  - manual_external (018, issue #151 Phase 1): the agent initiates the
 *    MonCash transaction OFFLINE from an approved device, records the
 *    transaction/reference ID here, and a SUPERVISOR other than the
 *    recording agent independently verifies it before the booking can be
 *    finalized. No PIN/OTP/credential field exists anywhere in this model.
 *
 * Lifecycle: member_device  pending → paid / failed / expired / cancelled
 *            manual_external pending_external → pending_verification →
 *                            verified → paid; needs_review / cancelled /
 *                            expired are reachable from the pending states.
 *
 * Referees:
 *  - uq_agent_payment_pending (patient_id WHERE money-in-flight statuses) —
 *    at most one active request per member across BOTH methods; the device
 *    popup and the manual workflow are unambiguous.
 *  - order_id UNIQUE — exactly one payments row per request.
 *  - consultation_id UNIQUE — a request buys exactly one consultation.
 *  - uq_agent_payment_transaction_ref — the same MonCash reference can never
 *    be recorded on two requests.
 */
'use strict';

const { query } = require('../db');

function toApi(row) {
  if (!row) return null;
  return {
    id: row.id,
    sessionId: row.session_id,
    patientId: row.patient_id,
    doctorId: row.doctor_id,
    specialty: row.specialty,
    amount: row.amount,
    currency: row.currency,
    orderId: row.order_id,
    status: row.status,
    paymentMethod: row.payment_method || 'member_device',
    transactionRef: row.transaction_ref || null,
    transactionRefEnteredAt: row.transaction_ref_entered_at || null,
    externalInitiatedAt: row.external_initiated_at || null,
    verifiedAt: row.verified_at || null,
    verificationMethod: row.verification_method || null,
    reviewReason: row.review_reason || null,
    createdBy: row.created_by,
    consultationId: row.consultation_id,
    paidPhone: row.paid_phone,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    paidAt: row.paid_at,
    expiresAt: row.expires_at,
  };
}

async function create({ id, sessionId, patientId, doctorId, specialty, amount, orderId, createdBy, expiresAt, paymentMethod = 'member_device' }) {
  // The starting status follows the method: the popup flow is 'pending'
  // (member's device); the manual external flow starts 'pending_external'
  // (the agent initiates MonCash offline after Medika showed the quote).
  const status = paymentMethod === 'manual_external' ? 'pending_external' : 'pending';
  const { rows } = await query(
    `INSERT INTO agent_payment_requests
       (id, session_id, patient_id, doctor_id, specialty, amount, order_id, created_by, expires_at,
        payment_method, status, external_initiated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (order_id) DO NOTHING
     RETURNING *`,
    [id, sessionId, patientId, doctorId, specialty, amount, orderId, createdBy,
     expiresAt, paymentMethod, status, paymentMethod === 'manual_external' ? new Date() : null],
  );
  return rows[0] || null; // null → order_id collision (never expected; uuid-based)
}

async function byId(id) {
  const { rows } = await query(`SELECT * FROM agent_payment_requests WHERE id = $1`, [id]);
  return rows[0] || null;
}

/** The member's open popup: pending (and still inside its TTL). */
async function pendingForPatient(patientId) {
  const { rows } = await query(
    `SELECT * FROM agent_payment_requests
      WHERE patient_id = $1 AND status = 'pending' AND expires_at > now()
      ORDER BY created_at DESC LIMIT 1`,
    [patientId],
  );
  return rows[0] || null;
}

/**
 * Latest request relevant to the member: the pending popup, a recently PAID
 * one (bounded window) so a refresh mid-success still shows the confirmation,
 * or the manual-external states (issue #151 §11) — scoped to a LIVE session.
 * A manual-external request whose session has ended (completed, cancelled,
 * expired, failed) is history, not a popup: without this scoping a stale row
 * (e.g. a pre-auto-confirm pending_verification left over from an earlier
 * demo) would re-open the member's MonCash card on EVERY refresh, forever,
 * and would also block new payment requests. The member_device 'pending'
 * state keeps its TTL-based self-cleaning and stays unscoped.
 */
const LIVE_SESSION_STATUSES = `('waiting','offered','active','wrap_up')`;

async function latestRelevantForPatient(patientId, paidWindowSeconds = 900) {
  const { rows } = await query(
    `SELECT r.* FROM agent_payment_requests r
       LEFT JOIN agent_sessions s ON s.id = r.session_id
      WHERE r.patient_id = $1
        AND ( r.status = 'pending'
           OR (r.status = 'paid' AND r.paid_at > now() - ($2 || ' seconds')::interval)
           OR (r.status IN ('pending_external','pending_verification','verified','needs_review')
               AND s.status IN ${LIVE_SESSION_STATUSES}) )
      ORDER BY r.created_at DESC LIMIT 1`,
    [patientId, String(paidWindowSeconds)],
  );
  return rows[0] || null;
}

async function latestForSession(sessionId) {
  const { rows } = await query(
    `SELECT * FROM agent_payment_requests
      WHERE session_id = $1
      ORDER BY created_at DESC LIMIT 1`,
    [sessionId],
  );
  return rows[0] || null;
}

async function pendingForSession(sessionId) {
  const { rows } = await query(
    `SELECT * FROM agent_payment_requests
      WHERE session_id = $1 AND status = 'pending' AND expires_at > now()
      ORDER BY created_at DESC LIMIT 1`,
    [sessionId],
  );
  return rows[0] || null;
}

async function markStatus(id, status) {
  const { rows } = await query(
    `UPDATE agent_payment_requests SET status = $2, updated_at = now()
      WHERE id = $1 RETURNING *`,
    [id, status],
  );
  return rows[0] || null;
}

/** Paid — exactly once per consultation (consultation_id UNIQUE referee). */
async function markPaid(id, { consultationId, paidPhone }) {
  const { rows } = await query(
    `UPDATE agent_payment_requests
        SET status = 'paid', consultation_id = $2, paid_phone = $3,
            paid_at = now(), updated_at = now()
      WHERE id = $1 AND status = 'pending'
      RETURNING *`,
    [id, consultationId, paidPhone],
  );
  return rows[0] || null;
}

/**
 * Lazy expiry sweep — ONLY member_device (popup) requests expire on TTL.
 * Manual external requests (issue #151) have no owner-approved hold
 * duration yet (decision #5): NULL expires_at is never expired, so a
 * legitimate pending MonCash authorization can never be auto-cancelled.
 */
async function expireDue(now = new Date()) {
  const { rows } = await query(
    `UPDATE agent_payment_requests SET status = 'expired', updated_at = now()
      WHERE status = 'pending' AND payment_method = 'member_device'
        AND expires_at IS NOT NULL AND expires_at <= $1
      RETURNING id`,
    [now],
  );
  return rows.map((r) => r.id);
}

// ─── Manual external MonCash (migration 018, issue #151 Phase 1) ────────────

/**
 * The member's active request across BOTH methods (money-in-flight states) —
 * manual-external states scoped to a LIVE session (see
 * latestRelevantForPatient): a stale request on an ended session must never
 * block a NEW payment request in the member's next session.
 */
async function activeForPatient(patientId) {
  const { rows } = await query(
    `SELECT r.* FROM agent_payment_requests r
       LEFT JOIN agent_sessions s ON s.id = r.session_id
      WHERE r.patient_id = $1
        AND ( r.status = 'pending'
           OR (r.status IN ('pending_external','pending_verification','verified','needs_review')
               AND s.status IN ${LIVE_SESSION_STATUSES}) )
      ORDER BY r.created_at DESC LIMIT 1`,
    [patientId],
  );
  return rows[0] || null;
}

/**
 * Record the MonCash transaction/reference ID the agent collected after
 * checking the approved receiving account. Conditional on pending_external —
 * the referee against double submits and state races. Duplicate references
 * are rejected by uq_agent_payment_transaction_ref (23505 → the route layer
 * parks the request in needs_review).
 */
async function recordTransactionRef(id, { transactionRef, paidPhone = null, enteredBy }) {
  const { rows } = await query(
    `UPDATE agent_payment_requests
        SET status = 'pending_verification', transaction_ref = $2,
            paid_phone = COALESCE($3, paid_phone),
            transaction_ref_entered_at = now(), transaction_ref_entered_by = $4,
            updated_at = now()
      WHERE id = $1 AND status = 'pending_external'
      RETURNING *`,
    [id, transactionRef, paidPhone, enteredBy],
  );
  return rows[0] || null;
}

/**
 * AUTO-CONFIRM path (migration 020): record the MonCash reference AND trust
 * it in the same transaction — pending_external → verified, one UPDATE, one
 * human. verified_by = the recording agent, verification_method 'agent_auto'
 * (the four-eyes CHECK explicitly allows self-verification only for this
 * method). Everything else about the payment rails is unchanged: duplicate
 * references still collide (23505 → needs_review), the finalize step stays
 * explicit and replayable.
 */
async function recordTransactionRefVerified(id, { transactionRef, paidPhone = null, enteredBy }) {
  const { rows } = await query(
    `UPDATE agent_payment_requests
        SET status = 'verified', transaction_ref = $2,
            paid_phone = COALESCE($3, paid_phone),
            transaction_ref_entered_at = now(), transaction_ref_entered_by = $4,
            verified_at = now(), verified_by = $4, verification_method = 'agent_auto',
            review_reason = NULL, updated_at = now()
      WHERE id = $1 AND status = 'pending_external'
      RETURNING *`,
    [id, transactionRef, paidPhone, enteredBy],
  );
  return rows[0] || null;
}

/** Park a request for supervisor reconciliation (duplicate ref, mismatch). */
async function markNeedsReview(id, reason) {
  const { rows } = await query(
    `UPDATE agent_payment_requests
        SET status = 'needs_review', review_reason = $2, updated_at = now()
      WHERE id = $1 AND status IN ('pending_external','pending_verification','verified')
      RETURNING *`,
    [id, reason],
  );
  return rows[0] || null;
}

/**
 * Independent verification PASSED (supervisor, four-eyes enforced by the
 * agent_payment_requests_four_eyes_check constraint). Payment is now trusted
 * server-side; the booking is NOT finalized yet — finalize is separate.
 */
async function markVerifiedManual(id, { verifiedBy, verificationMethod }) {
  const { rows } = await query(
    `UPDATE agent_payment_requests
        SET status = 'verified', verified_at = now(), verified_by = $2,
            verification_method = $3, review_reason = NULL, updated_at = now()
      WHERE id = $1 AND status = 'pending_verification'
      RETURNING *`,
    [id, verifiedBy, verificationMethod],
  );
  return rows[0] || null;
}

/** Finalize: the verified payment bought its consultation (idempotent referee). */
async function markPaidManual(id, { consultationId }) {
  const { rows } = await query(
    `UPDATE agent_payment_requests
        SET status = 'paid', consultation_id = $2, paid_at = now(), updated_at = now()
      WHERE id = $1 AND status = 'verified'
      RETURNING *`,
    [id, consultationId],
  );
  return rows[0] || null;
}

/**
 * Supervisor review worklist: requests parked for reconciliation
 * (needs_review) and requests awaiting independent verification
 * (pending_verification), oldest first, with the minimum context needed.
 */
async function listForReview(statuses, limit = 50) {
  const { rows } = await query(
    `SELECT r.*, s.status AS session_status, s.agent_id AS session_agent_id,
            agent.name AS agent_name, patient.name AS patient_name,
            patient.username AS patient_username
       FROM agent_payment_requests r
       JOIN agent_sessions s ON s.id = r.session_id
       JOIN users patient ON patient.id = r.patient_id
       LEFT JOIN users agent ON agent.id = s.agent_id
      WHERE r.status = ANY($1::text[])
      ORDER BY r.updated_at ASC
      LIMIT $2`,
    [statuses, limit],
  );
  return rows;
}

function listNeedsReview(limit = 50) {
  return listForReview(['needs_review'], limit);
}

/** Cancel from any non-final manual state (supervisor reconciliation path). */
async function cancelManual(id) {
  const { rows } = await query(
    `UPDATE agent_payment_requests SET status = 'cancelled', updated_at = now()
      WHERE id = $1 AND status IN ('pending_external','pending_verification','needs_review')
      RETURNING *`,
    [id],
  );
  return rows[0] || null;
}

/**
 * Session completion sweep (migration 021): an UNFINALIZED manual payment on
 * an ended session is dead — cancel it so it can never block the member's
 * next request (the money-in-flight DB guard is scoped to the popup state
 * since 021; this is the lifecycle-level counterpart). Verified rows are
 * deliberately untouched: that money is already trusted.
 */
async function cancelInFlightForSession(sessionId) {
  const { rows } = await query(
    `UPDATE agent_payment_requests
        SET status = 'cancelled', review_reason = 'session_ended', updated_at = now()
      WHERE session_id = $1 AND payment_method = 'manual_external'
        AND status IN ('pending_external','pending_verification')
      RETURNING id`,
    [sessionId],
  );
  return rows.map((r) => r.id);
}

module.exports = {
  toApi, create, byId, pendingForPatient, latestRelevantForPatient,
  latestForSession, pendingForSession, markStatus, markPaid, expireDue,
  activeForPatient, recordTransactionRef, recordTransactionRefVerified,
  markNeedsReview, markVerifiedManual,
  markPaidManual, listForReview, listNeedsReview, cancelManual,
  cancelInFlightForSession,
};
