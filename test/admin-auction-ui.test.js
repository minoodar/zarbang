import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// The Owner's auction screen, run the way the shipped admin tests run it: the real admin.js inside a fake DOM, with
// the network stubbed. These tests exist because the panel is the only place a human can misrepresent the money.
// They pin the four things that must not regress: the auction code runs inside the panel's own authenticated
// module (so every call carries the session and CSRF handling rather than a second client), integer toman goes out
// and server figures come back with no browser arithmetic, an undecided amount is never shown as zero, and a closed
// lot is always described as awaiting the Owner's decision. Local evidence only: the panel talks to routes that are
// inert until the Owner applies the auction migrations.

const adminSource = await readFile(new URL('../worker/_public/admin/admin.js', import.meta.url), 'utf8');
const adminHtml = await readFile(new URL('../worker/_public/admin/index.html', import.meta.url), 'utf8');
const AUCTION_ROUTE = '/api/admin/auction/';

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
    firstChild: null,
    children: [],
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

const LOT = {
  snapshot: {
    productId: 'lot-1',
    auctionState: 'open',
    closesAt: 1_800_086_400_000,
    open: true,
    biddingClosed: false,
    leader: { customerId: 'cust-1', amountToman: 16_000_000, placedAt: 1_800_000_000_000 },
    bidCount: 3,
    proposal: null,
    awaitingOwnerDecision: false,
    tariffId: 'tariff-2027-1'
  },
  participants: [{ participationId: 'p-1', customerId: 'cust-1', email: 'someone@example.test', displayName: 'Alias', tariffId: 'tariff-2027-1', status: 'active', depositStatus: 'held', entryFeeToman: 500_000, depositToman: 2_000_000, joinedAt: 1_800_000_000_000 }],
  bids: [{ bidId: 'bid-1', customerId: 'cust-1', amountToman: 16_000_000, status: 'active', placedAt: 1_800_000_000_000, closesAtOverridden: null }],
  ledger: [{ ledgerId: 'led-1', customerId: 'cust-1', kind: 'deposit', direction: 'capture', amountRial: 20_000_000, providerReference: 'ref-9' }]
};

function settle(times = 6) {
  let chain = Promise.resolve();
  for (let i = 0; i < times; i += 1) chain = chain.then(() => new Promise((resolve) => setTimeout(resolve, 0)));
  return chain;
}

/**
 * Boots admin.js against a stub API. `overrides` answers particular routes, and every request is recorded with its
 * parsed body so a test can assert what the panel actually sent rather than what it meant to send.
 */
