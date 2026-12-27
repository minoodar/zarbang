import { HttpError } from './validation.js';
import { randomToken } from './security.js';

// Persistence and read-models for order fulfilment (Phase P2). Two rules hold this module together.
//
// First: no arithmetic. Not one figure is derived here. An order stores only the id and the record fingerprint of
// the immutable settlements row it was created against, so fulfilment can report whether that record still matches
// what the order was built on, but it can never become a second place where a final figure is worked out. The
// money truth stays in worker/src/auction-fees.js behind worker/src/auction-store.js.
//
// Second: the important rules are enforced by the database (worker/migrations/store/0017_order_fulfilment.sql and
// 0018_fulfilment_delivery_erasure.sql) and translated here, not re-implemented here and trusted. The checks below
// exist to answer with a useful message before the write is attempted; the triggers exist so that a code path this
// file does not know about — or a bug in this file — still cannot create a duplicate order, ship an unconfirmed
// winner, rewrite history, or make an address disappear without a record of it.
//
// Personal delivery data lives in fulfilment_delivery and is deliberately absent from every list query and from
// audit_log (which has no column for it even if someone tried). It leaves the database only through the recorded
// erasure in eraseDelivery below, which is the one place this file deletes a row.

const ORDER_STATES = Object.freeze(['created', 'preparing', 'shipped', 'delivered', 'cancelled']);
const OPEN_STATES = Object.freeze(['created', 'preparing']);
// The shipment is over in these two states, which is what lets 0018 erase the address it was built on.
const CLOSED_STATES = Object.freeze(['delivered', 'cancelled']);

// The only moves 0017 allows, stated once so the panel and the database agree on the vocabulary.
const TRANSITIONS = Object.freeze({
  created: Object.freeze({ preparing: 'order.preparing', cancelled: 'order.cancelled' }),
  preparing: Object.freeze({ shipped: 'order.shipped', cancelled: 'order.cancelled' }),
  shipped: Object.freeze({ delivered: 'order.delivered' })
});

const INTEGRITY_CONFLICTS = [
  [/UNIQUE constraint failed: fulfilment_orders\.product_id, fulfilment_orders\.customer_id/i, 'An order already exists for this buyer and lot'],
  [/a fulfilment order needs an owner-confirmed winner/i, 'An order can only be created for the winner the owner confirmed'],
  [/a fulfilment order must reference the final invoice of the same buyer/i, 'The settlement record named for this order is not the final invoice of this buyer'],
  [/may only move forward/i, 'That change would move the shipment backwards'],
  [/a closed fulfilment order is immutable/i, 'A delivered or cancelled order can no longer be changed'],
  [/only ships while the owner decision is confirmed/i, 'The owner decision no longer confirms this winner'],
  [/delivery details are frozen once the order has been dispatched/i, 'Delivery details are frozen once the order has been dispatched'],
  [/delivery details need an open fulfilment order/i, 'Delivery details need an order that is still open'],
  [/delivery details cannot be moved to another order/i, 'Delivery details cannot be moved to another order'],
  [/fulfilment history is append-only/i, 'The fulfilment history cannot be changed'],
  [/can only be erased once the order is delivered or cancelled/i, 'Delivery details can only be erased once the order is delivered or cancelled'],
  [/can only be erased through its erasure record/i, 'Delivery details can only be erased through their erasure record'],
  [/there is no delivery record to erase/i, 'There is no delivery record to erase for this order'],
  [/a fulfilment erasure record cannot be (?:changed|removed)/i, 'The erasure record itself is permanent']
];

function translate(error) {
  if (error instanceof HttpError) return error;
  const text = String((error && error.message) || '');
  for (const [pattern, message] of INTEGRITY_CONFLICTS) {
    if (pattern.test(text)) return new HttpError(409, message);
  }
  return error;
}

function must(condition, status, message) {
  if (!condition) throw new HttpError(status, message);
  return condition;
}

const orderId = () => `ful-${randomToken(12)}`;
const eventId = () => `fulev-${randomToken(12)}`;

