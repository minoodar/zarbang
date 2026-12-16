'use strict';
// Bilingual Terms viewer. Exactly one language panel is shown at a time, never both stacked, and the switch is an
// ARIA tablist: roving tabindex, arrow/Home/End movement, and aria-selected kept in step with the visible panel.
// No storage, no cookies and no network call are used, so a language choice cannot track a reader; the ?lang= query
// is read once so a shared link opens in the language the sender chose.
(function () {
  var LANGS = ['fa', 'en'];

  function panelFor(lang) { return document.getElementById('panel-' + lang); }
  function tabFor(lang) { return document.getElementById('tab-' + lang); }

  function setSelected(lang, moveFocus) {
    var tab = tabFor(lang);
    if (!tab) return;
    LANGS.forEach(function (item) {
      var other = tabFor(item);
      var panel = panelFor(item);
      var active = item === lang;
      if (other) {
        other.setAttribute('aria-selected', active ? 'true' : 'false');
        other.setAttribute('tabindex', active ? '0' : '-1');
        if (other.classList) other.classList.toggle('is-selected', active);
      }
      if (panel) panel.hidden = !active;
    });
    // Keep the address shareable across a refresh without adding a history entry per click.
    if (window.history && window.history.replaceState) {
      window.history.replaceState(null, '', window.location.pathname + '?lang=' + lang);
    }
    if (moveFocus) tab.focus();
  }

  function indexOfTab(node) {
    for (var i = 0; i < LANGS.length; i += 1) { if (tabFor(LANGS[i]) === node) return i; }
    return -1;
  }

  function start() {
    var tabs = LANGS.map(tabFor).filter(Boolean);
    if (tabs.length !== LANGS.length) return;
    var requested = '';
    try {
      var params = new URLSearchParams(window.location.search || '');
      var value = (params.get('lang') || '').toLowerCase();
      if (LANGS.indexOf(value) !== -1) requested = value;
    } catch (error) {
      requested = '';
    }
    setSelected(requested || 'fa', false);

    tabs.forEach(function (tab) {
      tab.addEventListener('click', function () { setSelected(LANGS[indexOfTab(tab)], false); });
      tab.addEventListener('keydown', function (event) {
        var index = indexOfTab(tab);
        if (index < 0) return;
        var next = index;
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % LANGS.length;
        else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index + LANGS.length - 1) % LANGS.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = LANGS.length - 1;
        else return;
        event.preventDefault();
        setSelected(LANGS[next], true);
      });
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
}());
