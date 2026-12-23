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
  await settle();
  const { elements, badge, seal } = result;
  assert.deepEqual(calls, [
    'http://localhost:8787/api/public/enamad', 'http://localhost:8787/api/public/site',
    'http://localhost:8787/api/public/auction/lots/object-live'
  ], 'a live catalog lot also asks for its published cost disclosure');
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

// The pre-entry cost disclosure is the one part of an auction page a customer is bound by, so it is proven against
// the real site.js: only server-computed figures reach the document, an undecided rule renders nothing rather than
// a zero, one lot asks the API once, and a closed site asks nothing at all. Local evidence only — the route answers
// only after migrations 0013 and 0014 are applied and the site mode is open.

function settle(times = 10) {
  let chain = Promise.resolve();
  for (let i = 0; i < times; i += 1) chain = chain.then(() => new Promise((resolve) => setTimeout(resolve, 0)));
  return chain;
}

const CATALOG = {
  products: [{
    id: 'object-live', name: 'Live Object', description: 'From local API', sample: false,
    status: 'open', basePriceToman: 120000, entryFeeToman: 2500,
    opensAt: null, closesAt: null, specifications: { Material: 'Polymer' }, artwork: 'art-orbit'
  }]
};

const FULL_DISCLOSURE = {
  stage: 'pre-entry', tariffId: 'tariff-2027-1', currency: 'IRR',
  entryFeeRial: 5000000, entryFeeToman: 500000, entryFeeRefundable: false, entryFeeDeductedFromPrice: false,
  depositRial: 20000000, depositToman: 2000000, depositRefundable: true,
  buyerFee: { mode: 'flat', rateBps: 0, amountRial: 3000000, amountToman: 300000 },
  shippingPayer: 'buyer', shippingEstimateRial: 1000000, shippingEstimateToman: 100000, shippingConfirmed: false,
  payableNowRial: 25000000, payableNowToman: 2500000
};

/** Runs site.js against a stub whose detail sections exist, and records what the cost block was asked to insert. */
function runDisclosureSite({ siteMode = 'full_site', disclosure = FULL_DISCLOSURE, disclosureStatus = 200 } = {}) {
  const calls = [];
  const inserted = [];
  const holders = [];
  const factList = { nextSibling: null, parentNode: null };
  const disc = { getAttribute: () => '#products', setAttribute() {} };
  const section = {
    querySelector(selector) { return selector === '.fact-list' ? factList : null; },
    insertBefore(node) { inserted.push(node); }
  };
  factList.parentNode = section;
  const elements = {
    'product-grid': { innerHTML: '', textContent: '' },
    'product-details': { innerHTML: '', textContent: '' },
    'coming-soon': { hidden: true },
    'object-object-live': section,
    'join-form': { checkValidity: () => true, reportValidity() {}, addEventListener() {} },
    'form-message': { textContent: '' },
    'contact-list': { hidden: true }, 'contact-phone-row': { hidden: true }, 'contact-phone': { hidden: true },
    'contact-mobile-row': { hidden: true }, 'contact-mobile': { hidden: true },
    'contact-address-row': { hidden: true }, 'contact-address': { hidden: true }
  };
  const createElement = () => {
    const holder = { firstChild: null, set innerHTML(value) { this._html = value; this.firstChild = { nodeType: 1, outerHTML: value }; } };
    holders.push(holder);
    return holder;
  };
  const fetch = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith('/api/public/enamad')) return { ok: true, json: async () => ({}) };
    if (String(url).includes('/api/public/auction/lots/')) {
      if (disclosureStatus !== 200) return { ok: false, status: disclosureStatus, json: async () => ({}) };
      return { ok: true, json: async () => ({ productId: 'object-live', tariffId: 'tariff-2027-1', auctionState: 'open', open: true, disclosure }) };
    }
    return { ok: true, json: async () => ({ siteMode, settings: {}, products: CATALOG.products }) };
  };
  const window = {
    location: { protocol: 'http:', hostname: 'localhost', hash: '#products', pathname: '/', search: '' },
    history: { replaceState() {} },
    fetch, setTimeout, clearTimeout, console: { warn() {} }
  };
  vm.runInNewContext(source, {
    window,
    document: {
      getElementById: (id) => elements[id], querySelector: (selector) => (selector === '.landing__disc' ? disc : null),
      createElement, body: { classList: { add() {}, remove() {} } }
    },
    Promise, Intl, Date, Number, String, Object, Array, encodeURIComponent, isNaN, isFinite, JSON, Math
  });
  return settle().then(() => ({ calls, inserted, holders, elements }));
}

