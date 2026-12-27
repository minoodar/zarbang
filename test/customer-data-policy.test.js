import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/src/index.js';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import {
  CUSTOMER_CSRF_COOKIE, CUSTOMER_SESSION_COOKIE
} from '../worker/src/customer-auth.js';
import { CUSTOMER_DISPLAY_NAME_MAX, validateCustomerDisplayName, validateTermsAcceptance } from '../worker/src/validation.js';
import { openOps } from '../scripts/lib/ops-switches.mjs';

// Regression coverage for the owner-approved customer data collection policy, Stage A (registration).
// Required: email, password, email verification, Terms of Service acceptance. Optional: display name.
// The exclusions matter more than the inclusions: no legal name, phone number, address, national identifier, date
// of birth or payment credential may enter the customer record before an owner-approved winner decision.
// Local SQLite evidence only; nothing here reaches a deployed database or a real mailbox.

const root = 'https://zarbang.test';
const password = 'a-strong-customer-password';
const storeUrl = new URL('../worker/migrations/store/', import.meta.url);
const storeSql = await Promise.all((await readdir(storeUrl)).filter((n) => n.endsWith('.sql')).sort()
  .map(async (n) => readFile(new URL(n, storeUrl), 'utf8')));

// Registration records consent against a published terms_versions row and refuses (503) while nothing is published,
// so this fixture publishes one test version. The name is deliberately not the shipped draft label: consent must
// name immutable stored text, which is the whole point of audit item 14.
const PUBLISHED_TERMS_VERSION = 'zarbang-terms-v2';
const TERMS_FA = 'متن آزمایشی قوانین زربانگ برای آزمون‌های سیاست داده';
const TERMS_EN = 'Test terms text for the customer data policy suite.';

function publishTerms(db) {
  const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
  const now = Date.now();
  db.prepare('INSERT INTO terms_versions(version, fa_text, en_text, fa_sha256, en_sha256, published_at, created_at, restored_from)'
    + ' VALUES (?, ?, ?, ?, ?, ?, ?, NULL)')
    .run(PUBLISHED_TERMS_VERSION, TERMS_FA, TERMS_EN, sha(TERMS_FA), sha(TERMS_EN), now, now);
}

function createEnv() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const sql of storeSql) db.exec(sql);
  openOps(db, 'customer_accounts', 'customer_registration');
  publishTerms(db);
  const env = {
    DB: createSqliteD1(db),
    HASH_KEY: 'policy-test-hash-key-0123456789abcdef',
    CUSTOMER_PASSWORD_PEPPER: 'policy-test-pepper-0123456789abcdef',
    PUBLIC_ORIGIN: root,
    ENVIRONMENT: 'local',
    CREDENTIAL_KEYS_JSON: JSON.stringify({ v1: randomBytes(32).toString('base64') }),
    ENCRYPTION_KEY_VERSION: 'v1',
    EMAIL_KEYS_JSON: JSON.stringify({ v1: randomBytes(32).toString('base64') }),
    EMAIL_KEY_VERSION: 'v1',
    EMAIL_MODE: 'stub',
    CUSTOMER_AUTH_ENABLED: 'true',
    CUSTOMER_REGISTRATION_ENABLED: 'true',
    CUSTOMER_EMAIL_ENABLED: 'true',
    CUSTOMER_EMAIL_TEST_SINK: []
  };
  return { env, db };
}

function cookieFor(response, name) {
  const values = response.headers.getSetCookie ? response.headers.getSetCookie() : [response.headers.get('Set-Cookie')];
  const hit = (values || []).find((value) => String(value).startsWith(name + '='));
  return hit ? hit.split(';')[0] : '';
}

function count(db, table) { return db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n; }

async function sendRegister(env, body, ip = '198.51.100.10') {
  const csrfResponse = await worker.fetch(new Request(root + '/api/customer/csrf', {
    headers: { Origin: root, 'CF-Connecting-IP': ip }
  }), env);
  assert.equal(csrfResponse.status, 200);
  const token = (await csrfResponse.json()).csrfToken;
  const payload = { ...body };
  delete payload.csrf;
  return worker.fetch(new Request(root + '/api/customer/register', {
    method: 'POST',
    headers: {
      Origin: root, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip,
      Cookie: cookieFor(csrfResponse, CUSTOMER_CSRF_COOKIE), 'X-CSRF-Token': token
    },
    body: JSON.stringify(payload)
  }), env);
}

