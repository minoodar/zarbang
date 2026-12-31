// Cloudflare Pages output worker — the delivery-level gate for Managed Site Mode.
//
// Pages runs this module before it answers from the bundle (its presence is what puts a Pages project into Advanced
// Mode), so it is the only place `coming_soon` can hold against a visitor or a crawler that never executes the page
// script. Three rules make it safe to stand in front of the whole public origin:
//   1. It can only ever reduce what a page-shaped URL delivers, and it never rewrites a real file. A stylesheet, a
//      script, an image, robots.txt or sitemap.xml is returned exactly as the bundle holds it, so the notice renders
//      and the crawl policy stays mode-independent.
//   2. The published site keeps its shape: in the default `full_site` mode the response for `/` and for an unmatched
//      path is the same document Pages returns today, with the same status.
//   3. Every doubt falls back to the published bundle: an unreachable API, a slow probe, a non-2xx answer, a
//      malformed body or a missing notice document all serve the full site, which is how the site behaved before the
//      setting existed. Deleting this file from the Pages output restores the previous delivery model with no change.
// The Worker on api.zarbang.ir owns /login/, /admin/ and every API; nothing here can gate or expose them. The one
// exception this gate serves is /terms/, answered from the copy the Pages build takes out of the Worker's asset
// directory: the rules a visitor is asked to read have to be readable while the shop is closed, and that copy is the
// draft the notice links to — never a published, consented version, which stays the Worker's to serve from the store.

const DEFAULT_API_ORIGIN = 'https://api.zarbang.ir';
const STATUS_PATH = '/api/public/status';
const CLOSED_MODE = 'coming_soon';
const ENTRY_PATHS = new Set(['/', '/index.html']);
const NOTICE_ASSET = '/coming-soon.html';
const NOTICE_ALIASES = new Set([NOTICE_ASSET, '/coming-soon']);
// The draft Terms document is served in every mode, from one canonical URL. An alias carries the canonical target so a
// crawler never holds two addresses for one legal document, and the document itself is a bundle file that the mode
// probe must not be able to replace with the notice.
const TERMS_CANONICAL = '/terms/';
const TERMS_ALIASES = new Map([['/terms', TERMS_CANONICAL], ['/terms/index.html', TERMS_CANONICAL]]);
const TERMS_ASSET = '/terms/index.html';
const MODE_CACHE_MS = 15000;
const MODE_FAIL_CACHE_MS = 5000;
const MODE_PROBE_MS = 400;

// Memoised per isolate and keyed by the status URL, so a preview deployment or a test never reads another origin's
// answer. A good answer is kept for the window the status endpoint advertises; a failed probe is remembered for less
// time, so a switch still lands as soon as the API is reachable again.
const modeCache = new Map();

function statusUrl(env) {
  const configured = (env && env.ZARBANG_API_ORIGIN) || DEFAULT_API_ORIGIN;
  return String(configured).replace(/\/+$/, '') + STATUS_PATH;
}

async function probeMode(env) {
  const url = statusUrl(env);
  const hit = modeCache.get(url);
  if (hit && hit.expiresAt > Date.now()) return hit.mode;
  let mode = null;
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'zarbang-pages-edge/1' },
      signal: AbortSignal.timeout(MODE_PROBE_MS)
    });
    if (response && response.ok) {
      const payload = await response.json();
      // Only the exact closed value changes what is delivered; an unknown mode or a foreign body keeps the site open.
      mode = payload && payload.siteMode === CLOSED_MODE ? CLOSED_MODE : 'full_site';
    }
  } catch (_) {
    mode = null;
  }
  const resolved = mode || 'full_site';
  modeCache.set(url, { mode: resolved, expiresAt: Date.now() + (mode ? MODE_CACHE_MS : MODE_FAIL_CACHE_MS) });
  return resolved;
}

// Both gated documents are a different file than the URL they are served from, so only the headers that describe this
// response are set: no ETag or Last-Modified from another path may be reused. The cache policy is the one header that
// differs, because only the notice depends on the mode.
const NOTICE_CACHE = 'no-store';
// The draft Terms page answers the same bytes in every mode, so it keeps the policy the bundle already gives its own
// files. An uncached legal page makes every visit pull the whole document from the origin, and a path that drops
// mid-transfer then shows the visitor an empty page instead of the copy the edge already holds.
const LEGAL_CACHE = 'public, max-age=14400, must-revalidate';

async function serveDocument(request, env, assetPath, cacheControl) {
  const asset = await env.ASSETS.fetch(new Request(new URL(assetPath, request.url), { method: 'GET', headers: { Accept: 'text/html' } }));
  if (!asset || asset.status !== 200) return null;
  const headers = new Headers();
  headers.set('Content-Type', asset.headers.get('Content-Type') || 'text/html; charset=utf-8');
  headers.set('Cache-Control', cacheControl);
  // "noindex" keeps an intentionally incomplete page out of the results; "follow" keeps the links on the notice —
  // Void Galaxy, the extension, the draft Terms, and the owner's own login entry — crawlable in either mode.
  headers.set('X-Robots-Tag', 'noindex, follow');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Frame-Options', 'DENY');
  return new Response(request.method === 'HEAD' ? null : await asset.arrayBuffer(), { status: 200, headers });
}

