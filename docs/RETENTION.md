# Data retention

FocusBro is browser-first: core timer and wellness data stays in browser storage unless a signed-in Pro user deliberately syncs it.

- Legacy cloud sync routes: `/sync/data`, `/sync/devices`, `/sync/history`, and `POST /privacy/delete` are retired (`410 Gone`) with zero live web or mobile callers; `POST /sync/events` remains active for first-party client event ingestion.
- Account deletion: `POST /api/account/delete` (and `/account/delete`) deletes any historical `user_data_snapshots`, `devices`, and `sync_logs` rows alongside account records.
- Sessions and auth tokens: the cron deletes sessions and password-reset / verification tokens one day after they expire (each is dead the moment it expires; the day is a safety margin past the 5-minute refresh window, not a retention period). At most 500 rows per table per tick.
- Analytics events: **395 days** (13 months), ruled by the founder 2026-10-05. The cron purge deletes events older than `ANALYTICS_RETENTION_DAYS` (set to `395` in `wrangler.toml` production vars; whole number, 30 or more). Remove the var to switch the purge off.
- Operational sync/audit logs: retained under the existing operational database policy; they are not served as product history.

The route intentionally deletes synced data only; browser-local data remains under the user's browser controls.
