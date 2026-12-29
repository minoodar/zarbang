import { audit } from './audit.js';
import { advanceOrder, createOrder, eraseDelivery, listCandidates, listOrders, orderHistory, saveDelivery, updateTracking } from './fulfilment-store.js';
import { HttpError, requireString, validateDeliveryDetails, validateShipmentReference } from './validation.js';
import { opsState, requireOpsEnabled } from './ops-switches.js';

// HTTP surface for order fulfilment (Phase P2). Request shape, access control and audit only.
//
// Every mutating route on both sides sits behind the stored `order_fulfillment` switch as well as the customer
// ceiling flags, so a capability the Owner has not opened cannot move an order, save an address or ship a parcel.
// The two sides answer differently on purpose, matching what Phase P1 established: the Owner's own authenticated
// panel gets a 409 that names the switch, because a silent 404 there would hide a control the Owner can see on
// screen. A customer gets the same 404 the closed environment flag produces, so a closed capability and a
// non-existent resource cannot be told apart by someone probing the API.
//
// The Owner's reads are the exception and answer in either site mode, exactly as `purchase_settlement` does: the
// switch is a write kill, not a blinder. An order that a buyer already paid for has to stay readable while the
// site is coming soon again, and the personal data on those rows is reachable only behind the admin session, the
// same checks that guard every other admin screen. The customer's own reads stay behind the switch, because a
// closed capability must not answer a customer at all.

const DELIVERY_ACTIONS = Object.freeze(['preparing', 'shipped', 'delivered', 'cancelled']);
const DELIVERY_RATE = Object.freeze({ windowMs: 10 * 60_000, limit: 20, lockMs: 10 * 60_000 });

async function requireFulfilmentOpen(env) {
  const state = await opsState(env, 'order_fulfillment');
  if (!state.on) throw new HttpError(409, 'Order fulfilment is switched off in the operations panel');
}

const idField = (value, label = 'Identifier') => requireString(value, label, 1, 80);

// Carrier, tracking reference and cancellation reason all reach a screen that is not the Owner's, so all three are
// stripped of the marks that change how text displays before they are stored.
const shipmentField = (value, label, max, required = false) => validateShipmentReference(value, label, { min: 2, max, required });

