-- Replay protection for TOTP and throttling for sensitive authenticated operations.
ALTER TABLE admins
  ADD COLUMN totp_last_used_step INTEGER;

CREATE TABLE IF NOT EXISTS admin_operation_limits (
  key_hash TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  window_started_at INTEGER NOT NULL,
  locked_until INTEGER
);
