import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/src/index.js';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import { createSession } from '../worker/src/auth.js';
import {
  MEDIA_ALT_MAX, MEDIA_EXTENSIONS, MEDIA_FORMATS, MEDIA_GALLERY_MAX, MEDIA_IMPORT_MAX, MEDIA_LABEL_MAX,
  MEDIA_MAX_BYTES, MEDIA_MAX_EDGE, MEDIA_MAX_PIXELS, MEDIA_SLOTS, mediaObjectKey, sniffImageHeader,
  validateMediaImport, validateProductMedia
} from '../worker/src/media-schema.js';
import { getMediaBackend, listMediaBackends, registerMediaBackend } from '../worker/src/media/registry.js';
import { MEDIA_BACKEND_CONTRACT, isMediaBackend } from '../worker/src/media/contract.js';
import { LOCAL_SAMPLE_MEDIA_KEY, localSampleMediaBackend } from '../worker/src/media/local-sample.js';
import { importAssets, mediaStatus, updateAssetMetadata } from '../worker/src/media-store.js';

// The media library (Phase E4). What this file defends is narrow and deliberate: the library may describe a picture,
// search it, attach it to an artwork, and refuse to drop it while an artwork uses it — and it may not, in this state,
// accept or serve a single byte. Every inertness assertion is the Owner's open storage decision
// (docs/media-storage-platform-review.md) reflected in code rather than pre-empted by it.
// Local evidence only: in-memory SQLite, the shipped migration set, no deployed D1, no bucket, no Cloudflare call.

const root = 'https://zarbang.test';
const storeUrl = new URL('../worker/migrations/store/', import.meta.url);
const storeFiles = (await readdir(storeUrl)).filter((name) => name.endsWith('.sql')).sort();
const storeSql = await Promise.all(storeFiles.map(async (name) => readFile(new URL(name, storeUrl), 'utf8')));
const mediaSql = await readFile(new URL('0021_media_library.sql', storeUrl), 'utf8');
const adminHtml = await readFile(new URL('../worker/_public/admin/index.html', import.meta.url), 'utf8');
const adminJs = await readFile(new URL('../worker/_public/admin/admin.js', import.meta.url), 'utf8');
const adminCss = await readFile(new URL('../worker/_public/admin/admin.css', import.meta.url), 'utf8');
const indexSource = await readFile(new URL('../worker/src/index.js', import.meta.url), 'utf8');

const BASE_ENV = {
  HASH_KEY: 'media-library-test-key-0123456789a', PUBLIC_ORIGIN: root, ENVIRONMENT: 'local',
  ASSETS: { fetch: async () => new Response('{"error":"Not found"}', { status: 404 }) }
};

function harness(options) {
  const settings = Object.assign({ migrations: 'all', environment: 'local', backend: null }, options || {});
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const files = settings.migrations === 'all'
    ? storeSql
    : storeSql.slice(0, storeFiles.indexOf('0021_media_library.sql'));
  for (const sql of files) db.exec(sql);
  const env = Object.assign({}, BASE_ENV, { DB: createSqliteD1(db), ENVIRONMENT: settings.environment });
  if (settings.backend) env.MEDIA_BACKEND = settings.backend;
  return { db, env };
}

