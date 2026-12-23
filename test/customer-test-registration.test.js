// Regression tests for the controlled single-recipient delivery test (test-only registration admission).
// Local-only: in-memory SQLite, EMAIL_MODE=stub, no network, no provider, no real mailbox.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/src/index.js';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import { CUSTOMER_CSRF_COOKIE, customerRegistrationEnabled } from '../worker/src/customer-auth.js';
import { customerTestRegistrationEnabled } from '../worker/src/customer-flags.js';
import { drainCustomerEmailOutbox } from '../worker/src/customer-email.js';
import { openOps } from '../scripts/lib/ops-switches.mjs';

const root = 'https://zarbang.test';
const listed = 'minoodar.test@example.test';
const customerPassword = 'a-strong-customer-password';
const storeMigrationUrl = new URL('../worker/migrations/store/', import.meta.url);
const storeMigrationSql = await Promise.all((await readdir(storeMigrationUrl)).filter((name) => name.endsWith('.sql')).sort()
  .map(async (name) => readFile(new URL(name, storeMigrationUrl), 'utf8')));

// A `null` argument means the key is absent from the environment, which is the state production is in today.
// A `terms` fixture is a precondition of registration now: consent may only name a published, immutable version,
// and with no such row the route refuses with 503 (audit item 14). `terms: false` reproduces production's state.
const PUBLISHED_TERMS_VERSION = 'zarbang-terms-v2';

function publishTerms(db, version = PUBLISHED_TERMS_VERSION) {
  const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
  const fa = 'متن آزمایشی قوانین زربانگ';
  const en = 'Test terms text for the controlled registration suite.';
  const now = Date.now();
  db.prepare('INSERT INTO terms_versions(version, fa_text, en_text, fa_sha256, en_sha256, published_at, created_at, restored_from)'
    + ' VALUES (?, ?, ?, ?, ?, ?, ?, NULL)')
    .run(version, fa, en, sha(fa), sha(en), now, now);
}

function createEnv({ registration = false, testSwitch = 'true', testEmails = listed, terms = true } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const sql of storeMigrationSql) db.exec(sql);
  openOps(db, 'customer_accounts');
  if (terms) publishTerms(db);
  const env = {
    DB: createSqliteD1(db),
    HASH_KEY: 'customer-test-hash-key-0123456789abcdef',
    CUSTOMER_PASSWORD_PEPPER: 'customer-test-only-pepper-0123456789abcdef',
    PUBLIC_ORIGIN: root,
    ENVIRONMENT: 'local',
    CREDENTIAL_KEYS_JSON: JSON.stringify({ v1: randomBytes(32).toString('base64') }),
    ENCRYPTION_KEY_VERSION: 'v1',
    EMAIL_KEYS_JSON: JSON.stringify({ v1: randomBytes(32).toString('base64') }),
    EMAIL_KEY_VERSION: 'v1',
    EMAIL_MODE: 'stub',
    CUSTOMER_EMAIL_TEST_SINK: [],
    CUSTOMER_AUTH_ENABLED: 'true',
    CUSTOMER_EMAIL_ENABLED: 'true'
  };
  if (registration) env.CUSTOMER_REGISTRATION_ENABLED = 'true';
  if (registration) openOps(db, 'customer_registration');
  if (testSwitch !== null) env.CUSTOMER_TEST_REGISTRATION_ENABLED = testSwitch;
  if (testEmails !== null) env.CUSTOMER_TEST_REGISTRATION_EMAILS = testEmails;
  return { env, db };
}

function request(path, { method = 'GET', body, cookie, csrf, ip } = {}) {
  const headers = { Origin: root };
  if (method !== 'GET') headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  if (csrf) headers['X-CSRF-Token'] = csrf;
  if (ip) headers['CF-Connecting-IP'] = ip;
  return new Request(root + path, { method, headers, body: body == null ? undefined : JSON.stringify(body) });
}

function cookieValue(response, name) {
  const line = (response.headers.getSetCookie() || []).map((value) => value.split(';')[0]).find((value) => value.startsWith(name + '='));
  return line || '';
}

