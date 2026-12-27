import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const adminSource = await readFile(new URL('../worker/_public/admin/admin.js', import.meta.url), 'utf8');
const loginSource = await readFile(new URL('../worker/_public/login/login.js', import.meta.url), 'utf8');

function settle() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeElement(id, extra = {}) {
  const element = {
    id,
    value: '',
    textContent: '',
    hidden: false,
    disabled: false,
    readOnly: false,
    checked: false,
    selectedIndex: -1,
    options: [],
    dataset: {},
    attributes: {},
    handlers: {},
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener(type, handler) { this.handlers[type] = handler; },
    setAttribute(name, value) { this.attributes[name] = value; },
    removeAttribute(name) { delete this.attributes[name]; },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
    focus() {},
    closest() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    appendChild() {},
    removeChild() {},
    remove() {}
  };
  return Object.assign(element, extra);
}

function runAdminScript(fetchImpl) {
  const tab = makeElement('nav-settings', { attributes: { 'data-tab': 'settings', 'aria-controls': 'panel-settings' } });
  tab.tabIndex = 0;
  const phone = makeElement('site-phone');
  const phoneMobile = makeElement('site-phone-mobile');
  const addressEn = makeElement('site-address-en');
  const addressFa = makeElement('site-address-fa');
  const allowChoice = makeElement('allow-choice', { type: 'checkbox' });
  const defaultGateway = makeElement('default-gateway', {
    options: [{ value: 'zibal', index: 0, disabled: false }]
  });
  const saveButton = makeElement('save-settings');
  const toast = makeElement('toast');
  const panel = makeElement('panel-settings', {
    querySelectorAll(selector) {
      if (selector === 'input') return [phone, phoneMobile, addressEn, addressFa, allowChoice];
      if (selector === 'select, button') return [defaultGateway, saveButton];
      return [];
    }
  });
  const elements = {
    'panel-settings': panel,
    'site-phone': phone,
    'site-phone-mobile': phoneMobile,
    'site-address-en': addressEn,
    'site-address-fa': addressFa,
    'allow-choice': allowChoice,
    'default-gateway': defaultGateway,
    'save-settings': saveButton,
    toast
  };
  const window = { fetch: fetchImpl, setTimeout, clearTimeout, location: { replace() {} }, console, addEventListener() {} };
  const document = {
    readyState: 'complete',
    getElementById(id) { return elements[id] || null; },
    querySelector() { return null; },
    querySelectorAll(selector) { return selector === '[data-tab][aria-controls]' ? [tab] : []; },
    createElement(tag) { return makeElement(tag); },
    addEventListener() {}
  };
  vm.runInNewContext(adminSource, {
    window, document, fetch: fetchImpl, Promise, Intl, Date, Number, String, Object, Array, Boolean, Error,
    URLSearchParams, setTimeout, clearTimeout, console, isFinite, isNaN, encodeURIComponent
  });
  return { tab, phone, phoneMobile, saveButton, toast };
}

test('reopening admin settings re-enables the controls and save button from cache', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url === '/api/auth/me') return { status: 200, ok: true, json: async () => ({ authenticated: true, csrfToken: 'csrf-token' }) };
    if (url === '/api/admin/settings') {
      return {
        status: 200,
        ok: true,
        json: async () => ({ settings: { phone: '+98-21-00000000', phoneMobile: '0912-000-0000', addressEn: 'Address', addressFa: 'نشانی', defaultGateway: 'zibal', visitorsChooseGateway: false } })
      };
    }
    if (url === '/api/admin/gateways') {
      return {
        status: 200,
        ok: true,
        json: async () => ({ gateways: [{ gatewayKey: 'zibal', enabled: false, displayName: 'زیبال', mode: 'test', priority: 1, credentialSet: false }] })
      };
    }
    throw new Error(`Unexpected admin fetch: ${url}`);
  };

  const { tab, phone, phoneMobile, saveButton } = runAdminScript(fetchImpl);
  await settle();
  await settle();
  assert.equal(saveButton.disabled, false, 'the first visit must enable the save button');
  assert.equal(phone.readOnly, false);
  assert.equal(phoneMobile.value, '0912-000-0000', 'the fourth contact field is filled from the same settings read');

  tab.handlers.click();
  assert.equal(saveButton.disabled, false, 'the cached re-entry must not leave the save button disabled');
  await settle();
  await settle();
  assert.equal(saveButton.disabled, false, 'cached settings must not leave the save button disabled');
  assert.equal(phone.readOnly, false, 'cached settings must leave the contact fields editable');
  assert.equal(phoneMobile.readOnly, false, 'the mobile field is editable like the other three contact facts');
  assert.deepEqual(calls.slice(0, 3), ['/api/auth/me', '/api/admin/settings', '/api/admin/gateways']);
  assert.equal(calls.length, 3, 'cached settings must not be fetched again on re-entry');
});

function runLoginScript(fetchImpl) {
  const loginButton = makeElement('login-submit');
  const verifyButton = makeElement('verify-submit');
  const loginForm = makeElement('login-form', {
    reportValidity: () => true,
    querySelector(selector) { return selector === 'button[type="submit"]' ? loginButton : null; }
  });
  const totpForm = makeElement('totp-form', {
    hidden: true,
    querySelector(selector) { return selector === 'button[type="submit"]' ? verifyButton : null; }
  });
  const elements = {
    'login-form': loginForm,
    'totp-form': totpForm,
    'login-password': makeElement('login-password', { value: 'mock-password' }),
    'login-error': makeElement('login-error', { hidden: true }),
    'totp-error': makeElement('totp-error', { hidden: true }),
    'login-code': makeElement('login-code'),
    'login-recovery': makeElement('login-recovery'),
    'setup-view': makeElement('setup-view', { hidden: true }),
    'login-view': makeElement('login-view'),
    'auth-title': makeElement('auth-title'),
    'auth-intro': makeElement('auth-intro'),
    'get-totp': makeElement('get-totp'),
    'setup-form': makeElement('setup-form'),
    'setup-token': makeElement('setup-token'),
    'setup-password': makeElement('setup-password'),
    'setup-password-confirm': makeElement('setup-password-confirm'),
    'totp-setup': makeElement('totp-setup', { hidden: true }),
    'setup-code': makeElement('setup-code')
  };
  const navigations = [];
  const window = { fetch: fetchImpl, location: { replace(url) { navigations.push(url); } }, setTimeout, clearTimeout, console };
  const document = {
    getElementById(id) { return elements[id] || null; },
    createElement(tag) { return makeElement(tag); }
  };
  vm.runInNewContext(loginSource, {
    window, document, fetch: fetchImpl, Promise, Date, Number, String, Object, Array, Error, URLSearchParams,
    setTimeout, clearTimeout, console, encodeURIComponent
  });
  return { elements, navigations };
}

