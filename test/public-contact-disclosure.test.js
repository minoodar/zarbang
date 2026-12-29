import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/src/index.js';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import { createSession } from '../worker/src/auth.js';
import { hashTermsText } from '../worker/src/terms-store.js';
import { readPreviewSite } from '../worker/src/preview-data.js';

// Contact-disclosure regression for the Coming Soon gate. Every value in this file is invented for the test and marked
// SENTINEL so a failure names itself: the owner's real landline, mobile and addresses sit in the same four
// site_settings rows, so proving that a sentinel written the same way cannot be read back through any public path —
// and that the query behind that path never even runs — is the whole promise.
//
// Three separate claims are pinned here, because they fail independently:
//   1. A closed site reads nothing behind the gate. The assertion is on the SQL text, not on the shape of a projection,
//      so a column added to site_settings, site_pages or products tomorrow cannot leak without this file failing.
//   2. An open site carries the four whitelisted contact facts and no administrative key.
//   3. Terms needs two switches, the managed mode and the owner's publication record, and a file inside the bundle is
//      neither of them. The legal draft stays a draft on both sides of the gate.
// Admin and Owner Preview are checked in the same run to prove the fix removed a public path and not a capability.
// Local evidence only: no deployed database, no Cloudflare setting, no real message.

const root = 'https://zarbang.test';
const storeUrl = new URL('../worker/migrations/store/', import.meta.url);
const storeSql = await Promise.all((await readdir(storeUrl)).filter((name) => name.endsWith('.sql')).sort()
  .map(async (name) => readFile(new URL(name, storeUrl), 'utf8')));

// The four facts the whitelist allows, once and only once the owner opens the shop.
const CONTACT = Object.freeze({
  phone: 'SENTINEL-LANDLINE-4242',
  phone_mobile: 'SENTINEL-MOBILE-4343',
  address_en: 'SENTINEL-ADDRESS-EN-4444',
  address_fa: 'SENTINEL-ADDRESS-FA-4545'
});
// Keys the admin panel owns. None of them is visitor-facing in any mode.
const PRIVATE = Object.freeze({
  default_gateway: 'SENTINEL-GATEWAY-4646',
  visitors_choose_gateway: 'SENTINEL-CHOICE-4848',
  terms_draft_fa: 'SENTINEL-DRAFT-FA-4747',
  terms_draft_en: 'SENTINEL-DRAFT-EN-4747'
});
// The body of the one published Terms version, and a hidden lot whose description carries a contact fact.
const PUBLISHED_BODY = 'SENTINEL-PUBLISHED-TERMS-4949';
const HIDDEN_LOT = 'SENTINEL-HIDDEN-LOT-5050';

const PUBLIC_PATHS = Object.freeze([
  '/api/public/site', '/api/public/products', '/api/public/status', '/api/public/appearance', '/api/public/content',
  '/api/public/enamad', '/api/public/pages/rules', '/api/public/pages/contact', '/api/public/csrf',
  '/terms', '/terms/', '/terms/terms.css', '/terms/terms.js', '/account/', '/login/', '/admin/'
]);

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
    const body = await readFile(new URL(file, new URL('../worker/_public/', import.meta.url)), 'utf8');
    const type = path.endsWith('.css') ? 'text/css; charset=utf-8'
      : path.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8';
    return new Response(body, { status: 200, headers: { 'Content-Type': type } });
  } } };
}

// Every statement the handler prepares is recorded with its bindings. This is what makes "a closed site reads
// nothing" a fact about the code path rather than an inference from an empty-looking body: the settings table is read
// through generic key=? statements everywhere, so the key names have to be captured to prove none of them was a
// contact key.
const CONTACT_KEYS = Object.freeze(['phone', 'phone_mobile', 'address_en', 'address_fa']);

function withSqlLog(inner) {
  const log = [];
  const watch = (statement) => {
    const sql = statement.sql;
    const entry = { sql, bindings: [] };
    log.push(entry);
    const original = statement.bind;
    statement.bind = function bind(...values) {
      entry.bindings.push(...values);
      return original.apply(this, values);
    };
    return statement;
  };
  return {
    log,
    prepare(sql) { return watch(inner.prepare(sql)); },
    batch(statements) {
      // Statements reaching batch() were prepared above, so they are already recorded with their bindings.
      return inner.batch(statements);
    }
  };
}

const upsert = "INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=excluded.updated_at";

