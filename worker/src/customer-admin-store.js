import { maskEmail } from './masking.js';
import { HttpError } from './validation.js';

// Owner-side reads over the customer accounts (Phase F4). Two facts decide the whole shape of this file.
//
// First: a row of `customers` holds a real address and a password hash, so nothing here returns either one. The list
// and the card carry the masked address — the same mask the auction participant list uses, from masking.js — and a
// whole address is reachable only through the named, confirmed, audited act below. That is the rule the customer
// surface already lives by; this module does not invent a second one.
//
// Second: the account status is enforced at read time, not at login time. getCustomerSession() in customer-auth.js
// refuses a row whose status is not 'active', so suspending takes effect on the next request of a live session. The
// suspension write still revokes the stored sessions, because a session that survives only until the next request is
// a session that comes back to life the moment the account is reinstated — and an account suspended for abuse must
// not hand its old token cookie a second chance.
//
// No column is added, no table is created, and no fact that another store already owns is restated here: orders come
// from fulfilment-store and auction positions from auction-store, each reported as unavailable when its own migration
// has not been applied.

const CUSTOMER_COLUMNS = `id, email_normalized, display_name, status, created_at, updated_at, last_login_at,
  email_verified_at, terms_accepted_at, terms_version, terms_language`;

// The two states the Owner may write. 'pending' is absent on purpose: it means "waiting for the customer to verify an
// address and accept the terms", which is the customer's own act and has no administrator shortcut.
export const ADMIN_CUSTOMER_STATUSES = Object.freeze(['active', 'suspended']);

// One bounded read, like every other admin list in this panel. `truncated` is reported rather than hidden, so a panel
// that shows 200 of 5000 accounts says so instead of implying the list is complete.
export const CUSTOMER_LIST_MAX = 200;

// The two preconditions the database enforces by trigger (0009 for the verified address, 0010 for accepted terms).
// Checking them here turns a raised trigger into a sentence the Owner can act on.
const ACTIVATION_MISSING = (row) => [
  row.email_verified_at == null ? 'a verified email address' : '',
  row.terms_accepted_at == null ? 'an accepted terms version' : ''
].filter(Boolean).join(' and ');

function optionalInteger(value) {
  return value == null ? null : Number(value);
}

// The projection every customer read returns. `emailMasked` is the only address shape that ever leaves here, and
// `password_hash` is never in the column list at all, so a future edit cannot select it by accident.
function shapeAccount(row) {
  return {
    id: row.id,
    emailMasked: maskEmail(row.email_normalized),
    displayName: row.display_name || null,
    status: row.status,
    emailVerified: row.email_verified_at != null,
    verifiedAt: optionalInteger(row.email_verified_at),
    termsAcceptedAt: optionalInteger(row.terms_accepted_at),
    termsVersion: row.terms_version || null,
    termsLanguage: row.terms_language || null,
    canReactivate: ACTIVATION_MISSING(row) === '',
    createdAt: optionalInteger(row.created_at),
    updatedAt: optionalInteger(row.updated_at),
    lastLoginAt: optionalInteger(row.last_login_at)
  };
}

async function findAccount(env, id) {
  return env.DB.prepare(`SELECT ${CUSTOMER_COLUMNS} FROM customers WHERE id = ?`).bind(id).first();
}

// A missing `customers` table is a different answer from a customer list that happens to be empty: the first is a
// store that was never migrated, the second is a shop with no signups, and the panel has to tell the Owner which.
async function bounded(run) {
  try {
    return await run();
  } catch (error) {
    return { available: false, reason: String(error && error.message ? error.message : error).slice(0, 160) };
  }
}

export async function listAccounts(env, { limit = CUSTOMER_LIST_MAX } = {}) {
  const size = Math.min(Math.max(Number(limit) || 1, 1), CUSTOMER_LIST_MAX);
  return bounded(async () => {
    const rows = await env.DB.prepare(`SELECT ${CUSTOMER_COLUMNS} FROM customers ORDER BY created_at DESC, id DESC LIMIT ?`)
      .bind(size + 1).all();
    const found = rows.results || [];
    return {
      available: true,
      accounts: found.slice(0, size).map(shapeAccount),
      truncated: found.length > size,
      listMax: CUSTOMER_LIST_MAX,
      statuses: [...ADMIN_CUSTOMER_STATUSES]
    };
  });
}

