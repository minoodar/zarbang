import { cookie, expiredCookie, readCookies } from './auth.js';
import {
  consumeEmailToken, CUSTOMER_RESET_TTL_MS, CUSTOMER_VERIFY_TTL_MS, emailTokenOwnerSql,
  hashEmailToken, issueEmailToken, queueCustomerEmail, renderEmailMessage, renderPasswordChangedMessage,
  requireCustomerEmailDelivery
} from './customer-email.js';
import {
  customerAuthEnabled, customerEmailEnabled, customerRegistrationEnabled, customerTestRegistrationEnabled
} from './customer-flags.js';
import {
  constantTimeEqual, fromBase64Url, keyedHash, randomBytes, randomToken, toBase64Url
} from './security.js';
import { currentTermsVersion } from './terms-store.js';
import { opsState, requireOpsEnabled } from './ops-switches.js';
import {
  HttpError, validateClaimedTermsVersion, validateConsentLanguage, validateCustomerDisplayName,
  validatePassword, validateTermsAcceptance
} from './validation.js';

const encoder = new TextEncoder();

export const CUSTOMER_PASSWORD_ALGORITHM = 'pbkdf2-sha256-customer-pepper-v1';
export const CUSTOMER_PASSWORD_ITERATIONS = 100000;
export const CUSTOMER_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
export const CUSTOMER_ABSOLUTE_MS = 30 * 24 * 60 * 60 * 1000;
export const CUSTOMER_CSRF_MS = 10 * 60 * 1000;
export const CUSTOMER_SESSION_COOKIE = '__Host-zarbang_customer_session';
export const CUSTOMER_CSRF_COOKIE = '__Host-zarbang_customer_csrf';

// The name of the shipped draft document at /terms/. It is deliberately NOT a consent target any more: a
// registration may only record acceptance of a version the owner published into terms_versions, because that is the
// only text an insert trigger makes immutable. The constant survives as the label the admin panel uses to explain
// what the file being served is, and as the reserved number that keeps the first publish at v2.
export const CUSTOMER_TERMS_VERSION = 'zarbang-terms-v1';
// One fixed, non-revealing message for the gate above. It names the operator action, never the customer's request.
const TERMS_PUBLICATION_REQUIRED = 'Terms publication is required before accounts can be created';

const CUSTOMER_PASSWORD_SALT_BYTES = 16;
const CUSTOMER_PASSWORD_DERIVED_BYTES = 32;
const CUSTOMER_PASSWORD_MIN_LENGTH = 14;
const CUSTOMER_PASSWORD_MAX_LENGTH = 128;
const CUSTOMER_PASSWORD_HASH_MAX_LENGTH = 128;
const CUSTOMER_PASSWORD_PEPPER_CONTEXT = 'zarbang:customer-password-pepper:v1';
const CUSTOMER_CSRF_NAMESPACE = 'customer-csrf:';
const CUSTOMER_SESSION_NAMESPACE = 'customer-session:';
const CUSTOMER_RATE_KINDS = new Set(['login-ip', 'login-account', 'register-ip', 'signup-quota', 'verify-request-ip', 'forgot-ip', 'reset-ip', 'auction-bid', 'auction-join', 'fulfilment-delivery']);
const CUSTOMER_LOGIN_IP_WINDOW_MS = 15 * 60 * 1000;
const CUSTOMER_LOGIN_IP_FAILURE_LIMIT = 5;
const CUSTOMER_LOGIN_IP_LOCK_MS = 15 * 60 * 1000;
// The account key is derived from the submitted email, so a tight per-account lock would let anyone freeze a
// real customer by guessing wrong. The v1 policy leans on a bounded progressive delay and only hard-locks a
// sustained burst: 25 failures in six hours, an initial fifteen-minute lock capped at one hour.
const CUSTOMER_ACCOUNT_WINDOW_MS = 6 * 60 * 60 * 1000;
const CUSTOMER_ACCOUNT_FAILURE_LIMIT = 25;
const CUSTOMER_ACCOUNT_LOCK_MS = 15 * 60 * 1000;
const CUSTOMER_ACCOUNT_LOCK_MAX_MS = 60 * 60 * 1000;
const CUSTOMER_LOGIN_DELAY_BASE_MS = 250;
const CUSTOMER_LOGIN_DELAY_MAX_MS = 2000;
const CUSTOMER_LOGIN_DELAY_MAX_EXPONENT = 5;
const CUSTOMER_LOCK_ESCALATION_MAX_STEPS = 2;
const CUSTOMER_SIGNUP_WINDOW_MS = 24 * 60 * 60 * 1000;
const CUSTOMER_SIGNUP_LIMIT = 5;
// Upper bound for an operator-raised sign-up cap. Some mobile networks hand many subscribers one shared
// exit address, so the per-address daily quota needs tuning without a code deploy; the ceiling keeps a typo
// from quietly removing the anti-abuse limit altogether.
const CUSTOMER_SIGNUP_LIMIT_MAX = 50;
const CUSTOMER_SIGNUP_LOCK_MS = 24 * 60 * 60 * 1000;
const CUSTOMER_PRUNE_BATCH = 200;
const CUSTOMER_PRUNE_GRACE_MS = 24 * 60 * 60 * 1000;
// Independent throttles for the email lifecycle. None share a key with the login namespaces, so recovery
// traffic can never lock a real customer out of signing in. Recovery requests stay uniform (always 200) and
// only suppress the queued action past their threshold; token attempts are the one place a 429 is allowed.
const CUSTOMER_VERIFY_REQUEST_WINDOW_MS = 15 * 60 * 1000;
const CUSTOMER_VERIFY_REQUEST_LIMIT = 8;
const CUSTOMER_FORGOT_WINDOW_MS = 15 * 60 * 1000;
const CUSTOMER_FORGOT_LIMIT = 10;
const CUSTOMER_RESET_WINDOW_MS = 15 * 60 * 1000;
const CUSTOMER_RESET_LIMIT = 12;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const EMAIL_PATTERN = /^[a-z0-9](?:[a-z0-9._%+-]*[a-z0-9])?@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;
// Session ids are opaque random tokens; the pattern only bounds the shape before the customer-scoped lookup.
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const DUMMY_PASSWORD_HASH = CUSTOMER_PASSWORD_ALGORITHM + '$' + CUSTOMER_PASSWORD_ITERATIONS +
  '$' + 'A'.repeat(22) + '$' + 'A'.repeat(43);
const CUSTOMER_AUDIT_ACTIONS = new Set([
  'customer.register', 'customer.register.duplicate', 'customer.login', 'customer.login.failed',
  'customer.logout', 'customer.session.logout_all', 'customer.session.revoke', 'customer.verify_email.request',
  'customer.verify_email', 'customer.password.forgot', 'customer.password.reset'
]);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

function requireCustomerSecrets(env) {
  if (typeof env.HASH_KEY !== 'string' || env.HASH_KEY.length < 32) throw new HttpError(500, 'Customer authentication is unavailable');
  if (typeof env.CUSTOMER_PASSWORD_PEPPER !== 'string' || env.CUSTOMER_PASSWORD_PEPPER.length < 32) throw new HttpError(500, 'Customer authentication is unavailable');
}

// The gate predicates themselves live in customer-flags.js (shared with customer-email.js, which must not import
// this module). They are re-exported here so every customer-facing consumer reads the flags from one place.
export {
  customerAuthEnabled, customerEmailEnabled, customerRegistrationEnabled, customerSurfaceLive,
  customerTestRegistrationEnabled, flagOn
} from './customer-flags.js';

