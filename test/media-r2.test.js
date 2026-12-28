import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/src/index.js';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import { createSession } from '../worker/src/auth.js';
import { MEDIA_MAX_BYTES, mediaObjectKey, sniffImageHeader } from '../worker/src/media-schema.js';
import { getMediaBackend, listMediaBackends } from '../worker/src/media/registry.js';
import { MEDIA_BACKEND_CONTRACT } from '../worker/src/media/contract.js';
import { LOCAL_SAMPLE_MEDIA_KEY } from '../worker/src/media/local-sample.js';
import { R2_MEDIA_KEY, hasMediaBucket, inspectMediaBytes, putMediaMaster, readMediaMaster } from '../worker/src/media/r2.js';
import { importAssets, mediaStatus } from '../worker/src/media-store.js';

// The r2 byte backend, which the Owner selected on 2026-12-28 (docs/media-storage-platform-review.md, Option F). This
// file defends the four things that make that selection safe: a key is only ever derived from the bytes, a file is
// only stored after it has been read whole and identified by its own header, the object is written before the row that
// points at it, and a master is only readable through the authenticated Owner surface it was filed on.
//
// Local evidence only: in-memory SQLite, the shipped migration set, and an in-process stand-in for the R2 binding. No
// bucket, no Cloudflare call, no deployed database. The health of the real bucket is proven separately and recorded in
// README.md; nothing here depends on it.

const root = 'https://zarbang.test';

const pngBytes = (width, height) => {
  const table = [];
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  const crc = (buf) => {
    let c = 0xFFFFFFFF;
    for (const byte of buf) c = table[(c ^ byte) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  };
  const chunk = (type, data) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc(body));
    return Buffer.concat([head, body, tail]);
  };
  const raw = Buffer.alloc(height * (1 + width * 3));
  let offset = 0;
  for (let y = 0; y < height; y++) {
    raw[offset++] = 0;
    for (let x = 0; x < width; x++) { raw[offset++] = 0xD8; raw[offset++] = 0xB8; raw[offset++] = 0x78; }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return new Uint8Array(Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]));
};

// A JPEG that opens with an EXIF-style APP0 segment before its first start-of-frame, which is the case the header
// walker exists for: the first frame, not a thumbnail, decides the size.
const jpegBytes = (width, height) => {
  const out = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00,
    0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
  out.push(0xff, 0xc0, 0x00, 0x11, 0x08);
  out.push((height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff, 0x03, 0x01, 0x11, 0x00,
    0x02, 0x11, 0x01, 0x03, 0x11, 0x01);
  out.push(0xff, 0xd9);
  return new Uint8Array(out);
};

const webpBytes = (width, height) => {
  const bits = ((height - 1) << 14) | (width - 1);
  const payload = new Uint8Array(9);
  payload[0] = 0x2d;
  payload[1] = bits & 0xff;
  payload[2] = (bits >> 8) & 0xff;
  payload[3] = (bits >> 16) & 0xff;
  payload[4] = (bits >> 24) & 0xff;
  const body = Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.alloc(4), Buffer.from('WEBP', 'ascii'),
    Buffer.from('VP8L', 'ascii'), Buffer.from(new Uint8Array([payload.length & 0xff, 0, 0, 0])), Buffer.from(payload)]);
  body.writeUInt32LE(body.length - 8, 4);
  return new Uint8Array(body);
};

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function fakeBucket() {
  const objects = new Map();
  const writes = [];
  return {
    objects,
    writes,
    async put(key, value, options) {
      writes.push(key);
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
      objects.set(key, { bytes, contentType: (options && options.httpMetadata && options.httpMetadata.contentType) || null });
      return { key };
    },
    async get(key) {
      const hit = objects.get(key);
      if (!hit) return null;
      return { body: hit.bytes, size: hit.bytes.byteLength, httpMetadata: { contentType: hit.contentType } };
    },
    async head(key) {
      const hit = objects.get(key);
      return hit ? { size: hit.bytes.byteLength } : null;
    }
  };
}

