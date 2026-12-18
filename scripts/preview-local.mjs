// TEST TOOLING ONLY — runs the real owner-preview Worker on loopback so a browser can be pointed at it.
//
// This is the missing evidence layer for the preview: the unit tests drive `previewWorker.fetch()` directly, and the
// deployed origin needs Cloudflare Access, so nothing had ever rendered the pages. Here a local HTTP server plays the
// role of Cloudflare Access (see scripts/lib/fake-access.mjs): it attaches the assertion header that Access would have
// attached, and nothing else changes. `worker/src/preview.js`, `worker/src/access-jwt.js` and `worker/src/preview-data.js`
// are imported unmodified and run their real verification, allowlist, routing, data and header paths. There is no
// authentication bypass in the Worker, and no wrangler config points at this script.
//
// Boundaries of the harness: it listens on loopback only, its database is an in-memory SQLite handle seeded from
// worker/migrations/preview (fictional rows, never production data), its Access keys are generated at startup, and the
// global fetch is replaced with a fake that refuses every URL except its own JWKS endpoint, so a leak off the machine
// fails the run instead of contacting a service.
//
// Usage:  node scripts/preview-local.mjs [--port=9471] [--mode=owner|guest|expired|wrong-audience|forged|none]
//         (or)  import { startPreviewHarness } from './preview-local.mjs'
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import previewWorker from '../worker/src/preview.js';
import { createSqliteD1 } from './lib/sqlite-d1.mjs';
import { PREVIEW_FILES } from './build-preview.mjs';
import { createFakeAccess, installFakeFetch } from './lib/fake-access.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE = join(REPO, 'dist', 'preview');
export const HARNESS_MODES = ['owner', 'guest', 'expired', 'wrong-audience', 'forged', 'none'];

function contentType(path) {
  if (path.endsWith('.html')) return 'text/html; charset=utf-8';
  if (path.endsWith('.css')) return 'text/css; charset=utf-8';
  if (path.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (path.endsWith('.woff2')) return 'font/woff2';
  if (path.endsWith('.json')) return 'application/json';
  if (path.endsWith('.svg')) return 'image/svg+xml';
  if (path.endsWith('.txt')) return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

async function readBundle() {
  const assets = new Map();
  for (const file of PREVIEW_FILES) {
    try {
      assets.set('/' + file, await readFile(join(BUNDLE, file)));
    } catch (_) {
      throw new Error('the preview bundle is incomplete: run `npm run build:preview` before this harness');
    }
  }
  return assets;
}

export async function startPreviewHarness(options = {}) {
  const host = options.host || '127.0.0.1';
  const port = options.port === undefined ? 0 : options.port;
  const defaultMode = options.mode || 'owner';
  if (!HARNESS_MODES.includes(defaultMode)) throw new Error('unknown harness mode: ' + defaultMode);

  const assets = await readBundle();
  const db = new DatabaseSync(':memory:');
  db.exec(await readFile(join(REPO, 'worker', 'migrations', 'preview', '0001_preview.sql'), 'utf8'));
  const fake = createFakeAccess();
  const restoreFetch = installFakeFetch(fake);
  const requests = [];

  const env = {
    // The preview Worker only accepts a loopback hostname while ENVIRONMENT is 'local'; every other value keeps the
    // production posture, and this harness never sets ENVIRONMENT to anything else.
    ENVIRONMENT: 'local',
    ...fake.env,
    PREVIEW_DB: createSqliteD1(db),
    ASSETS: {
      // Stands in for the Worker's bundled static assets. It deliberately answers with an ETag and a Set-Cookie so a
      // run can prove the preview strips both, and 404s for anything outside the built bundle.
      fetch: async (request) => {
        const path = decodeURIComponent(new URL(request.url).pathname);
        const body = assets.get(path);
        if (!body) return new Response('not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
        return new Response(body, {
          status: 200,
          headers: {
            'Content-Type': contentType(path),
            ETag: '"bundle-' + path + '"',
            'Cache-Control': 'public, max-age=31536000, immutable',
            'Set-Cookie': 'bundle-only=1; Path=/'
          }
        });
      }
    }
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      requests.push({ method: req.method, path: req.url, mode: 'error', status: 500 });
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(error && error.message ? error.message : error) }));
    });
  });

  async function handle(req, res) {
    const incoming = new URL(req.url, 'http://' + (req.headers.host || host));
    const mode = incoming.searchParams.get('access') || defaultMode;
    if (!HARNESS_MODES.includes(mode)) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('unknown access mode');
      requests.push({ method: req.method, path: req.url, mode, status: 400 });
      return;
    }
    // Exactly what Access does in front of the Worker: add the assertion header for the authenticated identity. The
    // upstream header is dropped so a caller cannot present its own token to this harness.
    const headers = new Headers();
    for (const name of ['accept', 'accept-language', 'user-agent', 'referer']) {
      if (req.headers[name]) headers.set(name, req.headers[name]);
    }
    const assertion = fake.assertionFor(mode);
    if (assertion) headers.set('Cf-Access-Jwt-Assertion', assertion);

    const target = new URL(incoming.pathname + incoming.search, 'http://' + (req.headers.host || host + ':' + server.address().port));
    const workerRequest = new Request(target.href, { method: req.method || 'GET', headers });
    const workerResponse = await previewWorker.fetch(workerRequest, env);
    const body = workerResponse.body === null ? null : Buffer.from(await workerResponse.arrayBuffer());

    const outHeaders = {};
    for (const [name, value] of workerResponse.headers) {
      if (name === 'content-length' || name === 'transfer-encoding') continue;
      outHeaders[name] = value;
    }
    if (body) outHeaders['Content-Length'] = String(body.byteLength);
    requests.push({ method: req.method, path: incoming.pathname, mode, status: workerResponse.status });
    res.writeHead(workerResponse.status, outHeaders);
    res.end(req.method === 'HEAD' || body === null ? undefined : body);
  }

  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(port, host, done);
  });
  const bound = server.address();
  const origin = 'http://' + host + ':' + bound.port;

  return {
    origin,
    port: bound.port,
    env,
    fake,
    requests,
    jwksRequests: fake.jwksRequests,
    refusals: fake.refusals,
    externalRequests: () => requests.filter((entry) => entry.path !== '/' && !entry.path.startsWith('/account/')),
    async stop() {
      await new Promise((done) => server.close(done));
      restoreFetch();
      db.close();
    }
  };
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const args = process.argv.slice(2).reduce((all, item) => {
    const pair = item.replace(/^--/, '').split('=');
    if (pair.length === 2) all[pair[0]] = pair[1];
    return all;
  }, {});
  const harness = await startPreviewHarness({ port: Number(args.port || 9471), mode: args.mode || 'owner' });
  console.log('owner preview (test harness) on ' + harness.origin + '/');
  console.log('  localhost equivalent: http://localhost:' + harness.port + '/');
  console.log('  Access postures: ' + HARNESS_MODES.map((mode) => '?access=' + mode).join(' '));
  console.log('  owner email: ' + harness.fake.ownerEmail + ' · team: ' + harness.fake.teamDomain);
  console.log('  Ctrl+C to stop. Test tooling only — nothing here is deployed.');
  process.on('SIGINT', async () => {
    await harness.stop();
    console.log('\nrequests served: ' + harness.requests.length + ' · JWKS lookups: ' + harness.jwksRequests.length
      + ' · refused egress: ' + harness.refusals.length);
    process.exit(0);
  });
}
