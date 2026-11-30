/**
 * Agent roster broadcasting + ROUTING HARDENING (migration 018) — one module
 * that owns everything migration 018 adds on top of agent-lifecycle:
 *
 *  1. ADMIN VISIBILITY — snapshots for the live admin board and the
 *     `agent-roster:*` realtime frames. The board is driven by the SAME
 *     realtime hub as the member's payment popup (hub.publishToRole to the
 *     admin + agent_supervisor audiences), refreshed without a page reload;
 *     the 15s poll stays the correctness safety net, exactly like the
 *     payment popup's poll under its WS events. Nothing is fabricated
 *     client-side: the broadcast object IS the REST object (one SQL source).
 *  2. SERVER-WRITTEN STATE — the intake state machine's stage
 *     (form → doctor → payment → booked → wrapup) and the presence truth
 *     (including DISCONNECTED after a heartbeat timeout) are written by the
 *     server on every transition, so the roster stays truthful even when an
 *     agent's browser dies mid-call.
 *  3. SINGLE OWNERSHIP — acceptHardened() is the atomic claim: exactly one
 *     agent wins an offer (conditional UPDATE), exactly one ACTIVE session
 *     per agent (pre-check + uq_agent_session_agent_active storage referee),
 *     and a cancelled/overtaken session can never be resurrected.
 *  4. NO ORPHANS — sweepOrphans() re-queues agent-crash victims after the
 *     disconnect grace, completes stuck pre-payment sessions and stale
 *     wrap-ups, cancels abandoned requests, and expires dead payment
 *     requests. CONSULTATION CREATION IS NEVER PART OF CLEANUP — it stays
 *     strictly gated on payment confirmation (migration 017 contract).
 *
 * Every broadcast is fire-and-forget: a roster failure must never break the
 * transition that caused it (the poll is the safety net).
 */
'use strict';

const { query } = require('./db');
const ops = require('./repos/agent-ops');
const lifecycle = require('./agent-lifecycle');

const ROSTER_ROLES = ['admin', 'agent_supervisor'];

// ─── Tuning (env-driven, floored so a misconfig cannot disable the sweeps) ──
const envInt = (name, fallback, floor) =>
  Math.max(floor, parseInt(process.env[name] || String(fallback), 10) || fallback);

/** Stale-heartbeat → DISCONNECTED. A flaky network must not instantly drop a
 *  live member: their session gets a cleanup deadline (grace) first. */
const DISCONNECT_GRACE_SECONDS = envInt('AGENT_DISCONNECT_GRACE_SECONDS', 120, 30);
/** ACTIVE session with no activity for this long and no pending payment
 *  request → completed server-side as patient_disconnected. */
const STUCK_SESSION_SECONDS = envInt('AGENT_STUCK_SESSION_SECONDS', 1200, 300);
/** WAITING/OFFERED request nobody could serve for this long → cancelled
 *  (abandoned by the member, or a deploy artifact) so their one-live-session
 *  slot frees up. */
const WAITING_STALE_SECONDS = envInt('AGENT_WAITING_STALE_SECONDS', 2700, 600);

const INTAKE_STAGES = ['form', 'doctor', 'payment', 'booked', 'wrapup'];

function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

// ─── Snapshots (the admin board + the WS frames — ONE SQL source) ───────────

/** The snapshot SQL — the "calls handled today" marker takes the today
 *  parameter at POSITION `sinceIdx` so both callers bind their params
 *  consecutively ($1 = agent filter for the single snapshot, $1 = today for
 *  the whole board). */