async function boot(options) {
  const settings = Object.assign({ environment: 'production', backend: R2_MEDIA_KEY, bucket: true }, options || {});
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const storeUrl = new URL('../worker/migrations/store/', import.meta.url);
  const names = (await readdir(storeUrl)).filter((name) => name.endsWith('.sql')).sort();
  for (const name of names) db.exec(await readFile(new URL(name, storeUrl), 'utf8'));
  const env = {
    HASH_KEY: 'media-r2-test-key-012345678901234', PUBLIC_ORIGIN: root, ENVIRONMENT: settings.environment,
    DB: createSqliteD1(db), ASSETS: { fetch: async () => new Response('{"error":"Not found"}', { status: 404 }) }
  };
  if (settings.backend) env.MEDIA_BACKEND = settings.backend;
  if (settings.bucket) env.MEDIA_BUCKET = fakeBucket();
  const auth = await createSession(env);
  return { db, env, auth: { token: auth.token, csrf: auth.csrf } };
}

function headersFor(auth, extra) {
  const headers = { Origin: root, 'X-CSRF-Token': auth.csrf, Cookie: '__Host-zarbang_session=' + auth.token + '; __Host-zarbang_csrf=' + auth.csrf };
  return Object.assign(headers, extra || {});
}

async function upload(handed, bytes, fields, options) {
  const settings = Object.assign({ partType: 'image/png', fileName: 'shot.png' }, options || {});
  const form = new FormData();
  form.append('file', new File([bytes], settings.fileName, { type: settings.partType }));
  for (const [name, value] of Object.entries(fields || {})) form.append(name, value);
  const response = await worker.fetch(new Request(root + '/api/admin/media/upload', {
    method: 'POST', headers: headersFor(handed.auth, settings.headers || {}), body: form
  }), handed.env);
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch (_) { payload = text; }
  return { status: response.status, payload, headers: response.headers };
}

async function get(handed, path, init) {
  const response = await worker.fetch(new Request(root + '/api/admin/media' + path, Object.assign({
    method: 'GET', headers: headersFor(handed.auth)
  }, init || {})), handed.env);
  return { status: response.status, headers: response.headers, response };
}

const LABEL = 'Zarbang orbit plate';

test('the registry holds exactly the local sample and the backend the Owner selected', async () => {
  assert.deepEqual(MEDIA_BACKEND_CONTRACT.slice(), ['key', 'production', 'delivery'],
    'selecting a real backend did not widen the contract a backend must satisfy');
  assert.deepEqual(listMediaBackends().map((entry) => entry.key).sort(), [LOCAL_SAMPLE_MEDIA_KEY, R2_MEDIA_KEY]);
  const r2 = getMediaBackend(R2_MEDIA_KEY);
  assert.equal(r2.production, true, 'r2 is the production-capable backend');
  assert.equal(r2.acceptsBytes, true);
  assert.equal(getMediaBackend(R2_MEDIA_KEY.toUpperCase()), null, 'lookup is exact, with no default');
  assert.equal(getMediaBackend(''), null);
});

test('an upload files the master under the derived digest key and writes the row second', async () => {
  const handed = await boot();
  const bytes = pngBytes(8, 8);
  const result = await upload(handed, bytes, { label: LABEL, altEn: 'A gold orbit plate', altFa: 'صفحه مداری' });
  assert.equal(result.status, 201);
  assert.equal(result.payload.stored, true);
  assert.equal(result.payload.created.length, 1);
  const asset = result.payload.created[0];
  const key = mediaObjectKey(sha256(bytes), 'png');
  assert.equal(asset.digest, sha256(bytes));
  assert.equal(asset.objectKey, key);
  assert.equal(asset.format, 'png');
  assert.equal(asset.width, 8);
  assert.equal(asset.height, 8);
  assert.equal(asset.byteLength, bytes.byteLength);
  assert.deepEqual(handed.env.MEDIA_BUCKET.writes, [key], 'the bucket saw exactly one key, and it is the derived one');
  const row = handed.db.prepare('SELECT id, sha256, object_key, format, byte_length, width_px, height_px FROM media_assets').get();
  assert.equal(row.object_key, key);
  assert.equal(row.byte_length, bytes.byteLength);
  const audit = handed.db.prepare("SELECT entity_id FROM audit_log WHERE action = 'media.import'").all();
  assert.equal(audit.length, 1);
  assert.equal(audit[0].entity_id, asset.id);
});

