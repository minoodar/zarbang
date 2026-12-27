// Customer email primitives: single-use, purpose-bound tokens and an encrypted transactional outbox. Delivery is
// delegated to a provider-independent adapter resolved from EMAIL_MODE through worker/src/email/registry.js,
// which holds the local stub and the production-capable Resend adapter. This module never imports
// customer-auth.js (the dependency runs one way) and never performs network I/O itself; an unregistered or
// absent EMAIL_MODE fails closed before a row can be queued or drained, and an adapter that does not declare
// itself production-capable is refused outside ENVIRONMENT=local, so only an explicitly selected, approved
// adapter can send.
import { customerEmailEnabled } from './customer-flags.js';
import { opsState } from './ops-switches.js';
import { getEmailAdapter } from './email/registry.js';
import { assertEmailKeyRing, decryptEmailSecret, encryptEmailPayload, randomToken, sha256 } from './security.js';
import { HttpError } from './validation.js';

export const CUSTOMER_EMAIL_PURPOSES = Object.freeze(['verify_email', 'password_reset']);
export const CUSTOMER_VERIFY_TTL_MS = 24 * 60 * 60 * 1000;      // email verification link lives 24 hours
export const CUSTOMER_RESET_TTL_MS = 30 * 60 * 1000;            // password recovery link lives 30 minutes
export const CUSTOMER_EMAIL_TOKEN_BYTES = 32;                   // >= 32 cryptographically random bytes

const EMAIL_OUTBOX_LEASE_MS = 5 * 60 * 1000;
const EMAIL_OUTBOX_BACKOFF_MS = 60 * 1000;                    // first retry waits one minute
const EMAIL_OUTBOX_BACKOFF_CAP_MS = 4 * 60 * 60 * 1000;       // and no longer than four hours between attempts
const EMAIL_OUTBOX_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const EMAIL_OUTBOX_MAX_ATTEMPTS = 8;
const EMAIL_OUTBOX_BATCH = 25;
const TOKEN_PATTERNS = { verify_email: /^verify_email$/, password_reset: /^password_reset$/ };
// The three account-lifecycle templates come from 0008/0009; the five auction notices are admitted by the rebuild
// in 0014_auction_notifications.sql. This stays a literal copy of the table's CHECK constraint so a message the
// database would reject is refused here first, as a TypeError rather than a constraint failure.
const TEMPLATE_PATTERNS = /^verify_email$|^password_reset$|^password_changed$|^auction_joined$|^auction_outbid$|^auction_proposed$|^auction_confirmed$|^auction_refund_due$/;
const LINK_PATHS = Object.freeze({ verify_email: '/account/verify', password_reset: '/account/reset' });

// The status and template domains are fixed by the outbox table's CHECK constraints (migrations 0008, 0009 and
// 0014). They are named here so the operator summary always reports every bucket, including the empty ones: a
// count that is absent and a count of zero have to stay distinguishable on screen.
export const EMAIL_OUTBOX_STATUSES = Object.freeze(['pending', 'processing', 'accepted', 'failed', 'expired']);
export const EMAIL_OUTBOX_TEMPLATES = Object.freeze([
  'verify_email', 'password_reset', 'password_changed',
  'auction_joined', 'auction_outbid', 'auction_proposed', 'auction_confirmed', 'auction_refund_due'
]);

// The latest scheduled() drain result, kept as one settings row so the operator can see whether the schedule is
// running at all. The value holds counters and a fixed reason code only — never an address, customer id, token or
// payload — so it is safe to read back through the admin surface.
export const EMAIL_DRAIN_SETTING_KEY = 'email_drain_last';
export const EMAIL_DRAIN_REASONS = Object.freeze(['email-disabled', 'ops-disabled', 'drain-failed']);
const OUTBOX_MISSING_TABLE = 'Customer email outbox is unavailable; migrations 0008_customer_email_auth.sql, 0009_customer_email_hardening.sql and 0014_auction_notifications.sql have not been applied';

