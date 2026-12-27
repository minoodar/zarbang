// Audit items 11 and 12: the outbox has to be answerable in the admin panel without becoming a window into a
// customer's mailbox. Everything below is local evidence — in-memory SQLite from the real store migrations,
// EMAIL_MODE=stub, no provider, no network, no deployed D1, no migration applied anywhere, no production setting.
//
// The three promises this file pins:
//   1. the operator summary answers "how many, in which state, for which template" and is structurally incapable of
//      answering "to whom" — it selects no column that could hold an address, customer id, token or ciphertext;
//   2. the surface is read-only and admin-only: there is no verb that drains, retries, resends or deletes, and the
//      read itself moves no row and sends nothing;
//   3. a scheduled run leaves a counter-only record the owner can see in the panel, re-validated on read so a
//      hand-edited settings row cannot put text on screen.

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/src/index.js';
import { createSession } from '../worker/src/auth.js';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import { openOps } from '../scripts/lib/ops-switches.mjs';
import {
  EMAIL_DRAIN_REASONS, EMAIL_DRAIN_SETTING_KEY, EMAIL_OUTBOX_POLICY, EMAIL_OUTBOX_STATUSES, EMAIL_OUTBOX_TEMPLATES,
  processCustomerEmailOutbox, queueCustomerEmail, readEmailDrainSummary, summarizeCustomerEmailOutbox
} from '../worker/src/customer-email.js';

const root = 'https://zarbang.test';
const storeMigrationUrl = new URL('../worker/migrations/store/', import.meta.url);
const storeMigrationNames = (await readdir(storeMigrationUrl)).filter((name) => name.endsWith('.sql')).sort();
const storeMigrationSql = new Map(await Promise.all(storeMigrationNames.map(async (name) =>
  [name, await readFile(new URL(name, storeMigrationUrl), 'utf8')])));
// The outbox chain as a unit: 0008 creates the table, 0009 adds the token column, 0014 rebuilds it with the auction
// notice templates. A database "without the outbox migrations" means none of the three, because 0014 is a
// copy-and-swap of a table that must already exist.
const OUTBOX_MIGRATIONS = ['0008_customer_email_auth.sql', '0009_customer_email_hardening.sql', '0014_auction_notifications.sql'];

// Every value a customer could be identified by, chosen so that a single stray column in the summary would show up
// as one of these substrings. They are obvious local placeholders, not data.
const CUSTOMER_ID = 'cust-secret-42';
const EMAIL = 'someone@example.test';
const RAW_TOKEN = 'tok_' + 'a'.repeat(40);
const LINK = root + '/account/verify#token=' + RAW_TOKEN;
const SECRET_MARKERS = [CUSTOMER_ID, EMAIL, 'example.test', RAW_TOKEN, 'someone', 'Verify your Zarbang account'];

function createEnv({ withOutboxMigrations = true, emailEnabled = true } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of storeMigrationNames) {
    if (!withOutboxMigrations && OUTBOX_MIGRATIONS.includes(name)) continue;
    db.exec(storeMigrationSql.get(name));
  }
  const env = {
    DB: createSqliteD1(db),
    HASH_KEY: 'outbox-observability-test-key-012345',
    CUSTOMER_PASSWORD_PEPPER: 'outbox-observability-pepper-01234567',
    PUBLIC_ORIGIN: root,
    ENVIRONMENT: 'local',
    CREDENTIAL_KEYS_JSON: JSON.stringify({ v1: randomBytes(32).toString('base64') }),
    ENCRYPTION_KEY_VERSION: 'v1',
    EMAIL_KEYS_JSON: JSON.stringify({ v1: randomBytes(32).toString('base64') }),
    EMAIL_KEY_VERSION: 'v1',
    EMAIL_MODE: 'stub',
    CUSTOMER_EMAIL_TEST_SINK: [],
    CUSTOMER_AUTH_ENABLED: 'true',
    ...assetStub()
  };
  if (emailEnabled) env.CUSTOMER_EMAIL_ENABLED = 'true';
  return { env, db };
}

function assetStub() {
  return { ASSETS: { fetch: async () => new Response('not found', { status: 404 }) } };
}

