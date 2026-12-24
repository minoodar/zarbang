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
const dashboardHtml = await readFile(new URL('../worker/_public/account/dashboard.html', import.meta.url), 'utf8');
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
  'confirm-all', 'confirm-actions', 'confirm-no', 'confirm-yes', 'auction-panel', 'auction-note', 'auction-lots',
  'auction-lots-empty', 'auction-positions', 'auction-positions-empty', 'auction-detail', 'bid-box', 'bid-lot',
  'bid-form', 'bid-amount', 'bid-hint', 'bid-error', 'bid-submit', 'bid-cancel', 'auction-reload',
  'orders-panel', 'orders-list', 'orders-empty', 'order-detail', 'delivery-box', 'delivery-order', 'delivery-form',
  'del-name', 'del-phone', 'del-address', 'del-postal', 'del-city', 'del-note', 'delivery-error', 'delivery-submit',
  'delivery-cancel', 'orders-reload'];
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
  return { elements, calls, navigations, revokeButtons: walk(list, []), buttonsIn: (id) => walk(elements[id], []), window };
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
  assert.equal(page.elements['fact-email'].textContent, 'dash@example.test');
  // A profile without the optional handle or a recorded acceptance reports the absence rather than inventing one.
  assert.equal(page.elements['fact-display-name'].textContent, '—');
  assert.equal(page.elements['fact-terms'].textContent, '—');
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

// --- the auction surface on the dashboard -------------------------------------------------------------------
//
// These runs pin the two rules the panel exists to honour: every figure is written from the server payload and
// never recomputed, and nothing the Owner has not opened is offered. The payloads below are the shapes
// worker/src/auction-api.js actually returns, including the seller-side keys the customer route projects out.

function auctionLot(overrides) {
  return Object.assign({
    productId: 'lot-1', title: 'نگین شب', auctionState: 'open', closesAt: NOW + 3_600_000,
    minimumBidToman: 12_000_000, bidIncrementToman: 1_000_000, tariffId: 'tariff-a', bidCount: 3,
    topBidToman: 15_000_000, isLeader: false, joined: true, participationStatus: 'active', depositStatus: 'held'
  }, overrides || {});
}

function auctionPosition(overrides) {
  return Object.assign({
    productId: 'lot-1', title: 'نگین شب', auctionState: 'open', catalogStatus: 'published',
    closesAt: NOW + 3_600_000, minimumBidToman: 12_000_000, bidIncrementToman: 1_000_000, outcomeState: null,
    decidedAt: null, participationStatus: 'active', depositStatus: 'held', entryFeePaidToman: 500_000,
    depositHeldToman: 5_000_000, isLeader: true, tariffId: 'tariff-a'
  }, overrides || {});
}

function entryDisclosure() {
  return {
    stage: 'pre-entry', tariffId: 'tariff-a', currency: 'IRT',
    entryFeeRial: 5_000_000, entryFeeToman: 500_000, entryFeeRefundable: false, entryFeeDeductedFromPrice: false,
    depositRial: 50_000_000, depositToman: 5_000_000, depositRefundable: true,
    buyerFee: { mode: 'percent', rateBps: 1000n, amountRial: null, amountToman: null },
    shippingPayer: 'buyer', shippingEstimateRial: 3_000_000, shippingEstimateToman: 300_000, shippingConfirmed: false,
    payableNowRial: 55_000_000, payableNowToman: 5_500_000
  };
}

function lotView(overrides) {
  return Object.assign({
    productId: 'lot-1', tariffId: 'tariff-a', auctionState: 'open', open: true, closesAt: NOW + 3_600_000,
    bidCount: 3, topBidToman: 15_000_000, awaitingOwnerDecision: false, proposal: null,
    disclosure: entryDisclosure(),
    you: {
      joined: true, participationStatus: 'active', depositStatus: 'held', entryFeePaidToman: 500_000,
      depositHeldToman: 5_000_000, leading: true, yourTopBidToman: 15_000_000, bidCount: 2
    },
    settlement: null
  }, overrides || {});
}

function settlementView() {
  return {
    settlement: {
      settlementId: 7, tariffId: 'tariff-a', engineVersion: 'fee-engine-1', stage: 'confirmed',
      createdAt: NOW - 120_000, fingerprint: 'a1b2c3d4e5f60708', finalInvoiceIssued: true,
      buyerPayableRial: 183_000_000, buyerPayableToman: 18_300_000, refundableRial: 0, refundableToman: 0,
      // Seller lines never reach a customer answer; the sentinel below proves the panel would show them if they did.
      sellerNetRial: 424_242_424, record: { sellerFeeToman: 424_242_424, buyerPayableToman: 18_300_000 },
      inputs: { tariff: { sellerFee: { amountToman: 424_242_424 } } }
    },
    reconciliation: { balanced: true, status: 'invoice-settled', totalCapturedRial: 183_000_000, totalRefundedRial: 0, issues: [] }
  };
}

function auctionFetch(extra) {
  const routes = Object.assign({
    '/api/customer/auction/lots:GET': ok({ lots: [auctionLot()] }),
    '/api/customer/auction/positions:GET': ok({ positions: [auctionPosition()] }),
    '/api/customer/auction/lots/lot-1:GET': ok(lotView()),
    '/api/customer/auction/lots/lot-1/settlement:GET': ok(settlementView())
  }, extra || {});
  return dashFetch(routes);
}