function addProduct(db, id, title) {
  const at = 1700000000000;
  db.prepare('INSERT INTO products(id, slug, title, artwork_key, base_price_toman, entry_fee_toman, status, hidden,'
    + ' display_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, id, title, 'art-orbit', 1200, 100, 'open', 0, 1, at, at);
}

// A digest is the only thing that identifies bytes here, so the fixtures carry real SHA-256 values. A placeholder
// string of the right length would pass the format check and hide a key-derivation bug.
const digest = (text) => createHash('sha256').update(text).digest('hex');
const item = (name, overrides) => Object.assign({
  label: name, format: 'png', byteLength: 4096, width: 1200, height: 1600, digest: digest(name)
}, overrides || {});

async function session(env) {
  const created = await createSession(env);
  return { id: created.id, token: created.token, csrf: created.csrf };
}

async function call(url, env, options) {
  const settings = Object.assign({ method: 'GET', origin: root, csrfHeader: true, csrfCookie: null }, options || {});
  const headers = { Origin: settings.origin };
  if (settings.auth) {
    const parts = ['__Host-zarbang_session=' + settings.auth.token];
    const csrf = settings.csrfCookie === null ? settings.auth.csrf : settings.csrfCookie;
    if (csrf !== null) parts.push('__Host-zarbang_csrf=' + csrf);
    headers.Cookie = parts.join('; ');
    if (settings.csrfHeader && csrf !== null) headers['X-CSRF-Token'] = csrf;
  }
  if (settings.contentType) headers['Content-Type'] = settings.contentType;
  else if (settings.body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await worker.fetch(new Request(url, {
    method: settings.method, headers,
    body: settings.body === undefined ? undefined
      : (typeof settings.body === 'string' ? settings.body : JSON.stringify(settings.body))
  }), env);
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch (_) { payload = text; }
  return { status: response.status, payload, headers: response.headers };
}

const media = (env, path, options) => call(root + '/api/admin/media' + path, env, options);
const assetRoute = (env, id, options) => media(env, '/assets/' + id, options);
const importThrough = (env, auth, items) => media(env, '/assets', { method: 'POST', auth, body: { items, confirm: true } });

function auditTuples(db) {
  return db.prepare('SELECT action, entity_type, entity_id FROM audit_log ORDER BY created_at, rowid').all()
    .map((row) => [row.action, row.entity_type, row.entity_id].join('/'));
}
function settingKeys(db) {
  return db.prepare('SELECT setting_key FROM site_settings ORDER BY setting_key').all().map((row) => row.setting_key);
}

// --- the backend question ------------------------------------------------------------------------------------------------

test('the library registers the local sample and the r2 backend the Owner selected on 2026-12-28', () => {
  assert.deepEqual(MEDIA_BACKEND_CONTRACT.slice(), ['key', 'production', 'delivery']);
  assert.equal(isMediaBackend(localSampleMediaBackend), true);
  assert.equal(isMediaBackend({ key: 'x', production: false }), false,
    'a backend that cannot answer the delivery question is not a backend');
  assert.equal(isMediaBackend(null), false);
  // Amended 2026-12-28: this asserted exactly one backend while the storage decision was open. The Owner chose r2
  // (docs/media-storage-platform-review.md, Option F), and test/media-r2.test.js defends that adapter. The local
  // sample stays registered and stays local-only.
  assert.deepEqual(listMediaBackends(), [
    { key: LOCAL_SAMPLE_MEDIA_KEY, production: false },
    { key: 'r2', production: true }
  ]);
  assert.equal(localSampleMediaBackend.production, false, 'no checked-in backend may be usable outside local development');

  const local = localSampleMediaBackend.delivery({ ENVIRONMENT: 'local' }, { objectKey: 'media/abc.png' });
  assert.equal(local.available, false, 'the sample backend never claims it can hand over a file');
  assert.match(local.reason, /media\/abc\.png/, 'and it names the file it is declining to serve');
  assert.equal(localSampleMediaBackend.delivery({}, {}).available, false);
  assert.equal(localSampleMediaBackend.delivery({}, {}).reason, 'Media bytes are not served in this environment.');

  // Lookup is by exact string with no implicit default, mirroring the email and gateway registries.
  assert.equal(getMediaBackend(undefined), null);
  assert.equal(getMediaBackend(null), null);
  assert.equal(getMediaBackend(''), null);
  assert.equal(getMediaBackend('Local-Sample'), null, 'the key is case-sensitive, so a typo resolves to nothing');
  assert.equal(getMediaBackend('r2-prod'), null, 'a backend nobody wrote is not silently substituted');
  assert.equal(getMediaBackend('R2'), null, 'and that holds for the backend the Owner did select');
  assert.equal(getMediaBackend(LOCAL_SAMPLE_MEDIA_KEY), localSampleMediaBackend);
});

// --- the ceilings are one number, not two ------------------------------------------------------------------------------

test('every ceiling the store validates is the ceiling migration 0021 enforces', () => {
  const needles = [
    ['byte_length <= ' + MEDIA_MAX_BYTES, 'the file-size cap'],
    ['width_px BETWEEN 1 AND ' + MEDIA_MAX_EDGE, 'the width cap'],
    ['height_px BETWEEN 1 AND ' + MEDIA_MAX_EDGE, 'the height cap'],
    ['width_px * height_px <= ' + MEDIA_MAX_PIXELS, 'the pixel-count cap'],
    ['length(label) BETWEEN 1 AND ' + MEDIA_LABEL_MAX, 'the label cap'],
    ['alt_en IS NULL OR length(alt_en) BETWEEN 1 AND ' + MEDIA_ALT_MAX, 'the English alt cap'],
    ['alt_fa IS NULL OR length(alt_fa) BETWEEN 1 AND ' + MEDIA_ALT_MAX, 'the Persian alt cap'],
    ["format IN ('" + MEDIA_FORMATS.join("', '") + "')", 'the format allowlist'],
    ["slot IN ('" + MEDIA_SLOTS.join("', '") + "')", 'the slot list'],
    ['position BETWEEN 0 AND ' + (MEDIA_GALLERY_MAX - 1), 'the gallery position range']
  ];
  for (const [needle, label] of needles) {
    assert.ok(mediaSql.includes(needle), 'migration 0021 does not carry ' + label + ' (' + needle + ')');
  }
  assert.deepEqual(Object.keys(MEDIA_EXTENSIONS).slice(), MEDIA_FORMATS.slice(), 'every accepted format has an extension');
  assert.equal(MEDIA_EXTENSIONS.jpeg, 'jpg', 'the stored format name is jpeg, the file name is jpg');
  assert.equal(mediaObjectKey(digest('x'), 'jpeg'), 'media/' + digest('x') + '.jpg');
  assert.equal(mediaObjectKey(digest('x').toUpperCase(), 'PNG'), 'media/' + digest('x') + '.png',
    'the digest is normalised and the format read case-insensitively before any key exists');
  assert.throws(() => mediaObjectKey(digest('x'), 'gif'), /not accepted/);
  assert.throws(() => mediaObjectKey('nope', 'png'), /SHA-256/);
  assert.equal(MEDIA_IMPORT_MAX, 50);
  assert.equal(MEDIA_GALLERY_MAX, 25);
  assert.deepEqual(validateMediaImport({ confirm: true, items: [item('one')] }).assets[0].objectKey,
    'media/' + digest('one') + '.png', 'the key the validator builds is the key the trigger demands');
  assert.deepEqual(validateProductMedia({ main: null, gallery: [] }), { main: null, gallery: [] });
});

// --- an uninstalled library is a stated condition, not a crash ---------------------------------------------------------

test('a database without migration 0021 says so by name instead of failing', async () => {
  const { db, env } = harness({ migrations: 'none', backend: LOCAL_SAMPLE_MEDIA_KEY });
  const auth = await session(env);
  addProduct(db, 'p1', 'Glasses');

  const list = await media(env, '/assets', { auth });
  assert.equal(list.status, 503);
  assert.match(list.payload.error, /0021_media_library\.sql/);

  for (const [path, options] of [
    ['/links', {}],
    ['/assets/med-1', {}],
    ['/products/p1', {}],
    ['/assets', { method: 'POST', body: { items: [item('a')], confirm: true } }],
    ['/assets/med-1/detach', { method: 'POST' }],
    ['/assets/med-1', { method: 'PUT', body: { revision: 1, label: 'x' } }],
    ['/assets/med-1', { method: 'DELETE' }],
    ['/products/p1', { method: 'PUT', body: { main: 'med-1' } }]
  ]) {
    const response = await media(env, path, Object.assign({ auth }, options));
    assert.equal(response.status, 503, path + ' must name the missing migration');
    assert.match(response.payload.error, /0021_media_library\.sql/);
  }

  // The status route is the exception on purpose: the panel asks it first, and its answer is a report, not an error.
  const status = await media(env, '/status', { auth });
  assert.equal(status.status, 200);
  assert.equal(status.payload.installed, false);
  assert.equal(status.payload.writable, true, 'a selected backend is still only half of what writing needs');
  assert.equal(status.payload.servesBytes, false);
  assert.match(status.payload.counts.error, /0021_media_library\.sql/, 'the counts carry the missing-migration reason');
  assert.deepEqual(status.payload.counts, {
    available: false, assets: 0, bytes: 0, attached: 0, detached: 0, links: 0, error: status.payload.counts.error
  });

  // With neither a schema nor a backend, the write names the backend first and the read names the migration: the two
  // halves of the same answer, in the order the Owner has to decide them.
  const bare = harness({ migrations: 'none' });
  const bareAuth = await session(bare.env);
  const bareImport = await importThrough(bare.env, bareAuth, [item('none')]);
  assert.equal(bareImport.status, 503);
  assert.match(bareImport.payload.error, /no media backend is selected/);
  assert.match((await media(bare.env, '/assets', { auth: bareAuth })).payload.error, /0021_media_library\.sql/);
  const bareStatus = (await media(bare.env, '/status', { auth: bareAuth })).payload;
  assert.equal(bareStatus.installed, false);
  assert.equal(bareStatus.writable, false);
  assert.equal(bareStatus.backend, null);
  assert.match(bareStatus.reason, /0021_media_library\.sql/, 'with no backend at all, the missing schema is the reason given');
});

// --- access control ----------------------------------------------------------------------------------------------------

test('every media route sits behind the admin session, Origin and CSRF checks', async () => {
  const { env } = harness({ backend: LOCAL_SAMPLE_MEDIA_KEY });
  const auth = await session(env);
  const target = '/assets?limit=1';

  assert.equal((await media(env, target, {})).status, 401, 'an anonymous caller never reads the library');
  assert.equal((await media(env, target, { auth, origin: 'https://evil.test' })).status, 200,
    'a read is session-gated, the same way every other admin read is; the Origin check guards state changes');
  assert.equal((await assetRoute(env, 'med-absent', { auth })).status, 404, 'an unknown asset is not found, not forbidden');
  assert.equal((await assetRoute(env, 'bad id!', { auth })).status, 404, 'a malformed id is not found either');

  const write = { method: 'POST', auth, body: { items: [item('x')], confirm: true } };
  assert.equal((await media(env, '/assets', Object.assign({}, write, { origin: 'https://evil.test' }))).status, 403);
  assert.equal((await media(env, '/assets', Object.assign({}, write, { csrfCookie: 'stale' }))).status, 403);
  assert.equal((await media(env, '/assets', Object.assign({}, write, { csrfCookie: 'none', csrfHeader: false }))).status, 403);

  // The route layer answers its own content questions, and the one thing it will not do is take a file.
  const multipart = await media(env, '/assets', {
    method: 'POST', auth, contentType: 'multipart/form-data; boundary=x', body: '--x\r\nnope\r\n--x--\r\n'
  });
  assert.equal(multipart.status, 415, 'no media route accepts an upload body');
  assert.equal((await media(env, '/assets', { method: 'POST', auth, contentType: 'image/png', body: 'PNG' })).status, 415);
  assert.equal((await media(env, '/assets', { method: 'POST', auth, body: '{' })).payload.error, 'Request body is invalid JSON');
  const huge = await media(env, '/assets', {
    method: 'POST', auth, body: JSON.stringify({ items: [item('y', { label: 'z'.repeat(20000) })], confirm: true })
  });
  assert.equal(huge.status, 413);

  for (const path of ['/notes', '/assets/med-1/serve', '/buckets', '']) {
    const response = await media(env, path, { auth });
    assert.equal(response.status, 404, path + ' is not a media route');
  }
  assert.equal((await assetRoute(env, 'med-absent', { method: 'DELETE', auth })).status, 404);
  assert.equal((await assetRoute(env, 'med-absent', { method: 'POST', auth })).status, 404);
  assert.equal(indexSource.split('handleAdminMedia').length - 1, 2,
    'the surface is entered once, from inside the admin handler, and imported once');
  assert.equal(/\/api\/public\/[a-z-]*media/i.test(indexSource), false, 'no public path reaches the media library');
});

// --- production inertness ----------------------------------------------------------------------------------------------

test('with no backend selected, and outside local development, the library files nothing', async () => {
  const { db, env } = harness();
  const auth = await session(env);
  addProduct(db, 'p1', 'Glasses');

  const noBackend = await importThrough(env, auth, [item('quiet')]);
  assert.equal(noBackend.status, 503);
  assert.match(noBackend.payload.error, /no media backend is selected/);
  assert.match(noBackend.payload.error, /no byte storage has been authorized/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_assets').get().n, 0, 'a refused import writes nothing');
  assert.deepEqual(auditTuples(db), [], 'and audits nothing');

  const status = (await media(env, '/status', { auth })).payload;
  assert.equal(status.installed, true, 'the schema is there; the component is not');
  assert.equal(status.writable, false);
  assert.equal(status.backend, null);
  assert.match(status.reason, /no media backend is selected/);
  assert.match((await assetRoute(env, 'med-x', { auth })).payload.error, /not found/,
    'there is nothing to describe, so there is nothing to report on');

  // The local-only backend is refused by the environment as well as by absence.
  const nonLocal = harness({ environment: 'production', backend: LOCAL_SAMPLE_MEDIA_KEY });
  const nonLocalAuth = await session(nonLocal.env);
  const refused = await importThrough(nonLocal.env, nonLocalAuth, [item('late')]);
  assert.equal(refused.status, 503);
  assert.match(refused.payload.error, /production-capable backend/);
  assert.match(refused.payload.error, /local-sample is local-only/);
  assert.equal(nonLocal.db.prepare('SELECT COUNT(*) AS n FROM media_assets').get().n, 0);

  // Reads still work outside local development: the library describes what is filed, it does not serve it.
  assert.equal((await media(nonLocal.env, '/assets', { auth: nonLocalAuth })).status, 200);
  assert.equal((await media(nonLocal.env, '/status', { auth: nonLocalAuth })).payload.servesBytes, false);
  assert.equal((await media(nonLocal.env, '/status', { auth: nonLocalAuth })).payload.writable, false);

  // Inertness is also a configuration fact. The Owner selected r2 for Production on 2026-12-28, so that one config names
  // a backend and a bucket; the local and preview configs still name neither, and no operational switch was invented
  // for the library, so the gate stays exactly where the Owner left it.
  const production = await readFile(new URL('../worker/wrangler.production.toml', import.meta.url), 'utf8');
  assert.match(production, /^MEDIA_BACKEND = "r2"$/m, 'production selects the backend the Owner chose, by exact name');
  assert.match(production, /bucket_name = "zarbang-media-prod"/, 'and binds the one bucket that holds masters');
  assert.match(production, /binding = "MEDIA_BUCKET"/, 'under the binding name worker/src/media/r2.js reads');
  for (const name of ['wrangler.toml', 'wrangler.preview.toml']) {
    const config = await readFile(new URL('../worker/' + name, import.meta.url), 'utf8');
    assert.equal(config.includes('MEDIA_BACKEND'), false, name + ' must not select a media backend');
    assert.equal(config.includes('r2_buckets'), false, name + ' must not bind a bucket');
  }
  const gatesBefore = settingKeys(db).filter((key) => key.startsWith('ops_') || key === 'site_mode');
  assert.deepEqual(gatesBefore, ['ops_auction_participation', 'ops_customer_accounts', 'ops_customer_registration',
    'ops_entry_intake', 'ops_online_payment', 'ops_order_fulfillment', 'ops_purchase_settlement'],
  'the seeded switches are the shipped ones, all closed');
  await importThrough(env, auth, [item('after')]);
  assert.deepEqual(settingKeys(db).filter((key) => key.startsWith('ops_') || key === 'site_mode'), gatesBefore,
    'the media surface adds no operational switch and moves no existing one');
});

// --- filing ------------------------------------------------------------------------------------------------------------

test('import validates every claim about a file and derives the key itself', async () => {
  const { db, env } = harness({ backend: LOCAL_SAMPLE_MEDIA_KEY });
  const auth = await session(env);
  const refused = async (items, pattern, label) => {
    const response = await importThrough(env, auth, items);
    assert.match(String(response.payload.error), pattern, label + ' must be refused');
    return response.status;
  };

  assert.equal(await refused([item('a', { digest: 'nope' })], /SHA-256/, 'a non-digest'), 400);
  assert.equal(await refused([item('a', { digest: digest('a').slice(0, 63) })], /SHA-256/, 'a short digest'), 400);
  assert.equal(await refused([item('a', { format: 'gif' })], /not accepted/, 'a gif'), 400);
  assert.equal(await refused([item('a', { format: 'svg+xml' })], /not accepted/, 'a format string from a Content-Type header'), 400);
  assert.equal(await refused([item('a', { byteLength: 0 })], /out of range/, 'an empty file'), 400);
  assert.equal(await refused([item('a', { byteLength: MEDIA_MAX_BYTES + 1 })], /out of range/, 'a file over the size cap'), 400);
  assert.equal(await refused([item('a', { width: MEDIA_MAX_EDGE + 1 })], /out of range/, 'an edge over the cap'), 400);
  assert.equal(await refused([item('a', { width: 8000, height: 6000 })], /Pixel count/, 'a pixel count over the cap'), 400);
  assert.equal(await refused([item('a', { label: '' })], /label is required/, 'an empty label'), 400);
  assert.equal(await refused([item('a', { label: '؜'.repeat(3) })], /label is required/, 'a label of invisible characters only'), 400);
  assert.equal(await refused([item('a', { label: 'ل'.repeat(MEDIA_LABEL_MAX + 1) })], /too long/, 'a label over the cap'), 400);
  assert.equal(await refused([item('a', { altEn: 'x'.repeat(MEDIA_ALT_MAX + 1) })], /too long/, 'alt text over the cap'), 400);
  assert.equal(await refused([item('a', { objectKey: 'media/private.png' })], /unsupported fields/, 'a caller-supplied key'), 400);
  assert.equal(await refused([item('a', { base64: 'AA==' })], /unsupported fields/, 'an inline payload'), 400);
  assert.equal(await refused([item('a', { filename: '../../etc/passwd' })], /unsupported fields/, 'a filename'), 400);
  assert.equal(await refused([{ label: 'a', format: 'png', byteLength: 1, width: 1, height: 1 }], /Digest/, 'a missing digest'), 400);
  assert.equal((await media(env, '/assets', { method: 'POST', auth, body: { items: [item('a')], confirm: false } })).payload.error
    .match(/confirmed/)[0], 'confirmed', 'an unconfirmed import is refused');
  assert.equal(await refused([], /At least one/), 400);
  assert.equal(await refused(Array.from({ length: MEDIA_IMPORT_MAX + 1 }, (_, n) => item('bulk-' + n)), /Too many/), 400);
  assert.equal(await refused([item('twin'), item('twin')], /appears twice/), 409,
    'the same file cannot be filed twice under two labels in one request');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_assets').get().n, 0, 'and none of the above left a row');
  assert.deepEqual(auditTuples(db), []);

  const ok = await importThrough(env, auth, [
    item('first'),
    item('second', { format: 'jpeg', width: 900, height: 1200, altFa: 'مدار' })
  ]);
  assert.equal(ok.status, 201);
  assert.equal(ok.payload.created.length, 2);
  assert.deepEqual(ok.payload.existing, [], 'nothing was filed before, so nothing is reported as already present');
  assert.equal(ok.payload.imported, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_assets').get().n, 2, 'two described files, two rows');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'media.import'").get().n, 2,
    'one audit line per image actually filed');
  assert.deepEqual(auditTuples(db).map((line) => line.split('/')[2]).sort(),
    ok.payload.created.map((asset) => asset.id).sort(), 'the audit carries opaque ids only');
  assert.equal(auditTuples(db).every((line) => line.startsWith('media.import/media/')), true);

  const jpg = ok.payload.created.find((asset) => asset.format === 'jpeg');
  assert.equal(jpg.objectKey, 'media/' + jpg.digest + '.jpg', 'the key is read off the digest and the format');
  assert.equal(ok.payload.created.every((asset) => asset.revision === 1), true);
  assert.equal(ok.payload.created.every((asset) => asset.addedAt === asset.updatedAt), true);
  assert.equal(Object.keys(jpg).sort().join(','),
    'addedAt,altEn,altFa,byteLength,digest,format,galleryCount,height,id,label,objectKey,revision,slots,updatedAt,uses,width',
    'the shape the panel receives is an opaque id, file facts and usage, with no byte and no address');

  // Re-filing what is already filed is a no-op with an honest answer, not an error and not a second row.
  const replay = await importThrough(env, auth, [item('first', { label: 'renamed by a retry' })]);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.payload.created, []);
  assert.equal(replay.payload.existing.length, 1);
  assert.equal(replay.payload.existing[0].label, 'first', 'a replay never rewrites the label it arrived with');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'media.import'").get().n, 2);
});

// --- reading and searching ---------------------------------------------------------------------------------------------

test('the list narrows by text, format and usage without letting a wildcard escape', async () => {
  const { db, env } = harness({ backend: LOCAL_SAMPLE_MEDIA_KEY });
  const auth = await session(env);
  addProduct(db, 'p1', 'Glasses');
  const filed = await importThrough(env, auth, [
    item('fold-01', { label: 'fold_01', altEn: 'a folded card' }),
    item('percent', { label: '100% cotton', format: 'webp' }),
    item('orbit', { label: 'Orbit poster', format: 'avif' }),
    item('farah', { label: 'نقاشی', altFa: 'مدار', format: 'jpeg' })
  ]);
  const byLabel = new Map(filed.payload.created.map((asset) => [asset.label, asset.id]));
  await media(env, '/products/p1', { method: 'PUT', auth, body: { main: byLabel.get('Orbit poster') } });

  const list = async (query) => {
    const response = await media(env, '/assets?' + query, { auth });
    assert.equal(response.status, 200, query || 'empty query');
    return response.payload.assets;
  };
  const labels = (rows) => rows.map((asset) => asset.label);

  assert.deepEqual(labels(await list('')).sort(), ['100% cotton', 'Orbit poster', 'fold_01', 'نقاشی'],
    'every filed image appears');
  assert.deepEqual(labels(await list('q=fold_01')), ['fold_01']);
  assert.deepEqual(labels(await list('q=foldx01')), [],
    'an underscore in a stored label is matched literally, not as a single-character wildcard');
  assert.deepEqual(labels(await list('q=100%25')), ['100% cotton'], 'a percent sign searches as itself');
  assert.deepEqual(labels(await list('q=back%5Cslash')), [], 'a stray backslash finds nothing rather than erroring');
  assert.deepEqual(labels(await list('q=' + encodeURIComponent('گلدان'))), [], 'alt text that does not exist finds nothing');
  assert.deepEqual(labels(await list('q=مدار')), ['نقاشی'], 'alt text is searchable in its own language');
  assert.deepEqual(labels(await list('q=a+folded+card')), ['fold_01'], 'English alt text is searchable');
  assert.deepEqual(labels(await list('q=' + digest('orbit').slice(0, 12))), ['Orbit poster'], 'a digest prefix finds the file');
  assert.deepEqual(labels(await list('format=jpeg')), ['نقاشی']);
  assert.deepEqual(labels(await list('usage=attached')), ['Orbit poster']);
  assert.deepEqual(labels(await list('usage=unused')).sort(), ['100% cotton', 'fold_01', 'نقاشی']);
  assert.deepEqual(labels(await list('slot=main')), ['Orbit poster']);
  assert.deepEqual(labels(await list('slot=cover')), []);
  assert.deepEqual(labels(await list('slot=gallery')), []);
  assert.deepEqual(labels(await list('limit=1')).length, 1, 'the limit is honoured');
  const rows = await list('');
  assert.equal(rows.every((asset) => asset.objectKey === 'media/' + asset.digest + '.' + MEDIA_EXTENSIONS[asset.format]), true,
    'every row reports the key its own digest implies');
  assert.equal(rows.find((asset) => asset.label === 'Orbit poster').uses, 1);
  assert.deepEqual(rows.find((asset) => asset.label === 'Orbit poster').slots, ['main']);
  assert.deepEqual(rows.find((asset) => asset.label === 'fold_01').slots, []);

  for (const query of ['format=gif', 'usage=lost', 'slot=banner', 'sort=random']) {
    const response = await media(env, '/assets?' + query, { auth });
    assert.equal(response.status, 400, query + ' is a value this surface refuses rather than ignores');
  }
});

test('the sorts order the library the way the panel says they do', async () => {
  const { env } = harness({ backend: LOCAL_SAMPLE_MEDIA_KEY });
  const auth = await session(env);
  // Each file is filed at its own moment, because the ordering the panel advertises is a statement about time.
  const seeds = [
    ['older', 1700000000000, 4096],
    ['Small file', 1750000000000, 500],
    ['newer', 1800000000000, 4096],
    ['BIG FILE', 1850000000000, 9000000]
  ];
  for (const [label, at, bytes] of seeds) {
    await importAssets(env, { items: [item(label, { label, byteLength: bytes })], confirm: true }, { now: at });
  }
  const order = async (query) => (await media(env, '/assets?' + query, { auth })).payload.assets.map((asset) => asset.label);

  assert.deepEqual(await order('sort=recent'), ['BIG FILE', 'newer', 'Small file', 'older'], 'newest first');
  assert.deepEqual(await order('sort=oldest'), (await order('sort=recent')).slice().reverse(), 'oldest is the mirror of recent');
  assert.deepEqual(await order('sort=largest'), ['BIG FILE', 'newer', 'older', 'Small file'],
    'described bytes decide, and a tie falls back to the filing order rather than to id noise');
  assert.deepEqual(await order('sort=label'), ['BIG FILE', 'newer', 'older', 'Small file'],
    'the label sort ignores case, so an all-caps label does not sort apart from its neighbours');

  assert.deepEqual(await order('limit=2&sort=oldest'), ['older', 'Small file'], 'the limit applies after the sort');
  assert.equal((await media(env, '/assets?limit=99999', { auth })).payload.assets.length, 4,
    'an oversized limit is clamped, not obeyed');
  assert.equal((await media(env, '/assets?limit=0', { auth })).payload.assets.length, 4, 'a zero limit falls back to the default');
});

test('the status card counts what the library holds and says plainly that it serves nothing', async () => {
  const { db, env } = harness({ backend: LOCAL_SAMPLE_MEDIA_KEY });
  const auth = await session(env);
  addProduct(db, 'p1', 'Glasses');
  const filed = await importThrough(env, auth, [item('used'), item('idle')]);
  const used = filed.payload.created.find((asset) => asset.label === 'used').id;
  await media(env, '/products/p1', { method: 'PUT', auth, body: { main: used } });

  const status = (await media(env, '/status', { auth })).payload;
  assert.equal(status.installed, true);
  assert.equal(status.backend, LOCAL_SAMPLE_MEDIA_KEY);
  assert.equal(status.backendProduction, false);
  assert.equal(status.writable, true, 'writes are allowed here: local development with a selected backend');
  assert.equal(status.servesBytes, false, 'and the bytes are still not served');
  assert.match(status.reason, /stores descriptions only/);
  assert.equal(status.maxBytes, MEDIA_MAX_BYTES,
    'the ceiling the upload route enforces is published, so the panel never keeps its own copy of it');
  assert.equal(status.counts.assets, 2);
  assert.equal(status.counts.attached, 1);
  assert.equal(status.counts.detached, 1);
  assert.equal(status.counts.links, 1);
  assert.equal(status.counts.bytes, 8192, 'the byte total sums the described files; it never measures storage');

  const detail = (await assetRoute(env, used, { auth })).payload;
  assert.equal(detail.uses.length, 1);
  assert.equal(detail.uses[0].productTitle, 'Glasses');
  assert.equal(detail.uses[0].productSlug, 'p1');
  assert.equal(detail.uses[0].slot, 'main');
  assert.equal(detail.delivery.available, false);
  assert.match(detail.delivery.reason, /media\/[0-9a-f]{64}\.png/);
  assert.equal(detail.asset.altEn, null, 'absent alt text stays null so the panel can call it out, not treat the image as decorative');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_assets').get().n, 2);
});

// --- metadata edits ----------------------------------------------------------------------------------------------------

test('a metadata edit bumps the revision once and a stale window loses', async () => {
  const { db, env } = harness({ backend: LOCAL_SAMPLE_MEDIA_KEY });
  const auth = await session(env);
  const id = (await importThrough(env, auth, [item('vase')])).payload.created[0].id;
  const save = (body) => assetRoute(env, id, { method: 'PUT', auth, body });

  assert.match((await save({ revision: 1, digest: digest('other') })).payload.error, /unsupported fields/,
    'an edit cannot re-point an asset at other bytes');
  assert.match((await save({ revision: 1, format: 'webp' })).payload.error, /unsupported fields/);
  assert.match((await save({ revision: 1, width: 10 })).payload.error, /unsupported fields/);
  assert.match((await save({ revision: 1 })).payload.error, /carries nothing to save/);
  assert.match((await save({ label: 'no revision' })).payload.error, /Revision/, 'the optimistic lock is not optional');
  assert.match((await save({ revision: 0, label: 'a' })).payload.error, /out of range/);
  assert.match((await save({ revision: 1, label: 'x'.repeat(MEDIA_LABEL_MAX + 1) })).payload.error, /too long/);
  assert.equal(db.prepare('SELECT label, revision FROM media_assets').get().label, 'vase', 'a refused edit changed nothing');

  const first = await save({ revision: 1, label: '  vase \u200e\u2066 no.1  ', altEn: 'A vase, front view', altFa: 'گلدان' });
  assert.equal(first.status, 200);
  assert.equal(first.payload.asset.label, 'vase no.1', 'bidi isolates are stripped and the text is trimmed');
  assert.equal(first.payload.asset.altFa, 'گلدان');
  assert.equal(first.payload.previousRevision, 1);
  assert.equal(first.payload.asset.revision, 2);
  assert.equal(db.prepare('SELECT revision FROM media_assets WHERE id = ?').get(id).revision, 2);

  const stale = await save({ revision: 1, label: 'decided elsewhere' });
  assert.equal(stale.status, 409);
  assert.match(stale.payload.error, /Another window changed this image first/);
  assert.equal(db.prepare('SELECT label FROM media_assets WHERE id = ?').get(id).label, 'vase no.1');

  const cleared = await save({ revision: 2, altEn: '' });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.payload.asset.altEn, null, 'clearing alt text stores NULL, not an empty string');
  assert.equal(db.prepare('SELECT alt_en AS v FROM media_assets WHERE id = ?').get(id).v, null);
  assert.equal(db.prepare('SELECT alt_fa AS v FROM media_assets WHERE id = ?').get(id).v, 'گلدان',
    'an omitted field keeps its value; only a named one changes');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'media.update'").get().n, 2);

  // The store refuses to move a row backwards in time even when the caller clock does.
  const stored = db.prepare('SELECT updated_at FROM media_assets WHERE id = ?').get(id);
  const edited = await updateAssetMetadata(env, id, { revision: 3, label: 'still later' }, { now: 1000 });
  assert.equal(edited.asset.updatedAt, Number(stored.updated_at), 'a stale clock cannot back-stamp an edit');
  assert.equal(edited.asset.revision, 4);
});

// --- attachments and dependency-aware deletion -------------------------------------------------------------------------

test('an artwork names one main, one cover and an ordered gallery, and the set is replaced whole', async () => {
  const { db, env } = harness({ backend: LOCAL_SAMPLE_MEDIA_KEY });
  const auth = await session(env);
  addProduct(db, 'p1', 'Glasses');
  addProduct(db, 'p2', 'Watch');
  addProduct(db, 'p4', 'Third');
  const filed = await importThrough(env, auth, [item('a'), item('b'), item('c'), item('d'), item('e')]);
  const ids = filed.payload.created.map((asset) => asset.id);
  const link = (productId, body) => media(env, '/products/' + productId, { method: 'PUT', auth, body });
  const read = async (productId) => (await media(env, '/products/' + productId, { auth })).payload.media;

  assert.match((await link('p1', { banner: ids[0] })).payload.error, /unsupported fields/);
  assert.match((await link('p1', {})).payload.error, /names nothing to change/);
  assert.match((await link('p1', { main: 'no such id!' })).payload.error, /invalid id/, 'an id is not a free-form string');
  assert.match((await link('p1', { main: ids[0], gallery: [ids[1], ids[1]] })).payload.error, /repeats the same image/);
  assert.equal((await link('p9', { main: ids[0] })).status, 404, 'an unknown artwork is not found');
  const ghost = await link('p1', { main: 'med-absent' });
  assert.equal(ghost.status, 404, 'an id shaped like an asset but absent from the library is not found either');
  assert.match(ghost.payload.error, /not in the library: med-absent/);
  assert.deepEqual(await read('p1'), { main: null, cover: null, gallery: [] }, 'and the refused write left nothing attached');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_product_links').get().n, 0);

  const first = await link('p1', { main: ids[0], cover: ids[1], gallery: [ids[2], ids[3]] });
  assert.equal(first.status, 200);
  assert.equal(first.payload.media.main.assetId, ids[0]);
  assert.deepEqual(first.payload.media.gallery.map((row) => row.position), [0, 1], 'the gallery is numbered densely from zero');
  assert.equal(first.payload.media.cover.label, 'b');
  assert.equal(first.payload.media.main.productSlug, 'p1');
  assert.deepEqual((await read('p1')).main.assetId, ids[0]);

  const reordered = await link('p1', { gallery: [ids[3], ids[2]] });
  assert.deepEqual(reordered.payload.media.gallery.map((row) => [row.label, row.position]),
    [['d', 0], ['c', 1]], 'a reorder replaces the set instead of appending to it');
  assert.equal(reordered.payload.media.main.assetId, ids[0], 'slots the request does not mention keep their rows');
  assert.equal(reordered.payload.media.cover.assetId, ids[1]);
  const beforeIds = first.payload.media.gallery.map((row) => row.id);
  const afterIds = reordered.payload.media.gallery.map((row) => row.id);
  assert.equal(beforeIds.filter((id) => afterIds.includes(id)).length, 0,
    'the gallery rows are new, because a join row is replaced rather than rewritten');
  assert.equal(beforeIds.length + afterIds.length === 4 && new Set(afterIds).size === 2, true);

  assert.deepEqual((await link('p1', { main: null })).payload.media.main, null, 'a null clears a slot');
  assert.equal((await read('p1')).cover.assetId, ids[1], 'and only that slot');

  assert.equal((await link('p2', { gallery: ids.slice(0, 3) })).payload.media.gallery.length, 3);
  const tooMany = await link('p2', { gallery: Array.from({ length: MEDIA_GALLERY_MAX + 1 }, () => ids[4]) });
  assert.equal(tooMany.status, 400, 'the gallery is capped before the database is asked');

  // The same file may serve two artworks; each connection is its own row.
  await link('p2', { main: ids[4] });
  await link('p4', { main: ids[0] });
  const shared = (await assetRoute(env, ids[0], { auth })).payload;
  assert.deepEqual(shared.uses.map((use) => use.productId).sort(), ['p2', 'p4'],
    'ids[0] left p1 when its main slot was cleared, so only the artworks that still name it appear');
  const alsoShared = (await assetRoute(env, ids[4], { auth })).payload;
  assert.deepEqual(alsoShared.uses.map((use) => [use.productId, use.slot]), [['p2', 'main']]);
  assert.equal(shared.asset.uses, shared.uses.length, 'the count the list shows is the list the detail shows');

  const links = (await media(env, '/links', { auth })).payload.links;
  assert.equal(links.length, db.prepare('SELECT COUNT(*) AS n FROM media_product_links').get().n);
  assert.ok(links.every((row) => row.productTitle && row.label && row.objectKey.startsWith('media/')));

  // One artwork, one main image: a caller that bypasses this module is stopped by the database. SQLite names a broken
  // index by its columns rather than by its label, so the proof is the refusal plus the control underneath it: the
  // same asset on the same artwork is perfectly legal in a slot that carries no single-row rule.
  const insertLink = (id, assetId, slot) => db.exec('INSERT INTO media_product_links(id, asset_id, product_id, slot, position, created_at)'
    + " VALUES ('" + id + "', '" + assetId + "', 'p4', '" + slot + "', 0, 1700000000000)");
  const linkRows = () => db.prepare('SELECT COUNT(*) AS n FROM media_product_links').get().n;
  const beforeRaw = linkRows();
  assert.throws(() => insertLink('raw-second-main', ids[3], 'main'), /UNIQUE constraint failed: media_product_links\.product_id/);
  assert.throws(() => insertLink('raw-same-asset', ids[0], 'main'), /UNIQUE constraint failed/);
  assert.equal(linkRows(), beforeRaw, 'both refusals wrote nothing');
  insertLink('raw-gallery', ids[3], 'gallery');
  assert.equal(linkRows(), beforeRaw + 1, 'and the pair is legal where no single-row rule applies');
  db.exec("DELETE FROM media_product_links WHERE id = 'raw-gallery'");
  assert.equal((await read('p4')).main.assetId, ids[0]);
});

test('delete is refused while an artwork uses the image and names the artworks that block it', async () => {
  const { db, env } = harness({ backend: LOCAL_SAMPLE_MEDIA_KEY });
  const auth = await session(env);
  addProduct(db, 'p1', 'Glasses');
  addProduct(db, 'p2', 'Watch');
  addProduct(db, 'p3', 'Vase');
  const filed = await importThrough(env, auth, [item('shared'), item('solo')]);
  const shared = filed.payload.created.find((asset) => asset.label === 'shared').id;
  const solo = filed.payload.created.find((asset) => asset.label === 'solo').id;
  await media(env, '/products/p1', { method: 'PUT', auth, body: { main: shared } });
  await media(env, '/products/p2', { method: 'PUT', auth, body: { cover: shared } });
  await media(env, '/products/p3', { method: 'PUT', auth, body: { gallery: [shared, solo] } });

  const blocked = await assetRoute(env, shared, { method: 'DELETE', auth });
  assert.equal(blocked.status, 409);
  assert.match(blocked.payload.error, /still attached to an artwork/);
  assert.equal(blocked.payload.dependencies.length, 3);
  assert.deepEqual(blocked.payload.dependencies.map((row) => [row.productId, row.slot]).sort(),
    [['p1', 'main'], ['p2', 'cover'], ['p3', 'gallery']], 'the refusal is a work list, not a dead end');
  assert.equal(blocked.payload.dependencies.every((row) => Boolean(row.productTitle && row.objectKey)), true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_assets WHERE id = ?').get(shared).n, 1);
  assert.equal((await assetRoute(env, shared, { auth })).payload.asset.uses, 3);

  const detached = await media(env, '/assets/' + shared + '/detach', { method: 'POST', auth });
  assert.equal(detached.status, 200);
  assert.equal(detached.payload.detached, 3);
  assert.deepEqual(detached.payload.products.sort(), ['p1', 'p2', 'p3']);
  assert.equal((await media(env, '/products/p1', { auth })).payload.media.main, null);
  assert.equal((await media(env, '/products/p2', { auth })).payload.media.cover, null);
  assert.deepEqual((await media(env, '/products/p3', { auth })).payload.media.gallery.map((row) => [row.label, row.position]),
    [['solo', 0]], 'detaching renumbers the gallery instead of leaving a hole at position 0');
  assert.deepEqual(auditTuples(db).filter((line) => line.startsWith('media.detach/')).map((line) => line.split('/')[2]),
    [shared, shared, shared], 'each artwork that lost a connection is audited once');
  assert.equal((await media(env, '/assets/' + solo + '/detach', { method: 'POST', auth })).payload.detached, 1);
  assert.equal((await media(env, '/products/p3', { auth })).payload.media.gallery.length, 0);
  assert.equal((await media(env, '/assets/' + solo + '/detach', { method: 'POST', auth })).payload.detached, 0,
    'detaching an unused image is an honest zero, not an error');
  assert.equal((await media(env, '/assets/med-absent/detach', { method: 'POST', auth })).status, 404);

  const gone = await assetRoute(env, shared, { method: 'DELETE', auth });
  assert.equal(gone.status, 200);
  assert.deepEqual(gone.payload, { id: shared, removed: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_assets WHERE id = ?').get(shared).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_product_links WHERE asset_id = ?').get(shared).n, 0);
  assert.equal((await assetRoute(env, shared, { method: 'DELETE', auth })).status, 404);
  assert.ok(auditTuples(db).includes('media.delete/media/' + shared));

  // Deleting an artwork never takes the description of a file with it: only the connection goes.
  await media(env, '/products/p3', { method: 'PUT', auth, body: { main: solo } });
  db.exec("DELETE FROM products WHERE id = 'p3'");
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_product_links WHERE product_id = ?').get('p3').n, 0,
    'the link cascades with the artwork');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_assets WHERE id = ?').get(solo).n, 1,
    'the asset row survives, because the file it describes still exists somewhere');
  assert.equal((await assetRoute(env, solo, { method: 'DELETE', auth })).payload.removed, true,
    'and once nothing uses it, it can be dropped');
});

