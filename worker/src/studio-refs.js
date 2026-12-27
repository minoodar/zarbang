// Phase F1 — the reverse index from a catalogue work to the studio documents that name it.
//
// A studio page already names works by product slug (cleanArtworkRefs in studio-schema.js), and the public projection
// already drops a slug the catalogue no longer answers (publicStudioPayload in index.js). That is safe for a visitor
// and silent for the Owner: renaming or deleting a work can empty a block without any page ever reporting it, and the
// panel had no way to ask. This module answers that one question exactly: which pages name this slug, in the draft, in
// the live version, or in both.
//
// Deliberately read-only. Nothing here rewrites a document. A stored published document is what the Owner chose to
// serve, so an automatic rename would edit published copy as a side effect of editing a price row — the one action the
// studio's own rules reserve for an explicit publish. The Owner renames the page in the studio, then the work, and this
// index is what tells them that order was needed.
//
// Deliberately schema-free. The slug is already the join key in both directions (blocks store slugs, and an artwork
// page shares the work's slug), so a column repeating it would be a second model of one fact with room to disagree,
// and it would need a migration the Owner has to apply before the panel could be trusted.
import { parseStudioDoc } from './studio-schema.js';
import { HttpError } from './validation.js';

// Pages examined per read, newest first. A page document is capped at STUDIO_DOC_MAX_LENGTH characters by the schema,
// so this bound also caps what one request parses. A studio larger than this gets `complete: false` rather than a
// confident wrong answer, and the write guards refuse on an incomplete index.
const SCAN_LIMIT = 200;
const SELECT = 'SELECT id, slug, kind, status, rev, published_revision, updated_at, title_fa, title_en, draft_doc, published_doc'
  + ' FROM studio_pages ORDER BY updated_at DESC, id LIMIT ?';

function isMissingStudioTable(error) {
  return /no such table/i.test(String((error && error.message) || ''));
}

// The same rule the renderer's projection uses: a block names works when props.artworks is a list of strings. Read
// here rather than imported so a future block type needs no second change in this file.
function namedWorks(doc) {
  const out = [];
  for (const block of (doc && Array.isArray(doc.blocks) ? doc.blocks : [])) {
    const refs = block && block.props && block.props.artworks;
    if (!Array.isArray(refs)) continue;
    for (const slug of refs) {
      if (typeof slug === 'string' && slug && !out.some((item) => item.slug === slug)) out.push({ slug, block: block.id, type: block.type });
    }
  }
  return out;
}

// A collection block may point at one work group by slug (the `group` field in studio-schema.js). The group's own
// membership is a foreign key and needs no index; what needs indexing is this name written inside a document, because
// that is the one thing a rename or a delete of the group cannot fix from its side.
function namedGroups(doc) {
  const out = [];
  for (const block of (doc && Array.isArray(doc.blocks) ? doc.blocks : [])) {
    const slug = block && block.props && block.props.group;
    if (typeof slug !== 'string' || !slug) continue;
    if (!out.some((item) => item.slug === slug)) out.push({ slug, block: block.id, type: block.type });
  }
  return out;
}

function pageRecord(row) {
  return {
    id: row.id,
    slug: row.slug,
    kind: row.kind,
    status: row.status,
    rev: Number.isSafeInteger(row.rev) ? row.rev : null,
    publishedRevision: Number.isSafeInteger(row.published_revision) ? row.published_revision : null,
    updatedAt: Number.isSafeInteger(row.updated_at) ? row.updated_at : null,
    title: { fa: row.title_fa || '', en: row.title_en || '' },
    draftBlocks: [],
    publishedBlocks: []
  };
}

function addBlock(record, list, found) {
  if (list.some((item) => item.block === found.block)) return;
  list.push({ block: found.block, type: found.type });
}

