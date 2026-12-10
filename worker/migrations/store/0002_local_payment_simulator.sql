CREATE TABLE IF NOT EXISTS test_payment_orders (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id),
  amount_toman INTEGER NOT NULL CHECK (amount_toman >= 0),
  gateway_key TEXT NOT NULL DEFAULT 'simulator' CHECK (gateway_key = 'simulator'),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','failed')),
  provider_reference TEXT NOT NULL UNIQUE,
  callback_token_hash TEXT NOT NULL,
  idempotency_key_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  verified_at INTEGER
);
CREATE INDEX IF NOT EXISTS test_payment_orders_created ON test_payment_orders(created_at DESC);
