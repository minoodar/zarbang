PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  password_hash TEXT NOT NULL,
  totp_ciphertext TEXT NOT NULL,
  totp_key_version TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS recovery_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash TEXT NOT NULL UNIQUE,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  absolute_expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS sessions_token_hash ON sessions(token_hash);
CREATE INDEX IF NOT EXISTS sessions_active ON sessions(revoked_at, absolute_expires_at);

CREATE TABLE IF NOT EXISTS login_limits (
  key_hash TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  window_started_at INTEGER NOT NULL,
  locked_until INTEGER
);

CREATE TABLE IF NOT EXISTS login_challenges (
  token_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS totp_pending (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  secret_ciphertext TEXT NOT NULL,
  key_version TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS public_entry_rate_limits (
  key_hash TEXT PRIMARY KEY,
  window_started_at INTEGER NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  blocked_until INTEGER
);

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  specs_json TEXT NOT NULL DEFAULT '[]',
  artwork_key TEXT NOT NULL DEFAULT 'art-orbit',
  base_price_toman INTEGER NOT NULL CHECK (base_price_toman >= 0),
  entry_fee_toman INTEGER NOT NULL CHECK (entry_fee_toman >= 0),
  opens_at INTEGER,
  closes_at INTEGER,
  status TEXT NOT NULL CHECK (status IN ('draft','open','ended')),
  hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0,1)),
  display_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS products_public_order ON products(hidden, status, display_order);

CREATE TABLE IF NOT EXISTS site_pages (
  page_key TEXT PRIMARY KEY CHECK (page_key IN ('rules','privacy','refunds','contact')),
  title TEXT NOT NULL,
  markdown TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS site_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS gateways (
  gateway_key TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  mode TEXT NOT NULL DEFAULT 'test' CHECK (mode IN ('test','live')),
  priority INTEGER NOT NULL DEFAULT 1,
  credential_set INTEGER NOT NULL DEFAULT 0 CHECK (credential_set IN (0,1)),
  credentials_ciphertext TEXT,
  credentials_key_version TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS entries (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id),
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  phone_hash TEXT NOT NULL,
  contact_method TEXT NOT NULL CHECK (contact_method IN ('phone','whatsapp','telegram')),
  postal_address TEXT NOT NULL,
  postal_code TEXT NOT NULL,
  entry_status TEXT NOT NULL DEFAULT 'active' CHECK (entry_status IN ('active','cancelled')),
  payment_status TEXT NOT NULL DEFAULT 'pending' CHECK (payment_status IN ('pending','paid','failed','refunded')),
  payment_reference TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(product_id, phone_hash)
);
CREATE INDEX IF NOT EXISTS entries_product_created ON entries(product_id, created_at);
CREATE INDEX IF NOT EXISTS entries_payment_status ON entries(payment_status);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  product_id TEXT NOT NULL REFERENCES products(id),
  key_hash TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  entry_id TEXT NOT NULL REFERENCES entries(id),
  created_at INTEGER NOT NULL,
  PRIMARY KEY(product_id, key_hash)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_log_created ON audit_log(created_at);

CREATE TABLE IF NOT EXISTS gateway_payments (
  id TEXT PRIMARY KEY,
  entry_id TEXT NOT NULL REFERENCES entries(id),
  gateway_key TEXT NOT NULL REFERENCES gateways(gateway_key),
  amount_toman INTEGER NOT NULL CHECK (amount_toman >= 0),
  amount_rial INTEGER NOT NULL CHECK (amount_rial = amount_toman * 10),
  status TEXT NOT NULL CHECK (status IN ('created','pending','paid','failed','cancelled','refunded')),
  provider_reference TEXT,
  callback_key TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  verified_at INTEGER
);
CREATE INDEX IF NOT EXISTS gateway_payments_entry ON gateway_payments(entry_id);

INSERT OR IGNORE INTO site_settings(setting_key, setting_value, updated_at) VALUES
  ('phone', '+98-28-33322811', 0),
  ('address_en', 'Qazvin, Ferdowsi St., Alley 24, No. 251', 0),
  ('address_fa', 'قزوین، خیابان فردوسی، کوچه ۲۴، پلاک ۲۵۱', 0),
  ('default_gateway', 'zibal', 0),
  ('visitors_choose_gateway', '0', 0);

INSERT OR IGNORE INTO site_pages(page_key, title, markdown, updated_at) VALUES
  ('rules', 'Rules', 'Placeholder — the owner will provide the final text.', 0),
  ('privacy', 'Privacy', 'Placeholder — the owner will provide the final text.', 0),
  ('refunds', 'Refunds', 'Placeholder — the owner will provide the final text.', 0),
  ('contact', 'Contact', 'Phone: +98-28-33322811\n\nAddress: Qazvin, Ferdowsi St., Alley 24, No. 251\n\nقزوین، خیابان فردوسی، کوچه ۲۴، پلاک ۲۵۱', 0);

INSERT OR IGNORE INTO gateways(gateway_key, display_name, enabled, mode, priority, updated_at) VALUES
  ('zibal', 'زیبال', 0, 'test', 1, 0);