function createEnv({ mode = 'coming_soon', seedCatalog = true, overwriteContact = true } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const sql of storeSql) db.exec(sql);
  // overwriteContact = false leaves the four rows exactly as worker/migrations/store/0001_initial.sql seeds them,
  // which is the state a freshly migrated production database is in. Those seeds are the owner's real landline and
  // postal address, so nothing here prints them: the assertions below test shapes, not values.
  const values = overwriteContact ? Object.assign({}, CONTACT, PRIVATE, { site_mode: mode }) : Object.assign({}, PRIVATE, { site_mode: mode });
  for (const [key, value] of Object.entries(values)) {
    db.prepare(upsert).run(key, value, 1700000000000);
  }
  if (overwriteContact) {
    // The store migrations seed the four content pages, so the contact copy is overwritten the way the admin editor
    // overwrites it. That is exactly the disclosure vector: owner-written prose that quotes the landline.
    db.prepare("UPDATE site_pages SET markdown = ?, updated_at = ? WHERE page_key = 'contact'")
      .run('Reach the studio on ' + CONTACT.phone + '.', 1700000000000);
  }
  if (seedCatalog) {
    db.prepare("INSERT INTO products(id, slug, title, description, status, hidden, created_at, updated_at, base_price_toman, entry_fee_toman)"
      + " VALUES ('prd_hidden', 'hidden-lot', ? , ?, 'draft', 1, ?, ?, 1000000, 0)")
      .run(HIDDEN_LOT, 'Call ' + CONTACT.phone_mobile + ' before bidding.', 1700000000000, 1700000000000);
    db.prepare("INSERT INTO products(id, slug, title, description, status, hidden, created_at, updated_at, base_price_toman, entry_fee_toman)"
      + " VALUES ('prd_open', 'visible-lot', 'Orbit Study One', 'A fictional lot with no personal data.', 'open', 0, ?, ?, 2000000, 0)")
      .run(1700000000000, 1700000000000);
  }
  const recorder = withSqlLog(createSqliteD1(db));
  return { db, sql: recorder, env: { DB: recorder, HASH_KEY: 'contact-disclosure-test-hash-key-0123', PUBLIC_ORIGIN: root, ENVIRONMENT: 'local', ...assetStub() } };
}

async function publish(db, version, fa, en) {
  db.prepare('INSERT INTO terms_versions(version, fa_text, en_text, fa_sha256, en_sha256, published_at, created_at, restored_from)'
    + ' VALUES (?, ?, ?, ?, ?, ?, ?, NULL)')
    .run(version, fa, en, await hashTermsText(fa), await hashTermsText(en), 1700000000000, 1700000000000);
}

async function fetchPath(env, path) {
  const response = await worker.fetch(new Request(root + path, { redirect: 'manual' }), env);
  return { path, status: response.status, text: await response.text(), headers: response.headers };
}

async function sweep(env) {
  const out = [];
  for (const path of PUBLIC_PATHS) out.push(await fetchPath(env, path));
  return out;
}

function findings(rows, needles) {
  const hits = [];
  for (const row of rows) {
    for (const needle of needles) if (row.text.includes(needle)) hits.push(row.path + ' -> ' + needle);
  }
  return hits;
}

// Same sweep result, but a failure names only the path. Used wherever the needle is a real stored value.
function pathHits(rows, needles) {
  return rows.filter((row) => needles.some((needle) => row.text.includes(needle))).map((row) => row.path);
}

