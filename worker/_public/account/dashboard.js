'use strict';
// Zarbang account dashboard. Reads the profile and session list through the existing GET endpoints and mutates
// only through POST + X-CSRF-Token, so the Origin/CSRF guards stay the only path to a state change. The session
// cookie is HttpOnly and is never copied into script-visible storage, and every node is built with
// createElement/textContent so no server or user string is ever parsed as markup.
(function () {
  var csrfToken = '';
  var busy = false;
  var $ = function (id) { return document.getElementById(id); };
  var FA_DIGITS = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];

  function toFa(value) { return String(value).replace(/[0-9]/g, function (d) { return FA_DIGITS[Number(d)]; }); }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function stamp(value) {
    if (!value) return '—';
    var d = new Date(Number(value));
    if (isNaN(d.getTime())) return '—';
    return d.getFullYear() + '/' + pad(d.getMonth() + 1) + '/' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  function relTime(value) {
    var ts = Number(value);
    if (!ts) return 'بی‌اعلام';
    var mins = Math.floor((Date.now() - ts) / 60000);
    if (mins < 1) return 'چند لحظه پیش';
    if (mins < 60) return toFa(mins) + ' دقیقه پیش';
    var hours = Math.floor(mins / 60);
    if (hours < 24) return toFa(hours) + ' ساعت پیش';
    var days = Math.floor(hours / 24);
    if (days === 1) return 'دیروز';
    return toFa(days) + ' روز پیش';
  }

  var MESSAGES = {
    400: 'درخواست معتبر نبود.',
    401: 'برای این کار باید وارد حساب شوید.',
    403: 'اعتبار درخواست تأیید نشد.',
    404: 'سرویس حساب کاربری در دسترس نیست.',
    429: 'تلاش‌ها بیش از حد مجاز است. کمی بعد دوباره امتحان کنید.',
    default: 'درخواست انجام نشد.'
  };
  function showError(error) {
    var node = $('dash-error');
    node.textContent = MESSAGES[error && error.status] || MESSAGES.default;
    node.hidden = false;
  }
  function markBusy(button, value, label, busyLabel) {
    button.disabled = value;
    button.textContent = value ? busyLabel : label;
    if (value) button.setAttribute('aria-busy', 'true'); else button.removeAttribute('aria-busy');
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
  function mutate(path, body, done) {
    if (busy) return;
    busy = true;
    $('dash-error').hidden = true;
    csrf().then(function () { return post(path, body); }).then(done).catch(showError)
      .then(function () { busy = false; });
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
      meta.appendChild(text('session-title', session.current ? 'این دستگاه' : 'نشست دیگر'));
      // Timestamps are LTR islands inside a Persian sentence; without isolation the bidi algorithm reorders them.
      var sub = text('session-sub', '');
      sub.appendChild(document.createTextNode('ساخته‌شده: '));
      sub.appendChild(text('mono', stamp(session.createdAt)));
      sub.appendChild(document.createTextNode(' · آخرین فعالیت: ' + relTime(session.lastSeenAt) + ' · انقضا: '));
      sub.appendChild(text('mono', stamp(session.expiresAt)));
      meta.appendChild(sub);
      item.appendChild(meta);

      var actions = text('session-actions', '', 'div');
      if (session.current) {
        var chip = text('chip ok', 'نشست جاری');
        actions.appendChild(chip);
      } else {
        var button = document.createElement('button');
        button.type = 'button';
        button.className = 'button narrow';
        button.textContent = 'خروج';
        button.addEventListener('click', function () {
          markBusy(button, true, 'خروج', 'در حال…');
          mutate('/api/customer/sessions/revoke', { sessionId: session.id }, function () { loadSessions(); });
        });
        actions.appendChild(button);
      }
      item.appendChild(actions);
      list.appendChild(item);
    });
  }

  function loadSessions() {
    return get('/api/customer/sessions').then(function (data) {
      renderSessions((data && data.sessions) || []);
    }).catch(function (error) {
      if (error && error.status === 401) return showGate();
      showError(error);
    });
  }

  function showGate() {
    $('dash-view').hidden = true;
    $('gate-view').hidden = false;
  }

  function load() {
    get('/api/customer/me').then(function (me) {
      if (!me || !me.authenticated) return showGate();
      $('gate-view').hidden = true;
      $('dash-view').hidden = false;
      $('fact-email').textContent = me.email || '—';
      var status = text('chip ' + (me.status === 'active' ? 'ok' : 'warn'), me.status === 'active' ? 'فعال و تأییدشده' : 'در انتظار/غیرفعال');
      var slot = $('fact-status');
      while (slot.firstChild) slot.removeChild(slot.firstChild);
      slot.appendChild(status);
      $('fact-created').textContent = stamp(me.createdAt);
      $('fact-last-login').textContent = stamp(me.lastLoginAt);
      $('fact-expires').textContent = stamp(me.sessionExpiresAt);
      return loadSessions();
    }).catch(function (error) {
      if (error && (error.status === 401 || error.status === 404)) return showGate();
      showError(error);
      $('dash-view').hidden = false;
    });
  }

  $('logout-current').addEventListener('click', function () {
    var button = $('logout-current');
    markBusy(button, true, 'خروج از این دستگاه', 'در حال…');
    $('logout-all').disabled = true;
    mutate('/api/customer/logout', {}, function () { window.location.replace('/account/login'); });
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
    markBusy(button, true, 'تأیید خروج از همه', 'در حال…');
    mutate('/api/customer/sessions/logout-all', {}, function () { window.location.replace('/account/login'); });
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', load);
  else load();
}());
