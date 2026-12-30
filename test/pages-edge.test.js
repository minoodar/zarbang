import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import edge from '../_worker.js';
import { buildPagesOutput } from '../scripts/build-pages.mjs';

// The Pages output worker is the delivery-level half of Managed Site Mode: it runs before Pages answers from the
// bundle, so it is the only place the closed mode can hold against a visitor or a crawler that never executes the
// page script. These runs call the real module against a stubbed asset binding and a stubbed network so each promise
// is checked on its own: the closed bytes carry no catalog, the open mode is byte-identical to the bundle, every
// failure falls back to the published site, and no path outside the two gated ones is ever rewritten.
// Local evidence only: nothing here reaches a deployed origin.

const INDEX = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const NOTICE = await readFile(new URL('../coming-soon.html', import.meta.url), 'utf8');
const SHEET = ':root{--night:#101318}\n';
const ROBOTS = 'User-agent: *\nAllow: /\n';

function bundle(extra = {}) {
  const files = {
    '/': { body: INDEX },
    '/index.html': { body: INDEX },
    '/coming-soon.html': { body: NOTICE },
    '/style.css': { body: SHEET, type: 'text/css; charset=utf-8' },
    '/robots.txt': { body: ROBOTS, type: 'text/plain; charset=utf-8' },
    '/sitemap.xml': { body: '<urlset/>', type: 'application/xml' },
    ...extra
  };
  return {
    ASSETS: {
      fetch: async (request) => {
        const path = new URL(request.url).pathname;
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          return new Response('method not allowed', { status: 405, headers: { 'Content-Type': 'text/plain' } });
        }
        const hit = files[path];
        if (!hit) {
          // The live Pages origin answers every unknown path with the index document at 200 text/html, not a 404.
          const fallback = files['/index.html'] || files['/'];
          if (fallback && (fallback.status || 200) === 200) {
            return new Response(fallback.body, { status: 200, headers: { 'Content-Type': fallback.type || 'text/html; charset=utf-8', ETag: '"asset-fallback"' } });
          }
          return new Response('not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
        }
        const status = hit.status || 200;
        const etag = '"asset-' + path + '"';
        const type = hit.type || 'text/html; charset=utf-8';
        // A stored asset carries a validator and "must-revalidate", so a browser revalidates it on a reload and asks
        // for byte ranges when it can. Both answers come from the asset layer, not from the worker.
        if (status === 200 && request.headers.get('If-None-Match') === etag) {
          // The validator answer the live origin gives for a stored file, measured 2026-12-30 on zarbang.ir.
          return new Response(null, { status: 304, headers: { ETag: etag, 'Cache-Control': 'public, max-age=14400, must-revalidate' } });
        }
        const range = status === 200 && /^bytes=(\d+)-(\d*)$/.exec(request.headers.get('Range') || '');
        if (range) {
          const body = String(hit.body);
          const start = Math.min(Number(range[1]), body.length - 1);
          const end = range[2] === '' ? body.length - 1 : Math.min(Number(range[2]), body.length - 1);
          return new Response(body.slice(start, end + 1), {
            status: 206,
            headers: { 'Content-Type': type, ETag: etag, 'Content-Range': 'bytes ' + start + '-' + end + '/' + body.length, 'Accept-Ranges': 'bytes' }
          });
        }
        return new Response(status === 204 ? null : hit.body, { status, headers: { 'Content-Type': type, ETag: etag } });
      }
    }
  };
}

// A distinct API origin per test, because the worker memoises the mode per origin for a short window.
async function withEdge(origin, responder, run, extra) {
  const real = globalThis.fetch;
  const probes = [];
  globalThis.fetch = async (url, init) => { probes.push(url); return responder(url, init); };
  try {
    return await run({
      env: { ZARBANG_API_ORIGIN: origin, ...bundle(extra) },
      probes,
      request: (path, method = 'GET') => new Request('https://zarbang.ir' + path, { method })
    });
  } finally {
    globalThis.fetch = real;
  }
}

