PRAGMA foreign_keys = ON;

-- Phase F2 — collections and categories, connected to the catalogue for real (local-only, applied to no deployed database).
--
-- Until now the site had one grouping word and no grouping fact. The studio's `collection` block was free text plus a
-- link, the catalogue had no notion of a series, and nothing anywhere said which works belong together. This file makes
-- that a relation instead of a description, and it does it with one pair of tables rather than two, because a
-- «مجموعه» and a «دسته» are the same thing from the store's point of view — a named set of works — and differ only in
-- two rules that are stated per kind below. A second table per kind would have doubled every query, every panel
-- surface and every invariant for a distinction the Owner makes in words, not in shape.
--
--   1. work_groups is the named set. `kind` splits the two vocabularies the Owner already uses: 'collection' is a
--      curated show (ordered by the Owner, a work may appear in many), 'category' is a facet (an ordering means nothing,
--      and a work carries at most one of them — enforced, because two categories for one work is two answers to
--      «what kind of work is this»). `slug` is unique across both kinds, so one name can never mean two things in a URL.
--   2. work_group_items is the only membership fact. It references products by **id**, not by slug, which is what makes
--      a group survive a rename for free: the studio joins a document to a work by the slug written inside the document,
--      so it needs the Phase F1 guard, and a row that cannot hold a stale name needs no guard at all. Deleting a work
--      leaves the group with one fewer work; that cascade is deliberate and the panel says so before the Owner acts.
--   3. A group's order is the Owner's arrangement, not the catalogue's. Positions are unique per group, and a membership
--      row is never edited in place — a reorder replaces the set, the same rule media images follow (0021) — so a
--      half-applied reorder is never readable.
--   4. Publication is a real state, not a checkbox. A group cannot be created published and cannot be published empty:
--      the trigger refuses both, because a published collection with nothing in it is the one page a visitor is
--      guaranteed to notice as broken.
--
-- No column here holds personal data, a price, or a payment fact. Titles and summaries are the Owner's own words about
-- their own works. Everything is additive: no existing table, row or index is touched. Every statement is CREATE
-- TABLE/INDEX/TRIGGER IF NOT EXISTS, so applying this file twice changes nothing.

CREATE TABLE IF NOT EXISTS work_groups (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('collection', 'category')),
  slug TEXT NOT NULL UNIQUE CHECK (length(slug) BETWEEN 1 AND 80 AND slug GLOB '[a-z0-9]*' AND slug NOT GLOB '*[^a-z0-9-]*'),
  title_fa TEXT NOT NULL CHECK (length(title_fa) BETWEEN 1 AND 120),
  title_en TEXT NOT NULL CHECK (length(title_en) BETWEEN 1 AND 160),
  summary_fa TEXT NOT NULL DEFAULT '' CHECK (length(summary_fa) <= 500),
  summary_en TEXT NOT NULL DEFAULT '' CHECK (length(summary_en) <= 500),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  position INTEGER NOT NULL DEFAULT 0 CHECK (position BETWEEN 0 AND 999),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  CHECK (created_at <= updated_at)
);

CREATE TABLE IF NOT EXISTS work_group_items (
  group_id TEXT NOT NULL REFERENCES work_groups(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 99),
  added_at INTEGER NOT NULL CHECK (added_at >= 0),
  PRIMARY KEY (group_id, product_id)
);

CREATE INDEX IF NOT EXISTS work_groups_list ON work_groups(kind, status, position, id);
CREATE INDEX IF NOT EXISTS work_group_items_group ON work_group_items(group_id, position, product_id);
CREATE INDEX IF NOT EXISTS work_group_items_product ON work_group_items(product_id, group_id);
CREATE UNIQUE INDEX IF NOT EXISTS work_group_items_order ON work_group_items(group_id, position);

-- A group becomes publishable by naming a work first, in this order, in the panel. Creating one already published would
-- mean an empty live section, and publishing an emptied one would mean the same thing arrived at from the other side.
CREATE TRIGGER IF NOT EXISTS work_groups_created_as_draft
BEFORE INSERT ON work_groups
WHEN NEW.status = 'published'
BEGIN
  SELECT RAISE(ABORT, 'a work group is created as a draft and published once it names a work');
END;

CREATE TRIGGER IF NOT EXISTS work_groups_published_needs_a_work
BEFORE UPDATE OF status ON work_groups
WHEN NEW.status = 'published' AND NOT EXISTS (SELECT 1 FROM work_group_items WHERE group_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'a work group with no works cannot be published');
END;

-- Two panel windows on one group must collide, not interleave: every write moves the revision on by exactly one, so a
-- stale save fails the way a stale studio or media save already does.
CREATE TRIGGER IF NOT EXISTS work_groups_revision_advances
BEFORE UPDATE ON work_groups
WHEN NEW.revision <> OLD.revision + 1
BEGIN
  SELECT RAISE(ABORT, 'a work group update advances its revision by exactly one');
END;

CREATE TRIGGER IF NOT EXISTS work_groups_moment_moves_forward
BEFORE UPDATE OF updated_at ON work_groups
WHEN NEW.updated_at < OLD.updated_at
BEGIN
  SELECT RAISE(ABORT, 'a work group cannot be back-stamped');
END;

-- A facet answers «what kind of work is this» once. A work filed under two categories makes every count, filter and
-- grouped page ambiguous, so the database refuses the second one rather than the panel remembering to.
CREATE TRIGGER IF NOT EXISTS work_group_items_one_category_per_work
BEFORE INSERT ON work_group_items
WHEN (SELECT kind FROM work_groups WHERE id = NEW.group_id) = 'category'
  AND EXISTS (SELECT 1 FROM work_group_items AS member JOIN work_groups AS facet ON facet.id = member.group_id
              WHERE member.product_id = NEW.product_id AND facet.kind = 'category')
BEGIN
  SELECT RAISE(ABORT, 'a work carries at most one category');
END;

-- Membership is replaced, never rewritten, exactly like an image link: the Owner's reorder arrives as one set, so a row
-- is either part of the current decision or it is gone.
CREATE TRIGGER IF NOT EXISTS work_group_items_replaced_not_rewritten
BEFORE UPDATE ON work_group_items
BEGIN
  SELECT RAISE(ABORT, 'a work group membership is replaced rather than rewritten');
END;
