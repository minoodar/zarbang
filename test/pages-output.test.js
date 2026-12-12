import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The Pages bundle is the public surface of the repository: anything this builder emits is downloadable from
// zarbang.ir. These runs build the real output into a throwaway directory and assert both directions of the
// contract — the page must not reference a file that is missing, and no repository internals may be present.
import { PAGES_FILES, buildPagesOutput, isForbiddenPath, listFiles } from '../scripts/build-pages.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

async function withTempDir(run) {
  const dir = await mkdtemp(join(tmpdir(), 'zarbang-pages-'));
  try { return await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('the Pages output contains exactly the allowlisted public files', async () => {
  await withTempDir(async (out) => {
    const result = await buildPagesOutput({ outDir: out });
    assert.deepEqual(result.files, [...PAGES_FILES].sort());
    assert.equal(result.files.filter((f) => f.endsWith('.html')).length, 1, 'index.html must be the only document');
    assert.deepEqual(await listFiles(out), [...PAGES_FILES].sort());
  });
});

test('every local reference in index.html resolves inside the output', async () => {
  await withTempDir(async (out) => {
    await buildPagesOutput({ outDir: out });
    const html = await readFile(join(out, 'index.html'), 'utf8');
    const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
    const local = refs
      .filter((r) => !/^(?:[a-z]+:|\/\/|#|mailto:|tel:)/i.test(r))
      .map((r) => r.split('?')[0].split('#')[0])
      .filter(Boolean);
    assert.ok(local.length >= 7, `expected the stylesheet and script references to be found, got ${JSON.stringify(local)}`);
    for (const ref of local) {
      assert.ok(existsSync(join(out, ref)), `index.html references ${ref}, which the Pages output does not publish`);
    }
  });
});

test('the published copies are byte-identical to their sources and free of a BOM', async () => {
  await withTempDir(async (out) => {
    await buildPagesOutput({ outDir: out });
    for (const file of PAGES_FILES) {
      const published = await readFile(join(out, file));
      const source = await readFile(join(repoRoot, file));
      assert.equal(published.compare(source), 0, `${file} must be copied without transformation`);
      assert.equal(published.subarray(0, 3).equals(BOM), false, `${file} must not carry a UTF-8 BOM`);
    }
  });
});

test('repository internals are rejected by the path guard, including a renamed or nested copy', () => {
  const mustBlock = [
    'worker/src/index.js', 'worker/src/customer-auth.js', 'worker/_public/admin/index.html',
    'worker/_public/login/index.html', 'worker/_public/account/auth.html', 'worker/.dev.vars',
    'worker/wrangler.production.toml', 'test/customer-auth.test.js', 'migrations/store/0007_customer_accounts.sql',
    'worker/migrations/store/0008_customer_email_auth.sql', 'docs/specs/api-1.json', 'docs/visitor-statistics.md',
    'AGENTS.md', 'README.md', 'package.json', 'package-lock.json', '.dev.vars', '.wrangler/state/x',
    'node_modules/wrangler/wrangler-dist/cli.js', 'scripts/build-pages.mjs', 'admin/index.html', 'account/auth.html'
  ];
  for (const path of mustBlock) assert.equal(isForbiddenPath(path), true, `${path} must never be publishable`);

  const mustAllow = ['index.html', 'style.css', 'public.css', 'logo-dots.css', 'trust-mark.css', 'site.js', 'api-config.js', 'visitor-stats.js'];
  for (const path of mustAllow) assert.equal(isForbiddenPath(path), false, `${path} is part of the public site`);
});

test('the build refuses to publish when a required source is absent, replaced by a directory, or a symlink', async () => {
  await withTempDir(async (dir) => {
    const source = join(dir, 'repo');
    const out = join(dir, 'out');
    await mkdir(source, { recursive: true });
    for (const file of PAGES_FILES) await copyFile(join(repoRoot, file), join(source, file));

    await rm(join(source, 'visitor-stats.js'));
    await assert.rejects(() => buildPagesOutput({ sourceRoot: source, outDir: out }), /missing Pages source/);

    await mkdir(join(source, 'visitor-stats.js'), { recursive: true });
    await assert.rejects(() => buildPagesOutput({ sourceRoot: source, outDir: out }), /not a regular file/);
    await rm(join(source, 'visitor-stats.js'), { recursive: true, force: true });
    await copyFile(join(repoRoot, 'visitor-stats.js'), join(source, 'visitor-stats.js'));

    // Windows only permits unprivileged symlinks in a few setups; skip that branch rather than reporting a failure
    // the developer machine never sees.
    const outside = join(dir, 'outside.js');
    await writeFile(outside, 'export const injected = true;\n');
    await rm(join(source, 'api-config.js'));
    try {
      await symlinkSync(outside, join(source, 'api-config.js'), 'file');
    } catch (error) {
      await copyFile(join(repoRoot, 'api-config.js'), join(source, 'api-config.js'));
      return;
    }
    await assert.rejects(() => buildPagesOutput({ sourceRoot: source, outDir: out }), /must not be a symlink/);
    await rm(join(source, 'api-config.js'));
  });
});
