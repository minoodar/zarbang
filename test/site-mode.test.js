import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/src/index.js';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import { createSession } from '../worker/src/auth.js';
import { SITE_MODES, SITE_MODE_DEFAULT } from '../worker/src/validation.js';
import { hashTermsText } from '../worker/src/terms-store.js';
import { PAGES_FILES, PAGES_RELOCATED } from '../scripts/build-pages.mjs';

// Managed Site Mode. Three promises are checked here against the real handler and a real SQLite database:
// the mode is a stored setting (so the owner switches it without a redeploy), its default is fail-closed (a database
// with no row, or a value this build does not know, serves the notice instead of opening the shop), and nothing else
// moves when it changes — the admin panel, the login page and the Terms document answer identically in both modes, and
// the customer, entry and payment gates stay as closed as they were.
// Local evidence only: no deployed database, no Cloudflare setting, no real message.

const root = 'https://zarbang.test';
const storeUrl = new URL('../worker/migrations/store/', import.meta.url);
const storeSql = await Promise.all((await readdir(storeUrl)).filter((n) => n.endsWith('.sql')).sort()
  .map(async (name) => readFile(new URL(name, storeUrl), 'utf8')));

// The asset layer reads the files actually shipped under worker/_public, so a passing reachability check also proves
// the document, stylesheet and script exist on disk. Clean URLs answer 200, matching the real layer for the paths
// serveAssets asks about.
const PUBLIC_DIR = new URL('../worker/_public/', import.meta.url);
const ASSET_FILES = new Map([
  ['/login/', 'login/index.html'], ['/login/login.css', 'login/login.css'], ['/login/login.js', 'login/login.js'],
  ['/admin/', 'admin/index.html'], ['/admin/admin.css', 'admin/admin.css'], ['/admin/admin.js', 'admin/admin.js'],
  ['/terms/', 'terms/index.html'], ['/terms/terms.css', 'terms/terms.css'], ['/terms/terms.js', 'terms/terms.js']
]);

function assetStub() {
  return { ASSETS: { fetch: async (request) => {
    const path = new URL(request.url).pathname;
    const file = ASSET_FILES.get(path);
    if (!file) return new Response('{"error":"Not found"}', { status: 404, headers: { 'Content-Type': 'application/json' } });
    const body = await readFile(new URL(file, PUBLIC_DIR), 'utf8');
    const type = path.endsWith('.css') ? 'text/css; charset=utf-8'
      : path.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8';
    return new Response(body, { status: 200, headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=0, must-revalidate' } });
  } } };
}

function createEnv() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const sql of storeSql) db.exec(sql);
  return { env: { DB: createSqliteD1(db), HASH_KEY: 'site-mode-test-hash-key-0123456789abcdef', PUBLIC_ORIGIN: root, ENVIRONMENT: 'local', ...assetStub() }, db };
}

async function adminSession(env) {
  const session = await createSession(env);
  return { id: session.id, token: session.token, csrf: session.csrf };
}

