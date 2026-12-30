import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// Audit item 2, in the Owner's media library. The detail card is the only place a file's label and alt texts are
// editable, and every write from it targets the asset the card currently describes. The panel used to answer a click
// on a second file with the first file's in-flight read, so the card, the fields and the writes kept describing the
// file the Owner had stopped looking at. These tests run two reads at once on purpose: the defect only exists while
// both are open, so no sequential test could have caught it.
//
// The upload round added by the media-capability round is covered here too, because a form that posts bytes is the one
// admin write that cannot go through the JSON helper: what the panel sends (which fields, which headers, which route)
// and what it refuses to send (a file over the published ceiling) are only visible by driving the real script.
//
// Local evidence only: the real admin.js inside a fake DOM with the network stubbed, no storage backend, no deployed
// database, and a FormData/File from the Node globals rather than a browser.

const adminSource = await readFile(new URL('../worker/_public/admin/admin.js', import.meta.url), 'utf8');
const ASSET_ROUTE = '/api/admin/media/assets/';

function makeElement(id) {
  return {
    id,
    value: '',
    textContent: '',
    hidden: false,
    disabled: false,
    checked: false,
    options: [],
    children: [],
    dataset: {},
    attributes: {},
    handlers: {},
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener(type, handler) { this.handlers[type] = handler; },
    setAttribute(name, value) { this.attributes[name] = value; },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
    removeAttribute(name) { delete this.attributes[name]; },
    focus() {},
    closest() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    // Children are kept rather than dropped: the detail card's fact list is the proof of which file was painted.
    appendChild(child) { this.children.push(child); return child; },
    removeChild(child) {
      const at = this.children.indexOf(child);
      if (at >= 0) this.children.splice(at, 1);
      return child;
    },
    remove() {}
  };
}

