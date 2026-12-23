PRAGMA foreign_keys = ON;

-- Phase C (local-only, not applied to any deployed database). The auction cycle needs to tell a customer four
-- things: they are entered, they were outbid, they are the proposed winner while the Owner decides, and what they
-- owe or are owed once a settlement exists. Those messages travel through the same encrypted outbox as the
-- verification and recovery mail, but 0008 fixed the template domain with an inline CHECK constraint, and SQLite
-- cannot alter a CHECK on a live table. So the table is rebuilt with a wider list.
--
-- This is a copy-and-swap, not a redesign: every column, the customer cascade, the UNIQUE idempotency index and the
-- three lookup indexes are recreated with the same names and the same definitions they had after 0008 plus the
-- nullable token_hash that 0009 added. The status domain is untouched. No row content changes and no existing
-- ciphertext is re-read, so a queued verification link survives the rebuild exactly as it was. Nothing references
-- this table from the other side, so no foreign key points at a table being replaced.
--
-- The new names are additive only: the three original templates keep their meaning and their position. An unknown
-- template is still refused by the database, which is the point of rebuilding rather than relaxing the constraint.

CREATE TABLE customer_email_outbox_rebuilt (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  template TEXT NOT NULL CHECK (template IN (
    'verify_email', 'password_reset', 'password_changed',
    'auction_joined', 'auction_outbid', 'auction_proposed', 'auction_confirmed', 'auction_refund_due'
  )),
  encrypted_payload TEXT NOT NULL,
  encryption_key_version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'accepted', 'failed', 'expired')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  lease_until INTEGER,
  idempotency_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  accepted_at INTEGER,
  token_hash TEXT
);

INSERT INTO customer_email_outbox_rebuilt(id, customer_id, template, encrypted_payload, encryption_key_version,
  status, attempt_count, next_attempt_at, lease_until, idempotency_key, created_at, accepted_at, token_hash)
SELECT id, customer_id, template, encrypted_payload, encryption_key_version,
  status, attempt_count, next_attempt_at, lease_until, idempotency_key, created_at, accepted_at, token_hash
FROM customer_email_outbox;

DROP TABLE customer_email_outbox;
ALTER TABLE customer_email_outbox_rebuilt RENAME TO customer_email_outbox;

-- Recreated with the 0008 and 0009 names and definitions: the drain selects on (status, next_attempt_at,
-- created_at), retires by token_hash, the idempotency UNIQUE is what makes a retried notification deduplicate, and
-- the customer index serves the cascade and the per-account history.
CREATE UNIQUE INDEX idx_customer_email_outbox_idempotency ON customer_email_outbox(idempotency_key);
CREATE INDEX idx_customer_email_outbox_due ON customer_email_outbox(status, next_attempt_at, created_at);
CREATE INDEX idx_customer_email_outbox_customer ON customer_email_outbox(customer_id);
CREATE INDEX idx_customer_email_outbox_token ON customer_email_outbox(token_hash);
