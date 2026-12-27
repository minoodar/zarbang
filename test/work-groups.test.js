// Phase F2: collections and categories, related to the catalogue for real.
//
// Before this round the site had the word «مجموعه» and no fact behind it: the studio's collection block was free text,
// the catalogue had no notion of a series, and nothing said which works belonged together. These tests pin what changed
// — one group table with two kinds, a membership that is a whole-set replace, the publication rule that stops an empty
// section going live, the one-category-per-work ceiling, and the reverse read the products panel annotates itself from.
//
// Local evidence only: in-memory SQLite from the real store migrations, no network, no deployed D1, no Cloudflare
// resource, no publish, no push.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/src/index.js';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import { createSession } from '../worker/src/auth.js';
import { GROUP_TITLE_EN_MAX, GROUP_TITLE_FA_MAX, GROUP_WORKS_MAX } from '../worker/src/group-schema.js';

const root = 'https://zarbang.test';
const storeMigrationUrl = new URL('../worker/migrations/store/', import.meta.url);
const storeMigrationNames = (await readdir(storeMigrationUrl)).filter((name) => name.endsWith('.sql')).sort();
const storeMigrationSql = new Map(await Promise.all(storeMigrationNames.map(async (name) =>
  [name, await readFile(new URL(name, storeMigrationUrl), 'utf8')])));
const GROUP_MIGRATION = '0022_work_groups.sql';
const STUDIO_MIGRATION = '0019_studio_pages.sql';
assert.ok(storeMigrationNames.includes(GROUP_MIGRATION), 'the group migration must ship with the store set');

function createEnv({ withGroupMigration = true, withStudioMigration = true } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of storeMigrationNames) {
    if (!withGroupMigration && name === GROUP_MIGRATION) continue;
    if (!withStudioMigration && name === STUDIO_MIGRATION) continue;
    db.exec(storeMigrationSql.get(name));
  }
  const env = {
    DB: createSqliteD1(db),
    HASH_KEY: 'grp-test-key-0123456789abcdef',
    CUSTOMER_PASSWORD_PEPPER: 'grp-test-pepper-0123456789abcdefg',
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

async function call(path, env, { method = 'GET', body, session, origin = root } = {}) {
  const headers = { Origin: origin };
  if (session) {
    headers.Cookie = '__Host-zarbang_session=' + session.token + '; __Host-zarbang_csrf=' + session.csrf;
    headers['X-CSRF-Token'] = session.csrf;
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

async function seedProduct(env, session, { slug = 'veiled-light', title = 'نور پرده‌بر', status = 'open', hidden = false } = {}) {
  const created = await call('/api/admin/products', env, {
    method: 'POST',
    body: { slug, title, description: 'نقاشی رنگ روغن', basePriceToman: 120000000, entryFeeToman: 2000000, status, hidden, artworkKey: 'art-fold', displayOrder: 1 },
    session
  });
  assert.equal(created.status, 201, JSON.stringify(created.payload));
  return created.payload.product;
}

const createGroup = (env, session, body) => call('/api/admin/groups', env, { method: 'POST', body, session });
const listGroups = (env, session, query = '') => call('/api/admin/groups' + query, env, { session });
const readGroup = (env, id, session) => call('/api/admin/groups/' + id, env, { session });
const updateGroup = (env, id, session, body) => call('/api/admin/groups/' + id, env, { method: 'PUT', body, session });
const saveWorks = (env, id, session, body) => call('/api/admin/groups/' + id + '/works', env, { method: 'PUT', body, session });
const setStatus = (env, id, session, body) => call('/api/admin/groups/' + id + '/status', env, { method: 'POST', body, session });
const deleteGroupCall = (env, id, session, rev) => call('/api/admin/groups/' + id + '?rev=' + rev, env, { method: 'DELETE', session });
const readMemberships = (env, session, query = '') => call('/api/admin/groups/memberships' + query, env, { session });

function auditTuples(db) {
  return db.prepare('SELECT action, entity_type FROM audit_log ORDER BY created_at, rowid').all()
    .map((row) => row.entity_type + ':' + row.action);
}

// ---------------------------------------------------------------- the create and the read

test('a group is created as a draft, named in both languages, and reported with its counts', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const first = await seedProduct(env, session, { slug: 'winter-rose' });
  const second = await seedProduct(env, session, { slug: 'quiet-field' });
  const created = await createGroup(env, session, {
    kind: 'collection', slug: 'winter', titleFa: 'زمستان', titleEn: 'Winter',
    summaryFa: 'غزلی‌های سرد', summaryEn: 'Cold odes', works: [first.id, second.id]
  });
  assert.equal(created.status, 201, JSON.stringify(created.payload));
  assert.equal(created.payload.group.kind, 'collection');
  assert.equal(created.payload.group.slug, 'winter');
  assert.deepEqual(created.payload.group.title, { fa: 'زمستان', en: 'Winter' });
  assert.equal(created.payload.group.status, 'draft', 'a group starts unpublished, whatever it holds');
  assert.equal(created.payload.group.workCount, 2);
  assert.equal(created.payload.group.visibleCount, 2, 'both works are open and unhidden');
  assert.deepEqual(created.payload.works.map((work) => work.slug), ['winter-rose', 'quiet-field'],
    'the Owner\'s order is the stored order');
  assert.ok(Number.isSafeInteger(created.payload.group.revision) && created.payload.group.revision >= 1);

  const listed = await listGroups(env, session);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.payload.groups.map((group) => group.slug), ['winter']);
  assert.deepEqual(listed.payload.kinds, ['collection', 'category']);
  assert.deepEqual(listed.payload.statuses, ['draft', 'published']);
  assert.deepEqual(auditTuples(db).filter((line) => line.startsWith('group:')), ['group:group.create']);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM audit_log WHERE entity_id IS NULL').get().count, 0,
    'an audit row names the group by opaque id, never by its title');
});

test('a hidden or draft work stays in the collection and is counted as invisible, never dropped', async () => {
  const { env } = createEnv();
  const session = await createSession(env);
  const live = await seedProduct(env, session, { slug: 'shown-work' });
  const hidden = await seedProduct(env, session, { slug: 'hidden-work', hidden: true });
  const draft = await seedProduct(env, session, { slug: 'draft-work', status: 'draft' });
  const created = await createGroup(env, session, {
    kind: 'collection', slug: 'all-of-it', titleFa: 'همه', titleEn: 'All', works: [live.id, hidden.id, draft.id]
  });
  assert.equal(created.payload.group.workCount, 3, 'membership is a choice, not a visibility filter');
  assert.equal(created.payload.group.visibleCount, 1);
  assert.deepEqual(created.payload.works.map((work) => [work.slug, work.visibleToVisitor]),
    [['shown-work', true], ['hidden-work', false], ['draft-work', false]]);
});

// ---------------------------------------------------------------- the writes that matter

test('publishing an empty group is refused with the reason, and publishing a filled one is audited', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const created = await createGroup(env, session, { kind: 'collection', slug: 'winter', titleFa: 'زمستان', titleEn: 'Winter' });
  const group = created.payload.group;
  const refused = await setStatus(env, group.id, session, { status: 'published', rev: group.revision, confirm: true });
  assert.equal(refused.status, 409);
  assert.match(refused.payload.error, /no works yet/);
  assert.equal((await readGroup(env, group.id, session)).payload.group.status, 'draft', 'a refusal publishes nothing');

  const work = await seedProduct(env, session);
  const saved = await saveWorks(env, group.id, session, { rev: group.revision, works: [work.id] });
  assert.equal(saved.status, 200, JSON.stringify(saved.payload));
  const published = await setStatus(env, group.id, session, { status: 'published', rev: saved.payload.group.revision, confirm: true });
  assert.equal(published.status, 200, JSON.stringify(published.payload));
  assert.equal(published.payload.group.status, 'published');
  assert.deepEqual(auditTuples(db).filter((line) => line.startsWith('group:')),
    ['group:group.create', 'group:group.works', 'group:group.publish'], 'visibility is its own audit event');
  const again = await setStatus(env, group.id, session, { status: 'published', rev: published.payload.group.revision, confirm: true });
  assert.equal(again.status, 200, 'a repeat of a decision already made is not a conflict');
  assert.deepEqual(auditTuples(db).filter((line) => line === 'group:group.publish').length, 1,
    'and it is not recorded twice');
});

test('a status change without confirmation is refused, and so is a status the surface does not have', async () => {
  const { env } = createEnv();
  const session = await createSession(env);
  const created = await createGroup(env, session, { kind: 'category', slug: 'oil', titleFa: 'رنگ روغن', titleEn: 'Oil' });
  const group = created.payload.group;
  assert.match((await setStatus(env, group.id, session, { status: 'published', rev: group.revision })).payload.error, /must be confirmed/);
  assert.equal((await setStatus(env, group.id, session, { status: 'archived', rev: group.revision, confirm: true })).status, 400);
  assert.equal((await setStatus(env, group.id, session, { status: 'published', rev: 99, confirm: true })).status, 409,
    'the revision the Owner read is the only one that can change it');
});

