import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// The account screens must release their busy state on every outcome. These runs execute the shipped scripts
// against a small DOM stub, so a path that leaves aria-busy set or a guard stuck fails here rather than in a
// browser. No worker code is loaded.
const i18nSource = await readFile(new URL('../worker/_public/account/i18n.js', import.meta.url), 'utf8');
const accountSource = await readFile(new URL('../worker/_public/account/account.js', import.meta.url), 'utf8');
const authSource = await readFile(new URL('../worker/_public/account/auth.js', import.meta.url), 'utf8');
const dashboardSource = await readFile(new URL('../worker/_public/account/dashboard.js', import.meta.url), 'utf8');
const TOKEN = 'a'.repeat(40);
const PASSWORD = 'account-ui-long-password';

function settle() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function flush(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) await settle();
}

function makeElement(id, extra = {}) {
  const element = {
    id,
    value: '',
    textContent: '',
    hidden: false,
    disabled: false,
    attributes: {},
    handlers: {},
    children: [],
    addEventListener(type, handler) { this.handlers[type] = handler; },
    setAttribute(name, value) { this.attributes[name] = value; },
    removeAttribute(name) { delete this.attributes[name]; },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
    querySelectorAll() { return []; },
    appendChild(child) { this.children.push(child); return child; },
    removeChild(child) { const index = this.children.indexOf(child); if (index !== -1) this.children.splice(index, 1); return child; },
    get firstChild() { return this.children.length ? this.children[0] : null; },
    focus() {}
  };
  return Object.assign(element, extra);
}

function runAccountPage({ pathname, fetchImpl, search = '', hash = '#token=' + TOKEN }) {
  const verifyButton = makeElement('verify-button', { hidden: true });
  const newPassword = makeElement('new-password', { hidden: true });
  const confirmPassword = makeElement('confirm-password', { hidden: true });
  const resetButton = makeElement('reset-button', { hidden: true });
  const verifyForm = makeElement('verify-form', { hidden: true, querySelectorAll: () => [verifyButton] });
  const resetForm = makeElement('reset-form', { hidden: true, querySelectorAll: () => [newPassword, confirmPassword, resetButton] });
  const result = makeElement('result', { hidden: true });
  const resultMessage = makeElement('result-message');
  const formError = makeElement('form-error', { hidden: true });
  const elements = {
    'verify-form': verifyForm, 'verify-button': verifyButton, 'reset-form': resetForm, 'reset-button': resetButton,
    'new-password': newPassword, 'confirm-password': confirmPassword, result, 'result-message': resultMessage,
    'form-error': formError, 'acct-title': makeElement('acct-title'), 'acct-intro': makeElement('acct-intro')
  };
  const calls = [];
  const recordingFetch = (url, options) => {
    calls.push({ url, method: (options && options.method) || 'GET', body: options && options.body });
    return fetchImpl(url, options);
  };
  const window = {
    fetch: recordingFetch,
    location: { pathname, search, hash },
    history: { replaceState() { window.location.hash = ''; } },
    console
  };
  const document = { readyState: 'complete', title: '', getElementById: (id) => elements[id] || null };
  vm.runInNewContext(i18nSource + '\n' + accountSource, {
    window, document, fetch: recordingFetch, Promise, JSON, Object, Array, String, Number, Boolean, Error, Date,
    RegExp, setTimeout, console, decodeURIComponent, encodeURIComponent
  });
  return { verifyForm, verifyButton, resetForm, resetButton, newPassword, confirmPassword, result, resultMessage, formError, calls, window };
}

function ok(payload) {
  return { ok: true, status: 200, json: async () => payload };
}

function fail(status) {
  return { ok: false, status, json: async () => ({ error: 'server side text' }) };
}

const csrfOnly = async (url) => (url === '/api/customer/csrf' ? ok({ csrfToken: 'csrf-value' }) : ok({ ok: true }));

