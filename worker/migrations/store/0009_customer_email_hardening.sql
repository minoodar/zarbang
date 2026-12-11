PRAGMA foreign_keys = ON;

-- Phase A.2 (local-only) follow-up to 0008. Two independent concerns, neither touching administrator data:
--
--   1. The outbox now records which email token a queued message carries (token_hash) so the drain worker can
--      retire a message whose underlying verification/recovery token has already expired, been consumed or been
--      superseded, instead of delivering a dead link. It is nullable because tokenless notices (password_changed)
--      carry no token. No raw token is ever stored here, only the same SHA-256 hash held in customer_email_tokens.
--
--   2. The verified-account invariant is enforced at the database for the transition that matters: no UPDATE may
--      flip a customer to 'active' while email_verified_at is NULL. This mirrors the 0003 paid-requires-verified-
--      payment trigger. It deliberately guards UPDATE only (not INSERT) so that any pre-existing active row from
--      before email verification existed stays exactly as it is rather than being silently rewritten; those legacy
--      rows are handled by the application, which refuses to log in or load a session for an active-but-unverified
--      account (customer-auth.js loginCustomer / getCustomerSession), and are never auto-marked verified here.
ALTER TABLE customer_email_outbox ADD COLUMN token_hash TEXT;
CREATE INDEX IF NOT EXISTS idx_customer_email_outbox_token ON customer_email_outbox(token_hash);

CREATE TRIGGER IF NOT EXISTS customers_active_requires_email_verified_update
BEFORE UPDATE OF status ON customers
FOR EACH ROW
WHEN NEW.status = 'active'
  AND NEW.email_verified_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'an active customer must have a verified email address');
END;