test('duplicate login and TOTP submissions issue one request each', async () => {
  let loginCalls = 0;
  let verifyCalls = 0;
  let resolveLogin;
  let resolveVerify;
  const loginResponse = new Promise((resolve) => { resolveLogin = resolve; });
  const verifyResponse = new Promise((resolve) => { resolveVerify = resolve; });
  const fetchImpl = (url) => {
    if (url === '/api/auth/csrf') return Promise.resolve({ ok: true, json: async () => ({ csrfToken: 'csrf-token' }) });
    if (url === '/api/auth/status') return Promise.resolve({ ok: true, json: async () => ({ hasAdmin: true, setupOpen: false }) });
    if (url === '/api/auth/login') { loginCalls += 1; return loginResponse; }
    if (url === '/api/auth/login/verify') { verifyCalls += 1; return verifyResponse; }
    throw new Error(`Unexpected login fetch: ${url}`);
  };

  const { elements, navigations } = runLoginScript(fetchImpl);
  await settle();

  elements['login-form'].handlers.submit({ preventDefault() {} });
  elements['login-form'].handlers.submit({ preventDefault() {} });
  await settle();
  assert.equal(loginCalls, 1, 'a double-clicked login form must issue one password request');
  assert.equal(loginButtonBusy(elements), true);

  resolveLogin({ ok: true, json: async () => ({ totpRequired: true }) });
  await settle();
  await settle();
  assert.equal(elements['totp-form'].hidden, false);
  assert.equal(elements['login-form'].hidden, true);

  elements['login-code'].value = '123456';
  elements['totp-form'].handlers.submit({ preventDefault() {} });
  elements['totp-form'].handlers.submit({ preventDefault() {} });
  await settle();
  assert.equal(verifyCalls, 1, 'a double-clicked TOTP form must issue one verify request');

  resolveVerify({ ok: true, json: async () => ({ ok: true }) });
  await settle();
  await settle();
  assert.deepEqual(navigations, ['/admin/']);
});

test('each login submission refreshes the CSRF token immediately before the request', async () => {
  const calls = [];
  let loginRequest;
  const fetchImpl = (url, options = {}) => {
    calls.push(url);
    if (url === '/api/auth/csrf') return Promise.resolve({ ok: true, json: async () => ({ csrfToken: 'csrf-' + calls.length }) });
    if (url === '/api/auth/status') return Promise.resolve({ ok: true, json: async () => ({ hasAdmin: true, setupOpen: false }) });
    if (url === '/api/auth/login') {
      loginRequest = options;
      return Promise.resolve({ ok: true, json: async () => ({ totpRequired: true }) });
    }
    throw new Error(`Unexpected login fetch: ${url}`);
  };

  const { elements } = runLoginScript(fetchImpl);
  await settle();
  await settle();
  const before = calls.length;
  elements['login-form'].handlers.submit({ preventDefault() {} });
  await settle();
  assert.deepEqual(calls.slice(before), ['/api/auth/csrf', '/api/auth/login']);
  assert.equal(loginRequest.headers['X-CSRF-Token'], 'csrf-' + (before + 1));
});

function loginButtonBusy(elements) {
  return Boolean(elements['login-form'].querySelector('button[type="submit"]').disabled);
}

function makeTreeElement(id, extra = {}) {
  const element = makeElement(id, extra);
  element.children = [];
  let text = '';
  Object.defineProperty(element, 'textContent', {
    get() { return text; },
    set(value) { text = String(value); if (text === '') element.children.length = 0; }
  });
  element.appendChild = (child) => { element.children.push(child); return child; };
  return element;
}

function runProductSearchScript(fetchImpl) {
  const confirmations = [];
  const tab = makeElement('nav-products', {
    attributes: { 'data-tab': 'products', 'aria-controls': 'panel-products', 'aria-selected': 'true' }
  });
  tab.tabIndex = 0;
  const panel = makeElement('panel-products', { hidden: false });
  const rows = makeTreeElement('product-rows');
  const count = makeElement('product-count');
  const empty = makeElement('products-empty', { hidden: true });
  const search = makeElement('product-search');
  const elements = {
    'panel-products': panel,
    'product-rows': rows,
    'product-count': count,
    'products-empty': empty,
    'product-search': search,
    'product-auction-filter': makeElement('product-auction-filter'),
    'product-group-search': makeElement('product-group-search'),
    'product-group-order': makeElement('product-group-order'),
    'product-visibility-filter': makeElement('product-visibility-filter'),
    'product-sort': makeElement('product-sort'),
    'product-detail': makeTreeElement('product-detail', { hidden: true, scrollIntoView() {} }),
    'product-detail-title': makeElement('product-detail-title'),
    'product-detail-rows': makeTreeElement('product-detail-rows'),
    'product-detail-close': makeElement('product-detail-close'),
    'artwork-preview': makeTreeElement('artwork-preview', { hidden: true, scrollIntoView() {} }),
    'artwork-preview-title': makeElement('artwork-preview-title'),
    'artwork-preview-note': makeElement('artwork-preview-note'),
    'artwork-preview-shell': makeElement('artwork-preview-shell', { className: 'preview-frame is-mobile' }),
    'artwork-preview-frame': makeElement('artwork-preview-frame', { src: '', contentWindow: { innerWidth: 390 } }),
    'artwork-preview-close': makeElement('artwork-preview-close'),
    'artwork-preview-width': makeElement('artwork-preview-width'),
    'artwork-device-desktop': makeElement('artwork-device-desktop'),
    'artwork-device-tablet': makeElement('artwork-device-tablet'),
    'artwork-device-mobile': makeElement('artwork-device-mobile'),
    'artwork-lang-fa': makeElement('artwork-lang-fa'),
    'artwork-lang-en': makeElement('artwork-lang-en'),
    'product-form': makeElement('product-form', { dataset: {} }),
    'product-editor': makeElement('product-editor', { querySelectorAll() { return []; } }),
    'toast': makeElement('toast', { hidden: true })
  };
  const window = {
    fetch: fetchImpl, setTimeout, clearTimeout, location: { replace() {} }, console, addEventListener() {},
    confirm(message) { confirmations.push(message); return true; }
  };
  const document = {
    readyState: 'complete',
    getElementById(id) { return elements[id] || null; },
    querySelector() { return null; },
    querySelectorAll(selector) { return selector === '[data-tab][aria-controls]' ? [tab] : []; },
    createElement(tag) { return makeTreeElement(tag); },
    addEventListener() {}
  };
  vm.runInNewContext(adminSource, {
    window, document, fetch: fetchImpl, Promise, Intl, Date, Number, String, Object, Array, Boolean, Error,
    URLSearchParams, setTimeout, clearTimeout, console, isFinite, isNaN, encodeURIComponent
  });
  return { rows, count, empty, search, elements, confirmations };
}

// One text line from a product row's name cell, picked by the class the panel gives it. The rows carry a studio line
// and a group line in the same cell, so "the last child" is no longer a stable way to address either of them.
function productCellLine(rows, index, className) {
  const wrap = rows.children[index].children[0].children[0].children[1];
  const found = wrap.children.filter((child) => child.className === className);
  return found.length ? found[0].textContent : '';
}