test('a membership write replaces the whole set, in order, and refuses names the catalogue does not have', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const a = await seedProduct(env, session, { slug: 'work-a' });
  const b = await seedProduct(env, session, { slug: 'work-b' });
  const created = await createGroup(env, session, { kind: 'collection', slug: 'winter', titleFa: 'زمستان', titleEn: 'Winter', works: [a.id, b.id] });
  const group = created.payload.group;

  const reordered = await saveWorks(env, group.id, session, { rev: group.revision, works: [b.id, a.id] });
  assert.equal(reordered.status, 200, JSON.stringify(reordered.payload));
  assert.deepEqual(reordered.payload.works.map((work) => work.slug), ['work-b', 'work-a']);
  assert.deepEqual(reordered.payload.works.map((work) => work.position), [0, 1], 'positions stay dense');
  assert.equal(reordered.payload.changed, true);

  const current = reordered.payload.group;
  const refused = await saveWorks(env, group.id, session, { rev: current.revision, works: ['nope-1', a.id, 'nope-2'] });
  assert.equal(refused.status, 400, 'an unknown work is a mistake, not a silent drop');
  assert.match(refused.payload.error, /nope-1/);
  const untouched = await readGroup(env, group.id, session);
  assert.deepEqual(untouched.payload.works.map((work) => work.slug), ['work-b', 'work-a'], 'a refused set changes nothing');
  assert.equal(untouched.payload.group.revision, current.revision);

  const twice = await saveWorks(env, group.id, session, { rev: current.revision, works: [a.id, a.id] });
  assert.equal(twice.status, 400, 'one work appears in one collection once');
  const emptied = await saveWorks(env, group.id, session, { rev: current.revision, works: [] });
  assert.equal(emptied.status, 200, 'clearing a draft collection is allowed');
  assert.equal(emptied.payload.group.workCount, 0);
  assert.deepEqual(auditTuples(db).filter((line) => line === 'group:group.works').length, 2,
    'the refused writes are not audited as if they had landed');
});

test('a work carries one category, and moving it between categories is allowed', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const work = await seedProduct(env, session);
  const oil = (await createGroup(env, session, { kind: 'category', slug: 'oil', titleFa: 'رنگ روغن', titleEn: 'Oil', works: [work.id] })).payload.group;
  const second = (await createGroup(env, session, { kind: 'category', slug: 'minimal', titleFa: 'مینیمال', titleEn: 'Minimal' })).payload.group;
  const refused = await saveWorks(env, second.id, session, { rev: second.revision, works: [work.id] });
  assert.equal(refused.status, 409);
  assert.match(refused.payload.error, /category/i);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM work_group_items').get().count, 1, 'the refused category was not filed');

  // The supported order is the one the panel offers: release the old slot, then take the new one.
  assert.equal((await saveWorks(env, oil.id, session, { rev: oil.revision, works: [] })).status, 200);
  const moved = await saveWorks(env, second.id, session, { rev: (await readGroup(env, second.id, session)).payload.group.revision, works: [work.id] });
  assert.equal(moved.status, 200, JSON.stringify(moved.payload));
  assert.deepEqual(moved.payload.works.map((work2) => work2.slug), ['veiled-light']);

  // A collection is not a category: the same work sits in as many as the Owner arranges.
  const winter = (await createGroup(env, session, { kind: 'collection', slug: 'winter', titleFa: 'زمستان', titleEn: 'Winter', works: [work.id] })).payload;
  const spring = (await createGroup(env, session, { kind: 'collection', slug: 'spring', titleFa: 'بهار', titleEn: 'Spring', works: [work.id] })).payload;
  assert.equal(winter.group.workCount, 1);
  assert.equal(spring.group.workCount, 1);
});

test('a stale save from a second window collides instead of winning', async () => {
  const { env } = createEnv();
  const session = await createSession(env);
  const work = await seedProduct(env, session);
  const created = await createGroup(env, session, { kind: 'collection', slug: 'winter', titleFa: 'زمستان', titleEn: 'Winter' });
  const stale = created.payload.group.revision;
  const edited = await updateGroup(env, created.payload.group.id, session, { rev: stale, titleFa: 'زمستانِ سرد', position: 3 });
  assert.equal(edited.status, 200, JSON.stringify(edited.payload));
  assert.equal(edited.payload.group.title.fa, 'زمستانِ سرد');
  assert.equal(edited.payload.group.position, 3);

  assert.match((await updateGroup(env, created.payload.group.id, session, { rev: stale, titleFa: 'حیاتی' })).payload.error, /changed since it was loaded/);
  assert.match((await saveWorks(env, created.payload.group.id, session, { rev: stale, works: [work.id] })).payload.error, /changed since it was loaded/);
  assert.match((await setStatus(env, created.payload.group.id, session, { status: 'published', rev: stale, confirm: true })).payload.error, /changed since it was loaded/);
  const removed = await deleteGroupCall(env, created.payload.group.id, session, stale);
  assert.equal(removed.status, 409);
  const still = await readGroup(env, created.payload.group.id, session);
  assert.equal(still.payload.group.title.fa, 'زمستانِ سرد', 'no collision-course write landed');
});

test('an edit keeps the fields it was not given and refuses a name that is already taken', async () => {
  const { env } = createEnv();
  const session = await createSession(env);
  const winter = (await createGroup(env, session, {
    kind: 'collection', slug: 'winter', titleFa: 'زمستان', titleEn: 'Winter', summaryFa: 'غزل', summaryEn: 'Ode'
  })).payload.group;
  const spring = (await createGroup(env, session, { kind: 'collection', slug: 'spring', titleFa: 'بهار', titleEn: 'Spring' })).payload.group;
  const saved = await updateGroup(env, winter.id, session, { rev: winter.revision, titleEn: 'Winter II' });
  assert.equal(saved.status, 200, JSON.stringify(saved.payload));
  assert.deepEqual(saved.payload.group.title, { fa: 'زمستان', en: 'Winter II' });
  assert.deepEqual(saved.payload.group.summary, { fa: 'غزل', en: 'Ode' }, 'an omitted field is not an erased field');

  const clash = await updateGroup(env, spring.id, session, { rev: spring.revision, slug: 'winter' });
  assert.equal(clash.status, 409);
  assert.match(clash.payload.error, /name is already used/);
});

test('a group field is bounded and cleaned the way the panel promises', async () => {
  const { env } = createEnv();
  const session = await createSession(env);
  assert.match((await createGroup(env, session, { kind: 'collection', slug: 'winter', titleFa: '', titleEn: 'Winter' })).payload.error, /Persian title is required/);
  assert.equal((await createGroup(env, session, { kind: 'group', slug: 'winter', titleFa: 'ز', titleEn: 'Winter' })).status, 400,
    'only the two words the Owner uses are kinds');
  assert.equal((await createGroup(env, session, { kind: 'collection', slug: 'Winter', titleFa: 'ز', titleEn: 'Winter' })).status, 400);
  assert.match((await createGroup(env, session, { kind: 'collection', slug: 'winter', titleFa: 'x'.repeat(GROUP_TITLE_FA_MAX + 1), titleEn: 'Winter' })).payload.error, /Persian title is too long/);
  assert.match((await createGroup(env, session, { kind: 'collection', slug: 'winter', titleFa: 'زمستان', titleEn: 'y'.repeat(GROUP_TITLE_EN_MAX + 1) })).payload.error, /English title is too long/);
  assert.match((await createGroup(env, session, { kind: 'collection', slug: 'winter', titleFa: 'زمستان', titleEn: '<b>Winter</b>' })).payload.error, /must not contain markup/);
  assert.match((await createGroup(env, session, { kind: 'collection', slug: 'winter', titleFa: 'زمستان', titleEn: 'Winter', works: Array.from({ length: GROUP_WORKS_MAX + 1 }, (_, i) => 'grp-' + i) })).payload.error, /at most/);
  const cleaned = await createGroup(env, session, {
    kind: 'collection', slug: 'winter', titleFa: '  زمستان   سرد‌  ', titleEn: 'Winter‍  II'
  });
  assert.equal(cleaned.status, 201, JSON.stringify(cleaned.payload));
  assert.equal(cleaned.payload.group.title.fa, 'زمستان سرد‌', 'runs collapse, ends trim, ZWNJ survives');
  assert.equal((await createGroup(env, session, { kind: 'collection', slug: 'other', titleFa: 'د', titleEn: 'Other', nope: 1 })).status, 400,
    'an unknown field is refused rather than parked');
});

// ---------------------------------------------------------------- the reverse read

