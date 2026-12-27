# FocusBro — Repository Overview

> Technical overview of the FocusBro codebase, runtime architecture, and operational workflows.
> Related documents: `ARCHITECTURE_PLAN.md`, `PRODUCT_PRINCIPLES.md`, and `docs/SLO.md`.

## Mission

FocusBro (`https://focusbro.net`) is a promise-first commitment and check-in accountability
companion. Users record commitments on `/me/`, receive warm follow-up check-ins at their
chosen start time, accumulate an only-climbing kept-word total, view or share their
`/me/report` weekly report, optionally link with an accountability coach on `/coach/`,
browse research-grounded `/guides/`, and use the native Android/iOS Morning Ritual Lock
(Mechanism A) for intentional morning starts. Built-in focus and wellness tools (Pomodoro
timer, breathing paces, 5-4-3-2-1 grounding, ambient soundscapes, body scan, movement
breaks, and gratitude journal) operate as supporting focus aids alongside the commitment
loop.

Tiers: Free / **FocusBro Pro — $9.99 one-time, sold on the website only** (`api/src/pro.js`,
`/pro/`: text follow-ups, the full weekly report, and saved sound mixes; excluded from the
native app under Google Play and App Store distribution rules). The legacy subscription
module in `api/src/billing.js` is dormant (`BILLING_ENABLED` off). Browser Web Push,
native local notifications, and outbound Pro SMS check-ins are active in production
(`SMS_OUTBOUND_ENABLED="1"` in `wrangler.toml` on 10DLC `MNO_PROVISIONED` sender
`+17176070456`), gated by `SMS_OUTBOUND_ENABLED === '1'` in `api/src/sms-gate.js`
(`"0"` serves as an immediate default-off kill switch) and atomic fail-closed D1
segment caps in `migrations/0020_sms_send_counters.sql`.

## Stack

FocusBro runs on Cloudflare Workers and Cloudflare D1 (SQLite) rather than Neon PostgreSQL
or Hyperdrive.

| Layer | Technology |
|-------|-----------|
| Runtime | Cloudflare Workers |
| Router | itty-router (not Hono) |
| Database | Cloudflare D1 (SQLite) — binding: `DB` (`[env.production]` in `wrangler.toml`) |
| Cache | Cloudflare KV — binding: `KV_CACHE` (`[env.production]` in `wrangler.toml`) |
| Audio | Cloudflare R2 — binding: `AUDIO` (`focusbro-audio`) |
| Auth | HMAC-SHA256 JWT + HttpOnly `__Host-focusbro_session` cookie (Web Crypto; Resend transactional email) |
| Frontend | Vanilla HTML5 + CSS3 + JavaScript — source of truth: `public/index.html`; build script: `npm run build:html` |
| Native | Capacitor Android & iOS (`mobile/`) with Morning Ritual Lock (Mechanism A) |
| Push | Web Push API (RFC 8291 encrypted payloads) + native Capacitor local notifications |
| Payments | Stripe Checkout (`$9.99` one-time Pro reconcile-by-read in `api/src/pro.js`) |
| Build | `npm run build:html` — `create-html-module.js` compiles `public/index.html` → `api/src/html.js` and `public/sw.js` → `api/src/sw-source.js` (invoked by `predeploy`) |
| Tests | Vitest (`api/src/__tests__/`) + Playwright smoke (`api/e2e/`) + Node test runner (`.github/scripts/prod-smoke.test.mjs`) |

### Wrangler D1 `--env production` Configuration

Top-level default bindings in `wrangler.toml` carry zeroed placeholder IDs (`00000000-...`,
verified by `api/src/__tests__/wrangler-isolation.test.js`) so unscoped invocations remain
isolated from production state. Production D1 bindings live under `[env.production]` and are
selected via `--env production`:

```bash
npx wrangler d1 migrations apply focusbro-db --remote --env production
npx wrangler d1 execute focusbro-db --remote --env production --command "SELECT 1;"
npx wrangler d1 migrations apply focusbro-db --local --persist-to "$STATE_DIR" --env production
```

## Runtime Invariants