function snapshotSelect(sinceIdx) {
  return `
  SELECT u.id AS agent_id, u.name, u.username, u.phone, u.role,
         p.availability, p.connection_state, p.last_heartbeat, p.last_transition_at,
         s.status AS shift_status, s.actual_start AS shift_started_at,
         live.id AS live_session_id,
         live.started_at AS live_session_started_at,
         live.created_at AS live_session_created_at,
         live.intake_stage, live.specialty AS live_specialty,
         live.cleanup_due_at,
         pat.name AS live_patient_name, pat.phone AS live_patient_phone,
         prof.employee_ref,
         (SELECT COUNT(*)::int FROM agent_sessions done
           WHERE done.agent_id = u.id
             AND done.status IN ('active','wrap_up','completed')
             AND COALESCE(done.ended_at, done.started_at, done.created_at) >= $${sinceIdx})
           AS calls_handled_today
    FROM users u
    LEFT JOIN agent_presence p ON p.agent_id = u.id
    LEFT JOIN agent_shifts s ON s.agent_id = u.id AND s.status IN ('active','on_break','ending')
    LEFT JOIN agent_sessions live ON live.agent_id = u.id AND live.status IN ('active','wrap_up')
    LEFT JOIN users pat ON pat.id = live.patient_id
    LEFT JOIN agent_profiles prof ON prof.user_id = u.id`;
}

function snapshotRow(r) {
  return {
    agentId: r.agent_id,
    name: r.name,
    username: r.username,
    phone: r.phone,
    role: r.role,
    employeeRef: r.employee_ref,
    availability: r.availability || 'offline',
    connectionState: r.connection_state || 'disconnected',
    lastHeartbeat: r.last_heartbeat,
    lastTransitionAt: r.last_transition_at,
    shift: r.shift_status ? { status: r.shift_status, startedAt: r.shift_started_at } : null,
    onCall: Boolean(r.live_session_id && r.availability !== 'wrapping_up'),
    liveSession: r.live_session_id
      ? {
          sessionId: r.live_session_id,
          startedAt: r.live_session_started_at || r.live_session_created_at,
          patientName: r.live_patient_name,
          patientPhone: r.live_patient_phone,
          stage: r.intake_stage || 'form',
          specialty: r.live_specialty,
          cleanupDueAt: r.cleanup_due_at || null,
        }
      : null,
    callsHandledToday: r.calls_handled_today || 0,
  };
}

/** One agent's roster row (null for a non-agent id). */
async function rosterSnapshot(agentId, sinceTs) {
  const { rows } = await query(`${snapshotSelect(2)} WHERE u.id = $1`, [agentId, sinceTs]);
  return rows[0] ? snapshotRow(rows[0]) : null;
}

/** The whole board: every agent/agent_supervisor + the waiting-queue depth. */
async function rosterBoard(sinceTs) {
  const { rows } = await query(
    `${snapshotSelect(1)} WHERE u.role IN ('agent','agent_supervisor') ORDER BY u.name`,
    [sinceTs],
  );
  const q = await query(`SELECT COUNT(*)::int AS n FROM agent_queue_entries WHERE status = 'waiting'`);
  return { queueWaiting: q.rows[0].n, agents: rows.map(snapshotRow) };
}

// ─── Broadcasts (best-effort — never break the transition) ──────────────────

function broadcastAgent(hub, agentId) {
  if (!hub || typeof hub.publishToRole !== 'function') return;
  (async () => {
    const agent = await rosterSnapshot(agentId, startOfToday());
    if (!agent) return;
    for (const role of ROSTER_ROLES) {
      hub.publishToRole(role, { type: 'agent-roster:update', agent });
    }
  })().catch((err) => console.error('[agent-roster] broadcast failed:', err.code || err.constructor?.name));
}

function broadcastQueue(hub) {
  if (!hub || typeof hub.publishToRole !== 'function') return;
  (async () => {
    const q = await query(`SELECT COUNT(*)::int AS n FROM agent_queue_entries WHERE status = 'waiting'`);
    for (const role of ROSTER_ROLES) {
      hub.publishToRole(role, { type: 'agent-roster:queue', queueWaiting: q.rows[0].n });
    }
  })().catch((err) => console.error('[agent-roster] queue broadcast failed:', err.code || err.constructor?.name));
}

// ─── Server-written state helpers ────────────────────────────────────────────

/** The intake state machine's step, written ONLY by the server. */
async function setIntakeStage(sessionId, stage) {
  if (!INTAKE_STAGES.includes(stage)) {
    const err = new Error(`unknown intake stage ${stage}`);
    err.code = 'invalid_stage';
    throw err;
  }
  await query(`UPDATE agent_sessions SET intake_stage = $2, updated_at = now() WHERE id = $1`, [sessionId, stage]);
}

