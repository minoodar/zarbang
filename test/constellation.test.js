import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// The constellation system is the only thing standing between the published page and the blueprint design, and it is
// loaded by both public documents. These checks hold it to the rules the rest of the site is already held to: shipped
// as external files with no third-party animation library, no inline style or script anywhere, every morph container
// carrying its own corner nodes, the brand matrix byte-identical between the two documents, and the whole page
// resolving to its FINAL appearance when the script never runs. The engine is then executed against a DOM stub, the
// same way site.js is, so "it degrades to the published design" is an observed result rather than a claim.
// Local evidence only: nothing here reaches a deployed origin.

import { PAGES_FILES } from '../scripts/build-pages.mjs';

const read = (file) => readFile(new URL('../' + file, import.meta.url), 'utf8');
const sheet = await read('constellation.css');
const engine = await read('constellation.js');
const page = await read('index.html');
const notice = await read('coming-soon.html');
const loader = await read('logo-dots.css');
const script = await read('site.js');

const ANCHOR = '<span class="constellation-anchor %s" aria-hidden="true"></span>';
const FOUR_CORNERS = ['tl', 'tr', 'bl', 'br'].map((c) => ANCHOR.replace('%s', c)).join('');

/* ---------- the shipping contract ---------- */

test('the constellation files are public bundle members and carry no external dependency', () => {
  for (const file of ['constellation.css', 'constellation.js']) {
    assert.equal(PAGES_FILES.includes(file), true, file + ' must ship inside the Pages allowlist');
    assert.equal(PAGES_FILES.filter((entry) => entry === file).length, 1, file + ' must be listed once');
  }
  const source = sheet + engine;
  for (const forbidden of ['http://', 'https://', '//cdn', 'unpkg', 'jsdelivr', 'googleapis', 'esm.sh']) {
    assert.equal(source.includes(forbidden), false, 'the shared layer must not reach a remote host: ' + forbidden);
  }
  for (const library of ['gsap', 'anime.js', 'three.min', 'THREE', 'velocity', 'mo.js', 'lottie', 'import ', 'require(']) {
    assert.equal(engine.includes(library), false, 'no animation library or module loader may be pulled in: ' + library);
  }
  assert.equal(/\bfrom ['"]/.test(engine), false, 'the engine is a plain script, not a module graph');
});

test('both documents load the shared layer from the bundle and keep it out of the markup', () => {
  for (const html of [page, notice]) {
    assert.match(html, /<link rel="stylesheet" href="\/?constellation\.css\?c1=1">/, 'the sheet must load last so it wins the cascade');
    assert.match(html, /<script src="\/?constellation\.js\?c1=1" defer><\/script>/, 'the engine must be deferred, never blocking');
    assert.equal(/<script(?![^>]*\bsrc=)|<style/.test(html), false, 'the strict CSP has no room for inline style or script');
    assert.equal(/\son(?:click|change|input|submit|load)=/.test(html), false, 'handlers are attached by the engine, not by markup');
    assert.equal(html.includes('morph-dock'), false, 'the choreography inspector is created by script only under ?debug=1');
  }
  assert.equal(page.indexOf('constellation.css') < page.indexOf('</head>'), true, 'the sheet is a head resource');
});

test('the travelling gold light is notice-only and reduced motion stops its orbit', () => {
  assert.match(notice, /<body class="is-coming-soon"/, 'the notice carries the scope for its new light');
  assert.doesNotMatch(page, /\bis-coming-soon\b/, 'the public landing page does not opt into notice styling');
  assert.match(sheet, /\.is-coming-soon \.logo-orbit-ring:not\(\.logo-orbit-ring--outer\)::before/,
    'the short light trail is scoped to the Coming Soon inner orbit');
  assert.match(sheet, /\.is-coming-soon \.logo-orbit-ring:not\(\.logo-orbit-ring--outer\)::after/,
    'the warm highlight is scoped to the same notice-only orbit');
  const reduced = sheet.match(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\n\}/)[0];
  assert.match(reduced, /\.logo-orbit-ring \{ animation: none; \}/,
    'the existing reduced-motion rule parks both orbit guides, including the new trail');
});

test('the brand matrix is one mark shared by both documents and stays gold-dominant', () => {
  const svg = page.split('\n').find((line) => line.startsWith('<svg class="landing__logo"'));
  assert.ok(svg, 'index.html must carry the dotted emblem');
  assert.equal(notice.includes(svg), true, 'the notice must reuse the published emblem byte for byte, not a redrawn one');
  assert.equal((svg.match(/<circle/g) || []).length, 2265, 'the emblem is the measured 2,265-dot matrix');
  // The recolour is presentation only: the geometry the CSS selects against must not have moved.
  assert.match(svg, /viewBox="-26 -4 404 376"/, 'the emblem proportions are the published ones');
  assert.equal((svg.match(/class="w"/g) || []).length, 1901, 'the field dot count is unchanged');
  assert.equal((svg.match(/class="g"/g) || []).length, 364, 'the motif dot count is unchanged');
  assert.match(loader, /\.landing__logo \.w \{ fill: var\(--logo-gold\)/, 'the field is brand gold, not white');
  assert.match(loader, /\.landing__logo \.g \{ fill: var\(--logo-gold-lit\)/, 'the motif is lifted gold, not white');
  assert.match(loader, /--logo-gold: #d8b878;/, 'the established Zarbang gold is the primary logo colour');
  assert.equal(/\.landing__logo [^{]*\{[^}]*#f3f4f6/.test(loader), false, 'no logo rule may fall back to the cool white');
  // Gold must dominate the mark: only the rare nth-of-type speck is cool.
  const cool = (loader.match(/--logo-silver/g) || []).length;
  assert.equal(cool, 2, 'silver is declared once and applied once, as the accent only');
  assert.match(loader, /\.landing__logo \.w:nth-of-type\(29n\+11\) \{ fill: var\(--logo-silver\); \}/,
    'the cool speck is a sparse nth-of-type rule, so at most 1 in 29 field dots stays silver');
  assert.match(loader, /\.landing__logo \.w:nth-of-type\(7n\+3\) \{ fill: var\(--logo-gold-deep\); \}/,
    'a deeper gold dithers the field so the mark does not read flat');
  assert.equal(/\.standalone \.landing__logo[^}]*filter:/.test(sheet), false,
    'the notice inherits the shared glow from logo-dots.css instead of restating a weaker one');
  assert.match(sheet, /--dot-white: #f3f4f6;/, 'the field and anchors keep their cool token, independent of the mark');
  assert.match(sheet, /--dot-gold: #d8b878;/);
  assert.match(sheet, /--bg-obsidian: #101318;/);
  assert.match(sheet, /--ease-morph: cubic-bezier\(0\.16, 1, 0\.3, 1\)/, 'the spring-ease curve the blueprint names');
  assert.match(sheet, /--bg-surface: rgba\(20, 25, 34, 0\.72\)/, 'frosted-obsidian material');
  assert.match(sheet, /backdrop-filter: blur\(14px\)/);
  assert.match(sheet, /--mesh-gold: rgba\(216, 184, 120, 0\.34\)/, 'the gold vector line between surveyed stars');
});

/* ---------- the markup contract ---------- */

test('every morph container carries its four corner anchors', () => {
  const documents = { 'index.html': page, 'coming-soon.html': notice };
  for (const [label, html] of Object.entries(documents)) {
    const total = (html.match(/data-morph-node="/g) || []).length;
    assert.ok(total >= 5, label + ' must stage several containers, saw ' + total);
    const paired = new RegExp('data-morph-node="[^"]*"[^>]*>' + FOUR_CORNERS.replace(/[.*+?^${}()|[\]\\]/g, (c) => '\\' + c), 'g');
    assert.equal((html.match(paired) || []).length, total,
      label + ': each [data-morph-node] must open with its four corner nodes, or the mesh has nowhere to land');
  }
  assert.equal((page.match(/data-morph-node="/g) || []).length, 10,
    'ten containers ship staged: the hero, the three headings, the entry form, the four steps and the footer');
  for (const key of ['hero', 'products-heading', 'join-heading', 'join-form', 'how-heading', 'step-01', 'step-04', 'footer']) {
    assert.match(page, new RegExp('data-morph-node="' + key + '"'), 'the published page must stage ' + key);
  }
  assert.match(notice, /data-morph-node="hero"/, 'the notice heading block is the first vessel');
  assert.equal((notice.match(/data-morph-node="/g) || []).length, 7, 'hero, three notes, status, links and footer');
  assert.match(script, /data-morph-node="vessel-'/, 'the catalog cards are morph nodes too');
  assert.match(script, /data-morph-node="detail-'/, 'the opened object panel is a morph node');
});

test('the rendered cards and the notice offer no commerce affordance', () => {
  const rendered = script.match(/return '<article class="object-card"[^;]*;/)[0];
  assert.ok(rendered, 'the card template must exist');
  assert.match(rendered, /class="object-card" data-morph-node="vessel-/, 'the vessel keeps its published class');
  for (const forbidden of ['auctions.json', 'Toman', 'countdown', 'merchant', 'basePrice']) {
    assert.equal(notice.toLowerCase().includes(forbidden.toLowerCase()), false, 'no ' + forbidden + ' in the closed view');
  }
});

test('the viewport layers cannot intercept input and never reach the trust seal', () => {
  for (const html of [page, notice]) {
    const canvases = html.match(/<canvas id="constellation-canvas" aria-hidden="true"><\/canvas>/g) || [];
    assert.equal(canvases.length, 1, 'exactly one decorative canvas per document');
    assert.equal(html.indexOf('constellation-canvas') > html.indexOf('<body'), true, 'the field is a body-level layer');
    assert.equal(html.indexOf('constellation-canvas') < html.indexOf('<main'), true, 'it paints behind the content');
    assert.equal(html.includes('ambient-nebula'), true, 'the nebula glow rides along');
  }
  const canvasRule = sheet.match(/#constellation-canvas \{[^}]*\}/)[0];
  assert.match(canvasRule, /position: fixed/);
  assert.match(canvasRule, /pointer-events: none/, 'a fixed canvas must never swallow a click');
  assert.match(sheet.match(/\.ambient-nebula \{[^}]*\}/)[0], /pointer-events: none/);
  assert.match(sheet, /main,\n\.site-footer \{[^}]*z-index: 1/, 'content is lifted above the field');
  assert.equal(sheet.includes('.zt'), false, 'the Enamad seal is untouched by the shared layer');
  assert.equal(/\bbody\s*\{[^}]*transform/.test(sheet), false, 'no transform on <body>: the seal needs a clean ancestor');
});

/* ---------- the degrade contract ---------- */

test('the final appearance is the default, so a page without scripting is complete', () => {
  const base = sheet.match(/\n\[data-morph-node\] \{[^}]*\}/)[0];
  assert.equal(/^\s+opacity:/m.test(base), false, 'the un-staged node must keep full opacity');
  assert.equal(/^\s+transform:/m.test(base), false, 'the un-staged node must not be moved');
  assert.match(base, /position: relative/, 'the corners need the container as their containing block');
  assert.match(sheet, /\[data-morph-node\]\[data-morph-state="scatter"\]/, 'stage one is written out, not inherited');
  assert.match(sheet, /\[data-morph-node\]\[data-morph-state="blueprint"\] \{[^}]*border-style: dashed/);
  assert.match(sheet, /\[data-morph-node\]\[data-morph-state="material"\] \{\n  opacity: 1;/);
  assert.match(sheet, /@supports not \(\(backdrop-filter: blur\(1px\)\) or \(-webkit-backdrop-filter: blur\(1px\)\)\)/,
    'older Chromium gets an opaque panel instead of a transparent unblurred one');
  const reduced = sheet.match(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\n\}/)[0];
  assert.match(reduced, /\[data-morph-node\]\[data-morph-state="scatter"\],[\s\S]*opacity: 1;/, 'reduced motion parks every node in the material look');
  assert.match(reduced, /pointer-events: auto/, 'reduced motion must never leave a container unclickable');
  assert.match(reduced, /\.logo-orbit-ring \{ animation: none; \}/);
  const phone = sheet.match(/@media \(max-width: 760px\) \{[\s\S]*?\n\}/)[0];
  assert.match(phone, /\.object-grid \{ grid-template-columns: 1fr; \}/, 'the orbital grid collapses to one column below 760px');
  assert.match(phone, /\.standalone \.coming-soon__notes \{ grid-template-columns: 1fr; \}/, 'the notice notes collapse too');
});

test('the notice is a complete document before any script runs', () => {
  for (const text of [
    'مجموعه‌ای آرام در حال آماده‌سازی است',
    'مجموعه‌ای گزیده از اشیا، نه یک بازارگاه باز.',
    'مزایده‌های مشارکتی بر اساس قوانین منتشرشده برگزار می‌شوند.',
    'هیچ چیزی تا تکمیل جزئیاتش فهرست نمی‌شود.',
    'ثبت‌نام، حساب‌های کاربری و پرداخت‌ها هنوز باز نشده‌اند.',
    'نمایش ویژه مدیر',
    'قوانین و شرایط'
  ]) {
    assert.equal(notice.includes(text), true, 'the served bytes must carry: ' + text);
  }
  assert.match(notice, /<p class="coming-soon__status" role="status"/, 'the live region is markup, not script output');
  assert.match(notice, /<a class="skip-link" href="#main">/, 'the skip link precedes the field layers');
  assert.match(notice, /<h1 id="coming-soon-title"[^>]*>/, 'one h1');
  assert.equal((notice.match(/<h1/g) || []).length, 1, 'the notice stays a single-heading document');
  assert.equal(/document\.write|innerHTML\s*=/.test(engine), false, 'the engine must not be what puts words on the page');
});

/* ---------- executing the engine ---------- */

class StubElement {
  constructor(tag, classes = [], attributes = {}) {
    this.tagName = tag.toUpperCase();
    this.classes = new Set(classes);
    this.attributes = new Map(Object.entries(attributes));
    this.children = [];
    this.parentElement = null;
    this.listeners = new Map();
    this.attrWrites = [];
    this.rect = { left: 40, top: 60, right: 640, bottom: 360, width: 600, height: 300 };
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  setAttribute(name, value) {
    this.attrWrites.push(name + '=' + value);
    this.attributes.set(name, String(value));
  }

  get classList() {
    const self = this;
    return {
      add(name) { self.classes.add(name); },
      remove(name) { self.classes.delete(name); },
      contains(name) { return self.classes.has(name); },
      toggle(name, on) { if (on) self.classes.add(name); else self.classes.delete(name); }
    };
  }

  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }

  fire(type, event = {}) {
    for (const handler of this.listeners.get(type) || []) handler(event);
  }

  descendants() {
    const out = [];
    for (const child of this.children) {
      out.push(child, ...child.descendants());
    }
    return out;
  }

  contains(other) {
    let node = other;
    while (node) {
      if (node === this) return true;
      node = node.parentElement;
    }
    return false;
  }

  matchesSelector(selector) {
    if (selector === '[data-morph-node]') return this.attributes.has('data-morph-node');
    if (selector === '[data-set-stage]') return this.attributes.has('data-set-stage');
    if (selector === 'circle') return this.tagName === 'CIRCLE';
    if (selector === '.landing') return this.classes.has('landing');
    if (selector === '.landing__logo') return this.classes.has('landing__logo');
    if (selector === 'main.standalone') return this.tagName === 'MAIN' && this.classes.has('standalone');
    throw new Error('the stub was asked about a selector it does not answer: ' + selector);
  }

  querySelectorAll(selector) {
    return this.descendants().filter((node) => node.matchesSelector(selector));
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  getBoundingClientRect() {
    return this.rect;
  }
}

function stubCanvas() {
  const calls = { arcs: 0, strokes: 0, fills: 0, clears: 0 };
  const ctx = {
    setTransform() {}, clearRect() { calls.clears += 1; }, save() {}, restore() {},
    beginPath() {}, arc() { calls.arcs += 1; }, stroke() { calls.strokes += 1; }, fill() { calls.fills += 1; },
    moveTo() {}, lineTo() {}, setLineDash() {},
    fillStyle: '', strokeStyle: '', lineWidth: 0
  };
  const canvas = new StubElement('canvas', [], { id: 'constellation-canvas' });
  canvas.getContext = () => ctx;
  return { canvas, ctx, calls };
}

function runEngine({ standalone = false, reduced = false, nodes = 3, withObserver = false, boxZero = false } = {}) {
  const { canvas, calls } = stubCanvas();
  if (boxZero) canvas.rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  const body = new StubElement('body', ['site-body']);
  const html = new StubElement('html');
  const main = new StubElement('main', standalone ? ['standalone'] : []);
  const morphs = [];
  for (let i = 0; i < nodes; i += 1) {
    morphs.push(new StubElement('div', [], { 'data-morph-node': 'node-' + i }));
  }
  const svg = new StubElement('svg', ['landing__logo']);
  svg.appendChild(new StubElement('circle', [], { cx: '180', cy: '170', r: '1.5' }));
  svg.appendChild(new StubElement('circle', [], { cx: '374', cy: '308', r: '1.2' }));
  const trigger = new StubElement('div', [], { id: 'logo-trigger' });
  trigger.appendChild(svg);
  for (const node of morphs) main.appendChild(node);
  main.appendChild(trigger);
  body.appendChild(canvas);
  body.appendChild(main);

  const frames = [];
  const sandbox = {
    document: {
      readyState: 'complete',
      hidden: false,
      body,
      documentElement: html,
      getElementById: (id) => (id === 'constellation-canvas' ? canvas : id === 'logo-trigger' ? trigger : null),
      querySelector: (selector) => body.querySelector(selector),
      querySelectorAll: (selector) => body.querySelectorAll(selector),
      createElement: (tag) => new StubElement(tag),
      addEventListener() {}
    },
    window: {
      innerWidth: 1280,
      innerHeight: 900,
      devicePixelRatio: 2,
      location: { search: '' },
      addEventListener() {},
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      matchMedia: (query) => ({ matches: reduced && query.includes('reduced-motion'), addEventListener() {} })
    },
    IntersectionObserver: withObserver
      ? class { observe() {} unobserve() {} }
      : undefined,
    MutationObserver: undefined,
    // Only the first request is played back: the engine asks for the next frame from inside its own frame, so
    // executing every one of them would never return. One executed frame is enough to see whether it really draws.
    requestAnimationFrame: (fn) => {
      frames.push(fn);
      if (frames.length === 1) fn(16);
      return frames.length;
    },
    cancelAnimationFrame() {},
    performance: { now: () => 1000 },
    URLSearchParams,
    setTimeout,
    clearTimeout,
    Math,
    Number,
    String,
    Map,
    Set,
    Array,
    Object,
    Error
  };
  sandbox.document.defaultView = sandbox.window;
  vm.runInNewContext(engine, sandbox);
  const states = () => morphs.map((node) => node.getAttribute('data-morph-state'));
  return { body, html, main, canvas, morphs, svg, trigger, calls, frames, states, api: sandbox.window.ZarbangConstellation,
    windowHasI18n: sandbox.window.ZarbangI18n !== undefined || sandbox.window.ZARBANG_API_BASE !== undefined };
}

test('the engine boots against a DOM, stages every node and answers the inspector API', () => {
  const seen = runEngine();
  assert.ok(seen.api, 'the engine must publish its debug surface');
  assert.equal(seen.api.particleCount, 240, 'the field is the blueprint pool of 240 stars');
  assert.equal(seen.states().every((state) => state === 'scatter'), true, 'boot must push nodes to stage one');
  assert.equal(seen.body.getAttribute('data-stage'), 'scatter');
  assert.ok(seen.frames.length >= 1, 'the field must ask for a frame');
  assert.ok(seen.calls.arcs > 0 && seen.calls.fills > 0, 'the still frame must actually draw');
  assert.equal(seen.canvas.width, 1200, 'the backing store is the measured box at device scale, not window.innerWidth');
  assert.equal(seen.canvas.height, 600);
  // Chrome noticed boot writing data-morph-state twice per container; the second write is pure layout churn.
  assert.deepEqual(seen.morphs.map((node) => node.attrWrites.filter((w) => w.startsWith('data-morph-state'))
    .map((w) => w.split('=')[1])), [['scatter'], ['scatter'], ['scatter']], 'boot stages each container exactly once');

  const hidden = runEngine({ boxZero: true });
  assert.equal(hidden.canvas.width, 2560, 'a canvas with no box yet falls back to the viewport, never to a zero field');
  assert.equal(hidden.canvas.height, 1800);

  seen.api.setStage('blueprint');
  assert.equal(seen.states().every((state) => state === 'blueprint'), true);
  assert.equal(seen.body.getAttribute('data-stage'), 'blueprint');
  assert.equal(seen.html.querySelectorAll('[data-set-stage]').length, 0, 'no inspector exists without ?debug=1');

  seen.api.setStage('material');
  assert.equal(seen.states().every((state) => state === 'material'), true, 'stage three is the resting state');
});

test('reduced motion skips the choreography and renders one settled frame', () => {
  const seen = runEngine({ reduced: true, nodes: 4 });
  assert.equal(seen.api.reduced(), true);
  assert.equal(seen.states().every((state) => state === 'material'), true, 'the containers start and stay in material');
  assert.equal(seen.body.getAttribute('data-stage'), 'material');
  assert.equal(seen.frames.length, 0, 'no animation frame may be requested');
  assert.ok(seen.calls.clears >= 1 && seen.calls.fills >= 1, 'the field is still drawn, once, as a still frame');
});

test('the standalone notice runs the global choreography on its own nodes', async () => {
  const seen = runEngine({ standalone: true, nodes: 7 });
  assert.equal(seen.states().every((state) => state === 'scatter'), true);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(seen.states().every((state) => state === 'blueprint'), true, 'the survey stage arrives at about 950ms');
  await new Promise((resolve) => setTimeout(resolve, 1400));
  assert.equal(seen.states().every((state) => state === 'material'), true, 'and crystallises by about 2350ms');
});

test('the brand mark ripples through corner-distance bands instead of thousands of timers', () => {
  const seen = runEngine();
  const dots = seen.svg.children;
  seen.trigger.fire('click');
  assert.equal(seen.svg.classes.has('is-rippling'), true, 'one class on the svg drives the wave');
  assert.equal(dots[0].getAttribute('data-ripple'), '0', 'the centre dot leads');
  assert.equal(Number(dots[1].getAttribute('data-ripple')) > 0, true, 'the far dot trails behind it');
  assert.equal(/\.style\.|setAttribute\((['"])style\1/.test(engine), false,
    'the engine writes classes and data only, so a strict style-src CSP is never in the way');
});

// Measured on the published origin: when one deferred script stalls, every deferred script behind it is never
// executed and the page loses the whole visual layer. The tag order below is the guard, so it is asserted on the
// shipped bytes rather than left to whoever edits the head next. The reorder is only correct because the engine and
// the two content scripts share no global in either direction, which the next test pins as behaviour.
test('the engine is requested ahead of i18n.js in every published copy of both documents', async () => {
  const copies = [['index.html', page], ['docs/index.html', await read('docs/index.html')],
    ['coming-soon.html', notice], ['docs/coming-soon.html', await read('docs/coming-soon.html')]];
  const at = (html, file) => html.search(new RegExp('<script src="/?' + file.replace('.', '\\.') + '\\?[^"]*" defer>'));
  for (const [name, html] of copies) {
    const apiConfig = at(html, 'api-config.js');
    const engineAt = at(html, 'constellation.js');
    const i18nAt = at(html, 'i18n.js');
    assert.notEqual(engineAt, -1, name + ' must load the engine');
    assert.ok(apiConfig !== -1 && apiConfig < engineAt, name + ': api-config.js stays first, it is the one-line base URL the other scripts read');
    assert.ok(i18nAt !== -1 && engineAt < i18nAt, name + ': a stalled i18n.js must not be able to hold the engine behind it');
    if (!name.startsWith('index')) continue;
    const siteAt = at(html, 'site.js');
    const statsAt = at(html, 'visitor-stats.js');
    assert.ok(engineAt < siteAt && engineAt < statsAt, name + ': the engine leads site.js and visitor-stats.js too');
    assert.ok(i18nAt < siteAt, name + ': site.js reads window.ZarbangI18n while it executes, so i18n.js keeps its place ahead of it');
  }
});

test('the engine runs against a page where api-config.js and i18n.js never arrived', async () => {
  const seen = runEngine({ standalone: true, nodes: 5 });
  assert.equal(seen.windowHasI18n, false, 'the harness defines neither window.ZARBANG_API_BASE nor window.ZarbangI18n');
  assert.ok(seen.api, 'the engine boots on its own');
  assert.equal(seen.api.particleCount, 240, 'the star field is built without any content script');
  assert.equal(seen.states().every((state) => state === 'scatter'), true);
  assert.ok(seen.calls.arcs > 0 && seen.calls.fills > 0, 'and it draws');
});
