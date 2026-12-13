// The local stub is the transport-free email adapter used in development and tests. It is structurally
// incapable of delivering mail: there is no fetch, no socket, no SMTP client and no provider SDK anywhere in
// this file, so a misconfigured environment cannot send a real message through it. The production-capable
// Resend adapter lives in resend.js; selecting any provider is a separate, owner-approved decision.
export const STUB_EMAIL_MODE = 'stub';

export const stubEmailAdapter = Object.freeze({
  key: STUB_EMAIL_MODE,
  // Human-readable marker used by the readiness checks and the drainer's guard rail: only a production-capable
  // adapter may set this to true, and the stub deliberately does not.
  production: false,
  // Returns synchronously into an in-memory sink. CUSTOMER_EMAIL_STUB_HOOK is a test-only seam (unreachable over
  // HTTP) used to exercise the transient-retry and lease-expiry paths; throwing from it is the only way a
  // caller can simulate a transport fault. The adapter also refuses to run outside local development as defence
  // in depth, in case a caller ever resolves it directly instead of going through requireEmailAdapter.
  send(env, message, row) {
    if (!env || env.ENVIRONMENT !== 'local') throw new Error('The local stub email adapter cannot run outside local development');
    if (typeof env.CUSTOMER_EMAIL_STUB_HOOK === 'function') env.CUSTOMER_EMAIL_STUB_HOOK(message, row);
    const sink = env.CUSTOMER_EMAIL_TEST_SINK;
    if (Array.isArray(sink)) sink.push({ template: row.template, customerId: row.customer_id, message });
    return true;
  }
});
