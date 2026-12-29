// Phase D: the design studio. What the owner is promised is narrow and checkable — a page document can be created,
// edited and previewed from the panel, saving a draft never changes what a visitor reads, publishing is one explicit
// confirmed action with a history that cannot be rewritten, and none of it opens the closed site, exposes a customer
// field, or adds a route a visitor could reach without a session.
//
// Local evidence only: in-memory SQLite built from the real store migrations, EMAIL_MODE=stub, no network, no
// provider, no deployed D1, no Cloudflare resource, no publish, no push.

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import worker from '../worker/src/index.js';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import { createSession } from '../worker/src/auth.js';
import {
  STUDIO_ARTWORK_KEYS, STUDIO_BLOCKS, STUDIO_DOC_MAX_BYTES, STUDIO_DOC_MAX_LENGTH, STUDIO_GROUPS,
  STUDIO_INTERNAL_LINKS, STUDIO_MAX_BLOCKS, STUDIO_PROTECTED_LINKS,
  STUDIO_RESERVED_SLUGS, STUDIO_SCHEMA_VERSION, cleanStudioLink, emptyStudioDoc, studioSchema, validateStudioDoc,
  validateStudioPageInput
} from '../worker/src/studio-schema.js';
import { STUDIO_STATUSES } from '../worker/src/studio-schema.js';

const root = 'https://zarbang.test';
const storeMigrationUrl = new URL('../worker/migrations/store/', import.meta.url);
const storeMigrationNames = (await readdir(storeMigrationUrl)).filter((name) => name.endsWith('.sql')).sort();
const storeMigrationSql = new Map(await Promise.all(storeMigrationNames.map(async (name) =>
  [name, await readFile(new URL(name, storeMigrationUrl), 'utf8')])));
const STUDIO_MIGRATION = '0019_studio_pages.sql';
const GROUP_MIGRATION = '0022_work_groups.sql';
assert.ok(storeMigrationNames.includes(STUDIO_MIGRATION), 'the studio migration must ship with the store set');

const PUBLIC_DIR = new URL('../worker/_public/', import.meta.url);
const ASSET_FILES = new Map([
  ['/studio/preview.html', 'studio/preview.html'], ['/studio/preview.css', 'studio/preview.css'],
  ['/studio/studio-blocks.css', 'studio/studio-blocks.css'], ['/studio/studio-render.js', 'studio/studio-render.js'],
  ['/studio/preview.js', 'studio/preview.js'],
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

// withStudioMigration=false reproduces the state every real database is in until the owner applies 0019 by itself.
function createEnv({ withStudioMigration = true, withGroupMigration = true } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of storeMigrationNames) {
    if (!withStudioMigration && name === STUDIO_MIGRATION) continue;
    if (!withGroupMigration && name === GROUP_MIGRATION) continue;
    db.exec(storeMigrationSql.get(name));
  }
  const env = {
    DB: createSqliteD1(db),
    HASH_KEY: 'studio-test-key-0123456789abcdef',
    CUSTOMER_PASSWORD_PEPPER: 'studio-test-pepper-0123456789abcdefg',
    PUBLIC_ORIGIN: root,
    ENVIRONMENT: 'local',
    CREDENTIAL_KEYS_JSON: JSON.stringify({ v1: randomBytes(32).toString('base64') }),
    ENCRYPTION_KEY_VERSION: 'v1',
    EMAIL_KEYS_JSON: JSON.stringify({ v1: randomBytes(32).toString('base64') }),
    EMAIL_KEY_VERSION: 'v1',
    EMAIL_MODE: 'stub',
    ...assetStub()
  };
  return { env, db };
}

async function adminSession(env) { return await createSession(env); }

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
  return { status: response.status, payload, text, headers: response.headers };
}

const PAGES = '/api/admin/studio/pages';
const createPage = (env, body, session) => call(PAGES, env, { method: 'POST', body, session });
const listPages = (env, session, query = '') => call(PAGES + query, env, { session });
const readPage = (env, id, session) => call(PAGES + '/' + id, env, { session });
const savePage = (env, id, body, session) => call(PAGES + '/' + id, env, { method: 'PUT', body, session });
const publishPage = (env, id, body, session) => call(PAGES + '/' + id + '/publish', env, { method: 'POST', body, session });
const setStatus = (env, id, body, session) => call(PAGES + '/' + id + '/status', env, { method: 'POST', body, session });
const deletePage = (env, id, rev, session) => call(PAGES + '/' + id + '?rev=' + rev, env, { method: 'DELETE', session });
const revisions = (env, id, session) => call(PAGES + '/' + id + '/revisions', env, { session });
const restoreRevision = (env, id, n, body, session) => call(PAGES + '/' + id + '/revisions/' + n + '/restore', env, { method: 'POST', body, session });
const previewPayload = (env, id, session, slot = 'draft') => call(PAGES + '/' + id + '/preview?slot=' + slot, env, { session });
const publicPage = (env, slug) => call('/api/public/studio/pages/' + slug, env);
const studioCounts = (env, session) => call('/api/admin/studio/counts', env, { session });
const openSite = (env, session) =>
  call('/api/admin/site-mode', env, { method: 'PUT', body: { mode: 'full_site', confirm: true }, session });

const HERO = {
  id: 'b-hero', type: 'hero',
  props: { eyebrow: 'زربانگ', title: 'آثار هنری زربانگ', body: 'نقاشی‌های انتخاب‌شده برای فهرست زمستان.', ctaLabel: 'دیدن گالری', ctaHref: '/gallery/', artwork: 'art-orbit', spacing: 'tall' }
};
const GALLERY = { id: 'b-gallery', type: 'gallery', props: { title: 'گالری', artworks: ['veiled-light'] } };
const FOOTER = { id: 'b-footer', type: 'footer', props: { note: 'زربانگ', linkOneLabel: 'قوانین', linkOneHref: '/terms/', linkTwoLabel: 'ورود', linkTwoHref: '/login/' } };

// Phase F2c: a collection block may connect itself to a work group, which is the one place a group reaches a visitor.
const collectionBlock = (group, id = 'b-col') => ({ id, type: 'collection', props: { title: 'زمستان', body: 'گزیدهٔ زمستان.', group } });

async function seedGroup(env, session, { slug, fa, en, works }) {
  const created = await call('/api/admin/groups', env, {
    method: 'POST', session, body: { kind: 'collection', slug, titleFa: fa, titleEn: en, works }
  });
  assert.equal(created.status, 201, JSON.stringify(created.payload));
  return created.payload.group;
}

const publishGroup = (env, session, group) => call('/api/admin/groups/' + group.id + '/status', env, {
  method: 'POST', session, body: { status: 'published', rev: group.revision, confirm: true }
});

async function seededPage(env, session, { slug = 'winter', doc = { version: STUDIO_SCHEMA_VERSION, blocks: [HERO, GALLERY, FOOTER] } } = {}) {
  const created = await createPage(env, { slug, titleFa: 'زمستان', titleEn: 'Winter', doc }, session);
  assert.equal(created.status, 201, JSON.stringify(created.payload));
  return created.payload.page;
}

async function seedProduct(env, session, { slug = 'veiled-light', status = 'open', hidden = false, title = 'نور پرده‌بر' } = {}) {
  const created = await call('/api/admin/products', env, {
    method: 'POST',
    body: { slug, title, description: 'نقاشی رنگ روغن', basePriceToman: 120000000, entryFeeToman: 2000000, status, hidden, artworkKey: 'art-fold', displayOrder: 1 },
    session
  });
  assert.equal(created.status, 201, JSON.stringify(created.payload));
  return created.payload.product.id;
}

function opsRows(db) {
  return db.prepare("SELECT setting_key, setting_value FROM site_settings WHERE setting_key LIKE 'ops_%' ORDER BY setting_key").all();
}

function auditTuples(db) {
  return db.prepare("SELECT action, entity_type, entity_id FROM audit_log WHERE entity_type = 'studio' ORDER BY created_at, rowid").all();
}

// ---------------------------------------------------------------- the contract

test('the studio contract declares exactly ten blocks and the renderer implements the same names', async () => {
  assert.equal(STUDIO_BLOCKS.length, 10, 'Phase D ships ten blocks and no more');
  assert.deepEqual(STUDIO_BLOCKS.map((block) => block.type),
    ['hero', 'heading', 'text', 'image', 'gallery', 'collection', 'featured', 'cta', 'spacer', 'footer']);

  const renderer = await readFile(new URL('studio/studio-render.js', PUBLIC_DIR), 'utf8');
  const declaredList = (name) => {
    const found = new RegExp('var ' + name + ' = \\[([^\\]]*)\\]').exec(renderer);
    assert.ok(found, 'the renderer must declare ' + name);
    return found[1].split(',').map((item) => item.trim().replace(/^'|'$/g, '')).filter(Boolean);
  };
  assert.deepEqual(declaredList('INTERNAL_PREFIXES'), [...STUDIO_INTERNAL_LINKS],
    'the browser allowlist must be the API allowlist, or a stored link can render as plain text on one side and a live href on the other');
  assert.deepEqual(declaredList('PROTECTED_PATHS'), [...STUDIO_PROTECTED_LINKS],
    'the browser must guard exactly the surfaces the API guards');
  const declared = /var BLOCK_TYPES = \[([^\]]*)\]/.exec(renderer);
  assert.ok(declared, 'the renderer must declare its block list');
  const rendered = declared[1].split(',').map((item) => item.trim().replace(/^'|'$/g, '')).filter(Boolean);
  assert.deepEqual(rendered, STUDIO_BLOCKS.map((block) => block.type), 'palette and renderer must agree block for block');

  const keys = /var ARTWORK_KEYS = \[([^\]]*)\]/.exec(renderer);
  assert.deepEqual(keys[1].split(',').map((item) => item.trim().replace(/^'|'$/g, '')).filter(Boolean), [...STUDIO_ARTWORK_KEYS]);

  // A field the palette shows but the renderer ignores is a dead control, so every declared name has to appear.
  for (const block of STUDIO_BLOCKS) {
    for (const field of block.fields) {
      assert.ok(renderer.includes("'" + field.name + "'"), `${block.type}.${field.name} is declared but never rendered`);
    }
  }
  assert.deepEqual(STUDIO_STATUSES, ['draft', 'ready', 'published', 'disabled'], 'draft, ready, published, disabled are the four states');
  const schema = studioSchema();
  assert.deepEqual(schema.map((item) => item.type), STUDIO_BLOCKS.map((item) => item.type), 'the palette endpoint exposes the same order');
  for (const item of schema) {
    assert.ok(item.label && item.label.charCodeAt(0) > 0x0600, `${item.type} needs a Persian label for the RTL panel`);
    assert.ok(['structure', 'text', 'media', 'commerce', 'layout'].includes(item.group), `${item.type} must sit in a menu group`);
    for (const field of item.fields) {
      assert.ok(['text', 'choice', 'link', 'artworkRefs', 'groupRef'].includes(field.kind), `${item.type}.${field.name} has an unknown field kind`);
      if (field.kind === 'text') {
        assert.ok(field.max >= 20 && field.max <= 4000, `${item.type}.${field.name} must be bounded`);
        // The panel builds one control per language from this list, so a field that reaches a visitor as prose has to
        // declare both, and a field that does not (a link, a plate key) must not claim a language it cannot hold.
        assert.deepEqual(field.languages, ['fa', 'en'], `${item.type}.${field.name} is copy and must carry both served languages`);
      } else {
        assert.equal(field.languages, null, `${item.type}.${field.name} is not copy and cannot be translated`);
      }
      if (field.kind === 'choice') assert.ok(field.values.includes(field.default), `${item.type}.${field.name} defaults to a value it rejects`);
      if (field.kind === 'choice') {
        assert.ok(Array.isArray(field.valueLabels), `${item.type}.${field.name} must ship labels with its values`);
        assert.equal(field.valueLabels.length, field.values.length, `${item.type}.${field.name} has a label for every value or none`);
        field.valueLabels.forEach((label, index) => {
          assert.ok(typeof label === 'string' && label.trim(), `${item.type}.${field.name} has an empty label for ${field.values[index]}`);
          // The keyword is what is stored; the label is what a Persian admin shows. If they are equal the panel would
          // render `compact` to an owner who reads فارسی, which is the defect this pin exists to prevent.
          assert.notEqual(label, field.values[index], `${item.type}.${field.name} shows the raw keyword ${field.values[index]}`);
        });
      }
    }
    if (item.group) assert.ok(STUDIO_GROUPS[item.group], `${item.type} sits in the group ${item.group}, which has no Persian name`);
  }
  assert.deepEqual(Object.keys(STUDIO_GROUPS).sort(), ['commerce', 'content', 'layout', 'media', 'structure', 'text'],
    'the palette groups are exactly the ones the blocks use plus the fallback default');
});

