#!/usr/bin/env node
// Builds the Cloudflare Pages output directory from an explicit allowlist instead of the repository root.
//
// The Pages project published the repository root, so every committed path became downloadable from zarbang.ir.
// An allowlist is the only shape that stays safe as the repository grows: a new internal file is not published
// until someone names it here, whereas a denylist has to be edited for each new secret-bearing path. The build
// writes exactly the files the published page requests, and exits non-zero on any mismatch so a Pages build
// fails rather than publishing a partial or over-broad site.
import { cp, lstat, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// The runtime closure of the published page, measured from the live site: index.html loads these stylesheets and
// scripts, and no other Pages-origin file is ever requested. `auctions.json` is deliberately absent — the page
// keeps its sample cards inline and does not fetch it.
//
// `i18n.js` and `fonts.css` are the shared localisation and font layer for both public documents. The five WOFF2
// faces are the selected production cuts and their OFL v1.1 license files ship alongside them, so every font request
// stays same-origin under the strict CSP. The original `fonts/` inventory stays in the repository, but only these
// named files are published.
//
// `constellation.css` and `constellation.js` are shared by both documents: they carry the particle field, the
// star-to-UI morph stages and the notice layout, and they stay in the allowlist because the closed-site notice
// needs them to render at all.
//
// The last four entries are not referenced by index.html and are listed here on purpose:
//   `_worker.js` is the Pages output worker (Advanced Mode) that enforces the coming_soon mode before any byte of the
//     published page is delivered. Its presence in the output is what makes Pages run it first.
//   `coming-soon.html` is the document that worker answers `/` with while the site is closed.
//   `robots.txt` and `sitemap.xml` are the crawl policy for the origin, which a crawler requests without ever
//     loading the page, so they cannot be discovered from any reference in the markup.
export const PAGES_FILES = Object.freeze([
  'index.html',
  'style.css',
  'public.css',
  'logo-dots.css',
  'trust-mark.css',
  'fonts.css',
  'constellation.css',
  'i18n.js',
  'site.js',
  'api-config.js',
  'visitor-stats.js',
  'constellation.js',
  'fonts/vazirmatn/Vazirmatn[wght].woff2',
  'fonts/vazirmatn/OFL.txt',
  'fonts/estedad/Estedad-FD[wght].woff2',
  'fonts/estedad/OFL.txt',
  'fonts/inter/InterVariable.woff2',
  'fonts/inter/LICENSE.txt',
  'fonts/manrope/Manrope-latin.woff2',
  'fonts/manrope/Manrope-latin-ext.woff2',
  'fonts/manrope/OFL.txt',
  '_worker.js',
  'coming-soon.html',
  'robots.txt',
  'sitemap.xml'
]);

// One document on the public origin has its editable home somewhere else in the repository, and it is published here
// as a rename rather than a second copy: the Terms draft lives with the Worker assets, because that is the file the
// owner edits and the only text that may ever become the published version. Duplicating it under the repository root
// would give the legal text two homes that drift apart. The bytes are staged unchanged, so `zarbang.ir/terms/` shows
// exactly what a Worker deploy would show.
export const PAGES_RELOCATED = Object.freeze([
  { from: 'worker/_public/terms/index.html', to: 'terms/index.html' },
  { from: 'worker/_public/terms/terms.css', to: 'terms/terms.css' },
  { from: 'worker/_public/terms/terms.js', to: 'terms/terms.js' }
]);

// Every path the built directory ends up holding, in the order a comparison of the produced tree expects.
export const PAGES_OUTPUT_PATHS = Object.freeze(
  [...PAGES_FILES, ...PAGES_RELOCATED.map((entry) => entry.to)].sort()
);

// Segments and extensions that identify repository internals. Re-checked against the produced tree so an
// allowlist edit cannot silently publish them.
const FORBIDDEN_SEGMENTS = new Set([
  'worker', 'test', 'tests', 'docs', 'scripts', 'migrations', 'node_modules', '.wrangler', '.git',
  'admin', 'account', 'login', 'specs', 'sessions', 'secrets', 'vendor'
]);
const FORBIDDEN_NAMES = new Set(['AGENTS.md', 'README.md', 'package.json', 'package-lock.json', '.dev.vars', '.env', 'auctions.json']);
const FORBIDDEN_SUFFIXES = ['.sql', '.toml', '.log', '.md', '.map', '.vars', '.env'];

export function isForbiddenPath(relativePath) {
  const parts = relativePath.split('/');
  if (parts.some((part) => FORBIDDEN_SEGMENTS.has(part) || FORBIDDEN_NAMES.has(part))) return true;
  if (parts.some((part) => part.startsWith('.env') || part.startsWith('.dev.vars'))) return true;
  const base = parts[parts.length - 1];
  return FORBIDDEN_SUFFIXES.some((suffix) => base.toLowerCase().endsWith(suffix));
}

async function readSource(sourceRoot, file) {
  if (file.startsWith('/') || /^[A-Za-z]:/.test(file) || file.split('/').includes('..')) {
    throw new Error(`Pages allowlist entry must be a relative path inside the repository: ${file}`);
  }
  const absolute = join(sourceRoot, file);
  const info = await lstat(absolute).catch(() => null);
  if (!info) throw new Error(`missing Pages source: ${file}`);
  if (info.isSymbolicLink()) throw new Error(`Pages source must not be a symlink: ${file}`);
  if (!info.isFile()) throw new Error(`Pages source is not a regular file: ${file}`);
  const contents = await readFile(absolute);
  if (contents.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) {
    throw new Error(`Pages source carries a UTF-8 BOM: ${file}`);
  }
  return contents;
}

export async function listFiles(dir) {
  const found = [];
  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) { await walk(full); continue; }
      found.push(relative(dir, full).split(sep).join('/'));
    }
  }
  await walk(dir);
  return found.sort();
}

export async function buildPagesOutput({ sourceRoot = REPO_ROOT, outDir } = {}) {
  const base = resolve(sourceRoot);
  const target = resolve(outDir || join(base, 'dist', 'pages'));

  const staged = [];
  for (const file of PAGES_FILES) staged.push({ file, source: file, contents: await readSource(base, file) });
  for (const entry of PAGES_RELOCATED) staged.push({ file: entry.to, source: entry.from, contents: await readSource(base, entry.from) });

  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  for (const { file, source } of staged) {
    const dest = join(target, file);
    if (relative(target, dest).startsWith('..')) throw new Error(`Pages source escapes the output directory: ${file}`);
    await mkdir(dirname(dest), { recursive: true });
    await cp(join(base, source), dest);
  }

  const produced = await listFiles(target);
  const expected = [...PAGES_OUTPUT_PATHS];
  if (produced.join('|') !== expected.join('|')) {
    throw new Error(`Pages output does not match the allowlist. expected=${JSON.stringify(expected)} got=${JSON.stringify(produced)}`);
  }
  for (const path of produced) {
    if (isForbiddenPath(path)) throw new Error(`forbidden path in Pages output: ${path}`);
  }
  return { outDir: target, files: produced };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = await buildPagesOutput({ outDir: process.argv[2] ? resolve(process.argv[2]) : undefined });
  console.log(`Pages output directory: ${relative(REPO_ROOT, result.outDir).split(sep).join('/')}`);
  for (const file of result.files) console.log(`  + ${file}`);
  console.log(`${result.files.length} file(s) published; every other repository path is excluded.`);
}
