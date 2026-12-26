PRAGMA foreign_keys = ON;

-- Phase D: the design studio. Page documents become data instead of shipped markup, so the owner can build, revise
-- and publish a public page from the admin panel without a deploy.
--
-- Three states stay in three places, exactly as the Terms surface does:
--   draft     — studio_pages.draft_doc. Freely re-writable, never customer-facing, and the only thing a preview reads.
--   published — studio_pages.published_doc, copied server-side from the draft at publish time, plus one immutable
--               row in studio_revisions per publish. A public read only ever sees published_doc.
--   history   — studio_revisions. Append-only: two BEFORE triggers reject UPDATE and DELETE, so a version that was
--               served cannot be rewritten after the fact by any code path. One row exists per publish, and only per
--               publish: restoring an old version loads its text back into the draft slot and is recorded in the audit
--               log, so the history stays a list of what visitors could actually be served.
--
-- page_id is plain TEXT, not a REFERENCES column. The revision table is a history log that must stay readable after
-- the owner retires a page, and keeping it unconstrained avoids smuggling a foreign-key ordering assumption into an
-- append-only record.
--
-- Nothing in this migration touches a money column, a customer row, an operational switch or the site mode. Publishing
-- a page is not a capability: a closed site answers every studio route as if no page existed.
CREATE TABLE IF NOT EXISTS studio_pages (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE CHECK (length(slug) BETWEEN 1 AND 80 AND slug GLOB '[a-z0-9]*' AND slug NOT GLOB '*[^a-z0-9-]*'),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'ready', 'published', 'disabled')),
  kind TEXT NOT NULL DEFAULT 'page' CHECK (kind IN ('page', 'artwork')),
  title_fa TEXT NOT NULL DEFAULT '',
  title_en TEXT NOT NULL DEFAULT '',
  summary_fa TEXT NOT NULL DEFAULT '',
  summary_en TEXT NOT NULL DEFAULT '',
  seo_title_fa TEXT NOT NULL DEFAULT '',
  seo_title_en TEXT NOT NULL DEFAULT '',
  meta_description_fa TEXT NOT NULL DEFAULT '',
  meta_description_en TEXT NOT NULL DEFAULT '',
  draft_doc TEXT NOT NULL CHECK (length(draft_doc) BETWEEN 2 AND 60000),
  published_doc TEXT,
  published_revision INTEGER,
  published_at INTEGER,
  rev INTEGER NOT NULL DEFAULT 1 CHECK (rev >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS studio_pages_public ON studio_pages(status, slug);
CREATE INDEX IF NOT EXISTS studio_pages_kind ON studio_pages(kind, updated_at);

CREATE TABLE IF NOT EXISTS studio_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  page_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  doc TEXT NOT NULL,
  doc_sha256 TEXT NOT NULL CHECK (doc_sha256 GLOB '[0-9a-f][0-9a-f]*'),
  block_count INTEGER NOT NULL CHECK (block_count >= 0),
  source TEXT NOT NULL CHECK (source = 'publish'),
  created_at INTEGER NOT NULL,
  UNIQUE (page_id, revision)
);
CREATE INDEX IF NOT EXISTS studio_revisions_page_revision ON studio_revisions(page_id, revision DESC);
CREATE INDEX IF NOT EXISTS studio_revisions_created ON studio_revisions(created_at);

CREATE TRIGGER IF NOT EXISTS studio_revisions_immutable_update
BEFORE UPDATE ON studio_revisions
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'a published studio revision is immutable');
END;

CREATE TRIGGER IF NOT EXISTS studio_revisions_immutable_delete
BEFORE DELETE ON studio_revisions
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'a published studio revision is immutable');
END;