test('a document is normalised, and nothing executable can be stored in one', () => {
  const doc = validateStudioDoc({ blocks: [{ type: 'spacer', props: { size: 'large', rule: 'hairline' } }] });
  assert.equal(doc.version, STUDIO_SCHEMA_VERSION);
  assert.match(doc.blocks[0].id, /^b[a-z0-9-]{1,39}$/, 'a missing id is minted in the pinned shape');
  assert.deepEqual(Object.keys(doc.blocks[0]).sort(), ['id', 'props', 'type']);
  assert.equal(validateStudioDoc({ blocks: [] }).blocks.length, 0, 'an empty document is legal (a fresh page)');
  assert.deepEqual(emptyStudioDoc(), { version: STUDIO_SCHEMA_VERSION, blocks: [] });

  const refuse = (input, label) => assert.throws(() => validateStudioDoc(input),
    (error) => error.status === 400 && /./.test(error.message), label);
  refuse({ blocks: [{ type: 'iframe', props: {} }] }, 'an undeclared block type');
  refuse({ blocks: [{ type: 'text', props: { html: '<b>x</b>' } }] }, 'a raw-html field');
  refuse({ blocks: [{ type: 'hero', props: { style: 'color:red' } }] }, 'free-form CSS');
  refuse({ blocks: [{ type: 'hero', props: {} }, { type: 'hero', props: {} }].map((b, i) => ({ ...b, id: 'b-same' })) }, 'duplicate block ids');
  refuse({ blocks: [{ id: 'unsafe id', type: 'text', props: {} }] }, 'a malformed block id');
  refuse({ blocks: Array.from({ length: STUDIO_MAX_BLOCKS + 1 }, () => ({ type: 'spacer', props: {} })) }, 'more than the block ceiling');
  refuse({ blocks: [{ type: 'text', props: { body: 'x'.repeat(4001) } }] }, 'text past the field ceiling');
  refuse({ blocks: [{ type: 'hero', props: { spacing: 'enormous' } }] }, 'a choice outside the declared values');
  refuse({ blocks: [{ type: 'cta', props: { href: '/admin/' } }] }, 'a link into the admin surface');
  refuse({ blocks: [{ type: 'cta', props: { href: 'javascript:alert(1)' } }] }, 'a javascript: link');
  refuse({ blocks: [{ type: 'cta', props: { href: 'http://plain.test/' } }] }, 'a non-https absolute link');
  refuse({ blocks: [{ type: 'cta', props: { href: '//evil.test/x' } }] }, 'a scheme-relative link');
  refuse({ blocks: [{ type: 'cta', props: { href: 'https://user:pass@evil.test/' } }] }, 'userinfo in a link');
  refuse({ blocks: [{ type: 'gallery', props: { artworks: 'veiled-light' } }] }, 'artwork refs must be a list');
  refuse({ blocks: [{ type: 'gallery', props: { artworks: ['Bad Slug'] } }] }, 'an invalid artwork slug');
  refuse({ blocks: [{ type: 'collection', props: { group: 'Winter Sale' } }] }, 'a group reference must be a slug');
  refuse({ blocks: [{ type: 'collection', props: { group: ['winter'] } }] }, 'a group reference is one name, not a list');
  refuse({ blocks: [{ type: 'text', props: { group: 'winter' } }] }, 'only a block that declares a group may carry one');
  assert.equal(validateStudioDoc({ blocks: [{ type: 'collection', props: {} }] }).blocks[0].props.group, '',
    'a collection block with no group normalises to free-standing copy, so no stored page has to change');
  assert.equal(validateStudioDoc({ blocks: [{ type: 'collection', props: { group: '  winter-sale  ' } }] }).blocks[0].props.group,
    'winter-sale', 'the stored shelf name is the trimmed slug');
  assert.deepEqual(STUDIO_BLOCKS.filter((item) => item.fields.some((field) => field.kind === 'groupRef')).map((item) => item.type),
    ['collection'], 'one block connects to a group, and it is the one that introduces a shelf');
  refuse({ version: 99, blocks: [] }, 'an unknown schema version');
  refuse({ blocks: [], product: 'x' }, 'a product key on the document');

  // A pasted document is cleaned rather than rejected, and only line breaks the field allows survive.
  const cleaned = validateStudioDoc({ blocks: [
    { id: 'b-1', type: 'hero', props: { title: '  زربانگ\n  زمستان  ', body: 'خط اول\nخط دوم' } },
    { id: 'b-2', type: 'gallery', props: { artworks: ['a-one', 'a-one', 'a-two'] } }
  ] });
  assert.equal(cleaned.blocks[0].props.title.fa, 'زربانگ زمستان', 'a single-line field collapses whitespace');
  assert.equal(cleaned.blocks[0].props.body.fa, 'خط اول\nخط دوم', 'a multiline field keeps its line breaks');
  assert.deepEqual(cleaned.blocks[0].props.title.en, '', 'and the language nobody typed stays an empty side, not the text repeated');
  assert.equal(cleaned.blocks[0].props.spacing, 'normal', 'a choice falls back to its default');
  assert.deepEqual(cleaned.blocks[1].props.artworks, ['a-one', 'a-two'], 'artwork refs are deduplicated in order');

  assert.equal(cleanStudioLink('/gallery/x/'), '/gallery/x/');
  assert.equal(cleanStudioLink('/'), '/');
  assert.equal(cleanStudioLink('/artwork/veiled-light/'), '/artwork/veiled-light/');
  assert.equal(cleanStudioLink('https://cdn.example.test/a.png'), 'https://cdn.example.test/a.png');
  assert.equal(cleanStudioLink(''), '');

  // The '/' entry used to legalise every root-relative path, and an absolute URL used to legalise every path. Neither
  // may reach a protected surface, whichever way the target is written.
  for (const target of ['/admin/', '/api/admin/studio/pages', '/studio/preview/x', '/cdn-cgi/foo', '/.well-known/x',
    '/anything-else/', '//evil.test/admin/', '/gallery/../admin/']) {
    assert.throws(() => cleanStudioLink(target), /Zarbang route/, 'a root-relative target outside the allowlist: ' + target);
  }
  for (const target of ['https://zarbang.ir/admin/', 'https://zarbang.ir/api/x', 'https://zarbang.ir/studio/preview/x',
    'https://zarbang.ir/cdn-cgi/foo', 'https://zarbang.ir/.well-known/x', 'http://zarbang.ir/admin/',
    'https://evil.test/admin/', 'https://zarbang.ir/%61dmin/', 'https://zarbang.ir/%2E%2E/admin/',
    'https://zarbang.ir/gallery/./../admin/']) {
    assert.throws(() => cleanStudioLink(target), /protected surface|https link/,
      'an absolute target for a protected surface is refused however it is encoded: ' + target);
  }
  assert.equal(cleanStudioLink('https://zarbang.ir/gallery/'), 'https://zarbang.ir/gallery/',
    'an absolute link to an open route stays legal');
  assert.equal(cleanStudioLink('https://cdn.example.test/assets/a.png'), 'https://cdn.example.test/assets/a.png',
    'a foreign host on an ordinary path stays linkable');
  assert.equal(STUDIO_INTERNAL_LINKS.some((prefix) => STUDIO_PROTECTED_LINKS.includes(prefix)), false,
    'no route is both an allowed destination and a guarded one');
});

// Block copy is a pair of languages rather than a string in whichever language the owner happened to type first. The
// rules that matter here are the ones an editor cannot see: each side is cleaned by the identical ceiling, an
// untranslated side stays empty instead of being filled with a copy, and a document written before this rule is read
// in the current shape rather than refused.
// Audit item 4, in the studio: the invisible marks a paste carries into a page block were stripped nowhere. A public
// reader sees reordered text while the Owner sees nothing at all, so the marks are removed on the way in like every
// other stored string, and the line breaks the field itself allows keep surviving.
test('studio text loses the invisible marks that would reorder what a page renders', () => {
  const doc = validateStudioDoc({ blocks: [
    { type: 'heading', props: { title: 'Winter\u202Esale', body: 'line one\nline\u200b two', eyebrow: 'new\u00adarrivals' } },
    { type: 'image', props: { caption: 'a\u2066fa\u2069 plate' } }
  ] });
  assert.equal(doc.blocks[0].props.title.fa, 'Wintersale', 'a bidi override is not text, it is a rendering trick');
  assert.equal(doc.blocks[0].props.body.fa, 'line one\nline two', 'the break survives and the zero-width space does not');
  assert.equal(doc.blocks[0].props.eyebrow.fa, 'newarrivals');
  assert.equal(doc.blocks[1].props.caption.fa, 'afa plate', 'and an isolated language mark cannot hide inside a caption');
});

test('block text holds both served languages, and neither side gets a looser rule than the other', () => {
  const propsOf = (props, type = 'heading') => validateStudioDoc({ blocks: [{ id: 'b-1', type, props }] }).blocks[0].props;

  const both = propsOf({ title: { fa: '  زمستان  ', en: '  Winter ' }, body: { en: 'خط یک\nخط دو' }, align: 'center' });
  assert.deepEqual(both.title, { fa: 'زمستان', en: 'Winter' }, 'each side is trimmed, in the shipped fa-then-en order');
  assert.deepEqual(both.body, { fa: '', en: 'خط یک\nخط دو' }, 'the side nobody typed stays empty rather than holding a copy');
  assert.equal(both.align, 'center', 'a choice is one value, because it is a keyword the renderer switches on');

  assert.deepEqual(propsOf({}).title, { fa: '', en: '' }, 'an absent field is two empty sides, one shape for the renderer');
  assert.deepEqual(propsOf({ title: {} }).title, { fa: '', en: '' }, 'and an empty object is the same answer');
  assert.deepEqual(propsOf({ title: 'زمستان' }).title, { fa: 'زمستان', en: '' },
    'a bare string is read as Persian, the shape every older document holds');
  assert.deepEqual(propsOf({ title: { fa: 'الف\n   ب' } }).title, { fa: 'الف ب', en: '' },
    'a single-line field collapses whitespace in either language, not only in the first');

  // The ceiling belongs to the field, so an English body cannot be made longer than a Persian one, and the message
  // names which side failed — the owner is editing two boxes and has to know which one to shorten.
  assert.throws(() => propsOf({ title: { fa: 'x'.repeat(161), en: 'ok' } }),
    (error) => error.status === 400 && /title\.fa is longer than 160/.test(error.message), 'the Persian side is capped');
  assert.throws(() => propsOf({ title: { fa: 'ok', en: 'x'.repeat(161) } }),
    (error) => error.status === 400 && /title\.en is longer than 160/.test(error.message), 'and so is the English side');
  assert.throws(() => propsOf({ title: { fa: 'زمستان', ru: 'зима' } }),
    (error) => error.status === 400 && /ru/.test(error.message),
    'an unserved language is refused by name instead of stored where nothing will ever show it');
  assert.throws(() => propsOf({ title: [' الف', ' ب'] }), (error) => error.status === 400, 'a list is not a language pair');
  assert.throws(() => propsOf({ title: { fa: 5 } }), (error) => error.status === 400 && /fa must be text/.test(error.message),
    'and a side must be text');

  const hero = propsOf({ title: { fa: 'زمستان', en: 'Winter' }, ctaHref: '/gallery/' }, 'hero');
  assert.equal(hero.ctaHref, '/gallery/', 'a link stays one value; a route is not copy to be translated');
  assert.equal(hero.artwork, 'art-orbit', 'a plate key is not copy either');
});

test('page input is validated as strictly as the document inside it', () => {
  assert.equal(validateStudioPageInput({ slug: ' winter ' }).slug, 'winter', 'a slug is trimmed');
  assert.throws(() => validateStudioPageInput({ slug: 'Winter' }), /lowercase/, 'an uppercase slug is refused, not rewritten');
  assert.throws(() => validateStudioPageInput({}), /slug is required/, 'a create needs a slug');
  assert.throws(() => validateStudioPageInput({ slug: 'a', ownerEmail: 'x@y.test' }), /unsupported fields/,
    'a page payload cannot smuggle a field');
  assert.throws(() => validateStudioPageInput({ slug: 'a', metaFa: 'x'.repeat(321) }), /longer than 320/,
    'meta description is bounded, not silently truncated');
  assert.throws(() => validateStudioPageInput({ slug: 'a', rev: 0 }), /positive integer/);
  assert.throws(() => validateStudioPageInput({ slug: 'a', confirm: 'yes' }), /must be confirmed/,
    'a truthy string is not a confirmation');
  assert.equal(validateStudioPageInput({ slug: 'a', confirm: true }).confirm, true);
  assert.equal(validateStudioPageInput({ slug: 'a', kind: 'artwork' }).kind, 'artwork');
  assert.throws(() => validateStudioPageInput({ slug: 'a', kind: 'system' }), /kind is invalid/);
  assert.throws(() => validateStudioPageInput({ slug: 'a', status: 'live' }), /status is invalid/);
  assert.deepEqual(Object.keys(validateStudioPageInput({ slug: 'a', titleFa: 'ع' })), ['slug', 'titleFa']);
  // System names are refused as slugs, not merely discouraged in the UI: a page slug is the future public URL of the
  // page, so 'login' or 'api' would put owner-authored content where the Worker answers for the site itself.
  ['login', 'admin', 'api', 'studio', 'terms', 'account', 'gallery', 'index', 'assets', 'fonts'].forEach((name) => {
    assert.ok(STUDIO_RESERVED_SLUGS.includes(name), name + ' must stay reserved');
    assert.throws(() => validateStudioPageInput({ slug: name }), /reserved/, name + ' cannot become a page');
  });
  assert.equal(validateStudioPageInput({ slug: 'winter-landing' }).slug, 'winter-landing', 'an ordinary slug is still allowed');
});

