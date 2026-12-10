(function () {
  'use strict';

  var toggle = document.getElementById('visitor-stats-toggle');
  var details = document.getElementById('visitor-stats-details');
  var online = document.getElementById('visitor-online-count');
  var active = document.getElementById('visitor-active-count');
  var unique = document.getElementById('visitor-unique-count');
  var status = document.getElementById('visitor-stats-status');
  if (!toggle || !details || !online || !active || !unique || !status) return;

  var heartbeatMs = 90 * 1000;
  var requestPending = false;
  var root = '';
  if (window.ZARBANG_API_BASE) {
    root = window.ZARBANG_API_BASE.replace(/\/+$/, '') + '/api/public';
  } else if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
    root = window.location.protocol + '//' + window.location.hostname + ':8787/api/public';
  } else if (window.location.protocol === 'https:') {
    root = window.location.origin + '/api/public';
  }

  function updateToggleLabel() {
    var expanded = toggle.getAttribute('aria-expanded') === 'true';
    toggle.setAttribute('aria-label', 'Online visitors: ' + online.textContent + '. ' +
      (expanded ? 'Collapse visitor statistics' : 'Expand visitor statistics'));
  }

  toggle.addEventListener('click', function () {
    var expanded = toggle.getAttribute('aria-expanded') === 'true';
    toggle.setAttribute('aria-expanded', expanded ? 'false' : 'true');
    details.hidden = expanded;
    updateToggleLabel();
  });

  function unavailable() {
    online.textContent = '—';
    active.textContent = '—';
    unique.textContent = '—';
    status.textContent = 'Visitor statistics are unavailable.';
    updateToggleLabel();
  }

  function updateCounts(payload) {
    if (!payload || !Number.isSafeInteger(payload.activeVisitors) || payload.activeVisitors < 0 ||
        !Number.isSafeInteger(payload.totalUniqueVisitors) || payload.totalUniqueVisitors < 0) {
      throw new Error('Visitor statistics response is invalid');
    }
    var formatter = new Intl.NumberFormat('en-US');
    online.textContent = formatter.format(payload.activeVisitors);
    active.textContent = formatter.format(payload.activeVisitors);
    unique.textContent = formatter.format(payload.totalUniqueVisitors);
    status.textContent = '';
    updateToggleLabel();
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
