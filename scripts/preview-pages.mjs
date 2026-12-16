#!/usr/bin/env node
// LOCAL-ONLY preview of the built Pages bundle over HTTP, so the public documents can be reviewed the way they ship.
//
// Why this exists: `coming-soon.html` references its assets with root-absolute paths (`/style.css`, `/constellation.js`),
// because in production it is not a URL a visitor types — it is the body the Pages worker answers *any* public path with
// while the site is closed. Serving the file by double-clicking it resolves those same paths against the filesystem root,
// every one of the five requests fails, and the reviewer sees an unstyled white page with no animation. That is a preview
// artefact, not the shipped behaviour. This script serves `dist/pages` from an HTTP origin root, which is the exact path
// shape Cloudflare Pages provides.
//
// Safety: binds 127.0.0.1 only, serves only the files already in the Pages output directory, writes nothing, and runs no
// build step. It is a developer CLI, not a route, and it is not part of the Worker or the published bundle.
//
// Usage: node scripts/preview-pages.mjs [port]   (default 8789)
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = join(REPO_ROOT, 'dist', 'pages');
const HOST = '127.0.0.1';
const PORT = Number(process.argv[2] || 8789);

// The types Pages would report for these extensions. A wrong type is the difference between a stylesheet applying and
// Chrome refusing it, so anything unmapped is served as text/plain rather than guessed as HTML.
const TYPES = new Map(Object.entries({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
}));

function stamp() {
  return new Date().toISOString().slice(11, 23);
}

async function main() {
  try {
    const dir = await stat(ROOT);
    if (!dir.isDirectory()) throw new Error('not a directory');
  } catch {
    console.error('No Pages output at ' + ROOT + '. Run: node scripts/build-pages.mjs');
    process.exit(1);
  }

  const server = createServer(async (req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://' + HOST).pathname);
    const target = resolve(join(ROOT, normalize(path === '/' ? '/index.html' : path)));
    if (target !== ROOT && !target.startsWith(ROOT + sep)) {
      console.log(stamp() + ' 403 ' + req.method + ' ' + req.url + ' (outside the bundle)');
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('forbidden\n');
      return;
    }
    try {
      const body = await readFile(target);
      const type = TYPES.get(extname(target).toLowerCase()) || 'text/plain; charset=utf-8';
      console.log(stamp() + ' 200 ' + req.method + ' ' + req.url + ' ' + body.length + 'B ' + type);
      res.writeHead(200, { 'content-type': type, 'content-length': body.length, 'cache-control': 'no-store' }).end(body);
    } catch {
      console.log(stamp() + ' 404 ' + req.method + ' ' + req.url);
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found: ' + path + '\n');
    }
  });

  server.listen(PORT, HOST, () => {
    const origin = 'http://' + HOST + ':' + PORT;
    console.log('Previewing ' + ROOT);
    console.log('  open site   ' + origin + '/');
    console.log('  notice      ' + origin + '/coming-soon.html');
    console.log('  inspector   ' + origin + '/coming-soon.html?debug=1');
    console.log('The real edge answers /coming-soon.html with a 301 to /; it is reachable directly only here.');
    console.log('Ctrl+C to stop.');
  });
  server.on('error', (error) => {
    console.error('Could not listen on ' + HOST + ':' + PORT + ' — ' + error.message);
    process.exit(1);
  });
}

main();