// Two layers, both required: the environment ceiling in customer-flags.js (which also demands the signing key and the
// password pepper, so a switch cannot open a surface that could not safely serve it) and the Owner's stored switch from
// Phase P1, which is the one that can be flipped without a redeploy. Either one closed answers the same 404, so a
// visitor cannot tell an unconfigured environment from a capability the Owner has closed.
async function requireCustomerEnabled(env) {
  if (!customerAuthEnabled(env)) throw new HttpError(404, 'Not found');
  requireCustomerSecrets(env);
  await requireOpsEnabled(env, 'customer_accounts');
}

// Independent gate for the email lifecycle (verification and recovery). Disabled fails closed as a 404 so no
// token can be requested or consumed; the adapter and encryption-key checks live in customer-email.js.
function requireCustomerEmailEnabled(env) {
  if (!customerEmailEnabled(env)) throw new HttpError(404, 'Not found');
}

// Controlled single-recipient delivery test. Public registration stays gated by CUSTOMER_REGISTRATION_ENABLED
// alone, and that flag must remain unset for this path to matter at all: it exists so one real mailbox can be
// walked through registration, the encrypted outbox and the live transport without opening account creation to
// anyone. It fails closed in every dimension — the switch must hold the exact string 'true', the list must be a
// non-empty string of at most CUSTOMER_TEST_EMAILS_MAX entries, and each entry is put through the same
// normalisation and validation a submitted address goes through, so a wildcard, a bare domain, a stray fragment or
// an over-long list disables the path instead of partially applying it. A typo can therefore only close the door,
// never widen it. The allowlist never narrows an open surface: while registration is genuinely enabled every
// function here returns null and the customer routes behave exactly as they did before, which is what keeps local
// development and the existing tests untouched.
const CUSTOMER_TEST_EMAILS_MAX = 5;
const CUSTOMER_TEST_EMAILS_SPLIT = /[,;\s]+/;

function testRegistrationEmails(env) {
  if (!customerTestRegistrationEnabled(env)) return null;
  const raw = env.CUSTOMER_TEST_REGISTRATION_EMAILS;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const entries = raw.split(CUSTOMER_TEST_EMAILS_SPLIT).filter((entry) => entry !== '');
  if (entries.length === 0 || entries.length > CUSTOMER_TEST_EMAILS_MAX) return null;
  const emails = [];
  for (const entry of entries) {
    let email;
    try {
      email = normalizeCustomerEmail(entry);
    } catch (_) {
      return null;
    }
    if (!emails.includes(email)) emails.push(email);
  }
  return emails.length === 0 ? null : emails;
}

// The one condition under which account creation is admitted from the allowlist rather than the public flag.
function testOnlyAdmission(env) {
  if (customerRegistrationEnabled(env)) return null;
  return testRegistrationEmails(env);
}

// A malformed submitted address is simply not admitted: it must answer the same 404 the closed route already
// returns, rather than a 400 that would announce the test path exists.
function testAdmitsEmail(emails, value) {
  if (typeof value !== 'string') return false;
  try {
    return emails.includes(normalizeCustomerEmail(value));
  } catch (_) {
    return false;
  }
}

// While accounts can only be created through the allowlist, the two routes that queue mail are limited to the same
// addresses. They keep their uniform `{ok:true}` and their rate accounting: an outside address queues nothing,
// exactly as an unknown address does today, so this adds no probe and no new status code.
function admitsQueuedEmail(env, email) {
  const emails = testOnlyAdmission(env);
  return emails === null || emails.includes(email);
}

function decodeCanonicalBase64Url(value, byteLength) {
  if (typeof value !== 'string' || !BASE64URL_PATTERN.test(value)) return null;
  let decoded;
  try { decoded = fromBase64Url(value); } catch (_) { return null; }
  return decoded.byteLength === byteLength && toBase64Url(decoded) === value ? decoded : null;
}

async function customerPepperKey(env) {
  const baseKey = await crypto.subtle.importKey(
    'raw', encoder.encode(env.CUSTOMER_PASSWORD_PEPPER), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const derived = new Uint8Array(await crypto.subtle.sign('HMAC', baseKey, encoder.encode(CUSTOMER_PASSWORD_PEPPER_CONTEXT)));
  return crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

async function pepperedCustomerPassword(env, password) {
  const key = await customerPepperKey(env);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(String(password))));
}

async function deriveCustomerPasswordBits(material, salt) {
  const key = await crypto.subtle.importKey('raw', material, 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: CUSTOMER_PASSWORD_ITERATIONS },
    key,
    CUSTOMER_PASSWORD_DERIVED_BYTES * 8
  ));
}

export async function hashCustomerPassword(env, password) {
  requireCustomerSecrets(env);
  validatePassword(password);
  const material = await pepperedCustomerPassword(env, password);
  const salt = randomBytes(CUSTOMER_PASSWORD_SALT_BYTES);
  const bits = await deriveCustomerPasswordBits(material, salt);
  return CUSTOMER_PASSWORD_ALGORITHM + '$' + CUSTOMER_PASSWORD_ITERATIONS + '$' + toBase64Url(salt) + '$' + toBase64Url(bits);
}

export async function verifyCustomerPassword(env, password, stored) {
  requireCustomerSecrets(env);
  if (typeof stored !== 'string' || stored.length > CUSTOMER_PASSWORD_HASH_MAX_LENGTH) return false;
  const parts = stored.split('$');
  if (parts.length !== 4) return false;
  const [algorithm, iterations, saltValue, hashValue] = parts;
  if (algorithm !== CUSTOMER_PASSWORD_ALGORITHM || iterations !== String(CUSTOMER_PASSWORD_ITERATIONS)) return false;
  const salt = decodeCanonicalBase64Url(saltValue, CUSTOMER_PASSWORD_SALT_BYTES);
  const expectedHash = decodeCanonicalBase64Url(hashValue, CUSTOMER_PASSWORD_DERIVED_BYTES);
  if (!salt || !expectedHash) return false;
  if (typeof password !== 'string' || password.length < CUSTOMER_PASSWORD_MIN_LENGTH || password.length > CUSTOMER_PASSWORD_MAX_LENGTH) return false;
  const material = await pepperedCustomerPassword(env, password);
  const bits = await deriveCustomerPasswordBits(material, salt);
  return constantTimeEqual(toBase64Url(bits), hashValue);
}

export function normalizeCustomerEmail(value) {
  if (typeof value !== 'string') throw new HttpError(400, 'Email must be text');
  const email = value.trim().normalize('NFC').toLocaleLowerCase('en-US');
  if (email.length < 5 || email.length > 254 || !EMAIL_PATTERN.test(email)) throw new HttpError(400, 'Email is invalid');
  const [local, domain] = email.split('@');
  if (local.length > 64 || domain.length > 253) throw new HttpError(400, 'Email is invalid');
  return email;
}

async function newCustomerCsrfToken(env) {
  const issued = Math.floor(Date.now() / 1000).toString(36);
  const nonce = randomToken(16);
  const unsigned = issued + '.' + nonce;
  return unsigned + '.' + await keyedHash(env.HASH_KEY, CUSTOMER_CSRF_NAMESPACE + unsigned);
}