async function registerOk(env, email, ip, extra = {}) {
  const response = await sendRegister(env, { email, password, termsAccepted: true, ...extra }, ip);
  assert.equal(response.status, 200, 'registration with consent must succeed for ' + email);
  return response;
}

test('registration is refused unless termsAccepted is exactly the boolean true', async () => {
  const { env, db } = createEnv();
  let index = 0;
  for (const termsAccepted of [undefined, null, false, 'true', 'TRUE', 'yes', 1, 0, {}, []]) {
    const response = await sendRegister(env, { email: 'terms-' + (index += 1) + '@example.test', password, termsAccepted });
    assert.equal(response.status, 400, JSON.stringify(termsAccepted) + ': consent must be an explicit opt-in');
    assert.deepEqual(await response.json(), { error: 'Acceptance of the Terms of Service is required' });
  }
  const omitted = await sendRegister(env, { email: 'terms-omitted@example.test', password });
  assert.equal(omitted.status, 400, 'an absent consent field cannot register an account');
  assert.equal(count(db, 'customers'), 0, 'no account is born without consent');
  assert.equal(count(db, 'customer_email_tokens'), 0, 'no verification token is minted for a refused registration');
  assert.equal(count(db, 'customer_email_outbox'), 0, 'no mail is queued for a refused registration');
  // Consent is validated before any throttle write, so probing this gate cannot burn the daily sign-up quota or
  // arm the registration lock the way a bad-password hunt does.
  assert.equal(count(db, 'customer_rate_limits'), 0, 'a rejected payload consumes no quota and arms no lock');
  db.close();
});

test('a rejected consent payload reveals nothing about whether the address exists', async () => {
  const { env, db } = createEnv();
  await registerOk(env, 'consent-known@example.test', '198.51.100.11');
  const known = await sendRegister(env, { email: 'consent-known@example.test', password, termsAccepted: false }, '198.51.100.12');
  const unknown = await sendRegister(env, { email: 'consent-unknown@example.test', password, termsAccepted: false }, '198.51.100.13');
  assert.equal(known.status, 400);
  assert.equal(unknown.status, 400);
  assert.deepEqual(await unknown.json(), await known.json(), 'the refusal must not confirm a registered address');
  assert.equal(count(db, 'customers'), 1, 'the refused duplicate created no second row');
  db.close();
});

test('accepted terms are recorded with their version and a registration timestamp', async () => {
  const { env, db } = createEnv();
  const before = Date.now();
  await registerOk(env, 'recorded@example.test', '198.51.100.14');
  const row = db.prepare('SELECT display_name, terms_accepted_at, terms_version FROM customers WHERE email_normalized = ?')
    .get('recorded@example.test');
  assert.ok(Number(row.terms_accepted_at) >= before && Number(row.terms_accepted_at) <= Date.now(),
    'the recorded consent moment is the registration moment');
  assert.equal(row.terms_version, PUBLISHED_TERMS_VERSION, 'consent must name the published version the customer saw');
  assert.equal(row.display_name, null, 'an omitted handle stays null rather than an empty string');
  db.close();
});

test('the optional handle is trimmed and cleared of directional and control characters', async () => {
  const { env, db } = createEnv();
  // A word, a bidi override and a C0 control that must not survive, and the Persian ZWNJ (U+200C) that must,
  // because ordinary Persian text joins with it and stripping it would corrupt the name rather than protect anyone;
  // then surrounding spaces that trim() has to remove.
  const word = '\u0632\u0631\u0628\u0627\u0646\u0646\u06af';
  const padded = '  ' + word.slice(0, 5) + word.slice(5) + '\u202e\u0007\u200c  ';
  await registerOk(env, 'handle@example.test', '198.51.100.15', { displayName: padded });
  const row = db.prepare('SELECT display_name FROM customers WHERE email_normalized = ?').get('handle@example.test');
  assert.equal(row.display_name, word + '\u200c', 'the handle keeps its letters and joiner but loses the spoofable controls');
  assert.equal(row.display_name.includes('\u202e'), false);
  assert.equal(row.display_name.includes('\u0007'), false);

  await registerOk(env, 'plain@example.test', '198.51.100.16', { displayName: '   ' });
  assert.equal(db.prepare('SELECT display_name FROM customers WHERE email_normalized = ?').get('plain@example.test').display_name, null,
    'a whitespace-only handle is stored as absent, never as an empty string');
  db.close();
});