async function csrfPair(env, ip) {
  const response = await worker.fetch(request('/api/customer/csrf', { ip }), env);
  assert.equal(response.status, 200);
  const body = await response.json();
  return { token: body.csrfToken, cookie: cookieValue(response, CUSTOMER_CSRF_COOKIE) };
}

async function post(env, path, body, ip) {
  const pair = await csrfPair(env, ip);
  const response = await worker.fetch(request(path, { method: 'POST', body, ip, cookie: pair.cookie, csrf: pair.token }), env);
  return { response, body: await response.json().catch(() => null) };
}

function counts(db) {
  return {
    customers: db.prepare('SELECT COUNT(*) c FROM customers').get().c,
    tokens: db.prepare('SELECT COUNT(*) c FROM customer_email_tokens').get().c,
    outbox: db.prepare('SELECT COUNT(*) c FROM customer_email_outbox').get().c,
    rates: db.prepare('SELECT COUNT(*) c FROM customer_rate_limits').get().c,
    audit: db.prepare('SELECT COUNT(*) c FROM customer_audit_logs').get().c
  };
}

async function register(env, email, ip = '198.51.100.20') {
  return post(env, '/api/customer/register', { email, password: customerPassword, termsAccepted: true }, ip);
}

// Registers and activates the allowlisted account through the real queue, returning the verification token.
async function activateListedAccount(env) {
  const first = await register(env, listed);
  assert.equal(first.response.status, 200, 'the allowlisted address must be admitted');
  assert.deepEqual(first.body, { ok: true, status: 'pending' });
  assert.equal((await drainCustomerEmailOutbox(env, { limit: 25 })).delivered, 1);
  const message = env.CUSTOMER_EMAIL_TEST_SINK.find((entry) => entry.template === 'verify_email');
  const token = new URL(message.message.link).hash.replace('#token=', '');
  const confirmed = await post(env, '/api/customer/verify-email/confirm', { token }, '198.51.100.21');
  assert.equal(confirmed.response.status, 200);
  return token;
}

test('test-only admission registers the allowlisted address while public registration stays closed', async () => {
  const { env, db } = createEnv();
  assert.equal(customerRegistrationEnabled(env), false, 'the public registration flag stays closed');
  assert.equal(customerTestRegistrationEnabled(env), true);
  const config = await worker.fetch(request('/api/customer/config'), env);
  assert.deepEqual(await config.json(), { registrationEnabled: false, termsVersion: PUBLISHED_TERMS_VERSION, languages: ['fa', 'en'] },
    'the visitor-facing config must keep advertising registration as closed');
  assert.equal((await register(env, listed)).response.status, 200);
  const row = db.prepare('SELECT status, email_verified_at, display_name FROM customers').get();
  assert.equal(row.status, 'pending');
  assert.equal(row.email_verified_at, null, 'a test account is born unverified like any other');
  const queued = db.prepare('SELECT template, status FROM customer_email_outbox').all()
    .map((row) => ({ template: row.template, status: row.status }));
  assert.deepEqual(queued, [{ template: 'verify_email', status: 'pending' }]);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM customer_email_outbox WHERE encrypted_payload <> ''").get().c, 1,
    'the queued payload is stored encrypted, not in the clear');
  assert.deepEqual(counts(db), { customers: 1, tokens: 1, outbox: 1, rates: 1, audit: 1 });
  const drain = await drainCustomerEmailOutbox(env, { limit: 25 });
  assert.equal(drain.delivered, 1);
  assert.deepEqual(env.CUSTOMER_EMAIL_TEST_SINK.map((entry) => entry.message.to), [listed], 'only the allowlisted recipient');
  assert.ok(env.CUSTOMER_EMAIL_TEST_SINK[0].message.link.startsWith(root + '/account/verify#token='), 'the link names the configured email origin');
  db.close();
});

test('an address outside the test allowlist gets the closed 404 and writes nothing at all', async () => {
  const { env, db } = createEnv();
  const before = counts(db);
  for (const email of ['someone.else@example.test', 'MINOODAR.TEST@OTHER.test', 'minoodar.test@example.org']) {
    const result = await register(env, email, '203.0.113.40');
    assert.equal(result.response.status, 404, email + ' must not be admitted');
    assert.equal(result.body.error, 'Not found', 'the answer is indistinguishable from the closed route');
  }
  assert.deepEqual(counts(db), before, 'no customer, token, outbox, rate or audit row may be created for an outside address');
  assert.equal(env.CUSTOMER_EMAIL_TEST_SINK.length, 0, 'nothing may be queued for an outside address');
  db.close();
});