// ---------------------------------------------------------------- draft versus published

test('creating and saving a draft round-trips the document without touching the public surface', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    const page = await seededPage(env, session);
    assert.equal(page.slug, 'winter');
    assert.equal(page.kind, 'page');
    assert.equal(page.status, 'draft');
    assert.equal(page.rev, 1);
    assert.equal(page.publishedRevision, null);
    assert.equal(page.publishedDoc, null);
    assert.equal(page.hasUnpublishedChanges, true, 'an unpublished draft is by definition unserved');
    assert.deepEqual(page.draftDoc.blocks.map((block) => block.type), ['hero', 'gallery', 'footer']);

    const listed = await listPages(env, session);
    assert.equal(listed.status, 200);
    assert.equal(listed.payload.pages.length, 1);
    assert.equal(listed.payload.pages[0].draftDoc, undefined, 'a list row never carries a document');
    assert.deepEqual(listed.payload.pages[0].title, { fa: 'زمستان', en: 'Winter' });

    // A save reorders, duplicates and edits in one statement, and the ids the panel sent come back unchanged.
    const edited = {
      version: STUDIO_SCHEMA_VERSION,
      blocks: [GALLERY, { ...HERO, id: 'b-hero-copy', props: { ...HERO.props, title: 'زمستان ۱۴۰۵' } }]
    };
    const saved = await savePage(env, page.id, { rev: page.rev, doc: edited }, session);
    assert.equal(saved.status, 200, JSON.stringify(saved.payload));
    assert.equal(saved.payload.page.rev, 2);
    assert.deepEqual(saved.payload.page.draftDoc.blocks.map((block) => block.id), ['b-gallery', 'b-hero-copy']);
    assert.equal(saved.payload.page.draftDoc.blocks[1].props.title.fa, 'زمستان ۱۴۰۵');

    const reloaded = await readPage(env, page.id, session);
    assert.deepEqual(reloaded.payload.page.draftDoc, saved.payload.page.draftDoc, 'what was saved is what is stored');
    assert.equal(reloaded.payload.page.publishedRevision, null, 'a save cannot publish');
    assert.equal((await publicPage(env, 'winter')).status, 404, 'a closed site serves nothing');

    // A metadata save and a document save both bump rev; a stale editor is refused instead of overwriting.
    const stale = await savePage(env, page.id, { rev: 1, titleFa: 'بهار' }, session);
    assert.equal(stale.status, 409);
    assert.match(stale.payload.error, /revision 2/, 'the conflict tells the owner which revision won');
    const reloadedAfter = await readPage(env, page.id, session);
    assert.equal(reloadedAfter.payload.page.title.fa, 'زمستان', 'a refused save changed nothing');
    assert.equal((await savePage(env, page.id, { titleFa: 'بهار' }, session)).status, 400, 'a save must carry its revision');
    assert.equal((await savePage(env, page.id, { rev: 2, status: 'published' }, session)).status, 400,
      'a save must not be able to set a status');

    // The counts the dashboard shows are counts of these rows.
    const counts = await studioCounts(env, session);
    assert.deepEqual(counts.payload, { pages: 1, published: 0, drafts: 1, artworks: 0, available: true });

    // Only a live page is protected from deletion; a draft goes with one confirmed call.
    const noRev = await deletePage(env, page.id, undefined, session);
    assert.equal(noRev.status, 400, 'a malformed revision token is refused, not treated as a mismatch');
    const currentRev = (await readPage(env, page.id, session)).payload.page.rev;
    assert.equal(currentRev, 2);
    const removed = await deletePage(env, page.id, currentRev, session);
    assert.equal(removed.status, 200, JSON.stringify(removed.payload));
    assert.equal((await listPages(env, session)).payload.pages.length, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM studio_pages').get().count, 0);
    assert.deepEqual(auditTuples(db).map((row) => row.action), ['studio.page.create', 'studio.page.update', 'studio.page.delete'],
      'every studio write leaves an audit row');
  } finally {
    db.close();
  }
});

test('a full Persian page is refused by the document ceiling and never by the transport', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    const page = await seededPage(env, session, { doc: { version: STUDIO_SCHEMA_VERSION, blocks: [] } });
    // A block body may hold 4000 characters and Persian costs three UTF-8 bytes each, so fourteen legal blocks are a
    // body far larger than the 32 kilobyte default. The cap is derived from the ceiling instead so the owner hears about
    // the page, not about a request size they cannot influence.
    const prose = 'زمستان از راه می‌رسد و نور کوتاه‌تر می‌شود. ';
    const body = prose.repeat(Math.ceil(4000 / prose.length)).slice(0, 4000);
    const texts = (count) => Array.from({ length: count }, (_, index) => ({
      id: 'b-long-' + index, type: 'text', props: { body }
    }));

    const fits = { version: STUDIO_SCHEMA_VERSION, blocks: texts(14) };
    assert.equal(body.length, 4000);
    assert.ok(JSON.stringify(fits).length < STUDIO_DOC_MAX_LENGTH, 'fourteen full blocks are a legal document');
    const payload = { rev: page.rev, doc: fits };
    const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    assert.ok(bytes > 32 * 1024, 'the legal page is larger than the transport default at ' + bytes + ' bytes');
    assert.ok(bytes < STUDIO_DOC_MAX_BYTES, 'the derived cap fits it');
    const saved = await savePage(env, page.id, payload, session);
    assert.equal(saved.status, 200, JSON.stringify(saved.payload));
    assert.equal(saved.payload.page.draftDoc.blocks.length, 14);
    assert.equal(saved.payload.page.draftDoc.blocks[0].props.body.fa.length, 4000);

    // Just past the ceiling the schema keeps the last word and names the document, not the request.
    const over = { version: STUDIO_SCHEMA_VERSION, blocks: texts(15) };
    assert.ok(JSON.stringify(over).length > STUDIO_DOC_MAX_LENGTH, 'fifteen full blocks pass the ceiling');
    const refused = await savePage(env, page.id, { rev: saved.payload.page.rev, doc: over }, session);
    assert.equal(refused.status, 400, JSON.stringify(refused.payload));
    assert.match(String(refused.payload.error), /document is too large/);
    assert.doesNotMatch(String(refused.payload.error), /body is too large/i);
    const after = await readPage(env, page.id, session);
    assert.equal(after.payload.page.draftDoc.blocks.length, 14, 'a refused save leaves the last legal document stored');
  } finally {
    db.close();
  }
});

test('publishing is one explicit confirmed action and saving afterwards cannot change what is served', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    const productId = await seedProduct(env, session);
    const page = await seededPage(env, session);
    const id = page.id;

    assert.equal((await publishPage(env, id, { rev: page.rev }, session)).status, 400, 'a publish must be confirmed');
    assert.equal((await publishPage(env, id, { confirm: true }, session)).status, 400, 'a publish must carry the previewed revision');
    assert.equal((await publishPage(env, id, { confirm: true, rev: 99 }, session)).status, 409, 'a stale publish is refused');
    assert.equal((await setStatus(env, id, { confirm: true, rev: page.rev, status: 'published' }, session)).status, 409,
      'a status change can never impersonate a publish');

    const first = await publishPage(env, id, { confirm: true, rev: page.rev }, session);
    assert.equal(first.status, 200, JSON.stringify(first.payload));
    assert.equal(first.payload.revision, 1);
    assert.equal(first.payload.page.status, 'published');
    assert.equal(first.payload.page.publishedRevision, 1);
    assert.equal(first.payload.page.hasUnpublishedChanges, false);
    assert.match(first.payload.digest, /^[0-9a-f]{64}$/, 'a publish records a full digest');
    assert.equal((await publicPage(env, 'winter')).status, 404, 'a published page is still invisible while the site is closed');

    assert.equal((await publishPage(env, id, { confirm: true, rev: first.payload.page.rev }, session)).status, 409,
      'republishing an unchanged document is refused, not recorded as a no-op version');

    // Open the site and prove the served text is the published one, then edit the draft and prove it stays behind.
    assert.equal((await openSite(env, session)).status, 200);
    const served = await publicPage(env, 'winter');
    assert.equal(served.status, 200, JSON.stringify(served.payload));
    assert.equal(served.payload.revision, 1);
    assert.deepEqual(served.payload.doc.blocks.map((block) => block.id), ['b-hero', 'b-gallery', 'b-footer']);
    assert.deepEqual(served.payload.works.map((work) => work.id), ['veiled-light'], 'a gallery resolves through the public projection');
    assert.equal(served.payload.works[0].name, 'نور پرده‌بر');
    assert.equal('hidden' in served.payload.works[0], false, 'the projection carries no admin flag');

    const live = await readPage(env, id, session);
    const edited = await savePage(env, id, {
      rev: live.payload.page.rev,
      doc: { version: STUDIO_SCHEMA_VERSION, blocks: [{ ...HERO, props: { ...HERO.props, title: 'متن پیش‌نویس جدید' } }] }
    }, session);
    assert.equal(edited.status, 200);
    const stillServed = await publicPage(env, 'winter');
    assert.equal(stillServed.status, 200);
    assert.equal(stillServed.payload.doc.blocks.length, 3, 'the draft edit did not reach the public document');
    assert.equal(stillServed.payload.revision, 1);
    assert.equal((await readPage(env, id, session)).payload.page.hasUnpublishedChanges, true);

    // A hidden product drops out of both payloads, so a preview can never show work a visitor cannot see.
    const hidden = await call('/api/admin/products/' + productId, env, {
      method: 'PUT',
      body: { slug: 'veiled-light', title: 'نور پرده‌بر', basePriceToman: 120000000, entryFeeToman: 2000000, status: 'open', hidden: true },
      session
    });
    assert.equal(hidden.status, 200, JSON.stringify(hidden.payload));
    const previewHidden = await previewPayload(env, id, session, 'published');
    assert.deepEqual(previewHidden.payload.payload.works, [], 'a hidden work disappears from the preview too');

    const second = await publishPage(env, id, { confirm: true, rev: (await readPage(env, id, session)).payload.page.rev }, session);
    assert.equal(second.payload.revision, 2);
    const history = await revisions(env, id, session);
    assert.deepEqual(history.payload.revisions.map((row) => row.revision), [2, 1]);
    assert.deepEqual(history.payload.revisions.map((row) => row.source), ['publish', 'publish']);
    assert.equal(history.payload.revisions[0].blocks, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM studio_revisions').get().count, 2);
  } finally {
    db.close();
  }
});

// A row written before block copy carried two languages is the state this studio is actually in: the Owner has pages
// in a local store whose text fields are bare strings. Reading such a row answers with the shape every consumer
// expects today, and the row itself is untouched — a read must never be the thing that rewrites a page. Only a save
// the Owner asks for converts it, and converting it must not lose a character.
test('a page stored before block copy carried two languages reads as a pair and survives the next save whole', async () => {
  const { env, db } = createEnv();
  const storedRow = (id) => JSON.parse(db.prepare('SELECT draft_doc AS doc FROM studio_pages WHERE id = ?').get(id).doc);
  try {
    const session = await adminSession(env);
    await openSite(env, session);
    const page = await seededPage(env, session, { doc: { version: STUDIO_SCHEMA_VERSION, blocks: [] } });
    db.prepare('UPDATE studio_pages SET draft_doc = ? WHERE id = ?').run(JSON.stringify({
      version: STUDIO_SCHEMA_VERSION,
      blocks: [
        { id: 'b-legacy', type: 'heading', props: { title: 'زمستان ۱۴۰۴', body: 'متن قدیمی', eyebrow: '', align: 'center' } },
        { id: 'b-gallery', type: 'gallery', props: { title: 'گالری', artworks: ['veiled-light'] } }
      ]
    }), page.id);
    assert.equal(storedRow(page.id).blocks[0].props.title, 'زمستان ۱۴۰۴', 'the row holds the shape it was written with');

    const read = await readPage(env, page.id, session);
    assert.equal(read.status, 200, JSON.stringify(read.payload));
    assert.deepEqual(read.payload.page.draftDoc.blocks[0].props.title, { fa: 'زمستان ۱۴۰۴', en: '' },
      'the panel is handed the pair, so it has one shape to build an editor from');
    assert.equal(read.payload.page.draftDoc.blocks[0].props.align, 'center', 'a choice is left alone');
    assert.deepEqual(read.payload.page.draftDoc.blocks[1].props.artworks, ['veiled-light'], 'and so is a list of slugs');
    assert.equal(storedRow(page.id).blocks[0].props.title, 'زمستان ۱۴۰۴', 'reading a page did not write to it');

    const draft = await previewPayload(env, page.id, session, 'draft');
    assert.deepEqual(draft.payload.payload.doc.blocks[0].props.body, { fa: 'متن قدیمی', en: '' },
      'the preview frame reads the same shape the panel does, so a fallback is not a preview-only artefact');

    const published = await publishPage(env, page.id, { confirm: true, rev: read.payload.page.rev }, session);
    assert.equal(published.status, 200, JSON.stringify(published.payload));
    const served = await publicPage(env, 'winter');
    assert.equal(served.status, 200);
    assert.deepEqual(served.payload.doc.blocks[0].props.title, { fa: 'زمستان ۱۴۰۴', en: '' },
      'a visitor is served the pair too; the page has one shape whoever asks for it');

    const saved = await savePage(env, page.id, { rev: published.payload.page.rev, doc: published.payload.page.draftDoc }, session);
    assert.equal(saved.status, 200, JSON.stringify(saved.payload));
    assert.deepEqual(storedRow(page.id).blocks[0].props.title, { fa: 'زمستان ۱۴۰۴', en: '' },
      'the row is converted when the Owner saves, not before, and the text that was there is still there');
  } finally {
    db.close();
  }
});

