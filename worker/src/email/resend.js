// Resend production adapter. It uses the Worker's native fetch against Resend's email API and no SDK, reads its
// key only from the RESEND_API_KEY secret, and reads the sender from an explicit RESEND_FROM variable so no
// unverified address is ever hardcoded. Registering the adapter does not enable it: EMAIL_MODE must name
// "resend" and every customer flag must still be on, which production does not set.
//
// The outbox owns retries and this adapter keeps no state. It resolves true only when Resend accepted the
// message (2xx with an id). Its errors carry one of two flags, and the difference is the whole point:
//
//   error.transport — the transport is broken, not the message. A 401 (a revoked or rotated API key), a 403 (the
//     sender domain is not verified or the key may not use it), or a missing RESEND_API_KEY / RESEND_FROM. Every
//     message this account holds fails the same way, and the owner can repair all of them while a verification
//     link is still live. The outbox therefore keeps the encrypted message and backs off instead of retiring the
//     row, so a configuration fault on our side cannot destroy the only link a customer has.
//   error.permanent — this exact row can never be delivered, whatever else changes: a 4xx about the request
//     content itself (a malformed address or payload the provider rejects) or a row missing its idempotency key.
//     The outbox retires such a row and erases its ciphertext.
//
// Rate limits, request timeouts, early requests, 5xx responses, network faults and malformed responses carry
// neither flag, so the outbox retries them under its documented policy (exponential backoff from 60 s to a 4 h
// ceiling, at most 8 attempts, then a terminal row). Because the same idempotency_key is sent every time, a
// retried message deduplicates at Resend instead of sending twice.
//
// It never logs and never reads an error body: provider responses can echo request content, and the outbox
// deliberately does not log adapter error text either. Error messages carry at most the HTTP status and never
// the API key, email token, message body or provider response.
const RESEND_ENDPOINT = 'https://api.resend.com/emails';
// 408 (request timeout) and 425 (too early) are client-class statuses that can succeed on a later attempt.
const RETRYABLE_CLIENT_STATUSES = new Set([408, 425, 429]);
// Account-level refusals: retrying the same message helps nothing, but neither does throwing the message away,
// because the fix is ours to make (a key, a verified domain) and the link stays valid for hours afterwards.
const TRANSPORT_STATUSES = new Set([401, 403]);

// A stalled connection must not hold a claimed outbox row into a later lease (the lease is 5 minutes), so each
// attempt aborts well below it. Aborting after Resend accepted the message can still duplicate a send: the
// outbox retries the same row with the same idempotency key, and whether Resend honors that key is an
// assumption this repository has no owner-supplied documentation copy for (docs/specs holds the Zibal spec
// only). The header is sent because it can only help; delivery stays at-least-once until that is confirmed.
export const RESEND_REQUEST_TIMEOUT_MS = 30 * 1000;

export const RESEND_EMAIL_MODE = 'resend';

function permanentError(message) {
  const error = new Error(message);
  error.permanent = true;
  return error;
}

function transportError(message) {
  const error = new Error(message);
  error.transport = true;
  return error;
}

function requireResendConfig(env) {
  const apiKey = env && env.RESEND_API_KEY;
  const from = env && env.RESEND_FROM;
  // Both are our own configuration, so a missing one is a transport fault the owner can repair, not a verdict on
  // the queued message. Nothing has been sent at this point, and no request leaves without a key.
  if (typeof apiKey !== 'string' || apiKey === '') throw transportError('RESEND_API_KEY is not configured');
  if (typeof from !== 'string' || from.trim() === '') throw transportError('RESEND_FROM is not configured');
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
          // Sent on the assumption Resend deduplicates by this key; see RESEND_REQUEST_TIMEOUT_MS above.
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
      const detail = 'Resend rejected the message with status ' + (status === null ? 'unknown' : status);
      if (TRANSPORT_STATUSES.has(status)) throw transportError(detail);
      if (status !== null && status >= 400 && status < 500 && !RETRYABLE_CLIENT_STATUSES.has(status)) throw permanentError(detail);
      throw new Error(detail);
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