- Worker handlers read configuration from `env.VAR` bindings rather than `process.env`.
- Worker code uses standard Web APIs (Web Crypto, `TextEncoder`, `TextDecoder`, `Uint8Array`) rather than Node.js built-ins or `Buffer`.
- Routing is implemented with `itty-router` in `api/src/index.js`.
- Persistence uses Cloudflare D1 (`env.DB`) and Cloudflare KV (`env.KV_CACHE`).
- User-facing copy across consumer and coach surfaces is validated by `scanDesignLaw` in `api/src/design-law.js`.
- `npm run build:html` generates `api/src/html.js` from `public/index.html` and `api/src/sw-source.js` from `public/sw.js`.
- Session tokens use HS256 JWTs signed via Web Crypto HMAC-SHA256.
- Stripe webhook routes verify request signatures prior to handling payloads.
- D1 schema migrations live in `migrations/` (`schema.sql` parity is tested by `api/src/__tests__/schema-parity.test.js`).

## Surfaces, Deploy, Smoke & Runner Profile

| Surface / Workflow | Location |
|--------------------|----------|
| Production origin | `https://focusbro.net` |
| Production health endpoint | `https://focusbro.net/health` (`build_sha`, `schema_in_step`, `cron`) |
| Environment isolation | `wrangler.toml` + `api/src/__tests__/wrangler-isolation.test.js` (`workers_dev = false`, `preview_urls = false`) |
| Production deploy workflow | `.github/workflows/deploy.yml` (D1 migrations with `--env production`, HTML module build, `focusbro-production` deploy, post-deploy `build_sha` and CSP verification) |
| Production Layer A smoke & cron heartbeat | `.github/workflows/heartbeat.yml` + `.github/scripts/prod-smoke.mjs` (tested by `.github/scripts/prod-smoke.test.mjs`) |
| CI test & Playwright smoke workflow | `.github/workflows/test.yml` |
| Factory runner profile | `focusbro.v1` (`scripts/agent-runner/profiles/focusbro.v1.json` in `Latimer-Woods-Tech/Factory`) |

Production verification targets the branded `https://focusbro.net` origin (`/health` and
`.github/scripts/prod-smoke.mjs`), with `workers_dev` disabled in `wrangler.toml`.

## Build, Deploy & Test Commands

```bash
npm run build:html                                    # compile api/src/html.js and api/src/sw-source.js
npm run deploy                                        # predeploy HTML build + wrangler deploy --env production
cd api && npx vitest run                              # unit + Worker route integration suite
node --test .github/scripts/prod-smoke.test.mjs       # Layer A production smoke unit + rejection suite
node .github/scripts/prod-smoke.mjs --url https://focusbro.net
```

## Built-In Focus & Wellness Tools

Supporting focus aids bundled alongside `/me/` commitments:
Pomodoro Timer, Box Breathing, 4-7-8 Breathing, 5-4-3-2-1 Grounding, Body Scan,
Guided Meditation, Movement Break, Gratitude Journal, Mindful Check-In, Focus Music,
Ambient Sounds, Eye Rest, Hydration Reminder, and Sleep Wind-Down.

## Repository Orientation

1. `PRODUCT_PRINCIPLES.md` and `api/src/design-law.js` — product philosophy, Design Law lexicon, and website-only `$9.99` Pro boundary
2. `wrangler.toml` and `.github/workflows/deploy.yml` — `[env.production]` bindings and deployment pipeline
3. `api/src/index.js` — Worker router, security headers, and route modules (`me.js`, `accountability.js`, `coach.js`, `pro.js`, `privacy.js`)
4. `migrations/` and `api/src/__tests__/schema-parity.test.js` — D1 schema history and parity test
5. `public/index.html` and `public/sw.js` — source files compiled by `npm run build:html`

## Key Docs

| Doc | Purpose |
|-----|---------|
| `PRODUCT_PRINCIPLES.md` | Product philosophy, Design Law (`api/src/design-law.js`), and anti-shame architecture |
| `docs/SLO.md` | Production availability (99.9%), cron freshness (<=10m), error budget, and rollback triggers |
| `ARCHITECTURE_PLAN.md` | Historical 6-phase system architecture reference |
| `migrations/` | D1 schema migrations (`[env.production]` in `wrangler.toml`) |
| `public/index.html` | Frontend app shell source (`npm run build:html` outputs `api/src/html.js`) |

## Commit Format

`type(scope): description`

Scopes: `worker`, `frontend`, `mobile`, `db`, `auth`, `tools`, `stripe`, `push`, `ci`, `docs`
Types: `feat`, `fix`, `refactor`, `test`, `docs`, `perf`, `chore`
