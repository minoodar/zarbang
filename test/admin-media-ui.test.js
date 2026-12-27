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
// Local evidence only: the real admin.js inside a fake DOM with the network stubbed, no storage backend, no upload,
// no deployed database.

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
const detailOf = (id) => ({
  asset: assetRow(id, id === 'm-1' ? 1200 : 800),
  delivery: { available: false, reason: 'محل نگهداری فایل انتخاب نشده است.' },
  uses: id === 'm-1' ? [{ productId: 'lot-1', productTitle: 'Canvas no.1', slot: 'main', position: null }] : []
});

async function bootMediaPanel() {
  const calls = [];
  const elements = new Map();
  const pending = new Map();
  const fetchImpl = async (url, options = {}) => {
    const path = String(url);
    const method = options.method || 'GET';
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : (options.body ?? null);
    calls.push({ url: path, method, body });
    if (path === '/api/auth/me') return ok({ authenticated: true, csrfToken: 'csrf-token' });
    if (path === '/api/admin/media/status') {
      return ok({
        installed: true, backend: 'local-sample', servesBytes: false, reason: 'فایل در هیچ مکانی نیست.',
        counts: { assets: 2, attached: 1, bytes: 8192 }
      });
    }
    const detail = path.match(new RegExp('^' + ASSET_ROUTE + '([A-Za-z0-9_-]+)$'));
    if (detail && method === 'GET') {
      const box = deferred();
      pending.set(detail[1], box);
      // A refused read is answered the way the Worker answers it: an error body and a status, so the panel reports
      // the server's own Persian sentence rather than a thrown transport failure.
      return box.promise.then((payload) => ok(payload), (message) => ok({ error: message }, 500));
    }
    if (path.startsWith(ASSET_ROUTE) && method === 'PUT') return ok({ asset: assetRow(path.slice(ASSET_ROUTE.length), 1200) });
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
    TextEncoder: globalThis.TextEncoder
  });
  return {
    calls,
    tab,
    getElement,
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
