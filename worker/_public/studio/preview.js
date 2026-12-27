/* The studio preview document (Phase D). This script runs inside the protected preview page, not inside the panel:
   the panel is a Persian RTL application with its own stylesheet, and rendering a public page inside it would preview
   the panel's CSS instead of the site's. So the panel embeds this document, and the two speak over postMessage.

   What it does:
   1. Reads the page document from /api/admin/studio/*, which answers with the same projection the public route uses.
   2. Renders it with the shared renderer and the shared block stylesheet, which is what makes the preview honest.
   3. Reports which block the owner clicked, and highlights which block the panel selected. Double-clicking a text
      field edits it in place and hands the new text to the panel, which decides what the document becomes. This
      document never stores, never publishes, and never treats its own DOM as the copy of record.

   It is reachable only with a live admin session (the route checks it before a byte is served), it is never cacheable,
   and it is never framed by another origin. */
(function () {
  'use strict';

  var LANGUAGES = ['fa', 'en'];
  // The same ceiling the API validator applies to a stored document. Enforcing it here as well means a document the
  // panel has not yet saved cannot make the frame draw more blocks than the server would ever accept.
  var MAX_BLOCKS = 40;
  var STATUS = document.getElementById('zb-status');
  var ROOT = document.getElementById('zb-root');
  var params = new URLSearchParams(window.location.search);
  var selectedId = null;
  var editing = null;
  var lastWorks = [];
  // Slugs the server has already been asked about for this draft. A work that came back absent is not asked for again
  // on every keystroke; a frame reload clears the record so a newly public work can appear.
  var probedWorks = {};
  // The connected shelves of the last server read, keyed by group slug. Same lifetime as lastWorks: it is the copy the
  // page itself was served with, and an unsaved block asks for what is missing from it.
  var lastGroupWorks = {};
  var probedGroups = {};

  function language() {
    var value = params.get('lang');
    return LANGUAGES.indexOf(value) !== -1 ? value : 'fa';
  }

  function setStatus(message, isError) {
    if (!message) {
      STATUS.hidden = true;
      return;
    }
    STATUS.hidden = false;
    STATUS.textContent = message;
    STATUS.className = 'zb-status' + (isError ? ' zb-status--error' : '');
  }

  // Only the panel, on this exact origin, may drive the preview. A message from anywhere else is ignored rather than
  // trusted, so an embedded frame can be told what to highlight by its own host and nobody else.
  function hostOrigin() { return window.location.origin; }

  function send(payload) {
    if (window.parent === window) return;
    window.parent.postMessage(payload, hostOrigin());
  }

  function routes() {
    var path = window.location.pathname;
    if (/^\/studio\/preview\/showcase\/?$/.test(path)) return { mode: 'showcase' };
    var artwork = /^\/studio\/preview\/artwork\/([a-z0-9][a-z0-9-]{0,79})\/?$/.exec(path);
    if (artwork) return { mode: 'artwork', slug: artwork[1] };
    var page = /^\/studio\/preview\/([A-Za-z0-9_-]{1,80})\/?$/.exec(path);
    if (page) {
      return { mode: 'page', id: page[1], slot: params.get('slot') === 'published' ? 'published' : 'draft' };
    }
    return null;
  }

  function context() {
    return {
      lang: language(),
      editing: true,
      works: [],
      groupWorks: lastGroupWorks,
      formatPrice: function (amount) {
        var digits = new Intl.NumberFormat(language() === 'fa' ? 'fa-IR' : 'en-IR').format(Number(amount) || 0);
        return digits + ' تومان';
      }
    };
  }

  function mount(node, label) {
    // A repaint replaces every node, so an edit in flight belongs to markup that no longer exists. The panel's working
    // copy is the single source of truth: whatever it just handed over is what the frame shows.
    editing = null;
    while (ROOT.firstChild) ROOT.removeChild(ROOT.firstChild);
    ROOT.appendChild(node);
    setStatus(label || '');
    bindSelection();
    applySelection();
  }

  function bindSelection() {
    var blocks = ROOT.querySelectorAll('[data-block-id]');
    Array.prototype.forEach.call(blocks, function (block) {
      block.addEventListener('click', function (event) {
        var target = event.target;
        // A link inside a block is the owner testing navigation, not a request to select the block, so an anchor click
        // is left alone. Everything else selects, and selection never follows the link.
        while (target && target !== block) {
          if (target.tagName === 'A') return;
          target = target.parentNode;
        }
        event.preventDefault();
        select(block.getAttribute('data-block-id'), true);
      });
      // Double-click on a field the renderer named starts direct editing. Only a `[data-field]` node is editable, and
      // the field name always comes from the rendered document, so a click can never address a property the schema
      // does not have for this block type.
      block.addEventListener('dblclick', function (event) {
        var node = event.target.closest ? event.target.closest('[data-field]') : null;
        if (!node || !block.contains(node)) return;
        event.preventDefault();
        startEdit(block.getAttribute('data-block-id'), node);
      });
    });
  }

  // In-place text editing. Nothing here saves or publishes: the edited text is handed to the panel, which applies it to
  // the working copy exactly as the inspector would, marks the page unsaved, and repaints the frame from the document.
  // The one-way path is what keeps a preview edit and a field edit from becoming two sources of truth.
  function startEdit(blockId, node) {
    if (editing) stopEdit(true);
    editing = {
      node: node, blockId: blockId, field: node.getAttribute('data-field'), before: node.textContent
    };
    node.setAttribute('contenteditable', 'plaintext-only');
    if (node.contentEditable !== 'plaintext-only') node.setAttribute('contenteditable', 'true');
    node.setAttribute('data-studio-editing', 'true');
    node.addEventListener('keydown', onEditKey);
    node.addEventListener('blur', onEditBlur);
    node.focus();
    // The frame shows one language, and a double-click edits that side of the pair. Naming it in the hint is what stops
    // an owner from typing English into a Persian field because the box they clicked happened to hold Persian fallback.
    setStatus('ویرایش ' + (language() === 'en' ? 'انگلیسی' : 'فارسی') + ' در پیش‌نمایش — Enter ثبت، Esc بازگشت. هنوز ذخیره نشده است.', false);
  }

  function onEditKey(event) {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); stopEdit(true); }
    else if (event.key === 'Escape') { event.preventDefault(); stopEdit(false); }
  }

  function onEditBlur() { stopEdit(true); }

  function stopEdit(commit) {
    if (!editing) return;
    var current = editing;
    editing = null;
    current.node.removeEventListener('keydown', onEditKey);
    current.node.removeEventListener('blur', onEditBlur);
    current.node.removeAttribute('contenteditable');
    current.node.removeAttribute('data-studio-editing');
    if (!commit) { current.node.textContent = current.before; return; }
    var text = String(current.node.textContent || '').replace(/\u00a0/g, ' ').trim();
    if (text === current.before) return;
    send({ type: 'zarbang-studio:edit', blockId: current.blockId, field: current.field, lang: language(), text: text });
  }

  function select(blockId, announce) {
    selectedId = blockId;
    if (announce) send({ type: 'zarbang-studio:select', blockId: blockId });
    applySelection();
  }

  function applySelection() {
    var nodes = ROOT.querySelectorAll('[data-block-id]');
    Array.prototype.forEach.call(nodes, function (node) {
      if (node.getAttribute('data-block-id') === selectedId) node.setAttribute('data-studio-selected', 'true');
      else node.removeAttribute('data-studio-selected');
    });
  }

  function describe(target) {
    var blocks = ROOT.querySelectorAll('[data-block-id]');
    Array.prototype.forEach.call(blocks, function (node) {
      if (node.hasAttribute('aria-labelledby')) node.setAttribute('aria-describedby', target);
    });
  }

  function draftWorkRefs(doc) {
    var slugs = [];
    (doc.blocks || []).forEach(function (block) {
      var refs = block && block.props && block.props.artworks;
      if (!Array.isArray(refs)) return;
      refs.forEach(function (slug) {
        if (typeof slug === 'string' && slug && slugs.indexOf(slug) === -1) slugs.push(slug);
      });
    });
    return slugs;
  }

  // The group each connected collection block names. A block whose shelf is already in lastGroupWorks is not asked for
  // again, which is what keeps a keystroke in the inspector from costing a request.
  function draftGroupRefs(doc) {
    var slugs = [];
    (doc.blocks || []).forEach(function (block) {
      var slug = block && block.props && block.props.group;
      if (typeof slug !== 'string' || !slug) return;
      slug = slug.trim();
      if (slug && slugs.indexOf(slug) === -1) slugs.push(slug);
    });
    return slugs;
  }

  function hasWork(list, slug) {
    for (var i = 0; i < list.length; i++) { if (list[i] && list[i].id === slug) return true; }
    return false;
  }

  // The catalog is not part of a draft, so a work the owner picked a moment ago is not in the copy this frame holds.
  // It is asked for by name from the same endpoint the page itself came from, which resolves each name through the
  // authorized list — a hidden or draft work returns nothing here just as it does for a visitor. A shelf the owner
  // connected but has not saved travels the same request for the same reason.
  function fetchDraftWorks(slugs, groups) {
    var route = routes();
    if (!route || route.mode !== 'page') return Promise.resolve();
    if (!slugs.length && !groups.length) return Promise.resolve();
    var endpoint = '/api/admin/studio/pages/' + encodeURIComponent(route.id)
      + '/preview?slot=draft&want=' + encodeURIComponent(slugs.join(','))
      + '&wantGroups=' + encodeURIComponent(groups.join(','));
    return window.fetch(endpoint, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' }
    }).then(function (response) {
      if (!response.ok) return null;
      return response.json().then(null, function () { return null; });
    }).then(function (body) {
      if (!body || !body.payload) return;
      slugs.forEach(function (slug) { probedWorks[slug] = true; });
      groups.forEach(function (slug) { probedGroups[slug] = true; });
      var extra = body.payload.works;
      if (Array.isArray(extra)) {
        extra.forEach(function (work) {
          if (work && !hasWork(lastWorks, work.id)) lastWorks.push(work);
        });
      }
      var shelves = body.payload.groupWorks;
      if (shelves && typeof shelves === 'object') {
        Object.keys(shelves).forEach(function (slug) { lastGroupWorks[slug] = shelves[slug]; });
      }
    }, function () {});
  }

  function loadPage(route) {
    var endpoint = '/api/admin/studio/pages/' + encodeURIComponent(route.id) + '/preview?slot=' + route.slot;
    return window.fetch(endpoint, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' }
    }).then(function (response) {
      return response.json().then(function (body) { return { response: response, body: body }; });
    }).then(function (result) {
      if (!result.response.ok) throw new Error((result.body && result.body.error) || 'پیش‌نمایش در دسترس نیست.');
      var payload = result.body.payload;
      lastGroupWorks = payload.groupWorks && typeof payload.groupWorks === 'object' ? payload.groupWorks : {};
      var ctx = context();
      ctx.works = Array.isArray(payload.works) ? payload.works : [];
      lastWorks = ctx.works;
      probedWorks = {};
      probedGroups = {};
      var node = window.ZarbangStudio.renderDocument(payload.doc, ctx);
      var label = route.slot === 'published'
        ? 'نسخهٔ منتشرشده · ویرایش ' + (payload.revision || 0)
        : 'پیش‌نویس · ویرایش ' + (result.body.page.rev || 0);
      mount(node, label);
      describe('zb-root');
      send({ type: 'zarbang-studio:ready', mode: 'page', blocks: blockIds(node), slug: payload.slug });
    });
  }

  // The panel's unsaved edits. A builder that only previews what has been saved is not a live preview, so the host may
  // hand over the document it is holding — from this origin only, and rendered by the same shipped renderer and
  // stylesheet the public page uses, which is what keeps the offer honest. The works list still comes from the server,
  // because the catalog is not part of the draft.
  function showDraft(data) {
    var doc = data && data.doc;
    if (!doc || typeof doc !== 'object' || !Array.isArray(doc.blocks) || doc.blocks.length > MAX_BLOCKS) {
      setStatus('سند پیش‌نمایش پذیرفته نشد', true);
      return;
    }
    var missing = draftWorkRefs(doc).filter(function (slug) {
      return !hasWork(lastWorks, slug) && !probedWorks[slug];
    });
    var missingShelves = draftGroupRefs(doc).filter(function (slug) {
      return !lastGroupWorks[slug] && !probedGroups[slug];
    });
    if (missing.length || missingShelves.length) {
      fetchDraftWorks(missing, missingShelves)
        .then(function () { paintDraft(doc); }, function () { paintDraft(doc); });
      return;
    }
    paintDraft(doc);
  }

  function paintDraft(doc) {
    var ctx = context();
    ctx.works = lastWorks;
    var node = window.ZarbangStudio.renderDocument(doc, ctx);
    mount(node, 'پیش‌نویس ذخیره‌نشده · ' + doc.blocks.length + ' بلوک');
    describe('zb-root');
    send({ type: 'zarbang-studio:ready', mode: 'page', blocks: blockIds(node), slug: '' });
  }

  function loadArtwork(route) {
    return window.fetch('/api/admin/studio/preview/artwork/' + encodeURIComponent(route.slug), {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' }
    }).then(function (response) {
      return response.json().then(function (body) { return { response: response, body: body }; });
    }).then(function (result) {
      if (!result.response.ok) throw new Error((result.body && result.body.error) || 'پیش‌نمایش اثر در دسترس نیست.');
      var node = window.ZarbangStudio.renderArtwork(result.body.work, context());
      lastWorks = [];
      lastGroupWorks = {};
      var note = result.body.hidden || result.body.status === 'draft'
        ? 'این اثر هنوز در فهرست عمومی نیست — پیش‌نمایش فقط برای مدیر دیده می‌شود.'
        : '';
      mount(node, note || 'پیش‌نمایش صفحهٔ اثر');
      send({ type: 'zarbang-studio:ready', mode: 'artwork', blocks: [], slug: route.slug });
    });
  }

  // The artworks page is a catalogue surface, not an authored document: nothing here is editable and nothing here is
  // stored. The cards carry the hrefs the real page will use (/artwork/<slug>/), so what the owner reads is the shipped
  // markup; a click is retargeted to that same work's protected preview document because the public route is not served
  // while the studio is still preparing it. The gate line states which of the two situations applies.
  function loadShowcase() {
    return window.fetch('/api/admin/studio/preview/showcase', {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' }
    }).then(function (response) {
      return response.json().then(function (body) { return { response: response, body: body }; });
    }).then(function (result) {
      if (!result.response.ok) throw new Error((result.body && result.body.error) || 'پیش‌نمایش صفحهٔ آثار در دسترس نیست.');
      var body = result.body;
      var ctx = context();
      ctx.editing = false;
      var node = window.ZarbangStudio.renderShowcase(body.works, ctx);
      lastWorks = [];
      lastGroupWorks = {};
      var gate = body.catalogOpen === false
        ? 'سایت هنوز بسته است (' + (body.siteMode || 'coming_soon') + ') — این صفحه عمومی نیست.'
        : 'فهرست عمومی همین حالا باز است.';
      mount(node, 'پیش‌نمایش صفحهٔ آثار · ' + gate + ' کارت‌ها را که بزنید، پیش‌نمایش همان اثر را در همین قاب می‌بینید.');
      bindShowcaseCards(node);
      send({ type: 'zarbang-studio:ready', mode: 'showcase', blocks: [], slug: '' });
    });
  }

  function bindShowcaseCards(node) {
    var grid = node.querySelector('.zb-showcase__grid');
    if (!grid) return;
    grid.addEventListener('click', function (event) {
      var card = event.target && event.target.closest ? event.target.closest('.zb-work__card') : null;
      if (!card) return;
      var slug = card.getAttribute('data-work') || '';
      if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(slug)) return;
      event.preventDefault();
      window.location.assign('/studio/preview/artwork/' + encodeURIComponent(slug) + '/');
    });
  }

  function blockIds(node) {
    var out = [];
    var blocks = node.querySelectorAll('[data-block-id]');
    Array.prototype.forEach.call(blocks, function (item) { out.push(item.getAttribute('data-block-id')); });
    return out;
  }

  function fail(error) {
    while (ROOT.firstChild) ROOT.removeChild(ROOT.firstChild);
    var note = document.createElement('p');
    note.className = 'zb-notice';
    note.textContent = String((error && error.message) || 'پیش‌نمایش ساخته نشد.');
    ROOT.appendChild(note);
    setStatus('پیش‌نمایش بارگذاری نشد', true);
  }

  function render() {
    var lang = language();
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'en' ? 'ltr' : 'rtl';
    var route = routes();
    if (!route) {
      setStatus('مسیر پیش‌نمایش شناخته‌شده نیست', true);
      return;
    }
    setStatus('در حال آماده‌سازی پیش‌نمایش…');
    var work = route.mode === 'artwork' ? loadArtwork(route)
      : route.mode === 'showcase' ? loadShowcase() : loadPage(route);
    work.then(null, fail);
  }

  window.addEventListener('message', function (event) {
    if (event.origin !== hostOrigin()) return;
    var data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'zarbang-studio:highlight') select(typeof data.blockId === 'string' ? data.blockId : null, false);
    if (data.type === 'zarbang-studio:refresh') render();
    if (data.type === 'zarbang-studio:draft') showDraft(data);
    if (data.type === 'zarbang-studio:ping') send({ type: 'zarbang-studio:alive', mode: routes() ? routes().mode : null });
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render);
  else render();
}());