/** last_transition_at stamps STATE CHANGES only; heartbeats never touch it —
 *  the roster shows "last activity" and "last signal" as different columns. */
async function stampTransition(agentId) {
  if (!agentId) return;
  await query(`UPDATE agent_presence SET last_transition_at = now() WHERE agent_id = $1`, [agentId]);
}

/** The agent's ACTIVE session (single-ownership read; wrap_up excluded — a
 *  wrapping agent accepts nothing new until they complete). */
async function activeSessionOfAgent(agentId) {
  const { rows } = await query(
    `SELECT * FROM agent_sessions WHERE agent_id = $1 AND status = 'active' ORDER BY created_at DESC LIMIT 1`,
    [agentId],
  );
  return rows[0] || null;
}

/** Manual presence changes are blocked while the agent owns a call (active
 *  OR wrap-up): busy is set and taken away ONLY by the authoritative
 *  transitions (accept, call end, completion, crash sweep) — the roster must
 *  never show 'available' for an agent who is still on a call, and manual
 *  'wrapping_up' must never fake the after-call state. Returns the blocking
 *  session, or null when manual presence changes are allowed. */
async function manualPresenceBlock(agentId) {
  const { rows } = await query(
    `SELECT id, status FROM agent_sessions
      WHERE agent_id = $1 AND status IN ('active','wrap_up')
      ORDER BY created_at DESC LIMIT 1`,
    [agentId],
  );
  return rows[0] || null;
}

/** Conditional session write — the claim referee: the activation only lands
 *  while the session is still unclaimed. uq_agent_session_agent_active
 *  (migration 018) vetoes two ACTIVE sessions for one agent at the storage
 *  layer; the caller maps the 23505 to a typed rejection. */
async function activateSession(id, agentId) {
  const { rows } = await query(
    `UPDATE agent_sessions
        SET status = 'active', agent_id = $2, started_at = COALESCE(started_at, now()), cleanup_due_at = NULL, updated_at = now()
      WHERE id = $1 AND status IN ('waiting','offered')
      RETURNING *`,
    [id, agentId],
  );
  return rows[0] || null;
}

/** Heartbeat liveness for the agent's live call: touching updated_at keeps
 *  the stuck-session sweep honest (a quiet-but-live call is NOT an orphan). */
async function bumpSessionActivity(id) {
  await query(`UPDATE agent_sessions SET updated_at = now() WHERE id = $1 AND status IN ('active','wrap_up')`, [id]);
}

/** The heartbeat resumed within the grace — the call is healthy again. */
async function clearSessionCleanup(id) {
  await query(`UPDATE agent_sessions SET cleanup_due_at = NULL WHERE id = $1 AND cleanup_due_at IS NOT NULL`, [id]);
}

async function markSessionForCleanup(id, dueAt) {
  const { rows } = await query(
    `UPDATE agent_sessions SET cleanup_due_at = $2, updated_at = now()
      WHERE id = $1 AND status = 'active' RETURNING *`,
    [id, dueAt],
  );
  return rows[0] || null;
}

/** The grace expired: re-queue the session for another agent. Conditional —
 *  a session completed/rerouted meanwhile is untouched. */
async function requeueSession(id, now = new Date()) {
  const { rows } = await query(
    `UPDATE agent_sessions
        SET status = 'waiting', agent_id = NULL, cleanup_due_at = NULL, updated_at = now()
      WHERE id = $1 AND status = 'active' AND cleanup_due_at IS NOT NULL AND cleanup_due_at <= $2
      RETURNING *`,
    [id, now],
  );
  return rows[0] || null;
}

/** The re-queued call rejoins the REAL FIFO line: its entry was left
 *  'assigned' by the crashed agent's accept — leaving it so would hide the
 *  member from the live ranks and undercount the board. Back of the line:
 *  members who waited through the crash keep their place. */
async function requeueQueueEntry(sessionId) {
  const { rows } = await query(
    `UPDATE agent_queue_entries
        SET status = 'waiting', assigned_at = NULL,
            position = (SELECT COALESCE(MAX(position), 0) + 1 FROM agent_queue_entries WHERE status = 'waiting')
      WHERE session_id = $1 AND status = 'assigned'
      RETURNING id, position`,
    [sessionId],
  );
  return rows[0] || null;
}

