/**
 * Agent operations lifecycle — the authoritative state machine for the human
 * consultation-assistance contact center (brief #5-#9, #15, #16).
 *
 * Every transition lives here. Routes call these functions; nothing else
 * writes agent-ops rows. Atomicity comes from conditional UPDATEs guarded by
 * the partial unique indexes in migration 015:
 *   - uq_agent_session_live     → one live session per patient (idempotent entry)
 *   - uq_agent_assignment_open  → one open offer per session / per agent
 *   - uq_agent_shift_active     → one active shift per agent
 *   - uq_agent_callback_open    → one open callback per patient
 *
 * The backend is the referee: the frontend never decides that an assignment
 * succeeded because an agent clicked Accept (brief #7 "assignment safety").
 */
'use strict';

const { v4: uuidv4 } = require('uuid');
const { config } = require('./config');
const ops = require('./repos/agent-ops');
const notifications = require('./notifications/emit');
const { conflict } = require('./errors');

const ID = (prefix) => `${prefix}_${uuidv4().substring(0, 12)}`;

/** Availability transition table (brief #5). Invalid → 'invalid_transition'.
 *  BUSY is deliberately NOT manually reachable — it is set exclusively by
 *  the authoritative accept path (a real accepted session), so an agent can
 *  never lie to the routing engine about their state. */
const PRESENCE_TRANSITIONS = {
  offline: ['available', 'technical_issue'],
  available: ['on_break', 'offline', 'technical_issue'],
  busy: ['wrapping_up', 'available'],
  on_break: ['available', 'offline'],
  wrapping_up: ['available', 'offline', 'on_break'],
  technical_issue: ['available', 'offline'],
};

function canTransition(from, to) {
  if (from === to) return false;
  return (PRESENCE_TRANSITIONS[from] || []).includes(to);
}

// ─── Routing engine (FIFO + targeted offers) ────────────────────────────────

/**
 * Offer the session to the best eligible agent. Eligibility (brief #7):
 * presence AVAILABLE + fresh heartbeat + active shift + no active session.
 * Agents who already have an open offer are excluded by the partial unique
 * index; the caller surfaces the honest WAITING state when nobody qualifies.
 */
async function routeSession(sessionId, { hub = null, actorId = null } = {}) {
  const session = await ops.sessionById(sessionId);
  if (!session || !['waiting', 'offered'].includes(session.status)) return { routed: false, reason: 'not_routable' };

  const candidates = await ops.listRoutableAgents(config.agentPresenceStaleSeconds);
  if (!candidates.length) {
    // Honest state: nobody is available. The patient sees the real waiting
    // status and the callback option — never a fabricated ETA.
    if (session.status !== 'waiting') await ops.updateSession(sessionId, { status: 'waiting' });
    if (hub) {
      hub.publishToUser(session.patient_id, { type: 'assist:waiting', sessionId });
    }
    return { routed: false, reason: 'no_agents_available' };
  }

  // Prefer agents not already offered this session (attempt history), then
  // least-recently-active presence for fairness. An agent who DECLINED must
  // not be re-offered the same session — before this guard a lone agent's
  // "Refize" was followed by an instant re-offer of the SAME request to
  // them, making the request impossible to refuse. (EXPIRED-only agents are
  // still re-offered: they never answered, and the lazy sweep's self-heal
  // depends on that re-route.)
  const stats = await ops.assignmentStatsForSession(sessionId);
  const declinedAgentIds = await ops.declinedAssignmentAgentIds(sessionId);
  const fresh = candidates.filter((c) => !declinedAgentIds.includes(c.agent_id));

  // Every eligible agent already DECLINED → do NOT loop back to agent #1.
  // Park the session in WAITING (the sweep re-offers only when a NEW agent
  // comes online) and let the waiting TTL retire it honestly if nobody ever
  // does.
  if (!fresh.length) {
    if (session.status !== 'waiting') await ops.updateSession(sessionId, { status: 'waiting' });
    return { routed: false, reason: 'all_agents_refused' };
  }

  const expiresAt = new Date(Date.now() + config.agentOfferWindowSeconds * 1000);
  let assignment;
  try {
    assignment = await ops.createAssignment({
      id: ID('aoff'), sessionId, agentId: fresh[0].agent_id, expiresAt,
    });
  } catch (err) {
    // Assignment contention (the agent picked up another session/request
    // between the eligibility read and the INSERT — brief #22): fail into the
    // honest WAITING state; the next sweep re-routes. Never a 500.
    if (ops.pg(err)) {
      if (session.status !== 'waiting') await ops.updateSession(sessionId, { status: 'waiting' });
      return { routed: false, reason: 'assignment_contention' };
    }
    throw err;
  }

  await ops.updateSession(sessionId, {
    status: 'offered',
    route_attempts: (stats ? stats.total : 0) + 1,
  });

  ops.recordEvent({
    sessionId, eventType: 'assignment_created', actorId,
    metadata: { assignment_id: assignment.id, agent_id: assignment.agent_id, expires_at: expiresAt.toISOString() },
  }).catch(() => {});

  if (hub) {
    hub.publishToUser(assignment.agent_id, {
      type: 'agent:offer',
      assignmentId: assignment.id,
      sessionId,
      specialty: session.specialty,
      language: session.language,
      offeredAt: assignment.offered_at,
      expiresAt: expiresAt.toISOString(),
    });
    hub.publishToUser(session.patient_id, { type: 'assist:queued', sessionId, status: 'offered' });
  }

  notifications.emit({
    userId: assignment.agent_id,
    eventType: 'agent:assignment',
    idempotencyKey: `agent_assignment:${assignment.id}`,
    ...notifications.COPY.agentAssignment,
    url: `/app/agent`,
  }).catch(() => {});

  return { routed: true, assignment };
}

