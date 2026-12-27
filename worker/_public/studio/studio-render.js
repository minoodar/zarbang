/* The studio renderer (Phase D). One file, three consumers: the protected preview document the admin panel embeds,
   the protected artwork-page preview, and the public page this studio is preparing to ship. Preview and production are
   the same code path because they load this same file, which is what makes a preview worth trusting.

   Contract, and it is the security property of the whole surface:
   1. Text only. Every value from a stored document reaches the page through textContent or setAttribute on an
      allowlisted attribute. No innerHTML, no insertAdjacentHTML, no outerHTML, no document.write, no eval, no
      new Function — nothing a stored document can turn into script.
   2. Both languages, one page. Block copy arrives as a {fa, en} pair and this file chooses the side the reader's
      language needs, falling back to the other when a field is untranslated. Which side is served is a rendering
      decision, so a stored document holds no language switch and the API never has to know who is asking.
   3. Links only from the studio contract. An href is set only after it passes the same shape test the API applied on
      write (a Zarbang route or an absolute https URL), and every external link gets rel="noopener noreferrer".
   4. Artwork is a key, never a URL. The three shipped plates are CSS classes on a canvas-free ornament node; a
      document cannot name an image file or an origin.
   Dependency-free and CSP-clean: this file writes no inline style, so it works under style-src 'self'. */
