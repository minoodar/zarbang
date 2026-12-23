PRAGMA foreign_keys = ON;

-- Repair (local-only, not applied to any deployed database). 0013 refused to revive a bid that had already been
-- voided or withdrawn, but it left the other doors open: an outbid bid could be flipped back to active, a bid could
-- keep moving after a proposal had been recorded against it, and a proposal could be written that named a different
-- bidder or amount than the bid row it pointed at. Each of those lets a lot end with a leader the running never
-- produced, so the money the owner is asked to approve belongs to nobody who bid it.
--
-- The rules are additive and each is a plain CREATE TRIGGER IF NOT EXISTS, so applying this file twice changes
-- nothing, and dropping these three triggers restores exactly the 0013 behaviour. Nothing written before this point
-- is rewritten, and no earlier migration is edited.

-- 1. Leaving the running is final. A new bid may take the lead by becoming active on insert, which is what
--    placeBid does; an existing row that has stopped being the leader cannot restart the race. 0013 already refuses
--    this for a void or withdrawn bid under its own message, so this rule covers the remaining statuses and leaves
--    that wording untouched.
CREATE TRIGGER IF NOT EXISTS auction_bids_active_is_terminal
BEFORE UPDATE OF status ON auction_bids
WHEN NEW.status = 'active' AND OLD.status NOT IN ('active', 'void', 'withdrawn')
BEGIN
  SELECT RAISE(ABORT, 'a bid that left the running cannot be made active again');
END;

-- 2. The bid a proposal stands on is frozen. While an outcome names a bid, that row keeps its status, amount and
--    customer, so the proposal and the leader cannot drift apart while the Owner is deciding.
CREATE TRIGGER IF NOT EXISTS auction_bids_proposed_leader_immutable
BEFORE UPDATE ON auction_bids
WHEN EXISTS (
  SELECT 1 FROM auction_results
  WHERE product_id = OLD.product_id AND proposed_bid_id = OLD.id
)
BEGIN
  SELECT RAISE(ABORT, 'the bid behind a proposed auction outcome is immutable');
END;

-- 3. A proposal describes the bid it names, on both sides of the row.
CREATE TRIGGER IF NOT EXISTS auction_results_proposal_matches_bid
BEFORE INSERT ON auction_results
WHEN NEW.proposed_bid_id IS NOT NULL
  AND (COALESCE((SELECT customer_id FROM auction_bids WHERE id = NEW.proposed_bid_id), '') <> COALESCE(NEW.proposed_customer_id, '')
    OR COALESCE((SELECT amount_rial FROM auction_bids WHERE id = NEW.proposed_bid_id), -1) <> COALESCE(NEW.proposed_amount_rial, -1))
BEGIN
  SELECT RAISE(ABORT, 'a proposed winner must be the bid it names');
END;

-- A decided outcome is already frozen by 0013, so this rule speaks only to the window before the Owner decides.
CREATE TRIGGER IF NOT EXISTS auction_results_proposal_matches_bid_update
BEFORE UPDATE OF proposed_bid_id, proposed_customer_id, proposed_amount_rial ON auction_results
WHEN OLD.decided_at IS NULL
  AND NEW.proposed_bid_id IS NOT NULL
  AND (COALESCE((SELECT customer_id FROM auction_bids WHERE id = NEW.proposed_bid_id), '') <> COALESCE(NEW.proposed_customer_id, '')
    OR COALESCE((SELECT amount_rial FROM auction_bids WHERE id = NEW.proposed_bid_id), -1) <> COALESCE(NEW.proposed_amount_rial, -1))
BEGIN
  SELECT RAISE(ABORT, 'a proposed winner must be the bid it names');
END;
