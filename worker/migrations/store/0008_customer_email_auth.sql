PRAGMA foreign_keys = ON;

-- Phase B (local-only): customer email verification, password recovery tokens and an encrypted
-- transactional outbox. These extend the Phase A customer tables in place; no administrator data is
-- involved and no message is ever sent to a real provider in this stage.
--
-- Status values reuse the existing customers.status domain (0007) rather than rebuilding the table:
--   'pending'   -> pending_verification (registration default; the account cannot authenticate)
--   'active'    -> verified and active
--   'suspended' -> disabled
-- email_verified_at records when a verification token last moved a pending account to active.
ALTER TABLE customers ADD COLUMN email_verified_at INTEGER;

-- Single-use, purpose-bound tokens. Only the SHA-256 hash of the raw token is stored, never the token
-- itself. A token is consumed atomically by a guarded UPDATE that stamps a unique operation id into
-- consumed_by; dependent account writes key off that id so a lost race cannot mutate the account.
CREATE TABLE IF NOT EXISTS customer_email_tokens (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose IN ('verify_email', 'password_reset')),
  token_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  consumed_by TEXT,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_customer_email_tokens_hash ON customer_email_tokens(token_hash);
CREATE INDEX IF NOT EXISTS idx_customer_email_tokens_active
  ON customer_email_tokens(customer_id, purpose, consumed_at, expires_at);
CREATE INDEX IF NOT EXISTS idx_customer_email_tokens_expiry ON customer_email_tokens(expires_at);

-- Transactional outbox. The rendered message (recipient, subject, body, link) is stored encrypted with the
-- Worker AES-GCM credential key ring, never in plaintext, and is erased once the local stub accepts it.
-- idempotency_key is unique so a delivery retry reuses the same logical message (and its token) rather than
-- minting a new verification or recovery token.
CREATE TABLE IF NOT EXISTS customer_email_outbox (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  template TEXT NOT NULL CHECK (template IN ('verify_email', 'password_reset', 'password_changed')),
  encrypted_payload TEXT NOT NULL,
  encryption_key_version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'accepted', 'failed', 'expired')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  lease_until INTEGER,
  idempotency_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  accepted_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_customer_email_outbox_idempotency ON customer_email_outbox(idempotency_key);
CREATE INDEX IF NOT EXISTS idx_customer_email_outbox_due ON customer_email_outbox(status, next_attempt_at, created_at);
CREATE INDEX IF NOT EXISTS idx_customer_email_outbox_customer ON customer_email_outbox(customer_id);
