// Customer email primitives: single-use, purpose-bound tokens and an encrypted transactional outbox. Delivery is
// delegated to a provider-independent adapter resolved from EMAIL_MODE through worker/src/email/registry.js,
// which holds the local stub and the production-capable Resend adapter. This module never imports
// customer-auth.js (the dependency runs one way) and never performs network I/O itself; an unregistered or
// absent EMAIL_MODE fails closed before a row can be queued or drained, and an adapter that does not declare
// itself production-capable is refused outside ENVIRONMENT=local, so only an explicitly selected, approved
// adapter can send.
import { customerEmailEnabled } from './customer-flags.js';
import { getEmailAdapter } from './email/registry.js';
import { assertEmailKeyRing, decryptEmailSecret, encryptEmailPayload, randomToken, sha256 } from './security.js';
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

const EMAIL_LOCAL_ENVIRONMENT = 'local';

function isLocalEnvironment(env) {
  return Boolean(env) && env.ENVIRONMENT === EMAIL_LOCAL_ENVIRONMENT;
}

// The dedicated EMAIL_KEYS_JSON ring must be fully valid before anything can be queued or drained: parsable JSON,
// a decodable 32-byte key for every stored version, and an active EMAIL_KEY_VERSION that names one of them. It is
// deliberately separate from the payment CREDENTIAL_KEYS_JSON ring, so a customer-message compromise can never
// expose payment credentials and vice versa.
function requireEmailKeys(env) {
  try {
    assertEmailKeyRing(env);
  } catch (_) {
    throw new HttpError(500, 'Customer email delivery is unavailable');
  }
}

// The link host is configuration, never the request Host: a verification link mailed to a customer must name the
// origin that actually serves /account/, not whichever hostname the API call arrived on. Outside local
// development CUSTOMER_EMAIL_ORIGIN is required; locally PUBLIC_ORIGIN is an acceptable fallback. The value must
// be a bare origin (no path, query or credentials) and HTTPS except for a loopback host, so a typo or an injected
// scheme fails closed before any row is written.
export function customerEmailOrigin(env) {
  const configured = env && typeof env.CUSTOMER_EMAIL_ORIGIN === 'string' && env.CUSTOMER_EMAIL_ORIGIN !== ''
    ? env.CUSTOMER_EMAIL_ORIGIN
    : (isLocalEnvironment(env) ? env.PUBLIC_ORIGIN : null);
  if (typeof configured !== 'string' || configured === '') throw new HttpError(500, 'Customer email delivery is unavailable');
  let parsed;
  try { parsed = new URL(configured); } catch (_) { throw new HttpError(500, 'Customer email delivery is unavailable'); }
  const loopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) throw new HttpError(500, 'Customer email delivery is unavailable');
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) throw new HttpError(500, 'Customer email delivery is unavailable');
  return parsed.origin;
}

// Resolve the adapter for this environment, failing closed when EMAIL_MODE is absent, blank, misspelled or names
// a provider that has not been registered and approved. Returning the adapter here (rather than re-reading
// env.EMAIL_MODE at each call site) means the queue and the drain agree on exactly one transport per run. Only a
// production-capable adapter may leave local development: the stub declares production:false, so a mistakenly
// configured EMAIL_MODE=stub in production fails closed instead of appearing to deliver mail.
function requireEmailAdapter(env) {
  const adapter = getEmailAdapter(env && env.EMAIL_MODE);
  if (!adapter || (adapter.production !== true && !isLocalEnvironment(env))) {
    throw new HttpError(500, 'Customer email delivery is unavailable');
  }
  requireEmailKeys(env);
  customerEmailOrigin(env);
  return adapter;
}

// Registration calls this before its first write, so a transport, key-ring or origin misconfiguration cannot
// consume signup quota or leave a pending customer whose verification message was never queued.
export function requireCustomerEmailDelivery(env) {
  return requireEmailAdapter(env);
}