async function completeSessionForced(id, outcome, note = '') {
  const { rows } = await query(
    `UPDATE agent_sessions
        SET status = 'completed', outcome = $2, outcome_note = $3, ended_at = now(),
            cleanup_due_at = NULL, updated_at = now()
      WHERE id = $1 AND status IN ('active','wrap_up')
      RETURNING *`,
    [id, outcome, note],
  );
  return rows[0] || null;
}

async function cancelStaleWaitingSession(id, now = new Date()) {
  const { rows } = await query(
    `UPDATE agent_sessions
        SET status = 'cancelled', outcome = 'patient_cancelled', ended_at = now(), updated_at = now()
      WHERE id = $1 AND status IN ('waiting','offered')
      RETURNING *`,
    [id],
  );
  return rows[0] || null;
}

async function failOpenCallAttempts(sessionId, reason) {
  await query(
    `UPDATE agent_call_attempts
        SET state = 'failed', failure_reason = $2, ended_at = now()
      WHERE session_id = $1 AND state IN ('started','connected')`,
    [sessionId, reason],
  );
}

async function staleActiveSessions(staleSeconds, now = new Date()) {
  const cutoff = new Date(now.getTime() - staleSeconds * 1000);
  const { rows } = await query(
    `SELECT s.* FROM agent_sessions s
      WHERE s.status = 'active' AND s.updated_at <= $1 AND s.cleanup_due_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM agent_payment_requests pr
                          WHERE pr.session_id = s.id AND pr.status = 'pending')
      ORDER BY s.updated_at ASC`,
    [cutoff],
  );
  return rows;
}

async function staleWrapUpSessions(staleSeconds, now = new Date()) {
  const cutoff = new Date(now.getTime() - staleSeconds * 1000);
  const { rows } = await query(
    `SELECT s.* FROM agent_sessions s WHERE s.status = 'wrap_up' AND s.updated_at <= $1 ORDER BY s.updated_at ASC`,
    [cutoff],
  );
  return rows;
}

async function staleWaitingSessions(staleSeconds, now = new Date()) {
  const cutoff = new Date(now.getTime() - staleSeconds * 1000);
  const { rows } = await query(
    `SELECT * FROM agent_sessions WHERE status IN ('waiting','offered') AND created_at <= $1 ORDER BY created_at ASC`,
    [cutoff],
  );
  return rows;
}

/** LIVE queue position — the member's rank among the sessions actually still
 *  waiting NOW (the raw enqueue counter keeps showing "position 5" to the
 *  only person left in the line; offered sessions are already leaving it). */
async function liveQueueRanks() {
  const { rows } = await query(
    `SELECT q.session_id, ROW_NUMBER() OVER (ORDER BY q.position ASC) AS live_position
       FROM agent_queue_entries q
       JOIN agent_sessions s ON s.id = q.session_id
      WHERE q.status = 'waiting' AND s.status = 'waiting'`,
  );
  return Object.fromEntries(rows.map((r) => [r.session_id, Number(r.live_position)]));
}

// ─── Sweeps ──────────────────────────────────────────────────────────────────

function config_staleSeconds() {
  return envInt('AGENT_PRESENCE_STALE_SECONDS', 45, 5);
}

/**
 * Stale heartbeats → DISCONNECTED (distinct from a deliberate offline: the
 * roster shows it in red). An agent disconnected MID-CALL keeps their live
 * session but it is marked for cleanup after the grace; a heartbeat that
 * resumes first clears the marker (heartbeatHardened).
 */
