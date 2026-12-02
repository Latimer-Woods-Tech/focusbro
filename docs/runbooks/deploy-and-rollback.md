# Deploy and rollback runbook

Last verified: 2026-12-02 against `main` at `e5ebac2`. Anything marked
"not verified" was read from files but not exercised.

## Facts

- One Worker, `focusbro`, env `production`, serves everything on
  `focusbro.net/*` and `*.focusbro.net/*` (`wrangler.toml`).
- Data: D1 `focusbro-db` (binding `DB`), KV (`KV_CACHE`), R2 (`AUDIO`).
- Staging: none. The default (no `--env`) scope has placeholder ids, and
  `workers_dev` and preview URLs are off on purpose (a preview would reach
  production data). Do not use a workers.dev host.

## Deploy path

1. Open a PR against `main`. Workflow `FocusBro API Tests` (`test.yml`)
   runs jobs `test` and `smoke`. Branch protection lists both as required
   status checks (read via the GitHub API on 2026-12-02).
   `test` checks the content ledger, lint, builds the page, applies migrations to
   an empty local D1, and runs tests with a coverage floor.
2. Merge to `main`. This triggers `Deploy to Cloudflare` (`deploy.yml`).
   It has no inputs and no manual trigger. Runs queue one at a time
   (`concurrency: deploy-production`, no cancel), so a running deploy and its
   migration step always finish.
3. The workflow does, in order:
   1. `wrangler d1 migrations apply focusbro-db --remote --env production`
   2. `node create-html-module.js` (rebuild `api/src/html.js`)
   3. `wrangler deploy --env production --var BUILD_SHA:<commit> --keep-vars`
   4. Waits up to 180 s for `/health` to report this commit, then checks the live
      guide scripts and `/sw.js` parse and carry no bundler helper.
   5. Checks CSP headers (enforced on a guide page, report-only on the app shell).
   6. Purges the whole Cloudflare cache for the zone.
   7. Final verify (12 tries, 5 s apart): `/health` `build_sha` equals the commit,
      the home page contains the text "The check-in that follows up.", and
      `/api/internal/metrics` answers 401.
4. Read the run in the Actions tab. A red run means the release is not proven.
   Manual deploy from a laptop (`npm run deploy`) exists but is not the normal
   path; not verified.

## Confirm it is healthy

```bash
curl -s https://focusbro.net/health
```

A good answer (read on 2026-12-02) is HTTP 200 JSON with:

- `status` is `"ok"`
- `build_sha` equals the commit you just merged (`git rev-parse origin/main`)
- `schema_applied` equals `schema_version` (the newest file in `migrations/`)
  and `schema_in_step` is `true`
- `cron.stale` is `false` and `cron.age_seconds` is small (limit is 600)
- `cron.fail_streak` is 0 and `cron.delivery_degraded` is `false`

Also, `https://focusbro.net/api/internal/metrics` without a login must give 401.
The `FocusBro delivery heartbeat` workflow (`heartbeat.yml`) probes `/health`
every 15 minutes from GitHub and fails if the cron is stale or delivery is
degraded.

## Roll back

Cloudflare keeps earlier Worker versions, so a rollback can go two ways.
Prefer the first. Neither has a dedicated workflow.

**A. Revert and redeploy (code only, supported by the pipeline).**
1. `git revert <bad commit>` on a branch, open a PR, merge when `test` and
   `smoke` pass. The deploy workflow ships it and proves it with `/health`.

**B. Fast Worker rollback (not verified in this repo).**
1. `npx wrangler rollback --env production` (needs a Cloudflare token with
   Workers edit rights).
2. Confirm with the health check. The `build_sha` will show the older commit.
3. Then revert on `main`, or the next push to `main` redeploys the bad code.
   Note the Worker rollback does not undo database changes.

**GAP:** there is no rollback workflow, no rehearsed rollback, and the
archived `wrangler rollback` note was never confirmed against this repo.

## Database migrations

- Files in `migrations/` are append-only and sequential (`NNNN_name.sql`).
  Never edit an applied one. Each should carry a `-- ROLLBACK:` comment
  (`migrations/README.md`; the one checked, 0019, does).
- Migrations run BEFORE the Worker deploys, so the old Worker runs briefly on
  the new schema. Use expand, migrate, contract: add, never drop or rename in one step.
- D1 rolls back a failed migration by itself. A migration that succeeded is not
  undone by a code rollback. Reverse it with a new forward migration.
- Never run `api/schema.sql` on a populated database, and never run ad-hoc
  production DDL.
- Check the remote ledger first:
  `npx wrangler d1 migrations list focusbro-db --remote --env production`.
- Cloudflare says it takes a backup before a remote apply
  (`migrations/README.md`); restore steps are not verified.

## Who to tell

- The founder (owner of the production site and its Cloudflare account) for any
  failed or rolled-back production deploy. Issues go to
  Latimer-Woods-Tech/focusbro.
- A paging or on-call channel: GAP, none is documented in the repo.

## Superseded notes

`docs/archive/DEPLOYMENT_GUIDE.md`, `DEPLOYMENT_CHECKLIST.md` and
`QUICK_REFERENCE.md` describe an older setup and are kept for history only.