test('the auction panel lists the opened lot with the customer standing and never a recomputed figure', async () => {
  const page = await runDashboard({ fetchImpl: auctionFetch() });
  const t = page.window.ZarbangAccountI18n.t.bind(page.window.ZarbangAccountI18n);
  assert.equal(page.elements['auction-panel'].hidden, false, 'the panel appears once the auction routes answer');
  const rows = page.elements['auction-lots'].children;
  assert.equal(rows.length, 1, 'the opened lot is listed');
  const flat = JSON.stringify(rows);
  assert.equal(flat.includes('نگین شب'), true, 'the stored title is shown');
  // Amounts are the server numbers with Persian digits and the toman suffix, so the page cannot have divided them.
  assert.equal(flat.includes('۱۵٬۰۰۰٬۰۰۰'), true, 'the leading amount is written as the server sent it');
  assert.equal(flat.includes('15000000'), false, 'the Latin digits must not leak into the Persian render');
  assert.equal(flat.includes('424242424'), false, 'no seller figure is present');
  assert.equal(t('dash.auction.state.open'), 'باز');
  const chips = page.buttonsIn('auction-lots');
  const labels = chips.map((button) => button.textContent);
  assert.equal(labels.includes(t('dash.auction.detail')), true, 'every lot offers its detail view');
  assert.equal(labels.includes(t('dash.auction.bid')), true, 'an active entry on an open lot may bid');
  assert.equal(labels.includes(t('dash.auction.join')), false, 'a lot already entered offers no second entry');
  assert.equal(page.elements['auction-positions'].children.length, 1, 'the entry appears under the customer positions');
  const leading = JSON.stringify(page.elements['auction-positions'].children);
  assert.equal(leading.includes(t('dash.auction.leading')), true, 'the caller is told they hold the lead');
  assert.equal(leading.includes('active'), false, 'the server enum never reaches the page as raw text');
});

test('a lot the customer has not entered offers entry and posts the join once', async () => {
  const fresh = auctionLot({ productId: 'lot-9', joined: false, participationStatus: null, depositStatus: null, isLeader: false });
  const page = await runDashboard({
    fetchImpl: auctionFetch({
      '/api/customer/auction/lots:GET': ok({ lots: [fresh] }),
      '/api/customer/auction/positions:GET': ok({ positions: [] }),
      '/api/customer/auction/lots/lot-9/join:POST': ok({ joined: { participationId: 'p-9', replay: false, disclosure: entryDisclosure() } })
    })
  });
  const t = page.window.ZarbangAccountI18n.t.bind(page.window.ZarbangAccountI18n);
  const join = page.buttonsIn('auction-lots').find((button) => button.textContent === t('dash.auction.join'));
  assert.ok(join, 'an unentered open lot offers entry');
  join.handlers.click();
  assert.equal(join.disabled, true, 'the entry control is busy while the join is in flight');
  await flush();
  const joins = page.calls.filter((call) => call.url === '/api/customer/auction/lots/lot-9/join');
  assert.equal(joins.length, 1, 'one click sends one join');
  assert.equal(joins[0].method, 'POST');
  assert.equal(joins[0].body, '{}', 'entry carries no client-supplied money');
  assert.match(page.elements['auction-note'].textContent, /۵۰۰٬۰۰۰/, 'the entry fee the customer just agreed to is restated');
  assert.match(page.elements['auction-note'].textContent, /۵٬۰۰۰٬۰۰۰/, 'and the refundable deposit beside it');
  assert.equal(page.elements['dash-error'].hidden, true, 'a successful entry reports no failure');
});

test('a rejected join releases the entry control and a hidden panel never strands the page', async () => {
  const fresh = auctionLot({ productId: 'lot-9', joined: false, participationStatus: null, depositStatus: null });
  const page = await runDashboard({
    fetchImpl: auctionFetch({
      '/api/customer/auction/lots:GET': ok({ lots: [fresh] }),
      '/api/customer/auction/positions:GET': ok({ positions: [] }),
      '/api/customer/auction/lots/lot-9/join:POST': fail(409)
    })
  });
  const t = page.window.ZarbangAccountI18n.t.bind(page.window.ZarbangAccountI18n);
  const join = page.buttonsIn('auction-lots').find((button) => button.textContent === t('dash.auction.join'));
  join.handlers.click();
  await flush();
  assert.equal(join.disabled, false, 'a refused entry must give the control back');
  assert.equal(join.getAttribute('aria-busy'), null);
  assert.equal(join.textContent, t('dash.auction.join'), 'and restore its own label');
  assert.equal(page.elements['dash-error'].hidden, false, 'a join refusal is a page-level failure');

  const off = await runDashboard({
    fetchImpl: dashFetch({
      '/api/customer/auction/lots:GET': fail(404),
      '/api/customer/auction/positions:GET': fail(404)
    })
  });
  assert.equal(off.elements['auction-panel'].hidden, true, 'a switched-off auction surface shows no shell');
  assert.equal(off.elements['dash-error'].hidden, true, 'and is not reported as a fault');
  assert.equal(off.elements['sessions-list'].children.length, 2, 'the rest of the dashboard still renders');
});