async function sweepStalePresence({ hub = null } = {}) {
  const { rows } = await query(
    `UPDATE agent_presence p SET availability = 'disconnected', connection_state = 'disconnected', updated_at = now()
      WHERE p.availability NOT IN ('offline','disconnected')
        AND p.last_heartbeat <= now() - ($1 || ' seconds')::interval
      RETURNING p.agent_id,
                EXISTS (SELECT 1 FROM agent_sessions s
                         WHERE s.agent_id = p.agent_id AND s.status = 'active') AS has_active_session`,
    [String(config_staleSeconds())],
  );
  const dropped = [];
  const marked = [];
  for (const r of rows) {
    dropped.push(r.agent_id);
    if (r.has_active_session) {
      const live = await activeSessionOfAgent(r.agent_id);
      if (live) {
        const dueAt = new Date(Date.now() + DISCONNECT_GRACE_SECONDS * 1000);
        await markSessionForCleanup(live.id, dueAt);
        await ops.recordEvent({
          sessionId: live.id, eventType: 'agent_disconnected', actorId: null,
          metadata: { agent_id: r.agent_id, cleanup_due_at: dueAt.toISOString(), grace_seconds: DISCONNECT_GRACE_SECONDS },
        });
        marked.push(live.id);
      }
    }
    broadcastAgent(hub, r.agent_id);
  }
  return { dropped, markedForCleanup: marked };
}

/**
 * The ORPHAN sweep — "no orphan calls". Fully idempotent and conditional;
 * duplicate runs are harmless. NEVER creates a consultation.
 */
async function sweepOrphans({ hub = null } = {}) {
  const now = new Date();
  const result = { requeued: 0, staleActive: 0, staleWrapUp: 0, staleWaiting: 0, paymentsExpired: 0 };

  // 1. Agent never returned within the grace → re-queue (back of the line).
  const due = await query(
    `SELECT id FROM agent_sessions WHERE status = 'active' AND cleanup_due_at IS NOT NULL AND cleanup_due_at <= $1`,
    [now],
  );
  for (const { id } of due.rows) {
    const requeued = await requeueSession(id, now);
    if (!requeued) continue;
    result.requeued += 1;
    await requeueQueueEntry(id);
    await failOpenCallAttempts(id, 'agent_disconnected');
    await ops.recordEvent({ sessionId: id, eventType: 'agent_disconnected_requeued', actorId: null, metadata: {} });
    if (requeued.agent_id) broadcastAgent(hub, requeued.agent_id);
    if (hub) hub.publishToUser(requeued.patient_id, { type: 'assist:queued', sessionId: id, status: 'waiting' });
    broadcastQueue(hub);
    await lifecycle.routeSession(id, { hub });
  }

  // 2. Stuck pre-payment ACTIVE sessions (member/agent both gone, no pending
  //    payment request — while the member's popup is live the session is NOT
  //    an orphan: payment validation is theirs to make).
  for (const s of await staleActiveSessions(STUCK_SESSION_SECONDS, now)) {
    const done = await completeSessionForced(s.id, 'patient_disconnected', 'Netwayaj otomatik — sesyon an pa t gen aktivite pandan twò lè');
    if (!done) continue;
    result.staleActive += 1;
    await failOpenCallAttempts(s.id, 'stale_session_cleanup');
    await ops.recordEvent({ sessionId: s.id, eventType: 'stale_session_cleanup', actorId: null, metadata: { previous_status: 'active' } });
    if (s.agent_id) broadcastAgent(hub, s.agent_id);
    if (hub) hub.publishToUser(s.patient_id, { type: 'assist:completed', sessionId: s.id, outcome: 'patient_disconnected' });
  }

  // 3. Stale wrap-ups (member hung up mid-intake, agent left too) — they
  //    block the member's one-live-session slot. The member's payment, if it
  //    lands later, STILL creates the consultation (the gate is untouched).
  for (const s of await staleWrapUpSessions(STUCK_SESSION_SECONDS, now)) {
    const outcome = s.consultation_id ? 'consultation_booked' : 'patient_disconnected';
    const done = await completeSessionForced(s.id, outcome, 'Netwayaj otomatik — wrap-up pa t fin fèt');
    if (!done) continue;
    result.staleWrapUp += 1;
    await ops.recordEvent({ sessionId: s.id, eventType: 'stale_wrapup_cleanup', actorId: null, metadata: { outcome } });
    const p = s.agent_id ? await ops.presenceOf(s.agent_id) : null;
    if (s.agent_id && p && p.connection_state === 'connected' && !['offline', 'disconnected'].includes(p.availability)) {
      await ops.upsertPresence(s.agent_id, 'available');
      await stampTransition(s.agent_id);
      broadcastAgent(hub, s.agent_id);
    }
    if (hub) hub.publishToUser(s.patient_id, { type: 'assist:completed', sessionId: s.id, outcome });
  }

  // 4. Abandoned / stale waiting requests → cancelled (slot freed).
  for (const s of await staleWaitingSessions(WAITING_STALE_SECONDS, now)) {
    const open = await ops.openOfferFor(s.id);
    if (open) await ops.expireAssignment(open.id);
    const cancelled = await cancelStaleWaitingSession(s.id, now);
    if (!cancelled) continue;
    result.staleWaiting += 1;
    const entry = await ops.queueEntryFor(s.id);
    if (entry) {
      await query(`UPDATE agent_queue_entries SET status = 'cancelled' WHERE id = $1 AND status = 'waiting'`, [entry.id]);
    }
    await ops.recordEvent({ sessionId: s.id, eventType: 'stale_request_cancelled', actorId: null, metadata: { previous_status: s.status } });
    if (s.agent_id) broadcastAgent(hub, s.agent_id);
  }
  if (result.staleWaiting > 0) broadcastQueue(hub);

  // 5. Payment requests past their TTL flip even without the member polling
  //    again, so the pending-unique referee never blocks on a dead request.
  const paymentRequestsRepo = require('./repos/agent-payment-requests');
  const expired = await paymentRequestsRepo.expireDue(now);
  result.paymentsExpired = expired.length;
  for (const requestId of expired) {
    const req = await paymentRequestsRepo.byId(requestId);
    if (req && hub) {
      hub.publishToUser(req.patient_id, { type: 'payment:request-cancelled', requestId, sessionId: req.session_id, status: 'expired' });
      if (req.session_id) {
        const sess = await ops.sessionById(req.session_id);
        if (sess && sess.agent_id) hub.publishToUser(sess.agent_id, { type: 'agent:session-update', sessionId: sess.id, paymentRequestId: requestId, status: 'expired' });
      }
    }
  }

  return result;
}

