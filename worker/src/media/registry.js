// Media backend registry, mirroring the email and gateway registries: a small frozen map keyed by the exact value the
// Owner puts in MEDIA_BACKEND, looked up by string, with no implicit default. Only the local sample backend is seeded
// here. Nothing enables it — MEDIA_BACKEND is absent in every checked-in environment, so every lookup resolves to null
// and the library refuses writes while still serving its own metadata. registerMediaBackend exists so a backend
// selected by the Owner can be added without touching the store's rules.
import { isMediaBackend } from './contract.js';
import { localSampleMediaBackend } from './local-sample.js';

const backends = new Map([[localSampleMediaBackend.key, localSampleMediaBackend]]);

export function getMediaBackend(name) {
  return typeof name === 'string' && name !== '' ? (backends.get(name) || null) : null;
}

export function listMediaBackends() {
  return Array.from(backends.values()).map((backend) => ({ key: backend.key, production: backend.production === true }));
}

export function registerMediaBackend(backend) {
  if (!isMediaBackend(backend)) {
    throw new TypeError('Media backends must expose a non-empty key, a production flag, and delivery(env, asset)');
  }
  backends.set(backend.key, Object.freeze(backend));
  return backend.key;
}
