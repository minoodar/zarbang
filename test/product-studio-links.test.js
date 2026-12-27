// Phase F1: the connection between a catalogue work and the studio pages that name it.
//
// The studio has always stored a work by its product slug, and the public projection has always dropped a slug the
// catalogue no longer answers. Both of those are correct and neither is *visible*: renaming or deleting a work could
// empty a published gallery with nothing in the panel ever saying so. These tests pin the three things that close that
// gap — a read that names the pages, a rename guard and a delete guard, and the refusal to guess when the studio is
// bigger than one scan.
//
// Local evidence only: in-memory SQLite from the real store migrations, no network, no deployed D1, no Cloudflare
// resource, no publish, no push.

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/src/index.js';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import { createSession } from '../worker/src/auth.js';
import { STUDIO_SCHEMA_VERSION } from '../worker/src/studio-schema.js';

const root = 'https://zarbang.test';
const storeMigrationUrl = new URL('../worker/migrations/store/', import.meta.url);
const storeMigrationNames = (await readdir(storeMigrationUrl)).filter((name) => name.endsWith('.sql')).sort();
const storeMigrationSql = new Map(await Promise.all(storeMigrationNames.map(async (name) =>
  [name, await readFile(new URL(name, storeMigrationUrl), 'utf8')])));
const STUDIO_MIGRATION = '0019_studio_pages.sql';
assert.ok(storeMigrationNames.includes(STUDIO_MIGRATION), 'the studio migration must ship with the store set');

function createEnv({ withStudioMigration = true } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of storeMigrationNames) {
    if (!withStudioMigration && name === STUDIO_MIGRATION) continue;
    db.exec(storeMigrationSql.get(name));
  }
  const env = {
    DB: createSqliteD1(db),
    HASH_KEY: 'refs-test-key-0123456789abcdef',
    CUSTOMER_PASSWORD_PEPPER: 'refs-test-pepper-0123456789abcdefg',
    PUBLIC_ORIGIN: root,
    ENVIRONMENT: 'local',
    CREDENTIAL_KEYS_JSON: JSON.stringify({ v1: randomBytes(32).toString('base64') }),
    ENCRYPTION_KEY_VERSION: 'v1',
    EMAIL_KEYS_JSON: JSON.stringify({ v1: randomBytes(32).toString('base64') }),
    EMAIL_KEY_VERSION: 'v1',
    EMAIL_MODE: 'stub',
    ASSETS: { fetch: async () => new Response('{"error":"Not found"}', { status: 404 }) }
  };
  return { env, db };
}

async function call(path, env, { method = 'GET', body, session, origin = root, csrf = true } = {}) {
  const headers = { Origin: origin };
  if (session) {
    headers.Cookie = '__Host-zarbang_session=' + session.token + '; __Host-zarbang_csrf=' + session.csrf;
    if (csrf) headers['X-CSRF-Token'] = session.csrf;
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await worker.fetch(new Request(root + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body)
  }), env);
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch (_) { payload = text; }
  return { status: response.status, payload, text };
}

const REFERENCES = '/api/admin/studio/references';
const PAGES = '/api/admin/studio/pages';
const readReferences = (env, session, query = '') => call(REFERENCES + query, env, { session });
const createPage = (env, body, session) => call(PAGES, env, { method: 'POST', body, session });
const readPage = (env, id, session) => call(PAGES + '/' + id, env, { session });
const savePage = (env, id, body, session) => call(PAGES + '/' + id, env, { method: 'PUT', body, session });
const publishPage = (env, id, body, session) => call(PAGES + '/' + id + '/publish', env, { method: 'POST', body, session });
const deletePage = (env, id, rev, session) => call(PAGES + '/' + id + '?rev=' + rev, env, { method: 'DELETE', session });

function galleryBlock(slug, id = 'b-gallery') {
  return { id, type: 'gallery', props: { title: 'گالری', artworks: [slug] } };
}

function noteBlock(text, id = 'b-text') {
  return { id, type: 'text', props: { body: text, width: 'narrow' } };
}

async function makePage(env, session, body) {
  const created = await createPage(env, body, session);
  assert.equal(created.status, 201, JSON.stringify(created.payload));
  return created.payload.page;
}

async function seedProduct(env, session, { slug = 'veiled-light', title = 'نور پرده‌بر' } = {}) {
  const created = await call('/api/admin/products', env, {
    method: 'POST',
    body: {
      slug, title, description: 'نقاشی رنگ روغن', basePriceToman: 120000000, entryFeeToman: 2000000,
      status: 'open', hidden: false, artworkKey: 'art-fold', displayOrder: 1
    },
    session
  });
  assert.equal(created.status, 201, JSON.stringify(created.payload));
  return created.payload.product;
}