// Exponential backoff, doubling from the 60-second base up to the four-hour cap, which attempt nine already
// reaches. A flat 60-second wait burns the whole eight-attempt budget in about seven minutes, so a provider outage
// of any length retired every queued message while its link was still valid for most of a day. These eight waits
// instead carry a row through roughly the first four hours of an outage.
export function outboxBackoffMs(attempts) {
  const raw = Number(attempts);
  const exponent = Number.isSafeInteger(raw) ? Math.min(20, Math.max(0, raw - 1)) : 0;
  return Math.min(EMAIL_OUTBOX_BACKOFF_CAP_MS, EMAIL_OUTBOX_BACKOFF_MS * Math.pow(2, exponent));
}

// A retry is never scheduled past the row's own death: the age sweep would only expire it at the next run.
function nextAttemptAt(row, now, delayMs) {
  const deadline = (Number(row && row.created_at) || now) + EMAIL_OUTBOX_MAX_AGE_MS;
  return Math.min(now + delayMs, deadline);
}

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

// Auction notices. Every figure in these messages is a number the server already computed (the fee engine's
// disclosure or a stored settlement) — nothing here derives or estimates an amount, and no message contains a
// token, a session, or another customer's data. The link is always the signed-in account surface, so a forwarded
// email grants nothing. Body copy is English then Persian, matching the shipped account mail.
const AUCTION_TEMPLATES = new Set(['auction_joined', 'auction_outbid', 'auction_proposed', 'auction_confirmed', 'auction_refund_due']);

function amount(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`Auction notice amount ${label} is invalid`);
  return String(value);
}

