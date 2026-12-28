import { audit } from './audit.js';
import { HttpError } from './validation.js';
import {
  assetLocator, assetDetail, deleteAsset, importAssets, listAssets, listLinks, mediaStatus, productMedia,
  readDeleteGuard, requireByteBackend, setProductMedia, updateAssetMetadata
} from './media-store.js';
import { MEDIA_MAX_BYTES, validateMediaAssetId, validateMediaImport } from './media-schema.js';
import { hasMediaBucket, inspectMediaBytes, putMediaMaster, readMediaMaster } from './media/r2.js';
import { getMediaBackend } from './media/registry.js';

// HTTP surface for the media library (Phase E4). Request shape, access control and audit only; the rules live in
// media-store.js and in migration 0021.
//
// This is an Owner-side surface. It inherits handleAdmin's session, Origin and CSRF checks, so every route below is
// authenticated before it is reached, and none of it is exposed to a customer or to the public site.
//
// File contents are here because the Owner selected a backend that holds them (docs/media-storage-platform-review.md,
// r2 on 2026-12-28). They stay on the authenticated surface: a master is read through the same session that filed it,
// so an unguessable-but-deterministic digest key is never the only thing standing between a private picture and the
// internet. An upload is validated from its own bytes before anything is written, and the object is stored before the
// row that points at it.

const ASSET_ROUTE = /^\/assets\/([A-Za-z0-9_-]{1,80})$/;
const BYTES_ROUTE = /^\/assets\/([A-Za-z0-9_-]{1,80})\/bytes$/;
const PRODUCT_ROUTE = /^\/products\/([A-Za-z0-9_-]{1,80})$/;
const DETACH_ROUTE = /^\/assets\/([A-Za-z0-9_-]{1,80})\/detach$/;
const UPLOAD_FIELDS = ['file', 'label', 'altEn', 'altFa'];
// The multipart envelope adds a boundary, headers and a terminator around the file, so the declared-body ceiling is the
// library ceiling plus room for that framing.
const UPLOAD_FRAMING = 64 * 1024;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

async function readJson(request, maxBytes = 16 * 1024) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') || '')) throw new HttpError(415, 'Content-Type must be application/json');
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) throw new HttpError(413, 'Request body is too large');
  let body;
  try { body = JSON.parse(text); } catch (_) { throw new HttpError(400, 'Request body is invalid JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Request body must be an object');
  return body;
}

async function readUpload(request) {
  const type = request.headers.get('Content-Type') || '';
  if (!/^multipart\/form-data(?:\s*;|$)/i.test(type)) throw new HttpError(415, 'Media upload body must be multipart/form-data');
  const declared = Number(request.headers.get('Content-Length') || '0');
  if (Number.isSafeInteger(declared) && declared > MEDIA_MAX_BYTES + UPLOAD_FRAMING) {
    throw new HttpError(413, 'Media upload is larger than the library accepts');
  }
  let form;
  try { form = await request.formData(); } catch (_) { throw new HttpError(400, 'Media upload body is not readable as a form'); }
  for (const name of form.keys()) {
    if (!UPLOAD_FIELDS.includes(name)) throw new HttpError(400, 'Media upload contains unsupported fields');
  }
  const file = form.get('file');
  if (!file || typeof file.arrayBuffer !== 'function') throw new HttpError(400, 'Media upload must carry a file');
  const text = (name) => {
    const value = form.get(name);
    if (value === null) return null;
    if (typeof value !== 'string') throw new HttpError(400, 'Media upload field ' + name + ' must be text');
    return value;
  };
  // One buffer, read whole: the digest and the header check both need every byte, so a partial-body accept is not a
  // saving here — it is a file this library would have to describe without having seen.
  return { bytes: new Uint8Array(await file.arrayBuffer()), label: text('label'), altEn: text('altEn'), altFa: text('altFa') };
}

function byteEtag(digest) {
  return '"' + String(digest) + '"';
}