test('the bid box validates locally, sends an idempotency key, and replays the committed amount', async () => {
  const page = await runDashboard({ fetchImpl: auctionFetch() });
  const t = page.window.ZarbangAccountI18n.t.bind(page.window.ZarbangAccountI18n);
  const bidButton = page.buttonsIn('auction-lots').find((button) => button.textContent === t('dash.auction.bid'));
  bidButton.handlers.click();
  assert.equal(page.elements['bid-box'].hidden, false, 'the box opens on the lot that offered it');
  assert.equal(page.elements['bid-lot'].textContent, 'نگین شب');
  assert.match(page.elements['bid-hint'].textContent, /۱۲٬۰۰۰٬۰۰۰/, 'the floor comes from the server');
  assert.match(page.elements['bid-hint'].textContent, /۱٬۰۰۰٬۰۰۰/, 'and so does the step');

  // A non-numeric amount never leaves the browser.
  page.elements['bid-amount'].value = '۱۵۰۰۰۰۰abc';
  page.elements['bid-form'].handlers.submit({ preventDefault() {} });
  assert.equal(page.elements['bid-amount'].getAttribute('aria-invalid'), 'true', 'the field is marked invalid');
  assert.equal(page.elements['bid-error'].hidden, false);
  assert.equal(page.calls.some((call) => call.url.endsWith('/bids')), false, 'an invalid amount sends no request');

  // Persian digits are accepted and converted, and the retry key is the server's required 8–120 character string.
  page.elements['bid-amount'].value = '۱۶٬۰۰۰٬۰۰۰';
  page.elements['bid-form'].handlers.submit({ preventDefault() {} });
  await flush();
  const bids = page.calls.filter((call) => call.url === '/api/customer/auction/lots/lot-1/bids');
  assert.equal(bids.length, 1, 'a valid amount sends exactly one bid');
  const sent = JSON.parse(bids[0].body);
  assert.equal(sent.amountToman, 16_000_000, 'the amount crosses as whole toman');
  assert.equal(typeof sent.idempotencyKey, 'string');
  assert.equal(sent.idempotencyKey.length >= 8 && sent.idempotencyKey.length <= 120, true, 'the key satisfies the server bound');
  assert.equal(page.elements['bid-error'].hidden, true, 'the invalid marker clears when the request goes out');

  // A refused amount is stated in the box, not in the page banner.
  const refused = await runDashboard({
    fetchImpl: auctionFetch({ '/api/customer/auction/lots/lot-1/bids:POST': fail(400) })
  });
  const rb = refused.buttonsIn('auction-lots').find((button) => button.textContent === t('dash.auction.bid'));
  rb.handlers.click();
  refused.elements['bid-amount'].value = '16000000';
  refused.elements['bid-form'].handlers.submit({ preventDefault() {} });
  await flush();
  assert.equal(refused.elements['bid-error'].hidden, false, 'a rejected bid explains itself beside the field');
  assert.equal(refused.elements['bid-error'].textContent, t('dash.auction.error.400'));
  assert.equal(refused.elements['dash-error'].hidden, true, 'the page banner stays out of a field-level refusal');
  assert.equal(refused.elements['bid-amount'].getAttribute('aria-invalid'), 'true');
  assert.equal(rb.disabled, false, 'and the submit control comes back for a corrected amount');

  // An outage is not a field problem: it belongs in the banner, and the box stays usable.
  const down = await runDashboard({
    fetchImpl: auctionFetch({ '/api/customer/auction/lots/lot-1/bids:POST': fail(500) })
  });
  const db = down.buttonsIn('auction-lots').find((button) => button.textContent === t('dash.auction.bid'));
  db.handlers.click();
  down.elements['bid-amount'].value = '16000000';
  down.elements['bid-form'].handlers.submit({ preventDefault() {} });
  await flush();
  assert.equal(down.elements['bid-error'].hidden, true, 'a 500 is not described as a bad amount');
  assert.equal(down.elements['dash-error'].hidden, false, 'it is reported as the request failing');
  assert.equal(down.elements['dash-error'].textContent.includes('server side text'), false, 'and never as the server body');
  assert.equal(db.disabled, false);
});

test('a replayed bid reports the amount that landed and the detail view shows the settlement without seller figures', async () => {
  let capturedKey = null;
  const inner = auctionFetch();
  const page = await runDashboard({
    fetchImpl: async (url, options) => {
      if (url === '/api/customer/auction/lots/lot-1/bids' && options && options.method === 'POST') {
        capturedKey = JSON.parse(options.body).idempotencyKey;
        return ok({ bid: { bidId: 55, amountToman: 15_000_000, leader: true, replayed: true } });
      }
      return inner(url, options);
    }
  });
  const t = page.window.ZarbangAccountI18n.t.bind(page.window.ZarbangAccountI18n);
  page.buttonsIn('auction-lots').find((button) => button.textContent === t('dash.auction.bid')).handlers.click();
  page.elements['bid-amount'].value = '16000000';
  page.elements['bid-form'].handlers.submit({ preventDefault() {} });
  await flush();
  assert.match(page.elements['auction-note'].textContent, /۱۵٬۰۰۰٬۰۰۰/, 'the notice carries the committed bid');
  assert.equal(page.elements['auction-note'].textContent.includes('16,000,000'), false, 'never the retried amount');
  assert.equal(page.elements['bid-box'].hidden, true, 'a placed bid closes the box');
  const second = page.calls.filter((call) => call.url === '/api/customer/auction/lots/lot-1/bids');
  assert.equal(second.length, 1);
  assert.equal(JSON.parse(second[0].body).idempotencyKey, capturedKey);

  const detail = page.buttonsIn('auction-lots').find((button) => button.textContent === t('dash.auction.detail'));
  detail.handlers.click();
  await flush();
  const box = page.elements['auction-detail'];
  assert.equal(box.hidden, false, 'the detail view opens');
  const flat = JSON.stringify(box.children);
  assert.equal(flat.includes('424242424'), false, 'a seller figure never appears in the customer detail view');
  assert.equal(flat.includes(t('dash.auction.entryFeeNote')), true, 'the entry fee is labelled non-refundable');
  assert.equal(flat.includes(t('dash.auction.shippingEstimate')), true, 'an unconfirmed shipping cost is marked as an estimate');
  assert.equal(flat.includes('۱۸٬۳۰۰٬۰۰۰'), true, 'the payable invoice is the server total');
  assert.equal(flat.includes(t('dash.auction.reconcile.ok')), true, 'and the reconciliation line is stated');
  assert.equal(flat.includes('confirmed'), false, 'the stage is translated, not echoed');
  assert.equal(flat.includes('a1b2c3d4e5f60708'), true, 'the record reference is shown so the entry is identifiable');
});

