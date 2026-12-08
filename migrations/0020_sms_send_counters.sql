-- Slice TB-1a (FB-MR-01 + FB-MR-02 / #443, #466, #467):
--   1. sms_send_counters: atomic fail-closed D1 billed-segment counters.
--   2. sms_reply_guard: inbound webhook reply loop guard (per-checkin unclear + per-phone 60m).
--   3. pro_purchases.receipt_email: buyer receipt email recorded on checkout reconcile (#467).
--
-- ROLLBACK: revert the Worker code (the additive tables and nullable receipt_email
--           column are ignored by older code). To drop the counter tables manually:
--           DROP TABLE IF EXISTS sms_send_counters;
--           DROP TABLE IF EXISTS sms_reply_guard;
CREATE TABLE IF NOT EXISTS sms_send_counters (
  scope TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  bucket_date TEXT NOT NULL,
  segments INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (scope, scope_key, bucket_date)
);

CREATE TABLE IF NOT EXISTS sms_reply_guard (
  guard_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  window_start TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

ALTER TABLE pro_purchases ADD COLUMN receipt_email TEXT;