test('the handle is bounded in code points and stays optional', async () => {
  const { env, db } = createEnv();
  await registerOk(env, 'fifty@example.test', '198.51.100.17', { displayName: 'a'.repeat(50) });
  assert.equal(db.prepare('SELECT display_name FROM customers WHERE email_normalized = ?').get('fifty@example.test').display_name.length, 50);

  const over = await sendRegister(env, { email: 'fiftyone@example.test', password, termsAccepted: true, displayName: 'a'.repeat(51) }, '198.51.100.18');
  assert.equal(over.status, 400, 'the stored handle is bounded');
  assert.equal((await over.json()).error, 'Display name is too long');

  // Thirty astral characters are sixty UTF-16 units: counting code points is what keeps an emoji handle legal.
  const astral = await sendRegister(env, { email: 'astral@example.test', password, termsAccepted: true, displayName: String.fromCodePoint(0x1f600).repeat(30) }, '198.51.100.19');
  assert.equal(astral.status, 200, 'length is measured in code points, not UTF-16 units');

  const wrongType = await sendRegister(env, { email: 'number@example.test', password, termsAccepted: true, displayName: 42 }, '198.51.100.20');
  assert.equal(wrongType.status, 400);
  assert.equal((await wrongType.json()).error, 'Display name must be text');
  assert.equal(count(db, 'customers'), 2, 'every refused handle left no account behind');
  db.close();
});

// The policy excludes this data at Stage A, so a form that ignores the fields must also ignore their values:
 // nothing submitted alongside the approved fields may be persisted anywhere in the customer record, the audit
 // trail, or the queued mail.
test('registration never stores the personal data the policy excludes', async () => {
  const { env, db } = createEnv();
  const legalName = String.fromCodePoint(0x0645, 0x06cc, 0x0646, 0x0627); // a plausible Persian personal name
  const response = await sendRegister(env, {
    email: 'minimal@example.test', password, termsAccepted: true,
    fullName: legalName + ' ' + legalName,
    phone: '+989120000000',
    postalAddress: 'Tehran, Somewhere Street 12, Plate 4',
    postalCode: '1234567890',
    nationalId: '0012345678',
    dateOfBirth: '1990-04-01',
    cardNumber: '6037991122334456',
    cvv: '123',
    bankPassword: 'customer-bank-password'
  }, '198.51.100.21');
  assert.equal(response.status, 200);

  const row = db.prepare('SELECT * FROM customers WHERE email_normalized = ?').get('minimal@example.test');
  assert.deepEqual(Object.keys(row).sort(), [
    'created_at', 'display_name', 'email_normalized', 'email_verified_at', 'id', 'last_login_at', 'password_hash',
    'status', 'terms_accepted_at', 'terms_language', 'terms_version', 'updated_at'
  ], 'the customer record carries no Stage B or Stage C column');
  assert.equal(row.display_name, null, 'a supplied legal name is never quietly kept as the display handle');

  const secrets = [legalName, '+989120000000', '6037991122334456', '0012345678', '1990-04-01', 'Somewhere Street', 'customer-bank-password', '1234567890'];
  for (const [column, value] of Object.entries(row)) {
    for (const secret of secrets) {
      assert.equal(String(value).includes(secret), false, column + ' must not hold excluded personal data');
    }
  }
  const audits = db.prepare('SELECT * FROM customer_audit_logs').all();
  assert.ok(audits.length > 0, 'the registration is still audited');
  for (const record of audits) {
    for (const secret of secrets.concat(['minimal@example.test'])) {
      assert.equal(JSON.stringify(record).includes(secret), false, 'audit rows carry no personal data');
    }
  }
  db.close();
});

