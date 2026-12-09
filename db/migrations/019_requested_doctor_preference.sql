-- 019: Requested-doctor preference on assistance sessions (issue #156).
--
-- With the human agent as the EXCLUSIVE consultation entry point, the doctor
-- directory stays a trust/discovery experience: a patient may view a doctor
-- profile and request THAT doctor from the agent-assisted entry. This column
-- records the preference the patient expressed — it is NOT a booking:
--   - the agent must revalidate the doctor's CURRENT verification, specialty
--     and availability before presenting/confirming them;
--   - the agent is free to offer an eligible alternative;
--   - nothing implies the doctor is booked merely because they were requested.
-- The agent's actual selection remains chosen_doctor_id (015/017), set only
-- after that revalidation — a separate, audited action.
ALTER TABLE agent_sessions ADD COLUMN IF NOT EXISTS requested_doctor_id
  TEXT REFERENCES users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_agent_sessions_requested_doctor
  ON agent_sessions (requested_doctor_id) WHERE requested_doctor_id IS NOT NULL;
