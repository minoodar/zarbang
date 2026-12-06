'use strict';
(function () {
  var csrfToken = '';
  var $ = function (id) { return document.getElementById(id); };
  function showError(id, message) { var node = $(id); node.textContent = message; node.hidden = false; }
  function hideError(id) { $(id).hidden = true; }
  function request(path, body) {
    return fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken }, body: JSON.stringify(body) })
      .then(function (response) { return response.json().then(function (data) { if (!response.ok) throw new Error(data.error || 'درخواست انجام نشد.'); return data; }); });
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
    if (!$('login-form').reportValidity()) return;
    request('/api/auth/login', { password: $('login-password').value }).then(function () {
      $('login-form').hidden = true; $('totp-form').hidden = false; $('login-code').focus();
    }).catch(function (error) { showError('login-error', error.message); });
  });
  $('totp-form').addEventListener('submit', function (event) {
    event.preventDefault(); hideError('totp-error');
    var recoveryCode = $('login-recovery').value.trim();
    var code = $('login-code').value.trim();
    if (!recoveryCode && !/^\d{6}$/.test(code)) { showError('totp-error', 'کد شش‌رقمی را وارد کنید.'); return; }
    request('/api/auth/login/verify', recoveryCode ? { recoveryCode: recoveryCode } : { code: code }).then(function () { window.location.replace('/admin/'); }).catch(function (error) { showError('totp-error', error.message); });
  });
  $('get-totp').addEventListener('click', function () {
    hideError('setup-error');
    if (!$('setup-token').value.trim()) { showError('setup-error', 'توکن راه‌اندازی را وارد کنید.'); $('setup-token').focus(); return; }
    request('/api/auth/setup/totp', { setupToken: $('setup-token').value.trim() }).then(function (data) {
      $('totp-secret').textContent = data.secret; $('totp-setup').hidden = false; $('setup-code').focus();
    }).catch(function (error) { showError('setup-error', error.message); });
  });
  $('setup-form').addEventListener('submit', function (event) {
    event.preventDefault(); hideError('setup-error');
    if (!$('setup-form').reportValidity()) return;
    if ($('setup-password').value !== $('setup-password-confirm').value) { showError('setup-error', 'تکرار گذرواژه یکسان نیست.'); return; }
    if ($('totp-setup').hidden) { showError('setup-error', 'ابتدا کلید TOTP را دریافت و ثبت کنید.'); return; }
    request('/api/auth/setup', { setupToken: $('setup-token').value.trim(), password: $('setup-password').value, totpSecret: $('totp-secret').textContent, totpCode: $('setup-code').value }).then(function (data) {
      var list = $('setup-recovery-codes'); list.textContent = '';
      data.recoveryCodes.forEach(function (code) { var item = document.createElement('li'); item.textContent = code; list.appendChild(item); });
      $('setup-form').hidden = true; $('recovery-view').hidden = false;
    }).catch(function (error) { showError('setup-error', error.message); });
  });
  csrf().then(loadStatus).catch(function () { showError('login-error', 'ارتباط با سرویس ورود برقرار نشد.'); });
}());