// A drain batch is an explicit integer inside the policy window; silently clamping a typo would hide it.
function requireOutboxLimit(limit) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > EMAIL_OUTBOX_BATCH) {
    throw new HttpError(400, 'Email outbox limit is invalid');
  }
  return limit;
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
  const id = randomToken(12);
  const expiresAt = now + ttlMs;
  // Supersede any still-open token of the same purpose and insert the replacement in a single atomic batch, so
  // concurrent resends/recoveries can never leave two live links for one purpose and a failed issuance cannot
  // strand the customer between "old link dead, new link absent". Purpose separation is preserved by the
  // `purpose = ?` predicate; expiry and single-use semantics are unchanged.
  await env.DB.batch([
    env.DB.prepare(`UPDATE customer_email_tokens SET consumed_at = ?, consumed_by = 'superseded'
      WHERE customer_id = ? AND purpose = ? AND consumed_at IS NULL`).bind(now, customerId, purpose),
    env.DB.prepare(`INSERT INTO customer_email_tokens(id, customer_id, purpose, token_hash, expires_at, consumed_at, consumed_by, created_at)
      VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)`).bind(id, customerId, purpose, tokenHash, expiresAt, now)
  ]);
  return { rawToken, tokenHash, expiresAt };
}

// Atomically claims a single-use token and applies the caller-supplied dependent writes in one batch. The
// guarded UPDATE is the sole arbiter of who wins a race (meta.changes === 1); the dependent statements are
// each conditioned on consumed_by, so when this call does not win they update zero rows. An optional
// claimGuardSql lets the caller restrict claiming by account state (e.g. never claim a suspended account's
// token) so a token is not consumed for an account the operation cannot legitimately advance.
export async function consumeEmailToken(env, { tokenHash, purpose, opId, now = Date.now(), claimGuardSql = '', dependent = [] }) {
  if (!TOKEN_PATTERNS[purpose]) throw new TypeError('Email token purpose is invalid');
  const claim = env.DB.prepare(`UPDATE customer_email_tokens SET consumed_at = ?, consumed_by = ?
    WHERE token_hash = ? AND purpose = ? AND consumed_at IS NULL AND expires_at > ?${claimGuardSql}`)
    .bind(now, opId, tokenHash, purpose, now);
  const results = await env.DB.batch([claim, ...dependent]);
  const won = results && results[0] && results[0].meta && Number(results[0].meta.changes) === 1;
  if (!won) return { claimed: false, results };
  const row = await env.DB.prepare('SELECT customer_id FROM customer_email_tokens WHERE token_hash = ? AND consumed_by = ?')
    .bind(tokenHash, opId).first();
  return { claimed: true, customerId: row ? row.customer_id : null, results };
}

// Builds the rendered message for a link. Kept free of secrets: the raw token only ever travels inside the
// encrypted outbox payload and the emailed fragment URL, never in a database token row or a response body.
export function renderEmailMessage(env, { purpose, email, rawToken }) {
  const base = customerEmailOrigin(env);
  const link = base + LINK_PATHS[purpose] + '#token=' + rawToken;
  if (purpose === 'verify_email') {
    return {
      to: email,
      subject: 'Verify your Zarbang account | تأیید حساب زربانگ',
      body: 'Open this link to activate your account:\n' + link + '\n\nبرای فعال کردن حساب، این پیوند را باز کنید:\n' + link,
      link
    };
  }
  return {
    to: email,
    subject: 'Reset your Zarbang password | بازیابی گذرواژهٔ زربانگ',
    body: 'This link expires in 30 minutes:\n' + link + '\n\nاین پیوند ۳۰ دقیقه معتبر است:\n' + link,
    link
  };
}

export function renderPasswordChangedMessage(env, { email }) {
  const base = customerEmailOrigin(env);
  return {
    to: email,
    subject: 'Your Zarbang password changed | گذرواژهٔ زربانگ تغییر کرد',
    body: 'Your Zarbang password was reset. If this was not you, secure your account.\n\nگذرواژهٔ حساب زربانگ شما بازنشانی شد. اگر این کار از سوی شما نبوده است، حساب خود را ایمن کنید.',
    link: base + '/account/'
  };
}

export async function queueCustomerEmail(env, { customerId, template, idempotencyKey, message, tokenHash = null, now = Date.now() }) {
  // The flag is enforced here as well as at the route gate, so a future caller cannot enqueue mail while the
  // email lifecycle is disabled.
  if (!customerEmailEnabled(env)) throw new HttpError(404, 'Not found');
  requireEmailAdapter(env);
  if (!TEMPLATE_PATTERNS.test(template)) throw new TypeError('Email template is invalid');
  const payload = JSON.stringify(message);
  const encrypted = await encryptEmailPayload(env, payload);
  const result = await env.DB.prepare(`INSERT INTO customer_email_outbox(id, customer_id, template, encrypted_payload, encryption_key_version, status, attempt_count, next_attempt_at, lease_until, idempotency_key, token_hash, created_at, accepted_at)
    VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, NULL, ?, ?, ?, NULL)
    ON CONFLICT(idempotency_key) DO NOTHING`)
    .bind(randomToken(12), customerId, template, encrypted.ciphertext, encrypted.keyVersion, now, idempotencyKey, tokenHash, now).run();
  return Boolean(result && result.meta && Number(result.meta.changes) === 1);
}

