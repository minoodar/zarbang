// The media library's vocabulary and validation (Phase E4). This module owns what a media row is allowed to claim and
// nothing else: no SQL, no D1, no byte transport. worker/src/media-store.js persists what is validated here, and
// worker/src/media/local-sample.js is the only backend registered against it.
//
// The shape of the data is a deliberate consequence of the storage decision being open (docs/media-storage-platform-
// review.md). An asset row is a description of bytes that live somewhere else — digest, format, real pixel dimensions,
// length — and the object key is derived from the digest rather than accepted from a caller, so no request in this
// project can name a path. Nothing here takes file contents over HTTP, and no route does either: until the Owner picks
// a backend, the library records what the Owner knows about a file and refuses to pretend that it holds the file.
import { HttpError, stripInvisibleFormatting } from './validation.js';

export const MEDIA_FORMATS = Object.freeze(['png', 'jpeg', 'webp', 'avif']);
// The extension the derived key uses. 'jpeg' is the stored format name; 'jpg' is what the file is called.
export const MEDIA_EXTENSIONS = Object.freeze({ png: 'png', jpeg: 'jpg', webp: 'webp', avif: 'avif' });
export const MEDIA_SLOTS = Object.freeze(['main', 'cover', 'gallery']);
export const MEDIA_LABEL_MAX = 80;
export const MEDIA_ALT_MAX = 200;
export const MEDIA_IMPORT_MAX = 50;
export const MEDIA_GALLERY_MAX = 25;
// These three ceilings are mirrored by CHECK constraints in worker/migrations/store/0021_media_library.sql, and
// test/media-library.test.js asserts that the numbers in this file are the numbers in that file: a library that
// validates one ceiling while the database enforces another accepts rows it then cannot store.
export const MEDIA_MAX_BYTES = 26214400;
export const MEDIA_MAX_EDGE = 8192;
export const MEDIA_MAX_PIXELS = 40000000;

const MEDIA_ASSET_ID = /^[A-Za-z0-9_-]{1,80}$/;
const HEX64 = /^[0-9a-f]{64}$/;

export function validateMediaAssetId(value) {
  const id = typeof value === 'string' ? value : '';
  if (!MEDIA_ASSET_ID.test(id)) throw new HttpError(404, 'Media asset not found');
  return id;
}

function cleanText(value, label, max, options) {
  const required = !(options && options.required === false);
  if (value == null || value === '') {
    if (required) throw new HttpError(400, label + ' is required');
    return null;
  }
  if (typeof value !== 'string') throw new HttpError(400, label + ' must be text');
  // A label and an alt string are single-line fields the panel renders and a browser reads aloud, so the invisible
  // formatting a paste carries is removed by the project's one class for such fields, and the whitespace inside them is
  // normalised the way the shipped public copy is: runs collapse to one space, ends are trimmed.
  const clean = stripInvisibleFormatting(value).replace(/\s+/gu, ' ').trim();
  if (clean === '') {
    if (required) throw new HttpError(400, label + ' is required');
    return null;
  }
  if (Array.from(clean).length > max) throw new HttpError(400, label + ' is too long');
  return clean;
}

export function validateMediaLabel(value) {
  return cleanText(value, 'Media label', MEDIA_LABEL_MAX);
}

// Alt text is the accessible name of the picture. It is optional in storage but never empty in storage: an unset alt
// stays NULL, which the panel reports as "no alt text yet" instead of treating the image as decorative.
function validateMediaAlt(value, language) {
  return cleanText(value, 'Alt text (' + language + ')', MEDIA_ALT_MAX, { required: false });
}

// Only the digest identifies the bytes, and only in lowercase hex, because it becomes the object key. A caller never
// supplies a key, a filename, a URL or a path.
export function validateMediaDigest(value) {
  if (typeof value !== 'string') throw new HttpError(400, 'Digest must be text');
  const clean = value.trim().toLowerCase();
  if (!HEX64.test(clean)) throw new HttpError(400, 'Digest must be a SHA-256 in hexadecimal');
  return clean;
}

export function validateMediaFormat(value) {
  const format = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!MEDIA_FORMATS.includes(format)) throw new HttpError(400, 'Media format is not accepted');
  return format;
}

export function mediaObjectKey(digest, format) {
  return 'media/' + validateMediaDigest(digest) + '.' + MEDIA_EXTENSIONS[validateMediaFormat(format)];
}

function validatePositiveInteger(value, label, max) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0 || number > max) throw new HttpError(400, label + ' is out of range');
  return number;
}

