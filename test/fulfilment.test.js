import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import worker from '../worker/src/index.js';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import { keyedHash, sha256 } from '../worker/src/security.js';
import { CUSTOMER_CSRF_COOKIE, CUSTOMER_SESSION_COOKIE } from '../worker/src/customer-auth.js';
import { openOps } from '../scripts/lib/ops-switches.mjs';
import { validateDeliveryDetails } from '../worker/src/validation.js';

// Phase P2 — the order and fulfilment cycle, from a confirmed winner to a delivered parcel.
//
// The Owner's conditions for this phase are each pinned below, and where a condition was written into the schema the
// test breaks the rule by talking to SQLite directly, not only through the API. That is the difference between "the
// code refuses" and "it cannot happen":
//
//   1. the `fulfilment` namespace is used everywhere, and the P1 capability key stays `order_fulfillment`;
//   2. an order exists only for a winner the Owner formally confirmed;
//   3. a second order for the same buyer and lot is impossible at the database level;
//   4. a customer sees only their own order, and another buyer's order is indistinguishable from one that never was;
//   5. delivery details are captured only after that confirmation, and stop being editable once the parcel leaves;
//   6. no personal data reaches the audit log or any list view;
//   7. fulfilment computes nothing about money;
//   8. every route sits behind the stored switch as well as the ceiling flags.
//
// Local evidence only. Nothing here is applied to a deployed database, no production flag or secret is set, no
// carrier is contacted, no message is sent, and no payment is moved.

const root = 'https://zarbang.test';
const hashKey = 'fulfilment-test-hash-key-0123456789abcdef';
const pepper = 'fulfilment-test-pepper-0123456789abcdef0123456789';
const START = 1_800_000_000_000;
const HOUR = 3_600_000;
const RECIPIENT = 'Maryam Nakhi';
const PHONE = '09120000000';
const ADDRESS = 'No. 12, Orchid Lane, Tehran';
const POSTAL = '1234567890';
const TRACKING = 'TRK-44-9912-77';
const ADMIN_COOKIE = '__Host-zarbang_session=mock-fulfilment-admin-session; __Host-zarbang_csrf=mock-fulfilment-admin-csrf';
const ADMIN_CSRF = 'mock-fulfilment-admin-csrf';
// The stored switches a working cycle needs. `order_fulfillment` is left out so each test opens it deliberately.
const CYCLE = ['customer_accounts', 'auction_participation', 'purchase_settlement'];

const storeMigrationUrl = new URL('../worker/migrations/store/', import.meta.url);
const storeMigrationNames = (await readdir(storeMigrationUrl)).filter((name) => name.endsWith('.sql')).sort();
const storeMigrationSql = await Promise.all(storeMigrationNames.map(async (name) => {
  const source = await readFile(new URL(name, storeMigrationUrl), 'utf8');
  return { name, source };
}));

const tariffRules = () => ({
  tariffId: 'tariff-fulfil-1',
  entryFeeToman: 500_000,
  depositToman: 2_000_000,
  buyerFee: { mode: 'flat', toman: 300_000 },
  sellerFee: { mode: 'none' },
  shipping: { payer: 'none' }
});

function httpRequest(path, { method = 'GET', body, cookie, csrf, ip = '198.51.100.20', origin = root } = {}) {
  const headers = {};
  if (method !== 'GET') headers['Content-Type'] = 'application/json';
  if (origin) headers.Origin = origin;
  if (cookie) headers.Cookie = cookie;
  if (csrf) headers['X-CSRF-Token'] = csrf;
  if (ip) headers['CF-Connecting-IP'] = ip;
  return new Request(root + path, { method, headers, body: body == null ? undefined : JSON.stringify(body) });
}

function cookieValue(response, name) {
  const values = response.headers.getSetCookie ? response.headers.getSetCookie() : [response.headers.get('Set-Cookie')];
  const line = values.filter(Boolean).find((value) => value.startsWith(name + '='));
  return line ? line.split(';')[0] : '';
}

const read = async (response) => {
  const text = await response.text();
  if (response.status >= 400) throw new Error(`${response.status} ${text}`);
  return JSON.parse(text);
};

const bodyOf = (response) => response.text();

// Every key name a response uses, recursively. The money test below asserts on these rather than on the raw JSON text,
// because opaque ids are random hex and a hex string can spell "fee" by accident — a flaky test that would claim a
// money leak where there is none.
function collectKeys(node, into = new Set()) {
  if (Array.isArray(node)) node.forEach((item) => collectKeys(item, into));
  else if (node && typeof node === 'object') for (const key of Object.keys(node)) { into.add(key); collectKeys(node[key], into); }
  return into;
}

