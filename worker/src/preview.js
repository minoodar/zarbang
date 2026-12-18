// Owner-only full-site preview Worker for preview.zarbang.ir.
//
// Cloudflare Access is the outer gate, and this module verifies its signed JWT and the owner identity allowlist on
// every request before reading any asset or data. The preview binds only a separate PREVIEW_DB with fictional
// catalog rows and public content; it never references the production store or visitor databases. Every response is
// uncached and unindexed, every served document carries an unmistakable owner-preview banner that also guards links
// leaving for the live site, and the account screens use a display-only script so no registration, email, session or
// payment call exists.

import { AccessAuthError, accessTokenFromRequest, verifyAccessJwt } from './access-jwt.js';
import {
  readPreviewAppearance, readPreviewContent, readPreviewEnamad, readPreviewPage,
  readPreviewProducts, readPreviewSite
} from './preview-data.js';
import { HttpError } from './validation.js';

const PREVIEW_HOST = 'preview.zarbang.ir';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

// Mirrors the public Pages allowlist minus the Pages-only delivery files: the landing page needs its stylesheets,
// scripts and fonts, while `_worker.js`, the coming-soon document, robots.txt and sitemap.xml are not preview assets.
// `visitor-stats.js` keeps its public path but ships as a preview stub, so the page never issues a heartbeat.
const PUBLIC_FILES = new Set([
  '/', '/index.html', '/style.css', '/public.css', '/logo-dots.css', '/trust-mark.css', '/fonts.css',
  '/constellation.css', '/i18n.js', '/site.js', '/api-config.js', '/visitor-stats.js', '/constellation.js',
  '/fonts/vazirmatn/Vazirmatn[wght].woff2', '/fonts/vazirmatn/OFL.txt',
  '/fonts/estedad/Estedad-FD[wght].woff2', '/fonts/estedad/OFL.txt',
  '/fonts/inter/InterVariable.woff2', '/fonts/inter/LICENSE.txt',
  '/fonts/manrope/Manrope-latin.woff2', '/fonts/manrope/Manrope-latin-ext.woff2', '/fonts/manrope/OFL.txt'
]);

const ACCOUNT_PAGES = new Map([
  ['/account/', '/account/auth.html'],
  ['/account/auth', '/account/auth.html'],
  ['/account/login', '/account/auth.html'],
  ['/account/register', '/account/auth.html'],
  ['/account/forgot', '/account/auth.html'],
  ['/account/pending', '/account/auth.html'],
  ['/account/verify', '/account/index.html'],
  ['/account/reset', '/account/index.html'],
  ['/account/dashboard', '/account/dashboard.html'],
  ['/account/auth.html', '/account/auth.html'],
  ['/account/index.html', '/account/index.html'],
  ['/account/dashboard.html', '/account/dashboard.html']
]);
const ACCOUNT_STATIC = new Set(['/account/account.css', '/account/i18n.js']);
const ACCOUNT_SCRIPTS = new Set([
  '/account/auth.js', '/account/account.js', '/account/dashboard.js', '/account/preview-account.js'
]);

// Preview-only banner files. They live in the preview bundle but are never part of the public Pages output, and the
// edits below are the only changes the preview makes to an otherwise byte-identical document: the banner tags are
// appended, every off-preview link is made inert, and the Enamad seal is dropped.
const PREVIEW_UI_FILES = new Set(['/preview-notice.css', '/preview-notice.js']);
const NOTICE_MARKUP = '<link rel="stylesheet" href="/preview-notice.css">\n<script src="/preview-notice.js" defer></script>\n';

const PREVIEW_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; upgrade-insecure-requests";

function isAllowedHost(url, env) {
  if (url.hostname === PREVIEW_HOST) return true;
  return Boolean(env && env.ENVIRONMENT === 'local' && LOCAL_HOSTS.has(url.hostname));
}

function safePathname(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.includes('\\') || raw.includes('\0')) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch (_) {
    return null;
  }
  if (decoded.includes('\\') || decoded.includes('\0')) return null;
  const segments = decoded.split('/');
  if (segments.some((segment) => segment === '..' || segment === '.')) return null;
  return decoded;
}

function injectNotice(html) {
  if (typeof html !== 'string' || html.includes('src="/preview-notice.js"')) return html;
  const at = html.lastIndexOf('</body>');
  if (at === -1) return html + NOTICE_MARKUP;
  return html.slice(0, at) + NOTICE_MARKUP + html.slice(at);
}