const closedMode = async () => new Response(JSON.stringify({ siteMode: 'coming_soon', catalogOpen: false, apiVersion: 1 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
const openMode = async () => new Response(JSON.stringify({ siteMode: 'full_site', catalogOpen: true, apiVersion: 1 }), { status: 200, headers: { 'Content-Type': 'application/json' } });

test('the closed mode replaces the delivered document and carries no catalog', async () => {
  await withEdge('https://api-closed.test', closedMode, async ({ env, request }) => {
    for (const path of ['/', '/index.html']) {
      const response = await edge.fetch(request(path), env);
      const html = await response.text();
      assert.equal(response.status, 200, path);
      assert.equal(html, NOTICE, path + ' must be answered with the standalone notice document');
      for (const leak of ['object-card', 'id="products"', 'FICTIONAL SAMPLE', 'Base price', '<form', 'id="join"', 'visitor-stats', 'auctions.json', 'اشیا در مدار']) {
        assert.equal(html.includes(leak), false, path + ' must not deliver ' + leak);
      }
      assert.equal(html.includes('Orbit Vessel'), false, 'no fictional sample product may appear in the delivered bytes');
      assert.match(html, /href="https:\/\/api\.zarbang\.ir\/login\/"[^>]*>نمایش ویژه مدیر</, 'the owner entry must survive the gate');
      assert.match(html, /href="https:\/\/api\.zarbang\.ir\/terms\/"/, 'the Terms link must survive the gate');
      assert.match(html, /href="https:\/\/minoodar\.github\.io\/void\/"/, 'the Void Galaxy link must survive the gate');
      assert.match(html, /<link rel="canonical" href="https:\/\/zarbang\.ir\/">/, 'the notice shares the site URL instead of minting a second one');
      assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, follow', path + ': an intentionally incomplete page must not be indexed');
      assert.equal(response.headers.get('Cache-Control'), 'no-store', 'a reopen has to be visible on the next request');
      assert.equal(response.headers.get('ETag'), null, 'the gated bytes are not the asset at this URL, so no stale validator may be reused');
    }
  });
});

test('the open mode delivers the bundle byte for byte', async () => {
  await withEdge('https://api-open.test', openMode, async ({ env, request, probes }) => {
    const response = await edge.fetch(request('/'), env);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), INDEX, 'the published page is untouched in the default mode');
    assert.equal(response.headers.get('X-Robots-Tag'), null, 'the gate must not invent a crawl policy for the open site');
    assert.equal(response.headers.get('ETag'), '"asset-/"', 'a pass-through keeps the asset validators');
    assert.deepEqual(probes, ['https://api-open.test/api/public/status'], 'the gate asks the status endpoint and nothing else');
  });
});

test('every uncertainty falls back to the published site', async () => {
  const neverAnswers = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('probe timed out')));
  });
  const cases = [
    ['refused', async () => { throw new Error('no such host'); }],
    ['server-error', async () => new Response('{"error":"boom"}', { status: 503 })],
    ['empty-body', async () => new Response('', { status: 200 })],
    ['foreign-payload', async () => new Response(JSON.stringify({ mode: 'coming_soon' }), { status: 200, headers: { 'Content-Type': 'application/json' } })],
    ['unknown-mode', async () => new Response(JSON.stringify({ siteMode: 'under_construction' }), { status: 200, headers: { 'Content-Type': 'application/json' } })],
    ['null-mode', async () => new Response(JSON.stringify({ siteMode: null }), { status: 200, headers: { 'Content-Type': 'application/json' } })],
    ['slow-api', neverAnswers]
  ];
  for (const [label, responder] of cases) {
    await withEdge('https://api-' + label + '.test', responder, async ({ env, request }) => {
      const response = await edge.fetch(request('/'), env);
      assert.equal(await response.text(), INDEX, label + ' must leave the published site standing');
      assert.equal(response.headers.get('X-Robots-Tag'), null, label + ' must not apply the closed-mode policy');
    });
  }
});