// Email verification already gated sign-in; consent must not become a second way to lose an account. A row that
 // predates these columns keeps working, and reports its missing consent honestly instead of inventing one.
test('the profile reports consent and handle, and a pre-policy account is not broken by them', async () => {
  const { env, db } = createEnv();
  await registerOk(env, 'profile@example.test', '198.51.100.22', { displayName: 'Zarbang Handle' });
  db.prepare('UPDATE customers SET status = ?, email_verified_at = ? WHERE email_normalized = ?')
    .run('active', Date.now(), 'profile@example.test');
  const csrfResponse = await worker.fetch(new Request(root + '/api/customer/csrf', {
    headers: { Origin: root, 'CF-Connecting-IP': '198.51.100.22' }
  }), env);
  const token = (await csrfResponse.json()).csrfToken;
  const loginResponse = await worker.fetch(new Request(root + '/api/customer/login', {
    method: 'POST',
    headers: {
      Origin: root, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.22',
      Cookie: cookieFor(csrfResponse, CUSTOMER_CSRF_COOKIE), 'X-CSRF-Token': token
    },
    body: JSON.stringify({ email: 'profile@example.test', password })
  }), env);
  assert.equal(loginResponse.status, 200);
  const sessionCookie = cookieFor(loginResponse, CUSTOMER_SESSION_COOKIE);
  const me = await worker.fetch(new Request(root + '/api/customer/me', {
    headers: { Origin: root, Cookie: sessionCookie }
  }), env);
  assert.equal(me.status, 200);
  const profile = await me.json();
  assert.equal(profile.displayName, 'Zarbang Handle');
  assert.equal(profile.termsVersion, PUBLISHED_TERMS_VERSION);
  assert.ok(Number(profile.termsAcceptedAt) > 0);

  db.prepare('UPDATE customers SET display_name = NULL, terms_accepted_at = NULL, terms_version = NULL WHERE email_normalized = ?')
    .run('profile@example.test');
  const legacy = await worker.fetch(new Request(root + '/api/customer/me', {
    headers: { Origin: root, Cookie: sessionCookie }
  }), env);
  assert.equal(legacy.status, 200, 'clearing the new columns must not revoke an existing session');
  const legacyProfile = await legacy.json();
  assert.equal(legacyProfile.displayName, null);
  assert.equal(legacyProfile.termsAcceptedAt, null);
  assert.equal(legacyProfile.termsVersion, null);
  db.close();
});

test('the Stage A validators accept nothing looser than an explicit opt-in', () => {
  assert.equal(validateTermsAcceptance(true), true);
  for (const value of [undefined, null, false, 0, 1, 'true', 'TRUE', 'yes', {}, [], '']) {
    assert.throws(() => validateTermsAcceptance(value), (error) => error.status === 400 &&
      error.message === 'Acceptance of the Terms of Service is required', 'refuses ' + String(value));
  }
  for (const value of [null, undefined, '', '   ', '\n\t ']) {
    assert.equal(validateCustomerDisplayName(value), null, 'absent and blank handles are one thing: absent');
  }
  assert.equal(validateCustomerDisplayName('  ' + String.fromCodePoint(0x0633, 0x0644, 0x0627, 0x0645) + '  '),
    String.fromCodePoint(0x0633, 0x0644, 0x0627, 0x0645), 'the handle is trimmed but never case-folded');
  assert.equal(validateCustomerDisplayName('\u202e\u0000\ufeff'), null, 'a handle of only stripped characters is absent');
  assert.throws(() => validateCustomerDisplayName(7), (error) => error.status === 400);
  assert.throws(() => validateCustomerDisplayName({}), (error) => error.status === 400);
  assert.throws(() => validateCustomerDisplayName('a'.repeat(51)), (error) => error.status === 400);
  assert.equal(validateCustomerDisplayName('a'.repeat(50)).length, 50);
});