// Mirrors what a signed-in browser sends: the HttpOnly session cookie, the double-submit CSRF cookie and header, and
// an Origin equal to the request origin. Each option peels one of those away so the guard can be proven separately.
async function modeRequest(env, { method = 'GET', body, session, origin = root, csrfHeader = true, csrfCookie } = {}) {
  const headers = { Origin: origin };
  if (session) {
    const parts = ['__Host-zarbang_session=' + session.token];
    const csrf = csrfCookie === undefined ? session.csrf : csrfCookie;
    if (csrf !== null) parts.push('__Host-zarbang_csrf=' + csrf);
    headers.Cookie = parts.join('; ');
    if (csrfHeader) headers['X-CSRF-Token'] = csrf === null ? 'a-header-only-token' : csrf;
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await worker.fetch(new Request(root + '/api/admin/site-mode', { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch (_) { payload = text; }
  return { status: response.status, payload, headers: response.headers };
}

function countRow(db, sql, ...args) { return db.prepare(sql).get(...args).n; }
function settingRow(db) { return db.prepare('SELECT setting_value FROM site_settings WHERE setting_key = ?').get('site_mode'); }
function auditTuples(db) {
  return db.prepare('SELECT action, entity_type, entity_id FROM audit_log ORDER BY created_at, rowid').all()
    .map((row) => [row.action, row.entity_type, row.entity_id].join('/'));
}
function storeMode(db, value) {
  db.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=excluded.updated_at')
    .run('site_mode', value, 1700000000000);
}
// The store migration predates the mobile field, so a test that wants four contact facts writes the row the way the
// admin panel writes it: one upsert into the same key/value table, no schema change anywhere.
function storeMobile(db) {
  db.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=excluded.updated_at')
    .run('phone_mobile', '0912-000-0000', 1700000000000);
}
// Publishing is normally an owner action through the admin panel. A test that only needs "a version exists" writes the
// append-only row the same way the publish endpoint does, so the mode gate can be examined without dragging the whole
// terms-management surface into this file.
async function publishTermsRow(db, version, fa, en) {
  db.prepare('INSERT INTO terms_versions(version, fa_text, en_text, fa_sha256, en_sha256, published_at, created_at, restored_from)'
    + ' VALUES (?, ?, ?, ?, ?, ?, ?, NULL)')
    .run(version, fa, en, await hashTermsText(fa), await hashTermsText(en), 1700000000000, 1700000000000);
}
async function publicSite(env) {
  const response = await worker.fetch(new Request(root + '/api/public/site'), env);
  return { status: response.status, payload: await response.json() };
}

test('the mode contract is two named modes with the closed value as its fail-closed default', async () => {
  assert.deepEqual(SITE_MODES.slice(), ['full_site', 'coming_soon']);
  assert.equal(SITE_MODE_DEFAULT, 'coming_soon', 'losing the stored setting must never open the shop by accident');
  const { env, db } = createEnv();
  try {
    assert.equal(countRow(db, 'SELECT COUNT(*) AS n FROM site_settings WHERE setting_key = ?', 'site_mode'), 0, 'no migration or seed may pre-select a mode');
    const session = await adminSession(env);
    const state = await modeRequest(env, { session });
    assert.equal(state.status, 200);
    assert.deepEqual(state.payload, { modes: ['full_site', 'coming_soon'], mode: 'coming_soon', stored: false, unrecognized: false, updatedAt: null });
    const site = await publicSite(env);
    assert.equal(site.payload.siteMode, 'coming_soon', 'a database with no mode row serves the notice, not the catalog');
    assert.equal(site.payload.catalogOpen, false);
    assert.equal(site.payload.apiVersion, 1, 'the catalog payload keeps its shape for older bundles');
  } finally { db.close(); }
});

// The reason the default is closed: a restored backup that predates the setting, or a database that never had the
// row written, must not hand visitors the catalog. Every public read path is checked, plus the owner's way out.
test('a database that never stored a mode exposes no catalog on any public path', async () => {
  const { env, db } = createEnv();
  try {
    seedProduct(db);
    const site = await publicSite(env);
    assert.deepEqual(site.payload.products, [], 'the seeded row must not survive the missing-setting case');
    assert.deepEqual(Object.keys(site.payload.pages), []);
    assert.equal(JSON.stringify(site.payload).includes('Orbit Vessel'), false, 'no product title in the body');
    const catalog = await jsonGet(env, '/api/public/products');
    assert.deepEqual(catalog.body, { products: [], catalogOpen: false }, 'a plain empty list, not an error');
    const page = await worker.fetch(new Request(root + '/api/public/pages/rules'), env);
    assert.equal(page.status, 404, 'a content page is indistinguishable from an unknown key while closed');
    const status = await jsonGet(env, '/api/public/status');
    assert.deepEqual(status.body, { siteMode: 'coming_soon', catalogOpen: false, apiVersion: 1 },
      'the Pages edge reads the closed answer, so it delivers the notice');
    const session = await adminSession(env);
    const opened = await modeRequest(env, { method: 'PUT', body: { mode: 'full_site', confirm: true }, session });
    assert.deepEqual({ mode: opened.payload.mode, stored: opened.payload.stored, previousMode: opened.payload.previousMode, changed: opened.payload.changed },
      { mode: 'full_site', stored: true, previousMode: 'coming_soon', changed: true }, 'one confirmed switch opens the site');
    assert.equal((await publicSite(env)).payload.products.length, 1, 'and the catalog returns immediately');
  } finally { db.close(); }
});

test('a switch is stored once, reported with its origin and reversible', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    const first = await modeRequest(env, { method: 'PUT', body: { mode: 'full_site', confirm: true }, session });
    assert.equal(first.status, 200);
    assert.deepEqual(first.payload, { mode: 'full_site', stored: true, unrecognized: false, updatedAt: first.payload.updatedAt, previousMode: 'coming_soon', changed: true });
    assert.ok(Number.isSafeInteger(first.payload.updatedAt) && first.payload.updatedAt > 0, 'the panel needs a real save time');
    assert.equal(settingRow(db).setting_value, 'full_site');
    assert.equal(countRow(db, 'SELECT COUNT(*) AS n FROM site_settings WHERE setting_key = ?', 'site_mode'), 1, 'the upsert must not accumulate rows');

    // A fresh handler over the same database: the mode is durable data, not request state.
    const reopened = { ...env, DB: createSqliteD1(db) };
    const again = await modeRequest(reopened, { session });
    assert.equal(again.payload.mode, 'full_site');
    assert.equal(again.payload.stored, true);
    assert.equal((await publicSite(reopened)).payload.siteMode, 'full_site');

    const back = await modeRequest(reopened, { method: 'PUT', body: { mode: 'coming_soon', confirm: true }, session });
    assert.equal(back.payload.mode, 'coming_soon');
    assert.equal(back.payload.previousMode, 'full_site');
    assert.equal(countRow(db, 'SELECT COUNT(*) AS n FROM site_settings WHERE setting_key = ?', 'site_mode'), 1);
  } finally { db.close(); }
});

test('an unconfirmed or unknown mode is rejected and writes nothing', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    assert.deepEqual(auditTuples(db), []);
    const cases = [
      [{ mode: 'maintenance', confirm: true }, 'Site mode is not recognized'],
      [{ mode: 'coming soon', confirm: true }, 'Site mode is not recognized'],
      [{ mode: 'COMING_SOON', confirm: true }, 'Site mode is not recognized'],
      [{ mode: 'FULL_SITE', confirm: true }, 'Site mode is not recognized'],
      [{ mode: '', confirm: true }, 'Site mode is not recognized'],
      [{ confirm: true }, 'Site mode is not recognized'],
      [{ mode: 1, confirm: true }, 'Site mode is not recognized'],
      [{ mode: 'coming_soon' }, 'Switching the site mode must be confirmed'],
      [{ mode: 'coming_soon', confirm: 'true' }, 'Switching the site mode must be confirmed'],
      [{ mode: 'coming_soon', confirm: 1 }, 'Switching the site mode must be confirmed'],
      [{ mode: 'coming_soon', confirm: false }, 'Switching the site mode must be confirmed'],
      [{ mode: 'coming_soon', confirm: true, phone: '+989120000000' }, 'Site mode settings contain unsupported fields'],
      [{ mode: 'coming_soon', confirm: true, entries: [] }, 'Site mode settings contain unsupported fields']
    ];
    for (const [body, message] of cases) {
      const rejected = await modeRequest(env, { method: 'PUT', body, session });
      assert.equal(rejected.status, 400, JSON.stringify(body) + ' must be rejected');
      assert.equal(rejected.payload.error, message, JSON.stringify(body));
    }
    const arrayBody = await modeRequest(env, { method: 'PUT', body: ['coming_soon'], session });
    assert.equal(arrayBody.status, 400);
    assert.equal(arrayBody.payload.error, 'Request body must be an object', 'the shared JSON gate rejects an array before the mode validator runs');
    const scalarBody = await modeRequest(env, { method: 'PUT', body: 'coming_soon', session });
    assert.equal(scalarBody.status, 400);
    assert.equal(scalarBody.payload.error, 'Request body must be an object');

    assert.equal(countRow(db, 'SELECT COUNT(*) AS n FROM site_settings WHERE setting_key = ?', 'site_mode'), 0, 'a rejected switch must leave no row');
    assert.deepEqual(auditTuples(db), [], 'a rejected switch must leave no audit row');
    assert.equal((await publicSite(env)).payload.siteMode, 'coming_soon', 'a rejected body must leave the closed default standing');
  } finally { db.close(); }
});

test('the mode routes keep the admin session, CSRF and same-origin checks', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    const anonGet = await modeRequest(env, {});
    assert.equal(anonGet.status, 401);
    assert.equal(anonGet.payload.error, 'Authentication required');
    const anonPut = await modeRequest(env, { method: 'PUT', body: { mode: 'coming_soon', confirm: true } });
    assert.equal(anonPut.status, 401, 'a visitor must not be able to close the public site');
    assert.equal(countRow(db, 'SELECT COUNT(*) AS n FROM site_settings WHERE setting_key = ?', 'site_mode'), 0);

    const foreignOrigin = await modeRequest(env, { method: 'PUT', body: { mode: 'coming_soon', confirm: true }, session, origin: 'https://evil.example' });
    assert.equal(foreignOrigin.status, 403);
    assert.equal(foreignOrigin.payload.error, 'Origin check failed');
    const missingHeader = await modeRequest(env, { method: 'PUT', body: { mode: 'coming_soon', confirm: true }, session, csrfHeader: false });
    assert.equal(missingHeader.status, 403);
    assert.equal(missingHeader.payload.error, 'CSRF check failed');
    const missingCookie = await modeRequest(env, { method: 'PUT', body: { mode: 'coming_soon', confirm: true }, session, csrfCookie: null });
    assert.equal(missingCookie.status, 403, 'the double-submit cookie is required, not just the header');
    const forgedCookie = await modeRequest(env, { method: 'PUT', body: { mode: 'coming_soon', confirm: true }, session, csrfCookie: 'a-forged-double-submit-token' });
    assert.equal(forgedCookie.status, 403, 'the cookie must hash to the session record');
    assert.equal(countRow(db, 'SELECT COUNT(*) AS n FROM site_settings WHERE setting_key = ?', 'site_mode'), 0, 'a rejected request must not change the mode');

    // A revoked session is refused even though its token still hashes to a row, so a logged-out owner cannot keep
    // switching the public site from a stale cookie.
    db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?').run(Date.now() - 1000, session.id);
    assert.equal((await modeRequest(env, { session })).status, 401);
    assert.equal((await modeRequest(env, { method: 'PUT', body: { mode: 'coming_soon', confirm: true }, session })).status, 401);
  } finally { db.close(); }
});

test('every accepted switch writes one allowlisted audit row and no personal data', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    assert.deepEqual(auditTuples(db), []);
    await modeRequest(env, { method: 'PUT', body: { mode: 'coming_soon', confirm: true }, session });
    assert.deepEqual(auditTuples(db), ['site_mode.update/settings/coming_soon']);
    await modeRequest(env, { method: 'PUT', body: { mode: 'full_site', confirm: true }, session });
    assert.deepEqual(auditTuples(db), ['site_mode.update/settings/coming_soon', 'site_mode.update/settings/full_site'],
      'only the resulting mode is recorded — never the request body and never the operator');
    await modeRequest(env, { session });
    assert.equal(auditTuples(db).length, 2, 'a read must stay silent');
  } finally { db.close(); }
});