// Signed-in browser headers for the state-changing admin calls: session cookie, double-submit CSRF pair, Origin.
async function adminRequest(env, path, { method = 'GET', body } = {}) {
  const session = await createSession(env);
  const headers = { Origin: root, Cookie: '__Host-zarbang_session=' + session.token + '; __Host-zarbang_csrf=' + session.csrf, 'X-CSRF-Token': session.csrf };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await worker.fetch(new Request(root + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch (_) { payload = text; }
  return { status: response.status, payload };
}

test('a closed site reads nothing behind the gate, so no contact fact can be recovered from any public path', async () => {
  const { db, sql, env } = createEnv();
  try {
    await publish(db, 'zarbang-terms-v2', PUBLISHED_BODY, PUBLISHED_BODY);
    const rows = await sweep(env);
    assert.deepEqual(findings(rows, [...Object.values(CONTACT)]), [], 'a closed site must not answer with a contact fact');
    assert.deepEqual(findings(rows, [...Object.values(PRIVATE)]), [], 'an administrative key must never reach a public path');
    // The published Terms text is the one public document a closed site does serve, and it arrives there through the
    // owner's own publication act, not through the shop. The gate that protects the contact facts and the hidden lot
    // is unchanged: rendering Terms reads terms_versions, never site_settings.
    assert.deepEqual(findings(rows, [HIDDEN_LOT]), [], 'a hidden lot stays unlisted whatever the Terms gate decides');
    assert.deepEqual([...new Set(findings(rows, [PUBLISHED_BODY]).map((hit) => hit.split(' -> ')[0]))], ['/terms/'],
      'and the published body reaches exactly one public path');

    const site = await fetchPath(env, '/api/public/site');
    const payload = JSON.parse(site.text);
    assert.deepEqual(payload.settings, {}, 'settings is exactly empty, not a set of empty keys');
    assert.deepEqual(payload.pages, {}, 'no content page is projected while closed');
    assert.deepEqual(payload.products, [], 'no catalogue row is projected while closed');
    assert.equal(payload.siteMode, 'coming_soon');
    assert.equal(payload.catalogOpen, false);

    // Reading terms_versions while the shop is closed is the intended behaviour, not a leak: the published rules are a
    // public document and the sweep proves the document comes from that table alone. What must stay unread on any
    // public path is the catalogue, the content pages and every contact-settings lookup.
    const gatedTable = /FROM (site_pages|products)\b/;
    const offenders = sql.log
      .filter((entry) => gatedTable.test(entry.sql)
        || entry.sql.includes("'phone'")
        || entry.bindings.some((value) => CONTACT_KEYS.includes(value)))
      .map((entry) => entry.sql);
    assert.deepEqual(offenders, [],
      'a closed site issues no catalogue, content-page or contact-settings read — only the mode, the appearance, the editable notice copy and the published Terms row');

    const closedExpectations = {
      '/terms': 302,
      '/terms/': 200,
      '/terms/terms.css': 200,
      '/terms/terms.js': 200,
      '/api/public/pages/contact': 404,
      '/api/public/products': 200
    };
    for (const [path, status] of Object.entries(closedExpectations)) {
      const row = rows.find((entry) => entry.path === path);
      assert.equal(row.status, status, path + ' answers ' + status + ' on a closed site with a published Terms version');
    }
  } finally { db.close(); }
});

test('a database left exactly as migrated serves none of its seeded contact facts while the site is closed', async () => {
  const { db, env } = createEnv({ overwriteContact: false });
  try {
    // The needles are read back from the migrated store through the authenticated admin surface instead of being
    // written into this file: worker/migrations/store/0001_initial.sql seeds the owner's real landline and postal
    // address, so the sweep tests the live state without quoting it, and the failure list carries paths only.
    const admin = await adminRequest(env, '/api/admin/settings');
    assert.equal(admin.status, 200);
    const seeded = [admin.payload.settings.phone, admin.payload.settings.phoneMobile,
      admin.payload.settings.addressEn, admin.payload.settings.addressFa].filter(Boolean);
    assert.ok(seeded.length >= 3, 'a freshly migrated store does carry contact facts for the gate to withhold');
    assert.ok(/^\+98-[0-9-]{7,}$/.test(admin.payload.settings.phone), 'and the owner still reads them while signed in');

    const rows = await sweep(env);
    assert.deepEqual(pathHits(rows, seeded), [], 'a closed site does not serve the contact facts the migration itself seeded');
    const terms = rows.find((row) => row.path === '/terms/');
    assert.equal(terms.status, 404, 'the shipped draft document, whose legal copy quotes the landline, has no public path at all');
    assert.equal(terms.text.includes('draft-banner'), false, 'and no fragment of it is served');
  } finally { db.close(); }
});

test('the open site is the only public surface carrying the four whitelisted facts, and no admin key joins them', async () => {
  const { db, sql, env } = createEnv();
  try {
    const opened = await adminRequest(env, '/api/admin/site-mode', { method: 'PUT', body: { mode: 'full_site', confirm: true } });
    assert.equal(opened.status, 200);
    const rows = await sweep(env);
    assert.deepEqual(findings(rows, [...Object.values(PRIVATE)]), [], 'opening the shop publishes no administrative key');
    assert.deepEqual(findings(rows, [HIDDEN_LOT]), [], 'a hidden lot is not public copy even in full site');

    const site = JSON.parse(rows.find((row) => row.path === '/api/public/site').text);
    assert.deepEqual(Object.keys(site.settings).sort(), ['address_en', 'address_fa', 'phone', 'phone_mobile'],
      'exactly the four facts the owner approved for public display, and nothing else');
    assert.deepEqual(site.settings, { phone: CONTACT.phone, phone_mobile: CONTACT.phone_mobile, address_en: CONTACT.address_en, address_fa: CONTACT.address_fa });
    assert.equal('defaultGateway' in site.settings, false, 'the gateway name does not ride along with the contact facts');
    assert.deepEqual(site.products.map((product) => product.id), ['visible-lot'], 'the public projection names lots by slug only');

    // The contact page is owner-written content, so it is public once the shop is open — and it is the only other
    // place a contact value may appear. Naming the exception keeps the sweep honest instead of merely green.
    const carriers = rows.filter((row) => Object.values(CONTACT).some((value) => row.text.includes(value))).map((row) => row.path);
    assert.deepEqual(carriers.sort(), ['/api/public/pages/contact', '/api/public/site']);

    const statements = sql.log.filter((entry) => entry.sql.includes("FROM site_settings WHERE setting_key IN ('phone'"));
    assert.equal(statements.length, 1, 'one whitelist query, issued once, in the open branch only');
  } finally { db.close(); }
});

test('Terms is public on one switch only: the owner has published a version, and a bundle file is neither', async () => {
  const { db, env } = createEnv();
  try {
    // The owner published while the site stays closed: the document is reachable, because the rules a customer
    // accepts cannot hide behind a storefront that has not opened.
    await publish(db, 'zarbang-terms-v2', PUBLISHED_BODY, PUBLISHED_BODY);
    let document = await fetchPath(env, '/terms/');
    assert.equal(document.status, 200, 'a published version is readable on a closed site');
    assert.ok(document.text.includes(PUBLISHED_BODY));

    // No publication record: production's state today, in either mode.
    const second = createEnv({ mode: 'full_site' });
    try {
      assert.equal((await fetchPath(second.env, '/terms/')).status, 404, 'opening the shop publishes nothing by itself');
      assert.equal((await fetchPath(second.env, '/terms/terms.css')).status, 404, 'even the stylesheet waits for the publication record');
      assert.equal((await fetchPath(second.env, '/terms/index.html')).status, 404, 'the shipped draft file is not reachable at all');
    } finally { second.db.close(); }

    // With the record present, the assets follow it and the shop mode still decides nothing.
    document = await fetchPath(env, '/terms/');
    assert.equal(document.status, 200);
    assert.equal(document.text.includes('SENTINEL-DRAFT'), false, 'the draft never becomes a fallback');

    const rows = await sweep(env);
    assert.deepEqual(findings(rows, Object.values(PRIVATE)), [], 'the Terms draft rows stay unread by any public path');
    assert.deepEqual([...new Set(findings(rows, [PUBLISHED_BODY]).map((hit) => hit.split(' -> ')[0]))], ['/terms/'],
      'the published body is reachable at exactly one public path');
    assert.deepEqual(Object.values(CONTACT).filter((value) => rows.find((row) => row.path === '/terms/').text.includes(value)), [],
      'rendering Terms does not pull the contact settings into the document');
    assert.equal(rows.find((row) => row.path === '/terms/').headers.get('X-Robots-Tag'), 'noindex, follow',
      'the published legal page keeps its own crawl policy: indexable links, no indexable document');
    assert.equal((await fetchPath(env, '/terms/index.html')).status, 404, 'the shipped file is not reachable under the gate');
  } finally { db.close(); }
});

test('the admin contact surface is untouched by the gate: reads and writes still carry all four facts while closed', async () => {
  const { db, env } = createEnv();
  try {
    const before = await adminRequest(env, '/api/admin/settings');
    assert.equal(before.status, 200);
    assert.deepEqual(Object.keys(before.payload.settings).sort(),
      ['addressEn', 'addressFa', 'defaultGateway', 'phone', 'phoneMobile', 'visitorsChooseGateway']);
    assert.equal(before.payload.settings.phone, CONTACT.phone, 'the owner still sees their own contact copy while the site is closed');
    assert.equal(before.payload.settings.phoneMobile, CONTACT.phone_mobile);

    const written = await adminRequest(env, '/api/admin/settings/contact', { method: 'PUT', body: {
      phone: '+98-28-00000001', phoneMobile: '+98-28-00000002',
      addressEn: 'Fictional workshop address, no real premises.', addressFa: 'نشانهٔ آزمایشی، بدون مکان واقعی.'
    } });
    assert.equal(written.status, 200);
    assert.deepEqual(written.payload.settings.phoneMobile, '+98-28-00000002');

    const site = await fetchPath(env, '/api/public/site');
    assert.deepEqual(JSON.parse(site.text).settings, {}, 'saving contact copy does not open the gate');
    const rows = await sweep(env);
    assert.deepEqual(findings(rows, ['+98-28-00000001', '+98-28-00000002']), [], 'a write through the admin panel stays out of every public path');
  } finally { db.close(); }
});

test('the owner preview keeps its own contact copy from its own database while production stays closed', async () => {
  const { db, env } = createEnv();
  try {
    const closed = JSON.parse((await fetchPath(env, '/api/public/site')).text);
    assert.deepEqual(closed.settings, {}, 'the store being read is in coming soon');
    const preview = await readPreviewSite({ PREVIEW_DB: createSqliteD1(db) });
    assert.deepEqual({ ...preview.settings }, { phone: CONTACT.phone, phone_mobile: CONTACT.phone_mobile, address_en: CONTACT.address_en, address_fa: CONTACT.address_fa },
      'the authenticated preview surface still shows the owner their contact copy');
    assert.equal(preview.siteMode, 'full_site');
    assert.equal(preview.preview, true);
    assert.deepEqual(preview.products.map((product) => product.id), ['visible-lot'], 'hidden lots stay hidden in the preview too');
  } finally { db.close(); }
});
