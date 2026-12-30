// Persistence and read-models for the media library (Phase E4). Three rules hold this module together.
//
// First: metadata only. An asset row describes a file that lives somewhere else, and the object key is derived from
// the digest, so no caller of any of these functions can name a path or a bucket. The byte question is answered by the
// registered backend (worker/src/media/registry.js) and reported honestly; nothing here reads or writes contents.
//
// Second: the important rules are enforced by worker/migrations/store/0021_media_library.sql and translated here, not
// re-implemented here and trusted. The checks below exist to answer with a useful message before a write is
// attempted; the triggers exist so that a code path this file does not know about still cannot re-point an asset at
// different bytes, back-stamp it, rewrite a link in place, or drop a row an artwork is using.
//
// Third: a database without migration 0021 is a real state, the same way 0019 is for the studio. Admin reads report it
// as 503 naming the file. Nothing here is reachable from the public site, and nothing here changes what the live site
// renders: the three generative plates remain the artwork image model until the Owner decides otherwise.
import { randomToken } from './security.js';
import { HttpError } from './validation.js';
import {
  MEDIA_GALLERY_MAX, MEDIA_MAX_BYTES, mediaObjectKey, validateMediaAssetId, validateMediaFilters,
  validateMediaImport, validateMediaMetadata, validateProductMedia
} from './media-schema.js';
import { getMediaBackend } from './media/registry.js';

const MEDIA_UNAVAILABLE = 'Media storage is unavailable; migration 0021_media_library.sql has not been applied';
const MEDIA_NO_BACKEND = 'Media import is unavailable: no media backend is selected, and no byte storage has been authorized';
const LIST_LIMIT = 200;

const INTEGRITY_CONFLICTS = [
  [/UNIQUE constraint failed: media_assets\.sha256/i, 'That file is already in the library'],
  [/UNIQUE constraint failed: media_assets\.object_key/i, 'That object key is already filed'],
  [/media object key is the digest/i, 'A media object key must be the digest of the bytes it names'],
  [/file a media asset describes cannot be rewritten/i, 'The file an asset describes cannot be rewritten; file the new image instead'],
  [/media asset still attached to an artwork/i, 'This image is still attached to an artwork'],
  [/media asset update advances its revision/i, 'Another window changed this image first'],
  [/media asset cannot be back-stamped/i, 'An image cannot be dated before it was filed'],
  [/cannot be updated before it was added/i, 'An image cannot be dated before it was filed'],
  [/UNIQUE constraint failed: media_product_links\.product_id, media_product_links\.asset_id/i, 'That image is already used by this artwork'],
  [/media_product_links_single_main/i, 'An artwork already has a main image'],
  [/media_product_links_single_cover/i, 'An artwork already has a cover image'],
  [/media_product_links_gallery_order/i, 'Two gallery images claim the same position'],
  [/artwork image link is replaced/i, 'An artwork image link is replaced rather than rewritten'],
  [/only gallery images carry a position/i, 'Only gallery images carry a position'],
  [/FOREIGN KEY constraint failed/i, 'That artwork or image is not in the database']
];

function translate(error) {
  if (error instanceof HttpError) return error;
  const text = String((error && error.message) || '');
  for (const [pattern, message] of INTEGRITY_CONFLICTS) {
    if (pattern.test(text)) return new HttpError(409, message);
  }
  return error;
}

function must(condition, status, message) {
  if (!condition) throw new HttpError(status, message);
  return condition;
}

function isMissingMediaTable(error) {
  return /no such table/i.test(String((error && error.message) || ''));
}

function requireMedia(error) {
  if (isMissingMediaTable(error)) throw new HttpError(503, MEDIA_UNAVAILABLE);
  throw error;
}

const newAssetId = () => 'med-' + randomToken(10);
const newLinkId = () => 'medl-' + randomToken(10);

