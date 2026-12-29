// Bilingual Terms management: draft, immutable published versions, and customer consent.
// The promise under test is narrow: the owner can rewrite Persian and English legal copy from the panel without a
// deploy, what a customer accepted can never be reinterpreted afterwards, and none of this opens registration,
// publishes a document, or touches a deployed resource.
// Local evidence only: in-memory SQLite from the real store migrations, EMAIL_MODE=stub, no network, no provider,
// no deployed D1, no Cloudflare resource, no publish.

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/src/index.js';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import { createSession } from '../worker/src/auth.js';
import { CUSTOMER_CSRF_COOKIE, hashCustomerPassword } from '../worker/src/customer-auth.js';
import { TERMS_CONSENT_LIMIT, TERMS_DRAFT_KEYS, hashTermsText, renderTermsDocument, termsBodyHtml } from '../worker/src/terms-store.js';
import { openOps } from '../scripts/lib/ops-switches.mjs';

const root = 'https://zarbang.test';
const storeMigrationUrl = new URL('../worker/migrations/store/', import.meta.url);
const storeMigrationNames = (await readdir(storeMigrationUrl)).filter((name) => name.endsWith('.sql')).sort();
const storeMigrationSql = new Map(await Promise.all(storeMigrationNames.map(async (name) =>
  [name, await readFile(new URL(name, storeMigrationUrl), 'utf8')])));
const termsMigration = '0012_terms_versions.sql';
assert.ok(storeMigrationNames.includes(termsMigration), 'the terms migration must ship with the store set');

const PUBLIC_DIR = new URL('../worker/_public/', import.meta.url);
const ASSET_FILES = new Map([
  ['/terms/', 'terms/index.html'], ['/terms/terms.css', 'terms/terms.css'], ['/terms/terms.js', 'terms/terms.js'],
  ['/admin/', 'admin/index.html'], ['/login/', 'login/index.html']
]);

function assetStub() {
  return { ASSETS: { fetch: async (request) => {
    const path = new URL(request.url).pathname;
    const file = ASSET_FILES.get(path);
    if (!file) return new Response('{"error":"Not found"}', { status: 404, headers: { 'Content-Type': 'application/json' } });
    const body = await readFile(new URL(file, PUBLIC_DIR), 'utf8');
    const type = path.endsWith('.css') ? 'text/css; charset=utf-8'
      : path.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8';
    return new Response(body, { status: 200, headers: { 'Content-Type': type } });
  } } };
}

// withTermsMigration=false reproduces a deployed database that has not had 0012 applied — the state every live
// database is in until the owner approves the migration.
function createEnv({ withTermsMigration = true, registration = true } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of storeMigrationNames) {
    if (!withTermsMigration && name === termsMigration) continue;
    db.exec(storeMigrationSql.get(name));
  }
  openOps(db, 'customer_accounts', 'customer_registration');
  const env = {
    DB: createSqliteD1(db),
    HASH_KEY: 'terms-management-test-key-0123456789',
    CUSTOMER_PASSWORD_PEPPER: 'terms-management-test-pepper-0123456789abc',
    PUBLIC_ORIGIN: root,
    ENVIRONMENT: 'local',
    CREDENTIAL_KEYS_JSON: JSON.stringify({ v1: randomBytes(32).toString('base64') }),
    ENCRYPTION_KEY_VERSION: 'v1',
    EMAIL_KEYS_JSON: JSON.stringify({ v1: randomBytes(32).toString('base64') }),
    EMAIL_KEY_VERSION: 'v1',
    EMAIL_MODE: 'stub',
    CUSTOMER_EMAIL_TEST_SINK: [],
    CUSTOMER_AUTH_ENABLED: 'true',
    CUSTOMER_EMAIL_ENABLED: 'true',
    ...assetStub()
  };
  if (registration) env.CUSTOMER_REGISTRATION_ENABLED = 'true';
  return { env, db };
}

async function adminSession(env) {
  const session = await createSession(env);
  return { id: session.id, token: session.token, csrf: session.csrf };
}

async function call(path, env, { method = 'GET', body, session, origin = root, csrfHeader = true } = {}) {
  const headers = { Origin: origin };
  if (session) {
    headers.Cookie = '__Host-zarbang_session=' + session.token + '; __Host-zarbang_csrf=' + session.csrf;
    if (csrfHeader) headers['X-CSRF-Token'] = session.csrf;
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await worker.fetch(new Request(root + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body)
  }), env);
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch (_) { payload = text; }
  return { status: response.status, payload, text, headers: response.headers };
}

const adminTerms = (env, options) => call('/api/admin/terms', env, options);
const saveDraft = (env, body, session, origin = root) =>
  call('/api/admin/terms/draft', env, { method: 'PUT', body, session, origin });
const publish = (env, session, body = { confirm: true }) => call('/api/admin/terms/publish', env, { method: 'POST', body, session });
const consents = (env, session, origin = root) => call('/api/admin/terms/consents', env, { session, origin });
const termsDocument = (env) => call('/terms/', env);
// Publishing is the only switch the public Terms page consults, so a test that looks at the served document does not
// need to open the shop. The admin surfaces never consult the mode either, which the mode tests assert separately.
const openSite = (env, session) =>
  call('/api/admin/site-mode', env, { method: 'PUT', body: { mode: 'full_site', confirm: true }, session });

