// The bridge between the one place the full bilingual Terms text exists and the surface the owner publishes from.
// worker/_public/terms/index.html holds the wording; the panel edits terms_draft_fa / terms_draft_en; /terms/ renders
// an immutable terms_versions row. Nothing connected them, so the owner could not publish the existing text without
// retyping about 38,000 characters. This suite pins the connector: it must copy the wording verbatim, keep every
// undecided clause visible, fit the ceiling the database enforces, and change nothing else.
// Local evidence only: in-memory SQLite from the real store migrations, EMAIL_MODE=stub, no network, no provider,
// no deployed D1, no Cloudflare resource.

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/src/index.js';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import { extractTermsDraft } from '../scripts/lib/terms-draft-source.mjs';
import { createSession } from '../worker/src/auth.js';
import { TERMS_CRAWL_POLICY, readTermsDraft } from '../worker/src/terms-store.js';
import { TERMS_TEXT_MAX, validateTermsDraftText, validateTermsPublish } from '../worker/src/validation.js';

const root = 'https://zarbang.test';
const shippedFile = new URL('../worker/_public/terms/index.html', import.meta.url);
const seedScript = new URL('../scripts/seed-terms-draft.mjs', import.meta.url);
const storeMigrationUrl = new URL('../worker/migrations/store/', import.meta.url);
const storeMigrationNames = (await readdir(storeMigrationUrl)).filter((name) => name.endsWith('.sql')).sort();
const storeMigrationSql = new Map(await Promise.all(storeMigrationNames.map(async (name) =>
  [name, await readFile(new URL(name, storeMigrationUrl), 'utf8')])));

const shippedHtml = (await readFile(shippedFile, 'utf8')).replace(/\r\n/g, '\n');
const extracted = extractTermsDraft(shippedHtml);

// Every clause the shipped file marks as awaiting an owner decision, in the exact form the renderer will emit it:
// entity-decoded like the extractor does, then escaped like termsBodyHtml does. Comparing the rendered document
// against these strings is what proves the undecided clauses survive the copy rather than being smoothed away.
function pendingClauses(html, panelId) {
  const region = new RegExp('<section[^>]*id="' + panelId + '"[^>]*>([\\s\\S]*?)</section>').exec(html)[1];
  const escape = (value) => value.replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
  return [...region.matchAll(/<span class="pending">([\s\S]*?)<\/span>/g)]
    .map((match) => escape(match[1].replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim()));
}
const pendingFa = pendingClauses(shippedHtml, 'panel-fa');
const pendingEn = pendingClauses(shippedHtml, 'panel-en');

function createEnv() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of storeMigrationNames) db.exec(storeMigrationSql.get(name));
  const env = {
    DB: createSqliteD1(db),
    HASH_KEY: 'terms-draft-seed-test-key-0123456789',
    CUSTOMER_PASSWORD_PEPPER: 'terms-draft-seed-test-pepper-0123456789ab',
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
    CUSTOMER_REGISTRATION_ENABLED: 'true',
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
  return { status: response.status, payload, text, headers: response.headers };
}

const adminSession = async (env) => {
  const session = await createSession(env);
  return { id: session.id, token: session.token, csrf: session.csrf };
};

test('the shipped document is the only full bilingual Terms text in the repository', async () => {
  const initialSeed = await readFile(new URL('../worker/migrations/store/0001_initial.sql', import.meta.url), 'utf8');
  assert.equal(initialSeed.includes('terms_draft_'), false,
    'no migration seeds the draft rows, which is why a loader is needed at all');
  assert.equal(extracted.en.codePoints > 10000 && extracted.fa.codePoints > 10000, true,
    'both panels carry the whole agreement, not a stub');
});

test('the extraction preserves the owner wording and keeps every undecided clause', () => {
  for (const language of ['fa', 'en']) {
    const panel = extracted[language];
    assert.equal(panel.headings, 18, language + ': every section heading becomes a "# " line');
    assert.equal(panel.pending, 19, language + ': no "pending owner confirmation" marker may be dropped');
    assert.deepEqual(panel.markup, [], language + ': the extractor must leave no tag behind');
    assert.deepEqual(panel.skipped.map((block) => block.class), ['panel-note', 'panel-foot'],
      language + ': only the two blocks that describe the draft file itself are left out');
    assert.equal(panel.skipped.some((block) => /نیازمند|pending/i.test(block.class)), false);
    assert.equal(panel.value.includes('&#39;') || panel.value.includes('&quot;'), false,
      language + ': entities are decoded, because stored text is escaped again when it renders');
    assert.equal(validateTermsDraftText(panel.value, language), panel.value,
      language + ': the panel validator must leave the copied wording untouched');
    assert.ok(panel.codePoints < TERMS_TEXT_MAX,
      language + ': the text has to fit the ceiling migration 0012 enforces');
  }
  // The clauses themselves survive as readable sentences rather than as styling.
  assert.equal(extracted.fa.value.includes('نیازمند تصمیم مالک'), true);
  assert.equal(extracted.en.value.includes('owner decision'), true);
  // And the sentence that disclaims the draft lives only in the skipped note, never in the agreement.
  assert.equal(extracted.fa.value.includes('این متن هنوز نهایی نشده است'), false);
  assert.equal(extracted.en.value.includes('This text is not final'), false);
});