/** Patient entry (brief #6): idempotent, server-checked, honest statuses.
 *  preferredDoctorId (issue #156) is a patient-expressed PREFERENCE from the
 *  doctor directory — recorded on the session for the agent to revalidate;
 *  it is never a booking and never a doctor commitment. */
async function requestAssistance({ patientId, language = 'ht', preferredDoctorId = null, hub = null }) {
  let existing = await ops.liveSessionForPatient(patientId);
  if (existing && existing.status === 'wrap_up') {
    // Direct-call fix: a WRAP_UP session is FINISHED from the patient's
    // perspective — the agent's paperwork may still be pending, but a new
    // request must start a FRESH call, never resurrect the ended one (which
    // made "Start a consultation" land on an already-ended call).
    // completeSession services the queue entry, frees the agent, and records
    // the honest audit trail; the ended session stays in history.
    try {
      await completeSession({
        sessionId: existing.id,
        agentId: existing.agent_id || patientId,
        outcome: 'patient_disconnected',
        hub,
      });
    } catch (err) {
      if (err.code !== 'invalid_state') throw err;
      // A concurrent request already completed it — fall through and create.
    }
    existing = await ops.liveSessionForPatient(patientId);
  }
  if (existing) {
    // A repeat tap may carry a (new) doctor preference — update it honestly;
    // the request itself stays the same persistent session.
    if (preferredDoctorId && preferredDoctorId !== existing.requested_doctor_id) {
      const updated = await ops.updateSession(existing.id, { requested_doctor_id: preferredDoctorId });
      await ops.recordEvent({ sessionId: existing.id, eventType: 'doctor_preference_recorded', actorId: patientId, metadata: { requestedDoctorId: preferredDoctorId } });
      return { session: updated, existing: true, position: await ops.queuePosition(existing.id) };
    }
    const position = await ops.queuePosition(existing.id);
    return { session: existing, existing: true, position };
  }
  const session = await ops.createSession({ id: ID('asess'), patientId, language, source: 'in_app', requestedDoctorId: preferredDoctorId || null });
  if (preferredDoctorId) {
    await ops.recordEvent({ sessionId: session.id, eventType: 'doctor_preference_recorded', actorId: patientId, metadata: { requestedDoctorId: preferredDoctorId } });
  }
  await ops.enqueue({ id: ID('aqueue'), sessionId: session.id });
  await ops.recordEvent({ sessionId: session.id, eventType: 'requested', actorId: patientId, metadata: { source: 'in_app' } });
  await ops.recordEvent({ sessionId: session.id, eventType: 'entered_queue', actorId: patientId, metadata: {} });
  if (hub) hub.publishToUser(patientId, { type: 'assist:queued', sessionId: session.id, status: 'waiting' });
  const routed = await routeSession(session.id, { hub, actorId: patientId });
  const position = await ops.queuePosition(session.id);
  return { session: await ops.sessionById(session.id), existing: false, position, routed };
}

