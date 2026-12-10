-- Visitor identifiers are signed by the Worker and stored only as HMAC-SHA-256 hashes.
-- Heartbeats are accepted at most once every 90 seconds; presence expires after 5 minutes.
-- Visitor identities older than 365 days are excluded from counts and pruned opportunistically
-- when a new identity is recorded. Rate-limit keys are keyed hashes and expire after two hours.
CREATE TABLE IF NOT EXISTS public_visitors (
  visitor_hash TEXT PRIMARY KEY CHECK (length(visitor_hash) = 64),
  first_seen_at INTEGER NOT NULL,
  last_heartbeat_at INTEGER NOT NULL,
  active_until INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_public_visitors_active_until
  ON public_visitors(active_until);

CREATE INDEX IF NOT EXISTS idx_public_visitors_first_seen_at
  ON public_visitors(first_seen_at);

CREATE TABLE IF NOT EXISTS public_visitor_rate_limits (
  rate_key_hash TEXT PRIMARY KEY CHECK (length(rate_key_hash) = 64),
  window_started_at INTEGER NOT NULL,
  request_count INTEGER NOT NULL CHECK (request_count BETWEEN 1 AND 500),
  expires_at INTEGER NOT NULL CHECK (expires_at >= window_started_at)
);

CREATE INDEX IF NOT EXISTS idx_public_visitor_rate_limits_expires_at
  ON public_visitor_rate_limits(expires_at);
