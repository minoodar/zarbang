'use strict';
// Zarbang account entry: registration, login, forgot-password and the verification-pending step.
// Security posture mirrors /login/login.js: a CSRF token is fetched then echoed in X-CSRF-Token, every state
// change is POST with credentials:"same-origin", the session lives only in its HttpOnly cookie (never
// localStorage), and no message is ever rendered with innerHTML. Server error text is intentionally not echoed;
// the UI shows a message chosen from the status and the selected language, so a localized surface never leaks
// internal wording.
(function () {
  var I18n = window.ZarbangAccountI18n;
  var csrfToken = '';
  var pending = false;
  var rememberedEmail = '';
  var currentView = 'login';
  var registrationOpen = true;
  // The Terms version the server is currently asking customers to accept, read from /api/customer/config. Empty
  // until that route answers, which keeps the form usable against an older Worker that has no capability route.
  var configTermsVersion = '';
  var noticeKey = '';
  var $ = function (id) { return document.getElementById(id); };

  var VIEWS = {
    login: { titleKey: 'auth.login.title', introKey: 'auth.login.intro', form: 'login-view', tabs: true, current: 'login' },
    register: { titleKey: 'auth.register.title', introKey: 'auth.register.intro', form: 'register-view', tabs: true, current: 'register' },
    forgot: { titleKey: 'auth.forgot.title', introKey: 'auth.forgot.intro', form: 'forgot-view', tabs: false },
    pending: { titleKey: 'auth.pending.title', introKey: 'auth.pending.intro', form: 'pending-view', tabs: false }
  };
  var MESSAGES = {
    400: 'auth.error.400',
    401: 'auth.error.401',
    403: 'auth.error.403',
    404: 'auth.error.404',
    409: 'auth.error.409',
    415: 'auth.error.415',
    429: 'auth.error.429',
    default: 'auth.error.default'
  };
  var ERROR_IDS = ['login-error', 'register-error', 'resend-error', 'forgot-error'];
  var errors = {};

  function errorKey(error) {
    var key = MESSAGES[error && error.status];
    return key || MESSAGES.default;
  }
  function renderError(id) {
    var node = $(id);
    if (!node) return;
    var state = errors[id];
    if (!state) { node.hidden = true; return; }
    node.textContent = I18n.t(state.key || errorKey(state.error));
    node.hidden = false;
  }
  function showErrorByKey(id, key) {
    errors[id] = { key: key };
    renderError(id);
  }
  function showError(id, error) {
    errors[id] = { error: error };
    renderError(id);
  }
  function hideError(id) {
    delete errors[id];
    var node = $(id);
    if (node) node.hidden = true;
  }
  function renderNotice() {
    var node = $('auth-notice');
    if (!node) return;
    if (!noticeKey) { node.hidden = true; return; }
    node.textContent = I18n.t(noticeKey);
    node.hidden = false;
  }
  function setNotice(key) {
    noticeKey = key;
    renderNotice();
  }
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
  function eachNode(selector, visit) {
    if (typeof document.querySelectorAll !== 'function') return;
    var nodes = document.querySelectorAll(selector);
    for (var i = 0; i < nodes.length; i += 1) visit(nodes[i]);
  }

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

  function submit(path, body, formId, errorId, done, fail) {
    if (pending) return;
    hideError(errorId);
    pending = true;
    setBusy(formId, true);
    csrf().then(function () { return post(path, body); }).then(done).catch(function (error) {
      showError(errorId, error);
      if (fail) fail(error);
    }).then(function () { pending = false; setBusy(formId, false); });
  }

  function applyViewText() {
    var view = VIEWS[currentView] || VIEWS.login;
    $('auth-title').textContent = I18n.t(view.titleKey);
    $('auth-intro').textContent = I18n.t(view.introKey);
    var tabs = $('auth-tabs');
    tabs.hidden = !view.tabs;
    $('tab-login').setAttribute('aria-current', view.current === 'login' ? 'page' : 'false');
    $('tab-register').setAttribute('aria-current', view.current === 'register' ? 'page' : 'false');
    $('nav-signin').setAttribute('aria-current', view.current === 'login' ? 'page' : 'false');
    $('nav-register').setAttribute('aria-current', view.current === 'register' ? 'page' : 'false');
  }

  function showView(name) {
    var view = VIEWS[name] || VIEWS.login;
    var selected = VIEWS[name] ? name : 'login';
    currentView = selected;
    view = VIEWS[selected];
    for (var key in VIEWS) { if (VIEWS.hasOwnProperty(key)) $(VIEWS[key].form).hidden = key !== selected; }
    applyViewText();
    if (selected === 'pending' && rememberedEmail) $('resend-email').value = rememberedEmail;
    var form = $(view.form);
    var first = form.querySelector('input');
    if (first && selected !== 'pending') first.focus();
  }

  function route() {
    var last = (window.location.pathname.split('/').pop() || '').toLowerCase();
    if (last === 'register') return 'register';
    if (last === 'forgot') return 'forgot';
    if (last === 'pending') return 'pending';
    return 'login';
  }

  function applyRegistrationState() {
    if (registrationOpen) return;
    eachNode('[data-registration-link]', function (node) { node.hidden = true; });
    if (route() === 'register') {
      showView('login');
      setNotice('auth.notice.registrationDisabled');
      if (window.history && typeof window.history.replaceState === 'function') {
        try { window.history.replaceState(null, '', I18n.withLanguage('/account/login')); } catch (error) { /* history may be locked */ }
      }
    }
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
      window.location.replace(I18n.withLanguage('/account/dashboard'));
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
      showErrorByKey('register-error', 'auth.error.displayName');
      return;
    }
    if (password.length < 14 || password.length > 128) {
      markInvalid('register-password', true);
      showErrorByKey('register-error', 'auth.error.passwordLength');
      return;
    }
    if (password !== confirm) {
      markInvalid('register-confirm', true);
      showErrorByKey('register-error', 'auth.error.passwordMismatch');
      return;
    }
    // Consent is collected but never assumed: an unchecked box is stopped here and cannot be sent as accepted.
    if (!terms.checked) {
      markInvalid('register-terms', true);
      showErrorByKey('register-error', 'auth.error.terms');
      return;
    }
    // The form reports what it displayed: the version it read from /api/customer/config and the language currently
    // shown. Neither is trusted as the record — the server resolves the current version itself and rejects a stale
    // claim with 409 — they only let it detect that the owner published between page load and submission.
    var payload = {
      email: email, password: password, displayName: displayName, termsAccepted: true,
      language: I18n.getLanguage()
    };
    if (configTermsVersion) payload.termsVersion = configTermsVersion;
    var attemptedVersion = configTermsVersion;
    submit('/api/customer/register', payload, 'register-view', 'register-error', function () {
      rememberedEmail = email;
      $('register-password').value = '';
      $('register-confirm').value = '';
      showView('pending');
      window.history.replaceState(null, '', I18n.withLanguage('/account/pending'));
    }, function (error) {
      if (!error || error.status !== 409) return;
      // A conflict may be an unrelated clash, so the specific message only appears once the capability route
      // confirms the published version actually moved while this form was open.
      loadCapabilities().then(function () {
        if (configTermsVersion !== attemptedVersion) showErrorByKey('register-error', 'auth.error.termsUpdated');
      });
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
      setNotice('auth.notice.resend');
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

  function rerender() {
    applyRegistrationState();
    applyViewText();
    for (var i = 0; i < ERROR_IDS.length; i += 1) renderError(ERROR_IDS[i]);
    renderNotice();
  }

  function loadCapabilities() {
    return fetch('/api/customer/config', { method: 'GET', credentials: 'same-origin' }).then(function (response) {
      if (!response.ok) return null;
      return response.json().catch(function () { return null; });
    }).then(function (data) {
      if (data && typeof data.termsVersion === 'string') configTermsVersion = data.termsVersion;
      // An older Worker has no capability route, so only an explicit false closes registration in the UI.
      if (data && data.registrationEnabled === false) {
        registrationOpen = false;
        applyRegistrationState();
      }
    }).catch(function () { /* keep the form usable; the API still enforces the gate */ });
  }

  function start() {
    showView(route());
    I18n.onChange(rerender);
    loadCapabilities();
    // A signed-in visitor never needs the entry screen. /me is a plain GET, so this probe cannot change state;
    // a 401 (no session) or 404 (surface disabled) simply leaves the form in place.
    fetch('/api/customer/me', { method: 'GET', credentials: 'same-origin' }).then(function (response) {
      if (response.ok) return response.json();
      return null;
    }).then(function (data) {
      if (data && data.authenticated) window.location.replace(I18n.withLanguage('/account/dashboard'));
    }).catch(function () { /* stay on the form */ });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
}());