// The card: the account row, its live session count, and the two surfaces an account can actually have money or a
// parcel on. Every companion read degrades on its own, so a store without the fulfilment migration still answers the
// account question instead of failing the whole card.
export async function accountCard(env, id) {
  const found = await bounded(async () => ({ row: await findAccount(env, id) }));
  if (found.available === false) return found;
  if (!found.row) return null;
  const account = shapeAccount(found.row);
  const sessions = await bounded(async () => {
    const counts = await env.DB.prepare(`SELECT COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN absolute_expires_at > ? THEN 1 ELSE 0 END), 0) AS live,
        MAX(last_seen_at) AS last_seen
      FROM customer_sessions WHERE customer_id = ? AND revoked_at IS NULL`).bind(Date.now(), id).first();
    return {
      available: true,
      live: Number(counts && counts.live) || 0,
      unreaped: Math.max(0, (Number(counts && counts.total) || 0) - (Number(counts && counts.live) || 0)),
      lastSeenAt: optionalInteger(counts && counts.last_seen)
    };
  });
  const orders = await bounded(async () => {
    const { listOrders } = await import('./fulfilment-store.js');
    return { available: true, orders: await listOrders(env, { customerId: id, limit: 20 }) };
  });
  const positions = await bounded(async () => {
    const { customerPositions } = await import('./auction-store.js');
    return { available: true, positions: await customerPositions(env, id) };
  });
  return { account, sessions, orders, positions };
}

// The one route that returns a whole address. Confirmed, single-subject, and audited by opaque id only: the address
// itself must never reach audit_log, which has no business holding personal data at all.
export async function accountEmail(env, id) {
  const found = await bounded(async () => ({ row: await env.DB.prepare('SELECT id, email_normalized FROM customers WHERE id = ?')
    .bind(id).first() }));
  if (found.available === false) return found;
  if (!found.row) return null;
  return { email: String(found.row.email_normalized || '') };
}

export function validateCustomerStatus(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Customer status change must be an object');
  if (Object.keys(input).some((key) => key !== 'status' && key !== 'confirm')) throw new HttpError(400, 'Customer status change contains unsupported fields');
  if (input.confirm !== true) throw new HttpError(400, 'Changing a customer status must be confirmed');
  const status = typeof input.status === 'string' ? input.status.trim() : '';
  if (!ADMIN_CUSTOMER_STATUSES.includes(status)) throw new HttpError(400, 'Customer status must be active or suspended');
  return { status, confirm: true };
}

// Write, then read back — the same contract every admin mutation in this panel keeps, so what the Owner sees is what
// the database holds rather than what the request asked for.
export async function applyStatus(env, id, status, { now = Date.now() } = {}) {
  const prior = await env.DB.prepare('SELECT id, status, email_verified_at, terms_accepted_at FROM customers WHERE id = ?')
    .bind(id).first();
  if (!prior) return null;
  if (prior.status === status) {
    return { changed: false, sessionsRevoked: false, account: shapeAccount(await findAccount(env, id)) };
  }
  if (status === 'active') {
    const missing = ACTIVATION_MISSING(prior);
    if (missing) throw new HttpError(409, 'Activating this account needs ' + missing);
  }
  if (status === 'suspended') {
    await env.DB.batch([
      env.DB.prepare('UPDATE customers SET status = ?, updated_at = ? WHERE id = ?').bind(status, now, id),
      env.DB.prepare('UPDATE customer_sessions SET revoked_at = ? WHERE customer_id = ? AND revoked_at IS NULL').bind(now, id)
    ]);
  } else {
    await env.DB.prepare('UPDATE customers SET status = ?, updated_at = ? WHERE id = ?').bind(status, now, id).run();
  }
  return { changed: true, sessionsRevoked: status === 'suspended', account: shapeAccount(await findAccount(env, id)) };
}
