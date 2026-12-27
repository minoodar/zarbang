// The local sample backend is the only media backend this phase registers, and it holds no bytes. It exists so the
// library has one selectable backend whose limits are stated rather than guessed: metadata about a picture can be
// filed, searched, attached to an artwork, and removed, while the answer to "can a visitor be given the file?" is
// always no, with the reason. That keeps the panel honest in the only environment where writes are allowed at all,
// and it means choosing a real store later is one new file plus one Owner-set variable rather than a rewrite.
//
// It is structurally incapable of moving data anywhere: there is no fetch, no socket, no SDK, and no filesystem call
// in this file, so a misconfigured deployment cannot reach a bucket through it. The production flag is false, and
// media-store.js refuses this backend unless ENVIRONMENT is exactly 'local' — the same defence the local email stub
// uses so that selecting a development backend by accident cannot look like a working feature.
export const LOCAL_SAMPLE_MEDIA_KEY = 'local-sample';

export const localSampleMediaBackend = Object.freeze({
  key: LOCAL_SAMPLE_MEDIA_KEY,
  production: false,
  delivery(env, asset) {
    const local = Boolean(env) && env.ENVIRONMENT === 'local';
    return {
      available: false,
      backend: LOCAL_SAMPLE_MEDIA_KEY,
      reason: local
        ? 'The sample backend stores descriptions only; no byte transport is configured, so '
          + String((asset && asset.objectKey) || 'the file') + ' is not served.'
        : 'Media bytes are not served in this environment.'
    };
  }
});