test('the closed answer is reused for a short window instead of one probe per request', async () => {
  await withEdge('https://api-cached.test', closedMode, async ({ env, request, probes }) => {
    assert.equal((await edge.fetch(request('/'), env)).headers.get('X-Robots-Tag'), 'noindex, follow');
    assert.equal((await edge.fetch(request('/'), env)).headers.get('X-Robots-Tag'), 'noindex, follow');
    assert.equal(probes.length, 1, 'the mode is memoised, but only for the window the status endpoint advertises');
  });
});

test('the notice is not a second public address', async () => {
  await withEdge('https://api-alias.test', openMode, async ({ env, request, probes }) => {
    for (const path of ['/coming-soon.html', '/coming-soon']) {
      const response = await edge.fetch(request(path), env);
      assert.equal(response.status, 301, path + ' must redirect rather than offer a duplicate document');
      assert.equal(new URL(response.headers.get('Location'), 'https://zarbang.ir').pathname, '/');
      assert.equal(response.headers.get('X-Robots-Tag'), null);
    }
    assert.deepEqual(probes, [], 'the redirect needs no mode decision');
  });
});

test('a real file is returned untouched and never costs a mode probe', async () => {
  for (const [label, responder] of [['closed', closedMode], ['open', openMode]]) {
    await withEdge('https://api-files-' + label + '.test', responder, async ({ env, request, probes }) => {
      for (const [path, bytes] of [['/style.css', SHEET], ['/robots.txt', ROBOTS], ['/sitemap.xml', '<urlset/>']]) {
        probes.length = 0;
        const response = await edge.fetch(request(path), env);
        assert.equal(await response.text(), bytes, label + ': ' + path + ' must be served exactly as the bundle holds it');
        assert.equal(response.headers.get('X-Robots-Tag'), null, label + ': ' + path + ' carries no mode policy');
        assert.equal(response.headers.get('ETag'), '"asset-' + path + '"', label + ': ' + path + ' keeps its validators');
        assert.deepEqual(probes, [], label + ': ' + path + ' must not be probed against the mode');
      }
    });
  }
});

// The live origin answers a path that matches no file with the site document, so the gate owns that fallback as well:
// a guessed or bookmarked URL must not hand over the catalog while the site is closed, and must not change shape
// while it is open. Checked against the paths the Worker serves on the other origin, because Pages has never had
// those paths and answers them the same way today.
test('an unmatched page-shaped URL follows the mode instead of leaking the published page', async () => {
  const paths = ['/deep-link-xyz', '/missing-file.html', '/login/', '/admin/', '/api/public/site'];
  await withEdge('https://api-fallback-closed.test', closedMode, async ({ env, request }) => {
    for (const path of paths) {
      const response = await edge.fetch(request(path), env);
      assert.equal(response.status, 200, path);
      assert.equal(await response.text(), NOTICE, path + ' must deliver the notice, never the catalog markup');
      assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, follow', path);
    }
  });
  await withEdge('https://api-fallback-open.test', openMode, async ({ env, request }) => {
    for (const path of paths) {
      const response = await edge.fetch(request(path), env);
      assert.equal(response.status, 200, path + ': the open site keeps the answer Pages gives today');
      assert.equal(await response.text(), INDEX, path + ' must be the published page');
      assert.equal(response.headers.get('X-Robots-Tag'), null, path);
    }
  });
});

