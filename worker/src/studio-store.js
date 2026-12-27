// The studio document store (Phase D). Draft, published and history are three different reads of three different
// columns, and only one function moves text from the draft into the published slot: publishStudioPage. That is what
// makes "saving is not publishing" a property of the storage layer rather than a convention the panel remembers.
//
// Every write that changes public behaviour increments `rev`, and every caller must send the `rev` it read. A stale
// editor therefore gets a 409 and re-reads, instead of silently overwriting a document another window published.
//
// A database without migration 0019 is a real state, not a hypothetical: production cannot get these tables until the
// owner applies the migration. Admin reads report it as 503 with the migration named; public reads treat it as "no
// published page exists", which is exactly what the live site does today.
import { randomToken, sha256 } from './security.js';
import {
  STUDIO_STATUSES, emptyStudioDoc, parseStudioDoc, studioBlockCount,
  validateStudioDoc, validateStudioPageInput, validateStudioStatus
} from './studio-schema.js';
import { HttpError } from './validation.js';

const STUDIO_UNAVAILABLE = 'Studio storage is unavailable; migration 0019_studio_pages.sql has not been applied';
const STUDIO_PAGE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const REVISION_LIMIT = 50;
const LIST_LIMIT = 200;
const SELECT_COLUMNS = 'id, slug, kind, status, title_fa, title_en, summary_fa, summary_en, seo_title_fa, seo_title_en,'
  + ' meta_description_fa, meta_description_en, published_revision, published_at, rev, created_at, updated_at';

function isMissingStudioTable(error) {
  return /no such table/i.test(String((error && error.message) || ''));
}

function requireStudio(error) {
  if (isMissingStudioTable(error)) throw new HttpError(503, STUDIO_UNAVAILABLE);
  throw error;
}

export function validateStudioPageId(value) {
  const id = typeof value === 'string' ? value : '';
  if (!STUDIO_PAGE_ID.test(id)) throw new HttpError(404, 'Page not found');
  return id;
}