test('a successful email verification leaves the verify button out of its busy state', async () => {
  const page = runAccountPage({ pathname: '/account/verify', fetchImpl: csrfOnly });
  assert.equal(page.verifyForm.hidden, false, 'the verify document must show its own form');
  page.verifyForm.handlers.submit({ preventDefault() {} });
  assert.equal(page.verifyButton.disabled, true, 'the button must be busy while the request is in flight');
  assert.equal(page.verifyButton.getAttribute('aria-busy'), 'true');
  await flush();
  assert.equal(page.verifyButton.disabled, false, 'success must re-enable the button');
  assert.equal(page.verifyButton.getAttribute('aria-busy'), null, 'success must drop aria-busy');
  assert.equal(page.verifyForm.hidden, true, 'the result box replaces the form');
  assert.equal(page.result.hidden, false);
  assert.match(page.resultMessage.textContent, /حساب شما فعال شد/);
  assert.equal(page.formError.hidden, true, 'a success must not also show an error');
  assert.deepEqual(page.calls.map((c) => c.url), ['/api/customer/csrf', '/api/customer/verify-email/confirm']);
  assert.equal(page.calls[1].method, 'POST', 'the token travels by POST only');
});

test('a successful password reset clears the busy state and retires the token instead of allowing a replay', async () => {
  const page = runAccountPage({
    pathname: '/account/reset',
    fetchImpl: async (url) => (url === '/api/customer/password/reset' ? ok({ ok: true }) : csrfOnly(url))
  });
  assert.equal(page.resetForm.hidden, false, 'the reset document must show its own form');
  page.newPassword.value = PASSWORD;
  page.confirmPassword.value = PASSWORD;
  page.resetForm.handlers.submit({ preventDefault() {} });
  assert.equal(page.resetButton.disabled, true);
  await flush();
  assert.equal(page.resetButton.disabled, false, 'success must re-enable the reset button');
  assert.equal(page.resetButton.getAttribute('aria-busy'), null, 'success must drop aria-busy');
  assert.equal(page.newPassword.disabled, false, 'the form controls must not stay locked');
  assert.equal(page.confirmPassword.disabled, false);
  assert.match(page.resultMessage.textContent, /گذرواژهٔ شما تغییر کرد/);

  // With the guard released, a second submit is only safe because the consumed token is gone: the page must now
  // refuse locally and never post the spent token again.
  page.resetForm.handlers.submit({ preventDefault() {} });
  await flush();
  assert.equal(page.formError.hidden, false, 'a replay attempt must surface the missing-token notice');
  assert.match(page.formError.textContent, /کد یک‌بارمصرف/);
  assert.equal(page.calls.filter((c) => c.url === '/api/customer/password/reset').length, 1, 'the spent token must not be posted twice');
});

test('a rejected verification still clears the busy state and shows the status text, never the server body', async () => {
  const page = runAccountPage({
    pathname: '/account/verify',
    fetchImpl: async (url) => (url === '/api/customer/verify-email/confirm' ? fail(400) : csrfOnly(url))
  });
  page.verifyForm.handlers.submit({ preventDefault() {} });
  await flush();
  assert.equal(page.verifyButton.disabled, false, 'a rejection must release the button');
  assert.equal(page.verifyButton.getAttribute('aria-busy'), null, 'a rejection must release aria-busy');
  assert.equal(page.verifyForm.hidden, false, 'the form stays available for a fresh link');
  assert.equal(page.formError.hidden, false);
  assert.match(page.formError.textContent, /این پیوند معتبر نیست/);
  assert.equal(page.result.hidden, true);
  assert.equal(page.formError.textContent.includes('server side text'), false, 'the server error body must not be rendered');
});

test('a second click during an in-flight verification sends exactly one request', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const page = runAccountPage({
    pathname: '/account/verify',
    fetchImpl: async (url) => {
      if (url === '/api/customer/verify-email/confirm') return gate.then(() => ok({ ok: true }));
      return csrfOnly(url);
    }
  });
  const event = { preventDefault() {} };
  page.verifyForm.handlers.submit(event);
  page.verifyForm.handlers.submit(event);
  page.verifyForm.handlers.submit(event);
  await flush();
  assert.equal(page.calls.filter((c) => c.url === '/api/customer/verify-email/confirm').length, 1, 'the in-flight guard must swallow extra clicks');
  assert.equal(page.verifyButton.disabled, true, 'the button stays busy until the response lands');
  release();
  await flush();
  assert.equal(page.verifyButton.disabled, false, 'the delayed success must still release the busy state');
  assert.equal(page.verifyButton.getAttribute('aria-busy'), null);
  assert.equal(page.result.hidden, false);
});

