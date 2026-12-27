// LOCAL-ONLY media library importer. This is a developer CLI, NOT an HTTP route and NOT part of the Worker. It reads
// image files that already exist on this machine, learns their real format and pixel dimensions from their own
// headers, hashes them, and files what it learned in the local wrangler D1 database through the same importAssets()
// the admin panel calls.
//
// It is the whole of what Phase E4 can do with bytes: the library records a description of a file, and no byte is
// uploaded, copied or served anywhere. There is no bucket, no KV namespace, no fetch, no SDK and no network call in
// this file, and the backend it selects (local-sample) is structurally incapable of delivering a file. Choosing a
// real store later is an Owner decision recorded in docs/media-storage-platform-review.md, not something this script
// pre-empts.
//
// Safety:
//   * It refuses to run unless the SQLite file it found lives under worker/.wrangler, so it cannot be pointed at an
//     exported or attached production database. Nothing outside the local dev database is opened for writing.
//   * It pins ENVIRONMENT to "local" and MEDIA_BACKEND to the sample backend for its own process only. It does not
//     edit worker/.dev.vars, so no configuration file gains an enablement value from running this tool.
//   * It never sends a path, a filename or an object key it was given: the key is derived from the digest, exactly as
//     the store does it, and the file contents stay on disk.
//   * A file whose header is not one of the four accepted raster formats is reported and skipped, not filed.
//
// Usage:
//   node scripts/media-sample-import.mjs photo.png art.webp      # file specific local files
//   node scripts/media-sample-import.mjs --dir .review/admin-browser
//   node scripts/media-sample-import.mjs --dir .review/admin-browser --limit 6 --prefix "review"
//   node scripts/media-sample-import.mjs photo.png --attach p1 --slot main
//   node scripts/media-sample-import.mjs --list                  # what the library currently holds
//   node scripts/media-sample-import.mjs --db <path>             # a specific local .sqlite file
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteD1 } from './lib/sqlite-d1.mjs';
import { importAssets, listAssets, mediaStatus, setProductMedia } from '../worker/src/media-store.js';
import { MEDIA_IMPORT_MAX, MEDIA_GALLERY_MAX, sniffImageHeader } from '../worker/src/media-schema.js';

const BANNER = 'LOCAL ONLY — this tool files descriptions of local files. It uploads nothing and serves nothing.';
const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const WRANGLER_DIR = resolve(ROOT, 'worker/.wrangler');
const EXTENSIONS = { png: 'png', jpg: 'jpeg', jpeg: 'jpeg', webp: 'webp', avif: 'avif' };
const MAX_BYTES = 26214400;

const args = process.argv.slice(2);
const argValue = (flag) => {
  const index = args.indexOf(flag);
  return index === -1 ? null : args[index + 1];
};
const hasFlag = (flag) => args.includes(flag);
const wanted = args.filter((value, index) => !value.startsWith('--') && !args[index - 1]?.startsWith('--'));
const limit = Number(argValue('--limit') || 20);
const slot = argValue('--slot') || 'main';

if (!Number.isSafeInteger(limit) || limit < 1 || limit > MEDIA_IMPORT_MAX) {
  console.error('--limit must be an integer between 1 and ' + MEDIA_IMPORT_MAX + '.');
  process.exit(1);
}
if (!['main', 'cover', 'gallery'].includes(slot)) {
  console.error('--slot must be main, cover or gallery.');
  process.exit(1);
}

function findLocalD1() {
  const override = argValue('--db');
  if (override) {
    const full = resolve(override);
    if (!full.startsWith(WRANGLER_DIR + '/')) {
      console.error('Refusing to open a database outside worker/.wrangler: ' + full);
      console.error('This tool writes to the local development database only. Pass a file under worker/.wrangler, or omit --db.');
      process.exit(1);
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
      if (probe.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='products' LIMIT 1").get()) return full;
    } catch (_) {
      /* another file may be locked or not a D1 database; keep scanning */
    } finally {
      try { probe?.close(); } catch (_) { /* ignore */ }
    }
  }
  return null;
}

const dbPath = findLocalD1();
if (!dbPath) {
  console.error('Could not locate the local D1 file under worker/.wrangler.');
  console.error('Start the Worker once with "npm run dev" so the local database exists, or pass --db <path>.');
  process.exit(1);
}

const db = new DatabaseSync(dbPath);
const env = { DB: createSqliteD1(db), ENVIRONMENT: 'local', MEDIA_BACKEND: 'local-sample' };

function describe(status) {
  const line = 'Installed: ' + (status.installed ? 'yes' : 'no')
    + ' | backend: ' + (status.backend || 'none selected')
    + ' | writes: ' + (status.writable ? 'allowed (local sample)' : 'refused')
    + ' | bytes served: ' + (status.servesBytes ? 'yes' : 'no');
  const counts = status.counts && status.counts.available !== false ? status.counts : null;
  return counts ? [line, 'Library: ' + counts.assets + ' image(s), ' + counts.bytes + ' described bytes, '
    + counts.links + ' artwork link(s) (' + counts.attached + ' attached, ' + counts.detached + ' unattached).']
    : [line, 'Library: ' + (status.reason || 'the media tables are not present.')];
}

const status = await mediaStatus(env);
console.log(BANNER);
console.log('Local D1 database: ' + dbPath);
for (const line of describe(status)) console.log(line);

if (!status.installed) {
  console.error('\nRefusing to import: migration 0021_media_library.sql has not been applied to this local database.');
  console.error('Apply it locally with:  npx wrangler d1 migrations apply zarbang-local --local --config worker/wrangler.toml');
  console.error('Nothing in this phase applies it for you, and no deployed database is in scope.');
  db.close();
  process.exit(1);
}

if (hasFlag('--list')) {
  const listed = await listAssets(env, new URLSearchParams({ limit: String(Math.min(limit, MEDIA_IMPORT_MAX)), sort: 'recent' }));
  if (!listed.length) console.log('\nThe library is empty.');
  for (const asset of listed) {
    console.log('\n' + asset.label + '  [' + asset.id + ']');
    console.log('  ' + asset.format + ' · ' + asset.width + '×' + asset.height + ' · ' + asset.byteLength + ' bytes · used by '
      + asset.uses + ' artwork(s)');
    console.log('  ' + asset.digest);
  }
  db.close();
  process.exit(0);
}

let files = wanted.map((value) => resolve(value));
if (argValue('--dir')) {
  const dir = resolve(argValue('--dir'));
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    console.error('No such directory: ' + dir);
    db.close();
    process.exit(1);
  }
  files = files.concat(readdirSync(dir).filter((name) => EXTENSIONS[name.toLowerCase().split('.').pop()])
    .map((name) => resolve(dir, name)));
}
files = Array.from(new Set(files)).sort();
if (!files.length) {
  console.error('No image files were named. Pass paths, or --dir <folder> to scan a folder for png/jpg/jpeg/webp/avif.');
  db.close();
  process.exit(1);
}
if (files.length > limit) files = files.slice(0, limit);

