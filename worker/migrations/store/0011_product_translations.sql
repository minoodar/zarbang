-- Additive, nullable bilingual product content. The existing title, description and specs_json columns remain the
-- source of truth and fallback, so every product that existed before this migration keeps rendering unchanged.
-- No existing row is rewritten and no translation is invented.
ALTER TABLE products ADD COLUMN title_fa TEXT;
ALTER TABLE products ADD COLUMN title_en TEXT;
ALTER TABLE products ADD COLUMN description_fa TEXT;
ALTER TABLE products ADD COLUMN description_en TEXT;
ALTER TABLE products ADD COLUMN specs_fa_json TEXT;
ALTER TABLE products ADD COLUMN specs_en_json TEXT;