async function verifyCustomerCsrfToken(env, token) {
  if (typeof token !== 'string' || token.length > 120) throw new HttpError(403, 'CSRF check failed');
  const parts = token.split('.');
  if (parts.length !== 3) throw new HttpError(403, 'CSRF check failed');
  const issuedAt = Number.parseInt(parts[0], 36) * 1000;
  const now = Date.now();
  if (!Number.isSafeInteger(issuedAt) || issuedAt > now + 60000 || now - issuedAt > CUSTOMER_CSRF_MS) {
    throw new HttpError(403, 'CSRF token expired');
  }
  const expected = await keyedHash(env.HASH_KEY, CUSTOMER_CSRF_NAMESPACE + parts[0] + '.' + parts[1]);
  if (!constantTimeEqual(expected, parts[2])) throw new HttpError(403, 'CSRF check failed');
}

function requireCustomerOrigin(request) {
  const origin = request.headers.get('Origin');
  if (!origin) throw new HttpError(403, 'Origin check failed');
  let parsed;
  try { parsed = new URL(origin); } catch (_) { throw new HttpError(403, 'Origin check failed'); }
  if (parsed.origin !== new URL(request.url).origin) throw new HttpError(403, 'Origin check failed');
}

async function requireCustomerCsrf(request, env) {
  const cookies = readCookies(request);
  const cookieToken = cookies[CUSTOMER_CSRF_COOKIE];
  const headerToken = request.headers.get('X-CSRF-Token');
  if (!cookieToken || !headerToken || cookieToken.length > 120 || headerToken.length > 120 || !constantTimeEqual(cookieToken, headerToken)) {
    throw new HttpError(403, 'CSRF check failed');
  }
  await verifyCustomerCsrfToken(env, headerToken);
}

async function requireCustomerStateChange(request, env) {
  requireCustomerOrigin(request);
  await requireCustomerCsrf(request, env);
}

// The auction surface needs these same primitives and must not reimplement any of them, so they leave this module as
// one frozen object that index.js hands to worker/src/auction-api.js. Injecting them keeps the dependency
// one-directional: an auction route cannot be reachable through a weaker gate than the account it belongs to.
export const customerGuards = Object.freeze({
  requireEnabled: requireCustomerEnabled,
  session: requireCustomerSession,
  stateChange: requireCustomerStateChange,
  ip: customerIp,
  rateKey: customerRateKey,
  assertUnlocked: assertCustomerRateNotLocked,
  recordAttempt: recordCustomerRateAttempt
});

// Every customer throttle and the sign-up quota are keyed on the client address. Through the Cloudflare edge
// CF-Connecting-IP is always present, so only local development may synthesize a stand-in bucket: outside local,
// a missing header would collapse every real client into one shared key and turn the per-address limits into an
// account-wide denial of service, so the request is refused instead of silently mis-bucketed.
function customerIp(request, env) {
  const ip = request.headers.get('CF-Connecting-IP');
  if (ip) return ip;
  if (env && env.ENVIRONMENT === 'local') return 'local-development';
  throw new HttpError(503, 'Client address is unavailable');
}

async function customerRateKey(env, kind, value) {
  if (!CUSTOMER_RATE_KINDS.has(kind)) throw new Error('Invalid customer rate limit kind');
  return keyedHash(env.HASH_KEY, 'customer-rate:' + kind + ':' + String(value));
}

async function assertCustomerRateNotLocked(env, key) {
  const now = Date.now();
  const row = await env.DB.prepare('SELECT locked_until, expires_at FROM customer_rate_limits WHERE key_hash = ?').bind(key).first();
  if (row && row.expires_at && row.expires_at <= now) {
    await env.DB.prepare('DELETE FROM customer_rate_limits WHERE key_hash = ?').bind(key).run();
    return;
  }
  if (row && row.locked_until && row.locked_until > now) throw new HttpError(429, 'Too many attempts. Try again later.');
}

async function recordCustomerRateAttempt(env, key, { windowMs, limit, lockMs }) {
  const now = Date.now();
  const resetAt = now - windowMs;
  const lockUntil = now + lockMs;
  const expiresAt = lockUntil + windowMs;
  await env.DB.prepare(`INSERT INTO customer_rate_limits(key_hash, failures, window_started_at, locked_until, expires_at)
    VALUES (?, 1, ?, NULL, ?)
    ON CONFLICT(key_hash) DO UPDATE SET
      failures = CASE WHEN customer_rate_limits.window_started_at < ? THEN 1 ELSE customer_rate_limits.failures + 1 END,
      window_started_at = CASE WHEN customer_rate_limits.window_started_at < ? THEN ? ELSE customer_rate_limits.window_started_at END,
      locked_until = CASE WHEN (CASE WHEN customer_rate_limits.window_started_at < ? THEN 1 ELSE customer_rate_limits.failures + 1 END) >= ? THEN ? ELSE customer_rate_limits.locked_until END,
      expires_at = excluded.expires_at`)
    .bind(key, now, expiresAt, resetAt, resetAt, now, resetAt, limit, lockUntil).run();
}

async function recordCustomerLoginIpFailure(env, key) {
  await recordCustomerRateAttempt(env, key, { windowMs: CUSTOMER_LOGIN_IP_WINDOW_MS, limit: CUSTOMER_LOGIN_IP_FAILURE_LIMIT, lockMs: CUSTOMER_LOGIN_IP_LOCK_MS });
}

function customerLockEscalation(failures, limit) {
  return Math.max(0, Math.min(failures - limit, CUSTOMER_LOCK_ESCALATION_MAX_STEPS));
}

function customerAccountLockMs(failures) {
  return Math.min(CUSTOMER_ACCOUNT_LOCK_MS * 2 ** customerLockEscalation(failures, CUSTOMER_ACCOUNT_FAILURE_LIMIT), CUSTOMER_ACCOUNT_LOCK_MAX_MS);
}

// Delay doubles per failed attempt on the account key and is capped, so a burst slows without an unbounded request.
export function customerLoginDelayMs(failures) {
  if (!(failures >= 1)) return 0;
  const exponent = Math.min(failures - 1, CUSTOMER_LOGIN_DELAY_MAX_EXPONENT);
  return Math.min(CUSTOMER_LOGIN_DELAY_BASE_MS * 2 ** exponent, CUSTOMER_LOGIN_DELAY_MAX_MS);
}

// Test seam: real Worker env never carries CUSTOMER_LOGIN_WAIT, so production always honours the bounded delay.
function waitCustomerLogin(env, ms) {
  if (ms <= 0) return Promise.resolve();
  const wait = env.CUSTOMER_LOGIN_WAIT;
  return typeof wait === 'function' ? wait(ms) : new Promise((resolve) => setTimeout(resolve, ms));
}

// Records one account failure, then extends the lock once past the threshold. Returns the outcome so the caller can
// pick between a delayed generic rejection and a rate-limit response; both emails follow this exact path.
async function accountLoginRejected(env, key, now = Date.now()) {
  await recordCustomerRateAttempt(env, key, { windowMs: CUSTOMER_ACCOUNT_WINDOW_MS, limit: CUSTOMER_ACCOUNT_FAILURE_LIMIT, lockMs: CUSTOMER_ACCOUNT_LOCK_MS });
  const row = await env.DB.prepare('SELECT failures, locked_until FROM customer_rate_limits WHERE key_hash = ?').bind(key).first();
  if (!row) return { locked: false, failures: 0 };
  const failures = Number(row.failures) || 0;
  let lockedUntil = Number(row.locked_until) || 0;
  if (customerLockEscalation(failures, CUSTOMER_ACCOUNT_FAILURE_LIMIT) > 0) {
    const target = now + customerAccountLockMs(failures);
    if (target > lockedUntil) {
      await env.DB.prepare('UPDATE customer_rate_limits SET locked_until = ?, expires_at = ? WHERE key_hash = ?')
        .bind(target, target + CUSTOMER_ACCOUNT_WINDOW_MS, key).run();
      lockedUntil = target;
    }
  }
  return { locked: lockedUntil > now, failures };
}

