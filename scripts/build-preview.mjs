#!/usr/bin/env node
// Builds the isolated preview asset bundle into dist/preview for the owner-only preview Worker.
//
// This is a separate allowlist and output directory on purpose: the public Pages allowlist stays untouched, and the
// preview bundle adds only the account documents, their shared stylesheet/i18n layer, the display-only preview
// script, and the preview banner plus visitor-stats stub. Real account scripts (auth.js, account.js, dashboard.js),
// admin/login assets, the Pages output worker and the coming-soon document are never copied here.
import { cp, lstat, mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PAGES_FILES, isForbiddenPath, listFiles } from './build-pages.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PAGES_ONLY = new Set(['_worker.js', 'coming-soon.html', 'robots.txt', 'sitemap.xml']);

export const PREVIEW_PUBLIC_FILES = Object.freeze(PAGES_FILES.filter((file) => !PAGES_ONLY.has(file)));
export const PREVIEW_ACCOUNT_FILES = Object.freeze([
  'account/auth.html',
  'account/index.html',
  'account/dashboard.html',
  'account/account.css',
  'account/i18n.js',
  'account/preview-account.js'
]);
// Preview-only UI files. They ship in the preview bundle and nowhere else: the public Pages allowlist never carries
// them, so the shipped landing page is unchanged while every preview document can be labelled and guarded.
const PREVIEW_UI_FILES = Object.freeze(['preview-notice.css', 'preview-notice.js']);
export const PREVIEW_FILES = Object.freeze([...PREVIEW_PUBLIC_FILES, ...PREVIEW_ACCOUNT_FILES, ...PREVIEW_UI_FILES]);

// Two preview bundle paths deliberately resolve to different sources: the banner assets are preview-only, and the
// visitor heartbeat is replaced by a stub so the preview page issues no statistics request.
const PREVIEW_SOURCE_OVERRIDES = new Map([
  ['account/preview-account.js', 'worker/preview-account.js'],
  ['preview-notice.css', 'worker/preview-notice.css'],
  ['preview-notice.js', 'worker/preview-notice.js'],
  ['visitor-stats.js', 'worker/preview-visitor-stats.js']
]);

export function previewSource(file) {
  const override = PREVIEW_SOURCE_OVERRIDES.get(file);
  if (override) return override;
  if (file.startsWith('account/')) return 'worker/_public/account/' + file.slice('account/'.length);
  return file;
}

async function readSource(sourceRoot, file) {
  const sourceFile = previewSource(file);
  if (sourceFile.startsWith('/') || /^[A-Za-z]:/.test(sourceFile) || sourceFile.split('/').includes('..')) {
    throw new Error(`Preview allowlist entry must be a relative path inside the repository: ${file}`);
  }
  const absolute = join(sourceRoot, sourceFile);
  const info = await lstat(absolute).catch(() => null);
  if (!info) throw new Error(`missing Preview source: ${sourceFile}`);
  if (info.isSymbolicLink()) throw new Error(`Preview source must not be a symlink: ${sourceFile}`);
  if (!info.isFile()) throw new Error(`Preview source is not a regular file: ${sourceFile}`);
  const contents = await readFile(absolute);
  if (contents.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) {
    throw new Error(`Preview source carries a UTF-8 BOM: ${sourceFile}`);
  }
  return contents;
}

export async function buildPreviewOutput({ sourceRoot = REPO_ROOT, outDir } = {}) {
  const base = resolve(sourceRoot);
  const target = resolve(outDir || join(base, 'dist', 'preview'));

  for (const file of PREVIEW_PUBLIC_FILES) {
    if (isForbiddenPath(file)) throw new Error(`forbidden public path in Preview allowlist: ${file}`);
  }
  const staged = [];
  for (const file of PREVIEW_FILES) staged.push({ file, contents: await readSource(base, file) });

  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  for (const { file, contents } of staged) {
    const dest = join(target, file);
    if (relative(target, dest).startsWith('..')) throw new Error(`Preview source escapes the output directory: ${file}`);
    await mkdir(dirname(dest), { recursive: true });
    await cp(join(base, previewSource(file)), dest);
    const written = await readFile(dest);
    if (written.compare(contents) !== 0) throw new Error(`Preview copy is not byte-identical: ${file}`);
  }

  const produced = await listFiles(target);
  const expected = [...PREVIEW_FILES].sort();
  if (produced.join('|') !== expected.join('|')) {
    throw new Error(`Preview output does not match the allowlist. expected=${JSON.stringify(expected)} got=${JSON.stringify(produced)}`);
  }
  return { outDir: target, files: produced };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = await buildPreviewOutput({ outDir: process.argv[2] ? resolve(process.argv[2]) : undefined });
  console.log(`Preview output directory: ${relative(REPO_ROOT, result.outDir).split(sep).join('/')}`);
  for (const file of result.files) console.log(`  + ${file}`);
  console.log(`${result.files.length} file(s) written for the isolated preview Worker.`);
}
