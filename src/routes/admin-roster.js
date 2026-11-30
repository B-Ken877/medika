/**
 * Admin LIVE roster endpoint (migration 018) — GET /api/admin/agents/roster.
 *
 * Mounted BEFORE the legacy /api/admin router (create-app.js) so the board
 * can serve the migration-018 shape WITHOUT touching the legacy GET
 * /api/admin/agents (whose array contract the existing consumers + tests
 * keep). One source of truth with the WS frames: the same agent-roster
 * snapshots the `agent-roster:*` realtime events carry.
 *
 * The board is LIVE truth: every read first runs the self-healing sweeps —
 * stale heartbeats drop agents to DISCONNECTED (their mid-call sessions get
 * the cleanup marker), orphaned sessions are re-queued/completed, expired
 * payment requests flip, and waiting requests route to any agent that
 * became available. Opening the admin panel therefore heals the queue too,
 * exactly like the agents' own 15s polls — no cron dependency for
 * correctness.
 */
'use strict';

const express = require('express');
const { authenticateAdmin } = require('../auth');
const roster = require('../agent-roster');
const lifecycle = require('../agent-lifecycle');

const router = express.Router();
const hub = (req) => req.app.locals.hub;

router.use(authenticateAdmin);

router.get('/agents/roster', async (req, res, next) => {
  try {
    await roster.sweepStalePresence({ hub: hub(req) });
    await roster.sweepOrphans({ hub: hub(req) });
    await lifecycle.sweepWaiting({ hub: hub(req) });
    const board = await roster.rosterBoard(roster.startOfToday());
    res.json(board);
  } catch (err) { next(err); }
});

module.exports = router;