// --- dashboard: every failure path must give the control back to the customer -------------------------------

const DASHBOARD_IDS = ['dash-error', 'sessions-list', 'sessions-empty', 'dash-view', 'gate-view', 'fact-email',
  'fact-status', 'fact-created', 'fact-last-login', 'fact-expires', 'fact-display-name', 'fact-terms', 'logout-current', 'logout-all',
  'confirm-all', 'confirm-actions', 'confirm-no', 'confirm-yes'];
const NOW = Date.UTC(2026, 11, 12, 9, 30);

function dashboardSessions(current) {
  return {
    sessions: [
      { id: 'sess-current', createdAt: NOW - 60000, lastSeenAt: NOW - 1000, expiresAt: NOW + 3600000, current: true },
      { id: 'sess-other', createdAt: NOW - 40000, lastSeenAt: NOW - 20000, expiresAt: NOW + 1800000, current: false }
    ]
  };
}

// Runs the shipped dashboard script against a DOM stub whose GETs succeed, and returns the controls plus the
// recorded requests so a test can assert on what the browser was told to do, not on internals.
async function runDashboard({ fetchImpl, settleRounds = 8, search = '' } = {}) {
  const elements = {};
  for (const id of DASHBOARD_IDS) elements[id] = makeElement(id);
  // dashboard.html starts collapsed: load() decides which view becomes visible.
  elements['dash-view'].hidden = true;
  elements['gate-view'].hidden = true;
  elements['dash-error'].hidden = true;
  elements['confirm-all'].hidden = true;
  elements['confirm-actions'].hidden = true;
  const calls = [];
  const navigations = [];
  const recordingFetch = (url, options) => {
    calls.push({ url, method: (options && options.method) || 'GET', body: options && options.body });
    return fetchImpl ? fetchImpl(url, options) : ok({});
  };
  const document = {
    readyState: 'complete',
    title: '',
    getElementById: (id) => elements[id] || null,
    createElement: (tag) => makeElement('createElement:' + tag),
    createTextNode: (value) => ({ nodeType: 3, textContent: String(value) }),
    addEventListener() {}
  };
  const window = { fetch: recordingFetch, location: { pathname: '/account/dashboard', search, replace: (to) => navigations.push(to) }, console };
  vm.runInNewContext(i18nSource + '\n' + dashboardSource, {
    window, document, fetch: recordingFetch, Promise, JSON, Object, Array, String, Number, Boolean, Error, Date,
    RegExp, Math, isNaN, parseInt, setTimeout, console, decodeURIComponent, encodeURIComponent
  });
  await flush(settleRounds);
  const list = elements['sessions-list'];
  const walk = (node, out) => {
    for (const child of node.children || []) {
      if (child.handlers && child.handlers.click && child.id.indexOf('createElement:') === 0) out.push(child);
      walk(child, out);
    }
    return out;
  };
  return { elements, calls, navigations, revokeButtons: walk(list, []), window };
}

function meOk() {
  return ok({ authenticated: true, email: 'dash@example.test', status: 'active', createdAt: NOW - 86400000, lastLoginAt: NOW - 60000, sessionExpiresAt: NOW + 3600000 });
}

function dashFetch(extra) {
  return async (url, options) => {
    const method = (options && options.method) || 'GET';
    if (url === '/api/customer/me') return meOk();
    if (url === '/api/customer/sessions' && method === 'GET') return ok(dashboardSessions());
    if (url === '/api/customer/csrf') return ok({ csrfToken: 'csrf-value' });
    if (extra && extra[url + ':' + method]) return extra[url + ':' + method];
    return ok({ ok: true });
  };
}

test('the dashboard renders both sessions and gives the other one a working revoke control', async () => {
  const page = await runDashboard({ fetchImpl: dashFetch() });
  assert.equal(page.elements['dash-view'].hidden, false, 'a signed-in customer sees the dashboard');
  assert.equal(page.elements['gate-view'].hidden, true);
  assert.equal(page.elements['fact-email'].textContent, 'dash@example.test');  // A profile without the optional handle or a recorded acceptance reports the absence rather than inventing one.  assert.equal(page.elements['fact-display-name'].textContent, '—');  assert.equal(page.elements['fact-terms'].textContent, '—');
  assert.equal(page.elements['sessions-list'].children.length, 2, 'both rows render');
  assert.equal(page.revokeButtons.length, 1, 'only the non-current session offers a revoke button');
  assert.equal(page.revokeButtons[0].textContent, 'خروج');
  assert.equal(page.revokeButtons[0].disabled, false);
  assert.equal(page.revokeButtons[0].getAttribute('aria-busy'), null);
});

