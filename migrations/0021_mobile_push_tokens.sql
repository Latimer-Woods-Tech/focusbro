-- TB-4 (FB-MR1 wire-fcm-cross-device-push): Cross-device mobile FCM push tokens.
-- ROLLBACK: revert Worker code to 0020_sms_send_counters; optional manual drop: DROP INDEX IF EXISTS idx_mobile_push_tokens_session_id; DROP INDEX IF EXISTS idx_mobile_push_tokens_user_id; DROP TABLE IF EXISTS mobile_push_tokens;
CREATE TABLE IF NOT EXISTS mobile_push_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  platform TEXT NOT NULL CHECK (platform IN ('android', 'ios')),
  session_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_mobile_push_tokens_user_id ON mobile_push_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_mobile_push_tokens_session_id ON mobile_push_tokens(session_id);