test('the loader is a draft writer with a local-only guard and no publishing path', async () => {
  const script = await readFile(seedScript, 'utf8');
  assert.match(script, /import \{ readTermsDraft, saveTermsDraft, TERMS_DRAFT_KEYS \} from '\.\.\/worker\/src\/terms-store\.js';/,
    'the script writes through the same function the admin PUT route calls, not its own SQL');
  assert.equal(/publishTermsDraft|INSERT INTO terms_versions/.test(script), false,
    'publishing an uneditable legal version stays the owner\'s act in the panel');
  assert.match(script, /Refusing to open a database outside worker\/\.wrangler/,
    'it cannot be pointed at an exported or attached production database');
  assert.match(script, /const occupied = \['fa', 'en'\]\.filter/, 'an existing draft is never overwritten silently');
  assert.match(script, /--force only if that is what you want/);
  assert.equal(/child_process|\bfetch\(|https\.request|net\.connect/.test(script), false,
    'it contacts no service and shells out to nothing');
});

test('the extracted text round-trips through the draft rows byte for byte', async () => {
  const { env, db } = createEnv();
  try {
    await call('/api/admin/terms/draft', env, {
      method: 'PUT', body: { fa: extracted.fa.value, en: extracted.en.value }, session: await adminSession(env)
    });
    const stored = await readTermsDraft(env);
    assert.equal(stored.fa, extracted.fa.value);
    assert.equal(stored.en, extracted.en.value);
    assert.equal(Array.from(stored.fa).length, extracted.fa.codePoints);
    assert.deepEqual(validateTermsPublish(stored).fa, extracted.fa.value,
      'the stored draft is publishable as it stands, so only the owner\'s decision is missing');
    assert.equal(db.prepare('SELECT count(*) AS total FROM terms_versions').get().total, 0,
      'drafting writes no version and opens nothing');
    const before = await call('/terms/', env);
    assert.equal(before.status, 404, 'while nothing is published the public page still answers the controlled 404');
  } finally { db.close(); }
});

test('publishing the loaded draft serves the full text and ends the draft labelling without a redeploy', async () => {
  const { env, db } = createEnv();
  try {
    const session = await adminSession(env);
    await call('/api/admin/terms/draft', env,
      { method: 'PUT', body: { fa: extracted.fa.value, en: extracted.en.value }, session });
    const published = await call('/api/admin/terms/publish', env, { method: 'POST', body: { confirm: true }, session });
    assert.equal(published.status, 200, JSON.stringify(published.payload));
    assert.equal(published.payload.version, 'zarbang-terms-v2');

    const doc = await call('/terms/', env);
    assert.equal(doc.status, 200, 'a published version is public while the shop is still closed');
    assert.match(doc.text, /<span class="version-flag" lang="en" dir="ltr">PUBLISHED<\/span>/);
    assert.equal(doc.text.includes('DRAFT'), false, 'nothing on the served page may still call it a draft');
    assert.equal(doc.text.includes('zarbang-terms-v1'), false);
    assert.equal(doc.headers.get('X-Robots-Tag'), TERMS_CRAWL_POLICY,
      'the response header states the same policy the document states about itself');
    assert.match(doc.text, new RegExp('<meta name="robots" content="' + TERMS_CRAWL_POLICY + '">'),
      'and the two are read from one constant so they cannot drift apart');
    // Headings and the last clause of each language prove the whole text is there, not a truncated copy.
    assert.equal((doc.text.match(/<h2>/g) || []).length, extracted.fa.headings + extracted.en.headings);
    assert.ok(doc.text.includes(extracted.fa.value.split('\n').pop().replace(/^# /, '')));
    assert.ok(doc.text.includes(extracted.en.value.split('\n').pop().replace(/^# /, '')));
    const undecided = [...pendingFa, ...pendingEn];
    assert.equal(undecided.length, extracted.fa.pending + extracted.en.pending);
    for (const clause of undecided) {
      assert.ok(doc.text.includes(clause), 'a clause awaiting the owner\'s decision must stay readable: ' + clause.slice(0, 40));
    }
  } finally { db.close(); }
});

test('no build-time draft flag is left to mislabel a published version', async () => {
  const source = await readFile(new URL('../worker/src/index.js', import.meta.url), 'utf8');
  const store = await readFile(new URL('../worker/src/terms-store.js', import.meta.url), 'utf8');
  assert.equal(source.includes('TERMS_IS_DRAFT'), false,
    'a constant that outlives the row it described is how a published document ends up labelled a draft');
  assert.match(source, /rendered\.headers\.set\('X-Robots-Tag', TERMS_CRAWL_POLICY\)/);
  assert.match(store, /export const TERMS_CRAWL_POLICY = 'noindex, follow';/);
});
