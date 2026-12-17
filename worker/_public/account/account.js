'use strict';
// Zarbang token landing page: email verification and password reset. The one-time token is read from the URL
// fragment only (never a query string, so it cannot reach logs, Referers or the server on the initial GET), is
// dropped from the address bar immediately, and is submitted exclusively through POST + X-CSRF-Token. Server
// error bodies are deliberately not rendered; the text is chosen from the HTTP status and the selected language
// so an internal English message can never leak into the customer-facing surface.
(function () {
  var I18n = window.ZarbangAccountI18n;
  var token = '';
  var csrfToken = '';
  var mode = 'verify';
  var busy = false;
  var resultKey = '';
  var lastError = null;

  function $(id) { return document.getElementById(id); }

  var MESSAGES = {
    400: 'account.error.400',
    403: 'account.error.403',
    404: 'account.error.404',
    409: 'account.error.409',
    429: 'account.error.429',
    default: 'account.error.default'
  };

  function renderError() {
    var node = $('form-error');
    if (!node) return;
    if (!lastError) { node.hidden = true; return; }
    var key = lastError.key || MESSAGES[lastError.error && lastError.error.status] || MESSAGES.default;
    node.textContent = I18n.t(key);
    node.hidden = false;
  }
  function showErrorKey(key) { lastError = { key: key }; renderError(); }
  function showError(error) { lastError = { error: error }; renderError(); }
  function hideError() { lastError = null; var node = $('form-error'); if (node) node.hidden = true; }
  function renderResult() {
    if (!resultKey) return;
    var node = $('result-message');
    if (node) node.textContent = I18n.t(resultKey);
  }
  function markInvalid(id, invalid) {
    var node = $(id);
    if (!node) return;
    if (invalid) node.setAttribute('aria-invalid', 'true'); else node.removeAttribute('aria-invalid');
  }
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
      try { window.history.replaceState(null, '', I18n.withLanguage(window.location.pathname)); } catch (error) { /* history may be locked */ }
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

  function showResult(key) {
    resultKey = key;
    $('verify-form').hidden = true;
    $('reset-form').hidden = true;
    renderResult();
    $('result').hidden = false;
  }

  function fail(formId, buttonId) {
    return function (error) {
      showError(error);
      setBusy(formId, buttonId, false);
    };
  }

  // The result box hides the form, but the busy state still has to be released: a control left with aria-busy after a
  // finished request keeps announcing "working", and a stuck `busy` flag would block any later submission.
  function succeed(formId, buttonId, key) {
    showResult(key);
    setBusy(formId, buttonId, false);
  }

  function submitVerify(event) {
    event.preventDefault();
    hideError();
    if (busy) return;
    if (!token) { showErrorKey('account.error.noTokenVerify'); return; }
    setBusy('verify-form', 'verify-button', true);
    csrf().then(function () { return post('/api/customer/verify-email/confirm', { token: token }); })
      .then(function () { succeed('verify-form', 'verify-button', 'account.success.verify'); })
      .catch(fail('verify-form', 'verify-button'));
  }

  function submitReset(event) {
    event.preventDefault();
    hideError();
    if (busy) return;
    markInvalid('new-password', false);
    markInvalid('confirm-password', false);
    if (!token) { showErrorKey('account.error.noTokenReset'); return; }
    var password = $('new-password').value;
    var confirm = $('confirm-password').value;
    if (password.length < 14 || password.length > 128) { markInvalid('new-password', true); showErrorKey('account.error.passwordLength'); return; }
    if (password !== confirm) { markInvalid('confirm-password', true); showErrorKey('account.error.passwordMismatch'); return; }
    setBusy('reset-form', 'reset-button', true);
    csrf().then(function () { return post('/api/customer/password/reset', { token: token, password: password }); })
      .then(function () {
        succeed('reset-form', 'reset-button', 'account.success.reset');
        token = '';
      })
      .catch(fail('reset-form', 'reset-button'));
  }

  function applyModeText() {
    if (mode === 'reset') {
      document.title = I18n.t('doc.reset');
      $('acct-title').textContent = I18n.t('account.reset.title');
      $('acct-intro').textContent = I18n.t('account.reset.intro');
    } else {
      document.title = I18n.t('doc.verify');
      $('acct-title').textContent = I18n.t('account.verify.title');
      $('acct-intro').textContent = I18n.t('account.verify.intro');
    }
  }

  function init() {
    readTokenFromFragment();
    var last = (window.location.pathname.split('/').pop() || '').toLowerCase();
    mode = last === 'reset' ? 'reset' : 'verify';
    applyModeText();
    if (mode === 'reset') {
      $('reset-form').hidden = false;
      $('reset-form').addEventListener('submit', submitReset);
      if (token) $('new-password').focus();
    } else {
      $('verify-form').hidden = false;
      $('verify-form').addEventListener('submit', submitVerify);
    }
    if (!token) {
      showErrorKey(mode === 'reset' ? 'account.error.missingReset' : 'account.error.missingVerify');
      var button = $(mode === 'reset' ? 'reset-button' : 'verify-button');
      if (button) button.disabled = true;
    }
    I18n.onChange(function () {
      applyModeText();
      renderError();
      renderResult();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
}());
