# FocusBro — Standing Orders

> Canonical reference for all agents, engineers, and AI tools working in this repository.
> Read `ARCHITECTURE_PLAN.md` for historical build context and `docs/SLO.md` for availability and cron freshness targets.
> Read `PRODUCT_PRINCIPLES.md` for the product philosophy, Design Law (`api/src/design-law.js`), and strict no-shame rules.

## Mission

FocusBro (`https://focusbro.net`) is a promise-first commitment and check-in accountability
companion. People give their word on `/me/`, receive warm follow-up check-ins when it is
time to start, build an only-climbing kept-word record, review or share their `/me/report`
weekly report, optionally connect with an accountability coach on `/coach/`, read
research-grounded `/guides/`, and use the native Android/iOS Morning Ritual Lock
(Mechanism A) to start the day before distracting apps pull them away. Built-in focus and
wellness tools (Pomodoro timer, breathing paces, 5-4-3-2-1 grounding, ambient soundscapes,
body scan, movement breaks, and gratitude journal) serve as supporting focus aids alongside
the core commitment loop.

Tiers: Free / **FocusBro Pro — $9.99 one-time, sold on the website only** (`api/src/pro.js`,
`/pro/`: text follow-ups, the full weekly report, and saved sound mixes; never sold or
promoted inside the native app per Google Play and App Store policy). The older monthly
subscription module in `api/src/billing.js` is dormant (`BILLING_ENABLED` off). Browser Web
Push and native local notifications are live; outbound SMS check-ins default off
(`SMS_OUTBOUND_ENABLED="0"` in `wrangler.toml`) pending 10DLC carrier approval.

## Stack

> WARNING: FocusBro uses Cloudflare D1 (SQLite), NOT Neon PostgreSQL.
> Agents from other Factory repos must not assume Neon or Hyperdrive here.

| Layer | Technology |
|-------|-----------|
| Runtime | Cloudflare Workers |
| Router | itty-router (NOT Hono) |
| Database | Cloudflare D1 (SQLite) — binding: `DB` (`[env.production]` in `wrangler.toml`) |
| Cache | Cloudflare KV — binding: `KV_CACHE` (`[env.production]` in `wrangler.toml`) |
| Audio | Cloudflare R2 — binding: `AUDIO` (`focusbro-audio`) |
| Auth | HMAC-SHA256 JWT + HttpOnly `__Host-focusbro_session` cookie (Web Crypto; Resend transactional email) |
| Frontend | Vanilla HTML5 + CSS3 + JavaScript — source of truth is `public/index.html`; build step: `npm run build:html` |
| Native | Capacitor Android & iOS (`mobile/`) with Morning Ritual Lock (Mechanism A) |
| Push | Web Push API (RFC 8291 encrypted payloads) + native Capacitor local notifications |
| Payments | Stripe Checkout (`$9.99` one-time Pro reconcile-by-read in `api/src/pro.js`) |
| Build | `npm run build:html` — `create-html-module.js` stringifies `public/index.html` → `api/src/html.js` and `public/sw.js` → `api/src/sw-source.js`. Auto-run by `predeploy`. |
| Tests | Vitest (`api/src/__tests__/`) + Playwright smoke (`api/e2e/`) + Node test runner (`.github/scripts/prod-smoke.test.mjs`) |

### Wrangler D1 `--env production` Requirement

Top-level/default bindings in `wrangler.toml` intentionally use zeroed placeholder IDs
(`00000000-...`, enforced by `api/src/__tests__/wrangler-isolation.test.js`) so unflagged
commands fail closed instead of mutating live data. **Every Wrangler D1 command MUST pass
`--env production`** so it never silently targets a local or placeholder database binding:

```bash
npx wrangler d1 migrations apply focusbro-db --remote --env production
npx wrangler d1 execute focusbro-db --remote --env production --command "SELECT 1;"
npx wrangler d1 migrations apply focusbro-db --local --persist-to "$STATE_DIR" --env production
```

## Hard Constraints