async function recordCustomerRegisterFailure(env, key) {
  await recordCustomerRateAttempt(env, key, { windowMs: CUSTOMER_LOGIN_IP_WINDOW_MS, limit: CUSTOMER_LOGIN_IP_FAILURE_LIMIT, lockMs: CUSTOMER_LOGIN_IP_LOCK_MS });
}

// The daily per-address sign-up cap. Customisation exists for mobile-operator NAT, where one exit address
// legitimately serves many customers. It is fail-safe in both directions: only a string (the shape every Worker
// environment variable actually arrives in) holding a whole number between 1 and the ceiling is honoured, and
// anything else falls back to the conservative default. A typo therefore cannot widen the cap, and it certainly
// cannot remove it.
function customerSignupLimit(env) {
  const raw = env.CUSTOMER_SIGNUP_LIMIT;
  if (typeof raw !== 'string') return CUSTOMER_SIGNUP_LIMIT;
  const configured = Number(raw);
  if (!Number.isSafeInteger(configured) || configured < 1 || configured > CUSTOMER_SIGNUP_LIMIT_MAX) return CUSTOMER_SIGNUP_LIMIT;
  return configured;
}

// Reserves the per-address daily sign-up slots in a single statement. The `<= ?` guard makes the
// update do nothing once the cap is reached, so concurrent requests cannot each pass a separate check; a
// `changes === 1` result is the only proof a slot was taken. Reserving before any insert keeps this fail-closed:
// a wasted slot is preferred to an over-quota account. No new table or column is needed (uses `failures`).
async function reserveCustomerSignupQuota(env, key, now = Date.now()) {
  const limit = customerSignupLimit(env);
  const resetAt = now - CUSTOMER_SIGNUP_WINDOW_MS;
  const lockUntil = now + CUSTOMER_SIGNUP_LOCK_MS;
  const expiresAt = lockUntil + CUSTOMER_SIGNUP_WINDOW_MS;
  const result = await env.DB.prepare(`INSERT INTO customer_rate_limits(key_hash, failures, window_started_at, locked_until, expires_at)
    VALUES (?, 1, ?, NULL, ?)
    ON CONFLICT(key_hash) DO UPDATE SET
      failures = CASE WHEN customer_rate_limits.window_started_at < ? THEN 1 ELSE customer_rate_limits.failures + 1 END,
      window_started_at = CASE WHEN customer_rate_limits.window_started_at < ? THEN ? ELSE customer_rate_limits.window_started_at END,
      locked_until = CASE WHEN (CASE WHEN customer_rate_limits.window_started_at < ? THEN 1 ELSE customer_rate_limits.failures + 1 END) >= ? THEN ? ELSE customer_rate_limits.locked_until END,
      expires_at = excluded.expires_at
    WHERE (CASE WHEN customer_rate_limits.window_started_at < ? THEN 1 ELSE customer_rate_limits.failures + 1 END) <= ?`)
    .bind(key, now, expiresAt, resetAt, resetAt, now, resetAt, limit, lockUntil, resetAt, limit).run();
  if (!result || !result.meta || Number(result.meta.changes) !== 1) throw new HttpError(429, 'Too many attempts. Try again later.');
}

async function clearCustomerRateFailures(env, key) {
  await env.DB.prepare('DELETE FROM customer_rate_limits WHERE key_hash = ?').bind(key).run();
}

