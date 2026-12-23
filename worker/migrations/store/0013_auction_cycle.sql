PRAGMA foreign_keys = ON;

-- Auction cycle: tariffs, participation, bids, the owner decision, and settlement records.
--
-- This migration is additive. Nothing that exists today changes shape: products keeps its public status and
-- price columns, entries keeps serving the legacy phone-based entry form, and every new column is nullable or
-- defaulted so an existing lot row survives unchanged. The rules are deliberately strict here rather than only
-- in JavaScript, because the same guarantee the fee engine makes in memory has to hold for rows written by an
-- older build, a replayed request, or a manual D1 statement:
--
--   - a tariff is pinned when a customer joins and can never be edited afterwards, so a fee change cannot
--     retroactively move money that was already agreed;
--   - one lot has one live top bid and one live bid per customer;
--   - a decided outcome cannot be quietly reopened or re-pointed at another bidder;
--   - the entry fee is never refundable, and a deposit is never refunded beyond what was held;
--   - a settlement record is an append-only calculation, and only one final invoice may exist per pair.
--
-- Money is stored in rial as integers, matching gateway_payments.amount_rial = amount_toman * 10. The engine
-- itself lives in worker/src/auction-fees.js; these tables only keep what it computed.

-- 1. Immutable fee-rule snapshots, following the same append-only pattern as terms_versions. Retiring a tariff
--    means publishing a new one; history stays reproducible because nothing here can be rewritten.
CREATE TABLE IF NOT EXISTS auction_tariffs (
  tariff_id TEXT PRIMARY KEY CHECK (length(tariff_id) BETWEEN 1 AND 64),
  rules_json TEXT NOT NULL CHECK (json_valid(rules_json)),
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64 AND fingerprint GLOB '[0-9a-f][0-9a-f]*'),
  created_at INTEGER NOT NULL,
  created_by INTEGER REFERENCES admins(id),
  retired_at INTEGER
);

CREATE TRIGGER IF NOT EXISTS auction_tariffs_immutable_update
BEFORE UPDATE OF tariff_id, rules_json, fingerprint ON auction_tariffs
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'a published auction tariff is immutable');
END;

CREATE TRIGGER IF NOT EXISTS auction_tariffs_immutable_delete
BEFORE DELETE ON auction_tariffs
WHEN (SELECT COUNT(*) FROM auction_participation WHERE tariff_id = OLD.tariff_id) > 0
BEGIN
  SELECT RAISE(ABORT, 'a tariff that pins an auction entry cannot be deleted');
END;

-- 2. The lot gains auction terms and an owner-side workflow. auction_state is separate from products.status:
--    status stays the public catalog flag, while the workflow tracks the decision the owner must make after
--    bidding ends. The default keeps every existing row exactly as it was.
ALTER TABLE products ADD COLUMN tariff_id TEXT REFERENCES auction_tariffs(tariff_id);
ALTER TABLE products ADD COLUMN auction_state TEXT NOT NULL DEFAULT 'draft'
  CHECK (auction_state IN ('draft','scheduled','open','closed','awaiting_owner_decision','confirmed','rejected','cancelled','defaulted'));
ALTER TABLE products ADD COLUMN minimum_bid_toman INTEGER CHECK (minimum_bid_toman IS NULL OR minimum_bid_toman >= 0);
ALTER TABLE products ADD COLUMN bid_increment_toman INTEGER CHECK (bid_increment_toman IS NULL OR bid_increment_toman > 0);
ALTER TABLE products ADD COLUMN reserve_price_toman INTEGER CHECK (reserve_price_toman IS NULL OR reserve_price_toman >= 0);
-- A bid inside this window pushes the close time out, so a last-second snipe cannot beat a responsive bidder.
ALTER TABLE products ADD COLUMN anti_snipe_seconds INTEGER NOT NULL DEFAULT 120 CHECK (anti_snipe_seconds BETWEEN 0 AND 900);

-- 3. Participation is keyed to a customer account, not to a phone number: the auction surface may not collect
--    phone, address or identity data before the owner has confirmed a winner. tariff_id is NOT NULL because the
--    fee rules are agreed at join time, which is the only instant that can pin them fairly.
CREATE TABLE IF NOT EXISTS auction_participation (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id),
  customer_id TEXT NOT NULL REFERENCES customers(id),
  tariff_id TEXT NOT NULL REFERENCES auction_tariffs(tariff_id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','withdrawn','disqualified')),
  deposit_status TEXT NOT NULL DEFAULT 'none' CHECK (deposit_status IN ('none','held','credited','refunded','capture_pending')),
  entry_fee_rial INTEGER NOT NULL DEFAULT 0 CHECK (entry_fee_rial >= 0),
  deposit_rial INTEGER NOT NULL DEFAULT 0 CHECK (deposit_rial >= 0),
  joined_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (product_id, customer_id)
);

