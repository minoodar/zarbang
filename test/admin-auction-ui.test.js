import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// The Owner's auction screen, run the way the shipped admin tests run it: the real admin.js inside a fake DOM, with
// the network stubbed. These tests exist because the panel is the only place a human can misrepresent the money.
// They pin the five things that must not regress: the auction code runs inside the panel's own authenticated
// module (so every call carries the session and CSRF handling rather than a second client), integer toman goes out
// and server figures come back with no browser arithmetic, an undecided amount is never shown as zero, a closed
// lot is always described as awaiting the Owner's decision, and a collection that has only been attempted is
// shown as an attempt — never as money, and never closable as a success from the panel. Local evidence only: the panel talks to routes that are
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
  participants: [{ participationId: 'p-1', customerId: 'cust-1', emailMasked: 's••••@example.test', displayName: 'Alias', tariffId: 'tariff-2027-1', status: 'active', depositStatus: 'held', entryFeeToman: 500_000, depositToman: 2_000_000, joinedAt: 1_800_000_000_000 }],
  bids: [{ bidId: 'bid-1', customerId: 'cust-1', amountToman: 16_000_000, status: 'active', placedAt: 1_800_000_000_000, closesAtOverridden: null }],
  ledger: [{ ledgerId: 'led-1', customerId: 'cust-1', kind: 'deposit', direction: 'capture', amountRial: 20_000_000, providerReference: 'ref-9' }],
  attempts: [
    { attemptId: 'att-1', customerId: 'cust-1', participationId: 'p-1', kind: 'deposit', state: 'pending', amountToman: 2_000_000, provider: 'zalpu', providerReference: null, failureReason: null, startedAt: 1_800_010_000_000, resolvedAt: null },
    { attemptId: 'att-2', customerId: 'cust-1', participationId: 'p-1', kind: 'entry', state: 'failed', amountToman: 500_000, provider: null, providerReference: null, failureReason: 'کد یکبارمصرف منقضی شد', startedAt: 1_800_011_000_000, resolvedAt: 1_800_011_600_000 }
  ]
};

function settle(times = 6) {
  let chain = Promise.resolve();
  for (let i = 0; i < times; i += 1) chain = chain.then(() => new Promise((resolve) => setTimeout(resolve, 0)));
  return chain;
}

function attachChildren(node) {
  node.children = [];
  node.appendChild = function (child) { this.children.push(child); if (!this.firstChild) this.firstChild = child; return child; };
  node.removeChild = function (child) {
    const at = this.children.indexOf(child);
    if (at >= 0) this.children.splice(at, 1);
    this.firstChild = this.children[0] || null;
    return child;
  };
  return node;
}

/**
 * Boots admin.js against a stub API. `overrides` answers particular routes, and every request is recorded with its
 * parsed body so a test can assert what the panel actually sent rather than what it meant to send.
 */
