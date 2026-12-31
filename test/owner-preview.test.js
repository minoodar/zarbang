import test from 'node:test';
import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { matchesGlob } from 'node:path';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import previewWorker from '../worker/src/preview.js';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import { buildPreviewOutput, PREVIEW_FILES, previewSource } from '../scripts/build-preview.mjs';
import { PAGES_OUTPUT_PATHS, buildPagesOutput } from '../scripts/build-pages.mjs';

// Isolated owner-preview verification. These tests drive the real preview Worker module against fictional preview
// SQLite data, a stubbed asset bundle and a stubbed JWKS endpoint, proving that Access verification and the owner
// allowlist happen before routing, the preview cannot reach production data or production routes, every response is
// uncached and unindexed, every document is labelled as a preview, and the account preview is display-only. All
// local evidence; no deployed origin, Cloudflare resource or network.

const previewSql = await readFile(new URL('../worker/migrations/preview/0001_preview.sql', import.meta.url), 'utf8');
const previewScriptSource = await readFile(new URL('../worker/preview-account.js', import.meta.url), 'utf8');
const noticeScriptSource = await readFile(new URL('../worker/preview-notice.js', import.meta.url), 'utf8');
const noticeStyleSource = await readFile(new URL('../worker/preview-notice.css', import.meta.url), 'utf8');
const visitorStatsStubSource = await readFile(new URL('../worker/preview-visitor-stats.js', import.meta.url), 'utf8');
const shippedVisitorStatsSource = await readFile(new URL('../visitor-stats.js', import.meta.url), 'utf8');
const repoUrl = new URL('../', import.meta.url);
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const previewJwk = { ...publicKey.export({ format: 'jwk' }), kid: 'preview-key-1', alg: 'RS256', use: 'sig' };
const OWNER_EMAIL = 'owner@example.invalid';
const AUD = 'preview-audience-tag';
// The exact markup the Worker injects ahead of the closing body tag, kept here so the tests can prove it is the only
// edit a served document receives.
const NOTICE_MARKUP = '<link rel="stylesheet" href="/preview-notice.css">\n<script src="/preview-notice.js" defer></script>\n';
let teamCounter = 0;

function uniqueTeam() {
  teamCounter += 1;
  return 'zarbang-preview-' + teamCounter + '.cloudflareaccess.com';
}

function b64url(value) {
  return Buffer.from(value).toString('base64url');
}

function signPreviewToken(env, { header = {}, payload = {} } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'preview-key-1', ...header }));
  const body = b64url(JSON.stringify({
    iss: 'https://' + env.ACCESS_TEAM_DOMAIN,
    aud: [env.ACCESS_AUD],
    exp: now + 300,
    nbf: now - 10,
    iat: now - 10,
    sub: 'owner-preview-subject',
    email: OWNER_EMAIL,
    ...payload
  }));
  const signer = createSign('RSA-SHA256');
  signer.update(head + '.' + body);
  signer.end();
  return head + '.' + body + '.' + signer.sign(privateKey).toString('base64url');
}