async function customerCall(path, env, body) {
  const csrfResponse = await worker.fetch(new Request(root + '/api/customer/csrf', {
    headers: { Origin: root }
  }), env);
  assert.equal(csrfResponse.status, 200, 'the customer CSRF handshake must answer');
  const pair = await csrfResponse.json();
  const cookie = (csrfResponse.headers.getSetCookie() || [])
    .map((value) => value.split(';')[0]).find((value) => value.startsWith(CUSTOMER_CSRF_COOKIE + '=')) || '';
  const response = await worker.fetch(new Request(root + path, {
    method: 'POST',
    headers: { Origin: root, 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': pair.csrfToken },
    body: JSON.stringify(body)
  }), env);
  return { status: response.status, body: await response.json().catch(() => null) };
}

const register = (env, body) => customerCall('/api/customer/register', env, body);
const customerConfig = (env) => call('/api/customer/config', env);

const FA = ['#{1}. تعهدات', '', 'متن فارسی نسخهٔ نخست.', '', 'بند دوم با چند پاراگراف.'].join('\n');
const EN = ['#1. Obligations', '', 'English body of the first published version.', '', 'Second section.'].join('\n');
const FA_NEXT = FA.replace('نخست', 'دوم');
const EN_NEXT = EN.replace('first', 'second');

function draftRow(db, key) {
  return db.prepare('SELECT setting_value, updated_at FROM site_settings WHERE setting_key = ?').get(key);
}
function versionRows(db) {
  return db.prepare('SELECT version, fa_text, en_text, fa_sha256, en_sha256, published_at, restored_from FROM terms_versions ORDER BY rowid').all();
}
function auditTuples(db) {
  return db.prepare('SELECT action, entity_type, entity_id FROM audit_log ORDER BY created_at, rowid').all()
    .map((row) => [row.action, row.entity_type, row.entity_id].join('/'));
}
function customerRow(db, email, { withLanguage = true } = {}) {
  return db.prepare('SELECT id, terms_version, terms_accepted_at' + (withLanguage ? ', terms_language' : '')
    + ', created_at FROM customers WHERE email_normalized = ?').get(email);
}
async function seedDraft(env, db) {
  const session = await adminSession(env);
  const saved = await saveDraft(env, { fa: FA, en: EN }, session);
  assert.equal(saved.status, 200);
  return { session, draft: saved.payload.draft, db };
}

test('the draft is per-language site_settings storage and saving it never creates a version', async () => {
  const { env, db } = createEnv();
  const session = await adminSession(env);
  try {
    const initial = await adminTerms(env, { session });
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.payload.draft, { fa: '', en: '', updatedAt: { fa: null, en: null } });
    assert.deepEqual(initial.payload.versions, []);
    assert.equal(initial.payload.current, null);
    assert.deepEqual(initial.payload.storage, { available: true, error: null });
    assert.deepEqual(initial.payload.languages, ['fa', 'en']);
    assert.equal(initial.payload.fallbackVersion, 'zarbang-terms-v1');
    assert.equal(initial.payload.textMax, 20000);
    assert.equal(initial.payload.consentLimit, TERMS_CONSENT_LIMIT);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM terms_versions').get().c, 0);

    // Persian first, English later: neither write may disturb the other language.
    const faOnly = await saveDraft(env, { fa: FA }, session);
    assert.equal(faOnly.status, 200);
    assert.equal(faOnly.payload.draft.fa, FA);
    assert.equal(faOnly.payload.draft.en, '', 'saving Persian must not invent English copy');
    assert.equal(draftRow(db, TERMS_DRAFT_KEYS.en), undefined, 'the English draft row must not exist yet');

    const enOnly = await saveDraft(env, { en: 'Line one\r\n\r\n\r\nLine two  ' }, session);
    assert.equal(enOnly.payload.draft.fa, FA, 'saving English must not rewrite the Persian draft');
    assert.equal(enOnly.payload.draft.en, 'Line one\n\nLine two', 'the same normalization as other CMS copy applies');

    // The existing validation is reused, not weakened: markup and unsupported languages are refused outright.
    assert.equal((await saveDraft(env, { fa: 'متن با <b>برچسب</b>' }, session)).status, 400);
    assert.equal((await saveDraft(env, { ar: 'نص' }, session)).status, 400);
    assert.equal((await saveDraft(env, {}, session)).status, 400);
    assert.equal((await saveDraft(env, { fa: 'x'.repeat(20001) }, session)).status, 400);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM terms_versions').get().c, 0, 'no draft write may publish a version');

    // Only the language keys actually sent are audited, and an audit row carries no text.
    const actions = auditTuples(db);
    assert.deepEqual(actions.filter((a) => a.startsWith('terms.draft.update/')),
      ['terms.draft.update/terms/terms_draft_fa', 'terms.draft.update/terms/terms_draft_en']);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE entity_id LIKE 'terms_draft%' AND (action LIKE '%publish%' OR action LIKE '%restore%')").get().c, 0);

    // The panel surface is admin-only. Reads are not origin-gated (a state-changing request is), so the proof that a
    // foreign page cannot read this is the SameSite=Strict session cookie, which the harness mirrors by omitting it.
    assert.equal((await adminTerms(env)).status, 401);
    assert.equal((await adminTerms(env, { session, origin: 'https://evil.test' })).status, 200);
    assert.equal((await saveDraft(env, { fa: FA }, null)).status, 401);
    assert.equal((await saveDraft(env, { fa: FA }, session, 'https://evil.test')).status, 403);
  } finally { db.close(); }
});

