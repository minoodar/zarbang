-- Isolated preview database schema and fictional seed data.
--
-- This database is bound only by the preview Worker as PREVIEW_DB. It deliberately contains no customer, session,
-- entry, payment, admin, audit, rate-limit or visitor tables. Every row below is fictional preview copy; no real
-- product, contact detail or site_mode switch is stored here.

CREATE TABLE products (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  specs_json TEXT NOT NULL DEFAULT '[]',
  artwork_key TEXT NOT NULL CHECK (artwork_key IN ('art-orbit', 'art-fold', 'art-still')),
  base_price_toman INTEGER NOT NULL CHECK (base_price_toman >= 0),
  entry_fee_toman INTEGER NOT NULL CHECK (entry_fee_toman >= 0),
  opens_at INTEGER,
  closes_at INTEGER,
  status TEXT NOT NULL CHECK (status IN ('draft', 'open', 'ended')),
  hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
  display_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  title_fa TEXT,
  title_en TEXT,
  description_fa TEXT,
  description_en TEXT,
  specs_fa_json TEXT,
  specs_en_json TEXT
);

CREATE TABLE site_pages (
  page_key TEXT PRIMARY KEY CHECK (page_key IN ('rules', 'privacy', 'refunds', 'contact')),
  title TEXT NOT NULL,
  markdown TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE site_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT INTO products (
  id, slug, title, description, specs_json, artwork_key, base_price_toman, entry_fee_toman,
  opens_at, closes_at, status, hidden, display_order, created_at, updated_at,
  title_fa, title_en, description_fa, description_en, specs_fa_json, specs_en_json
) VALUES
  (
    'preview-orbit-vessel', 'preview-orbit-vessel', 'Preview Orbit Vessel', 'Fictional preview object for the owner-only full-site preview.',
    '[{"label":"Material","value":"Preview polymer"},{"label":"Edition","value":"Fictional run"}]', 'art-orbit', 1200000, 25000,
    NULL, NULL, 'open', 0, 1, 1767225600000, 1767225600000,
    'ظرف مداری نمونه', 'Preview Orbit Vessel', 'شیء خیالی برای پیش‌نمایش کامل سایت.',
    'Fictional preview object for the owner-only full-site preview.',
    '[{"label":"متریال","value":"پلیمر نمونه"},{"label":"ویرایش","value":"نسخهٔ خیالی"}]',
    '[{"label":"Material","value":"Preview polymer"},{"label":"Edition","value":"Fictional run"}]'
  ),
  (
    'preview-fold-study', 'preview-fold-study', 'Preview Fold Study', 'Fictional folded study shown only inside the preview database.',
    '[{"label":"Material","value":"Preview paper"},{"label":"Scale","value":"Tabletop"}]', 'art-fold', 1800000, 30000,
    NULL, NULL, 'open', 0, 2, 1767225600000, 1767225600000,
    'مطالعهٔ تاشو نمونه', 'Preview Fold Study', 'مطالعهٔ تاشوی خیالی که فقط در پایگاه پیش‌نمایش دیده می‌شود.',
    'Fictional folded study shown only inside the preview database.',
    '[{"label":"متریال","value":"کاغذ نمونه"},{"label":"مقیاس","value":"روی میز"}]',
    '[{"label":"Material","value":"Preview paper"},{"label":"Scale","value":"Tabletop"}]'
  ),
  (
    'preview-still-form', 'preview-still-form', 'Preview Still Form', 'Fictional still form for checking the preview catalog layout.',
    '[{"label":"Material","value":"Preview resin"},{"label":"Finish","value":"Matte"}]', 'art-still', 950000, 20000,
    NULL, NULL, 'open', 0, 3, 1767225600000, 1767225600000,
    'فرم ساکن نمونه', 'Preview Still Form', 'فرم ساکن خیالی برای بررسی چیدمان فهرست پیش‌نمایش.',
    'Fictional still form for checking the preview catalog layout.',
    '[{"label":"متریال","value":"رزین نمونه"},{"label":"پرداخت","value":"مات"}]',
    '[{"label":"Material","value":"Preview resin"},{"label":"Finish","value":"Matte"}]'
  );

INSERT INTO site_pages (page_key, title, markdown, updated_at) VALUES
  ('rules', 'Preview Rules', 'Fictional preview copy of the rules page. Nothing here is a live policy.', 1767225600000),
  ('privacy', 'Preview Privacy', 'Fictional preview copy of the privacy page. No customer data exists in the preview database.', 1767225600000),
  ('refunds', 'Preview Refunds', 'Fictional preview copy of the refunds page. No payment flow is reachable from the preview.', 1767225600000),
  ('contact', 'Preview Contact', 'Fictional preview contact page. This address and phone number are placeholders.', 1767225600000);

INSERT INTO site_settings (setting_key, setting_value, updated_at) VALUES
  ('public_default_language', 'fa', 1767225600000),
  ('public_font_fa', 'vazirmatn', 1767225600000),
  ('public_font_en', 'inter', 1767225600000),
  ('phone', '+1 555 0100', 1767225600000),
  ('address_en', 'Preview only - no real address', 1767225600000),
  ('address_fa', 'فقط پیش‌نمایش - نشانی واقعی نیست', 1767225600000),
  ('enamad_config', '{"id":"0","code":"preview00","enabled":false}', 1767225600000);