/** ATOMIC accept (brief #7): exactly one agent wins each offer. */
async function acceptOffer({ assignmentId, agentId, hub = null }) {
  const accepted = await ops.acceptAssignment(assignmentId, agentId);
  if (!accepted) {
    const current = await ops.sessionById((await offerSessionId(assignmentId)) || '');
    return { ok: false, reason: current && current.agent_id === agentId ? 'already_active' : 'offer_gone' };
  }
  const sessionId = accepted.session_id;
  const now = new Date();
  const session = await ops.updateSession(sessionId, {
    status: 'active', agent_id: agentId, started_at: now,
  });
  const entry = await ops.queueEntryFor(sessionId);
  if (entry && entry.status === 'waiting') {
    await require('./db').query(
      `UPDATE agent_queue_entries SET status = 'assigned', assigned_at = now() WHERE id = $1 AND status = 'waiting'`,
      [entry.id],
    );
  }
  await ops.upsertPresence(agentId, 'busy');
  await ops.recordEvent({ sessionId, eventType: 'agent_accepted', actorId: agentId, metadata: { assignment_id: assignmentId } });

  if (hub) {
    hub.publishToUser(session.patient_id, { type: 'assist:connected', sessionId, agentId });
    hub.publishToUser(agentId, { type: 'agent:session-active', sessionId });
  }
  const { emit, COPY } = notifications;
  emit({
    userId: session.patient_id,
    eventType: 'assist:connected',
    idempotencyKey: `assist_connected:${sessionId}`,
    ...COPY.patientConnected,
  }).catch(() => {});

  return { ok: true, session };
}

async function offerSessionId(assignmentId) {
  const { rows } = await require('./db').query(
    `SELECT session_id, agent_id FROM agent_assignments WHERE id = $1`, [assignmentId],
  );
  return rows[0] ? rows[0].session_id : null;
}

async function declineOffer({ assignmentId, agentId, hub = null }) {
  const declined = await ops.declineAssignment(assignmentId, agentId);
  if (!declined) return { ok: false, reason: 'offer_gone' };
  const sessionId = declined.session_id;
  await ops.updateSession(sessionId, { status: 'waiting' });
  await ops.recordEvent({ sessionId, eventType: 'agent_declined', actorId: agentId, metadata: { assignment_id: assignmentId } });
  const routed = await routeSession(sessionId, { hub, actorId: agentId });
  return { ok: true, routed };
}

/** Cron sweep (brief #7 assignment timeout): expire, re-route, record. Also
 *  picks up WAITING sessions that hold no open offer — the "agent came online
 *  after the request parked" case — so correctness never depends on the
 *  patient re-clicking. */
async function processExpiredOffers({ hub = null } = {}) {
  const expired = await expireStaleOffers();
  const rerouted = await sweepWaiting({ hub });
  return { expired: expired.length, rerouted };
}

/** Flip offers whose window passed from 'offered' to 'expired' (guarded UPDATE
 *  — safe under concurrent sweeps). Without this, a stale 'offered' row keeps
 *  the partial unique index busy: every re-route fails with
 *  assignment_contention and the patient's session parks FOREVER. The cron
 *  path used to be the only place this ran — an unconfigured cron parked
 *  sessions even with agents online. */
async function expireStaleOffers() {
  const expired = await ops.expiredOffers();
  for (const offer of expired) {
    const flipped = await ops.expireAssignment(offer.id);
    if (!flipped) continue; // a concurrent sweep already expired it
    await ops.recordEvent({ sessionId: offer.session_id, eventType: 'assignment_expired', actorId: null, metadata: { agent_id: offer.agent_id } });
  }
  return expired;
}

/**
 * Lazy sweep — the cron-independent self-healing path, called on every agent
 * dashboard/queue read (15s polling). Three jobs:
 *  1. expire stale offers (the same work processExpiredOffers does on cron) so
 *     no expired offer holds the partial unique index;
 *  2. un-park sessions still marked 'offered' whose offer just expired — back
 *     to WAITING so they re-enter the queue;
 *  3. re-route WAITING sessions with no open offer — the "agent came online
 *     after the request parked" case. Correctness never depends on cron or on
 *     the patient re-clicking.
 */
async function sweepWaiting({ hub = null } = {}) {
  let rerouted = 0;
  await retireStaleWaiting({ hub });
  await expireStaleOffers();
  const sessions = await ops.waitingSessions();
  for (const s of sessions) {
    // After the flip above, any remaining 'offered' assignment is genuinely
    // live (expires_at > now) — leave those sessions alone.
    const open = await ops.openOfferFor(s.id);
    if (open) continue;
    if (s.status === 'offered') {
      await ops.updateSession(s.id, { status: 'waiting' });
      s.status = 'waiting';
    }
    if (s.status !== 'waiting') continue;
    const result = await routeSession(s.id, { hub });
    if (result.routed) rerouted += 1;
  }
  return rerouted;
}

