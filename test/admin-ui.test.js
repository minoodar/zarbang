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
      if (selector === 'input') return [phone, addressEn, addressFa, allowChoice];
      if (selector === 'select, button') return [defaultGateway, saveButton];
      return [];
    }
  });
  const elements = {
    'panel-settings': panel,
    'site-phone': phone,
    'site-address-en': addressEn,
    'site-address-fa': addressFa,
    'allow-choice': allowChoice,
    'default-gateway': defaultGateway,
    'save-settings': saveButton,
    toast
  };
  const window = { fetch: fetchImpl, setTimeout, clearTimeout, location: { replace() {} }, console };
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
  return { tab, phone, saveButton, toast };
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
        json: async () => ({ settings: { phone: '+98-21-00000000', addressEn: 'Address', addressFa: 'نشانی', defaultGateway: 'zibal', visitorsChooseGateway: false } })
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

  const { tab, phone, saveButton } = runAdminScript(fetchImpl);
  await settle();
  await settle();
  assert.equal(saveButton.disabled, false, 'the first visit must enable the save button');
  assert.equal(phone.readOnly, false);

  tab.handlers.click();
  assert.equal(saveButton.disabled, false, 'the cached re-entry must not leave the save button disabled');
  await settle();
  await settle();
  assert.equal(saveButton.disabled, false, 'cached settings must not leave the save button disabled');
  assert.equal(phone.readOnly, false, 'cached settings must leave the contact fields editable');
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
    'product-form': makeElement('product-form', { dataset: {} }),
    'product-editor': makeElement('product-editor', { querySelectorAll() { return []; } })
  };
  const window = { fetch: fetchImpl, setTimeout, clearTimeout, location: { replace() {} }, console };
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
  return { rows, count, empty, search };
}

test('product search filters the cached list without another request', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url === '/api/auth/me') return { status: 200, ok: true, json: async () => ({ authenticated: true, csrfToken: 'csrf-token' }) };
    if (url === '/api/admin/products') return { status: 200, ok: true, json: async () => ({ products: productFixtures }) };
    throw new Error(`Unexpected product fetch: ${url}`);
  };
  const productFixtures = [
    { id: 'p1', title: 'عینک آفتابی', slug: 'glasses', status: 'open', hidden: false, basePriceToman: 1200, entryFeeToman: 300, closesAt: null },
    { id: 'p2', title: 'ساعت مچی', slug: 'watch', status: 'draft', hidden: false, basePriceToman: 2400, entryFeeToman: 400, closesAt: null }
  ];

  const { rows, count, empty, search } = runProductSearchScript(fetchImpl);
  await settle();
  await settle();
  assert.equal(rows.children.length, 2, 'all cached products are rendered first');
  assert.equal(count.textContent, new Intl.NumberFormat('fa-IR').format(2) + ' محصول');
  assert.equal(empty.hidden, true);

  search.value = 'gla';
  search.handlers.input();
  assert.equal(rows.children.length, 1, 'search matches the slug');
  assert.equal(count.textContent, new Intl.NumberFormat('fa-IR').format(1) + ' محصول');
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
  assert.deepEqual(calls, ['/api/auth/me', '/api/admin/products'], 'filtering must not refetch the product list');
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
  const window = { fetch: fetchImpl, setTimeout, clearTimeout, location: { replace() {} }, console };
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
        json: async () => ({ settings: { phone: '+98-21-00000000', addressEn: 'Address', addressFa: 'نشانی', defaultGateway: 'zibal', visitorsChooseGateway: false } })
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