// The registration screen must collect consent without ever assuming it. These runs execute the shipped script
// against a small DOM stub, so an unchecked box that still reaches the network fails here rather than in a browser.
function makeElement(id, extra = {}) {
  const element = {
    id,
    value: '',
    textContent: '',
    checked: false,
    hidden: false,
    disabled: false,
    attributes: {},
    handlers: {},
    addEventListener(type, handler) { this.handlers[type] = handler; },
    setAttribute(name, value) { this.attributes[name] = value; },
    removeAttribute(name) { delete this.attributes[name]; },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    focus() {}
  };
  return Object.assign(element, extra);
}

function runRegisterPage(fetchImpl, search = '') {
  const email = makeElement('register-email');
  const handle = makeElement('register-display-name');
  const pass = makeElement('register-password');
  const confirm = makeElement('register-confirm');
  const terms = makeElement('register-terms');
  const button = makeElement('register-button');
  const controls = [email, handle, pass, confirm, terms, button];
  const registerView = makeElement('register-view', {
    querySelectorAll: () => controls,
    querySelector: (selector) => (selector === 'input' ? email : selector === 'button[type="submit"]' ? button : null)
  });
  const elements = {
    'login-view': makeElement('login-view'), 'register-view': registerView,
    'pending-view': makeElement('pending-view'), 'forgot-view': makeElement('forgot-view'),
    'resend-form': makeElement('resend-form'), 'resend-email': makeElement('resend-email'),
    'forgot-email': makeElement('forgot-email'), 'forgot-error': makeElement('forgot-error'),
    'forgot-done': makeElement('forgot-done', { hidden: true }), 'auth-notice': makeElement('auth-notice', { hidden: true }),
    'auth-title': makeElement('auth-title'), 'auth-intro': makeElement('auth-intro'),
    'auth-tabs': makeElement('auth-tabs'), 'tab-login': makeElement('tab-login'), 'tab-register': makeElement('tab-register'),
    'nav-signin': makeElement('nav-signin'), 'nav-register': makeElement('nav-register'),
    'login-email': makeElement('login-email'), 'login-password': makeElement('login-password'),
    'login-error': makeElement('login-error', { hidden: true }), 'resend-error': makeElement('resend-error', { hidden: true }),
    'register-email': email, 'register-display-name': handle, 'register-password': pass,
    'register-confirm': confirm, 'register-terms': terms, 'register-error': makeElement('register-error', { hidden: true })
  };
  const calls = [];
  const recordingFetch = (url, options) => {
    calls.push({ url, method: (options && options.method) || 'GET', body: options && options.body });
    return fetchImpl(url, options);
  };
  const navigated = [];
  const window = {
    fetch: recordingFetch,
    location: { pathname: '/account/register', search, replace(target) { navigated.push(target); } },
    history: { replaceState(_state, _title, url) { navigated.push(url); } },
    console
  };
  const document = { readyState: 'complete', title: '', getElementById: (id) => elements[id] || null };
  const source = i18nSource + '\n' + authSource;
  vm.runInNewContext(source, {
    window, document, fetch: recordingFetch, Promise, JSON, Object, Array, String, Number, Boolean, Error, Date,
    RegExp, setTimeout, console, decodeURIComponent, encodeURIComponent
  });
  return { elements, calls, navigated, controls };
}

const ok = (payload) => ({ ok: true, status: 200, json: async () => payload });
const notFound = { ok: false, status: 401, json: async () => ({ error: 'server text' }) };
const i18nSource = await readFile(new URL('../worker/_public/account/i18n.js', import.meta.url), 'utf8');
const authSource = await readFile(new URL('../worker/_public/account/auth.js', import.meta.url), 'utf8');

test('an unchecked consent box stops the registration before any request is made', async () => {
  const page = runRegisterPage(async (url) => (url === '/api/customer/me' ? notFound : ok({ csrfToken: 'csrf-value', ok: true })));
  page.elements['register-email'].value = 'nosign@example.test';
  page.elements['register-password'].value = password;
  page.elements['register-confirm'].value = password;
  page.elements['register-terms'].checked = false;
  page.elements['register-view'].handlers.submit({ preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));

  const posts = page.calls.filter((call) => call.url === '/api/customer/register');
  assert.deepEqual(posts, [], 'the register route must not be reached without consent');
  assert.equal(page.elements['register-error'].hidden, false, 'the customer is told why nothing happened');
  assert.match(page.elements['register-error'].textContent, /قوانین/, 'the refusal names the terms');
  assert.equal(page.elements['register-terms'].getAttribute('aria-invalid'), 'true', 'the field at fault is announced');
  assert.equal(page.controls.every((control) => control.disabled === false), true, 'the form must not stay busy');
  assert.deepEqual(page.navigated, [], 'a refused submission never navigates');
});

