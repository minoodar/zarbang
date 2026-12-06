(function () {
  'use strict';

  var KEY = 'zarbang-admin-proto-v1';
  var STATUS = { draft: 'پیش‌نویس', active: 'فعال', ended: 'پایان‌یافته' };
  var PAY = { pending: 'در انتظار', paid: 'پرداخت‌شده', failed: 'ناموفق' };
  var CONTACT = { phone: 'تماس تلفنی', whatsapp: 'واتساپ', telegram: 'تلگرام', email: 'ایمیل' };
  var state = load();

  function $(id) { return document.getElementById(id); }
  function load() {
    try {
      var s = JSON.parse(localStorage.getItem(KEY));
      if (s && s.products instanceof Array && s.entries instanceof Array) { return s; }
    } catch (e) {}
    return { products: [], entries: [] };
  }
  function save() { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) {} }
  function uid(p) { return p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
  function fmt(n) { return Number(n || 0).toLocaleString('fa-IR'); }
  function fdate(v) { var d = new Date(v); return v && !isNaN(d) ? d.toLocaleString('fa-IR') : '—'; }
  function el(tag, attrs, kids) {
    var e = document.createElement(tag), k, i;
    for (k in (attrs || {})) {
      if (k === 'text') { e.textContent = attrs[k]; } else { e.setAttribute(k, attrs[k]); }
    }
    for (i = 0; i < (kids || []).length; i++) { e.appendChild(kids[i]); }
    return e;
  }
  function td(text, attrs) { attrs = attrs || {}; attrs.text = text; return el('td', attrs); }
  function productById(id) {
    for (var i = 0; i < state.products.length; i++) { if (state.products[i].id === id) { return state.products[i]; } }
    return null;
  }
  function countFor(id) { return state.entries.filter(function (e) { return e.productId === id; }).length; }

  /* ---------- tabs ---------- */
  var tabs = ['products', 'entries', 'backup'];
  tabs.forEach(function (name) {
    $('tab-' + name).addEventListener('click', function () {
      tabs.forEach(function (n) {
        $('tab-' + n).setAttribute('aria-selected', String(n === name));
        $('panel-' + n).hidden = n !== name;
      });
    });
  });

  /* ---------- stats ---------- */
  function renderStats() {
    var paid = state.entries.filter(function (e) { return e.pay === 'paid'; });
    var sum = 0;
    paid.forEach(function (e) { var p = productById(e.productId); sum += p ? Number(p.fee) : 0; });
    $('st-active').textContent = fmt(state.products.filter(function (p) { return p.status === 'active'; }).length);
    $('st-entries').textContent = fmt(state.entries.length);
    $('st-paid').textContent = fmt(paid.length);
    $('st-sum').textContent = fmt(sum);
  }

  /* ---------- products ---------- */
  function resetForm() {
    $('product-form').reset();
    $('f-id').value = '';
    $('form-title').textContent = 'محصول جدید';
  }
  function editProduct(p) {
    $('f-id').value = p.id; $('f-title').value = p.title; $('f-desc').value = p.desc;
    $('f-images').value = p.images.join('\n'); $('f-start').value = p.start; $('f-fee').value = p.fee;
    $('f-from').value = p.from; $('f-to').value = p.to; $('f-status').value = p.status;
    $('form-title').textContent = 'ویرایش محصول';
    $('f-title').focus();
  }
  function renderProducts() {
    var tb = $('products-body');
    tb.textContent = '';
    if (!state.products.length) { tb.appendChild(el('tr', null, [td('هنوز محصولی ثبت نشده.', { colspan: 7 })])); }
    state.products.forEach(function (p) {
      var edit = el('button', { type: 'button', text: 'ویرایش' });
      var del = el('button', { type: 'button', 'class': 'danger', text: 'حذف' });
      edit.addEventListener('click', function () { editProduct(p); });
      del.addEventListener('click', function () {
        if (!window.confirm('این محصول و شرکت‌کنندگانش حذف شود؟')) { return; }
        state.products = state.products.filter(function (x) { return x.id !== p.id; });
        state.entries = state.entries.filter(function (x) { return x.productId !== p.id; });
        save(); renderAll();
      });
      tb.appendChild(el('tr', null, [
        td(p.title), td(STATUS[p.status] || p.status), td(fmt(p.start)), td(fmt(p.fee)),
        td(fdate(p.to)), td(fmt(countFor(p.id))), el('td', null, [edit, del])
      ]));
    });
  }
  $('product-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var id = $('f-id').value;
    var p = id ? productById(id) : null;
    if (!p) { p = { id: uid('p') }; state.products.push(p); }
    p.title = $('f-title').value.trim();
    p.desc = $('f-desc').value.trim();
    p.images = $('f-images').value.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
    p.start = Number($('f-start').value) || 0;
    p.fee = Number($('f-fee').value) || 0;
    p.from = $('f-from').value;
    p.to = $('f-to').value;
    p.status = $('f-status').value;
    save(); resetForm(); renderAll();
  });
  $('f-reset').addEventListener('click', resetForm);

  /* ---------- entries ---------- */
  function renderProductFilter() {
    var sel = $('e-product'), cur = sel.value;
    sel.textContent = '';
    sel.appendChild(el('option', { value: '', text: 'همه' }));
    state.products.forEach(function (p) { sel.appendChild(el('option', { value: p.id, text: p.title })); });
    sel.value = cur;
  }
  function filteredEntries() {
    var pid = $('e-product').value, pay = $('e-pay').value;
    return state.entries.filter(function (e) { return (!pid || e.productId === pid) && (!pay || e.pay === pay); });
  }
  function renderEntries() {
    var tb = $('entries-body');
    tb.textContent = '';
    var list = filteredEntries();
    if (!list.length) { tb.appendChild(el('tr', null, [td('شرکت‌کننده‌ای نیست.', { colspan: 8 })])); }
    list.forEach(function (e) {
      var p = productById(e.productId);
      var sel = el('select', { 'aria-label': 'وضعیت پرداخت' });
      Object.keys(PAY).forEach(function (k) { sel.appendChild(el('option', { value: k, text: PAY[k] })); });
      sel.value = e.pay;
      sel.addEventListener('change', function () { e.pay = sel.value; save(); renderStats(); });
      tb.appendChild(el('tr', null, [
        td(e.name), td(e.phone + (e.email ? ' / ' + e.email : '')), td(CONTACT[e.contact] || e.contact),
        td(e.address), td(p ? p.title : '—'), el('td', null, [sel]), td(e.trackId || '—'), td(fdate(e.at))
      ]));
    });
  }
  $('e-product').addEventListener('change', renderEntries);
  $('e-pay').addEventListener('change', renderEntries);
  $('e-sample').addEventListener('click', function () {
    if (!state.products.length) { window.alert('اول یک محصول ثبت کن.'); return; }
    var p = state.products[0];
    state.entries.push({
      id: uid('e'), productId: p.id, name: 'نمونه', phone: '09120000000', email: '', contact: 'whatsapp',
      address: 'تهران، خیابان نمونه، پلاک ۱ — کدپستی ۱۲۳۴۵۶۷۸۹۰', pay: 'pending', trackId: '', at: new Date().toISOString()
    });
    save(); renderAll();
  });
  function csvCell(v) { return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"'; }
  function download(name, type, text) {
    var a = el('a', { download: name, href: URL.createObjectURL(new Blob([text], { type: type })) });
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }
  $('e-csv').addEventListener('click', function () {
    var rows = [['نام', 'تلفن', 'ایمیل', 'روش تماس', 'آدرس', 'محصول', 'پرداخت', 'کد پیگیری', 'زمان']];
    filteredEntries().forEach(function (e) {
      var p = productById(e.productId);
      rows.push([e.name, e.phone, e.email, CONTACT[e.contact], e.address, p ? p.title : '', PAY[e.pay], e.trackId, e.at]);
    });
    download('entries.csv', 'text/csv;charset=utf-8', '\ufeff' + rows.map(function (r) { return r.map(csvCell).join(','); }).join('\n'));
  });

  /* ---------- backup ---------- */
  $('b-export').addEventListener('click', function () {
    download('zarbang-backup.json', 'application/json', JSON.stringify(state, null, 2));
  });
  $('b-import').addEventListener('change', function (ev) {
    var f = ev.target.files[0];
    if (!f) { return; }
    var r = new FileReader();
    r.onload = function () {
      try {
        var s = JSON.parse(r.result);
        if (!(s.products instanceof Array && s.entries instanceof Array)) { throw new Error('bad'); }
        state = s; save(); renderAll(); $('b-msg').textContent = 'بازگردانی شد.';
      } catch (e) { $('b-msg').textContent = 'فایل معتبر نیست.'; }
    };
    r.readAsText(f);
  });
  $('b-clear').addEventListener('click', function () {
    if (!window.confirm('همه‌ی داده‌های این مرورگر پاک شود؟')) { return; }
    state = { products: [], entries: [] }; save(); renderAll();
  });

  function renderAll() { renderStats(); renderProducts(); renderProductFilter(); renderEntries(); }
  renderAll();
}());
