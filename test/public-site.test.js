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
  const window = { location: { protocol, hostname }, fetch, setTimeout, clearTimeout, console: { warn() {} } };
  vm.runInNewContext(source, {
    window,
    document: { getElementById: (id) => elements[id] },
    Promise, Intl, Date, Number, String, Object, Array, encodeURIComponent, isNaN
  });
  return elements;
}

test('public page renders its three Toman sample cards for direct-file use without network calls', () => {
  const elements = runSite('file:', '', () => { throw new Error('direct-file fallback must not fetch'); });
  assert.equal((elements['product-grid'].innerHTML.match(/class="object-card"/g) || []).length, 3);
  assert.match(elements['product-grid'].innerHTML, /1,200,000 Toman/);
  assert.match(elements['product-grid'].innerHTML, /FICTIONAL SAMPLE/);
  assert.match(elements['product-details'].innerHTML, /No countdown is shown/);
});

test('public page replaces fallback with a valid API catalog using Toman values', async () => {
  const calls = [];
  const elements = runSite('http:', 'localhost', async (url) => {
    calls.push(url);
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
  assert.deepEqual(calls, ['http://localhost:8787/api/public/site']);
  assert.match(elements['product-grid'].innerHTML, /Live Object/);
  assert.match(elements['product-grid'].innerHTML, /120,000 Toman/);
  assert.doesNotMatch(elements['product-grid'].innerHTML, /FICTIONAL SAMPLE/);
  assert.match(elements['product-details'].innerHTML, /Entries open soon/);
});