test('the membership index names the groups of each work, by kind, in one read', async () => {
  const { env } = createEnv();
  const session = await createSession(env);
  const work = await seedProduct(env, session);
  const loner = await seedProduct(env, session, { slug: 'unfiled-work' });
  const winter = (await createGroup(env, session, { kind: 'collection', slug: 'winter', titleFa: 'زمستان', titleEn: 'Winter', works: [work.id] })).payload.group;
  const oil = (await createGroup(env, session, { kind: 'category', slug: 'oil', titleFa: 'رنگ روغن', titleEn: 'Oil', works: [work.id] })).payload.group;

  const read = await readMemberships(env, session);
  assert.equal(read.status, 200);
  assert.equal(read.payload.available, true);
  assert.equal(read.payload.groups, 2);
  const entry = read.payload.memberships[work.id];
  assert.deepEqual(entry.map((item) => item.kind), ['collection', 'category'], 'collections first, then facets');
  assert.deepEqual(entry.map((item) => item.slug), ['winter', 'oil']);
  assert.deepEqual(entry[0].title, { fa: 'زمستان', en: 'Winter' });
  assert.equal(read.payload.memberships[loner.id], undefined, 'an unfiled work is absent, not listed as empty');
  assert.equal(read.payload.complete, true);

  const single = await readMemberships(env, session, '?product=' + work.id);
  assert.deepEqual(single.payload.collections.map((item) => item.slug), ['winter']);
  assert.deepEqual(single.payload.categories.map((item) => item.slug), ['oil']);
  assert.equal(single.payload.complete, true);
  const none = await readMemberships(env, session, '?product=' + loner.id);
  assert.deepEqual(none.payload.collections, []);
  assert.deepEqual(none.payload.categories, []);
  const missing = await readMemberships(env, session, '?product=nope');
  assert.deepEqual(missing.payload.collections, [], 'a work that does not exist simply has no groups');

  // The index follows the data, so the panel line cannot go stale after the Owner edits a group.
  assert.equal((await saveWorks(env, winter.id, session, { rev: winter.revision, works: [loner.id] })).status, 200);
  const after = await readMemberships(env, session);
  assert.deepEqual(after.payload.memberships[work.id].map((item) => item.slug), ['oil']);
  assert.deepEqual(after.payload.memberships[loner.id].map((item) => item.slug), ['winter']);
});

test('deleting a work leaves its groups standing, and deleting a group removes only its memberships', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const kept = await seedProduct(env, session, { slug: 'kept-work' });
  const gone = await seedProduct(env, session, { slug: 'gone-work' });
  const winter = (await createGroup(env, session, {
    kind: 'collection', slug: 'winter', titleFa: 'زمستان', titleEn: 'Winter', works: [kept.id, gone.id]
  })).payload.group;
  await setStatus(env, winter.id, session, { status: 'published', rev: winter.revision, confirm: true });

  assert.equal((await call('/api/admin/products/' + gone.id, env, { method: 'DELETE', session })).status, 200,
    'a membership is not a money record, so the catalogue keeps its own delete rule');
  const afterWork = await readGroup(env, winter.id, session);
  assert.equal(afterWork.payload.group.workCount, 1);
  assert.deepEqual(afterWork.payload.works.map((work) => work.slug), ['kept-work']);
  assert.equal(afterWork.payload.group.status, 'published', 'losing a work does not unpublished a collection');

  const removed = await deleteGroupCall(env, winter.id, session, afterWork.payload.group.revision);
  assert.equal(removed.status, 200, JSON.stringify(removed.payload));
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM work_group_items').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM products').get().count, 1, 'a group delete touches no work');
  assert.ok(auditTuples(db).includes('group:group.delete'));
});

// ---------------------------------------------------------------- the studio connection

// Phase F2c: a collection block stores the group by slug, which is the one relation a group row cannot carry along with
// itself. Membership is a foreign key and follows renames and deletes for free; the document is text, so the only honest
// protection is to refuse the write while a page still names the group — and to say which page.
test('a group a studio page names cannot be renamed or deleted, and letting go of the page releases it', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const work = await seedProduct(env, session, { slug: 'kept-work' });
  const winter = (await createGroup(env, session, {
    kind: 'collection', slug: 'winter', titleFa: 'زمستان', titleEn: 'Winter', works: [work.id]
  })).payload.group;
  const created = await call('/api/admin/studio/pages', env, {
    method: 'POST', session,
    body: {
      slug: 'series', titleFa: 'مجموعه‌ها', titleEn: 'Series',
      doc: { version: 1, blocks: [{ id: 'b-col', type: 'collection', props: { title: 'زمستان', group: 'winter' } }] }
    }
  });
  assert.equal(created.status, 201, JSON.stringify(created.payload));
  const page = created.payload.page;

  const index = await call('/api/admin/studio/references', env, { session });
  assert.equal(index.status, 200);
  assert.equal(index.payload.available, true);
  assert.ok(index.payload.groups.winter, 'the scan that answers for works answers for groups in the same read');
  assert.deepEqual(index.payload.groups.winter.listingPages.map((entry) => entry.slug), ['series']);
  assert.equal(index.payload.groups.winter.publishedPages, 0, 'a draft page is not a live one');
  assert.equal(index.payload.groups.portrait, undefined, 'a group nothing names has no entry to consult');

  const renamed = await updateGroup(env, winter.id, session, {
    slug: 'winter-2', titleFa: 'زمستان', titleEn: 'Winter', rev: winter.revision
  });
  assert.equal(renamed.status, 409, JSON.stringify(renamed.payload));
  assert.match(renamed.payload.error, /Studio pages still name this group/);
  assert.match(renamed.payload.error, /series/, 'and the refusal names the page the owner has to edit');
  assert.deepEqual(db.prepare('SELECT slug FROM work_groups ORDER BY slug').all().map((row) => row.slug), ['winter'],
    'a refused rename stored nothing');

  const deleted = await deleteGroupCall(env, winter.id, session, winter.revision);
  assert.equal(deleted.status, 409, JSON.stringify(deleted.payload));
  assert.match(deleted.payload.error, /Studio pages still name this group/);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM work_groups').get().count, 1, 'nor did a refused delete');

  // The fields that do not touch the slug are not held hostage by the guard.
  const retitled = await updateGroup(env, winter.id, session, {
    slug: 'winter', titleFa: 'زمستان ۱۴۰۵', titleEn: 'Winter 1405', rev: winter.revision
  });
  assert.equal(retitled.status, 200, JSON.stringify(retitled.payload));

  await call('/api/admin/studio/pages/' + page.id, env, {
    method: 'PUT', session,
    body: { rev: page.rev, doc: { version: 1, blocks: [{ id: 'b-col', type: 'collection', props: { title: 'زمستان', group: '' } }] } }
  });
  const afterRelease = await updateGroup(env, winter.id, session, {
    slug: 'winter-2', titleFa: 'زمستان ۱۴۰۵', titleEn: 'Winter 1405', rev: retitled.payload.group.revision
  });
  assert.equal(afterRelease.status, 200, JSON.stringify(afterRelease.payload));
  assert.deepEqual(db.prepare('SELECT slug FROM work_groups ORDER BY slug').all().map((row) => row.slug), ['winter-2'],
    'the write goes through the moment no page names the group');
  const gone = await deleteGroupCall(env, winter.id, session, afterRelease.payload.group.revision);
  assert.equal(gone.status, 200, JSON.stringify(gone.payload));
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM products').get().count, 1, 'and the works survive their shelf');
});

test('a store without the studio migration still lets a group be renamed and deleted', async () => {
  // An absent studio is not an unread one. With no studio_pages table there is no document that could name the group,
  // so the guard that protects F2c has nothing to protect and must not become a second reason the surface is down.
  const { env } = createEnv({ withStudioMigration: false });
  const session = await createSession(env);
  const work = await seedProduct(env, session, { slug: 'kept-work' });
  const winter = (await createGroup(env, session, {
    kind: 'collection', slug: 'winter', titleFa: 'زمستان', titleEn: 'Winter', works: [work.id]
  })).payload.group;
  const index = await call('/api/admin/studio/references', env, { session });
  assert.equal(index.payload.available, false, 'the studio index says it is absent rather than empty');
  const renamed = await updateGroup(env, winter.id, session, {
    slug: 'winter-2', titleFa: 'زمستان', titleEn: 'Winter', rev: winter.revision
  });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.payload));
  const deleted = await deleteGroupCall(env, winter.id, session, renamed.payload.group.revision);
  assert.equal(deleted.status, 200, JSON.stringify(deleted.payload));
});



// ---------------------------------------------------------------- the fail-closed edges