test('the closed gate covers account, admin, terms and unknown page paths', async () => {
  const paths = [
    '/account/',
    '/admin/',
    '/terms/',
    '/deep-link-regression-2026'
  ];
  await withEdge('https://api-deep-closed.test', closedMode, async ({ env, request }) => {
    for (const path of paths) {
      const response = await edge.fetch(request(path), env);
      const html = await response.text();
      assert.equal(response.status, 200, path);
      assert.equal(html, NOTICE, path + ' must serve the standalone notice instead of the Pages index fallback');
      for (const leak of ['object-card', 'id="products"', 'FICTIONAL SAMPLE', 'Base price', '<form', 'id="join"', 'visitor-stats', 'auctions.json', 'Orbit Vessel', 'اشیا در مدار']) {
        assert.equal(html.includes(leak), false, path + ' must not deliver ' + leak);
      }
      assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, follow', path);
      assert.equal(response.headers.get('Cache-Control'), 'no-store', path);
      assert.equal(response.headers.get('ETag'), null, path);
    }
  });
  await withEdge('https://api-deep-open.test', openMode, async ({ env, request }) => {
    for (const path of paths) {
      const response = await edge.fetch(request(path), env);
      assert.equal(response.status, 200, path);
      assert.equal(await response.text(), INDEX, path + ' keeps the Pages fallback shape while the site is open');
      assert.equal(response.headers.get('X-Robots-Tag'), null, path);
    }
  });
});

// An asset-shaped URL is a file request, not a page request. The bundle fallback answers one with the site document,
// which delivers HTML under a name that promises an icon, a font, a stylesheet or a script — a wrong type to a browser
// and a false 200 to a crawler. Missing files stay a miss in both modes; the files that exist are proven untouched in
// the bundle test above.
test('a missing asset-shaped path is a plain 404, never the page document', async () => {
  const paths = ['/favicon.ico', '/missing-file.css', '/missing-file-audit.js', '/fonts/missing-audit.woff2', '/images/absent.png', '/apple-touch-icon-precomposed.png'];
  for (const [origin, mode, label] of [['https://api-asset-closed.test', closedMode, 'closed'], ['https://api-asset-open.test', openMode, 'open']]) {
    await withEdge(origin, mode, async ({ env, request }) => {
      for (const path of paths) {
        const response = await edge.fetch(request(path), env);
        assert.equal(response.status, 404, label + ': ' + path + ' must not be answered as though the file existed');
        const type = response.headers.get('Content-Type') || '';
        assert.equal(/html/i.test(type), false, label + ': ' + path + ' must not carry an HTML type: ' + type);
        assert.match(type, /^text\/plain/, label + ': ' + path + ' is a plain miss');
        assert.equal(await response.text(), 'not found', label + ': ' + path);
        assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, follow', label + ': ' + path);
        assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff', label + ': ' + path);
      }
    });
  }
});

// Cloaking is the failure mode this gate could most plausibly introduce: serving a crawler a different document than
// a visitor turns the notice into a bait-and-switch. The module never reads User-Agent, so the answer is one document
// for every client, and the refusal to vary is what makes the noindex header safe rather than deceptive.
test('the gate never varies by client', async () => {
  await withEdge('https://api-ua.test', closedMode, async ({ env, probes }) => {
    const agents = [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'curl/8.5.0',
      ''
    ];
    const seen = [];
    for (const userAgent of agents) {
      const headers = userAgent ? { 'User-Agent': userAgent } : {};
      const response = await edge.fetch(new Request('https://zarbang.ir/', { headers }), env);
      seen.push({
        status: response.status,
        robots: response.headers.get('X-Robots-Tag'),
        cache: response.headers.get('Cache-Control'),
        html: await response.text()
      });
    }
    for (const answer of seen) {
      assert.deepEqual(answer, { status: 200, robots: 'noindex, follow', cache: 'no-store', html: NOTICE });
    }
    assert.equal(new Set(seen.map((answer) => answer.html)).size, 1, 'a crawler must be handed exactly what a visitor is handed');
    assert.equal(probes.length, 1, 'the memoised mode is shared by every client, so no client can be steered past it');
  });
});

test('a POST is left to the bundle with no mode decision at all', async () => {
  await withEdge('https://api-post.test', closedMode, async ({ env, request, probes }) => {
    const response = await edge.fetch(new Request('https://zarbang.ir/', { method: 'POST', body: 'x' }), env);
    assert.equal(probes.length, 0, 'a write cannot be aimed at a static bundle, and the gate must not pretend otherwise');
    assert.equal(response.status, 405, 'the bundle answers the method, this module does not invent a gate for it');
  });
});

