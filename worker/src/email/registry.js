// Email delivery registry, mirroring the gateway-registry design: a small frozen map keyed by the value an
// operator puts in EMAIL_MODE, looked up by exact string, with no implicit default. The local stub and the
// production-capable Resend adapter are seeded here, but nothing enables them: EMAIL_MODE is absent in every
// checked-in environment, so any other value (unset, blank, a typo, or an unregistered provider) resolves to
// null and the caller fails closed with a 500 before a message can leave the outbox. registerEmailAdapter
// exists so a further provider can be added without touching the outbox lifecycle.
import { isEmailAdapter } from './contract.js';
import { resendEmailAdapter } from './resend.js';
import { stubEmailAdapter } from './stub.js';

const adapters = new Map([
  [stubEmailAdapter.key, stubEmailAdapter],
  [resendEmailAdapter.key, resendEmailAdapter]
]);

export function getEmailAdapter(mode) {
  return typeof mode === 'string' && mode !== '' ? (adapters.get(mode) || null) : null;
}

export function listEmailAdapters() {
  return Array.from(adapters.values());
}

export function registerEmailAdapter(adapter) {
  if (!isEmailAdapter(adapter)) {
    throw new TypeError('Email adapters must expose a non-empty key and a send(env, message, row) method');
  }
  adapters.set(adapter.key, Object.freeze(adapter));
  return adapter.key;
}
