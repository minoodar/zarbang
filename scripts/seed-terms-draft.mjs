// LOCAL-ONLY Terms draft loader. This is a developer CLI, NOT an HTTP route and NOT part of the Worker.
//
// The full bilingual Terms text exists in exactly one place: worker/_public/terms/index.html. The admin panel edits
// the terms_draft_fa / terms_draft_en rows in site_settings, and /terms/ renders an immutable row of terms_versions,
// so without this tool the owner would have to retype about 38,000 characters before a first publish is possible.
// The script copies the shipped wording into the draft rows through saveTermsDraft, the same function the panel's
// PUT route calls, so the stored text is the text that route would have stored.
//
// What it deliberately does not do:
//   * It never publishes. Publishing writes an uneditable row (the terms_versions triggers reject UPDATE and DELETE)
//     and is the owner's legal acceptance, taken in the panel after the clauses marked "pending owner confirmation"
//     have been decided. Those clauses stay in the draft as plain sentences so nothing is silently dropped.
//   * It never touches a deployed database. It refuses to open any SQLite file outside worker/.wrangler, so it cannot
//     be pointed at an exported or attached production database.
//   * It never overwrites an existing draft. If either row already holds text, the run stops unless --force is given,
//     because that text may be the owner's own editing.
//
// Usage:
//   node scripts/seed-terms-draft.mjs --check          # report only, writes nothing
//   node scripts/seed-terms-draft.mjs                  # load both languages into the local draft rows
//   node scripts/seed-terms-draft.mjs --force          # replace draft rows that already hold text
//   node scripts/seed-terms-draft.mjs --dump .review   # also write the extracted text to <dir>/terms-draft-<lang>.txt
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteD1 } from './lib/sqlite-d1.mjs';
import { extractTermsDraft } from './lib/terms-draft-source.mjs';
import { readTermsDraft, saveTermsDraft, TERMS_DRAFT_KEYS } from '../worker/src/terms-store.js';
import { TERMS_TEXT_MAX, validateTermsDraftText } from '../worker/src/validation.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const WRANGLER_DIR = resolve(ROOT, 'worker/.wrangler');
const SOURCE_FILE = resolve(ROOT, 'worker/_public/terms/index.html');
const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const argValue = (flag) => {
  const index = args.indexOf(flag);
  return index === -1 ? null : args[index + 1] || null;
};

function fail(lines) {
  for (const line of lines) console.error(line);
  process.exit(1);
}

function findLocalD1() {
  const override = argValue('--db');
  if (override) {
    const full = resolve(override);
    if (!full.replace(/\\/g, '/').startsWith(WRANGLER_DIR.replace(/\\/g, '/') + '/')) {
      fail([
        'Refusing to open a database outside worker/.wrangler: ' + full,
        'This tool writes to the local development database only. Pass a file under worker/.wrangler, or omit --db.'
      ]);
    }
    return full;
  }
  const dir = resolve(WRANGLER_DIR, 'state/v3/d1/miniflare-D1DatabaseObject');
  if (!existsSync(dir)) return null;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.sqlite')) continue;
    const full = resolve(dir, name);
    let probe;
    try {
      probe = new DatabaseSync(full, { readOnly: true });
      if (probe.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='site_settings' LIMIT 1").get()) return full;
    } catch (_) {
      /* another file may be locked or not a D1 database; keep scanning */
    } finally {
      try { probe?.close(); } catch (_) { /* ignore */ }
    }
  }
  return null;
}

if (!existsSync(SOURCE_FILE)) fail(['Shipped Terms document not found at ' + SOURCE_FILE]);
const html = readFileSync(SOURCE_FILE, 'utf8').replace(/\r\n/g, '\n');
const draft = extractTermsDraft(html);
const report = [];