async function serveNotice(request, env) {
  return serveDocument(request, env, NOTICE_ASSET, NOTICE_CACHE);
}

// Pages answers a path that matches no file with the site document at 200 text/html, so status alone never proves a
// file exists. Only a successful non-HTML asset response is a real bundle file, together with the 304 that answers a
// validator for a file the browser already holds; HTML from any other path is the fallback the gate must own together
// with the entry paths.
function isRealAsset(response, request) {
  if (!response) return false;
  // A 304 is the exception, and it is the common case on a second page view: every stored asset carries a validator, so
  // a browser revalidates the stylesheet, the script and the font before it re-downloads them, and the answer is a 304
  // with no body and therefore no Content-Type to read. The file exists, so the bundle's own answer is handed back;
  // treating it as a miss turns every reload into a 404 for exactly the files that make the page render.
  if (response.status === 304) return hasValidator(request);
  if (response.status !== 200 && response.status !== 206) return false;
  const type = (response.headers.get('Content-Type') || '').toLowerCase();
  return !type.includes('text/html') && !type.includes('application/xhtml+xml');
}

// Only a request that carried a validator can earn a 304, so an answer of 304 to a plain fetch is still read as the
// missing file it is.
function hasValidator(request) {
  return Boolean(request && (request.headers.get('If-None-Match') || request.headers.get('If-Modified-Since')));
}

// Pages answers a path that matches no file with the site document (verified on the live origin: /deep-link-xyz,
// /favicon.ico and /missing-file.html all return 200 text/html). The gate has to own that fallback as well, or a
// crawler that guesses a URL receives the catalog markup while the shop is closed.
async function serveIndex(request, env) {
  const asset = await env.ASSETS.fetch(new Request(new URL('/', request.url), { method: 'GET', headers: { Accept: 'text/html' } }));
  if (!asset || asset.status !== 200) return null;
  const headers = new Headers();
  headers.set('Content-Type', asset.headers.get('Content-Type') || 'text/html; charset=utf-8');
  return new Response(request.method === 'HEAD' ? null : await asset.arrayBuffer(), { status: 200, headers });
}

// The document fallback is for URLs a visitor could read, not for files. A path whose last segment carries a
// non-document extension names an asset — an icon, a font, a stylesheet, a script — and answering it with the site
// document serves HTML under a name whose type says otherwise. Those paths get a plain miss in both modes.
const DOCUMENT_SUFFIXES = new Set(['.html', '.htm', '.xhtml']);

function isAssetPath(pathname) {
  const name = pathname.slice(pathname.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  if (dot < 1) return false;
  return !DOCUMENT_SUFFIXES.has(name.slice(dot).toLowerCase());
}

function assetMiss(request) {
  const headers = new Headers();
  headers.set('Content-Type', 'text/plain; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Robots-Tag', 'noindex, follow');
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(request.method === 'HEAD' ? null : 'not found', { status: 404, headers });
}

export default {
  async fetch(request, env) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return env.ASSETS.fetch(request);
    const path = new URL(request.url).pathname;
    // The notice is not a second public address: it is the body the page-shaped URLs are answered with, and the only
    // way to reach it directly is a redirect to the site root, so no crawler ever finds two URLs for one document.
    if (NOTICE_ALIASES.has(path)) return Response.redirect(new URL('/', request.url), 301);
    // The rules come before the mode decision: closing the shop says nothing is for sale, it cannot mean the terms of
    // sale are unreadable. A bundle that lacks the document falls through to the normal gated answer, never a blank.
    if (TERMS_ALIASES.has(path)) return Response.redirect(new URL(TERMS_ALIASES.get(path), request.url), 301);
    if (path === TERMS_CANONICAL) {
      const terms = await serveDocument(request, env, TERMS_ASSET, LEGAL_CACHE);
      if (terms) return terms;
    }
    let found = null;
    if (!ENTRY_PATHS.has(path)) {
      found = await env.ASSETS.fetch(request);
      // A real static file wins over the gate and over the fallback, untouched — status, headers and body as stored.
      if (isRealAsset(found, request)) return found;
      // An asset-shaped path that is not in the bundle is a missing file, in either mode. The HTML the bundle returns
      // for it is the hosting fallback, never the answer to this URL.
      if (isAssetPath(path)) return assetMiss(request);
    }
    if ((await probeMode(env)) === CLOSED_MODE) {
      const notice = await serveNotice(request, env);
      if (notice) return notice;
    }
    if (ENTRY_PATHS.has(path)) return env.ASSETS.fetch(request);
    if (found && found.status !== 404) return found;
    const index = await serveIndex(request, env);
    return index || new Response('not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
  }
};