test('a restore loads an old version into the draft and only a later publish makes it live', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    await openSite(env, session);
    const page = await seededPage(env, session, { doc: { version: STUDIO_SCHEMA_VERSION, blocks: [HERO] } });
    const first = await publishPage(env, page.id, { confirm: true, rev: page.rev }, session);
    const v1 = first.payload.page.draftDoc;

    const changed = await savePage(env, page.id, {
      rev: first.payload.page.rev,
      doc: { version: STUDIO_SCHEMA_VERSION, blocks: [{ ...HERO, props: { ...HERO.props, title: 'عنوان دوم' } }] }
    }, session);
    const second = await publishPage(env, page.id, { confirm: true, rev: changed.payload.page.rev }, session);
    assert.equal((await publicPage(env, 'winter')).payload.doc.blocks[0].props.title.fa, 'عنوان دوم');

    assert.equal((await restoreRevision(env, page.id, 1, { rev: second.payload.page.rev }, session)).status, 400,
      'a restore must be confirmed');
    assert.equal((await restoreRevision(env, page.id, 1, { confirm: true, rev: 1 }, session)).status, 409,
      'a restore must carry the current revision');
    const restored = await restoreRevision(env, page.id, 1, { confirm: true, rev: second.payload.page.rev }, session);
    assert.equal(restored.status, 200, JSON.stringify(restored.payload));
    assert.equal(restored.payload.restoredFrom, 1);
    assert.deepEqual(restored.payload.page.draftDoc, v1, 'the draft now holds the old text');
    assert.equal((await publicPage(env, 'winter')).payload.doc.blocks[0].props.title.fa, 'عنوان دوم',
      'the served page is untouched until the owner publishes again');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM studio_revisions').get().count, 2,
      'a restore does not invent a history entry');

    const third = await publishPage(env, page.id, { confirm: true, rev: restored.payload.page.rev }, session);
    assert.equal(third.payload.revision, 3);
    assert.equal((await publicPage(env, 'winter')).payload.doc.blocks[0].props.title.fa, HERO.props.title);
    assert.deepEqual((await revisions(env, page.id, session)).payload.revisions.map((row) => row.revision), [3, 2, 1]);

    const missing = await call(PAGES + '/' + page.id + '/revisions/9', env, { session });
    assert.equal(missing.status, 404);
    assert.equal((await restoreRevision(env, page.id, 9, { confirm: true, rev: third.payload.page.rev }, session)).status, 404);
  } finally {
    db.close();
  }
});

test('a live page cannot be deleted, and retiring it keeps the history readable', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    await openSite(env, session);
    const page = await seededPage(env, session);
    const published = await publishPage(env, page.id, { confirm: true, rev: page.rev }, session);
    const rev = published.payload.page.rev;

    assert.equal((await publicPage(env, 'winter')).status, 200);
    assert.equal((await deletePage(env, page.id, rev, session)).status, 409, 'a delete must not unserve a live URL mid-read');
    const hidden = await setStatus(env, page.id, { confirm: true, rev }, session);
    assert.equal(hidden.status, 400, 'a status change needs a status');
    const unpublished = await setStatus(env, page.id, { confirm: true, rev, status: 'draft' }, session);
    assert.equal(unpublished.status, 200, JSON.stringify(unpublished.payload));
    assert.equal(unpublished.payload.page.status, 'draft');
    assert.equal((await publicPage(env, 'winter')).status, 404, 'taking a page off publish takes it off the site at once');

    const removed = await deletePage(env, page.id, unpublished.payload.page.rev, session);
    assert.equal(removed.status, 200);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM studio_pages').get().count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM studio_revisions WHERE page_id = ?').get(page.id).count, 1,
      'the record of what was served survives the page');
    assert.equal((await readPage(env, page.id, session)).status, 404);
    assert.deepEqual(auditTuples(db).map((row) => row.action),
      ['studio.page.create', 'studio.page.publish', 'studio.page.unpublish', 'studio.page.delete']);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------- security

test('every studio route needs a session, a same-origin header and a CSRF token', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    const anon = [
      await listPages(env, null),
      await createPage(env, { slug: 'anon' }, null),
      await studioCounts(env, null),
      await call('/api/admin/studio/schema', env, {})
    ];
    for (const response of anon) assert.equal(response.status, 401, 'an unauthenticated studio read or write is refused');

    const crossOrigin = await call(PAGES, env, { method: 'POST', body: { slug: 'evil' }, session, origin: 'https://evil.test' });
    assert.equal(crossOrigin.status, 403, 'a foreign Origin is refused');
    const noCsrf = await call(PAGES, env, { method: 'POST', body: { slug: 'no-csrf' }, session, csrf: false });
    assert.equal(noCsrf.status, 403, 'a mutation without the CSRF header is refused');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM studio_pages').get().count, 0, 'refused writes stored nothing');

    // A page id that is not a safe token is a 404, never a SQL error.
    assert.equal((await readPage(env, '../../etc/passwd', session)).status, 404);
    assert.equal((await readPage(env, 'nope', session)).status, 404);
    assert.equal((await call(PAGES + '/x/preview', env, { session })).status, 404);
    assert.equal((await call(PAGES + '/x/publish', env, { method: 'POST', body: { confirm: true, rev: 1 }, session })).status, 404);
    assert.equal((await call(PAGES + '/unknown-verb', env, { method: 'PATCH', body: {}, session })).status, 405,
      'a known page with an unsupported verb says so');
  } finally {
    db.close();
  }
});

test('a stored document cannot carry an executable payload into a preview or a published page', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    await openSite(env, session);
    const hostile = {
      version: STUDIO_SCHEMA_VERSION,
      blocks: [
        { id: 'b-xss', type: 'hero', props: { title: '<script>alert(1)</script>', body: '"><img src=x onerror=alert(1)>', ctaHref: 'javascript:alert(1)' } },
        { id: 'b-img', type: 'image', props: { artwork: 'art-orbit', caption: "javascript:alert(1)", ratio: 'square' } }
      ]
    };
    const created = await createPage(env, { slug: 'hostile', doc: hostile }, session);
    assert.equal(created.status, 400, 'the API refuses a script URL outright');
    assert.match(created.payload.error, /invalid|Zarbang|https/i);

    // With the link dropped, markup is legal text but stays text: it is stored escaped-as-plain and rendered as text.
    const safe = JSON.parse(JSON.stringify(hostile));
    delete safe.blocks[0].props.ctaHref;
    const page = await createPage(env, { slug: 'hostile', doc: safe }, session);
    assert.equal(page.status, 201, JSON.stringify(page.payload));
    const stored = JSON.parse(db.prepare('SELECT draft_doc AS doc FROM studio_pages WHERE id = ?').get(page.payload.page.id).doc);
    assert.deepEqual(stored.blocks[0].props.title, { fa: '<script>alert(1)</script>', en: '' }, 'the text is stored verbatim as data in the language it was written');
    assert.equal(stored.blocks[0].props.ctaHref, '', 'no link field was written');

    const published = await publishPage(env, page.payload.page.id, { confirm: true, rev: page.payload.page.rev }, session);
    assert.equal(published.status, 200);
    const served = await publicPage(env, 'hostile');
    assert.equal(served.status, 200);
    assert.match(served.headers.get('Content-Type'), /application\/json/, 'the payload is data, never a document');
    assert.equal(served.payload.doc.blocks[0].props.body.fa, hostile.blocks[0].props.body,
      'the copy is kept verbatim as text and escaped by the renderer, not by the transport');
    assert.equal(served.payload.doc.blocks[0].props.ctaHref, '', 'a refused link is normalised to no link, not kept');
    assert.equal(served.payload.doc.blocks[1].props.artwork, 'art-orbit');
    assert.equal(/<script/.test(db.prepare('SELECT draft_doc AS doc FROM studio_pages').get().doc), true,
      'the stored row is data; the renderer, not the storage, is what makes it inert');
    const doc = await call('/studio/preview/hostile', env, { session });
    assert.equal(doc.status, 200);
    assert.equal(doc.text.includes('innerHTML'), false, 'the preview document ships no inline script');
  } finally {
    db.close();
  }
});

test('preview documents are framed only by the panel and are never cacheable or indexable', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    const page = await seededPage(env, session);

    const loggedOut = await call('/studio/preview/' + page.id, env, {});
    assert.equal(loggedOut.status, 302, 'a visitor is redirected to the login page');
    assert.match(loggedOut.headers.get('Location'), /\/login\/$/);

    const doc = await call('/studio/preview/' + page.id, env, { session });
    assert.equal(doc.status, 200);
    assert.match(doc.text, /id="zb-root"/, 'the preview shell is served');
    const csp = doc.headers.get('Content-Security-Policy');
    assert.match(csp, /frame-ancestors 'self'/, 'the panel may frame the preview');
    assert.equal(csp.includes("frame-ancestors 'none'"), false);
    assert.equal(doc.headers.get('X-Frame-Options'), 'SAMEORIGIN');
    assert.equal(doc.headers.get('X-Robots-Tag'), 'noindex, nofollow', 'a draft surface must never be indexed');
    assert.equal(doc.headers.get('Cache-Control'), 'no-store', 'a draft must not be cached');
    assert.match(csp, /script-src 'self'/);
    assert.equal(csp.includes('unsafe-inline'), false, 'no inline script or style allowance is opened for the preview');

    const artworkDoc = await call('/studio/preview/artwork/veiled-light', env, { session });
    assert.equal(artworkDoc.status, 200, 'the artwork preview path is a real document');
    assert.equal(artworkDoc.headers.get('X-Frame-Options'), 'SAMEORIGIN');

    // The products panel frames these same two documents with a language appended, because the translation the owner
    // typed has to be readable somewhere inside the admin. The query must not widen what the gate admits.
    const artworkToggled = await call('/studio/preview/artwork/veiled-light/?lang=en', env, { session });
    assert.equal(artworkToggled.status, 200, 'the work preview accepts the language the panel writes');
    assert.equal(artworkToggled.text, artworkDoc.text, 'the frame reads the query itself, so the Worker sends the same bytes');
    assert.equal(artworkToggled.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    assert.equal((await call('/studio/preview/artwork/veiled-light/?lang=en', env, {})).status, 302,
      'and a language query opens no hole in the session gate');
    const showcase = await call('/studio/preview/showcase/?lang=en', env, { session });
    assert.equal(showcase.status, 200, 'the artworks page preview takes the same query');
    assert.equal(showcase.headers.get('X-Frame-Options'), 'SAMEORIGIN');
    assert.equal((await call('/studio/preview/showcase/?lang=en', env, {})).status, 302);

    // The panel's language toggle reloads this same document through a query the frame reads for itself. The gate belongs
    // to the document, not to the address, so the toggled URL must be protected exactly as the plain one is.
    const toggled = await call('/studio/preview/' + page.id + '/?slot=draft&lang=en', env, { session });
    assert.equal(toggled.status, 200, 'the toggle address serves the same preview document');
    assert.equal(toggled.headers.get('Cache-Control'), 'no-store');
    assert.equal(toggled.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    assert.match(toggled.headers.get('Content-Security-Policy'), /frame-ancestors 'self'/);
    assert.equal(toggled.text, doc.text, 'a language in the address changes what the frame draws, not what the Worker sends');
    assert.equal((await call('/studio/preview/' + page.id + '/?slot=draft&lang=en', env, {})).status, 302,
      'and it is no more reachable without a session than the unqueried one');

    // The carve-out stops at /studio/preview/. Everything else keeps the old headers.
    const admin = await call('/admin/', env, { session });
    assert.equal(admin.status, 200);
    assert.match(admin.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
    assert.equal(admin.headers.get('X-Frame-Options'), 'DENY');
    const other = await call('/studio/studio-render.js', env, { session });
    assert.equal(other.status, 200);
    assert.equal(other.headers.get('X-Frame-Options'), 'DENY', 'an asset is not frameable');
    assert.equal((await call('/studio/', env, { session })).status, 404, 'there is no studio index to enumerate');
    assert.equal((await call('/studio/admin.js', env, { session })).status, 404, 'the asset allowlist is closed');
    assert.equal((await call('/studio/preview/../../admin/', env, {})).status !== 200, true, 'a traversal does not reach the panel');
  } finally {
    db.close();
  }
});

test('the preview payload is the public payload, and no private field appears in either', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    await openSite(env, session);
    await seedProduct(env, session);
    const page = await seededPage(env, session);
    const published = await publishPage(env, page.id, { confirm: true, rev: page.rev }, session);
    assert.equal(published.status, 200);

    const preview = await previewPayload(env, page.id, session, 'published');
    assert.equal(preview.status, 200);
    const served = await publicPage(env, 'winter');
    assert.deepEqual(preview.payload.payload, served.payload,
      'the preview and the public route answer with the same projection');
    assert.deepEqual(Object.keys(served.payload).sort(),
      ['doc', 'groupWorks', 'kind', 'metaDescription', 'publishedAt', 'revision', 'seoTitle', 'slug', 'summary', 'title', 'works']);

    // The draft slot differs only in the document it reads, and is never cacheable.
    const draft = await previewPayload(env, page.id, session, 'draft');
    assert.equal(draft.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(Object.keys(draft.payload.payload).sort(), Object.keys(served.payload).sort());

    const artwork = await call('/api/admin/studio/preview/artwork/veiled-light', env, { session });
    assert.equal(artwork.status, 200);
    assert.equal(artwork.payload.hidden, false);
    assert.deepEqual(Object.keys(artwork.payload.work).sort(), [
      'artwork', 'basePriceToman', 'closesAt', 'description', 'entryFeeToman', 'id', 'name', 'opensAt',
      'sample', 'specifications', 'status'
    ], 'the artwork preview exposes exactly the visitor fields of a product');
    for (const privateField of ['hidden', 'displayOrder', 'customer', 'email', 'order']) {
      assert.equal(privateField in artwork.payload.work, false, 'the preview never carries an admin or customer field');
    }
    assert.equal(JSON.stringify(artwork.payload).includes('customer'), false);
    assert.equal(JSON.stringify(preview.payload).includes('customer'), false);
  } finally {
    db.close();
  }
});

