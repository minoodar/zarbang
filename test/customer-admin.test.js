// Phase F4: the Owner's view of the customer accounts.
//
// Before this round the panel could describe a work, a collection, an auction lot and an order, but not the person
// behind them: `customers` was written by registration and read only by the customer's own session. These tests pin
// what that means in practice — the account list never carries a whole address, the whole address is one confirmed and
// audited act, a status write is limited to the two states the Owner may actually choose, suspension ends the
// customer's live sessions and does not give them back on reinstatement, and an account store that was never migrated
// is reported as unavailable rather than as nobody having signed up.
//
// Local evidence only: in-memory SQLite from the real store migrations, no network, no deployed D1, no Cloudflare
// resource, no publish, no push.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/src/index.js';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import { createSession } from '../worker/src/auth.js';
import { getCustomerSession } from '../worker/src/customer-auth.js';
import { keyedHash } from '../worker/src/security.js';
import { maskEmail } from '../worker/src/masking.js';
import { ADMIN_CUSTOMER_STATUSES, CUSTOMER_LIST_MAX } from '../worker/src/customer-admin-store.js';

const root = 'https://zarbang.test';
const storeMigrationUrl = new URL('../worker/migrations/store/', import.meta.url);
const storeMigrationNames = (await readdir(storeMigrationUrl)).filter((name) => name.endsWith('.sql')).sort();
const storeMigrationSql = new Map(await Promise.all(storeMigrationNames.map(async (name) =>
  [name, await readFile(new URL(name, storeMigrationUrl), 'utf8')])));

// Mirrors the private namespace in customer-auth.js:676 so a test can mint the same token hash a real login stores.
const SESSION_NAMESPACE = 'customer-session:';
// Never a real credential and never a real address; every value here is from RFC 2606/5737 space.
const SECRET_HASH = 'pbkdf2-sha256-customer-pepper-v1$100000$aW52YWxpZA$deadbeef';

function createEnv({ customerSurfaceLive = false } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of storeMigrationNames) db.exec(storeMigrationSql.get(name));
  const env = {
    DB: createSqliteD1(db),
    HASH_KEY: 'cust-admin-test-key-0123456789abcdef',
    CUSTOMER_PASSWORD_PEPPER: 'cust-admin-test-pepper-0123456789abcdefg',
    PUBLIC_ORIGIN: root,
    ENVIRONMENT: 'local',
    CREDENTIAL_KEYS_JSON: JSON.stringify({ v1: randomBytes(32).toString('base64') }),
    ENCRYPTION_KEY_VERSION: 'v1',
    EMAIL_KEYS_JSON: JSON.stringify({ v1: randomBytes(32).toString('base64') }),
    EMAIL_KEY_VERSION: 'v1',
    EMAIL_MODE: 'stub',
    ASSETS: { fetch: async () => new Response('{"error":"Not found"}', { status: 404 }) }
  };
  // The customer-facing ceiling is opened only for the test that has to walk in as a customer. The Owner's routes are
  // reached with the administrator session, and one test below is precisely that the panel keeps working while this
  // ceiling stays shut.
  if (customerSurfaceLive) {
    env.CUSTOMER_AUTH_ENABLED = 'true';
    env.CUSTOMER_EMAIL_ENABLED = 'true';
    env.CUSTOMER_REGISTRATION_ENABLED = 'true';
    // 0016 seeds every ops switch as 'false', so opening the customer door is an update to that row — exactly the
    // write the operations panel performs.
    db.prepare('UPDATE site_settings SET setting_value = ?, updated_at = ? WHERE setting_key = ?')
      .run('true', Date.now(), 'ops_customer_accounts');
  }
  return { env, db };
}

async function call(path, env, { method = 'GET', body, session, origin = root } = {}) {
  const headers = { Origin: origin };
  if (session) {
    headers.Cookie = '__Host-zarbang_session=' + session.token + '; __Host-zarbang_csrf=' + session.csrf;
    headers['X-CSRF-Token'] = session.csrf;
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await worker.fetch(new Request(root + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body)
  }), env);
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch (_) { payload = text; }
  return { status: response.status, payload, text, headers: response.headers };
}

const listAccounts = (env, session, query = '') => call('/api/admin/customers' + query, env, { session });
const readCard = (env, id, session) => call('/api/admin/customers/' + id, env, { session });
const writeStatus = (env, id, session, body) => call('/api/admin/customers/' + id + '/status', env, { method: 'POST', body, session });
const revealEmail = (env, id, session, body = { confirm: true }) =>
  call('/api/admin/customers/' + id + '/reveal-email', env, { method: 'POST', body, session });

function seedCustomer(db, { email, name = null, status = 'pending', createdAt = 1_700_000_000_000 }) {
  const id = 'cus_' + email.replace(/[^a-z0-9]/g, '').slice(0, 12);
  db.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at, display_name)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, email, SECRET_HASH, status, createdAt, createdAt, name);
  // The triggers in 0009 and 0010 guard UPDATE OF status, so a seeded row can only reach 'active' the way a real
  // account does: verified address and accepted terms first, then the status.
  if (status !== 'pending') {
    const now = Date.now();
    db.prepare(`UPDATE customers SET email_verified_at = ?, terms_accepted_at = ?, terms_version = ?, terms_language = ?
      WHERE id = ?`).run(now - 60_000, now - 30_000, 'zarbang-terms-v1', 'fa', id);
    db.prepare('UPDATE customers SET status = ? WHERE id = ?').run(status, id);
  }
  return id;
}

async function seedSession(db, env, customerId, { live = true } = {}) {
  const token = 'sesstok-' + randomBytes(16).toString('hex');
  const now = Date.now();
  db.prepare(`INSERT INTO customer_sessions(id, customer_id, token_hash, created_at, last_seen_at, absolute_expires_at, revoked_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL)`).run('ses_' + token.slice(-8), customerId,
    await keyedHash(env.HASH_KEY, SESSION_NAMESPACE + token), now - 600_000, now - 60_000,
    now + (live ? 30 * 24 * 3600 * 1000 : -1000));
  return token;
}

const asCustomer = (env, token) => getCustomerSession(new Request(root + '/api/customer/me', {
  headers: { Cookie: '__Host-zarbang_customer_session=' + token }
}), env);

