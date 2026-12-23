(function () {
  'use strict';

  var i18n = typeof window !== 'undefined' && window.ZarbangI18n ? window.ZarbangI18n : null;
  var fallback = [
    {
      id: 'orbit', name: 'Orbit Vessel', sample: true, status: 'not-open', basePriceToman: 1200000, entryFeeToman: 25000, opensAt: null, closesAt: null,
      description: 'Fictional sample object for layout demonstration.',
      specifications: { material: 'Resin-like printed form (sample)', dimensions: '120 × 95 × 80 mm (sample)', quantity: 'Single fictional sample piece' },
      translations: {
        fa: { name: 'ظرف مداری', description: 'شیء نمونهٔ خیالی برای نمایش چیدمان.', specifications: { 'جنس': 'فرم چاپی شبیه رزین (نمونه)', 'ابعاد': '۱۲۰ × ۹۵ × ۸۰ میلی‌متر (نمونه)', 'تعداد': 'یک قطعهٔ نمونهٔ خیالی' } },
        en: { name: 'Orbit Vessel', description: 'Fictional sample object for layout demonstration.', specifications: { material: 'Resin-like printed form (sample)', dimensions: '120 × 95 × 80 mm (sample)', quantity: 'Single fictional sample piece' } }
      },
      artwork: 'art-orbit'
    },
    {
      id: 'fold', name: 'Fold Study', sample: true, status: 'not-open', basePriceToman: 850000, entryFeeToman: 20000, opensAt: null, closesAt: null,
      description: 'Fictional sample object for layout demonstration.',
      specifications: { material: 'Printed polymer (sample)', dimensions: '105 × 70 × 65 mm (sample)', quantity: 'Single fictional sample piece' },
      translations: {
        fa: { name: 'مطالعهٔ تاشو', description: 'شیء نمونهٔ خیالی برای نمایش چیدمان.', specifications: { 'جنس': 'پلیمر چاپی (نمونه)', 'ابعاد': '۱۰۵ × ۷۰ × ۶۵ میلی‌متر (نمونه)', 'تعداد': 'یک قطعهٔ نمونهٔ خیالی' } },
        en: { name: 'Fold Study', description: 'Fictional sample object for layout demonstration.', specifications: { material: 'Printed polymer (sample)', dimensions: '105 × 70 × 65 mm (sample)', quantity: 'Single fictional sample piece' } }
      },
      artwork: 'art-fold'
    },
    {
      id: 'still', name: 'Still Form', sample: true, status: 'not-open', basePriceToman: 640000, entryFeeToman: 18000, opensAt: null, closesAt: null,
      description: 'Fictional sample object for layout demonstration.',
      specifications: { material: 'Printed polymer (sample)', dimensions: '90 × 90 × 110 mm (sample)', quantity: 'Single fictional sample piece' },
      translations: {
        fa: { name: 'فرم ساکن', description: 'شیء نمونهٔ خیالی برای نمایش چیدمان.', specifications: { 'جنس': 'پلیمر چاپی (نمونه)', 'ابعاد': '۹۰ × ۹۰ × ۱۱۰ میلی‌متر (نمونه)', 'تعداد': 'یک قطعهٔ نمونهٔ خیالی' } },
        en: { name: 'Still Form', description: 'Fictional sample object for layout demonstration.', specifications: { material: 'Printed polymer (sample)', dimensions: '90 × 90 × 110 mm (sample)', quantity: 'Single fictional sample piece' } }
      },
      artwork: 'art-still'
    }
  ];
  var grid = document.getElementById('product-grid');
  var details = document.getElementById('product-details');
  // Corner nodes constellation.js joins with the particle field. They ship with the card markup rather than being
  // injected later, so a container is never measured without its own corners. See constellation.css.
  var cornerAnchors = '<span class="constellation-anchor tl" aria-hidden="true"></span>'
    + '<span class="constellation-anchor tr" aria-hidden="true"></span>'
    + '<span class="constellation-anchor bl" aria-hidden="true"></span>'
    + '<span class="constellation-anchor br" aria-hidden="true"></span>';
  var currentItems = null;
  var siteClosed = false;

  // Without i18n.js (for example the VM fixtures) every helper falls back to the published English copy.
  function tr(key, fallbackText, vars) {
    var text;
    if (i18n && typeof i18n.t === 'function' && (!i18n.hasKey || i18n.hasKey(key))) {
      text = i18n.t(key, vars);
      if (typeof text === 'string' && text && text !== key) return text;
    }
    if (!vars) return fallbackText;
    return String(fallbackText).replace(/\{(\w+)\}/g, function (match, name) {
      return Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match;
    });
  }

  function localize(item) {
    if (i18n && typeof i18n.localizeProduct === 'function') return i18n.localizeProduct(item);
    return item;
  }

  function number(value) {
    if (i18n && typeof i18n.formatPrice === 'function') return i18n.formatPrice(value);
    return new Intl.NumberFormat('en-US').format(value) + ' Toman';
  }

  function escapeHTML(value) {
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function art(item, large) {
    var type = item.artwork;
    var cls = type === 'art-fold' ? 'art-fold' : (type === 'art-still' ? 'art-still' : 'art-orbit');
    var shape = cls === 'art-fold' ? '<span class="fold-shape"></span><span class="fold-shadow"></span>' : (cls === 'art-still' ? '<span class="still-shape"></span><span class="still-shadow"></span>' : '<span class="orb orb-one"></span><span class="orb orb-two"></span>');
    var label = item.sample
      ? tr('product.artSampleLabel', 'FICTIONAL SAMPLE · NOT OPEN')
      : tr('product.artAuctionLabel', 'AUCTION OBJECT');
    return '<div class="object-art ' + cls + (large ? ' large-art' : '') + '" aria-hidden="true"><span class="art-label">' + label + '</span>' + shape + '</div>';
  }

  function statusLabel(item) {
    if (item.sample) return tr('status.notOpen', 'NOT OPEN');
    if (item.status === 'ended') return tr('status.ended', 'ENDED');
    if (item.status === 'open') return tr('status.open', 'LISTED · ENTRIES OPEN SOON');
    return tr('status.notOpen', 'NOT OPEN');
  }

  function dateLabel(value, sample) {
    if (sample || !value) return tr('status.notScheduled', 'Not scheduled');
    if (i18n && typeof i18n.formatDate === 'function') {
      var localized = i18n.formatDate(value);
      if (localized) return localized;
    }
    var date = new Date(value);
    return isNaN(date.getTime()) ? tr('status.notScheduled', 'Not scheduled') : date.toLocaleString();
  }

  function render(items) {
    if (!Array.isArray(items)) return;
    currentItems = items;
    if (!items.length) {
      grid.innerHTML = '<p class="empty-catalog">' + escapeHTML(tr('catalog.empty', 'No objects are listed right now.')) + '</p>';
      details.textContent = '';
      return;
    }
    grid.innerHTML = items.map(function (raw) {
      var item = localize(raw);
      var label = statusLabel(item);
      var aria = item.sample
        ? tr('product.ariaSample', ', fictional sample, not open')
        : tr('product.ariaStatus', ', {status}', { status: label.toLowerCase() });
      var viewLabel = tr('card.view', 'View {name}{status}', { name: item.name, status: aria });
      var sampleLabel = item.sample ? tr('product.sampleLabel', 'FICTIONAL SAMPLE') : tr('product.auctionLabel', 'AUCTION OBJECT');
      return '<article class="object-card" data-morph-node="vessel-' + encodeURIComponent(item.id) + '">' + cornerAnchors
        + '<a class="object-card-link" href="#object-' + encodeURIComponent(item.id) + '" aria-label="' + escapeHTML(viewLabel) + '">' + art(item, false) + '<div class="card-copy"><div class="card-top"><span>' + escapeHTML(sampleLabel) + '</span><span>' + escapeHTML(label) + '</span></div><h3><bdi>' + escapeHTML(item.name) + '</bdi></h3><p><bdi>' + escapeHTML(item.description) + '</bdi></p><div class="card-facts"><span>' + escapeHTML(tr('card.basePrice', 'Base price')) + '<strong><bdi>' + escapeHTML(number(item.basePriceToman)) + '</bdi></strong></span><span>' + escapeHTML(tr('card.entryFee', 'Entry fee')) + '<strong><bdi>' + escapeHTML(number(item.entryFeeToman)) + '</bdi></strong></span></div><span class="text-link">' + escapeHTML(tr('card.viewDetails', 'View details ↗')) + '</span></div></a></article>';
    }).join('');

    details.innerHTML = items.map(function (raw) {
      var item = localize(raw);
      var specs = Object.keys(item.specifications || {}).map(function (key) {
        return '<div><dt><bdi>' + escapeHTML(key) + '</bdi></dt><dd><bdi>' + escapeHTML(item.specifications[key]) + '</bdi></dd></div>';
      }).join('');
      var status = item.sample ? tr('detail.sampleStatus', 'Fictional sample · entries not open') : statusLabel(item);
      var note = item.sample
        ? tr('detail.sampleNote', 'This fictional sample is not a live auction. No countdown is shown.')
        : tr('detail.connectedNote', 'The entry and payment flow is not connected yet. Entries open soon.');
      var localTest = !item.sample && item.status === 'open' && ['localhost', '127.0.0.1'].indexOf(window.location.hostname) !== -1
        ? '<button class="button button-muted" type="button" data-test-start="' + escapeHTML(item.id) + '">' + escapeHTML(tr('detail.localCheckout', 'Start local test checkout')) + '</button><p class="fine-print">' + escapeHTML(tr('detail.localFinePrint', 'Local simulator only · no real payment or personal data.')) + '</p><div class="test-payment-result" aria-live="polite"></div>'
        : '<a class="button button-muted" href="#join">' + escapeHTML(tr('detail.entriesSoon', 'Entries open soon')) + '</a>';
      var eyebrow = item.sample ? tr('product.artSampleLabel', 'FICTIONAL SAMPLE · NOT OPEN') : tr('product.artAuctionLabel', 'AUCTION OBJECT');
      return '<section class="item-detail" id="object-' + encodeURIComponent(item.id) + '" aria-labelledby="title-' + encodeURIComponent(item.id) + '" data-morph-node="detail-' + encodeURIComponent(item.id) + '">' + cornerAnchors + '<a class="breadcrumb" href="#products">' + escapeHTML(tr('detail.back', '← Back to objects')) + '</a><div class="item-layout">' + art(item, true) + '<div class="item-copy"><p class="eyebrow">' + escapeHTML(eyebrow) + '</p><h2 id="title-' + encodeURIComponent(item.id) + '"><bdi>' + escapeHTML(item.name) + '</bdi></h2><p class="lead"><bdi>' + escapeHTML(item.description) + '</bdi></p><dl class="fact-list"><div><dt>' + escapeHTML(tr('detail.status', 'Status')) + '</dt><dd><bdi>' + escapeHTML(status) + '</bdi></dd></div><div><dt>' + escapeHTML(tr('detail.basePrice', 'Base price')) + '</dt><dd><bdi>' + escapeHTML(number(item.basePriceToman)) + '</bdi></dd></div><div><dt>' + escapeHTML(tr('detail.entryFee', 'Entry fee')) + '</dt><dd><bdi>' + escapeHTML(number(item.entryFeeToman)) + '</bdi></dd></div><div><dt>' + escapeHTML(tr('detail.opens', 'Opens')) + '</dt><dd><bdi>' + escapeHTML(dateLabel(item.opensAt, item.sample)) + '</bdi></dd></div><div><dt>' + escapeHTML(tr('detail.closes', 'Closes')) + '</dt><dd><bdi>' + escapeHTML(dateLabel(item.closesAt, item.sample)) + '</bdi></dd></div></dl><p class="fine-print">' + escapeHTML(note) + '</p>' + localTest + '<dl class="spec-list">' + specs + '</dl></div></div></section>';
    }).join('');

    // A re-render replaces every detail section, so the cost blocks are drawn again from what was already read.
    loadDisclosures(items);
    items.forEach(function (item) { if (disclosureCache[item.id]) applyDisclosure(item.id); });
  }

  function requestJson(url, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var controller = window.AbortController ? new AbortController() : null;
      var timer = window.setTimeout(function () {
        if (controller) controller.abort();
        reject(new Error('Request timed out'));
      }, timeoutMs);
      var options = controller ? { signal: controller.signal } : {};
      window.fetch(url, options).then(function (response) {
        if (!response.ok) throw new Error('Request failed');
        return response.json();
      }).then(resolve, reject).then(function () { window.clearTimeout(timer); }, function () { window.clearTimeout(timer); });
    });
  }

  function apiUrl() {
    var configured = window.ZARBANG_API_BASE;
    if (configured) return configured.replace(/\/$/, '') + '/api/public/site';
    if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
      return window.location.protocol + '//' + window.location.hostname + ':8787/api/public/site';
    }
    return '';
  }

  function enamadApiUrl() {
    var configured = window.ZARBANG_API_BASE;
    if (configured) return configured.replace(/\/$/, '') + '/api/public/enamad';
    if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
      return window.location.protocol + '//' + window.location.hostname + ':8787/api/public/enamad';
    }
    if (window.location.protocol === 'https:') return window.location.origin + '/api/public/enamad';
    return '';
  }

  function loadEnamadSettings() {
    var endpoint = enamadApiUrl();
    if (!endpoint) return;
    requestJson(endpoint, 3500).then(function (config) {
      if (!config || typeof config.enabled !== 'boolean' || !/^\d{1,12}$/.test(String(config.id || '')) || !/^[A-Za-z0-9._~-]{8,128}$/.test(String(config.code || ''))) return;
      var badge = document.querySelector('.zt');
      var seal = badge && badge.querySelector('.zt__seal');
      if (!badge || !seal) return;
      badge.hidden = !config.enabled;
      if (!config.enabled) return;
      var query = 'id=' + encodeURIComponent(config.id) + '&Code=' + encodeURIComponent(config.code);
      badge.href = 'https://trustseal.enamad.ir/?' + query;
      seal.src = 'https://trustseal.enamad.ir/logo.aspx?' + query;
      seal.setAttribute('code', config.code);
    }).catch(function () {
      /* Keep the existing static Enamad configuration if the API is unavailable. */
    });
  }

  function validApiProducts(payload) {
    if (!payload || !Array.isArray(payload.products)) throw new Error('Catalog response is invalid');
    return payload.products.filter(function (item) {
      return item && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.id) && typeof item.name === 'string' && typeof item.description === 'string' && Number.isSafeInteger(item.basePriceToman) && Number.isSafeInteger(item.entryFeeToman) && ['not-open', 'open', 'ended'].indexOf(item.status) !== -1 && ['art-orbit', 'art-fold', 'art-still'].indexOf(item.artwork) !== -1;
    }).map(function (item) {
      item.sample = false;
      return item;
    });
  }

  // Managed Site Mode. The owner switches this in the admin panel and the value is stored in the site database, so
  // no redeploy and no edit of this bundle is ever needed to open or close the public site. Only the exact string
  // 'coming_soon' changes what is rendered: an absent field, an unknown value, a failed request or a browser that
  // never runs this script all keep the delivered full site, which is the behaviour the site had before the
  // setting existed.
  function applySiteMode(value) {
    if (value !== 'coming_soon') return;
    var announcement = document.getElementById('coming-soon');
    if (!announcement || !document.body || !document.body.classList) return;
    document.body.classList.add('is-coming-soon');
    announcement.hidden = false;
    siteClosed = true;
    currentItems = null;
    // The inline sample cards exist so the published page shows a catalog before the API answers. Behind a closed
    // site they would be fictional products, hidden only by a stylesheet: a visitor who disables CSS, a crawler that
    // reads the rendered DOM, or a later edit to the hiding rules would all reveal them. The markup is removed
    // instead, and the real catalog is re-rendered by the caller whenever the mode is not closed.
    ['product-grid', 'product-details'].forEach(function (id) {
      var node = document.getElementById(id);
      if (node) node.innerHTML = '';
    });
    // The hero disc invites the visitor into the catalog, which this mode hides, so it points at the notice instead.
    var disc = document.querySelector('.landing__disc');
    if (disc && disc.getAttribute('href') === '#products') {
      disc.setAttribute('href', '#coming-soon');
      disc.setAttribute('aria-label', tr('landing.statusAria', 'Zarbang — collection status'));
    }
    // A shared deep link points at a section that is now hidden, so it is rewritten to the top of the page instead of
    // leaving the visitor on an empty scroll position.
    var hash = window.location.hash;
    if (hash && hash !== '#main' && window.history && window.history.replaceState) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search + '#main');
    }
  }

  // The contact facts belong to the owner's settings, not to this file. The admin panel writes four independent
  // fields and the page renders whatever the API returns, so correcting a number never means editing the bundle.
  // A blank or absent value hides its own row and a payload with nothing usable keeps the whole list hidden, which
  // is why the shipped markup carries no placeholder text that could outlive a settings change.
  var contactSettings = null;
  function contactSettingText(key) {
    var value = contactSettings ? contactSettings[key] : '';
    if (typeof value !== 'string') return '';
    var clean = value.replace(/^\s+|\s+$/g, '');
    return clean.length && clean.length <= 300 ? clean : '';
  }
  function renderContactSettings() {
    var list = document.getElementById('contact-list');
    if (!list) return;
    var language = i18n && typeof i18n.getLanguage === 'function' ? i18n.getLanguage() : 'fa';
    var rows = [
      ['contact-phone-row', 'contact-phone', contactSettingText('phone')],
      ['contact-mobile-row', 'contact-mobile', contactSettingText('phone_mobile')],
      ['contact-address-row', 'contact-address', contactSettingText(language === 'en' ? 'address_en' : 'address_fa')]
    ];
    var shown = 0;
    rows.forEach(function (row) {
      var value = document.getElementById(row[1]);
      var container = document.getElementById(row[0]);
      if (!value || !container) return;
      if (row[2]) {
        value.textContent = row[2];
        container.hidden = false;
        shown += 1;
      } else {
        value.textContent = '';
        container.hidden = true;
      }
    });
    list.hidden = shown === 0;
  }
  function applyContactSettings(settings) {
    contactSettings = settings && typeof settings === 'object' ? settings : null;
    renderContactSettings();
  }

  // The pre-entry cost disclosure the fee engine publishes. Every figure is read from the API response, in toman,
  // and never derived here: a line the owner has not decided is left out rather than estimated, and a lot with no
  // published tariff gets no cost block at all. Requests happen only for lots that came from the API, only while the
  // site is open, and never over file:, so the offline page and the closed notice keep their current shape.
  var disclosureCache = Object.create(null);

  function auctionApiUrl(id) {
    var configured = window.ZARBANG_API_BASE;
    var path = '/api/public/auction/lots/' + encodeURIComponent(id);
    if (configured) return configured.replace(/\/$/, '') + path;
    if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
      return window.location.protocol + '//' + window.location.hostname + ':8787' + path;
    }
    return '';
  }

  function toman(value) {
    return typeof value === 'number' && isFinite(value) && value >= 0 && Math.floor(value) === value;
  }

  // A rate is printed from its integer basis points instead of a float division: 750 -> 7.5, 5 -> 0.05, 500 -> 5.
  function rateText(bps) {
    if (typeof bps !== 'number' || !isFinite(bps) || bps < 0) return '';
    var whole = Math.floor(bps / 100);
    var frac = bps % 100;
    if (!frac) return String(whole);
    var digits = (frac < 10 ? '0' : '') + String(frac);
    return whole + '.' + digits.replace(/0+$/, '');
  }

  function disclosureRows(d) {
    var rows = [];
    if (toman(d.entryFeeToman)) {
      rows.push([tr('detail.entryFee', 'Entry fee'), number(d.entryFeeToman), tr('detail.entryFeeNote', 'Non-refundable and never deducted from the hammer price.')]);
    }
    if (toman(d.depositToman)) {
      rows.push([tr('detail.deposit', 'Refundable deposit'), number(d.depositToman), tr('detail.depositNote', 'Returned if you do not win, and credited to the winner the owner confirms.')]);
    }
    var fee = d.buyerFee;
    if (fee && fee.mode === 'flat' && toman(fee.amountToman)) {
      rows.push([tr('detail.buyerFee', 'Buyer fee'), number(fee.amountToman), tr('detail.buyerFeeNote', 'Added to the invoice. Never refunded.')]);
    } else if (fee && fee.mode === 'percent') {
      rows.push([tr('detail.buyerFee', 'Buyer fee'), tr('detail.buyerFeePercent', '{rate}% of the hammer price', { rate: rateText(fee.rateBps) }),
        tr('detail.buyerFeeNote', 'Added to the invoice. Never refunded.')]);
    }
    if (d.shippingPayer === 'buyer' || d.shippingPayer === 'seller') {
      var shippingValue = toman(d.shippingEstimateToman)
        ? number(d.shippingEstimateToman) + (d.shippingConfirmed ? '' : ' · ' + tr('detail.shippingEstimate', 'estimate, confirmed before invoicing'))
        : tr('detail.shippingArranged', 'Arranged by the owner');
      rows.push([
        tr('detail.shipping', 'Shipping'), shippingValue,
        tr(d.shippingPayer === 'buyer' ? 'detail.shippingBuyer' : 'detail.shippingSeller',
          d.shippingPayer === 'buyer' ? 'Paid by the buyer.' : 'Paid by the seller.')
      ]);
    }
    if (toman(d.payableNowToman)) {
      rows.push([tr('detail.payableNow', 'Payable to enter'), number(d.payableNowToman), tr('detail.payableNowNote', 'The entry fee plus the refundable deposit. The hammer price is not part of it.')]);
    }
    return rows;
  }

  function disclosureMarkup(payload) {
    var d = payload && payload.disclosure;
    if (!d) return '';
    var rows = disclosureRows(d);
    if (!rows.length) return '';
    var body = rows.map(function (row) {
      return '<div><dt><bdi>' + escapeHTML(row[0]) + '</bdi></dt><dd><bdi>' + escapeHTML(row[1]) + '</bdi>'
        + '<span>' + escapeHTML(row[2]) + '</span></dd></div>';
    }).join('');
    return '<div class="fee-disclosure"><h3>' + escapeHTML(tr('detail.costsTitle', 'What taking part costs')) + '</h3><dl>' + body
      + '</dl><p class="fine-print">' + escapeHTML(tr('detail.decisionNote',
        'The highest bid alone does not decide a winner. When the auction closes the owner reviews the proposal and makes the final decision.')) + '</p></div>';
  }

  function applyDisclosure(id) {
    var section = document.getElementById('object-' + id);
    var cached = disclosureCache[id];
    if (!section) return;
    var previous = section.querySelector('.fee-disclosure');
    if (previous && previous.parentNode) previous.parentNode.removeChild(previous);
    if (!cached) return;
    var holder = document.createElement('div');
    holder.innerHTML = disclosureMarkup(cached);
    var block = holder.firstChild;
    var facts = section.querySelector('.fact-list');
    if (block && facts && facts.parentNode) facts.parentNode.insertBefore(block, facts.nextSibling);
  }

  function loadDisclosures(items) {
    if (siteClosed || window.location.protocol === 'file:') return;
    items.forEach(function (raw) {
      var item = raw && !raw.sample ? raw : null;
      if (!item || disclosureCache[item.id] !== undefined) return;
      var url = auctionApiUrl(item.id);
      if (!url) return;
      disclosureCache[item.id] = null;
      requestJson(url, 3500).then(function (payload) {
        disclosureCache[item.id] = payload && payload.disclosure ? payload : null;
        applyDisclosure(item.id);
      }).catch(function () {
        // No cost block is honest; a guessed one is not. The key stays claimed so one lot costs one request.
      });
    });
  }

  render(fallback);
  if (window.location.protocol !== 'file:') {
    loadEnamadSettings();
    var endpoint = apiUrl();
    if (endpoint) {
      requestJson(endpoint, 3500).then(function (payload) {
        applySiteMode(payload && payload.siteMode);
        applyContactSettings(payload && payload.settings);
        var products = validApiProducts(payload);
        if (products.length) render(products);
      }).catch(function () {
        if (window.console && window.console.warn) window.console.warn('Zarbang catalog API unavailable; keeping the local sample catalog.');
      });
    }
  }

  if (i18n && typeof i18n.onLanguageChange === 'function') {
    i18n.onLanguageChange(function () {
      if (siteClosed) return;
      renderContactSettings();
      if (currentItems) render(currentItems);
      var disc = document.querySelector('.landing__disc');
      if (disc && disc.getAttribute('href') === '#products') {
        disc.setAttribute('aria-label', tr('landing.aria', 'Zarbang — explore objects'));
      }
    });
  }

  var form = document.getElementById('join-form');
  var pendingTestPayment = null;
  function apiRoot() {
    var endpoint = apiUrl();
    return endpoint ? endpoint.replace(/\/api\/public\/site$/, '/api/public') : '';
  }
  function publicPost(path, body, idempotencyKey) {
    var root = apiRoot();
      return window.fetch(root + '/csrf', { credentials: 'include' }).then(function (response) { if (!response.ok) throw new Error('CSRF request failed'); return response.json(); }).then(function (csrf) {
      return window.fetch(root + path, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf.csrfToken, 'Idempotency-Key': idempotencyKey || 'test_' + Date.now() + '_' + Math.random().toString(36).slice(2) }, body: JSON.stringify(body) });
    }).then(function (response) { return response.json().then(function (payload) { if (!response.ok) throw new Error(payload.error || 'Request failed'); return payload; }); });
  }
  if (details.addEventListener) details.addEventListener('click', function (event) {
    var target = event.target;
    if (!target || !target.getAttribute) return;
    var slug = target.getAttribute('data-test-start');
    var outcome = target.getAttribute('data-test-outcome');
    var result = target.parentNode.classList && target.parentNode.classList.contains('test-payment-result')
      ? target.parentNode : target.parentNode.querySelector('.test-payment-result');
    if (slug) {
      target.disabled = true;
      result.textContent = tr('payment.creating', 'Creating a local test order…');
      publicPost('/test-payments', { productSlug: slug }).then(function (order) {
        pendingTestPayment = order;
        result.innerHTML = escapeHTML(tr('payment.orderPrefix', 'Test order ')) + escapeHTML(order.reference) + ' · ' + escapeHTML(number(order.amountToman)) + ' <button class="button button-muted" type="button" data-test-outcome="success">' + escapeHTML(tr('payment.simulateSuccess', 'Simulate success')) + '</button> <button class="button button-muted" type="button" data-test-outcome="failure">' + escapeHTML(tr('payment.simulateFailure', 'Simulate failure')) + '</button>';
      }).catch(function () { result.textContent = tr('payment.unavailable', 'Local simulator unavailable. No payment was made.'); target.disabled = false; });
    } else if (outcome && pendingTestPayment) {
      target.disabled = true;
      publicPost('/test-payments/' + encodeURIComponent(pendingTestPayment.orderId) + '/complete', { outcome: outcome, callbackToken: pendingTestPayment.callbackToken }).then(function (done) {
        result.textContent = tr('payment.resultPrefix', 'Local test result: ') + done.status + tr('payment.reference', ' · reference ') + pendingTestPayment.reference;
        pendingTestPayment = null;
      }).catch(function () { result.textContent = tr('payment.verifyFailed', 'Test verification failed. No real payment was made.'); target.disabled = false; });
    }
  });
  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var message = document.getElementById('form-message');
    if (!form.checkValidity()) {
      message.textContent = tr('join.invalidMessage', 'Please correct the highlighted fields. No information has been sent or saved.');
      if (message.setAttribute) message.setAttribute('data-i18n', 'join.invalidMessage');
      form.reportValidity();
      return;
    }
    message.textContent = tr('join.previewMessage', 'Entries open soon. This preview does not send or save your information.');
    if (message.setAttribute) message.setAttribute('data-i18n', 'join.previewMessage');
  });
}());