function shapeOrder(row) {
  return {
    orderId: row.id,
    productId: row.product_id,
    customerId: row.customer_id,
    settlementId: row.settlement_id,
    recordFingerprint: row.record_fingerprint,
    state: row.state,
    carrier: row.carrier,
    trackingCode: row.tracking_code,
    cancelReason: row.cancel_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    shippedAt: row.shipped_at,
    deliveredAt: row.delivered_at,
    revision: row.revision
  };
}

function shapeDelivery(row) {
  return {
    recipientName: row.recipient_name,
    phone: row.phone,
    address: row.address,
    postalCode: row.postal_code,
    city: row.city,
    note: row.note,
    source: row.source,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revision: row.revision
  };
}

// What an erasure says is only that a record existed, how many times it had been rewritten, and when it was destroyed.
// No column of fulfilment_erasure can hold a name, a phone number or an address.
function shapeErasure(row) {
  return { actor: row.actor, erasedAt: row.erased_at, deliveryRevision: row.delivery_revision };
}

// A list row is the widest surface personal data could leak through, so it selects the order columns by name and
// only ever reports delivery as a boolean. Nothing joins fulfilment_delivery into a list query.
function shapeListItem(row) {
  return {
    ...shapeOrder(row),
    productTitle: row.product_title,
    hasDelivery: Number(row.delivery_rows) > 0,
    settlementMatches: row.current_fingerprint === row.record_fingerprint
  };
}

const LIST_SELECT = `SELECT o.id, o.product_id, o.customer_id, o.settlement_id, o.record_fingerprint, o.state,
  o.carrier, o.tracking_code, o.cancel_reason, o.created_at, o.updated_at, o.shipped_at, o.delivered_at, o.revision,
  p.title AS product_title, s.record_fingerprint AS current_fingerprint,
  (SELECT COUNT(*) FROM fulfilment_delivery d WHERE d.order_id = o.id) AS delivery_rows
  FROM fulfilment_orders o JOIN products p ON p.id = o.product_id JOIN settlements s ON s.id = o.settlement_id`;

async function orderById(env, { orderId: id, customerId = null }) {
  const row = customerId == null
    ? await env.DB.prepare(`${LIST_SELECT} WHERE o.id = ?`).bind(id).first()
    : await env.DB.prepare(`${LIST_SELECT} WHERE o.id = ? AND o.customer_id = ?`).bind(id, customerId).first();
  return row || null;
}

async function orderFor(env, { productId, customerId }) {
  return env.DB.prepare(`${LIST_SELECT} WHERE o.product_id = ? AND o.customer_id = ?`).bind(productId, customerId).first();
}

async function finalInvoice(env, { productId, customerId }) {
  return env.DB.prepare('SELECT id, record_fingerprint FROM settlements WHERE product_id = ? AND customer_id = ? AND final_invoice = 1')
    .bind(productId, customerId).first();
}