CREATE INDEX IF NOT EXISTS auction_participation_product ON auction_participation(product_id, status);
CREATE INDEX IF NOT EXISTS auction_participation_customer ON auction_participation(customer_id, joined_at DESC);

-- 4. Bids. Amounts are rial integers so a bid can never carry a fraction of currency.
CREATE TABLE IF NOT EXISTS auction_bids (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id),
  customer_id TEXT NOT NULL REFERENCES customers(id),
  participation_id TEXT NOT NULL REFERENCES auction_participation(id),
  amount_rial INTEGER NOT NULL CHECK (amount_rial > 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','outbid','withdrawn','void')),
  placed_at INTEGER NOT NULL,
  closes_at_overridden INTEGER,
  idempotency_hash TEXT,
  UNIQUE (product_id, idempotency_hash)
);

CREATE INDEX IF NOT EXISTS auction_bids_leader ON auction_bids(product_id, status, amount_rial DESC, placed_at DESC);
CREATE INDEX IF NOT EXISTS auction_bids_customer ON auction_bids(customer_id, placed_at DESC);

-- Exactly one live leader per lot, and at most one live bid per customer per lot. Two partial unique indexes
-- state this without a bookkeeping table that could drift from the rows it describes.
CREATE UNIQUE INDEX IF NOT EXISTS auction_bids_single_leader ON auction_bids(product_id) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS auction_bids_single_per_customer ON auction_bids(product_id, customer_id) WHERE status = 'active';

-- A voided or withdrawn bid is a ledger fact and may not be edited into something else.
CREATE TRIGGER IF NOT EXISTS auction_bids_terminal_status_immutable
BEFORE UPDATE OF status ON auction_bids
WHEN OLD.status IN ('void','withdrawn') AND NEW.status <> OLD.status
BEGIN
  SELECT RAISE(ABORT, 'a withdrawn or void bid cannot be revived');
END;

-- 5. The owner decision. The highest bid only proposes a winner; the row stays in awaiting_owner_decision until
--    the owner records a verdict, and a verdict cannot silently move to a different bidder.
CREATE TABLE IF NOT EXISTS auction_results (
  product_id TEXT PRIMARY KEY REFERENCES products(id),
  state TEXT NOT NULL CHECK (state IN ('awaiting_owner_decision','confirmed','rejected','cancelled','defaulted')),
  proposed_bid_id TEXT REFERENCES auction_bids(id),
  proposed_customer_id TEXT NOT NULL REFERENCES customers(id),
  proposed_amount_rial INTEGER NOT NULL CHECK (proposed_amount_rial > 0),
  reserve_met INTEGER CHECK (reserve_met IS NULL OR reserve_met IN (0,1)),
  proposed_at INTEGER NOT NULL,
  decided_at INTEGER,
  decision_note TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1)
);

-- A verdict is final, with one exception the Owner needs operationally: a confirmed winner who never pays moves
-- the lot to defaulted. The proposal itself — which bid, which customer, for how much — is frozen either way, so
-- a decision can never be re-pointed at a different bidder after the fact.
CREATE TRIGGER IF NOT EXISTS auction_results_decision_final
BEFORE UPDATE ON auction_results
WHEN OLD.decided_at IS NOT NULL
  AND (
    NEW.proposed_bid_id IS NOT OLD.proposed_bid_id
    OR NEW.proposed_customer_id IS NOT OLD.proposed_customer_id
    OR NEW.proposed_amount_rial IS NOT OLD.proposed_amount_rial
    OR NOT (NEW.state = OLD.state OR (OLD.state = 'confirmed' AND NEW.state = 'defaulted'))
  )
BEGIN
  SELECT RAISE(ABORT, 'a recorded owner decision is final; correct it with a new settlement record');
END;

-- A proposal may be re-ranked only while nobody has decided yet.
CREATE TRIGGER IF NOT EXISTS auction_results_proposal_frozen_after_decision
BEFORE UPDATE OF proposed_bid_id, proposed_customer_id, proposed_amount_rial ON auction_results
WHEN OLD.decided_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'the proposal behind a decided outcome is immutable');
END;

