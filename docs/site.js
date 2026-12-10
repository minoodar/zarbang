(function () {
  'use strict';

  var fallback = [
    { id: 'orbit', name: 'Orbit Vessel', sample: true, status: 'not-open', basePriceToman: 1200000, entryFeeToman: 25000, opensAt: null, closesAt: null, description: 'Fictional sample object for layout demonstration.', specifications: { material: 'Resin-like printed form (sample)', dimensions: '120 × 95 × 80 mm (sample)', quantity: 'Single fictional sample piece' }, artwork: 'art-orbit' },
    { id: 'fold', name: 'Fold Study', sample: true, status: 'not-open', basePriceToman: 850000, entryFeeToman: 20000, opensAt: null, closesAt: null, description: 'Fictional sample object for layout demonstration.', specifications: { material: 'Printed polymer (sample)', dimensions: '105 × 70 × 65 mm (sample)', quantity: 'Single fictional sample piece' }, artwork: 'art-fold' },
    { id: 'still', name: 'Still Form', sample: true, status: 'not-open', basePriceToman: 640000, entryFeeToman: 18000, opensAt: null, closesAt: null, description: 'Fictional sample object for layout demonstration.', specifications: { material: 'Printed polymer (sample)', dimensions: '90 × 90 × 110 mm (sample)', quantity: 'Single fictional sample piece' }, artwork: 'art-still' }
  ];
  var grid = document.getElementById('product-grid');
  var details = document.getElementById('product-details');
  var number = function (value) { return new Intl.NumberFormat('en-US').format(value) + ' Toman'; };

  function escapeHTML(value) {
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function art(item, large) {
    var type = item.artwork;
    var cls = type === 'art-fold' ? 'art-fold' : (type === 'art-still' ? 'art-still' : 'art-orbit');
    var shape = cls === 'art-fold' ? '<span class="fold-shape"></span><span class="fold-shadow"></span>' : (cls === 'art-still' ? '<span class="still-shape"></span><span class="still-shadow"></span>' : '<span class="orb orb-one"></span><span class="orb orb-two"></span>');
    var label = item.sample ? 'FICTIONAL SAMPLE · NOT OPEN' : 'AUCTION OBJECT';
    return '<div class="object-art ' + cls + (large ? ' large-art' : '') + '" aria-hidden="true"><span class="art-label">' + label + '</span>' + shape + '</div>';
  }

  function statusLabel(item) {
    if (item.sample) return 'NOT OPEN';
    if (item.status === 'ended') return 'ENDED';
    if (item.status === 'open') return 'LISTED · ENTRIES OPEN SOON';
    return 'NOT OPEN';
  }

  function dateLabel(value, sample) {
    if (sample || !value) return 'Not scheduled';
    var date = new Date(value);
    return isNaN(date.getTime()) ? 'Not scheduled' : date.toLocaleString();
  }

  function render(items) {
    if (!Array.isArray(items)) return;
    if (!items.length) {
      grid.innerHTML = '<p class="empty-catalog">No objects are listed right now.</p>';
      details.textContent = '';
      return;
    }
    grid.innerHTML = items.map(function (item) {
      var label = statusLabel(item);
      var aria = item.sample ? ', fictional sample, not open' : ', ' + label.toLowerCase();
      return '<article class="object-card"><a class="object-card-link" href="#object-' + encodeURIComponent(item.id) + '" aria-label="View ' + escapeHTML(item.name) + escapeHTML(aria) + '">' + art(item, false) + '<div class="card-copy"><div class="card-top"><span>' + (item.sample ? 'FICTIONAL SAMPLE' : 'AUCTION OBJECT') + '</span><span>' + escapeHTML(label) + '</span></div><h3>' + escapeHTML(item.name) + '</h3><p>' + escapeHTML(item.description) + '</p><div class="card-facts"><span>Base price<strong>' + number(item.basePriceToman) + '</strong></span><span>Entry fee<strong>' + number(item.entryFeeToman) + '</strong></span></div><span class="text-link">View details ↗</span></div></a></article>';
    }).join('');

    details.innerHTML = items.map(function (item) {
      var specs = Object.keys(item.specifications || {}).map(function (key) {
        return '<div><dt>' + escapeHTML(key) + '</dt><dd>' + escapeHTML(item.specifications[key]) + '</dd></div>';
      }).join('');
      var status = item.sample ? 'Fictional sample · entries not open' : statusLabel(item);
      var note = item.sample ? 'This fictional sample is not a live auction. No countdown is shown.' : 'The entry and payment flow is not connected yet. Entries open soon.';
      var localTest = !item.sample && item.status === 'open' && ['localhost', '127.0.0.1'].indexOf(window.location.hostname) !== -1
        ? '<button class="button button-muted" type="button" data-test-start="' + escapeHTML(item.id) + '">Start local test checkout</button><p class="fine-print">Local simulator only · no real payment or personal data.</p><div class="test-payment-result" aria-live="polite"></div>'
        : '<a class="button button-muted" href="#join">Entries open soon</a>';
      return '<section class="item-detail" id="object-' + encodeURIComponent(item.id) + '" aria-labelledby="title-' + encodeURIComponent(item.id) + '"><a class="breadcrumb" href="#products">← Back to objects</a><div class="item-layout">' + art(item, true) + '<div class="item-copy"><p class="eyebrow">' + (item.sample ? 'FICTIONAL SAMPLE · NOT OPEN' : 'AUCTION OBJECT') + '</p><h2 id="title-' + encodeURIComponent(item.id) + '">' + escapeHTML(item.name) + '</h2><p class="lead">' + escapeHTML(item.description) + '</p><dl class="fact-list"><div><dt>Status</dt><dd>' + escapeHTML(status) + '</dd></div><div><dt>Base price</dt><dd>' + number(item.basePriceToman) + '</dd></div><div><dt>Entry fee</dt><dd>' + number(item.entryFeeToman) + '</dd></div><div><dt>Opens</dt><dd>' + escapeHTML(dateLabel(item.opensAt, item.sample)) + '</dd></div><div><dt>Closes</dt><dd>' + escapeHTML(dateLabel(item.closesAt, item.sample)) + '</dd></div></dl><p class="fine-print">' + escapeHTML(note) + '</p>' + localTest + '<dl class="spec-list">' + specs + '</dl></div></div></section>';
    }).join('');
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

  render(fallback);
  if (window.location.protocol !== 'file:') {
    loadEnamadSettings();
    var endpoint = apiUrl();
    if (endpoint) {
      requestJson(endpoint, 3500).then(function (payload) {
        var products = validApiProducts(payload);
        if (products.length) render(products);
      }).catch(function () {
        if (window.console && window.console.warn) window.console.warn('Zarbang catalog API unavailable; keeping the local sample catalog.');
      });
    }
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
      result.textContent = 'Creating a local test order…';
      publicPost('/test-payments', { productSlug: slug }).then(function (order) {
        pendingTestPayment = order;
        result.innerHTML = 'Test order ' + escapeHTML(order.reference) + ' · ' + number(order.amountToman) + ' <button class="button button-muted" type="button" data-test-outcome="success">Simulate success</button> <button class="button button-muted" type="button" data-test-outcome="failure">Simulate failure</button>';
      }).catch(function () { result.textContent = 'Local simulator unavailable. No payment was made.'; target.disabled = false; });
    } else if (outcome && pendingTestPayment) {
      target.disabled = true;
      publicPost('/test-payments/' + encodeURIComponent(pendingTestPayment.orderId) + '/complete', { outcome: outcome, callbackToken: pendingTestPayment.callbackToken }).then(function (done) {
        result.textContent = 'Local test result: ' + done.status + ' · reference ' + pendingTestPayment.reference;
        pendingTestPayment = null;
      }).catch(function () { result.textContent = 'Test verification failed. No real payment was made.'; target.disabled = false; });
    }
  });
  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var message = document.getElementById('form-message');
    if (!form.checkValidity()) {
      message.textContent = 'Please correct the highlighted fields. No information has been sent or saved.';
      form.reportValidity();
      return;
    }
    message.textContent = 'Entries open soon. This preview does not send or save your information.';
  });
}());