function productBody(slug, overrides = {}) {
  return Object.assign({
    slug, title: 'نور پرده‌بر', description: 'نقاشی رنگ روغن', basePriceToman: 150000000, entryFeeToman: 2000000,
    status: 'open', hidden: false, artworkKey: 'art-fold', displayOrder: 1
  }, overrides);
}

function pageRow(db, { slug, doc, updated = 1000, kind = 'page', status = 'draft' }) {
  db.prepare("INSERT INTO studio_pages(id, slug, status, kind, draft_doc, created_at, updated_at)"
    + ' VALUES (?, ?, ?, ?, ?, ?, ?)').run('p_' + slug, slug, status, kind, JSON.stringify(doc), updated, updated);
}

function auditActions(db) {
  return db.prepare('SELECT action FROM audit_log ORDER BY created_at, rowid').all().map((row) => row.action);
}

// ---------------------------------------------------------------- the read

test('the reference index names the pages that carry a work, in the slot that carries it', async () => {
  const { env } = createEnv();
  const session = await createSession(env);
  await seedProduct(env, session);
  const page = await makePage(env, session, {
    slug: 'winter', titleFa: 'زمستان', titleEn: 'Winter',
    doc: { version: STUDIO_SCHEMA_VERSION, blocks: [galleryBlock('veiled-light')] }
  });

  const draftOnly = await readReferences(env, session);
  assert.equal(draftOnly.status, 200);
  assert.equal(draftOnly.payload.available, true);
  assert.equal(draftOnly.payload.complete, true);
  const entry = draftOnly.payload.works['veiled-light'];
  assert.equal(entry.listingPages.length, 1, 'one page names the work');
  assert.equal(entry.listingPages[0].slug, 'winter');
  assert.deepEqual(entry.listingPages[0].draftBlocks, [{ block: 'b-gallery', type: 'gallery' }]);
  assert.deepEqual(entry.listingPages[0].publishedBlocks, [], 'a draft is not a live reference');
  assert.equal(entry.publishedPages, 0);
  assert.equal(entry.artworkPage, null);

  assert.equal((await publishPage(env, page.id, { confirm: true, rev: page.rev }, session)).status, 200);
  const after = await readReferences(env, session);
  assert.equal(after.payload.works['veiled-light'].publishedPages, 1, 'publishing turns the reference into a live one');
  assert.deepEqual(after.payload.works['veiled-light'].listingPages[0].publishedBlocks, [{ block: 'b-gallery', type: 'gallery' }]);
});

test('a work nothing names, and a page that names nothing, are both stated as such', async () => {
  const { env } = createEnv();
  const session = await createSession(env);
  const product = await seedProduct(env, session, { slug: 'quiet-piece' });
  await makePage(env, session, {
    slug: 'about', titleEn: 'About',
    doc: { version: STUDIO_SCHEMA_VERSION, blocks: [noteBlock('زربانگ')] }
  });
  const read = await readReferences(env, session);
  assert.equal(read.payload.works['quiet-piece'], undefined, 'an unclaimed work is absent from the map, not listed as empty');
  assert.equal(read.payload.pages, 1);
  const other = await seedProduct(env, session, { slug: 'second-work', title: 'دوم' });
  assert.ok(other.id);
  assert.equal((await readReferences(env, session)).payload.works['second-work'], undefined);
});

test('an artwork page is reported under its own slug and is listed with the other pages', async () => {
  const { env } = createEnv();
  const session = await createSession(env);
  const product = await seedProduct(env, session, { slug: 'lone-piece' });
  const artworkPage = await makePage(env, session, {
    slug: 'lone-piece', kind: 'artwork', titleFa: 'یک تنها',
    doc: { version: STUDIO_SCHEMA_VERSION, blocks: [noteBlock('توضیح اثر')] }
  });

  const read = await readReferences(env, session);
  const entry = read.payload.works['lone-piece'];
  assert.equal(entry.artworkPage.slug, 'lone-piece', 'the work has its own studio document');
  assert.equal(entry.artworkPage.id, artworkPage.id);
  assert.deepEqual(entry.listingPages, [], 'an artwork page does not list itself');

  const listed = await call(PAGES + '?kind=all', env, { session });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.payload.pages.map((page) => page.slug + ':' + page.kind).sort(),
    ['lone-piece:artwork'], 'kind=all returns the artwork page the old kind=page query hid');
  const pagesOnly = await call(PAGES, env, { session });
  assert.deepEqual(pagesOnly.payload.pages, [], 'the default read is unchanged for every existing caller');
});

