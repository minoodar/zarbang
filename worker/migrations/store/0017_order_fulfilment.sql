PRAGMA foreign_keys = ON;

-- Phase P2 — order fulfilment after a confirmed winner (local-only, not applied to any deployed database).
--
-- 0010 left the door open for exactly this file: delivery details "belong to a later stage and only after an
-- owner-approved winner decision". Three tables and no money. Every figure a shipment implies stays in the
-- immutable settlements row this file only points at, because a second arithmetic path would create a second,
-- possibly incompatible, financial truth. The rules the Owner asked for are written here in SQL, not only in the
-- application, so a bug in the code cannot produce a duplicate order, a shipment for an unconfirmed bidder, or a
-- silently rewritten history:
--
--   1. One order per (lot, buyer), enforced by a UNIQUE constraint.
--   2. An order exists only for the customer the Owner confirmed on that lot, and only against that buyer's final
--      invoice. Both are BEFORE INSERT triggers that read auction_results and settlements.
--   3. Shipment states move forward only, and a closed order is immutable.
--   4. Personal delivery data lives in its own table so it is never reachable through an order list, and the
--      change history is append-only and holds no personal fields.
--
-- Every statement is CREATE TABLE/INDEX/TRIGGER IF NOT EXISTS, so applying this file twice changes nothing, and no
-- earlier migration is edited.

-- 1. The order itself. `state` is the shipment lifecycle; `settlement_id` and `record_fingerprint` are a reference
--    to the money record, never a copy of a number from it. A fingerprint is stored so a later recomputation in the
--    auction surface can be *compared* against what this order was built on; fulfilment only reports a mismatch.
CREATE TABLE IF NOT EXISTS fulfilment_orders (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id),
  customer_id TEXT NOT NULL REFERENCES customers(id),
  settlement_id TEXT NOT NULL REFERENCES settlements(id),
  record_fingerprint TEXT NOT NULL CHECK (length(record_fingerprint) = 64 AND record_fingerprint GLOB '[0-9a-f][0-9a-f]*'),
  state TEXT NOT NULL CHECK (state IN ('created', 'preparing', 'shipped', 'delivered', 'cancelled')),
  carrier TEXT,
  tracking_code TEXT,
  cancel_reason TEXT,
  shipped_at INTEGER,
  delivered_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  UNIQUE (product_id, customer_id)
);