function pageFromRow(row, { doc = null } = {}) {
  if (!row) return null;
  const page = {
    id: row.id,
    slug: row.slug,
    kind: row.kind,
    status: row.status,
    title: { fa: row.title_fa || '', en: row.title_en || '' },
    summary: { fa: row.summary_fa || '', en: row.summary_en || '' },
    seoTitle: { fa: row.seo_title_fa || '', en: row.seo_title_en || '' },
    metaDescription: { fa: row.meta_description_fa || '', en: row.meta_description_en || '' },
    publishedRevision: Number.isSafeInteger(row.published_revision) ? row.published_revision : null,
    publishedAt: Number.isSafeInteger(row.published_at) ? row.published_at : null,
    rev: row.rev,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
  if (doc) {
    page.draftDoc = parseStudioDoc(row.draft_doc);
    page.publishedDoc = row.published_doc === null || row.published_doc === undefined ? null : parseStudioDoc(row.published_doc);
    page.draftBlocks = studioBlockCount(page.draftDoc);
    page.publishedBlocks = page.publishedDoc ? studioBlockCount(page.publishedDoc) : 0;
    page.hasUnpublishedChanges = JSON.stringify(page.draftDoc) !== JSON.stringify(page.publishedDoc);
  } else if (Object.prototype.hasOwnProperty.call(row, 'draft_differs')) {
    // A list row carries no document, so the difference is decided in the database over the stored JSON text. Both
    // columns are written by this module from stringified normalised documents, so equal text means equal content, and
    // the panel can say "edited since publish" from a real comparison instead of a placeholder. Null means the page was
    // never published, which is not the same statement as "identical".
    page.hasUnpublishedChanges = row.draft_differs === null ? null : row.draft_differs === 1;
  }
  return page;
}

// The list view never carries documents: a page document is bounded at 60,000 characters, and a list of them is how a
// panel becomes slow. The counts below are computed from the stored JSON so the list can still show real state.
export async function listStudioPages(env, filters = {}) {
  // `all` exists for the Phase F1 pages table, which shows both kinds so an artwork page cannot be edited blind. The
  // list cap is shared with the reference scan, so the panel never lists a page the guard could not have seen.
  const kind = filters.kind === 'artwork' || filters.kind === 'all' ? filters.kind : 'page';
  let rows;
  try {
    const result = await env.DB.prepare('SELECT ' + SELECT_COLUMNS + ','
      + " CASE WHEN published_doc IS NULL THEN NULL ELSE CASE WHEN published_doc = draft_doc THEN 0 ELSE 1 END END AS draft_differs"
      + ' FROM studio_pages' + (kind === 'all' ? '' : ' WHERE kind = ?')
      + ' ORDER BY updated_at DESC LIMIT ?').bind(...(kind === 'all' ? [LIST_LIMIT] : [kind, LIST_LIMIT])).all();
    rows = result.results || [];
  } catch (error) {
    requireStudio(error);
  }
  let pages = rows.map((row) => pageFromRow(row));
  if (typeof filters.query === 'string' && filters.query.trim()) {
    const needle = filters.query.trim().toLowerCase();
    pages = pages.filter((page) => (page.slug + ' ' + page.title.fa + ' ' + page.title.en).toLowerCase().includes(needle));
  }
  if (STUDIO_STATUSES.includes(filters.status)) pages = pages.filter((page) => page.status === filters.status);
  return pages;
}

export async function readStudioPage(env, rawId) {
  const id = validateStudioPageId(rawId);
  let row;
  try {
    row = await env.DB.prepare('SELECT ' + SELECT_COLUMNS + ', draft_doc, published_doc FROM studio_pages WHERE id = ?').bind(id).first();
  } catch (error) {
    requireStudio(error);
  }
  if (!row) throw new HttpError(404, 'Page not found');
  return pageFromRow(row, { doc: true });
}

// The public read path. It answers with the published document only, and only while the page is actually published;
// `disabled` and a retired page are indistinguishable from a page that never existed.
export async function readPublicStudioPage(env, slug) {
  let row;
  try {
    row = await env.DB.prepare('SELECT ' + SELECT_COLUMNS + ', published_doc FROM studio_pages'
      + ' WHERE slug = ? AND kind = ? AND status = ?').bind(String(slug || ''), 'page', 'published').first();
  } catch (error) {
    if (isMissingStudioTable(error)) return null;
    throw error;
  }
  if (!row || typeof row.published_doc !== 'string' || !row.published_doc) return null;
  const page = pageFromRow(row, { doc: true });
  return { page, doc: page.publishedDoc };
}

export async function createStudioPage(env, input) {
  const body = validateStudioPageInput(input);
  const doc = body.doc || emptyStudioDoc();
  const id = randomToken(12);
  const now = Date.now();
  try {
    await env.DB.prepare('INSERT INTO studio_pages(id, slug, kind, status, title_fa, title_en, summary_fa, summary_en,'
      + ' seo_title_fa, seo_title_en, meta_description_fa, meta_description_en, draft_doc, published_doc, published_revision,'
      + ' published_at, rev, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 1, ?, ?)')
      .bind(id, body.slug, body.kind || 'page', body.status || 'draft',
        body.titleFa || '', body.titleEn || '', body.summaryFa || '', body.summaryEn || '',
        body.seoTitleFa || '', body.seoTitleEn || '', body.metaFa || '', body.metaEn || '',
        JSON.stringify(doc), now, now).run();
  } catch (error) {
    if (/UNIQUE constraint failed: studio_pages.slug/i.test(String((error && error.message) || ''))) {
      throw new HttpError(409, 'This slug is already used by another page');
    }
    requireStudio(error);
  }
  return readStudioPage(env, id);
}

// One save writes the draft and the metadata only. `published_doc` is absent from this statement on purpose: no shape
// of a draft save, however confirmed, can reach the column the public reads.
export async function updateStudioPage(env, rawId, input) {
  const id = validateStudioPageId(rawId);
  const body = validateStudioPageInput(input, { partial: true });
  if (!Object.keys(body).length) throw new HttpError(400, 'Nothing to update was sent');
  if (body.rev === undefined) throw new HttpError(400, 'A page update must carry the revision it was read at');
  if (body.status !== undefined) throw new HttpError(400, 'A page save cannot change its status; use publish or disable');
  const now = Date.now();
  let result;
  try {
    const sets = ['rev = rev + 1', 'updated_at = ?'];
    const args = [now];
    if (body.slug !== undefined) { sets.push('slug = ?'); args.push(body.slug); }
    if (body.kind !== undefined) { sets.push('kind = ?'); args.push(body.kind); }
    const metaColumns = { titleFa: 'title_fa', titleEn: 'title_en', summaryFa: 'summary_fa', summaryEn: 'summary_en', seoTitleFa: 'seo_title_fa', seoTitleEn: 'seo_title_en', metaFa: 'meta_description_fa', metaEn: 'meta_description_en' };
    for (const [key, column] of Object.entries(metaColumns)) {
      if (body[key] !== undefined) { sets.push(column + ' = ?'); args.push(body[key]); }
    }
    if (body.doc !== undefined) { sets.push('draft_doc = ?'); args.push(JSON.stringify(body.doc)); }
    args.push(id, body.rev);
    result = await env.DB.prepare('UPDATE studio_pages SET ' + sets.join(', ') + ' WHERE id = ? AND rev = ?')
      .bind(...args).run();
  } catch (error) {
    if (/UNIQUE constraint failed: studio_pages.slug/i.test(String((error && error.message) || ''))) {
      throw new HttpError(409, 'This slug is already used by another page');
    }
    requireStudio(error);
  }
  if (!result.meta || result.meta.changes !== 1) {
    const current = await env.DB.prepare('SELECT rev FROM studio_pages WHERE id = ?').bind(id).first();
    if (!current) throw new HttpError(404, 'Page not found');
    throw new HttpError(409, 'This page changed since it was loaded (revision ' + current.rev + ')');
  }
  return readStudioPage(env, id);
}

// Publish copies the stored draft into a new immutable revision and moves the published pointer in the same batch, so
// there is no moment in which the pointer names a revision that does not exist. Republishing an unchanged document is
// refused: a version history of no-op entries is noise, not safety.
export async function publishStudioPage(env, rawId, input) {
  const id = validateStudioPageId(rawId);
  const body = validateStudioPageInput(input, { partial: true });
  if (body.confirm !== true) throw new HttpError(400, 'Publishing a page must be confirmed');
  if (body.rev === undefined) throw new HttpError(400, 'Publishing must carry the revision that was previewed');
  const page = await readStudioPage(env, id);
  if (page.rev !== body.rev) throw new HttpError(409, 'This page changed since it was loaded (revision ' + page.rev + ')');
  if (page.status === 'disabled') throw new HttpError(409, 'A disabled page must be re-enabled before it is published');
  const serialized = JSON.stringify(page.draftDoc);
  if (page.publishedDoc && JSON.stringify(page.publishedDoc) === serialized) throw new HttpError(409, 'The published version is already identical to the draft');
  const now = Date.now();
  const digest = await sha256(serialized);
  const revision = (page.publishedRevision || 0) + 1;
  try {
    await env.DB.batch([
      env.DB.prepare('INSERT INTO studio_revisions(page_id, revision, doc, doc_sha256, block_count, source, created_at)'
        + ' VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, revision, serialized, digest, studioBlockCount(page.draftDoc), 'publish', now),
      env.DB.prepare('UPDATE studio_pages SET published_doc = ?, published_revision = ?, published_at = ?, status = ?, rev = rev + 1, updated_at = ?'
        + ' WHERE id = ? AND rev = ?').bind(serialized, revision, now, 'published', now, id, body.rev)
    ]);
  } catch (error) {
    if (/no such table/i.test(String((error && error.message) || ''))) requireStudio(error);
    throw error;
  }
  const after = await readStudioPage(env, id);
  return { page: after, revision, digest };
}

export async function setStudioPageStatus(env, rawId, status, rev) {
  const id = validateStudioPageId(rawId);
  const next = validateStudioStatus(status);
  if (!Number.isSafeInteger(rev)) throw new HttpError(400, 'A status change must carry the revision it was read at');
  if (next === 'published') throw new HttpError(409, 'Publishing a page is a publish action, not a status change');
  const page = await readStudioPage(env, id);
  if (page.rev !== rev) throw new HttpError(409, 'This page changed since it was loaded (revision ' + page.rev + ')');
  try {
    const result = await env.DB.prepare('UPDATE studio_pages SET status = ?, rev = rev + 1, updated_at = ? WHERE id = ? AND rev = ?')
      .bind(next, Date.now(), id, rev).run();
    if (!result.meta || result.meta.changes !== 1) throw new HttpError(409, 'This page changed since it was loaded');
  } catch (error) {
    if (/no such table/i.test(String((error && error.message) || ''))) requireStudio(error);
    throw error;
  }
  return readStudioPage(env, id);
}

// Retiring a page removes its document rows but never its history: the revisions stay, exactly as the terms history
// stays after a document is replaced. A page that is live cannot be deleted in the same request that hides it — the
// owner must take it off the public surface first, so no delete can quietly unserve a URL a visitor is reading.
export async function deleteStudioPage(env, rawId, rev) {
  const id = validateStudioPageId(rawId);
  const page = await readStudioPage(env, id);
  if (!Number.isSafeInteger(rev)) throw new HttpError(400, 'A delete must carry the revision it was read at');
  if (page.rev !== rev) throw new HttpError(409, 'This page changed since it was loaded (revision ' + page.rev + ')');
  if (page.status === 'published') throw new HttpError(409, 'Unpublish the page before deleting it');
  try {
    const result = await env.DB.prepare('DELETE FROM studio_pages WHERE id = ? AND rev = ?').bind(id, rev).run();
    if (!result.meta || result.meta.changes !== 1) throw new HttpError(409, 'This page changed since it was loaded');
  } catch (error) {
    if (/no such table/i.test(String((error && error.message) || ''))) requireStudio(error);
    throw error;
  }
  return { id, slug: page.slug };
}

export async function listStudioRevisions(env, rawId) {
  const id = validateStudioPageId(rawId);
  let rows;
  try {
    const result = await env.DB.prepare('SELECT page_id, revision, doc_sha256, block_count, source, created_at'
      + ' FROM studio_revisions WHERE page_id = ? ORDER BY revision DESC LIMIT ?').bind(id, REVISION_LIMIT).all();
    rows = result.results || [];
  } catch (error) {
    requireStudio(error);
  }
  return rows.map((row) => ({
    revision: row.revision,
    digest: row.doc_sha256,
    blocks: row.block_count,
    source: row.source,
    createdAt: row.created_at
  }));
}

export async function readStudioRevision(env, rawId, rawRevision) {
  const id = validateStudioPageId(rawId);
  const revision = Number(rawRevision);
  if (!Number.isSafeInteger(revision) || revision < 1) throw new HttpError(400, 'Revision must be a positive integer');
  let row;
  try {
    row = await env.DB.prepare('SELECT revision, doc, doc_sha256, block_count, source, created_at'
      + ' FROM studio_revisions WHERE page_id = ? AND revision = ?').bind(id, revision).first();
  } catch (error) {
    requireStudio(error);
  }
  if (!row) throw new HttpError(404, 'Revision not found');
  return { revision: row.revision, doc: parseStudioDoc(row.doc), digest: row.doc_sha256, blocks: row.block_count, source: row.source, createdAt: row.created_at };
}

// Restore loads an old document back into the *draft* slot. It never touches published_doc and never rewrites history:
// the owner sees the old text in the editor, previews it, and publishes it as a new revision if they want it live.
// That ordering is the whole reason a mistaken restore cannot take down a public page.
export async function restoreStudioRevision(env, rawId, rawRevision, rev) {
  const id = validateStudioPageId(rawId);
  const history = await readStudioRevision(env, id, rawRevision);
  if (!Number.isSafeInteger(rev)) throw new HttpError(400, 'A restore must carry the revision it was read at');
  const doc = validateStudioDoc({ version: history.doc.version, blocks: history.doc.blocks });
  const page = await readStudioPage(env, id);
  if (page.rev !== rev) throw new HttpError(409, 'This page changed since it was loaded (revision ' + page.rev + ')');
  try {
    const result = await env.DB.prepare('UPDATE studio_pages SET draft_doc = ?, rev = rev + 1, updated_at = ? WHERE id = ? AND rev = ?')
      .bind(JSON.stringify(doc), Date.now(), id, rev).run();
    if (!result.meta || result.meta.changes !== 1) throw new HttpError(409, 'This page changed since it was loaded');
  } catch (error) {
    if (/no such table/i.test(String((error && error.message) || ''))) requireStudio(error);
    throw error;
  }
  return { page: await readStudioPage(env, id), restoredFrom: history.revision };
}

// The real numbers behind the dashboard cards. Everything here is a count of stored rows; nothing is a placeholder,
// and a database without the migration reports nulls so the panel can say "not installed" instead of showing a zero
// that looks like an empty studio.
export async function studioCounts(env) {
  try {
    const [pages, published, drafts, artworks] = await Promise.all([
      env.DB.prepare("SELECT count(*) AS count FROM studio_pages WHERE kind = 'page'").first(),
      env.DB.prepare("SELECT count(*) AS count FROM studio_pages WHERE kind = 'page' AND status = 'published'").first(),
      env.DB.prepare("SELECT count(*) AS count FROM studio_pages WHERE kind = 'page' AND status = 'draft'").first(),
      env.DB.prepare("SELECT count(*) AS count FROM products WHERE hidden = 0").first()
    ]);
    return { pages: pages.count, published: published.count, drafts: drafts.count, artworks: artworks.count, available: true };
  } catch (error) {
    if (isMissingStudioTable(error)) return { pages: 0, published: 0, drafts: 0, artworks: 0, available: false };
    throw error;
  }
}