function contentType(path) {
  if (path.endsWith('.html')) return 'text/html; charset=utf-8';
  if (path.endsWith('.css')) return 'text/css; charset=utf-8';
  if (path.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (path.endsWith('.woff2')) return 'font/woff2';
  if (path.endsWith('.txt')) return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

const assetBodies = new Map();
for (const file of PREVIEW_FILES) {
  assetBodies.set('/' + file, await readFile(new URL(previewSource(file), repoUrl)));
}

function assetStub() {
  return {
    ASSETS: {
      fetch: async (request) => {
        const path = decodeURIComponent(new URL(request.url).pathname);
        const body = assetBodies.get(path);
        if (!body) return new Response('not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
        return new Response(body, {
          status: 200,
          headers: { 'Content-Type': contentType(path), ETag: '"preview-asset-' + path + '"', 'Cache-Control': 'public, max-age=3600' }
        });
      }
    }
  };
}

function createPreviewEnv(overrides = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(previewSql);
  const team = uniqueTeam();
  const env = {
    ENVIRONMENT: 'preview',
    ACCESS_TEAM_DOMAIN: team,
    ACCESS_AUD: AUD,
    ACCESS_ALLOWED_EMAILS: OWNER_EMAIL,
    PREVIEW_DB: createSqliteD1(db),
    ...assetStub(),
    ...overrides
  };
  return { env, db };
}

// The banner insertion, reproduced independently of the Worker so the tests can prove what a served document gains.
function withNotice(html) {
  const at = html.lastIndexOf('</body>');
  return html.slice(0, at) + NOTICE_MARKUP + html.slice(at);
}

// The serve-time guard, reproduced from the rules rather than from the Worker's code: an anchor whose href is an
// absolute URL on a host other than the preview host has its destination parked, and the Enamad seal plus every
// cross-origin image are dropped. Relative, fragment and same-origin addresses are left exactly as shipped.
const PREVIEW_HOST = 'preview.zarbang.ir';
function withGuard(html, host = PREVIEW_HOST) {
  const hostOf = (value) => {
    const match = /^https?:\/\/([^/?#]+)/i.exec(value || '');
    return match ? match[1].toLowerCase().replace(/\.$/, '') : '';
  };
  const leaves = (value) => {
    const name = hostOf(value);
    return Boolean(name) && name !== String(host).toLowerCase();
  };
  const isZarbang = (value) => {
    const name = hostOf(value);
    return name === 'zarbang.ir' || name.endsWith('.zarbang.ir');
  };
  return html
    .replace(/<a\b[^>]*href=["'][^"']*trustseal\.enamad\.ir[^"']*["'][\s\S]*?<\/a>/gi, '')
    .replace(/<a\b[^>]*>/gi, (tag) => {
      const match = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
      if (!match) return tag;
      const destination = match[1] !== undefined ? match[1] : match[2];
      if (!leaves(destination)) return tag;
      const parked = destination.replace(/"/g, '&quot;');
      const marks = ' data-preview-href="' + parked + '" data-preview-live-link=""' + (isZarbang(destination) ? '' : ' data-preview-ext=""');
      return (tag.slice(0, match.index) + 'href="#preview-live-link"' + tag.slice(match.index + match[0].length))
        .replace(/>$/, marks + '>');
    })
    .replace(/<img\b[^>]*>/gi, (tag) => {
      const match = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
      return match && leaves(match[1] !== undefined ? match[1] : match[2]) ? '' : tag;
    });
}

function assertNoticeDocument(body, shippedHtml, label) {
  assert.equal(body, withGuard(withNotice(shippedHtml)), label + ' must be the shipped document plus the banner tags, inert off-preview links and nothing else');
  assert.equal(body.split('src="/preview-notice.js"').length - 1, 1, label + ' must load the banner exactly once');
  assert.equal(body.includes('<script>'), false, label + ' must not gain an inline script, which the strict CSP forbids');
  assert.ok((body.match(/\sstyle=/g) || []).length <= (shippedHtml.match(/\sstyle=/g) || []).length,
    label + ' must not gain inline styles');
  assert.equal(/<a\b[^>]*\shref=["']https?:\/\//i.test(body), false, label + ' must not keep an absolute off-preview href');
}

function makeRequest(path, { token, host = 'preview.zarbang.ir', method = 'GET', headers = {}, body } = {}) {
  const merged = new Headers(headers);
  if (token !== undefined) merged.set('Cf-Access-Jwt-Assertion', token);
  return new Request('https://' + host + path, { method, headers: merged, body });
}

async function withPreview(env, run) {
  const realFetch = globalThis.fetch;
  const fetchCalls = [];
  globalThis.fetch = async (url) => {
    fetchCalls.push(String(url));
    if (String(url) === 'https://' + env.ACCESS_TEAM_DOMAIN + '/cdn-cgi/access/certs') {
      return new Response(JSON.stringify({ keys: [previewJwk] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error('unexpected outbound fetch: ' + url);
  };
  const token = signPreviewToken(env);
  try {
    return await run({
      token,
      fetchCalls,
      request: (path, options = {}) => makeRequest(path, { token, ...options }),
      anon: (path, options = {}) => makeRequest(path, options)
    });
  } finally {
    globalThis.fetch = realFetch;
  }
}

function assertPreviewHeaders(response, label) {
  assert.equal(response.headers.get('Cache-Control'), 'no-store', label + ': Cache-Control');
  assert.equal(response.headers.get('CDN-Cache-Control'), 'no-store', label + ': CDN-Cache-Control');
  assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, nofollow', label + ': X-Robots-Tag');
  assert.equal(response.headers.get('ETag'), null, label + ': no asset validator may survive');
  assert.equal(response.headers.get('Set-Cookie'), null, label + ': preview must not set cookies');
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), null, label + ': no CORS opener');
  const csp = response.headers.get('Content-Security-Policy') || '';
  assert.match(csp, /default-src 'self'/, label + ': CSP default');
  assert.match(csp, /connect-src 'self'/, label + ': CSP connect');
  assert.match(csp, /frame-ancestors 'none'/, label + ': CSP frame');
  assert.equal(csp.includes('api.zarbang.ir'), false, label + ': preview must not permit production API connects');
}

test('the preview migration creates only its three non-sensitive tables and fictional seed data', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(previewSql);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name);
    assert.deepEqual(tables, ['products', 'site_pages', 'site_settings']);
    const forbidden = ['admins', 'recovery_codes', 'sessions', 'login_limits', 'entries', 'gateway_payments', 'test_payment_orders', 'customers', 'customer_sessions', 'customer_email_tokens', 'customer_email_outbox', 'public_visitors'];
    for (const table of forbidden) assert.equal(tables.includes(table), false, 'preview migration must not create ' + table);
    const products = db.prepare('SELECT slug, status, hidden, artwork_key FROM products ORDER BY display_order').all();
    assert.equal(products.length, 3);
    assert.ok(products.every((row) => row.status === 'open' && row.hidden === 0));
    assert.ok(products.every((row) => ['art-orbit', 'art-fold', 'art-still'].includes(row.artwork_key)));
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM site_settings WHERE setting_key = 'site_mode'").get().n, 0, 'preview data must not carry the production mode switch');
  } finally { db.close(); }
  assert.match(previewSql, /CREATE TABLE products/);
  assert.doesNotMatch(previewSql, /CREATE TABLE\s+(customers|customer_|admins|sessions|entries|gateway_|test_payment|public_visitor)/i);
});

test('the preview wrangler config is isolated from production bindings, flags and secrets', async () => {
  const previewConfig = await readFile(new URL('../worker/wrangler.preview.toml', import.meta.url), 'utf8');
  const productionConfig = await readFile(new URL('../worker/wrangler.production.toml', import.meta.url), 'utf8');
  const previewCode = previewConfig.split(/\r?\n/).filter((line) => !/^\s*#/.test(line)).join('\n');
  assert.match(previewCode, /main = "src\/preview\.js"/);
  assert.equal(/^(route|routes)\s*=/m.test(previewCode), false, 'preview config declares no routing keys: the hostname is attached from the dashboard only');
  assert.equal(previewCode.includes('custom_domain'), false, 'preview config can never order a zone certificate at deploy time');
  assert.match(previewCode, /workers_dev = false/);
  assert.match(previewCode, /preview_urls = false/);
  assert.match(previewCode, /binding = "PREVIEW_DB"/);
  assert.match(previewCode, /database_name = "zarbang-preview"/);
  assert.equal(/cf5461e7-d774-4c74-886e-907e67b68c67|d589c055-d5f2-45d4-a94b-b33fa5eb9de5|zarbang-store-prod|zarbang-db"/.test(previewCode), false, 'preview config must never name a production database');
  assert.equal(/binding = "(DB|VISITOR_DB)"/.test(previewCode), false, 'preview Worker must not bind the production DB names');
  assert.equal(/RESEND|CUSTOMER_|ENTRY_API|EMAIL_|HASH_KEY|ENCRYPTION_KEY/.test(previewCode), false, 'preview config carries no production secrets or feature flags');
  assert.match(previewCode, /ACCESS_TEAM_DOMAIN = ""/);
  assert.match(previewCode, /ACCESS_AUD = ""/);
  assert.match(productionConfig, /name = "zarbang-api"/);
  assert.match(productionConfig, /database_name = "zarbang-store-prod"/);
  assert.match(productionConfig, /routes = \[\{ pattern = "api\.zarbang\.ir", custom_domain = true \}\]/);
  assert.equal(productionConfig.includes('PREVIEW_DB') || productionConfig.includes('zarbang-preview'), false, 'production config is untouched by preview');
});

test('every preview route rejects missing or invalid Access assertions before reading data or assets', async () => {
  const { env } = createPreviewEnv();
  const paths = ['/', '/index.html', '/api/public/site', '/account/', '/style.css', '/api-config.js', '/does-not-exist'];
  for (const path of paths) {
    const response = await previewWorker.fetch(makeRequest(path), env);
    assert.equal(response.status, 401, path + ' without a token');
    assertPreviewHeaders(response, path + ' 401');
    assert.equal(response.headers.get('Content-Type'), 'application/json; charset=utf-8');
  }
  const wrongAud = await previewWorker.fetch(makeRequest('/', { token: signPreviewToken(env, { payload: { aud: ['wrong'] } }) }), env);
  assert.equal(wrongAud.status, 401);
  const wrongIss = await previewWorker.fetch(makeRequest('/', { token: signPreviewToken(env, { payload: { iss: 'https://other.cloudflareaccess.com' } }) }), env);
  assert.equal(wrongIss.status, 401);
  const expired = await previewWorker.fetch(makeRequest('/', { token: signPreviewToken(env, { payload: { exp: Math.floor(Date.now() / 1000) - 120 } }) }), env);
  assert.equal(expired.status, 401);
  const noConfig = await previewWorker.fetch(makeRequest('/', { token: 'any' }), { ...env, ACCESS_TEAM_DOMAIN: '', ACCESS_AUD: '' });
  assert.equal(noConfig.status, 503);
  const foreignHost = await previewWorker.fetch(makeRequest('/', { host: 'preview.example.test' }), env);
  assert.equal(foreignHost.status, 404, 'the hostname lock answers before authentication is attempted');
});

test('an authenticated owner receives the full public page and preview config with locked-down headers', async () => {
  const { env } = createPreviewEnv();
  await withPreview(env, async ({ request, token, anon }) => {
    const home = await previewWorker.fetch(request('/'), env);
    assert.equal(home.status, 200);
    assert.equal(home.headers.get('Content-Type'), 'text/html; charset=utf-8');
    assertPreviewHeaders(home, 'home');
    assertNoticeDocument(await home.text(), await readFile(new URL('index.html', repoUrl), 'utf8'), 'home');

    const config = await previewWorker.fetch(request('/api-config.js'), env);
    assert.equal(config.status, 200);
    assert.match(config.headers.get('Content-Type'), /^text\/javascript/);
    assertPreviewHeaders(config, 'api-config');
    assert.match(await config.text(), /window\.ZARBANG_API_BASE = window\.location\.origin;/);

    const head = await previewWorker.fetch(request('/', { method: 'HEAD' }), env);
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    assertPreviewHeaders(head, 'HEAD');

    const unauthPost = await previewWorker.fetch(anon('/', { method: 'POST', body: 'x' }), env);
    assert.equal(unauthPost.status, 401, 'authentication comes before method handling');
    const post = await previewWorker.fetch(request('/', { method: 'POST', body: 'x' }), env);
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('Allow'), 'GET, HEAD');
    assertPreviewHeaders(post, 'POST');
    assert.equal(token.length > 0, true);
  });
});

test('the preview API serves only the isolated preview database and never the stored site mode', async () => {
  const { env, db } = createPreviewEnv();
  db.prepare("INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES ('site_mode', 'coming_soon', 1)").run();
  await withPreview(env, async ({ request }) => {
    const site = await previewWorker.fetch(request('/api/public/site'), env);
    assert.equal(site.status, 200);
    assertPreviewHeaders(site, 'site API');
    const payload = await site.json();
    assert.deepEqual(Object.keys(payload).sort(), ['apiVersion', 'catalogOpen', 'pages', 'preview', 'products', 'settings', 'siteMode']);
    assert.equal(payload.siteMode, 'full_site', 'the preview cannot be closed by a stored production-style mode');
    assert.equal(payload.catalogOpen, true);
    assert.equal(payload.preview, true);
    assert.equal(payload.apiVersion, 1);
    assert.equal(payload.products.length, 3);
    assert.deepEqual(payload.products.map((item) => item.id).sort(), ['preview-fold-study', 'preview-orbit-vessel', 'preview-still-form']);
    assert.equal(payload.settings.phone, '+1 555 0100');
    assert.equal(payload.settings.address_en, 'Preview only - no real address');
    assert.ok(payload.pages.rules && payload.pages.privacy && payload.pages.refunds && payload.pages.contact);
    assert.doesNotMatch(JSON.stringify(payload), /FICTIONAL SAMPLE|password_hash|session_token|provider_reference|gateway_payments|customer_email_/);

    const products = await previewWorker.fetch(request('/api/public/products'), env);
    assert.equal((await products.json()).products.length, 3);
    const appearance = await previewWorker.fetch(request('/api/public/appearance'), env);
    assert.deepEqual(await appearance.json(), { defaultLanguage: 'fa', persianFont: 'vazirmatn', englishFont: 'inter' });
    const content = await previewWorker.fetch(request('/api/public/content'), env);
    assert.deepEqual(await content.json(), { fa: {}, en: {} });
    const enamad = await previewWorker.fetch(request('/api/public/enamad'), env);
    assert.deepEqual(await enamad.json(), { id: '0', code: 'preview00', enabled: false });
    const page = await previewWorker.fetch(request('/api/public/pages/rules'), env);
    assert.equal(page.status, 200);
    assert.equal((await page.json()).key, 'rules');
    const missingPage = await previewWorker.fetch(request('/api/public/pages/secret'), env);
    assert.equal(missingPage.status, 404);
    const missing = await previewWorker.fetch(request('/api/public/status'), env);
    assert.equal(missing.status, 404, 'endpoints outside the preview read allowlist stay closed');
  });
});

// The production default is fail-closed (`coming_soon`) as of 2026-12-20, so the preview must not inherit it by
// accident. This is the case the stored-mode test above cannot cover: no `site_mode` row at all.
test('the preview stays open on a database with no mode row, where production now serves the notice', async () => {
  const { env, db } = createPreviewEnv();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM site_settings WHERE setting_key = 'site_mode'").get().n, 0);
  await withPreview(env, async ({ request }) => {
    const site = await previewWorker.fetch(request('/api/public/site'), env);
    const payload = await site.json();
    assert.equal(payload.siteMode, 'full_site', 'the preview reads its own fixture, never SITE_MODE_DEFAULT');
    assert.equal(payload.catalogOpen, true);
    assert.equal(payload.products.length, 3);
    const page = await previewWorker.fetch(request('/api/public/pages/rules'), env);
    assert.equal(page.status, 200, 'a closed production default must not 404 the preview content pages');
  });
});

test('admin, login, customer, entry, payment and write routes are unreachable even with a valid Access token', async () => {
  const { env, db } = createPreviewEnv();
  await withPreview(env, async ({ request }) => {
    const blockedGet = [
      '/admin/', '/admin/admin.js', '/login/', '/login/login.js', '/terms/', '/api/admin/summary',
      '/api/customer/me', '/api/customer/config', '/api/customer/csrf', '/api/auth/login',
      '/api/public/csrf', '/api/public/visitor-stats', '/api/public/entries', '/api/public/test-payments',
      '/api/public/test-payments/12345678901234567890/complete', '/api/private', '/account/unknown',
      '/coming-soon.html', '/robots.txt', '/sitemap.xml', '/_worker.js', '/deep-link-xyz'
    ];
    for (const path of blockedGet) {
      const response = await previewWorker.fetch(request(path), env);
      assert.equal(response.status, 404, path + ' must not exist in the preview Worker');
      assertPreviewHeaders(response, path + ' 404');
    }
    const blockedPost = ['/api/public/entries', '/api/public/test-payments', '/api/public/visitor-stats', '/api/customer/login', '/api/admin/products'];
    for (const path of blockedPost) {
      const response = await previewWorker.fetch(request(path, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } }), env);
      assert.equal(response.status, 405, path + ' must not accept a write');
      assertPreviewHeaders(response, path + ' 405');
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM products').get().n, 3, 'blocked routes write nothing');
  });
});

test('the account preview is served from preview assets and replaces every real account script', async () => {
  const { env } = createPreviewEnv();
  const realAuthScript = await readFile(new URL('../worker/_public/account/auth.js', import.meta.url), 'utf8');
  const realAccountScript = await readFile(new URL('../worker/_public/account/account.js', import.meta.url), 'utf8');
  const realDashboardScript = await readFile(new URL('../worker/_public/account/dashboard.js', import.meta.url), 'utf8');
  const routes = [
    ['/account/', '/account/auth.html'], ['/account/auth', '/account/auth.html'], ['/account/login', '/account/auth.html'],
    ['/account/register', '/account/auth.html'], ['/account/forgot', '/account/auth.html'], ['/account/pending', '/account/auth.html'],
    ['/account/verify', '/account/index.html'], ['/account/reset', '/account/index.html'],
    ['/account/dashboard', '/account/dashboard.html'], ['/account/account.css', '/account/account.css'],
    ['/account/i18n.js', '/account/i18n.js']
  ];
  await withPreview(env, async ({ request }) => {
    for (const [path, asset] of routes) {
      const response = await previewWorker.fetch(request(path), env);
      assert.equal(response.status, 200, path);
      assertPreviewHeaders(response, path);
      const shipped = assetBodies.get(asset).toString('utf8');
      const served = await response.text();
      if (asset.endsWith('.html')) assertNoticeDocument(served, shipped, path);
      else assert.equal(served, shipped, path + ' must serve the bundled asset bytes unchanged');
    }
    for (const scriptPath of ['/account/auth.js', '/account/account.js', '/account/dashboard.js', '/account/preview-account.js']) {
      const response = await previewWorker.fetch(request(scriptPath), env);
      assert.equal(response.status, 200, scriptPath);
      assertPreviewHeaders(response, scriptPath);
      const script = await response.text();
      assert.equal(script, previewScriptSource, scriptPath + ' must be the display-only preview script');
      assert.notEqual(script, realAuthScript);
      assert.notEqual(script, realAccountScript);
      assert.notEqual(script, realDashboardScript);
    }
  });
});

test('the display-only account script has no network, storage, token or side-effect APIs', () => {
  for (const banned of [
    '/api/', 'fetch(', 'XMLHttpRequest', 'sendBeacon', 'WebSocket', 'EventSource',
    'localStorage', 'sessionStorage', 'indexedDB', 'document.cookie', 'location.hash'
  ]) {
    assert.equal(previewScriptSource.includes(banned), false, 'preview account script must not contain ' + banned);
  }
  assert.match(previewScriptSource, /disabled = true/);
  assert.match(previewScriptSource, /preventDefault/);
  assert.match(previewScriptSource, /Read-only preview/);
});

function fakeElement(extra = {}) {
  const element = {
    hidden: false,
    disabled: false,
    className: '',
    children: [],
    firstChild: null,
    attributes: {},
    listeners: [],
    appendChild(child) { this.children.push(child); if (!this.firstChild) this.firstChild = child; return child; },
    insertBefore(child) { this.children.unshift(child); this.firstChild = child; return child; },
    setAttribute(name, value) { this.attributes[name] = value; },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
    removeAttribute(name) { delete this.attributes[name]; },
    addEventListener(name, listener) { this.listeners.push([name, listener]); },
    querySelectorAll(selector) { return this.controls && selector.includes('button') ? this.controls : []; },
    ...extra
  };
  // A real element drops its children when its text is written, which is how the preview clears the fixture nodes it
  // rebuilds on a language switch.
  Object.defineProperty(element, 'textContent', {
    get() { return element._text || ''; },
    set(value) { element._text = String(value); element.children.length = 0; element.firstChild = null; },
    enumerable: true
  });
  return element;
}

function runPreviewAccountScript(path, ids, extra = {}) {
  const elements = {};
  for (const id of ids) elements[id] = fakeElement();
  if (extra.configure) extra.configure(elements);
  const main = fakeElement();
  const state = { lang: extra.lang || 'fa' };
  const changes = [];
  const document = {
    readyState: 'complete',
    documentElement: {
      get lang() { return state.lang; },
      set lang(value) { state.lang = value; }
    },
    getElementById: (id) => elements[id] || null,
    querySelector: (selector) => selector === 'main' ? main : null,
    querySelectorAll: (selector) => selector === 'form' ? Object.keys(elements).map((id) => elements[id]).filter((el) => el.form) : [],
    createElement: () => fakeElement(),
    addEventListener() {}
  };
  const window = { location: { pathname: path } };
  if (extra.i18n) {
    window.ZarbangAccountI18n = { getLanguage: () => state.lang, onChange: (fn) => changes.push(fn) };
  }
  vm.runInNewContext(previewScriptSource, { window, document, console });
  return { elements, main, state, changes };
}

test('the account preview renders fixed fixtures and disables every action in a sandbox with no network globals', () => {
  const dashboard = runPreviewAccountScript('/account/dashboard.html', [
    'acct-main', 'gate-view', 'dash-view', 'fact-email', 'fact-display-name', 'fact-status', 'fact-terms',
    'fact-created', 'fact-last-login', 'fact-expires', 'sessions-list', 'sessions-empty', 'confirm-all',
    'confirm-actions', 'logout-current', 'logout-all', 'confirm-yes', 'confirm-no'
  ]);
  assert.equal(dashboard.elements['gate-view'].hidden, true);
  assert.equal(dashboard.elements['dash-view'].hidden, false);
  assert.equal(dashboard.elements['fact-email'].textContent, 'preview@example.invalid');
  assert.equal(dashboard.elements['fact-status'].children[0].textContent, 'فعال و تأییدشده');
  assert.equal(dashboard.elements['sessions-list'].children.length, 2);
  assert.equal(dashboard.elements['sessions-list'].children[1].children[1].children[0].disabled, true, 'sample session revoke is disabled');
  for (const id of ['logout-current', 'logout-all', 'confirm-yes', 'confirm-no']) {
    assert.equal(dashboard.elements[id].disabled, true, id + ' must be disabled');
  }
  assert.ok(dashboard.elements['acct-main'].children[0].textContent.includes('پیش‌نمایش فقط‌خواندنی'));

  const authIds = ['acct-main', 'login-view', 'register-view', 'pending-view', 'forgot-view', 'auth-tabs', 'tab-login', 'tab-register', 'nav-register', 'nav-signin', 'auth-title', 'auth-intro', 'forgot-done'];
  const auth = runPreviewAccountScript('/account/register', authIds, {
    configure(elements) {
      const button = fakeElement();
      for (const formId of ['login-view', 'register-view', 'pending-view', 'forgot-view']) {
        elements[formId].form = true;
        elements[formId].controls = [button];
      }
    }
  });
  assert.equal(auth.elements['register-view'].hidden, false);
  assert.equal(auth.elements['login-view'].hidden, true);
  assert.equal(auth.elements['auth-tabs'].hidden, false);
  assert.equal(auth.elements['auth-title'].textContent, 'ساخت حساب کاربری');
  assert.equal(auth.elements['register-view'].controls[0].disabled, true, 'registration submit must be disabled');
  assert.equal(auth.elements['register-view'].listeners[0][0], 'submit', 'form submit is intercepted');

  const reset = runPreviewAccountScript('/account/reset', ['acct-main', 'verify-form', 'reset-form', 'result', 'form-error', 'acct-title', 'acct-intro']);
  assert.equal(reset.elements['reset-form'].hidden, false);
  assert.equal(reset.elements['verify-form'].hidden, true);
  assert.equal(reset.elements['acct-title'].textContent, 'ساخت گذرواژهٔ تازه برای زربانگ');
});

test('the account preview disables every field and button, not only the buttons', () => {
  const ids = ['acct-main', 'login-view', 'register-view', 'pending-view', 'forgot-view', 'auth-tabs', 'tab-login',
    'tab-register', 'nav-register', 'nav-signin', 'auth-title', 'auth-intro', 'forgot-done'];
  const built = runPreviewAccountScript('/account/register', ids, {
    configure(elements) {
      for (const formId of ['login-view', 'register-view', 'pending-view', 'forgot-view']) {
        elements[formId].form = true;
        elements[formId].controls = [
          fakeElement({ tagName: 'INPUT' }), fakeElement({ tagName: 'INPUT' }), fakeElement({ tagName: 'SELECT' }),
          fakeElement({ tagName: 'TEXTAREA' }), fakeElement({ tagName: 'BUTTON' })
        ];
      }
    }
  });
  const form = built.elements['register-view'];
  assert.equal(form.controls.length, 5);
  for (const control of form.controls) {
    assert.equal(control.disabled, true, control.tagName + ' must be disabled so no real address or password can be typed');
  }
  let prevented = 0;
  for (const [name, listener] of form.listeners) {
    if (name === 'submit') listener({ preventDefault() { prevented += 1; } });
  }
  assert.equal(prevented, 1, 'a submit that somehow reaches the form is cancelled');
  assert.match(previewScriptSource, /button, input, select, textarea/);
});

test('the account preview repaints the banner and every fixture when the language switches', () => {
  const authIds = ['acct-main', 'login-view', 'register-view', 'pending-view', 'forgot-view', 'auth-tabs', 'tab-login',
    'tab-register', 'nav-register', 'nav-signin', 'auth-title', 'auth-intro', 'forgot-done'];
  const auth = runPreviewAccountScript('/account/register', authIds, {
    i18n: true,
    configure(elements) {
      for (const formId of ['login-view', 'register-view', 'pending-view', 'forgot-view']) {
        elements[formId].form = true;
        elements[formId].controls = [fakeElement({ tagName: 'INPUT' }), fakeElement({ tagName: 'BUTTON' })];
      }
    }
  });
  const banner = auth.elements['acct-main'].children[0];
  assert.ok(banner.textContent.includes('پیش‌نمایش فقط‌خواندنی'), 'the preview banner starts in the boot language');
  assert.equal(auth.elements['auth-title'].textContent, 'ساخت حساب کاربری');
  assert.equal(auth.changes.length, 2, 'the banner and the fixtures both subscribe to the account language change');

  auth.state.lang = 'en';
  for (const paint of auth.changes) paint();
  assert.ok(banner.textContent.includes('Read-only preview'), 'the banner follows the switch');
  assert.equal(auth.elements['auth-title'].textContent, 'Create an account', 'and so does the visible heading');
  assert.equal(auth.elements['auth-intro'].textContent, 'Enter a new email and password to get started.');

  auth.state.lang = 'fa';
  for (const paint of auth.changes) paint();
  assert.ok(banner.textContent.includes('پیش‌نمایش فقط‌خواندنی'), 'and switching back repaints Persian rather than freezing English');
  assert.equal(auth.elements['auth-title'].textContent, 'ساخت حساب کاربری');

  const submits = auth.elements['register-view'].listeners.filter(([name]) => name === 'submit').length;
  assert.equal(submits, 1, 're-rendering must not stack a submit guard on the same form');
  for (const control of auth.elements['register-view'].controls) {
    assert.equal(control.disabled, true, 'the controls stay disabled after a repaint');
  }
  assert.equal(auth.changes.every((fn) => typeof fn === 'function'), true);
  assert.match(previewScriptSource, /i18n\.onChange\(render\)/, 'the fixtures are re-rendered, not only the banner');

  const dash = runPreviewAccountScript('/account/dashboard', [
    'acct-main', 'gate-view', 'dash-view', 'fact-email', 'fact-display-name', 'fact-status', 'fact-terms',
    'fact-created', 'fact-last-login', 'fact-expires', 'sessions-list', 'sessions-empty', 'confirm-all',
    'confirm-actions', 'logout-current', 'logout-all', 'confirm-yes', 'confirm-no'
  ], { i18n: true });
  assert.equal(dash.elements['fact-display-name'].textContent, 'حساب نمونه');
  dash.state.lang = 'en';
  for (const paint of dash.changes) paint();
  assert.equal(dash.elements['fact-display-name'].textContent, 'Preview account');
  assert.equal(dash.elements['fact-status'].children[0].textContent, 'Active and verified');
  assert.equal(dash.elements['sessions-list'].children.length, 2, 'a repaint rebuilds the session list instead of appending to it');
  assert.equal(dash.elements['sessions-list'].children[0].children[1].children[0].textContent, 'Current session');
});

function noticeDom(links) {
  const byId = {};
  const listeners = [];
  const timers = [];
  const make = (tag) => {
    const node = {
      tagName: tag,
      className: '',
      textContent: '',
      children: [],
      firstChild: null,
      attributes: {},
      setAttribute(name, value) {
        this.attributes[name] = value;
        if (name === 'id') this.id = value;
      },
      removeAttribute(name) { delete this.attributes[name]; },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
      appendChild(child) { this.children.push(child); if (!this.firstChild) this.firstChild = child; return child; },
      insertBefore(child) { this.children.unshift(child); this.firstChild = child; if (child.id) byId[child.id] = child; return child; },
      querySelector() { return null; }
    };
    // The banner script sets `element.id` directly, so the fake element registers itself on write rather than only on
    // setAttribute, exactly as a real document would.
    Object.defineProperty(node, 'id', {
      get() { return node._id || ''; },
      set(value) { node._id = value; byId[value] = node; },
      enumerable: true
    });
    return node;
  };
  const body = make('body');
  const root = make('html');
  const document = {
    readyState: 'complete',
    body,
    documentElement: root,
    createElement: make,
    getElementById: (id) => byId[id] || null,
    querySelector: () => null,
    querySelectorAll: (selector) => (selector === 'a[href]' ? links : []),
    addEventListener(name, listener, capture) { listeners.push({ name, listener, capture }); }
  };
  const opens = [];
  const assigned = [];
  const window = {
    location: { hostname: 'preview.zarbang.ir', assign: (url) => { assigned.push(url); } },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    open: (url, target, features) => { opens.push({ url, target, features }); return null; }
  };
  vm.runInNewContext(noticeScriptSource, { window, document, console });
  const fire = (name, target, props) => {
    let prevented = 0;
    const event = Object.assign({ type: name, target, button: 0, preventDefault() { prevented += 1; } }, props || {});
    for (const entry of listeners) if (entry.name === name) entry.listener(event);
    return { prevented, opens, assigned, timers };
  };
  return { body, root, listeners, timers, byId, opens, assigned, fire, click: (target) => fire('click', target).prevented };
}

function makeLink(href, hostname) {
  const link = {
    tagName: 'A',
    hostname,
    attributes: {},
    children: [],
    setAttribute(name, value) {
      this.attributes[name] = value;
      // A real anchor resolves its href property from the attribute, and the guard depends on that: rewriting the
      // attribute must rewrite the address a click, a drag or a context menu would otherwise follow.
      if (name === 'href') this._href = value;
    },
    removeAttribute(name) { delete this.attributes[name]; },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    querySelector() { return null; },
    parentNode: null
  };
  Object.defineProperty(link, 'href', {
    get() { return this._href || ''; },
    set(value) { this.setAttribute('href', value); },
    enumerable: true
  });
  link.attributes.href = href;
  link._href = href;
  return link;
}

test('the preview banner labels the page and stops a silent jump to the live site', () => {
  const live = makeLink('https://zarbang.ir/', 'zarbang.ir');
  const liveApi = makeLink('https://api.zarbang.ir/api/public/site', 'api.zarbang.ir');
  const local = makeLink('/account/register', 'preview.zarbang.ir');
  const unrelated = makeLink('https://example.invalid/portfolio/', 'example.invalid');
  const dom = noticeDom([live, liveApi, local, unrelated]);

  const bar = dom.byId['preview-notice-bar'];
  assert.ok(bar, 'the banner is inserted into the document');
  assert.equal(bar.attributes['data-owner-preview-notice'], '', 'the banner is identifiable');
  assert.ok(bar.children[0].textContent.includes('OWNER PREVIEW / DEMO'), 'the banner names itself a preview in English');
  assert.ok(bar.children[0].textContent.includes('پیش‌نمایش مالک'), 'and in Persian');
  assert.ok(bar.children[1].textContent.includes('Fictional preview data only'));
  const status = dom.byId['preview-notice-status'];
  assert.equal(status.hidden, true, 'the confirmation line stays hidden until it is needed');
  assert.equal(status.attributes.role, 'status');
  assert.equal(status.attributes['aria-live'], 'polite');
  assert.equal(dom.root.attributes['data-owner-preview'], 'true', 'the document is marked as a preview');
  assert.equal(dom.listeners.every((entry) => entry.capture === true), true, 'the guard runs in the capture phase');

  for (const link of [live, liveApi]) {
    assert.equal(link.attributes['data-preview-live-link'], '', link.attributes['data-preview-href'] + ' is marked as a live-site link');
    assert.equal(link.attributes.target, '_blank');
    assert.equal(link.attributes.rel, 'noopener noreferrer');
    assert.equal(link.children.length, 0, 'the marker is not a child node, because the bilingual layer rewrites this text');
    assert.ok(String(link.attributes.title).includes('Live Zarbang site') && String(link.attributes.title).includes('دو کلیک چپ'),
      'the title states what the link is and how it opens');
    assert.equal(link.href, '#preview-live-link', 'the live address is not left as an active href');
  }
  assert.equal(live.attributes['data-preview-href'], 'https://zarbang.ir/', 'the destination is parked for the confirmed click');
  assert.equal(liveApi.attributes['data-preview-href'], 'https://api.zarbang.ir/api/public/site');
  assert.equal(local.attributes['data-preview-live-link'], undefined, 'preview-host links are left alone');
  assert.equal(local.href, '/account/register', 'and keep their own destination');
  assert.equal(unrelated.attributes['data-preview-live-link'], '', 'a third-party address is guarded too, not only the live Zarbang site');
  assert.equal(unrelated.attributes['data-preview-ext'], '', 'and it is labelled as external rather than as the live site');
  assert.equal(unrelated.attributes['data-preview-href'], 'https://example.invalid/portfolio/');
  assert.equal(unrelated.href, '#preview-live-link', 'the third-party destination is not left as an active href');
  assert.ok(String(unrelated.attributes.title).includes('External site') && String(unrelated.attributes.title).includes('سایت بیرونی'),
    'the external title names what the link is and how it opens');
  assert.equal(live.attributes['data-preview-ext'], undefined, 'a live Zarbang address keeps the LIVE SITE label');

  const first = dom.fire('click', live);
  assert.equal(first.prevented, 1, 'the first click on a live-site link is cancelled');
  assert.equal(live.attributes['data-preview-armed'], '1');
  assert.equal(status.hidden, false, 'the owner is told what the second click will do');
  assert.ok(status.textContent.includes('این پیوند سایت زندهٔ زربانگ'));
  assert.ok(status.textContent.includes('again to continue'));
  assert.deepEqual(dom.opens, [], 'the arming click opens nothing');

  const second = dom.fire('click', live);
  assert.equal(second.prevented, 1, 'the inert href never jumps the page even on release');
  assert.deepEqual(dom.opens, [{ url: 'https://zarbang.ir/', target: '_blank', features: 'noopener,noreferrer' }],
    'the confirmed second plain left click opens the live site in a new tab');
  assert.equal(live.getAttribute('data-preview-armed'), null, 'the arm is spent once the link has been released');
  assert.deepEqual(dom.assigned, [], 'the live destination is never loaded into the preview tab itself');

  assert.equal(dom.click(local), 0, 'a preview-host link is never blocked');
  assert.equal(dom.click(unrelated), 1, 'a third-party link is blocked until it is confirmed');
  assert.ok(status.textContent.includes('بیرون از زربانگ'), 'and the owner is told it leaves for an outside site');
  assert.ok(status.textContent.includes('site outside Zarbang'), 'in both languages');
  assert.equal(unrelated.attributes['data-preview-armed'], '1');
  dom.fire('click', unrelated);
  assert.deepEqual(dom.opens.slice(1), [{ url: 'https://example.invalid/portfolio/', target: '_blank', features: 'noopener,noreferrer' }],
    'the confirmed pair opens the external destination in a new tab only');
  assert.equal(local.getAttribute('data-preview-armed'), null);
  assert.equal(dom.timers.length, 2, 'each confirmed pair armed one link and scheduled one expiry');
  dom.timers[0]();
  assert.equal(live.getAttribute('data-preview-armed'), null, 'the arm expires so a later accidental click is blocked again');
  assert.equal(status.hidden, true);
});

test('middle click, modifier clicks, the context menu and dragging never follow a live link out of the preview', () => {
  const live = makeLink('https://api.zarbang.ir/login/', 'api.zarbang.ir');
  const dom = noticeDom([live]);
  const status = dom.byId['preview-notice-status'];

  assert.equal(live.href, '#preview-live-link', 'the bypass target is removed before any gesture is possible');
  assert.equal(live.attributes['data-preview-href'], 'https://api.zarbang.ir/login/');
  for (const gesture of ['click', 'auxclick', 'contextmenu', 'dragstart']) {
    assert.equal(dom.listeners.some((entry) => entry.name === gesture && entry.capture === true), true,
      'the guard listens for ' + gesture + ' in the capture phase');
  }

  for (const attempt of [
    { name: 'auxclick', props: { button: 1 }, label: 'middle click' },
    { name: 'contextmenu', props: { button: 2 }, label: 'right click' },
    { name: 'dragstart', props: {}, label: 'drag to a new tab' }
  ]) {
    const result = dom.fire(attempt.name, live, attempt.props);
    assert.equal(result.prevented, 1, attempt.label + ' is cancelled');
    assert.equal(live.getAttribute('data-preview-armed'), null, attempt.label + ' never arms the link');
    assert.deepEqual(result.opens, [], attempt.label + ' never opens the live site');
    assert.equal(status.hidden, false, 'the owner is told which gesture does work');
    assert.ok(status.textContent.includes('Only two plain left clicks'));
    assert.ok(status.textContent.includes('کلیک میانی'));
  }

  for (const props of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
    const result = dom.fire('click', live, props);
    assert.equal(result.prevented, 1, JSON.stringify(props) + ' click is cancelled');
    assert.equal(live.getAttribute('data-preview-armed'), null, JSON.stringify(props) + ' click does not arm the link');
    assert.deepEqual(result.opens, [], JSON.stringify(props) + ' click opens nothing');
  }
  assert.deepEqual(dom.assigned, [], 'no bypass attempt navigates the preview tab itself');

  // A gesture usually lands on a node inside the link, not on the anchor element itself.
  const inner = {
    tagName: 'SPAN', className: 'link-label', parentNode: live, attributes: {}, children: [],
    setAttribute() {}, removeAttribute() {}, getAttribute() { return null; }, querySelector() { return null; }
  };
  assert.equal(dom.fire('click', inner).prevented, 1, 'a click on a child of the link is guarded too');
  assert.equal(live.getAttribute('data-preview-armed'), '1');
  assert.equal(dom.fire('click', inner, { ctrlKey: true }).prevented, 1, 'and so is a modified click on that child');
  assert.equal(live.getAttribute('data-preview-armed'), '1', 'the modifier click left the arm untouched');
  dom.fire('click', inner);
  assert.equal(dom.opens.length, 1, 'the confirmed plain pair opened the live site exactly once');
  assert.equal(dom.opens[0].features.includes('noopener'), true);
});

test('the served documents leave no active off-preview address, so the guard fails closed with JavaScript disabled', async () => {
  const { env } = createPreviewEnv();
  const documents = [
    ['/', '/index.html'],
    ['/account/', '/account/auth.html'],
    ['/account/verify', '/account/index.html'],
    ['/account/dashboard', '/account/dashboard.html']
  ];
  await withPreview(env, async ({ request }) => {
    for (const [path, asset] of documents) {
      const response = await previewWorker.fetch(request(path), env);
      assert.equal(response.status, 200, path);
      const shipped = assetBodies.get(asset).toString('utf8');
      const body = await response.text();
      assert.equal(body, withGuard(withNotice(shipped)), path + ' is the shipped page plus the banner and the inert links');
      assert.equal(/<a\b[^>]*\shref=["']https?:\/\//i.test(body), false,
        path + ' keeps no absolute off-preview href, so a disabled-Javascript visitor cannot follow one');
      const offsite = (shipped.match(/<a\b[^>]*\shref=["']https?:\/\//gi) || []).length;
      const seal = (shipped.match(/<a\b[^>]*\shref=["'][^"']*trustseal\.enamad\.ir/gi) || []).length;
      const parked = (body.match(/data-preview-href="/g) || []).length;
      assert.equal(parked, offsite - seal, path + ' parks every off-preview anchor the shipped page carries');
      assert.equal(body.split('href="#preview-live-link"').length - 1, parked, path + ' parks each of them on the blocked target');
      // The two banner tags the Worker injects are the only added markup, so they are removed before the comparison.
      const withoutBanner = body.replace(NOTICE_MARKUP, '');
      assert.deepEqual(withoutBanner.match(/\shref="\/[^"]*"/g) || [], shipped.match(/\shref="\/[^"]*"/g) || [],
        path + ' leaves same-origin preview navigation untouched');
      const fragments = (withoutBanner.match(/\shref="#[^"]*"/g) || []).filter((value) => value !== ' href="#preview-live-link"');
      assert.deepEqual(fragments, shipped.match(/\shref="#[^"]*"/g) || [], path + ' leaves in-page fragments untouched');
    }
    const home = await previewWorker.fetch(request('/'), env);
    const body = await home.text();
    assert.ok(body.includes('data-preview-href="https://api.zarbang.ir/account/"'), 'the live account address is parked');
    assert.equal(/data-preview-href="https:\/\/api\.zarbang\.ir\/account\/"[^>]*data-preview-ext=""/.test(body), false,
      'and labelled as the live Zarbang site, not as an unrelated host');
    // The off-preview addresses come from the shipped landing page itself, so they are matched by shape rather than by
    // name: what must hold is that every unrelated host is parked and labelled, whichever host the page links to.
    const parkedAnchors = [...body.matchAll(/<a\b[^>]*data-preview-href="https?:\/\/[^"]*"[^>]*>/gi)].map((m) => m[0]);
    const thirdParty = parkedAnchors.filter((tag) => !/zarbang\.ir/i.test(tag));
    const hosts = new Set(thirdParty.map((tag) => (tag.match(/data-preview-href="https?:\/\/([^"/]+)/i) || [])[1]));
    assert.ok(thirdParty.length >= 1, 'a third-party address is parked too');
    assert.ok(hosts.size >= 2, 'several unrelated hosts are parked, not only one: ' + [...hosts].join(' '));
    assert.equal(thirdParty.every((tag) => tag.includes('data-preview-ext=""')), true, 'and each is labelled as external');
  });
});

test('the broken Enamad seal is dropped from the preview documents while the shipped page keeps it', async () => {
  const shippedIndex = await readFile(new URL('index.html', repoUrl), 'utf8');
  assert.ok(shippedIndex.includes('trustseal.enamad.ir'), 'the production landing page still ships the seal');
  assert.match(shippedIndex, /<img class="zt__seal"[^>]*src="https:\/\/trustseal\.enamad\.ir/, 'including the seal image');
  const { env } = createPreviewEnv();
  await withPreview(env, async ({ request }) => {
    const home = await previewWorker.fetch(request('/'), env);
    const body = await home.text();
    assert.equal(body.includes('trustseal.enamad.ir'), false, 'the preview serves no seal link');
    assert.equal(body.includes('zt__seal'), false, 'and no seal image, so nothing waits on a blocked request');
    const csp = home.headers.get('Content-Security-Policy');
    assert.match(csp, /img-src 'self' data:/, 'the seal is removed rather than the image policy relaxed');
    assert.equal(csp.includes('enamad'), false, 'no third-party image origin is permitted');
    const enamad = await previewWorker.fetch(request('/api/public/enamad'), env);
    assert.deepEqual(await enamad.json(), { id: '0', code: 'preview00', enabled: false });
  });
});

test('the banner script completes the Worker markings and never restores a parked address', () => {
  const parked = makeLink('#preview-live-link', '');
  parked.attributes['data-preview-href'] = 'https://example.net/detail/preview';
  parked.attributes['data-preview-live-link'] = '';
  parked.attributes['data-preview-ext'] = '';
  const liveParked = makeLink('#preview-live-link', '');
  liveParked.attributes['data-preview-href'] = 'https://zarbang.ir/';
  liveParked.attributes['data-preview-live-link'] = '';
  const late = makeLink('https://example.org/out', 'example.org');
  const inertOnly = makeLink('#preview-live-link', '');
  const fragment = makeLink('#catalog', '');
  const dom = noticeDom([parked, liveParked, late, inertOnly, fragment]);

  assert.equal(parked.attributes.target, '_blank', 'the served marking gains the remaining guard attributes');
  assert.equal(parked.attributes.rel, 'noopener noreferrer');
  assert.ok(String(parked.attributes.title).includes('External site') && String(parked.attributes.title).includes('سایت بیرونی'));
  assert.equal(parked.attributes['data-preview-ext'], '', 'and keeps the external label');
  assert.equal(parked.href, '#preview-live-link', 'the parked address is never written back into the href');
  assert.equal(parked.attributes['data-preview-href'], 'https://example.net/detail/preview');
  assert.ok(String(liveParked.attributes.title).includes('Live Zarbang site'), 'a Zarbang address is still labelled as the live site');
  assert.equal(liveParked.attributes['data-preview-ext'], undefined);
  assert.equal(late.attributes['data-preview-live-link'], '', 'a link the page scripts add after boot is guarded too');
  assert.equal(late.attributes['data-preview-ext'], '');
  assert.equal(late.href, '#preview-live-link');
  assert.equal(inertOnly.attributes['data-preview-live-link'], undefined, 'an inert target with no recorded destination is not relabelled');
  assert.equal(fragment.attributes['data-preview-live-link'], undefined, 'a same-page fragment stays normal navigation');
  assert.equal(fragment.href, '#catalog');

  assert.equal(dom.click(inertOnly), 0, 'an unmarked blocked target is left to the page');
  assert.equal(dom.click(fragment), 0, 'and so is normal preview navigation');
  assert.equal(dom.fire('click', parked).prevented, 1, 'an external address needs confirmation');
  assert.ok(dom.byId['preview-notice-status'].textContent.includes('site outside Zarbang'), 'with wording that names an outside site');
  dom.fire('click', parked);
  assert.deepEqual(dom.opens, [{ url: 'https://example.net/detail/preview', target: '_blank', features: 'noopener,noreferrer' }],
    'the confirmed pair opens the recorded destination once');
  assert.deepEqual(dom.assigned, [], 'and never inside the preview tab');
});

test('the banner script and stylesheet make no request and need no CSP relaxation', () => {
  for (const banned of ['/api/', 'fetch(', 'XMLHttpRequest', 'sendBeacon', 'WebSocket', 'EventSource',
    'localStorage', 'sessionStorage', 'indexedDB', 'document.cookie', 'javascript:', 'innerHTML']) {
    assert.equal(noticeScriptSource.includes(banned), false, 'banner script must not contain ' + banned);
  }
  assert.match(noticeScriptSource, /preventDefault/);
  assert.match(noticeScriptSource, /data-preview-href/, 'the destination is held in a data attribute, not in the href');
  assert.match(noticeScriptSource, /setAttribute\('href', BLOCKED_TARGET\)/, 'the live href is made inert');
  assert.match(noticeScriptSource, /auxclick/, 'the guard covers the middle click');
  assert.match(noticeScriptSource, /contextmenu/, 'the guard covers the context menu');
  assert.match(noticeScriptSource, /dragstart/, 'the guard covers dragging');
  assert.match(noticeScriptSource, /isExternalHost\(host\)/, 'every host outside the preview is guarded, not only Zarbang');
  assert.match(noticeScriptSource, /data-preview-ext/, 'and an outside address is labelled as external');
  assert.equal(/window\.open\([^)]*'javascript:/.test(noticeScriptSource), false, 'no script URL is ever opened');
  assert.equal(noticeStyleSource.includes('expression('), false);
  assert.match(noticeStyleSource, /a\[data-preview-live-link\]::after/, 'the LIVE SITE marker is drawn by CSS on the guard attribute');
  assert.match(noticeStyleSource, /content: "LIVE SITE"/, 'and names the marker text there');
  assert.match(noticeStyleSource, /a\[data-preview-live-link\]\[data-preview-ext\]::after/, 'an outside address gets its own marker');
  assert.match(noticeStyleSource, /content: "EXTERNAL"/, 'drawn from the guard attribute for the same reason');
  assert.equal(noticeStyleSource.includes('preview-notice__tag'), false, 'the marker is no longer a child node the bilingual layer can delete');
});

test('every preview document carries the banner and every preview asset is served from the preview bundle', async () => {
  const { env } = createPreviewEnv();
  await withPreview(env, async ({ request }) => {
    const css = await previewWorker.fetch(request('/preview-notice.css'), env);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('Content-Type'), /^text\/css/);
    assertPreviewHeaders(css, 'banner css');
    assert.equal(await css.text(), noticeStyleSource);
    assert.equal(css.headers.get('Content-Security-Policy').includes('unsafe-inline'), false,
      'the banner must work under the strict CSP');

    const js = await previewWorker.fetch(request('/preview-notice.js'), env);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('Content-Type'), /^text\/javascript/);
    assertPreviewHeaders(js, 'banner script');
    assert.equal(await js.text(), noticeScriptSource);

    for (const path of ['/', '/index.html', '/account/dashboard']) {
      const response = await previewWorker.fetch(request(path), env);
      const body = await response.text();
      assert.ok(body.includes('<link rel="stylesheet" href="/preview-notice.css">'), path + ' links the banner stylesheet');
      assert.ok(body.includes('<script src="/preview-notice.js" defer></script>'), path + ' loads the banner script');
      // index.html also mentions </body> inside a comment, so this proves the injection anchors on the real closing tag:
      // nothing but the document tail may follow it.
      const tail = body.slice(body.lastIndexOf(NOTICE_MARKUP) + NOTICE_MARKUP.length);
      assert.match(tail, /^<\/body>\s*<\/html>\s*$/, path + ' injects at the true end of the document');
    }
  });
});

test('the visitor heartbeat is stubbed in the preview while the shipped script stays untouched', async () => {
  const { env } = createPreviewEnv();
  assert.notEqual(visitorStatsStubSource, shippedVisitorStatsSource);
  assert.match(shippedVisitorStatsSource, /fetch\(/, 'the shipped script really does heartbeat');
  await withPreview(env, async ({ request, fetchCalls }) => {
    const script = await previewWorker.fetch(request('/visitor-stats.js'), env);
    assert.equal(script.status, 200);
    assertPreviewHeaders(script, 'visitor-stats stub');
    const body = await script.text();
    assert.equal(body, visitorStatsStubSource, 'the public path must serve the stub');
    assert.notEqual(body, shippedVisitorStatsSource);
    for (const banned of ['/api/', 'fetch(', 'XMLHttpRequest', 'sendBeacon', 'localStorage', 'setInterval', 'addEventListener(\'submit\'']) {
      assert.equal(body.includes(banned), false, 'the stub must not contain ' + banned);
    }
    // The page markup is unchanged, so the same script tag now loads a stub that issues no request at all.
    const home = await previewWorker.fetch(request('/'), env);
    assert.match(await home.text(), /<script src="visitor-stats\.js\?[^"]+" defer><\/script>/,
      'the landing page still loads its script tag unchanged, and the Worker answers that path with the stub');
    const page = await previewWorker.fetch(request('/index.html'), env);
    await page.text();
    assert.deepEqual(fetchCalls, [ 'https://' + env.ACCESS_TEAM_DOMAIN + '/cdn-cgi/access/certs' ],
      'only the JWKS lookup may leave the preview Worker');
  });

  const widget = { hidden: false };
  const document = {
    readyState: 'loading',
    querySelector: (selector) => (selector === '.visitor-stats' ? widget : null),
    addEventListener(name, listener) { this.listener = [name, listener]; }
  };
  vm.runInNewContext(visitorStatsStubSource, { document, console });
  assert.equal(document.listener[0], 'DOMContentLoaded');
  assert.equal(widget.hidden, false, 'nothing is hidden before the page is parsed');
  document.listener[1]();
  assert.equal(widget.hidden, true, 'the stub hides the statistics widget');
});

test('encoded traversal, dot segments and case variants never escape the preview allowlist', async () => {
  const { env } = createPreviewEnv();
  const forbidden = [
    '/../worker/src/index.js', '/%2e%2e/worker/src/index.js', '/%2E%2E%2Fworker%2Fsrc%2Findex.js',
    '/..%2f_worker.js', '/%2e%2e/_worker.js', '/%2e%2e/worker/wrangler.production.toml',
    '/%5c..%5cworker%5csrc%5cindex.js', '/account/../_worker.js',
    '/style.css%00.js', '/index.html%00.png', '//admin/index.html', '/%2fadmin%2findex.html',
    '/api/public/../../worker/src/index.js', '/index.html/.%2e/.%2e/worker/src/index.js',
    '/%252e%252e/worker/src/index.js', '/api%2f..%2f..%2fworker/src/index.js'
  ];
  await withPreview(env, async ({ request }) => {
    for (const path of forbidden) {
      const response = await previewWorker.fetch(request(path), env);
      assert.equal(response.status, 404, path + ' must not resolve outside the allowlist');
      assertPreviewHeaders(response, path);
      const body = await response.text();
      assert.doesNotMatch(body, /PBKDF2|RESEND_API_KEY|database_id|SELECT .* FROM/i, path + ' must not echo source');
    }
    // A single encoded dot segment is folded away by the URL parser onto the same allowlisted file, so it cannot be
    // used to name a second path, and the Worker never re-resolves a decoded dot against the bundle.
    const dotted = await previewWorker.fetch(request('/%2e/style.css'), env);
    assert.equal(dotted.status, 200, 'a dot segment collapses onto the allowlisted file');
    assert.equal(await dotted.text(), assetBodies.get('/style.css').toString('utf8'));

    // Case variants of allowed paths stay closed rather than half-resolving to something else.
    for (const path of ['/INDEX.HTML', '/Style.CSS', '/API/Public/Site', '/Account/Dashboard', '/Preview-Notice.js', '/api-config.JS']) {
      const response = await previewWorker.fetch(request(path), env);
      assert.equal(response.status, 404, path + ' is not an allowlist entry in this case');
    }
    // The host lock is case-insensitive: the same origin in another casing is still the preview.
    const mixed = await previewWorker.fetch(request('/', { host: 'Preview.Zarbang.IR' }), env);
    assert.equal(mixed.status, 200, 'the preview hostname match must not be defeated by casing');
  });
});

test('a valid Access signature from an unlisted identity, or a missing allowlist, never reaches preview data', async () => {
  const { env } = createPreviewEnv();
  await withPreview(env, async () => {
    const cases = [
      ['unlisted-email', signPreviewToken(env, { payload: { email: 'intruder@example.invalid' } }), 403],
      ['missing-email', signPreviewToken(env, { payload: { email: undefined } }), 403],
      ['critical-header', signPreviewToken(env, { header: { crit: ['bz'] } }), 401],
      ['lifetime-too-long', signPreviewToken(env, { payload: { exp: Math.floor(Date.now() / 1000) + 86400 } }), 401],
      ['issued-in-future', signPreviewToken(env, { payload: { iat: Math.floor(Date.now() / 1000) + 3600 } }), 401],
      ['non-canonical-team', null, 503]
    ];
    for (const [label, token, status] of cases) {
      const target = label === 'non-canonical-team'
        ? { ...env, ACCESS_TEAM_DOMAIN: 'zarbang.cloudflareaccess.com.evil.test/' }
        : env;
      const response = await previewWorker.fetch(makeRequest('/api/public/site', { token: token || 'x' }), target);
      assert.equal(response.status, status, label);
      assertPreviewHeaders(response, label);
      const payload = await response.json();
      assert.deepEqual(Object.keys(payload), ['error'], label + ' answers with an error only');
      assert.doesNotMatch(JSON.stringify(payload), /preview-orbit-vessel|preview-fold-study|preview-still-form|ENCRYPTION|RESEND/i,
        label + ' leaks no preview catalog or secret material');
    }
    for (const allowlist of ['', '   ', 'owner@example.invalid, broken', '*@example.invalid']) {
      const response = await previewWorker.fetch(makeRequest('/', { token: signPreviewToken(env) }), { ...env, ACCESS_ALLOWED_EMAILS: allowlist });
      assert.equal(response.status, 503, JSON.stringify(allowlist) + ' is not a usable allowlist');
    }
    const listed = await previewWorker.fetch(makeRequest('/api/public/site', { token: signPreviewToken(env, { payload: { email: ' OWNER@EXAMPLE.INVALID ' } }) }), env);
    assert.equal(listed.status, 200, 'the allowlist matches after trimming and case folding');
  });
});

test('preview migrations stay invisible to production migration discovery', async () => {
  const migrationsUrl = new URL('../worker/migrations/', import.meta.url);
  const storeUrl = new URL('store/', migrationsUrl);
  const visitorUrl = new URL('visitor/', migrationsUrl);
  const previewUrl = new URL('preview/', migrationsUrl);
  const local = (url) => new URL(url, repoUrl);

  const previewNames = (await readdir(previewUrl)).filter((name) => name.endsWith('.sql')).sort();
  assert.deepEqual(previewNames, ['0001_preview.sql']);
  const previewPaths = previewNames.map((name) => 'migrations/preview/' + name);

  const productionPatterns = [];
  for (const file of ['worker/wrangler.toml', 'worker/wrangler.production.toml']) {
    const config = await readFile(local(file), 'utf8');
    const blocks = [...config.matchAll(/\[\[d1_databases\]\]([\s\S]*?)(?=\n\[\[|\n\[vars\]|$)/g)].map((m) => m[1]);
    assert.ok(blocks.length >= 1, file + ' declares D1 bindings');
    for (const block of blocks) {
      const binding = (block.match(/^\s*binding\s*=\s*"([^"]*)"/m) || [])[1];
      const pattern = (block.match(/^\s*migrations_pattern\s*=\s*"([^"]*)"/m) || [])[1];
      assert.ok(binding && pattern, file + ': every binding pins a migrations_pattern');
      assert.equal(/^migrations\/(store|visitor)\/\*\.sql$/.test(pattern), true,
        file + ' pattern for ' + binding + ' must stay anchored to its own directory');
      productionPatterns.push(pattern);
    }
  }
  assert.deepEqual([...new Set(productionPatterns)].sort(), ['migrations/store/*.sql', 'migrations/visitor/*.sql']);
  for (const pattern of productionPatterns) {
    for (const path of previewPaths) {
      assert.equal(matchesGlob(path, pattern), false, pattern + ' must never select ' + path);
    }
  }

  // The anchored pattern is the actual guard: a recursive listing of the shared migrations directory would pull the
  // preview file into a production apply, which is why no discovery step may scan the root.
  const recursive = [];
  for (const dir of ['store/', 'visitor/', 'preview/']) {
    for (const name of await readdir(new URL(dir, migrationsUrl))) {
      if (name.endsWith('.sql')) recursive.push('migrations/' + dir.slice(0, -1) + '/' + name);
    }
  }
  assert.equal(recursive.some((path) => matchesGlob(path, 'migrations/**/*.sql')), true,
    'an unanchored recursive pattern would reach the preview migrations');

  const storeNames = (await readdir(storeUrl)).filter((name) => name.endsWith('.sql')).sort();
  const visitorNames = (await readdir(visitorUrl)).filter((name) => name.endsWith('.sql')).sort();
  assert.equal(storeNames.some((name) => /preview/i.test(name)), false);
  assert.equal(visitorNames.some((name) => /preview/i.test(name)), false);

  // Applying the production store schema must not create the preview tables, and vice versa.
  const store = new DatabaseSync(':memory:');
  try {
    for (const name of storeNames) store.exec(await readFile(new URL(name, storeUrl), 'utf8'));
    const storeTables = new Set(store.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
    const preview = new DatabaseSync(':memory:');
    preview.exec(previewSql);
    const previewTables = preview.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
    assert.equal(previewTables.every((table) => table === 'products' || table === 'site_pages' || table === 'site_settings'), true);
    assert.equal(previewTables.filter((table) => storeTables.has(table)).length, 3,
      'the preview reuses three table names, so a stray pattern would merge data rather than stay isolated');
    preview.close();
  } finally { store.close(); }
});

test('the preview build contains only public assets plus preview account files and leaves the Pages output untouched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zarbang-preview-build-'));
  const pagesDir = await mkdtemp(join(tmpdir(), 'zarbang-pages-build-'));
  try {
    const preview = await buildPreviewOutput({ outDir: dir });
    assert.deepEqual(preview.files, [...PREVIEW_FILES].sort());
    assert.equal(preview.files.includes('account/auth.js'), false, 'real account script must never enter the preview bundle');
    assert.equal(preview.files.includes('account/account.js'), false);
    assert.equal(preview.files.includes('account/dashboard.js'), false);
    assert.equal(preview.files.includes('_worker.js'), false);
    assert.equal(preview.files.includes('coming-soon.html'), false);
    assert.equal(preview.files.includes('robots.txt'), false);
    assert.equal(preview.files.includes('sitemap.xml'), false);
    assert.equal(preview.files.some((file) => file.startsWith('admin/') || file.startsWith('login/')), false);
    assert.equal(preview.files.length, 29, 'the preview bundle is the Pages set plus account and banner files');
    assert.deepEqual(
      ['visitor-stats.js', 'preview-notice.js', 'preview-notice.css'].map((file) => previewSource(file)),
      ['worker/preview-visitor-stats.js', 'worker/preview-notice.js', 'worker/preview-notice.css'],
      'the banner and heartbeat paths must resolve to their preview sources'
    );
    assert.equal(previewSource('index.html'), 'index.html', 'the landing page itself is never swapped for a variant');
    assert.equal(previewSource('account/auth.html'), 'worker/_public/account/auth.html');
    for (const file of PREVIEW_FILES) {
      const written = await readFile(join(dir, file));
      const source = await readFile(new URL(previewSource(file), repoUrl));
      assert.equal(written.compare(source), 0, file + ' must be copied byte for byte');
      assert.equal(written.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, file + ' must not carry a BOM');
    }
    assert.equal((await readFile(join(dir, 'visitor-stats.js'))).compare(Buffer.from(visitorStatsStubSource, 'utf8')), 0,
      'the bundle heartbeat must be the stub');
    assert.equal((await readFile(join(dir, 'index.html'))).includes('preview-notice'), false,
      'the banner is injected at serve time, so the bundle document stays byte-identical');
    const pages = await buildPagesOutput({ outDir: pagesDir });
    assert.deepEqual(pages.files, [...PAGES_OUTPUT_PATHS], 'the public Pages allowlist must remain exactly as before');
    assert.equal(pages.files.some((file) => file.startsWith('terms/')), true,
      'the draft Terms page is the one document the public gate serves in every mode');
    assert.equal(preview.files.some((file) => file.startsWith('terms/')), false,
      'the preview bundle stays without a Terms copy; its Worker answers that path with a 404 by design');
    assert.equal(pages.files.includes('_worker.js'), true);
    assert.equal(pages.files.some((file) => file.startsWith('account/')), false, 'account assets must never enter the public Pages output');
    assert.equal(pages.files.includes('preview-account.js'), false);
    for (const file of ['preview-notice.js', 'preview-notice.css', 'preview-visitor-stats.js']) {
      assert.equal(pages.files.includes(file), false, file + ' is a preview-only file and must not be published');
    }
    assert.equal((await readFile(join(pagesDir, 'visitor-stats.js'))).compare(Buffer.from(shippedVisitorStatsSource, 'utf8')), 0,
      'the published heartbeat must stay the real script');
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(pagesDir, { recursive: true, force: true });
  }
});