test('a store without migration 0022 says the surface is unavailable instead of empty', async () => {
  const { env } = createEnv({ withGroupMigration: false });
  const session = await createSession(env);
  const read = await listGroups(env, session);
  assert.equal(read.status, 503);
  assert.match(read.payload.error, /0022_work_groups\.sql/);
  assert.equal((await createGroup(env, session, { kind: 'collection', slug: 'winter', titleFa: 'زمستان', titleEn: 'Winter' })).status, 503);
  const index = await readMemberships(env, session);
  assert.equal(index.status, 503);
  // The catalogue surface itself is untouched by an unapplied migration: a work can still be created, edited and read.
  const product = await seedProduct(env, session);
  assert.ok(product.id);
  assert.equal((await call('/api/admin/products', env, { session })).status, 200);
});

test('the group surface is admin-only, and an id that is not an id is a 404 not a query', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const created = await createGroup(env, session, { kind: 'collection', slug: 'winter', titleFa: 'زمستان', titleEn: 'Winter' });
  const before = db.prepare('SELECT COUNT(*) AS count FROM audit_log').get().count;
  assert.equal((await call('/api/admin/groups', env)).status, 401);
  assert.equal((await call('/api/admin/groups/memberships', env)).status, 401);
  assert.equal((await call('/api/admin/groups/' + created.payload.group.id, env, { method: 'POST', body: { works: [] }, session })).status, 405);
  assert.equal((await call('/api/admin/groups/..%2F..%2Fproducts', env, { session })).status, 404);
  assert.equal((await call('/api/admin/groups/' + created.payload.group.id + '/works', env, { method: 'GET', session })).status, 404);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM audit_log').get().count, before,
    'a read that lands nowhere writes nothing');
});

test('nothing about a group reaches a visitor, and no public route reads one', async () => {
  const { env } = createEnv();
  const session = await createSession(env);
  const work = await seedProduct(env, session);
  const winter = (await createGroup(env, session, {
    kind: 'collection', slug: 'winter', titleFa: 'زمستان', titleEn: 'Winter', works: [work.id]
  })).payload.group;
  await setStatus(env, winter.id, session, { status: 'published', rev: winter.revision, confirm: true });
  // A studio page is the one place a group is projected to a visitor, and only as a shelf of works. It travels the same
  // gate as the catalogue, so naming the group here cannot open a second way out.
  const page = await call('/api/admin/studio/pages', env, {
    method: 'POST', session,
    body: {
      slug: 'series', titleFa: 'مجموعه‌ها', titleEn: 'Series',
      doc: { version: 1, blocks: [{ id: 'b-col', type: 'collection', props: { title: 'زمستان', group: 'winter' } }] }
    }
  });
  assert.equal(page.status, 201, JSON.stringify(page.payload));

  for (const path of ['/api/public/groups', '/api/public/collections', '/api/public/categories', '/api/public/groups/winter']) {
    const response = await call(path, env);
    assert.equal(response.status, 404, path + ' is not a public read yet, and must not silently become one');
  }
  const site = await call('/api/public/site', env);
  assert.equal(site.status, 200);
  assert.equal(JSON.stringify(site.payload).includes('winter'), false, 'a published collection is invisible while the gate is closed');
  assert.equal(site.payload.catalogOpen, false);
  assert.equal(site.payload.products.length, 0, 'the product projection the group would reuse is still gated');
  assert.equal((await call('/api/public/studio/pages/series', env)).status, 404,
    'and the page that would carry the shelf is not served either');
});

// --- the shipped panel -------------------------------------------------------------------------------------------------
//
// The routes above decide what is true; this half decides whether the Owner can see it. Both halves are pinned in the
// shipped files because the panel is where a rule becomes visible, and a panel that paints a claim the server never
// made is the defect this phase has to avoid.

const adminJs = await readFile(new URL('../worker/_public/admin/admin.js', import.meta.url), 'utf8');
const adminHtml = await readFile(new URL('../worker/_public/admin/index.html', import.meta.url), 'utf8');
const adminCss = await readFile(new URL('../worker/_public/admin/admin.css', import.meta.url), 'utf8');