/** Everything the 15s polls and the cron need, in dependency order. */
async function sweepAll({ hub = null } = {}) {
  const presence = await sweepStalePresence({ hub });
  const orphans = await sweepOrphans({ hub });
  const rerouted = await lifecycle.sweepWaiting({ hub });
  return { presence, orphans, rerouted };
}

// ─── Hardened heartbeat (crash recovery) ─────────────────────────────────────

/**
 * 1. refresh last_heartbeat (routing eligibility + the staleness sweep);
 * 2. RESTORE a 'disconnected' agent to a truthful state (active session →
 *    busy, active shift → available, else offline) — server-side recovery,
 *    never a client-asserted transition;
 * 3. a restored-to-available agent immediately picks up the queue head.
 */
async function heartbeatHardened({ agentId, connectionState = 'connected', hub = null }) {
  const presence = await ops.heartbeat(agentId, connectionState);
  if (!presence) return presence;
  const { rows } = await query(
    `UPDATE agent_presence p SET
        availability = CASE
          WHEN EXISTS (SELECT 1 FROM agent_sessions s WHERE s.agent_id = p.agent_id AND s.status = 'active') THEN 'busy'
          WHEN EXISTS (SELECT 1 FROM agent_shifts sh WHERE sh.agent_id = p.agent_id AND sh.status IN ('active','on_break','ending')) THEN 'available'
          ELSE 'offline' END,
        connection_state = 'connected', last_heartbeat = now(),
        last_transition_at = now(), updated_at = now()
      WHERE p.agent_id = $1 AND p.availability = 'disconnected'
      RETURNING *`,
    [agentId],
  );
  const restored = rows[0] || null;
  if (restored) {
    broadcastAgent(hub, agentId);
    if (restored.availability === 'available') await lifecycle.sweepWaiting({ hub });
  }
  return restored || presence;
}

// ─── Hardened accept (single ownership) ──────────────────────────────────────

async function offerSessionId(assignmentId) {
  const { rows } = await query(`SELECT session_id FROM agent_assignments WHERE id = $1`, [assignmentId]);
  return rows[0] ? rows[0].session_id : null;
}

