-- 018: Phase 1 manual external MonCash payment recording (issue #151).
--
-- Phase 1 payment constraint (issue #151): there is NO MonCash API
-- integration. The agent initiates the agreed MonCash transaction manually
-- from a separate device using the approved operating procedure; the patient
-- authorizes it privately on their own phone; the agent then records the
-- MonCash transaction/reference ID here and an INDEPENDENT verification
-- (a supervisor other than the recording agent, with a stated verification
-- method) must pass before the consultation can be finalized.
--
-- What this migration adds to agent_payment_requests (017):
--   payment_method           'member_device' (the 017 popup flow, unchanged)
--                            or 'manual_external' (issue #151 Phase 1 flow).
--   external_initiated_at    when the agent declared the external MonCash
--                            step initiated (the request itself is created
--                            in this state — Medika showed the quote first).
--   transaction_ref (+ entered_at/entered_by)
--                            the MonCash transaction/reference ID the agent
--                            recorded. NEVER a PIN, OTP or credential — those
--                            are not fields in this schema and no endpoint
--                            accepts them.
--   verified_at/verified_by/verification_method
--                            the independent verification record (who and
--                            how). A CHECK enforces the four-eyes rule:
--                            the verifier can never be the agent who
--                            recorded the transaction reference.
--   review_reason            why a request was parked in needs_review.
--
-- New statuses (state machine widened, names follow the issue's model):
--   pending_external         quote ready; the agent initiates MonCash offline.
--   pending_verification     transaction ref recorded; independent
--                            verification outstanding.
--   verified                 payment independently verified; booking not yet
--                            finalized (finalize is a separate, replayable
--                            step that follows the 017 confirm contract).
--   needs_review             duplicate transaction reference, amount/currency
--                            mismatch or uncertain evidence → supervisor
--                            reconciliation; can never confirm by itself.
--
-- Safety notes:
--   - uq_agent_payment_pending is WIDENED to cover every "money in flight"
--     status, so a member can never have two requests racing at once.
--   - uq_agent_payment_transaction_ref makes a MonCash reference globally
--     unique across requests at the database level (same ref can never
--     confirm two consultations). The payments.transaction_id UNIQUE
--     constraint (001) remains the second referee at verification time.
--   - Manual requests have NO expires_at: the hold/expiration policy is an
--     open owner decision (issue #151 §9) and must not be invented here. The
--     expireDue() sweep only ever expires member_device rows.
--   - Nothing is dropped, deleted or backfilled; the 017 popup flow keeps
--     working exactly as before.

ALTER TABLE agent_payment_requests ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'member_device'
  CHECK (payment_method IN ('member_device','manual_external'));
ALTER TABLE agent_payment_requests ADD COLUMN IF NOT EXISTS external_initiated_at TIMESTAMPTZ;
ALTER TABLE agent_payment_requests ADD COLUMN IF NOT EXISTS transaction_ref TEXT;
ALTER TABLE agent_payment_requests ADD COLUMN IF NOT EXISTS transaction_ref_entered_at TIMESTAMPTZ;
ALTER TABLE agent_payment_requests ADD COLUMN IF NOT EXISTS transaction_ref_entered_by TEXT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE agent_payment_requests ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;
ALTER TABLE agent_payment_requests ADD COLUMN IF NOT EXISTS verified_by TEXT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE agent_payment_requests ADD COLUMN IF NOT EXISTS verification_method TEXT;
ALTER TABLE agent_payment_requests ADD COLUMN IF NOT EXISTS review_reason TEXT;

-- Four-eyes, enforced by the database: the verifying supervisor may never be
-- the agent who recorded the transaction reference.
ALTER TABLE agent_payment_requests ADD CONSTRAINT agent_payment_requests_four_eyes_check
  CHECK (verified_by IS NULL OR transaction_ref_entered_by IS NULL OR verified_by <> transaction_ref_entered_by);

-- Widen the status machine (inline CHECK in 017 auto-named
-- agent_payment_requests_status_check — same DROP/ADD pattern as 011/012/013).
ALTER TABLE agent_payment_requests DROP CONSTRAINT IF EXISTS agent_payment_requests_status_check;
ALTER TABLE agent_payment_requests ADD CONSTRAINT agent_payment_requests_status_check
  CHECK (status IN ('pending','pending_external','pending_verification','verified',
                    'paid','failed','expired','cancelled','needs_review'));

-- Verification method: minimal structural enum. The EXACT approved MonCash
-- evidence procedure is owner decision #4 (issue #151) — until it is
-- documented, verification is a human supervisor action with a stated method.
ALTER TABLE agent_payment_requests ADD CONSTRAINT agent_payment_requests_verification_method_check
  CHECK (verification_method IS NULL OR verification_method IN
         ('receiving_account_history','moncash_statement','supervisor_reconciliation'));

-- Concurrency referee widened: one "money in flight" request per member
-- across BOTH payment methods (popup pending / manual external / being
-- verified / verified-not-finalized / parked for review).
DROP INDEX IF EXISTS uq_agent_payment_pending;
CREATE UNIQUE INDEX uq_agent_payment_pending
  ON agent_payment_requests (patient_id)
  WHERE status IN ('pending','pending_external','pending_verification','verified','needs_review');

-- The same MonCash reference can never be recorded on two requests.
CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_payment_transaction_ref
  ON agent_payment_requests (transaction_ref) WHERE transaction_ref IS NOT NULL;

-- Supervisor review queue reads.
CREATE INDEX IF NOT EXISTS idx_agent_payment_requests_status
  ON agent_payment_requests (status, updated_at DESC);

-- Manual external requests have no owner-approved hold duration yet (issue
-- #151 decision #5): NULL expires_at means "no automatic expiry" — never
-- invent a timeout that could cancel a legitimate pending authorization.
ALTER TABLE agent_payment_requests ALTER COLUMN expires_at DROP NOT NULL;
