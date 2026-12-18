// TEST TOOLING ONLY — renders the owner preview in real headless Chrome and proves what the shipped code actually does.
//
// The preview sits behind Cloudflare Access, so no browser had ever drawn it; every claim was unit-level. This scenario
// starts scripts/preview-local.mjs (a loopback harness that plays the role of Access by injecting a locally signed
// assertion) and drives the real Worker's output with real mouse and keyboard input. It asserts: the banner is painted
// and hit-testable, every address outside the preview host (Zarbang production and third-party alike) is inert and
// cannot be followed by any bypass gesture, the confirmed plain-left-click pair still opens them in a new tab, the
// served HTML keeps that property with script execution disabled, the Enamad seal is gone rather than merely blocked,
// ordinary fragment navigation is untouched, account fields and buttons are disabled and reject typing, the account
// preview repaints its fixtures on a language switch, no visitor heartbeat is issued, and not one request leaves for a
// real host.
//
// Run it through the headless-chrome-cdp-probe harness:
//   node "<skill>/scripts/cdp-run.mjs" scripts/preview-browser-check.mjs --port=9477 --shots=.review/owner-preview-browser
import { existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { startPreviewHarness } from './preview-local.mjs';

// The harness replaces global fetch with its fake JWKS-only fetch, so keep the real client before it starts.
const realFetch = globalThis.fetch;
const NOTE_PATH = process.env.ZARBANG_PREVIEW_NOTES
  || join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), '.review', 'owner-preview-browser', 'RESULTS.md');

function centre(rect) {
  return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
}

// The shipped stylesheet sets `scroll-behavior: smooth`, so a rect read straight after scrollIntoView is the
// pre-animation position and every synthetic click lands on whatever used to be there. Scroll instantly, settle,
// then measure.
async function rectOf(ctx, selector) {
  const read = () => ctx.evaljs('(function(){var el=document.querySelector(' + JSON.stringify(selector) + ');'
    + 'if(!el)return null;var r=el.getBoundingClientRect();'
    + 'return {left:r.left,top:r.top,width:r.width,height:r.height};})()');
  const moved = await ctx.evaljs('(function(){var el=document.querySelector(' + JSON.stringify(selector) + ');'
    + 'if(!el)return false;el.scrollIntoView({block:"center",behavior:"instant"});return true;})()');
  if (!moved) return null;
  await ctx.sleep(220);
  return read();
}

function selectorFor(parked) {
  return 'a[data-preview-href="' + parked + '"]';
}

// State of the exact anchor under test, never "the first tagged link": the page carries several live links and a
// generic selector reads the terms link while the gesture is delivered to the login link.
async function stateOf(ctx, parked) {
  return ctx.evaljs('(function(){var a=document.querySelector(' + JSON.stringify(selectorFor(parked)) + ');'
    + 'var s=document.querySelector(".preview-notice__status");'
    + 'return {found:!!a, armed:a?a.getAttribute("data-preview-armed"):undefined,'
    + ' href:a?a.getAttribute("href"):undefined, resolved:a?a.href:undefined,'
    + ' status:s?s.textContent.replace(/\\s+/g," ").trim():null, statusHidden:s?s.hidden:null,'
    + ' opens:window.__previewOpens.length, unload:window.__previewUnload, at:location.href};})()');
}

async function hitOf(ctx, point) {
  return ctx.evaljs('(function(){var el=document.elementFromPoint(' + point.x + ',' + point.y + ');'
    + 'if(!el)return {at:null,anchor:null};'
    + 'var a=el.closest?el.closest("a"):null;'
    + 'return {at:String(el.tagName)+"."+(el.getAttribute("class")||""),'
    + ' anchor:a?a.getAttribute("data-preview-href"):null, isLive:a?String(a.getAttribute("data-preview-live-link")):null};})()');
}

// The landing page renders its product grid after boot, which moves the footer under any point measured earlier.
// Settle and re-measure until the anchor is actually under the cursor, so a failure means "a user cannot reach this"
// rather than "the probe raced the page".
async function pointOver(ctx, selector, parked, tries) {
  let last = null;
  for (let attempt = 0; attempt < (tries || 4); attempt += 1) {
    const rect = await rectOf(ctx, selector);
    if (!rect) return { point: null, hit: { at: null, anchor: null } };
    const point = centre(rect);
    last = { point, hit: await hitOf(ctx, point) };
    if (last.hit.anchor === parked) return last;
    await ctx.sleep(300);
  }
  return last;
}

const GESTURE_HINTS = ['Only two plain left clicks', 'کلیک میانی'];
const ARM_HINTS = ['This link leaves the preview', 'این پیوند'];
const EXTERNAL_HINTS = ['a site outside Zarbang', 'بیرون از زربانگ'];

function hints(state, needles) {
  const text = state.status || '';
  return needles.some((needle) => text.indexOf(needle) > -1);
}

async function gesture(ctx, x, y, params) {
  await ctx.send('Input.dispatchMouseEvent', Object.assign({ type: 'mouseMoved', x, y, buttons: 0 }, params.move || {}));
  if (params.press) {
    await ctx.send('Input.dispatchMouseEvent', Object.assign({ type: 'mousePressed', x, y }, params.press));
  }
  if (params.release) {
    await ctx.send('Input.dispatchMouseEvent', Object.assign({ type: 'mouseReleased', x, y }, params.release));
  }
  await ctx.sleep(120);
}

