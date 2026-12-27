import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/src/index.js';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import { PASSWORD_HASH_ALGORITHM, hashPassword, keyedHash, sha256, verifyPassword } from '../worker/src/security.js';
import {
  CUSTOMER_CSRF_COOKIE, CUSTOMER_PASSWORD_ALGORITHM, CUSTOMER_SESSION_COOKIE, CUSTOMER_TERMS_VERSION,
  customerLoginDelayMs, getCustomerSession, hashCustomerPassword, verifyCustomerPassword
} from '../worker/src/customer-auth.js';
import {
  consumeEmailToken, decryptEmailPayload, drainCustomerEmailOutbox, EMAIL_DRAIN_SETTING_KEY, EMAIL_OUTBOX_POLICY,
  EMAIL_OUTBOX_STATUSES, EMAIL_OUTBOX_TEMPLATES,
  emailTokenOwnerSql, hashEmailToken, issueEmailToken, outboxBackoffMs,
  processCustomerEmailOutbox, queueCustomerEmail, readEmailDrainSummary,
  renderEmailMessage, renderPasswordChangedMessage, summarizeCustomerEmailOutbox
} from '../worker/src/customer-email.js';
import { getEmailAdapter, listEmailAdapters, registerEmailAdapter } from '../worker/src/email/registry.js';
import { isEmailAdapter } from '../worker/src/email/contract.js';
import { stubEmailAdapter } from '../worker/src/email/stub.js';
import { customerEmailEnabled, customerRegistrationEnabled, customerSurfaceLive } from '../worker/src/customer-flags.js';
import { closeOps, openOps } from '../scripts/lib/ops-switches.mjs';

const root = 'https://zarbang.test';
const hashKey = 'customer-test-hash-key-0123456789abcdef';
const customerPepper = 'customer-test-only-pepper-0123456789abcdef';
const adminPassword = 'a-strong-admin-only-password';
const customerPassword = 'a-strong-customer-password';
const storeMigrationUrl = new URL('../worker/migrations/store/', import.meta.url);
const storeMigrationSql = await Promise.all((await readdir(storeMigrationUrl)).filter((name) => name.endsWith('.sql')).sort().map(async (name) => readFile(new URL(name, storeMigrationUrl), 'utf8')));

class SqliteD1 {
  constructor(db) { this.db = db; }
  prepare(sql) {
    const owner = this;
    return {
      sql,
      bindings: [],
      bind(...bindings) { this.bindings = bindings; return this; },
      async first() { return owner._exec(sql, this.bindings, 'first'); },
      async all() { return { results: owner._exec(sql, this.bindings, 'all') }; },
      async run() { return owner._exec(sql, this.bindings, 'run'); }
    };
  }
  _exec(sql, bindings, mode) {
    const statement = this.db.prepare(sql);
    if (mode === 'run') return { meta: { changes: Number(statement.run(...bindings).changes) } };
    const rows = statement.all(...bindings);
    return mode === 'first' ? (rows[0] || null) : rows;
  }
  // Runs the whole batch as one synchronous transaction so concurrent D1 callers serialise on it, matching how
  // Cloudflare executes a batch. Batches here only ever hold run-type statements, as in the production code.
  batch(statements) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const results = statements.map((statement) => this._exec(statement.sql, statement.bindings, 'run'));
      this.db.exec('COMMIT');
      return results;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch (_) { /* rollback is best effort */ }
      throw error;
    }
  }
}

// Registration may only record consent against a published, immutable terms_versions row (audit item 14), which is
// exactly what the owner has not done in production yet. The shared fixture therefore publishes one, so every
// lifecycle test exercises the flow rather than the gate. `terms: false` leaves the table empty and reproduces the
// real production state, where registration must refuse with 503.
const TEST_TERMS_VERSION = 'zarbang-terms-v2';
const TEST_TERMS_FA = 'متن آزمایشی قوانین زربانگ برای آزمون‌ها';
const TEST_TERMS_EN = 'Test terms text for the Zarbang registration suite.';

function seedPublishedTerms(db, version = TEST_TERMS_VERSION) {
  const now = Date.now();
  const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
  db.prepare('INSERT INTO terms_versions(version, fa_text, en_text, fa_sha256, en_sha256, published_at, created_at, restored_from)'
    + ' VALUES (?, ?, ?, ?, ?, ?, ?, NULL)')
    .run(version, TEST_TERMS_FA, TEST_TERMS_EN, sha(TEST_TERMS_FA), sha(TEST_TERMS_EN), now, now);
  return { version, publishedAt: now };
}

function createEnv({ environment = 'local', enabled = true, registration = true, email = true, terms = true } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const sql of storeMigrationSql) db.exec(sql);
  openOps(db, 'customer_accounts', 'customer_registration');
  const published = terms ? seedPublishedTerms(db) : null;
  const delays = [];
  const env = {
    DB: new SqliteD1(db),
    HASH_KEY: hashKey,
    CUSTOMER_PASSWORD_PEPPER: customerPepper,
    PUBLIC_ORIGIN: root,
    ENVIRONMENT: environment,
    CUSTOMER_LOGIN_WAIT: (ms) => { delays.push(ms); return Promise.resolve(); },
    CREDENTIAL_KEYS_JSON: JSON.stringify({ v1: randomBytes(32).toString('base64') }),
    ENCRYPTION_KEY_VERSION: 'v1',
    // Dedicated email ring, deliberately a different key than CREDENTIAL_KEYS_JSON above, to prove the two
    // security domains are isolated (Finding 6).
    EMAIL_KEYS_JSON: JSON.stringify({ v1: randomBytes(32).toString('base64') }),
    EMAIL_KEY_VERSION: 'v1',
    CUSTOMER_EMAIL_TEST_SINK: []
  };
  if (enabled) env.CUSTOMER_AUTH_ENABLED = 'true';
  if (enabled && registration) env.CUSTOMER_REGISTRATION_ENABLED = 'true';
  if (enabled && email) env.CUSTOMER_EMAIL_ENABLED = 'true';
  if (enabled) env.EMAIL_MODE = 'stub';
  return { env, db, raw: db, delays, published };
}

function setCookies(response) {
  const values = response.headers.getSetCookie ? response.headers.getSetCookie() : [response.headers.get('Set-Cookie')];
  return values.filter(Boolean).map((value) => value.split(';')[0]);
}

function cookieAttributes(response, name) {
  const values = response.headers.getSetCookie ? response.headers.getSetCookie() : [response.headers.get('Set-Cookie')];
  const line = values.filter(Boolean).find((value) => value.startsWith(name + '='));
  if (!line) throw new Error('missing cookie: ' + name);
  return line.slice(name.length + 1);
}

function cookieValue(response, name) {
  const match = setCookies(response).find((value) => value.startsWith(name + '='));
  return match || '';
}

function combineCookies(...values) { return values.filter(Boolean).join('; '); }

function customerRequest(path, { method = 'GET', body, origin = root, cookie, csrf, ip } = {}) {
  const headers = {};
  if (method !== 'GET') headers['Content-Type'] = 'application/json';
  if (origin) headers.Origin = origin;
  if (cookie) headers.Cookie = cookie;
  if (csrf) headers['X-CSRF-Token'] = csrf;
  if (ip) headers['CF-Connecting-IP'] = ip;
  return new Request(root + path, { method, headers, body: body == null ? undefined : JSON.stringify(body) });
}

async function issueCsrf(env, ip = '198.51.100.10') {
  const response = await worker.fetch(customerRequest('/api/customer/csrf', { ip }), env);
  assert.equal(response.status, 200);
  const body = await response.json();
  return {
    token: body.csrfToken,
    cookie: cookieValue(response, CUSTOMER_CSRF_COOKIE),
    attributes: cookieAttributes(response, CUSTOMER_CSRF_COOKIE)
  };
}

// Stage A of the approved data policy makes consent a required part of registration, so the shared helper
// always sends it. `extra` carries the optional handle and any deliberately invalid value a test probes.
async function register(env, email, password, ip = '198.51.100.10', extra = {}) {
  const csrf = await issueCsrf(env, ip);
  const response = await worker.fetch(customerRequest('/api/customer/register', {
    method: 'POST', body: { email, password, termsAccepted: true, ...extra }, ip, cookie: csrf.cookie, csrf: csrf.token
  }), env);
  return { csrf, response };
}

async function login(env, email, password, ip = '198.51.100.11') {
  const csrf = await issueCsrf(env, ip);
  const response = await worker.fetch(customerRequest('/api/customer/login', {
    method: 'POST', body: { email, password }, ip, cookie: csrf.cookie, csrf: csrf.token
  }), env);
  const result = { csrf, response };
  if (response.status === 200) {
    const body = await response.json();
    result.sessionCookie = cookieValue(response, '__Host-zarbang_customer_session');
    result.csrfCookie = cookieValue(response, '__Host-zarbang_customer_csrf');
    result.csrfToken = body.csrfToken;
  }
  return result;
}

function activate(db, email) {
  const now = Date.now();
  // The 0009 trigger forbids flipping a customer to 'active' while email_verified_at is NULL, so this direct
  // test shortcut activates through the verified path too (matching how a real verification leaves the row).
  const result = db.prepare("UPDATE customers SET status = 'active', email_verified_at = ?, updated_at = ? WHERE email_normalized = ?").run(now, now, email);
  assert.equal(Number(result.changes), 1);
}

function insertAdmin(db) {
  const now = Date.now();
  db.prepare('INSERT INTO admins(id, password_hash, totp_ciphertext, totp_key_version, created_at, updated_at) VALUES (1, ?, ?, ?, ?, ?)')
    .run('not-a-real-hash', 'not-real-ciphertext', 'v1', now, now);
}

async function withClock(start, run) {
  const original = Date.now;
  let now = start;
  Date.now = () => now;
  try { return await run(); } finally { Date.now = original; }
}

// The customer gates read flags and nothing else, so the matrix is the contract: every value other than the
// exact string 'true' is disabled, and an unflagged production behaves exactly like a local environment with the
// flags off. ENVIRONMENT is deliberately varied to prove it has no influence either way.
test('customer routes fail closed unless the flags are exactly true, in any environment', async () => {
  for (const environment of ['local', 'production']) {
    for (const value of [undefined, '', 'false', 'FALSE', 'True', '1', 'yes', 'true ', ' true', '0', 'null', true]) {
      const { env, db } = createEnv({ environment });
      env.CUSTOMER_AUTH_ENABLED = value;
      for (const [method, path] of [['GET', '/api/customer/csrf'], ['POST', '/api/customer/register'], ['GET', '/api/customer/me']]) {
        const response = await worker.fetch(customerRequest(path, { method, body: method === 'GET' ? undefined : {} }), env);
        assert.equal(response.status, 404, `${environment}:${JSON.stringify(value)}:${path}`);
      }
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 0);
      db.close();
    }
  }
});

// The other two flags are independent gates over their own routes, and each must fail closed on its own even
// while CUSTOMER_AUTH_ENABLED is genuinely on (so a partial activation can never half-open the surface).
test('each customer flag gates its own routes independently', async () => {
  // Registration off, auth on: csrf and login stay reachable, register is a 404.
  {
    const { env, db } = createEnv({ registration: false });
    assert.equal(env.CUSTOMER_AUTH_ENABLED, 'true');
    assert.equal(env.CUSTOMER_REGISTRATION_ENABLED, undefined);
    assert.equal((await worker.fetch(customerRequest('/api/customer/csrf'), env)).status, 200);
    assert.equal((await register(env, 'no-reg@example.test', customerPassword)).response.status, 404);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 0, 'a closed route must not create a customer');
    db.close();
  }
  // Email off: auth routes answer, but registration is refused too because an unverifiable account is unusable,
  // and every email-lifecycle route is a 404.
  {
    const { env, db } = createEnv({ email: false });
    assert.equal(env.CUSTOMER_EMAIL_ENABLED, undefined);
    assert.equal((await worker.fetch(customerRequest('/api/customer/csrf'), env)).status, 200);
    assert.equal((await register(env, 'no-email@example.test', customerPassword)).response.status, 404);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 0, 'registration must not run without email');
    for (const [path, body] of [['/api/customer/verify-email/request', { email: 'no-email@example.test' }],
      ['/api/customer/password/forgot', { email: 'no-email@example.test' }]]) {
      const csrf = await issueCsrf(env);
      const response = await worker.fetch(customerRequest(path, { method: 'POST', body, cookie: csrf.cookie, csrf: csrf.token }), env);
      assert.equal(response.status, 404, path + ' must be closed when email is disabled');
    }
    db.close();
  }
});

// Finding F1: the transport, key-ring structure, active key version, key material and origin preflight runs
// before registration's first write, so a misconfigured email subsystem can never burn the 24-hour signup quota
// or leave a pending account behind.
test('registration refuses a broken email configuration before writing anything or consuming quota', async () => {
  const breakers = [
    ['unregistered adapter', (env) => { env.EMAIL_MODE = 'smtp'; }],
    ['missing email key ring', (env) => { delete env.EMAIL_KEYS_JSON; }],
    ['missing email key version', (env) => { delete env.EMAIL_KEY_VERSION; }],
    ['malformed email key ring JSON', (env) => { env.EMAIL_KEYS_JSON = '{"v1":'; }],
    ['empty email key ring', (env) => { env.EMAIL_KEYS_JSON = '{}'; }],
    ['unknown active email key version', (env) => { env.EMAIL_KEY_VERSION = 'v2'; }],
    ['invalid active email key material', (env) => { env.EMAIL_KEYS_JSON = JSON.stringify({ v1: randomBytes(16).toString('base64') }); }],
    ['non-string email key material', (env) => { env.EMAIL_KEYS_JSON = JSON.stringify({ v1: 42 }); }],
    ['invalid retired email key material', (env) => {
      const ring = JSON.parse(env.EMAIL_KEYS_JSON);
      ring.v0 = 'not-base64';
      env.EMAIL_KEYS_JSON = JSON.stringify(ring);
    }],
    ['missing canonical origin', (env) => { delete env.CUSTOMER_EMAIL_ORIGIN; delete env.PUBLIC_ORIGIN; }],
    ['path-bearing origin', (env) => { env.CUSTOMER_EMAIL_ORIGIN = 'https://zarbang.test/account'; }],
    ['insecure non-loopback origin', (env) => { env.CUSTOMER_EMAIL_ORIGIN = 'http://insecure.example'; }]
  ];
  for (const [label, breakConfig] of breakers) {
    const { env, db } = createEnv();
    const good = {
      EMAIL_MODE: env.EMAIL_MODE,
      EMAIL_KEYS_JSON: env.EMAIL_KEYS_JSON,
      EMAIL_KEY_VERSION: env.EMAIL_KEY_VERSION,
      PUBLIC_ORIGIN: env.PUBLIC_ORIGIN
    };
    breakConfig(env);
    const blocked = await register(env, 'blocked@example.test', customerPassword, '198.51.100.40');
    assert.equal(blocked.response.status, 500, label + ' must fail closed');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 0, label + ': no customer row');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_email_tokens').get().count, 0, label + ': no token row');
    assert.equal(outboxRows(db).length, 0, label + ': no outbox row');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_rate_limits').get().count, 0, label + ': no quota consumed');

    // Repair the configuration and retry from the same address and IP: because nothing was reserved or written,
    // the attempt must succeed and deliver the verification message.
    Object.assign(env, good);
    delete env.CUSTOMER_EMAIL_ORIGIN;
    const retried = await register(env, 'blocked@example.test', customerPassword, '198.51.100.40');
    assert.equal(retried.response.status, 200, label + ': the retry after repair must succeed');
    assert.equal(outboxRows(db, 'verify_email').length, 1, label + ': the repaired retry queues its message');
    db.close();
  }
});

// The same preflight guards the two later token-minting routes. Without it a broken transport would supersede the
// customer's live link first and fail afterwards, leaving an unreachable account and no replacement message.
const emailBreakers = [
  ['unregistered adapter', (env) => { env.EMAIL_MODE = 'smtp'; }],
  ['missing email key ring', (env) => { delete env.EMAIL_KEYS_JSON; }],
  ['unknown active email key version', (env) => { env.EMAIL_KEY_VERSION = 'v2'; }],
  ['missing canonical origin', (env) => { delete env.CUSTOMER_EMAIL_ORIGIN; delete env.PUBLIC_ORIGIN; }],
  ['insecure non-loopback origin', (env) => { env.CUSTOMER_EMAIL_ORIGIN = 'http://insecure.example'; }]
];

function workingEmailConfig(env) {
  return {
    EMAIL_MODE: env.EMAIL_MODE,
    EMAIL_KEYS_JSON: env.EMAIL_KEYS_JSON,
    EMAIL_KEY_VERSION: env.EMAIL_KEY_VERSION,
    PUBLIC_ORIGIN: env.PUBLIC_ORIGIN,
    CUSTOMER_EMAIL_ORIGIN: env.CUSTOMER_EMAIL_ORIGIN
  };
}

// Object.assign cannot undo a key a breaker set, so a captured undefined must delete rather than leave the bad value.
function restoreEmailConfig(env, config) {
  for (const [key, value] of Object.entries(config)) {
    if (value === undefined) delete env[key]; else env[key] = value;
  }
}

test('resend refuses a broken email configuration without retiring the live link or consuming quota', async () => {
  for (const [label, breakConfig] of emailBreakers) {
    const { env, db } = createEnv();
    const email = 'resend-blocked@example.test';
    await register(env, email, customerPassword);
    const id = customerIdOf(db, email);
    const live = await verifyToken(env);
    const good = workingEmailConfig(env);
    const ratesBefore = db.prepare('SELECT COUNT(*) AS count FROM customer_rate_limits').get().count;

    breakConfig(env);
    assert.equal((await resendVerify(env, email)).status, 500, label + ' must fail closed');
    assert.equal(openEmailTokens(db, { customerId: id, purpose: 'verify_email' }).length, 1, label + ': the live token is untouched');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_email_tokens').get().count, 1, label + ': no replacement token minted');
    assert.equal(outboxRows(db, 'verify_email').length, 1, label + ': no replacement message queued');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_rate_limits').get().count, ratesBefore, label + ': the failed attempt consumes no quota');
    assert.equal(auditCount(db, 'customer.verify_email.request'), 0, label + ': the failed attempt is not audited as a request');

    restoreEmailConfig(env, good);
    assert.equal((await confirmVerify(env, live)).status, 200, label + ': the original link still activates the account');
    db.close();
  }
});

test('forgot refuses a broken email configuration without retiring the live recovery link', async () => {
  for (const [label, breakConfig] of emailBreakers) {
    const { env, db } = createEnv();
    const email = 'forgot-blocked@example.test';
    await activateViaEmail(env, email);
    const id = customerIdOf(db, email);
    const live = await resetTokenFor(env, email);
    const good = workingEmailConfig(env);

    breakConfig(env);
    assert.equal((await forgot(env, email)).status, 500, label + ' must fail closed');
    assert.equal(openEmailTokens(db, { customerId: id, purpose: 'password_reset' }).length, 1, label + ': the live token is untouched');
    assert.equal(outboxRows(db, 'password_reset').length, 1, label + ': no replacement message queued');
    assert.equal(auditCount(db, 'customer.password.forgot'), 1, label + ': the failed attempt adds no audit row');

    restoreEmailConfig(env, good);
    const next = 'a-new-strong-customer-password';
    assert.equal((await reset(env, live, next)).status, 200, label + ': the original link still resets the password');
    assert.equal(outboxRows(db, 'password_changed').length, 1, label + ': the repaired transport accepts the change notice');
    assert.equal((await login(env, email, next, '198.51.100.68')).response.status, 200, label + ': the customer signs in with it');
    db.close();
  }
});

// Finding F2: a mailed link must name the configured canonical origin that serves /account/, never the Host the
// API request happened to arrive on.
test('email links use the canonical configured origin, not the request Host', async () => {
  const { env, db } = createEnv();
  env.CUSTOMER_EMAIL_ORIGIN = 'https://mail.zarbang.test';
  const requestOrigin = 'https://worker.example';
  const csrfResponse = await worker.fetch(new Request(requestOrigin + '/api/customer/csrf', { headers: { Origin: requestOrigin } }), env);
  assert.equal(csrfResponse.status, 200);
  const csrf = await csrfResponse.json();
  const response = await worker.fetch(new Request(requestOrigin + '/api/customer/register', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Origin: requestOrigin,
      Cookie: cookieValue(csrfResponse, CUSTOMER_CSRF_COOKIE), 'X-CSRF-Token': csrf.csrfToken, 'CF-Connecting-IP': '198.51.100.30'
    },
    body: JSON.stringify({ email: 'origin-a@example.test', password: customerPassword, termsAccepted: true })
  }), env);
  assert.equal(response.status, 200);
  const first = await drain(env, 'verify_email');
  assert.ok(first.message.link.startsWith('https://mail.zarbang.test/account/verify#token='), first.message.link);
  assert.equal(first.message.link.includes('worker.example'), false, 'the request Host must never leak into a mailed link');

  // Locally, PUBLIC_ORIGIN is the documented fallback when CUSTOMER_EMAIL_ORIGIN is unset.
  delete env.CUSTOMER_EMAIL_ORIGIN;
  assert.equal((await register(env, 'origin-b@example.test', customerPassword, '198.51.100.31')).response.status, 200);
  const second = await drain(env, 'verify_email');
  assert.ok(second.message.link.startsWith(root + '/account/verify#token='), second.message.link);
  db.close();
});

