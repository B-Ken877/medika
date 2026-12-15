-- 021: money-in-flight uniqueness narrows back to the POPUP state (fixes the
-- investor-demo "stale payment row haunts the member" bug).
--
-- Migration 018 widened uq_agent_payment_pending to every manual
-- money-in-flight status. With auto-confirm (020) those states resolve in
-- seconds — but a STALE row (e.g. a pre-020 pending_verification whose
-- session is long over) blocked every future payment request at the DATABASE
-- level, and re-opened the member's MonCash card on every refresh. A partial
-- index predicate cannot reference agent_sessions, so the live-session
-- scoping lives in the route referee (activeForPatient /
-- latestRelevantForPatient are scoped to live sessions since this change).
--
-- What this migration does:
--   * the DB-level unique guard returns to the member_device 'pending'
--     state — its TTL self-cleans, so the popup flow keeps full DB
--     protection;
--   * manual-external money-in-flight uniqueness stays enforced by the
--     route referee;
--   * completing a session CANCELS its in-flight manual rows (see
--     cancelInFlightForSession): an unfinalized manual payment on an ended
--     session is dead — it must never block the member's next request.
--     Verified rows are deliberately NOT touched: that money is trusted.

DROP INDEX IF EXISTS uq_agent_payment_pending;
CREATE UNIQUE INDEX uq_agent_payment_pending
  ON agent_payment_requests (patient_id)
  WHERE status = 'pending';