// The LIKE wildcards are escaped and the clause declares its escape character, so searching for a label that contains
// an underscore matches that label instead of any single character.
function likeNeedle(value) {
  return '%' + String(value).replace(/[\\%_]/g, (match) => '\\' + match) + '%';
}

function shapeAsset(row) {
  return {
    id: row.id,
    label: row.label,
    altEn: row.alt_en || null,
    altFa: row.alt_fa || null,
    format: row.format,
    byteLength: Number(row.byte_length),
    width: Number(row.width_px),
    height: Number(row.height_px),
    digest: row.sha256,
    objectKey: row.object_key,
    addedAt: Number(row.added_at),
    updatedAt: Number(row.updated_at),
    revision: Number(row.revision),
    uses: Number(row.use_count) || 0,
    slots: typeof row.slots === 'string' && row.slots ? row.slots.split(',') : [],
    galleryCount: Number(row.gallery_count) || 0
  };
}

function shapeLink(row) {
  return {
    id: row.id,
    assetId: row.asset_id,
    productId: row.product_id,
    slot: row.slot,
    position: Number(row.position) || 0,
    label: row.label,
    format: row.format,
    width: Number(row.width_px),
    height: Number(row.height_px),
    byteLength: Number(row.byte_length),
    digest: row.sha256,
    objectKey: row.object_key,
    productTitle: row.product_title,
    productSlug: row.product_slug
  };
}

// use_count is the dependency number the delete guard and the panel both report, and slots is what the library view
// needs to say "this image is a main image" without a second query per row.
const ASSET_SELECT = 'SELECT a.id, a.label, a.alt_en, a.alt_fa, a.format, a.byte_length, a.width_px, a.height_px,'
  + ' a.sha256, a.object_key, a.added_at, a.updated_at, a.revision,'
  + " (SELECT COUNT(*) FROM media_product_links l WHERE l.asset_id = a.id) AS use_count,"
  + " (SELECT COUNT(*) FROM media_product_links l WHERE l.asset_id = a.id AND l.slot = 'gallery') AS gallery_count,"
  + ' (SELECT group_concat(DISTINCT l.slot) FROM media_product_links l WHERE l.asset_id = a.id) AS slots'
  + ' FROM media_assets a';

const LINK_SELECT = 'SELECT l.id, l.asset_id, l.product_id, l.slot, l.position, a.label, a.format, a.width_px,'
  + ' a.height_px, a.byte_length, a.sha256, a.object_key, p.title AS product_title, p.slug AS product_slug'
  + ' FROM media_product_links l JOIN media_assets a ON a.id = l.asset_id JOIN products p ON p.id = l.product_id';

export async function listAssets(env, searchParams) {
  const filters = validateMediaFilters(searchParams || new URLSearchParams());
  const where = [];
  const params = [];
  if (filters.query) {
    where.push("(a.label LIKE ? ESCAPE '\\' OR a.alt_en LIKE ? ESCAPE '\\' OR a.alt_fa LIKE ? ESCAPE '\\' OR a.sha256 LIKE ? ESCAPE '\\')");
    const needle = likeNeedle(filters.query);
    params.push(needle, needle, needle, needle);
  }
  if (filters.format) { where.push('a.format = ?'); params.push(filters.format); }
  if (filters.usage === 'attached') where.push('EXISTS (SELECT 1 FROM media_product_links l WHERE l.asset_id = a.id)');
  if (filters.usage === 'unused') where.push('NOT EXISTS (SELECT 1 FROM media_product_links l WHERE l.asset_id = a.id)');
  if (filters.slot) {
    where.push('EXISTS (SELECT 1 FROM media_product_links l WHERE l.asset_id = a.id AND l.slot = ?)');
    params.push(filters.slot);
  }
  const order = filters.sort === 'oldest' ? 'a.added_at ASC, a.id ASC'
    : filters.sort === 'largest' ? 'a.byte_length DESC, a.added_at DESC'
      : filters.sort === 'label' ? 'a.label COLLATE NOCASE ASC, a.id ASC' : 'a.added_at DESC, a.id ASC';
  params.push(Math.min(filters.limit, LIST_LIMIT));
  let rows;
  try {
    const result = await env.DB.prepare(ASSET_SELECT + (where.length ? ' WHERE ' + where.join(' AND ') : '')
      + ' ORDER BY ' + order + ' LIMIT ?').bind(...params).all();
    rows = result.results || [];
  } catch (error) {
    requireMedia(error);
  }
  return rows.map(shapeAsset);
}