test('the auction panel re-renders in English and reloads on demand', async () => {
  let listLoads = 0;
  const page = await runDashboard({
    fetchImpl: async (url, options) => {
      const method = (options && options.method) || 'GET';
      if (url === '/api/customer/auction/lots' && method === 'GET') {
        listLoads += 1;
        return ok({ lots: [auctionLot({ title: listLoads === 1 ? 'نگین شب' : 'شب دوم' })] });
      }
      return auctionFetch()(url, options);
    },
    search: '?lang=en'
  });
  const t = page.window.ZarbangAccountI18n.t.bind(page.window.ZarbangAccountI18n);
  assert.equal(t('dash.auction.state.open'), 'Open');
  const flat = JSON.stringify(page.elements['auction-lots'].children);
  assert.equal(flat.includes('Open'), true, 'the state chip is English when English is selected');
  assert.equal(flat.includes('dash.auction.'), false, 'no untranslated key reaches the page');
  assert.equal(/[؀-ۿ]/.test(page.elements['auction-lots'].children[0].children[1].children[0].textContent), false,
    'the English chip carries no Persian text');

  page.elements['auction-reload'].handlers.click();
  await flush();
  assert.equal(listLoads, 2, 'the reload control refetches the lists');
  assert.equal(page.elements['auction-reload'].disabled, false, 'and releases itself');
  assert.equal(page.elements['auction-reload'].getAttribute('aria-busy'), null);
  const reloaded = JSON.stringify(page.elements['auction-lots'].children);
  assert.equal(reloaded.includes('شب دوم'), true, 'the rows carry the new server value');
  assert.equal(reloaded.includes('نگین شب'), false, 'and no stale node survives the reload');

  page.window.ZarbangAccountI18n.setLanguage('fa');
  assert.equal(JSON.stringify(page.elements['auction-lots'].children).includes('باز'), true, 'switching back re-renders the rows');
});

// --- the fulfilment surface on the dashboard ----------------------------------------------------------------
//
// Three rules are pinned here: a surface the Owner has not opened shows no shell, the panel renders no amount and
// no accounting reference even when a response carries one, and the address form writes with PUT through the same
// single-flight guard the auction panel uses. The owner-side keys below are exactly what forCustomer() in
// worker/src/fulfilment-api.js projects out; they sit in the fixture so a regression shows up as rendered text
// instead of passing silently.

function orderFixture(overrides) {
  return Object.assign({
    orderId: 'ord-1', productId: 'lot-1', state: 'preparing', hasDelivery: true, carrier: null,
    trackingCode: null, cancelReason: null, createdAt: NOW - 6 * 3_600_000, updatedAt: NOW - 3_600_000,
    shippedAt: null, deliveredAt: null, revision: 2, productTitle: 'نگین شب',
    settlementId: 7, recordFingerprint: 'a1b2c3d4e5f60708', customerId: 'cust-other', settlementMatches: false,
    buyerPayableToman: 18_300_000
  }, overrides || {});
}

function deliveryFixture(overrides) {
  return Object.assign({
    recipientName: 'زهرا کاظمی', phone: '09120000000', address: 'تهران، خیابان ولیعصر، پلاک ۱۲',
    postalCode: '1111111111', city: 'تهران', note: 'زنگ واحد ۳'
  }, overrides || {});
}

function orderDetailPayload(overrides) {
  return Object.assign({
    order: orderFixture(),
    delivery: deliveryFixture(),
    events: [
      { id: 1, actor: 'customer', kind: 'order.created', stateFrom: null, stateTo: 'created', trackingCode: null, createdAt: NOW - 6 * 3_600_000 },
      { id: 2, actor: 'customer', kind: 'delivery.saved', stateFrom: null, stateTo: null, trackingCode: null, createdAt: NOW - 5 * 3_600_000 },
      { id: 3, actor: 'owner', kind: 'order.preparing', stateFrom: 'created', stateTo: 'preparing', trackingCode: null, createdAt: NOW - 3 * 3_600_000 }
    ]
  }, overrides || {});
}

function fulfilmentFetch(extra) {
  return dashFetch(Object.assign({
    '/api/customer/fulfilment/orders:GET': ok({
      orders: [
        orderFixture(),
        orderFixture({ orderId: 'ord-2', productTitle: 'شب دوم', state: 'shipped', carrier: 'تیاک',
          trackingCode: 'ZR-777', shippedAt: NOW - 3_600_000, revision: 4 })
      ]
    }),
    '/api/customer/fulfilment/orders/ord-1:GET': ok(orderDetailPayload()),
    '/api/customer/fulfilment/orders/ord-1/delivery:PUT': ok({ delivery: deliveryFixture(), replaced: true })
  }, extra || {}));
}