(function (root) {
  'use strict';

  var ARTWORK_KEYS = ['art-orbit', 'art-fold', 'art-still'];
  var BLOCK_TYPES = ['hero', 'heading', 'text', 'image', 'gallery', 'collection', 'featured', 'cta', 'spacer', 'footer'];
  var INTERNAL_PREFIXES = ['/', '/gallery/', '/artwork/', '/terms/', '/login/', '/account/'];
  var PROTECTED_PATHS = ['/admin', '/api', '/studio', '/cdn-cgi', '/.well-known'];
  // The ceiling the server caps a connected shelf to, and the block limit an unnamed gallery falls back to.
  var WORK_CEILING = 12;
  var GROUP_SLUG = /^[a-z0-9][a-z0-9-]{0,79}$/;

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  // A text field carries the property name it came from, and an id when the block points at it with aria-labelledby.
  // Two consumers need this: a public reader gets a label that resolves to a real element, and the studio preview knows
  // exactly which property a double-click edits — so the edit target is a name from the schema, never a guess at markup.
  function field(tag, className, block, name, ctx, id) {
    var node = el(tag, className, textOf(block, name, ctx.lang));
    node.setAttribute('data-field', name);
    if (id) node.id = id;
    return node;
  }

  function value(block, name) {
    var props = block && block.props;
    if (!props || typeof props !== 'object') return '';
    var raw = props[name];
    return raw === undefined || raw === null ? '' : raw;
  }

  // Block copy is stored as one pair of languages, so the renderer — not the writer — decides which side a visitor
  // reads. An empty side falls back to the other language rather than leaving a heading blank, which is the rule the
  // rest of the site already follows for a product with no English summary. A bare string is what a document written
  // before this rule holds, and it means Persian.
  function textOf(block, name, lang) {
    var raw = value(block, name);
    if (typeof raw === 'string') return raw;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return '';
    var other = lang === 'en' ? 'fa' : 'en';
    return String(raw[lang] || raw[other] || '');
  }

  function listOf(block, name) {
    var raw = value(block, name);
    return Array.isArray(raw) ? raw.filter(function (item) { return typeof item === 'string' && item; }) : [];
  }

  // Re-checked at render time, not trusted from storage: a document written before a rule tightened must degrade to a
  // non-link rather than emit an href the writer could not have passed today.
  function safeHref(raw) {
    var href = typeof raw === 'string' ? raw.trim() : '';
    if (!href || /[\s\u0000-\u001f]/.test(href) || href.indexOf("..") !== -1) return '';
    if (href.charAt(0) === '/') {
      // The bare root matches only itself. Otherwise the '/' entry would accept any root-relative path, and a document
      // could point at /admin/ or at a route the API would have refused.
      if (href === '/') return href;
      if (href.indexOf('//') === 0) return '';
      for (var i = 1; i < INTERNAL_PREFIXES.length; i++) {
        var prefix = INTERNAL_PREFIXES[i];
        if (href === prefix || href.indexOf(prefix) === 0) return href;
      }
      return '';
    }
    var parsed;
    try { parsed = new URL(href); } catch (error) { return ''; }
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) return '';
    // The same absolute-URL bypass the API refuses is refused here as well, so a document stored before a rule tightened
    // cannot reach a protected surface. Decoded too, because a browser navigates /%61dmin/ as /admin/.
    var paths = [parsed.pathname, decodePath(parsed.pathname)];
    for (var t = 0; t < paths.length; t++) {
      if (paths[t].indexOf('..') !== -1) return '';
    }
    for (var p = 0; p < PROTECTED_PATHS.length; p++) {
      var guarded = PROTECTED_PATHS[p];
      for (var q = 0; q < paths.length; q++) {
        var path = paths[q];
        if (path === guarded || path.indexOf(guarded + '/') === 0) return '';
      }
    }
    return parsed.toString();
  }

  function decodePath(value) {
    try { return decodeURIComponent(value); } catch (error) { return ''; }
  }

  function linkBlock(className, href, label) {
    var node = el('a', className, label);
    node.setAttribute('href', href);
    if (href.charAt(0) !== '/') node.setAttribute('rel', 'noopener noreferrer');
    return node;
  }

  function artworkOrnament(key, modifier) {
    var plate = el('span', 'zb-plate zb-plate--' + (ARTWORK_KEYS.indexOf(key) !== -1 ? key : 'art-orbit'));
    plate.setAttribute('aria-hidden', 'true');
    if (modifier) plate.className += ' ' + modifier;
    plate.appendChild(el('span', 'zb-plate__ring'));
    plate.appendChild(el('span', 'zb-plate__dot'));
    return plate;
  }

  function pick(bilingual, lang) {
    if (!bilingual || typeof bilingual !== 'object') return '';
    var other = lang === 'fa' ? 'en' : 'fa';
    return String(bilingual[lang] || bilingual[other] || '');
  }

  var renderers = {
    hero: function (block, ctx) {
      var node = el('section', 'zb-block zb-hero zb-hero--' + spacing(value(block, 'spacing')));
      node.setAttribute('aria-labelledby', block.id + '-title');
      node.appendChild(artworkOrnament(value(block, 'artwork'), 'zb-hero__plate'));
      var body = el('div', 'zb-hero__copy');
      if (textOf(block, 'eyebrow', ctx.lang)) body.appendChild(field('p', 'zb-eyebrow', block, 'eyebrow', ctx));
      body.appendChild(field('h1', 'zb-title', block, 'title', ctx, block.id + '-title'));
      if (textOf(block, 'body', ctx.lang)) body.appendChild(field('p', 'zb-lede', block, 'body', ctx));
      var href = safeHref(textOf(block, 'ctaHref', ctx.lang));
      var label = textOf(block, 'ctaLabel', ctx.lang);
      if (href && label) body.appendChild(linkBlock('zb-button', href, label));
      node.appendChild(body);
      return node;
    },
    heading: function (block, ctx) {
      var node = el('section', 'zb-block zb-heading zb-heading--' + (value(block, 'align') === 'center' ? 'center' : 'start'));
      node.setAttribute('aria-labelledby', block.id + '-title');
      if (textOf(block, 'eyebrow', ctx.lang)) node.appendChild(field('p', 'zb-eyebrow', block, 'eyebrow', ctx));
      node.appendChild(field('h2', 'zb-heading__title', block, 'title', ctx, block.id + '-title'));
      if (textOf(block, 'body', ctx.lang)) node.appendChild(field('p', 'zb-prose', block, 'body', ctx));
      return node;
    },
    text: function (block, ctx) {
      var node = el('section', 'zb-block zb-text zb-text--' + (value(block, 'width') === 'wide' ? 'wide' : 'narrow'));
      node.appendChild(field('p', 'zb-prose', block, 'body', ctx));
      return node;
    },
    image: function (block, ctx) {
      var figure = el('figure', 'zb-block zb-image zb-image--' + ratio(value(block, 'ratio')));
      figure.appendChild(artworkOrnament(value(block, 'artwork')));
      if (textOf(block, 'caption', ctx.lang)) figure.appendChild(field('figcaption', 'zb-caption', block, 'caption', ctx));
      return figure;
    },
    gallery: function (block, ctx) {
      var node = el('section', 'zb-block zb-gallery');
      if (textOf(block, 'title', ctx.lang)) node.appendChild(field('h2', 'zb-gallery__title', block, 'title', ctx));
      node.appendChild(workGrid(listOf(block, 'artworks'), ctx, 'zb-gallery__grid'));
      return node;
    },
    collection: function (block, ctx) {
      var node = el('section', 'zb-block zb-collection');
      node.setAttribute('aria-labelledby', block.id + '-title');
      if (textOf(block, 'eyebrow', ctx.lang)) node.appendChild(field('p', 'zb-eyebrow', block, 'eyebrow', ctx));
      node.appendChild(field('h2', 'zb-collection__title', block, 'title', ctx, block.id + '-title'));
      if (textOf(block, 'body', ctx.lang)) node.appendChild(field('p', 'zb-prose', block, 'body', ctx));
      var shelf = shelfFor(block, ctx);
      // A block that names a group always draws a grid, including the empty one: a shelf that disappeared would look
      // exactly like a block that never had one, and the Owner is meant to see the difference in the preview.
      if (shelf) node.appendChild(collectionShelf(shelf, ctx));
      var href = safeHref(textOf(block, 'ctaHref', ctx.lang));
      var label = textOf(block, 'ctaLabel', ctx.lang);
      if (href && label) node.appendChild(linkBlock('zb-textlink', href, label));
      return node;
    },
    featured: function (block, ctx) {
      var node = el('section', 'zb-block zb-featured');
      node.setAttribute('aria-labelledby', block.id + '-title');
      node.appendChild(field('h2', 'zb-featured__title', block, 'title', ctx, block.id + '-title'));
      node.appendChild(workGrid(listOf(block, 'artworks'), ctx, 'zb-featured__grid zb-grid--' + (value(block, 'columns') === 'two' ? 'two' : 'three')));
      return node;
    },
    cta: function (block, ctx) {
      var node = el('section', 'zb-block zb-cta');
      node.appendChild(field('h2', 'zb-cta__title', block, 'title', ctx));
      if (textOf(block, 'body', ctx.lang)) node.appendChild(field('p', 'zb-prose', block, 'body', ctx));
      var href = safeHref(textOf(block, 'href', ctx.lang));
      var label = textOf(block, 'label', ctx.lang);
      if (href && label) node.appendChild(linkBlock('zb-button', href, label));
      return node;
    },
    spacer: function (block) {
      var node = el('div', 'zb-block zb-spacer zb-spacer--' + size(value(block, 'size')));
      if (value(block, 'rule') === 'hairline') node.appendChild(el('span', 'zb-spacer__rule'));
      node.setAttribute('role', 'presentation');
      return node;
    },
    footer: function (block, ctx) {
      var footer = el('footer', 'zb-block zb-footer');
      if (textOf(block, 'note', ctx.lang)) footer.appendChild(field('p', 'zb-footer__note', block, 'note', ctx));
      var links = el('nav', 'zb-footer__links');
      links.setAttribute('aria-label', ctxLabel(block));
      [['linkOneLabel', 'linkOneHref'], ['linkTwoLabel', 'linkTwoHref']].forEach(function (pair) {
        var label = textOf(block, pair[0], ctx.lang);
        var href = safeHref(textOf(block, pair[1], ctx.lang));
        if (label && href) links.appendChild(linkBlock('zb-footer__link', href, label));
      });
      if (links.firstChild) footer.appendChild(links);
      return footer;
    }
  };

  function ctxLabel(block) { return 'zb-links-' + block.id; }
  function spacing(value) { return value === 'compact' || value === 'tall' ? value : 'normal'; }
  function ratio(value) { return value === 'square' || value === 'portrait' ? value : 'landscape'; }
  function size(value) { return value === 'small' || value === 'large' ? value : 'medium'; }

  // A work row is data, never markup: the slug is only ever written into a dataset and a text node, and a reference
  // that does not resolve to a visible work disappears from the page instead of becoming a placeholder.
  function workGrid(slugs, ctx, className) {
    var works = ctx.works || [];
    var named = slugs.length
      ? slugs.map(function (slug) { return findWork(works, slug); }).filter(Boolean)
      : works.slice(0, WORK_CEILING);
    return gridOf(named, ctx, className);
  }

  // The grid itself, from a list that is already resolved. Gallery and featured blocks resolve their own slugs against
  // the page's works; a collection shelf arrives resolved from its group. One builder for both, so the card shape and
  // the empty state cannot drift between the two ways a page lists works.
  function gridOf(named, ctx, className) {
    var grid = el('ul', className);
    if (!named.length) {
      var empty = el('li', 'zb-empty');
      empty.appendChild(el('p', 'zb-empty__text', ctx.strings.noWorks));
      grid.appendChild(empty);
      return grid;
    }
    named.forEach(function (work) { grid.appendChild(workCard(work, ctx)); });
    return grid;
  }

  // A connected group is looked up by its slug, and only a slug the writer would have accepted is looked up at all.
  // Nothing about the group that is not in the projection reaches the page: an unpublished group, a group deleted
  // after the page was saved, and a group whose works are all hidden all arrive as an empty shelf.
  function shelfFor(block, ctx) {
    var slug = textOf(block, 'group').trim();
    if (!slug || !GROUP_SLUG.test(slug)) return null;
    var entry = ctx.groupWorks[slug];
    return {
      slug: slug,
      name: entry && entry.title ? pick(entry.title, ctx.lang) : '',
      works: entry && Array.isArray(entry.works) ? entry.works.filter(function (work) { return work && typeof work === 'object'; }) : []
    };
  }

  // The count line names the shelf the Owner connected, so a section whose heading was written by hand cannot quietly
  // show a different collection. With nothing on the shelf the grid's own empty line is the whole answer, and a second
  // sentence under it would only repeat it.
  function collectionShelf(shelf, ctx) {
    var wrap = el('div', 'zb-collection__shelf');
    if (shelf.works.length) {
      var digits = new Intl.NumberFormat(ctx.lang === 'en' ? 'en-IR' : 'fa-IR').format(shelf.works.length);
      var note = el('p', 'zb-collection__count');
      note.textContent = ctx.lang === 'en'
        ? digits + (shelf.name ? ' works from ' + shelf.name : ' works in this set')
        : digits + (shelf.name ? ' اثر از «' + shelf.name + '»' : ' اثر در این گروه');
      wrap.appendChild(note);
    }
    wrap.appendChild(gridOf(shelf.works, ctx, 'zb-collection__grid'));
    return wrap;
  }

  function findWork(works, slug) {
    for (var i = 0; i < works.length; i++) { if (works[i] && works[i].id === slug) return works[i]; }
    return null;
  }

  function workName(work, lang) {
    var translations = work && work.translations;
    if (translations && translations[lang] && translations[lang].name) return translations[lang].name;
    var other = lang === 'fa' ? 'en' : 'fa';
    if (translations && translations[other] && translations[other].name) return translations[other].name;
    return work && work.name ? String(work.name) : '';
  }

  function workCard(work, ctx) {
    var item = el('li', 'zb-work');
    var href = '/artwork/' + encodeURIComponent(String(work.id || '')) + '/';
    var card = linkBlock('zb-work__card', safeHref(href), '');
    card.setAttribute('data-work', String(work.id || ''));
    card.appendChild(artworkOrnament(work.artwork, 'zb-work__plate'));
    var copy = el('div', 'zb-work__copy');
    copy.appendChild(el('h3', 'zb-work__name', workName(work, ctx.lang)));
    var status = ctx.strings.status && ctx.strings.status[work.status] ? ctx.strings.status[work.status] : '';
    if (status) copy.appendChild(el('p', 'zb-work__status', status));
    if (work.basePriceToman !== undefined && work.basePriceToman !== null) {
      copy.appendChild(el('p', 'zb-work__price', ctx.formatPrice(work.basePriceToman)));
    }
    card.appendChild(copy);
    item.appendChild(card);
    return item;
  }

  var DOCUMENT_STATUSES = { open: 'open', ended: 'ended', 'not-open': 'notOpen', draft: 'draft' };

  function renderDocument(doc, context) {
    var ctx = normalizeContext(context);
    var main = el('div', 'zb-page');
    main.setAttribute('data-studio-revision', String((doc && doc.revision) || ''));
    var blocks = doc && Array.isArray(doc.blocks) ? doc.blocks : [];
    var rendered = 0;
    for (var i = 0; i < blocks.length; i++) {
      var block = blocks[i];
      if (!block || typeof block !== 'object' || BLOCK_TYPES.indexOf(block.type) === -1) continue;
      var node = renderers[block.type](block, ctx);
      node.setAttribute('data-block-id', String(block.id || ''));
      node.setAttribute('data-block-type', block.type);
      if (ctx.editing) node.setAttribute('data-editable', 'true');
      main.appendChild(node);
      rendered++;
    }
    if (!rendered) {
      var empty = el('section', 'zb-block zb-empty zb-empty--page');
      empty.appendChild(el('p', 'zb-empty__text', ctx.strings.empty));
      main.appendChild(empty);
    }
    return main;
  }

  function normalizeContext(context) {
    var source = context || {};
    var lang = source.lang === 'en' ? 'en' : 'fa';
    var strings = source.strings || {};
    return {
      lang: lang,
      editing: source.editing === true,
      works: Array.isArray(source.works) ? source.works : [],
      groupWorks: source.groupWorks && typeof source.groupWorks === 'object' && !Array.isArray(source.groupWorks)
        ? source.groupWorks : {},
      strings: {
        empty: strings.empty || (lang === 'en' ? 'This page has no blocks yet.' : 'این صفحه هنوز بلوکی ندارد.'),
        noWorks: strings.noWorks || (lang === 'en' ? 'No published work to show here yet.' : 'هنوز اثر انتشاریافته‌ای برای نمایش نیست.'),
        status: strings.status || { open: 'فهرست‌شده', ended: 'پایان‌یافته', notOpen: 'باز نشده', draft: 'پیش‌نویس' },
        // Shipped fallbacks for the artworks page. The owner-authored copy is a separate decision, so a preview without
        // any still reads as a real page instead of a frame full of field names.
        showcaseEyebrow: strings.showcaseEyebrow || (lang === 'en' ? 'The collection' : 'گنجینه'),
        showcaseTitle: strings.showcaseTitle || (lang === 'en' ? 'Artworks' : 'آثار هنری'),
        showcaseIntro: strings.showcaseIntro || (lang === 'en'
          ? 'Every work listed for the sale, in the order the gallery set.'
          : 'همهٔ آثار فهرست‌شده، به همان ترتیبی که گالری چیده است.')
      },
      formatPrice: typeof source.formatPrice === 'function' ? source.formatPrice : defaultPrice
    };
  }

  function defaultPrice(amount) {
    var digits = String(Number(amount) || 0).replace(/[0-9]/g, function (digit) { return '۰۱۲۳۴۵۶۷۸۹'[Number(digit)]; });
    return digits + ' تومان';
  }

  // The artwork detail surface, driven entirely by the public product projection. Nothing that is not already a
  // visitor-visible field of /api/public/products is drawn here: no auction state, no participant, no order data.
  function renderArtwork(work, context) {
    var ctx = normalizeContext(context);
    var page = el('article', 'zb-artwork');
    if (!work) {
      page.appendChild(el('p', 'zb-empty__text', ctx.strings.noWorks));
      return page;
    }
    page.appendChild(artworkOrnament(work.artwork, 'zb-artwork__plate'));
    var copy = el('div', 'zb-artwork__copy');
    copy.appendChild(el('h1', 'zb-artwork__title', workName(work, ctx.lang)));
    var description = translated(work, ctx.lang, 'description');
    if (description) copy.appendChild(el('p', 'zb-prose', description));
    var specs = translated(work, ctx.lang, 'specifications');
    if (specs && Object.keys(specs).length) {
      var list = el('dl', 'zb-artwork__specs');
      Object.keys(specs).forEach(function (label) {
        list.appendChild(el('dt', 'zb-artwork__spec-label', label));
        list.appendChild(el('dd', 'zb-artwork__spec-value', String(specs[label])));
      });
      copy.appendChild(list);
    }
    var facts = el('div', 'zb-artwork__facts');
    facts.appendChild(el('p', 'zb-artwork__price', ctx.formatPrice(work.basePriceToman)));
    facts.appendChild(el('p', 'zb-artwork__entry', ctx.formatPrice(work.entryFeeToman)));
    var status = ctx.strings.status && ctx.strings.status[DOCUMENT_STATUSES[work.status] || work.status];
    if (status) facts.appendChild(el('p', 'zb-artwork__status', status));
    copy.appendChild(facts);
    copy.appendChild(linkBlock('zb-textlink', '/gallery/', ctx.strings.back || 'بازگشت به گالری'));
    page.appendChild(copy);
    return page;
  }

  // The artworks page, laid out from the catalogue projection rather than from a hand-written list. It reuses workCard
  // for every tile, so the three-column showcase previewed here is built by the same function that builds a featured
  // block — one component, one markup shape, preview and public. The card hrefs are the future public artwork routes;
  // the preview document is the thing that decides where a click goes, never this file.
  function renderShowcase(works, context) {
    var ctx = normalizeContext(context);
    var list = Array.isArray(works) ? works.filter(function (work) { return work && typeof work === 'object'; }) : [];
    var page = el('div', 'zb-showcase');
    var head = el('header', 'zb-showcase__head');
    var heading = el('h1', 'zb-showcase__title', ctx.strings.showcaseTitle);
    heading.id = 'zb-showcase-title';
    head.setAttribute('aria-labelledby', 'zb-showcase-title');
    head.appendChild(el('p', 'zb-eyebrow', ctx.strings.showcaseEyebrow));
    head.appendChild(heading);
    head.appendChild(el('p', 'zb-prose zb-showcase__intro', ctx.strings.showcaseIntro));
    page.appendChild(head);
    var grid = el('ul', 'zb-showcase__grid');
    grid.appendChild(showcaseCount(list, ctx));
    if (!list.length) {
      var empty = el('li', 'zb-empty');
      empty.appendChild(el('p', 'zb-empty__text', ctx.strings.noWorks));
      grid.appendChild(empty);
    }
    list.forEach(function (work) { grid.appendChild(workCard(work, ctx)); });
    page.appendChild(grid);
    return page;
  }

  // The count is part of the page, not of the chrome around it: a visitor reading the showcase needs to know how many
  // works are listed, and an owner comparing preview with production needs the same sentence in the same element.
  function showcaseCount(list, ctx) {
    var line = el('li', 'zb-showcase__count');
    var digits = new Intl.NumberFormat(ctx.lang === 'en' ? 'en-IR' : 'fa-IR').format(list.length);
    line.textContent = ctx.lang === 'en'
      ? list.length + (list.length === 1 ? ' work on view' : ' works on view')
      : digits + (list.length === 1 ? ' اثر در نمایشگاه' : ' اثر در نمایشگاه');
    return line;
  }

  function translated(work, lang, key) {
    var translations = work && work.translations;
    if (translations && translations[lang] && translations[lang][key] !== undefined) return translations[lang][key];
    var other = lang === 'fa' ? 'en' : 'fa';
    if (translations && translations[other] && translations[other][key] !== undefined) return translations[other][key];
    return work ? work[key === 'specifications' ? 'specifications' : key] : '';
  }

  root.ZarbangStudio = {
    renderDocument: renderDocument,
    renderArtwork: renderArtwork,
    renderShowcase: renderShowcase,
    safeHref: safeHref,
    blockTypes: BLOCK_TYPES.slice(),
    artworkKeys: ARTWORK_KEYS.slice()
  };
}(typeof window !== 'undefined' ? window : globalThis));