// Hand one decrypted message to the adapter selected for this environment. The outbox owns retries and the row
// keeps its stable idempotency_key, which the adapter may use for provider-side deduplication; that is why this
// call may happen more than once per row and adapters must tolerate it. An adapter may set error.permanent = true
// for a fault that retrying cannot fix; the outbox retires that row immediately. The local stub's hook/sink seam
// is what the retry and lease-expiry tests drive.
async function deliverViaAdapter(env, adapter, message, row) {
  return adapter.send(env, message, row);
}

export async function decryptEmailPayload(env, row) {
  if (!row || !row.encrypted_payload) throw new HttpError(500, 'Email payload is unavailable');
  const plaintext = await decryptEmailSecret(env, row.encryption_key_version, row.encrypted_payload);
  return JSON.parse(plaintext);
}

// Outbox worker lifecycle: expire -> claim -> decrypt -> adapter-deliver -> erase payload. Each message is
// claimed under a lease so two workers cannot deliver the same row concurrently; retries reuse the stored
// message and its token, and accepted messages have their ciphertext erased while metadata is retained.
//
// Delivery semantics: the lease gives each worker an EXCLUSIVE claim, so a single row is only handed to the
// adapter once per attempt. But because a worker could crash after the transport accepted the message and before
// the row is marked accepted, the contract to any EXTERNAL provider is AT-LEAST-ONCE, not exactly-once.
// That is precisely why every row carries a stable idempotency_key: a provider that supports idempotency keys
// (approved in a later stage) should be handed this same value so a redelivery after a crash deduplicates at the
// provider instead of sending twice. The local stub is idempotent by construction and contacts nothing.
export async function processCustomerEmailOutbox(env, { now = Date.now(), limit = EMAIL_OUTBOX_BATCH } = {}) {
  if (!customerEmailEnabled(env)) throw new HttpError(404, 'Not found');
  const adapter = requireEmailAdapter(env);
  requireOutboxLimit(limit);
  // 1) Age-expire every still-queued row past the maximum age, INCLUDING stale 'processing' rows left behind by
  //    a worker that died inside its lease, so cleanup stays bounded and nothing is retried forever.
  await env.DB.prepare(`UPDATE customer_email_outbox SET status = 'expired', encrypted_payload = '', lease_until = NULL
    WHERE status IN ('pending', 'processing', 'failed') AND created_at < ?`).bind(now - EMAIL_OUTBOX_MAX_AGE_MS).run();

  // 2) Retire any queued message whose underlying token is no longer deliverable (expired, consumed, superseded
  //    or removed). Tokenless notices such as password_changed carry a NULL token_hash and are never retired here.
  await env.DB.prepare(`UPDATE customer_email_outbox SET status = 'expired', encrypted_payload = '', lease_until = NULL
    WHERE status IN ('pending', 'processing', 'failed') AND token_hash IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM customer_email_tokens t
        WHERE t.token_hash = customer_email_outbox.token_hash AND t.consumed_at IS NULL AND t.expires_at > ?)`).bind(now).run();

  // 3) A message is only due when it is pending/lease-expired AND its token is still live (or it has no token),
  //    so an expired or already-clicked link is never delivered even between the sweeps above.
  const due = await env.DB.prepare(`SELECT o.id FROM customer_email_outbox AS o
    WHERE ((o.status = 'pending' AND o.next_attempt_at <= ?) OR (o.status = 'processing' AND o.lease_until <= ?))
      AND (o.token_hash IS NULL OR EXISTS (SELECT 1 FROM customer_email_tokens t
        WHERE t.token_hash = o.token_hash AND t.consumed_at IS NULL AND t.expires_at > ?))
    ORDER BY o.next_attempt_at ASC, o.created_at ASC LIMIT ?`).bind(now, now, now, limit).all();

  let delivered = 0;
  let retried = 0;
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
    } catch (_) {
      // Undecryptable or malformed payload: fail closed, emit nothing, retire the ciphertext. The row id is the
      // only identifier logged; the payload, recipient and token are never readable here by construction.
      console.error('zarbang: customer email row ' + row.id + ' could not be decrypted and was retired without delivery');
      await env.DB.prepare(`UPDATE customer_email_outbox SET status = 'failed', encrypted_payload = '', lease_until = NULL WHERE id = ? AND lease_until = ?`).bind(row.id, leaseUntil).run();
      failed += 1;
      continue;
    }

    try {
      await deliverViaAdapter(env, adapter, message, row);
    } catch (error) {
      // A permanent fault (for example a non-retryable 4xx response, or invalid adapter configuration) cannot
      // succeed on another identical attempt, so retire it now. A transient fault reuses this exact row (same
      // idempotency key and message) on the next attempt, backing off until the attempt budget is exhausted.
      // Retiring erases the ciphertext so an abandoned row cannot keep readable content in the database. Only the
      // row id, the attempt count and the outcome are logged; adapter error text may contain provider detail.
      const attempts = Number(row.attempt_count) || 0;
      const permanent = Boolean(error && error.permanent === true);
      const exhausted = attempts >= EMAIL_OUTBOX_MAX_ATTEMPTS;
      const retire = permanent || exhausted;
      console.error('zarbang: customer email row ' + row.id + ' delivery attempt ' + attempts + ' failed (' + (permanent ? 'permanent fault, retired' : exhausted ? 'budget exhausted, retired' : 'scheduled for retry') + ')');
      await env.DB.prepare(`UPDATE customer_email_outbox SET status = ?, encrypted_payload = ?, next_attempt_at = ?, lease_until = NULL WHERE id = ? AND status = 'processing' AND lease_until = ?`)
        .bind(retire ? 'failed' : 'pending', retire ? '' : row.encrypted_payload, now + EMAIL_OUTBOX_BACKOFF_MS, row.id, leaseUntil).run();
      if (retire) failed += 1; else retried += 1;
      continue;
    }

    // Stub acceptance is not inbox delivery. Erase the ciphertext on success, keep sanitized metadata.
    await env.DB.prepare(`UPDATE customer_email_outbox SET status = 'accepted', accepted_at = ?, next_attempt_at = ?, lease_until = NULL, encrypted_payload = ''
      WHERE id = ? AND status = 'processing' AND lease_until = ?`).bind(now, now, row.id, leaseUntil).run();
    delivered += 1;
  }
  return { delivered, retried, failed };
}