// The DOM stub starts every element visible, so the collapsed-by-default contract is read off the shipped document
// instead: a surface that answers 404 must never flash a shell before the script hides it.
function openingTag(html, id) {
  const match = html.match(new RegExp('<[^>]*\\bid="' + id + '"[^>]*>'));
  return match ? match[0] : '';
}

test('the orders panel shows no shell while the fulfilment surface answers 404 or 403', async () => {
  for (const id of ['orders-panel', 'order-detail', 'delivery-box', 'delivery-error']) {
    assert.match(openingTag(dashboardHtml, id), /\shidden\b/, id + ' ships collapsed so a closed surface never flashes');
  }
  for (const status of [404, 403]) {
    const page = await runDashboard({ fetchImpl: dashFetch({ '/api/customer/fulfilment/orders:GET': fail(status) }) });
    assert.equal(page.elements['orders-panel'].hidden, true, 'a closed switch is indistinguishable from a surface that never existed');
    assert.equal(page.elements['dash-error'].hidden, true, 'a closed surface is never reported to the customer as a fault');
    assert.equal(page.elements['orders-list'].children.length, 0);
    assert.equal(page.elements['sessions-list'].children.length, 2, 'the rest of the dashboard still renders');
    assert.equal(page.calls.filter((c) => c.url === '/api/customer/fulfilment/orders').length, 1, 'a closed route is asked once, not retried');
  }

  const down = await runDashboard({ fetchImpl: dashFetch({ '/api/customer/fulfilment/orders:GET': fail(500) }) });
  assert.equal(down.elements['orders-list'].children.length, 0, 'an outage draws no rows, so no shell can be filled in');
  assert.equal(down.elements['dash-error'].hidden, false, 'but an outage is a fault and says so');
  assert.equal(down.elements['dash-error'].textContent.includes('server side text'), false, 'never as the server body');
});

test('the order list renders state, delivery and carrier from the server with no amount and no owner reference', async () => {
  const page = await runDashboard({ fetchImpl: fulfilmentFetch() });
  const t = page.window.ZarbangAccountI18n.t.bind(page.window.ZarbangAccountI18n);
  assert.equal(page.elements['orders-panel'].hidden, false, 'the panel appears once the fulfilment route answers');
  const rows = page.elements['orders-list'].children;
  assert.equal(rows.length, 2, 'both of this buyer’s orders are listed');
  const flat = JSON.stringify(rows);
  assert.equal(flat.includes('نگین شب'), true, 'the stored lot title is shown');
  assert.equal(flat.includes(t('dash.orders.state.preparing')), true);
  assert.equal(flat.includes(t('dash.orders.state.shipped')), true);
  assert.equal(flat.includes(t('dash.orders.hasDelivery')), true, 'a saved address is marked without exposing it in the list');
  assert.equal(flat.includes('زهرا کاظمی'), false, 'the address itself never reaches a list row');
  assert.equal(flat.includes('تیاک'), true, 'the carrier the Owner recorded is shown');
  assert.equal(flat.includes('ZR-777'), true, 'and so is the tracking reference');
  assert.equal(flat.includes('dash.orders.'), false, 'no untranslated key reaches the page');
  assert.equal(/preparing|shipped|created|delivered|cancelled/.test(flat), false, 'the server enums never reach the page as raw text');
  assert.equal(flat.includes('تومان'), false, 'the fulfilment panel renders no money anywhere');
  assert.equal(flat.includes('18300000'), false, 'and no amount figure, however a response might carry one');
  assert.equal(flat.includes('a1b2c3d4e5f60708'), false, 'the settlement fingerprint is the Owner’s integrity data');
  assert.equal(flat.includes('cust-other'), false, 'and a customer id is never echoed back');
  assert.equal(page.elements['orders-empty'].hidden, true, 'a buyer with orders is shown rows, not the empty text');

  const none = await runDashboard({ fetchImpl: dashFetch({ '/api/customer/fulfilment/orders:GET': ok({ orders: [] }) }) });
  assert.equal(none.elements['orders-panel'].hidden, false, 'an open surface with no orders is still a surface');
  assert.equal(none.elements['orders-empty'].hidden, false, 'and it says so instead of showing a blank table');
  assert.equal(none.elements['orders-list'].children.length, 0);
});