// One asset, with the artworks that name it. The dependency list is the panel's delete report, so it comes back on the
// same read the Owner is looking at rather than in a second request that could already be stale.
export async function assetDetail(env, rawId, backendName) {
  const id = validateMediaAssetId(rawId);
  let row;
  let uses;
  try {
    const found = await env.DB.prepare(ASSET_SELECT + ' WHERE a.id = ?').bind(id).first();
    must(found, 404, 'Media asset not found');
    const links = await env.DB.prepare(LINK_SELECT + ' WHERE l.asset_id = ? ORDER BY l.slot ASC, l.position ASC, p.title ASC')
      .bind(id).all();
    row = found;
    uses = (links.results || []).map(shapeLink);
  } catch (error) {
    requireMedia(error);
  }
  const asset = shapeAsset(row);
  const backend = getMediaBackend(backendName);
  return {
    asset,
    uses,
    delivery: backend
      ? Object.assign({}, backend.delivery(env, asset))
      : { available: false, backend: null, reason: MEDIA_NO_BACKEND + '.' }
  };
}

// The minimum a byte route needs: which row, and which derived key it is allowed to read. Nothing here is accepted
// back from a request, so the object a caller can fetch is always the one this row was filed under.
export async function assetLocator(env, rawId) {
  const id = validateMediaAssetId(rawId);
  let row;
  try {
    row = await env.DB.prepare('SELECT id, format, byte_length, sha256, object_key, revision FROM media_assets WHERE id = ?').bind(id).first();
    must(row, 404, 'Media asset not found');
  } catch (error) {
    requireMedia(error);
  }
  return {
    id: row.id,
    format: row.format,
    byteLength: Number(row.byte_length),
    digest: row.sha256,
    objectKey: row.object_key,
    revision: Number(row.revision)
  };
}

// A write needs a selected backend, and a backend that is not production-capable is refused outside local development.
// Both answers are 503 rather than 403: this is not a permission the Owner lacks, it is a component the deployment
// does not have, and the message names what has to be decided.
function requireImportBackend(env) {
  const backend = getMediaBackend(env && env.MEDIA_BACKEND);
  must(backend, 503, MEDIA_NO_BACKEND);
  must(backend.production === true || (env && env.ENVIRONMENT === 'local'), 503,
    'Media import needs a production-capable backend; ' + backend.key + ' is local-only');
  return backend;
}

// A backend that answers the delivery question is not necessarily one that can be handed bytes. Uploading needs the
// second thing as well, and the answer comes from the backend itself rather than from a name match.
export function requireByteBackend(env) {
  const backend = requireImportBackend(env);
  must(backend.acceptsBytes === true, 503,
    'The ' + backend.key + ' backend holds no bytes, so an upload has nowhere to go');
  return backend;
}

