import { audit } from './audit.js';
import { HttpError } from './validation.js';
import {
  assetDetail, deleteAsset, importAssets, listAssets, listLinks, mediaStatus, productMedia,
  readDeleteGuard, setProductMedia, updateAssetMetadata
} from './media-store.js';
import { validateMediaAssetId } from './media-schema.js';

// HTTP surface for the media library (Phase E4). Request shape, access control and audit only; the rules live in
// media-store.js and in migration 0021.
//
// This is an Owner-side surface. It inherits handleAdmin's session, Origin and CSRF checks, so every route below is
// authenticated before it is reached, and none of it is exposed to a customer or to the public site. There is no
// deliberately absent route: file contents. Until the Owner selects and provisions a byte backend
// (docs/media-storage-platform-review.md), the library describes images, attaches them to artworks, and reports that
// it cannot serve them — it never accepts an upload, because accepting bytes with nowhere to put them is how a library
// starts lying about what it holds.

const ASSET_ROUTE = /^\/assets\/([A-Za-z0-9_-]{1,80})$/;
const PRODUCT_ROUTE = /^\/products\/([A-Za-z0-9_-]{1,80})$/;
const DETACH_ROUTE = /^\/assets\/([A-Za-z0-9_-]{1,80})\/detach$/;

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
