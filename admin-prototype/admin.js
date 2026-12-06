'use strict';

/* B1 preview adapter: in-memory only. B2 replaces this module with the Worker API. */
(function () {
  var seededProducts = [
    { id: 'orbit', slug: 'object-orbit', title: 'Orbit Vessel', description: 'Sample record for panel review.', basePriceToman: 2400000, entryFeeToman: 120000, opensAt: '', closesAt: '', status: 'draft', hidden: false },
    { id: 'fold', slug: 'object-fold', title: 'Folded Form', description: 'Sample record for panel review.', basePriceToman: 1800000, entryFeeToman: 90000, opensAt: '', closesAt: '', status: 'draft', hidden: false }
  ];
  var seedPages = {
    rules: '# Rules\n\nPlaceholder — the owner will provide the final text.',
    privacy: '# Privacy\n\nPlaceholder — the owner will provide the final text.',
    refunds: '# Refunds\n\nPlaceholder — the owner will provide the final text.',
    contact: '# Contact\n\nPhone: +98-28-33322811\n\nAddress: Qazvin, Ferdowsi St., Alley 24, No. 251\n\nقزوین، خیابان فردوسی، کوچه ۲۴، پلاک ۲۵۱'
  };
  var mockApi = (function () {
    var products = seededProducts.slice();
    var pages = Object.assign({}, seedPages);
    var settings = { phone: '+98-28-33322811', addressEn: 'Qazvin, Ferdowsi St., Alley 24, No. 251', addressFa: 'قزوین، خیابان فردوسی، کوچه ۲۴، پلاک ۲۵۱', gatewayEnabled: false, gatewayName: 'زیبال', gatewayMode: 'test', gatewayPriority: 1, merchantSet: false, allowChoice: false, defaultGateway: 'zibal' };
    return {
      listProducts: function () { return Promise.resolve(products.slice()); },
      saveProduct: function (product) {
        var index = products.findIndex(function (item) { return item.id === product.id; });
        if (index < 0) { product.id = 'local-' + Math.random().toString(36).slice(2, 9); products.push(product); }
        else { products[index] = product; }
        return Promise.resolve(product);
      },
      deleteProduct: function (id) { products = products.filter(function (item) { return item.id !== id; }); return Promise.resolve(); },
      listEntries: function () { return Promise.resolve([]); },
      getPage: function (key) { return Promise.resolve(pages[key] || ''); },
      savePage: function (key, value) { pages[key] = value; return Promise.resolve(); },
      getSettings: function () { return Promise.resolve(Object.assign({}, settings)); },
      saveSettings: function (value) { settings = Object.assign({}, settings, value); return Promise.resolve(settings); },
      updatePassword: function () { return Promise.resolve(); },
      setupTotp: function () { return Promise.resolve({ secret: 'LOCAL-PREVIEW-ONLY', uri: '' }); },
      verifyTotp: function () { return Promise.resolve(); },
      recoveryCodes: function () { return Promise.resolve(['DEMO-ONLY-01', 'DEMO-ONLY-02', 'DEMO-ONLY-03', 'DEMO-ONLY-04']); },
      listSessions: function () { return Promise.resolve([{ id: 'current', label: 'این دستگاه · محیط محلی', current: true }]); },
      logoutAll: function () { return Promise.resolve(); }
    };
  }());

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
    return mockApi.listProducts().then(function (products) {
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
      var hide = element('button', { type: 'button', 'class': 'small-action' }, p.hidden ? 'نمایش' : 'پنهان‌سازی'); hide.addEventListener('click', function () { saveProduct(Object.assign({}, p, { hidden: !p.hidden })); });
      var del = element('button', { type: 'button', 'class': 'small-action danger' }, 'حذف'); del.addEventListener('click', function () { if (window.confirm('این محصول حذف شود؟')) { mockApi.deleteProduct(p.id).then(refreshProducts); } });
      group.appendChild(edit); group.appendChild(hide); group.appendChild(del); actions.appendChild(group); tr.appendChild(actions); body.appendChild(tr);
    });
  }
  function resetProduct() { $('product-form').reset(); $('p-id').value = ''; $('product-form-heading').textContent = 'محصول تازه'; }
  function showProductForm() { $('product-editor').hidden = false; $('p-title').focus(); }
  function openProduct(p) {
    $('p-id').value = p.id; $('p-title').value = p.title; $('p-slug').value = p.slug; $('p-description').value = p.description || '';
    $('p-base').value = p.basePriceToman; $('p-fee').value = p.entryFeeToman; $('p-opens').value = p.opensAt || ''; $('p-closes').value = p.closesAt || '';
    $('p-status').value = p.status; $('p-hidden').checked = p.hidden; $('product-form-heading').textContent = 'ویرایش محصول'; showProductForm();
  }
  function saveProduct(product) { return mockApi.saveProduct(product).then(refreshProducts); }
  $('new-product').addEventListener('click', function () { resetProduct(); showProductForm(); });
  $('close-product').addEventListener('click', function () { $('product-editor').hidden = true; });
  $('cancel-product').addEventListener('click', function () { $('product-editor').hidden = true; resetProduct(); });
  $('product-search').addEventListener('input', renderProducts);
  $('product-form').addEventListener('submit', function (event) {
    event.preventDefault();
    if (!$('product-form').reportValidity()) { return; }
    var opensAt = $('p-opens').value, closesAt = $('p-closes').value;
    if (opensAt && closesAt && new Date(closesAt) <= new Date(opensAt)) { $('p-closes').setCustomValidity('زمان پایان باید پس از آغاز باشد.'); $('p-closes').reportValidity(); $('p-closes').setCustomValidity(''); return; }
    var data = { id: $('p-id').value || undefined, title: $('p-title').value.trim(), slug: $('p-slug').value.trim(), description: $('p-description').value.trim(), basePriceToman: Number($('p-base').value), entryFeeToman: Number($('p-fee').value), opensAt: opensAt, closesAt: closesAt, status: $('p-status').value, hidden: $('p-hidden').checked };
    if (currentProducts.some(function (p) { return p.slug === data.slug && p.id !== data.id; })) { $('p-slug').setCustomValidity('این شناسه قبلاً استفاده شده است.'); $('p-slug').reportValidity(); $('p-slug').setCustomValidity(''); return; }
    saveProduct(data).then(function () { $('product-editor').hidden = true; resetProduct(); message('محصول در پیش‌نمایش محلی ذخیره شد.'); });
  });

  function renderEntryProductFilter() {
    var select = $('entry-product'), previous = select.value; select.textContent = '';
    select.appendChild(element('option', { value: '' }, 'همهٔ محصولات'));
    currentProducts.forEach(function (p) { select.appendChild(element('option', { value: p.id }, p.title)); });
    select.value = previous;
  }
  function renderEntries() {
    var body = $('entry-rows'); body.textContent = ''; $('entries-empty').hidden = false;
  }
  $('entry-product').addEventListener('change', renderEntries); $('entry-payment').addEventListener('change', renderEntries);
  function csvSafe(value) {
    var text = String(value == null ? '' : value);
    if (/^[\s\uFEFF]*[=+\-@]/.test(text)) { text = "'" + text; }
    return '"' + text.replace(/"/g, '""') + '"';
  }
  $('export-csv').addEventListener('click', function () {
    var rows = [['نام', 'تلفن', 'روش تماس', 'نشانی', 'محصول', 'وضعیت پرداخت', 'زمان', 'کد پیگیری']];
    var csv = '\ufeff' + rows.map(function (row) { return row.map(csvSafe).join(','); }).join('\r\n');
    var link = element('a', { download: 'zarbang-entries.csv', href: URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' })) });
    document.body.appendChild(link); link.click(); link.remove(); window.setTimeout(function () { URL.revokeObjectURL(link.href); }, 1000); message('خروجی خالی آماده شد.');
  });

  function loadPage() { mockApi.getPage($('page-key').value).then(function (value) { $('page-content').value = value; }); }
  $('page-key').addEventListener('change', loadPage); $('save-page').addEventListener('click', function () { mockApi.savePage($('page-key').value, $('page-content').value).then(function () { $('page-status').textContent = 'در پیش‌نمایش محلی ذخیره شد.'; message('صفحه ذخیره شد.'); }); });
  function loadSettings() { mockApi.getSettings().then(function (s) {
    $('site-phone').value = s.phone; $('site-address-en').value = s.addressEn; $('site-address-fa').value = s.addressFa;
    $('gateway-enabled').checked = s.gatewayEnabled; $('gateway-name').value = s.gatewayName; $('gateway-mode').value = s.gatewayMode; $('gateway-priority').value = s.gatewayPriority; $('allow-choice').checked = s.allowChoice; $('default-gateway').value = s.defaultGateway;
    $('credential-state').textContent = s.merchantSet ? 'شناسهٔ پذیرنده تنظیم شده' : 'شناسهٔ پذیرنده تنظیم نشده';
  }); }
  $('save-settings').addEventListener('click', function () {
    var input = $('gateway-merchant'), hasNewSecret = input.value.length > 0;
    var s = { phone: $('site-phone').value.trim(), addressEn: $('site-address-en').value.trim(), addressFa: $('site-address-fa').value.trim(), gatewayEnabled: $('gateway-enabled').checked, gatewayName: $('gateway-name').value.trim(), gatewayMode: $('gateway-mode').value, gatewayPriority: Number($('gateway-priority').value), allowChoice: $('allow-choice').checked, defaultGateway: $('default-gateway').value, merchantSet: hasNewSecret || $('credential-state').textContent.indexOf('تنظیم شده') === 0 };
    mockApi.saveSettings(s).then(function () { input.value = ''; $('credential-state').textContent = s.merchantSet ? 'شناسهٔ پذیرنده تنظیم شده' : 'شناسهٔ پذیرنده تنظیم نشده'; message('تنظیمات در پیش‌نمایش محلی ذخیره شد.'); });
  });
  $('gateway-enabled').addEventListener('change', function () { if ($('gateway-enabled').checked) { message('پیش از فعال‌سازی واقعی، پیکربندی امن درگاه لازم است.'); } });

  $('password-form').addEventListener('submit', function (event) {
    event.preventDefault(); var error = $('password-error'), next = $('new-password').value;
    if (!$('password-form').reportValidity()) { return; }
    if (next !== $('confirm-password').value) { error.textContent = 'تکرار گذرواژه با گذرواژهٔ تازه یکسان نیست.'; error.hidden = false; $('confirm-password').focus(); return; }
    error.hidden = true; mockApi.updatePassword().then(function () { $('password-form').reset(); message('این پیش‌نمایش امکان تغییر واقعی گذرواژه را ندارد.'); });
  });
  $('setup-totp').addEventListener('click', function () { mockApi.setupTotp().then(function (result) { document.querySelector('.totp-field').hidden = false; message('کلید آزمایشی: ' + result.secret); $('totp-code').focus(); }); });
  $('totp-code').addEventListener('change', function () { if ($('totp-code').checkValidity()) { mockApi.verifyTotp().then(function () { message('کد آزمایشی پذیرفته شد.'); }); } });
  $('recovery-codes').addEventListener('click', function () { mockApi.recoveryCodes().then(function (codes) { var list = $('recovery-list'); list.textContent = ''; codes.forEach(function (code) { list.appendChild(element('li', {}, code)); }); $('recovery-output').hidden = false; }); });
  $('logout-all').addEventListener('click', function () { mockApi.logoutAll().then(function () { message('نشست‌های محلی پاک شد؛ در این پیش‌نمایش ورود واقعی وجود ندارد.'); }); });
  function loadSessions() { mockApi.listSessions().then(function (sessions) { var list = $('session-list'); list.textContent = ''; sessions.forEach(function (session) { var row = element('div', { 'class': 'session-row' }); row.appendChild(element('span', { 'class': 'session-device', 'aria-hidden': 'true' }, '⌘')); var detail = element('span', { 'class': 'session-details' }); detail.appendChild(element('strong', {}, session.label)); detail.appendChild(element('small', {}, 'این نشست فقط دادهٔ نمایشی است.')); row.appendChild(detail); if (session.current) { row.appendChild(element('span', { 'class': 'session-current' }, 'این نشست')); } list.appendChild(row); }); }); }

  $('stat-entries').textContent = '۰'; $('stat-paid').textContent = '۰';
  refreshProducts(); loadPage(); loadSettings(); loadSessions(); renderEntries();
}());
