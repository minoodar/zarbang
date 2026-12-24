PRAGMA foreign_keys = ON;

-- Phase P2 supplement — controlled erasure of a delivery record (local-only, not applied to any deployed database).
--
-- 0017 made an order permanent and its history append-only, but left fulfilment_delivery with no rule at all: a row
-- could simply be deleted, silently, at any moment in the lifecycle. That is the wrong shape for contact data. A
-- buyer's name, phone and address must be erasable once the parcel has been delivered or the order cancelled — after
-- that the shipment is finished and the address serves no purpose — while an order still on its way must not lose the
-- address it is being shipped to, and no erasure may be invisible.
--
-- So this file adds one table and six triggers, and edits nothing from 0017:
--
--   1. fulfilment_erasure is the tombstone. It records that an address was erased, when, by whom in role, and which
--      revision of the record was destroyed. It holds no field from that record, so the fact of the erasure is
--      provable without the data surviving in another column.
--   2. The tombstone and the deletion need each other: a delivery row cannot be deleted without its tombstone already
--      written, and a tombstone cannot be written for an order that still has an open shipment or has no address at
--      all. Both halves run in one D1 batch, so the write order is fixed rather than incidental.
--   3. The tombstone is itself append-only and undeletable, so an erasure cannot be un-recorded, and the order row and
--      its event history are untouched by any of this.
--
-- Every statement is CREATE TABLE/TRIGGER IF NOT EXISTS, so applying this file twice changes nothing.

-- 1. One erasure record per order. `delivery_revision` is the revision number the destroyed row carried, so the panel
--    can state how many times the address was rewritten before it was erased without keeping any of those versions.
CREATE TABLE IF NOT EXISTS fulfilment_erasure (
  order_id TEXT PRIMARY KEY REFERENCES fulfilment_orders(id),
  actor TEXT NOT NULL CHECK (actor = 'owner'),
  erased_at INTEGER NOT NULL,
  delivery_revision INTEGER NOT NULL CHECK (delivery_revision >= 1)
);

-- 2. An erasure may only be recorded once the shipment is over. The same order-state test is written twice on
--    purpose: once here, so a tombstone cannot be queued in advance for a live order, and once on the delete below,
--    so neither half can be reached without the other.
CREATE TRIGGER IF NOT EXISTS fulfilment_erasure_needs_closed_order
BEFORE INSERT ON fulfilment_erasure
WHEN (
  SELECT state FROM fulfilment_orders WHERE id = NEW.order_id
) NOT IN ('delivered', 'cancelled')
BEGIN
  SELECT RAISE(ABORT, 'a delivery record can only be erased once the order is delivered or cancelled');
END;

-- 3. There must be something to erase. Without this, a tombstone could be written for an order whose address was
--    already gone, turning "erased" into a claim the database cannot support.
CREATE TRIGGER IF NOT EXISTS fulfilment_erasure_needs_delivery_row
BEFORE INSERT ON fulfilment_erasure
WHEN NOT EXISTS (
  SELECT 1 FROM fulfilment_delivery WHERE order_id = NEW.order_id
)
BEGIN
  SELECT RAISE(ABORT, 'there is no delivery record to erase for this order');
END;

CREATE TRIGGER IF NOT EXISTS fulfilment_erasure_append_only_update
BEFORE UPDATE ON fulfilment_erasure
BEGIN
  SELECT RAISE(ABORT, 'a fulfilment erasure record cannot be changed');
END;

CREATE TRIGGER IF NOT EXISTS fulfilment_erasure_append_only_delete
BEFORE DELETE ON fulfilment_erasure
BEGIN
  SELECT RAISE(ABORT, 'a fulfilment erasure record cannot be removed');
END;

-- 4. Deleting an address without its tombstone is impossible, so no code path — this project's or a mistaken manual
--    one — can make personal data disappear without leaving the record behind.
CREATE TRIGGER IF NOT EXISTS fulfilment_delivery_delete_needs_erasure
BEFORE DELETE ON fulfilment_delivery
WHEN NOT EXISTS (
  SELECT 1 FROM fulfilment_erasure WHERE order_id = OLD.order_id
)
BEGIN
  SELECT RAISE(ABORT, 'a delivery record can only be erased through its erasure record');
END;

CREATE TRIGGER IF NOT EXISTS fulfilment_delivery_delete_needs_closed_order
BEFORE DELETE ON fulfilment_delivery
WHEN (
  SELECT state FROM fulfilment_orders WHERE id = OLD.order_id
) NOT IN ('delivered', 'cancelled')
BEGIN
  SELECT RAISE(ABORT, 'a delivery record can only be erased once the order is delivered or cancelled');
END;