// Filing is idempotent by digest, which is what the UNIQUE constraint is for: requesting the same picture twice
// reports the row that already exists instead of describing the same bytes under a second label. The inserts are one
// batch, so a list cannot be half-filed.
export async function importAssets(env, input, { now = Date.now(), bytesStored = false } = {}) {
  const backend = requireImportBackend(env);
  // A backend that can hold files makes a description without bytes a lie, so metadata-only filing is refused once the
  // Owner selects one. media-api.js sets bytesStored only after the master is in the bucket, so the upload route is the
  // only way to file an asset then, and the row is always written second.
  must(bytesStored || backend.acceptsBytes !== true, 409,
    'The ' + backend.key + ' backend stores real files, so an image is filed by uploading it rather than by describing it');
  const { assets } = validateMediaImport(input);
  const digests = assets.map((asset) => asset.digest);
  let known;
  try {
    const found = await env.DB.prepare(ASSET_SELECT + ' WHERE a.sha256 IN (' + digests.map(() => '?').join(', ') + ')')
      .bind(...digests).all();
    known = new Map((found.results || []).map((row) => [row.sha256, shapeAsset(row)]));
  } catch (error) {
    requireMedia(error);
  }
  const existing = digests.filter((digest) => known.has(digest)).map((digest) => known.get(digest));
  const fresh = assets.filter((asset) => !known.has(asset.digest));
  const ids = new Map();
  if (fresh.length) {
    const statements = fresh.map((asset) => {
      const id = newAssetId();
      ids.set(asset.digest, id);
      return env.DB.prepare('INSERT INTO media_assets(id, label, alt_en, alt_fa, format, byte_length, width_px, height_px,'
        + ' sha256, object_key, added_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)')
        .bind(id, asset.label, asset.altEn, asset.altFa, asset.format, asset.byteLength, asset.width, asset.height,
          asset.digest, mediaObjectKey(asset.digest, asset.format), now, now);
    });
    try {
      await env.DB.batch(statements);
    } catch (error) {
      // A digest that arrived between the read and the batch is the same file, so it is reported rather than raised.
      if (!/UNIQUE constraint failed: media_assets\.sha256/i.test(String((error && error.message) || ''))) throw translate(error);
      const raced = await env.DB.prepare(ASSET_SELECT + ' WHERE a.sha256 IN (' + digests.map(() => '?').join(', ') + ')')
        .bind(...digests).all();
      for (const row of raced.results || []) if (!known.has(row.sha256)) existing.push(shapeAsset(row));
    }
  }
  const created = [];
  for (const asset of fresh) {
    const row = await env.DB.prepare(ASSET_SELECT + ' WHERE a.id = ?').bind(ids.get(asset.digest)).first();
    if (row) created.push(shapeAsset(row));
  }
  return { created, existing, imported: created.length + existing.length };
}

export async function updateAssetMetadata(env, rawId, input, { now = Date.now() } = {}) {
  const id = validateMediaAssetId(rawId);
  const fields = validateMediaMetadata(input);
  let row;
  try {
    row = await env.DB.prepare(ASSET_SELECT + ' WHERE a.id = ?').bind(id).first();
    must(row, 404, 'Media asset not found');
    must(Number(row.revision) === fields.revision, 409, 'Another window changed this image first');
    const label = fields.label === null ? row.label : fields.label;
    const altEn = fields.altEn === undefined ? row.alt_en : fields.altEn;
    const altFa = fields.altFa === undefined ? row.alt_fa : fields.altFa;
    const moment = Math.max(now, Number(row.updated_at) || 0);
    const result = await env.DB.prepare('UPDATE media_assets SET label = ?, alt_en = ?, alt_fa = ?, updated_at = ?, revision = revision + 1 WHERE id = ?')
      .bind(label, altEn, altFa, moment, id).run();
    must(result && result.meta && result.meta.changes === 1, 409, 'Another window changed this image first');
  } catch (error) {
    requireMedia(error);
  }
  const stored = await env.DB.prepare(ASSET_SELECT + ' WHERE a.id = ?').bind(id).first();
  must(stored, 500, 'The image was changed but could not be read back');
  return { asset: shapeAsset(stored), previousRevision: Number(row.revision) };
}

