import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/src/index.js';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import { keyedHash, sha256 } from '../worker/src/security.js';
import { decryptEmailPayload, processCustomerEmailOutbox, summarizeCustomerEmailOutbox } from '../worker/src/customer-email.js';
import { CUSTOMER_CSRF_COOKIE, CUSTOMER_SESSION_COOKIE } from '../worker/src/customer-auth.js';
import { openOps } from '../scripts/lib/ops-switches.mjs';

// The auction notices, proven where they are actually raised: through the routes, against the rebuilt outbox table.
// These tests pin four things the product depends on — a notice carries only server-computed amounts, it is queued
// once per fact rather than once per request, a queueing fault never turns a committed auction write into an error,
// and no notice ever names another bidder. Local evidence only: nothing here has been applied to a deployed
// database, no provider is configured, and the transport is the stub that cannot send.

const root = 'https://zarbang.test';
const hashKey = 'auction-notify-hash-key-0123456789abcdef0123456789';
const pepper = 'auction-notify-pepper-0123456789abcdef0123456789';
const START = 1_800_000_000_000;
const HOUR = 3_600_000;

const storeMigrationUrl = new URL('../worker/migrations/store/', import.meta.url);
const storeMigrations = (await readdir(storeMigrationUrl)).filter((name) => name.endsWith('.sql')).sort();
const storeMigrationSql = await Promise.all(storeMigrations.map(async (name) => readFile(new URL(name, storeMigrationUrl), 'utf8')));

const tariffRules = {
  tariffId: 'tariff-notify-1',
  entryFeeToman: 500_000,
  depositToman: 2_000_000,
  buyerFee: { mode: 'flat', toman: 300_000 },
  sellerFee: { mode: 'none' },
  shipping: { payer: 'none' }
};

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