test('a work picked in an unsaved draft is resolved by name, and nothing the catalogue hides comes with it', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    await openSite(env, session);
    await seedProduct(env, session);
    await seedProduct(env, session, { slug: 'veiled-locked', hidden: true, title: 'پردهٔ بسته' });
    await seedProduct(env, session, { slug: 'veiled-draft', status: 'draft', title: 'پردهٔ پیش‌نویس' });
    const page = await seededPage(env, session, { doc: { version: STUDIO_SCHEMA_VERSION, blocks: [HERO] } });

    const probe = await call(PAGES + '/' + page.id + '/preview?slot=draft&want=veiled-light,veiled-locked,veiled-draft,../admin,VEILED', env, { session });
    assert.equal(probe.status, 200, JSON.stringify(probe.payload));
    assert.deepEqual(probe.payload.payload.works.map((work) => work.id), ['veiled-light'],
      'the live preview draws a fresh pick and only the work the public catalogue would serve');
    assert.deepEqual(probe.payload.payload.doc.blocks.map((block) => block.id), ['b-hero'],
      'the probe resolves names only; it never rewrites the draft the owner is holding');

    const published = await publishPage(env, page.id, { confirm: true, rev: (await readPage(env, page.id, session)).payload.page.rev }, session);
    assert.equal(published.status, 200);
    const served = await call('/api/public/studio/pages/winter?want=veiled-light', env);
    assert.equal(served.status, 200);
    assert.deepEqual(served.payload.works, [], 'the public route ignores the parameter, so the projection keeps one door');
    const noParam = await previewPayload(env, page.id, session, 'draft');
    assert.deepEqual(noParam.payload.payload.works, [], 'a preview with no probe answers exactly what the stored document names');
  } finally {
    db.close();
  }
});

test('a connected collection block projects its group as a shelf of visitor-visible works', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    await openSite(env, session);
    const first = await seedProduct(env, session, { slug: 'first-light', title: 'نور نخست' });
    const second = await seedProduct(env, session, { slug: 'second-light', title: 'نور دوم' });
    const hidden = await seedProduct(env, session, { slug: 'tucked', hidden: true, title: 'تا‌شده' });
    const drafted = await seedProduct(env, session, { slug: 'unready', status: 'draft', title: 'آماده‌نشده' });
    const winter = await seedGroup(env, session, { slug: 'winter', fa: 'زمستان', en: 'Winter', works: [first, second, hidden, drafted] });
    const quiet = await seedGroup(env, session, { slug: 'quiet', fa: 'آرام', en: 'Quiet', works: [first] });
    await publishGroup(env, session, winter);
    const page = await seededPage(env, session, {
      slug: 'series', doc: { version: STUDIO_SCHEMA_VERSION, blocks: [collectionBlock('winter')] }
    });
    await publishPage(env, page.id, { confirm: true, rev: page.rev }, session);

    const served = await publicPage(env, 'series');
    assert.equal(served.status, 200, JSON.stringify(served.payload));
    assert.deepEqual(Object.keys(served.payload.groupWorks), ['winter'],
      'only a group the published document names is projected, and a draft group is not');
    const shelf = served.payload.groupWorks.winter;
    assert.equal(shelf.slug, 'winter');
    assert.deepEqual(shelf.title, { fa: 'زمستان', en: 'Winter' }, 'the shelf is titled by the group, not by the block copy');
    assert.deepEqual(shelf.works.map((work) => work.id), ['first-light', 'second-light'],
      'the works arrive in the owner\'s shelf order through the authorized catalogue list');
    const dump = JSON.stringify(served.payload);
    for (const name of ['tucked', 'unready', quiet.slug]) {
      assert.equal(dump.includes(name), false, name + ' is a group member nothing may project to a visitor');
    }
  } finally {
    db.close();
  }
});

test('a shelf is capped, an empty group projects nothing, and an unapplied group migration cannot fail a page', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    await openSite(env, session);
    const ids = [];
    for (let index = 0; index < 14; index += 1) {
      ids.push(await seedProduct(env, session, { slug: 'work-' + index, title: 'اثر ' + index }));
    }
    const crowd = await seedGroup(env, session, { slug: 'crowd', fa: 'شلوغ', en: 'Crowd', works: ids });
    await publishGroup(env, session, crowd);
    const barren = await seedGroup(env, session, { slug: 'barren', fa: 'تهی', en: 'Barren', works: [] });
    await call('/api/admin/groups/' + barren.id + '/works', env, { method: 'PUT', session, body: { works: [], rev: barren.revision } });
    const hiddenAll = await seedGroup(env, session, {
      slug: 'private-shelf', fa: 'خصوصی', en: 'Private Shelf',
      works: [await seedProduct(env, session, { slug: 'only-one', hidden: true, title: 'تنها' })]
    });
    await publishGroup(env, session, hiddenAll);

    const page = await seededPage(env, session, {
      slug: 'series',
      doc: { version: STUDIO_SCHEMA_VERSION, blocks: [collectionBlock('crowd', 'b-a'), collectionBlock('private-shelf', 'b-b')] }
    });
    await publishPage(env, page.id, { confirm: true, rev: page.rev }, session);
    const served = await publicPage(env, 'series');
    assert.equal(served.status, 200, JSON.stringify(served.payload));
    assert.equal(served.payload.groupWorks.crowd.works.length, 12, 'a shelf is capped at the renderer\'s ceiling');
    assert.deepEqual(served.payload.groupWorks['private-shelf'].works, [],
      'a group whose every work is hidden projects an empty shelf the block can show as empty');
    assert.equal(served.payload.groupWorks.barren, undefined, 'an unpublished group is not projected at all');
  } finally {
    db.close();
  }

  const bare = createEnv({ withGroupMigration: false });
  try {
    const session = await adminSession(bare.env);
    await openSite(bare.env, session);
    await seedProduct(bare.env, session, { slug: 'first-light', title: 'نور نخست' });
    const page = await seededPage(bare.env, session, {
      slug: 'series', doc: { version: STUDIO_SCHEMA_VERSION, blocks: [collectionBlock('winter')] }
    });
    await publishPage(bare.env, page.id, { confirm: true, rev: page.rev }, session);
    const served = await publicPage(bare.env, 'series');
    assert.equal(served.status, 200, 'a published page must not fail because a group migration is missing');
    assert.deepEqual(served.payload.groupWorks, {}, 'the block draws its empty state instead of a shelf');
  } finally {
    bare.db.close();
  }
});

test('a group connected in an unsaved draft is resolved by name, and the public route ignores the parameter', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    await openSite(env, session);
    const shown = await seedProduct(env, session, { slug: 'first-light', title: 'نور نخست' });
    const secret = await seedProduct(env, session, { slug: 'tucked', hidden: true, title: 'تا‌شده' });
    const winter = await seedGroup(env, session, { slug: 'winter', fa: 'زمستان', en: 'Winter', works: [shown, secret] });
    await publishGroup(env, session, winter);
    const page = await seededPage(env, session, {
      slug: 'series', doc: { version: STUDIO_SCHEMA_VERSION, blocks: [HERO] }
    });

    const probe = await call(PAGES + '/' + page.id + '/preview?slot=draft&wantGroups=winter,nope,../admin,WINTER', env, { session });
    assert.equal(probe.status, 200, JSON.stringify(probe.payload));
    assert.deepEqual(Object.keys(probe.payload.payload.groupWorks), ['winter'],
      'the live preview draws a shelf the stored document does not know about yet, and refuses a name that is not one');
    assert.deepEqual(probe.payload.payload.groupWorks.winter.works.map((work) => work.id), ['first-light'],
      'and a hidden member is missing here exactly as it is for a visitor');
    assert.deepEqual(probe.payload.payload.doc.blocks.map((block) => block.id), ['b-hero'],
      'the probe resolves names only; it never rewrites the draft the owner is holding');

    await publishPage(env, page.id, { confirm: true, rev: (await readPage(env, page.id, session)).payload.page.rev }, session);
    const served = await publicPage(env, 'series');
    assert.equal(served.status, 200);
    const widened = await call('/api/public/studio/pages/series?wantGroups=winter', env);
    assert.deepEqual(widened.payload.groupWorks, served.payload.groupWorks,
      'the public route ignores the parameter, so the projection keeps one door');
  } finally {
    db.close();
  }
});