async function call(path, env, { method = 'GET', body, session, origin = root, csrfHeader = true } = {}) {
  const headers = { Origin: origin };
  if (session) {
    headers.Cookie = '__Host-zarbang_session=' + session.token + '; __Host-zarbang_csrf=' + session.csrf;
    if (csrfHeader) headers['X-CSRF-Token'] = session.csrf;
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

const readOutbox = (env, session) => call('/api/admin/email-outbox', env, { session });

async function adminSession(env) {
  const session = await createSession(env);
  return { id: session.id, token: session.token, csrf: session.csrf };
}

function seedCustomer(db, { id = CUSTOMER_ID, email = EMAIL } = {}) {
  db.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at, last_login_at)
    VALUES (?, ?, 'hash-not-a-real-hash', 'pending', ?, ?, NULL)`).run(id, email, Date.now(), Date.now());
  return id;
}

function seedLiveToken(db, { id = 'tok-1', tokenHash = RAW_TOKEN, expiresAt = Date.now() + 3600000 } = {}) {
  db.prepare('INSERT INTO customer_email_tokens(id, customer_id, purpose, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, CUSTOMER_ID, 'verify_email', tokenHash, expiresAt, Date.now());
  return tokenHash;
}

function queueMessage(env, { template = 'verify_email', key = null, customerId = CUSTOMER_ID, tokenHash = null } = {}) {
  const message = { to: EMAIL, subject: 'Verify your Zarbang account', body: LINK, link: LINK };
  return queueCustomerEmail(env, {
    customerId, template, tokenHash,
    idempotencyKey: key || template + ':' + randomBytes(8).toString('hex'),
    message
  });
}

function setStatus(db, id, status, extra = {}) {
  db.prepare('UPDATE customer_email_outbox SET status = ?, attempt_count = ?, next_attempt_at = ?, lease_until = ?,'
    + " encrypted_payload = ?, accepted_at = ? WHERE id = ?").run(
    status, extra.attempts ?? 0, extra.next ?? 0, extra.lease ?? null,
    status === 'pending' || status === 'processing' ? extra.payload || 'v1$kept-ciphertext' : '',
    status === 'accepted' ? (extra.at ?? Date.now()) : null, id);
}

function outboxRow(db, id) {
  return db.prepare('SELECT id, status, attempt_count, next_attempt_at, lease_until, encrypted_payload, customer_id, token_hash FROM customer_email_outbox WHERE id = ?').get(id);
}

function drainRecordRaw(db) {
  return db.prepare('SELECT setting_value, updated_at FROM site_settings WHERE setting_key = ?').get(EMAIL_DRAIN_SETTING_KEY);
}

async function runScheduled(env, scheduledTime = Date.now()) {
  let pending;
  await worker.scheduled({ scheduledTime: new Date(scheduledTime).toISOString() }, env, {
    waitUntil(promise) { pending = promise; }
  });
  return pending && await pending;
}

test('the operator summary counts every status, every template and their crossing from the real table', async () => {
  const { env, db } = createEnv();
  try {
    seedCustomer(db);
    const empty = await summarizeCustomerEmailOutbox(env, { now: 1700000000000 });
    assert.equal(empty.available, true);
    assert.equal(empty.total, 0, 'an empty queue reports zero rather than being absent');
    assert.deepEqual(empty.statuses.map((row) => row.status), [...EMAIL_OUTBOX_STATUSES]);
    assert.deepEqual(empty.templates.map((row) => row.template), [...EMAIL_OUTBOX_TEMPLATES]);
    assert.deepEqual(empty.cells, [], 'no crossing has happened yet');
    assert.deepEqual(empty.statuses.map((row) => row.count), [0, 0, 0, 0, 0], 'every bucket is reported even when empty');

    // Seven real rows through the real encryption path, spread over every status and both template families.
    const ids = [];
    for (const [template, status] of [
      ['verify_email', 'pending'], ['verify_email', 'pending'], ['verify_email', 'accepted'],
      ['password_reset', 'processing'], ['password_reset', 'expired'], ['password_changed', 'failed'],
      ['auction_joined', 'pending']
    ]) {
      const created = await queueMessage(env, { template });
      assert.equal(created, true);
      const id = db.prepare('SELECT id FROM customer_email_outbox ORDER BY created_at DESC, rowid DESC').get().id;
      setStatus(db, id, status, { attempts: status === 'processing' ? 3 : 1, lease: status === 'processing' ? Date.now() + 300000 : null, payload: 'v1$kept-ciphertext' });
      ids.push(id);
    }

    const summary = await summarizeCustomerEmailOutbox(env, { now: 1700000000001 });
    assert.equal(summary.total, 7);
    assert.deepEqual(Object.fromEntries(summary.statuses.map((row) => [row.status, row.count])),
      { pending: 3, processing: 1, accepted: 1, failed: 1, expired: 1 });
    assert.deepEqual(Object.fromEntries(summary.templates.map((row) => [row.template, row.count])),
      {
        verify_email: 3, password_reset: 2, password_changed: 1,
        auction_joined: 1, auction_outbid: 0, auction_proposed: 0, auction_confirmed: 0, auction_refund_due: 0
      }, 'the auction notices are reported as their own buckets, empty ones included');
    assert.deepEqual(summary.cells, [
      { status: 'pending', template: 'verify_email', count: 2 },
      { status: 'pending', template: 'auction_joined', count: 1 },
      { status: 'processing', template: 'password_reset', count: 1 },
      { status: 'accepted', template: 'verify_email', count: 1 },
      { status: 'failed', template: 'password_changed', count: 1 },
      { status: 'expired', template: 'password_reset', count: 1 }
    ], 'the cells cross the same two dimensions and are ordered by the fixed status and template domains');
    assert.equal(summary.generatedAt, 1700000000001);
    assert.deepEqual(Object.keys(summary).sort(),
      ['available', 'cells', 'generatedAt', 'reason', 'statuses', 'templates', 'total']);
    assert.deepEqual(Object.keys(summary.cells[0]).sort(), ['count', 'status', 'template']);
    assert.equal(summary.reason, null);
  } finally { db.close(); }
});

test('no version of the summary can carry an address, customer id, token or ciphertext', async () => {
  const { env, db } = createEnv();
  try {
    seedCustomer(db);
    seedLiveToken(db);
    await queueMessage(env, { tokenHash: RAW_TOKEN });
    // A delivered row keeps its metadata and loses its ciphertext; an undelivered one still holds ciphertext. Either
    // way the grouped query has no column that could name the owner, so the payload is checked as text.
    const id = db.prepare('SELECT id FROM customer_email_outbox').get().id;
    setStatus(db, id, 'pending', { payload: 'v1$kept-ciphertext' });

    const payload = await summarizeCustomerEmailOutbox(env);
    const serialized = JSON.stringify(payload);
    for (const marker of SECRET_MARKERS.concat(['kept-ciphertext', 'v1$', 'encrypted', 'customer_id', 'token', 'payload'])) {
      assert.equal(serialized.includes(marker), false, 'the summary must never contain ' + marker);
    }
    assert.equal(serialized.includes('@'), false, 'no address can survive the @ test');
    assert.equal(serialized.includes(id), false, 'the row id is not reported either');
    // The rows still hold their real content: the summary is silent because it selects nothing, not because the
    // table was emptied.
    const row = outboxRow(db, id);
    assert.ok(row.encrypted_payload.length > 10, 'the ciphertext is still in the table');
    assert.equal(row.customer_id, CUSTOMER_ID);
    assert.equal(row.token_hash, RAW_TOKEN);
  } finally { db.close(); }
});

test('a database without the outbox migrations reports that instead of throwing', async () => {
  const { env, db } = createEnv({ withOutboxMigrations: false });
  try {
    const summary = await summarizeCustomerEmailOutbox(env, { now: 1700000000002 });
    assert.equal(summary.available, false);
    assert.match(summary.reason, /0008_customer_email_auth\.sql.*0009_customer_email_hardening\.sql/s);
    assert.equal(summary.total, 0);
    assert.deepEqual(summary.statuses.map((row) => row.count), [0, 0, 0, 0, 0]);
    assert.deepEqual(summary.cells, []);
    assert.equal(summary.generatedAt, 1700000000002);
    assert.equal(JSON.stringify(summary).includes('@'), false);
  } finally { db.close(); }
});

test('the summary route is admin-only, answers GET only, and reads without draining', async () => {
  const { env, db } = createEnv();
  const session = await adminSession(env);
  try {
    seedCustomer(db);
    seedLiveToken(db);
    await queueMessage(env, { key: 'verify_email:' + 'c'.repeat(64), tokenHash: RAW_TOKEN });
    const before = outboxRow(db, db.prepare('SELECT id FROM customer_email_outbox').get().id);

    // The gate is the same admin session as every other /api/admin/* read: nothing about this route is new.
    assert.equal((await readOutbox(env)).status, 401, 'an anonymous visitor gets no queue statistics');
    assert.equal((await readOutbox(env, { token: 'not-a-real-session', csrf: 'nope', id: 'x' })).status, 401);
    assert.equal((await readOutbox(env, { session: null })).status, 401);

    const ok = await readOutbox(env, session);
    assert.equal(ok.status, 200);
    assert.deepEqual(Object.keys(ok.payload).sort(), ['drain', 'outbox', 'policy']);
    assert.equal(ok.payload.outbox.total, 1);
    assert.deepEqual(Object.keys(ok.payload.policy).sort(),
      ['backoffCapMs', 'backoffMs', 'batch', 'leaseMs', 'maxAgeMs', 'maxAttempts']);
    assert.equal(ok.payload.policy.maxAttempts, EMAIL_OUTBOX_POLICY.maxAttempts);
    assert.equal(ok.payload.policy.backoffCapMs, EMAIL_OUTBOX_POLICY.backoffCapMs);
    assert.equal(ok.headers.get('Cache-Control'), 'no-store', 'queue counts must never be cached');
    assert.equal(JSON.stringify(ok.payload).includes('@'), false);
    for (const marker of SECRET_MARKERS) assert.equal(ok.text.includes(marker), false, ok.text);

    // Reading the queue is not running it. The row is untouched and the stub sink stayed empty.
    const after = outboxRow(db, before.id);
    assert.deepEqual(after, before, 'a GET must not claim, lease, attempt or retire anything');
    assert.equal(env.CUSTOMER_EMAIL_TEST_SINK.length, 0, 'the read sent nothing');

    // There is no verb on this path that could drain, retry, resend or delete: the route exists for GET alone, so a
    // correctly-formed non-GET request falls through to the ordinary admin 404.
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const refused = await call('/api/admin/email-outbox', env, { method, session, body: { confirm: true } });
      assert.equal(refused.status, 404, method + ' must not exist on the outbox path');
    }
    // A cross-site write is refused before routing, and a same-site write without the CSRF header is refused too —
    // the request never reaches a handler that could touch a row.
    assert.equal((await call('/api/admin/email-outbox', env, { method: 'POST', session, origin: 'https://evil.test' })).status, 403);
    assert.equal((await call('/api/admin/email-outbox', env, { method: 'POST', session, csrfHeader: false })).status, 403);
    assert.deepEqual(outboxRow(db, before.id), before, 'a refused write changed nothing either');
    assert.equal(env.CUSTOMER_EMAIL_TEST_SINK.length, 0);
  } finally { db.close(); }
});

test('a scheduled run leaves a counter-only record that the panel can read back', async () => {
  const { env, db } = createEnv();
  const session = await adminSession(env);
  try {
    seedCustomer(db);
    assert.equal(await readEmailDrainSummary(env), null, 'no run, no record');

    // Expected steady state for every environment whose email flag is unset: the run does nothing and says why.
    delete env.CUSTOMER_EMAIL_ENABLED;
    const skipped = await runScheduled(env, Date.now() + 2000);
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.reason, 'email-disabled');
    assert.deepEqual(Object.keys(skipped).sort(),
      ['at', 'deferred', 'delivered', 'failed', 'lost', 'reason', 'retried', 'skipped']);
    let record = await readEmailDrainSummary(env);
    assert.deepEqual(record, skipped);

    // With email on and one tokenless notice queued, the same path reports the work it did.
    env.CUSTOMER_EMAIL_ENABLED = 'true';
    // Audit item 7: the environment ceiling alone no longer opens the drain. A scheduled invocation meets no HTTP
    // gate, so the Owner's capability switch is the second half of the pair and has to say yes here too.
    openOps(db, 'customer_accounts');
    assert.equal(await queueMessage(env, { template: 'password_changed' }), true);
    const secondRun = Date.now() + 3000;
    const drained = await runScheduled(env, secondRun);
    assert.equal(drained.skipped, false);
    assert.equal(drained.reason, null);
    assert.equal(drained.delivered, 1);
    assert.deepEqual(await readEmailDrainSummary(env), drained);
    assert.equal(env.CUSTOMER_EMAIL_TEST_SINK.length, 1, 'the stub sink received the single local message');

    const shown = await readOutbox(env, session);
    assert.equal(shown.status, 200);
    assert.deepEqual(shown.payload.drain, drained);
    assert.equal(JSON.stringify(shown.payload.drain).includes('@'), false);

    // One row, one key, and only the allowlisted fields inside it.
    const raw = drainRecordRaw(db);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM site_settings WHERE setting_key = ?').get(EMAIL_DRAIN_SETTING_KEY).c, 1);
    assert.deepEqual(Object.keys(JSON.parse(raw.setting_value)).sort(),
      ['at', 'deferred', 'delivered', 'failed', 'lost', 'reason', 'retried', 'skipped']);
    assert.equal(raw.updated_at, secondRun);
    assert.deepEqual([...EMAIL_DRAIN_REASONS], ['email-disabled', 'ops-disabled', 'drain-failed']);

    // The record is not a setting the owner can edit through the appearance/settings surface, so it can never be
    // written back or listed there.
    const settings = await call('/api/admin/settings', env, { session });
    assert.equal(settings.status, 200);
    assert.equal(settings.text.includes(EMAIL_DRAIN_SETTING_KEY), false);
    assert.equal(settings.text.includes('email_drain'), false);
  } finally { db.close(); }
});

test('a hand-edited drain record is re-validated on read and cannot put text on screen', async () => {
  const { env, db } = createEnv();
  const session = await adminSession(env);
  try {
    db.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?)').run(
      EMAIL_DRAIN_SETTING_KEY,
      JSON.stringify({
        at: 1700000300000, skipped: false, reason: '<script>alert(1)</script>',
        delivered: '9', retried: -5, deferred: 1e99, failed: null, lost: 3,
        customer_email: EMAIL, token: RAW_TOKEN, ciphertext: 'v1$kept-ciphertext', message: LINK
      }), 1700000300000);

    const record = await readEmailDrainSummary(env);
    assert.deepEqual(Object.keys(record).sort(),
      ['at', 'deferred', 'delivered', 'failed', 'lost', 'reason', 'retried', 'skipped']);
    assert.equal(record.reason, null, 'only a fixed reason code survives; arbitrary text is dropped');
    assert.equal(record.delivered, 9, 'a numeric string is a count, nothing else');
    assert.equal(record.retried, 0, 'a negative count is not a count');
    assert.equal(record.deferred, 0, 'an unbounded value is not a count');
    assert.equal(record.failed, 0);
    assert.equal(record.lost, 3);
    assert.equal(record.at, 1700000300000);

    const shown = await readOutbox(env, session);
    assert.deepEqual(shown.payload.drain, record);
    for (const marker of SECRET_MARKERS.concat(['kept-ciphertext', 'script', 'v1$'])) {
      assert.equal(shown.text.includes(marker), false, 'the panel response must not echo ' + marker);
    }

    // Malformed stored values are simply "no record", never a thrown read.
    for (const poison of ['not json', '[]', 'null', '"a string"', '{"at":"soon","delivered":{}}']) {
      db.prepare('UPDATE site_settings SET setting_value = ? WHERE setting_key = ?').run(poison, EMAIL_DRAIN_SETTING_KEY);
      const read = await readEmailDrainSummary(env);
      assert.ok(read === null || typeof read === 'object');
      if (read) {
        assert.equal(typeof read.delivered, 'number');
        assert.equal(read.reason, null);
        assert.equal(read.skipped, false);
      }
      const again = await readOutbox(env, session);
      assert.equal(again.status, 200, 'a broken record must not break the panel read');
      assert.equal(again.text.includes('soon'), false);
    }
  } finally { db.close(); }
});

test('delivered is counted only when the accepted UPDATE actually lands', async () => {
  const { env, db } = createEnv();
  try {
    seedCustomer(db);
    assert.equal(await queueMessage(env, { template: 'password_changed', key: 'password_changed:gone' }), true);
    const id = db.prepare('SELECT id FROM customer_email_outbox').get().id;
    // Simulate the row being taken out from under this run between the adapter's acceptance and the status write:
    // the transport did accept, but this run no longer owns the row, so it may not report a delivery.
    env.CUSTOMER_EMAIL_STUB_HOOK = () => { db.prepare('DELETE FROM customer_email_outbox WHERE id = ?').run(id); };
    const result = await processCustomerEmailOutbox(env, { now: Date.now() });
    assert.deepEqual(result, { delivered: 0, retried: 0, deferred: 0, failed: 0, lost: 1 });
    assert.equal(db.prepare('SELECT COUNT(*) c FROM customer_email_outbox').get().c, 0);
  } finally { db.close(); }
});

test('a lost claim is reported as lost, not as work this run performed', async () => {
  const { env, db } = createEnv();
  try {
    seedCustomer(db);
    await queueMessage(env, { template: 'password_changed', key: 'password_changed:stolen' });
    const id = db.prepare('SELECT id FROM customer_email_outbox').get().id;
    // Another worker holds a live lease: the atomic claim updates zero rows, so nothing at all is reported for it.
    db.prepare("UPDATE customer_email_outbox SET status = 'processing', lease_until = ? WHERE id = ?")
      .run(Date.now() + 600000, id);
    assert.deepEqual(await processCustomerEmailOutbox(env, { now: Date.now() }),
      { delivered: 0, retried: 0, deferred: 0, failed: 0, lost: 0 });
    assert.equal(env.CUSTOMER_EMAIL_TEST_SINK.length, 0, 'the row was never handed to any transport');
    assert.equal(outboxRow(db, id).attempt_count, 0, 'a claim that did not land does not spend an attempt');

    // A row that already reached a terminal state is not counted again and not relabelled: 'failed' answers "the
    // transport refused this message", 'expired' answers "nobody used the link", and a sweep must not blur them.
    setStatus(db, id, 'failed', { attempts: 8 });
    const failed = outboxRow(db, id);
    assert.deepEqual(await processCustomerEmailOutbox(env, { now: Date.now() + 86400000 * 2 }),
      { delivered: 0, retried: 0, deferred: 0, failed: 0, lost: 0 });
    const after = outboxRow(db, id);
    assert.equal(after.status, 'failed', 'the age sweep must leave a retired row as failed');
    assert.equal(after.attempt_count, failed.attempt_count);

    // An accepted row also stays accepted forever after, even past the maximum age.
    setStatus(db, id, 'processing', { attempts: 1, lease: Date.now() + 600000, payload: 'v1$kept-ciphertext' });
    db.prepare("UPDATE customer_email_outbox SET status = 'accepted', encrypted_payload = '' WHERE id = ?").run(id);
    await processCustomerEmailOutbox(env, { now: Date.now() + 86400000 * 2 });
    assert.equal(outboxRow(db, id).status, 'accepted');
  } finally { db.close(); }
});

test('the shipped panel draws the counts as text and offers no action at all', async () => {
  const html = await readFile(new URL('../worker/_public/admin/index.html', import.meta.url), 'utf8');
  const script = await readFile(new URL('../worker/_public/admin/admin.js', import.meta.url), 'utf8');
  const css = await readFile(new URL('../worker/_public/admin/admin.css', import.meta.url), 'utf8');

  const CARD = '<section class="surface settings-card outbox-card" aria-labelledby="outbox-title">';
  const cardStart = html.indexOf(CARD);
  assert.ok(cardStart > 0, 'the card must exist with its approved classes');
  const panelStart = html.indexOf('id="panel-status"');
  const panelEnd = html.indexOf('id="panel-settings"');
  assert.ok(panelStart < cardStart && cardStart < panelEnd, 'the card belongs to the status panel, not a new tab');
  const card = html.slice(cardStart, html.indexOf('</section>', cardStart));
  for (const id of ['outbox-status', 'outbox-table-wrap', 'outbox-rows', 'outbox-empty', 'outbox-empty-title', 'outbox-empty-note', 'outbox-drain', 'refresh-email-outbox']) {
    assert.ok(card.includes('id="' + id + '"'), 'the card needs #' + id);
  }
  assert.equal((card.match(/<th scope="col">/g) || []).length, 6, 'status plus three account templates plus the auction column plus a total');
  assert.match(card, /<th scope="col">مزایده<\/th><th scope="col">مجموع<\/th>/, 'the auction column sits before the total, matching the row order the panel builds');
  assert.match(card, /role="status" aria-live="polite"/, 'the count line is announced, not painted silently');
  // Read-only by construction: no form, no input, no select, no textarea, no inline handler, and the only button is
  // the refresh, which re-reads the same GET.
  for (const tag of ['<form', '<input', '<select', '<textarea', 'onclick=', 'onchange=', 'onsubmit=']) {
    assert.equal(card.includes(tag), false, 'the outbox card must contain no ' + tag);
  }
  assert.equal((card.match(/<button/g) || []).length, 1);
  assert.match(card, /<button[^>]*type="button"[^>]*id="refresh-email-outbox"/, 'the only control is a plain button, never a submit');
  assert.match(card, /<table[^>]*class="outbox-table"/);
  assert.match(card, /<caption/, 'the table needs a caption to be readable out of context');
  assert.match(card, /امنیت-|security-hint|هیچ دکمهٔ ارسال دوباره/, 'the panel states plainly that nothing here resends');

  const start = script.indexOf('var adminOutboxCache');
  const end = script.indexOf('/* Bilingual Terms of Service', start);
  const block = script.slice(start, end);
  assert.ok(start > 0 && end > start, 'the outbox block lives in admin.js');
  assert.match(block, /api\('\/api\/admin\/email-outbox'\)/, 'the panel reads the endpoint with the shared GET helper');
  assert.equal(block.includes("method:"), false, 'the panel never sends a method to this path');
  assert.equal(block.includes('innerHTML'), false, 'every count reaches the document as textContent');
  assert.equal(block.includes('createElement'), true, 'rows are built node by node');
  assert.match(block, /OUTBOX_STATUS_LABELS\[item\.status\]/, 'an unknown status name is dropped, not printed');
  assert.match(block, /var OUTBOX_AUCTION_ORDER = \[/, 'the five auction notices have their own domain in the panel');
  assert.match(block, /if \(accountIndex < 0 && auctionIndex < 0\) return;/, 'a template outside both fixed domains is dropped, not printed');
  assert.match(block, /function \(error\) \{\s*adminOutboxCache = null;/, 'a failed read clears the cache so the next visit retries');
  assert.match(script, /if \(selectedName === 'status'\) \{ loadAdminSiteMode\(\); loadAdminEmailOutbox\(\); \}/);
  assert.match(css, /#panel-status \.outbox-table \.outbox-count\{text-align:center;font-variant-numeric:tabular-nums\}/);
});

// Audit item 7 added a third reason code, and until now nothing joined the two ends: the writer allowlists its own
// codes and the panel keeps its own Persian map, so a code the writer could emit but the panel never named would
// silently fall back to «بدون هیچ اقدامی» on the Owner's screen. Same discipline as the audit-action vocabulary.
test('every drain reason the writer can record has its own Persian label in the panel', async () => {
  const script = await readFile(new URL('../worker/_public/admin/admin.js', import.meta.url), 'utf8');
  const start = script.indexOf('var OUTBOX_DRAIN_REASONS = {');
  const end = script.indexOf('};', start);
  assert.ok(start > 0 && end > start, 'the panel declares its drain-reason labels');
  const labelled = [...script.slice(start, end).matchAll(/'([a-z-]+)':\s*'([^']*)'/g)];
  assert.deepEqual(labelled.map((entry) => entry[1]).sort(), [...EMAIL_DRAIN_REASONS].sort(),
    'the panel labels exactly the reason codes the writer allowlists, in neither direction more');
  for (const [, code, value] of labelled) {
    assert.match(value, /[\u0600-\u06FF]/, code + ' must be named in Persian, never left blank');
  }
});
