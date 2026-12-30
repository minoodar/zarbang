import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import worker from '../worker/src/index.js';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import { createSession } from '../worker/src/auth.js';
import { keyedHash } from '../worker/src/security.js';
import { CUSTOMER_CSRF_COOKIE, CUSTOMER_SESSION_COOKIE } from '../worker/src/customer-auth.js';
import { OPS_PANEL_NAMES, OPS_SWITCHES, readOpsSwitches, opsState } from '../worker/src/ops-switches.js';
import { closeOps, openOps, setOps, setOpsRaw } from '../scripts/lib/ops-switches.mjs';

// Phase P1 — the eight operational capabilities. What is pinned here is the behaviour the Owner asked for and the
// safety that comes with it: each capability has its own stored key, every one starts closed, a closed switch is
// enforced inside the API rather than only in the panel, opening one never opens its neighbours, and a switch keeps its
// value across a restart because it is a row in the settings table and not a Worker variable.
//
// Local evidence only. No migration has been applied to a deployed database, no production flag or secret has been
// touched, and no registration, payment, auction or message has been executed anywhere real.

const root = 'https://zarbang.test';
const localOrigin = 'http://localhost:5173';
const hashKey = 'ops-test-hash-key-0123456789abcdef0123456789';
const pepper = 'ops-test-only-pepper-0123456789abcdef0123456789';
const HOUR = 3_600_000;
const storeUrl = new URL('../worker/migrations/store/', import.meta.url);
const storeNames = (await readdir(storeUrl)).filter((name) => name.endsWith('.sql')).sort();
const storeSql = new Map(await Promise.all(storeNames.map(async (name) => [name, await readFile(new URL(name, storeUrl), 'utf8')])));

const ACCOUNT_PAGES = new Map([
  ['/account/', 'account/index.html'],
  ['/account/auth', 'account/auth.html'],
  ['/account/dashboard', 'account/dashboard.html']
]);
function assetStub() {
  return { ASSETS: { fetch: async (request) => {
    const path = new URL(request.url).pathname;
    const file = ACCOUNT_PAGES.get(path);
    if (!file) return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
    const body = await readFile(new URL('../worker/_public/' + file, import.meta.url), 'utf8');
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  } } };
}

// `switches` names the capabilities the fixture opens while building itself, so a test that wants the ceiling open and
// the switch closed asks for none of them instead of reaching through a helper to undo a default.
function boot({ skipSwitchMigration = false, flags = false, switches = [], siteMode = 'coming_soon' } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const switchMigrations = ['0016_operational_switches.sql', '0023_operational_switch_entry_intake.sql',
    '0024_operational_switch_follow_site_mode.sql'];
  for (const name of storeNames) {
    if (skipSwitchMigration && switchMigrations.includes(name)) continue;
    db.exec(storeSql.get(name));
  }
  if (switches.length) openOps(db, ...switches);
  const now = Date.now();
  db.prepare('INSERT INTO admins(id, password_hash, totp_ciphertext, totp_key_version, created_at, updated_at) VALUES (1, ?, ?, ?, ?, ?)')
    .run('not-a-real-hash', 'not-real-ciphertext', 'v1', now, now);
  db.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?)').run('site_mode', siteMode, now);
  db.prepare(`INSERT INTO products(id, slug, title, description, specs_json, artwork_key, base_price_toman, entry_fee_toman,
    opens_at, closes_at, status, hidden, display_order, created_at, updated_at)
    VALUES ('lot-1', 'lot-1', 'Canvas no.1', '', '[]', 'art-orbit', 10000000, 500000, ?, ?, 'open', 0, 0, ?, ?)`)
    .run(now - HOUR, now + 24 * HOUR, now, now);
  const env = {
    DB: createSqliteD1(db),
    HASH_KEY: hashKey,
    CUSTOMER_PASSWORD_PEPPER: pepper,
    PUBLIC_ORIGIN: root,
    ENVIRONMENT: 'local',
    EMAIL_MODE: 'stub',
    CUSTOMER_EMAIL_TEST_SINK: [],
    ...assetStub()
  };
  if (flags) {
    env.CUSTOMER_AUTH_ENABLED = 'true';
    env.CUSTOMER_EMAIL_ENABLED = 'true';
    env.CUSTOMER_REGISTRATION_ENABLED = 'true';
    env.LOCAL_PAYMENT_SIMULATOR = 'true';
  }
  return { db, env, now };
}

async function adminSession(env) {
  const session = await createSession(env);
  return { token: session.token, csrf: session.csrf };
}

const settingValue = (db, key) => db.prepare('SELECT setting_value FROM site_settings WHERE setting_key = ?').get(key)?.setting_value;
const auditRows = (db) => db.prepare('SELECT action, entity_type, entity_id FROM audit_log ORDER BY created_at, rowid').all();

