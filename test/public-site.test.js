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
    'form-message': { textContent: '' },
    'contact-list': { hidden: true, textContent: '' },
    'contact-phone-row': { hidden: true }, 'contact-phone': { hidden: true, textContent: '' },
    'contact-mobile-row': { hidden: true }, 'contact-mobile': { hidden: true, textContent: '' },
    'contact-address-row': { hidden: true }, 'contact-address': { hidden: true, textContent: '' }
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

// The contact block is settings-driven: nothing in the bundle owns an address or a number, and an absent value shows
// no row instead of a placeholder the owner would have to hunt for later.
function runContactSite(settings) {
  const result = runSite('http:', 'localhost', async (url) => {
    if (url.endsWith('/api/public/enamad')) return { ok: true, json: async () => ({ id: '1', code: 'c', enabled: false }) };
    return { ok: true, json: async () => ({ products: [], settings, siteMode: 'full_site' }) };
  });
  return new Promise((resolve) => setImmediate(() => resolve(result)));
}

test('public contact rows render the four owner-managed facts and nothing invented', async () => {
  const { elements } = await runContactSite({
    phone: '028-000-0000', phone_mobile: '0912-000-0000',
    address_en: 'No. 1, Example Street, Qazvin, Iran', address_fa: 'قزوین، خیابان نمونه، پلاک ۱'
  });
  assert.equal(elements['contact-list'].hidden, false, 'a usable setting must reveal the contact list');
  assert.equal(elements['contact-phone-row'].hidden, false);
  assert.equal(elements['contact-phone'].textContent, '028-000-0000');
  assert.equal(elements['contact-mobile'].textContent, '0912-000-0000');
  assert.equal(elements['contact-address'].textContent, 'قزوین، خیابان نمونه، پلاک ۱',
    'with no language chosen the page is Persian, so the Persian address is the one shown');
});

test('a missing contact setting hides its own row instead of leaving a placeholder behind', async () => {
  const { elements } = await runContactSite({ phone: '028-000-0000', address_fa: '   ' });
  assert.equal(elements['contact-phone'].textContent, '028-000-0000');
  assert.equal(elements['contact-mobile-row'].hidden, true, 'an unsaved mobile must not appear as an empty line');
  assert.equal(elements['contact-address-row'].hidden, true, 'a blank address is an unsaved address');
  assert.equal(elements['contact-address'].textContent, '');

  const empty = await runContactSite(undefined);
  assert.equal(empty.elements['contact-list'].hidden, true, 'no settings at all means no contact block at all');
});

// The shipped document owns labels, not facts: the owner's address and numbers live in the settings the panel writes,
// so a correction there needs no bundle edit and the file can never serve a stale number.
test('the shipped contact block carries labels only and no placeholder text', async () => {
  for (const file of ['../index.html', '../docs/index.html']) {
    const html = await readFile(new URL(file, import.meta.url), 'utf8');
    const block = html.match(/<div class="contact-anchor" id="contact">[\s\S]*?<\/div>/);
    assert.ok(block, file + ' must carry the settings-driven contact block');
    assert.equal(/<span class="contact-value"[^>]*>[^<\s]/.test(block[0]), false, 'every value slot ships empty');
    assert.equal(block[0].includes('data-i18n="footer.placeholderText"'), false, 'the contact section is no longer a placeholder');
    assert.equal(/\d{4}/.test(block[0].replace(/id="[^"]*"/g, '')), false, 'no phone digits may be baked into the bundle');
    assert.equal((html.match(/data-i18n="footer\.placeholderText"/g) || []).length, 3,
      'the three content pages keep their placeholder line and the contact block does not');
  }
});