// Finding F4: even a mistakenly configured EMAIL_MODE=stub cannot deliver in production.
test('the local stub adapter is refused outside local development', async () => {
  assert.throws(() => stubEmailAdapter.send({ ENVIRONMENT: 'production' }, {}, { template: 'verify_email' }), /local development/);
  assert.throws(() => stubEmailAdapter.send({}, {}, { template: 'verify_email' }), /local development/);
  const { env, db } = createEnv({ environment: 'production' });
  assert.equal((await register(env, 'prod-stub@example.test', customerPassword)).response.status, 500);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 0);
  assert.equal(env.CUSTOMER_EMAIL_TEST_SINK.length, 0);
  await assert.rejects(drainCustomerEmailOutbox(env), (error) => error.status === 500, 'a production drain must not resolve the stub');
  db.close();
});

// Production-capability is the point of this phase: identical flags must produce identical gate behaviour in both
// environments, because no gate reads ENVIRONMENT any more. The one deliberate environment-sensitive rule is the
// transport itself: the local stub is refused outside ENVIRONMENT=local, so the production iteration proves the
// surface gates and login path while asserting that a mistaken EMAIL_MODE=stub writes nothing. Activation in
// production remains a separate owner decision; this only proves the code path exists.
test('identical flags gate the same routes in local and production, and the local stub never opens production', async () => {
  {
    const { env, db } = createEnv({ environment: 'local' });
    assert.equal((await worker.fetch(customerRequest('/api/customer/csrf'), env)).status, 200, 'local');
    const email = 'flag-parity@example.test';
    const first = await register(env, email, customerPassword);
    assert.equal(first.response.status, 200, 'local registration is reachable with the flags set');
    assert.deepEqual(await first.response.json(), { ok: true, status: 'pending' });
    // Login must still be refused for a pending account: the flags enable the surface, not a shortcut past the
    // verification requirement.
    assert.equal((await login(env, email, customerPassword)).response.status, 401, 'local');
    activate(db, email);
    assert.equal((await login(env, email, customerPassword)).response.status, 200, 'local');
    db.close();
  }
  {
    const { env, db } = createEnv({ environment: 'production' });
    assert.equal((await worker.fetch(customerRequest('/api/customer/csrf'), env)).status, 200, 'the surface gate is flags-only');
    const blocked = await register(env, 'flag-parity-prod@example.test', customerPassword);
    assert.equal(blocked.response.status, 500, 'the stub must never open a production transport');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 0, 'a refused preflight writes no customer');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_email_tokens').get().count, 0);
    assert.equal(outboxRows(db).length, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_rate_limits').get().count, 0, 'a refused preflight consumes no quota');
    // Login gating is environment-independent: insert a verified row directly and prove it can sign in.
    const now = Date.now();
    db.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at, last_login_at, email_verified_at)
      VALUES (?, ?, ?, 'active', ?, ?, NULL, ?)`)
      .run('parity-prod', 'parity-prod@example.test', await hashCustomerPassword(env, customerPassword), now, now, now);
    assert.equal((await login(env, 'parity-prod@example.test', customerPassword)).response.status, 200, 'an active account signs in in production');
    db.close();
  }
});

test('getCustomerSession enforces its own enablement and secret gate for future callers', async () => {
  const { env, db } = createEnv();
  const probe = customerRequest('/api/customer/me', { cookie: '__Host-zarbang_customer_session=never-issued-token' });
  // Production is no longer a reason to refuse; only the flag and the secrets are. The first two cases keep the
  // 404/500 split, the third proves ENVIRONMENT is inert by returning the same null as the plain env below.
  await assert.rejects(getCustomerSession(probe, { ...env, CUSTOMER_AUTH_ENABLED: 'false' }), (error) => error.status === 404);
  assert.equal(await getCustomerSession(probe, { ...env, ENVIRONMENT: 'production' }), null);
  await assert.rejects(getCustomerSession(probe, { ...env, CUSTOMER_AUTH_ENABLED: undefined }), (error) => error.status === 404);
  await assert.rejects(getCustomerSession(probe, { ...env, CUSTOMER_PASSWORD_PEPPER: undefined }), (error) => error.status === 500);
  await assert.rejects(getCustomerSession(probe, { ...env, HASH_KEY: undefined }), (error) => error.status === 500);
  assert.equal(await getCustomerSession(probe, env), null);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_sessions').get().count, 0);
  db.close();
});

test('registration normalizes case-insensitive emails and leaves every new customer pending', async () => {
  const { env, db } = createEnv();
  const first = await register(env, ' Alice@Example.test ', customerPassword);
  assert.equal(first.response.status, 200);
  const firstBody = await first.response.json();
  assert.deepEqual(firstBody, { ok: true, status: 'pending' });

  const second = await register(env, 'ALICE@example.test', 'a-different-strong-pass', '198.51.100.99');
  assert.equal(second.response.status, 200);
  assert.deepEqual(await second.response.json(), firstBody);

  const rows = db.prepare('SELECT email_normalized, password_hash, status FROM customers').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].email_normalized, 'alice@example.test');
  assert.match(rows[0].password_hash, new RegExp('^' + CUSTOMER_PASSWORD_ALGORITHM.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\$100000\\$'));
  assert.equal(rows[0].status, 'pending');
  db.close();
});

test('customer password hashing is salted, peppered, and isolated from admin hashes', async () => {
  const env = createEnv().env;
  const customerFirst = await hashCustomerPassword(env, customerPassword);
  const customerSecond = await hashCustomerPassword(env, customerPassword);
  assert.notEqual(customerFirst, customerSecond);
  assert.match(customerFirst, new RegExp('^' + CUSTOMER_PASSWORD_ALGORITHM.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\$100000\\$'));
  assert.equal(await verifyCustomerPassword(env, customerPassword, customerFirst), true);
  assert.equal(await verifyCustomerPassword(env, customerPassword + 'x', customerFirst), false);

  const adminHash = await hashPassword(env, adminPassword);
  assert.match(adminHash, new RegExp('^' + PASSWORD_HASH_ALGORITHM.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\$100000\\$'));
  assert.notEqual(adminHash, customerFirst);
  assert.equal(await verifyPassword(env, customerPassword, customerFirst), false, 'admin verifier must reject a customer hash');
  assert.equal(await verifyCustomerPassword(env, adminPassword, adminHash), false, 'customer verifier must reject an admin hash');

  await assert.rejects(hashCustomerPassword({ ...env, CUSTOMER_PASSWORD_PEPPER: 'too-short' }, customerPassword), /Customer authentication is unavailable/);
  await assert.rejects(verifyCustomerPassword({ ...env, CUSTOMER_PASSWORD_PEPPER: undefined }, customerPassword, customerFirst), /Customer authentication is unavailable/);
});

test('pending, suspended, invalid, expired, idle, and revoked sessions cannot authenticate', async () => {
  const { env, db } = createEnv();
  const email = 'pending@example.test';
  await register(env, email, customerPassword);

  const pendingLogin = await login(env, email, customerPassword);
  assert.equal(pendingLogin.response.status, 401);
  assert.deepEqual(await pendingLogin.response.json(), { error: 'Invalid email or password' });

  activate(db, email);
  const session = await login(env, email, customerPassword);
  assert.equal(session.response.status, 200);
  const me = await worker.fetch(customerRequest('/api/customer/me', { cookie: session.sessionCookie }), env);
  assert.equal(me.status, 200);
  const profile = await me.json();
  assert.equal(profile.email, email);
  assert.equal(profile.status, 'active');

  assert.match(cookieAttributes(session.response, CUSTOMER_SESSION_COOKIE), /^[^;]+; Path=\/; Max-Age=2592000; Secure; SameSite=Strict; HttpOnly$/);
  assert.match(cookieAttributes(session.response, CUSTOMER_CSRF_COOKIE), /^[^;]+; Path=\/; Max-Age=600; Secure; SameSite=Strict; HttpOnly$/);
  const touched = db.prepare('SELECT updated_at, last_login_at FROM customers WHERE email_normalized = ?').get(email);
  assert.equal(touched.updated_at, touched.last_login_at, 'login must refresh updated_at');

  db.prepare('UPDATE customers SET status = ? WHERE email_normalized = ?').run('suspended', email);
  const suspended = await worker.fetch(customerRequest('/api/customer/me', { cookie: session.sessionCookie }), env);
  assert.equal(suspended.status, 401);
  assert.equal(db.prepare('SELECT revoked_at FROM customer_sessions').get().revoked_at != null, true);

  db.prepare('UPDATE customers SET status = ? WHERE email_normalized = ?').run('active', email);
  const activated = await login(env, email, customerPassword);
  db.prepare('UPDATE customer_sessions SET absolute_expires_at = ? WHERE customer_id = (SELECT id FROM customers WHERE email_normalized = ?)')
    .run(Date.now() - 1, email);
  const expired = await worker.fetch(customerRequest('/api/customer/me', { cookie: activated.sessionCookie }), env);
  assert.equal(expired.status, 401);

  const idle = await login(env, email, customerPassword);
  db.prepare('UPDATE customer_sessions SET last_seen_at = ? WHERE customer_id = (SELECT id FROM customers WHERE email_normalized = ?)')
    .run(Date.now() - 8 * 24 * 60 * 60 * 1000, email);
  assert.equal((await worker.fetch(customerRequest('/api/customer/me', { cookie: idle.sessionCookie }), env)).status, 401);

  const revoked = await login(env, email, customerPassword);
  db.prepare('UPDATE customer_sessions SET revoked_at = ? WHERE customer_id = (SELECT id FROM customers WHERE email_normalized = ?)')
    .run(Date.now(), email);
  assert.equal((await worker.fetch(customerRequest('/api/customer/me', { cookie: revoked.sessionCookie }), env)).status, 401);
  assert.equal((await worker.fetch(customerRequest('/api/customer/me', { cookie: '__Host-zarbang_customer_session=unknown-session-token' }), env)).status, 401);
  db.close();
});

test('customer logout and logout-all revoke the matching local sessions', async () => {
  const { env, db } = createEnv();
  const email = 'logout@example.test';
  await register(env, email, customerPassword);
  activate(db, email);
  const first = await login(env, email, customerPassword, '198.51.100.21');
  const second = await login(env, email, customerPassword, '198.51.100.22');

  const listed = await worker.fetch(customerRequest('/api/customer/sessions', { cookie: combineCookies(first.sessionCookie, first.csrfCookie) }), env);
  assert.equal(listed.status, 200);
  assert.equal((await listed.json()).sessions.length, 2);

  const logout = await worker.fetch(customerRequest('/api/customer/logout', {
    method: 'POST', cookie: combineCookies(first.sessionCookie, first.csrfCookie), csrf: first.csrfToken
  }), env);
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('Set-Cookie'), /__Host-zarbang_customer_session=; Path=\/; Max-Age=0/);
  assert.equal((await worker.fetch(customerRequest('/api/customer/me', { cookie: first.sessionCookie }), env)).status, 401);
  assert.equal((await worker.fetch(customerRequest('/api/customer/me', { cookie: second.sessionCookie }), env)).status, 200);

  const logoutAll = await worker.fetch(customerRequest('/api/customer/sessions/logout-all', {
    method: 'POST', cookie: combineCookies(second.sessionCookie, second.csrfCookie), csrf: second.csrfToken
  }), env);
  assert.equal(logoutAll.status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_sessions WHERE revoked_at IS NULL').get().count, 0);
  db.close();
});

test('customer state changes require exact Origin and customer-scoped CSRF', async () => {
  const { env, db } = createEnv();
  const email = 'csrf@example.test';
  const body = { email, password: customerPassword, termsAccepted: true };
  const csrf = await issueCsrf(env);
  assert.match(csrf.attributes, /^[^;]+; Path=\/; Max-Age=600; Secure; SameSite=Strict; HttpOnly$/);

  const noOrigin = await worker.fetch(customerRequest('/api/customer/register', { method: 'POST', origin: '', body, cookie: csrf.cookie, csrf: csrf.token }), env);
  assert.equal(noOrigin.status, 403);
  const wrongOrigin = await worker.fetch(customerRequest('/api/customer/register', { method: 'POST', origin: 'https://evil.example', body, cookie: csrf.cookie, csrf: csrf.token }), env);
  assert.equal(wrongOrigin.status, 403);

  const noCsrf = await worker.fetch(customerRequest('/api/customer/register', { method: 'POST', body, cookie: csrf.cookie }), env);
  assert.equal(noCsrf.status, 403);
  const missingCookie = await worker.fetch(customerRequest('/api/customer/register', { method: 'POST', body, csrf: csrf.token }), env);
  assert.equal(missingCookie.status, 403);
  const mismatched = await worker.fetch(customerRequest('/api/customer/register', { method: 'POST', body, cookie: csrf.cookie, csrf: csrf.token + 'tampered' }), env);
  assert.equal(mismatched.status, 403);
  const forged = await worker.fetch(customerRequest('/api/customer/register', { method: 'POST', body, cookie: 'name=value', csrf: 'name=value' }), env);
  assert.equal(forged.status, 403);

  const adminCsrf = await worker.fetch(new Request(root + '/api/auth/csrf', { headers: { Origin: root } }), env);
  assert.equal(adminCsrf.status, 200);
  const adminToken = (await adminCsrf.json()).csrfToken;
  const adminCookie = cookieValue(adminCsrf, '__Host-zarbang_csrf');
  assert.match(cookieAttributes(adminCsrf, '__Host-zarbang_csrf'), /^[^;]+; Path=\/; Max-Age=600; Secure; SameSite=Strict$/, 'admin CSRF cookie behavior must stay unchanged');
  const crossSurface = await worker.fetch(customerRequest('/api/customer/register', { method: 'POST', body, cookie: adminCookie, csrf: adminToken }), env);
  assert.equal(crossSurface.status, 403);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 0);
  db.close();
});

test('customer and admin sessions never authenticate each other', async () => {
  const { env, db } = createEnv();
  const email = 'isolated@example.test';
  await register(env, email, customerPassword);
  activate(db, email);
  const customer = await login(env, email, customerPassword);

  const customerCookieOnAdmin = await worker.fetch(customerRequest('/api/admin/summary', { cookie: combineCookies(customer.sessionCookie, customer.csrfCookie) }), env);
  assert.equal(customerCookieOnAdmin.status, 401);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM sessions').get().count, 0);

  insertAdmin(db);
  const adminSessionToken = 'mock-admin-session-token';
  const adminCsrfToken = 'mock-admin-csrf-token';
  const now = Date.now();
  db.prepare('INSERT INTO sessions(id, token_hash, csrf_hash, created_at, last_seen_at, absolute_expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
    .run('admin-isolation', await sha256(adminSessionToken), await sha256(adminCsrfToken), now, now, now + 60_000);
  const adminCookieOnCustomer = await worker.fetch(customerRequest('/api/customer/me', {
    cookie: `__Host-zarbang_session=${adminSessionToken}; __Host-zarbang_csrf=${adminCsrfToken}`
  }), env);
  assert.equal(adminCookieOnCustomer.status, 401);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_sessions').get().count, 1);
  db.close();
});

test('registration and login rate limit repeated failures without storing raw identity', async () => {
  await withClock(1_800_000_000_000, async () => {
    const { env, db } = createEnv();
    const email = 'throttled@example.test';
    await register(env, email, customerPassword);
    activate(db, email);

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const response = (await login(env, email, 'wrong-password-attempt', '198.51.100.31')).response;
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { error: 'Invalid email or password' });
    }
    const lockedLogin = (await login(env, email, customerPassword, '198.51.100.31')).response;
    assert.equal(lockedLogin.status, 429);

    db.prepare('DELETE FROM customer_rate_limits').run();
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const response = (await register(env, 'throttled@example.test', 'another-strong-password', '198.51.100.32')).response;
      assert.equal(response.status, 200);
    }
    const lockedRegister = (await register(env, 'other@example.test', customerPassword, '198.51.100.32')).response;
    assert.equal(lockedRegister.status, 429);

    const rateRows = db.prepare('SELECT key_hash FROM customer_rate_limits').all();
    assert.ok(rateRows.length > 0);
    for (const row of rateRows) assert.match(row.key_hash, /^[a-f0-9]{64}$/);
    assert.equal(JSON.stringify(rateRows).includes(email), false);
    assert.equal(JSON.stringify(rateRows).includes('198.51.100.31'), false);
    db.close();
  });
});

test('authentication errors are generic and audit records do not contain customer contact data', async () => {
  const { env, db } = createEnv();
  const email = 'private@example.test';
  await register(env, email, customerPassword);
  activate(db, email);
  const unknown = (await login(env, 'absent@example.test', customerPassword)).response;
  const wrong = (await login(env, email, 'wrong-password-value')).response;
  assert.equal(unknown.status, wrong.status);
  assert.deepEqual(await unknown.json(), await wrong.json());

  const registerUnknown = (await register(env, 'new@example.test', customerPassword)).response;
  const registerDuplicate = (await register(env, email, customerPassword, '198.51.100.41')).response;
  assert.equal(registerUnknown.status, registerDuplicate.status);
  assert.deepEqual(await registerUnknown.json(), await registerDuplicate.json());

  const session = await login(env, email, customerPassword, '198.51.100.45');
  assert.equal(session.response.status, 200);
  assert.equal((await worker.fetch(customerRequest('/api/customer/logout', {
    method: 'POST', cookie: combineCookies(session.sessionCookie, session.csrfCookie), csrf: session.csrfToken
  }), env)).status, 200);

  const other = await login(env, email, customerPassword, '198.51.100.46');
  assert.equal(other.response.status, 200);
  assert.equal((await worker.fetch(customerRequest('/api/customer/sessions/logout-all', {
    method: 'POST', cookie: combineCookies(other.sessionCookie, other.csrfCookie), csrf: other.csrfToken
  }), env)).status, 200);

  const audits = db.prepare('SELECT action, entity_type, entity_id FROM customer_audit_logs').all();
  assert.deepEqual([...new Set(audits.map((row) => row.action))].sort(), [
    'customer.login', 'customer.login.failed', 'customer.logout', 'customer.register',
    'customer.register.duplicate', 'customer.session.logout_all'
  ]);
  assert.equal(JSON.stringify(audits).includes(email), false);
  assert.equal(JSON.stringify(audits).includes('example.test'), false);
  db.close();
});

test('successful registrations are capped per source address', async () => {
  const { env, db } = createEnv();
  const ip = '198.51.100.51';
  for (let index = 1; index <= 5; index += 1) {
    const response = (await register(env, `signup-${index}@example.test`, customerPassword, ip)).response;
    assert.equal(response.status, 200, `signup ${index}`);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 5);

  const sixth = (await register(env, 'signup-6@example.test', customerPassword, ip)).response;
  assert.equal(sixth.status, 429);
  assert.deepEqual(await sixth.json(), { error: 'Too many attempts. Try again later.' });
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 5, 'the quota must stop the insert, not only the response');
  assert.equal((await register(env, 'signup-6@example.test', customerPassword, '198.51.100.52')).response.status, 200);

  for (const row of db.prepare('SELECT key_hash FROM customer_rate_limits').all()) {
    assert.match(row.key_hash, /^[a-f0-9]{64}$/);
    assert.equal(JSON.stringify(row).includes(ip), false);
  }
  db.close();
});

test('login throttling follows the account across addresses, delays before locking, and never confirms one', async () => {
  const { env, db, delays } = createEnv();
  const email = 'steved@example.test';
  await register(env, email, customerPassword, '198.51.100.5');
  activate(db, email);
  const statuses = [];
  for (let attempt = 1; attempt <= 24; attempt += 1) {
    statuses.push((await login(env, email, 'wrong-password-value', `198.51.100.${100 + attempt}`)).response.status);
  }
  assert.deepEqual([...new Set(statuses)], [401], 'the raised threshold keeps early attempts a generic rejection');
  assert.equal(delays.length, 24, 'every failed attempt applies one bounded delay');
  assert.equal(Math.max(...delays), 2000, 'the delay saturates at the maximum, never higher');
  assert.ok(delays.every((value) => value >= 250 && value <= 2000));
  assert.equal((await login(env, email, 'wrong-password-value', '198.51.100.125')).response.status, 429, 'the 25th failure engages the short account lock');
  assert.equal((await login(env, email, customerPassword, '198.51.100.126')).response.status, 429, 'even the correct password is refused once locked');

  const otherEmail = 'unaffected@example.test';
  await register(env, otherEmail, customerPassword, '198.51.100.130');
  activate(db, otherEmail);
  assert.equal((await login(env, otherEmail, customerPassword, '198.51.100.131')).response.status, 200, 'a different account is untouched by a locked one');

  const unknownStatuses = [];
  for (let attempt = 1; attempt <= 24; attempt += 1) {
    unknownStatuses.push((await login(env, 'nobody-here@example.test', 'wrong-password-value', `198.51.100.${140 + attempt}`)).response.status);
  }
  assert.deepEqual([...new Set(unknownStatuses)], [401], 'unknown addresses look identical to known ones');
  assert.equal((await login(env, 'nobody-here@example.test', 'wrong-password-value', '198.51.100.165')).response.status, 429, 'and they lock on the same 25th attempt');

  const rows = db.prepare('SELECT key_hash FROM customer_rate_limits').all();
  assert.ok(rows.length > 0);
  assert.equal(JSON.stringify(rows).includes('example.test'), false);
  assert.equal(JSON.stringify(rows).includes('198.51.100.101'), false);
  db.close();
});

test('customer activity prunes stale sessions and rate rows while audit logs are preserved', async () => {
  await withClock(1_800_000_000_000, async () => {
    const { env, db } = createEnv();
    const email = 'prune@example.test';
    await register(env, email, customerPassword);
    activate(db, email);
    const customerId = db.prepare('SELECT id FROM customers WHERE email_normalized = ?').get(email).id;
    const now = 1_800_000_000_000;
    const day = 24 * 60 * 60 * 1000;
    db.prepare('INSERT INTO customer_sessions(id, customer_id, token_hash, created_at, last_seen_at, absolute_expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('stale-revoked', customerId, 'stale-token-hash', now - 40 * day, now - 40 * day, now - 10 * day, now - 10 * day);
    db.prepare('INSERT INTO customer_sessions(id, customer_id, token_hash, created_at, last_seen_at, absolute_expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('recent-revoked', customerId, 'recent-token-hash', now - 2 * day, now - day, now + day, now - 60 * 60 * 1000);
    db.prepare('INSERT INTO customer_rate_limits(key_hash, failures, window_started_at, locked_until, expires_at) VALUES (?, ?, ?, NULL, ?)')
      .run('e'.repeat(64), 3, now - 2 * day, now - 60 * 1000);
    const auditCount = db.prepare('SELECT COUNT(*) AS count FROM customer_audit_logs').get().count;

    assert.equal((await login(env, email, customerPassword, '198.51.100.101')).response.status, 200);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM customer_sessions WHERE id = 'stale-revoked'").get().count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM customer_sessions WHERE id = 'recent-revoked'").get().count, 1, 'recent revocations stay for support review');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_rate_limits WHERE key_hash = ?').get('e'.repeat(64)).count, 0);
    assert.ok(db.prepare('SELECT COUNT(*) AS count FROM customer_audit_logs').get().count > auditCount, 'audit logs must never be pruned automatically');
    db.close();
  });
});

test('customerLoginDelayMs doubles per attempt and saturates at two seconds', () => {
  assert.equal(customerLoginDelayMs(0), 0);
  assert.equal(customerLoginDelayMs(1), 250);
  assert.equal(customerLoginDelayMs(2), 500);
  assert.equal(customerLoginDelayMs(3), 1000);
  assert.equal(customerLoginDelayMs(4), 2000);
  assert.equal(customerLoginDelayMs(25), 2000);
  assert.equal(customerLoginDelayMs(1000), 2000);
});

test('concurrent registrations cannot exceed the five-per-address daily sign-up quota', async () => {
  const { env, db } = createEnv();
  const ip = '198.51.100.160';
  const results = await Promise.all(Array.from({ length: 20 }, (_, index) =>
    register(env, `burst-${index}@example.test`, customerPassword, ip).then(({ response }) => response.status)
  ));
  assert.equal(results.filter((status) => status === 200).length, 5, 'exactly five reservations win under twenty-way concurrency');
  assert.equal(results.filter((status) => status === 429).length, 15);
  assert.equal(new Set(results).size, 2, 'only the success and generic rate-limit responses are returned');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 5, 'never more than five accounts are created');
  db.close();
});

test('the account lock is short, releases for the real user, and stays capped at one hour', async () => {
  const original = Date.now;
  let clock = 1_800_000_000_000;
  Date.now = () => clock;
  try {
    const { env, db, raw } = createEnv();
    const email = 'escalate@example.test';
    await register(env, email, customerPassword, '198.51.100.201');
    activate(db, email);
    const lockAhead = () => Math.max(0, ...raw.prepare('SELECT locked_until FROM customer_rate_limits WHERE locked_until IS NOT NULL').all().map((r) => r.locked_until - clock), 0);

    for (let attempt = 1; attempt <= 24; attempt += 1) await login(env, email, 'wrong-password-value', `198.51.100.${210 + attempt}`);
    assert.equal((await login(env, email, 'wrong-password-value', '198.51.100.235')).response.status, 429);
    assert.ok(lockAhead() <= 15 * 60 * 1000 + 1000, 'the initial lock is about fifteen minutes');
    assert.equal((await login(env, email, customerPassword, '198.51.100.236')).response.status, 429, 'a wrong-password burst blocks the right password while locked');

    clock += 16 * 60 * 1000;
    assert.equal((await login(env, email, customerPassword, '198.51.100.237')).response.status, 200, 'the lock is short, so the real customer gets back in');

    for (let attempt = 1; attempt <= 25; attempt += 1) await login(env, email, 'wrong-password-value', `198.51.100.${240 + attempt}`);
    assert.ok(lockAhead() <= 60 * 60 * 1000 + 1000, 'a repeated burst never escalates the lock past one hour');
  } finally {
    Date.now = original;
  }
});

test('failed-login delays are identical for existing and absent emails', async () => {
  const { env, db } = createEnv();
  const email = 'known-delay@example.test';
  await register(env, email, customerPassword, '198.51.100.20');
  activate(db, email);
  const known = [];
  env.CUSTOMER_LOGIN_WAIT = (ms) => { known.push(ms); return Promise.resolve(); };
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    assert.equal((await login(env, email, 'wrong-password-value', `198.51.100.${30 + attempt}`)).response.status, 401);
  }
  const absent = [];
  env.CUSTOMER_LOGIN_WAIT = (ms) => { absent.push(ms); return Promise.resolve(); };
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    assert.equal((await login(env, 'absent-delay@example.test', 'wrong-password-value', `198.51.100.${40 + attempt}`)).response.status, 401);
  }
  assert.deepEqual(known, [250, 500, 1000, 2000, 2000, 2000]);
  assert.deepEqual(known, absent, 'the delay schedule must not distinguish the two emails');
  db.close();
});

test('customer session cleanup uses the expires index instead of a full scan', () => {
  const { raw, db } = createEnv();
  const plan = (sql) => raw.prepare('EXPLAIN QUERY PLAN ' + sql).all().map((row) => row.detail).join(' ');
  const revoked = plan('SELECT id FROM customer_sessions WHERE revoked_at IS NOT NULL AND revoked_at < 1 LIMIT 200');
  const expired = plan('SELECT id FROM customer_sessions WHERE revoked_at IS NULL AND absolute_expires_at <= 1 LIMIT 200');
  assert.match(revoked, /USING INDEX idx_customer_sessions_expires/i);
  assert.match(expired, /USING INDEX idx_customer_sessions_expires/i);
  assert.doesNotMatch(revoked, /SCAN customer_sessions/i);
  assert.doesNotMatch(expired, /SCAN customer_sessions/i);
  const combined = plan('SELECT id FROM customer_sessions WHERE (revoked_at IS NOT NULL AND revoked_at < 1) OR absolute_expires_at <= 1 LIMIT 200');
  assert.match(combined, /SCAN customer_sessions/i, 'the pre-split predicate is what forced the full scan');
  db.close();
});

test('a failed login prunes expired rate rows without touching sessions or accounts', async () => {
  await withClock(1_800_000_000_000, async () => {
    const { env, db } = createEnv();
    const email = 'prunefail@example.test';
    await register(env, email, customerPassword);
    activate(db, email);
    const now = 1_800_000_000_000;
    const day = 24 * 60 * 60 * 1000;
    const customerId = db.prepare('SELECT id FROM customers WHERE email_normalized = ?').get(email).id;
    db.prepare('INSERT INTO customer_rate_limits(key_hash, failures, window_started_at, locked_until, expires_at) VALUES (?, ?, ?, NULL, ?)')
      .run('f'.repeat(64), 1, now - 2 * day, now - 1000);
    db.prepare('INSERT INTO customer_sessions(id, customer_id, token_hash, created_at, last_seen_at, absolute_expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
      .run('keep-session', customerId, 'keep-hash', now, now, now + day);
    assert.equal((await login(env, email, 'wrong-password-value', '198.51.100.170')).response.status, 401);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_rate_limits WHERE key_hash = ?').get('f'.repeat(64)).count, 0, 'expired rate rows are pruned on the failure path');
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM customer_sessions WHERE id = 'keep-session'").get().count, 1, 'a failed login never prunes sessions');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 1, 'accounts are never pruned');
    db.close();
  });
});

// --- Task 2: email verification, account activation, password recovery, outbox + stub ---------------------
// These tests exercise the local-only customer email lifecycle against the real in-memory SQLite/D1-compatible
// harness (SqliteD1 over node:sqlite), including the atomic single-use token claim and the guarded outbox lease.
// No real Cloudflare D1 was contacted by any test here; every assertion below is local-SQLite evidence only.

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

function tokenFromLink(link) {
  const match = /[#&]token=([A-Za-z0-9_-]{20,})/.exec(link || '');
  if (!match) throw new Error('no token found in link: ' + link);
  return match[1];
}

function customerIdOf(db, email) {
  const row = db.prepare('SELECT id FROM customers WHERE email_normalized = ?').get(email.toLowerCase());
  if (!row) throw new Error('no customer: ' + email);
  return row.id;
}

function openEmailTokens(db, { customerId, purpose }) {
  return db.prepare(`SELECT id, consumed_at, consumed_by, token_hash FROM customer_email_tokens
    WHERE consumed_at IS NULL${customerId ? ' AND customer_id = ?' : ''}${purpose ? ' AND purpose = ?' : ''}`)
    .all(...[customerId, purpose].filter(Boolean));
}

function outboxRows(db, template) {
  return template
    ? db.prepare('SELECT * FROM customer_email_outbox WHERE template = ? ORDER BY created_at, rowid').all(template)
    : db.prepare('SELECT * FROM customer_email_outbox ORDER BY created_at, rowid').all();
}

function auditCount(db, action) {
  return db.prepare('SELECT COUNT(*) AS count FROM customer_audit_logs WHERE action = ?').get(action).count;
}

// Runs the local outbox worker once and returns the most recently delivered message of a template, so tests can
// read the emailed link (and its fragment token) exactly as a recipient would.
async function drain(env, template) {
  await processCustomerEmailOutbox(env);
  const delivered = env.CUSTOMER_EMAIL_TEST_SINK.filter((entry) => !template || entry.template === template);
  if (!delivered.length) throw new Error('no delivered ' + (template || 'email') + ' message in the sink');
  return delivered[delivered.length - 1];
}

async function verifyToken(env) {
  return tokenFromLink((await drain(env, 'verify_email')).message.link);
}

async function confirmVerify(env, token, ip = '198.51.100.60') {
  const csrf = await issueCsrf(env, ip);
  return worker.fetch(customerRequest('/api/customer/verify-email/confirm', { method: 'POST', body: { token }, ip, cookie: csrf.cookie, csrf: csrf.token }), env);
}

async function resendVerify(env, email, ip = '198.51.100.61') {
  const csrf = await issueCsrf(env, ip);
  return worker.fetch(customerRequest('/api/customer/verify-email/request', { method: 'POST', body: { email }, ip, cookie: csrf.cookie, csrf: csrf.token }), env);
}

async function forgot(env, email, ip = '198.51.100.62') {
  const csrf = await issueCsrf(env, ip);
  return worker.fetch(customerRequest('/api/customer/password/forgot', { method: 'POST', body: { email }, ip, cookie: csrf.cookie, csrf: csrf.token }), env);
}

async function reset(env, token, password, ip = '198.51.100.63') {
  const csrf = await issueCsrf(env, ip);
  return worker.fetch(customerRequest('/api/customer/password/reset', { method: 'POST', body: { token, password }, ip, cookie: csrf.cookie, csrf: csrf.token }), env);
}

// Registers, drains the verification email, and confirms it, leaving the account active through the real path.
async function activateViaEmail(env, email, password = customerPassword, ip = '198.51.100.64') {
  const registered = await register(env, email, password, ip);
  assert.equal(registered.response.status, 200);
  const token = await verifyToken(env);
  const confirmed = await confirmVerify(env, token, ip);
  assert.equal(confirmed.status, 200, 'verification confirm must succeed for a fresh pending token');
  return token;
}

async function resetTokenFor(env, email, ip = '198.51.100.65') {
  assert.equal((await forgot(env, email, ip)).status, 200);
  return tokenFromLink((await drain(env, 'password_reset')).message.link);
}

test('registration stores only a token hash and an encrypted outbox message, never the raw token or address', async () => {
  const { env, db } = createEnv();
  const email = 'at-rest@example.test';
  await register(env, email, customerPassword);

  const tokens = db.prepare("SELECT * FROM customer_email_tokens WHERE purpose = 'verify_email'").all();
  assert.equal(tokens.length, 1);
  const verify = tokens[0];
  assert.equal(verify.consumed_at, null);
  assert.equal(verify.token_hash.length, 64, 'only a SHA-256 hex hash is stored');

  const rows = outboxRows(db, 'verify_email');
  assert.equal(rows.length, 1, 'a fresh registration queues exactly one verification message');
  assert.equal(rows[0].status, 'pending');
  assert.ok(rows[0].encrypted_payload.length > 0);
  assert.notEqual(rows[0].encryption_key_version, '');

  const message = await decryptEmailPayload(env, rows[0]);
  const rawToken = tokenFromLink(message.link);
  assert.equal(await sha256(rawToken), verify.token_hash, 'the linked token hashes to the stored token hash');
  const allBlobs = JSON.stringify(db.prepare('SELECT * FROM customer_email_tokens').all()) + JSON.stringify(outboxRows(db));
  assert.equal(allBlobs.includes(rawToken), false, 'raw token must never be persisted');
  assert.equal(allBlobs.includes(message.to), false, 'recipient must never be persisted in plaintext');
  assert.equal(allBlobs.includes(email), false, 'address must never appear in plaintext in token or outbox tables');
  db.close();
});

test('a valid verification token activates its own account and stamps email_verified_at', async () => {
  const { env, db } = createEnv();
  const email = 'confirm-ok@example.test';
  await register(env, email, customerPassword);
  const id = customerIdOf(db, email);
  assert.equal(db.prepare('SELECT status FROM customers WHERE id = ?').get(id).status, 'pending');

  const response = await confirmVerify(env, await verifyToken(env));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, status: 'active' });

  const customer = db.prepare('SELECT status, email_verified_at FROM customers WHERE id = ?').get(id);
  assert.equal(customer.status, 'active');
  assert.notEqual(customer.email_verified_at, null, 'email_verified_at is stamped on activation');
  assert.equal(auditCount(db, 'customer.verify_email'), 1);
  db.close();
});

test('a pending customer cannot authenticate until its token is confirmed', async () => {
  const { env, db } = createEnv();
  const email = 'gate@example.test';
  await register(env, email, customerPassword);
  assert.equal((await login(env, email, customerPassword, '198.51.100.70')).response.status, 401);
  await confirmVerify(env, await verifyToken(env));
  assert.equal((await login(env, email, customerPassword, '198.51.100.71')).response.status, 200);
  db.close();
});

test('expired and malformed verification tokens fail safely without consuming', async () => {
  const { env, db } = createEnv();
  const email = 'expired-token@example.test';
  await register(env, email, customerPassword);
  const id = customerIdOf(db, email);
  const token = await verifyToken(env);
  db.prepare('UPDATE customer_email_tokens SET expires_at = ?').run(Date.now() - MINUTE);

  assert.equal((await confirmVerify(env, token)).status, 400);
  assert.equal(db.prepare('SELECT status FROM customers WHERE id = ?').get(id).status, 'pending', 'an expired token never activates');
  assert.equal(db.prepare('SELECT consumed_at FROM customer_email_tokens').get().consumed_at, null, 'an expired claim fails without consuming the token');
  assert.equal(openEmailTokens(db, { customerId: id, purpose: 'verify_email' }).length, 1, 'the expired row is left unconsumed');

  for (const bad of [undefined, '', 'short', 'x'.repeat(200), 'has spaces inside', 'bad!chars!here']) {
    const response = await confirmVerify(env, bad);
    assert.ok(response.status === 400 || response.status === 415 || response.status === 400, 'malformed tokens are refused');
  }
  db.close();
});

test('a verification token cannot be redeemed twice', async () => {
  const { env, db } = createEnv();
  const email = 'single-use@example.test';
  await register(env, email, customerPassword);
  const id = customerIdOf(db, email);
  const token = await verifyToken(env);

  assert.equal((await confirmVerify(env, token)).status, 200);
  const first = db.prepare('SELECT consumed_at, consumed_by FROM customer_email_tokens').get();
  assert.equal((await confirmVerify(env, token, '198.51.100.75')).status, 400, 'replay is refused');
  const second = db.prepare('SELECT consumed_at, consumed_by FROM customer_email_tokens').get();
  assert.equal(second.consumed_by, first.consumed_by, 'the second attempt must not restamp the token');
  assert.equal(db.prepare('SELECT status FROM customers WHERE id = ?').get(id).status, 'active');
  assert.equal(auditCount(db, 'customer.verify_email'), 1, 'a replay never audits a second activation');
  db.close();
});

test('a token is bound to one purpose: verify and reset tokens are not interchangeable', async () => {
  const { env, db } = createEnv();
  const email = 'purpose@example.test';
  await activateViaEmail(env, email);
  const id = customerIdOf(db, email);
  const newPass = 'a-brand-new-customer-pass';

  const freshVerify = await issueEmailToken(env, { customerId: id, purpose: 'verify_email', ttlMs: 24 * HOUR });
  const resetWithVerify = await reset(env, freshVerify.rawToken, newPass);
  assert.equal(resetWithVerify.status, 400, 'a verify token cannot be spent on the reset endpoint');
  assert.equal(await login(env, email, customerPassword, '198.51.100.80').then((r) => r.response.status), 200, 'the password is untouched');

  const resetToken = await resetTokenFor(env, email);
  const confirmWithReset = await confirmVerify(env, resetToken);
  assert.equal(confirmWithReset.status, 400, 'a reset token cannot be spent on the confirm endpoint');
  assert.equal(openEmailTokens(db, { customerId: id, purpose: 'password_reset' }).length, 1, 'the reset token survives the cross-purpose attempt');
  assert.equal((await reset(env, resetToken, newPass)).status, 200);
  db.close();
});

test('activating one customer never touches another and cannot downgrade an active account', async () => {
  const { env, db } = createEnv();
  await register(env, 'own-a@example.test', customerPassword);
  await register(env, 'own-b@example.test', customerPassword);
  const idA = customerIdOf(db, 'own-a@example.test');
  const idB = customerIdOf(db, 'own-b@example.test');
  const sinkA = env.CUSTOMER_EMAIL_TEST_SINK;
  await drain(env);
  const tokenA = tokenFromLink(sinkA.find((entry) => entry.customerId === idA).message.link);

  assert.equal((await confirmVerify(env, tokenA)).status, 200);
  assert.equal(db.prepare('SELECT status FROM customers WHERE id = ?').get(idA).status, 'active');
  assert.equal(db.prepare('SELECT status, email_verified_at FROM customers WHERE id = ?').get(idB).status, 'pending', 'the sibling account is untouched');

  const stale = await issueEmailToken(env, { customerId: idB, purpose: 'verify_email', ttlMs: 24 * HOUR });
  db.prepare("UPDATE customers SET status = 'active', email_verified_at = ? WHERE id = ?").run(1_234, idB);
  assert.equal((await confirmVerify(env, stale.rawToken)).status, 200);
  const b = db.prepare('SELECT status, email_verified_at FROM customers WHERE id = ?').get(idB);
  assert.equal(b.status, 'active', 'a token never moves an already-active account back to pending');
  assert.equal(b.email_verified_at, 1234, 'email_verified_at is not rewritten by a later activation');
  db.close();
});

test('two concurrent confirmations for one token produce exactly one activation', async () => {
  const { env, db } = createEnv();
  const email = 'race-confirm@example.test';
  await register(env, email, customerPassword);
  const id = customerIdOf(db, email);
  const token = await verifyToken(env);

  const statuses = await Promise.all([confirmVerify(env, token, '198.51.100.90'), confirmVerify(env, token, '198.51.100.91')]);
  const codes = statuses.map((r) => r.status).sort();
  assert.deepEqual(codes, [200, 400], 'exactly one confirmation wins the single-use claim');
  assert.equal(db.prepare('SELECT status FROM customers WHERE id = ?').get(id).status, 'active');
  assert.equal(auditCount(db, 'customer.verify_email'), 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_email_tokens WHERE consumed_at IS NOT NULL').get().count, 1);
  db.close();
});

test('a GET request never consumes a verification token', async () => {
  const { env, db } = createEnv();
  const email = 'get-safe@example.test';
  await register(env, email, customerPassword);
  const id = customerIdOf(db, email);
  const token = await verifyToken(env);

  for (const path of ['/api/customer/verify-email/confirm', '/api/customer/verify-email/confirm?token=' + token]) {
    const response = await worker.fetch(new Request(root + path, { method: 'GET', headers: { Origin: root } }), env);
    assert.equal(response.status, 404, 'the confirm endpoint is POST-only');
  }
  assert.equal(openEmailTokens(db, { customerId: id, purpose: 'verify_email' }).length, 1, 'a GET leaves the token live');
  assert.equal(db.prepare('SELECT status FROM customers WHERE id = ?').get(id).status, 'pending');
  assert.equal((await confirmVerify(env, token)).status, 200, 'the token is still redeemable by POST after a GET');
  db.close();
});

test('resend issues a fresh single token, invalidates the previous one, and throttles abuse', async () => {
  const { env, db } = createEnv();
  const email = 'resend@example.test';
  await register(env, email, customerPassword);
  const id = customerIdOf(db, email);
  const first = await verifyToken(env);

  assert.equal((await resendVerify(env, email)).status, 200);
  assert.equal(openEmailTokens(db, { customerId: id, purpose: 'verify_email' }).length, 1, 'resend supersedes the prior token');
  assert.equal((await confirmVerify(env, first)).status, 400, 'the superseded link no longer works');
  const total = db.prepare("SELECT COUNT(*) AS count FROM customer_email_tokens WHERE purpose = 'verify_email'").get().count;
  assert.equal(total, 2, 'register + resend minted two rows, only the newest live');

  const statuses = [];
  for (let i = 0; i < 9; i += 1) statuses.push((await resendVerify(env, email, '198.51.100.95')).status);
  assert.equal(statuses.filter((s) => s === 200).length, 8, 'resend throttles the ninth attempt from one address');
  assert.equal(statuses[8], 429);
  assert.equal((await resendVerify(env, email, '198.51.100.96')).status, 200, 'throttling is scoped per address');

  const second = tokenFromLink((await drain(env, 'verify_email')).message.link);
  assert.equal((await confirmVerify(env, second)).status, 200);
  db.close();
});

test('forgot returns one uniform response and only queues recovery for active accounts', async () => {
  const { env, db } = createEnv();
  await activateViaEmail(env, 'active-forgot@example.test');
  await register(env, 'pending-forgot@example.test', customerPassword);

  const bodies = {};
  for (const [label, email] of [['active', 'active-forgot@example.test'], ['pending', 'pending-forgot@example.test'], ['unknown', 'ghost-forgot@example.test']]) {
    const response = await forgot(env, email, '198.51.100.110');
    assert.equal(response.status, 200, label + ' forgot status');
    bodies[label] = await response.json();
  }
  assert.deepEqual(bodies.active, bodies.pending);
  assert.deepEqual(bodies.pending, bodies.unknown, 'the response must not reveal account existence or state');

  assert.equal(outboxRows(db, 'password_reset').length, 1, 'only the active account received a recovery message');
  assert.equal(outboxRows(db, 'password_reset')[0].customer_id, customerIdOf(db, 'active-forgot@example.test'));
  assert.equal(openEmailTokens(db, { customerId: customerIdOf(db, 'pending-forgot@example.test'), purpose: 'password_reset' }).length, 0);
  db.close();
});

test('recovery floods never lock an account and never write the login-account namespace', async () => {
  const { env, db } = createEnv();
  const email = 'recovery-lock@example.test';
  await activateViaEmail(env, email);

  const statuses = [];
  for (let i = 0; i < 15; i += 1) statuses.push((await forgot(env, email, '198.51.100.115')).status);
  assert.deepEqual([...new Set(statuses)], [200], 'recovery never returns a lockout status');

  const accountKey = await keyedHash(hashKey, 'customer-rate:login-account:' + email);
  assert.equal(db.prepare('SELECT 1 AS hit FROM customer_rate_limits WHERE key_hash = ?').get(accountKey), undefined, 'recovery must not touch the login lock key');
  assert.equal(db.prepare('SELECT status FROM customers WHERE email_normalized = ?').get(email).status, 'active');
  assert.equal((await login(env, email, customerPassword, '198.51.100.116')).response.status, 200, 'the customer can still sign in after a recovery flood');
  db.close();
});

test('a reset consumes once, re-hashes the password, revokes all sessions, and never auto-signs-in', async () => {
  const { env, db } = createEnv();
  const email = 'reset-flow@example.test';
  await activateViaEmail(env, email);
  const id = customerIdOf(db, email);
  const session = await login(env, email, customerPassword, '198.51.100.120');
  assert.equal(session.response.status, 200);

  const token = await resetTokenFor(env, email);
  const newPass = 'a-brand-new-customer-pass';
  const response = await reset(env, token, newPass);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(setCookies(response).some((c) => c.startsWith(CUSTOMER_SESSION_COOKIE + '=')), false, 'reset must not mint a session');

  assert.equal((await worker.fetch(customerRequest('/api/customer/me', { cookie: session.sessionCookie }), env)).status, 401, 'the pre-reset session is revoked');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_sessions WHERE customer_id = ? AND revoked_at IS NULL').get(id).count, 0);
  assert.equal((await login(env, email, customerPassword, '198.51.100.121')).response.status, 401, 'the old password stops working');
  assert.equal((await login(env, email, newPass, '198.51.100.122')).response.status, 200, 'the new password works');

  assert.equal(auditCount(db, 'customer.password.reset'), 1);
  assert.equal(outboxRows(db, 'password_changed').length, 1, 'a change notice is queued for the owner');
  assert.equal((await reset(env, token, 'yet-another-strong-pass', '198.51.100.123')).status, 400, 'the spent token is rejected on replay');
  assert.equal((await login(env, email, newPass, '198.51.100.124')).response.status, 200, 'a replay does not change the password again');
  db.close();
});

test('re-hashing uses the customer pepper and writes a peppered customer hash', async () => {
  const { env, db } = createEnv();
  const email = 'reset-hash@example.test';
  await activateViaEmail(env, email);
  const before = db.prepare('SELECT password_hash FROM customers WHERE email_normalized = ?').get(email).password_hash;
  const token = await resetTokenFor(env, email);
  assert.equal((await reset(env, token, 'a-brand-new-customer-pass')).status, 200);
  const after = db.prepare('SELECT password_hash FROM customers WHERE email_normalized = ?').get(email).password_hash;
  assert.notEqual(after, before);
  assert.match(after, new RegExp('^' + CUSTOMER_PASSWORD_ALGORITHM.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\$100000\\$'), 'reset reuses the peppered customer hash format');
  db.close();
});

test('a new recovery request invalidates the previous recovery token', async () => {
  const { env, db } = createEnv();
  const email = 'reset-supersede@example.test';
  await activateViaEmail(env, email);
  const id = customerIdOf(db, email);

  const first = await resetTokenFor(env, email, '198.51.100.130');
  const second = await resetTokenFor(env, email, '198.51.100.131');
  assert.equal((await reset(env, first, 'a-superseded-old-pass', '198.51.100.132')).status, 400, 'the superseded token no longer works');
  assert.equal((await reset(env, second, 'a-superseded-new-pass', '198.51.100.133')).status, 200);
  assert.equal(await login(env, email, 'a-superseded-new-pass', '198.51.100.134').then((r) => r.response.status), 200);
  assert.equal(openEmailTokens(db, { customerId: id, purpose: 'password_reset' }).length, 0, 'both reset rows end consumed');
  db.close();
});

test('two concurrent resets for one token apply the password change exactly once', async () => {
  const { env, db } = createEnv();
  const email = 'race-reset@example.test';
  await activateViaEmail(env, email);
  const token = await resetTokenFor(env, email);

  const results = await Promise.all([
    reset(env, token, 'concurrent-reset-pass-one', '198.51.100.140'),
    reset(env, token, 'concurrent-reset-pass-two', '198.51.100.141')
  ]);
  const codes = results.map((r) => r.status).sort();
  assert.deepEqual(codes, [200, 400], 'exactly one reset wins the single-use claim');
  assert.equal(auditCount(db, 'customer.password.reset'), 1);
  assert.equal(outboxRows(db, 'password_changed').length, 1);

  const winner = await Promise.all([
    login(env, email, 'concurrent-reset-pass-one', '198.51.100.142').then((r) => r.response.status),
    login(env, email, 'concurrent-reset-pass-two', '198.51.100.143').then((r) => r.response.status)
  ]);
  assert.equal(winner.filter((s) => s === 200).length, 1, 'only the winning password is active');
  db.close();
});

test('the stub performs no network I/O and the registry resolves only registered adapters', async () => {
  // The provider-independent plumbing and the stub must stay transport-free; the only network module is
  // resend.js, which is covered by its own mocked-fetch suite. Concrete constructs are matched, not prose words.
  const files = ['worker/src/customer-email.js', 'worker/src/email/registry.js', 'worker/src/email/stub.js', 'worker/src/email/contract.js'];
  const source = (await Promise.all(files.map((file) => readFile(new URL('../' + file, import.meta.url), 'utf8')))).join('\n');
  for (const forbidden of [/\bfetch\s*\(/, /XMLHttpRequest/, /\brequire\s*\(/, /new\s+Request\s*\(/, /navigator\.sendBeacon/,
    /new\s+WebSocket/, /\.connect\s*\(/, /createConnection/, /\bnode:net\b/, /\bnode:tls\b/, /\bdgram\b/,
    /createTransport/, /sendMail/, /\.mail\.send/, /ses\.sendEmail/, /new\s+(?:Resend|SendGrid|Mailgun|SES|NodeMailer)\b/,
    /import\s*[^\n]*from\s*['"](?:resend|nodemailer|@sendgrid|mailgun|aws-sdk|@aws-sdk|smtp)|from\s*['"]@sendgrid\//i]) {
    assert.equal(forbidden.test(source), false, 'email modules must contain no transport call matching ' + forbidden);
  }
  // Mode handling lives in the registry, so the guarantee is proven directly: an absent, blank, misspelled or
  // unregistered mode resolves to no adapter at all, while exactly 'resend' selects the registered production
  // adapter. Nothing enables it; EMAIL_MODE is unset in every checked-in environment.
  for (const mode of [undefined, null, '', ' ', 'stub ', 'Stub', 'SMTP', 'smtp', 'sendgrid', 'mailgun', 'ses', 'nodemailer']) {
    assert.equal(getEmailAdapter(mode), null, JSON.stringify(mode) + ' must resolve to no adapter');
  }
  assert.deepEqual(listEmailAdapters().map((adapter) => adapter.key), ['stub', 'resend'], 'the stub and the Resend adapter are registered');
  assert.equal(getEmailAdapter('stub').production, false, 'the stub is not production-capable');
  assert.equal(getEmailAdapter('resend').production, true, 'the Resend adapter is production-capable but unselected');
  assert.equal(isEmailAdapter({ key: 'x' }), false, 'an adapter without send() violates the contract');
  assert.throws(() => registerEmailAdapter({ key: 'broken' }), TypeError, 'the registry refuses a malformed adapter');
  assert.throws(() => registerEmailAdapter(null), TypeError, 'the registry refuses a non-adapter');
  assert.deepEqual(listEmailAdapters().map((adapter) => adapter.key), ['stub', 'resend'], 'a rejected registration changes nothing');

  const originalFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = () => { networkCalls += 1; throw new Error('network must not be used'); };
  try {
    const { env, db } = createEnv();
    const email = 'stub-no-net@example.test';
    await register(env, email, customerPassword);
    const message = await drain(env, 'verify_email');
    assert.equal(message.template, 'verify_email');
    assert.ok(message.message.link.includes('#token='));
    assert.equal(networkCalls, 0, 'the whole verification path must not touch fetch');
    db.close();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('email subsystem fails closed when disabled and rejects any unregistered delivery mode', async () => {
  const { env, db } = createEnv({ email: false });
  assert.equal(env.CUSTOMER_EMAIL_ENABLED, undefined);
  // Registration is layered on the email lifecycle (customerRegistrationEnabled requires auth + email), so with
  // email off the route is closed outright instead of minting a pending row whose token could never be delivered.
  // That is the behaviour change from this phase: an unusable account is never created.
  const blocked = await register(env, 'email-off@example.test', customerPassword);
  assert.equal(blocked.response.status, 404, 'registration must be closed when email is disabled');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 0, 'a closed registration must not create a row');
  assert.equal(outboxRows(db).length, 0, 'a disabled subsystem queues nothing');
  assert.equal(openEmailTokens(db, { purpose: 'verify_email' }).length, 0, 'a closed route must not mint a token');
  for (const [path, body] of [['/api/customer/verify-email/request', { email: 'email-off@example.test' }],
    ['/api/customer/verify-email/confirm', { token: 'x'.repeat(40) }],
    ['/api/customer/password/forgot', { email: 'email-off@example.test' }],
    ['/api/customer/password/reset', { token: 'x'.repeat(40), password: customerPassword }]]) {
    const csrf = await issueCsrf(env);
    const response = await worker.fetch(customerRequest(path, { method: 'POST', body, cookie: csrf.cookie, csrf: csrf.token }), env);
    assert.equal(response.status, 404, path + ' must be closed when email is disabled');
  }
  // The drain is flag-governed too, and disabled means "nothing happens" rather than "error": production has no
  // flags today, so a cron that somehow existed must be a silent no-op instead of a failing invocation. The record
  // is the same object the operator sees in the admin panel, counters plus a fixed reason code and a timestamp.
  const skipped = await drainCustomerEmailOutbox(env);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'email-disabled');
  assert.deepEqual(
    [skipped.delivered, skipped.retried, skipped.deferred, skipped.failed, skipped.lost],
    [0, 0, 0, 0, 0],
    'a skipped run reports no work in any bucket');
  assert.deepEqual(Object.keys(skipped).sort(), ['at', 'deferred', 'delivered', 'failed', 'lost', 'reason', 'retried', 'skipped'],
    'the drain record carries exactly its counters, its timestamp and its reason code');
  assert.equal(await readEmailDrainSummary(env) === null, false, 'even a skipped run is recorded for the operator');
  assert.equal(outboxRows(db).length, 0, 'a skipped drain must not touch the outbox');

  // Finding F3: the queue and the worker enforce the flag themselves, not only at their route callers.
  await assert.rejects(queueCustomerEmail(env, { customerId: 'x', template: 'verify_email', idempotencyKey: 'k-off', message: { to: 'a@b.test' } }), (error) => error.status === 404);
  await assert.rejects(processCustomerEmailOutbox(env), (error) => error.status === 404);

  const enabled = { ...env, CUSTOMER_EMAIL_ENABLED: 'true' };
  await assert.rejects(processCustomerEmailOutbox({ ...enabled, EMAIL_MODE: 'postmark' }), (error) => error.status === 500);
  await assert.rejects(queueCustomerEmail({ ...enabled, EMAIL_MODE: 'smtp' }, { customerId: 'x', template: 'verify_email', idempotencyKey: 'k', message: { to: 'a@b.test' } }), (error) => error.status === 500);
  await assert.rejects(processCustomerEmailOutbox({ ...enabled, EMAIL_MODE: undefined }), (error) => error.status === 500);
  // Enabling the flag without any EMAIL_MODE at all must not open a delivery path.
  await assert.rejects(drainCustomerEmailOutbox({ ...enabled, EMAIL_MODE: undefined }), (error) => error.status === 500);
  // Finding 6: the outbox is gated on the DEDICATED email ring, not the payment credential ring. Dropping the
  // payment key must NOT affect the email path, while dropping the email key version or ring must fail closed.
  const healthy = createEnv();
  await processCustomerEmailOutbox({ ...healthy.env, ENCRYPTION_KEY_VERSION: undefined });
  healthy.db.close();
  await assert.rejects(processCustomerEmailOutbox({ ...enabled, EMAIL_KEY_VERSION: undefined }), (error) => error.status === 500);
  await assert.rejects(processCustomerEmailOutbox({ ...enabled, EMAIL_KEYS_JSON: undefined }), (error) => error.status === 500);
  await assert.rejects(queueCustomerEmail({ ...enabled, EMAIL_KEYS_JSON: undefined }, { customerId: 'x', template: 'verify_email', idempotencyKey: 'k2', message: { to: 'a@b.test' } }), (error) => error.status === 500);
  db.close();
});

// Audit item 7: every other customer surface is gated twice — the environment ceiling and the Owner's operational
// switch (customer-auth.js, auction-api.js, fulfilment-api.js, index.js) — but scheduled() calls the drain directly,
// so it consulted only the flag. With the flag set to 'true' and the capability switched off in the panel, the cron
// kept delivering mail for a surface the Owner had just closed, and the panel's own summary looked healthy. A closed
// switch must stop the run the way a closed switch stops a route: nothing sent, the queue left waiting, and a fixed
// reason code the operator can read.
test('a closed customer-accounts switch stops the scheduled drain even with the email flag on', async () => {
  const { env, db } = createEnv();
  await register(env, 'ops-drain@example.test', customerPassword);
  assert.equal(outboxRows(db).length, 1, 'registration queued one message while the capability was open');
  assert.equal(env.CUSTOMER_EMAIL_ENABLED, 'true', 'the environment ceiling stays open in this case on purpose');

  closeOps(db, 'customer_accounts');
  const skipped = await drainCustomerEmailOutbox(env);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'ops-disabled');
  assert.deepEqual(
    [skipped.delivered, skipped.retried, skipped.deferred, skipped.failed, skipped.lost],
    [0, 0, 0, 0, 0],
    'a switch-closed run reports no work in any bucket');
  assert.equal(env.CUSTOMER_EMAIL_TEST_SINK.length, 0, 'a closed capability must deliver nothing');
  assert.equal(outboxRows(db)[0].status, 'pending', 'the queued row waits for the switch instead of failing or expiring');
  assert.deepEqual(await readEmailDrainSummary(env), skipped, 'the operator sees the closed-switch reason in the panel');

  // The flag-off reason must stay the one reported when the ceiling is closed, so the two layers never blur: a
  // disabled environment is the steady state today, and it must not read as an Owner switch.
  const flagOff = createEnv({ email: false });
  const flagSkip = await drainCustomerEmailOutbox(flagOff.env);
  assert.equal(flagSkip.reason, 'email-disabled', 'the ceiling is checked before the switch');
  flagOff.db.close();

  openOps(db, 'customer_accounts');
  const resumed = await drainCustomerEmailOutbox(env);
  assert.equal(resumed.delivered, 1, 'reopening the capability drains what the closed switch held');
  assert.equal(env.CUSTOMER_EMAIL_TEST_SINK.length, 1);
  db.close();
});

test('a delivery retry reuses the same message and idempotency key without minting a new token', async () => {
  const { env, db } = createEnv();
  await register(env, 'retry@example.test', customerPassword);
  const row = outboxRows(db, 'verify_email')[0];
  const idempotency = row.idempotency_key;
  const beforeTokens = db.prepare("SELECT COUNT(*) AS count FROM customer_email_tokens WHERE purpose = 'verify_email'").get().count;

  db.prepare("UPDATE customer_email_outbox SET status = 'processing', attempt_count = 1, lease_until = ? WHERE id = ?").run(Date.now() - 1000, row.id);
  const result = await processCustomerEmailOutbox(env);
  assert.equal(result.delivered, 1);
  const after = outboxRows(db, 'verify_email')[0];
  assert.equal(after.idempotency_key, idempotency);
  assert.equal(after.status, 'accepted');
  assert.equal(after.attempt_count, 2, 'the lease-expired row counts a second attempt');
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM customer_email_tokens WHERE purpose = 'verify_email'").get().count, beforeTokens, 'a retry never issues a new token');
  db.close();
});

test('concurrent outbox workers cannot both claim the same message', async () => {
  const { env, db } = createEnv();
  await register(env, 'double-claim@example.test', customerPassword);
  const before = env.CUSTOMER_EMAIL_TEST_SINK.length;
  await Promise.all([processCustomerEmailOutbox(env), processCustomerEmailOutbox(env)]);
  assert.equal(env.CUSTOMER_EMAIL_TEST_SINK.length - before, 1, 'exactly one worker delivers');
  const after = outboxRows(db, 'verify_email')[0];
  assert.equal(after.status, 'accepted');
  assert.equal(after.attempt_count, 1);
  db.close();
});

test('a transient delivery fault reuses the row, backs off, and retires past the attempt budget', async () => {
  const { env, db } = createEnv();
  await register(env, 'transient@example.test', customerPassword);
  const row = outboxRows(db, 'verify_email')[0];
  env.CUSTOMER_EMAIL_STUB_HOOK = () => { throw new Error('transient delivery fault'); };
  const before = env.CUSTOMER_EMAIL_TEST_SINK.length;

  for (let attempt = 1; attempt <= 8; attempt += 1) {
    db.prepare("UPDATE customer_email_outbox SET status = 'pending', next_attempt_at = ? WHERE id = ?").run(Date.now() - 1, row.id);
    const result = await processCustomerEmailOutbox(env);
    const current = db.prepare('SELECT status, encrypted_payload FROM customer_email_outbox WHERE id = ?').get(row.id);
    if (attempt < 8) {
      assert.equal(current.status, 'pending', 'an early fault keeps the message retryable');
      assert.ok(current.encrypted_payload.length > 0, 'the payload survives for the next attempt');
      assert.equal(result.retried, 1, 'Finding F6: a retryable fault is counted as retried, not failed');
      assert.equal(result.failed, 0);
    } else {
      assert.equal(current.status, 'failed', 'the message retires once the budget is exhausted');
      assert.equal(current.encrypted_payload, '', 'retirement erases the ciphertext');
      assert.equal(result.retried, 0, 'Finding F6: an exhausted row is a terminal failure');
      assert.equal(result.failed, 1);
    }
  }
  assert.equal(env.CUSTOMER_EMAIL_TEST_SINK.length, before, 'a faulting stub never records a delivery');
  db.close();
});

test('accepted and expired messages erase the ciphertext and keep only sanitized metadata', async () => {
  const { env, db } = createEnv();
  await register(env, 'erase@example.test', customerPassword);
  const row = outboxRows(db, 'verify_email')[0];
  const id = customerIdOf(db, 'erase@example.test');
  const staleNow = Date.now() - 25 * HOUR;
  await queueCustomerEmail(env, { customerId: id, template: 'password_reset', idempotencyKey: 'password_reset:stale', message: { to: 'erase@example.test', subject: 's', body: 'b', link: root + '#token=stale' }, now: staleNow });

  await processCustomerEmailOutbox(env);
  const accepted = db.prepare('SELECT status, encrypted_payload, accepted_at, attempt_count FROM customer_email_outbox WHERE id = ?').get(row.id);
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.encrypted_payload, '', 'the payload is erased after acceptance');
  assert.notEqual(accepted.accepted_at, null);
  await assert.rejects(decryptEmailPayload(env, { encrypted_payload: accepted.encrypted_payload, encryption_key_version: 'v1' }), (error) => error.status === 500);

  const expired = db.prepare("SELECT status, encrypted_payload FROM customer_email_outbox WHERE idempotency_key = 'password_reset:stale'").get();
  assert.equal(expired.status, 'expired', 'a stale undelivered message expires');
  assert.equal(expired.encrypted_payload, '', 'expiry also erases the ciphertext');
  assert.equal(env.CUSTOMER_EMAIL_TEST_SINK.filter((entry) => entry.template === 'password_reset').length, 0, 'the expired message was never delivered');
  db.close();
});

// The scheduled handler is the only drain entry point, so its contract is tested directly: a cron invocation
// drains, a disabled flag is a silent no-op, and no HTTP route can trigger the same work.
test('the scheduled handler drains the outbox through waitUntil', async () => {
  const { env, db } = createEnv();
  await register(env, 'cron-drain@example.test', customerPassword);
  const row = outboxRows(db, 'verify_email')[0];
  assert.equal(row.status, 'pending', 'registration only queues, it never delivers inline');

  const pending = [];
  const ctx = { waitUntil: (promise) => { pending.push(promise); return undefined; } };
  await worker.scheduled({ scheduledTime: Date.now(), cron: '*/5 * * * *' }, env, ctx);
  assert.equal(pending.length, 1, 'the handler hands its work to waitUntil instead of returning early');
  const result = await pending[0];
  assert.equal(result.skipped, false);
  assert.equal(result.delivered, 1);
  assert.equal(env.CUSTOMER_EMAIL_TEST_SINK.filter((entry) => entry.template === 'verify_email').length, 1);
  const after = db.prepare('SELECT status, encrypted_payload, lease_until FROM customer_email_outbox WHERE id = ?').get(row.id);
  assert.equal(after.status, 'accepted');
  assert.equal(after.encrypted_payload, '', 'the drain erases the ciphertext once accepted');
  assert.equal(after.lease_until, null, 'the drain releases its lease');
  db.close();
});

test('the scheduled handler is inert while the email flag is off or malformed', async () => {
  for (const value of [undefined, '', 'false', 'TRUE', '1', 'true ']) {
    const { env, db } = createEnv({ email: false });
    env.CUSTOMER_EMAIL_ENABLED = value;
    const pending = [];
    await worker.scheduled({ scheduledTime: Date.now() }, env, { waitUntil: (p) => pending.push(p) });
    const result = await pending[0];
    assert.deepEqual(result, Object.assign({
      skipped: true, reason: 'email-disabled', delivered: 0, retried: 0, deferred: 0, failed: 0, lost: 0
    }, { at: result.at }), JSON.stringify(value) + ' must be treated as disabled');
    assert.equal(Number.isSafeInteger(result.at) && result.at > 0, true, 'the inert run is still timestamped for the operator');
    assert.equal(outboxRows(db).length, 0);
    db.close();
  }
  // Production today: no flags at all. A stray cron must be unable to deliver or even read the queue as due work.
  const { env, db } = createEnv({ environment: 'production', enabled: false });
  const pending = [];
  await worker.scheduled({ scheduledTime: Date.now() }, env, { waitUntil: (p) => pending.push(p) });
  assert.equal((await pending[0]).skipped, true);
  assert.equal(env.CUSTOMER_EMAIL_TEST_SINK.length, 0);
  db.close();
});

test('no HTTP route can drain the outbox', async () => {
  const { env, db } = createEnv();
  await register(env, 'no-http-drain@example.test', customerPassword);
  const csrf = await issueCsrf(env);
  // Unknown /api/ paths fall through the customer dispatcher to its 404; anything outside /api/ is asset-only and
  // refuses POST outright. Neither is a drain, and neither may deliver a queued message.
  for (const [method, path] of [['POST', '/api/customer/outbox/drain'], ['POST', '/api/customer/email/drain'],
    ['POST', '/api/customer/drain'], ['POST', '/api/customer/scheduled'], ['POST', '/api/customer/outbox/process']]) {
    const response = await worker.fetch(customerRequest(path, { method, body: {}, cookie: csrf.cookie, csrf: csrf.token }), env);
    assert.equal(response.status, 404, `${method} ${path} must not exist`);
  }
  for (const path of ['/api/customer/outbox', '/api/customer/scheduled', '/api/customer/email']) {
    const response = await worker.fetch(customerRequest(path, { method: 'GET', cookie: csrf.cookie, csrf: csrf.token }), env);
    assert.equal(response.status, 404, 'GET ' + path + ' must not exist');
  }
  // Anything else under /api/ belongs to the admin surface, which needs an admin session: a customer CSRF token
  // cannot reach it, so there is no privileged drain route reachable from the public either.
  for (const path of ['/api/internal/email-drain', '/api/admin/email-drain']) {
    const response = await worker.fetch(customerRequest(path, { method: 'POST', body: {}, cookie: csrf.cookie, csrf: csrf.token }), env);
    assert.equal(response.status, 401, path + ' must stay behind the admin session gate');
  }
  for (const path of ['/scheduled', '/drain', '/api', '/cron']) {
    const response = await worker.fetch(new Request(root + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: root, Cookie: csrf.cookie, 'X-CSRF-Token': csrf.token }, body: '{}'
    }), env);
    assert.equal(response.status, 405, path + ' is not a callable route');
  }
  assert.equal(env.CUSTOMER_EMAIL_TEST_SINK.length, 0, 'nothing was delivered by any request');
  assert.equal(outboxRows(db)[0].status, 'pending', 'the queue survives every request');
  db.close();
});

test('a second drain never re-delivers an accepted message', async () => {
  const { env, db } = createEnv();
  await register(env, 'double-drain@example.test', customerPassword);
  const first = await drainCustomerEmailOutbox(env);
  assert.equal(first.delivered, 1);
  const second = await drainCustomerEmailOutbox(env);
  assert.deepEqual({ delivered: second.delivered, retried: second.retried, failed: second.failed }, { delivered: 0, retried: 0, failed: 0 });
  assert.equal(env.CUSTOMER_EMAIL_TEST_SINK.filter((entry) => entry.template === 'verify_email').length, 1,
    'at-least-once means a retry is possible, a re-delivery of an accepted row is not');
  db.close();
});

test('the drain batch accepts only an explicit integer inside the policy window', async () => {
  const { env, db } = createEnv();
  const id = 'clamp-customer';
  const now = Date.now();
  db.prepare('INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at, last_login_at, email_verified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, 'clamp@example.test', 'x', 'active', now, now, now, now);
  const total = EMAIL_OUTBOX_POLICY.batch + 1;
  for (const [limit, expected] of [[2, 2], [EMAIL_OUTBOX_POLICY.batch, EMAIL_OUTBOX_POLICY.batch]]) {
    // Fresh ciphertext for every case: an accepted row has its payload erased, so re-arming the old rows would
    // test the undecryptable path instead of the batch ceiling.
    db.prepare('DELETE FROM customer_email_outbox').run();
    env.CUSTOMER_EMAIL_TEST_SINK.length = 0;
    for (let i = 0; i < total; i += 1) {
      await queueCustomerEmail(env, { customerId: id, template: 'password_changed', idempotencyKey: 'clamp:' + i, message: { to: 'clamp@example.test', subject: 's', body: 'b', link: root }, now });
    }
    const result = await drainCustomerEmailOutbox(env, { limit });
    assert.equal(result.delivered, expected, 'limit=' + JSON.stringify(limit));
    assert.equal(result.retried, 0, 'limit=' + JSON.stringify(limit) + ' must not report retries on healthy rows');
    assert.equal(result.failed, 0, 'limit=' + JSON.stringify(limit) + ' must not report failures on healthy rows');
    assert.ok(result.delivered <= EMAIL_OUTBOX_POLICY.batch, 'a drain never exceeds the ceiling');
  }

  // Finding F5: an out-of-range or non-integer limit is a caller bug, not something to silently clamp.
  db.prepare('DELETE FROM customer_email_outbox').run();
  env.CUSTOMER_EMAIL_TEST_SINK.length = 0;
  for (let i = 0; i < total; i += 1) {
    await queueCustomerEmail(env, { customerId: id, template: 'password_changed', idempotencyKey: 'invalid:' + i, message: { to: 'clamp@example.test', subject: 's', body: 'b', link: root }, now });
  }
  for (const limit of [0, -1, 1.5, 'x', null, EMAIL_OUTBOX_POLICY.batch + 1, 99]) {
    await assert.rejects(drainCustomerEmailOutbox(env, { limit }), (error) => error.status === 400, 'limit=' + JSON.stringify(limit));
    assert.equal(env.CUSTOMER_EMAIL_TEST_SINK.length, 0, 'a rejected limit must not deliver anything');
    assert.equal(outboxRows(db).filter((row) => row.status === 'pending').length, total, 'a rejected limit leaves the queue untouched');
  }
  // The default batch is still honoured when no limit is requested.
  const byDefault = await drainCustomerEmailOutbox(env, {});
  assert.equal(byDefault.delivered, EMAIL_OUTBOX_POLICY.batch);
  db.prepare('DELETE FROM customer_email_outbox').run();
  db.prepare('DELETE FROM customers WHERE id = ?').run(id);
  db.close();
});

test('a row with missing or undecryptable ciphertext is retired without any delivery', async () => {
  const { env, db } = createEnv();
  await register(env, 'corrupt@example.test', customerPassword);
  const row = outboxRows(db, 'verify_email')[0];
  // Simulate ciphertext loss (a partially written or tampered row) rather than a transient transport fault.
  db.prepare("UPDATE customer_email_outbox SET encrypted_payload = '' WHERE id = ?").run(row.id);
  const before = env.CUSTOMER_EMAIL_TEST_SINK.length;
  const result = await processCustomerEmailOutbox(env);
  assert.equal(result.delivered, 0, 'nothing is delivered without a decryptable payload');
  assert.equal(result.retried, 0, 'an undecryptable row is not retried');
  assert.equal(result.failed, 1);
  assert.equal(env.CUSTOMER_EMAIL_TEST_SINK.length, before, 'the adapter was never handed a message');
  const after = db.prepare('SELECT status, encrypted_payload, lease_until FROM customer_email_outbox WHERE id = ?').get(row.id);
  assert.equal(after.status, 'failed', 'an unreadable row is retired, not retried forever');
  assert.equal(after.encrypted_payload, '');
  assert.equal(after.lease_until, null, 'the lease is released even on the failure path');
  db.close();
});

test('raw tokens and addresses never leak into responses, audits, or the rate-limit table', async () => {
  const { env, db } = createEnv();
  const email = 'leak-check@example.test';
  const verifyTokenValue = await activateViaEmail(env, email);
  const id = customerIdOf(db, email);
  const resetTokenValue = await resetTokenFor(env, email);
  const resetResponse = await reset(env, resetTokenValue, 'a-brand-new-customer-pass');
  assert.deepEqual(await resetResponse.json(), { ok: true });

  const dump = ['customers', 'customer_sessions', 'customer_email_tokens', 'customer_email_outbox', 'customer_audit_logs', 'customer_rate_limits']
    .map((table) => JSON.stringify(db.prepare('SELECT * FROM ' + table).all())).join('');
  assert.equal(dump.includes(verifyTokenValue), false, 'raw verify token must not be stored');
  assert.equal(dump.includes(resetTokenValue), false, 'raw reset token must not be stored');
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM customer_audit_logs').all()).includes('@'), false, 'audits carry no email addresses');
  assert.equal(JSON.stringify(await confirmVerify(env, 'x'.repeat(40)).then((r) => r.json())).includes(verifyTokenValue), false);
  assert.equal(id.length >= 16, true);
  db.close();
});

test('email endpoints enforce the customer CSRF and Origin checks like the rest of the surface', async () => {
  const { env, db } = createEnv();
  const email = 'email-csrf@example.test';
  await register(env, email, customerPassword);
  const id = customerIdOf(db, email);
  const token = await verifyToken(env);
  const csrf = await issueCsrf(env);

  const noCsrf = await worker.fetch(customerRequest('/api/customer/verify-email/confirm', { method: 'POST', body: { token }, ip: '198.51.100.150' }), env);
  assert.equal(noCsrf.status, 403);
  const wrongOrigin = await worker.fetch(customerRequest('/api/customer/verify-email/confirm', { method: 'POST', body: { token }, origin: 'https://evil.example', cookie: csrf.cookie, csrf: csrf.token, ip: '198.51.100.150' }), env);
  assert.equal(wrongOrigin.status, 403);
  assert.equal(openEmailTokens(db, { customerId: id, purpose: 'verify_email' }).length, 1, 'a refused request leaves the token unconsumed');

  const adminCsrf = await worker.fetch(new Request(root + '/api/auth/csrf', { headers: { Origin: root } }), env);
  const adminToken = (await adminCsrf.json()).csrfToken;
  const adminCookie = cookieValue(adminCsrf, '__Host-zarbang_csrf');
  const crossSurface = await worker.fetch(customerRequest('/api/customer/verify-email/confirm', { method: 'POST', body: { token }, cookie: adminCookie, csrf: adminToken, ip: '198.51.100.151' }), env);
  assert.equal(crossSurface.status, 403, 'an admin CSRF token must not authorize a customer email endpoint');
  assert.equal(adminCookie.split('=')[0], '__Host-zarbang_csrf', 'the admin cookie namespace is unchanged');
  db.close();
});

function stubAssets() {
  return { ASSETS: { fetch: async (request) => new Response('served:' + new URL(request.url).pathname, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }) } };
}

// Static Assets answers a request for a .html file with a 307 to its clean URL and serves the clean URL itself with
// 200 (both wrangler configs leave html_handling at its default). The optimistic stub above never emits that 307, so
// a route table that asks for .html names passes there and is unreachable on a real asset layer.
// Every file the real asset layer serves carries this revalidating header (seen on wrangler dev responses), so the
// stub carries it too: only then does the test show that the Worker overrides documents and leaves assets alone.
const ASSET_CACHE = 'public, max-age=0, must-revalidate';

function stubCleanUrlAssets() {
  const documents = new Map([
    ['/account/auth', '/account/auth.html'], ['/account/dashboard', '/account/dashboard.html'],
    ['/account/', '/account/index.html'], ['/login/', '/login/index.html'], ['/admin/', '/admin/index.html']
  ]);
  const files = new Set(['/account/account.css', '/account/i18n.js', '/account/account.js', '/account/auth.js', '/account/dashboard.js',
    '/login/login.css', '/login/login.js', '/admin/admin.css', '/admin/admin.js']);
  const cleanUrls = new Map([...documents].map(([clean, file]) => [file, clean]));
  return { ASSETS: { fetch: async (request) => {
    const path = new URL(request.url).pathname;
    if (cleanUrls.has(path)) return new Response(null, { status: 307, headers: { Location: cleanUrls.get(path) } });
    if (documents.has(path)) return new Response('html:' + documents.get(path), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': ASSET_CACHE } });
    if (files.has(path)) return new Response('asset:' + path, { status: 200, headers: { 'Content-Type': 'text/plain', 'Cache-Control': ASSET_CACHE } });
    return new Response('{"error":"Not found"}', { status: 404 });
  } } };
}

// Walks the hops a browser would take so a forwarded 307 cannot slip through: it reports the terminal status and
// body plus every path visited, and flags a path it would have to revisit as a loop.
async function walk(path, env, maxHops = 4) {
  const visited = [];
  let url = root + path;
  let response;
  for (let hop = 0; hop <= maxHops; hop++) {
    const pathname = new URL(url).pathname;
    if (visited.includes(pathname)) return { visited, loop: pathname, status: response.status, body: '', headers: response.headers };
    visited.push(pathname);
    response = await worker.fetch(new Request(url), env);
    if (response.status < 300 || response.status > 399) return { visited, status: response.status, body: await response.text(), headers: response.headers };
    url = new URL(response.headers.get('Location'), url).href;
  }
  return { visited, loop: 'hop limit', status: response.status, body: '', headers: response.headers };
}

// The account scripts document the mechanisms they forbid in their header comments, so the negative UI scans below
// must run on comment-stripped code or they would fail on their own explanations.
function stripJs(text) { return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''); }

const ACCOUNT_VIEWS = ['/account/', '/account/login', '/account/register', '/account/forgot', '/account/pending',
  '/account/verify', '/account/reset', '/account/dashboard'];
const ACCOUNT_ASSETS = ['/account/index.html', '/account/auth.html', '/account/dashboard.html',
  '/account/account.css', '/account/i18n.js', '/account/account.js', '/account/auth.js', '/account/dashboard.js'];

test('the /account/ surface is worker-hosted, noindex, and never consumes a token on GET', async () => {
  const { env, db } = createEnv();
  await register(env, 'account-page@example.test', customerPassword);
  const serveEnv = { ...env, ...stubCleanUrlAssets() };
  // Each URL renders exactly one document at its own address, so a token-bearing link can only ever reach the script
  // that consumes it and no screen depends on a redirect hop that could dead-end or repeat.
  const documents = new Map([
    ['/account/', '/account/auth.html'], ['/account/auth', '/account/auth.html'], ['/account/login', '/account/auth.html'],
    ['/account/register', '/account/auth.html'], ['/account/forgot', '/account/auth.html'], ['/account/pending', '/account/auth.html'],
    ['/account/verify', '/account/index.html'], ['/account/reset', '/account/index.html'],
    ['/account/dashboard', '/account/dashboard.html'], ['/account/auth.html', '/account/auth.html'],
    ['/account/index.html', '/account/index.html'], ['/account/dashboard.html', '/account/dashboard.html']
  ]);
  for (const path of ACCOUNT_VIEWS) assert.ok(documents.has(path), path + ' must stay covered by the clean-URL routing check');
  for (const [path, served] of documents) {
    const page = await walk(path, serveEnv);
    assert.equal(page.loop, undefined, path + ' must be reachable without a redirect, saw ' + JSON.stringify(page.visited));
    assert.deepEqual(page.visited, [path], path + ' must answer at its own URL');
    assert.equal(page.status, 200, path);
    assert.equal(page.body, 'html:' + served, path + ' renders ' + served);
    assert.equal(page.headers.get('X-Robots-Tag'), 'noindex, nofollow', path + ' must stay out of search');
    assert.match(page.headers.get('Content-Security-Policy') || '', /script-src 'self'/, path + ' needs the restrictive CSP');
  }
  for (const file of ['/account/account.css', '/account/i18n.js', '/account/account.js', '/account/auth.js', '/account/dashboard.js']) {
    const asset = await walk(file, serveEnv);
    assert.equal(asset.status, 200, file + ' must load for the account pages');
    assert.equal(asset.body, 'asset:' + file, file + ' must not be shadowed by the route table');
  }
  // The admin block asks the asset layer for directory URLs, which already answer 200, so the account fix must leave
  // it untouched. No session cookie here, so /admin/ still sends an anonymous visitor to the sign-in page.
  const login = await walk('/login/', serveEnv);
  assert.deepEqual(login.visited, ['/login/'], '/login/ must keep serving the sign-in page at its own URL');
  assert.equal(login.status, 200, '/login/ must stay reachable');
  assert.equal(login.body, 'html:/login/index.html');
  assert.equal(login.headers.get('X-Robots-Tag'), 'noindex, nofollow', 'the admin sign-in page stays out of search');
  const admin = await worker.fetch(new Request(root + '/admin/'), serveEnv);
  assert.equal(admin.status, 302, 'an anonymous visitor is still sent to the sign-in page');
  assert.equal(new URL(admin.headers.get('Location'), root).pathname, '/login/');
  assert.equal((await walk('/admin/admin.css', serveEnv)).status, 200, 'admin assets are unaffected');
  assert.equal((await worker.fetch(new Request(root + '/account/secret'), serveEnv)).status, 404);
  assert.equal((await worker.fetch(new Request(root + '/account/admin'), serveEnv)).status, 404, 'the allowlist must not expose arbitrary account paths');
  assert.equal((await worker.fetch(new Request(root + '/account/%2e%2e/src/index.js'), serveEnv)).status, 404, 'no traversal past the allowlist');
  assert.equal((await worker.fetch(new Request(root + '/account/login.css'), serveEnv)).status, 404, 'unlisted files stay unreachable');
  assert.equal(openEmailTokens(db, { purpose: 'verify_email' }).length, 1, 'serving the pages never consumes the token');
  assert.equal(db.prepare('SELECT status FROM customers').get().status, 'pending', 'a page load never activates an account');
  db.close();
});

// The account pages are routed through the asset layer, whose revalidating header would let a gated entry document
// outlive the gate or a session change. Only those documents are switched to no-store; the CSS and JS that the same
// block serves, and every non-account response, must keep exactly the header they had before.
test('account documents are no-store while assets and every other surface keep their caching', async () => {
  const { env, db } = createEnv();
  await register(env, 'account-cache@example.test', customerPassword);
  const serveEnv = { ...env, ...stubCleanUrlAssets() };

  for (const path of ['/account/', '/account/auth', '/account/login', '/account/register', '/account/forgot',
    '/account/pending', '/account/verify', '/account/reset', '/account/dashboard',
    '/account/auth.html', '/account/index.html', '/account/dashboard.html']) {
    const page = await walk(path, serveEnv);
    assert.equal(page.status, 200, path);
    assert.equal(page.headers.get('Cache-Control'), 'no-store', path + ' must not be cacheable');
    assert.equal(page.headers.get('X-Robots-Tag'), 'noindex, nofollow', path + ' keeps the indexing guard');
    assert.match(page.headers.get('Content-Security-Policy') || '', /script-src 'self'/, path + ' keeps the CSP');
  }

  for (const file of ACCOUNT_ASSETS.filter((name) => !name.endsWith('.html'))) {
    const asset = await walk(file, serveEnv);
    assert.equal(asset.status, 200, file);
    assert.equal(asset.headers.get('Cache-Control'), ASSET_CACHE, file + ' must keep the asset layer caching');
    assert.notEqual(asset.headers.get('Cache-Control'), 'no-store', file + ' must not inherit the document override');
  }

  // Both admin documents are gated by session state — /login/ sends a signed-in owner straight to /admin/, and
  // /admin/ is meaningless after a logout — so neither may be stored. Their CSS and JS keep revalidating.
  const loginPage = await walk('/login/', serveEnv);
  assert.equal(loginPage.headers.get('Cache-Control'), 'no-store', 'the admin sign-in document must not be cacheable');
  assert.equal(loginPage.headers.get('X-Robots-Tag'), 'noindex, nofollow', 'and it stays out of search');
  assert.equal((await walk('/login/login.css', serveEnv)).headers.get('Cache-Control'), ASSET_CACHE, 'admin assets keep their caching');
  const admin = await worker.fetch(new Request(root + '/admin/'), serveEnv);
  assert.equal(admin.status, 302, 'an anonymous admin visit still goes to the sign-in page');
  assert.equal(admin.headers.get('Cache-Control'), null, 'the admin redirect is untouched by the document override');
  {
    const now = Date.now();
    const adminToken = 'mock-cache-admin-session';
    const adminCsrf = 'mock-cache-admin-csrf';
    db.prepare('INSERT INTO sessions(id, token_hash, csrf_hash, created_at, last_seen_at, absolute_expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
      .run('cache-admin', await sha256(adminToken), await sha256(adminCsrf), now, now, now + 60_000);
    const cookie = `__Host-zarbang_session=${adminToken}; __Host-zarbang_csrf=${adminCsrf}`;
    const signed = await worker.fetch(new Request(root + '/admin/', { headers: { Cookie: cookie } }), serveEnv);
    assert.equal(signed.status, 200, 'with a live session the panel document is served');
    assert.equal(signed.headers.get('Cache-Control'), 'no-store', 'a signed-in admin document is never cacheable');
    assert.equal(signed.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    const css = await worker.fetch(new Request(root + '/admin/admin.css', { headers: { Cookie: cookie } }), serveEnv);
    assert.equal(css.headers.get('Cache-Control'), ASSET_CACHE, 'the panel assets keep their caching');
  }

  const missing = await worker.fetch(new Request(root + '/account/secret'), serveEnv);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('Cache-Control'), 'no-store', 'the JSON 404 behaviour is unchanged');
  const api = await worker.fetch(customerRequest('/api/customer/me', { ip: '198.51.100.70' }), serveEnv);
  assert.equal(api.headers.get('Cache-Control'), 'no-store', 'the customer API keeps no-store');
  db.close();
});

test('the capability config reports registration state without personal data, cookies or write methods', async () => {
  for (const value of [undefined, '', 'false', 'TRUE', '1', 'true ']) {
    const { env, db } = createEnv();
    if (value === undefined) delete env.CUSTOMER_REGISTRATION_ENABLED; else env.CUSTOMER_REGISTRATION_ENABLED = value;
    const response = await worker.fetch(customerRequest('/api/customer/config'), env);
    assert.equal(response.status, 200, JSON.stringify(value));
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.match(response.headers.get('Content-Type') || '', /^application\/json; charset=utf-8$/);
    assert.equal(response.headers.getSetCookie ? response.headers.getSetCookie().length : 0, 0, 'config sets no cookie');
    const body = await response.json();
    assert.deepEqual(Object.keys(body).sort(), ['languages', 'registrationEnabled', 'termsVersion']);
    assert.equal(body.registrationEnabled, false, JSON.stringify(value));
    // Config advertises the version registration would record, which is the published row, never the draft name.
    assert.equal(body.termsVersion, TEST_TERMS_VERSION);
    assert.deepEqual(body.languages, ['fa', 'en']);
    assert.equal('csrfToken' in body, false);
    assert.equal(/@example\.test/.test(JSON.stringify(body)), false, 'config carries no account data');
    db.close();
  }
  {
    const { env, db } = createEnv({ environment: 'production' });
    const response = await worker.fetch(customerRequest('/api/customer/config'), env);
    assert.equal(response.status, 200, 'flags not ENVIRONMENT govern the capability response');
    assert.equal((await response.json()).registrationEnabled, true);
    const post = await worker.fetch(customerRequest('/api/customer/config', { method: 'POST', body: {} }), env);
    assert.equal(post.status, 404, 'config is GET-only');
    db.close();
  }
  {
    // Nothing published yet — the state production is in — and config says so instead of inventing the draft name,
    // so the account documents hide the affordance rather than promise a consent record that cannot be made.
    const { env, db } = createEnv({ terms: false });
    const response = await worker.fetch(customerRequest('/api/customer/config'), env);
    assert.equal(response.status, 200, 'the publication gate is a registration rule, not a reason to break config');
    assert.equal((await response.json()).termsVersion, null);
    db.close();
  }
  {
    const { env, db } = createEnv({ email: false });
    const response = await worker.fetch(customerRequest('/api/customer/config'), env);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).registrationEnabled, false, 'registration additionally needs the email lifecycle');
    db.close();
  }
  {
    const { env, db } = createEnv({ enabled: false });
    assert.equal((await worker.fetch(customerRequest('/api/customer/config'), env)).status, 404, 'the auth gate hides config');
    assert.equal((await worker.fetch(customerRequest('/api/customer/config', { method: 'POST', body: {} }), env)).status, 404);
    db.close();
  }
});

test('rendered customer emails carry English and Persian copy with the canonical link unchanged', async () => {
  const { env, db } = createEnv();
  env.CUSTOMER_EMAIL_ORIGIN = 'https://api.zarbang.test';
  const token = 'a'.repeat(43);
  const verify = renderEmailMessage(env, { purpose: 'verify_email', email: 'bilingual@example.test', rawToken: token });
  assert.ok(verify.subject.includes('Verify your Zarbang account'));
  assert.ok(verify.subject.includes('تأیید حساب زربانگ'));
  assert.equal(verify.link, 'https://api.zarbang.test/account/verify#token=' + token);
  assert.ok(verify.body.includes('Open this link to activate your account:'));
  assert.ok(verify.body.includes('برای فعال کردن حساب، این پیوند را باز کنید:'));
  assert.ok(verify.body.includes(verify.link));
  const reset = renderEmailMessage(env, { purpose: 'password_reset', email: 'bilingual@example.test', rawToken: token });
  assert.ok(reset.subject.includes('Reset your Zarbang password'));
  assert.ok(reset.subject.includes('بازیابی گذرواژهٔ زربانگ'));
  assert.equal(reset.link, 'https://api.zarbang.test/account/reset#token=' + token);
  assert.ok(reset.body.includes('This link expires in 30 minutes:'));
  assert.ok(reset.body.includes('این پیوند ۳۰ دقیقه معتبر است:'));
  assert.ok(reset.body.includes(reset.link));
  const changed = renderPasswordChangedMessage(env, { email: 'bilingual@example.test' });
  assert.ok(changed.subject.includes('Your Zarbang password changed'));
  assert.ok(changed.subject.includes('گذرواژهٔ زربانگ تغییر کرد'));
  assert.equal(changed.link, 'https://api.zarbang.test/account/');
  assert.ok(changed.body.includes('If this was not you, secure your account.'));
  assert.ok(changed.body.includes('حساب خود را ایمن کنید'));
  assert.equal(changed.body.includes(token), false, 'the change notice carries no token');
  db.close();
});

test('account page assets are CSP-safe, token-in-fragment only, and never submit on load', async () => {
  const dir = new URL('../worker/_public/account/', import.meta.url);
  const html = await readFile(new URL('index.html', dir), 'utf8');
  const js = await readFile(new URL('account.js', dir), 'utf8');
  const css = await readFile(new URL('account.css', dir), 'utf8');
  for (const [name, text] of [['index.html', html], ['account.js', js], ['account.css', css]]) {
    assert.notEqual(text.charCodeAt(0), 0xFEFF, name + ' must be UTF-8 without BOM');
    assert.ok(text.length > 0, name + ' must not be empty');
  }
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/i.test(html), false, 'no inline scripts');
  assert.equal(/\son[a-z]+\s*=/i.test(html), false, 'no inline event handlers');
  assert.equal(/javascript:/i.test(html), false, 'no javascript: URLs');
  assert.match(html, /<link[^>]+href="\/account\/account\.css"/);
  assert.match(html, /<script[^>]+src="\/account\/account\.js"[^>]*defer/i);
  assert.match(html, /<meta[^>]+name="robots"[^>]+content="noindex, nofollow"/i);
  assert.match(html, /<form id="verify-form" hidden/, 'the verify form must start hidden so nothing posts until JS + a click');
  assert.match(html, /<form id="reset-form" hidden/);

  assert.ok((js.match(/method:\s*'POST'/g) || []).length >= 1, 'the token submission must use POST');
  assert.ok((js.match(/\bpost\(/g) || []).length >= 2, 'both the confirm and reset flows go through the POST helper');
  assert.match(js, /history\.replaceState/, 'the fragment token is stripped from the URL');
  assert.match(js, /verify-email\/confirm/);
  assert.match(js, /password\/reset/);
  assert.equal(/innerHTML/.test(js), false, 'the page must not use innerHTML');
  assert.equal(/fetch\([^)]*[?#][^)]*token/i.test(js), false, 'the token must never be placed in a GET/query URL');
  assert.match(css, /\.acct-card/);
});

test('every account document is RTL Persian, CSP-safe, and free of browser-side token or credential storage', async () => {
  const dir = new URL('../worker/_public/account/', import.meta.url);
  const files = {};
  for (const name of ['index.html', 'auth.html', 'dashboard.html', 'account.js', 'auth.js', 'dashboard.js', 'account.css']) {
    const raw = await readFile(new URL(name, dir));
    assert.notEqual(raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF, true, name + ' must be UTF-8 without BOM');
    assert.ok(raw.length > 0, name + ' must not be empty');
    files[name] = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  }

  for (const [name, html] of Object.entries(files)) {
    if (!name.endsWith('.html')) continue;
    assert.match(html, /<html lang="fa" dir="rtl">/, name + ' is the Persian RTL customer surface');
    assert.match(html, /<meta charset="utf-8">/);
    assert.match(html, /<meta[^>]+name="robots"[^>]+content="noindex, nofollow"/i, name + ' must stay out of search');
    assert.match(html, /<meta[^>]+name="referrer"[^>]+content="no-referrer"/i, name + ' must not leak the URL to third parties');
    assert.match(html, /<a class="skip-link"/, name + ' needs a keyboard skip target');
    assert.match(html, /class="brand"/, name + ' carries Zarbang branding');
    assert.match(html, /https:\/\/zarbang\.ir\//, name + ' navigates back to the public site');
    if (/<input/.test(html)) {
      assert.match(html, /<label>/, name + ' wraps every field in a real label');
      // The delivery form needs a multi-line address and note, so a field is an input, a textarea or a select.
      const fields = (html.match(/<(input|textarea|select)\b/g) || []).length;
      assert.equal(fields, (html.match(/<label>/g) || []).length, name + ' has one label per field');
    }
    assert.equal(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/i.test(html), false, name + ' must have no inline scripts');
    assert.equal(/<style[\s>]/i.test(html), false, name + ' must have no inline styles');
    assert.equal(/\son[a-z]+\s*=/i.test(html), false, name + ' must have no inline event handlers');
    assert.equal(/javascript:/i.test(html), false, name + ' must have no javascript: URLs');
    assert.equal(/style\s*=\s*"/i.test(html), false, name + ' must keep presentation in the stylesheet for the strict CSP');
    assert.match(html, /<link rel="stylesheet" href="\/account\/account\.css">/);
    const pageScript = name === 'index.html' ? 'account' : name.replace('.html', '');
    assert.deepEqual(html.match(/<script src="\/account\/[a-z0-9]+\.js" defer><\/script>/g) || [], [
      '<script src="/account/i18n.js" defer></script>',
      '<script src="/account/' + pageScript + '.js" defer></script>'
    ], name + ' loads the shared language layer then exactly its own deferred script');
  }

  for (const [name, source] of Object.entries(files)) {
    if (!name.endsWith('.js')) continue;
    // The header comments deliberately name the mechanisms the code forbids, so the negative scans run on code.
    const js = stripJs(source);
    assert.equal(/innerHTML|outerHTML|document\.write/.test(js), false, name + ' must never parse markup');
    assert.equal(/localStorage|sessionStorage|indexedDB/.test(js), false, name + ' must not store anything client-side');
    assert.equal(/document\.cookie/.test(js), false, name + ' must not read or write cookies from script');
    assert.equal(/eval\(|new Function\(/.test(js), false, name + ' must not evaluate strings');
    assert.match(js, /credentials:\s*'same-origin'/);
    assert.match(js, /'X-CSRF-Token'/, name + ' echoes the CSRF token on every state change');
    assert.equal(/fetch\([^)]*[?#]/.test(js), false, name + ' must never put a query or fragment in a fetch URL');
    assert.equal(/method:\s*'GET'[^}]*body/i.test(js), false, name + ' must not send a body on GET');
    assert.equal(/\bfetch\(\s*'\/api\/customer\/(register|login|logout|password|sessions|verify-email)/.test(js), false,
      name + ' must route every state change through the CSRF-carrying POST helper');
  }

  // Only the token document may touch the fragment; the entry and dashboard never see a one-time code.
  assert.match(files['account.js'], /location\.hash/);
  for (const name of ['auth.js', 'dashboard.js']) {
    assert.equal(/location\.hash|#token|fragment/.test(stripJs(files[name])), false, name + ' must never handle a link token');
  }
  assert.match(files['auth.js'], /\/api\/customer\/register/);
  assert.match(files['auth.js'], /\/api\/customer\/login/);
  assert.match(files['auth.js'], /verify-email\/request/);
  assert.match(files['auth.js'], /password\/forgot/);
  assert.match(files['dashboard.js'], /\/api\/customer\/me/);
  assert.match(files['dashboard.js'], /\/api\/customer\/sessions/);
  assert.match(files['dashboard.js'], /sessions\/revoke/);
  assert.match(files['dashboard.js'], /logout-all/);
  // Server wording is never surfaced: each script maps a status to its own Persian text.
  for (const name of ['auth.js', 'dashboard.js', 'account.js']) {
    assert.match(files[name], /\b40[13]\b:/, name + ' localizes by status instead of echoing the API error');
    assert.equal(/textContent\s*=\s*(error|e)\.message/.test(files[name]), false, name + ' must not render raw error messages');
  }
  for (const name of ['index.html', 'auth.html', 'dashboard.html']) {
    assert.equal(/[A-Za-z]{3}( [A-Za-z]{3,}){4,}/.test(files[name].replace(/<[^>]+>|https:\/\/[^"'\s]+|\/account\/[a-z.]+/g, ' ')), false,
      name + ' must not contain an English sentence');
  }

  assert.match(files['account.css'], /\.acct-card/);
  assert.match(files['account.css'], /--night:\s*#101318/, 'the account design reuses the public Zarbang palette');
  assert.equal(/@import|https?:\/\/fonts|url\((?!data:)/.test(files['account.css']), false, 'no remote fonts or CSS imports under the strict CSP');
  // Field-level validity is announced, and every rule the stylesheet styles is something the scripts actually set.
  assert.match(files['auth.js'], /setAttribute\('aria-invalid'/);
  assert.match(files['account.js'], /setAttribute\('aria-invalid'/);
  assert.match(files['account.css'], /input\[aria-invalid="true"\]/);
  for (const name of ['account.css', 'account.js', 'auth.js', 'dashboard.js']) {
    for (const selector of ['.field-head', '.field-label', '.reveal', '.notice-ok']) {
      assert.equal(new RegExp(selector.replace(/[.\\]/g, '\\$&') + '\\b').test(files[name]), false,
        name + ' must not keep the unused ' + selector + ' design surface');
    }
  }
});

test('the login view reaches the resend screen and resend success is announced', async () => {
  const dir = new URL('../worker/_public/account/', import.meta.url);
  const html = await readFile(new URL('auth.html', dir), 'utf8');
  // A customer who leaves the post-registration screen must still find resend from sign-in rather than only by URL.
  assert.match(html, /<form id="login-view"[\s\S]*?href="\/account\/pending"[\s\S]*?<\/form>/,
    'the login view must link to /account/pending');
  assert.match(html, /<p class="notice-info" id="auth-notice" role="status" hidden><\/p>/,
    'the resend confirmation must be a live region');
});

test('one device session can be ended without signing the current device out', async () => {
  const { env, db } = createEnv();
  const email = 'revoke@example.test';
  await register(env, email, customerPassword);
  activate(db, email);
  const mine = await login(env, email, customerPassword, '198.51.100.31');
  const other = await login(env, email, customerPassword, '198.51.100.32');
  const mineCookies = combineCookies(mine.sessionCookie, mine.csrfCookie);
  const listed = await worker.fetch(customerRequest('/api/customer/sessions', { cookie: mineCookies }), env);
  const foreign = (await listed.json()).sessions.find((row) => row.current === false);
  assert.ok(foreign, 'the second device appears as another session');

  const before = auditCount(db, 'customer.session.revoke');
  const revoked = await worker.fetch(customerRequest('/api/customer/sessions/revoke', {
    method: 'POST', body: { sessionId: foreign.id }, cookie: mineCookies, csrf: mine.csrfToken
  }), env);
  assert.equal(revoked.status, 200);
  assert.equal(auditCount(db, 'customer.session.revoke'), before + 1, 'the action is audited without personal data');
  assert.equal((await worker.fetch(customerRequest('/api/customer/me', { cookie: other.sessionCookie }), env)).status, 401,
    'the targeted device is signed out');
  assert.equal((await worker.fetch(customerRequest('/api/customer/me', { cookie: mine.sessionCookie }), env)).status, 200,
    'the caller stays signed in and keeps its own session row');
  const remaining = (await (await worker.fetch(customerRequest('/api/customer/sessions', { cookie: mineCookies }), env)).json()).sessions;
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].current, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_sessions WHERE revoked_at IS NOT NULL').get().count, 1);

  // Ending the session in use is refused: only /logout clears the cookie, and a self-revoke would leave a live
  // cookie pointing at a revoked row.
  const self = await worker.fetch(customerRequest('/api/customer/sessions/revoke', {
    method: 'POST', body: { sessionId: remaining[0].id }, cookie: mineCookies, csrf: mine.csrfToken
  }), env);
  assert.equal(self.status, 400);
  assert.equal((await worker.fetch(customerRequest('/api/customer/me', { cookie: mine.sessionCookie }), env)).status, 200);

  for (const body of [{ sessionId: 'no-such-session' }, { sessionId: '' }, { sessionId: 'a'.repeat(200) }, {}, { sessionId: 42 }, { sessionId: { nested: true } }]) {
    const response = await worker.fetch(customerRequest('/api/customer/sessions/revoke', {
      method: 'POST', body, cookie: mineCookies, csrf: mine.csrfToken
    }), env);
    assert.ok(response.status === 400 || response.status === 404, JSON.stringify(body) + ' returned ' + response.status);
    assert.notEqual(response.status, 500);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_sessions WHERE revoked_at IS NOT NULL').get().count, 1,
    'no rejected attempt touched a session row');

  const noCsrf = await worker.fetch(customerRequest('/api/customer/sessions/revoke', { method: 'POST', body: { sessionId: foreign.id }, cookie: mineCookies }), env);
  assert.equal(noCsrf.status, 403, 'a state change without the CSRF header is refused');
  const wrongOrigin = await worker.fetch(customerRequest('/api/customer/sessions/revoke', {
    method: 'POST', origin: 'https://evil.example', body: { sessionId: foreign.id }, cookie: mineCookies, csrf: mine.csrfToken
  }), env);
  assert.equal(wrongOrigin.status, 403, 'an off-site Origin is refused before any lookup');
  const anonymous = await worker.fetch(customerRequest('/api/customer/sessions/revoke', { method: 'POST', body: { sessionId: foreign.id }, cookie: mine.csrfCookie, csrf: mine.csrfToken }), env);
  assert.equal(anonymous.status, 401, 'a valid CSRF pair with no session cookie still cannot revoke anything');
  const viaGet = await worker.fetch(customerRequest('/api/customer/sessions/revoke', { cookie: mineCookies }), env);
  assert.equal(viaGet.status, 404, 'the revocation is POST-only');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_sessions WHERE revoked_at IS NOT NULL').get().count, 1);
  db.close();
});

test('one customer can never end another customer’s session', async () => {
  const { env, db } = createEnv();
  const addresses = ['owner-a@example.test', 'owner-b@example.test'];
  for (const address of addresses) {
    await register(env, address, customerPassword);
    activate(db, address);
  }
  const a = await login(env, addresses[0], customerPassword, '198.51.100.41');
  const aOther = await login(env, addresses[0], customerPassword, '198.51.100.42');
  const b = await login(env, addresses[1], customerPassword, '198.51.100.43');
  const bCookies = combineCookies(b.sessionCookie, b.csrfCookie);
  const bSession = (await (await worker.fetch(customerRequest('/api/customer/sessions', { cookie: bCookies }), env)).json()).sessions[0];
  assert.ok(bSession.current, 'customer B is looking at its own current session');

  const aCookies = combineCookies(a.sessionCookie, a.csrfCookie);
  const attack = await worker.fetch(customerRequest('/api/customer/sessions/revoke', {
    method: 'POST', body: { sessionId: bSession.id }, cookie: aCookies, csrf: a.csrfToken
  }), env);
  assert.equal(attack.status, 404, 'a foreign session id is indistinguishable from a missing one');
  assert.equal((await attack.json()).error, 'Session not found');
  assert.equal((await worker.fetch(customerRequest('/api/customer/me', { cookie: b.sessionCookie }), env)).status, 200,
    'customer B stays signed in');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_sessions WHERE revoked_at IS NOT NULL').get().count, 0);
  assert.equal(auditCount(db, 'customer.session.revoke'), 0, 'a failed revoke writes no audit entry');

  // The customer-scoped path still works for the owner of the other device.
  const listed = await worker.fetch(customerRequest('/api/customer/sessions', { cookie: aCookies }), env);
  const ownForeign = (await listed.json()).sessions.find((row) => row.current === false);
  assert.ok(ownForeign, 'A sees its own second device');
  assert.equal((await worker.fetch(customerRequest('/api/customer/sessions/revoke', {
    method: 'POST', body: { sessionId: ownForeign.id }, cookie: aCookies, csrf: a.csrfToken
  }), env)).status, 200);
  assert.equal(auditCount(db, 'customer.session.revoke'), 1);
  assert.equal((await worker.fetch(customerRequest('/api/customer/me', { cookie: aOther.sessionCookie }), env)).status, 401);
  assert.equal((await worker.fetch(customerRequest('/api/customer/me', { cookie: b.sessionCookie }), env)).status, 200,
    'revoking one of A’s devices never reaches B');
  db.close();
});

test('the session revoke route stays behind every customer feature gate', async () => {
  for (const environment of ['local', 'production']) {
    // Closed first: any non-'true' CUSTOMER_AUTH_ENABLED makes the route invisible, in either environment.
    for (const value of [undefined, '', 'false', 'TRUE', '1', 'true ']) {
      const { env, db } = createEnv({ environment });
      env.CUSTOMER_AUTH_ENABLED = value;
      const response = await worker.fetch(customerRequest('/api/customer/sessions/revoke', {
        method: 'POST', body: { sessionId: 'anything' }, origin: root
      }), env);
      assert.equal(response.status, 404, `${environment}:${JSON.stringify(value)}`);
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_sessions').get().count, 0);
      db.close();
    }
    // Then open-but-unauthorized: enabling the flag exposes the route, it does not authorize a caller. Origin,
    // CSRF and a live session still have to line up, so activation cannot weaken the state-change checks.
    const { env, db } = createEnv({ environment });
    const noCsrf = await worker.fetch(customerRequest('/api/customer/sessions/revoke', { method: 'POST', body: { sessionId: 'anything' }, origin: root }), env);
    assert.equal(noCsrf.status, 403, environment + ': a double-submit token is required');
    const csrf = await issueCsrf(env);
    const crossOrigin = await worker.fetch(customerRequest('/api/customer/sessions/revoke', {
      method: 'POST', body: { sessionId: 'anything' }, origin: 'https://evil.example', cookie: csrf.cookie, csrf: csrf.token
    }), env);
    assert.equal(crossOrigin.status, 403, environment + ': cross-origin revoke is refused');
    const anon = await worker.fetch(customerRequest('/api/customer/sessions/revoke', {
      method: 'POST', body: { sessionId: 'anything' }, origin: root, cookie: csrf.cookie, csrf: csrf.token
    }), env);
    assert.equal(anon.status, 401, environment + ': an enabled route still needs a customer session');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_sessions').get().count, 0);
    db.close();
  }
});

test('each account script only touches ids its own document defines, and no id is duplicated', async () => {
  const dir = new URL('../worker/_public/account/', import.meta.url);
  const pairs = [['index.html', 'account.js'], ['auth.html', 'auth.js'], ['dashboard.html', 'dashboard.js']];
  for (const [docName, jsName] of pairs) {
    const html = await readFile(new URL(docName, dir), 'utf8');
    const js = stripJs(await readFile(new URL(jsName, dir), 'utf8'));
    const ids = (html.match(/\bid="[^"]+"/g) || []).map((m) => m.slice(4, -1));
    const dupes = ids.filter((id, index) => ids.indexOf(id) !== index);
    assert.deepEqual(dupes, [], docName + ' must not repeat an id');
    assert.ok(ids.length > 0, docName + ' must carry the hooks its script needs');
    const used = new Set();
    for (const re of [/\$\('([^']+)'\)/g, /getElementById\('([^']+)'\)/g]) {
      for (const m of js.matchAll(re)) used.add(m[1]);
    }
    const missing = Array.from(used).filter((id) => !ids.includes(id));
    assert.deepEqual(missing, [], jsName + ' looks up ids absent from ' + docName);
    // Regions are named, and every reference points at an id the document actually has.
    assert.ok((html.match(/aria-labelledby="[^"]+"/g) || []).length > 0, docName + ' must label its regions');
    for (const ref of html.match(/aria-labelledby="[^"]+"/g) || []) {
      assert.ok(ids.includes(ref.slice(17, -1)), docName + ' references an unknown aria-labelledby target');
    }
    for (const ref of html.match(/href="#[^"]+"/g) || []) {
      assert.ok(ids.includes(ref.slice(7, -1)), docName + ' has a fragment link to a missing id');
    }
  }
});

// ---------------------------------------------------------------------------
// Phase A.2 follow-up regression coverage (Findings 3-10). Local-SQLite evidence only.
// ---------------------------------------------------------------------------

test('Finding 3: concurrent token issuance for one purpose leaves exactly one live token', async () => {
  const { env, db } = createEnv();
  const id = 'atomic-issue-' + randomBytes(6).toString('hex');
  db.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, email_verified_at, created_at, updated_at, last_login_at)
    VALUES (?, ?, 'hash', 'active', ?, 1, 1, NULL)`).run(id, (id + '@example.test'), Date.now());
  await Promise.all([1, 2, 3, 4, 5].map(() => issueEmailToken(env, { customerId: id, purpose: 'verify_email', ttlMs: HOUR })));
  assert.equal(openEmailTokens(db, { customerId: id, purpose: 'verify_email' }).length, 1, 'supersede+insert is atomic: one live token survives');
  const total = db.prepare("SELECT COUNT(*) AS count FROM customer_email_tokens WHERE customer_id = ? AND purpose = 'verify_email'").get(id).count;
  assert.equal(total, 5, 'every issued row exists but four were superseded');
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM customer_email_tokens WHERE customer_id = ? AND consumed_by = 'superseded'").get(id).count, 4);
  db.close();
});

