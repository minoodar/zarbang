import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The Pages bundle is the public surface of the repository: anything this builder emits is downloadable from
// zarbang.ir. These runs build the real output into a throwaway directory and assert both directions of the
// contract — the page must not reference a file that is missing, and no repository internals may be present.
import { PAGES_FILES, PAGES_RELOCATED, PAGES_OUTPUT_PATHS, buildPagesOutput, isForbiddenPath, listFiles } from '../scripts/build-pages.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

async function withTempDir(run) {
  const dir = await mkdtemp(join(tmpdir(), 'zarbang-pages-'));
  try { return await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('the Pages output contains exactly the allowlisted public files', async () => {
  await withTempDir(async (out) => {
    const result = await buildPagesOutput({ outDir: out });
    assert.deepEqual(result.files, [...PAGES_OUTPUT_PATHS]);
    assert.deepEqual(result.files.filter((f) => f.endsWith('.html')), ['coming-soon.html', 'index.html', 'terms/index.html'],
      'the published page, the standalone notice and the draft Terms page are the only documents');
    assert.equal(result.files.includes('_worker.js'), true, 'the output worker is what enforces the closed mode at delivery');
    assert.deepEqual(await listFiles(out), [...PAGES_OUTPUT_PATHS]);
  });
});

// The notice links to https://zarbang.ir/terms/, so the bundle must hold that document and nothing may duplicate its
// text: one editable home in the repository, relocated by the build instead of copied by hand.
test('the draft Terms page the notice links to is published once, from the Worker asset', async () => {
  await withTempDir(async (out) => {
    await buildPagesOutput({ outDir: out });
    assert.deepEqual(PAGES_RELOCATED.map((entry) => entry.to).sort(), ['terms/index.html', 'terms/terms.css', 'terms/terms.js']);
    for (const entry of PAGES_RELOCATED) {
      assert.equal(existsSync(join(out, entry.to)), true, entry.to + ' must be published for the linked page to render');
      assert.equal(PAGES_FILES.includes(entry.to), false, entry.to + ' has no repository-root copy to drift from its source');
      assert.equal(isForbiddenPath(entry.from), true, entry.from + ' stays a repository internal; only its renamed copy is public');
    }
    const notice = await readFile(join(out, 'coming-soon.html'), 'utf8');
    const hrefs = [...notice.matchAll(/href="(https:\/\/zarbang\.ir\/terms\/?)"/g)].map((m) => m[1]);
    assert.ok(hrefs.length >= 1, 'the notice must link the Terms page on the public origin');
    for (const ref of ['/terms/index.html', '/terms/terms.css', '/terms/terms.js']) {
      assert.equal(existsSync(join(out, ref.slice(1))), true, ref + ' must resolve inside the output the gate serves');
    }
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
    // Legal text is the one content that must not be edited on two paths, so the relocation is proven on bytes.
    for (const entry of PAGES_RELOCATED) {
      const published = await readFile(join(out, entry.to));
      const source = await readFile(join(repoRoot, entry.from));
      assert.equal(published.compare(source), 0, `${entry.to} must be the Worker's ${entry.from} unchanged`);
      assert.equal(published.subarray(0, 3).equals(BOM), false, `${entry.to} must not carry a UTF-8 BOM`);
    }
  });
});

test('repository internals are rejected by the path guard, including a renamed or nested copy', () => {
  const mustBlock = [
    'worker/src/index.js', 'worker/src/customer-auth.js', 'worker/_public/admin/index.html',
    'worker/_public/login/index.html', 'worker/_public/account/auth.html', 'worker/.dev.vars',
    'worker/wrangler.production.toml', 'test/customer-auth.test.js', 'migrations/store/0007_customer_accounts.sql',
    'worker/migrations/store/0008_customer_email_auth.sql', 'worker/migrations/store/0013_auction_cycle.sql',
    'worker/migrations/store/0014_auction_notifications.sql', 'worker/migrations/store/0015_bid_status_one_way.sql',
    'worker/src/auction-fees.js',
    'docs/specs/api-1.json', 'docs/visitor-statistics.md',
    'AGENTS.md', 'README.md', 'package.json', 'package-lock.json', '.dev.vars', '.wrangler/state/x',
    'node_modules/wrangler/wrangler-dist/cli.js', 'scripts/build-pages.mjs', 'admin/index.html', 'account/auth.html'
  ];
  for (const path of mustBlock) assert.equal(isForbiddenPath(path), true, `${path} must never be publishable`);

  const mustAllow = ['index.html', 'style.css', 'public.css', 'logo-dots.css', 'trust-mark.css', 'fonts.css', 'constellation.css', 'i18n.js', 'site.js', 'api-config.js', 'visitor-stats.js',
    'constellation.js', '_worker.js', 'coming-soon.html', 'robots.txt', 'sitemap.xml',
    'fonts/vazirmatn/Vazirmatn[wght].woff2', 'fonts/vazirmatn/OFL.txt', 'fonts/estedad/Estedad-FD[wght].woff2', 'fonts/estedad/OFL.txt',
    'fonts/inter/InterVariable.woff2', 'fonts/inter/LICENSE.txt', 'fonts/manrope/Manrope-latin.woff2', 'fonts/manrope/Manrope-latin-ext.woff2', 'fonts/manrope/OFL.txt'];
  for (const path of mustAllow) assert.equal(isForbiddenPath(path), false, `${path} is part of the public site`);
});

test('the crawl policy files name only the public origin', async () => {
  const robots = await readFile(join(repoRoot, 'robots.txt'), 'utf8');
  const sitemap = await readFile(join(repoRoot, 'sitemap.xml'), 'utf8');
  assert.match(robots, /^User-agent: \*$/m);
  assert.match(robots, /^Allow: \/$/m, 'the published site stays crawlable in both modes');
  assert.match(robots, /^Sitemap: https:\/\/zarbang\.ir\/sitemap\.xml$/m);
  assert.equal(/Disallow:/m.test(robots), false, 'no path is disallowed by robots; the closed mode is declared with noindex instead');
  assert.equal(/api\.zarbang\.ir|admin|login|account/i.test(robots.replace(/^#.*$/gm, '')), false,
    'the Worker-hosted surfaces are governed by their own headers, never by this file');
  const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  assert.deepEqual(locs, ['https://zarbang.ir/'], 'the one-page site has exactly one URL to submit');
  for (const url of locs) assert.match(url, /^https:\/\/zarbang\.ir\/$/);
});

test('the build refuses to publish when a required source is absent, replaced by a directory, or a symlink', async () => {
  await withTempDir(async (dir) => {
    const source = join(dir, 'repo');
    const out = join(dir, 'out');
    await mkdir(source, { recursive: true });
    for (const file of PAGES_FILES) {
      const dest = join(source, file);
      await mkdir(dirname(dest), { recursive: true });
      await copyFile(join(repoRoot, file), dest);
    }
    for (const entry of PAGES_RELOCATED) {
      const dest = join(source, entry.from);
      await mkdir(dirname(dest), { recursive: true });
      await copyFile(join(repoRoot, entry.from), dest);
    }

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