/**
 * Waiting-TTL retirement (ghost-request fix): a session that has sat WAITING
 * longer than config.assistWaitingTtlSeconds is ended honestly — outcome
 * 'unresolved', queue entry flipped out of 'waiting', patient notified.
 * Before this, a request whose patient left (or that every agent refused)
 * stayed in the queue FOREVER: queueWaiting counted it and the agent poll
 * kept seeing it, and with no eligible agent left the request could never
 * be refused nor served. Runs inside the agent's own sweep — no cron needed.
 */
async function retireStaleWaiting({ hub = null } = {}) {
  const ttlMs = config.assistWaitingTtlSeconds * 1000;
  const cutoff = new Date(Date.now() - ttlMs);
  const { rows } = await require('./db').query(
    `SELECT id, patient_id FROM agent_sessions
      WHERE status = 'waiting' AND created_at < $1
        AND NOT EXISTS (SELECT 1 FROM agent_assignments a
                         WHERE a.session_id = agent_sessions.id AND a.status = 'offered')
      ORDER BY created_at ASC`,
    [cutoff],
  );
  for (const s of rows) {
    // Conditional UPDATE: a concurrent accept/offer flips the row first and
    // we simply skip it — never retire a session that just went live.
    const updated = await require('./db').query(
      `UPDATE agent_sessions
          SET status = 'completed', outcome = 'unresolved', ended_at = now(), updated_at = now()
        WHERE id = $1 AND status = 'waiting' RETURNING *`,
      [s.id],
    );
    if (!updated.rows.length) continue;
    const entry = await ops.queueEntryFor(s.id);
    if (entry && entry.status === 'waiting') {
      await require('./db').query(
        `UPDATE agent_queue_entries SET status = 'serviced' WHERE id = $1 AND status = 'waiting'`,
        [entry.id],
      );
    }
    await ops.recordEvent({
      sessionId: s.id, eventType: 'session_retired_waiting_ttl', actorId: null,
      metadata: { ttl_seconds: config.assistWaitingTtlSeconds },
    });
    if (hub) hub.publishToUser(s.patient_id, { type: 'assist:ended', sessionId: s.id, status: 'completed', outcome: 'unresolved' });
  }
  return rows.length;
}

// ─── Presence + shifts ───────────────────────────────────────────────────────

async function heartbeat({ agentId, connectionState = 'connected' }) {
  const presence = await ops.heartbeat(agentId, connectionState);
  return presence;
}

async function setAvailability({ agentId, next, hub = null }) {
  const presence = await ops.presenceOf(agentId);
  const from = presence ? presence.availability : 'offline';
  if (from === next) {
    // Idempotent re-assert (page refresh, reconnect sync, double-tap): a
    // no-op success — refresh the heartbeat instead of a confusing 409.
    return ops.upsertPresence(agentId, next, 'connected');
  }
  if (!canTransition(from, next)) {
    const err = new Error(`invalid transition ${from} -> ${next}`);
    err.code = 'invalid_transition';
    err.from = from;
    throw err;
  }
  const updated = await ops.upsertPresence(agentId, next, 'connected');
  if (hub) hub.publishToUser(agentId, { type: 'agent:presence', availability: next });
  return updated;
}

async function startShift({ agentId, hub = null }) {
  const existing = await ops.activeShift(agentId);
  if (existing) return { shift: existing, existing: true };
  const scheduledEnd = new Date(Date.now() + config.agentShiftHours * 3600 * 1000);
  const shift = await ops.startShift({ id: ID('ashift'), agentId, scheduledEnd });
  // Brief #5: agents start NOT ready; they explicitly switch to Available.
  await ops.upsertPresence(agentId, 'offline', 'connected');
  if (hub) hub.publishToUser(agentId, { type: 'agent:shift', shiftId: shift.id, status: 'active' });
  return { shift, existing: false };
}

async function endShift({ agentId, hub = null }) {
  const shift = await ops.activeShift(agentId);
  if (!shift) return { ok: false, reason: 'no_active_shift' };
  const live = await liveSessionForAgent(agentId);
  if (live && ['active', 'wrap_up'].includes(live.status)) {
    // Brief #5: never terminate an active session at shift end. Typed 409 —
    // a plain Error here surfaced as a fake "service unavailable" 500.
    throw conflict("Gen yon sesyon aktif — fini oswa transfere l anvan ou fini vakt la.");
  }
  await ops.endBreak(shift.id);
  const ended = await ops.endShift(shift.id);
  await ops.upsertPresence(agentId, 'offline', 'connected');
  if (hub) hub.publishToUser(agentId, { type: 'agent:shift', shiftId: shift.id, status: 'completed' });
  return { ok: true, shift: ended };
}

