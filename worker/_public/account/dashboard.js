'use strict';
// Zarbang account dashboard. Reads the profile and session list through the existing GET endpoints and mutates
// only through POST + X-CSRF-Token, so the Origin/CSRF guards stay the only path to a state change. The session
// cookie is HttpOnly and is never copied into script-visible storage, and every node is built with
// createElement/textContent so no server or user string is ever parsed as markup.
(function () {
  var I18n = window.ZarbangAccountI18n;
  var csrfToken = '';
  var busy = false;
  var currentMe = null;
  var currentSessions = null;
  var lastError = null;
  var busyButtons = [];
  var $ = function (id) { return document.getElementById(id); };
  var FA_DIGITS = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];

  function isFa() { return I18n.getLanguage() === 'fa'; }
  function toFa(value) { return String(value).replace(/[0-9]/g, function (d) { return FA_DIGITS[Number(d)]; }); }
  function localNumber(value) { return isFa() ? toFa(value) : String(value); }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function stamp(value) {
    if (!value) return '—';
    var d = new Date(Number(value));
    if (isNaN(d.getTime())) return '—';
    return d.getFullYear() + '/' + pad(d.getMonth() + 1) + '/' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  function relTime(value) {
    var ts = Number(value);
    if (!ts) return I18n.t('dash.rel.none');
    var mins = Math.floor((Date.now() - ts) / 60000);
    if (mins < 1) return I18n.t('dash.rel.moment');
    if (mins < 60) return I18n.t('dash.rel.minutes', { n: localNumber(mins) });
    var hours = Math.floor(mins / 60);
    if (hours < 24) return I18n.t('dash.rel.hours', { n: localNumber(hours) });
    var days = Math.floor(hours / 24);
    if (days === 1) return I18n.t('dash.rel.yesterday');
    return I18n.t('dash.rel.days', { n: localNumber(days) });
  }

  var MESSAGES = {
    400: 'dash.error.400',
    401: 'dash.error.401',
    403: 'dash.error.403',
    404: 'dash.error.404',
    429: 'dash.error.429',
    default: 'dash.error.default'
  };
  function renderError() {
    var node = $('dash-error');
    if (!node) return;
    if (!lastError) { node.hidden = true; return; }
    var key = MESSAGES[lastError && lastError.status] || MESSAGES.default;
    node.textContent = I18n.t(key);
    node.hidden = false;
  }
  function showError(error) {
    lastError = error || {};
    renderError();
  }
  function markBusy(button, value, labelKey) {
    button.disabled = value;
    button.textContent = I18n.t(value ? 'common.busy' : labelKey);
    if (value) button.setAttribute('aria-busy', 'true'); else button.removeAttribute('aria-busy');
    var index = busyButtons.indexOf(button);
    if (value && index === -1) busyButtons.push(button);
    if (!value && index !== -1) busyButtons.splice(index, 1);
  }
  function renderBusyButtons() {
    for (var i = 0; i < busyButtons.length; i += 1) busyButtons[i].textContent = I18n.t('common.busy');
  }
  function enable(id, value) {
    var node = $(id);
    if (node) node.disabled = !value;
  }

  function request(path, options) {
    return fetch(path, options).then(function (response) {
      if (!response.ok) {
        return response.json().catch(function () { return {}; }).then(function () {
          var e = new Error('request'); e.status = response.status; throw e;
        });
      }
      return response.json();
    });
  }
  function get(path) { return request(path, { method: 'GET', credentials: 'same-origin' }); }
  function csrf() {
    return get('/api/customer/csrf').then(function (data) { csrfToken = data.csrfToken; });
  }
  function post(path, body) {
    return request(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify(body || {})
    });
  }
  // One mutation at a time is the point of the shared `busy` flag, but the flag alone is what used to strand a
  // button: a click marked itself busy first, then mutate() refused the work and never unwound it. Now the caller
  // hands over start/settle hooks and mutate owns both, so a control is only ever armed when its own request
  // actually runs, and it is always released once that request settles — success, HTTP error, a rejected fetch,
  // or a failure while fetching the CSRF token. A click ignored because another mutation is in flight leaves the
  // control untouched rather than stuck on the busy label.
  function mutate(path, body, done, controls) {
    if (busy) return Promise.resolve(false);
    busy = true;
    lastError = null;
    $('dash-error').hidden = true;
    if (controls && controls.start) controls.start();
    return csrf().then(function () { return post(path, body); }).then(done).catch(showError).then(function () {
      busy = false;
      if (controls && controls.settle) controls.settle();
      return true;
    }, function (error) {
      // settle must run even if done()/showError() themselves throw, or the control is stuck again.
      busy = false;
      if (controls && controls.settle) controls.settle();
      if (typeof console !== 'undefined' && console.error) console.error('zarbang: dashboard mutation failed', error && error.status);
      return false;
    });
  }

  function text(className, value, tag) {
    var node = document.createElement(tag || 'span');
    if (className) node.className = className;
    node.textContent = value;
    return node;
  }

  function renderSessions(sessions) {
    var list = $('sessions-list');
    while (list.firstChild) list.removeChild(list.firstChild);
    $('sessions-empty').hidden = sessions.length > 0;

    sessions.forEach(function (session) {
      var item = document.createElement('li');
      item.className = session.current ? 'session is-current' : 'session';

      var meta = text('session-meta', '', 'div');
      meta.appendChild(text('session-title', I18n.t(session.current ? 'dash.session.currentTitle' : 'dash.session.otherTitle')));
      // Timestamps are LTR islands inside a Persian sentence; without isolation the bidi algorithm reorders them.
      var sub = text('session-sub', '');
      sub.appendChild(document.createTextNode(I18n.t('dash.session.created') + ' '));
      sub.appendChild(text('mono', stamp(session.createdAt)));
      sub.appendChild(document.createTextNode(' · ' + I18n.t('dash.session.lastSeen') + ' ' + relTime(session.lastSeenAt) + ' · ' + I18n.t('dash.session.expires') + ' '));
      sub.appendChild(text('mono', stamp(session.expiresAt)));
      meta.appendChild(sub);
      item.appendChild(meta);

      var actions = text('session-actions', '', 'div');
      if (session.current) {
        var chip = text('chip ok', I18n.t('dash.session.currentChip'));
        actions.appendChild(chip);
      } else {
        var button = document.createElement('button');
        button.type = 'button';
        button.className = 'button narrow';
        button.textContent = I18n.t('dash.session.revoke');
        button.addEventListener('click', function () {
          mutate('/api/customer/sessions/revoke', { sessionId: session.id }, function () { loadSessions(); }, {
            start: function () { markBusy(button, true, 'dash.session.revoke'); },
            // Revoke rebuilds the list on success, which replaces this node entirely. On any failure the row is
            // still the live one, so the label and the disabled flag have to come back or the customer can never
            // retry without reloading the page.
            settle: function () { markBusy(button, false, 'dash.session.revoke'); }
          });
        });
        actions.appendChild(button);
      }
      item.appendChild(actions);
      list.appendChild(item);
    });
  }

  function loadSessions() {
    return get('/api/customer/sessions').then(function (data) {
      currentSessions = (data && data.sessions) || [];
      renderSessions(currentSessions);
    }).catch(function (error) {
      if (error && error.status === 401) return showGate();
      showError(error);
    });
  }

  function showGate() {
    currentMe = null;
    currentSessions = null;
    $('dash-view').hidden = true;
    $('gate-view').hidden = false;
  }

  function renderMe(me) {
    $('fact-email').textContent = me.email || '—';
    // The handle is optional by policy, so an account without one is reported as absent rather than blank, and
    // the recorded terms version names which wording this customer actually agreed to.
    $('fact-display-name').textContent = me.displayName || '—';
    var consent = '—';
    if (me.termsAcceptedAt) {
      consent = stamp(me.termsAcceptedAt) + (me.termsVersion ? ' · ' + me.termsVersion : '');
    }
    $('fact-terms').textContent = consent;
    var status = text('chip ' + (me.status === 'active' ? 'ok' : 'warn'), I18n.t(me.status === 'active' ? 'dash.status.active' : 'dash.status.inactive'));
    var slot = $('fact-status');
    while (slot.firstChild) slot.removeChild(slot.firstChild);
    slot.appendChild(status);
    $('fact-created').textContent = stamp(me.createdAt);
    $('fact-last-login').textContent = stamp(me.lastLoginAt);
    $('fact-expires').textContent = stamp(me.sessionExpiresAt);
  }

  function load() {
    get('/api/customer/me').then(function (me) {
      if (!me || !me.authenticated) return showGate();
      $('gate-view').hidden = true;
      $('dash-view').hidden = false;
      currentMe = me;
      renderMe(me);
      return loadSessions();
    }).catch(function (error) {
      if (error && (error.status === 401 || error.status === 404)) return showGate();
      showError(error);
      $('dash-view').hidden = false;
    });
  }

  $('logout-current').addEventListener('click', function () {
    var button = $('logout-current');
    mutate('/api/customer/logout', {}, function () { window.location.replace(I18n.withLanguage('/account/login')); }, {
      start: function () {
        markBusy(button, true, 'dash.logout.current');
        enable('logout-all', false);
      },
      // A failed logout leaves the customer signed in, so both controls have to be usable again; on success the
      // page is already navigating away and this is harmless.
      settle: function () {
        markBusy(button, false, 'dash.logout.current');
        enable('logout-all', true);
      }
    });
  });

  $('logout-all').addEventListener('click', function () {
    $('confirm-all').hidden = false;
    $('confirm-actions').hidden = false;
    $('logout-all').disabled = true;
    $('logout-current').disabled = true;
  });
  $('confirm-no').addEventListener('click', function () {
    $('confirm-all').hidden = true;
    $('confirm-actions').hidden = true;
    $('logout-all').disabled = false;
    $('logout-current').disabled = false;
  });
  $('confirm-yes').addEventListener('click', function () {
    var button = $('confirm-yes');
    mutate('/api/customer/sessions/logout-all', {}, function () { window.location.replace(I18n.withLanguage('/account/login')); }, {
      start: function () { markBusy(button, true, 'dash.confirm.yes'); },
      // The confirmation panel stays open when the request fails, so the two primary controls remain disabled by
      // design and the customer can cancel or retry. Only the confirm button itself has to come back.
      settle: function () { markBusy(button, false, 'dash.confirm.yes'); }
    });
  });

  function rerender() {
    renderError();
    renderBusyButtons();
    if (currentMe) renderMe(currentMe);
    if (currentSessions) renderSessions(currentSessions);
  }

  I18n.onChange(rerender);

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', load);
  else load();
}());