export async function handleAdminMedia(request, env, url) {
  const method = request.method;
  const path = url.pathname.slice('/api/admin/media'.length);

  if (method === 'GET' && path === '/status') return json(await mediaStatus(env));
  if (method === 'GET' && path === '/assets') return json({ assets: await listAssets(env, url.searchParams) });
  if (method === 'POST' && path === '/assets') {
    const result = await importAssets(env, await readJson(request));
    // One audit line per image actually filed, with the opaque row id and nothing else: the label and the digest are
    // not audit data, and a replay that filed nothing writes nothing.
    for (const asset of result.created) await audit(env, 'media.import', 'media', asset.id);
    return json(result, result.created.length ? 201 : 200);
  }
  if (method === 'GET' && path === '/links') return json({ links: await listLinks(env) });

  if (method === 'POST' && path === '/upload') {
    requireByteBackend(env);
    if (!hasMediaBucket(env)) {
      return json({ error: 'Media storage is unavailable: the r2 backend is selected but no bucket is bound as MEDIA_BUCKET' }, 503);
    }
    const upload = await readUpload(request);
    const facts = await inspectMediaBytes(upload.bytes);
    const described = {
      label: upload.label, altEn: upload.altEn, altFa: upload.altFa,
      format: facts.format, byteLength: facts.byteLength, width: facts.width, height: facts.height, digest: facts.digest
    };
    // The description is validated before the bucket is written, so a missing label cannot leave an object behind that
    // no row points at. The validated form is discarded: importAssets validates the same fields again, and the store —
    // not a caller — is what derives the key it stores.
    validateMediaImport({ confirm: true, items: [described] });
    const put = await putMediaMaster(env, facts, upload.bytes);
    const result = await importAssets(env, { confirm: true, items: [described] }, { bytesStored: true });
    for (const asset of result.created) await audit(env, 'media.import', 'media', asset.id);
    return json(Object.assign({ stored: put.stored }, result), result.created.length ? 201 : 200);
  }

  const bytesMatch = BYTES_ROUTE.exec(path);
  if (bytesMatch && (method === 'GET' || method === 'HEAD')) {
    const asset = await assetLocator(env, validateMediaAssetId(bytesMatch[1]));
    const backend = getMediaBackend(env && env.MEDIA_BACKEND);
    if (!backend || backend.acceptsBytes !== true) {
      return json({ error: 'This media backend holds no bytes, so nothing can be read for this image', delivery: backend ? backend.delivery(env, asset) : null }, 503);
    }
    const etag = byteEtag(asset.digest);
    if (method === 'GET' && (request.headers.get('If-None-Match') || '') === etag) {
      return new Response(null, { status: 304, headers: { ETag: etag, 'Cache-Control': 'private, max-age=3600, must-revalidate' } });
    }
    const master = await readMediaMaster(env, asset.objectKey);
    if (!master) {
      // A row whose object is gone is a real state (an object deleted outside this library). The library says so
      // instead of serving an empty image or pretending the row never existed.
      return json({ error: 'The stored file for this image is missing from the bucket', objectKey: asset.objectKey }, 404);
    }
    return new Response(method === 'HEAD' ? null : master.body, {
      status: 200,
      headers: {
        'Content-Type': master.contentType || 'application/octet-stream',
        'Content-Length': String(asset.byteLength),
        'ETag': etag,
        // private: this is an authenticated Owner surface, and a shared cache must not hold the bytes.
        'Cache-Control': 'private, max-age=3600, must-revalidate',
        'X-Content-Type-Options': 'nosniff',
        'Vary': 'Cookie'
      }
    });
  }

  const assetMatch = ASSET_ROUTE.exec(path);
  if (assetMatch) {
    const id = validateMediaAssetId(assetMatch[1]);
    if (method === 'GET') return json(await assetDetail(env, id, env.MEDIA_BACKEND));
    if (method === 'PUT') {
      const result = await updateAssetMetadata(env, id, await readJson(request, 8 * 1024));
      await audit(env, 'media.update', 'media', id);
      return json(result);
    }
    if (method === 'DELETE') {
      const guard = await readDeleteGuard(env, id);
      if (!guard.found) return json({ error: 'Not found' }, 404);
      if (guard.dependencies.length) {
        // The refusal carries the dependency rows so the panel can name the artworks instead of showing one error
        // string; the Owner then detaches on purpose, and the delete becomes a second, informed action.
        return json({ error: 'This image is still attached to an artwork', dependencies: guard.dependencies }, 409);
      }
      const removed = await deleteAsset(env, id, guard.dependencies);
      await audit(env, 'media.delete', 'media', id);
      return json(removed);
    }
  }

  const detachMatch = DETACH_ROUTE.exec(path);
  if (detachMatch && method === 'POST') {
    const id = validateMediaAssetId(detachMatch[1]);
    const guard = await readDeleteGuard(env, id);
    if (!guard.found) return json({ error: 'Not found' }, 404);
    if (!guard.dependencies.length) return json({ detached: 0, products: [] });
    // Detaching goes through the same replacement path the panel uses, one artwork at a time, so the one-way rules in
    // 0021 apply to every way a link can disappear and there is no second, weaker delete route.
    const products = Array.from(new Set(guard.dependencies.map((link) => link.productId)));
    for (const productId of products) {
      const current = await productMedia(env, productId);
      const gallery = (current.gallery || []).filter((link) => link.assetId !== id).map((link) => link.assetId);
      const changes = {};
      if (current.main && current.main.assetId === id) changes.main = null;
      if (current.cover && current.cover.assetId === id) changes.cover = null;
      if (gallery.length !== (current.gallery || []).length) changes.gallery = gallery;
      if (Object.keys(changes).length) {
        await setProductMedia(env, productId, changes);
        await audit(env, 'media.detach', 'media', id);
      }
    }
    return json({ detached: guard.dependencies.length, products });
  }

  const productMatch = PRODUCT_ROUTE.exec(path);
  if (productMatch) {
    const productId = productMatch[1];
    if (method === 'GET') return json({ productId, media: await productMedia(env, productId) });
    if (method === 'PUT') {
      const result = await setProductMedia(env, productId, await readJson(request, 8 * 1024));
      // The audited entity is the artwork, because that is whose visible state changed. Which images were chosen is
      // recorded in the link rows, not duplicated into the audit log.
      await audit(env, 'media.attach', 'media', productId);
      return json(result);
    }
  }

  throw new HttpError(404, 'Not found');
}