async function startBreak({ agentId, hub = null }) {
  const shift = await ops.activeShift(agentId);
  if (!shift) return { ok: false, reason: 'no_active_shift' };
  const live = await liveSessionForAgent(agentId);
  if (live && ['active', 'wrap_up'].includes(live.status)) {
    throw conflict("Gen yon sesyon aktif — fini l anvan ou pran repo.");
  }
  await ops.startBreak({ id: ID('abreak'), shiftId: shift.id });
  const presence = await ops.upsertPresence(agentId, 'on_break', 'connected');
  if (hub) hub.publishToUser(agentId, { type: 'agent:presence', availability: 'on_break' });
  return { ok: true, presence };
}

async function endBreak({ agentId, hub = null }) {
  const shift = await ops.activeShift(agentId);
  if (!shift) return { ok: false, reason: 'no_active_shift' };
  await ops.endBreak(shift.id);
  await ops.updateShiftStatus(shift.id, 'active');
  const presence = await ops.upsertPresence(agentId, 'available', 'connected');
  if (hub) hub.publishToUser(agentId, { type: 'agent:presence', availability: 'available' });
  return { ok: true, presence };
}

// ─── Voice lifecycle (in-app audio; PSTN documented as NOT configured) ──────

async function callStarted({ sessionId, actorId, channel = 'in_app_audio', hub = null }) {
  const attempt = await ops.createCallAttempt({ id: ID('acall'), sessionId, channel, startedBy: actorId });
  const session = await ops.updateSession(sessionId, { call_started_at: new Date() });
  await ops.recordEvent({ sessionId, eventType: 'call_started', actorId, metadata: { attempt_id: attempt.id, channel } });
  if (session.agent_id && hub) hub.publishToUser(session.agent_id, { type: 'agent:call', sessionId, state: 'started' });
  if (hub) hub.publishToUser(session.patient_id, { type: 'assist:call', sessionId, state: 'started' });
  return attempt;
}

async function callEnded({ sessionId, actorId = null, failureReason = '', hub = null }) {
  const session = await ops.sessionById(sessionId);
  const attempts = await ops.callAttemptsFor(sessionId);
  const open = attempts.find((a) => a.state === 'started' || a.state === 'connected');
  if (open) {
    await ops.updateCallAttempt(open.id, {
      state: failureReason ? 'failed' : 'ended',
      failure_reason: failureReason,
      ended_at: new Date(),
    });
  }
  if (session && ['active'].includes(session.status)) {
    await ops.updateSession(sessionId, { status: 'wrap_up', call_ended_at: new Date() });
    await ops.recordEvent({ sessionId, eventType: 'call_ended', actorId, metadata: { failureReason } });
    if (session.agent_id) {
      await ops.upsertPresence(session.agent_id, 'wrapping_up');
      if (hub) hub.publishToUser(session.agent_id, { type: 'agent:session-update', sessionId, status: 'wrap_up' });
    }
    if (hub) hub.publishToUser(session.patient_id, { type: 'assist:ended', sessionId, status: 'wrap_up' });
  }
  return { ok: true };
}

// ─── Wrap-up (brief #15): explicit, persisted, separate from call end ───────

const OUTCOMES = [
  'consultation_initiated', 'payment_pending', 'consultation_booked', 'callback_required',
  'no_doctor_available', 'information_provided', 'patient_cancelled', 'patient_disconnected',
  'transferred', 'escalated', 'unresolved',
];