test('product search filters the cached list without another request', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url === '/api/auth/me') return { status: 200, ok: true, json: async () => ({ authenticated: true, csrfToken: 'csrf-token' }) };
    if (url === '/api/admin/products') return { status: 200, ok: true, json: async () => ({ products: productFixtures }) };
    // A store without migration 0019 is the honest default here: the table must render with no studio line at all
    // rather than with a claim about pages nobody has read. Migration 0022 is absent for the same reason.
    if (url === '/api/admin/studio/references') return { status: 200, ok: true, json: async () => ({ available: false }) };
    if (url === '/api/admin/groups/memberships') return { status: 200, ok: true, json: async () => ({ available: false }) };
    if (url === '/api/admin/products/p1' || url === '/api/admin/products/p2') {
      return { status: 200, ok: true, json: async () => ({ ok: true }) };
    }
    throw new Error(`Unexpected product fetch: ${url}`);
  };
  const productFixtures = [
    { id: 'p1', title: 'عینک آفتابی', slug: 'glasses', status: 'open', hidden: false, basePriceToman: 1200, entryFeeToman: 300, closesAt: null },
    { id: 'p2', title: 'ساعت مچی', slug: 'watch', status: 'draft', hidden: false, basePriceToman: 2400, entryFeeToman: 400, closesAt: null }
  ];

  const { rows, count, empty, search, elements, confirmations } = runProductSearchScript(fetchImpl);
  await settle();
  await settle();
  assert.equal(rows.children.length, 2, 'all cached products are rendered first');
  assert.equal(count.textContent, new Intl.NumberFormat('fa-IR').format(2) + ' اثر');
  assert.equal(empty.hidden, true);

  search.value = 'gla';
  search.handlers.input();
  assert.equal(rows.children.length, 1, 'search matches the slug');
  assert.equal(count.textContent, new Intl.NumberFormat('fa-IR').format(1) + ' اثر از ' + new Intl.NumberFormat('fa-IR').format(2) + ' اثر',
    'a narrowed count says what it was narrowed from');
  assert.equal(empty.hidden, true);

  search.value = 'ساعت';
  search.handlers.input();
  assert.equal(rows.children.length, 1, 'search matches the Persian title');

  search.value = 'missing';
  search.handlers.input();
  assert.equal(rows.children.length, 0);
  assert.equal(empty.hidden, false, 'the empty state appears when nothing matches');

  search.value = '';
  search.handlers.input();
  assert.equal(rows.children.length, 2);
  assert.deepEqual(calls, ['/api/auth/me', '/api/admin/products', '/api/admin/groups/memberships', '/api/admin/studio/references'],
    'filtering must not refetch the product list; the group and studio indexes ride along once with it');
  assert.equal(productCellLine(rows, 0, 'product-group-usage'), '',
    'a membership read that is not available leaves the row silent, not empty of groups');
  const detailHost = elements['product-detail-rows'];
  clickStudioAction(rows, studioActionButtons(rows).find((button) => button.dataset.productAction === 'detail'));
  const unreadPairs = {};
  for (let i = 0; i < detailHost.children.length; i += 2) unreadPairs[detailHost.children[i].textContent] = detailHost.children[i + 1].textContent;
  assert.equal(unreadPairs['قفسه‌بندی آثار'], 'خوانده نشد',
    'the detail panel says unread rather than none when the group index was not read');

  // With no index in hand the delete confirmation still has to be honest: it names the shelves as something it cannot
  // count instead of promising a delete that touches nothing.
  clickStudioAction(rows, studioActionButtons(rows).find((button) => button.dataset.productAction === 'delete'
    && button.dataset.productId === 'p1'));
  await settle();
  assert.equal(confirmations.length, 1, 'the delete is confirmed once');
  assert.match(confirmations[0], /اگر این اثر در مجموعه‌ای باشد/, 'and the sentence admits the index was never read');
});

function studioActionButtons(rows) {
  const found = [];
  const walk = (node) => {
    (node.children || []).forEach((child) => {
      if (child.dataset && child.dataset.productAction) found.push(child);
      walk(child);
    });
  };
  walk(rows);
  return found;
}

function clickStudioAction(rows, button) {
  rows.handlers.click({ target: { closest: () => button } });
}