async function boot({ emailReady = true, tariff = tariffRules } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const sql of storeMigrationSql) db.exec(sql);
  openOps(db, 'customer_accounts', 'auction_participation', 'purchase_settlement');
  const now = Date.now();
  db.prepare('INSERT INTO admins(id, password_hash, totp_ciphertext, totp_key_version, created_at, updated_at) VALUES (1, ?, ?, ?, ?, ?)')
    .run('not-a-real-hash', 'not-real-ciphertext', 'v1', now, now);
  db.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?)').run('site_mode', 'full_site', now);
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
    CUSTOMER_AUTH_ENABLED: 'true',
    CUSTOMER_EMAIL_ENABLED: 'true',
    CUSTOMER_REGISTRATION_ENABLED: 'true'
  };
  if (emailReady) {
    env.EMAIL_KEYS_JSON = JSON.stringify({ v1: randomBytes(32).toString('base64') });
    env.EMAIL_KEY_VERSION = 'v1';
    env.CUSTOMER_EMAIL_ORIGIN = root;
  }
  env.CUSTOMER_EMAIL_TEST_SINK = [];

  const adminToken = 'mock-notify-admin-session';
  const adminCsrf = 'mock-notify-admin-csrf';
  db.prepare('INSERT INTO sessions(id, token_hash, csrf_hash, created_at, last_seen_at, absolute_expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
    .run('notify-admin', await sha256(adminToken), await sha256(adminCsrf), now, now, now + 24 * HOUR);
  const adminCookie = `__Host-zarbang_session=${adminToken}; __Host-zarbang_csrf=${adminCsrf}`;

  const api = {
    db, env, raw: db, sink: env.CUSTOMER_EMAIL_TEST_SINK, now,
    admin: (path, options = {}) => worker.fetch(httpRequest(path, { ...options, cookie: adminCookie, csrf: adminCsrf }), env),
    as: (identity) => (path, options = {}) => worker.fetch(httpRequest(path, { ...options, cookie: identity.cookie, csrf: identity.csrf }), env),
    queued: (template) => db.prepare('SELECT id, customer_id, encrypted_payload, token_hash FROM customer_email_outbox WHERE template = ?').all(template),
    payload: async (row) => decryptEmailPayload(env, db.prepare('SELECT * FROM customer_email_outbox WHERE id = ?').get(row.id)),
    openLot: async () => {
      assert.equal((await api.admin('/api/admin/auction/tariffs', { method: 'POST', body: { rules: tariff } })).status, 201);
      assert.equal((await api.admin('/api/admin/auction/lots/lot-1', {
        method: 'PUT',
        body: { tariffId: tariff.tariffId, minimumBidToman: 10_000_000, bidIncrementToman: 500_000, reservePriceToman: 15_000_000, antiSnipeSeconds: 120 }
      })).status, 200);
      assert.equal((await api.admin('/api/admin/auction/lots/lot-1/open', { method: 'POST' })).status, 200);
    },
    capture: (customerId, kind, amountToman, idempotencyKey) => api.admin('/api/admin/auction/lots/lot-1/captures', {
      method: 'POST', body: { customerId, kind, amountToman, idempotencyKey }
    }),
    customer: async (name) => {
      db.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at, last_login_at,
        email_verified_at, terms_accepted_at, terms_version) VALUES (?, ?, 'hash', 'active', ?, ?, ?, ?, ?, ?)`)
        .run(name, `${name}@example.test`, now, now, now, now, now, 'zarbang-terms-v1');
      const issued = await worker.fetch(httpRequest('/api/customer/csrf', { ip: '198.51.100.31' }), env);
      const token = (await read(issued)).csrfToken;
      const sessionValue = 'notify-session-' + name;
      db.prepare('INSERT INTO customer_sessions(id, customer_id, token_hash, created_at, last_seen_at, absolute_expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
        .run('cs-' + name, name, await keyedHash(hashKey, 'customer-session:' + sessionValue), now, now, now + 30 * 24 * HOUR);
      return {
        id: name,
        csrf: token,
        cookie: [cookieValue(issued, CUSTOMER_CSRF_COOKIE), `${CUSTOMER_SESSION_COOKIE}=${sessionValue}`].filter(Boolean).join('; ')
      };
    },
    enter: async (who, { deposit = true } = {}) => {
      const res = await api.as(who)('/api/customer/auction/lots/lot-1/join', { method: 'POST' });
      assert.equal(res.status, 201, await res.text());
      if (deposit) {
        assert.equal((await api.capture(who.id, 'entry', 500_000, 'entry-' + who.id)).status, 201);
        assert.equal((await api.capture(who.id, 'deposit', 2_000_000, 'deposit-' + who.id)).status, 201);
      }
      return who;
    },
    bid: (who, amountToman, idempotencyKey) => api.as(who)('/api/customer/auction/lots/lot-1/bids', {
      method: 'POST', body: { amountToman, idempotencyKey }
    })
  };
  return api;
}

test('the rebuilt outbox keeps the account templates and admits only the named auction notices', async () => {
  const api = await boot();
  await api.customer('alice');
  const insert = (template) => api.db.prepare(`INSERT INTO customer_email_outbox(id, customer_id, template, encrypted_payload,
    encryption_key_version, status, attempt_count, next_attempt_at, idempotency_key, created_at)
    VALUES (?, 'alice', ?, 'ct', 'v1', 'pending', 0, 1, ?, 1)`).run('row-' + template, template, 'key:' + template);
  insert('verify_email');
  insert('auction_joined');
  insert('auction_refund_due');
  assert.equal(api.db.prepare('SELECT COUNT(*) AS n FROM customer_email_outbox').get().n, 3);
  assert.throws(() => insert('auction_invoice_paid'), /CHECK constraint failed/i);
  // The rebuild kept the indexes and the customer cascade, not just the CHECK list.
  const indexes = new Set([...api.db.prepare('PRAGMA index_list(customer_email_outbox)').all()].map((row) => row.name));
  for (const index of ['idx_customer_email_outbox_idempotency', 'idx_customer_email_outbox_due',
    'idx_customer_email_outbox_customer', 'idx_customer_email_outbox_token']) {
    assert.ok(indexes.has(index), `0014 must recreate ${index}`);
  }
  assert.throws(() => api.db.prepare(`INSERT INTO customer_email_outbox(id, customer_id, template, encrypted_payload,
    encryption_key_version, status, attempt_count, next_attempt_at, idempotency_key, created_at)
    VALUES ('orphan', 'nobody', 'auction_joined', 'ct', 'v1', 'pending', 0, 1, 'key:orphan', 1)`).run(), /FOREIGN KEY constraint failed/i);
  api.db.prepare("DELETE FROM customers WHERE id = 'alice'").run();
  assert.equal(api.db.prepare("SELECT COUNT(*) AS n FROM customer_email_outbox WHERE customer_id = 'alice'").get().n, 0,
    'queued notices cascade with the customer');
});

test('joining queues one entry-cost notice with the tariff figures and no invented total', async () => {
  const api = await boot();
  await api.openLot();
  const alice = await api.customer('alice');
  const join = api.as(alice);
  await join('/api/customer/auction/lots/lot-1/join', { method: 'POST' });
  const rows = api.queued('auction_joined');
  assert.equal(rows.length, 1, 'one notice per participation');
  assert.equal(rows[0].token_hash, null, 'an auction notice carries no token');
  const message = await api.payload(rows[0]);
  assert.equal(message.to, 'alice@example.test');
  assert.match(message.body, /500000 toman|500,000 toman/);
  assert.match(message.body, /2000000 toman|2,000,000 toman/);
  assert.match(message.body, /غیرقابل بازگشت/);
  assert.match(message.subject, /Zarbang/);
  assert.equal(message.link, root + '/account/');
  assert.doesNotMatch(JSON.stringify(message), /token=/);

  // Joining again is a replay, not a new fact: nothing else is queued.
  const again = await join('/api/customer/auction/lots/lot-1/join', { method: 'POST' });
  assert.equal(again.status, 200);
  assert.equal(api.queued('auction_joined').length, 1);
});

test('an outbid notice reaches the customer who lost the lead and nobody else', async () => {
  const api = await boot();
  await api.openLot();
  const alice = await api.enter(await api.customer('alice'));
  const bob = await api.enter(await api.customer('bob'));
  assert.equal((await api.bid(alice, 12_000_000, 'bid-alice-1')).status, 201);
  assert.equal(api.queued('auction_outbid').length, 0, 'taking the lead for the first time outbids nobody');
  assert.equal((await api.bid(bob, 13_000_000, 'bid-bob-1')).status, 201);
  const rows = api.queued('auction_outbid');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].customer_id, 'alice');
  const message = await api.payload(rows[0]);
  assert.match(message.body, /13000000 toman|13,000,000 toman/);
  assert.doesNotMatch(JSON.stringify(message), /bob|alice@example\.test.*alice@example\.test/s);
  // Raising one's own bid changes nobody's position.
  assert.equal((await api.bid(bob, 14_000_000, 'bid-bob-2')).status, 201);
  assert.equal(api.queued('auction_outbid').length, 1);
});

test('closing queues a proposed-winner notice that states the owner has not decided', async () => {
  const api = await boot();
  await api.openLot();
  const alice = await api.enter(await api.customer('alice'));
  await api.bid(alice, 16_000_000, 'bid-alice-2');
  const closed = await api.admin('/api/admin/auction/lots/lot-1/close', { method: 'POST' });
  assert.equal(closed.status, 201, await closed.text());
  const rows = api.queued('auction_proposed');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].customer_id, 'alice');
  const message = await api.payload(rows[0]);
  assert.match(message.body, /16000000 toman|16,000,000 toman/);
  assert.match(message.body, /تصمیم نهایی با مالک است/);
  assert.match(message.body, /Nothing is final yet/);
  // Closing twice is refused rather than re-proposed, so no second notice can exist.
  const again = await api.admin('/api/admin/auction/lots/lot-1/close', { method: 'POST' });
  assert.equal(again.status, 409);
  assert.equal(api.queued('auction_proposed').length, 1);
});

test('a computed settlement queues the invoice and refund notices once, keyed to the record', async () => {
  const api = await boot();
  await api.openLot();
  const alice = await api.enter(await api.customer('alice'));
  const bob = await api.enter(await api.customer('bob'));
  await api.bid(alice, 16_000_000, 'bid-alice-3');
  await api.bid(bob, 17_000_000, 'bid-bob-3');
  await api.admin('/api/admin/auction/lots/lot-1/close', { method: 'POST' });
  assert.equal((await api.admin('/api/admin/auction/lots/lot-1/decision', {
    method: 'POST', body: { decision: 'confirm', note: 'owner accepted the top bid' }
  })).status, 201);

  const winnerRes = await api.admin('/api/admin/auction/lots/lot-1/settlements', {
    method: 'POST', body: { customerId: 'bob' }
  });
  const winnerBody = JSON.parse(await winnerRes.text());
  assert.equal(winnerRes.status, 201, JSON.stringify(winnerBody));
  const settled = winnerBody.settlement;
  assert.equal(settled.finalInvoiceIssued, true);
  assert.equal(settled.buyerPayableToman, 15_300_000);
  const invoice = api.queued('auction_confirmed');
  assert.equal(invoice.length, 1);
  const invoiceMessage = await api.payload(invoice[0]);
  assert.match(invoiceMessage.body, /15300000 toman|15,300,000 toman/);
  // The deposit is credited against the invoice, so nothing is refundable to the winner.
  assert.equal(api.queued('auction_refund_due').length, 0, 'a fully credited deposit earns no refund notice');

  // Recomputing a billed settlement is refused by the one-final-invoice rule, so no second invoice notice can exist.
  const again = await api.admin('/api/admin/auction/lots/lot-1/settlements', { method: 'POST', body: { customerId: 'bob' } });
  assert.equal(again.status, 409);
  assert.match(await again.text(), /final invoice/i);
  assert.equal(api.queued('auction_confirmed').length, 1);

  const loserRes = await api.admin('/api/admin/auction/lots/lot-1/settlements', { method: 'POST', body: { customerId: 'alice' } });
  const loserBody = JSON.parse(await loserRes.text());
  assert.equal(loserRes.status, 201, JSON.stringify(loserBody));
  assert.equal(loserBody.settlement.refundableToman, 2_000_000);
  const refund = api.queued('auction_refund_due');
  assert.equal(refund.length, 1);
  assert.equal(refund[0].customer_id, 'alice');
  const refundMessage = await api.payload(refund[0]);
  assert.match(refundMessage.body, /2000000 toman|2,000,000 toman/);
  assert.match(refundMessage.body, /اطلاعات کارت بانکی نزد ما نگهداری نمی‌شود/);
  assert.equal(api.queued('auction_confirmed').length, 1, 'the loser is never sent a payable invoice');
  // The un-billed side may be recomputed freely, and an identical record queues nothing a second time.
  const rerun = await api.admin('/api/admin/auction/lots/lot-1/settlements', { method: 'POST', body: { customerId: 'alice' } });
  assert.equal(rerun.status, 201, await rerun.text());
  assert.equal(api.queued('auction_refund_due').length, 1, 'the notice is keyed to the settlement, not the request');
});

test('a notification fault never turns a committed auction write into an error', async () => {
  const api = await boot({ emailReady: false });
  await api.openLot();
  const alice = await api.customer('alice');
  const res = await api.as(alice)('/api/customer/auction/lots/lot-1/join', { method: 'POST' });
  assert.equal(res.status, 201, await res.text(), 'the entry is recorded even though the transport is unusable');
  assert.equal(api.db.prepare('SELECT COUNT(*) AS n FROM auction_participation').get().n, 1);
  assert.equal(api.db.prepare('SELECT COUNT(*) AS n FROM customer_email_outbox').get().n, 0);
});

test('the operator summary reports every auction template as its own bucket', async () => {
  const api = await boot();
  await api.openLot();
  const alice = await api.enter(await api.customer('alice'));
  await api.bid(alice, 16_000_000, 'bid-alice-4');
  const summary = await summarizeCustomerEmailOutbox(api.env);
  assert.equal(summary.available, true);
  const named = summary.templates.map((row) => row.template);
  assert.deepEqual(named, [
    'verify_email', 'password_reset', 'password_changed',
    'auction_joined', 'auction_outbid', 'auction_proposed', 'auction_confirmed', 'auction_refund_due'
  ]);
  assert.equal(named.length, new Set(named).size, 'one bucket per template');
  const byName = new Map(summary.templates.map((row) => [row.template, row.count]));
  assert.equal(byName.get('auction_joined'), 1);
  assert.equal(byName.get('auction_outbid'), 0);
  assert.equal(byName.get('verify_email'), 0);
});

test('draining hands each auction notice to the stub once and erases the ciphertext', async () => {
  const api = await boot();
  await api.openLot();
  const alice = await api.enter(await api.customer('alice'));
  const bob = await api.enter(await api.customer('bob'));
  await api.bid(alice, 16_000_000, 'bid-alice-5');
  await api.bid(bob, 17_000_000, 'bid-bob-5');
  const before = api.db.prepare('SELECT COUNT(*) AS n FROM customer_email_outbox').get().n;
  assert.equal(before, 3, 'two join notices and one outbid notice');
  const result = await processCustomerEmailOutbox(api.env);
  assert.equal(result.delivered, 3);
  assert.equal(result.failed, 0);
  assert.deepEqual(api.sink.map((row) => row.template).sort(), ['auction_joined', 'auction_joined', 'auction_outbid']);
  assert.equal(api.db.prepare("SELECT COUNT(*) AS n FROM customer_email_outbox WHERE encrypted_payload != ''").get().n, 0);
  assert.equal((await processCustomerEmailOutbox(api.env)).delivered, 0, 'an accepted row is never re-sent');
});

test('an idempotency key is stored only as a digest', async () => {
  const api = await boot();
  await api.openLot();
  const alice = await api.enter(await api.customer('alice'));
  await api.bid(alice, 16_000_000, 'bid-secret-key');
  const bid = api.db.prepare('SELECT id, idempotency_hash FROM auction_bids').get();
  assert.equal(bid.idempotency_hash, await sha256('bid-secret-key'));
  assert.notEqual(bid.idempotency_hash, 'bid-secret-key');
  const ledger = api.db.prepare("SELECT idempotency_key_hash FROM settlement_ledger WHERE kind = 'deposit' AND direction = 'capture'").get();
  assert.match(ledger.idempotency_key_hash, /^[0-9a-f]{64}$/);
  assert.equal(ledger.idempotency_key_hash, await sha256('deposit-alice'));
  // The same key still deduplicates after hashing: a replay is answered from the stored row instead of writing twice.
  const replay = await api.bid(alice, 18_000_000, 'bid-secret-key');
  assert.equal(replay.status, 200, 'a replayed key returns the committed bid rather than a fresh error');
  const replayed = await replay.json();
  assert.equal(replayed.bid.bidId, bid.id, 'the answer names the bid that already exists');
  assert.equal(replayed.bid.amountToman, 16_000_000, 'and the amount that landed, never the retried one');
  assert.equal(api.db.prepare('SELECT COUNT(*) AS n FROM auction_bids').get().n, 1);
});