const items = [];
const refused = [];
for (const path of files) {
  const format = EXTENSIONS[String(path).toLowerCase().split('.').pop()];
  let bytes;
  try {
    bytes = new Uint8Array(readFileSync(path));
  } catch (error) {
    refused.push([path, 'could not be read: ' + (error && error.message ? error.message : String(error))]);
    continue;
  }
  if (!format) { refused.push([path, 'has an extension the library does not accept']); continue; }
  if (bytes.byteLength > MAX_BYTES) { refused.push([path, 'is larger than the ' + MAX_BYTES + '-byte ceiling']); continue; }
  const facts = sniffImageHeader(bytes);
  if (!facts) { refused.push([path, 'is not a readable png/jpeg/webp/avif header, or exceeds the pixel ceilings']); continue; }
  if (facts.format !== format) { refused.push([path, 'claims a ' + format + ' file but its header says ' + facts.format]); continue; }
  const label = (argValue('--prefix') ? String(argValue('--prefix')) + ' ' : '')
    + path.split(/[\\/]/).pop().replace(/\.[a-z0-9]+$/i, '');
  items.push({
    label: label.slice(0, 80),
    format: facts.format,
    byteLength: bytes.byteLength,
    width: facts.width,
    height: facts.height,
    digest: createHash('sha256').update(bytes).digest('hex')
  });
}

for (const [path, reason] of refused) console.log('skipped: ' + path + ' — ' + reason);
if (!items.length) {
  console.error('Nothing could be filed from the files named. No row was written.');
  db.close();
  process.exit(1);
}

const created = [];
const known = [];
for (let index = 0; index < items.length; index += MEDIA_IMPORT_MAX) {
  const batch = await importAssets(env, { items: items.slice(index, index + MEDIA_IMPORT_MAX), confirm: true });
  for (const asset of batch.created) created.push(asset);
  for (const asset of batch.created.concat(batch.existing)) if (!known.some((row) => row.id === asset.id)) known.push(asset);
  console.log('\nFiled ' + batch.created.length + ' new and ' + batch.existing.length + ' already-known image(s)'
    + ' (' + known.length + ' total known to this run).');
}
for (const asset of created) {
  console.log('  ' + asset.id + '  ' + asset.label + '  ' + asset.format + ' ' + asset.width + '×' + asset.height
    + '  ' + asset.byteLength + 'B  ' + asset.digest.slice(0, 16) + '…');
  console.log('     key: ' + asset.objectKey + '  (not an address; nothing serves it)');
}

const productId = argValue('--attach');
if (productId) {
  if (!known.length) {
    console.error('\nNo image from this run could be filed, so nothing was attached. Use --list to find an existing image id.');
  } else {
    const ids = known.map((asset) => asset.id);
    const change = slot === 'gallery' ? { gallery: ids.slice(0, MEDIA_GALLERY_MAX) } : { [slot]: ids[0] };
    const result = await setProductMedia(env, productId, change);
    console.log('\nAttached to artwork ' + productId + ' as ' + slot + ': main='
      + (result.media.main ? result.media.main.label : 'none') + ', cover='
      + (result.media.cover ? result.media.cover.label : 'none') + ', gallery=' + result.media.gallery.length + '.');
  }
}

console.log('\nDone. Open the admin panel at /admin/ (local dev) on the "کتابخانهٔ تصویرها" tab to see, search,'
  + ' rename, attach or delete these rows. The panel will report that no picture can be displayed, because that is'
  + ' the truth until the Owner selects a byte backend.');
db.close();
