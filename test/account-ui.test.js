import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// The token landing page must release its busy state on every outcome. These runs execute the shipped script
// against a small DOM stub, so a success path that leaves aria-busy set or the guard stuck fails here rather than
// in a browser. Only the verify and reset documents are involved; no worker code is loaded.
const accountSource = await readFile(new URL('../worker/_public/account/account.js', import.meta.url), 'utf8');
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
    addEventListener(type, handler) { this.handlers[type] = handler; },
    setAttribute(name, value) { this.attributes[name] = value; },
    removeAttribute(name) { delete this.attributes[name]; },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
    querySelectorAll() { return []; },
    focus() {}
  };
  return Object.assign(element, extra);
}

function runAccountPage({ pathname, fetchImpl }) {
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
    location: { pathname, hash: '#token=' + TOKEN },
    history: { replaceState() { window.location.hash = ''; } },
    console
  };
  const document = { readyState: 'complete', title: '', getElementById: (id) => elements[id] || null };
  vm.runInNewContext(accountSource, {
    window, document, fetch: recordingFetch, Promise, JSON, Object, Array, String, Number, Boolean, Error, Date,
    RegExp, setTimeout, console
  });
  return { verifyForm, verifyButton, resetForm, resetButton, newPassword, confirmPassword, result, resultMessage, formError, calls };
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
