PRAGMA foreign_keys = ON;

-- Phase E4 supplement — the media library (local-only, not applied to any deployed database).
--
-- Everything the project shows as an image today is one of three generative CSS plates (art-orbit, art-fold,
-- art-still) drawn from a key stored on the product row. There is no byte storage, no upload route, and no image
-- column anywhere: the tests in test/studio-panel.test.js pinned that absence on purpose, because a photo column
-- would need somewhere to put the photo. This file supplies that somewhere — and only that. It describes where a
-- picture lives and what it is; it never holds the picture, because the platform question of where bytes may live
-- (docs/media-storage-platform-review.md) is still an open Owner decision and no bucket, KV namespace or R2 binding
-- has been created or authorized.
--
--   1. media_assets is a statement about bytes that exist somewhere else. One row names a file by its SHA-256 digest,
--      its format, its real pixel dimensions and its length, and points at the object key those facts imply. The
--      digest is UNIQUE, so the same picture cannot be filed twice under two labels — a duplicate is the same bytes
--      and therefore the same row.
--   2. The object key is derived, not chosen. It is 'media/' + digest + '.' + the extension of the declared format,
--      enforced by trigger, so a row can never claim to point at another picture's storage, and no caller-supplied
--      string can become a path. Changing the format or the digest later would leave the old bytes behind under a
--      new name, so those columns are frozen after insert: a different picture is a new asset, exactly as a corrected
--      payment is a new attempt (0020).
--   3. media_product_links is the only relationship recorded here: which artwork uses which picture, in which slot
--      (main, cover, or one position of the gallery). One main and one cover per artwork, one slot per picture per
--      artwork, gallery positions unique — all database-enforced, because the panel is not the only thing that will
--      ever read this table.
--   4. Deletion is dependency-aware. An asset still named by an artwork cannot be dropped (media_assets_undeleted_
--      while_in_use); detaching is an explicit act, after which the metadata row can go. A link row is never edited
--      in place — a reorder replaces the set — so the history of an artwork's images is written by the audit log and
--      not by rewriting join rows.
--
-- No column here holds personal data, and none holds file contents. Labels and alt text are the Owner's own words
-- about their own work. Every statement is CREATE TABLE/INDEX/TRIGGER IF NOT EXISTS, so applying this file twice
-- changes nothing.