test('publishing copies the stored draft into a new immutable version and keeps the previous one', async () => {
  const { env, db } = createEnv();
  const session = await adminSession(env);
  try {
    await seedDraft(env, db);
    const first = await publish(env, session);
    assert.equal(first.status, 200);
    assert.deepEqual(Object.keys(first.payload).sort(), ['enSha256', 'faSha256', 'publishedAt', 'version'],
      'the publish response names the new version and nothing else');
    assert.equal(first.payload.version, 'zarbang-terms-v2', 'the shipped v1 draft stays reserved, so the first publish is v2');
    assert.equal(first.payload.faSha256, await hashTermsText(FA));
    assert.equal(first.payload.enSha256, await hashTermsText(EN));
    assert.equal(versionRows(db).length, 1);

    // A published row is already a public page: the shop being closed withholds the catalogue, not the rules a
    // customer is asked to accept, so the text is reachable before the site opens.
    const publishedWhileClosed = await termsDocument(env);
    assert.equal(publishedWhileClosed.status, 200, 'a published version is readable while the site is closed');
    assert.ok(publishedWhileClosed.text.includes('English body of the first published version.'),
      'and it is served from terms_versions, not from the bundle');
    await openSite(env, session);
    // The published page still comes from the database, and nothing about the mode changes it.
    const doc = await termsDocument(env);
    assert.equal(doc.status, 200);
    assert.equal(doc.text.includes('English body of the first published version.'), true,
      'the same document survives the shop opening');
    assert.match(doc.headers.get('Content-Type'), /text\/html/);
    assert.equal(doc.headers.get('Cache-Control'), 'no-store');
    assert.equal(doc.headers.get('X-Robots-Tag'), 'noindex, follow',
      'publishing makes the document current, it does not ask to be indexed');
    assert.ok(doc.text.includes('English body of the first published version.'));
    assert.ok(doc.text.includes('متن فارسی نسخهٔ نخست.'), 'the Persian panel must be visible on the published document');
    assert.ok(doc.text.includes('zarbang-terms-v2'));
    assert.equal(doc.text.includes('zarbang-terms-v1'), false, 'the published document must not advertise the draft version');
    assert.equal(doc.text.includes('It has not been reviewed by the owner'), false,
      'the shipped draft banner must be replaced, not merged');

    // A second publish appends; the earlier row keeps the exact bytes it was published with.
    const before = versionRows(db);
    await saveDraft(env, { fa: FA_NEXT, en: EN_NEXT }, session);
    const second = await publish(env, session);
    assert.equal(second.status, 200);
    assert.equal(second.payload.version, 'zarbang-terms-v3');
    const after = versionRows(db);
    assert.equal(after.length, 2);
    assert.deepEqual(after[0], before[0], 'v2 must be byte-identical after publishing v3');
    assert.equal(after[1].version, 'zarbang-terms-v3');

    const listed = await adminTerms(env, { session });
    assert.deepEqual(listed.payload.versions.map((v) => v.version), ['zarbang-terms-v3', 'zarbang-terms-v2']);
    assert.equal(listed.payload.current, 'zarbang-terms-v3');
    assert.deepEqual(Object.keys(listed.payload.versions[0]).sort(),
      ['enLength', 'enSha256', 'faLength', 'faSha256', 'number', 'publishedAt', 'restoredFrom', 'version']);
    assert.equal(listed.payload.versions[0].fa, undefined, 'the list must not carry the full text');

    // Publishing is an explicit action: an empty or unconfirmed body is refused and nothing is written.
    assert.equal((await publish(env, session, {})).status, 400);
    assert.equal((await publish(env, session, { confirm: false })).status, 400);
    assert.equal((await publish(env, session, { confirm: true, extra: 1 })).status, 400);
    assert.equal((await publish(env, session, { confirm: true, fa: 'text injected from the request' })).status, 400);
    // Re-publishing the identical draft is refused rather than producing a version nobody agreed to.
    assert.equal((await publish(env, session)).status, 409, 'the draft already equals the published version');

    // Immutability, enforced by the table itself: no statement can rewrite or remove a published version.
    assert.throws(() => db.prepare("UPDATE terms_versions SET en_text = 'tampered' WHERE version = 'zarbang-terms-v2'").run(),
      /immutable/i);
    assert.throws(() => db.prepare("DELETE FROM terms_versions WHERE version = 'zarbang-terms-v2'").run(), /immutable/i);
    assert.equal(versionRows(db)[0].en_text, EN);

    // And no admin route offers a way to edit a published version in place.
    const tamper = await call('/api/admin/terms/versions/zarbang-terms-v2', env, { method: 'PUT', body: { en: 'tampered' }, session });
    assert.ok(tamper.status >= 400, 'a published version must not be writable through the panel');
    assert.equal(versionRows(db)[0].en_text, EN, 'the refused request must leave the stored text alone');
    assert.deepEqual(auditTuples(db).filter((a) => a.startsWith('terms.publish/')),
      ['terms.publish/terms/zarbang-terms-v2', 'terms.publish/terms/zarbang-terms-v3']);
  } finally { db.close(); }
});