async function seedProduct(env, session, { slug = 'veiled-light', title = 'نور پرده‌بر' } = {}) {
  const created = await call('/api/admin/products', env, {
    method: 'POST',
    body: { slug, title, description: 'نقاشی رنگ روغن', basePriceToman: 120000000, entryFeeToman: 2000000,
      status: 'open', hidden: false, artworkKey: 'art-fold', displayOrder: 1 },
    session
  });
  assert.equal(created.status, 201, JSON.stringify(created.payload));
  return created.payload.product;
}

// A tariff row and one participation, so the card has an auction position to report without restating how the auction
// store decided it: the position comes from customerPositions(), which is the customer-facing read.
function seedParticipation(db, { productId, customerId }) {
  const now = Date.now();
  db.prepare(`INSERT INTO auction_tariffs(tariff_id, rules_json, fingerprint, created_at, retired_at)
    VALUES (?, ?, ?, ?, NULL)`).run('tar_f4', JSON.stringify({ entryFeeToman: 2000000 }), 'a'.repeat(64), now - 900_000);
  db.prepare(`INSERT INTO auction_participation(id, product_id, customer_id, tariff_id, status, deposit_status,
    entry_fee_rial, deposit_rial, joined_at, updated_at) VALUES (?, ?, ?, ?, 'active', 'held', 20000000, 50000000, ?, ?)`)
    .run('par_f4', productId, customerId, 'tar_f4', now - 800_000, now - 800_000);
}

const customerAudits = (db) => auditTuples(db).filter((row) => row.entity_type === 'customer');
function auditTuples(db) {
  return db.prepare('SELECT action, entity_type, entity_id FROM audit_log ORDER BY created_at, rowid').all();
}

// ---------------------------------------------------------------- the reads

test('the account list tells the Owner who signed up without handing over a single whole address', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  seedCustomer(db, { email: 'reviewer@example.invalid', name: 'مریم', createdAt: 1_700_000_000_000 });
  seedCustomer(db, { email: 'a.hadian@example.invalid', createdAt: 1_700_000_100_000 });

  const listed = await listAccounts(env, session);
  assert.equal(listed.status, 200, listed.text);
  assert.equal(listed.payload.available, true);
  assert.deepEqual(listed.payload.accounts.map((row) => row.emailMasked), ['a•••••••@example.invalid', 'r•••••••@example.invalid'],
    'newest first, and only the shape that recognises an account without naming it');
  assert.deepEqual(listed.payload.accounts.map((row) => row.displayName), [null, 'مریم']);
  assert.deepEqual(listed.payload.statuses, [...ADMIN_CUSTOMER_STATUSES]);
  for (const account of listed.payload.accounts) {
    assert.ok(!('email' in account) && !('emailNormalized' in account) && !('passwordHash' in account),
      'the list projection has no whole-address field and no hash field at all');
  }
  for (const leak of ['reviewer@', 'a.hadian@', SECRET_HASH, 'password_hash', 'pepper']) {
    assert.ok(!listed.text.includes(leak), 'the response body must not contain ' + leak);
  }
  assert.equal(listed.headers.get('Cache-Control'), 'no-store', 'a page of personal data is never a cacheable answer');
});

test('a bounded list says it is bounded, and a limit beyond the ceiling is clamped not honoured', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  for (const [index, email] of ['one@example.invalid', 'two@example.invalid', 'three@example.invalid'].entries()) {
    seedCustomer(db, { email, createdAt: 1_700_000_000_000 + index * 1000 });
  }

  const two = await listAccounts(env, session, '?limit=2');
  assert.equal(two.status, 200);
  assert.equal(two.payload.accounts.length, 2);
  assert.equal(two.payload.truncated, true, 'the panel is told the list it holds is not the whole account base');
  assert.equal(two.payload.listMax, CUSTOMER_LIST_MAX);

  const clamped = await listAccounts(env, session, '?limit=99999');
  assert.equal(clamped.status, 200);
  assert.equal(clamped.payload.accounts.length, 3);
  assert.equal(clamped.payload.truncated, false);

  for (const query of ['?limit=0', '?limit=-5', '?limit=lots']) {
    const odd = await listAccounts(env, session, query);
    assert.equal(odd.status, 200, query + ' is a bad number, not a broken request');
    assert.ok(odd.payload.accounts.length >= 1 && odd.payload.accounts.length <= CUSTOMER_LIST_MAX);
  }
});

test('a store whose customer table was never created is reported as unavailable, never as an empty shop', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  // The cheapest honest way to reach the pre-migration shape of a live database: remove the table the customer
  // migrations create. Nothing depends on it yet in a fresh database, so the later migrations stay intact.
  db.exec('DROP TABLE customers');

  const listed = await listAccounts(env, session);
  assert.equal(listed.status, 503, listed.text);
  assert.equal(listed.payload.error, 'Customer accounts are unavailable');
  assert.ok(typeof listed.payload.reason === 'string' && listed.payload.reason.length > 0, 'and it says why');
  assert.ok(!('accounts' in listed.payload), 'an unavailable list must not look like a list of nothing');

  const card = await readCard(env, 'cus_anything', session);
  assert.equal(card.status, 503);
  const revealed = await revealEmail(env, 'cus_anything', session);
  assert.equal(revealed.status, 503, 'the address route fails the same way rather than returning an empty address');
});

test('the card reports the consent facts, the live sessions, and the orders and positions the other stores own', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const product = await seedProduct(env, session);
  const id = seedCustomer(db, { email: 'winner@example.invalid', name: 'رضا', status: 'active' });
  await seedSession(db, env, id);
  await seedSession(db, env, id, { live: false });
  seedParticipation(db, { productId: product.id, customerId: id });

  const card = await readCard(env, id, session);
  assert.equal(card.status, 200, card.text);
  const account = card.payload.account;
  assert.equal(account.emailMasked, 'w•••••@example.invalid');
  assert.equal(account.displayName, 'رضا');
  assert.equal(account.status, 'active');
  assert.equal(account.emailVerified, true);
  assert.equal(account.canReactivate, true);
  assert.equal(account.termsVersion, 'zarbang-terms-v1');
  assert.equal(account.termsLanguage, 'fa');
  assert.ok(account.verifiedAt > 0 && account.termsAcceptedAt > 0);
  assert.equal(account.id, id);
  for (const leak of ['winner@', SECRET_HASH, 'password_hash']) assert.ok(!card.text.includes(leak));

  const sessions = card.payload.sessions;
  assert.equal(sessions.available, true);
  assert.equal(sessions.live, 1, 'one session a request could still use');
  assert.equal(sessions.unreaped, 1, 'and one expired row the reaper has not removed yet, counted separately');
  assert.equal(sessions.lastSeenAt > 0, true);
  assert.equal(card.payload.orders.available, true, 'the fulfilment store is migrated here, so it is read for real');
  assert.deepEqual(card.payload.orders.orders, [], 'this account has no parcel, a different fact from an unreadable store');
  assert.deepEqual(card.payload.positions.positions.map((row) => row.productId), [product.id],
    'the auction position on the card is the same read the customer sees, not a second model of it');

  const missing = await readCard(env, 'cus_nobody', session);
  assert.equal(missing.status, 404, 'an account that does not exist is not the same answer as an unreadable store');
});