// One query, both document slots, every page kind. Returns null when the studio tables are absent, which is the real
// state of every database until the Owner applies 0019 — an index that cannot be built must not read as an empty one.
async function scanStudioPages(env) {
  let rows;
  try {
    const result = await env.DB.prepare(SELECT).bind(SCAN_LIMIT + 1).all();
    rows = result.results || [];
  } catch (error) {
    if (isMissingStudioTable(error)) return null;
    throw error;
  }
  const complete = rows.length <= SCAN_LIMIT;
  const pages = rows.slice(0, SCAN_LIMIT).map((row) => {
    const record = pageRecord(row);
    // One parse per document slot, both readers: the scan is bounded by SCAN_LIMIT pages of up to
    // STUDIO_DOC_MAX_LENGTH characters, and parsing each slot twice would double the work for nothing.
    const draftDoc = parseStudioDoc(row.draft_doc);
    const publishedDoc = row.published_doc == null || row.published_doc === '' ? null : parseStudioDoc(row.published_doc);
    return {
      record,
      draft: namedWorks(draftDoc),
      published: publishedDoc ? namedWorks(publishedDoc) : [],
      draftGroups: namedGroups(draftDoc),
      publishedGroups: publishedDoc ? namedGroups(publishedDoc) : []
    };
  });
  return { pages, complete };
}

// A map keyed by the slug a page names, and a parallel map keyed by the group slug a collection block names. A work
// nothing names is simply absent, which is what lets the panel say "no page uses this work" from the same read that
// lists the ones that do.
export async function workReferenceIndex(env) {
  const scanned = await scanStudioPages(env);
  if (!scanned) return { available: false, works: {}, groups: {}, pages: 0, scanned: 0, complete: true };
  const works = Object.create(null);
  const groups = Object.create(null);
  for (const { record, draft, published, draftGroups, publishedGroups } of scanned.pages) {
    const seen = new Set();
    for (const found of draft.concat(published)) {
      if (!seen.has(found.slug)) {
        seen.add(found.slug);
        if (!works[found.slug]) works[found.slug] = { listingPages: [], artworkPage: null, publishedPages: 0 };
      }
      const entry = works[found.slug];
      const page = entry.listingPages.find((item) => item.id === record.id) || (() => {
        const fresh = pageRecord(record);
        entry.listingPages.push(fresh);
        return fresh;
      })();
      addBlock(page, page.draftBlocks, found);
      if (published.some((item) => item.slug === found.slug && item.block === found.block)) {
        addBlock(page, page.publishedBlocks, found);
      }
    }
    if (record.kind === 'artwork' && works[record.slug]) {
      const entry = works[record.slug];
      if (!entry.artworkPage) entry.artworkPage = pageRecord(record);
    }
    // An artwork page whose slug no work carries still has to be visible to the Owner, or the registry shows a page
    // nobody can account for. It lands under its own slug with no listing of its own.
    if (record.kind === 'artwork' && !works[record.slug]) {
      works[record.slug] = { listingPages: [], artworkPage: pageRecord(record), publishedPages: 0 };
    }
    // The group half of the same scan. A group has no rows of its own here: the only fact this index can add about a
    // group is which documents wrote its slug into a block, and that is exactly what a rename or a delete needs.
    const named = new Set();
    for (const found of draftGroups.concat(publishedGroups)) {
      if (named.has(found.slug)) continue;
      named.add(found.slug);
      if (!groups[found.slug]) groups[found.slug] = { listingPages: [], publishedPages: 0 };
      const entry = groups[found.slug];
      let page = entry.listingPages.find((item) => item.id === record.id);
      if (!page) {
        page = pageRecord(record);
        entry.listingPages.push(page);
      }
      addBlock(page, page.draftBlocks, found);
      if (publishedGroups.some((item) => item.slug === found.slug && item.block === found.block)) {
        addBlock(page, page.publishedBlocks, found);
      }
    }
  }
  for (const entry of Object.values(works)) {
    entry.publishedPages = entry.listingPages.filter((page) => page.publishedBlocks.length > 0).length;
  }
  for (const entry of Object.values(groups)) {
    entry.publishedPages = entry.listingPages.filter((page) => page.publishedBlocks.length > 0).length;
  }
  return {
    available: true, works, groups, pages: scanned.pages.length, scanned: scanned.pages.length, complete: scanned.complete
  };
}

