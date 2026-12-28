// Media backend registry, mirroring the email and gateway registries: a small frozen map keyed by the exact value the
// Owner puts in MEDIA_BACKEND, looked up by string, with no implicit default. Nothing enables a backend by itself —
// MEDIA_BACKEND is what selects one, and an unset or misspelled name resolves to null so the library refuses writes
// while still serving its own metadata. registerMediaBackend exists so a backend the Owner selects is one entry here.
//
// Two backends are seeded. local-sample describes pictures and holds no bytes, and is refused outside local
// development. r2 is the backend the Owner selected on 2026-12-28 for real master storage; it is production-capable,
// and media-api.js only accepts file contents while the selected backend reports acceptsBytes.
import { isMediaBackend } from './contract.js';
import { localSampleMediaBackend } from './local-sample.js';
import { r2MediaBackend } from './r2.js';

const backends = new Map([[localSampleMediaBackend.key, localSampleMediaBackend], [r2MediaBackend.key, r2MediaBackend]]);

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