test('Finding 3: a completed reset supersedes other recovery tokens but never a later fresh reset', async () => {
  const { env, db } = createEnv();
  const email = 'reset-then-new@example.test';
  await activateViaEmail(env, email);
  const id = customerIdOf(db, email);
  const first = await resetTokenFor(env, email, '198.51.100.160');
  assert.equal((await reset(env, first, 'reset-completed-pass', '198.51.100.161')).status, 200);
  // A genuinely new reset requested AFTER the completed one must remain usable.
  const later = await resetTokenFor(env, email, '198.51.100.162');
  assert.equal(openEmailTokens(db, { customerId: id, purpose: 'password_reset' }).length, 1, 'only the newest recovery link is live');
  assert.equal((await reset(env, later, 'later-fresh-pass', '198.51.100.163')).status, 200, 'the post-reset link still works');
  db.close();
});

test('Finding 4: a message whose token was consumed or expired is retired and never delivered', async () => {
  const { env, db } = createEnv();
  const email = 'dead-token-drain@example.test';
  const { response } = await register(env, email, customerPassword);
  assert.equal(response.status, 200);
  const row = outboxRows(db, 'verify_email')[0];
  assert.ok(row.token_hash, 'the queued message records the token hash it carries');
  // Consume the underlying token out from under the still-queued message, then drain.
  db.prepare('UPDATE customer_email_tokens SET consumed_at = ?, consumed_by = ?').run(Date.now(), 'manual');
  const result = await processCustomerEmailOutbox(env);
  assert.equal(result.delivered, 0, 'a message with a dead token is never delivered');
  const after = db.prepare('SELECT status FROM customer_email_outbox WHERE id = ?').get(row.id);
  assert.equal(after.status, 'expired', 'the dead-token message is retired');
  assert.equal(env.CUSTOMER_EMAIL_TEST_SINK.filter((e) => e.template === 'verify_email').length, 0);
  db.close();
});

