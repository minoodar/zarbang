import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/src/index.js';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import { keyedHash, sha256 } from '../worker/src/security.js';
import { CUSTOMER_CSRF_COOKIE, CUSTOMER_SESSION_COOKIE } from '../worker/src/customer-auth.js';
import { openOps } from '../scripts/lib/ops-switches.mjs';

// The auction control plane as its two surfaces actually reach it: the Owner's admin session and a verified
// customer session. These tests pin the gates (flag, session, Origin, CSRF, throttle), prove that the money a route
// returns is the fee engine's figure and never a request value, that a closed lot ends at "awaiting owner decision"
// rather than a winner, and that a bidder sees only their own numbers. Local evidence only: no migration has been
// applied to a deployed database, no gateway is called, and no production flag is set.

const root = 'https://zarbang.test';
const hashKey = 'auction-test-hash-key-0123456789abcdef';
const pepper = 'auction-test-only-pepper-0123456789abcdef';
const START = 1_800_000_000_000;
const HOUR = 3_600_000;
const HAMMER_TOMAN = 20_000_000;
const BID_LIMIT = 30;

const storeMigrationUrl = new URL('../worker/migrations/store/', import.meta.url);
const storeMigrationSql = await Promise.all((await readdir(storeMigrationUrl)).filter((name) => name.endsWith('.sql')).sort()
  .map(async (name) => readFile(new URL(name, storeMigrationUrl), 'utf8')));