test('the order detail reads back the buyer’s own address and a translated history, never the accounting record', async () => {
  const page = await runDashboard({ fetchImpl: fulfilmentFetch() });
  const t = page.window.ZarbangAccountI18n.t.bind(page.window.ZarbangAccountI18n);
  assert.equal(page.elements['order-detail'].hidden, true, 'nothing is shown before the buyer opens an order');
  const open = page.buttonsIn('orders-list').find((button) => button.textContent === t('dash.orders.open'));
  assert.ok(open, 'every listed order offers its detail view');
  open.handlers.click();
  await flush();
  const box = page.elements['order-detail'];
  assert.equal(box.hidden, false);
  const flat = JSON.stringify(box.children);
  assert.equal(flat.includes('ord-1'), true, 'the order reference is shown so the buyer can quote it');
  assert.equal(flat.includes('زهرا کاظمی'), true, 'the buyer reads back the address they saved');
  assert.equal(flat.includes('09120000000'), true);
  assert.equal(flat.includes('نسخه ۲'), true, 'the revision counter is the server value in Persian digits');
  assert.equal(flat.includes(t('dash.orders.event.delivery')), true, 'history kinds are translated');
  assert.equal(flat.includes(t('dash.orders.actor.owner')), true, 'and the actor who moved it is named');
  assert.equal(flat.includes('order.preparing'), false, 'no raw event kind reaches the page');
  assert.equal(flat.includes(t('dash.orders.historyTitle')), true);
  assert.equal(flat.includes(t('dash.orders.deliveryEditable')), true, 'an undispatched order says the address is still editable');
  assert.equal(flat.includes('a1b2c3d4e5f60708'), false, 'the fingerprint is not buyer-facing data');
  assert.equal(flat.includes('تومان'), false, 'and the detail view carries no amount either');
  // A detail the server refuses as someone else's order closes the region instead of describing it.
  const foreign = await runDashboard({
    fetchImpl: fulfilmentFetch({ '/api/customer/fulfilment/orders/ord-1:GET': fail(404) })
  });
  const fo = foreign.buttonsIn('orders-list').find((button) => button.textContent === t('dash.orders.open'));
  fo.handlers.click();
  await flush();
  assert.equal(foreign.elements['order-detail'].hidden, true, 'a 404 on a single order simply closes the region');
  assert.equal(foreign.elements['dash-error'].hidden, true, 'which is not reported, because it cannot be distinguished from a missing order');
});

test('the address form saves with exactly one CSRF-bearing PUT and rebuilds from the server answer', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const puts = [];
  const inner = fulfilmentFetch({
    '/api/customer/fulfilment/orders/ord-1/delivery:PUT': gate.then(() => ok({ delivery: deliveryFixture(), replaced: true }))
  });
  const page = await runDashboard({
    fetchImpl: async (url, options) => {
      if (options && options.method === 'PUT') puts.push({ url, token: options.headers['X-CSRF-Token'], body: options.body });
      return inner(url, options);
    }
  });
  const t = page.window.ZarbangAccountI18n.t.bind(page.window.ZarbangAccountI18n);
  page.buttonsIn('orders-list').find((button) => button.textContent === t('dash.orders.open')).handlers.click();
  await flush();
  const edit = page.buttonsIn('order-detail').find((button) => button.textContent === t('dash.orders.editDelivery'));
  assert.ok(edit, 'an undispatched order offers the address form');
  edit.handlers.click();
  assert.equal(page.elements['delivery-box'].hidden, false, 'the form opens for the order that was opened');
  assert.equal(page.elements['delivery-order'].textContent.includes('نگین شب'), true, 'and names the lot it belongs to');
  assert.equal(page.elements['del-name'].value, 'زهرا کاظمی', 'stored details prefill the form instead of starting blank');

  // A missing required field is caught before it costs the buyer a round trip.
  page.elements['del-name'].value = '';
  page.elements['delivery-form'].handlers.submit({ preventDefault() {} });
  await flush();
  assert.equal(puts.length, 0, 'an incomplete address sends no request');
  assert.equal(page.elements['delivery-error'].hidden, false);
  assert.match(page.elements['delivery-error'].textContent, /نام گیرنده/);
  assert.equal(page.elements['dash-error'].hidden, true, 'a local refusal is not a page failure');
  page.elements['delivery-cancel'].handlers.click();
  assert.equal(page.elements['delivery-box'].hidden, true, 'closing clears the form');
  assert.equal(page.elements['delivery-error'].hidden, true, 'and leaves no stale notice behind');

  // A valid save goes out once, and an extra click during it sends nothing.
  edit.handlers.click();
  page.elements['del-name'].value = 'زهرا کاظمی';
  page.elements['del-phone'].value = '09123456789';
  page.elements['del-address'].value = 'تهران، خیابان بهشتی، پلاک ۵';
  page.elements['del-postal'].value = '1234567890';
  page.elements['del-city'].value = '';
  page.elements['del-note'].value = '';
  page.elements['delivery-form'].handlers.submit({ preventDefault() {} });
  page.elements['delivery-form'].handlers.submit({ preventDefault() {} });
  await flush();
  assert.equal(puts.length, 1, 'the in-flight guard covers the PUT as it covers every POST');
  assert.equal(page.elements['delivery-submit'].disabled, true, 'the save control is busy while the PUT is in flight');
  assert.equal(puts[0].url, '/api/customer/fulfilment/orders/ord-1/delivery', 'a buyer writes only their own order');
  assert.equal(puts[0].token, 'csrf-value', 'the mutation carries the session CSRF token');
  const sent = JSON.parse(puts[0].body);
  assert.equal(sent.phone, '09123456789');
  assert.equal(sent.postalCode, '1234567890');
  assert.equal('city' in sent, false, 'a blank optional field is omitted rather than sent empty');
  assert.equal(Object.keys(sent).some((key) => /toman|rial|amount|price|fee|pay/i.test(key)), false,
    'the buyer payload carries no amount field of any shape');
  release();
  await flush();
  await flush();
  assert.equal(page.elements['delivery-submit'].disabled, false, 'a settled save releases the button');
  assert.equal(page.elements['delivery-submit'].getAttribute('aria-busy'), null);
  const listLoads = page.calls.filter((c) => c.url === '/api/customer/fulfilment/orders' && c.method === 'GET').length;
  assert.equal(listLoads, 2, 'a saved address re-reads the list from the server');
  const detailLoads = page.calls.filter((c) => c.url === '/api/customer/fulfilment/orders/ord-1' && c.method === 'GET').length;
  assert.equal(detailLoads, 2, 'and the detail with it');
  const after = JSON.stringify(page.elements['order-detail'].children);
  assert.equal(after.includes('09123456789'), false, 'the panel shows what the server stored, not what was typed');
  assert.equal(after.includes('09120000000'), true, 'which arrives through the re-read');
});

