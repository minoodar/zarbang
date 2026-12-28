// The R2 byte backend, selected by the Owner on 2026-12-28 (docs/media-storage-platform-review.md, Option F). This is
// the first backend in the registry that can actually hold a file, so it is also the first answer to "can a visitor be
// given the bytes?" that can be true.
//
// Three rules keep it honest.
//
// One: a key is never a request input. Every key this module will touch is derived from the SHA-256 of the bytes it
// names and re-checked against the derived shape before any bucket call, so a caller cannot name a path, a prefix or
// another asset's object. The bucket itself is resolved from the MEDIA_BUCKET binding on every call: selecting r2 in
// MEDIA_BACKEND without binding a bucket fails closed with a stated reason instead of throwing on the first request.
//
// Two: a master is only stored after it has been read whole and validated. sniffImageHeader decides the format from
// magic bytes and the real pixel dimensions, and the ceilings in media-schema.js are enforced here rather than trusted
// from a form field. A script, an SVG, or a file wearing a picture's extension never reaches the bucket.
//
// Three: the stored object is the master, and the row is written after it. Content addressing makes the store
// idempotent — the same file is the same key — so a re-upload reports the object that is already there instead of
// writing a second copy. An object whose row was refused afterwards is an orphan that costs storage and is never
// readable through the library; the reverse (a row that describes nothing) is what the triggers in 0021 and this
// ordering are there to prevent.
import { HttpError } from '../validation.js';
import { MEDIA_EXTENSIONS, MEDIA_MAX_BYTES, mediaObjectKey, sniffImageHeader, validateMediaDigest } from '../media-schema.js';

export const R2_MEDIA_KEY = 'r2';
export const MEDIA_BUCKET_NAME = 'MEDIA_BUCKET';

const CONTENT_TYPES = Object.freeze({ png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', avif: 'image/avif' });
// The one key shape this module will read or write: media/<64 lowercase hex>.<known extension>.
const DERIVED_KEY = /^media\/[0-9a-f]{64}\.(png|jpg|webp|avif)$/;

function resolvedBucket(env) {
  const bucket = env ? env[MEDIA_BUCKET_NAME] : null;
  if (!bucket || typeof bucket.put !== 'function' || typeof bucket.get !== 'function') return null;
  return bucket;
}

// Whether the byte store this backend talks to is actually present. Checked before a request body is read, so an
// unbound deployment answers 503 instead of buffering an upload it cannot keep.
export function hasMediaBucket(env) {
  return resolvedBucket(env) !== null;
}

function checkedKey(objectKey) {
  if (typeof objectKey !== 'string' || !DERIVED_KEY.test(objectKey)) {
    throw new HttpError(400, 'Media object key is not a derived digest key');
  }
  return objectKey;
}

export const r2MediaBackend = Object.freeze({
  key: R2_MEDIA_KEY,
  production: true,
  // The registry contract stays the three members in contract.js; this flag is what tells media-api.js that this
  // backend takes real bytes, so a metadata-only import is refused instead of filing a row that describes nothing.
  acceptsBytes: true,
  delivery(env, asset) {
    if (!resolvedBucket(env)) {
      return {
        available: false,
        backend: R2_MEDIA_KEY,
        reason: 'The r2 backend is selected but no R2 bucket is bound as ' + MEDIA_BUCKET_NAME + ', so no file can be read.'
      };
    }
    // mediaStatus.js asks this with no asset at all: the question there is whether the deployment can serve bytes, not
    // whether one row is readable. A row is only ever shaped with its derived key, so a missing key means the probe.
    if (!asset || !asset.objectKey) {
      return { available: true, backend: R2_MEDIA_KEY, reason: 'Masters are read from the bound R2 bucket under a key derived from their own digest.' };
    }
    if (!DERIVED_KEY.test(String(asset.objectKey))) {
      return { available: false, backend: R2_MEDIA_KEY, reason: 'This row does not carry a derived digest key, so nothing is read for it.' };
    }
    return { available: true, backend: R2_MEDIA_KEY, reason: 'Stored as the master under ' + asset.objectKey + ' in the bound R2 bucket.' };
  }
});

// Reading a file's own facts out of its bytes: size ceiling, magic-byte format, real dimensions, digest, derived key.
// Everything the upload route later writes comes from here, never from a form field.
export async function inspectMediaBytes(bytes, { maxBytes = MEDIA_MAX_BYTES } = {}) {
  const buffer = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || new ArrayBuffer(0));
  if (buffer.length === 0) throw new HttpError(400, 'The uploaded file is empty');
  if (buffer.length > maxBytes) throw new HttpError(413, 'The uploaded file is larger than the media library accepts');
  const sniffed = sniffImageHeader(buffer);
  if (!sniffed) throw new HttpError(415, 'Only PNG, JPEG, WebP or AVIF images are accepted');
  const digest = validateMediaDigest(Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buffer)), (byte) => byte.toString(16).padStart(2, '0')).join(''));
  const format = sniffed.format;
  return {
    format,
    width: sniffed.width,
    height: sniffed.height,
    byteLength: buffer.length,
    digest,
    objectKey: mediaObjectKey(digest, format),
    contentType: CONTENT_TYPES[format],
    extension: MEDIA_EXTENSIONS[format]
  };
}

// PUT the master. Returns stored:false when the identical content-addressed object is already there, which is the
// normal result of re-uploading a file the library already holds.
export async function putMediaMaster(env, inspected, bytes) {
  const bucket = resolvedBucket(env);
  if (!bucket) throw new HttpError(503, 'Media storage is unavailable: no R2 bucket is bound as ' + MEDIA_BUCKET_NAME);
  const key = checkedKey(inspected && inspected.objectKey);
  const existing = await bucket.head(key);
  if (existing && Number(existing.size) === Number(inspected.byteLength)) {
    return { stored: false, objectKey: key, byteLength: Number(existing.size) };
  }
  await bucket.put(key, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), {
    httpMetadata: { contentType: inspected.contentType }
  });
  return { stored: true, objectKey: key, byteLength: inspected.byteLength };
}

export async function readMediaMaster(env, objectKey) {
  const bucket = resolvedBucket(env);
  if (!bucket) throw new HttpError(503, 'Media storage is unavailable: no R2 bucket is bound as ' + MEDIA_BUCKET_NAME);
  const key = checkedKey(objectKey);
  const object = await bucket.get(key);
  if (!object) return null;
  return {
    body: object.body,
    byteLength: Number(object.size) || 0,
    contentType: (object.httpMetadata && object.httpMetadata.contentType) || 'application/octet-stream',
    etag: '"' + key.slice('media/'.length).replace(/\.[a-z]+$/, '') + '"'
  };
}
