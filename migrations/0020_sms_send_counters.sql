-- TB-1a (FB-MR-01/02): D1 SMS segment counters, reply loop guard, and pro_purchases.receipt_email.
-- ROLLBACK: revert Worker code; optional manual drop: DROP TABLE IF EXISTS sms_send_counters; DROP TABLE IF EXISTS sms_reply_guard;
CREATE TABLE IF NOT EXISTS sms_send_counters (
  scope TEXT NOT NULL, scope_key TEXT NOT NULL, bucket_date TEXT NOT NULL,
  segments INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (scope, scope_key, bucket_date)
);
CREATE TABLE IF NOT EXISTS sms_reply_guard (
  guard_key TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0,
  window_start TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
ALTER TABLE pro_purchases ADD COLUMN receipt_email TEXT;