test('a bundle without an index still answers with a real 404', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = openMode;
  try {
    const env = { ZARBANG_API_ORIGIN: 'https://api-noindex.test', ...bundle({ '/': { body: 'gone', status: 404 }, '/index.html': { body: 'gone', status: 404 } }) };
    const response = await edge.fetch(new Request('https://zarbang.ir/deep-link-xyz'), env);
    assert.equal(response.status, 404, 'the fallback must not invent an empty success page');
  } finally {
    globalThis.fetch = real;
  }
});


test('HEAD is answered without a body and the gate keeps its headers', async () => {
  await withEdge('https://api-head.test', closedMode, async ({ env, request }) => {
    const response = await edge.fetch(request('/', 'HEAD'), env);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), '');
    assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, follow');
  });
});

test('a broken notice cannot take the site down', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = closedMode;
  try {
    const env = { ZARBANG_API_ORIGIN: 'https://api-nodoc.test', ...bundle({ '/coming-soon.html': { body: 'gone', status: 404 } }) };
    const response = await edge.fetch(new Request('https://zarbang.ir/'), env);
    assert.equal(await response.text(), INDEX, 'the gate fails open, so a broken bundle still serves the published page');
    assert.equal(response.headers.get('X-Robots-Tag'), null);
  } finally {
    globalThis.fetch = real;
  }
});

// Every stored asset is served with a validator and "must-revalidate", so a reload makes the browser revalidate the
// stylesheet, the script and the font instead of re-downloading them, and Pages answers a matching validator with a
// 304 — no body, and so no Content-Type to read. That answer describes a file that exists, and the gate has to hand it
// back untouched: reading it as a miss turns the second page view into an unstyled page. Measured on the live origin
// on 2026-12-30, all 150 conditional requests for the five assets the notice loads came back as the gate's 404.
test('a revalidated asset keeps its 304 instead of becoming a miss', async () => {
  const assets = {
    '/public.css': { body: SHEET, type: 'text/css; charset=utf-8' },
    '/i18n.js': { body: 'var i18n = 1;\n', type: 'text/javascript; charset=utf-8' },
    '/fonts/vazirmatn/Vazirmatn[wght].woff2': { body: 'FONTBYTES', type: 'font/woff2' }
  };
  await withEdge('https://api-revalidate.test', closedMode, async ({ env, probes }) => {
    for (const path of ['/style.css', ...Object.keys(assets)]) {
      probes.length = 0;
      const etag = '"asset-' + path + '"';
      const warm = await edge.fetch(new Request('https://zarbang.ir' + path), env);
      assert.equal(warm.status, 200, path + ' must be a real file before it can be revalidated');
      const again = await edge.fetch(new Request('https://zarbang.ir' + path + '?v=1', { headers: { 'If-None-Match': etag } }), env);
      assert.equal(again.status, 304, path + ' must keep the bundle answer to a matching validator');
      assert.equal(await again.text(), '', path + ': a 304 carries no body');
      assert.equal(again.headers.get('ETag'), etag, path + ' must keep the validator the browser will use next time');
      assert.equal(again.headers.get('X-Robots-Tag'), null, path + ' is a file, not a gated document');
      assert.match(again.headers.get('Cache-Control'), /must-revalidate/, path + ' keeps the revalidating cache policy');
      assert.deepEqual(probes, [], path + ' must not cost a mode probe');
    }
  }, assets);
});

test('a range request keeps its 206 instead of becoming a miss', async () => {
  await withEdge('https://api-range.test', closedMode, async ({ env, probes }) => {
    const response = await edge.fetch(new Request('https://zarbang.ir/fonts/inter/InterVariable.woff2', { headers: { Range: 'bytes=2-5' } }), env);
    assert.equal(response.status, 206, 'a partial font response is the asset layer answering a real file');
    assert.equal(await response.text(), '2345');
    assert.equal(response.headers.get('Content-Range'), 'bytes 2-5/16');
    assert.equal(response.headers.get('X-Robots-Tag'), null);
    assert.deepEqual(probes, [], 'a range request for a file is not a page request');
  }, { '/fonts/inter/InterVariable.woff2': { body: '0123456789ABCDEF', type: 'font/woff2' } });
});