test('Finding 4: a stale processing row past the max age expires even with a live token', async () => {
  const { env, db } = createEnv();
  const email = 'stale-processing@example.test';
  await register(env, email, customerPassword);
  const row = outboxRows(db, 'verify_email')[0];
  db.prepare("UPDATE customer_email_outbox SET status = 'processing', created_at = ?, lease_until = ?").run(Date.now() - 25 * HOUR, Date.now() - 1);
  const result = await processCustomerEmailOutbox(env);
  assert.equal(result.delivered, 0);
  assert.equal(db.prepare('SELECT status FROM customer_email_outbox WHERE id = ?').get(row.id).status, 'expired');
  db.close();
});

test('Finding 5: verify-request and forgot give a uniform response for known and unknown addresses', async () => {
  const { env, db } = createEnv();
  await activateViaEmail(env, 'uniform@example.test');
  const known = await resendVerify(env, 'uniform@example.test', '198.51.100.170');
  const unknown = await resendVerify(env, 'ghost@example.test', '198.51.100.171');
  assert.equal(known.status, 200);
  assert.equal(unknown.status, 200);
  assert.deepEqual(await known.json(), await unknown.json(), 'the body must not reveal existence');
  const forgotKnown = await forgot(env, 'uniform@example.test', '198.51.100.172');
  const forgotUnknown = await forgot(env, 'ghost2@example.test', '198.51.100.173');
  assert.equal(forgotKnown.status, 200);
  assert.equal(forgotUnknown.status, 200);
  assert.deepEqual(await forgotKnown.json(), await forgotUnknown.json());
  db.close();
});