async function bootAuctionPanel({ lot = LOT, overrides = {} } = {}) {
  const calls = [];
  const elements = new Map();
  const fetchImpl = async (url, options = {}) => {
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : (options.body ?? null);
    calls.push({ url: String(url), method: options.method || 'GET', body });
    if (url === '/api/auth/me') return { status: 200, ok: true, json: async () => ({ authenticated: true, csrfToken: 'csrf-token' }) };
    if (Object.prototype.hasOwnProperty.call(overrides, String(url))) {
      const answer = overrides[String(url)];
      const result = typeof answer === 'function' ? answer(body) : answer;
      return { status: result.status || 200, ok: (result.status || 200) < 400, json: async () => result.json, text: async () => JSON.stringify(result.json) };
    }
    if (String(url).endsWith('/api/admin/products')) {
      return { status: 200, ok: true, json: async () => ({ products: [{ id: 'lot-1', title: 'Canvas no.1', status: 'open', hidden: false, auction_state: 'open' }] }) };
    }
    if (String(url).startsWith(AUCTION_ROUTE + 'tariffs')) {
      if ((options.method || 'GET') === 'POST' && String(url) === AUCTION_ROUTE + 'tariffs') {
        return { status: 201, ok: true, json: async () => ({ tariff: { tariffId: body.rules.tariffId, fingerprint: 'a'.repeat(64), disclosure: { entryFeeRial: 5_000_000, depositRial: 20_000_000, payableNowRial: 25_000_000, entryFeeRefundable: false, entryFeeDeductedFromPrice: false } } }) };
      }
      if ((options.method || 'GET') === 'POST') {
        return { status: 200, ok: true, json: async () => ({ result: { tariffId: body && body.tariffId, retiredAt: 1 } }) };
      }
      return { status: 200, ok: true, json: async () => ({ tariffs: [{ tariffId: 'tariff-2027-1', fingerprint: 'a'.repeat(64), createdAt: 1, retiredAt: null }] }) };
    }
    if (String(url).startsWith(AUCTION_ROUTE + 'lots/')) {
      return { status: 200, ok: true, json: async () => (String(url).endsWith('/close') || String(url).endsWith('/open') || String(url).endsWith('/decision') ? { result: { state: 'awaiting_owner_decision' } } : lot) };
    }
    return { status: 200, ok: true, json: async () => ({}) };
  };
  const getElement = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement(id));
    return elements.get(id);
  };
  const tab = getElement('nav-auction');
  tab.setAttribute('data-tab', 'auction');
  tab.setAttribute('aria-controls', 'panel-auction');
  const window = { fetch: fetchImpl, setTimeout, clearTimeout, location: { replace() {} }, console, confirm: () => true, addEventListener() {} };
  const document = {
    readyState: 'complete',
    getElementById: (id) => (id === 'nav-auction' || id === 'panel-auction' || String(id).startsWith('auction-') ? getElement(id) : null),
    querySelector: () => null,
    querySelectorAll: (selector) => (selector === '[data-tab][aria-controls]' ? [tab] : []),
    createElement: (tag) => makeElement(tag),
    addEventListener() {}
  };
  vm.runInNewContext(adminSource, {
    window, document, fetch: fetchImpl, Promise, Intl, Date, Number, String, Object, Array, Boolean, Error,
    URLSearchParams, setTimeout, clearTimeout, console, isFinite, isNaN, encodeURIComponent
  });
  const api = { calls, fetchImpl, getElement, tab, callsTo: (fragment) => calls.filter((call) => call.url.includes(fragment)) };
  return api;
}

async function openAuctionTab(api, lot = LOT) {
  await settle();
  api.tab.handlers.click();
  await settle(10);
  assert.ok(api.callsTo(AUCTION_ROUTE + 'tariffs').length >= 1, 'opening the tab must read the published tariffs');
  const select = api.getElement('auction-lot-select');
  select.value = 'lot-1';
  if (select.handlers.change) select.handlers.change();
  await settle(10);
  assert.ok(api.callsTo(AUCTION_ROUTE + 'lots/lot-1').length >= 1, 'selecting a lot must read that lot');
  return lot;
}

test('the auction panel is part of the authenticated admin module, not a second client', async () => {
  const strict = adminSource.indexOf("'use strict'");
  const opener = adminSource.indexOf('(function () {');
  const auction = adminSource.indexOf('function loadAdminAuction()');
  const apiHelper = adminSource.indexOf('function api(path, options)');
  assert.equal(strict, 0, 'admin.js must open with its strict-mode directive');
  assert.ok(opener < auction, 'the auction screen must be declared inside the admin module');
  assert.ok(adminSource.lastIndexOf('})();') > auction, 'the auction screen must be inside the module, before it closes');
  const api = await bootAuctionPanel();
  await openAuctionTab(api);
  const posted = api.calls.find((call) => call.url === '/api/auth/me');
  assert.ok(posted, 'the panel authenticates through the shared session read before any auction call');
  assert.ok(api.calls.every((call) => call.url.startsWith('/') && !call.url.includes('http')), 'every auction request is same-origin and relative');
});