test('re-uploading identical bytes files nothing twice and writes no second object', async () => {
  const handed = await boot();
  const bytes = pngBytes(6, 4);
  const first = await upload(handed, bytes, { label: LABEL });
  assert.equal(first.status, 201);
  const second = await upload(handed, bytes, { label: 'A different label for the same file' });
  assert.equal(second.status, 200, 'a replay that filed nothing answers 200, not 201');
  assert.equal(second.payload.created.length, 0);
  assert.equal(second.payload.existing.length, 1);
  assert.equal(second.payload.stored, false, 'content addressing means the object already there is the object wanted');
  assert.equal(handed.env.MEDIA_BUCKET.writes.length, 1);
  assert.equal(handed.db.prepare('SELECT COUNT(*) AS n FROM media_assets').get().n, 1);
});

test('bytes that are not an accepted image never reach the bucket', async () => {
  const handed = await boot();
  const cases = [
    [new TextEncoder().encode('#!/bin/sh\necho not an image\n'), 'a script'],
    [new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>'), 'an SVG, which can carry live markup'],
    [new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x35, 0, 0, 0, 0, 0]), 'a PDF header'],
    [new Uint8Array(0), 'an empty file']
  ];
  for (const [bytes, what] of cases) {
    const result = await upload(handed, bytes, { label: LABEL });
    assert.ok(result.status === 415 || result.status === 400, what + ' is refused, got ' + result.status);
  }
  assert.equal(handed.env.MEDIA_BUCKET.writes.length, 0, 'a refused file is not stored anywhere');
  assert.equal(handed.db.prepare('SELECT COUNT(*) AS n FROM media_assets').get().n, 0, 'and no row describes it');
});

test('the stored facts come from the file, never from what the request claimed', async () => {
  const handed = await boot();
  const bytes = pngBytes(10, 12);
  // The multipart part declares a different type and a different name, and the fields carry sizes that do not exist in
  // this payload path at all. None of it is believed.
  const result = await upload(handed, bytes, { label: LABEL }, { partType: 'image/svg+xml', fileName: 'evil.jpg' });
  assert.equal(result.status, 201);
  const asset = result.payload.created[0];
  assert.equal(asset.format, 'png', 'the format is the sniffed one, not the extension or the declared type');
  assert.equal(asset.width, 10);
  assert.equal(asset.height, 12);
  const stored = handed.env.MEDIA_BUCKET.objects.get(asset.objectKey);
  assert.equal(stored.contentType, 'image/png', 'and that is the type the object is stored under');
});

test('a description without bytes is refused once a backend holds files', async () => {
  const handed = await boot();
  const response = await worker.fetch(new Request(root + '/api/admin/media/assets', {
    method: 'POST', headers: headersFor(handed.auth, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ confirm: true, items: [{ label: LABEL, format: 'png', byteLength: 4096, width: 1200, height: 1600, digest: sha256(new TextEncoder().encode('ghost')) }] })
  }), handed.env);
  assert.equal(response.status, 409, 'filing a row that points at no object is the lie this backend exists to prevent');
  const text = await response.json();
  assert.match(text.error, /stores real files/);
  assert.equal(handed.db.prepare('SELECT COUNT(*) AS n FROM media_assets').get().n, 0);
  await assert.rejects(() => importAssets(handed.env, { confirm: true, items: [{ label: LABEL, format: 'png', byteLength: 4096, width: 1200, height: 1600, digest: sha256(new TextEncoder().encode('ghost2')) }] }),
    (error) => error.status === 409, 'and the refusal is the store rule, not just the route');
});

