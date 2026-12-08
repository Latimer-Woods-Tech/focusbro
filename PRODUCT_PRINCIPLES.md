Product Principles for FocusBro
=================================

Purpose
-------
FocusBro (`focusbro.net`) is a promise-first commitment and check-in accountability companion, supported by lightweight focus and recovery aids. This document records the product, copy, privacy, and reliability invariants enforced in the FocusBro codebase.

The Design Law (`api/src/design-law.js`)
----------------------------------------
FocusBro enforces one canonical copy lexicon across consumer and coach surfaces via `scanDesignLaw()` and `assertDesignLawClean()` in `api/src/design-law.js`:

- **Warm ally voice:** FocusBro copy speaks as a steady ally glad the person showed up, rather than an authority tallying misses. Copy violations fail automated unit tests in `api/src/__tests__/`.
- **Zero clinical or treatment claims:** Consumer and coach copy excludes diagnostic, treatment, cure, therapy, or medication claims (`TREATMENT_CLAIM_PATTERNS`).
- **Zero `"AI"` branding:** User-facing surfaces exclude standalone `"AI"` marketing terms (`AI_BRANDING`).
- **Consumer ADHD boundary:** Bare `"ADHD"` is excluded from consumer app surfaces (`ADHD_WORD`) so daily check-ins avoid clinical labeling; `"ADHD"` appears only on research-grounded SEO/guide pages and coach-pitch surfaces (`allowAdhd: true`).
- **Tokenized text contrast:** Resting typography uses explicit AA/AAA color tokens rather than `opacity` dimming (`findDimmedTextRules()`).

No-Shame / Anti-Shame Rule
--------------------------
FocusBro structures accountability around personal agency rather than guilt:

- **Guilt-free skip, reschedule, pause, and opt-out:** Check-in flows provide friction-free "not yet" and "later" rescheduling, snoozing, commitment pausing, and notification or SMS opt-out (`STOP` or `/me/` controls) without punitive messaging.
- **No streak-shaming or zero-reset counters:** Kept words accumulate as an only-climbing total. Quiet stretches do not render `"0 in a row"`, `"broken streak"`, `"back to zero"`, `"missed"`, `"falling behind"`, or `"no-show"` (`SHAME_PATTERNS`), and coach views summarize momentum without miss tallies.
- **No dark-pattern lockouts:** Focus tools and the native Android/iOS Morning Ritual Lock (Mechanism A) release immediately when routine steps finish and retain explicit disable and emergency-exit paths. Website-only `$9.99` one-time FocusBro Pro is excluded from native app purchase surfaces.
- **Calm crisis support on distress words:** When a commitment title matches acute hopelessness or self-harm phrasing (`isDistressSignalingWord` in `api/src/accountability.js`), the commitment saves normally with calm neutral confirmation and 988 Suicide & Crisis Lifeline details (`distressSupportCopy`), lock-screen notifications use neutral text without echoing the phrase, and console/analytics pipelines omit the raw text.

System & Engineering Invariants
-------------------------------

- **User-first clarity:** Core flows emphasize low friction, clear next actions, and immediate state feedback.
- **Privacy-by-default & processor parity:** Signed-out tool data stays in browser `localStorage`, and `api/src/privacy.js`, `public/privacy.html`, and the in-app `#privacyContent` modal stay synchronized with the processors active in runtime code (Cloudflare, Stripe, Telnyx when SMS is enabled, Resend for account email, Google Fonts, and PII-scrubbed Sentry when configured).
- **Accessibility:** Surfaces provide semantic landmarks, keyboard operability, viewport-consistent accessible names (WCAG 2.5.3), ARIA status regions, and dark/light theme contrast tested in `api/src/__tests__/`.
- **Lightweight delivery:** Web views render without heavy client frameworks, using progressive enhancement and resilient network error handling.
- **Observability & safe defaults:** `/health` exposes schema parity and delivery-cron telemetry, Sentry error envelopes pass through PII redaction, `.github/scripts/prod-smoke.mjs` probes live GET endpoints and auth boundaries, and outbound Pro SMS in production (`SMS_OUTBOUND_ENABLED="1"` in `wrangler.toml` on 10DLC `MNO_PROVISIONED` sender `+17176070456`) is gated by `SMS_OUTBOUND_ENABLED === '1'` in `api/src/sms-gate.js` (`"0"` serves as an immediate default-off kill switch) and atomic fail-closed D1 segment caps in `migrations/0020_sms_send_counters.sql`.
- **Environment isolation:** Non-production scopes in `wrangler.toml` use zeroed placeholder resource IDs while production D1 operations target `[env.production]` (`--env production`).
- **Automated verification:** Copy surfaces, privacy disclosures, route boundaries, and operational probes are backed by unit and proof-of-rejection tests under `api/src/__tests__/` and `.github/scripts/prod-smoke.test.mjs`.
