'use strict';
// Zarbang account dashboard. Reads the profile and session list through the existing GET endpoints and mutates
// only through POST + X-CSRF-Token, so the Origin/CSRF guards stay the only path to a state change. The session
// cookie is HttpOnly and is never copied into script-visible storage, and every node is built with
// createElement/textContent so no server or user string is ever parsed as markup.
(function () {
  var I18n = window.ZarbangAccountI18n;
  var csrfToken = '';
  var busy = false;
  var currentMe = null;
  var currentSessions = null;
  var lastError = null;
  var busyButtons = [];
  var $ = function (id) { return document.getElementById(id); };
  var FA_DIGITS = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];

  function isFa() { return I18n.getLanguage() === 'fa'; }
  function toFa(value) { return String(value).replace(/[0-9]/g, function (d) { return FA_DIGITS[Number(d)]; }); }
  function localNumber(value) { return isFa() ? toFa(value) : String(value); }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function stamp(value) {
    if (!value) return '—';
    var d = new Date(Number(value));
    if (isNaN(d.getTime())) return '—';
    return d.getFullYear() + '/' + pad(d.getMonth() + 1) + '/' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  function relTime(value) {
    var ts = Number(value);
    if (!ts) return I18n.t('dash.rel.none');
    var mins = Math.floor((Date.now() - ts) / 60000);
    if (mins < 1) return I18n.t('dash.rel.moment');
    if (mins < 60) return I18n.t('dash.rel.minutes', { n: localNumber(mins) });
    var hours = Math.floor(mins / 60);
    if (hours < 24) return I18n.t('dash.rel.hours', { n: localNumber(hours) });
    var days = Math.floor(hours / 24);
    if (days === 1) return I18n.t('dash.rel.yesterday');
    return I18n.t('dash.rel.days', { n: localNumber(days) });
  }

  var MESSAGES = {
    400: 'dash.error.400',
    401: 'dash.error.401',
    403: 'dash.error.403',
    404: 'dash.error.404',
    429: 'dash.error.429',
    default: 'dash.error.default'
  };
  function renderError() {
    var node = $('dash-error');
    if (!node) return;
    if (!lastError) { node.hidden = true; return; }
    var key = MESSAGES[lastError && lastError.status] || MESSAGES.default;
    node.textContent = I18n.t(key);
    node.hidden = false;
  }
  function showError(error) {
    lastError = error || {};
    renderError();
  }
  function markBusy(button, value, labelKey) {
    button.disabled = value;
    button.textContent = I18n.t(value ? 'common.busy' : labelKey);
    if (value) button.setAttribute('aria-busy', 'true'); else button.removeAttribute('aria-busy');
    var index = busyButtons.indexOf(button);
    if (value && index === -1) busyButtons.push(button);
    if (!value && index !== -1) busyButtons.splice(index, 1);
  }
  function renderBusyButtons() {
    for (var i = 0; i < busyButtons.length; i += 1) busyButtons[i].textContent = I18n.t('common.busy');
  }
  function enable(id, value) {
    var node = $(id);
    if (node) node.disabled = !value;
  }

  function request(path, options) {
    return fetch(path, options).then(function (response) {
      if (!response.ok) {
        return response.json().catch(function () { return {}; }).then(function () {
          var e = new Error('request'); e.status = response.status; throw e;
        });
      }
      return response.json();
    });
  }
  function get(path) { return request(path, { method: 'GET', credentials: 'same-origin' }); }
  function csrf() {
    return get('/api/customer/csrf').then(function (data) { csrfToken = data.csrfToken; });
  }
  function send(method, path, body) {
    return request(path, {
      method: method,
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify(body || {})
    });
  }
  function post(path, body) { return send('POST', path, body); }
  // One mutation at a time is the point of the shared `busy` flag, but the flag alone is what used to strand a
  // button: a click marked itself busy first, then mutate() refused the work and never unwound it. Now the caller
  // hands over start/settle hooks and mutate owns both, so a control is only ever armed when its own request
  // actually runs, and it is always released once that request settles — success, HTTP error, a rejected fetch,
  // or a failure while fetching the CSRF token. A click ignored because another mutation is in flight leaves the
  // control untouched rather than stuck on the busy label. `controls.fail` runs before the page banner is written,
  // and returning true from it means the caller stated the reason in its own region instead.
  function mutate(path, body, done, controls) { return mutateWith('POST', path, body, done, controls); }
  // The fulfilment surface writes delivery details with PUT, so the same single-flight discipline has to cover a
  // second verb rather than grow a parallel copy of it.
  function mutateWith(method, path, body, done, controls) {
    if (busy) return Promise.resolve(false);
    busy = true;
    lastError = null;
    $('dash-error').hidden = true;
    if (controls && controls.start) controls.start();
    return csrf().then(function () { return send(method, path, body); }).then(done).catch(function (error) {
      // A caller that states its own reason in its own region (the bid box) returns true here and keeps the
      // page-level banner for everything else.
      if (!controls || !controls.fail || controls.fail(error) !== true) showError(error);
    }).then(function () {
      busy = false;
      if (controls && controls.settle) controls.settle();
      return true;
    }, function (error) {
      // settle must run even if done()/showError() themselves throw, or the control is stuck again.
      busy = false;
      if (controls && controls.settle) controls.settle();
      if (typeof console !== 'undefined' && console.error) console.error('zarbang: dashboard mutation failed', error && error.status);
      return false;
    });
  }

  function text(className, value, tag) {
    var node = document.createElement(tag || 'span');
    if (className) node.className = className;
    node.textContent = value;
    return node;
  }

  function renderSessions(sessions) {
    var list = $('sessions-list');
    while (list.firstChild) list.removeChild(list.firstChild);
    $('sessions-empty').hidden = sessions.length > 0;

    sessions.forEach(function (session) {
      var item = document.createElement('li');
      item.className = session.current ? 'session is-current' : 'session';

      var meta = text('session-meta', '', 'div');
      meta.appendChild(text('session-title', I18n.t(session.current ? 'dash.session.currentTitle' : 'dash.session.otherTitle')));
      // Timestamps are LTR islands inside a Persian sentence; without isolation the bidi algorithm reorders them.
      var sub = text('session-sub', '');
      sub.appendChild(document.createTextNode(I18n.t('dash.session.created') + ' '));
      sub.appendChild(text('mono', stamp(session.createdAt)));
      sub.appendChild(document.createTextNode(' · ' + I18n.t('dash.session.lastSeen') + ' ' + relTime(session.lastSeenAt) + ' · ' + I18n.t('dash.session.expires') + ' '));
      sub.appendChild(text('mono', stamp(session.expiresAt)));
      meta.appendChild(sub);
      item.appendChild(meta);

      var actions = text('session-actions', '', 'div');
      if (session.current) {
        var chip = text('chip ok', I18n.t('dash.session.currentChip'));
        actions.appendChild(chip);
      } else {
        var button = document.createElement('button');
        button.type = 'button';
        button.className = 'button narrow';
        button.textContent = I18n.t('dash.session.revoke');
        button.addEventListener('click', function () {
          mutate('/api/customer/sessions/revoke', { sessionId: session.id }, function () { loadSessions(); }, {
            start: function () { markBusy(button, true, 'dash.session.revoke'); },
            // Revoke rebuilds the list on success, which replaces this node entirely. On any failure the row is
            // still the live one, so the label and the disabled flag have to come back or the customer can never
            // retry without reloading the page.
            settle: function () { markBusy(button, false, 'dash.session.revoke'); }
          });
        });
        actions.appendChild(button);
      }
      item.appendChild(actions);
      list.appendChild(item);
    });
  }

  function loadSessions() {
    return get('/api/customer/sessions').then(function (data) {
      currentSessions = (data && data.sessions) || [];
      renderSessions(currentSessions);
    }).catch(function (error) {
      if (error && error.status === 401) return showGate();
      showError(error);
    });
  }

  // --- auctions ----------------------------------------------------------------------------
  //
  // The dashboard is the only place a customer can enter a lot or bid, because those routes require the session.
  // Both lists answer 404 while the customer flags are unset, which is the account working correctly rather than a
  // fault, so the panel stays hidden instead of showing a customer an empty auction they cannot act on. Every
  // amount below is written from the server payload as-is: the page never divides, multiplies or rounds money, and
  // never renders a string that came from the API body.
  var currentLots = null;
  var currentPositions = null;
  var detail = null;
  var bidTarget = null;
  var pendingBidKey = '';
  var auctionLoading = false;
  var intentSeq = 0;

  var AUCTION_STATE_KEYS = {
    draft: 'dash.auction.state.draft',
    scheduled: 'dash.auction.state.scheduled',
    open: 'dash.auction.state.open',
    closed: 'dash.auction.state.closed',
    awaiting_owner_decision: 'dash.auction.state.decision',
    confirmed: 'dash.auction.state.confirmed',
    rejected: 'dash.auction.state.rejected',
    cancelled: 'dash.auction.state.cancelled',
    defaulted: 'dash.auction.state.defaulted',
    // The settlement stage shares most of its words with the lot state machine and adds three of its own, so both
    // vocabularies run through this one map and no server enum reaches the page as raw text.
    'pre-entry': 'dash.auction.state.preEntry',
    proposed: 'dash.auction.state.proposed',
    'not-winner': 'dash.auction.state.notWinner'
  };
  var PART_KEYS = {
    pending: 'dash.auction.part.pending',
    active: 'dash.auction.part.active',
    withdrawn: 'dash.auction.part.withdrawn',
    disqualified: 'dash.auction.part.disqualified'
  };
  var DEPOSIT_KEYS = {
    none: 'dash.auction.dep.none',
    held: 'dash.auction.dep.held',
    credited: 'dash.auction.dep.credited',
    refunded: 'dash.auction.dep.refunded',
    capture_pending: 'dash.auction.dep.capture_pending'
  };
  var SHIP_KEYS = {
    buyer: 'dash.auction.shippingBuyer',
    seller: 'dash.auction.shippingSeller',
    none: 'dash.auction.shippingNone'
  };

  // An idempotency key has to be unique per intent and stable across a retry of that intent, so a per-page nonce
  // with a counter is enough — it carries no secret and is never reused for a different action.
  function newIntentKey() {
    intentSeq += 1;
    return 'dash-' + Date.now().toString(36) + '-' + intentSeq + '-' + String(Math.random()).slice(2, 10);
  }

  function el(tag, className, value) { return text(className, value == null ? '' : value, tag); }
  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
    return node;
  }
  function setNotice(value) {
    var node = $('auction-note');
    node.textContent = value || '';
    node.hidden = !value;
  }
  function money(value) {
    if (value == null || !Number.isFinite(Number(value))) return '—';
    var grouped = String(Math.round(Number(value))).replace(/\B(?=(\d{3})+(?!\d))/g, isFa() ? '٬' : ',');
    return localNumber(grouped) + I18n.t('dash.money.toman');
  }
  function moneyNode(value) { return el('bdi', 'mono', money(value)); }
  // Basis points become text, never a float division a customer could read as an exact promise.
  function rateText(bps) {
    var value = Number(bps);
    if (!Number.isFinite(value) || value < 0) return '—';
    return localNumber(value % 100 === 0 ? String(value / 100) : (value / 100).toFixed(2).replace(/0$/, ''));
  }
  function stateText(state) { return I18n.t(AUCTION_STATE_KEYS[state] || 'dash.auction.state.unknown'); }
  function partText(state) { return state ? I18n.t(PART_KEYS[state] || 'dash.auction.state.unknown') : '—'; }
  function depositText(state) { return state ? I18n.t(DEPOSIT_KEYS[state] || 'dash.auction.state.unknown') : '—'; }

  function factRows(rows) {
    var list = el('dl', 'facts lot-facts');
    rows.forEach(function (row) {
      var pair = el('div');
      pair.appendChild(el('dt', null, I18n.t(row[0])));
      var value = el('dd');
      value.appendChild(row[1]);
      pair.appendChild(value);
      list.appendChild(pair);
    });
    return list;
  }
  function actionButton(labelKey, onClick, disabled) {
    var node = el('button', 'button narrow');
    node.type = 'button';
    node.textContent = I18n.t(labelKey);
    node.disabled = Boolean(disabled);
    node.addEventListener('click', function (event) { onClick(event, node); });
    return node;
  }
  // Titles and references come from stored content, so each carries dir="auto" to keep a mixed-script value from
  // reordering the Persian sentence around it.
  function isolated(node) {
    node.setAttribute('dir', 'auto');
    return node;
  }
  function lotTitle(name, fallback) {
    return isolated(el('h4', 'lot-title', name || fallback));
  }
  function chips(entries) {
    var row = el('div', 'lot-chips');
    entries.forEach(function (entry) {
      if (!entry) return;
      row.appendChild(el('span', 'chip' + (entry[1] ? ' ' + entry[1] : ''), entry[0]));
    });
    return row;
  }
  function findLot(productId) {
    var pool = (currentLots || []).concat(currentPositions || []);
    for (var i = 0; i < pool.length; i += 1) if (pool[i].productId === productId) return pool[i];
    return null;
  }

  function auctionRow(entry) {
    var item = el('li', 'lot' + (entry.isLeader ? ' is-leading' : ''));
    var main = el('div', 'lot-main');
    main.appendChild(lotTitle(entry.title, entry.productId));
    var marks = [[stateText(entry.auctionState), entry.auctionState === 'open' ? 'ok' : '']];
    if (entry.isLeader) marks.push([I18n.t('dash.auction.leading'), 'gold']);
    if (entry.participationStatus === 'pending') marks.push([I18n.t('dash.auction.pendingDeposit'), '']);
    if (entry.awaitingOwnerDecision) marks.push([stateText('awaiting_owner_decision'), 'gold']);
    main.appendChild(chips(marks));
    var rows = [
      ['dash.auction.fact.min', moneyNode(entry.minimumBidToman)],
      ['dash.auction.fact.top', moneyNode(entry.topBidToman)],
      ['dash.auction.fact.bids', el('bdi', 'mono', localNumber(entry.bidCount || 0))],
      ['dash.auction.fact.closes', el('bdi', 'mono', stamp(entry.closesAt))]
    ];
    if (entry.entryFeePaidToman != null) rows.push(['dash.auction.fact.entry', moneyNode(entry.entryFeePaidToman)]);
    if (entry.depositHeldToman != null) rows.push(['dash.auction.fact.deposit', moneyNode(entry.depositHeldToman)]);
    main.appendChild(factRows(rows));
    item.appendChild(main);

    var actions = el('div', 'lot-actions');
    actions.appendChild(actionButton('dash.auction.detail', function () { openDetail(entry.productId); }));
    if (!entry.joined && entry.participationStatus == null && entry.auctionState === 'open') {
      actions.appendChild(actionButton('dash.auction.join', function (event, button) { joinLot(entry, button); }));
    } else if (entry.participationStatus === 'active' && entry.auctionState === 'open') {
      actions.appendChild(actionButton('dash.auction.bid', function () { openBid(entry); }));
    }
    item.appendChild(actions);
    return item;
  }

  function renderLots() {
    var list = clear($('auction-lots'));
    var lots = currentLots || [];
    lots.forEach(function (lot) { list.appendChild(auctionRow(lot)); });
    $('auction-lots-empty').hidden = lots.length > 0;
  }
  function renderPositionRows() {
    var list = clear($('auction-positions'));
    var positions = currentPositions || [];
    positions.forEach(function (position) { list.appendChild(auctionRow(position)); });
    $('auction-positions-empty').hidden = positions.length > 0;
  }

  function disclosureLines(payload) {
    var d = payload.disclosure;
    if (!d) return null;
    var rows = [
      ['dash.auction.entryFee', moneyNode(d.entryFeeToman), I18n.t('dash.auction.entryFeeNote')],
      ['dash.auction.deposit', moneyNode(d.depositToman), I18n.t('dash.auction.depositNote')]
    ];
    var fee = d.buyerFee || {};
    var feeNode = fee.mode === 'percent'
      ? el('span', null, I18n.t('dash.auction.buyerFeePercent', { rate: rateText(fee.rateBps) }))
      : moneyNode(fee.amountToman);
    rows.push(['dash.auction.buyerFee', feeNode, '']);
    // The payer is stated with the amount the Owner published, and the estimate note keeps the difference between
    // an estimate and a confirmed shipping charge visible, because only the confirmed figure ever reaches an invoice.
    var shipNode = el('span', null, I18n.t(SHIP_KEYS[d.shippingPayer] || SHIP_KEYS.none) + ' · ' + money(d.shippingEstimateToman));
    rows.push(['dash.auction.shipping', shipNode,
      d.shippingConfirmed ? '' : I18n.t('dash.auction.shippingEstimate')]);
    rows.push(['dash.auction.payableNow', moneyNode(d.payableNowToman), '']);
    var block = el('div', 'fee-lines');
    block.appendChild(el('h5', 'detail-sub', I18n.t('dash.auction.costsTitle')));
    var list = el('dl', 'facts fee-disclosure');
    rows.forEach(function (row) {
      var pair = el('div');
      pair.appendChild(el('dt', null, row[0] ? I18n.t(row[0]) : ''));
      var value = el('dd');
      value.appendChild(row[1]);
      if (row[2]) value.appendChild(el('span', 'fee-note', row[2]));
      pair.appendChild(value);
      list.appendChild(pair);
    });
    block.appendChild(list);
    block.appendChild(el('p', 'fine-print', I18n.t('dash.auction.decisionNote')));
    return block;
  }

  function settlementLines(payload) {
    var block = el('div', 'settlement');
    var record = payload.settlement;
    if (!record) {
      block.appendChild(el('h5', 'detail-sub', I18n.t('dash.auction.settlementTitle')));
      block.appendChild(el('p', 'fine-print', I18n.t('dash.auction.settlementNone')));
      return block;
    }
    var reconciliation = payload.reconciliation;
    // The full fingerprint is shown in full only as a tooltip; the visible text stays short enough not to break the
    // row. It is a record reference — the customer cannot recompute it, because the seller lines are withheld.
    var recordId = el('bdi', 'mono', String(record.fingerprint || '').slice(0, 12));
    recordId.setAttribute('title', String(record.fingerprint || ''));
    var rows = [
      ['dash.auction.settlement.stage', el('span', null, stateText(record.stage))],
      ['dash.auction.settlement.payable', moneyNode(record.buyerPayableToman)],
      ['dash.auction.settlement.refundable', moneyNode(record.refundableToman)],
      ['dash.auction.settlement.invoice', el('span', null, I18n.t(record.finalInvoiceIssued ? 'dash.auction.settlement.invoiceYes' : 'dash.auction.settlement.invoiceNo'))],
      ['dash.auction.settlement.computed', el('bdi', 'mono', stamp(record.createdAt))],
      ['dash.auction.settlement.engine', el('bdi', 'mono', String(record.engineVersion || '—'))],
      ['dash.auction.settlement.record', recordId]
    ];
    block.appendChild(el('h5', 'detail-sub', I18n.t('dash.auction.settlementTitle')));
    block.appendChild(factRows(rows));
    if (reconciliation) {
      var ok = reconciliation.balanced === true;
      block.appendChild(el('p', 'fine-print ' + (ok ? 'reconcile-ok' : 'reconcile-issue'),
        I18n.t(ok ? 'dash.auction.reconcile.ok' : 'dash.auction.reconcile.issue')));
    }
    return block;
  }

  function renderDetail() {
    var box = clear($('auction-detail'));
    if (!detail) { box.hidden = true; return; }
    var payload = detail.lot || {};
    var entry = findLot(detail.productId) || {};
    var you = payload.you || {};
    box.hidden = false;
    box.appendChild(lotTitle(entry.title, detail.productId));
    var marks = [[stateText(payload.auctionState), payload.auctionState === 'open' ? 'ok' : '']];
    if (payload.awaitingOwnerDecision) marks.push([stateText('awaiting_owner_decision'), 'gold']);
    if (you.participationStatus) marks.push([partText(you.participationStatus), '']);
    if (you.depositStatus) marks.push([depositText(you.depositStatus), '']);
    box.appendChild(chips(marks));
    var rows = [
      ['dash.auction.fact.closes', el('bdi', 'mono', stamp(payload.closesAt))],
      ['dash.auction.fact.bids', el('bdi', 'mono', localNumber(payload.bidCount || 0))],
      ['dash.auction.fact.top', moneyNode(payload.topBidToman)]
    ];
    if (you.yourTopBidToman != null) rows.push(['dash.auction.fact.yourTop', moneyNode(you.yourTopBidToman)]);
    if (you.bidCount != null) rows.push(['dash.auction.fact.yourBids', el('bdi', 'mono', localNumber(you.bidCount))]);
    if (you.participationStatus) rows.push(['dash.auction.fact.part', el('span', null, partText(you.participationStatus))]);
    if (you.depositStatus) rows.push(['dash.auction.fact.depositStatus', el('span', null, depositText(you.depositStatus))]);
    if (payload.tariffId) rows.push(['dash.auction.fact.tariff', isolated(el('bdi', 'mono', String(payload.tariffId)))]);
    box.appendChild(factRows(rows));
    var costs = disclosureLines(payload);
    if (costs) box.appendChild(costs);
    box.appendChild(settlementLines(detail.settlement || {}));
  }

  function renderAuction() {
    var panel = $('auction-panel');
    if (!panel) return;
    if (currentLots == null && currentPositions == null) { panel.hidden = true; return; }
    panel.hidden = false;
    renderLots();
    renderPositionRows();
    renderDetail();
    if (bidTarget) renderBidHint();
  }

  function loadAuction() {
    function settled(promise, key) {
      return promise.then(function (data) {
        var out = {};
        out[key] = (data && data[key]) || [];
        return out;
      }, function (error) { return { error: error }; });
    }
    return Promise.all([
      settled(get('/api/customer/auction/lots'), 'lots'),
      settled(get('/api/customer/auction/positions'), 'positions')
    ]).then(function (result) {
      var failures = [result[0].error, result[1].error].filter(Boolean);
      if (failures.some(function (error) { return error.status === 401; })) return showGate();
      // 404 or 403 is the service being switched off for this environment, which is the normal state and not a
      // fault to report. Anything else is a real failure and goes in the banner while the lists stay as they are.
      var off = failures.some(function (error) { return error.status === 404 || error.status === 403; });
      if (off) {
        currentLots = null;
        currentPositions = null;
        detail = null;
        bidTarget = null;
        setNotice('');
        renderAuction();
        return;
      }
      if (failures.length) showError(failures[0]);
      currentLots = result[0].lots || [];
      currentPositions = result[1].positions || [];
      renderAuction();
    });
  }

  function openDetail(productId) {
    return Promise.all([
      get('/api/customer/auction/lots/' + productId),
      get('/api/customer/auction/lots/' + productId + '/settlement')
    ]).then(function (pair) {
      detail = { productId: productId, lot: pair[0], settlement: pair[1] };
      renderDetail();
    }, function (error) {
      if (error && error.status === 401) return showGate();
      showError(error);
    });
  }

  function joinLot(entry, button) {
    mutate('/api/customer/auction/lots/' + entry.productId + '/join', {}, function (data) {
      var joined = data && data.joined;
      var fees = joined && joined.disclosure;
      return loadAuction().then(function () {
        if (!fees) return;
        setNotice(I18n.t('dash.auction.joinDone', { fee: money(fees.entryFeeToman), deposit: money(fees.depositToman) }));
      });
    }, {
      start: function () { markBusy(button, true, 'dash.auction.join'); },
      // The rows are rebuilt on success, which replaces this node. On any failure the button is still the live one
      // and has to come back, or the customer cannot retry without reloading.
      settle: function () { markBusy(button, false, 'dash.auction.join'); }
    });
  }

  function renderBidHint() {
    var lot = bidTarget;
    if (!lot) return;
    $('bid-lot').textContent = lot.title || lot.productId;
    $('bid-hint').textContent = lot.bidIncrementToman
      ? I18n.t('dash.auction.bidHint', { min: money(lot.minimumBidToman), step: money(lot.bidIncrementToman) })
      : I18n.t('dash.auction.bidHintNoStep', { min: money(lot.minimumBidToman) });
  }

  function openBid(entry) {
    bidTarget = entry;
    pendingBidKey = newIntentKey();
    var input = $('bid-amount');
    input.value = '';
    input.removeAttribute('aria-invalid');
    $('bid-error').hidden = true;
    renderBidHint();
    $('bid-box').hidden = false;
    input.focus();
  }

  function closeBid() {
    bidTarget = null;
    $('bid-box').hidden = true;
  }

  function bidError(key) {
    var node = $('bid-error');
    node.textContent = I18n.t(key);
    node.hidden = false;
  }

  function toAsciiDigits(value) {
    return String(value)
      .replace(/[۰-۹]/g, function (digit) { return String('۰۱۲۳۴۵۶۷۸۹'.indexOf(digit)); })
      .replace(/[٠-٩]/g, function (digit) { return String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit)); });
  }

  function submitBid(event) {
    event.preventDefault();
    if (!bidTarget || busy) return;
    var input = $('bid-amount');
    var digits = toAsciiDigits(input.value).replace(/[\s,٬]/g, '');
    var amount = Number(digits);
    if (!/^\d+$/.test(digits) || !Number.isSafeInteger(amount) || amount <= 0) {
      input.setAttribute('aria-invalid', 'true');
      bidError('dash.auction.bidInvalid');
      return;
    }
    input.removeAttribute('aria-invalid');
    $('bid-error').hidden = true;
    var target = bidTarget;
    var button = $('bid-submit');
    mutate('/api/customer/auction/lots/' + target.productId + '/bids',
      { amountToman: amount, idempotencyKey: pendingBidKey }, function (data) {
        var bid = data && data.bid;
        return loadAuction().then(function () {
          if (!bid) return;
          // The answer carries the committed bid, so a retry of a lost response reports the amount that exists
          // rather than the one that was typed into the box this time.
          setNotice(I18n.t(bid.replayed ? 'dash.auction.bidReplayed' : 'dash.auction.bidPlaced', { amount: money(bid.amountToman) }));
          closeBid();
          pendingBidKey = newIntentKey();
        });
      }, {
        start: function () { markBusy(button, true, 'dash.auction.bidSubmit'); },
        settle: function () { markBusy(button, false, 'dash.auction.bidSubmit'); },
        // A rejected amount is about the number in the box, so it is stated beside it. Anything else — a lost
        // session, a lock, an outage — belongs in the page banner, and returning false keeps it there.
        fail: function (error) {
          var status = error && error.status;
          if (status !== 400 && status !== 409) return false;
          input.setAttribute('aria-invalid', 'true');
          bidError(status === 400 ? 'dash.auction.error.400' : 'dash.auction.error.409');
          return true;
        }
      });
  }

  function reloadAuction() {
    if (auctionLoading) return;
    var button = $('auction-reload');
    auctionLoading = true;
    markBusy(button, true, 'dash.auction.reload');
    function release() {
      auctionLoading = false;
      markBusy(button, false, 'dash.auction.reload');
    }
    loadAuction().then(release, release);
  }

  // --- fulfilment ---------------------------------------------------------------------------
  //
  // The buyer's own shipments: where the parcel is, what the Owner recorded, and the one form the buyer may fill.
  // Two rules from the server are respected visually rather than argued with. The route answers 404 while the
  // operations switch or the account ceiling is closed, so the panel stays hidden instead of showing an empty shell
  // — a closed switch is meant to be indistinguishable from a surface that never existed. And no figure appears
  // anywhere in this block: fulfilment returns state, the lot title, the buyer's own delivery record and a carrier
  // reference, and the invoice stays where it was computed.
  var currentOrders = null;
  var orderDetail = null;
  var deliveryTarget = null;
  var ordersLoading = false;

  var ORDER_STATE_KEYS = {
    created: 'dash.orders.state.created',
    preparing: 'dash.orders.state.preparing',
    shipped: 'dash.orders.state.shipped',
    delivered: 'dash.orders.state.delivered',
    cancelled: 'dash.orders.state.cancelled'
  };
  var ORDER_EVENT_KEYS = {
    'order.created': 'dash.orders.event.created',
    'delivery.saved': 'dash.orders.event.delivery',
    'order.preparing': 'dash.orders.event.preparing',
    'order.shipped': 'dash.orders.event.shipped',
    'order.delivered': 'dash.orders.event.delivered',
    'order.cancelled': 'dash.orders.event.cancelled'
  };
  var ORDER_ACTOR_KEYS = {
    owner: 'dash.orders.actor.owner',
    customer: 'dash.orders.actor.customer',
    system: 'dash.orders.actor.system'
  };
  // Mirrors OPEN_STATES in worker/src/fulfilment-store.js for labelling only; the database is what actually freezes
  // an address once the parcel has left the studio.
  var ORDER_OPEN_STATES = { created: true, preparing: true };
  var ORDER_DELIVERY_ERRORS = { 400: 'dash.orders.error.400', 409: 'dash.orders.error.409', 429: 'dash.orders.error.429' };

  function orderStateText(state) { return I18n.t(ORDER_STATE_KEYS[state] || 'dash.orders.state.unknown'); }
  function deliveryError(key) {
    var node = $('delivery-error');
    if (!node) return;
    node.textContent = I18n.t(key);
    node.hidden = false;
  }
  function clearDeliveryError() {
    var node = $('delivery-error');
    if (node) { node.textContent = ''; node.hidden = true; }
  }
  function deliveryValue(id) {
    var node = $(id);
    return node ? String(node.value || '').trim() : '';
  }

  function orderRow(order) {
    var item = el('li', 'lot');
    var main = el('div', 'lot-main');
    main.appendChild(lotTitle(order.productTitle, order.orderId));
    var marks = [[orderStateText(order.state), order.state === 'delivered' ? 'ok' : '']];
    if (order.hasDelivery) marks.push([I18n.t('dash.orders.hasDelivery'), '']);
    if (order.trackingCode) marks.push([I18n.t('dash.orders.trackingChip') + ' ' + order.trackingCode, 'gold']);
    main.appendChild(chips(marks));
    var rows = [
      ['dash.orders.fact.created', el('bdi', 'mono', stamp(order.createdAt))],
      ['dash.orders.fact.updated', el('bdi', 'mono', stamp(order.updatedAt))]
    ];
    if (order.shippedAt) rows.push(['dash.orders.fact.shipped', el('bdi', 'mono', stamp(order.shippedAt))]);
    if (order.deliveredAt) rows.push(['dash.orders.fact.delivered', el('bdi', 'mono', stamp(order.deliveredAt))]);
    if (order.carrier) rows.push(['dash.orders.fact.carrier', isolated(el('span', null, order.carrier))]);
    if (order.cancelReason) rows.push(['dash.orders.fact.reason', isolated(el('span', null, order.cancelReason))]);
    main.appendChild(factRows(rows));
    item.appendChild(main);
    var actions = el('div', 'lot-actions');
    actions.appendChild(actionButton('dash.orders.open', function () { openOrderDetail(order.orderId); }));
    item.appendChild(actions);
    return item;
  }

  function renderOrderDetail() {
    var box = clear($('order-detail'));
    if (!orderDetail || !orderDetail.order) { box.hidden = true; return; }
    var order = orderDetail.order;
    var delivery = orderDetail.delivery || null;
    var events = Array.isArray(orderDetail.events) ? orderDetail.events : [];
    var open = ORDER_OPEN_STATES[order.state] === true;
    box.hidden = false;
    box.appendChild(lotTitle(order.productTitle, order.orderId));
    box.appendChild(chips([[orderStateText(order.state), order.state === 'delivered' ? 'ok' : ''],
      [I18n.t('dash.orders.referenceChip') + ' ' + order.orderId, '']]));
    var rows = [
      ['dash.orders.fact.created', el('bdi', 'mono', stamp(order.createdAt))],
      ['dash.orders.fact.updated', el('bdi', 'mono', stamp(order.updatedAt) + ' · ' + I18n.t('dash.orders.revision', { n: localNumber(order.revision || 1) }))]
    ];
    if (order.shippedAt) rows.push(['dash.orders.fact.shipped', el('bdi', 'mono', stamp(order.shippedAt))]);
    if (order.deliveredAt) rows.push(['dash.orders.fact.delivered', el('bdi', 'mono', stamp(order.deliveredAt))]);
    if (order.carrier) rows.push(['dash.orders.fact.carrier', isolated(el('span', null, order.carrier))]);
    if (order.trackingCode) rows.push(['dash.orders.fact.tracking', isolated(el('bdi', 'mono', order.trackingCode))]);
    if (order.cancelReason) rows.push(['dash.orders.fact.reason', isolated(el('span', null, order.cancelReason))]);
    box.appendChild(factRows(rows));

    box.appendChild(el('h5', 'detail-sub', I18n.t('dash.orders.historyTitle')));
    if (!events.length) {
      box.appendChild(el('p', 'fine-print', I18n.t('dash.orders.historyEmpty')));
    } else {
      var list = el('ul', 'order-events');
      events.forEach(function (event) {
        if (!event || typeof event.kind !== 'string') return;
        var li = el('li');
        li.appendChild(el('strong', null, I18n.t(ORDER_EVENT_KEYS[event.kind] || 'dash.orders.event.unknown')));
        li.appendChild(el('span', 'chip', I18n.t(ORDER_ACTOR_KEYS[event.actor] || 'dash.orders.actor.unknown')));
        li.appendChild(el('bdi', 'mono', stamp(event.createdAt)));
        list.appendChild(li);
      });
      box.appendChild(list);
    }

    box.appendChild(el('h5', 'detail-sub', I18n.t('dash.orders.deliveryTitle')));
    if (!delivery) {
      var erasure = orderDetail.erasure && typeof orderDetail.erasure.erasedAt === 'number' ? orderDetail.erasure : null;
      box.appendChild(el('p', 'fine-print', I18n.t(
        erasure ? 'dash.orders.deliveryErased' : (open ? 'dash.orders.deliveryNone' : 'dash.orders.deliveryMissing'),
        erasure ? { at: stamp(erasure.erasedAt) } : {})));
    } else {
      var details = [
        ['dash.orders.name', isolated(el('span', null, delivery.recipientName))],
        ['dash.orders.phone', isolated(el('bdi', 'mono', delivery.phone))],
        ['dash.orders.address', isolated(el('span', null, delivery.address))]
      ];
      if (delivery.postalCode) details.push(['dash.orders.postal', isolated(el('bdi', 'mono', delivery.postalCode))]);
      if (delivery.city) details.push(['dash.orders.city', isolated(el('span', null, delivery.city))]);
      if (delivery.note) details.push(['dash.orders.note', isolated(el('span', null, delivery.note))]);
      box.appendChild(factRows(details));
      box.appendChild(el('p', 'fine-print', I18n.t(open ? 'dash.orders.deliveryEditable' : 'dash.orders.deliveryFrozen')));
    }
    // An erased record offers nothing to open, so no affordance is drawn for it: a disabled "locked" button would
    // imply an address still exists behind it.
    if (!erasure) box.appendChild(actionButton(open ? 'dash.orders.editDelivery' : 'dash.orders.deliveryLocked',
      function () { openDeliveryForm(order.orderId); }, !open));
  }

  function openDeliveryForm(orderId) {
    var stored = orderDetail && orderDetail.order && orderDetail.order.orderId === orderId && orderDetail.delivery
      ? orderDetail.delivery : null;
    deliveryTarget = orderId;
    var fields = {
      'del-name': stored ? stored.recipientName : '',
      'del-phone': stored ? stored.phone : '',
      'del-address': stored ? stored.address : '',
      'del-postal': stored && stored.postalCode ? stored.postalCode : '',
      'del-city': stored && stored.city ? stored.city : '',
      'del-note': stored && stored.note ? stored.note : ''
    };
    Object.keys(fields).forEach(function (id) {
      var node = $(id);
      if (node) node.value = fields[id];
    });
    clearDeliveryError();
    $('delivery-order').textContent = I18n.t('dash.orders.deliveryFor', {
      lot: (orderDetail && orderDetail.order && orderDetail.order.productTitle) || orderId
    });
    $('delivery-box').hidden = false;
    var first = $('del-name');
    if (first && typeof first.focus === 'function') first.focus();
  }

  function closeDeliveryForm() {
    deliveryTarget = null;
    $('delivery-box').hidden = true;
    clearDeliveryError();
  }

  function renderOrders() {
    var panel = $('orders-panel');
    if (!panel) return;
    if (!currentOrders) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;
    var list = clear($('orders-list'));
    currentOrders.forEach(function (order) {
      if (!order || typeof order.orderId !== 'string' || typeof order.state !== 'string') return;
      list.appendChild(orderRow(order));
    });
    $('orders-empty').hidden = currentOrders.length !== 0;
    renderOrderDetail();
    if (!deliveryTarget) closeDeliveryForm();
    else $('delivery-box').hidden = false;
  }

  function openOrderDetail(orderId) {
    return get('/api/customer/fulfilment/orders/' + encodeURIComponent(orderId)).then(function (data) {
      if (!data || !data.order) return;
      orderDetail = data;
      renderOrderDetail();
    }, function (error) {
      if (error && error.status === 401) return showGate();
      // 404 here means the order is not this customer's, which the API reports exactly like an order that does not
      // exist. The region simply closes; nothing is guessed and nothing is listed.
      if (error && error.status === 404) {
        orderDetail = null;
        renderOrderDetail();
        return;
      }
      showError(error);
    });
  }

  function loadOrders() {
    return get('/api/customer/fulfilment/orders').then(function (data) {
      currentOrders = (data && Array.isArray(data.orders)) ? data.orders : [];
      renderOrders();
      // An open detail row is re-read with the list. Without this a reload, or a saved address, leaves the buyer
      // looking at a state the server has already moved past.
      if (orderDetail && orderDetail.order) return openOrderDetail(orderDetail.order.orderId);
    }, function (error) {
      if (error && error.status === 401) return showGate();
      if (error && (error.status === 404 || error.status === 403)) {
        currentOrders = null;
        orderDetail = null;
        deliveryTarget = null;
        renderOrders();
        return;
      }
      showError(error);
    });
  }

  function submitDelivery(event) {
    if (event && event.preventDefault) event.preventDefault();
    if (!deliveryTarget) return;
    var name = deliveryValue('del-name');
    var phone = deliveryValue('del-phone');
    var address = deliveryValue('del-address');
    clearDeliveryError();
    // The same bounds the server applies, checked here only so the customer is not sent a round trip for a blank
    // field. The server stays the authority: this page never decides what was stored.
    if (name.length < 2 || phone.length < 8 || address.length < 8) {
      deliveryError('dash.orders.error.incomplete');
      return;
    }
    var payload = { recipientName: name, phone: phone, address: address };
    var postal = deliveryValue('del-postal');
    var city = deliveryValue('del-city');
    var note = deliveryValue('del-note');
    if (postal) payload.postalCode = postal;
    if (city) payload.city = city;
    if (note) payload.note = note;
    var button = $('delivery-submit');
    var target = deliveryTarget;
    mutateWith('PUT', '/api/customer/fulfilment/orders/' + encodeURIComponent(target) + '/delivery', payload,
      function () {
        return loadOrders();
      }, {
        start: function () { markBusy(button, true, 'dash.orders.deliverySubmit'); },
        // A refusal about the address itself belongs beside the form; a lost session or an outage stays in the
        // page banner, where the rest of the dashboard states it.
        fail: function (error) {
          var key = error && ORDER_DELIVERY_ERRORS[error.status];
          if (!key) return false;
          deliveryError(key);
          return true;
        },
        settle: function () { markBusy(button, false, 'dash.orders.deliverySubmit'); }
      });
  }

  function reloadOrders() {
    if (ordersLoading) return;
    var button = $('orders-reload');
    ordersLoading = true;
    markBusy(button, true, 'dash.orders.reload');
    function release() {
      ordersLoading = false;
      markBusy(button, false, 'dash.orders.reload');
    }
    loadOrders().then(release, release);
  }

  function showGate() {
    currentMe = null;
    currentSessions = null;
    currentLots = null;
    currentPositions = null;
    detail = null;
    bidTarget = null;
    currentOrders = null;
    orderDetail = null;
    deliveryTarget = null;
    renderAuction();
    renderOrders();
    $('dash-view').hidden = true;
    $('gate-view').hidden = false;
  }

  function renderMe(me) {
    $('fact-email').textContent = me.email || '—';
    // The handle is optional by policy, so an account without one is reported as absent rather than blank, and
    // the recorded terms version names which wording this customer actually agreed to.
    $('fact-display-name').textContent = me.displayName || '—';
    var consent = '—';
    if (me.termsAcceptedAt) {
      consent = stamp(me.termsAcceptedAt) + (me.termsVersion ? ' · ' + me.termsVersion : '');
    }
    $('fact-terms').textContent = consent;
    var status = text('chip ' + (me.status === 'active' ? 'ok' : 'warn'), I18n.t(me.status === 'active' ? 'dash.status.active' : 'dash.status.inactive'));
    var slot = $('fact-status');
    while (slot.firstChild) slot.removeChild(slot.firstChild);
    slot.appendChild(status);
    $('fact-created').textContent = stamp(me.createdAt);
    $('fact-last-login').textContent = stamp(me.lastLoginAt);
    $('fact-expires').textContent = stamp(me.sessionExpiresAt);
  }

  function load() {
    get('/api/customer/me').then(function (me) {
      if (!me || !me.authenticated) return showGate();
      $('gate-view').hidden = true;
      $('dash-view').hidden = false;
      currentMe = me;
      renderMe(me);
      // Read together but settled independently: the auction and fulfilment lists answer 404 wherever those surfaces
      // are switched off, and that is the normal state — it must never stop the session list from rendering.
      return Promise.all([loadSessions(), loadAuction(), loadOrders()]);
    }).catch(function (error) {
      if (error && (error.status === 401 || error.status === 404)) return showGate();
      showError(error);
      $('dash-view').hidden = false;
    });
  }

  $('logout-current').addEventListener('click', function () {
    var button = $('logout-current');
    mutate('/api/customer/logout', {}, function () { window.location.replace(I18n.withLanguage('/account/login')); }, {
      start: function () {
        markBusy(button, true, 'dash.logout.current');
        enable('logout-all', false);
      },
      // A failed logout leaves the customer signed in, so both controls have to be usable again; on success the
      // page is already navigating away and this is harmless.
      settle: function () {
        markBusy(button, false, 'dash.logout.current');
        enable('logout-all', true);
      }
    });
  });

  $('logout-all').addEventListener('click', function () {
    $('confirm-all').hidden = false;
    $('confirm-actions').hidden = false;
    $('logout-all').disabled = true;
    $('logout-current').disabled = true;
  });
  $('confirm-no').addEventListener('click', function () {
    $('confirm-all').hidden = true;
    $('confirm-actions').hidden = true;
    $('logout-all').disabled = false;
    $('logout-current').disabled = false;
  });
  $('confirm-yes').addEventListener('click', function () {
    var button = $('confirm-yes');
    mutate('/api/customer/sessions/logout-all', {}, function () { window.location.replace(I18n.withLanguage('/account/login')); }, {
      start: function () { markBusy(button, true, 'dash.confirm.yes'); },
      // The confirmation panel stays open when the request fails, so the two primary controls remain disabled by
      // design and the customer can cancel or retry. Only the confirm button itself has to come back.
      settle: function () { markBusy(button, false, 'dash.confirm.yes'); }
    });
  });

  $('bid-form').addEventListener('submit', submitBid);
  $('bid-cancel').addEventListener('click', closeBid);
  $('auction-reload').addEventListener('click', reloadAuction);
  $('delivery-form').addEventListener('submit', submitDelivery);
  $('delivery-cancel').addEventListener('click', closeDeliveryForm);
  $('orders-reload').addEventListener('click', reloadOrders);

  function rerender() {
    renderError();
    renderBusyButtons();
    if (currentMe) renderMe(currentMe);
    if (currentSessions) renderSessions(currentSessions);
    // The panel is only redrawn when it has data: a hidden panel means the auction surface is off here, and
    // re-rendering it would show an empty shell in the new language.
    if (currentLots || currentPositions) renderAuction();
    // Same rule as the auction panel: an absent fulfilment surface stays absent across a language switch, and the
    // labels of a panel that has data are rewritten in the new language.
    if (currentOrders) renderOrders();
  }

  I18n.onChange(rerender);

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', load);
  else load();
}());