test('a checked consent box sends an explicit acceptance with the optional handle', async () => {
  const page = runRegisterPage(async (url) => (url === '/api/customer/me' ? notFound : ok({ csrfToken: 'csrf-value', ok: true, status: 'pending' })));
  page.elements['register-email'].value = 'signed@example.test';
  page.elements['register-display-name'].value = 'Zarbang Handle';
  page.elements['register-password'].value = password;
  page.elements['register-confirm'].value = password;
  page.elements['register-terms'].checked = true;
  page.elements['register-view'].handlers.submit({ preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));

  const register = page.calls.find((call) => call.url === '/api/customer/register');
  assert.ok(register, 'consent reaches the API');
  assert.equal(register.method, 'POST');
  const body = JSON.parse(register.body);
  // The consent record carries the language the form was displayed in, which is why it appears here. termsVersion is
  // absent because this harness never answers /api/customer/config, and the server decides the version regardless.
  assert.deepEqual(Object.keys(body).sort(), ['displayName', 'email', 'language', 'password', 'termsAccepted'],
    'the registration payload carries the approved fields and nothing else');
  assert.ok(['fa', 'en'].includes(body.language), 'the form only reports a shipped language');
  assert.equal(body.termsVersion, undefined, 'a form without a published version sends no claim');
  assert.equal(body.termsAccepted, true);
  assert.equal(body.displayName, 'Zarbang Handle');
  assert.equal(body.email, 'signed@example.test');
  assert.equal(page.navigated.includes('/account/pending'), true, 'a completed registration moves to the pending screen');
});

test('the handle drops every invisible and directional format character except the two joiners', () => {
  // The admin panel and the dashboard both render this string, so a hidden mark must not be able to reorder it.
  // U+200C (Persian ZWNJ) and U+200D (ZWJ) are the only format characters with a legitimate reason to survive.
  const word = String.fromCodePoint(0x0632, 0x0631, 0x0628, 0x0627, 0x0646);
  const stripped = ['​', '‎', '‏', '؜', '­', '‪', '‫', '‬', '‭', '‮',
    '⁠', '⁡', '⁢', '⁣', '⁤', '⁦', '⁧', '⁨', '⁩', '﻿',
    String.fromCodePoint(0xe0001), String.fromCodePoint(0xe0020), String.fromCodePoint(0xe007f)];
  for (const mark of stripped) {
    assert.equal(validateCustomerDisplayName(word + mark + word), word + word,
      'code point ' + mark.codePointAt(0).toString(16) + ' must not survive in a handle');
  }
  assert.equal(validateCustomerDisplayName(word + '‌' + word), word + '‌' + word, 'ZWNJ is Persian orthography, not a spoof');
  assert.equal(validateCustomerDisplayName(word + '‍' + word), word + '‍' + word, 'ZWJ stays available for cursive joining');
  assert.equal(validateCustomerDisplayName(stripped.join('')), null, 'a handle of nothing but stripped marks is absent');
});

