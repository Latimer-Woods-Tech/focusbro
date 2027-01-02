-- Retry safety for "Give my word": one key per typed submission; a repeat returns the saved word.
-- ROLLBACK: revert Worker code to 0021_mobile_push_tokens; optional manual drop: DROP INDEX IF EXISTS idx_commitments_idem; ALTER TABLE commitments DROP COLUMN idempotency_key;
ALTER TABLE commitments ADD COLUMN idempotency_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_commitments_idem ON commitments(user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
