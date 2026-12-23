import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import edge from '../_worker.js';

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
        return new Response(status === 204 ? null : hit.body, { status, headers: { 'Content-Type': hit.type || 'text/html; charset=utf-8', ETag: '"asset-' + path + '"' } });
      }
    }
  };
}

// A distinct API origin per test, because the worker memoises the mode per origin for a short window.
async function withEdge(origin, responder, run) {
  const real = globalThis.fetch;
  const probes = [];
  globalThis.fetch = async (url, init) => { probes.push(url); return responder(url, init); };
  try {
    return await run({
      env: { ZARBANG_API_ORIGIN: origin, ...bundle() },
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