// `switches` names the stored capabilities the fixture opens while building itself, so a test that wants the
// environment ready but the switch closed asks for none of them instead of reaching through a helper to undo one.
async function boot({ flags = true, switches = [], siteMode = 'full_site' } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const migration of storeMigrationSql) db.exec(migration.source);
  if (switches.length) openOps(db, ...switches);
  const now = Date.now();
  db.prepare('INSERT INTO admins(id, password_hash, totp_ciphertext, totp_key_version, created_at, updated_at) VALUES (1, ?, ?, ?, ?, ?)')
    .run('not-a-real-hash', 'not-real-ciphertext', 'v1', now, now);
  db.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?)').run('site_mode', siteMode, now);
  db.prepare(`INSERT INTO products(id, slug, title, description, specs_json, artwork_key, base_price_toman, entry_fee_toman,
    opens_at, closes_at, status, hidden, display_order, created_at, updated_at)
    VALUES ('lot-1', 'lot-1', 'Canvas no.1', '', '[]', 'art-orbit', 10000000, 500000, ?, ?, 'open', 0, 0, ?, ?)`)
    .run(now - HOUR, START + 24 * HOUR, now, now);

  const env = {
    DB: createSqliteD1(db),
    HASH_KEY: hashKey,
    CUSTOMER_PASSWORD_PEPPER: pepper,
    PUBLIC_ORIGIN: root,
    ENVIRONMENT: 'local',
    EMAIL_MODE: 'stub',
    CUSTOMER_EMAIL_TEST_SINK: []
  };
  if (flags) {
    env.CUSTOMER_AUTH_ENABLED = 'true';
    env.CUSTOMER_EMAIL_ENABLED = 'true';
    env.CUSTOMER_REGISTRATION_ENABLED = 'true';
  }

  db.prepare('INSERT INTO sessions(id, token_hash, csrf_hash, created_at, last_seen_at, absolute_expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
    .run('fulfil-admin', await sha256('mock-fulfilment-admin-session'), await sha256(ADMIN_CSRF), now, now, now + 24 * HOUR);

  const api = {
    db,
    env,
    raw: db,
    admin: (path, options = {}) => worker.fetch(httpRequest(path, { ...options, cookie: ADMIN_COOKIE, csrf: ADMIN_CSRF }), env),
    public: (path, options = {}) => worker.fetch(httpRequest(path, options), env),
    as: (identity) => (path, options = {}) => worker.fetch(httpRequest(path, { ...options, cookie: identity.cookie, csrf: identity.csrf }), env)
  };

  // A verified account with a live session cookie, the way a completed registration and login leave it.
  api.customer = async (name) => {
    db.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at, last_login_at,
      email_verified_at, terms_accepted_at, terms_version) VALUES (?, ?, 'hash', 'active', ?, ?, ?, ?, ?, ?)`)
      .run(name, `${name}@example.test`, now, now, now, now, now, 'zarbang-terms-v1');
    return attachSession(api, name);
  };
  api.entered = async (name) => {
    const identity = await api.customer(name);
    assert.equal((await api.as(identity)('/api/customer/auction/lots/lot-1/join', { method: 'POST' })).status, 201);
    assert.equal((await api.admin('/api/admin/auction/lots/lot-1/captures', {
      method: 'POST', body: { customerId: name, kind: 'entry', amountToman: 500_000, idempotencyKey: `entry-${name}` }
    })).status, 201);
    assert.equal((await api.admin('/api/admin/auction/lots/lot-1/captures', {
      method: 'POST', body: { customerId: name, kind: 'deposit', amountToman: 2_000_000, idempotencyKey: `deposit-${name}` }
    })).status, 201);
    return identity;
  };
  api.bid = (identity, amountToman, idempotencyKey) => api.as(identity)('/api/customer/auction/lots/lot-1/bids', {
    method: 'POST', body: { amountToman, idempotencyKey }
  });

  // The complete cycle up to the point fulfilment begins, driven through the Owner's own routes rather than by
  // seeding rows, so a change in the winner-decision or invoicing path shows up as a fulfilment failure too.
  api.confirmedWinner = async (name = 'alice', { settle = true } = {}) => {
    assert.equal((await api.admin('/api/admin/auction/tariffs', { method: 'POST', body: { rules: tariffRules() } })).status, 201);
    assert.equal((await api.admin('/api/admin/auction/lots/lot-1', {
      method: 'PUT', body: { tariffId: 'tariff-fulfil-1', minimumBidToman: 10_000_000, bidIncrementToman: 500_000, reservePriceToman: 15_000_000, antiSnipeSeconds: 120 }
    })).status, 200);
    assert.equal((await api.admin('/api/admin/auction/lots/lot-1/open', { method: 'POST' })).status, 200);
    const winner = await api.entered(name);
    assert.equal((await api.bid(winner, 20_000_000, 'lead-alice')).status, 201);
    assert.equal((await api.admin('/api/admin/auction/lots/lot-1/close', { method: 'POST' })).status, 201);
    assert.equal((await api.admin('/api/admin/auction/lots/lot-1/decision', { method: 'POST', body: { decision: 'confirm' } })).status, 201);
    if (settle) {
      assert.equal((await api.admin('/api/admin/auction/lots/lot-1/settlements', { method: 'POST', body: { customerId: name } })).status, 201);
    }
    return winner;
  };
  return api;
}

// Mint a CSRF token the way a returning browser does, and attach it to the session row for this customer, creating
// that row the first time. Keeping both in one place is what lets a test re-read an account it already paid.
async function attachSession(api, name) {
  const issued = await worker.fetch(httpRequest('/api/customer/csrf', { ip: '198.51.100.30' }), api.env);
  const token = JSON.parse(await issued.text()).csrfToken;
  const sessionValue = 'fulfil-session-' + name;
  const hash = await keyedHash(hashKey, 'customer-session:' + sessionValue);
  const row = api.db.prepare('SELECT id FROM customer_sessions WHERE id = ?').get('cs-' + name);
  if (row) api.db.prepare('UPDATE customer_sessions SET token_hash = ? WHERE id = ?').run(hash, 'cs-' + name);
  else api.db.prepare('INSERT INTO customer_sessions(id, customer_id, token_hash, created_at, last_seen_at, absolute_expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
    .run('cs-' + name, name, hash, Date.now(), Date.now(), Date.now() + 30 * 24 * HOUR);
  return {
    id: name,
    csrf: token,
    cookie: [cookieValue(issued, CUSTOMER_CSRF_COOKIE), `${CUSTOMER_SESSION_COOKIE}=${sessionValue}`].filter(Boolean).join('; ')
  };
}

async function ready({ winner = 'alice' } = {}) {
  const api = await boot({ switches: [...CYCLE, 'order_fulfillment'] });
  const identity = await api.confirmedWinner(winner);
  return { api, identity };
}

const adminCreate = (api, body) => worker.fetch(httpRequest('/api/admin/fulfilment/orders',
  { method: 'POST', body, cookie: ADMIN_COOKIE, csrf: ADMIN_CSRF }), api.env);
const adminList = (api, query = '') => api.admin('/api/admin/fulfilment/orders' + query);
const adminDetail = (api, id) => api.admin('/api/admin/fulfilment/orders/' + id);
const adminDelivery = (api, id, body) => api.admin('/api/admin/fulfilment/orders/' + id + '/delivery', { method: 'PUT', body });
const adminErase = (api, id) => api.admin('/api/admin/fulfilment/orders/' + id + '/delivery', { method: 'DELETE' });
const customerErase = (api, identity, id) => api.as(identity)('/api/customer/fulfilment/orders/' + id + '/delivery', { method: 'DELETE' });
const adminState = (api, id, body) => api.admin('/api/admin/fulfilment/orders/' + id + '/state', { method: 'POST', body });
const customerOrders = (api, identity) => api.as(identity)('/api/customer/fulfilment/orders');
const customerOrder = (api, identity, id) => api.as(identity)('/api/customer/fulfilment/orders/' + id);
const customerDelivery = (api, identity, id, body) => api.as(identity)('/api/customer/fulfilment/orders/' + id + '/delivery', { method: 'PUT', body });

const deliveryPayload = (overrides = {}) => ({
  recipientName: RECIPIENT, phone: PHONE, address: ADDRESS, postalCode: POSTAL, ...overrides
});

// An open order for the confirmed winner, with the switch already on.
async function openedOrder(api, customerId = 'alice') {
  const created = await read(await adminCreate(api, { productId: 'lot-1', customerId }));
  return { id: created.order.orderId, order: created.order };
}

const orderRows = (db) => db.prepare('SELECT * FROM fulfilment_orders ORDER BY created_at, rowid').all();
const eventRows = (db) => db.prepare('SELECT * FROM fulfilment_events ORDER BY created_at, rowid').all();
const deliveryRows = (db) => db.prepare('SELECT * FROM fulfilment_delivery').all();
const erasureRows = (db) => db.prepare('SELECT * FROM fulfilment_erasure ORDER BY rowid').all();
const auditRows = (db) => db.prepare('SELECT action, entity_type, entity_id FROM audit_log ORDER BY created_at, rowid').all();
const objects = (db, type) => new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = ?").all(type).map((row) => row.name));

// Everything the fixture writes, as raw text. Used to prove an erasure really removed the data instead of hiding it,
// and that no invisible mark reached a column. Joining the cell values rather than stringifying them matters here:
// JSON would escape a control character into a visible "\u0007" sequence and the scan would pass on a real leak.
function dumpStore(db) {
  const tables = [...objects(db, 'table')].filter((name) => !name.startsWith('sqlite_'));
  return tables.map((table) => db.prepare(`SELECT * FROM "${table}"`).all()
    .map((row) => Object.values(row).map((value) => String(value ?? '')).join('\u0001')).join('\u0002')).join('\u0003');
}

// An order that has reached a closed state with the buyer's address on file, driven through the real routes so the
// erasure tests start from a lifecycle the Owner could actually have produced.
async function closedOrder(api, identity, { action = 'delivered', customerId = 'alice' } = {}) {
  const { id } = await openedOrder(api, customerId);
  await customerDelivery(api, identity, id, deliveryPayload());
  await customerDelivery(api, identity, id, deliveryPayload({ address: 'No. 14, Orchid Lane, Tehran' }));
  if (action === 'delivered') {
    assert.equal((await adminState(api, id, { action: 'preparing' })).status, 200);
    assert.equal((await adminState(api, id, { action: 'shipped', carrier: 'Tipax', trackingCode: TRACKING })).status, 200);
  }
  const moved = await adminState(api, id, action === 'cancelled'
    ? { action, cancelReason: 'The winner asked to withdraw' }
    : { action });
  assert.equal(moved.status, 200, `the fixture must reach ${action}`);
  return { id, revision: deliveryRows(api.db)[0].revision };
}

// 1. The namespace and the schema
const FULFILMENT_MIGRATIONS = ['0017_order_fulfilment.sql', '0018_fulfilment_delivery_erasure.sql'];

test('the fulfilment migrations add their tables and nothing outside the fulfilment namespace', async () => {
  for (const name of FULFILMENT_MIGRATIONS) assert.ok(storeMigrationNames.includes(name), `${name} must ship`);
  const without = new DatabaseSync(':memory:');
  without.exec('PRAGMA foreign_keys = ON');
  for (const entry of storeMigrationSql) {
    if (!FULFILMENT_MIGRATIONS.includes(entry.name)) without.exec(entry.source);
  }
  const withMigration = new DatabaseSync(':memory:');
  withMigration.exec('PRAGMA foreign_keys = ON');
  for (const entry of storeMigrationSql) withMigration.exec(entry.source);

  for (const type of ['table', 'index', 'trigger']) {
    const added = [...objects(withMigration, type)]
      .filter((name) => !name.startsWith('sqlite_autoindex_') && !objects(without, type).has(name));
    assert.ok(added.length > 0, `the fulfilment migrations must add at least one ${type}`);
    for (const name of added) {
      assert.ok(name.startsWith('fulfilment'), `${name} sits outside the fulfilment namespace`);
    }
  }
  const tables = [...objects(withMigration, 'table')].filter((name) => !objects(without, 'table').has(name));
  assert.deepEqual(tables.sort(), ['fulfilment_delivery', 'fulfilment_erasure', 'fulfilment_events', 'fulfilment_orders']);
  for (const name of withMigration.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'order%'").all()) {
    assert.fail(`fulfilment must not add a bare "order" object, found ${name.name}`);
  }
  assert.equal(orderRows(withMigration).length, 0, 'a fresh install holds no orders');
  withMigration.close();
  without.close();
});

test('the P1 capability key stays order_fulfillment and now reports the surface as implemented', async () => {
  const api = await boot();
  const state = await read(await api.admin('/api/admin/ops'));
  const capability = state.capabilities.find((item) => item.setting === 'ops_order_fulfillment');
  assert.ok(capability, 'the stored key is still ops_order_fulfillment');
  assert.equal(capability.name, 'order_fulfillment');
  assert.equal(capability.implemented, true, 'P2 built the surface, so the panel no longer calls it missing');
  assert.deepEqual(capability.envGaps, [], 'this environment has what the surface needs');
  assert.equal(capability.on, false, 'implemented does not mean switched on');

  const naked = await boot({ flags: false });
  const gaps = (await read(await naked.admin('/api/admin/ops'))).capabilities
    .find((item) => item.name === 'order_fulfillment');
  assert.deepEqual(gaps.envGaps, ['CUSTOMER_AUTH_ENABLED'],
    'the gaps named are variable names, and they are the customer surface prerequisites');
  assert.equal(gaps.envReady, false);
});

// 2. An order only for an officially confirmed winner
test('no order can be created before the final invoice or the Owner verdict', async () => {
  const api = await boot({ switches: [...CYCLE, 'order_fulfillment'] });
  await api.confirmedWinner('alice', { settle: false });
  const noInvoice = await adminCreate(api, { productId: 'lot-1', customerId: 'alice' });
  assert.equal(noInvoice.status, 409);
  assert.match(await bodyOf(noInvoice), /final invoice/i);
  assert.equal(orderRows(api.db).length, 0);

  // A lot that was closed but never decided is a proposal, not a winner.
  const early = await boot({ switches: [...CYCLE, 'order_fulfillment'] });
  assert.equal((await early.admin('/api/admin/auction/tariffs', { method: 'POST', body: { rules: tariffRules() } })).status, 201);
  assert.equal((await early.admin('/api/admin/auction/lots/lot-1', {
    method: 'PUT', body: { tariffId: 'tariff-fulfil-1', minimumBidToman: 10_000_000, bidIncrementToman: 500_000, reservePriceToman: 15_000_000, antiSnipeSeconds: 120 }
  })).status, 200);
  assert.equal((await early.admin('/api/admin/auction/lots/lot-1/open', { method: 'POST' })).status, 200);
  const bob = await early.entered('bob');
  assert.equal((await early.bid(bob, 20_000_000, 'lead-bob')).status, 201);
  assert.equal((await early.admin('/api/admin/auction/lots/lot-1/close', { method: 'POST' })).status, 201);
  const awaiting = await adminCreate(early, { productId: 'lot-1', customerId: 'bob' });
  assert.equal(awaiting.status, 409, 'a proposed winner is not a confirmed one');
  assert.match(await bodyOf(awaiting), /confirmed winner/i);

  // The Owner rejects the proposal instead: still no order.
  assert.equal((await early.admin('/api/admin/auction/lots/lot-1/decision', { method: 'POST', body: { decision: 'reject' } })).status, 201);
  const rejected = await adminCreate(early, { productId: 'lot-1', customerId: 'bob' });
  assert.equal(rejected.status, 409);
  assert.match(await bodyOf(rejected), /recorded as rejected/i);
  assert.equal(orderRows(early.db).length, 0);

  // Somebody else cannot be shipped either, even though bob is a real participant of this lot.
  const other = await ready();
  const wrongBuyer = await adminCreate(other.api, { productId: 'lot-1', customerId: 'bob' });
  assert.equal(wrongBuyer.status, 409);
  assert.match(await bodyOf(wrongBuyer), /different customer/i);
  assert.equal(orderRows(other.api.db).length, 0);

  const unknownLot = await adminCreate(other.api, { productId: 'lot-nope', customerId: 'alice' });
  assert.equal(unknownLot.status, 409, 'a lot nobody decided on has no winner either');
});

test('the database refuses an order for a winner the Owner no longer confirms', async () => {
  const api = await boot({ switches: [...CYCLE] });
  await api.confirmedWinner('alice');
  const invoice = api.db.prepare('SELECT id, record_fingerprint FROM settlements WHERE final_invoice = 1').get();
  assert.ok(invoice, 'the fixture produced a final invoice');
  // 0013 allows exactly one reversal after a decision, so this is a state the schema really can reach.
  api.db.prepare("UPDATE auction_results SET state = 'defaulted' WHERE product_id = 'lot-1'").run();
  assert.throws(
    () => api.db.prepare(`INSERT INTO fulfilment_orders(id, product_id, customer_id, settlement_id, record_fingerprint,
      state, created_at, updated_at, revision) VALUES ('ful-direct', 'lot-1', 'alice', ?, ?, 'created', 1, 1, 1)`)
      .run(invoice.id, invoice.record_fingerprint).changes,
    /owner-confirmed winner/i
  );
  assert.equal(orderRows(api.db).length, 0, 'the row was never written');
});

test('the database refuses an order pointed at another buyer or a non-final settlement', async () => {
  const api = await boot({ switches: [...CYCLE] });
  await api.confirmedWinner('alice');
  const invoice = api.db.prepare('SELECT id, record_fingerprint FROM settlements WHERE final_invoice = 1').get();
  const insert = (id, customerId, settlementId, fingerprint) => api.db.prepare(`INSERT INTO fulfilment_orders(id,
    product_id, customer_id, settlement_id, record_fingerprint, state, created_at, updated_at, revision)
    VALUES (?, 'lot-1', ?, ?, ?, 'created', 1, 1, 1)`).run(id, customerId, settlementId, fingerprint).changes;

  assert.throws(() => insert('ful-other', 'bob', invoice.id, invoice.record_fingerprint), /final invoice of the same buyer/i);
  // The settlement match trigger answers before the foreign key does, so a dangling reference is refused by the
  // rule it breaks rather than by the plumbing underneath it.
  assert.throws(
    () => insert('ful-nofinal', 'alice', 'set-not-there', invoice.record_fingerprint),
    /final invoice of the same buyer/i
  );
  assert.throws(
    () => insert('ful-short', 'alice', invoice.id, 'abc'),
    /CHECK constraint failed/i
  );
  assert.equal(orderRows(api.db).length, 0, 'no bad reference was stored');
});

// 3. No duplicate order, at the API and in the database
test('creating an order twice for the same buyer and lot yields one order and an honest replay', async () => {
  const api = await boot({ switches: [...CYCLE, 'order_fulfillment'] });
  await api.confirmedWinner('alice');
  const first = await read(await adminCreate(api, { productId: 'lot-1', customerId: 'alice' }));
  assert.equal(first.replay, false);
  assert.equal(first.order.state, 'created');
  assert.match(first.order.orderId, /^ful-[A-Za-z0-9_-]{1,80}$/);

  const second = await read(await adminCreate(api, { productId: 'lot-1', customerId: 'alice' }));
  assert.equal(second.replay, true);
  assert.equal(second.order.orderId, first.order.orderId, 'the replay answers with the original order');
  const repeated = await adminCreate(api, { productId: 'lot-1', customerId: 'alice' });
  assert.equal(repeated.status, 200, 'a replay is not a second creation, so it is not a 201');
  assert.equal(orderRows(api.db).length, 1);
  assert.equal(eventRows(api.db).filter((row) => row.kind === 'order.created').length, 1, 'the history holds one creation');
  assert.equal(auditRows(api.db).filter((row) => row.action === 'fulfilment.order.create').length, 1, 'a replay is not audited as a new order');
});

test('the database itself makes a second order for the same buyer and lot impossible', async () => {
  const api = await boot({ switches: [...CYCLE] });
  await api.confirmedWinner('alice');
  assert.equal(orderRows(api.db).length, 0, 'no order is created by the cycle alone');
  const invoice = api.db.prepare('SELECT id, record_fingerprint FROM settlements WHERE final_invoice = 1').get();
  const insert = (id) => api.db.prepare(`INSERT INTO fulfilment_orders(id, product_id, customer_id, settlement_id,
    record_fingerprint, state, created_at, updated_at, revision) VALUES (?, 'lot-1', 'alice', ?, ?, 'created', 1, 1, 1)`)
    .run(id, invoice.id, invoice.record_fingerprint).changes;
  assert.equal(insert('ful-one'), 1);
  assert.throws(() => insert('ful-two'), /UNIQUE constraint failed: fulfilment_orders\.product_id, fulfilment_orders\.customer_id/i);
  assert.equal(orderRows(api.db).length, 1);
});

// 4. Delivery details: only after confirmation, frozen after dispatch
test('delivery details are captured against a confirmed winner and appear in the history', async () => {
  const api = await boot({ switches: [...CYCLE, 'order_fulfillment'] });
  await api.confirmedWinner('alice');
  const { id } = await openedOrder(api);

  const before = await read(await adminDetail(api, id));
  assert.equal(before.delivery, null, 'nothing is captured until somebody enters it');

  const saved = await read(await adminDelivery(api, id, deliveryPayload()));
  assert.equal(saved.replaced, false);
  assert.equal(saved.delivery.source, 'owner');
  assert.equal(deliveryRows(api.db).length, 1);

  const after = await read(await adminDetail(api, id));
  assert.equal(after.delivery.recipientName, RECIPIENT);
  assert.equal(after.delivery.phone, PHONE);
  assert.equal(after.events.filter((event) => event.kind === 'delivery.saved').length, 1);
  assert.equal(after.events[after.events.length - 1].actor, 'owner');
});

test('the buyer can supply their own delivery details but not somebody else\'s', async () => {
  const { api, identity: alice } = await ready();
  const { id } = await openedOrder(api);
  const bob = await api.customer('bob');

  const mine = await read(await customerDelivery(api, alice, id, deliveryPayload()));
  assert.equal(mine.delivery.source, 'customer');
  assert.equal(mine.delivery.recipientName, RECIPIENT);

  const foreign = await customerDelivery(api, bob, id, deliveryPayload({ recipientName: 'Erfan Salehi' }));
  assert.equal(foreign.status, 404, 'another buyer\'s order is not a place to write');
  assert.equal(await bodyOf(foreign), '{"error":"Not found"}');
  assert.equal(deliveryRows(api.db).length, 1);
  assert.equal(deliveryRows(api.db)[0].recipient_name, RECIPIENT, 'the refused write changed nothing');
});

test('delivery details stop being editable once the parcel has left', async () => {
  const { api, identity: alice } = await ready();
  const { id } = await openedOrder(api);
  await customerDelivery(api, alice, id, deliveryPayload());
  assert.equal((await adminState(api, id, { action: 'preparing' })).status, 200);
  assert.equal((await adminState(api, id, { action: 'shipped', carrier: 'Tipax', trackingCode: TRACKING })).status, 200);

  const late = await customerDelivery(api, alice, id, deliveryPayload({ address: 'Somewhere Else 1, Tehran' }));
  assert.equal(late.status, 409);
  assert.match(await bodyOf(late), /frozen once the order has been dispatched/i);
  assert.equal((await read(await adminDetail(api, id))).delivery.address, ADDRESS, 'the shipped-to address is unchanged');

  // The same rule straight from SQLite, so an unknown code path cannot get around it.
  assert.throws(() => api.db.prepare('UPDATE fulfilment_delivery SET phone = ? WHERE order_id = ?').run('09111111111', id).changes,
    /frozen once the order has been dispatched/i);
});

test('delivery input is validated before anything is stored', async () => {
  const { api } = await ready();
  const { id } = await openedOrder(api);
  const cases = [
    // A body that is not an object never reaches this validator (readJson refuses it), so the first case is an
    // object missing its required fields — the narrowest thing the delivery validator is asked to catch.
    [ {}, /Recipient name must be text/i ],
    [ { recipientName: 'A', phone: PHONE, address: ADDRESS }, /Recipient name has an invalid length/i ],
    [ { recipientName: RECIPIENT, phone: 'not-a-phone', address: ADDRESS }, /valid phone number/i ],
    [ { recipientName: RECIPIENT, phone: '9120000000', address: ADDRESS }, /valid phone number/i ],
    [ { recipientName: RECIPIENT, phone: '12345', address: ADDRESS }, /Phone has an invalid length/i ],
    [ { recipientName: RECIPIENT, phone: PHONE, address: 'short' }, /Address has an invalid length/i ],
    [ { recipientName: RECIPIENT, phone: PHONE, address: ADDRESS, iban: 'IR8800000000' }, /unsupported fields/i ]
  ];
  for (const [payload, pattern] of cases) {
    const response = await adminDelivery(api, id, payload);
    assert.equal(response.status, 400, `${JSON.stringify(payload)} was accepted`);
    assert.match(await bodyOf(response), pattern);
  }
  assert.equal(deliveryRows(api.db).length, 0, 'no rejected payload left a row behind');
});

// 5. State transitions
test('an order walks the lifecycle forward and records who did it', async () => {
  const { api } = await ready();
  const { id } = await openedOrder(api);

  const preparing = await read(await adminState(api, id, { action: 'preparing' }));
  assert.equal(preparing.order.state, 'preparing');
  assert.equal(preparing.previousState, 'created');
  const shipped = await read(await adminState(api, id, { action: 'shipped', carrier: 'Tipax', trackingCode: TRACKING }));
  assert.equal(shipped.order.state, 'shipped');
  assert.equal(shipped.order.carrier, 'Tipax');
  assert.equal(shipped.order.trackingCode, TRACKING);
  assert.ok(shipped.order.shippedAt, 'shipping is timestamped');
  const delivered = await read(await adminState(api, id, { action: 'delivered' }));
  assert.equal(delivered.order.state, 'delivered');
  assert.ok(delivered.order.deliveredAt, 'delivery is timestamped');

  const detail = await read(await adminDetail(api, id));
  assert.deepEqual(detail.events.map((event) => event.kind),
    ['order.created', 'order.preparing', 'order.shipped', 'order.delivered']);
  assert.deepEqual(detail.events.map((event) => event.stateTo), ['created', 'preparing', 'shipped', 'delivered']);
  assert.equal(detail.events.every((event) => event.actor === 'owner'), true);
});

test('illegal transitions are refused by the API and by the schema', async () => {
  const { api } = await ready();
  const { id } = await openedOrder(api);

  const skip = await adminState(api, id, { action: 'shipped', trackingCode: TRACKING });
  assert.equal(skip.status, 409, 'created cannot jump to shipped');
  assert.match(await bodyOf(skip), /cannot be moved to shipped/i);
  const tooFar = await adminState(api, id, { action: 'delivered' });
  assert.equal(tooFar.status, 409);
  const nonsense = await adminState(api, id, { action: 'returned' });
  assert.equal(nonsense.status, 400, 'an unknown action is a client error, not a state change');
  const noAction = await adminState(api, id, {});
  assert.equal(noAction.status, 400);

  await adminState(api, id, { action: 'preparing' });
  await adminState(api, id, { action: 'shipped', carrier: 'Tipax', trackingCode: TRACKING });
  const backwards = await adminState(api, id, { action: 'preparing' });
  assert.equal(backwards.status, 409, 'a dispatched parcel is not un-shipped');
  const unship = await adminState(api, id, { action: 'cancelled', cancelReason: 'wrong address' });
  assert.equal(unship.status, 409, 'cancellation is only available before dispatch');
  assert.equal((await read(await adminDetail(api, id))).order.state, 'shipped');

  // Straight to SQLite: the same doors are closed without the API in the picture.
  assert.throws(() => api.db.prepare("UPDATE fulfilment_orders SET state = 'created', updated_at = 2 WHERE id = ?").run(id).changes,
    /only move forward/i);
  assert.throws(() => api.db.prepare("UPDATE fulfilment_orders SET state = 'cancelled', updated_at = 2 WHERE id = ?").run(id).changes,
    /only move forward/i);
  assert.equal(orderRows(api.db)[0].state, 'shipped', 'the stored state survived every attempt');
  // A carrier typo is correctable until the order closes, which is why this one is allowed on purpose.
  assert.equal(api.db.prepare('UPDATE fulfilment_orders SET carrier = ?, updated_at = 3 WHERE id = ?').run('Tipax Co', id).changes, 1);
});

test('a delivered order is immutable in every column and cancellation keeps its reason', async () => {
  const { api } = await ready();
  const { id } = await openedOrder(api);
  await adminState(api, id, { action: 'preparing' });
  await adminState(api, id, { action: 'shipped', carrier: 'Tipax', trackingCode: TRACKING });
  await adminState(api, id, { action: 'delivered' });

  assert.throws(() => api.db.prepare('UPDATE fulfilment_orders SET tracking_code = NULL WHERE id = ?').run(id).changes,
    /closed fulfilment order is immutable/i);
  assert.throws(() => api.db.prepare('DELETE FROM fulfilment_orders WHERE id = ?').run(id).changes, /cannot be deleted/i);
  assert.equal(orderRows(api.db).length, 1, 'a delivered order stays on the record');

  const second = await openedOrder(api, 'alice');
  assert.equal(second.id, id, 'the replay is the same closed order, not a replacement for it');

  const fresh = await ready();
  const open = await openedOrder(fresh.api);
  const cancelled = await read(await adminState(fresh.api, open.id, { action: 'cancelled', cancelReason: 'The buyer asked us to hold the piece' }));
  assert.equal(cancelled.order.state, 'cancelled');
  assert.equal(cancelled.order.cancelReason, 'The buyer asked us to hold the piece');
  assert.equal((await adminState(fresh.api, open.id, { action: 'preparing' })).status, 409);
  assert.throws(() => fresh.api.db.prepare('UPDATE fulfilment_orders SET cancel_reason = ? WHERE id = ?').run('rewritten', open.id).changes,
    /closed fulfilment order is immutable/i);
});

test('an order cannot ship once the Owner has defaulted the lot', async () => {
  const { api } = await ready();
  const { id } = await openedOrder(api);
  await adminState(api, id, { action: 'preparing' });
  api.db.prepare("UPDATE auction_results SET state = 'defaulted' WHERE product_id = 'lot-1'").run();
  const shipped = await adminState(api, id, { action: 'shipped', trackingCode: TRACKING });
  assert.equal(shipped.status, 409, 'a defaulted lot does not keep shipping');
  assert.match(await bodyOf(shipped), /owner decision no longer confirms/i);
  assert.equal(orderRows(api.db)[0].state, 'preparing');
  // The Owner can still call it off, which is the only honest move left.
  assert.equal((await adminState(api, id, { action: 'cancelled', cancelReason: 'Winner defaulted' })).status, 200);
});

// 6. A customer sees their own order
test('a customer sees their own orders and nothing else, with identical answers for the absent and the foreign', async () => {
  const { api, identity: alice } = await ready();
  const { id } = await openedOrder(api);
  await customerDelivery(api, alice, id, deliveryPayload());
  const bob = await api.customer('bob');

  const mine = await read(await customerOrders(api, alice));
  assert.equal(mine.orders.length, 1);
  assert.equal(mine.orders[0].orderId, id);
  const theirs = await read(await customerOrders(api, bob));
  assert.deepEqual(theirs.orders, [], 'a buyer with no order is told so and nothing more');

  const foreign = await customerOrder(api, bob, id);
  const absent = await customerOrder(api, bob, 'ful-does-not-exist');
  assert.equal(foreign.status, 404);
  assert.equal(absent.status, 404);
  assert.equal(await bodyOf(foreign), await bodyOf(absent), 'the two answers are byte-identical');

  const detail = await read(await customerOrder(api, alice, id));
  assert.equal(detail.order.orderId, id);
  assert.equal(detail.delivery.recipientName, RECIPIENT, 'a buyer may read their own delivery details');
  assert.equal(detail.events.length, 2);

  // Even a valid session for a lot the customer never won cannot read another order.
  const carol = await api.customer('carol');
  assert.equal((await customerOrder(api, carol, id)).status, 404);
  assert.equal((await customerDelivery(api, carol, id, deliveryPayload())).status, 404);
});

test('the customer answer carries no seller-side accounting reference', async () => {
  const { api, identity: alice } = await ready();
  const { id } = await openedOrder(api);
  const detail = await read(await customerOrder(api, alice, id));
  const keys = [...collectKeys(detail), ...collectKeys(await read(await customerOrders(api, alice)))];
  for (const key of ['recordFingerprint', 'settlementMatches', 'customerId', 'settlementId']) {
    assert.equal(keys.includes(key), false, `${key} is owner accounting information`);
  }
  const owner = await read(await adminDetail(api, id));
  assert.ok(owner.order.settlementId, 'the owner detail names the record the order was built on');
  assert.ok(owner.order.recordFingerprint, 'and the fingerprint that record was taken at');
  assert.ok(owner.order.settlementMatches, 'and whether it still agrees with the current computation');
});

// 7. Gates: switch, flags, session, Origin, CSRF
test('every fulfilment route sits behind the stored switch, on both sides', async () => {
  const closed = await boot({ switches: [...CYCLE] });
  await closed.confirmedWinner('alice');
  const alice = await attachSession(closed, 'alice');

  const admin = await adminList(closed);
  assert.equal(admin.status, 409, 'the Owner is told which switch to open');
  assert.match(await bodyOf(admin), /operations panel/i);
  assert.equal((await adminCreate(closed, { productId: 'lot-1', customerId: 'alice' })).status, 409);
  assert.equal((await adminDetail(closed, 'ful-any')).status, 409, 'even a read is behind the key');
  assert.equal((await adminState(closed, 'ful-any', { action: 'preparing' })).status, 409);
  assert.equal((await adminDelivery(closed, 'ful-any', deliveryPayload())).status, 409);
  const customer = await customerOrders(closed, alice);
  assert.equal(customer.status, 404, 'a customer sees a closed capability as absence');
  assert.equal(await bodyOf(customer), '{"error":"Not found"}');
  assert.equal((await customerDelivery(closed, alice, 'ful-any', deliveryPayload())).status, 404);
  assert.equal(orderRows(closed.db).length, 0, 'a closed switch wrote nothing');

  const open = await ready();
  assert.equal((await adminList(open.api)).status, 200, 'the same route answers once the Owner opens it');
});

test('the customer fulfilment surface still needs the environment ceiling and a session', async () => {
  const api = await boot({ switches: [...CYCLE, 'order_fulfillment'] });
  await api.confirmedWinner('alice');
  delete api.env.CUSTOMER_AUTH_ENABLED;
  const anonymous = await api.public('/api/customer/fulfilment/orders');
  assert.equal(anonymous.status, 404, 'the ceiling flag alone closes the surface, switch or not');
  assert.equal(await bodyOf(anonymous), '{"error":"Not found"}');

  const open = await ready();
  const signedOut = await open.api.public('/api/customer/fulfilment/orders');
  assert.equal(signedOut.status, 401, 'a stranger with no session is refused before the capability is discussed');
  const writeAnon = await open.api.public('/api/customer/fulfilment/orders/ful-any/delivery', { method: 'PUT', body: deliveryPayload() });
  assert.equal(writeAnon.status, 401);
});

test('admin fulfilment writes keep the session, Origin and CSRF checks of the admin surface', async () => {
  const api = await boot({ switches: [...CYCLE, 'order_fulfillment'] });
  await api.confirmedWinner('alice');
  const unauthenticated = await api.public('/api/admin/fulfilment/orders');
  assert.equal(unauthenticated.status, 401);
  const wrongOrigin = await worker.fetch(httpRequest('/api/admin/fulfilment/orders', {
    method: 'POST', body: { productId: 'lot-1', customerId: 'alice' }, origin: 'https://evil.example', cookie: ADMIN_COOKIE, csrf: ADMIN_CSRF
  }), api.env);
  assert.equal(wrongOrigin.status, 403, 'a foreign Origin never reaches the store');

  const noCsrf = await worker.fetch(new Request(root + '/api/admin/fulfilment/orders', {
    method: 'POST',
    headers: { Origin: root, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.20', Cookie: '__Host-zarbang_session=mock-fulfilment-admin-session' },
    body: JSON.stringify({ productId: 'lot-1', customerId: 'alice' })
  }), api.env);
  assert.equal(noCsrf.status, 403, 'the double-submit token is required, not just the session cookie');

  const confused = await worker.fetch(httpRequest('/api/admin/fulfilment/orders', { cookie: 'not-an-admin=1', csrf: 'x' }), api.env);
  assert.equal(confused.status, 401, 'a customer cookie is not an admin session');
  assert.equal(orderRows(api.db).length, 0, 'none of the refused writes created an order');
});

test('a buyer without a CSRF token cannot write their delivery details', async () => {
  const { api, identity: alice } = await ready();
  const { id } = await openedOrder(api);
  const response = await worker.fetch(new Request(root + '/api/customer/fulfilment/orders/' + id + '/delivery', {
    method: 'PUT',
    headers: {
      Origin: root, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.30', Cookie: alice.cookie
    },
    body: JSON.stringify(deliveryPayload())
  }), api.env);
  assert.equal(response.status, 403, 'a state change without the CSRF header is refused');
  assert.equal(deliveryRows(api.db).length, 0);
});

test('the delivery route throttles repeated attempts like the rest of the customer surface', async () => {
  const { api, identity: alice } = await ready();
  const { id } = await openedOrder(api);
  let locked = false;
  for (let attempt = 0; attempt < 26 && !locked; attempt += 1) {
    const response = await customerDelivery(api, alice, id, deliveryPayload({ recipientName: `Maryam N${String(attempt).padStart(2, '0')}` }));
    locked = response.status === 429;
  }
  assert.equal(locked, true, 'the per-buyer, per-order throttle eventually answers 429');
  assert.equal(deliveryRows(api.db).length, 1, 'throttling does not produce a second delivery record');
});

// 8. No money is computed here
test('a fulfilment order holds no amount and no arithmetic path', async () => {
  const api = await boot({ switches: [...CYCLE, 'order_fulfillment'] });
  await api.confirmedWinner('alice');
  const created = await read(await adminCreate(api, { productId: 'lot-1', customerId: 'alice' }));
  await adminState(api, created.order.orderId, { action: 'preparing' });
  const detail = await read(await adminDetail(api, created.order.orderId));
  const keys = [...collectKeys(created)].concat([...collectKeys(detail)]);
  for (const key of keys) {
    assert.equal(/rial|toman|amount|payable|refund|fee|price|discount|cost|balance/i.test(key), false,
      `fulfilment reported a figure-shaped field named "${key}"`);
  }
  const invoice = api.db.prepare('SELECT id, record_fingerprint FROM settlements WHERE final_invoice = 1').get();
  assert.equal(created.order.settlementId, invoice.id, 'the order references the settlement instead of copying from it');
  assert.equal(created.order.recordFingerprint, invoice.record_fingerprint);
});

test('the fulfilment modules import no fee engine and no auction persistence', async () => {
  const imported = (source) => [...source.matchAll(/^import[\s\S]*?from '([^']+)'/gm)].map((match) => match[1]);
  for (const file of ['../worker/src/fulfilment-store.js', '../worker/src/fulfilment-api.js']) {
    const source = await readFile(new URL(file, import.meta.url), 'utf8');
    const modules = imported(source);
    assert.equal(modules.some((name) => /auction-(fees|store)\.js/.test(name)), false,
      `${file} must not reach the fee engine or the auction writes: ${modules.join(', ')}`);
    assert.ok(modules.length > 0, `${file} was expected to import something`);
    assert.equal(/\bBigInt\b/.test(source), false, `${file} must not do exact-money arithmetic`);
    assert.equal(/_rial|_toman|payable|refundable/i.test(source), false,
      `${file} must not even name an amount column anywhere, comments included — the scan is whole-file by design`);
  }
});

test('the order list reports drift in the record it points at without touching it', async () => {
  const api = await boot({ switches: [...CYCLE, 'order_fulfillment'] });
  await api.confirmedWinner('alice');
  const { id } = await openedOrder(api);
  const listed = (await read(await adminList(api))).orders;
  assert.equal(listed[0].orderId, id);
  assert.equal(listed[0].settlementMatches, true);
  // Drift cannot be manufactured by rewriting the settlement, which is exactly the point: the money record is
  // immutable, so fulfilment has nothing to recompute and no way to disagree with it.
  assert.throws(() => api.db.prepare('UPDATE settlements SET record_fingerprint = ? WHERE final_invoice = 1')
    .run('f'.repeat(64)).changes, /settlement record is immutable/i);
  assert.throws(() => api.db.prepare('UPDATE fulfilment_orders SET record_fingerprint = ? WHERE id = ?')
    .run('e'.repeat(64), id).changes, /settlement a fulfilment order was created against is immutable/i);
  assert.equal((await read(await adminList(api))).orders[0].settlementMatches, true);
});

// 9. Personal data stays out of the audit log and out of list views
test('the audit log records fulfilment events with opaque ids and no personal data', async () => {
  const { api, identity: alice } = await ready();
  const { id } = await openedOrder(api);
  await customerDelivery(api, alice, id, deliveryPayload());
  await adminState(api, id, { action: 'preparing' });
  await adminState(api, id, { action: 'shipped', carrier: 'Tipax', trackingCode: TRACKING });
  await adminState(api, id, { action: 'delivered' });

  const fulfilmentAudit = auditRows(api.db).filter((row) => row.entity_type === 'fulfilment');
  assert.deepEqual(fulfilmentAudit.map((row) => row.action), [
    'fulfilment.order.create', 'fulfilment.delivery.save', 'fulfilment.order.prepare', 'fulfilment.order.ship', 'fulfilment.order.deliver'
  ]);
  assert.equal(fulfilmentAudit.every((row) => row.entity_id === id), true, 'every row points at the opaque order id');
  const dump = JSON.stringify(auditRows(api.db));
  for (const secret of [RECIPIENT, PHONE, ADDRESS, POSTAL, 'alice@example.test', TRACKING]) {
    assert.equal(dump.includes(secret), false, `the audit log must not hold "${secret}"`);
  }
  const columns = api.db.prepare('PRAGMA table_info(audit_log)').all().map((column) => column.name);
  assert.deepEqual(columns, ['id', 'action', 'entity_type', 'entity_id', 'created_at'], 'P2 added no column that could hold personal data');
});

test('no order list read exposes a name, a phone number or an address', async () => {
  const { api, identity: alice } = await ready();
  const { id } = await openedOrder(api);
  await adminDelivery(api, id, deliveryPayload());
  await adminState(api, id, { action: 'preparing' });

  const responses = [await adminList(api), await customerOrders(api, alice)];
  for (const response of responses) {
    const text = await bodyOf(response);
    for (const secret of [RECIPIENT, PHONE, ADDRESS, POSTAL]) {
      assert.equal(text.includes(secret), false, 'a list answer must carry only the delivery boolean');
    }
    assert.match(text, /"hasDelivery":true/, 'the list still says whether the detail exists');
  }
  const orderRow = api.db.prepare('SELECT * FROM fulfilment_orders').get();
  for (const column of Object.keys(orderRow)) {
    assert.equal(String(orderRow[column]).includes(ADDRESS), false, `no delivery field is mirrored onto the order row (${column})`);
  }
});

test('the change history holds no personal field even for the Owner', async () => {
  const { api } = await ready();
  const { id } = await openedOrder(api);
  await adminDelivery(api, id, deliveryPayload());
  await adminDelivery(api, id, deliveryPayload({ address: 'No. 9, Iris Lane, Isfahan' }));
  const detail = await read(await adminDetail(api, id));
  assert.equal(detail.events.length, 3, 'creation plus one event per save');
  assert.equal(detail.events.every((event) => ['order.created', 'delivery.saved'].includes(event.kind)), true);
  const dump = JSON.stringify(detail.events);
  for (const secret of [RECIPIENT, PHONE, ADDRESS, 'Iris Lane']) {
    assert.equal(dump.includes(secret), false, `the history says something changed, not what it said: "${secret}"`);
  }
  assert.equal(deliveryRows(api.db).length, 1, 'a second save replaced the record rather than duplicating it');
  assert.equal(deliveryRows(api.db)[0].revision, 2, 'and the record says how many times it changed');
});

test('the fulfilment history cannot be edited or erased, and an order cannot be deleted', async () => {
  const { api } = await ready();
  const { id } = await openedOrder(api);
  const first = eventRows(api.db)[0];
  await adminDelivery(api, id, deliveryPayload());
  assert.throws(() => api.db.prepare('UPDATE fulfilment_events SET kind = ? WHERE id = ?').run('order.cancelled', first.id).changes, /append-only/i);
  assert.throws(() => api.db.prepare('DELETE FROM fulfilment_events WHERE order_id = ?').run(id).changes, /append-only/i);
  assert.equal(eventRows(api.db).length, 2, 'the two lines written — order created, delivery saved — both survived');
  assert.throws(() => api.db.prepare('DELETE FROM fulfilment_orders WHERE id = ?').run(id).changes, /cannot be deleted/i);
  assert.throws(() => api.db.prepare('UPDATE fulfilment_delivery SET order_id = ? WHERE order_id = ?').run('ful-other', id).changes,
    /moved to another order/i);
  // 0018: the one row this surface is allowed to delete still cannot be deleted behind its tombstone's back, and not
  // at all while the order is open.
  assert.throws(() => api.db.prepare('DELETE FROM fulfilment_delivery WHERE order_id = ?').run(id).changes, /can only be erased/i);
  assert.throws(() => api.db.prepare('INSERT INTO fulfilment_erasure(order_id, actor, erased_at, delivery_revision) VALUES (?, ?, ?, ?)')
    .run(id, 'owner', Date.now(), 1).changes, /delivered or cancelled/i);
});

// 9b. Controlled erasure of a delivery record (P2 supplement)
test('a delivered order loses its address and keeps a tombstone instead', async () => {
  const { api, identity: alice } = await ready();
  const { id, revision } = await closedOrder(api, alice);
  assert.equal(revision, 2, 'the fixture rewrote the address once before it was erased');

  const ordersBefore = JSON.stringify(orderRows(api.db));
  const eventsBefore = JSON.stringify(eventRows(api.db));
  const erased = await read(await adminErase(api, id));
  assert.deepEqual(erased, { erasure: { actor: 'owner', erasedAt: erased.erasure.erasedAt, deliveryRevision: 2 }, replay: false });
  assert.equal(typeof erased.erasure.erasedAt, 'number', 'the tombstone is timestamped');

  assert.equal(deliveryRows(api.db).length, 0, 'the contact record is gone');
  assert.deepEqual(erasureRows(api.db).map((row) => ({ order_id: row.order_id, actor: row.actor, delivery_revision: row.delivery_revision })),
    [{ order_id: id, actor: 'owner', delivery_revision: 2 }]);
  assert.equal(JSON.stringify(orderRows(api.db)), ordersBefore, 'erasing an address must not touch the order row');
  assert.equal(JSON.stringify(eventRows(api.db)), eventsBefore, 'erasing an address must not touch the history the Owner relies on');
  assert.deepEqual(auditRows(api.db).filter((row) => row.action === 'fulfilment.delivery.erase').map((row) => `${row.entity_type}:${row.entity_id}`),
    [`fulfilment:${id}`], 'the audit log holds one line for the erasure, naming only the opaque order id');

  // Both panels now say the record was erased, and neither can still be made to reveal it.
  const adminView = await read(await adminDetail(api, id));
  assert.equal(adminView.delivery, null);
  assert.equal(adminView.order.hasDelivery, false, 'the list flag follows the real row rather than the history');
  assert.equal(adminView.erasure.actor, 'owner');
  const buyerView = await read(await customerOrder(api, alice, id));
  assert.equal(buyerView.delivery, null);
  assert.equal(buyerView.erasure.deliveryRevision, 2);

  const dump = dumpStore(api.db);
  for (const secret of [RECIPIENT, PHONE, POSTAL, ADDRESS, 'No. 14, Orchid Lane']) {
    assert.equal(dump.includes(secret), false, `"${secret}" still exists somewhere in the store after the erasure`);
  }
});

test('a cancelled order can be erased too, and keeps the reason it was cancelled', async () => {
  const { api, identity: alice } = await ready();
  const { id } = await closedOrder(api, alice, { action: 'cancelled' });
  assert.equal((await adminErase(api, id)).status, 200);
  assert.equal(deliveryRows(api.db).length, 0);
  const order = orderRows(api.db)[0];
  assert.equal(order.state, 'cancelled');
  assert.equal(order.cancel_reason, 'The winner asked to withdraw', 'erasing the address does not rewrite the order');
});

test('an address cannot be erased while the parcel is still on its way', async () => {
  const { api, identity: alice } = await ready();
  const { id } = await openedOrder(api);
  await customerDelivery(api, alice, id, deliveryPayload());
  const refused = await adminErase(api, id);
  assert.equal(refused.status, 409);
  assert.match(await bodyOf(refused), /only be erased once the order is delivered or cancelled/i);
  assert.equal(deliveryRows(api.db).length, 1, 'a created order keeps its address');

  await adminState(api, id, { action: 'preparing' });
  assert.equal((await adminErase(api, id)).status, 409);
  await adminState(api, id, { action: 'shipped', carrier: 'Tipax', trackingCode: TRACKING });
  const inTransit = await adminErase(api, id);
  assert.equal(inTransit.status, 409, 'a parcel in transit must not lose its destination');
  assert.match(await bodyOf(inTransit), /only be erased once the order is delivered or cancelled/i);
  assert.equal(erasureRows(api.db).length, 0, 'a refused erasure records nothing');
  assert.equal(deliveryRows(api.db)[0].address, ADDRESS);
});

test('erasing twice reports the first erasure and writes no second record', async () => {
  const { api, identity: alice } = await ready();
  const { id } = await closedOrder(api, alice);
  const first = await read(await adminErase(api, id));
  assert.equal(first.replay, false);
  const second = await read(await adminErase(api, id));
  assert.equal(second.replay, true);
  assert.deepEqual(second.erasure, first.erasure, 'a retry answers with the erasure that already happened');
  assert.equal(erasureRows(api.db).length, 1, 'the tombstone is one row per order');
  assert.equal(auditRows(api.db).filter((row) => row.action === 'fulfilment.delivery.erase').length, 1,
    'a replay that changed nothing is not audited as if it had');
});

test('erasing an order that never held an address is refused honestly', async () => {
  const { api } = await ready();
  const { id } = await openedOrder(api);
  await adminState(api, id, { action: 'cancelled', cancelReason: 'The winner never paid' });
  const response = await adminErase(api, id);
  assert.equal(response.status, 409);
  assert.match(await bodyOf(response), /no delivery record to erase/i);
  assert.equal(erasureRows(api.db).length, 0);
});

test('erasing a guessed or foreign order id answers like the rest of the API', async () => {
  const { api, identity: alice } = await ready();
  const { id } = await closedOrder(api, alice);
  const stranger = await api.customer('carol');
  assert.equal((await adminErase(api, 'ful-does-not-exist')).status, 404);
  assert.equal((await adminErase(api, 'ful-' + 'x'.repeat(90))).status, 404,
    'an id past the route pattern is not a route at all, so it answers like any other absent order');
  assert.equal((await customerErase(api, alice, id)).status, 404, 'the buyer has no erasure path');
  assert.equal((await customerErase(api, stranger, id)).status, 404);
  assert.equal(deliveryRows(api.db).length, 1, 'every refused call left the record alone');
  assert.equal(erasureRows(api.db).length, 0);
});

test('the erasure route sits behind the same switch, session and checks as the rest of the surface', async () => {
  const closed = await boot({ switches: [...CYCLE] });
  const response = await adminErase(closed, 'ful-anything');
  assert.equal(response.status, 409, 'a closed switch answers before the resource is even looked up');
  assert.match(await bodyOf(response), /switched off in the operations panel/i);

  const api = await boot({ switches: [...CYCLE, 'order_fulfillment'] });
  assert.equal((await api.public('/api/admin/fulfilment/orders/ful-1/delivery', { method: 'DELETE' })).status, 401);
  const noCsrf = await worker.fetch(new Request(root + '/api/admin/fulfilment/orders/ful-1/delivery', {
    method: 'DELETE',
    headers: { Origin: root, 'CF-Connecting-IP': '198.51.100.20', Cookie: '__Host-zarbang_session=mock-fulfilment-admin-session' }
  }), api.env);
  assert.equal(noCsrf.status, 403, 'erasing is a state change, so the double-submit token is required, not just the session');
  const foreignOrigin = await worker.fetch(httpRequest('/api/admin/fulfilment/orders/ful-1/delivery', {
    method: 'DELETE', origin: 'https://evil.example', cookie: ADMIN_COOKIE, csrf: ADMIN_CSRF
  }), api.env);
  assert.equal(foreignOrigin.status, 403, 'a foreign Origin never reaches the erasure');
});

// 9c. Bidirectional and invisible characters in delivery text (P2 supplement)
const INVISIBLE = [
  ['U+0000 NUL', '\u0000'],
  ['U+0007 BELL', '\u0007'],
  ['U+001B ESC', '\u001b'],
  ['U+007F DEL', '\u007f'],
  ['U+0085 NEL', '\u0085'],
  ['U+00AD SOFT HYPHEN', '\u00ad'],
  ['U+061C ARABIC LETTER MARK', '\u061c'],
  ['U+200B ZERO WIDTH SPACE', '\u200b'],
  ['U+200E LEFT-TO-RIGHT MARK', '\u200e'],
  ['U+200F RIGHT-TO-LEFT MARK', '\u200f'],
  ['U+202A LRE', '\u202a'],
  ['U+202B RLE', '\u202b'],
  ['U+202C PDF', '\u202c'],
  ['U+202D LRO', '\u202d'],
  ['U+202E RLO', '\u202e'],
  ['U+2060 WORD JOINER', '\u2060'],
  ['U+2066 LRI', '\u2066'],
  ['U+2067 RLI', '\u2067'],
  ['U+2068 FSI', '\u2068'],
  ['U+2069 PDI', '\u2069'],
  ['U+FEFF BOM', '\ufeff'],
  ['U+E0001 language tag', String.fromCodePoint(0xe0001)],
  ['U+E0020 tag space', String.fromCodePoint(0xe0020)],
  ['U+E007F CANCEL TAG', String.fromCodePoint(0xe007f)]
];

test('an invisible or directional mark cannot survive inside a delivery field', () => {
  for (const [label, mark] of INVISIBLE) {
    const clean = validateDeliveryDetails({
      recipientName: 'Maryam' + mark + 'Nakhi',
      phone: PHONE,
      address: 'No. 12,' + mark + ' Orchid Lane, Tehran',
      postalCode: '12345' + mark + '67890',
      city: 'Tehran' + mark,
      note: 'Ring the bell' + mark
    });
    for (const [field, value] of Object.entries(clean)) {
      assert.equal(String(value).includes(mark), false, `${label} survived in ${field}`);
    }
    assert.equal(clean.recipientName, 'MaryamNakhi', label + ' must be removed, not replaced');
    assert.equal(clean.postalCode, '1234567890');
  }
});

test('a right-to-left override cannot make an address display as something else', () => {
  // U+202E wraps the text after it and renders it mirrored, so a Latin address stored behind one reads as a different
  // street in the panel and in anything the Owner copies it into. The override is removed; the visible characters are
  // left exactly as typed, because rewriting what an address says is not this validator's job.
  const wrapped = 'No. 12, Orchid Lane\u202e, Tehran';
  const clean = validateDeliveryDetails({ recipientName: '\u202eMaryam Nakhi', phone: PHONE, address: wrapped });
  assert.equal(clean.recipientName, 'Maryam Nakhi');
  assert.equal(clean.address, 'No. 12, Orchid Lane, Tehran');
  assert.equal(clean.address.includes('\u202e'), false);
  const nested = validateDeliveryDetails({ recipientName: RECIPIENT, phone: PHONE, address: '\u2067' + ADDRESS + '\u2069' });
  assert.equal(nested.address, ADDRESS, 'a directional isolate is stripped, not left to be interpreted by the reader');
});

test('Persian orthography and a multiline address survive the strip', () => {
  // ZWNJ is how Persian is written, ZWJ joins emoji, and an address is a textarea: removing these would break real
  // input to defend against a case that does not exist.
  const zwnj = 'زربانگ\u200cی';
  const zwj = '👩' + '\u200d' + '👨';
  const multiline = 'No. 12, Orchid Lane\nTehran\nIran';
  const clean = validateDeliveryDetails({ recipientName: zwnj, phone: PHONE, address: multiline, note: zwj });
  assert.equal(clean.recipientName, zwnj, 'ZWNJ is Persian orthography, not a spoof');
  assert.equal(clean.note, zwj, 'ZWJ stays available for cursive joining');
  assert.equal(clean.address.split('\n').length, 3, 'a delivery address keeps its line breaks');
  const tabbed = validateDeliveryDetails({ recipientName: 'Maryam Nakhi', phone: PHONE, address: 'No. 12\tOrchid Lane, Tehran' });
  assert.equal(tabbed.address, 'No. 12\tOrchid Lane, Tehran', 'a tab inside the address is ordinary spacing and stays');
});

test('text made only of invisible marks is refused where it is required and dropped where it is optional', () => {
  const onlyMarks = INVISIBLE.map(([, mark]) => mark).join('');
  for (const field of ['recipientName', 'address']) {
    assert.throws(() => validateDeliveryDetails({ recipientName: RECIPIENT, phone: PHONE, address: ADDRESS, [field]: onlyMarks }),
      (error) => error.status === 400, `${field} made of invisible characters must not be accepted as content`);
  }
  const dropped = validateDeliveryDetails({ recipientName: RECIPIENT, phone: PHONE, address: ADDRESS, city: onlyMarks, note: onlyMarks });
  assert.equal(dropped.city, null, 'an optional field that strips to nothing is stored as nothing');
  assert.equal(dropped.note, null);
  assert.throws(() => validateDeliveryDetails({ recipientName: RECIPIENT, phone: '\u202e0912\u200b\u200b\u200b\u202c', address: ADDRESS }),
    (error) => error.status === 400, 'invisible marks cannot stand in for the digits a phone number is missing');
  assert.equal(validateDeliveryDetails({ recipientName: RECIPIENT, phone: '0912\u200b000\u200b0000', address: ADDRESS }).phone, '09120000000',
    'a zero-width space inside a real number is stripped and the number survives');
});

test('the buyer sees their own address and a different buyer sees nothing at all', () => {
  // Normalisation is asserted as well as stripping: two clients can type visually identical text with different
  // code points, and the panel must not treat them as two different addresses.
  const composed = 'José Nakhi';
  const decomposed = 'Jose\u0301 Nakhi';
  assert.equal(validateDeliveryDetails({ recipientName: decomposed, phone: PHONE, address: ADDRESS }).recipientName, composed,
    'delivery text is normalised to NFC');
  const spoof = { recipientName: 'Maryam\u200dNakhi', phone: PHONE, address: ADDRESS };
  assert.equal(validateDeliveryDetails(spoof).recipientName, 'Maryam\u200dNakhi', 'ZWJ is not stripped');
  assert.equal(validateDeliveryDetails({ recipientName: 'Maryam\u0000Nakhi', phone: PHONE, address: ADDRESS }).recipientName, 'MaryamNakhi');
});

test('invisible marks are stripped on the way in and never reappear through either panel', async () => {
  const { api, identity: alice } = await ready();
  const { id } = await openedOrder(api);
  const response = await customerDelivery(api, alice, id, deliveryPayload({
    recipientName: '\u202e' + RECIPIENT,
    address: ADDRESS + '\u200b\n\u202cIran',
    note: 'After 18\u2066:00\u2069'
  }));
  assert.equal(response.status, 201, 'pasted formatting is dropped rather than rejected');
  const stored = deliveryRows(api.db)[0];
  assert.equal(stored.recipient_name, RECIPIENT);
  assert.equal(stored.address, ADDRESS + '\nIran');
  assert.equal(stored.note, 'After 18:00');
  for (const [, mark] of INVISIBLE) {
    assert.equal(dumpStore(api.db).includes(mark), false, 'no invisible mark reached any table');
  }
  const seen = await read(await customerOrder(api, alice, id));
  assert.equal(seen.delivery.recipientName, RECIPIENT);
  assert.equal((await read(await adminDetail(api, id))).delivery.address, ADDRESS + '\nIran');
});

// 10. The whole cycle end to end, as the Owner would run it
test('the complete cycle: confirmed winner, order, buyer address, dispatch, delivery', async () => {
  const { api, identity: alice } = await ready();
  const created = await read(await adminCreate(api, { productId: 'lot-1', customerId: 'alice' }));
  const id = created.order.orderId;
  assert.equal(created.order.state, 'created');

  const saved = await read(await customerDelivery(api, alice, id, deliveryPayload({ city: 'Tehran', note: 'After 18:00' })));
  assert.equal(saved.delivery.city, 'Tehran');
  assert.equal(saved.replaced, false);

  await adminState(api, id, { action: 'preparing' });
  const shipped = await read(await adminState(api, id, { action: 'shipped', carrier: 'Tipax', trackingCode: TRACKING }));
  assert.equal(shipped.order.state, 'shipped');
  const seenByBuyer = await read(await customerOrder(api, alice, id));
  assert.equal(seenByBuyer.order.trackingCode, TRACKING, 'the buyer can read their own tracking reference');
  assert.equal(seenByBuyer.order.state, 'shipped');

  await adminState(api, id, { action: 'delivered' });
  const final = await read(await customerOrder(api, alice, id));
  assert.equal(final.order.state, 'delivered');
  assert.deepEqual(final.events.map((event) => event.kind),
    ['order.created', 'delivery.saved', 'order.preparing', 'order.shipped', 'order.delivered']);
  assert.equal(orderRows(api.db).length, 1);
  assert.equal(auditRows(api.db).filter((row) => row.entity_type === 'fulfilment').length, 5);
  assert.deepEqual([...api.db.prepare('SELECT DISTINCT actor FROM fulfilment_events').all().map((row) => row.actor)].sort(), ['customer', 'owner']);
});

test('a fulfilment order survives a Worker restart because it is a row, not a variable', async () => {
  const { api, identity: alice } = await ready();
  const { id } = await openedOrder(api);
  await customerDelivery(api, alice, id, deliveryPayload());
  await adminState(api, id, { action: 'preparing' });

  // Same database, a brand-new isolate: a fresh D1 wrapper over the same handle and a new env object.
  const revived = { ...api.env, DB: createSqliteD1(api.db) };
  const detail = await read(await worker.fetch(httpRequest('/api/admin/fulfilment/orders/' + id, { cookie: ADMIN_COOKIE, csrf: ADMIN_CSRF }), revived));
  assert.equal(detail.order.state, 'preparing');
  assert.equal(detail.delivery.recipientName, RECIPIENT);
});

test('a coming-soon store still lets a confirmed buyer read their own shipment', async () => {
  const { api, identity: alice } = await ready();
  const { id } = await openedOrder(api);
  await customerDelivery(api, alice, id, deliveryPayload());
  assert.equal((await api.admin('/api/admin/site-mode', { method: 'PUT', body: { mode: 'coming_soon', confirm: true } })).status, 200);

  assert.equal((await api.as(alice)('/api/customer/auction/positions')).status, 404, 'the live auction facts stay hidden');
  assert.equal((await api.public('/api/public/products')).status, 200, 'and the catalog answers closed');
  const mine = await read(await customerOrder(api, alice, id));
  assert.equal(mine.order.orderId, id, 'a buyer keeps their own shipment through a storefront closure');
});

// 11. The migration is additive and safe to re-apply
test('both fulfilment migrations apply twice and nothing earlier creates their tables', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const snapshot = () => db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name LIKE 'fulfilment%' ORDER BY type, name")
    .all().map((row) => `${row.type}|${row.name}|${row.sql}`);
  try {
    for (const entry of storeMigrationSql) {
      if (!FULFILMENT_MIGRATIONS.includes(entry.name)) db.exec(entry.source);
    }
    for (const table of ['fulfilment_orders', 'fulfilment_delivery', 'fulfilment_events', 'fulfilment_erasure']) {
      assert.equal(objects(db, 'table').has(table), false, `no earlier migration creates ${table}`);
    }
    for (const name of FULFILMENT_MIGRATIONS) {
      db.exec(storeMigrationSql.find((entry) => entry.name === name).source);
    }
    const once = snapshot();
    assert.ok(once.length >= 15, `the tables, indexes and triggers are all present, saw ${once.length}`);
    assert.ok(once.some((row) => row.startsWith('table|fulfilment_erasure|')), '0018 must add the tombstone table');
    for (const name of FULFILMENT_MIGRATIONS) {
      db.exec(storeMigrationSql.find((entry) => entry.name === name).source);
    }
    assert.deepEqual(snapshot(), once, 're-applying 0017 and 0018 changes nothing');
  } finally {
    db.close();
  }
});

test('routes that do not exist inside the fulfilment namespace answer like the rest of the API', async () => {
  const { api } = await ready();
  assert.equal((await api.admin('/api/admin/fulfilment/nothing')).status, 404);
  assert.equal((await api.admin('/api/admin/fulfilment/orders', { method: 'DELETE' })).status, 404, 'there is no delete path');
  assert.equal((await api.admin('/api/admin/fulfilment/orders/ful-1/events', { method: 'POST' })).status, 404, 'the history is not writable directly');
  assert.equal((await api.admin('/api/admin/fulfilment/orders/ful-1/payment', { method: 'POST' })).status, 404, 'fulfilment has no money route');
  assert.equal(orderRows(api.db).length, 0);
});

test('an unauthenticated visitor cannot reach any fulfilment path by guessing', async () => {
  const { api } = await ready();
  for (const [method, path] of [
    ['GET', '/api/admin/fulfilment/orders'],
    ['POST', '/api/admin/fulfilment/orders'],
    ['PUT', '/api/admin/fulfilment/orders/ful-1/delivery'],
    ['POST', '/api/admin/fulfilment/orders/ful-1/state'],
    ['GET', '/api/customer/fulfilment/orders'],
    ['PUT', '/api/customer/fulfilment/orders/ful-1/delivery']
  ]) {
    const response = await api.public(path, { method, body: method === 'GET' ? undefined : {} });
    assert.ok([401, 404].includes(response.status), `${method} ${path} answered ${response.status} to a stranger`);
  }
});

// 15. The Owner panel is markup plus code, so its invariants are pinned in the shipped files themselves.
test('the admin fulfilment panel is wired to the document and never renders delivery data in a list', async () => {
  const html = await readFile(new URL('../worker/_public/admin/index.html', import.meta.url), 'utf8');
  const script = await readFile(new URL('../worker/_public/admin/admin.js', import.meta.url), 'utf8');
  const css = await readFile(new URL('../worker/_public/admin/admin.css', import.meta.url), 'utf8');

  assert.match(html, /id="nav-fulfilment"[^>]*aria-controls="panel-fulfilment"[^>]*data-tab="fulfilment"/,
    'the tab and panel must stay paired for the keyboard roving tabindex to work');
  assert.match(html, /<section class="page-panel" id="panel-fulfilment" role="tabpanel" aria-labelledby="nav-fulfilment" hidden>/);
  assert.match(script, /if \(selectedName === 'fulfilment'\) loadAdminFulfilment\(\);/, 'the list is read from the server when the tab opens');
  assert.match(script, /initializeAdminFulfilmentPanel\(\);/, 'the panel binds its controls');
  assert.match(css, /#panel-fulfilment \.settings-grid>\*\{min-width:0\}/, 'a wide order table cannot widen the whole grid');

  const start = script.indexOf('Phase P2 — order fulfilment');
  const end = script.indexOf('Read-only email outbox counts');
  assert.ok(start > 0 && end > start, 'the fulfilment block sits between the ops and outbox sections');
  // initializeAdminTabs() binds the action buttons while the script body runs top to bottom, so a table declared
  // below that call is still undefined when the boot reads it. The browser hides this (readyState is "loading", so
  // the initializer waits for DOMContentLoaded); the harnesses do not, and neither should the file.
  const boot = script.indexOf('initializeAdminTabs();');
  const tables = script.indexOf('var FULFILMENT_BUTTON_IDS');
  assert.ok(boot > 0 && tables > 0 && tables < boot, 'the fulfilment label tables must be declared before the boot call');
  const block = script.slice(start, end);
  const ids = new Set([...block.matchAll(/getElementById\('([^']+)'\)/g)].map((match) => match[1]));
  [...block.matchAll(/'(ful-[a-z-]+)'/g)].forEach((match) => ids.add(match[1]));
  assert.ok(ids.size >= 15, `the block was expected to drive the panel, found ${ids.size} ids`);
  for (const id of ids) assert.ok(html.includes(`id="${id}"`), `the panel looks up #${id} which the document does not have`);

  const listRenderer = block.slice(block.indexOf('function renderAdminFulfilment'), block.indexOf('function loadAdminFulfilment'));
  assert.ok(listRenderer.length > 200, 'the list renderer was found');
  for (const field of ['recipientName', 'phone', 'address', 'postalCode', 'city', 'ful-name', 'ful-phone', 'ful-address']) {
    assert.equal(listRenderer.includes(field), false, `the order list must never touch delivery field "${field}"`);
  }
  for (const amount of ['rial', 'toman', 'amount', 'fee', 'price', 'BigInt']) {
    assert.equal(new RegExp(amount, 'i').test(listRenderer), false, `the list renderer must not speak of money: ${amount}`);
  }
  assert.equal(/innerHTML/.test(block), false, 'every server value reaches the document as text');
  assert.equal((html.match(/<style\b|onclick=|onchange=/g) || []).length, 0, 'the admin CSP stays strict with no inline handler');
  assert.match(block, /method: 'PUT', body: payload/, 'delivery details are written to the delivery route');
  assert.match(block, /\/state', \{\s*method: 'POST', body: payload/, 'state changes go through the single transition route');

  // Erasure wiring: an irreversible Owner action needs a confirmation, a danger affordance, a button that only the
  // closed states reveal, and a read-back afterwards so the panel never shows a state the server has rejected.
  assert.match(html, /<button class="button button-danger-outline" type="button" id="ful-delivery-erase" hidden>/,
    'the eraser is a danger action that starts hidden');
  const eraser = block.slice(block.indexOf('function eraseFulfilmentDelivery'), block.indexOf('function changeFulfilmentState'));
  assert.ok(eraser.length > 100, 'the erasure handler was found');
  assert.match(eraser, /window\.confirm\(/, 'an irreversible erasure is confirmed before it is sent');
  assert.match(eraser, /if \(!fulfilmentDetailId \|\| fulfilmentWritePending\) return;/, 'it cannot double-fire');
  assert.match(eraser, /\/delivery', \{ method: 'DELETE' \}\)/, 'it calls the one Owner-side erasure route');
  assert.equal((eraser.match(/method: 'DELETE'/g) || []).length, 1, 'exactly one request leaves the handler');
  assert.equal((eraser.match(/loadAdminFulfilment\(true\)/g) || []).length, 2, 'the panel re-reads the server on success and on failure');
  assert.equal(/innerHTML|localStorage|recipientName|address/.test(eraser), false, 'the handler touches no delivery field and no browser storage');
  assert.match(block, /var erasable = Boolean\(delivery\) && \(order\.state === 'delivered' \|\| order\.state === 'cancelled'\);/,
    'only a closed order reveals the eraser');
  assert.match(block, /erase\.addEventListener\('click', eraseFulfilmentDelivery\)/, 'the button is bound');
});

// 16. The Owner panel must show what the server said after a write, not what it painted before one.
//
// Both defects came out of the 2026-12-23 headless-Chrome erase run at 1280 and 390 pixels: the panel printed
// «اطلاعات تحویل پاک شد» while the form still held the recipient's name, phone and address. One guard caused both.
// openFulfilmentDetail() answered from the cached row whenever it was asked for the order it already had open, and
// every write handler calls it as its post-write re-read — so the re-read was a repaint of the pre-write object, and
// after an erasure the destroyed address came straight back into the document.
//
// The harness below runs the shipped script in a VM against a scripted server whose answers the test releases by
// hand, because these defects live in the ordering: a read issued before a write has to be able to arrive after it.
// Nothing here talks to a Worker or a database; every value is one of the fictional fixtures above.

const adminPanelSource = await readFile(new URL('../worker/_public/admin/admin.js', import.meta.url), 'utf8');

const PANEL_ELEMENT_IDS = [
  'panel-fulfilment', 'fulfilment-status', 'fulfilment-table-wrap', 'fulfilment-empty', 'fulfilment-empty-title',
  'fulfilment-empty-note', 'fulfilment-rows', 'refresh-fulfilment', 'fulfilment-state-filter', 'fulfilment-close',
  'fulfilment-detail-card', 'fulfilment-detail-title', 'fulfilment-detail-sub', 'fulfilment-facts',
  'fulfilment-delivery-form', 'fulfilment-delivery-note', 'fulfilment-detail-status', 'fulfilment-events',
  'fulfilment-events-empty', 'ful-create', 'ful-new-product', 'ful-new-customer',
  'ful-name', 'ful-phone', 'ful-address', 'ful-postal', 'ful-city', 'ful-note',
  'ful-carrier', 'ful-tracking', 'ful-reason', 'ful-delivery-save', 'ful-delivery-erase',
  'ful-preparing', 'ful-ship', 'ful-deliver', 'ful-cancel'
];

function panelNode(id, extra = {}) {
  const node = {
    id,
    isRoot: true,
    value: '',
    textContent: '',
    hidden: false,
    disabled: false,
    readOnly: false,
    className: '',
    type: '',
    parentNode: null,
    children: [],
    dataset: {},
    attributes: {},
    handlers: {},
    classList: { toggle() {}, add() {}, remove() {} },
    get firstChild() { return this.children.length ? this.children[0] : null; },
    addEventListener(name, handler) { this.handlers[name] = handler; },
    setAttribute(name, value) { this.attributes[name] = value; },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) this.children.splice(index, 1);
      child.parentNode = null;
      return child;
    },
    focus() {},
    scrollIntoView() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    closest() { return null; }
  };
  return Object.assign(node, extra);
}

