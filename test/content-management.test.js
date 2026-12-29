import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/src/index.js';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import { createSession } from '../worker/src/auth.js';
import {
  CONTENT_KEYS, CONTENT_LANGUAGES, CONTENT_MAX_BLOB_LENGTH, CONTENT_PAGES,
  CONTENT_SETTING_KEYS, contentField, contentSchema, filterContentMap
} from '../worker/src/content-schema.js';
import { validateContentSettings, SITE_PAGE_PLACEHOLDER } from '../worker/src/validation.js';
import { PAGES_FILES } from '../scripts/build-pages.mjs';

// Editable public copy. The promise this file defends is narrow but load-bearing: the owner can change visitor-facing
// text from the admin panel without a deploy, while (a) the shipped copy stays the fallback for every field left
// empty, (b) Persian and English are stored and saved independently, (c) only allowlisted dictionary keys can ever be
// written or read, (d) writes stay behind the same session, origin, CSRF and audit gates as the other admin settings,
// and (e) nothing about the catalogue, site mode, customer or payment surfaces moves.
// Local evidence only: an in-memory SQLite database, no deployed D1, no Cloudflare resource, no publish.

const root = 'https://zarbang.test';
const storeUrl = new URL('../worker/migrations/store/', import.meta.url);
const storeSql = await Promise.all((await readdir(storeUrl)).filter((n) => n.endsWith('.sql')).sort()
  .map(async (name) => readFile(new URL(name, storeUrl), 'utf8')));

const i18nSource = await readFile(new URL('../i18n.js', import.meta.url), 'utf8');
const adminHtml = await readFile(new URL('../worker/_public/admin/index.html', import.meta.url), 'utf8');
const adminJs = await readFile(new URL('../worker/_public/admin/admin.js', import.meta.url), 'utf8');
const adminCss = await readFile(new URL('../worker/_public/admin/admin.css', import.meta.url), 'utf8');

// The shipped dictionary is the authority on what a key means. Reading it the way a browser does (the file is an
// IIFE that publishes window.ZarbangI18n) avoids a second parser that could disagree with the real one.
function shippedDictionary() {
  const packs = {};
  const window = {
    location: { protocol: 'http:', hostname: 'zarbang.test' },
    setTimeout, clearTimeout, fetch: async () => ({ ok: false }),
    addEventListener() {}
  };
  const document = { cookie: '', documentElement: { setAttribute() {} }, querySelectorAll: () => [] };
  vm.runInNewContext(i18nSource, { window, document, Promise, Intl, Date, Object, Array, String, Number, RegExp, encodeURIComponent, decodeURIComponent, console });
  const i18n = window.ZarbangI18n;
  for (const language of ['fa', 'en']) {
    const snapshot = i18n.getLanguage();
    i18n.setLanguage(language);
    packs[language] = {};
    for (const key of CONTENT_KEYS) packs[language][key] = i18n.t(key);
    i18n.setLanguage(snapshot);
  }
  return packs;
}

function assetStub() {
  return { ASSETS: { fetch: async () => new Response('{"error":"Not found"}', { status: 404 }) } };
}

async function createEnv() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const sql of storeSql) db.exec(sql);
  return {
    db,
    env: {
      DB: createSqliteD1(db), HASH_KEY: 'content-management-test-key-0123456789', PUBLIC_ORIGIN: root,
      ENVIRONMENT: 'local', ...assetStub()
    }
  };
}

async function adminSession(env) {
  const session = await createSession(env);
  return { id: session.id, token: session.token, csrf: session.csrf };
}