export default async function (ctx) {
  const { check, evaljs } = ctx;
  const harness = await startPreviewHarness({ port: 0 });
  const results = [];
  const record = (name, pass, detail) => { results.push({ name, pass, detail }); };
  const assert = (name, condition, detail) => { const pass = Boolean(condition); record(name, pass, detail); ctx.check(name, pass, detail); };

  try {
    // window.open is recorded instead of executed: opening a real tab would contact the live site, and this run must
    // touch nothing off-machine. The guard's own decision to open, with what target and features, is what is tested.
    await ctx.stubOnNewDocument([
      '(function(){',
      '  window.__previewOpens = [];',
      '  window.open = function (url, target, features) {',
      '    window.__previewOpens.push({ url: String(url), target: String(target), features: String(features) });',
      '    return null;',
      '  };',
      '  window.__previewUnload = 0;',
      '  window.addEventListener("beforeunload", function () { window.__previewUnload += 1; });',
      '}())'
    ].join('\n'));

    await ctx.setViewport(1440, 900, false, 1);
    await ctx.navigate(harness.origin + '/');
    await ctx.waitFor('!!document.getElementById("preview-notice-bar")', 'banner element');
    await ctx.sleep(500);
    await evaljs('(function(){window.scrollTo(0, document.body.scrollHeight);return true;})()');
    await ctx.sleep(400);
    await evaljs('(function(){window.scrollTo(0, 0);return true;})()');
    await ctx.sleep(300);

    // ---- 1. the banner is really painted, on top, and hit-testable -------------------------------
    const banner = await evaljs('(function(){'
      + 'var el=document.getElementById("preview-notice-bar"); if(!el) return {missing:true};'
      + 'var cs=getComputedStyle(el); var r=el.getBoundingClientRect();'
      + 'var mid=document.elementFromPoint(Math.round(r.left+r.width/2), Math.round(r.top+Math.min(r.height/2,20)));'
      + 'var title=el.querySelector(".preview-notice__title"); var status=el.querySelector(".preview-notice__status");'
      + 'var ts=title?title.getBoundingClientRect():{height:0};'
      + 'return {height:Math.round(r.height), top:Math.round(r.top), left:Math.round(r.left),'
      + ' position:cs.position, zIndex:cs.zIndex, display:cs.display, visibility:cs.visibility, opacity:cs.opacity,'
      + ' background:cs.backgroundColor, color:cs.color, titleColor:getComputedStyle(title).color,'
      + ' text:el.textContent.replace(/\\s+/g," ").slice(0,180), titleHeight:Math.round(ts.height),'
      + ' topmost: mid ? (mid.id || String(mid.className||mid.tagName)) : null,'
      + ' statusHidden: status ? status.hidden : null, role: status ? status.getAttribute("role") : null,'
      + ' live: status ? status.getAttribute("aria-live") : null,'
      + ' docMark: document.documentElement.getAttribute("data-owner-preview"),'
      + ' sheet: (function(){for(var i=0;i<document.styleSheets.length;i++){var h=document.styleSheets[i].href;'
      + '   if(h && h.indexOf("preview-notice.css")>-1) return h;}return null;})()};})()');

    assert('banner element is inserted at the top of the document', banner.top === 0 && banner.left === 0,
      { top: banner.top, left: banner.left });
    assert('banner is painted with real height', banner.height > 60 && banner.display === 'block' && banner.visibility === 'visible',
      { height: banner.height, display: banner.display, visibility: banner.visibility, opacity: banner.opacity });
    assert('banner title text is laid out (not clipped)', banner.titleHeight > 12, banner.titleHeight);
    assert('banner stays pinned while the page is scrolled', banner.position === 'sticky' && Number(banner.zIndex) > 1000000,
      { position: banner.position, zIndex: banner.zIndex });
    assert('banner is the topmost element under its own centre', String(banner.topmost).indexOf('preview-notice') === 0, banner.topmost);
    assert('banner labels the page in English and Persian', banner.text.indexOf('OWNER PREVIEW / DEMO') > -1
      && banner.text.indexOf('پیش‌نمایش مالک') > -1 && banner.text.indexOf('دادهٔ نمونه') > -1, banner.text.slice(0, 120));
    assert('banner stylesheet loaded under the strict CSP', banner.sheet !== null, banner.sheet);
    assert('banner is dark-on-light with the brand gold title', banner.background === 'rgb(11, 14, 19)'
      && banner.titleColor === 'rgb(244, 199, 120)', { background: banner.background, titleColor: banner.titleColor });
    assert('document is marked as an owner preview', banner.docMark === 'true', banner.docMark);
    assert('confirmation line starts hidden and is a polite live region', banner.statusHidden === true
      && banner.role === 'status' && banner.live === 'polite', { statusHidden: banner.statusHidden, role: banner.role, live: banner.live });
    await ctx.shot('01-preview-home-banner.png');

    // ---- 2. off-preview links are inert before any gesture --------------------------------------
    const tagged = await evaljs('(function(){'
      + 'var all=document.querySelectorAll("a[href]"); var live=[]; var ext=[]; var same=[]; var other=[];'
      + 'for(var i=0;i<all.length;i++){var a=all[i];'
      + ' var parked=a.getAttribute("data-preview-href");'
      + ' if(a.getAttribute("data-preview-live-link")!==null){var row={text:(a.firstChild?a.firstChild.textContent:"").trim().slice(0,24),'
      + '   href:a.href, parked:parked, target:a.getAttribute("target"),'
      + '   rel:a.getAttribute("rel"), armed:a.getAttribute("data-preview-armed"),'
      + '   marker:(function(){var cs=getComputedStyle(a,\'::after\');return String(cs.content);})(),'
      + '   title:(a.getAttribute(\'title\')||\'\').slice(0,20)};'
      + '   if(a.getAttribute("data-preview-ext")!==null){ext.push(row);}else{live.push(row);}}'
      + ' else if(a.hostname===location.hostname||a.hostname===""){same.push(a.getAttribute("href"));}'
      + ' else {other.push(a.hostname);}}'
      + 'return {live:live, ext:ext, sameCount:same.length, sameSample:same.slice(0,6), other:other};})()');

    assert('live Zarbang links were found and tagged', tagged.live.length >= 4, tagged.live.map((l) => l.parked));
    assert('no live destination remains an active href', tagged.live.every((l) => l.href.indexOf('zarbang.ir') === -1
      && l.href.indexOf('#preview-live-link') > -1), tagged.live.map((l) => l.href));
    assert('the live destination is parked for the confirmed click only', tagged.live.every((l) =>
      l.parked.indexOf('https://api.zarbang.ir') === 0 || l.parked === 'https://zarbang.ir/'), tagged.live.map((l) => l.parked));
    // The pill and the title survive the bilingual rewrite because neither is a child node of the link; this reads
    // them after the page's own scripts have run, which is the only order a real owner ever sees.
    assert('each live link is a new-tab noopener reference', tagged.live.concat(tagged.ext).every((l) =>
      l.target === '_blank' && l.rel === 'noopener noreferrer'), tagged.live.concat(tagged.ext));
    assert('each live link still shows the LIVE SITE marker after the labels settle', tagged.live.length > 0
      && tagged.live.every((l) => String(l.marker).indexOf('LIVE SITE') > -1),
      tagged.live.map((l) => ({ parked: l.parked, marker: l.marker })));
    assert('each live link carries a spoken explanation of the two-click rule', tagged.live.concat(tagged.ext).every((l) =>
      String(l.title).length > 12), tagged.live.concat(tagged.ext).map((l) => l.title));
    assert('live links are un-armed on load', tagged.live.concat(tagged.ext).every((l) => l.armed === null),
      tagged.live.concat(tagged.ext).map((l) => l.armed));
    assert('same-origin and fragment links were left alone', tagged.sameCount > 4
      && tagged.sameSample.every((href) => String(href).charAt(0) === '#'), { sameCount: tagged.sameCount, sameSample: tagged.sameSample });
    // Fix 1: the guard is defined over every host that is not the preview, not only Zarbang production hosts.
    assert('third-party addresses are guarded as external too', tagged.ext.length >= 2
      && tagged.ext.every((l) => String(l.parked).indexOf('https://') === 0
        && l.parked.indexOf('zarbang.ir') === -1), tagged.ext.map((l) => l.parked));
    assert('each external link shows the EXTERNAL marker instead of LIVE SITE', tagged.ext.length > 0
      && tagged.ext.every((l) => String(l.marker).indexOf('EXTERNAL') > -1),
      tagged.ext.map((l) => ({ parked: l.parked, marker: l.marker })));
    assert('no off-preview link is left active', tagged.other.length === 0, tagged.other);
    assert('the Enamad seal is absent from the rendered document', tagged.ext.concat(tagged.live)
      .every((l) => String(l.parked).indexOf('enamad') === -1) && tagged.other.indexOf('trustseal.enamad.ir') === -1,
      { ext: tagged.ext.map((l) => l.parked), other: tagged.other });

    const loginLink = tagged.live.find((l) => l.parked.indexOf('/login/') > -1) || tagged.live[0];
    const firstAim = await pointOver(ctx, selectorFor(loginLink.parked), loginLink.parked);
    assert('the live link is genuinely clickable at its centre', Boolean(firstAim.point) && firstAim.hit.anchor === loginLink.parked,
      firstAim.hit);

    // ---- 3. bypass gestures reach nothing -------------------------------------------------------
    const bypasses = [
      { label: 'middle click', press: { button: 'middle', clickCount: 1, buttons: 4 }, release: { button: 'middle', clickCount: 1, buttons: 0 }, announces: false },
      { label: 'right click (context menu)', press: { button: 'right', clickCount: 1, buttons: 2 }, release: { button: 'right', clickCount: 1, buttons: 0 }, announces: true },
      { label: 'ctrl+click', press: { button: 'left', clickCount: 1, buttons: 1, modifiers: 2 }, release: { button: 'left', clickCount: 1, buttons: 0, modifiers: 2 }, announces: true },
      { label: 'meta+click (cmd+click)', press: { button: 'left', clickCount: 1, buttons: 1, modifiers: 4 }, release: { button: 'left', clickCount: 1, buttons: 0, modifiers: 4 }, announces: true },
      { label: 'shift+click', press: { button: 'left', clickCount: 1, buttons: 1, modifiers: 8 }, release: { button: 'left', clickCount: 1, buttons: 0, modifiers: 8 }, announces: true }
    ];
    for (const attempt of bypasses) {
      const retarget = await pointOver(ctx, selectorFor(loginLink.parked), loginLink.parked, 3);
      const aim = retarget.hit;
      await gesture(ctx, retarget.point.x, retarget.point.y, { press: attempt.press, release: attempt.release });
      const state = await stateOf(ctx, loginLink.parked);
      const detail = Object.assign({ aim: aim, point: retarget.point }, state);
      assert(attempt.label + ' opens nothing', state.opens === 0, detail);
      assert(attempt.label + ' does not arm the link', state.found && state.armed === null, state.armed);
      assert(attempt.label + ' leaves the href inert', state.href === '#preview-live-link'
        && state.resolved.indexOf(harness.origin) === 0, { href: state.href, resolved: state.resolved });
      assert(attempt.label + ' does not navigate away', state.unload === 0 && state.at === harness.origin + '/', detail);
      if (attempt.announces) {
        assert(attempt.label + ' explains which gesture works', state.statusHidden === false
          && hints(state, GESTURE_HINTS), state.status);
      }
    }

    // A synthetic middle-button press puts Chrome into autoscroll mode, so no auxclick is delivered to the page and the
    // outcome above is already proven by the inert href. The guard's own auxclick handler is exercised by dispatching
    // the event a real middle click would send.
    const middleHandler = await evaljs('(function(){var a=document.querySelector(' + JSON.stringify(selectorFor(loginLink.parked)) + ');'
      + 'var ev=new MouseEvent("auxclick",{bubbles:true,cancelable:true,button:1});a.dispatchEvent(ev);'
      + 'var s=document.querySelector(".preview-notice__status");'
      + 'return {defaultPrevented:ev.defaultPrevented, armed:a.getAttribute("data-preview-armed"),'
      + ' href:a.getAttribute("href"), status:s?s.textContent.replace(/\\s+/g," ").trim():null};})()');
    assert('the auxclick handler cancels a middle click and explains the rule',
      middleHandler.defaultPrevented === true && middleHandler.armed === null
      && middleHandler.href === '#preview-live-link' && hints(middleHandler, GESTURE_HINTS), middleHandler);

    // Drag the link toward the address bar area: dragstart is what a "open in new tab by dragging" gesture uses.
    const dragAim = await pointOver(ctx, selectorFor(loginLink.parked), loginLink.parked, 3);
    const dragPoint = dragAim.point;
    await gesture(ctx, dragPoint.x, dragPoint.y, {
      press: { button: 'left', clickCount: 1, buttons: 1 },
      move: { buttons: 1 }
    });
    await ctx.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dragPoint.x + 220, y: Math.max(dragPoint.y - 400, 8), buttons: 1 });
    await ctx.sleep(150);
    await ctx.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: dragPoint.x + 220, y: Math.max(dragPoint.y - 400, 8), button: 'left', buttons: 0 });
    const dragged = await stateOf(ctx, loginLink.parked);
    assert('dragging the link opens nothing', dragged.opens === 0 && dragged.unload === 0, dragged);
    assert('dragging the link does not arm it', dragged.armed === null, dragged.armed);

    const clipboard = await evaljs('(function(){var a=document.querySelector(' + JSON.stringify(selectorFor(loginLink.parked)) + ');'
      + 'return {href:a.getAttribute("href"), full:a.href, parked:a.getAttribute("data-preview-href")};})()');
    assert('the address a context menu or copy would hand over is not live', clipboard.full.indexOf(harness.origin) === 0
      && clipboard.href === '#preview-live-link', clipboard);

    // ---- 4. the intended two-click confirmation still works -------------------------------------
    const armAim = await pointOver(ctx, selectorFor(loginLink.parked), loginLink.parked, 3);
    await ctx.mouseClick(armAim.point.x, armAim.point.y);
    await ctx.sleep(200);
    const armed = await stateOf(ctx, loginLink.parked);
    const armedStyle = await evaljs('(function(){var a=document.querySelector(' + JSON.stringify(selectorFor(loginLink.parked)) + ');'
      + 'var cs=getComputedStyle(a);return {outline:cs.outlineStyle,cursor:cs.cursor};})()');
    assert('the first plain left click only arms the link', armed.armed === '1' && armed.opens === 0, armed);
    assert('the armed state is announced to assistive tech', armed.statusHidden === false
      && hints(armed, ARM_HINTS), armed.status);
    assert('the armed link looks different from an inert one', armedStyle.outline === 'solid' && armedStyle.cursor === 'pointer',
      armedStyle);
    await ctx.shot('02-preview-live-link-armed.png');

    const releaseAim = await pointOver(ctx, selectorFor(loginLink.parked), loginLink.parked, 3);
    await ctx.mouseClick(releaseAim.point.x, releaseAim.point.y);
    await ctx.sleep(250);
    const released = await stateOf(ctx, loginLink.parked);
    const openedList = await evaljs('window.__previewOpens');
    assert('the second plain left click opens the live site once', Array.isArray(openedList) && openedList.length === 1,
      openedList);
    const opened = openedList.length ? openedList[0] : {};
    assert('it opens the parked destination in a new tab with noopener', opened.url === loginLink.parked
      && opened.target === '_blank' && opened.features.indexOf('noopener') > -1 && opened.features.indexOf('noreferrer') > -1, opened);
    assert('the preview tab itself never leaves the preview', released.at === harness.origin + '/' && released.unload === 0, released);
    assert('the arm is spent after the release', released.armed === null, released.armed);

    // ---- 4b. the same confirmation governs an external (non-Zarbang) address ---------------------
    const extLink = tagged.ext[0];
    if (extLink) {
      const extBase = await evaljs('window.__previewOpens.length');
      const extAim = await pointOver(ctx, selectorFor(extLink.parked), extLink.parked, 4);
      assert('the external link is genuinely clickable at its centre',
        Boolean(extAim.point) && extAim.hit.anchor === extLink.parked, extAim.hit);
      await ctx.mouseClick(extAim.point.x, extAim.point.y);
      await ctx.sleep(200);
      const extArmed = await stateOf(ctx, extLink.parked);
      assert('the first click on an external link only arms it', extArmed.armed === '1' && extArmed.opens === extBase, extArmed);
      assert('the external confirmation names an outside site', extArmed.statusHidden === false
        && hints(extArmed, EXTERNAL_HINTS), extArmed.status);
      assert('the external link keeps its href inert while armed', extArmed.href === '#preview-live-link'
        && String(extArmed.resolved).indexOf(harness.origin) === 0, { href: extArmed.href, resolved: extArmed.resolved });
      const extMid = await pointOver(ctx, selectorFor(extLink.parked), extLink.parked, 3);
      await gesture(ctx, extMid.point.x, extMid.point.y, {
        press: { button: 'middle', clickCount: 1, buttons: 4 },
        release: { button: 'middle', clickCount: 1, buttons: 0 }
      });
      const extAfterMid = await stateOf(ctx, extLink.parked);
      assert('a middle click on an external link opens nothing', extAfterMid.opens === extBase && extAfterMid.unload === 0, extAfterMid);
      const extRelease = await pointOver(ctx, selectorFor(extLink.parked), extLink.parked, 3);
      await ctx.mouseClick(extRelease.point.x, extRelease.point.y);
      await ctx.sleep(250);
      const extOpens = await evaljs('window.__previewOpens');
      assert('the confirmed pair opens the external address once in a new tab',
        extOpens.length === extBase + 1 && extOpens[extBase].url === extLink.parked
        && extOpens[extBase].target === '_blank' && extOpens[extBase].features.indexOf('noopener') > -1,
        extOpens.slice(extBase));
      const stayed = await evaljs('(function(){return {at:location.href, unload:window.__previewUnload};})()');
      assert('the preview tab never leaves the preview for an external link',
        stayed.at === harness.origin + '/' && stayed.unload === 0, stayed);
      await ctx.shot('05-preview-external-link.png');
    } else {
      assert('an external link exists on the landing page', false, 'no data-preview-ext anchor was rendered');
    }

    // ---- 5. ordinary preview navigation stays single-click --------------------------------------
    const opensBeforeFragment = await evaljs('window.__previewOpens.length');
    const fragmentAim = await pointOver(ctx, 'a[href="#join"]', null);
    const fragmentPoint = fragmentAim.point;
    if (fragmentPoint) {
      await ctx.mouseClick(fragmentPoint.x, fragmentPoint.y);
      await ctx.sleep(250);
      const jumped = await evaljs('(function(){var s=document.querySelector(".preview-notice__status");'
        + 'return {hash:location.hash, opens:window.__previewOpens.length, statusHidden:s.hidden,'
        + ' armed:document.querySelectorAll("a[data-preview-armed]").length};})()');
      assert('a same-document preview link needs no confirmation', fragmentAim.hit.anchor === null
        && jumped.hash === '#join' && jumped.statusHidden === true && jumped.armed === 0,
        { hit: fragmentAim.hit, jumped });
      assert('preview navigation opened nothing extra', jumped.opens === opensBeforeFragment,
        { before: opensBeforeFragment, after: jumped.opens });
    } else {
      assert('a same-document preview link exists', false, 'the #join anchor was not found in the served document');
    }

    // ---- 6. nothing leaves the machine ----------------------------------------------------------
    const offHost = ctx.net.all().filter((entry) => entry.url.indexOf(harness.origin) !== 0);
    const offHostDelivered = offHost.filter((entry) => entry.status !== null && !entry.failed);
    assert('no off-loopback request ever completed', offHostDelivered.length === 0,
      { attempted: offHost.map((e) => ({ url: e.url, status: e.status, failed: e.failed || null })), delivered: offHostDelivered.length });
    assert('no request addressed a real Zarbang host', ctx.net.matching(/zarbang\.ir/).length === 0,
      ctx.net.matching(/zarbang\.ir/).map((e) => e.url));
    // The shipped landing markup carries the Enamad seal link and image. The preview removes both from the served
    // document, so the browser must never even try to load them — no blocked request, no warning, no wait.
    const seals = ctx.net.matching(/https?:\/\/trustseal\.enamad\.ir/);
    assert('the preview never attempts the Enamad seal request', seals.length === 0,
      seals.map((e) => ({ url: e.url, status: e.status, failed: e.failed || null })));
    const sealDom = await evaljs('(function(){return {html:document.body.innerHTML.indexOf("trustseal")>-1,'
      + ' sealImg:!!document.querySelector("img.zt__seal")};})()');
    assert('the seal element is absent from the rendered preview document', sealDom.html === false && sealDom.sealImg === false, sealDom);
    const sealFlags = ctx.net.matching(/\/api\/public\/enamad/);
    assert('the preview answers the seal flag from its own loopback data', sealFlags.length > 0
      && sealFlags.every((entry) => entry.url.indexOf(harness.origin) === 0 && entry.status === 200),
      sealFlags.map((e) => ({ url: e.url, status: e.status })));
    assert('the landing page sent no POST', ctx.net.posts().length === 0, ctx.net.posts().map((e) => e.method + ' ' + e.url));
    assert('no unexplained page errors', ctx.exceptions.length === 0 && ctx.consoleErrors.length === 0,
      { exceptions: ctx.exceptions, consoleErrors: ctx.consoleErrors });

    // ---- 7. no visitor heartbeat ----------------------------------------------------------------
    const stats = await evaljs('(function(){var w=document.querySelector(".visitor-stats");'
      + 'var cs=w?getComputedStyle(w):null;'
      + 'return {present:!!w, hidden:w?w.hidden:null, display:cs?cs.display:null,'
      + ' text:w?w.textContent.replace(/\\s+/g," ").trim().slice(0,60):null};})()');
    assert('the visitor widget is hidden in the preview', stats.present && stats.hidden === true && stats.display === 'none', stats);
    const statsBody = await (await realFetch(harness.origin + '/visitor-stats.js')).text();
    assert('the public stats path serves the preview stub, not the heartbeat', statsBody.indexOf('sendBeacon') === -1
      && statsBody.indexOf('fetch(') === -1 && statsBody.indexOf('setInterval') === -1, statsBody.slice(0, 80));
    assert('no heartbeat request was issued while the page ran',
      ctx.net.all().filter((entry) => entry.url.indexOf('visitor') > -1 && entry.url.indexOf('.js') === -1).length === 0,
      ctx.net.all().filter((entry) => entry.url.indexOf('visitor') > -1).map((e) => e.url));

    // ---- 8. the account preview is display-only -------------------------------------------------
    await ctx.navigate(harness.origin + '/account/?access=owner');
    await ctx.waitFor('!!document.querySelector("form")', 'account form');
    await ctx.sleep(400);
    const account = await evaljs('(function(){'
      + 'var controls=document.querySelectorAll("input, select, textarea, button");'
      + 'var enabled=[]; var kinds={};'
      + 'for(var i=0;i<controls.length;i++){var c=controls[i]; kinds[c.tagName.toLowerCase()]=(kinds[c.tagName.toLowerCase()]||0)+1;'
      + ' if(!c.disabled) enabled.push((c.id||c.className||c.tagName)+":"+c.type);}'
      + 'var email=document.getElementById("login-email");'
      + 'var r=email?email.getBoundingClientRect():{left:0,top:0,width:0,height:0};'
      + 'return {total:controls.length, kinds:kinds, enabled:enabled,'
      + ' emailDisabled: email?email.disabled:null, activeBefore:document.activeElement?document.activeElement.tagName:null,'
      + ' focusable:(function(){if(!email)return false;email.focus();return document.activeElement===email;})(),'
      + ' emailRect:{left:Math.round(r.left),top:Math.round(r.top),width:Math.round(r.width),height:Math.round(r.height)},'
      + ' forms:document.querySelectorAll("form").length, notice:!!document.getElementById("preview-notice-bar"),'
      + ' scripts:(function(){var out=[];var s=document.querySelectorAll("script[src]");'
      + '  for(var j=0;j<s.length;j++)out.push(s[j].getAttribute("src"));return out;})(),'
      + ' cssVar:getComputedStyle(document.documentElement).getPropertyValue("--account-bg").trim()};})()');

    assert('the account document carries the banner too', account.notice === true, account.notice);
    // The guard disables every control inside a form; the two header language buttons sit outside any form and are the
    // only controls left interactive, so the expectation is stated exactly rather than as "nothing is enabled".
    const onlyLangSwitch = account.enabled.length === 0
      || (account.enabled.length === 2 && account.enabled.every((entry) => entry.indexOf('lang-button:') === 0));
    assert('nothing but the language switcher is interactive', onlyLangSwitch,
      { total: account.total, kinds: account.kinds, enabled: account.enabled });
    assert('no account field can be typed into', account.emailDisabled === true
      && account.enabled.every((entry) => entry.indexOf('lang-button:') === 0),
      { emailDisabled: account.emailDisabled, enabled: account.enabled });
    assert('a disabled field cannot take focus', account.focusable === false, { focusable: account.focusable, active: account.activeBefore });

    const emailCentre = centre(account.emailRect);
    await ctx.mouseClick(emailCentre.x, emailCentre.y);
    await ctx.sleep(150);
    await ctx.send('Input.insertText', { text: 'owner@exam' });
    await ctx.sleep(150);
    await ctx.key('a', { code: 'KeyA', vk: 65 });
    const typed = await evaljs('(function(){var e=document.getElementById("login-email");'
      + 'return {value:e.value, active:document.activeElement===e, type:e.type};})()');
    assert('typing into the disabled email field changes nothing', typed.value === '' && typed.active === false, typed);

    const submitPoint = await rectOf(ctx, 'button[type="submit"]').then((r) => (r ? centre(r) : null));
    if (submitPoint) {
      await ctx.mouseClick(submitPoint.x, submitPoint.y);
      await ctx.sleep(300);
    }
    const afterSubmit = await evaljs('(function(){return {at:location.href, opens:window.__previewOpens.length};})()');
    assert('the disabled submit button posts nothing', afterSubmit.at === harness.origin + '/account/?access=owner'
      && afterSubmit.opens === 0, afterSubmit);
    const accountPosts = ctx.net.posts();
    assert('the account screens sent no request at all', accountPosts.length === 0,
      accountPosts.map((e) => e.method + ' ' + e.url));
    const servedAuthScript = await (await realFetch(harness.origin + '/account/auth.js')).text();
    const previewScript = await (await realFetch(harness.origin + '/account/preview-account.js')).text();
    assert('every account script path serves the preview stub, never the real code',
      servedAuthScript === previewScript && servedAuthScript.indexOf('disabled = true') > -1,
      { same: servedAuthScript === previewScript, head: servedAuthScript.slice(0, 60) });
    assert('the account scripts all resolve to the loopback harness',
      account.scripts.every((src) => src.indexOf('://') === -1 || src.indexOf(harness.origin) === 0), account.scripts);
    await ctx.shot('03-preview-account-disabled.png');

    // The one control left interactive must be provably display-only: switching the language re-paints the copy without
    // a request, a storage write or a navigation.
    const requestsBefore = ctx.net.all().length;
    const englishButton = await rectOf(ctx, 'button[data-account-lang="en"]');
    if (englishButton) {
      const englishPoint = centre(englishButton);
      await ctx.mouseClick(englishPoint.x, englishPoint.y);
      await ctx.sleep(400);
      const switched = await evaljs('(function(){var banner=document.querySelector("[data-preview-banner]");'
        + 'var email=document.getElementById("login-email");var heading=document.querySelector("h1");'
        + 'return {banner:banner?banner.textContent.slice(0,40):null, heading:heading?heading.textContent.trim().slice(0,40):null,'
        + ' emailDisabled:email?email.disabled:null, dir:document.documentElement.getAttribute("dir"),'
        + ' pressed:(function(){var out=[];var b=document.querySelectorAll("[data-account-lang]");'
        + '  for(var i=0;i<b.length;i++)out.push(b[i].getAttribute("data-account-lang")+":"+b[i].getAttribute("aria-pressed")+":"+b[i].disabled);'
        + '  return out;})(),'
        + ' local:window.localStorage.length, session:window.sessionStorage.length, cookie:document.cookie,'
        + ' at:location.href};})()');
      assert('the language switch re-paints the preview into English', String(switched.banner).indexOf('Read-only preview') === 0,
        { banner: switched.banner, heading: switched.heading });
      // The fixture copy used to be painted once at boot, which left the headings in the boot language after a switch.
      // The guard now re-renders the whole screen on the same language change the banner follows.
      assert('the heading switches with the banner instead of freezing in the boot language',
        switched.heading === 'Sign in to your account', { heading: switched.heading, dir: switched.dir });
      assert('switching language issues no request', ctx.net.all().length === requestsBefore,
        { before: requestsBefore, after: ctx.net.all().length, added: ctx.net.all().slice(requestsBefore).map((e) => e.url) });
      assert('switching language writes no storage or cookie', switched.local === 0 && switched.session === 0 && switched.cookie === '',
        { local: switched.local, session: switched.session, cookie: switched.cookie });
      assert('the fields stay disabled after a language switch', switched.emailDisabled === true, switched.emailDisabled);
      assert('the switch only rewrites the address, never the page', switched.at.indexOf(harness.origin + '/account') === 0
        && switched.at.indexOf('lang=en') > -1, switched.at);

      const faButton = await rectOf(ctx, 'button[data-account-lang="fa"]');
      if (faButton) {
        const faPoint = centre(faButton);
        await ctx.mouseClick(faPoint.x, faPoint.y);
        await ctx.sleep(400);
        const back = await evaljs('(function(){var banner=document.querySelector("[data-preview-banner]");'
          + 'var heading=document.querySelector("h1");'
          + 'return {banner:banner?banner.textContent.slice(0,40):null, heading:heading?heading.textContent.trim().slice(0,40):null,'
          + ' emailDisabled:(function(){var e=document.getElementById("login-email");return e?e.disabled:null;})(),'
          + ' at:location.href};})()');
        assert('switching back repaints both the banner and the heading in Persian',
          String(back.banner).indexOf('پیش‌نمایش فقط‌خواندنی') === 0 && back.heading === 'ورود به حساب کاربری', back);
        assert('the controls stay disabled across repeated switches', back.emailDisabled === true, back);
        assert('the return switch also issues no request', ctx.net.all().length === requestsBefore,
          { before: requestsBefore, after: ctx.net.all().length });
      }
    } else {
      assert('the language switcher exists on the account preview', false, 'no button[data-account-lang="en"] was found');
    }

    // ---- 9. negative postures at the HTTP layer, through the same harness ----------------------
    for (const mode of ['none', 'forged', 'expired', 'wrong-audience', 'guest']) {
      const response = await realFetch(harness.origin + '/?access=' + mode);
      const expected = mode === 'guest' ? 403 : mode === 'none' || mode === 'forged' || mode === 'expired' || mode === 'wrong-audience' ? 401 : 200;
      const body = await response.text();
      assert('a browser request with ' + mode + ' access is rejected', response.status === expected
        && body.indexOf('preview-notice-bar') === -1, { status: response.status, expected, head: body.slice(0, 60) });
    }
    const mobileDenied = await realFetch(harness.origin + '/account/?access=none');
    assert('the account preview is behind the same Access wall', mobileDenied.status === 401, mobileDenied.status);

    // ---- 10. mobile rendering -------------------------------------------------------------------
    await ctx.setViewport(390, 844, false, 1);
    await ctx.navigate(harness.origin + '/');
    await ctx.waitFor('!!document.getElementById("preview-notice-bar")', 'banner on mobile');
    await ctx.sleep(400);
    const mobile = await evaljs('(function(){var el=document.getElementById("preview-notice-bar");'
      + 'var r=el.getBoundingClientRect();var cs=getComputedStyle(el);'
      + 'var docW=document.documentElement.clientWidth;'
      + 'var wide=document.documentElement.scrollWidth>docW+2;'
      + 'return {top:Math.round(r.top),height:Math.round(r.height),width:Math.round(r.width),docWidth:docW,'
      + ' viewport:{w:window.innerWidth,h:window.innerHeight},position:cs.position,overflowX:wide,'
      + ' text:el.textContent.replace(/\\s+/g," ").slice(0,60)};})()');
    // clientWidth excludes the scrollbar, which is what the sticky bar can actually fill.
    assert('the banner is fully visible on a phone viewport', mobile.top === 0 && mobile.width === mobile.docWidth
      && mobile.height > 60 && mobile.position === 'sticky', mobile);
    assert('the labelled page does not scroll sideways', mobile.overflowX === false, mobile);
    await ctx.shot('04-preview-home-mobile.png');

    // ---- 11. the guard holds with JavaScript switched off ---------------------------------------
    // The banner and every client-side listener disappear here, so this load proves the served HTML itself carries no
    // followable off-preview address and no seal element.
    await ctx.send('Emulation.setScriptExecutionDisabled', { value: true });
    await ctx.setViewport(1440, 900, false, 1);
    await ctx.navigate(harness.origin + '/');
    await ctx.sleep(700);
    const noJs = await evaljs('(function(){'
      + 'var all=document.querySelectorAll("a[href]"); var off=[]; var parked=0; var inert=0;'
      + 'for(var i=0;i<all.length;i++){var a=all[i];'
      + ' if(a.getAttribute("data-preview-live-link")!==null){parked+=1;}'
      + ' if(a.getAttribute("href")==="#preview-live-link"){inert+=1;}'
      + ' if(a.hostname && a.hostname!==location.hostname){off.push({host:a.hostname, resolved:a.href});}}'
      + 'var imgs=[]; var list=document.querySelectorAll("img");'
      + 'for(var j=0;j<list.length;j++){if(list[j].hostname && list[j].hostname!==location.hostname){imgs.push(list[j].hostname);}}'
      + 'return {bar:!!document.getElementById("preview-notice-bar"), anchors:all.length, offsite:off, parked:parked,'
      + ' inert:inert, imgs:imgs, seal:document.body.innerHTML.indexOf("trustseal")>-1};})()');
    assert('page scripts really were disabled for this load', noJs.bar === false, noJs.bar);
    assert('the static document leaves no off-preview address to follow', noJs.offsite.length === 0, noJs.offsite);
    assert('the static document parks every outside address on the blocked target',
      noJs.parked >= 6 && noJs.inert >= noJs.parked, { parked: noJs.parked, inert: noJs.inert });
    assert('no cross-origin image is left in the static document', noJs.imgs.length === 0 && noJs.seal === false,
      { imgs: noJs.imgs, seal: noJs.seal });
    // Which third-party host the shipped page happens to link is not what this measures, so the anchor is read from the
    // served marking instead of naming a host: any parked external link proves the inert href holds.
    const noJsExt = await evaljs('(function(){var a=document.querySelector("a[data-preview-live-link][data-preview-ext]");'
      + 'return a?a.getAttribute("data-preview-href"):null;})()');
    const noJsAim = noJsExt ? await rectOf(ctx, selectorFor(noJsExt)) : null;
    if (noJsAim) {
      const aim = centre(noJsAim);
      await ctx.mouseClick(aim.x, aim.y);
      await ctx.sleep(500);
      const afterNoJs = await evaljs('(function(){return {at:location.href, hash:location.hash};})()');
      assert('a click with JavaScript off stays inside the preview',
        afterNoJs.hash === '#preview-live-link' && String(afterNoJs.at).indexOf(harness.origin + '/') === 0, afterNoJs);
    } else {
      assert('the guarded external link is present without JavaScript', false, 'the parked anchor was not found');
    }
    const noJsOffHost = ctx.net.all().filter((entry) => entry.url.indexOf(harness.origin) !== 0
      && entry.status !== null && !entry.failed);
    assert('nothing left the machine while JavaScript was off', noJsOffHost.length === 0,
      noJsOffHost.map((entry) => entry.url));
    await ctx.shot('06-preview-no-js.png');
    await ctx.send('Emulation.setScriptExecutionDisabled', { value: false });

    // ---- summary --------------------------------------------------------------------------------
    const served = harness.requests.reduce((all, entry) => {
      const key = entry.mode + ' ' + entry.status;
      all[key] = (all[key] || 0) + 1;
      return all;
    }, {});
    console.log('harness served ' + harness.requests.length + ' request(s): ' + JSON.stringify(served));
    console.log('JWKS lookups: ' + harness.jwksRequests.length + ' · refused egress: ' + harness.refusals.length);
    assert('the fake Access layer refused no unexpected egress', harness.refusals.length === 0, harness.refusals);
    // Only the owner posture is expected to succeed; the negative postures are probed deliberately below.
    const misses = harness.requests.filter((entry) => entry.mode === 'owner' && entry.status !== 200
      && entry.status !== 304 && entry.path !== '/favicon.ico');
    const failures = harness.requests.filter((entry) => entry.status >= 500);
    assert('the preview answered every browser request from the bundle or preview data',
      misses.length === 0 && failures.length === 0, { misses, failures });
  } finally {
    await harness.stop();
  }

  mkdirSync(dirname(NOTE_PATH), { recursive: true });
  // A previous run's notes are review evidence, so they are never overwritten: a stamped file is written alongside.
  const notePath = existsSync(NOTE_PATH)
    ? join(dirname(NOTE_PATH), 'RESULTS-' + new Date().toISOString().replace(/[:.]/g, '-') + '.md')
    : NOTE_PATH;
  writeFileSync(notePath, '# Owner preview browser verification ' + new Date().toISOString() + '\n\n'
    + '| check | result |\n| --- | --- |\n'
    + results.map((row) => '| ' + row.name + ' | ' + (row.pass ? 'pass' : 'FAIL') + ' |').join('\n') + '\n\n'
    + 'Harness: scripts/preview-local.mjs with scripts/lib/fake-access.mjs (test tooling only).\n'
    + 'Requests served: ' + harness.requests.length + ' · refused egress: ' + harness.refusals.length + '\n',
    { encoding: 'utf8' });
  console.log('notes:', notePath);
}
