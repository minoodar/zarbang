'use strict';
// Zarbang account entry: registration, login, forgot-password and the verification-pending step.
// Security posture mirrors /login/login.js: a CSRF token is fetched then echoed in X-CSRF-Token, every state
// change is POST with credentials:"same-origin", the session lives only in its HttpOnly cookie (never
// localStorage), and no message is ever rendered with innerHTML. Server error text is intentionally not echoed;
// the UI shows a Persian message chosen from the status so a localized surface never leaks internal wording.
(function () {
  var csrfToken = '';
  var pending = false;
  var rememberedEmail = '';
  var $ = function (id) { return document.getElementById(id); };

  var VIEWS = {
    login: { title: 'ورود به حساب کاربری', intro: 'با رایانامه و گذرواژهٔ خود وارد شوید.', form: 'login-view', tabs: true, current: 'login' },
    register: { title: 'ساخت حساب کاربری', intro: 'برای شروع، رایانامه و گذرواژهٔ تازهٔ خود را وارد کنید.', form: 'register-view', tabs: true, current: 'register' },
    forgot: { title: 'بازیابی گذرواژه', intro: 'نشانی رایانامهٔ حساب خود را وارد کنید.', form: 'forgot-view', tabs: false },
    pending: { title: 'رایانامهٔ خود را تأیید کنید', intro: 'پیوند تأیید برای شما ارسال شد.', form: 'pending-view', tabs: false }
  };
  var MESSAGES = {
    400: 'اطلاعات وارد شده معتبر نیست. لطفاً دوباره تلاش کنید.',
    401: 'رایانامه یا گذرواژه درست نیست.',
    403: 'اعتبار درخواست تأیید نشد. صفحه را تازه‌سازی کنید و دوباره تلاش کنید.',
    404: 'سرویس حساب کاربری در دسترس نیست.',
    409: 'این درخواست انجام نشد. لطفاً دوباره تلاش کنید.',
    415: 'قالب درخواست پشتیبانی نمی‌شود.',
    429: 'تلاش‌ها بیش از حد مجاز شده است. کمی بعد دوباره امتحان کنید.',
    default: 'درخواست انجام نشد. لطفاً دوباره تلاش کنید.'
  };

  function message(error) { return MESSAGES[error && error.status] || MESSAGES.default; }
  function showError(id, error) { var node = $(id); node.textContent = message(error); node.hidden = false; }
  function hideError(id) { var node = $(id); if (node) node.hidden = true; }
  // aria-invalid is the only field-level error signal, so the stylesheet never needs a class the JS invents and a
  // screen reader announces the exact field at fault instead of only the summary line.
  function markInvalid(id, invalid) {
    var node = $(id);
    if (!node) return;
    if (invalid) node.setAttribute('aria-invalid', 'true'); else node.removeAttribute('aria-invalid');
  }
  function clearInvalid(formId) {
    var form = $(formId);
    if (!form) return;
    var fields = form.querySelectorAll('input[aria-invalid]');
    for (var i = 0; i < fields.length; i += 1) fields[i].removeAttribute('aria-invalid');
  }
  function setBusy(formId, value) {
    var form = $(formId);
    if (!form) return;
    var fields = form.querySelectorAll('input, button');
    for (var i = 0; i < fields.length; i += 1) fields[i].disabled = value;
    var button = form.querySelector('button[type="submit"]');
    if (button) { if (value) button.setAttribute('aria-busy', 'true'); else button.removeAttribute('aria-busy'); }
  }
  function isEmail(value) { return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(value || '')); }

  function csrf() {
    return fetch('/api/customer/csrf', { method: 'GET', credentials: 'same-origin' }).then(function (response) {
      if (!response.ok) { var e = new Error('csrf'); e.status = response.status; throw e; }
      return response.json();
    }).then(function (data) { csrfToken = data.csrfToken; });
  }

  function post(path, body) {
    return fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify(body)
    }).then(function (response) {
      if (!response.ok) {
        return response.json().catch(function () { return {}; }).then(function () {
          var e = new Error('request'); e.status = response.status; throw e;
        });
      }
      return response.json();
    });
  }

  function submit(path, body, formId, errorId, done) {
    if (pending) return;
    hideError(errorId);
    pending = true;
    setBusy(formId, true);
    csrf().then(function () { return post(path, body); }).then(done).catch(function (error) {
      showError(errorId, error);
    }).then(function () { pending = false; setBusy(formId, false); });
  }

  function showView(name) {
    var view = VIEWS[name] || VIEWS.login;
    for (var key in VIEWS) { if (VIEWS.hasOwnProperty(key)) $(VIEWS[key].form).hidden = key !== name; }
    $('auth-title').textContent = view.title;
    $('auth-intro').textContent = view.intro;
    var tabs = $('auth-tabs');
    tabs.hidden = !view.tabs;
    $('tab-login').setAttribute('aria-current', view.current === 'login' ? 'page' : 'false');
    $('tab-register').setAttribute('aria-current', view.current === 'register' ? 'page' : 'false');
    $('nav-signin').setAttribute('aria-current', view.current === 'login' ? 'page' : 'false');
    $('nav-register').setAttribute('aria-current', view.current === 'register' ? 'page' : 'false');
    if (name === 'pending' && rememberedEmail) $('resend-email').value = rememberedEmail;
    var form = $(view.form);
    var first = form.querySelector('input');
    if (first && name !== 'pending') first.focus();
  }

  function route() {
    var last = (window.location.pathname.split('/').pop() || '').toLowerCase();
    if (last === 'register') return 'register';
    if (last === 'forgot') return 'forgot';
    if (last === 'pending') return 'pending';
    return 'login';
  }

  $('login-view').addEventListener('submit', function (event) {
    event.preventDefault();
    clearInvalid('login-view');
    var email = $('login-email').value.trim();
    var password = $('login-password').value;
    markInvalid('login-email', !isEmail(email));
    markInvalid('login-password', !password);
    if (!isEmail(email) || !password) { showError('login-error', { status: 400 }); return; }
    submit('/api/customer/login', { email: email, password: password }, 'login-view', 'login-error', function () {
      window.location.replace('/account/dashboard');
    });
  });

  $('register-view').addEventListener('submit', function (event) {
    event.preventDefault();
    clearInvalid('register-view');
    var email = $('register-email').value.trim();
    var displayName = $('register-display-name').value.trim();
    var password = $('register-password').value;
    var confirm = $('register-confirm').value;
    var terms = $('register-terms');
    markInvalid('register-email', !isEmail(email));
    if (!isEmail(email)) { showError('register-error', { status: 400 }); return; }
    // Counted in code points, not UTF-16 units, so an emoji handle the server would accept is never rejected here.
    if (Array.from(displayName).length > 50) {
      markInvalid('register-display-name', true);
      var tooLong = $('register-error');
      tooLong.textContent = 'نام نمایشی باید دست‌بیش ۵۰ نویسه باشد.';
      tooLong.hidden = false;
      return;
    }
    if (password.length < 14 || password.length > 128) {
      markInvalid('register-password', true);
      var node = $('register-error');
      node.textContent = 'گذرواژه باید دست‌کم ۱۴ و دست‌بیش ۱۲۸ نویسه باشد.';
      node.hidden = false;
      return;
    }
    if (password !== confirm) {
      hideError('register-error');
      markInvalid('register-confirm', true);
      var mismatch = $('register-error');
      mismatch.textContent = 'دو گذرواژه یکسان نیستند.';
      mismatch.hidden = false;
      return;
    }
    // Consent is collected but never assumed: an unchecked box is stopped here and cannot be sent as accepted.
    if (!terms.checked) {
      hideError('register-error');
      markInvalid('register-terms', true);
      var missing = $('register-error');
      missing.textContent = 'برای ساخت حساب باید قوانین و شرایط زربانگ را بپذیرید.';
      missing.hidden = false;
      return;
    }
    submit('/api/customer/register', {
      email: email, password: password, displayName: displayName, termsAccepted: true
    }, 'register-view', 'register-error', function () {
      rememberedEmail = email;
      $('register-password').value = '';
      $('register-confirm').value = '';
      showView('pending');
      window.history.replaceState(null, '', '/account/pending');
    });
  });

  $('resend-form').addEventListener('submit', function (event) {
    event.preventDefault();
    clearInvalid('resend-form');
    var email = $('resend-email').value.trim();
    markInvalid('resend-email', !isEmail(email));
    if (!isEmail(email)) { showError('resend-error', { status: 400 }); return; }
    submit('/api/customer/verify-email/request', { email: email }, 'resend-form', 'resend-error', function () {
      rememberedEmail = email;
      hideError('resend-error');
      var notice = $('auth-notice');
      notice.textContent = 'درخواست ثبت شد. اگر این نشانی منتظر تأیید باشد، پیام تازه‌ای ارسال می‌شود و پیام قبلی بازنشسته می‌گردد.';
      notice.hidden = false;
    });
  });

  $('forgot-view').addEventListener('submit', function (event) {
    event.preventDefault();
    clearInvalid('forgot-view');
    var email = $('forgot-email').value.trim();
    markInvalid('forgot-email', !isEmail(email));
    if (!isEmail(email)) { showError('forgot-error', { status: 400 }); return; }
    submit('/api/customer/password/forgot', { email: email }, 'forgot-view', 'forgot-error', function () {
      $('forgot-error').hidden = true;
      $('forgot-done').hidden = false;
    });
  });

  function start() {
    showView(route());
    // A signed-in visitor never needs the entry screen. /me is a plain GET, so this probe cannot change state;
    // a 401 (no session) or 404 (surface disabled) simply leaves the form in place.
    fetch('/api/customer/me', { method: 'GET', credentials: 'same-origin' }).then(function (response) {
      if (response.ok) return response.json();
      return null;
    }).then(function (data) {
      if (data && data.authenticated) window.location.replace('/account/dashboard');
    }).catch(function () { /* stay on the form */ });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
}());