test('an unknown stored value falls back to the closed site and says so', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    storeMode(db, 'under_construction');
    const state = await modeRequest(env, { session });
    assert.equal(state.payload.mode, 'coming_soon', 'a value this build does not know must never open the shop');
    assert.equal(state.payload.unrecognized, true, 'the panel must be able to show the drift instead of hiding it');
    assert.equal(state.payload.stored, true);
    assert.equal(state.payload.updatedAt, 1700000000000, 'the save time still belongs to the damaged row');
    assert.equal((await publicSite(env)).payload.siteMode, 'coming_soon');
    assert.equal((await publicSite(env)).payload.catalogOpen, false, 'the damaged row cannot leak the catalog');
    assert.equal(settingRow(db).setting_value, 'under_construction', 'reading must not silently rewrite the owner data');

    const repaired = await modeRequest(env, { method: 'PUT', body: { mode: 'full_site', confirm: true }, session });
    assert.equal(repaired.payload.mode, 'full_site');
    assert.equal(repaired.payload.unrecognized, false);
    assert.equal(repaired.payload.previousMode, 'coming_soon');
  } finally { db.close(); }
});

test('the mode stays out of the settings whitelist on both settings surfaces', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    storeMobile(db);
    // The seeded database already stores keys the public payload must never echo, so this is a real whitelist check
    // rather than an empty-table accident.
    assert.ok(countRow(db, "SELECT COUNT(*) AS n FROM site_settings WHERE setting_key = 'default_gateway'"), 'the settings table holds non-public keys');
    await modeRequest(env, { method: 'PUT', body: { mode: 'coming_soon', confirm: true }, session });
    const adminResponse = await worker.fetch(new Request(root + '/api/admin/settings', { headers: { Cookie: '__Host-zarbang_session=' + session.token } }), env);
    const site = await publicSite(env);
    assert.deepEqual(Object.keys((await adminResponse.json()).settings).sort(),
      ['addressEn', 'addressFa', 'defaultGateway', 'phone', 'phoneMobile', 'visitorsChooseGateway']);
    assert.deepEqual(Object.keys(site.payload.settings), [],
      'a closed site carries no contact facts at all, not even empty ones');
    assert.equal('site_mode' in site.payload.settings, false);
    assert.equal(site.payload.siteMode, 'coming_soon', 'the mode travels as its own additive field');
    assert.deepEqual(site.payload.pages, {}, 'the closed mode delivers no content-page text');
    await modeRequest(env, { method: 'PUT', body: { mode: 'full_site', confirm: true }, session });
    const opened = await publicSite(env);
    assert.equal(opened.payload.pages.rules.title, 'Rules', 'the content pages keep their shape when the site reopens');
    assert.deepEqual(Object.keys(opened.payload.settings).sort(), ['address_en', 'address_fa', 'phone', 'phone_mobile'],
      'the open site is the only place the four contact facts appear, and the whitelist never widens');
    assert.equal('defaultGateway' in opened.payload.settings, false, 'no admin key rides along with the contact facts');
  } finally { db.close(); }
});

// One pass over every admin-facing URL, so the two modes can be compared as whole snapshots instead of a list of
// coincidences: any difference in status, robots policy, CSP, redirect target or body size shows up here.
async function surfaces(env, session) {
  const cookie = { Cookie: '__Host-zarbang_session=' + session.token };
  const read = async (path, headers) => {
    const response = await worker.fetch(new Request(root + path, { headers }), env);
    const body = await response.text();
    return {
      status: response.status, noindex: response.headers.get('X-Robots-Tag'),
      csp: response.headers.get('Content-Security-Policy'),
      location: response.headers.get('Location') ? new URL(response.headers.get('Location'), root).pathname : null,
      length: body.length
    };
  };
  const loginHtml = await (await worker.fetch(new Request(root + '/login/'), env)).text();
  return {
    login: await read('/login/', {}),
    loginFormCount: (loginHtml.match(/<form/g) || []).length,
    adminAnon: await read('/admin/', {}),
    adminAuth: await read('/admin/', cookie),
    adminJs: await read('/admin/admin.js', cookie),
    adminCss: await read('/admin/admin.css', cookie),
    unknownAdminAsset: await read('/admin/secret.txt', cookie),
    summary: await read('/api/admin/summary', cookie),
    gateways: await read('/api/admin/gateways', cookie),
    sessionsApi: await read('/api/admin/sessions', cookie),
    loginWhenSignedIn: await read('/login/', cookie)
  };
}

test('the admin surface answers identically in both site modes', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    const byMode = {};
    for (const mode of SITE_MODES) {
      assert.equal((await modeRequest(env, { method: 'PUT', body: { mode, confirm: true }, session })).status, 200, mode);
      byMode[mode] = await surfaces(env, session);
    }
    assert.deepEqual(byMode.coming_soon, byMode.full_site, 'switching the public mode must not hide, redirect or alter any admin surface');
    for (const mode of SITE_MODES) {
      const seen = byMode[mode];
      assert.equal(seen.login.status, 200, mode + ': the login page must stay reachable');
      assert.equal(seen.loginFormCount, 3, mode + ': the login, TOTP and first-setup forms are the whole flow');
      assert.equal(seen.adminAnon.status, 302, mode + ': an unauthenticated visitor is sent to login, never shown the panel');
      assert.equal(seen.adminAnon.location, '/login/');
      assert.equal(seen.adminAuth.status, 200, mode + ': the owner must never be locked out by a mode change');
      assert.equal(seen.adminJs.status, 200, mode + ': the panel scripts must load or the panel is unusable');
      assert.equal(seen.adminCss.status, 200, mode + ': the panel styles must load');
      assert.equal(seen.unknownAdminAsset.status, 404, mode + ': the asset allowlist still applies');
      assert.equal(seen.summary.status, 200, mode + ': admin APIs stay live in both modes');
      assert.equal(seen.gateways.status, 200, mode + ': the payment admin is unaffected by the public mode');
      assert.equal(seen.sessionsApi.status, 200, mode + ': session administration is unaffected');
      assert.equal(seen.loginWhenSignedIn.status, 302, mode + ': a signed-in owner is taken to the panel');
      assert.equal(seen.loginWhenSignedIn.location, '/admin/');
      for (const value of [seen.login, seen.adminAuth, seen.adminJs, seen.adminCss]) {
        assert.equal(value.noindex, 'noindex, nofollow', mode + ': the admin robots policy is unchanged');
        assert.match(value.csp || '', /script-src 'self'/, mode + ': the restrictive CSP still applies');
      }
    }
  } finally { db.close(); }
});

test('the status tab is served to the owner in the closed mode and hidden from visitors', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    await modeRequest(env, { method: 'PUT', body: { mode: 'coming_soon', confirm: true }, session });
    const panel = await (await worker.fetch(new Request(root + '/admin/', { headers: { Cookie: '__Host-zarbang_session=' + session.token } }), env)).text();
    assert.match(panel, /وضعیت سایت/, 'the status tab must be present in the served panel');
    assert.match(panel, /id="panel-status"/);
    const login = await (await worker.fetch(new Request(root + '/login/'), env)).text();
    assert.equal(login.includes('panel-status'), false, 'the login page must not leak the admin controls to an unauthenticated visitor');
    assert.equal(login.includes('وضعیت سایت'), false);
  } finally { db.close(); }
});