test('the group panel is one tab that serves both words and renders nothing as markup', () => {
  const nav = /<button class="nav-item"[^>]*id="nav-groups"[^>]*><span aria-hidden="true">[^<]*<\/span> مجموعه‌ها و دسته‌بندی‌ها<\/button>/.exec(adminHtml);
  assert.ok(nav, 'the sidebar carries one grouping tab labelled in Persian');
  for (const needle of ['type="button"', 'role="tab"', 'aria-controls="panel-groups"', 'aria-selected="false"', 'data-tab="groups"']) {
    assert.ok(nav[0].includes(needle), 'the grouping tab needs ' + needle);
  }
  assert.equal((adminHtml.match(/id="nav-groups"/g) || []).length, 1, 'one tab, not a pair of placeholders');
  assert.equal((adminHtml.match(/id="panel-groups"/g) || []).length, 1);
  assert.match(adminHtml, /<section class="page-panel" id="panel-groups" role="tabpanel" aria-labelledby="nav-groups" hidden>/);

  const panel = /<section class="page-panel" id="panel-groups"[\s\S]*?\n        <\/section>/.exec(adminHtml);
  assert.ok(panel, 'the grouping panel closes before the next section');
  const body = panel[0];
  assert.equal(/ on[a-z]+="/.test(body), false, 'the panel ships no inline event handler');
  assert.equal(/ style="/.test(body), false, 'the panel ships no inline style');
  assert.equal(/<script|<style/.test(body), false, 'and no script or style element, so the strict CSP needs no exception');
  assert.equal(/<form[^>]*method=/.test(body), false, 'the group form is never a plain document post');
  // A member is ordered, so it is a list; a table would say the order is a column the Owner could sort away.
  assert.match(body, /<ol class="group-works" id="group-work-list">/);
  assert.match(body, /<caption class="visually-hidden">[^<]*وضعیت و ترتیب[^<]*<\/caption>/, 'the table says what its columns mean');
  assert.match(body, /id="group-edit-card" hidden>/, 'the editor starts closed');

  for (const needle of ['group-summary', 'group-refresh', 'group-new', 'group-status', 'group-model-note', 'group-list-title',
    'group-search', 'group-kind-filter', 'group-status-filter', 'group-table-wrap', 'group-rows', 'group-empty',
    'group-empty-title', 'group-empty-note', 'group-edit-title', 'group-edit-sub', 'group-edit-status', 'group-edit-close',
    'group-form', 'group-kind', 'group-slug', 'group-title-fa', 'group-title-en', 'group-summary-fa', 'group-summary-en',
    'group-position', 'group-form-note', 'group-save', 'group-publish', 'group-delete', 'group-work-add', 'group-work-pick',
    'group-work-list', 'group-work-note', 'group-works-save']) {
    assert.ok(body.includes('id="' + needle + '"'), 'the panel needs ' + needle);
  }
  assert.equal((body.match(/id="group-work-add"/g) || []).length, 1, 'the picker select and its button cannot share an id');
  // The two names the phase refuses to give two tables are stated once, in the heading, with what each rule means.
  assert.match(body, /یک جدول با دو معنا/);
  assert.match(body, /هر اثر حداکثر یکی دارد/);
  assert.match(body, /هیچ قیمت، هیچ وضعیت نمایش و هیچ رکورد مالی اینجا تغییر نمی‌کند/);

  const sections = /var ADMIN_SECTIONS = \{[\s\S]*?\};/.exec(adminJs)[0];
  assert.match(sections, /products:[\s\S]*?media:[\s\S]*?groups:[\s\S]*?auction:/, 'the entry sits with the artwork group');
  assert.match(adminJs, /groups: \['آثار و فروش', 'مجموعه‌ها و دسته‌بندی‌ها'\]/);
  assert.match(adminJs, /if \(selectedName === 'groups'\) loadAdminGroups\(\);/, 'the list is read from the server when the tab opens');
  assert.match(adminJs, /initializeAdminGroupsPanel\(\);/, 'the panel binds its controls at boot');

  const initializer = /function initializeAdminGroupsPanel\(\) \{[\s\S]*?\n  \}/.exec(adminJs);
  assert.ok(initializer, 'the panel has its own initializer');
  const blockStart = adminJs.indexOf('// Phase F2 — collections and categories');
  const blockEnd = adminJs.indexOf(initializer[0]) + initializer[0].length;
  assert.ok(blockStart > 0 && blockEnd > blockStart, 'the panel code lives in one contiguous block of admin.js');
  const block = adminJs.slice(blockStart, blockEnd);
  assert.equal(/innerHTML|insertAdjacentHTML|document\.write|localStorage|sessionStorage|indexedDB/.test(block), false,
    'every server value reaches the document as text and no group state lives in browser storage');
  assert.equal(/ on[a-z]+ ?=|\.style\./.test(block), false, 'the panel sets no inline handler or style from script');

  // Every control the document declares is bound, and every element the script reaches for exists.
  const controls = [...body.matchAll(/<(button|input|select|textarea|form|tbody|ol)[^>]*id="([^"]+)"/g)].map((match) => match[2]);
  assert.ok(controls.length >= 20, 'the panel is built from real controls: ' + controls.length);
  const reached = new Set([...adminJs.matchAll(/groupEl\('([^']+)'\)/g)].map((match) => match[1]));
  const declared = new Set([...body.matchAll(/id="([^"]+)"/g)].map((match) => match[1]));
  for (const id of controls) assert.ok(reached.has(id) || adminJs.includes("'" + id + "'"), '#' + id + ' is a control no script ever binds');
  for (const id of reached) assert.ok(declared.has(id), 'admin.js reaches for #' + id + ', which the panel does not have');
  assert.equal(/getElementById\('group-/.test(block), false, 'the block goes through groupEl so a missing node stays a no-op');

  // The catalogue side of the same fact: one index read, a row line, a detail pair, and a delete sentence.
  assert.match(adminJs, /adminProductsRequest = null;\s*loadGroupMemberships\(\);\s*return loadStudioReferences\(\);/,
    'the membership index rides with the catalogue list instead of asking per row');
  assert.match(adminJs, /filed\.className = 'product-group-usage'/);
  assert.match(adminJs, /filed\.textContent = groupUsageLine\(product\)/);
  assert.match(adminJs, /\['قفسه‌بندی آثار', groupUsageLine\(product\) \|\| 'خوانده نشد'\]/,
    'the detail says unread when the index was not read');
  assert.match(adminJs, /groupDeleteSentence\(product\)\)\) return;/, 'the delete confirmation names the shelves');
  assert.equal((adminJs.match(/forgetGroupMemberships\(\);/g) || []).length, 3,
    'every write path drops the cached index rather than patching it');

  const rules = adminCss.split(/\r?\n/).filter((line) => line.startsWith('#panel-groups'));
  assert.ok(rules.length > 25, 'the panel has its own rules: ' + rules.length);
  assert.equal(rules.every((line) => (line.match(/\{/g) || []).length === 1 && (line.match(/\}/g) || []).length === 1), true,
    'every grouping rule is a single complete line');
  assert.match(adminCss, /#panel-products \.product-group-usage\{/);
  assert.equal(/#panel-groups[^{]*\{[^}]*(?:url\(|position:absolute)/.test(adminCss), false, 'no grouping rule loads a resource');
  const narrow = adminCss.split(/\r?\n/).filter((line) => line.includes('@media') && line.includes('#panel-groups'));
  assert.equal(narrow.length, 1, 'the narrow-viewport block is one closed line');
  assert.equal((narrow[0].match(/\{/g) || []).length, (narrow[0].match(/\}/g) || []).length, 'and stays balanced');
});

// The harness below runs the shipped script against a scripted server of the routes above. Nothing talks to a Worker,
// a database or a network; the fixtures are fictional, and the point is the ordering: which reads a click costs, and
// whether the panel shows what came back or what the form asked for.

const GROUP_PANEL_IDS = [
  'panel-groups', 'group-summary', 'group-refresh', 'group-new', 'group-status', 'group-model-note',
  'group-search', 'group-kind-filter', 'group-status-filter', 'group-table-wrap', 'group-rows', 'group-empty',
  'group-empty-title', 'group-empty-note', 'group-edit-card', 'group-edit-title', 'group-edit-sub',
  'group-edit-status', 'group-edit-close', 'group-form', 'group-kind', 'group-slug', 'group-title-fa',
  'group-title-en', 'group-summary-fa', 'group-summary-en', 'group-position', 'group-form-note', 'group-save',
  'group-publish', 'group-delete', 'group-work-add', 'group-work-pick', 'group-work-list', 'group-work-note',
  'group-works-save', 'nav-groups', 'product-rows', 'product-count', 'products-empty'
];

function groupNode(id, extra = {}) {
  const node = {
    id,
    isRoot: true,
    value: '',
    hidden: false,
    disabled: false,
    className: '',
    dir: '',
    type: '',
    parentNode: null,
    children: [],
    dataset: {},
    attributes: {},
    handlers: {},
    classes: {},
    _text: '',
    classList: {
      toggle(name, force) { node.classes[name] = force === undefined ? !node.classes[name] : Boolean(force); },
      add(name) { node.classes[name] = true; },
      remove(name) { delete node.classes[name]; }
    },
    addEventListener(name, handler) { node.handlers[name] = handler; },
    setAttribute(name, value) { node.attributes[name] = value; },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(node.attributes, name) ? node.attributes[name] : null; },
    appendChild(child) { child.parentNode = node; node.children.push(child); return child; },
    removeChild(child) {
      const index = node.children.indexOf(child);
      if (index >= 0) node.children.splice(index, 1);
      child.parentNode = null;
      return child;
    },
    focus() {},
    scrollIntoView() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    remove() { if (node.parentNode) node.parentNode.removeChild(node); },
    closest() { return null; }
  };
  // Setting textContent replaces every child in the real DOM, which is how the panel clears a tbody before a re-render.
  // Without the replacement here, a re-render would stack rows on top of the ones it was meant to replace.
  Object.defineProperty(node, 'textContent', {
    get() { return node._text; },
    set(value) {
      node.children.forEach((child) => { child.parentNode = null; });
      node.children.length = 0;
      node._text = String(value === undefined || value === null ? '' : value);
    },
    configurable: true
  });
  return Object.assign(node, extra);
}

function groupTreeText(node) {
  let text = String(node.textContent || '') + (typeof node.value === 'string' ? ' ' + node.value : '');
  node.children.forEach((child) => { text += ' ' + groupTreeText(child); });
  return text;
}

function groupPanel(options = {}) {
  const fa = new Intl.NumberFormat('fa-IR');
  const catalog = [
    { id: 'p1', title: 'Glasses', slug: 'glasses', status: 'open', hidden: false, basePriceToman: 1200, entryFeeToman: 300 },
    { id: 'p2', title: 'Watch', slug: 'watch', status: 'draft', hidden: true, basePriceToman: 2400, entryFeeToman: 0 },
    { id: 'p3', title: 'Vase', slug: 'vase', status: 'ended', hidden: false, basePriceToman: 900, entryFeeToman: 100 }
  ];
  const visibleToVisitor = (productId) => {
    const product = catalog.filter((entry) => entry.id === productId)[0];
    return Boolean(product) && !product.hidden && (product.status === 'open' || product.status === 'ended');
  };
  const truth = {
    groups: [
      { id: 'grp-winter', kind: 'collection', slug: 'winter', title: { fa: 'زمستان', en: 'Winter' }, summary: { fa: '', en: '' },
        status: 'published', position: 0, revision: 4, createdAt: 10, updatedAt: 20 },
      { id: 'grp-portrait', kind: 'category', slug: 'portrait', title: { fa: 'پرتره', en: 'Portrait' }, summary: { fa: '', en: '' },
        status: 'draft', position: 1, revision: 1, createdAt: 10, updatedAt: 10 },
      { id: 'grp-still', kind: 'category', slug: 'still', title: { fa: 'تصویر ثابت', en: 'Still Life' }, summary: { fa: '', en: '' },
        status: 'published', position: 2, revision: 2, createdAt: 12, updatedAt: 22 }
    ],
    items: { 'grp-winter': ['p1', 'p2'], 'grp-portrait': [], 'grp-still': ['p3'] }
  };
  const shape = (group) => {
    const ids = truth.items[group.id] || [];
    return { ...group, workCount: ids.length, visibleCount: ids.filter(visibleToVisitor).length };
  };
  const find = (id) => truth.groups.filter((group) => group.id === id)[0];
  const detail = (id) => {
    const group = find(id);
    if (!group) return null;
    return {
      group: shape(group),
      works: (truth.items[id] || []).map((productId, index) => {
        const product = catalog.filter((entry) => entry.id === productId)[0] || {};
        return {
          productId, slug: product.slug, title: product.title, status: product.status, hidden: Boolean(product.hidden),
          visibleToVisitor: visibleToVisitor(productId), position: index
        };
      })
    };
  };

  const elements = Object.create(null);
  GROUP_PANEL_IDS.forEach((id) => { elements[id] = groupNode(id); });
  const tab = groupNode('nav-groups', {
    attributes: { 'data-tab': 'groups', 'aria-controls': 'panel-groups', 'aria-selected': 'true' }
  });
  const document = {
    readyState: 'complete',
    getElementById(id) { return elements[id] || null; },
    createElement(tag) { return groupNode(tag, { isRoot: false }); },
    querySelector() { return null; },
    querySelectorAll(selector) { return selector === '[data-tab][aria-controls]' ? [tab] : []; },
    addEventListener() {}
  };
  const ok = (data) => ({ status: 200, ok: true, json: async () => data });
  const refused = (status, error) => ({ status, ok: false, json: async () => ({ error }) });
  const calls = { urls: [], confirms: [], works: [], status: [], creates: [], updates: [], deletes: [] };
  const state = { confirmAnswer: true, staleOnce: false, noChange: false };
  const fetchImpl = (url, init) => {
    const method = ((init && init.method) || 'GET').toUpperCase();
    const body = init && init.body ? JSON.parse(init.body) : null;
    calls.urls.push(method + ' ' + url);
    if (url === '/api/auth/me') return Promise.resolve(ok({ authenticated: true, csrfToken: 'csrf-group-panel' }));
    if (url === '/api/admin/products') return Promise.resolve(ok({ products: catalog.map((entry) => ({ ...entry })) }));
    if (url === '/api/admin/studio/references') return Promise.resolve(ok(options.studioRefs || { available: false }));
    if (options.missing) {
      return Promise.resolve(refused(503, 'Work group tables are missing: migration 0022_work_groups.sql has not been applied'));
    }
    if (method === 'GET' && /^\/api\/admin\/groups$/.test(url.split('?')[0])) {
      const query = new URLSearchParams(url.includes('?') ? url.slice(url.indexOf('?') + 1) : '');
      let groups = truth.groups.map(shape);
      const kind = query.get('kind');
      if (kind === 'collection' || kind === 'category') groups = groups.filter((group) => group.kind === kind);
      const status = query.get('status');
      if (status === 'draft' || status === 'published') groups = groups.filter((group) => group.status === status);
      const needle = (query.get('q') || '').trim();
      if (needle) {
        groups = groups.filter((group) => group.slug.includes(needle)
          || String(group.title.fa || '').includes(needle) || String(group.title.en || '').includes(needle));
      }
      return Promise.resolve(ok({
        groups, kinds: ['collection', 'category'], statuses: ['draft', 'published'],
        maxWorks: options.maxWorks || 100, listMax: 200
      }));
    }
    if (method === 'GET' && url === '/api/admin/groups/memberships') {
      const memberships = {};
      truth.groups.forEach((group) => {
        (truth.items[group.id] || []).forEach((productId) => {
          memberships[productId] = (memberships[productId] || []).concat([{
            id: group.id, kind: group.kind, slug: group.slug, title: { ...group.title }, status: group.status, position: group.position
          }]);
        });
      });
      return Promise.resolve(ok({ available: true, rows: 2, groups: truth.groups.length, complete: true, memberships }));
    }
    if (method === 'POST' && url === '/api/admin/groups') {
      calls.creates.push(body);
      if (state.staleOnce) return Promise.resolve(refused(409, 'Work group revision changed since it was read'));
      const id = 'grp-new';
      truth.groups.push({
        id, kind: body.kind, slug: body.slug, title: { fa: body.titleFa, en: body.titleEn },
        summary: { fa: body.summaryFa || '', en: body.summaryEn || '' }, status: 'draft',
        position: Number(body.position) || 0, revision: 1, createdAt: 30, updatedAt: 30
      });
      truth.items[id] = (body.works || []).slice();
      return Promise.resolve({ status: 201, ok: true, json: async () => detail(id) });
    }
    const groupMatch = /^\/api\/admin\/groups\/([A-Za-z0-9_-]+)$/.exec(url.split('?')[0]);
    if (groupMatch) {
      const group = find(groupMatch[1]);
      if (!group) return Promise.resolve(refused(404, 'Work group not found'));
      if (method === 'GET') return Promise.resolve(ok(detail(group.id)));
      if (method === 'PUT') {
        calls.updates.push(body);
        if (state.staleOnce || body.rev !== group.revision) {
          return Promise.resolve(refused(409, 'Work group revision changed since it was read'));
        }
        group.slug = body.slug;
        group.title = { fa: body.titleFa, en: body.titleEn };
        group.summary = { fa: body.summaryFa || '', en: body.summaryEn || '' };
        group.position = Number(body.position) || 0;
        group.revision += 1;
        group.updatedAt += 1;
        return Promise.resolve(ok({ group: shape(group) }));
      }
      if (method === 'DELETE') {
        calls.deletes.push(url);
        const rev = Number(new URLSearchParams(url.includes('?') ? url.slice(url.indexOf('?') + 1) : '').get('rev'));
        if (rev !== group.revision) return Promise.resolve(refused(409, 'Work group revision changed since it was read'));
        truth.groups = truth.groups.filter((entry) => entry.id !== group.id);
        delete truth.items[group.id];
        return Promise.resolve(ok({ ok: true, group: shape(group) }));
      }
    }
    const statusMatch = /^\/api\/admin\/groups\/([A-Za-z0-9_-]+)\/status$/.exec(url);
    if (statusMatch && method === 'POST') {
      calls.status.push(body);
      const group = find(statusMatch[1]);
      if (body.rev !== group.revision) return Promise.resolve(refused(409, 'Work group revision changed since it was read'));
      const changed = state.noChange ? false : group.status !== body.status;
      if (changed) {
        group.status = body.status;
        group.revision += 1;
        group.updatedAt += 1;
      }
      return Promise.resolve(ok({ group: shape(group), changed }));
    }
    const worksMatch = /^\/api\/admin\/groups\/([A-Za-z0-9_-]+)\/works$/.exec(url);
    if (worksMatch && method === 'PUT') {
      calls.works.push(body);
      const group = find(worksMatch[1]);
      if (body.rev !== group.revision) return Promise.resolve(refused(409, 'Work group revision changed since it was read'));
      const changed = state.noChange ? false : (truth.items[group.id] || []).join(',') !== (body.works || []).join(',');
      if (!state.noChange) {
        truth.items[group.id] = (body.works || []).slice();
        group.revision += 1;
        group.updatedAt += 1;
      }
      return Promise.resolve(ok({ ...detail(group.id), changed }));
    }
    throw new Error('unexpected group panel fetch: ' + method + ' ' + url);
  };
  const window = {
    fetch: fetchImpl,
    setTimeout,
    clearTimeout,
    location: { replace() {} },
    console,
    confirm(message) { calls.confirms.push(message); return state.confirmAnswer; },
    addEventListener() {}
  };
  vm.runInNewContext(adminJs, {
    window, document, fetch: fetchImpl, Promise, Intl, Date, Number, String, Object, Array, Boolean, Error,
    URLSearchParams, setTimeout, clearTimeout, console, isFinite, isNaN, encodeURIComponent
  });

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const rows = () => elements['group-rows'].children;
  const cell = (row, index) => (rows()[row] && rows()[row].children[index] ? groupTreeText(rows()[row].children[index]).trim() : '');
  const descend = (node, out = []) => {
    out.push(node);
    node.children.forEach((child) => descend(child, out));
    return out;
  };
  const rowAction = (id) => descend(elements['group-rows'])
    .filter((node) => node.dataset && node.dataset.groupId === id)[0] || null;
  const workAction = (productId, action) => descend(elements['group-work-list'])
    .filter((node) => node.dataset && node.dataset.workId === productId && node.dataset.workAction === action)[0] || null;
  return {
    truth,
    calls,
    state,
    settle,
    wait,
    el: (id) => elements[id],
    text: (id) => groupTreeText(elements[id]).trim(),
    raw: (id) => (elements[id] ? elements[id].textContent : ''),
    rows,
    cell,
    workItems: () => elements['group-work-list'].children.map((li) => groupTreeText(li).trim()),
    openGroup(id) {
      const button = rowAction(id);
      if (!button) throw new Error('no open control for ' + id);
      elements['group-rows'].handlers.click({ target: { closest: () => button } });
    },
    clickWork(productId, action) {
      const button = workAction(productId, action);
      if (!button) throw new Error('no ' + action + ' control for ' + productId);
      elements['group-work-list'].handlers.click({ target: { closest: () => button } });
    },
    stored(productId) { return (truth.items[productId] || []).slice(); },
    urls(method) {
      return calls.urls.filter((entry) => (method ? entry.startsWith(method + ' ') : true))
        .map((entry) => entry.slice(entry.indexOf(' ') + 1));
    }
  };
}

test('the panel lists the groups it was read, counts them in Persian, and filters them where they are stored', async () => {
  const panel = groupPanel();
  await panel.settle();
  await panel.settle();

  assert.deepEqual(panel.urls(), ['/api/auth/me', '/api/admin/groups', '/api/admin/studio/references'],
    'opening the tab costs one list read plus the studio index the catalogue already shares, and nothing else');
  assert.equal(panel.rows().length, 3, 'every stored group is on screen');
  assert.match(panel.cell(0, 0), /زمستان/, 'the name cell leads with the Persian title');
  assert.match(panel.cell(0, 0), /winter/, 'and carries the link id and the English name beside it');
  assert.equal(panel.cell(0, 1), 'مجموعه', 'the kind pill uses the two words the model actually has');
  assert.equal(panel.cell(1, 1), 'دسته‌بندی');
  assert.match(panel.cell(0, 2), /۲ \/ ۱/, 'the counts arrive as total and visitor-visible, never merged');
  assert.match(panel.cell(0, 2), /بعضی آثار برای بازدیدکننده نیست/, 'and a collection holding a hidden work says so');
  assert.match(panel.cell(0, 3), /منتشرشده/, 'the status cell carries the state and the revision the next write must name');
  assert.match(panel.cell(0, 3), /نسخه ۴/);
  assert.match(panel.raw('group-summary'), /^۱ مجموعه و ۲ دسته · ۲ منتشرشده$/);
  assert.equal(panel.raw('group-status'), '۳ گروه خوانده شد.');
  assert.match(panel.raw('group-model-note'), /نوع یک گروه پس از ساخت عوض نمی‌شود/, 'the rule the database enforces is stated before the form');
  assert.equal(panel.el('group-empty').hidden, true, 'a table with rows hides the empty state');

  const kind = panel.el('group-kind-filter');
  const beforeFilter = panel.calls.urls.length;
  kind.value = 'collection';
  kind.handlers.change();
  await panel.settle();
  // Scoped to the reads this action caused, because the studio index the rows name is re-read alongside a list read
  // while it says nothing (an unavailable store is never cached).
  assert.deepEqual(panel.calls.urls.slice(beforeFilter), ['GET /api/admin/groups?kind=collection', 'GET /api/admin/studio/references'],
    'a filter is one query to the server, not a client-side hide of rows already in hand');
  assert.equal(panel.rows().length, 1, 'and the table shows only what that read returned');
  assert.match(panel.raw('group-summary'), /^در این خواندن: /, 'the summary admits it counted a narrowed reading');

  const search = panel.el('group-search');
  const beforeKeys = panel.calls.urls.length;
  search.value = 'ز';
  search.handlers.input();
  search.value = 'زم';
  search.handlers.input();
  search.value = 'زمستان';
  search.handlers.input();
  assert.equal(panel.calls.urls.length, beforeKeys, 'a keystroke costs no request');
  await panel.wait(400);
  const pauseCalls = panel.calls.urls.slice(beforeKeys);
  assert.deepEqual(pauseCalls.filter((entry) => /\/api\/admin\/groups/.test(entry)),
    ['GET /api/admin/groups?q=' + encodeURIComponent('زمستان') + '&kind=collection'],
    'and the settled pause costs exactly one group query, with both conditions in it');
  assert.equal(pauseCalls.length, 2, 'plus the studio index that every list read re-answers, and nothing else');

  search.value = '';
  search.handlers.input();
  kind.value = '';
  kind.handlers.change();
  await panel.wait(400);
  await panel.settle();
  assert.equal(panel.rows().length, 3, 'clearing the filters is another server read, not a cached reveal');
});

test('the group editor arranges locally, then shows what the server read back', async () => {
  const panel = groupPanel();
  await panel.settle();
  await panel.settle();
  panel.openGroup('grp-winter');
  for (let i = 0; i < 4; i += 1) await panel.settle();

  assert.equal(panel.el('group-edit-card').hidden, false, 'the editor opens in place');
  assert.equal(panel.raw('group-edit-title'), 'ویرایش «زمستان»');
  assert.equal(panel.raw('group-edit-sub'), 'winter · مجموعه · نسخه ۴ · منتشرشده',
    'the heading states the stored slug, kind, revision and status rather than what a list row implied');
  assert.equal(panel.el('group-slug').value, 'winter', 'the form is filled from the detail read');
  assert.equal(panel.el('group-kind').disabled, true, 'a saved group cannot change kind, and says so by disabling the choice');
  assert.equal(panel.raw('group-publish'), 'برداشتن از فهرست', 'the one button says which way the state will move');
  assert.deepEqual(panel.workItems().map((line) => line.split(' ')[0]), ['Glasses', 'Watch'], 'the members are listed in the stored order');
  assert.equal(panel.el('group-works-save').disabled, true, 'with nothing changed there is nothing to save');
  assert.match(panel.raw('group-work-note'), /همان چیزی است که در پایگاه داده ثبت است/);
  assert.equal(panel.urls('GET').filter((url) => url === '/api/admin/products').length, 1,
    'the picker borrows the catalogue read instead of issuing a third one');

  panel.el('group-work-add').value = 'p3';
  panel.el('group-work-add').handlers.change();
  panel.el('group-work-pick').handlers.click();
  assert.equal(panel.workItems().length, 3, 'a picked work joins the end of the arrangement');
  assert.equal(panel.calls.works.length, 0, 'and costs no write until the Owner saves');
  assert.equal(panel.el('group-works-save').disabled, false);
  assert.match(panel.raw('group-work-note'), /هنوز ذخیره نشده است/);
  assert.match(panel.workItems()[2], /Vase/, 'the row names the work from the catalogue, not by its id');

  panel.clickWork('p2', 'up');
  assert.match(panel.workItems()[0], /Watch/, 'and a move reorders the arrangement locally, still unwritten');
  assert.match(panel.workItems()[1], /Glasses/);
  panel.clickWork('p1', 'remove');
  assert.equal(panel.workItems().length, 2, 'removal takes it out of this group only');
  assert.equal(panel.workItems().map((line) => line.split(' ')[0]).join(','), 'Watch,Vase');

  const beforeSave = panel.calls.urls.length;
  panel.el('group-works-save').handlers.click();
  for (let i = 0; i < 6; i += 1) await panel.settle();
  assert.deepEqual(panel.calls.works, [{ works: ['p2', 'p3'], rev: 4 }],
    'the membership is one whole-set replace carrying the revision this panel read, never a per-row add');
  assert.deepEqual(panel.calls.urls.slice(beforeSave), [
    'PUT /api/admin/groups/grp-winter/works',
    'GET /api/admin/groups',
    'GET /api/admin/groups/memberships',
    'GET /api/admin/studio/references',
    'GET /api/admin/groups/grp-winter'
  ], 'the write ends by re-reading the list, the index the artwork rows share, the studio index the rows name, and the group the editor holds');
  assert.match(panel.raw('group-edit-status'), /آثار گروه ذخیره شد و ترتیب از سرور خوانده شد/);
  assert.match(panel.raw('group-edit-sub'), /نسخه ۵/, 'and the revision shown is the one the server is now on');
  assert.equal(panel.truth.groups[0].revision, 5, 'the panel did not invent that number');
  assert.equal(panel.el('group-works-save').disabled, true, 'a settled arrangement offers no second save');

  panel.el('group-slug').value = 'زمستان!';
  const beforeBad = panel.calls.urls.length;
  panel.el('group-form').handlers.submit({ preventDefault() {} });
  await panel.settle();
  assert.equal(panel.calls.urls.length, beforeBad, 'a slug the store would refuse never leaves the browser');
  assert.match(panel.raw('group-edit-status'), /فقط حرف کوچک لاتین/, 'and the reason is the one the store would give');

  panel.truth.groups[0].revision = 9;
  panel.el('group-slug').value = 'winter';
  panel.el('group-title-fa').value = 'زمستان ۲';
  panel.el('group-title-fa').handlers.input();
  panel.el('group-form').handlers.submit({ preventDefault() {} });
  for (let i = 0; i < 4; i += 1) await panel.settle();
  assert.equal(panel.calls.updates.length, 1, 'the stale save was sent once');
  assert.match(panel.raw('group-edit-status'), /پس از بارگذاری این پنل عوض شده است/, 'and came back in Persian as a collision');
  assert.match(panel.raw('group-edit-status'), /تازه‌سازی/, 'naming the way out of it');
  assert.equal(panel.el('group-title-fa').value, 'زمستان ۲', 'the form keeps what the Owner typed instead of wiping it');
  assert.equal(panel.truth.groups[0].title.fa, 'زمستان', 'and the stored row is untouched');
  panel.truth.groups[0].revision = 5; // the Owner presses «تازه‌سازی»: the row is back where this panel stands.

  panel.el('group-publish').handlers.click();
  assert.match(panel.calls.confirms.at(-1), /انتشار این گروه برداشته شود؟/, 'a status change is confirmed first');
  assert.match(panel.calls.confirms.at(-1), /فقط این قفسه/);
  for (let i = 0; i < 6; i += 1) await panel.settle();
  assert.deepEqual(panel.calls.status, [{ status: 'draft', rev: 5, confirm: true }],
    'the confirmed change carries the revision this panel holds, so a moved row collides instead of winning');
  assert.equal(panel.truth.groups[0].status, 'draft', 'the server moved it');
  assert.equal(panel.raw('group-edit-title'), 'ویرایش «زمستان»', 'and the editor re-read the group it wrote');
  assert.equal(panel.raw('group-publish'), 'انتشار', 'the button now names the opposite move');
  assert.equal(panel.rows().length, 3, 'the list came back from the server too');

  panel.truth.groups[0].status = 'published';
  panel.el('group-publish').handlers.click();
  for (let i = 0; i < 6; i += 1) await panel.settle();
  assert.equal(panel.calls.status.length, 2);
  assert.equal(panel.calls.status[1].status, 'published');
  assert.match(panel.raw('group-edit-status'), /چیزی تغییر نکرد/,
    'a repeat of the state the group already had is reported as nothing happening, not as a decision');

  panel.state.confirmAnswer = false;
  panel.el('group-delete').handlers.click();
  await panel.settle();
  assert.equal(panel.calls.deletes.length, 0, 'a declined confirmation sends nothing');
  panel.state.confirmAnswer = true;
  panel.el('group-delete').handlers.click();
  assert.match(panel.calls.confirms.at(-1), /۲ اثر در این گروه است/, 'the confirmation counts the members that will leave it');
  assert.match(panel.calls.confirms.at(-1), /هیچ‌کدام حذف نمی‌شوند/, 'and says plainly that no work is deleted with it');
  for (let i = 0; i < 6; i += 1) await panel.settle();
  assert.match(panel.calls.deletes.at(-1), /\/api\/admin\/groups\/grp-winter\?rev=6$/, 'the delete carries the revision the panel last read');
  assert.equal(panel.el('group-edit-card').hidden, true, 'the editor closes with the row it described');
  assert.equal(panel.rows().length, 2, 'and the table shows the list after the delete');
  assert.equal(panel.raw('group-status'), 'گروه حذف شد.');
  assert.equal(panel.truth.groups.length, 2, 'the scripted store really lost the group');
  assert.equal(panel.truth.items['grp-winter'], undefined, 'with its memberships');
});

test('a store without migration 0022 leaves the panel unable to describe the library at all', async () => {
  const panel = groupPanel({ missing: true });
  await panel.settle();
  await panel.settle();

  assert.match(panel.raw('group-status'), /مهاجرت 0022_work_groups\.sql/, 'the read names the migration it needs');
  assert.equal(panel.el('group-status').classes['is-error'], true, 'and is stated as an error, not as news');
  assert.equal(panel.el('group-table-wrap').hidden, true, 'no table is drawn');
  assert.equal(panel.el('group-empty').hidden, true, 'and the empty state stays hidden: an unread library is not an empty one');
  assert.equal(panel.raw('group-summary'), 'خوانده نشده');
  assert.equal(panel.raw('group-model-note'), 'تا وقتی فهرست گروه‌ها خوانده نشود، چیزی دربارهٔ نوع‌ها یا قاعدهٔ آن‌ها گفته نمی‌شود.');
  assert.equal(panel.el('group-new').disabled, true, 'nothing can be written into a library this panel cannot read');
  assert.deepEqual(panel.urls(), ['/api/auth/me', '/api/admin/groups'], 'and the failed read is not retried behind the Owner');
});

test('the picker cap and the one-category rule are stated before the write, from the server limits', async () => {
  const panel = groupPanel({ maxWorks: 2 });
  await panel.settle();
  await panel.settle();
  panel.openGroup('grp-winter');
  for (let i = 0; i < 4; i += 1) await panel.settle();
  assert.match(panel.raw('group-work-note'), /سقف ۲\)/, 'the note quotes the limit the list read carried');

  panel.el('group-work-add').value = 'p3';
  panel.el('group-work-add').handlers.change();
  panel.el('group-work-pick').handlers.click();
  assert.equal(panel.workItems().length, 2, 'a third member is refused in the panel');
  assert.match(panel.raw('group-work-note'), /سقف یک گروه ۲ اثر است/);
  assert.equal(panel.calls.works.length, 0, 'and nothing was sent');

  panel.openGroup('grp-portrait');
  for (let i = 0; i < 4; i += 1) await panel.settle();
  assert.equal(panel.el('group-kind').value, 'category', 'the stored kind is what the form shows, not the default');
  assert.equal(panel.workItems().length, 0);
  assert.match(panel.raw('group-work-note'), /هیچ اثری در این چیدمان نیست/, 'an empty category is stated as empty');

  panel.el('group-work-add').value = 'p3';
  panel.el('group-work-add').handlers.change();
  panel.el('group-work-pick').handlers.click();
  assert.equal(panel.workItems().length, 0, 'a work that already carries a category cannot be filed into a second one');
  assert.match(panel.raw('group-work-note'), /این اثر دستهٔ «تصویر ثابت» را دارد/,
    'and the panel names the category it collides with, from the same index the artwork rows read');
  assert.match(panel.raw('group-work-note'), /اول از همان دسته برداشته شود/, 'with the way to resolve it');
  assert.equal(panel.calls.works.length, 0, 'the refusal never reaches the server as a write');

  panel.el('group-work-add').value = 'p1';
  panel.el('group-work-add').handlers.change();
  panel.el('group-work-pick').handlers.click();
  assert.equal(panel.workItems().length, 1, 'a work with no category at all is accepted into the arrangement');
  assert.match(panel.workItems()[0], /Glasses/);
});

test('a group the studio names is shown as named, and the panel refuses to strand it', async () => {
  const panel = groupPanel({
    studioRefs: {
      available: true,
      works: {},
      groups: {
        winter: { listingPages: [{ id: 'sp-1', slug: 'series', status: 'published', rev: 3 }], publishedPages: 1 },
        still: { listingPages: [{ id: 'sp-2', slug: 'old-page', status: 'draft', rev: 1 }], publishedPages: 0 }
      },
      pages: 2, scanned: 2, complete: true
    }
  });
  await panel.settle();
  await panel.settle();

  assert.match(panel.cell(0, 0), /۱ صفحهٔ استودیو: series/, 'the row says which page holds this group');
  assert.match(panel.cell(0, 0), /زنده در ۱/, 'and that the page is live, which is what makes stranding it visible');
  assert.match(panel.cell(2, 0), /۱ صفحهٔ استودیو: old-page/);
  assert.equal(/زنده/.test(panel.cell(2, 0)), false, 'a draft page is not reported as live');
  assert.match(panel.cell(1, 0), /بدون استفاده در استودیو/, 'and the absence is stated, because it is what makes a rename safe');

  panel.openGroup('grp-winter');
  for (let i = 0; i < 4; i += 1) await panel.settle();
  const beforeRename = panel.calls.urls.length;
  panel.el('group-slug').value = 'winter-2';
  panel.el('group-title-fa').value = 'زمستان ۱۴۰۵';
  panel.el('group-form').handlers.submit({ preventDefault() {} });
  await panel.settle();
  assert.equal(panel.calls.updates.length, 0, 'a rename that would strand a page never leaves the browser');
  assert.equal(panel.calls.urls.length, beforeRename, 'nor does it cost a request');
  assert.match(panel.raw('group-edit-status'), /صفحهٔ استودیو این گروه را نام می‌برد: series/);
  assert.match(panel.raw('group-edit-status'), /اول نام را در همان صفحه‌ها عوض کنید/, 'with the step that unlocks it');
  assert.equal(panel.truth.groups[0].slug, 'winter', 'and the stored row is untouched');

  panel.el('group-delete').handlers.click();
  assert.equal(panel.calls.deletes.length, 0, 'the same page blocks a delete');
  assert.equal(panel.calls.confirms.length, 0, 'and the owner is not asked to confirm something that cannot happen');
  assert.match(panel.raw('group-edit-status'), /حذف ممکن نیست/);

  // An unrelated save of the same row is not blocked: only the slug can strand a document.
  panel.el('group-slug').value = 'winter';
  panel.el('group-form').handlers.submit({ preventDefault() {} });
  for (let i = 0; i < 3; i += 1) await panel.settle();
  assert.equal(panel.calls.updates.length, 1, 'so the title edit goes through');

  const stillPanel = groupPanel({
    studioRefs: { available: true, works: {}, groups: {}, pages: 0, scanned: 300, complete: false }
  });
  await stillPanel.settle();
  await stillPanel.settle();
  assert.match(stillPanel.cell(0, 0), /بررسی استودیو کامل نشد/, 'a scan that stopped early is reported as incomplete');
  stillPanel.openGroup('grp-winter');
  for (let i = 0; i < 4; i += 1) await stillPanel.settle();
  stillPanel.el('group-slug').value = 'winter-2';
  stillPanel.el('group-form').handlers.submit({ preventDefault() {} });
  await stillPanel.settle();
  assert.equal(stillPanel.calls.updates.length, 0, 'and an incomplete scan is refused rather than guessed clear');
  assert.match(stillPanel.raw('group-edit-status'), /نمی‌توان مطمئن شد/);
});