async function completeSession({ sessionId, agentId, outcome, outcomeNote = '', hub = null }) {
  if (!OUTCOMES.includes(outcome)) {
    const err = new Error(`unknown outcome ${outcome}`);
    err.code = 'invalid_outcome';
    throw err;
  }
  const session = await ops.sessionById(sessionId);
  if (!session || !['active', 'wrap_up'].includes(session.status)) {
    const err = new Error('session not in a completable state');
    err.code = 'invalid_state';
    err.status = session ? session.status : null;
    throw err;
  }
  const updated = await ops.updateSession(sessionId, {
    status: 'completed', outcome, outcome_note: outcomeNote, ended_at: new Date(),
  });
  // Migration 021 sweep: an UNFINALIZED manual payment on an ended session
  // is dead — cancel it so it can never block the member's next request.
  // Verified rows are untouched (that money is already trusted).
  const paymentRequestsRepo = require('./repos/agent-payment-requests.js');
  const cancelledPayments = await paymentRequestsRepo.cancelInFlightForSession(sessionId);
  if (cancelledPayments.length) {
    await ops.recordEvent({
      sessionId, eventType: 'manual_payment_cancelled_on_completion', actorId: agentId,
      metadata: { requestIds: cancelledPayments, reason: 'session_ended' },
    });
  }
  const entry = await ops.queueEntryFor(sessionId);
  if (entry) {
    await require('./db').query(
      `UPDATE agent_queue_entries SET status = 'serviced' WHERE id = $1 AND status = 'assigned'`,
      [entry.id],
    );
  }
  if (session.agent_id) {
    await ops.upsertPresence(session.agent_id, 'available');
    if (hub) hub.publishToUser(session.agent_id, { type: 'agent:presence', availability: 'available' });
  }
  if (hub) {
    hub.publishToUser(session.patient_id, { type: 'assist:completed', sessionId, outcome });
    if (session.agent_id) hub.publishToUser(session.agent_id, { type: 'agent:session-update', sessionId, status: 'completed', outcome });
  }
  await ops.recordEvent({ sessionId, eventType: 'session_completed', actorId: agentId, metadata: { outcome } });
  return updated;
}

// ─── Handoff (issue #151 §10): atomic transfer of a live session ────────────

/**
 * Transfer an ACTIVE/WRAP_UP session to another agent, or release it back to
 * the queue. Atomicity: the agent_id change is a conditional UPDATE on the
 * session's current state — a losing concurrent transfer affects 0 rows and
 * is reported as a conflict, never a silent double-owner state. The full
 * history (events, notes, payment requests) stays on the session; the
 * previous agent loses ordinary access automatically (assignment checks).
 *
 * Modes:
 *  - toAgentId set  → direct agent-to-agent transfer (target must be a
 *    provisioned agent, available, and without a live session);
 *  - toAgentId null → back to the receiving QUEUE (re-enqueued at the tail,
 *    re-routed by the normal engine; the patient honestly returns to
 *    waiting).
 * A reason is ALWAYS required and persisted in the audit trail.
 */