test('the Terms document is public exactly when the owner has published a version, whatever the site mode', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    const paths = ['/terms', '/terms/', '/terms/terms.css', '/terms/terms.js'];
    // One switch: the owner's publication record in terms_versions. A file inside the bundle is not that switch, so no
    // deploy can publish legal text, and the site mode is not it either, so the rules a customer is asked to accept
    // stay readable before the storefront trades. With nothing published every path answers the same controlled 404.
    for (const mode of SITE_MODES) {
      await modeRequest(env, { method: 'PUT', body: { mode, confirm: true }, session });
      for (const path of paths) {
        const response = await worker.fetch(new Request(root + path), env);
        const body = await response.text();
        assert.equal(response.status, 404, path + ' must stay unpublished in ' + mode);
        assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, nofollow', path + ' in ' + mode);
        assert.equal(body.includes('draft-banner'), false, path + ' in ' + mode + ': the bundle draft is not a fallback');
      }
    }

    publishTermsRow(db, 'zarbang-terms-v2', 'متن نمونهٔ فارسی.', 'Sample English published body.');
    await modeRequest(env, { method: 'PUT', body: { mode: 'coming_soon', confirm: true }, session });
    const whileClosed = await worker.fetch(new Request(root + '/terms/'), env);
    const closedText = await whileClosed.text();
    assert.equal(whileClosed.status, 200, 'a published version is readable while the shop is still closed');
    assert.ok(closedText.includes('Sample English published body.'), 'and it is the published text, not a placeholder');
    assert.ok(closedText.includes('متن نمونهٔ فارسی.'), 'the Persian panel is served on the same document');
    assert.equal(closedText.includes('draft-banner'), false, 'the published rendering never borrows the draft shell');
    assert.match(closedText, /^<!doctype html>\n<html lang="fa" dir="rtl">/, 'the document opens in the language it shows first');

    await modeRequest(env, { method: 'PUT', body: { mode: 'full_site', confirm: true }, session });
    const bare = await worker.fetch(new Request(root + '/terms'), env);
    assert.equal(bare.status, 302);
    assert.equal(new URL(bare.headers.get('Location'), root).pathname, '/terms/');
    const page = await worker.fetch(new Request(root + '/terms/'), env);
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('X-Robots-Tag'), 'noindex, follow',
      'a published document is not thereby asking to be indexed');
    assert.match(html, /<meta name="robots" content="noindex, follow">/, 'the document must not contradict its own header');
    assert.match(html, /<link rel="canonical" href="https:\/\/api\.zarbang\.ir\/terms\/">/, 'the legal page has exactly one URL');
    assert.match(html, /role="tablist"/);
    assert.match(html, /id="panel-fa"/);
    assert.match(html, /id="panel-en"/);
    assert.match(html, /href="\/login\/"/, 'the admin entry stays reachable from the legal page');
    assert.ok(html.includes('zarbang-terms-v2'));
    assert.ok(html.includes('Sample English published body.'), 'the text comes from the published row');
    assert.ok(html.includes('متن نمونهٔ فارسی.'), 'the Persian panel must be visible on the published document');
    assert.equal(html.includes('draft-banner'), false, 'the shipped draft banner must be replaced, not merged');
    for (const asset of ['/terms/terms.css', '/terms/terms.js']) {
      const res = await worker.fetch(new Request(root + asset), env);
      assert.equal(res.status, 200, asset);
      assert.equal(res.headers.get('X-Robots-Tag'), null, asset + ' must not inherit the admin noindex');
    }
    // Only the two known assets are reachable: the block must not degrade into a general file reader.
    for (const leak of ['/terms/index.html', '/terms/terms.html', '/terms/admin/index.html', '/terms/notes.txt']) {
      assert.equal((await worker.fetch(new Request(root + leak), env)).status, 404, leak + ' must not be served');
    }
  } finally { db.close(); }
});

test('switching modes leaves the customer, entry and payment gates exactly as they were', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    const probe = async () => {
      const register = await worker.fetch(new Request(root + '/api/customer/register', {
        method: 'POST', headers: { Origin: root, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'probe@example.test', password: 'a-strong-customer-password' })
      }), env);
      const csrf = await worker.fetch(new Request(root + '/api/customer/csrf', { headers: { Origin: root } }), env);
      const me = await worker.fetch(new Request(root + '/api/customer/me', { headers: { Origin: root } }), env);
      const entry = await worker.fetch(new Request(root + '/api/public/entries', {
        method: 'POST', headers: { Origin: root, 'Content-Type': 'application/json' }, body: JSON.stringify({ productSlug: 'orbit' })
      }), env);
      const account = await worker.fetch(new Request(root + '/account/'), env);
      const products = await worker.fetch(new Request(root + '/api/public/products', { headers: { Origin: root } }), env);
      const csrfToken = await worker.fetch(new Request(root + '/api/public/csrf', { headers: { Origin: root } }), env);
      return {
        register: register.status, csrf: csrf.status, me: me.status, entry: entry.status,
        account: account.status, accountRobots: account.headers.get('X-Robots-Tag'),
        // Only the status is compared here: the body of the catalog endpoints is the one thing the mode is allowed to
        // change, and the catalogue isolation test asserts exactly how far that change reaches.
        products: products.status,
        publicCsrf: csrfToken.status,
        flags: Object.keys(env).filter((key) => key.endsWith('_ENABLED')).sort()
      };
    };
    const before = await probe();
    assert.equal(before.register, 404, 'the customer surface is closed here because no flag is set');
    assert.equal(before.csrf, 404);
    assert.equal(before.me, 404);
    assert.equal(before.account, 404, 'the account documents are closed with the flags');
    assert.equal(before.entry, 400, 'the entry API rejects before its own gate and stays that way');
    assert.equal(before.products, 200, 'the public catalog keeps answering in either mode');
    assert.equal(before.publicCsrf, 200);
    assert.deepEqual(before.flags, [], 'this environment defines no customer feature flag at all');
    for (const mode of ['coming_soon', 'full_site', 'coming_soon']) {
      await modeRequest(env, { method: 'PUT', body: { mode, confirm: true }, session });
      assert.deepEqual(await probe(), before, mode + ': a mode switch must not open or close any other surface');
      assert.deepEqual(env.ENTRY_API_ENABLED, undefined, mode + ': the switch must not write environment-style flags');
    }
    assert.equal(countRow(db, 'SELECT COUNT(*) AS n FROM entries'), 0);
    assert.equal(countRow(db, 'SELECT COUNT(*) AS n FROM gateway_payments'), 0);
  } finally { db.close(); }
});

// One visible product, so that an empty catalog below proves the gate closed rather than the store being empty.
function seedProduct(db, slug = 'orbit-vessel', title = 'Orbit Vessel') {
  db.prepare(`INSERT INTO products(id, slug, title, description, specs_json, artwork_key, base_price_toman, entry_fee_toman, opens_at, closes_at, status, hidden, display_order, created_at, updated_at)
    VALUES (?, ?, ?, 'A printed form.', '[]', 'art-orbit', 1200000, 25000, NULL, NULL, 'open', 0, 1, ?, ?)`)
    .run('seed-' + slug, slug, title, 1700000000000, 1700000000000);
}

async function jsonGet(env, path, headers = {}) {
  const response = await worker.fetch(new Request(root + path, { headers }), env);
  return { status: response.status, body: await response.json(), headers: response.headers, text: null };
}