- No `process.env` in Worker runtime code — use `env.VAR` (Worker bindings)
- No Node.js built-ins in Worker code (`fs`, `path`, `crypto`) — use Web Crypto API
- No `Buffer` in Worker code — use `TextEncoder` / `TextDecoder` / `Uint8Array`
- No framework rewrites — router is itty-router; do not migrate to Hono without explicit decision
- No Neon, no Hyperdrive — database is Cloudflare D1 (`env.DB`)
- **Design Law (`api/src/design-law.js`)** — every user-facing string across consumer and coach surfaces must pass `scanDesignLaw` (zero shame/miss tallies, zero clinical/treatment claims, zero `"AI"` branding, and no bare `"ADHD"` in consumer UI copy)
- **Build the served HTML before every deploy** — `npm run build:html` regenerates `api/src/html.js` from `public/index.html` and `api/src/sw-source.js` from `public/sw.js`. The `predeploy` npm hook runs it automatically on `npm run deploy`. (`build-complete-html.js` and `public/components/views/*.js` are one-time assembly artifacts — already inlined into `public/index.html`; do NOT run them in a routine build.)
- Auth tokens are HS256 JWT signed with HMAC-SHA256 via Web Crypto — not `jsonwebtoken`
- Stripe webhook handlers must verify signatures before processing
- D1 migrations live in `migrations/` (the source of truth); `schema.sql` is a mirror kept in parity by `api/src/__tests__/schema-parity.test.js` — never modify production schema without a migration file

## Surfaces, Deploy, Smoke & Runner Governance

| Surface / Rail | Location |
|----------------|----------|
| Production | `https://focusbro.net` |
| Production health | `curl https://focusbro.net/health` |
| Env isolation & staging guard | `wrangler.toml` + `api/src/__tests__/wrangler-isolation.test.js` (`workers_dev = false`, `preview_urls = false`) |
| Production deploy workflow | `.github/workflows/deploy.yml` (applies D1 migrations with `--env production`, builds HTML, deploys `focusbro-production`, verifies `build_sha`, scripts, and CSP) |
| Production Layer A smoke & cron heartbeat | `.github/workflows/heartbeat.yml` + `.github/scripts/prod-smoke.mjs` (unit-tested by `.github/scripts/prod-smoke.test.mjs`) |
| CI test & Playwright smoke workflow | `.github/workflows/test.yml` |
| Factory agent-runner profile | `focusbro.v1` (`scripts/agent-runner/profiles/focusbro.v1.json` in `Latimer-Woods-Tech/Factory`) |

A fix is done when `curl https://focusbro.net/health` returns `200` with `schema_in_step: true`,
healthy `cron` fields, and the expected `build_sha`, and `.github/scripts/prod-smoke.mjs` passes
against `https://focusbro.net`. Never use a `*.workers.dev` hostname as a fallback surface.

## Deploy & Test Commands

```bash
npm run build:html                                    # regenerate api/src/html.js and api/src/sw-source.js
npm run deploy                                        # predeploy hook rebuilds HTML, then wrangler deploy --env production
cd api && npx vitest run                              # unit + Worker route integration suite
node --test .github/scripts/prod-smoke.test.mjs       # Layer A production smoke unit + Law 1 rejection suite
node .github/scripts/prod-smoke.mjs --url https://focusbro.net
```

## Built-In Focus & Wellness Tools

Supporting focus aids available inside the web and native app shell alongside `/me/` commitments:
Pomodoro Timer, Box Breathing, 4-7-8 Breathing, 5-4-3-2-1 Grounding, Body Scan,
Guided Meditation, Movement Break, Gratitude Journal, Mindful Check-In, Focus Music,
Ambient Sounds, Eye Rest, Hydration Reminder, and Sleep Wind-Down.

## Session Start Checklist

1. Read `PRODUCT_PRINCIPLES.md` and `api/src/design-law.js` — Design Law, anti-shame contract, and `$9.99` website-only Pro boundary
2. Read `wrangler.toml` and `.github/workflows/deploy.yml` — production bindings (`--env production`) and deploy gates
3. Run `cd api && npx vitest run` — confirm current test baseline
4. Read `api/src/index.js` — router wiring, security headers, and route modules (`me.js`, `accountability.js`, `coach.js`, `pro.js`, `privacy.js`)
5. Confirm D1 schema in `migrations/` (`api/src/__tests__/schema-parity.test.js`) before any database work
6. Check `git log --oneline -10` — understand recent changes
7. **Before deploying or committing `public/index.html` / `public/sw.js` edits**: run `npm run build:html`

## Key Docs

| Doc | Purpose |
|-----|---------|
| `PRODUCT_PRINCIPLES.md` | Product philosophy, Design Law (`api/src/design-law.js`), and anti-shame rules |
| `docs/SLO.md` | Production availability (99.9%), cron freshness (<=10m), error budget, and rollback triggers |
| `ARCHITECTURE_PLAN.md` | Historical 6-phase system architecture reference |
| `migrations/` | D1 schema migrations (source of truth; always execute with `--env production`) |
| `public/index.html` | Frontend app shell source (`npm run build:html` compiles to `api/src/html.js`) |

## Commit Format

`type(scope): description`

Scopes: `worker`, `frontend`, `mobile`, `db`, `auth`, `tools`, `stripe`, `push`, `ci`, `docs`
Types: `feat`, `fix`, `refactor`, `test`, `docs`, `perf`, `chore`