async function pruneCustomerSessions(env, now = Date.now()) {
  // Two single-predicate bounded DELETEs, each of which uses idx_customer_sessions_expires. The old `OR` across
  // revoked_at and absolute_expires_at forced a full scan of customer_sessions. Revoked sessions are matched on
  // the leading index column; non-revoked sessions that passed absolute expiry are matched separately, so a
  // session revoked inside the grace window is still kept for support review rather than silently deleted.
  const expiredBefore = now - CUSTOMER_PRUNE_GRACE_MS;
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM customer_sessions WHERE id IN
      (SELECT id FROM customer_sessions WHERE revoked_at IS NOT NULL AND revoked_at < ? LIMIT ?)`)
      .bind(expiredBefore, CUSTOMER_PRUNE_BATCH),
    env.DB.prepare(`DELETE FROM customer_sessions WHERE id IN
      (SELECT id FROM customer_sessions WHERE revoked_at IS NULL AND absolute_expires_at <= ? LIMIT ?)`)
      .bind(expiredBefore, CUSTOMER_PRUNE_BATCH)
  ]);
}

async function pruneCustomerRateLimits(env, now = Date.now()) {
  await env.DB.prepare('DELETE FROM customer_rate_limits WHERE key_hash IN (SELECT key_hash FROM customer_rate_limits WHERE expires_at <= ? LIMIT ?)')
    .bind(now, CUSTOMER_PRUNE_BATCH).run();
}

async function pruneCustomerState(env, now = Date.now()) {
  // Audit logs are deliberately never pruned here; retention requires an owner-approved policy.
  await pruneCustomerSessions(env, now);
  await pruneCustomerRateLimits(env, now);
}

async function auditCustomer(env, action, customerId) {
  if (!CUSTOMER_AUDIT_ACTIONS.has(action)) throw new TypeError('Customer audit event is not allowlisted');
  const id = customerId == null ? null : String(customerId);
  if (id && !/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new TypeError('Customer audit entity id must be an opaque internal id');
  await env.DB.prepare('INSERT INTO customer_audit_logs(action, entity_type, entity_id, created_at) VALUES (?, ?, ?, ?)')
    .bind(action, 'customer', id, Date.now()).run();
}

async function readCustomerJson(request, maxBytes = 8 * 1024) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') || '')) throw new HttpError(415, 'Content-Type must be application/json');
  const statedLength = Number(request.headers.get('Content-Length') || 0);
  if (statedLength > maxBytes) throw new HttpError(413, 'Request body is too large');
  const text = await request.text();
  if (encoder.encode(text).byteLength > maxBytes) throw new HttpError(413, 'Request body is too large');
  let body;
  try { body = JSON.parse(text); } catch (_) { throw new HttpError(400, 'Request body is invalid JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Request body must be an object');
  return body;
}

async function issueCustomerCsrf(env) {
  requireCustomerSecrets(env);
  const token = await newCustomerCsrfToken(env);
  const response = json({ csrfToken: token });
  response.headers.append('Set-Cookie', cookie(CUSTOMER_CSRF_COOKIE, token, CUSTOMER_CSRF_MS / 1000));
  return response;
}

/** The Terms version a customer is asked to accept right now, or null while nothing has been published. Read-only
 *  callers use this; it never throws and never invents the draft name. */
export async function publishedTermsVersion(env) {
  const current = await currentTermsVersion(env);
  return current && current.version !== CUSTOMER_TERMS_VERSION ? current.version : null;
}

/**
 * The consent target registration is allowed to write, or a hard stop.
 *
 * Recording `terms_accepted_at` against the shipped draft bound every new account to a document whose own banner
 * said it was unreviewed and that no consent is collected against it, and a database without migration 0012 silently
 * accepted that fallback. Both are refused here instead: an account may only be created against an immutable
 * published row, so registration answers 503 until the owner publishes. 503 is the honest status — nothing about the
 * customer's request is wrong, and retrying becomes possible the moment the publish happens. The same answer covers
 * a database that lacks the table, because "no table" and "no published version" leave the operator the same single
 * action: publish.
 *
 * The reserved draft name can never be the target either, so a row that somehow claims `zarbang-terms-v1` stops
 * registration rather than quietly legitimising the draft.
 */
export async function requirePublishedTermsVersion(env) {
  const version = await publishedTermsVersion(env);
  if (!version) throw new HttpError(503, TERMS_PUBLICATION_REQUIRED);
  return version;
}

// Read-only capability metadata for the account documents. It carries no personal data and no secret, so the UI
// can hide registration affordances when that gate is closed while an older Worker without this route simply
// keeps the markup it already had. The API still enforces every gate regardless of what the page renders.
async function customerConfig(env) {
  return json({
    registrationEnabled: customerRegistrationEnabled(env) && (await opsState(env, 'customer_registration')).on,
    termsVersion: await publishedTermsVersion(env),
    languages: ['fa', 'en']
  });
}

function isDuplicateCustomerEmail(error) {
  return /UNIQUE constraint failed: customers\.email_normalized/i.test(String((error && error.message) || ''));
}

// Migration 0012 adds customers.terms_language, and a deployed database keeps its old shape until the owner applies
// it. Code can therefore run against a database without the column, so every statement that names it has a fallback
// that writes and reads the consent exactly as before instead of failing the request.
function isMissingConsentColumn(error) {
  const text = String((error && error.message) || '');
  // SQLite reports an absent column two ways: "no such column" for a read and "has no column named" for an INSERT.
  return /no such column|has no column named/i.test(text);
}

async function insertCustomerRecord(env, { id, email, passwordHash, now, displayName, termsVersion, termsLanguage }) {
  try {
    return await env.DB.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at, last_login_at,
      display_name, terms_accepted_at, terms_version, terms_language)
      VALUES (?, ?, ?, 'pending', ?, ?, NULL, ?, ?, ?, ?)`)
      .bind(id, email, passwordHash, now, now, displayName, now, termsVersion, termsLanguage).run();
  } catch (error) {
    if (!isMissingConsentColumn(error)) throw error;
    return await env.DB.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at, last_login_at,
      display_name, terms_accepted_at, terms_version)
      VALUES (?, ?, ?, 'pending', ?, ?, NULL, ?, ?, ?)`)
      .bind(id, email, passwordHash, now, now, displayName, now, termsVersion).run();
  }
}

async function registerCustomer(request, env) {
  // Account creation is gated by CUSTOMER_REGISTRATION_ENABLED, exactly as before, and nothing about the test
  // allowlist changes that: when the public flag is open this runs unchanged. When it is closed the route stays
  // closed — a 404 with no body read — unless the test allowlist parsed into a valid list, in which case the
  // submitted address is still unknown until the body is readable, so the not-admitted answer below is the same
  // 404 the closed route gives.
  // Phase P1 adds the stored switch to the public path only. The single-recipient delivery test keeps its original
  // meaning: it is opened by an environment allowlist for one address the Owner controls, and it stays reachable while
  // the public switch is closed so a real mailbox can still be walked through registration before the capability is
  // declared in operation. An open environment ceiling with the switch closed therefore closes registration, and does
  // not quietly fall through to the test allowlist.
  const envOpen = customerRegistrationEnabled(env);
  const open = envOpen && (await opsState(env, 'customer_registration')).on;
  const testEmails = open || envOpen ? null : testRegistrationEmails(env);
  if (!open && testEmails === null) throw new HttpError(404, 'Not found');
  await requireCustomerStateChange(request, env);
  const body = await readCustomerJson(request);
  if (testEmails !== null && !testAdmitsEmail(testEmails, body.email)) throw new HttpError(404, 'Not found');
  const ip = customerIp(request, env);
  // Fail before the first write when the email transport, key ring or link origin is not deliverable. Without
  // this, a configuration error surfaced only after the customer row and signup quota were committed, leaving a
  // pending account whose verification message could never be queued. The client address is resolved first so a
  // missing address still reports its own fail-closed 503 rather than being masked by a transport error.
  requireCustomerEmailDelivery(env);
  const rateKey = await customerRateKey(env, 'register-ip', ip);
  const signupKey = await customerRateKey(env, 'signup-quota', ip);
  await assertCustomerRateNotLocked(env, rateKey);
  await assertCustomerRateNotLocked(env, signupKey);
  const email = normalizeCustomerEmail(body.email);
  const password = validatePassword(body.password);
  // Consent and the optional handle are validated alongside the credentials, before any database read, so a
  // rejected payload looks identical for an existing and a never-seen address and cannot be used to probe accounts.
  validateTermsAcceptance(body.termsAccepted);
  // The version a customer accepted is decided here, from the database, and a version reported by the form is only
  // ever a claim checked against it. A stale claim — the form was rendered before the owner published a new
  // version — is rejected before the customer table is read at all, so it answers identically for a known and an
  // unknown address and cannot be used to probe accounts. A client that reports nothing (a cached page from before
  // this build) still gets the server's current version recorded, never its own label.
  //
  // Nothing published, nothing consented: the gate runs after every input check and before the first read of the
  // customers table or the signup quota, so an un-published Terms draft can never be recorded as consent and a
  // stopped registration leaves no row, no quota and no audit entry behind.
  const termsVersion = await requirePublishedTermsVersion(env);
  const claimedVersion = validateClaimedTermsVersion(body.termsVersion);
  if (claimedVersion !== null && claimedVersion !== termsVersion) {
    throw new HttpError(409, 'The terms have been updated. Review them and accept the current version.');
  }
  // Which language the customer actually read. Recorded only when it is one of the two published languages; no
  // header, cookie or default is used to guess it, so an older form leaves the field null.
  const termsLanguage = validateConsentLanguage(body.language);
  const displayName = validateCustomerDisplayName(body.displayName);

  const existing = await env.DB.prepare('SELECT id FROM customers WHERE email_normalized = ? LIMIT 1').bind(email).first();
  if (existing) {
    await verifyCustomerPassword(env, 'not-the-password-value', DUMMY_PASSWORD_HASH);
    await recordCustomerRegisterFailure(env, rateKey);
    await auditCustomer(env, 'customer.register.duplicate', null);
    await pruneCustomerRateLimits(env);
    return json({ ok: true, status: 'pending' });
  }

  const now = Date.now();
  await reserveCustomerSignupQuota(env, signupKey, now);
  const passwordHash = await hashCustomerPassword(env, password);
  const id = randomToken(16);
  try {
    await insertCustomerRecord(env, { id, email, passwordHash, now, displayName, termsVersion, termsLanguage });
  } catch (error) {
    if (isDuplicateCustomerEmail(error)) {
      await recordCustomerRegisterFailure(env, rateKey);
      await auditCustomer(env, 'customer.register.duplicate', null);
      return json({ ok: true, status: 'pending' });
    }
    throw error;
  }
  await clearCustomerRateFailures(env, rateKey);
  await auditCustomer(env, 'customer.register', id);
  await issueVerificationToken(env, { customerId: id, email, now });
  await pruneCustomerState(env, now);
  return json({ ok: true, status: 'pending' });
}

// Creates the 24-hour verification token for a freshly registered customer and, when the email subsystem is
// enabled, queues the encrypted delivery message. Registration is only reachable with email enabled (see
// customerRegistrationEnabled), so the token and the queued message are always minted together; the guard stays
// as defense in depth so a future caller cannot strand an unverified account with no delivery record.
async function issueVerificationToken(env, { customerId, email, now = Date.now() }) {
  const { rawToken, tokenHash } = await issueEmailToken(env, { customerId, purpose: 'verify_email', ttlMs: CUSTOMER_VERIFY_TTL_MS, now });
  if (!customerEmailEnabled(env)) return;
  const message = renderEmailMessage(env, { purpose: 'verify_email', email, rawToken });
  await queueCustomerEmail(env, { customerId, template: 'verify_email', idempotencyKey: 'verify_email:' + tokenHash, tokenHash, message, now });
}

async function loginCustomer(request, env) {
  await requireCustomerStateChange(request, env);
  const body = await readCustomerJson(request);
  const ipKey = await customerRateKey(env, 'login-ip', customerIp(request, env));
  await assertCustomerRateNotLocked(env, ipKey);
  const email = normalizeCustomerEmail(body.email);
  // The account key is derived from the submitted address whether or not it exists, so a lock never confirms an account.
  const accountKey = await customerRateKey(env, 'login-account', email);
  await assertCustomerRateNotLocked(env, accountKey);
  const password = validatePassword(body.password);
  const row = await env.DB.prepare(`SELECT id, password_hash, status, email_verified_at, created_at, updated_at, last_login_at
    FROM customers WHERE email_normalized = ? LIMIT 1`).bind(email).first();
  const verified = await verifyCustomerPassword(env, password, row ? row.password_hash : DUMMY_PASSWORD_HASH);

  // An account is only usable when it is both active AND has completed email verification; this also covers any
  // legacy active row that predates email_verified_at, which can never sign in until it re-verifies.
  if (!verified || !row || row.status !== 'active' || row.email_verified_at == null) {
    const now = Date.now();
    await recordCustomerLoginIpFailure(env, ipKey);
    await auditCustomer(env, 'customer.login.failed', row ? row.id : null);
    // Same account policy runs whether or not the address exists, so neither the delay nor the status discloses
    // which one is real. Only a sustained burst locks; otherwise the response is a bounded-delay generic 401.
    const { locked, failures } = await accountLoginRejected(env, accountKey, now);
    if (locked) throw new HttpError(429, 'Too many attempts. Try again later.');
    await waitCustomerLogin(env, customerLoginDelayMs(failures));
    await pruneCustomerRateLimits(env, now);
    throw new HttpError(401, 'Invalid email or password');
  }

  const now = Date.now();
  const sessionId = randomToken(12);
  const sessionToken = randomToken(32);
  const tokenHash = await keyedHash(env.HASH_KEY, CUSTOMER_SESSION_NAMESPACE + sessionToken);
  const csrfToken = await newCustomerCsrfToken(env);
  try {
    await env.DB.batch([
      env.DB.prepare('UPDATE customers SET last_login_at = ?, updated_at = ? WHERE id = ?').bind(now, now, row.id),
      env.DB.prepare(`INSERT INTO customer_sessions(id, customer_id, token_hash, created_at, last_seen_at, absolute_expires_at, revoked_at)
        VALUES (?, ?, ?, ?, ?, ?, NULL)`).bind(sessionId, row.id, tokenHash, now, now, now + CUSTOMER_ABSOLUTE_MS),
      env.DB.prepare('INSERT INTO customer_audit_logs(action, entity_type, entity_id, created_at) VALUES (?, ?, ?, ?)')
        .bind('customer.login', 'customer', row.id, now)
    ]);
  } catch (error) {
    if (isDuplicateCustomerEmail(error)) throw new HttpError(409, 'Customer could not be signed in');
    throw error;
  }
  await clearCustomerRateFailures(env, ipKey);
  await clearCustomerRateFailures(env, accountKey);
  await pruneCustomerState(env, now);

  const response = json({ ok: true, csrfToken, sessionExpiresAt: now + CUSTOMER_ABSOLUTE_MS });
  response.headers.append('Set-Cookie', cookie(CUSTOMER_SESSION_COOKIE, sessionToken, CUSTOMER_ABSOLUTE_MS / 1000));
  response.headers.append('Set-Cookie', cookie(CUSTOMER_CSRF_COOKIE, csrfToken, CUSTOMER_CSRF_MS / 1000));
  return response;
}

async function revokeCustomerSession(env, sessionId, now = Date.now()) {
  await env.DB.prepare('UPDATE customer_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').bind(now, sessionId).run();
}

// The consent columns a session read needs. terms_language only exists from migration 0012, so a database that has
// not had it applied falls back to the previous statement rather than breaking sign-in.
async function readCustomerSessionRow(env, tokenHash) {
  const select = `SELECT s.id, s.customer_id, s.created_at, s.last_seen_at, s.absolute_expires_at, s.revoked_at,
      c.email_normalized, c.status, c.email_verified_at, c.created_at AS customer_created_at, c.last_login_at,
      c.display_name, c.terms_accepted_at, c.terms_version`;
  const from = ` FROM customer_sessions AS s
    JOIN customers AS c ON c.id = s.customer_id
    WHERE s.token_hash = ? LIMIT 1`;
  try {
    return await env.DB.prepare(select + ', c.terms_language' + from).bind(tokenHash).first();
  } catch (error) {
    if (!isMissingConsentColumn(error)) throw error;
    return await env.DB.prepare(select + from).bind(tokenHash).first();
  }
}

// Guarded here as well as in handleCustomer so any future caller inherits the same fail-closed behavior.
export async function getCustomerSession(request, env) {
  await requireCustomerEnabled(env);
  const token = readCookies(request)[CUSTOMER_SESSION_COOKIE];
  if (!token || token.length > 120) return null;
  const tokenHash = await keyedHash(env.HASH_KEY, CUSTOMER_SESSION_NAMESPACE + token);
  const row = await readCustomerSessionRow(env, tokenHash);
  const now = Date.now();
  if (!row || row.revoked_at || row.absolute_expires_at <= now || now - row.last_seen_at > CUSTOMER_IDLE_MS) {
    if (row && !row.revoked_at) await revokeCustomerSession(env, row.id, now);
    return null;
  }
  // Defense in depth: a session only authenticates while the account is both active and email-verified, so an
  // account un-verified or suspended after the session was minted loses access immediately.
  if (row.status !== 'active' || row.email_verified_at == null) {
    await revokeCustomerSession(env, row.id, now);
    return null;
  }
  if (now - row.last_seen_at > 30000) {
    await env.DB.prepare('UPDATE customer_sessions SET last_seen_at = ? WHERE id = ? AND revoked_at IS NULL').bind(now, row.id).run();
  }
  return row;
}

async function requireCustomerSession(request, env) {
  const session = await getCustomerSession(request, env);
  if (!session) throw new HttpError(401, 'Authentication required');
  return session;
}

async function customerMe(request, env) {
  const session = await requireCustomerSession(request, env);
  return json({
    authenticated: true,
    id: session.customer_id,
    email: session.email_normalized,
    status: session.status,
    createdAt: session.customer_created_at,
    lastLoginAt: session.last_login_at,
    displayName: session.display_name || null,
    termsAcceptedAt: session.terms_accepted_at,
    termsVersion: session.terms_version || null,
    termsLanguage: session.terms_language || null,
    sessionExpiresAt: session.absolute_expires_at
  });
}

async function customerSessions(request, env) {
  const session = await requireCustomerSession(request, env);
  const result = await env.DB.prepare(`SELECT id, created_at, last_seen_at, absolute_expires_at
    FROM customer_sessions WHERE customer_id = ? AND revoked_at IS NULL AND absolute_expires_at > ?
    ORDER BY created_at DESC LIMIT 20`).bind(session.customer_id, Date.now()).all();
  return json({
    sessions: (result.results || []).map((row) => ({
      id: row.id,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
      expiresAt: row.absolute_expires_at,
      current: row.id === session.id
    }))
  });
}

async function customerLogout(request, env) {
  await requireCustomerStateChange(request, env);
  const session = await requireCustomerSession(request, env);
  await revokeCustomerSession(env, session.id);
  await auditCustomer(env, 'customer.logout', session.customer_id);
  const response = json({ ok: true });
  response.headers.append('Set-Cookie', expiredCookie(CUSTOMER_SESSION_COOKIE));
  response.headers.append('Set-Cookie', expiredCookie(CUSTOMER_CSRF_COOKIE));
  return response;
}

async function customerLogoutAll(request, env) {
  await requireCustomerStateChange(request, env);
  const session = await requireCustomerSession(request, env);
  const now = Date.now();
  await env.DB.prepare('UPDATE customer_sessions SET revoked_at = ? WHERE customer_id = ? AND revoked_at IS NULL')
    .bind(now, session.customer_id).run();
  await auditCustomer(env, 'customer.session.logout_all', session.customer_id);
  const response = json({ ok: true });
  response.headers.append('Set-Cookie', expiredCookie(CUSTOMER_SESSION_COOKIE));
  response.headers.append('Set-Cookie', expiredCookie(CUSTOMER_CSRF_COOKIE));
  return response;
}

// Ends one other session of the authenticated customer. The UPDATE is scoped by customer_id, so an id belonging
// to another account matches zero rows and is refused; revoking the session in use is deliberately rejected here
// because only /logout clears the session cookie, and an action that silently invalidated its own caller would
// leave a live cookie pointing at a revoked row.
async function customerSessionRevoke(request, env) {
  await requireCustomerStateChange(request, env);
  const session = await requireCustomerSession(request, env);
  const body = await readCustomerJson(request);
  const sessionId = typeof body.sessionId === 'string' && SESSION_ID_PATTERN.test(body.sessionId) ? body.sessionId : null;
  if (!sessionId) throw new HttpError(400, 'Session id is invalid');
  if (sessionId === session.id) throw new HttpError(400, 'Sign out to end this device session');
  const result = await env.DB.prepare('UPDATE customer_sessions SET revoked_at = ? WHERE id = ? AND customer_id = ? AND revoked_at IS NULL')
    .bind(Date.now(), sessionId, session.customer_id).run();
  if (!result || !result.meta || Number(result.meta.changes) !== 1) throw new HttpError(404, 'Session not found');
  await auditCustomer(env, 'customer.session.revoke', session.customer_id);
  return json({ ok: true });
}

function requireCustomerToken(value) {
  if (typeof value !== 'string' || !BASE64URL_PATTERN.test(value) || value.length < 32 || value.length > 128) {
    throw new HttpError(400, 'Token is invalid');
  }
  return value;
}

// Soft IP throttle used by recovery: it records the attempt but never throws, so the response stays uniform and
// the account is never locked. Past the threshold the caller only suppresses the queued action.
async function customerSoftRateExceeded(env, key, { windowMs, limit }, now = Date.now()) {
  await recordCustomerRateAttempt(env, key, { windowMs, limit, lockMs: windowMs });
  const row = await env.DB.prepare('SELECT failures, window_started_at FROM customer_rate_limits WHERE key_hash = ?').bind(key).first();
  if (!row) return false;
  return Number(row.window_started_at) > now - windowMs && Number(row.failures) > limit;
}

async function requestCustomerVerification(request, env) {
  requireCustomerEmailEnabled(env);
  await requireCustomerStateChange(request, env);
  const body = await readCustomerJson(request);
  const ip = customerIp(request, env);
  const rateKey = await customerRateKey(env, 'verify-request-ip', ip);
  await assertCustomerRateNotLocked(env, rateKey);
  const email = normalizeCustomerEmail(body.email);
  // Registration's preflight, before any write: a broken transport must not supersede the live link first.
  requireCustomerEmailDelivery(env);
  await recordCustomerRateAttempt(env, rateKey, { windowMs: CUSTOMER_VERIFY_REQUEST_WINDOW_MS, limit: CUSTOMER_VERIFY_REQUEST_LIMIT, lockMs: CUSTOMER_VERIFY_REQUEST_WINDOW_MS });
  const now = Date.now();
  // Same uniform ok whether or not the address exists. Only a still-pending account gets a fresh link; an
  // active or absent address changes nothing, so a resend cannot downgrade an account or confirm existence. During
  // a test-only registration window, `admitsQueuedEmail` keeps an address outside the allowlist in that same
  // queues-nothing branch.
  const row = await env.DB.prepare('SELECT id, status FROM customers WHERE email_normalized = ? LIMIT 1').bind(email).first();
  if (row && row.status === 'pending' && admitsQueuedEmail(env, email)) {
    const { rawToken, tokenHash } = await issueEmailToken(env, { customerId: row.id, purpose: 'verify_email', ttlMs: CUSTOMER_VERIFY_TTL_MS, now });
    const message = renderEmailMessage(env, { purpose: 'verify_email', email, rawToken });
    await queueCustomerEmail(env, { customerId: row.id, template: 'verify_email', idempotencyKey: 'verify_email:' + tokenHash, tokenHash, message, now });
    await auditCustomer(env, 'customer.verify_email.request', row.id);
  }
  await pruneCustomerRateLimits(env, now);
  return json({ ok: true });
}

async function confirmCustomerVerification(request, env) {
  requireCustomerEmailEnabled(env);
  await requireCustomerStateChange(request, env);
  const body = await readCustomerJson(request);
  const rawToken = requireCustomerToken(body.token);
  const tokenHash = await hashEmailToken(rawToken);
  const now = Date.now();
  const opId = randomToken(12);
  // Activation lives in the same batch as the guarded token claim and keys off this operation's consumed_by id,
  // so exactly one of any racing confirmations flips the account. email_verified_at is stamped only when it is
  // still NULL, so a stale token can never downgrade an active account or rewrite an existing verification time.
  const dependent = [
    env.DB.prepare(`UPDATE customers SET status = 'active', email_verified_at = COALESCE(email_verified_at, ?), updated_at = ?
      WHERE id = ${emailTokenOwnerSql()} AND status IN ('pending', 'active') AND (status = 'pending' OR email_verified_at IS NULL)`)
      .bind(now, now, tokenHash, opId)
  ];
  // The claim itself is guarded by account state: a suspended, missing or otherwise non-qualifying account never
  // wins the claim, so email verification can never bypass a suspended account or consume its token.
  const { claimed, customerId } = await consumeEmailToken(env, {
    tokenHash,
    purpose: 'verify_email',
    opId,
    now,
    claimGuardSql: ` AND (SELECT c.status FROM customers c WHERE c.id = customer_email_tokens.customer_id) IN ('pending', 'active')`,
    dependent
  });
  if (!claimed) throw new HttpError(400, 'Verification link is invalid or expired');
  // Return an active result only when the dependent update genuinely left the account active AND verified; a
  // consumed token whose activation did not take effect never reports success.
  const state = await env.DB.prepare('SELECT status, email_verified_at FROM customers WHERE id = ?').bind(customerId).first();
  if (!state || state.status !== 'active' || state.email_verified_at == null) throw new HttpError(400, 'Verification link is invalid or expired');
  await auditCustomer(env, 'customer.verify_email', customerId);
  return json({ ok: true, status: 'active' });
}

async function forgotCustomerPassword(request, env) {
  requireCustomerEmailEnabled(env);
  await requireCustomerStateChange(request, env);
  const body = await readCustomerJson(request);
  const ip = customerIp(request, env);
  const email = normalizeCustomerEmail(body.email);
  // Registration's preflight, before any write: a broken transport must not supersede the live link first.
  requireCustomerEmailDelivery(env);
  const rateKey = await customerRateKey(env, 'forgot-ip', ip);
  const now = Date.now();
  const throttled = await customerSoftRateExceeded(env, rateKey, { windowMs: CUSTOMER_FORGOT_WINDOW_MS, limit: CUSTOMER_FORGOT_LIMIT }, now);
  // Recovery is scoped to accounts that can actually sign in (active). Pending and disabled addresses, and
  // unknown ones, all receive the identical ok response, and no account-level lock key is ever written here. The
  // same holds for an address outside a test-only registration allowlist: identical ok, nothing queued.
  if (!throttled) {
    const row = await env.DB.prepare('SELECT id, status FROM customers WHERE email_normalized = ? LIMIT 1').bind(email).first();
    if (row && row.status === 'active' && admitsQueuedEmail(env, email)) {
      const { rawToken, tokenHash } = await issueEmailToken(env, { customerId: row.id, purpose: 'password_reset', ttlMs: CUSTOMER_RESET_TTL_MS, now });
      const message = renderEmailMessage(env, { purpose: 'password_reset', email, rawToken });
      await queueCustomerEmail(env, { customerId: row.id, template: 'password_reset', idempotencyKey: 'password_reset:' + tokenHash, tokenHash, message, now });
      await auditCustomer(env, 'customer.password.forgot', row.id);
    }
  }
  await pruneCustomerRateLimits(env, now);
  return json({ ok: true });
}

async function resetCustomerPassword(request, env) {
  requireCustomerEmailEnabled(env);
  await requireCustomerStateChange(request, env);
  const body = await readCustomerJson(request);
  const ip = customerIp(request, env);
  const rateKey = await customerRateKey(env, 'reset-ip', ip);
  await assertCustomerRateNotLocked(env, rateKey);
  const rawToken = requireCustomerToken(body.token);
  const password = validatePassword(body.password);
  const now = Date.now();
  const tokenHash = await hashEmailToken(rawToken);
  // Bound PBKDF2 to genuinely live tokens before hashing, then always charge the attempt against the reset key.
  const live = await env.DB.prepare('SELECT id FROM customer_email_tokens WHERE token_hash = ? AND purpose = ? AND consumed_at IS NULL AND expires_at > ? LIMIT 1')
    .bind(tokenHash, 'password_reset', now).first();
  await recordCustomerRateAttempt(env, rateKey, { windowMs: CUSTOMER_RESET_WINDOW_MS, limit: CUSTOMER_RESET_LIMIT, lockMs: CUSTOMER_RESET_WINDOW_MS });
  if (!live) throw new HttpError(400, 'Reset link is invalid or expired');
  const passwordHash = await hashCustomerPassword(env, password);
  const opId = randomToken(12);
  // Everything that must succeed together runs in the one atomic batch that also claims the token: change the
  // password, revoke every session, supersede the customer's other still-open recovery tokens, and record the
  // durable audit row. The claim guard restricts to an active account, so a suspended account's token is never
  // consumed and its password is never changed. Each dependent write is keyed to this operation's consumed_by id,
  // so a lost race applies zero rows. The supersede runs after the winning token is already marked consumed, so
  // it retires the older links but can never touch the winning token or a genuinely new reset issued afterwards.
  const owner = emailTokenOwnerSql();
  const dependent = [
    env.DB.prepare(`UPDATE customers SET password_hash = ?, updated_at = ? WHERE id = ${owner}`).bind(passwordHash, now, tokenHash, opId),
    env.DB.prepare(`UPDATE customer_sessions SET revoked_at = ? WHERE customer_id = ${owner} AND revoked_at IS NULL`).bind(now, tokenHash, opId),
    env.DB.prepare(`UPDATE customer_email_tokens SET consumed_at = ?, consumed_by = 'reset_completed' WHERE customer_id = ${owner} AND purpose = 'password_reset' AND consumed_at IS NULL`).bind(now, tokenHash, opId),
    env.DB.prepare(`INSERT INTO customer_audit_logs(action, entity_type, entity_id, created_at)
      SELECT 'customer.password.reset', 'customer', ${owner}, ? WHERE ${owner} IS NOT NULL`).bind(tokenHash, opId, now, tokenHash, opId)
  ];
  const { claimed, customerId } = await consumeEmailToken(env, {
    tokenHash,
    purpose: 'password_reset',
    opId,
    now,
    claimGuardSql: ` AND (SELECT c.status FROM customers c WHERE c.id = customer_email_tokens.customer_id) = 'active'`,
    dependent
  });
  if (!claimed) throw new HttpError(400, 'Reset link is invalid or expired');
  // The password change is committed and cannot be rolled back here, so the owner notice is intentionally
  // best-effort: a queueing fault is logged without any secret or personal data and never turns a successful
  // reset into an error. No token is minted and no session is created; the customer must sign in anew.
  if (customerEmailEnabled(env)) {
    try {
      const account = await env.DB.prepare('SELECT email_normalized FROM customers WHERE id = ? LIMIT 1').bind(customerId).first();
      if (account) {
        const message = renderPasswordChangedMessage(env, { email: account.email_normalized });
        await queueCustomerEmail(env, { customerId, template: 'password_changed', idempotencyKey: 'password_changed:' + opId, message, now });
      }
    } catch (_) {
      console.error('zarbang: password-changed notification could not be queued (reset already committed)');
    }
  }
  return json({ ok: true });
}

export async function handleCustomer(request, env, url) {
  await requireCustomerEnabled(env);
  const path = url.pathname;
  const method = request.method;
  if (method === 'GET' && path === '/api/customer/csrf') return issueCustomerCsrf(env);
  if (method === 'GET' && path === '/api/customer/config') return await customerConfig(env);
  if (method === 'POST' && path === '/api/customer/register') return registerCustomer(request, env);
  if (method === 'POST' && path === '/api/customer/login') return loginCustomer(request, env);
  if (method === 'POST' && path === '/api/customer/verify-email/request') return requestCustomerVerification(request, env);
  if (method === 'POST' && path === '/api/customer/verify-email/confirm') return confirmCustomerVerification(request, env);
  if (method === 'POST' && path === '/api/customer/password/forgot') return forgotCustomerPassword(request, env);
  if (method === 'POST' && path === '/api/customer/password/reset') return resetCustomerPassword(request, env);
  if (method === 'GET' && path === '/api/customer/me') return customerMe(request, env);
  if (method === 'POST' && path === '/api/customer/logout') return customerLogout(request, env);
  if (method === 'GET' && path === '/api/customer/sessions') return customerSessions(request, env);
  if (method === 'POST' && path === '/api/customer/sessions/logout-all') return customerLogoutAll(request, env);
  if (method === 'POST' && path === '/api/customer/sessions/revoke') return customerSessionRevoke(request, env);
  throw new HttpError(404, 'Not found');
}