async function call(url, env, { method = 'GET', body, session, origin = root, csrfHeader = true, csrfCookie } = {}) {
  const headers = { Origin: origin };
  if (session) {
    const parts = ['__Host-zarbang_session=' + session.token];
    const csrf = csrfCookie === undefined ? session.csrf : csrfCookie;
    if (csrf !== null) parts.push('__Host-zarbang_csrf=' + csrf);
    headers.Cookie = parts.join('; ');
    if (csrfHeader) headers['X-CSRF-Token'] = csrf === null ? 'a-header-only-token' : csrf;
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await worker.fetch(new Request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch (_) { payload = text; }
  return { status: response.status, payload, headers: response.headers };
}

const adminContent = (env, options) => call(root + '/api/admin/content', env, options);
const publicContent = (env, options) => call(root + '/api/public/content', env, options);
const publicSite = (env) => call(root + '/api/public/site', env);

function settingRow(db, key) { return db.prepare('SELECT setting_value, updated_at FROM site_settings WHERE setting_key = ?').get(key); }
function auditTuples(db) {
  return db.prepare('SELECT action, entity_type, entity_id FROM audit_log ORDER BY created_at, rowid').all()
    .map((row) => [row.action, row.entity_type, row.entity_id].join('/'));
}
function storeSetting(db, key, value, at = 1700000000000) {
  db.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=excluded.updated_at')
    .run(key, value, at);
}

test('the content schema is one allowlist of shipped keys, grouped by page and section', () => {
  assert.deepEqual(CONTENT_LANGUAGES.slice(), ['fa', 'en']);
  assert.deepEqual(CONTENT_PAGES.map((page) => page.id), ['main', 'notice']);
  assert.deepEqual(CONTENT_PAGES.map((page) => page.label), ['صفحهٔ اصلی سایت', 'صفحهٔ به‌زودی'],
    'the panel segment labels are copied from these two names');
  assert.equal(new Set(CONTENT_KEYS).size, CONTENT_KEYS.length, 'a key may not be editable twice');
  assert.ok(CONTENT_KEYS.length > 80, 'both public pages must be covered, not a handful of fields');
  assert.equal(CONTENT_KEYS.length, CONTENT_FIELDS_COUNT());

  const dictionary = shippedDictionary();
  for (const key of CONTENT_KEYS) {
    const item = contentField(key);
    assert.ok(item, key + ' must be reachable through contentField');
    assert.equal(typeof dictionary.fa[key], 'string', key + ' has no shipped Persian copy to fall back to');
    assert.equal(typeof dictionary.en[key], 'string', key + ' has no shipped English copy to fall back to');
    assert.ok(dictionary.fa[key].length > 0 && dictionary.en[key].length > 0, key + ' ships an empty fallback');
    assert.ok(dictionary.fa[key].length <= item.max, key + ' is longer than its own field limit');
    assert.ok(dictionary.en[key].length <= item.max, key + ' ships English longer than its own field limit');
    assert.doesNotMatch(dictionary.fa[key], /[<>]/, key + ' ships markup the validator would refuse');
    assert.doesNotMatch(dictionary.en[key], /[<>]/, key + ' ships markup the validator would refuse');
  }
  // Composed strings and accessibility-only labels stay out of reach: an override could not carry their placeholders.
  for (const key of ['visitor.toggle', 'card.view', 'product.ariaStatus', 'visitor.toggleInit', 'currency.toman',
    'how.step1Number', 'auth.signout', 'dashboard.title', 'payment.creating', 'entry.status']) {
    assert.equal(contentField(key), null, key + ' must not be exposed as editable copy');
  }
  for (const page of contentSchema()) {
    assert.ok(page.sections.length >= 2, page.id + ' must be grouped into sections, not one long form');
    for (const section of page.sections) {
      assert.ok(section.fields.length > 0 && section.label, page.id + '/' + section.id + ' needs a label and fields');
      for (const field of section.fields) {
        assert.deepEqual(Object.keys(field).sort(), ['key', 'label', 'max', 'multiline', 'shared']);
        assert.ok(field.max > 0 && field.max <= 1200, field.key + ' has an unreasonable limit');
      }
    }
  }
});

function CONTENT_FIELDS_COUNT() {
  return CONTENT_PAGES.reduce((sum, page) => sum + page.sections.reduce((n, group) => n + group.fields.length, 0), 0);
}

test('content settings accept only allowlisted keys and never store markup', () => {
  assert.deepEqual(validateContentSettings({ fa: { 'brand.name': '  زربانگ  ', 'notice.title': '' } }),
    { fa: { 'brand.name': 'زربانگ' } }, 'an empty field is dropped so the shipped copy stays in charge');
  assert.deepEqual(validateContentSettings({ fa: {} }), { fa: {} }, 'an emptied language is a clear request, not an error');
  assert.deepEqual(validateContentSettings({ en: { 'footer.note': 'Quietly made.\nCarefully considered.' } }).en['footer.note'],
    'Quietly made. Carefully considered.', 'a single-line field collapses newlines');
  assert.equal(validateContentSettings({ fa: { 'notice.description': 'خط اول\n\n\n\nخط دوم' } }).fa['notice.description'],
    'خط اول\n\nخط دوم', 'a multiline field keeps paragraphs but caps blank runs');
  assert.ok('نمی‌شود'.includes(validateContentSettings({ fa: { 'footer.note': 'نمی‌شود' } }).fa['footer.note']),
    'ZWNJ must survive, otherwise Persian renders wrongly');
  assert.equal(validateContentSettings({ fa: { 'footer.note': 'زربانگ\u202b' } }).fa['footer.note'], 'زربانگ',
    'directional overrides are stripped the way they are for a display name');

  const refusals = [
    [{ fa: { 'brand.name': '<script>alert(1)</script>' } }, /must not contain markup/],
    [{ fa: { 'brand.name': 'زربانگ <b>تازه</b>' } }, /must not contain markup/],
    [{ fa: { 'not.a.real.key': 'هر چیزی' } }, /Unknown content field/],
    [{ fa: { 'visitor.toggle': 'بازدیدکنندگان: {count}' } }, /Unknown content field/],
    [{ ru: { 'brand.name': 'Зарбанг' } }, /unsupported languages/],
    [{ fa: { 'brand.name': 42 } }, /must be text/],
    [{ fa: { 'brand.name': 'ز'.repeat(81) } }, /is too long/],
    [{}, /Content must include at least one language/],
    [{ ru: {} }, /unsupported languages/],
    [{ fa: 'not-an-object' }, /Content for fa must be an object/],
    [{ fa: [] }, /Content for fa must be an object/],
    ['not-an-object', /Content must be an object/],
    [[], /Content must be an object/],
    [{ en: { 'notice.description': 'a'.repeat(CONTENT_MAX_BLOB_LENGTH) } }, /is too long/]
  ];
  for (const [input, pattern] of refusals) {
    assert.throws(() => validateContentSettings(input), pattern, JSON.stringify(input).slice(0, 60) + ' must be refused');
  }

  // The largest document the schema can produce must still save: per-field limits bound it well inside the blob cap,
  // so the cap is a backstop for a future schema, never a wall the owner runs into mid-edit.
  const full = {};
  for (const page of CONTENT_PAGES) {
    for (const group of page.sections) {
      for (const field of group.fields) full[field.key] = field.multiline ? 'آ\u000a\u000a' + 'ب'.repeat(field.max - 3) : 'پ'.repeat(field.max);
    }
  }
  const saved = validateContentSettings({ fa: full });
  assert.equal(Object.keys(saved.fa).length, CONTENT_KEYS.length, 'every editable field must accept its maximum length');
  assert.ok(JSON.stringify(saved.fa).length < CONTENT_MAX_BLOB_LENGTH);
  assert.ok(CONTENT_MAX_BLOB_LENGTH > JSON.stringify(saved.fa).length * 3, 'a grown schema still needs room');
});

test('filterContentMap is the read-side guard and never throws', () => {
  assert.deepEqual(filterContentMap(null), {});
  assert.deepEqual(filterContentMap('nope'), {});
  assert.deepEqual(filterContentMap(['array']), {});
  assert.deepEqual(filterContentMap({ 'brand.name': 'زربانگ', 'unknown.key': 'x', 'notice.title': 7, 'footer.note': '   ' }),
    { 'brand.name': 'زربانگ' });
  assert.deepEqual(filterContentMap({ 'brand.name': 'ز'.repeat(81) }), {}, 'a field that outgrew the schema falls back');
  assert.deepEqual(filterContentMap({ 'brand.name': '<b>زربانگ</b>' }), { 'brand.name': '<b>زربانگ</b>' },
    'the reader trusts the writer; the browser only ever writes text');
});

test('the admin content endpoints stay behind session, origin and CSRF checks', async () => {
  const { env, db } = await createEnv();
  try {
    assert.deepEqual(auditTuples(db), [], 'the schema alone must not write audit events');
    assert.equal(settingRow(db, CONTENT_SETTING_KEYS.fa), undefined, 'no migration may seed editable copy');

    const anonymous = await adminContent(env, { method: 'PUT', body: { fa: { 'brand.name': 'زربانگ تازه' } } });
    assert.equal(anonymous.status, 401);
    const session = await adminSession(env);
    const crossOrigin = await adminContent(env, { method: 'PUT', body: { fa: { 'brand.name': 'x' } }, session, origin: 'https://evil.test' });
    assert.equal(crossOrigin.status, 403);
    const noCsrfHeader = await adminContent(env, { method: 'PUT', body: { fa: { 'brand.name': 'x' } }, session, csrfHeader: false });
    assert.equal(noCsrfHeader.status, 403);
    const wrongCsrf = await adminContent(env, { method: 'PUT', body: { fa: { 'brand.name': 'x' } }, session, csrfCookie: 'not-the-session-token' });
    assert.equal(wrongCsrf.status, 403);
    assert.deepEqual(auditTuples(db), [], 'a rejected write must not reach the audit log');
    assert.equal(settingRow(db, CONTENT_SETTING_KEYS.fa), undefined, 'a rejected write must not store anything');

    const read = await adminContent(env, { session });
    assert.equal(read.status, 200);
    assert.deepEqual(read.payload.savedAt, { fa: null, en: null });
    assert.deepEqual([read.payload.fa, read.payload.en], [{}, {}]);
    assert.deepEqual(read.payload.schema.map((page) => page.id), ['main', 'notice']);
    assert.equal(read.headers.get('Cache-Control'), 'no-store');
  } finally { db.close(); }
});

test('an authenticated save stores both languages independently and audits each one', async () => {
  const { env, db } = await createEnv();
  try {
    const session = await adminSession(env);
    const saved = await adminContent(env, {
      method: 'PUT',
      body: { fa: { 'brand.name': 'زربانگ', 'notice.title': 'مجموعه‌ای تازه' }, en: { 'brand.name': 'Zarbang Collection' } },
      session
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.payload.content, { fa: { 'brand.name': 'زربانگ', 'notice.title': 'مجموعه‌ای تازه' }, en: { 'brand.name': 'Zarbang Collection' } });
    assert.deepEqual(saved.payload.savedAt, { fa: saved.payload.savedAt.fa, en: saved.payload.savedAt.en });
    assert.ok(Number.isSafeInteger(saved.payload.savedAt.fa) && saved.payload.savedAt.fa > 0);

    const faRow = settingRow(db, CONTENT_SETTING_KEYS.fa);
    const enRow = settingRow(db, CONTENT_SETTING_KEYS.en);
    assert.deepEqual(JSON.parse(faRow.setting_value), { 'brand.name': 'زربانگ', 'notice.title': 'مجموعه‌ای تازه' });
    assert.deepEqual(JSON.parse(enRow.setting_value), { 'brand.name': 'Zarbang Collection' });
    assert.deepEqual(auditTuples(db).sort(), ['content.update/settings/content_en', 'content.update/settings/content_fa']);
    const auditRow = db.prepare("SELECT * FROM audit_log WHERE entity_id = 'content_fa'").get();
    assert.equal(Object.keys(auditRow).join(','), 'id,action,entity_type,entity_id,created_at',
      'the audit row keeps its fixed shape: no text, no personal data');
    assert.ok(!JSON.stringify(auditRow).includes('مجموعه‌ای'), 'editable copy must never be copied into the audit log');

    // Only the supplied language is written, so a Persian-only save leaves the English document untouched.
    const persianOnly = await adminContent(env, { method: 'PUT', body: { fa: { 'footer.note': 'آرام و دقیق.' } }, session });
    assert.deepEqual(persianOnly.payload.content, { fa: { 'footer.note': 'آرام و دقیق.' } }, 'the write replaces one language document');
    assert.deepEqual(JSON.parse(settingRow(db, CONTENT_SETTING_KEYS.en).setting_value), { 'brand.name': 'Zarbang Collection' });
    assert.deepEqual(auditTuples(db), ['content.update/settings/content_fa', 'content.update/settings/content_en', 'content.update/settings/content_fa'],
      'one event per written language, in the order the saves happened');

    // Emptying a field drops it from the document, which is how the owner returns to the shipped copy.
    const cleared = await adminContent(env, { method: 'PUT', body: { fa: { 'footer.note': '' } }, session });
    assert.deepEqual(cleared.payload.content.fa, {});
    assert.equal(JSON.parse(settingRow(db, CONTENT_SETTING_KEYS.fa).setting_value)['footer.note'], undefined);
    const emptied = await adminContent(env, { method: 'PUT', body: { fa: {}, en: {} }, session });
    assert.equal(emptied.status, 200);
    assert.deepEqual(emptied.payload.content, { fa: {}, en: {} }, 'a language document may be emptied entirely');
  } finally { db.close(); }
});

test('a refused save writes nothing and the panel can read back what a fresh handler sees', async () => {
  const { env, db } = await createEnv();
  try {
    const session = await adminSession(env);
    const first = await adminContent(env, { method: 'PUT', body: { en: { 'notice.title': 'A quiet collection' } }, session });
    assert.equal(first.status, 200);
    const before = auditTuples(db);

    const rejected = await adminContent(env, { method: 'PUT', body: { en: { 'notice.title': '<script>steal()</script>' } }, session });
    assert.equal(rejected.status, 400);
    assert.match(rejected.payload.error, /must not contain markup/);
    assert.deepEqual(auditTuples(db), before, 'a refused write is not recorded as a change');
    assert.deepEqual(JSON.parse(settingRow(db, CONTENT_SETTING_KEYS.en).setting_value), { 'notice.title': 'A quiet collection' });

    const reopened = { ...env, DB: createSqliteD1(db) };
    const readBack = await adminContent(reopened, { session });
    assert.deepEqual(readBack.payload.en, { 'notice.title': 'A quiet collection' }, 'a save must survive a reload');
    assert.deepEqual(readBack.payload.fa, {});
    assert.equal(readBack.payload.savedAt.fa, null, 'a language never saved reports no time instead of a guess');
    assert.ok(Number.isSafeInteger(readBack.payload.savedAt.en));
  } finally { db.close(); }
});

test('the public content endpoint serves only approved copy and never breaks a page', async () => {
  const { env, db } = await createEnv();
  try {
    const session = await adminSession(env);
    const allowed = { fa: { 'notice.title': 'مجموعه‌ای آرام', 'footer.note': 'یک‌خط پاورقی' }, en: { 'notice.title': 'A quiet collection' } };
    await adminContent(env, { method: 'PUT', body: allowed, session });

    const anonymous = await publicContent(env);
    assert.equal(anonymous.status, 200, 'visitors read editable copy without a session');
    assert.deepEqual(Object.keys(anonymous.payload).sort(), ['en', 'fa']);
    assert.deepEqual(anonymous.payload, allowed);
    assert.equal(anonymous.headers.get('Cache-Control'), 'no-store', 'an edit must show on the next visit, not after a deploy');
    for (const language of CONTENT_LANGUAGES) {
      for (const key of Object.keys(anonymous.payload[language])) {
        assert.ok(CONTENT_KEYS.includes(key), language + '/' + key + ' is not an approved public field');
      }
    }

    // A row written by hand, or by an older build, cannot smuggle a non-allowlisted key to visitors.
    storeSetting(db, CONTENT_SETTING_KEYS.fa, JSON.stringify({ 'notice.title': 'مجموعه‌ای آرام', 'auth.password': 'leak', 'brand.name': 'x'.repeat(500) }));
    const hardened = await publicContent({ ...env, DB: createSqliteD1(db) });
    assert.deepEqual(hardened.payload.fa, { 'notice.title': 'مجموعه‌ای آرام' });

    storeSetting(db, CONTENT_SETTING_KEYS.fa, 'this is not json');
    storeSetting(db, CONTENT_SETTING_KEYS.en, '[1,2,3]');
    const damaged = await publicContent({ ...env, DB: createSqliteD1(db) });
    assert.equal(damaged.status, 200, 'a damaged copy row must not turn a public page into a 500');
    assert.deepEqual(damaged.payload, { fa: {}, en: {} }, 'a damaged row means "use the shipped copy"');

    const closedSite = await publicSite({ ...env, DB: createSqliteD1(db) });
    assert.equal(closedSite.status, 200);
    assert.deepEqual(closedSite.payload.settings, {}, 'a closed site projects no contact fact at all');
    await call(root + '/api/admin/site-mode', env, { method: 'PUT', body: { mode: 'full_site', confirm: true }, session });
    const site = await publicSite({ ...env, DB: createSqliteD1(db) });
    assert.equal(site.status, 200);
    assert.deepEqual(Object.keys(site.payload.settings).sort(), ['address_en', 'address_fa', 'phone'],
      'the public settings projection must not widen to expose editable copy or admin keys');
    assert.ok(!JSON.stringify(site.payload).includes('public_content'), 'no admin setting key reaches the public catalog');
    const appearance = await call(root + '/api/public/appearance', env);
    assert.deepEqual(Object.keys(appearance.payload).sort(), ['defaultLanguage', 'englishFont', 'persianFont']);
  } finally { db.close(); }
});

test('editable copy does not move the site mode, catalogue, customer or payment gates', async () => {
  const { env, db } = await createEnv();
  try {
    const session = await adminSession(env);
    await adminContent(env, { method: 'PUT', body: { fa: { 'join.submit': 'ارسال پیش‌نمایش' }, en: { 'catalog.empty': 'Nothing listed.' } }, session });

    const opened = await call(root + '/api/admin/site-mode', env, { method: 'PUT', body: { mode: 'full_site', confirm: true }, session });
    assert.equal(opened.payload.previousMode, 'coming_soon', 'an untouched database starts closed, and saving copy never moved it');
    const open = await publicSite(env);
    assert.equal(open.payload.siteMode, 'full_site');
    assert.equal(open.payload.catalogOpen, true);

    const closed = await call(root + '/api/admin/site-mode', env, { method: 'PUT', body: { mode: 'coming_soon', confirm: true }, session });
    assert.equal(closed.status, 200);
    const afterClose = await publicSite(env);
    assert.equal(afterClose.payload.siteMode, 'coming_soon');
    assert.equal(afterClose.payload.catalogOpen, false, 'closing the shop stays independent of editable copy');
    assert.deepEqual(afterClose.payload.products, []);
    // The notice page is what a closed site shows, and it still needs its copy.
    const content = await publicContent(env);
    assert.deepEqual(content.payload, { fa: { 'join.submit': 'ارسال پیش‌نمایش' }, en: { 'catalog.empty': 'Nothing listed.' } });

    const register = await call(root + '/api/customer/register', env, { method: 'POST', body: { email: 'x@y.test', password: 'a-long-enough-password', termsAccepted: true } });
    assert.ok([400, 401, 403, 404, 405, 409].includes(register.status), 'customer registration stays gated while its flags are unset: ' + register.status);
    const payment = await call(root + '/api/entries', env, { method: 'POST', body: {}, session });
    assert.ok(payment.status === 404 || payment.status === 405, 'no new payment surface appeared: ' + payment.status);
    const back = await call(root + '/api/admin/site-mode', env, { method: 'PUT', body: { mode: 'full_site', confirm: true }, session });
    assert.equal(back.payload.mode, 'full_site');
  } finally { db.close(); }
});

test('the admin panel ships a grouped Persian RTL content form with no markup sink', () => {
  assert.match(adminHtml, /id="nav-content"[^>]*aria-controls="panel-content"[^>]*data-tab="content"/);
  assert.ok(adminHtml.includes('مدیریت محتوای سایت'), 'the tab carries the name the owner asked for');
  assert.match(adminHtml, /<section class="page-panel" id="panel-content" role="tabpanel" aria-labelledby="nav-content" hidden>/);
  assert.match(adminHtml, /id="content-status"[^>]*role="status" aria-live="polite"/);
  assert.match(adminHtml, /id="content-summary"[^>]*role="status"/);
  assert.match(adminHtml, /id="save-content" disabled>/);
  assert.match(adminHtml, /id="revert-content" disabled>/);
  assert.match(adminHtml, /data-content-page="main"[^>]*aria-selected="true"/);
  assert.match(adminHtml, /data-content-page="notice"/);
  assert.ok(adminHtml.includes('صفحهٔ اصلی سایت') && adminHtml.includes('صفحهٔ به‌زودی'),
    'the two groups are named after the schema page labels');

  const module = adminJs.slice(adminJs.indexOf('function contentLanguages()'), adminJs.indexOf('function enamadEmbedCodeText'));
  assert.ok(module.length > 2000, 'the content module must actually be present');
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML|document\.write/.test(module),
    'copy reaches the panel only through textContent, input values and attributes');
  assert.ok(!/\beval\(|new Function\(/.test(module), 'the panel never evaluates stored text as code');
  for (const required of ['/api/admin/content', 'data-lang', 'data-key', 'maxlength', 'تغییر ذخیره‌نشده', 'پیش‌فرض نسخه',
    'ذخیره‌شده', 'مشترک در هر دو صفحه']) {
    assert.ok(module.includes(required), 'the panel needs ' + required);
  }
  // One row carries both language controls, so its flags have to be the union of them: setting them per control
  // let the clean language erase the dirty one and hid an unsaved edit behind «پیش‌فرض نسخه».
  assert.ok(!module.includes("row.classList.toggle('is-dirty', isDirty)"), 'row flags must not be decided per control');
  assert.ok(module.includes("state.row.classList.toggle('is-dirty', rowDirty)"));
  assert.ok(module.includes("var rowDirty = state.dirty > 0;"));
  // Every class the module paints with has a rule, so the panel cannot ship unstyled.
  const classes = new Set();
  for (const match of module.matchAll(/(?:classList\.toggle\('|className = '|className \+= ')[a-z0-9- ]+'/g)) {
    String(match[0]).replace(/.*['"]([^'"]+)['"].*/, '$1').split(' ').filter(Boolean).forEach((name) => classes.add(name));
  }
  for (const name of ['content-field', 'content-field-grid', 'content-lang', 'content-section', 'content-tab', 'content-status', 'is-dirty']) {
    assert.ok(adminCss.includes('.' + name), 'admin.css must style .' + name);
  }
});

function makeElement(attributes = {}) {
  const classes = new Set();
  return {
    textContent: '', value: '', attributes: { ...attributes },
    classList: { add(n) { classes.add(n); }, remove(n) { classes.delete(n); }, toggle() {}, contains(n) { return classes.has(n); } },
    getAttribute(name) { return name in this.attributes ? this.attributes[name] : null; },
    setAttribute(name, value) { this.attributes[name] = value; },
    addEventListener() {}, focus() {}, click() {}
  };
}

// The browser half of the fallback promise: an override replaces the shipped string for its own language only, and an
// empty or failing content response leaves the shipped copy exactly where it was.
async function loadI18n({ content, appearance, fetchImpl } = {}) {
  const nodes = {
    'notice.title': makeElement({ 'data-i18n': 'notice.title' }),
    'notice.ownerPreview': makeElement({ 'data-i18n': 'notice.ownerPreview', href: 'https://api.zarbang.ir/login/' }),
    'join.submit': makeElement({ 'data-i18n': 'join.submit' }),
    'footer.note': makeElement({ 'data-i18n': 'footer.note' }),
    'footer.admin': makeElement({ 'data-i18n': 'footer.admin' })
  };
  const description = makeElement({ 'data-i18n-content': 'meta.homeDescription' });
  const root = makeElement({});
  const calls = [];
  const document = {
    cookie: '', documentElement: root,
    querySelectorAll(selector) {
      if (selector === '[data-i18n]') return Object.values(nodes);
      if (selector === '[data-i18n-content]') return [description];
      return [];
    }
  };
  const window = {
    ZARBANG_API_BASE: 'https://api.zarbang.test',
    location: { protocol: 'http:', hostname: 'zarbang.test' },
    setTimeout, clearTimeout,
    fetch: fetchImpl || (async (url) => {
      calls.push(String(url));
      if (String(url).endsWith('/api/public/content')) return { ok: true, json: async () => content || { fa: {}, en: {} } };
      return { ok: true, json: async () => appearance || { defaultLanguage: 'fa', persianFont: 'vazirmatn', englishFont: 'inter' } };
    })
  };
  vm.runInNewContext(i18nSource, { window, document, Promise, Intl, Date, Object, Array, String, Number, RegExp, encodeURIComponent, decodeURIComponent, AbortController, console });
  await window.ZarbangI18n.ready;
  return { window, root, nodes, description, calls };
}

test('the public layer merges overrides per language and keeps the shipped copy as fallback', async () => {
  const shippedFa = 'مجموعه‌ای آرام در حال آماده‌سازی است';
  const baseline = await loadI18n({});
  assert.deepEqual(baseline.calls.sort(), ['https://api.zarbang.test/api/public/appearance', 'https://api.zarbang.test/api/public/content']);
  assert.equal(baseline.nodes['notice.title'].textContent, shippedFa, 'an empty override document changes nothing');
  assert.equal(baseline.window.ZarbangI18n.t('notice.title'), shippedFa);

  const edited = await loadI18n({ content: { fa: { 'notice.title': 'مجموعه‌ای تازه در راه است' }, en: {} } });
  assert.equal(edited.nodes['notice.title'].textContent, 'مجموعه‌ای تازه در راه است', 'a saved edit reaches the page without a deploy');
  assert.equal(edited.nodes['footer.note'].textContent, 'آرام ساخته شده. با دقت اندیشیده شده.',
    'a key the owner did not touch keeps its shipped Persian text');
  edited.window.ZarbangI18n.setLanguage('en');
  assert.equal(edited.nodes['notice.title'].textContent, 'A quiet collection is being prepared',
    'a Persian edit must not bleed into the English page');

  const bothEdited = await loadI18n({ content: { fa: { 'join.submit': 'ثبت بازبینی' }, en: { 'join.submit': 'Review preview form' } } });
  assert.equal(bothEdited.nodes['join.submit'].textContent, 'ثبت بازبینی');
  bothEdited.window.ZarbangI18n.setLanguage('en');
  assert.equal(bothEdited.nodes['join.submit'].textContent, 'Review preview form');

  const blank = await loadI18n({ content: { fa: { 'notice.title': '', 'join.submit': '   ' }, en: { 'footer.note': '' } } });
  assert.equal(blank.nodes['notice.title'].textContent, shippedFa, 'a blank override can never delete page text');
  assert.equal(blank.nodes['join.submit'].textContent, 'بررسی فرم پیش‌نمایش');

  const hostile = await loadI18n({ content: { fa: { 'notice.title': '<img src=x onerror=alert(1)>' } } });
  assert.equal(hostile.nodes['notice.title'].textContent, '<img src=x onerror=alert(1)>',
    'the layer writes text, so markup renders as text rather than as a node');
  assert.equal(hostile.nodes['notice.title'].attributes ? hostile.nodes['notice.title'].innerHTML : undefined, undefined,
    'the harness never exposes innerHTML, and the layer never sets it');

  const broken = await loadI18n({ fetchImpl: async (url) => {
    if (String(url).endsWith('/api/public/content')) return { ok: false, status: 500 };
    return { ok: true, json: async () => ({ defaultLanguage: 'fa', persianFont: 'estedad', englishFont: 'manrope' }) };
  } });
  assert.equal(broken.nodes['notice.title'].textContent, shippedFa, 'a failed content read keeps the shipped copy');
  assert.equal(broken.root.getAttribute('data-font-fa'), 'estedad', 'the appearance layer still works when copy fails');

  const noHost = await loadI18n({ fetchImpl: () => { throw new Error('offline'); } });
  assert.equal(noHost.nodes['notice.title'].textContent, shippedFa, 'an unreachable API must not blank the page');
});

test('editable copy stays out of the published Pages bundle', () => {
  assert.ok(!PAGES_FILES.includes('worker/src/content-schema.js'), 'the schema is admin-side only');
  assert.ok(!PAGES_FILES.some((name) => String(name).includes('content')), 'no content-admin file belongs in the bundle');
  for (const name of ['index.html', 'coming-soon.html', 'i18n.js']) {
    assert.ok(PAGES_FILES.includes(name), name + ' is still the shipped public bundle');
  }
});

// The owner entry on the closed page is copy, not a control: the panel may rename it in either language, while the
// destination and the shipped label stay owned by the bundle, so no save can delete the entry or aim it elsewhere.
test('the notice owner preview label is editable, independent of the landing entry, and can never vanish', async () => {
  const shipped = shippedDictionary();
  assert.equal(shipped.fa['notice.ownerPreview'], 'نمایش ویژه مدیر', 'the shipped Persian label is the fallback');
  assert.equal(shipped.en['notice.ownerPreview'], 'Owner Preview', 'the shipped English label is the fallback');
  assert.notEqual(shipped.fa['notice.ownerPreview'], shipped.fa['footer.admin'], 'the two entries are separate strings in Persian');
  assert.notEqual(shipped.en['notice.ownerPreview'], shipped.en['footer.admin'], 'the two entries are separate strings in English');
  assert.equal(contentField('notice.ownerPreview').page, 'notice', 'the field belongs to the notice page');
  assert.equal(contentField('notice.ownerPreview').shared, false, 'the label is notice-only, unlike the shared landing entry');
  assert.equal(contentField('footer.admin').shared, true, 'the landing entry stays the shared field it was');
  assert.throws(() => validateContentSettings({ fa: { 'notice.ownerPreview': '<a href="//elsewhere.example">کلیک</a>' } }),
    /must not contain markup/, 'the new field goes through the same markup refusal');
  assert.throws(() => validateContentSettings({ fa: { 'notice.ownerPreview': 'ن'.repeat(61) } }), /is too long/,
    'the new field carries its own length bound');
  assert.deepEqual(filterContentMap({ 'notice.ownerPreview': '   ' }), {}, 'a whitespace-only stored value is dropped on read');

  for (const name of ['../coming-soon.html', '../docs/coming-soon.html']) {
    const html = await readFile(new URL(name, import.meta.url), 'utf8');
    const anchor = html.match(/<a href="https:\/\/api\.zarbang\.ir\/login\/"[^>]*data-i18n="notice\.ownerPreview"[^>]*>([^<]*)<\/a>/);
    assert.ok(anchor, name + ' must key its owner entry to the editable field');
    assert.equal(anchor[1], 'نمایش ویژه مدیر', name + ' must ship the Persian label as the no-script fallback');
    assert.equal((html.match(/data-i18n="notice\.ownerPreview"/g) || []).length, 1, name + ' must offer exactly one owner entry');
    assert.equal(html.includes('data-i18n="footer.admin"'), false, name + ' must not reuse the landing key');
  }
  assert.equal((await readFile(new URL('../index.html', import.meta.url), 'utf8')).includes('notice.ownerPreview'), false,
    'the landing does not use the notice label');

  const { env, db } = await createEnv();
  try {
    const session = await adminSession(env);
    const panel = await adminContent(env, { session });
    assert.equal(panel.status, 200);
    const noticeRows = panel.payload.schema.find((page) => page.id === 'notice').sections.flatMap((group) => group.fields);
    const row = noticeRows.find((field) => field.key === 'notice.ownerPreview');
    assert.ok(row, 'the notice tab must render a row for the owner preview label');
    assert.equal(row.label, 'برچسب پیوند نمایش ویژه مدیر');
    assert.equal(row.max, 60);
    assert.equal(row.multiline, false, 'a footer link label is a single line');
    assert.equal(row.shared, false, 'the label lives on one page, so the panel must not badge it as shared');
    const landingRows = panel.payload.schema.find((page) => page.id === 'main').sections.flatMap((group) => group.fields);
    assert.equal(landingRows.some((field) => field.key === 'notice.ownerPreview'), false, 'the landing tab must not gain a second owner entry');
    assert.ok(panel.payload.schema.find((page) => page.id === 'notice').sections.find((group) => group.id === 'shared')
      .fields.some((field) => field.key === 'footer.admin'), 'the shared landing entry keeps its own row, untouched');

    const saved = await adminContent(env, {
      method: 'PUT', session,
      body: { fa: { 'notice.ownerPreview': '  پیش‌نمایش مالک  ' }, en: { 'notice.ownerPreview': 'Owner preview' } }
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.payload.content, { fa: { 'notice.ownerPreview': 'پیش‌نمایش مالک' }, en: { 'notice.ownerPreview': 'Owner preview' } },
      'both languages are trimmed and stored as their own documents');
    assert.deepEqual(JSON.parse(settingRow(db, CONTENT_SETTING_KEYS.fa).setting_value), { 'notice.ownerPreview': 'پیش‌نمایش مالک' },
      'editing the notice label stores nothing for the landing label');
    const served = await publicContent(env);
    assert.deepEqual(served.payload, { fa: { 'notice.ownerPreview': 'پیش‌نمایش مالک' }, en: { 'notice.ownerPreview': 'Owner preview' } },
      'the public read hands each language its own label');
    assert.equal(served.headers.get('Cache-Control'), 'no-store', 'a rename shows on the next visit, not after a deploy');

    // A landing-only save must not rename the notice entry, and a notice-only save must not rename the landing entry.
    await adminContent(env, { method: 'PUT', session, body: { fa: { 'footer.admin': 'ورود پنل' } } });
    assert.deepEqual(JSON.parse(settingRow(db, CONTENT_SETTING_KEYS.fa).setting_value), { 'footer.admin': 'ورود پنل' },
      'a language document is replaced, so the notice override returns to the shipped copy');
    const mixed = await loadI18n({ content: JSON.parse(JSON.stringify({ fa: { 'footer.admin': 'ورود پنل' }, en: {} })) });
    assert.equal(mixed.nodes['notice.ownerPreview'].textContent, 'نمایش ویژه مدیر', 'the landing edit never reaches the notice label');
    assert.equal(mixed.nodes['footer.admin'].textContent, 'ورود پنل');

    const edited = await loadI18n({ content: { fa: { 'notice.ownerPreview': 'پیش‌نمایش مالک' }, en: { 'notice.ownerPreview': 'Owner preview' } } });
    assert.equal(edited.nodes['notice.ownerPreview'].textContent, 'پیش‌نمایش مالک', 'a saved edit reaches the closed page without a deploy');
    assert.equal(edited.nodes['notice.ownerPreview'].attributes.href, 'https://api.zarbang.ir/login/',
      'the layer writes text only, so an edit cannot repoint the owner entry');
    assert.equal(edited.nodes['footer.admin'].textContent, 'دسترسی مدیر', 'the landing label keeps its own shipped text');
    edited.window.ZarbangI18n.setLanguage('en');
    assert.equal(edited.nodes['notice.ownerPreview'].textContent, 'Owner preview', 'the English edit renders in English');
    assert.equal(edited.nodes['footer.admin'].textContent, 'Admin access', 'the shipped English landing label stays independent');

    const cleared = await adminContent(env, { method: 'PUT', session, body: { fa: { 'notice.ownerPreview': '' } } });
    assert.deepEqual(cleared.payload.content.fa, {}, 'emptying the field is the documented way back to the shipped copy');
    assert.deepEqual(JSON.parse(settingRow(db, CONTENT_SETTING_KEYS.fa).setting_value), {});
    const baseline = await loadI18n({});
    assert.equal(baseline.nodes['notice.ownerPreview'].textContent, 'نمایش ویژه مدیر', 'an empty document changes nothing');

    const blank = await loadI18n({ content: { fa: { 'notice.ownerPreview': '   ' }, en: { 'notice.ownerPreview': '' } } });
    assert.equal(blank.nodes['notice.ownerPreview'].textContent, 'نمایش ویژه مدیر', 'a blank override can never delete the owner entry');
    const malformed = await loadI18n({ content: { fa: 'not-an-object', en: null } });
    assert.equal(malformed.nodes['notice.ownerPreview'].textContent, 'نمایش ویژه مدیر', 'a malformed document falls back');
    const offline = await loadI18n({ fetchImpl: () => { throw new Error('offline'); } });
    assert.equal(offline.nodes['notice.ownerPreview'].textContent, 'نمایش ویژه مدیر', 'an unreachable API must not remove the entry');
  } finally { db.close(); }
});

// The three legal pages arrive from the first migration carrying one English seed sentence. Read back into the editor
// that sentence is indistinguishable from authored content, so the API names it and the panel says the page is still
// unauthored. Saving real text clears the flag, and while Coming Soon is on no page body reaches a visitor at all.
test('the page editor reports the seed placeholder instead of presenting it as finished legal text', async () => {
  const { db, env } = await createEnv();
  try {
    const session = await adminSession(env);
    for (const key of ['rules', 'privacy', 'refunds']) {
      const got = await call(root + '/api/admin/pages/' + key, env, { session });
      assert.equal(got.status, 200, key + ': the editor can read its page');
      assert.equal(got.payload.markdown, SITE_PAGE_PLACEHOLDER, key + ': the row still holds the seeded sentence');
      assert.equal(got.payload.placeholder, true, key + ': and the payload says so');
    }
    const contact = await call(root + '/api/admin/pages/contact', env, { session });
    assert.equal(contact.payload.placeholder, false, 'the contact page carries real content');

    const saved = await call(root + '/api/admin/pages/rules', env, {
      method: 'PUT', session, body: { markdown: 'شرایط شرکت در حراج را مالک اینجا می‌نویسد.' }
    });
    assert.equal(saved.status, 200);
    const reread = await call(root + '/api/admin/pages/rules', env, { session });
    assert.equal(reread.payload.placeholder, false, 'authoring real text clears the note');
    assert.equal(reread.payload.markdown, 'شرایط شرکت در حراج را مالک اینجا می‌نویسد.');
    assert.ok(/page\.placeholder/.test(adminJs), 'the panel consults the flag rather than matching the string itself');

    const site = await publicSite(env);
    assert.deepEqual(site.payload.pages, {}, 'Coming Soon leaves no page body reachable from the public route');
  } finally { db.close(); }
});