test('restoring an old version appends a new one instead of rewriting history', async () => {
  const { env, db } = createEnv();
  const session = await adminSession(env);
  try {
    await seedDraft(env, db);
    assert.equal((await publish(env, session)).payload.version, 'zarbang-terms-v2');
    await saveDraft(env, { fa: FA_NEXT, en: EN_NEXT }, session);
    assert.equal((await publish(env, session)).payload.version, 'zarbang-terms-v3');

    assert.equal((await call('/api/admin/terms/versions/zarbang-terms-v2/restore', env, { method: 'POST', body: {}, session })).status, 400,
      'restoring needs the same explicit confirmation as publishing');
    const restored = await call('/api/admin/terms/versions/zarbang-terms-v2/restore', env, { method: 'POST', body: { confirm: true }, session });
    assert.equal(restored.status, 200);
    assert.deepEqual(restored.payload.version, 'zarbang-terms-v4');
    assert.equal(restored.payload.restoredFrom, 'zarbang-terms-v2');

    const rows = versionRows(db);
    assert.deepEqual(rows.map((r) => [r.version, r.restored_from]),
      [['zarbang-terms-v2', null], ['zarbang-terms-v3', null], ['zarbang-terms-v4', 'zarbang-terms-v2']]);
    assert.equal(rows[2].en_text, rows[0].en_text, 'the restored copy must equal the original text');
    assert.equal(rows[0].en_text, EN, 'the original row must be untouched');

    await openSite(env, session);
    const doc = await termsDocument(env);
    assert.ok(doc.text.includes('zarbang-terms-v4') && doc.text.includes('English body of the first published version.'),
      'the page must serve the restored text under the new version id');

    assert.equal((await call('/api/admin/terms/versions/zarbang-terms-v4/restore', env, { method: 'POST', body: { confirm: true }, session })).status, 409,
      'restoring the version that is already current is a no-op attempt and must be refused');
    assert.equal((await call('/api/admin/terms/versions/zarbang-terms-v9/restore', env, { method: 'POST', body: { confirm: true }, session })).status, 404);
    assert.equal((await call('/api/admin/terms/versions/not-a-version/restore', env, { method: 'POST', body: { confirm: true }, session })).status, 400);

    // An older version stays readable for the record.
    const single = await call('/api/admin/terms/versions/zarbang-terms-v2', env, { session });
    assert.equal(single.status, 200);
    assert.equal(single.payload.version.en, EN);
    assert.equal(single.payload.version.fa, FA);
    assert.ok(auditTuples(db).includes('terms.restore/terms/zarbang-terms-v4'));
  } finally { db.close(); }
});

test('the server decides which version a customer accepts and never trusts the browser', async () => {
  const { env, db } = createEnv();
  const session = await adminSession(env);
  try {
    await seedDraft(env, db);
    assert.equal((await publish(env, session)).payload.version, 'zarbang-terms-v2');
    const config = await customerConfig(env);
    assert.deepEqual(config.payload, { registrationEnabled: true, termsVersion: 'zarbang-terms-v2', languages: ['fa', 'en'] });

    const accepted = 'consent-a@example.test';
    const at = Date.now();
    const ok = await register(env, { email: accepted, password: 'a-strong-customer-password', termsAccepted: true, language: 'fa', termsVersion: 'zarbang-terms-v2' });
    assert.equal(ok.status, 200);
    const row = customerRow(db, accepted.toLowerCase());
    assert.equal(row.terms_version, 'zarbang-terms-v2');
    assert.equal(row.terms_language, 'fa', 'the language the form was displayed in is recorded');
    assert.ok(row.terms_accepted_at >= at && row.terms_accepted_at <= Date.now(), 'the accept time is the server clock in UTC');

    // A stale claim is refused before anything is written; a browser cannot backdate consent to v2 after v3 ships.
    await saveDraft(env, { fa: FA_NEXT, en: EN_NEXT }, session);
    assert.equal((await publish(env, session)).payload.version, 'zarbang-terms-v3');
    const staleCount = db.prepare('SELECT COUNT(*) c FROM customers').get().c;
    const stale = await register(env, { email: 'stale@example.test', password: 'a-strong-customer-password', termsAccepted: true, termsVersion: 'zarbang-terms-v2' });
    assert.equal(stale.status, 409);
    assert.match(String(stale.body.error), /updated/i);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM customers').get().c, staleCount, 'a refused consent writes no customer');
    assert.equal(db.prepare("SELECT COUNT(*) c FROM customers WHERE email_normalized = 'stale@example.test'").get().c, 0);

    // A client that sends no version still gets the authoritative one recorded, and a junk language is never guessed.
    const noClaim = await register(env, { email: 'consent-b@example.test', password: 'a-strong-customer-password', termsAccepted: true });
    assert.equal(noClaim.status, 200);
    assert.equal(customerRow(db, 'consent-b@example.test').terms_version, 'zarbang-terms-v3');
    assert.equal(customerRow(db, 'consent-b@example.test').terms_language, null);
    await register(env, { email: 'consent-c@example.test', password: 'a-strong-customer-password', termsAccepted: true, language: 'fr-CA' });
    assert.equal(customerRow(db, 'consent-c@example.test').terms_language, null);
    await register(env, { email: 'consent-d@example.test', password: 'a-strong-customer-password', termsAccepted: true, language: ' EN ' });
    assert.equal(customerRow(db, 'consent-d@example.test').terms_language, 'en');
    assert.equal((await register(env, { email: 'consent-e@example.test', password: 'a-strong-customer-password', termsAccepted: true, termsVersion: 'garbage' })).status, 400);

    // The signed-in account reports the consent it was given, and the served page is the newest version.
    await openSite(env, session);
    const doc = await termsDocument(env);
    assert.ok(doc.text.includes('English body of the second published version.'),
      'the page must serve the newest published text');
    assert.ok(doc.text.includes('zarbang-terms-v3'));
    assert.equal(doc.text.includes('English body of the first published version.'), false);
  } finally { db.close(); }
});