test('a malformed submitted address inside the test window stays a 404, not a 400', async () => {
  const { env, db } = createEnv();
  for (const email of ['not-an-email', '', null, 42, 'a@b']) {
    const result = await register(env, email, '203.0.113.41');
    assert.equal(result.response.status, 404, JSON.stringify(email) + ' must look like the closed route');
  }
  assert.equal(counts(db).customers, 0);
  db.close();
});

test('allowlist membership is checked on the normalised address', async () => {
  const { env, db } = createEnv({ testEmails: '  Min.Oodar@Example.TEST  ' });
  assert.equal((await register(env, 'min.oodar@example.test')).response.status, 200);
  assert.equal(db.prepare('SELECT email_normalized e FROM customers').get().e, 'min.oodar@example.test');
  db.close();
});

test('the test switch is an exact string match and admits nobody otherwise', async () => {
  for (const value of [null, '', '   ', 'TRUE', 'True', 'true ', ' true', '1', 'yes', 'false', true, false, 1, 0, null]) {
    const { env, db } = createEnv({ testSwitch: value });
    const result = await register(env, listed, '203.0.113.42');
    assert.equal(result.response.status, 404, JSON.stringify(value) + ' must not enable the test path');
    assert.equal(counts(db).customers, 0, JSON.stringify(value) + ' must not create a row');
    db.close();
  }
});

test('a missing, blank, wildcard, bare-domain or over-long allowlist disables the test path', async () => {
  const broken = [null, '', '   ', '*', '*@example.test', 'example.test', '@example.test', 'minoodar.test',
    'minoodar.test@', 'a@b.test; c', '<script>@x.test', 'a@b.test,c@d.test,e@f.test,g@h.test,i@j.test,k@l.test'];
  for (const testEmails of broken) {
    const { env, db } = createEnv({ testEmails });
    const result = await register(env, listed, '203.0.113.43');
    assert.equal(result.response.status, 404, JSON.stringify(testEmails) + ' must fail closed');
    assert.equal(counts(db).customers, 0, JSON.stringify(testEmails) + ' must not create a row');
    db.close();
  }
});

test('one malformed entry disables the whole list instead of admitting the rest', async () => {
  const { env, db } = createEnv({ testEmails: listed + ', *, another@example.test' });
  assert.equal((await register(env, listed, '203.0.113.44')).response.status, 404);
  assert.equal((await register(env, 'another@example.test', '203.0.113.44')).response.status, 404);
  assert.equal(counts(db).customers, 0);
  db.close();
});

test('removing the test bindings leaves registration exactly as closed as it was', async () => {
  const { env, db } = createEnv();
  assert.equal((await register(env, listed)).response.status, 200);
  db.close();
  const closed = createEnv({ testSwitch: null, testEmails: null });
  const again = await register(closed.env, listed);
  assert.equal(again.response.status, 404, 'deleting the two test keys closes the route for everyone');
  assert.equal(counts(closed.db).customers, 0);
  closed.db.close();
});

test('the allowlist never narrows a genuinely open registration surface', async () => {
  const { env, db } = createEnv({ registration: true });
  assert.equal(customerRegistrationEnabled(env), true);
  assert.equal((await register(env, 'anybody.else@example.test')).response.status, 200,
    'while the public flag is on the test list must be inert');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM customers').get().c, 1);
  db.close();
});

