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
  // Which artwork the four money fields of the lot form currently describe. A save is only accepted while this
  // matches the selected lot, because what those fields hold is exactly what gets written.
  var adminAuctionConfigKey = '';
  // Which (lot, participant) pair the settlement table on screen is supposed to hold. Stamping it lets a read that
  // finishes after the Owner moved on discard its own answer instead of painting it under the new selection.
  var adminAuctionSettlementKey = '';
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
  // An attempt is the record that money was asked for, not that it arrived; only the ledger holds what arrived.
  var AUCTION_ATTEMPT_LABELS = { pending: 'در جریان', succeeded: 'با دریافت بسته شد', failed: 'ناموفق', abandoned: 'واگذارشده' };
  var AUCTION_ATTEMPT_CLASSES = { pending: 'decision', succeeded: 'open', failed: 'failed', abandoned: 'settled' };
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

  // A chain that rejects before its release never clears its pending flag, and a stuck flag suppresses exactly the
  // reads and writes that would correct the screen: the Owner has to reload the panel. Every auction chain ends with
  // this handler on both sides (.then(done, done)) so the release runs whatever happened, and a malformed answer —
  // the throw inside a success handler — is still reported instead of vanishing as a rejected promise.
  function settleAuction(release, fallbackMessage) {
    return function (result) {
      if (result instanceof Error) setAuctionStatus(result.message || fallbackMessage, true);
      release();
      return undefined;
    };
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

  var AUCTION_LOT_CONFIG_FIELDS = ['auction-minimum-bid', 'auction-increment', 'auction-reserve', 'auction-anti-snipe'];

  // The lot form and the artwork it will be saved onto are one fact. Emptying the fields is what makes a later save
  // refuse rather than carry another lot's floor, step, reserve or anti-snipe window across.
  function clearAdminAuctionLotConfig() {
    adminAuctionConfigKey = '';
    AUCTION_LOT_CONFIG_FIELDS.forEach(function (id) {
      var field = auctionEl(id);
      if (field) field.value = '';
    });
  }

  function paintAdminAuctionLotConfig(productId, snapshot) {
    var row = snapshot && typeof snapshot === 'object' ? snapshot : null;
    if (!row) {
      clearAdminAuctionLotConfig();
      return;
    }
    var stored = {
      'auction-minimum-bid': row.minimumBidToman,
      'auction-increment': row.bidIncrementToman,
      'auction-reserve': row.reservePriceToman,
      'auction-anti-snipe': row.antiSnipeSeconds
    };
    AUCTION_LOT_CONFIG_FIELDS.forEach(function (id) {
      var field = auctionEl(id);
      if (!field) return;
      var value = stored[id];
      field.value = value == null || value === '' ? '' : String(value);
    });
    var tariff = auctionEl('auction-lot-tariff');
    // A retired or absent ruleset is not in the option list, and a real select then holds nothing: the save refuses
    // an empty tariff, so an unattached lot cannot be silently re-attached to a version the Owner has retired.
    if (tariff) tariff.value = String(row.tariffId || '');
    adminAuctionConfigKey = productId;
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
      // The list carries a masked address: enough to tell two people apart, not enough to copy out of the panel.
      // The whole value is fetched per participant, on a deliberate click, and lands in this cell and nowhere else —
      // no storage, no re-render keeps it.
      var contactCell = auctionAppend(tr, 'td', 'auction-num', String(row.emailMasked || '—'));
      var reveal = auctionActionButton('small-action', 'نمایش نشانی', 'reveal', null, row.customerId);
      reveal.setAttribute('aria-label', 'نمایش نشانی رایانامهٔ مشتری ' + String(row.customerId));
      contactCell.appendChild(reveal);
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

  // The address is fetched for one participant at a time and written into the cell it belongs to. Nothing caches it:
  // a refresh repaints from the masked list, so a revealed value cannot outlive the row it was revealed in, and the
  // server records the request without being able to record the address itself.
  function revealAdminAuctionParticipantEmail(button) {
    var customerId = auctionSafeId(button.dataset.auctionCustomer || '');
    var productId = auctionSelectedLot();
    if (!customerId || !productId) { setAuctionStatus('مشتری یا اثر انتخابی برای نمایش نشانی معتبر نیست.', true); return; }
    if (typeof window.confirm === 'function' && !window.confirm(
      'نشانی رایانامهٔ این مشتری نمایش داده شود؟ این درخواست در سوابق پنل ثبت می‌شود.'
    )) return;
    button.disabled = true;
    adminSessionReady.then(function () {
      return api('/api/admin/auction/lots/' + encodeURIComponent(productId) + '/participants/'
        + encodeURIComponent(customerId) + '/reveal-email', { method: 'POST', body: { confirm: true } });
    }).then(function (data) {
      var contact = data && data.contact ? data.contact : null;
      if (!contact || !contact.email) throw new Error('پاسخ نمایش نشانی معتبر نیست.');
      var cell = button.parentNode;
      if (cell) {
        clearAuctionNode(cell);
        auctionAppend(cell, 'span', null, String(contact.email));
      }
      setAuctionStatus('نشانی مشتری ' + customerId + ' نمایش داده شد و این درخواست در سوابق ثبت شد.', false);
    }, function (error) {
      button.disabled = false;
      setAuctionStatus(error.message || 'نمایش نشانی انجام نشد.', true);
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

  // A resolved attempt keeps the reason the Owner wrote and shows no control; a pending one carries its own reason
  // field and its two closing actions in the same row, so a reason can never be attached to the wrong attempt.
  function renderAuctionAttempts(rows) {
    var body = auctionEl('auction-attempt-rows');
    var wrap = auctionEl('auction-attempts-wrap');
    if (!body || !wrap) return;
    clearAuctionNode(body);
    var list = Array.isArray(rows) ? rows : [];
    wrap.hidden = list.length === 0;
    list.forEach(function (row) {
      if (!row || typeof row !== 'object') return;
      var tr = document.createElement('tr');
      auctionAppend(tr, 'td', 'auction-num', auctionUtc(row.startedAt));
      auctionAppend(tr, 'td', null, String(row.customerId == null ? '—' : row.customerId));
      auctionAppend(tr, 'td', null, AUCTION_LEDGER_KINDS[row.kind] || String(row.kind || 'نامشخص'));
      var stateCell = auctionAppend(tr, 'td', null, null);
      auctionPill(stateCell, AUCTION_ATTEMPT_LABELS, String(row.state || ''), AUCTION_ATTEMPT_CLASSES);
      if (row.failureReason) auctionAppend(stateCell, 'small', 'auction-muted', ' ' + String(row.failureReason));
      var amount = auctionAppend(tr, 'td', 'auction-num', null);
      amount.textContent = auctionToman(row.amountToman);
      var labels = [row.provider ? String(row.provider) : '', row.providerReference ? String(row.providerReference) : '']
        .filter(Boolean).join(' — ');
      auctionAppend(tr, 'td', 'auction-num', labels || '—');
      var actionCell = auctionAppend(tr, 'td', null, null);
      if (row.state === 'pending') {
        var actions = auctionAppend(actionCell, 'div', 'row-actions');
        var reason = document.createElement('input');
        reason.type = 'text';
        reason.maxLength = 200;
        reason.placeholder = 'دلیل ناموفق شدن';
        reason.setAttribute('aria-label', 'دلیل ناموفق بودن این تلاش دریافت');
        actions.appendChild(reason);
        var fail = auctionActionButton('small-action danger', 'ناموفق', 'attempt-fail', null, null);
        fail.dataset.auctionAttempt = String(row.attemptId || '');
        var abandon = auctionActionButton('small-action', 'واگذشت', 'attempt-abandon', null, null);
        abandon.dataset.auctionAttempt = String(row.attemptId || '');
        actions.appendChild(fail);
        actions.appendChild(abandon);
      } else {
        auctionAppend(actionCell, 'span', 'auction-muted', row.resolvedAt ? auctionUtc(row.resolvedAt) : 'بسته شده');
      }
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
      return { value: String(row.customerId), label: String(row.displayName || row.emailMasked || row.customerId) + ' — ' + String(row.customerId) };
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
    var describeFailure = function (message) {
      adminAuctionTariffsCache = null;
      // Releasing the memo on both exits matters because a throw inside the success handler below skipped the
      // rejection path entirely, and every later read of the rules replayed the same failure.
      adminAuctionTariffsRequest = null;
      setAuctionStatus(message, true);
      return null;
    };
    adminAuctionTariffsRequest = adminSessionReady.then(function () {
      return api('/api/admin/auction/tariffs');
    }).then(function (data) {
      if (!data || !Array.isArray(data.tariffs)) return describeFailure('ساختار پاسخ قواعد مزایده معتبر نیست.');
      adminAuctionTariffsCache = data.tariffs;
      renderAdminAuctionTariffs(data.tariffs);
      refreshAuctionLotSelectors();
      adminAuctionTariffsRequest = null;
      return adminAuctionTariffsCache;
    }, function (error) {
      describeFailure(error.message || 'دریافت قواعد هزینه انجام نشد.');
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
      renderAuctionAttempts([]);
      refreshAuctionLotSelectors();
      clearAdminAuctionLotConfig();
      setAuctionStatus('برای دیدن شرکت‌کنندگان و پیشنهادها، یک اثر را انتخاب کنید.', false);
      return Promise.resolve();
    }
    if (adminAuctionLotCache && adminAuctionLotKey === productId && !force) {
      renderAuctionFacts(adminAuctionLotCache.snapshot);
      renderAuctionParticipants(adminAuctionLotCache.participants);
      renderAuctionBids(adminAuctionLotCache.bids);
      renderAuctionLedger(adminAuctionLotCache.ledger);
      renderAuctionAttempts(adminAuctionLotCache.attempts);
      refreshAuctionLotSelectors();
      paintAdminAuctionLotConfig(productId, adminAuctionLotCache.snapshot);
      return Promise.resolve(adminAuctionLotCache);
    }
    if (adminAuctionLotRequest && adminAuctionLotKey === productId) return adminAuctionLotRequest;
    adminAuctionLotKey = productId;
    adminAuctionLotCache = null;
    clearAdminAuctionLotConfig();
    auctionAppend(facts, 'p', 'auction-muted', 'در حال دریافت وضعیت اثر…');
    var endpoint = '/api/admin/auction/lots/' + encodeURIComponent(productId);
    var describeFailure = function (message) {
      if (adminAuctionLotKey !== productId) return null;
      adminAuctionLotCache = null;
      // Releasing the memo is the point: an artwork whose read failed must be readable again, otherwise the failed
      // answer stayed cached as this lot's result and every later read, including a refresh, replayed it.
      adminAuctionLotRequest = null;
      renderAuctionFacts(null);
      renderAuctionParticipants([]);
      renderAuctionBids([]);
      renderAuctionLedger([]);
      renderAuctionAttempts([]);
      refreshAuctionLotSelectors();
      clearAdminAuctionLotConfig();
      // A missing migration answers 500 with the database's own words; that message is the point of the notice.
      setAuctionStatus(message + ' اگر جدول‌های مزایده ساخته نشده‌اند، مهاجرت 0013_auction_cycle.sql روی این پایگاه داده اعمال نشده است.', true);
      return null;
    };
    adminAuctionLotRequest = adminSessionReady.then(function () {
      return api(endpoint);
    }).then(function (data) {
      if (!data || !data.snapshot) return describeFailure('ساختار پاسخ وضعیت مزایده معتبر نیست.');
      // An answer that arrives after the Owner moved to another artwork describes the wrong lot. It is dropped rather
      // than adopted: the figures it carries are what the next save would write onto the lot now on screen.
      if (adminAuctionLotKey !== productId) return null;
      adminAuctionLotCache = data;
      renderAuctionFacts(data.snapshot);
      renderAuctionParticipants(data.participants);
      renderAuctionBids(data.bids);
      renderAuctionLedger(data.ledger);
      renderAuctionAttempts(data.attempts);
      refreshAuctionLotSelectors();
      paintAdminAuctionLotConfig(productId, data.snapshot);
      var snapshot = data.snapshot;
      setAuctionStatus(snapshot.awaitingOwnerDecision
        ? 'این مزایده بسته شده و در انتظار تصمیم مالک است؛ تا ثبت تصمیم، برنده‌ای اعلام نمی‌شود.'
        : 'وضعیت اثر از سرور خوانده شد.', snapshot.awaitingOwnerDecision ? true : false);
      adminAuctionLotRequest = null;
      return data;
    }, function (error) {
      describeFailure(error.message || 'خواندن وضعیت مزایده انجام نشد.');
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
    }).then(settleAuction(release, 'انتشار قواعد هزینه انجام نشد.'), settleAuction(release, 'انتشار قواعد هزینه انجام نشد.'));
    function release() {
      adminAuctionPublishPending = false;
      setAuctionBusy(button, controls, false);
    }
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
    }).then(settleAuction(release, 'بازنشانی قواعد انجام نشد.'), settleAuction(release, 'بازنشانی قواعد انجام نشد.'));
    function release() {
      adminAuctionActionPending = false;
      setAuctionBusy(button, [], false);
    }
  }

  function configureAdminAuctionLot(openAfter) {
    var productId = auctionSelectedLot();
    if (!productId) { setAuctionStatus('ابتدا یک محصول را به‌عنوان اثر انتخاب کنید.', true); return; }
    if (adminAuctionLotPending) return;
    // The form is only trustworthy for the artwork it was read for. Without this the fields of lot A, still on screen
    // after a switch to lot B, were written onto B — the auction money parameters moved between artworks.
    if (adminAuctionConfigKey !== productId) {
      setAuctionStatus('تنظیمات مزایدهٔ این اثر خوانده نشده است؛ فهرست یا وضعیت همین اثر را تازه کنید و دوباره ذخیره کنید.', true);
      return;
    }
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
    }).then(settleAuction(release, 'ذخیرهٔ تنظیمات مزایده انجام نشد.'), settleAuction(release, 'ذخیرهٔ تنظیمات مزایده انجام نشد.'));
    function release() {
      adminAuctionLotPending = false;
      setAuctionBusy(saveButton, controls, false);
    }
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
    }).then(settleAuction(release, 'ثبت تصمیم مالک انجام نشد.'), settleAuction(release, 'ثبت تصمیم مالک انجام نشد.'));
    function release() {
      adminAuctionLotPending = false;
      setAuctionBusy(auctionEl('auction-record-decision'), controls, false);
    }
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
    }).then(settleAuction(release, fallback), settleAuction(release, fallback));
    function release() {
      adminAuctionLotPending = false;
      setAuctionBusy(button, controls, false);
    }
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
    }).then(settleAuction(release, 'باز کردن مزایده انجام نشد.'), settleAuction(release, 'باز کردن مزایده انجام نشد.'));
    function release() {
      adminAuctionLotPending = false;
      setAuctionBusy(auctionEl('auction-open-lot'), controls, false);
    }
  }

  function auctionMoneyFields() {
    return ['auction-customer', 'auction-capture-kind', 'auction-amount', 'auction-provider-ref',
      'auction-idempotency-key', 'auction-attempt-provider', 'auction-begin-attempt',
      'auction-discount-target', 'auction-discount-mode', 'auction-discount-value',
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
    }).then(settleAuction(release, fallback), settleAuction(release, fallback));
    function release() {
      adminAuctionActionPending = false;
      setAuctionBusy(auctionEl('auction-record-capture'), controls, false);
    }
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
      // A replay is not a failure and not a second booking: the ledger already holds this payment, and saying so is
      // what stops the Owner from pressing the button again under a new key.
      if (capture.replayed) {
        return 'این کلید پیش‌تر همین دریافت را ثبت کرده بود؛ مبلغ ' + auctionToman(capture.amountToman)
          + ' یک‌بار در دفتر هست و چیزی دوباره نوشته نشد.';
      }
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
      if (refund.replayed) {
        return 'این کلید پیش‌تر همین بازپرداخت را ثبت کرده بود؛ مبلغ ' + auctionToman(refund.refundedToman)
          + ' یک‌بار در دفتر هست و چیزی دوباره نوشته نشد.';
      }
      return 'بازپرداخت ' + auctionToman(refund.refundedToman) + ' ثبت شد؛ بیعانه '
        + (refund.fullyRefunded ? 'به‌طور کامل بازپرداخت شد' : 'هنوز کامل بازپرداخت نشده') + '. هزینهٔ ورود هرگز بازپرداخت نمی‌شود.';
    });
  }

  // Opening an attempt writes no money. It records that the Owner went to collect, and for a deposit it moves the lot
  // to «در انتظار دریافت» until the attempt closes — so a collection that failed never looks like a payment received.
  function beginAdminAuctionAttempt() {
    var kindField = auctionEl('auction-capture-kind');
    var kind = kindField && kindField.value ? kindField.value : '';
    if (!AUCTION_LEDGER_KINDS[kind]) { setAuctionStatus('نوع دریافت را انتخاب کنید.', true); return; }
    var amount;
    try {
      amount = auctionIntField('auction-amount', 'مبلغ');
    } catch (error) { setAuctionStatus(error.message, true); return; }
    if (amount == null) { setAuctionStatus('مبلغ تلاش دریافت را به تومان وارد کنید.', true); return; }
    var key = auctionIdempotencyKey();
    if (key === null) return;
    var body = auctionMoneyBody({ kind: kind, amountToman: amount, idempotencyKey: key });
    if (!body) return;
    var provider = auctionTextValue('auction-attempt-provider');
    if (provider) body.provider = provider;
    var reference = auctionTextValue('auction-provider-ref');
    if (reference) body.providerReference = reference;
    runAdminAuctionMoneyAction('/attempts', body, 'در حال ثبت تلاش دریافت…', 'ثبت تلاش دریافت انجام نشد.', function (data) {
      var attempt = data && data.attempt ? data.attempt : {};
      var field = auctionEl('auction-idempotency-key');
      if (field) field.value = '';
      if (attempt.replayed) {
        return 'این کلید پیش‌تر همین تلاش دریافت را باز کرده بود؛ تلاشی به مبلغ ' + auctionToman(attempt.amountToman)
          + ' از پیش «' + (AUCTION_ATTEMPT_LABELS[attempt.state] || String(attempt.state || '')) + '» است و چیزی دوباره نوشته نشد.';
      }
      return 'تلاش دریافت «' + (AUCTION_LEDGER_KINDS[attempt.kind] || String(attempt.kind || '')) + '» به مبلغ '
        + auctionToman(attempt.amountToman) + ' ثبت شد. این رکورد به‌معنی وصول پول نیست و چیزی در دفتر حسابداری ننوشته است.';
    });
  }

  // A pending attempt is closed from its own row, and only two ways: failed (with the reason written in that row) or
  // abandoned. Success is never a button here — it happens when the Owner records the capture the attempt names.
  function resolveAdminAuctionAttempt(button, outcome) {
    if (adminAuctionActionPending) return;
    var productId = auctionSelectedLot();
    var attemptId = auctionSafeId(button.dataset.auctionAttempt || '');
    if (!productId || !attemptId) { setAuctionStatus('تلاش انتخابی معتبر نیست.', true); return; }
    var reason = '';
    if (outcome === 'failed') {
      var actions = button.parentNode;
      var field = actions ? actions.querySelector('input') : null;
      reason = field ? String(field.value || '').trim() : '';
      if (reason.length < 3) { setAuctionStatus('برای ثبت ناموفق بودن، دلیل را در همین ردیف بنویسید.', true); return; }
    }
    if (typeof window.confirm === 'function' && !window.confirm(outcome === 'failed'
      ? 'این تلاش دریافت ناموفق ثبت شود؟ هیچ مبلغی در دفتر حسابداری نوشته نمی‌شود.'
      : 'این تلاش دریافت واگذارشده ثبت شود؟ هیچ مبلغی در دفتر حسابداری نوشته نمی‌شود.')) return;
    adminAuctionActionPending = true;
    var controls = auctionControls(auctionMoneyFields());
    setAuctionBusy(auctionEl('auction-begin-attempt'), controls, true);
    setAuctionStatus(outcome === 'failed' ? 'در حال ثبت ناموفق بودن تلاش…' : 'در حال واکذشتن تلاش…', false);
    adminSessionReady.then(function () {
      return api('/api/admin/auction/lots/' + encodeURIComponent(productId) + '/attempts/'
        + encodeURIComponent(attemptId) + '/resolve', { method: 'POST', body: { outcome: outcome, reason: reason || null } });
    }).then(function (data) {
      var attempt = data && data.attempt ? data.attempt : {};
      setAuctionStatus('تلاش دریافت ' + (AUCTION_ATTEMPT_LABELS[attempt.state] || 'بسته') + ' شد'
        + (attempt.kind === 'deposit' ? '؛ اگر تلاش دیگری باز نباشد، بیعانه به وضعیت «پرداخت‌نشده» بازمی‌گردد.' : '.')
        + ' هیچ وجهی در دفتر ثبت نشد.', false);
      return loadAdminAuctionLot(true);
    }, function (error) {
      setAuctionStatus(error.message || 'بستن تلاش دریافت انجام نشد.', true);
    }).then(settleAuction(release, 'بستن تلاش دریافت انجام نشد.'), settleAuction(release, 'بستن تلاش دریافت انجام نشد.'));
    function release() {
      adminAuctionActionPending = false;
      setAuctionBusy(auctionEl('auction-begin-attempt'), controls, false);
    }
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

  // Either half of the pair can move while a read is in flight: the participant table stays clickable and the lot
  // select stays usable. Invalidating the key is what turns a late answer into a discarded one.
  function clearAdminAuctionSettlements() {
    adminAuctionSettlementKey = '';
    renderAuctionSettlements(auctionEl('auction-settlement-list'), []);
  }

  function loadAdminAuctionSettlements() {
    var productId = auctionSelectedLot();
    var body = auctionMoneyBody(null);
    if (!productId || !body) return;
    var host = auctionEl('auction-settlement-list');
    if (!host) return;
    if (adminAuctionActionPending) return;
    adminAuctionActionPending = true;
    // The read belongs to one (lot, participant) pair. The participant table stays clickable while the money controls
    // are busy, so the Owner can pick somebody else mid-read; this key is what stops the late answer from painting
    // the previous participant's settlement figures under the new participant's name.
    var asked = productId + '|' + body.customerId;
    adminAuctionSettlementKey = asked;
    var controls = auctionControls(auctionMoneyFields());
    setAuctionBusy(auctionEl('auction-load-settlements'), controls, true);
    setAuctionStatus('در حال خواندن تاریخچهٔ تسویه…', false);
    adminSessionReady.then(function () {
      return api('/api/admin/auction/lots/' + encodeURIComponent(productId) + '/settlements/' + encodeURIComponent(body.customerId));
    }).then(function (data) {
      if (adminAuctionSettlementKey !== asked) {
        setAuctionStatus('انتخاب مشتری عوض شد؛ تاریخچهٔ تسویهٔ ' + String(body.customerId)
          + ' نوشته نشد. برای مشتری تازه دوباره بخوانید.', true);
        return;
      }
      var settlements = data && Array.isArray(data.settlements) ? data.settlements : [];
      renderAuctionSettlements(host, settlements);
      setAuctionStatus(settlements.length
        ? auctionNumber(settlements.length) + ' رکورد تسویه برای این مشتری خوانده شد؛ تازه‌ترین در بالا.'
        : 'هنوز تسویه‌ای برای این مشتری محاسبه نشده است.', false);
    }, function (error) {
      if (adminAuctionSettlementKey !== asked) return;
      setAuctionStatus(error.message || 'خواندن تاریخچهٔ تسویه انجام نشد.', true);
    }).then(settleAuction(release, 'خواندن تاریخچهٔ تسویه انجام نشد.'), settleAuction(release, 'خواندن تاریخچهٔ تسویه انجام نشد.'));
    function release() {
      adminAuctionActionPending = false;
      setAuctionBusy(auctionEl('auction-load-settlements'), controls, false);
    }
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
    var beginAttempt = auctionEl('auction-begin-attempt');
    if (beginAttempt) beginAttempt.addEventListener('click', beginAdminAuctionAttempt);
    var attemptRows = auctionEl('auction-attempt-rows');
    if (attemptRows) {
      attemptRows.addEventListener('click', function (event) {
        var button = event.target.closest ? event.target.closest('button[data-auction-action]') : null;
        if (!button) return;
        var action = button.dataset.auctionAction;
        if (action === 'attempt-fail') resolveAdminAuctionAttempt(button, 'failed');
        else if (action === 'attempt-abandon') resolveAdminAuctionAttempt(button, 'abandoned');
      });
    }
    var reconcile = auctionEl('auction-reconcile');
    if (reconcile) reconcile.addEventListener('click', reconcileAdminAuctionSettlement);
    var compute = auctionEl('auction-compute-settlement');
    if (compute) compute.addEventListener('click', computeAdminAuctionSettlement);
    var history = auctionEl('auction-load-settlements');
    if (history) history.addEventListener('click', loadAdminAuctionSettlements);
    var refresh = auctionEl('auction-refresh');
    if (refresh) refresh.addEventListener('click', function () { loadAdminAuctionPanel(true); });
    var lotSelect = auctionEl('auction-lot-select');
    if (lotSelect) lotSelect.addEventListener('change', function () {
      clearAdminAuctionSettlements();
      loadAdminAuctionLot(true);
    });
    var participantRows = auctionEl('auction-participant-rows');
    if (participantRows) {
      participantRows.addEventListener('click', function (event) {
        var revealButton = event.target.closest ? event.target.closest('button[data-auction-action="reveal"]') : null;
        if (revealButton) { revealAdminAuctionParticipantEmail(revealButton); return; }
        var button = event.target.closest ? event.target.closest('button[data-auction-action="pick"]') : null;
        if (!button) return;
        var select = auctionEl('auction-customer');
        if (!select) return;
        select.value = String(button.dataset.auctionCustomer || '');
        // Whatever the settlement table holds belongs to whoever was picked before this click, including a read that
        // is still on its way back.
        clearAdminAuctionSettlements();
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

  // A file upload cannot go through api(): that helper is what makes every other admin call JSON, and stringifying a
  // FormData gives "[object FormData]", which the upload route refuses as a body it cannot read. Everything else about
  // the request is deliberately the same — same cookies, same CSRF header, the same 401 redirect, and the server's own
  // error sentence when it says no. Content-Type is absent on purpose: the multipart boundary belongs to the browser.
  function apiMultipart(path, body) {
    var headers = { Accept: 'application/json', 'X-CSRF-Token': csrfToken };
    return fetch(path, { method: 'POST', credentials: 'same-origin', headers: headers, body: body }).then(function (response) {
      if (response.status === 401) { window.location.replace('/login/'); throw new Error('نشست پایان یافته است.'); }
      return response.json().catch(function () { return {}; }).then(function (data) {
        if (!response.ok) { throw new Error(data.error || 'ارسال فایل انجام نشد.'); }
        return data;
      });
    });
  }

  var adminProductsLoaded = false;
  var adminProductsRequest = null;
  var adminProductsCache = null;
  var adminProductSavePending = false;
  // Phase F1 — which studio pages name a work, read once with the catalog list. The cache exists so a row, a detail
  // panel and a refusal all describe the same fact without a request per keystroke, per filter or per click.
  var studioRefsLoaded = false;
  var studioRefsRequest = null;
  var studioRefsCache = null;
  // Phase F2 — which groups file a work, read the same way: one index per catalog list, so the row line, the detail
  // panel and the delete confirmation all describe one fact instead of each asking the server again.
  var groupMemLoaded = false;
  var groupMemRequest = null;
  var groupMemCache = null;
  var artworkPreviewDevice = 'mobile';
  var artworkPreviewLang = 'fa';
  var artworkPreviewPath = '';
  // The three generative plates are the whole image model this project has. Pinned against STUDIO_ARTWORK_KEYS by
  // test/studio-panel.test.js so the list cannot drift from what the server accepts or the renderer draws.
  var ARTWORK_PLATE_KEYS = ['art-orbit', 'art-fold', 'art-still'];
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
  // The sidebar is grouped, and the breadcrumb says which group the open section belongs to. Both come from this one
  // table, so a section can never be announced under a group the owner does not see it under in the menu.
  var ADMIN_SECTIONS = {
    dashboard: ['فضای کاری', 'نمای کلی'],
    studio: ['استودیو', 'استودیوی طراحی'],
    'studio-pages': ['استودیو', 'صفحات سایت'],
    products: ['آثار و فروش', 'آثار هنری'],
    media: ['آثار و فروش', 'کتابخانهٔ تصویرها'],
    groups: ['آثار و فروش', 'مجموعه‌ها و دسته‌بندی‌ها'],
    auction: ['آثار و فروش', 'مزایده'],
    entries: ['آثار و فروش', 'شرکت‌کنندگان'],
    orders: ['آثار و فروش', 'سفارش‌ها'],
    fulfilment: ['آثار و فروش', 'تحویل سفارش'],
    customers: ['آثار و فروش', 'مشتریان'],
    pages: ['محتوای سایت', 'صفحه‌های حقوقی'],
    content: ['محتوای سایت', 'مدیریت محتوای سایت'],
    terms: ['محتوای سایت', 'قوانین و شرایط'],
    enamad: ['محتوای سایت', 'مدیریت اینماد'],
    status: ['عملیات و وضعیت', 'وضعیت سایت'],
    ops: ['عملیات و وضعیت', 'کنترل‌های عملیاتی'],
    reports: ['عملیات و وضعیت', 'گزارش‌ها'],
    settings: ['عملیات و وضعیت', 'تنظیمات و درگاه'],
    security: ['عملیات و وضعیت', 'امنیت حساب']
  };

  function updateAdminSection(name) {
    var trail = document.getElementById('breadcrumb-path');
    var pair = ADMIN_SECTIONS[name];
    if (!trail || !pair) return;
    while (trail.firstChild) trail.removeChild(trail.firstChild);
    var groupItem = document.createElement('li');
    groupItem.textContent = pair[0];
    var current = document.createElement('li');
    current.textContent = pair[1];
    current.setAttribute('aria-current', 'step');
    trail.appendChild(groupItem);
    trail.appendChild(current);
    document.title = pair[1] + ' · مدیریت زربانگ';
  }

  // A panel that needs to move the Owner to another tab — an order pointing at its buyer, its lot or its invoice —
  // goes through the single mechanism the tablist owns rather than setting aria-selected itself. initializeAdminTabs
  // fills this in when it runs at boot; until then it is null and openAdminTab answers false, so a jump that could not
  // happen is reported as one instead of leaving the Owner on the wrong screen believing otherwise.
  var adminTabActivate = null;

  function openAdminTab(name) {
    return adminTabActivate ? adminTabActivate(name) === true : false;
  }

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
      updateAdminSection(selectedName);
      if (selectedName === 'dashboard') loadAdminDashboard();
      if (selectedName === 'products') loadAdminProducts();
      if (selectedName === 'media') loadAdminMedia();
      if (selectedName === 'groups') loadAdminGroups();
      if (selectedName === 'studio') loadAdminStudio();
      if (selectedName === 'studio-pages') loadAdminStudioPages();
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
      if (selectedName === 'customers') loadAdminCustomers();
      if (selectedName === 'reports') loadAdminReports();
    }

    adminTabActivate = function (name, moveFocus) {
      var target = tabs.find(function (tab) { return tab.getAttribute('data-tab') === name; });
      if (!target) return false;
      activateTab(target, moveFocus === true);
      return true;
    };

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
    initializeAdminCustomersPanel();
    bindStudioPanel();
    initializeAdminMediaPanel();
    initializeAdminGroupsPanel();
    initializeAdminReportsPanel();

    var initiallySelected = tabs.find(function (tab) { return tab.getAttribute('aria-selected') === 'true'; }) || tabs[0];
    activateTab(initiallySelected, false);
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

  // The three legal pages are created by the first migration with one seed sentence. Shown as plain text in the editor
  // that sentence looks like finished content, so the panel says out loud that the page is still unauthored.
  function pageNote(page) {
    return page && page.placeholder
      ? 'این هنوز متن جای‌نگهدار اولیهٔ پایگاه داده است؛ متن حقوقی نوشته نشده.'
      : '';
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
        status.textContent = pageNote(adminPagesCache[key]);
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
        setPageSaveStatus(pageNote(page)
          ? 'صفحه ذخیره شد، اما هنوز همان متن جای‌نگهدار است.'
          : 'صفحه ذخیره و دوباره بارگذاری شد.', false);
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
    entry_intake: 'دریافت فرم شرکت در مزایده (عمومی)',
    online_payment: 'پرداخت آنلاین',
    purchase_settlement: 'خرید و تسویهٔ حساب',
    order_fulfillment: 'ارسال و تحویل سفارش'
  };
  var OPS_ORDER = ['public_site', 'customer_accounts', 'customer_registration', 'auction_participation', 'entry_intake', 'online_payment', 'purchase_settlement', 'order_fulfillment'];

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
        // 'follow' means this capability has no opinion of its own and answers from Coming Soon; 'pinned' means the
        // Owner wrote a boolean. Only the seven capability keys can follow — the site mode is the master itself.
        source: item.source === 'pinned' || item.source === 'follow' ? item.source : null,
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

  // What the control must show as its starting position. An absent row follows the site mode, exactly as a stored
  // 'follow' does, so the two are not two different choices in the panel.
  function opsCurrentValue(row) {
    if (row.name === 'public_site') return row.on;
    if (row.source === 'pinned') return row.on;
    return 'follow';
  }

  function opsChoiceLabel(value) {
    if (value === 'follow') return 'پیروی از وضعیت سایت';
    return value ? 'همیشه روشن' : 'همیشه خاموش';
  }

  // The seven capability keys get three positions; the master switch keeps the plain on/off it has always had.
  function opsEditor(row) {
    if (row.name === 'public_site') {
      var label = document.createElement('label');
      label.className = 'switch-label';
      var caption = document.createElement('span');
      caption.textContent = 'سایت کامل باز باشد';
      var input = document.createElement('input');
      input.type = 'checkbox';
      input.id = 'ops-switch-' + row.name;
      input.setAttribute('aria-label', 'کلید عملیاتی: ' + OPS_LABELS[row.name]);
      input.checked = row.on === true;
      input.addEventListener('change', syncAdminOpsForm);
      var knob = document.createElement('i');
      knob.setAttribute('aria-hidden', 'true');
      label.appendChild(caption);
      label.appendChild(input);
      label.appendChild(knob);
      return label;
    }
    var select = document.createElement('select');
    select.className = 'ops-choice';
    select.id = 'ops-switch-' + row.name;
    select.setAttribute('aria-label', 'کلید عملیاتی: ' + OPS_LABELS[row.name]);
    ['follow', true, false].forEach(function (value) {
      var option = document.createElement('option');
      option.value = String(value);
      option.textContent = opsChoiceLabel(value);
      select.appendChild(option);
    });
    select.value = String(opsCurrentValue(row));
    select.addEventListener('change', syncAdminOpsForm);
    return select;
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
      if (row.name !== 'public_site') {
        opsCell(stateCell, 'ops-flag', row.source === 'pinned' ? 'قفل‌شده روی همین وضعیت' : 'پیروی از وضعیت سایت');
      }
      if (!row.stored) opsCell(stateCell, 'ops-flag', 'کلید ذخیره نشده');
      if (row.unrecognized) opsCell(stateCell, 'ops-flag', 'مقدار نامعتبر');
      tr.appendChild(stateCell);
      var editCell = document.createElement('td');
      editCell.appendChild(opsEditor(row));
      tr.appendChild(editCell);
      var envCell = document.createElement('td');
      if (row.envReady) {
        opsCell(envCell, 'ops-env is-ready', 'پیش‌نیاز محیط فراهم است');
      } else {
        if (row.on) blocked += 1;
        opsCell(envCell, 'ops-env is-blocked', 'منتظر پیش‌نیاز محیط');
        if (row.envGaps.length) opsCell(envCell, 'ops-gaps', row.envGaps.join(' · '));
      }
      tr.appendChild(envCell);
      body.appendChild(tr);
    });
    var readiness = document.getElementById('ops-readiness');
    if (readiness) {
      // One sentence the Owner can act on: with the master switch the whole row moves together, so the only thing
      // worth counting is what stands apart from it.
      var pinned = rows.filter(function (row) { return row.name !== 'public_site' && row.source === 'pinned'; });
      var derived = rows.length - 1 - pinned.length;
      var master = rows.filter(function (row) { return row.name === 'public_site'; })[0];
      var head = master && master.on
        ? 'وضعیت سایت: باز — ' + derived + ' قابلیت از همان پیروی می‌کنند.'
        : 'وضعیت سایت: به‌زودی — ' + derived + ' قابلیت در انتظار همان کلیدند.';
      var tail = pinned.length
        ? ' ' + pinned.map(function (row) { return OPS_LABELS[row.name] + ' (' + (row.on ? 'روشن قفل‌شده' : 'خاموش قفل‌شده') + ')'; }).join('، ') + ' قفل جدا دارند.'
        : ' هیچ قابلیتی قفل جداگانه ندارد.';
      var blockedText = blocked ? ' ' + blocked + ' مورد به دلیل نبودِ پیش‌نیاز محیطی در عمل کار نمی‌کند.' : '';
      readiness.textContent = head + tail + blockedText;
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
      if (!input) return;
      var current = opsCurrentValue(row);
      if (row.name === 'public_site') {
        if (input.checked === current) return;
        changes[row.name] = input.checked === true;
        return;
      }
      if (input.value === String(current)) return;
      changes[row.name] = input.value === 'follow' ? 'follow' : input.value === 'true';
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

  // The stored-change line describes the rows the backend just reported, so every path that learns about a write
  // refreshes it. Leaving it to the read path alone makes a successful save claim no key has ever changed.
  function setOpsSavedNote(rows) {
    var saved = (rows || []).filter(function (row) { return row.updatedAt; }).map(function (row) { return row.updatedAt; });
    var note = document.getElementById('ops-saved-note');
    if (note) note.textContent = saved.length ? 'آخرین تغییر کلید: ' + new Date(Math.max.apply(null, saved)).toLocaleString('fa-IR') : 'هیچ کلیدی هنوز از این پنل تغییر نکرده است.';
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
      setOpsSavedNote(rows);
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
    var summary = names.map(function (name) {
      return OPS_LABELS[name] + ' → ' + (name === 'public_site' ? (changes[name] ? 'سایت کامل' : 'به‌زودی') : opsChoiceLabel(changes[name]));
    }).join('، ');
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
      setOpsSavedNote(rows);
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
  // The confirmed winners are the auction's rows, read when the Owner opens the create card. Cached like the order
  // list: a fresh read after a write, never a guess.
  var fulfilmentCandidates = null;
  var fulfilmentCandidatesRequest = null;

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

  function fulfilmentFact(label, value, mono, link) {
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
    // An order row is a pointer to a buyer, a lot and a money record, and a pointer the Owner cannot follow is a dead
    // end. The jump lives on the same line as the identifier it names: it moves this screen to the panel that owns
    // that record, and copies none of its fields here — no address, no amount, no second copy of a status.
    if (link) {
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'fulfilment-jump';
      button.textContent = link.label;
      button.setAttribute('data-fulfilment-jump', link.name);
      button.setAttribute('data-fulfilment-jump-id', link.id);
      button.setAttribute('aria-label', link.label + ' ' + link.id);
      dd.appendChild(button);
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
      // The winner list is read with the order list it is compared against, and re-read whenever the orders are, so a
      // pair cannot look available here while an order for it already exists there.
      loadFulfilmentCandidates(force === true);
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
      facts.appendChild(fulfilmentFact('رکورد مالی', order.settlementId, true,
        { name: 'auction', id: order.productId, label: 'تاریخچهٔ تسویه در مزایده' }));
      facts.appendChild(fulfilmentFact('اثر', order.productId, true,
        { name: 'auction', id: order.productId, label: 'این اثر در مزایده' }));
      facts.appendChild(fulfilmentFact('خریدار', order.customerId, true,
        { name: 'customer', id: order.customerId, label: 'حساب این خریدار' }));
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
    // Carrier and code are written at the ship step, but they are copied from a slip by hand, and 0017 freezes only a
    // closed order — so while the parcel is in transit a wrong reference is still correctable, and after that it is
    // not. This is the whole window, and the panel says so rather than leaving the Owner hunting for the field.
    // Both boxes always describe the order on screen, including when they are not editable: the row opened before this
    // one carried another parcel's reference, and a leftover value would leave with the next state change as though
    // the Owner had typed it here. The enabled state stays with the action buttons above, which decide who may write.
    var transit = order.state === 'shipped';
    var transitCarrier = document.getElementById('ful-carrier');
    var transitTracking = document.getElementById('ful-tracking');
    var trackingSave = document.getElementById('ful-tracking-save');
    if (transitCarrier) transitCarrier.value = order.carrier || '';
    if (transitTracking) transitTracking.value = order.trackingCode || '';
    if (trackingSave) {
      trackingSave.hidden = !transit;
      trackingSave.disabled = fulfilmentWritePending;
    }
    var carrierHint = document.getElementById('ful-carrier-hint');
    if (carrierHint) {
      carrierHint.textContent = order.state === 'preparing'
        ? 'برای ثبت ارسال، شرکت حمل و کد رهگیری را پر کنید. هیچ درگاهی یا سرویس پیامی از این پنل تماس گرفته نمی‌شود.'
        : (transit
          ? 'سفارش ارسال شده است؛ تنها همین‌جا و تا پیش از تأیید تحویل می‌توانید مرجع حمل را اصلاح کنید. دفتر رویدادهای همین سفارش کد نخستین تحویل‌شده را نگه می‌دارد و اصلاح در تاریخچهٔ فعالیت مالک ثبت می‌شود.'
          : 'شرکت حمل و کد رهگیری در مرحلهٔ «آماده‌سازی» نوشته می‌شوند و پس از ارسال یا بسته شدن سفارش قابل تغییر نیستند.');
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
    }).then(function (result) {
      return loadAdminFulfilment(true).then(function () { return openFulfilmentDetail(fulfilmentDetailId, true); }).then(function () { return result; });
    }).then(function (result) {
      setFulfilmentWritePending(false);
      // A replay left the row where it was, so saying «ثبت شد» would claim a change that never happened.
      setFulfilmentStatus('fulfilment-detail-status', result && result.replay
        ? 'این وضعیت پیش‌تر روی همین سفارش ثبت شده بود؛ چیزی تغییر نکرد.'
        : spec.label + ' ثبت شد؛ تاریخچهٔ تغییرات به‌روز شد.', false);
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

  // Following one of the three pointers on an order means moving to the panel that owns the record. Nothing is fetched
  // or copied here: the destination panel reads its own data, so a buyer's status, an auction figure or an address can
  // only ever come from the surface that is allowed to show it. The answer says whether the move happened, because a
  // silent no-op would leave the Owner reading the order card believing they were somewhere else.
  function jumpFulfilmentTarget(name, id) {
    if (!id) return false;
    if (name === 'customer') {
      if (!openAdminTab('customers')) return false;
      openCustomerCard(id);
      return true;
    }
    if (name === 'auction') {
      if (!openAdminTab('auction')) return false;
      var select = auctionEl('auction-lot-select');
      if (select && select.value === id) {
        loadAdminAuctionLot(true);
        return true;
      }
      // The lot list belongs to the auction panel and is filled by its own first read, which opening the tab has only
      // just started. Selecting after that read settles beats assuming the option is already there.
      Promise.resolve(loadAdminAuction()).then(function () {
        var field = auctionEl('auction-lot-select');
        if (!field) return;
        field.value = id;
        if (field.value === id) loadAdminAuctionLot(true);
        else setAuctionStatus('این اثر در فهرست اثرهای مزایدهٔ این پنل نبود؛ فهرست را تازه کنید.', true);
      });
      return true;
    }
    return false;
  }

  function saveFulfilmentTracking() {
    if (!fulfilmentDetailId || fulfilmentWritePending) return;
    var tracking = fulfilmentField('ful-tracking');
    if (!tracking) {
      setFulfilmentStatus('fulfilment-detail-status', 'کد رهگیری را وارد کنید.', true);
      return;
    }
    var carrier = fulfilmentField('ful-carrier');
    var payload = { trackingCode: tracking };
    if (carrier) payload.carrier = carrier;
    if (typeof window.confirm === 'function'
      && !window.confirm('مرجع حمل این سفارش اصلاح شود؟ ' + (carrier ? carrier + ' · ' : '') + tracking)) return;
    setFulfilmentWritePending(true);
    setFulfilmentStatus('fulfilment-detail-status', 'در حال ثبت اصلاح مرجع حمل…', false);
    var order = fulfilmentDetailId;
    adminSessionReady.then(function () {
      return api('/api/admin/fulfilment/orders/' + encodeURIComponent(order) + '/tracking', { method: 'POST', body: payload });
    }).then(function (data) {
      return loadAdminFulfilment(true).then(function () {
        return openFulfilmentDetail(order, true).then(function () { return data; });
      });
    }).then(function (data) {
      setFulfilmentWritePending(false);
      setFulfilmentStatus('fulfilment-detail-status', data && data.changed === false
        ? 'مرجع حمل همین مقدار را داشت؛ چیزی نوشته نشد و در تاریخچه هم ثبت نگردید.'
        : 'مرجع حمل اصلاح شد و در تاریخچهٔ فعالیت مالک ثبت گردید. دفتر رویدادهای همین سفارش کد نخستین را دست‌نخورده نگه می‌دارد.', false);
    }, function (error) {
      return loadAdminFulfilment(true).then(function () {
        return openFulfilmentDetail(order, true);
      }).then(function () {
        setFulfilmentWritePending(false);
        setFulfilmentStatus('fulfilment-detail-status', (error.message || 'اصلاح مرجع حمل انجام نشد.')
          + ' سفارش دوباره از سرور خوانده شد.', true);
      });
    });
  }

  function fulfilmentCandidateNote(candidate) {
    if (!candidate) {
      return 'برای ساخت سفارش از فهرست، یک برندهٔ تأییدشده را انتخاب کنید. این فهرست از همان رکورد تصمیم مزایده خوانده می‌شود و هیچ مبلغی نشان نمی‌دهد.';
    }
    if (candidate.hasOrder) {
      return 'برای این اثر و خریدار سفارشی وجود دارد؛ درخواست دوباره همان رکورد را برمی‌گرداند و رکورد تازه‌ای نمی‌نویسد.';
    }
    if (!candidate.settlementId) {
      return 'فاکتور نهایی این خریدار هنوز محاسبه نشده است. پایگاه‌داده سفارش را بدون آن رد می‌کند؛ نخست از پنل مزایده تسویه را ببندید.';
    }
    return 'آمادهٔ ساخت سفارش: برنده تأیید شده و فاکتور نهایی همین خریدار برای همین اثر وجود دارد.';
  }

  function renderFulfilmentCandidates(select, candidates) {
    if (!select) return;
    while (select.firstChild) select.removeChild(select.firstChild);
    var blank = document.createElement('option');
    blank.value = '';
    // A failed read leaves the manual entry option in place, because the status line above the card already says the
    // read failed. An empty list says the auction has produced nothing to order yet — a different fact, and the Owner
    // should not be left guessing which of the two happened from one indistinguishable blank row.
    blank.textContent = candidates && !candidates.length ? '— برندهٔ تأییدشده‌ای ثبت نشده است —' : '— دستی وارد می‌کنم —';
    select.appendChild(blank);
    (candidates || []).forEach(function (candidate) {
      if (!candidate || typeof candidate.productId !== 'string' || typeof candidate.customerId !== 'string') return;
      var option = document.createElement('option');
      option.value = candidate.productId + '|' + candidate.customerId;
      option.textContent = (candidate.productTitle || candidate.productId) + ' · ' + candidate.customerId
        + (candidate.hasOrder ? ' · سفارش ساخته شده' : (candidate.settlementId ? '' : ' · بی‌فاکتور نهایی'));
      select.appendChild(option);
    });
  }

  function loadFulfilmentCandidates(force) {
    var select = document.getElementById('ful-candidate');
    if (!select) return Promise.resolve(null);
    if (fulfilmentCandidates && !force) {
      renderFulfilmentCandidates(select, fulfilmentCandidates);
      return Promise.resolve(fulfilmentCandidates);
    }
    if (fulfilmentCandidatesRequest) return fulfilmentCandidatesRequest;
    fulfilmentCandidatesRequest = adminSessionReady.then(function () {
      return api('/api/admin/fulfilment/candidates');
    }).then(function (data) {
      fulfilmentCandidatesRequest = null;
      var candidates = data && Array.isArray(data.candidates) ? data.candidates : null;
      if (!candidates) {
        fulfilmentCandidates = null;
        renderFulfilmentCandidates(select, null);
        setFulfilmentStatus('fulfilment-status', 'فهرست برنده‌های تأییدشده خوانده نشد؛ می‌توانید شناسه‌ها را دستی وارد کنید.', true);
        return null;
      }
      fulfilmentCandidates = candidates;
      renderFulfilmentCandidates(select, candidates);
      return candidates;
    }, function () {
      fulfilmentCandidatesRequest = null;
      fulfilmentCandidates = null;
      renderFulfilmentCandidates(select, null);
      setFulfilmentStatus('fulfilment-status', 'فهرست برنده‌های تأییدشده خوانده نشد؛ می‌توانید شناسه‌ها را دستی وارد کنید.', true);
      return null;
    });
    return fulfilmentCandidatesRequest;
  }

  function applyFulfilmentCandidate() {
    var select = document.getElementById('ful-candidate');
    var note = document.getElementById('ful-candidate-note');
    if (!select) return;
    var parts = select.value ? String(select.value).split('|') : [];
    var candidate = parts.length === 2 && fulfilmentCandidates
      ? fulfilmentCandidates.find(function (item) {
        return item.productId === parts[0] && item.customerId === parts[1];
      })
      : null;
    if (!candidate) {
      if (note) note.textContent = fulfilmentCandidateNote(null);
      return;
    }
    var product = document.getElementById('ful-new-product');
    var customer = document.getElementById('ful-new-customer');
    if (product) product.value = candidate.productId;
    if (customer) customer.value = candidate.customerId;
    if (note) note.textContent = fulfilmentCandidateNote(candidate);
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
    // The three pointers on an order card are built by renderFulfilmentDetail after boot, so they are handled from the
    // container rather than bound per button — the same delegation the order rows and the eraser already use.
    var facts = document.getElementById('fulfilment-facts');
    if (facts) {
      facts.addEventListener('click', function (event) {
        var button = event.target.closest ? event.target.closest('button[data-fulfilment-jump]') : null;
        if (!button) return;
        var moved = jumpFulfilmentTarget(button.getAttribute('data-fulfilment-jump'), button.getAttribute('data-fulfilment-jump-id'));
        setFulfilmentStatus('fulfilment-detail-status', moved
          ? 'پنل مربوط باز شد؛ شناسه در همان‌جا خوانده می‌شود و این کارت چیزی از آن کپی نمی‌کند.'
          : 'آن پنل در این صفحه نیست، پس جایی باز نشد.', !moved);
      });
    }
    var trackingSave = document.getElementById('ful-tracking-save');
    if (trackingSave) trackingSave.addEventListener('click', saveFulfilmentTracking);
    var candidate = document.getElementById('ful-candidate');
    if (candidate) candidate.addEventListener('change', applyFulfilmentCandidate);
    var candidateRefresh = document.getElementById('ful-candidates-refresh');
    if (candidateRefresh) candidateRefresh.addEventListener('click', function () { loadFulfilmentCandidates(true); });
  }

  /* Phase F4 — customer accounts (worker/src/customer-admin-api.js). Three rules carry this panel. The list and the
     card show the masked address the server chose, so a whole address never travels to this page except through the
     one reveal button, which asks for confirmation and is audited by id. Nothing here edits a customer: the account
     row, its handle and its consent are the customer's own writes, and the two things the Owner may change are the
     status and nothing else. And an account store that was never migrated is said out loud as unavailable, never
     shown as an empty list — the same distinction the rest of the panel keeps about personal data.
     The filter is local on purpose. A search box that sent an address to the server would put that address in a query
     string, and query strings are logged; a page of masked rows is small, so filtering what was read costs nothing and
     discloses nothing. When the server says the list is truncated, the panel says the filter sees only that page. */
  var customerList = null;
  var customerListRequest = null;
  var customerListFailed = false;
  var customerListTruncated = false;
  // Rows the server sent that this panel refused to draw, counted so the page can say "a row arrived without a mask"
  // instead of "nobody has signed up". A dropped row is never shown: the list label promises a hidden address, and a
  // row that fails that promise is the one shape that must not reach the screen under it.
  var customerListRejected = 0;
  var customerFilterStatus = '';
  var customerFilterText = '';
  var customerCard = null;
  var customerCardId = '';
  var customerCardRequest = null;
  var customerWritePending = false;
  // The sentence a finished write owes the Owner. The confirming re-read that follows every write repaints the card,
  // and a repaint that rewrote this line would leave the Owner reading a generic state note instead of being told what
  // their click did — which is exactly how the fulfilment panel's erasure once claimed success on screen.
  var customerWriteNote = '';
  var CUSTOMER_STATUS_LABELS = { pending: 'در انتظار تأیید', active: 'فعال', suspended: 'تعلیق‌شده' };
  var CUSTOMER_FILTER_STATUSES = ['', 'active', 'pending', 'suspended'];

  function setCustomerStatus(id, text, isError) {
    var node = document.getElementById(id);
    if (!node) return;
    node.textContent = text;
    node.classList.toggle('is-error', isError === true);
  }

  function customerNumber(value) { return new Intl.NumberFormat('fa-IR').format(Number(value) || 0); }

  function customerLabel(status) { return CUSTOMER_STATUS_LABELS[status] || String(status || '—'); }

  /* The shared api() helper turns any non-2xx answer into a thrown Error holding the server's own English `error`
     string, and this panel is Persian. So the few sentences this surface can actually produce are translated here by
     their opening words: the Owner gets the reason in the language of the panel, and an answer this list has never seen
     still shows the server's text rather than a invented comfort. */
  var CUSTOMER_ERROR_SENTENCES = [
    ['Customer accounts are unavailable',
      'مخزن حساب‌ها خوانده نشد. اگر جدول customers در این پایگاه‌داده ساخته نشده، اجرای migration این را برطرف می‌کند.'],
    ['Activating this account needs',
      'این حساب پیش‌شرط فعال‌سازی را کامل ندارد: ایمیل تأییدشده و پذیرش نسخهٔ قوانین، که تنها خود مشتری می‌تواند ثبت کند.'],
    ['Customer status must be', 'وضعیت فرستاده‌شده برای حساب مجاز نیست؛ مالک تنها «فعال» یا «تعلیق‌شده» را انتخاب می‌کند.'],
    ['Changing a customer status must be confirmed', 'تغییر وضعیت حساب نیازمند تأیید صریح است.'],
    ['Revealing a customer email must be confirmed', 'خواندن نشانی کامل نیازمند تأیید صریح است.'],
    ['Not found', 'حسابی با این شناسه در این پایگاه‌داده نیست.']
  ];

  function customerErrorText(error, fallback) {
    var raw = error && error.message ? String(error.message) : '';
    for (var index = 0; index < CUSTOMER_ERROR_SENTENCES.length; index += 1) {
      if (raw.indexOf(CUSTOMER_ERROR_SENTENCES[index][0]) === 0) return CUSTOMER_ERROR_SENTENCES[index][1];
    }
    return raw || fallback;
  }

  // Shape checks, not trust: a row the server did not send is dropped rather than rendered, because a missing mask
  // would put a real address on screen under a label that promises it is hidden.
  function isCustomerAccount(row) {
    return !!row && typeof row.id === 'string' && typeof row.emailMasked === 'string'
      && typeof CUSTOMER_STATUS_LABELS[row.status] === 'string';
  }

  function isCustomerCard(card) {
    return !!card && isCustomerAccount(card.account) && typeof card.sessions === 'object' && card.sessions !== null;
  }

  function visibleCustomers() {
    if (!Array.isArray(customerList)) return [];
    var needle = customerFilterText.trim().toLowerCase();
    return customerList.filter(function (row) {
      if (customerFilterStatus && row.status !== customerFilterStatus) return false;
      if (!needle) return true;
      var haystack = [row.emailMasked, row.displayName || '', row.id].join(' ').toLowerCase();
      return haystack.indexOf(needle) !== -1;
    });
  }

  function renderAdminCustomers() {
    var wrap = document.getElementById('customer-table-wrap');
    var body = document.getElementById('customer-rows');
    var empty = document.getElementById('customer-empty');
    if (!wrap || !body) return;
    if (!Array.isArray(customerList)) {
      wrap.hidden = true;
      // A read that came back unusable takes the old rows with it. Hiding the wrapper is not enough: the masked
      // addresses would still sit in the document, ready to reappear if anything ever un-hid it again.
      while (body.firstChild) body.removeChild(body.firstChild);
      if (empty) {
        empty.hidden = false;
        setCustomerStatus('customer-empty-title', customerListFailed ? 'حساب‌ها خوانده نشدند' : 'حسابی ثبت نشده است', false);
        setCustomerStatus('customer-empty-note', customerListFailed
          ? 'پاسخ سرور معتبر نبود. دوباره تازه‌سازی کنید.'
          : 'تا اکنون هیچ مشتری‌ای با ایمیل و پذیرش قوانین ثبت نام نکرده است.', false);
      }
      return;
    }
    var rows = visibleCustomers();
    wrap.hidden = rows.length === 0;
    if (empty) {
      empty.hidden = rows.length !== 0;
      if (rows.length === 0) {
        if (customerListRejected > 0) {
          setCustomerStatus('customer-empty-title', 'هیچ حسابی قابل نمایش نبود', true);
          setCustomerStatus('customer-empty-note', customerNumber(customerListRejected)
            + ' رکورد از سرور رسید که هیچ‌کدام شکل مورد انتظار را نداشت؛ رکورد بدون نشانی پوشیده نمایش داده نمی‌شود.', true);
        } else {
          setCustomerStatus('customer-empty-title', customerList.length === 0 ? 'حسابی ثبت نشده است' : 'حسابی با این فیلتر نیست', false);
          setCustomerStatus('customer-empty-note', customerList.length === 0
            ? 'تا اکنون هیچ مشتری‌ای ثبت نام نکرده است.'
            : 'فیلتر وضعیت یا واژهٔ جستجو را تغییر دهید؛ جستجو فقط در همان فهرست خوانده‌شده می‌چرخد.', false);
        }
      }
    }
    while (body.firstChild) body.removeChild(body.firstChild);
    rows.forEach(function (row) {
      var tr = document.createElement('tr');
      tr.setAttribute('data-customer-row', row.id);
      var idCell = document.createElement('td');
      var code = document.createElement('code');
      code.setAttribute('dir', 'ltr');
      code.textContent = row.id;
      idCell.appendChild(code);
      tr.appendChild(idCell);
      var emailCell = document.createElement('td');
      var masked = document.createElement('span');
      masked.className = 'customer-mask';
      masked.setAttribute('dir', 'ltr');
      masked.textContent = row.emailMasked;
      emailCell.appendChild(masked);
      tr.appendChild(emailCell);
      var nameCell = document.createElement('td');
      nameCell.textContent = row.displayName || '—';
      nameCell.setAttribute('dir', 'auto');
      tr.appendChild(nameCell);
      var stateCell = document.createElement('td');
      var pill = document.createElement('span');
      pill.className = 'status-pill customer-' + row.status;
      pill.textContent = customerLabel(row.status);
      stateCell.appendChild(pill);
      if (row.status === 'active' && row.emailVerified !== true) {
        var flag = document.createElement('span');
        flag.className = 'customer-drift';
        flag.textContent = 'فعال است اما ایمیلش تأیید نشده — وارد نمی‌شود';
        stateCell.appendChild(flag);
      }
      tr.appendChild(stateCell);
      var consentCell = document.createElement('td');
      consentCell.textContent = row.termsAcceptedAt
        ? ('نسخه ' + (row.termsVersion || '—') + (row.termsLanguage ? ' · ' + row.termsLanguage : ''))
        : 'پذیرفته نشده';
      consentCell.setAttribute('dir', 'auto');
      tr.appendChild(consentCell);
      var loginCell = document.createElement('td');
      loginCell.textContent = formatAdminSessionTime(row.lastLoginAt);
      loginCell.setAttribute('dir', 'ltr');
      tr.appendChild(loginCell);
      var actionCell = document.createElement('td');
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'small-action';
      button.textContent = 'جزئیات';
      button.setAttribute('data-customer-open', row.id);
      button.setAttribute('aria-label', 'جزئیات حساب ' + row.emailMasked);
      actionCell.appendChild(button);
      tr.appendChild(actionCell);
      body.appendChild(tr);
    });
    var summary = customerList.length
      ? customerNumber(rows.length) + ' حساب از ' + customerNumber(customerList.length)
        + (customerListTruncated ? ' — فهرست بریده شده است' : '')
      : 'حسابی ثبت نشده است';
    setCustomerStatus('customer-summary', summary, false);
  }

  function loadAdminCustomers(force) {
    if (customerList && !force) {
      renderAdminCustomers();
      return Promise.resolve(customerList);
    }
    if (customerListRequest) return customerListRequest;
    setCustomerStatus('customer-status', 'در حال خواندن حساب‌ها…', false);
    customerListRequest = adminSessionReady.then(function () {
      return api('/api/admin/customers');
    }).then(function (data) {
      customerListRequest = null;
      if (!data || data.available !== true || !Array.isArray(data.accounts)) {
        customerList = null;
        customerListRejected = 0;
        customerListFailed = true;
        renderAdminCustomers();
        setCustomerStatus('customer-status', 'ساختار پاسخ حساب‌ها معتبر نیست.', true);
        return null;
      }
      customerListFailed = false;
      customerList = data.accounts.filter(isCustomerAccount);
      customerListRejected = data.accounts.length - customerList.length;
      customerListTruncated = data.truncated === true;
      renderAdminCustomers();
      setCustomerStatus('customer-status', customerListTruncated
        ? 'فهرست به ' + customerNumber(data.listMax || customerList.length) + ' حساب اخیر محدود شده است؛ فیلترها تنها همین فهرست را می‌بینند.'
        : 'نشانی‌ها فقط به شکل پوشیده نمایش داده می‌شوند؛ نشانی کامل یک بار و با تأیید مالک خوانده می‌شود.'
        + (customerListRejected > 0 ? ' ' + customerNumber(customerListRejected) + ' رکورد بدون نشانی پوشیدهٔ معتبر نادیده گرفته شد.' : ''),
        customerListTruncated || customerListRejected > 0);
      return customerList;
    }, function (error) {
      customerListRequest = null;
      customerList = null;
      customerListRejected = 0;
      customerListFailed = true;
      renderAdminCustomers();
      setCustomerStatus('customer-status', customerErrorText(error, 'حساب‌ها خوانده نشدند.'), true);
      return null;
    });
    return customerListRequest;
  }

  function closeCustomerCard() {
    customerCard = null;
    customerCardId = '';
    customerCardRequest = null;
    customerWriteNote = '';
    var card = document.getElementById('customer-card');
    if (card) card.hidden = true;
    var email = document.getElementById('customer-email');
    if (email) { email.hidden = true; email.textContent = ''; }
  }

  function customerFact(label, value, mono) {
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
      dd.setAttribute('dir', 'auto');
    }
    wrap.appendChild(dt);
    wrap.appendChild(dd);
    return wrap;
  }

  function renderCustomerCard(card) {
    var surface = document.getElementById('customer-card');
    if (!surface) return;
    if (!isCustomerCard(card)) {
      surface.hidden = true;
      return;
    }
    var account = card.account;
    surface.hidden = false;
    setCustomerStatus('customer-card-title', 'حساب ' + account.emailMasked, false);
    setCustomerStatus('customer-card-sub',
      (account.displayName ? account.displayName + ' · ' : '') + account.id + ' · ساخت ' + formatAdminSessionTime(account.createdAt), false);

    var facts = document.getElementById('customer-facts');
    if (facts) {
      while (facts.firstChild) facts.removeChild(facts.firstChild);
      facts.appendChild(customerFact('وضعیت', customerLabel(account.status), false));
      facts.appendChild(customerFact('نشانی (پوشیده)', account.emailMasked, true));
      facts.appendChild(customerFact('ایمیل تأییدشده', account.emailVerified ? 'بله · ' + formatAdminSessionTime(account.verifiedAt) : 'خیر', false));
      facts.appendChild(customerFact('پذیرش قوانین', account.termsAcceptedAt
        ? formatAdminSessionTime(account.termsAcceptedAt) + ' · نسخه ' + (account.termsVersion || '—')
          + (account.termsLanguage ? ' · ' + account.termsLanguage : '')
        : 'ثبت نشده', false));
      facts.appendChild(customerFact('آخرین ورود', formatAdminSessionTime(account.lastLoginAt), false));
      facts.appendChild(customerFact('آخرین تغییر حساب', formatAdminSessionTime(account.updatedAt), false));
      var sessions = card.sessions;
      facts.appendChild(customerFact('نشست‌های جاری', sessions.available === true
        ? customerNumber(sessions.live) + ' نشست زنده · ' + customerNumber(sessions.unreaped) + ' رکورد پاک‌نشده'
        : 'خوانده نشد', false));
    }

    var email = document.getElementById('customer-email');
    if (email) { email.hidden = true; email.textContent = ''; }
    var reveal = document.getElementById('customer-reveal');
    if (reveal) reveal.disabled = customerWritePending;

    var canSuspend = account.status !== 'suspended';
    var canActivate = account.status === 'suspended' && account.canReactivate === true;
    var suspend = document.getElementById('customer-suspend');
    var activate = document.getElementById('customer-activate');
    if (suspend) suspend.disabled = !canSuspend || customerWritePending;
    if (activate) activate.disabled = !canActivate || customerWritePending;
    if (!customerWriteNote) {
      setCustomerStatus('customer-card-status', account.status === 'suspended'
        ? (canActivate
          ? 'حساب تعلیق شده است. تمام نشست‌های ثبت‌شده باطل گردیده‌اند و با بازگرداندن وضعیت، نشست‌های پیشین باز نمی‌گردند.'
          : 'حساب تعلیق شده است و چون پیش‌شرط فعال‌سازی (ایمیل تأییدشده و قوانین پذیرفته‌شده) کامل نیست، بازگرداندن آن از اینجا ممکن نیست.')
        : (account.status === 'pending'
          ? 'حساب در انتظار تأیید ایمیل و پذیرش قوانین است؛ این دو کار را فقط خود مشتری انجام می‌دهد، پس هیچ دکمهٔ فعال‌سازی اینجا نیست.'
          : 'با تعلیق، نشست‌های زنده در همان درخواست بعدی می‌میرند؛ هیچ ایمیلی از این پنل فرستاده نمی‌شود.'), false);
    }

    var orders = card.orders;
    var positions = card.positions;
    setCustomerStatus('customer-companions',
      (orders.available === true ? customerNumber((orders.orders || []).length) + ' سفارش' : 'سفارش‌ها خوانده نشد')
      + ' · ' + (positions.available === true ? customerNumber((positions.positions || []).length) + ' جایگاه مزایده' : 'جایگاه‌ها خوانده نشد'), false);
    ['customer-orders', 'customer-positions'].forEach(function (id) {
      var list = document.getElementById(id);
      if (!list) return;
      while (list.firstChild) list.removeChild(list.firstChild);
    });
    if (orders.available === true) {
      var ordersList = document.getElementById('customer-orders');
      (orders.orders || []).forEach(function (order) {
        var li = document.createElement('li');
        li.textContent = (order.productTitle || order.productId) + ' · '
          + (FULFILMENT_STATE_LABELS[order.state] || order.state)
          + (order.hasDelivery ? ' · اطلاعات تحویل ثبت شده' : ' · بی‌اطلاعات تحویل');
        li.setAttribute('dir', 'auto');
        if (ordersList) ordersList.appendChild(li);
      });
    }
    if (positions.available === true) {
      var positionsList = document.getElementById('customer-positions');
      (positions.positions || []).forEach(function (position) {
        var li = document.createElement('li');
        li.textContent = (position.title || position.productId) + ' · '
          + (AUCTION_STATE_LABELS[position.auctionState] || position.auctionState || '—')
          + ' · ' + (AUCTION_PARTICIPATION_LABELS[position.participationStatus] || position.participationStatus || '—')
          + (position.isLeader === true ? ' · ' + AUCTION_BID_LABELS.active : '');
        li.setAttribute('dir', 'auto');
        if (positionsList) positionsList.appendChild(li);
      });
    }
  }

  function openCustomerCard(id, force) {
    if (typeof id !== 'string' || !id) {
      setCustomerStatus('customer-card-status', 'شناسهٔ حساب معتبر نیست.', true);
      return Promise.resolve(null);
    }
    if (customerCard && customerCardId === id && !force) {
      renderCustomerCard(customerCard);
      return Promise.resolve(customerCard);
    }
    if (customerCardRequest && customerCardId === id) return customerCardRequest;
    // Only a switch to a different account clears the card and its message. A forced re-read after a write keeps the
    // sentence that said what the write did, so the owner is not left staring at «در حال خواندن…».
    var switching = customerCardId !== id;
    customerCardId = id;
    if (switching) {
      closeCustomerCard();
      customerCardId = id;
      setCustomerStatus('customer-card-status', 'در حال خواندن حساب…', false);
    }
    customerCardRequest = adminSessionReady.then(function () {
      return api('/api/admin/customers/' + encodeURIComponent(id));
    }).then(function (data) {
      customerCardRequest = null;
      if (!isCustomerCard(data)) {
        customerCard = null;
        renderCustomerCard(null);
        // A read that came back wrong supersedes whatever the last write claimed: the write outcome is now unknown,
        // and an unbacked success note is the one thing this card must not keep showing.
        customerWriteNote = '';
        setCustomerStatus('customer-card-status', 'ساختار پاسخ حساب معتبر نیست.', true);
        return null;
      }
      customerCard = data;
      renderCustomerCard(data);
      return data;
    }, function (error) {
      customerCardRequest = null;
      customerCard = null;
      renderCustomerCard(null);
      customerWriteNote = '';
      setCustomerStatus('customer-card-status', customerErrorText(error, 'حساب خوانده نشد.'), true);
      return null;
    });
    return customerCardRequest;
  }

  function setCustomerWritePending(pending) {
    customerWritePending = pending;
    ['customer-reveal', 'customer-suspend', 'customer-activate', 'customer-refresh'].forEach(function (id) {
      var node = document.getElementById(id);
      if (node) node.disabled = pending;
    });
  }

  // A result line the repaint must respect: recorded as the note, so the read-back that proves the write cannot bury it.
  function setCustomerCardNote(text, isError) {
    customerWriteNote = text;
    setCustomerStatus('customer-card-status', text, isError);
  }

  // The reveal is the one act on this panel that returns personal data, so it is a named button, it asks once in the
  // confirm payload the API requires, and the address is written into its own slot rather than into the facts list —
  // a slot that closeCustomerCard() empties again.
  function revealCustomerEmail() {
    if (!customerCardId || customerWritePending) return Promise.resolve(null);
    // The panel's hint promises the Owner must confirm a dialog before a whole address is shown, so this is that
    // dialog. It names only the opaque id: the masked form is on screen already, and repeating it here would put the
    // same disclosure in a second place for no added warning.
    if (!window.confirm('نشانی کامل حساب ' + customerCardId + ' روی این صفحه نمایش داده می‌شود و همین بازدید در تاریخچه با شناسهٔ حساب ثبت می‌گردد. ادامه می‌دهید؟')) {
      return Promise.resolve(null);
    }
    setCustomerWritePending(true);
    setCustomerStatus('customer-card-status', 'در حال خواندن نشانی…', false);
    return adminSessionReady.then(function () {
      return api('/api/admin/customers/' + encodeURIComponent(customerCardId) + '/reveal-email', {
        method: 'POST', body: { confirm: true }
      });
    }).then(function (data) {
      setCustomerWritePending(false);
      var slot = document.getElementById('customer-email');
      if (!data || typeof data.email !== 'string' || !data.email) {
        setCustomerCardNote('نشانی خوانده نشد.', true);
        return null;
      }
      if (slot) {
        slot.textContent = 'نشانی کامل (تنها همین‌جا نمایش داده شد و در تاریخچه ثبت گردید): ' + data.email;
        slot.setAttribute('dir', 'ltr');
        slot.hidden = false;
      }
      setCustomerCardNote('نشانی کامل یک بار نمایش داده شد؛ این بازدید در تاریخچه با شناسهٔ حساب ثبت گردید.', false);
      return data;
    }, function (error) {
      setCustomerWritePending(false);
      setCustomerCardNote(customerErrorText(error, 'نشانی خوانده نشد.'), true);
      return null;
    });
  }

  function changeCustomerStatus(status) {
    if (!customerCardId || customerWritePending) return Promise.resolve(null);
    if (Object.keys(CUSTOMER_STATUS_LABELS).indexOf(status) === -1) return Promise.resolve(null);
    setCustomerWritePending(true);
    setCustomerStatus('customer-card-status', 'در حال ثبت وضعیت…', false);
    return adminSessionReady.then(function () {
      return api('/api/admin/customers/' + encodeURIComponent(customerCardId) + '/status', {
        method: 'POST', body: { status: status, confirm: true }
      });
    }).then(function (data) {
      setCustomerWritePending(false);
      if (!isCustomerAccount(data && data.account)) {
        setCustomerCardNote('پاسخ تغییر وضعیت معتبر نبود.', true);
        return loadAdminCustomers(true);
      }
      setCustomerCardNote(data.changed === false
        ? 'وضعیت پیشین همین بود؛ چیزی نوشته نشد.'
        : (status === 'suspended'
          ? 'حساب تعلیق شد' + (data.sessionsRevoked === true ? ' و نشست‌های جاری باطل گردیدند.' : '.')
          : 'حساب دوباره فعال شد؛ نشست‌های پیشین بازنگردند.'), false);
      // The row in the list and the live-session count belong to the server, so both views are re-read rather than
      // patched from this response: the Owner sees what the database holds, not what the request asked for.
      return Promise.all([loadAdminCustomers(true), openCustomerCard(customerCardId, true)]);
    }, function (error) {
      setCustomerWritePending(false);
      setCustomerCardNote(customerErrorText(error, 'تغییر وضعیت انجام نشد.'), true);
      return openCustomerCard(customerCardId, true);
    });
  }

  function initializeAdminCustomersPanel() {
    var rows = document.getElementById('customer-rows');
    if (rows) {
      rows.addEventListener('click', function (event) {
        var button = event.target.closest('button[data-customer-open]');
        if (!button) return;
        openCustomerCard(button.getAttribute('data-customer-open'));
      });
    }
    var refresh = document.getElementById('customer-refresh');
    if (refresh) refresh.addEventListener('click', function () { loadAdminCustomers(true); });
    var close = document.getElementById('customer-close');
    if (close) close.addEventListener('click', closeCustomerCard);
    var filter = document.getElementById('customer-status-filter');
    if (filter) {
      filter.addEventListener('change', function () {
        customerFilterStatus = CUSTOMER_FILTER_STATUSES.indexOf(filter.value) === -1 ? '' : filter.value;
        renderAdminCustomers();
      });
    }
    var search = document.getElementById('customer-search');
    if (search) {
      search.addEventListener('input', function () {
        customerFilterText = search.value || '';
        renderAdminCustomers();
      });
    }
    var reveal = document.getElementById('customer-reveal');
    if (reveal) reveal.addEventListener('click', revealCustomerEmail);
    var suspend = document.getElementById('customer-suspend');
    if (suspend) suspend.addEventListener('click', function () { changeCustomerStatus('suspended'); });
    var activate = document.getElementById('customer-activate');
    if (activate) activate.addEventListener('click', function () { changeCustomerStatus('active'); });
  }

  /* Phase F5 — the Owner's activity report. GET /api/admin/audit has answered since the first security round and no
     screen ever read it, so the trail every panel wrote stayed unreachable. Nothing here is a new fact: one read, no
     write, no second log. Three rules carry the panel.
     First, it is read-only in the strongest sense a client can offer. The panel sends one GET and holds no control that
     posts, so a report cannot drift into a mutation surface later by accretion.
     Second, a row is rendered only if it is shaped like an event, and an event the panel has no label for is still
     shown — named by its raw action — because silently dropping a recorded act from the Owner's own trail would be
     worse than displaying one unfamiliar string.
     Third, the window is stated. The read is bounded by the server, and the panel says «آخرین N رخداد» plus whether the
     server reported the trail was cut off, so a short list is never mistaken for the whole history of the shop.
     Fourth, the trail has two halves and the report shows both. The panel's own acts live in `audit_log`; the acts an
     account performed on itself live in `customer_audit_logs`, from migration 0007, under a separate vocabulary. They
     share the customer area, so a merged list without a source on every row would let «the customer signed in» read as
     something the Owner did. One endpoint, one window, one source tag — not a third trail to keep in step. */
  var AUDIT_AREA_LABELS = {
    admin: 'مدیریت و امنیت', product: 'آثار هنری', page: 'صفحات حقوقی', settings: 'تنظیمات',
    content: 'محتوای سایت', site_mode: 'وضعیت سایت', ops: 'کلیدهای عملیاتی', gateway: 'درگاه پرداخت',
    entry: 'شرکت‌کنندگان', terms: 'قوانین و شرایط', auction: 'مزایده', fulfilment: 'تحویل سفارش',
    customer: 'مشتریان', studio: 'استودیو', media: 'کتابخانهٔ تصویرها', group: 'مجموعه‌ها و دسته‌ها'
  };
  var AUDIT_TYPE_LABELS = {
    admin: 'حساب مدیر', product: 'اثر', page: 'صفحه', settings: 'تنظیمات', gateway: 'درگاه', entry: 'شرکت‌کننده',
    session: 'نشست', terms: 'قوانین', auction: 'مزایده', fulfilment: 'سفارش تحویل', customer: 'حساب مشتری',
    studio: 'صفحهٔ استودیو', media: 'تصویر', group: 'مجموعه'
  };
  var AUDIT_ACTION_LABELS = {
    'admin.setup': 'راه‌اندازی پنل', 'admin.login': 'ورود مدیر', 'admin.logout': 'خروج مدیر',
    'admin.password.change': 'تغییر گذرواژهٔ مدیر', 'admin.password.local_recovery': 'بازیابی گذرواژه در محیط محلی',
    'admin.totp.start': 'آغاز راه‌اندازی تأیید دومرحله‌ای', 'admin.totp.change': 'تغییر کلید تأیید دومرحله‌ای',
    'admin.recovery.regenerate': 'ساخت دوبارهٔ کدهای بازیابی', 'admin.session.logout_all': 'خروج از همهٔ نشست‌ها',
    'admin.security.failed': 'تلاش احراز ناموفق', 'admin.security.throttled': 'محدودکردن تلاش‌های ورود',
    'product.create': 'ثبت اثر تازه', 'product.update': 'ویرایش اثر', 'product.hide': 'پنهان‌کردن اثر',
    'product.delete': 'حذف اثر',
    'page.update': 'به‌روزرسانی صفحهٔ حقوقی', 'settings.update': 'تغییر تنظیمات سایت',
    'settings.restore': 'بازگرداندن تنظیمات سایت به نسخهٔ پیشین',
    'content.update': 'ذخیرهٔ محتوای فارسی یا انگلیسی', 'site_mode.update': 'تغییر وضعیت سایت',
    'ops.update': 'تغییر کلید عملیاتی', 'gateway.update': 'تغییر درگاه پرداخت',
    'entry.status.update': 'تغییر وضعیت شرکت‌کننده', 'entry.delete': 'حذف شرکت‌کننده',
    'terms.draft.update': 'ویرایش پیش‌نویس قوانین', 'terms.publish': 'انتشار نسخهٔ قوانین',
    'terms.restore': 'بازگرداندن نسخهٔ قوانین',
    'auction.tariff.publish': 'انتشار تعرفهٔ مزایده', 'auction.tariff.retire': 'بازنشسته‌کردن تعرفه',
    'auction.lot.configure': 'آماده‌سازی اثر برای مزایده', 'auction.lot.open': 'بازکردن مزایده',
    'auction.lot.close': 'بستن مزایده', 'auction.decision.record': 'ثبت تصمیم مالک',
    'auction.settlement.compute': 'محاسبهٔ تسویه', 'auction.settlement.reconcile': 'تطبیق تسویه',
    'auction.capture.record': 'ثبت دریافت مبلغ', 'auction.deposit.credit': 'ثبت اعتبار بیعانه',
    'auction.refund.record': 'ثبت بازپرداخت', 'auction.join': 'شرکت در مزایده', 'auction.bid': 'ثبت پیشنهاد',
    'auction.participant.reveal': 'خواندن نشانی کامل شرکت‌کننده', 'auction.attempt.begin': 'آغاز تلاش ثبت پرداخت',
    'auction.attempt.resolve': 'بستن تلاش ثبت پرداخت',
    'fulfilment.order.create': 'ساخت سفارش تحویل', 'fulfilment.order.prepare': 'آماده‌سازی سفارش',
    'fulfilment.order.ship': 'ارسال سفارش', 'fulfilment.order.deliver': 'تحویل سفارش',
    'fulfilment.order.cancel': 'لغو سفارش', 'fulfilment.delivery.save': 'ثبت اطلاعات تحویل',
    'fulfilment.delivery.erase': 'انحای اطلاعات تحویل',
    'fulfilment.tracking.update': 'اصلاح مرجع حمل',
    'customer.status.update': 'تغییر وضعیت حساب مشتری', 'customer.email.reveal': 'خواندن نشانی کامل مشتری',
    'customer.register': 'ثبت‌نام حساب مشتری', 'customer.register.duplicate': 'تلاش ثبت‌نام با نشانی تکراری',
    'customer.login': 'ورود مشتری', 'customer.login.failed': 'تلاش ورود ناموفق مشتری',
    'customer.logout': 'خروج مشتری', 'customer.session.logout_all': 'خروج مشتری از همهٔ نشست‌های خودش',
    'customer.session.revoke': 'ابطال یک نشست مشتری', 'customer.verify_email.request': 'درخواست تأیید نشانی ایمیل',
    'customer.verify_email': 'تأیید نشانی ایمیل', 'customer.password.forgot': 'درخواست بازیابی گذرواژه',
    'customer.password.reset': 'بازنشانی گذرواژه',
    'studio.page.create': 'ساخت صفحهٔ استودیو', 'studio.page.update': 'ذخیرهٔ پیش‌نویس صفحه',
    'studio.page.publish': 'انتشار صفحه', 'studio.page.unpublish': 'لغو انتشار صفحه',
    'studio.page.status': 'تغییر وضعیت صفحه', 'studio.page.restore': 'بازگردانی نسخهٔ صفحه',
    'studio.page.delete': 'حذف صفحه',
    'media.import': 'ثبت تصویر در کتابخانه', 'media.update': 'ویرایش مشخصات تصویر', 'media.delete': 'حذف تصویر',
    'media.attach': 'وصل‌کردن تصویر به اثر', 'media.detach': 'جداکردن تصویر از اثر',
    'group.create': 'ساخت مجموعه یا دسته', 'group.update': 'ویرایش مجموعه یا دسته',
    'group.publish': 'انتشار مجموعه', 'group.unpublish': 'لغو انتشار مجموعه',
    'group.works': 'تغییر آثار عضو', 'group.delete': 'حذف مجموعه یا دسته'
  };
  var REPORT_ERROR_SENTENCES = [
    ['Authentication required', 'برای خواندن تاریخچه، نشست مدیریتی لازم است.'],
    ['Not found', 'این سرور مسیر تاریخچهٔ فعالیت را ندارد؛ گزارش‌ها به نسخهٔ تازه‌تری از Worker نیاز دارند.']
  ];
  // Which of the two tables an event came from is the difference between «I did this» and «the account holder did
  // this», and both share the customer area. The route tags every row, so the panel never has to guess.
  var AUDIT_SOURCE_LABELS = { panel: 'اقدام در پنل', account: 'اقدام از سمت حساب' };
  var auditEvents = null;
  var auditReadFailed = false;
  var auditLimit = 0;
  var auditTruncated = false;
  var auditRejected = 0;
  var auditAccountAvailable = true;
  var auditFilterArea = '';
  var auditFilterSource = '';
  var auditFilterText = '';

  function setReportStatus(id, text, isError) {
    var node = document.getElementById(id);
    if (!node) return;
    node.textContent = text;
    node.classList.toggle('is-error', isError === true);
  }

  function reportNumber(value) { return new Intl.NumberFormat('fa-IR').format(Number(value) || 0); }

  function reportErrorText(error, fallback) {
    var raw = error && error.message ? String(error.message) : '';
    for (var index = 0; index < REPORT_ERROR_SENTENCES.length; index += 1) {
      if (raw.indexOf(REPORT_ERROR_SENTENCES[index][0]) === 0) return REPORT_ERROR_SENTENCES[index][1];
    }
    return raw || fallback;
  }

  function auditAreaOf(action) {
    var dot = String(action || '').indexOf('.');
    return dot > 0 ? String(action).slice(0, dot) : '';
  }

  function auditAreaLabel(area) { return AUDIT_AREA_LABELS[area] || area || '—'; }

  function auditTypeLabel(type) { return AUDIT_TYPE_LABELS[type] || String(type || ''); }

  // Shape checks, not trust: the time has to be a real instant or the row cannot be placed in a timeline, and an action
  // has to exist or there is nothing to name. entity_id may be null — the writer allows an event with no subject.
  function isAuditEvent(row) {
    return !!row && typeof row === 'object' && typeof row.action === 'string' && row.action.length > 0
      && typeof row.created_at === 'number' && isFinite(row.created_at)
      && (row.entity_id == null || typeof row.entity_id === 'string');
  }

  function visibleAuditEvents() {
    if (!Array.isArray(auditEvents)) return [];
    var needle = auditFilterText.trim().toLowerCase();
    return auditEvents.filter(function (row) {
      if (auditFilterArea && auditAreaOf(row.action) !== auditFilterArea) return false;
      if (auditFilterSource && auditSourceOf(row) !== auditFilterSource) return false;
      if (!needle) return true;
      var haystack = [row.action, AUDIT_ACTION_LABELS[row.action] || '', auditAreaLabel(auditAreaOf(row.action)),
        auditTypeLabel(row.entity_type), row.entity_id || '', auditSourceLabel(row)].join(' ').toLowerCase();
      return haystack.indexOf(needle) !== -1;
    });
  }

  function auditSourceOf(row) { return row && (row.source === 'account' || row.source === 'panel') ? row.source : 'panel'; }

  function auditSourceLabel(row) { return AUDIT_SOURCE_LABELS[auditSourceOf(row)]; }

  // The filter offers only the areas inside the window that was actually read, so choosing one never lands on an empty
  // list for a reason the screen cannot explain.
  function renderAuditAreas() {
    var select = document.getElementById('report-area');
    if (!select) return;
    var counts = {};
    (auditEvents || []).forEach(function (row) {
      var area = auditAreaOf(row.action);
      counts[area] = (counts[area] || 0) + 1;
    });
    var areas = Object.keys(counts).sort(function (a, b) {
      if (counts[b] !== counts[a]) return counts[b] - counts[a];
      return auditAreaLabel(a).localeCompare(auditAreaLabel(b), 'fa');
    });
    while (select.options.length > 1) select.remove(1);
    areas.forEach(function (area) {
      var option = document.createElement('option');
      option.value = area;
      option.textContent = auditAreaLabel(area) + ' (' + reportNumber(counts[area]) + ')';
      select.appendChild(option);
    });
    if (areas.indexOf(auditFilterArea) === -1) auditFilterArea = '';
    select.value = auditFilterArea;
  }

  function renderAuditTally(rows) {
    var list = document.getElementById('report-tally');
    if (!list) return;
    while (list.firstChild) list.removeChild(list.firstChild);
    var counts = {};
    rows.forEach(function (row) {
      var area = auditAreaOf(row.action);
      counts[area] = (counts[area] || 0) + 1;
    });
    Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; }).forEach(function (area) {
      var li = document.createElement('li');
      var name = document.createElement('strong');
      name.textContent = auditAreaLabel(area);
      var count = document.createElement('span');
      count.textContent = reportNumber(counts[area]) + ' رخداد';
      li.appendChild(name);
      li.appendChild(count);
      if (!AUDIT_AREA_LABELS[area]) {
        var token = document.createElement('code');
        token.setAttribute('dir', 'ltr');
        token.textContent = area || '(بی‌حوزه)';
        li.appendChild(token);
      }
      list.appendChild(li);
    });
  }

  function renderAuditReport() {
    var wrap = document.getElementById('report-table-wrap');
    var body = document.getElementById('report-rows');
    var empty = document.getElementById('report-empty');
    if (!wrap || !body) return;
    if (!Array.isArray(auditEvents)) {
      wrap.hidden = true;
      // Same rule the customer list learned in the browser: hiding the wrapper is not enough, because the old rows would
      // still sit in the document and reappear if anything un-hid it.
      while (body.firstChild) body.removeChild(body.firstChild);
      if (empty) {
        empty.hidden = false;
        setReportStatus('report-empty-title', auditReadFailed ? 'تاریخچه خوانده نشد' : 'در حال خواندن…', auditReadFailed);
        setReportStatus('report-empty-note', auditReadFailed
          ? 'پاسخ سرور معتبر نبود. دوباره تازه‌سازی کنید.'
          : 'تاریخچهٔ فعالیت هنوز خوانده نشده است.', auditReadFailed);
      }
      renderAuditTally([]);
      return;
    }
    var rows = visibleAuditEvents();
    wrap.hidden = rows.length === 0;
    if (empty) {
      empty.hidden = rows.length !== 0;
      if (rows.length === 0) {
        if (auditEvents.length === 0 && auditRejected > 0) {
          setReportStatus('report-empty-title', 'هیچ رخدادی قابل نمایش نبود', true);
          setReportStatus('report-empty-note', reportNumber(auditRejected)
            + ' رکورد از سرور رسید که هیچ‌کدام شکل یک رخداد را نداشت.', true);
        } else if (auditEvents.length === 0) {
          setReportStatus('report-empty-title', auditAccountAvailable ? 'رخدادی ثبت نشده است' : 'تاریخچهٔ پنل خالی است', false);
          setReportStatus('report-empty-note', auditAccountAvailable
            ? 'هنوز هیچ نوشتنی در این پایگاه‌داده در تاریخچه ثبت نشده است.'
            : 'هیچ رخدادی از پنل ثبت نشده و جدول تاریخچهٔ سمت حساب هم در این پایگاه‌داده نیست؛ این با «تاریخچه‌ای نداریم» یکی نیست.', false);
        } else {
          setReportStatus('report-empty-title', 'رخدادی با این فیلتر نیست', false);
          setReportStatus('report-empty-note', 'فیلتر حوزه یا واژهٔ جستجو را تغییر دهید؛ جستجو فقط در همان پنجرهٔ خوانده‌شده می‌چرخد.', false);
        }
      }
    }
    while (body.firstChild) body.removeChild(body.firstChild);
    rows.forEach(function (row) {
      var area = auditAreaOf(row.action);
      var label = AUDIT_ACTION_LABELS[row.action];
      var tr = document.createElement('tr');
      var timeCell = document.createElement('td');
      timeCell.textContent = formatAdminSessionTime(row.created_at);
      timeCell.setAttribute('dir', 'ltr');
      tr.appendChild(timeCell);
      var actionCell = document.createElement('td');
      var named = document.createElement('strong');
      named.textContent = label || row.action;
      actionCell.appendChild(named);
      var code = document.createElement('code');
      code.setAttribute('dir', 'ltr');
      code.className = 'report-action';
      code.textContent = row.action;
      actionCell.appendChild(code);
      if (!label) {
        var unknown = document.createElement('span');
        unknown.className = 'report-unknown';
        unknown.textContent = 'این رخداد در فهرست برچسب‌های پنل نیست؛ همان رشتهٔ ثبت‌شده نمایش داده می‌شود.';
        actionCell.appendChild(unknown);
      }
      tr.appendChild(actionCell);
      var areaCell = document.createElement('td');
      areaCell.textContent = auditAreaLabel(area);
      areaCell.setAttribute('dir', 'auto');
      var subject = auditTypeLabel(row.entity_type);
      if (subject) {
        var kind = document.createElement('small');
        kind.textContent = 'موضوع: ' + subject;
        areaCell.appendChild(kind);
      }
      // Only the account side is marked. A badge on every row would be noise, and the line under the table states the
      // convention the silence depends on.
      if (auditSourceOf(row) === 'account') {
        var from = document.createElement('small');
        from.className = 'report-source';
        from.textContent = AUDIT_SOURCE_LABELS.account;
        areaCell.appendChild(from);
      }
      tr.appendChild(areaCell);
      var idCell = document.createElement('td');
      if (row.entity_id) {
        var token = document.createElement('code');
        token.setAttribute('dir', 'ltr');
        token.textContent = row.entity_id;
        idCell.appendChild(token);
      } else {
        idCell.textContent = '—';
      }
      tr.appendChild(idCell);
      body.appendChild(tr);
    });
    renderAuditAreas();
    renderAuditTally(auditEvents);
    setReportStatus('report-summary', reportNumber(rows.length) + ' رخداد'
      + (rows.length === auditEvents.length ? '' : ' از ' + reportNumber(auditEvents.length)), false);
    var fromAccount = 0;
    auditEvents.forEach(function (row) { if (auditSourceOf(row) === 'account') fromAccount += 1; });
    var parts = [];
    if (auditEvents.length === 0) {
      parts.push(auditAccountAvailable
        ? 'تاریخچهٔ فعالیت این پایگاه‌داده خالی است.'
        : 'در این پنجره رخدادی نیست، و تاریخچهٔ سمت حساب هم در این پایگاه‌داده وجود ندارد.');
    } else {
      parts.push('آخرین ' + reportNumber(auditEvents.length) + ' رخداد خوانده شد'
        + (auditTruncated ? '؛ کران سرور ' + reportNumber(auditLimit) + ' رخداد است و کهنه‌تر از آن در این پنجره نیست.' : '.'));
      parts.push('از این شمار ' + reportNumber(auditEvents.length - fromAccount) + ' در همین پنل انجام شده و '
        + reportNumber(fromAccount) + ' از سمت حساب مشتری؛ رخدادی که علامت منبع ندارد پنلی است.');
    }
    if (!auditAccountAvailable && auditEvents.length > 0) {
      parts.push('تاریخچهٔ سمت حساب در این پایگاه‌داده نیست، پس هیچ رخداد مشتری در این فهرست نمی‌آید.');
    }
    if (auditRejected > 0) parts.push(reportNumber(auditRejected) + ' رکورد بدون شکل معتبر نادیده گرفته شد.');
    if (!auditReadFailed) setReportStatus('report-status', parts.join(' '), false);
  }

  function loadAdminReports(force) {
    if (auditEvents && !force) {
      renderAuditReport();
      return Promise.resolve(null);
    }
    setReportStatus('report-status', 'در حال خواندن رخدادها…', false);
    return api('/api/admin/audit').then(function (data) {
      var found = data && Array.isArray(data.events) ? data.events : null;
      auditReadFailed = found === null;
      if (found === null) {
        auditEvents = null;
        auditRejected = 0;
        renderAuditReport();
        setReportStatus('report-status', 'پاسخ سرور شکل تاریخچه را نداشت؛ دوباره تازه‌سازی کنید.', true);
        return null;
      }
      auditLimit = Number(data.limit) || found.length;
      auditTruncated = data.truncated === true;
      auditAccountAvailable = data.accountAvailable !== false;
      var rows = [];
      auditRejected = 0;
      found.forEach(function (row) {
        if (isAuditEvent(row)) rows.push(row); else auditRejected += 1;
      });
      auditEvents = rows;
      renderAuditReport();
      return null;
    }).catch(function (error) {
      auditEvents = null;
      auditReadFailed = true;
      auditRejected = 0;
      renderAuditReport();
      setReportStatus('report-status', reportErrorText(error, 'تاریخچهٔ فعالیت خوانده نشد.'), true);
      return null;
    });
  }

  function initializeAdminReportsPanel() {
    var refresh = document.getElementById('report-refresh');
    if (refresh) refresh.addEventListener('click', function () { loadAdminReports(true); });
    var search = document.getElementById('report-search');
    if (search) {
      search.addEventListener('input', function () {
        auditFilterText = search.value || '';
        renderAuditReport();
      });
    }
    var area = document.getElementById('report-area');
    if (area) {
      area.addEventListener('change', function () {
        auditFilterArea = area.value || '';
        renderAuditReport();
      });
    }
    var source = document.getElementById('report-source');
    if (source) {
      source.addEventListener('change', function () {
        auditFilterSource = source.value === 'account' || source.value === 'panel' ? source.value : '';
        renderAuditReport();
      });
    }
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
    'ops-disabled': 'کلید عملیاتی حساب مشتری خاموش است؛ صندوق بررسی نشد و هیچ پیامی ارسال نشد',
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
      // The consent target is the only published-version fact this note may state: while terms_versions is empty the
      // shipped file is reachable from no public path at all, so the note must not promise a page that answers 404.
      note.textContent = !storageAvailable
        ? (state.storage.error || 'دادهٔ نسخه‌ها در دسترس نیست') + ' تا این مهاجرت اعمال نشود، پیش‌نویس را می‌توانید ذخیره کنید ولی انتشار ممکن نیست.'
        : (state.consentTarget
          ? 'صفحهٔ /terms/ همین متن را نمایش می‌دهد و ثبت‌نام نسخهٔ ' + state.consentTarget + ' را به‌عنوان پذیرش ثبت می‌کند. ویرایش پیش‌نویس تا زمان انتشار روی آن تأثیری ندارد.'
          : 'تا اولین انتشار، صفحهٔ قوانین پاسخ ۴۰۴ می‌دهد و ثبت‌نام با خطای ۵۰۳ متوقف می‌شود؛ هیچ پذیرشی ثبت نمی‌شود، و متن فایل پیش‌نویس از هیچ مسیر عمومی نمایش داده نمی‌شود.');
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

  // The dashboard is a summary of surfaces that live elsewhere, so it reads the same endpoints those surfaces read and
  // stores no number of its own. Its loaders are shared, which is why opening the panel does not duplicate the request
  // the products or ops tab would make anyway.
  var adminStudioCountsCache = null;
  var adminStudioCountsRequest = null;
  var adminPendingOrdersCache = null;
  var adminPendingOrdersRequest = null;

  function isCount(value) {
    return Number.isSafeInteger(value) && value >= 0;
  }

  function fetchStudioCounts() {
    if (adminStudioCountsCache) return Promise.resolve(adminStudioCountsCache);
    if (adminStudioCountsRequest) return adminStudioCountsRequest;
    adminStudioCountsRequest = adminSessionReady.then(function () {
      return api('/api/admin/studio/counts');
    }).then(function (data) {
      if (!data || typeof data.available !== 'boolean') throw new Error('ساختار پاسخ شمارش استودیو معتبر نیست.');
      if (data.available && !(isCount(data.pages) && isCount(data.published) && isCount(data.drafts) && isCount(data.artworks))) {
        throw new Error('ساختار پاسخ شمارش استودیو معتبر نیست.');
      }
      adminStudioCountsCache = data;
      return data;
    }).then(function (counts) {
      adminStudioCountsRequest = null;
      return counts;
    }, function (error) {
      adminStudioCountsRequest = null;
      throw error;
    });
    return adminStudioCountsRequest;
  }

  function fetchPendingOrderCount() {
    if (adminPendingOrdersCache !== null) return Promise.resolve(adminPendingOrdersCache);
    if (adminPendingOrdersRequest) return adminPendingOrdersRequest;
    adminPendingOrdersRequest = adminSessionReady.then(function () {
      return api('/api/admin/orders?status=pending&limit=1');
    }).then(function (data) {
      var total = data && data.pagination && data.pagination.total;
      if (!isCount(total)) throw new Error('ساختار پاسخ سفارش‌ها معتبر نیست.');
      adminPendingOrdersCache = total;
      return total;
    }).then(function (total) {
      adminPendingOrdersRequest = null;
      return total;
    }, function (error) {
      adminPendingOrdersRequest = null;
      throw error;
    });
    return adminPendingOrdersRequest;
  }

  function setAdminConnection(state) {
    var label = document.getElementById('connection-state');
    var dot = document.getElementById('connection-dot');
    if (!label) return;
    if (state === 'reading') {
      label.textContent = 'در حال خواندن وضعیت…';
      if (dot) dot.classList.remove('is-off');
    } else if (state === 'online') {
      label.textContent = 'پاسخ از API گرفته شد';
      if (dot) dot.classList.remove('is-off');
    } else {
      label.textContent = 'هیچ خواندنی از سرور انجام نشد';
      if (dot) dot.classList.add('is-off');
    }
  }

  // The strip that answers "what is actually open right now". Every word in it comes from a server response, and a
  // source that failed says it failed rather than implying a switch is off because its value could not be read.
  function renderAdminGates(siteMode, ops, studio) {
    var line = document.getElementById('gate-line');
    var badgeText = document.getElementById('env-badge-text');
    var badge = document.getElementById('env-badge');
    if (badgeText) {
      badgeText.textContent = siteMode
        ? (siteMode.mode === 'coming_soon' ? 'عمومی: حالت به‌زودی' : 'عمومی: سایت کامل')
        : 'وضعیت محیط خوانده نشده';
    }
    if (badge) badge.classList.toggle('is-live', Boolean(siteMode && siteMode.mode === 'full_site'));
    if (!line) return;
    while (line.firstChild) line.removeChild(line.firstChild);
    var parts = [];
    parts.push(siteMode ? ('حالت سایت: ' + (siteMode.mode === 'coming_soon' ? 'به‌زودی' : 'سایت کامل')
      + (siteMode.stored ? '' : ' (مقدار ذخیره‌شده‌ای ندارد)')) : 'حالت سایت: خوانده نشد');
    if (siteMode && siteMode.mode === 'coming_soon') parts.push('فهرست عمومی بسته است');
    if (Array.isArray(ops)) {
      ops.forEach(function (row) {
        var label = OPS_LABELS[row.name] || row.name;
        parts.push(label + ': ' + (row.on ? 'روشن' : (row.envReady ? 'خاموش (کلید آماده است)' : 'خاموش (محیط آماده نیست)')));
      });
    } else {
      parts.push('کلیدهای عملیاتی: خوانده نشد');
    }
    if (studio && studio.available === false) parts.push('استودیو: جدول‌هایش در این پایگاه‌داده نیست');
    parts.forEach(function (text, index) {
      var chip = document.createElement('span');
      chip.className = 'gate-chip' + (/خوانده نشد|نیست$/.test(text) ? ' is-missing' : '');
      chip.textContent = text;
      line.appendChild(chip);
      if (index < parts.length - 1) line.appendChild(document.createTextNode(' '));
    });
  }

  function loadAdminDashboard() {
    var panel = document.getElementById('panel-dashboard');
    if (!panel) return Promise.resolve();
    if (adminDashboardLoaded) return Promise.resolve();
    if (adminDashboardRequest) return adminDashboardRequest;

    var productsValue = document.getElementById('stat-products');
    var entriesValue = document.getElementById('stat-entries');
    var paidValue = document.getElementById('stat-paid');
    var gatewayValue = document.getElementById('stat-gateway');
    var gatewayCard = gatewayValue && gatewayValue.closest('.stat-card');
    var gatewayNote = document.getElementById('stat-gateway-note');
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
    showUnavailable(gatewayValue, '—');
    showUnavailable(gatewayNote, 'وضعیت پیکربندی در دسترس نیست');
    var studioValues = {
      pages: document.getElementById('stat-studio-pages'),
      published: document.getElementById('stat-studio-published'),
      drafts: document.getElementById('stat-studio-drafts'),
      ordersPending: document.getElementById('stat-orders-pending')
    };
    Object.keys(studioValues).forEach(function (key) { showUnavailable(studioValues[key], '—'); });
    var gateLine = document.getElementById('gate-line');
    showUnavailable(gateLine, 'وضعیت درگاه‌ها خوانده نشده است.');
    setAdminConnection('reading');
    var requests = [
      fetchAdminSummary().then(function (value) { return { value: value }; }, function (error) { return { error: error }; }),
      loadAdminProducts().then(function () {
        return adminProductsCache ? { value: adminProductsCache } : { error: new Error('فهرست محصولات دریافت نشد.') };
      }, function (error) { return { error: error }; }),
      fetchAdminSettings().then(function (value) { return { value: value }; }, function (error) { return { error: error }; }),
      fetchAdminGateways().then(function (value) { return { value: value }; }, function (error) { return { error: error }; }),
      fetchStudioCounts().then(function (value) { return { value: value }; }, function (error) { return { error: error }; }),
      fetchPendingOrderCount().then(function (value) { return { value: value }; }, function (error) { return { error: error }; }),
      loadAdminSiteMode().then(function (value) { return { value: value }; }, function (error) { return { error: error }; }),
      loadAdminOps().then(function (value) { return { value: value }; }, function (error) { return { error: error }; })
    ];

    adminDashboardRequest = Promise.all(requests).then(function (results) {
      var summaryResult = results[0];
      var productsResult = results[1];
      var settingsResult = results[2];
      var gatewaysResult = results[3];
      var studioResult = results[4];
      var ordersResult = results[5];
      var siteModeResult = results[6];
      var opsResult = results[7];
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

      if (settingsResult.value && gatewaysResult.value && gatewayValue && gatewayNote) {
        var settings = settingsResult.value;
        var gateway = gatewaysResult.value.find(function (item) { return item && item.gatewayKey === settings.defaultGateway; });
        if (gateway) {
          gatewayValue.textContent = String(gateway.displayName || gateway.gatewayKey);
          var modeLabel = gateway.mode === 'test' ? 'آزمایشی' : (gateway.mode === 'live' ? 'واقعیِ ثبت‌شده' : 'نامشخص');
          gatewayNote.textContent = 'وضعیت پیکربندی: ' + (gateway.enabled ? 'فعال' : 'غیرفعال') + '؛ حالت ' + modeLabel + ' (عملیاتی بودن پرداخت تأیید نمی‌شود)';
        } else {
          gatewayValue.textContent = String(settings.defaultGateway || '—');
          gatewayNote.textContent = 'جزئیات پیکربندی در دسترس نیست؛ وضعیت پرداخت عملیاتی تأیید نمی‌شود.';
        }
      }

      if (studioResult.value && studioValues.pages && studioValues.published && studioValues.drafts) {
        if (studioResult.value.available) {
          studioValues.pages.textContent = numberFormat.format(studioResult.value.pages);
          studioValues.published.textContent = numberFormat.format(studioResult.value.published);
          studioValues.drafts.textContent = numberFormat.format(studioResult.value.drafts);
        } else {
          studioValues.pages.textContent = '—';
          studioValues.published.textContent = '—';
          studioValues.drafts.textContent = '—';
          var studioNote = document.getElementById('studio-unavailable-note');
          if (studioNote) studioNote.textContent = 'migration استودیو در این پایگاه‌داده اجرا نشده است.';
        }
      }
      if (studioValues.ordersPending) {
        // A genuine zero is an empty queue; a failed read has no value at all. Truthiness drew the first as the second.
        studioValues.ordersPending.textContent = isCount(ordersResult.value) ? numberFormat.format(ordersResult.value) : '—';
      }
      renderAdminGates(siteModeResult.value, opsResult.value, studioResult.value);
      if (syncNote) {
        syncNote.textContent = results.slice(0, 4).every(function (result) { return Boolean(result.value); })
          ? 'وضعیت همگام‌سازی: آخرین خواندن موفق از سرور'
          : 'وضعیت همگام‌سازی: چند شمارش از سرور خوانده نشد';
      }
      setAdminConnection(results.some(function (result) { return Boolean(result.value); }) ? 'online' : 'offline');

      adminDashboardLoaded = results.slice(0, 4).every(function (result) { return Boolean(result.value); });
      adminDashboardRequest = null;
    }, function () {
      adminDashboardRequest = null;
    });
    return adminDashboardRequest;
  }

  // ---- Studio (Phase D) -------------------------------------------------------------
  // One state object for the builder, because unlike the other tabs this one holds a document the owner is editing:
  // `doc` is the working copy and `saved` is the exact text that was last accepted by the server. The difference
  // between them is what "ذخیره‌نشده" means, and it is the only honest way to decide when to warn about a conflict.
  var studioState = {
    schema: null,
    schemaRequest: null,
    schemaMax: 40,
    groups: null,
    slugPattern: '',
    reservedSlugs: null,
    createBusy: false,
    installed: true,
    pages: [],
    pagesFailed: false,
    works: null,
    worksRequest: null,
    worksFailed: false,
    shelvesFailed: false,
    pageId: null,
    requested: null,
    page: null,
    doc: null,
    saved: null,
    selected: null,
    busy: false,
    device: 'desktop',
    lang: 'fa',
    previewTimer: null,
    searchTimer: null,
    previewReady: false,
    previewMounted: null
  };
  var studioSequence = 0;

  function studioBlockId() {
    studioSequence = (studioSequence + 1) % 100000;
    return 'b' + Date.now().toString(36) + '-' + studioSequence.toString(36);
  }

  function setStudioStatus(message, isError) {
    var node = document.getElementById('studio-status');
    if (!node) return;
    node.textContent = message || '';
    node.classList.toggle('is-error', Boolean(isError));
  }

  function setStudioPagesStatus(message, isError) {
    var node = document.getElementById('studio-pages-status');
    if (!node) return;
    node.textContent = message || '';
    node.classList.toggle('is-error', Boolean(isError));
  }

  function studioFields(type) {
    var block = (studioState.schema || []).find(function (item) { return item.type === type; });
    return block ? block.fields : [];
  }

  function studioLabel(type) {
    var block = (studioState.schema || []).find(function (item) { return item.type === type; });
    return block ? block.label : type;
  }

  function loadStudioSchema() {
    if (studioState.schema) return Promise.resolve(studioState.schema);
    if (studioState.schemaRequest) return studioState.schemaRequest;
    studioState.schemaRequest = adminSessionReady.then(function () {
      return api('/api/admin/studio/schema');
    }).then(function (data) {
      if (!data || !Array.isArray(data.blocks) || !data.blocks.length) throw new Error('طرح بلوک‌ها از سرور خوانده نشد.');
      studioState.schema = data.blocks;
      studioState.groups = data.groups && typeof data.groups === 'object' ? data.groups : {};
      studioState.schemaMax = Number.isSafeInteger(data.maxBlocks) ? data.maxBlocks : 40;
      studioState.slugPattern = typeof data.slugPattern === 'string' ? data.slugPattern : '';
      studioState.reservedSlugs = Array.isArray(data.reservedSlugs) ? data.reservedSlugs.slice() : [];
      studioState.schemaRequest = null;
      return studioState.schema;
    }, function (error) {
      studioState.schemaRequest = null;
      throw error;
    });
    return studioState.schemaRequest;
  }

  // The picker reads the catalog through the endpoint the products panel already uses, so the builder and the catalog
  // cannot disagree about which works exist. Only the fields a page can name are kept; prices, fees and auction dates
  // never enter the builder's state, because a page block has no business holding them.
  function loadStudioWorks() {
    if (studioState.works) return Promise.resolve(studioState.works);
    if (studioState.worksRequest) return studioState.worksRequest;
    studioState.worksRequest = adminSessionReady.then(function () {
      return api('/api/admin/products');
    }).then(function (data) {
      if (!data || !Array.isArray(data.products)) throw new Error('فهرست آثار خوانده نشد.');
      studioState.works = data.products.map(function (product) {
        return {
          slug: product.slug,
          fa: (product.translations && product.translations.fa && product.translations.fa.title) || product.title || '',
          en: (product.translations && product.translations.en && product.translations.en.title) || '',
          artworkKey: product.artworkKey || '',
          status: product.status || '',
          hidden: product.hidden === true
        };
      });
      studioState.worksFailed = false;
      studioState.worksRequest = null;
      return studioState.works;
    }, function (error) {
      studioState.works = null;
      studioState.worksFailed = true;
      studioState.worksRequest = null;
      throw error;
    });
    return studioState.worksRequest;
  }

  // The picker is only honest once the catalog is in hand, so every path that shows the builder asks for it — the read
  // is cached, and a failure repaints the field with its own message instead of leaving a silent empty list.
  function ensureStudioWorks() {
    if (studioState.works) return Promise.resolve(studioState.works);
    return loadStudioWorks().then(function () { renderStudioInspector(); }, function () { renderStudioInspector(); });
  }

  // The shelf picker reads the group list the collections panel already holds rather than asking for its own copy — the
  // same reason the work picker reads the product cache. Two reads of one library would let the builder and the panel
  // disagree about which groups exist. It fires only when a block actually shows the field, so a page with no
  // collection block costs nothing.
  function ensureStudioShelves() {
    if (groupListRequest) {
      return groupListRequest.then(function (groups) {
        studioState.shelvesFailed = groups === null;
        renderStudioInspector();
        return groups;
      });
    }
    return loadAdminGroups(false).then(function (groups) {
      studioState.shelvesFailed = groups === null;
      renderStudioInspector();
      return groups;
    }, function () {
      studioState.shelvesFailed = true;
      renderStudioInspector();
      return null;
    });
  }

  function studioWorkspace(visible) {
    var workspace = document.getElementById('studio-workspace');
    var empty = document.getElementById('studio-no-page');
    if (workspace) workspace.hidden = !visible;
    if (empty) empty.hidden = visible;
  }

  // `keepStatus` exists because a refresh after a write must not erase the message that write just produced. Without
  // it, «وضعیت به … تغییر کرد» vanished the moment the list came back, which left the owner with no confirmation that
  // the action they confirmed actually happened.
  function loadAdminStudioPages(options) {
    var keepStatus = !!(options && options.keepStatus);
    var surface = document.getElementById('studio-pages-surface');
    var unavailable = document.getElementById('studio-unavailable');
    var count = document.getElementById('studio-page-count');
    if (!surface) return Promise.resolve();
    if (count) count.textContent = 'در حال خواندن…';
    return Promise.all([
      adminSessionReady.then(function () {
        var status = document.getElementById('studio-page-filter');
        var query = document.getElementById('studio-page-search');
        // Phase F1 lists both kinds in one table. An artwork page was unreachable here before: it could be created
        // through the form and edited by id, but the list asked for kind=page, so the owner had no way to find the
        // page that carries a work's own text.
        var params = '?kind=all';
        if (status && status.value) params += '&status=' + encodeURIComponent(status.value);
        if (query && query.value.trim()) params += '&q=' + encodeURIComponent(query.value.trim());
        return api('/api/admin/studio/pages' + params);
      }).then(function (data) {
        if (!data || !Array.isArray(data.pages)) throw new Error('فهرست صفحات معتبر نیست.');
        studioState.pages = data.pages;
        studioState.pagesFailed = false;
        return { ok: true };
      }, function (error) {
        studioState.pages = [];
        studioState.pagesFailed = true;
        return { error: error };
      }),
      fetchStudioCounts().then(function (value) { return { value: value }; }, function () { return { value: null }; })
    ]).then(function (results) {
      var missing = results[1].value && results[1].value.available === false;
      studioState.installed = !missing;
      if (unavailable) unavailable.hidden = !missing;
      if (surface) surface.hidden = Boolean(missing);
      // With no studio tables there is nothing to create against, so the entry point is switched off rather than left
      // to fail with a server error after the owner has filled a form in.
      var createButton = document.getElementById('studio-new-page');
      if (createButton) createButton.disabled = Boolean(missing);
      var createCard = document.getElementById('studio-create-card');
      if (createCard && missing) createCard.hidden = true;
      var metaCard = document.getElementById('studio-meta-card');
      if (missing) {
        var note = document.getElementById('studio-unavailable-note');
        if (note) note.textContent = 'جدول‌های استودیو در این پایگاه‌داده نیست؛ این به آن معنا نیست که صفحه‌ای ساخته‌اید و ندید‌ه‌اید.';
        if (metaCard) metaCard.hidden = true;
        if (count) count.textContent = 'استودیو نصب نیست';
        return;
      }
      if (results[0].error) {
        if (count) count.textContent = 'فهرست خوانده نشد';
        if (!keepStatus) setStudioPagesStatus(results[0].error.message || 'فهرست صفحات خوانده نشد.', true);
      } else {
        if (count) count.textContent = studioState.pages.length + ' صفحه';
        if (!keepStatus) setStudioPagesStatus('');
      }
      renderStudioPageRows();
      fillStudioPageSelect();
    });
  }

  function studioStatusLabel(status) {
    return { draft: 'پیش‌نویس', ready: 'آمادهٔ انتشار', published: 'منتشرشده', disabled: 'از کار افتاده' }[status] || status;
  }

  // A row has one line under the name it shows, so it states the English title when there is one and which side is
  // missing when there is not. Saying 'بی‌تیتر' for a page that merely lacks an English name told the owner the page
  // had no title at all, which is the opposite of what the registry knows.
  function studioTitleLine(page) {
    var title = page.title && typeof page.title === 'object' ? page.title : {};
    var fa = String(title.fa || '').trim();
    var en = String(title.en || '').trim();
    if (fa && en) return en;
    if (fa) return 'بدون تیتر انگلیسی';
    if (en) return en + ' — بدون تیتر فارسی';
    return 'بی‌تیتر';
  }

  function renderStudioPageRows() {
    var body = document.getElementById('studio-page-rows');
    var empty = document.getElementById('studio-pages-empty');
    if (!body) return;
    while (body.firstChild) body.removeChild(body.firstChild);
    if (!studioState.pages.length) {
      // A failed read is reported by the status line above, not by an empty-state that claims there is nothing to edit.
      if (empty) {
        empty.hidden = studioState.pagesFailed === true;
        var title = empty.querySelector('strong');
        var note = empty.querySelector('p');
        if (title) title.textContent = 'صفحه‌ای نیست';
        if (note) note.textContent = 'برای شروع، یک صفحهٔ تازه بسازید.';
      }
      return;
    }
    if (empty) empty.hidden = true;
    studioState.pages.forEach(function (page) {
      var row = document.createElement('tr');

      var nameCell = document.createElement('td');
      var nameStrong = document.createElement('strong');
      nameStrong.textContent = page.title.fa || page.title.en || page.slug;
      var nameSmall = document.createElement('small');
      nameSmall.textContent = studioTitleLine(page);
      nameCell.appendChild(nameStrong);
      nameCell.appendChild(document.createElement('br'));
      nameCell.appendChild(nameSmall);
      row.appendChild(nameCell);

      var slugCell = document.createElement('td');
      slugCell.dir = 'ltr';
      slugCell.textContent = page.slug;
      row.appendChild(slugCell);

      var statusCell = document.createElement('td');
      var pill = document.createElement('span');
      pill.className = 'studio-pill is-' + page.status;
      pill.textContent = studioStatusLabel(page.status);
      statusCell.appendChild(pill);
      // Both kinds share the table now, so a row says which one it is. An artwork page is edited exactly like a page
      // but is the work's own document, and that difference has to be visible before the owner publishes it.
      if (page.kind === 'artwork') {
        var kindPill = document.createElement('span');
        kindPill.className = 'studio-pill studio-kind';
        kindPill.textContent = 'صفحهٔ اثر';
        statusCell.appendChild(kindPill);
      }
      row.appendChild(statusCell);

      var revisionCell = document.createElement('td');
      revisionCell.textContent = page.publishedRevision ? String(page.publishedRevision) : 'منتشر نشده';
      row.appendChild(revisionCell);

      var changedCell = document.createElement('td');
      // Three states, not two: never published, published and untouched since, and published then edited. A page whose
      // comparison could not be read says so instead of implying it matches the live version.
      if (!page.publishedRevision) {
        changedCell.textContent = 'منتشر نشده';
      } else if (page.hasUnpublishedChanges === true) {
        changedCell.textContent = 'ویرایش پس از انتشار';
      } else if (page.hasUnpublishedChanges === false) {
        changedCell.textContent = 'همان نسخهٔ زنده';
      } else {
        changedCell.textContent = 'خوانده نشد';
      }
      row.appendChild(changedCell);

      var editedCell = document.createElement('td');
      editedCell.textContent = page.updatedAt ? new Date(page.updatedAt).toLocaleString('fa-IR') : '—';
      row.appendChild(editedCell);

      var actionCell = document.createElement('td');
      var actions = document.createElement('div');
      actions.className = 'row-actions';
      var open = document.createElement('button');
      open.className = 'button button-subtle';
      open.type = 'button';
      open.textContent = 'باز کردن';
      open.dataset.studioAction = 'open';
      open.dataset.studioId = page.id;
      var meta = document.createElement('button');
      meta.className = 'button button-subtle';
      meta.type = 'button';
      meta.textContent = 'تنظیمات';
      meta.dataset.studioAction = 'meta';
      meta.dataset.studioId = page.id;
      var remove = document.createElement('button');
      remove.className = 'button button-danger-outline';
      remove.type = 'button';
      remove.textContent = 'حذف';
      remove.dataset.studioAction = 'delete';
      remove.dataset.studioId = page.id;
      remove.dataset.studioSlug = page.slug;
      actions.appendChild(open);
      actions.appendChild(meta);
      actions.appendChild(remove);
      actionCell.appendChild(actions);
      row.appendChild(actionCell);

      body.appendChild(row);
    });
  }

  function fillStudioPageSelect() {
    var select = document.getElementById('studio-page-select');
    if (!select) return;
    var previous = select.value;
    while (select.firstChild) select.removeChild(select.firstChild);
    studioState.pages.forEach(function (page) {
      var option = document.createElement('option');
      option.value = page.id;
      option.textContent = (page.title.fa || page.title.en || page.slug) + ' · ' + page.slug;
      select.appendChild(option);
    });
    if (studioState.pageId) select.value = studioState.pageId;
    else if (previous && studioState.pages.some(function (page) { return page.id === previous; })) select.value = previous;
  }

  function openStudioPage(id) {
    if (studioState.busy) return Promise.resolve();
    studioState.busy = true;
    setStudioStatus('در حال خواندن صفحه…', false);
    return adminSessionReady.then(function () {
      return api('/api/admin/studio/pages/' + encodeURIComponent(id));
    }).then(function (data) {
      if (!data || !data.page || !data.page.draftDoc) throw new Error('صفحه خوانده نشد.');
      studioState.busy = false;
      studioState.pageId = data.page.id;
      studioState.page = data.page;
      studioState.doc = { version: data.page.draftDoc.version || 1, blocks: JSON.parse(JSON.stringify(data.page.draftDoc.blocks || [])) };
      studioState.saved = JSON.stringify(studioState.doc);
      studioState.selected = studioState.doc.blocks.length ? studioState.doc.blocks[0].id : null;
      studioWorkspace(true);
      markStudioChanged();
      // The settings card is bound to studioState.page, so it has to be rewritten by every page load. Opening page B
      // over a card still showing page A would save A's titles and slug onto B on the next innocent «ذخیرهٔ تنظیمات».
      fillStudioMetaForm(data.page);
      studioFormMessage('');
      renderStudioPalette();
      renderStudioCanvas();
      renderStudioInspector();
      mountStudioPreview();
      // A frame already showing this page is not reloaded, so the document the panel just read has to be posted to it —
      // otherwise a restore or a re-open leaves the preview on the layout the owner was looking at before.
      pushStudioPreview();
      renderStudioRevisions(data.revisions || []);
      setStudioPagesStatus('');
      setStudioStatus('صفحه باز شد. تغییر تا ذخیره، عمومی نمی‌شود.', false);
      // Neither read can un-open a page that did open, so each reports its own failure where it belongs: the schema in
      // the status line, the catalog inside the field that needs it.
      return Promise.all([
        loadStudioSchema().then(null, function (error) {
          setStudioStatus('طرح بلوک‌ها از سرور خوانده نشد: ' + (error.message || 'خطا'), true);
        }),
        ensureStudioWorks()
      ]);
    }, function (error) {
      studioState.busy = false;
      setStudioStatus(error.message || 'صفحه باز نشد.', true);
      setStudioPagesStatus(error.message || 'صفحه باز نشد.', true);
    });
  }

  function renderStudioPalette() {
    var list = document.getElementById('studio-palette');
    if (!list || !studioState.schema) return;
    while (list.firstChild) list.removeChild(list.firstChild);
    studioState.schema.forEach(function (block) {
      var item = document.createElement('button');
      item.type = 'button';
      item.className = 'palette-item';
      item.dataset.studioAdd = block.type;
      item.setAttribute('aria-label', 'افزودن بلوک ' + block.label);
      var icon = document.createElement('span');
      icon.className = 'palette-icon';
      icon.setAttribute('aria-hidden', 'true');
      icon.textContent = block.icon || '▤';
      var label = document.createElement('span');
      label.className = 'palette-label';
      label.textContent = block.label;
      var group = document.createElement('span');
      group.className = 'palette-group';
      // The category name comes from the server contract, and an unmapped group is shown by its key rather than
      // dropped: a block nobody can categorise is worse than a label the owner has not seen in Persian yet.
      group.textContent = (studioState.groups && studioState.groups[block.group]) || block.group || '';
      item.appendChild(icon);
      item.appendChild(label);
      item.appendChild(group);
      list.appendChild(item);
    });
  }

  function studioPrimaryField(type) {
    var fields = studioFields(type);
    var preferred = fields.find(function (field) { return field.name === 'title'; });
    if (preferred) return preferred;
    return fields.find(function (field) { return field.kind === 'text'; }) || null;
  }

  function renderStudioCanvas() {
    var canvas = document.getElementById('studio-canvas');
    var emptyNote = document.getElementById('studio-canvas-empty');
    var note = document.getElementById('studio-canvas-note');
    if (!canvas) return;
    var blocks = studioState.doc ? studioState.doc.blocks : [];
    if (note) note.textContent = blocks.length + ' بلوک — سقف هر صفحه ' + studioState.schemaMax + ' بلوک است.';
    if (emptyNote) emptyNote.hidden = blocks.length > 0;
    while (canvas.firstChild) canvas.removeChild(canvas.firstChild);
    blocks.forEach(function (block, index) {
      var item = document.createElement('li');
      item.className = 'block-card' + (block.id === studioState.selected ? ' is-selected' : '');
      item.dataset.studioBlock = block.id;
      item.setAttribute('draggable', 'true');
      item.tabIndex = block.id === studioState.selected ? 0 : -1;
      item.setAttribute('role', 'button');
      item.setAttribute('aria-label', 'بلوک ' + (index + 1) + ': ' + studioLabel(block.type));

      var head = document.createElement('div');
      head.className = 'block-card-head';
      var order = document.createElement('span');
      order.className = 'block-order';
      order.textContent = String(index + 1);
      var type = document.createElement('span');
      type.className = 'block-type';
      type.textContent = studioLabel(block.type);
      head.appendChild(order);
      head.appendChild(type);
      item.appendChild(head);

      var primary = studioPrimaryField(block.type);
      if (primary) {
        var label = document.createElement('label');
        label.className = 'block-field';
        var caption = document.createElement('span');
        caption.textContent = primary.label + ' (فارسی)';
        var pair = studioTextPair(block.props[primary.name]);
        var input = document.createElement('input');
        input.type = 'text';
        input.className = 'block-text';
        input.maxLength = primary.max || 160;
        input.value = pair.fa;
        input.dataset.studioField = primary.name;
        input.dataset.studioBlockId = block.id;
        input.dataset.studioLang = 'fa';
        label.appendChild(caption);
        label.appendChild(input);
        item.appendChild(label);
        // The quick box is Persian, so an English-only field would look empty here while the page has copy. Saying so
        // on the card is what keeps the canvas from being a second, worse opinion about the same document.
        if (!pair.fa && pair.en) {
          var englishOnly = document.createElement('small');
          englishOnly.className = 'block-lang-note';
          englishOnly.textContent = 'فقط انگلیسی — در بازرسی هر دو زبان هست';
          item.appendChild(englishOnly);
        }
      }
      canvas.appendChild(item);
    });
  }

  // A choice is one of the values the shipped renderer switches on, so the owner picks it by name rather than guessing a
  // keyword: radios make the whole set visible at once, and the plate field draws the swatch it names, which is the only
  // honest way to answer "which image" without an image library the project does not have.
  function appendStudioChoices(row, block, field) {
    var group = document.createElement('div');
    var caption = document.createElement('span');
    caption.className = 'inspector-caption';
    caption.textContent = field.label;
    var labelId = 'studio-choice-' + block.id + '-' + field.name;
    caption.id = labelId;
    group.className = 'inspector-choices';
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-labelledby', labelId);
    var current = block.props[field.name] || field.default || '';
    var plates = field.name === 'artwork';
    if (plates) group.className += ' is-plates';
    (field.values || []).forEach(function (value) {
      var option = document.createElement('label');
      option.className = 'choice-option';
      var input = document.createElement('input');
      input.type = 'radio';
      input.name = labelId;
      input.value = value;
      input.checked = current === value;
      input.dataset.studioField = field.name;
      input.dataset.studioBlockId = block.id;
      input.dataset.studioKind = 'choice';
      option.appendChild(input);
      // The visible card is a sibling of the input, not its parent, so "selected" is drawn from the control's real
      // state by `input:checked ~ .choice-face`. A class the panel sets would go stale the moment a keyboard choice
      // changes the value, and a stale highlight on a design control is a lie about the document.
      var face = document.createElement('span');
      face.className = 'choice-face';
      if (plates) {
        var swatch = document.createElement('span');
        swatch.className = 'plate-swatch is-' + value;
        swatch.setAttribute('aria-hidden', 'true');
        face.appendChild(swatch);
      }
      var text = document.createElement('span');
      text.className = 'choice-label';
      text.textContent = studioChoiceLabel(field, value);
      face.appendChild(text);
      option.appendChild(face);
      group.appendChild(option);
    });
    row.appendChild(caption);
    row.appendChild(group);
  }

  function studioChoiceLabel(field, value) {
    var index = (field.values || []).indexOf(value);
    var labels = field.valueLabels || [];
    return index >= 0 && labels[index] ? labels[index] : value;
  }

  function studioWorkLimit(blockType, fieldName) {
    var field = studioFields(blockType).find(function (item) { return item.name === fieldName; });
    return field && Number.isSafeInteger(field.max) ? field.max : 12;
  }

  function studioWorkStatus(work) {
    var names = { open: 'فهرست‌شده', ended: 'پایان‌یافته', draft: 'پیش‌نویس', 'not-open': 'شروع نشده' };
    return (names[work.status] || work.status || 'بی‌وضعیت') + (work.hidden ? ' · پنهان' : '');
  }

  // The work field lists the catalog in the order the document stores it, and a slug the catalog no longer answers
  // stays visible as unknown. Dropping it silently would let a saved page hold something the owner never chose to keep.
  function appendStudioWorks(row, block, field) {
    var chosen = Array.isArray(block.props[field.name]) ? block.props[field.name] : [];
    var caption = document.createElement('span');
    caption.className = 'inspector-caption';
    caption.textContent = field.label;
    row.appendChild(caption);
    var wrap = document.createElement('div');
    wrap.className = 'inspector-works';
    var note = document.createElement('p');
    note.className = 'works-note';
    wrap.appendChild(note);
    if (studioState.works === null) {
      note.textContent = studioState.worksFailed
        ? 'فهرست آثار از سرور خوانده نشد؛ فعلاً نامک‌ها را دستی وارد کنید.'
        : 'در حال خواندن فهرست آثار…';
      appendStudioWorkText(wrap, block, field, chosen);
      row.appendChild(wrap);
      return;
    }
    if (!studioState.works.length) {
      note.textContent = 'هنوز هیچ اثری در فهرست نیست؛ می‌توانید نامک اثر را بعد از ساخت اثر انتخاب کنید.';
      appendStudioWorkText(wrap, block, field, chosen);
      row.appendChild(wrap);
      return;
    }
    var limit = studioWorkLimit(block.type, field.name);
    note.textContent = chosen.length + ' از ' + studioState.works.length + ' اثر انتخاب شده — سقف این بلوک ' + limit + ' است.';
    var ordered = chosen.map(function (slug) {
      return studioState.works.find(function (work) { return work.slug === slug; }) || null;
    }).filter(Boolean);
    ordered = ordered.concat(studioState.works.filter(function (work) { return chosen.indexOf(work.slug) === -1; }));
    ordered.forEach(function (work) {
      wrap.appendChild(studioWorkOption(field.name, block.id, work.slug, work.fa || work.en || work.slug,
        studioWorkStatus(work), work.artworkKey || 'art-orbit', chosen.indexOf(work.slug)));
    });
    chosen.filter(function (slug) {
      return !studioState.works.some(function (work) { return work.slug === slug; });
    }).forEach(function (slug) {
      var option = studioWorkOption(field.name, block.id, slug, slug, 'در فهرست آثار نیست', 'art-orbit', chosen.indexOf(slug));
      option.classList.add('is-unknown');
      wrap.appendChild(option);
    });
    row.appendChild(wrap);
  }

  function studioWorkOption(fieldName, blockId, slug, name, meta, plate, order) {
    var option = document.createElement('label');
    option.className = 'work-option';
    var input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = order >= 0;
    input.dataset.studioField = fieldName;
    input.dataset.studioBlockId = blockId;
    input.dataset.studioWork = slug;
    option.appendChild(input);
    var face = document.createElement('span');
    face.className = 'work-face';
    var swatch = document.createElement('span');
    swatch.className = 'plate-swatch is-' + plate;
    swatch.setAttribute('aria-hidden', 'true');
    var nameNode = document.createElement('span');
    nameNode.className = 'work-name';
    nameNode.textContent = name;
    var metaNode = document.createElement('span');
    metaNode.className = 'work-meta';
    metaNode.textContent = meta;
    face.appendChild(swatch);
    face.appendChild(nameNode);
    face.appendChild(metaNode);
    if (order >= 0) {
      var badge = document.createElement('span');
      badge.className = 'work-order';
      badge.textContent = String(order + 1);
      face.appendChild(badge);
    }
    option.appendChild(face);
    return option;
  }

  // The fallback stays when there is nothing to pick from, so a page can still name a work the owner intends to create.
  function appendStudioWorkText(wrap, block, field, chosen) {
    var label = document.createElement('label');
    label.className = 'work-fallback';
    var input = document.createElement('textarea');
    input.rows = 3;
    input.dir = 'ltr';
    input.value = chosen.join('\n');
    input.placeholder = 'یک نامک در هر خط';
    input.dataset.studioField = field.name;
    input.dataset.studioBlockId = block.id;
    input.dataset.studioKind = 'artworkRefs';
    label.appendChild(input);
    wrap.appendChild(label);
  }

  function toggleStudioWork(blockId, fieldName, slug, checked) {
    var block = studioState.doc.blocks.find(function (item) { return item.id === blockId; });
    if (!block) return;
    var list = (Array.isArray(block.props[fieldName]) ? block.props[fieldName] : [])
      .filter(function (item) { return item !== slug; });
    var limit = studioWorkLimit(block.type, fieldName);
    if (checked && list.length >= limit) {
      setStudioStatus('سقف این بلوک ' + limit + ' اثر است؛ پیش از افزودن، یکی را بردارید.', true);
      renderStudioInspector();
      return;
    }
    if (checked) list.push(slug);
    block.props[fieldName] = list;
    markStudioChanged();
    pushStudioPreview();
    renderStudioInspector();
    // The list repaints to move the order badges, so focus is handed back to the box the owner just pressed; without
    // this a keyboard user starts the tab order over on every toggle. Matched by iteration because a typed slug is not
    // guaranteed to be a legal selector.
    var inputs = document.querySelectorAll('#studio-inspector input[type="checkbox"]');
    for (var i = 0; i < inputs.length; i += 1) {
      if (inputs[i].dataset.studioWork === slug && inputs[i].dataset.studioBlockId === blockId) { inputs[i].focus(); break; }
    }
  }

  // A collection block connects to a group by name, and the names come from the same list the collections panel edits.
  // A radio set rather than a free-text box because the Owner should see which shelves exist and which are still
  // drafts; a shelf that is not published shows as such here instead of surprising them with an empty public page.
  function appendStudioGroup(row, block, field) {
    var caption = document.createElement('span');
    caption.className = 'inspector-caption';
    caption.textContent = field.label;
    row.appendChild(caption);
    var chosen = typeof block.props[field.name] === 'string' ? block.props[field.name] : '';
    var wrap = document.createElement('div');
    wrap.className = 'inspector-choices';
    var note = document.createElement('p');
    note.className = 'works-note';
    wrap.appendChild(note);
    if (!Array.isArray(groupList)) {
      if (groupList === null && !groupListRequest && !studioState.shelvesFailed) ensureStudioShelves();
      note.textContent = groupListRequest
        ? 'در حال خواندن مجموعه‌ها…'
        : studioState.shelvesFailed
          ? 'فهرست مجموعه‌ها خوانده نشد؛ اگر مهاجرت 0022_work_groups.sql اعمال نشده باشد، هیچ گروهی برای اتصال نیست.'
          : 'فهرست مجموعه‌ها خوانده نشد؛ فعلاً نامک گروه را دستی وارد کنید.';
      appendStudioGroupText(wrap, block, field, chosen);
      row.appendChild(wrap);
      return;
    }
    if (!groupList.length) {
      note.textContent = 'هنوز هیچ مجموعه یا دسته‌بندی‌ای ساخته نشده است؛ از پنل «مجموعه‌ها» بسازید و اینجا وصلش کنید.';
      appendStudioGroupText(wrap, block, field, chosen);
      row.appendChild(wrap);
      return;
    }
    var unknown = chosen && !groupList.some(function (group) { return group.slug === chosen; }) ? chosen : '';
    note.textContent = groupNumber(groupList.length) + ' گروه ثبت است'
      + (unknown ? ' — «' + unknown + '» در این فهرست نیست.' : '.')
      + ' اتصال، اثری را به گروه اضافه نمی‌کند؛ فقط همان آثار گروه را در این بخش نشان می‌دهد.';
    var labelId = 'studio-shelf-' + block.id;
    var set = document.createElement('div');
    set.className = 'inspector-choices';
    set.setAttribute('role', 'radiogroup');
    set.setAttribute('aria-labelledby', labelId);
    caption.id = labelId;
    if (unknown) set.appendChild(studioShelfOption(field.name, block.id, unknown, unknown, 'در فهرست گروه‌ها نیست', true));
    set.appendChild(studioShelfOption(field.name, block.id, '', 'بدون گروه', 'بخش فقط متن خود را نشان می‌دهد', !unknown && chosen === ''));
    groupList.forEach(function (group) {
      var meta = (groupKindLabels[group.kind] || 'گروه') + ' · ' + (groupStatusLabels[group.status] || 'نامشخص')
        + ' · ' + groupNumber(group.workCount) + ' اثر'
        + (Number(group.visibleCount) < Number(group.workCount) ? ' (' + groupNumber(group.visibleCount) + ' دیده می‌شود)' : '');
      set.appendChild(studioShelfOption(field.name, block.id, group.slug,
        (group.title && group.title.fa) || group.slug, meta, chosen === group.slug));
    });
    wrap.appendChild(set);
    row.appendChild(wrap);
  }

  function studioShelfOption(fieldName, blockId, value, name, meta, checked) {
    var option = document.createElement('label');
    option.className = 'choice-option';
    var input = document.createElement('input');
    input.type = 'radio';
    input.name = 'studio-shelf-' + blockId;
    input.value = value;
    input.checked = Boolean(checked);
    input.dataset.studioField = fieldName;
    input.dataset.studioBlockId = blockId;
    input.dataset.studioKind = 'groupRef';
    option.appendChild(input);
    var face = document.createElement('span');
    face.className = 'choice-face';
    var text = document.createElement('span');
    text.textContent = name;
    var detail = document.createElement('span');
    detail.className = 'work-meta';
    detail.textContent = meta;
    face.appendChild(text);
    face.appendChild(detail);
    option.appendChild(face);
    return option;
  }

  // The manual fallback, kept for the case the list cannot be read: the Owner may know the slug of a group that lives
  // in a store this panel could not query, and naming it here costs nothing the server would not also accept.
  function appendStudioGroupText(wrap, block, field, chosen) {
    var label = document.createElement('label');
    label.className = 'work-fallback';
    var input = document.createElement('input');
    input.type = 'text';
    input.dir = 'ltr';
    input.maxLength = 80;
    input.placeholder = 'نامک گروه، یا خالی';
    input.value = chosen;
    input.dataset.studioField = field.name;
    input.dataset.studioBlockId = block.id;
    input.dataset.studioKind = 'groupRef';
    label.appendChild(input);
    wrap.appendChild(label);
  }

  function renderStudioInspector() {
    var host = document.getElementById('studio-inspector');
    var note = document.getElementById('studio-inspector-note');
    if (!host) return;
    while (host.firstChild) host.removeChild(host.firstChild);
    var block = studioSelectedBlock();
    if (!block) {
      if (note) note.textContent = 'بلوکی انتخاب نشده است.';
      setStudioBlockControls(false);
      return;
    }
    if (note) note.textContent = studioLabel(block.type);
    studioFields(block.type).forEach(function (field) {
      var row = document.createElement('div');
      row.className = 'inspector-field';
      if (field.kind === 'choice') appendStudioChoices(row, block, field);
      else if (field.kind === 'artworkRefs') appendStudioWorks(row, block, field);
      else if (field.kind === 'groupRef') appendStudioGroup(row, block, field);
      else appendStudioText(row, block, field);
      host.appendChild(row);
    });
    setStudioBlockControls(true);
  }

  // The document shape of block copy is a language pair, and it is what the API answers with. A bare string is still
  // read as Persian rather than blanked: a page saved before this rule holds one, and an editor showing an empty box
  // over real stored text invites the Owner to retype what is already there.
  function studioTextPair(raw) {
    if (typeof raw === 'string') return { fa: raw, en: '' };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { fa: '', en: '' };
    return { fa: String(raw.fa || ''), en: String(raw.en || '') };
  }

  // fa first, because it is the default language of the site and the side a visitor reads when nothing is translated.
  var STUDIO_TEXT_LANGS = [['fa', 'فارسی', 'rtl'], ['en', 'English', 'ltr']];

  function appendStudioLanguages(row, block, field) {
    var caption = document.createElement('span');
    caption.className = 'inspector-caption';
    caption.textContent = field.label + ' (حداکثر ' + (field.max || 160) + ' در هر زبان)';
    row.appendChild(caption);
    var pair = studioTextPair(block.props[field.name]);
    STUDIO_TEXT_LANGS.forEach(function (entry) {
      var label = document.createElement('label');
      label.className = 'studio-lang';
      var name = document.createElement('span');
      name.className = 'studio-lang-name';
      name.textContent = entry[1];
      label.appendChild(name);
      var input;
      if (field.multiline) {
        input = document.createElement('textarea');
        input.rows = 4;
      } else {
        input = document.createElement('input');
        input.type = 'text';
      }
      input.dir = entry[2];
      input.maxLength = field.max || 160;
      input.value = pair[entry[0]];
      input.dataset.studioField = field.name;
      input.dataset.studioBlockId = block.id;
      input.dataset.studioKind = 'text';
      input.dataset.studioLang = entry[0];
      label.appendChild(input);
      row.appendChild(label);
    });
    // An untranslated side is not an error, so it is said once, quietly, and says what the visitor will actually get.
    if ((pair.fa && !pair.en) || (pair.en && !pair.fa)) {
      var note = document.createElement('small');
      note.className = 'studio-lang-missing';
      note.textContent = pair.fa
        ? 'انگلیسی خالی است؛ بازدیدکنندهٔ انگلیسی همان متن فارسی را می‌بیند.'
        : 'فارسی خالی است؛ بازدیدکنندهٔ فارسی همان متن انگلیسی را می‌بیند.';
      row.appendChild(note);
    }
  }

  function appendStudioText(row, block, field) {
    if (field.kind === 'text') {
      appendStudioLanguages(row, block, field);
      return;
    }
    var label = document.createElement('label');
    var caption = document.createElement('span');
    caption.className = 'inspector-caption';
    caption.textContent = field.label + (field.max ? ' (حداکثر ' + field.max + ')' : '');
    label.appendChild(caption);
    var input = document.createElement('input');
    input.type = 'url';
    input.dir = 'ltr';
    input.placeholder = '/gallery/ یا https://…';
    input.value = block.props[field.name] || '';
    input.dataset.studioField = field.name;
    input.dataset.studioBlockId = block.id;
    input.dataset.studioKind = field.kind;
    label.appendChild(input);
    row.appendChild(label);
  }

  function setStudioBlockControls(enabled) {
    ['studio-block-up', 'studio-block-down', 'studio-block-duplicate', 'studio-block-delete'].forEach(function (id) {
      var button = document.getElementById(id);
      if (button) button.disabled = !enabled || studioState.busy;
    });
  }

  function studioSelectedBlock() {
    if (!studioState.doc || !studioState.selected) return null;
    return studioState.doc.blocks.find(function (block) { return block.id === studioState.selected; }) || null;
  }

  function markStudioChanged() {
    var flag = document.getElementById('studio-changed');
    var changed = studioState.doc && studioState.saved !== JSON.stringify(studioState.doc);
    if (flag) flag.hidden = !changed;
    var save = document.getElementById('studio-save');
    if (save) save.disabled = studioState.busy || !changed;
    paintStudioLanguage();
  }

  // How much of this page is written in both languages. Counted from the schema the inspector builds its fields from,
  // so a field the owner has no control for is never reported as missing.
  function studioLanguageTally(doc) {
    var tally = { fields: 0, both: 0, single: 0, empty: 0 };
    (doc && Array.isArray(doc.blocks) ? doc.blocks : []).forEach(function (block) {
      studioFields(block.type).forEach(function (field) {
        if (field.kind !== 'text') return;
        var pair = studioTextPair(block.props ? block.props[field.name] : null);
        tally.fields += 1;
        if (pair.fa && pair.en) tally.both += 1;
        else if (pair.fa || pair.en) tally.single += 1;
        else tally.empty += 1;
      });
    });
    return tally;
  }

  // The tally sits above the frame rather than inside it: it is a statement about the whole document, while the preview
  // only ever shows one of its two languages. A one-language field is not an error — the renderer falls back — so the
  // sentence says what a visitor will see instead of implying a broken page.
  function paintStudioLanguage() {
    var node = document.getElementById('studio-lang-summary');
    if (!node) return;
    node.classList.toggle('is-incomplete', false);
    if (!studioState.doc) {
      node.textContent = '';
      return;
    }
    var tally = studioLanguageTally(studioState.doc);
    if (!tally.fields) {
      node.textContent = 'این صفحه هیچ متن قابل‌ترجمه‌ای ندارد.';
      return;
    }
    var parts = [tally.both + ' از ' + tally.fields + ' متن دو زبانه است'];
    if (tally.single) parts.push(tally.single + ' تنها یک زبان');
    if (tally.empty) parts.push(tally.empty + ' هنوز خالی');
    node.textContent = parts.join(' — ') + (tally.single
      ? '؛ وقتی یک زبان خالی است، بازدیدکنندهٔ آن زبان متنِ زبان دیگر همان فیلد را می‌بیند.'
      : '.');
    node.classList.toggle('is-incomplete', Boolean(tally.single || tally.empty));
  }

  // The preview follows the working copy, not the stored one, and it is throttled so typing does not post a message
  // per keystroke. Only the frame this panel created is addressed, on this exact origin.
  function pushStudioPreview() {
    if (studioState.previewTimer) clearTimeout(studioState.previewTimer);
    studioState.previewTimer = setTimeout(function () {
      studioState.previewTimer = null;
      var frame = document.getElementById('studio-preview-frame');
      if (!frame || !frame.contentWindow || !studioState.doc) return;
      frame.contentWindow.postMessage({ type: 'zarbang-studio:draft', doc: studioState.doc }, window.location.origin);
    }, 220);
  }

  // One builder for every preview address. The frame picks its language from its own query string, so a URL built
  // anywhere else would be a second answer to "which language is the owner looking at".
  function studioPreviewUrl(id, lang) {
    return '/studio/preview/' + encodeURIComponent(id) + '/?slot=draft&lang=' + (lang === 'en' ? 'en' : 'fa');
  }

  // Mounted once per page and per language: re-setting `src` on every tab activation would reload a frame that already
  // shows the right document and throw away the owner's unsaved live edits with it. A language change is the one case
  // where a reload is the whole point — the frame sets its own `dir` at boot — and the working copy survives it because
  // it lives here and is re-pushed when the new document announces itself.
  function mountStudioPreview() {
    var frame = document.getElementById('studio-preview-frame');
    if (!frame || !studioState.pageId) return;
    var mounted = studioState.pageId + '|' + studioState.lang;
    if (studioState.previewMounted === mounted && frame.getAttribute('src')) return;
    studioState.previewMounted = mounted;
    studioState.previewReady = false;
    frame.src = studioPreviewUrl(studioState.pageId, studioState.lang);
  }

  function setStudioPreviewLang(lang) {
    var value = lang === 'en' ? 'en' : 'fa';
    if (studioState.lang === value) return;
    studioState.lang = value;
    ['fa', 'en'].forEach(function (name) {
      var button = document.getElementById('studio-lang-' + name);
      if (!button) return;
      var active = name === value;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    // The tab-out link is the other way into the same document, and it must not disagree with the framed one.
    var link = document.getElementById('studio-preview-link');
    if (link && studioState.pageId) link.href = studioPreviewUrl(studioState.pageId, value);
    paintStudioLanguage();
    mountStudioPreview();
  }

  // The frame lays out at a device's own width, which is only meaningful if the owner can see what width that turned
  // out to be. The number is read back from the frame, never assumed from the button, so a caption that disagrees
  // with the layout would be visible rather than silently wrong.
  function reportStudioWidth() {
    var node = document.getElementById('studio-preview-width');
    var frame = document.getElementById('studio-preview-frame');
    if (!node || !frame) return;
    var width = 0;
    try {
      width = frame.contentWindow && frame.contentWindow.innerWidth ? frame.contentWindow.innerWidth : 0;
    } catch (error) {
      width = 0;
    }
    node.textContent = width
      ? 'عرض کادر پیش‌نمایش ' + width + ' پیکسل است — همان عرضی که بلوک‌ها در آن چیده می‌شوند.'
      : '';
  }

  function setStudioDevice(device) {
    var shell = document.getElementById('studio-preview-shell');
    if (!shell) return;
    studioState.device = device;
    shell.className = 'preview-frame is-' + device;
    ['desktop', 'tablet', 'mobile'].forEach(function (name) {
      var button = document.getElementById('studio-device-' + name);
      if (!button) return;
      var active = name === device;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    reportStudioWidth();
  }

  function addStudioBlock(type) {
    var blocks = studioState.doc ? studioState.doc.blocks : [];
    if (blocks.length >= studioState.schemaMax) {
      setStudioStatus('سقف بلوک‌های یک صفحه پر شده است.', true);
      return;
    }
    var props = {};
    studioFields(type).forEach(function (field) {
      if (field.kind === 'choice') props[field.name] = field.default || '';
      else if (field.kind === 'artworkRefs') props[field.name] = [];
      else if (field.kind === 'text') props[field.name] = { fa: '', en: '' };
      else props[field.name] = '';
    });
    var block = { id: studioBlockId(), type: type, props: props };
    blocks.push(block);
    studioState.doc.blocks = blocks;
    studioState.selected = block.id;
    renderStudioCanvas();
    renderStudioInspector();
    markStudioChanged();
    pushStudioPreview();
    var focusTarget = document.querySelector('[data-studio-block="' + block.id + '"]');
    if (focusTarget) focusTarget.focus();
  }

  function studioBlockIndex(id) {
    return studioState.doc.blocks.findIndex(function (block) { return block.id === id; });
  }

  function moveStudioBlock(id, delta) {
    var blocks = studioState.doc.blocks;
    var index = studioBlockIndex(id);
    var target = index + delta;
    if (index < 0 || target < 0 || target >= blocks.length) return;
    var moved = blocks.splice(index, 1)[0];
    blocks.splice(target, 0, moved);
    studioState.selected = id;
    renderStudioCanvas();
    markStudioChanged();
    pushStudioPreview();
    var focusTarget = document.querySelector('[data-studio-block="' + id + '"]');
    if (focusTarget) focusTarget.focus();
  }

  function duplicateStudioBlock(id) {
    var blocks = studioState.doc.blocks;
    var index = studioBlockIndex(id);
    if (index < 0) return;
    if (blocks.length >= studioState.schemaMax) {
      setStudioStatus('سقف بلوک‌های یک صفحه پر شده است.', true);
      return;
    }
    var copy = JSON.parse(JSON.stringify(blocks[index]));
    copy.id = studioBlockId();
    blocks.splice(index + 1, 0, copy);
    studioState.selected = copy.id;
    renderStudioCanvas();
    renderStudioInspector();
    markStudioChanged();
    pushStudioPreview();
  }

  function deleteStudioBlock(id) {
    var index = studioBlockIndex(id);
    if (index < 0) return;
    studioState.doc.blocks.splice(index, 1);
    studioState.selected = studioState.doc.blocks.length
      ? studioState.doc.blocks[Math.min(index, studioState.doc.blocks.length - 1)].id
      : null;
    renderStudioCanvas();
    renderStudioInspector();
    markStudioChanged();
    pushStudioPreview();
  }

  function applyStudioField(blockId, fieldName, kind, raw, source, lang) {
    var block = studioState.doc.blocks.find(function (item) { return item.id === blockId; });
    if (!block) return;
    if (kind === 'artworkRefs') {
      var typed = String(raw).split('\n').map(function (item) { return item.trim(); }).filter(Boolean);
      var unique = typed.filter(function (item, index) { return typed.indexOf(item) === index; });
      var limit = studioWorkLimit(block.type, fieldName);
      block.props[fieldName] = unique.slice(0, limit);
      // The server refuses a longer list, so naming the dropped entries here is the difference between an edited page
      // and a save that fails with a message the owner cannot act on.
      if (unique.length > limit) {
        setStudioStatus('سقف این بلوک ' + limit + ' اثر است؛ ' + (unique.length - limit) + ' نامک اضافه کنار گذاشته شد.', true);
      }
    } else if (kind === 'groupRef') {
      // One name or none. The server refuses anything that is not a slug, so the panel trims and lets an empty box mean
      // an unconnected section rather than keeping a half-typed word in the document.
      block.props[fieldName] = String(raw).trim();
    } else if (kind === 'text') {
      // One side of the pair changes and the other is carried over untouched. Writing a bare string here would be a
      // second document format, and a preview keystroke that replaced the object would silently delete the text of the
      // language the Owner was not looking at.
      var side = lang === 'en' ? 'en' : 'fa';
      var pair = studioTextPair(block.props[fieldName]);
      pair[side] = String(raw);
      block.props[fieldName] = pair;
    } else if (kind === 'link' || kind === 'choice') {
      block.props[fieldName] = String(raw);
    }
    // The container the keystroke came from must not be rebuilt, or the caret is lost after the first character.
    // The other one mirrors the same property, and rebuilding it is what keeps card and inspector in step. A keystroke
    // typed inside the preview belongs to neither, so both are rebuilt to show it.
    if (source === 'preview') {
      renderStudioCanvas();
      renderStudioInspector();
    } else if (source === 'canvas') {
      renderStudioInspector();
    } else {
      renderStudioCanvas();
    }
    markStudioChanged();
    pushStudioPreview();
  }

  // Text typed directly inside the preview arrives as data, never as markup. The field has to be a text property the
  // schema declares for that block type, and the value is clamped to the ceiling the server will enforce on save, so a
  // preview keystroke cannot invent a property or smuggle a longer document than the one that would be accepted.
  function applyStudioPreviewEdit(data) {
    if (!studioState.doc || !data || typeof data !== 'object') return;
    if (typeof data.blockId !== 'string' || typeof data.field !== 'string' || typeof data.text !== 'string') return;
    var block = studioState.doc.blocks.find(function (item) { return item.id === data.blockId; });
    if (!block) return;
    var editable = studioFields(block.type).find(function (field) { return field.name === data.field && field.kind === 'text'; });
    if (!editable) return;
    // The frame says which language it is showing, and that is the side the keystroke belongs to. Editing the Persian
    // field because the panel assumes it would put English prose into the wrong language the moment the preview switches.
    var side = data.lang === 'en' ? 'en' : 'fa';
    applyStudioField(block.id, editable.name, 'text', data.text.slice(0, editable.max || 160), 'preview', side);
    setStudioStatus('متن در پیش‌نمایش ویرایش شد — تا ذخیره، روی سرور نیست.', false);
  }

  function saveStudioDraft() {
    if (studioState.busy || !studioState.pageId) return;
    studioState.busy = true;
    setStudioBlockControls(false);
    var save = document.getElementById('studio-save');
    if (save) { save.disabled = true; save.setAttribute('aria-busy', 'true'); }
    setStudioStatus('در حال ذخیره…', false);
    var payload = { doc: studioState.doc, rev: studioState.page.rev };
    adminSessionReady.then(function () {
      return api('/api/admin/studio/pages/' + encodeURIComponent(studioState.pageId), { method: 'PUT', body: payload });
    }).then(function (data) {
      if (!data || !data.page) throw new Error('پاسخ ذخیره معتبر نیست.');
      studioState.page = data.page;
      studioState.doc = { version: data.page.draftDoc.version || 1, blocks: JSON.parse(JSON.stringify(data.page.draftDoc.blocks || [])) };
      studioState.saved = JSON.stringify(studioState.doc);
      studioState.busy = false;
      if (save) save.removeAttribute('aria-busy');
      setStudioBlockControls(true);
      renderStudioCanvas();
      renderStudioInspector();
      markStudioChanged();
      var frame = document.getElementById('studio-preview-frame');
      if (frame && frame.contentWindow) frame.contentWindow.postMessage({ type: 'zarbang-studio:refresh' }, window.location.origin);
      setStudioStatus('پیش‌نویس ذخیره شد؛ هنوز منتشر نشده است.', false);
      showAdminToast('پیش‌نویس ذخیره شد.', false);
      loadAdminStudioPages({ keepStatus: true });
    }, function (error) {
      studioState.busy = false;
      if (save) { save.removeAttribute('aria-busy'); save.disabled = false; }
      setStudioBlockControls(true);
      var translated = studioSaveRefusal(error.message);
      setStudioStatus(translated || (error.message || 'ذخیره انجام نشد.'), true);
      showAdminToast(translated ? 'ذخیره انجام نشد؛ متن شما نگه داشته شده است.' : (error.message || 'ذخیره انجام نشد.'), true);
    });
  }

  // The schema sentences an owner can cause from the canvas all arrive in English, and a body-size error says nothing
  // about the page they were editing. Anything the panel cannot explain stays as the server said it.
  function studioSaveRefusal(message) {
    var text = String(message || '');
    if (/revision|changed since/i.test(text)) {
      return 'این صفحه پس از باز شدن تغییر کرده است. متن شما نگه داشته شده؛ با «بازخوانی» نسخهٔ تازه را بخوانید و دوباره ذخیره کنید.';
    }
    if (/too large/i.test(text)) {
      return 'صفحه از حد مجاز خودش بزرگ‌تر است. متن‌های بلند را به دو صفحه تقسیم کنید یا بلوک‌های اضافی را حذف کنید؛ متن شما نگه داشته شده است.';
    }
    if (/is longer than/i.test(text)) {
      return 'متن یکی از فیلدها از حد مجاز همان فیلد بلندتر است. همان متن را کوتاه کنید و دوباره ذخیره کنید؛ متن شما نگه داشته شده است.';
    }
    return null;
  }

  function studioFormMessage(message, isError) {
    var node = document.getElementById('studio-meta-error');
    if (!node) return;
    node.hidden = !message;
    node.textContent = message || '';
    node.classList.toggle('is-error', Boolean(isError));
  }

  function studioFormBusy(busy) {
    ['studio-save-meta', 'studio-publish-page', 'studio-new-page'].forEach(function (id) {
      var button = document.getElementById(id);
      if (!button) return;
      button.disabled = busy || (id === 'studio-new-page' && studioState.installed === false);
      if (busy) button.setAttribute('aria-busy', 'true');
      else button.removeAttribute('aria-busy');
    });
  }

  function readStudioMetaForm() {
    return {
      slug: (document.getElementById('studio-slug') || {}).value || '',
      kind: (document.getElementById('studio-kind') || {}).value || 'page',
      status: (document.getElementById('studio-status-choice') || {}).value || 'draft',
      titleFa: (document.getElementById('studio-title-fa') || {}).value || '',
      titleEn: (document.getElementById('studio-title-en') || {}).value || '',
      summaryFa: (document.getElementById('studio-summary-fa') || {}).value || '',
      summaryEn: (document.getElementById('studio-summary-en') || {}).value || '',
      seoTitleFa: (document.getElementById('studio-seo-fa') || {}).value || '',
      seoTitleEn: (document.getElementById('studio-seo-en') || {}).value || '',
      metaFa: (document.getElementById('studio-meta-fa') || {}).value || '',
      metaEn: (document.getElementById('studio-meta-en') || {}).value || ''
    };
  }

  function fillStudioMetaForm(page) {
    var pairs = [
      ['studio-slug', page.slug], ['studio-kind', page.kind], ['studio-status-choice', page.status],
      ['studio-title-fa', page.title.fa], ['studio-title-en', page.title.en],
      ['studio-summary-fa', page.summary.fa], ['studio-summary-en', page.summary.en],
      ['studio-seo-fa', page.seoTitle.fa], ['studio-seo-en', page.seoTitle.en],
      ['studio-meta-fa', page.metaDescription.fa], ['studio-meta-en', page.metaDescription.en]
    ];
    pairs.forEach(function (pair) {
      var node = document.getElementById(pair[0]);
      if (node) node.value = pair[1] || '';
    });
    var sub = document.getElementById('studio-meta-sub');
    if (sub) sub.textContent = 'ویرایش ' + page.rev + ' · ' + (page.publishedRevision ? 'نسخهٔ زنده ' + page.publishedRevision : 'منتشر نشده');
    var link = document.getElementById('studio-preview-link');
    if (link) link.href = studioPreviewUrl(page.id, studioState.lang);
  }

  function openStudioMeta(id) {
    return adminSessionReady.then(function () {
      return api('/api/admin/studio/pages/' + encodeURIComponent(id));
    }).then(function (data) {
      if (!data || !data.page) throw new Error('صفحه خوانده نشد.');
      studioState.pageId = data.page.id;
      studioState.page = data.page;
      studioState.doc = { version: data.page.draftDoc.version || 1, blocks: JSON.parse(JSON.stringify(data.page.draftDoc.blocks || [])) };
      studioState.saved = JSON.stringify(studioState.doc);
      var card = document.getElementById('studio-meta-card');
      if (card) card.hidden = false;
      fillStudioMetaForm(data.page);
      studioFormMessage('');
      renderStudioRevisions(data.revisions || []);
      return data;
    }, function (error) {
      studioFormMessage(error.message || 'صفحه خوانده نشد.', true);
      var card = document.getElementById('studio-meta-card');
      if (card) card.hidden = false;
    });
  }

  function renderStudioRevisions(revisions) {
    var body = document.getElementById('studio-revision-rows');
    var empty = document.getElementById('studio-revisions-empty');
    if (!body) return;
    while (body.firstChild) body.removeChild(body.firstChild);
    if (!revisions.length) {
      if (empty) empty.hidden = false;
      return;
    }
    if (empty) empty.hidden = true;
    var live = studioState.page ? studioState.page.publishedRevision : null;
    revisions.forEach(function (revision) {
      var row = document.createElement('tr');
      var numberCell = document.createElement('td');
      numberCell.textContent = String(revision.revision);
      numberCell.dir = 'ltr';
      if (live && revision.revision === live) {
        var mark = document.createElement('span');
        mark.className = 'studio-pill is-published revision-live';
        mark.textContent = 'نسخهٔ زنده';
        numberCell.appendChild(document.createTextNode(' '));
        numberCell.appendChild(mark);
      }
      var blocksCell = document.createElement('td');
      blocksCell.textContent = String(revision.blocks);
      var timeCell = document.createElement('td');
      timeCell.textContent = revision.createdAt ? new Date(revision.createdAt).toLocaleString('fa-IR') : '—';
      var actionCell = document.createElement('td');
      var restore = document.createElement('button');
      restore.className = 'button button-subtle';
      restore.type = 'button';
      // Restoring loads an old version into the draft slot; it never touches what visitors are served. The button says
      // so, because the difference between "my draft changed" and "the live page changed" is the whole point of the gap.
      restore.textContent = revision.revision === live ? 'بازخوانی در پیش‌نویس' : 'بازگردانی به پیش‌نویس';
      restore.setAttribute('aria-label', 'نسخهٔ ' + revision.revision + ' را در پیش‌نویس بازگردانی می‌کند؛ نسخهٔ زنده تغییر نمی‌کند.');
      restore.dataset.studioRestore = String(revision.revision);
      actionCell.appendChild(restore);
      row.appendChild(numberCell);
      row.appendChild(blocksCell);
      row.appendChild(timeCell);
      row.appendChild(actionCell);
      body.appendChild(row);
    });
  }

  // Page creation is a form, not a prompt. A prompt cannot carry the slug rule, cannot keep what the owner typed when
  // the server says no, and cannot offer the bilingual titles the row actually stores — and an owner who loses a typed
  // value to a failed request has to start over, which is the failure this panel is meant to avoid.
  function studioCreateError(message) {
    var node = document.getElementById('studio-create-error');
    if (!node) return;
    node.hidden = !message;
    node.textContent = message || '';
  }

  function fillStudioCreateHints() {
    var hint = document.getElementById('studio-create-hint');
    if (!hint) return;
    var show = function () {
      hint.textContent = (studioState.slugPattern ? 'الگو: ' + studioState.slugPattern + ' · ' : '') +
        'نامک‌های رزرو: ' + (studioState.reservedSlugs || []).join('، ');
    };
    if (studioState.reservedSlugs && studioState.reservedSlugs.length) { show(); return; }
    loadStudioSchema().then(show, function () { show(); });
  }

  function setStudioCreateOpen(open) {
    var card = document.getElementById('studio-create-card');
    if (!card) return;
    card.hidden = !open;
    if (open) {
      fillStudioCreateHints();
      var slug = document.getElementById('studio-new-slug');
      if (slug) slug.focus();
    } else {
      studioCreateError('');
      var back = document.getElementById('studio-new-page');
      if (back) back.focus();
    }
  }

  function studioCreateBusy(busy) {
    studioState.createBusy = busy;
    ['studio-create-submit', 'studio-new-page'].forEach(function (id) {
      var button = document.getElementById(id);
      if (!button) return;
      button.disabled = busy || (id === 'studio-new-page' && studioState.installed === false);
      if (busy) button.setAttribute('aria-busy', 'true');
      else button.removeAttribute('aria-busy');
    });
  }

  // Local checks mirror the server rules rather than inventing softer ones: the pattern, the reserved list and the
  // uniqueness the index enforces. Whatever the client misses, the server still refuses — this only moves the message
  // in front of the field before a request is spent.
  function validateStudioCreate(slug, kind) {
    if (!slug) return 'نامک لازم است.';
    if (studioState.slugPattern && !(new RegExp('^' + studioState.slugPattern + '$')).test(slug)) {
      return 'نامک فقط حروف کوچک لاتین، رقم و خط تیره است و باید با حرف یا رقم شروع شود.';
    }
    if ((studioState.reservedSlugs || []).indexOf(slug) !== -1) {
      return 'این نامک رزرو است؛ ' + slug + ' مسیر یک بخش سیستمی است و صفحهٔ ویرایش‌شدنی نمی‌شود.';
    }
    if (kind === 'artwork' && !/^[a-z0-9-]+$/.test(slug)) return 'نامک نمایش اثر فقط حروف کوچک لاتین، رقم و خط تیره است.';
    var taken = (studioState.pages || []).some(function (page) { return page.slug === slug; });
    if (taken) return 'صفحه‌ای با این نامک از قبل در فهرست است.';
    return '';
  }

  // The history table is a read of the server, so anything that creates a version or consumes one has to re-read it.
  // A publish that left the table showing "هنوز نسخه‌ای منتشر نشده" would be the panel lying about its own state.
  function refreshStudioRevisions(id) {
    if (!id) return Promise.resolve(null);
    return adminSessionReady.then(function () {
      return api('/api/admin/studio/pages/' + encodeURIComponent(id) + '/revisions');
    }).then(function (data) {
      renderStudioRevisions((data && data.revisions) || []);
      return data;
    }, function () {
      return null;
    });
  }

  function createStudioPage(event) {
    if (event) event.preventDefault();
    if (studioState.createBusy) return;
    var slugNode = document.getElementById('studio-new-slug');
    var kindNode = document.getElementById('studio-new-kind');
    var titleFaNode = document.getElementById('studio-new-title-fa');
    var titleEnNode = document.getElementById('studio-new-title-en');
    var slug = slugNode ? slugNode.value.trim() : '';
    var kind = kindNode ? kindNode.value : 'page';
    var problem = validateStudioCreate(slug, kind);
    if (problem) {
      studioCreateError(problem);
      if (slugNode) slugNode.focus();
      return;
    }
    studioCreateError('');
    studioCreateBusy(true);
    adminSessionReady.then(function () {
      return api('/api/admin/studio/pages', {
        method: 'POST',
        body: {
          slug: slug, kind: kind, status: 'draft',
          titleFa: titleFaNode ? titleFaNode.value.trim() : '',
          titleEn: titleEnNode ? titleEnNode.value.trim() : ''
        }
      });
    }).then(function (data) {
      studioCreateBusy(false);
      if (!data || !data.page) throw new Error('صفحه ساخته نشد.');
      [slugNode, titleFaNode, titleEnNode].forEach(function (node) { if (node) node.value = ''; });
      setStudioCreateOpen(false);
      return loadAdminStudioPages({ keepStatus: true }).then(function () { return openStudioMeta(data.page.id); });
    }).then(function () {
      setStudioPagesStatus('صفحه ساخته شد؛ تا انتشار هیچ چیز عمومی نیست.', false);
      showAdminToast('صفحه ساخته شد.', false);
    }, function (error) {
      studioCreateBusy(false);
      studioCreateError(error.message || 'ساخت صفحه انجام نشد.');
      setStudioPagesStatus(error.message || 'ساخت صفحه انجام نشد.', true);
    });
  }

  // The settings path and the status path are separate, and the server enforces the same split: a PUT that carries a
  // status is refused. Sending it anyway made every «ذخیرهٔ تنظیمات» fail with a 400, which is exactly the kind of
  // control that looks finished in markup and never worked.
  function studioMetaBody(input, rev) {
    return {
      slug: input.slug, kind: input.kind,
      titleFa: input.titleFa, titleEn: input.titleEn,
      summaryFa: input.summaryFa, summaryEn: input.summaryEn,
      seoTitleFa: input.seoTitleFa, seoTitleEn: input.seoTitleEn,
      metaFa: input.metaFa, metaEn: input.metaEn,
      rev: rev
    };
  }

  function saveStudioMeta(event) {
    if (event) event.preventDefault();
    if (!studioState.page || studioState.busy) return;
    var input = readStudioMetaForm();
    var requested = input.status;
    studioFormBusy(true);
    studioFormMessage('');
    adminSessionReady.then(function () {
      return api('/api/admin/studio/pages/' + encodeURIComponent(studioState.page.id),
        { method: 'PUT', body: studioMetaBody(input, studioState.page.rev) });
    }).then(function (data) {
      if (!data || !data.page) throw new Error('پاسخ ذخیره معتبر نیست.');
      studioState.page = data.page;
      fillStudioMetaForm(data.page);
      setStudioPagesStatus('تنظیمات صفحه ذخیره شد؛ منتشر نشد.', false);
      showAdminToast('تنظیمات ذخیره شد.', false);
      // A status the owner picked in the same form is a second, confirmed action — never a side effect of saving text.
      if (requested && requested !== data.page.status) return askStudioStatusChange(data.page, requested);
      return null;
    }).then(function () {
      studioFormBusy(false);
      loadAdminStudioPages({ keepStatus: true });
    }, function (error) {
      studioFormBusy(false);
      studioFormMessage(error.message || 'ذخیره انجام نشد.', true);
    });
  }

  function askStudioStatusChange(page, status) {
    if (!window.confirm('وضعیت صفحه به «' + studioStatusLabel(status) + '» تغییر کند؟')) {
      var select = document.getElementById('studio-status-choice');
      // Declining must leave the form describing the server, not the choice that was just refused.
      if (select) select.value = page.status;
      setStudioPagesStatus('تنظیمات ذخیره شد و وضعیت تغییر نکرد.', false);
      return Promise.resolve(null);
    }
    return applyStudioPageStatus(status);
  }

  function applyStudioPageStatus(status) {
    return api('/api/admin/studio/pages/' + encodeURIComponent(studioState.page.id) + '/status',
      { method: 'POST', body: { status: status, rev: studioState.page.rev, confirm: true } }).then(function (data) {
      if (!data || !data.page) throw new Error('تغییر وضعیت انجام نشد.');
      studioState.page = data.page;
      fillStudioMetaForm(data.page);
      setStudioPagesStatus('وضعیت به «' + studioStatusLabel(data.page.status) + '» تغییر کرد؛ صفحه‌ای با این وضعیت در سایت سرو نمی‌شود و نسخهٔ منتشرشده در تاریخچه می‌ماند.', false);
      refreshStudioRevisions(data.page.id);
      return data;
    });
  }

  function publishStudioPage() {
    if (!studioState.page) return;
    var changed = studioState.saved !== JSON.stringify(studioState.doc);
    if (changed) {
      studioFormMessage('اول پیش‌نویس را ذخیره کنید؛ چیزی که منتشر می‌شود متن ذخیره‌شده است، نه آنچه در صفحهٔ ویرایش باز است.', true);
      return;
    }
    if (!window.confirm('منتشر شود؟ نسخهٔ تازه جای نسخهٔ زنده را می‌گیرد و تاریخچهٔ منتشرشده‌ها حفظ می‌شود.')) return;
    studioFormBusy(true);
    adminSessionReady.then(function () {
      return api('/api/admin/studio/pages/' + encodeURIComponent(studioState.page.id) + '/publish',
        { method: 'POST', body: { rev: studioState.page.rev, confirm: true } });
    }).then(function (data) {
      studioFormBusy(false);
      if (!data || !data.page) throw new Error('انتشار انجام نشد.');
      studioState.page = data.page;
      fillStudioMetaForm(data.page);
      setStudioPagesStatus('نسخهٔ ' + data.revision + ' منتشر شد.', false);
      showAdminToast('منتشر شد.', false);
      loadAdminStudioPages({ keepStatus: true });
      refreshStudioRevisions(data.page.id);
    }, function (error) {
      studioFormBusy(false);
      studioFormMessage(error.message || 'انتشار انجام نشد.', true);
    });
  }

  function restoreStudioRevision(revision) {
    if (!studioState.page) return;
    if (!window.confirm('نسخهٔ ' + revision + ' به جای پیش‌نویس فعلی بارگذاری شود؟ منتشرشدهٔ فعلی تغییر نمی‌کند.')) return;
    studioFormBusy(true);
    adminSessionReady.then(function () {
      return api('/api/admin/studio/pages/' + encodeURIComponent(studioState.page.id) + '/revisions/' + revision + '/restore',
        { method: 'POST', body: { rev: studioState.page.rev, confirm: true } });
    }).then(function (data) {
      studioFormBusy(false);
      if (!data || !data.page) throw new Error('بازگردانی انجام نشد.');
      return openStudioPage(data.page.id).then(function () { return data; });
    }).then(function (data) {
      if (!data) return;
      setStudioPagesStatus('نسخه در پیش‌نویس بازگردانی شد؛ هنوز همان نسخهٔ زنده منتشر است.', false);
      loadAdminStudioPages({ keepStatus: true });
      refreshStudioRevisions(data.page.id);
    }, function (error) {
      studioFormBusy(false);
      studioFormMessage(error.message || 'بازگردانی انجام نشد.', true);
    });
  }

  function deleteStudioPage(id, slug) {
    var page = studioState.pages.find(function (item) { return item.id === id; });
    if (!page) return;
    if (!window.confirm('«' + slug + '» حذف شود؟ تاریخچهٔ نسخه‌های منتشرشده می‌ماند و این کار بازگشت ندارد.')) return;
    studioFormBusy(true);
    adminSessionReady.then(function () {
      return api('/api/admin/studio/pages/' + encodeURIComponent(id) + '?rev=' + encodeURIComponent(page.rev), { method: 'DELETE' });
    }).then(function () {
      studioFormBusy(false);
      if (studioState.pageId === id) {
        studioState.pageId = null;
        studioState.page = null;
        studioState.doc = null;
        studioState.saved = null;
        studioWorkspace(false);
      }
      var card = document.getElementById('studio-meta-card');
      if (card) card.hidden = true;
      setStudioPagesStatus('صفحه حذف شد؛ تاریخچهٔ منتشرشده‌ها باقی است.', false);
      loadAdminStudioPages({ keepStatus: true });
    }, function (error) {
      studioFormBusy(false);
      var translated = studioDeleteRefusal(error.message);
      setStudioPagesStatus(translated || error.message || 'حذف انجام نشد.', true);
    });
  }

  // The rule lives in the store and the store speaks English. A refusal that names a step the owner can take has to be
  // said in the panel's own language, or a deliberate safety rule reads as a broken tool.
  function studioDeleteRefusal(message) {
    var text = String(message || '');
    if (/unpublish/i.test(text)) {
      return 'صفحه منتشرشده است؛ اول از «تنظیمات» وضعیت را به «آمادهٔ انتشار» ببرید تا نسخهٔ زنده از سایت برداشته شود، بعد حذفش کنید.';
    }
    if (/revision|changed since/i.test(text)) {
      return 'این صفحه پس از باز شدن فهرست تغییر کرده است. فهرست را بازخوانی کنید و دوباره امتحان کنید.';
    }
    return null;
  }

  function loadAdminStudio() {
    return Promise.all([
      loadStudioSchema().catch(function (error) { return { error: error }; }),
      studioState.pages.length ? Promise.resolve() : loadAdminStudioPages().catch(function () { return null; })
    ]).then(function (results) {
      if (results[0] && results[0].error) {
        setStudioStatus(results[0].error.message || 'طرح بلوک‌ها خوانده نشد.', true);
        return;
      }
      renderStudioPalette();
      if (!studioState.pages.length) {
        studioWorkspace(false);
        setStudioStatus('هیچ صفحه‌ای نیست؛ اول یکی بسازید.', false);
        studioState.requested = null;
        return;
      }
      var wanted = studioState.requested;
      studioState.requested = null;
      if (studioState.pageId && (!wanted || wanted === studioState.pageId)) {
        studioWorkspace(true);
        renderStudioCanvas();
        renderStudioInspector();
        markStudioChanged();
        // The settings card can name a page before the builder ever opened it, and that path reads the same document
        // without mounting the frame or asking for the catalog. Returning to the tab has to complete both, or the
        // owner gets a blank preview and an empty work picker in a panel that claims the page is open.
        mountStudioPreview();
        ensureStudioWorks();
        return;
      }
      var select = document.getElementById('studio-page-select');
      return openStudioPage(wanted || (select && select.value ? select.value : studioState.pages[0].id));
    });
  }

  function bindStudioPanel() {
    var palette = document.getElementById('studio-palette');
    if (palette) {
      palette.addEventListener('click', function (event) {
        var button = event.target.closest('button[data-studio-add]');
        if (!button || studioState.busy) return;
        addStudioBlock(button.dataset.studioAdd);
      });
    }

    var canvas = document.getElementById('studio-canvas');
    if (canvas) {
      canvas.addEventListener('click', function (event) {
        var item = event.target.closest('[data-studio-block]');
        if (!item || event.target.tagName === 'INPUT') return;
        studioState.selected = item.dataset.studioBlock;
        renderStudioCanvas();
        renderStudioInspector();
        var frame = document.getElementById('studio-preview-frame');
        if (frame && frame.contentWindow) {
          frame.contentWindow.postMessage({ type: 'zarbang-studio:highlight', blockId: studioState.selected }, window.location.origin);
        }
      });
      canvas.addEventListener('input', function (event) {
        var input = event.target.closest('input[data-studio-field]');
        if (!input) return;
        applyStudioField(input.dataset.studioBlockId, input.dataset.studioField, 'text', input.value, 'canvas', input.dataset.studioLang);
      });
      canvas.addEventListener('keydown', function (event) {
        var item = event.target.closest('[data-studio-block]');
        if (!item) return;
        if (event.target.tagName === 'INPUT') return;
        var id = item.dataset.studioBlock;
        // The modifier branch is tested first: Ctrl+Arrow is also an Arrow, and checking plain selection first would
        // swallow every reorder keystroke. This is the keyboard alternative to dragging a card.
        if ((event.ctrlKey || event.metaKey) && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          event.preventDefault();
          moveStudioBlock(id, event.key === 'ArrowDown' ? 1 : -1);
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          var blocks = studioState.doc.blocks;
          var index = studioBlockIndex(id);
          var next = event.key === 'ArrowDown' ? Math.min(index + 1, blocks.length - 1) : Math.max(index - 1, 0);
          studioState.selected = blocks[next].id;
          renderStudioCanvas();
          renderStudioInspector();
          var target = document.querySelector('[data-studio-block="' + blocks[next].id + '"]');
          if (target) target.focus();
        } else if (event.key === 'Delete' || event.key === 'Backspace') {
          event.preventDefault();
          deleteStudioBlock(id);
        } else if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          studioState.selected = id;
          renderStudioCanvas();
          renderStudioInspector();
          var chosen = document.querySelector('[data-studio-block="' + id + '"]');
          if (chosen) chosen.focus();
        }
      });
      canvas.addEventListener('dragstart', function (event) {
        var item = event.target.closest('[data-studio-block]');
        if (!item) return;
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', item.dataset.studioBlock);
      });
      canvas.addEventListener('dragover', function (event) {
        var item = event.target.closest('[data-studio-block]');
        if (!item) return;
        event.preventDefault();
        item.classList.add('is-drop-target');
      });
      canvas.addEventListener('dragleave', function (event) {
        var item = event.target.closest('[data-studio-block]');
        if (item) item.classList.remove('is-drop-target');
      });
      canvas.addEventListener('drop', function (event) {
        var item = event.target.closest('[data-studio-block]');
        if (!item) return;
        event.preventDefault();
        item.classList.remove('is-drop-target');
        var dragged = event.dataTransfer.getData('text/plain');
        if (!dragged || dragged === item.dataset.studioBlock) return;
        var blocks = studioState.doc.blocks;
        var from = studioBlockIndex(dragged);
        var to = studioBlockIndex(item.dataset.studioBlock);
        if (from < 0 || to < 0) return;
        blocks.splice(to, 0, blocks.splice(from, 1)[0]);
        studioState.selected = dragged;
        renderStudioCanvas();
        markStudioChanged();
        pushStudioPreview();
      });
    }

    var inspector = document.getElementById('studio-inspector');
    if (inspector) {
      // Both events are bound because a radio or checkbox toggled by keyboard fires `change` reliably in every engine
      // this panel targets, while typing fires only `input`. Every path through here is idempotent — the control states
      // the document, so handling the same change twice cannot move it twice.
      var onInspectorChange = function (event) {
        var box = event.target.closest('input[type="checkbox"][data-studio-work]');
        if (box) {
          toggleStudioWork(box.dataset.studioBlockId, box.dataset.studioField, box.dataset.studioWork, box.checked);
          return;
        }
        var input = event.target.closest('[data-studio-field]');
        if (!input || input.type === 'checkbox') return;
        applyStudioField(input.dataset.studioBlockId, input.dataset.studioField, input.dataset.studioKind, input.value, 'inspector', input.dataset.studioLang);
      };
      inspector.addEventListener('input', onInspectorChange);
      inspector.addEventListener('change', onInspectorChange);
    }

    var up = document.getElementById('studio-block-up');
    if (up) up.addEventListener('click', function () { if (studioState.selected) moveStudioBlock(studioState.selected, -1); });
    var down = document.getElementById('studio-block-down');
    if (down) down.addEventListener('click', function () { if (studioState.selected) moveStudioBlock(studioState.selected, 1); });
    var duplicate = document.getElementById('studio-block-duplicate');
    if (duplicate) duplicate.addEventListener('click', function () { if (studioState.selected) duplicateStudioBlock(studioState.selected); });
    var remove = document.getElementById('studio-block-delete');
    if (remove) remove.addEventListener('click', function () { if (studioState.selected) deleteStudioBlock(studioState.selected); });

    var save = document.getElementById('studio-save');
    if (save) save.addEventListener('click', saveStudioDraft);
    var reload = document.getElementById('studio-reload');
    if (reload) reload.addEventListener('click', function () {
      if (studioState.saved !== JSON.stringify(studioState.doc) && !window.confirm('تغییرات ذخیره‌نشده دور ریخته شوند؟')) return;
      openStudioPage(studioState.pageId);
    });
    ['desktop', 'tablet', 'mobile'].forEach(function (name) {
      var button = document.getElementById('studio-device-' + name);
      if (button) button.addEventListener('click', function () { setStudioDevice(name); });
    });
    setStudioDevice('desktop');
    ['fa', 'en'].forEach(function (name) {
      var button = document.getElementById('studio-lang-' + name);
      if (button) button.addEventListener('click', function () { setStudioPreviewLang(name); });
    });

    var select = document.getElementById('studio-page-select');
    if (select) select.addEventListener('change', function () {
      if (studioState.saved && studioState.saved !== JSON.stringify(studioState.doc) &&
          !window.confirm('صفحهٔ دیگری باز شود؟ تغییرات ذخیره‌نشدهٔ این صفحه دور ریخته می‌شود.')) {
        select.value = studioState.pageId;
        return;
      }
      openStudioPage(select.value);
    });

    var rows = document.getElementById('studio-page-rows');
    if (rows) {
      rows.addEventListener('click', function (event) {
        var button = event.target.closest('button[data-studio-action]');
        if (!button || studioState.busy) return;
        var id = button.dataset.studioId;
        if (button.dataset.studioAction === 'open') {
          activateStudioTab('studio', id);
        } else if (button.dataset.studioAction === 'meta') {
          openStudioMeta(id);
        } else if (button.dataset.studioAction === 'delete') {
          deleteStudioPage(id, button.dataset.studioSlug);
        }
      });
    }
    var newPage = document.getElementById('studio-new-page');
    if (newPage) newPage.addEventListener('click', function () { setStudioCreateOpen(true); });
    var createForm = document.getElementById('studio-create-form');
    if (createForm) createForm.addEventListener('submit', createStudioPage);
    ['studio-create-cancel', 'studio-create-dismiss'].forEach(function (id) {
      var button = document.getElementById(id);
      if (button) button.addEventListener('click', function () { setStudioCreateOpen(false); });
    });
    var refresh = document.getElementById('studio-refresh-pages');
    if (refresh) refresh.addEventListener('click', function () { loadAdminStudioPages(); });
    var filter = document.getElementById('studio-page-filter');
    if (filter) filter.addEventListener('change', function () { loadAdminStudioPages(); });
    var search = document.getElementById('studio-page-search');
    if (search) search.addEventListener('input', function () {
      if (studioState.searchTimer) clearTimeout(studioState.searchTimer);
      studioState.searchTimer = setTimeout(loadAdminStudioPages, 300);
    });
    var metaForm = document.getElementById('studio-meta-form');
    if (metaForm) metaForm.addEventListener('submit', saveStudioMeta);
    var publish = document.getElementById('studio-publish-page');
    if (publish) publish.addEventListener('click', publishStudioPage);
    var closeMeta = document.getElementById('studio-close-meta');
    if (closeMeta) closeMeta.addEventListener('click', function () {
      var card = document.getElementById('studio-meta-card');
      if (card) card.hidden = true;
    });
    var openBuilder = document.getElementById('studio-open-builder');
    if (openBuilder) openBuilder.addEventListener('click', function () {
      if (!studioState.pageId) return;
      openStudioPage(studioState.pageId).then(function () { activateStudioTab('studio', studioState.pageId); });
    });
    var revisions = document.getElementById('studio-revision-rows');
    if (revisions) {
      revisions.addEventListener('click', function (event) {
        var button = event.target.closest('button[data-studio-restore]');
        if (!button) return;
        restoreStudioRevision(button.dataset.studioRestore);
      });
    }

    window.addEventListener('message', function (event) {
      if (event.origin !== window.location.origin) return;
      var data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'zarbang-studio:select' && typeof data.blockId === 'string') {
        studioState.selected = data.blockId;
        renderStudioCanvas();
        renderStudioInspector();
      }
      if (data.type === 'zarbang-studio:edit') applyStudioPreviewEdit(data);
      if (data.type === 'zarbang-studio:ready') {
        studioState.previewReady = true;
        reportStudioWidth();
        // The frame loads on its own clock, so the owner can edit while it is still fetching. That draft was posted to
        // a document that had no listener yet, and the preview would keep showing the stored version until the next
        // keystroke. Re-pushing the working copy is what makes "live" true the moment the preview appears.
        if (studioState.doc && studioState.saved !== JSON.stringify(studioState.doc)) pushStudioPreview();
      }
    });
  }

  function activateStudioTab(name, pageId) {
    var button = document.querySelector('.nav-item[data-tab="' + name + '"]');
    if (!button) return;
    // The wanted page is recorded before the tab is clicked so the tab's own loader is the single thing that opens it.
    // Clicking and then fetching in parallel would let whichever response landed last decide what the canvas shows.
    if (pageId) studioState.requested = pageId;
    button.click();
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

  function productFilterValue(id) {
    var field = document.getElementById(id);
    return field && typeof field.value === 'string' ? field.value : '';
  }

  // The plate is the only "image" the model actually stores, so the list draws that same generative plate the public
  // page draws instead of pretending to have a photo library. An unknown key falls back the way the renderer does.
  function appendArtworkPlate(host, artworkKey) {
    var plate = document.createElement('span');
    plate.className = 'art-plate art-plate--' + (ARTWORK_PLATE_KEYS.indexOf(artworkKey) !== -1 ? artworkKey : 'art-orbit');
    plate.setAttribute('aria-hidden', 'true');
    var ring = document.createElement('span');
    ring.className = 'art-plate__ring';
    var dot = document.createElement('span');
    dot.className = 'art-plate__dot';
    plate.appendChild(ring);
    plate.appendChild(dot);
    host.appendChild(plate);
  }

  function formatAdminProductDate(value) {
    if (value == null || value === '') return '—';
    var date = new Date(Number(value) || value);
    return isNaN(date.getTime()) ? '—' : date.toLocaleString('fa-IR');
  }

  function productMatchesSearch(product, term) {
    if (!term) return true;
    var translationText = product.translations && typeof product.translations === 'object'
      ? ['fa', 'en'].map(function (language) {
        var value = product.translations[language];
        return value ? String(value.title || '') + ' ' + String(value.description || '') : '';
      }).join(' ')
      : '';
    return (String(product.title || '') + ' ' + translationText).toLowerCase().indexOf(term) !== -1 ||
      String(product.slug || '').toLowerCase().indexOf(term) !== -1;
  }

  // Search, two filters and one sort, all over the list the panel already fetched. Nothing here asks the server for a
  // narrower set, so changing a filter cannot cost a request and the counts always describe the same cache.
  function visibleAdminProducts() {
    var term = adminProductSearchText();
    var auction = productFilterValue('product-auction-filter');
    var visibility = productFilterValue('product-visibility-filter');
    var sort = productFilterValue('product-sort') || 'recent';
    var products = adminProductsCache.filter(function (product) {
      if (auction && product.status !== auction) return false;
      if (visibility === 'hidden' && !product.hidden) return false;
      if (visibility === 'listed' && product.hidden) return false;
      return productMatchesSearch(product, term);
    });
    if (sort === 'order') return products;
    var sorted = products.slice();
    if (sort === 'name') {
      sorted.sort(function (a, b) { return String(a.title || '').localeCompare(String(b.title || ''), 'fa'); });
      return sorted;
    }
    var direction = sort === 'oldest' ? 1 : -1;
    sorted.sort(function (a, b) {
      var left = Number(a.updatedAt || a.createdAt || 0);
      var right = Number(b.updatedAt || b.createdAt || 0);
      if (left === right) return String(a.title || '').localeCompare(String(b.title || ''), 'fa');
      return (left - right) * direction;
    });
    return sorted;
  }

  function appendProductAction(actions, product, action, label) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = action === 'delete' ? 'small-action danger' : 'button button-subtle';
    button.dataset.productAction = action;
    button.dataset.productId = String(product.id || '');
    button.setAttribute('aria-label', label + ' ' + String(product.title || product.slug || ''));
    button.textContent = label;
    actions.appendChild(button);
    return button;
  }

  function renderAdminProducts() {
    var body = document.getElementById('product-rows');
    var count = document.getElementById('product-count');
    var empty = document.getElementById('products-empty');
    if (!body || !count || !empty || !Array.isArray(adminProductsCache)) return;
    var products = visibleAdminProducts();
    var filtersActive = !!adminProductSearchText()
      || !!productFilterValue('product-auction-filter') || !!productFilterValue('product-visibility-filter');

    body.textContent = '';
    count.textContent = new Intl.NumberFormat('fa-IR').format(products.length)
      + (filtersActive ? ' اثر از ' + new Intl.NumberFormat('fa-IR').format(adminProductsCache.length) : '') + ' اثر';
    empty.hidden = products.length !== 0;
    var statusLabels = { draft: 'پیش‌نویس', open: 'باز', ended: 'پایان‌یافته' };

    products.forEach(function (product) {
      var row = document.createElement('tr');
      var nameCell = document.createElement('td');
      var nameWrap = document.createElement('div');
      nameWrap.className = 'product-cell';
      appendArtworkPlate(nameWrap, product.artworkKey);
      var textWrap = document.createElement('span');
      var title = document.createElement('strong');
      title.textContent = String(product.title || '—');
      textWrap.appendChild(title);
      var localized = product.translations && product.translations.fa && product.translations.fa.title;
      if (localized && localized !== product.title) {
        var faTitle = document.createElement('small');
        faTitle.textContent = String(localized);
        textWrap.appendChild(faTitle);
      }
      var slug = document.createElement('small');
      slug.className = 'product-slug';
      slug.dir = 'ltr';
      slug.textContent = String(product.slug || '');
      textWrap.appendChild(slug);
      // The studio line is text in an existing cell, not a column: the table stays five wide and a filter still costs
      // nothing, while the owner can see which works a page depends on before touching a slug.
      var usage = document.createElement('small');
      usage.className = 'product-studio-usage';
      usage.textContent = studioUsageLine(product);
      if (usage.textContent) textWrap.appendChild(usage);
      // The group line is a second text node in the same cell, for the same reason: the table stays five wide and a
      // filter or a keystroke never costs a request.
      var filed = document.createElement('small');
      filed.className = 'product-group-usage';
      filed.textContent = groupUsageLine(product);
      if (filed.textContent) textWrap.appendChild(filed);
      // A third text line in the same cell, for the same reason as the two above it: the table stays five wide.
      var langs = document.createElement('small');
      langs.className = 'product-lang-usage';
      langs.textContent = productLanguageLine(product);
      textWrap.appendChild(langs);
      nameWrap.appendChild(textWrap);
      nameCell.appendChild(nameWrap);
      row.appendChild(nameCell);

      var listedCell = document.createElement('td');
      var listed = document.createElement('span');
      listed.className = 'status-pill ' + (product.hidden ? 'hidden-status' : 'listed-status');
      listed.textContent = product.hidden ? 'پنهان' : 'در فهرست عمومی';
      listedCell.appendChild(listed);
      var order = document.createElement('small');
      order.className = 'muted';
      order.textContent = 'ترتیب ' + new Intl.NumberFormat('fa-IR').format(Number(product.displayOrder || 0));
      listedCell.appendChild(order);
      row.appendChild(listedCell);

      var auctionCell = document.createElement('td');
      var status = document.createElement('span');
      status.className = 'status-pill ' + (['draft', 'open', 'ended'].indexOf(product.status) >= 0 ? product.status : '');
      status.textContent = statusLabels[product.status] || String(product.status || 'نامشخص');
      auctionCell.appendChild(status);
      var windowText = product.opensAt || product.closesAt
        ? 'از ' + formatAdminProductDate(product.opensAt) + ' تا ' + formatAdminProductDate(product.closesAt)
        : 'بدون زمان‌بندی';
      var windowNode = document.createElement('small');
      windowNode.className = 'muted product-window';
      windowNode.textContent = windowText;
      auctionCell.appendChild(windowNode);
      row.appendChild(auctionCell);

      var editedCell = document.createElement('td');
      var edited = document.createElement('span');
      edited.textContent = formatAdminProductDate(product.updatedAt || product.createdAt);
      editedCell.appendChild(edited);
      row.appendChild(editedCell);

      var actionsCell = document.createElement('td');
      var actions = document.createElement('div');
      actions.className = 'row-actions';
      appendProductAction(actions, product, 'edit', 'ویرایش');
      appendProductAction(actions, product, 'preview', 'پیش‌نمایش');
      appendProductAction(actions, product, 'detail', 'جزئیات');
      appendProductAction(actions, product, 'images', 'تصویرها');
      appendProductAction(actions, product, 'delete', 'حذف');
      actionsCell.appendChild(actions);
      row.appendChild(actionsCell);
      body.appendChild(row);
    });
  }

  function productDetailRows(product) {
    var plateLabels = { 'art-orbit': 'مدار', 'art-fold': 'تاخوردگی', 'art-still': 'سکون' };
    return [
      ['نام مرجع', String(product.title || '—')],
      ['شناسهٔ پیوند', String(product.slug || '—')],
      ['طرح نمایش', plateLabels[product.artworkKey] || String(product.artworkKey || '—')],
      ['توضیح مرجع', String(product.description || '—')],
      ['مشخصات', Array.isArray(product.specs) && product.specs.length ? specLine(product.specs) : '—'],
      // These six rows say what each audience actually reads, in the order the page resolves it: the language asked
      // for, then the other language, then the reference record. A blank would read as a defect; the named source does not.
      ['نام فارسی', productCopyText(product, 'fa', 'title', '— (همان نام مرجع)')],
      ['نام انگلیسی', productCopyText(product, 'en', 'title', '— (همان نام مرجع)')],
      ['توضیح فارسی', productCopyText(product, 'fa', 'description', '— (همان توضیح مرجع)')],
      ['توضیح انگلیسی', productCopyText(product, 'en', 'description', '— (همان توضیح مرجع)')],
      ['مشخصات فارسی', productCopyText(product, 'fa', 'specs', '— (همان مشخصات مرجع)')],
      ['مشخصات انگلیسی', productCopyText(product, 'en', 'specs', '— (همان مشخصات مرجع)')],
      ['قیمت پایه', new Intl.NumberFormat('fa-IR').format(Number(product.basePriceToman || 0)) + ' تومان'],
      ['هزینهٔ ورود', new Intl.NumberFormat('fa-IR').format(Number(product.entryFeeToman || 0)) + ' تومان'],
      ['زمان آغاز', formatAdminProductDate(product.opensAt)],
      ['زمان پایان', formatAdminProductDate(product.closesAt)],
      ['وضعیت مزایده', String(product.status || 'نامشخص')],
      ['نمایش عمومی', product.hidden ? 'پنهان' : 'در فهرست عمومی'],
      ['صفحه‌های استودیو', studioUsageLine(product) || 'خوانده نشد'],
      ['صفحهٔ اثر در استودیو', (function () {
        var references = studioRefsOf(product);
        if (!references) return '—';
        if (!references.artworkPage) return 'صفحه‌ای برای این اثر ساخته نشده';
        return references.artworkPage.slug + ' — ' + studioStatusLabel(references.artworkPage.status);
      })()],
      ['قفسه‌بندی آثار', groupUsageLine(product) || 'خوانده نشد'],
      ['ساخته‌شده', formatAdminProductDate(product.createdAt)],
      ['آخرین ویرایش', formatAdminProductDate(product.updatedAt)]
    ];
  }

  function closeProductDetail() {
    var surface = document.getElementById('product-detail');
    var host = document.getElementById('product-detail-rows');
    if (host) host.textContent = '';
    if (surface) surface.hidden = true;
  }

  function showProductDetail(product) {
    var surface = document.getElementById('product-detail');
    var heading = document.getElementById('product-detail-title');
    var host = document.getElementById('product-detail-rows');
    if (!surface || !heading || !host) return;
    heading.textContent = 'جزئیات «' + String(product.title || product.slug || '') + '»';
    host.textContent = '';
    productDetailRows(product).forEach(function (pair) {
      var term = document.createElement('dt');
      term.textContent = pair[0];
      var value = document.createElement('dd');
      value.textContent = pair[1];
      host.appendChild(term);
      host.appendChild(value);
    });
    surface.hidden = false;
    surface.scrollIntoView({ block: 'nearest' });
  }

  // Both preview addresses are the public document with a language appended, so the switch can never point the frame at
  // a route a visitor would not get.
  function artworkPreviewUrl(path) {
    return path + '?lang=' + (artworkPreviewLang === 'en' ? 'en' : 'fa');
  }

  // The artwork preview is the same document the public page will render, framed at a device width: one component for
  // the owner and for the visitor, so a preview cannot flatter a work the public surface would show differently.
  function openArtworkPreview(product) {
    var surface = document.getElementById('artwork-preview');
    var frame = document.getElementById('artwork-preview-frame');
    var title = document.getElementById('artwork-preview-title');
    var note = document.getElementById('artwork-preview-note');
    if (!surface || !frame) return;
    var slug = String(product.slug || '');
    if (!slug) {
      showProductFormMessage('این اثر شناسهٔ پیوند ندارد، پس پیش‌نمایش عمومی ندارد.', true);
      return;
    }
    title.textContent = 'پیش‌نمایش «' + String(product.title || slug) + '»';
    note.textContent = product.hidden
      ? 'این اثر پنهان است؛ پیش‌نمایش را همان قطعه‌بندی صفحهٔ اثر نشان می‌دهد، اما بازدیدکننده آن را در فهرست نمی‌بیند.'
      : 'همان قطعه‌بندی که صفحهٔ عمومی یک اثر را می‌سازد.';
    artworkPreviewPath = '/studio/preview/artwork/' + encodeURIComponent(slug) + '/';
    frame.src = artworkPreviewUrl(artworkPreviewPath);
    surface.hidden = false;
    setArtworkDevice(artworkPreviewDevice);
    surface.scrollIntoView({ block: 'nearest' });
  }

  // The whole artworks page is framed in the same surface as a single work, because it is the same renderer, the same
  // stylesheet and the same device switch — a second preview component would be a second thing to keep honest. Opening
  // it never publishes anything: the document is the owner-only preview route and says what side of the gate the
  // catalogue is on.
  function openShowcasePreview() {
    var surface = document.getElementById('artwork-preview');
    var frame = document.getElementById('artwork-preview-frame');
    var title = document.getElementById('artwork-preview-title');
    var note = document.getElementById('artwork-preview-note');
    if (!surface || !frame || !title) return;
    title.textContent = 'پیش‌نمایش صفحهٔ آثار عمومی';
    if (note) {
      note.textContent = 'همان قطعه‌بندی که صفحهٔ فهرست آثار خواهد داشت. تا وقتی سایت در حالت coming soon است، این صفحه عمومی نیست و فقط مدیر آن را می‌بیند.';
    }
    artworkPreviewPath = '/studio/preview/showcase/';
    frame.src = artworkPreviewUrl(artworkPreviewPath);
    surface.hidden = false;
    setArtworkDevice(artworkPreviewDevice);
    surface.scrollIntoView({ block: 'nearest' });
  }

  function closeArtworkPreview() {
    var surface = document.getElementById('artwork-preview');
    var frame = document.getElementById('artwork-preview-frame');
    artworkPreviewPath = '';
    if (frame) frame.src = 'about:blank';
    if (surface) surface.hidden = true;
    reportArtworkPreviewLine();
  }

  function setArtworkDevice(device) {
    var shell = document.getElementById('artwork-preview-shell');
    if (!shell) return;
    artworkPreviewDevice = device;
    shell.className = 'preview-frame is-' + device;
    ['desktop', 'tablet', 'mobile'].forEach(function (name) {
      var button = document.getElementById('artwork-device-' + name);
      if (!button) return;
      var active = name === device;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    reportArtworkPreviewLine();
  }

  // Changing the language reloads the frame on the same document route, because the preview document reads ?lang= the
  // way the public page does. Nothing here saves, publishes or touches the product record.
  function setArtworkPreviewLang(lang) {
    var value = lang === 'en' ? 'en' : 'fa';
    if (artworkPreviewLang === value) return;
    artworkPreviewLang = value;
    ['fa', 'en'].forEach(function (name) {
      var button = document.getElementById('artwork-lang-' + name);
      if (!button) return;
      var active = name === value;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    var frame = document.getElementById('artwork-preview-frame');
    if (frame && artworkPreviewPath) frame.src = artworkPreviewUrl(artworkPreviewPath);
    reportArtworkPreviewLine();
  }

  // The caption names the language the frame is drawing, so a pressed button is never the only evidence of what the
  // owner is looking at, and it still says the language when the frame reports no width.
  function reportArtworkPreviewLine() {
    var node = document.getElementById('artwork-preview-width');
    var frame = document.getElementById('artwork-preview-frame');
    if (!node) return;
    if (!artworkPreviewPath) { node.textContent = ''; return; }
    var parts = ['پیش‌نمایش «' + (artworkPreviewLang === 'en' ? 'انگلیسی' : 'فارسی') + '» نمایش داده می‌شود'];
    var width = 0;
    try {
      width = frame && frame.contentWindow && frame.contentWindow.innerWidth ? frame.contentWindow.innerWidth : 0;
    } catch (error) {
      width = 0;
    }
    if (width) parts.push('عرض کادر پیش‌نمایش ' + width + ' پیکسل است — همان عرضی که اثر در آن چیده می‌شود');
    node.textContent = parts.join(' · ') + '.';
  }

  // Phase F1 — the studio read is deliberately kept off the products promise. A store without migration 0019 answers
  // 503 here, and the catalog table must still list every work; an unreadable index leaves the rows silent instead of
  // claiming a use the panel cannot prove.
  function loadStudioReferences() {
    if (studioRefsLoaded) return Promise.resolve(studioRefsCache);
    if (studioRefsRequest) return studioRefsRequest;
    studioRefsRequest = adminSessionReady.then(function () {
      return api('/api/admin/studio/references');
    }).then(function (data) {
      studioRefsCache = data && data.available === true ? data : null;
      studioRefsLoaded = Boolean(studioRefsCache);
      studioRefsRequest = null;
      if (studioRefsCache) {
        if (Array.isArray(adminProductsCache)) renderAdminProducts();
        // The groups panel reads the same index. Repainting here rather than at its own call site keeps one scan
        // answering both tables, so the two panels cannot end up with different opinions about the studio.
        if (groupList !== null) renderGroupRows();
      }
      return studioRefsCache;
    }, function () {
      studioRefsCache = null;
      studioRefsLoaded = false;
      studioRefsRequest = null;
      return null;
    });
    return studioRefsRequest;
  }

  function forgetStudioReferences() {
    studioRefsLoaded = false;
    studioRefsRequest = null;
    studioRefsCache = null;
  }

  function studioRefsOf(product) {
    var slug = product && product.slug;
    if (!slug || !studioRefsCache || !studioRefsCache.works) return null;
    return studioRefsCache.works[slug] || { listingPages: [], artworkPage: null, publishedPages: 0 };
  }

  // Phase F2 — the same contract as the studio read. A store without migration 0022 answers 503 and the cache stays
  // empty, so the rows say nothing about groups instead of claiming a library of none, and the read never sits on the
  // critical path of the list: the table is on screen before this arrives.
  function loadGroupMemberships() {
    if (groupMemLoaded) return Promise.resolve(groupMemCache);
    if (groupMemRequest) return groupMemRequest;
    groupMemRequest = adminSessionReady.then(function () {
      return api('/api/admin/groups/memberships');
    }).then(function (data) {
      groupMemCache = data && data.available === true ? data : null;
      groupMemLoaded = Boolean(groupMemCache);
      groupMemRequest = null;
      if (groupMemCache && Array.isArray(adminProductsCache)) renderAdminProducts();
      return groupMemCache;
    }, function () {
      groupMemCache = null;
      groupMemLoaded = false;
      groupMemRequest = null;
      return null;
    });
    return groupMemRequest;
  }

  // A group write changes which works are filed, so the catalogue's copy of that fact is dropped rather than patched:
  // the next list re-reads the truth from the server.
  function forgetGroupMemberships() {
    groupMemLoaded = false;
    groupMemRequest = null;
    groupMemCache = null;
  }

  function groupMembershipsOf(product) {
    var id = product && product.id;
    if (!id || !groupMemCache || !groupMemCache.memberships) return null;
    return groupMemCache.memberships[id] || [];
  }

  function groupNames(list) {
    var names = list.slice(0, 3).map(function (item) { return item.title && item.title.fa ? item.title.fa : item.slug; }).join('، ');
    return list.length > 3 ? names + ' و ' + faNumber(list.length - 3) + ' دیگر' : names;
  }

  // A work already carrying a category is the one membership the Owner cannot add by surprise, so the editor names the
  // category it will collide with before the write leaves, from the same index the artwork rows read.
  function groupCategoryHeld(productId) {
    var list = groupMemCache && groupMemCache.memberships ? groupMemCache.memberships[String(productId || '')] : null;
    if (!Array.isArray(list)) return null;
    var held = list.filter(function (item) { return item.kind === 'category'; });
    return held.length ? held[0] : null;
  }

  // One short line per row: the collections that file this work and the category it carries. "بدون مجموعه و دسته" is
  // stated as such, because an unfiled work is the fact that makes creating a group worth doing.
  function groupUsageLine(product) {
    var list = groupMembershipsOf(product);
    if (!list) return '';
    if (groupMemCache.complete === false) return 'بررسی گروه‌ها کامل نشد';
    var collections = list.filter(function (item) { return item.kind === 'collection'; });
    var categories = list.filter(function (item) { return item.kind === 'category'; });
    var parts = [];
    if (collections.length) parts.push(faNumber(collections.length) + ' مجموعه: ' + groupNames(collections));
    if (categories.length) parts.push('دسته: ' + groupNames(categories));
    return parts.length ? parts.join(' · ') : 'بدون مجموعه و دسته';
  }

  function faNumber(value) {
    return new Intl.NumberFormat('fa-IR').format(Number(value || 0));
  }

  // An untranslated field is not a broken record: the page serves that field from the other language, and only falls
  // back to the reference text when neither side is written. It is still a decision the owner has not made, so a row
  // says how many of the three copy fields each language really carries. Both numbers come from the list payload this
  // panel already holds, so a catalog of any size costs no extra request.
  function translatedFieldCount(record) {
    var value = record && typeof record === 'object' ? record : {};
    var count = 0;
    if (String(value.title || '').trim()) count += 1;
    if (String(value.description || '').trim()) count += 1;
    if (Array.isArray(value.specs) && value.specs.length) count += 1;
    return count;
  }

  function productLanguageLine(product) {
    var translations = product.translations && typeof product.translations === 'object' ? product.translations : {};
    return 'فارسی ' + faNumber(translatedFieldCount(translations.fa)) + ' از ۳ متن · انگلیسی '
      + faNumber(translatedFieldCount(translations.en)) + ' از ۳ متن';
  }

  function specLine(specs) {
    return specPairs(specs, ' — ');
  }

  // What a reader in one language is actually served for one copy field, following the same order the public renderer
  // uses: the language asked for, then the other language, then the reference record. The panel names the source rather
  // than leaving the row empty, so an unwritten side reads as a decision still to make instead of a page gone blank.
  function productCopyText(product, language, key, referenceLabel) {
    var translations = product.translations && typeof product.translations === 'object' ? product.translations : {};
    var other = language === 'fa' ? 'en' : 'fa';
    var otherName = other === 'fa' ? 'فارسی' : 'انگلیسی';
    var wanted = translations[language] || {};
    var fallback = translations[other] || {};
    if (key === 'specs') {
      if (Array.isArray(wanted.specs) && wanted.specs.length) return specLine(wanted.specs);
      if (Array.isArray(fallback.specs) && fallback.specs.length) return 'برگشت به مشخصات ' + otherName;
      return referenceLabel;
    }
    if (String(wanted[key] || '').trim()) return String(wanted[key]);
    if (String(fallback[key] || '').trim()) {
      return 'برگشت به ' + (key === 'title' ? 'نام ' : 'توضیح ') + otherName;
    }
    return referenceLabel;
  }

  function studioPageNames(pages) {
    var names = pages.slice(0, 3).map(function (page) { return page.slug; }).join('، ');
    return pages.length > 3 ? names + ' و ' + faNumber(pages.length - 3) + ' دیگر' : names;
  }

  // One short line per row: how many studio pages name this work, whether any of them is live, and whether the work has
  // an artwork page. "No studio use" is stated as such, because the absence is the fact that makes a rename safe.
  function studioUsageLine(product) {
    var references = studioRefsOf(product);
    if (!references) return '';
    if (studioRefsCache.complete === false) return 'بررسی استودیو کامل نشد';
    var parts = [];
    if (references.listingPages.length) {
      parts.push(faNumber(references.listingPages.length) + ' صفحه: ' + studioPageNames(references.listingPages));
      if (references.publishedPages) parts.push('زنده در ' + faNumber(references.publishedPages));
    }
    if (references.artworkPage) parts.push('صفحهٔ اثر');
    return parts.length ? parts.join(' · ') : 'بدون استفاده در استودیو';
  }

  // The Persian mirror of the server guard, built from the same index the row shows. The refusal itself stays the
  // server's: this only says, before and after, what that refusal will be about.
  function studioRefusalMessage(product, verb) {
    var action = verb === 'delete' ? 'حذف' : 'تغییر شناسه';
    var references = studioRefsOf(product);
    if (!references) {
      return 'تا وقتی صفحه‌های استودیو خوانده نشده‌اند، ' + action + ' انجام نمی‌شود. یک بار فهرست آثار را تازه کنید.';
    }
    if (studioRefsCache.complete === false) {
      return 'بیش از ' + faNumber(studioRefsCache.scanned) + ' صفحه در استودیو ثبت است، پس نمی‌توان مطمئن شد که این اثر هیچ‌جا نام برده نشده. '
        + 'پیش از ' + action + '، صفحه‌های استودیو را کم کنید.';
    }
    var parts = [];
    if (references.listingPages.length) {
      parts.push(faNumber(references.listingPages.length) + ' صفحهٔ استودیو این اثر را نام می‌برد: '
        + studioPageNames(references.listingPages)
        + (references.publishedPages ? ' (' + faNumber(references.publishedPages) + ' صفحهٔ زنده)' : '')
        + '.');
    }
    if (references.artworkPage) parts.push('صفحهٔ اثری به شناسهٔ «' + references.artworkPage.slug + '» در استودیو باز است.');
    if (!parts.length) return '';
    parts.push(verb === 'delete'
      ? 'تا این صفحه‌ها اثر را ندارند، حذف ممکن نیست؛ اگر فقط نباید دیده شود، اثر را پنهان کنید.'
      : 'اول شناسه را در همان صفحه‌ها عوض کنید، سپس شناسهٔ اثر را.');
    return parts.join(' ');
  }

  // The server refuses a detached write in its own English guard text; the panel answers in Persian. Both describe the
  // same condition because the panel read the same index the guard reads.
  function productRefusalText(error, product, verb) {
    var message = error && error.message ? String(error.message) : '';
    if (!/studio/i.test(message)) return message;
    return studioRefusalMessage(product, verb) || message;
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
    closeProductDetail();
    closeArtworkPreview();
    var loadingRow = document.createElement('tr');
    var loadingCell = document.createElement('td');
    loadingCell.colSpan = 5;
    loadingCell.textContent = 'در حال دریافت فهرست آثار...';
    loadingRow.appendChild(loadingCell);
    body.appendChild(loadingRow);

    adminProductsRequest = adminSessionReady.then(function () {
      return api('/api/admin/products');
    }).then(function (data) {
      if (!data || !Array.isArray(data.products)) throw new Error('ساختار پاسخ فهرست آثار معتبر نیست.');
      adminProductsCache = data.products;
      renderAdminProducts();
      adminProductsLoaded = true;
      adminProductsRequest = null;
      loadGroupMemberships();
      return loadStudioReferences();
    }).catch(function (error) {
      body.textContent = '';
      count.textContent = 'خطا در دریافت آثار';
      var errorRow = document.createElement('tr');
      var errorCell = document.createElement('td');
      errorCell.colSpan = 5;
      errorCell.textContent = error.message || 'فهرست آثار دریافت نشد.';
      errorRow.appendChild(errorCell);
      body.appendChild(errorRow);
      adminProductsRequest = null;
    });
    return adminProductsRequest;
  }

  function deleteAdminProduct(product) {
    if (adminProductSavePending || !product || !product.id) return;
    var title = String(product.title || product.slug || product.id);
    // The guard the server will run is shown here first, in Persian, so the owner is never asked to confirm a delete
    // that cannot happen. A stale cache still reaches the server, which decides on its own read.
    var refusal = studioRefusalMessage(product, 'delete');
    if (refusal && studioRefsOf(product)) {
      showProductFormMessage(refusal, true);
      return;
    }
    if (typeof window.confirm === 'function' && !window.confirm('اثر «' + title + '» حذف شود؟ حذف فقط برای اثری که ورودی یا پرداخت ندارد ممکن است. '
      + 'پیوند این اثر با کتابخانهٔ تصویر برداشته می‌شود؛ خود فایل‌ها در کتابخانه می‌مانند. ' + groupDeleteSentence(product))) return;
    setProductFormBusy(true);
    showProductFormMessage('در حال حذف اثر...', false);
    adminSessionReady.then(function () {
      return api('/api/admin/products/' + encodeURIComponent(product.id), { method: 'DELETE' });
    }).then(function () {
      adminProductsLoaded = false;
      adminProductsRequest = null;
      adminProductsCache = null;
      forgetStudioReferences();
      forgetGroupMemberships();
      setProductFormBusy(false);
      return loadAdminProducts().then(function () {
        showProductFormMessage(adminProductsLoaded ? 'اثر حذف شد.' : 'اثر حذف شد، اما تازه‌سازی فهرست ناموفق بود.', !adminProductsLoaded);
      });
    }).catch(function (error) {
      setProductFormBusy(false);
      showProductFormMessage(productRefusalText(error, product, 'delete') || 'حذف اثر انجام نشد.', true);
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

  function specPairs(specs, separator) {
    return Array.isArray(specs)
      ? specs.map(function (spec) { return String(spec.label || '') + ': ' + String(spec.value || ''); }).join(separator)
      : '';
  }

  function specsToTextarea(specs) {
    return specPairs(specs, '\n');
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
    if (heading) heading.textContent = product ? 'ویرایش اثر' : 'اثر تازه';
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
    if (heading) heading.textContent = 'اثر تازه';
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
      var action = button.dataset.productAction;
      if (action === 'delete') deleteAdminProduct(product);
      else if (action === 'preview') openArtworkPreview(product);
      else if (action === 'detail') showProductDetail(product);
      else if (action === 'images') openMediaAttachForProduct(String(product.id));
      else openProductEditor(product);
    });
    var searchInput = document.getElementById('product-search');
    if (searchInput) {
      searchInput.addEventListener('input', function () {
        if (Array.isArray(adminProductsCache)) renderAdminProducts();
      });
    }
    ['product-auction-filter', 'product-visibility-filter', 'product-sort'].forEach(function (id) {
      var field = document.getElementById(id);
      if (!field) return;
      field.addEventListener('change', function () {
        if (Array.isArray(adminProductsCache)) renderAdminProducts();
      });
    });
    var detailClose = document.getElementById('product-detail-close');
    var showcaseButton = document.getElementById('showcase-preview');
    if (showcaseButton) showcaseButton.addEventListener('click', openShowcasePreview);
    if (detailClose) detailClose.addEventListener('click', closeProductDetail);
    var previewClose = document.getElementById('artwork-preview-close');
    if (previewClose) previewClose.addEventListener('click', closeArtworkPreview);
    ['desktop', 'tablet', 'mobile'].forEach(function (name) {
      var button = document.getElementById('artwork-device-' + name);
      if (button) button.addEventListener('click', function () { setArtworkDevice(name); });
    });
    ['fa', 'en'].forEach(function (name) {
      var button = document.getElementById('artwork-lang-' + name);
      if (button) button.addEventListener('click', function () { setArtworkPreviewLang(name); });
    });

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
      // The guard runs against the slug the studio pages still name, not the one being typed, so the record is taken
      // from the cache while it still holds the old value.
      var editedProduct = id ? (adminProductsCache || []).filter(function (item) { return item && item.id === id; })[0] : null;
      setProductFormBusy(true);
      showProductFormMessage('در حال ذخیرهٔ اثر...', false);
      adminSessionReady.then(function () { return api(path, { method: method, body: payload }); }).then(function (data) {
        if (!data || !data.product) throw new Error('پاسخ ذخیرهٔ اثر معتبر نیست.');
        adminProductsLoaded = false;
        adminProductsRequest = null;
        adminProductsCache = null;
        forgetStudioReferences();
        setProductFormBusy(false);
        closeProductEditor();
        return loadAdminProducts().then(function () {
          showProductFormMessage(adminProductsLoaded
            ? (id ? 'اثر به‌روزرسانی شد.' : 'اثر ساخته شد.')
            : 'اثر ذخیره شد، اما تازه‌سازی فهرست ناموفق بود.', !adminProductsLoaded);
        });
      }).catch(function (error) {
        setProductFormBusy(false);
        var message = error && error.message ? error.message : '';
        if (/slug/i.test(message) && /(already in use|unique)/i.test(message)) message = 'این شناسهٔ پیوند قبلاً استفاده شده است؛ شناسهٔ دیگری انتخاب کنید.';
        else if (/studio/i.test(message)) message = productRefusalText(error, editedProduct, 'rename') || message;
        showProductFormMessage(message || 'ذخیرهٔ اثر انجام نشد.', true);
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
      // Audit item 11: the row cap is carried in response headers, not in the file, so the bytes stay a plain CSV.
      // A server that reports nothing is read as a complete export rather than guessed at.
      var exportLimit = response.headers.get('X-Export-Limit') || '';
      var exportTruncated = response.headers.get('X-Export-Truncated') === 'true';
      return response.blob().then(function (blob) {
        return { blob: blob, truncated: exportTruncated, limit: exportLimit };
      });
    }).then(function (result) {
      var downloadUrl = URL.createObjectURL(result.blob);
      var link = document.createElement('a');
      link.href = downloadUrl;
      link.download = 'zarbang-entries.csv';
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(function () { URL.revokeObjectURL(downloadUrl); }, 0);
      if (toast) {
        toast.textContent = result.truncated
          ? 'خروجی CSV دریافت شد، اما سرور تنها '
            + String(result.limit || '5000').replace(/\d/g, function (digit) { return '۰۱۲۳۴۵۶۷۸۹'[Number(digit)]; })
            + ' ردیف جدیدتر را صادر کرده و ردیف‌های قدیمی‌تر در این فایل نیستند؛ برای بقیه فیلتر زمانی یا محصولی بزنید.'
          : '\u062e\u0631\u0648\u062c\u06cc CSV \u062f\u0631\u06cc\u0627\u0641\u062a \u0634\u062f.';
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

  // Phase E4: the media library. This panel files a picture, describes it, and shows how artworks use it. The Owner
  // chose the byte store on 2026-12-28 (docs/media-storage-platform-review.md), so the upload route and the byte route
  // are real, and every statement about them below is read from the server rather than asserted here: the status route
  // answers with the backend's own reason and the size ceiling it enforces, the detail route answers with whether this
  // one row can be served, and the assets route answers 503 with the migration it is waiting for.
  var mediaList = null;
  var mediaListRequest = null;
  var mediaStatusData = null;
  var mediaSelectedId = '';
  var mediaDetail = null;
  var mediaDetailRequest = null;
  // Which artwork the in-flight or last-accepted detail read belongs to. A second click while the first read is
  // running must not be answered with the first file's detail: the card, the label fields and every write that reads
  // them belong to whatever this says.
  var mediaDetailRequestId = '';
  var mediaFilters = { q: '', format: '', usage: '', sort: 'recent' };
  var mediaWritePending = false;
  var mediaSearchTimer = null;
  var mediaAttachProductId = '';
  var mediaAttachChoice = { main: null, cover: null, gallery: [] };
  var mediaAttachLoaded = false;
  var mediaFormatLabels = { png: 'PNG', jpeg: 'JPEG', webp: 'WebP', avif: 'AVIF' };
  var mediaSlotLabels = { main: 'تصویر اصلی', cover: 'کاور', gallery: 'گالری' };

  // The Worker answers in English everywhere, and api() hands that sentence to the panel unchanged. Every other admin
  // surface names its own Persian versions of what it can receive (CUSTOMER_ERROR_SENTENCES does this for accounts),
  // because a Persian screen that prints «Another window changed this image first» has told the Owner nothing about
  // what to do. The table is matched by prefix so a sentence that carries a backend key or an id at the end still
  // resolves; anything unmapped is passed through rather than hidden, because a wrong translation of a refusal is
  // worse than an English one the Owner can report.
  var MEDIA_SERVER_TEXTS = [
    ['Media storage is unavailable; migration 0021', 'کتابخانه در این پایگاه‌داده نصب نشده است؛ مهاجرت 0021_media_library.sql اعمال نشده است.'],
    ['Media import is unavailable: no media backend is selected', 'هیچ محل نگهداری فایل انتخاب نشده است، پس نه فایلی ثبت می‌شود و نه تصویری سرو می‌شود.'],
    ['The sample backend stores descriptions only', 'بک‌اند نمونه فقط توصیف را نگه می‌دارد؛ هیچ مسیری برای فایل در این محیط پیکربندی نشده است.'],
    ['Media bytes are not served in this environment', 'فایل در این محیط سرو نمی‌شود.'],
    ['The r2 backend is selected but no R2 bucket is bound', 'بک‌اند r2 انتخاب شده است، اما هیچ بکتی به نام MEDIA_BUCKET بسته نشده؛ پس فایلی خوانده یا نوشته نمی‌شود.'],
    ['Media storage is unavailable:', 'محل نگهداری فایل در این استقرار در دسترس نیست؛ بکت MEDIA_BUCKET بسته نشده است.'],
    ['Masters are read from the bound R2 bucket', 'فایل‌های اصلی از بکت بسته‌شده خوانده می‌شوند و کلید هر فایل از اثر انگشت خودش ساخته می‌شود.'],
    ['Stored as the master under ', 'خودِ فایل در محل نگهداری زیر همین کلید ذخیره شده است.'],
    ['This row does not carry a derived digest key', 'این ردیف کلید اشتقاقی ندارد، پس فایلی برایش خوانده نمی‌شود.'],
    ['This media backend holds no bytes', 'این بک‌اند فایل را نگه نمی‌دارد، پس تصویری برای نمایش وجود ندارد.'],
    ['The stored file for this image is missing from the bucket', 'خودِ فایل در محل نگهداری پیدا نشد؛ توصیف باقی است اما فایل رفته است. این مورد را گزارش کنید.'],
    ['Only PNG, JPEG, WebP or AVIF images are accepted', 'تنها تصویرهای PNG، JPEG، WebP یا AVIF پذیرفته می‌شوند. قالب از سرِ فایل خوانده می‌شود، نه از نام آن.'],
    ['The uploaded file is empty', 'فایلی که انتخاب کرده‌اید خالی است.'],
    ['The uploaded file is larger than the media library accepts', 'این فایل از سقف اندازهٔ کتابخانه بزرگ‌تر است.'],
    ['Media upload is larger than the library accepts', 'این فایل از سقف اندازهٔ کتابخانه بزرگ‌تر است.'],
    ['Media upload must carry a file', 'ارسال باید یک فایل داشته باشد.'],
    ['Media upload contains unsupported fields', 'فرم آپلود تنها فایل، برچسب و متن جایگزین را می‌پذیرد.'],
    ['Media upload body is not readable as a form', 'بدنهٔ ارسال به شکل فرم خوانده نشد؛ دوباره امتحان کنید.'],
    ['Media upload body must be multipart/form-data', 'ارسال فایل باید با بدنهٔ چندبخشی انجام شود.'],
    ['Media upload field ', 'فیلد متنی ارسال باید رشته باشد.'],
    ['The r2 backend stores real files', 'در این بک‌اند تصویر با آپلود کردن ثبت می‌شود، نه با نوشتن توصیف؛ فرم «افزودن تصویر» را به کار ببرید.'],
    ['Media import needs a production-capable backend', 'ثبت تصویر به بک‌اندی نیاز دارد که برای محیط عملیاتی آماده است.'],
    ['Another window changed this image first', 'پنجرهٔ دیگری پیش از این، همین تصویر را تغییر داد. فهرست تازه شد؛ دوباره امتحان کنید.'],
    ['This image is still attached to an artwork', 'این تصویر هنوز نامِ یک اثر است؛ اول آن را جدا کنید، بعد حذفش کنید.'],
    ['The same file appears twice in one import', 'یک فایل دو بار در همین ارسال آمده است.'],
    ['The gallery holds at most ', 'گالری هر اثر بیش از سقف مجاز تصویر دارد.'],
    ['Media asset not found', 'تصویری با این شناسه در کتابخانه نیست.'],
    ['This image is not in the library', 'تصویری که نام برده‌اید در کتابخانه نیست.'],
    ['Product not found', 'اثری با این شناسه پیدا نشد.'],
    ['Not found', 'چیزی با این نشانی پیدا نشد.'],
    ['Media label is required', 'برچسب تصویر لازم است.'],
    ['Media label is too long', 'برچسب از سقف مجاز بلندتر است.'],
    ['Alt text (', 'متن جایگزین نمی‌تواند خالی باشد اگر نوشته می‌شود و از سقف مجاز بلندتر نباشد.'],
    ['File size is out of range', 'اندازهٔ فایل خارج از مجاز است.'],
    ['Width is out of range', 'پهنای تصویر خارج از مجاز است.'],
    ['Height is out of range', 'بلندای تصویر خارج از مجاز است.'],
    ['Pixel count is out of range', 'تعداد پیکسل تصویر از مجاز بیشتر است.'],
    ['Media format is not accepted', 'این قالب تصویر پذیرفته نمی‌شود.']
  ];

  function mediaServerText(value) {
    var raw = String(value || '');
    for (var index = 0; index < MEDIA_SERVER_TEXTS.length; index += 1) {
      if (raw.indexOf(MEDIA_SERVER_TEXTS[index][0]) === 0) return MEDIA_SERVER_TEXTS[index][1];
    }
    return raw;
  }

  function mediaEl(id) { return document.getElementById(id); }
  function mediaNumber(value) { return new Intl.NumberFormat('fa-IR').format(Number(value) || 0); }
  function mediaBytes(value) {
    var bytes = Number(value) || 0;
    if (bytes < 1024) return mediaNumber(bytes) + ' بایت';
    if (bytes < 1048576) return mediaNumber(Math.round(bytes / 1024)) + ' کیلوبایت';
    return mediaNumber(Math.round(bytes / 10240) / 100) + ' مگابایت';
  }
  function mediaRatio(width, height) {
    var left = Number(width) || 0;
    var right = Number(height) || 0;
    if (!left || !right) return '—';
    var remainder = left;
    var divisor = right;
    while (divisor) { var step = remainder % divisor; remainder = divisor; divisor = step; }
    return (left / remainder) + ':' + (right / remainder);
  }
  function mediaOrientation(width, height) {
    var left = Number(width) || 0;
    var right = Number(height) || 0;
    if (!left || !right) return 'ابعاد نامشخص';
    if (left === right) return 'مربع';
    return left > right ? 'افقی' : 'عمودی';
  }
  function setMediaMessage(id, text, isError) {
    var node = mediaEl(id);
    if (!node) return;
    // Every refusal this panel can show arrives here, so the server's sentence is translated on the way in rather than
    // at nine call sites. A message this file wrote in Persian matches no prefix and passes through untouched.
    node.textContent = isError ? mediaServerText(text) : String(text);
    node.classList.toggle('is-error', Boolean(isError));
  }
  function setMediaBusy(busy) {
    mediaWritePending = busy;
    ['media-refresh', 'media-save-meta', 'media-detach', 'media-delete', 'media-attach-save', 'media-gallery-add',
      'media-upload-save'].forEach(function (id) {
      var control = mediaEl(id);
      if (!control) return;
      control.disabled = busy;
      if (busy) control.setAttribute('aria-busy', 'true');
      else control.removeAttribute('aria-busy');
    });
    // Clearing a write does not by itself open the upload card: whether an upload is possible is a fact about the
    // deployment, and only the status read says so.
    if (!busy) renderMediaUploadCard();
  }
  function mediaAssetById(id) {
    return (mediaList || []).find(function (asset) { return asset && asset.id === id; }) || null;
  }
  function mediaFact(label, value, mono) {
    var wrap = document.createElement('div');
    var term = document.createElement('dt');
    term.textContent = label;
    var valueNode = document.createElement('dd');
    if (mono) {
      var code = document.createElement('code');
      code.dir = 'ltr';
      code.textContent = value;
      valueNode.appendChild(code);
    } else {
      valueNode.textContent = value;
    }
    wrap.appendChild(term);
    wrap.appendChild(valueNode);
    return wrap;
  }

  function renderMediaCallout() {
    var note = mediaEl('media-backend-note');
    if (!note) return;
    if (!mediaStatusData) { note.textContent = 'وضعیت نگهداری فایل خوانده نشده است.'; return; }
    if (!mediaStatusData.installed) {
      note.textContent = 'جدول کتابخانه در این پایگاه داده ساخته نشده است؛ این پنل تا اعمال مهاجرت 0021_media_library.sql '
        + 'فقط همان چیزی را نشان می‌دهد که سرور گزارش می‌کند.';
      return;
    }
    if (!mediaStatusData.backend) {
      note.textContent = 'هیچ محل نگهداری فایل انتخاب نشده است، بنابراین نه آپلودی پذیرفته می‌شود و نه تصویری قابل نمایش است.';
      return;
    }
    note.textContent = 'محل نگهداری انتخاب‌شده: ' + mediaStatusData.backend + ' — '
      + (mediaStatusData.servesBytes ? 'فایل قابل سرو است.' : (mediaServerText(mediaStatusData.reason) || 'فایل قابل سرو نیست.'));
  }

  function renderMediaSummary() {
    var node = mediaEl('media-summary');
    if (!node) return;
    if (!mediaStatusData || !mediaStatusData.installed) { node.textContent = 'کتابخانه نصب نشده است'; return; }
    var counts = mediaStatusData.counts || {};
    node.textContent = mediaNumber(counts.assets) + ' توصیف فایل · ' + mediaNumber(counts.attached) + ' به‌کاررفته · '
      + mediaBytes(counts.bytes);
  }

  // The upload card states only what /status proved. A missing backend, a local-only backend and a backend whose bytes
  // cannot be read are three different refusals with three different reasons, and the route answers each of them again;
  // the card's job is to not offer a control the deployment rejects, and to name the ceiling the server will enforce.
  function renderMediaUploadCard() {
    var note = mediaEl('media-upload-note');
    var status = mediaStatusData;
    var blocker = '';
    if (!status) blocker = 'وضعیت کتابخانه خوانده نشده است، پس آپلود باز نیست.';
    else if (!status.installed) blocker = 'کتابخانه در این پایگاه داده نصب نشده است.';
    else if (!status.backend) blocker = mediaServerText(status.reason) || 'هیچ محل نگهداری فایل انتخاب نشده است.';
    else if (!status.writable) blocker = 'محل نگهداری انتخاب‌شده در این محیط پذیرای فایل تازه نیست.';
    else if (!status.servesBytes) blocker = mediaServerText(status.reason) || 'فایل در این محیط سرو نمی‌شود، پس آپلود هم باز نیست.';
    if (note) {
      note.textContent = blocker
        ? blocker
        : (Number(status.maxBytes) > 0 ? 'حداکثر اندازهٔ فایل: ' + mediaBytes(status.maxBytes) + '. ' : '')
          + 'قالب‌های پذیرفته: PNG، JPEG، WebP، AVIF. ابعاد و اثر انگشت از خودِ فایل خوانده می‌شود.';
    }
    var open = !blocker && !mediaWritePending;
    [mediaEl('media-upload-save'), mediaEl('media-upload-file'), mediaEl('media-upload-label'),
      mediaEl('media-upload-alt-en'), mediaEl('media-upload-alt-fa')].forEach(function (control) {
      if (control) control.disabled = !open;
    });
  }

  function renderMediaRows() {
    var body = mediaEl('media-rows');
    var wrap = mediaEl('media-table-wrap');
    var empty = mediaEl('media-empty');
    if (!body || !wrap || !empty) return;
    var assets = mediaList || [];
    body.textContent = '';
    var filtered = assets.length !== (mediaStatusData && mediaStatusData.counts ? mediaStatusData.counts.assets : assets.length);
    var emptyTitle = mediaEl('media-empty-title');
    var emptyNote = mediaEl('media-empty-note');
    if (emptyTitle) emptyTitle.textContent = filtered ? 'تصویری با این فیلترها نیست' : 'تصویری ثبت نشده است';
    if (emptyNote) emptyNote.textContent = filtered ? 'جستجو یا فیلتر را تغییر دهید.' : 'هیچ فایلی هنوز توصیف نشده است.';
    wrap.hidden = assets.length === 0;
    empty.hidden = assets.length !== 0;
    assets.forEach(function (asset) {
      var row = document.createElement('tr');
      if (asset.id === mediaSelectedId) row.className = 'is-selected';
      var labelCell = document.createElement('td');
      var strong = document.createElement('strong');
      strong.textContent = String(asset.label || '—');
      labelCell.appendChild(strong);
      var digest = document.createElement('small');
      digest.className = 'media-digest';
      digest.dir = 'ltr';
      digest.textContent = String(asset.digest || '').slice(0, 12);
      labelCell.appendChild(digest);
      row.appendChild(labelCell);
      var dimsCell = document.createElement('td');
      var dims = document.createElement('span');
      dims.className = 'media-dims';
      dims.dir = 'ltr';
      dims.textContent = (asset.width || 0) + '×' + (asset.height || 0);
      dimsCell.appendChild(dims);
      var shape = document.createElement('small');
      shape.className = 'muted';
      shape.textContent = mediaOrientation(asset.width, asset.height) + ' ' + mediaRatio(asset.width, asset.height);
      dimsCell.appendChild(shape);
      row.appendChild(dimsCell);
      var sizeCell = document.createElement('td');
      sizeCell.textContent = mediaBytes(asset.byteLength);
      row.appendChild(sizeCell);
      var formatCell = document.createElement('td');
      var pill = document.createElement('span');
      pill.className = 'status-pill';
      pill.textContent = mediaFormatLabels[asset.format] || String(asset.format || '—');
      formatCell.appendChild(pill);
      row.appendChild(formatCell);
      var useCell = document.createElement('td');
      useCell.textContent = asset.uses ? mediaNumber(asset.uses) + ' جای' : 'بدون استفاده';
      row.appendChild(useCell);
      var actionCell = document.createElement('td');
      var actions = document.createElement('div');
      actions.className = 'row-actions';
      [['info', 'اطلاعات'], ['attach', 'اتصال']].forEach(function (pair) {
        var button = document.createElement('button');
        button.type = 'button';
        button.className = 'small-action';
        button.dataset.mediaAction = pair[0];
        button.dataset.mediaAsset = asset.id;
        button.setAttribute('aria-label', pair[1] + ' «' + String(asset.label || '') + '»');
        button.textContent = pair[1];
        actions.appendChild(button);
      });
      actionCell.appendChild(actions);
      row.appendChild(actionCell);
      body.appendChild(row);
    });
  }

  function mediaQuery() {
    var parts = [];
    if (mediaFilters.q) parts.push('q=' + encodeURIComponent(mediaFilters.q));
    if (mediaFilters.format) parts.push('format=' + encodeURIComponent(mediaFilters.format));
    if (mediaFilters.usage) parts.push('usage=' + encodeURIComponent(mediaFilters.usage));
    if (mediaFilters.sort) parts.push('sort=' + encodeURIComponent(mediaFilters.sort));
    return parts.length ? '?' + parts.join('&') : '';
  }

  function loadAdminMediaAssets() {
    var query = '/api/admin/media/assets' + mediaQuery();
    mediaListRequest = api(query).then(function (data) {
      mediaListRequest = null;
      mediaList = data && Array.isArray(data.assets) ? data.assets : [];
      renderMediaRows();
      setMediaMessage('media-status', mediaList.length
        ? mediaNumber(mediaList.length) + ' توصیف فایل خوانده شد.'
        : 'تصویری در این فهرست نیست.', false);
      return mediaList;
    }, function (error) {
      mediaListRequest = null;
      mediaList = [];
      renderMediaRows();
      setMediaMessage('media-status', error.message || 'فهرست کتابخانه خوانده نشد.', true);
      return null;
    });
    return mediaListRequest;
  }

  function loadAdminMedia(force) {
    if (mediaList && !force) { renderMediaRows(); return Promise.resolve(mediaList); }
    setMediaMessage('media-status', 'در حال خواندن کتابخانه…', false);
    var refresh = mediaEl('media-refresh');
    if (refresh) refresh.disabled = true;
    return api('/api/admin/media/status').then(function (data) {
      mediaStatusData = data && typeof data === 'object' ? data : null;
      renderMediaCallout();
      renderMediaSummary();
      renderMediaUploadCard();
      if (mediaEl('media-refresh')) mediaEl('media-refresh').disabled = false;
      if (!mediaStatusData || !mediaStatusData.installed) {
        mediaList = [];
        renderMediaRows();
        setMediaMessage('media-status', mediaStatusData && mediaStatusData.reason
          ? mediaStatusData.reason : 'کتابخانه در این پایگاه داده نصب نشده است.', true);
        return null;
      }
      return loadAdminMediaAssets();
    }, function (error) {
      if (mediaEl('media-refresh')) mediaEl('media-refresh').disabled = false;
      mediaStatusData = null;
      mediaList = null;
      renderMediaCallout();
      renderMediaSummary();
      renderMediaUploadCard();
      renderMediaRows();
      setMediaMessage('media-status', error.message || 'وضعیت کتابخانه خوانده نشد.', true);
      return null;
    });
  }

  function closeMediaDetail() {
    mediaSelectedId = '';
    mediaDetail = null;
    // Closing while a read is running retires it: an answer that arrives after the Owner closed the card must not
    // reopen it with a file nobody is looking at any more.
    mediaDetailRequestId = '';
    var card = mediaEl('media-detail-card');
    if (card) card.hidden = true;
    renderMediaRows();
  }

  function renderMediaDetail() {
    var card = mediaEl('media-detail-card');
    if (!card) return;
    if (!mediaDetail || !mediaDetail.asset) { card.hidden = true; return; }
    var asset = mediaDetail.asset;
    var delivery = mediaDetail.delivery || {};
    var uses = Array.isArray(mediaDetail.uses) ? mediaDetail.uses : [];
    card.hidden = false;
    var title = mediaEl('media-detail-title');
    if (title) title.textContent = 'اطلاعات فایل';
    var sub = mediaEl('media-detail-sub');
    if (sub) sub.textContent = String(asset.label || '—');
    var ratio = mediaEl('media-preview-ratio');
    if (ratio) ratio.textContent = (asset.width || 0) + '×' + (asset.height || 0) + ' · ' + mediaRatio(asset.width, asset.height);
    var previewNote = mediaEl('media-preview-note');
    if (previewNote) {
      previewNote.textContent = delivery.available
        ? 'آدرس فایل: ' + String(asset.objectKey || '')
        : 'فایل نمایش داده نمی‌شود: ' + (mediaServerText(delivery.reason) || 'محل نگهداری فایل انتخاب نشده است.');
    }
    var preview = mediaEl('media-preview');
    if (preview) preview.classList.toggle('is-unavailable', !delivery.available);
    // The bytes route is the authenticated Owner surface these masters live behind, so the preview is the file itself
    // rather than a copy of it: an unguessable digest key is not what keeps a private picture private.
    var previewImage = mediaEl('media-preview-image');
    if (previewImage) {
      if (delivery.available) {
        previewImage.setAttribute('src', '/api/admin/media/assets/' + encodeURIComponent(asset.id) + '/bytes');
        previewImage.alt = String(asset.label || '');
        previewImage.hidden = false;
      } else {
        previewImage.removeAttribute('src');
        previewImage.alt = '';
        previewImage.hidden = true;
      }
    }
    var facts = mediaEl('media-facts');
    if (facts) {
      facts.textContent = '';
      facts.appendChild(mediaFact('قالب', mediaFormatLabels[asset.format] || String(asset.format || '—'), false));
      facts.appendChild(mediaFact('ابعاد', (asset.width || 0) + ' در ' + (asset.height || 0) + ' پیکسل ('
        + mediaOrientation(asset.width, asset.height) + ')', false));
      facts.appendChild(mediaFact('اندازهٔ فایل', mediaBytes(asset.byteLength), false));
      facts.appendChild(mediaFact('اثر انگشت SHA-256', String(asset.digest || '—'), true));
      facts.appendChild(mediaFact('کلید فایل', String(asset.objectKey || '—'), true));
      facts.appendChild(mediaFact('توصیف در', formatAdminSessionTime(asset.addedAt), false));
      facts.appendChild(mediaFact('آخرین ویرایش', formatAdminSessionTime(asset.updatedAt) + ' · نسخه ' + mediaNumber(asset.revision), false));
      facts.appendChild(mediaFact('سرو فایل', delivery.available ? 'در دسترس' : 'ممکن نیست', false));
    }
    var label = mediaEl('media-label');
    if (label) label.value = String(asset.label || '');
    var altEn = mediaEl('media-alt-en');
    if (altEn) altEn.value = String(asset.altEn || '');
    var altFa = mediaEl('media-alt-fa');
    if (altFa) altFa.value = String(asset.altFa || '');
    var deps = mediaEl('media-deps');
    if (deps) {
      deps.textContent = '';
      uses.forEach(function (link) {
        var item = document.createElement('li');
        var name = document.createElement('strong');
        name.textContent = String(link.productTitle || link.productId || '—');
        item.appendChild(name);
        var slot = document.createElement('span');
        slot.textContent = (mediaSlotLabels[link.slot] || String(link.slot || '—'))
          + (link.slot === 'gallery' ? ' · جایگاه ' + mediaNumber(link.position) : '');
        item.appendChild(slot);
        var code = document.createElement('code');
        code.dir = 'ltr';
        code.textContent = String(link.productId || '');
        item.appendChild(code);
        deps.appendChild(item);
      });
    }
    var depsNote = mediaEl('media-deps-note');
    if (depsNote) {
      depsNote.textContent = uses.length
        ? mediaNumber(uses.length) + ' اثر این فایل را نام می‌برد. تا وقتی این فهرست خالی نباشد، حذف پذیرفته نمی‌شود.'
        : 'هیچ اثری این فایل را نام نمی‌برد.';
    }
    var detach = mediaEl('media-detach');
    if (detach) detach.disabled = mediaWritePending || uses.length === 0;
    var remove = mediaEl('media-delete');
    if (remove) remove.disabled = mediaWritePending || uses.length !== 0;
    var save = mediaEl('media-save-meta');
    if (save) save.disabled = mediaWritePending;
    setMediaMessage('media-detail-status', delivery.available
      ? 'این فایل سرو می‌شود.'
      : 'این فایل سرو نمی‌شود؛ کتابخانه فقط توصیف آن را نگه می‌دارد.', !delivery.available);
  }

  // The card between two reads: nothing of the previous file stays visible or writable. The label and alt fields are
  // the body of a metadata save, so text left in them from another asset is text that would land on the wrong file.
  function paintMediaLoading(id) {
    var card = mediaEl('media-detail-card');
    if (card) card.hidden = false;
    var title = mediaEl('media-detail-title');
    if (title) title.textContent = 'اطلاعات فایل';
    var sub = mediaEl('media-detail-sub');
    if (sub) sub.textContent = String(id || '—');
    var ratio = mediaEl('media-preview-ratio');
    if (ratio) ratio.textContent = '—';
    var previewNote = mediaEl('media-preview-note');
    if (previewNote) previewNote.textContent = '';
    var previewImage = mediaEl('media-preview-image');
    if (previewImage) {
      previewImage.removeAttribute('src');
      previewImage.alt = '';
      previewImage.hidden = true;
    }
    ['media-label', 'media-alt-en', 'media-alt-fa'].forEach(function (fieldId) {
      var field = mediaEl(fieldId);
      if (field) field.value = '';
    });
    var deps = mediaEl('media-deps');
    if (deps) deps.textContent = '';
    var depsNote = mediaEl('media-deps-note');
    if (depsNote) depsNote.textContent = '';
    ['media-detach', 'media-delete', 'media-save-meta'].forEach(function (buttonId) {
      var button = mediaEl(buttonId);
      if (button) button.disabled = true;
    });
    setMediaMessage('media-detail-status', 'در حال خواندن…', false);
  }

  function selectAdminMedia(id) {
    // The click is honoured first: the row highlight, the attach card and the gallery add all read mediaSelectedId,
    // so it must name the file the Owner pointed at, not the one whose read happens to be in flight.
    mediaSelectedId = id;
    renderMediaRows();
    if (mediaDetailRequest && mediaDetailRequestId === id) return mediaDetailRequest;
    mediaDetail = null;
    mediaDetailRequestId = id;
    paintMediaLoading(id);
    var request = api('/api/admin/media/assets/' + encodeURIComponent(id)).then(function (data) {
      // A later selection owns the card. An answer for the file before it is dropped rather than painted, and it
      // must not clear the marker of the read that is now the current one.
      if (mediaDetailRequestId !== id) return null;
      mediaDetailRequest = null;
      mediaDetailRequestId = '';
      mediaDetail = data && data.asset ? data : null;
      renderMediaDetail();
      if (!mediaDetail) setMediaMessage('media-detail-status', 'پاسخ سرور قابل خواندن نبود.', true);
      return mediaDetail;
    }, function (error) {
      if (mediaDetailRequestId !== id) return null;
      mediaDetailRequest = null;
      mediaDetailRequestId = '';
      mediaDetail = null;
      var card = mediaEl('media-detail-card');
      if (card) card.hidden = false;
      setMediaMessage('media-detail-status', error.message || 'اطلاعات فایل خوانده نشد.', true);
      return null;
    });
    mediaDetailRequest = request;
    return request;
  }

  function afterMediaWrite(message, isError) {
    setMediaBusy(false);
    if (message) setMediaMessage('media-detail-status', message, isError);
    return loadAdminMedia(true).then(function () {
      if (mediaSelectedId) return selectAdminMedia(mediaSelectedId);
      return null;
    });
  }

  function saveAdminMediaMetadata(event) {
    if (event) event.preventDefault();
    if (!mediaDetail || !mediaDetail.asset || mediaWritePending) return;
    var label = mediaEl('media-label');
    var altEn = mediaEl('media-alt-en');
    var altFa = mediaEl('media-alt-fa');
    mediaWritePending = true;
    setMediaBusy(true);
    setMediaMessage('media-detail-status', 'در حال ذخیره…', false);
    adminSessionReady.then(function () {
      return api('/api/admin/media/assets/' + encodeURIComponent(mediaDetail.asset.id), {
        method: 'PUT',
        body: {
          revision: Number(mediaDetail.asset.revision) || 1,
          label: label ? label.value.trim() : undefined,
          altEn: altEn ? altEn.value.trim() : undefined,
          altFa: altFa ? altFa.value.trim() : undefined
        }
      });
    }).then(function () {
      return afterMediaWrite('متن‌ها ذخیره شد.', false);
    }, function (error) {
      return afterMediaWrite(error.message || 'ذخیرهٔ متن‌ها انجام نشد.', true);
    });
  }

  function detachAdminMedia() {
    if (!mediaDetail || !mediaDetail.asset || mediaWritePending) return;
    var uses = Array.isArray(mediaDetail.uses) ? mediaDetail.uses : [];
    if (!uses.length) return;
    if (typeof window.confirm === 'function'
      && !window.confirm('این فایل از ' + mediaNumber(uses.length) + ' اثر جدا می‌شود. ادامه داده شود؟')) return;
    mediaWritePending = true;
    setMediaBusy(true);
    setMediaMessage('media-detail-status', 'در حال جداکردن…', false);
    adminSessionReady.then(function () {
      return api('/api/admin/media/assets/' + encodeURIComponent(mediaDetail.asset.id) + '/detach', { method: 'POST' });
    }).then(function (data) {
      var detached = data && Number(data.detached) ? Number(data.detached) : 0;
      return afterMediaWrite(mediaNumber(detached) + ' پیوند جدا شد.', false);
    }, function (error) {
      return afterMediaWrite(error.message || 'جداکردن انجام نشد.', true);
    });
  }

  function deleteAdminMedia() {
    if (!mediaDetail || !mediaDetail.asset || mediaWritePending) return;
    if (typeof window.confirm === 'function'
      && !window.confirm('توصیف این فایل حذف شود؟ خودِ فایل از محل نگهداری پاک نمی‌شود؛ این کتابخانه پاک‌کردن فایل را انجام نمی‌دهد.')) return;
    var id = mediaDetail.asset.id;
    mediaWritePending = true;
    setMediaBusy(true);
    setMediaMessage('media-detail-status', 'در حال حذف…', false);
    adminSessionReady.then(function () {
      return api('/api/admin/media/assets/' + encodeURIComponent(id), { method: 'DELETE' });
    }).then(function () {
      closeMediaDetail();
      mediaWritePending = false;
      setMediaBusy(false);
      setMediaMessage('media-status', 'توصیف فایل حذف شد.', false);
      return loadAdminMedia(true);
    }, function (error) {
      return afterMediaWrite(error.message || 'حذف انجام نشد.', true);
    });
  }

  function clearMediaUploadForm() {
    ['media-upload-label', 'media-upload-alt-en', 'media-upload-alt-fa'].forEach(function (id) {
      var field = mediaEl(id);
      if (field) field.value = '';
    });
    // A file picker keeps its selection when only the text fields are cleared, and the next send would then file the
    // old picture under whatever label the Owner typed for a different one.
    var picker = mediaEl('media-upload-file');
    if (picker) picker.value = '';
  }

  function uploadAdminMedia(event) {
    if (event) event.preventDefault();
    if (mediaWritePending) return;
    var picker = mediaEl('media-upload-file');
    var file = picker && picker.files && picker.files[0];
    if (!file) {
      setMediaMessage('media-upload-status', 'اول یک فایل تصویر انتخاب کنید.', true);
      return;
    }
    // The ceiling is the number the server published with /status, not a copy of a constant kept here. Refusing a huge
    // file before sending it is courtesy, not trust: the route checks the same thing, and it is the one that decides.
    var ceiling = Number(mediaStatusData && mediaStatusData.maxBytes) || 0;
    if (ceiling && Number(file.size) > ceiling) {
      setMediaMessage('media-upload-status', 'این فایل ' + mediaBytes(file.size) + ' است و سقف کتابخانه '
        + mediaBytes(ceiling) + ' است.', true);
      return;
    }
    var body = new FormData();
    body.append('file', file);
    body.append('label', ((mediaEl('media-upload-label') || {}).value || '').trim());
    var altEn = ((mediaEl('media-upload-alt-en') || {}).value || '').trim();
    var altFa = ((mediaEl('media-upload-alt-fa') || {}).value || '').trim();
    if (altEn) body.append('altEn', altEn);
    if (altFa) body.append('altFa', altFa);
    mediaWritePending = true;
    setMediaBusy(true);
    setMediaMessage('media-upload-status', 'در حال ارسال فایل…', false);
    adminSessionReady.then(function () {
      return apiMultipart('/api/admin/media/upload', body);
    }).then(function (data) {
      var created = data && Array.isArray(data.created) ? data.created : [];
      var existing = data && Array.isArray(data.existing) ? data.existing : [];
      var filed = created.concat(existing);
      var message;
      var isError = false;
      if (created.length) {
        // stored:false is the ordinary answer when the identical bytes are already in the bucket: this is a second label
        // for one picture, not a second copy of the file.
        message = data.stored === false
          ? 'تصویر ثبت شد. خودِ فایل پیش‌تر در محل نگهداری بود، پس نسخهٔ دومی نوشته نشد.'
          : 'تصویر ثبت شد.';
      } else if (existing.length) {
        message = 'این فایل با همین اثر انگشت از پیش در کتابخانه بود؛ ردیف تازه‌ای ساخته نشد.';
      } else {
        message = 'پاسخ کتابخانه خوانده نشد.';
        isError = true;
      }
      clearMediaUploadForm();
      setMediaMessage('media-upload-status', message, isError);
      setMediaBusy(false);
      // The list is re-read rather than patched: the row the server filed carries the format, dimensions and digest it
      // derived from the bytes, and the panel has no business guessing at any of them.
      return loadAdminMedia(true).then(function () {
        return filed.length ? selectAdminMedia(filed[0].id) : null;
      });
    }, function (error) {
      setMediaMessage('media-upload-status', error.message || 'ارسال فایل انجام نشد.', true);
      setMediaBusy(false);
      return null;
    });
  }

  function mediaProductOptions() {
    var select = mediaEl('media-attach-product');
    if (!select) return;
    var products = Array.isArray(adminProductsCache) ? adminProductsCache : [];
    var previous = mediaAttachProductId;
    select.textContent = '';
    var placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = products.length ? 'یک اثر انتخاب کنید' : 'اثری خوانده نشده است';
    select.appendChild(placeholder);
    products.forEach(function (product) {
      var option = document.createElement('option');
      option.value = String(product.id || '');
      option.textContent = String(product.title || product.slug || product.id || '—');
      select.appendChild(option);
    });
    select.value = previous && products.some(function (product) { return String(product.id) === previous; }) ? previous : '';
  }

  function mediaAssetOptions(select, selectedId, allowEmpty, emptyLabel) {
    if (!select) return;
    select.textContent = '';
    if (allowEmpty) {
      var none = document.createElement('option');
      none.value = '';
      none.textContent = emptyLabel;
      select.appendChild(none);
    }
    (mediaList || []).forEach(function (asset) {
      var option = document.createElement('option');
      option.value = asset.id;
      option.textContent = String(asset.label || asset.id) + ' · ' + (asset.width || 0) + '×' + (asset.height || 0);
      select.appendChild(option);
    });
    select.value = selectedId || '';
    if (select.value !== (selectedId || '')) select.value = '';
  }

  function renderMediaAttach() {
    var card = mediaEl('media-attach-card');
    if (!card) return;
    card.hidden = !mediaAttachLoaded;
    mediaAssetOptions(mediaEl('media-attach-main'), mediaAttachChoice.main, true, 'بدون تصویر اصلی');
    mediaAssetOptions(mediaEl('media-attach-cover'), mediaAttachChoice.cover, true, 'بدون کاور');
    var list = mediaEl('media-gallery-list');
    if (list) {
      list.textContent = '';
      mediaAttachChoice.gallery.forEach(function (id, index) {
        var asset = mediaAssetById(id);
        var item = document.createElement('li');
        var label = document.createElement('strong');
        label.textContent = (asset && asset.label) || id;
        item.appendChild(label);
        var dims = document.createElement('span');
        dims.dir = 'ltr';
        dims.textContent = asset ? (asset.width || 0) + '×' + (asset.height || 0) : '';
        item.appendChild(dims);
        var controls = document.createElement('span');
        controls.className = 'row-actions';
        [['up', '↑', index > 0], ['down', '↓', index < mediaAttachChoice.gallery.length - 1], ['remove', 'حذف', true]].forEach(function (pair) {
          var button = document.createElement('button');
          button.type = 'button';
          button.className = 'small-action';
          button.dataset.mediaGallery = pair[0];
          button.dataset.mediaAsset = id;
          button.disabled = !pair[2];
          button.setAttribute('aria-label', pair[0] === 'up' ? 'بالا بردن جایگاه ' + mediaNumber(index + 1)
            : pair[0] === 'down' ? 'پایین بردن جایگاه ' + mediaNumber(index + 1) : 'حذف از گالری');
          button.textContent = pair[1];
          controls.appendChild(button);
        });
        item.appendChild(controls);
        list.appendChild(item);
      });
    }
    var note = mediaEl('media-gallery-note');
    if (note) {
      note.textContent = mediaAttachChoice.gallery.length
        ? mediaNumber(mediaAttachChoice.gallery.length) + ' تصویر در گالری؛ ترتیب همان جایگاه ذخیره می‌شود.'
        : 'گالری خالی است.';
    }
    var add = mediaEl('media-gallery-add');
    if (add) {
      add.disabled = mediaWritePending || !mediaSelectedId
        || mediaAttachChoice.gallery.indexOf(mediaSelectedId) >= 0
        || mediaAttachChoice.gallery.length >= 25;
    }
    var save = mediaEl('media-attach-save');
    if (save) save.disabled = mediaWritePending || !mediaAttachProductId;
    var sub = mediaEl('media-attach-title');
    if (sub) sub.textContent = 'اتصال کتابخانه به اثر';
  }

  function openMediaAttach(productId) {
    mediaAttachProductId = String(productId || '');
    mediaAttachLoaded = true;
    mediaAttachChoice = { main: null, cover: null, gallery: [] };
    var card = mediaEl('media-attach-card');
    if (card) card.hidden = false;
    mediaProductOptions();
    var select = mediaEl('media-attach-product');
    if (select) select.value = mediaAttachProductId;
    renderMediaAttach();
    if (!mediaAttachProductId) {
      setMediaMessage('media-attach-status', 'برای دیدن اتصال‌ها یک اثر انتخاب کنید.', false);
      return Promise.resolve(null);
    }
    setMediaMessage('media-attach-status', 'در حال خواندن اتصال‌ها…', false);
    return api('/api/admin/media/products/' + encodeURIComponent(mediaAttachProductId)).then(function (data) {
      var media = data && data.media ? data.media : null;
      mediaAttachChoice = media
        ? {
          main: media.main && media.main.assetId ? media.main.assetId : null,
          cover: media.cover && media.cover.assetId ? media.cover.assetId : null,
          gallery: Array.isArray(media.gallery) ? media.gallery.map(function (link) { return link.assetId; }) : []
        }
        : { main: null, cover: null, gallery: [] };
      if (!mediaList || !mediaList.length) {
        return loadAdminMedia(true).then(function () {
          renderMediaAttach();
          setMediaMessage('media-attach-status', 'اتصال‌ها خوانده شد.', false);
          return media;
        });
      }
      renderMediaAttach();
      setMediaMessage('media-attach-status', 'اتصال‌ها خوانده شد.', false);
      return media;
    }, function (error) {
      setMediaMessage('media-attach-status', error.message || 'اتصال‌ها خوانده نشد.', true);
      return null;
    });
  }

  function moveMediaGallery(id, direction) {
    var index = mediaAttachChoice.gallery.indexOf(id);
    if (index < 0) return;
    var target = direction === 'up' ? index - 1 : index + 1;
    if (target < 0 || target >= mediaAttachChoice.gallery.length) return;
    var next = mediaAttachChoice.gallery.slice();
    next[target] = mediaAttachChoice.gallery[index];
    next[index] = mediaAttachChoice.gallery[target];
    mediaAttachChoice.gallery = next;
    renderMediaAttach();
  }

  function saveMediaAttach() {
    if (!mediaAttachProductId || mediaWritePending) return;
    var main = mediaEl('media-attach-main');
    var cover = mediaEl('media-attach-cover');
    mediaWritePending = true;
    setMediaBusy(true);
    setMediaMessage('media-attach-status', 'در حال ذخیره…', false);
    adminSessionReady.then(function () {
      return api('/api/admin/media/products/' + encodeURIComponent(mediaAttachProductId), {
        method: 'PUT',
        body: {
          main: main && main.value ? main.value : null,
          cover: cover && cover.value ? cover.value : null,
          gallery: mediaAttachChoice.gallery.slice()
        }
      });
    }).then(function (data) {
      mediaWritePending = false;
      setMediaBusy(false);
      var media = data && data.media ? data.media : null;
      if (media) {
        mediaAttachChoice = {
          main: media.main && media.main.assetId ? media.main.assetId : null,
          cover: media.cover && media.cover.assetId ? media.cover.assetId : null,
          gallery: Array.isArray(media.gallery) ? media.gallery.map(function (link) { return link.assetId; }) : []
        };
      }
      setMediaMessage('media-attach-status', 'اتصال‌ها ذخیره شد.', false);
      return loadAdminMedia(true).then(function () { renderMediaAttach(); });
    }, function (error) {
      mediaWritePending = false;
      setMediaBusy(false);
      setMediaMessage('media-attach-status', error.message || 'ذخیرهٔ اتصال‌ها انجام نشد.', true);
      return null;
    });
  }

  // Two ways in. From the artwork list, "تصویرها" switches to this section and loads that artwork's connections.
  // From the library list, "اتصال" opens the same card with the chosen image ready to add. The products cache is
  // lazily loaded by its own tab, so it is asked for here rather than assumed.
  function openMediaAttachForProduct(productId) {
    mediaPendingAttachProduct = String(productId || '');
    var tab = document.querySelector('[data-tab="media"]');
    if (tab) tab.click();
    return Promise.resolve(loadAdminProducts()).then(function () {
      return openMediaAttach(mediaPendingAttachProduct);
    }, function () {
      return openMediaAttach(mediaPendingAttachProduct);
    });
  }

  function showMediaAttachCard() {
    mediaAttachLoaded = true;
    mediaProductOptions();
    renderMediaAttach();
    if (!mediaList) return loadAdminMedia(true).then(function () { renderMediaAttach(); });
    return Promise.resolve(null);
  }

  function initializeAdminMediaPanel() {
    var search = mediaEl('media-search');
    if (search) {
      search.addEventListener('input', function () {
        if (mediaSearchTimer) window.clearTimeout(mediaSearchTimer);
        mediaSearchTimer = window.setTimeout(function () {
          mediaFilters.q = search.value.trim().slice(0, 80);
          loadAdminMediaAssets();
        }, 320);
      });
    }
    [['media-format', 'format'], ['media-usage', 'usage'], ['media-sort', 'sort']].forEach(function (pair) {
      var select = mediaEl(pair[0]);
      if (!select) return;
      select.addEventListener('change', function () {
        mediaFilters[pair[1]] = select.value;
        loadAdminMediaAssets();
      });
    });
    var refresh = mediaEl('media-refresh');
    if (refresh) refresh.addEventListener('click', function () { loadAdminMedia(true); });
    var rows = mediaEl('media-rows');
    if (rows) {
      rows.addEventListener('click', function (event) {
        var button = event.target.closest('button[data-media-action]');
        if (!button) return;
        var id = button.dataset.mediaAsset;
        if (!id) return;
        if (button.dataset.mediaAction === 'info') selectAdminMedia(id);
        else selectAdminMedia(id).then(showMediaAttachCard);
      });
    }
    var detailClose = mediaEl('media-detail-close');
    if (detailClose) detailClose.addEventListener('click', closeMediaDetail);
    var metaForm = mediaEl('media-meta-form');
    if (metaForm) metaForm.addEventListener('submit', saveAdminMediaMetadata);
    var uploadForm = mediaEl('media-upload-form');
    if (uploadForm) uploadForm.addEventListener('submit', uploadAdminMedia);
    ['media-label', 'media-alt-en', 'media-alt-fa'].forEach(function (id) {
      var field = mediaEl(id);
      if (!field) return;
      field.addEventListener('input', function () {
        var save = mediaEl('media-save-meta');
        if (save && !mediaWritePending) save.disabled = false;
      });
    });
    var detach = mediaEl('media-detach');
    if (detach) detach.addEventListener('click', detachAdminMedia);
    var remove = mediaEl('media-delete');
    if (remove) remove.addEventListener('click', deleteAdminMedia);
    var attachClose = mediaEl('media-attach-close');
    if (attachClose) attachClose.addEventListener('click', function () {
      mediaAttachLoaded = false;
      mediaAttachProductId = '';
      var card = mediaEl('media-attach-card');
      if (card) card.hidden = true;
    });
    var attachProduct = mediaEl('media-attach-product');
    if (attachProduct) attachProduct.addEventListener('change', function () { openMediaAttach(attachProduct.value); });
    var attachSave = mediaEl('media-attach-save');
    if (attachSave) attachSave.addEventListener('click', saveMediaAttach);
    var gallery = mediaEl('media-gallery-list');
    if (gallery) {
      gallery.addEventListener('click', function (event) {
        var button = event.target.closest('button[data-media-gallery]');
        if (!button) return;
        var id = button.dataset.mediaAsset;
        var action = button.dataset.mediaGallery;
        if (action === 'remove') {
          mediaAttachChoice.gallery = mediaAttachChoice.gallery.filter(function (item) { return item !== id; });
          renderMediaAttach();
          return;
        }
        moveMediaGallery(id, action);
      });
    }
    var galleryAdd = mediaEl('media-gallery-add');
    if (galleryAdd) galleryAdd.addEventListener('click', function () {
      if (!mediaSelectedId || mediaAttachChoice.gallery.indexOf(mediaSelectedId) >= 0) return;
      if (mediaAttachChoice.gallery.length >= 25) return;
      mediaAttachChoice.gallery = mediaAttachChoice.gallery.concat([mediaSelectedId]);
      renderMediaAttach();
    });
    ['media-attach-main', 'media-attach-cover'].forEach(function (id) {
      var select = mediaEl(id);
      if (!select) return;
      select.addEventListener('change', function () {
        mediaAttachChoice[id === 'media-attach-main' ? 'main' : 'cover'] = select.value || null;
      });
    });
  }

  var mediaPendingAttachProduct = '';

  // Phase F2 — collections and categories. One section serves both words because one table does: the kind select is the
  // only place the Owner chooses which rule applies, and the database refuses the violation — a second category on one
  // work, a published group with nothing in it, a membership rewritten in place — rather than trusting this panel to
  // have said so first. Nothing here uploads, prices or hides anything: a group is a way of naming works, and the
  // visitor's projection of it is a separate read behind the gate that already decides what a visitor may see.
  var groupList = null;
  var groupListRequest = null;
  var groupLimits = { maxWorks: 100, listMax: 200 };
  var groupFilters = { q: '', kind: '', status: '' };
  var groupSearchTimer = null;
  var groupWritePending = false;
  var groupEditorOpen = false;
  var groupEditId = '';
  var groupEditSlug = '';
  var groupEditRev = 0;
  var groupEditStatus = 'draft';
  var groupEditWorks = [];
  var groupEditSavedWorks = '';
  var groupKindLabels = { collection: 'مجموعه', category: 'دسته‌بندی' };
  var groupStatusLabels = { draft: 'پیش‌نویس', published: 'منتشرشده' };
  var groupPositionMax = 999;

  function groupEl(id) { return document.getElementById(id); }
  function groupNumber(value) { return new Intl.NumberFormat('fa-IR').format(Number(value) || 0); }
  function groupFieldValue(id) {
    var node = groupEl(id);
    return node && typeof node.value === 'string' ? node.value : '';
  }

  function setGroupMessage(id, text, isError) {
    var node = groupEl(id);
    if (!node) return;
    node.textContent = text;
    node.classList.toggle('is-error', Boolean(isError));
  }

  // A disabled control is the honest affordance here: kind cannot change after the row exists, and there is no
  // membership to save before the group itself has been written.
  function syncGroupControls() {
    var pending = groupWritePending;
    var saved = Boolean(groupEditId);
    var set = function (id, disabled) { var node = groupEl(id); if (node) node.disabled = disabled; };
    set('group-refresh', pending);
    set('group-new', pending);
    set('group-save', pending || !groupEditorOpen);
    set('group-publish', pending || !saved);
    set('group-delete', pending || !saved);
    set('group-work-pick', pending || !saved);
    set('group-works-save', pending || !saved || groupEditWorks.join(',') === groupEditSavedWorks);
    var kind = groupEl('group-kind');
    if (kind) kind.disabled = !pending && saved;
  }

  function groupBusy(busy, text) {
    groupWritePending = Boolean(busy);
    syncGroupControls();
    if (text) setGroupMessage('group-edit-status', text, false);
  }

  function groupQuery() {
    var parts = [];
    if (groupFilters.q) parts.push('q=' + encodeURIComponent(groupFilters.q));
    if (groupFilters.kind) parts.push('kind=' + encodeURIComponent(groupFilters.kind));
    if (groupFilters.status) parts.push('status=' + encodeURIComponent(groupFilters.status));
    return parts.length ? '?' + parts.join('&') : '';
  }

  // The studio half of the group panel. A group's membership is a foreign key and follows it anywhere, but a
  // collection block stores the group's slug inside its own document, and that is the one thing a rename or a delete
  // cannot carry along. The panel reads the same cached index the products panel uses, so a row and the server's guard
  // answer from one scan rather than from two opinions.
  function groupStudioRefs(slug) {
    if (!slug || !studioRefsCache || !studioRefsCache.groups) return null;
    return studioRefsCache.groups[slug] || { listingPages: [], publishedPages: 0 };
  }

  function groupStudioLine(slug) {
    if (!studioRefsCache) return '';
    if (studioRefsCache.complete === false) return 'بررسی استودیو کامل نشد';
    var references = groupStudioRefs(slug);
    if (!references) return 'استودیو خوانده نشده';
    if (!references.listingPages.length) return 'بدون استفاده در استودیو';
    return faNumber(references.listingPages.length) + ' صفحهٔ استودیو: ' + studioPageNames(references.listingPages)
      + (references.publishedPages ? ' (زنده در ' + faNumber(references.publishedPages) + ')' : '');
  }

  // The Persian mirror of assertGroupDetached, from the same index the guard reads. An unread studio is not an empty
  // one: the panel waits for the read instead of guessing that a rename is safe.
  function groupStudioRefusal(slug, verb) {
    var action = verb === 'delete' ? 'حذف' : 'تغییر شناسه';
    if (!studioRefsCache) {
      return 'تا وقتی صفحه‌های استودیو خوانده نشده‌اند، ' + action + ' انجام نمی‌شود. یک بار فهرست گروه‌ها را تازه کنید.';
    }
    if (studioRefsCache.complete === false) {
      return 'بیش از ' + faNumber(studioRefsCache.scanned) + ' صفحه در استودیو ثبت است، پس نمی‌توان مطمئن شد که این گروه '
        + 'هیچ‌جا نام برده نشده. پیش از ' + action + '، صفحه‌های استودیو را کم کنید.';
    }
    var references = groupStudioRefs(slug);
    if (!references || !references.listingPages.length) return '';
    return faNumber(references.listingPages.length) + ' صفحهٔ استودیو این گروه را نام می‌برد: '
      + studioPageNames(references.listingPages)
      + (references.publishedPages ? ' (' + faNumber(references.publishedPages) + ' صفحهٔ زنده)' : '')
      + '. ' + (verb === 'delete'
        ? 'تا از آن صفحه‌ها برداشته نشود، حذف ممکن نیست؛ اگر فقط نباید دیده شود، انتشارش را بردارید.'
        : 'اول نام را در همان صفحه‌ها عوض کنید، سپس شناسهٔ گروه را.');
  }

  // The server refuses in its own English guard text; the panel answers in Persian. Only the sentences this surface can
  // actually cause are rewritten — everything else reaches the Owner as the server said it.
  function groupServerText(error) {
    var message = error && error.message ? String(error.message) : '';
    if (!message) return 'کار انجام نشد.';
    if (/0022|has not been applied|no such table/i.test(message)) {
      return 'مجموعه‌ها در این پایگاه داده موجود نیستند: مهاجرت 0022_work_groups.sql هنوز اعمال نشده است. '
        + 'تا اعمال آن، این پنل نه گروهی را خالی نشان می‌دهد و نه چیزی می‌نویسد.';
    }
    // The server names the pages in its own sentence; the panel keeps those Latin slugs and says what to do with them.
    // Rewriting the whole thing from the client cache would be a second opinion about a write that already happened.
    if (/Studio pages still name this group/i.test(message)) {
      return 'استودیو هنوز این گروه را نام می‌برد، پس کار انجام نشد: ' + message.replace(/^.*:\s*/, '');
    }
    if (/Too many studio pages/i.test(message)) {
      return 'صفحه‌های استودیو بیشتر از آن است که بتوان مطمئن شد این گروه هیچ‌جا نام برده نشده؛ '
        + 'پیش از این کار، صفحه‌های استودیو را کم کنید.';
    }
    if (/revision|changed since|another window/i.test(message)) {
      return 'این گروه پس از بارگذاری این پنل عوض شده است. «تازه‌سازی» بزنید و دوباره بخواهید.';
    }
    if (/no works yet|cannot be published/i.test(message)) {
      return 'گروهی که هیچ اثری ندارد منتشر نمی‌شود؛ اول دست‌کم یک اثر اضافه کنید.';
    }
    if (/created as a draft/i.test(message)) return 'گروه همیشه به‌صورت پیش‌نویس ساخته می‌شود.';
    if (/at most one category/i.test(message)) {
      return 'این اثر هم‌اکنون یک دسته‌بندی دارد؛ تا از همان دسته برداشته نشده، دستهٔ دومی نمی‌گیرد.';
    }
    if (/back-stamped/i.test(message)) return 'گروه نمی‌تواند پیش از زمان ساخت خود تاریخ بخورد.';
    if (/same position/i.test(message)) return 'دو اثر نمی‌توانند یک ترتیب داشته باشند.';
    if (/already used/i.test(message)) return 'این شناسهٔ پیوند را گروه دیگری دارد.';
    if (/must be lowercase/i.test(message)) {
      return 'شناسهٔ پیوند فقط حرف کوچک لاتین، رقم و خط تیره است و با حرف یا رقم شروع می‌شود.';
    }
    if (/must name catalogue ids|not in the database|Unknown work/i.test(message)) {
      return 'یکی از آثار در فهرست نیست. فهرست آثار را تازه کنید و دوباره بچینید.';
    }
    if (/is required|must be text|too long|must not contain markup/i.test(message)) {
      return 'نام یا شناسهٔ گروه کامل نیست یا طولش از حد مجاز بیشتر است.';
    }
    if (/must be between/i.test(message)) return 'ترتیب نمایش باید عددی بین ۰ تا ' + groupNumber(groupPositionMax) + ' باشد.';
    if (/must be confirmed/i.test(message)) return 'انتشار یا لغو انتشار باید تأیید شود.';
    if (/not found/i.test(message)) return 'گروه پیدا نشد؛ شاید حذف شده باشد.';
    return message;
  }

  function groupFiltersActive() {
    return Boolean(groupFilters.q || groupFilters.kind || groupFilters.status);
  }

  function renderGroupCallout() {
    var note = groupEl('group-model-note');
    if (!note) return;
    if (!groupList) {
      note.textContent = 'تا وقتی فهرست گروه‌ها خوانده نشود، چیزی دربارهٔ نوع‌ها یا قاعدهٔ آن‌ها گفته نمی‌شود.';
      return;
    }
    note.textContent = 'نوع یک گروه پس از ساخت عوض نمی‌شود: «مجموعه» دستی و ترتیب‌دار است و یک اثر می‌تواند در چند مجموعه باشد؛ '
      + '«دسته‌بندی» یک برچسب است و هر اثر حداکثر یکی دارد. منتشرکردن گروه هیچ اثری را زنده نمی‌کند — اثری که پنهان یا '
      + 'پیش‌نویس باشد در شمار گروه می‌آید ولی برای بازدیدکننده دیده نمی‌شود.';
  }

  function renderGroupSummary() {
    var node = groupEl('group-summary');
    if (!node) return;
    if (!groupList) { node.textContent = 'خوانده نشده'; return; }
    var collections = 0;
    var categories = 0;
    var published = 0;
    groupList.forEach(function (group) {
      if (group.kind === 'category') categories += 1; else collections += 1;
      if (group.status === 'published') published += 1;
    });
    node.textContent = (groupFiltersActive() ? 'در این خواندن: ' : '')
      + groupNumber(collections) + ' مجموعه و ' + groupNumber(categories) + ' دسته · '
      + groupNumber(published) + ' منتشرشده';
  }

  function renderGroupRows() {
    var body = groupEl('group-rows');
    var wrap = groupEl('group-table-wrap');
    var empty = groupEl('group-empty');
    if (!body || !wrap || !empty) return;
    var groups = groupList || [];
    body.textContent = '';
    wrap.hidden = groups.length === 0;
    empty.hidden = groups.length !== 0 || groupList === null;
    var emptyTitle = groupEl('group-empty-title');
    var emptyNote = groupEl('group-empty-note');
    if (emptyTitle) emptyTitle.textContent = groupFiltersActive() ? 'گروهی با این فیلترها نیست' : 'گروهی ثبت نشده است';
    if (emptyNote) {
      emptyNote.textContent = groupFiltersActive()
        ? 'جستجو یا فیلتر را تغییر دهید.'
        : 'هنوز مجموعه یا دسته‌بندی‌ای ساخته نشده است.';
    }
    groups.forEach(function (group) {
      var row = document.createElement('tr');
      if (group.id === groupEditId) row.className = 'is-selected';
      var nameCell = document.createElement('td');
      var strong = document.createElement('strong');
      strong.textContent = String((group.title && group.title.fa) || group.slug || '—');
      nameCell.appendChild(strong);
      var en = document.createElement('small');
      en.dir = 'ltr';
      en.textContent = String((group.title && group.title.en) || '');
      nameCell.appendChild(en);
      var slug = document.createElement('small');
      slug.className = 'group-slug';
      slug.dir = 'ltr';
      slug.textContent = String(group.slug || '');
      nameCell.appendChild(slug);
      // Text in an existing cell, not a column, exactly as the catalogue row does it: the studio read arrives after the
      // table and repaints the rows, so no filter or keystroke costs a request, and a row never claims a use the
      // panel cannot prove.
      var studioLine = document.createElement('small');
      studioLine.className = 'group-studio-usage';
      studioLine.textContent = groupStudioLine(group.slug);
      if (studioLine.textContent) nameCell.appendChild(studioLine);
      row.appendChild(nameCell);
      var kindCell = document.createElement('td');
      var kindPill = document.createElement('span');
      kindPill.className = 'group-kind is-' + (group.kind === 'category' ? 'category' : 'collection');
      kindPill.textContent = groupKindLabels[group.kind] || String(group.kind || '—');
      kindCell.appendChild(kindPill);
      row.appendChild(kindCell);
      var countCell = document.createElement('td');
      var counts = document.createElement('span');
      counts.className = 'group-counts';
      counts.textContent = groupNumber(group.workCount) + ' / ' + groupNumber(group.visibleCount);
      countCell.appendChild(counts);
      var countNote = document.createElement('small');
      countNote.textContent = Number(group.visibleCount) < Number(group.workCount)
        ? 'بعضی آثار برای بازدیدکننده نیست' : 'همه برای بازدیدکننده';
      countCell.appendChild(countNote);
      row.appendChild(countCell);
      var statusCell = document.createElement('td');
      var status = document.createElement('span');
      status.className = 'status-pill ' + (group.status === 'published' ? 'listed-status' : 'hidden-status');
      status.textContent = groupStatusLabels[group.status] || String(group.status || 'نامشخص');
      statusCell.appendChild(status);
      var rev = document.createElement('small');
      rev.className = 'muted';
      rev.textContent = 'نسخه ' + groupNumber(group.revision);
      statusCell.appendChild(rev);
      row.appendChild(statusCell);
      var positionCell = document.createElement('td');
      positionCell.textContent = groupNumber(group.position);
      row.appendChild(positionCell);
      var actionCell = document.createElement('td');
      var actions = document.createElement('div');
      actions.className = 'row-actions';
      var open = document.createElement('button');
      open.type = 'button';
      open.className = 'small-action';
      open.dataset.groupAction = 'open';
      open.dataset.groupId = String(group.id);
      open.setAttribute('aria-label', 'ویرایش «' + String((group.title && group.title.fa) || group.slug || '') + '»');
      open.textContent = 'ویرایش';
      actions.appendChild(open);
      actionCell.appendChild(actions);
      row.appendChild(actionCell);
      body.appendChild(row);
    });
  }

  function loadAdminGroupList() {
    var request = api('/api/admin/groups' + groupQuery());
    groupListRequest = request.then(function (data) {
      groupListRequest = null;
      if (!data || !Array.isArray(data.groups)) throw new Error('ساختار پاسخ گروه‌ها معتبر نیست.');
      groupList = data.groups;
      if (Number(data.maxWorks) > 0) groupLimits.maxWorks = Number(data.maxWorks);
      if (Number(data.listMax) > 0) groupLimits.listMax = Number(data.listMax);
      // Off the list promise, like the catalogue fires it: an unread studio leaves the rows silent, and the repaint
      // happens in the read itself.
      loadStudioReferences();
      renderGroupRows();
      renderGroupSummary();
      renderGroupCallout();
      syncGroupControls();
      setGroupMessage('group-status', groupList.length
        ? groupNumber(groupList.length) + ' گروه خوانده شد.'
          + (groupList.length >= groupLimits.listMax ? ' فهرست به ' + groupNumber(groupLimits.listMax)
            + ' گروه محدود شد؛ فیلتر را تنگ‌تر کنید.' : '')
        : 'گروهی در این خواندن نیست.', false);
      return groupList;
    }, function (error) {
      groupListRequest = null;
      // An unread list is not an empty one: the table stays blank and the status line says why, so a missing migration
      // never invites the Owner to re-create rows that exist.
      groupList = null;
      renderGroupRows();
      renderGroupSummary();
      renderGroupCallout();
      syncGroupControls();
      setGroupMessage('group-status', groupServerText(error), true);
      return null;
    });
    return groupListRequest;
  }

  function loadAdminGroups(force) {
    if (groupList && !force) {
      renderGroupRows();
      renderGroupSummary();
      renderGroupCallout();
      syncGroupControls();
      return Promise.resolve(groupList);
    }
    setGroupMessage('group-status', 'در حال خواندن گروه‌ها…', false);
    var refresh = groupEl('group-refresh');
    if (refresh) refresh.disabled = true;
    return loadAdminGroupList().then(function (groups) {
      var node = groupEl('group-refresh');
      if (node) node.disabled = groupWritePending;
      var create = groupEl('group-new');
      if (create) create.disabled = groupWritePending || groups === null;
      return groups;
    });
  }

  function groupProductTitle(productId) {
    var found = (Array.isArray(adminProductsCache) ? adminProductsCache : []).filter(function (product) {
      return product && product.id === productId;
    })[0];
    if (!found) return null;
    return { title: String(found.title || productId), slug: String(found.slug || '') };
  }

  function renderGroupWorkOptions() {
    var select = groupEl('group-work-add');
    if (!select) return;
    var products = Array.isArray(adminProductsCache) ? adminProductsCache : [];
    select.textContent = '';
    var placeholder = document.createElement('option');
    placeholder.value = '';
    var available = products.filter(function (product) {
      return product && product.id && groupEditWorks.indexOf(product.id) < 0;
    });
    placeholder.textContent = !products.length
      ? 'هیچ اثری در فهرست نیست'
      : (available.length ? 'افزودن اثر…' : 'همهٔ آثار در این گروه هستند');
    select.appendChild(placeholder);
    available.forEach(function (product) {
      var option = document.createElement('option');
      option.value = String(product.id);
      option.textContent = String(product.title || product.id) + (product.hidden ? ' (پنهان)' : '');
      select.appendChild(option);
    });
  }

  function renderGroupWorkList() {
    var list = groupEl('group-work-list');
    if (!list) return;
    list.textContent = '';
    groupEditWorks.forEach(function (productId, index) {
      var item = document.createElement('li');
      var name = document.createElement('strong');
      var known = groupProductTitle(productId);
      name.textContent = known ? known.title : 'اثری که در فهرست نیست';
      item.appendChild(name);
      var slug = document.createElement('span');
      slug.className = 'group-work-slug';
      slug.dir = 'ltr';
      slug.textContent = known ? known.slug : String(productId);
      item.appendChild(slug);
      var note = known ? '' : 'این شناسه در پایگاه داده نیست؛ ذخیره رد می‌شود.';
      if (!note && groupEditKindIsCategory() && groupCategoryHeld(productId)) {
        note = 'هم‌اکنون دستهٔ «' + String((groupCategoryHeld(productId).title || {}).fa || groupCategoryHeld(productId).slug) + '» را دارد';
      }
      if (note) {
        var warn = document.createElement('span');
        warn.textContent = note;
        item.appendChild(warn);
      }
      [['up', 'بالا'], ['down', 'پایین'], ['remove', 'بیرون']].forEach(function (pair) {
        if (pair[0] === 'up' && index === 0) return;
        if (pair[0] === 'down' && index === groupEditWorks.length - 1) return;
        var button = document.createElement('button');
        button.type = 'button';
        button.className = 'small-action';
        button.dataset.workAction = pair[0];
        button.dataset.workId = productId;
        button.setAttribute('aria-label', pair[1] + ' «' + name.textContent + '»');
        button.textContent = pair[1];
        item.appendChild(button);
      });
      list.appendChild(item);
    });
    renderGroupWorkNote();
  }

  function renderGroupWorkNote() {
    var note = groupEl('group-work-note');
    if (!note) return;
    if (!groupEditId) {
      note.textContent = 'آثار به گروه تازه افزوده می‌شوند؛ ذخیرهٔ گروه لازم است تا فهرست ثبت شود.';
      return;
    }
    var changed = groupEditWorks.join(',') !== groupEditSavedWorks;
    var hidden = groupEditWorks.filter(function (productId) {
      return !groupProductTitle(productId);
    }).length;
    note.textContent = (groupEditWorks.length
      ? groupNumber(groupEditWorks.length) + ' اثر در این چیدمان (سقف ' + groupNumber(groupLimits.maxWorks) + ').'
      : 'هیچ اثری در این چیدمان نیست.')
      + (changed ? ' هنوز ذخیره نشده است.' : ' همان چیزی است که در پایگاه داده ثبت است.')
      + (hidden ? ' ' + groupNumber(hidden) + ' شناسه در فهرست آثار نیست.' : '');
  }

  function groupEditKindIsCategory() {
    return groupKindOfForm() === 'category';
  }

  function groupKindOfForm() {
    var select = groupEl('group-kind');
    if (select && select.value === 'category') return 'category';
    if (select && select.value === 'collection') return 'collection';
    return groupEditId ? groupEditKindLocked : 'collection';
  }

  var groupEditKindLocked = 'collection';

  function showGroupEditor(create) {
    groupEditorOpen = true;
    var card = groupEl('group-edit-card');
    if (card) card.hidden = false;
    if (create) {
      groupEditId = '';
      groupEditRev = 0;
      groupEditStatus = 'draft';
      groupEditKindLocked = 'collection';
      groupEditWorks = [];
      groupEditSavedWorks = '';
      ['group-slug', 'group-title-fa', 'group-title-en', 'group-summary-fa', 'group-summary-en'].forEach(function (id) {
        var node = groupEl(id);
        if (node) node.value = '';
      });
      var position = groupEl('group-position');
      if (position) position.value = '0';
      var kind = groupEl('group-kind');
      if (kind) { kind.value = 'collection'; kind.disabled = false; }
      var title = groupEl('group-edit-title');
      if (title) title.textContent = 'گروه تازه';
      var sub = groupEl('group-edit-sub');
      if (sub) sub.textContent = 'پیش‌نویس ساخته می‌شود و تا خالی است منتشر نمی‌شود.';
      var publish = groupEl('group-publish');
      if (publish) publish.textContent = 'انتشار';
      setGroupMessage('group-edit-status', 'گروه تازه ساخته می‌شود؛ نوعش بعداً عوض نمی‌شود.', false);
      renderGroupWorkOptions();
      renderGroupWorkList();
    }
    syncGroupControls();
  }

  function closeGroupEditor() {
    groupEditorOpen = false;
    groupEditId = '';
    groupEditSlug = '';
    groupEditRev = 0;
    groupEditStatus = 'draft';
    groupEditWorks = [];
    groupEditSavedWorks = '';
    var card = groupEl('group-edit-card');
    if (card) card.hidden = true;
    renderGroupRows();
    syncGroupControls();
  }

  // The detail read is the only source the editor is filled from, so a row of the list never guesses at a title pair or
  // at a revision the server has already moved on.
  function fillGroupEditor(group, works) {
    groupEditId = String(group.id);
    groupEditSlug = String(group.slug || '');
    groupEditRev = Number(group.revision) || 0;
    groupEditStatus = group.status === 'published' ? 'published' : 'draft';
    groupEditKindLocked = group.kind === 'category' ? 'category' : 'collection';
    groupEditWorks = works.map(function (work) { return String(work.productId); });
    groupEditSavedWorks = groupEditWorks.join(',');
    var kind = groupEl('group-kind');
    if (kind) kind.value = groupEditKindLocked;
    var fields = {
      'group-slug': group.slug,
      'group-title-fa': group.title && group.title.fa,
      'group-title-en': group.title && group.title.en,
      'group-summary-fa': group.summary && group.summary.fa,
      'group-summary-en': group.summary && group.summary.en,
      'group-position': group.position
    };
    Object.keys(fields).forEach(function (id) {
      var node = groupEl(id);
      if (node) node.value = fields[id] === undefined || fields[id] === null ? '' : String(fields[id]);
    });
    var title = groupEl('group-edit-title');
    if (title) title.textContent = 'ویرایش «' + String((group.title && group.title.fa) || group.slug) + '»';
    var sub = groupEl('group-edit-sub');
    if (sub) {
      sub.textContent = String(group.slug || '') + ' · ' + (groupKindLabels[groupEditKindLocked] || 'گروه') + ' · نسخه '
        + groupNumber(groupEditRev) + ' · ' + (groupStatusLabels[groupEditStatus] || 'نامشخص');
    }
    var publish = groupEl('group-publish');
    if (publish) publish.textContent = groupEditStatus === 'published' ? 'برداشتن از فهرست' : 'انتشار';
    renderGroupWorkOptions();
    renderGroupWorkList();
    syncGroupControls();
  }

  function openAdminGroup(id) {
    showGroupEditor(false);
    setGroupMessage('group-edit-status', 'در حال خواندن گروه…', false);
    return Promise.resolve(ensureGroupCatalog()).then(function () {
      return api('/api/admin/groups/' + encodeURIComponent(id));
    }).then(function (data) {
      if (!data || !data.group) throw new Error('ساختار پاسخ گروه معتبر نیست.');
      fillGroupEditor(data.group, Array.isArray(data.works) ? data.works : []);
      setGroupMessage('group-edit-status', 'گروه خوانده شد.', false);
      renderGroupRows();
      return true;
    }, function (error) {
      setGroupMessage('group-edit-status', groupServerText(error), true);
      closeGroupEditor();
      return false;
    });
  }

  // The membership picker reads the catalogue, and the catalogue panel owns that read. Asking for it here rather than
  // duplicating the fetch keeps one list in memory and one truth about which works exist.
  function ensureGroupCatalog() {
    if (Array.isArray(adminProductsCache)) return Promise.resolve(adminProductsCache);
    return Promise.resolve(loadAdminProducts()).then(function () {
      return Array.isArray(adminProductsCache) ? adminProductsCache : [];
    }, function () { return []; });
  }

  // Every write ends by reading the server back rather than painting what the form asked for: a trigger that refused
  // the write, or a revision another window moved, has to be visible in the panel before the Owner trusts it again.
  function afterGroupWrite(id, doneText) {
    groupWritePending = false;
    forgetGroupMemberships();
    if (Array.isArray(adminProductsCache)) loadGroupMemberships();
    syncGroupControls();
    return Promise.resolve(loadAdminGroups(true)).then(function () {
      return openAdminGroup(id);
    }).then(function (read) {
      setGroupMessage('group-edit-status', read ? doneText : doneText + ' اما گروه دوباره خوانده نشد.', !read);
      return read;
    });
  }

  function groupFormBody() {
    var position = Math.floor(Number(groupFieldValue('group-position')));
    var body = {
      slug: groupFieldValue('group-slug').trim(),
      titleFa: groupFieldValue('group-title-fa').trim(),
      titleEn: groupFieldValue('group-title-en').trim(),
      summaryFa: groupFieldValue('group-summary-fa').trim(),
      summaryEn: groupFieldValue('group-summary-en').trim(),
      position: position
    };
    var problem = '';
    if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(body.slug)) {
      problem = 'شناسهٔ پیوند فقط حرف کوچک لاتین، رقم و خط تیره است و با حرف یا رقم شروع می‌شود.';
    } else if (!body.titleFa || !body.titleEn) {
      problem = 'نام فارسی و نام انگلیسی هر دو لازم است.';
    } else if (!isFinite(position) || position < 0 || position > groupPositionMax) {
      problem = 'ترتیب نمایش باید عددی بین ۰ تا ' + groupNumber(groupPositionMax) + ' باشد.';
    }
    return { body: body, problem: problem };
  }

  function saveAdminGroup(event) {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    if (groupWritePending || !groupEditorOpen) return;
    var read = groupFormBody();
    if (read.problem) {
      setGroupMessage('group-edit-status', read.problem, true);
      return;
    }
    var isNew = !groupEditId;
    var body = read.body;
    var url;
    if (isNew) {
      body.kind = groupKindOfForm();
      body.works = groupEditWorks.slice();
      url = '/api/admin/groups';
    } else {
      // The rename is the only part of a group save that a studio document can be stranded by — membership is keyed by
      // id and follows the row. Shown before the write, in Persian, so the Owner is never told a save succeeded that the
      // server was always going to refuse. A stale cache still reaches the server, which decides on its own read.
      if (body.slug !== groupEditSlug) {
        var refusal = groupStudioRefusal(groupEditSlug, 'rename');
        if (refusal && groupStudioRefs(groupEditSlug)) {
          setGroupMessage('group-edit-status', refusal, true);
          return;
        }
      }
      body.rev = groupEditRev;
      url = '/api/admin/groups/' + encodeURIComponent(groupEditId);
    }
    groupBusy(true, isNew ? 'در حال ساخت گروه…' : 'در حال ذخیرهٔ گروه…');
    api(url, { method: isNew ? 'POST' : 'PUT', body: body }).then(function (data) {
      return afterGroupWrite((data && data.group && data.group.id) || groupEditId,
        isNew ? 'گروه ساخته شد؛ پیش‌نویس است تا منتشرشود.' : 'گروه ذخیره شد.');
    }, function (error) {
      groupBusy(false);
      setGroupMessage('group-edit-status', groupServerText(error), true);
    });
  }

  // Publishing is a confirmed second action, and a repeat of the state the group already in is reported as nothing
  // happening — the server does not record a decision that was not taken, and neither does the panel pretend.
  function toggleAdminGroupStatus() {
    if (groupWritePending || !groupEditId) return;
    var next = groupEditStatus === 'published' ? 'draft' : 'published';
    var sentence = next === 'published'
      ? 'این گروه منتشر شود؟ فقط اثری که در فهرست عمومی است برای بازدیدکننده دیده می‌شود؛ انتشار گروه هیچ اثری را زنده نمی‌کند.'
      : 'انتشار این گروه برداشته شود؟ خود آثار دست‌نخورده می‌مانند و فقط این قفسه از فهرست عمومی بیرون می‌آید.';
    if (typeof window.confirm === 'function' && !window.confirm(sentence)) return;
    groupBusy(true, 'در حال تغییر وضعیت گروه…');
    api('/api/admin/groups/' + encodeURIComponent(groupEditId) + '/status', {
      method: 'POST', body: { status: next, rev: groupEditRev, confirm: true }
    }).then(function (data) {
      var group = data && data.group ? data.group : null;
      return afterGroupWrite(groupEditId, data && data.changed === false
        ? 'گروه همان وضعیتی را داشت که می‌خواستید؛ چیزی تغییر نکرد.'
        : (group && group.status === 'published' ? 'گروه منتشر شد.' : 'انتشار گروه برداشته شد.'));
    }, function (error) {
      groupBusy(false);
      setGroupMessage('group-edit-status', groupServerText(error), true);
    });
  }

  function deleteAdminGroup() {
    if (groupWritePending || !groupEditId) return;
    var name = groupFieldValue('group-title-fa') || groupFieldValue('group-slug') || groupEditId;
    var refusal = groupStudioRefusal(groupEditSlug, 'delete');
    if (refusal && groupStudioRefs(groupEditSlug)) {
      setGroupMessage('group-edit-status', refusal, true);
      return;
    }
    if (typeof window.confirm === 'function' && !window.confirm('گروه «' + name + '» حذف شود؟ '
      + groupNumber(groupEditWorks.length) + ' اثر در این گروه است؛ هیچ‌کدام حذف نمی‌شوند و فقط از این قفسه بیرون می‌آیند.')) return;
    var id = groupEditId;
    groupBusy(true, 'در حال حذف گروه…');
    api('/api/admin/groups/' + encodeURIComponent(id) + '?rev=' + encodeURIComponent(groupEditRev), { method: 'DELETE' })
      .then(function () {
        closeGroupEditor();
        groupWritePending = false;
        forgetGroupMemberships();
        if (Array.isArray(adminProductsCache)) loadGroupMemberships();
        syncGroupControls();
        return loadAdminGroups(true);
      }).then(function () {
        setGroupMessage('group-status', 'گروه حذف شد.', false);
      }, function (error) {
        groupBusy(false);
        setGroupMessage('group-edit-status', groupServerText(error), true);
      });
  }

  function addAdminGroupWork() {
    if (groupWritePending || !groupEditId) return;
    var select = groupEl('group-work-add');
    var productId = select && typeof select.value === 'string' ? select.value : '';
    if (!productId) return;
    if (groupEditWorks.indexOf(productId) >= 0) return;
    if (groupEditWorks.length >= groupLimits.maxWorks) {
      setGroupMessage('group-work-note', 'سقف یک گروه ' + groupNumber(groupLimits.maxWorks) + ' اثر است.', true);
      return;
    }
    if (groupEditKindIsCategory()) {
      var held = groupCategoryHeld(productId);
      if (held && held.id !== groupEditId) {
        setGroupMessage('group-work-note', 'این اثر دستهٔ «' + String((held.title || {}).fa || held.slug)
          + '» را دارد؛ یک اثر فقط یک دسته‌بندی می‌گیرد، پس اول از همان دسته برداشته شود.', true);
        return;
      }
    }
    groupEditWorks = groupEditWorks.concat([productId]);
    renderGroupWorkOptions();
    renderGroupWorkList();
    syncGroupControls();
  }

  function moveAdminGroupWork(productId, direction) {
    var index = groupEditWorks.indexOf(productId);
    var target = direction === 'up' ? index - 1 : index + 1;
    if (index < 0 || target < 0 || target >= groupEditWorks.length) return;
    var next = groupEditWorks.slice();
    next[index] = next[target];
    next[target] = productId;
    groupEditWorks = next;
    renderGroupWorkList();
    syncGroupControls();
  }

  function saveAdminGroupWorks() {
    if (groupWritePending || !groupEditId) return;
    groupBusy(true, 'در حال ذخیرهٔ آثار گروه…');
    api('/api/admin/groups/' + encodeURIComponent(groupEditId) + '/works', {
      method: 'PUT', body: { works: groupEditWorks.slice(), rev: groupEditRev }
    }).then(function (data) {
      return afterGroupWrite(groupEditId, data && data.changed === false
        ? 'چیدمان همان بود که ثبت شده بود؛ چیزی تغییر نکرد.'
        : 'آثار گروه ذخیره شد و ترتیب از سرور خوانده شد.');
    }, function (error) {
      groupBusy(false);
      setGroupMessage('group-edit-status', groupServerText(error), true);
    });
  }

  // A work reports its groups in the row and the detail panel, and the delete confirmation names the shelves it will
  // leave. Membership is by id, so unlike a studio rename there is nothing to fix afterwards — only to say.
  function groupDeleteSentence(product) {
    var list = groupMembershipsOf(product);
    if (!list) {
      return 'اگر این اثر در مجموعه‌ای باشد، از همان مجموعه بیرون می‌آید و خود گروه حذف نمی‌شود.';
    }
    if (!list.length) return 'این اثر در هیچ مجموعه یا دسته‌بندی‌ای ثبت نیست، پس هیچ گروهی با حذفش تغییر نمی‌کند.';
    var collections = list.filter(function (item) { return item.kind === 'collection'; }).length;
    var categories = list.filter(function (item) { return item.kind === 'category'; }).length;
    var parts = [];
    if (collections) parts.push(groupNumber(collections) + ' مجموعه');
    if (categories) parts.push(groupNumber(categories) + ' دسته‌بندی');
    return 'این اثر در ' + parts.join(' و ') + ' ثبت است؛ با حذف از آن‌ها بیرون می‌آید و گروه‌ها می‌مانند.';
  }

  function initializeAdminGroupsPanel() {
    var search = groupEl('group-search');
    if (search) {
      search.addEventListener('input', function () {
        if (groupSearchTimer) window.clearTimeout(groupSearchTimer);
        groupSearchTimer = window.setTimeout(function () {
          groupFilters.q = search.value.trim().slice(0, 80);
          loadAdminGroupList();
        }, 320);
      });
    }
    [['group-kind-filter', 'kind'], ['group-status-filter', 'status']].forEach(function (pair) {
      var select = groupEl(pair[0]);
      if (!select) return;
      select.addEventListener('change', function () {
        groupFilters[pair[1]] = select.value === 'draft' || select.value === 'published' || select.value === 'collection'
          || select.value === 'category' ? select.value : '';
        loadAdminGroupList();
      });
    });
    var refresh = groupEl('group-refresh');
    if (refresh) refresh.addEventListener('click', function () { loadAdminGroups(true); });
    var create = groupEl('group-new');
    if (create) create.addEventListener('click', function () {
      if (groupWritePending) return;
      showGroupEditor(true);
      Promise.resolve(ensureGroupCatalog()).then(function () { renderGroupWorkOptions(); renderGroupWorkList(); });
    });
    var rows = groupEl('group-rows');
    if (rows) {
      rows.addEventListener('click', function (event) {
        var button = event.target.closest('button[data-group-action]');
        if (!button) return;
        if (button.dataset.groupAction === 'open') openAdminGroup(button.dataset.groupId);
      });
    }
    var form = groupEl('group-form');
    if (form) form.addEventListener('submit', saveAdminGroup);
    ['group-slug', 'group-title-fa', 'group-title-en', 'group-summary-fa', 'group-summary-en', 'group-position'].forEach(function (id) {
      var field = groupEl(id);
      if (!field) return;
      field.addEventListener('input', function () {
        var save = groupEl('group-save');
        if (save && !groupWritePending && groupEditorOpen) save.disabled = false;
      });
    });
    var editClose = groupEl('group-edit-close');
    if (editClose) editClose.addEventListener('click', closeGroupEditor);
    var publish = groupEl('group-publish');
    if (publish) publish.addEventListener('click', toggleAdminGroupStatus);
    var remove = groupEl('group-delete');
    if (remove) remove.addEventListener('click', deleteAdminGroup);
    var workPick = groupEl('group-work-pick');
    if (workPick) workPick.addEventListener('click', addAdminGroupWork);
    var worksSave = groupEl('group-works-save');
    if (worksSave) worksSave.addEventListener('click', saveAdminGroupWorks);
    var workList = groupEl('group-work-list');
    if (workList) {
      workList.addEventListener('click', function (event) {
        var button = event.target.closest('button[data-work-action]');
        if (!button || groupWritePending) return;
        var productId = button.dataset.workId;
        if (button.dataset.workAction === 'remove') {
          groupEditWorks = groupEditWorks.filter(function (item) { return item !== productId; });
          renderGroupWorkOptions();
          renderGroupWorkList();
          syncGroupControls();
          return;
        }
        moveAdminGroupWork(productId, button.dataset.workAction);
      });
    }
    var workAdd = groupEl('group-work-add');
    if (workAdd) workAdd.addEventListener('change', function () {
      var button = groupEl('group-work-pick');
      if (button && !groupWritePending && groupEditId) button.disabled = !workAdd.value;
    });
    syncGroupControls();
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

  // The tab boot is the last thing this script does, deliberately. admin.js is a deferred script, so its body runs
  // while readyState is already "interactive" and the boot would otherwise fire in the middle of the file — before the
  // `var` state that a panel binds against is assigned. A `bind*` that touches late state then throws at startup and no
  // tab ever loads. Booting at the end means every declaration in this file has run before any listener is wired.
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initializeAdminTabs, { once: true });
  } else {
    initializeAdminTabs();
  }
})();
})();