// The pass-through is keyed to the request carrying a validator, not to the status alone, so a bundle that answered
// 304 to a plain fetch is still reported as the missing file it is. Without this half, a stray 304 would claim a file
// exists at a path the Pages output has never had.
test('a 304 that answers no validator is still a miss', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = closedMode;
  try {
    const env = {
      ZARBANG_API_ORIGIN: 'https://api-stray.test',
      ASSETS: { fetch: async () => new Response(null, { status: 304, headers: { ETag: '"odd"' } }) }
    };
    const plain = await edge.fetch(new Request('https://zarbang.ir/ghost.css'), env);
    assert.equal(plain.status, 404, 'a 304 with no validator proves nothing about this path');
    assert.equal(await plain.text(), 'not found');
    const revalidated = await edge.fetch(new Request('https://zarbang.ir/ghost.css', { headers: { 'If-None-Match': '"odd"' } }), env);
    assert.equal(revalidated.status, 304, 'the same answer to a validator is the file the browser already holds');
  } finally {
    globalThis.fetch = real;
  }
});

// The published notice and the built Pages output have to agree file by file: a reference the allowlist does not
// publish is a 404 for a real visitor no matter how the gate behaves. Thirty sequential loads per asset is the shape
// the owner asked to see, and a stable zero-miss rate is only meaningful against the real files, so the asset binding
// here is backed by the directory scripts/build-pages.mjs produces rather than by a stub.
test('every asset the shipped notice loads is served from the built Pages output, thirty times over', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zarbang-edge-assets-'));
  const real = globalThis.fetch;
  try {
    await buildPagesOutput({ outDir: dir });
    const notice = await readFile(join(dir, 'coming-soon.html'), 'utf8');
    const refs = [...notice.matchAll(/(?:src|href)="(\/[^"?]+)(?:\?[^"]*)?"/g)].map((m) => m[1]);
    const assets = [...new Set(refs.filter((r) => !r.endsWith('.html') && r !== '/'))];
    assert.ok(assets.length >= 8, 'the notice must load its stylesheets, scripts and font table, got ' + JSON.stringify(assets));
    const types = {
      '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
      '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml'
    };
    const env = {
      ZARBANG_API_ORIGIN: 'https://api-bundle.test',
      ASSETS: {
        fetch: async (request) => {
          const path = decodeURIComponent(new URL(request.url).pathname);
          const name = path.replace(/^\//, '');
          if (!existsSync(join(dir, name)) || !types['.' + name.split('.').pop()]) {
            const index = await readFile(join(dir, 'index.html'));
            return new Response(index, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: '"fallback"' } });
          }
          const body = await readFile(join(dir, name));
          return new Response(body, {
            status: 200,
            headers: { 'Content-Type': types['.' + name.split('.').pop()], ETag: '"stored-' + name + '"' }
          });
        }
      }
    };
    globalThis.fetch = closedMode;
    for (const path of assets) {
      const expected = await readFile(join(dir, path.replace(/^\//, '')));
      const seen = new Set();
      for (let i = 0; i < 30; i += 1) {
        const response = await edge.fetch(new Request('https://zarbang.ir' + path), env);
        const body = Buffer.from(await response.arrayBuffer());
        assert.equal(response.status, 200, path + ' load ' + (i + 1) + ' must not miss');
        assert.equal(body.compare(expected), 0, path + ' load ' + (i + 1) + ' must be the stored bytes');
        seen.add(body.length + ':' + response.headers.get('Content-Type'));
      }
      assert.equal(seen.size, 1, path + ' must answer identically every time');
    }
  } finally {
    globalThis.fetch = real;
    await rm(dir, { recursive: true, force: true });
  }
});

