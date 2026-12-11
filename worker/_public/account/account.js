'use strict';
(function () {
  var token = '';
  var csrfToken = '';
  var mode = 'verify';
  var busy = false;

  function $(id) { return document.getElementById(id); }
  function showError(message) { var node = $('form-error'); node.textContent = message; node.hidden = false; }
  function hideError() { $('form-error').hidden = true; }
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
        if (!response.ok) throw new Error('This account service is currently unavailable.');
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
      return response.json().then(function (data) {
        if (!response.ok) throw new Error(data && data.error ? data.error : 'The request could not be completed.');
        return data;
      });
    });
  }

  function showResult(message) {
    $('verify-form').hidden = true;
    $('reset-form').hidden = true;
    $('result-message').textContent = message;
    $('result').hidden = false;
  }

  function submitVerify(event) {
    event.preventDefault();
    hideError();
    if (busy) return;
    if (!token) { showError('This link is missing its one-time code. Please open the latest link from your email.'); return; }
    setBusy('verify-form', 'verify-button', true);
    csrf().then(function () { return post('/api/customer/verify-email/confirm', { token: token }); })
      .then(function () { showResult('Your account is now active. You can sign in with your email and password.'); })
      .catch(function (error) { showError(error.message); setBusy('verify-form', 'verify-button', false); });
  }

  function submitReset(event) {
    event.preventDefault();
    hideError();
    if (busy) return;
    if (!token) { showError('This recovery link is missing its one-time code. Please request a new one.'); return; }
    var password = $('new-password').value;
    var confirm = $('confirm-password').value;
    if (password.length < 14 || password.length > 128) { showError('The new password must be between 14 and 128 characters.'); return; }
    if (password !== confirm) { showError('The two passwords do not match.'); return; }
    setBusy('reset-form', 'reset-button', true);
    csrf().then(function () { return post('/api/customer/password/reset', { token: token, password: password }); })
      .then(function () { showResult('Your password was updated and every existing session was signed out. Please sign in with the new password.'); })
      .catch(function (error) { showError(error.message); setBusy('reset-form', 'reset-button', false); });
  }

  function init() {
    readTokenFromFragment();
    var last = (window.location.pathname.split('/').pop() || '').toLowerCase();
    mode = last === 'reset' ? 'reset' : 'verify';
    if (mode === 'reset') {
      $('acct-title').textContent = 'Reset your Zarbang password';
      $('reset-form').hidden = false;
      $('reset-form').addEventListener('submit', submitReset);
      if (token) $('new-password').focus();
    } else {
      $('verify-form').hidden = false;
      $('verify-form').addEventListener('submit', submitVerify);
    }
    if (!token) {
      showError(mode === 'reset'
        ? 'No recovery code was found in this link. Please open the link from your email, or request a new one.'
        : 'No verification code was found in this link. Please open the link from your email.');
      var button = $(mode === 'reset' ? 'reset-button' : 'verify-button');
      if (button) button.disabled = true;
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
}());
