// Local-only customer email primitives: single-use, purpose-bound tokens and an encrypted transactional
// outbox with a stub delivery adapter. This module never imports customer-auth.js (the dependency runs one
// way) and never performs network I/O: the only delivery mode implemented is the local stub, which is
// structurally incapable of contacting an external provider. No production email path is wired to any route.
import { decryptSecret, encryptSecret, randomToken, sha256 } from './security.js';
import { HttpError } from './validation.js';

export const CUSTOMER_EMAIL_PURPOSES = Object.freeze(['verify_email', 'password_reset']);
export const CUSTOMER_VERIFY_TTL_MS = 24 * 60 * 60 * 1000;      // email verification link lives 24 hours
export const CUSTOMER_RESET_TTL_MS = 30 * 60 * 1000;            // password recovery link lives 30 minutes
export const CUSTOMER_EMAIL_TOKEN_BYTES = 32;                   // >= 32 cryptographically random bytes

const EMAIL_OUTBOX_LEASE_MS = 5 * 60 * 1000;
const EMAIL_OUTBOX_BACKOFF_MS = 60 * 1000;
const EMAIL_OUTBOX_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const EMAIL_OUTBOX_MAX_ATTEMPTS = 8;
const EMAIL_OUTBOX_BATCH = 25;
const TOKEN_PATTERNS = { verify_email: /^verify_email$/, password_reset: /^password_reset$/ };
const TEMPLATE_PATTERNS = /^verify_email$|^password_reset$|^password_changed$/;
const LINK_PATHS = Object.freeze({ verify_email: '/account/verify', password_reset: '/account/reset' });

// Subquery resolving to the customer that owns the token this very operation consumed. Dependent writes key off
// consumed_by so a lost single-use race updates zero rows instead of mutating another operation's outcome.
export function emailTokenOwnerSql() {
  return '(SELECT customer_id FROM customer_email_tokens WHERE token_hash = ? AND consumed_by = ?)';
}

function requireStubMode(env) {
  // Fail closed unless this is explicitly the local stub. Any other mode (unset or a real provider name)
  // is refused here so no non-stub delivery path can be reached.
  if (env.EMAIL_MODE !== 'stub') throw new HttpError(500, 'Customer email delivery is unavailable');
  if (!env.ENCRYPTION_KEY_VERSION) throw new HttpError(500, 'Customer email delivery is unavailable');
}

// SHA-256 of the raw token; this is the only form ever persisted. The raw token is returned once to the
// caller that renders the email link and is never stored in a token row, log, or response body.
export async function hashEmailToken(rawToken) {
  if (typeof rawToken !== 'string' || rawToken.length < 32 || rawToken.length > 256) return null;
  return sha256(rawToken);
}

export async function issueEmailToken(env, { customerId, purpose, ttlMs, now = Date.now() }) {
  if (!TOKEN_PATTERNS[purpose]) throw new TypeError('Email token purpose is invalid');
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new TypeError('Email token lifetime is invalid');
  const rawToken = randomToken(CUSTOMER_EMAIL_TOKEN_BYTES);
  const tokenHash = await sha256(rawToken);
  // Supersede any still-open token of the same purpose for this customer before issuing a replacement, so a
  // resend or a fresh recovery request invalidates the previous link instead of leaving two live links.
  await env.DB.prepare(`UPDATE customer_email_tokens SET consumed_at = ?, consumed_by = 'superseded'
    WHERE customer_id = ? AND purpose = ? AND consumed_at IS NULL`).bind(now, customerId, purpose).run();
  await env.DB.prepare(`INSERT INTO customer_email_tokens(id, customer_id, purpose, token_hash, expires_at, consumed_at, consumed_by, created_at)
    VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)`).bind(randomToken(12), customerId, purpose, tokenHash, now + ttlMs, now).run();
  return { rawToken, tokenHash, expiresAt: now + ttlMs };
}

