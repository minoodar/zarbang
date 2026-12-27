PRAGMA foreign_keys = ON;

-- Phase P3 supplement — the payment attempts behind the auction money cycle (local-only, not applied to any deployed database).
--
-- 0013 records two things and only two: a settlement_ledger row is money that moved, and auction_participation
-- deposit_status is what the Owner currently owes back. That leaves the gap the brief names as "ناموفق" — a capture
-- the Owner started that never landed. Today the state column has a value for it ('capture_pending') and the panel and
-- the account page both have a label for it, but no code path can ever set it, so a failed gateway call is invisible:
-- either nothing is written, or the Owner is tempted to write a ledger row for money that was never captured.
--
-- So this file adds one table and five triggers, and edits nothing from 0013:
--
--   1. auction_payment_attempts holds the intent, never the money. A row is opened when the Owner goes to collect an
--      entry fee, a deposit or the final invoice, and closed as succeeded, failed or abandoned. It is not in
--      settlement_ledger's vocabulary — direction is only ever 'capture' or 'refund' there — so a failed attempt cannot
--      leak into a balance, a report, or reconcileSettlement()'s arithmetic.
--   2. An attempt is one-way. Once resolved it is final, the way a bid row and a terms version are final; a corrected
--      story is a new attempt, so the panel can show that the first one failed rather than rewriting it.
--   3. An attempt can only be marked succeeded when the ledger holds exactly that capture — same lot, same customer,
--      same kind, same amount, same idempotency key digest. The success flag therefore points at real bookkeeping
--      instead of asserting a payment on its own authority.
--   4. One idempotency key opens one attempt, and the UNIQUE digest is what stops the duplicate the brief calls
--      "تکراری": a retried request reads the attempt back instead of starting a second collection of the same money.
--
-- Amounts are rial integers like every other auction column (amount_rial = amount_toman * 10). Only the SHA-256
-- digest of the caller's idempotency key is stored, never the key itself. No column here holds personal data: a
-- customer is named by id, and provider/provider_reference are the Owner's own labels for a transaction that happened
-- elsewhere. Every statement is CREATE TABLE/TRIGGER IF NOT EXISTS, so applying this file twice changes nothing.

CREATE TABLE IF NOT EXISTS auction_payment_attempts (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id),
  customer_id TEXT NOT NULL REFERENCES customers(id),
  participation_id TEXT NOT NULL REFERENCES auction_participation(id),
  kind TEXT NOT NULL CHECK (kind IN ('entry','deposit','buyer')),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','succeeded','failed','abandoned')),
  amount_rial INTEGER NOT NULL CHECK (amount_rial > 0),
  provider TEXT CHECK (provider IS NULL OR length(provider) BETWEEN 1 AND 40),
  provider_reference TEXT CHECK (provider_reference IS NULL OR length(provider_reference) BETWEEN 1 AND 120),
  failure_reason TEXT CHECK (failure_reason IS NULL OR length(failure_reason) BETWEEN 1 AND 200),
  idempotency_key_hash TEXT NOT NULL UNIQUE CHECK (length(idempotency_key_hash) = 64 AND idempotency_key_hash GLOB '[0-9a-f][0-9a-f]*'),
  started_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE INDEX IF NOT EXISTS auction_payment_attempts_lot ON auction_payment_attempts(product_id, kind, state);
CREATE INDEX IF NOT EXISTS auction_payment_attempts_pair ON auction_payment_attempts(product_id, customer_id, started_at DESC);

-- A resolved attempt is history, in every column. Reopening it would silently un-write the Owner's statement about a
-- payment, and editing its reason or amount afterwards would let a closed record be rewritten in place; a corrected
-- story is a new attempt, so the panel can show that the first one failed rather than being told it never did.
CREATE TRIGGER IF NOT EXISTS auction_payment_attempts_one_way
BEFORE UPDATE ON auction_payment_attempts
WHEN OLD.state <> 'pending'
BEGIN
  SELECT RAISE(ABORT, 'a resolved payment attempt is final');
END;

-- The moment of resolution travels with the resolution, so a closed attempt is always datable, and cannot be
-- back-stamped by editing the row later.
CREATE TRIGGER IF NOT EXISTS auction_payment_attempts_resolved_needs_moment
BEFORE UPDATE ON auction_payment_attempts
WHEN NEW.state <> 'pending' AND NEW.resolved_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'a resolved payment attempt records the moment it resolved');
END;

-- "Failed" is an assertion about a reason; "abandoned" is the Owner withdrawing a request that never went out. Only
-- the first has to say why.
CREATE TRIGGER IF NOT EXISTS auction_payment_attempts_failed_needs_reason
BEFORE UPDATE OF state ON auction_payment_attempts
WHEN NEW.state = 'failed' AND NEW.failure_reason IS NULL
BEGIN
  SELECT RAISE(ABORT, 'a failed payment attempt states why it failed');
END;

-- Success is never self-declared: it only exists as the label on a capture the ledger already holds.
CREATE TRIGGER IF NOT EXISTS auction_payment_attempts_succeeded_needs_capture
BEFORE UPDATE OF state ON auction_payment_attempts
WHEN NEW.state = 'succeeded'
  AND NOT EXISTS (
    SELECT 1 FROM settlement_ledger
    WHERE idempotency_key_hash = NEW.idempotency_key_hash
      AND product_id = NEW.product_id
      AND customer_id = NEW.customer_id
      AND kind = NEW.kind
      AND direction = 'capture'
      AND amount_rial = NEW.amount_rial
  )
BEGIN
  SELECT RAISE(ABORT, 'a payment attempt can only succeed against the captured payment it names');
END;

-- Attempts are part of the auction record. An unresolved row in particular cannot be made to disappear, because that
-- is how a live collection quietly stops being owed.
CREATE TRIGGER IF NOT EXISTS auction_payment_attempts_undeletable
BEFORE DELETE ON auction_payment_attempts
BEGIN
  SELECT RAISE(ABORT, 'a payment attempt cannot be removed from the auction record');
END;