test('a store without the fulfilment or auction tables still answers the account question and names what it cannot read', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const id = seedCustomer(db, { email: 'early@example.invalid', status: 'active' });
  db.exec('DROP TABLE fulfilment_orders');
  db.exec('DROP TABLE auction_participation');

  const card = await readCard(env, id, session);
  assert.equal(card.status, 200, 'the card is about the account first');
  assert.equal(card.payload.account.emailMasked, 'e••••@example.invalid');
  assert.equal(card.payload.sessions.available, true);
  assert.equal(card.payload.sessions.live, 0);
  for (const companion of ['orders', 'positions']) {
    assert.equal(card.payload[companion].available, false, companion + ' must read as unreadable');
    assert.ok(!Array.isArray(card.payload[companion][companion]), 'and never as an empty list');
    assert.ok(card.payload[companion].reason.length > 0);
  }
});

// ---------------------------------------------------------------- the status write

test('a status change is confirmed and limited to the two states the Owner may choose', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const id = seedCustomer(db, { email: 'quiet@example.invalid', status: 'active' });

  const refused = await writeStatus(env, id, session, { status: 'suspended' });
  assert.equal(refused.status, 400, 'the same confirm discipline as site mode, ops and the delete guards');
  for (const body of [{ status: 'pending', confirm: true }, { status: 'deleted', confirm: true },
    { status: 'active', confirm: 'true' }, { confirm: true }, { status: 'suspended', confirm: true, note: 'annoying buyer' }]) {
    const bad = await writeStatus(env, id, session, body);
    assert.equal(bad.status, 400, JSON.stringify(body) + ' is not a status write this surface accepts');
  }
  assert.equal(db.prepare('SELECT status FROM customers WHERE id = ?').get(id).status, 'active');
  assert.equal(customerAudits(db).length, 0, 'a refusal that changed nothing records nothing');
});

test('suspending an account ends its live sessions, and reinstating it does not give them back', async () => {
  const { env, db } = createEnv({ customerSurfaceLive: true });
  const session = await createSession(env);
  const id = seedCustomer(db, { email: 'abuser@example.invalid', status: 'active' });
  const token = await seedSession(db, env, id);
  assert.ok(await asCustomer(env, token), 'the session authenticates while the account is active');

  const suspended = await writeStatus(env, id, session, { status: 'suspended', confirm: true });
  assert.equal(suspended.status, 200, suspended.text);
  assert.equal(suspended.payload.account.status, 'suspended');
  assert.equal(suspended.payload.sessionsRevoked, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_sessions WHERE customer_id = ? AND revoked_at IS NULL').get(id).count, 0,
    'the write revoked the stored sessions itself, rather than leaving it to the next request');

  assert.equal(await asCustomer(env, token), null, 'a live session loses access on its next request');
  const restored = await writeStatus(env, id, session, { status: 'active', confirm: true });
  assert.equal(restored.status, 200, restored.text);
  assert.equal(restored.payload.account.status, 'active');
  assert.equal(restored.payload.sessionsRevoked, false);
  assert.equal(await asCustomer(env, token), null, 'the old cookie is dead for good, so a reinstated account cannot resume an ended session');
  assert.deepEqual(customerAudits(db).map((row) => row.action), ['customer.status.update', 'customer.status.update'],
    'one line per account that actually changed hands');
});

test('activating an account that never verified or accepted the terms is refused with the reason', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const id = seedCustomer(db, { email: 'unverified@example.invalid' });

  const tooSoon = await writeStatus(env, id, session, { status: 'active', confirm: true });
  assert.equal(tooSoon.status, 409, tooSoon.text);
  assert.match(tooSoon.payload.error, /verified email address/);
  assert.match(tooSoon.payload.error, /accepted terms version/);
  assert.equal(db.prepare('SELECT status FROM customers WHERE id = ?').get(id).status, 'pending');
  assert.equal(customerAudits(db).length, 0);

  db.prepare('UPDATE customers SET email_verified_at = ? WHERE id = ?').run(Date.now(), id);
  const halfWay = await writeStatus(env, id, session, { status: 'active', confirm: true });
  assert.equal(halfWay.status, 409);
  assert.match(halfWay.payload.error, /accepted terms version/, 'and the reason names only what is still missing');

  // The database enforces the same rule on its own: this is the guard the store mirrors rather than the only thing
  // holding the line, so a future writer that skips the store still cannot mark an account active.
  assert.throws(() => db.prepare("UPDATE customers SET status = 'active' WHERE id = ?").run(id),
    /active customer must have accepted the terms/);

  db.prepare('UPDATE customers SET terms_accepted_at = ?, terms_version = ? WHERE id = ?').run(Date.now(), 'zarbang-terms-v1', id);
  const activated = await writeStatus(env, id, session, { status: 'active', confirm: true });
  assert.equal(activated.status, 200, activated.text);
  assert.equal(activated.payload.account.status, 'active');
  assert.equal(activated.payload.account.canReactivate, true);
});

test('a status the account already has writes nothing and records nothing', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const id = seedCustomer(db, { email: 'same@example.invalid', status: 'suspended' });
  const before = db.prepare('SELECT updated_at FROM customers WHERE id = ?').get(id).updated_at;

  const again = await writeStatus(env, id, session, { status: 'suspended', confirm: true });
  assert.equal(again.status, 200);
  assert.equal(again.payload.changed, false);
  assert.equal(again.payload.sessionsRevoked, false);
  assert.equal(again.payload.account.status, 'suspended');
  assert.equal(db.prepare('SELECT updated_at FROM customers WHERE id = ?').get(id).updated_at, before,
    'a no-op does not even move the row timestamp');
  assert.equal(customerAudits(db).length, 0);
});