test('the artwork studio lists, narrows, details and previews the stored product without inventing fields', async () => {
  const calls = [];
  const fixtures = [
    {
      id: 'p1', title: 'Glasses', slug: 'glasses', artworkKey: 'art-fold', status: 'open', hidden: false,
      displayOrder: 2, basePriceToman: 1200, entryFeeToman: 300, createdAt: 1690000000000, updatedAt: 1700000000000,
      translations: { fa: { title: 'عینک آفتابی' } }
    },
    {
      id: 'p2', title: 'Watch', slug: 'watch', artworkKey: 'art-unknown', status: 'draft', hidden: true,
      displayOrder: 1, basePriceToman: 2400, entryFeeToman: 0, createdAt: 1680000000000
    },
    {
      id: 'p3', title: 'Unfiled', slug: '', artworkKey: 'art-still', status: 'ended', hidden: false,
      displayOrder: 0, basePriceToman: 900, entryFeeToman: 100
    }
  ];
  const studioRefs = {
    available: true, pages: 3, scanned: 3, complete: true,
    works: {
      glasses: {
        listingPages: [
          {
            id: 's1', slug: 'winter', kind: 'page', status: 'published', rev: 4, publishedRevision: 2, updatedAt: 5,
            title: { fa: 'زمستان', en: 'Winter' },
            draftBlocks: [{ block: 'b-gallery', type: 'gallery' }], publishedBlocks: [{ block: 'b-gallery', type: 'gallery' }]
          },
          {
            id: 's2', slug: 'spring', kind: 'page', status: 'draft', rev: 1, publishedRevision: null, updatedAt: 4,
            title: { fa: 'بهار', en: 'Spring' },
            draftBlocks: [{ block: 'b-featured', type: 'featured' }], publishedBlocks: []
          }
        ],
        artworkPage: {
          id: 's3', slug: 'glasses', kind: 'artwork', status: 'draft', rev: 1, publishedRevision: null, updatedAt: 3,
          title: { fa: '', en: '' }, draftBlocks: [], publishedBlocks: []
        },
        publishedPages: 1
      }
    }
  };
  const groupMemberships = {
    available: true, rows: 6, groups: 5, complete: true,
    memberships: {
      // Four collections and one category: the count is the real total while the names stop at three, which is the
      // only shape that proves the list is summarised rather than truncated by accident.
      p1: [
        { id: 'grp-w', kind: 'collection', slug: 'winter', title: { fa: 'زمستان', en: 'Winter' }, status: 'published', position: 0 },
        { id: 'grp-b', kind: 'collection', slug: 'spring', title: { fa: 'بهار', en: 'Spring' }, status: 'draft', position: 1 },
        { id: 'grp-a', kind: 'collection', slug: 'autumn', title: { fa: 'پاییز', en: 'Autumn' }, status: 'published', position: 2 },
        { id: 'grp-s', kind: 'collection', slug: 'summer', title: { fa: 'تابستان', en: 'Summer' }, status: 'archived', position: 3 },
        { id: 'grp-c', kind: 'category', slug: 'portrait', title: { fa: 'پرتره', en: 'Portrait' }, status: 'published', position: 0 }
      ],
      // A work no studio page names, filed once each way: the shape that can reach the delete confirmation, because
      // the rename guard stops the referenced one before it asks.
      p2: [
        { id: 'grp-b', kind: 'collection', slug: 'spring', title: { fa: 'بهار', en: 'Spring' }, status: 'draft', position: 0 },
        { id: 'grp-c', kind: 'category', slug: 'portrait', title: { fa: 'پرتره', en: 'Portrait' }, status: 'published', position: 1 }
      ]
    }
  };
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url === '/api/auth/me') return { status: 200, ok: true, json: async () => ({ authenticated: true, csrfToken: 'csrf-token' }) };
    if (url === '/api/admin/products') return { status: 200, ok: true, json: async () => ({ products: fixtures }) };
    if (url === '/api/admin/studio/references') return { status: 200, ok: true, json: async () => studioRefs };
    if (url === '/api/admin/groups/memberships') return { status: 200, ok: true, json: async () => groupMemberships };
    if (['/api/admin/products/p1', '/api/admin/products/p2', '/api/admin/products/p3'].includes(url)) {
      return { status: 200, ok: true, json: async () => ({ ok: true }) };
    }
    throw new Error(`Unexpected product fetch: ${url}`);
  };

  const { rows, count, elements, confirmations } = runProductSearchScript(fetchImpl);
  await settle();
  await settle();
  await settle();
  const nameCell = (index) => rows.children[index].children[0].children[0];
  const plate = (index) => nameCell(index).children[0];
  const detailHost = elements['product-detail-rows'];
  const frame = elements['artwork-preview-frame'];

  assert.equal(rows.children.length, 3, 'every stored work is listed');
  assert.equal(count.textContent, new Intl.NumberFormat('fa-IR').format(3) + ' اثر');
  assert.equal(plate(0).className, 'art-plate art-plate--art-fold', 'the thumbnail is the stored artwork plate, not a fake photo');
  assert.equal(plate(0).attributes['aria-hidden'], 'true', 'the decorative plate is hidden from assistive tech');
  assert.equal(plate(1).className, 'art-plate art-plate--art-orbit', 'an unknown key falls back the way the renderer does');
  assert.equal(nameCell(0).children[1].children[0].textContent, 'Glasses', 'the reference title is the row name');
  assert.equal(nameCell(0).children[1].children[1].textContent, 'عینک آفتابی', 'the Persian title rides along when it differs');
  const lineByClass = (index, className) => {
    const wrap = nameCell(index).children[1];
    const found = wrap.children.filter((child) => child.className === className);
    return found.length ? found[0].textContent : '';
  };
  const studioLine = (index) => lineByClass(index, 'product-studio-usage');
  const groupLine = (index) => lineByClass(index, 'product-group-usage');
  assert.equal(studioLine(0), '۲ صفحه: winter، spring · زنده در ۱ · صفحهٔ اثر',
    'the row states the studio use straight from the index that arrived with the list');
  assert.equal(studioLine(1), 'بدون استفاده در استودیو', 'a work no page names is stated as clear, which is what makes a rename safe');
  assert.equal(studioLine(2), '', 'a work with no slug says nothing about the studio instead of guessing');
  assert.equal(groupLine(0), '۴ مجموعه: زمستان، بهار، پاییز و ۱ دیگر · دسته: پرتره',
    'the group line comes from the one membership index that arrived with the list: the true count, three names, the rest counted');
  assert.equal(groupLine(1), '۱ مجموعه: بهار · دسته: پرتره', 'a collection and a category are reported separately, never added together');
  assert.equal(groupLine(2), 'بدون مجموعه و دسته', 'a work with no membership row is stated as unfiled, not left silent');
  assert.equal(rows.children[0].children.length, 5, 'the row carries name, listing, auction, edit time and actions');
  assert.deepEqual(studioActionButtons(rows).filter((button) => button.dataset.productId === 'p1')
    .map((button) => button.dataset.productAction), ['edit', 'preview', 'detail', 'images', 'delete'],
  'the artwork row gains one entry point to the image library and nothing else');

  elements['product-auction-filter'].value = 'draft';
  elements['product-auction-filter'].handlers.change();
  assert.equal(rows.children.length, 1, 'the auction filter narrows the cached list');
  assert.match(count.textContent, /از/, 'and the count says what it was narrowed from');

  elements['product-auction-filter'].value = '';
  elements['product-auction-filter'].handlers.change();
  elements['product-visibility-filter'].value = 'hidden';
  elements['product-visibility-filter'].handlers.change();
  assert.equal(rows.children.length, 1);
  assert.equal(rows.children[0].children[1].children[0].textContent, 'پنهان', 'the listing column states the public truth');

  elements['product-visibility-filter'].value = '';
  elements['product-visibility-filter'].handlers.change();
  elements['product-sort'].value = 'name';
  elements['product-sort'].handlers.change();
  assert.deepEqual([0, 1, 2].map((index) => nameCell(index).children[1].children[0].textContent),
    ['Glasses', 'Unfiled', 'Watch'], 'the name sort is stable over the same cache');
  assert.deepEqual(calls, ['/api/auth/me', '/api/admin/products', '/api/admin/groups/memberships', '/api/admin/studio/references'],
    'filtering, sorting and opening a detail never refetch the list or either index');
  const beforeDeletes = calls.length;
  clickStudioAction(rows, studioActionButtons(rows).find((button) => button.dataset.productAction === 'delete'
    && button.dataset.productId === 'p2'));
  assert.equal(confirmations.length, 1, 'the delete asks once');
  assert.match(confirmations[0], /این اثر در ۱ مجموعه و ۱ دسته‌بندی ثبت است؛/,
    'and says which shelves the work leaves, counted from the index that arrived with the list');
  assert.match(confirmations[0], /گروه‌ها می‌مانند/, 'while stating the groups themselves survive');
  await settle();
  await settle();

  clickStudioAction(rows, studioActionButtons(rows).find((button) => button.dataset.productAction === 'delete'
    && button.dataset.productId === 'p3'));
  assert.equal(confirmations.length, 2, 'an unfiled work reaches the confirmation the same way');
  assert.match(confirmations[1], /هیچ مجموعه یا دسته‌بندی‌ای/, 'and is told it files nothing instead of left to wonder');
  for (let i = 0; i < 4; i += 1) await settle();
  assert.deepEqual(calls.slice(beforeDeletes), [
    '/api/admin/products/p2', '/api/admin/products', '/api/admin/groups/memberships', '/api/admin/studio/references',
    '/api/admin/products/p3', '/api/admin/products', '/api/admin/groups/memberships', '/api/admin/studio/references'
  ], 'a delete is the only thing on this surface that costs reads, and it drops both indexes before re-reading them');

  clickStudioAction(rows, studioActionButtons(rows).find((button) => button.dataset.productAction === 'detail'
    && button.dataset.productId === 'p1'));
  assert.equal(elements['product-detail'].hidden, false, 'the detail surface opens in place');
  const pairs = {};
  for (let i = 0; i < detailHost.children.length; i += 2) pairs[detailHost.children[i].textContent] = detailHost.children[i + 1].textContent;
  assert.equal(pairs['قیمت پایه'], new Intl.NumberFormat('fa-IR').format(1200) + ' تومان', 'money comes from the stored product record');
  assert.equal(pairs['طرح نمایش'], 'تاخوردگی', 'the plate key is shown as the plate it renders');
  assert.equal(pairs['شناسهٔ پیوند'], 'glasses');
  assert.notEqual(pairs['آخرین ویرایش'], '—', 'an edited work reports its edit time');
  assert.equal(pairs['صفحه‌های استودیو'], '۲ صفحه: winter، spring · زنده در ۱ · صفحهٔ اثر',
    'the detail panel repeats the same index the row shows');
  assert.equal(pairs['صفحهٔ اثر در استودیو'], 'glasses — پیش‌نویس', 'and names the work\'s own studio page with its state');
  assert.equal(pairs['قفسه‌بندی آثار'], '۴ مجموعه: زمستان، بهار، پاییز و ۱ دیگر · دسته: پرتره',
    'and the shelves the group index reports, with the label kept free of the field words below');
  assert.equal(Object.keys(pairs).some((label) => /هنرمند|دسته|تصویر|عکس|زبان/.test(label)), false,
    'the studio states no field the product model does not store');
  elements['product-detail-close'].handlers.click();
  assert.equal(elements['product-detail'].hidden, true, 'the detail surface closes');

  clickStudioAction(rows, studioActionButtons(rows).find((button) => button.dataset.productAction === 'preview'
    && button.dataset.productId === 'p1'));
  assert.equal(frame.src, '/studio/preview/artwork/glasses/?lang=fa', 'the preview is the shared artwork document, in the language the panel defaults to');
  assert.equal(elements['artwork-preview'].hidden, false);
  assert.equal(frame.attributes.style, undefined, 'the frame width comes from the sheet, not from script');
  assert.match(elements['artwork-preview-width'].textContent, /390/, 'the caption reports the width actually drawn');
  assert.match(elements['artwork-preview-width'].textContent, /فارسی/, 'and names the language that frame is drawing');

  elements['artwork-lang-en'].handlers.click();
  assert.equal(frame.src, '/studio/preview/artwork/glasses/?lang=en', 'the language switch reloads the same document route on the other side');
  assert.equal(elements['artwork-lang-en'].attributes['aria-pressed'], 'true');
  assert.equal(elements['artwork-lang-fa'].attributes['aria-pressed'], 'false');
  assert.match(elements['artwork-preview-width'].textContent, /انگلیسی/, 'and the caption follows the switch');
  const afterSwitch = calls.length;
  elements['artwork-lang-en'].handlers.click();
  assert.equal(frame.src, '/studio/preview/artwork/glasses/?lang=en', 'pressing the language already shown reloads nothing');
  assert.equal(calls.length, afterSwitch, 'and costs no request');

  elements['artwork-device-tablet'].handlers.click();
  assert.equal(elements['artwork-preview-shell'].className, 'preview-frame is-tablet');
  assert.equal(elements['artwork-device-tablet'].attributes['aria-pressed'], 'true');
  assert.equal(elements['artwork-device-mobile'].attributes['aria-pressed'], 'false');
  assert.equal(frame.src, '/studio/preview/artwork/glasses/?lang=en', 'resizing keeps the language the owner chose and reloads nothing');

  elements['artwork-preview-close'].handlers.click();
  assert.equal(elements['artwork-preview-width'].textContent, '', 'closing the preview clears the caption it wrote');
  clickStudioAction(rows, studioActionButtons(rows).find((button) => button.dataset.productAction === 'preview'
    && button.dataset.productId === 'p1'));
  assert.equal(frame.src, '/studio/preview/artwork/glasses/?lang=en', 'reopening a work keeps the language rather than silently switching back');

  clickStudioAction(rows, studioActionButtons(rows).find((button) => button.dataset.productAction === 'preview'
    && button.dataset.productId === 'p3'));
  assert.equal(frame.src, '/studio/preview/artwork/glasses/?lang=en', 'a work with no slug loads nothing into the frame');
  assert.match(elements['toast'].textContent, /شناسهٔ پیوند/, 'and the panel says why in Persian');
  assert.equal(calls.length, beforeDeletes + 8,
    'the list and its two indexes cost one read each, the deletes cost theirs, and no filter, detail, language or device change costs another');
});