// The two writes the read exists to protect.

test('renaming a slug a studio page still names is refused, and the record is left exactly as it was', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const product = await seedProduct(env, session);
  await makePage(env, session, {
    slug: 'winter', titleEn: 'Winter',
    doc: { version: STUDIO_SCHEMA_VERSION, blocks: [galleryBlock('veiled-light')] }
  });

  const refused = await call('/api/admin/products/' + product.id, env, { method: 'PUT', body: productBody('renamed-light'), session });
  assert.equal(refused.status, 409);
  assert.match(refused.payload.error, /Studio pages still name this work/);
  assert.match(refused.payload.error, /winter/, 'the refusal names the page the owner has to fix');
  assert.equal(db.prepare('SELECT slug FROM products WHERE id = ?').get(product.id).slug, 'veiled-light',
    'a refused rename writes nothing');
  assert.deepEqual(auditActions(db).filter((action) => action.startsWith('product.') && action !== 'product.create'), [],
    'a refused rename changes nothing and is not audited as if it had');
});

test('a price or title edit that keeps the slug stays allowed while pages name the work', async () => {
  const { env } = createEnv();
  const session = await createSession(env);
  const product = await seedProduct(env, session);
  await makePage(env, session, {
    slug: 'winter', titleEn: 'Winter',
    doc: { version: STUDIO_SCHEMA_VERSION, blocks: [galleryBlock('veiled-light')] }
  });
  const saved = await call('/api/admin/products/' + product.id, env, {
    method: 'PUT', body: productBody('veiled-light', { title: 'نور پرده‌بر دوم', basePriceToman: 175000000 }), session
  });
  assert.equal(saved.status, 200, 'the guard is about the join key, not about editing a referenced work');
  assert.equal(saved.payload.product.basePriceToman, 175000000);
});

test('once the page stops naming the work, the rename goes through and the index agrees', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const product = await seedProduct(env, session);
  const page = await makePage(env, session, {
    slug: 'winter', titleEn: 'Winter',
    doc: { version: STUDIO_SCHEMA_VERSION, blocks: [galleryBlock('veiled-light')] }
  });
  assert.match((await call('/api/admin/products/' + product.id, env, { method: 'PUT', body: productBody('renamed-light'), session })).payload.error, /Studio pages/);

  const current = (await readPage(env, page.id, session)).payload.page;
  assert.equal((await savePage(env, page.id, {
    rev: current.rev, doc: { version: STUDIO_SCHEMA_VERSION, blocks: [galleryBlock('renamed-light')] }
  }, session)).status, 200, 'the owner retargets the page first');
  const renamed = await call('/api/admin/products/' + product.id, env, { method: 'PUT', body: productBody('renamed-light'), session });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.payload));
  assert.equal(db.prepare('SELECT slug FROM products WHERE id = ?').get(product.id).slug, 'renamed-light');
  const read = await readReferences(env, session);
  assert.deepEqual(read.payload.works['renamed-light'].listingPages.map((item) => item.slug), ['winter']);
  assert.equal(read.payload.works['veiled-light'], undefined, 'the old name is no longer referenced by anything');
});

test('deleting a referenced work is refused, by a listing page and by an artwork page alike', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const listed = await seedProduct(env, session, { slug: 'listed-work' });
  const orphan = await seedProduct(env, session, { slug: 'own-page', title: 'خود' });
  await makePage(env, session, {
    slug: 'winter', titleEn: 'Winter',
    doc: { version: STUDIO_SCHEMA_VERSION, blocks: [galleryBlock('listed-work')] }
  });
  const artworkPage = await makePage(env, session, {
    slug: 'own-page', kind: 'artwork', titleEn: 'Own page',
    doc: { version: STUDIO_SCHEMA_VERSION, blocks: [noteBlock('متن اثر')] }
  });

  const blockedByListing = await call('/api/admin/products/' + listed.id, env, { method: 'DELETE', session });
  assert.equal(blockedByListing.status, 409);
  assert.match(blockedByListing.payload.error, /Studio pages still name this work/);
  const blockedByOwnPage = await call('/api/admin/products/' + orphan.id, env, { method: 'DELETE', session });
  assert.equal(blockedByOwnPage.status, 409);
  assert.match(blockedByOwnPage.payload.error, /artwork page for this slug/);
  assert.equal(db.prepare('SELECT count(*) AS count FROM products').get().count, 2, 'neither delete removed a row');

  assert.equal((await deletePage(env, artworkPage.id, artworkPage.rev, session)).status, 200);
  const afterPageGone = await call('/api/admin/products/' + orphan.id, env, { method: 'DELETE', session });
  assert.equal(afterPageGone.status, 200, JSON.stringify(afterPageGone.payload));
  assert.equal(db.prepare('SELECT count(*) AS count FROM products').get().count, 1);
  assert.ok(auditActions(db).includes('product.delete'));
});