CREATE TABLE IF NOT EXISTS media_assets (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
  alt_en TEXT CHECK (alt_en IS NULL OR length(alt_en) BETWEEN 1 AND 200),
  alt_fa TEXT CHECK (alt_fa IS NULL OR length(alt_fa) BETWEEN 1 AND 200),
  format TEXT NOT NULL CHECK (format IN ('png', 'jpeg', 'webp', 'avif')),
  byte_length INTEGER NOT NULL CHECK (byte_length > 0 AND byte_length <= 26214400),
  width_px INTEGER NOT NULL CHECK (width_px BETWEEN 1 AND 8192),
  height_px INTEGER NOT NULL CHECK (height_px BETWEEN 1 AND 8192),
  sha256 TEXT NOT NULL UNIQUE CHECK (length(sha256) = 64 AND sha256 GLOB '[0-9a-f][0-9a-f]*'),
  object_key TEXT NOT NULL UNIQUE CHECK (length(object_key) BETWEEN 10 AND 200 AND object_key GLOB 'media/[0-9a-f]*'),
  added_at INTEGER NOT NULL CHECK (added_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  CHECK (width_px * height_px <= 40000000)
);

CREATE TABLE IF NOT EXISTS media_product_links (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES media_assets(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  slot TEXT NOT NULL CHECK (slot IN ('main', 'cover', 'gallery')),
  position INTEGER NOT NULL DEFAULT 0 CHECK (position BETWEEN 0 AND 24),
  created_at INTEGER NOT NULL CHECK (created_at >= 0)
);

CREATE INDEX IF NOT EXISTS media_assets_added ON media_assets(added_at DESC, id);
CREATE INDEX IF NOT EXISTS media_product_links_product ON media_product_links(product_id, slot, position, id);
CREATE UNIQUE INDEX IF NOT EXISTS media_product_links_single_main ON media_product_links(product_id) WHERE slot = 'main';
CREATE UNIQUE INDEX IF NOT EXISTS media_product_links_single_cover ON media_product_links(product_id) WHERE slot = 'cover';
CREATE UNIQUE INDEX IF NOT EXISTS media_product_links_single_asset ON media_product_links(product_id, asset_id);
CREATE UNIQUE INDEX IF NOT EXISTS media_product_links_gallery_order ON media_product_links(product_id, position) WHERE slot = 'gallery';

-- The key is read off the digest, so it cannot be pointed at somebody else's bytes and cannot become a path.
CREATE TRIGGER IF NOT EXISTS media_assets_object_key_is_derived
BEFORE INSERT ON media_assets
WHEN NEW.object_key <> 'media/' || NEW.sha256 || '.' || CASE NEW.format WHEN 'jpeg' THEN 'jpg' ELSE NEW.format END
BEGIN
  SELECT RAISE(ABORT, 'a media object key is the digest of the bytes it names');
END;

CREATE TRIGGER IF NOT EXISTS media_assets_moment_is_recorded
BEFORE INSERT ON media_assets
WHEN NEW.updated_at < NEW.added_at
BEGIN
  SELECT RAISE(ABORT, 'a media asset cannot be updated before it was added');
END;

-- What the row says about the file is a claim about bytes that do not change. Re-describing them in place would leave
-- the old object at the old key with a row that denies it; a different picture is a new asset that gets reattached.
CREATE TRIGGER IF NOT EXISTS media_assets_bytes_are_final
BEFORE UPDATE OF sha256, byte_length, width_px, height_px, format, object_key, added_at ON media_assets
WHEN NEW.sha256 <> OLD.sha256 OR NEW.byte_length <> OLD.byte_length OR NEW.width_px <> OLD.width_px
  OR NEW.height_px <> OLD.height_px OR NEW.format <> OLD.format OR NEW.object_key <> OLD.object_key
  OR NEW.added_at <> OLD.added_at
BEGIN
  SELECT RAISE(ABORT, 'the file a media asset describes cannot be rewritten in place');
END;

-- Metadata the Owner edits (label, alt text) is versioned and datable, the way a studio document is: every write
-- moves the revision on by one, so a stale panel window collides instead of overwriting, and nothing can be
-- back-stamped into an earlier moment.
CREATE TRIGGER IF NOT EXISTS media_assets_revision_advances
BEFORE UPDATE ON media_assets
WHEN NEW.revision <> OLD.revision + 1
BEGIN
  SELECT RAISE(ABORT, 'a media asset update advances its revision by exactly one');
END;

CREATE TRIGGER IF NOT EXISTS media_assets_moment_moves_forward
BEFORE UPDATE OF updated_at ON media_assets
WHEN NEW.updated_at < OLD.updated_at
BEGIN
  SELECT RAISE(ABORT, 'a media asset cannot be back-stamped');
END;

-- An asset the panel is showing against an artwork is in use. Removing the description while it is attached would
-- leave a dangling slot, so the Owner detaches first and the removal is a deliberate two-step.
CREATE TRIGGER IF NOT EXISTS media_assets_undeleted_while_in_use
BEFORE DELETE ON media_assets
WHEN EXISTS (SELECT 1 FROM media_product_links WHERE asset_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'a media asset still attached to an artwork must be detached first');
END;

-- Only the gallery is ordered. Main and cover are single slots, and giving them a position would suggest a second
-- main image can exist at position 1.
CREATE TRIGGER IF NOT EXISTS media_product_links_position_is_gallery_only
BEFORE INSERT ON media_product_links
WHEN NEW.slot <> 'gallery' AND NEW.position <> 0
BEGIN
  SELECT RAISE(ABORT, 'only gallery images carry a position');
END;

-- A link is replaced, never edited: the panel rewrites the whole set of images for one artwork in a single batch, so
-- a join row is either the current decision or it is gone.
CREATE TRIGGER IF NOT EXISTS media_product_links_immutable
BEFORE UPDATE ON media_product_links
BEGIN
  SELECT RAISE(ABORT, 'an artwork image link is replaced rather than rewritten');
END;
