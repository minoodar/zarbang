'use strict';
// Zarbang token landing page: email verification and password reset. The one-time token is read from the URL
// fragment only (never a query string, so it cannot reach logs, Referers or the server on the initial GET), is
// dropped from the address bar immediately, and is submitted exclusively through POST + X-CSRF-Token. Server
// error bodies are deliberately not rendered; the Persian text is chosen from the HTTP status so an internal
// English message can never leak into the customer-facing surface.
(function () {
  var token = '';
  var csrfToken = '';
  var mode = 'verify';
  var busy = false;

  function $(id) { return document.getElementById(id); }

  var MESSAGES = {
    400: 'این پیوند معتبر نیست. لطفاً تازه‌ترین پیام رایانامه خود را باز کنید.',
    403: 'اعتبار درخواست تأیید نشد. صفحه را تازه‌سازی کنید و دوباره تلاش کنید.',
    404: 'سرویس حساب کاربری در دسترس نیست.',
    409: 'این پیوند قبلاً استفاده شده است. لطفاً پیام تازه‌ای درخواست کنید.',
    429: 'تلاش‌ها بیش از حد مجاز شده است. کمی بعد دوباره امتحان کنید.',
    default: 'درخواست انجام نشد. لطفاً دوباره تلاش کنید.'
  };

  function showError(message) { var node = $('form-error'); node.textContent = message; node.hidden = false; }
  function hideError() { $('form-error').hidden = true; }
  function markInvalid(id, invalid) {
    var node = $(id);
    if (!node) return;
    if (invalid) node.setAttribute('aria-invalid', 'true'); else node.removeAttribute('aria-invalid');
  }
  function message(error) { return MESSAGES[error && error.status] || MESSAGES.default; }
  function setBusy(formId, buttonId, value) {
    busy = value;
    var button = $(buttonId);
    if (button) {
      button.disabled = value;
      if (value) button.setAttribute('aria-busy', 'true'); else button.removeAttribute('aria-busy');
    }
    var form = $(formId);
    if (form) {
      var inputs = form.querySelectorAll('input, button');
      for (var i = 0; i < inputs.length; i += 1) inputs[i].disabled = value;
    }
  }

  // The token lives only in the URL fragment, which is never sent to the server on the initial GET. We read it
  // locally, then immediately drop it from the address bar and history so it is not retained, reloaded or referred.
  function readTokenFromFragment() {
    var match = /(?:^|[#&])token=([A-Za-z0-9_-]{20,})/.exec(window.location.hash || '');
    token = match ? match[1] : '';
    if (window.location.hash && window.history && window.history.replaceState) {
      try { window.history.replaceState(null, '', window.location.pathname); } catch (error) { /* history may be locked */ }
    }
  }

  function csrf() {
    return fetch('/api/customer/csrf', { method: 'GET', credentials: 'same-origin' })
      .then(function (response) {
        if (!response.ok) { var e = new Error('csrf'); e.status = response.status; throw e; }
        return response.json();
      })
      .then(function (data) { csrfToken = data.csrfToken; });
  }

  function post(path, body) {
    return fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify(body)
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        if (!response.ok) { var e = new Error('request'); e.status = response.status; throw e; }
        return data;
      });
    });
  }

  function showResult(messageText) {
    $('verify-form').hidden = true;
    $('reset-form').hidden = true;
    $('result-message').textContent = messageText;
    $('result').hidden = false;
  }

  function fail(formId, buttonId) {
    return function (error) {
      showError(message(error));
      setBusy(formId, buttonId, false);
    };
  }

  // The result box hides the form, but the busy state still has to be released: a control left with aria-busy after a
  // finished request keeps announcing "working", and a stuck `busy` flag would block any later submission.
  function succeed(formId, buttonId, messageText) {
    showResult(messageText);
    setBusy(formId, buttonId, false);
  }

  function submitVerify(event) {
    event.preventDefault();
    hideError();
    if (busy) return;
    if (!token) { showError('این پیوند کد یک‌بارمصرف خود را ندارد. لطفاً تازه‌ترین پیام را باز کنید.'); return; }
    setBusy('verify-form', 'verify-button', true);
    csrf().then(function () { return post('/api/customer/verify-email/confirm', { token: token }); })
      .then(function () { succeed('verify-form', 'verify-button', 'حساب شما فعال شد. اکنون می‌توانید با رایانامه و گذرواژهٔ خود وارد شوید.'); })
      .catch(fail('verify-form', 'verify-button'));
  }

  function submitReset(event) {
    event.preventDefault();
    hideError();
    if (busy) return;
    markInvalid('new-password', false);
    markInvalid('confirm-password', false);
    if (!token) { showError('این پیوند کد یک‌بارمصرف خود را ندارد. لطفاً پیام تازه‌ای درخواست کنید.'); return; }
    var password = $('new-password').value;
    var confirm = $('confirm-password').value;
    if (password.length < 14 || password.length > 128) { markInvalid('new-password', true); showError('گذرواژهٔ تازه باید دست‌کم ۱۴ و دست‌بیش ۱۲۸ نویسه باشد.'); return; }
    if (password !== confirm) { markInvalid('confirm-password', true); showError('دو گذرواژه یکسان نیستند.'); return; }
    setBusy('reset-form', 'reset-button', true);
    csrf().then(function () { return post('/api/customer/password/reset', { token: token, password: password }); })
      .then(function () {
        succeed('reset-form', 'reset-button', 'گذرواژهٔ شما تغییر کرد و همهٔ نشست‌های پیشین بسته شدند. با گذرواژهٔ تازه وارد شوید.');
        token = '';
      })
      .catch(fail('reset-form', 'reset-button'));
  }

  function init() {
    readTokenFromFragment();
    var last = (window.location.pathname.split('/').pop() || '').toLowerCase();
    mode = last === 'reset' ? 'reset' : 'verify';
    if (mode === 'reset') {
      document.title = 'بازیابی گذرواژه · زربانگ';
      $('acct-title').textContent = 'ساخت گذرواژهٔ تازه برای زربانگ';
      $('acct-intro').textContent = 'گذرواژهٔ تازهٔ خود را انتخاب کنید. این پیوند یک‌بارمصرف است و پس از ذخیره، باید دوباره وارد شوید.';
      $('reset-form').hidden = false;
      $('reset-form').addEventListener('submit', submitReset);
      if (token) $('new-password').focus();
    } else {
      $('verify-form').hidden = false;
      $('verify-form').addEventListener('submit', submitVerify);
    }
    if (!token) {
      showError(mode === 'reset'
        ? 'کد بازیابی در این پیوند پیدا نشد. لطفاً پیوند را از رایانامهٔ خود باز کنید یا پیام تازه‌ای بگیرید.'
        : 'کد تأیید در این پیوند پیدا نشد. لطفاً پیوند را از رایانامهٔ خود باز کنید.');
      var button = $(mode === 'reset' ? 'reset-button' : 'verify-button');
      if (button) button.disabled = true;
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
}());