test('the registration screen measures the handle the way the server does', async () => {
  // A 30-glyph astral handle is 60 UTF-16 units: measuring in units would reject input the API accepts.
  const astral = String.fromCodePoint(0x1f600).repeat(30);
  const page = runRegisterPage(async (url) => (url === '/api/customer/me'
    ? notFound
    : ok({ csrfToken: 'csrf-value', ok: true, status: 'pending' })));
  page.elements['register-email'].value = 'astral-page@example.test';
  page.elements['register-display-name'].value = astral;
  page.elements['register-password'].value = password;
  page.elements['register-confirm'].value = password;
  page.elements['register-terms'].checked = true;
  page.elements['register-view'].handlers.submit({ preventDefault() {} });
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));

  const register = page.calls.find((call) => call.url === '/api/customer/register');
  assert.ok(register, 'a handle within the code-point bound reaches the API');
  assert.equal(JSON.parse(register.body).displayName, astral);
  assert.equal(Array.from(validateCustomerDisplayName(astral)).length, 30, 'the server counts the same 30 glyphs');

  // One glyph past the bound is stopped locally, with no request and no lingering busy state.
  const over = runRegisterPage(async (url) => ok({ csrfToken: 'csrf-value', ok: true, status: 'pending' }));
  over.elements['register-email'].value = 'over-page@example.test';
  over.elements['register-display-name'].value = String.fromCodePoint(0x1f600).repeat(CUSTOMER_DISPLAY_NAME_MAX + 1);
  over.elements['register-password'].value = password;
  over.elements['register-confirm'].value = password;
  over.elements['register-terms'].checked = true;
  over.elements['register-view'].handlers.submit({ preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(over.calls.filter((call) => call.url === '/api/customer/register'), [],
    'an over-long handle is never sent');
  assert.equal(over.elements['register-display-name'].getAttribute('aria-invalid'), 'true');
  assert.throws(() => validateCustomerDisplayName(String.fromCodePoint(0x1f600).repeat(CUSTOMER_DISPLAY_NAME_MAX + 1)),
    (error) => error.status === 400, 'the server refuses the same handle');
});

test('the registration form asks for consent without pre-ticking it and keeps the handle optional', async () => {
  const html = await readFile(new URL('../worker/_public/account/auth.html', import.meta.url), 'utf8');
  const form = html.match(/<form id="register-view"[\s\S]*?<\/form>/);
  assert.ok(form, 'the register form exists');
  const markup = form[0];

  assert.match(markup, /<label><input id="register-terms" type="checkbox" required><span>/,
    'the consent control is a required checkbox wrapped in its own label');
  assert.equal(/<input id="register-terms"[^>]*\bchecked\b/.test(markup), false,
    'consent must never be pre-ticked, in markup or by script');
  assert.match(markup, /href="https:\/\/api\.zarbang\.ir\/terms\/"[^>]+target="_blank"[^>]+rel="noopener noreferrer"/,
    'the consent link names the Worker-hosted Terms document, which is served in both site modes');
  assert.equal(markup.includes('zarbang.ir/#rules'), false,
    'the landing-page anchor is not a consent target: the gate never delivers that document to a visitor');
  // The browser bound and the server bound must be one number, otherwise the form would advertise a limit the API disagrees with.
  assert.match(markup, new RegExp('<input id="register-display-name" type="text" dir="auto" autocomplete="nickname" spellcheck="false" maxlength="'
    + CUSTOMER_DISPLAY_NAME_MAX + '">'), 'the handle field is optional, labelled as a nickname and capped by the same number the server enforces');
  assert.equal(/<input id="register-display-name"[^>]*\brequired\b/.test(markup), false, 'the handle stays optional');
  for (const excluded of ['name', 'tel', 'phone', 'address', 'postal', 'national', 'birth', 'card', 'cvv', 'iban']) {
    assert.equal(new RegExp('autocomplete="' + excluded + '[" ]').test(markup), false,
      'no field may present itself as ' + excluded + ' at Stage A');
  }
  assert.equal((markup.match(/<input/g) || []).length, (markup.match(/<label>/g) || []).length,
    'one label per field still holds after the two additions');
  assert.match(await readFile(new URL('../worker/_public/account/auth.js', import.meta.url), 'utf8'),
    /termsAccepted: true/, 'the script sends acceptance only from a checked box');
});

