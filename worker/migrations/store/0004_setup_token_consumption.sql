CREATE TABLE IF NOT EXISTS setup_token_consumptions (
  token_hash TEXT PRIMARY KEY CHECK (length(token_hash) = 64),
  consumed_at INTEGER NOT NULL
);