test('audit rows record studio actions without document text or personal data', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    await openSite(env, session);
    const page = await seededPage(env, session);
    const published = await publishPage(env, page.id, { confirm: true, rev: page.rev }, session);
    await savePage(env, page.id, { rev: published.payload.page.rev, titleFa: 'متن خصوصیowner@example.test' }, session);
    await setStatus(env, page.id, { confirm: true, rev: published.payload.page.rev + 1, status: 'ready' }, session);

    const rows = auditTuples(db);
    assert.deepEqual(rows.map((row) => row.action),
      ['studio.page.create', 'studio.page.publish', 'studio.page.update', 'studio.page.unpublish'],
      'moving a published page back to ready is recorded as taking it off the site');
    for (const row of rows) {
      assert.equal(row.entity_type, 'studio');
      assert.equal(row.entity_id, page.id, 'the audit row names the page id and nothing else');
    }
    const dump = JSON.stringify(db.prepare('SELECT * FROM audit_log').all());
    assert.equal(dump.includes('owner@example.test'), false, 'no personal data or document text is copied into the log');
    assert.equal(dump.includes('زربانگ'), false);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------- the gates

test('building and publishing a page leaves every production gate closed', async () => {
  const { env, db } = createEnv();
  try {
    const switchesBefore = opsRows(db);
    assert.ok(switchesBefore.length, '0016 seeds the switch rows the panel reads');
    const session = await adminSession(env);
    const page = await seededPage(env, session);
    const published = await publishPage(env, page.id, { confirm: true, rev: page.rev }, session);
    assert.equal(published.status, 200, 'the owner can prepare a page while the site is closed');

    assert.equal((await publicPage(env, 'winter')).status, 404, 'a published page is not served while the site is coming soon');
    assert.equal(db.prepare("SELECT setting_value FROM site_settings WHERE setting_key = 'site_mode'").get(), undefined,
      'no studio write may set the site mode');
    assert.equal((await call('/api/public/products', env, {})).payload.products.length, 0, 'the catalog stays closed');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM entries').get().count, 0);
    assert.deepEqual(opsRows(db), switchesBefore, 'no operational switch moved');
    assert.equal(opsRows(db).filter((row) => row.setting_value === 'true').length, 0,
      'no switch was pinned open, so nothing the studio touched can serve a customer');
    assert.equal((await call('/api/customer/register', env, { method: 'POST', body: { email: 'x@y.test', password: 'secret12345' } })).status, 404,
      'registration stays unreachable: the studio grants no customer capability');
    const mode = await call('/api/admin/site-mode', env, { session });
    assert.equal(mode.payload.mode, 'coming_soon');

    // The shipped public bundle is unchanged: the studio lives on the Worker side only.
    const files = (await readdir(new URL('../pages/', import.meta.url), { recursive: true }).catch(() => []));
    assert.equal(String(files).includes('studio'), false, 'no studio file may be added to the Pages bundle');
  } finally {
    db.close();
  }
});

test('a database without migration 0019 reports the studio as unavailable instead of empty', async () => {
  const { env, db } = createEnv({ withStudioMigration: false });
  try {
    const session = await adminSession(env);
    const counts = await studioCounts(env, session);
    assert.equal(counts.status, 200);
    assert.equal(counts.payload.available, false, 'the dashboard must be able to say "not installed"');

    const list = await listPages(env, session);
    assert.equal(list.status, 503);
    assert.match(list.payload.error, /0019_studio_pages\.sql/, 'the error names the migration the owner must apply');
    assert.equal((await createPage(env, { slug: 'winter' }, session)).status, 503);
    assert.equal((await readPage(env, 'whatever', session)).status, 503);
    assert.equal((await publicPage(env, 'winter')).status, 404, 'a public read treats it as no published page, which is the truth');

    // Everything that shipped before Phase D still works against the same database.
    assert.equal((await call('/api/admin/summary', env, { session })).status, 200);
    assert.equal((await call('/api/public/products', env, {})).status, 200);
    assert.equal((await call('/api/admin/studio/schema', env, { session })).status, 200, 'the contract is code, not storage');
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------- the shipped browser layer

test('the studio renderer builds nodes from text only and depends on nothing inline', async () => {
  const renderer = await readFile(new URL('studio/studio-render.js', PUBLIC_DIR), 'utf8');
  const preview = await readFile(new URL('studio/preview.js', PUBLIC_DIR), 'utf8');
  const shell = await readFile(new URL('studio/preview.html', PUBLIC_DIR), 'utf8');
  const sources = { renderer, preview, shell };

  // The header comments name the forbidden APIs to explain the contract, so the scan runs on code only.
  for (const [name, raw] of Object.entries(sources)) {
    const source = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const forbidden of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function', 'textContent = `<']) {
      assert.equal(source.includes(forbidden), false, `${name} must stay free of ${forbidden}`);
    }
    assert.equal(/\.style\./.test(source), false, `${name} must not write inline styles under style-src 'self'`);
    assert.equal(/setAttribute\(\s*['"]style/.test(source), false, `${name} must not set a style attribute`);
  }
  assert.equal(shell.includes('<style'), false, 'the preview document cannot carry inline CSS under this CSP');
  assert.match(shell, /<meta name="robots" content="noindex, nofollow">/);
  assert.match(shell, /src="\/studio\/studio-render\.js" defer/);

  // Every class the renderer emits has a rule, otherwise a block renders unstyled in production.
  const blockCss = await readFile(new URL('studio/studio-blocks.css', PUBLIC_DIR), 'utf8');
  const classes = new Set();
  for (const match of renderer.matchAll(/'((?:zb-[a-z_]+(?:--[a-z0-9-]+)?)(?: [a-z0-9_-]+)?)'/g)) {
    for (const token of match[1].split(' ')) if (token.startsWith('zb-')) classes.add(token);
  }
  assert.ok(classes.size > 30, 'the class sweep must actually find the block layer');
  const missing = [...classes].filter((name) => !blockCss.includes('.' + name));
  assert.deepEqual(missing, [], 'the shipped stylesheet must cover every rendered class');
  assert.match(blockCss, /--zb-ground: #101318/, 'the studio keeps the shipped ground colour');
  assert.match(blockCss, /--zb-gold: #d8b878/, 'the studio keeps the brand gold');
  assert.match(blockCss, /@media \(prefers-reduced-motion: reduce\)/, 'motion stays optional');
  assert.match(blockCss, /\.zb-gallery__grid[\s\S]{0,400}min-width: 64rem/, 'the showcase reaches three columns on desktop');
});

// In-place editing needs a name, not a selector: the renderer marks which text node holds which property, so a
// double-click in the preview addresses a schema field instead of guessing from markup that could change tomorrow.
const IN_PLACE_FIELDS = {
  hero: ['eyebrow', 'title', 'body'],
  heading: ['eyebrow', 'title', 'body'],
  text: ['body'],
  image: ['caption'],
  gallery: ['title'],
  collection: ['eyebrow', 'title', 'body'],
  featured: ['title'],
  cta: ['title', 'body'],
  spacer: [],
  footer: ['note']
};

function filledDoc() {
  return STUDIO_BLOCKS.map((block) => {
    const props = {};
    for (const field of block.fields) {
      if (field.kind === 'choice') props[field.name] = field.values[0];
      else if (field.kind === 'link') props[field.name] = '/gallery/';
      else if (field.kind === 'artworkRefs') props[field.name] = [];
      // A group reference is a slug, and the seeded store has no groups, so the filled document names one that does
      // not exist — which is the case the public projection must answer with an empty shelf rather than an error.
      else if (field.kind === 'groupRef') props[field.name] = 'winter';
      else props[field.name] = ' متن ' + field.name;
    }
    return { id: 'b-' + block.type, type: block.type, props };
  });
}

test('every block names the text a preview edit may change, and only the anchor labels stay out of it', async () => {
  const { studio } = await loadRenderer();
  const doc = validateStudioDoc({ blocks: filledDoc() });
  const page = studio.renderDocument(doc, { lang: 'fa', editing: true, works: [] });
  const byBlock = new Map();
  walk(page, (node) => { if (node.attrs.has('data-block-id')) byBlock.set(node.attrs.get('data-block-id'), node); });
  assert.equal(byBlock.size, 10, 'all ten blocks render from one document');
  for (const block of doc.blocks) {
    const root = byBlock.get(block.id);
    const marked = [];
    walk(root, (node) => {
      if (node === root) return;
      if (node.attrs.has('data-field')) {
        assert.notEqual(node.tagName, 'A', `${block.type}.${node.attrs.get('data-field')} is a link, and a link is not typed in place`);
        marked.push(node.attrs.get('data-field'));
      }
    });
    assert.deepEqual(marked.sort(), [...IN_PLACE_FIELDS[block.type]].sort(), `${block.type} marks exactly the fields the preview may edit`);
    const labelled = root.attrs.get('aria-labelledby');
    if (labelled) {
      let found = false;
      walk(root, (node) => { if (node.id === labelled) found = true; });
      assert.ok(found, `${block.type} points aria-labelledby at ${labelled}, which must exist in the page`);
    }
  }
  // The anchor labels stay unmarked on purpose, and the sweep below proves that a marked node only ever holds text.
  const hostile = studio.renderDocument({ version: STUDIO_SCHEMA_VERSION, blocks: [{ id: 'b-1', type: 'heading', props: { title: '<b>x</b>', body: '', eyebrow: '', align: 'start' } }] }, { lang: 'fa', editing: true, works: [] });
  const titled = [];
  walk(hostile, (node) => { if (node.attrs.get('data-field') === 'title') titled.push(node); });
  assert.equal(titled.length, 1);
  assert.equal(titled[0].textContent, '<b>x</b>', 'the stored text is what shows, as text');
  assert.equal(titled[0].children.length, 0, 'and it creates no element of its own');
});

test('the preview document speaks to the panel over postMessage and trusts its own origin only', async () => {
  const preview = await readFile(new URL('studio/preview.js', PUBLIC_DIR), 'utf8');
  assert.match(preview, /window\.location\.origin/, 'the channel is pinned to the same origin');
  assert.match(preview, /event\.origin !== hostOrigin\(\)/, 'an inbound message from anywhere else is dropped');
  assert.match(preview, /postMessage\(payload, hostOrigin\(\)\)/, 'outbound messages name the target origin');
  assert.equal(preview.includes('*\''), false, 'no wildcard postMessage target');
  for (const type of ['zarbang-studio:select', 'zarbang-studio:ready', 'zarbang-studio:highlight', 'zarbang-studio:refresh', 'zarbang-studio:draft', 'zarbang-studio:edit']) {
    assert.ok(preview.includes(type), `the ${type} message is part of the panel contract`);
  }
  assert.match(preview, /credentials: 'same-origin'/, 'the preview fetch rides the admin session and nothing else');

  // Direct editing, and its limits. The frame may hand text to the panel and nothing else: no write, no publish, and
  // no editing surface wider than the fields the renderer actually named.
  const edit = /function startEdit\([\s\S]*?\n  \}/.exec(preview);
  const stop = /function stopEdit\(commit\)[\s\S]*?\n  \}/.exec(preview);
  assert.ok(edit && stop, 'the preview must define its edit start and stop');
  assert.match(preview, /addEventListener\('dblclick'/, 'editing starts on a double-click of a named field');
  assert.equal(/startEdit[\s\S]*?fetch\(|startEdit[\s\S]*?api\(/.test(edit[0]), false, 'starting an edit performs no request');
  assert.equal(stop[0].includes('innerHTML'), false, 'an edit is read back as text, never as markup');
  assert.match(stop[0], /textContent/, 'the committed value comes from textContent');
  assert.match(stop[0], /send\(\{ type: 'zarbang-studio:edit'/, 'and is handed to the panel rather than applied here');
  assert.match(stop[0], /lang: language\(\)/, 'an edit names the language the frame shows, so it cannot land in the other side');
  assert.match(stop[0], /current\.node\.textContent = current\.before/, 'Escape puts the old text back');
  assert.match(preview, /event\.target\.closest\([^)]*'\[data-field\]'/, 'only a node the renderer named can be edited');
  assert.match(preview, /editing = null;/, 'a repaint drops an edit in flight instead of committing it later');
});
// The one assertion that settles the XSS question is not a regex over the source, it is the renderer's own output.
// This loads the shipped file the way a browser would and asks what a hostile document can produce.
async function loadRenderer() {
  const source = await readFile(new URL('studio/studio-render.js', PUBLIC_DIR), 'utf8');
  const made = [];
  class FakeNode {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.className = '';
      this.children = [];
      this.attrs = new Map();
      this.text = '';
    }
    get firstChild() { return this.children.length ? this.children[0] : null; }
    setAttribute(name, value) { this.attrs.set(name, String(value)); }
    getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
    removeAttribute(name) { this.attrs.delete(name); }
    hasAttribute(name) { return this.attrs.has(name); }
    appendChild(child) { this.children.push(child); return child; }
    get textContent() { return this.text; }
    set textContent(value) { this.text = String(value); }
  }
  const document = { createElement: (tag) => { const node = new FakeNode(tag); made.push(node); return node; } };
  const window = { document };
  vm.runInNewContext(source, { window, document, URL, Intl, console, decodeURIComponent }, { filename: 'studio-render.js' });
  return { studio: window.ZarbangStudio, made };
}

function walk(node, visit) {
  visit(node);
  for (const child of node.children) walk(child, visit);
}

function collect(node) {
  const tags = [];
  const texts = [];
  const attrs = [];
  walk(node, (item) => {
    tags.push(item.tagName.toLowerCase());
    if (item.textContent) texts.push(item.textContent);
    for (const [name, value] of item.attrs) attrs.push([name, value]);
  });
  return { tags, texts, attrs };
}

const HOSTILE_DOC = {
  version: STUDIO_SCHEMA_VERSION,
  blocks: [
    { id: 'b-x', type: 'hero', props: { title: '<script>alert(1)</script>', body: '"><img src=x onerror=alert(2)>', ctaLabel: 'Go', ctaHref: '/gallery/', artwork: 'art-orbit', spacing: 'normal' } },
    { id: 'b-y', type: 'cta', props: { title: 'evil', body: '', label: '外链', href: 'https://cdn.example.test/a.png' } },
    { id: 'b-z', type: 'image', props: { artwork: '../etc/passwd', caption: '<svg onload=alert(3)>', ratio: 'square' } }
  ]
};

test('the shipped renderer turns hostile text into text nodes and nothing else', async () => {
  const { studio, made } = await loadRenderer();
  const { node: rendered } = { node: studio.renderDocument(HOSTILE_DOC, { lang: 'fa', editing: true, works: [] }) };
  const { tags, texts, attrs } = collect(rendered);

  assert.equal(tags.includes('script'), false, 'a script element can never be created');
  assert.equal(tags.includes('img'), false, 'a document has no image element at all');
  assert.equal(tags.includes('svg'), false, 'stored text cannot open an SVG element');
  assert.equal(attrs.some(([name]) => /^on/i.test(name)), false, 'no event handler attribute is ever set');
  assert.equal(attrs.some(([name]) => name === 'style'), false, 'no inline style is written under style-src self');
  assert.ok(texts.includes('<script>alert(1)</script>'), 'the copy survives as visible text');
  assert.ok(texts.some((text) => text.includes('onerror=alert(2)')), 'and the injection attempt is shown, not run');

  const hrefs = attrs.filter(([name]) => name === 'href').map(([, value]) => value);
  assert.deepEqual(hrefs, ['/gallery/', 'https://cdn.example.test/a.png'], 'only the two shapes the validator accepts');
  assert.equal(attrs.some(([name, value]) => name === 'rel' && value.includes('noopener')), true,
    'the external link is given rel noopener noreferrer');
  assert.equal(made.every((item) => item.attrs.get('artwork') === null || !String(item.attrs.get('artwork')).includes('..')), true,
    'a plate is a key, never a path');

  // Blocks are marked for the panel, and an artwork key outside the three shipped ones falls back.
  const sections = rendered.children;
  assert.deepEqual(sections.map((item) => item.getAttribute('data-block-id')), ['b-x', 'b-y', 'b-z']);
  assert.equal(sections.every((item) => item.getAttribute('data-editable') === 'true'), true, 'the preview marks blocks editable');
  const plateClasses = [];
  walk(rendered, (item) => { if (item.className.includes('zb-plate')) plateClasses.push(item.className); });
  assert.ok(plateClasses.some((value) => value.includes('art-orbit')), 'an unknown plate key falls back to the shipped default');
});

test('the renderer hides work references the public catalog does not serve and keeps its empty states', async () => {
  const { studio } = await loadRenderer();
  const works = [
    { id: 'visible-light', name: 'نور', status: 'open', basePriceToman: 120000000, artwork: 'art-fold' },
    { id: 'draft-piece', name: 'پیش‌نویس', status: 'draft', basePriceToman: 90000000, artwork: 'art-still' }
  ];
  const ctx = {
    lang: 'fa', editing: false, works,
    formatPrice: (amount) => new Intl.NumberFormat('fa-IR').format(amount) + ' تومان'
  };
  const gallery = studio.renderDocument(
    { version: STUDIO_SCHEMA_VERSION, blocks: [{ id: 'b-g', type: 'gallery', props: { title: 'گالری', artworks: ['visible-light', 'hidden-one'] } }] },
    ctx
  );
  const { texts, tags, attrs } = collect(gallery);
  assert.equal(tags.includes('a'), true, 'a resolved work becomes a link card');
  assert.ok(texts.includes('نور'), 'the work the catalog serves is drawn');
  assert.equal(texts.some((text) => text.includes('hidden-one')), false,
    'a reference to an unserved work disappears instead of becoming a placeholder or leaking a slug');
  assert.deepEqual(attrs.filter(([name]) => name === 'href').map(([, value]) => value), ['/artwork/visible-light/']);

  const nothing = studio.renderDocument({ version: STUDIO_SCHEMA_VERSION, blocks: [] }, ctx);
  const empty = collect(nothing);
  assert.ok(empty.texts.some((text) => text.includes('هنوز')), 'an empty page says so in Persian rather than rendering blank');
  const noWorks = studio.renderDocument(
    { version: STUDIO_SCHEMA_VERSION, blocks: [{ id: 'b-f', type: 'featured', props: { title: 'منتخب', artworks: [], columns: 'three' } }] },
    { ...ctx, works: [] }
  );
  assert.ok(collect(noWorks).texts.some((text) => text.includes('انتشاریافته')), 'an empty showcase says so too');

  const artwork = studio.renderArtwork(works[0], ctx);
  const drawn = collect(artwork);
  assert.ok(drawn.texts.some((text) => text.includes('۱۲۰٬۰۰۰٬۰۰۰')), 'prices use the Persian digit formatting');
  assert.equal(drawn.tags.includes('script'), false);
  assert.equal(studio.safeHref('/admin/anything'), '', 'the renderer refuses an admin target on its own too');
  assert.equal(studio.safeHref('/login/'), '/login/');
  assert.equal(studio.safeHref('https://zarbang.ir/gallery/'), 'https://zarbang.ir/gallery/');
  assert.equal(studio.safeHref('https://zarbang.ir/admin/'), '', 'an absolute admin URL is not a link target either');
  assert.equal(studio.safeHref('https://zarbang.ir/%61dmin/'), '', 'and percent-encoding the target does not rescue it');
  assert.equal(studio.safeHref('https://zarbang.ir/gallery/./../admin/'), '', 'nor does a dot segment the URL parser folds away');
  assert.equal(studio.safeHref('javascript:alert(1)'), '', 'a scripted scheme is never a link');
  assert.equal(studio.safeHref('https://cdn.example.test/assets/a.png'), 'https://cdn.example.test/assets/a.png',
    'an ordinary external link still renders');
});

test('the renderer draws the reader’s language, and an untranslated field falls back instead of going blank', async () => {
  const { studio } = await loadRenderer();
  const doc = {
    version: STUDIO_SCHEMA_VERSION,
    blocks: [
      {
        id: 'b-1', type: 'hero',
        props: {
          eyebrow: { fa: 'زربانگ', en: '' }, title: { fa: 'زمستان', en: 'Winter' },
          body: { fa: '', en: 'Only the english was written.' }, ctaLabel: { fa: '', en: 'Enter' },
          ctaHref: '/gallery/', artwork: 'art-orbit', spacing: 'normal'
        }
      },
      { id: 'b-2', type: 'heading', props: { title: 'عنوان قدیمی', body: { fa: '', en: '' }, align: 'start' } }
    ]
  };
  const persian = collect(studio.renderDocument(doc, { lang: 'fa', editing: false, works: [] }));
  const english = collect(studio.renderDocument(doc, { lang: 'en', editing: false, works: [] }));

  assert.equal(persian.texts.includes('زمستان'), true, 'a Persian reader gets the Persian title');
  assert.equal(persian.texts.includes('Winter'), false, 'and never the side written for somebody else');
  assert.equal(english.texts.includes('Winter'), true, 'an English reader gets the English one');
  assert.equal(english.texts.includes('زمستان'), false, 'in either direction the choice is the same rule');

  assert.equal(english.texts.includes('Only the english was written.'), true, 'a field written in one language is readable in it');
  assert.equal(persian.texts.includes('Only the english was written.'), true,
    'and where the reader’s language is empty, the other side is shown rather than a blank paragraph');
  assert.equal(english.texts.includes('زربانگ'), true, 'the same fallback fills an untranslated eyebrow');
  assert.equal(english.texts.includes('عنوان قدیمی'), true, 'a bare string from an older document still renders for both readers');

  assert.deepEqual(persian.attrs.filter(([name]) => name === 'data-field').map(([, value]) => value).sort(),
    ['eyebrow', 'title', 'body', 'title'].sort(), 'the editable names do not depend on the language drawn');
});

// The products panel now offers an English side of the artwork preview, and its detail rows promise a three-step
// resolution per field. This is that promise executed against the shipped renderer: reference name, the other
// language’s name, then the reference again — never a blank card.
test('a work card names the work in the reader’s language, in the order the catalog resolves it', async () => {
  const { studio } = await loadRenderer();
  const price = (amount) => new Intl.NumberFormat('fa-IR').format(amount) + ' تومان';
  const works = [
    { id: 'both', name: 'مرجعِ هر دو', artwork: 'art-orbit', status: 'open', basePriceToman: 100, translations: { fa: { name: 'نام فارسی' }, en: { name: 'English name' } } },
    { id: 'only-en', name: 'مرجعِ یک‌زبانه', artwork: 'art-fold', status: 'open', basePriceToman: 200, translations: { en: { name: 'Written in English only' } } },
    { id: 'bare', name: 'بی‌ترجمه', artwork: 'art-still', status: 'draft', basePriceToman: 300, translations: {} }
  ];
  const doc = {
    version: STUDIO_SCHEMA_VERSION,
    blocks: [{ id: 'b-f', type: 'featured', props: { title: 'منتخب', artworks: ['both', 'only-en', 'bare'], columns: 'three' } }]
  };
  const names = (node) => { const out = []; walk(node, (item) => { if (item.className === 'zb-work__name') out.push(item.textContent); }); return out; };
  const hrefs = (node) => collect(node).attrs.filter(([name]) => name === 'href').map(([, value]) => value);

  const persian = studio.renderDocument(doc, { lang: 'fa', editing: false, works, formatPrice: price });
  assert.deepEqual(names(persian), ['نام فارسی', 'Written in English only', 'بی‌ترجمه'],
    'a Persian reader reads the Persian name, the English one where no Persian exists, and the reference where no translation does');
  const english = studio.renderDocument(doc, { lang: 'en', editing: false, works, formatPrice: price });
  assert.deepEqual(names(english), ['English name', 'Written in English only', 'بی‌ترجمه'],
    'the same rule runs toward English, and a work with no translation at all is still titled');
  assert.deepEqual(hrefs(english), hrefs(persian), 'the language changes the title only, never where the card links');
});

test('a connected collection block draws its shelf from the projection, and an unconnected one draws none', async () => {
  const { studio } = await loadRenderer();
  const works = [
    { id: 'visible-light', name: 'نور', status: 'open', basePriceToman: 120000000, artwork: 'art-fold' },
    { id: 'draft-piece', name: 'پیش‌نویس', status: 'draft', basePriceToman: 90000000, artwork: 'art-still' }
  ];
  const price = (amount) => new Intl.NumberFormat('fa-IR').format(amount) + ' تومان';
  const block = (group) => ({ id: 'b-c', type: 'collection', props: { eyebrow: '', title: 'گزیده', body: '', group, ctaLabel: '', ctaHref: '' } });
  const classes = (node) => { const out = []; walk(node, (item) => { if (item.className) out.push(item.className); }); return out; };
  const winterShelf = { winter: { slug: 'winter', title: { fa: 'زمستان', en: 'Winter' }, works } };

  const connectedNode = studio.renderDocument(
    { version: STUDIO_SCHEMA_VERSION, blocks: [block('winter')] },
    { lang: 'fa', editing: false, works: [], groupWorks: winterShelf, formatPrice: price }
  );
  const connected = collect(connectedNode);
  assert.ok(classes(connectedNode).some((value) => value.includes('zb-collection__shelf')), 'a connected block draws a shelf');
  assert.ok(connected.texts.some((text) => text.includes('۲ اثر از «زمستان»')),
    'the count line names the group the owner connected, in Persian digits');
  assert.deepEqual(connected.attrs.filter(([name]) => name === 'href').map(([, value]) => value),
    ['/artwork/visible-light/', '/artwork/draft-piece/'],
    'the shelf is drawn from the resolved works it was given, in their stored order');

  const empty = collect(studio.renderDocument(
    { version: STUDIO_SCHEMA_VERSION, blocks: [block('gone')] },
    { lang: 'fa', editing: false, works: [], groupWorks: {}, formatPrice: price }
  ));
  assert.ok(empty.texts.some((text) => text.includes('هنوز اثر انتشاریافته‌ای')),
    'a group the projection answers nothing for still draws its grid, so an empty shelf is visible as one');
  assert.equal(empty.texts.some((text) => text.includes('gone')), false, 'and the stranded slug is never printed');

  const plain = collect(studio.renderDocument(
    { version: STUDIO_SCHEMA_VERSION, blocks: [block('')] },
    { lang: 'fa', editing: false, works: [], groupWorks: winterShelf, formatPrice: price }
  ));
  assert.equal(plain.texts.some((text) => text.includes('زمستان')), false,
    'a block that names no group projects no shelf, however readable the projection is');

  const hostile = collect(studio.renderDocument(
    { version: STUDIO_SCHEMA_VERSION, blocks: [block('<img src=x>')] },
    { lang: 'fa', editing: false, works: [], groupWorks: {}, formatPrice: price }
  ));
  assert.equal(hostile.tags.includes('img'), false, 'a slug-shaped field cannot become a tag');
});

test('the page list compares a draft with the live version instead of showing a placeholder', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    const page = await seededPage(env, session);
    const fresh = (await listPages(env, session)).payload.pages[0];
    assert.equal(fresh.publishedRevision, null);
    assert.equal(fresh.hasUnpublishedChanges, null, 'a page that was never published cannot differ from a version it has');

    const published = await publishPage(env, page.id, { rev: page.rev, confirm: true }, session);
    assert.equal(published.status, 200, JSON.stringify(published.payload));
    const atPublish = (await listPages(env, session)).payload.pages[0];
    assert.equal(atPublish.hasUnpublishedChanges, false, 'right after a publish the draft and the live text are the same');

    const rev = (await readPage(env, page.id, session)).payload.page.rev;
    const edited = await savePage(env, page.id, {
      rev,
      doc: { version: STUDIO_SCHEMA_VERSION, blocks: [{ ...HERO, props: { ...HERO.props, title: 'ویرایش پس از انتشار' } }] }
    }, session);
    assert.equal(edited.status, 200, JSON.stringify(edited.payload));
    const afterEdit = (await listPages(env, session)).payload.pages[0];
    assert.equal(afterEdit.hasUnpublishedChanges, true, 'an edit that never reached the live page must be visible in the list');
    assert.equal((await readPage(env, page.id, session)).payload.page.hasUnpublishedChanges, true,
      'the detail projection and the list projection describe the same difference');

    // Saving the published document back over the draft erases the difference, which is the proof the flag is a
    // comparison and not a timestamp nobody checked.
    const beforeRevert = (await readPage(env, page.id, session)).payload.page;
    const reverted = await savePage(env, page.id, { rev: beforeRevert.rev, doc: beforeRevert.publishedDoc }, session);
    assert.equal(reverted.status, 200, JSON.stringify(reverted.payload));
    assert.equal((await listPages(env, session)).payload.pages[0].hasUnpublishedChanges, false,
      'a draft identical to the live version is not reported as an edit');
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------- reserved names

test('a page can never take the name of a system route, and the panel is given the same rule it enforces', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    for (const slug of ['login', 'admin', 'api', 'terms', 'account', 'studio', 'gallery']) {
      const refused = await createPage(env, { slug, titleFa: 'شبیه' }, session);
      assert.equal(refused.status, 400, slug + ' must not become a page');
      assert.match(String(refused.payload.error), /reserved/, slug + ' is refused as a reserved name, not as a duplicate');
    }
    // Renaming an existing page into a system name is the same door, so it is closed on the update path too.
    const page = await seededPage(env, session);
    const renamed = await savePage(env, page.id, { slug: 'login', rev: page.rev }, session);
    assert.equal(renamed.status, 400, 'a draft page cannot be renamed onto a system route');
    assert.match(String(renamed.payload.error), /reserved/);
    assert.equal((await readPage(env, page.id, session)).payload.page.slug, 'winter', 'the refused rename changed nothing');

    // The Worker still answers its own routes, and nothing was written for the refused creates. Read without a
    // session: an admin session is redirected away from /login/ by design, which would say nothing about the asset.
    const login = await call('/login/', env);
    assert.equal(login.status, 200, '/login/ is still the Worker page');
    assert.equal((await listPages(env, session)).payload.pages.length, 1, 'no refused create left a row behind');

    // The rule the panel prints is the rule the server applies; a hint that drifts is worse than no hint.
    const schema = await call('/api/admin/studio/schema', env, { session });
    assert.equal(schema.status, 200);
    assert.deepEqual(schema.payload.reservedSlugs, STUDIO_RESERVED_SLUGS, 'the schema endpoint carries the reserved list');
    assert.equal(schema.payload.slugPattern, /^[a-z0-9][a-z0-9-]{0,79}$/.source, 'and the slug pattern');
  } finally {
    db.close();
  }
});

test('a status change is a confirmed action on its own route and never a side effect of a settings save', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    const page = await seededPage(env, session);
    // The panel sends every field the meta form holds. Sending the status it already has must not be a way to write a
    // status through the settings path, because that path has no confirmation and no audit of a state change.
    const asSent = await savePage(env, page.id, {
      slug: 'winter', kind: 'page', status: 'draft', titleFa: 'زمستان', titleEn: 'Winter',
      summaryFa: '', summaryEn: '', seoTitleFa: '', seoTitleEn: '', metaFa: '', metaEn: '', rev: page.rev
    }, session);
    assert.equal(asSent.status, 400, JSON.stringify(asSent.payload));
    assert.match(String(asSent.payload.error), /cannot change its status/);

    const clean = await savePage(env, page.id, {
      slug: 'winter', kind: 'page', titleFa: 'زمستان سرد', titleEn: 'Cold Winter',
      summaryFa: '', summaryEn: '', seoTitleFa: '', seoTitleEn: '', metaFa: '', metaEn: '', rev: page.rev
    }, session);
    assert.equal(clean.status, 200, JSON.stringify(clean.payload));
    assert.equal(clean.payload.page.title.fa, 'زمستان سرد', 'the settings the form carries are stored');

    // The sanctioned path: an explicit, confirmed status change, refused without the confirmation.
    const unconfirmed = await setStatus(env, page.id, { status: 'ready', rev: clean.payload.page.rev }, session);
    assert.equal(unconfirmed.status, 400, 'a state change without confirm is refused');
    const confirmed = await setStatus(env, page.id, { status: 'ready', rev: clean.payload.page.rev, confirm: true }, session);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.payload));
    assert.equal(confirmed.payload.page.status, 'ready');
    assert.equal(confirmed.payload.page.publishedRevision, null, 'marking a page ready publishes nothing');
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------- stage D4: the artwork surface
//
// The artwork studio shows two timestamps the list needs and nothing else new. That makes the boundary worth pinning:
// the admin row may carry its own bookkeeping, while every visitor-facing projection must stay exactly as narrow as it
// was before the panel learned to display it.

test('the admin artwork list carries its edit times and no visitor response does', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    const id = await seedProduct(env, session, { slug: 'veiled-light' });
    const other = await seedProduct(env, session, { slug: 'quiet-room', title: 'اتاق ساکت', hidden: true });

    const admin = await call('/api/admin/products', env, { session });
    assert.equal(admin.status, 200);
    assert.deepEqual(admin.payload.products.map((row) => row.slug).sort(), ['quiet-room', 'veiled-light'],
      'the admin read returns both works, hidden ones included, in the stored order the panel inherits');
    for (const row of admin.payload.products) {
      assert.equal(typeof row.createdAt, 'number', row.slug + ' reports when it was made');
      assert.equal(typeof row.updatedAt, 'number', row.slug + ' reports when it was last edited');
    }
    assert.equal(admin.payload.products.find((row) => row.slug === 'quiet-room').hidden, true,
      'the panel still sees the work it is allowed to hide');

    const opened = await openSite(env, session);
    assert.equal(opened.status, 200, 'the public read below needs the site open, and nothing else');
    const visitors = await call('/api/public/products', env, {});
    assert.equal(visitors.status, 200);
    assert.deepEqual(visitors.payload.products.map((row) => row.id), ['veiled-light'],
      'a hidden work stays out of the visitor list whatever the panel shows');
    for (const row of visitors.payload.products) {
      assert.equal('createdAt' in row, false, 'the public projection ships no creation time');
      assert.equal('updatedAt' in row, false, 'nor a modification time');
      assert.equal('hidden' in row, false, 'nor the admin visibility flag');
      assert.equal('displayOrder' in row, false, 'nor the admin ordering knob');
    }

    const anonymous = await call('/api/admin/products', env, {});
    assert.equal(anonymous.status, 401, 'the artwork list stays an admin read');

    const edited = await call('/api/admin/products/' + id, env, {
      method: 'PUT',
      body: { slug: 'veiled-light', title: 'نور پرده‌بر', basePriceToman: 120000000, entryFeeToman: 2000000, status: 'open', hidden: false },
      session
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.payload));
    assert.equal(edited.payload.product.updatedAt > edited.payload.product.createdAt, true,
      'an edit moves the edit time and leaves the creation time alone');
    assert.equal(edited.payload.product.createdAt, admin.payload.products.find((row) => row.slug === 'veiled-light').createdAt,
      'and an edit leaves the creation time of that row where it was');
  } finally {
    db.close();
  }
});

// Stage D5: the artworks page. The rule this stage lives or dies on is that the owner previews the catalogue rather
// than a parallel list — same projection, same order, same gate — and that previewing a closed page never opens it.
test('the artworks-page preview is the catalogue projection and admits the page is not public', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    await seedProduct(env, session, { slug: 'veiled-light' });
    await seedProduct(env, session, { slug: 'quiet-room', title: 'اتاق ساکت', hidden: true });
    await seedProduct(env, session, { slug: 'unfinished', title: 'نیمه‌کاره', status: 'draft' });

    const closed = await call('/api/admin/studio/preview/showcase', env, { session });
    assert.equal(closed.status, 200);
    assert.deepEqual(closed.payload.works.map((work) => work.id), ['veiled-light'],
      'a hidden work and a draft work are not on the page, exactly as they are not in the catalogue');
    assert.equal(closed.payload.catalogOpen, false, 'the preview states that the door is still shut');
    assert.equal(closed.payload.siteMode, 'coming_soon', 'and names the stored mode that shuts it');
    for (const work of closed.payload.works) {
      assert.equal('hidden' in work, false, 'no admin visibility flag');
      assert.equal('displayOrder' in work, false, 'no admin ordering knob');
      assert.equal('createdAt' in work, false, 'no creation time');
      assert.equal('updatedAt' in work, false, 'nor a modification time');
      assert.equal(work.sample, false, 'a real work is never marked sample');
      assert.equal(typeof work.artwork, 'string', 'the plate key is the only imagery it carries');
    }
    const visitors = await call('/api/public/products', env, {});
    assert.deepEqual(visitors.payload.products.map((row) => row.id), [], 'while the site is closed a visitor is served no catalogue at all');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action LIKE 'studio.%'").get().n, 0,
      'previewing the page is a read and writes no audit row');

    const anonymous = await call('/api/admin/studio/preview/showcase', env, {});
    assert.equal(anonymous.status, 401, 'the showcase preview is an admin read like every other studio preview');

    await openSite(env, session);
    const open = await call('/api/admin/studio/preview/showcase', env, { session });
    assert.equal(open.payload.catalogOpen, true, 'the payload follows the stored mode rather than a constant');
    const served = await call('/api/public/products', env, {});
    assert.deepEqual(JSON.parse(JSON.stringify(open.payload.works)), JSON.parse(JSON.stringify(served.payload.products)),
      'what the owner previews is what a visitor is served, item for item, in the same order, field for field');
  } finally {
    db.close();
  }
});

test('the showcase document path is a protected preview surface and not a public route', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    const loggedOut = await call('/studio/preview/showcase/', env, {});
    assert.equal(loggedOut.status, 302, 'a visitor is sent to the login page rather than shown the page under construction');
    assert.match(loggedOut.headers.get('Location'), /\/login\/$/);

    const doc = await call('/studio/preview/showcase/', env, { session });
    assert.equal(doc.status, 200);
    assert.match(doc.text, /id="zb-root"/, 'the same preview shell serves it, so one document layer covers all three shapes');
    assert.equal(doc.headers.get('X-Robots-Tag'), 'noindex, nofollow', 'the showcase preview must never be indexed');
    assert.equal(doc.headers.get('Cache-Control'), 'no-store');
    assert.match(doc.headers.get('Content-Security-Policy'), /frame-ancestors 'self'/, 'only the panel may frame it');

    const api = await call('/api/admin/studio/preview/showcase', env, { session });
    assert.equal(api.status, 200, 'and the document reads the catalogue through the admin API');

    // Reserving the slug is what stops an authored page from being reachable under a URL this document already answers.
    assert.ok(STUDIO_RESERVED_SLUGS.includes('showcase'), 'showcase must stay a reserved page slug');
    const clash = await call('/api/admin/studio/pages', env, {
      method: 'POST', body: { slug: 'showcase', kind: 'page', status: 'draft' }, session
    });
    assert.equal(clash.status, 400, 'a page cannot claim the showcase preview path');
    for (const path of ['/api/public/studio/pages/showcase', '/api/public/products/rogue']) {
      assert.notEqual((await call(path, env, {})).status, 200, path + ' stays unreachable to a visitor');
    }
  } finally {
    db.close();
  }
});

test('the shipped renderer builds the showcase from work data and nothing else', async () => {
  const { studio } = await loadRenderer();
  const works = [
    { id: 'veiled-light', name: 'نور پرده‌بر', artwork: 'art-fold', status: 'open', basePriceToman: 120000000, entryFeeToman: 2000000 },
    { id: '<img src=x onerror=alert(1)>', name: '<script>alert(2)</script>', artwork: 'javascript:alert(3)', status: 'ended', basePriceToman: 1, entryFeeToman: 1 },
    { id: 'no-plate', name: 'بی‌نقش', status: 'not-open' }
  ];
  const node = studio.renderShowcase(works, { lang: 'fa', editing: true });
  const seen = collect(node);
  // The fake element keeps its class as a property, the way every element in this file does, so the class contract is
  // read off the tree rather than out of an attribute list.
  const classes = [];
  walk(node, (item) => { if (item.className) classes.push(String(item.className)); });

  assert.equal(seen.tags.includes('script'), false, 'a work name cannot create a script element');
  assert.equal(seen.tags.includes('img'), false, 'the showcase has no image element; a plate is a styled node');
  assert.ok(seen.tags.includes('ul') && seen.tags.includes('li'), 'the page is a list of works');
  const hrefs = seen.attrs.filter(([name]) => name === 'href').map(([, value]) => value);
  assert.ok(hrefs.includes('/artwork/veiled-light/'), 'a listed work links to the artwork route the public page will use');
  for (const href of hrefs) {
    assert.equal(href.indexOf('/artwork/'), 0, 'every card links into the artwork route: ' + href);
    assert.equal(/[<>"'\s]/.test(href) || /^[a-z][a-z0-9+.-]*:/i.test(href.slice(1)), false,
      'a hostile id stays percent-encoded and can never become markup or a scheme: ' + href);
  }
  const dataWorks = seen.attrs.filter(([name]) => name === 'data-work').map(([, value]) => value);
  assert.deepEqual(dataWorks.sort(), ['<img src=x onerror=alert(1)>', 'no-plate', 'veiled-light'].sort(),
    'the preview maps a card back to its id through data, never by parsing markup');
  assert.ok(seen.texts.some((text) => text.includes('نور پرده‌بر')), 'the Persian name is drawn as text');
  assert.ok(seen.texts.some((text) => text.includes('اثر در نمایشگاه')), 'and the page counts its works in prose');
  assert.ok(classes.some((value) => value.includes('zb-plate--art-fold')), 'the plate the record names is the plate that is drawn');
  assert.ok(classes.some((value) => value.includes('zb-showcase__grid')), 'the grid the stylesheet lays out in three columns is the grid the renderer emits');
  assert.equal(seen.attrs.some(([name]) => name === 'style'), false, 'no inline style attribute is written');

  const empty = collect(studio.renderShowcase([], { lang: 'en' }));
  assert.ok(empty.texts.some((text) => /No published work/i.test(text)), 'an empty catalogue says so instead of shipping a blank grid');
  const broken = collect(studio.renderShowcase('not a list', { lang: 'fa' }));
  assert.ok(broken.tags.includes('ul'), 'a malformed input still renders a page rather than throwing');
});