const ok = (payload, status = 200) => ({
  status,
  ok: status < 400,
  json: async () => payload,
  text: async () => JSON.stringify(payload)
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

function settle(times = 12) {
  let chain = Promise.resolve();
  for (let i = 0; i < times; i += 1) chain = chain.then(() => new Promise((resolve) => setTimeout(resolve, 0)));
  return chain;
}

const assetRow = (id, width) => ({
  id,
  label: 'برچسب ' + id,
  altEn: 'alt ' + id,
  altFa: 'متن جایگزین ' + id,
  format: 'png',
  byteLength: 4096,
  width,
  height: 1600,
  digest: id === 'm-1' ? 'a'.repeat(64) : 'b'.repeat(64),
  revision: 1,
  objectKey: 'media/' + id + '.png',
  addedAt: 1_800_000_000_000,
  updatedAt: 1_800_000_000_000
});

// m-1 is named by an artwork so its dependency list and its detach button are real, and a stale paint of it is
// visible in more than one place on the card.
const detailOf = (id, extra) => ({
  asset: assetRow(id, id === 'm-1' ? 1200 : 800),
  delivery: Object.assign({ available: false, reason: 'Media bytes are not served in this environment.' }, extra || {}),
  uses: id === 'm-1' ? [{ productId: 'lot-1', productTitle: 'Canvas no.1', slot: 'main', position: null }] : []
});

// The two shapes /status answers with: a description-only backend, and the r2 backend the Owner selected, whose byte
// route and upload route both exist. Which one the panel has seen is what decides whether the upload form is open.
const SAMPLE_STATUS = {
  installed: true, backend: 'local-sample', backendProduction: false, writable: true, servesBytes: false,
  reason: 'The sample backend stores descriptions only; no byte transport is configured, so the file is not served.',
  maxBytes: 26214400,
  counts: { assets: 2, attached: 1, bytes: 8192 }
};
const R2_STATUS = Object.assign({}, SAMPLE_STATUS, {
  backend: 'r2', backendProduction: true, servesBytes: true,
  reason: 'Masters are read from the bound R2 bucket under a key derived from their own digest.'
});
const FILE_CEILING = 26214400;

async function bootMediaPanel(options) {
  const config = options || {};
  const statusPayload = config.status === undefined ? SAMPLE_STATUS : config.status;
  const calls = [];
  const elements = new Map();
  const pending = new Map();
  const fetchImpl = async (url, options = {}) => {
    const path = String(url);
    const method = options.method || 'GET';
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : (options.body ?? null);
    calls.push({
      url: path, method, body,
      headers: options.headers ? Object.assign({}, options.headers) : {},
      credentials: options.credentials,
      form: options.body instanceof FormData ? options.body : null
    });
    if (path === '/api/auth/me') return ok({ authenticated: true, csrfToken: 'csrf-token' });
    if (path === '/api/admin/media/status') return ok(statusPayload);
    if (path === '/api/admin/media/upload' && method === 'POST') {
      return ok(config.upload ? config.upload.payload : {
        stored: true, created: [assetRow('m-9', 1200)], existing: [], imported: 1
      }, config.upload ? config.upload.status : 201);
    }
    const detail = path.match(new RegExp('^' + ASSET_ROUTE + '([A-Za-z0-9_-]+)$'));
    if (detail && method === 'GET') {
      const box = deferred();
      pending.set(detail[1], box);
      // A refused read is answered the way the Worker answers it: an error body and a status, so the panel reports
      // the server's own sentence rather than a thrown transport failure.
      return box.promise.then((payload) => ok(payload), (message) => ok({ error: message }, 500));
    }
    if (path.startsWith(ASSET_ROUTE) && method === 'PUT') return ok({ asset: assetRow(path.slice(ASSET_ROUTE.length), 1200) });
    if (path.startsWith(ASSET_ROUTE) && method === 'DELETE') return ok({ deleted: path.slice(ASSET_ROUTE.length) });
    if (path.startsWith('/api/admin/media/assets')) {
      return ok({ assets: [assetRow('m-1', 1200), assetRow('m-2', 800)] });
    }
    if (path.startsWith('/api/admin/media/products/')) {
      if (method === 'PUT') {
        return ok({
          media: {
            main: body && body.main ? { assetId: body.main } : null,
            cover: body && body.cover ? { assetId: body.cover } : null,
            gallery: ((body && body.gallery) || []).map((assetId) => ({ assetId, position: 0 }))
          }
        });
      }
      return ok({ media: { main: null, cover: null, gallery: [] } });
    }
    return ok({});
  };
  const getElement = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement(id));
    return elements.get(id);
  };
  const tab = getElement('nav-media');
  tab.setAttribute('data-tab', 'media');
  tab.setAttribute('aria-controls', 'panel-media');
  const window = { fetch: fetchImpl, setTimeout, clearTimeout, location: { replace() {} }, console, confirm: () => true, addEventListener() {} };
  const document = {
    readyState: 'complete',
    getElementById: (id) => (id === 'nav-media' || id === 'panel-media' || String(id).startsWith('media-') ? getElement(id) : null),
    querySelector: (selector) => (selector === '[data-tab="media"]' ? tab : null),
    querySelectorAll: (selector) => (selector === '[data-tab][aria-controls]' ? [tab] : []),
    createElement: (tag) => makeElement(tag),
    addEventListener() {}
  };
  vm.runInNewContext(adminSource, {
    window, document, fetch: fetchImpl, Promise, Intl, Date, Number, String, Object, Array, Boolean, Error,
    URLSearchParams, setTimeout, clearTimeout, console, isFinite, isNaN, encodeURIComponent, JSON, RegExp, Math,
    TextEncoder: globalThis.TextEncoder, FormData: globalThis.FormData, File: globalThis.File
  });
  const pickFile = (size, name) => {
    const picker = getElement('media-upload-file');
    picker.files = [new File([new Uint8Array(size)], name || 'master.png', { type: 'image/png' })];
    return picker;
  };
  return {
    calls,
    tab,
    getElement,
    pickFile,
    uploadCalls: () => calls.filter((call) => call.url === '/api/admin/media/upload'),
    submitUpload: async () => {
      getElement('media-upload-form').handlers.submit({ preventDefault() {} });
      await settle();
    },
    detailReads: () => calls.filter((call) => call.method === 'GET' && new RegExp('^' + ASSET_ROUTE + '[A-Za-z0-9_-]+$').test(call.url))
      .map((call) => call.url.slice(ASSET_ROUTE.length)),
    resolveDetail: async (id, payload) => {
      const box = pending.get(id);
      if (!box) throw new Error('no detail read is open for ' + id);
      pending.delete(id);
      box.resolve(payload);
      await settle();
    },
    rejectDetail: async (id, message) => {
      const box = pending.get(id);
      if (!box) throw new Error('no detail read is open for ' + id);
      pending.delete(id);
      box.reject(message || 'اطلاعات فایل خوانده نشد');
      await settle();
    },
    openMediaTab: async () => {
      await settle();
      tab.handlers.click();
      await settle();
    },
    clickRow: async (id, action) => {
      getElement('media-rows').handlers.click({
        target: { closest: () => ({ dataset: { mediaAction: action, mediaAsset: id } }) }
      });
      await settle(2);
    }
  };
}