async function call(env, path, { method = 'GET', body, session, identity, origin = root, ip = '198.51.100.40', idempotency, csrf } = {}) {
  const headers = { Origin: origin };
  if (ip) headers['CF-Connecting-IP'] = ip;
  if (idempotency) headers['Idempotency-Key'] = idempotency;
  if (csrf) headers['X-CSRF-Token'] = csrf;
  if (session) {
    headers.Cookie = `__Host-zarbang_session=${session.token}; __Host-zarbang_csrf=${session.csrf}`;
    if (method !== 'GET') headers['X-CSRF-Token'] = session.csrf;
  }
  if (identity) {
    headers.Cookie = identity.cookie;
    if (method !== 'GET') headers['X-CSRF-Token'] = identity.csrf;
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await worker.fetch(new Request(root + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch (_) { payload = text; }
  return { status: response.status, payload, headers: response.headers };
}

const getOps = (env, session) => call(env, '/api/admin/ops', { session });
const putOps = (env, session, body) => call(env, '/api/admin/ops', { method: 'PUT', body, session });
function rows(state) {
  const map = Object.create(null);
  for (const item of state.payload.capabilities) map[item.name] = item;
  return map;
}

// A verified account with a live session cookie, created the way the auction fixture creates one, so the customer
// routes behind the participation switch can be reached at all.
async function customerIdentity(env, db, now) {
  db.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at, last_login_at,
    email_verified_at, terms_accepted_at, terms_version) VALUES ('ops-customer', 'ops-customer@example.test', 'hash', 'active', ?, ?, ?, ?, ?, ?)`)
    .run(now, now, now, now, now, 'zarbang-terms-v1');
  const issued = await call(env, '/api/customer/csrf', {});
  assert.equal(issued.status, 200, JSON.stringify(issued.payload));
  const csrf = issued.payload.csrfToken;
  const token = 'ops-customer-session-token';
  db.prepare('INSERT INTO customer_sessions(id, customer_id, token_hash, created_at, last_seen_at, absolute_expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
    .run('ops-cs-1', 'ops-customer', await keyedHash(hashKey, 'customer-session:' + token), now, now, now + 30 * 24 * HOUR);
  const lines = issued.headers.getSetCookie();
  const csrfCookie = lines.map((line) => line.split(';')[0]).find((pair) => pair.startsWith(CUSTOMER_CSRF_COOKIE + '='));
  assert.ok(csrfCookie, 'the customer CSRF cookie is what the state-change guard checks');
  return { csrf, cookie: `${csrfCookie}; ${CUSTOMER_SESSION_COOKIE}=${token}` };
}

// The seven stored keys, their panel order, one-migration-per-key seeding and the fact that the whole chain leaves all
// seven following the site mode are pinned once, in test/migrations.test.js ("0024 moves the seven seeded switches to
// follow and cannot write anything else"). They were duplicated here; this file now tests the layer and the API only.

test('a fresh database reports eight capabilities, all closed while Coming Soon is on, with the ceiling named', async () => {
  const { env } = boot();
  const session = await adminSession(env);
  const state = await getOps(env, session);
  assert.equal(state.status, 200);
  assert.deepEqual(state.payload.capabilities.map((item) => item.name), OPS_PANEL_NAMES.slice());
  assert.equal(state.payload.siteMode, 'coming_soon', 'the response names the master switch it derived from');
  assert.equal(state.payload.siteModeOpen, false);
  assert.equal(state.payload.masterSwitch, 'site_mode');
  const table = rows(state);
  assert.equal(table.public_site.setting, 'site_mode', 'public site visibility stays the managed site mode key');
  assert.equal(table.public_site.on, false, 'coming_soon means the public site capability is closed');
  for (const name of Object.keys(OPS_SWITCHES)) {
    assert.equal(table[name].setting, OPS_SWITCHES[name], name + ': the panel names the stored key');
    assert.equal(table[name].on, false, name + ': following a closed site means closed');
    assert.equal(table[name].stored, true, name + ': its migration wrote the row');
    assert.equal(table[name].unrecognized, false);
    assert.ok(Array.isArray(table[name].envGaps), name + ': the ceiling gaps are a list');
    assert.equal(table[name].source, 'follow', name + ': the answer comes from Coming Soon, not from its own row');
    assert.equal(table[name].followsSiteMode, true, name + ': no capability is the exception that needs a second confirmation');
  }
  assert.equal(table.customer_accounts.envGaps.includes('CUSTOMER_AUTH_ENABLED'), true);
  assert.deepEqual(table.entry_intake.envGaps, ['ENTRY_API_ENABLED'], 'the panel names the variable the intake ceiling reads');
  assert.equal(table.entry_intake.envReady, false, 'and says a fresh install cannot take entries yet');
  // Phase P2 landed the fulfilment surface, so the panel no longer calls it unimplemented. The two facts the Owner
  // still needs stay separate: the switch is stored closed (asserted in the loop above) and the environment ceiling
  // is unmet, which is exactly the gap list the customer-account capability reports.
  assert.equal(table.order_fulfillment.implemented, true, 'the panel reports the surface that now exists');
  assert.deepEqual(table.order_fulfillment.envGaps, table.customer_accounts.envGaps,
    'fulfilment is gated by the same customer-account ceiling and says so');
  assert.equal(table.order_fulfillment.envReady, false, 'a fresh install is not ready to take orders');
});

test('a database that never saw the switch seed migrations follows the site mode, never outruns it', async () => {
  const { db, env } = boot({ skipSwitchMigration: true });
  const session = await adminSession(env);
  const state = await getOps(env, session);
  assert.equal(state.status, 200, 'the panel still answers, so the Owner can see why nothing works');
  for (const item of state.payload.capabilities) {
    if (item.name === 'public_site') continue;
    assert.equal(item.on, false, item.name + ': absence means closed while the site is closed');
    assert.equal(item.stored, false, item.name + ': the missing row is reported, not hidden');
    assert.equal(item.source, 'follow', item.name + ': a missing row is the same instruction as the follow sentinel');
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM site_settings WHERE setting_key LIKE 'ops_%'").get().n, 0);
  // The point of the derivation: with no switch rows at all, opening the one public key opens the product.
  assert.equal((await putOps(env, session, { changes: { public_site: true }, confirm: true })).status, 200);
  const open = rows(await getOps(env, session));
  for (const name of Object.keys(OPS_SWITCHES)) {
    if (name === 'online_payment') continue;
    assert.equal(open[name].on, true, name + ': opening the site opens the capability with no second confirmation');
  }
  assert.equal(open.online_payment.on, true, 'a database with no rows at all follows too — the payment pin is a seeded row, not code');
  assert.equal(open.online_payment.envReady, false, 'and the ceiling still says there is no verified gateway behind it');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM site_settings WHERE setting_key LIKE 'ops_%'").get().n, 0,
    'deriving from the site mode writes no rows, so the control set stays as small as it was');
});

test('an unrecognised stored value reads as closed and is reported as drift', async () => {
  const { db, env } = boot();
  for (const value of ['TRUE', '1', 'yes', '', '  true  ']) setOpsRaw(db, OPS_SWITCHES.online_payment, value);
  const state = await opsState(env, 'online_payment');
  assert.equal(state.on, false, 'no near-miss spelling of true ever opens a capability');
  assert.equal(state.unrecognized, true, 'the Owner is told the row was not understood');
  assert.equal(state.stored, true);
});

test('a settings table that cannot be read leaves every capability closed', async () => {
  const broken = { DB: { prepare: () => { throw new Error('database unavailable'); } } };
  const state = await readOpsSwitches(broken);
  assert.equal(state.readFailed, true);
  for (const name of Object.keys(OPS_SWITCHES)) assert.equal(state.switches[name].on, false, name + ': a failed read opens nothing');
  const single = await opsState(broken, 'customer_accounts');
  assert.equal(single.on, false);
  assert.equal(single.readFailed, true);
});

test('the write endpoint refuses anything that is not a confirmed allowlisted boolean-or-follow change set', async () => {
  const { db, env } = boot();
  const session = await adminSession(env);
  const rejected = [
    ['no confirmation', { changes: { online_payment: true } }],
    ['confirmation is not the boolean true', { changes: { online_payment: true }, confirm: 'yes' }],
    ['no capability named', { changes: {}, confirm: true }],
    ['unknown capability', { changes: { launch_missiles: true }, confirm: true }],
    ['value is not a boolean', { changes: { online_payment: 'true' }, confirm: true }],
    ['follow is spelled as an object', { changes: { online_payment: {} }, confirm: true }],
    ['anything but the follow sentinel', { changes: { online_payment: 'auto' }, confirm: true }],
    ['null is not a switch position', { changes: { online_payment: null }, confirm: true }],
    ['extra top level field', { changes: { online_payment: true }, confirm: true, mode: 'full_site' }],
    ['changes is not an object', { changes: ['online_payment'], confirm: true }],
    ['more capabilities than exist', { changes: Object.fromEntries([...OPS_PANEL_NAMES, 'extra'].map((name) => [name, true])), confirm: true }]
  ];
  const before = Object.fromEntries(db.prepare("SELECT setting_key, setting_value FROM site_settings WHERE setting_key LIKE 'ops_%'")
    .all().map((row) => [row.setting_key, row.setting_value]));
  for (const [label, body] of rejected) {
    assert.equal((await putOps(env, session, body)).status, 400, label + ' must be refused');
  }
  assert.deepEqual(auditRows(db), [], 'a refused request writes nothing and audits nothing');
  assert.deepEqual(Object.fromEntries(db.prepare("SELECT setting_key, setting_value FROM site_settings WHERE setting_key LIKE 'ops_%'")
    .all().map((row) => [row.setting_key, row.setting_value])), before, 'every row keeps its value after a refused request');
  assert.equal((await call(env, '/api/admin/ops', {})).status, 401, 'the control surface is admin-only');
  assert.equal((await putOps(env, session, { changes: { online_payment: true }, confirm: true })).status, 200);
  assert.equal((await putOps(env, session, { changes: { customer_accounts: 'follow' }, confirm: true })).status, 200,
    'the same request from an allowed Origin passes the ordinary admin guards');
});

test('an accepted change writes the row, audits the capability name and reports the transition', async () => {
  const { db, env } = boot();
  const session = await adminSession(env);
  const first = await putOps(env, session, { changes: { customer_accounts: true, online_payment: true }, confirm: true });
  assert.equal(first.status, 200);
  assert.deepEqual(first.payload.applied.map((item) => [item.name, item.previousOn, item.on, item.changed]), [
    ['customer_accounts', false, true, true], ['online_payment', false, true, true]
  ]);
  assert.equal(settingValue(db, OPS_SWITCHES.customer_accounts), 'true');
  assert.equal(settingValue(db, OPS_SWITCHES.online_payment), 'true');
  assert.equal(rows(await getOps(env, session)).customer_accounts.on, true, 'the read-back is the stored state, not the request');
  const again = await putOps(env, session, { changes: { customer_accounts: true }, confirm: true });
  assert.deepEqual(again.payload.applied, [{
    name: 'customer_accounts', setting: OPS_SWITCHES.customer_accounts, value: 'true', on: true, previousOn: true, changed: false
  }], 're-sending the stored value is accepted and reported as no change');
  await putOps(env, session, { changes: { customer_accounts: false }, confirm: true });
  assert.deepEqual(auditRows(db).map((row) => [row.action, row.entity_type, row.entity_id].join('/')), [
    'ops.update/settings/customer_accounts', 'ops.update/settings/online_payment',
    'ops.update/settings/customer_accounts', 'ops.update/settings/customer_accounts'
  ]);
});

test('the environment ceiling still decides: a switched-on account surface with no flag stays invisible', async () => {
  const { env } = boot({ switches: ['customer_accounts', 'customer_registration'] });
  assert.equal((await call(env, '/api/customer/config', {})).status, 404,
    'without CUSTOMER_AUTH_ENABLED there is no customer surface, switch or not');
  assert.equal((await call(env, '/account/', {})).status, 404);
});

test('a closed switch is enforced in the API and takes effect on the very next request', async () => {
  const { db, env } = boot({ flags: true });
  for (const path of ['/api/customer/config', '/api/customer/me', '/api/customer/sessions']) {
    assert.equal((await call(env, path, {})).status, 404, path + ': closed capability answers like a route that does not exist');
  }
  assert.equal((await call(env, '/api/customer/register', { method: 'POST', body: { email: 'owner@example.test' } })).status, 404);
  assert.equal((await call(env, '/api/customer/login', { method: 'POST', body: { email: 'owner@example.test' } })).status, 404);
  assert.equal((await call(env, '/account/', {})).status, 404, 'the account documents are gated too, not only the JSON');
  openOps(db, 'customer_accounts');
  const opened = await call(env, '/api/customer/config', {});
  assert.equal(opened.status, 200, 'the stored switch opens the surface with no environment change at all');
  assert.equal(opened.payload.registrationEnabled, false, 'accounts are open, registration stays its own switch');
  assert.equal((await call(env, '/account/', {})).status, 200);
  closeOps(db, 'customer_accounts');
  assert.equal((await call(env, '/api/customer/config', {})).status, 404, 'disabling reaches the API immediately');
  assert.equal((await call(env, '/account/', {})).status, 404);
});

test('opening one capability never opens another', async () => {
  const { db, env } = boot({ flags: true, switches: ['customer_accounts'] });
  const session = await adminSession(env);
  assert.equal(rows(await getOps(env, session)).customer_accounts.on, true);
  const register = await call(env, '/api/customer/register', { method: 'POST', body: {} });
  assert.equal(register.status, 404, 'registration is closed by its own switch even though accounts are open');
  assert.equal((await call(env, '/api/public/test-payments', { method: 'POST', body: { productSlug: 'lot-1' }, origin: localOrigin, ip: null })).status, 404,
    'the payment switch is separate from the account switch');
  assert.equal((await call(env, '/api/admin/auction/lots/lot-1/settlements', { method: 'POST', body: {}, session })).status, 409,
    'settlement keeps its own switch');
  openOps(db, 'customer_registration');
  assert.notEqual((await call(env, '/api/customer/register', { method: 'POST', body: {} })).status, 404,
    'with its own switch open the route answers on its input instead of hiding');
});

test('auction participation gates what a customer writes and never what anyone reads', async () => {
  // The site is open, so the participation row is pinned closed here on purpose: this test measures what the Owner's
  // emergency close does, which is the only way a capability is shut once Coming Soon is off.
  const { db, env, now } = boot({ flags: true, switches: ['customer_accounts'], siteMode: 'full_site' });
  closeOps(db, 'auction_participation');
  const session = await adminSession(env);
  assert.equal((await call(env, '/api/admin/auction/lots/lot-1', { session })).status, 200,
    'reading a lot works while participation is closed');
  const identity = await customerIdentity(env, db, now);
  assert.equal((await call(env, '/api/customer/auction/lots/lot-1/join', { method: 'POST', identity })).status, 404);
  assert.equal((await call(env, '/api/customer/auction/lots/lot-1/bids', {
    method: 'POST', identity, body: { amountToman: 15_000_000, idempotencyKey: 'a'.repeat(20) }
  })).status, 404);
  assert.equal((await call(env, '/api/customer/auction/positions', { identity })).status, 200,
    'a customer keeps reading their own positions, which is where money owed is reported');
  openOps(db, 'auction_participation');
  assert.notEqual((await call(env, '/api/customer/auction/lots/lot-1/join', { method: 'POST', identity })).status, 404,
    'with participation open the route answers on its own merits');
});

test('purchase and settlement refuses money writes with a reason while reads stay open', async () => {
  const { db, env } = boot({ flags: true, switches: ['customer_accounts', 'auction_participation'], siteMode: 'full_site' });
  closeOps(db, 'purchase_settlement');
  const session = await adminSession(env);
  for (const path of ['settlements', 'reconcile', 'captures', 'refunds', 'decision']) {
    const refused = await call(env, '/api/admin/auction/lots/lot-1/' + path, { method: 'POST', body: {}, session });
    assert.equal(refused.status, 409, path + ' is refused by the settlement switch');
    assert.match(String(refused.payload.error), /operations panel/, path + ' names where the control lives');
  }
  assert.equal((await call(env, '/api/admin/auction/lots/lot-1', { session })).status, 200, 'the Owner can still read the lot');
  assert.equal((await call(env, '/api/admin/auction/tariffs', { session })).status, 200, 'tariff reading is unaffected');
  assert.equal((await call(env, '/api/admin/orders', { session })).status, 200, 'order reading is unaffected');
  const scheduling = await call(env, '/api/admin/auction/lots/lot-1/open', { method: 'POST', session });
  assert.equal(scheduling.status, 409, 'this lot has no published fee rules, so opening it fails on that');
  assert.doesNotMatch(String(scheduling.payload.error), /operations panel/,
    'scheduling a lot is not a settlement action, so the switch never speaks for it');
  openOps(db, 'purchase_settlement');
  assert.notEqual((await call(env, '/api/admin/auction/lots/lot-1/settlements', { method: 'POST', body: {}, session })).status, 409,
    'with settlement open the route answers on its input instead of on the switch');
});

test('the payment switch gates both simulator routes on top of its environment ceiling', async () => {
  const { db, env } = boot({ flags: true });
  const payment = { method: 'POST', body: { productSlug: 'lot-1' }, origin: localOrigin, ip: null };
  assert.equal((await call(env, '/api/public/test-payments', payment)).status, 404, 'a closed payment switch hides the route');
  assert.equal((await call(env, '/api/public/test-payments/order-1234567890/complete', { ...payment, body: {} })).status, 404);
  openOps(db, 'online_payment');
  assert.equal((await call(env, '/api/public/test-payments', payment)).status, 403,
    'both layers open: the request now fails on the missing public CSRF token rather than being hidden');
  assert.equal((await call({ ...env, LOCAL_PAYMENT_SIMULATOR: undefined }, '/api/public/test-payments', payment)).status, 404,
    'the environment ceiling still closes it even with the switch open');
});

// The Owner's directive of 2026-12-30 makes payment follow the site like the other six, so this test pins what the
// directive does not change: an open site opens a switch, and a switch is not a route. Nothing here is exercised
// against a real gateway and no payment is made anywhere.
test('a site opened by following still offers no way to pay', async () => {
  const { db, env } = boot({ flags: true, siteMode: 'full_site' });
  const session = await adminSession(env);
  const state = rows(await getOps(env, session));
  assert.equal(state.online_payment.on, true, 'turning Coming Soon off is the only act that opens payment');
  assert.equal(state.online_payment.source, 'follow', 'it opens by following the site, not by a stored pin');
  assert.equal(settingValue(db, 'ops_online_payment'), 'follow', 'and the row itself was never rewritten');
  const payment = { method: 'POST', body: { productSlug: 'lot-1' }, ip: null };
  const production = { ...env, LOCAL_PAYMENT_SIMULATOR: undefined };
  assert.equal((await call(production, '/api/public/test-payments', { ...payment, origin: localOrigin })).status, 404,
    'a production-shaped Worker has no simulator route at all, switch open or not');
  assert.equal((await call(production, '/api/public/test-payments/order-1234567890/complete', { ...payment, origin: localOrigin, body: {} })).status, 404);
  assert.equal((await call(env, '/api/public/test-payments', { ...payment, origin: root })).status, 403,
    'with the flag set by mistake, the public origin is refused before the route runs');
  const enable = await call(env, '/api/admin/gateways/zibal', { method: 'PUT', body: { displayName: 'Zibal', enabled: true }, session });
  assert.equal(enable.status, 409, 'the Owner panel cannot switch a real gateway on');
  assert.match(String(enable.payload.error), /Live payments stay disabled/, 'and it says the docs authorization is what is missing');
  const live = await call(env, '/api/admin/gateways/zibal', { method: 'PUT', body: { displayName: 'Zibal', mode: 'live' }, session });
  assert.equal(live.status, 409, 'live mode is refused on its own too');
  assert.equal(db.prepare('SELECT enabled FROM gateways WHERE gateway_key = ?').get('zibal').enabled, 0,
    'neither refusal left the gateway enabled');
});

const entryDraft = (phone) => ({
  productSlug: 'lot-1', fullName: 'Zarbang Buyer', phone, contactMethod: 'whatsapp',
  postalAddress: '12 Orchid Lane, Unit 4', postalCode: 'NP1 44QX'
});

// A submission that gets past the ordinary public guards, so what a test measures is the gate and not the CSRF check.
async function submitEntry(env, idempotency, phone) {
  const issued = await call(env, '/api/public/csrf', {});
  assert.equal(issued.status, 200, JSON.stringify(issued.payload));
  return call(env, '/api/public/entries', {
    method: 'POST', body: entryDraft(phone), idempotency, csrf: issued.payload.csrfToken
  });
}
const entryCount = (db) => db.prepare('SELECT COUNT(*) AS n FROM entries').get().n;

test('entry intake gates the public form on top of its environment ceiling', async () => {
  const { db, env } = boot({ flags: true, siteMode: 'full_site' });
  env.ENTRY_API_ENABLED = 'true';
  closeOps(db, 'entry_intake');
  const refused = await submitEntry(env, 'entryswitch0000000000a', '+15550001111');
  assert.equal(refused.status, 503, 'a closed intake switch refuses the submission');
  assert.equal(refused.payload.error, 'Entries are not open yet', 'and answers exactly as the environment ceiling does');
  assert.equal(entryCount(db), 0, 'the refusal writes no entry');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM idempotency_keys').get().n, 0, 'not even the replay record');
  openOps(db, 'entry_intake');
  const opened = await submitEntry(env, 'entryswitch0000000000b', '+15550001111');
  assert.equal(opened.status, 201, JSON.stringify(opened.payload));
  assert.equal(entryCount(db), 1, 'opening the switch with no environment change takes effect on the next request');
  assert.equal((await submitEntry(env, 'entryswitch0000000000c', '+15550002222')).status, 201, 'and the next buyer too');
  closeOps(db, 'entry_intake');
  assert.equal((await submitEntry(env, 'entryswitch0000000000d', '+15550003333')).status, 503, 'closing it reaches the API immediately');
  assert.equal(entryCount(db), 2, 'a closed switch never erases or rewrites what was already accepted');
});

test('an open intake switch never outruns the ENTRY_API_ENABLED ceiling', async () => {
  const { db, env } = boot({ flags: true, siteMode: 'full_site' });
  openOps(db, 'entry_intake');
  assert.equal(env.ENTRY_API_ENABLED, undefined, 'this fixture leaves the ceiling unset on purpose');
  assert.equal((await submitEntry(env, 'entryceiling0000000000a', '+15550004444')).status, 503,
    'a switch cannot open a route whose environment variable was never set');
  assert.equal(entryCount(db), 0);
  env.ENTRY_API_ENABLED = 'true';
  assert.equal((await submitEntry(env, 'entryceiling0000000000b', '+15550004444')).status, 201, 'with both layers open the form works');
});

test('public site visibility is the same stored key the site-mode endpoint writes', async () => {
  const { db, env } = boot({ flags: true });
  const session = await adminSession(env);
  const opened = await putOps(env, session, { changes: { public_site: true }, confirm: true });
  assert.equal(opened.status, 200);
  assert.deepEqual(opened.payload.applied, [{ name: 'public_site', setting: 'site_mode', on: true, previousOn: false, changed: true }]);
  assert.equal(settingValue(db, 'site_mode'), 'full_site');
  assert.equal((await call(env, '/api/admin/site-mode', { session })).payload.mode, 'full_site', 'one key, one truth');
  assert.deepEqual(auditRows(db).map((row) => row.action), ['site_mode.update'], 'the shared write path keeps the existing audit action');
  assert.equal(settingValue(db, OPS_SWITCHES.customer_accounts), 'follow',
    'opening the shop writes no capability row: the derived answer comes from the site mode itself');
  const afterOpen = rows(await getOps(env, session));
  assert.equal(afterOpen.customer_accounts.on, true, 'Coming Soon off is what opens the capabilities that follow it');
  assert.equal(afterOpen.customer_accounts.source, 'follow');
  assert.equal(afterOpen.online_payment.on, true,
    'payment follows the site too on the Owner\'s 2026-12-30 directive; the two tests above pin that an open switch is still no route and no gateway');
  // A row the Owner pinned stays on its own answer in both directions, which is what keeps a single door shut-able
  // without reopening the others that follow the site mode.
  closeOps(db, 'customer_registration');
  assert.equal(rows(await getOps(env, session)).customer_registration.on, false,
    'a pinned close survives the site being open');
  openOps(db, 'customer_registration');
  await putOps(env, session, { changes: { public_site: false }, confirm: true });
  assert.equal(rows(await getOps(env, session)).customer_registration.on, true,
    'and a pinned open survives the site closing, so the Owner can test one surface behind the gate');
  closeOps(db, 'customer_registration');
  assert.equal(settingValue(db, OPS_SWITCHES.customer_accounts), 'follow', 'none of that rewrote the derived row');
  await putOps(env, session, { changes: { public_site: true }, confirm: true });
  // The catalog stays a 200 with an empty list by design: the Pages edge worker reads the mode from /api/public/status
  // and the shipped bundle renders the notice, so the API never turns into a second, different gate.
  const open = await call(env, '/api/public/products', {});
  assert.equal(open.status, 200);
  assert.equal(open.payload.catalogOpen, true, 'the shop is open to visitors');
  assert.equal(open.payload.products.length, 1);
  assert.equal((await call(env, '/api/public/status', {})).payload.siteMode, 'full_site');
  assert.equal((await putOps(env, session, { changes: { public_site: false }, confirm: true })).payload.applied[0].changed, true);
  assert.equal(settingValue(db, 'site_mode'), 'coming_soon');
  const closed = await call(env, '/api/public/products', {});
  assert.equal(closed.status, 200);
  assert.equal(closed.payload.catalogOpen, false, 'closing it takes effect on the next request');
  assert.deepEqual(closed.payload.products, [], 'and a closed shop hands the visitor nothing');
  assert.equal((await call(env, '/api/public/status', {})).payload.catalogOpen, false, 'the edge gate reads the same stored row');
  const notice = await call(env, '/api/public/site', {});
  assert.equal(notice.payload.siteMode, 'coming_soon');
  assert.deepEqual(notice.payload.products, [], 'a closed site answers the aggregate endpoint with nothing to render');
  assert.deepEqual(notice.payload.settings, {}, 'including the owner contact settings behind the gate');
});

test('a switch keeps its value across a restart because it is data, not a variable', async () => {
  const { db, env } = boot({ flags: true, switches: ['customer_accounts'] });
  assert.equal(Object.keys(env).some((key) => key.startsWith('ops_')), false, 'no switch may live in the environment');
  const rebuilt = { ...env, DB: createSqliteD1(db) };
  const state = await getOps(rebuilt, await adminSession(rebuilt));
  assert.equal(rows(state).customer_accounts.on, true, 'a new Worker instance over the same database reads the same switch');
  assert.equal(rows(state).customer_registration.on, false, 'and only that switch');
});

test('audit records name only the control, never the request, an address or a secret', async () => {
  const { db, env } = boot({ flags: true, switches: ['customer_accounts'] });
  const session = await adminSession(env);
  await putOps(env, session, { changes: { customer_registration: true, online_payment: true }, confirm: true });
  await call(env, '/api/customer/register', { method: 'POST', body: { email: 'someone@example.test', password: 'AnotherLongPassphrase1' } });
  const recorded = JSON.stringify(auditRows(db));
  for (const row of auditRows(db)) {
    assert.ok(row.entity_id === null || /^[A-Za-z0-9_-]{1,80}$/.test(String(row.entity_id)), 'entity ids stay opaque identifiers');
  }
  assert.equal(recorded.includes('example.test'), false, 'no address is recorded');
  assert.equal(recorded.includes('AnotherLongPassphrase1'), false, 'no credential is recorded');
  assert.equal(recorded.includes('someone'), false);
  assert.deepEqual(auditRows(db).map((row) => row.action), ['ops.update', 'ops.update']);
});

test('the admin panel offers the eight controls and reads their state from the backend', async () => {
  const html = await readFile(new URL('../worker/_public/admin/index.html', import.meta.url), 'utf8');
  const script = await readFile(new URL('../worker/_public/admin/admin.js', import.meta.url), 'utf8');
  const css = await readFile(new URL('../worker/_public/admin/admin.css', import.meta.url), 'utf8');
  assert.match(html, /id="nav-ops"[^>]*aria-controls="panel-ops"[^>]*data-tab="ops"/, 'the tab and panel must stay paired');
  assert.match(html, /<section class="page-panel" id="panel-ops" role="tabpanel" aria-labelledby="nav-ops" hidden>/);
  for (const id of ['ops-rows', 'ops-status', 'ops-table-wrap', 'ops-empty', 'apply-ops', 'refresh-ops', 'ops-readiness', 'ops-notes', 'ops-saved-note']) {
    assert.ok(html.includes(`id="${id}"`), 'the panel needs #' + id);
  }
  assert.equal((html.match(/<style\b|onclick=|onchange=/g) || []).length, 0, 'no inline style or handler: the admin CSP stays strict');
  assert.match(script, /if \(selectedName === 'ops'\) loadAdminOps\(\);/, 'the state is loaded from the server when the tab opens');
  assert.match(script, /api\('\/api\/admin\/ops', \{ method: 'PUT', body: \{ changes: changes, confirm: true \} \}\)/);
  assert.match(script, /window\.confirm\(/, 'applying a switch is confirmed, like switching the site mode is');
  assert.equal(script.includes('localStorage'), false, 'operational state is never kept in the browser');
  // Browser-verified on 2026-12-23 (real headless Chrome, API payloads captured from this Worker) and pinned here so
  // the proof survives the throwaway probe: the readiness summary may only count a switch the Owner left on, and the
  // card grid must be able to shrink so the table scrolls inside its own wrapper instead of widening the page.
  assert.match(script, /if \(row\.on\) blocked \+= 1;/, 'a closed switch is never reported as blocked by its environment');
  assert.match(script, /adminSiteModeCache = null;/, 'changing public visibility invalidates the site-mode tab cache');
  assert.equal((script.match(/selectedName === 'ops'/g) || []).length, 1, 'the ops tab loads only the ops endpoint');
  for (const name of OPS_PANEL_NAMES) assert.ok(script.includes(name + ':'), name + ' needs a Persian label in the panel');
  const countWords = ['', 'یک', 'دو', 'سه', 'چهار', 'پنج', 'شش', 'هفت', 'هشت', 'نه', 'ده'];
  assert.ok(html.includes('وضعیت ' + countWords[OPS_PANEL_NAMES.length] + ' قابلیت'),
    'the heading counts the capabilities the layer actually defines');
  assert.match(css, /#panel-ops \.ops-pill/, 'the control states are styled');
  // The single-key model needs three positions per capability, and only the master switch keeps a plain boolean.
  assert.match(script, /\['follow', true, false\]\.forEach/, 'each capability offers follow, pinned open and pinned closed');
  assert.match(script, /if \(row\.name === 'public_site'\) \{/, 'the site mode stays the two-position master control');
  assert.match(script, /changes\[row\.name\] = input\.value === 'follow' \? 'follow' : input\.value === 'true';/,
    'the panel sends the sentinel itself, never a string that the reader would have to guess about');
  assert.match(script, /پیروی از وضعیت سایت/, 'the follow position is named in Persian');
  assert.match(css, /#panel-ops \.ops-choice\{/, 'the three-position control is styled');
  assert.match(css, /#panel-ops \.settings-grid>\*\{min-width:0\}/, 'the panel cards must shrink below their content width on a phone');
  assert.match(css, /#panel-ops \.ops-table\{min-width:620px\}/, 'the table keeps a readable width and scrolls in .table-wrap');
});

test('setOps refuses an unknown capability so a test cannot invent a switch', () => {
  const { db } = boot();
  assert.throws(() => setOps(db, 'ops_that_does_not_exist', 'true'), /Unknown operational capability/);
});

// The local simulator's Owner list is the only place these rows are read back. It must answer as an empty list on an
// empty store, and the projection must stop at the accounting columns: the callback and idempotency hashes are the
// capability to act on a payment, and they belong to no read surface.
test('the simulator list reads as a projected list, never as the row behind it', async () => {
  const { db, env } = boot({ flags: true, switches: ['online_payment'] });
  const session = await adminSession(env);
  assert.equal((await call(env, '/api/admin/test-payments')).status, 401, 'the list is not a public read');
  assert.deepEqual((await call(env, '/api/admin/test-payments', { session })).payload.orders, [],
    'an empty store reads as empty rather than as a failure');

  db.prepare(`INSERT INTO test_payment_orders(id, product_id, amount_toman, gateway_key, status, provider_reference,
    callback_token_hash, idempotency_key_hash, created_at, verified_at)
    VALUES ('tp-1', 'lot-1', 2500, 'simulator', 'paid', 'SIM-1', 'a-callback-hash-0123456789',
    'an-idempotency-hash-0123456789', ?, ?)`).run(Date.now(), Date.now());

  const order = (await call(env, '/api/admin/test-payments', { session })).payload.orders[0];
  assert.equal(order.id, 'tp-1');
  assert.equal(order.product_slug, 'lot-1', 'the list joins the product so the Owner knows which lot');
  assert.equal(order.product_title, 'Canvas no.1');
  assert.equal(order.status, 'paid');
  assert.equal(order.amount_toman, 2500);
  for (const hidden of ['callback_token_hash', 'idempotency_key_hash', 'product_id', 'phone']) {
    assert.equal(hidden in order, false, hidden + ' never crosses the admin read');
  }
});

// A `balancedBlock` returns the source of one declaration, from its first `{` to the brace that closes it, so a test can
// run a single shipped panel function without booting the whole 11,000-line script.
function balancedBlock(source, marker, file) {
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `${marker} must exist in ${file}`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`${marker} is unbalanced in ${file}`);
}

// Real headless Chrome found this on 2026-12-30: the ops renderer incremented a counter named `closed` that it never
// declared. `admin.js` is 'use strict' inside an IIFE, so that line read `window.closed` — a getter-only property —
// and wrote back to it, which throws. The throw landed on the first row, so the whole operations tab rendered as an
// empty table: the screen the Owner uses to open the seven capabilities was dead for a week while every fake-DOM panel
// test stayed green, because a fake DOM makes every global writable and never takes the browser's side. This runs the
// shipped function and fails if it writes to any global the panel script did not declare — the same mistake in any name.
test('the shipped ops renderer declares every name it writes and fills the table end to end', async () => {
  const source = await readFile(new URL('../worker/_public/admin/admin.js', import.meta.url), 'utf8');
  const blocks = [
    balancedBlock(source, 'var OPS_LABELS = {', 'admin.js'),
    balancedBlock(source, 'function opsCell(', 'admin.js'),
    balancedBlock(source, 'function opsCurrentValue(', 'admin.js'),
    balancedBlock(source, 'function opsChoiceLabel(', 'admin.js'),
    balancedBlock(source, 'function opsEditor(', 'admin.js'),
    balancedBlock(source, 'function renderAdminOps(', 'admin.js')
  ];

  const nodes = [];
  function node(tag) {
    const element = {
      tag, children: [], attributes: {}, handlers: {}, className: '', textContent: '', value: '',
      hidden: false, disabled: false, checked: false, type: '', firstChild: null, childNodes: [],
      appendChild(child) { this.children.push(child); this.childNodes.push(child); this.firstChild = this.children[0]; return child; },
      removeChild(child) {
        this.children = this.children.filter((item) => item !== child);
        this.childNodes = this.children.slice();
        this.firstChild = this.children[0] ?? null;
        return child;
      },
      setAttribute(name, value) { this.attributes[name] = value; },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
      addEventListener(type, handler) { this.handlers[type] = handler; }
    };
    nodes.push(element);
    return element;
  }
  const byId = {};
  for (const id of ['ops-table-wrap', 'ops-empty', 'ops-rows', 'ops-status', 'apply-ops', 'refresh-ops', 'ops-readiness', 'ops-notes', 'ops-saved-note']) {
    byId[id] = node('div');
    byId[id].id = id;
  }
  const documentStub = { getElementById: (id) => byId[id] || null, createElement: node };

  const rows = OPS_PANEL_NAMES.map((name, index) => ({
    name,
    setting: name === 'public_site' ? 'site_mode' : 'ops_' + name,
    on: false,
    stored: index > 0,
    unrecognized: false,
    source: name === 'public_site' ? 'master' : 'follow',
    followsSiteMode: name !== 'public_site',
    updatedAt: 0,
    implemented: true,
    envReady: name !== 'online_payment',
    envGaps: name === 'online_payment' ? ['LOCAL_PAYMENT_SIMULATOR', 'LIVE_GATEWAY_NOT_OWNER_AUTHORIZED'] : []
  }));

  const context = vm.createContext({ document: documentStub, console, String, Number, Object, Array, Boolean, JSON, rows });
  const declaredBefore = Reflect.ownKeys(context).length;
  // The declarations stay at the top level of an IIFE, so an undeclared write escapes into the context object instead
  // of staying local — the same escape that hits `window` in the browser.
  vm.runInContext("'use strict';\n(function () {\nfunction syncAdminOpsForm() {}\n" + blocks.join('\n') +
    "\nrenderAdminOps(rows);\n})();", context);

  assert.equal(Reflect.ownKeys(context).length, declaredBefore,
    'the ops renderer writes only names it declares — an undeclared write is a TypeError on a real browser');
  assert.equal(byId['ops-rows'].children.length, OPS_PANEL_NAMES.length,
    'every capability gets a row, so the Owner can act on all of them');
  const selects = byId['ops-rows'].children.filter((row) => row.children.some((cell) => cell.children.some((child) => child.tag === 'select')));
  assert.equal(selects.length, OPS_PANEL_NAMES.length - 1, 'each of the seven stored keys gets its three-position control');
  assert.match(byId['ops-readiness'].textContent, /وضعیت سایت: به‌زودی/, 'the readiness sentence is written from the rendered rows');
  assert.equal(byId['ops-empty'].hidden, true, 'a rendered table hides the empty-state notice');
  assert.equal(byId['ops-table-wrap'].hidden, false);
});

// The second defect the same browser walk found: a successful save repaints the table and the readiness sentence but
// left the "last key change" line to the read path, so the panel went on saying no key had ever been changed after the
// Owner had just changed one. One writer, called from both paths that learn about a write, is what keeps that line
// describing the database instead of the page load.
test('every ops path that learns of a write refreshes the stored-change note', async () => {
  const source = await readFile(new URL('../worker/_public/admin/admin.js', import.meta.url), 'utf8');
  const helper = balancedBlock(source, 'function setOpsSavedNote(', 'admin.js');
  assert.match(helper, /getElementById\('ops-saved-note'\)/, 'the note has exactly one writer');
  assert.equal((source.match(/getElementById\('ops-saved-note'\)/g) || []).length, 1,
    'no path may hand-write the note beside the helper, or the two drift apart');
  for (const marker of ['function loadAdminOps(', 'function saveAdminOps(']) {
    assert.match(balancedBlock(source, marker, 'admin.js'), /setOpsSavedNote\(rows\);/,
      `${marker} must refresh the note from the rows the backend just returned`);
  }
});
