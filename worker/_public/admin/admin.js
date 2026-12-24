'use strict';

/* Authenticated same-origin client restored from the base admin panel. */
(function () {

  /* Auction cycle control plane (worker/src/auction-api.js, Owner half). Nothing on this screen is arithmetic the
     browser performs: every rial and toman figure is what the server fee engine returned, rendered as text. The
     highest bid only ever *proposes* a winner, so a closed lot is labelled «در انتظار تصمیم مالک» until the Owner
     records a decision, a null amount is shown as «تصمیم مالک لازم است» rather than as zero, and a capture is
     labelled as a manually recorded accounting entry because no gateway is ever contacted. Amounts are typed in
     integer toman; both rial and toman come back from the API. No secret, token or idempotency key value is written
     back into the document after a successful write — the key field is cleared instead of echoed. */
  var adminAuctionTariffsCache = null;
  var adminAuctionTariffsRequest = null;
  var adminAuctionLotRequest = null;
  var adminAuctionLotKey = '';
  var adminAuctionLoadedOnce = false;
  var adminAuctionPublishPending = false;
  var adminAuctionLotPending = false;
  var adminAuctionActionPending = false;
  var AUCTION_STATE_LABELS = {
    draft: 'پیش‌نویس', scheduled: 'زمان‌بندی‌شده', open: 'باز', closed: 'بسته‌شده',
    awaiting_owner_decision: 'در انتظار تصمیم مالک', confirmed: 'تأییدشده', rejected: 'ردشده',
    cancelled: 'لغوشده', defaulted: 'تخطی‌شده'
  };
  var AUCTION_PROPOSAL_LABELS = {
    awaiting_owner_decision: 'در انتظار تصمیم مالک', confirmed: 'مالک تأیید کرد', rejected: 'مالک رد کرد',
    cancelled: 'مزایده لغو شد', defaulted: 'برنده پیشنهادی تخطی کرد'
  };
  var AUCTION_PARTICIPATION_LABELS = { pending: 'در انتظار', active: 'فعال', withdrawn: 'کنارکشیده', disqualified: 'ردصلاحیت‌شده' };
  var AUCTION_DEPOSIT_LABELS = { none: 'پرداخت‌نشده', held: 'نگهداری‌شده', credited: 'اعتبار به فاکتور', refunded: 'بازپرداخت‌شده', capture_pending: 'در انتظار دریافت' };
  var AUCTION_BID_LABELS = { active: 'پیشرو', outbid: 'قبز شده', withdrawn: 'پس‌گرفته', void: 'بی‌اثر' };
  var AUCTION_LEDGER_KINDS = { entry: 'هزینهٔ ورود', deposit: 'بیعانه', buyer: 'ماندهٔ خریدار' };
  var AUCTION_LEDGER_DIRECTIONS = { capture: 'دریافت', refund: 'بازپرداخت' };
  var AUCTION_STAGE_LABELS = {
    'pre-entry': 'پیش از ورود', open: 'در جریان مزایده', proposed: 'برندهٔ پیشنهادی، در انتظار تصمیم',
    confirmed: 'تأییدشده', 'not-winner': 'برنده نیست', rejected: 'پیشنهاد رد شده', cancelled: 'مزایده لغو شده',
    defaulted: 'تخطی برنده'
  };
  var AUCTION_DECISION_NOTES = {
    'deposit-capture-on-default-fee-penalty': 'تصمیم مالک لازم است: ضبط بیعانه در صورت تخطی هنوز تعیین نشده است',
    'buyer-fee-percent-basis-hammer-only': 'تصمیم مالک لازم است: مبنای درصد کارمزد خریدار (فقط قیمت نهایی) را ثبت کنید',
    'late-payment-penalty-rate': 'تصمیم مالک لازم است: نرخ جریمهٔ تأخیر در پرداخت تعیین نشده است',
    'shipping-amount-is-estimated-not-confirmed': 'تصمیم مالک لازم است: مبلغ ارسال برآوردی است و قطعی نشده است'
  };
  var AUCTION_RECONCILE_STATUS_LABELS = {
    'no-invoice': 'فاکتور نهایی صادر نشده', 'invoice-open': 'فاکتور باز است', 'invoice-settled': 'فاکتور تسویه شد',
    'refund-outstanding': 'بازپرداخت باقی مانده است'
  };
  var AUCTION_ISSUE_LABELS = {
    ENTRY_FEE_IS_NOT_REFUNDABLE: 'هزینهٔ ورود غیرقابل بازگشت است و بازپرداخت آن ثبت شده است',
    ENTRY_OVERCAPTURE: 'دریافت هزینهٔ ورود از مبلغ قطعی قواعد بیشتر است',
    OVER_REFUND: 'مجموع بازپرداخت از مبلغ قابل بازگشت بیشتر است',
    OVERPAYMENT: 'دریافت از بدهی خریدار بیشتر است',
    MALFORMED_TRANSACTION: 'یک رکورد دفتر نامعتبر است',
    DUPLICATE_TRANSACTION_ID: 'شناسهٔ یک رکورد دفتر تکراری است',
    UNKNOWN_KIND: 'نوع یک رکورد دفتر شناخته‌شده نیست',
    UNKNOWN_DIRECTION: 'جهت یک رکورد دفتر شناخته‌شده نیست',
    RECORD_MISMATCH: 'رکورد ذخیره‌شده با ورودی‌های خودش بازتولید نمی‌شود'
  };
  var AUCTION_SETTLEMENT_LINES = [
    ['entryFeeRial', 'هزینهٔ ورود (ریال)'],
    ['depositRial', 'بیعانه (ریال)'],
    ['hammerRial', 'قیمت نهایی (ریال)'],
    ['hammerNetRial', 'قیمت نهایی پس از تخفیف (ریال)'],
    ['buyerFeeRial', 'کارمزد خریدار (ریال)'],
    ['sellerFeeRial', 'کارمزد فروشنده (ریال)'],
    ['shippingRial', 'هزینهٔ ارسال (ریال)'],
    ['shippingBuyerRial', 'سهم خریدار از ارسال (ریال)'],
    ['shippingSellerRial', 'سهم فروشنده از ارسال (ریال)'],
    ['discountRial', 'تخفیف اعمال‌شده (ریال)'],
    ['paidAlreadyRial', 'پیش‌تر دریافت‌شده (ریال)']
  ];
  var AUCTION_MONEY_KEYS = ['entryFeeToman', 'depositToman', 'buyerPayableToman', 'refundableToman', 'sellerNetToman'];

  /* Order fulfilment label tables (Phase P2). These sit with the other lookup tables because initializeAdminTabs()
     runs during boot and binds the fulfilment action buttons from FULFILMENT_BUTTON_IDS; a table declared below that
     call would still be undefined when the initializer reads it. */
  var FULFILMENT_STATE_LABELS = {
    created: 'ساخت‌شده',
    preparing: 'در حال آماده‌سازی',
    shipped: 'ارسال‌شده',
    delivered: 'تحویل‌شده',
    cancelled: 'لغوشده'
  };
  var FULFILMENT_EVENT_LABELS = {
    'order.created': 'سفارش ساخته شد',
    'delivery.saved': 'اطلاعات تحویل ذخیره شد',
    'order.preparing': 'آماده‌سازی آغاز شد',
    'order.shipped': 'به شرکت حمل سپرده شد',
    'order.delivered': 'تحویل تأیید شد',
    'order.cancelled': 'سفارش لغو شد'
  };
  var FULFILMENT_ACTOR_LABELS = { owner: 'مالک', customer: 'خریدار', system: 'سامانه' };
  // Mirrors TRANSITIONS in worker/src/fulfilment-store.js for labelling alone. The database owns the rule: a button
  // this panel should not have shown still cannot move an order backwards.
  var FULFILMENT_ACTIONS = {
    preparing: { label: 'آماده‌سازی', needsCarrier: false },
    shipped: { label: 'ثبت ارسال', needsCarrier: true },
    delivered: { label: 'تأیید تحویل', needsCarrier: false },
    cancelled: { label: 'لغو سفارش', needsReason: true }
  };
  var FULFILMENT_BUTTON_IDS = { preparing: 'ful-preparing', shipped: 'ful-ship', delivered: 'ful-deliver', cancelled: 'ful-cancel' };
  var FULFILMENT_OPEN_STATES = { created: true, preparing: true };

  function auctionEl(id) { return document.getElementById(id); }

  function auctionNumber(value) {
    var number = Number(value);
    if (!isFinite(number)) return '—';
    try { return new Intl.NumberFormat('fa-IR').format(Math.trunc(number)); } catch (_) { return String(number); }
  }

  function auctionToman(value) {
    return value == null ? null : auctionNumber(value) + ' تومان';
  }

  // A null amount is an undecided rule, never a zero: rendering it as money would invent a figure the engine refused.
  function auctionMoney(value) {
    return value == null ? 'تصمیم مالک لازم است' : auctionNumber(value);
  }

  function auctionUtc(value) {
    if (typeof value !== 'number' || !isFinite(value)) return '—';
    var date = new Date(value);
    return isNaN(date.getTime()) ? '—' : date.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  }

  function auctionSafeId(value) {
    return /^[A-Za-z0-9_-]{1,80}$/.test(String(value || '')) ? String(value) : '';
  }

  function auctionIntField(id, label) {
    var field = auctionEl(id);
    if (!field || field.value === '') return null;
    var number = Number(field.value);
    if (!isFinite(number) || Math.floor(number) !== number || number < 0) {
      throw new Error(label + ' باید عدد صحیح نامنفی باشد.');
    }
    return number;
  }

  function auctionTextValue(id) {
    var field = auctionEl(id);
    return field && typeof field.value === 'string' ? field.value.trim() : '';
  }

  function setAuctionStatus(message, state) {
    var node = auctionEl('auction-status');
    if (!node) return;
    node.textContent = message || '';
    node.classList.toggle('error', state === true);
    node.classList.toggle('success', state === false && Boolean(message));
  }

  function clearAuctionNode(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  // One busy pattern for the whole panel: the action button is disabled and marked aria-busy while its request is
  // in flight, and released on every outcome so a failed write never sticks.
  function setAuctionBusy(button, controls, busy) {
    if (button) {
      button.disabled = busy;
      if (busy) button.setAttribute('aria-busy', 'true'); else button.removeAttribute('aria-busy');
    }
    (controls || []).forEach(function (control) { if (control) control.disabled = busy; });
  }

  function auctionControls(ids) {
    return ids.map(auctionEl).filter(Boolean);
  }

  function auctionAppend(parent, tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    if (parent) parent.appendChild(node);
    return node;
  }

  function auctionPill(host, labels, value, classNames) {
    var span = auctionAppend(host, 'span', 'auction-state-pill ' + (classNames && classNames[value] ? classNames[value] : ''),
      labels[value] || String(value || 'نامشخص'));
    return span;
  }

  function auctionActionButton(className, label, action, productId, customerId) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.textContent = label;
    button.setAttribute('aria-label', label);
    if (action) button.dataset.auctionAction = action;
    if (productId) button.dataset.auctionProduct = String(productId);
    if (customerId) button.dataset.auctionCustomer = String(customerId);
    return button;
  }

  function auctionSelectedLot() {
    var select = auctionEl('auction-lot-select');
    return select && select.value ? auctionSafeId(select.value) : '';
  }

  function auctionSelectedCustomer() {
    var select = auctionEl('auction-customer');
    return select && select.value ? auctionSafeId(select.value) : '';
  }

  function auctionFactRow(facts, label, value, isPending) {
    var box = auctionAppend(facts, 'div', 'auction-fact' + (isPending ? ' is-pending' : ''));
    auctionAppend(box, 'span', 'auction-fact-label', label);
    auctionAppend(box, 'span', 'auction-fact-value', value == null || value === '' ? '—' : String(value));
    return box;
  }

  function renderAuctionFacts(snapshot) {
    var host = auctionEl('auction-facts');
    if (!host) return;
    clearAuctionNode(host);
    if (!snapshot || typeof snapshot !== 'object') {
      auctionAppend(host, 'p', 'auction-muted', 'وضعیت این اثر خوانده نشد. یک اثر را از فهرست انتخاب کنید.');
      return;
    }
    var state = String(snapshot.auctionState || '');
    auctionFactRow(host, 'وضعیت مزایده', AUCTION_STATE_LABELS[state] || state || 'نامشخص');
    auctionFactRow(host, 'قواعد متصل', snapshot.tariffId ? String(snapshot.tariffId) : 'هیچ — پیش از باز کردن، یک نسخه وصل کنید');
    auctionFactRow(host, 'زمان پایان', auctionUtc(snapshot.closesAt));
    auctionFactRow(host, 'شمار پیشنهادها', auctionNumber(snapshot.bidCount));
    auctionFactRow(host, 'پیشنهاد پیشرو', snapshot.leader ? auctionToman(snapshot.leader.amountToman) : 'پیشنهادی ثبت نشده');
    auctionFactRow(host, 'پیشرو', snapshot.leader ? String(snapshot.leader.customerId) : '—');
    auctionFactRow(host, 'پیشنهاد برنده', snapshot.proposal
      ? (AUCTION_PROPOSAL_LABELS[snapshot.proposal.state] || String(snapshot.proposal.state)) + ' — '
        + auctionToman(snapshot.proposal.amountToman) + ' — ' + String(snapshot.proposal.customerId)
      : 'هنوز مزایده‌ای بسته نشده');
    auctionFactRow(host, 'شرط قیمت حفظ', snapshot.proposal && snapshot.proposal.reserveMet != null
      ? (snapshot.proposal.reserveMet ? 'رسیده است' : 'نرسیده است') : 'تنظیم نشده یا پیشنهادی نیست', true);
    auctionFactRow(host, 'تصمیم مالک', snapshot.awaitingOwnerDecision
      ? 'در انتظار تصمیم مالک — برنده اعلام نشده است'
      : (snapshot.proposal && snapshot.proposal.decidedAt ? 'ثبت شد در ' + auctionUtc(snapshot.proposal.decidedAt) : 'مطلوب نیست'),
      Boolean(snapshot.awaitingOwnerDecision));
  }

  function renderAuctionParticipants(rows) {
    var body = auctionEl('auction-participant-rows');
    var wrap = auctionEl('auction-participants-wrap');
    if (!body || !wrap) return;
    clearAuctionNode(body);
    var list = Array.isArray(rows) ? rows : [];
    wrap.hidden = list.length === 0;
    list.forEach(function (row) {
      if (!row || typeof row !== 'object') return;
      var tr = document.createElement('tr');
      auctionAppend(tr, 'td', null, String(row.customerId == null ? '—' : row.customerId));
      // Participant emails are data: they reach the document only as text, never as markup.
      auctionAppend(tr, 'td', 'auction-num', String(row.email || '—'));
      auctionAppend(tr, 'td', 'auction-num', String(row.tariffId || '—'));
      var statusCell = document.createElement('td');
      auctionPill(statusCell, AUCTION_PARTICIPATION_LABELS, String(row.status || ''), {});
      tr.appendChild(statusCell);
      var depositCell = document.createElement('td');
      auctionPill(depositCell, AUCTION_DEPOSIT_LABELS, String(row.depositStatus || ''), {});
      tr.appendChild(depositCell);
      [row.entryFeeToman, row.depositToman].forEach(function (amount) {
        var cell = document.createElement('td');
        cell.className = 'auction-num';
        cell.textContent = auctionNumber(amount);
        tr.appendChild(cell);
      });
      var actionCell = document.createElement('td');
      var actions = auctionAppend(actionCell, 'div', 'row-actions');
      actions.appendChild(auctionActionButton('small-action', 'انتخاب برای تسویه', 'pick', null, row.customerId));
      tr.appendChild(actionCell);
      body.appendChild(tr);
    });
  }

  function renderAuctionBids(rows) {
    var body = auctionEl('auction-bid-rows');
    var wrap = auctionEl('auction-bids-wrap');
    if (!body || !wrap) return;
    clearAuctionNode(body);
    var list = Array.isArray(rows) ? rows : [];
    wrap.hidden = list.length === 0;
    list.forEach(function (row) {
      if (!row || typeof row !== 'object') return;
      var tr = document.createElement('tr');
      auctionAppend(tr, 'td', 'auction-num', auctionUtc(row.placedAt));
      auctionAppend(tr, 'td', null, String(row.customerId == null ? '—' : row.customerId));
      var amount = document.createElement('td');
      amount.className = 'auction-num';
      amount.textContent = auctionToman(row.amountToman);
      tr.appendChild(amount);
      var statusCell = document.createElement('td');
      auctionPill(statusCell, AUCTION_BID_LABELS, String(row.status || ''), { active: 'open' });
      if (row.closesAtOverridden) auctionAppend(statusCell, 'small', 'auction-muted', ' زمان پایان کش داده شد');
      tr.appendChild(statusCell);
      body.appendChild(tr);
    });
  }

  function renderAuctionLedger(rows) {
    var body = auctionEl('auction-ledger-rows');
    var wrap = auctionEl('auction-ledger-wrap');
    if (!body || !wrap) return;
    clearAuctionNode(body);
    var list = Array.isArray(rows) ? rows : [];
    wrap.hidden = list.length === 0;
    list.forEach(function (row) {
      if (!row || typeof row !== 'object') return;
      var tr = document.createElement('tr');
      auctionAppend(tr, 'td', 'auction-num', auctionUtc(row.recordedAt));
      auctionAppend(tr, 'td', null, String(row.customerId == null ? '—' : row.customerId));
      auctionAppend(tr, 'td', null, AUCTION_LEDGER_KINDS[row.kind] || String(row.kind || 'نامشخص'));
      auctionAppend(tr, 'td', null, AUCTION_LEDGER_DIRECTIONS[row.direction] || String(row.direction || 'نامشخص'));
      var amount = document.createElement('td');
      amount.className = 'auction-num';
      amount.textContent = auctionNumber(row.amountRial);
      tr.appendChild(amount);
      // Only the provider reference is shown; the ledger id and any idempotency material stay on the server.
      auctionAppend(tr, 'td', 'auction-num', row.providerReference ? String(row.providerReference) : '—');
      body.appendChild(tr);
    });
  }

  function fillAuctionSelect(select, values, selected, placeholder) {
    if (!select) return;
    while (select.options.length > 0) select.remove(select.options.length - 1);
    if (placeholder) {
      var first = document.createElement('option');
      first.value = '';
      first.textContent = placeholder;
      select.appendChild(first);
    }
    (values || []).forEach(function (item) {
      var option = document.createElement('option');
      option.value = String(item.value);
      option.textContent = String(item.label);
      select.appendChild(option);
    });
    if (selected != null) select.value = String(selected);
  }

  function auctionLotOptions(products) {
    return (Array.isArray(products) ? products : []).map(function (product) {
      return { value: String(product.id), label: String(product.title || product.slug || product.id) };
    }).filter(function (item) { return auctionSafeId(item.value); });
  }

  function refreshAuctionLotSelectors() {
    var tariffSelect = auctionEl('auction-lot-tariff');
    var customerSelect = auctionEl('auction-customer');
    var tariffs = Array.isArray(adminAuctionTariffsCache) ? adminAuctionTariffsCache : [];
    fillAuctionSelect(tariffSelect, tariffs.filter(function (tariff) { return !tariff.retiredAt; })
      .map(function (tariff) { return { value: String(tariff.tariffId), label: String(tariff.tariffId) }; }),
      tariffSelect && tariffSelect.value, '—');
    var lotData = adminAuctionLotCache;
    var customers = lotData && Array.isArray(lotData.participants) ? lotData.participants : [];
    fillAuctionSelect(customerSelect, customers.map(function (row) {
      return { value: String(row.customerId), label: String(row.displayName || row.email || row.customerId) + ' — ' + String(row.customerId) };
    }), customerSelect && customerSelect.value, '—');
  }

  var adminAuctionLotCache = null;

  function loadAdminAuctionTariffs(force) {
    if (adminAuctionTariffsCache && !force) {
      renderAdminAuctionTariffs(adminAuctionTariffsCache);
      refreshAuctionLotSelectors();
      return Promise.resolve(adminAuctionTariffsCache);
    }
    if (adminAuctionTariffsRequest) return adminAuctionTariffsRequest;
    adminAuctionTariffsRequest = adminSessionReady.then(function () {
      return api('/api/admin/auction/tariffs');
    }).then(function (data) {
      if (!data || !Array.isArray(data.tariffs)) throw new Error('ساختار پاسخ قواعد مزایده معتبر نیست.');
      adminAuctionTariffsCache = data.tariffs;
      renderAdminAuctionTariffs(data.tariffs);
      refreshAuctionLotSelectors();
      adminAuctionTariffsRequest = null;
      return adminAuctionTariffsCache;
    }, function (error) {
      adminAuctionTariffsCache = null;
      adminAuctionTariffsRequest = null;
      setAuctionStatus(error.message || 'دریافت قواعد هزینه انجام نشد.', true);
      throw error;
    });
    adminAuctionTariffsRequest.catch(function () {});
    return adminAuctionTariffsRequest;
  }

  function renderAdminAuctionTariffs(tariffs) {
    var body = auctionEl('auction-tariff-rows');
    var wrap = auctionEl('auction-tariffs-wrap');
    var empty = auctionEl('auction-tariffs-empty');
    if (!body || !wrap || !empty) return;
    clearAuctionNode(body);
    var list = Array.isArray(tariffs) ? tariffs : [];
    wrap.hidden = list.length === 0;
    empty.hidden = list.length !== 0;
    list.forEach(function (tariff) {
      if (!tariff || typeof tariff !== 'object') return;
      var tr = document.createElement('tr');
      auctionAppend(tr, 'td', 'auction-num', String(tariff.tariffId || '—'));
      var print = document.createElement('td');
      print.className = 'auction-num';
      print.textContent = String(tariff.fingerprint || '').slice(0, 12);
      tr.appendChild(print);
      auctionAppend(tr, 'td', 'auction-num', auctionUtc(tariff.createdAt));
      var statusCell = document.createElement('td');
      auctionPill(statusCell, { active: 'منتشرشده', retired: 'بازنشسته' }, tariff.retiredAt ? 'retired' : 'active',
        { active: 'open', retired: 'settled' });
      tr.appendChild(statusCell);
      var actionCell = document.createElement('td');
      var actions = auctionAppend(actionCell, 'div', 'row-actions');
      if (!tariff.retiredAt) {
        actions.appendChild(auctionActionButton('small-action danger', 'بازنشانی', 'retire', null, null));
        actions.dataset.auctionTariff = String(tariff.tariffId || '');
      } else {
        auctionAppend(actions, 'span', 'auction-muted', 'بازنشسته در ' + auctionUtc(tariff.retiredAt));
      }
      tr.appendChild(actionCell);
      body.appendChild(tr);
    });
  }

  function loadAdminAuctionLot(force) {
    var productId = auctionSelectedLot();
    var facts = auctionEl('auction-facts');
    if (!facts) return Promise.resolve();
    if (!productId) {
      adminAuctionLotCache = null;
      renderAuctionFacts(null);
      renderAuctionParticipants([]);
      renderAuctionBids([]);
      renderAuctionLedger([]);
      refreshAuctionLotSelectors();
      setAuctionStatus('برای دیدن شرکت‌کنندگان و پیشنهادها، یک اثر را انتخاب کنید.', false);
      return Promise.resolve();
    }
    if (adminAuctionLotCache && adminAuctionLotKey === productId && !force) {
      renderAuctionFacts(adminAuctionLotCache.snapshot);
      renderAuctionParticipants(adminAuctionLotCache.participants);
      renderAuctionBids(adminAuctionLotCache.bids);
      renderAuctionLedger(adminAuctionLotCache.ledger);
      refreshAuctionLotSelectors();
      return Promise.resolve(adminAuctionLotCache);
    }
    if (adminAuctionLotRequest && adminAuctionLotKey === productId) return adminAuctionLotRequest;
    adminAuctionLotKey = productId;
    adminAuctionLotCache = null;
    auctionAppend(facts, 'p', 'auction-muted', 'در حال دریافت وضعیت اثر…');
    var endpoint = '/api/admin/auction/lots/' + encodeURIComponent(productId);
    adminAuctionLotRequest = adminSessionReady.then(function () {
      return api(endpoint);
    }).then(function (data) {
      if (!data || !data.snapshot) throw new Error('ساختار پاسخ وضعیت مزایده معتبر نیست.');
      adminAuctionLotCache = data;
      renderAuctionFacts(data.snapshot);
      renderAuctionParticipants(data.participants);
      renderAuctionBids(data.bids);
      renderAuctionLedger(data.ledger);
      refreshAuctionLotSelectors();
      var snapshot = data.snapshot;
      setAuctionStatus(snapshot.awaitingOwnerDecision
        ? 'این مزایده بسته شده و در انتظار تصمیم مالک است؛ تا ثبت تصمیم، برنده‌ای اعلام نمی‌شود.'
        : 'وضعیت اثر از سرور خوانده شد.', snapshot.awaitingOwnerDecision ? true : false);
      adminAuctionLotRequest = null;
      return data;
    }, function (error) {
      adminAuctionLotCache = null;
      adminAuctionLotRequest = null;
      renderAuctionFacts(null);
      renderAuctionParticipants([]);
      renderAuctionBids([]);
      renderAuctionLedger([]);
      refreshAuctionLotSelectors();
      // A missing migration answers 500 with the database's own words; that message is the point of the notice.
      setAuctionStatus((error.message || 'خواندن وضعیت مزایده انجام نشد.')
        + ' اگر جدول‌های مزایده ساخته نشده‌اند، مهاجرت 0013_auction_cycle.sql روی این پایگاه داده اعمال نشده است.', true);
      throw error;
    });
    adminAuctionLotRequest.catch(function () {});
    return adminAuctionLotRequest;
  }

  function auctionTariffRules() {
    var tariffId = auctionTextValue('auction-tariff-id');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(tariffId)) throw new Error('شناسهٔ قواعد باید لاتین، کوتاه و بدون فاصله باشد.');
    var rules = {
      tariffId: tariffId,
      entryFeeToman: auctionIntField('auction-entry-fee', 'هزینهٔ ورود') || 0,
      depositToman: auctionIntField('auction-deposit', 'بیعانه') || 0,
      buyerFee: auctionFee('auction-buyer-mode', 'auction-buyer-value', 'کارمزد خریدار'),
      sellerFee: auctionFee('auction-seller-mode', 'auction-seller-value', 'کارمزد فروشنده'),
      shipping: auctionShipping(),
      rounding: (function () { var f = auctionEl('auction-rounding'); return f && f.value ? f.value : 'half-up'; })()
    };
    var notes = auctionTextValue('auction-tariff-notes');
    if (notes) rules.notes = notes;
    return rules;
  }

  // A flat fee carries an integer toman amount; a percent fee carries decimal rate text, never a float the browser made.
  function auctionFee(modeId, valueId, label) {
    var modeField = auctionEl(modeId);
    var mode = modeField && modeField.value ? modeField.value : 'none';
    if (mode === 'none') return { mode: 'none' };
    var raw = auctionTextValue(valueId);
    if (mode === 'flat') {
      var number = Number(raw);
      if (!raw || !isFinite(number) || Math.floor(number) !== number || number < 0) {
        throw new Error(label + ' به صورت مبلغ ثابت باید عدد صحیح نامنفی تومان باشد.');
      }
      return { mode: 'flat', toman: number };
    }
    if (!/^\d{1,4}(\.\d{1,4})?$/.test(raw)) throw new Error(label + ' به صورت درصد باید متن اعشاری ساده مثل 7 یا 7.5 باشد.');
    return { mode: 'percent', ratePercent: raw };
  }

  function auctionShipping() {
    var payerField = auctionEl('auction-shipping-payer');
    var payer = payerField && payerField.value ? payerField.value : 'none';
    var shipping = { payer: payer };
    var estimate = auctionIntField('auction-shipping-estimate', 'برآورد ارسال');
    var confirmed = auctionIntField('auction-shipping-confirmed', 'مبلغ قطعی ارسال');
    if (estimate != null) shipping.estimateToman = estimate;
    if (confirmed != null) { shipping.toman = confirmed; shipping.confirmed = true; }
    if (payer !== 'none' && estimate == null && confirmed == null) {
      throw new Error('وقتی هزینهٔ ارسال به خریدار یا فروشنده است، برآورد یا مبلغ قطعی آن را وارد کنید.');
    }
    return shipping;
  }

  function publishAdminAuctionTariff(event) {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    var form = auctionEl('auction-tariff-form');
    var button = auctionEl('auction-publish-tariff');
    if (!form || !button || adminAuctionPublishPending) return;
    var rules;
    try {
      rules = auctionTariffRules();
    } catch (error) {
      setAuctionStatus(error.message, true);
      return;
    }
    if (typeof window.confirm === 'function' && !window.confirm(
      'نسخهٔ «' + rules.tariffId + '» منتشر شود؟ نسخهٔ منتشرشده تغییرناپذیر است و برای تغییر آن باید نسخهٔ تازه‌ای منتشر کنید.'
    )) return;
    var controls = auctionControls(['auction-tariff-id', 'auction-entry-fee', 'auction-deposit', 'auction-buyer-mode',
      'auction-buyer-value', 'auction-seller-mode', 'auction-seller-value', 'auction-shipping-payer',
      'auction-shipping-estimate', 'auction-shipping-confirmed', 'auction-rounding', 'auction-tariff-notes']);
    adminAuctionPublishPending = true;
    setAuctionBusy(button, controls, true);
    setAuctionStatus('در حال انتشار قواعد هزینه…', false);
    adminSessionReady.then(function () {
      return api('/api/admin/auction/tariffs', { method: 'POST', body: { rules: rules } });
    }).then(function (data) {
      if (!data || !data.tariff || !data.tariff.tariffId) throw new Error('پاسخ انتشار قواعد معتبر نیست.');
      var disclosure = data.tariff.disclosure || {};
      setAuctionStatus('قواعد «' + data.tariff.tariffId + '» منتشر شد. افشای ورود: هزینهٔ ورود '
        + auctionNumber(disclosure.entryFeeRial) + ' ریال (غیرقابل بازگشت، هرگز از قیمت نهایی کسر نمی‌شود)، بیعانه '
        + auctionNumber(disclosure.depositRial) + ' ریال (قابل بازگشت)، مجموع پرداختی هنگام ورود '
        + auctionNumber(disclosure.payableNowRial) + ' ریال. اعداد را موتور هزینهٔ سرور ساخته است.', false);
      return loadAdminAuctionTariffs(true);
    }, function (error) {
      // The backend message is already human-readable, including «Fee rules rejected: CODE detail».
      setAuctionStatus(error.message || 'انتشار قواعد هزینه انجام نشد.', true);
      return loadAdminAuctionTariffs(true).catch(function () {});
    }).then(function () {
      adminAuctionPublishPending = false;
      setAuctionBusy(auctionEl('auction-publish-tariff'), auctionControls(['auction-tariff-id', 'auction-entry-fee',
        'auction-deposit', 'auction-buyer-mode', 'auction-buyer-value', 'auction-seller-mode', 'auction-seller-value',
        'auction-shipping-payer', 'auction-shipping-estimate', 'auction-shipping-confirmed', 'auction-rounding',
        'auction-tariff-notes']), false);
    });
  }

  function retireAdminAuctionTariff(tariffId) {
    if (adminAuctionActionPending || !auctionSafeId(tariffId)) return;
    var button = auctionEl('auction-refresh');
    if (typeof window.confirm === 'function' && !window.confirm(
      'قواعد «' + tariffId + '» بازنشسته شود؟ رکورد حذف نمی‌شود؛ فقط نسخه‌های تازه نمی‌توانند به آن متصل شوند.'
    )) return;
    adminAuctionActionPending = true;
    setAuctionBusy(button, [], true);
    setAuctionStatus('در حال بازنشانی قواعد…', false);
    adminSessionReady.then(function () {
      return api('/api/admin/auction/tariffs/' + encodeURIComponent(tariffId) + '/retire', { method: 'POST', body: {} });
    }).then(function (data) {
      if (!data || !data.result) throw new Error('پاسخ بازنشانی قواعد معتبر نیست.');
      setAuctionStatus('قواعد «' + tariffId + '» در ' + auctionUtc(data.result.retiredAt) + ' بازنشسته شد.', false);
      return loadAdminAuctionTariffs(true);
    }, function (error) {
      setAuctionStatus(error.message || 'بازنشانی قواعد انجام نشد.', true);
    }).then(function () {
      adminAuctionActionPending = false;
      setAuctionBusy(auctionEl('auction-refresh'), [], false);
    });
  }

  function configureAdminAuctionLot(openAfter) {
    var productId = auctionSelectedLot();
    if (!productId) { setAuctionStatus('ابتدا یک محصول را به‌عنوان اثر انتخاب کنید.', true); return; }
    if (adminAuctionLotPending) return;
    var tariffId = (auctionEl('auction-lot-tariff') || {}).value || '';
    if (!auctionSafeId(tariffId)) { setAuctionStatus('برای تنظیم مزایده، یک نسخهٔ قواعد انتخاب کنید.', true); return; }
    var body;
    try {
      body = {
        tariffId: tariffId,
        minimumBidToman: auctionIntField('auction-minimum-bid', 'حداقل قیمت پیشنهادی'),
        bidIncrementToman: auctionIntField('auction-increment', 'افزونهٔ هر پیشنهاد'),
        reservePriceToman: auctionIntField('auction-reserve', 'قیمت حفظ'),
        antiSnipeSeconds: auctionIntField('auction-anti-snipe', 'ثانیه‌های ضد آخرین لحظه')
      };
    } catch (error) {
      setAuctionStatus(error.message, true);
      return;
    }
    var controls = auctionControls(['auction-lot-select', 'auction-lot-tariff', 'auction-minimum-bid', 'auction-increment',
      'auction-reserve', 'auction-anti-snipe', 'auction-save-lot', 'auction-open-lot', 'auction-close-lot']);
    var saveButton = auctionEl('auction-save-lot');
    adminAuctionLotPending = true;
    setAuctionBusy(saveButton, controls, true);
    setAuctionStatus('در حال ذخیرهٔ تنظیمات مزایده…', false);
    adminSessionReady.then(function () {
      return api('/api/admin/auction/lots/' + encodeURIComponent(productId), { method: 'PUT', body: body });
    }).then(function (data) {
      if (!data || !data.lot) throw new Error('پاسخ تنظیم مزایده معتبر نیست.');
      setAuctionStatus('قواعد «' + data.lot.tariffId + '» به این اثر متصل شد. هیچ مبلغی اینجا محاسبه نشده است.', false);
      if (!openAfter) return loadAdminAuctionLot(productId);
      return adminSessionReady.then(function () {
        return api('/api/admin/auction/lots/' + encodeURIComponent(productId) + '/open', { method: 'POST', body: {} });
      }).then(function (opened) {
        if (!opened || !opened.lot) throw new Error('پاسخ باز کردن مزایده معتبر نیست.');
        setAuctionStatus('مزایده باز شد؛ زمان پایان ' + auctionUtc(opened.lot.closesAt) + '.', false);
        return loadAdminAuctionLot(productId);
      });
    }, function (error) {
      setAuctionStatus(error.message || 'ذخیرهٔ تنظیمات مزایده انجام نشد.', true);
    }).then(function () {
      adminAuctionLotPending = false;
      setAuctionBusy(auctionEl('auction-save-lot'), controls, false);
    });
  }

  function closeAdminAuctionLot() {
    var productId = auctionSelectedLot();
    if (!productId) { setAuctionStatus('ابتدا یک محصول را به‌عنوان اثر انتخاب کنید.', true); return; }
    if (adminAuctionLotPending) return;
    if (typeof window.confirm === 'function' && !window.confirm(
      'مزایده بسته و بالاترین پیشنهاد به‌عنوان برندهٔ پیشنهادی ثبت شود؟ این اقدام برنده را تأیید نمی‌کند؛ تصمیم با مالک است.'
    )) return;
    runAdminAuctionLotAction('در حال بستن مزایده…', 'بستن مزایده انجام نشد.', function (data) {
      var result = data && data.result ? data.result : {};
      if (result.state === 'awaiting_owner_decision' && result.proposed) {
        return 'مزایده بسته شد. پیشنهاد برنده: ' + String(result.proposed.customerId) + ' با '
          + auctionToman(result.proposed.amountToman) + ' — وضعیت «در انتظار تصمیم مالک»؛ هنوز برنده‌ای اعلام نشده است.';
      }
      if (result.state === 'closed') return 'مزایده بسته شد و هیچ پیشنهادی ثبت نشده بود؛ برنده‌ای پیشنهاد نشد.';
      return 'مزایده بسته شد؛ وضعیت: ' + (AUCTION_STATE_LABELS[result.state] || String(result.state || 'نامشخص')) + '.';
    }, productId);
  }

  function recordAdminAuctionDecision() {
    var productId = auctionSelectedLot();
    if (!productId) { setAuctionStatus('ابتدا یک محصول را به‌عنوان اثر انتخاب کنید.', true); return; }
    if (adminAuctionLotPending) return;
    var decisionField = auctionEl('auction-decision');
    var decision = decisionField && decisionField.value ? decisionField.value : '';
    if (['confirm', 'reject', 'cancel', 'default'].indexOf(decision) === -1) {
      setAuctionStatus('یک تصمیم معتبر انتخاب کنید.', true);
      return;
    }
    var noteField = auctionEl('auction-decision-note');
    var note = noteField && typeof noteField.value === 'string' ? noteField.value.trim() : '';
    var labels = { confirm: 'تأیید برندهٔ پیشنهادی', reject: 'رد پیشنهاد', cancel: 'لغو مزایده', default: 'تخطی برنده' };
    if (typeof window.confirm === 'function' && !window.confirm(
      'تصمیم «' + labels[decision] + '» ثبت شود؟ این تصمیم وضعیت تسویه را تعیین می‌کند و پس از ثبت، قابل بازنویسی نیست.'
    )) return;
    adminAuctionLotPending = true;
    var controls = auctionControls(['auction-decision', 'auction-decision-note', 'auction-record-decision']);
    setAuctionBusy(auctionEl('auction-record-decision'), controls, true);
    setAuctionStatus('در حال ثبت تصمیم مالک…', false);
    adminSessionReady.then(function () {
      return api('/api/admin/auction/lots/' + encodeURIComponent(productId) + '/decision', {
        method: 'POST', body: note ? { decision: decision, note: note } : { decision: decision }
      });
    }).then(function (data) {
      if (!data || !data.result) throw new Error('پاسخ ثبت تصمیم معتبر نیست.');
      setAuctionStatus('تصمیم «' + labels[decision] + '» در ' + auctionUtc(data.result.decidedAt) + ' ثبت شد.', false);
      return loadAdminAuctionLot(productId);
    }, function (error) {
      setAuctionStatus(error.message || 'ثبت تصمیم انجام نشد.', true);
    }).then(function () {
      adminAuctionLotPending = false;
      setAuctionBusy(auctionEl('auction-record-decision'), controls, false);
    });
  }

  // Open/close share one guarded path so a lot can never be left mid-request by a double click.
  function runAdminAuctionLotAction(busyMessage, fallback, describe, productId) {
    var button = auctionEl('auction-close-lot');
    adminAuctionLotPending = true;
    var controls = auctionControls(['auction-lot-select', 'auction-lot-tariff', 'auction-save-lot', 'auction-open-lot', 'auction-close-lot']);
    setAuctionBusy(button, controls, true);
    setAuctionStatus(busyMessage, false);
    adminSessionReady.then(function () {
      return api('/api/admin/auction/lots/' + encodeURIComponent(productId) + '/close', { method: 'POST', body: {} });
    }).then(function (data) {
      setAuctionStatus(describe(data), false);
      return loadAdminAuctionLot(productId);
    }, function (error) {
      setAuctionStatus(error.message || fallback, true);
    }).then(function () {
      adminAuctionLotPending = false;
      setAuctionBusy(auctionEl('auction-close-lot'), controls, false);
    });
  }

  function openAdminAuctionLot() {
    var productId = auctionSelectedLot();
    if (!productId) { setAuctionStatus('ابتدا یک محصول را به‌عنوان اثر انتخاب کنید.', true); return; }
    if (adminAuctionLotPending) return;
    if (typeof window.confirm === 'function' && !window.confirm(
      'مزایده این اثر باز شود؟ اگر زمان پایان در آینده نباشد، سرور آن را باز نمی‌کند.'
    )) return;
    adminAuctionLotPending = true;
    var controls = auctionControls(['auction-lot-select', 'auction-lot-tariff', 'auction-save-lot', 'auction-open-lot', 'auction-close-lot']);
    setAuctionBusy(auctionEl('auction-open-lot'), controls, true);
    setAuctionStatus('در حال باز کردن مزایده…', false);
    adminSessionReady.then(function () {
      return api('/api/admin/auction/lots/' + encodeURIComponent(productId) + '/open', { method: 'POST', body: {} });
    }).then(function (data) {
      if (!data || !data.lot) throw new Error('پاسخ باز کردن مزایده معتبر نیست.');
      setAuctionStatus('مزایده باز شد؛ زمان پایان ' + auctionUtc(data.lot.closesAt) + '.', false);
      return loadAdminAuctionLot(productId);
    }, function (error) {
      setAuctionStatus(error.message || 'باز کردن مزایده انجام نشد.', true);
    }).then(function () {
      adminAuctionLotPending = false;
      setAuctionBusy(auctionEl('auction-open-lot'), controls, false);
    });
  }

  function auctionMoneyFields() {
    return ['auction-customer', 'auction-capture-kind', 'auction-amount', 'auction-provider-ref',
      'auction-idempotency-key', 'auction-discount-target', 'auction-discount-mode', 'auction-discount-value',
      'auction-discount-reason', 'auction-discount-approved', 'auction-record-capture', 'auction-record-refund',
      'auction-reconcile', 'auction-compute-settlement', 'auction-load-settlements'];
  }

  function auctionMoneyBody(extra) {
    var customerId = auctionSelectedCustomer();
    if (!customerId) { setAuctionStatus('ابتدا یک مشتری را از فهرست شرکت‌کنندگان انتخاب کنید.', true); return null; }
    var body = { customerId: customerId };
    if (extra) Object.keys(extra).forEach(function (key) { body[key] = extra[key]; });
    return body;
  }

  function auctionIdempotencyKey() {
    var field = auctionEl('auction-idempotency-key');
    var value = field && typeof field.value === 'string' ? field.value.trim() : '';
    if (value.length < 8 || value.length > 120) {
      setAuctionStatus('کلید یکتاسازی باید بین ۸ تا ۱۲۰ نویسه باشد و دوباره استفاده نشده باشد.', true);
      return null;
    }
    return value;
  }

  function runAdminAuctionMoneyAction(path, body, busyMessage, fallback, describe) {
    if (adminAuctionActionPending) return;
    var productId = auctionSelectedLot();
    if (!productId) { setAuctionStatus('ابتدا یک اثر انتخاب کنید.', true); return; }
    adminAuctionActionPending = true;
    var controls = auctionControls(auctionMoneyFields());
    setAuctionBusy(auctionEl('auction-record-capture'), controls, true);
    setAuctionStatus(busyMessage, false);
    adminSessionReady.then(function () {
      return api('/api/admin/auction/lots/' + encodeURIComponent(productId) + path, { method: 'POST', body: body });
    }).then(function (data) {
      setAuctionStatus(describe(data), false);
      return loadAdminAuctionLot(productId);
    }, function (error) {
      setAuctionStatus(error.message || fallback, true);
    }).then(function () {
      adminAuctionActionPending = false;
      setAuctionBusy(auctionEl('auction-record-capture'), auctionControls(auctionMoneyFields()), false);
    });
  }

  function recordAdminAuctionCapture() {
    var kindField = auctionEl('auction-capture-kind');
    var kind = kindField && kindField.value ? kindField.value : '';
    if (!AUCTION_LEDGER_KINDS[kind]) { setAuctionStatus('نوع دریافت را انتخاب کنید.', true); return; }
    var amount;
    try {
      amount = auctionIntField('auction-amount', 'مبلغ');
    } catch (error) { setAuctionStatus(error.message, true); return; }
    if (amount == null) { setAuctionStatus('مبلغ دریافت را به تومان وارد کنید.', true); return; }
    var key = auctionIdempotencyKey();
    if (key === null) return;
    var body = auctionMoneyBody({ kind: kind, amountToman: amount, idempotencyKey: key });
    if (!body) return;
    var reference = auctionTextValue('auction-provider-ref');
    if (reference) body.providerReference = reference;
    runAdminAuctionMoneyAction('/captures', body, 'در حال ثبت دستی دریافت…', 'ثبت دریافت انجام نشد.', function (data) {
      var capture = data && data.capture ? data.capture : {};
      // The key is never echoed back into the document; the field is cleared instead.
      var field = auctionEl('auction-idempotency-key');
      if (field) field.value = '';
      return 'دریافت «' + (AUCTION_LEDGER_KINDS[capture.kind] || String(capture.kind || '')) + '» به مبلغ '
        + auctionToman(capture.amountToman) + ' به‌صورت دستی در دفتر ثبت شد. این رکورد حسابداری است؛ هیچ فراخوانی به درگاه انجام نشده است.';
    });
  }

  function recordAdminAuctionRefund() {
    var amount;
    try {
      amount = auctionIntField('auction-amount', 'مبلغ');
    } catch (error) { setAuctionStatus(error.message, true); return; }
    if (amount == null) { setAuctionStatus('مبلغ بازپرداخت را به تومان وارد کنید.', true); return; }
    var key = auctionIdempotencyKey();
    if (key === null) return;
    var body = auctionMoneyBody({ amountToman: amount, idempotencyKey: key });
    if (!body) return;
    var reference = auctionTextValue('auction-provider-ref');
    if (reference) body.providerReference = reference;
    runAdminAuctionMoneyAction('/refunds', body, 'در حال ثبت دستی بازپرداخت…', 'ثبت بازپرداخت انجام نشد.', function (data) {
      var refund = data && data.refund ? data.refund : {};
      var field = auctionEl('auction-idempotency-key');
      if (field) field.value = '';
      return 'بازپرداخت ' + auctionToman(refund.refundedToman) + ' ثبت شد؛ بیعانه '
        + (refund.fullyRefunded ? 'به‌طور کامل بازپرداخت شد' : 'هنوز کامل بازپرداخت نشده') + '. هزینهٔ ورود هرگز بازپرداخت نمی‌شود.';
    });
  }

  function reconcileAdminAuctionSettlement() {
    var body = auctionMoneyBody(null);
    if (!body) return;
    runAdminAuctionMoneyAction('/reconcile', body, 'در حال هم‌سنجی…', 'هم‌سنجی انجام نشد.', function (data) {
      var box = auctionEl('auction-reconcile-box');
      renderAuctionReconciliation(box, data && data.reconciliation);
      var reconciliation = data && data.reconciliation;
      return reconciliation
        ? 'هم‌سنجی: ' + (reconciliation.balanced ? 'متوازن است' : 'ناسازگاری یافت شد') + ' — وضعیت: '
          + (AUCTION_RECONCILE_STATUS_LABELS[reconciliation.status] || String(reconciliation.status || 'نامشخص')) + '.'
        : 'پاسخ هم‌سنجی معتبر نیست.';
    });
  }

  function renderAuctionReconciliation(host, reconciliation) {
    if (!host) return;
    clearAuctionNode(host);
    if (!reconciliation || typeof reconciliation !== 'object') { host.hidden = true; return; }
    host.hidden = false;
    var card = auctionAppend(host, 'div', 'auction-record');
    var head = auctionAppend(card, 'div', 'auction-record-head');
    auctionAppend(head, 'span', 'auction-record-title', 'نتیجهٔ هم‌سنجی');
    auctionPill(head, { balanced: 'متوازن', unbalanced: 'ناسازگاری' }, reconciliation.balanced ? 'balanced' : 'unbalanced',
      { balanced: 'open', unbalanced: 'decision' });
    var lines = auctionAppend(card, 'dl', 'auction-lines');
    auctionResultLine(lines, 'وضعیت', AUCTION_RECONCILE_STATUS_LABELS[reconciliation.status] || String(reconciliation.status || 'نامشخص'));
    auctionResultLine(lines, 'مجموع دریافت (ریال)', auctionNumber(reconciliation.totalCapturedRial));
    auctionResultLine(lines, 'مجموع بازپرداخت (ریال)', auctionNumber(reconciliation.totalRefundedRial));
    var issues = Array.isArray(reconciliation.issues) ? reconciliation.issues : [];
    if (issues.length) {
      var list = auctionAppend(card, 'ul', 'auction-issues');
      issues.forEach(function (issue) {
        auctionAppend(list, 'li', null, (AUCTION_ISSUE_LABELS[issue && issue.code] || 'ناسازگاری')
          + (issue && issue.code ? ' (' + String(issue.code) + ')' : ''));
      });
    }
  }

  function auctionDiscount() {
    var approved = auctionEl('auction-discount-approved');
    if (!approved || !approved.checked) return null;
    var targetField = auctionEl('auction-discount-target');
    var modeField = auctionEl('auction-discount-mode');
    var reason = auctionTextValue('auction-discount-reason');
    if (reason.length < 3) throw new Error('دلیل تخفیف حداقل ۳ نویسه باشد؛ تخفیف بدون دلیل پذیرفته نمی‌شود.');
    var raw = auctionTextValue('auction-discount-value');
    var mode = modeField && modeField.value ? modeField.value : 'flat';
    var discount = {
      target: targetField && targetField.value ? targetField.value : '',
      mode: mode, reason: reason, ownerApproved: true
    };
    if (mode === 'flat') {
      var number = Number(raw);
      if (!raw || !isFinite(number) || Math.floor(number) !== number || number < 0) {
        throw new Error('مبلغ تخفیف باید عدد صحیح نامنفی تومان باشد.');
      }
      discount.toman = number;
    } else {
      if (!/^\d{1,4}(\.\d{1,4})?$/.test(raw)) throw new Error('درصد تخفیف باید متن اعشاری ساده مثل 10 یا 7.5 باشد.');
      discount.ratePercent = raw;
    }
    return discount;
  }

  function computeAdminAuctionSettlement() {
    var discount;
    try {
      discount = auctionDiscount();
    } catch (error) { setAuctionStatus(error.message, true); return; }
    var body = auctionMoneyBody(discount ? { discount: discount } : null);
    if (!body) return;
    runAdminAuctionMoneyAction('/settlements', body, 'در حال محاسبهٔ تسویه توسط موتور هزینه…', 'محاسبهٔ تسویه انجام نشد.',
      function (data) {
        var settlement = data && data.settlement;
        if (!settlement) return 'پاسخ تسویه معتبر نیست.';
        renderAuctionSettlements(auctionEl('auction-settlement-list'), [settlement]);
        return 'تسویهٔ مرحلهٔ «' + (AUCTION_STAGE_LABELS[settlement.stage] || String(settlement.stage || 'نامشخص'))
          + '» محاسبه و ذخیره شد. ارقام را موتور هزینه ساخته است؛ پنل هیچ جمعیتی حساب نکرده است.';
      });
  }

  function loadAdminAuctionSettlements() {
    var productId = auctionSelectedLot();
    var body = auctionMoneyBody(null);
    if (!productId || !body) return;
    var host = auctionEl('auction-settlement-list');
    if (!host) return;
    if (adminAuctionActionPending) return;
    adminAuctionActionPending = true;
    var controls = auctionControls(auctionMoneyFields());
    setAuctionBusy(auctionEl('auction-load-settlements'), controls, true);
    setAuctionStatus('در حال خواندن تاریخچهٔ تسویه…', false);
    adminSessionReady.then(function () {
      return api('/api/admin/auction/lots/' + encodeURIComponent(productId) + '/settlements/' + encodeURIComponent(body.customerId));
    }).then(function (data) {
      var settlements = data && Array.isArray(data.settlements) ? data.settlements : [];
      renderAuctionSettlements(host, settlements);
      setAuctionStatus(settlements.length
        ? auctionNumber(settlements.length) + ' رکورد تسویه برای این مشتری خوانده شد؛ تازه‌ترین در بالا.'
        : 'هنوز تسویه‌ای برای این مشتری محاسبه نشده است.', false);
    }, function (error) {
      setAuctionStatus(error.message || 'خواندن تاریخچهٔ تسویه انجام نشد.', true);
    }).then(function () {
      adminAuctionActionPending = false;
      setAuctionBusy(auctionEl('auction-load-settlements'), auctionControls(auctionMoneyFields()), false);
    });
  }

  function auctionResultLine(host, label, value, needsDecision) {
    var line = auctionAppend(host, 'div', 'auction-line' + (needsDecision ? ' is-decision' : ''));
    auctionAppend(line, 'dt', null, label);
    auctionAppend(line, 'dd', null, value);
    return line;
  }

  function renderAuctionSettlements(host, settlements) {
    if (!host) return;
    clearAuctionNode(host);
    (Array.isArray(settlements) ? settlements : []).forEach(function (settlement) {
      if (!settlement || typeof settlement !== 'object') return;
      var record = settlement.record && typeof settlement.record === 'object' ? settlement.record : {};
      var card = auctionAppend(host, 'div', 'auction-record');
      var head = auctionAppend(card, 'div', 'auction-record-head');
      auctionAppend(head, 'span', 'auction-record-title', 'تسویهٔ مرحلهٔ '
        + (AUCTION_STAGE_LABELS[settlement.stage] || String(settlement.stage || 'نامشخص')));
      auctionPill(head, { invoice: 'فاکتور نهایی صادر شده', noInvoice: 'بدون فاکتور نهایی' },
        settlement.finalInvoiceIssued ? 'invoice' : 'noInvoice', { invoice: 'open', noInvoice: 'settled' });
      auctionAppend(head, 'span', 'auction-record-meta', 'موتور ' + String(settlement.engineVersion || '—')
        + ' · ' + String(settlement.tariffId || '—') + ' · ' + auctionUtc(settlement.createdAt));
      var lines = auctionAppend(card, 'dl', 'auction-lines');
      auctionResultLine(lines, 'قابل پرداخت خریدار (تومان)', settlement.buyerPayableToman == null
        ? 'تصمیم مالک لازم است' : auctionToman(settlement.buyerPayableToman), settlement.buyerPayableToman == null);
      auctionResultLine(lines, 'قابل بازگشت (ریال)', auctionMoney(settlement.refundableRial), settlement.refundableRial == null);
      auctionResultLine(lines, 'خالص فروشنده (ریال)', auctionMoney(settlement.sellerNetRial), settlement.sellerNetRial == null);
      AUCTION_SETTLEMENT_LINES.forEach(function (entry) {
        var value = record.lines ? record.lines[entry[0]] : null;
        if (value === undefined) return;
        auctionResultLine(lines, entry[1], value == null ? 'هنوز معلوم نیست' : auctionNumber(value));
      });
      if (record.discountApplied) {
        auctionResultLine(lines, 'تخفیف اعمال‌شده', String(record.discountReason || '—'));
      }
      var pending = Array.isArray(record.pendingOwnerDecisions) ? record.pendingOwnerDecisions : [];
      if (pending.length) {
        var list = auctionAppend(card, 'ul', 'auction-issues');
        pending.forEach(function (code) {
          auctionAppend(list, 'li', null, AUCTION_DECISION_NOTES[code] || ('تصمیم مالک لازم است: ' + String(code)));
        });
      }
      if (!settlement.finalInvoiceIssued) {
        auctionAppend(card, 'p', 'auction-muted', 'فاکتور نهایی فقط برای برنده‌ای صادر می‌شود که مالک او را تأیید کرده باشد. '
          + 'هزینهٔ ورود جدا و غیرقابل بازگشت است و هرگز از قیمت نهایی کسر نمی‌شود.');
      }
    });
  }

  function initializeAdminAuctionPanel() {
    var panel = auctionEl('panel-auction');
    if (!panel || panel.dataset.auctionBound === 'true') return;
    panel.dataset.auctionBound = 'true';

    var form = auctionEl('auction-tariff-form');
    if (form) form.addEventListener('submit', publishAdminAuctionTariff);
    var tariffRows = auctionEl('auction-tariff-rows');
    if (tariffRows) {
      tariffRows.addEventListener('click', function (event) {
        var button = event.target.closest ? event.target.closest('button[data-auction-action="retire"]') : null;
        if (!button) return;
        var row = button.closest('tr');
        var actions = button.parentNode;
        var tariffId = actions && actions.dataset ? actions.dataset.auctionTariff : '';
        if (!tariffId && row && row.children && row.children[0]) tariffId = String(row.children[0].textContent || '').trim();
        retireAdminAuctionTariff(tariffId);
      });
    }
    var saveLot = auctionEl('auction-save-lot');
    if (saveLot) saveLot.addEventListener('click', function () { configureAdminAuctionLot(false); });
    var openLot = auctionEl('auction-open-lot');
    if (openLot) openLot.addEventListener('click', openAdminAuctionLot);
    var closeLot = auctionEl('auction-close-lot');
    if (closeLot) closeLot.addEventListener('click', closeAdminAuctionLot);
    var recordDecision = auctionEl('auction-record-decision');
    if (recordDecision) recordDecision.addEventListener('click', recordAdminAuctionDecision);
    var recordCapture = auctionEl('auction-record-capture');
    if (recordCapture) recordCapture.addEventListener('click', recordAdminAuctionCapture);
    var recordRefund = auctionEl('auction-record-refund');
    if (recordRefund) recordRefund.addEventListener('click', recordAdminAuctionRefund);
    var reconcile = auctionEl('auction-reconcile');
    if (reconcile) reconcile.addEventListener('click', reconcileAdminAuctionSettlement);
    var compute = auctionEl('auction-compute-settlement');
    if (compute) compute.addEventListener('click', computeAdminAuctionSettlement);
    var history = auctionEl('auction-load-settlements');
    if (history) history.addEventListener('click', loadAdminAuctionSettlements);
    var refresh = auctionEl('auction-refresh');
    if (refresh) refresh.addEventListener('click', function () { loadAdminAuctionPanel(true); });
    var lotSelect = auctionEl('auction-lot-select');
    if (lotSelect) lotSelect.addEventListener('change', function () { loadAdminAuctionLot(true); });
    var participantRows = auctionEl('auction-participant-rows');
    if (participantRows) {
      participantRows.addEventListener('click', function (event) {
        var button = event.target.closest ? event.target.closest('button[data-auction-action="pick"]') : null;
        if (!button) return;
        var select = auctionEl('auction-customer');
        if (!select) return;
        select.value = String(button.dataset.auctionCustomer || '');
        setAuctionStatus('مشتری ' + String(button.dataset.auctionCustomer || '') + ' برای تسویه انتخاب شد.', false);
      });
    }
  }

  function loadAdminAuction() {
    initializeAdminAuctionPanel();
    var select = auctionEl('auction-lot-select');
    if (select && !select.options.length) fillAuctionSelect(select, [], null, '—');
    if (adminAuctionLoadedOnce) {
      loadAdminAuctionTariffs();
      loadAdminAuctionLot();
      return Promise.resolve();
    }
    adminAuctionLoadedOnce = true;
    return loadAdminProducts().then(function () {
      fillAuctionSelect(auctionEl('auction-lot-select'), auctionLotOptions(adminProductsCache), null, '—');
      return loadAdminAuctionTariffs();
    }, function () {
      fillAuctionSelect(auctionEl('auction-lot-select'), [], null, '—');
      return loadAdminAuctionTariffs().catch(function () {});
    }).catch(function () {
      setAuctionStatus(auctionSelectedLot() ? 'قواعد هزینه خوانده نشد.' : 'فهرست محصولات خوانده نشد؛ ابتدا از تب محصولات یک اثر بسازید.', true);
    });
  }

  var csrfToken = '';
  // The four public contact facts, each its own editable field, each its own site_settings key. The panel is the only
  // place a visitor-facing address or number is written, so the public page never carries a copy of its own.
  var contactFields = [
    { id: 'site-address-fa', key: 'addressFa' },
    { id: 'site-address-en', key: 'addressEn' },
    { id: 'site-phone', key: 'phone' },
    { id: 'site-phone-mobile', key: 'phoneMobile' }
  ];
  function applyContactValues(settings) {
    contactFields.forEach(function (field, index) {
      var element = document.getElementById(field.id);
      if (element) element.value = String(settings[field.key] || '');
    });
  }
  function api(path, options) {
    options = options || {};
    var headers = { Accept: 'application/json' };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (options.method && options.method !== 'GET') headers['X-CSRF-Token'] = csrfToken;
    return fetch(path, { method: options.method || 'GET', credentials: 'same-origin', headers: headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) }).then(function (response) {
      if (response.status === 401) { window.location.replace('/login/'); throw new Error('نشست پایان یافته است.'); }
      return response.json().catch(function () { return {}; }).then(function (data) { if (!response.ok) { throw new Error(data.error || 'درخواست انجام نشد.'); } return data; });
    });
  }

  var adminSessionReady = api('/api/auth/me').then(function (data) {
    csrfToken = data.csrfToken;
    return data;
  });
  adminSessionReady.catch(function () {});

  var adminProductsLoaded = false;
  var adminProductsRequest = null;
  var adminProductsCache = null;
  var adminProductSavePending = false;
  var adminEntriesLoaded = false;
  var adminEntriesRequest = null;
  var adminEntriesLoadedKey = '';
  var adminEntriesRequestKey = '';
  var adminEntriesRequestSequence = 0;
  var adminEntryActionPending = false;
  var adminPageKeys = ['rules', 'privacy', 'refunds', 'contact'];
  var adminPagesCache = Object.create(null);
  var adminPagesErrors = Object.create(null);
  var adminPagesRequests = Object.create(null);
  var adminPagesRequest = null;
  var adminPageSavePending = false;
  var adminSettingsCache = null;
  var adminGatewaysCache = null;
  var adminSettingsRequest = null;
  var adminGatewaysRequest = null;
  var adminSettingsLoadRequest = null;
  var adminSettingsSavePending = false;
  var adminAppearanceCache = null;
  var adminAppearanceRequest = null;
  var adminAppearanceSavePending = false;
  var APPEARANCE_VALUES = {
    defaultLanguage: ['fa', 'en'],
    persianFont: ['vazirmatn', 'estedad'],
    englishFont: ['inter', 'manrope']
  };
  var adminEnamadCache = null;
  var adminEnamadHasPrevious = false;
  var adminEnamadRequest = null;
  var adminEnamadSavePending = false;
  var adminSiteModeCache = null;
  var adminSiteModeRequest = null;
  var adminSiteModeSavePending = false;
  var adminSummaryCache = null;
  var adminSummaryRequest = null;
  var adminDashboardRequest = null;
  var adminDashboardLoaded = false;
  var adminSessionsCache = null;
  var adminSessionsRequest = null;
  var adminPasswordChangePending = false;
  var adminLogoutPending = false;
  var adminTotpStartPending = false;
  var adminTotpConfirmPending = false;
  var adminRecoveryPending = false;
  var adminLogoutAllPending = false;
  var adminContentSchema = null;
  var adminContentBuilt = false;
  var adminContentSaved = { fa: {}, en: {} };
  var adminContentSavedAt = { fa: null, en: null };
  var adminContentLoaded = false;
  var adminContentRequest = null;
  var adminContentSavePending = false;
  var adminContentActivePage = 'main';

  /* Tab navigation only; panel data bindings remain separate. */
  function initializeAdminTabs() {
    var tabs = Array.prototype.slice.call(document.querySelectorAll('[data-tab][aria-controls]'));
    if (!tabs.length) return;

    function activateTab(tab, moveFocus) {
      var selectedName = tab.getAttribute('data-tab');
      tabs.forEach(function (item) {
        var selected = item === tab;
        item.setAttribute('aria-selected', String(selected));
        item.classList.toggle('is-active', selected);
        item.tabIndex = selected ? 0 : -1;
        var panel = document.getElementById(item.getAttribute('aria-controls'));
        if (panel) panel.hidden = !selected;
      });
      if (moveFocus) tab.focus();
      if (selectedName === 'dashboard') loadAdminDashboard();
      if (selectedName === 'products') loadAdminProducts();
      if (selectedName === 'entries') loadAdminEntries();
      if (selectedName === 'pages') loadAdminPages();
      if (selectedName === 'content') loadAdminContent();
      if (selectedName === 'terms') loadAdminTerms();
      if (selectedName === 'status') { loadAdminSiteMode(); loadAdminEmailOutbox(); }
      if (selectedName === 'ops') loadAdminOps();
      if (selectedName === 'enamad') loadAdminEnamad();
      if (selectedName === 'settings') loadAdminSettings();
      if (selectedName === 'security') loadAdminSessions();
      if (selectedName === 'auction') loadAdminAuction();
      if (selectedName === 'fulfilment') loadAdminFulfilment();
    }

    tabs.forEach(function (tab) {
      tab.addEventListener('click', function () { activateTab(tab, false); });
      tab.addEventListener('keydown', function (event) {
        var index = tabs.indexOf(tab), next = index;
        if (event.key === 'ArrowDown' || event.key === 'ArrowRight') next = (index + 1) % tabs.length;
        else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = tabs.length - 1;
        else return;
        event.preventDefault();
        activateTab(tabs[next], true);
      });
    });

    var pageSelector = document.getElementById('page-key');
    if (pageSelector) pageSelector.addEventListener('change', loadAdminPages);
    var savePageButton = document.getElementById('save-page');
    if (savePageButton) savePageButton.addEventListener('click', saveAdminPage);
    var entryProductFilter = document.getElementById('entry-product');
    var entryPaymentFilter = document.getElementById('entry-payment');
    var entryStatusFilter = document.getElementById('entry-status');
    if (entryProductFilter) entryProductFilter.addEventListener('change', loadAdminEntries);
    if (entryPaymentFilter) entryPaymentFilter.addEventListener('change', loadAdminEntries);
    if (entryStatusFilter) entryStatusFilter.addEventListener('change', loadAdminEntries);
    var entryRows = document.getElementById('entry-rows');
    if (entryRows) {
      entryRows.addEventListener('click', function (event) {
        var button = event.target.closest('button[data-entry-action]');
        if (!button || adminEntryActionPending) return;
        var entryId = button.dataset.entryId;
        if (!entryId) return;
        if (button.dataset.entryAction === 'delete') deleteAdminEntry(entryId);
        else changeAdminEntryStatus(entryId, button.dataset.nextStatus);
      });
    }
    document.querySelectorAll('[data-open-tab]').forEach(function (trigger) {
      trigger.addEventListener('click', function () {
        var name = trigger.getAttribute('data-open-tab');
        var targetTab = tabs.find(function (tab) { return tab.getAttribute('data-tab') === name; });
        if (targetTab) activateTab(targetTab, true);
      });
    });
    var entriesExportButton = document.getElementById('export-csv');
    if (entriesExportButton) entriesExportButton.addEventListener('click', downloadAdminEntriesCsv);
    var saveSettingsButton = document.getElementById('save-settings');
    if (saveSettingsButton) saveSettingsButton.addEventListener('click', saveAdminSettings);
    var saveAppearanceButton = document.getElementById('save-appearance');
    if (saveAppearanceButton) saveAppearanceButton.addEventListener('click', saveAdminAppearance);
    bindAdminContentPanel();
    var enamadForm = document.getElementById('enamad-form');
    if (enamadForm) {
      enamadForm.addEventListener('submit', saveAdminEnamad);
      enamadForm.addEventListener('input', updateEnamadPreview);
      enamadForm.addEventListener('change', updateEnamadPreview);
    }
    var restoreEnamadButton = document.getElementById('restore-enamad');
    if (restoreEnamadButton) restoreEnamadButton.addEventListener('click', restoreAdminEnamad);
    var applySiteModeButton = document.getElementById('apply-site-mode');
    if (applySiteModeButton) applySiteModeButton.addEventListener('click', saveAdminSiteMode);
    siteModeFields().forEach(function (field) {
      if (field) field.addEventListener('change', highlightSiteModeChoice);
    });
    var refreshSiteModeButton = document.getElementById('refresh-site-mode');
    if (refreshSiteModeButton) refreshSiteModeButton.addEventListener('click', function () { loadAdminSiteMode(true); });
    var refreshOpsButton = document.getElementById('refresh-ops');
    if (refreshOpsButton) refreshOpsButton.addEventListener('click', function () { loadAdminOps(true); });
    var applyOpsButton = document.getElementById('apply-ops');
    if (applyOpsButton) applyOpsButton.addEventListener('click', saveAdminOps);
    var refreshOutboxButton = document.getElementById('refresh-email-outbox');
    if (refreshOutboxButton) refreshOutboxButton.addEventListener('click', function () { loadAdminEmailOutbox(true); });
    var refreshTermsButton = document.getElementById('refresh-terms');
    if (refreshTermsButton) refreshTermsButton.addEventListener('click', function () { loadAdminTerms(true); });
    var saveTermsButton = document.getElementById('save-terms-draft');
    if (saveTermsButton) saveTermsButton.addEventListener('click', saveAdminTermsDraft);
    var publishTermsButton = document.getElementById('publish-terms');
    if (publishTermsButton) publishTermsButton.addEventListener('click', publishAdminTerms);
    var termsVersionRows = document.getElementById('terms-version-rows');
    if (termsVersionRows) {
      termsVersionRows.addEventListener('click', function (event) {
        var button = event.target.closest('button[data-terms-action]');
        if (!button) return;
        if (button.dataset.termsAction === 'view') viewAdminTermsVersion(button.dataset.termsVersion);
        else restoreAdminTerms(button.dataset.termsVersion);
      });
    }
    bindAdminTermsDraft();
    var passwordForm = document.getElementById('password-form');
    if (passwordForm) passwordForm.addEventListener('submit', submitAdminPasswordChange);
    var logoutButton = document.getElementById('logout');
    if (logoutButton) logoutButton.addEventListener('click', submitAdminLogout);
    var setupTotpButton = document.getElementById('setup-totp');
    if (setupTotpButton) setupTotpButton.addEventListener('click', startAdminTotpSetup);
    var confirmTotpButton = document.getElementById('confirm-totp');
    if (confirmTotpButton) confirmTotpButton.addEventListener('click', submitAdminTotpConfirmation);
    var recoveryButton = document.getElementById('recovery-codes');
    if (recoveryButton) recoveryButton.addEventListener('click', regenerateAdminRecoveryCodes);
    var logoutAllButton = document.getElementById('logout-all');
    if (logoutAllButton) logoutAllButton.addEventListener('click', submitAdminLogoutAll);
    initializeAdminProductForm();
    initializeAdminAuctionPanel();
    initializeAdminFulfilmentPanel();

    var initiallySelected = tabs.find(function (tab) { return tab.getAttribute('aria-selected') === 'true'; }) || tabs[0];
    activateTab(initiallySelected, false);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initializeAdminTabs, { once: true });
  } else {
    initializeAdminTabs();
  }

  function formatAdminSessionTime(value) {
    if (typeof value !== 'number' || !isFinite(value)) return '\u2014';
    var date = new Date(value);
    return isNaN(date.getTime()) ? '\u2014' : date.toLocaleString('fa-IR');
  }

  function renderAdminSessions(sessions, message) {
    var list = document.getElementById('session-list');
    if (!list) return;
    while (list.firstChild) list.removeChild(list.firstChild);

    if (message) {
      var notice = document.createElement('p');
      notice.className = 'muted';
      notice.setAttribute('role', 'status');
      notice.textContent = message;
      list.appendChild(notice);
    }
    if (!sessions) return;
    if (!sessions.length) {
      var empty = document.createElement('p');
      empty.className = 'muted';
      empty.textContent = 'نشست فعالی ثبت نشده است.';
      list.appendChild(empty);
      return;
    }

    sessions.forEach(function (session) {
      if (!session || typeof session !== 'object') return;
      var row = document.createElement('div');
      row.className = 'session-row';
      var details = document.createElement('div');
      details.className = 'session-details';
      var label = document.createElement('strong');
      label.textContent = session.current === true ? 'این دستگاه' : 'نشست دیگر';
      var times = document.createElement('small');
      times.textContent = 'ایجاد: ' + formatAdminSessionTime(session.createdAt) +
        ' · آخرین فعالیت: ' + formatAdminSessionTime(session.lastSeenAt) +
        ' · انقضا: ' + formatAdminSessionTime(session.expiresAt);
      details.appendChild(label);
      details.appendChild(times);
      row.appendChild(details);
      list.appendChild(row);
    });
  }

  function loadAdminSessions() {
    var list = document.getElementById('session-list');
    if (!list) return Promise.resolve();
    if (adminSessionsRequest) return adminSessionsRequest;

    if (adminSessionsCache) {
      renderAdminSessions(adminSessionsCache, 'در حال تازه‌سازی نشست‌ها...');
    } else {
      renderAdminSessions(null, 'در حال بارگذاری نشست‌ها...');
    }

    var request = adminSessionReady.then(function () {
      return api('/api/admin/sessions');
    }).then(function (data) {
      if (!data || !Array.isArray(data.sessions)) throw new Error('پاسخ نشست‌ها معتبر نیست.');
      adminSessionsCache = data.sessions;
      renderAdminSessions(adminSessionsCache);
      return adminSessionsCache;
    }).catch(function () {
      if (adminSessionsCache) {
        renderAdminSessions(adminSessionsCache, 'تازه‌سازی نشست‌ها ناموفق بود؛ برای تلاش دوباره این بخش را ببندید و باز کنید.');
      } else {
        renderAdminSessions(null, 'بارگذاری نشست‌ها ناموفق بود؛ برای تلاش دوباره این بخش را ببندید و باز کنید.');
      }
      return null;
    }).then(function (result) {
      adminSessionsRequest = null;
      return result;
    });
    adminSessionsRequest = request;
    return request;
  }

  function clearAdminPasswordInputs(fields) {
    fields.forEach(function (field) { if (field) field.value = ''; });
  }

  function setAdminPasswordStatus(message, isError) {
    var status = document.getElementById('password-error');
    if (!status) return;
    status.textContent = message;
    status.hidden = !message;
    status.classList.toggle('form-error', Boolean(isError));
    status.classList.toggle('muted', Boolean(message) && !isError);
  }

  function setAdminPasswordToast(message, isError) {
    var toast = document.getElementById('toast');
    if (!toast) return;
    toast.textContent = message;
    toast.classList.toggle('error', Boolean(isError));
    toast.hidden = !message;
  }

  function submitAdminPasswordChange(event) {
    event.preventDefault();
    if (adminPasswordChangePending) return;

    var currentPassword = document.getElementById('current-password');
    var newPassword = document.getElementById('new-password');
    var confirmPassword = document.getElementById('confirm-password');
    var totpCode = document.getElementById('password-totp');
    var form = document.getElementById('password-form');
    var button = form && form.querySelector('button[type="submit"]');
    if (!currentPassword || !newPassword || !confirmPassword || !totpCode || !button) return;

    var fields = [currentPassword, newPassword, confirmPassword, totpCode];
    if (newPassword.value !== confirmPassword.value) {
      clearAdminPasswordInputs(fields);
      setAdminPasswordStatus('گذرواژهٔ تازه و تکرار آن یکسان نیستند. همهٔ فیلدها پاک شدند؛ دوباره وارد کنید.', true);
      return;
    }

    var originalButtonDisabled = button.disabled;
    var originalFieldDisabled = fields.map(function (field) { return field.disabled; });
    adminPasswordChangePending = true;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    fields.forEach(function (field) { field.disabled = true; });
    setAdminPasswordStatus('در حال تغییر گذرواژه...', false);
    setAdminPasswordToast('در حال تغییر گذرواژه...', false);

    adminSessionReady.then(function () {
      return api('/api/admin/password', {
        method: 'POST',
        body: {
          currentPassword: currentPassword.value,
          newPassword: newPassword.value,
          totpCode: totpCode.value
        }
      });
    }).then(function (result) {
      if (!result || result.ok !== true || result.signedOutEverywhere !== true) {
        throw new Error('پاسخ تأیید تغییر گذرواژه معتبر نیست.');
      }
      clearAdminPasswordInputs(fields);
      setAdminPasswordStatus('گذرواژه تغییر کرد و همهٔ نشست‌ها بسته شدند؛ در حال انتقال به صفحهٔ ورود...', false);
      setAdminPasswordToast('گذرواژه تغییر کرد و همهٔ نشست‌ها بسته شدند.', false);
      window.setTimeout(function () { window.location.replace('/login/'); }, 1400);
    }).catch(function (error) {
      clearAdminPasswordInputs(fields);
      var message = error && error.message ? error.message : 'تغییر گذرواژه انجام نشد.';
      setAdminPasswordStatus(message, true);
      setAdminPasswordToast(message, true);
    }).then(function () {
      fields.forEach(function (field, index) { field.disabled = originalFieldDisabled[index]; });
      button.disabled = originalButtonDisabled;
      button.removeAttribute('aria-busy');
      adminPasswordChangePending = false;
    });
  }

  function showAdminToast(message, isError) {
    var toast = document.getElementById('toast');
    if (!toast) return;
    toast.textContent = message;
    toast.classList.toggle('error', Boolean(isError));
    toast.hidden = !message;
  }

  function setSecurityStatus(message, isError) {
    var status = document.getElementById('security-status');
    if (!status) return;
    status.textContent = message;
    status.classList.toggle('form-error', Boolean(isError));
    status.classList.toggle('muted', !isError);
  }

  function renderRecoveryCodes(codes) {
    var output = document.getElementById('recovery-output');
    var list = document.getElementById('recovery-list');
    if (!output || !list || !Array.isArray(codes)) return;
    while (list.firstChild) list.removeChild(list.firstChild);
    codes.forEach(function (code) {
      var item = document.createElement('li');
      var value = document.createElement('code');
      value.dir = 'ltr';
      value.textContent = String(code);
      item.appendChild(value);
      list.appendChild(item);
    });
    output.hidden = false;
  }

  function readSecurityCode(fieldId, message) {
    var field = document.getElementById(fieldId);
    if (!field) return null;
    var code = field.value.trim();
    if (!/^\d{6}$/.test(code)) {
      setSecurityStatus(message, true);
      field.focus();
      return null;
    }
    return { field: field, code: code };
  }

  function submitAdminLogout() {
    if (adminLogoutPending) return;
    var button = document.getElementById('logout');
    if (!button) return;
    adminLogoutPending = true;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    adminSessionReady.catch(function () {}).then(function () {
      return api('/api/auth/logout', { method: 'POST' });
    }).then(function () {
      window.location.replace('/login/');
    }).catch(function (error) {
      showAdminToast(error && error.message ? error.message : 'خروج انجام نشد.', true);
      adminLogoutPending = false;
      button.disabled = false;
      button.removeAttribute('aria-busy');
    });
  }

  function startAdminTotpSetup() {
    if (adminTotpStartPending) return;
    var button = document.getElementById('setup-totp');
    var input = readSecurityCode('totp-reauth-code', 'برای شروع، کد شش‌رقمی فعلی برنامه را وارد کنید.');
    if (!button || !input) return;
    var details = document.getElementById('totp-setup-details');
    var totpField = document.querySelector('.totp-field');
    var totpCode = document.getElementById('totp-code');
    var confirmButton = document.getElementById('confirm-totp');

    adminTotpStartPending = true;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    input.field.disabled = true;
    setSecurityStatus('در حال ساخت کلید تازهٔ TOTP...', false);

    adminSessionReady.then(function () {
      return api('/api/admin/totp/start', { method: 'POST', body: { currentTotpCode: input.code } });
    }).then(function (data) {
      if (!data || typeof data.secret !== 'string' || typeof data.otpauthUrl !== 'string') {
        throw new Error('پاسخ راه‌اندازی TOTP معتبر نیست.');
      }
      var secret = document.getElementById('totp-secret');
      var uri = document.getElementById('totp-uri');
      if (secret) secret.textContent = data.secret;
      if (uri) uri.textContent = data.otpauthUrl;
      if (details) details.hidden = false;
      if (totpField) totpField.hidden = false;
      if (confirmButton) confirmButton.hidden = false;
      if (totpCode) { totpCode.value = ''; totpCode.focus(); }
      input.field.value = '';
      setSecurityStatus('کلید تازه ساخته شد؛ کد برنامه برای کلید تازه را وارد و تأیید کنید. کلید قبلی تا تأیید فعال است.', false);
    }).catch(function (error) {
      input.field.value = '';
      setSecurityStatus(error && error.message ? error.message : 'راه‌اندازی TOTP انجام نشد.', true);
    }).then(function () {
      input.field.disabled = false;
      button.disabled = false;
      button.removeAttribute('aria-busy');
      adminTotpStartPending = false;
    });
  }

  function submitAdminTotpConfirmation() {
    if (adminTotpConfirmPending) return;
    var button = document.getElementById('confirm-totp');
    var input = readSecurityCode('totp-code', 'کد شش‌رقمی کلید تازه را وارد کنید.');
    if (!button || !input) return;

    adminTotpConfirmPending = true;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    input.field.disabled = true;
    setSecurityStatus('در حال تأیید کلید تازه...', false);

    adminSessionReady.then(function () {
      return api('/api/admin/totp/confirm', { method: 'POST', body: { code: input.code } });
    }).then(function (data) {
      if (!data || !Array.isArray(data.recoveryCodes)) throw new Error('پاسخ تأیید TOTP معتبر نیست.');
      renderRecoveryCodes(data.recoveryCodes);
      var details = document.getElementById('totp-setup-details');
      var totpField = document.querySelector('.totp-field');
      if (details) details.hidden = true;
      if (totpField) totpField.hidden = true;
      button.hidden = true;
      input.field.value = '';
      setSecurityStatus('کلید تازهٔ TOTP فعال شد و کدهای بازیابی تازه ساخته شدند. کدها فقط همین یک بار نمایش داده می‌شوند.', false);
      showAdminToast('کلید TOTP چرخش کرد و کدهای بازیابی تازه ساخته شدند.', false);
    }).catch(function (error) {
      input.field.value = '';
      setSecurityStatus(error && error.message ? error.message : 'تأیید کلید تازه انجام نشد.', true);
    }).then(function () {
      input.field.disabled = false;
      button.disabled = false;
      button.removeAttribute('aria-busy');
      adminTotpConfirmPending = false;
    });
  }

  function regenerateAdminRecoveryCodes() {
    if (adminRecoveryPending) return;
    var button = document.getElementById('recovery-codes');
    var input = readSecurityCode('totp-reauth-code', 'برای ساخت دوبارهٔ کدهای بازیابی، کد شش‌رقمی فعلی برنامه را وارد کنید.');
    if (!button || !input) return;

    adminRecoveryPending = true;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    input.field.disabled = true;
    setSecurityStatus('در حال ساخت دوبارهٔ کدهای بازیابی...', false);

    adminSessionReady.then(function () {
      return api('/api/admin/recovery/regenerate', { method: 'POST', body: { totpCode: input.code } });
    }).then(function (data) {
      if (!data || !Array.isArray(data.recoveryCodes)) throw new Error('پاسخ کدهای بازیابی معتبر نیست.');
      renderRecoveryCodes(data.recoveryCodes);
      input.field.value = '';
      setSecurityStatus('کدهای بازیابی قبلی باطل و کدهای تازه ساخته شدند. کدها فقط همین یک بار نمایش داده می‌شوند.', false);
      showAdminToast('کدهای بازیابی تازه ساخته شدند.', false);
    }).catch(function (error) {
      input.field.value = '';
      setSecurityStatus(error && error.message ? error.message : 'ساخت دوبارهٔ کدهای بازیابی انجام نشد.', true);
    }).then(function () {
      input.field.disabled = false;
      button.disabled = false;
      button.removeAttribute('aria-busy');
      adminRecoveryPending = false;
    });
  }

  function submitAdminLogoutAll() {
    if (adminLogoutAllPending) return;
    var button = document.getElementById('logout-all');
    var input = readSecurityCode('totp-reauth-code', 'برای خروج از همهٔ نشست‌ها، کد شش‌رقمی فعلی برنامه را وارد کنید.');
    if (!button || !input) return;

    adminLogoutAllPending = true;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    input.field.disabled = true;
    setSecurityStatus('در حال بستن همهٔ نشست‌ها...', false);

    adminSessionReady.then(function () {
      return api('/api/admin/sessions/logout-all', { method: 'POST', body: { totpCode: input.code } });
    }).then(function () {
      input.field.value = '';
      setSecurityStatus('همهٔ نشست‌ها بسته شدند؛ در حال انتقال به صفحهٔ ورود...', false);
      window.setTimeout(function () { window.location.replace('/login/'); }, 1200);
    }).catch(function (error) {
      input.field.value = '';
      setSecurityStatus(error && error.message ? error.message : 'خروج از همهٔ نشست‌ها انجام نشد.', true);
      input.field.disabled = false;
      button.disabled = false;
      button.removeAttribute('aria-busy');
      adminLogoutAllPending = false;
    });
  }

  function fetchAdminPage(key) {
    if (Object.prototype.hasOwnProperty.call(adminPagesCache, key)) {
      return Promise.resolve(adminPagesCache[key]);
    }
    if (adminPagesRequests[key]) return adminPagesRequests[key];

    var request = adminSessionReady.then(function () {
      return api('/api/admin/pages/' + encodeURIComponent(key));
    }).then(function (page) {
      if (!page || typeof page.markdown !== 'string') throw new Error('ساختار پاسخ صفحه معتبر نیست.');
      adminPagesCache[key] = page;
      delete adminPagesErrors[key];
      return page;
    }).then(function (page) {
      delete adminPagesRequests[key];
      return page;
    }, function (error) {
      delete adminPagesRequests[key];
      adminPagesErrors[key] = error;
      throw error;
    });
    adminPagesRequests[key] = request;
    return request;
  }

  function loadAdminPages() {
    var selector = document.getElementById('page-key');
    var content = document.getElementById('page-content');
    var status = document.getElementById('page-status');
    if (!selector || !content || !status) return Promise.resolve();

    function renderSelectedPage() {
      var key = selector.value;
      if (adminPageKeys.indexOf(key) === -1) return;
      if (Object.prototype.hasOwnProperty.call(adminPagesCache, key)) {
        content.value = adminPagesCache[key].markdown;
        status.textContent = '';
      } else {
        content.value = '';
        var error = adminPagesErrors[key];
        status.textContent = error
          ? 'خطا در دریافت صفحه: ' + (error.message || 'درخواست انجام نشد.')
          : 'در حال بارگذاری صفحه...';
      }
    }

    if (adminPageKeys.indexOf(selector.value) === -1) return Promise.resolve();
    content.value = '';
    status.textContent = 'در حال بارگذاری صفحات...';
    if (adminPagesRequest) return adminPagesRequest.then(renderSelectedPage);

    var missingKeys = adminPageKeys.filter(function (key) {
      return !Object.prototype.hasOwnProperty.call(adminPagesCache, key);
    });
    adminPagesRequest = Promise.all(missingKeys.map(function (key) {
      return fetchAdminPage(key).catch(function () {});
    })).then(function () {
      adminPagesRequest = null;
      renderSelectedPage();
    });
    return adminPagesRequest;
  }

  function saveAdminPage() {
    var selector = document.getElementById('page-key');
    var content = document.getElementById('page-content');
    var status = document.getElementById('page-status');
    var button = document.getElementById('save-page');
    if (!selector || !content || !status || !button || adminPageSavePending) return;

    function setPageSaveStatus(message, isError) {
      status.textContent = message;
      var toast = document.getElementById('toast');
      if (toast) {
        toast.textContent = message;
        toast.classList.toggle('error', Boolean(isError));
        toast.hidden = false;
      }
    }

    var key = selector.value;
    if (adminPageKeys.indexOf(key) === -1) {
      setPageSaveStatus('صفحهٔ انتخاب‌شده معتبر نیست.', true);
      return;
    }

    var markdown = content.value;
    var selectorWasDisabled = selector.disabled;
    var contentWasDisabled = content.disabled;
    var buttonWasDisabled = button.disabled;
    adminPageSavePending = true;
    selector.disabled = true;
    content.disabled = true;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    setPageSaveStatus('در حال ذخیرهٔ صفحه...', false);

    Promise.resolve(adminPagesRequest).then(function () {
      return adminSessionReady;
    }).then(function () {
      return api('/api/admin/pages/' + encodeURIComponent(key), {
        method: 'PUT',
        body: { markdown: markdown }
      });
    }).then(function () {
      delete adminPagesCache[key];
      delete adminPagesErrors[key];
      return fetchAdminPage(key).then(function (page) {
        content.value = page.markdown;
        setPageSaveStatus('صفحه ذخیره و دوباره بارگذاری شد.', false);
      }, function (error) {
        setPageSaveStatus('صفحه ذخیره شد، اما بارگذاری دوباره ناموفق بود: ' + (error.message || 'خطا در دریافت صفحه.'), true);
      });
    }).catch(function (error) {
      setPageSaveStatus('ذخیرهٔ صفحه ناموفق بود: ' + (error.message || 'درخواست انجام نشد.'), true);
    }).then(function () {
      selector.disabled = selectorWasDisabled;
      content.disabled = contentWasDisabled;
      button.disabled = buttonWasDisabled;
      button.removeAttribute('aria-busy');
      adminPageSavePending = false;
    });
  }

  function makeAdminSettingsReadOnly() {
    var panel = document.getElementById('panel-settings');
    if (!panel) return;
    var writableIds = contactFields.map(function (field) { return field.id; });
    panel.querySelectorAll('input').forEach(function (control) {
      if (control.type === 'checkbox' || control.type === 'radio') control.disabled = true;
      else control.readOnly = writableIds.indexOf(control.id) === -1;
    });
    panel.querySelectorAll('select, button').forEach(function (control) { control.disabled = true; });
  }

  function setAdminSettingsSaveMessage(message, isError) {
    var toast = document.getElementById('toast');
    if (!toast) return;
    toast.textContent = message;
    toast.classList.toggle('error', Boolean(isError));
    toast.hidden = false;
  }

  function normalizeAdminAppearance(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('ساختار پاسخ ظاهر عمومی معتبر نیست.');
    var clean = {};
    Object.keys(APPEARANCE_VALUES).forEach(function (key) {
      if (APPEARANCE_VALUES[key].indexOf(value[key]) === -1) throw new Error('مقدار تنظیمات ظاهر عمومی معتبر نیست.');
      clean[key] = value[key];
    });
    return clean;
  }

  function appearanceControls() {
    return {
      language: document.getElementById('public-default-language'),
      faFont: document.getElementById('public-font-fa'),
      enFont: document.getElementById('public-font-en'),
      button: document.getElementById('save-appearance')
    };
  }

  function setAppearanceStatus(message, state) {
    var status = document.getElementById('appearance-status');
    if (!status) return;
    status.textContent = message;
    status.classList.toggle('error', state === 'error');
    status.classList.toggle('success', state === 'success');
  }

  function renderAdminAppearance(appearance) {
    var controls = appearanceControls();
    if (controls.language) controls.language.value = appearance.defaultLanguage;
    if (controls.faFont) controls.faFont.value = appearance.persianFont;
    if (controls.enFont) controls.enFont.value = appearance.englishFont;
    [controls.language, controls.faFont, controls.enFont].forEach(function (control) {
      if (control) control.disabled = adminAppearanceSavePending || !adminAppearanceCache;
    });
    if (controls.button) controls.button.disabled = adminAppearanceSavePending || !adminAppearanceCache;
  }

  function fetchAdminAppearance() {
    if (adminAppearanceCache) return Promise.resolve(adminAppearanceCache);
    if (adminAppearanceRequest) return adminAppearanceRequest;
    adminAppearanceRequest = adminSessionReady.then(function () {
      return api('/api/admin/settings/appearance');
    }).then(function (data) {
      if (!data || !data.appearance) throw new Error('ساختار پاسخ ظاهر عمومی معتبر نیست.');
      adminAppearanceCache = normalizeAdminAppearance(data.appearance);
      return adminAppearanceCache;
    }).then(function (appearance) {
      adminAppearanceRequest = null;
      return appearance;
    }, function (error) {
      adminAppearanceRequest = null;
      throw error;
    });
    return adminAppearanceRequest;
  }

  function loadAdminAppearance(force) {
    var controls = appearanceControls();
    if (!controls.language || !controls.faFont || !controls.enFont) return Promise.resolve(null);
    [controls.language, controls.faFont, controls.enFont].forEach(function (control) { control.disabled = true; });
    if (controls.button) controls.button.disabled = true;
    if (adminAppearanceCache) {
      renderAdminAppearance(adminAppearanceCache);
      setAppearanceStatus('تنظیمات ظاهر عمومی بارگذاری شد.', '');
      return Promise.resolve(adminAppearanceCache);
    }
    setAppearanceStatus('در حال بارگذاری تنظیمات ظاهر…', '');
    return fetchAdminAppearance().then(function (appearance) {
      renderAdminAppearance(appearance);
      setAppearanceStatus('تنظیمات ظاهر عمومی بارگذاری شد.', '');
      return appearance;
    }, function (error) {
      setAppearanceStatus(error.message || 'دریافت تنظیمات ظاهر عمومی انجام نشد.', 'error');
      return null;
    });
  }

  function saveAdminAppearance() {
    var controls = appearanceControls();
    if (!controls.language || !controls.faFont || !controls.enFont || !controls.button || adminAppearanceSavePending) return;
    var payload;
    try {
      payload = normalizeAdminAppearance({
        defaultLanguage: controls.language.value,
        persianFont: controls.faFont.value,
        englishFont: controls.enFont.value
      });
    } catch (error) {
      setAppearanceStatus(error.message, 'error');
      return;
    }
    adminAppearanceSavePending = true;
    controls.button.disabled = true;
    controls.button.setAttribute('aria-busy', 'true');
    [controls.language, controls.faFont, controls.enFont].forEach(function (control) { control.disabled = true; });
    setAppearanceStatus('در حال ذخیرهٔ تنظیمات ظاهر عمومی…', '');
    adminSessionReady.then(function () {
      return api('/api/admin/settings/appearance', { method: 'PUT', body: payload });
    }).then(function (data) {
      if (!data || !data.appearance) throw new Error('ساختار پاسخ ذخیرهٔ ظاهر عمومی معتبر نیست.');
      adminAppearanceCache = normalizeAdminAppearance(data.appearance);
      renderAdminAppearance(adminAppearanceCache);
      setAppearanceStatus('تنظیمات ظاهر عمومی ذخیره شد و از این پس روی صفحه‌های عمومی اعمال می‌شود.', 'success');
    }).catch(function (error) {
      renderAdminAppearance(adminAppearanceCache || {
        defaultLanguage: controls.language.value,
        persianFont: controls.faFont.value,
        englishFont: controls.enFont.value
      });
      setAppearanceStatus(error.message || 'ذخیرهٔ تنظیمات ظاهر عمومی انجام نشد.', 'error');
    }).then(function () {
      adminAppearanceSavePending = false;
      [controls.language, controls.faFont, controls.enFont].forEach(function (control) { control.disabled = false; });
      controls.button.disabled = false;
      controls.button.removeAttribute('aria-busy');
    });
  }

  /* Editable public copy. The form is built from the schema the API serves, so a field can only appear here if the
     write path accepts it. Every string reaches the DOM through textContent or input.value, never innerHTML. */
  function contentLanguages() { return ['fa', 'en']; }

  function contentFormatNumber(value) {
    try { return new Intl.NumberFormat('fa-IR').format(Number(value) || 0); } catch (_) { return String(value); }
  }

  function formatContentTime(value) {
    if (!value) return '—';
    var date = new Date(value);
    return isNaN(date.getTime()) ? '—' : date.toLocaleString('fa-IR');
  }

  function contentHost() { return document.getElementById('content-groups'); }

  function contentInputs() {
    var host = contentHost();
    if (!host || typeof host.querySelectorAll !== 'function') return [];
    return Array.prototype.slice.call(host.querySelectorAll('[data-lang][data-key]'));
  }

  function setContentStatus(message, state) {
    var status = document.getElementById('content-status');
    if (!status) return;
    status.textContent = message;
    status.classList.toggle('error', state === 'error');
    status.classList.toggle('success', state === 'success');
  }

  function setContentSummary(text, isDirty) {
    var summary = document.getElementById('content-summary');
    if (!summary) return;
    summary.textContent = text;
    summary.classList.toggle('is-dirty', Boolean(isDirty));
  }

  function normalizeContentMap(value) {
    var clean = Object.create(null);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return clean;
    Object.keys(value).forEach(function (key) {
      if (typeof value[key] === 'string' && value[key]) clean[key] = value[key];
    });
    return clean;
  }

  function contentDraft() {
    var draft = { fa: Object.create(null), en: Object.create(null) };
    contentInputs().forEach(function (control) {
      var language = control.getAttribute('data-lang');
      var key = control.getAttribute('data-key');
      if (!draft[language] || !key) return;
      var value = String(control.value || '').trim();
      if (value) draft[language][key] = value;
    });
    return draft;
  }

  function buildContentField(field) {
    var row = document.createElement('div');
    row.className = 'content-field';
    row.setAttribute('data-key', field.key);

    var head = document.createElement('div');
    head.className = 'content-field-head';
    var label = document.createElement('span');
    label.className = 'content-field-label';
    label.textContent = field.label;
    head.appendChild(label);
    if (field.shared) {
      var badge = document.createElement('span');
      badge.className = 'content-badge';
      badge.textContent = 'مشترک در هر دو صفحه';
      head.appendChild(badge);
    }
    var state = document.createElement('span');
    state.className = 'content-field-state';
    state.textContent = 'پیش‌فرض نسخه';
    head.appendChild(state);
    row.appendChild(head);

    var key = document.createElement('p');
    key.className = 'content-field-key';
    key.setAttribute('dir', 'ltr');
    key.textContent = field.key;
    row.appendChild(key);

    var grid = document.createElement('div');
    grid.className = 'content-field-grid';
    contentLanguages().forEach(function (language) {
      var wrap = document.createElement('label');
      wrap.className = 'content-lang content-lang-' + language;
      var caption = document.createElement('span');
      caption.className = 'content-lang-name';
      caption.textContent = language === 'fa' ? 'فارسی' : 'English';
      wrap.appendChild(caption);
      var control = document.createElement(field.multiline ? 'textarea' : 'input');
      if (!field.multiline) control.type = 'text';
      control.setAttribute('data-lang', language);
      control.setAttribute('data-key', field.key);
      control.setAttribute('maxlength', String(field.max));
      control.setAttribute('autocomplete', 'off');
      control.setAttribute('dir', language === 'en' ? 'ltr' : 'rtl');
      if (field.multiline) control.rows = field.max > 600 ? 5 : 3;
      control.placeholder = 'خالی بماند تا متن پیش‌فرض نسخه نمایش داده شود';
      wrap.appendChild(control);
      var counter = document.createElement('small');
      counter.className = 'content-count';
      counter.setAttribute('data-counter', language);
      wrap.appendChild(counter);
      grid.appendChild(wrap);
    });
    row.appendChild(grid);
    return row;
  }

  function buildContentGroups(schema) {
    var host = contentHost();
    if (!host) return;
    host.textContent = '';
    schema.forEach(function (page) {
      var group = document.createElement('div');
      group.className = 'content-page';
      group.id = 'content-group-' + page.id;
      group.setAttribute('role', 'tabpanel');
      group.setAttribute('aria-labelledby', 'content-tab-' + page.id);
      group.hidden = page.id !== adminContentActivePage;
      page.sections.forEach(function (section, index) {
        var details = document.createElement('details');
        details.className = 'content-section';
        details.open = index === 0;
        var summary = document.createElement('summary');
        var title = document.createElement('span');
        title.textContent = section.label;
        var count = document.createElement('small');
        count.textContent = contentFormatNumber(section.fields.length) + ' فیلد';
        summary.appendChild(title);
        summary.appendChild(count);
        details.appendChild(summary);
        var body = document.createElement('div');
        body.className = 'content-section-body';
        section.fields.forEach(function (field) { body.appendChild(buildContentField(field)); });
        details.appendChild(body);
        group.appendChild(details);
      });
      host.appendChild(group);
    });
    adminContentBuilt = true;
  }

  function updateContentFieldStates() {
    var dirty = { fa: 0, en: 0 };
    var overrides = { fa: 0, en: 0 };
    var rowStates = [];
    contentInputs().forEach(function (control) {
      var language = control.getAttribute('data-lang');
      var key = control.getAttribute('data-key');
      var saved = adminContentSaved[language] || Object.create(null);
      var value = String(control.value || '').trim();
      var isDirty = value !== String(saved[key] || '');
      if (isDirty) dirty[language] += 1;
      if (value) overrides[language] += 1;
      var row = control.closest ? control.closest('.content-field') : null;
      if (!row) return;
      var rowState = null;
      for (var i = 0; i < rowStates.length; i += 1) { if (rowStates[i].row === row) { rowState = rowStates[i]; break; } }
      if (!rowState) { rowState = { row: row, dirty: 0, filled: 0 }; rowStates.push(rowState); }
      if (isDirty) rowState.dirty += 1;
      if (value) rowState.filled += 1;
      var counter = row.querySelector('[data-counter="' + language + '"]');
      if (counter) {
        var max = Number(control.getAttribute('maxlength') || 0);
        counter.textContent = contentFormatNumber(Array.from(value).length) + ' از ' + contentFormatNumber(max) + ' نویسه';
      }
    });
    /* One row holds both languages, so its badge is the union of the two. Deciding it per control let the clean
       English half erase the dirty Persian half a moment later and leave an unsaved edit labelled «پیش‌فرض نسخه». */
    rowStates.forEach(function (state) {
      var rowDirty = state.dirty > 0;
      state.row.classList.toggle('is-dirty', rowDirty);
      state.row.classList.toggle('has-override', state.filled > 0);
      var chip = state.row.querySelector('.content-field-state');
      if (chip) {
        chip.textContent = rowDirty ? 'تغییر ذخیره‌نشده' : (state.filled > 0 ? 'ذخیره‌شده' : 'پیش‌فرض نسخه');
        chip.classList.toggle('is-dirty', rowDirty);
        chip.classList.toggle('is-saved', !rowDirty && state.filled > 0);
      }
    });
    var total = dirty.fa + dirty.en;
    setContentSummary(total
      ? contentFormatNumber(total) + ' تغییر ذخیره‌نشده (فارسی ' + contentFormatNumber(dirty.fa) + '، انگلیسی ' + contentFormatNumber(dirty.en) + ')'
      : 'همه‌چیز ذخیره شده', total > 0);
    var save = document.getElementById('save-content');
    var revert = document.getElementById('revert-content');
    if (save) save.disabled = adminContentSavePending || !adminContentLoaded || total === 0;
    if (revert) revert.disabled = adminContentSavePending || !adminContentLoaded || total === 0;
    return { dirty: dirty, overrides: overrides };
  }

  function applySavedContent() {
    contentInputs().forEach(function (control) {
      var stored = adminContentSaved[control.getAttribute('data-lang')] || Object.create(null);
      control.value = stored[control.getAttribute('data-key')] || '';
    });
    updateContentFieldStates();
  }

  function setContentControlsDisabled(disabled) {
    contentInputs().forEach(function (control) { control.disabled = disabled; });
    // Re-enabling must not outvote the dirty state: only updateContentFieldStates() decides whether save/revert apply.
    if (!disabled) { updateContentFieldStates(); return; }
    var save = document.getElementById('save-content');
    var revert = document.getElementById('revert-content');
    if (revert) revert.disabled = true;
    if (save) save.disabled = true;
  }

  function renderAdminContent(data) {
    if (!data || !Array.isArray(data.schema) || !data.schema.length) throw new Error('ساختار پاسخ متن‌ها معتبر نیست.');
    adminContentSchema = data.schema;
    adminContentSaved = { fa: normalizeContentMap(data.fa), en: normalizeContentMap(data.en) };
    if (data.savedAt) adminContentSavedAt = { fa: data.savedAt.fa || null, en: data.savedAt.en || null };
    if (!adminContentBuilt) buildContentGroups(adminContentSchema);
    applySavedContent();
    adminContentLoaded = true;
    activateContentPage(adminContentActivePage);
  }

  function contentSavedStatement() {
    return 'متن دلخواه فارسی: ' + contentFormatNumber(countOverrides('fa')) + '، آخرین ذخیره ' + formatContentTime(adminContentSavedAt.fa) +
      ' · متن دلخواه انگلیسی: ' + contentFormatNumber(countOverrides('en')) + '، آخرین ذخیره ' + formatContentTime(adminContentSavedAt.en);
  }

  function countOverrides(language) {
    var map = adminContentSaved[language] || Object.create(null);
    return Object.keys(map).length;
  }

  function loadAdminContent(force) {
    if (!contentHost()) return Promise.resolve(null);
    if (adminContentLoaded && !force) {
      setContentControlsDisabled(false);
      setContentStatus('متن‌ها آماده است. ' + contentSavedStatement(), '');
      updateContentFieldStates();
      return Promise.resolve(adminContentSaved);
    }
    if (adminContentRequest) return Promise.resolve(null);
    setContentControlsDisabled(true);
    setContentStatus('در حال بارگذاری متن‌ها…', '');
    adminContentRequest = adminSessionReady.then(function () {
      return api('/api/admin/content');
    }).then(function (data) {
      adminContentRequest = null;
      renderAdminContent(data);
      setContentControlsDisabled(false);
      setContentStatus('متن‌ها بارگذاری شد. ' + contentSavedStatement(), '');
      return adminContentSaved;
    }, function (error) {
      adminContentRequest = null;
      setContentControlsDisabled(false);
      setContentStatus(error.message || 'دریافت متن‌ها انجام نشد.', 'error');
      return null;
    });
    return adminContentRequest;
  }

  function saveAdminContent() {
    var button = document.getElementById('save-content');
    if (!button || adminContentSavePending || !adminContentLoaded) return;
    var draft = contentDraft();
    adminContentSavePending = true;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    setContentControlsDisabled(true);
    setContentStatus('در حال ذخیرهٔ متن‌ها…', '');
    adminSessionReady.then(function () {
      return api('/api/admin/content', { method: 'PUT', body: draft });
    }).then(function (data) {
      if (!data || !data.content) throw new Error('ساختار پاسخ ذخیرهٔ متن‌ها معتبر نیست.');
      adminContentSaved = { fa: normalizeContentMap(data.content.fa), en: normalizeContentMap(data.content.en) };
      if (data.savedAt) adminContentSavedAt = { fa: data.savedAt.fa || null, en: data.savedAt.en || null };
      applySavedContent();
      setContentStatus('متن‌ها ذخیره شد و از همین حالا در صفحه‌های عمومی نمایش داده می‌شود. ' + contentSavedStatement(), 'success');
    }, function (error) {
      // The typed text stays in the form so the owner can retry; only the baseline of what is stored is untouched.
      setContentStatus(error.message || 'ذخیرهٔ متن‌ها انجام نشد. چیزی که نوشته‌اید دست‌نخورده مانده است.', 'error');
      updateContentFieldStates();
    }).then(function () {
      adminContentSavePending = false;
      setContentControlsDisabled(false);
      updateContentFieldStates();
      var save = document.getElementById('save-content');
      if (save) save.removeAttribute('aria-busy');
    });
  }

  function revertAdminContent() {
    if (adminContentSavePending || !adminContentLoaded) return;
    applySavedContent();
    setContentStatus('تغییرات ذخیره‌نشده پاک شد و متن‌های ذخیره‌شده بازگردانی شد.', '');
  }

  function activateContentPage(name) {
    if (name !== 'main' && name !== 'notice') return;
    adminContentActivePage = name;
    var tabs = Array.prototype.slice.call(document.querySelectorAll('[data-content-page]'));
    tabs.forEach(function (tab) {
      var selected = tab.getAttribute('data-content-page') === name;
      tab.classList.toggle('is-active', selected);
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
    });
    ['main', 'notice'].forEach(function (page) {
      var group = document.getElementById('content-group-' + page);
      if (group) group.hidden = page !== name;
    });
  }

  function bindAdminContentPanel() {
    var tabs = Array.prototype.slice.call(document.querySelectorAll('[data-content-page]'));
    tabs.forEach(function (tab) {
      tab.addEventListener('click', function () { activateContentPage(tab.getAttribute('data-content-page')); });
      tab.addEventListener('keydown', function (event) {
        var index = tabs.indexOf(tab), next = index;
        if (event.key === 'ArrowDown' || event.key === 'ArrowLeft') next = (index + 1) % tabs.length;
        else if (event.key === 'ArrowUp' || event.key === 'ArrowRight') next = (index + tabs.length - 1) % tabs.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = tabs.length - 1;
        else return;
        event.preventDefault();
        activateContentPage(tabs[next].getAttribute('data-content-page'));
        tabs[next].focus();
      });
    });
    var host = contentHost();
    if (host) host.addEventListener('input', updateContentFieldStates);
    var saveButton = document.getElementById('save-content');
    if (saveButton) saveButton.addEventListener('click', saveAdminContent);
    var revertButton = document.getElementById('revert-content');
    if (revertButton) revertButton.addEventListener('click', revertAdminContent);
  }

  function enamadEmbedCodeText(id, code) {
    if (!/^\d{1,12}$/.test(String(id || '')) || !/^[A-Za-z0-9._~-]{8,128}$/.test(String(code || ''))) return 'شناسه و کد معتبر را وارد کنید تا پیش‌نمایش ساخته شود.';
    var query = 'id=' + encodeURIComponent(id) + '&amp;Code=' + encodeURIComponent(code);
    return '<a href="https://trustseal.enamad.ir/?' + query + '" target="_blank" rel="noopener" referrerpolicy="origin"><img src="https://trustseal.enamad.ir/logo.aspx?' + query + '" code="' + encodeURIComponent(code) + '" referrerpolicy="origin" alt=""></a>';
  }

  function updateEnamadPreview() {
    var preview = document.getElementById('enamad-preview');
    var id = document.getElementById('enamad-id');
    var code = document.getElementById('enamad-code');
    if (preview && id && code) preview.textContent = enamadEmbedCodeText(id.value.trim(), code.value.trim());
  }

  function setEnamadStatus(message, isError) {
    var status = document.getElementById('enamad-status');
    if (!status) return;
    status.textContent = message;
    status.classList.toggle('error', Boolean(isError));
    status.classList.toggle('success', !isError && /ذخیره|بازیابی|فعال است|غیرفعال است/.test(message));
  }

  function renderAdminEnamad(config) {
    var id = document.getElementById('enamad-id');
    var code = document.getElementById('enamad-code');
    var enabled = document.getElementById('enamad-enabled');
    var restoreButton = document.getElementById('restore-enamad');
    if (id) id.value = String(config.id || '');
    if (code) code.value = String(config.code || '');
    if (enabled) enabled.checked = config.enabled === true;
    if (restoreButton) restoreButton.disabled = !adminEnamadHasPrevious || adminEnamadSavePending;
    updateEnamadPreview();
    setEnamadStatus(config.enabled ? 'وضعیت: نشان در سایت عمومی فعال است.' : 'وضعیت: نشان در سایت عمومی غیرفعال است.', false);
  }

  function loadAdminEnamad(force) {
    if (adminEnamadCache && !force) {
      renderAdminEnamad(adminEnamadCache);
      return Promise.resolve(adminEnamadCache);
    }
    if (adminEnamadRequest) return adminEnamadRequest;
    setEnamadStatus('در حال بارگذاری تنظیمات اینماد…', false);
    adminEnamadRequest = adminSessionReady.then(function () {
      return api('/api/admin/enamad');
    }).then(function (data) {
      var config = data && data.enamad;
      if (!config || !/^\d{1,12}$/.test(String(config.id || '')) || !/^[A-Za-z0-9._~-]{8,128}$/.test(String(config.code || '')) || typeof config.enabled !== 'boolean' || typeof data.hasPrevious !== 'boolean') {
        throw new Error('ساختار پاسخ اینماد معتبر نیست.');
      }
      adminEnamadCache = { id: String(config.id), code: String(config.code), enabled: config.enabled };
      adminEnamadHasPrevious = data.hasPrevious;
      renderAdminEnamad(adminEnamadCache);
      return adminEnamadCache;
    }).then(function (config) {
      adminEnamadRequest = null;
      return config;
    }, function (error) {
      adminEnamadRequest = null;
      setEnamadStatus(error.message || 'دریافت تنظیمات اینماد انجام نشد.', true);
      throw error;
    });
    return adminEnamadRequest;
  }

  function saveAdminEnamad(event) {
    if (event) event.preventDefault();
    if (adminEnamadSavePending) return;
    var form = document.getElementById('enamad-form');
    var id = document.getElementById('enamad-id');
    var code = document.getElementById('enamad-code');
    var enabled = document.getElementById('enamad-enabled');
    var button = document.getElementById('save-enamad');
    var restoreButton = document.getElementById('restore-enamad');
    if (!form || !id || !code || !enabled || !button) return;
    if (!form.checkValidity()) { form.reportValidity(); return; }

    var payload = { id: id.value.trim(), code: code.value.trim(), enabled: enabled.checked };
    if (!/^\d{1,12}$/.test(payload.id) || !/^[A-Za-z0-9._~-]{8,128}$/.test(payload.code)) {
      setEnamadStatus('شناسه یا کد رسمی اینماد معتبر نیست.', true);
      return;
    }
    var previous = adminEnamadCache;
    var fields = [id, code, enabled];
    var wasDisabled = fields.map(function (field) { return field.disabled; });
    adminEnamadSavePending = true;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    if (restoreButton) restoreButton.disabled = true;
    fields.forEach(function (field) { field.disabled = true; });
    setEnamadStatus('در حال ذخیرهٔ تنظیمات اینماد…', false);

    adminSessionReady.then(function () {
      return api('/api/admin/enamad', { method: 'PUT', body: payload });
    }).then(function (data) {
      if (!data || !data.enamad || typeof data.hasPrevious !== 'boolean') throw new Error('پاسخ ذخیرهٔ اینماد معتبر نیست.');
      adminEnamadCache = { id: String(data.enamad.id), code: String(data.enamad.code), enabled: data.enamad.enabled === true };
      adminEnamadHasPrevious = data.hasPrevious;
      renderAdminEnamad(adminEnamadCache);
      setEnamadStatus('تنظیمات اینماد ذخیره شد.', false);
    }).catch(function (error) {
      return loadAdminEnamad(true).then(function () {
        setEnamadStatus((error.message || 'ذخیرهٔ تنظیمات اینماد انجام نشد.') + ' وضعیت ذخیره‌شده دوباره از سرور دریافت شد.', true);
      }).catch(function () {
        if (previous) renderAdminEnamad(previous);
        setEnamadStatus((error.message || 'ذخیرهٔ تنظیمات اینماد انجام نشد.') + ' پیکربندی قبلی نمایش داده شد.', true);
      });
    }).then(function () {
      fields.forEach(function (field, index) { field.disabled = wasDisabled[index]; });
      button.disabled = false;
      button.removeAttribute('aria-busy');
      adminEnamadSavePending = false;
      if (restoreButton) restoreButton.disabled = !adminEnamadHasPrevious;
    });
  }

  function restoreAdminEnamad() {
    if (adminEnamadSavePending || !adminEnamadHasPrevious) return;
    var id = document.getElementById('enamad-id');
    var code = document.getElementById('enamad-code');
    var enabled = document.getElementById('enamad-enabled');
    var saveButton = document.getElementById('save-enamad');
    var restoreButton = document.getElementById('restore-enamad');
    if (!id || !code || !enabled || !saveButton || !restoreButton) return;
    var previous = adminEnamadCache;
    var fields = [id, code, enabled];
    var wasDisabled = fields.map(function (field) { return field.disabled; });
    adminEnamadSavePending = true;
    saveButton.disabled = true;
    restoreButton.disabled = true;
    restoreButton.setAttribute('aria-busy', 'true');
    fields.forEach(function (field) { field.disabled = true; });
    setEnamadStatus('در حال بازیابی پیکربندی قبلی…', false);

    adminSessionReady.then(function () {
      return api('/api/admin/enamad/restore', { method: 'POST', body: {} });
    }).then(function (data) {
      var config = data && data.enamad;
      if (!config || !/^\d{1,12}$/.test(String(config.id || '')) || !/^[A-Za-z0-9._~-]{8,128}$/.test(String(config.code || '')) || typeof config.enabled !== 'boolean' || typeof data.hasPrevious !== 'boolean') {
        throw new Error('پاسخ بازیابی اینماد معتبر نیست.');
      }
      adminEnamadCache = { id: String(config.id), code: String(config.code), enabled: config.enabled };
      adminEnamadHasPrevious = data.hasPrevious;
      renderAdminEnamad(adminEnamadCache);
      setEnamadStatus('پیکربندی قبلی بازیابی شد؛ پیکربندی جایگزین نگهداری شده است.', false);
    }).catch(function (error) {
      return loadAdminEnamad(true).then(function () {
        setEnamadStatus((error.message || 'بازیابی اینماد انجام نشد.') + ' وضعیت ذخیره‌شده دوباره از سرور دریافت شد.', true);
      }).catch(function () {
        if (previous) renderAdminEnamad(previous);
        setEnamadStatus((error.message || 'بازیابی اینماد انجام نشد.') + ' پیکربندی قبلی نمایش داده شد.', true);
      });
    }).then(function () {
      fields.forEach(function (field, index) { field.disabled = wasDisabled[index]; });
      saveButton.disabled = false;
      restoreButton.removeAttribute('aria-busy');
      restoreButton.disabled = !adminEnamadHasPrevious;
      adminEnamadSavePending = false;
    });
  }

  var SITE_MODE_LABELS = { full_site: 'سایت کامل', coming_soon: 'به‌زودی' };

  // One status line carries both progress and failure text, the way the Enamad panel does, so a message can never
  // contradict a second element that was not cleared.
  function setSiteModeStatus(text, isError) {
    var status = document.getElementById('site-mode-status');
    if (!status) return;
    status.textContent = text || '';
    status.classList.toggle('is-error', Boolean(isError));
  }

  function selectedSiteMode() {
    var full = document.getElementById('mode-full-site');
    var soon = document.getElementById('mode-coming-soon');
    if (full && full.checked) return 'full_site';
    if (soon && soon.checked) return 'coming_soon';
    return '';
  }

  function renderAdminSiteMode(state) {
    var pill = document.getElementById('site-mode-current');
    var saved = document.getElementById('site-mode-saved');
    var warning = document.getElementById('site-mode-warning');
    var full = document.getElementById('mode-full-site');
    var soon = document.getElementById('mode-coming-soon');
    if (pill) {
      pill.textContent = SITE_MODE_LABELS[state.mode] || state.mode;
      pill.classList.toggle('is-soon', state.mode === 'coming_soon');
    }
    if (saved) {
      saved.textContent = state.stored
        ? 'آخرین تغییر: ' + formatAdminSessionTime(state.updatedAt)
        : 'این تنظیم هرگز ذخیره نشده است؛ وضعیت پیش‌فرض «سایت کامل» در جریان است.';
    }
    if (warning) warning.hidden = state.unrecognized !== true;
    if (full) full.checked = state.mode === 'full_site';
    if (soon) soon.checked = state.mode === 'coming_soon';
    highlightSiteModeChoice();
  }

  // :has() is avoided because the panel targets older Chromium builds, so the selected card is marked from script.
  function highlightSiteModeChoice() {
    ['mode-full-site', 'mode-coming-soon'].forEach(function (id) {
      var input = document.getElementById(id);
      var option = input && input.closest ? input.closest('.mode-option') : null;
      if (!option) return;
      option.classList.toggle('is-selected', Boolean(input.checked));
    });
  }

  function siteModeFields() {
    return [document.getElementById('mode-full-site'), document.getElementById('mode-coming-soon')];
  }

  function loadAdminSiteMode(force) {
    if (adminSiteModeCache && !force) {
      renderAdminSiteMode(adminSiteModeCache);
      return Promise.resolve(adminSiteModeCache);
    }
    if (adminSiteModeRequest) return adminSiteModeRequest;
    var pill = document.getElementById('site-mode-current');
    if (pill) pill.textContent = 'در حال خواندن…';
    adminSiteModeRequest = adminSessionReady.then(function () {
      return api('/api/admin/site-mode');
    }).then(function (data) {
      if (!data || (data.mode !== 'full_site' && data.mode !== 'coming_soon')) {
        throw new Error('ساختار پاسخ وضعیت سایت معتبر نیست.');
      }
      adminSiteModeCache = {
        mode: data.mode,
        stored: data.stored === true,
        unrecognized: data.unrecognized === true,
        updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : null
      };
      renderAdminSiteMode(adminSiteModeCache);
      return adminSiteModeCache;
    }).then(function (state) {
      adminSiteModeRequest = null;
      return state;
    }, function (error) {
      adminSiteModeRequest = null;
      setSiteModeStatus(error.message || 'دریافت وضعیت سایت انجام نشد.', true);
      throw error;
    });
    return adminSiteModeRequest;
  }

  function saveAdminSiteMode() {
    if (adminSiteModeSavePending) return;
    var button = document.getElementById('apply-site-mode');
    var refreshButton = document.getElementById('refresh-site-mode');
    var fields = siteModeFields();
    var mode = selectedSiteMode();
    if (!button) return;
    if (!mode) { setSiteModeStatus('یک وضعیت را انتخاب کنید.', true); return; }
    // Re-sending the mode that is already stored is refused, except when the stored value is one this build does not
    // recognise: there the resolved default is only a fallback, so the owner must be able to overwrite it.
    if (adminSiteModeCache && mode === adminSiteModeCache.mode && adminSiteModeCache.unrecognized !== true) {
      setSiteModeStatus('این وضعیت هم‌اکنون فعال است؛ تغییری اعمال نشد.', false);
      return;
    }
    var confirmation = mode === 'coming_soon'
      ? 'سایت عمومی روی حالت «به‌زودی» قرار گیرد؟ بازدیدکننده فهرست محصولات، آمار بازدیدکننده و فرم‌ها را نمی‌بیند. دسترسی مدیر و صفحهٔ قوانین باز می‌مانند.'
      : 'سایت عمومی روی حالت «سایت کامل» قرار گیرد؟ همهٔ بخش‌های سایت برای بازدیدکننده بازمی‌گردد.';
    if (typeof window.confirm === 'function' && !window.confirm(confirmation)) return;

    adminSiteModeSavePending = true;
    var wasDisabled = fields.map(function (field) { return field && field.disabled; });
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    if (refreshButton) refreshButton.disabled = true;
    fields.forEach(function (field) { if (field) field.disabled = true; });
    setSiteModeStatus('در حال ذخیرهٔ وضعیت سایت…', false);

    adminSessionReady.then(function () {
      return api('/api/admin/site-mode', { method: 'PUT', body: { mode: mode, confirm: true } });
    }).then(function (data) {
      if (!data || (data.mode !== 'full_site' && data.mode !== 'coming_soon')) {
        throw new Error('پاسخ ذخیرهٔ وضعیت سایت معتبر نیست.');
      }
      adminSiteModeCache = {
        mode: data.mode,
        stored: data.stored === true,
        unrecognized: data.unrecognized === true,
        updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : null
      };
      renderAdminSiteMode(adminSiteModeCache);
      setSiteModeStatus(data.changed === false
        ? 'وضعیت ذخیره شد؛ همان وضعیت قبلی بازنویسی شد.'
        : 'وضعیت سایت از «' + (SITE_MODE_LABELS[data.previousMode] || data.previousMode) + '» به «' + (SITE_MODE_LABELS[data.mode] || data.mode) + '» تغییر کرد.', false);
    }).catch(function (error) {
      return loadAdminSiteMode(true).then(function () {
        setSiteModeStatus((error.message || 'ذخیرهٔ وضعیت سایت انجام نشد.') + ' وضعیت ذخیره‌شده دوباره از سرور دریافت شد.', true);
      }).catch(function () {
        setSiteModeStatus((error.message || 'ذخیرهٔ وضعیت سایت انجام نشد.'), true);
      });
    }).then(function () {
      fields.forEach(function (field, index) { if (field) field.disabled = wasDisabled[index]; });
      button.disabled = false;
      button.removeAttribute('aria-busy');
      if (refreshButton) refreshButton.disabled = false;
      adminSiteModeSavePending = false;
    });
  }

  /* Phase P1 — operational switches. One row per capability, every value read back from the server: the panel never
     remembers a switch locally, because a switch that only lived in the browser would be exactly the kind of button
     hiding the owner warned about. The labels are a fixed client-side allowlist, so a capability name this build does
     not know is reported as an unknown row rather than printed as invented Persian text, and it cannot be edited from
     here. Nothing on this tab sends, pays, registers or deletes anything; it only writes the stored switch. */
  var adminOpsCache = null;
  var adminOpsRequest = null;
  var adminOpsPending = false;
  var OPS_LABELS = {
    public_site: 'نمایش سایت عمومی',
    customer_accounts: 'حساب‌های مشتری (ورود و پنل مشتری)',
    customer_registration: 'ثبت‌نام مشتری جدید',
    auction_participation: 'شرکت در مزایده (ورود و پیشنهاد)',
    online_payment: 'پرداخت آنلاین',
    purchase_settlement: 'خرید و تسویهٔ حساب',
    order_fulfillment: 'ارسال و تحویل سفارش'
  };
  var OPS_ORDER = ['public_site', 'customer_accounts', 'customer_registration', 'auction_participation', 'online_payment', 'purchase_settlement', 'order_fulfillment'];

  function opsRows(data) {
    if (!data || !Array.isArray(data.capabilities)) return null;
    var byName = {};
    data.capabilities.forEach(function (item) {
      if (!item || typeof item.name !== 'string' || !OPS_LABELS[item.name]) return;
      byName[item.name] = {
        name: item.name,
        setting: typeof item.setting === 'string' ? item.setting : item.name,
        on: item.on === true,
        stored: item.stored === true,
        unrecognized: item.unrecognized === true,
        implemented: item.implemented !== false,
        envReady: item.envReady === true,
        envGaps: Array.isArray(item.envGaps) ? item.envGaps.filter(function (gap) { return typeof gap === 'string' && /^[A-Z0-9_]{1,64}$/.test(gap); }) : [],
        updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : null
      };
    });
    var rows = OPS_ORDER.filter(function (name) { return byName[name]; }).map(function (name) { return byName[name]; });
    return rows.length === OPS_ORDER.length ? rows : null;
  }

  function opsCell(parent, className, text) {
    var node = document.createElement('span');
    node.className = className;
    node.textContent = text;
    parent.appendChild(node);
    return node;
  }

  function renderAdminOps(rows) {
    var wrap = document.getElementById('ops-table-wrap');
    var empty = document.getElementById('ops-empty');
    var body = document.getElementById('ops-rows');
    var apply = document.getElementById('apply-ops');
    if (!wrap || !body) return;
    if (!rows) {
      wrap.hidden = true;
      if (empty) empty.hidden = false;
      if (apply) apply.disabled = true;
      return;
    }
    if (empty) empty.hidden = true;
    wrap.hidden = false;
    while (body.firstChild) body.removeChild(body.firstChild);
    // Only a switch the Owner actually left on can be blocked by its environment, so a closed capability with missing
    // prerequisites is not counted here.
    var blocked = 0;
    var closed = 0;
    rows.forEach(function (row) {
      var tr = document.createElement('tr');
      tr.setAttribute('data-ops-row', row.name);
      var nameCell = document.createElement('td');
      var strong = document.createElement('strong');
      strong.textContent = OPS_LABELS[row.name];
      nameCell.appendChild(strong);
      if (!row.implemented) {
        var p = document.createElement('p');
        p.textContent = 'این قابلیت هنوز در سایت سطحی ندارد؛ کلید برای همان روز آماده است.';
        nameCell.appendChild(p);
      }
      tr.appendChild(nameCell);
      var keyCell = document.createElement('td');
      var code = document.createElement('code');
      code.setAttribute('dir', 'ltr');
      code.textContent = row.setting;
      keyCell.appendChild(code);
      tr.appendChild(keyCell);
      var stateCell = document.createElement('td');
      opsCell(stateCell, 'ops-pill ' + (row.on ? 'is-on' : 'is-off'), row.on ? 'روشن' : 'خاموش');
      if (!row.stored) opsCell(stateCell, 'ops-flag', 'کلید ذخیره نشده');
      if (row.unrecognized) opsCell(stateCell, 'ops-flag', 'مقدار نامعتبر');
      tr.appendChild(stateCell);
      var editCell = document.createElement('td');
      var label = document.createElement('label');
      label.className = 'switch-label';
      var caption = document.createElement('span');
      caption.textContent = 'روشن باشد';
      var input = document.createElement('input');
      input.type = 'checkbox';
      input.id = 'ops-switch-' + row.name;
      input.setAttribute('aria-label', 'کلید عملیاتی: ' + OPS_LABELS[row.name]);
      input.checked = row.on;
      input.addEventListener('change', syncAdminOpsForm);
      var knob = document.createElement('i');
      knob.setAttribute('aria-hidden', 'true');
      label.appendChild(caption);
      label.appendChild(input);
      label.appendChild(knob);
      editCell.appendChild(label);
      tr.appendChild(editCell);
      var envCell = document.createElement('td');
      if (row.envReady) {
        opsCell(envCell, 'ops-env is-ready', 'پیش‌نیاز محیط فراهم است');
      } else {
        if (row.on) blocked += 1;
        opsCell(envCell, 'ops-env is-blocked', 'منتظر پیش‌نیاز محیط');
        if (row.envGaps.length) opsCell(envCell, 'ops-gaps', row.envGaps.join(' · '));
      }
      if (!row.on) closed += 1;
      tr.appendChild(envCell);
      body.appendChild(tr);
    });
    var readiness = document.getElementById('ops-readiness');
    if (readiness) {
      readiness.textContent = closed === 0
        ? 'همهٔ قابلیت‌ها روشن‌اند. ' + (blocked ? blocked + ' مورد از آن‌ها به دلیل نبودِ پیش‌نیاز محیطی در عمل کار نمی‌کنند.' : '')
        : (rows.length - closed) + ' قابلیت روشن و ' + closed + ' قابلیت خاموش است.' + (blocked ? ' ' + blocked + ' موردِ روشن پیش‌نیاز محیطی ندارد.' : '');
    }
    var notes = document.getElementById('ops-notes');
    if (notes) {
      while (notes.firstChild) notes.removeChild(notes.firstChild);
      rows.filter(function (row) { return !row.implemented; }).forEach(function (row) {
        var li = document.createElement('li');
        li.textContent = OPS_LABELS[row.name] + ': تا این لحظه هیچ مسیر مشتری یا عملیات ثبت‌شده‌ای برای این کلید وجود ندارد؛ روشن‌کردنش چیزی را فعال نمی‌کند.';
        notes.appendChild(li);
      });
      rows.filter(function (row) { return row.on && !row.envReady; }).forEach(function (row) {
        var li = document.createElement('li');
        li.textContent = OPS_LABELS[row.name] + ': کلید روشن است ولی ' + (row.envGaps.join('، ') || 'پیش‌نیاز محیط') + ' فراهم نیست.';
        notes.appendChild(li);
      });
      notes.hidden = notes.childNodes.length === 0;
    }
    syncAdminOpsForm();
  }

  function opsPendingChanges() {
    var changes = {};
    if (!adminOpsCache) return changes;
    adminOpsCache.forEach(function (row) {
      var input = document.getElementById('ops-switch-' + row.name);
      if (!input || input.checked === row.on) return;
      changes[row.name] = input.checked === true;
    });
    return changes;
  }

  function syncAdminOpsForm() {
    var apply = document.getElementById('apply-ops');
    if (!apply) return;
    var pending = opsPendingChanges();
    var count = Object.keys(pending).length;
    apply.disabled = adminOpsPending || count === 0;
    var status = document.getElementById('ops-status');
    if (status && !adminOpsPending && !status.getAttribute('data-pinned')) {
      status.textContent = count === 0 ? 'تغییری انتخاب نشده است.' : count + ' کلید برای تغییر انتخاب شده است.';
      status.classList.toggle('is-error', false);
    }
  }

  function setOpsStatus(text, isError) {
    var status = document.getElementById('ops-status');
    if (!status) return;
    status.textContent = text;
    status.classList.toggle('is-error', isError === true);
    status.setAttribute('data-pinned', '1');
  }

  function loadAdminOps(force) {
    if (adminOpsCache && !force) {
      renderAdminOps(adminOpsCache);
      return Promise.resolve(adminOpsCache);
    }
    if (adminOpsRequest) return adminOpsRequest;
    setOpsStatus('در حال خواندن وضعیت کلیدها…', false);
    adminOpsRequest = adminSessionReady.then(function () {
      return api('/api/admin/ops');
    }).then(function (data) {
      var rows = opsRows(data);
      if (!rows) throw new Error('ساختار پاسخ کنترل‌های عملیاتی معتبر نیست.');
      adminOpsCache = rows;
      renderAdminOps(rows);
      var saved = rows.filter(function (row) { return row.updatedAt; }).map(function (row) { return row.updatedAt; });
      var note = document.getElementById('ops-saved-note');
      if (note) note.textContent = saved.length ? 'آخرین تغییر کلید: ' + new Date(Math.max.apply(null, saved)).toLocaleString('fa-IR') : 'هیچ کلیدی هنوز از این پنل تغییر نکرده است.';
      var status = document.getElementById('ops-status');
      if (status) { status.removeAttribute('data-pinned'); status.textContent = 'وضعیت از سرور خوانده شد.'; }
      if (data && data.readFailed === true) setOpsStatus('خواندن جدول تنظیمات با خطا مواجه شد؛ همهٔ قابلیت‌ها خاموش در نظر گرفته می‌شوند.', true);
      return rows;
    }, function (error) {
      adminOpsCache = null;
      renderAdminOps(null);
      setOpsStatus(error.message || 'وضعیت کلیدها خوانده نشد.', true);
      throw error;
    }).then(function (rows) {
      adminOpsRequest = null;
      return rows;
    }, function (error) {
      adminOpsRequest = null;
      throw error;
    });
    return adminOpsRequest;
  }

  function saveAdminOps() {
    if (adminOpsPending) return;
    var apply = document.getElementById('apply-ops');
    if (!apply) return;
    var changes = opsPendingChanges();
    var names = Object.keys(changes);
    if (names.length === 0) { setOpsStatus('تغییری انتخاب نشده است.', false); return; }
    var summary = names.map(function (name) { return OPS_LABELS[name] + ' → ' + (changes[name] ? 'روشن' : 'خاموش'); }).join('، ');
    if (typeof window.confirm === 'function' && !window.confirm('این کلیدهای عملیاتی اعمال شود؟ ' + summary)) return;
    adminOpsPending = true;
    var inputs = [];
    names.forEach(function (name) {
      var input = document.getElementById('ops-switch-' + name);
      if (input) { inputs.push([input, input.disabled]); input.disabled = true; }
    });
    apply.disabled = true;
    apply.setAttribute('aria-busy', 'true');
    setOpsStatus('در حال ذخیرهٔ کلیدها…', false);
    adminSessionReady.then(function () {
      return api('/api/admin/ops', { method: 'PUT', body: { changes: changes, confirm: true } });
    }).then(function (data) {
      var rows = opsRows(data);
      if (!rows) throw new Error('پاسخ ذخیرهٔ کلیدهای عملیاتی معتبر نیست.');
      adminOpsCache = rows;
      renderAdminOps(rows);
      var applied = Array.isArray(data.applied) ? data.applied : [];
      var changed = applied.filter(function (item) { return item && item.changed === true; });
      var text = changed.length === 0
        ? 'کلیدها ذخیره شدند؛ وضعیت هیچ قابلیتی تغییر نکرد.'
        : changed.map(function (item) {
            return OPS_LABELS[item.name] + ' از ' + (item.previousOn ? 'روشن' : 'خاموش') + ' به ' + (item.on ? 'روشن' : 'خاموش') + ' تغییر کرد.';
          }).join(' ');
      if (applied.some(function (item) { return item && item.name === 'public_site' && item.changed === true; })) {
        adminSiteModeCache = null;
        text += ' وضعیت سایت عمومی نیز تغییر کرد؛ تب «وضعیت سایت» آن را دوباره از سرور می‌خواند.';
      }
      setOpsStatus(text, false);
      return null;
    }).catch(function (error) {
      return loadAdminOps(true).then(function () {
        setOpsStatus((error.message || 'ذخیرهٔ کلیدها انجام نشد.') + ' وضعیت ذخیره‌شده دوباره از سرور خوانده شد.', true);
      }).catch(function () {
        setOpsStatus(error.message || 'ذخیرهٔ کلیدها انجام نشد.', true);
      });
    }).then(function () {
      inputs.forEach(function (pair) { pair[0].disabled = pair[1]; });
      apply.disabled = false;
      apply.removeAttribute('aria-busy');
      adminOpsPending = false;
      syncAdminOpsForm();
    });
  }

  /* Phase P2 — order fulfilment (worker/src/fulfilment-api.js). Three things shape this panel. It renders no amount:
     an order carries only the id and the fingerprint of the settlement it was created against, so the money truth
     stays in the auction surface and a disagreement is reported as drift instead of recomputed here. And personal
     delivery data is fetched for one order at a time, so the list can show "اطلاعات تحویل ثبت شده" as a fact without
     ever naming a recipient. The cached detail is a paint shortcut for a row opened twice, never an answer after a
     write: every successful write drops that cache and re-reads the order, so the panel shows what the server said. */
  var fulfilmentList = null;
  var fulfilmentListRequest = null;
  var fulfilmentListFailed = false;
  var fulfilmentStateFilter = '';
  var fulfilmentDetail = null;
  var fulfilmentDetailId = '';
  var fulfilmentDetailRequest = null;
  var fulfilmentWritePending = false;

  function setFulfilmentStatus(id, text, isError) {
    var node = document.getElementById(id);
    if (!node) return;
    node.textContent = text;
    node.classList.toggle('is-error', isError === true);
  }

  function fulfilmentTime(value) {
    if (typeof value !== 'number' || !isFinite(value)) return '—';
    var date = new Date(value);
    return isNaN(date.getTime()) ? '—' : date.toLocaleString('fa-IR');
  }

  function fulfilmentCell(parent, className, value) {
    var node = document.createElement('span');
    node.className = className;
    node.textContent = value;
    parent.appendChild(node);
    return node;
  }

  function fulfilmentFact(label, value, mono) {
    var wrap = document.createElement('div');
    var dt = document.createElement('dt');
    dt.textContent = label;
    var dd = document.createElement('dd');
    if (mono) {
      var code = document.createElement('code');
      code.setAttribute('dir', 'ltr');
      code.textContent = value;
      dd.appendChild(code);
    } else {
      dd.textContent = value;
    }
    wrap.appendChild(dt);
    wrap.appendChild(dd);
    return wrap;
  }

  function isFulfilmentOrder(order) {
    return !!order && typeof order.orderId === 'string' && typeof order.state === 'string'
      && !!FULFILMENT_STATE_LABELS[order.state] && typeof order.productTitle !== 'undefined';
  }

  function renderAdminFulfilment(orders) {
    var wrap = document.getElementById('fulfilment-table-wrap');
    var empty = document.getElementById('fulfilment-empty');
    var body = document.getElementById('fulfilment-rows');
    if (!wrap || !body) return;
    if (!orders) {
      wrap.hidden = true;
      if (empty) {
        empty.hidden = false;
        var title = document.getElementById('fulfilment-empty-title');
        var note = document.getElementById('fulfilment-empty-note');
        if (title) title.textContent = fulfilmentListFailed ? 'سفارش‌ها خوانده نشدند' : 'سفارشی ثبت نشده است';
        if (note) note.textContent = fulfilmentListFailed
          ? 'پاسخ سرور معتبر نبود. دوباره تازه‌سازی کنید.'
          : 'پس از تأیید برنده در بخش مزایده، سفارش را از همین صفحه بسازید.';
      }
      return;
    }
    if (empty) empty.hidden = orders.length !== 0;
    wrap.hidden = orders.length === 0;
    if (orders.length === 0) {
      var titleNode = document.getElementById('fulfilment-empty-title');
      var noteNode = document.getElementById('fulfilment-empty-note');
      if (titleNode) titleNode.textContent = 'سفارشی برای این فیلتر وجود ندارد';
      if (noteNode) noteNode.textContent = 'فیلتر وضعیت را تغییر دهید یا پس از تأیید برنده، سفارش تازه بسازید.';
    }
    while (body.firstChild) body.removeChild(body.firstChild);
    orders.forEach(function (order) {
      var tr = document.createElement('tr');
      tr.setAttribute('data-fulfilment-row', order.orderId);
      var idCell = document.createElement('td');
      var code = document.createElement('code');
      code.setAttribute('dir', 'ltr');
      code.textContent = order.orderId;
      idCell.appendChild(code);
      tr.appendChild(idCell);
      var lotCell = document.createElement('td');
      lotCell.textContent = order.productTitle || order.productId;
      tr.appendChild(lotCell);
      var stateCell = document.createElement('td');
      fulfilmentCell(stateCell, 'status-pill ' + order.state, FULFILMENT_STATE_LABELS[order.state]);
      if (order.settlementMatches === false) {
        fulfilmentCell(stateCell, 'fulfilment-drift', 'رکورد مالی با محاسبهٔ کنونی هم‌خوان نیست');
      }
      tr.appendChild(stateCell);
      var deliveryCell = document.createElement('td');
      deliveryCell.textContent = order.hasDelivery ? 'ثبت شده' : 'هنوز نه';
      tr.appendChild(deliveryCell);
      var shipCell = document.createElement('td');
      shipCell.textContent = order.trackingCode
        ? ((order.carrier ? order.carrier + ' · ' : '') + order.trackingCode)
        : (order.state === 'cancelled' ? (order.cancelReason || 'لغوشده') : '—');
      shipCell.setAttribute('dir', 'auto');
      tr.appendChild(shipCell);
      var actionCell = document.createElement('td');
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'small-action';
      button.textContent = 'جزئیات';
      button.setAttribute('data-fulfilment-open', order.orderId);
      button.setAttribute('aria-label', 'جزئیات سفارش ' + order.orderId);
      actionCell.appendChild(button);
      tr.appendChild(actionCell);
      body.appendChild(tr);
    });
  }

  function loadAdminFulfilment(force) {
    if (fulfilmentList && !force) {
      renderAdminFulfilment(fulfilmentList);
      return Promise.resolve(fulfilmentList);
    }
    if (fulfilmentListRequest) return fulfilmentListRequest;
    setFulfilmentStatus('fulfilment-status', 'در حال خواندن سفارش‌ها…', false);
    var query = '/api/admin/fulfilment/orders' + (fulfilmentStateFilter ? '?state=' + encodeURIComponent(fulfilmentStateFilter) : '');
    fulfilmentListRequest = adminSessionReady.then(function () {
      return api(query);
    }).then(function (data) {
      var orders = data && Array.isArray(data.orders) ? data.orders.filter(isFulfilmentOrder) : null;
      fulfilmentListRequest = null;
      if (!orders) {
        fulfilmentList = null;
        fulfilmentListFailed = true;
        renderAdminFulfilment(null);
        setFulfilmentStatus('fulfilment-status', 'ساختار پاسخ سفارش‌ها معتبر نیست.', true);
        return null;
      }
      fulfilmentListFailed = false;
      fulfilmentList = orders;
      renderAdminFulfilment(orders);
      setFulfilmentStatus('fulfilment-status',
        orders.length
          ? 'شمارهٔ سفارش‌ها از سرور خوانده شد؛ هیچ مبلغی در این پنل حساب نمی‌شود.'
          : 'سفارشی برای این فیلتر وجود ندارد.', false);
      return orders;
    }, function (error) {
      fulfilmentListRequest = null;
      fulfilmentList = null;
      fulfilmentListFailed = true;
      renderAdminFulfilment(null);
      setFulfilmentStatus('fulfilment-status', error.message || 'سفارش‌ها خوانده نشد.', true);
      return null;
    });
    return fulfilmentListRequest;
  }

  function closeFulfilmentDetail() {
    fulfilmentDetail = null;
    fulfilmentDetailId = '';
    var card = document.getElementById('fulfilment-detail-card');
    if (card) card.hidden = true;
  }

  function renderFulfilmentDetail(result) {
    var card = document.getElementById('fulfilment-detail-card');
    if (!card) return;
    if (!result || !isFulfilmentOrder(result.order)) {
      card.hidden = true;
      return;
    }
    var order = result.order;
    var delivery = result.delivery || null;
    var events = Array.isArray(result.events) ? result.events : [];
    card.hidden = false;
    var title = document.getElementById('fulfilment-detail-title');
    if (title) title.textContent = 'سفارش ' + order.orderId;
    var sub = document.getElementById('fulfilment-detail-sub');
    if (sub) sub.textContent = (order.productTitle || order.productId) + ' · خریدار ' + order.customerId;

    var facts = document.getElementById('fulfilment-facts');
    if (facts) {
      while (facts.firstChild) facts.removeChild(facts.firstChild);
      facts.appendChild(fulfilmentFact('وضعیت', FULFILMENT_STATE_LABELS[order.state], false));
      facts.appendChild(fulfilmentFact('رکورد مالی', order.settlementId, true));
      facts.appendChild(fulfilmentFact('اثر', order.productId, true));
      facts.appendChild(fulfilmentFact('خریدار', order.customerId, true));
      facts.appendChild(fulfilmentFact('ساخت', fulfilmentTime(order.createdAt), false));
      facts.appendChild(fulfilmentFact('آخرین تغییر', fulfilmentTime(order.updatedAt) + ' · نسخه ' + order.revision, false));
      facts.appendChild(fulfilmentFact('زمان ارسال', fulfilmentTime(order.shippedAt), false));
      facts.appendChild(fulfilmentFact('زمان تحویل', fulfilmentTime(order.deliveredAt), false));
      if (order.carrier) facts.appendChild(fulfilmentFact('شرکت حمل', order.carrier, false));
      if (order.trackingCode) facts.appendChild(fulfilmentFact('کد رهگیری', order.trackingCode, true));
      if (order.cancelReason) facts.appendChild(fulfilmentFact('دلیل لغو', order.cancelReason, false));
      if (order.settlementMatches === false) {
        facts.appendChild(fulfilmentFact('هم‌خوانی مالی',
          'اثر انگشت رکورد با محاسبهٔ کنونی فرق دارد. fulfilment چیزی را بازنویسی نمی‌کند؛ تصمیم با مالک است.', false));
      }
    }

    var open = FULFILMENT_OPEN_STATES[order.state] === true;
    var erasure = result.erasure && Number.isSafeInteger(result.erasure.erasedAt) ? result.erasure : null;
    var fields = ['ful-name', 'ful-phone', 'ful-address', 'ful-postal', 'ful-city', 'ful-note'];
    var values = {
      'ful-name': delivery ? delivery.recipientName : '',
      'ful-phone': delivery ? delivery.phone : '',
      'ful-address': delivery ? delivery.address : '',
      'ful-postal': delivery ? (delivery.postalCode || '') : '',
      'ful-city': delivery ? (delivery.city || '') : '',
      'ful-note': delivery ? (delivery.note || '') : ''
    };
    fields.forEach(function (id) {
      var input = document.getElementById(id);
      if (!input) return;
      input.value = values[id];
      input.disabled = !open || fulfilmentWritePending;
    });
    var save = document.getElementById('ful-delivery-save');
    if (save) save.disabled = !open || fulfilmentWritePending;
    var deliveryNote = document.getElementById('fulfilment-delivery-note');
    if (deliveryNote) {
      deliveryNote.textContent = delivery
        ? ('سرچشمهٔ این اطلاعات: ' + (FULFILMENT_ACTOR_LABELS[delivery.source] || delivery.source)
          + ' · آخرین ذخیره: ' + fulfilmentTime(delivery.updatedAt) + ' · نسخه ' + delivery.revision
          + (open ? '' : ' · پس از ارسال بسته قفل شده است.'))
        : (erasure
          ? ('اطلاعات تحویل این سفارش در ' + fulfilmentTime(erasure.erasedAt) + ' پاک شد. نسخهٔ از بین رفته: '
            + erasure.deliveryRevision + ' · هیچ نسخهٔ دیگری از آن در هیچ جدولی نمانده است.')
          : (open ? 'هنوز اطلاعات تحویل ثبت نشده است.' : 'برای این سفارش اطلاعات تحویلی ثبت نشده و دیگر قابل ثبت نیست.'));
    }
    // Erasing is offered for a finished shipment only: while the parcel is on its way the address is what the
    // courier needs, and the database refuses the deletion for any other state.
    var erase = document.getElementById('ful-delivery-erase');
    if (erase) {
      var erasable = Boolean(delivery) && (order.state === 'delivered' || order.state === 'cancelled');
      erase.hidden = !erasable;
      erase.disabled = !erasable || fulfilmentWritePending;
    }

    var nextStates = {};
    if (order.state === 'created') nextStates.preparing = true;
    if (order.state === 'preparing') nextStates.shipped = true;
    if (order.state === 'shipped') nextStates.delivered = true;
    if (order.state === 'created' || order.state === 'preparing') nextStates.cancelled = true;
    Object.keys(FULFILMENT_ACTIONS).forEach(function (action) {
      var button = document.getElementById(FULFILMENT_BUTTON_IDS[action]);
      if (!button) return;
      button.hidden = !nextStates[action];
      button.disabled = !nextStates[action] || fulfilmentWritePending;
      var spec = FULFILMENT_ACTIONS[action];
      if (spec.needsCarrier) {
        var carrier = document.getElementById('ful-carrier');
        var tracking = document.getElementById('ful-tracking');
        var needsValues = action === 'shipped';
        if (carrier) carrier.disabled = !needsValues || fulfilmentWritePending;
        if (tracking) tracking.disabled = !needsValues || fulfilmentWritePending;
      }
      if (spec.needsReason) {
        var reason = document.getElementById('ful-reason');
        if (reason) reason.disabled = action !== 'cancelled' || fulfilmentWritePending;
      }
    });
    var carrierHint = document.getElementById('ful-carrier-hint');
    if (carrierHint) {
      carrierHint.textContent = order.state === 'preparing'
        ? 'برای ثبت ارسال، شرکت حمل و کد رهگیری را پر کنید. هیچ درگاهی یا سرویس پیامی از این پنل تماس گرفته نمی‌شود.'
        : 'شرکت حمل و کد رهگیری فقط در مرحلهٔ «آماده‌سازی» نوشته می‌شوند.';
    }

    var list = document.getElementById('fulfilment-events');
    var emptyNote = document.getElementById('fulfilment-events-empty');
    if (list) {
      while (list.firstChild) list.removeChild(list.firstChild);
      events.forEach(function (event) {
        if (!event || typeof event.kind !== 'string') return;
        var li = document.createElement('li');
        var strong = document.createElement('strong');
        strong.textContent = FULFILMENT_EVENT_LABELS[event.kind] || event.kind;
        li.appendChild(strong);
        var meta = document.createElement('span');
        var from = event.stateFrom ? FULFILMENT_STATE_LABELS[event.stateFrom] || event.stateFrom : '';
        var to = event.stateTo ? FULFILMENT_STATE_LABELS[event.stateTo] || event.stateTo : '';
        meta.textContent = (FULFILMENT_ACTOR_LABELS[event.actor] || event.actor)
          + (from && to ? ' · ' + from + ' ← ' + to : '')
          + (event.trackingCode ? ' · ' + event.trackingCode : '');
        meta.setAttribute('dir', 'auto');
        li.appendChild(meta);
        var time = document.createElement('time');
        time.textContent = fulfilmentTime(event.createdAt);
        li.appendChild(time);
        list.appendChild(li);
      });
    }
    if (emptyNote) emptyNote.hidden = events.length > 0;
  }

  function readFulfilmentDetail(id) {
    fulfilmentDetailId = id;
    var card = document.getElementById('fulfilment-detail-card');
    if (card) card.hidden = false;
    setFulfilmentStatus('fulfilment-detail-status', 'در حال خواندن سفارش…', false);
    fulfilmentDetailRequest = adminSessionReady.then(function () {
      return api('/api/admin/fulfilment/orders/' + encodeURIComponent(id));
    }).then(function (data) {
      var result = data && isFulfilmentOrder(data.order) ? data : null;
      fulfilmentDetailRequest = null;
      if (!result) {
        setFulfilmentStatus('fulfilment-detail-status', 'پاسخ سرور معتبر نبود.', true);
        return null;
      }
      fulfilmentDetail = result;
      // A read for the very order a write is running on may have left the server before that write landed, so it is
      // kept as the cache but not painted; the write's own forced re-read draws the truth once the write settles.
      if (fulfilmentDetailId === id && !fulfilmentWritePending) {
        renderFulfilmentDetail(result);
        setFulfilmentStatus('fulfilment-detail-status', 'از سرور خوانده شد.', false);
        var inputs = document.getElementById('fulfilment-delivery-form');
        if (inputs) inputs.scrollIntoView({ block: 'nearest' });
      }
      return result;
    }, function (error) {
      fulfilmentDetailRequest = null;
      setFulfilmentStatus('fulfilment-detail-status', error.message || 'سفارش خوانده نشد.', true);
      return null;
    });
    return fulfilmentDetailRequest;
  }

  // `force` is what a write passes: the cached row describes the order as it was before the write, so painting it
  // again would show the owner an address the database has already destroyed.
  function openFulfilmentDetail(id, force) {
    if (!id) return Promise.resolve(null);
    // One read at a time. A read that started before the write finished cannot answer for the write, so a forced
    // caller waits for it to settle and then issues its own read instead of reusing the pre-write answer.
    if (fulfilmentDetailRequest && fulfilmentDetailId === id) {
      if (!force) return fulfilmentDetailRequest;
      return fulfilmentDetailRequest.then(function () {
        return fulfilmentDetailId === id ? readFulfilmentDetail(id) : null;
      });
    }
    if (!force && fulfilmentDetail && fulfilmentDetailId === id) {
      renderFulfilmentDetail(fulfilmentDetail);
      return Promise.resolve(fulfilmentDetail);
    }
    return readFulfilmentDetail(id);
  }

  function fulfilmentField(id) {
    var input = document.getElementById(id);
    return input ? input.value.trim() : '';
  }

  function setFulfilmentWritePending(pending) {
    fulfilmentWritePending = pending;
    if (fulfilmentDetail) renderFulfilmentDetail(fulfilmentDetail);
  }

  // A successful erasure has to reach the document before the re-read that confirms it does: the owner clicked
  // "پاک شد", and a form still holding the name and address while the panel says otherwise is its own leak.
  function dropFulfilmentDeliveryFromClient() {
    fulfilmentDetail = null;
    ['ful-name', 'ful-phone', 'ful-address', 'ful-postal', 'ful-city', 'ful-note'].forEach(function (id) {
      var input = document.getElementById(id);
      if (input) input.value = '';
    });
    var erase = document.getElementById('ful-delivery-erase');
    if (erase) erase.hidden = true;
    var note = document.getElementById('fulfilment-delivery-note');
    if (note) note.textContent = 'اطلاعات تحویل پاک شد؛ در حال بازخوانی از سرور…';
  }

  function saveFulfilmentDelivery() {
    if (!fulfilmentDetailId || fulfilmentWritePending) return;
    var payload = {
      recipientName: fulfilmentField('ful-name'),
      phone: fulfilmentField('ful-phone'),
      address: fulfilmentField('ful-address')
    };
    var postal = fulfilmentField('ful-postal');
    var city = fulfilmentField('ful-city');
    var note = fulfilmentField('ful-note');
    if (postal) payload.postalCode = postal;
    if (city) payload.city = city;
    if (note) payload.note = note;
    setFulfilmentWritePending(true);
    setFulfilmentStatus('fulfilment-detail-status', 'در حال ذخیرهٔ اطلاعات تحویل…', false);
    adminSessionReady.then(function () {
      return api('/api/admin/fulfilment/orders/' + encodeURIComponent(fulfilmentDetailId) + '/delivery', {
        method: 'PUT', body: payload
      });
    }).then(function () {
      return loadAdminFulfilment(true).then(function () { return openFulfilmentDetail(fulfilmentDetailId, true); });
    }).then(function () {
      setFulfilmentWritePending(false);
      setFulfilmentStatus('fulfilment-detail-status', 'اطلاعات تحویل ذخیره شد و از سرور بازخوانی شد.', false);
    }, function (error) {
      return loadAdminFulfilment(true).then(function () { return openFulfilmentDetail(fulfilmentDetailId, true); }).then(function () {
        setFulfilmentWritePending(false);
        setFulfilmentStatus('fulfilment-detail-status', (error.message || 'ذخیرهٔ اطلاعات تحویل انجام نشد.')
          + ' وضعیت از سرور دوباره خوانده شد.', true);
      });
    });
  }

  function eraseFulfilmentDelivery() {
    if (!fulfilmentDetailId || fulfilmentWritePending) return;
    if (typeof window.confirm === 'function'
      && !window.confirm('اطلاعات تحویل این سفارش پاک شود؟ این کار بازگشت ندارد و سفارش ' + fulfilmentDetailId + ' را دست نمی‌زند.')) return;
    setFulfilmentWritePending(true);
    setFulfilmentStatus('fulfilment-detail-status', 'در حال پاک کردن اطلاعات تحویل…', false);
    adminSessionReady.then(function () {
      return api('/api/admin/fulfilment/orders/' + encodeURIComponent(fulfilmentDetailId) + '/delivery', { method: 'DELETE' });
    }).then(function () {
      dropFulfilmentDeliveryFromClient();
      return loadAdminFulfilment(true).then(function () { return openFulfilmentDetail(fulfilmentDetailId, true); });
    }).then(function () {
      setFulfilmentWritePending(false);
      setFulfilmentStatus('fulfilment-detail-status', 'اطلاعات تحویل پاک شد و فقط یادداشتِ پاک‌شدن باقی ماند.', false);
    }, function (error) {
      return loadAdminFulfilment(true).then(function () { return openFulfilmentDetail(fulfilmentDetailId, true); }).then(function () {
        setFulfilmentWritePending(false);
        setFulfilmentStatus('fulfilment-detail-status', (error.message || 'پاک کردن اطلاعات تحویل انجام نشد.')
          + ' وضعیت از سرور دوباره خوانده شد.', true);
      });
    });
  }

  function changeFulfilmentState(action) {
    if (!fulfilmentDetailId || fulfilmentWritePending) return;
    var spec = FULFILMENT_ACTIONS[action];
    if (!spec) return;
    var payload = { action: action };
    if (action === 'shipped') {
      payload.carrier = fulfilmentField('ful-carrier');
      payload.trackingCode = fulfilmentField('ful-tracking');
    }
    if (action === 'cancelled') payload.cancelReason = fulfilmentField('ful-reason');
    if (typeof window.confirm === 'function' && !window.confirm('این تغییر وضعیت ثبت شود؟ ' + spec.label)) return;
    setFulfilmentWritePending(true);
    setFulfilmentStatus('fulfilment-detail-status', 'در حال ثبت تغییر وضعیت…', false);
    adminSessionReady.then(function () {
      return api('/api/admin/fulfilment/orders/' + encodeURIComponent(fulfilmentDetailId) + '/state', {
        method: 'POST', body: payload
      });
    }).then(function () {
      return loadAdminFulfilment(true).then(function () { return openFulfilmentDetail(fulfilmentDetailId, true); });
    }).then(function () {
      setFulfilmentWritePending(false);
      setFulfilmentStatus('fulfilment-detail-status', spec.label + ' ثبت شد؛ تاریخچهٔ تغییرات به‌روز شد.', false);
    }, function (error) {
      return loadAdminFulfilment(true).then(function () { return openFulfilmentDetail(fulfilmentDetailId, true); }).then(function () {
        setFulfilmentWritePending(false);
        setFulfilmentStatus('fulfilment-detail-status', (error.message || 'تغییر وضعیت انجام نشد.')
          + ' وضعیت از سرور دوباره خوانده شد.', true);
      });
    });
  }

  function createFulfilmentOrder() {
    if (fulfilmentWritePending) return;
    var productId = fulfilmentField('ful-new-product');
    var customerId = fulfilmentField('ful-new-customer');
    var status = 'fulfilment-status';
    if (!productId || !customerId) {
      setFulfilmentStatus(status, 'شناسهٔ اثر و شناسهٔ خریدار را وارد کنید.', true);
      return;
    }
    if (typeof window.confirm === 'function'
      && !window.confirm('برای این اثر و خریدار سفارش تحویل ساخته شود؟ ' + productId + ' / ' + customerId)) return;
    setFulfilmentWritePending(true);
    setFulfilmentStatus(status, 'در حال ساخت سفارش…', false);
    adminSessionReady.then(function () {
      return api('/api/admin/fulfilment/orders', { method: 'POST', body: { productId: productId, customerId: customerId } });
    }).then(function (data) {
      var order = data && data.order && isFulfilmentOrder(data.order) ? data.order : null;
      fulfilmentStateFilter = '';
      var filter = document.getElementById('fulfilment-state-filter');
      if (filter) filter.value = '';
      return loadAdminFulfilment(true).then(function () {
        setFulfilmentWritePending(false);
        if (!order) {
          setFulfilmentStatus(status, 'سفارش ساخته شد اما پاسخ سرور قابل خواندن نبود؛ فهرست تازه شد.', true);
          return;
        }
        setFulfilmentStatus(status, data.replay === true
          ? 'این سفارش از پیش وجود داشت؛ رکورد تازه‌ای نوشته نشد.'
          : 'سفارش ساخته شد و فقط یک بار در تاریخچه ثبت گرد.', false);
        return openFulfilmentDetail(order.orderId);
      });
    }, function (error) {
      return loadAdminFulfilment(true).then(function () {
        setFulfilmentWritePending(false);
        setFulfilmentStatus(status, error.message || 'ساخت سفارش انجام نشد.', true);
      });
    });
  }

  function initializeAdminFulfilmentPanel() {
    var rows = document.getElementById('fulfilment-rows');
    if (rows) {
      rows.addEventListener('click', function (event) {
        var button = event.target.closest('button[data-fulfilment-open]');
        if (!button) return;
        openFulfilmentDetail(button.getAttribute('data-fulfilment-open'));
      });
    }
    var refresh = document.getElementById('refresh-fulfilment');
    if (refresh) refresh.addEventListener('click', function () { loadAdminFulfilment(true); });
    var filter = document.getElementById('fulfilment-state-filter');
    if (filter) {
      filter.addEventListener('change', function () {
        fulfilmentStateFilter = filter.value;
        fulfilmentList = null;
        loadAdminFulfilment(true);
      });
    }
    var form = document.getElementById('fulfilment-delivery-form');
    if (form) form.addEventListener('submit', function (event) { event.preventDefault(); saveFulfilmentDelivery(); });
    var close = document.getElementById('fulfilment-close');
    if (close) close.addEventListener('click', closeFulfilmentDetail);
    var create = document.getElementById('ful-create');
    if (create) create.addEventListener('click', createFulfilmentOrder);
    var erase = document.getElementById('ful-delivery-erase');
    if (erase) erase.addEventListener('click', eraseFulfilmentDelivery);
    Object.keys(FULFILMENT_BUTTON_IDS).forEach(function (action) {
      var button = document.getElementById(FULFILMENT_BUTTON_IDS[action]);
      if (button) button.addEventListener('click', function () { changeFulfilmentState(action); });
    });
  }

  /* Read-only email outbox counts (audit item 11). Everything on screen comes from grouped counts and one fixed
     reason code: the endpoint selects no column that could hold an address, customer id, token, ciphertext or
     message body, and this panel offers no action that sends, retries, cancels or deletes anything. Values are
     re-checked here before they reach the document, so a hand-edited settings row or an unexpected status name is
     dropped rather than printed. */
  var adminOutboxCache = null;
  var adminOutboxRequest = null;
  var OUTBOX_STATUS_LABELS = {
    pending: 'در انتظار تلاش',
    processing: 'در حال تلاش',
    accepted: 'تحویل‌شده',
    failed: 'ناموفق',
    expired: 'منقضی‌شده'
  };
  var OUTBOX_TEMPLATE_ORDER = ['verify_email', 'password_reset', 'password_changed'];
  // The five auction notices share one column: the owner needs to know whether auction mail is backed up, and eight
  // template columns would not fit the card. Dropping this list would be a real fault rather than a cosmetic one —
  // the total column counts every template the server reports, so an unlisted domain would leave rows whose visible
  // columns refuse to add up to their own total.
  var OUTBOX_AUCTION_ORDER = ['auction_joined', 'auction_outbid', 'auction_proposed', 'auction_confirmed', 'auction_refund_due'];
  var OUTBOX_DRAIN_REASONS = {
    'email-disabled': 'ارسال رایانامه در این محیط خاموش است؛ صندوق بررسی نشد',
    'drain-failed': 'اجرا با خطا متوقف شد'
  };

  function outboxCount(value) {
    var number = Number(value);
    return isFinite(number) && number >= 0 ? Math.floor(number) : null;
  }

  function setOutboxStatus(text, isError) {
    var status = document.getElementById('outbox-status');
    if (!status) return;
    status.textContent = text || '';
    status.classList.toggle('is-error', Boolean(isError));
  }

  // The retry budget is shown because it is the number that explains a growing "failed" or "pending" column. It is
  // read from the server's policy rather than typed into the panel, so the two cannot drift apart.
  function outboxPolicyLine(policy) {
    var attempts = outboxCount(policy && policy.maxAttempts);
    var cap = Number(policy && policy.backoffCapMs);
    if (attempts === null || !isFinite(cap) || cap <= 0) return '';
    var span = cap >= 3600000 ? Math.round(cap / 3600000) + ' ساعت' : Math.round(cap / 60000) + ' دقیقه';
    return ' سیاست تلاش: حداکثر ' + attempts + ' بار، با فاصلهٔ رشدی تا ' + span + '.';
  }

  function outboxDrainLine(drain) {
    if (!drain || typeof drain !== 'object') return 'هنوز اجرای زمان‌بندی‌شده‌ای در این پایگاه داده ثبت نشده است.';
    var when = typeof drain.at === 'number' && isFinite(drain.at) ? termsUtcLabel(drain.at) : '—';
    if (drain.skipped === true) {
      return 'آخرین اجرای زمان‌بندی‌شده (' + when + '): ' + (OUTBOX_DRAIN_REASONS[drain.reason] || 'بدون هیچ اقدامی');
    }
    var parts = [
      'تحویل ' + (outboxCount(drain.delivered) || 0),
      'تلاش مجدد ' + (outboxCount(drain.retried) || 0),
      'به‌تعویق ' + (outboxCount(drain.deferred) || 0),
      'ناموفق ' + (outboxCount(drain.failed) || 0),
      'بدون تغییر ' + (outboxCount(drain.lost) || 0)
    ];
    return 'آخرین اجرای زمان‌بندی‌شده (' + when + '): ' + parts.join('، ') + '.';
  }

  function clearOutboxRows(body) {
    if (!body) return;
    while (body.firstChild) body.removeChild(body.firstChild);
  }

  function renderAdminEmailOutbox(payload) {
    var outbox = payload && payload.outbox;
    var wrap = document.getElementById('outbox-table-wrap');
    var body = document.getElementById('outbox-rows');
    var empty = document.getElementById('outbox-empty');
    var emptyTitle = document.getElementById('outbox-empty-title');
    var emptyNote = document.getElementById('outbox-empty-note');
    var line = document.getElementById('outbox-drain');
    clearOutboxRows(body);
    if (line) line.textContent = outboxDrainLine(payload && payload.drain) + outboxPolicyLine(payload && payload.policy);
    if (!outbox || typeof outbox !== 'object') {
      if (wrap) wrap.hidden = true;
      if (empty) empty.hidden = true;
      setOutboxStatus('ساختار پاسخ صندوق معتبر نیست.', true);
      return;
    }
    if (outbox.available !== true) {
      if (wrap) wrap.hidden = true;
      if (empty) empty.hidden = false;
      if (emptyTitle) emptyTitle.textContent = 'صندوق رایانامه در این پایگاه داده وجود ندارد';
      if (emptyNote) emptyNote.textContent = 'با اعمال مهاجرت‌های ۰۰۰۸، ۰۰۰۹ و ۰۰۱۴ روی پایگاه داده، همین‌جا شمارش‌ها دیده می‌شوند.';
      setOutboxStatus(typeof outbox.reason === 'string' && outbox.reason
        ? outbox.reason
        : 'شمارش صندوق در دسترس نیست.', true);
      return;
    }
    var totals = Object.create(null);
    var order = [];
    (Array.isArray(outbox.statuses) ? outbox.statuses : []).forEach(function (item) {
      if (!item || !OUTBOX_STATUS_LABELS[item.status]) return;
      var status = String(item.status);
      var count = outboxCount(item.count);
      if (totals[status] === undefined) order.push(status);
      totals[status] = (totals[status] || 0) + (count === null ? 0 : count);
    });
    var cross = Object.create(null);
    (Array.isArray(outbox.cells) ? outbox.cells : []).forEach(function (cell) {
      if (!cell) return;
      var count = outboxCount(cell.count);
      if (count === null) return;
      var status = String(cell.status), template = String(cell.template);
      if (totals[status] === undefined) return;
      var accountIndex = OUTBOX_TEMPLATE_ORDER.indexOf(template);
      var auctionIndex = OUTBOX_AUCTION_ORDER.indexOf(template);
      if (accountIndex < 0 && auctionIndex < 0) return;
      var key = status + '|' + template;
      cross[key] = (cross[key] || 0) + count;
    });
    var total = 0;
    order.forEach(function (status) { total += totals[status]; });
    if (total === 0 || !order.length) {
      if (wrap) wrap.hidden = true;
      if (empty) empty.hidden = false;
      if (emptyTitle) emptyTitle.textContent = 'هیچ پیامی در صندوق نیست';
      if (emptyNote) emptyNote.textContent = 'صندوق خالی است؛ شمارش‌ها پس از اولین ثبت‌نام تازه می‌شوند.';
      setOutboxStatus('صندوق رایانامه خالی است.', false);
      return;
    }
    if (empty) empty.hidden = true;
    if (wrap) wrap.hidden = false;
    order.forEach(function (status) {
      var row = document.createElement('tr');
      if (totals[status] === 0) row.className = 'is-idle';
      var label = document.createElement('th');
      label.scope = 'row';
      label.textContent = OUTBOX_STATUS_LABELS[status];
      row.appendChild(label);
      OUTBOX_TEMPLATE_ORDER.forEach(function (template) {
        var cell = document.createElement('td');
        cell.className = 'outbox-count';
        cell.dir = 'ltr';
        cell.textContent = String(cross[status + '|' + template] || 0);
        row.appendChild(cell);
      });
      var auctionTotal = 0;
      OUTBOX_AUCTION_ORDER.forEach(function (template) { auctionTotal += cross[status + '|' + template] || 0; });
      var auctionCell = document.createElement('td');
      auctionCell.className = 'outbox-count';
      auctionCell.dir = 'ltr';
      auctionCell.textContent = String(auctionTotal);
      row.appendChild(auctionCell);
      var sum = document.createElement('td');
      sum.className = 'outbox-count outbox-total';
      sum.dir = 'ltr';
      sum.textContent = String(totals[status]);
      row.appendChild(sum);
      if (body) body.appendChild(row);
    });
    var queued = (totals.pending || 0) + (totals.processing || 0);
    var failed = (totals.failed || 0) + (totals.expired || 0);
    setOutboxStatus('مجموع ' + total + ' پیام'
      + (queued ? ' — ' + queued + ' پیام هنوز در انتظار ارسال است' : '')
      + (failed ? ' — ' + failed + ' پیام به وضعیت پایان رسید' : '') + '.', failed > 0);
  }

  function loadAdminEmailOutbox(force) {
    if (adminOutboxCache && !force) {
      renderAdminEmailOutbox(adminOutboxCache);
      return Promise.resolve(adminOutboxCache);
    }
    if (adminOutboxRequest) return adminOutboxRequest;
    var button = document.getElementById('refresh-email-outbox');
    if (button) { button.disabled = true; button.setAttribute('aria-busy', 'true'); }
    setOutboxStatus('در حال خواندن شمارش صندوق…', false);
    adminOutboxRequest = adminSessionReady.then(function () {
      return api('/api/admin/email-outbox');
    }).then(function (data) {
      if (!data || !data.outbox) throw new Error('ساختار پاسخ صندوق معتبر نیست.');
      adminOutboxCache = data;
      renderAdminEmailOutbox(data);
      return data;
    }, function (error) {
      adminOutboxCache = null;
      setOutboxStatus(error.message || 'دریافت شمارش صندوق انجام نشد.', true);
      throw error;
    }).then(function (data) {
      adminOutboxRequest = null;
      if (button) { button.disabled = false; button.removeAttribute('aria-busy'); }
      return data;
    }, function (error) {
      adminOutboxRequest = null;
      if (button) { button.disabled = false; button.removeAttribute('aria-busy'); }
      throw error;
    });
    // A tab activation nobody is watching must not surface as an unhandled rejection; the status line already
    // reports the failure, and callers that do chain handlers still receive the error.
    adminOutboxRequest.catch(function () {});
    return adminOutboxRequest;
  }

  /* Bilingual Terms of Service. Draft and publish are deliberately separate actions: saving a draft changes nothing a
     customer can see, and publishing is refused while unsaved edits exist so the text that goes live is always the
     text that was actually stored. Published versions are immutable at the database, so "restore" publishes the old
     wording as a new version rather than rewinding anything. */
  var adminTermsCache = null;
  var adminTermsRequest = null;
  var adminTermsConsentsRequest = null;
  var adminTermsLoaded = false;
  var adminTermsDirty = false;
  var adminTermsSavePending = false;
  var adminTermsActionPending = false;
  var TERMS_TEXT_MAX_FALLBACK = 20000;

  function termsField(language) { return document.getElementById('terms-draft-' + language); }
  function termsFields() { return [termsField('fa'), termsField('en')]; }

  function setTermsStatus(message, isError) {
    var node = document.getElementById('terms-status');
    if (!node) return;
    node.textContent = message;
    if (isError === true) node.classList.add('error'); else node.classList.remove('error');
    if (isError === false && message) node.classList.add('success'); else node.classList.remove('success');
  }

  function termsUtcLabel(value) {
    if (typeof value !== 'number' || !isFinite(value)) return '—';
    var date = new Date(value);
    if (isNaN(date.getTime())) return '—';
    return date.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  }

  function termsCharCount(language) {
    var node = document.getElementById('terms-count-' + language);
    var field = termsField(language);
    if (!node || !field) return;
    var max = (adminTermsCache && adminTermsCache.textMax) || TERMS_TEXT_MAX_FALLBACK;
    node.textContent = Array.from(field.value || '').length + ' / ' + max + ' نویسه';
  }

  function markTermsDraftDirty() {
    if (!adminTermsLoaded || adminTermsDirty) return;
    adminTermsDirty = true;
    var summary = document.getElementById('terms-summary');
    if (summary) {
      summary.textContent = 'پیش‌نویس ذخیره‌نشده دارید';
      summary.classList.add('is-dirty');
    }
    var save = document.getElementById('save-terms-draft');
    if (save && !adminTermsSavePending) save.disabled = false;
    var publish = document.getElementById('publish-terms');
    if (publish) publish.disabled = true;
  }

  function bindAdminTermsDraft() {
    termsFields().forEach(function (field) {
      if (!field) return;
      var language = field.id.slice(-2);
      field.addEventListener('input', function () {
        markTermsDraftDirty();
        termsCharCount(language);
      });
    });
  }

  function termsTextLines(host, text) {
    while (host.firstChild) host.removeChild(host.firstChild);
    var lines = String(text || '').split('\n');
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i].trim();
      if (!line) continue;
      var node = document.createElement(/^#{1,3}\s+/.test(line) ? 'strong' : 'p');
      node.textContent = line.replace(/^#{1,3}\s+/, '');
      host.appendChild(node);
    }
    if (!host.firstChild) {
      var empty = document.createElement('p');
      empty.className = 'muted';
      empty.textContent = 'متنی ثبت نشده است.';
      host.appendChild(empty);
    }
  }

  function renderTermsVersions(versions) {
    var body = document.getElementById('terms-version-rows');
    var wrap = document.getElementById('terms-versions-wrap');
    var empty = document.getElementById('terms-versions-empty');
    if (!body || !wrap || !empty) return;
    while (body.firstChild) body.removeChild(body.firstChild);
    var current = adminTermsCache ? adminTermsCache.current : null;
    var list = versions || [];
    wrap.hidden = list.length === 0;
    empty.hidden = list.length !== 0;
    list.forEach(function (item) {
      var row = document.createElement('tr');
      var versionCell = document.createElement('td');
      versionCell.dir = 'ltr';
      var label = document.createElement('span');
      label.className = item.version === current ? 'status-pill open' : 'status-pill';
      label.textContent = item.version;
      versionCell.appendChild(label);
      row.appendChild(versionCell);
      var dateCell = document.createElement('td');
      dateCell.dir = 'ltr';
      dateCell.textContent = termsUtcLabel(item.publishedAt);
      row.appendChild(dateCell);
      var fromCell = document.createElement('td');
      fromCell.dir = 'ltr';
      fromCell.textContent = item.restoredFrom || '—';
      row.appendChild(fromCell);
      var actionCell = document.createElement('td');
      var actions = document.createElement('div');
      actions.className = 'row-actions';
      var view = document.createElement('button');
      view.type = 'button';
      view.className = 'small-action';
      view.textContent = 'مشاهده';
      view.dataset.termsAction = 'view';
      view.dataset.termsVersion = item.version;
      actions.appendChild(view);
      if (item.version !== current) {
        var restore = document.createElement('button');
        restore.type = 'button';
        restore.className = 'small-action';
        restore.textContent = 'بازیابی به‌عنوان نسخهٔ تازه';
        restore.dataset.termsAction = 'restore';
        restore.dataset.termsVersion = item.version;
        actions.appendChild(restore);
      }
      actionCell.appendChild(actions);
      row.appendChild(actionCell);
      body.appendChild(row);
    });
  }

  function renderTermsConsents(consents, message) {
    var body = document.getElementById('terms-consent-rows');
    var wrap = document.getElementById('terms-consents-wrap');
    var empty = document.getElementById('terms-consents-empty');
    if (!body || !wrap || !empty) return;
    while (body.firstChild) body.removeChild(body.firstChild);
    var list = consents || [];
    wrap.hidden = list.length === 0;
    empty.hidden = list.length !== 0;
    if (message) empty.querySelector('p').textContent = message;
    list.forEach(function (item) {
      var row = document.createElement('tr');
      var cells = [
        { value: item.customerId || '—', ltr: true },
        { value: item.termsVersion || '—', ltr: true },
        { value: termsUtcLabel(item.acceptedAt), ltr: true },
        { value: item.language === 'fa' ? 'فارسی' : (item.language === 'en' ? 'English' : 'ثبت نشده') }
      ];
      cells.forEach(function (spec) {
        var cell = document.createElement('td');
        if (spec.ltr) cell.dir = 'ltr';
        cell.textContent = spec.value;
        row.appendChild(cell);
      });
      body.appendChild(row);
    });
  }

  function renderAdminTerms(state) {
    var fa = termsField('fa'), en = termsField('en');
    if (fa) fa.value = state.draft.fa || '';
    if (en) en.value = state.draft.en || '';
    termsCharCount('fa');
    termsCharCount('en');
    adminTermsDirty = false;
    var storageAvailable = !state.storage || state.storage.available !== false;
    var summary = document.getElementById('terms-summary');
    if (summary) {
      summary.classList.remove('is-dirty');
      summary.textContent = state.current ? 'منتشرشده: ' + state.current : 'چیزی منتشر نشده است';
    }
    var version = document.getElementById('terms-current-version');
    if (version) version.textContent = state.current || 'هنوز نسخه‌ای منتشر نشده';
    if (version) version.dir = state.current ? 'ltr' : 'rtl';
    var meta = document.getElementById('terms-current-meta');
    if (meta) {
      meta.textContent = state.publishedAt ? 'انتشار ' + termsUtcLabel(state.publishedAt) : '—';
      meta.dir = 'ltr';
    }
    var note = document.getElementById('terms-current-note');
    if (note) {
      // The consent target is not the same fact as "what /terms/ shows": the shipped draft file stays reachable while
      // nothing is published, but it is no longer a version a registration may record, so the note must not promise it.
      note.textContent = !storageAvailable
        ? (state.storage.error || 'دادهٔ نسخه‌ها در دسترس نیست') + ' تا این مهاجرت اعمال نشود، پیش‌نویس را می‌توانید ذخیره کنید ولی انتشار ممکن نیست.'
        : (state.consentTarget
          ? 'صفحهٔ /terms/ همین متن را نمایش می‌دهد و ثبت‌نام نسخهٔ ' + state.consentTarget + ' را به‌عنوان پذیرش ثبت می‌کند. ویرایش پیش‌نویس تا زمان انتشار روی آن تأثیری ندارد.'
          : 'تا اولین انتشار، ثبت‌نام با خطای ۵۰۳ متوقف می‌شود و هیچ پذیرشی ثبت نمی‌شود؛ صفحهٔ قوانین همچنان همان پیش‌نویس فایل را نشان می‌دهد.');
    }
    var draftNote = document.getElementById('terms-draft-note');
    if (draftNote) {
      draftNote.textContent = 'آخرین ذخیرهٔ فارسی: ' + termsUtcLabel(state.draft.updatedAt && state.draft.updatedAt.fa)
        + ' — آخرین ذخیرهٔ انگلیسی: ' + termsUtcLabel(state.draft.updatedAt && state.draft.updatedAt.en);
    }
    renderTermsVersions(state.versions);
    var save = document.getElementById('save-terms-draft');
    if (save) save.disabled = adminTermsSavePending;
    var publish = document.getElementById('publish-terms');
    if (publish) publish.disabled = adminTermsActionPending || !storageAvailable;
    termsFields().forEach(function (field) { if (field) field.disabled = false; });
  }

  function loadAdminTerms(force) {
    if (adminTermsCache && !force) {
      renderAdminTerms(adminTermsCache);
      loadAdminTermsConsents();
      return Promise.resolve(adminTermsCache);
    }
    if (adminTermsRequest) return adminTermsRequest;
    setTermsStatus('در حال خواندن قوانین…', false);
    adminTermsRequest = adminSessionReady.then(function () {
      return api('/api/admin/terms');
    }).then(function (data) {
      if (!data || !data.draft) throw new Error('ساختار پاسخ قوانین معتبر نیست.');
      adminTermsCache = data;
      adminTermsLoaded = true;
      renderAdminTerms(data);
      setTermsStatus(data.storage && data.storage.available === false
        ? data.storage.error
        : 'پیش‌نویس و نسخه‌ها از سرور خوانده شد.', false);
      loadAdminTermsConsents();
      return data;
    }, function (error) {
      setTermsStatus(error.message || 'دریافت قوانین انجام نشد.', true);
      throw error;
    }).then(function (value) {
      adminTermsRequest = null;
      return value;
    }, function (error) {
      adminTermsRequest = null;
      throw error;
    });
    return adminTermsRequest;
  }

  function loadAdminTermsConsents() {
    if (adminTermsConsentsRequest) return adminTermsConsentsRequest;
    adminTermsConsentsRequest = adminSessionReady.then(function () {
      return api('/api/admin/terms/consents');
    }).then(function (data) {
      renderTermsConsents((data && data.consents) || [], null);
      return data;
    }, function (error) {
      renderTermsConsents([], error.message || 'سوابق پذیرش خوانده نشد.');
      return null;
    }).then(function (value) {
      adminTermsConsentsRequest = null;
      return value;
    }, function (error) {
      adminTermsConsentsRequest = null;
      throw error;
    });
    return adminTermsConsentsRequest;
  }

  function setTermsBusy(button, fields, busy) {
    if (button) {
      button.disabled = busy;
      if (busy) button.setAttribute('aria-busy', 'true'); else button.removeAttribute('aria-busy');
    }
    fields.forEach(function (field) { if (field) field.disabled = busy; });
  }

  function saveAdminTermsDraft() {
    if (adminTermsSavePending) return;
    var button = document.getElementById('save-terms-draft');
    var fields = termsFields();
    if (!button || !fields[0] || !fields[1]) return;
    adminTermsSavePending = true;
    setTermsBusy(button, fields, true);
    setTermsStatus('در حال ذخیرهٔ پیش‌نویس…', false);
    adminSessionReady.then(function () {
      return api('/api/admin/terms/draft', { method: 'PUT', body: { fa: fields[0].value, en: fields[1].value } });
    }).then(function (data) {
      if (!data || !data.draft) throw new Error('پاسخ ذخیرهٔ پیش‌نویس معتبر نیست.');
      adminTermsCache = Object.assign({}, adminTermsCache, { draft: data.draft });
      renderAdminTerms(adminTermsCache);
      setTermsStatus('پیش‌نویس ذخیره شد. منتشر نشده است: مشتریان همان نسخهٔ منتشرشدهٔ قبلی را می‌بینند.', false);
    }, function (error) {
      adminTermsCache = null;
      return loadAdminTerms(true).then(function () {
        setTermsStatus((error.message || 'ذخیرهٔ پیش‌نویس انجام نشد.') + ' متن دوباره از سرور خوانده شد.', true);
      }).catch(function () {
        setTermsStatus(error.message || 'ذخیرهٔ پیش‌نویس انجام نشد.', true);
      });
    }).then(function () {
      adminTermsSavePending = false;
      setTermsBusy(document.getElementById('save-terms-draft'), termsFields(), false);
      var publish = document.getElementById('publish-terms');
      if (publish) publish.disabled = adminTermsActionPending
        || !adminTermsCache || (adminTermsCache.storage && adminTermsCache.storage.available === false);
    });
  }

  function publishAdminTerms() {
    if (adminTermsActionPending) return;
    var button = document.getElementById('publish-terms');
    var fields = termsFields();
    if (!button) return;
    // A draft that was typed but never saved must not be published by accident: the server publishes the stored draft.
    if (adminTermsDirty) {
      setTermsStatus('پیش‌نویس ذخیره‌نشده دارید. ابتدا «ذخیرهٔ پیش‌نویس» را بزنید؛ منتشر شدن، همان متن ذخیره‌شده را می‌فرستد.', true);
      return;
    }
    if (!String(fields[0].value || '').trim() || !String(fields[1].value || '').trim()) {
      setTermsStatus('برای انتشار، هر دو متن فارسی و انگلیسی باید پر باشد.', true);
      return;
    }
    if (typeof window.confirm === 'function' && !window.confirm(
      'نسخهٔ تازه از پیش‌نویس ذخیره‌شده منتشر شود؟ مشتریان تازه‌وارد دقیقاً همین متن را می‌بینند و پذیرش همین نسخه برایشان ثبت می‌شود. نسخه‌های منتشرشدهٔ قبلی تغییر نمی‌کنند.'
    )) return;
    adminTermsActionPending = true;
    setTermsBusy(button, fields, true);
    setTermsStatus('در حال انتشار نسخهٔ تازه…', false);
    adminSessionReady.then(function () {
      return api('/api/admin/terms/publish', { method: 'POST', body: { confirm: true } });
    }).then(function (data) {
      if (!data || typeof data.version !== 'string') throw new Error('پاسخ انتشار قوانین معتبر نیست.');
      adminTermsCache = null;
      return loadAdminTerms(true).then(function () {
        setTermsStatus('نسخهٔ ' + data.version + ' در ' + termsUtcLabel(data.publishedAt) + ' منتشر شد. نام نسخه‌های قبلی در تاریخچه باقی مانده است.', false);
      });
    }, function (error) {
      adminTermsCache = null;
      return loadAdminTerms(true).then(function () {
        setTermsStatus((error.message || 'انتشار قوانین انجام نشد.') + ' وضعیت فعلی دوباره از سرور خوانده شد.', true);
      }).catch(function () {
        setTermsStatus(error.message || 'انتشار قوانین انجام نشد.', true);
      });
    }).then(function () {
      adminTermsActionPending = false;
      setTermsBusy(document.getElementById('publish-terms'), termsFields(), false);
    });
  }

  function viewAdminTermsVersion(version) {
    if (!version) return;
    var host = document.getElementById('terms-view');
    var label = document.getElementById('terms-view-label');
    if (!host) return;
    adminSessionReady.then(function () {
      return api('/api/admin/terms/versions/' + encodeURIComponent(version));
    }).then(function (data) {
      if (!data || !data.version || data.version.version !== version) throw new Error('پاسخ نسخهٔ قوانین معتبر نیست.');
      label.textContent = 'نمایش فقط‌خواندنی ' + version + ' — انتشار ' + termsUtcLabel(data.version.publishedAt)
        + ' — SHA-256 فارسی ' + (data.version.faSha256 || '').slice(0, 12) + ' — SHA-256 انگلیسی ' + (data.version.enSha256 || '').slice(0, 12);
      label.dir = 'ltr';
      termsTextLines(document.getElementById('terms-view-fa'), data.version.fa);
      termsTextLines(document.getElementById('terms-view-en'), data.version.en);
      host.hidden = false;
      setTermsStatus('متن ' + version + ' نمایش داده شد. این نسخه تغییرناپذیر است.', false);
    }, function (error) {
      setTermsStatus(error.message || 'خواندن نسخهٔ قوانین انجام نشد.', true);
    });
  }

  function restoreAdminTerms(version) {
    if (adminTermsActionPending || !version) return;
    var button = document.getElementById('publish-terms');
    if (typeof window.confirm === 'function' && !window.confirm(
      'متن ' + version + ' به‌عنوان نسخهٔ تازه منتشر شود؟ نسخهٔ قدیمی دست‌نخورده می‌ماند و پذیرش‌های ثبت‌شده بازنویسی نمی‌شوند.'
    )) return;
    adminTermsActionPending = true;
    setTermsBusy(button, termsFields(), true);
    setTermsStatus('در حال بازیابی ' + version + '…', false);
    adminSessionReady.then(function () {
      return api('/api/admin/terms/versions/' + encodeURIComponent(version) + '/restore', { method: 'POST', body: { confirm: true } });
    }).then(function (data) {
      if (!data || typeof data.version !== 'string') throw new Error('پاسخ بازیابی معتبر نیست.');
      adminTermsCache = null;
      return loadAdminTerms(true).then(function () {
        setTermsStatus('متن ' + data.restoredFrom + ' در قالب ' + data.version + ' منتشر شد.', false);
      });
    }, function (error) {
      adminTermsCache = null;
      return loadAdminTerms(true).then(function () {
        setTermsStatus((error.message || 'بازیابی انجام نشد.') + ' وضعیت فعلی دوباره از سرور خوانده شد.', true);
      }).catch(function () {
        setTermsStatus(error.message || 'بازیابی انجام نشد.', true);
      });
    }).then(function () {
      adminTermsActionPending = false;
      setTermsBusy(document.getElementById('publish-terms'), termsFields(), false);
    });
  }

  function saveAdminSettings() {
    var fields = contactFields.map(function (field) { return document.getElementById(field.id); });
    var button = document.getElementById('save-settings');
    if (fields.indexOf(null) !== -1 || !button || adminSettingsSavePending) return;
    if (!adminSettingsCache || typeof adminSettingsCache !== 'object') {
      setAdminSettingsSaveMessage('تنظیمات بارگذاری نشده‌اند؛ ذخیره انجام نشد.', true);
      return;
    }

    var originalFieldDisabled = fields.map(function (field) { return field.disabled; });
    adminSettingsSavePending = true;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    fields.forEach(function (field) { field.disabled = true; });
    setAdminSettingsSaveMessage('در حال ذخیرهٔ تنظیمات عمومی...', false);

    var payload = {};
    contactFields.forEach(function (field, index) { payload[field.key] = fields[index].value; });

    adminSessionReady.then(function () {
      return api('/api/admin/settings/contact', { method: 'PUT', body: payload });
    }).then(function (data) {
      if (!data || !data.settings || typeof data.settings !== 'object') {
        throw new Error('ساختار پاسخ ذخیرهٔ تنظیمات معتبر نیست.');
      }
      adminSettingsCache = Object.assign({}, adminSettingsCache, data.settings);
      adminSettingsRequest = null;
      return adminSessionReady.then(function () { return api('/api/admin/settings'); }).then(function (freshData) {
        if (!freshData || !freshData.settings || typeof freshData.settings !== 'object') {
          throw new Error('ساختار پاسخ تازه‌سازی تنظیمات معتبر نیست.');
        }
        adminSettingsCache = freshData.settings;
        applyContactValues(freshData.settings);
        setAdminSettingsSaveMessage('تنظیمات عمومی ذخیره و دوباره بارگذاری شد.', false);
      }).catch(function (error) {
        applyContactValues(data.settings);
        setAdminSettingsSaveMessage('تنظیمات ذخیره شد، اما تازه‌سازی ناموفق بود: ' + (error.message || 'خطا در دریافت تنظیمات.'), true);
      });
    }).catch(function (error) {
      setAdminSettingsSaveMessage(error.message || 'ذخیرهٔ تنظیمات انجام نشد.', true);
    }).then(function () {
      fields.forEach(function (field, index) { field.disabled = originalFieldDisabled[index]; });
      adminSettingsSavePending = false;
      button.disabled = false;
      button.removeAttribute('aria-busy');
    });
  }

  function fetchAdminSettings() {
    if (adminSettingsCache) return Promise.resolve(adminSettingsCache);
    if (adminSettingsRequest) return adminSettingsRequest;
    adminSettingsRequest = adminSessionReady.then(function () {
      return api('/api/admin/settings');
    }).then(function (data) {
      if (!data || !data.settings || typeof data.settings !== 'object') throw new Error('ساختار پاسخ تنظیمات معتبر نیست.');
      adminSettingsCache = data.settings;
      return adminSettingsCache;
    }).then(function (settings) {
      adminSettingsRequest = null;
      return settings;
    }, function (error) {
      adminSettingsRequest = null;
      throw error;
    });
    return adminSettingsRequest;
  }

  function fetchAdminGateways() {
    if (adminGatewaysCache) return Promise.resolve(adminGatewaysCache);
    if (adminGatewaysRequest) return adminGatewaysRequest;
    adminGatewaysRequest = adminSessionReady.then(function () {
      return api('/api/admin/gateways');
    }).then(function (data) {
      if (!data || !Array.isArray(data.gateways)) throw new Error('ساختار پاسخ درگاه‌ها معتبر نیست.');
      adminGatewaysCache = data.gateways;
      return adminGatewaysCache;
    }).then(function (gateways) {
      adminGatewaysRequest = null;
      return gateways;
    }, function (error) {
      adminGatewaysRequest = null;
      throw error;
    });
    return adminGatewaysRequest;
  }

  function fetchAdminSummary() {
    if (adminSummaryCache) return Promise.resolve(adminSummaryCache);
    if (adminSummaryRequest) return adminSummaryRequest;
    adminSummaryRequest = adminSessionReady.then(function () {
      return api('/api/admin/summary');
    }).then(function (data) {
      if (!data || !Number.isSafeInteger(data.entries) || data.entries < 0 || !Number.isSafeInteger(data.products) || data.products < 0 ||
          !Number.isSafeInteger(data.paid) || data.paid < 0 || !Number.isSafeInteger(data.paidToman) || data.paidToman < 0) {
        throw new Error('ساختار پاسخ آمار معتبر نیست.');
      }
      adminSummaryCache = { entries: data.entries, products: data.products, paid: data.paid, paidToman: data.paidToman };
      return adminSummaryCache;
    }).then(function (summary) {
      adminSummaryRequest = null;
      return summary;
    }, function (error) {
      adminSummaryRequest = null;
      throw error;
    });
    return adminSummaryRequest;
  }

  function loadAdminDashboard() {
    var panel = document.getElementById('panel-dashboard');
    if (!panel) return Promise.resolve();
    if (adminDashboardLoaded) return Promise.resolve();
    if (adminDashboardRequest) return adminDashboardRequest;

    var productsValue = document.getElementById('stat-products');
    var entriesValue = document.getElementById('stat-entries');
    var paidValue = document.getElementById('stat-paid');
    var cards = Array.prototype.slice.call(panel.querySelectorAll('.stats-grid .stat-card'));
    var gatewayCard = cards[3];
    var entriesCard = entriesValue && entriesValue.closest('.stat-card');
    var paidCard = paidValue && paidValue.closest('.stat-card');
    var recent = panel.querySelector('.content-grid .empty-state');
    var syncNote = panel.querySelector('.side-note small');
    var sideNoteText = panel.querySelector('.side-note > p');
    var dateLabel = panel.querySelector('.page-heading .eyebrow');

    if (dateLabel) dateLabel.textContent = new Date().toLocaleDateString('fa-IR', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    if (entriesCard) {
      var entriesLabel = entriesCard.querySelector('.stat-label');
      var entriesNote = entriesCard.querySelector('small');
      if (entriesLabel) entriesLabel.textContent = 'همهٔ ورودی‌ها (از ابتدا)';
      if (entriesNote) entriesNote.textContent = 'شمارش کل ورودی‌ها';
    }
    if (paidCard) {
      var paidLabel = paidCard.querySelector('.stat-label');
      var paidNote = paidCard.querySelector('small');
      if (paidLabel) paidLabel.textContent = 'پرداخت‌های تأییدشده';
      if (paidNote) paidNote.textContent = 'شمارش در دسترس نیست';
    }
    if (recent) {
      var recentHeading = recent.querySelector('strong');
      var recentNote = recent.querySelector('p');
      if (recentHeading) recentHeading.textContent = 'ورودی‌های اخیر در دسترس نیست';
      if (recentNote) recentNote.textContent = 'این بخش هنوز به فهرست ورودی‌ها متصل نشده است.';
    }
    if (syncNote) syncNote.textContent = 'وضعیت همگام‌سازی: در دسترس نیست';
    if (sideNoteText) sideNoteText.textContent = 'این نما داده‌ها را با درخواست‌های فقط‌خواندنی و نشست‌دار دریافت می‌کند؛ داده‌ای در مرورگر ذخیره نمی‌شود.';

    function showUnavailable(node, message) {
      if (node) node.textContent = message;
    }
    if (productsValue) showUnavailable(productsValue, '—');
    if (entriesValue) showUnavailable(entriesValue, '—');
    if (paidValue) showUnavailable(paidValue, '—');
    if (gatewayCard) {
      var gatewayValue = gatewayCard.querySelector('.stat-word');
      var gatewayNote = gatewayCard.querySelector('small');
      showUnavailable(gatewayValue, '—');
      showUnavailable(gatewayNote, 'وضعیت پیکربندی در دسترس نیست');
    }
    var requests = [
      fetchAdminSummary().then(function (value) { return { value: value }; }, function (error) { return { error: error }; }),
      loadAdminProducts().then(function () {
        return adminProductsCache ? { value: adminProductsCache } : { error: new Error('فهرست محصولات دریافت نشد.') };
      }, function (error) { return { error: error }; }),
      fetchAdminSettings().then(function (value) { return { value: value }; }, function (error) { return { error: error }; }),
      fetchAdminGateways().then(function (value) { return { value: value }; }, function (error) { return { error: error }; })
    ];

    adminDashboardRequest = Promise.all(requests).then(function (results) {
      var summaryResult = results[0];
      var productsResult = results[1];
      var settingsResult = results[2];
      var gatewaysResult = results[3];
      var numberFormat = new Intl.NumberFormat('fa-IR');

      if (summaryResult.value && entriesValue) entriesValue.textContent = numberFormat.format(summaryResult.value.entries);
      if (entriesCard) {
        var entriesNote = entriesCard.querySelector('small');
        if (entriesNote) entriesNote.textContent = summaryResult.value ? 'شمارش کل ورودی‌ها' : 'شمارش در دسترس نیست';
      }
      if (productsResult.value && productsValue) {
        var publicCount = productsResult.value.filter(function (product) {
          return product && !product.hidden && (product.status === 'open' || product.status === 'ended');
        }).length;
        productsValue.textContent = numberFormat.format(publicCount);
      }
      if (productsValue) {
        var productsCard = productsValue.closest('.stat-card');
        var productsNote = productsCard && productsCard.querySelector('small');
        if (productsNote) productsNote.textContent = productsResult.value ? 'در فهرست عمومی' : 'شمارش در دسترس نیست';
      }
      if (summaryResult.value && paidValue) {
        paidValue.textContent = numberFormat.format(summaryResult.value.paid);
        var paidCardNote = paidCard && paidCard.querySelector('small');
        if (paidCardNote) paidCardNote.textContent = 'مجموع مبلغ: ' + numberFormat.format(summaryResult.value.paidToman) + ' تومان؛ سفارش‌های آزمایشی شامل نمی‌شوند';
      }

      if (gatewayCard && settingsResult.value && gatewaysResult.value) {
        var settings = settingsResult.value;
        var gateway = gatewaysResult.value.find(function (item) { return item && item.gatewayKey === settings.defaultGateway; });
        var gatewayValue = gatewayCard.querySelector('.stat-word');
        var gatewayNote = gatewayCard.querySelector('small');
        if (gateway) {
          if (gatewayValue) gatewayValue.textContent = String(gateway.displayName || gateway.gatewayKey);
          var modeLabel = gateway.mode === 'test' ? 'آزمایشی' : (gateway.mode === 'live' ? 'واقعیِ ثبت‌شده' : 'نامشخص');
          if (gatewayNote) gatewayNote.textContent = 'وضعیت پیکربندی: ' + (gateway.enabled ? 'فعال' : 'غیرفعال') + '؛ حالت ' + modeLabel + ' (عملیاتی بودن پرداخت تأیید نمی‌شود)';
        } else if (gatewayValue && gatewayNote) {
          gatewayValue.textContent = String(settings.defaultGateway || '—');
          gatewayNote.textContent = 'جزئیات پیکربندی در دسترس نیست؛ وضعیت پرداخت عملیاتی تأیید نمی‌شود.';
        }
      }

      adminDashboardLoaded = results.every(function (result) { return Boolean(result.value); });
      adminDashboardRequest = null;
    }, function () {
      adminDashboardRequest = null;
    });
    return adminDashboardRequest;
  }

  function renderAdminSettings(settings, gateways) {
    var allowChoice = document.getElementById('allow-choice');
    var defaultGateway = document.getElementById('default-gateway');
    applyContactValues(settings);
    if (allowChoice) allowChoice.checked = Boolean(settings.visitorsChooseGateway);
    if (defaultGateway) {
      var defaultOption = Array.prototype.find.call(defaultGateway.options, function (option) {
        return option.value === String(settings.defaultGateway || '');
      });
      defaultGateway.selectedIndex = defaultOption ? defaultOption.index : -1;
    }

    var zibal = gateways.find(function (gateway) { return gateway && gateway.gatewayKey === 'zibal'; });
    if (!zibal) return;
    var enabled = document.getElementById('gateway-enabled');
    var name = document.getElementById('gateway-name');
    var mode = document.getElementById('gateway-mode');
    var priority = document.getElementById('gateway-priority');
    var credentialState = document.getElementById('credential-state');
    if (enabled) enabled.checked = Boolean(zibal.enabled);
    if (name) name.value = String(zibal.displayName || '');
    if (mode) {
      var modeOption = Array.prototype.find.call(mode.options, function (option) {
        return option.value === String(zibal.mode || '') && !option.disabled;
      });
      mode.selectedIndex = modeOption ? modeOption.index : -1;
    }
    if (priority && Number.isFinite(Number(zibal.priority))) priority.value = String(zibal.priority);
    if (credentialState) credentialState.textContent = zibal.credentialSet ? 'شناسهٔ پذیرنده تنظیم شده' : 'شناسهٔ پذیرنده تنظیم نشده';
  }

  function loadAdminSettings() {
    makeAdminSettingsReadOnly();
    var toast = document.getElementById('toast');
    var saveButton = document.getElementById('save-settings');
    if (saveButton) saveButton.disabled = adminSettingsSavePending;
    loadAdminAppearance(false);
    if (adminSettingsLoadRequest) return adminSettingsLoadRequest;
    if (adminSettingsCache && adminGatewaysCache) {
      return Promise.resolve();
    }

    if (toast) {
      toast.textContent = 'در حال بارگذاری تنظیمات فقط‌خواندنی...';
      toast.classList.remove('error');
      toast.hidden = false;
    }
    adminSettingsLoadRequest = Promise.all([
      fetchAdminSettings().then(function (settings) { return { value: settings }; }, function (error) { return { error: error }; }),
      fetchAdminGateways().then(function (gateways) { return { value: gateways }; }, function (error) { return { error: error }; })
    ]).then(function (results) {
      if (results[0].value) {
        renderAdminSettings(results[0].value, results[1].value || []);
      }
      if (toast) {
        var errors = results.filter(function (result) { return result.error; });
        toast.textContent = errors.length
          ? 'خطا در دریافت تنظیمات: ' + errors.map(function (result) { return result.error.message || 'درخواست انجام نشد.'; }).join('، ')
          : 'تنظیمات فقط‌خواندنی بارگذاری شد.';
        toast.classList.toggle('error', errors.length > 0);
        toast.hidden = false;
      }
      var saveButton = document.getElementById('save-settings');
      if (saveButton) saveButton.disabled = !adminSettingsCache;
      adminSettingsLoadRequest = null;
    });
    return adminSettingsLoadRequest;
  }

  function adminProductSearchText() {
    var field = document.getElementById('product-search');
    return field && typeof field.value === 'string' ? field.value.trim().toLowerCase() : '';
  }

  function renderAdminProducts() {
    var body = document.getElementById('product-rows');
    var count = document.getElementById('product-count');
    var empty = document.getElementById('products-empty');
    if (!body || !count || !empty || !Array.isArray(adminProductsCache)) return;
    var term = adminProductSearchText();
    var products = term
      ? adminProductsCache.filter(function (product) {
        var translationText = product.translations && typeof product.translations === 'object'
          ? ['fa', 'en'].map(function (language) {
            var value = product.translations[language];
            return value ? String(value.title || '') + ' ' + String(value.description || '') : '';
          }).join(' ')
          : '';
        return (String(product.title || '') + ' ' + translationText).toLowerCase().indexOf(term) !== -1 ||
          String(product.slug || '').toLowerCase().indexOf(term) !== -1;
      })
      : adminProductsCache;

    body.textContent = '';
    count.textContent = new Intl.NumberFormat('fa-IR').format(products.length) + ' محصول';
    empty.hidden = products.length !== 0;
    var statusLabels = { draft: 'پیش‌نویس', open: 'باز', ended: 'پایان‌یافته' };

    products.forEach(function (product) {
      var row = document.createElement('tr');
      var nameCell = document.createElement('td');
      var nameWrap = document.createElement('div');
      nameWrap.className = 'product-cell';
      var thumb = document.createElement('span');
      thumb.className = 'product-thumb';
      thumb.setAttribute('aria-hidden', 'true');
      thumb.textContent = '◎';
      var textWrap = document.createElement('span');
      var title = document.createElement('strong');
      title.textContent = String(product.title || '—');
      var slug = document.createElement('small');
      slug.dir = 'ltr';
      slug.textContent = String(product.slug || '');
      textWrap.appendChild(title);
      textWrap.appendChild(slug);
      nameWrap.appendChild(thumb);
      nameWrap.appendChild(textWrap);
      nameCell.appendChild(nameWrap);
      row.appendChild(nameCell);

      var statusCell = document.createElement('td');
      var status = document.createElement('span');
      status.className = 'status-pill ' + (product.hidden ? 'hidden-status' : (['draft', 'open', 'ended'].indexOf(product.status) >= 0 ? product.status : ''));
      status.textContent = product.hidden ? 'پنهان' : (statusLabels[product.status] || String(product.status || 'نامشخص'));
      statusCell.appendChild(status);
      row.appendChild(statusCell);

      [product.basePriceToman, product.entryFeeToman].forEach(function (amount) {
        var cell = document.createElement('td');
        cell.textContent = new Intl.NumberFormat('fa-IR').format(Number(amount || 0)) + ' تومان';
        row.appendChild(cell);
      });
      var closesAt = document.createElement('td');
      var closeDate = product.closesAt ? new Date(product.closesAt) : null;
      closesAt.textContent = closeDate && !isNaN(closeDate.getTime()) ? closeDate.toLocaleString('fa-IR') : '—';
      row.appendChild(closesAt);

      var actionsCell = document.createElement('td');
      var actions = document.createElement('div');
      actions.className = 'row-actions';
      var editButton = document.createElement('button');
      editButton.type = 'button';
      editButton.className = 'button button-subtle';
      editButton.dataset.productAction = 'edit';
      editButton.dataset.productId = String(product.id || '');
      editButton.setAttribute('aria-label', 'ویرایش محصول ' + String(product.title || ''));
      editButton.textContent = 'ویرایش';
      var deleteButton = document.createElement('button');
      deleteButton.type = 'button';
      deleteButton.className = 'small-action danger';
      deleteButton.dataset.productAction = 'delete';
      deleteButton.dataset.productId = String(product.id || '');
      deleteButton.setAttribute('aria-label', 'حذف محصول ' + String(product.title || ''));
      deleteButton.textContent = 'حذف';
      actions.appendChild(editButton);
      actions.appendChild(deleteButton);
      actionsCell.appendChild(actions);
      row.appendChild(actionsCell);
      body.appendChild(row);
    });
  }

  function loadAdminProducts() {
    var body = document.getElementById('product-rows');
    var count = document.getElementById('product-count');
    var empty = document.getElementById('products-empty');
    if (!body || !count || !empty || adminProductsLoaded) return Promise.resolve();
    if (adminProductsRequest) return adminProductsRequest;

    count.textContent = 'در حال بارگذاری...';
    empty.hidden = true;
    body.textContent = '';
    var loadingRow = document.createElement('tr');
    var loadingCell = document.createElement('td');
    loadingCell.colSpan = 6;
    loadingCell.textContent = 'در حال دریافت فهرست محصولات...';
    loadingRow.appendChild(loadingCell);
    body.appendChild(loadingRow);

    adminProductsRequest = adminSessionReady.then(function () {
      return api('/api/admin/products');
    }).then(function (data) {
      if (!data || !Array.isArray(data.products)) throw new Error('ساختار پاسخ فهرست محصولات معتبر نیست.');
      adminProductsCache = data.products;
      renderAdminProducts();
      adminProductsLoaded = true;
      adminProductsRequest = null;
    }).catch(function (error) {
      body.textContent = '';
      count.textContent = 'خطا در دریافت محصولات';
      var errorRow = document.createElement('tr');
      var errorCell = document.createElement('td');
      errorCell.colSpan = 6;
      errorCell.textContent = error.message || 'فهرست محصولات دریافت نشد.';
      errorRow.appendChild(errorCell);
      body.appendChild(errorRow);
      adminProductsRequest = null;
    });
    return adminProductsRequest;
  }

  function deleteAdminProduct(product) {
    if (adminProductSavePending || !product || !product.id) return;
    var title = String(product.title || product.slug || product.id);
    if (typeof window.confirm === 'function' && !window.confirm('محصول «' + title + '» حذف شود؟ حذف فقط برای محصول بدون ورودی و پرداخت ممکن است.')) return;
    setProductFormBusy(true);
    showProductFormMessage('در حال حذف محصول...', false);
    adminSessionReady.then(function () {
      return api('/api/admin/products/' + encodeURIComponent(product.id), { method: 'DELETE' });
    }).then(function () {
      adminProductsLoaded = false;
      adminProductsRequest = null;
      adminProductsCache = null;
      setProductFormBusy(false);
      return loadAdminProducts().then(function () {
        showProductFormMessage(adminProductsLoaded ? 'محصول حذف شد.' : 'محصول حذف شد، اما تازه‌سازی فهرست ناموفق بود.', !adminProductsLoaded);
      });
    }).catch(function (error) {
      setProductFormBusy(false);
      showProductFormMessage(error && error.message ? error.message : 'حذف محصول انجام نشد.', true);
    });
  }


  function showProductFormMessage(message, isError) {
    var toast = document.getElementById('toast');
    if (!toast) return;
    toast.textContent = message;
    toast.classList.toggle('error', Boolean(isError));
    toast.hidden = !message;
  }

  function productSpecsFromTextarea(value) {
    var lines = String(value || '').split(/\r?\n/).map(function (line) { return line.trim(); }).filter(Boolean);
    if (lines.length > 30) throw new Error('حداکثر ۳۰ مشخصه وارد کنید.');
    return lines.map(function (line) {
      var colon = line.indexOf(':');
      if (colon < 1 || colon === line.length - 1) throw new Error('هر مشخصه را با قالب «نام: مقدار» وارد کنید.');
      var label = line.slice(0, colon).trim();
      var valuePart = line.slice(colon + 1).trim();
      if (!label || !valuePart || label.length > 80 || valuePart.length > 240) {
        throw new Error('نام مشخصه باید حداکثر ۸۰ و مقدار آن حداکثر ۲۴۰ نویسه باشد.');
      }
      return { label: label, value: valuePart };
    });
  }

  function setProductFormBusy(busy) {
    adminProductSavePending = busy;
    var editor = document.getElementById('product-editor');
    if (editor) editor.querySelectorAll('input, select, textarea, button').forEach(function (control) { control.disabled = busy; });
    var addButton = document.getElementById('new-product');
    if (addButton) addButton.disabled = busy;
    var rows = document.getElementById('product-rows');
    if (rows) rows.querySelectorAll('button[data-product-action]').forEach(function (button) { button.disabled = busy; });
  }

  function setProductDateField(id, value) {
    var field = document.getElementById(id);
    if (!field) return;
    if (value == null || value === '') { field.value = ''; return; }
    var date = new Date(value);
    if (isNaN(date.getTime())) { field.value = ''; return; }
    field.value = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }

  function specsToTextarea(specs) {
    return Array.isArray(specs)
      ? specs.map(function (spec) { return String(spec.label || '') + ': ' + String(spec.value || ''); }).join('\n')
      : '';
  }

  function setProductTranslationFields(language, translation) {
    var titleField = document.getElementById('p-title-' + language);
    var descriptionField = document.getElementById('p-description-' + language);
    var specsField = document.getElementById('p-specs-' + language);
    var value = translation && typeof translation === 'object' ? translation : {};
    if (titleField) titleField.value = String(value.title || '');
    if (descriptionField) descriptionField.value = String(value.description || '');
    if (specsField) specsField.value = specsToTextarea(value.specs);
  }

  function readProductTranslationFields(language) {
    var titleField = document.getElementById('p-title-' + language);
    var descriptionField = document.getElementById('p-description-' + language);
    var specsField = document.getElementById('p-specs-' + language);
    return {
      title: titleField ? titleField.value.trim() : '',
      description: descriptionField ? descriptionField.value : '',
      specs: specsField ? productSpecsFromTextarea(specsField.value) : []
    };
  }

  function openProductEditor(product) {
    var editor = document.getElementById('product-editor');
    var form = document.getElementById('product-form');
    var heading = document.getElementById('product-form-heading');
    if (!editor || !form) return;
    form.reset();
    document.getElementById('p-id').value = product ? String(product.id || '') : '';
    document.getElementById('p-title').value = product ? String(product.title || '') : '';
    document.getElementById('p-slug').value = product ? String(product.slug || '') : '';
    document.getElementById('p-description').value = product ? String(product.description || '') : '';
    document.getElementById('p-specs').value = product && Array.isArray(product.specs)
      ? specsToTextarea(product.specs)
      : '';
    setProductTranslationFields('fa', product && product.translations ? product.translations.fa : null);
    setProductTranslationFields('en', product && product.translations ? product.translations.en : null);
    document.getElementById('p-order').value = product ? String(product.displayOrder == null ? 0 : product.displayOrder) : '0';
    document.getElementById('p-artwork').value = product ? String(product.artworkKey || 'art-orbit') : 'art-orbit';
    document.getElementById('p-base').value = product ? String(product.basePriceToman) : '';
    document.getElementById('p-fee').value = product ? String(product.entryFeeToman) : '';
    document.getElementById('p-status').value = product ? String(product.status || 'draft') : 'draft';
    document.getElementById('p-hidden').checked = Boolean(product && product.hidden);
    setProductDateField('p-opens', product && product.opensAt);
    setProductDateField('p-closes', product && product.closesAt);
    if (heading) heading.textContent = product ? 'ویرایش محصول' : 'محصول تازه';
    editor.hidden = false;
    document.getElementById('p-title').focus();
  }

  function closeProductEditor() {
    if (adminProductSavePending) return;
    var editor = document.getElementById('product-editor');
    var form = document.getElementById('product-form');
    if (form) form.reset();
    var idField = document.getElementById('p-id');
    if (idField) idField.value = '';
    var heading = document.getElementById('product-form-heading');
    if (heading) heading.textContent = 'محصول تازه';
    if (editor) editor.hidden = true;
  }

  function initializeAdminProductForm() {
    var form = document.getElementById('product-form');
    var editor = document.getElementById('product-editor');
    var rows = document.getElementById('product-rows');
    if (!form || !editor || !rows || form.dataset.productHandlersBound === 'true') return;
    form.dataset.productHandlersBound = 'true';

    var addButton = document.getElementById('new-product');
    if (addButton) addButton.addEventListener('click', function () { openProductEditor(null); });
    ['close-product', 'cancel-product'].forEach(function (id) {
      var button = document.getElementById(id);
      if (button) button.addEventListener('click', closeProductEditor);
    });
    rows.addEventListener('click', function (event) {
      var button = event.target.closest('button[data-product-action]');
      if (!button || adminProductSavePending || !Array.isArray(adminProductsCache)) return;
      var product = adminProductsCache.find(function (item) { return String(item.id) === button.dataset.productId; });
      if (!product) return;
      if (button.dataset.productAction === 'delete') deleteAdminProduct(product);
      else openProductEditor(product);
    });
    var searchInput = document.getElementById('product-search');
    if (searchInput) {
      searchInput.addEventListener('input', function () {
        if (Array.isArray(adminProductsCache)) renderAdminProducts();
      });
    }

    form.addEventListener('submit', function (event) {
      event.preventDefault();
      if (adminProductSavePending) return;
      if (!form.reportValidity()) {
        showProductFormMessage('لطفاً خطاهای مشخص‌شده در فرم را اصلاح کنید.', true);
        return;
      }

      var specs;
      try {
        specs = productSpecsFromTextarea(document.getElementById('p-specs').value);
      } catch (error) {
        showProductFormMessage(error.message, true);
        document.getElementById('p-specs').focus();
        return;
      }

      var translations;
      try {
        translations = {
          fa: readProductTranslationFields('fa'),
          en: readProductTranslationFields('en')
        };
      } catch (error) {
        showProductFormMessage('مشخصات ترجمه‌شده: ' + error.message, true);
        var invalidField = document.activeElement;
        if (invalidField && typeof invalidField.focus === 'function') invalidField.focus();
        return;
      }

      var basePriceToman = Number(document.getElementById('p-base').value);
      var entryFeeToman = Number(document.getElementById('p-fee').value);
      var displayOrder = Number(document.getElementById('p-order').value || 0);
      if (!Number.isSafeInteger(basePriceToman) || basePriceToman < 0 || !Number.isSafeInteger(entryFeeToman) || entryFeeToman < 0) {
        showProductFormMessage('مبالغ باید عدد صحیح نامنفی به تومان باشند.', true);
        return;
      }
      if (!Number.isSafeInteger(displayOrder) || displayOrder < 0 || displayOrder > 1000000) {
        showProductFormMessage('ترتیب نمایش باید عدد صحیحی بین صفر تا یک میلیون باشد.', true);
        document.getElementById('p-order').focus();
        return;
      }

      function dateValue(id) {
        var value = document.getElementById(id).value;
        if (!value) return null;
        var time = new Date(value).getTime();
        return Number.isSafeInteger(time) && time >= 0 ? time : NaN;
      }
      var opensAt = dateValue('p-opens');
      var closesAt = dateValue('p-closes');
      if ((Number.isNaN(opensAt) || Number.isNaN(closesAt)) || (opensAt != null && closesAt != null && closesAt <= opensAt)) {
        showProductFormMessage('زمان پایان باید پس از زمان آغاز باشد و هر دو زمان معتبر باشند.', true);
        return;
      }

      var id = document.getElementById('p-id').value;
      var payload = {
        title: document.getElementById('p-title').value.trim(),
        slug: document.getElementById('p-slug').value.trim(),
        description: document.getElementById('p-description').value,
        specs: specs,
        translations: translations,
        artworkKey: document.getElementById('p-artwork').value,
        basePriceToman: basePriceToman,
        entryFeeToman: entryFeeToman,
        opensAt: opensAt,
        closesAt: closesAt,
        status: document.getElementById('p-status').value,
        hidden: document.getElementById('p-hidden').checked,
        displayOrder: displayOrder
      };
      var method = id ? 'PUT' : 'POST';
      var path = id ? '/api/admin/products/' + encodeURIComponent(id) : '/api/admin/products';
      setProductFormBusy(true);
      showProductFormMessage('در حال ذخیرهٔ محصول...', false);
      adminSessionReady.then(function () { return api(path, { method: method, body: payload }); }).then(function (data) {
        if (!data || !data.product) throw new Error('پاسخ ذخیرهٔ محصول معتبر نیست.');
        adminProductsLoaded = false;
        adminProductsRequest = null;
        adminProductsCache = null;
        setProductFormBusy(false);
        closeProductEditor();
        return loadAdminProducts().then(function () {
          showProductFormMessage(adminProductsLoaded
            ? (id ? 'محصول با موفقیت به‌روزرسانی شد.' : 'محصول با موفقیت ایجاد شد.')
            : 'محصول ذخیره شد، اما تازه‌سازی فهرست ناموفق بود.', !adminProductsLoaded);
        });
      }).catch(function (error) {
        setProductFormBusy(false);
        var message = error && error.message ? error.message : '';
        if (/slug/i.test(message) && /(already in use|unique)/i.test(message)) message = 'این شناسهٔ پیوند قبلاً استفاده شده است؛ شناسهٔ دیگری انتخاب کنید.';
        showProductFormMessage(message || 'ذخیرهٔ محصول انجام نشد.', true);
      });
    });
  }

  function populateEntryProductFilter(products) {
    var select = document.getElementById('entry-product');
    if (!select || !Array.isArray(products)) return;
    var selected = select.value;
    while (select.options.length > 1) select.remove(select.options.length - 1);
    products.forEach(function (product) {
      if (!product || product.id == null) return;
      var option = document.createElement('option');
      option.value = String(product.id);
      option.textContent = String(product.title || product.slug || product.id);
      select.appendChild(option);
    });
    select.value = selected;
  }

  function loadAdminEntries(productsChecked) {
    var body = document.getElementById('entry-rows');
    var empty = document.getElementById('entries-empty');
    if (!body || !empty) return Promise.resolve();
    if (!Array.isArray(adminProductsCache) && !productsChecked) {
      return loadAdminProducts().then(function () { return loadAdminEntries(true); });
    }
    populateEntryProductFilter(adminProductsCache);

    var query = new URLSearchParams();
    var productFilter = document.getElementById('entry-product');
    var paymentFilter = document.getElementById('entry-payment');
    var statusFilter = document.getElementById('entry-status');
    if (productFilter && productFilter.value) query.set('product', productFilter.value);
    if (paymentFilter && paymentFilter.value) query.set('payment', paymentFilter.value);
    if (statusFilter && statusFilter.value) query.set('status', statusFilter.value);
    var queryString = query.toString();
    var requestKey = queryString;
    if (adminEntriesLoaded && adminEntriesLoadedKey === requestKey) return Promise.resolve();
    if (adminEntriesRequest && adminEntriesRequestKey === requestKey) return adminEntriesRequest;

    var requestSequence = ++adminEntriesRequestSequence;
    adminEntriesRequestKey = requestKey;
    adminEntriesLoaded = false;
    empty.hidden = true;
    body.textContent = '';
    var loadingRow = document.createElement('tr');
    var loadingCell = document.createElement('td');
    loadingCell.colSpan = 8;
    loadingCell.textContent = '\u062f\u0631 \u062d\u0627\u0644 \u062f\u0631\u06cc\u0627\u0641\u062a \u0641\u0647\u0631\u0633\u062a \u0648\u0631\u0648\u062f\u06cc\u200c\u0647\u0627...';
    loadingRow.appendChild(loadingCell);
    body.appendChild(loadingRow);

    var endpoint = '/api/admin/entries' + (queryString ? '?' + queryString : '');
    var request = adminSessionReady.then(function () {
      return api(endpoint);
    }).then(function (data) {
      if (requestSequence !== adminEntriesRequestSequence) return;
      if (!data || !Array.isArray(data.entries)) throw new Error('\u0633\u0627\u062e\u062a\u0627\u0631 \u067e\u0627\u0633\u062e \u0641\u0647\u0631\u0633\u062a \u0648\u0631\u0648\u062f\u06cc\u200c\u0647\u0627 \u0645\u0639\u062a\u0628\u0631 \u0646\u06cc\u0633\u062a.');
      var entries = data.entries;
      body.textContent = '';
      empty.hidden = entries.length !== 0;
      var paymentLabels = { pending: '\u062f\u0631 \u0627\u0646\u062a\u0638\u0627\u0631', paid: '\u062a\u0623\u06cc\u06cc\u062f\u0634\u062f\u0647', failed: '\u0646\u0627\u0645\u0648\u0641\u0642', refunded: '\u0628\u0627\u0632\u067e\u0631\u062f\u0627\u062e\u062a\u200c\u0634\u062f\u0647' };

      entries.forEach(function (entry) {
        var row = document.createElement('tr');
        [entry.full_name, entry.contact_method, entry.product_title].forEach(function (value) {
          var cell = document.createElement('td');
          cell.textContent = value == null || value === '' ? '\u2014' : String(value);
          row.appendChild(cell);
        });

        var paymentCell = document.createElement('td');
        var payment = document.createElement('span');
        payment.className = 'payment-pill ' + (Object.prototype.hasOwnProperty.call(paymentLabels, entry.payment_status) ? entry.payment_status : '');
        payment.textContent = paymentLabels[entry.payment_status] || String(entry.payment_status || '\u0646\u0627\u0645\u0634\u062e\u0635');
        paymentCell.appendChild(payment);
        row.appendChild(paymentCell);

        var statusCell = document.createElement('td');
        var entryStatus = document.createElement('span');
        entryStatus.className = 'status-pill ' + (entry.entry_status === 'cancelled' ? 'hidden-status' : 'open');
        entryStatus.textContent = entry.entry_status === 'cancelled' ? '\u0644\u063a\u0648\u0634\u062f\u0647' : '\u0641\u0639\u0627\u0644';
        statusCell.appendChild(entryStatus);
        row.appendChild(statusCell);

        var timeCell = document.createElement('td');
        var timestamp = Number(entry.created_at);
        var createdAt = new Date(timestamp);
        timeCell.textContent = Number.isFinite(timestamp) && !isNaN(createdAt.getTime()) ? createdAt.toLocaleString('fa-IR') : '\u2014';
        row.appendChild(timeCell);

        var referenceCell = document.createElement('td');
        referenceCell.dir = 'ltr';
        referenceCell.textContent = entry.payment_reference == null || entry.payment_reference === '' ? '\u2014' : String(entry.payment_reference);
        row.appendChild(referenceCell);

        var actionCell = document.createElement('td');
        var actions = document.createElement('div');
        actions.className = 'row-actions';
        var toggleButton = document.createElement('button');
        toggleButton.type = 'button';
        toggleButton.className = 'small-action';
        toggleButton.dataset.entryAction = 'toggle';
        toggleButton.dataset.entryId = String(entry.id || '');
        toggleButton.dataset.nextStatus = entry.entry_status === 'cancelled' ? 'active' : 'cancelled';
        toggleButton.textContent = entry.entry_status === 'cancelled' ? '\u0641\u0639\u0627\u0644\u200c\u0633\u0627\u0632\u06cc' : '\u0644\u063a\u0648 \u0648\u0631\u0648\u062f';
        var deleteButton = document.createElement('button');
        deleteButton.type = 'button';
        deleteButton.className = 'small-action danger';
        deleteButton.dataset.entryAction = 'delete';
        deleteButton.dataset.entryId = String(entry.id || '');
        deleteButton.textContent = '\u062d\u0630\u0641';
        actions.appendChild(toggleButton);
        actions.appendChild(deleteButton);
        actionCell.appendChild(actions);
        row.appendChild(actionCell);
        body.appendChild(row);
      });
      adminEntriesLoaded = true;
      adminEntriesLoadedKey = requestKey;
    }).catch(function (error) {
      if (requestSequence !== adminEntriesRequestSequence) return;
      body.textContent = '';
      var errorRow = document.createElement('tr');
      var errorCell = document.createElement('td');
      errorCell.colSpan = 8;
      errorCell.textContent = '\u062e\u0637\u0627 \u062f\u0631 \u062f\u0631\u06cc\u0627\u0641\u062a \u0641\u0647\u0631\u0633\u062a \u0648\u0631\u0648\u062f\u06cc\u200c\u0647\u0627: ' + (error.message || '\u062f\u0631\u062e\u0648\u0627\u0633\u062a \u0627\u0646\u062c\u0627\u0645 \u0646\u0634\u062f.');
      errorRow.appendChild(errorCell);
      body.appendChild(errorRow);
      adminEntriesLoaded = false;
    }).then(function () {
      if (requestSequence === adminEntriesRequestSequence) {
        adminEntriesRequest = null;
        adminEntriesRequestKey = '';
      }
    });
    adminEntriesRequest = request;
    return request;
  }

  function setEntryActionsDisabled(disabled) {
    var rows = document.getElementById('entry-rows');
    if (!rows) return;
    rows.querySelectorAll('button[data-entry-action]').forEach(function (button) { button.disabled = disabled; });
  }

  function refreshAdminEntriesAfterChange(message) {
    adminEntriesLoaded = false;
    adminEntriesLoadedKey = '';
    adminEntriesRequest = null;
    return loadAdminEntries().then(function () {
      showAdminToast(adminEntriesLoaded ? message : message + ' تازه‌سازی فهرست ناموفق بود.', !adminEntriesLoaded);
    });
  }

  function changeAdminEntryStatus(entryId, nextStatus) {
    if (adminEntryActionPending || !/^[A-Za-z0-9_-]{1,80}$/.test(String(entryId || '')) || ['active', 'cancelled'].indexOf(nextStatus) === -1) return;
    if (typeof window.confirm === 'function' && !window.confirm(nextStatus === 'cancelled' ? 'این ورودی لغو شود؟ اطلاعات حذف نمی‌شود و امکان فعال‌سازی دوباره وجود دارد.' : 'این ورودی دوباره فعال شود؟')) return;
    adminEntryActionPending = true;
    setEntryActionsDisabled(true);
    adminSessionReady.then(function () {
      return api('/api/admin/entries/' + encodeURIComponent(entryId), { method: 'PATCH', body: { status: nextStatus } });
    }).then(function () {
      adminEntryActionPending = false;
      return refreshAdminEntriesAfterChange(nextStatus === 'cancelled' ? 'وضعیت ورودی به لغوشده تغییر کرد.' : 'وضعیت ورودی به فعال تغییر کرد.');
    }).catch(function (error) {
      adminEntryActionPending = false;
      setEntryActionsDisabled(false);
      showAdminToast(error && error.message ? error.message : 'تغییر وضعیت ورودی انجام نشد.', true);
    });
  }

  function deleteAdminEntry(entryId) {
    if (adminEntryActionPending || !/^[A-Za-z0-9_-]{1,80}$/.test(String(entryId || ''))) return;
    if (typeof window.confirm === 'function' && !window.confirm('این ورودی برای همیشه حذف شود؟ حذف فقط برای ورودی بدون رکورد پرداخت ممکن است و قابل بازگشت نیست.')) return;
    adminEntryActionPending = true;
    setEntryActionsDisabled(true);
    adminSessionReady.then(function () {
      return api('/api/admin/entries/' + encodeURIComponent(entryId), { method: 'DELETE' });
    }).then(function () {
      adminEntryActionPending = false;
      return refreshAdminEntriesAfterChange('ورودی حذف شد.');
    }).catch(function (error) {
      adminEntryActionPending = false;
      setEntryActionsDisabled(false);
      showAdminToast(error && error.message ? error.message : 'حذف ورودی انجام نشد.', true);
    });
  }

  function downloadAdminEntriesCsv() {
    var button = document.getElementById('export-csv');
    if (!button || button.disabled) return Promise.resolve();
    var productFilter = document.getElementById('entry-product');
    var paymentFilter = document.getElementById('entry-payment');
    var statusFilter = document.getElementById('entry-status');
    var query = new URLSearchParams();
    if (productFilter && productFilter.value) query.set('product', productFilter.value);
    if (paymentFilter && paymentFilter.value) query.set('payment', paymentFilter.value);
    if (statusFilter && statusFilter.value) query.set('status', statusFilter.value);
    var queryString = query.toString();
    var endpoint = '/api/admin/entries.csv' + (queryString ? '?' + queryString : '');
    var toast = document.getElementById('toast');
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');

    return adminSessionReady.then(function () {
      return fetch(endpoint, { method: 'GET', credentials: 'same-origin', headers: { Accept: 'text/csv' } });
    }).then(function (response) {
      if (response.status === 401) {
        window.location.replace('/login/');
        throw new Error('\u0646\u0634\u0633\u062a \u067e\u0627\u06cc\u0627\u0646 \u06cc\u0627\u0641\u062a\u0647 \u0627\u0633\u062a.');
      }
      if (!response.ok) throw new Error('\u062f\u0631\u06cc\u0627\u0641\u062a \u062e\u0631\u0648\u062c\u06cc CSV \u0646\u0627\u0645\u0648\u0641\u0642 \u0628\u0648\u062f.');
      return response.blob();
    }).then(function (blob) {
      var downloadUrl = URL.createObjectURL(blob);
      var link = document.createElement('a');
      link.href = downloadUrl;
      link.download = 'zarbang-entries.csv';
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(function () { URL.revokeObjectURL(downloadUrl); }, 0);
      if (toast) {
        toast.textContent = '\u062e\u0631\u0648\u062c\u06cc CSV \u062f\u0631\u06cc\u0627\u0641\u062a \u0634\u062f.';
        toast.classList.remove('error');
        toast.hidden = false;
      }
    }).catch(function (error) {
      if (toast) {
        toast.textContent = error.message || '\u062e\u0631\u0648\u062c\u06cc CSV \u062f\u0631\u06cc\u0627\u0641\u062a \u0646\u0634\u062f.';
        toast.classList.add('error');
        toast.hidden = false;
      }
    }).then(function () {
      button.disabled = false;
      button.removeAttribute('aria-busy');
    });
  }

  (() => {
    const zarbangAdminPaymentModule = (() => {
    const ordersState = {
      page: 1,
      limit: 20,
      totalPages: 1,
    };
    let simulatorOrdersLoaded = false;
    let simulatorOrdersRequest = null;

    async function callAdminEndpoint(url, options = {}) {
      const method = String(options.method || "GET").toUpperCase();
      await adminSessionReady;
      var body = options.body;
      if (typeof body === "string" && body) body = JSON.parse(body);
      return api(url, { method: method, body: body });
    }

    function formatToman(amountToman) {
      const numeric = Number(amountToman);
      if (!Number.isFinite(numeric)) return "—";
      return `${numeric.toLocaleString("fa-IR")} تومان`;
    }

    function formatTimestamp(ts) {
      if (!ts) return "—";
      const numeric = Number(ts);
      if (!Number.isFinite(numeric) || numeric <= 0) return "—";
      const ms = numeric < 1e12 ? numeric * 1000 : numeric;
      const date = new Date(ms);
      if (Number.isNaN(date.getTime())) return "—";
      return date.toLocaleString("fa-IR");
    }

    function createStatusBadgeElement(status) {
      const statusMap = {
        paid: { text: "پرداخت‌شده", cls: "badge-success" },
        pending: { text: "در انتظار پرداخت", cls: "badge-warning" },
        failed: { text: "ناموفق", cls: "badge-danger" },
        refunded: { text: "مستردشده", cls: "badge-muted" },
      };
      const entry = statusMap[status] || { text: status || "نامشخص", cls: "badge-neutral" };
      const span = document.createElement("span");
      span.className = `badge ${entry.cls}`;
      span.textContent = entry.text;
      return span;
    }

    async function loadOrders() {
      const tbody = document.getElementById("ordersTableBody");
      const pageInfo = document.getElementById("ordersPageInfo");
      const prevBtn = document.getElementById("ordersPrevPage");
      const nextBtn = document.getElementById("ordersNextPage");
      if (!tbody) return;

      const status = document.getElementById("ordersStatusFilter")?.value || "";
      const gateway = document.getElementById("ordersGatewayFilter")?.value || "";
      const q = document.getElementById("ordersSearchInput")?.value.trim() || "";

      const params = new URLSearchParams({
        page: String(ordersState.page),
        limit: String(ordersState.limit),
      });
      if (status) params.set("status", status);
      if (gateway) params.set("gateway", gateway);
      if (q) params.set("q", q);

      tbody.replaceChildren();
      const loadingRow = document.createElement("tr");
      const loadingCell = document.createElement("td");
      loadingCell.colSpan = 8;
      loadingCell.textContent = "در حال دریافت فهرست سفارش‌ها...";
      loadingRow.appendChild(loadingCell);
      tbody.appendChild(loadingRow);

      try {
        const data = await callAdminEndpoint(`/api/admin/orders?${params.toString()}`);
        const items = Array.isArray(data.items) ? data.items : [];
        const pagination = data.pagination || {};
        ordersState.page = Number(pagination.page) || 1;
        ordersState.totalPages = Math.max(1, Number(pagination.total_pages) || 1);

        if (pageInfo) {
          pageInfo.textContent = `صفحه ${ordersState.page.toLocaleString("fa-IR")} از ${ordersState.totalPages.toLocaleString("fa-IR")}`;
        }
        if (prevBtn) prevBtn.disabled = ordersState.page <= 1;
        if (nextBtn) nextBtn.disabled = ordersState.page >= ordersState.totalPages;

        tbody.replaceChildren();
        if (items.length === 0) {
          const emptyRow = document.createElement("tr");
          const emptyCell = document.createElement("td");
          emptyCell.colSpan = 8;
          emptyCell.textContent = "سفارشی با این فیلترها یافت نشد.";
          emptyRow.appendChild(emptyCell);
          tbody.appendChild(emptyRow);
          return;
        }

        for (const item of items) {
          const tr = document.createElement("tr");
          const orderId = typeof item.id === "string" ? item.id : String(item.id ?? "");

          const idTd = document.createElement("td");
          idTd.textContent = `#${orderId || "—"}`;

          const productTd = document.createElement("td");
          productTd.textContent = String(item.product_title || item.product_id || "—");

          const participantTd = document.createElement("td");
          participantTd.textContent = String(item.participant_name || "—");

          const amountTd = document.createElement("td");
          amountTd.textContent = formatToman(item.amount_toman);

          const gatewayTd = document.createElement("td");
          const gatewayLabels = { zibal: "زیبال", simulator: "شبیه‌ساز" };
          gatewayTd.textContent = gatewayLabels[item.gateway_key] || String(item.gateway_key || "—");
          if (item.simulated) {
            const simulatedTag = document.createElement("span");
            simulatedTag.className = "badge badge-muted";
            simulatedTag.textContent = "آزمایشی";
            gatewayTd.appendChild(document.createTextNode(" "));
            gatewayTd.appendChild(simulatedTag);
          }

          const refTd = document.createElement("td");
          const refCode = document.createElement("code");
          refCode.textContent = item.provider_reference ? String(item.provider_reference) : "—";
          refTd.appendChild(refCode);

          const statusTd = document.createElement("td");
          statusTd.appendChild(createStatusBadgeElement(item.payment_status || item.attempt_status));

          const actionTd = document.createElement("td");
          const detailBtn = document.createElement("button");
          detailBtn.type = "button";
          detailBtn.className = "btn btn-sm open-order-btn";
          detailBtn.dataset.orderId = orderId;
          detailBtn.textContent = "جزئیات";
          actionTd.appendChild(detailBtn);

          tr.append(idTd, productTd, participantTd, amountTd, gatewayTd, refTd, statusTd, actionTd);
          tbody.appendChild(tr);
        }
      } catch (err) {
        tbody.replaceChildren();
        const errRow = document.createElement("tr");
        const errCell = document.createElement("td");
        errCell.colSpan = 8;
        errCell.textContent = `خطا در دریافت سفارش‌ها: ${err.message}`;
        errRow.appendChild(errCell);
        tbody.appendChild(errRow);
      }
    }

    async function loadSimulatorOrders(forceRefresh = false) {
      const tbody = document.getElementById("test-payment-rows");
      const emptyState = document.getElementById("test-payments-empty");
      if (!tbody) return;
      if (simulatorOrdersRequest) return simulatorOrdersRequest;
      if (simulatorOrdersLoaded && !forceRefresh) return;

      tbody.replaceChildren();
      if (emptyState) emptyState.hidden = true;
      const loadingRow = document.createElement("tr");
      const loadingCell = document.createElement("td");
      loadingCell.colSpan = 6;
      loadingCell.textContent = "در حال دریافت سفارش‌های آزمایشی...";
      loadingRow.appendChild(loadingCell);
      tbody.appendChild(loadingRow);

      simulatorOrdersRequest = (async () => {
        try {
          await adminSessionReady;
          const data = await callAdminEndpoint("/api/admin/test-payments");
          const items = Array.isArray(data.orders) ? data.orders : [];
          tbody.replaceChildren();
          if (items.length === 0) {
            if (emptyState) emptyState.hidden = false;
            simulatorOrdersLoaded = true;
            return;
          }

          if (emptyState) emptyState.hidden = true;
          for (const item of items) {
            const row = document.createElement("tr");
            const values = [
              item.id,
              item.product_title || item.product_slug,
              formatToman(item.amount_toman),
              item.gateway_key,
              null,
              formatTimestamp(item.created_at),
            ];
            values.forEach((value, index) => {
              const cell = document.createElement("td");
              if (index === 4) {
                cell.appendChild(createStatusBadgeElement(item.status));
              } else {
                cell.textContent = value == null || value === "" ? "—" : String(value);
              }
              row.appendChild(cell);
            });
            tbody.appendChild(row);
          }
          simulatorOrdersLoaded = true;
        } catch (err) {
          tbody.replaceChildren();
          const errorRow = document.createElement("tr");
          const errorCell = document.createElement("td");
          errorCell.colSpan = 6;
          errorCell.textContent = `خطا در دریافت سفارش‌های آزمایشی: ${err.message}`;
          errorRow.appendChild(errorCell);
          tbody.appendChild(errorRow);
        } finally {
          simulatorOrdersRequest = null;
        }
      })();
      return simulatorOrdersRequest;
    }

    function appendSummaryLine(container, labelText, valueText, badgeStatus = null) {
      const row = document.createElement("div");
      const strong = document.createElement("strong");
      strong.textContent = `${labelText}: `;
      row.appendChild(strong);
      if (badgeStatus) {
        row.appendChild(createStatusBadgeElement(badgeStatus));
      } else {
        row.appendChild(document.createTextNode(valueText));
      }
      container.appendChild(row);
    }

    async function openOrderDetail(orderId) {
      const drawer = document.getElementById("orderDetailDrawer");
      const titleEl = document.getElementById("drawerOrderId");
      const summaryEl = document.getElementById("orderSummaryBox");
      const attemptsEl = document.getElementById("orderAttemptsList");
      if (!drawer || !summaryEl || !attemptsEl) return;

      if (typeof orderId !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(orderId)) return;

      drawer.hidden = false;
      if (titleEl) titleEl.textContent = `#${orderId}`;

      summaryEl.replaceChildren();
      const loadingP = document.createElement("p");
      loadingP.textContent = "در حال بارگذاری جزئیات سفارش...";
      summaryEl.appendChild(loadingP);
      attemptsEl.replaceChildren();

      try {
        const data = await callAdminEndpoint(`/api/admin/orders/${encodeURIComponent(orderId)}`);
        const order = data.order || {};
        const attempts = Array.isArray(data.attempts) ? data.attempts : [];

        summaryEl.replaceChildren();
        appendSummaryLine(summaryEl, "محصول", String(order.product_title || order.product_id || "—"));
        appendSummaryLine(summaryEl, "شرکت‌کننده", String(order.participant_name || "—"));
        appendSummaryLine(summaryEl, "تماس", String(order.phone_masked || order.phone || "—"));
        appendSummaryLine(summaryEl, "مبلغ", formatToman(order.amount_toman));
        appendSummaryLine(summaryEl, "وضعیت فعلی", "", order.payment_status);
        if (order.simulated) {
          appendSummaryLine(summaryEl, "نوع سفارش", "آزمایشی — شبیه‌ساز محلی، بدون تراکنش واقعی");
          appendSummaryLine(summaryEl, "درگاه", "شبیه‌ساز");
        } else {
          const entryStatusLabels = { active: "فعال", cancelled: "لغوشده" };
          appendSummaryLine(summaryEl, "وضعیت ورود", entryStatusLabels[order.entry_status] || String(order.entry_status || "—"));
          appendSummaryLine(summaryEl, "درگاه آخرین تلاش", String(order.gateway_key || "—"));
        }
        appendSummaryLine(summaryEl, "تاریخ ثبت", formatTimestamp(order.created_at));
        if (order.simulated) appendSummaryLine(summaryEl, "زمان تأیید شبیه‌ساز", formatTimestamp(order.verified_at));

        attemptsEl.replaceChildren();
        if (attempts.length === 0) {
          const emptyP = document.createElement("p");
          emptyP.textContent = "هیچ تلاش پرداختی برای این سفارش ثبت نشده است.";
          attemptsEl.appendChild(emptyP);
        } else {
          for (const att of attempts) {
            const card = document.createElement("div");
            card.className = "attempt-card";

            const headDiv = document.createElement("div");
            const headStrong = document.createElement("strong");
            headStrong.textContent = `تلاش #${Number(att.attempt_no) || 1}`;
            headDiv.append(
              headStrong,
              document.createTextNode(` — درگاه: ${String(att.gateway_key || "—")} — وضعیت: `),
              createStatusBadgeElement(att.status)
            );

            const metaDiv = document.createElement("div");
            metaDiv.textContent = `شناسه پیگیری: ${String(att.provider_reference || "—")} | کد نتیجه: ${att.provider_result_code ?? "—"} | وضعیت درگاه: ${att.provider_status ?? "—"}`;

            const verifyDiv = document.createElement("div");
            verifyDiv.textContent = `تعداد استعلام verify: ${Number(att.verification_attempts) || 0} | کد خطا: ${String(att.failure_code || "ندارد")}`;

            const timeDiv = document.createElement("div");
            timeDiv.textContent = `زمان ثبت: ${formatTimestamp(att.created_at)} | زمان تأیید: ${formatTimestamp(att.verified_at)}` +
              (att.callback_received_at ? ` | زمان callback: ${formatTimestamp(att.callback_received_at)}` : "");

            card.append(headDiv, metaDiv, verifyDiv, timeDiv);
            attemptsEl.appendChild(card);
          }
        }
      } catch (err) {
        summaryEl.replaceChildren();
        const errP = document.createElement("p");
        errP.className = "error-text";
        errP.textContent = err.message;
        summaryEl.appendChild(errP);
      }
    }

    function updateLiveLockUI(gatewayInfo = {}) {
      const modeBadge = document.getElementById("gatewayModeBadge");
      const envBanner = document.getElementById("liveEnvStatusBanner");
      const mode = gatewayInfo.mode || "disabled";
      const docsVerified = Boolean(gatewayInfo.docs_verified);
      const hasCredentials = Boolean(gatewayInfo.has_credentials);

      if (modeBadge) {
        modeBadge.textContent = mode === "sandbox" ? "آزمایشی" : mode === "live" ? "واقعی (ثبت‌شده)" : "غیرفعال";
      }

      const setPrereq = (key, ok, label) => {
        const li = document.querySelector(`#livePrerequisitesList [data-prereq="${key}"] .status-label`);
        if (li) {
          li.textContent = label;
          li.dataset.state = ok ? "ok" : "blocked";
        }
      };

      setPrereq("docsVerified", docsVerified, docsVerified ? "تأییدشده" : "تأییدنشده");
      setPrereq(
        "credentialsConfigured",
        hasCredentials,
        hasCredentials ? "ثبت‌شده (مخفی)" : "ثبت‌نشده"
      );

      if (envBanner) envBanner.textContent = "این بخش فقط وضعیت تنظیمات را نشان می‌دهد؛ پرداخت زنده و استعلام مجدد در دسترس نیست.";
    }

    async function refreshGatewayLockStatus() {
      const selectEl = document.getElementById("liveGatewaySelect");
      const gatewayKey = selectEl?.value || "zibal";
      try {
        const data = await callAdminEndpoint("/api/admin/gateways");
        const list = Array.isArray(data.gateways)
          ? data.gateways
          : Array.isArray(data.items)
            ? data.items
            : [];
        const current = list.find((g) => (g.gatewayKey || g.gateway_key || g.key) === gatewayKey) || {};
        updateLiveLockUI({
          mode: current.mode || "disabled",
          docs_verified: Boolean(current.verified ?? current.docs_verified),
          has_credentials: Boolean(current.credentialSet ?? current.has_credentials ?? current.configured),
        });
      } catch (err) {
        const feedback = document.getElementById("liveGateFeedback");
        if (feedback) feedback.textContent = err.message;
      }
    }

    function bindEvents() {
      const simulatorOrdersPanel = document.querySelector(".test-orders");
      const ordersPanel = document.getElementById("panel-orders");
      if (simulatorOrdersPanel && ordersPanel && !ordersPanel.contains(simulatorOrdersPanel)) {
        ordersPanel.appendChild(simulatorOrdersPanel);
      }

      document.getElementById("ordersRefreshBtn")?.addEventListener("click", () => {
        ordersState.page = 1;
        loadOrders();
        loadSimulatorOrders(true);
      });
      document.getElementById("ordersStatusFilter")?.addEventListener("change", () => {
        ordersState.page = 1;
        loadOrders();
      });
      document.getElementById("ordersGatewayFilter")?.addEventListener("change", () => {
        ordersState.page = 1;
        loadOrders();
      });
      document.getElementById("ordersPrevPage")?.addEventListener("click", () => {
        if (ordersState.page > 1) {
          ordersState.page -= 1;
          loadOrders();
        }
      });
      document.getElementById("ordersNextPage")?.addEventListener("click", () => {
        if (ordersState.page < ordersState.totalPages) {
          ordersState.page += 1;
          loadOrders();
        }
      });
      document.getElementById("ordersTableBody")?.addEventListener("click", (e) => {
        const btn = e.target.closest(".open-order-btn");
        if (btn) openOrderDetail(btn.dataset.orderId);
      });
      document.getElementById("closeOrderDrawerBtn")?.addEventListener("click", () => {
        const drawer = document.getElementById("orderDetailDrawer");
        if (drawer) drawer.hidden = true;
      });
      document.getElementById("liveGatewaySelect")?.addEventListener("change", refreshGatewayLockStatus);

      document.querySelectorAll('[data-tab="orders"]').forEach((tabEl) => {
        tabEl.addEventListener("click", () => {
          ordersState.page = 1;
          loadOrders();
          loadSimulatorOrders();
        });
      });

      if (document.getElementById("ordersTableBody")) {
        loadOrders();
      }
      if (document.getElementById("liveGatewayLockCard")) {
        refreshGatewayLockStatus();
      }
    }

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", bindEvents);
    } else {
      bindEvents();
    }

    return { loadOrders, openOrderDetail, refreshGatewayLockStatus };
  })();

  window.zarbangAdminPaymentModule = zarbangAdminPaymentModule;
})();
})();