test('the panel can still read and suspend accounts while the customer-facing door is shut', async () => {
  const { env, db } = createEnv(); // no CUSTOMER_* flags, and the customer_accounts switch left off
  const session = await createSession(env);
  const id = seedCustomer(db, { email: 'closed@example.invalid', status: 'active' });

  await assert.rejects(() => asCustomer(env, 'anything'), (error) => error.status === 404,
    'a customer has no surface at all while the ceiling is unset');
  const listed = await listAccounts(env, session);
  assert.equal(listed.status, 200, 'the Owner reads the accounts that exist whatever the switch says');
  const suspended = await writeStatus(env, id, session, { status: 'suspended', confirm: true });
  assert.equal(suspended.status, 200, suspended.text);
  assert.equal(suspended.payload.account.status, 'suspended');
});

// ---------------------------------------------------------------- the whole address

test('a whole address is a confirmed act, and the audit trail holds no personal data', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const id = seedCustomer(db, { email: 'collector@example.invalid', status: 'active' });

  const unconfirmed = await revealEmail(env, id, session, {});
  assert.equal(unconfirmed.status, 400, 'the same shape as the auction participant reveal');
  assert.equal(customerAudits(db).length, 0, 'a refused reveal records nothing because it disclosed nothing');

  const revealed = await revealEmail(env, id, session);
  assert.equal(revealed.status, 200, revealed.text);
  assert.deepEqual(revealed.payload, { id, email: 'collector@example.invalid' });
  assert.equal(revealed.headers.get('Cache-Control'), 'no-store');

  const rows = customerAudits(db);
  assert.deepEqual(rows.map((row) => [row.action, row.entity_type, row.entity_id]), [['customer.email.reveal', 'customer', id]]);
  assert.ok(!JSON.stringify(rows).includes('example.invalid'), 'the audit row carries the opaque id and never the address');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_audit_logs').get().count, 0,
    'an Owner act is written to the administrator trail, not into the customer-facing one');

  const gone = await revealEmail(env, 'cus_nobody', session);
  assert.equal(gone.status, 404);
});

// ---------------------------------------------------------------- the gate and the routes

test('nothing on this surface is reachable without an administrator session or from another origin', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const id = seedCustomer(db, { email: 'guarded@example.invalid', status: 'active' });

  const anonymous = await listAccounts(env, null);
  assert.equal(anonymous.status, 401, 'a closed panel, not a public list of customers');
  const noCsrf = await writeStatus(env, id, null, { status: 'suspended', confirm: true });
  assert.equal(noCsrf.status, 401);

  const foreign = await call('/api/admin/customers/' + id + '/status', env, {
    method: 'POST', origin: 'https://evil.example', session, body: { status: 'suspended', confirm: true }
  });
  assert.equal(foreign.status, 403, 'a same-session request from another site is refused');
  assert.equal(db.prepare('SELECT status FROM customers WHERE id = ?').get(id).status, 'active');

  const own = await writeStatus(env, id, session, { status: 'suspended', confirm: true });
  assert.equal(own.status, 200, own.text, 'and the identical request from the panel origin is accepted');
});

test('an unknown shape under the customers path is a 404 rather than a query the store never defines', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const id = seedCustomer(db, { email: 'routes@example.invalid', status: 'active' });

  for (const [method, path] of [['GET', '/api/admin/customers/' + id + '/notes'], ['PUT', '/api/admin/customers/' + id],
    ['DELETE', '/api/admin/customers/' + id], ['POST', '/api/admin/customers/' + id + '/status/force'],
    ['GET', '/api/admin/customers/' + id + '/reveal-email'], ['POST', '/api/admin/customers/' + id + '/erase']]) {
    const response = await call(path, env, { method, session, body: method === 'GET' ? undefined : { confirm: true } });
    assert.equal(response.status, 404, method + ' ' + path);
  }
  // Deleting an account is not a capability this surface has: erasure is an owner decision, recorded as deferred.
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 1);
  assert.equal(customerAudits(db).length, 0);
});

// ---------------------------------------------------------------- what the code is allowed to look like

