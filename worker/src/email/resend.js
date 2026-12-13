// Resend production adapter. It uses the Worker's native fetch against Resend's email API and no SDK, reads its
// key only from the RESEND_API_KEY secret, and reads the sender from the explicit RESEND_FROM variable so no
// unverified address is ever hardcoded. Registering the adapter does not enable it: EMAIL_MODE must name
// "resend" and every customer flag must still be on, which production does not set.
//
// The outbox owns retries and this adapter keeps no state. It resolves true only when Resend accepted the
// message (2xx with an id). It marks an error permanent when retrying the same request cannot help: missing
// configuration, or a 4xx response other than a retryable client status. The outbox retires such a row
// immediately. Rate limits, request timeouts, early requests, 5xx responses, network faults and malformed
// responses remain ordinary errors, so the outbox retries them under its documented policy (60 s backoff, at
// most 8 attempts, then a terminal row). Because the same idempotency_key is sent every time, a retried message
// deduplicates at Resend instead of sending twice.
//
// It never logs and never reads an error body: provider responses can echo request content, and the outbox
// deliberately does not log adapter error text either. Error messages carry at most the HTTP status and never
// the API key, email token, message body or provider response.
const RESEND_ENDPOINT = 'https://api.resend.com/emails';
// 408 (request timeout) and 425 (too early) are client-class statuses that can succeed on a later attempt.
const RETRYABLE_CLIENT_STATUSES = new Set([408, 425, 429]);

// A stalled connection must not hold a claimed outbox row into a later lease (the lease is 5 minutes), so each
// attempt aborts well below it. Aborting after Resend accepted the message is still safe: the outbox retries the
// same row with the same idempotency key, which Resend deduplicates for 24 hours.
export const RESEND_REQUEST_TIMEOUT_MS = 30 * 1000;

export const RESEND_EMAIL_MODE = 'resend';

function permanentError(message) {
  const error = new Error(message);
  error.permanent = true;
  return error;
}

function requireResendConfig(env) {
  const apiKey = env && env.RESEND_API_KEY;
  const from = env && env.RESEND_FROM;
  if (typeof apiKey !== 'string' || apiKey === '') throw permanentError('RESEND_API_KEY is not configured');
  if (typeof from !== 'string' || from.trim() === '') throw permanentError('RESEND_FROM is not configured');
  return { apiKey, from: from.trim() };
}

export const resendEmailAdapter = Object.freeze({
  key: RESEND_EMAIL_MODE,
  production: true,
  async send(env, message, row) {
    const { apiKey, from } = requireResendConfig(env);
    const idempotencyKey = row && row.idempotency_key;
    if (typeof idempotencyKey !== 'string' || idempotencyKey === '') throw permanentError('Customer email idempotency key is missing');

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
      const status = response ? response.status : null;
      const message = 'Resend rejected the message with status ' + (status === null ? 'unknown' : status);
      if (status !== null && status >= 400 && status < 500 && !RETRYABLE_CLIENT_STATUSES.has(status)) throw permanentError(message);
      throw new Error(message);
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