for (const language of ['fa', 'en']) {
  const panel = draft[language];
  let clean;
  try {
    clean = validateTermsDraftText(panel.value, language);
  } catch (error) {
    fail(['The shipped ' + language + ' text was rejected by the panel validator: ' + error.message]);
  }
  if (clean !== panel.value) {
    fail([
      'The ' + language + ' extraction changed under validation (' + panel.codePoints + ' -> ' + Array.from(clean).length
      + ' code points). The draft must be loaded from text the validator leaves untouched, so nothing is stored.'
    ]);
  }
  if (panel.markup.length) {
    fail(['The ' + language + ' panel holds markup the extractor does not understand: ' + panel.markup.join(' ')]);
  }
  report.push(language + ': ' + panel.codePoints + ' code points, ' + panel.headings + ' headings, '
    + panel.pending + ' clauses awaiting an owner decision, '
    + (TERMS_TEXT_MAX - panel.codePoints) + ' code points of room before the ' + TERMS_TEXT_MAX + ' ceiling ('
    + panel.skipped.map((block) => 'skipped ' + block.class).join(', ') + ')');
}

const dumpDir = argValue('--dump');
if (dumpDir) {
  const dir = resolve(dumpDir);
  mkdirSync(dir, { recursive: true });
  for (const language of ['fa', 'en']) {
    writeFileSync(resolve(dir, 'terms-draft-' + language + '.txt'), draft[language].value, 'utf8');
  }
  console.log('extracted text written to ' + dir);
}

console.log('Terms source: ' + SOURCE_FILE);
for (const line of report) console.log(line);
console.log('Total undecided clauses: ' + draft.pending + ' spans = ' + draft.en.pending + ' bilingual decisions.');
console.log('Nothing is published by this tool, and no terms_versions row is written: the published text is uneditable, so it is the owner\'s act alone.');

if (has('--check')) {
  console.log('--check: no database was opened and nothing was written.');
  process.exit(0);
}

const dbPath = findLocalD1();
if (!dbPath) {
  fail([
    'Could not locate the local D1 file under worker/.wrangler.',
    'Start the Worker once with "npm run dev" so the local database exists, or pass --db <path>.'
  ]);
}

const db = new DatabaseSync(dbPath);
const env = { DB: createSqliteD1(db), ENVIRONMENT: 'local' };
const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() || []).map((row) => row.name));
if (!tables.has('site_settings')) {
  db.close();
  fail(['This database has no site_settings table. Apply the store migrations locally first:',
    '  npx wrangler d1 migrations apply zarbang-local --local --config worker/wrangler.toml']);
}
const existing = await readTermsDraft(env);
const occupied = ['fa', 'en'].filter((language) => existing[language].trim() !== '');
if (occupied.length && !has('--force')) {
  db.close();
  fail([
    'Local D1 database: ' + dbPath,
    'The draft rows already hold text for: ' + occupied.map((language) => TERMS_DRAFT_KEYS[language]
      + ' (' + Array.from(existing[language]).length + ' code points)').join(', ') + '.',
    'Loading the shipped text would discard that editing. Re-run with --force only if that is what you want.'
  ]);
}

await saveTermsDraft(env, { fa: draft.fa.value, en: draft.en.value });
const stored = await readTermsDraft(env);
const versions = tables.has('terms_versions')
  ? (await env.DB.prepare('SELECT count(*) AS total FROM terms_versions').first())?.total ?? 0
  : 'table absent';
db.close();

console.log('Local D1 database: ' + dbPath);
for (const language of ['fa', 'en']) {
  const same = stored[language] === draft[language].value;
  console.log('read-back ' + TERMS_DRAFT_KEYS[language] + ': ' + Array.from(stored[language]).length
    + ' code points, byte-identical to the source text: ' + (same ? 'yes' : 'NO')
    + ', updated_at ' + stored.updatedAt[language]);
  if (!same) process.exitCode = 1;
}
console.log('terms_versions rows after the run: ' + versions
  + (versions === 0 ? ' — /terms/ still answers the controlled 404 until the owner publishes.' : ''));
if (process.exitCode) {
  console.error('A read-back did not match. The draft rows were changed; check them in the admin panel before publishing.');
}