test('Finding 7: email verification can never activate a suspended account or consume its token', async () => {
  const { env, db } = createEnv();
  const email = 'suspended-verify@example.test';
  await register(env, email, customerPassword);
  const id = customerIdOf(db, email);
  const token = await verifyToken(env);
  db.prepare("UPDATE customers SET status = 'suspended' WHERE id = ?").run(id);
  assert.equal((await confirmVerify(env, token, '198.51.100.180')).status, 400, 'a suspended account refuses verification');
  assert.equal(db.prepare('SELECT status FROM customers WHERE id = ?').get(id).status, 'suspended', 'the account stays suspended');
  assert.equal(openEmailTokens(db, { customerId: id, purpose: 'verify_email' }).length, 1, 'the token is left unconsumed by the refused claim');
  assert.equal(auditCount(db, 'customer.verify_email'), 0, 'no activation is audited');
  db.close();
});

test('Finding 7: a lost dependent activation never reports success even though the claim won', async () => {
  const { env, db } = createEnv();
  const email = 'verify-lost-update@example.test';
  await register(env, email, customerPassword);
  const id = customerIdOf(db, email);
  const token = await verifyToken(env);
  // Race the claim away: suspend the account right before confirm so the guarded claim cannot win for it.
  db.prepare("UPDATE customers SET status = 'suspended' WHERE id = ?").run(id);
  const response = await confirmVerify(env, token, '198.51.100.181');
  assert.equal(response.status, 400, 'the endpoint must not return active for a non-activating claim');
  assert.equal(db.prepare('SELECT status FROM customers WHERE id = ?').get(id).status, 'suspended');
  db.close();
});

