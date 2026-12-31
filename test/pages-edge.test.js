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
// failure or uncertainty delivers the closed document, and no path outside the two gated ones is ever rewritten.
// Local evidence only: nothing here reaches a deployed origin.

const INDEX = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const NOTICE = await readFile(new URL('../coming-soon.html', import.meta.url), 'utf8');
const SHEET = ':root{--night:#101318}\n';
const ROBOTS = 'User-agent: *\nAllow: /\n';
// The draft Terms document as the Pages build publishes it: the same bytes the Worker holds, under /terms/.
const TERMS_HTML = await readFile(new URL('../worker/_public/terms/index.html', import.meta.url), 'utf8');
const TERMS_CSS = await readFile(new URL('../worker/_public/terms/terms.css', import.meta.url), 'utf8');
const TERMS_JS = await readFile(new URL('../worker/_public/terms/terms.js', import.meta.url), 'utf8');
const TERMS_BUNDLE = {
  '/terms/index.html': { body: TERMS_HTML },
  '/terms/terms.css': { body: TERMS_CSS, type: 'text/css; charset=utf-8' },
  '/terms/terms.js': { body: TERMS_JS, type: 'text/javascript; charset=utf-8' }
};

// The probe deadline is read out of the module rather than restated here, so moving MODE_PROBE_MS moves the
// "answered before the late yes" assertion with it instead of leaving a test that proves nothing.
const EDGE_SOURCE = await readFile(new URL('../_worker.js', import.meta.url), 'utf8');
const MODE_PROBE_BUDGET = Number(/const MODE_PROBE_MS = (\d+);/.exec(EDGE_SOURCE)[1]);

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

// A distinct API origin per test, because the worker memoises a refusal per origin for a short window.
async function withEdge(origin, responder, run, extra) {
  const real = globalThis.fetch;
  const probes = [];
  const probeInits = [];
  globalThis.fetch = async (url, init) => { probes.push(url); probeInits.push(init || {}); return responder(url, init); };
  try {
    return await run({
      env: { ZARBANG_API_ORIGIN: origin, ...bundle(extra) },
      probes,
      probeInits,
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
      assert.match(html, /href="https:\/\/zarbang\.ir\/terms\/"/, 'the Terms link must survive the gate');
      assert.match(html, /href="https:\/\/preview\.zarbang\.ir\/"[^>]*data-i18n="notice\.liveSite"/, 'the live-view link must survive the gate');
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

// The gate opens on proof and on nothing else. Every way the status endpoint can fail to prove it — including the way
// it fails by answering correctly but too late — has to leave the visitor on the closed document: a closed shop that
// hands over the trading page is the exact defect this module exists to prevent, and it was observed live on
// 2026-12-31, where one request in 51 reached the published site on a probe that never completed.
const openBody = JSON.stringify({ siteMode: 'full_site', catalogOpen: true, apiVersion: 1 });
const json = (payload, status = 200) => async () => new Response(payload, { status, headers: { 'Content-Type': 'application/json' } });

// A probe that answers after the deadline: the platform rejects the pending fetch when the signal fires, which is what
// a stalled or slow hop to the API origin looks like from inside a Pages isolate.
const lateYes = (_url, init) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => resolve(new Response(openBody, { status: 200, headers: { 'Content-Type': 'application/json' } })), MODE_PROBE_BUDGET + 200);
  init.signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('probe timed out')); }, { once: true });
});

// Headers arrive and the body never does. workerd ties the response body to the same signal, so reading it rejects.
const stalledBody = (_url, init) => new Promise((resolve, reject) => {
  const stream = new ReadableStream({
    start(controller) {
      init.signal.addEventListener('abort', () => controller.error(new Error('probe timed out')), { once: true });
    }
  });
  resolve(new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } }));
  void reject;
});