// One described file. Every field is checked before the store builds a row, and the key is derived here, so a
// rejected field cannot leave a half-built key behind.
function validateMediaAssetInput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Media asset must be an object');
  if (Object.keys(value).some((key) => !['label', 'altEn', 'altFa', 'format', 'byteLength', 'width', 'height', 'digest'].includes(key))) {
    throw new HttpError(400, 'Media asset contains unsupported fields');
  }
  const format = validateMediaFormat(value.format);
  const digest = validateMediaDigest(value.digest);
  const byteLength = validatePositiveInteger(value.byteLength, 'File size', MEDIA_MAX_BYTES);
  const width = validatePositiveInteger(value.width, 'Width', MEDIA_MAX_EDGE);
  const height = validatePositiveInteger(value.height, 'Height', MEDIA_MAX_EDGE);
  if (width * height > MEDIA_MAX_PIXELS) throw new HttpError(400, 'Pixel count is out of range');
  return {
    label: validateMediaLabel(value.label),
    altEn: validateMediaAlt(value.altEn, 'en'),
    altFa: validateMediaAlt(value.altFa, 'fa'),
    format,
    byteLength,
    width,
    height,
    digest,
    objectKey: mediaObjectKey(digest, format)
  };
}

export function validateMediaImport(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Media import must be an object');
  if (Object.keys(input).some((key) => key !== 'items' && key !== 'confirm')) throw new HttpError(400, 'Media import contains unsupported fields');
  if (input.confirm !== true) throw new HttpError(400, 'Importing media must be confirmed');
  const items = input.items;
  if (!Array.isArray(items) || items.length === 0) throw new HttpError(400, 'At least one media asset must be named');
  if (items.length > MEDIA_IMPORT_MAX) throw new HttpError(400, 'Too many media assets in one import');
  const assets = items.map(validateMediaAssetInput);
  const seen = new Set();
  for (const asset of assets) {
    if (seen.has(asset.digest)) throw new HttpError(409, 'The same file appears twice in one import');
    seen.add(asset.digest);
  }
  return { assets, confirm: true };
}

// Editable metadata only. The file's own facts are not in this list, and the database refuses them as well
// (media_assets_bytes_are_final), so an edit cannot silently re-point an asset at different bytes.
export function validateMediaMetadata(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Media metadata must be an object');
  const keys = Object.keys(input);
  if (keys.some((key) => !['label', 'altEn', 'altFa', 'revision'].includes(key))) throw new HttpError(400, 'Media metadata contains unsupported fields');
  if (keys.every((key) => key === 'revision')) throw new HttpError(400, 'Media metadata carries nothing to save');
  return {
    label: input.label === undefined ? null : validateMediaLabel(input.label),
    altEn: Object.prototype.hasOwnProperty.call(input, 'altEn') ? validateMediaAlt(input.altEn, 'en') : undefined,
    altFa: Object.prototype.hasOwnProperty.call(input, 'altFa') ? validateMediaAlt(input.altFa, 'fa') : undefined,
    revision: validatePositiveInteger(input.revision, 'Revision', Number.MAX_SAFE_INTEGER)
  };
}

function validateAssetIdList(value, label, max) {
  if (!Array.isArray(value) || value.length > max) throw new HttpError(400, label + ' must be a short list');
  const ids = value.map((item) => {
    if (typeof item !== 'string' || !MEDIA_ASSET_ID.test(item)) throw new HttpError(400, label + ' contains an invalid id');
    return item;
  });
  if (new Set(ids).size !== ids.length) throw new HttpError(400, label + ' repeats the same image');
  return ids;
}

// The whole image set of one artwork in one request: main, cover, and the gallery in order. Null clears a slot and an
// omitted key leaves it alone; the store writes the resulting set in a single batch, so a half-applied reorder is
// never readable and a rejected asset id leaves the previous set intact.
export function validateProductMedia(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Artwork media must be an object');
  const keys = Object.keys(input);
  if (keys.some((key) => !['main', 'cover', 'gallery'].includes(key))) throw new HttpError(400, 'Artwork media contains unsupported fields');
  const single = (key) => {
    if (!Object.prototype.hasOwnProperty.call(input, key)) return undefined;
    if (input[key] === null || input[key] === '') return null;
    return validateAssetIdList([input[key]], 'Artwork ' + key, 1)[0];
  };
  const out = {};
  const main = single('main');
  const cover = single('cover');
  if (main !== undefined) out.main = main;
  if (cover !== undefined) out.cover = cover;
  if (Object.prototype.hasOwnProperty.call(input, 'gallery')) {
    out.gallery = input.gallery === null ? [] : validateAssetIdList(input.gallery, 'Artwork gallery', MEDIA_GALLERY_MAX);
  }
  if (Object.keys(out).length === 0) throw new HttpError(400, 'Artwork media names nothing to change');
  return out;
}

