import { audit } from './audit.js';
import { HttpError } from './validation.js';
import {
  accountCard, accountEmail, applyStatus, listAccounts, validateCustomerStatus
} from './customer-admin-store.js';

// HTTP surface for customer accounts (Phase F4). Request shape, access control and audit only; the rules about what an
// Owner may see and write live in customer-admin-store.js.
//
// This is an Owner-side surface and inherits handleAdmin's session, Origin and CSRF checks. It deliberately is *not*
// gated by the `customer_accounts` operational switch, which is the one place this module departs from the fulfilment
// panel. That switch closes the door from outside: with it off, a customer cannot sign in. The Owner's reason to open
// this panel is precisely to deal with accounts that already exist — to suspend one that abused the shop and then
// close the capability, or to review who registered before deciding. A panel that disappeared along with the switch
// would leave no way to do that, and the writes here cannot create an account or grant access to anything.
//
// Two shapes of answer are kept apart everywhere: an account that does not exist is a 404, and an account store that
// was never migrated is a 503 that says so. Telling the Owner "you have no customers" when the migration is missing
// would be the worst possible answer to give about personal data.

const CARD_ROUTE = /^\/([A-Za-z0-9_-]{1,80})$/;
const STATUS_ROUTE = /^\/([A-Za-z0-9_-]{1,80})\/status$/;
const REVEAL_ROUTE = /^\/([A-Za-z0-9_-]{1,80})\/reveal-email$/;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

async function readJson(request, maxBytes = 8 * 1024) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') || '')) throw new HttpError(415, 'Content-Type must be application/json');
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) throw new HttpError(413, 'Request body is too large');
  let body;
  try { body = JSON.parse(text); } catch (_) { throw new HttpError(400, 'Request body is invalid JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Request body must be an object');
  return body;
}

const customerId = (raw) => {
  const value = String(raw || '');
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(value)) throw new HttpError(400, 'Customer id is invalid');
  return value;
};

// One unavailable store answer, phrased once, so no route here can quietly fall back to an empty list.
const unavailable = (read) => json({ error: 'Customer accounts are unavailable', reason: read.reason }, 503);

export async function handleAdminCustomers(request, env, url) {
  const method = request.method;
  const path = url.pathname.slice('/api/admin/customers'.length);

  if (method === 'GET' && path === '') {
    const limit = url.searchParams.get('limit');
    const list = await listAccounts(env, limit == null ? {} : { limit });
    if (list.available === false) return unavailable(list);
    return json(list);
  }

  const statusMatch = STATUS_ROUTE.exec(path);
  if (statusMatch && method === 'POST') {
    const id = customerId(statusMatch[1]);
    const { status } = validateCustomerStatus(await readJson(request));
    const result = await applyStatus(env, id, status);
    if (!result) return json({ error: 'Not found' }, 404);
    // An unchanged status writes nothing, so it records nothing: the audit trail then holds one line per account that
    // actually changed hands, the same replay rule the fulfilment and media surfaces keep.
    if (result.changed) await audit(env, 'customer.status.update', 'customer', id);
    return json(result);
  }

  // The only response in this panel that carries a whole address, and the only way to get one. `confirm` is required so
  // the click is deliberate, and the disclosure is audited every time it succeeds — a reveal is the act worth a record,
  // whether or not the Owner then writes anything. The address goes to the panel response and nowhere else.
  const revealMatch = REVEAL_ROUTE.exec(path);
  if (revealMatch && method === 'POST') {
    const body = await readJson(request, 2 * 1024);
    if (body.confirm !== true) throw new HttpError(400, 'Revealing a customer email must be confirmed');
    const id = customerId(revealMatch[1]);
    const found = await accountEmail(env, id);
    if (found && found.available === false) return unavailable(found);
    if (!found) return json({ error: 'Not found' }, 404);
    await audit(env, 'customer.email.reveal', 'customer', id);
    return json({ id, email: found.email });
  }

  const cardMatch = CARD_ROUTE.exec(path);
  if (cardMatch && method === 'GET') {
    const id = customerId(cardMatch[1]);
    const card = await accountCard(env, id);
    if (card && card.available === false) return unavailable(card);
    if (!card) return json({ error: 'Not found' }, 404);
    return json(card);
  }

  throw new HttpError(404, 'Not found');
}
