Product Principles for FocusBro
=================================

Purpose
-------
FocusBro (`focusbro.net`) is a promise-first commitment and check-in accountability companion, supported by lightweight focus and recovery aids. These principles govern product, copy, design, and engineering decisions so every surface upholds trust, safety, and follow-through.

The Design Law (`api/src/design-law.js`)
----------------------------------------
FocusBro enforces one canonical copy law across every consumer and coach surface via `scanDesignLaw()` and `assertDesignLawClean()` in `api/src/design-law.js`:

- **Warm ally voice:** FocusBro sounds like a ride-or-die ally glad you showed up — never a boss tallying failures. Copy defects are treated as functional bugs, not style preferences.
- **No clinical or treatment claims:** Consumer and coach surfaces never claim to diagnose, treat, cure, or act as therapy or medication (`TREATMENT_CLAIM_PATTERNS`).
- **No `"AI"` branding:** User-facing copy never markets FocusBro with standalone `"AI"` buzzwords (`AI_BRANDING`).
- **ADHD boundary:** Bare `"ADHD"` is prohibited in consumer app copy (`ADHD_WORD`) so daily check-ins never read as a clinical label; it is permitted only in research-grounded SEO/guides and the coach pitch (`allowAdhd: true`).
- **Auditable contrast, never opacity-dimmed text:** Resting text uses explicit AA/AAA color tokens rather than `opacity` dimming (`findDimmedTextRules()`).

Strict No-Shame / Anti-Shame Rule
---------------------------------
Accountability in FocusBro works through warmth and agency, never guilt:

- **Guilt-free skip, reschedule, pause, and turn-off:** Every check-in offers friction-free "not yet" / "later" rescheduling, snoozing, pausing, or turning notifications/texts off (`STOP` or `/me/` controls) without scolding, friction traps, or blame.
- **Never streak-shaming or resetting to zero:** Kept words are an only-climbing record. Quiet stretches never print `"0 in a row"`, `"broken streak"`, `"back to zero"`, `"missed"`, `"falling behind"`, or `"no-show"` (`SHAME_PATTERNS`), and coach dashboards report momentum rather than miss tallies.
- **Never dark-pattern lockouts:** Focus aids and the native Android/iOS Morning Ritual Lock (Mechanism A) help users start intentionally without trapping them — native lock flows release immediately upon step completion and preserve clear opt-out, disable, and emergency-exit paths. Website-only `$9.99` one-time FocusBro Pro is never sold or teased inside the native app.
- **Calm crisis support on distress words:** If a commitment word signals acute hopelessness or self-harm (`isDistressSignalingWord` in `api/src/accountability.js`), FocusBro never blocks or shames the user, replaces upbeat hype with calm neutral confirmation and 988 Suicide & Crisis Lifeline support (`distressSupportCopy`), never echoes distress text on lock-screen notifications, and never logs the raw phrase to console or analytics.

Core Product & Engineering Principles
-------------------------------------

- **User-first clarity:** Build for real follow-through — reduced friction, clear next steps, and predictable feedback in seconds.
- **Privacy-by-default & truthful disclosures:** Collect the minimum data needed, keep core tool state local-first in the browser when signed out, and ensure `api/src/privacy.js`, `public/privacy.html`, and the in-app privacy modal describe the exact processors used in code (Cloudflare, Stripe, Telnyx when SMS is enabled, Resend for account email, Google Fonts, and PII-scrubbed Sentry when configured) — nothing more and nothing less.
- **Accessibility and inclusivity:** Ship semantic HTML, keyboard navigation, viewport-accurate accessible names (WCAG 2.5.3), ARIA live regions where appropriate, and high color contrast in both dark and light themes.
- **Lightweight & reliable:** Prefer small, fast experiences with zero unnecessary client frameworks, progressive enhancement, and clean recovery on flaky networks.
- **Observability & safe defaults:** Surface health and cron delivery signals on `/health`, enforce PII scrubbing before any error reporting, verify production continuously with GET-only Layer A smoke (`.github/scripts/prod-smoke.mjs`), and keep unapproved external channels gated off by default (`SMS_OUTBOUND_ENABLED="0"`).
- **Environment isolation & explicit D1 targeting:** Never share production D1 or KV IDs with non-production scopes in `wrangler.toml`, and always pass `--env production` on remote Wrangler D1 commands.
- **Test is the gate (TDD / Law 1):** Every route, copy rule, privacy claim, security boundary, or production probe lands with an automated unit or integration test — including a proof-of-rejection test that fails when the defect is re-introduced.

Decision Guidance
-----------------

- If a change introduces user-facing copy, scan its full surface through `assertDesignLawClean()` in Vitest.
- If a feature adds complexity or a new operational surface, include a rollback / kill-switch path and verifiable production read-back.
- If a change alters data handling or third-party processors, update `api/src/privacy.js`, `public/privacy.html`, and `public/index.html` in lockstep in the same PR.

How to use this doc
-------------------

Founders, coaches, designers, engineers, and AI agents should check every spec and PR against the Design Law and No-Shame Rule above before writing or reviewing code.