test('clicking a second file while the first is reading issues a read for the second', async () => {
  const api = await bootMediaPanel();
  await api.openMediaTab();
  assert.ok(api.calls.some((call) => call.url === '/api/admin/media/status'), 'the library tab reads its own status');
  await api.clickRow('m-1', 'info');
  await api.clickRow('m-2', 'info');
  assert.deepEqual(api.detailReads(), ['m-1', 'm-2'],
    'a click on another file cannot be answered by the read already in flight for a different one');
});

test('the slower read cannot paint the card of the file the Owner chose last', async () => {
  const api = await bootMediaPanel();
  await api.openMediaTab();
  await api.clickRow('m-1', 'info');
  await api.clickRow('m-2', 'info');
  // The first answer arrives late — after the Owner has already moved on to the second file.
  await api.resolveDetail('m-1', detailOf('m-1'));
  assert.equal(api.getElement('media-detail-sub').textContent, 'm-2',
    'the card still names the file that was clicked, not the one whose read finished first');
  assert.equal(api.getElement('media-label').value, '', 'none of the first file’s label is left in the form');
  assert.equal(api.getElement('media-alt-en').value, '', 'and neither is its alt text');
  assert.equal(api.getElement('media-facts').children.length, 0);
  assert.equal(api.getElement('media-detach').disabled, true, 'a write button stays disabled until the right file is read');
  assert.match(api.getElement('media-detail-status').textContent, /در حال خواندن/);

  await api.resolveDetail('m-2', detailOf('m-2'));
  assert.equal(api.getElement('media-detail-sub').textContent, 'برچسب m-2', 'the chosen file paints when its own read lands');
  assert.equal(api.getElement('media-label').value, 'برچسب m-2');
  assert.equal(api.getElement('media-alt-en').value, 'alt m-2');
});