test('a refused address is stated beside the form while an outage stays in the page banner', async () => {
  const t = (await runDashboard({ fetchImpl: fulfilmentFetch() })).window.ZarbangAccountI18n.t;
  async function refused(status) {
    const page = await runDashboard({
      fetchImpl: fulfilmentFetch({ '/api/customer/fulfilment/orders/ord-1/delivery:PUT': fail(status) })
    });
    const bind = page.window.ZarbangAccountI18n.t.bind(page.window.ZarbangAccountI18n);
    page.buttonsIn('orders-list').find((button) => button.textContent === bind('dash.orders.open')).handlers.click();
    await flush();
    page.buttonsIn('order-detail').find((button) => button.textContent === bind('dash.orders.editDelivery')).handlers.click();
    page.elements['delivery-form'].handlers.submit({ preventDefault() {} });
    await flush();
    return page;
  }

  const bad = await refused(400);
  assert.equal(bad.elements['delivery-error'].hidden, false, 'a rejected address explains itself beside the field');
  assert.equal(bad.elements['delivery-error'].textContent, t('dash.orders.error.400'));
  assert.equal(bad.elements['delivery-error'].textContent.includes('server side text'), false, 'never as the server body');
  assert.equal(bad.elements['dash-error'].hidden, true, 'and never in the page banner');
  assert.equal(bad.elements['delivery-submit'].disabled, false, 'the buyer keeps the ability to correct it');
  assert.equal(bad.elements['delivery-box'].hidden, false, 'with the form still open');

  const frozen = await refused(409);
  assert.equal(frozen.elements['delivery-error'].textContent, t('dash.orders.error.409'), 'a frozen order is stated as frozen');
  assert.equal(frozen.elements['dash-error'].hidden, true);

  const throttled = await refused(429);
  assert.equal(throttled.elements['delivery-error'].textContent, t('dash.orders.error.429'), 'and so is a throttle');

  const down = await refused(500);
  assert.equal(down.elements['delivery-error'].hidden, true, 'an outage is not described as a bad address');
  assert.equal(down.elements['dash-error'].hidden, false, 'it is reported as the request failing');
  assert.equal(down.elements['delivery-submit'].disabled, false, 'and the control still comes back');
});

test('a dispatched order locks the address form, and the panel rebuilds on reload and language change', async () => {
  let listLoads = 0;
  let detailLoads = 0;
  const shipped = orderFixture({ orderId: 'ord-7', productTitle: 'باغ آینه', state: 'shipped', revision: 5,
    carrier: 'تیاک', trackingCode: 'ZR-808', shippedAt: NOW - 3_600_000 });
  const delivered = orderFixture({ orderId: 'ord-7', productTitle: 'باغ آینه', state: 'delivered', revision: 6,
    carrier: 'تیاک', trackingCode: 'ZR-808', shippedAt: NOW - 3_600_000, deliveredAt: NOW - 60000 });
  const page = await runDashboard({
    fetchImpl: async (url, options) => {
      const method = (options && options.method) || 'GET';
      if (url === '/api/customer/fulfilment/orders' && method === 'GET') {
        listLoads += 1;
        return ok({ orders: [listLoads === 1 ? shipped : delivered] });
      }
      if (url === '/api/customer/fulfilment/orders/ord-7' && method === 'GET') {
        detailLoads += 1;
        return ok(orderDetailPayload({ order: detailLoads === 1 ? shipped : delivered, events: [] }));
      }
      return dashFetch()(url, options);
    }
  });
  const t = page.window.ZarbangAccountI18n.t.bind(page.window.ZarbangAccountI18n);
  assert.equal(page.elements['orders-panel'].hidden, false, 'the shipped order is listed before any click');
  page.buttonsIn('orders-list').find((button) => button.textContent === t('dash.orders.open')).handlers.click();
  await flush();
  const flat = JSON.stringify(page.elements['order-detail'].children);
  assert.equal(flat.includes('order-events'), false, 'an order with no events renders no list rather than an empty row');
  assert.equal(flat.includes(t('dash.orders.historyEmpty')), true, 'an order with no recorded events says so instead of inventing one');
  assert.equal(flat.includes(t('dash.orders.deliveryFrozen')), true, 'a dispatched parcel states the address as final');
  const locked = page.buttonsIn('order-detail').find((button) => button.textContent === t('dash.orders.deliveryLocked'));
  assert.ok(locked, 'the action is replaced by a locked label');
  assert.equal(locked.disabled, true, 'and is offered as unavailable, not clickable');
  assert.equal(page.buttonsIn('order-detail').some((button) => button.textContent === t('dash.orders.editDelivery')), false,
    'no edit affordance remains once the Owner has dispatched the parcel');
  assert.equal(page.elements['delivery-box'].hidden, true, 'the form stays closed');

  page.elements['orders-reload'].handlers.click();
  await flush();
  await flush();
  assert.equal(page.elements['orders-reload'].disabled, false, 'the reload control releases itself');
  assert.equal(page.elements['orders-reload'].getAttribute('aria-busy'), null);
  assert.equal(listLoads, 2, 'the reload refetches the list');
  assert.equal(detailLoads, 2, 'and re-reads the open detail, so a refresh cannot leave a stale state on screen');
  const reloaded = JSON.stringify(page.elements['orders-list'].children);
  assert.equal(reloaded.includes(t('dash.orders.state.delivered')), true, 'the row carries the new server state');
  assert.equal(reloaded.includes(t('dash.orders.state.shipped')), false, 'and no stale chip survives the reload');
  assert.equal(JSON.stringify(page.elements['order-detail'].children).includes(t('dash.orders.state.delivered')), true,
    'the open detail carries it too');
  assert.equal(page.elements['delivery-box'].hidden, true, 'a parcel dispatched since the form was last read cannot be edited');

  page.window.ZarbangAccountI18n.setLanguage('en');
  const english = JSON.stringify(page.elements['orders-list'].children);
  assert.equal(english.includes(t('dash.orders.state.delivered')), true, 'switching language re-renders the rows');
  assert.equal(english.includes(t('dash.orders.fact.shipped')), true, 'including the fact labels');
  const firstChip = page.elements['orders-list'].children[0].children[0].children[1].children[0];
  assert.equal(firstChip.textContent, t('dash.orders.state.delivered'), 'the leading chip is the state in the chosen language');
  assert.equal(/[\u0600-\u06FF]/.test(firstChip.textContent), false,
    'the English state chip carries no Persian text');
});