// Atomically claims a single-use token and applies the caller-supplied dependent writes in one batch. The
// guarded UPDATE is the sole arbiter of who wins a race (meta.changes === 1); the dependent statements are
// each conditioned on consumed_by, so when this call does not win they update zero rows.
export async function consumeEmailToken(env, { tokenHash, purpose, opId, now = Date.now(), dependent = [] }) {
  if (!TOKEN_PATTERNS[purpose]) throw new TypeError('Email token purpose is invalid');
  const claim = env.DB.prepare(`UPDATE customer_email_tokens SET consumed_at = ?, consumed_by = ?
    WHERE token_hash = ? AND purpose = ? AND consumed_at IS NULL AND expires_at > ?`)
    .bind(now, opId, tokenHash, purpose, now);
  const results = await env.DB.batch([claim, ...dependent]);
  const won = results && results[0] && results[0].meta && Number(results[0].meta.changes) === 1;
  if (!won) return { claimed: false };
  const row = await env.DB.prepare('SELECT customer_id FROM customer_email_tokens WHERE token_hash = ? AND consumed_by = ?')
    .bind(tokenHash, opId).first();
  return { claimed: true, customerId: row ? row.customer_id : null };
}

// Builds the rendered message for a link. Kept free of secrets: the raw token only ever travels inside the
// encrypted outbox payload and the emailed fragment URL, never in a database token row or a response body.
export function renderEmailMessage(env, { purpose, email, rawToken, origin }) {
  const base = String(origin || env.CUSTOMER_EMAIL_ORIGIN || env.PUBLIC_ORIGIN || 'https://api.zarbang.ir').replace(/\/+$/, '');
  const link = base + LINK_PATHS[purpose] + '#token=' + rawToken;
  if (purpose === 'verify_email') {
    return { to: email, subject: 'Verify your Zarbang account', body: 'Open this link to activate your account: ' + link, link };
  }
  return { to: email, subject: 'Reset your Zarbang password', body: 'This link expires in 30 minutes: ' + link, link };
}

export function renderPasswordChangedMessage(env, { email, origin }) {
  const base = String(origin || env.CUSTOMER_EMAIL_ORIGIN || env.PUBLIC_ORIGIN || 'https://api.zarbang.ir').replace(/\/+$/, '');
  return { to: email, subject: 'Your Zarbang password changed', body: 'Your Zarbang password was reset. If this was not you, secure your account.', link: base + '/account/' };
}

export async function queueCustomerEmail(env, { customerId, template, idempotencyKey, message, now = Date.now() }) {
  requireStubMode(env);
  if (!TEMPLATE_PATTERNS.test(template)) throw new TypeError('Email template is invalid');
  const payload = JSON.stringify(message);
  const encrypted = await encryptSecret(env, payload);
  const result = await env.DB.prepare(`INSERT INTO customer_email_outbox(id, customer_id, template, encrypted_payload, encryption_key_version, status, attempt_count, next_attempt_at, lease_until, idempotency_key, created_at, accepted_at)
    VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, NULL, ?, ?, NULL)
    ON CONFLICT(idempotency_key) DO NOTHING`)
    .bind(randomToken(12), customerId, template, encrypted.ciphertext, encrypted.keyVersion, now, idempotencyKey, now).run();
  return Boolean(result && result.meta && Number(result.meta.changes) === 1);
}

// The stub is the entire delivery surface. It writes to an injected in-memory sink so tests can read the
// rendered link; it never opens a socket, and no transport exists to do so. CUSTOMER_EMAIL_STUB_HOOK is a
// test-only seam (unreachable over HTTP) used to exercise the transient-retry and lease-expiry paths.
function deliverStub(env, message, row) {
  requireStubMode(env);
  if (typeof env.CUSTOMER_EMAIL_STUB_HOOK === 'function') env.CUSTOMER_EMAIL_STUB_HOOK(message, row);
  const sink = env.CUSTOMER_EMAIL_TEST_SINK;
  if (Array.isArray(sink)) sink.push({ template: row.template, customerId: row.customer_id, message });
  return true;
}

export async function decryptEmailPayload(env, row) {
  if (!row || !row.encrypted_payload) throw new HttpError(500, 'Email payload is unavailable');
  const plaintext = await decryptSecret(env, row.encryption_key_version, row.encrypted_payload);
  return JSON.parse(plaintext);
}