test('the surface reads the account store the way every other admin module does, and adds no second mask', async () => {
  const store = await readFile(new URL('../worker/src/customer-admin-store.js', import.meta.url), 'utf8');
  const api = await readFile(new URL('../worker/src/customer-admin-api.js', import.meta.url), 'utf8');
  const masking = await readFile(new URL('../worker/src/masking.js', import.meta.url), 'utf8');
  const auction = await readFile(new URL('../worker/src/auction-store.js', import.meta.url), 'utf8');

  assert.match(store, /import \{ maskEmail \} from '\.\/masking\.js'/, 'one mask definition for the whole worker');
  assert.match(masking, /export function maskEmail/, 'and it lives in masking.js alone');
  assert.ok(!/function maskEmail/.test(store) && !/function maskEmail/.test(auction),
    'neither store redefines what masking.js already says');
  assert.match(auction, /import \{ maskEmail \} from '\.\/masking\.js'/);
  const columns = store.match(/const CUSTOMER_COLUMNS = `[\s\S]*?`;/)[0];
  assert.ok(!columns.includes('password_hash'), 'the shared column list cannot select a hash even by accident');
  assert.ok(!store.match(/env\.DB\.prepare\((?:`[^`]*`|'[^']*')\)/g).some((q) => q.includes('password_hash')),
    'and no account query names the hash column either');
  assert.ok(!/email_normalized/.test(api), 'the HTTP layer never touches an address column; only the store reads it');
  for (const statement of store.match(/env\.DB\.prepare\((?:`[^`]*`|'[^']*')\)/g) || []) {
    assert.ok(statement.includes('?'), 'every account query is parameterised: ' + statement.slice(0, 60));
  }
  assert.match(api, /Cache-Control': 'no-store/, 'and every answer is uncacheable');
  assert.deepEqual([...api.matchAll(/audit\(env, '([^']+)', '(\w+)', ([^)]+)\)/g)].map((m) => [m[1], m[2], m[3].trim()]),
    [['customer.status.update', 'customer', 'id'], ['customer.email.reveal', 'customer', 'id']],
    'the two audit calls pass the route id and nothing else');
});

// ---------------------------------------------------------------------------
// The shipped panel, booted rather than described.
//
// The routes above prove what the Worker answers. This section runs worker/_public/admin/admin.js in a VM against a
// scripted server whose replies this file releases by hand, because the customers panel's promises are ordering
// promises: a whole address appears only after a dialog, it lives in exactly one slot, and the next read of the same
// account erases it again. A source-text assertion cannot tell "cleared on re-render" from "left on screen", and the
// privacy of this panel depends on which of those two the browser ends up with.
//
// No Worker, database or network is involved below, and every value is a fictional RFC 2606 fixture.
// ---------------------------------------------------------------------------

const adminScriptSource = await readFile(new URL('../worker/_public/admin/admin.js', import.meta.url), 'utf8');
const adminMarkupSource = await readFile(new URL('../worker/_public/admin/index.html', import.meta.url), 'utf8');
const adminStyleSource = await readFile(new URL('../worker/_public/admin/admin.css', import.meta.url), 'utf8');

const customersBlock = adminScriptSource.slice(
  adminScriptSource.indexOf('Phase F4 — customer accounts'),
  adminScriptSource.indexOf('Read-only email outbox counts (audit item 11)')
);
const customersMarkup = adminMarkupSource.slice(
  adminMarkupSource.indexOf('id="panel-customers"'),
  adminMarkupSource.indexOf('id="panel-pages"')
);
// Every element the panel can reach, from both sides of the seam: the ids the document ships and the ids the script
// asks for by literal or through its status-line helper. A lookup missing from the document must fail here, not in a
// browser hours later.
const PANEL_IDS = [...new Set([]
  .concat([...customersMarkup.matchAll(/id="([^"]+)"/g)].map((match) => match[1]))
  .concat([...customersBlock.matchAll(/getElementById\('([^']+)'\)/g)].map((match) => match[1]))
  .concat([...customersBlock.matchAll(/setCustomerStatus\('([^']+)'/g)].map((match) => match[1])))];

const PANEL_START = 1_700_000_000_000;
const PANEL_ADDRESS = 'panel-buyer-veiled@example.invalid';
const PANEL_MASK = maskEmail(PANEL_ADDRESS);

function panelNode(id, extra = {}) {
  const node = {
    id,
    isRoot: true,
    value: '',
    textContent: '',
    hidden: false,
    disabled: false,
    className: '',
    parentNode: null,
    children: [],
    attributes: {},
    handlers: {},
    classList: { toggle() {}, add() {}, remove() {} },
    get firstChild() { return this.children.length ? this.children[0] : null; },
    addEventListener(name, handler) { this.handlers[name] = handler; },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) this.children.splice(index, 1);
      child.parentNode = null;
      return child;
    },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
    focus() {},
    scrollIntoView() {}
  };
  return Object.assign(node, extra);
}

// Attribute values count too: the details button carries an aria-label built from the mask, so a leak there is a leak
// a screen reader would read out.
function panelText(node) {
  let text = `${node.textContent || ''} ${typeof node.value === 'string' ? node.value : ''}`;
  Object.keys(node.attributes || {}).forEach((name) => { text += ` ${node.attributes[name]}`; });
  node.children.forEach((child) => { text += ` ${panelText(child)}`; });
  return text;
}

// The same walk without attributes, for comparing what the panel painted against an exact value.
function panelPlain(node) {
  let text = `${node.textContent || ''}${typeof node.value === 'string' ? node.value : ''}`;
  node.children.forEach((child) => { text += panelPlain(child); });
  return text;
}

function customerPanel(fixture = {}) {
  const truth = { status: fixture.status || 'active', canReactivate: fixture.canReactivate !== false };
  const accountShape = () => ({
    id: 'cust-panel-1',
    emailMasked: fixture.maskless ? undefined : PANEL_MASK,
    displayName: 'خریدار آزمایشی',
    status: truth.status,
    emailVerified: fixture.drift ? false : truth.status !== 'pending',
    verifiedAt: truth.status === 'pending' ? null : PANEL_START,
    termsAcceptedAt: truth.status === 'pending' ? null : PANEL_START,
    termsVersion: 'v3',
    termsLanguage: 'fa',
    canReactivate: truth.canReactivate,
    createdAt: PANEL_START,
    updatedAt: PANEL_START + 3_600_000,
    lastLoginAt: PANEL_START + 3_600_000
  });
  const cardShape = () => ({
    account: accountShape(),
    sessions: {
      available: true,
      live: truth.status === 'suspended' ? 0 : 2,
      unreaped: 1,
      lastSeenAt: PANEL_START + 3_600_000
    },
    orders: { available: true, orders: [{ orderId: 'ful-1', productId: 'lot-1', state: 'shipped', hasDelivery: true, productTitle: 'کتری مس' }] },
    positions: { available: true, positions: [{ productId: 'lot-1', title: 'کتری مس', auctionState: 'closed', participationStatus: 'confirmed', isLeader: true }] }
  });
  const storeMissing = () => ({
    status: 503,
    ok: false,
    json: async () => ({ error: 'Customer accounts are unavailable', reason: 'SQLITE_ERROR: no such table: customers' })
  });

  const elements = Object.create(null);
  // The shipped document starts these closed, and the harness mirrors the document rather than its own defaults: an
  // element that only ever becomes visible by JS must be invisible before that JS runs.
  const SHIPPED_HIDDEN = ['customer-table-wrap', 'customer-empty', 'customer-card', 'customer-email'];
  PANEL_IDS.forEach((id) => { elements[id] = panelNode(id, { hidden: SHIPPED_HIDDEN.includes(id) }); });
  const tab = panelNode('nav-customers', {
    attributes: { 'data-tab': 'customers', 'aria-controls': 'panel-customers', 'aria-selected': 'true' }
  });
  const created = [];
  const document = {
    readyState: 'complete',
    getElementById(id) { return elements[id] || null; },
    createElement(tag) { const node = panelNode(tag, { isRoot: false }); created.push(node); return node; },
    querySelector() { return null; },
    querySelectorAll(selector) { return selector === '[data-tab][aria-controls]' ? [tab] : []; },
    addEventListener() {}
  };
  const calls = { urls: [], list: [], card: [], status: [], reveal: [], confirms: [] };
  // Flipped partway through a scenario, so a test can show the panel a good list and then take the store away under it.
  let broken = false;
  const ok = (data) => ({ status: 200, ok: true, json: async () => data });

  const fetchImpl = (url, init) => {
    const method = (init && init.method) || 'GET';
    const body = init && init.body ? JSON.parse(init.body) : null;
    calls.urls.push(`${method} ${url}`);
    if (url === '/api/auth/me') return Promise.resolve(ok({ authenticated: true, csrfToken: 'csrf-customer-panel' }));
    if (method === 'GET' && /^\/api\/admin\/customers(\?|$)/.test(url)) {
      calls.list.push(url);
      if (fixture.storeMissing || broken) return Promise.resolve(storeMissing());
      if (fixture.listShape) return Promise.resolve(ok({ unexpected: true }));
      return Promise.resolve(ok({
        available: true,
        accounts: fixture.accounts || [accountShape()],
        truncated: fixture.truncated === true,
        listMax: CUSTOMER_LIST_MAX,
        statuses: [...ADMIN_CUSTOMER_STATUSES]
      }));
    }
    if (method === 'POST' && /\/reveal-email$/.test(url)) {
      calls.reveal.push({ url, body });
      if (fixture.storeMissing) return Promise.resolve(storeMissing());
      return Promise.resolve(ok({ id: 'cust-panel-1', email: PANEL_ADDRESS }));
    }
    if (method === 'POST' && /\/status$/.test(url)) {
      calls.status.push({ url, body });
      if (fixture.activationRefused) {
        return Promise.resolve({
          status: 409,
          ok: false,
          json: async () => ({ error: 'Activating this account needs a verified email address and an accepted terms version' })
        });
      }
      truth.status = body.status;
      return Promise.resolve(ok({ changed: true, sessionsRevoked: body.status === 'suspended', account: accountShape() }));
    }
    if (method === 'GET' && /^\/api\/admin\/customers\/[^/]+$/.test(url)) {
      calls.card.push(url);
      if (fixture.storeMissing) return Promise.resolve(storeMissing());
      return Promise.resolve(ok(cardShape()));
    }
    throw new Error(`unexpected customer panel fetch: ${method} ${url}`);
  };

  const window = {
    fetch: fetchImpl,
    setTimeout,
    clearTimeout,
    location: { replace() {} },
    console,
    confirm(message) { calls.confirms.push(message); return fixture.confirmDeclined !== true; },
    addEventListener() {}
  };
  vm.runInNewContext(adminScriptSource, {
    window, document, fetch: fetchImpl, Promise, Intl, Date, Number, String, Object, Array, Boolean, Error,
    URLSearchParams, setTimeout, clearTimeout, console, isFinite, isNaN, encodeURIComponent
  });

  return {
    truth,
    calls,
    elements,
    settle: () => new Promise((resolve) => setTimeout(resolve, 0)),
    el: (id) => elements[id],
    text: (id) => (elements[id] ? elements[id].textContent : ''),
    panelText: (id) => (elements[id] ? panelText(elements[id]) : ''),
    fact(label) {
      const match = elements['customer-facts'].children.find((wrap) => wrap.children[0] && wrap.children[0].textContent === label);
      return match && match.children[1] ? panelPlain(match.children[1]).trim() : '';
    },
    rows: () => elements['customer-rows'].children.map((tr) => panelText(tr)),
    domText() {
      return PANEL_IDS.map((id) => panelText(elements[id])).concat(created.filter((node) => {
        let current = node;
        while (current) { if (current.isRoot) return true; current = current.parentNode; }
        return false;
      }).map(panelText)).join(' ');
    },
    openCard() {
      elements['customer-rows'].handlers.click({
        target: { closest: () => ({ getAttribute: (name) => (name === 'data-customer-open' ? 'cust-panel-1' : null) }) }
      });
    },
    search(value) { elements['customer-search'].value = value; elements['customer-search'].handlers.input(); },
    filterStatus(value) { elements['customer-status-filter'].value = value; elements['customer-status-filter'].handlers.change(); },
    reveal() { elements['customer-reveal'].handlers.click(); },
    suspend() { elements['customer-suspend'].handlers.click(); },
    activate() { elements['customer-activate'].handlers.click(); },
    close() { elements['customer-close'].handlers.click(); },
    breakStore() { broken = true; },
    refresh() { elements['customer-refresh'].handlers.click(); }
  };
}

const settlePanel = async (panel, rounds = 6) => {
  for (let index = 0; index < rounds; index += 1) await panel.settle();
  return panel;
};

test('the customers tab renders the masked list and keeps a whole address out of the document', async () => {
  const panel = customerPanel();
  await settlePanel(panel);

  assert.equal(panel.calls.list.length, 1, 'opening the tab reads the accounts exactly once');
  assert.equal(panel.calls.urls.some((entry) => entry.includes(PANEL_ADDRESS)), false,
    'no request this panel makes can carry an address');
  assert.equal(panel.rows().length, 1, 'one row per account the server sent');
  assert.ok(panel.rows()[0].includes(PANEL_MASK), 'the row shows the masked form the server chose');
  assert.equal(panel.domText().includes(PANEL_ADDRESS), false, 'the whole address appears nowhere on the page');
  assert.equal(panel.el('customer-email').hidden, true, 'the reveal slot stays hidden until it is used');
  assert.equal(panel.el('customer-email').textContent, '');
  assert.equal(panel.text('customer-summary'), '۱ حساب از ۱', 'counts are shown in the panel language');
  assert.match(panel.text('customer-status'), /پوشیده/, 'the page says out loud that addresses are hidden here');
  assert.equal(panel.el('customer-card').hidden, true, 'no card is open before one is asked for');

  const drift = customerPanel({ drift: true });
  await settlePanel(drift);
  assert.match(drift.rows()[0], /ایمیلش تأیید نشده/,
    'an active account with an unverified address is shown as the contradiction it is, because it cannot sign in');
});

test('a filter that removes every row says the filter is empty, never that nobody registered', async () => {
  const panel = customerPanel();
  await settlePanel(panel);
  const reads = panel.calls.list.length;

  panel.search('zzz-nothing');
  assert.equal(panel.rows().length, 0, 'the local filter drew nothing');
  assert.equal(panel.text('customer-empty-title'), 'حسابی با این فیلتر نیست');
  assert.equal(panel.el('customer-table-wrap').hidden, true, 'an empty table is not left on screen');

  panel.filterStatus('suspended');
  panel.search('');
  assert.equal(panel.rows().length, 0);
  assert.equal(panel.calls.list.length, reads, 'filtering never asks the server again');
  assert.equal(panel.calls.urls.some((entry) => entry.includes('zzz-nothing') || entry.includes('@')), false,
    'the typed needle never reaches a query string, where Cloudflare would log it');

  panel.filterStatus('active');
  assert.equal(panel.rows().length, 1, 'the same read still holds the row');
});

test('an account store that was never migrated is reported as unread, not as a shop with no customers', async () => {
  const panel = customerPanel({ storeMissing: true });
  await settlePanel(panel);

  assert.equal(panel.rows().length, 0, 'nothing is drawn from a refused read');
  assert.equal(panel.el('customer-table-wrap').hidden, true);
  assert.equal(panel.text('customer-empty-title'), 'حساب‌ها خوانده نشدند');
  assert.match(panel.text('customer-status'), /مخزن حساب‌ها خوانده نشد/, 'the failure is stated in the panel language');
  assert.equal(panel.text('customer-status').includes('Customer accounts are unavailable'), false,
    'the server sentence is translated instead of pasted into a Persian panel');
  assert.equal(panel.text('customer-status').includes('no such table'), false,
    'and the raw database reason is not recited either');
});

test('a refresh that comes back unusable takes the rows it drew earlier out of the document', async () => {
  const panel = customerPanel();
  await settlePanel(panel);
  assert.equal(panel.rows().length, 1, 'the first read painted the account');

  panel.breakStore();
  panel.refresh();
  await settlePanel(panel);

  assert.equal(panel.rows().length, 0, 'the stale mask is removed, not merely hidden behind the empty state');
  assert.equal(panel.el('customer-table-wrap').hidden, true);
  assert.equal(panel.el('customer-rows').children.length, 0, 'and it is gone from the document, not from the view');
  assert.match(panel.text('customer-status'), /مخزن حساب‌ها خوانده نشد/);
  assert.equal(panel.text('customer-empty-title'), 'حساب‌ها خوانده نشدند');
});

test('a row that arrives without a mask is dropped and counted, never drawn under a promise it breaks', async () => {
  const panel = customerPanel({ maskless: true });
  await settlePanel(panel);

  assert.equal(panel.rows().length, 0, 'an unmasked row is refused rather than printed');
  assert.equal(panel.text('customer-empty-title'), 'هیچ حسابی قابل نمایش نبود');
  assert.match(panel.text('customer-empty-note'), /۱ رکورد/, 'the owner is told a record arrived and was dropped');
  assert.match(panel.text('customer-status'), /نادیده گرفته شد/);

  const typed = customerPanel({ listShape: true });
  await settlePanel(typed);
  assert.equal(typed.text('customer-empty-title'), 'حساب‌ها خوانده نشدند', 'a body that is not a list is a failure, not an empty page');
  assert.equal(typed.text('customer-status'), 'ساختار پاسخ حساب‌ها معتبر نیست.');
});

test('the whole address needs a dialog, lives in one slot, and the next read of the account erases it', async () => {
  const declined = customerPanel({ confirmDeclined: true });
  await settlePanel(declined);
  declined.openCard();
  await settlePanel(declined);
  declined.reveal();
  await settlePanel(declined);

  assert.equal(declined.calls.confirms.length, 1, 'the button asks before it sends anything');
  assert.match(declined.calls.confirms[0], /cust-panel-1/, 'the dialog names the account it acts on');
  assert.equal(declined.calls.confirms[0].includes(PANEL_ADDRESS), false, 'the dialog cannot quote an address it has not read');
  assert.equal(declined.calls.reveal.length, 0, 'a declined dialog sends no request');
  assert.equal(declined.el('customer-email').hidden, true);

  const panel = customerPanel();
  await settlePanel(panel);
  panel.openCard();
  await settlePanel(panel);
  assert.equal(panel.el('customer-facts').children.length, 7, 'the card states the seven account facts');
  assert.equal(panel.fact('وضعیت'), 'فعال');
  assert.equal(panel.fact('نشانی (پوشیده)'), PANEL_MASK);
  assert.match(panel.fact('نشست‌های جاری'), /۲ نشست زنده/, 'live sessions come from the server read, not from the row');
  assert.match(panel.panelText('customer-companions'), /۱ سفارش · ۱ جایگاه مزایده/);
  assert.equal(panel.el('customer-activate').disabled, true, 'a live account offers no activation shortcut');
  assert.equal(panel.el('customer-suspend').disabled, false);

  panel.reveal();
  await settlePanel(panel);
  assert.equal(panel.calls.reveal.length, 1);
  assert.deepEqual(panel.calls.reveal[0].body, { confirm: true }, 'the route-level confirmation is sent, not assumed');
  assert.match(panel.text('customer-email'), /نشانی کامل/, 'the slot labels itself as the disclosure it is');
  assert.ok(panel.text('customer-email').includes(PANEL_ADDRESS), 'and it is the only place the address lands');
  assert.equal(panel.fact('نشانی (پوشیده)'), PANEL_MASK, 'the facts list is never upgraded in place');
  assert.equal(panel.panelText('customer-rows').includes(PANEL_ADDRESS), false, 'the table still holds only the mask');
  assert.equal(panel.el('customer-reveal').disabled, false, 'the write-pending flag is cleared once the answer lands');

  // The headline invariant of this panel: a disclosure is one screen, not a sticky state. Suspending the account
  // re-reads the card, and that re-render must not leave the address behind under a status line about something else.
  panel.suspend();
  await settlePanel(panel, 10);
  assert.equal(panel.calls.status.length, 1, 'exactly one status write leaves the panel');
  assert.deepEqual(panel.calls.status[0].body, { status: 'suspended', confirm: true });
  assert.equal(panel.text('customer-email'), '', 'the revealed address is gone from the document');
  assert.equal(panel.el('customer-email').hidden, true);
  assert.equal(panel.domText().includes(PANEL_ADDRESS), false, 'and it survives nowhere else on the page');
  assert.equal(panel.fact('وضعیت'), 'تعلیق‌شده', 'the card reports the server read-back, not the value the click asked for');
  assert.match(panel.fact('نشست‌های جاری'), /۰ نشست زنده/, 'the session count is re-read rather than decremented locally');
  assert.match(panel.text('customer-card-status'), /نشست‌های جاری باطل گردیدند/);
  assert.equal(panel.el('customer-suspend').disabled, true, 'a suspended account cannot be suspended twice');
  assert.equal(panel.el('customer-activate').disabled, false, 'and the way back is offered only when the store allows it');
  assert.equal(panel.calls.card.length, 2, 'the write is followed by exactly one confirming read');
  assert.equal(panel.calls.list.length, 2, 'the list is re-read once so its row cannot disagree with the card');
  assert.equal(panel.rows()[0].includes(PANEL_MASK), true, 'the re-read row is still masked');
});

test('one click writes once, and a refused activation is stated as the owner-level rule it is', async () => {
  const panel = customerPanel();
  await settlePanel(panel);
  panel.openCard();
  await settlePanel(panel);

  panel.suspend();
  panel.suspend();
  await settlePanel(panel, 10);
  assert.equal(panel.calls.status.length, 1,
    'the guard is synchronous, so the second click of a double-click sends nothing and the panel still writes once');
  assert.equal(panel.el('customer-refresh').disabled, false, 'the panel is not left frozen by its own guard');

  const refused = customerPanel({ status: 'suspended', activationRefused: true });
  await settlePanel(refused);
  refused.openCard();
  await settlePanel(refused);
  assert.equal(refused.el('customer-activate').disabled, false, 'a suspended account whose gates look complete offers the write');
  refused.activate();
  await settlePanel(refused, 10);

  assert.equal(refused.calls.status.length, 1);
  assert.match(refused.text('customer-card-status'), /پیش‌شرط فعال‌سازی/,
    'the 409 is translated into what the owner can actually do about it');
  assert.equal(refused.text('customer-card-status').includes('Activating this account needs'), false,
    'the server sentence is never pasted into the Persian panel');
  assert.equal(refused.truth.status, 'suspended', 'the scripted store refused the write');
  assert.equal(refused.el('customer-activate').disabled, false, 'the button survives a refusal');
});

test('closing a card is a client-side act and the panel never reaches outside the customer namespace', async () => {
  const panel = customerPanel();
  await settlePanel(panel);
  panel.openCard();
  await settlePanel(panel);
  assert.equal(panel.el('customer-card').hidden, false);

  panel.close();
  assert.equal(panel.el('customer-card').hidden, true, 'the card closes without asking the server');
  assert.equal(panel.el('customer-email').hidden, true, 'and closing it discards any revealed address');
  assert.equal(panel.calls.card.length, 1, 'closing writes nothing and reads nothing');

  const namespace = new Set(panel.calls.urls.map((entry) => entry.split('?')[0].split('/').slice(1, 3).join('/')));
  assert.deepEqual([...namespace].sort(), ['api/admin', 'api/auth'], 'the tab only ever calls its own surface');
  assert.equal(/\/api\/admin\/(payments|tokens|orders|entries)\b/.test(panel.calls.urls.join(' ')), false,
    'no money, token or order route is reachable from this panel');
});

test('the customers panel is wired into the shipped document, styles and boot order', async () => {
  assert.ok(customersBlock.length > 4_000, 'the block was found between the fulfilment and outbox sections');
  assert.match(adminMarkupSource, /id="nav-customers"[^>]*aria-controls="panel-customers"[^>]*data-tab="customers"/,
    'the tab and panel stay paired for the keyboard roving tabindex');
  assert.match(adminScriptSource, /if \(selectedName === 'customers'\) loadAdminCustomers\(\);/,
    'the list is read from the server when the tab opens');
  assert.match(adminScriptSource, /initializeAdminCustomersPanel\(\);/, 'the panel binds its controls');
  assert.match(adminScriptSource, /customers: \['آثار و فروش', 'مشتریان'\]/, 'the tab is grouped with the surfaces it reads');
  ['customer-table-wrap', 'customer-empty', 'customer-card', 'customer-email'].forEach((id) => {
    assert.match(adminMarkupSource, new RegExp(`id="${id}"[^>]*\\bhidden\\b`),
      `#${id} ships closed, so a page load cannot show a card or an address nobody asked for`);
  });

  const looked = [...customersBlock.matchAll(/getElementById\('([^']+)'\)/g)].map((match) => match[1]);
  looked.concat([...customersBlock.matchAll(/setCustomerStatus\('([^']+)'/g)].map((match) => match[1])).forEach((id) => {
    assert.ok(adminMarkupSource.includes(`id="${id}"`), `the panel looks up #${id}, which the document does not have`);
  });
  assert.equal(/innerHTML|localStorage|\.style\./.test(customersBlock), false,
    'every server value reaches the document as text, and no state is kept in the browser');
  assert.equal(/<style\b|onclick=|onchange=/.test(customersMarkup), false, 'the admin CSP stays strict');

  const classes = new Set(['status-pill', 'small-action', 'customer-mask', 'customer-drift', 'button', 'button-subtle',
    'button-danger-outline', 'button-primary', 'visually-hidden', 'settings-card', 'filters', 'table-wrap', 'ops-table',
    'content-summary', 'page-panel', 'page-heading', 'eyebrow', 'muted', 'heading-actions', 'empty-state', 'security-hint',
    'data-panel', 'customer-facts', 'customer-lines', 'customer-note', 'customer-email', 'form-actions']);
  [...customersBlock.matchAll(/className = '([a-z0-9 -]+)'/g)].forEach((match) => {
    match[1].trim().split(/\s+/).forEach((name) => classes.add(name));
  });
  [...customersMarkup.matchAll(/class="([^"]+)"/g)].forEach((match) => {
    match[1].trim().split(/\s+/).forEach((name) => classes.add(name));
  });
  ADMIN_CUSTOMER_STATUSES.concat('pending').forEach((status) => classes.add(`customer-${status}`));
  const css = adminStyleSource;
  [...classes].filter((name) => name.startsWith('customer-')).forEach((name) => {
    assert.ok(css.includes(`.${name}`), `#${name} is painted by the panel but has no rule in admin.css`);
  });
  assert.match(css, /#panel-customers/, 'and the panel has its own block to keep it flat');
});
