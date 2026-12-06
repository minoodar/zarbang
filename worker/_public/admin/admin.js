'use strict';

/* Authenticated same-origin client for the Worker API. */
(function () {
  var csrfToken = '';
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
  var adminApi = {
    listProducts: function () { return api('/api/admin/products').then(function (data) { return data.products || []; }); },
    saveProduct: function (item) { return api('/api/admin/products' + (item.id ? '/' + encodeURIComponent(item.id) : ''), { method: item.id ? 'PUT' : 'POST', body: item }); },
    deleteProduct: function (id) { return api('/api/admin/products/' + encodeURIComponent(id), { method: 'DELETE' }); },
    listEntries: function () { var q = new URLSearchParams(); if ($('entry-product').value) q.set('product', $('entry-product').value); if ($('entry-payment').value) q.set('payment', $('entry-payment').value); return api('/api/admin/entries?' + q.toString()).then(function (data) { return data.entries || []; }); },
    getPage: function (key) { return api('/api/admin/pages/' + key).then(function (data) { return data.markdown; }); },
    savePage: function (key, value) { return api('/api/admin/pages/' + key, { method: 'PUT', body: { markdown: value } }); },
    getSettings: function () { return Promise.all([api('/api/admin/settings'), api('/api/admin/gateways')]).then(function (values) { var s = values[0].settings, g = values[1].gateways[0] || {}; return Object.assign({}, s, { gatewayEnabled: g.enabled, gatewayName: g.displayName || 'زیبال', gatewayMode: g.mode || 'test', gatewayPriority: g.priority || 1, merchantSet: g.credentialSet, allowChoice: s.visitorsChooseGateway }); }); },
    saveSettings: function (value) { return api('/api/admin/settings', { method: 'PUT', body: { phone: value.phone, addressEn: value.addressEn, addressFa: value.addressFa, defaultGateway: value.defaultGateway, visitorsChooseGateway: value.allowChoice } }).then(function () { return api('/api/admin/gateways/zibal', { method: 'PUT', body: { displayName: value.gatewayName, enabled: value.gatewayEnabled, mode: value.gatewayMode, priority: value.gatewayPriority, credentials: value.credentials || undefined } }); }); },
    updatePassword: function (value) { return api('/api/admin/password', { method: 'POST', body: value }); },
    setupTotp: function (code) { return api('/api/admin/totp/start', { method: 'POST', body: { currentTotpCode: code } }); },
    verifyTotp: function (code) { return api('/api/admin/totp/confirm', { method: 'POST', body: { code: code } }); },
    recoveryCodes: function (code) { return api('/api/admin/recovery/regenerate', { method: 'POST', body: { totpCode: code } }).then(function (data) { return data.recoveryCodes; }); },
    listSessions: function () { return api('/api/admin/sessions').then(function (data) { return data.sessions || []; }); },
    logoutAll: function (code) { return api('/api/admin/sessions/logout-all', { method: 'POST', body: { totpCode: code } }); }
  };
  var $ = function (id) { return document.getElementById(id); };
  var statusText = { draft: 'پیش‌نویس', open: 'باز', ended: 'پایان‌یافته', pending: 'در انتظار', paid: 'تأییدشده', failed: 'ناموفق' };
  var currentProducts = [];
  var toastTimer;

  function element(tag, attrs, text) {
    var node = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (key) { node.setAttribute(key, attrs[key]); });
    if (text !== undefined) { node.textContent = text; }
    return node;
  }
  function money(value) { return new Intl.NumberFormat('fa-IR').format(Number(value || 0)) + ' تومان'; }
  function message(text, isError) {
    var node = $('toast');
    node.textContent = text;
    node.classList.toggle('error', Boolean(isError));
    node.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () { node.hidden = true; }, 3300);
  }
  function setTab(name, focus) {
    document.querySelectorAll('[data-tab]').forEach(function (tab) {
      var selected = tab.getAttribute('data-tab') === name;
      tab.setAttribute('aria-selected', String(selected));
      tab.classList.toggle('is-active', selected);
      $(tab.getAttribute('aria-controls')).hidden = !selected;
      tab.tabIndex = selected ? 0 : -1;
    });
    if (focus) { $('nav-' + name).focus(); }
  }
  document.querySelectorAll('[data-tab]').forEach(function (tab) {
    tab.addEventListener('click', function () { setTab(tab.getAttribute('data-tab'), false); });
    tab.addEventListener('keydown', function (event) {
      var tabs = Array.prototype.slice.call(document.querySelectorAll('[data-tab]'));
      var index = tabs.indexOf(tab), next = index;
      if (event.key === 'ArrowDown' || event.key === 'ArrowLeft') { next = (index + 1) % tabs.length; }
      else if (event.key === 'ArrowUp' || event.key === 'ArrowRight') { next = (index + tabs.length - 1) % tabs.length; }
      else if (event.key === 'Home') { next = 0; }
      else if (event.key === 'End') { next = tabs.length - 1; }
      else { return; }
      event.preventDefault(); setTab(tabs[next].getAttribute('data-tab'), true);
    });
  });
  setTab('dashboard', false);
  document.querySelectorAll('[data-open-tab]').forEach(function (button) { button.addEventListener('click', function () { setTab(button.dataset.openTab, true); }); });

  function dateLabel(value) {
    if (!value) { return '—'; }
    var date = new Date(value);
    return isNaN(date.getTime()) ? '—' : date.toLocaleString('fa-IR');
  }
  function refreshProducts() {
    return adminApi.listProducts().then(function (products) {
      currentProducts = products;
      $('stat-products').textContent = new Intl.NumberFormat('fa-IR').format(products.filter(function (p) { return !p.hidden; }).length);
      renderProducts(); renderEntryProductFilter();
    });
  }
  function renderProducts() {
    var body = $('product-rows'), query = $('product-search').value.trim().toLocaleLowerCase();
    body.textContent = '';
    var filtered = currentProducts.filter(function (p) { return (p.title + ' ' + p.slug).toLocaleLowerCase().indexOf(query) !== -1; });
    $('product-count').textContent = new Intl.NumberFormat('fa-IR').format(filtered.length) + ' محصول';
    $('products-empty').hidden = filtered.length > 0;
    filtered.forEach(function (p) {
      var tr = document.createElement('tr'), name = element('td'), productCell = element('div', { 'class': 'product-cell' });
      productCell.appendChild(element('span', { 'class': 'product-thumb', 'aria-hidden': 'true' }, '◎'));
      var title = element('span'); title.appendChild(element('strong', {}, p.title)); title.appendChild(element('small', { dir: 'ltr' }, p.slug)); productCell.appendChild(title); name.appendChild(productCell);
      var status = element('span', { 'class': 'status-pill ' + (p.hidden ? 'hidden-status' : p.status), title: p.hidden ? 'پنهان' : statusText[p.status] }, p.hidden ? 'پنهان' : (statusText[p.status] || p.status));
      var statusTd = element('td'); statusTd.appendChild(status);
      tr.appendChild(name); tr.appendChild(statusTd); tr.appendChild(element('td', {}, money(p.basePriceToman))); tr.appendChild(element('td', {}, money(p.entryFeeToman))); tr.appendChild(element('td', {}, dateLabel(p.closesAt)));
      var actions = element('td'), group = element('div', { 'class': 'row-actions' });
      var edit = element('button', { type: 'button', 'class': 'small-action' }, 'ویرایش'); edit.addEventListener('click', function () { openProduct(p); });
      var hide = element('button', { type: 'button', 'class': 'small-action' }, p.hidden ? 'نمایش' : 'پنهان‌سازی'); hide.addEventListener('click', function () { saveProduct(Object.assign({}, p, { hidden: !p.hidden })).catch(showError); });
      var del = element('button', { type: 'button', 'class': 'small-action danger' }, 'حذف'); del.addEventListener('click', function () { if (window.confirm('این محصول حذف شود؟')) { adminApi.deleteProduct(p.id).then(refreshProducts).catch(showError); } });
      group.appendChild(edit); group.appendChild(hide); group.appendChild(del); actions.appendChild(group); tr.appendChild(actions); body.appendChild(tr);
    });
  }
  function resetProduct() { $('product-form').reset(); $('p-id').value = ''; $('product-form-heading').textContent = 'محصول تازه'; }
  function showProductForm() { $('product-editor').hidden = false; $('p-title').focus(); }
  function dateInput(value) { if (!value) return ''; var date = new Date(value); if (isNaN(date.getTime())) return ''; var pad = function (number) { return ('0' + number).slice(-2); }; return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes()); }
  function openProduct(p) {
    $('p-id').value = p.id; $('p-title').value = p.title; $('p-slug').value = p.slug; $('p-description').value = p.description || '';
    $('p-specs').value = (p.specs || []).map(function (spec) { return spec.label + ': ' + spec.value; }).join('\n'); $('p-order').value = p.displayOrder || 0; $('p-artwork').value = p.artworkKey || 'art-orbit';
    $('p-base').value = p.basePriceToman; $('p-fee').value = p.entryFeeToman; $('p-opens').value = dateInput(p.opensAt); $('p-closes').value = dateInput(p.closesAt);
    $('p-status').value = p.status; $('p-hidden').checked = p.hidden; $('product-form-heading').textContent = 'ویرایش محصول'; showProductForm();
  }
  function saveProduct(product) { return adminApi.saveProduct(product).then(refreshProducts); }  $('new-product').addEventListener('click', function () { resetProduct(); showProductForm(); });
  $('close-product').addEventListener('click', function () { $('product-editor').hidden = true; });
  $('cancel-product').addEventListener('click', function () { $('product-editor').hidden = true; resetProduct(); });
  $('product-search').addEventListener('input', renderProducts);
  $('product-form').addEventListener('submit', function (event) {
    event.preventDefault();
    if (!$('product-form').reportValidity()) { return; }
    var opensAt = $('p-opens').value, closesAt = $('p-closes').value;
    if (opensAt && closesAt && new Date(closesAt) <= new Date(opensAt)) { $('p-closes').setCustomValidity('زمان پایان باید پس از آغاز باشد.'); $('p-closes').reportValidity(); $('p-closes').setCustomValidity(''); return; }
    var specs = $('p-specs').value.split(/\r?\n/).filter(Boolean).map(function (line) { var split = line.indexOf(':'); return { label: (split < 0 ? line : line.slice(0, split)).trim(), value: (split < 0 ? '' : line.slice(split + 1)).trim() }; });
    var data = { id: $('p-id').value || undefined, title: $('p-title').value.trim(), slug: $('p-slug').value.trim(), description: $('p-description').value.trim(), specs: specs, artworkKey: $('p-artwork').value, displayOrder: Number($('p-order').value), basePriceToman: Number($('p-base').value), entryFeeToman: Number($('p-fee').value), opensAt: opensAt, closesAt: closesAt, status: $('p-status').value, hidden: $('p-hidden').checked };
    if (currentProducts.some(function (p) { return p.slug === data.slug && p.id !== data.id; })) { $('p-slug').setCustomValidity('این شناسه قبلاً استفاده شده است.'); $('p-slug').reportValidity(); $('p-slug').setCustomValidity(''); return; }
    saveProduct(data).then(function () { $('product-editor').hidden = true; resetProduct(); message('محصول ذخیره شد.'); }).catch(showError);
  });

  function renderEntryProductFilter() {
    var select = $('entry-product'), previous = select.value; select.textContent = '';
    select.appendChild(element('option', { value: '' }, 'همهٔ محصولات'));
    currentProducts.forEach(function (p) { select.appendChild(element('option', { value: p.id }, p.title)); });
    select.value = previous;
  }
  function renderEntries() {
    adminApi.listEntries().then(function (entries) {
      var body = $('entry-rows'); body.textContent = ''; $('entries-empty').hidden = entries.length > 0;
      entries.forEach(function (entry) {
        var tr = document.createElement('tr');
        tr.appendChild(element('td', {}, entry.full_name));
        tr.appendChild(element('td', {}, entry.contact_method));
        tr.appendChild(element('td', {}, entry.product_title));
        tr.appendChild(element('td', {}, statusText[entry.payment_status] || entry.payment_status));
        tr.appendChild(element('td', {}, dateLabel(entry.created_at)));
        tr.appendChild(element('td', { dir: 'ltr' }, entry.payment_reference || '—'));
        var actionCell = element('td'), action = element('button', { type: 'button', 'class': 'small-action' }, entry.entry_status === 'active' ? 'لغو ورود' : 'فعال‌سازی');
        action.addEventListener('click', function () { api('/api/admin/entries/' + encodeURIComponent(entry.id), { method: 'PATCH', body: { status: entry.entry_status === 'active' ? 'cancelled' : 'active' } }).then(renderEntries).catch(showError); });
        actionCell.appendChild(action); tr.appendChild(actionCell); body.appendChild(tr);
      });
    }).catch(showError);
  }
  function showError(error) { message(error.message || 'درخواست انجام نشد.', true); }
  $('entry-product').addEventListener('change', renderEntries); $('entry-payment').addEventListener('change', renderEntries);
  $('export-csv').addEventListener('click', function () { window.location.href = '/api/admin/entries.csv' + ($('entry-product').value ? '?product=' + encodeURIComponent($('entry-product').value) : ''); });

  function loadPage() { adminApi.getPage($('page-key').value).then(function (value) { $('page-content').value = value; }).catch(showError); }
  $('page-key').addEventListener('change', loadPage);
  $('save-page').addEventListener('click', function () { adminApi.savePage($('page-key').value, $('page-content').value).then(function () { $('page-status').textContent = 'ذخیره شد.'; message('صفحه ذخیره شد.'); }).catch(showError); });
  function loadSettings() { adminApi.getSettings().then(function (s) {
    $('site-phone').value = s.phone; $('site-address-en').value = s.addressEn; $('site-address-fa').value = s.addressFa;
    $('gateway-enabled').checked = s.gatewayEnabled; $('gateway-name').value = s.gatewayName; $('gateway-mode').value = s.gatewayMode; $('gateway-priority').value = s.gatewayPriority; $('allow-choice').checked = s.allowChoice; $('default-gateway').value = s.defaultGateway;
    $('credential-state').textContent = s.merchantSet ? 'شناسهٔ پذیرنده تنظیم شده' : 'شناسهٔ پذیرنده تنظیم نشده';
  }).catch(showError); }
  $('save-settings').addEventListener('click', function () {
    var input = $('gateway-merchant'), s = { phone: $('site-phone').value.trim(), addressEn: $('site-address-en').value.trim(), addressFa: $('site-address-fa').value.trim(), gatewayEnabled: $('gateway-enabled').checked, gatewayName: $('gateway-name').value.trim(), gatewayMode: $('gateway-mode').value, gatewayPriority: Number($('gateway-priority').value), allowChoice: $('allow-choice').checked, defaultGateway: $('default-gateway').value, credentials: input.value };
    adminApi.saveSettings(s).then(function (data) { input.value = ''; $('credential-state').textContent = data.gateway.credentialSet ? 'شناسهٔ پذیرنده تنظیم شده' : 'شناسهٔ پذیرنده تنظیم نشده'; message('تنظیمات ذخیره شد.'); }).catch(showError);
  });
  $('gateway-enabled').addEventListener('change', function () { if ($('gateway-enabled').checked) { message('آداپتر تا بررسی مستندات رسمی غیرفعال می‌ماند.', true); $('gateway-enabled').checked = false; } });

  $('password-form').addEventListener('submit', function (event) {
    event.preventDefault(); var error = $('password-error'), next = $('new-password').value;
    if (!$('password-form').reportValidity()) return;
    if (next !== $('confirm-password').value) { error.textContent = 'تکرار گذرواژه با گذرواژهٔ تازه یکسان نیست.'; error.hidden = false; $('confirm-password').focus(); return; }
    error.hidden = true;
    adminApi.updatePassword({ currentPassword: $('current-password').value, newPassword: next, totpCode: $('password-totp').value }).then(function () { $('password-form').reset(); message('گذرواژه تغییر کرد؛ برای ورود دوباره به صفحهٔ ورود منتقل می‌شوید.'); window.setTimeout(function () { window.location.replace('/login/'); }, 900); }).catch(showError);
  });
  $('setup-totp').addEventListener('click', function () { adminApi.setupTotp($('totp-reauth-code').value).then(function (result) { $('totp-setup-details').hidden = false; $('totp-secret').textContent = result.secret; $('totp-uri').textContent = result.otpauthUrl; document.querySelector('.totp-field').hidden = false; $('totp-code').focus(); }).catch(showError); });
  $('totp-code').addEventListener('change', function () { if ($('totp-code').checkValidity()) { adminApi.verifyTotp($('totp-code').value).then(function (data) { showRecoveryCodes(data.recoveryCodes); message('تأیید دومرحله‌ای به‌روزرسانی شد.'); }).catch(showError); } });
  function showRecoveryCodes(codes) { var list = $('recovery-list'); list.textContent = ''; (codes || []).forEach(function (code) { list.appendChild(element('li', {}, code)); }); $('recovery-output').hidden = false; }
  $('recovery-codes').addEventListener('click', function () { adminApi.recoveryCodes($('totp-reauth-code').value).then(showRecoveryCodes).catch(showError); });
  $('logout-all').addEventListener('click', function () { adminApi.logoutAll($('totp-reauth-code').value).then(function () { message('همهٔ نشست‌ها بسته شدند.'); window.setTimeout(function () { window.location.replace('/login/'); }, 900); }).catch(showError); });
  function loadSessions() { adminApi.listSessions().then(function (sessions) { var list = $('session-list'); list.textContent = ''; sessions.forEach(function (session) { var row = element('div', { 'class': 'session-row' }); row.appendChild(element('span', { 'class': 'session-device', 'aria-hidden': 'true' }, '⌘')); var detail = element('span', { 'class': 'session-details' }); detail.appendChild(element('strong', {}, session.label)); detail.appendChild(element('small', {}, 'آخرین فعالیت: ' + dateLabel(session.lastSeenAt))); row.appendChild(detail); if (session.current) row.appendChild(element('span', { 'class': 'session-current' }, 'این نشست')); list.appendChild(row); }); }).catch(showError); }
  function boot() {
    api('/api/auth/me').then(function (data) {
      csrfToken = data.csrfToken;
      return Promise.all([refreshProducts(), loadPage(), loadSettings(), loadSessions(), api('/api/admin/summary')]);
    }).then(function (results) {
      var summary = results[4];
      $('stat-entries').textContent = new Intl.NumberFormat('fa-IR').format(summary.entries);
      $('stat-paid').textContent = new Intl.NumberFormat('fa-IR').format(summary.paid);
      renderEntries();
    }).catch(function () { window.location.replace('/login/'); });
  }
  boot();}());