test('an erased delivery record is reported as erased and leaves no address on the screen', async () => {
  const detail = orderDetailPayload({
    order: orderFixture({ state: 'delivered', hasDelivery: false, deliveredAt: NOW - 2 * 3_600_000 }),
    delivery: null,
    erasure: { actor: 'owner', erasedAt: NOW - 3_600_000, deliveryRevision: 3 },
    events: []
  });
  const page = await runDashboard({ fetchImpl: fulfilmentFetch({
    '/api/customer/fulfilment/orders:GET': ok({ orders: [detail.order] }),
    '/api/customer/fulfilment/orders/ord-1:GET': ok(detail)
  }) });
  const t = page.window.ZarbangAccountI18n.t.bind(page.window.ZarbangAccountI18n);
  page.buttonsIn('orders-list').find((button) => button.textContent === t('dash.orders.open')).handlers.click();
  await flush();

  const flat = JSON.stringify(page.elements['order-detail'].children);
  const sentence = t('dash.orders.deliveryErased');
  assert.equal(sentence.includes('{at}'), true, 'the message is dated, not a bare label');
  assert.equal(flat.includes(sentence.split('{at}')[0]), true, 'the buyer is told the record was erased');
  assert.equal(flat.includes(sentence.split('{at}')[1]), true, 'and the sentence is rendered in full around the date');
  assert.match(JSON.stringify(page.elements['order-detail'].children), /\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}/,
    'the erasure instant is formatted, not printed as an epoch number');
  assert.equal(flat.includes('undefined'), false, 'the interpolation never leaks an unbound placeholder');
  for (const secret of [deliveryFixture().recipientName, deliveryFixture().phone, deliveryFixture().address, deliveryFixture().postalCode]) {
    assert.equal(flat.includes(secret), false, `an erased value must not survive on screen: ${secret}`);
  }
  assert.equal(flat.includes(t('dash.orders.deliveryFrozen')), false, 'erased is its own state, not "frozen"');
  assert.equal(flat.includes(t('dash.orders.deliveryMissing')), false, 'and not the "nothing recorded" wording either');
  assert.equal(page.buttonsIn('order-detail').some((button) => /dash\.orders\.|ذخیره|ویرایش|قفل/.test(button.textContent)), false,
    'an erased record offers no delivery action, not even a disabled one');
  assert.equal(page.elements['delivery-box'].hidden, true, 'the address form stays closed');

  page.window.ZarbangAccountI18n.setLanguage('en');
  const english = JSON.stringify(page.elements['order-detail'].children);
  assert.equal(english.includes('erased on'), true, 'the English message renders the same fact');
  assert.equal(/[\u0600-\u06FF]/.test(english.replace(/نگین شب|تیاک|شب دوم/g, '')), false, 'no Persian sentence survives the switch');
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
  // Keys are referenced two ways: written inline in a call, or held in a lookup map whose value the code passes to
  // t(). Both forms are scanned, so a state string typed into a map is checked just as hard as one typed into a call.
  const keyLike = /^[a-z][a-z0-9]*(?:\.[a-z0-9_]+)+$/;
  for (const [name, source] of [['account.js', accountSource], ['auth.js', authSource], ['dashboard.js', dashboardSource], ['i18n.js', i18nSource]]) {
    for (const match of source.matchAll(/'([^']+)'/g)) {
      if (!keyLike.test(match[1])) continue;
      assert.ok(dictionaryKeys.has(match[1]), name + ' references missing translation key ' + match[1]);
    }
  }
  const code = i18nSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/localStorage|sessionStorage|indexedDB|document\.cookie|innerHTML|outerHTML|document\.write|eval\(|new Function\(|\bfetch\(/.test(code), false,
    'the shared language layer stores nothing, renders no markup and makes no network request');
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/i.test(i18nSource), false);
});