test('the public catalog is withheld by the API while the site is closed', async () => {
  const { env, db } = createEnv();
  try {
    seedProduct(db);
    storeMobile(db);
    const session = await adminSession(env);
    await modeRequest(env, { method: 'PUT', body: { mode: 'full_site', confirm: true }, session });
    const opened = await publicSite(env);
    assert.equal(opened.payload.products.length, 1, 'the open mode must deliver the catalog');
    assert.equal(opened.payload.catalogOpen, true, 'the flag tells the page that an empty list is real, not a closed shop');
    assert.equal(opened.payload.pages.rules.title, 'Rules', 'the content pages ride along while the site is open');

    await modeRequest(env, { method: 'PUT', body: { mode: 'coming_soon', confirm: true }, session });
    const closedSite = await publicSite(env);
    assert.deepEqual(closedSite.payload.products, [], 'a closed site delivers no catalog rows at all');
    assert.equal(closedSite.payload.catalogOpen, false);
    assert.deepEqual(Object.keys(closedSite.payload.pages), [], 'the content pages are full-site content too');
    assert.deepEqual(closedSite.payload.settings, {},
      'the contact facts are full-site content like everything else behind the gate, so a closed site carries none');
    assert.equal(JSON.stringify(closedSite.payload).includes('Orbit Vessel'), false, 'no product title may survive in the payload');
    assert.equal(JSON.stringify(closedSite.payload).includes('1200000'), false, 'no price may survive either');

    const catalog = await jsonGet(env, '/api/public/products');
    assert.equal(catalog.status, 200, 'a plain empty list keeps an older bundle on its normal path instead of an error');
    assert.deepEqual(catalog.body, { products: [], catalogOpen: false });
    const page = await worker.fetch(new Request(root + '/api/public/pages/rules'), env);
    const pageText = await page.text();
    assert.equal(page.status, 404, 'a content page is full-site content, so a closed site answers it as a missing page');
    assert.deepEqual(JSON.parse(pageText), { error: 'Page not found' });
    const missing = await worker.fetch(new Request(root + '/api/public/pages/no-such-page'), env);
    assert.equal(missing.status, 404);
    assert.equal(await missing.text(), pageText, 'the closed answer is indistinguishable from an unknown key');

    await modeRequest(env, { method: 'PUT', body: { mode: 'full_site', confirm: true }, session });
    const reopened = await publicSite(env);
    assert.equal(reopened.payload.products.length, 1, 'restoring the mode restores the catalog with no other change');
    assert.deepEqual(Object.keys(reopened.payload.settings).sort(), ['address_en', 'address_fa', 'phone', 'phone_mobile'],
      'and the same four whitelisted facts come back, which proves the closed answer was gating, not deletion');
    assert.equal(reopened.payload.products[0].name || reopened.payload.products[0].title, 'Orbit Vessel');
    const again = await jsonGet(env, '/api/public/pages/rules');
    assert.equal(again.status, 200, 'the same request works again the moment the site reopens');
    assert.equal(again.body.title, 'Rules');
  } finally { db.close(); }
});

test('the catalog gate stops at the public edge and never touches the admin', async () => {
  const { env, db } = createEnv();
  try {
    seedProduct(db);
    const session = await adminSession(env);
    await modeRequest(env, { method: 'PUT', body: { mode: 'coming_soon', confirm: true }, session });
    const cookie = { Cookie: '__Host-zarbang_session=' + session.token };
    const adminProducts = await jsonGet(env, '/api/admin/products', cookie);
    assert.equal(adminProducts.status, 200, 'the owner must be able to work on the catalog while the public site is closed');
    assert.equal(adminProducts.body.products.length, 1, 'the admin list keeps the hidden and draft rows it has always kept');
    assert.equal(adminProducts.body.products[0].title, 'Orbit Vessel');
    const summary = await jsonGet(env, '/api/admin/summary', cookie);
    assert.equal(summary.status, 200, 'the dashboard is unaffected by the public mode');
    // An unauthenticated caller gets the same 401 in the closed mode as in the open one: the gate restricts content,
    // it never becomes an authentication path.
    const anon = await jsonGet(env, '/api/admin/products');
    assert.equal(anon.status, 401);
  } finally { db.close(); }
});

test('the closed catalog is the same answer for every user-agent', async () => {
  const { env, db } = createEnv();
  try {
    seedProduct(db);
    await modeRequest(env, { method: 'PUT', body: { mode: 'coming_soon', confirm: true }, session: await adminSession(env) });
    const agents = [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'curl/8.5.0',
      ''
    ];
    const leaks = ['Orbit Vessel', 'printed form', '1200000', 'Rules', 'markdown'];
    // Every public read path, including the one the published page actually uses, so no client can be served the
    // catalog while another is refused it — the shape of a cloaking bug.
    for (const path of ['/api/public/site', '/api/public/products', '/api/public/pages/rules', '/api/public/status']) {
      const seen = [];
      for (const userAgent of agents) {
        const response = await worker.fetch(new Request(root + path, { headers: userAgent ? { 'User-Agent': userAgent } : {} }), env);
        seen.push(response.status + ' ' + await response.text());
      }
      assert.equal(new Set(seen).size, 1, path + ': an answer that depends on the User-Agent header is an answer that leaks');
      if (path === '/api/public/status') continue;
      for (const leak of leaks) {
        assert.equal(seen[0].includes(leak), false, path + ' must not carry ' + JSON.stringify(leak) + ' for any client');
      }
    }
  } finally { db.close(); }
});

test('the status endpoint answers with the mode and nothing else', async () => {
  const { env, db } = createEnv();
  try {
    seedProduct(db);
    const session = await adminSession(env);
    await modeRequest(env, { method: 'PUT', body: { mode: 'full_site', confirm: true }, session });
    const opened = await jsonGet(env, '/api/public/status');
    assert.equal(opened.status, 200, 'the Pages gate must be readable without a session in either mode');
    assert.deepEqual(Object.keys(opened.body).sort(), ['apiVersion', 'catalogOpen', 'siteMode']);
    assert.deepEqual(opened.body, { siteMode: 'full_site', catalogOpen: true, apiVersion: 1 });
    assert.match(opened.headers.get('Cache-Control') || '', /max-age=15/, 'the edge polls this per request, so it needs a short cache');
    await modeRequest(env, { method: 'PUT', body: { mode: 'coming_soon', confirm: true }, session });
    const closed = await jsonGet(env, '/api/public/status');
    assert.deepEqual(closed.body, { siteMode: 'coming_soon', catalogOpen: false, apiVersion: 1 });
    assert.equal(JSON.stringify(closed.body).includes('Orbit Vessel'), false, 'the endpoint that drives the gate must not itself carry the catalog');
    // A value this build does not know closes here too, exactly as everywhere else: the gate never has to guess.
    storeMode(db, 'under_construction');
    assert.deepEqual((await jsonGet(env, '/api/public/status')).body, { siteMode: 'coming_soon', catalogOpen: false, apiVersion: 1 });
  } finally { db.close(); }
});

const siteScript = await readFile(new URL('../site.js', import.meta.url), 'utf8');
const sampleCatalog = { products: [{ id: 'orbit', name: 'Orbit Vessel', description: 'A printed form.', sample: false, status: 'open', basePriceToman: 1200000, entryFeeToman: 25000, opensAt: null, closesAt: null, specifications: {}, artwork: 'art-orbit' }] };

