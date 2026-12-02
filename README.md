# FocusBro

FocusBro is a focus and wellness web app with 14 built-in tools, such as a
focus timer, breathing exercises and grounding. Its main promise is a
check-in that follows up with you at the time you picked.

It is for people who struggle to stay on task, including people with ADHD,
and who want a gentle nudge instead of a nagging app. The free tier covers
the basics. FocusBro Pro is a one-time purchase sold on the website only.

## How the repo is laid out

| Path | What it holds |
|------|---------------|
| `public/index.html` | The web app (plain HTML, CSS and JavaScript). This is the source of truth for the page. |
| `api/src/` | The Cloudflare Worker: the API, the page server and the once-a-minute check-in job. Router is itty-router. |
| `api/src/html.js` | Generated from `public/index.html` by `npm run build:html`. Do not hand-edit it. |
| `migrations/` | D1 (SQLite) database migrations. They are the source of truth for the schema. |
| `mobile/android/` | The Android app shell. Release builds run from a workflow. See `docs/MOBILE_APP.md`. |
| `docs/` | Plans, standards and the runbook. `docs/archive/` is old and kept for history. |

It uses Cloudflare D1, KV and R2. It does not use Neon or Hyperdrive.

## Run checks locally

From the repo root:

- `npm run build:html` rebuilds the served page.
- `npm test` runs the API tests (it runs `cd api && npm test`, which is `vitest run`).
- From `api/`: `npm run lint`, `npm run test:coverage` and `npm run test:smoke` (Playwright).
- `npm run docs:check` checks doc links.

Heavy suites (the full test run, coverage and Playwright smoke) run in CI.
On a small machine, run one test file at a time.

## How it deploys

A push to `main` runs the workflow `Deploy to Cloudflare`
(`.github/workflows/deploy.yml`). It applies database migrations, builds the
page, deploys the Worker and then checks the live site. There is no manual
step. The steps, the health check and rollback are in
[docs/runbooks/deploy-and-rollback.md](docs/runbooks/deploy-and-rollback.md).

## Where it lives

- Production: https://focusbro.net (health: https://focusbro.net/health). Note that
  focusbro.com is not ours.
- Staging: none. The default wrangler scope uses placeholder ids and is not
  a deployed staging site.

## Secrets

Secrets are never kept in the repo. They are Worker secrets, set with
`wrangler secret put`. The team's source of record is GCP Secret Manager
(per `docs/ARCHITECTURE.md`). Names used by the code include `JWT_SECRET`,
`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `RESEND_API_KEY`,
`VAPID_PRIVATE_KEY` and `TELNYX_API_KEY`. The deploy workflow uses the GitHub
Actions secret `CLOUDFLARE_API_TOKEN`. Never paste a value into a doc or PR.

## More

`CLAUDE.md` holds the rules for people and agents working here.
`ARCHITECTURE_PLAN.md` and `PRODUCT_PRINCIPLES.md` explain the design.

## License

All rights reserved. The source is published for viewing; see [LICENSE](LICENSE).