const tariffRules = (overrides = {}) => ({
  tariffId: 'tariff-test-1',
  entryFeeToman: 500_000,
  depositToman: 2_000_000,
  buyerFee: { mode: 'flat', toman: 300_000 },
  sellerFee: { mode: 'none' },
  shipping: { payer: 'none' },
  ...overrides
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

// Deep key scan, because the seller-side projection is a name rule rather than a field list.
const hasSellerKey = (node) => Array.isArray(node) ? node.some(hasSellerKey)
  : node && typeof node === 'object'
    ? Object.keys(node).some((key) => /^(seller|shippingSeller)/.test(key) || hasSellerKey(node[key]))
    : false;

async function boot({ flags = true, siteMode = 'full_site', tariff = tariffRules() } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const sql of storeMigrationSql) db.exec(sql);
  openOps(db, 'customer_accounts', 'auction_participation', 'purchase_settlement');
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
    EMAIL_MODE: 'stub'
  };
  if (flags) {
    env.CUSTOMER_AUTH_ENABLED = 'true';
    env.CUSTOMER_EMAIL_ENABLED = 'true';
    env.CUSTOMER_REGISTRATION_ENABLED = 'true';
  }

  const adminToken = 'mock-auction-admin-session';
  const adminCsrf = 'mock-auction-admin-csrf';
  db.prepare('INSERT INTO sessions(id, token_hash, csrf_hash, created_at, last_seen_at, absolute_expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
    .run('auction-admin', await sha256(adminToken), await sha256(adminCsrf), now, now, now + 24 * HOUR);
  const adminCookie = `__Host-zarbang_session=${adminToken}; __Host-zarbang_csrf=${adminCsrf}`;

  const api = {
    db,
    env,
    raw: db,
    // Owner side: always the admin session unless a test deliberately drops it.
    admin: (path, options = {}) => worker.fetch(httpRequest(path, { ...options, cookie: adminCookie, csrf: adminCsrf }), env),
    // Visitor side: no cookies at all.
    public: (path, options = {}) => worker.fetch(httpRequest(path, options), env),
    as: (identity) => (path, options = {}) => worker.fetch(httpRequest(path, {
      ...options, cookie: identity.cookie, csrf: identity.csrf
    }), env)
  };

  api.publishTariff = async () => api.admin('/api/admin/auction/tariffs', { method: 'POST', body: { rules: tariff } });
  api.configureLot = () => api.admin('/api/admin/auction/lots/lot-1', {
    method: 'PUT',
    body: { tariffId: tariff.tariffId, minimumBidToman: 10_000_000, bidIncrementToman: 500_000, reservePriceToman: 15_000_000, antiSnipeSeconds: 120 }
  });
  // The whole owner-side setup, through the routes rather than by hand, so a regression in any of them shows up here.
  api.openLot = async () => {
    assert.equal((await api.publishTariff()).status, 201);
    assert.equal((await api.configureLot()).status, 200);
    assert.equal((await api.admin('/api/admin/auction/lots/lot-1/open', { method: 'POST' })).status, 200);
  };
  api.capture = (customerId, kind, amountToman, idempotencyKey) => api.admin('/api/admin/auction/lots/lot-1/captures', {
    method: 'POST', body: { customerId, kind, amountToman, idempotencyKey }
  });
  api.attempt = (customerId, kind, amountToman, idempotencyKey, extra = {}) => api.admin('/api/admin/auction/lots/lot-1/attempts', {
    method: 'POST', body: { customerId, kind, amountToman, idempotencyKey, ...extra }
  });
  api.resolveAttempt = (attemptId, body) => api.admin('/api/admin/auction/lots/lot-1/attempts/' + attemptId + '/resolve', { method: 'POST', body });
  // A verified account, created the way a completed registration leaves it, with a live session cookie.
  api.customer = async (name) => {
    db.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at, last_login_at,
      email_verified_at, terms_accepted_at, terms_version) VALUES (?, ?, 'hash', 'active', ?, ?, ?, ?, ?, ?)`)
      .run(name, `${name}@example.test`, now, now, now, now, now, 'zarbang-terms-v1');
    const issued = await worker.fetch(httpRequest('/api/customer/csrf', { ip: '198.51.100.30' }), env);
    const issuedBody = await issued.text();
    assert.equal(issued.status, 200, issuedBody);
    const token = JSON.parse(issuedBody).csrfToken;
    const sessionValue = 'auction-session-' + name;
    db.prepare('INSERT INTO customer_sessions(id, customer_id, token_hash, created_at, last_seen_at, absolute_expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
      .run('cs-' + name, name, await keyedHash(hashKey, 'customer-session:' + sessionValue), now, now, now + 30 * 24 * HOUR);
    return {
      id: name,
      csrf: token,
      cookie: [cookieValue(issued, CUSTOMER_CSRF_COOKIE), `${CUSTOMER_SESSION_COOKIE}=${sessionValue}`].filter(Boolean).join('; ')
    };
  };
  // Enter, pay the pinned entry fee and deposit, and become able to bid.
  api.entered = async (name) => {
    const identity = await api.customer(name);
    assert.equal((await api.as(identity)('/api/customer/auction/lots/lot-1/join', { method: 'POST' })).status, 201);
    assert.equal((await api.capture(name, 'entry', 500_000, `entry-${name}`)).status, 201);
    assert.equal((await api.capture(name, 'deposit', 2_000_000, `deposit-${name}`)).status, 201);
    return identity;
  };
  api.bid = (identity, amountToman, idempotencyKey) => api.as(identity)('/api/customer/auction/lots/lot-1/bids', {
    method: 'POST', body: { amountToman, idempotencyKey }
  });
  return api;
}

test('customer auction routes fail closed without the flag while the owner can still prepare', async () => {
  const closed = await boot({ flags: false });
  const anonymous = await closed.public('/api/customer/auction/positions');
  assert.equal(anonymous.status, 404, 'an unflagged customer auction surface is indistinguishable from absent');
  assert.equal((await closed.public('/api/customer/auction/lots/lot-1')).status, 404);
  assert.equal((await closed.public('/api/customer/auction/lots/lot-1/join', { method: 'POST' })).status, 404);
  assert.equal(closed.db.prepare('SELECT COUNT(*) AS n FROM auction_participation').get().n, 0);

  const open = await boot();
  assert.equal((await open.public('/api/admin/auction/tariffs')).status, 401, 'the admin auction routes need the admin session');
  assert.equal((await open.admin('/api/admin/auction/tariffs')).status, 200, 'the Owner may publish rules while the public surface is off');
});

test('a coming-soon store reveals nothing about a lot, an open store states the costs', async () => {
  const closed = await boot({ siteMode: 'coming_soon' });
  await closed.openLot();
  const hidden = await closed.public('/api/public/auction/lots/lot-1');
  const hiddenBody = await hidden.text();
  const missing = await closed.public('/api/public/auction/lots/no-such-lot');
  const missingBody = await missing.text();
  assert.equal(hidden.status, 404, 'a closed catalog must not answer with auction rules');
  assert.equal(missing.status, 404);
  assert.equal(missingBody, '{"error":"Not found"}');
  assert.equal(hiddenBody, missingBody, 'the two answers are indistinguishable');

  const site = await boot({ siteMode: 'full_site' });
  await site.openLot();
  const body = await read(await site.public('/api/public/auction/lots/lot-1'));
  assert.equal(body.disclosure.entryFeeRial, 5_000_000);
  assert.equal(body.disclosure.depositRial, 20_000_000);
  assert.equal(body.disclosure.payableNowRial, 25_000_000);
  assert.equal(body.disclosure.entryFeeRefundable, false);
  assert.equal(body.disclosure.entryFeeDeductedFromPrice, false);
  assert.equal(body.auctionState, 'open');
  assert.equal(body.bidCount, 0);
  assert.equal(body.topBidToman, null);
  assert.doesNotMatch(JSON.stringify(body), /example\.test|alice|bob/, 'the disclosure names no bidder');
});

// Defect 4: the public lot route honours the catalog mode, but the signed-in surface answers the same questions —
// which lots are running, what their tariff is, who is leading — and did so even while the whole site was closed.
// A customer session is not a reason to disclose a live auction the public site refuses to show.
test('a closed catalog discloses no auction state through the customer surface either', async () => {
  const site = await boot({ siteMode: 'full_site' });
  await site.openLot();
  const alice = await site.entered('alice');
  assert.equal((await site.bid(alice, 10_000_000, 'lead-alice')).status, 201, 'the account can read and join the running while the catalog is open');
  const open = await read(await site.as(alice)('/api/customer/auction/positions'));
  assert.equal(open.positions[0].auctionState, 'open');
  assert.equal(open.positions[0].isLeader, true, 'the open store states the live bidding to the customer');
  assert.equal(open.positions[0].tariffId, 'tariff-test-1');

  assert.equal((await site.admin('/api/admin/site-mode', { method: 'PUT', body: { mode: 'coming_soon', confirm: true } })).status, 200);
  for (const path of ['/api/customer/auction/positions', '/api/customer/auction/lots',
    '/api/customer/auction/lots/lot-1', '/api/customer/auction/lots/lot-1/settlement']) {
    const response = await site.as(alice)(path);
    const body = await response.text();
    assert.equal(response.status, 404, path + ' must answer like any other hidden content while the catalog is closed');
    assert.equal(body, '{"error":"Not found"}', path + ' carries no auction detail');
  }
  // Writes are held to the same line: a lot nobody may see is a lot nobody may join or bid on.
  const bob = await site.customer('bob');
  assert.equal((await site.as(bob)('/api/customer/auction/lots/lot-1/join', { method: 'POST' })).status, 404);
  assert.equal((await site.bid(alice, 12_000_000, 'late-alice')).status, 404);
  assert.equal(site.db.prepare('SELECT COUNT(*) AS n FROM auction_bids').get().n, 1, 'the refused bid wrote nothing');
  assert.equal(site.db.prepare("SELECT COUNT(*) AS n FROM auction_participation WHERE customer_id = 'bob'").get().n, 0);
  // A stranger gets the identical answer, before any session is considered.
  const stranger = await site.public('/api/customer/auction/positions');
  assert.equal(stranger.status, 404);
  assert.equal(await stranger.text(), '{"error":"Not found"}', 'the closed surface does not even reveal that a session is missing');

  // Reopening the store brings the same account's view back, so the gate is the mode and not a side effect.
  assert.equal((await site.admin('/api/admin/site-mode', { method: 'PUT', body: { mode: 'full_site', confirm: true } })).status, 200);
  const back = await read(await site.as(alice)('/api/customer/auction/positions'));
  assert.equal(back.positions[0].productId, 'lot-1');
});

// Audit item 3: the single-lot routes honoured the catalog mode but not the artwork's own hidden flag. The lot list
// filters p.hidden = 0 in SQL (worker/src/auction-store.js), while the single-lot read went through a lot() that
// selects a product by id and nothing else — so an open lot the Owner had hidden stayed fully readable by id, and the
// two 404 messages distinguished "hidden" from "never existed", which is an existence oracle for a stranger.
test('a hidden artwork discloses nothing on the single-lot auction routes and answers like an absent one', async () => {
  const site = await boot({ siteMode: 'full_site' });
  await site.openLot();
  const before = await read(await site.public('/api/public/auction/lots/lot-1'));
  assert.equal(before.auctionState, 'open', 'the lot is readable while it is not hidden');

  site.db.prepare("UPDATE products SET hidden = 1 WHERE id = 'lot-1'").run();

  const absent = await site.public('/api/public/auction/lots/no-such-lot');
  const absentBody = await absent.text();
  assert.equal(absent.status, 404);
  const hidden = await site.public('/api/public/auction/lots/lot-1');
  const hiddenBody = await hidden.text();
  assert.equal(hidden.status, 404, 'a hidden artwork is not readable by a stranger who knows its id');
  assert.equal(hiddenBody, absentBody, 'a hidden lot and an absent lot give the identical answer');
  assert.equal(hiddenBody, '{"error":"Not found"}', 'and neither answer names the reason');
  assert.doesNotMatch(hiddenBody, /open|closed|toman|tariff|bid/i, 'the refused answer carries no bidding fact at all');

  // A verified session is not a reason to read a lot the Owner hid: the customer lot view shares the same projection.
  const alice = await site.customer('alice');
  const view = await site.as(alice)('/api/customer/auction/lots/lot-1');
  assert.equal(view.status, 404, 'the signed-in lot view is held to the same line');
  assert.equal(await view.text(), '{"error":"Not found"}');

  // Entry is refused the same way, so a hidden lot cannot be joined by id and then bid on through an existing entry.
  const join = await site.as(alice)('/api/customer/auction/lots/lot-1/join', { method: 'POST' });
  assert.equal(join.status, 404, 'a hidden lot is not enterable');
  assert.equal(site.db.prepare('SELECT COUNT(*) AS n FROM auction_participation').get().n, 0, 'the refused join wrote nothing');
  const bid = await site.as(alice)('/api/customer/auction/lots/lot-1/bids', {
    method: 'POST', body: { amountToman: 11_000_000, idempotencyKey: 'hidden-lot-bid' }
  });
  assert.equal(bid.status, 404, 'the hidden lot rejects a bid before its money rule is consulted');
  assert.equal(site.db.prepare('SELECT COUNT(*) AS n FROM auction_bids').get().n, 0);

  // The Owner's own screen still describes the hidden lot, because un-hiding it is the Owner's act.
  const ownerView = await read(await site.admin('/api/admin/auction/lots/lot-1'));
  assert.equal(ownerView.snapshot.auctionState, 'open', 'the admin read is not gated by the hidden flag');
  assert.equal(ownerView.snapshot.hidden, true, 'and it states the flag the customer routes act on');

  site.db.prepare("UPDATE products SET hidden = 0 WHERE id = 'lot-1'").run();

  // A lot read that fails outright stays a failure: the normalisation above is for 404s, never an excuse to answer a
  // broken query with a partial disclosure. This lot is visible again, so the only thing wrong is the database.
  site.db.exec('ALTER TABLE auction_tariffs RENAME TO auction_tariffs_gone');
  const broken = await site.public('/api/public/auction/lots/lot-1');
  assert.equal(broken.status, 500, 'an unreadable ruleset is reported as a server fault, not as a disclosure');
  assert.doesNotMatch(await broken.text(), /tariff|entryFee|deposit|bid/i, 'and the failure names nothing from the lot');
  site.db.exec('ALTER TABLE auction_tariffs_gone RENAME TO auction_tariffs');

  const again = await read(await site.public('/api/public/auction/lots/lot-1'));
  assert.equal(again.auctionState, 'open', 'un-hiding brings the same disclosure back');
});

test('a state change without CSRF, or from a foreign origin, is refused before anything is written', async () => {
  const site = await boot();
  const noCsrf = await worker.fetch(httpRequest('/api/admin/auction/tariffs', {
    method: 'POST', body: { rules: tariffRules() }, cookie: '__Host-zarbang_session=mock-auction-admin-session'
  }), site.env);
  assert.equal(noCsrf.status, 403, 'the admin session CSRF check protects auction writes');
  const wrongOrigin = await site.admin('/api/admin/auction/tariffs', { method: 'POST', body: { rules: tariffRules() }, origin: 'https://evil.example' });
  assert.equal(wrongOrigin.status, 403);
  assert.equal(site.db.prepare('SELECT COUNT(*) AS n FROM auction_tariffs').get().n, 0);

  const identity = await site.customer('alice');
  const joinWithoutCsrf = await worker.fetch(httpRequest('/api/customer/auction/lots/lot-1/join', { method: 'POST', cookie: identity.cookie }), site.env);
  assert.equal(joinWithoutCsrf.status, 403, 'joining is a state change for a customer too');
  const foreignOrigin = await worker.fetch(httpRequest('/api/customer/auction/lots/lot-1/join', {
    method: 'POST', cookie: identity.cookie, csrf: identity.csrf, origin: 'https://evil.example'
  }), site.env);
  assert.equal(foreignOrigin.status, 403);
});

test('publishing and configuring are audited with opaque ids and no personal data', async () => {
  const site = await boot();
  const published = await read(await site.publishTariff());
  assert.match(published.tariff.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(published.tariff.disclosure.payableNowRial, 25_000_000);
  assert.equal((await site.publishTariff()).status, 409, 'a tariff identifier cannot be republished');
  assert.equal((await site.configureLot()).status, 200);
  const lot = await read(await site.admin('/api/admin/auction/lots/lot-1'));
  assert.equal(lot.snapshot.tariffId, 'tariff-test-1');
  const events = site.db.prepare('SELECT action, entity_type, entity_id FROM audit_log ORDER BY created_at, id').all();
  assert.deepEqual(events.map((row) => row.action), ['auction.tariff.publish', 'auction.lot.configure']);
  assert.ok(events.every((row) => /^[A-Za-z0-9_-]{1,80}$/.test(String(row.entity_id))), 'audit entity ids stay opaque');
  assert.equal(site.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE entity_id LIKE '%@%' OR action LIKE '%email%'").get().n, 0);
});

test('a lot cannot open without a published tariff or a closing time still ahead', async () => {
  const site = await boot();
  assert.equal((await site.admin('/api/admin/auction/lots/lot-1/open', { method: 'POST' })).status, 409, 'no tariff yet');
  await site.publishTariff();
  await site.configureLot();
  site.db.prepare('UPDATE products SET closes_at = ? WHERE id = ?').run(Date.now() - 1000, 'lot-1');
  assert.equal((await site.admin('/api/admin/auction/lots/lot-1/open', { method: 'POST' })).status, 409, 'an already-ended lot cannot open');
  assert.equal(site.db.prepare("SELECT auction_state FROM products WHERE id = 'lot-1'").get().auction_state, 'draft');
});

test('a customer cannot bid before the deposit is held, and the lot view states the debt', async () => {
  const site = await boot();
  await site.openLot();
  const alice = await site.customer('alice');
  assert.equal((await site.public('/api/customer/auction/lots/lot-1')).status, 401, 'the lot view is account-scoped');
  const view = await read(await site.as(alice)('/api/customer/auction/lots/lot-1'));
  assert.equal(view.you.joined, false);
  assert.equal(view.disclosure.payableNowRial, 25_000_000);

  const joined = await read(await site.as(alice)('/api/customer/auction/lots/lot-1/join', { method: 'POST' }));
  assert.equal(joined.joined.replay, false);
  assert.equal(joined.joined.disclosure.depositRial, 20_000_000);
  assert.equal((await site.bid(alice, 11_000_000, 'k-alice-1')).status, 409, 'an entry fee alone never unlocks bidding');

  assert.equal((await site.capture('alice', 'entry', 500_000, 'cap-entry-alice')).status, 201);
  assert.equal((await site.capture('alice', 'deposit', 2_000_000, 'cap-dep-alice')).status, 201);
  const accepted = await read(await site.bid(alice, 12_000_000, 'k-alice-2'));
  assert.equal(accepted.bid.leader, true);
  assert.equal(accepted.bid.amountToman, 12_000_000);
  const after = await read(await site.as(alice)('/api/customer/auction/lots/lot-1'));
  assert.equal(after.you.leading, true);
  assert.equal(after.you.yourTopBidToman, 12_000_000);
  assert.equal(after.bidCount, 1);
  assert.equal(after.you.depositStatus, 'held');
});

test('a replayed bid key returns the committed bid and an out-of-increment bid is refused', async () => {
  const site = await boot();
  await site.openLot();
  const alice = await site.entered('alice');
  const bob = await site.entered('bob');
  assert.equal((await site.bid(alice, 15_000_000, 'inv-alice')).status, 201);
  assert.equal((await site.bid(bob, 15_200_000, 'invoice-bob')).status, 400, 'the increment is a server rule, not a suggestion');
  // A retry of a bid the server already committed must not become a second bid and must not answer 500: the
  // customer who lost the response presses the button again and is told what actually landed.
  const replay = await read(await site.bid(alice, 16_000_000, 'inv-alice'));
  assert.equal(replay.bid.replayed, true);
  assert.equal(replay.bid.amountToman, 15_000_000, 'the answer is the committed amount, never the retried one');
  assert.equal(site.db.prepare('SELECT COUNT(*) AS n FROM auction_bids').get().n, 1, 'a replay writes no second bid');
  assert.equal(site.db.prepare("SELECT status FROM auction_bids WHERE customer_id = 'alice'").get().status, 'active');
  // Keys are scoped to the lot and to the account, so one bidder cannot consume another bidder's reference.
  const stolen = await site.bid(bob, 16_000_000, 'inv-alice');
  assert.equal(stolen.status, 409, 'a reference used by someone else is refused, not replayed');
  assert.equal(site.db.prepare('SELECT COUNT(*) AS n FROM auction_bids').get().n, 1);
});

test('the customer lot list offers only lots the Owner opened, with the caller’s own standing', async () => {
  const site = await boot();
  await site.openLot();
  const closed = await boot({ flags: false });
  assert.equal((await closed.public('/api/customer/auction/lots')).status, 404, 'an unflagged list is indistinguishable from absent');
  const anon = await site.public('/api/customer/auction/lots');
  assert.equal(anon.status, 401, 'the list is not a public endpoint');

  // A draft lot and a hidden one exist but must never appear, and an open lot does appear before anyone joins.
  const now = Date.now();
  site.db.prepare(`INSERT INTO products(id, slug, title, description, base_price_toman, entry_fee_toman, status, hidden,
    auction_state, created_at, updated_at) VALUES ('lot-draft', 'lot-draft', 'Draft Canvas', '', 1000, 100, 'draft', 0, 'draft', ?, ?)`)
    .run(now, now);
  site.db.prepare(`INSERT INTO products(id, slug, title, description, base_price_toman, entry_fee_toman, status, hidden,
    auction_state, created_at, updated_at) VALUES ('lot-hidden', 'lot-hidden', 'Hidden Canvas', '', 1000, 100, 'open', 1, 'open', ?, ?)`)
    .run(now, now);
  site.db.prepare(`INSERT INTO products(id, slug, title, description, base_price_toman, entry_fee_toman, status, hidden,
    auction_state, closes_at, created_at, updated_at) VALUES ('lot-late', 'lot-late', 'Closed Canvas', '', 1000, 100, 'open', 0, 'open', ?, ?, ?)`)
    .run(now - 1000, now, now);

  const alice = await site.customer('alice');
  const listed = await read(await site.as(alice)('/api/customer/auction/lots'));
  assert.deepEqual(listed.lots.map((lot) => lot.productId), ['lot-1'], 'only an opened, visible, still-running lot is offered');
  const before = listed.lots[0];
  assert.equal(before.joined, false);
  assert.equal(before.participationStatus, null);
  assert.equal(before.minimumBidToman, 10_000_000, 'the floor comes from the configured lot, not from the request');
  assert.equal(before.bidIncrementToman, 500_000);
  assert.equal(before.topBidToman, null);
  assert.equal(before.tariffId, 'tariff-test-1');

  // Joining shows up as a pending entry: bidding needs the Owner to record the deposit, and the list says so.
  assert.equal((await site.as(alice)('/api/customer/auction/lots/lot-1/join', { method: 'POST' })).status, 201);
  const pending = await read(await site.as(alice)('/api/customer/auction/lots'));
  assert.equal(pending.lots[0].joined, true);
  assert.equal(pending.lots[0].participationStatus, 'pending');
  assert.equal(pending.lots[0].depositStatus, 'none');

  const bob = await site.entered('bob');
  assert.equal((await site.bid(bob, 12_000_000, 'list-lead-bob')).status, 201);
  const bobView = await read(await site.as(bob)('/api/customer/auction/lots'));
  const aliceView = await read(await site.as(alice)('/api/customer/auction/lots'));
  assert.equal(bobView.lots[0].topBidToman, 12_000_000);
  assert.equal(bobView.lots[0].isLeader, true, 'the leader knows they are leading');
  assert.equal(aliceView.lots[0].isLeader, false, 'and nobody else is told who leads');
  assert.equal(aliceView.lots[0].participationStatus, 'pending');
  assert.doesNotMatch(JSON.stringify(aliceView), /bob|@example\.test/, 'the list names no other account');

  // Once the Owner ends the lot it stops being offered for entry, and the position list carries it instead.
  assert.equal((await site.admin('/api/admin/auction/lots/lot-1/close', { method: 'POST' })).status, 201);
  assert.deepEqual((await read(await site.as(alice)('/api/customer/auction/lots'))).lots, []);
  const positions = await read(await site.as(bob)('/api/customer/auction/positions'));
  assert.equal(positions.positions[0].outcomeState, 'awaiting_owner_decision');
});

test('a bid burst locks the lot for the throttle window', async () => {
  const site = await boot();
  await site.openLot();
  const alice = await site.entered('alice');
  let status = 0;
  // Every attempt is deliberately below the minimum, so a refused bid still costs against the limit: otherwise a
  // client could hammer the lot with rejects and never be counted.
  for (let attempt = 0; attempt < BID_LIMIT + 1; attempt += 1) {
    status = (await site.bid(alice, 1_000, `spam-${attempt}`)).status;
  }
  assert.equal(status, 429, 'the rate limit bites after the documented number of attempts');
  assert.equal(site.db.prepare('SELECT COUNT(*) AS n FROM auction_bids').get().n, 0, 'a rejected bid writes nothing');
  assert.equal(site.db.prepare('SELECT COUNT(*) AS n FROM customer_rate_limits WHERE locked_until IS NOT NULL').get().n, 1);
  const blocked = await site.bid(alice, 12_000_000, 'spam-after-lock');
  assert.equal(blocked.status, 429, 'a valid bid cannot slip past an active lock');
});

test('closing proposes the top bidder and only the owner decision issues an invoice', async () => {
  const site = await boot();
  await site.openLot();
  const alice = await site.entered('alice');
  const bob = await site.entered('bob');
  await read(await site.bid(alice, 19_000_000, 'bid-alice-final'));
  await read(await site.bid(bob, HAMMER_TOMAN, 'bid-bob-final'));

  const closed = await read(await site.admin('/api/admin/auction/lots/lot-1/close', { method: 'POST' }));
  assert.equal(closed.result.state, 'awaiting_owner_decision');
  assert.equal(closed.result.proposed.customerId, 'bob');
  assert.equal(closed.result.proposed.reserveMet, true);

  const proposed = await read(await site.admin('/api/admin/auction/lots/lot-1/settlements', { method: 'POST', body: { customerId: 'bob' } }));
  assert.equal(proposed.settlement.stage, 'proposed');
  assert.equal(proposed.settlement.finalInvoiceIssued, false);
  assert.equal(proposed.settlement.buyerPayableRial, null);
  assert.equal(site.db.prepare('SELECT COUNT(*) AS n FROM settlements WHERE final_invoice = 1').get().n, 0);

  const decision = await read(await site.admin('/api/admin/auction/lots/lot-1/decision', { method: 'POST', body: { decision: 'confirm', note: 'condition report verified' } }));
  assert.equal(decision.result.state, 'confirmed');
  const settled = await read(await site.admin('/api/admin/auction/lots/lot-1/settlements', { method: 'POST', body: { customerId: 'bob' } }));
  assert.equal(settled.settlement.buyerPayableRial, 183_000_000, 'the invoice is the engine total, not a posted amount');
  assert.equal(settled.settlement.buyerPayableToman, 18_300_000);
  assert.equal(settled.settlement.finalInvoiceIssued, true);

  // Pressing "confirm" twice, or changing one's mind, is a conflict the panel can show, not a server failure.
  const twice = await site.admin('/api/admin/auction/lots/lot-1/decision', { method: 'POST', body: { decision: 'reject' } });
  const twiceBody = JSON.parse(await twice.text());
  assert.equal(twice.status, 409, 'a recorded verdict cannot be overwritten by a second request');
  assert.match(String(twiceBody.error), /owner decision is final/i);
  assert.equal(site.db.prepare("SELECT state FROM auction_results WHERE product_id = 'lot-1'").get().state, 'confirmed', 'the refused verdict left the record alone');

  const open = await read(await site.admin('/api/admin/auction/lots/lot-1/reconcile', { method: 'POST', body: { customerId: 'bob' } }));
  assert.equal(open.reconciliation.status, 'invoice-open');
  assert.equal(open.reconciliation.balanced, true);
  assert.equal((await site.capture('bob', 'buyer', 18_300_000, 'invoice-bob')).status, 201);
  const paid = await read(await site.admin('/api/admin/auction/lots/lot-1/reconcile', { method: 'POST', body: { customerId: 'bob' } }));
  assert.equal(paid.reconciliation.status, 'invoice-settled');

  const loser = await read(await site.admin('/api/admin/auction/lots/lot-1/settlements', { method: 'POST', body: { customerId: 'alice' } }));
  assert.equal(loser.settlement.stage, 'not-winner');
  assert.equal(loser.settlement.refundableRial, 20_000_000);

  const loserView = await read(await site.as(alice)('/api/customer/auction/lots/lot-1'));
  assert.equal(loserView.awaitingOwnerDecision, false);
  assert.equal(loserView.you.depositStatus, 'held');
  assert.equal(loserView.settlement.record.lines.entryFeeRial, 5_000_000, 'the entry fee stays visible and separate');
  assert.doesNotMatch(JSON.stringify(loserView), /"bob"/, 'a loser is not told who beat them');
});

test('the customer settlement view is the stored record, scoped to the pair, and free of seller figures', async () => {
  const site = await boot();
  await site.openLot();
  const alice = await site.entered('alice');
  const bob = await site.entered('bob');
  assert.equal((await read(await site.as(alice)('/api/customer/auction/lots/lot-1/settlement'))).settlement, null);
  await read(await site.admin('/api/admin/auction/lots/lot-1/settlements', { method: 'POST', body: { customerId: 'alice' } }));
  const mine = await read(await site.as(alice)('/api/customer/auction/lots/lot-1/settlement'));
  assert.equal(mine.settlement.stage, 'open');
  assert.match(mine.settlement.fingerprint, /^[0-9a-f]{64}$/);
  const theirs = await read(await site.as(bob)('/api/customer/auction/lots/lot-1/settlement'));
  assert.equal(theirs.settlement, null, "one customer's settlement is never visible to another");
  const positions = await read(await site.as(bob)('/api/customer/auction/positions'));
  assert.equal(positions.positions.length, 1);
  assert.equal(positions.positions[0].productId, 'lot-1');
  assert.equal(positions.positions[0].isLeader, false);
  // The floor and the step travel with the position so the dashboard can offer a bid from the row the customer is
  // looking at; the store re-checks both, so this only ever affects the hint text.
  assert.equal(positions.positions[0].minimumBidToman, 10_000_000);
  assert.equal(positions.positions[0].bidIncrementToman, 500_000);
  assert.doesNotMatch(JSON.stringify(positions), /alice/, 'a position list is scoped to one customer');

  // The confirmed winner's invoice: what the customer is billed, and nothing of the Owner's side.
  assert.equal((await site.bid(bob, 20_000_000, 'settle-lead')).status, 201);
  await read(await site.admin('/api/admin/auction/lots/lot-1/close', { method: 'POST' }));
  await read(await site.admin('/api/admin/auction/lots/lot-1/decision', { method: 'POST', body: { decision: 'confirm' } }));
  await read(await site.admin('/api/admin/auction/lots/lot-1/settlements', { method: 'POST', body: { customerId: 'bob' } }));
  const events = site.db.prepare('SELECT action FROM audit_log').all().map((row) => row.action);
  assert.ok(events.includes('auction.deposit.credit'), 'applying the deposit to the invoice is recorded as a credit');
  assert.equal(events.includes('auction.refund.record'), false, 'a credit is never booked as a refund the gateway did not make');
  const credited = await read(await site.admin('/api/admin/auction/lots/lot-1'));
  assert.equal(credited.participants.find((row) => row.customerId === 'bob').depositStatus, 'credited',
    'the participant row agrees with the ledger after the invoice');
  const billed = await read(await site.as(bob)('/api/customer/auction/lots/lot-1/settlement'));
  assert.equal(billed.settlement.finalInvoiceIssued, true);
  assert.equal(billed.settlement.buyerPayableToman, 18_300_000, 'the customer total is the engine figure minus the credited deposit');
  assert.equal(billed.settlement.refundableToman, 0);
  assert.equal(hasSellerKey(billed), false, 'no seller-side line crosses a customer route, in the record or the inputs');
  const lotView = await read(await site.as(bob)('/api/customer/auction/lots/lot-1'));
  assert.equal(hasSellerKey(lotView), false, 'the lot view carries the same projection');
  assert.equal(lotView.settlement.buyerPayableToman, 18_300_000);
  const ownerView = await read(await site.admin('/api/admin/auction/lots/lot-1/settlements/bob'));
  assert.equal(Object.prototype.hasOwnProperty.call(ownerView.settlements[0].record, 'sellerNetRial'), true,
    'the Owner still reads their own net, which the customer route withholds');
});

test('captures and refunds are bounded by the pinned tariff, not by what a request claims', async () => {
  const site = await boot();
  await site.openLot();
  const alice = await site.customer('alice');
  await read(await site.as(alice)('/api/customer/auction/lots/lot-1/join', { method: 'POST' }));
  assert.equal((await site.capture('alice', 'entry', 600_000, 'entry-over')).status, 409, 'paying more than the pinned entry fee is refused');
  assert.equal((await site.capture('alice', 'deposit', 2_000_000, 'deposit-alice')).status, 201);
  assert.equal((await site.capture('alice', 'deposit', 1, 'deposit-again')).status, 409, 'the deposit cannot be topped up past the pinned ceiling');
  assert.equal((await site.admin('/api/admin/auction/lots/lot-1/refunds', {
    method: 'POST', body: { customerId: 'alice', amountToman: 3_000_000, idempotencyKey: 'refund-too-big' }
  })).status, 409, 'the database refuses to refund more than it holds, and the route says so as a conflict');
  const lot = await read(await site.admin('/api/admin/auction/lots/lot-1'));
  assert.equal(lot.participants[0].depositStatus, 'held');
  assert.equal(lot.ledger.length, 1);
  assert.equal(lot.participants[0].emailMasked, 'a••••@example.test', 'the owner list carries a masked address, not the one it does not need');
  assert.equal(lot.participants[0].email, undefined, 'and the raw value is absent from the payload rather than hidden by the panel');

  // A replayed key is a replay, not a second booking and not a failure: the Owner who double-clicked needs to see the
  // payment that exists, because a 409 reads as "nothing was written" and invites a fresh key.
  const bob = await site.customer('bob');
  await read(await site.as(bob)('/api/customer/auction/lots/lot-1/join', { method: 'POST' }));
  assert.equal((await site.capture('bob', 'deposit', 500_000, 'deposit-bob')).status, 201);
  const replay = await site.capture('bob', 'deposit', 500_000, 'deposit-bob');
  assert.equal(replay.status, 200, 'the same idempotency key answers 200 with the payment already recorded');
  const replayBody = JSON.parse(await replay.text());
  assert.equal(replayBody.capture.replayed, true);
  assert.equal(replayBody.capture.amountToman, 500_000, 'and it reports the amount that was actually booked');
  assert.equal(site.db.prepare("SELECT deposit_rial FROM auction_participation WHERE customer_id = 'bob'").get().deposit_rial, 5_000_000,
    'the retry moves no money a second time');
  assert.equal(site.db.prepare("SELECT COUNT(*) AS n FROM settlement_ledger WHERE customer_id = 'bob'").get().n, 1,
    'and the ledger holds one capture for that buyer, not two');
  assert.equal(site.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'auction.capture.record'").get().n, 2,
    'only the two captures that wrote something are audited, not the replay');
});

test('a participant address is masked in the lot screen and revealed only by a confirmed, audited request', async () => {
  const site = await boot();
  await site.openLot();
  const alice = await site.customer('alice');
  await read(await site.as(alice)('/api/customer/auction/lots/lot-1/join', { method: 'POST' }));

  const lot = await read(await site.admin('/api/admin/auction/lots/lot-1'));
  assert.equal(JSON.stringify(lot).includes('alice@example.test'), false, 'no part of the lot screen carries the whole address');
  assert.equal(lot.participants[0].emailMasked, 'a••••@example.test');

  const revealRoute = '/api/admin/auction/lots/lot-1/participants/alice/reveal-email';
  assert.equal((await site.admin(revealRoute, { method: 'POST', body: {} })).status, 400, 'an unconfirmed reveal is refused');
  const revealed = await read(await site.admin(revealRoute, { method: 'POST', body: { confirm: true } }));
  assert.equal(revealed.contact.email, 'alice@example.test', 'the confirmed request returns the address for that one participant');
  assert.equal(revealed.contact.customerId, 'alice');
  assert.ok(revealed.contact.participationId, 'and names the entry it belongs to');

  // The reveal is a recorded act, and the record cannot hold the value it revealed: audit_log has no column for one.
  const events = site.db.prepare('SELECT action, entity_type, entity_id FROM audit_log WHERE action = ?').all('auction.participant.reveal');
  assert.equal(events.length, 1, 'the refused request wrote nothing and the confirmed one wrote exactly one row');
  assert.equal(events[0].entity_type, 'product');
  assert.equal(events[0].entity_id, 'lot-1');
  assert.equal(JSON.stringify(events).includes('alice@example.test'), false, 'the audit trail holds an opaque id and no address');

  assert.equal((await site.admin('/api/admin/auction/lots/lot-1/participants/nobody/reveal-email', { method: 'POST', body: { confirm: true } })).status, 404,
    'a customer with no entry in this lot has no address to reveal');
});

// The attempt routes: an open collection is visible on the lot screen, writes no ledger row, is bounded by the same
// tariff the capture is, and is closed only once. The routes are the Owner's own, so they sit behind the same
// session, Origin, CSRF and purchase-settlement gate as a capture.
test('a payment attempt opens a collection without touching the money ledger', async () => {
  const site = await boot();
  await site.openLot();
  const alice = await site.customer('alice');
  await read(await site.as(alice)('/api/customer/auction/lots/lot-1/join', { method: 'POST' }));

  const begun = await read(await site.attempt('alice', 'deposit', 2_000_000, 'att-route-1', { provider: 'simalico', providerReference: 'auth-42' }));
  assert.equal(begun.attempt.state, 'pending');
  assert.equal(begun.attempt.amountToman, 2_000_000);
  assert.equal(begun.attempt.provider, 'simalico');
  assert.ok(begun.attempt.attemptId);
  assert.equal(site.db.prepare('SELECT COUNT(*) AS n FROM settlement_ledger').get().n, 0, 'no money is booked by an attempt');
  assert.equal(site.db.prepare("SELECT deposit_status FROM auction_participation WHERE customer_id = 'alice'").get().deposit_status, 'capture_pending');
  assert.equal(site.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'auction.attempt.begin'").get().n, 1);
  const auditRow = site.db.prepare("SELECT entity_type, entity_id FROM audit_log WHERE action = 'auction.attempt.begin'").get();
  assert.equal(auditRow.entity_type, 'auction', 'the record names the attempt, not the customer');
  assert.equal(auditRow.entity_id, begun.attempt.attemptId);
  assert.equal(JSON.stringify(auditRow).includes('att-route-1'), false, 'the idempotency key never reaches the audit trail');

  const lot = await read(await site.admin('/api/admin/auction/lots/lot-1'));
  assert.equal(lot.attempts.length, 1);
  assert.equal(lot.attempts[0].attemptId, begun.attempt.attemptId);
  assert.equal(JSON.stringify(lot).includes('att-route-1'), false, 'the lot screen never echoes the caller’s key back');

  // Validation and bounds, all through the route rather than the store.
  assert.equal((await site.attempt('alice', 'deposit', 2_000_000, 'short')).status, 400, 'a key shorter than eight characters is refused');
  assert.equal((await site.attempt('alice', 'deposit', 2_000_001, 'att-route-over')).status, 409, 'the tariff bounds an attempt');
  assert.equal((await site.attempt('nobody', 'deposit', 1_000, 'att-route-nojoin')).status, 409, 'a stranger to the lot has nothing to collect');
  assert.equal((await site.attempt('alice', 'shipping', 1_000, 'att-route-kind')).status, 400, 'only the three auction kinds can be attempted');
  assert.equal((await site.admin('/api/admin/auction/lots/lot-1/attempts', { method: 'POST', body: { customerId: 'alice', kind: 'deposit', amountToman: 1.5, idempotencyKey: 'att-route-fraction' } })).status, 400,
    'fractional toman cannot open an attempt');

  const replay = await read(await site.attempt('alice', 'deposit', 2_000_000, 'att-route-1'));
  assert.equal(replay.attempt.replayed, true);
  assert.equal(replay.attempt.attemptId, begun.attempt.attemptId, 'the retry answers with the attempt that is open');
  assert.equal(site.db.prepare('SELECT COUNT(*) AS n FROM auction_payment_attempts').get().n, 1);
  assert.equal(site.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'auction.attempt.begin'").get().n, 1,
    'a replay that wrote nothing is not audited as a new act');

  const failed = await read(await site.resolveAttempt(begun.attempt.attemptId, { outcome: 'failed', reason: 'درگاه بسته شد' }));
  assert.equal(failed.attempt.state, 'failed');
  assert.equal(failed.attempt.failureReason, 'درگاه بسته شد');
  assert.equal(site.db.prepare("SELECT deposit_status FROM auction_participation WHERE customer_id = 'alice'").get().deposit_status, 'none');
  assert.equal(site.db.prepare('SELECT COUNT(*) AS n FROM settlement_ledger').get().n, 0, 'and closing it books no money either');
  assert.equal(site.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'auction.attempt.resolve'").get().n, 1);

  assert.equal((await site.resolveAttempt(begun.attempt.attemptId, { outcome: 'abandoned' })).status, 409, 'a resolved attempt is final');
  assert.equal((await site.resolveAttempt(begun.attempt.attemptId, { outcome: 'failed' })).status, 409, 'even a second failure cannot overwrite the first');
  assert.equal((await site.resolveAttempt('att-missing', { outcome: 'abandoned' })).status, 404, 'an unknown attempt id is not there');
});

test('a capture under the attempt’s own key closes it, and the attempt cannot claim success on its own', async () => {
  const site = await boot();
  await site.openLot();
  const bob = await site.customer('bob');
  await read(await site.as(bob)('/api/customer/auction/lots/lot-1/join', { method: 'POST' }));
  const begun = await read(await site.attempt('bob', 'deposit', 2_000_000, 'att-shared'));

  assert.equal((await site.resolveAttempt(begun.attempt.attemptId, { outcome: 'succeeded' })).status, 400,
    'no route marks an attempt successful; only a recorded capture does');
  assert.equal(site.db.prepare('SELECT COUNT(*) AS n FROM settlement_ledger').get().n, 0);

  const captured = await read(await site.capture('bob', 'deposit', 2_000_000, 'att-shared'));
  assert.equal(captured.capture.recorded, true);
  assert.equal(site.db.prepare("SELECT state FROM auction_payment_attempts WHERE id = ?").get(begun.attempt.attemptId).state, 'succeeded');
  assert.equal(site.db.prepare("SELECT deposit_status FROM auction_participation WHERE customer_id = 'bob'").get().deposit_status, 'held');

  // A capture of a different amount is a different collection, so the open attempt stays open for the Owner to close.
  const alice = await site.customer('alice');
  await read(await site.as(alice)('/api/customer/auction/lots/lot-1/join', { method: 'POST' }));
  const entry = await read(await site.attempt('alice', 'entry', 500_000, 'att-alice-entry'));
  assert.equal(entry.attempt.state, 'pending');
  await read(await site.capture('alice', 'entry', 300_000, 'att-alice-entry'));
  assert.equal(site.db.prepare("SELECT state FROM auction_payment_attempts WHERE id = ?").get(entry.attempt.attemptId).state, 'pending',
    'a partial capture does not relabel the attempt it partly matches');
  const abandoned = await read(await site.resolveAttempt(entry.attempt.attemptId, { outcome: 'abandoned' }));
  assert.equal(abandoned.attempt.state, 'abandoned');
  assert.equal(abandoned.attempt.failureReason, null, 'an abandonment invents no reason');
  assert.equal(site.db.prepare("SELECT COUNT(*) AS n FROM settlement_ledger WHERE kind = 'entry'").get().n, 1,
    'the partial entry capture is the only entry money booked');
});

test('an unknown auction route is 404 and a malformed body is 400 with no partial write', async () => {
  const site = await boot();
  assert.equal((await site.admin('/api/admin/auction/lots/lot-1/nope', { method: 'POST' })).status, 404);
  await site.publishTariff();
  assert.equal((await site.admin('/api/admin/auction/tariffs', { method: 'POST', body: { rules: { ...tariffRules(), extraField: 'x' } } })).status, 400,
    'an unrecognised fee field is refused rather than ignored');
  assert.equal((await site.admin('/api/admin/auction/lots/lot-1', { method: 'PUT', body: { tariffId: 'tariff-test-1', minimumBidToman: 1.5 } })).status, 400,
    'fractional toman cannot be configured');
  assert.equal((await site.admin('/api/admin/auction/lots/lot-1/settlements', {
    method: 'POST', body: { customerId: 'alice', discount: { target: 'hammer', mode: 'flat', toman: 1, reason: 'x' } }
  })).status, 400, 'a discount without owner approval never reaches the engine');
  assert.equal(site.db.prepare('SELECT COUNT(*) AS n FROM settlements').get().n, 0);
});