test('a failed session revocation releases its button instead of stranding it', async () => {
  const page = await runDashboard({ fetchImpl: dashFetch({ '/api/customer/sessions/revoke:POST': fail(500) }) });
  const button = page.revokeButtons[0];
  button.handlers.click();
  assert.equal(button.disabled, true, 'the button is busy while the revoke is in flight');
  assert.equal(button.textContent, 'در حال…');
  assert.equal(button.getAttribute('aria-busy'), 'true');
  await flush();
  assert.equal(button.disabled, false, 'a failed revoke must give the customer the button back');
  assert.equal(button.textContent, 'خروج', 'the label must return to the actionable text');
  assert.equal(button.getAttribute('aria-busy'), null, 'aria-busy must not linger');
  assert.equal(page.elements['dash-error'].hidden, false, 'the failure must be reported');
  assert.match(page.elements['dash-error'].textContent, /انجام نشد/);
  assert.equal(page.elements['dash-error'].textContent.includes('server side text'), false, 'the server body must never be rendered');
  assert.equal(page.calls.filter((c) => c.url === '/api/customer/sessions/revoke').length, 1);
  // A released control must actually work again, not merely look enabled.
  page.revokeButtons[0].handlers.click();
  await flush();
  assert.equal(page.calls.filter((c) => c.url === '/api/customer/sessions/revoke').length, 2, 'the customer can retry without reloading');
});

test('a failed logout-all releases the confirm control and keeps the panel usable', async () => {
  const page = await runDashboard({ fetchImpl: dashFetch({ '/api/customer/sessions/logout-all:POST': fail(429) }) });
  page.elements['logout-all'].handlers.click();
  assert.equal(page.elements['confirm-all'].hidden, false, 'the confirmation panel opens');
  assert.equal(page.elements['logout-current'].disabled, true, 'the other exit path is locked while confirming');
  page.elements['confirm-yes'].handlers.click();
  assert.equal(page.elements['confirm-yes'].disabled, true);
  assert.equal(page.elements['confirm-yes'].textContent, 'در حال…');
  await flush();
  assert.equal(page.elements['confirm-yes'].disabled, false, 'a failed logout-all must release the confirm button');
  assert.equal(page.elements['confirm-yes'].textContent, 'تأیید خروج از همه');
  assert.equal(page.elements['confirm-yes'].getAttribute('aria-busy'), null);
  assert.equal(page.elements['confirm-all'].hidden, false, 'the panel stays open so the customer can retry or cancel');
  assert.match(page.elements['dash-error'].textContent, /بیش از حد مجاز/);
  assert.deepEqual(page.navigations, [], 'a failed logout-all must not navigate away');
  // Cancelling still restores the whole view after a failure.
  page.elements['confirm-no'].handlers.click();
  assert.equal(page.elements['confirm-all'].hidden, true);
  assert.equal(page.elements['logout-all'].disabled, false);
  assert.equal(page.elements['logout-current'].disabled, false);
});

test('a failed logout of the current device releases both exit controls', async () => {
  const page = await runDashboard({ fetchImpl: dashFetch({ '/api/customer/logout:POST': fail(401) }) });
  page.elements['logout-current'].handlers.click();
  assert.equal(page.elements['logout-current'].disabled, true);
  assert.equal(page.elements['logout-all'].disabled, true);
  await flush();
  assert.equal(page.elements['logout-current'].disabled, false, 'a failed logout must not strand the primary action');
  assert.equal(page.elements['logout-current'].textContent, 'خروج از این دستگاه');
  assert.equal(page.elements['logout-current'].getAttribute('aria-busy'), null);
  assert.equal(page.elements['logout-all'].disabled, false, 'the paired control must come back too');
  assert.match(page.elements['dash-error'].textContent, /باید وارد حساب شوید/);
  assert.deepEqual(page.navigations, [], 'a failed logout must not redirect');
});