test('a backend that holds no bytes cannot be talked into an upload', async () => {
  const handed = await boot({ environment: 'local', backend: LOCAL_SAMPLE_MEDIA_KEY });
  const result = await upload(handed, pngBytes(4, 4), { label: LABEL });
  assert.equal(result.status, 503);
  assert.match(result.payload.error, /holds no bytes/);
  assert.equal(handed.env.MEDIA_BUCKET.writes.length, 0, 'the bound bucket is never written by a backend that cannot use it');
  assert.equal(handed.db.prepare('SELECT COUNT(*) AS n FROM media_assets').get().n, 0);
});

test('selecting r2 without binding a bucket fails closed and says which name is missing', async () => {
  const handed = await boot({ bucket: false });
  const result = await upload(handed, pngBytes(4, 4), { label: LABEL });
  assert.equal(result.status, 503);
  assert.match(result.payload.error, /MEDIA_BUCKET/);
  const status = await get(handed, '/status');
  const body = await status.response.json();
  assert.equal(body.backend, R2_MEDIA_KEY);
  assert.equal(body.servesBytes, false, 'an unbound backend is reported, never assumed');
  assert.match(body.reason, /no R2 bucket is bound/);
  assert.equal(hasMediaBucket(handed.env), false);
});

test('a master is readable only through the authenticated Owner surface', async () => {
  const handed = await boot();
  const bytes = pngBytes(5, 7);
  const asset = (await upload(handed, bytes, { label: LABEL })).payload.created[0];
  const read = await get(handed, '/assets/' + asset.id + '/bytes');
  assert.equal(read.status, 200);
  assert.equal(await read.response.text(), new TextDecoder().decode(new Uint8Array(bytes)), 'the bytes come back unchanged');
  assert.equal(read.headers.get('Content-Type'), 'image/png');
  assert.equal(read.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(read.headers.get('ETag'), '"' + asset.digest + '"');
  assert.match(read.headers.get('Cache-Control'), /^private/, 'a shared cache never holds an Owner master');
  const conditional = await get(handed, '/assets/' + asset.id + '/bytes', { headers: headersFor(handed.auth, { 'If-None-Match': '"' + asset.digest + '"' }) });
  assert.equal(conditional.status, 304);
  assert.equal(await conditional.response.text(), '');
  const head = await worker.fetch(new Request(root + '/api/admin/media/assets/' + asset.id + '/bytes', {
    method: 'HEAD', headers: headersFor(handed.auth)
  }), handed.env);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '', 'HEAD answers the headers and carries no body');
  const anonymous = await worker.fetch(new Request(root + '/api/admin/media/assets/' + asset.id + '/bytes', { method: 'GET' }), handed.env);
  assert.equal(anonymous.status, 401, 'no session, no bytes');
  const crossOrigin = await worker.fetch(new Request(root + '/api/admin/media/assets/' + asset.id + '/bytes', {
    method: 'POST', headers: headersFor(handed.auth), body: ''
  }), handed.env);
  assert.equal(crossOrigin.status, 404, 'there is no write route on the byte surface');
});