// --- the byte question, answered by sniffing a header --------------------------------------------------------------------

test('a file is accepted by what its header says, not by what it is called', () => {
  const ascii = (text) => Uint8Array.from(text, (character) => character.charCodeAt(0));
  const be32 = (value) => [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
  const be16 = (value) => [(value >>> 8) & 255, value & 255];
  const le32 = (value) => [value & 255, (value >>> 8) & 255, (value >>> 16) & 255, (value >>> 24) & 255];
  const le16 = (value) => [value & 255, (value >>> 8) & 255];
  const build = (parts, total) => {
    const out = new Uint8Array(Math.max(total, 64));
    let offset = 0;
    for (const part of parts) { out.set(part instanceof Uint8Array ? part : Uint8Array.from(part), offset); offset += part.length; }
    return out;
  };

  const png = (width, height) => build([[0x89], ascii('PNG'), [0x0d, 0x0a, 0x1a, 0x0a],
    be32(13), ascii('IHDR'), be32(width), be32(height), [8, 6, 0, 0, 0]], 64);
  const jpeg = (width, height) => build([[0xff, 0xd8, 0xff, 0xe0], be16(15), ascii('JFIF'), [1, 1, 0],
    be16(1), be16(1), [0, 0], [0xff, 0xc0], be16(17), [8], be16(height), be16(width), [3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]], 64);
  const webp = (kind, chunk) => build([ascii('RIFF'), le32(20 + chunk.length), ascii('WEBP'), ascii(kind), chunk], 64);
  // A VP8X chunk is 'VP8X', its declared size, then flags and the 24-bit canvas dimensions minus one.
  const vp8x = (width, height) => webp('VP8X', [10, 0, 0, 0, 0, 0, 0, 0,
    (width - 1) & 255, ((width - 1) >> 8) & 255, ((width - 1) >> 16) & 255,
    (height - 1) & 255, ((height - 1) >> 8) & 255, ((height - 1) >> 16) & 255]);
  // VP8L (lossless) is a size, a 0x2d signature byte, then fourteen bits each of width-minus-one and height-minus-one.
  const vp8l = (width, height) => {
    const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
    return webp('VP8L', [9, 0, 0, 0, 0x2d].concat(le32(packed)));
  };
  const avif = (width, height) => build([be32(24), ascii('ftyp'), ascii('avif'), be32(0), ascii('mif1'),
    be32(20), ascii('ispe'), [0, 0, 0, 0], be32(width), be32(height)], 64);
  // VP8 (lossy) is little-endian: a three-byte frame tag, the 0x9d 0x01 0x2a sync code, then fourteen usable bits
  // each of width and height. A header built big-endian would be the bug, not the test.
  const vp8 = (width, height) => webp('VP8 ', le32(10).concat([0, 0, 0], [0x9d, 0x01, 0x2a],
    le16(width & 0x3fff), le16(height & 0x3fff)));

  assert.deepEqual(sniffImageHeader(png(1200, 1600)), { format: 'png', width: 1200, height: 1600 });
  assert.deepEqual(sniffImageHeader(jpeg(900, 1200)), { format: 'jpeg', width: 900, height: 1200 },
    'the size comes from the start-of-frame marker, past the APP0 segment');
  assert.deepEqual(sniffImageHeader(vp8x(640, 480)), { format: 'webp', width: 640, height: 480 });
  assert.deepEqual(sniffImageHeader(vp8l(321, 129)), { format: 'webp', width: 321, height: 129 });
  assert.deepEqual(sniffImageHeader(vp8(1024, 768)), { format: 'webp', width: 1024, height: 768 },
    'the lossy chunk is read too, because that is what most converters emit');
  assert.deepEqual(sniffImageHeader(avif(2048, 1536)), { format: 'avif', width: 2048, height: 1536 });

  const flip = (bytes, index, value) => { const out = Uint8Array.from(bytes); out[index] = value; return out; };
  const rejected = {
    'a script wearing a picture extension': ascii('<?php system($_GET["c"]); ?> and then some more bytes'),
    'svg, which can carry live markup': ascii('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><script/></svg>'),
    'a gif, which is not on the allowlist': ascii('GIF89aabcdefghijklmnopqrstuvwx'),
    'a zip container': build([[0x50, 0x4b, 0x03, 0x04], ascii('aaaaaaaaaaaaaaaa')], 64),
    'a png with the wrong chunk length': flip(png(1200, 1600), 8, 12),
    'a png with no IHDR': flip(png(1200, 1600), 12, 0x5a),
    'a png claiming 9000 pixels wide': png(9000, 600),
    'a png over the pixel ceiling': png(8000, 6000),
    'a png claiming zero height': png(1200, 0),
    'a truncated jpeg': jpeg(900, 1200).subarray(0, 20),
    'a riff envelope that is not webp': build([ascii('RIFF'), le32(40), ascii('AVI '), ascii('LIST')], 64),
    'a webp envelope with an unknown chunk': build([ascii('RIFF'), le32(40), ascii('WEBP'), ascii('FRAG')], 64),
    'an avif with no ispe box': build([be32(24), ascii('ftyp'), ascii('avif'), be32(0), ascii('mif1')], 64),
    'an iso file that is not avif': build([be32(24), ascii('ftyp'), ascii('qt  '), be32(0)], 64),
    'fewer bytes than any header': ascii('png'),
    'nothing at all': new Uint8Array(0)
  };
  for (const [label, bytes] of Object.entries(rejected)) {
    const input = bytes.length < 64 ? build([bytes], 64) : bytes;
    assert.equal(sniffImageHeader(input), null, label + ' must not be filed as a picture');
  }
  assert.equal(sniffImageHeader(null), null);
  assert.equal(sniffImageHeader(new ArrayBuffer(64)), null, 'an untyped buffer is not bytes anyone has read');
  assert.equal(sniffImageHeader([1, 2, 3]), null);
});

// --- local sample data through the real code path ------------------------------------------------------------------------

test('a real file on disk reaches the library only as a digest, a size and two dimensions', async () => {
  const { db, env } = harness({ backend: LOCAL_SAMPLE_MEDIA_KEY });
  const auth = await session(env);
  addProduct(db, 'p1', 'Glasses');

  // The same construction scripts/media-sample-import.mjs uses on real files: sniff the header, hash the bytes, and
  // send only what the sniff returned. Nothing here invents an address a browser could be handed.
  const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13,
    0x49, 0x48, 0x44, 0x52, 0, 0, 4, 96, 0, 0, 5, 34, 8, 6, 0, 0, 0]);
  const facts = sniffImageHeader(bytes);
  assert.deepEqual(facts, { format: 'png', width: 1120, height: 1314 }, 'the header decides both dimensions');
  const sha = createHash('sha256').update(bytes).digest('hex');
  const filed = await importThrough(env, auth, [{
    label: 'sample plate', format: facts.format, byteLength: bytes.byteLength,
    width: facts.width, height: facts.height, digest: sha
  }]);
  assert.equal(filed.status, 201);
  const asset = filed.payload.created[0];
  assert.equal(asset.digest, sha);
  assert.equal(asset.objectKey, 'media/' + sha + '.png');
  assert.equal(asset.byteLength, bytes.byteLength);
  assert.equal(asset.width, 1120);

  await media(env, '/products/p1', { method: 'PUT', auth, body: { main: asset.id } });
  const row = db.prepare('SELECT a.object_key, a.sha256, l.slot FROM media_assets a'
    + " JOIN media_product_links l ON l.asset_id = a.id WHERE a.id = ?").get(asset.id);
  assert.equal(row.slot, 'main');
  assert.equal(row.object_key.includes('..'), false, 'a derived key can never carry a traversal');
  assert.equal(row.object_key.includes('\\'), false, 'and never a Windows separator either');
  const payload = JSON.stringify((await media(env, '/products/p1', { auth })).payload);
  assert.ok(payload.includes(row.object_key), 'the panel is shown the key as a label, its only use until a backend serves bytes');
  assert.equal(payload.includes('<'), false, 'the payload carries no markup for the panel to parse');

  const status = await mediaStatus(env);
  assert.equal(status.counts.bytes, bytes.byteLength);
  assert.equal(status.servesBytes, false);
  assert.equal(status.installed, true);
});

