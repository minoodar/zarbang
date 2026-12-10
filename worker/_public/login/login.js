'use strict';
(function () {
  var csrfToken = '';
  var loginPending = false;
  var verifyPending = false;
  var setupTokenPending = false;
  var setupPending = false;
  var $ = function (id) { return document.getElementById(id); };
  function showError(id, message) { var node = $(id); node.textContent = message; node.hidden = false; }
  function hideError(id) { $(id).hidden = true; }
  function setBusy(form, busy) {
    if (!form) return;
    var button = form.querySelector('button[type="submit"]');
    if (button) { button.disabled = busy; if (busy) button.setAttribute('aria-busy', 'true'); else button.removeAttribute('aria-busy'); }
  }
  function request(path, body) {
    return csrf().then(function () {
      return fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken }, body: JSON.stringify(body) })
        .then(function (response) { return response.json().then(function (data) { if (!response.ok) throw new Error(data.error || 'درخواست انجام نشد.'); return data; }); });
    });
  }
  function csrf() { return fetch('/api/auth/csrf', { credentials: 'same-origin' }).then(function (response) { return response.json(); }).then(function (data) { csrfToken = data.csrfToken; }); }
  function loadStatus() {
    return fetch('/api/auth/status', { credentials: 'same-origin' }).then(function (response) { return response.json(); }).then(function (status) {
      if (status.hasAdmin) { $('setup-view').hidden = true; return; }
      if (status.setupOpen) { $('setup-view').hidden = false; $('login-view').hidden = true; $('auth-title').textContent = 'راه‌اندازی مدیر'; }
      else { $('setup-view').hidden = true; $('login-view').hidden = true; $('auth-title').textContent = 'راه‌اندازی در دسترس نیست'; $('auth-intro').textContent = 'توکن نخستین راه‌اندازی وجود ندارد یا منقضی شده است. مالک باید فرایند راه‌اندازی را دوباره آغاز کند.'; }
    });
  }
  $('login-form').addEventListener('submit', function (event) {
    event.preventDefault(); hideError('login-error');
    if (loginPending) return;
    if (!$('login-form').reportValidity()) return;
    loginPending = true; setBusy($('login-form'), true);
    request('/api/auth/login', { password: $('login-password').value }).then(function () {
      $('login-form').hidden = true; $('totp-form').hidden = false; $('login-code').focus();
    }).catch(function (error) { showError('login-error', error.message); }).then(function () {
      loginPending = false; setBusy($('login-form'), false);
    });
  });
  $('totp-form').addEventListener('submit', function (event) {
    event.preventDefault(); hideError('totp-error');
    if (verifyPending) return;
    var recoveryCode = $('login-recovery').value.trim();
    var code = $('login-code').value.trim();
    if (!recoveryCode && !/^\d{6}$/.test(code)) { showError('totp-error', 'کد شش‌رقمی را وارد کنید.'); return; }
    verifyPending = true; setBusy($('totp-form'), true);
    request('/api/auth/login/verify', recoveryCode ? { recoveryCode: recoveryCode } : { code: code }).then(function () { window.location.replace('/admin/'); }).catch(function (error) { showError('totp-error', error.message); verifyPending = false; setBusy($('totp-form'), false); });
  });
  $('get-totp').addEventListener('click', function () {
    hideError('setup-error');
    if (setupTokenPending) return;
    if (!$('setup-token').value.trim()) { showError('setup-error', 'توکن راه‌اندازی را وارد کنید.'); $('setup-token').focus(); return; }
    setupTokenPending = true; $('get-totp').disabled = true;
    request('/api/auth/setup/totp', { setupToken: $('setup-token').value.trim() }).then(function (data) {
      $('totp-secret').textContent = data.secret; $('totp-setup').hidden = false; $('setup-code').focus();
    }).catch(function (error) { showError('setup-error', error.message); }).then(function () { setupTokenPending = false; $('get-totp').disabled = false; });
  });
  $('setup-form').addEventListener('submit', function (event) {
    event.preventDefault(); hideError('setup-error');
    if (setupPending) return;
    if (!$('setup-form').reportValidity()) return;
    if ($('setup-password').value !== $('setup-password-confirm').value) { showError('setup-error', 'تکرار گذرواژه یکسان نیست.'); return; }
    if ($('totp-setup').hidden) { showError('setup-error', 'ابتدا کلید TOTP را دریافت و ثبت کنید.'); return; }
    setupPending = true; setBusy($('setup-form'), true); $('get-totp').disabled = true;
    request('/api/auth/setup', { setupToken: $('setup-token').value.trim(), password: $('setup-password').value, totpSecret: $('totp-secret').textContent, totpCode: $('setup-code').value }).then(function (data) {
      var list = $('setup-recovery-codes'); list.textContent = '';
      data.recoveryCodes.forEach(function (code) { var item = document.createElement('li'); item.textContent = code; list.appendChild(item); });
      $('setup-form').hidden = true; $('recovery-view').hidden = false;
    }).catch(function (error) { showError('setup-error', error.message); setupPending = false; setBusy($('setup-form'), false); $('get-totp').disabled = false; });
  });
  csrf().then(loadStatus).catch(function () { showError('login-error', 'ارتباط با سرویس ورود برقرار نشد.'); });
}());