// Safe delete. While an artwork names the asset the answer is the dependency list, because the Owner's next action is
// to detach those works deliberately rather than discover afterwards that a slot went empty. Once nothing refers to
// the row, the description can go. This phase never deletes bytes: that is the backend's decision, and no backend
// holds any.
export async function readDeleteGuard(env, rawId) {
  const id = validateMediaAssetId(rawId);
  let row;
  let links;
  try {
    row = await env.DB.prepare(ASSET_SELECT + ' WHERE a.id = ?').bind(id).first();
    if (row) {
      const found = await env.DB.prepare(LINK_SELECT + ' WHERE l.asset_id = ? ORDER BY l.slot ASC, l.position ASC')
        .bind(id).all();
      links = found.results || [];
    }
  } catch (error) {
    requireMedia(error);
  }
  return { found: Boolean(row), dependencies: row ? links.map(shapeLink) : [] };
}

export async function deleteAsset(env, rawId, dependencies) {
  const id = validateMediaAssetId(rawId);
  const blocker = dependencies || (await readDeleteGuard(env, id)).dependencies;
  must(blocker.length === 0, 409, 'This image is still attached to an artwork');
  try {
    await env.DB.prepare('DELETE FROM media_assets WHERE id = ?').bind(id).run();
  } catch (error) {
    throw translate(error);
  }
  const gone = await env.DB.prepare('SELECT id FROM media_assets WHERE id = ?').bind(id).first();
  must(!gone, 500, 'The image is still filed after the removal');
  return { id, removed: true };
}

export async function productMedia(env, productId) {
  let rows;
  try {
    const result = await env.DB.prepare(LINK_SELECT + " WHERE l.product_id = ? ORDER BY CASE l.slot WHEN 'main' THEN 0"
      + " WHEN 'cover' THEN 1 ELSE 2 END ASC, l.position ASC").bind(String(productId)).all();
    rows = result.results || [];
  } catch (error) {
    requireMedia(error);
  }
  const links = rows.map(shapeLink);
  return {
    main: links.find((link) => link.slot === 'main') || null,
    cover: links.find((link) => link.slot === 'cover') || null,
    gallery: links.filter((link) => link.slot === 'gallery').sort((left, right) => left.position - right.position)
  };
}

// The panel needs every link to draw usage against the artwork list. One query, capped, because fetching per artwork
// would turn a library view into a hundred requests.
export async function listLinks(env, limit = 500) {
  let rows;
  try {
    const result = await env.DB.prepare(LINK_SELECT + ' ORDER BY l.product_id ASC, l.slot ASC, l.position ASC LIMIT ?')
      .bind(Math.min(Math.max(Number(limit) || 1, 1), 1000)).all();
    rows = result.results || [];
  } catch (error) {
    requireMedia(error);
  }
  return rows.map(shapeLink);
}