// Local outbox worker lifecycle: expire -> claim -> render -> stub-deliver -> erase payload. Each message is
// claimed under a lease so two workers cannot deliver the same row concurrently; retries reuse the stored
// message and its token, and accepted messages have their ciphertext erased while metadata is retained.
export async function processCustomerEmailOutbox(env, { now = Date.now(), limit = EMAIL_OUTBOX_BATCH } = {}) {
  requireStubMode(env);
  await env.DB.prepare(`UPDATE customer_email_outbox SET status = 'expired', encrypted_payload = '', lease_until = NULL
    WHERE status IN ('pending', 'failed') AND created_at < ?`).bind(now - EMAIL_OUTBOX_MAX_AGE_MS).run();

  const due = await env.DB.prepare(`SELECT id FROM customer_email_outbox
    WHERE (status = 'pending' AND next_attempt_at <= ?) OR (status = 'processing' AND lease_until <= ?)
    ORDER BY next_attempt_at ASC, created_at ASC LIMIT ?`).bind(now, now, limit).all();

  let delivered = 0;
  let failed = 0;
  for (const candidate of (due && due.results) || []) {
    const leaseUntil = now + EMAIL_OUTBOX_LEASE_MS;
    // Atomic claim: only a still-due pending row, or a processing row whose lease already expired, is taken.
    // This single UPDATE is the guard; a second worker sees zero changed rows and skips the same message.
    const claim = await env.DB.prepare(`UPDATE customer_email_outbox SET status = 'processing', lease_until = ?, attempt_count = attempt_count + 1
      WHERE id = ? AND ((status = 'pending' AND next_attempt_at <= ?) OR (status = 'processing' AND lease_until <= ?))`)
      .bind(leaseUntil, candidate.id, now, now).run();
    if (!claim || !claim.meta || Number(claim.meta.changes) !== 1) continue;

    const row = await env.DB.prepare('SELECT id, customer_id, template, encrypted_payload, encryption_key_version, attempt_count, idempotency_key, created_at FROM customer_email_outbox WHERE id = ?')
      .bind(candidate.id).first();
    if (!row) continue;

    // A still-leased or decryptable failure that exceeds the retry budget is retired so it stops being rescheduled.
    let message = null;
    try {
      message = await decryptEmailPayload(env, row);
    } catch (error) {
      // Undecryptable or malformed payload: fail closed, emit nothing, retire the ciphertext.
      await env.DB.prepare(`UPDATE customer_email_outbox SET status = 'failed', encrypted_payload = '', lease_until = NULL WHERE id = ? AND lease_until = ?`).bind(row.id, leaseUntil).run();
      failed += 1;
      continue;
    }

    try {
      deliverStub(env, message, row);
    } catch (error) {
      // Transient delivery fault: reuse this exact row (same idempotency key and token) on the next attempt,
      // backing off, and only give up once the attempt budget is exhausted.
      const exhausted = Number(row.attempt_count) >= EMAIL_OUTBOX_MAX_ATTEMPTS;
      await env.DB.prepare(`UPDATE customer_email_outbox SET status = ?, encrypted_payload = ?, next_attempt_at = ?, lease_until = NULL WHERE id = ? AND status = 'processing' AND lease_until = ?`)
        .bind(exhausted ? 'failed' : 'pending', exhausted ? '' : row.encrypted_payload, now + EMAIL_OUTBOX_BACKOFF_MS, row.id, leaseUntil).run();
      failed += 1;
      continue;
    }

    // Stub acceptance is not inbox delivery. Erase the ciphertext on success, keep sanitized metadata.
    await env.DB.prepare(`UPDATE customer_email_outbox SET status = 'accepted', accepted_at = ?, next_attempt_at = ?, lease_until = NULL, encrypted_payload = ''
      WHERE id = ? AND status = 'processing' AND lease_until = ?`).bind(now, now, row.id, leaseUntil).run();
    delivered += 1;
  }
  return { delivered, failed };
}