test('a successful logout still navigates away and leaves no control stuck', async () => {
  const page = await runDashboard({ fetchImpl: dashFetch() });
  page.elements['logout-current'].handlers.click();
  await flush();
  assert.deepEqual(page.navigations, ['/account/login'], 'the success path must still redirect');
  assert.equal(page.elements['logout-current'].disabled, false, 'even on success the control is left un-stuck');
  assert.equal(page.elements['logout-current'].getAttribute('aria-busy'), null);
});

test('a successful revoke reloads the list and leaves no button busy', async () => {
  let listLoads = 0;
  const page = await runDashboard({
    fetchImpl: async (url, options) => {
      const method = (options && options.method) || 'GET';
      if (url === '/api/customer/sessions' && method === 'GET') {
        listLoads += 1;
        return ok(listLoads === 1 ? dashboardSessions() : { sessions: [{ id: 'sess-current', createdAt: NOW, lastSeenAt: NOW, expiresAt: NOW + 3600000, current: true }] });
      }
      return dashFetch()(url, options);
    }
  });
  assert.equal(page.revokeButtons.length, 1);
  page.revokeButtons[0].handlers.click();
  await flush();
  assert.equal(listLoads, 2, 'a successful revoke refreshes the session list');
  assert.equal(page.elements['sessions-list'].children.length, 1, 'the revoked row disappears');
  assert.equal(page.revokeButtons[0].getAttribute('aria-busy'), null, 'the replaced node must not be left busy');
  assert.equal(page.elements['dash-error'].hidden, true, 'a success shows no error');
});

test('a click while another mutation is in flight is ignored and never strands the second control', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const page = await runDashboard({
    fetchImpl: async (url, options) => {
      const method = (options && options.method) || 'GET';
      if (url === '/api/customer/logout' && method === 'POST') return gate.then(() => ok({ ok: true }));
      return dashFetch()(url, options);
    }
  });
  const button = page.revokeButtons[0];
  const before = button.textContent;
  page.elements['logout-current'].handlers.click();
  await flush();
  button.handlers.click();
  await flush();
  assert.equal(page.calls.filter((c) => c.url === '/api/customer/sessions/revoke').length, 0, 'the ignored click must send no request');
  assert.equal(button.disabled, false, 'an ignored click must not mark the control busy');
  assert.equal(button.textContent, before, 'an ignored click must not rewrite the label');
  assert.equal(button.getAttribute('aria-busy'), null);
  release();
  await flush();
  assert.equal(page.elements['logout-current'].disabled, false, 'the in-flight mutation releases on completion');
});

test('the dashboard releases its guard even when the CSRF fetch itself fails', async () => {
  const page = await runDashboard({
    fetchImpl: async (url, options) => {
      const method = (options && options.method) || 'GET';
      if (url === '/api/customer/csrf') return fail(500);
      return dashFetch()(url, options);
    }
  });
  const button = page.revokeButtons[0];
  button.handlers.click();
  await flush();
  assert.equal(button.disabled, false, 'a failure before the mutation still has to release the button');
  assert.equal(button.getAttribute('aria-busy'), null);
  assert.equal(page.calls.filter((c) => c.url === '/api/customer/sessions/revoke').length, 0, 'no mutation is attempted without a token');
});

// Stage A of the customer data policy: the dashboard must show the handle the customer chose and name the terms
// version they accepted, because a consent record that cannot be read back is not evidence to the customer.
test('the dashboard renders the optional handle and the recorded terms acceptance', async () => {
  const accepted = Date.UTC(2026, 11, 10, 8, 15);
  const page = await runDashboard({
    fetchImpl: async (url, options) => {
      const method = (options && options.method) || 'GET';
      if (url === '/api/customer/me') {
        return ok({
          authenticated: true, email: 'handle@example.test', status: 'active', displayName: 'Zarbang Handle',
          termsAcceptedAt: accepted, termsVersion: 'zarbang-terms-v1',
          createdAt: accepted, lastLoginAt: NOW - 60000, sessionExpiresAt: NOW + 3600000
        });
      }
      if (url === '/api/customer/sessions' && method === 'GET') return ok(dashboardSessions());
      if (url === '/api/customer/csrf') return ok({ csrfToken: 'csrf-value' });
      return ok({ ok: true });
    }
  });
  assert.equal(page.elements['fact-display-name'].textContent, 'Zarbang Handle');
  assert.match(page.elements['fact-terms'].textContent, /zarbang-terms-v1/);
  assert.equal(page.elements['fact-terms'].textContent.includes('undefined'), false,
    'the consent line must render as a date and version, never as raw undefined');
});