test('Finding 9: an active-but-unverified account cannot log in or load a session', async () => {
  const { env, db } = createEnv();
  const email = 'legacy-active@example.test';
  // Create a legacy active+unverified row directly via INSERT (the UPDATE trigger does not guard inserts).
  db.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, email_verified_at, created_at, updated_at, last_login_at)
    VALUES ('legacy-1', ?, ?, 'active', NULL, 1, 1, NULL)`).run(email, (await hashCustomerPassword(env, customerPassword)));
  const attempt = await login(env, email, customerPassword, '198.51.100.190');
  assert.equal(attempt.response.status, 401, 'a legacy unverified active account is refused at login');
  assert.deepEqual(await attempt.response.json(), { error: 'Invalid email or password' });
  db.close();
});

test('Finding 10: the /account/ page is served only while the auth and email flags are live', async () => {
  const { env, db } = createEnv();
  await register(env, 'gated@example.test', customerPassword);
  const base = { ...env, ...stubAssets() };
  assert.equal((await worker.fetch(new Request(root + '/account/'), base)).status, 200, 'live flags serve the page');
  const emailOff = { ...base, CUSTOMER_EMAIL_ENABLED: undefined };
  assert.equal((await worker.fetch(new Request(root + '/account/'), emailOff)).status, 404, 'disabling email hides the page');
  const authOff = { ...base, CUSTOMER_AUTH_ENABLED: undefined };
  assert.equal((await worker.fetch(new Request(root + '/account/'), authOff)).status, 404, 'disabling auth hides the page');
  // ENVIRONMENT no longer participates in the gate. The same flags show the same page in either environment,
  // which is exactly why production activation is a configuration decision the owner controls rather than a code
  // change; production is hidden today because its flags are unset, not because the code refuses it.
  const productionLive = { ...base, ENVIRONMENT: 'production' };
  assert.equal((await worker.fetch(new Request(root + '/account/'), productionLive)).status, 200, 'the gate reads flags, not ENVIRONMENT');
  const productionOff = { ...productionLive, CUSTOMER_EMAIL_ENABLED: undefined };
  assert.equal((await worker.fetch(new Request(root + '/account/'), productionOff)).status, 404, 'an unflagged production stays hidden');
  // Every route and asset obeys the same gate, so no screen can appear without a live service behind it.
  const all = ACCOUNT_VIEWS.concat(ACCOUNT_ASSETS);
  const probe = async (path, cfg) => (await worker.fetch(new Request(root + path), cfg)).status;
  for (const [label, cfg] of [['email-off', emailOff], ['auth-off', authOff], ['production-email-off', productionOff]]) {
    for (const path of all) assert.equal(await probe(path, cfg), 404, `${label} must hide ${path}`);
  }
  for (const path of all) assert.equal(await probe(path, productionLive), 200, `live flags serve ${path} in any environment`);
  // A malformed flag value is disabled, never "truthy": this is what stops a half-set environment half-opening.
  for (const value of ['', 'false', 'FALSE', 'True', '1', 'yes', 'true ', ' true', '0', true]) {
    for (const path of all) assert.equal(await probe(path, { ...base, CUSTOMER_EMAIL_ENABLED: value }), 404, `${JSON.stringify(value)} must hide ${path}`);
  }
  db.close();
});

test('the customer flag predicates are exact-match and layered', async () => {
  const { env, db } = createEnv();
  for (const value of ['', 'false', 'FALSE', 'True', '1', 'yes', 'true ', ' true', '0', 'null', true, 1, null, undefined]) {
    assert.equal(customerEmailEnabled({ CUSTOMER_EMAIL_ENABLED: value }), false, JSON.stringify(value) + ' is not enabled');
    assert.equal(customerSurfaceLive({ CUSTOMER_AUTH_ENABLED: value, CUSTOMER_EMAIL_ENABLED: 'true' }), false, JSON.stringify(value) + ' is not auth');
    assert.equal(customerRegistrationEnabled({ CUSTOMER_AUTH_ENABLED: 'true', CUSTOMER_EMAIL_ENABLED: 'true', CUSTOMER_REGISTRATION_ENABLED: value }), false, JSON.stringify(value) + ' is not registration');
  }
  assert.equal(customerSurfaceLive(env), true);
  assert.equal(customerRegistrationEnabled(env), true);
  // Registration is never reachable on its own: it needs auth and email as well, so the combinations that could
  // strand an unverifiable account are all false.
  assert.equal(customerRegistrationEnabled({ CUSTOMER_REGISTRATION_ENABLED: 'true' }), false);
  assert.equal(customerRegistrationEnabled({ CUSTOMER_AUTH_ENABLED: 'true', CUSTOMER_REGISTRATION_ENABLED: 'true' }), false);
  assert.equal(customerRegistrationEnabled({ CUSTOMER_EMAIL_ENABLED: 'true', CUSTOMER_REGISTRATION_ENABLED: 'true' }), false);
  assert.equal(customerSurfaceLive({ CUSTOMER_AUTH_ENABLED: 'true' }), false);
  assert.equal(customerSurfaceLive({ CUSTOMER_EMAIL_ENABLED: 'true' }), false);
  assert.equal(customerSurfaceLive({ CUSTOMER_AUTH_ENABLED: 'true', CUSTOMER_EMAIL_ENABLED: 'true', ENVIRONMENT: 'production' }), true,
    'ENVIRONMENT has no influence on the predicates');
  assert.deepEqual(EMAIL_OUTBOX_POLICY.batch, 25);
  db.close();
});

// Every customer throttle and the sign-up quota are keyed on the client address, so an environment that is not
// local development must supply one. Silently bucketing every real visitor as 'local-development' would merge
// them into a single shared lock, so the request is refused instead — a missing header cannot be turned into an
// account-wide denial of service, and it cannot be used to dodge a per-address limit either.
test('a missing client address fails closed outside local development', async () => {
  const paths = [['POST', '/api/customer/register', { email: 'no-ip@example.test', password: customerPassword, termsAccepted: true }],
    ['POST', '/api/customer/login', { email: 'no-ip@example.test', password: customerPassword }],
    ['POST', '/api/customer/verify-email/request', { email: 'no-ip@example.test' }],
    ['POST', '/api/customer/password/forgot', { email: 'no-ip@example.test' }],
    ['POST', '/api/customer/password/reset', { token: 'x'.repeat(40), password: customerPassword }]];
  for (const environment of ['production', undefined]) {
    const { env, db } = createEnv({ environment });
    if (environment === undefined) delete env.ENVIRONMENT;
    for (const [method, path, body] of paths) {
      const csrf = await issueCsrf(env);
      const response = await worker.fetch(customerRequest(path, {
        method, body, origin: root, cookie: csrf.cookie, csrf: csrf.token
      }), env);
      assert.equal(response.status, 503, `${String(environment)}: ${path} must refuse an unidentifiable client`);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 0, 'no account is created without an address');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customer_rate_limits').get().count, 0, 'no throttle bucket is invented');
    db.close();
  }
  // Local development keeps its single synthetic bucket, which is the whole point of the fallback.
  const { env, db } = createEnv({ environment: 'local' });
  const localCsrf = await issueCsrf(env);
  const noIp = await worker.fetch(customerRequest('/api/customer/register', {
    method: 'POST', body: { email: 'local-no-ip@example.test', password: customerPassword, termsAccepted: true },
    origin: root, cookie: localCsrf.cookie, csrf: localCsrf.token
  }), env);
  assert.equal(noIp.status, 200, 'local development may omit the header');
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM customers WHERE email_normalized = 'local-no-ip@example.test'").get().count, 1);
  db.close();
});

// Mobile operators that hand many subscribers one exit address need the daily cap raisable without a code
// deploy. The override is bounded and fails toward the conservative default, so a typo can never remove the limit.
test('the per-address sign-up cap honours a bounded operator override', async () => {
  const inserts = 8;
  // expected = min(effective limit, inserts). Anything outside "string holding 1..50" resolves to the default of 5,
  // which is what makes a mistyped override safe: it tightens or ignores rather than opening the quota.
  const cases = [['2', 2], ['5', 5], ['7', 7], ['12', inserts], ['50', inserts],
    ['51', 5], ['9999', 5], ['0', 5], ['-4', 5], ['1.5', 5], ['', 5], ['  ', 5], ['many', 5],
    [undefined, 5], [null, 5], [true, 5], [7, 5]];
  for (const [value, expected] of cases) {
    const { env, db } = createEnv();
    if (value === undefined) delete env.CUSTOMER_SIGNUP_LIMIT; else env.CUSTOMER_SIGNUP_LIMIT = value;
    let accepted = 0;
    let blocked = 0;
    for (let i = 0; i < inserts; i += 1) {
      const response = (await register(env, 'quota-' + i + '@example.test', customerPassword, '198.51.100.77')).response;
      if (response.status === 200) accepted += 1;
      else if (response.status === 429) blocked += 1;
      else assert.fail('unexpected status ' + response.status + ' for ' + JSON.stringify(value));
    }
    assert.equal(accepted, expected, 'CUSTOMER_SIGNUP_LIMIT=' + JSON.stringify(value) + ' accepted ' + accepted);
    assert.equal(accepted + blocked, inserts, 'every attempt is either admitted or rate-limited');
    if (expected < inserts) {
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM customers WHERE email_normalized LIKE 'quota-%@example.test'").get().count, expected);
    }
    db.close();
  }
});

test('Finding 6: the email ring is independent of the payment credential ring', async () => {
  const { env, db } = createEnv();
  const email = 'ring-isolation@example.test';
  await register(env, email, customerPassword);
  const row = outboxRows(db, 'verify_email')[0];
  assert.equal(row.encryption_key_version, 'v1');
  // The message must decrypt with the EMAIL ring and refuse the CREDENTIAL ring, proving the domains are separate.
  const message = await decryptEmailPayload(env, row);
  assert.ok(message.link.includes('#token='));
  const cross = { ...env, EMAIL_KEYS_JSON: env.CREDENTIAL_KEYS_JSON };
  await assert.rejects(decryptEmailPayload(cross, row), () => true, 'the payment ring must not decrypt an email payload');
  db.close();
});

test('Finding 2: a file-backed local D1 (the drain-script path) completes register -> drain -> confirm -> login -> forgot -> drain -> reset', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zarbang-drain-'));
  const file = join(dir, 'd1.sqlite');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON');
  for (const sql of storeMigrationSql) db.exec(sql);
  seedPublishedTerms(db);
  openOps(db, 'customer_accounts', 'customer_registration');
  try {
    const email = 'drain-e2e@example.test';
    const env = {
      DB: createSqliteD1(db),
      HASH_KEY: hashKey,
      CUSTOMER_PASSWORD_PEPPER: customerPepper,
      PUBLIC_ORIGIN: root,
      ENVIRONMENT: 'local',
      CUSTOMER_AUTH_ENABLED: 'true',
      CUSTOMER_REGISTRATION_ENABLED: 'true',
      CUSTOMER_EMAIL_ENABLED: 'true',
      EMAIL_MODE: 'stub',
      EMAIL_KEYS_JSON: JSON.stringify({ v1: randomBytes(32).toString('base64') }),
      EMAIL_KEY_VERSION: 'v1',
      CUSTOMER_EMAIL_TEST_SINK: []
    };
    assert.equal((await register(env, email, customerPassword)).response.status, 200);
    const verify = tokenFromLink((await drain(env, 'verify_email')).message.link);
    assert.equal((await confirmVerify(env, verify)).status, 200);
    assert.equal((await login(env, email, customerPassword, '198.51.100.200')).response.status, 200);
    const resetTok = await resetTokenFor(env, email, '198.51.100.201');
    assert.equal((await reset(env, resetTok, 'drain-reset-pass', '198.51.100.202')).status, 200);
    assert.equal((await login(env, email, customerPassword, '198.51.100.203')).response.status, 401, 'old password dead after a file-backed drain reset');
    assert.equal((await login(env, email, 'drain-reset-pass', '198.51.100.204')).response.status, 200);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Finding 2: the drain script is local-only, stub-gated, and exposes no network or server surface', async () => {
  const source = await readFile(new URL('../scripts/local-email-drain.mjs', import.meta.url), 'utf8');
  const libSource = await readFile(new URL('../scripts/lib/sqlite-d1.mjs', import.meta.url), 'utf8');
  // No HTTP server, no fetch, no provider: the only effect is local decryption for terminal display.
  for (const forbidden of [/\bcreateServer\b/, /\.listen\s*\(/, /\bfetch\s*\(/, /node:http/, /node:https/, /XMLHttpRequest/]) {
    assert.equal(forbidden.test(source), false, 'drain script must contain no server/network construct ' + forbidden);
  }
  // It refuses to run unless EMAIL_MODE is the local stub, so it can never reach a real provider path.
  assert.match(source, /EMAIL_MODE\s*!==\s*'stub'/, 'the drain script must fail closed when EMAIL_MODE is not stub');
  assert.match(source, /EMAIL_KEYS_JSON\s*&&\s*!vars\.EMAIL_KEY_VERSION|!vars\.EMAIL_KEY_VERSION/, 'the drain script must require the email key ring');
  // The reused shim wraps a local file only; it imports no cloud SDK.
  assert.equal(/@cloudflare|wrangler|D1Database/.test(libSource), false, 'the local shim must not reference any cloud runtime');
});

// Finding F11: the registry contract is proven end to end, not only through the stub. A validly registered
// production-capable adapter is selected by exact EMAIL_MODE, receives the rendered verification message and the
// outbox row (including the stable idempotency key), and the stub sink stays untouched.
test('a valid registered adapter is selected and receives the expected message', async () => {
  const sent = [];
  registerEmailAdapter({
    key: 'recording-test',
    production: true,
    send(env, message, row) { sent.push({ message, row }); return true; }
  });
  const { env, db } = createEnv({ environment: 'production' });
  env.EMAIL_MODE = 'recording-test';
  env.CUSTOMER_EMAIL_ORIGIN = 'https://api.zarbang.test';
  const email = 'adapter-happy@example.test';
  assert.equal((await register(env, email, customerPassword)).response.status, 200);

  const result = await drainCustomerEmailOutbox(env);
  assert.equal(result.delivered, 1);
  assert.equal(result.retried, 0);
  assert.equal(result.failed, 0);
  assert.equal(sent.length, 1, 'exactly one message reached the selected adapter');
  assert.equal(sent[0].message.to, email);
  assert.ok(sent[0].message.subject.includes('Verify'));
  assert.ok(sent[0].message.link.startsWith('https://api.zarbang.test/account/verify#token='), sent[0].message.link);
  assert.equal(sent[0].row.template, 'verify_email');
  assert.match(sent[0].row.idempotency_key, /^verify_email:[0-9a-f]{64}$/, 'the adapter receives the stable idempotency key');
  assert.equal(env.CUSTOMER_EMAIL_TEST_SINK.length, 0, 'the stub sink is not used when another adapter is selected');
  db.close();
});

// The registered production adapter integrates with the outbox policy: a rate limit and a malformed acceptance
// are transient and retry with the same row, while an authentication failure is permanent and retires immediately.
test('the Resend adapter sends the rendered bilingual verification email through a mocked transport', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  try {
    const { env, db } = createEnv({ environment: 'production' });
    env.EMAIL_MODE = 'resend';
    env.CUSTOMER_EMAIL_ORIGIN = 'https://api.zarbang.test';
    env.RESEND_API_KEY = 're_local_test_key_only';
    env.RESEND_FROM = 'Zarbang <no-reply@mail.zarbang.test>';
    globalThis.fetch = async (url, init) => {
      requests.push({ url, init, body: JSON.parse(init.body) });
      return new Response('{"id":"email_local_test"}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const email = 'resend-bilingual@example.test';
    assert.equal((await register(env, email, customerPassword)).response.status, 200);
    const result = await drainCustomerEmailOutbox(env);
    assert.equal(result.delivered, 1);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://api.resend.com/emails');
    assert.equal(requests[0].init.headers.Authorization, 'Bearer re_local_test_key_only');
    assert.equal(requests[0].body.from, env.RESEND_FROM);
    assert.deepEqual(requests[0].body.to, [email]);
    assert.ok(requests[0].body.subject.includes('Verify your Zarbang account'));
    assert.ok(requests[0].body.subject.includes('تأیید حساب زربانگ'));
    assert.ok(requests[0].body.text.includes('https://api.zarbang.test/account/verify#token='));
    assert.ok(requests[0].body.text.includes('برای فعال کردن حساب، این پیوند را باز کنید:'));
    assert.equal(JSON.stringify(requests[0].body).includes('re_local_test_key_only'), false, 'the key is only in the Authorization header');
    assert.equal(requests[0].init.headers['Idempotency-Key'].startsWith('verify_email:'), true);
    db.close();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// Audit item 12: a provider refusal that the owner can repair (a rotated key, an unverified sender) must never
// destroy the encrypted message, and a flat retry wait must not retire every queued link inside seven minutes of an
// outage. This test drives the real Resend adapter through a mocked transport and reads the outbox rows afterwards.
test('the Resend adapter defers a repairable transport refusal and retires only a doomed message', async () => {
  const originalFetch = globalThis.fetch;
  try {
    const { env, db } = createEnv({ environment: 'production' });
    env.EMAIL_MODE = 'resend';
    env.CUSTOMER_EMAIL_ORIGIN = 'https://api.zarbang.test';
    env.RESEND_API_KEY = 're_local_test_key_only';
    env.RESEND_FROM = 'Zarbang <no-reply@mail.zarbang.test>';
    const email = 'resend-outbox@example.test';
    assert.equal((await register(env, email, customerPassword)).response.status, 200);
    const rowState = () => db.prepare("SELECT id, status, attempt_count, next_attempt_at, created_at, encrypted_payload"
      + " FROM customer_email_outbox WHERE template = 'verify_email'").get();
    const respond = (status, body) => async () => new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
    let now = Date.now();

    // The ladder itself: doubling from 60 seconds, with the four-hour ceiling only reached far past the budget.
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map(outboxBackoffMs),
      [60000, 120000, 240000, 480000, 960000, 1920000, 3840000, 7680000],
      'each attempt waits twice the previous one');
    assert.equal(outboxBackoffMs(9), EMAIL_OUTBOX_POLICY.backoffCapMs, 'the ladder is capped, not open-ended');
    assert.equal(outboxBackoffMs(9999), EMAIL_OUTBOX_POLICY.backoffCapMs);
    assert.equal(outboxBackoffMs('nonsense'), EMAIL_OUTBOX_POLICY.backoffMs, 'a malformed attempt count falls back to the base wait');

    // 1) A rate limit is transient: retry, keep the message, wait the first ladder step.
    globalThis.fetch = respond(429, '{"message":"rate limited"}');
    const limited = await drainCustomerEmailOutbox(env, { now });
    assert.equal(limited.retried, 1, 'a rate limit is retried');
    assert.equal(limited.deferred, 0);
    assert.equal(limited.failed, 0);
    let state = rowState();
    assert.equal(state.status, 'pending');
    assert.equal(state.attempt_count, 1);
    assert.equal(state.next_attempt_at, now + EMAIL_OUTBOX_POLICY.backoffMs);
    assert.notEqual(state.encrypted_payload, '', 'a retry keeps its message');

    // 2) The retry waits climb the ladder rather than staying flat, and no wait passes the row's own deadline.
    for (const attempt of [2, 3, 4]) {
      now = rowState().next_attempt_at;
      assert.equal((await drainCustomerEmailOutbox(env, { now })).retried, 1);
      state = rowState();
      assert.equal(state.attempt_count, attempt);
      assert.equal(state.next_attempt_at, now + outboxBackoffMs(attempt), 'attempt ' + attempt + ' waits its own ladder step');
    }

    // 3) A 401 is our configuration fault, not the message's fault: defer it, keep the ciphertext, and do not let
    //    the attempt budget retire a row the transport is refusing. The link stays live for most of a day.
    globalThis.fetch = respond(401, '{"message":"invalid api key"}');
    let requestsWithKeyBroken = 0;
    const counting = async (url, options) => { requestsWithKeyBroken += 1; return respond(401, '{"message":"invalid api key"}')(url, options); };
    globalThis.fetch = counting;
    for (let attempt = 5; attempt <= EMAIL_OUTBOX_POLICY.maxAttempts + 2; attempt += 1) {
      now = rowState().next_attempt_at;
      const refused = await drainCustomerEmailOutbox(env, { now });
      assert.equal(refused.deferred, 1, 'attempt ' + attempt + ' defers instead of failing');
      assert.equal(refused.retried, 0, 'a transport refusal is not reported as an ordinary retry');
      assert.equal(refused.failed, 0, 'a repairable refusal never retires the row');
      state = rowState();
      assert.equal(state.status, 'pending', 'attempt ' + attempt + ' leaves the row queued');
      assert.notEqual(state.encrypted_payload, '', 'the verification link survives a broken API key');
      assert.equal(state.next_attempt_at <= now + EMAIL_OUTBOX_POLICY.backoffCapMs, true, 'no wait exceeds the ceiling');
    }
    assert.equal(requestsWithKeyBroken, EMAIL_OUTBOX_POLICY.maxAttempts + 2 - 4, 'every deferred attempt really tried');

    // 4) Same for 403 (an unverified sender), and for a transport that is not configured at all: nothing is sent,
    //    and nothing is destroyed.
    globalThis.fetch = respond(403, '{"message":"domain not verified"}');
    now = rowState().next_attempt_at;
    assert.equal((await drainCustomerEmailOutbox(env, { now })).deferred, 1, 'an unverified sender defers too');

    const unconfigured = { ...env, RESEND_API_KEY: undefined };
    let requestsWithoutKey = 0;
    globalThis.fetch = async () => { requestsWithoutKey += 1; return new Response('{}', { status: 200 }); };
    now = rowState().next_attempt_at;
    const blind = await drainCustomerEmailOutbox(unconfigured, { now });
    assert.equal(requestsWithoutKey, 0, 'a missing key sends nothing');
    assert.equal(blind.deferred, 1, 'missing configuration is repairable, not a verdict on the message');
    assert.equal(blind.failed, 0);
    assert.notEqual(rowState().encrypted_payload, '', 'missing configuration cannot erase the ciphertext');

    // 5) Age, not the attempt budget, is what ends a row the transport keeps refusing.
    now = rowState().created_at + EMAIL_OUTBOX_POLICY.maxAgeMs + 1;
    const aged = await drainCustomerEmailOutbox(env, { now });
    assert.equal(aged.delivered, 0);
    assert.equal(rowState().status, 'expired', 'the maximum age retires a refused row');
    assert.equal(rowState().encrypted_payload, '', 'the expired row keeps no ciphertext');

    // 6) A 4xx about this request itself is permanent: retire it, erase the ciphertext, and never send it again.
    const doomed = { ...env, CUSTOMER_EMAIL_TEST_SINK: [] };
    assert.equal((await register(doomed, 'resend-permanent@example.test', customerPassword)).response.status, 200);
    const doomedRow = () => db.prepare("SELECT status, encrypted_payload FROM customer_email_outbox WHERE customer_id IS NOT NULL ORDER BY created_at DESC LIMIT 1").get();
    globalThis.fetch = respond(422, '{"message":"invalid recipient address"}');
    const permanent = await drainCustomerEmailOutbox(doomed, { now: Date.now() });
    assert.equal(permanent.failed, 1, 'a rejected request retires its row at once');
    assert.equal(permanent.retried, 0);
    const retired = doomedRow();
    assert.equal(retired.status, 'failed', 'audit item 12: a permanent fault is reported as failed, not relabelled expired');
    assert.equal(retired.encrypted_payload, '', 'the retired row keeps no readable payload');
    let laterRequests = 0;
    globalThis.fetch = async () => {
      laterRequests += 1;
      return new Response('{"id":"unexpected"}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const later = await drainCustomerEmailOutbox(doomed, { now: Date.now() + EMAIL_OUTBOX_POLICY.backoffCapMs });
    assert.equal(laterRequests, 0, 'a retired row is never sent again');
    assert.equal(later.delivered, 0);
    assert.equal(later.retried, 0);
    assert.equal(later.failed, 0, 'a terminal row is not recounted by a later run');
    db.close();
  } finally {
    globalThis.fetch = originalFetch;
  }
});