test('no request can name an object, and no public media byte route exists', async () => {
  const handed = await boot();
  const bytes = pngBytes(3, 3);
  const asset = (await upload(handed, bytes, { label: LABEL })).payload.created[0];
  const key = asset.objectKey;
  assert.equal((await get(handed, '/assets/' + asset.id + '/bytes?key=../../etc/passwd')).status, 200,
    'a query parameter is ignored: the key comes from the row');
  assert.equal((await get(handed, '/assets/' + asset.id + '/bytes?objectKey=probe/x.png')).status, 200);
  assert.deepEqual(Array.from(handed.env.MEDIA_BUCKET.objects.keys()), [key], 'no other key was ever touched');
  const source = await readFile(new URL('../worker/src/index.js', import.meta.url), 'utf8');
  assert.match(source, /img-src 'self' data:/, 'same-origin serving needed no new image source');
  // The bucket is reachable from exactly two places: the backend itself and the authenticated admin media surface. A
  // public route that read masters would show up here as a third file.
  const roots = [new URL('../worker/src/', import.meta.url), new URL('../worker/src/media/', import.meta.url)];
  const reaching = [];
  for (const dir of roots) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
      const text = await readFile(new URL(entry.name, dir), 'utf8');
      if (/MEDIA_BUCKET|readMediaMaster|putMediaMaster/.test(text)) reaching.push(entry.name);
    }
  }
  assert.deepEqual(Array.from(new Set(reaching)).sort(), ['media-api.js', 'r2.js'], 'no public path can read a master');
  for (const bad of ['probe/x.png', 'media/../x.png', 'media/' + 'a'.repeat(64) + '.svg', 'MEDIA/' + 'a'.repeat(64) + '.png', 'media/' + 'a'.repeat(63) + '.png']) {
    await assert.rejects(() => readMediaMaster(handed.env, bad), (error) => error.status === 400, bad + ' is not a derived key');
  }
});

test('a row whose object is gone is reported instead of served as an empty image', async () => {
  const handed = await boot();
  const asset = (await upload(handed, pngBytes(4, 4), { label: LABEL })).payload.created[0];
  handed.env.MEDIA_BUCKET.objects.delete(asset.objectKey);
  const read = await get(handed, '/assets/' + asset.id + '/bytes');
  assert.equal(read.status, 404);
  assert.match((await read.response.json()).error, /missing from the bucket/);
});

test('the byte pipeline enforces the library ceilings and answers the delivery question', async () => {
  await assert.rejects(() => inspectMediaBytes(pngBytes(2, 2), { maxBytes: 8 }), (error) => error.status === 413, 'an oversized file is refused before anything is stored');
  const inspected = await inspectMediaBytes(jpegBytes(1600, 900));
  assert.equal(inspected.format, 'jpeg');
  assert.equal(inspected.extension, 'jpg', 'the stored format name is jpeg and the key extension is jpg');
  assert.equal(inspected.objectKey, 'media/' + sha256(jpegBytes(1600, 900)) + '.jpg');
  assert.equal(inspected.contentType, 'image/jpeg');
  const lossless = await inspectMediaBytes(webpBytes(64, 48));
  assert.equal(lossless.format, 'webp');
  assert.equal(lossless.width, 64);
  assert.equal(lossless.height, 48);
  assert.equal(sniffImageHeader(pngBytes(9000, 10)), null, 'an edge beyond MEDIA_MAX_EDGE is not accepted');
  assert.ok(MEDIA_MAX_BYTES > 0);
  const handed = await boot();
  const asset = (await upload(handed, pngBytes(4, 4), { label: LABEL })).payload.created[0];
  const detail = await get(handed, '/assets/' + asset.id);
  const body = await detail.response.json();
  assert.equal(body.delivery.available, true);
  assert.match(body.delivery.reason, new RegExp('media/' + asset.digest));
  const status = await get(handed, '/status');
  const report = await status.response.json();
  assert.equal(report.installed, true);
  assert.equal(report.writable, true);
  assert.equal(report.servesBytes, true, 'servesBytes is the backend answer, which is now genuinely yes');
});

test('putMediaMaster writes once and reports the object it found already there', async () => {
  const handed = await boot();
  const bytes = pngBytes(7, 7);
  const inspected = await inspectMediaBytes(bytes);
  const first = await putMediaMaster(handed.env, inspected, bytes);
  assert.equal(first.stored, true);
  const second = await putMediaMaster(handed.env, inspected, bytes);
  assert.equal(second.stored, false);
  assert.equal(handed.env.MEDIA_BUCKET.writes.length, 1);
  const master = await readMediaMaster(handed.env, inspected.objectKey);
  assert.equal(master.byteLength, bytes.byteLength);
  assert.equal(master.etag, '"' + inspected.digest + '"');
  await assert.rejects(() => putMediaMaster(handed.env, { objectKey: 'probe/x.png', byteLength: 1 }, bytes), (error) => error.status === 400);
});