async function addEvent(env, statements, { orderRowId, actor, kind, stateFrom, stateTo, trackingCode = null, now }) {
  statements.push(env.DB.prepare(`INSERT INTO fulfilment_events(id, order_id, actor, kind, state_from, state_to, tracking_code, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(eventId(), orderRowId, actor, kind, stateFrom, stateTo, trackingCode, now));
  return statements;
}

// Creating the order is the one write with a genuine race in it: the Owner pressing a button twice, or a retried
// request. The UNIQUE pair in 0017 makes the second insert impossible, and this function turns that rejection into
// the answer the caller already wanted — the existing order, marked as a replay — so an idempotent client sees the
// same order both times instead of a conflict.
export async function createOrder(env, { productId, customerId }, { now = Date.now() } = {}) {
  const decision = await env.DB.prepare('SELECT state, proposed_customer_id FROM auction_results WHERE product_id = ?')
    .bind(productId).first();
  must(decision, 409, 'No winner has been proposed for this auction yet');
  must(decision.state === 'confirmed', 409, `An order needs a confirmed winner; this lot is recorded as ${decision.state}`);
  must(decision.proposed_customer_id === customerId, 409, 'The confirmed winner of this lot is a different customer');

  const invoice = await finalInvoice(env, { productId, customerId });
  must(invoice, 409, 'No final invoice has been issued for this winner yet');

  const id = orderId();
  const statements = [
    env.DB.prepare(`INSERT INTO fulfilment_orders(id, product_id, customer_id, settlement_id, record_fingerprint,
      state, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, 'created', ?, ?, 1)`)
      .bind(id, productId, customerId, invoice.id, invoice.record_fingerprint, now, now)
  ];
  await addEvent(env, statements, { orderRowId: id, actor: 'owner', kind: 'order.created', stateFrom: null, stateTo: 'created', now });
  try {
    await env.DB.batch(statements);
  } catch (error) {
    const raced = /UNIQUE constraint failed: fulfilment_orders\.product_id, fulfilment_orders\.customer_id/i
      .test(String((error && error.message) || '')) ? await orderFor(env, { productId, customerId }) : null;
    if (raced) return { order: shapeListItem(raced), replay: true };
    throw translate(error);
  }
  const stored = await orderFor(env, { productId, customerId });
  must(stored, 500, 'The order was written but could not be read back');
  return { order: shapeListItem(stored), replay: false };
}

export async function listOrders(env, { state = null, customerId = null, limit = 200 } = {}) {
  const params = [];
  let where = '';
  if (state) { where = 'WHERE o.state = ?'; params.push(state); }
  if (customerId) { where = where ? `${where} AND o.customer_id = ?` : 'WHERE o.customer_id = ?'; params.push(customerId); }
  params.push(Math.min(Math.max(Number(limit) || 1, 1), 500));
  const rows = await env.DB.prepare(`${LIST_SELECT} ${where} ORDER BY o.updated_at DESC LIMIT ?`).bind(...params).all();
  return (rows.results || []).map(shapeListItem);
}

// The winners this Owner is allowed to build an order for, read from the auction's own decision row rather than from a
// second list of anything. Two facts decide what the panel may offer: whether that buyer's final invoice exists yet,
// and whether an order already covers the pair — the same two rules 0017 enforces as triggers. Reporting them here
// turns a rejected keystroke into a sentence the Owner can act on. No figure of the auction crosses this read: the sum
// a bid was proposed for and the invoice it produced stay on the settlement record, and fulfilment must not become a
// second place where such a number is displayed.
const CANDIDATE_SELECT = `SELECT r.product_id, r.proposed_customer_id, p.title AS product_title,
  (SELECT s.id FROM settlements s WHERE s.product_id = r.product_id
    AND s.customer_id = r.proposed_customer_id AND s.final_invoice = 1) AS settlement_id,
  (SELECT COUNT(*) FROM fulfilment_orders o WHERE o.product_id = r.product_id
    AND o.customer_id = r.proposed_customer_id) AS order_rows
  FROM auction_results r JOIN products p ON p.id = r.product_id
  WHERE r.state = 'confirmed' ORDER BY r.decided_at DESC LIMIT 200`;

export async function listCandidates(env) {
  const rows = await env.DB.prepare(CANDIDATE_SELECT).all();
  return (rows.results || []).map((row) => ({
    productId: row.product_id,
    productTitle: row.product_title,
    customerId: row.proposed_customer_id,
    settlementId: row.settlement_id || null,
    hasOrder: Number(row.order_rows) > 0
  }));
}

export async function orderHistory(env, { id, customerId = null, includeDelivery = false }) {
  const row = await orderById(env, { orderId: id, customerId });
  if (!row) return null;
  const [events, delivery, erasure] = await Promise.all([
    env.DB.prepare('SELECT id, actor, kind, state_from, state_to, tracking_code, created_at FROM fulfilment_events WHERE order_id = ? ORDER BY created_at ASC, rowid ASC')
      .bind(row.id).all(),
    includeDelivery
      ? env.DB.prepare('SELECT * FROM fulfilment_delivery WHERE order_id = ?').bind(row.id).first()
      : Promise.resolve(null),
    includeDelivery
      ? env.DB.prepare('SELECT actor, erased_at, delivery_revision FROM fulfilment_erasure WHERE order_id = ?').bind(row.id).first()
      : Promise.resolve(null)
  ]);
  return {
    order: shapeListItem(row),
    delivery: delivery ? shapeDelivery(delivery) : null,
    erasure: erasure ? shapeErasure(erasure) : null,
    events: (events.results || []).map((event) => ({
      id: event.id, actor: event.actor, kind: event.kind, stateFrom: event.state_from,
      stateTo: event.state_to, trackingCode: event.tracking_code, createdAt: event.created_at
    }))
  };
}

// Delivery details are captured only against an order that exists, and an order only exists once the Owner has
// confirmed the winner — that is what the 0017 insert trigger guarantees. On top of that, the address stops being
// editable the moment the parcel leaves, so what the Owner shipped to stays knowable afterwards.
export async function saveDelivery(env, { id, customerId = null, actor, fields }, { now = Date.now() } = {}) {
  const row = await orderById(env, { orderId: id, customerId });
  must(row, 404, 'Not found');
  must(OPEN_STATES.includes(row.state), 409, 'Delivery details are frozen once the order has been dispatched');
  const existing = await env.DB.prepare('SELECT * FROM fulfilment_delivery WHERE order_id = ?').bind(row.id).first();
  const statements = [existing
    ? env.DB.prepare(`UPDATE fulfilment_delivery SET recipient_name = ?, phone = ?, address = ?, postal_code = ?,
      city = ?, note = ?, source = ?, updated_at = ?, revision = revision + 1 WHERE order_id = ?`)
      .bind(fields.recipientName, fields.phone, fields.address, fields.postalCode, fields.city, fields.note, actor, now, row.id)
    : env.DB.prepare(`INSERT INTO fulfilment_delivery(order_id, recipient_name, phone, address, postal_code, city,
      note, source, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`)
      .bind(row.id, fields.recipientName, fields.phone, fields.address, fields.postalCode, fields.city, fields.note, actor, now, now)];
  // The event says a delivery record was written and by whom in role. It carries no field from the record itself:
  // the history of changes must be readable without spreading an address across another table.
  await addEvent(env, statements, {
    orderRowId: row.id, actor, kind: 'delivery.saved', stateFrom: row.state, stateTo: row.state, now
  });
  try {
    await env.DB.batch(statements);
  } catch (error) {
    throw translate(error);
  }
  const stored = await env.DB.prepare('SELECT * FROM fulfilment_delivery WHERE order_id = ?').bind(row.id).first();
  return { delivery: shapeDelivery(stored), replaced: Boolean(existing) };
}

// Controlled erasure of a buyer's contact record (0018). Three things make this an erasure rather than a DELETE: the
// order must already be closed, so nothing in transit loses its address; the tombstone is written in the same batch as
// the deletion, so the act is recorded and cannot be un-recorded afterwards; and neither the order row nor its event
// history is touched, so the integrity rules from 0017 stay exactly as strong as they were.
export async function eraseDelivery(env, { id }, { now = Date.now() } = {}) {
  const row = await orderById(env, { orderId: id });
  must(row, 404, 'Not found');
  must(CLOSED_STATES.includes(row.state), 409, 'Delivery details can only be erased once the order is delivered or cancelled');
  const [delivery, recorded] = await Promise.all([
    env.DB.prepare('SELECT revision FROM fulfilment_delivery WHERE order_id = ?').bind(row.id).first(),
    env.DB.prepare('SELECT actor, erased_at, delivery_revision FROM fulfilment_erasure WHERE order_id = ?').bind(row.id).first()
  ]);
  // Erasing twice reports the first erasure rather than a conflict, so a retried request cannot fabricate a second
  // tombstone and an idempotent client gets the same answer both times.
  if (!delivery && recorded) return { erasure: shapeErasure(recorded), replay: true };
  must(delivery, 409, 'There is no delivery record to erase for this order');
  const statements = [
    env.DB.prepare('INSERT INTO fulfilment_erasure(order_id, actor, erased_at, delivery_revision) VALUES (?, ?, ?, ?)')
      .bind(row.id, 'owner', now, Number(delivery.revision) || 1),
    env.DB.prepare('DELETE FROM fulfilment_delivery WHERE order_id = ?').bind(row.id)
  ];
  try {
    await env.DB.batch(statements);
  } catch (error) {
    throw translate(error);
  }
  const tombstone = await env.DB.prepare('SELECT actor, erased_at, delivery_revision FROM fulfilment_erasure WHERE order_id = ?').bind(row.id).first();
  must(tombstone, 500, 'The erasure was recorded but could not be read back');
  must(!(await env.DB.prepare('SELECT order_id FROM fulfilment_delivery WHERE order_id = ?').bind(row.id).first()),
    500, 'The delivery record is still present after the erasure');
  return { erasure: shapeErasure(tombstone), replay: false };
}

export async function advanceOrder(env, { id, action, actor, carrier = null, trackingCode = null, cancelReason = null }, { now = Date.now() } = {}) {
  const row = await orderById(env, { orderId: id });
  must(row, 404, 'Not found');
  // The Owner asked for the state the order already holds. That is a no-op, not a conflict: two tabs, a double click,
  // or a panel that repaints late all arrive here with nothing to change. Answering 409 pushed the Owner to re-read the
  // row to learn what had already happened, and the reason rewrite below shows why refusing was also unsafe.
  if (row.state === action) return { order: shapeListItem(row), previousState: row.state, replay: true };
  const kind = TRANSITIONS[row.state] ? TRANSITIONS[row.state][action] : undefined;
  must(kind, 409, CLOSED_STATES.includes(row.state)
    ? `This order is already ${row.state}, and a closed shipment cannot move again`
    : `An order in state ${row.state} cannot be moved to ${action}`);
  const columns = ['state = ?', 'updated_at = ?', 'revision = revision + 1'];
  const values = [action, now];
  if (action === 'shipped') {
    columns.push('carrier = ?', 'tracking_code = ?', 'shipped_at = ?');
    values.push(carrier, trackingCode, now);
  }
  if (action === 'delivered') {
    columns.push('delivered_at = ?');
    values.push(now);
  }
  if (action === 'cancelled') {
    columns.push('cancel_reason = ?');
    values.push(cancelReason);
  }
  values.push(row.id);
  const statements = [env.DB.prepare(`UPDATE fulfilment_orders SET ${columns.join(', ')} WHERE id = ?`).bind(...values)];
  await addEvent(env, statements, {
    orderRowId: row.id, actor, kind, stateFrom: row.state, stateTo: action,
    trackingCode: action === 'shipped' ? trackingCode : null, now
  });
  try {
    await env.DB.batch(statements);
  } catch (error) {
    throw translate(error);
  }
  const updated = await orderById(env, { orderId: row.id });
  must(updated, 500, 'The order was changed but could not be read back');
  return { order: shapeListItem(updated), previousState: row.state, replay: false };
}

// Correcting the carrier reference on a parcel that has already left. The ship step is where these two values are
// first written, but a code is copied from a slip by hand, and 0017 deliberately freezes only the *closed* states, so
// an in-transit order is the one case where a wrong reference is still fixable rather than permanent.
//
// This writes no fulfilment_events row on purpose. The `kind` column is a fixed CHECK in 0017 and no later file may
// edit an earlier one, so inventing a history kind would mean rebuilding a table that is append-only by trigger — the
// same reason 0018 records an erasure in its own tombstone rather than in the timeline. The history keeps the
// reference exactly as it was first handed over, this row holds the current one, and the Owner-wide audit trail carries
// the act with its timestamp. What the panel must not do is imply the timeline shows this edit; it says where to look.
export async function updateTracking(env, { id, carrier, trackingCode }, { now = Date.now() } = {}) {
  const row = await orderById(env, { orderId: id });
  must(row, 404, 'Not found');
  must(row.state === 'shipped', 409, 'Only an order that has been handed to a carrier has a tracking reference to correct');
  const nextCarrier = carrier == null ? null : carrier;
  if (nextCarrier === (row.carrier || null) && trackingCode === (row.tracking_code || null)) {
    return { order: shapeListItem(row), changed: false };
  }
  const statements = [env.DB.prepare(`UPDATE fulfilment_orders
    SET carrier = ?, tracking_code = ?, updated_at = ?, revision = revision + 1 WHERE id = ?`)
    .bind(nextCarrier, trackingCode, now, row.id)];
  try {
    await env.DB.batch(statements);
  } catch (error) {
    throw translate(error);
  }
  const updated = await orderById(env, { orderId: row.id });
  must(updated, 500, 'The tracking reference was changed but could not be read back');
  return {
    order: shapeListItem(updated),
    changed: true,
    previous: { carrier: row.carrier || null, trackingCode: row.tracking_code || null }
  };
}

export const FULFILMENT_STATES = ORDER_STATES;
export const FULFILMENT_TRANSITIONS = TRANSITIONS;
