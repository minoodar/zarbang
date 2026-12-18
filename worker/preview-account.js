'use strict';
// Display-only customer account preview. This script renders the existing account documents with fixed fictional
// fixtures and disables every action. It makes no network request, reads no URL token, writes no storage and never
// registers an account, sends mail, opens a session or contacts a customer or payment endpoint.
(function () {
  var COPY = {
    fa: {
      banner: 'پیش‌نمایش فقط‌خواندنی — این صفحه یک نمایش است. هیچ حسابی ساخته نمی‌شود، رایانامه‌ای ارسال نمی‌شود، نشستی ایجاد نمی‌شود و هیچ درخواستی به سرویس حساب یا پرداخت فرستاده نمی‌شود.',
      auth: {
        login: ['ورود به حساب کاربری', 'با رایانامه و گذرواژهٔ خود وارد شوید.'],
        register: ['ساخت حساب کاربری', 'برای شروع، رایانامه و گذرواژهٔ تازهٔ خود را وارد کنید.'],
        forgot: ['بازیابی گذرواژه', 'نشانی رایانامهٔ حساب خود را وارد کنید.'],
        pending: ['رایانامهٔ خود را تأیید کنید', 'پیوند تأیید برای شما ارسال شد.']
      },
      verify: ['تأیید حساب کاربری', 'با پیوند امنی که در رایانامه خود دریافت کرده‌اید ادامه دهید. این صفحه پیش از زدن دکمهٔ زیر، هیچ بخشی از پیوند را به کارگاه نمی‌فرستد.'],
      reset: ['ساخت گذرواژهٔ تازه برای زربانگ', 'گذرواژهٔ تازهٔ خود را انتخاب کنید. این پیوند یک‌بارمصرف است و پس از ذخیره، باید دوباره وارد شوید.'],
      email: 'preview@example.invalid',
      displayName: 'حساب نمونه',
      status: 'فعال و تأییدشده',
      terms: 'پذیرش‌شده (نمونه)',
      stamp: '۱۴۰۵/۰۱/۰۱ — ۱۲:۰۰',
      sessionCurrent: 'این دستگاه (نمونه)',
      sessionOther: 'نشست دیگر (نمونه)',
      sessionDetail: 'ساخته‌شده: ۱۴۰۵/۰۱/۰۱ · آخرین فعالیت: ۱۴۰۵/۰۱/۰۱ · انقضا: ۱۴۰۵/۰۱/۰۲',
      currentChip: 'نشست جاری',
      revoke: 'خروج'
    },
    en: {
      banner: 'Read-only preview — this screen is a demonstration. No account is created, no email is sent, no session is opened, and no request is made to any customer or payment service.',
      auth: {
        login: ['Sign in to your account', 'Enter your email and password.'],
        register: ['Create an account', 'Enter a new email and password to get started.'],
        forgot: ['Recover your password', 'Enter the email address of your account.'],
        pending: ['Verify your email', 'A verification link has been sent to you.']
      },
      verify: ['Verify your account', 'Continue with the secure link you received by email. This page sends no part of the link before you press the button below.'],
      reset: ['Create a new password for Zarbang', 'Choose a new password. This link is single-use and you will need to sign in again after saving.'],
      email: 'preview@example.invalid',
      displayName: 'Preview account',
      status: 'Active and verified',
      terms: 'Accepted (sample)',
      stamp: '2026/01/01 — 12:00',
      sessionCurrent: 'This device (sample)',
      sessionOther: 'Other session (sample)',
      sessionDetail: 'Created: 2026/01/01 · Last seen: 2026/01/01 · Expires: 2026/01/02',
      currentChip: 'Current session',
      revoke: 'Sign out'
    }
  };

  function language() {
    var i18n = window.ZarbangAccountI18n;
    if (i18n && typeof i18n.getLanguage === 'function') {
      return i18n.getLanguage() === 'en' ? 'en' : 'fa';
    }
    return document.documentElement && document.documentElement.lang === 'en' ? 'en' : 'fa';
  }

  function copy() { return COPY[language()]; }
  function byId(id) { return document.getElementById(id); }
  function show(el, visible) { if (el) el.hidden = !visible; }
  function text(el, value) { if (el) el.textContent = value; }

  function addBanner() {
    var main = byId('acct-main') || document.querySelector('main');
    if (!main) return;
    var banner = document.createElement('p');
    banner.className = 'notice-info';
    banner.setAttribute('role', 'status');
    banner.setAttribute('data-preview-banner', '');
    main.insertBefore(banner, main.firstChild);
    function paint() { text(banner, copy().banner); }
    paint();
    var i18n = window.ZarbangAccountI18n;
    if (i18n && typeof i18n.onChange === 'function') i18n.onChange(paint);
  }

  function disableForm(form) {
    if (!form) return;
    // Re-rendering on a language switch must not stack submit guards on the same form.
    if (form.getAttribute && form.getAttribute('data-preview-disabled') !== null) return;
    if (form.setAttribute) form.setAttribute('data-preview-disabled', '');
    form.addEventListener('submit', function (event) {
      if (event && event.preventDefault) event.preventDefault();
    });
    // Fields are disabled too, not only the buttons: a preview must never collect a real address or password, and a
    // disabled control cannot be typed into, focused or submitted by any later script.
    var controls = form.querySelectorAll('button, input, select, textarea');
    for (var index = 0; index < controls.length; index += 1) controls[index].disabled = true;
  }

  function disableAllForms() {
    var forms = document.querySelectorAll('form');
    for (var index = 0; index < forms.length; index += 1) disableForm(forms[index]);
  }

  function ariaCurrent(el, current) {
    if (!el) return;
    if (current) el.setAttribute('aria-current', 'page');
    else el.removeAttribute('aria-current');
  }

  function routeName() {
    var path = (window.location && window.location.pathname) || '/account/';
    path = path.replace(/\/+$/, '') || '/account';
    if (path === '/account/register') return 'register';
    if (path === '/account/forgot') return 'forgot';
    if (path === '/account/pending') return 'pending';
    if (path === '/account/reset') return 'reset';
    if (path === '/account/verify') return 'verify';
    if (path === '/account/dashboard' || path === '/account/dashboard.html') return 'dashboard';
    if (path === '/account/index.html') return 'verify';
    return 'login';
  }

  function setupAuth(route) {
    var views = {
      login: byId('login-view'),
      register: byId('register-view'),
      pending: byId('pending-view'),
      forgot: byId('forgot-view')
    };
    var selected = route === 'register' || route === 'forgot' || route === 'pending' ? route : 'login';
    show(views.login, selected === 'login');
    show(views.register, selected === 'register');
    show(views.pending, selected === 'pending');
    show(views.forgot, selected === 'forgot');
    var tabs = byId('auth-tabs');
    show(tabs, selected === 'login' || selected === 'register');
    ariaCurrent(byId('tab-login'), selected === 'login');
    ariaCurrent(byId('tab-register'), selected === 'register');
    ariaCurrent(byId('nav-register'), selected === 'register');
    ariaCurrent(byId('nav-signin'), selected !== 'register');
    var pair = copy().auth[selected];
    text(byId('auth-title'), pair[0]);
    text(byId('auth-intro'), pair[1]);
    show(byId('forgot-done'), false);
    disableAllForms();
  }

  function setupVerifyReset(route) {
    var reset = route === 'reset';
    show(byId('verify-form'), !reset);
    show(byId('reset-form'), reset);
    show(byId('result'), false);
    show(byId('form-error'), false);
    var pair = reset ? copy().reset : copy().verify;
    text(byId('acct-title'), pair[0]);
    text(byId('acct-intro'), pair[1]);
    disableAllForms();
  }

  function sessionItem(current, title, copyValue) {
    var item = document.createElement('li');
    item.className = 'session' + (current ? ' is-current' : '');
    var meta = document.createElement('div');
    meta.className = 'session-meta';
    var heading = document.createElement('span');
    heading.className = 'session-title';
    heading.textContent = title;
    var detail = document.createElement('span');
    detail.className = 'session-sub';
    detail.textContent = copyValue.sessionDetail;
    meta.appendChild(heading);
    meta.appendChild(detail);
    var actions = document.createElement('div');
    actions.className = 'session-actions';
    if (current) {
      var chip = document.createElement('span');
      chip.className = 'chip ok';
      chip.textContent = copyValue.currentChip;
      actions.appendChild(chip);
    } else {
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'button narrow';
      button.disabled = true;
      button.textContent = copyValue.revoke;
      actions.appendChild(button);
    }
    item.appendChild(meta);
    item.appendChild(actions);
    return item;
  }

  function setupDashboard() {
    show(byId('gate-view'), false);
    var dashboard = byId('dash-view');
    show(dashboard, true);
    var data = copy();
    text(byId('fact-email'), data.email);
    text(byId('fact-display-name'), data.displayName);
    var status = byId('fact-status');
    if (status) {
      status.textContent = '';
      var chip = document.createElement('span');
      chip.className = 'chip ok';
      chip.textContent = data.status;
      status.appendChild(chip);
    }
    text(byId('fact-terms'), data.terms);
    text(byId('fact-created'), data.stamp);
    text(byId('fact-last-login'), data.stamp);
    text(byId('fact-expires'), data.stamp);
    var list = byId('sessions-list');
    if (list) {
      list.textContent = '';
      list.appendChild(sessionItem(true, data.sessionCurrent, data));
      list.appendChild(sessionItem(false, data.sessionOther, data));
    }
    show(byId('sessions-empty'), false);
    show(byId('confirm-all'), false);
    show(byId('confirm-actions'), false);
    var controls = ['logout-current', 'logout-all', 'confirm-yes', 'confirm-no'];
    for (var index = 0; index < controls.length; index += 1) {
      var control = byId(controls[index]);
      if (control) control.disabled = true;
    }
    disableAllForms();
  }

  function render() {
    var route = routeName();
    if (route === 'dashboard') setupDashboard();
    else if (route === 'verify' || route === 'reset') setupVerifyReset(route);
    else setupAuth(route);
  }

  function boot() {
    addBanner();
    render();
    // The account i18n layer repaints its own dictionary but knows nothing about these fixtures, so the preview copy is
    // repainted from the same language change. Without this the banner and the headings keep the boot language.
    var i18n = window.ZarbangAccountI18n;
    if (i18n && typeof i18n.onChange === 'function') i18n.onChange(render);
  }

  if (document.readyState === 'complete') boot();
  else document.addEventListener('DOMContentLoaded', boot);
}());