function runAdminAppearanceScript(fetchImpl) {
  const tab = makeElement('nav-settings', {
    attributes: { 'data-tab': 'settings', 'aria-controls': 'panel-settings', 'aria-selected': 'true' }
  });
  tab.tabIndex = 0;
  const language = makeElement('public-default-language');
  const faFont = makeElement('public-font-fa');
  const enFont = makeElement('public-font-en');
  const status = makeElement('appearance-status');
  const saveAppearance = makeElement('save-appearance');
  const saveSettings = makeElement('save-settings');
  const toast = makeElement('toast');
  const panel = makeElement('panel-settings', {
    querySelectorAll() { return []; }
  });
  const elements = {
    'panel-settings': panel,
    'public-default-language': language,
    'public-font-fa': faFont,
    'public-font-en': enFont,
    'appearance-status': status,
    'save-appearance': saveAppearance,
    'save-settings': saveSettings,
    toast
  };
  const window = { fetch: fetchImpl, setTimeout, clearTimeout, location: { replace() {} }, console, addEventListener() {} };
  const document = {
    readyState: 'complete',
    getElementById(id) { return elements[id] || null; },
    querySelector() { return null; },
    querySelectorAll(selector) { return selector === '[data-tab][aria-controls]' ? [tab] : []; },
    createElement(tag) { return makeElement(tag); },
    addEventListener() {}
  };
  vm.runInNewContext(adminSource, {
    window, document, fetch: fetchImpl, Promise, Intl, Date, Number, String, Object, Array, Boolean, Error,
    URLSearchParams, setTimeout, clearTimeout, console, isFinite, isNaN, encodeURIComponent
  });
  return { language, faFont, enFont, status, saveAppearance };
}

test('admin appearance controls load saved values, save with CSRF, and persist across a fresh admin load', async () => {
  let stored = { defaultLanguage: 'fa', persianFont: 'vazirmatn', englishFont: 'inter' };
  const writes = [];
  const fetchImpl = async (url, options = {}) => {
    if (url === '/api/auth/me') return { status: 200, ok: true, json: async () => ({ authenticated: true, csrfToken: 'csrf-token' }) };
    if (url === '/api/admin/settings') {
      return {
        status: 200,
        ok: true,
        json: async () => ({ settings: { phone: '+98-21-00000000', phoneMobile: '0912-000-0000', addressEn: 'Address', addressFa: 'نشانی', defaultGateway: 'zibal', visitorsChooseGateway: false } })
      };
    }
    if (url === '/api/admin/gateways') {
      return { status: 200, ok: true, json: async () => ({ gateways: [] }) };
    }
    if (url === '/api/admin/settings/appearance') {
      if (options.method === 'PUT') {
        writes.push({ body: JSON.parse(options.body), csrf: options.headers['X-CSRF-Token'] });
        stored = JSON.parse(options.body);
      }
      return { status: 200, ok: true, json: async () => ({ appearance: stored }) };
    }
    throw new Error(`Unexpected admin appearance fetch: ${url}`);
  };

  const first = runAdminAppearanceScript(fetchImpl);
  await settle();
  await settle();
  assert.equal(first.language.value, 'fa');
  assert.equal(first.faFont.value, 'vazirmatn');
  assert.equal(first.enFont.value, 'inter');
  assert.equal(first.language.disabled, false);
  assert.equal(first.saveAppearance.disabled, false);

  first.language.value = 'en';
  first.faFont.value = 'estedad';
  first.enFont.value = 'manrope';
  first.saveAppearance.handlers.click();
  await settle();
  await settle();
  assert.deepEqual(writes, [{
    body: { defaultLanguage: 'en', persianFont: 'estedad', englishFont: 'manrope' },
    csrf: 'csrf-token'
  }]);
  assert.equal(first.status.textContent.includes('ذخیره شد'), true);
  assert.equal(first.saveAppearance.disabled, false, 'controls re-enable after a successful save');

  const reloaded = runAdminAppearanceScript(fetchImpl);
  await settle();
  await settle();
  assert.equal(reloaded.language.value, 'en', 'saved default language survives a fresh admin load');
  assert.equal(reloaded.faFont.value, 'estedad', 'saved Persian font survives a fresh admin load');
  assert.equal(reloaded.enFont.value, 'manrope', 'saved English font survives a fresh admin load');
  assert.match(reloaded.status.textContent, /بارگذاری شد/);
});

// The read-only email outbox card (audit item 11). The panel is the surface a customer could theoretically be
// disclosed through, so this drives the real shipped script against hostile payloads: nothing that is not a
// allowlisted status name, template name or non-negative integer may reach the document, and no control other than
// the refresh exists.
function makeOutboxRows() {
  const element = makeTreeElement('outbox-rows');
  Object.defineProperty(element, 'firstChild', { get() { return element.children[0] || null; } });
  element.removeChild = (child) => {
    const index = element.children.indexOf(child);
    if (index >= 0) element.children.splice(index, 1);
    return child;
  };
  return element;
}