async function runPublicScript(payload, options = {}) {
  const announcement = { hidden: true };
  const classes = new Set();
  const replaced = [];
  const elements = {
    'product-grid': { innerHTML: '', textContent: '' },
    'product-details': { innerHTML: '', textContent: '' },
    'join-form': { checkValidity: () => true, reportValidity() {}, addEventListener() {} },
    'form-message': { textContent: '' },
    'coming-soon': announcement
  };
  const seal = { src: '', attributes: {}, setAttribute(name, value) { this.attributes[name] = value; } };
  const badge = { hidden: false, href: '', querySelector(selector) { return selector === '.zt__seal' ? seal : null; } };
  const disc = {
    attributes: { href: '#products', 'aria-label': 'Zarbang — explore objects' },
    getAttribute(name) { return name in this.attributes ? this.attributes[name] : null; },
    setAttribute(name, value) { this.attributes[name] = value; }
  };
  const window = {
    // apiUrl() only calls the catalog when an API base is configured or the host is a dev origin, so the stub
    // pins the base instead of relying on the hostname.
    ZARBANG_API_BASE: 'https://api.zarbang.test',
    location: { protocol: 'http:', hostname: 'zarbang.test', hash: options.hash || '', pathname: '/', search: '' },
    history: { replaceState: (_state, _title, url) => replaced.push(url) },
    fetch: async (url) => (url.endsWith('/api/public/site')
      ? { ok: true, json: async () => { if (payload instanceof Error) throw payload; return payload; } }
      : { ok: false, json: async () => ({}) }),
    setTimeout, clearTimeout, console: { warn() {} }
  };
  vm.runInNewContext(siteScript, {
    window,
    document: {
      getElementById: (id) => elements[id],
      querySelector: (selector) => (selector === '.zt' ? badge : selector === '.landing__disc' ? disc : null),
      body: { classList: { add: (name) => classes.add(name), contains: (name) => classes.has(name) } }
    },
    Promise, Intl, Date, Number, String, Object, Array, encodeURIComponent, isNaN
  });
  // The catalog handler is a promise chain, so one macrotask tick is needed before the DOM stub reflects it.
  await new Promise((resolve) => setImmediate(resolve));
  return { classes, announcement, replaced, elements, disc };
}

test('the shipped bundle shows the announcement only for the exact coming_soon value', async () => {
  // This is the payload the gated API actually answers with while the site is closed: an empty list, so the sample
  // cards the page renders before the first response are removed instead of repainted.
  const soon = await runPublicScript({ products: [], pages: {}, catalogOpen: false, siteMode: 'coming_soon' }, { hash: '#object-orbit' });
  assert.equal(soon.classes.has('is-coming-soon'), true, 'coming_soon must add the body class the CSS keys on');
  assert.equal(soon.announcement.hidden, false, 'coming_soon must un-hide the announcement');
  assert.equal(soon.elements['product-grid'].innerHTML, '', 'the inline sample catalog is removed from the document, not only hidden');
  assert.equal(soon.elements['product-details'].innerHTML, '', 'and so are the sample detail blocks with their anchors');
  assert.deepEqual(soon.replaced, ['/#main'], 'a deep link into a now-hidden section is rewritten to the top of the page');
  assert.equal(soon.disc.attributes.href, '#coming-soon', 'the hero must not invite a jump into the hidden catalog');
  assert.equal(soon.disc.attributes['aria-label'], 'Zarbang — collection status', 'the accessible name must follow the new destination');
  const noHash = await runPublicScript({ products: [], siteMode: 'coming_soon' });
  assert.equal(noHash.announcement.hidden, false);
  assert.deepEqual(noHash.replaced, [], 'the address must stay untouched when there is no stale fragment');

  const variants = [
    ['full_site', { ...sampleCatalog, siteMode: 'full_site' }],
    ['absent field', { ...sampleCatalog }],
    ['unknown value', { ...sampleCatalog, siteMode: 'under_construction' }],
    ['null', { ...sampleCatalog, siteMode: null }],
    ['empty string', { ...sampleCatalog, siteMode: '' }]
  ];
  for (const [label, payload] of variants) {
    const seen = await runPublicScript(payload);
    assert.equal(seen.classes.size, 0, label + ' must leave the published design untouched');
    assert.equal(seen.announcement.hidden, true, label + ' must leave the announcement hidden');
    assert.match(seen.elements['product-grid'].innerHTML, /object-card/, label + ' must still render the catalog');
    assert.equal(seen.disc.attributes.href, '#products', label + ' must leave the hero destination as published');
  }

  // Failure is fail-open as well: a broken or unreachable API leaves the full site standing.
  const broken = await runPublicScript(new Error('boom'));
  assert.equal(broken.classes.size, 0, 'a failed catalog request must never blank the site');
  assert.match(broken.elements['product-grid'].innerHTML, /object-card/, 'the inline sample catalog stays rendered');
});