async function readJson(request, maxBytes = 8 * 1024) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') || '')) throw new HttpError(415, 'Content-Type must be application/json');
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) throw new HttpError(413, 'Request body is too large');
  let body;
  try { body = JSON.parse(text); } catch (_) { throw new HttpError(400, 'Request body is invalid JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Request body must be an object');
  return body;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

// Buyer-side answers carry no seller-side accounting reference: which settlement record an order was built on, and
// the fingerprint of that record, are the Owner's integrity information. The buyer keeps the order, its state, their
// own delivery details and the carrier reference once it exists. The buyer's own invoice stays where it was computed,
// on the auction settlement route, rather than being second-guessed here.
function forCustomer(order) {
  const { customerId, settlementId, recordFingerprint, settlementMatches, ...rest } = order;
  return rest;
}

const AUDIT_BY_ACTION = Object.freeze({
  preparing: 'fulfilment.order.prepare',
  shipped: 'fulfilment.order.ship',
  delivered: 'fulfilment.order.deliver',
  cancelled: 'fulfilment.order.cancel'
});

async function applyStateChange(env, { id, body, actor }) {
  const action = idField(body.action, 'State change');
  if (!DELIVERY_ACTIONS.includes(action)) throw new HttpError(400, 'State change is invalid');
  const result = await advanceOrder(env, {
    id,
    action,
    actor,
    carrier: shipmentField(body.carrier, 'Carrier', 80),
    trackingCode: shipmentField(body.trackingCode, 'Tracking code', 80),
    cancelReason: shipmentField(body.cancelReason, 'Cancellation reason', 300)
  });
  // A replay changed no row and wrote no history line, so it is audited as nothing: the trail keeps exactly one entry
  // per change the Owner actually made, the same rule the order-create and address-erase routes follow.
  if (!result.replay) await audit(env, AUDIT_BY_ACTION[action], 'fulfilment', id);
  return result;
}

export async function handleAdminFulfilment(request, env, url) {
  const method = request.method;
  const path = url.pathname.slice('/api/admin/fulfilment'.length);

  // The Owner's three reads answer whether or not the switch is open, which is the settlement convention: a closed
  // capability must not hide the orders that already exist. Closing the site, or pinning this row shut during a
  // pause, is how an emergency stop is supposed to look — no new order and no shipment moves, while the list of
  // parcels already paid for stays readable. Every route below still sits behind the switch.
  if (method === 'GET') {
    if (path === '/orders') {
      const state = url.searchParams.get('state') || '';
      if (state && !['created', 'preparing', 'shipped', 'delivered', 'cancelled'].includes(state)) throw new HttpError(400, 'Order state filter is invalid');
      return json({ orders: await listOrders(env, { state: state || null }) });
    }
    if (path === '/candidates') {
      // Read from the auction's own decision row rather than from anything fulfilment keeps about winners, so the
      // candidate list and the database rule cannot drift apart. No amount crosses this route.
      return json({ candidates: await listCandidates(env) });
    }
    const detailMatch = path.match(/^\/orders\/([A-Za-z0-9_-]{1,80})$/);
    if (!detailMatch) throw new HttpError(404, 'Not found');
    const detail = await orderHistory(env, { id: idField(detailMatch[1], 'Order id'), includeDelivery: true });
    if (!detail) return json({ error: 'Not found' }, 404);
    return json(detail);
  }

  await requireFulfilmentOpen(env);

  if (method === 'POST' && path === '/orders') {
    const body = await readJson(request);
    const result = await createOrder(env, { productId: idField(body.productId, 'Product id'), customerId: idField(body.customerId, 'Customer id') });
    if (!result.replay) await audit(env, 'fulfilment.order.create', 'fulfilment', result.order.orderId);
    return json({ order: result.order, replay: result.replay }, result.replay ? 200 : 201);
  }

  const deliveryMatch = path.match(/^\/orders\/([A-Za-z0-9_-]{1,80})\/delivery$/);
  if (method === 'PUT' && deliveryMatch) {
    const id = idField(deliveryMatch[1], 'Order id');
    const body = await readJson(request);
    const result = await saveDelivery(env, { id, actor: 'owner', fields: validateDeliveryDetails(body) });
    // Only the opaque order id is audited. An audit row has no column for a name, phone or address, which is what
    // keeps "the Owner edited the address" provable without the change history becoming a copy of the personal data.
    await audit(env, 'fulfilment.delivery.save', 'fulfilment', id);
    return json(result);
  }
  // Erasure is Owner-side only: a buyer deleting their own address mid-cycle would remove the parcel's destination,
  // and 0018 makes an unrecorded deletion impossible, so this route is the only way a delivery record can disappear.
  if (method === 'DELETE' && deliveryMatch) {
    const eraseId = idField(deliveryMatch[1], 'Order id');
    const erased = await eraseDelivery(env, { id: eraseId });
    // A replay did nothing, so it records nothing: the audit trail then holds exactly one line per address that
    // actually disappeared, which is what makes it usable as evidence. Same rule as the order-create replay.
    if (!erased.replay) await audit(env, 'fulfilment.delivery.erase', 'fulfilment', eraseId);
    return json(erased);
  }
  const stateMatch = path.match(/^\/orders\/([A-Za-z0-9_-]{1,80})\/state$/);
  if (method === 'POST' && stateMatch) {
    const id = idField(stateMatch[1], 'Order id');
    const body = await readJson(request);
    return json(await applyStateChange(env, { id, body, actor: 'owner' }));
  }
  // Correcting the carrier reference is its own route rather than another value on /state: nothing about the
  // shipment's lifecycle changes here, and a write that moves an order and a write that fixes a typo should not
  // share one audit action. The database already refuses this on a closed order.
  const trackingMatch = path.match(/^\/orders\/([A-Za-z0-9_-]{1,80})\/tracking$/);
  if (method === 'POST' && trackingMatch) {
    const id = idField(trackingMatch[1], 'Order id');
    const body = await readJson(request);
    const result = await updateTracking(env, {
      id,
      carrier: shipmentField(body.carrier, 'Carrier', 80),
      trackingCode: shipmentField(body.trackingCode, 'Tracking code', 80, true)
    });
    // A reference that did not change wrote nothing, so it records nothing. One line per reference that actually
    // moved is what makes the trail usable as evidence — the same rule as the create and erasure replays.
    if (result.changed) await audit(env, 'fulfilment.tracking.update', 'fulfilment', id);
    return json(result);
  }
  throw new HttpError(404, 'Not found');
}

// `guards` is customer-auth.js's own set of primitives, handed in by index.js so this surface authenticates, verifies
// Origin and CSRF, reads the client address and throttles exactly the way the account and auction routes do.
export async function handleCustomerFulfilment(request, env, url, guards) {
  await guards.requireEnabled(env);
  const method = request.method;
  const path = url.pathname.slice('/api/customer/fulfilment'.length);
  const session = await guards.session(request, env);
  await requireOpsEnabled(env, 'order_fulfillment');

  if (method === 'GET' && path === '/orders') {
    const orders = await listOrders(env, { customerId: session.customer_id });
    return json({ orders: orders.map(forCustomer) });
  }
  const detailMatch = path.match(/^\/orders\/([A-Za-z0-9_-]{1,80})$/);
  if (method === 'GET' && detailMatch) {
    // Scoping the read by the session's own customer id is what makes another buyer's order indistinguishable from
    // one that never existed: the answer is the same 404 either way, and no id enumeration can widen it.
    const detail = await orderHistory(env, { id: idField(detailMatch[1], 'Order id'), customerId: session.customer_id, includeDelivery: true });
    if (!detail) return json({ error: 'Not found' }, 404);
    return json({ order: forCustomer(detail.order), delivery: detail.delivery, erasure: detail.erasure, events: detail.events });
  }
  const deliveryMatch = path.match(/^\/orders\/([A-Za-z0-9_-]{1,80})\/delivery$/);
  if (method === 'PUT' && deliveryMatch) {
    await guards.stateChange(request, env);
    const id = idField(deliveryMatch[1], 'Order id');
    const body = await readJson(request, 4 * 1024);
    const rateKey = await guards.rateKey(env, 'fulfilment-delivery', `${session.customer_id}:${id}`);
    await guards.assertUnlocked(env, rateKey);
    await guards.recordAttempt(env, rateKey, { windowMs: DELIVERY_RATE.windowMs, limit: DELIVERY_RATE.limit, lockMs: DELIVERY_RATE.lockMs });
    const result = await saveDelivery(env, {
      id,
      customerId: session.customer_id,
      actor: 'customer',
      fields: validateDeliveryDetails(body)
    });
    await audit(env, 'fulfilment.delivery.save', 'fulfilment', id);
    return json({ delivery: result.delivery, replaced: result.replaced }, result.replaced ? 200 : 201);
  }
  throw new HttpError(404, 'Not found');
}
