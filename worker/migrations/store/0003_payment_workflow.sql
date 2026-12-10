PRAGMA foreign_keys = ON;

-- 1. افزودن ستون‌های تأیید مجوز حالت زنده به جدول درگاه‌ها
ALTER TABLE gateways
  ADD COLUMN live_approved_at INTEGER;

ALTER TABLE gateways
  ADD COLUMN live_approved_by INTEGER REFERENCES admins(id);

-- 2. تکمیل ستون‌های ردیابی تلاش، Idempotency، Callback و خطا در gateway_payments
ALTER TABLE gateway_payments
  ADD COLUMN attempt_no INTEGER NOT NULL DEFAULT 1
  CHECK (attempt_no >= 1);

ALTER TABLE gateway_payments
  ADD COLUMN request_idempotency_hash TEXT;

ALTER TABLE gateway_payments
  ADD COLUMN callback_key_hash TEXT;

ALTER TABLE gateway_payments
  ADD COLUMN provider_result_code INTEGER;

ALTER TABLE gateway_payments
  ADD COLUMN provider_status INTEGER;

ALTER TABLE gateway_payments
  ADD COLUMN callback_received_at INTEGER;

ALTER TABLE gateway_payments
  ADD COLUMN verification_attempts INTEGER NOT NULL DEFAULT 0
  CHECK (verification_attempts >= 0);

ALTER TABLE gateway_payments
  ADD COLUMN failure_code TEXT
  CHECK (
    failure_code IS NULL OR failure_code IN (
      'request_rejected',
      'verification_unpaid',
      'amount_mismatch',
      'order_mismatch',
      'callback_invalid',
      'provider_unavailable'
    )
  );

ALTER TABLE gateway_payments
  ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;

-- 3. همگام‌سازی زمان به‌روزرسانی و شمارهٔ تلاش پایدار برای رکوردهای موجود
UPDATE gateway_payments
SET updated_at = created_at
WHERE updated_at = 0;

UPDATE gateway_payments
SET attempt_no = (
  SELECT COUNT(*)
  FROM gateway_payments AS prior
  WHERE prior.entry_id = gateway_payments.entry_id
    AND (
      prior.created_at < gateway_payments.created_at
      OR (
        prior.created_at = gateway_payments.created_at
        AND prior.id <= gateway_payments.id
      )
    )
);

-- 4. ایندکس‌ها و قیدهای یکتایی برای جلوگیری از تکرار و تسریع گزارش‌گیری
CREATE UNIQUE INDEX IF NOT EXISTS gateway_payments_entry_attempt
  ON gateway_payments(entry_id, attempt_no);

CREATE UNIQUE INDEX IF NOT EXISTS gateway_payments_entry_idempotency
  ON gateway_payments(entry_id, request_idempotency_hash)
  WHERE request_idempotency_hash IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS gateway_payments_callback_key_hash
  ON gateway_payments(callback_key_hash)
  WHERE callback_key_hash IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS gateway_payments_provider_reference
  ON gateway_payments(gateway_key, provider_reference)
  WHERE provider_reference IS NOT NULL;

CREATE INDEX IF NOT EXISTS gateway_payments_status_created
  ON gateway_payments(status, created_at DESC);

-- 5. محافظ سطح دیتابیس: تبدیل entry به paid فقط پس از ثبت verify موفق
CREATE TRIGGER IF NOT EXISTS entries_paid_requires_verified_payment
BEFORE UPDATE OF payment_status ON entries
WHEN NEW.payment_status = 'paid'
  AND OLD.payment_status <> 'paid'
  AND NOT EXISTS (
    SELECT 1
    FROM gateway_payments AS gp
    WHERE gp.entry_id = NEW.id
      AND gp.status = 'paid'
      AND gp.verified_at IS NOT NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'paid entry requires verified payment');
END;