-- Retry safety for guest creation: one key per attempt; a repeat within 10 minutes returns the same guest.
-- ROLLBACK: revert Worker code to 0022_commitment_idempotency_key; optional manual drop: DROP TABLE IF EXISTS guest_attempts;
-- No FOREIGN KEY on user_id: the key is claimed before the user row is written (one batch); account deletion removes rows by user_id.
CREATE TABLE IF NOT EXISTS guest_attempts (
  attempt_key TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
);