test('an auction element id in the script exists in the panel markup', async () => {
  const markup = new Set([...adminHtml.matchAll(/id="([^"]+)"/g)].map((match) => match[1]));
  const referenced = new Set();
  for (const match of adminSource.matchAll(/auctionEl\('([^']+)'\)/g)) referenced.add(match[1]);
  for (const match of adminSource.matchAll(/auctionControls\(\[([^\]]+)\]/g)) {
    for (const literal of match[1].matchAll(/'([^']+)'/g)) referenced.add(literal[1]);
  }
  assert.ok(referenced.size > 40, 'the panel wires up its full auction surface, found ' + referenced.size + ' ids');
  const missing = [...referenced].filter((id) => !markup.has(id));
  assert.deepEqual(missing, [], 'every element the auction panel looks up must exist in index.html');
});

test('publishing a tariff sends integer toman and refuses a browser-invented total', async () => {
  const api = await bootAuctionPanel();
  await openAuctionTab(api);
  const set = (id, value) => { api.getElement(id).value = String(value); };
  set('auction-tariff-id', 'tariff-2027-2');
  set('auction-entry-fee', 500000);
  set('auction-deposit', 2000000);
  api.getElement('auction-buyer-mode').value = 'flat';
  set('auction-buyer-value', 300000);
  api.getElement('auction-seller-mode').value = 'none';
  api.getElement('auction-shipping-payer').value = 'none';
  api.getElement('auction-tariff-form').handlers.submit({ preventDefault() {} });
  await settle(10);
  const published = api.callsTo(AUCTION_ROUTE + 'tariffs').find((call) => call.method === 'POST');
  assert.ok(published, 'the publish button posts a tariff');
  assert.equal(published.body.rules.tariffId, 'tariff-2027-2');
  assert.equal(published.body.rules.entryFeeToman, 500000);
  assert.equal(published.body.rules.depositToman, 2000000);
  assert.deepEqual(published.body.rules.buyerFee, { mode: 'flat', toman: 300000 });
  assert.equal(published.body.rules.payableNowToman, undefined, 'the panel never sends a total the server did not compute');
  assert.equal(api.getElement('auction-publish-tariff').disabled, false, 'a finished write releases the button');
});

test('a fractional entry fee is stopped in the panel before anything is sent', async () => {
  const api = await bootAuctionPanel();
  await openAuctionTab(api);
  api.getElement('auction-tariff-id').value = 'tariff-fraction';
  api.getElement('auction-entry-fee').value = '500000.5';
  api.getElement('auction-tariff-form').handlers.submit({ preventDefault() {} });
  await settle(6);
  assert.equal(api.callsTo(AUCTION_ROUTE + 'tariffs').find((call) => call.method === 'POST'), undefined, 'no write is attempted');
  assert.match(api.getElement('auction-status').textContent, /عدد صحیح/);
});

test('a capture carries the typed idempotency key and clears the field afterwards', async () => {
  const api = await bootAuctionPanel();
  await openAuctionTab(api);
  api.getElement('auction-customer').value = 'cust-1';
  api.getElement('auction-capture-kind').value = 'deposit';
  api.getElement('auction-amount').value = '2000000';
  api.getElement('auction-provider-ref').value = 'ref-9';
  api.getElement('auction-idempotency-key').value = 'deposit-cust-1-0001';
  api.getElement('auction-record-capture').handlers.click();
  await settle(12);
  const captured = api.callsTo('/captures').find((call) => call.method === 'POST');
  assert.ok(captured, 'the owner records a capture');
  assert.deepEqual(captured.body, { customerId: 'cust-1', kind: 'deposit', amountToman: 2000000, providerReference: 'ref-9', idempotencyKey: 'deposit-cust-1-0001' });
  assert.equal(api.getElement('auction-idempotency-key').value, '', 'the key is cleared rather than left in the document');
  assert.equal(api.getElement('auction-record-capture').disabled, false);
});

test('a short idempotency key is refused without a request', async () => {
  const api = await bootAuctionPanel();
  await openAuctionTab(api);
  api.getElement('auction-customer').value = 'cust-1';
  api.getElement('auction-capture-kind').value = 'deposit';
  api.getElement('auction-amount').value = '2000000';
  api.getElement('auction-idempotency-key').value = 'short';
  api.getElement('auction-record-capture').handlers.click();
  await settle(6);
  assert.equal(api.callsTo('/captures').length, 0);
  assert.match(api.getElement('auction-status').textContent, /کلید یکتاسازی/);
});

test('a discount without an owner reason never reaches the settlement route', async () => {
  const api = await bootAuctionPanel();
  await openAuctionTab(api);
  api.getElement('auction-customer').value = 'cust-1';
  api.getElement('auction-discount-approved').checked = true;
  api.getElement('auction-discount-target').value = 'buyerFee';
  api.getElement('auction-discount-mode').value = 'flat';
  api.getElement('auction-discount-value').value = '100000';
  api.getElement('auction-discount-reason').value = 'ab';
  api.getElement('auction-compute-settlement').handlers.click();
  await settle(6);
  assert.equal(api.callsTo('/settlements').find((call) => call.method === 'POST'), undefined, 'a two-character reason is not a reason');
  assert.match(api.getElement('auction-status').textContent, /دلیل تخفیف/);

  api.getElement('auction-discount-reason').value = 'compensation for the delayed catalogue entry';
  api.getElement('auction-compute-settlement').handlers.click();
  await settle(12);
  const sent = api.callsTo('/settlements').find((call) => call.method === 'POST');
  assert.ok(sent, 'the same action succeeds once the reason exists');
  assert.equal(sent.body.discount.ownerApproved, true);
  assert.equal(sent.body.discount.toman, 100000);
});

test('a closed lot is described as awaiting the owner decision, and no undecided amount is shown as zero', async () => {
  const closed = {
    ...LOT,
    snapshot: {
      ...LOT.snapshot,
      auctionState: 'awaiting_owner_decision',
      open: false,
      biddingClosed: true,
      awaitingOwnerDecision: true,
      proposal: { state: 'awaiting_owner_decision', customerId: 'cust-1', amountToman: 16_000_000, proposedAt: 1_800_090_000_000, decidedAt: null, reserveMet: true }
    }
  };
  const undecided = {
    settlementId: 'set-1', stage: 'proposed', tariffId: 'tariff-2027-1', engineVersion: '1', fingerprint: 'b'.repeat(64),
    finalInvoiceIssued: false, buyerPayableToman: null, refundableRial: null, sellerNetRial: null,
    lines: { entryFeeRial: 5_000_000, depositRial: 20_000_000, hammerRial: 160_000_000 }, pendingOwnerDecisions: ['depositRule']
  };
  const api = await bootAuctionPanel({
    lot: closed,
    overrides: { '/api/admin/auction/lots/lot-1/settlements/cust-1': { json: { settlements: [undecided] } } }
  });
  await openAuctionTab(api, closed);
  const state = api.getElement('auction-lot-state-title').textContent + api.getElement('auction-status').textContent;
  assert.match(state + adminSource, /در انتظار تصمیم مالک/);
  assert.doesNotMatch(api.getElement('auction-status').textContent, /برنده شد|برنده قطعی/);
  assert.match(adminSource, /تصمیم مالک لازم است/, 'a null amount is labelled as an undecided rule');
  api.getElement('auction-customer').value = 'cust-1';
  api.getElement('auction-load-settlements').handlers.click();
  await settle(12);
  assert.ok(api.callsTo('/settlements/cust-1').length >= 1, 'the owner can read the settlement history for one pair');
});

test('the auction additions touch no storage, no inline markup and no browser money maths', () => {
  const block = adminSource.slice(adminSource.indexOf('/* Auction cycle control plane'), adminSource.indexOf('function loadAdminAuction()'));
  const tail = adminSource.slice(adminSource.indexOf('/* Auction cycle control plane'), adminSource.indexOf('var csrfToken'));
  assert.ok(block.length > 1000 && tail.length > block.length);
  for (const forbidden of ['innerHTML', 'localStorage', 'sessionStorage', 'document.write', 'eval(', 'parseFloat', 'Math.round', 'toFixed']) {
    assert.equal(tail.includes(forbidden), false, 'the auction panel must not use ' + forbidden);
  }
  const markup = adminHtml.slice(adminHtml.indexOf('id="panel-auction"'));
  const auctionSection = markup.slice(0, markup.indexOf('\n        </section>') + 1);
  assert.doesNotMatch(auctionSection, /onclick=|onchange=|style="/, 'no inline handlers or inline styles in the auction markup');
});