/**
 * The atomic claim, three referees deep:
 *   1. a busy agent accepts nothing — their untakeable offer is released
 *      IMMEDIATELY (expired + re-routed), never parked until its TTL;
 *   2. acceptAssignment — conditional UPDATE (one winner per offer);
 *   3. activateSession — conditional activation (a cancelled/overtaken
 *      session can never be resurrected) + the storage veto against two
 *      concurrent accepts by the SAME agent (two tabs, two offers).
 */
async function acceptHardened({ assignmentId, agentId, hub = null }) {
  const currentActive = await activeSessionOfAgent(agentId);
  if (currentActive) {
    const offerSession = await offerSessionId(assignmentId);
    if (offerSession) {
      await ops.expireAssignment(assignmentId);
      const freed = await ops.sessionById(offerSession);
      if (freed && ['waiting', 'offered'].includes(freed.status)) {
        await ops.updateSession(offerSession, { status: 'waiting' });
        await lifecycle.routeSession(offerSession, { hub });
      }
    }
    return { ok: false, reason: 'already_in_session', sessionId: currentActive.id };
  }

  const accepted = await ops.acceptAssignment(assignmentId, agentId);
  if (!accepted) {
    const sid = await offerSessionId(assignmentId);
    const current = sid ? await ops.sessionById(sid) : null;
    return { ok: false, reason: current && current.agent_id === agentId ? 'already_active' : 'offer_gone' };
  }
  const sessionId = accepted.session_id;

  let session;
  try {
    session = await activateSession(sessionId, agentId);
  } catch (err) {
    if (err && err.code === '23505') {
      // Storage referee: this agent just won ANOTHER session concurrently.
      await ops.expireAssignment(assignmentId);
      await ops.updateSession(sessionId, { status: 'waiting' });
      const rerouted = await lifecycle.routeSession(sessionId, { hub });
      return { ok: false, reason: 'already_in_session', rerouted: rerouted.routed };
    }
    throw err;
  }
  if (!session) {
    // Overtaken claim (cancelled by the member mid-accept, swept, …):
    // return the offer to the pool honestly — never resurrect a dead session.
    await ops.expireAssignment(assignmentId);
    await lifecycle.routeSession(sessionId, { hub });
    return { ok: false, reason: 'offer_gone' };
  }

  const entry = await ops.queueEntryFor(sessionId);
  if (entry && entry.status === 'waiting') {
    await query(`UPDATE agent_queue_entries SET status = 'assigned', assigned_at = now() WHERE id = $1 AND status = 'waiting'`, [entry.id]);
  }
  await ops.upsertPresence(agentId, 'busy');
  await stampTransition(agentId);
  await ops.recordEvent({ sessionId, eventType: 'agent_accepted', actorId: agentId, metadata: { assignment_id: assignmentId } });

  if (hub) {
    hub.publishToUser(session.patient_id, { type: 'assist:connected', sessionId, agentId });
    hub.publishToUser(agentId, { type: 'agent:session-active', sessionId });
  }
  broadcastAgent(hub, agentId);
  broadcastQueue(hub);
  const notifications = require('./notifications/emit');
  notifications.emit({
    userId: session.patient_id,
    eventType: 'assist:connected',
    idempotencyKey: `assist_connected:${sessionId}`,
    ...notifications.COPY.patientConnected,
  }).catch(() => {});

  return { ok: true, session };
}

module.exports = {
  ROSTER_ROLES, INTAKE_STAGES,
  DISCONNECT_GRACE_SECONDS, STUCK_SESSION_SECONDS, WAITING_STALE_SECONDS,
  startOfToday,
  rosterSnapshot, rosterBoard, snapshotRow,
  broadcastAgent, broadcastQueue,
  setIntakeStage, stampTransition,
  activeSessionOfAgent, manualPresenceBlock, activateSession, bumpSessionActivity, clearSessionCleanup,
  markSessionForCleanup, requeueSession, requeueQueueEntry, completeSessionForced,
  cancelStaleWaitingSession, failOpenCallAttempts,
  staleActiveSessions, staleWrapUpSessions, staleWaitingSessions, liveQueueRanks,
  sweepStalePresence, sweepOrphans, sweepAll,
  heartbeatHardened, acceptHardened,
};