async function transferSession({ sessionId, toAgentId = null, reason, hub = null }) {
  if (!reason || String(reason).trim().length < 3) {
    const err = new Error('a handoff reason is required');
    err.code = 'reason_required';
    throw err;
  }
  const session = await ops.sessionById(sessionId);
  if (!session || !['active', 'wrap_up'].includes(session.status)) {
    const err = new Error('session not transferable');
    err.code = 'invalid_state';
    err.status = session ? session.status : null;
    throw err;
  }
  const previousAgentId = session.agent_id;
  const note = String(reason).trim().slice(0, 500);

  if (toAgentId) {
    const { rows } = await require('./db').query(
      `SELECT id, role, name FROM users WHERE id = $1`, [String(toAgentId)],
    );
    const target = rows[0];
    if (!target || !['agent', 'agent_supervisor'].includes(target.role) || target.id === previousAgentId) {
      const err = new Error('handoff target is not an eligible agent');
      err.code = 'invalid_target';
      throw err;
    }
    if (await liveSessionForAgent(target.id)) {
      const err = new Error('target agent already has a live session');
      err.code = 'target_busy';
      throw err;
    }
    const presence = await ops.presenceOf(target.id);
    if (!presence || presence.availability !== 'available') {
      const err = new Error('target agent is not available');
      err.code = 'target_unavailable';
      throw err;
    }
    // ATOMIC ownership change — conditional on the state the caller saw.
    const { rows: updatedRows } = await require('./db').query(
      `UPDATE agent_sessions SET agent_id = $2, updated_at = now()
        WHERE id = $1 AND status IN ('active','wrap_up') AND agent_id IS NOT DISTINCT FROM $3
        RETURNING *`,
      [sessionId, target.id, previousAgentId],
    );
    if (!updatedRows[0]) {
      const err = new Error('session state changed during handoff');
      err.code = 'conflict';
      throw err;
    }
    const updated = updatedRows[0];
    if (previousAgentId) await ops.upsertPresence(previousAgentId, 'available');
    await ops.upsertPresence(target.id, 'busy');
    await ops.recordEvent({
      sessionId, eventType: 'session_transferred', actorId: null,
      metadata: { from: previousAgentId, to: target.id, reason: note, mode: 'agent' },
    });
    if (hub) {
      if (previousAgentId) hub.publishToUser(previousAgentId, { type: 'agent:session-update', sessionId, transferred: true, toAgentId: target.id });
      hub.publishToUser(target.id, { type: 'agent:session-active', sessionId });
      // The patient stays connected — the session simply has a new agent.
      hub.publishToUser(session.patient_id, { type: 'assist:connected', sessionId, agentId: target.id });
    }
    return { ok: true, mode: 'agent', session: updated, toAgentId: target.id };
  }

  // Back to the receiving queue: release ownership, re-enqueue at the tail,
  // and let the routing engine offer it honestly.
  const { rows: releasedRows } = await require('./db').query(
    `UPDATE agent_sessions SET agent_id = NULL, status = 'waiting', updated_at = now()
      WHERE id = $1 AND status IN ('active','wrap_up') AND agent_id IS NOT DISTINCT FROM $2
      RETURNING *`,
    [sessionId, previousAgentId],
  );
  if (!releasedRows[0]) {
    const err = new Error('session state changed during handoff');
    err.code = 'conflict';
    throw err;
  }
  if (previousAgentId) await ops.upsertPresence(previousAgentId, 'available');
  const entry = await ops.queueEntryFor(sessionId);
  if (entry) {
    await require('./db').query(
      `UPDATE agent_queue_entries
          SET status = 'waiting', assigned_at = NULL,
              position = (SELECT COALESCE(MAX(position), 0) + 1 FROM agent_queue_entries WHERE status = 'waiting')
        WHERE id = $1 AND status = 'assigned'`,
      [entry.id],
    );
  }
  await ops.recordEvent({
    sessionId, eventType: 'session_transferred', actorId: null,
    metadata: { from: previousAgentId, to: 'queue', reason: note, mode: 'queue' },
  });
  const routed = await routeSession(sessionId, { hub });
  if (hub) {
    if (previousAgentId) hub.publishToUser(previousAgentId, { type: 'agent:session-update', sessionId, transferred: true, toAgentId: 'queue' });
    hub.publishToUser(session.patient_id, { type: 'assist:queued', sessionId, status: 'waiting' });
  }
  return { ok: true, mode: 'queue', session: releasedRows[0], routed };
}

/** Patient cancel while waiting (brief #22). */
async function cancelByPatient({ patientId, hub = null }) {  const session = await ops.liveSessionForPatient(patientId);
  if (!session || !['waiting', 'offered'].includes(session.status)) {
    return { ok: false, reason: 'not_cancellable' };
  }
  const open = await ops.openOfferFor(session.id);
  if (open) await ops.expireAssignment(open.id);
  const updated = await ops.updateSession(session.id, {
    status: 'cancelled', outcome: 'patient_cancelled', ended_at: new Date(),
  });
  const entry = await ops.queueEntryFor(session.id);
  if (entry) {
    await require('./db').query(
      `UPDATE agent_queue_entries SET status = 'cancelled' WHERE id = $1 AND status = 'waiting'`,
      [entry.id],
    );
  }
  await ops.recordEvent({ sessionId: session.id, eventType: 'patient_cancelled', actorId: patientId, metadata: {} });
  if (session.agent_id && hub) hub.publishToUser(session.agent_id, { type: 'agent:session-update', sessionId: session.id, status: 'cancelled' });
  return { ok: true, session: updated };
}

// ─── Callbacks (brief #8) ────────────────────────────────────────────────────

async function createCallback({ patientId, phoneNumber, phoneVerified, windowStart = null, windowEnd = null, language = 'ht', reason = '', sessionId = null, hub = null }) {
  const open = await ops.openCallbackForPatient(patientId);
  if (open) return { callback: open, existing: true };
  const callback = await ops.createCallback({
    id: ID('acb'), patientId, sessionId, phoneNumber, phoneVerified,
    windowStart, windowEnd, language, reason,
    maxRetries: config.callbackMaxAttempts,
  });
  if (sessionId) {
    await ops.updateSession(sessionId, { callback_id: callback.id });
    await ops.recordEvent({ sessionId, eventType: 'callback_requested', actorId: patientId, metadata: { callback_id: callback.id } });
  }
  if (hub) hub.publishToUser(patientId, { type: 'assist:callback', callbackId: callback.id, status: callback.status });
  return { callback, existing: false };
}