test('the money guards still come first on a delete', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const product = await seedProduct(env, session, { slug: 'bidded-work' });
  await makePage(env, session, {
    slug: 'winter', titleEn: 'Winter',
    doc: { version: STUDIO_SCHEMA_VERSION, blocks: [galleryBlock('bidded-work')] }
  });
  const hash = 'refs-test-phone-hash-0123456789abcdef';
  db.prepare('INSERT INTO entries(id, product_id, full_name, phone, phone_hash, contact_method, postal_address,'
    + " postal_code, entry_status, payment_status, created_at) VALUES ('e1', ?, 'شرکت‌کننده', '+989120000000', ?,"
    + " 'phone', 'آدرس', '12345', 'active', 'pending', 10)").run(product.id, hash);

  const response = await call('/api/admin/products/' + product.id, env, { method: 'DELETE', session });
  assert.equal(response.status, 409);
  assert.match(response.payload.error, /entries/, 'an entry is the harder constraint and is reported before the studio');
  assert.equal(db.prepare('SELECT count(*) AS count FROM products').get().count, 1, 'the work is still there');
});

// ---------------------------------------------------------------- the fail-closed edges

test('a store without migration 0019 reports the studio as absent and never blocks a slug edit', async () => {
  const { env } = createEnv({ withStudioMigration: false });
  const session = await createSession(env);
  const product = await seedProduct(env, session);
  const read = await readReferences(env, session);
  assert.equal(read.status, 200, 'the panel needs the reason, not an error row');
  assert.equal(read.payload.available, false);
  const renamed = await call('/api/admin/products/' + product.id, env, { method: 'PUT', body: productBody('renamed-light'), session });
  assert.equal(renamed.status, 200, 'no document can exist without the tables, so nothing can be stranded');
  const removed = await call('/api/admin/products/' + product.id, env, { method: 'DELETE', session });
  assert.equal(removed.status, 200);
});

test('a studio larger than one scan refuses the write instead of guessing the tail is clear', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const product = await seedProduct(env, session);
  await makePage(env, session, {
    slug: 'winter', titleEn: 'Winter',
    doc: { version: STUDIO_SCHEMA_VERSION, blocks: [galleryBlock('veiled-light')] }
  });
  // Newer than the page that names the work, so the newest-200 window is full of pages that name nothing and the one
  // page that does falls outside it. That is the state the bound exists for.
  const ahead = Date.now() + 100000;
  for (let index = 0; index < 201; index += 1) {
    pageRow(db, {
      slug: 'filler-' + String(index).padStart(3, '0'), updated: ahead + index,
      doc: { version: STUDIO_SCHEMA_VERSION, blocks: [noteBlock('صفحهٔ پر')] }
    });
  }
  const read = await readReferences(env, session);
  assert.equal(read.payload.complete, false, 'the scan says when it stopped short');
  assert.equal(read.payload.works['veiled-light'], undefined, 'a page outside the window is not reported as clear');
  const refused = await call('/api/admin/products/' + product.id, env, { method: 'PUT', body: productBody('renamed-light'), session });
  assert.equal(refused.status, 409);
  assert.match(refused.payload.error, /Too many studio pages/);
  const blockedDelete = await call('/api/admin/products/' + product.id, env, { method: 'DELETE', session });
  assert.equal(blockedDelete.status, 409, 'the same bound guards a delete');
});

test('the reference read is admin-only, and reading it changes nothing', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  await seedProduct(env, session);
  await makePage(env, session, {
    slug: 'winter', titleEn: 'Winter',
    doc: { version: STUDIO_SCHEMA_VERSION, blocks: [galleryBlock('veiled-light')] }
  });
  const before = db.prepare('SELECT count(*) AS count FROM audit_log').get().count;
  const anonymous = await call(REFERENCES, env);
  assert.equal(anonymous.status, 401, 'a reverse index over the catalogue is not a public read');
  const writes = await call(REFERENCES, env, { method: 'POST', body: { slug: 'veiled-light' }, session });
  assert.equal(writes.status, 404, 'the index has no write surface at all');
  assert.equal(db.prepare('SELECT count(*) AS count FROM audit_log').get().count, before);
});