function runOutboxScript(payloads) {
  const tab = makeElement('nav-status', {
    attributes: { 'data-tab': 'status', 'aria-controls': 'panel-status', 'aria-selected': 'true' }
  });
  tab.tabIndex = 0;
  const rows = makeOutboxRows();
  const status = makeElement('outbox-status');
  const wrap = makeElement('outbox-table-wrap', { hidden: true });
  const empty = makeElement('outbox-empty', { hidden: true });
  const emptyTitle = makeElement('outbox-empty-title');
  const emptyNote = makeElement('outbox-empty-note');
  const drain = makeElement('outbox-drain');
  const refresh = makeElement('refresh-email-outbox');
  const elements = {
    'panel-status': makeElement('panel-status', { querySelectorAll() { return []; } }),
    'outbox-rows': rows, 'outbox-status': status, 'outbox-table-wrap': wrap, 'outbox-empty': empty,
    'outbox-empty-title': emptyTitle, 'outbox-empty-note': emptyNote, 'outbox-drain': drain,
    'refresh-email-outbox': refresh
  };
  const requests = [];
  const fetchImpl = async (url, options = {}) => {
    requests.push({ url, method: options.method || 'GET', body: options.body });
    if (url === '/api/auth/me') return { status: 200, ok: true, json: async () => ({ authenticated: true, csrfToken: 'csrf-token' }) };
    if (url === '/api/admin/site-mode') {
      return { status: 200, ok: true, json: async () => ({ mode: 'coming_soon', stored: true, unrecognized: false, updatedAt: 1700000000000 }) };
    }
    if (url === '/api/admin/email-outbox') {
      const next = payloads.shift();
      if (next instanceof Error) return { status: 500, ok: false, json: async () => ({ error: next.message }) };
      return { status: 200, ok: true, json: async () => next };
    }
    throw new Error(`Unexpected outbox fetch: ${url}`);
  };
  const window = { fetch: fetchImpl, setTimeout, clearTimeout, location: { replace() {} }, console, addEventListener() {} };
  const document = {
    readyState: 'complete',
    getElementById(id) { return elements[id] || null; },
    querySelector() { return null; },
    querySelectorAll(selector) { return selector === '[data-tab][aria-controls]' ? [tab] : []; },
    createElement(tag) { return makeTreeElement(tag); },
    addEventListener() {}
  };
  vm.runInNewContext(adminSource, {
    window, document, fetch: fetchImpl, Promise, Intl, Date, Number, String, Object, Array, Boolean, Error,
    URLSearchParams, setTimeout, clearTimeout, console, isFinite, isNaN, encodeURIComponent
  });
  return { tab, rows, status, wrap, empty, emptyTitle, emptyNote, drain, refresh, requests };
}

const OUTBOX_POLICY = {
  leaseMs: 300000, backoffMs: 60000, backoffCapMs: 14400000,
  maxAgeMs: 86400000, maxAttempts: 8, batch: 25
};
const outboxCounts = (statuses, cells, extra = {}) => Object.assign({
  available: true, reason: null, generatedAt: 1700000000000,
  total: statuses.reduce((sum, row) => sum + row.count, 0),
  statuses, templates: [
    { template: 'verify_email', count: 0 }, { template: 'password_reset', count: 0 }, { template: 'password_changed', count: 0 },
    { template: 'auction_joined', count: 0 }, { template: 'auction_outbid', count: 0 }, { template: 'auction_proposed', count: 0 },
    { template: 'auction_confirmed', count: 0 }, { template: 'auction_refund_due', count: 0 }
  ], cells
}, extra);

test('the outbox card draws only allowlisted names and numbers, and never sends anything', async () => {
  const payloads = [
    {
      outbox: outboxCounts([
        { status: 'pending', count: 3 }, { status: 'processing', count: 1 }, { status: 'accepted', count: 3 },
        { status: 'failed', count: 0 }, { status: 'expired', count: 1 }
      ], [
        { status: 'pending', template: 'verify_email', count: 2 },
        { status: 'pending', template: 'auction_joined', count: 1 },
        { status: 'processing', template: 'password_reset', count: 1 },
        { status: 'accepted', template: 'verify_email', count: 2 },
        { status: 'accepted', template: 'password_changed', count: 1 },
        { status: 'expired', template: 'password_reset', count: 1 },
        // Hostile rows: a status or template outside the fixed domains is dropped, never printed.
        { status: '<img src=x onerror=alert(1)>', template: 'verify_email', count: 9 },
        { status: 'pending', template: 'secret_export', count: 9 },
        { status: 'pending', template: 'auction_invoice_paid', count: 9 }
      ]),
      drain: { at: 1700000000000, skipped: false, reason: null, delivered: 3, retried: 1, deferred: 2, failed: 0, lost: 0 },
      policy: OUTBOX_POLICY
    },
    // A second, forced read must clear and rebuild the rows rather than append to them.
    {
      outbox: outboxCounts([{ status: 'accepted', count: 1 }, { status: 'pending', count: 0 }, { status: 'processing', count: 0 }, { status: 'failed', count: 0 }, { status: 'expired', count: 0 }],
        [{ status: 'accepted', template: 'verify_email', count: 1 }]),
      drain: { at: 1700000100000, skipped: true, reason: 'email-disabled', delivered: 0, retried: 0, deferred: 0, failed: 0, lost: 0 },
      policy: OUTBOX_POLICY
    }
  ];
  const panel = runOutboxScript(payloads);
  await settle();
  await settle();

  assert.deepEqual(panel.requests.map((request) => request.url),
    ['/api/auth/me', '/api/admin/site-mode', '/api/admin/email-outbox'], 'opening the status tab reads the queue once');
  assert.deepEqual([...new Set(panel.requests.map((request) => request.method))], ['GET'],
    'the card only ever reads; it has nothing to send');
  assert.deepEqual(panel.requests.map((request) => request.body), [undefined, undefined, undefined]);

  assert.equal(panel.wrap.hidden, false, 'counts appear in the table');
  assert.equal(panel.empty.hidden, true);
  assert.equal(panel.rows.children.length, 5, 'every status bucket gets a row, including the empty one');
  const first = panel.rows.children[0];
  assert.equal(first.children[0].textContent, 'در انتظار تلاش');
  assert.deepEqual(first.children.slice(1).map((cell) => cell.textContent), ['2', '0', '0', '1', '3'],
    'the account columns come first, then the auction column, then the status total');
  assert.deepEqual(first.children.slice(1).map((cell) => cell.dir), ['ltr', 'ltr', 'ltr', 'ltr', 'ltr'],
    'digits stay left-to-right inside the RTL panel');
  assert.equal(panel.rows.children[3].className, 'is-idle', 'a zero row is dimmed but still reported');
  assert.deepEqual(panel.rows.children[2].children.slice(1).map((cell) => cell.textContent), ['2', '0', '1', '0', '3']);
  assert.match(panel.status.textContent, /مجموع 8 پیام/);
  assert.match(panel.status.textContent, /— 4 پیام هنوز در انتظار/);
  assert.equal(panel.status.textContent.includes('onerror'), false, 'an unknown status name is dropped, not printed');
  assert.equal(panel.status.textContent.includes('secret_export'), false, 'an unknown template name is dropped, not printed');
  assert.match(panel.drain.textContent, /تحویل 3/);
  assert.match(panel.drain.textContent, /به‌تعویق 2/);
  assert.match(panel.drain.textContent, /سیاست تلاش: حداکثر 8 بار، با فاصلهٔ رشدی تا 4 ساعت/,
    'the retry budget is read from the server policy so the panel cannot drift from the code');
  assert.equal(panel.refresh.disabled, false, 'the refresh button is released once the read lands');
  assert.equal(panel.refresh.getAttribute('aria-busy'), null);

  panel.refresh.handlers.click();
  await settle();
  await settle();
  assert.equal(panel.requests.filter((request) => request.url === '/api/admin/email-outbox').length, 2,
    'the refresh forces exactly one new read');
  assert.equal(panel.rows.children.length, 5, 'one row per reported status bucket, as many as the payload carries');
  const rebuilt = panel.rows.children[0];
  assert.equal(rebuilt.children[0].textContent, 'تحویل‌شده',
    'the second render replaces the rows: the old first row was the pending bucket');
  assert.deepEqual(rebuilt.children.slice(1).map((cell) => cell.textContent), ['1', '0', '0', '0', '1']);
  assert.match(panel.status.textContent, /^مجموع 1 پیام/);
  assert.match(panel.drain.textContent, /ارسال رایانامه در این محیط خاموش است/, 'a skipped cron run is named, not hidden');
  assert.match(panel.drain.textContent, /سیاست تلاش/);

  // The cached read is reused when the tab is simply reopened, so a second visit costs no request.
  panel.tab.handlers.click();
  await settle();
  assert.equal(panel.requests.filter((request) => request.url === '/api/admin/email-outbox').length, 2);
});