// The register screen must not editorialise about the legal wording. A label calling the text a draft was a claim the
// page could not keep: the acceptance state is decided server-side, because requirePublishedTermsVersion stops
// registration with 503 until an immutable row exists, so no customer can ever consent to a draft. What this pins
// instead is that the copy names the document without asserting either finality or its absence, in every locale the
// register screen offers, and still points only at the canonical Terms URL. Read from the shipped bundle, not a fixture.
test('the consent link names the Terms document without a status claim and keeps its safe target', async () => {
  const i18n = await readFile(new URL('../worker/_public/account/i18n.js', import.meta.url), 'utf8');
  const labels = [...i18n.matchAll(/'auth\.register\.termsLink': '([^']+)'/g)].map((match) => match[1]);
  assert.equal(labels.length, 2, 'one consent label per locale and no more');
  for (const label of labels) {
    assert.ok(!/پیش‌نویس|Draft|draft/i.test(label), 'the label makes no draft claim: ' + label);
    assert.ok(/قوانین|Terms/.test(label), 'and it still says what the link opens: ' + label);
  }
  const html = await readFile(new URL('../worker/_public/account/auth.html', import.meta.url), 'utf8');
  const link = html.match(/<a href="(https:\/\/api\.zarbang\.ir\/terms\/)"[^>]*data-i18n="auth\.register\.termsLink">([^<]*)</);
  assert.ok(link, 'the served markup carries the label next to the Terms target');
  assert.equal(link[1], 'https://api.zarbang.ir/terms/', 'one canonical target, never a relative guess');
  assert.equal(link[2], labels[0], 'the markup fallback text equals the Persian catalogue value');
  assert.equal(/<a[^>]*terms[^>]*on[A-Z]/.test(html), false, 'and the link carries no inline handler');
});

test('the English registration screen still requires explicit consent and keeps the selected language on redirect', async () => {
  const page = runRegisterPage(async (url) => (url === '/api/customer/me'
    ? notFound
    : ok({ csrfToken: 'csrf-value', ok: true, status: 'pending' })), '?lang=en');
  page.elements['register-email'].value = 'english-consent@example.test';
  page.elements['register-password'].value = password;
  page.elements['register-confirm'].value = password;
  page.elements['register-terms'].checked = false;
  page.elements['register-view'].handlers.submit({ preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(page.calls.filter((call) => call.url === '/api/customer/register'), [],
    'English copy must not bypass the consent check');
  assert.equal(page.elements['register-error'].textContent,
    'You must accept the Zarbang Terms and Conditions to create an account.');
  assert.equal(page.elements['register-terms'].getAttribute('aria-invalid'), 'true');

  page.elements['register-terms'].checked = true;
  page.elements['register-view'].handlers.submit({ preventDefault() {} });
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  const register = page.calls.find((call) => call.url === '/api/customer/register');
  assert.ok(register, 'consent and account details reach the API');
  const body = JSON.parse(register.body);
  assert.equal(body.termsAccepted, true);
  assert.equal(body.email, 'english-consent@example.test');
  assert.equal(page.navigated.includes('/account/pending?lang=en'), true,
    'the pending screen keeps the selected language');
});

test('the registration screen closes gracefully when the capability endpoint reports registration disabled', async () => {
  const page = runRegisterPage(async (url) => {
    if (url === '/api/customer/me') return notFound;
    if (url === '/api/customer/config') return ok({ registrationEnabled: false, termsVersion: 'zarbang-terms-v1', languages: ['fa', 'en'] });
    return ok({ csrfToken: 'csrf-value', ok: true });
  });
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(page.elements['register-view'].hidden, true, 'the closed registration form is not shown');
  assert.equal(page.elements['login-view'].hidden, false, 'an existing customer still reaches sign-in');
  assert.equal(page.elements['auth-notice'].hidden, false);
  assert.match(page.elements['auth-notice'].textContent, /ثبت‌نام عمومی هنوز باز نشده/);
  assert.equal(page.navigated.includes('/account/login'), true);
  assert.equal(page.calls.some((call) => call.url === '/api/customer/register'), false);
});

test('an older Worker without the capability route leaves the registration form available', async () => {
  const page = runRegisterPage(async (url) => {
    if (url === '/api/customer/me') return notFound;
    if (url === '/api/customer/config') return { ok: false, status: 404, json: async () => ({ error: 'Not found' }) };
    return ok({ csrfToken: 'csrf-value', ok: true });
  });
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(page.elements['register-view'].hidden, false, 'an unknown capability response never guesses closed');
  assert.equal(page.navigated.length, 0);
});