test('a metadata save during the race writes nothing to the abandoned file', async () => {
  const api = await bootMediaPanel();
  await api.openMediaTab();
  await api.clickRow('m-1', 'info');
  await api.clickRow('m-2', 'info');
  await api.resolveDetail('m-1', detailOf('m-1'));
  api.getElement('media-label').value = 'برچسب تازه';
  api.getElement('media-meta-form').handlers.submit({ preventDefault() {} });
  await settle();
  const stray = api.calls.filter((call) => call.method === 'PUT' && /\/assets\/m-1$/.test(call.url));
  assert.equal(stray.length, 0, 'the Owner is editing m-2, so no write may name m-1');
  assert.equal(api.calls.filter((call) => call.method === 'PUT').length, 0, 'and nothing is saved from a card that has not read its file');

  await api.resolveDetail('m-2', detailOf('m-2'));
  api.getElement('media-label').value = 'برچسب تازه';
  api.getElement('media-meta-form').handlers.submit({ preventDefault() {} });
  await settle();
  const saved = api.calls.filter((call) => call.method === 'PUT' && /\/assets\//.test(call.url));
  assert.deepEqual(saved.map((call) => call.url), [ASSET_ROUTE + 'm-2'], 'the save goes to the selected file once it is read');
  assert.equal(saved[0].body.label, 'برچسب تازه');
});

test('the attach card adds the file that was clicked, not the one read before it', async () => {
  const api = await bootMediaPanel();
  await api.openMediaTab();
  await api.clickRow('m-1', 'attach');
  await api.clickRow('m-2', 'attach');
  await api.resolveDetail('m-1', detailOf('m-1'));
  await api.resolveDetail('m-2', detailOf('m-2'));
  const product = api.getElement('media-attach-product');
  product.value = 'lot-1';
  product.handlers.change();
  await settle();
  api.getElement('media-gallery-add').handlers.click();
  await settle();
  api.getElement('media-attach-save').handlers.click();
  await settle();
  const put = api.calls.filter((call) => call.method === 'PUT' && /\/api\/admin\/media\/products\/lot-1$/.test(call.url));
  assert.equal(put.length, 1, 'the gallery save reaches the product once');
  assert.deepEqual(put[0].body.gallery, ['m-2'], 'and it carries the file the Owner clicked, not the earlier selection');
});

test('closing the card retires a read that is still running', async () => {
  const api = await bootMediaPanel();
  await api.openMediaTab();
  await api.clickRow('m-1', 'info');
  api.getElement('media-detail-close').handlers.click();
  await api.resolveDetail('m-1', detailOf('m-1'));
  assert.equal(api.getElement('media-detail-card').hidden, true,
    'a file the Owner closed does not reopen itself when its read lands');
  assert.equal(api.getElement('media-label').value, '');
});

test('a failed read leaves the library selectable and never claims a file was shown', async () => {
  const api = await bootMediaPanel();
  await api.openMediaTab();
  await api.clickRow('m-1', 'info');
  await api.rejectDetail('m-1', 'اطلاعات فایل خوانده نشد');
  assert.match(api.getElement('media-detail-status').textContent, /خوانده نشد/);
  assert.equal(api.getElement('media-save-meta').disabled, true);
  await api.clickRow('m-2', 'info');
  assert.deepEqual(api.detailReads(), ['m-1', 'm-2'], 'the refusal does not wedge the panel on the file that failed');
  await api.resolveDetail('m-2', detailOf('m-2'));
  assert.equal(api.getElement('media-label').value, 'برچسب m-2');
});

// --- the upload form ---------------------------------------------------------------------------------------------------

test('the upload form opens only for a backend the server says can hold files', async () => {
  const described = await bootMediaPanel();
  await described.openMediaTab();
  assert.equal(described.getElement('media-upload-save').disabled, true,
    'a backend that holds no bytes must not offer an upload the route refuses');
  assert.equal(described.getElement('media-upload-file').disabled, true, 'and the picker stays shut with it');
  assert.match(described.getElement('media-upload-note').textContent, /بک‌اند نمونه/,
    'the note carries the backend’s own reason, in Persian, rather than a panel-invented one');

  const stored = await bootMediaPanel({ status: R2_STATUS });
  await stored.openMediaTab();
  assert.equal(stored.getElement('media-upload-save').disabled, false, 'with r2 selected the upload is open');
  assert.equal(stored.getElement('media-upload-file').disabled, false);
  const ceilingNote = stored.getElement('media-upload-note').textContent;
  assert.match(ceilingNote, /مگابایت/, 'the note states the ceiling the server published');
  assert.match(ceilingNote, /PNG/, 'and the formats the header check accepts');

  const smaller = await bootMediaPanel({ status: Object.assign({}, R2_STATUS, { maxBytes: FILE_CEILING / 4 }) });
  await smaller.openMediaTab();
  assert.notEqual(smaller.getElement('media-upload-note').textContent, ceilingNote,
    'the stated ceiling follows the server’s number instead of a constant copied into the panel');

  const blind = await bootMediaPanel({ status: Object.assign({}, R2_STATUS, { maxBytes: 0 }) });
  await blind.openMediaTab();
  assert.equal(/حداکثر اندازه/.test(blind.getElement('media-upload-note').textContent), false,
    'a status that publishes no ceiling makes the panel say nothing about one');
});

test('an upload posts the file as multipart and then re-reads what the server filed', async () => {
  const api = await bootMediaPanel({ status: R2_STATUS });
  await api.openMediaTab();
  api.pickFile(83);
  api.getElement('media-upload-label').value = '  پرتره ۱  ';
  api.getElement('media-upload-alt-en').value = ' Portrait no.1 ';
  await api.submitUpload();

  const posts = api.uploadCalls();
  assert.equal(posts.length, 1, 'one request per accepted send');
  const post = posts[0];
  assert.equal(post.method, 'POST');
  assert.equal(post.credentials, 'same-origin', 'the master travels on the same session as the rest of the admin');
  assert.equal(post.headers['Content-Type'], undefined, 'no content type is declared, so the browser owns the boundary');
  assert.equal(post.headers['X-CSRF-Token'], 'csrf-token', 'and the state change still carries the CSRF token');
  assert.equal(post.headers.Accept, 'application/json');
  assert.ok(post.form instanceof FormData, 'the body is a real multipart form, not a JSON string');
  assert.deepEqual([...post.form.keys()], ['file', 'label', 'altEn'],
    'only the fields the route accepts are sent, and an empty alt text is left out rather than sent blank');
  assert.equal(post.form.get('label'), 'پرتره ۱', 'the panel trims what it sends');
  assert.equal(post.form.get('altEn'), 'Portrait no.1');
  assert.equal(Number(post.form.get('file').size), 83);

  assert.match(api.getElement('media-upload-status').textContent, /ثبت شد/);
  assert.equal(api.getElement('media-upload-label').value, '', 'the form is cleared once the file is filed');
  assert.equal(api.getElement('media-upload-file').value, '', 'including the picker, so the next send cannot reuse it');

  const after = api.calls.slice(api.calls.indexOf(post) + 1);
  assert.ok(after.some((call) => call.url === '/api/admin/media/status'),
    'the library is re-read from the server rather than patched from what was typed');
  assert.ok(after.some((call) => call.url.startsWith('/api/admin/media/assets')), 'and so is the list');
  assert.deepEqual(api.detailReads(), ['m-9'], 'the row the server created is the one the card opens');
  await api.resolveDetail('m-9', detailOf('m-9', { available: true }));
  assert.equal(api.getElement('media-detail-sub').textContent, 'برچسب m-9');
});

test('a file over the published ceiling is refused before anything is sent', async () => {
  const api = await bootMediaPanel({ status: Object.assign({}, R2_STATUS, { maxBytes: 1024 }) });
  await api.openMediaTab();
  api.pickFile(4096);
  api.getElement('media-upload-label').value = 'تصویر بزرگ';
  await api.submitUpload();
  assert.deepEqual(api.uploadCalls(), [], 'no request carries a file the library would refuse');
  assert.equal(api.getElement('media-upload-label').value, 'تصویر بزرگ', 'and nothing the Owner typed is thrown away');
  assert.match(api.getElement('media-upload-status').textContent, /سقف کتابخانه/);
});

test('the server’s own refusal reaches the Owner in Persian, with the form kept for a second try', async () => {
  const api = await bootMediaPanel({
    status: R2_STATUS,
    upload: { status: 415, payload: { error: 'Only PNG, JPEG, WebP or AVIF images are accepted' } }
  });
  await api.openMediaTab();
  api.pickFile(1200, 'diagram.svg');
  api.getElement('media-upload-label').value = 'نمودار';
  await api.submitUpload();
  assert.equal(api.uploadCalls().length, 1, 'a file under the ceiling is sent; the server is what decides');
  assert.match(api.getElement('media-upload-status').textContent, /تنها تصویرهای PNG/);
  assert.equal(api.getElement('media-upload-label').value, 'نمودار');
  assert.deepEqual(api.detailReads(), [], 'a refused upload opens no card');
});

test('a sentence the panel does not know is passed through rather than hidden', async () => {
  const api = await bootMediaPanel({
    status: R2_STATUS,
    upload: { status: 500, payload: { error: 'The image is still filed after the removal' } }
  });
  await api.openMediaTab();
  api.pickFile(83);
  api.getElement('media-upload-label').value = 'آزمایش';
  await api.submitUpload();
  assert.equal(api.getElement('media-upload-status').textContent, 'The image is still filed after the removal',
    'an unmapped failure is reported verbatim so it can be reported, not smoothed over');
});

test('a picture whose bytes were already in the bucket says so instead of claiming a new file', async () => {
  const api = await bootMediaPanel({
    status: R2_STATUS,
    upload: { status: 201, payload: { stored: false, created: [assetRow('m-9', 1200)], existing: [], imported: 1 } }
  });
  await api.openMediaTab();
  api.pickFile(83);
  api.getElement('media-upload-label').value = 'کپی دوم';
  await api.submitUpload();
  assert.match(api.getElement('media-upload-status').textContent, /نسخهٔ دومی نوشته نشد/,
    'a second label for one master is the normal result of re-uploading, and the Owner is told which happened');
  await api.resolveDetail('m-9', detailOf('m-9', { available: true }));
});

test('a file the library already describes is reported as existing, not as filed', async () => {
  const api = await bootMediaPanel({
    status: R2_STATUS,
    upload: { status: 200, payload: { stored: false, created: [], existing: [assetRow('m-1', 1200)], imported: 1 } }
  });
  await api.openMediaTab();
  api.pickFile(83);
  api.getElement('media-upload-label').value = 'همان فایل';
  await api.submitUpload();
  assert.match(api.getElement('media-upload-status').textContent, /از پیش در کتابخانه بود/);
  assert.deepEqual(api.detailReads(), ['m-1'], 'and the card opens on the row that was already there');
  await api.resolveDetail('m-1', detailOf('m-1'));
});

// --- the preview -------------------------------------------------------------------------------------------------------

test('the preview asks for bytes only for a file the server says is servable', async () => {
  const api = await bootMediaPanel({ status: R2_STATUS });
  await api.openMediaTab();
  const image = api.getElement('media-preview-image');

  await api.clickRow('m-1', 'info');
  await api.resolveDetail('m-1', detailOf('m-1'));
  assert.equal(image.getAttribute('src'), null, 'a row whose bytes are not served is given no address');
  assert.equal(image.hidden, true, 'and the element stays hidden instead of showing a broken frame');
  assert.match(api.getElement('media-preview-note').textContent, /فایل در این محیط سرو نمی‌شود/,
    'the reason is the backend’s own, in Persian');

  await api.clickRow('m-2', 'info');
  await api.resolveDetail('m-2', detailOf('m-2', {
    available: true, reason: 'Stored as the master under media/bbbbbbbb.png in the bound R2 bucket.'
  }));
  assert.equal(image.getAttribute('src'), ASSET_ROUTE + 'm-2/bytes',
    'the only address a preview takes is the byte route the Worker already guards');
  assert.equal(image.alt, 'برچسب m-2', 'and it carries the file’s own label as its accessible name');
  assert.equal(image.hidden, false);

  await api.clickRow('m-1', 'info');
  assert.equal(image.hidden, true, 'moving to another file retires the picture that was on screen');
  assert.equal(image.getAttribute('src'), null, 'including its address, so a stale byte request cannot restart it');
  await api.resolveDetail('m-1', detailOf('m-1'));
});