export function validateMediaFilters(searchParams) {
  const rawQuery = searchParams.get('q');
  const query = typeof rawQuery === 'string' ? rawQuery.trim().slice(0, 80) : '';
  const format = searchParams.get('format') || '';
  if (format && !MEDIA_FORMATS.includes(format)) throw new HttpError(400, 'Media format filter is invalid');
  const usage = searchParams.get('usage') || '';
  if (usage && !['attached', 'unused'].includes(usage)) throw new HttpError(400, 'Media usage filter is invalid');
  const slot = searchParams.get('slot') || '';
  if (slot && !MEDIA_SLOTS.includes(slot)) throw new HttpError(400, 'Media slot filter is invalid');
  const sort = searchParams.get('sort') || 'recent';
  if (!['recent', 'oldest', 'largest', 'label'].includes(sort)) throw new HttpError(400, 'Media sort is invalid');
  const limit = Number(searchParams.get('limit'));
  return {
    query,
    format: format || null,
    usage: usage || null,
    slot: slot || null,
    sort,
    limit: Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 200) : 100
  };
}

// Reading an image's real dimensions out of its own header instead of trusting a typed number. This is the check the
// local importer runs against files on disk, and it is the check a future upload route must run before it stores
// anything: the accepted list is four raster formats identified by magic bytes, so a script, an SVG (which can carry
// live markup), a document, or a file wearing a picture's extension with somebody else's contents is refused here
// rather than stored and served later. Null means "not positively identified, or not within the library's ceilings".
export function sniffImageHeader(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const at = (offset) => view.getUint8(offset);
  const text = (offset, length) => String.fromCharCode.apply(null, Array.from(bytes.subarray(offset, offset + length)));
  const u16 = (offset) => view.getUint16(offset);
  const u32 = (offset) => view.getUint32(offset);

  // PNG: the signature must be followed by an IHDR of its real declared length.
  if (at(0) === 0x89 && text(1, 3) === 'PNG' && at(4) === 0x0d && at(5) === 0x0a && at(6) === 0x1a && at(7) === 0x0a) {
    if (bytes.length < 24 || u32(8) !== 13 || text(12, 4) !== 'IHDR') return null;
    return withinLimits(u32(16), u32(20), 'png');
  }

  // JPEG: walk the marker segments until a start-of-frame carries the size. A truncated segment list returns null,
  // and an EXIF thumbnail is not mistaken for the picture because the first start-of-frame wins.
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (at(offset) !== 0xff) return null;
      const marker = at(offset + 1);
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
      const length = u16(offset + 2);
      if (length < 2 || offset + 2 + length > bytes.length) return null;
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
        return withinLimits(u16(offset + 7), u16(offset + 5), 'jpeg');
      }
      offset += 2 + length;
    }
    return null;
  }

  // WebP: the RIFF/WEBP envelope is not enough on its own; the payload kind decides how the size is encoded.
  if (text(0, 4) === 'RIFF' && text(8, 4) === 'WEBP') {
    const kind = text(12, 4);
    if (kind === 'VP8 ' && bytes.length >= 30 && at(23) === 0x9d && at(24) === 0x01 && at(25) === 0x2a) {
      // The lossy bitstream is little-endian, unlike the PNG and JPEG headers above it. Read big-endian here and a
      // 1024-pixel-wide picture reports as 4, so the declared size silently disagrees with the file.
      return withinLimits(view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff, 'webp');
    }
    if (kind === 'VP8L' && bytes.length >= 25 && at(20) === 0x2d) {
      const bits = view.getUint32(21, true);
      return withinLimits((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1, 'webp');
    }
    if (kind === 'VP8X' && bytes.length >= 30) {
      const width = 1 + at(24) + (at(25) << 8) + (at(26) << 16);
      const height = 1 + at(27) + (at(28) << 8) + (at(29) << 16);
      return withinLimits(width, height, 'webp');
    }
    return null;
  }

  // AVIF: an ISO base-media file that opens with an ftyp box naming an AVIF brand, with the size read out of an ispe
  // box. A file that carries no decodable ispe is refused rather than trusted.
  if (bytes.length >= 12 && text(4, 4) === 'ftyp' && (text(8, 4) === 'avif' || text(8, 4) === 'avis')) {
    for (let offset = 0; offset + 16 <= bytes.length; offset += 1) {
      if (text(offset, 4) !== 'ispe') continue;
      const found = withinLimits(u32(offset + 8), u32(offset + 12), 'avif');
      if (found) return found;
    }
    return null;
  }

  return null;
}

function withinLimits(width, height, format) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)) return null;
  if (width < 1 || height < 1 || width > MEDIA_MAX_EDGE || height > MEDIA_MAX_EDGE) return null;
  if (width * height > MEDIA_MAX_PIXELS) return null;
  return { format, width, height };
}
