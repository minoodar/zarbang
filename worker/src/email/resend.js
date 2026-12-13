// Resend production adapter. It uses the Worker's native fetch against Resend's email API and no SDK, reads its
// key only from the RESEND_API_KEY secret, and reads the sender from the explicit RESEND_FROM variable so no
// unverified address is ever hardcoded. Registering the adapter does not enable it: EMAIL_MODE must name
// "resend" and every customer flag must still be on, which production does not set.
//
// The outbox owns retries, so this adapter classifies nothing and keeps no state: it resolves true only when
// Resend accepted the message (2xx with an id), and throws for authentication failures, invalid requests, rate
// limits, transient 5xx/network faults and malformed responses alike. The outbox then applies its single
// documented policy (60 s backoff, at most 8 attempts, then a terminal row) and, because the same
// idempotency_key is sent every time, a retried message deduplicates at Resend instead of sending twice.
//
// It never logs and never reads an error body: provider responses can echo request content, and the outbox
// deliberately does not log adapter error text either. Error messages carry at most the HTTP status and never
// the API key, email token, message body or provider response.
const RESEND_ENDPOINT = 'https://api.resend.com/emails';

// A stalled connection must not hold a claimed outbox row into a later lease (the lease is 5 minutes), so each
// attempt aborts well below it. Aborting after Resend accepted the message is still safe: the outbox retries the
// same row with the same idempotency key, which Resend deduplicates for 24 hours.
export const RESEND_REQUEST_TIMEOUT_MS = 30 * 1000;

export const RESEND_EMAIL_MODE = 'resend';

function requireResendConfig(env) {
  const apiKey = env && env.RESEND_API_KEY;
  const from = env && env.RESEND_FROM;
  if (typeof apiKey !== 'string' || apiKey === '') throw new Error('RESEND_API_KEY is not configured');
  if (typeof from !== 'string' || from.trim() === '') throw new Error('RESEND_FROM is not configured');
  return { apiKey, from: from.trim() };
}

export const resendEmailAdapter = Object.freeze({
  key: RESEND_EMAIL_MODE,
  production: true,
  async send(env, message, row) {
    const { apiKey, from } = requireResendConfig(env);
    const idempotencyKey = row && row.idempotency_key;
    if (typeof idempotencyKey !== 'string' || idempotencyKey === '') throw new Error('Customer email idempotency key is missing');

    let response;
    try {
      response = await fetch(RESEND_ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + apiKey,
          'Content-Type': 'application/json',
          // Resend keeps idempotency keys for 24 hours, which covers the outbox's 24-hour maximum age.
          'Idempotency-Key': idempotencyKey
        },
        signal: AbortSignal.timeout(RESEND_REQUEST_TIMEOUT_MS),
        body: JSON.stringify({ from, to: [message.to], subject: message.subject, text: message.body })
      });
    } catch (_) {
      throw new Error('Resend request failed');
    }

    if (!response || !response.ok) {
      throw new Error('Resend rejected the message with status ' + (response ? response.status : 'unknown'));
    }

    let payload;
    try {
      payload = await response.json();
    } catch (_) {
      throw new Error('Resend returned a malformed response');
    }
    if (!payload || typeof payload.id !== 'string' || payload.id === '') throw new Error('Resend returned a malformed response');
    return true;
  }
});
