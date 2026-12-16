import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../docs/site.js', import.meta.url), 'utf8');

function runSite(protocol, hostname, fetch) {
  const elements = {
    'product-grid': { innerHTML: '', textContent: '' },
    'product-details': { innerHTML: '', textContent: '' },
    'join-form': { checkValidity: () => true, reportValidity() {}, addEventListener() {} },
    'form-message': { textContent: '' }
  };
  const seal = { src: '', attributes: {}, setAttribute(name, value) { this.attributes[name] = value; } };
  const badge = { hidden: false, href: '', querySelector(selector) { return selector === '.zt__seal' ? seal : null; } };
  const window = { location: { protocol, hostname }, fetch, setTimeout, clearTimeout, console: { warn() {} } };
  vm.runInNewContext(source, {
    window,
    document: { getElementById: (id) => elements[id], querySelector: (selector) => selector === '.zt' ? badge : null },
    Promise, Intl, Date, Number, String, Object, Array, encodeURIComponent, isNaN
  });
  return { elements, badge, seal };
}

test('public page renders its three Toman sample cards for direct-file use without network calls', () => {
  const { elements } = runSite('file:', '', () => { throw new Error('direct-file fallback must not fetch'); });
  assert.equal((elements['product-grid'].innerHTML.match(/class="object-card"/g) || []).length, 3);
  assert.match(elements['product-grid'].innerHTML, /1,200,000 Toman/);
  assert.match(elements['product-grid'].innerHTML, /FICTIONAL SAMPLE/);
  assert.match(elements['product-details'].innerHTML, /No countdown is shown/);
});

test('public footer links to the Worker login page and never directly to the admin app', async () => {
  const pages = await Promise.all([
    readFile(new URL('../index.html', import.meta.url), 'utf8'),
    readFile(new URL('../docs/index.html', import.meta.url), 'utf8')
  ]);
  for (const html of pages) {
    const footer = html.match(/<footer class="site-footer"[^>]*>([\s\S]*?)<\/footer>/);
    assert.ok(footer, 'the public site footer must exist');
    const links = [...footer[1].matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)];
    const adminLink = links.find(([, href]) => href === 'https://api.zarbang.ir/login/');
    assert.ok(adminLink, 'the footer must link to the Worker login page');
    assert.equal(adminLink[2].replace(/<[^>]*>/g, '').trim(), 'دسترسی مدیر');
    assert.doesNotMatch(html, /href="[^"]*\/admin\//, 'the public site must not link directly to /admin/');
  }
});

test('public page replaces fallback with a valid API catalog using Toman values', async () => {
  const calls = [];
  const result = runSite('http:', 'localhost', async (url) => {
    calls.push(url);
    if (url.endsWith('/api/public/enamad')) {
      return { ok: true, json: async () => ({ id: '123456', code: 'safeCodeToken123', enabled: true }) };
    }
    return {
      ok: true,
      json: async () => ({ products: [{
        id: 'object-live', name: 'Live Object', description: 'From local API', sample: false,
        status: 'open', basePriceToman: 120000, entryFeeToman: 2500,
        opensAt: null, closesAt: null, specifications: { Material: 'Polymer' }, artwork: 'art-orbit'
      }] })
    };
  });
  await new Promise((resolve) => setImmediate(resolve));
  const { elements, badge, seal } = result;
  assert.deepEqual(calls, ['http://localhost:8787/api/public/enamad', 'http://localhost:8787/api/public/site']);
  assert.equal(badge.hidden, false);
  assert.equal(badge.href, 'https://trustseal.enamad.ir/?id=123456&Code=safeCodeToken123');
  assert.equal(seal.src, 'https://trustseal.enamad.ir/logo.aspx?id=123456&Code=safeCodeToken123');
  assert.equal(seal.attributes.code, 'safeCodeToken123');
  assert.match(elements['product-grid'].innerHTML, /Live Object/);
  assert.match(elements['product-grid'].innerHTML, /120,000 Toman/);
  assert.doesNotMatch(elements['product-grid'].innerHTML, /FICTIONAL SAMPLE/);
  assert.match(elements['product-details'].innerHTML, /Entries open soon/);
});