test('a failed outbox read reports the failure, empties the table, and retries on the next visit', async () => {
  const payloads = [
    new Error('صندوق در دسترس نیست'),
    { outbox: { available: false, reason: 'Customer email outbox is unavailable; migrations 0008_customer_email_auth.sql, 0009_customer_email_hardening.sql and 0014_auction_notifications.sql have not been applied', generatedAt: 1700000000000, total: 0, statuses: [], templates: [], cells: [] }, drain: null, policy: OUTBOX_POLICY },
    { outbox: outboxCounts([], []), drain: null, policy: OUTBOX_POLICY }
  ];
  const panel = runOutboxScript(payloads);
  await settle();
  await settle();
  assert.equal(panel.status.textContent, 'صندوق در دسترس نیست', 'the server error is surfaced to the operator');
  assert.equal(panel.rows.children.length, 0);
  assert.equal(panel.wrap.hidden, true);
  assert.equal(panel.refresh.disabled, false, 'a failed read must not leave the button stuck');

  panel.refresh.handlers.click();
  await settle();
  await settle();
  assert.equal(panel.empty.hidden, false);
  assert.equal(panel.emptyTitle.textContent, 'صندوق رایانامه در این پایگاه داده وجود ندارد');
  assert.match(panel.status.textContent, /0008_customer_email_auth\.sql/);
  assert.equal(panel.drain.textContent.includes('هنوز اجرای زمان‌بندی‌شده‌ای'), true, 'no record says so plainly');

  panel.refresh.handlers.click();
  await settle();
  await settle();
  assert.equal(panel.emptyTitle.textContent, 'هیچ پیامی در صندوق نیست');
  assert.equal(panel.status.textContent, 'صندوق رایانامه خالی است.');
  assert.equal(panel.wrap.hidden, true);
  assert.equal(panel.rows.children.length, 0);
  assert.equal(panel.requests.filter((request) => request.url === '/api/admin/email-outbox').length, 3);
});

// The admin panel has no CSS nesting by design, so a rule block opened inside another one means every later rule is
// silently scoped and stops applying. That is exactly what happened once: an unterminated @media swallowed the whole
// auction section, and the panel overflowed narrow viewports while the CSS looked correct in the file.
test('admin.css opens and closes every block so later rules stay top-level', async () => {
  const css = await readFile(new URL('../worker/_public/admin/admin.css', import.meta.url), 'utf8');
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const lines = withoutComments.split(/\r?\n/);
  let depth = 0;
  const nested = [];
  lines.forEach((line, index) => {
    const before = depth;
    let quote = '';
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quote) { if (ch === quote) quote = ''; continue; }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') depth = Math.max(0, depth - 1);
    }
    if (before > 1 || depth > 1) nested.push(index + 1);
  });
  assert.deepEqual(nested, [], 'admin.css must never keep a rule open across lines (offending lines: ' + nested.slice(0, 6).join(', ') + ')');
  assert.equal(depth, 0, 'every block in admin.css must be closed by the end of the file');

  // The rules the 390px layout depends on, proven to exist as their own top-level declarations.
  for (const rule of [
    '#panel-auction .auction-layout{grid-template-columns:repeat(2,minmax(0,1fr))}',
    '@media(max-width:1000px){#panel-auction .auction-layout{grid-template-columns:minmax(0,1fr)}',
    '#panel-auction .form-actions{flex-wrap:wrap',
    '#panel-terms .settings-grid>*{min-width:0}'
  ]) {
    assert.equal(withoutComments.includes(rule), true, 'admin.css must apply ' + rule + ' as a rule of its own');
  }
});

// A screen-reader-only column label lives inside a <th> of a table that scrolls sideways. That helper box is
// position:absolute, and a scroll container clips an absolutely positioned descendant only when the container is the
// descendant's containing block. Nothing above the table was positioned, so each box escaped its own horizontal
// scrollbar and widened the document instead: measured in real Chrome at 768px, the products table added 70px and the
// entries table 205px of horizontal document overflow while no element looked misplaced on screen. Declaring the
// wrapper positioned is what keeps that overflow inside the scroller.
test('admin.css makes each scrollable table wrapper the containing block for absolute helper boxes', async () => {
  const css = await readFile(new URL('../worker/_public/admin/admin.css', import.meta.url), 'utf8');
  const html = await readFile(new URL('../worker/_public/admin/index.html', import.meta.url), 'utf8');
  const block = css.split('}').find((chunk) => chunk.includes('.table-wrap{'));
  assert.equal(block !== undefined, true, 'admin.css must keep the shared .table-wrap rule');
  const declarations = block.slice(block.indexOf('{') + 1);
  assert.equal(declarations.includes('overflow-x:auto'), true, 'the table wrapper must stay the element that scrolls sideways');
  assert.equal(declarations.includes('position:relative'), true, 'the table wrapper must be a containing block so an absolute helper box cannot escape its scrollbar');

  // Without this half the assertion above would be vacuous: no table header may carry a helper box the wrapper has to
  // contain, in which case the rule would be pinning a layout property nothing uses.
  const helpersInHeaders = (html.match(/class="visually-hidden">[^<]*<\/span><\/th>/g) || []).length;
  assert.equal(helpersInHeaders >= 5, true, 'the shipped tables must still hold their screen-reader column labels (found ' + helpersInHeaders + ')');
});