// Audit item 14: the shipped draft name is reserved as "not published", so it cannot be turned into a consent
// target by anything — not a deploy, not a migration, and not a hand-written row. This drives the worst local case:
// a terms_versions row whose version is exactly zarbang-terms-v1, which the real publish path can never produce.
test('a row that claims the reserved draft name still does not license registration', async () => {
  const { env, db } = createEnv();
  const session = await adminSession(env);
  try {
    await seedDraft(env, db);
    const [faSha, enSha] = await Promise.all([hashTermsText('متن جعلی'), hashTermsText('Forged body')]);
    db.prepare('INSERT INTO terms_versions(version, fa_text, en_text, fa_sha256, en_sha256, published_at, created_at, restored_from)'
      + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('zarbang-terms-v1', 'متن جعلی', 'Forged body', faSha, enSha, 1700000000000, 1700000000000, null);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM terms_versions').get().c, 1);

    assert.equal((await customerConfig(env)).payload.termsVersion, null,
      'the reserved name is never advertised as something a visitor is accepting');
    assert.equal((await adminTerms(env, { session })).payload.consentTarget, null);

    const blocked = await register(env, { email: 'forged@example.test', password: 'a-strong-customer-password', termsAccepted: true, language: 'fa' });
    assert.equal(blocked.status, 503, 'a row named v1 is not a publication event');
    assert.deepEqual(blocked.body, { error: 'Terms publication is required before accounts can be created' });
    assert.equal(db.prepare('SELECT COUNT(*) c FROM customers').get().c, 0);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM customer_email_outbox').get().c, 0);
    assert.equal(env.CUSTOMER_EMAIL_TEST_SINK.length, 0);

    // Once a real version exists the reserved name cannot be used as a claim either: the server decides, and a
    // browser that asks to consent to v1 is refused rather than quietly recorded against the forged row.
    assert.equal((await publish(env, session)).payload.version, 'zarbang-terms-v2');
    const claimed = await register(env, { email: 'claim-v1@example.test', password: 'a-strong-customer-password', termsAccepted: true, termsVersion: 'zarbang-terms-v1' });
    assert.equal(claimed.status, 409, 'consent to the reserved draft name cannot be manufactured');
    assert.equal(db.prepare("SELECT COUNT(*) c FROM customers WHERE email_normalized = 'claim-v1@example.test'").get().c, 0);
    const real = await register(env, { email: 'claim-v2@example.test', password: 'a-strong-customer-password', termsAccepted: true });
    assert.equal(real.status, 200);
    assert.equal(customerRow(db, 'claim-v2@example.test').terms_version, 'zarbang-terms-v2');
  } finally { db.close(); }
});

test('acceptance requires an explicit unchecked-off box and records nothing without it', async () => {
  const { env, db } = createEnv();
  const session = await adminSession(env);
  try {
    await seedDraft(env, db);
    await publish(env, session);
    const before = db.prepare('SELECT COUNT(*) c FROM customers').get().c;
    for (const termsAccepted of [undefined, false, 'true', 1, '1', '']) {
      const result = await register(env, {
        email: 'no-consent@example.test', password: 'a-strong-customer-password', termsAccepted
      });
      assert.equal(result.status, 400, 'termsAccepted=' + String(termsAccepted) + ' must be refused');
      assert.match(String(result.body.error), /Terms of Service/i);
    }
    assert.equal(db.prepare('SELECT COUNT(*) c FROM customers').get().c, before, 'an unconfirmed form writes nothing');
    assert.equal(db.prepare('SELECT COUNT(*) c FROM customer_email_outbox').get().c, 0);
  } finally { db.close(); }
});

test('the consent history is admin-only and free of personal data', async () => {
  const { env, db } = createEnv();
  const session = await adminSession(env);
  try {
    await seedDraft(env, db);
    await publish(env, session);
    await register(env, { email: 'person-a@example.test', password: 'a-strong-customer-password', termsAccepted: true, language: 'fa' });
    await register(env, { email: 'person-b@example.test', password: 'a-strong-customer-password', termsAccepted: true, language: 'en' });

    const list = await consents(env, session);
    assert.equal(list.status, 200);
    assert.deepEqual(Object.keys(list.payload).sort(), ['consents', 'limit']);
    assert.equal(list.payload.limit, TERMS_CONSENT_LIMIT);
    assert.equal(list.payload.consents.length, 2);
    for (const row of list.payload.consents) {
      assert.deepEqual(Object.keys(row).sort(), ['acceptedAt', 'customerId', 'language', 'termsVersion']);
      assert.equal(typeof row.customerId, 'string');
      assert.equal(row.termsVersion, 'zarbang-terms-v2');
      assert.equal(typeof row.acceptedAt, 'number');
    }
    // Nothing identifying a person may leak into this view: no email, no handle, no hash, no session material.
    assert.doesNotMatch(list.text, /person-a|person-b|example\.test|display|password|csrf|token/i);
    const ids = list.payload.consents.map((row) => row.customerId);
    assert.deepEqual(new Set(ids).size, 2);

    // Ordinary visitors and customers cannot read it: the gate is the admin session itself.
    assert.equal((await consents(env)).status, 401);
    assert.equal((await consents(env, { token: 'not-a-real-session', csrf: 'nope', id: 'x' })).status, 401);
    assert.equal((await consents(env, session, 'https://evil.test')).status, 200,
      'a read is not origin-gated; a browser cannot carry the SameSite=Strict cookie cross-site');
    assert.equal((await call('/api/admin/terms/draft', env,
      { method: 'PUT', body: { fa: FA }, session, csrfHeader: false })).status, 403,
      'every write through the same surface still needs the CSRF header');
    // The account surface itself only ever reports its own consent, never anyone else's.
    const me = await call('/api/customer/me', env);
    assert.equal(me.status, 401);
  } finally { db.close(); }
});

test('a database without the terms migration cannot record consent, and nothing else changes', async () => {
  const { env, db } = createEnv({ withTermsMigration: false });
  const session = await adminSession(env);
  try {
    // The published document comes from terms_versions or not at all: an un-migrated database has published nothing,
    // so no Terms page is public here, and the copy shipped in the bundle is never used as a fallback.
    const doc = await termsDocument(env);
    assert.equal(doc.status, 404, 'a database without the table publishes no Terms document');
    assert.equal(doc.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    assert.equal(doc.text.includes('zarbang-terms-v1'), false, 'the shipped draft file must not be served as a fallback');
    await openSite(env, session);
    assert.equal((await termsDocument(env)).status, 404, 'opening the shop publishes nothing by itself');

    // Audit item 14: the draft name is no longer a consent target, so the capability endpoint reports "nothing
    // published" instead of advertising a label that would record acceptance of freely editable text.
    assert.deepEqual((await customerConfig(env)).payload,
      { registrationEnabled: true, termsVersion: null, languages: ['fa', 'en'] },
      'config says nothing is published rather than offering the draft as the consent version');

    // The owner can still prepare the text; only publishing needs the table, and it says so plainly.
    const read = await adminTerms(env, { session });
    assert.equal(read.status, 200);
    assert.equal(read.payload.storage.available, false);
    assert.match(read.payload.storage.error, /0012_terms_versions\.sql/);
    assert.deepEqual(read.payload.versions, []);
    assert.equal(read.payload.current, null);
    assert.equal(read.payload.consentTarget, null, 'the panel is told there is no consent target to promise');
    assert.equal(read.payload.fallbackVersion, 'zarbang-terms-v1', 'the draft label is still reported for what it is');
    assert.equal((await saveDraft(env, { fa: FA, en: EN }, session)).status, 200);
    assert.equal((await publish(env, session)).status, 503);
    assert.equal((await consents(env, session)).status, 503);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM site_settings WHERE setting_key LIKE ?').get('terms_draft%').c, 2);

    // Registration is the surface that needs an immutable row. It refuses, and it refuses before its first write,
    // so an un-migrated database cannot accumulate accounts whose consent names freely editable draft text.
    const result = await register(env, { email: 'legacy@example.test', password: 'a-strong-customer-password', termsAccepted: true, language: 'fa' });
    assert.equal(result.status, 503, 'nothing published means there is nothing a customer may consent to');
    assert.deepEqual(result.body, { error: 'Terms publication is required before accounts can be created' });
    assert.equal(db.prepare('SELECT COUNT(*) c FROM customers').get().c, 0, 'a refused registration writes no account');
    assert.equal(db.prepare('SELECT COUNT(*) c FROM customer_email_outbox').get().c, 0, 'a refused registration queues no mail');
    assert.equal(db.prepare('SELECT COUNT(*) c FROM customer_email_tokens').get().c, 0, 'a refused registration mints no token');
    assert.equal(db.prepare('SELECT COUNT(*) c FROM customer_rate_limits').get().c, 0, 'the gate runs before signup quota is spent');
    assert.equal(env.CUSTOMER_EMAIL_TEST_SINK.length, 0, 'nothing is delivered');

    // Sign-in must keep working for accounts that predate this gate: the session query names terms_language, which
    // this schema does not have, and a stored consent row is read back without being re-interpreted. The account is
    // written directly, hashed by the same code path, because no API route can create one while nothing is published.
    const legacyHash = await hashCustomerPassword(env, 'a-strong-customer-password');
    db.prepare("INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at, last_login_at,"
      + " email_verified_at, display_name, terms_accepted_at, terms_version)"
      + " VALUES ('legacy-1', 'legacy@example.test', ?, 'active', ?, ?, NULL, ?, NULL, ?, 'zarbang-terms-v1')")
      .run(legacyHash, Date.now() - 86400000, Date.now(), Date.now() - 86400000, Date.now() - 86400000);
    const csrfResponse = await worker.fetch(new Request(root + '/api/customer/csrf', { headers: { Origin: root } }), env);
    const pair = await csrfResponse.json();
    const csrfCookie = (csrfResponse.headers.getSetCookie() || [])
      .map((value) => value.split(';')[0]).find((value) => value.startsWith(CUSTOMER_CSRF_COOKIE + '=')) || '';
    const login = await worker.fetch(new Request(root + '/api/customer/login', {
      method: 'POST',
      headers: { Origin: root, 'Content-Type': 'application/json', Cookie: csrfCookie, 'X-CSRF-Token': pair.csrfToken },
      body: JSON.stringify({ email: 'legacy@example.test', password: 'a-strong-customer-password' })
    }), env);
    assert.equal(login.status, 200, 'a legacy database must still be able to sign a customer in');
    const cookies = (login.headers.getSetCookie() || []).map((value) => value.split(';')[0]).join('; ');
    const me = await call('/api/customer/me', env, { session: null });
    assert.equal(me.status, 401, 'the account surface needs the session cookie');
    const signed = await worker.fetch(new Request(root + '/api/customer/me', { headers: { Origin: root, Cookie: cookies } }), env);
    assert.equal(signed.status, 200);
    const profile = await signed.json();
    assert.equal(profile.termsVersion, 'zarbang-terms-v1');
    assert.equal(profile.termsLanguage, null, 'the unrecorded language is simply absent, not guessed');
  } finally { db.close(); }
});

test('none of this opens registration or changes what the closed production site answers', async () => {
  const { env, db } = createEnv({ registration: false });
  const session = await adminSession(env);
  try {
    await seedDraft(env, db);
    await publish(env, session);
    const config = await customerConfig(env);
    assert.equal(config.payload.registrationEnabled, false, 'the registration flag stays the only gate');
    assert.equal(config.payload.termsVersion, 'zarbang-terms-v2');
    const closed = await register(env, { email: 'anyone@example.test', password: 'a-strong-customer-password', termsAccepted: true });
    assert.equal(closed.status, 404, 'a closed surface must answer exactly as before');
    assert.equal(db.prepare('SELECT COUNT(*) c FROM customers').get().c, 0);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM customer_email_outbox').get().c, 0, 'no email may be queued');
    assert.equal(env.CUSTOMER_EMAIL_TEST_SINK.length, 0);

    // The public shop answer and the shipped bundle are untouched by the new surface.
    const site = await call('/api/public/site', env);
    assert.equal(site.status, 200);
    const admin = await call('/admin/', env);
    assert.match(admin.headers.get('X-Robots-Tag') || '', /noindex/);
  } finally { db.close(); }
});

test('rendering a published document stays escaped, script-free and reuses the shipped tab contract', async () => {
  assert.equal(termsBodyHtml('# Heading\n\n<script>alert(1)</script>\n& plain'),
    '      <h2>Heading</h2>\n      <p>&lt;script&gt;alert(1)&lt;/script&gt;</p>\n      <p>&amp; plain</p>');
  const html = renderTermsDocument({
    version: 'zarbang-terms-v2', publishedAt: Date.UTC(2026, 11, 21, 8, 30),
    fa: '# فارسی\n\n<script>بد</script>', en: '# English\n\n<script>bad</script>'
  });
  assert.ok(html.includes('<h2>فارسی</h2>') && html.includes('<h2>English</h2>'));
  assert.equal(html.includes('<script>'), false, 'stored text can never open a script tag');
  assert.equal(html.includes('</script><script'), false);
  assert.match(html, /id="tab-fa"[\s\S]*aria-controls="panel-fa"/);
  assert.match(html, /id="tab-en"[\s\S]*aria-controls="panel-en"/);
  assert.match(html, /<link rel="stylesheet" href="\/terms\/terms\.css">/);
  assert.match(html, /<script src="\/terms\/terms\.js" defer><\/script>/);
  assert.doesNotMatch(html, /\son[a-z]+=/, 'the strict CSP forbids inline handlers');
  assert.doesNotMatch(html, /style="/, 'the strict CSP forbids inline styles');
  assert.ok(html.includes('08:30 UTC') && html.includes('PUBLISHED'));
});

test('the admin panel wires the terms tab without disturbing the pinned surfaces', async () => {
  const html = await readFile(new URL('admin/index.html', PUBLIC_DIR), 'utf8');
  const js = await readFile(new URL('admin/admin.js', PUBLIC_DIR), 'utf8');
  const css = await readFile(new URL('admin/admin.css', PUBLIC_DIR), 'utf8');
  const termsCss = await readFile(new URL('terms/terms.css', PUBLIC_DIR), 'utf8');

  const nav = html.indexOf('data-tab="terms"');
  const panel = html.indexOf('id="panel-terms"');
  const status = html.indexOf('id="panel-status"');
  const settings = html.indexOf('id="panel-settings"');
  assert.ok(nav > -1 && panel > -1, 'the panel must offer a terms tab');
  assert.ok(panel < status && status < settings,
    'panel-terms must sit before panel-status so the preview link stays between status and settings');
  const slice = html.slice(panel, status);
  assert.doesNotMatch(slice, /\son[a-z]+=/, 'no inline handler in the terms markup');
  assert.doesNotMatch(slice, /style="/, 'no inline style in the terms markup');
  for (const id of ['save-terms-draft', 'publish-terms', 'terms-draft-fa', 'terms-draft-en',
    'terms-current-version', 'terms-version-rows', 'terms-consent-rows', 'refresh-terms']) {
    assert.ok(slice.includes('id="' + id + '"'), 'the terms panel needs #' + id);
  }
  assert.ok(slice.includes('aria-labelledby="nav-terms"') || slice.includes('aria-controls="panel-terms"'));

  for (const symbol of ['loadAdminTerms', 'saveAdminTermsDraft', 'publishAdminTerms', 'restoreAdminTerms',
    'renderTermsConsents', '/api/admin/terms/draft', '/api/admin/terms/publish', '/api/admin/terms/consents']) {
    assert.ok(js.includes(symbol), 'admin.js must implement ' + symbol);
  }
  assert.match(js, /confirm\(/, 'publishing and restoring need a confirmation step');
  assert.equal(/innerHTML/.test(js.slice(js.indexOf('function loadAdminTerms'), js.indexOf('function loadAdminTerms') + 9000)), false,
    'the terms rendering must build DOM nodes, not HTML strings');
  assert.ok(css.includes('#panel-terms'), 'the terms panel has its own styles');
  assert.ok(termsCss.includes('.version-banner') && termsCss.includes('.version-flag'));
});

// The public Terms surface is a document, not a status announcement. Nothing a visitor or a signing-up customer reads
// may call the wording a draft, the page has to answer without a session while the shop is still closed, and the
// internal version state that consent records depend on must survive the copy being cleaned up.
test('the published Terms page answers an anonymous visitor on a closed site and carries no draft wording', async () => {
  const { env, db } = createEnv();
  const session = await adminSession(env);
  try {
    await seedDraft(env, db);
    const published = await publish(env, session);
    assert.equal(published.status, 200);

    const response = await termsDocument(env);
    assert.equal(response.status, 200, 'the rules stay readable while the storefront is closed');
    assert.equal(response.headers.get('Set-Cookie'), null, 'reading the legal page neither needs nor starts a session');
    assert.equal(response.headers.get('Location'), null, 'and it is served in place, not bounced to a login');

    const html = response.text;
    for (const wording of ['DRAFT', 'draft-banner', 'draft-flag', 'پیش‌نویس']) {
      assert.equal(html.includes(wording), false, 'the served document never shows ' + wording);
    }
    assert.match(html, /<span class="version-flag"[^>]*>PUBLISHED<\/span>/, 'it states the real internal state instead');
    assert.ok(html.includes(published.payload.version), 'and names the exact version a customer will accept');
    assert.match(html, /^<!doctype html>\n<html lang="fa" dir="rtl">/, 'the document opens in the language it shows first');
    assert.match(html, /id="tab-fa"[^>]*aria-selected="true"/, 'with the Persian tab selected');
    // The shell is Persian and the English panel is opted out of it explicitly. A rendering that only inherits a
    // direction silently flips when the shell language changes, which is how the English text ended up right-aligned.
    assert.match(html, /id="panel-en"[^>]*lang="en"[^>]*dir="ltr"[^>]*hidden/, 'the English panel declares its own direction');
    assert.match(html, /<h1 lang="en" dir="ltr">Terms of Service<\/h1>/, 'and so does every English-only heading and banner');
    assert.equal((html.match(/<h1 lang="en" dir="ltr">/g) || []).length, 1);
    assert.match(html, /id="panel-en"[^>]*hidden/, 'and the English panel present but hidden until chosen');
    assert.match(html, /id="panel-fa"/, 'both panels ship in the same document, so no second request is needed');
    assert.equal(/<script(?![^>]*src=)/.test(html), false, 'and no inline script comes with it');
  } finally { db.close(); }
});

// The draft qualifier lived in six user-facing places across two locales and a Pages mirror. A label is the only
// thing that was wrong there, so this pins the copy itself rather than trusting the render test above.
test('no user-facing copy labels the Terms link a draft, in either locale or in the mirror', async () => {
  const surfaces = {
    'root i18n': await readFile(new URL('../i18n.js', import.meta.url), 'utf8'),
    'docs i18n mirror': await readFile(new URL('../docs/i18n.js', import.meta.url), 'utf8'),
    'public page': await readFile(new URL('../index.html', import.meta.url), 'utf8'),
    'notice page': await readFile(new URL('../coming-soon.html', import.meta.url), 'utf8'),
    'notice mirror': await readFile(new URL('../docs/coming-soon.html', import.meta.url), 'utf8'),
    'account i18n': await readFile(new URL('../worker/_public/account/i18n.js', import.meta.url), 'utf8'),
    'register screen': await readFile(new URL('../worker/_public/account/auth.html', import.meta.url), 'utf8')
  };
  for (const [name, text] of Object.entries(surfaces)) {
    assert.equal(/(Terms|قوانین)[^<\n]{0,30}(draft|پیش‌نویس)/i.test(text), false,
      name + ' must not label the Terms link a draft');
  }
  const publicLabels = [...surfaces['root i18n'].matchAll(/'(?:terms\.link|footer\.terms)': '([^']+)'/g)].map((m) => m[1]);
  assert.equal(publicLabels.length, 4, 'two locales for the notice link and the footer link');
  assert.deepEqual([...new Set(publicLabels)].sort(), ['Terms of Service', 'قوانین و شرایط'],
    'the public link names the document and nothing else');
  const consentLabels = [...surfaces['account i18n'].matchAll(/'auth\.register\.termsLink': '([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(consentLabels.sort(), ['Terms and Conditions', 'قوانین و شرایط'],
    'and the consent checkbox names the same document it links to');
});