// The lifecycle numbers a reader needs in one place, and the values the tests assert against instead of literals
// copied into the test file: a lease lasts 5 minutes, a transient fault backs off for 60 seconds, a row lives at
// most 24 hours, a row gets at most 8 attempts, and one run takes between 1 and 25 rows.
export const EMAIL_OUTBOX_POLICY = Object.freeze({
  leaseMs: EMAIL_OUTBOX_LEASE_MS,
  backoffMs: EMAIL_OUTBOX_BACKOFF_MS,
  maxAgeMs: EMAIL_OUTBOX_MAX_AGE_MS,
  maxAttempts: EMAIL_OUTBOX_MAX_ATTEMPTS,
  batch: EMAIL_OUTBOX_BATCH
});

// Entry point for the Worker's scheduled() handler. There is deliberately no HTTP route that drains the outbox, so
// a queued message can only leave through a cron invocation that the owner has to enable separately. Two failure
// modes are separated on purpose:
//   - email flag off (or any non-'true' value): the run does nothing and reports why. This is the expected steady
//     state for every environment whose flags are unset, including production today, and must not appear as an
//     error in the invocation logs.
//   - email flag on but no resolvable adapter, no key ring or no canonical link origin: a genuine
//     misconfiguration, so the 500 from requireEmailAdapter is allowed to propagate and the invocation visibly
//     fails. Either way nothing is sent.
// The batch must be an explicit integer between 1 and the policy ceiling because a scheduled invocation has a
// wall-clock budget; draining faster is a configuration change, not something a caller should be able to request.
export async function drainCustomerEmailOutbox(env, { now = Date.now(), limit = EMAIL_OUTBOX_BATCH } = {}) {
  if (!customerEmailEnabled(env)) return { skipped: true, reason: 'email-disabled', delivered: 0, retried: 0, failed: 0 };
  requireOutboxLimit(limit);
  const result = await processCustomerEmailOutbox(env, { now, limit });
  return { skipped: false, reason: null, delivered: result.delivered, retried: result.retried, failed: result.failed };
}