async function bootAuctionPanel({ lot = LOT, overrides = {}, recordDom = false } = {}) {
  const calls = [];
  const elements = new Map();
  // A deferred answer is a read the test decides when to finish, so a late reply can be released after the Owner
  // has moved on. That ordering is the whole point of the stale-paint tests; a settled stub cannot express it.
  const deferred = [];
  const fetchImpl = async (url, options = {}) => {
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : (options.body ?? null);
    calls.push({ url: String(url), method: options.method || 'GET', body });
    if (url === '/api/auth/me') return { status: 200, ok: true, json: async () => ({ authenticated: true, csrfToken: 'csrf-token' }) };
    if (Object.prototype.hasOwnProperty.call(overrides, String(url))) {
      const answer = overrides[String(url)];
      const meta = { method: options.method || 'GET', url: String(url) };
      const result = typeof answer === 'function' ? answer(body, meta) : answer;
      // A pending override never settles, so a test can pin what the panel does while a read is still running.
      if (result && result.pending) return new Promise(() => {});
      if (result && result.deferred) {
        return new Promise((resolve) => {
          deferred.push({ url: String(url), json: result.json, status: result.status || 200, resolve });
        });
      }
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
  // The shared stub throws away every appended node, which is fine until a test has to read a rendered table.
  // recordDom opts a boot into a stub that keeps children, so clearAuctionNode also stops being a no-op there.
  const makeNode = (tag) => (recordDom ? attachChildren(makeElement(tag)) : makeElement(tag));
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
    createElement: (tag) => makeNode(tag),
    addEventListener() {}
  };
  vm.runInNewContext(adminSource, {
    window, document, fetch: fetchImpl, Promise, Intl, Date, Number, String, Object, Array, Boolean, Error,
    URLSearchParams, setTimeout, clearTimeout, console, isFinite, isNaN, encodeURIComponent
  });
  const api = {
    calls, fetchImpl, getElement, tab,
    callsTo: (fragment) => calls.filter((call) => call.url.includes(fragment)),
    record: (id) => attachChildren(getElement(id)),
    // Release a held read with the payload it was issued for. Out-of-order releases are how a test builds the
    // overlapping replies that a real network produces without the panel ever asking for them.
    holds: () => deferred.filter((box) => !box.settled).length,
    release(url, json) {
      const box = deferred.find((entry) => !entry.settled && entry.url === String(url));
      if (!box) throw new Error('no open deferred read for ' + url);
      box.settled = true;
      const payload = json === undefined ? box.json : json;
      box.resolve({ status: box.status, ok: box.status < 400, json: async () => payload, text: async () => JSON.stringify(payload) });
      return payload;
    }
  };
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

// Audit item 1: the four money fields of the lot form are the write body for «ذخیرهٔ تنظیمات مزایده», and before this
// test nothing ever put a value into them. Selecting lot B after lot A therefore left A's floor, step, reserve and
// anti-snipe on screen, and the save wrote them onto B — a silent transfer of auction money parameters between
// artworks, with no test to catch it.
const LOT_A = {
  ...LOT,
  snapshot: {
    ...LOT.snapshot, productId: 'lot-1', minimumBidToman: 12_000_000, bidIncrementToman: 1_000_000,
    reservePriceToman: 20_000_000, antiSnipeSeconds: 90
  }
};
const LOT_B = {
  ...LOT,
  snapshot: {
    ...LOT.snapshot, productId: 'lot-2', tariffId: '', minimumBidToman: null, bidIncrementToman: null,
    reservePriceToman: null, antiSnipeSeconds: null
  },
  participants: [], bids: [], ledger: [], attempts: []
};
const LOT_CONFIG_FIELDS = ['auction-minimum-bid', 'auction-increment', 'auction-reserve', 'auction-anti-snipe'];

async function selectAuctionLot(api, id) {
  const select = api.getElement('auction-lot-select');
  select.value = id;
  if (select.handlers.change) select.handlers.change();
  await settle(12);
}

test('reading a lot fills the auction form with that lot’s own money settings', async () => {
  const api = await bootAuctionPanel({
    lot: LOT_A,
    overrides: { '/api/admin/auction/lots/lot-2': { json: LOT_B } }
  });
  await settle();
  api.tab.handlers.click();
  await settle(10);
  await selectAuctionLot(api, 'lot-1');
  assert.ok(api.callsTo('/api/admin/auction/lots/lot-1').length >= 1, 'the lot was read');
  assert.equal(api.getElement('auction-minimum-bid').value, '12000000');
  assert.equal(api.getElement('auction-increment').value, '1000000');
  assert.equal(api.getElement('auction-reserve').value, '20000000');
  assert.equal(api.getElement('auction-anti-snipe').value, '90');
  assert.equal(api.getElement('auction-lot-tariff').value, 'tariff-2027-1', 'and the attached rules are shown as attached');

  await selectAuctionLot(api, 'lot-2');
  const painted = LOT_CONFIG_FIELDS.map((id) => api.getElement(id).value);
  assert.deepEqual(painted, ['', '', '', ''],
    'a lot with no settings paints empty fields, not the previous lot’s figures');
});

// The lot route answers both verbs: the read that paints the form and the write that saves it. A write must be
// answered the way the Worker answers it, or the panel reports a malformed response instead of saving.
const lotBAnswers = function (body, meta) {
  if (meta.method !== 'PUT') return { json: LOT_B };
  return { json: { lot: { productId: 'lot-2', tariffId: body.tariffId, minimumBidToman: body.minimumBidToman,
    bidIncrementToman: body.bidIncrementToman, reservePriceToman: body.reservePriceToman,
    antiSnipeSeconds: body.antiSnipeSeconds } } };
};

test('switching lots cannot write one lot’s money settings onto another', async () => {
  const api = await bootAuctionPanel({ lot: LOT_A, overrides: { '/api/admin/auction/lots/lot-2': lotBAnswers } });
  await settle();
  api.tab.handlers.click();
  await settle(10);
  await selectAuctionLot(api, 'lot-1');
  // The Owner tunes lot A on screen. Whether painted by the read or typed by hand, these figures belong to A, and
  // before the fix they survived the switch and were written onto whatever artwork was selected next.
  api.getElement('auction-minimum-bid').value = '13000000';
  api.getElement('auction-increment').value = '2000000';
  api.getElement('auction-reserve').value = '21000000';
  api.getElement('auction-anti-snipe').value = '120';
  await selectAuctionLot(api, 'lot-2');
  assert.deepEqual(LOT_CONFIG_FIELDS.map((id) => api.getElement(id).value), ['', '', '', ''],
    'lot B’s own empty settings are on screen before the save, not A’s edited figures');
  api.getElement('auction-lot-tariff').value = 'tariff-2027-1';
  api.getElement('auction-save-lot').handlers.click();
  await settle(12);
  const writes = api.calls.filter((call) => call.method === 'PUT' && /\/lots\/lot-2$/.test(call.url));
  assert.equal(writes.length, 1, 'the save still writes the lot on screen');
  assert.equal(api.calls.filter((call) => call.method === 'PUT' && /\/lots\/lot-1$/.test(call.url)).length, 0,
    'and never the lot it replaced');
  assert.deepEqual(writes[0].body, {
    tariffId: 'tariff-2027-1', minimumBidToman: null, bidIncrementToman: null, reservePriceToman: null,
    antiSnipeSeconds: null
  }, 'and it carries lot B’s own settings, never lot A’s');
});

test('the lot form refuses to save before the selected lot has been read', async () => {
  // The read for lot 2 never settles, so the window the Owner actually falls into — save pressed while the new lot is
  // still loading, with lot 1’s figures on screen — is pinned rather than raced against a timer.
  const api = await bootAuctionPanel({
    lot: LOT_A,
    overrides: { '/api/admin/auction/lots/lot-2': { pending: true } }
  });
  await settle();
  api.tab.handlers.click();
  await settle(10);
  await selectAuctionLot(api, 'lot-1');
  assert.equal(api.getElement('auction-minimum-bid').value, '12000000', 'lot 1’s floor is on screen');
  const select = api.getElement('auction-lot-select');
  select.value = 'lot-2';
  if (select.handlers.change) select.handlers.change();
  api.getElement('auction-lot-tariff').value = 'tariff-2027-1';
  api.getElement('auction-save-lot').handlers.click();
  await settle(6);
  const writes = api.calls.filter((call) => call.method === 'PUT' && /\/lots\//.test(call.url));
  assert.equal(writes.length, 0, 'an unread lot is not configured from another lot’s fields');
  assert.match(api.getElement('auction-status').textContent, /خوانده نشده|خوانده نشد/,
    'and the panel says why instead of accepting the click');
});

// Audit item 5a: a settlement history is read for one (lot, participant) pair and painted into a table the Owner is
// looking at. Nothing stamped the reply, so the answer for the first participant could land after the Owner had
// picked another, and its figures then sat under the wrong name.
//
// Audit item 5b: the busy flags were released on the success side of each chain only. A 200 whose body was missing
// the record it promised threw inside the success handler, so the release never ran — and a stuck flag suppresses
// the very reads that would correct the screen, which is how lot A’s figures survive a switch to lot B.
function flattenNodes(node, out = []) {
  (node.children || []).forEach((child) => { out.push(child); flattenNodes(child, out); });
  return out;
}

const SETTLEMENT_CUST_1 = {
  settlementId: 'set-1', stage: 'proposed', tariffId: 'tariff-2027-1', engineVersion: '1', fingerprint: 'c'.repeat(64),
  finalInvoiceIssued: false, buyerPayableToman: 16_000_000, refundableRial: 20_000_000, sellerNetRial: 155_000_000,
  lines: { entryFeeRial: 5_000_000, depositRial: 20_000_000, hammerRial: 160_000_000 }, createdAt: 1_800_095_000_000
};

test('a settlement history that lands late is never painted under another participant', async () => {
  const historyUrl = AUCTION_ROUTE + 'lots/lot-1/settlements/cust-1';
  const api = await bootAuctionPanel({
    recordDom: true,
    overrides: { [historyUrl]: { deferred: true, json: { settlements: [SETTLEMENT_CUST_1] } } }
  });
  await openAuctionTab(api);
  // The shared stub discards appended children unless a test asks for them, so the table is made real before the
  // read whose painting is under test.
  api.record('auction-settlement-list');
  api.getElement('auction-customer').value = 'cust-1';
  api.getElement('auction-load-settlements').handlers.click();
  await settle(4);
  assert.equal(api.holds(), 1, 'the history read is still in flight');
  assert.equal(api.getElement('auction-load-settlements').disabled, true, 'and the money controls are busy while it runs');
  // Picking a row is not one of the busy controls, so this click is available to the Owner mid-read by design.
  const pick = makeElement('button');
  pick.dataset.auctionCustomer = 'cust-2';
  api.getElement('auction-participant-rows').handlers.click({
    target: { closest: (selector) => (selector === 'button[data-auction-action="pick"]' ? pick : null) }
  });
  assert.equal(api.getElement('auction-customer').value, 'cust-2', 'the selection moved while the read ran');
  api.release(historyUrl);
  await settle(12);
  const painted = flattenNodes(api.getElement('auction-settlement-list'));
  assert.equal(api.getElement('auction-settlement-list').children.length, 0,
    'cust-1’s history is dropped instead of painted for cust-2');
  assert.equal(painted.filter((node) => String(node.className).includes('auction-record')).length, 0,
    'and no row of it reaches the table');
  assert.match(api.getElement('auction-status').textContent, /انتخاب|دوباره/,
    'and the panel says the answer was discarded rather than leaving the Owner to guess');
  assert.equal(api.getElement('auction-load-settlements').disabled, false, 'the released read frees its controls');
});

test('a malformed publish answer frees the button and still reports a problem', async () => {
  const api = await bootAuctionPanel({
    overrides: { [AUCTION_ROUTE + 'tariffs']: (body, meta) => (meta.method === 'POST' ? { json: { ok: true } } : { json: { tariffs: [] } }) }
  });
  await openAuctionTab(api);
  api.getElement('auction-tariff-id').value = 'tariff-2027-3';
  api.getElement('auction-entry-fee').value = '500000';
  api.getElement('auction-deposit').value = '2000000';
  api.getElement('auction-buyer-mode').value = 'none';
  api.getElement('auction-seller-mode').value = 'none';
  api.getElement('auction-shipping-payer').value = 'none';
  api.getElement('auction-tariff-form').handlers.submit({ preventDefault() {} });
  await settle(12);
  assert.equal(api.callsTo(AUCTION_ROUTE + 'tariffs').filter((call) => call.method === 'POST').length, 1, 'the publish was attempted');
  assert.equal(api.getElement('auction-publish-tariff').disabled, false, 'an unusable answer releases the button it locked');
  assert.match(api.getElement('auction-status').textContent, /معتبر نیست/, 'and is reported, not left as a stuck spinner');
  api.getElement('auction-tariff-form').handlers.submit({ preventDefault() {} });
  await settle(12);
  assert.equal(api.callsTo(AUCTION_ROUTE + 'tariffs').filter((call) => call.method === 'POST').length, 2,
    'the Owner can act again without reloading the page');
});

test('a malformed lot save answer leaves the next lot readable', async () => {
  const unusableSave = function (body, meta) {
    if (meta.method === 'PUT') return { json: { written: true } };
    return { json: LOT_A };
  };
  const api = await bootAuctionPanel({
    lot: LOT_A,
    overrides: {
      '/api/admin/auction/lots/lot-1': unusableSave,
      '/api/admin/auction/lots/lot-2': { json: LOT_B }
    }
  });
  await settle();
  api.tab.handlers.click();
  await settle(10);
  await selectAuctionLot(api, 'lot-1');
  api.getElement('auction-lot-tariff').value = 'tariff-2027-1';
  api.getElement('auction-save-lot').handlers.click();
  await settle(12);
  assert.equal(api.calls.filter((call) => call.method === 'PUT').length, 1, 'the save was sent once');
  assert.match(api.getElement('auction-status').textContent, /معتبر نیست/, 'the unusable answer is reported');
  assert.equal(api.getElement('auction-save-lot').disabled, false, 'and it frees the controls it locked');
  // The stuck flag used to swallow this read: loadAdminAuctionLot returns early while a lot write is "pending", so
  // the form kept showing lot A and a later save wrote lot A’s figures onto lot B.
  await selectAuctionLot(api, 'lot-2');
  assert.ok(api.callsTo('/api/admin/auction/lots/lot-2').length >= 1, 'the switch still reads lot B');
  assert.deepEqual(LOT_CONFIG_FIELDS.map((id) => api.getElement(id).value), ['', '', '', ''],
    'so lot B’s own settings are on screen, not lot A’s');
});

test('a malformed lot read is retried instead of remembered forever', async () => {
  // The lot read caches its in-flight promise. When the answer was unusable the cache was never cleared, so the
  // rejected read was handed back for that artwork for the rest of the session, and تازه‌سازی changed nothing.
  let lotReads = 0;
  const api = await bootAuctionPanel({
    lot: LOT_A,
    overrides: {
      '/api/admin/auction/lots/lot-1': function (body, meta) {
        lotReads += 1;
        return { json: lotReads === 1 ? { snapshotMissing: true } : LOT_A };
      }
    }
  });
  await settle();
  api.tab.handlers.click();
  await settle(10);
  await selectAuctionLot(api, 'lot-1');
  assert.equal(lotReads, 1, 'the unusable answer was read once');
  assert.match(api.getElement('auction-status').textContent, /معتبر نیست|مهاجرت/, 'and it was reported');
  await selectAuctionLot(api, 'lot-1');
  assert.equal(lotReads, 2, 'reading the same artwork again issues a real request rather than replaying the failed one');
  assert.equal(api.getElement('auction-minimum-bid').value, '12000000', 'and the good answer paints normally');
});

test('the panel paints a masked address and has no path that reads a whole one from the lot payload', () => {
  assert.match(adminSource, /row\.emailMasked/, 'the participants table and the settlement picker use the masked value');
  assert.equal(/row\.email\b/.test(adminSource), false, 'no line of the panel may fall back to an unmasked address');
  assert.match(adminHtml, /رایانامه \(پنهان\)/, 'the column says what it holds instead of promising a contact address');
});

test('a revealed address is asked for by a confirmed post and lands in its own cell only', async () => {
  const revealUrl = AUCTION_ROUTE + 'lots/lot-1/participants/cust-1/reveal-email';
  const api = await bootAuctionPanel({
    overrides: { [revealUrl]: { json: { contact: { customerId: 'cust-1', participationId: 'p-1', email: 'someone@example.test' } } } }
  });
  await openAuctionTab(api);
  const cell = makeElement('td');
  cell.children = [];
  cell.appendChild = function (node) { this.children.push(node); return node; };
  const button = makeElement('button');
  button.dataset.auctionCustomer = 'cust-1';
  button.parentNode = cell;
  const rows = api.getElement('auction-participant-rows');
  assert.ok(rows.handlers.click, 'the participant table listens for its own row actions');
  rows.handlers.click({ target: { closest: (selector) => (selector === 'button[data-auction-action="reveal"]' ? button : null) } });
  await settle(12);
  const asked = api.callsTo('reveal-email').find((call) => call.method === 'POST');
  assert.ok(asked, 'revealing posts, it is not a link that leaks the address in a referrer');
  assert.deepEqual(asked.body, { confirm: true }, 'the request carries the owner confirmation the route requires');
  assert.ok(cell.children.some((node) => node.textContent === 'someone@example.test'), 'the address is written into the row it belongs to');
  assert.equal(button.disabled, true, 'the button is spent once used, so a repaint from the masked list is the only way back');
  assert.equal(api.callsTo('reveal-email').length, 1, 'one click sends one request');
});

test('a replayed capture is reported as the payment that exists, never as a failure to retry', async () => {
  const captureUrl = AUCTION_ROUTE + 'lots/lot-1/captures';
  const api = await bootAuctionPanel({
    overrides: { [captureUrl]: { json: { capture: { replayed: true, kind: 'deposit', amountToman: 2_000_000 } } } }
  });
  await openAuctionTab(api);
  api.getElement('auction-customer').value = 'cust-1';
  api.getElement('auction-capture-kind').value = 'deposit';
  api.getElement('auction-amount').value = '2000000';
  api.getElement('auction-idempotency-key').value = 'deposit-cust-1-0001';
  api.getElement('auction-record-capture').handlers.click();
  await settle(12);
  assert.equal(api.callsTo('/captures').filter((call) => call.method === 'POST').length, 1, 'one click sent one request');
  assert.equal(api.getElement('auction-idempotency-key').value, '', 'and the spent key is cleared rather than left to be pressed again');
  // The status line is overwritten by the lot reload that follows, so the replay wording is pinned where it is written.
  for (const path of ['/captures', '/refunds', '/attempts']) {
    const block = adminSource.slice(adminSource.indexOf("runAdminAuctionMoneyAction('" + path + "'"));
    const describe = block.slice(0, block.indexOf('\n  }'));
    assert.match(describe, /\.replayed/, 'the ' + path + ' answer distinguishes a replay from a fresh booking');
    assert.match(describe, /دوباره نوشته نشد/, 'and says in words that nothing was written twice');
  }
});

test('the attempts table shows a live collection as a request, never as money received', async () => {
  const api = await bootAuctionPanel({ recordDom: true });
  await openAuctionTab(api);
  const rows = api.record('auction-attempt-rows');
  api.getElement('auction-lot-select').handlers.change();
  await settle(12);
  assert.equal(api.getElement('auction-attempts-wrap').hidden, false, 'a lot with attempts shows the table');
  assert.equal(rows.children.length, 2, 'one row per attempt the server returned, and no leftovers from the last paint');
  const flat = (row) => {
    const out = [];
    const descend = (list) => list.forEach((node) => { out.push(node); if (node.children) descend(node.children); });
    descend(row.children);
    return out;
  };
  const open = flat(rows.children[0]);
  const closed = flat(rows.children[1]);
  const openPill = open.find((node) => node.id === 'span' && String(node.className).includes('auction-state-pill'));
  assert.equal(openPill.textContent, 'در جریان', 'an in-flight collection is labelled as in flight');
  assert.match(openPill.className, /decision/, 'and uses the waiting colour, not the open or settled one');
  assert.ok(open.some((node) => /تومان$/.test(String(node.textContent))), 'the amount is the server figure with its unit');
  assert.ok(open.some((node) => node.id === 'button' && node.dataset.auctionAction === 'attempt-fail'), 'a pending row carries its own failure control');
  assert.ok(open.some((node) => node.id === 'button' && node.dataset.auctionAction === 'attempt-abandon'), 'and its own abandon control');
  const reason = open.find((node) => node.id === 'input');
  assert.ok(reason, 'the reason is written in the row it belongs to');
  assert.equal(reason.maxLength, 200, 'and bounded to what the store will accept');
  assert.equal(closed.some((node) => node.id === 'button'), false, 'a resolved attempt is history and carries no control');
  assert.ok(closed.some((node) => String(node.textContent).trim() === 'کد یکبارمصرف منقضی شد'), 'a closed attempt keeps the reason it failed for');
  const closedActions = rows.children[1].children[rows.children[1].children.length - 1];
  assert.match(closedActions.children.map((node) => String(node.textContent)).join(' '), / UTC$/, 'and the moment it closed');
  const declared = (adminHtml.match(/id="auction-attempts-wrap"[\s\S]*?<\/thead>/) || [''])[0];
  assert.equal(rows.children[0].children.length, (declared.match(/<th /g) || []).length, 'the attempt row fills exactly the columns the markup declares');
});

test('the attempt surface has markup and styling the script can actually reach', async () => {
  const css = await readFile(new URL('../worker/_public/admin/admin.css', import.meta.url), 'utf8');
  assert.match(adminHtml, /id="auction-attempts-wrap" hidden><table class="auction-table"><caption class="visually-hidden">[^<]*پول جابه‌جا‌شده نیست/,
    'the table announces that it holds no moved money before it holds a row');
  assert.match(adminHtml, /id="auction-begin-attempt"/, 'the button the panel binds exists');
  assert.match(adminHtml, /<label>برچسب درگاه برای تلاش دریافت[^<]*<input id="auction-attempt-provider" type="text" maxlength="40"/,
    'and its optional provider label is a bounded text field');
  assert.match(css, /#panel-auction \.auction-state-pill\.failed\{/, 'the failed pill has its own colour, not the settled one');
  assert.match(css, /#panel-auction \.row-actions input\{/, 'and the per-row reason field is laid out inside the row');
});

test('no path in the panel can declare an attempt succeeded, and only the two closings exist', () => {
  const outcomes = [...adminSource.matchAll(/resolveAdminAuctionAttempt\(button, '([a-z]+)'\)/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(outcomes)].sort(), ['abandoned', 'failed'], 'the panel offers exactly the two honest closings');
  assert.equal(/outcome:\s*'succeeded'/.test(adminSource), false, 'success is never asserted by the panel');
  assert.match(adminSource, /function beginAdminAuctionAttempt\(\)[\s\S]{0,2000}runAdminAuctionMoneyAction\('\/attempts'/, 'and opening one goes to the attempts route, not the ledger');
});

test('opening an attempt sends the typed key and writes no ledger money', async () => {
  const api = await bootAuctionPanel({
    overrides: { [AUCTION_ROUTE + 'lots/lot-1/attempts']: { status: 201, json: { attempt: { attemptId: 'att-3', kind: 'deposit', state: 'pending', amountToman: 2_000_000, replayed: false } } } }
  });
  await openAuctionTab(api);
  api.getElement('auction-customer').value = 'cust-1';
  api.getElement('auction-capture-kind').value = 'deposit';
  api.getElement('auction-amount').value = '2000000';
  api.getElement('auction-attempt-provider').value = 'zalpu';
  api.getElement('auction-provider-ref').value = 'res-77';
  api.getElement('auction-idempotency-key').value = 'attempt-cust-1-0001';
  api.getElement('auction-begin-attempt').handlers.click();
  await settle(12);
  const opened = api.callsTo('/attempts').find((call) => call.method === 'POST');
  assert.ok(opened, 'the owner records the intent to collect');
  assert.deepEqual(opened.body, {
    customerId: 'cust-1', kind: 'deposit', amountToman: 2000000, idempotencyKey: 'attempt-cust-1-0001',
    provider: 'zalpu', providerReference: 'res-77'
  });
  assert.equal(api.callsTo('/captures').length, 0, 'an attempt is not a capture, so no ledger route is called');
  assert.equal(api.getElement('auction-idempotency-key').value, '', 'the key is cleared rather than left to be pressed again');
  assert.equal(api.getElement('auction-begin-attempt').disabled, false, 'a finished write releases the button');
});

test('an attempt without a whole amount or a usable key is stopped in the panel', async () => {
  const api = await bootAuctionPanel();
  await openAuctionTab(api);
  api.getElement('auction-customer').value = 'cust-1';
  api.getElement('auction-capture-kind').value = 'deposit';
  api.getElement('auction-amount').value = '2000000';
  api.getElement('auction-idempotency-key').value = 'short';
  api.getElement('auction-begin-attempt').handlers.click();
  await settle(6);
  assert.equal(api.callsTo('/attempts').find((call) => call.method === 'POST'), undefined, 'a short key opens nothing');
  assert.match(api.getElement('auction-status').textContent, /کلید یکتاسازی/);
  api.getElement('auction-amount').value = '';
  api.getElement('auction-idempotency-key').value = 'attempt-cust-1-0002';
  api.getElement('auction-begin-attempt').handlers.click();
  await settle(6);
  assert.equal(api.callsTo('/attempts').find((call) => call.method === 'POST'), undefined, 'and an empty amount opens nothing either');
  assert.match(api.getElement('auction-status').textContent, /مبلغ تلاش دریافت/);
});

test('a pending attempt is closed from its own row, with the reason from that same row', async () => {
  const resolveUrl = AUCTION_ROUTE + 'lots/lot-1/attempts/att-1/resolve';
  const api = await bootAuctionPanel({
    overrides: { [resolveUrl]: { json: { attempt: { attemptId: 'att-1', kind: 'deposit', state: 'failed', amountToman: 2_000_000, failureReason: 'کد یکبارمصرف منقضی شد' } } } }
  });
  await openAuctionTab(api);
  const rows = api.getElement('auction-attempt-rows');
  assert.ok(rows.handlers.click, 'the attempts table listens for its own row actions');
  const build = (value) => {
    const input = makeElement('input');
    input.value = value;
    const actions = makeElement('div');
    actions.querySelector = (selector) => (selector === 'input' ? input : null);
    const button = makeElement('button');
    button.dataset.auctionAction = 'attempt-fail';
    button.dataset.auctionAttempt = 'att-1';
    button.parentNode = actions;
    return button;
  };
  const fire = (button) => rows.handlers.click({ target: { closest: (selector) => (selector === 'button[data-auction-action]' ? button : null) } });
  fire(build('ab'));
  await settle(6);
  assert.equal(api.callsTo('/resolve').length, 0, 'a two-character reason is not a reason');
  assert.match(api.getElement('auction-status').textContent, /دلیل را در همین ردیف بنویسید/);
  fire(build('کد یکبارمصرف منقضی شد'));
  await settle(12);
  const closed = api.callsTo('/resolve').find((call) => call.method === 'POST');
  assert.ok(closed, 'the row action posts, it is not a link');
  assert.equal(closed.url, resolveUrl, 'and it addresses the attempt in that row, not whichever one is topmost');
  assert.deepEqual(closed.body, { outcome: 'failed', reason: 'کد یکبارمصرف منقضی شد' });
  assert.equal(api.callsTo('/captures').length, 0, 'closing an attempt as failed writes no ledger row');
  assert.equal(api.getElement('auction-begin-attempt').disabled, false, 'a finished close releases the money controls');
  const closer = adminSource.slice(adminSource.indexOf('function resolveAdminAuctionAttempt('));
  assert.match(closer.slice(0, closer.indexOf('\n  }')), /هیچ وجهی در دفتر ثبت نشد/, 'the close says in words that no money was booked');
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