// A preview has to fail closed when JavaScript is off, so the off-preview addresses are removed from the served HTML
// rather than only being intercepted by the banner script. The banner script still finishes the marking (title, target,
// rel) and covers links the page's own scripts create later. Relative, fragment and same-origin links are untouched.
const BLOCKED_LINK_TARGET = '#preview-live-link';
const ABSOLUTE_URL_HOST = /^https?:\/\/([^/?#]+)/i;
const ANCHOR_OPEN_TAG = /<a\b[^>]*>/gi;
const IMAGE_TAG = /<img\b[^>]*>/gi;
const HREF_ATTRIBUTE = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
const SRC_ATTRIBUTE = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
const ENAMAD_SEAL_BLOCK = /<a\b[^>]*href=["'][^"']*trustseal\.enamad\.ir[^"']*["'][\s\S]*?<\/a>/gi;

function hostnameOf(href) {
  const match = ABSOLUTE_URL_HOST.exec(href || '');
  return match ? match[1].toLowerCase().replace(/\.$/, '') : '';
}

function isOffPreview(href, host) {
  const hostname = hostnameOf(href);
  return Boolean(hostname) && hostname !== String(host || '').toLowerCase();
}

function attributeValue(match) {
  return match[1] !== undefined ? match[1] : match[2];
}

function inertAnchor(tag, host) {
  const match = HREF_ATTRIBUTE.exec(tag);
  if (!match) return tag;
  const href = attributeValue(match);
  if (!isOffPreview(href, host)) return tag;
  const hostname = hostnameOf(href);
  const kind = hostname === 'zarbang.ir' || hostname.endsWith('.zarbang.ir') ? '' : ' data-preview-ext=""';
  const parked = href.replace(/"/g, '&quot;');
  return tag.slice(0, match.index) + 'href="' + BLOCKED_LINK_TARGET + '"' + tag.slice(match.index + match[0].length)
    .replace(/>$/, ' data-preview-href="' + parked + '" data-preview-live-link=""' + kind + '>');
}

function guardDocument(html, host) {
  return html
    // The Enamad seal is an external image the preview CSP cannot load, and its link leaves for a third-party site.
    .replace(ENAMAD_SEAL_BLOCK, '')
    .replace(ANCHOR_OPEN_TAG, (tag) => inertAnchor(tag, host))
    .replace(IMAGE_TAG, (tag) => {
      const match = SRC_ATTRIBUTE.exec(tag);
      return match && isOffPreview(attributeValue(match), host) ? '' : tag;
    });
}

function applyPreviewHeaders(response) {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store');
  headers.set('CDN-Cache-Control', 'no-store');
  headers.set('Pragma', 'no-cache');
  headers.set('X-Robots-Tag', 'noindex, nofollow');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  headers.set('Content-Security-Policy', PREVIEW_CSP);
  headers.delete('ETag');
  headers.delete('Last-Modified');
  headers.delete('Set-Cookie');
  headers.delete('Access-Control-Allow-Origin');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function respond(request, body, status, headers) {
  const isHead = request.method === 'HEAD';
  return applyPreviewHeaders(new Response(isHead ? null : body, { status, headers }));
}

function respondJson(request, value, status = 200, extraHeaders = {}) {
  return respond(request, JSON.stringify(value), status, {
    'Content-Type': 'application/json; charset=utf-8',
    ...extraHeaders
  });
}

async function serveAsset(request, env, assetPath) {
  if (!env.ASSETS || typeof env.ASSETS.fetch !== 'function') return respondJson(request, { error: 'Preview asset is unavailable' }, 503);
  const asset = await env.ASSETS.fetch(new Request(new URL(assetPath, request.url), { method: 'GET', headers: { Accept: '*/*' } }));
  if (!asset || asset.status !== 200) return respondJson(request, { error: 'Not found' }, 404);
  const headers = new Headers();
  const contentType = asset.headers.get('Content-Type');
  if (contentType) headers.set('Content-Type', contentType);
  // A served document is the shipped document plus the preview banner tags and the inert off-preview links; the bundle
  // copy stays byte-identical.
  if (assetPath.endsWith('.html')) {
    return respond(request, guardDocument(injectNotice(await asset.text()), new URL(request.url).hostname), 200, headers);
  }
  return respond(request, asset.body, 200, headers);
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      if (!isAllowedHost(url, env)) return respondJson(request, { error: 'Not found' }, 404);

      try {
        await verifyAccessJwt(accessTokenFromRequest(request), env);
      } catch (error) {
        if (error instanceof AccessAuthError) {
          const message = error.status === 503 ? 'Preview authentication is unavailable' : 'Preview access denied';
          return respondJson(request, { error: message }, error.status);
        }
        return respondJson(request, { error: 'Preview access denied' }, 401);
      }

      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return respondJson(request, { error: 'Method not allowed' }, 405, { Allow: 'GET, HEAD' });
      }

      const path = safePathname(url.pathname);
      if (!path) return respondJson(request, { error: 'Not found' }, 404);

      if (path === '/api-config.js') {
        return respond(request, 'window.ZARBANG_API_BASE = window.location.origin;\n', 200, {
          'Content-Type': 'text/javascript; charset=utf-8'
        });
      }

      if (path === '/api/public/site') return respondJson(request, await readPreviewSite(env));
      if (path === '/api/public/products') return respondJson(request, await readPreviewProducts(env));
      if (path === '/api/public/appearance') return respondJson(request, await readPreviewAppearance(env));
      if (path === '/api/public/content') return respondJson(request, await readPreviewContent(env));
      if (path === '/api/public/enamad') return respondJson(request, await readPreviewEnamad(env));
      if (path.startsWith('/api/public/pages/')) {
        return respondJson(request, await readPreviewPage(env, path.slice('/api/public/pages/'.length)));
      }
      if (path.startsWith('/api/')) return respondJson(request, { error: 'Not found' }, 404);

      const accountDocument = ACCOUNT_PAGES.get(path);
      if (accountDocument) return serveAsset(request, env, accountDocument);
      if (ACCOUNT_STATIC.has(path)) return serveAsset(request, env, path);
      if (ACCOUNT_SCRIPTS.has(path)) return serveAsset(request, env, '/account/preview-account.js');
      if (path.startsWith('/account/')) return respondJson(request, { error: 'Not found' }, 404);

      if (PREVIEW_UI_FILES.has(path)) return serveAsset(request, env, path);
      if (PUBLIC_FILES.has(path)) return serveAsset(request, env, path === '/' ? '/index.html' : path);
      return respondJson(request, { error: 'Not found' }, 404);
    } catch (error) {
      if (error instanceof HttpError) return respondJson(request, { error: error.message }, error.status);
      return respondJson(request, { error: 'Preview is unavailable' }, 500);
    }
  }
};