test('resend and forgot stay uniform and queue nothing for addresses outside the test allowlist', async () => {
  const { env, db } = createEnv();
  // An account that exists but is not on the list: created while registration was genuinely open, after which the
  // public flag was closed again and only the test allowlist remained.
  const other = 'existing.customer@example.test';
  const open = createEnv({ registration: true });
  assert.equal((await register(open.env, other, '198.51.100.60')).response.status, 200);
  await drainCustomerEmailOutbox(open.env, { limit: 25 });
  const verifyMessage = open.env.CUSTOMER_EMAIL_TEST_SINK.find((entry) => entry.template === 'verify_email');
  await post(open.env, '/api/customer/verify-email/confirm',
    { token: new URL(verifyMessage.message.link).hash.replace('#token=', '') }, '198.51.100.61');
  assert.equal(open.db.prepare('SELECT status FROM customers').get().status, 'active');
  delete open.env.CUSTOMER_REGISTRATION_ENABLED;
  open.env.CUSTOMER_TEST_REGISTRATION_ENABLED = 'true';
  open.env.CUSTOMER_TEST_REGISTRATION_EMAILS = listed;

  assert.ok((await activateListedAccount(env)).length >= 32);
  const listedForgot = await post(env, '/api/customer/password/forgot', { email: listed }, '203.0.113.50');
  assert.deepEqual(listedForgot.body, { ok: true });
  assert.equal((await drainCustomerEmailOutbox(env, { limit: 25 })).delivered, 1);
  assert.deepEqual(env.CUSTOMER_EMAIL_TEST_SINK.map((entry) => entry.message.to), [listed, listed],
    'the allowlisted account still gets its real mail through the same routes');

  const outboxBefore = open.db.prepare('SELECT COUNT(*) c FROM customer_email_outbox').get().c;
  const tokensBefore = open.db.prepare('SELECT COUNT(*) c FROM customer_email_tokens').get().c;
  const sinkBefore = open.env.CUSTOMER_EMAIL_TEST_SINK.length;
  const resend = await post(open.env, '/api/customer/verify-email/request', { email: other }, '203.0.113.51');
  assert.deepEqual(resend.body, { ok: true }, 'the uniform ok must not change');
  const forgot = await post(open.env, '/api/customer/password/forgot', { email: other }, '203.0.113.51');
  assert.deepEqual(forgot.body, { ok: true });
  assert.equal(open.db.prepare('SELECT COUNT(*) c FROM customer_email_outbox').get().c, outboxBefore,
    'no message may be queued for an address outside the allowlist while the test path is the only way in');
  assert.equal(open.db.prepare('SELECT COUNT(*) c FROM customer_email_tokens').get().c, tokensBefore,
    'no token may be minted or superseded for an outside address');
  assert.equal(open.env.CUSTOMER_EMAIL_TEST_SINK.length, sinkBefore, 'the drain may deliver nothing new');
  open.db.close();
  db.close();
});

test('a password reset inside the test window only ever notifies the allowlisted recipient', async () => {
  const { env, db } = createEnv();
  await activateListedAccount(env);
  const forgot = await post(env, '/api/customer/password/forgot', { email: listed }, '203.0.113.52');
  assert.deepEqual(forgot.body, { ok: true });
  await drainCustomerEmailOutbox(env, { limit: 25 });
  const resetMessage = env.CUSTOMER_EMAIL_TEST_SINK.filter((entry) => entry.template === 'password_reset').pop();
  const resetToken = new URL(resetMessage.message.link).hash.replace('#token=', '');
  const reset = await post(env, '/api/customer/password/reset',
    { token: resetToken, password: 'a-replaced-customer-password' }, '203.0.113.53');
  assert.deepEqual(reset.body, { ok: true });
  await drainCustomerEmailOutbox(env, { limit: 25 });
  assert.deepEqual([...new Set(env.CUSTOMER_EMAIL_TEST_SINK.map((entry) => entry.message.to))], [listed],
    'verify, reset and password-changed notices all name the same single recipient');
  assert.deepEqual(env.CUSTOMER_EMAIL_TEST_SINK.map((entry) => entry.template).sort(),
    ['password_changed', 'password_reset', 'verify_email']);
  const audit = db.prepare('SELECT action FROM customer_audit_logs ORDER BY created_at').all().map((row) => row.action);
  assert.deepEqual(audit, ['customer.register', 'customer.verify_email', 'customer.password.forgot', 'customer.password.reset']);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM customer_audit_logs WHERE entity_id LIKE '%@%'").get().c, 0,
    'no audit row carries an address');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM customers WHERE status = ?').get('active').c, 1);
  db.close();
});