test('the coming-soon markup offers no unopened commerce affordance and keeps the admin entry', async () => {
  const css = await readFile(new URL('../public.css', import.meta.url), 'utf8');
  const pages = await Promise.all([
    readFile(new URL('../index.html', import.meta.url), 'utf8'),
    readFile(new URL('../docs/index.html', import.meta.url), 'utf8')
  ]);
  for (const html of pages) {
    const section = html.match(/<section id="coming-soon"[\s\S]*?<\/section>/);
    assert.ok(section, 'the announcement section must exist in the published page');
    const block = section[0];
    assert.match(block, /^<section id="coming-soon"[\s\S]*?\shidden\b/, 'the announcement ships hidden');
    for (const forbidden of ['<form', '<input', 'countdown', 'Sign in', 'Log in', 'Register', 'object-card']) {
      assert.equal(block.toLowerCase().includes(forbidden.toLowerCase()), false, 'the announcement must not contain ' + forbidden);
    }
    assert.match(block, /href="https:\/\/minoodar\.github\.io\/void\/"/, 'the Void Galaxy link must survive the mode switch');
    assert.match(block, /href="https:\/\/chromewebstore\.google\.com\/detail\/bcjfadkelankleelcmikhbnacbjjapij/, 'the extension link must survive the mode switch');
    assert.match(block, /href="https:\/\/api\.zarbang\.ir\/terms\/"/, 'the Terms page must be reachable from the announcement');
    assert.match(block, /class="eyebrow"/, 'the announcement keeps the published typographic identity');
    assert.match(html, /href="https:\/\/api\.zarbang\.ir\/login\/"[^>]*>دسترسی مدیر</, 'the discreet admin entry stays in the footer in both modes');
    const adminTag = html.match(/<a[^>]*href="https:\/\/api\.zarbang\.ir\/login\/"[^>]*>/)[0];
    assert.equal(adminTag.includes('data-service="account"'), false, 'the admin link must not be hidden along with the customer account link');
    assert.match(html, /<a[^>]*href="https:\/\/api\.zarbang\.ir\/account\/"[^>]*data-service="account"/, 'the customer account link is the one that disappears');
  }
  for (const selector of ['#products', '#join', '#how', '.placeholder-anchor', '.landing__cta', '[data-nav="information"]', '[data-service="account"]', '.visitor-stats']) {
    assert.ok(css.includes('body.is-coming-soon ' + selector), 'coming_soon must hide ' + selector);
  }
  assert.match(css, /\.coming-soon \{[^}]*justify-items:center/, 'the announcement is a laid-out view, not a stray block');
  assert.match(css, /\.coming-soon\[hidden\] \{\s*display:none\s*\}/, 'the hidden attribute must win against the section layout rule');
  assert.match(css, /body\.is-coming-soon \.landing \{[^}]*min-height:52vh/, 'the notice must be reachable without scrolling past a full-height hero');
  assert.match(css, /body\.is-coming-soon \.coming-soon \{[^}]*padding-block/, 'the notice keeps its own spacing in the closed mode');
  assert.equal(/body\.is-coming-soon\s*#coming-soon/.test(css), false, 'visibility is owned by the hidden attribute, never by a class');
});

// The owner must always be able to reach the panel. Every document a visitor or crawler can be handed, in either
// mode, carries exactly one discreet Admin access entry pointing at the existing Worker login route, and the notice
// offers nothing that could be mistaken for an open shop.
test('every public document keeps the owner entry and the notice keeps no commerce affordance', async () => {
  const docs = {
    'published page': await readFile(new URL('../index.html', import.meta.url), 'utf8'),
    'docs copy of the page': await readFile(new URL('../docs/index.html', import.meta.url), 'utf8'),
    'standalone notice': await readFile(new URL('../coming-soon.html', import.meta.url), 'utf8'),
    'docs copy of the notice': await readFile(new URL('../docs/coming-soon.html', import.meta.url), 'utf8'),
    'terms document': await readFile(new URL('../worker/_public/terms/index.html', import.meta.url), 'utf8')
  };
  for (const [label, html] of Object.entries(docs)) {
    assert.match(html, /href="(?:https:\/\/api\.zarbang\.ir)?\/login\/"/, label + ' must offer the owner their entry point');
    assert.match(html, />\s*(?:دسترسی مدیر|Admin access|نمایش ویژه مدیر|Owner Preview)\s*<\/a>/, label + ' must name the entry plainly');
    assert.equal(/href="[^"]*\/admin\/"/.test(html), false, label + ' must link the login route, never the panel itself');
    assert.equal(/href="[^"]*\/setup|token=|secret=/i.test(html), false, label + ' must not expose any other admin path');
    assert.match(html, /<meta name="viewport"/, label + ' must be responsive');
    assert.equal(/<script(?![^>]*\bsrc=)|<style|\son(?:click|change|input|submit)=/.test(html), false,
      label + ' must carry no inline script, style or handler');
  }

  const notice = docs['standalone notice'];
  for (const leak of ['object-card', 'id="products"', 'product-grid', 'product-details', 'join-form', 'visitor-stats', 'auctions.json', 'FICTIONAL SAMPLE', 'Base price', 'Toman', 'countdown', '<form', '<input', '<textarea', 'SCROLL TO EXPLORE']) {
    assert.equal(notice.toLowerCase().includes(leak.toLowerCase()), false, 'the notice must not contain ' + leak);
  }
  assert.match(notice, /ZARBANG/, 'the notice keeps the brand');
  assert.match(notice, /<h1 id="coming-soon-title"[^>]*>/, 'the notice is a complete document with one heading');
  assert.match(notice, /class="standalone__mark"/, 'the notice carries the wordmark in place of the animated hero');
  assert.match(notice, /href="https:\/\/minoodar\.github\.io\/void\/"/, 'the notice keeps the Void Galaxy link');
  assert.match(notice, /href="https:\/\/chromewebstore\.google\.com\/detail\/bcjfadkelankleelcmikhbnacbjjapij/, 'the notice keeps the extension link');
  // The draft Terms page renders on the public origin, so the notice links there. The Worker's /terms/ answers a
  // controlled 404 until the owner publishes a version, and a legal link must not depend on that step happening.
  assert.match(notice, /href="https:\/\/zarbang\.ir\/terms\/"[^>]*data-i18n="terms\.link"/, 'the notice links the draft Terms page on the public origin');
  assert.equal((notice.match(/href="https:\/\/zarbang\.ir\/terms\/"/g) || []).length, 2,
    'both navs of the notice offer the same Terms address');
  assert.equal(notice.includes('href="https://api.zarbang.ir/terms/"'), false,
    'the notice must not send a visitor to a path that answers Not found while the draft is unpublished');
  // The notice labels its single owner entry as a preview and keeps the landing wording untouched, so the entry stays a
  // plain link to the authenticated login route rather than a second label that hints the catalog is open.
  assert.match(notice, /href="https:\/\/api\.zarbang\.ir\/login\/"[^>]*data-i18n="notice\.ownerPreview"[^>]*>نمایش ویژه مدیر</,
    'the notice names the owner entry Owner Preview in Persian');
  assert.equal(notice.includes('data-i18n="footer.admin"'), false, 'the notice must not reuse the landing label key');
  assert.equal((notice.match(/href="https:\/\/api\.zarbang\.ir\/login\/"/g) || []).length, 1, 'the notice offers exactly one owner entry');
  // The public view and the owner entry are different links with different destinations. While the mode is closed the
  // public origin serves this very notice, so the live view points at the host that serves the full site — the
  // owner-named preview behind Cloudflare Access, which the Owner chose for this link on 2026-12-31. The landing
  // document stays free of that host, and the link hands over no credential: Access authenticates the visitor.
  assert.match(notice, /href="https:\/\/preview\.zarbang\.ir\/"[^>]*data-i18n="notice\.liveSite"[^>]*>نمایش زندهٔ سایت</,
    'the notice offers a separate link to the live site view');
  assert.match(notice, /href="https:\/\/preview\.zarbang\.ir\/"[^>]*rel="noopener noreferrer"/,
    'the cross-origin live view is opened without a referrer or an opener handle');
  assert.equal((notice.match(/<a href="https:\/\/preview\.zarbang\.ir\/"/g) || []).length, 1, 'the live view is offered once');
  assert.equal(/preview\.zarbang\.ir[^"]*[?&](token|session|code|key|jwt)=/i.test(notice), false,
    'the live-view link carries no credential of any kind');
  assert.equal((notice.match(/<a href="https:\/\/zarbang\.ir\/"/g) || []).length, 0,
    'the notice must not offer the public origin as a live view while it serves the notice itself');
  assert.equal(/data-i18n="notice\.liveSite"[^>]*href="[^"]*(login|admin)/.test(notice), false,
    'the live-site link must never point at the owner surfaces');
  assert.equal(/href="https:\/\/zarbang\.ir\/"[^>]*data-i18n="notice\.ownerPreview"/.test(notice), false,
    'the owner entry must never point at the public site');
  assert.equal(/href="[^"]*(index\.html|#products|\/products|\/catalog)/.test(notice), false, 'the notice links nothing into the closed catalog');
  assert.match(docs['published page'], /href="https:\/\/api\.zarbang\.ir\/login\/"[^>]*data-i18n="footer\.admin"[^>]*>دسترسی مدیر</,
    'the published landing keeps its own footer wording');
  assert.equal(notice.includes('api.zarbang.ir/account/'), false, 'the closed view must not offer an unopened customer surface');
  assert.match(notice, /<meta name="robots" content="noindex, follow">/, 'the intentionally incomplete page stays out of the index');
  assert.match(notice, /<link rel="canonical" href="https:\/\/zarbang\.ir\/">/, 'the notice shares the site URL instead of minting a second one');
  const refs = [...notice.matchAll(/(?:src|href)="(\/[^"]*)"/g)].map((m) => m[1].split('?')[0].split('#')[0]);
  assert.ok(refs.length >= 2, 'the notice styles itself from the bundle');
  for (const ref of refs) assert.equal(PAGES_FILES.includes(ref.slice(1)), true, 'the notice loads ' + ref + ', which the Pages allowlist does not publish');
  assert.equal(/href="https:\/\/api\.zarbang\.ir\/login\/"/.test(docs['published page']), true, 'the published footer entry is unchanged');
});

test('the published page names one canonical URL and the draft text says it is a draft', async () => {
  const page = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const terms = await readFile(new URL('../worker/_public/terms/index.html', import.meta.url), 'utf8');
  assert.deepEqual((page.match(/<link rel="canonical"/g) || []).length, 1, 'exactly one canonical per document');
  assert.match(page, /<link rel="canonical" href="https:\/\/zarbang\.ir\/">/);
  assert.deepEqual((terms.match(/<link rel="canonical"/g) || []).length, 1);
  assert.match(terms, /<link rel="canonical" href="https:\/\/api\.zarbang\.ir\/terms\/">/);
  assert.match(terms, /class="draft-banner"/, 'the legal text is labelled before any clause is read');
  assert.match(terms, /no consent is collected against it while it remains a draft/);
  assert.equal(/<form|<input|checkbox|accept[_ -]?terms/i.test(terms), false, 'a draft must never collect acceptance');
});

test('the admin status tab drives the confirmed API and inherits the panel security model', async () => {
  const html = await readFile(new URL('../worker/_public/admin/index.html', import.meta.url), 'utf8');
  const script = await readFile(new URL('../worker/_public/admin/admin.js', import.meta.url), 'utf8');
  assert.match(html, /id="nav-status"[^>]*aria-controls="panel-status"[^>]*data-tab="status"/, 'the tab and panel must stay paired for assistive tech');
  assert.match(html, /<section class="page-panel" id="panel-status"[^>]*role="tabpanel"[^>]*hidden/);
  assert.match(html, /id="mode-full-site" value="full_site"/);
  assert.match(html, /id="mode-coming-soon" value="coming_soon"/);
  assert.match(html, /id="site-mode-status" role="status"/, 'the panel reports through one live region');
  assert.match(html, /id="site-mode-warning" role="alert"/);
  assert.match(html, /href="https:\/\/zarbang\.ir\/"/, 'the owner can preview the public origin from the panel');
  assert.match(html, /href="\/terms\/"/, 'the Terms preview points at the Worker-hosted document');
  assert.match(html, /href="https:\/\/preview\.zarbang\.ir"/, 'the panel links the owner preview at exactly the host the owner named');
  assert.match(html, /href="https:\/\/preview\.zarbang\.ir"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/, 'the preview opens isolated in a new tab');
  assert.match(html, /پیش‌نمایش خصوصی سایت<span lang="en"> · Private site preview<\/span>/, 'the link carries the Persian label and its English equivalent');
  assert.equal(/preview\.zarbang\.ir[^"]*[?&](token|session|code|key|jwt)=/i.test(html), false, 'the preview link hands over no credential; Cloudflare Access authenticates it');
  const statusStart = html.indexOf('id="panel-status"');
  const settingsStart = html.indexOf('id="panel-settings"');
  const previewAt = html.indexOf('https://preview.zarbang.ir');
  assert.ok(statusStart > -1 && previewAt > statusStart && previewAt < settingsStart, 'the preview link lives inside the status panel and nowhere broader');
  const loginHtml = await readFile(new URL('../worker/_public/login/index.html', import.meta.url), 'utf8');
  const publicHtml = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.equal(loginHtml.includes('preview.zarbang.ir'), false, 'the login screen must not reveal the preview host');
  assert.equal(publicHtml.includes('preview.zarbang.ir'), false, 'the public bundle must not reveal the preview host');
  assert.equal(/<script(?![^>]*\bsrc=)/.test(html), false, 'the CSP forbids inline script in the panel document');
  assert.equal(html.includes('<style'), false, 'the CSP forbids inline styles in the panel document');
  assert.equal(/\son(click|change|input|submit)=/.test(html), false, 'the CSP forbids inline handlers in the panel document');
  assert.match(script, /if \(selectedName === 'status'\) \{ loadAdminSiteMode\(\); loadAdminEmailOutbox\(\); \}/, 'the panel loads the stored mode and the outbox counts when the tab opens');
  assert.match(script, /typeof window\.confirm === 'function' && !window\.confirm\(/, 'a switch needs a second look, like every state-changing admin action');
  assert.match(script, /api\('\/api\/admin\/site-mode', \{ method: 'PUT', body: \{ mode: mode, confirm: true \} \}\)/, 'the panel sends the confirmed PUT and nothing else');
  assert.match(script, /aria-busy/, 'the button shows a busy state so a double click cannot resend');
  assert.match(script, /loadAdminSiteMode\(true\)/, 'a refresh re-reads the server instead of trusting the cache');
});

test('the Terms viewer shows one language and keeps both aligned', async () => {
  const html = await readFile(new URL('../worker/_public/terms/index.html', import.meta.url), 'utf8');
  const script = await readFile(new URL('../worker/_public/terms/terms.js', import.meta.url), 'utf8');
  const css = await readFile(new URL('../worker/_public/terms/terms.css', import.meta.url), 'utf8');
  assert.match(html, /class="lang-tabs" role="tablist"/);
  assert.match(html, /id="tab-fa"[^>]*aria-selected="true"/);
  assert.match(html, /id="tab-fa"[^>]*tabindex="0"/);
  assert.match(html, /id="tab-en"[^>]*aria-selected="false"[^>]*tabindex="-1"/, 'the inactive tab must be out of the tab order');
  assert.match(html, /id="panel-en"[^>]*hidden/, 'only one panel is visible before the script runs');
  assert.match(html, /aria-controls="panel-fa"/);
  assert.match(html, /lang="fa" dir="rtl"/);
  assert.match(script, /'ArrowRight'/, 'the tabs must be keyboard-operable');
  assert.match(script, /'Home'/);
  assert.match(script, /'End'/);
  for (const forbidden of ['localStorage', 'sessionStorage', 'document.cookie', 'fetch(', 'innerHTML']) {
    assert.equal(script.includes(forbidden), false, 'a language choice must not store, fetch or track: ' + forbidden);
  }
  const fa = html.match(/<section[^>]*id="panel-fa"[\s\S]*?<\/section>/);
  const en = html.match(/<section[^>]*id="panel-en"[\s\S]*?<\/section>/);
  assert.ok(fa && en, 'both language panels must be present');
  const clauses = (panel) => (panel.match(/<h2/g) || []).length;
  assert.equal(clauses(fa[0]), clauses(en[0]), 'the Persian and English panels must cover the same clauses');
  assert.ok(clauses(en[0]) >= 11, 'the agreed clause list must be complete, saw ' + clauses(en[0]));
  assert.match(html, /class="draft-banner"/);
  assert.match(html, /zarbang-terms-v1/, 'the draft carries a version identifier so a later acceptance record can name it');
  assert.equal(/<form|<input|<button[^>]*type="submit"/.test(html), false, 'a draft must not collect consent');
  for (const path of ['/terms/terms.css', '/terms/terms.js']) {
    assert.equal(html.includes('"' + path + '"'), true, 'the document must load ' + path + ' from the same origin');
  }
  assert.equal(/href="\.\/|src="\.\//.test(html), false, 'the legal page uses absolute same-origin asset paths');
  assert.match(css, /--gold: #e2b94d/, 'the legal page follows the published palette');
  assert.match(css, /\.lang-tab\.is-selected \{[^}]*border-block-end-color: var\(--gold\)/);
  // The same bytes are published on the public origin by the Pages build, so the draft needs no published store row and
  // no second editable copy: the relocation is the allowlist's, and the crawl policy matches the header the gate adds.
  assert.deepEqual(PAGES_RELOCATED.map((entry) => entry.from),
    ['worker/_public/terms/index.html', 'worker/_public/terms/terms.css', 'worker/_public/terms/terms.js']);
  assert.equal(html.includes('<meta name="robots" content="noindex, follow">'), true,
    'the document declares the policy the Pages gate answers with');
});

test('the published Pages files stay identical between the root and the docs copy', async () => {
  for (const file of PAGES_FILES) {
    const shipped = await readFile(new URL('../' + file, import.meta.url));
    const mirrored = await readFile(new URL('../docs/' + file, import.meta.url));
    assert.equal(mirrored.equals(shipped), true, 'docs/' + file + ' must match the root copy the Pages build ships');
    assert.equal(shipped[0] === 0xef && shipped[1] === 0xbb && shipped[2] === 0xbf, false, file + ' must stay UTF-8 without a BOM');
  }
});
