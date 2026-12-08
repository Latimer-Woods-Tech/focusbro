---
last_updated: "2026-12-08"
---

# FocusBro Service Level Objectives (SLO)

This document defines the production reliability targets, error budget, rollback triggers, and privacy-safe error telemetry for FocusBro (`https://focusbro.net` and `net.focusbro.app`).

## 1. Service Level Indicators & Objectives

| Surface | SLI Definition | Objective (Rolling 30 Days) | Canonical Probe |
| --- | --- | --- | --- |
| **HTTP Availability** (`/health` and `/api/*`) | Proportion of valid HTTP requests returning non-5xx responses (`status < 500`) at `https://focusbro.net` | **99.9%** | `GET https://focusbro.net/health` |
| **Check-In Cron Freshness** | Elapsed time since the last completed scheduled delivery pass (`cron.last_tick`) | **<= 10 minutes** (`cron.stale === false`) | `GET https://focusbro.net/health` (`cron.stale`) |
| **Check-In Delivery Correctness** | Consecutive scheduled passes where every due delivery attempt failed (`cron.fail_streak`) | **< 3 consecutive ticks** (`cron.delivery_degraded === false`) | `GET https://focusbro.net/health` (`cron.delivery_degraded`) |

## 2. Error Budget

- **HTTP Availability Error Budget:** **0.1%** of requests over a rolling 30-day window (equivalent to **43.2 minutes** of complete unavailability per 30 days).
- **Cron Freshness Budget:** `CRON_STALE_SECONDS` is pinned at **600 seconds (10 minutes)**. Any gap exceeding 10 minutes flips `cron.stale` to `true` on `/health` so external synthetic monitoring alerts immediately.
- **Budget Burn Policy:** When more than 50% of the 30-day error budget is consumed within 7 days, feature work pauses in favor of reliability fixes and regression tests.

## 3. Rollback Triggers

Initiate an immediate rollback (redeploy prior green release via Wrangler / GitHub Actions) when any of the following hold after a deploy:

1. `GET https://focusbro.net/health` returns non-`200` or `build_sha` does not match the release SHA.
2. `schema_in_step === false` on `GET https://focusbro.net/health` after the first post-deploy cron tick (D1 migration drift).
3. Sustained HTTP `5xx` rate exceeds **1%** over 5 minutes, or Sentry records a recurring unhandled exception spike tied to the new `build_sha`.
4. `cron.stale === true` (> 10 minutes without a completed tick) or `cron.delivery_degraded === true` (`fail_streak >= 3`).

## 4. PII-Scrubbed Error Reporting (Sentry)

- The Worker reports unhandled `fetch()` and `scheduled()` exceptions via `reportErrorToSentry` in `api/src/index.js` when `env.SENTRY_DSN` is configured.
- **Fail-open guarantee:** When `env.SENTRY_DSN` is unset, invalid, or unreachable, reporting resolves silently as a no-op and never blocks or fails a user request or cron pass.
- **Zero-PII boundary:** Before any envelope leaves the Worker, `scrubSentryPii` redacts email addresses, E.164/national phone numbers, `Bearer` tokens, and JWTs. Request bodies, query strings, cookies, and user commitment text are never attached to error payloads.