// --- the shipped panel -------------------------------------------------------------------------------------------------

test('the media panel is a tab, a section, and one narrow way to move a byte', () => {
  const nav = /<button class="nav-item"[^>]*id="nav-media"[^>]*><span aria-hidden="true">[^<]*<\/span> کتابخانهٔ تصویرها<\/button>/.exec(adminHtml);
  assert.ok(nav, 'the sidebar carries a media tab labelled in Persian');
  const tag = nav[0];
  for (const needle of ['role="tab"', 'aria-controls="panel-media"', 'aria-selected="false"', 'data-tab="media"']) {
    assert.ok(tag.includes(needle), 'the media tab needs ' + needle);
  }
  assert.match(adminHtml, /<section class="page-panel" id="panel-media" role="tabpanel" aria-labelledby="nav-media" hidden>/);
  assert.equal((adminHtml.match(/id="panel-media"/g) || []).length, 1);
  assert.equal((adminHtml.match(/id="nav-media"/g) || []).length, 1);

  const panel = /<section class="page-panel" id="panel-media"[\s\S]*?\n        <\/section>/.exec(adminHtml);
  assert.ok(panel, 'the media panel closes before the next section');
  const body = panel[0];
  assert.equal(/ on[a-z]+="/.test(body), false, 'the panel ships no inline event handler');
  assert.equal(/ style="/.test(body), false, 'the panel ships no inline style');
  assert.equal(/<script|<style/.test(body), false, 'and no script or style element, so the strict CSP needs no exception');
  assert.equal(/<form[^>]*method=/.test(body), false, 'no media form is a plain document post');
  // The panel draws exactly one picture, declared rather than constructed, and it starts hidden: an <img> with a src in
  // the markup would ask the Worker for the bytes of a file the Owner has not opened, on every panel paint.
  const image = /<img[^>]*id="media-preview-image"[^>]*>/.exec(body);
  assert.ok(image, 'the detail card has one preview element');
  assert.equal((body.match(/<img/g) || []).length, 1, 'and only the preview draws a picture');
  assert.ok(image[0].includes('alt=""'), 'the shipped alt is empty because the panel fills it with the real label');
  assert.ok(image[0].includes('hidden'), 'nothing is requested until a file is selected');
  assert.equal(/src=/.test(image[0]), false, 'the preview address is set by the script from the row it painted, never declared');
  for (const needle of ['کتابخانهٔ تصویرها', 'media-search', 'media-format', 'media-usage', 'media-sort', 'media-rows',
    'media-summary', 'media-refresh', 'media-status', 'media-backend-note', 'media-detail-card', 'media-facts',
    'media-preview-ratio', 'media-preview-note', 'media-deps', 'media-deps-note', 'media-detach', 'media-delete',
    'media-meta-form', 'media-label', 'media-alt-en', 'media-alt-fa', 'media-save-meta', 'media-attach-card',
    'media-attach-product', 'media-attach-main', 'media-attach-cover', 'media-gallery-list', 'media-gallery-add',
    'media-attach-save', 'media-table-wrap', 'media-empty', 'media-preview-image', 'media-upload-card',
    'media-upload-form', 'media-upload-file', 'media-upload-label', 'media-upload-alt-en', 'media-upload-alt-fa',
    'media-upload-save', 'media-upload-status', 'media-upload-note']) {
    assert.ok(body.includes('id="' + needle + '"') || body.includes(needle), 'the panel needs ' + needle);
  }

  assert.match(adminJs, /media: \[[^\]]*\]/, 'the section is registered in ADMIN_SECTIONS');
  const sections = /var ADMIN_SECTIONS = \{[\s\S]*?\};/.exec(adminJs)[0];
  assert.match(sections, /products:[\s\S]*?media:/, 'the media entry sits with the artwork group');
  assert.match(adminJs, /if \(selectedName === 'media'\) loadAdminMedia\(\);/);
  assert.match(adminJs, /initializeAdminMediaPanel\(\);/);
  const panelCode = /function initializeAdminMediaPanel\(\) \{[\s\S]*?\n  \}/.exec(adminJs);
  assert.ok(panelCode, 'the panel has its own initializer');
  assert.equal(/localStorage|sessionStorage|indexedDB|innerHTML/.test(adminJs.match(/function renderMedia[A-Za-z]*\([\s\S]*?\n  \}/g).join('')
    + panelCode[0]), false, 'the panel parses no markup and keeps no media state in browser storage');

  // Every control the document declares is wired, and every element the script reaches for exists. The filter
  // selects are bound through a tuple list rather than a literal mediaEl call, so a declared id counts as bound when
  // admin.js names it as a string.
  const controls = [...body.matchAll(/<(button|input|select|textarea|form|tbody)[^>]*id="([^"]+)"/g)].map((match) => match[2]);
  assert.ok(controls.length >= 15, 'the panel is built from real controls: ' + controls.length);
  const reached = new Set([...adminJs.matchAll(/mediaEl\('([^']+)'\)/g)].map((match) => match[1]));
  const declared = new Set([...body.matchAll(/id="([^"]+)"/g)].map((match) => match[1]));
  for (const id of controls) assert.ok(reached.has(id) || adminJs.includes("'" + id + "'"), '#' + id + ' is a control no script ever binds');
  for (const id of reached) assert.ok(declared.has(id), 'admin.js reaches for #' + id + ', which the panel does not have');

  // Nothing in the shipped panel can render a byte, because there is nothing to render from yet. The block is scoped
  // to the media code: URL.createObjectURL is legitimate in the entries CSV export, and a media blob URL is not.
  const mediaStart = adminJs.indexOf('  var mediaFilters = {');
  const mediaEnd = adminJs.indexOf(panelCode[0]) + panelCode[0].length;
  assert.ok(mediaStart > 0 && mediaEnd > mediaStart, 'the media code lives in one contiguous block of admin.js');
  const mediaCode = adminJs.slice(mediaStart, mediaEnd);
  assert.equal(/createElement\(['"]img['"]\)/.test(adminJs), false, 'no image element is ever constructed for a media asset');
  assert.equal(/createObjectURL|createObjectUrl/.test(mediaCode), false, 'no blob URL is forged from a digest');
  assert.equal(/src\s*=\s*[^;\n]*objectKey/.test(mediaCode), false, 'an object key is never used as an address');
  // The one address a preview can take is the authenticated byte route, named by row id. That keeps the picture on the
  // same session, the same CSP origin and the same Vary: Cookie the route itself declares, instead of inventing a
  // second, public way to reach a master.
  assert.match(mediaCode, /setAttribute\('src', '\/api\/admin\/media\/assets\/' \+ encodeURIComponent\(asset\.id\) \+ '\/bytes'\)/,
    'the preview is fetched through the byte route that the server already guards');
  assert.match(mediaCode, /delivery\.reason/, 'the panel shows the backend own reason instead of a broken thumbnail');
  assert.match(adminJs, /appendProductAction\(actions, product, 'images'/, 'the artwork row gains one entry point');

  // Uploading is the one write whose body is not JSON, and that difference is confined to its own helper: no
  // Content-Type is set, so the browser owns the multipart boundary, and the CSRF header is still sent, because the
  // route sits behind the same Origin and token checks as every other admin mutation.
  const multipart = /function apiMultipart\(path, body\) \{[\s\S]*?\n  \}/.exec(adminJs);
  assert.ok(multipart, 'a multipart request helper exists');
  assert.equal(/Content-Type/.test(multipart[0]), false, 'the helper never declares a content type the browser must set');
  assert.match(multipart[0], /'X-CSRF-Token': csrfToken/, 'and it carries the CSRF token like api() does');
  assert.match(mediaCode, /apiMultipart\('\/api\/admin\/media\/upload', body\)/, 'the upload form posts to the upload route');
  // The size ceiling is read from /status rather than copied into the panel, so a changed constant cannot leave the
  // form refusing files at a number the server no longer uses.
  assert.match(mediaCode, /mediaStatusData && mediaStatusData\.maxBytes/, 'the panel asks the server how large a file may be');
  assert.equal(/26214400/.test(adminJs), false, 'the byte ceiling is not duplicated in the panel source');

  // The stylesheet rules exist, stay scoped to the panel, and keep every block closed on its own line.
  const rules = adminCss.split(/\r?\n/).filter((line) => line.startsWith('#panel-media'));
  assert.ok(rules.length > 20, 'the panel has its own rules: ' + rules.length);
  assert.equal(rules.every((line) => (line.match(/\{/g) || []).length === 1
    && (line.match(/\}/g) || []).length === 1), true, 'every media rule is a single complete line');
  assert.equal(adminCss.includes('.product-thumb'), false, 'the library does not resurrect a photo column in the artwork table');
  assert.equal(/#panel-media[^{]*\{[^}]*url\(/.test(adminCss), false, 'no media rule loads an image');
});

// --- data minimisation and untouched gates -------------------------------------------------------------------------------

test('no contact, credential or address-shaped string is stored, returned or audited by the library', async () => {
  const { db, env } = harness({ backend: LOCAL_SAMPLE_MEDIA_KEY });
  const auth = await session(env);
  addProduct(db, 'p1', 'Glasses');
  // The owner contact rows the other admin surfaces serve. If the media surface ever joined them in, the payloads
  // below would leak them; a caption field is not a place they can hide either, so it is refused on the way in.
  for (const [key, value] of [['phone', '+989120000000'], ['address_fa', 'تهران، نشانی مالک'], ['address_en', 'Owner address']]) {
    db.prepare('INSERT OR REPLACE INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, 1700000000000)')
      .run(key, value);
  }
  const caption = await importThrough(env, auth, [item('private', { altEn: 'a caption holding 09120000000 and owner@mail.test' })]);
  assert.equal(caption.status, 201, 'alt text is the Owner own words about the Owner own work, and is stored as given');
  const id = caption.payload.created[0].id;
  await media(env, '/products/p1', { method: 'PUT', auth, body: { main: id } });

  const payloads = [
    JSON.stringify(await media(env, '/status', { auth })),
    JSON.stringify(await media(env, '/assets', { auth })),
    JSON.stringify(await media(env, '/links', { auth })),
    JSON.stringify(await assetRoute(env, id, { auth })),
    JSON.stringify(await media(env, '/products/p1', { auth }))
  ];
  for (const text of payloads) {
    for (const value of ['+989120000000', 'نشانی مالک', 'Owner address']) {
      assert.equal(text.includes(value), false, 'the media surface never joins in the owner contact settings');
    }
    assert.equal(/secret|password|csrf|cookie|_kdf|token"/i.test(text), false,
      'no credential-shaped field appears in any media payload: ' + text.slice(0, 140));
  }
  const audit = auditTuples(db).filter((line) => line.startsWith('media.'));
  assert.ok(audit.length > 0);
  assert.equal(audit.every((line) => /^media\.\w+\/media\/[\w-]+$/.test(line)), true,
    'audit lines stay opaque identifiers: ' + audit.join(', '));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action LIKE 'media%' AND (entity_id LIKE '%@%' OR entity_id LIKE '%98912%')").get().n, 0);

  const columns = db.prepare("SELECT name FROM pragma_table_info('media_assets')").all().map((row) => row.name);
  for (const banned of ['content', 'blob', 'base64', 'mime', 'url', 'path', 'filename', 'email', 'phone', 'owner']) {
    assert.equal(columns.some((name) => name.toLowerCase().includes(banned)), false,
      'media_assets must not grow a ' + banned + ' column');
  }
  assert.ok(columns.includes('sha256') && columns.includes('object_key'));
  assert.equal(/BLOB/i.test(mediaSql), false, 'migration 0021 declares no binary column anywhere');
});

test('the library leaves every other surface exactly as it found it', async () => {
  const { db, env } = harness({ backend: LOCAL_SAMPLE_MEDIA_KEY });
  const auth = await session(env);
  addProduct(db, 'p1', 'Glasses');
  const before = {
    settings: settingKeys(db),
    customers: db.prepare('SELECT COUNT(*) AS n FROM customers').get().n,
    entries: db.prepare('SELECT COUNT(*) AS n FROM entries').get().n,
    payments: db.prepare('SELECT COUNT(*) AS n FROM gateway_payments').get().n,
    outbox: db.prepare('SELECT COUNT(*) AS n FROM customer_email_outbox').get().n,
    products: db.prepare('SELECT COUNT(*) AS n FROM products').get().n
  };

  const filed = await importThrough(env, auth, [item('one'), item('two')]);
  const ids = filed.payload.created.map((asset) => asset.id);
  await media(env, '/products/p1', { method: 'PUT', auth, body: { main: ids[0], gallery: [ids[1]] } });
  await assetRoute(env, ids[0], { method: 'PUT', auth, body: { revision: 1, label: 'renamed' } });
  await media(env, '/assets/' + ids[0] + '/detach', { method: 'POST', auth });
  await assetRoute(env, ids[0], { method: 'DELETE', auth });

  assert.deepEqual(settingKeys(db), before.settings, 'the media library writes no site setting at all');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM site_settings WHERE setting_key LIKE 'media%'").get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM customers').get().n, before.customers);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM entries').get().n, before.entries);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM gateway_payments').get().n, before.payments);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM customer_email_outbox').get().n, before.outbox);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM products').get().n, before.products,
    'attaching an image never edits the artwork record itself');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM products WHERE artwork_key = ?').get('art-orbit').n, 1,
    'the generative plate key is untouched, so the public artwork model is unchanged');

  // The gates stay shut and the closed site still answers with no catalog and no contact details.
  const site = await call(root + '/api/public/site', env, {});
  assert.equal(site.status, 200);
  assert.deepEqual(site.payload.settings, {}, 'a closed site withholds contact settings');
  assert.equal((site.payload.products || []).length, 0, 'a closed site withholds the catalog');
  for (const path of ['/api/customer/register', '/api/customer/login']) {
    const response = await call(root + path, env, { method: 'POST', body: {} });
    assert.ok([403, 404, 405].includes(response.status), path + ' stays gated: ' + response.status);
  }
  const entry = await call(root + '/api/entries', env, { method: 'POST', body: {} });
  assert.ok([400, 401, 403, 404, 405].includes(entry.status), 'the entry pipeline is untouched: ' + entry.status);

  // Even with the site opened, the public catalog never learns that a media object key exists.
  const open = harness({ backend: LOCAL_SAMPLE_MEDIA_KEY });
  await session(open.env);
  addProduct(open.db, 'p9', 'Open work');
  const openFiled = await importAssets(open.env, { items: [item('hidden')], confirm: true });
  await setProductMediaDirectly(open, openFiled.created[0].id, 'p9');
  open.db.exec("INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES ('site_mode', 'full_site', 1700000000000)");
  const publicProducts = await call(root + '/api/public/products', open.env, {});
  assert.equal(publicProducts.status, 200);
  const listed = JSON.stringify(publicProducts.payload);
  assert.ok(listed.includes('Open work'), 'the open catalog really did answer with the artwork');
  assert.equal(listed.includes('media/'), false, 'the public catalog does not leak a media object key');
  assert.equal(listed.includes(openFiled.created[0].digest), false, 'nor a digest');
});

async function setProductMediaDirectly(handed, assetId, productId) {
  const env = handed.env;
  const auth = await session(env);
  await media(env, '/products/' + productId, { method: 'PUT', auth, body: { main: assetId } });
}

// --- the registry seam for the Owner future choice -----------------------------------------------------------------------

test('a backend the Owner selects later is one registry entry, and the store does not change for it', async () => {
  assert.throws(() => registerMediaBackend({ key: 'broken', production: true }), TypeError);
  assert.throws(() => registerMediaBackend({ key: '', production: false, delivery() {} }), TypeError);
  const probe = Object.freeze({
    key: 'probe-backend', production: true,
    delivery: (env, asset) => ({ available: true, backend: 'probe-backend', reason: 'served by the probe: ' + (asset && asset.objectKey) })
  });
  assert.equal(registerMediaBackend(probe), 'probe-backend');
  assert.equal(getMediaBackend('probe-backend') === probe, true, 'the registered object is stored as given, frozen');

  const { db, env } = harness({ backend: 'probe-backend' });
  addProduct(db, 'p1', 'Glasses');
  const auth = await session(env);
  const filed = await importThrough(env, auth, [item('probe')]);
  assert.equal(filed.status, 201, 'the store is unchanged by which backend is selected');
  const detail = (await assetRoute(env, filed.payload.created[0].id, { auth })).payload;
  assert.equal(detail.delivery.available, true);
  assert.match(detail.delivery.reason, /^served by the probe: media\/[0-9a-f]{64}\.png$/);
  const status = (await media(env, '/status', { auth })).payload;
  assert.equal(status.backend, 'probe-backend');
  assert.equal(status.backendProduction, true);
  assert.equal(status.writable, true);
  assert.equal(status.servesBytes, true, 'servesBytes follows the backend answer; it is never assumed');

  // A production-capable backend may be used outside local development, which is precisely the open decision.
  const remote = harness({ environment: 'production', backend: 'probe-backend' });
  const remoteAuth = await session(remote.env);
  assert.equal((await importThrough(remote.env, remoteAuth, [item('in prod')])).status, 201);
  assert.equal(listMediaBackends().map((entry) => entry.key).includes(LOCAL_SAMPLE_MEDIA_KEY), true,
    'registering a candidate never removes the local sample');
});