-- 6. Settlement records. amounts arrive from the fee engine as exact integers; the JSON columns keep the inputs
--    and the full output so any later auditor can recompute and compare, and record_fingerprint ties the two.
CREATE TABLE IF NOT EXISTS settlements (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id),
  customer_id TEXT NOT NULL REFERENCES customers(id),
  participation_id TEXT NOT NULL REFERENCES auction_participation(id),
  tariff_id TEXT NOT NULL REFERENCES auction_tariffs(tariff_id),
  engine_version TEXT NOT NULL CHECK (length(engine_version) BETWEEN 1 AND 32),
  stage TEXT NOT NULL CHECK (stage IN ('pre-entry','open','proposed','confirmed','not-winner','rejected','cancelled','defaulted')),
  inputs_json TEXT NOT NULL CHECK (json_valid(inputs_json)),
  record_json TEXT NOT NULL CHECK (json_valid(record_json)),
  record_fingerprint TEXT NOT NULL CHECK (length(record_fingerprint) = 64 AND record_fingerprint GLOB '[0-9a-f][0-9a-f]*'),
  buyer_payable_rial INTEGER CHECK (buyer_payable_rial IS NULL OR buyer_payable_rial >= 0),
  refundable_rial INTEGER CHECK (refundable_rial IS NULL OR refundable_rial >= 0),
  seller_net_rial INTEGER CHECK (seller_net_rial IS NULL OR seller_net_rial >= 0),
  final_invoice INTEGER NOT NULL DEFAULT 0 CHECK (final_invoice IN (0,1)),
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS settlements_customer ON settlements(customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS settlements_product ON settlements(product_id, created_at DESC);

-- One final invoice per customer per lot. Recalculating is allowed and appends a row; billing twice is not.
CREATE UNIQUE INDEX IF NOT EXISTS settlements_single_final_invoice ON settlements(product_id, customer_id) WHERE final_invoice = 1;

CREATE TRIGGER IF NOT EXISTS settlements_immutable_update
BEFORE UPDATE ON settlements
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'a settlement record is immutable');
END;

CREATE TRIGGER IF NOT EXISTS settlements_immutable_delete
BEFORE DELETE ON settlements
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'a settlement record is immutable');
END;

-- No invoice may exist for an outcome the owner has not confirmed.
CREATE TRIGGER IF NOT EXISTS settlements_require_confirmed_outcome
BEFORE INSERT ON settlements
WHEN NEW.final_invoice = 1
  AND COALESCE((SELECT state FROM auction_results WHERE product_id = NEW.product_id), '') <> 'confirmed'
BEGIN
  SELECT RAISE(ABORT, 'a final invoice requires a confirmed auction outcome');
END;

-- 7. The money ledger reconcileSettlement() reads. Every row is one capture or one refund against one pair.
CREATE TABLE IF NOT EXISTS settlement_ledger (
  id TEXT PRIMARY KEY,
  settlement_id TEXT REFERENCES settlements(id),
  product_id TEXT NOT NULL REFERENCES products(id),
  customer_id TEXT NOT NULL REFERENCES customers(id),
  kind TEXT NOT NULL CHECK (kind IN ('entry','deposit','buyer')),
  direction TEXT NOT NULL CHECK (direction IN ('capture','refund')),
  amount_rial INTEGER NOT NULL CHECK (amount_rial > 0),
  provider_reference TEXT,
  idempotency_key_hash TEXT NOT NULL UNIQUE,
  recorded_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS settlement_ledger_pair ON settlement_ledger(product_id, customer_id, kind, direction);

-- The two rules the Owner stated about money are enforced here rather than trusted to the caller.
CREATE TRIGGER IF NOT EXISTS settlement_ledger_entry_fee_not_refundable
BEFORE INSERT ON settlement_ledger
WHEN NEW.kind = 'entry' AND NEW.direction = 'refund'
BEGIN
  SELECT RAISE(ABORT, 'the entry fee is not refundable');
END;

CREATE TRIGGER IF NOT EXISTS settlement_ledger_deposit_refund_bounded
BEFORE INSERT ON settlement_ledger
WHEN NEW.kind = 'deposit' AND NEW.direction = 'refund'
  AND COALESCE((
    SELECT SUM(amount_rial) FROM settlement_ledger
    WHERE product_id = NEW.product_id AND customer_id = NEW.customer_id
      AND kind = 'deposit' AND direction = 'refund'
  ), 0) + NEW.amount_rial > COALESCE((
    SELECT deposit_rial FROM auction_participation
    WHERE product_id = NEW.product_id AND customer_id = NEW.customer_id
  ), 0)
BEGIN
  SELECT RAISE(ABORT, 'a deposit cannot be refunded beyond the amount held');
END;
