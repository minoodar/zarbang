PRAGMA foreign_keys = ON;

-- Bilingual Terms management. The published document becomes data instead of a compile-time constant, so the
-- owner can edit Persian and English text from the admin panel and publish it without a deploy, while consent
-- stays traceable to the exact text a customer saw.
--
-- terms_versions holds one row per *published* version and is append-only: the version id, both texts, the
-- SHA-256 of each text, and the UTC publish instant are all fixed at INSERT time. Two BEFORE triggers refuse
-- UPDATE and DELETE outright, so "immutable" is enforced by the database rather than by the code path that
-- happens to be calling it. Restoring an older version therefore cannot rewrite history; it inserts a new
-- version whose restored_from column names the row the text came from.
--
-- restored_from is plain TEXT, not a REFERENCES column: the audit value is a version id that must remain
-- readable even though the table it points at is deliberately frozen, and keeping it unconstrained means no
-- foreign-key ordering assumption is smuggled into an append-only log.
CREATE TABLE IF NOT EXISTS terms_versions (
  version TEXT PRIMARY KEY CHECK (version GLOB 'zarbang-terms-v[0-9]*'),
  fa_text TEXT NOT NULL CHECK (length(fa_text) BETWEEN 1 AND 20000),
  en_text TEXT NOT NULL CHECK (length(en_text) BETWEEN 1 AND 20000),
  fa_sha256 TEXT NOT NULL CHECK (fa_sha256 GLOB '[0-9a-f][0-9a-f]*'),
  en_sha256 TEXT NOT NULL CHECK (en_sha256 GLOB '[0-9a-f][0-9a-f]*'),
  published_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  restored_from TEXT
);

CREATE INDEX IF NOT EXISTS idx_terms_versions_published_at ON terms_versions(published_at DESC);

CREATE TRIGGER IF NOT EXISTS terms_versions_immutable_update
BEFORE UPDATE ON terms_versions
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'a published terms version is immutable');
END;

CREATE TRIGGER IF NOT EXISTS terms_versions_immutable_delete
BEFORE DELETE ON terms_versions
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'a published terms version is immutable');
END;

-- Which language a customer actually read when they consented. Nullable: every account registered before this
-- migration keeps its existing terms_accepted_at / terms_version values untouched, and no code path invents a
-- language for them.
ALTER TABLE customers ADD COLUMN terms_language TEXT;