test('an open lot publishes its cost block from the server figures alone', async () => {
  const { calls, inserted, holders } = await runDisclosureSite();
  assert.deepEqual(calls.filter((url) => url.includes('/auction/lots/')),
    ['http://localhost:8787/api/public/auction/lots/object-live'], 'exactly one disclosure request per lot');
  assert.equal(inserted.length, 1, 'the block is inserted into the detail card');
  const html = holders[holders.length - 1]._html;
  assert.match(html, /class="fee-disclosure"/);
  assert.match(html, /What taking part costs/);
  assert.match(html, /500,000 Toman/);
  assert.match(html, /2,000,000 Toman/);
  assert.match(html, /300,000 Toman/);
  assert.match(html, /2,500,000 Toman/);
  assert.match(html, /estimate, confirmed before invoicing/);
  assert.match(html, /The highest bid alone does not decide a winner/);
  assert.doesNotMatch(html, /16000000|16,000,000/, 'the live top bid is never printed on a public page');
  assert.doesNotMatch(html, /style="|onclick=|onchange=|<script/, 'the disclosure adds no inline style, handler or script');
  assert.equal(html.includes('NaN'), false);
});

test('a percentage buyer fee is stated as a rate, never as an invented amount', async () => {
  const { holders } = await runDisclosureSite({
    disclosure: Object.assign({}, FULL_DISCLOSURE, { buyerFee: { mode: 'percent', rateBps: 750, amountRial: null, amountToman: null } })
  });
  const html = holders[holders.length - 1]._html;
  assert.match(html, /7\.5% of the hammer price/, 'basis points are printed as text, not float-divided');
  assert.doesNotMatch(html, /undefined|NaN/);
});

test('a figure the owner has not decided is left out rather than shown as zero', async () => {
  const { holders } = await runDisclosureSite({
    disclosure: Object.assign({}, FULL_DISCLOSURE, {
      entryFeeToman: null, depositToman: -5, payableNowToman: 12.5, buyerFee: { mode: 'none', rateBps: 0, amountRial: 0, amountToman: 0 }
    })
  });
  const html = holders[holders.length - 1]._html;
  assert.equal(html.includes('Entry fee'), false, 'a null entry fee is not a free entry');
  assert.equal(html.includes('Refundable deposit'), false, 'a negative deposit is not a deposit');
  assert.equal(html.includes('Payable to enter'), false, 'a fractional total is refused, not rounded');
  assert.equal(html.includes('Buyer fee'), false, 'a tariff with no buyer fee says so by silence');
  assert.match(html, /Shipping/, 'the shipping line is independent of the money that was refused');
});

test('a lot with no published tariff, or a refused disclosure request, shows no cost block', async () => {
  for (const status of [404, 500]) {
    const { inserted, holders } = await runDisclosureSite({ disclosureStatus: status });
    assert.equal(inserted.length, 0, 'nothing is inserted when the API refuses (status ' + status + ')');
    assert.equal(holders.some((holder) => holder._html && holder._html.includes('fee-disclosure')), false);
  }
});

test('a closed site asks for no auction disclosure, and the fictional samples never do', async () => {
  const { calls } = await runDisclosureSite({ siteMode: 'coming_soon' });
  assert.equal(calls.some((url) => url.includes('/auction/lots/')), false, 'the closed catalog publishes no fee sheet');
  const direct = runSite('file:', '', () => { throw new Error('direct-file fallback must not fetch'); });
  assert.ok(direct.elements['product-grid'].innerHTML.includes('object-card'), 'the offline samples still render');
});

test('every public label the page uses exists in both shipped dictionaries', async () => {
  const bundle = await readFile(new URL('../docs/i18n.js', import.meta.url), 'utf8');
  const resolved = [...source.matchAll(/tr\('((?:detail|card)\.[A-Za-z]+)'/g)].map((match) => match[1]);
  assert.ok(resolved.length >= 20, 'the cards and detail views are fully localised, found ' + resolved.length + ' keys');
  const en = bundle.slice(bundle.indexOf("    en: {"), bundle.indexOf("    fa: {"));
  const fa = bundle.slice(bundle.indexOf("    fa: {"), bundle.indexOf('};', bundle.indexOf("    fa: {")));
  const missing = resolved.filter((key) => !en.includes("'" + key + "'") || !fa.includes("'" + key + "'"));
  assert.deepEqual([...new Set(missing)], [], 'no public label may exist in one language only');
});
