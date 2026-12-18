'use strict';
// Owner-preview banner and live-site guard. Injected by the preview Worker into every served document.
//
// The preview deliberately renders the real landing page and the real account screens, so it has to be impossible to
// mistake for production. This script labels the document, and it stops any link that would carry the owner out of the
// preview to another machine — the live zarbang.ir surfaces and every third-party address alike — until a second
// deliberate click confirms it. Links inside the preview (same host, relative or fragment) keep one-click navigation.
//
// The destination is also taken out of the href while the page is tagged. A guard that only watched clicks could be
// stepped around by any gesture that never produces a confirmed click — middle click, Ctrl/Cmd-click, "Open link in
// new tab", "Copy link address" or a drag onto a new tab — so there is nothing for those gestures to follow. The served
// HTML already carries inert hrefs, so a visitor with JavaScript disabled is still protected; this pass finishes the
// marking and catches links the page's own scripts add later. Only two plain left clicks on a flagged link open the
// parked destination, and they open it in a new tab. The script fetches nothing, reads no storage and sets no cookie.
(function () {
  var LIVE_SUFFIX = 'zarbang.ir';
  var BLOCKED_TARGET = '#preview-live-link';
  var ARMED_TEXT_FA = 'این پیوند سایت زندهٔ زربانگ را باز می‌کند. برای ادامه دوباره با کلیک چپ بزنید.';
  var ARMED_TEXT_EN = 'This link leaves the preview for the live Zarbang site. Left-click it again to continue.';
  var EXT_ARMED_TEXT_FA = 'این پیوند به سایتی بیرون از زربانگ می‌رود. برای ادامه دوباره با کلیک چپ بزنید.';
  var EXT_ARMED_TEXT_EN = 'This link leaves the preview for a site outside Zarbang. Left-click it again to continue.';
  var LIVE_GESTURE_TEXT_FA = 'فقط دو کلیک چپ پیاپی سایت زنده را باز می‌کند؛ کلیک میانی، کلیک راست و کشیدن در این پیش‌نمایش غیرفعال است.';
  var LIVE_GESTURE_TEXT_EN = 'Only two plain left clicks in a row open the live site. Middle click, right-click menus and dragging are disabled here.';
  var EXT_GESTURE_TEXT_FA = 'فقط دو کلیک چپ پیاپی پیوندی بیرون از پیش‌نمایش را باز می‌کند؛ کلیک میانی، کلیک راست و کشیدن در این پیش‌نمایش غیرفعال است.';
  var EXT_GESTURE_TEXT_EN = 'Only two plain left clicks in a row open a link that leaves the preview. Middle click, right-click menus and dragging are disabled here.';
  var DISARM_MS = 15000;
  var LIVE_TITLE = 'سایت زندهٔ زربانگ — باز می‌شود پس از دو کلیک چپ · Live Zarbang site — opens after two plain left clicks';
  var EXT_TITLE = 'سایت بیرونی — باز می‌شود پس از دو کلیک چپ · External site — opens after two plain left clicks';

  function isPreviewHost(host) {
    return String(host || '').toLowerCase() === String(window.location.hostname || '').toLowerCase();
  }

  // Anything that is not this preview host leaves the preview, whether it is a Zarbang production address or a
  // third-party one. Relative, fragment and mail addresses have no host and are left untouched.
  function isExternalHost(host) {
    return Boolean(host) && !isPreviewHost(host);
  }

  function isLiveHost(host) {
    var name = String(host || '').toLowerCase();
    return name === LIVE_SUFFIX || name.slice(-LIVE_SUFFIX.length - 1) === '.' + LIVE_SUFFIX;
  }

  function anchorFrom(node) {
    var current = node;
    while (current && current !== document.body) {
      if (current.tagName && String(current.tagName).toLowerCase() === 'a'
        && current.getAttribute && current.getAttribute('data-preview-live-link') !== null) return current;
      current = current.parentNode;
    }
    return null;
  }

  function addBanner() {
    if (!document.body || document.getElementById('preview-notice-bar')) return;
    var bar = document.createElement('div');
    bar.id = 'preview-notice-bar';
    bar.className = 'preview-notice';
    bar.setAttribute('data-owner-preview-notice', '');

    var title = document.createElement('p');
    title.className = 'preview-notice__title';
    title.textContent = 'OWNER PREVIEW / DEMO — پیش‌نمایش مالک — دادهٔ نمونه — سایت زنده نیست';
    bar.appendChild(title);

    var detail = document.createElement('p');
    detail.className = 'preview-notice__detail';
    detail.textContent = 'Fictional preview data only. Registration, email, sessions, payments and the admin panel are '
      + 'not reachable here. · داده‌ها ساختگی‌اند; ثبت‌نام، رایانامه، نشست، پرداخت و پیشخوان مدیریتی در این پیش‌نمایش در دسترس نیستند.';
    bar.appendChild(detail);

    var status = document.createElement('p');
    status.id = 'preview-notice-status';
    status.className = 'preview-notice__status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.hidden = true;
    bar.appendChild(status);

    document.body.insertBefore(bar, document.body.firstChild);
  }

  function markLink(link, destination, kind) {
    link.setAttribute('data-preview-href', destination);
    link.setAttribute('href', BLOCKED_TARGET);
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer');
    link.setAttribute('data-preview-live-link', '');
    if (kind === 'ext') link.setAttribute('data-preview-ext', '');
    // The marker is drawn by CSS on the flagged attribute and carried in the title, never as a child node: the
    // bilingual layer rewrites the text of these very links, and a textContent write deletes any span appended here.
    link.setAttribute('title', kind === 'ext' ? EXT_TITLE : LIVE_TITLE);
  }

  function tagLiveLinks() {
    var links = document.querySelectorAll('a[href]');
    for (var index = 0; index < links.length; index += 1) {
      var link = links[index];
      var parked = link.getAttribute ? link.getAttribute('data-preview-href') : null;
      // The Worker already parked the destination and blanked the href, so the document is safe with JavaScript off.
      // Re-marking from the parked value is idempotent and adds the parts only a script can supply.
      if (parked) {
        markLink(link, parked, link.getAttribute('data-preview-ext') !== null ? 'ext' : 'live');
        continue;
      }
      var destination = link.getAttribute ? link.getAttribute('href') : link.href;
      if (!destination || destination === BLOCKED_TARGET) continue;
      var host = String(link.hostname || '').toLowerCase();
      if (!isExternalHost(host)) continue;
      markLink(link, link.href || destination, isLiveHost(host) ? 'live' : 'ext');
    }
  }

  function isExternal(link) {
    return link.getAttribute('data-preview-ext') !== null;
  }

  function announceGesture(link) {
    if (isExternal(link)) {
      announce(EXT_GESTURE_TEXT_FA + ' ' + EXT_GESTURE_TEXT_EN);
      return;
    }
    announce(LIVE_GESTURE_TEXT_FA + ' ' + LIVE_GESTURE_TEXT_EN);
  }

  function announce(message) {
    var status = document.getElementById('preview-notice-status');
    if (!status) return;
    if (message) {
      status.textContent = message;
      status.hidden = false;
    } else {
      status.textContent = '';
      status.hidden = true;
    }
  }

  function disarm(link) {
    link.removeAttribute('data-preview-armed');
    announce('');
  }

  function openLive(link) {
    var destination = link.getAttribute('data-preview-href');
    if (!destination) return;
    disarm(link);
    // The confirmed second click is the only place the recorded destination is ever used.
    if (typeof window.open === 'function') { window.open(destination, '_blank', 'noopener,noreferrer'); return; }
    if (window.location && typeof window.location.assign === 'function') window.location.assign(destination);
  }

  function onClick(event) {
    var link = anchorFrom(event && event.target);
    // Only the flagged outside links are guarded. Ordinary preview navigation must stay single-click, or the banner
    // would break the very page it exists to label.
    if (!link) return;
    if (event.preventDefault) event.preventDefault();
    var modified = event.ctrlKey || event.metaKey || event.shiftKey || event.altKey
      || (typeof event.button === 'number' && event.button !== 0);
    if (modified) {
      announceGesture(link);
      return;
    }
    if (link.getAttribute('data-preview-armed') === '1') {
      openLive(link);
      return;
    }
    link.setAttribute('data-preview-armed', '1');
    announce(isExternal(link)
      ? EXT_ARMED_TEXT_FA + ' ' + EXT_ARMED_TEXT_EN
      : ARMED_TEXT_FA + ' ' + ARMED_TEXT_EN);
    if (typeof window.setTimeout === 'function') {
      window.setTimeout(function () { disarm(link); }, DISARM_MS);
    }
  }

  function onBlockedGesture(event) {
    var link = anchorFrom(event && event.target);
    if (!link) return;
    if (event.preventDefault) event.preventDefault();
    announceGesture(link);
  }

  // Part of the page is built after boot (the catalogue grid) and the bilingual layer rewrites it afterwards, so the
  // pass is repeated for nodes added later. Marking is idempotent and only childList changes are watched, so the
  // attribute writes here cannot re-enter the observer.
  function watchForNewLinks() {
    if (typeof window.MutationObserver === 'function') {
      var pending = false;
      var observer = new window.MutationObserver(function () {
        if (pending) return;
        if (typeof window.setTimeout !== 'function') { tagLiveLinks(); return; }
        pending = true;
        window.setTimeout(function () { pending = false; tagLiveLinks(); }, 0);
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
      return;
    }
    if (typeof window.addEventListener === 'function') window.addEventListener('load', tagLiveLinks);
  }

  function boot() {
    document.documentElement.setAttribute('data-owner-preview', 'true');
    addBanner();
    tagLiveLinks();
    watchForNewLinks();
    document.addEventListener('click', onClick, true);
    document.addEventListener('auxclick', onBlockedGesture, true);
    document.addEventListener('contextmenu', onBlockedGesture, true);
    document.addEventListener('dragstart', onBlockedGesture, true);
  }

  if (document.readyState === 'complete' || document.readyState === 'interactive') boot();
  else document.addEventListener('DOMContentLoaded', boot);
}());