async function claimCallback({ callbackId, agentId, hub = null }) {
  const claimed = await ops.claimCallback(callbackId, agentId);
  if (!claimed) return { ok: false, reason: 'callback_gone' };
  if (claimed.session_id) {
    await ops.recordEvent({ sessionId: claimed.session_id, eventType: 'callback_assigned', actorId: agentId, metadata: { callback_id: callbackId } });
  }
  if (hub) hub.publishToUser(agentId, { type: 'agent:callback-assigned', callbackId });
  return { ok: true, callback: claimed };
}

/**
 * Callback attempt result (brief #8 workflow steps 7-10). Connected → the
 * interaction continues as a normal ACTIVE session. No-answer → configured
 * retry policy (never infinite).
 */
async function recordCallbackResult({ callbackId, agentId, result, note = '', hub = null }) {
  const callback = await ops.callbackById(callbackId);
  if (!callback || !['assigned', 'attempting', 'connected', 'due', 'requested', 'scheduled'].includes(callback.status)) {
    return { ok: false, reason: 'callback_not_active' };
  }
  await ops.recordCallbackAttempt({ id: ID('acba'), callbackId, agentId, result, note });

  if (result === 'connected') {
    await ops.updateCallback(callbackId, { status: 'connected' });
    // Successful contact continues into the normal scheduling session.
    const session = await ops.createSession({
      id: ID('asess'), patientId: callback.patient_id, source: 'callback',
      language: callback.language, callbackId, reason: callback.reason,
    });
    await ops.updateSession(session.id, { status: 'active', agent_id: agentId, started_at: new Date() });
    await ops.updateCallback(callbackId, { status: 'completed' });
    await ops.upsertPresence(agentId, 'busy');
    await ops.recordEvent({ sessionId: session.id, eventType: 'callback_connected', actorId: agentId, metadata: { callback_id: callbackId } });
    await ops.recordEvent({ sessionId: session.id, eventType: 'agent_accepted', actorId: agentId, metadata: { via: 'callback' } });
    if (hub) {
      hub.publishToUser(callback.patient_id, { type: 'assist:connected', sessionId: session.id, agentId });
      hub.publishToUser(agentId, { type: 'agent:session-active', sessionId: session.id });
    }
    return { ok: true, connected: true, session };
  }

  const retryCount = callback.retry_count + 1;
  if (result === 'no_answer') {
    if (retryCount >= callback.max_retries) {
      await ops.updateCallback(callbackId, { status: 'failed', retry_count: retryCount, assigned_agent_id: agentId });
    } else {
      await ops.updateCallback(callbackId, {
        status: 'requested', retry_count: retryCount, assigned_agent_id: null,
        next_attempt_at: new Date(Date.now() + config.callbackRetryMinutes * 60000),
      });
    }
  } else if (result === 'failed') {
    await ops.updateCallback(callbackId, { status: 'failed', retry_count: retryCount, assigned_agent_id: agentId });
  } else if (result === 'cancelled') {
    await ops.updateCallback(callbackId, { status: 'cancelled', assigned_agent_id: agentId });
  }
  return { ok: true, connected: false, retryCount };
}

/** Cron sweep: mark due callbacks + refresh stale presence (brief #5, #8). */
async function processDueCallbacks({ hub = null } = {}) {
  const due = await ops.dueCallbacks();
  for (const c of due) {
    await ops.updateCallback(c.id, { status: 'due' });
    if (hub) hub.publishToUser(c.patient_id, { type: 'assist:callback', callbackId: c.id, status: 'due' });
  }
  return { due: due.length };
}

async function processStalePresence() {
  const ids = await ops.expireStalePresence(config.agentPresenceStaleSeconds);
  return { dropped: ids };
}

// helpers ---------------------------------------------------------------------

async function liveSessionForAgent(agentId) {
  const { rows } = await require('./db').query(
    `SELECT * FROM agent_sessions WHERE agent_id = $1 AND status IN ('active','wrap_up')
      ORDER BY created_at DESC LIMIT 1`,
    [agentId],
  );
  return rows[0] || null;
}

module.exports = {
  canTransition,
  requestAssistance, routeSession, acceptOffer, declineOffer, processExpiredOffers, sweepWaiting,
  heartbeat, setAvailability, startShift, endShift, startBreak, endBreak, liveSessionForAgent,
  callStarted, callEnded, completeSession, cancelByPatient, OUTCOMES,
  transferSession,
  createCallback, claimCallback, recordCallbackResult, processDueCallbacks, processStalePresence,
};
