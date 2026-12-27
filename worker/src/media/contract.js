// Provider-independent contract for the media library's byte backend. A media asset row (worker/migrations/store/
// 0021_media_library.sql) is a description of a file; the backend is the thing that could actually hold that file.
// Nothing in this contract writes metadata, reads D1, or owns the library's rules — media-store.js does that, and it
// stays correct when no backend exists at all, which is the state production is in today.
//
// A backend answers exactly two questions:
//   key           — the value the Owner puts in MEDIA_BACKEND to select it. Lookup is exact and there is no default,
//                   mirroring worker/src/email/registry.js: an unset or misspelled name resolves to nothing.
//   production    — true only for a backend that may be used outside local development. A backend that is not
//                   production-capable cannot be reached at all when ENVIRONMENT is not 'local'.
//   delivery()    — whether the file's bytes can be handed to a visitor right now, and if not, why in one sentence.
//                   The panel shows this instead of inventing a broken <img>, so "we know about the picture but we do
//                   not serve it" is a stated condition rather than a silent failure.
//
// A future R2 backend adds one file here and one registry entry; it does not change what a media row means, which is
// the whole point of separating the two. The decision to create a bucket is the Owner's (docs/media-storage-platform-
// review.md), so no adapter that talks to a remote store is written in this phase.
export const MEDIA_BACKEND_CONTRACT = Object.freeze(['key', 'production', 'delivery']);

export function isMediaBackend(backend) {
  return Boolean(backend) && typeof backend.key === 'string' && backend.key !== ''
    && typeof backend.production === 'boolean' && typeof backend.delivery === 'function';
}