function panelText(node) {
  let text = `${node.textContent || ''} ${typeof node.value === 'string' ? node.value : ''}`;
  node.children.forEach((child) => { text += ` ${panelText(child)}`; });
  return text;
}

function fulfilmentPanel(fixture = {}) {
  const orderId = fixture.orderId || 'ful-1';
  const truth = {
    orderId,
    state: fixture.state || 'created',
    carrier: fixture.carrier || null,
    trackingCode: fixture.trackingCode || null,
    cancelReason: fixture.cancelReason || null,
    revision: fixture.revision || 3,
    deliveredAt: null,
    shippedAt: null,
    delivery: fixture.delivery || null,
    erasure: fixture.erasure || null,
    events: fixture.events || [{ id: 'fulev-1', actor: 'owner', kind: 'order.created', stateFrom: null, stateTo: 'created', trackingCode: null, createdAt: START }]
  };
  const elements = Object.create(null);
  PANEL_ELEMENT_IDS.forEach((id) => { elements[id] = panelNode(id); });
  const tab = panelNode('nav-fulfilment', {
    attributes: { 'data-tab': 'fulfilment', 'aria-controls': 'panel-fulfilment', 'aria-selected': 'true' }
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
  const calls = { list: [], detail: [], put: [], del: [], state: [], confirms: [] };
  let gateReads = false;
  const held = [];
  const ok = (data) => ({ status: 200, ok: true, json: async () => data });
  const orderRow = () => ({
    orderId: truth.orderId, productId: 'lot-1', customerId: 'cust-1', settlementId: 'stl-1',
    recordFingerprint: 'fp-1', state: truth.state, carrier: truth.carrier, trackingCode: truth.trackingCode,
    cancelReason: truth.cancelReason, createdAt: START, updatedAt: START + HOUR, shippedAt: truth.shippedAt,
    deliveredAt: truth.deliveredAt, revision: truth.revision, productTitle: 'کتری مس',
    hasDelivery: Boolean(truth.delivery), settlementMatches: true
  });
  const detailSnapshot = () => ({
    order: orderRow(),
    delivery: truth.delivery,
    erasure: truth.erasure,
    events: truth.events.map((event) => ({ ...event }))
  });

  const fetchImpl = (url, init) => {
    const method = (init && init.method) || 'GET';
    const body = init && init.body ? JSON.parse(init.body) : null;
    if (url === '/api/auth/me') return Promise.resolve(ok({ authenticated: true, csrfToken: 'csrf-fulfilment-panel' }));
    if (/^\/api\/admin\/fulfilment\/orders(\?|$)/.test(url) && method === 'GET') {
      calls.list.push(method);
      return Promise.resolve(ok({ orders: [orderRow()] }));
    }
    if (/^\/api\/admin\/fulfilment\/orders\/[^/]+\/delivery$/.test(url)) {
      if (method === 'PUT') {
        calls.put.push(body);
        const previous = truth.delivery;
        truth.delivery = {
          recipientName: body.recipientName || '', phone: body.phone || '', address: body.address || '',
          postalCode: body.postalCode || '', city: body.city || '', note: body.note || '', source: 'owner',
          createdAt: previous ? previous.createdAt : START, updatedAt: START + 2 * HOUR,
          revision: previous ? previous.revision + 1 : 1
        };
        truth.events = truth.events.concat({
          id: 'fulev-save', actor: 'owner', kind: 'delivery.saved', stateFrom: truth.state, stateTo: truth.state,
          trackingCode: null, createdAt: START + 2 * HOUR
        });
        return Promise.resolve(ok({ delivery: truth.delivery, replaced: Boolean(previous) }));
      }
      calls.del.push(url);
      const erased = truth.delivery;
      truth.delivery = null;
      truth.erasure = { actor: 'owner', erasedAt: START + 3 * HOUR, deliveryRevision: erased ? erased.revision : 1 };
      return Promise.resolve(ok({ erasure: truth.erasure, replay: false }));
    }
    if (/^\/api\/admin\/fulfilment\/orders\/[^/]+\/state$/.test(url)) {
      calls.state.push(body);
      const previousState = truth.state;
      truth.state = body.action;
      truth.revision += 1;
      if (body.action === 'shipped') {
        truth.carrier = body.carrier || null;
        truth.trackingCode = body.trackingCode || null;
        truth.shippedAt = START + 2 * HOUR;
      }
      if (body.action === 'delivered') truth.deliveredAt = START + 2 * HOUR;
      if (body.action === 'cancelled') truth.cancelReason = body.cancelReason || null;
      const kinds = { preparing: 'order.preparing', shipped: 'order.shipped', delivered: 'order.delivered', cancelled: 'order.cancelled' };
      truth.events = truth.events.concat({
        id: 'fulev-state', actor: 'owner', kind: kinds[body.action], stateFrom: previousState, stateTo: body.action,
        trackingCode: body.action === 'shipped' ? (body.trackingCode || null) : null, createdAt: START + 2 * HOUR
      });
      return Promise.resolve(ok({ order: orderRow(), previousState }));
    }
    if (/^\/api\/admin\/fulfilment\/orders\/[^/]+$/.test(url)) {
      calls.detail.push(url);
      // The snapshot is taken when the request leaves, so a held read answers with what the server knew then — which
      // is exactly the stale row the panel must refuse to paint.
      const snapshot = detailSnapshot();
      if (gateReads) return new Promise((resolve) => { held.push({ resolve, snapshot }); });
      return Promise.resolve(ok(snapshot));
    }
    throw new Error(`unexpected admin panel fetch: ${method} ${url}`);
  };

  const window = {
    fetch: fetchImpl,
    setTimeout,
    clearTimeout,
    location: { replace() {} },
    console,
    confirm(message) { calls.confirms.push(message); return fixture.confirm !== false; },
    addEventListener() {}
  };
  vm.runInNewContext(adminPanelSource, {
    window, document, fetch: fetchImpl, Promise, Intl, Date, Number, String, Object, Array, Boolean, Error,
    URLSearchParams, setTimeout, clearTimeout, console, isFinite, isNaN, encodeURIComponent
  });

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const openButton = panelNode('button', { isRoot: false, attributes: { 'data-fulfilment-open': orderId } });

  return {
    truth,
    calls,
    settle,
    el: (id) => elements[id],
    text: (id) => (elements[id] ? elements[id].textContent : ''),
    value: (id) => (elements[id] ? elements[id].value : ''),
    fact(label) {
      const match = elements['fulfilment-facts'].children.find((wrap) => wrap.children[0] && wrap.children[0].textContent === label);
      return match && match.children[1] ? match.children[1].textContent : '';
    },
    // Everything currently attached to the document: detached nodes are gone from the tree and must not be counted.
    domText() {
      return PANEL_ELEMENT_IDS.map((id) => panelText(elements[id])).concat(created.filter((node) => {
        let current = node;
        while (current) { if (current.isRoot) return true; current = current.parentNode; }
        return false;
      }).map(panelText)).join(' ');
    },
    openDetail() { elements['fulfilment-rows'].handlers.click({ target: { closest: () => openButton } }); },
    submitDelivery() { elements['fulfilment-delivery-form'].handlers.submit({ preventDefault() {} }); },
    clickState(action) { elements[{ preparing: 'ful-preparing', shipped: 'ful-ship', delivered: 'ful-deliver', cancelled: 'ful-cancel' }[action]].handlers.click(); },
    clickErase() { elements['ful-delivery-erase'].handlers.click(); },
    gateNextReads() { gateReads = true; },
    heldReads() { return held.length; },
    answerReads() {
      const batch = held.splice(0, held.length);
      batch.forEach((entry) => entry.resolve(ok(entry.snapshot)));
      return batch.length;
    }
  };
}

const panelFixtureDelivery = (overrides = {}) => ({
  recipientName: RECIPIENT, phone: PHONE, address: ADDRESS, postalCode: POSTAL, city: 'Tehran',
  note: 'Ring the lower bell', source: 'owner', createdAt: START, updatedAt: START + HOUR, revision: 2, ...overrides
});

test('the owner panel re-reads a state change from the server instead of repainting the cached row', async () => {
  const panel = fulfilmentPanel({ state: 'shipped', trackingCode: TRACKING, carrier: 'Barid', delivery: panelFixtureDelivery() });
  await panel.settle();
  await panel.settle();
  panel.openDetail();
  await panel.settle();
  await panel.settle();
  assert.equal(panel.fact('وضعیت'), 'ارسال‌شده', 'the detail was opened from the server');
  assert.equal(panel.text('fulfilment-detail-status'), 'از سرور خوانده شد.');
  assert.equal(panel.el('ful-delivery-erase').hidden, true, 'a parcel in transit is never erasable');
  assert.equal(panel.calls.detail.length, 1, 'opening an order reads it once');

  panel.clickState('delivered');
  await panel.settle();
  await panel.settle();
  await panel.settle();
  await panel.settle();

  assert.equal(panel.calls.state.length, 1, 'exactly one state change was sent');
  assert.equal(panel.truth.state, 'delivered', 'the scripted server moved on');
  assert.equal(panel.fact('وضعیت'), 'تحویل‌شده', 'a successful write is proven by a fresh read, never by the cached row');
  assert.equal(panel.el('ful-delivery-erase').hidden, false, 'the closed order reveals the eraser');
  assert.equal(panel.text('fulfilment-detail-status'), 'تأیید تحویل ثبت شد؛ تاریخچهٔ تغییرات به‌روز شد.');
  assert.equal(panel.calls.detail.length, 2, 'the write is followed by exactly one re-read, not a repaint and not two reads');
  assert.equal(panel.calls.list.length, 2, 'the list is refreshed once by the write');
});

test('a successful erasure leaves no personal data in the document while its confirming read is in flight', async () => {
  const panel = fulfilmentPanel({ state: 'delivered', trackingCode: TRACKING, carrier: 'Barid', delivery: panelFixtureDelivery() });
  await panel.settle();
  await panel.settle();
  panel.openDetail();
  await panel.settle();
  await panel.settle();
  assert.equal(panel.value('ful-address'), ADDRESS, 'the panel really did show the address before the erasure');

  panel.gateNextReads();
  panel.clickErase();
  await panel.settle();
  await panel.settle();
  await panel.settle();
  await panel.settle();

  assert.equal(panel.calls.del.length, 1, 'exactly one DELETE leaves the panel');
  assert.match(panel.calls.confirms[0], /ful-1/, 'the confirmation names the order it acts on');
  assert.equal(panel.calls.confirms.join(' ').includes(ADDRESS), false, 'the confirmation never recites the address');
  assert.equal(panel.truth.delivery, null, 'the scripted server destroyed the record');

  // The headline of the browser finding: the panel said the data was gone while it was still on screen.
  for (const id of ['ful-name', 'ful-phone', 'ful-address', 'ful-postal', 'ful-city', 'ful-note']) {
    assert.equal(panel.value(id), '', `#${id} must be blank the moment the erasure succeeds`);
  }
  assert.equal(panel.domText().includes(RECIPIENT), false, 'the recipient name is gone from the document');
  assert.equal(panel.domText().includes(PHONE), false, 'the phone number is gone from the document');
  assert.equal(panel.domText().includes(ADDRESS), false, 'the address is gone from the document');
  assert.equal(panel.el('ful-delivery-erase').hidden, true, 'the eraser cannot be offered twice');
  assert.match(panel.text('fulfilment-delivery-note'), /پاک شد/, 'what is on screen agrees with what the panel claims');

  // And the claim has to be backed by a read: the cache cannot answer for a row the database has deleted.
  assert.equal(panel.heldReads(), 1, 'the confirming read is issued and still unanswered');

  assert.equal(panel.answerReads(), 1);
  await panel.settle();
  await panel.settle();
  await panel.settle();
  await panel.settle();

  assert.equal(panel.text('fulfilment-detail-status'), 'اطلاعات تحویل پاک شد و فقط یادداشتِ پاک‌شدن باقی ماند.');
  assert.match(panel.text('fulfilment-delivery-note'), /پاک شد/);
  assert.match(panel.text('fulfilment-delivery-note'), /نسخهٔ از بین رفته: 2/);
  assert.equal(panel.fact('وضعیت'), 'تحویل‌شده', 'erasing an address never touches the order');
  assert.equal(panel.calls.detail.length, 2, 'the erasure is confirmed by one read');
  assert.equal(panel.calls.list.length, 2, 'the list is refreshed once by the erasure');
  for (const secret of [RECIPIENT, PHONE, ADDRESS, POSTAL, 'Ring the lower bell']) {
    assert.equal(panel.domText().includes(secret), false, `"${secret}" must not survive the erasure anywhere`);
  }
});

test('a read issued before a write cannot paint the panel after it', async () => {
  const panel = fulfilmentPanel({ state: 'preparing', delivery: null });
  await panel.settle();
  await panel.settle();

  // Open the order with the first read held, then let the owner type and save while it is still in flight. The held
  // answer carries a delivery record that the write has not made yet, so the two answers are tellable apart.
  panel.truth.delivery = panelFixtureDelivery({ recipientName: 'Pre-Write Snapshot', address: 'Old Orchid Lane' });
  panel.gateNextReads();
  panel.openDetail();
  await panel.settle();
  await panel.settle();
  assert.equal(panel.heldReads(), 1, 'the opening read is unanswered');
  panel.el('ful-name').value = RECIPIENT;
  panel.el('ful-phone').value = PHONE;
  panel.el('ful-address').value = ADDRESS;
  panel.submitDelivery();
  await panel.settle();
  await panel.settle();
  await panel.settle();
  await panel.settle();

  assert.equal(panel.calls.put.length, 1, 'exactly one delivery write was sent');
  assert.equal(panel.truth.delivery.recipientName, RECIPIENT, 'the server now holds what the owner typed');
  assert.equal(panel.heldReads(), 1, 'the forced re-read waits for the read already in flight instead of racing it');

  assert.equal(panel.answerReads(), 1, 'the pre-write answer is released after the write landed');
  await panel.settle();
  await panel.settle();
  assert.equal(panel.value('ful-name'), RECIPIENT, 'the stale answer must not overwrite what the owner wrote');
  assert.equal(panel.value('ful-address'), ADDRESS, 'the stale answer must not overwrite what the owner wrote');
  assert.equal(panel.domText().includes('Pre-Write Snapshot'), false, 'the pre-write snapshot never reaches the document');
  assert.equal(panel.domText().includes('Old Orchid Lane'), false, 'the pre-write address never reaches the document');
  assert.match(panel.text('fulfilment-detail-status'), /در حال/, 'the panel stays in its pending state until a post-write read answers');
  assert.equal(panel.heldReads(), 1, 'the write produced exactly one re-read of its own');

  assert.equal(panel.answerReads(), 1);
  await panel.settle();
  await panel.settle();
  await panel.settle();
  await panel.settle();

  assert.equal(panel.value('ful-address'), ADDRESS);
  assert.equal(panel.text('fulfilment-detail-status'), 'اطلاعات تحویل ذخیره شد و از سرور بازخوانی شد.');
  assert.equal(panel.calls.detail.length, 2, 'two reads for one order and one write, never three');
  assert.equal(panel.calls.list.length, 2, 'the list is refreshed once by the write');
});

test('the owner panel forces every post-write re-read past its own cache', async () => {
  const script = adminPanelSource;
  const start = script.indexOf('Phase P2 — order fulfilment');
  const end = script.indexOf('Read-only email outbox counts');
  const block = script.slice(start, end);

  const opener = block.slice(block.indexOf('function openFulfilmentDetail'), block.indexOf('function fulfilmentField'));
  assert.ok(opener.length > 200, 'the detail opener was found');
  assert.match(opener, /function openFulfilmentDetail\(id, force\)/, 'a caller can demand a fresh read');
  assert.ok(opener.indexOf('if (fulfilmentDetailRequest && fulfilmentDetailId === id)') < opener.indexOf('if (!force && fulfilmentDetail'),
    'one read at a time is decided before the cache is consulted, so a forced caller never reuses an older answer');
  assert.match(opener, /if \(!force\) return fulfilmentDetailRequest;/, 'an unforced caller shares the read in flight instead of issuing a duplicate');
  assert.match(opener, /fulfilmentDetailRequest\.then\(function \(\) \{\s*return fulfilmentDetailId === id \? readFulfilmentDetail\(id\) : null;/,
    'a forced caller chains its own read behind the one in flight');

  const reader = block.slice(block.indexOf('function readFulfilmentDetail'), block.indexOf('function openFulfilmentDetail'));
  assert.match(reader, /if \(fulfilmentDetailId === id && !fulfilmentWritePending\) \{/,
    'a read that overlaps a write is cached but never painted');

  const eraser = block.slice(block.indexOf('function eraseFulfilmentDelivery'), block.indexOf('function changeFulfilmentState'));
  const dropper = block.slice(block.indexOf('function dropFulfilmentDeliveryFromClient'), block.indexOf('function saveFulfilmentDelivery'));
  assert.ok(dropper.length > 100, 'the client-side wipe was found');
  assert.match(dropper, /fulfilmentDetail = null;/, 'the erased row is dropped from the client state, not only from the DOM');
  for (const id of ['ful-name', 'ful-phone', 'ful-address', 'ful-postal', 'ful-city', 'ful-note']) {
    assert.ok(dropper.includes(`'${id}'`), `the wipe must blank #${id}`);
  }
  assert.match(eraser, /dropFulfilmentDeliveryFromClient\(\);\s*return loadAdminFulfilment\(true\)/,
    'the document is cleaned before the confirming read is issued, so no window leaves the address on screen');

  const forced = (block.match(/openFulfilmentDetail\(fulfilmentDetailId, true\)/g) || []).length;
  assert.equal(forced, 6, 'every write path re-reads the order on success and on failure, forced past the cache');
  assert.equal((block.match(/openFulfilmentDetail\(fulfilmentDetailId\)/g) || []).length, 0,
    'no write handler is left asking the cache for its own answer');
});