// Setting the image set of one artwork. Every named asset must exist, the gallery is renumbered densely from zero, and
// the change is one batch, so the partial states the database forbids — two main images, a half-written reorder, an
// asset attached twice — are never observable. Slots the request does not mention keep their rows.
export async function setProductMedia(env, productId, input) {
  const id = String(productId || '');
  const changes = validateProductMedia(input);
  must(/^[A-Za-z0-9_-]{1,80}$/.test(id), 404, 'Product not found');
  const named = Array.from(new Set([changes.main, changes.cover, ...(changes.gallery || [])].filter(Boolean)));
  try {
    const product = await env.DB.prepare('SELECT id, title FROM products WHERE id = ?').bind(id).first();
    must(product, 404, 'Product not found');
    if (named.length) {
      const found = await env.DB.prepare('SELECT id FROM media_assets WHERE id IN (' + named.map(() => '?').join(', ') + ')')
        .bind(...named).all();
      const have = new Set((found.results || []).map((row) => row.id));
      const missing = named.filter((assetId) => !have.has(assetId));
      must(missing.length === 0, 404, 'This image is not in the library: ' + missing.join(', '));
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    requireMedia(error);
  }

  const now = Date.now();
  const statements = [];
  const single = (slot, assetId) => {
    statements.push(env.DB.prepare('DELETE FROM media_product_links WHERE product_id = ? AND slot = ?').bind(id, slot));
    if (assetId) {
      statements.push(env.DB.prepare('INSERT INTO media_product_links(id, asset_id, product_id, slot, position, created_at)'
        + " VALUES (?, ?, ?, ?, 0, ?)").bind(newLinkId(), assetId, id, slot, now));
    }
  };
  if (Object.prototype.hasOwnProperty.call(changes, 'main')) single('main', changes.main);
  if (Object.prototype.hasOwnProperty.call(changes, 'cover')) single('cover', changes.cover);
  if (Object.prototype.hasOwnProperty.call(changes, 'gallery')) {
    must(changes.gallery.length <= MEDIA_GALLERY_MAX, 400, 'The gallery holds at most ' + MEDIA_GALLERY_MAX + ' images');
    statements.push(env.DB.prepare("DELETE FROM media_product_links WHERE product_id = ? AND slot = 'gallery'").bind(id));
    changes.gallery.forEach((assetId, position) => {
      statements.push(env.DB.prepare('INSERT INTO media_product_links(id, asset_id, product_id, slot, position, created_at)'
        + ' VALUES (?, ?, ?, ?, ?, ?)').bind(newLinkId(), assetId, id, 'gallery', position, now));
    });
  }

  try {
    await env.DB.batch(statements);
  } catch (error) {
    // A rejected replacement leaves nothing written, because SQLite runs a batch as one transaction: what the next read
    // returns is still the previous set. Only the database's own reason is reported, in the panel's vocabulary.
    throw translate(error);
  }
  return { productId: id, media: await productMedia(env, id) };
}

export async function mediaCounts(env) {
  let row;
  try {
    row = await env.DB.prepare('SELECT (SELECT COUNT(*) FROM media_assets) AS assets,'
      + ' (SELECT COALESCE(SUM(byte_length), 0) FROM media_assets) AS bytes,'
      + ' (SELECT COUNT(*) FROM media_assets a WHERE EXISTS (SELECT 1 FROM media_product_links l WHERE l.asset_id = a.id)) AS attached,'
      + ' (SELECT COUNT(*) FROM media_product_links) AS links').first();
  } catch (error) {
    if (isMissingMediaTable(error)) {
      return { available: false, assets: 0, bytes: 0, attached: 0, detached: 0, links: 0, error: MEDIA_UNAVAILABLE };
    }
    throw error;
  }
  const assets = Number(row && row.assets) || 0;
  const attached = Number(row && row.attached) || 0;
  return {
    available: true,
    assets,
    bytes: Number(row && row.bytes) || 0,
    attached,
    detached: Math.max(0, assets - attached),
    links: Number(row && row.links) || 0
  };
}

// What the panel says about the library itself: is it installed, is a backend selected, and can that backend do the
// one thing a library is for. Every field is a fact the Owner can act on, and the reason comes from the backend
// rather than being invented in the browser.
export async function mediaStatus(env) {
  const backend = getMediaBackend(env && env.MEDIA_BACKEND);
  const delivery = backend ? Object.assign({}, backend.delivery(env, {})) : null;
  const counts = await mediaCounts(env);
  return {
    installed: counts.available,
    backend: backend ? backend.key : null,
    backendProduction: backend ? backend.production === true : false,
    writable: Boolean(backend) && (backend.production === true || (Boolean(env) && env.ENVIRONMENT === 'local')),
    servesBytes: Boolean(delivery) && delivery.available === true,
    reason: delivery ? String(delivery.reason || '') : (counts.available ? MEDIA_NO_BACKEND : counts.error),
    // The ceiling the upload route will enforce, stated by the server rather than duplicated in the panel: an admin
    // form that refuses a file at its own copy of the limit drifts silently the day the constant changes.
    maxBytes: MEDIA_MAX_BYTES,
    counts
  };
}
