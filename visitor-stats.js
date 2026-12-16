(function () {
  'use strict';

  var toggle = document.getElementById('visitor-stats-toggle');
  var details = document.getElementById('visitor-stats-details');
  var online = document.getElementById('visitor-online-count');
  var active = document.getElementById('visitor-active-count');
  var unique = document.getElementById('visitor-unique-count');
  var status = document.getElementById('visitor-stats-status');
  if (!toggle || !details || !online || !active || !unique || !status) return;

  var i18n = typeof window !== 'undefined' && window.ZarbangI18n ? window.ZarbangI18n : null;
  var heartbeatMs = 90 * 1000;
  var requestPending = false;
  var lastCounts = null;
  var lastUnavailable = false;
  var root = '';
  if (window.ZARBANG_API_BASE) {
    root = window.ZARBANG_API_BASE.replace(/\/+$/, '') + '/api/public';
  } else if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
    root = window.location.protocol + '//' + window.location.hostname + ':8787/api/public';
  } else if (window.location.protocol === 'https:') {
    root = window.location.origin + '/api/public';
  }

  function tr(key, fallbackText, vars) {
    var text;
    if (i18n && typeof i18n.t === 'function' && (!i18n.hasKey || i18n.hasKey(key))) {
      text = i18n.t(key, vars);
      if (typeof text === 'string' && text && text !== key) return text;
    }
    if (!vars) return fallbackText;
    return String(fallbackText).replace(/\{(\w+)\}/g, function (match, name) {
      return Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match;
    });
  }

  function formatCount(value) {
    if (i18n && typeof i18n.formatNumber === 'function') return i18n.formatNumber(value);
    return new Intl.NumberFormat('en-US').format(value);
  }

  function updateToggleLabel() {
    var expanded = toggle.getAttribute('aria-expanded') === 'true';
    var action = expanded
      ? tr('visitor.collapse', 'Collapse visitor statistics')
      : tr('visitor.expand', 'Expand visitor statistics');
    toggle.setAttribute('aria-label', tr('visitor.toggle', 'Online visitors: {count}. {action}', {
      count: online.textContent,
      action: action
    }));
  }

  toggle.addEventListener('click', function () {
    var expanded = toggle.getAttribute('aria-expanded') === 'true';
    toggle.setAttribute('aria-expanded', expanded ? 'false' : 'true');
    details.hidden = expanded;
    updateToggleLabel();
  });

  function renderCounts(counts) {
    online.textContent = formatCount(counts.active);
    active.textContent = formatCount(counts.active);
    unique.textContent = formatCount(counts.total);
    status.textContent = '';
    updateToggleLabel();
  }

  function unavailable() {
    lastCounts = null;
    lastUnavailable = true;
    online.textContent = '—';
    active.textContent = '—';
    unique.textContent = '—';
    status.textContent = tr('visitor.unavailable', 'Visitor statistics are unavailable.');
    updateToggleLabel();
  }

  function updateCounts(payload) {
    if (!payload || !Number.isSafeInteger(payload.activeVisitors) || payload.activeVisitors < 0 ||
        !Number.isSafeInteger(payload.totalUniqueVisitors) || payload.totalUniqueVisitors < 0) {
      throw new Error('Visitor statistics response is invalid');
    }
    lastUnavailable = false;
    lastCounts = { active: payload.activeVisitors, total: payload.totalUniqueVisitors };
    renderCounts(lastCounts);
  }

  if (i18n && typeof i18n.onLanguageChange === 'function') {
    i18n.onLanguageChange(function () {
      if (lastCounts) renderCounts(lastCounts);
      else if (lastUnavailable) status.textContent = tr('visitor.unavailable', 'Visitor statistics are unavailable.');
      updateToggleLabel();
    });
  }

  updateToggleLabel();

  function heartbeat() {
    if (!root || requestPending || window.location.protocol === 'file:') return;
    requestPending = true;
    window.fetch(root + '/csrf', { credentials: 'include' }).then(function (response) {
      if (!response.ok) throw new Error('CSRF request failed');
      return response.json();
    }).then(function (csrf) {
      if (!csrf || typeof csrf.csrfToken !== 'string') throw new Error('CSRF response is invalid');
      return window.fetch(root + '/visitor-stats', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf.csrfToken },
        body: '{}'
      });
    }).then(function (response) {
      if (!response.ok) throw new Error('Visitor statistics request failed');
      return response.json();
    }).then(updateCounts).catch(unavailable).then(function () {
      requestPending = false;
    }, function () {
      requestPending = false;
    });
  }

  heartbeat();
  window.setInterval(heartbeat, heartbeatMs);
}());