export function renderAuctionMessage(env, { template, email, lot, data = {} }) {
  if (!AUCTION_TEMPLATES.has(template)) throw new TypeError('Auction notice template is invalid');
  const lotName = typeof lot === 'string' && lot !== '' ? lot : null;
  const base = customerEmailOrigin(env) + '/account/';
  const where = '\n\nحساب خود را باز کنید تا وضعیت را ببینید:\n' + base;
  const named = lotName ? ' دربارهٔ ' + lotName : '';
  if (template === 'auction_joined') {
    const entry = amount(data.entryFeeToman, 'entryFeeToman');
    const deposit = amount(data.depositToman, 'depositToman');
    return {
      to: email,
      subject: `You are entered in the Zarbang auction${lotName ? ' — ' + lotName : ''} | ثبت‌نام شما در مزایدهٔ زربانگ`,
      body: 'Your participation is recorded. The amounts due for this auction are:\n'
        + 'Entry fee (non-refundable, not deducted from the winning price): ' + entry + ' toman\n'
        + 'Refundable deposit: ' + deposit + ' toman\n'
        + 'Nothing has been charged by this message. The Owner confirms the winner after the auction closes.\n\n'
        + 'شرکت شما در مزایده ثبت شد.' + (named ? named : '') + ' مبالغ این مزایده:\n'
        + 'حق شرکت (غیرقابل بازگشت و کسر نشده از قیمت نهایی): ' + entry + ' تومان\n'
        + 'پیش‌سپارهٔ قابل بازگشت: ' + deposit + ' تومان\n'
        + 'این پیام هیچ پرداختی انجام نداده است. برنده پس از پایان مزایده و با تأیید مالک مشخص می‌شود.' + where,
        link: base
    };
  }
  if (template === 'auction_outbid') {
    const top = amount(data.topBidToman, 'topBidToman');
    return {
      to: email,
      subject: `You have been outbid at Zarbang${lotName ? ' — ' + lotName : ''} | پیشنهاد شما در مزایدهٔ زربانگ رد شد`,
      body: 'Another bid now leads this auction: ' + top + ' toman.\nBidding is still open; the highest bid only proposes a winner.\n\n'
        + 'پیشنهاد بالاتری ثبت شده است: ' + top + ' تومان.' + (named ? named : '')
        + ' مزایده هنوز باز است و بالاترین پیشنهاد به‌تنهایی به معنی برندهٔ قطعی نیست.' + where,
        link: base
    };
  }
  if (template === 'auction_proposed') {
    const bid = amount(data.amountToman, 'amountToman');
    return {
      to: email,
      subject: `Your bid is proposed to win at Zarbang${lotName ? ' — ' + lotName : ''} | پیشنهاد شما برای برنده شدن ارسال شد`,
      body: 'This auction has closed and your bid of ' + bid + ' toman is the proposal sent to the Owner.\n'
        + 'Nothing is final yet: the Owner reviews the proposal and records the decision.\n\n'
        + 'مزایده بسته شد و پیشنهاد شما به مبلغ ' + bid + ' تومان برای بررسی به مالک ارسال شد.' + (named ? named : '')
        + ' هنوز هیچ‌چیز قطعی نیست؛ تصمیم نهایی با مالک است.' + where,
        link: base
    };
  }
  if (template === 'auction_confirmed') {
    const payable = amount(data.buyerPayableToman, 'buyerPayableToman');
    const deposit = amount(data.depositCreditedToman, 'depositCreditedToman');
    return {
      to: email,
      subject: `The Owner confirmed your winning bid at Zarbang${lotName ? ' — ' + lotName : ''} | مالک پیشنهاد شما را تأیید کرد`,
      body: 'Your bid was confirmed. The amount due for this lot is ' + payable + ' toman, after crediting your refundable deposit of '
        + deposit + ' toman.\nPayment instructions are given by the Owner; no card is charged automatically.\n\n'
        + 'پیشنهاد شما توسط مالک تأیید شد. مبلغ قابل پرداخت برای این اثر ' + payable + ' تومان است، پس از کسر پیش‌سپارهٔ قابل بازگشت به مبلغ '
        + deposit + ' تومان.' + (named ? named : '') + ' راهنمای پرداخت از سوی مالک ارسال می‌شود و به‌صورت خودکار از کارتی کسر نمی‌شود.' + where,
        link: base
    };
  }
  const refund = amount(data.refundableToman, 'refundableToman');
  return {
    to: email,
    subject: `Your Zarbang deposit is due back${lotName ? ' — ' + lotName : ''} | پیش‌سپارهٔ شما قابل بازگشت است`,
    body: 'The settlement for this auction leaves ' + refund + ' toman refundable to you. The Owner records the payout manually; no card data is held.\n\n'
      + 'بر اساس صورت‌حساب این مزایده، مبلغ ' + refund + ' تومان قابل بازگشت به شما است.' + (named ? named : '')
      + ' ثبت بازپرداخت به‌صورت دستی و توسط مالک انجام می‌شود و هیچ اطلاعات کارت بانکی نزد ما نگهداری نمی‌شود.' + where,
      link: base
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
// when this exact row can never be delivered (the outbox retires it) or error.transport = true when the transport
// itself is refusing everything and the owner can repair it (the outbox keeps the message and backs off). The
// local stub's hook/sink seam is what the retry and lease-expiry tests drive.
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
//
// Terminal states are never relabelled. A row retired as 'failed' keeps reporting 'failed' for as long as it
// exists, because 'failed' and 'expired' answer two different operational questions — "the transport refused this
// message" versus "nobody used the link in time" — and overwriting the first with the second makes a customer who
// never received a link indistinguishable from one who ignored it. Only the ciphertext is erased either way.
export async function processCustomerEmailOutbox(env, { now = Date.now(), limit = EMAIL_OUTBOX_BATCH } = {}) {
  if (!customerEmailEnabled(env)) throw new HttpError(404, 'Not found');
  const adapter = requireEmailAdapter(env);
  requireOutboxLimit(limit);
  // 1) Age-expire every still-queued row past the maximum age, INCLUDING stale 'processing' rows left behind by
  //    a worker that died inside its lease, so cleanup stays bounded and nothing is retried forever. Rows that
  //    already reached the terminal 'failed' state are left alone: see the note above.
  await env.DB.prepare(`UPDATE customer_email_outbox SET status = 'expired', encrypted_payload = '', lease_until = NULL
    WHERE status IN ('pending', 'processing') AND created_at < ?`).bind(now - EMAIL_OUTBOX_MAX_AGE_MS).run();

  // 2) Retire any queued message whose underlying token is no longer deliverable (expired, consumed, superseded
  //    or removed). Tokenless notices such as password_changed carry a NULL token_hash and are never retired here.
  await env.DB.prepare(`UPDATE customer_email_outbox SET status = 'expired', encrypted_payload = '', lease_until = NULL
    WHERE status IN ('pending', 'processing') AND token_hash IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM customer_email_tokens t
        WHERE t.token_hash = customer_email_outbox.token_hash AND t.consumed_at IS NULL AND t.expires_at > ?)`).bind(now).run();

  // 3) A message is only due when it is pending/lease-expired AND its token is still live (or it has no token),
  //    so an expired or already-clicked link is never delivered even between the sweeps above.
  const due = await env.DB.prepare(`SELECT o.id FROM customer_email_outbox AS o
    WHERE ((o.status = 'pending' AND o.next_attempt_at <= ?) OR (o.status = 'processing' AND o.lease_until <= ?))
      AND (o.token_hash IS NULL OR EXISTS (SELECT 1 FROM customer_email_tokens t
        WHERE t.token_hash = o.token_hash AND t.consumed_at IS NULL AND t.expires_at > ?))
    ORDER BY o.next_attempt_at ASC, o.created_at ASC LIMIT ?`).bind(now, now, now, limit).all();

  // Every counter below is incremented only when the UPDATE that earns it actually changed the row, so a lease
  // lost to another worker or a sweep can never be reported as work this run performed.
  let delivered = 0;
  let retried = 0;
  let deferred = 0;
  let failed = 0;
  let lost = 0;
  for (const candidate of (due && due.results) || []) {
    const leaseUntil = now + EMAIL_OUTBOX_LEASE_MS;
    // Atomic claim: only a still-due pending row, or a processing row whose lease already expired, is taken.
    // This single UPDATE is the guard; a second worker sees zero changed rows and skips the same message.
    const claim = await env.DB.prepare(`UPDATE customer_email_outbox SET status = 'processing', lease_until = ?, attempt_count = attempt_count + 1
      WHERE id = ? AND ((status = 'pending' AND next_attempt_at <= ?) OR (status = 'processing' AND lease_until <= ?))`)
      .bind(leaseUntil, candidate.id, now, now).run();
    if (!changedRows(claim)) continue;

    const row = await env.DB.prepare('SELECT id, customer_id, template, encrypted_payload, encryption_key_version, attempt_count, idempotency_key, created_at FROM customer_email_outbox WHERE id = ?')
      .bind(candidate.id).first();
    if (!row) { lost += 1; continue; }

    // A still-leased or decryptable failure that exceeds the retry budget is retired so it stops being rescheduled.
    let message = null;
    try {
      message = await decryptEmailPayload(env, row);
    } catch (_) {
      // Undecryptable or malformed payload: fail closed, emit nothing, retire the ciphertext. The row id is the
      // only identifier logged; the payload, recipient and token are never readable here by construction.
      console.error('zarbang: customer email row ' + row.id + ' could not be decrypted and was retired without delivery');
      const retired = await env.DB.prepare(`UPDATE customer_email_outbox SET status = 'failed', encrypted_payload = '', next_attempt_at = 0, lease_until = NULL WHERE id = ? AND lease_until = ?`)
        .bind(row.id, leaseUntil).run();
      if (changedRows(retired)) failed += 1; else lost += 1;
      continue;
    }

    try {
      await deliverViaAdapter(env, adapter, message, row);
    } catch (error) {
      // Three fault classes, deliberately separated:
      //   permanent  — this row can never be delivered (a malformed payload the provider rejects, a row without
      //                its idempotency key), so retire it now and erase the ciphertext.
      //   transport  — the provider is refusing everything, not this message: a bad or rotated API key, an
      //                unverified sender domain, missing transport configuration. The owner can repair all of
      //                these while the link is still live, so the encrypted message is kept and retried under the
      //                backoff ladder; the attempt budget does NOT retire it, because retiring on the provider's
      //                behalf would destroy the customer's only verification link over a fault in our own setup.
      //   anything else — an ordinary transient fault: back off and retry until the budget or the age runs out.
      // Retirement is the only path that erases the ciphertext, and the age sweep ends any row that survives them
      // all. Only the row id, the attempt count and the fault class are logged; adapter error text may contain
      // provider detail and is never logged here.
      const attempts = Number(row.attempt_count) || 0;
      const permanent = Boolean(error && error.permanent === true);
      const blocked = Boolean(error && error.transport === true);
      const exhausted = attempts >= EMAIL_OUTBOX_MAX_ATTEMPTS;
      const retire = permanent || (exhausted && !blocked);
      console.error('zarbang: customer email row ' + row.id + ' delivery attempt ' + attempts + ' failed ('
        + (permanent ? 'permanent fault, retired' : blocked ? 'transport refused, message kept for retry'
          : exhausted ? 'budget exhausted, retired' : 'scheduled for retry') + ')');
      const outcome = await env.DB.prepare(`UPDATE customer_email_outbox SET status = ?, encrypted_payload = ?, next_attempt_at = ?, lease_until = NULL
        WHERE id = ? AND status = 'processing' AND lease_until = ?`)
        .bind(retire ? 'failed' : 'pending', retire ? '' : row.encrypted_payload,
          retire ? 0 : nextAttemptAt(row, now, blocked && exhausted ? EMAIL_OUTBOX_BACKOFF_CAP_MS : outboxBackoffMs(attempts)),
          row.id, leaseUntil).run();
      const landed = changedRows(outcome);
      if (!landed) lost += 1;
      else if (retire) failed += 1;
      else if (blocked) deferred += 1;
      else retried += 1;
      continue;
    }

    // Stub acceptance is not inbox delivery. Erase the ciphertext on success, keep sanitized metadata. The counter
    // only moves when this write lands: an UPDATE that changed nothing means the row no longer belongs to this run.
    const accepted = await env.DB.prepare(`UPDATE customer_email_outbox SET status = 'accepted', accepted_at = ?, next_attempt_at = ?, lease_until = NULL, encrypted_payload = ''
      WHERE id = ? AND status = 'processing' AND lease_until = ?`).bind(now, now, row.id, leaseUntil).run();
    if (changedRows(accepted)) delivered += 1; else lost += 1;
  }
  return { delivered, retried, deferred, failed, lost };
}

// D1 reports the effect of a write in meta.changes; the local harness mirrors the same shape. Anything that does not
// plainly report one changed row counts as "this run did not own the row".
function changedRows(result) {
  return Boolean(result && result.meta && Number(result.meta.changes) === 1);
}

// The lifecycle numbers a reader needs in one place, and the values the tests assert against instead of literals
// copied into the test file: a lease lasts 5 minutes, the first retry backs off for 60 seconds and doubles up to a
// four-hour ceiling, a row lives at most 24 hours, a row gets at most 8 attempts, and one run takes between 1 and
// 25 rows.
export const EMAIL_OUTBOX_POLICY = Object.freeze({
  leaseMs: EMAIL_OUTBOX_LEASE_MS,
  backoffMs: EMAIL_OUTBOX_BACKOFF_MS,
  backoffCapMs: EMAIL_OUTBOX_BACKOFF_CAP_MS,
  maxAgeMs: EMAIL_OUTBOX_MAX_AGE_MS,
  maxAttempts: EMAIL_OUTBOX_MAX_ATTEMPTS,
  batch: EMAIL_OUTBOX_BATCH
});

function isMissingOutboxTable(error) {
  return /no such table/i.test(String((error && error.message) || ''));
}

/** Operator read of the queue: how many messages sit in each status and belong to each template, and how the two
 *  dimensions cross. One grouped query answers all three, so the summary cannot drift from the table it counts.
 *
 *  This returns numbers and fixed status/template names and nothing else. It deliberately selects no column that
 *  could carry personal or secret content — no recipient, no customer id, no token hash, no ciphertext, no
 *  timestamps — so there is no version of this response that leaks a customer. A database that has not had the
 *  outbox migrations applied reports that instead of throwing, exactly as the terms surface does. */
export async function summarizeCustomerEmailOutbox(env, { now = Date.now() } = {}) {
  const statuses = () => EMAIL_OUTBOX_STATUSES.map((status) => ({ status, count: 0 }));
  const templates = () => EMAIL_OUTBOX_TEMPLATES.map((template) => ({ template, count: 0 }));
  let rows;
  try {
    ({ results: rows } = await env.DB.prepare(
      'SELECT status, template, COUNT(*) AS count FROM customer_email_outbox GROUP BY status, template'
    ).all());
  } catch (error) {
    if (isMissingOutboxTable(error)) {
      return { available: false, reason: OUTBOX_MISSING_TABLE, generatedAt: now, total: 0, statuses: statuses(), templates: templates(), cells: [] };
    }
    throw error;
  }
  const byStatus = new Map();
  const byTemplate = new Map();
  const cells = [];
  let total = 0;
  for (const row of rows || []) {
    const count = Number(row.count);
    if (!Number.isSafeInteger(count) || count < 0) continue;
    const status = String(row.status), template = String(row.template);
    byStatus.set(status, (byStatus.get(status) || 0) + count);
    byTemplate.set(template, (byTemplate.get(template) || 0) + count);
    cells.push({ status, template, count });
    total += count;
  }
  const statusOrder = new Map(EMAIL_OUTBOX_STATUSES.map((status, index) => [status, index]));
  const templateOrder = new Map(EMAIL_OUTBOX_TEMPLATES.map((template, index) => [template, index]));
  cells.sort((a, b) => (statusOrder.get(a.status) ?? 99) - (statusOrder.get(b.status) ?? 99)
    || (templateOrder.get(a.template) ?? 99) - (templateOrder.get(b.template) ?? 99));
  return {
    available: true,
    reason: null,
    generatedAt: now,
    total,
    statuses: EMAIL_OUTBOX_STATUSES.map((status) => ({ status, count: byStatus.get(status) || 0 })),
    templates: EMAIL_OUTBOX_TEMPLATES.map((template) => ({ template, count: byTemplate.get(template) || 0 })),
    cells
  };
}

// Only these fields ever leave or enter the drain record, and every one of them is a count, a timestamp or a value
// from a fixed allowlist. Anything else found in a stored row is dropped on read, so a hand-edited or older row
// cannot smuggle text into the admin surface.
function drainCount(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 && number <= 1e9 ? number : 0;
}

function toDrainRecord(result, now) {
  return {
    at: Number.isSafeInteger(Number(now)) ? Number(now) : Date.now(),
    skipped: result.skipped === true,
    reason: EMAIL_DRAIN_REASONS.includes(result.reason) ? result.reason : null,
    delivered: drainCount(result.delivered),
    retried: drainCount(result.retried),
    deferred: drainCount(result.deferred),
    failed: drainCount(result.failed),
    lost: drainCount(result.lost)
  };
}

function fromDrainRecord(value, updatedAt) {
  let parsed;
  try { parsed = JSON.parse(String(value)); } catch (_) { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const at = Number.isSafeInteger(Number(parsed.at)) ? Number(parsed.at)
    : (Number.isSafeInteger(Number(updatedAt)) ? Number(updatedAt) : null);
  return {
    at,
    skipped: parsed.skipped === true,
    reason: EMAIL_DRAIN_REASONS.includes(parsed.reason) ? parsed.reason : null,
    delivered: drainCount(parsed.delivered),
    retried: drainCount(parsed.retried),
    deferred: drainCount(parsed.deferred),
    failed: drainCount(parsed.failed),
    lost: drainCount(parsed.lost)
  };
}

// Best effort by design: the drain has already done its work, and a settings write that fails (a database without
// the table, a transient D1 fault) must never turn a delivered email into a failed invocation.
async function recordEmailDrain(env, record) {
  try {
    await env.DB.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?)'
      + ' ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=excluded.updated_at')
      .bind(EMAIL_DRAIN_SETTING_KEY, JSON.stringify(record), record.at).run();
    return record;
  } catch (_) {
    return null;
  }
}

/** The last scheduled() drain this database recorded, or null when no run has been recorded yet. */
export async function readEmailDrainSummary(env) {
  let row;
  try {
    row = await env.DB.prepare('SELECT setting_value, updated_at FROM site_settings WHERE setting_key = ?')
      .bind(EMAIL_DRAIN_SETTING_KEY).first();
  } catch (error) {
    if (isMissingOutboxTable(error)) return null;
    throw error;
  }
  return row ? fromDrainRecord(row.setting_value, row.updated_at) : null;
}

// Entry point for the Worker's scheduled() handler. There is deliberately no HTTP route that drains the outbox, so
// a queued message can only leave through a cron invocation that the owner has to enable separately. Two failure
// modes and one Owner action are separated on purpose:
//   - email flag off (or any non-'true' value): the run does nothing and reports why. This is the expected steady
//     state for every environment whose flags are unset, including production today, and must not appear as an
//     error in the invocation logs.
//   - email flag on but no resolvable adapter, no key ring or no canonical link origin: a genuine
//     misconfiguration, so the 500 from requireEmailAdapter is allowed to propagate and the invocation visibly
//     fails. Either way nothing is sent.
//   - email flag on but the Owner's `customer_accounts` switch closed: the run does nothing and says so, below.
// A scheduled invocation reaches none of the HTTP gates, so it has to consult the operational switch layer itself.
// Every other customer surface is closed twice over — the environment ceiling and the Owner's `customer_accounts`
// switch — and a cron that only read the flag would keep mailing for a capability the Owner had just closed in the
// panel. A closed switch is skipped, not failed: the rows keep their queue position and their age budget, so
// reopening the capability delivers what the closed switch held. The ceiling is tested first, because an unset flag
// is the ordinary state of every environment today and must not read as though the Owner had acted.
// The batch must be an explicit integer between 1 and the policy ceiling because a scheduled invocation has a
// wall-clock budget; draining faster is a configuration change, not something a caller should be able to request.
//
// Every outcome is also recorded as one settings row so the operator can answer "is the schedule actually running,
// and what did the last run do?" without reading platform logs. The record is counters, a fixed reason code and a
// timestamp — never an address, customer id, token or payload — and a failure is recorded as a code only, so
// nothing a provider says can reach the admin surface.
export async function drainCustomerEmailOutbox(env, { now = Date.now(), limit = EMAIL_OUTBOX_BATCH } = {}) {
  if (!customerEmailEnabled(env)) {
    const skipped = toDrainRecord({ skipped: true, reason: 'email-disabled' }, now);
    await recordEmailDrain(env, skipped);
    return skipped;
  }
  if (!(await opsState(env, 'customer_accounts')).on) {
    const skipped = toDrainRecord({ skipped: true, reason: 'ops-disabled' }, now);
    await recordEmailDrain(env, skipped);
    return skipped;
  }
  requireOutboxLimit(limit);
  let result;
  try {
    result = await processCustomerEmailOutbox(env, { now, limit });
  } catch (error) {
    await recordEmailDrain(env, toDrainRecord({ skipped: false, reason: 'drain-failed' }, now));
    throw error;
  }
  const summary = toDrainRecord(Object.assign({ skipped: false, reason: null }, result), now);
  await recordEmailDrain(env, summary);
  return summary;
}
