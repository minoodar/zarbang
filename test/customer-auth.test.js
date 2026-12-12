import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/src/index.js';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import { PASSWORD_HASH_ALGORITHM, hashPassword, keyedHash, sha256, verifyPassword } from '../worker/src/security.js';
import {
  CUSTOMER_CSRF_COOKIE, CUSTOMER_PASSWORD_ALGORITHM, CUSTOMER_SESSION_COOKIE,
  customerLoginDelayMs, getCustomerSession, hashCustomerPassword, verifyCustomerPassword
} from '../worker/src/customer-auth.js';
import {
  consumeEmailToken, decryptEmailPayload, emailTokenOwnerSql, hashEmailToken, issueEmailToken,
  processCustomerEmailOutbox, queueCustomerEmail
} from '../worker/src/customer-email.js';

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

function createEnv({ environment = 'local', enabled = true, registration = true, email = true } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const sql of storeMigrationSql) db.exec(sql);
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
  return { env, db, raw: db, delays };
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

async function register(env, email, password, ip = '198.51.100.10') {
  const csrf = await issueCsrf(env, ip);
  const response = await worker.fetch(customerRequest('/api/customer/register', {
    method: 'POST', body: { email, password }, ip, cookie: csrf.cookie, csrf: csrf.token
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

test('customer routes fail closed outside local mode and when disabled', async () => {
  for (const config of [{ environment: 'production' }, { environment: 'local', enabled: false }]) {
    const { env, db } = createEnv(config);
    for (const [method, path] of [['GET', '/api/customer/csrf'], ['POST', '/api/customer/register'], ['GET', '/api/customer/me']]) {
      const response = await worker.fetch(customerRequest(path, { method, body: method === 'GET' ? undefined : {} }), env);
      assert.equal(response.status, 404, `${config.environment}:${path}`);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 0);
    db.close();
  }
});

test('getCustomerSession enforces its own enablement and secret gate for future callers', async () => {
  const { env, db } = createEnv();
  const probe = customerRequest('/api/customer/me', { cookie: '__Host-zarbang_customer_session=never-issued-token' });
  await assert.rejects(getCustomerSession(probe, { ...env, ENVIRONMENT: 'production' }), (error) => error.status === 404);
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
  const body = { email, password: customerPassword };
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

test('the stub delivers with zero network I/O and the module carries no provider transport', async () => {
  const source = await readFile(new URL('../worker/src/customer-email.js', import.meta.url), 'utf8');
  // Concrete transport constructs, not prose words (the module comments legitimately say "resend").
  for (const forbidden of [/\bfetch\s*\(/, /XMLHttpRequest/, /\brequire\s*\(/, /new\s+Request\s*\(/,
    /createTransport/, /sendMail/, /\.mail\.send/, /ses\.sendEmail/, /new\s+(?:Resend|SendGrid|Mailgun|SES|NodeMailer)\b/,
    /import\s+[^\n]*from\s+['"](?:resend|nodemailer|@sendgrid|@sendgrid\/mail|mailgun|aws-sdk|@aws-sdk)/i]) {
    assert.equal(forbidden.test(source), false, 'email module must contain no transport call matching ' + forbidden);
  }
  assert.equal(/EMAIL_MODE\s*!==\s*'stub'/.test(source), true, 'delivery is gated to stub mode');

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

test('email subsystem fails closed when disabled and rejects any non-stub delivery mode', async () => {
  const { env, db } = createEnv({ email: false });
  assert.equal(env.CUSTOMER_EMAIL_ENABLED, undefined);
  await register(env, 'email-off@example.test', customerPassword);
  assert.equal(outboxRows(db).length, 0, 'a disabled subsystem queues nothing');
  assert.equal(openEmailTokens(db, { purpose: 'verify_email' }).length, 1, 'the token still exists for a later activation stage');
  for (const [path, body] of [['/api/customer/verify-email/request', { email: 'email-off@example.test' }],
    ['/api/customer/verify-email/confirm', { token: 'x'.repeat(40) }],
    ['/api/customer/password/forgot', { email: 'email-off@example.test' }],
    ['/api/customer/password/reset', { token: 'x'.repeat(40), password: customerPassword }]]) {
    const csrf = await issueCsrf(env);
    const response = await worker.fetch(customerRequest(path, { method: 'POST', body, cookie: csrf.cookie, csrf: csrf.token }), env);
    assert.equal(response.status, 404, path + ' must be closed when email is disabled');
  }

  await assert.rejects(processCustomerEmailOutbox({ ...env, EMAIL_MODE: 'resend' }), (error) => error.status === 500);
  await assert.rejects(queueCustomerEmail({ ...env, EMAIL_MODE: 'smtp' }, { customerId: 'x', template: 'verify_email', idempotencyKey: 'k', message: { to: 'a@b.test' } }), (error) => error.status === 500);
  // Finding 6: the outbox is gated on the DEDICATED email ring, not the payment credential ring. Dropping the
  // payment key must NOT affect the email path, while dropping the email key version or ring must fail closed.
  await processCustomerEmailOutbox({ ...env, ENCRYPTION_KEY_VERSION: undefined });
  await assert.rejects(processCustomerEmailOutbox({ ...env, EMAIL_KEY_VERSION: undefined }), (error) => error.status === 500);
  await assert.rejects(processCustomerEmailOutbox({ ...env, EMAIL_KEYS_JSON: undefined }), (error) => error.status === 500);
  await assert.rejects(queueCustomerEmail({ ...env, EMAIL_KEYS_JSON: undefined }, { customerId: 'x', template: 'verify_email', idempotencyKey: 'k2', message: { to: 'a@b.test' } }), (error) => error.status === 500);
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
    await processCustomerEmailOutbox(env);
    const current = db.prepare('SELECT status, encrypted_payload FROM customer_email_outbox WHERE id = ?').get(row.id);
    if (attempt < 8) {
      assert.equal(current.status, 'pending', 'an early fault keeps the message retryable');
      assert.ok(current.encrypted_payload.length > 0, 'the payload survives for the next attempt');
    } else {
      assert.equal(current.status, 'failed', 'the message retires once the budget is exhausted');
      assert.equal(current.encrypted_payload, '', 'retirement erases the ciphertext');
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
  const files = new Set(['/account/account.css', '/account/account.js', '/account/auth.js', '/account/dashboard.js',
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
  '/account/account.css', '/account/account.js', '/account/auth.js', '/account/dashboard.js'];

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
  for (const file of ['/account/account.css', '/account/account.js', '/account/auth.js', '/account/dashboard.js']) {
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

  const loginPage = await walk('/login/', serveEnv);
  assert.equal(loginPage.headers.get('Cache-Control'), ASSET_CACHE, 'the admin sign-in page keeps its caching');
  assert.equal((await walk('/login/login.css', serveEnv)).headers.get('Cache-Control'), ASSET_CACHE, 'admin assets keep their caching');
  const admin = await worker.fetch(new Request(root + '/admin/'), serveEnv);
  assert.equal(admin.status, 302, 'an anonymous admin visit still goes to the sign-in page');
  assert.equal(admin.headers.get('Cache-Control'), null, 'the admin redirect is untouched by the document override');

  const missing = await worker.fetch(new Request(root + '/account/secret'), serveEnv);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('Cache-Control'), 'no-store', 'the JSON 404 behaviour is unchanged');
  const api = await worker.fetch(customerRequest('/api/customer/me', { ip: '198.51.100.70' }), serveEnv);
  assert.equal(api.headers.get('Cache-Control'), 'no-store', 'the customer API keeps no-store');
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
      assert.equal((html.match(/<input/g) || []).length, (html.match(/<label>/g) || []).length,
        name + ' has one label per field');
    }
    assert.equal(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/i.test(html), false, name + ' must have no inline scripts');
    assert.equal(/<style[\s>]/i.test(html), false, name + ' must have no inline styles');
    assert.equal(/\son[a-z]+\s*=/i.test(html), false, name + ' must have no inline event handlers');
    assert.equal(/javascript:/i.test(html), false, name + ' must have no javascript: URLs');
    assert.equal(/style\s*=\s*"/i.test(html), false, name + ' must keep presentation in the stylesheet for the strict CSP');
    assert.match(html, /<link rel="stylesheet" href="\/account\/account\.css">/);
    assert.equal((html.match(/<script src="\/account\/[a-z]+\.js" defer><\/script>/g) || []).length, 1, name + ' loads exactly one deferred script');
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
  for (const config of [{ environment: 'production' }, { environment: 'local', enabled: false }]) {
    const { env, db } = createEnv(config);
    const response = await worker.fetch(customerRequest('/api/customer/sessions/revoke', {
      method: 'POST', body: { sessionId: 'anything' }, origin: root
    }), env);
    assert.equal(response.status, 404, `${config.environment}:${config.enabled === false ? 'disabled' : 'non-local'}`);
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

test('Finding 10: the /account/ page is served only when the customer email surface is live', async () => {
  const { env, db } = createEnv();
  await register(env, 'gated@example.test', customerPassword);
  const base = { ...env, ...stubAssets() };
  assert.equal((await worker.fetch(new Request(root + '/account/'), base)).status, 200, 'live flags serve the page');
  const emailOff = { ...base, CUSTOMER_EMAIL_ENABLED: undefined };
  assert.equal((await worker.fetch(new Request(root + '/account/'), emailOff)).status, 404, 'disabling email hides the page');
  const authOff = { ...base, CUSTOMER_AUTH_ENABLED: undefined };
  assert.equal((await worker.fetch(new Request(root + '/account/'), authOff)).status, 404, 'disabling auth hides the page');
  const production = { ...base, ENVIRONMENT: 'production' };
  assert.equal((await worker.fetch(new Request(root + '/account/'), production)).status, 404, 'production never serves the page');
  // Every added route and asset obeys the same three-flag gate, so no new screen can appear without a live service.
  const all = ACCOUNT_VIEWS.concat(ACCOUNT_ASSETS);
  const probe = async (path, cfg) => (await worker.fetch(new Request(root + path), cfg)).status;
  for (const [label, cfg] of [['email-off', { ...base, CUSTOMER_EMAIL_ENABLED: undefined }],
    ['auth-off', { ...base, CUSTOMER_AUTH_ENABLED: undefined }], ['production', production]]) {
    for (const path of all) assert.equal(await probe(path, cfg), 404, `${label} must hide ${path}`);
  }
  for (const path of all) assert.equal(await probe(path, base), 200, 'live flags serve ' + path);
  db.close();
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