function describePages(pages, limit = 5) {
  const names = pages.slice(0, limit).map((page) => page.slug);
  return names.join(', ') + (pages.length > limit ? ' و ' + (pages.length - limit) + ' دیگر' : '');
}

// The single-slug read the write guards use. `index` is accepted so one scan can answer for a whole panel load; a
// guard that only has a database asks for the scan itself.
export function referencesFromIndex(index, slug) {
  if (!index || index.available !== true) return { available: false, listingPages: [], artworkPage: null, publishedPages: 0 };
  const entry = index.works[String(slug || '')] || { listingPages: [], artworkPage: null, publishedPages: 0 };
  return {
    available: true,
    listingPages: entry.listingPages,
    artworkPage: entry.artworkPage,
    publishedPages: entry.publishedPages,
    complete: index.complete === true
  };
}

export async function workReferencesForSlug(env, slug) {
  return referencesFromIndex(await workReferenceIndex(env), slug);
}

// The group half of the same single scan, so a group panel and a product panel cannot disagree about what the studio
// holds. There is no artwork-page case here: a group is named by blocks only.
export function groupReferencesFromIndex(index, slug) {
  if (!index || index.available !== true) return { available: false, listingPages: [], publishedPages: 0 };
  const entry = index.groups && index.groups[String(slug || '')] || { listingPages: [], publishedPages: 0 };
  return {
    available: true,
    listingPages: entry.listingPages,
    publishedPages: entry.publishedPages,
    complete: index.complete === true
  };
}

export async function groupReferencesForSlug(env, slug) {
  return groupReferencesFromIndex(await workReferenceIndex(env), slug);
}

// The stop condition both guards share. A rename or a delete that strands a reference is not an error the Owner can
// see later: the public page simply loses a work, and the panel that edited it is closed by then.
//
// An absent studio is not the same as an unread one. `available: false` here means the tables do not exist, and a
// document can only exist in those tables, so there is provably nothing to strand — the same reasoning that makes a
// missing migration read as "no published page" on the public path. What cannot be guessed past is a studio that
// exists but could not be scanned whole: `complete: false` refuses the write rather than assuming the tail is clear.
export function assertWorkDetached(references, verb) {
  if (!references.available) return { referenced: false, studioAbsent: true, verb };
  if (references.complete === false) {
    throw new HttpError(409, 'Too many studio pages to verify this work safely; retry after narrowing the studio');
  }
  const names = describePages(references.listingPages);
  if (references.listingPages.length) {
    throw new HttpError(409, 'Studio pages still name this work (' + references.listingPages.length + '): ' + names);
  }
  if (references.artworkPage) {
    throw new HttpError(409, 'The studio holds an artwork page for this slug: ' + references.artworkPage.slug);
  }
  return { referenced: false, verb };
}

// The group version of the same stop condition, with the same reasoning: an absent studio provably names nothing, an
// unread one is refused rather than guessed past, and a page that still carries the slug is named so the Owner knows
// which document to edit first. Membership itself needs no guard — work_group_items is a foreign key, so renaming a
// group cannot strand a work and deleting one removes its rows.
export function assertGroupDetached(references, verb) {
  if (!references.available) return { referenced: false, studioAbsent: true, verb };
  if (references.complete === false) {
    throw new HttpError(409, 'Too many studio pages to verify this group safely; retry after narrowing the studio');
  }
  if (references.listingPages.length) {
    throw new HttpError(409, 'Studio pages still name this group (' + references.listingPages.length + '): '
      + describePages(references.listingPages));
  }
  return { referenced: false, verb };
}