test('the product form states the ceilings and the fallback order the API actually enforces', async () => {
  const html = await readFile(new URL('../worker/_public/admin/index.html', import.meta.url), 'utf8');
  const css = await readFile(new URL('../worker/_public/admin/admin.css', import.meta.url), 'utf8');
  const { validateProduct } = await import('../worker/src/validation.js');
  const base = { title: 'Glass', slug: 'glass', basePriceToman: 0, entryFeeToman: 0 };

  // The true limit is read out of the validator by search, not copied from a comment: a form that quietly caps the
  // owner below what the API takes is invisible to every other test in this repository.
  const largestAccepted = (accepts) => {
    if (accepts(20000)) return 20000;
    let low = 0;
    let high = 20000;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (accepts(middle)) low = middle; else high = middle;
    }
    return low;
  };
  const textLengthLimit = (fill) => largestAccepted((length) => {
    try {
      validateProduct(Object.assign({}, base, fill('آ'.repeat(length))));
      return true;
    } catch (_) {
      return false;
    }
  });
  const ceilings = {};
  for (const match of html.matchAll(/<(?:input|textarea)\b[^>]*>/g)) {
    const id = /\bid="([a-z-]+)"/.exec(match[0]);
    const max = /maxlength="(\d+)"/.exec(match[0]);
    if (id) ceilings[id[1]] = max ? Number(max[1]) : null;
  }
  const markupCeiling = (wanted) => {
    assert.ok(wanted in ceilings, 'the product form must ship #' + wanted);
    return ceilings[wanted];
  };

  const fields = [
    ['p-title', (value) => ({ title: value })],
    ['p-description', (value) => ({ description: value })],
    ['p-title-fa', (value) => ({ translations: { fa: { title: value } } })],
    ['p-title-en', (value) => ({ translations: { en: { title: value } } })],
    ['p-description-fa', (value) => ({ translations: { fa: { description: value } } })],
    ['p-description-en', (value) => ({ translations: { en: { description: value } } })]
  ];
  for (const [id, fill] of fields) {
    assert.equal(markupCeiling(id), textLengthLimit(fill),
      '#' + id + ' must cap at exactly the length the validator accepts — no softer, no harsher');
  }

  const specLabelLimit = largestAccepted((length) => {
    try {
      validateProduct(Object.assign({}, base, { specs: [{ label: 'ب'.repeat(length), value: 'م' }] }));
      return true;
    } catch (_) {
      return false;
    }
  });
  const specValueLimit = largestAccepted((length) => {
    try {
      validateProduct(Object.assign({}, base, { specs: [{ label: 'ل', value: 'ب'.repeat(length) }] }));
      return true;
    } catch (_) {
      return false;
    }
  });
  const specCountLimit = largestAccepted((count) => {
    try {
      validateProduct(Object.assign({}, base, {
        specs: Array.from({ length: count }, (_, index) => ({ label: 'ل' + index, value: 'م' }))
      }));
      return true;
    } catch (_) {
      return false;
    }
  });
  assert.deepEqual([specLabelLimit, specValueLimit, specCountLimit], [80, 240, 30],
    'the specification rules are read from the validator, not assumed');

  // The textareas take a whole list, so no maxlength can carry these three; the panel states them in its own Persian
  // sentence and refuses with the same numbers.
  const parse = /function productSpecsFromTextarea\([\s\S]*?\n  \}/.exec(adminSource);
  assert.ok(parse, 'admin.js must define productSpecsFromTextarea');
  assert.match(parse[0], /lines\.length > 30/, 'the panel refuses a 31st specification');
  assert.match(parse[0], /label\.length > 80/, 'with the same label ceiling');
  assert.match(parse[0], /valuePart\.length > 240/, 'and the same value ceiling');
  const notes = [...html.matchAll(/<p class="(?:field-note|translation-hint)">([\s\S]*?)<\/p>/g)].map((match) => match[1]).join(' ');
  for (const claimed of ['۱۲۰', '۵۰۰۰', '۸۰', '۲۴۰', '۳۰']) {
    assert.ok(notes.includes(claimed), 'the form must state ' + claimed + ' before the owner types it');
  }
  const hint = /<p class="translation-hint">([\s\S]*?)<\/p>/.exec(html);
  assert.match(hint[1], /اول متن همان زبان[\s\S]{0,80}متن زبان دیگر[\s\S]{0,80}متن مرجع/,
    'the hint states the order the page really resolves a field in');
  assert.equal(hint[1].includes('همان محتوای اصلی نمایش داده می‌شود'), false,
    'and no longer claims that a missing translation jumps straight to the reference');
  assert.ok(css.includes('#panel-products .field-note{') || css.includes('.field-note{'), 'the notes are styled');
});

// Audit item 11: the export button had to keep downloading while the panel started reporting the row cap.
async function runEntriesExportScript(responseFields) {
  const button = makeElement('export-csv');
  const product = makeElement('entry-product');
  const payment = makeElement('entry-payment');
  const status = makeElement('entry-status');
  const toast = makeElement('toast');
  const tab = makeElement('nav-settings', { attributes: { 'data-tab': 'settings', 'aria-controls': 'panel-settings', 'aria-selected': 'true' } });
  tab.tabIndex = 0;
  const elements = {
    'export-csv': button, 'entry-product': product, 'entry-payment': payment, 'entry-status': status, toast,
    'nav-settings': tab, 'panel-settings': makeElement('panel-settings', { querySelectorAll: () => [] })
  };
  const downloads = [];
  const requests = [];
  const createdLink = () => makeElement('a', { click() { downloads.push({ href: this.href, filename: this.download }); }, remove() {} });
  const fetchImpl = async (url, options) => {
    requests.push({ url, method: (options && options.method) || 'GET' });
    if (url === '/api/auth/me') return { status: 200, ok: true, json: async () => ({ authenticated: true, csrfToken: 'csrf-token' }) };
    if (url === '/api/admin/settings') return { status: 200, ok: true, json: async () => ({ settings: { phone: '', phoneMobile: '', addressEn: '', addressFa: '', defaultGateway: 'zibal', visitorsChooseGateway: false } }) };
    if (url === '/api/admin/gateways') return { status: 200, ok: true, json: async () => ({ gateways: [] }) };
    if (url.startsWith('/api/admin/entries.csv')) {
      return Object.assign({ status: 200, ok: true, blob: async () => ({ __csv: true }) }, responseFields);
    }
    throw new Error(`Unexpected entries-export fetch: ${url}`);
  };
  const window = { fetch: fetchImpl, setTimeout, clearTimeout, location: { replace() {} }, console, addEventListener() {} };
  const document = {
    readyState: 'complete',
    getElementById: (id) => elements[id] || null,
    querySelector: () => null,
    querySelectorAll: (selector) => (selector === '[data-tab][aria-controls]' ? [tab] : []),
    createElement: createdLink,
    addEventListener() {},
    body: { appendChild() {} }
  };
  const URL = { createObjectURL: () => 'blob:zarbang-export', revokeObjectURL() {} };
  vm.runInNewContext(adminSource, {
    window, document, fetch: fetchImpl, Promise, Intl, Date, Number, String, Object, Array, Boolean, Error,
    URLSearchParams, URL, setTimeout, clearTimeout, console, isFinite, isNaN, encodeURIComponent
  });
  // Boot writes the toast itself while it loads the read-only settings, so the click is only issued once those
  // rounds have drained and that line is cleared. In a browser the Owner cannot click before the panel is up.
  for (let i = 0; i < 8; i += 1) await settle();
  toast.textContent = '';
  return { button, product, payment, status, toast, downloads, requests };
}

test('the entries export downloads as before and warns in Persian when the server says rows were dropped', async () => {
  const complete = await runEntriesExportScript({ headers: new Headers({ 'X-Export-Limit': '5000', 'X-Export-Truncated': 'false' }) });
  complete.button.handlers.click();
  await settle(); await settle(); await settle();
  assert.equal(complete.downloads.length, 1, 'an untruncated export still downloads the file');
  assert.equal(complete.downloads[0].filename, 'zarbang-entries.csv');
  assert.equal(complete.toast.textContent, 'خروجی CSV دریافت شد.');
  assert.equal(complete.toast.classList.error, undefined);
  assert.equal(complete.button.disabled, false, 'the button is released after the download');

  const truncated = await runEntriesExportScript({ headers: new Headers({ 'X-Export-Limit': '5000', 'X-Export-Truncated': 'true' }) });
  truncated.payment.value = 'paid';
  truncated.button.handlers.click();
  await settle(); await settle(); await settle();
  assert.equal(truncated.downloads.length, 1, 'a truncated export is still handed to the Owner, not withheld');
  assert.ok(truncated.toast.textContent.includes('۵۰۰۰ ردیف'), `the warning names the cap: ${truncated.toast.textContent}`);
  assert.ok(truncated.toast.textContent.includes('جدیدتر'), `the warning says which rows survived: ${truncated.toast.textContent}`);
  assert.ok(truncated.requests.some((entry) => entry.url.includes('payment=paid')), 'the active filters still reach the export');

  const silent = await runEntriesExportScript({ headers: new Headers({}) });
  silent.button.handlers.click();
  await settle(); await settle(); await settle();
  assert.equal(silent.downloads.length, 1);
  assert.equal(silent.toast.textContent, 'خروجی CSV دریافت شد.', 'a server that reports nothing is treated as a complete export');
});