// --- bilingual account surface: ?lang= selects Persian or English without any client-side storage ----------------

function loadI18n(search) {
  const attributes = {};
  const document = {
    readyState: 'complete',
    title: '',
    documentElement: { setAttribute(name, value) { attributes[name] = value; } },
    body: { getAttribute: (name) => (name === 'data-i18n-doc-title' ? 'doc.auth' : null) },
    querySelectorAll: () => []
  };
  const window = { location: { pathname: '/account/login', search }, history: { replaceState() {} } };
  vm.runInNewContext(i18nSource, {
    window, document, Promise, JSON, Object, Array, String, Number, Boolean, Error, Date, RegExp, setTimeout, console,
    decodeURIComponent, encodeURIComponent
  });
  return { api: window.ZarbangAccountI18n, document, attributes };
}

test('the shared account language layer defaults to Persian and switches query, direction and copy in place', () => {
  const loaded = loadI18n('');
  const api = loaded.api;
  assert.equal(api.getLanguage(), 'fa');
  assert.equal(api.t('common.home'), 'پایگاه زربانگ');
  assert.equal(api.withLanguage('/account/login'), '/account/login');
  assert.equal(api.t('auth.error.passwordLength').includes('۱۲۸'), true);
  assert.equal(api.t('auth.error.passwordLength').includes('128'), false, 'Persian copy uses Persian digits');

  api.setLanguage('en');
  assert.equal(api.getLanguage(), 'en');
  assert.equal(api.t('common.home'), 'Zarbang home');
  assert.equal(api.withLanguage('/account/login'), '/account/login?lang=en');
  assert.equal(api.withLanguage('/account/login?lang=fa#section'), '/account/login?lang=en#section');
  assert.equal(api.withLanguage('https://api.zarbang.ir/terms/'), 'https://api.zarbang.ir/terms/',
    'the absolute consent target is never rewritten by the language switcher');
  assert.equal(loaded.attributes.lang, 'en');
  assert.equal(loaded.attributes.dir, 'ltr');
  assert.equal(loaded.document.title, 'Zarbang Account');

  api.setLanguage('fa');
  assert.equal(api.withLanguage('/account/login?lang=en'), '/account/login');
  assert.equal(loaded.attributes.dir, 'rtl');
  assert.equal(loaded.document.title, 'حساب کاربری زربانگ');

  assert.equal(loadI18n('?lang=en').api.getLanguage(), 'en');
  assert.equal(loadI18n('?lang=de').api.getLanguage(), 'fa', 'unknown languages fall back to Persian');
  assert.equal(loadI18n('?lang=EN').api.getLanguage(), 'en');
});

test('the token landing page renders English when selected and re-renders results and errors after a switch', async () => {
  const page = runAccountPage({ pathname: '/account/verify', fetchImpl: csrfOnly, search: '?lang=en' });
  page.verifyForm.handlers.submit({ preventDefault() {} });
  await flush();
  assert.match(page.resultMessage.textContent, /Your account is active/);
  assert.equal(/[\u0600-\u06FF]/.test(page.resultMessage.textContent), false, 'English success carries no Persian text');
  page.window.ZarbangAccountI18n.setLanguage('fa');
  assert.match(page.resultMessage.textContent, /حساب شما فعال شد/);
  page.window.ZarbangAccountI18n.setLanguage('en');
  assert.match(page.resultMessage.textContent, /Your account is active/);

  const tokenless = runAccountPage({ pathname: '/account/reset', hash: '', fetchImpl: csrfOnly, search: '?lang=en' });
  assert.equal(tokenless.formError.hidden, false, 'a tokenless reset link explains itself');
  assert.match(tokenless.formError.textContent, /No recovery code was found/);
  assert.equal(tokenless.resetButton.disabled, true);
  {
    const reset = runAccountPage({ pathname: '/account/reset', fetchImpl: csrfOnly, search: '?lang=en' });
    reset.newPassword.value = 'short';
    reset.confirmPassword.value = 'short';
    reset.resetForm.handlers.submit({ preventDefault() {} });
    assert.match(reset.formError.textContent, /must be between 14 and 128/);
    reset.window.ZarbangAccountI18n.setLanguage('fa');
    assert.match(reset.formError.textContent, /گذرواژهٔ تازه/);
    assert.equal(reset.window.ZarbangAccountI18n.t('doc.reset'), 'بازیابی گذرواژه · زربانگ');
  }
});

