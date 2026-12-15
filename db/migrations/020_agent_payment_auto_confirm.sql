-- 020: auto-confirm manual MonCash payments at record time (investor-demo
-- feedback, 2026-12). The owner has decided the four-eyes supervisor wait is
-- no longer part of the agent flow: when the agent records the transaction
-- reference (and optionally the paying phone), Medika CONFIRMS the payment
-- immediately (verification_method 'agent_auto') and unlocks the finalize
-- step. The supervisor verification endpoint stays for legacy rows and for
-- any request parked in needs_review.
--
-- What changes:
--   agent_payment_requests_four_eyes_check   widened: self-verification is
--                                            allowed ONLY when the method is
--                                            'agent_auto' (the single
--                                            auto-confirm path); every other
--                                            verification still requires a
--                                            different human.
--   agent_payment_requests_verification_method_check
--                                            adds 'agent_auto'.
--
-- Safety rails that stay (route level, unchanged):
--   - uq_agent_payment_transaction_ref: a MonCash reference can never
--     confirm two requests (duplicate → needs_review).
--   - amount re-check against the CURRENT specialty price at record time
--     (mismatch → needs_review).
--   - payments.transaction_id UNIQUE remains the second referee.
--   - credential fields (PIN/OTP/password) are still refused loudly.

ALTER TABLE agent_payment_requests DROP CONSTRAINT IF EXISTS agent_payment_requests_four_eyes_check;
ALTER TABLE agent_payment_requests ADD CONSTRAINT agent_payment_requests_four_eyes_check
  CHECK (verification_method = 'agent_auto'
         OR verified_by IS NULL
         OR transaction_ref_entered_by IS NULL
         OR verified_by <> transaction_ref_entered_by);

ALTER TABLE agent_payment_requests DROP CONSTRAINT IF EXISTS agent_payment_requests_verification_method_check;
ALTER TABLE agent_payment_requests ADD CONSTRAINT agent_payment_requests_verification_method_check
  CHECK (verification_method IS NULL OR verification_method IN
         ('receiving_account_history','moncash_statement','supervisor_reconciliation','agent_auto'));