CREATE INDEX IF NOT EXISTS fulfilment_orders_customer ON fulfilment_orders(customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS fulfilment_orders_state ON fulfilment_orders(state, created_at DESC);

-- 2. Delivery details, isolated from the order row so no list query can read them by accident. `source` records
--    who typed them: the buyer through their own session, or the Owner on the buyer's behalf after being told
--    elsewhere. Rows are updated in place because this is contact data for one shipment, not an event log; the
--    history of changes is written to fulfilment_events without copying any field from here.
CREATE TABLE IF NOT EXISTS fulfilment_delivery (
  order_id TEXT PRIMARY KEY REFERENCES fulfilment_orders(id),
  recipient_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  address TEXT NOT NULL,
  postal_code TEXT,
  city TEXT,
  note TEXT,
  source TEXT NOT NULL CHECK (source IN ('customer', 'owner')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1)
);

-- 3. The change history the Owner asked to see in the panel. Deliberately free of personal data: names, phones,
--    addresses and notes are never written here, only what happened, to which order, by whom in role, and the
--    carrier reference if one was entered. Append-only in both directions.
CREATE TABLE IF NOT EXISTS fulfilment_events (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES fulfilment_orders(id),
  actor TEXT NOT NULL CHECK (actor IN ('owner', 'customer', 'system')),
  kind TEXT NOT NULL CHECK (kind IN ('order.created', 'delivery.saved', 'order.preparing', 'order.shipped',
    'order.delivered', 'order.cancelled')),
  state_from TEXT,
  state_to TEXT,
  tracking_code TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS fulfilment_events_order ON fulfilment_events(order_id, created_at);

-- 4. An order may only be created for the buyer the Owner formally confirmed on that lot. The decision row is the
--    single source of that fact; a proposed-but-undecided winner, a rejected, cancelled or defaulted outcome, and
--    any customer other than the one the decision names are all refused here.
CREATE TRIGGER IF NOT EXISTS fulfilment_orders_insert_needs_confirmed_winner
BEFORE INSERT ON fulfilment_orders
FOR EACH ROW
WHEN (SELECT state FROM auction_results WHERE product_id = NEW.product_id) IS NOT 'confirmed'
  OR (SELECT proposed_customer_id FROM auction_results WHERE product_id = NEW.product_id) IS NOT NEW.customer_id
BEGIN
  SELECT RAISE(ABORT, 'a fulfilment order needs an owner-confirmed winner on this lot');
END;

-- 5. The order is tied to the final invoice of that same buyer on that same lot, so fulfilment can never be
--    pointed at another customer's settlement record or at a pre-billing computation.
CREATE TRIGGER IF NOT EXISTS fulfilment_orders_insert_needs_final_invoice
BEFORE INSERT ON fulfilment_orders
FOR EACH ROW
WHEN (SELECT final_invoice FROM settlements WHERE id = NEW.settlement_id) IS NOT 1
  OR (SELECT product_id FROM settlements WHERE id = NEW.settlement_id) IS NOT NEW.product_id
  OR (SELECT customer_id FROM settlements WHERE id = NEW.settlement_id) IS NOT NEW.customer_id
BEGIN
  SELECT RAISE(ABORT, 'a fulfilment order must reference the final invoice of the same buyer');
END;

-- 6. Shipment states move forward only. created and preparing may still be called off, a parcel that has left the
--    studio is not un-shipped, and delivered is terminal.
CREATE TRIGGER IF NOT EXISTS fulfilment_orders_state_forward_only
BEFORE UPDATE OF state ON fulfilment_orders
FOR EACH ROW
WHEN NEW.state IS NOT OLD.state
  AND NOT (
    (OLD.state = 'created' AND NEW.state IN ('preparing', 'cancelled'))
    OR (OLD.state = 'preparing' AND NEW.state IN ('shipped', 'cancelled'))
    OR (OLD.state = 'shipped' AND NEW.state = 'delivered')
  )
BEGIN
  SELECT RAISE(ABORT, 'a fulfilment order may only move forward: created to preparing, preparing to shipped, shipped to delivered, or cancelled before shipping');
END;

-- 7. A closed order is frozen in every column, so a delivered or cancelled shipment cannot be edited into a
--    different past. An open order may keep its carrier and tracking fields updated until it ships.
CREATE TRIGGER IF NOT EXISTS fulfilment_orders_closed_is_immutable
BEFORE UPDATE ON fulfilment_orders
FOR EACH ROW
WHEN OLD.state IN ('delivered', 'cancelled')
BEGIN
  SELECT RAISE(ABORT, 'a closed fulfilment order is immutable');
END;

-- 8. The money reference is chosen when the order is created and never repointed afterwards. If the buyer's
--    invoice is recomputed, the new record belongs to a new order lifecycle decision, not to this row.
CREATE TRIGGER IF NOT EXISTS fulfilment_orders_settlement_frozen
BEFORE UPDATE OF settlement_id, record_fingerprint, product_id, customer_id ON fulfilment_orders
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'the settlement a fulfilment order was created against is immutable');
END;

-- 9. A parcel is only handed to a carrier while the Owner's decision still stands. The decision row is normally
--    final, but 0013 allows confirmed to become defaulted, and a defaulted lot must not keep shipping.
CREATE TRIGGER IF NOT EXISTS fulfilment_orders_ship_needs_confirmed_winner
BEFORE UPDATE OF state ON fulfilment_orders
FOR EACH ROW
WHEN NEW.state IN ('shipped', 'delivered')
  AND (SELECT state FROM auction_results WHERE product_id = NEW.product_id) IS NOT 'confirmed'
BEGIN
  SELECT RAISE(ABORT, 'a fulfilment order only ships while the owner decision is confirmed');
END;

-- 10. Delivery details describe one order and are never silently re-parented.
CREATE TRIGGER IF NOT EXISTS fulfilment_delivery_order_frozen
BEFORE UPDATE OF order_id ON fulfilment_delivery
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'delivery details cannot be moved to another order');
END;

-- 11. Delivery details stop being editable the moment the parcel leaves, and a closed order keeps them forever as
--     the record of what was used.
CREATE TRIGGER IF NOT EXISTS fulfilment_delivery_frozen_after_dispatch
BEFORE UPDATE ON fulfilment_delivery
FOR EACH ROW
WHEN (SELECT state FROM fulfilment_orders WHERE id = OLD.order_id) IN ('shipped', 'delivered', 'cancelled')
BEGIN
  SELECT RAISE(ABORT, 'delivery details are frozen once the order has been dispatched or closed');
END;

CREATE TRIGGER IF NOT EXISTS fulfilment_delivery_needs_open_order
BEFORE INSERT ON fulfilment_delivery
FOR EACH ROW
WHEN (SELECT state FROM fulfilment_orders WHERE id = NEW.order_id) IN ('delivered', 'cancelled')
BEGIN
  SELECT RAISE(ABORT, 'delivery details need an open fulfilment order');
END;

-- 12. An order is evidence of a shipment the Owner made, so it is closed, never removed. Deleting it would also
--     orphan its history and its delivery record, which is the opposite of what a record is for.
CREATE TRIGGER IF NOT EXISTS fulfilment_orders_no_delete
BEFORE DELETE ON fulfilment_orders
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'a fulfilment order cannot be deleted');
END;

-- 13. The history is the Owner's evidence trail, so nothing may rewrite or remove a line — not the Owner and not a
--     future bug. A correction is a new event.
CREATE TRIGGER IF NOT EXISTS fulfilment_events_append_only_update
BEFORE UPDATE ON fulfilment_events
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'fulfilment history is append-only');
END;

CREATE TRIGGER IF NOT EXISTS fulfilment_events_append_only_delete
BEFORE DELETE ON fulfilment_events
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'fulfilment history is append-only');
END;