test('the dashboard renders English dynamically and re-renders errors and session rows on language change', async () => {
  const page = await runDashboard({ fetchImpl: dashFetch(), search: '?lang=en' });
  assert.equal(page.revokeButtons.length, 1);
  assert.equal(page.revokeButtons[0].textContent, 'Sign out');
  assert.equal(page.elements['fact-status'].children[0].textContent, 'Active and verified');
  assert.equal(page.elements['sessions-empty'].hidden, true);
  const currentMeta = page.elements['sessions-list'].children[0].children[0];
  const otherMeta = page.elements['sessions-list'].children[1].children[0];
  assert.equal(currentMeta.children[0].textContent, 'This device');
  assert.equal(otherMeta.children[0].textContent, 'Another session');
  const sub = otherMeta.children[1].children.map((node) => node.textContent).join('');
  assert.match(sub, /Created: .* Last active: .* Expires:/);

  const failed = await runDashboard({ fetchImpl: dashFetch({ '/api/customer/sessions/revoke:POST': fail(500) }), search: '?lang=en' });
  const button = failed.revokeButtons[0];
  button.handlers.click();
  await flush();
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, 'Sign out');
  assert.match(failed.elements['dash-error'].textContent, /The request could not be completed/);
  assert.equal(failed.elements['dash-error'].textContent.includes('server side text'), false);
  failed.window.ZarbangAccountI18n.setLanguage('fa');
  assert.match(failed.elements['dash-error'].textContent, /درخواست انجام نشد/);
  assert.equal(failed.elements['sessions-list'].children[1].children[1].children[0].textContent, 'خروج');
  assert.equal(failed.elements['fact-status'].children[0].textContent, 'فعال و تأییدشده');
});

test('every static account translation key exists in both languages and the shared layer keeps no storage or markup', async () => {
  assert.notEqual(i18nSource.charCodeAt(0), 0xFEFF, 'i18n.js must be UTF-8 without BOM');
  const [faPart, enPart] = i18nSource.split(/\n    en: \{/);
  const keySet = (part) => [...part.matchAll(/^\s+'([^']+)':/gm)].map((match) => match[1]).sort();
  const faKeys = keySet(faPart);
  const enKeys = keySet(enPart);
  assert.ok(faKeys.length > 100, 'the dictionary is populated');
  assert.deepEqual(faKeys, enKeys, 'Persian and English expose exactly the same keys');
  const dictionaryKeys = new Set(faKeys);
  for (const name of ['auth.html', 'index.html', 'dashboard.html']) {
    const html = await readFile(new URL('../worker/_public/account/' + name, import.meta.url), 'utf8');
    for (const match of html.matchAll(/data-i18n(?:-aria-label|-title|-doc-title)?="([^"]+)"/g)) {
      assert.ok(dictionaryKeys.has(match[1]), name + ' references missing translation key ' + match[1]);
    }
  }
  for (const [name, source] of [['account.js', accountSource], ['auth.js', authSource], ['dashboard.js', dashboardSource], ['i18n.js', i18nSource]]) {
    for (const match of source.matchAll(/I18n\.t\(\s*'([^']+)'/g)) {
      assert.ok(dictionaryKeys.has(match[1]), name + ' references missing translation key ' + match[1]);
    }
  }
  const code = i18nSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/localStorage|sessionStorage|indexedDB|document\.cookie|innerHTML|outerHTML|document\.write|eval\(|new Function\(|\bfetch\(/.test(code), false,
    'the shared language layer stores nothing, renders no markup and makes no network request');
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/i.test(i18nSource), false);
});
