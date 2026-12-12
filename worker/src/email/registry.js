// Email delivery registry, mirroring the gateway-registry design: a small frozen map keyed by the value an
// operator puts in EMAIL_MODE, looked up by exact string, with no implicit default. Because only the local stub
// is seeded, any other EMAIL_MODE value (unset, blank, a typo, or a real provider name) resolves to null and the
// caller fails closed with a 500 before a message can leave the outbox. registerEmailAdapter exists so a
// provider adapter can be added in a later, separately approved stage without touching the outbox lifecycle;
// importing a provider here is what would connect it, and no such import exists.
import { isEmailAdapter } from './contract.js';
import { stubEmailAdapter } from './stub.js';

const adapters = new Map([[stubEmailAdapter.key, stubEmailAdapter]]);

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