const UNCERTAIN = [
  ['refused', async () => { throw new Error('no such host'); }],
  ['server-error', async () => new Response('{"error":"boom"}', { status: 503 })],
  ['gateway-timeout', json(openBody, 504)],
  ['not-found', json(openBody, 404)],
  ['created', json(openBody, 201)],
  ['no-content', async () => new Response(null, { status: 204 })],
  ['empty-body', async () => new Response('', { status: 200 })],
  ['html-body', json('<!doctype html><html><body>proxy error</body></html>')],
  ['json-array', json('[{"siteMode":"full_site","catalogOpen":true}]')],
  ['json-string', json('"full_site"')],
  ['null-body', json('null')],
  ['foreign-payload', json(JSON.stringify({ mode: 'coming_soon' }))],
  ['unknown-mode', json(JSON.stringify({ siteMode: 'under_construction', catalogOpen: true }))],
  ['null-mode', json(JSON.stringify({ siteMode: null, catalogOpen: true }))],
  ['missing-mode-field', json(JSON.stringify({ catalogOpen: true, apiVersion: 1 }))],
  ['missing-catalog-field', json(JSON.stringify({ siteMode: 'full_site', apiVersion: 1 }))],
  ['contradictory-body', json(JSON.stringify({ siteMode: 'full_site', catalogOpen: false }))],
  ['case-variant', json(JSON.stringify({ siteMode: 'FULL_SITE', catalogOpen: true }))],
  ['padded-variant', json(JSON.stringify({ siteMode: ' full_site', catalogOpen: true }))],
  ['explicit-closed', json(JSON.stringify({ siteMode: 'coming_soon', catalogOpen: false }))],
  ['late-yes', lateYes],
  ['stalled-body', stalledBody]
];

test('no uncertainty about the mode can deliver the published page', async () => {
  for (const [label, responder] of UNCERTAIN) {
    await withEdge('https://api-' + label + '.test', responder, async ({ env, request }) => {
      const started = Date.now();
      const response = await edge.fetch(request('/'), env);
      const html = await response.text();
      assert.equal(html, NOTICE, label + ' must be answered with the closed document, not the published site');
      assert.equal(response.status, 200, label + ': a refusal is an answer, not an error page');
      assert.equal(response.headers.get('Cache-Control'), 'no-store', label);
      assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, follow', label);
      for (const leak of ['object-card', 'id="products"', 'FICTIONAL SAMPLE', 'Orbit Vessel', 'visitor-stats']) {
        assert.equal(html.includes(leak), false, label + ' must not deliver ' + leak);
      }
      // A deadline is only real if the answer arrives before the late response could: 400 ms of budget, then closure.
      if (label === 'late-yes' || label === 'stalled-body') {
        assert.ok(Date.now() - started < MODE_PROBE_BUDGET + 150, label + ' was answered in ' + (Date.now() - started) + ' ms, so the gate waited past its own budget');
      }
    });
  }
});

// A yes is trusted for exactly the request that proved it. This is what keeps the site from staying open after the
// owner switches it back: no cached approval exists to expire, and no stale edge copy can be the reason.
test('an open answer is proved again for every request and never inherited', async () => {
  let answersOpen = true;
  const flip = async () => answersOpen
    ? new Response(openBody, { status: 200, headers: { 'Content-Type': 'application/json' } })
    : new Response(JSON.stringify({ siteMode: 'coming_soon', catalogOpen: false, apiVersion: 1 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  await withEdge('https://api-flip.test', flip, async ({ env, request, probes }) => {
    const open = await edge.fetch(request('/'), env);
    assert.equal(await open.text(), INDEX, 'a proven open site still delivers the bundle');
    assert.equal(probes.length, 1);
    answersOpen = false;
    const closed = await edge.fetch(request('/'), env);
    assert.equal(await closed.text(), NOTICE, 'the very next request sees the switch: no stored yes can keep the shop open');
    assert.equal(closed.headers.get('Cache-Control'), 'no-store');
    assert.equal(probes.length, 2, 'the approval is re-asked, so it cannot outlive the moment the mode changes');
    answersOpen = true;
    const still = await edge.fetch(request('/'), env);
    assert.equal(await still.text(), NOTICE, 'a refusal is the only answer that is reused, so recovery lags by that window and never the other way round');
    assert.equal(probes.length, 2, 'and it is reused without asking again, which is what keeps a dead API off the request path');
  });
});

// The endpoint is published with `max-age=15, stale-while-revalidate=60`, so an unanswered re-read can be served a
// minute-old yes by the edge cache. The probe asks for the origin's own answer instead.
test('the probe refuses an edge-cached mode answer', async () => {
  await withEdge('https://api-no-cache.test', closedMode, async ({ env, request, probeInits }) => {
    await edge.fetch(request('/'), env);
    assert.equal(probeInits.length, 1);
    assert.equal(probeInits[0].headers['Cache-Control'], 'no-cache', 'a stored full_site must not be able to keep the site open');
    assert.equal(probeInits[0].signal instanceof AbortSignal, true, 'the probe always carries its own deadline');
    assert.match(EDGE_SOURCE, /signal: AbortSignal\.timeout\(MODE_PROBE_MS\)/, 'and that deadline is the module budget, not an unbounded wait');
  });
});

test('the closed answer is reused for a short window instead of one probe per request', async () => {
  await withEdge('https://api-cached.test', closedMode, async ({ env, request, probes }) => {
    assert.equal((await edge.fetch(request('/'), env)).headers.get('X-Robots-Tag'), 'noindex, follow');
    assert.equal((await edge.fetch(request('/'), env)).headers.get('X-Robots-Tag'), 'noindex, follow');
    assert.equal(probes.length, 1, 'a refusal is reused for the module window, so a dead API is not probed once per request');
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

// `/terms/` is absent from this list on purpose: the draft rules are the one page-shaped URL the gate serves in both
// modes, and its own test below proves what it delivers instead of the notice.
test('the closed gate covers account, admin and unknown page paths', async () => {
  const paths = [
    '/account/',
    '/admin/',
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

// The draft Terms page is the one page-shaped URL the gate answers in every mode. A closed shop says nothing is for
// sale; it cannot make the rules the notice links to unreadable, and it must not turn their URL into the catalog.
test('the draft Terms page is delivered byte for byte in both site modes', async () => {
  for (const [origin, mode, label] of [['https://api-terms-closed.test', closedMode, 'closed'], ['https://api-terms-open.test', openMode, 'open']]) {
    await withEdge(origin, mode, async ({ env, request, probes }) => {
      const response = await edge.fetch(request('/terms/'), env);
      const html = await response.text();
      assert.equal(response.status, 200, label + ': the draft must answer, not the notice');
      assert.equal(html, TERMS_HTML, label + ': the legal text is served unchanged, gate headers aside');
      assert.equal(html.includes('class="draft-banner"'), true, label + ': the draft label travels with the text');
      assert.equal(html.includes('id="tab-en"') && html.includes('id="panel-en"'), true, label + ': the English panel ships in the same document');
      assert.equal(html.includes('id="products"') || html.includes('object-card'), false, label + ': a legal URL never delivers the catalog');
      assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, follow', label + ': an unaccepted draft stays out of the index');
      // The draft is the same bytes whatever the mode says, so it is the one gated document the edge may hold: an
      // uncached legal page pulls 64 KB from the origin on every visit, and a pull that dies mid-transfer — the
      // documented behaviour of this path — leaves the visitor looking at an empty page.
      assert.equal(response.headers.get('Cache-Control'), 'public, max-age=14400, must-revalidate',
        label + ': the legal page keeps the cache policy the bundle gives its own files');
      assert.equal(response.headers.get('Cache-Control').includes('no-store'), false, label + ': the draft must stay cacheable');
      assert.equal(response.headers.get('X-Frame-Options'), 'DENY', label);
      assert.equal(response.headers.get('ETag'), null, label + ': no validator of another path may be reused');
      assert.deepEqual(probes, [], label + ': the draft is a bundle file, so the mode is never asked');
    }, TERMS_BUNDLE);
  }
});

// One document, one address: the trailing-slash form is canonical and the two spellings that name the file redirect to
// it, so a crawler cannot hold two URLs for the same rules. The stylesheet and the language switch beside it are plain
// bundle files and keep their own validators.
test('the Terms aliases canonicalise and its assets pass through', async () => {
  await withEdge('https://api-terms-alias.test', closedMode, async ({ env, request, probes }) => {
    for (const path of ['/terms', '/terms/index.html']) {
      const response = await edge.fetch(request(path), env);
      assert.equal(response.status, 301, path);
      assert.equal(new URL(response.headers.get('location')).pathname, '/terms/', path + ' must redirect to the canonical address');
    }
    for (const [path, body, type] of [['/terms/terms.css', TERMS_CSS, 'text/css'], ['/terms/terms.js', TERMS_JS, 'text/javascript']]) {
      const asset = await edge.fetch(request(path), env);
      assert.equal(asset.status, 200, path);
      assert.equal(await asset.text(), body, path + ' must be the stored bytes');
      assert.equal(asset.headers.get('ETag'), '"asset-' + path + '"', path + ' keeps the bundle validator');
      assert.match(asset.headers.get('Content-Type'), new RegExp(type), path);
    }
    assert.equal(await (await edge.fetch(request('/terms/'), env)).text(), TERMS_HTML, 'the document itself is served, not the notice');
    assert.deepEqual(probes, [], 'none of these paths costs a mode probe');
  }, TERMS_BUNDLE);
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

// The closed answer has to survive the bundle failing under it. A missing, throwing or half-readable notice used to
// fall through to the published page, which is the leak this pass closes: now the gate keeps the visitor on a
// self-contained closed document built in code, with no asset reference and nothing the notice was hiding.
test('a broken notice cannot leak the published page', async () => {
  const broken = [
    ['missing-file', { '/coming-soon.html': { body: 'gone', status: 404 } }],
    ['asset-error', null]
  ];
  for (const [label, extra] of broken) {
    const real = globalThis.fetch;
    globalThis.fetch = closedMode;
    try {
      const env = label === 'asset-error'
        ? { ZARBANG_API_ORIGIN: 'https://api-throwing-' + label + '.test', ASSETS: { fetch: async () => { throw new Error('asset layer down'); } } }
        : { ZARBANG_API_ORIGIN: 'https://api-' + label + '.test', ...bundle(extra) };
      for (const path of ['/', '/index.html', '/deep-link-xyz']) {
        const response = await edge.fetch(new Request('https://zarbang.ir' + path), env);
        const html = await response.text();
        assert.notEqual(html, INDEX, label + ': ' + path + ' must never be the published page');
        assert.notEqual(html, '', label + ': ' + path + ' must still be an answer');
        assert.equal(response.status, 200, label + ': ' + path);
        assert.equal(response.headers.get('Cache-Control'), 'no-store', label + ': ' + path);
        assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, follow', label + ': ' + path);
        assert.equal(response.headers.get('X-Frame-Options'), 'DENY', label + ': ' + path);
        for (const leak of ['object-card', 'id="products"', 'FICTIONAL SAMPLE', 'Orbit Vessel', 'visitor-stats', '<form', '<input', '<script', 'style=', ' onload']) {
          assert.equal(html.includes(leak), false, label + ': ' + path + ' must not deliver ' + leak);
        }
        assert.match(html, /not open yet/i, label + ': the fallback has to say the shop is closed');
        assert.match(html, /هنوز باز نشده/, label + ': and say it in the public language too');
        assert.match(html, /href="https:\/\/api\.zarbang\.ir\/login\/"/, label + ': the owner entry stays reachable');
        assert.match(html, /href="https:\/\/zarbang\.ir\/terms\/"/, label + ': the rules stay reachable');
      }
    } finally {
      globalThis.fetch = real;
    }
  }
});

// `/terms/` is answered before the mode is asked, so an API that is down, slow or nonsense cannot turn the legal page
// into the notice or into the catalog. This is the owner's standing requirement that the rules stay readable.
test('the Terms page is delivered whatever the status endpoint does', async () => {
  for (const [label, responder] of [['refused', async () => { throw new Error('no such host'); }], ...UNCERTAIN]) {
    await withEdge('https://api-terms-fail-' + label + '.test', responder, async ({ env, request, probes }) => {
      const response = await edge.fetch(request('/terms/'), env);
      const html = await response.text();
      assert.equal(response.status, 200, label);
      assert.equal(html, TERMS_HTML, label + ': the legal text is never replaced by the notice or the catalog');
      assert.equal(html.includes('class="draft-banner"'), true, label + ': and it keeps its draft label');
      assert.equal(response.headers.get('Cache-Control'), 'public, max-age=14400, must-revalidate', label);
      assert.deepEqual(probes, [], label + ': the rules are not a mode question, so the endpoint is never asked');
    }, TERMS_BUNDLE);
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

// The build and the gate have to agree on the draft Terms page: the allowlist is what puts the file in the bundle, and
// the bundle is what the gate serves while the site is closed. This reads the published copy out of a real build, so a
// relocated entry that never reaches the output fails here rather than as a missing page on the origin.
test('the built Pages bundle carries the draft Terms page the notice links to', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zarbang-edge-terms-'));
  const real = globalThis.fetch;
  try {
    await buildPagesOutput({ outDir: dir });
    const published = await readFile(join(dir, 'terms', 'index.html'));
    const source = await readFile(new URL('../worker/_public/terms/index.html', import.meta.url));
    assert.equal(published.compare(source), 0, 'the bundle must hold the Worker copy of the legal text, byte for byte');
    const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
    const env = {
      ZARBANG_API_ORIGIN: 'https://api-bundle-terms.test',
      ASSETS: {
        fetch: async (request) => {
          const name = decodeURIComponent(new URL(request.url).pathname).replace(/^\//, '');
          const type = types['.' + name.split('.').pop()];
          if (!type || !existsSync(join(dir, name))) {
            const index = await readFile(join(dir, 'index.html'));
            return new Response(index, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: '"fallback"' } });
          }
          return new Response(await readFile(join(dir, name)), { status: 200, headers: { 'Content-Type': type, ETag: '"stored-' + name + '"' } });
        }
      }
    };
    globalThis.fetch = closedMode;
    const response = await edge.fetch(new Request('https://zarbang.ir/terms/'), env);
    assert.equal(response.status, 200);
    assert.equal(Buffer.compare(Buffer.from(await response.arrayBuffer()), published), 0, 'the closed gate delivers the built draft');
    assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, follow');
    // Unlike the notice, the draft answers the same bytes in every mode, so it is cacheable: an uncached legal page
    // makes every visit pull the whole document from the origin, and one stalled pull shows the visitor nothing.
    assert.equal(response.headers.get('Cache-Control'), 'public, max-age=14400, must-revalidate',
      'the Terms page keeps the bundle cache policy so a repeat visit is served from the edge');
    for (const path of ['/terms/terms.css', '/terms/terms.js']) {
      const asset = await edge.fetch(new Request('https://zarbang.ir' + path), env);
      assert.equal(asset.status, 200, path + ' must be in the bundle the page asks for');
      assert.equal(Buffer.compare(Buffer.from(await asset.arrayBuffer()), await readFile(join(dir, path.replace(/^\//, '')))), 0, path);
    }
  } finally {
    globalThis.fetch = real;
    await rm(dir, { recursive: true, force: true });
  }
});

