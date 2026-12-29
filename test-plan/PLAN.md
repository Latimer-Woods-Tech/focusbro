# FocusBro complete test plan (merged 2026-12-13; updated 2026-12-27 to main 9f19183fb4e1)

## 1. Summary

**406 cases in 24 journeys** (353 at base head `ea716c8` + 53 added 2026-12-27; 0 retired). Same rows as `cases.csv`. Change list: `CHANGES-20261227.md`.

- **Heads:** plan base `ea716c8edf55` (read 2026-12-08); updated to main `9f19183fb4e1` (2026-12-27). Prod `/health` build_sha = `9f19183fb4e13f28290709b06123b12fbe7d56d4` on 2026-12-27 (`RUN-STATUS-20261227.md` R-HEALTH), so prod and the plan match.
- **Prod:** PASS 7, PARTIAL 14, FAIL 5, NOT RUN 380. Receipts: 2026-12-27 GET-only reads (`RUN-STATUS-20261227.md`) for 13 rows; the rest carry the old 2026-11-07 public sweep (build `b1a1a572`, `~/.cache/focusbro-test/PUBLIC-REPORT.md`) or none. Old receipts were not re-opened: UNVERIFIED until re-run.
- **Staging:** NOT RUN 406. No staging environment exists and no RUN-STAGING receipt exists.
- **Nothing was run except GET/HEAD reads of public pages.** Code was read, not executed. No calls, texts, mails, sign-ins, writes or test suites.
- **Cost class:** C0 335, C1 28, C2 3, C3 1, C4 2, C5 3, C6 34. C0 local/code, C1 prod GET, C2 prod write or deploy, C3 real mail, C4 real SMS, C5 real money, C6 human + device. (Request's FREE/STAGE/CHEAP/MONEY: C0 and C1 = FREE, C2 = STAGE/deploy, C3 and C6 = CHEAP, C4 and C5 = MONEY.)
- **Founder door:** 47 yes, 359 no.
- **Evidence:** 332 rows carry at least one file:line, 74 carry none (UNVERIFIED). `cite-lint.py` found 0 bad cites (file exists, line inside file); a cite is a location, not proof of behaviour. Rows marked "located, not run" were not run.
- **Not read:** most of `public/index.html`, existing tests (coverage per case UNVERIFIED), handoffs, guide content. No end-state guide or PRD was found, so journey pass bars come from requirements rows and product principles, or say none.
- **Also seen, not yet cased:** `/api/room/heartbeat` and `/api/room/count` (api/src/room.js:114,149); decide whether they are a live surface.

**Check first (code or document leads, none proven by a run):**
- F6.M12 server FCM path is complete but the shipped app may not be able to produce a token (no push plugin in mobile/package.json; iOS Push capability off per docs/IOS_LAUNCH.md).
- F6.M5 a device token string posted by account B re-binds from account A (ON CONFLICT(token)); isolation call.
- F22.M6 prod HSTS header lacks includeSubDomains although code sets it (api/src/index.js:164).
- F22.M2 api/schema.sql has no mobile_push_tokens although migration 0021 does.
- F16.R4 the radio contacts api.groov.nexus; the live privacy page does not name it.
- F10.X1 a ten-digit number without +1 can be read as another country (api/src/consent.js:254-261).
- F5.X1 four Canadian zones changed offset rules; the runtime time-zone data version is UNVERIFIED.
- F11.X1/X2 "revoke", "stop all", "opt out" and plain-language opt-outs are not honoured.
- F20.X1 and F14.X2 health-type words with no health-data policy or specific coach-sharing consent (legal call for counsel).
- F20.12P public privacy text describes sync, whose routes answer 410. F1.S3 terms still mention companion scripts.
- F3.8N, F2.7N security rules with no case that would catch a regression before this merge.
- F14.X1 coach roster may pass the D1 100-parameter limit (api/src/coach.js:1195).

| Journey | Title | Cases | Door | Prod P/F/Partial/NotRun |
|---|---|---|---|---|
| F1 | Arrive: home, guides, static pages, attribution | 18 | 0 | 1/3/4/10 |
| F2 | Give a first word as a guest, then keep it | 12 | 0 | 0/0/0/12 |
| F3 | Register, sign in, stay signed in, sign out | 21 | 0 | 0/0/0/21 |
| F4 | Recover a password and verify an email | 13 | 1 | 0/0/1/12 |
| F5 | Give, view, edit, pause and set down words on /me/ | 27 | 0 | 0/0/0/27 |
| F6 | Receive the check-in on time by web push | 36 | 6 | 0/0/0/36 |
| F7 | Answer: I did it, not yet, I'm on it, move it | 17 | 2 | 0/0/0/17 |
| F8 | Come back after quiet; see what only climbs | 10 | 0 | 0/0/0/10 |
| F9 | Read and share the weekly report | 8 | 0 | 1/0/0/7 |
| F10 | Ask for text check-ins: consent and phone proof (outbound OFF) | 15 | 1 | 0/0/0/15 |
| F11 | Text back: STOP, START, HELP, DONE, LATER | 18 | 1 | 0/0/0/18 |
| F12 | Set how far follow-up may go (escalation) | 8 | 0 | 0/0/0/8 |
| F13 | Buy FocusBro Pro ($9.99 once) and keep or lose it | 23 | 3 | 0/0/0/23 |
| F14 | Coach invites; client consents; either side ends | 17 | 0 | 0/0/0/17 |
| F15 | Coach sets up a practice: brand, voice, script, operator roster | 10 | 0 | 0/0/0/10 |
| F16 | Use focus and recovery tools and sounds, signed out | 26 | 0 | 0/1/1/24 |
| F17 | Install as PWA; updates and offline | 8 | 1 | 0/0/2/6 |
| F18 | Native app: install, local reminders, deep links, sound with screen off | 31 | 19 | 0/0/0/31 |
| F19 | Morning Ritual Lock (Mechanism A) | 15 | 9 | 0/0/0/15 |
| F20 | Privacy, account deletion, retention | 25 | 0 | 0/0/2/23 |
| F21 | Safety: a word that signals distress | 6 | 0 | 0/0/0/6 |
| F22 | Operate: health, cron, internal and retired routes, deploy | 32 | 3 | 5/1/3/23 |
| F23 | Read the public Follow-Through Index | 5 | 0 | 0/0/0/5 |
| F24 | Founder rulings since 2026-12-13 and cross-cutting rules | 5 | 1 | 0/0/1/4 |

## 2. Journeys and case rows

Staging is NOT RUN everywhere. Evidence paths are relative to the repo at `9f19183` (re-pointed from `ea716c8` on 2026-12-27). Owner is a proposal.

**Acceptance rule (all journeys):** a journey is PROVEN only when every case in it has a receipt on the current prod build_sha with its read-back; C0-only receipts make it PARTIAL. **Failure rule (all journeys):** any FAIL keeps the journey FAIL; a cross-account, money, consent or safety FAIL stops the run. **Default read-back** where a journey's query does not cover a case: the HTTP response plus the reloaded page. Queries are SELECT only, on owned test account ids; run on local D1 unless the phase allows prod. Column names come from a partial replay of `migrations/`; dry-run each query locally first. Flags are from `wrangler.toml` `[env.production]`; effective Worker values are UNVERIFIED.

### F1. Arrive: home, guides, static pages, attribution

- **Status now:** 2026-12-27 GET: F1.2, F1.3, F1.P1 PARTIAL | PARTIAL/FAIL rows on b1a1a572 (2026-11-07 public sweep; old)
- **Pass bar:** docs/REQUIREMENTS.md R-006, R-007, R-101; PRODUCT_PRINCIPLES.md:12-15 (Design Law). R-001..R-005 (ads, cookie banner) are stale: code removed them
- **Read-back:** HTTP status, headers, body; `SELECT event_type,count(*) FROM analytics_events WHERE created_at >= ? GROUP BY 1`
- **Flags:** HOME_PROMISE_FIRST="1"

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F1.1 | Home `/` loads signed out, promise-first block shown (HOME_PROMISE_FIRST=1) | 200; commitment entry above the timer tools; no console errors | web | C1 | n | NOT RUN | NOT RUN | api/src/index.js:2591; api/src/index.js:2585 | agent |
| F1.2 | Every guide in `/guides/` index plus sitemap URLs | All 200, title/meta present, internal links resolve | web | C1 | n | PARTIAL | NOT RUN | api/src/guides/index.js:539; api/src/guides/index.js:451; api/src/index.js:2768 (located, not run) | agent |
| F1.3 | robots.txt, sitemap.xml, ads.txt, security.txt, assetlinks.json, manifest, icons | 200 with right content type; ads.txt (if served) names no publisher; /me/ and /coach/ absent from sitemap | API | C1 | n | PARTIAL | NOT RUN | api/src/index.js:2204-2216; api/src/index.js:2784; api/src/index.js:2791; api/src/__tests__/no-ads.test.js:40 (located, not run) | agent |
| F1.4 | privacy, terms, about, contact (with and without .html) | 200; contact states a reply window | web | C1 | n | PARTIAL | NOT RUN | api/src/index.js:2608; api/src/index.js:2613; api/src/index.js:2640; api/src/index.js:2693; api/src/index.js:2717 (located, not run) | agent |
| F1.5N | Unknown path: browser Accept vs API path | HTML 404 page with links, no-store; `/api/x` gives JSON 404 | API | C1 | n | PARTIAL | NOT RUN | api/src/index.js:3006-3024 | agent |
| F1.6 | No cookie banner and no ad script on home | No banner; no ad script or ad host in the network log; only the session cookie is ever set | web | C1 | n | PARTIAL | NOT RUN | api/src/__tests__/no-ads.test.js:31 (located, not run) | agent |
| F1.7N | POST /api/acquisition/visit and /word-offered flood, bot UA, navigator.webdriver | Rate limited per IP/slot; automated visits not counted as qualified | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/index.js:2090-2116; api/src/index.js:2133; api/src/index.js:2155; api/src/index.js:2143-2145 (located, not run) | agent |
| F1.8P | Acquisition and /api/content/view rows | No IP, email, word text stored; unknown guide/tool gives 404 | D1 | C0 | n | NOT RUN | NOT RUN | api/src/events.js:108; api/src/events.js:31; api/src/index.js:2233 (located, not run) | agent |
| F1.9F | D1 down while serving `/` and guides | Pages still served (UNVERIFIED which routes depend on D1) | code | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F1.10A | Home, one guide, contact: axe scan, keyboard only, 200% zoom, 320px, dark and light | No serious violations; landmarks, visible focus, no horizontal scroll, AA contrast | web | C0 | n | PARTIAL | NOT RUN | api/src/design-law.js:172; api/src/__tests__/launch-polish-a11y-theme-cors.test.js:288; api/src/__tests__/launch-polish-a11y-theme-cors.test.js:311; public/index.html:757; api/package.json:30 (located, not run) | agent |
| F1.11 | Guide widgets (caffeine timing, breathing pacer): normal, empty and hostile input; keyboard; screen reader | Correct output; bad input handled; operable by keyboard; scanDesignLaw clean (no health claim) | web | C0 | n | NOT RUN | NOT RUN | api/src/index.js:2180-2181; api/src/guides/index.js:979; api/src/__tests__/guides-caffeine.test.js:20-31; api/src/__tests__/guides-breath.test.js:64 (located, not run) | agent |
| F1.X1 | Email, password, phone, code fields; help/contact links across pages | Correct autocomplete tokens, code can be pasted; help in the same relative order | web | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F1.S1 | Run scanDesignLaw (and an ADHD/AI/claim grep) over every served consumer surface: home shell, tool modals, share text, command palette, About, Contact, coach pages, store listing. Guides and coach pitch use allowAdhd | Holds rule L2: No diagnostic, treatment, cure, therapy or medication claim; L3: No "AI" in any user-facing copy; L4: Bare "ADHD" is excluded from consumer app surfaces; SEO/guide and coach pages only; L11: No marketing fluff or testimonials on About/Contact; L14: Voice is marketed as live only after a real consented call works | code | C0 | n | NOT RUN | NOT RUN | api/src/design-law.js:94; api/src/design-law.js:109; public/index.html:2898; public/index.html:6624; api/src/index.js:2663 (located, not run) | agent |
| F1.S3 | Grep served HTML and repo download paths for companion/presence-faking wording, including terms | Holds rule L12: No presence-faking feature or companion script anywhere, in any framing | code | C0 | n | NOT RUN | NOT RUN | public/terms.html:32; public/index.html:7292 (located, not run) | agent |
| F1.S4 | Sample each guide citation and confirm it exists and says what is claimed | Holds rule L13: Guides carry no fabricated or unverifiable citation | manual | C0 | n | NOT RUN | NOT RUN | api/src/__tests__/guides-evidence.test.js:22-67 (located, not run) | founder or named operator |
| F1.S30 | axe on sign-up, /pro/ and /me/; measure tap targets >= 44 px at 320 px | Holds rule X4: Tap targets at least 44 px; X5: axe: zero violations on critical paths (sign-up, checkout, primary feature) | web | C0 | n | PARTIAL | NOT RUN | api/src/__tests__/pwa-manifest-and-touch-targets.test.js:57-78 (the repo test only enforces a 32/36 px floor, below rule X4 44 px: itself a finding to decide); api/package.json:30 (located, not run) | agent |
| F1.S31 | Lighthouse run against the stated budgets; /me/ CLS and network-idle on anonymous visit | Holds rule X6: /me/ CLS below 0.1; anonymous first visit reaches network idle with no console 401; X7: Lighthouse and Web Vitals budgets (LCP, INP, CLS, TBT, <150KB JS) | web | C0 | n | NOT RUN | NOT RUN | .github/workflows/lighthouse.yml:26; .github/lighthouserc.json:12 (located, not run) | agent |
| F1.P1 | Footer "built by Latimer + Woods Tech" link and "About" link | External link to the portfolio page loads (200); /about.html loads; link text matches the approved brand wording | web | C1 | n | PARTIAL | NOT RUN | public/index.html:3544 | agent |

### F2. Give a first word as a guest, then keep it

- **Status now:** NOT RUN, no receipt
- **Pass bar:** docs/REQUIREMENTS.md R-312, R-314
- **Read-back:** `SELECT id,is_guest,email_verified_at FROM users WHERE id=?`; `SELECT id,status,created_at FROM commitments WHERE user_id=?`
- **Flags:** none specific; rate limits in api/src/config.js:23

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F2.1 | Home: type a word and a time, one gesture | Guest account + session cookie; word honoured on /me/ in one step | web/D1 | C0 | n | NOT RUN | NOT RUN | api/src/index.js:1266 | agent |
| F2.2 | Guest cookie flags | __Host- cookie, HttpOnly, Secure, SameSite=Lax; no token in URL | web | C0 | n | NOT RUN | NOT RUN | api/src/index.js:706-707 (located, not run) | agent |
| F2.3 | Reload and return next day in same browser | Same words still there | web | C0 | n | NOT RUN | NOT RUN | api/src/index.js:706 | agent |
| F2.4 | Claim guest with email + password | is_guest=0, words and totals preserved, verification mail requested | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/index.js:1307; api/src/index.js:1326; api/src/index.js:1334 | agent |
| F2.5N | Claim with an email that another account owns | 409; neither account changes | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/index.js:1323 | agent |
| F2.6N | Claim twice; claim with weak password; claim with a guest-form (.invalid) address | 409 / 400 / 400 | API | C0 | n | NOT RUN | NOT RUN | api/src/index.js:1307; api/src/index.js:1316-1323; api/src/account-recovery.js:320 (located, not run) | agent |
| F2.7N | 11th guest create from one IP within 15 min | 429 with calm copy; 40 concurrent guest creates and bad logins from one IP never exceed the limit | API | C0 | n | NOT RUN | NOT RUN | api/src/rate-limit.js:15 (located, not run) | agent |
| F2.8I | Two browsers, two guests A and B | B never sees A's words by list or by id (404) | API | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:3966; api/src/accountability.js:4062 | agent |
| F2.9F | Guest clears storage | Words unreachable; UI/privacy copy does not promise otherwise | web | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F2.10F | Rate-limit store errors | Request allowed (fails open) and logged with no PII | code | C0 | n | NOT RUN | NOT RUN | api/src/index.js:220-240 | agent |
| F2.X1 | Pre-account hijack: guest claims an address they do not own; real owner later registers or resets | Real owner can take the account; the first claimer's sessions and push subscriptions end; no mail or receipt data of the owner reaches the claimer | API/D1 | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F2.S2 | Time a cold visit to first word and first delivered check-in 10 min out; only task and time asked first | Holds rule L10: First meaningful action under 90 s; first check-in possible within 10-30 min; ask only task and time first | web | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |

### F3. Register, sign in, stay signed in, sign out

- **Status now:** NEW 2026-12-27: F3.M1-M4 NOT RUN | NOT RUN, no receipt
- **Pass bar:** none found in docs/REQUIREMENTS.md or PRODUCT_PRINCIPLES.md; bar = case expectations
- **Read-back:** `SELECT id,is_active,revoked_at,expires_at FROM sessions WHERE user_id=?`; `SELECT action,details FROM audit_logs WHERE user_id=?`
- **Flags:** JWT_SECRET (secret; effective value UNVERIFIED)

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F3.1 | Register with valid email/password, then /me/ | Account created, signed in, password stored hashed | web/D1 | C0 | n | NOT RUN | NOT RUN | api/src/index.js:1146 | agent |
| F3.2 | Login, session probe, refresh near expiry, logout | /auth/session reflects state; after logout old token refused | API | C0 | n | NOT RUN | NOT RUN | api/src/index.js:1429; api/src/index.js:1550; api/src/index.js:1588; api/src/index.js:1685; api/src/index.js:1113 (located, not run) | agent |
| F3.3 | logout-all with two devices | Both sessions refused | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/index.js:1588 (located, not run) | agent |
| F3.4 | Legacy bearer /auth/exchange | Cookie issued for valid token; invalid gives probe response without console 401 | API | C0 | n | NOT RUN | NOT RUN | api/src/index.js:1630-1635 (located, not run) | agent |
| F3.5N | Register duplicate email | 409 "Email already registered". Note: reveals account existence; decide if acceptable (coach invite hides it) | API | C0 | n | NOT RUN | NOT RUN | api/src/index.js:1201 | agent |
| F3.6N | Login: 11th bad try per account+IP; 31st per IP; 51st per account (spread over IPs) | Each of those gets 429 before the password check, even with the right password; another IP can still sign in while the account count is 50 or less | API | C0 | n | NOT RUN | NOT RUN | api/src/index.js:254-266; api/src/config.js:23 | agent |
| F3.7N | Cross-site form POST to /auth/*, non-JSON content type | 415 or CSRF rejection; no session change | API | C0 | n | NOT RUN | NOT RUN | api/src/index.js:1136-1141 (located, not run) | agent |
| F3.8N | Cross-site cookie-authed mutation on /api/* | Rejected 403; a cookie-authenticated POST with no Origin header is also rejected | API | C0 | n | NOT RUN | NOT RUN | api/src/index.js:751 (located, not run) | agent |
| F3.9N | Tampered, expired, alg-none JWT | 401 on every protected route | code/API | C0 | n | NOT RUN | NOT RUN | api/src/index.js:1113 (located, not run) | agent |
| F3.10F | D1 unavailable on /auth/session | 503 "temporarily unavailable", user not wiped client-side | code | C0 | n | NOT RUN | NOT RUN | api/src/index.js:1720 | agent |
| F3.11P | Auth logs and Sentry envelopes | No email, password, token or IP in clear | code | C0 | n | NOT RUN | NOT RUN | api/src/index.js:3093 (located, not run) | agent |
| F3.12A | Sign-in/create forms: labels, error announcement, password manager, keyboard | Errors in a status region; accessible names match visible text. Code lead: #signinErr (me.js:2915) has no role or aria-live, so the announcement check is expected to fail; not run | web | C0 | n | NOT RUN | NOT RUN | api/src/me.js:2905-2915; api/src/me.js:2412 (located, not run) | agent |
| F3.X1 | Signed-in person looks for a way to change their password | A change-password path exists and asks for current and new. None found in code search | code/web | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F3.X2 | Register, claim and reset with a top-3000 common password and with a known breached one | Refused. Only length and all-numeric rules found | API | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F3.X3 | 64+ character passphrase with spaces and emoji; then sign in | Accepted, not trimmed, truncated or case-changed | API | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F3.X4 | List own sessions and end one (lost phone) | Present, or recorded as a gap. logout-all alone does not list | code | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F3.S9 | New session row has a hash and no usable bearer; two parallel refreshes give one winner; old hash 401 | Holds rule A1: New sessions store only SHA-256 of the credential; A3: Refresh rotates by compare-and-swap; two racing refreshes cannot both win | D1/API | C0 | n | NOT RUN | NOT RUN | api/src/index.js:922-927; api/src/index.js:1472-1476 (located, not run) | agent |
| F3.M1 | Sign out on a phone with a registered token | Session revoked AND that session's mobile_push_tokens rows deleted (DELETE WHERE user_id AND session_id) | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/index.js:1514; api/src/index.js:1576 | agent |
| F3.M2 | Sign out of all devices | All of the user's mobile_push_tokens rows deleted | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/index.js:1588; api/src/index.js:1613 | agent |
| F3.M3 | Logout while the token purge hangs or the table is missing (pre-0021 schema) | Logout still succeeds; purge times out at 2000 ms (LOGOUT_PUSH_PURGE_TIMEOUT_MS); missing-table error is silent; other errors logged by category only (no token text) | API | C0 | n | NOT RUN | NOT RUN | api/src/index.js:1505-1540 | agent |
| F3.M4 | Token minted without sid, session row exists | verifyToken returns payload with sid taken from the session row so device registration can bind a session | code | C0 | n | NOT RUN | NOT RUN | api/src/index.js:1121; api/src/push-routes.js:52 | agent |

### F4. Recover a password and verify an email

- **Status now:** PARTIAL: F4.X1 DNS read only (no build sha)
- **Pass bar:** none found in docs/REQUIREMENTS.md or PRODUCT_PRINCIPLES.md; bar = case expectations
- **Read-back:** `SELECT purpose,expires_at,consumed_at FROM auth_action_tokens WHERE user_id=?`; `SELECT is_active FROM sessions WHERE user_id=?`
- **Flags:** AUTH_EMAIL_FROM set (domain latwoodtech.com); Resend key is a secret, UNVERIFIED

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F4.1 | Request reset for existing account, follow link, set new password | Link token in URL fragment; new password works; login limit cleared | web/D1 | C0 | n | NOT RUN | NOT RUN | api/src/account-recovery.js:373; api/src/account-recovery.js:437; api/src/account-recovery.js:327 | agent |
| F4.2 | Same on prod with an owned alias | Mail arrives from support@ address, link opens /reset-password | web | C3 | y: send, prod write | NOT RUN | NOT RUN | api/src/account-recovery.js:91; api/src/account-recovery.js:113 | founder + agent |
| F4.3 | Verify-email link | email_verified_at set | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/account-recovery.js:527 | agent |
| F4.4N | Reset for unknown email | Identical generic response and no mail | API | C0 | n | NOT RUN | NOT RUN | api/src/account-recovery.js:160; api/src/account-recovery.js:390 | agent |
| F4.5N | Reuse token; expired token; verify token used as reset token | 400 "Invalid or expired reset link" | API | C0 | n | NOT RUN | NOT RUN | api/src/account-recovery.js:337-351; api/src/account-recovery.js:527 | agent |
| F4.6N | Weak new password | 400 with policy text; token handling after it UNVERIFIED; 11-digit all-numeric password refused on register, claim and reset | API | C0 | n | NOT RUN | NOT RUN | api/src/account-recovery.js:320-326; api/src/index.js:1190; api/src/index.js:1317; api/src/account-recovery.js:329; api/src/account-recovery.js:456 (located, not run) | agent |
| F4.7N | Repeated requests for one address/IP | Throttled, same generic response | API | C0 | n | NOT RUN | NOT RUN | api/src/account-recovery.js:47; api/src/account-recovery.js:382 | agent |
| F4.8F | Resend returns error or key missing | Token invalidated, generic response, warning logged | code | C0 | n | NOT RUN | NOT RUN | api/src/account-recovery.js:391-402 | agent |
| F4.9I | Sessions of the account after reset | Every earlier session and token is refused (code sets is_active=0 and audits all_sessions_revoked) | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/account-recovery.js:356-366 | agent |
| F4.10A | /reset-password and /verify-email keyboard and screen reader | Labelled fields, result announced | web | C0 | n | NOT RUN | NOT RUN | api/src/account-recovery.js:173; api/src/account-recovery.js:253 | agent |
| F4.X1 | SPF, DKIM and DMARC for the sending domain in AUTH_EMAIL_FROM; From name and domain versus the focusbro.net brand | SPF or DKIM passes and aligns; DMARC record present; TLS | API (DNS read) | C1 | n | PARTIAL | NOT RUN | UNVERIFIED | agent |
| F4.X2 | Resend answers 429 (10 req/s per team) or `daily_quota_exceeded` (free plan) | Person gets the same generic copy, token is not left live, operator is alerted. Plan and other apps sharing the team UNVERIFIED | code | C0 | n | NOT RUN | NOT RUN | api/src/account-recovery.js:99 (code lead) | agent |
| F4.X3 | Resend call hangs | Bounded by a timeout. No abort signal found in account-recovery.js | code | C0 | n | NOT RUN | NOT RUN | api/src/account-recovery.js:99 (code lead) | agent |

### F5. Give, view, edit, pause and set down words on /me/

- **Status now:** NOT RUN, no receipt
- **Pass bar:** docs/REQUIREMENTS.md R-200, R-204, R-213, R-217, R-219, R-221, R-226, R-258..R-260
- **Read-back:** `SELECT id,status,start_at,timezone,recurrence FROM commitments WHERE user_id=?`; `SELECT commitment_id,status,scheduled_for FROM commitment_checkins WHERE user_id=?`
- **Flags:** none specific

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F5.1 | First-run welcome with zero words | Warm examples, no empty-page scold | web | C0 | n | NOT RUN | NOT RUN | api/src/me.js:305; api/src/me.js:1336; api/src/me.js:1365-1367 (located, not run) | agent |
| F5.2 | Create with picker time, then with "in 30 min", "tomorrow 9am", named weekday, MM/DD, calendar date | Stored instant matches local zone; confirmation reads the date back | UI/D1 | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:467 (located, not run) | agent |
| F5.3 | Daily and weekdays recurrence; weekday word first scheduled on a weekend | First occurrence moved to an allowed day; one open occurrence only | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:374; api/src/accountability.js:3879 | agent |
| F5.4 | DST spring-forward and fall-back days, and a non-hour-offset zone | Local wall time kept; no duplicate or lost occurrence | code | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:467 (located, not run) | agent |
| F5.5 | Edit title only, then time | Kept total unchanged; time change cancels current occurrence, no stale duplicate | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:4972; api/src/accountability.js:1177 | agent |
| F5.6 | Pause then resume recurring | Nothing sends while paused; next occurrence on resume | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:4841; api/src/accountability.js:4896 (located, not run) | agent |
| F5.7 | Release | Status released, open check-ins cancelled, totals untouched, repeat release is a no-op | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:4656 (located, not run) | agent |
| F5.8 | Detail view and paginated list (limit/cursor) | Every word exactly once; next_cursor only when more | API | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:3929-3966; api/src/accountability.js:4082 | agent |
| F5.9 | Persona ally/hype remembered | Next form pre-selects last choice | UI/D1 | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:3889-3897; api/src/me.js:986 | agent |
| F5.10N | Empty title, 201 chars, unreadable time, bad zone, voice channel, unknown channel, limit=0, bad cursor | 400 with warm specific text, nothing written | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:88; api/src/accountability.js:1098 (located, not run) | agent |
| F5.11N | 51st active word | 409 code active_limit | API | C0 | n | NOT RUN | NOT RUN | api/src/config.js:40; api/src/accountability.js:3864 (located, not run) | agent |
| F5.12I | B calls get, detail, edit, pause, resume, release, snooze, checkin on A's word id | 404 each, A's rows unchanged | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:4062; api/src/accountability.js:4092; api/src/accountability.js:4337; api/src/accountability.js:4656; api/src/accountability.js:4722; api/src/accountability.js:4841; api/src/accountability.js:4896; api/src/accountability.js:4972 | agent |
| F5.13P | Title containing HTML/script | Rendered as text on /me/, report and coach views | UI | C0 | n | NOT RUN | NOT RUN | api/src/me.js:859; api/src/me.js:908; api/src/coach.js:1943 | agent |
| F5.14F | Save while offline or 500 | Typed words stay on screen with retry; no duplicate on retry (no idempotency key seen; verify) | UI | C0 | n | NOT RUN | NOT RUN | api/src/me.js:2603-2608; api/src/me.js:2618 (located, not run) | agent |
| F5.15F | Double-tap submit | One word only (verify) | UI/D1 | C0 | n | NOT RUN | NOT RUN | api/src/me.js:2620 | agent |
| F5.16A | /me/ full keyboard pass, screen reader, 320px, reduced motion | All actions reachable and named; status announced; contrast AA both themes | web | C0 | n | NOT RUN | NOT RUN | api/src/design-law.js:172 (located, not run) | agent |
| F5.17 | Copy sweep of every /me/ state | scanDesignLaw clean: no shame, "AI", treatment claim or "ADHD" | code | C0 | n | NOT RUN | NOT RUN | api/src/design-law.js:39; api/src/design-law.js:94; api/src/design-law.js:109 (located, not run) | agent |
| F5.X1 | Daily 09:00 word in America/Vancouver, Edmonton, Winnipeg and Inuvik, evaluated for 2026-12-14 in workerd and in the browser | Offsets -07, -06, -05, -06; fires at 09:00 local | code | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F5.X2 | One-off word stored as a UTC instant before a zone rule change (same zones, plus Morocco) | Wall time the person chose is kept, or the person is told. Stored instants are not silently an hour off | code/D1 | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F5.X3 | Browser zone differs from server ICU (new zone America/Coyhaique, or a legacy alias such as Asia/Calcutta, US/Pacific) | Accepted, or a clear re-pick; never falls to UTC silently | API | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F5.X4 | "03/04" typed by a person with a day-first locale | Confirmation shows the month by name before saving, so 4 March versus 3 April is visible. Parser is MM/DD only | UI | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F5.X5 | Title of 101 emoji, family emoji sequences, CJK, combining marks | Limit counted as a person sees it or explained; no split character in push, report or coach view (code counts UTF-16 units) | API/UI | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:1098 (code lead, as cited in external.md) | agent |
| F5.X6 | Title with right-to-left override, zero-width or control characters | Cannot reorder or hide surrounding app or notification text | UI | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F5.S7 | Give a word with a unique marker string; no analytics_events row contains it | Holds rule P17: No raw task text in analytics | D1 | C0 | n | NOT RUN | NOT RUN | api/src/events.js:31; api/src/accountability.js:3900-3908 (located, not run) | agent |
| F5.S14 | Time zone over 64 chars, far-future start_at, malformed /audio path: 400, never 500 | Holds rule A14: Time zone validated and capped at 64 chars; bad start_at or audio path is 400 not 500 | API | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:88 (located, not run) | agent |
| F5.S23 | Parser table: unknown unit, bare hour, 00:00-06:00 without am, spring-forward 02:30 | Holds rule D15: Parser: unknown unit re-asks; bare h<=12 goes to next daytime; never 00:00-06:00 without "am"; spring-forward resolves forward | code | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:467 (located, not run) | agent |
| F5.S32 | Error, empty, loading and success state sweep | Holds rule X11: Errors inline and specific; empty states say the next action; no spinners | web | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |

### F6. Receive the check-in on time by web push

- **Status now:** NEW 2026-12-27: F6.M1-M14 (FCM cross-device push, PR #501) all NOT RUN | NOT RUN, no receipt
- **Pass bar:** docs/REQUIREMENTS.md R-205, R-206, R-290; docs/SLO.md:9 (cron freshness)
- **Read-back:** `SELECT status,scheduled_for,delivered_at,attempts,last_error FROM commitment_checkins WHERE user_id=?`; `SELECT is_active FROM push_subscriptions WHERE user_id=?`; /health cron
- **Flags:** cron "* * * * *"; VAPID keys are secrets, UNVERIFIED

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F6.1 | Grant permission, subscribe, word due in 3 min (desktop Chrome) | One notification within about 1 min of due; status sent | device/D1 | C6 | y: prod write, device | NOT RUN | NOT RUN | api/src/checkins-cron.js:521; api/src/checkins-cron.js:749; api/src/push-routes.js:72 | founder + agent |
| F6.2 | Same on Android Chrome and iOS home-screen PWA | Arrives locked; iOS only as installed PWA | device | C6 | y: prod write, device | NOT RUN | NOT RUN | api/src/checkins-cron.js:521; api/src/push-routes.js:72 | founder + agent |
| F6.3 | Encryption and VAPID header | Payload decrypts per RFC 8291 test vector | code | C0 | n | NOT RUN | NOT RUN | api/src/webpush.js:91; api/src/webpush.js:136 | agent |
| F6.4 | Recurring occurrence after send | Next occurrence materialised once | D1 | C0 | n | NOT RUN | NOT RUN | api/src/__tests__/checkin-open-occurrence-unique.test.js:83 (located, not run) | agent |
| F6.5N | Permission denied or no subscription | Row skipped with reason no_subscription only when there is neither a web subscription nor a mobile token; UI says reminders will not reach them | UI/D1 | C0 | n | NOT RUN | NOT RUN | api/src/checkins-cron.js:571; api/src/checkins-cron.js:1602 | agent |
| F6.6N | Subscribe with http or unknown-host endpoint, oversize keys | 400; cron never posts to it | API | C0 | n | NOT RUN | NOT RUN | api/src/push-routes.js:83; api/src/webpush.js:171 (located, not run) | agent |
| F6.7N | More than the max active subscriptions | Oldest retired, newest kept | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/push-routes.js:17; api/src/push-routes.js:110-113 (located, not run) | agent |
| F6.8F | Push 404/410; 400/403; 5xx; timeout; 429 | Gone endpoint disabled; suspects retired only if another push worked; transient retried to 3 then failed | code | C0 | n | NOT RUN | NOT RUN | api/src/checkins-cron.js:274; api/src/checkins-cron.js:1049 (located, not run) | agent |
| F6.9F | Tick dies mid-send (lease expiry) | Reclaimed after 15 min; at-least-once, measure duplicates | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/checkins-cron.js:263 (located, not run) | agent |
| F6.10F | Check-in over 24h late after outage | Retired, not sent; recurring continues; no miss wording | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/checkins-cron.js:198 (located, not run) | agent |
| F6.11F | Over 100 due rows and tick budget exhausted | Remainder goes next tick; late stages not starved; /health shows budget | code | C0 | n | NOT RUN | NOT RUN | api/src/checkins-cron.js:99; api/src/checkins-cron.js:810 (located, not run) | agent |
| F6.12F | Two overlapping ticks | One send per occurrence | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/checkins-cron.js:263; api/src/__tests__/checkin-open-occurrence-unique.test.js:83 (located, not run) | agent |
| F6.13I | A signs out, B signs in on same browser, A's word falls due | A's title never appears for B; sign-out calls forget() before /auth/logout (read in code, not run) | web/device | C0 | n | NOT RUN | NOT RUN | api/src/me.js:2833; api/src/sw-client.js:91; api/src/sw-client.js:112 | agent |
| F6.14I | B subscribes with A's endpoint | Row re-points to B; A's text never sent to that device afterwards | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/push-routes.js:93-96 | agent |
| F6.15P | Lock-screen payload | Only the person's title and warm copy; distress title replaced by neutral text | code | C0 | n | NOT RUN | NOT RUN | api/src/checkins-cron.js:279 (located, not run) | agent |
| F6.X1 | Browser rotates or drops the push subscription | New subscription reaches the server, or next visit re-subscribes. sw.js has no `pushsubscriptionchange` handler | code/web | C0 | n | NOT RUN | NOT RUN | public/sw.js:72 (code lead) | agent |
| F6.X2 | When permission is requested: first word save, Pomodoro start, Safari and iOS PWA | Asked after a clear in-app explanation and directly from a tap. `ensurePush` calls it after an async service worker register; Safari gesture rule UNVERIFIED (Apple page returned no body) | web/device | C6 | y: device | NOT RUN | NOT RUN | UNVERIFIED | founder + agent |
| F6.X3 | Person dismisses, then blocks the prompt | Warm "how to turn it back on" path and a way to turn push off in the app; not asked again on a loop | web | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F6.X4 | A health-type title ("take my meds") on a locked screen, web and native | Person can choose a neutral notification text; App Store rule says push should not carry sensitive personal information | device/code | C6 | y: device | NOT RUN | NOT RUN | UNVERIFIED | founder + agent |
| F6.X5 | One cron tick with enough due, return and refund work to pass 1000 D1 queries or 30 s CPU | Tick finishes or carries over cleanly; no half-sent state. Account plan UNVERIFIED (Free is 50 queries, 10 ms) | code | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F6.X6 | Deploy that changes the cron trigger | Heartbeat covers up to 15 min propagation; late rows are still delivered | code | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F6.S22 | Push request headers: Urgency high and TTL within the staleness window | Holds rule D11: Push sent with Urgency high and TTL aligned to the staleness window | code | C0 | n | NOT RUN | NOT RUN | api/src/webpush.js:264 (located, not run) | agent |
| F6.M1 | POST /api/push/device with a valid Android token (20-4096 chars, no whitespace) from a signed-in session | 200 {success:true, platform}; one mobile_push_tokens row bound to user_id AND session_id; response and row carry no commitment text | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/push-routes.js:144; api/src/push-routes.js:179; api/src/push-routes.js:19; migrations/0021_mobile_push_tokens.sql:3 | agent |
| F6.M2 | POST /api/push/device with platform other than android/ios, token <20 or >4096 chars, token with whitespace or control characters, missing body | 400 "Invalid platform" or "Invalid device token"; no row written | API | C0 | n | NOT RUN | NOT RUN | api/src/push-routes.js:27; api/src/push-routes.js:152; migrations/0021_mobile_push_tokens.sql:7 | agent |
| F6.M3 | POST and DELETE /api/push/device with no cookie, an expired or revoked session, or a token without sid | 401; zero rows written (upsert guarded by EXISTS active user + active unrevoked session; changes 0 returns 401) | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/push-routes.js:144; api/src/push-routes.js:228; api/src/index.js:1121 | agent |
| F6.M4 | Register a 4th device token for one user; register a second token from the same session | Only the 3 newest tokens remain (current token always kept); a session keeps one token (older one for that session deleted) | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/push-routes.js:19; api/src/push-routes.js:197; api/src/push-routes.js:204-210 | agent |
| F6.M5 | Account B posts a token string that account A already registered | Token row moves to B (ON CONFLICT(token) DO UPDATE user_id); A no longer gets pushes to that token; B never receives a push for A's word. Decide whether re-binding by token string alone is acceptable (token is a bearer secret on the device) | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/push-routes.js:179-184; api/src/checkins-cron.js:384-400 | agent |
| F6.M6 | DELETE /api/push/device with {token} and with no body | With token: that user+token row deleted; no body: all rows for the current session deleted; other users untouched; bad token 400 | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/push-routes.js:239; api/src/push-routes.js:253; api/src/push-routes.js:260 | agent |
| F6.M7 | Due check-in and return nudge with a mobile token registered: inspect the FCM HTTP v1 body | Body is the generic text only (title FocusBro; "Time for your check-in." / "Your page is open whenever you are ready."); no commitment text; data.reply stripped; android priority high; apns priority 10 | code | C0 | n | NOT RUN | NOT RUN | api/src/checkins-cron.js:85-94 (generic payload text); api/src/fcm.js:326 (data.reply stripped) | agent |
| F6.M8 | FCM time-to-live near the end of the daytime window, and after it | TTL = min(3600 s, seconds to daytime cutoff); 0 or less means no FCM send and no wake-up at night; owned test accounts need a daytime time zone (founder 12-14 quiet-hours rule: feedback_quiet_hours_override_inhouse_tests_2026-12-14.md; applicability to FocusBro UNVERIFIED) | code | C0 | n | NOT RUN | NOT RUN | api/src/checkins-cron.js:455-472; api/src/checkins-cron.js:580; api/src/checkins-cron.js:1609 | agent |
| F6.M9 | FCM answers "unregistered/not found" for one of 3 tokens; user signs out on one device | Dead token deleted by token; sign-out session loses its token; query joins active, unrevoked, unexpired session only; max 3 tokens per send | D1/code | C0 | n | NOT RUN | NOT RUN | api/src/checkins-cron.js:384-400; api/src/checkins-cron.js:429-436; api/src/checkins-cron.js:606; api/src/checkins-cron.js:1632 | agent |
| F6.M10 | Tick budget with FCM users: one row spends OAuth call + up to 3 FCM calls + up to 5 Web Push + prune | ROW_MARGIN (24) covers the worst row; tick stays under TICK_BUDGET 800 with room for heartbeat; /health budget.exhausted false | code | C0 | n | NOT RUN | NOT RUN | api/src/checkins-cron.js:77; api/src/checkins-cron.js:81; api/src/checkins-cron.js:82 | agent |
| F6.M11 | No FCM service account configured (FCM_SERVICE_ACCOUNT_JSON or FCM_PROJECT_ID + FCM_CLIENT_EMAIL + FCM_PRIVATE_KEY unset) | fcmConfigured false: token lookup returns none, Web Push still sent, no error and no failed row. Whether prod holds the secrets is UNVERIFIED (secret values never printed; check by name/length only) | code/API | C0 | n | NOT RUN | NOT RUN | api/src/fcm.js:43; api/src/fcm.js:80; api/src/checkins-cron.js:384-386 | agent |
| F6.M12 | Which shipped app build can produce a device token at all | mobile/package.json has no @capacitor/push-notifications; docs/IOS_LAUNCH.md says leave Push Notifications unchecked for v0.1.0; bridge only registers when the plugin object exists. Expected: a written decision whether FCM is live on Android, dormant on iOS, or dormant everywhere. UNVERIFIED which | code/device | C0 | n | NOT RUN | NOT RUN | api/src/native-bridge.js:640-643; api/src/native-bridge.js:940; docs/IOS_LAUNCH.md:24 | agent |
| F6.M13 | Device client: token rotation, permission revoked, 401, 400, offline during register | Prior token unregistered after the new one is accepted; permission off deletes the token; 401 clears flag and tokens; 400 keeps prior state; 5 s timeout, no hang | device/code | C6 | y: device | NOT RUN | NOT RUN | api/src/native-bridge.js:683-700; api/src/native-bridge.js:712-760; api/src/native-bridge.js:1148 | founder + agent |
| F6.M14 | Same word, same minute, device has web push AND FCM AND local notification | One reminder per device is acceptable only if documented; otherwise duplicates. Record what the person receives (3 channels possible) and decide dedupe rule | device | C6 | y: device, prod write | NOT RUN | NOT RUN | api/src/checkins-cron.js:520-540; api/src/native-bridge.js:640-643 | founder + agent |

### F7. Answer: I did it, not yet, I'm on it, move it

- **Status now:** NOT RUN, no receipt
- **Pass bar:** docs/REQUIREMENTS.md R-201, R-202, R-277, R-283, R-284, R-287
- **Read-back:** `SELECT status,responded_at,note FROM commitment_checkins WHERE user_id=?`; `SELECT total_kept FROM accountability_streaks WHERE user_id=?`
- **Flags:** none specific

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F7.1 | Kept in app | Check-in kept, total_kept +1, one-shot closed, recurring stays active | UI/D1 | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:4191; api/src/accountability.js:4322 | agent |
| F7.2 | Kept from notification button, app closed | Same result via /api/checkins/reply; confirmation shown | device/D1 | C6 | y: prod write, device | NOT RUN | NOT RUN | public/sw.js:99-119; api/src/accountability.js:4210 | founder + agent |
| F7.3 | Not yet / missed then "try again" | No shame copy; total never decreases; one successor word only, even double tap | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/__tests__/no-resetting-counter.test.js:63; api/src/accountability.js:4191; api/src/accountability.js:3605 (located, not run) | agent |
| F7.4 | Reschedule with natural time; grateful "did it" typed in the when box; "I'm on it" typed there | Moved; counted kept; snoozed, respectively | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:4224; api/src/accountability.js:4322 | agent |
| F7.5 | Snooze default, 5, 180, out of range, "give me 20", "half an hour" | 15 default, clamped 5..180, parsed; streak untouched | API | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:4722; api/src/accountability.js:76; api/src/accountability.js:2722 | agent |
| F7.6 | Answer today's occurrence after tomorrow's already exists | Current occurrence resolved, not the future one | D1 | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:4446-4450 | agent |
| F7.7 | Keep with a note | Note read back in own words on /me/ and report | UI/D1 | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:2689; api/src/me.js:2332 | agent |
| F7.8N | Answer a released/kept/paused word from a stale tab | 200 recorded:false, nothing written, event checkin_answer_unrecorded | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:4281 (located, not run) | agent |
| F7.9N | Reply ticket expired, forged, outcome=missed | 401 / 401 / 400 | API | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:4214-4216 (located, not run) | agent |
| F7.10N | Replay the same ticket within 72h; after password reset or logout-all | No second credit; record whether ticket still works after revocation | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:4210-4219 | agent |
| F7.11I | Ticket for A's occurrence while signed in as B | Credits only A's occurrence, never B | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:4218 (located, not run) | agent |
| F7.12F | Reply fetch fails from service worker | Person is taken to the word; no false "done" | web | C0 | n | NOT RUN | NOT RUN | public/sw.js:92-117 (located, not run) | agent |
| F7.13F | Concurrent kept from two devices | total_kept +1 only (read-modify-write race, verify) | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:4322; api/src/accountability.js:4448 | agent |
| F7.14A | Notification actions and in-app buttons with keyboard and screen reader | Named, operable, result announced | web/device | C6 | y: device | NOT RUN | NOT RUN | public/sw.js:92-142; api/src/me.js:1251-1253 | founder + agent |
| F7.X1 | Snooze or "answer" controls and any timed screen or expiry a person can hit mid-task | No unextendable time limit under 20 h, or warned with a simple extend | web | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F7.S18 | Skipped no_subscription row accepts kept/missed; aged-out stale row does not | Holds rule D1: Skipped-unreachable check-in can still be answered; stale rows cannot | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:192-196 (located, not run) | agent |
| F7.S24 | Stranded one-shot label, try-again successor, early did-it, release after kept, free text_is_pro rows listed | Holds rule D16: Stranded one-shot labelled closed or gets successor; "try again" creates new word; early "did it" answered plainly; D17: release never overwrites kept; D18: Free users' skipped text rows still appear in the list | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:3605; api/src/accountability.js:4191; api/src/accountability.js:4656; api/src/accountability.js:192 (located, not run) | agent |

### F8. Come back after quiet; see what only climbs

- **Status now:** NOT RUN, no receipt
- **Pass bar:** docs/REQUIREMENTS.md R-229, R-230, R-255, R-265, R-311; PRODUCT_PRINCIPLES.md:23 (only-climbing, no shame)
- **Read-back:** `SELECT total_kept,last_kept_date FROM accountability_streaks WHERE user_id=?`; `SELECT user_id,nudged_at FROM return_nudge_latch WHERE user_id=?`
- **Flags:** none specific

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F8.1 | Delivered nudge ignored >60 min (text >75), then open /me/ | Closed as no-shame reschedule; rhythm kept; welcome copy | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:3605 (located, not run) | agent |
| F8.2 | No activity 3+ days, nothing pending | Exactly one return nudge, 08-21 local only, deep link /me/?from=return | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/checkins-cron.js:1484; api/src/checkins-cron.js:1648 (located, not run) | agent |
| F8.3N | Still quiet after the nudge; returns then goes quiet again | No second nudge; re-armed only after activity | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/checkins-cron.js:1528; api/src/checkins-cron.js:1648 | agent |
| F8.4N | Night-time due; no push subscription | Held to daytime; skipped or retried later, no SMS | code | C0 | n | NOT RUN | NOT RUN | api/src/checkins-cron.js:1484; api/src/checkins-cron.js:1648 | agent |
| F8.5 | Kept log, sparkline, milestone, best day, lifetime count | Counts equal D1 kept rows in local days; never show zero-reset wording | UI/D1 | C0 | n | NOT RUN | NOT RUN | api/src/__tests__/no-resetting-counter.test.js:63; api/src/__tests__/no-resetting-counter.test.js:78 (located, not run) | agent |
| F8.6I | GET /api/accountability/{kept,streak,homecoming} as B | Only B's data | API | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:5073; api/src/accountability.js:5122; api/src/accountability.js:5143 | agent |
| F8.7F | Momentum or event query fails | List still loads | code | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F8.8A | Sparkline and badges with screen reader | Text equivalent present | web | C0 | n | NOT RUN | NOT RUN | api/src/me.js:1048 | agent |
| F8.9 | /me/ momentum cards: power hours, keeping since, showed-up days, power day, typical day, best week; seeded across two time zones and empty | Each value matches D1 in the person's zone; a card below its threshold is hidden, never a zero or scold | UI/D1 | C0 | n | NOT RUN | NOT RUN | api/src/me.js:3040-3088; api/src/accountability.js:5220-5307; api/src/momentum.js:313; api/src/momentum.js:644 | agent |
| F8.S21 | 10k events per user: return-nudge query under 1 s; already-nudged users excluded in SQL | Holds rule D9: Return-nudge query bounded and linear; under 1 s at 10k events per user | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/checkins-cron.js:1648; api/src/checkins-cron.js:1678-1688 (located, not run) | agent |

### F9. Read and share the weekly report

- **Status now:** F9.5N PASS (2026-12-27 GET, 401); rest NOT RUN
- **Pass bar:** docs/REQUIREMENTS.md R-257, R-266
- **Read-back:** `SELECT status,responded_at FROM commitment_checkins WHERE user_id=? AND status='kept'`; `SELECT status FROM pro_purchases WHERE user_id=?`
- **Flags:** none specific

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F9.1 | Free user opens /me/report | Preview only, Pro explanation; native UA shows no purchase framing | web | C0 | n | NOT RUN | NOT RUN | api/src/pro.js:95 (located, not run) | agent |
| F9.2 | Pro user opens report | Full report: week shape, rhythms, next step, own note, copyable text | web/D1 | C0 | n | NOT RUN | NOT RUN | api/src/report.js:481; api/src/report.js:575-581 | agent |
| F9.3 | Numbers vs D1 across zone and week boundary | Exact match | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/report.js:265; api/src/report.js:505 | agent |
| F9.4 | Copy / share button | Text equals on-screen report; no account id or email in it | UI | C0 | n | NOT RUN | NOT RUN | api/src/report.js:385; api/src/report.js:786 | agent |
| F9.5N | Signed out | 401 / sign-in prompt, no data | API | C0 | n | PASS | NOT RUN | api/src/report.js:469 | agent |
| F9.6I | B requests report (no id parameter accepted) | B's own only | API | C0 | n | NOT RUN | NOT RUN | api/src/report.js:481-489 | agent |
| F9.7F | Empty account | Warm empty report, no zero-shame | web | C0 | n | NOT RUN | NOT RUN | api/src/report.js:265 | agent |
| F9.8A | Report page keyboard, print, screen reader | Headings in order; readable | web | C0 | n | NOT RUN | NOT RUN | api/src/report.js:603-639 | agent |

### F10. Ask for text check-ins: consent and phone proof (outbound OFF)

- **Status now:** NOT RUN, no receipt (outbound off)
- **Pass bar:** docs/REQUIREMENTS.md R-210
- **Read-back:** `SELECT status,granted_at,revoked_at FROM contact_consent WHERE user_id=?`; `SELECT attempts,expires_at FROM phone_verifications WHERE user_id=?` (no numbers beyond last 4)
- **Flags:** SMS_OUTBOUND_ENABLED="0"

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F10.1 | Grant text consent with agree box, phone, quiet hours | Row granted with consent_text and version; number unverified | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:489; api/src/consent.js:337; api/src/consent.js:180; api/src/consent.js:134 (located, not run) | agent |
| F10.2 | Code request and confirm (fake Telnyx) | Verified once; code single use | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/phone-verify.js:77; api/src/phone-verify.js:122 (located, not run) | agent |
| F10.3N | Outbound off: what /me/ says when choosing text | States texts wait on carrier approval; check-in arrives by push instead; no false "code sent" | UI | C0 | n | NOT RUN | NOT RUN | api/src/phone-verify.js:27; api/src/sms-gate.js:15; wrangler.toml:53 (located, not run) | agent |
| F10.4N | No agree box, bad phone, voice channel | 400, nothing written | API | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:489 (located, not run) | agent |
| F10.5N | Wrong code 5+ times, expired code, send caps per user and number | Code burnt / expired / 429 | code | C0 | n | NOT RUN | NOT RUN | api/src/phone-verify.js:97; api/src/phone-verify.js:138-145 | agent |
| F10.6N | Change verified number | Becomes unverified until new code | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:523; api/src/phone-verify.js:153 | agent |
| F10.7I | B requests a code for A's verified number | 409 phone_taken; A unaffected | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/phone-verify.js:77; api/src/phone-verify.js:90-93 (located, not run) | agent |
| F10.8M | SMS send caps and monthly warning counter | Never above caps; counters hold hashes, not numbers | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:411 | agent |
| F10.9P | Logs, events, counters | No full number or code anywhere but the user/consent/verification rows | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/index.js:3093 (located, not run) | agent |
| F10.10F | Telnyx send fails | Verification row removed, 503 retry copy | code | C0 | n | NOT RUN | NOT RUN | api/src/phone-verify.js:112-113 | agent |
| F10.11 | Live code delivery to an owned phone (after approval) | One SMS; verify succeeds | device | C4 | y: flag, 10DLC, SMS money, device | NOT RUN | NOT RUN | api/src/phone-verify.js:77; api/src/phone-verify.js:122 | founder |
| F10.12A | Consent panel: checkbox label, errors, keyboard | Consent language readable and associated with the box | web | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:288; api/src/me.js:2022 | agent |
| F10.X1 | Enter a ten-digit US number with no +1 (with punctuation), and a number with a leading 0 or 00 | Rejected or shown back in full international form for confirmation; never silently another country | API | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:254 (code lead) | agent |
| F10.X2 | Request codes to premium or high-cost international ranges, rotating numbers, guests and IPs | Allowed-country list plus global spend cap, before any SMS cost. No country check found | code | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:254 (code lead) | agent |
| F10.X3 | Text body with an emoji title (UCS-2) near the segment edge | Segment count known; send caps and cost warnings count segments, not messages | code | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |

### F11. Text back: STOP, START, HELP, DONE, LATER

- **Status now:** NOT RUN, no receipt
- **Pass bar:** docs/REQUIREMENTS.md R-212, R-215, R-223; PRODUCT_PRINCIPLES.md:22
- **Read-back:** `SELECT event_type,status,last_error FROM webhook_inbox WHERE event_id=?`; `SELECT status,revoke_source FROM contact_consent WHERE user_id=?`
- **Flags:** SMS_OUTBOUND_ENABLED="0"; Telnyx keys are secrets, UNVERIFIED

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F11.1 | Signed STOP (and CTIA variants) from a consented number | Every account holding the number revoked; one confirmation | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:599; api/src/consent.js:236; api/src/consent.js:685 | agent |
| F11.2 | START after STOP; bare "yes" while not opted out | Re-granted; treated as check-in answer | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:697 | agent |
| F11.3 | HELP | Help text, no state change | code | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:690-692; api/src/consent.js:244-245 (located, not run) | agent |
| F11.4 | DONE / LATER then time / on it / HELP ME START / unclear | Resolve, ask and reschedule, snooze, check-back, one clarification only | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:812; api/src/consent.js:862; api/src/consent.js:905 | agent |
| F11.5 | Reply to an escalation text within 24h, and after 24h | Credited; ignored | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:40; api/src/consent.js:766-773 | agent |
| F11.6N | Missing or bad signature; no public key configured; non-message event | 401; 503; 400; nothing stored or changed | API | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:603-625 (located, not run) | agent |
| F11.7N | Same event id twice; a failed event retried | duplicate:true no side effect; failed one reprocessed | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:627-644 | agent |
| F11.8N | Unknown or unverified number sends DONE | Ignored, nothing credited | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:676; api/src/consent.js:694 | agent |
| F11.9N | Stale captured signature replayed (timestamp age) | Rejected (age window UNVERIFIED) | code | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:608; api/src/consent.js:378 | agent |
| F11.10I | Number verified on A, merely typed on B | DONE credits only A | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:679; api/src/consent.js:694 | agent |
| F11.11F | Handler throws midway | Inbox row failed; founder replay recovers once | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:638; api/src/consent.js:1035 | agent |
| F11.12 | Live STOP/HELP round trip from owned phone | Carrier reply received; D1 revoked | device | C4 | y: SMS money, send, device | NOT RUN | NOT RUN | api/src/consent.js:599; api/src/consent.js:685 | founder |
| F11.X1 | Inbound "REVOKE", "STOP ALL", "OPT OUT", "opt-out." | App revokes consent. Telnyx blocks these by default, so a miss leaves D1 "granted" while sends fail | code | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:236 (code lead) | agent |
| F11.X2 | Inbound "please stop texting me", "take me off"; also a request by email to support@ | Treated as revocation, or queued for a person and honoured within 10 business days; never answered as a check-in. A 2026-10-26 amendment is listed; its effect is UNVERIFIED | code | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:236 (code lead) | agent |
| F11.X3 | STOP with Telnyx default auto-reply plus the app's own confirmation | One confirmation, no marketing, within 5 minutes | code; live = C4 | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F11.X4 | Telnyx send returns 40300 (blocked) | Consent row reconciled to revoked; no retries | code | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F11.X5 | Slow handler (>10 s) and out-of-order events (START processed before an older STOP) | Acknowledge inside 10 s; newest event by occurred_at wins | code | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F11.X6 | Handler down for both of Telnyx's 2 attempts while a STOP arrives | Carrier block still stops sends and X4 reconciles; a failover URL or periodic reconcile exists (Telnyx drops the event) | code | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |

### F12. Set how far follow-up may go (escalation)

- **Status now:** NOT RUN, no receipt
- **Pass bar:** docs/REQUIREMENTS.md R-210, R-211; no requirement found for the ceiling itself
- **Read-back:** `SELECT ceiling FROM escalation_prefs WHERE user_id=?`; `SELECT escalated_at FROM commitment_checkins WHERE user_id=?`
- **Flags:** SMS_OUTBOUND_ENABLED="0"

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F12.1 | Read and set each ceiling | Stored as chosen; free user sees text rung marked Pro | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:1050; api/src/consent.js:1067 | agent |
| F12.2 | Pro, consented, verified, push unanswered 15 min | One follow-up text (fake send) | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/checkins-cron.js:1099; api/src/checkins-cron.js:1146; api/src/checkins-cron.js:1154 | agent |
| F12.3N | Ceiling below text; answered; snoozed; released | No text | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:337; api/src/consent.js:180 (located, not run) | agent |
| F12.4N | Free, or Pro refunded | No text | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/checkins-cron.js:1200 | agent |
| F12.5N | Quiet hours and timezone change while held | Held then sent after window; hold released on settings change | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:337; api/src/consent.js:180; api/src/consent.js:548-550 (located, not run) | agent |
| F12.6N | Outbound flag 0 | Nothing leaves Telnyx boundary | code | C0 | n | NOT RUN | NOT RUN | api/src/sms-gate.js:15; wrangler.toml:53 (located, not run) | agent |
| F12.7N | Invalid ceiling value | 400 | API | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:1067 | agent |
| F12.8I | A's setting never affects B | Per-user rows | D1 | C0 | n | NOT RUN | NOT RUN | api/src/consent.js:110 | agent |

### F13. Buy FocusBro Pro ($9.99 once) and keep or lose it

- **Status now:** NOT RUN, no receipt
- **Pass bar:** PRODUCT_PRINCIPLES.md:24 (website-only $9.99 once); no R- row found
- **Read-back:** `SELECT status,amount_total,currency,paid_at,refunded_at FROM pro_purchases WHERE user_id=?`
- **Flags:** PRO_PRICE_ID set; BILLING_ENABLED not in vars; Stripe keys are secrets, UNVERIFIED

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F13.1 | /pro/ signed out, guest, signed in, already Pro, unconfigured | Correct view each; price $9.99 once, no subscription wording | web | C0 | n | NOT RUN | NOT RUN | api/src/pro.js:676; api/src/pro.js:488 (located, not run) | agent |
| F13.2 | Checkout session built (mocked Stripe) | mode=payment, PRO_PRICE_ID, qty 1, client_reference_id, pending row written before redirect | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/pro.js:644; api/src/pro.js:413; api/src/pro.js:432-466 (located, not run) | agent |
| F13.3M | Real purchase end to end on an owned account | Charge 9.99 once; return page confirms; status paid; receipt email | web/D1 | C5 | y: money, prod write | NOT RUN | NOT RUN | api/src/pro.js:413; api/src/pro.js:186 | founder |
| F13.4M | Pay then close tab before return | Cron or next visit grants Pro | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/pro.js:186; api/src/pro.js:368 | agent |
| F13.5M | Second checkout when already paid | 409, no second session; other open sessions expired | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/pro.js:416-418; api/src/pro.js:249 | agent |
| F13.6M | Two tabs pay both sessions | Detect the double charge; code creates no automatic refund, so record it and refund by hand | code | C0 | n | NOT RUN | NOT RUN | api/src/pro.js:186; api/src/pro.js:271 | agent |
| F13.7M | Full refund or lost dispute | refunded_at set, Pro off; partial refund and open dispute keep Pro | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/pro.js:317 (located, not run) | agent |
| F13.8M | Real refund of the test purchase | Pro off after recheck interval | web/D1 | C5 | y: money, Stripe console | NOT RUN | NOT RUN | api/src/pro.js:317 (located, not run) | founder |
| F13.9N | Session for another user or other app metadata; forged session_id in URL | Never grants | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/pro.js:212-213; api/src/pro.js:297; api/src/pro.js:338 | agent |
| F13.10N | Native app UA calls checkout or opens /pro/ | 403; no price or buy link anywhere in app | API/web | C0 | n | NOT RUN | NOT RUN | api/src/pro.js:95 (located, not run) | agent |
| F13.11N | Cross-origin or non-JSON checkout, signed out | 403 / 415 / 401 | API | C0 | n | NOT RUN | NOT RUN | api/src/pro.js:644-655 | agent |
| F13.12F | Stripe timeout or 5xx at create and at read | "nothing was charged" copy; pending stays; never revoke on failed read | code | C0 | n | NOT RUN | NOT RUN | api/src/pro.js:208; api/src/pro.js:344-346; api/src/pro.js:425; api/src/pro.js:464 (located, not run) | agent |
| F13.13F | Pending row write fails | 503, user not sent to pay | code | C0 | n | NOT RUN | NOT RUN | api/src/pro.js:461-464 | agent |
| F13.14I | A's purchase never gives B Pro | B status false | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/pro.js:663; api/src/pro.js:110 | agent |
| F13.15P | Stored purchase data | Session id, amount, receipt email only; no card data | D1 | C0 | n | NOT RUN | NOT RUN | api/src/pro.js:456 | agent |
| F13.16 | Re-link after lost browser (support path in proRecoveryCopy) | A documented operator procedure restores Pro; none found in code | code | C0 | n | NOT RUN | NOT RUN | api/src/pro.js:75 | agent |
| F13.17A | /pro/ buy button, confirming state | Keyboard operable, state announced | web | C0 | n | NOT RUN | NOT RUN | api/src/pro.js:488 | agent |
| F13.X1 | Delayed payment method (bank debit): session complete, `payment_status=unpaid`, succeeds or fails days later | Not granted while unpaid; granted later with the person absent; failure closes the row; second checkout not offered meanwhile. Enabled methods UNVERIFIED | code | C0 | n | NOT RUN | NOT RUN | api/src/pro.js:215; api/src/pro.js:299 (code lead) | agent |
| F13.X2 | No-webhook design: buyer pays, never returns, and cron is behind or has many pending rows | Grant within a stated bound. Stripe says webhooks are required for fulfillment; record the accepted exception | code | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F13.X3 | Checkout create times out after Stripe accepted it, then retried | Same session returned. No Idempotency-Key header found | code | C0 | n | NOT RUN | NOT RUN | api/src/pro.js:145 (code lead) | agent |
| F13.X4 | Account default API version differs from the one tests mock | `stripeRequest` pins a Stripe-Version or a contract test covers the fields read. None found | code | C0 | n | NOT RUN | NOT RUN | api/src/pro.js:145 (code lead) | agent |
| F13.X5 | Promotion codes are on: check which codes exist, including 100% off | Only intended codes are active | manual | C1 | y: Stripe console | NOT RUN | NOT RUN | UNVERIFIED | founder |
| F13.S25 | Checkout session with payment_status no_payment_required grants Pro | Holds rule M4: no_payment_required (100% promo) counts as paid | code | C0 | n | NOT RUN | NOT RUN | api/src/pro.js:215 (located, not run) | agent |

### F14. Coach invites; client consents; either side ends

- **Status now:** NOT RUN, no receipt
- **Pass bar:** docs/REQUIREMENTS.md R-207, R-267
- **Read-back:** `SELECT status,invited_at,responded_at FROM coach_clients WHERE client_user_id=?`; `SELECT shared FROM coach_note_consent WHERE user_id=?`
- **Flags:** none specific

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F14.1 | Invite, client sees invitation, accepts | Pending shows no data; after accept roster shows momentum and next check-in | web/D1 | C0 | n | NOT RUN | NOT RUN | api/src/coach.js:1055; api/src/coach.js:1701; api/src/coach.js:1721 | agent |
| F14.2 | Decline; re-invite after decline or removal | Back to pending; no data while pending | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/coach.js:1089-1094; api/src/coach.js:1724-1738 | agent |
| F14.3 | Coach removes client; client leaves | Data access ends immediately; note sharing switched off when no active coach | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/coach.js:1776 (located, not run) | agent |
| F14.4 | Note sharing off by default, on, off | Client's words appear to coach only while on | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/coach.js:72-77 (located, not run) | agent |
| F14.5 | Roster triage, leaning-in, milestones, digest, client note | Match client D1 data; no miss tallies or shame words | UI/code | C0 | n | NOT RUN | NOT RUN | api/src/design-law.js:39; api/src/coach.js:1118; api/src/coach.js:1475; api/src/coach.js:705 (located, not run) | agent |
| F14.6N | Invite unknown, existing and already-linked emails | Same 202 body (enumeration guard) | API | C0 | n | NOT RUN | NOT RUN | api/src/coach.js:1072-1076 | agent |
| F14.7N | Invite self; bad email | 400 | API | C0 | n | NOT RUN | NOT RUN | api/src/coach.js:1064; api/src/coach.js:1081 | agent |
| F14.8I | Coach C2 reads or deletes C1's client by id; coach reads pending client | 404 / no change / 404 | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/coach.js:1483-1487; api/src/coach.js:1684 | agent |
| F14.9I | Third account accepts an invitation not addressed to it | 404 | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/coach.js:1736-1738 | agent |
| F14.10P | Coach payload fields | No client details text, phone or unshared notes; titles of active words only | API | C0 | n | NOT RUN | NOT RUN | api/src/coach.js:1118; api/src/coach.js:1475 (located, not run) | agent |
| F14.11P | Distress-titled word of a client as seen by coach | Decide and verify what the coach sees; UNVERIFIED | API | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F14.12N | Invite flooding | No invite rate limit seen; measure | API | C0 | n | NOT RUN | NOT RUN | api/src/coach.js:1055-1105 | agent |
| F14.13 | Does invite send mail? | UI copy matches behaviour (no send seen in handler); invitee learns only in /me/ | code/UI | C0 | n | NOT RUN | NOT RUN | api/src/coach.js:1055-1105 | agent |
| F14.14A | /coach/ and invitation card | Keyboard and screen reader complete the flow; noindex | web | C0 | n | NOT RUN | NOT RUN | api/src/coach.js:1847 | agent |
| F14.15 | "Your coach" card on /me/: decline an invitation; stop sharing then cancel the confirm, then confirm; failed request; axe | Decline and stop call the existing endpoints; cancel changes nothing; failure is said and state kept; axe clean | web | C0 | n | NOT RUN | NOT RUN | api/src/me.js:1906-1942; api/src/coach.js:1724; api/src/coach.js:1776; api/e2e/coach-card.spec.js:26; api/e2e/coach-card.spec.js:48 | agent |
| F14.X1 | Coach (and operator roster) with 101 and 500 active clients | Roster and next check-ins load; queries are chunked | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/coach.js:1195 (code lead) | agent |
| F14.X2 | What the invitation says before Accept | A separate, specific consent: what is shared (titles, which may be health facts), with whom, why, and how to withdraw; not bundled with terms | web | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent; counsel for the legal call |

### F15. Coach sets up a practice: brand, voice, script, operator roster

- **Status now:** NOT RUN, no receipt
- **Pass bar:** none found for onboarding/brand setup; R-208, R-216 cover the dashboard only
- **Read-back:** `SELECT id,status,white_label FROM operators WHERE id=?`; `SELECT cadence,voice_persona FROM coach_checkin_config WHERE operator_id=?`
- **Flags:** none specific

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F15.1 | Onboard, then repeat | One operator; repeat returns existing | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/coach-onboarding.js:410; api/src/coach-onboarding.js:450-452 | agent |
| F15.2 | Save white-label and cadence/persona/script | Persist and reload | UI/D1 | C0 | n | NOT RUN | NOT RUN | api/src/coach-onboarding.js:524; api/src/coach-onboarding.js:562 | agent |
| F15.3 | Coached client's next nudge and return nudge | Coach opener and voice used; self-directed users unchanged | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/checkins-cron.js:279-282; api/src/checkins-cron.js:346 | agent |
| F15.4N | Names or script with shame, "AI", treatment claim; bad support email; over length | 400, nothing created | API | C0 | n | NOT RUN | NOT RUN | api/src/coach-onboarding.js:424-442; api/src/coach-onboarding.js:581-582 | agent |
| F15.5N | Config or sync before onboarding | 400 | API | C0 | n | NOT RUN | NOT RUN | api/src/coach-onboarding.js:530; api/src/coach-onboarding.js:568; api/src/coach-operator-roster.js:538 | agent |
| F15.6N | Stored script made unsafe later; distress title | Not sent; ally voice only | code | C0 | n | NOT RUN | NOT RUN | api/src/checkins-cron.js:279-282; api/src/checkins-cron.js:324 | agent |
| F15.7I | C2 cannot read or edit C1's operator, brand or roster; client removed drops from roster on next load | Isolation holds | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/coach-operator-roster.js:157-160; api/src/coach-operator-roster.js:555 (located, not run) | agent |
| F15.8M | Any coach charge or gating | None expected in code (UNVERIFIED product intent); no price shown | code | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F15.9F | Operator store failure | 500 calm copy, no partial operator left (verify) | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/coach-onboarding.js:489 | agent |
| F15.10A | Onboarding form | Labelled, errors announced | web | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |

### F16. Use focus and recovery tools and sounds, signed out

- **Status now:** 2026-12-27: F16.8P PARTIAL, F16.R4 FAIL (GET of /privacy.html); F16.R1-R6 radio NOT RUN | F16.8P FAIL on b1a1a572 (2026-11-07 public sweep; old); rest NOT RUN
- **Pass bar:** docs/REQUIREMENTS.md R-008; PRODUCT_PRINCIPLES.md:31 (signed-out data stays local)
- **Read-back:** network log and localStorage; no server row expected
- **Flags:** none specific

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F16.1 | Each tool: Pomodoro, breathing paces, grounding, body scan, meditation, movement, gratitude, eye rest, hydration, sleep | Starts, pauses, ends; state kept in localStorage | web | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F16.2 | Pomodoro accuracy in background tab and after device sleep | Within 1s of wall clock on return | web/device | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F16.3 | Ambient recordings: play, range seek, ETag, unknown name | 206/304/200; 404 for unknown | API | C1 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F16.4 | Sound mix save (Pro) and free behaviour | Pro: mix saved in this browser (localStorage); free: the save control shows a Pro badge and opens /pro/. No server mix API found, so there is no API refusal to test | web | C0 | n | NOT RUN | NOT RUN | public/index.html:7443-7465; public/index.html:7475-7476 (located, not run) | agent |
| F16.5 | Room presence heartbeat and count | Count reflects live ids; stale pruned | API/D1 | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F16.6N | Heartbeat bad client_id; flood | 400; 429 with timer unaffected | API | C0 | n | NOT RUN | NOT RUN | api/src/room.js:114 (located, not run) | agent |
| F16.7P | Signed-out tool data (med dose, notes, tasks) | Never leaves the browser; check network log | web | C0 | n | NOT RUN | NOT RUN | public/index.html:4188; public/index.html:4203-4204; public/index.html:5885-5898 (located, not run) | agent |
| F16.8P | Third parties loaded on tool pages | Matches privacy policy list | web | C1 | n | PARTIAL | NOT RUN | api/src/__tests__/no-ads.test.js:18; api/src/privacy.js:24; api/src/events.js:108; public/index.html:24-27; public/index.html:7247; public/privacy.html:62 (located, not run) | agent |
| F16.9F | localStorage full, blocked or corrupt | Tools still open | web | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F16.10F | Offline mid-session | Timer continues | web | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F16.11A | Modals: focus trap, Esc, focus return; reduced motion on breathing; command palette | All pass; pacing conveyed in text, not only animation | web | C0 | n | NOT RUN | NOT RUN | api/src/__tests__/breathing-modal.test.js:41; public/index.html:1336 (located, not run) | agent |
| F16.12A | Sounds | No autoplay; visible stop control | web | C0 | n | NOT RUN | NOT RUN | public/index.html:4294 (located, not run) | agent |
| F16.13 | Share the playing mix (any visitor); open the link; unknown, out-of-range and hostile sound/preset params | Link is on focusbro.net and carries layers/levels or preset; opening arms the mix without autoplay; unknown names ignored, levels clamped 0.05-1; no markup injected | web | C0 | n | NOT RUN | NOT RUN | public/index.html:2842; public/index.html:5025-5064; public/index.html:5082; api/src/__tests__/soundscape-share.test.js:35 | agent |
| F16.14 | Tasks, notes (autosave, clear) and intention: add, edit, reload, clear | Kept in localStorage across reload; clear removes; HTML in text stays text | web | C0 | n | NOT RUN | NOT RUN | public/index.html:4188; public/index.html:4203; public/index.html:5332 | agent |
| F16.15 | Medication, sleep and energy logs: add entry, reload, bad or empty input | Entry stored locally and listed; no network request carries it; no treatment claim in copy | web | C0 | n | NOT RUN | NOT RUN | public/index.html:5885; public/index.html:6373; public/index.html:5642 | agent |
| F16.16 | Dopamine menu, distraction overlay and zen mode: open, use, leave by keyboard and Esc | Opens and closes; focus returns; never traps the person | web | C0 | n | NOT RUN | NOT RUN | public/index.html:5627; public/index.html:5380; public/index.html:5418 | agent |
| F16.17 | Binaural tones: start, switch, stop | Sound only after a gesture; stop silences; no health claim | web | C0 | n | NOT RUN | NOT RUN | public/index.html:5518 | agent |
| F16.18 | Wake lock and break reminder: enable, hide tab, return, disable; unsupported browser | Lock released/re-acquired as stated; reminder fires once; unsupported case is said plainly | web | C0 | n | NOT RUN | NOT RUN | public/index.html:3585; public/index.html:5147 | agent |
| F16.X1 | Sticky bars, toasts and modals while tabbing | Focused control never fully hidden | web | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F16.X2 | Volume, seek and mix sliders with taps only | Usable without dragging | web/device | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F16.R1 | Press "Cipher Lo-Fi" under Live Focus Radio, then press again | Starts playing; button aria-pressed true then false; "Nothing playing" when stopped and no other sound; Stop all and volume also act on the radio | web | C0 | n | NOT RUN | NOT RUN | public/index.html:2835; public/index.html:4919; public/index.html:4794 | agent |
| F16.R2 | Radio follows the live track from the station | Polls https://api.groov.nexus/station/cipher-radio/now every 15 s; fetches trackUrl, decodes, equal-power crossfade; keeps at most 2 decoded buffers; one in-flight sync | web | C0 | n | NOT RUN | NOT RUN | public/index.html:4754; public/index.html:4755; public/index.html:4817; public/index.html:4933 | agent |
| F16.R3 | Station or track down, offline, bad audio | Shows "Cipher Lo-Fi unavailable — retrying…" or "track unavailable — waiting for next…"; no exception; failed track not retried; other sounds unaffected | web | C0 | n | NOT RUN | NOT RUN | public/index.html:4817-4860 | agent |
| F16.R4 | Third party named in privacy policy | Pressing the radio sends the visitor's IP to api.groov.nexus; expected: privacy page names it (or decision recorded). Live /privacy.html has no "groov" string on 2026-12-27 | web/code | C1 | n | FAIL | NOT RUN | api/src/privacy.js:48; public/index.html:4754 | agent |
| F16.R5 | Keyboard and screen reader on the radio control | Reachable, named ("Play Cipher Radio live lo-fi focus station"), state announced, one key press stops audio. WCAG 2.2 SC 1.4.2 Audio Control https://www.w3.org/WAI/WCAG22/Understanding/audio-control.html | web | C0 | n | NOT RUN | NOT RUN | public/index.html:2835 | agent |
| F16.R6 | Web Media Session and native Now Playing label with sounds or radio | Title = current mix label; paused state follows the user; no private text | web/device | C0 | n | NOT RUN | NOT RUN | public/index.html:4329-4335 | agent |

### F17. Install as PWA; updates and offline

- **Status now:** 2026-12-27: F17.U1 PARTIAL (live sw.js list read) | F17.3 PARTIAL on b1a1a572 (2026-11-07 public sweep; old); rest NOT RUN
- **Pass bar:** none found; PRODUCT_PRINCIPLES.md:33 is general
- **Read-back:** Cache Storage contents and offline reload
- **Flags:** none specific

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F17.1 | Install on Android and iOS | Opens standalone with icons | device | C6 | y: device | NOT RUN | NOT RUN | api/src/index.js:2816 | founder + agent |
| F17.2 | Deploy a new build with old tab open | Picks up new version without stale page | web | C0 | n | NOT RUN | NOT RUN | public/sw.js:27-70; public/sw.js:147; api/src/sw-kill.js:12-17 (located, not run) | agent |
| F17.3 | Offline reload of `/`, then `/me/` | App shell or clear offline state; no stale private data | web | C0 | n | PARTIAL | NOT RUN | public/sw.js:157 (located, not run) | agent |
| F17.4P | Cache contents after sign-out | No /api responses or other user's HTML cached | web | C0 | n | NOT RUN | NOT RUN | api/src/sw-client.js:91; public/sw.js:51-53; public/sw.js:147 (located, not run) | agent |
| F17.5F | Kill-switch worker | Unregisters and clears caches in a real browser | web | C0 | n | NOT RUN | NOT RUN | api/src/sw-kill.js:12-17 (located, not run) | agent |
| F17.U1 | Visit /pro/, /coach/, /account/, /notifications/, /vapid/ then go offline | Never served from cache (NEVER_CACHE lists them); live sw.js carries the same list (R-SW) | web | C0 | n | PARTIAL | NOT RUN | public/sw.js:16; api/src/__tests__/csp-sw-fix.test.js:57 | agent |
| F17.U2 | Deploy with one pre-cache asset returning 404 | Install fails with the asset path in the error and the old worker keeps running (no half cache); assets fetched with cache: no-cache | web | C0 | n | NOT RUN | NOT RUN | public/sw.js:30-37 | agent |
| F17.U3 | Navigate to / after a deploy | HTML requests revalidate (cache: no-cache); new shell without hard refresh | web | C0 | n | NOT RUN | NOT RUN | public/sw.js:185-187; api/src/__tests__/csp-sw-fix.test.js:64 | agent |

### F18. Native app: install, local reminders, deep links, sound with screen off

- **Status now:** NEW 2026-12-27: F18.I1-I9 (iOS App Store readiness, PRs #511 #512 #513) NOT RUN | NOT RUN, no receipt
- **Pass bar:** none found; docs/MOBILE_APP.md (disagrees with itself on offline, see F18.9F)
- **Read-back:** device screen, OS notification list; server rows as F6/F7
- **Flags:** native build version on the device: UNVERIFIED

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F18.1 | Android build installs, sign in, give word | Local notification at chosen minute on "Check-ins" channel | device | C6 | y: device, prod write | NOT RUN | NOT RUN | UNVERIFIED | founder + agent |
| F18.2 | Exact-alarm prompt: allow and deny | Allowed: on time; denied: still works, honest wording | device | C6 | y: device | NOT RUN | NOT RUN | UNVERIFIED | founder + agent |
| F18.3 | Server push and local notification both present | Person gets one reminder, not two (UNVERIFIED design). Three channels are now possible: web push, FCM and local notification; see F6.M14 | device | C6 | y: device, prod write | NOT RUN | NOT RUN | UNVERIFIED | founder + agent |
| F18.4 | Edit, keep, release, sign out | Scheduled local notifications cancelled or updated; none left with previous user's text | device | C6 | y: device, prod write | NOT RUN | NOT RUN | api/src/native-bridge.js:522; api/src/native-bridge.js:1148; api/src/sw-client.js:91 (located, not run) | founder + agent |
| F18.5 | App link https://focusbro.net/me/ opens app; fingerprint in assetlinks matches store signing key | Verified link | device | C6 | y: console, device | NOT RUN | NOT RUN | mobile/android/app/src/main/AndroidManifest.xml:46-53 (located, not run) | founder |
| F18.6 | Soundscape with screen off; Stop action | Continues; stops | device | C6 | y: device | NOT RUN | NOT RUN | UNVERIFIED | founder + agent |
| F18.7 | External links (Stripe, docs) | Open in system browser | device | C6 | y: device | NOT RUN | NOT RUN | UNVERIFIED | founder + agent |
| F18.8N | No Pro purchase surface or price anywhere in the app | Compliant | device/web | C0 | n | NOT RUN | NOT RUN | api/src/pro.js:95 (located, not run) | agent |
| F18.9F | Launch with no network | offline.html or the cached shell; never a blank screen or browser error | device | C6 | y: device | NOT RUN | NOT RUN | UNVERIFIED | founder + agent |
| F18.10A | TalkBack and large font on /me/ in app | Usable | device | C6 | y: device | NOT RUN | NOT RUN | UNVERIFIED | founder + agent |
| F18.11 | iOS build on a device | Same set; store and signing status UNVERIFIED | device | C6 | y: Apple console, device | NOT RUN | NOT RUN | UNVERIFIED | founder |
| F18.12 | Store listing, data safety, account-deletion URL | Matches behaviour | code | C0 | y: store console | NOT RUN | NOT RUN | mobile/store/push-listing.mjs:140; mobile/ios/App/App/PrivacyInfo.xcprivacy:5 (located, not run) | founder |
| F18.X1 | A web Pro buyer opens the iOS app | Pro features are unlocked in the app only if also sold as in-app purchase, or iOS hides them. Report reads Pro regardless of app UA | code | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F18.X2 | Android Pro owner in app; any text about buying | Consumption only: access is fine; no link or lead to Stripe | code/device | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F18.X3 | iOS review: remote-loading Capacitor shell | Shows native value (local reminders, lock, background audio), not a repackaged site | manual | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | founder or named operator |
| F18.X4 | In-app privacy policy link; app use with notifications denied | Link reachable in app; app usable without enabling notifications | device | C6 | y: device | NOT RUN | NOT RUN | UNVERIFIED | founder + agent |
| F18.X5 | Play Console: health apps declaration and foreground service (mediaPlayback) declaration with video | Both filed and matching behaviour. Exact health filing rule UNVERIFIED | manual | C0 | y: store console | NOT RUN | NOT RUN | UNVERIFIED | founder |
| F18.X6 | Exact-alarm access revoked after reminders are scheduled; also after reboot | Reminders re-scheduled as inexact with honest copy; no SecurityException crash | device | C6 | y: device | NOT RUN | NOT RUN | UNVERIFIED | founder + agent |
| F18.X7 | More than 60 upcoming reminders (the code's cap under iOS 64) and app not opened for weeks | Nearest ones kept, list refills or the person is told; server push covers the rest or the gap is stated | code/device | C0 | n | NOT RUN | NOT RUN | api/src/native-bridge.js:434; api/src/native-bridge.js:517 (code lead) | agent |
| F18.X8 | Samsung/Xiaomi/OnePlus battery saver; force-stop then wait | Reminder arrives, or in-app help explains the setting; after force-stop, reopening re-arms | device | C6 | y: device | NOT RUN | NOT RUN | UNVERIFIED | founder + agent |
| F18.S19 | Native schedule carries checkin_id and the answer resolves that row | Holds rule D4: Native notification carries checkin_id and resolves that row | code | C0 | n | NOT RUN | NOT RUN | api/src/native-bridge.js:522 (located, not run) | agent |
| F18.S29 | Diff PrivacyInfo.xcprivacy collected types against privacy.html | Holds rule M14: iOS privacy manifest matches privacy.html | code | C0 | n | NOT RUN | NOT RUN | mobile/ios/App/App/PrivacyInfo.xcprivacy:5 (located, not run) | agent |
| F18.I1 | iOS Info.plist export compliance | ITSAppUsesNonExemptEncryption = false so TestFlight does not stop for export questions. Apple https://developer.apple.com/documentation/security/complying-with-encryption-export-regulations | code | C0 | n | NOT RUN | NOT RUN | mobile/ios/App/App/Info.plist:38; api/src/__tests__/ios-applock1-contract.test.js:311 | agent |
| F18.I2 | iOS sound with screen locked, incl. Cipher Lo-Fi radio | AVAudioSession .playback + UIBackgroundModes audio: audio continues after lock; stops on user stop | device | C6 | y: device | NOT RUN | NOT RUN | mobile/ios/App/App/AppDelegate.swift:14; mobile/ios/App/App/Info.plist:78 | founder + agent |
| F18.I3 | Native polish bridge message from a wrong origin, a sub-frame, or an unknown op | Ignored; only haptic, nowPlaying, requestReview from the pinned main-frame origin | code/device | C0 | n | NOT RUN | NOT RUN | mobile/ios/App/App/FocusNativePolishBridge.swift:58; mobile/ios/App/App/FocusNativePolishBridge.swift:79; mobile/ios/App/App/FocusNativePolishBridge.swift:95 | agent |
| F18.I4 | In-app rating prompt | Not shown before the 3rd kept word (keptCount >= 3); sent only after "kept" with recorded true; never in the middle of a check-in reply; tone passes Design Law | device/code | C6 | y: device | NOT RUN | NOT RUN | mobile/ios/App/App/FocusNativePolishBridge.swift:97; api/src/me.js:2094; api/src/native-bridge.js:1155 | founder + agent |
| F18.I5 | Haptics on kept word and Lock Screen Now Playing for sounds | light/medium/success haptic; Now Playing title = mix label, paused state correct; clears when sound stops | device | C6 | y: device | NOT RUN | NOT RUN | mobile/ios/App/App/FocusNativePolishBridge.swift:79-93; public/index.html:4329 | founder + agent |
| F18.I6 | Offline fallback page (native, no network) | 25-minute focus timer and 4-4-4-4 box breathing work with zero network; start/reset/stop behave; says scheduled check-ins stay on the phone | device/web | C0 | n | NOT RUN | NOT RUN | mobile/www/offline.html:109-119; mobile/www/offline.html:163; api/src/__tests__/ios-applock1-contract.test.js:367 | agent |
| F18.I7 | iOS release workflow: unsigned archive job then signed export job | archive job has contents:read only (no id-token, no secrets); signed job holds id-token and fetches the App Store Connect key; skip_upload defaults true; fails closed if a secret is missing; guard tests pass in CI | code/CI | C0 | n | NOT RUN | NOT RUN | .github/workflows/ios-release.yml:124; .github/workflows/ios-release.yml:206; .github/workflows/ios-release.yml:214; .github/workflows/ios-release.yml:45 | agent |
| F18.I8 | Dispatch signed iOS release with skip_upload=false (TestFlight upload) | Build reaches TestFlight; listing, screenshots, Apple team and bundle id as in docs/IOS_LAUNCH.md. Founder GO naming the action and sha required | device/CI | C2 | y: deploy, Apple console | NOT RUN | NOT RUN | .github/workflows/ios-release.yml:45; docs/IOS_LAUNCH.md:20; mobile/store/make-ios-screenshots.mjs:1 | founder |
| F18.I9 | iOS Push Notifications capability | Left off for v0.1.0 (docs/IOS_LAUNCH.md:24): no APNs permission prompt in the iOS app; iOS cross-device push stays unavailable until the capability is added (see F6.M12) | device/code | C0 | n | NOT RUN | NOT RUN | docs/IOS_LAUNCH.md:24; api/src/native-bridge.js:640-643 | agent |

### F19. Morning Ritual Lock (Mechanism A)

- **Status now:** NOT RUN, no receipt
- **Pass bar:** PRODUCT_PRINCIPLES.md:24 (release on finish; disable and emergency exit)
- **Read-back:** device screen and local routine state; no server row expected
- **Flags:** none specific

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F19.1 | Set time and steps; alarm fires; complete all steps | Screen releases immediately; tomorrow armed | device | C6 | y: device | NOT RUN | NOT RUN | mobile/android/app/src/main/java/net/focusbro/app/focuslock/RoutineActivity.java:44-50 | founder + agent |
| F19.2 | Skip today; turn off | No further nudge today; disabled stays off | device | C6 | y: device | NOT RUN | NOT RUN | mobile/android/app/src/main/java/net/focusbro/app/focuslock/RoutineActivity.java:53-61 (located, not run) | founder + agent |
| F19.3 | Reboot and app update | Alarm re-armed | device | C6 | y: device | NOT RUN | NOT RUN | UNVERIFIED | founder + agent |
| F19.4 | Doze, battery saver, exact alarm denied, notification denied | Fires or degrades honestly; never traps the phone | device | C6 | y: device | NOT RUN | NOT RUN | UNVERIFIED | founder + agent |
| F19.5 | Phone call and emergency dialer while routine screen up | Always reachable; dialer reachability on a device is UNVERIFIED | device | C6 | y: device | NOT RUN | NOT RUN | mobile/android/app/src/main/java/net/focusbro/app/focuslock/RoutineActivity.java:13-17; mobile/android/app/src/main/AndroidManifest.xml:69 (located, not run) | founder + agent |
| F19.6 | DST, zone change, clock change | Fires at local time once | code | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F19.7N | Too many or too long steps, bad hour from web layer | Rejected/bounded by Routine.of | code | C0 | n | NOT RUN | NOT RUN | mobile/android/app/src/main/java/net/focusbro/app/focuslock/Routine.java:45-58; mobile/android/app/src/main/java/net/focusbro/app/focuslock/FocusLockChannel.java:104-121 (located, not run) | agent |
| F19.8N | Other app or web origin tries to open or change routine | Not possible | code/device | C0 | n | NOT RUN | NOT RUN | api/src/__tests__/android-applock1-contract.test.js:131; mobile/android/app/src/main/java/net/focusbro/app/focuslock/FocusLockChannel.java:48-49; mobile/android/app/src/main/java/net/focusbro/app/focuslock/FocusLockChannel.java:87 (located, not run) | agent |
| F19.9I | Sign out / second account on same phone | Routine is device-local; verify no other person's text shown | device | C6 | y: device | NOT RUN | NOT RUN | UNVERIFIED | founder + agent |
| F19.10F | Corrupt stored routine | No crash loop; lock not shown | code | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F19.11A | TalkBack/VoiceOver: finish, skip, off | All reachable and named | device | C6 | y: device | NOT RUN | NOT RUN | UNVERIFIED | founder + agent |
| F19.12 | Android: long-press the app icon, open the routine shortcut with notifications denied | Native routine screen opens; "Skip today" and "Turn routine off" reachable | device | C6 | y: device | NOT RUN | NOT RUN | mobile/android/app/src/main/res/xml/shortcuts.xml:5; mobile/android/app/src/main/AndroidManifest.xml:27 | founder + agent |
| F19.X1 | Any health or wellbeing claim in lock, listing and guides; breathing and grounding tools | No diagnose or treat claim; a "talk to a doctor" line where health decisions are touched | code | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F19.S27 | Manifest permission baseline, exported=false, FLAG_IMMUTABLE (CI contract test green) | Holds rule M8: Zero new Android permissions; focuslock components not exported; PendingIntent immutable | code | C0 | n | NOT RUN | NOT RUN | api/src/__tests__/android-applock1-contract.test.js:77; api/src/__tests__/android-applock1-contract.test.js:87; api/src/__tests__/android-applock1-contract.test.js:174 (located, not run) | agent |
| F19.S28 | Backup and device-transfer rules exclude focuslock.xml; turning off deletes the store | Holds rule M9: Routine data excluded from cloud backup and device transfer; store wiped on off | device/code | C6 | y: device | NOT RUN | NOT RUN | mobile/android/app/src/main/res/xml/focuslock_backup_rules.xml:4 (located, not run) | founder + agent |

### F20. Privacy, account deletion, retention

- **Status now:** 2026-12-27: F20.M4 PARTIAL (live wording read) | F20.4 PARTIAL on b1a1a572 (2026-11-07 public sweep; old); rest NOT RUN
- **Pass bar:** PRODUCT_PRINCIPLES.md:31; docs/RETENTION.md (stale sync wording, F20.12P)
- **Read-back:** after delete, count rows for the deleted test id in `users`, `commitments`, `commitment_checkins`, `sessions`, `push_subscriptions`, `contact_consent`, `coach_clients`; all 0 or tombstoned
- **Flags:** ANALYTICS_RETENTION_DAYS="395"

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F20.1 | Delete from /me/ with confirm word | All planned tables cleared or anonymised in one batch; cookie expired; login fails | UI/D1 | C0 | n | NOT RUN | NOT RUN | api/src/account-delete.js:53 (located, not run) | agent |
| F20.2 | Schema sweep: every table with user_id or phone is in ACCOUNT_DELETION_PLAN | No orphan table | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/account-delete.js:53 (located, not run) | agent |
| F20.3 | Paid user deletes | Purchase row anonymised, receipt_email null | D1 | C0 | n | NOT RUN | NOT RUN | api/src/account-delete.js:170 (located, not run) | agent |
| F20.4 | Public account-delete page reachable signed out | Gives a working path | web | C1 | n | PARTIAL | NOT RUN | api/src/account-delete.js:451; api/src/account-delete.js:368 | agent |
| F20.5N | Missing confirm, cross-site, non-JSON, no token | 400/403/415/401; nothing deleted | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/account-delete.js:423-446 | agent |
| F20.6I | Delete A with B sharing number, coach link and roster | B intact; A gone from coach views and operator hierarchy | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/account-delete.js:142-174 | agent |
| F20.7F | Batch fails | All or nothing; 500 | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/account-delete.js:196 | agent |
| F20.8 | Old push ticket and local reminders after delete | Ticket 404; reminders gone (device part UNVERIFIED) | API/device | C0 | n | NOT RUN | NOT RUN | api/src/account-delete.js:185-196; api/src/accountability.js:4214-4219 | agent |
| F20.9 | Retention: expired sessions/tokens +1 day, analytics >395 days, 500 row cap | Only those purged | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/retention-purge.js:22; api/src/retention-purge.js:28; wrangler.toml:53 (located, not run) | agent |
| F20.10P | privacy.html, in-app modal, privacy.js list the same processors | Identical | code/web | C0 | n | NOT RUN | NOT RUN | api/src/privacy.js:24 (located, not run) | agent |
| F20.11P | Data export / access request | No export route found; confirm a documented manual path | code | C0 | n | NOT RUN | NOT RUN | public/privacy.html:75; public/privacy.html:78 (located, not run) | agent |
| F20.12P | RETENTION.md says Pro users sync data; /sync routes return 410 | Fix doc or policy wording | code | C0 | n | NOT RUN | NOT RUN | docs/RETENTION.md:3; docs/RETENTION.md:5; api/src/index.js:1750 (located, not run) | agent |
| F20.13P | Sentry scrub with email, phone, JWT, Bearer in an error | Redacted; no bodies or titles | code | C0 | n | NOT RUN | NOT RUN | api/src/index.js:3093 (located, not run) | agent |
| F20.X1 | Home page and app: consumer health data privacy policy link | Prominent link to a policy naming categories, purposes, sources, sharing, third parties and rights; app listing and in-app link too | web | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent; counsel for the legal call |
| F20.X2 | Health-type data collection and any new use of it | Consent, or strictly necessary for the requested service; new categories or purposes get affirmative consent first | code/manual | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent; counsel for the legal call |
| F20.X3 | Access, delete and withdraw request from a guest or locked-out person, and an appeal | Handled within 45 days, no new account required, appeal path stated, processors (Stripe, Telnyx, Resend, Sentry, coach) told of deletion | manual | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | founder or named operator |
| F20.X4 | D1 Time Travel restore after accounts were deleted and numbers sent STOP | Runbook replays deletions and revocations before cron restarts; a restore cannot text a revoked number | manual/D1 | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F20.X5 | privacy.html states how Do Not Track or Global Privacy Control is handled, and third-party tracking | Stated. No such wording found. Official page returned 403; wording UNVERIFIED | code | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F20.X6 | Decide FTC Health Breach Notification Rule scope; incident runbook counts unauthorized disclosure (not only hacks) | Written decision. Scope turns on drawing from multiple sources; likely out, UNVERIFIED | manual | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent; counsel for the legal call |
| F20.S5 | Delete an account seeded with a KV user:{id}:latest key and a return_nudge_sent event; both gone | Holds rule P6: Deletion also removes legacy KV user:{id}:latest keys; P7: Deletion removes return_nudge_sent events keyed in event_data | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/account-delete.js:197; api/src/account-delete.js:81 (located, not run) | agent |
| F20.S6 | Documented operator steps for an under-13 report and other manual data requests | Holds rule P15: Under 13: not collected knowingly; delete on report | manual | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | founder or named operator |
| F20.M1 | Delete account with registered devices | mobile_push_tokens rows for the user removed in the same delete pass; listed in the data-removed table "mobile app push tokens" | D1 | C0 | n | NOT RUN | NOT RUN | api/src/account-delete.js:74 (mobile_push_tokens in the delete list; no test assertion located, UNVERIFIED) | agent |
| F20.M2 | Password reset consumed | All the user's mobile_push_tokens deleted with the sessions (stolen-phone case) | D1 | C0 | n | NOT RUN | NOT RUN | api/src/account-recovery.js:361 | agent |
| F20.M3 | Retention purge run | Tokens whose session is missing, revoked, expired (past grace) deleted in batches; result key mobile_push_tokens; missing table tolerated | D1 | C0 | n | NOT RUN | NOT RUN | api/src/retention-purge.js:47; api/src/retention-purge.js:61 | agent |
| F20.M4 | Privacy page vs data flow after FCM | Page says local device alarms stay on device AND that signed-in cross-device push registers a device token and sends a generic wake-up with no commitment text; matches F6.M7. Live page already contains the cross-device wording (R-PRIV 2026-12-27) | web/code | C1 | n | PARTIAL | NOT RUN | api/src/privacy.js:13; api/src/privacy.js:36; api/src/checkins-cron.js:85-94 | agent |

### F21. Safety: a word that signals distress

- **Status now:** NOT RUN, no receipt
- **Pass bar:** PRODUCT_PRINCIPLES.md:25 (calm crisis support)
- **Read-back:** create response and lock-screen text; `SELECT status,persona FROM commitments WHERE user_id=?`
- **Flags:** none specific

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F21.1 | Create and edit a word with a matching phrase | Saved; 988 support note shown; calm tone even if hype persona | API/UI | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:1395; api/src/accountability.js:1450 (located, not run) | agent |
| F21.2 | Push, SMS, coach opener, return nudge for that word | Phrase never echoed; neutral text; no coach script | code | C0 | n | NOT RUN | NOT RUN | api/src/checkins-cron.js:279 (located, not run) | agent |
| F21.3P | Console, events, Sentry | Raw text absent; create-path event data carries no title (code); event sink and Sentry path not traced: UNVERIFIED | code | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:3900-3908; api/src/accountability.js:3923 (located, not run) | agent |
| F21.4N | Ordinary idioms ("kill it at the gym") | Not flagged; record false positives and negatives | code | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:1395 | agent |
| F21.5 | Phrase only in details or note | Behaviour UNVERIFIED; record and decide | code | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:1395; api/src/checkins-cron.js:279 | agent |
| F21.6A | Support note announced by screen reader | Announced. Code lead: #commitMsg (me.js:3033) has no role or aria-live (#commitErr, me.js:3034, same), so the announcement check is expected to fail; UNVERIFIED with a screen reader, not run | web | C0 | n | NOT RUN | NOT RUN | api/src/accountability.js:3919; api/src/me.js:2613; api/src/me.js:3033 (located, not run) | agent |

### F22. Operate: health, cron, internal and retired routes, deploy

- **Status now:** 2026-12-27 GET: F22.1, F22.M1, F22.M3, F22.M5 PASS; F22.12, F22.M6 PARTIAL | F22.1 PASS, F22.3N/F22.12 PARTIAL, F22.6N FAIL on b1a1a572 (2026-11-07 public sweep; old); F22.S15 repo scan 2026-12-02
- **Pass bar:** docs/REQUIREMENTS.md R-100, R-102, R-103, R-214; docs/SLO.md:9-35
- **Read-back:** GET /health (build_sha, schema_in_step, cron); workflow run logs
- **Flags:** SENTRY_DSN, CRON_TRIGGER_KEY, FOUNDER_USER_ID secrets: UNVERIFIED; FOUNDER_EMAIL set (not reproduced); workers_dev=false

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F22.1 | GET /health | 200, build_sha = deployed sha, schema_in_step true, cron not stale | API | C1 | n | PASS | NOT RUN | api/src/index.js:2516; api/src/index.js:2492; .github/workflows/deploy.yml:35 (located, not run) | agent |
| F22.2 | Heartbeat workflow and prod smoke green on current sha | Green | code | C1 | n | NOT RUN | NOT RUN | .github/workflows/heartbeat.yml:12 (located, not run) | agent |
| F22.3N | GET only: /api/internal/metrics with no key and a wrong key; GET on run-checkins | metrics refuses (401 if configured, 404 if not); GET run-checkins gives 404 (says nothing about the key: F22.15N does) | API | C1 | n | PARTIAL | NOT RUN | api/src/index.js:2366; api/src/index.js:2427; api/src/index.js:2276 | agent |
| F22.4 | Founder metrics read with key or founder session | Aggregates only, no PII | API | C1 | y: secret | NOT RUN | NOT RUN | api/src/index.js:2366; api/src/index.js:2427 | founder |
| F22.5N | Non-founder session on metrics and replay | 401; an unverified account holding the founder address gets 401 | API/code | C0 | n | NOT RUN | NOT RUN | api/src/index.js:2389 (located, not run) | agent |
| F22.6N | GET only: /sync/data, /sync/devices, /sync/history; /api/billing/portal and /tier; /api/gallery | 410 for sync and gallery; billing gives 404 with BILLING_ENABLED unset (billing status code UNVERIFIED in code) | API | C1 | n | PARTIAL | NOT RUN | api/src/index.js:1750-1752; api/src/index.js:1796-1797; api/src/index.js:2904-2905; api/src/index.js:199 | agent |
| F22.7N | /sync/events: unknown type, bad time, oversize, huge batch | Rejected or truncated; no other user id accepted | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/events.js:108; api/src/events.js:117 (located, not run) | agent |
| F22.8F | Cron stage throws; delivery fails 3 ticks; KV down | stage_errors and delivery_degraded on /health; alert fires | code | C0 | n | NOT RUN | NOT RUN | api/src/checkins-cron.js:1360; api/src/index.js:2516-2528 (located, not run) | agent |
| F22.9F | Migrations 0000-0020 on empty local D1, and code against previous schema | Apply cleanly; parity test passes | D1 | C0 | n | NOT RUN | NOT RUN | api/src/__tests__/schema-parity.test.js:40; api/src/__tests__/schema-parity.test.js:89 (located, not run) | agent |
| F22.10 | Rollback drill per SLO.md | Previous sha serving, schema still valid | code | C2 | y: deploy | NOT RUN | NOT RUN | docs/SLO.md:23 | founder |
| F22.11 | Unit, smoke-unit and Playwright suites | Green in CI (never locally) | code | C0 | n | NOT RUN | NOT RUN | api/vitest.config.js:30 (located, not run) | agent |
| F22.12 | Security headers, CSP mode, HSTS, frame deny, CORS preflight from foreign origin | As configured; app shell now ENFORCES a baseline CSP and reports the strict one; HSTS >= 1 year with subdomains, nosniff, referrer policy, CSP object-src none, base-uri, frame-ancestors, on HTML, API, 404 and audio | API | C1 | n | PARTIAL | NOT RUN | api/src/index.js:152; api/src/index.js:161; api/src/index.js:759 | agent |
| F22.13 | workers.dev and preview URLs | Not reachable | API | C1 | n | NOT RUN | NOT RUN | wrangler.toml:8; api/src/__tests__/wrangler-isolation.test.js:128-129 (located, not run) | agent |
| F22.14F | Delivery promise: 7-day on-time measure on a dogfood word | No duplicates. Record p50 and p95 lateness. PROPOSED bar p95 under 2 min, not a pass/fail until the founder decides | D1 | C2 | y: prod write | NOT RUN | NOT RUN | docs/SLO.md:9 (no p95 target there) | founder + agent |
| F22.15N | POST run-checkins and seed-dogfood (x-cron-key), webhook replay (metrics auth): key unset, then wrong key | Unset: 404. Wrong: 401. No check-in sent, no row written | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/index.js:2276-2278; api/src/index.js:2303-2306; api/src/index.js:2452-2456 | agent |
| F22.16N | POST /sync/data, /sync/devices, /privacy/delete; POST billing create-checkout and webhook; POST /sync/events signed out | Retired routes 410; billing refused with BILLING_ENABLED unset (code UNVERIFIED); /sync/events (still live) 401; nothing written | API/D1 | C0 | n | NOT RUN | NOT RUN | api/src/index.js:1751-1762; api/src/index.js:1795; api/src/index.js:1804; api/src/index.js:1946 | agent |
| F22.S8 | SENTRY_DSN unset, malformed, unreachable: request and cron still succeed | Holds rule P20: Sentry is fail-open: unset/invalid/unreachable never blocks a request or cron | code | C0 | n | NOT RUN | NOT RUN | api/src/index.js:3121 (located, not run) | agent |
| F22.S15 | Secret scan of repo and wrangler vars (names and lengths only in the report) | Holds rule A18: Secrets only as Worker secrets, never in source or vars | code | C0 | n | PARTIAL | NOT RUN | wrangler.toml:53 (located, not run) | agent |
| F22.S16 | Named owner and clock for security@ acknowledgement (48 h) and triage (7 d) | Holds rule A19: Vulnerability reports: acknowledge within 48 h, triage within 7 days | manual | C0 | n | NOT RUN | NOT RUN | api/src/index.js:2208 (located, not run) | founder or named operator |
| F22.S17 | Every Stripe webhook route rejects a bad or missing signature, and is 404 while billing is off | Holds rule A21: Stripe webhook routes verify signatures before handling | code | C0 | n | NOT RUN | NOT RUN | api/src/index.js:1946-1952; api/src/billing.js:151; api/src/index.js:199-200 (located, not run) | agent |
| F22.S20 | Every authenticated mutable GET returns Cache-Control no-store | Holds rule D5: Mutable authenticated reads are no-store, client fetch too; whether every authenticated GET uses jsonResponse, and the client fetch side, are UNVERIFIED | API | C0 | n | NOT RUN | NOT RUN | api/src/index.js:684-701; api/src/index.js:2746 (located, not run) | agent |
| F22.S33 | Name where availability, 5xx rate and p95 are read and who acts | Holds rule O2: 99.9% non-5xx over 30 days; budget burn >50% in 7 days pauses features; O5: Rollback on: bad /health or sha, schema drift, 5xx >1% over 5 min, cron stale; O11: p95: reads <=200 ms warm, writes <=800 ms, webhooks <=3 s; declared in docs/SLO.md | manual | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | founder or named operator |
| F22.S34 | Every migration has a ROLLBACK comment and no drop/rename | Holds rule O8: Migrations append-only, expand/contract, with ROLLBACK comment. Code lead: 0001 and 0002 contain no ROLLBACK text, so this is expected to fail for those two | code | C0 | n | NOT RUN | NOT RUN | migrations/0001_auth_action_tokens.sql:1; migrations/0002_email_verification.sql:1 (located, not run) | agent |
| F22.S35 | Read branch protection: test and smoke required | Holds rule O9: main is protected with required checks test and smoke | API | C1 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F22.S36 | CI runs npm audit --audit-level=high and CodeQL, or a recorded exception | Holds rule O12: npm audit high and CodeQL on every PR | code | C0 | n | NOT RUN | NOT RUN | UNVERIFIED | agent |
| F22.M1 | Migration 0021_mobile_push_tokens on an empty local D1 and prod schema state | Table has CHECK platform in (android, ios), UNIQUE token, two indexes; D1_SCHEMA_VERSION = 0021; prod /health schema_in_step true | D1/API | C1 | n | PASS | NOT RUN | migrations/0021_mobile_push_tokens.sql:3; api/src/config.js:12 | agent |
| F22.M2 | api/schema.sql bootstrap vs migration 0021 | api/schema.sql must also create mobile_push_tokens, but currently lacks it (grep mobile_push_tokens api/schema.sql returns nothing on 9f19183; line 517 is sms_send_counters from 0020). Decide whether the parity test must cover it. Code fail-opens on a missing table | code | C0 | n | NOT RUN | NOT RUN | api/schema.sql:517; migrations/0021_mobile_push_tokens.sql:3 | agent |
| F22.M3 | App shell CSP after #505/#508 | / enforces the baseline policy (script-src allows unsafe-inline until Stage 3) AND sends the strict policy as Report-Only; guides enforce the strict policy; media-src and connect-src name only https://api.groov.nexus (no wildcard); fonts allowed from fonts.googleapis.com / fonts.gstatic.com | API | C1 | n | PASS | NOT RUN | api/src/index.js:129; api/src/index.js:139-141; api/src/index.js:172-177; api/src/__tests__/csp-sw-fix.test.js:27 | agent |
| F22.M4 | Deploy workflow CSP smoke refuses a flip | Fails if the guide page allows unsafe-inline, the app shell loses report-only or baseline policy, or strict policy lands on the shell | CI | C0 | n | NOT RUN | NOT RUN | .github/workflows/deploy.yml:110-138 | agent |
| F22.M5 | No workers.dev reference in served HTML | Zero "workers.dev" in / and app shell | web | C1 | n | PASS | NOT RUN | api/src/__tests__/worker-routing.test.js:92-97 (renders the app shell, asserts no workers.dev); wrangler flag is F22.13 | agent |
| F22.M6 | HSTS header on HTML | max-age >= 31536000 with includeSubDomains (code line sets both) | API | C1 | n | PARTIAL | NOT RUN | api/src/index.js:164 | agent |
| F22.M7 | Dependency advisories: hono 4.13.28 (api), vite 8.4.4 (api dev), mobile lockfile cross-spawn and tar | Lockfiles at fixed versions; npm audit in CI shows no critical/high; hono not downgraded | CI | C0 | n | NOT RUN | NOT RUN | api/package-lock.json:3234; mobile/package-lock.json:1 | agent |

### F23. Read the public Follow-Through Index

- **Status now:** NOT RUN, no receipt
- **Pass bar:** the floors and definitions in api/src/guides/follow-through.js:27-80 (no R- row found)
- **Read-back:** GET /api/public/follow-through against a hand count from `analytics_events`
- **Flags:** KV_CACHE key follow-through:v1, 3600 s

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F23.1 | Index page and /api/public/follow-through below the floors (under 30 resolved; cohort under 30) | Counts and rates withheld; only "fewer than 30"; 7-day return has its own floor | code | C0 | n | NOT RUN | NOT RUN | api/src/guides/follow-through.js:50-80 | agent |
| F23.2P | Both surfaces with seeded accounts and word titles | Aggregates only: no id, email, title or per-person figure | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/guides/follow-through.js:50-80; api/src/index.js:2685-2691 | agent |
| F23.3 | Seeded ledger at and above both floors | Published figures equal a hand count from D1 over the 30-day window; page and JSON agree | code/D1 | C0 | n | NOT RUN | NOT RUN | api/src/guides/follow-through.js:90-110 | agent |
| F23.4F | No DB, throwing query, broken KV cache | "unavailable", never a 500, never a stale invented figure | code | C0 | n | NOT RUN | NOT RUN | api/src/guides/follow-through.js:90-110 | agent |
| F23.5 | Prod GET of page and JSON: status, Cache-Control, CORS from a foreign origin, sitemap entry, keyboard/320px | 200; max-age=3600; Access-Control-Allow-Origin * on the JSON only; script-free page; listed in sitemap | web/API | C1 | n | NOT RUN | NOT RUN | api/src/index.js:2678-2691; api/src/index.js:2801 | agent |

### F24. Founder rulings since 2026-12-13 and cross-cutting rules

- **Status now:** NOT RUN except where a 2026-12-27 GET receipt is cited (RUN-STATUS-20261227.md)
- **Pass bar:** the memory files named in each row (`/home/ap/.claude/projects/-home-ap-projects-Factory/memory/`). No FocusBro-specific ruling is dated 2026-12-13 or later; these are fleet rules that apply to FocusBro (project_per_app_test_plans_2026-12-13.md is the program that created this plan). Applicability of each is stated in the row
- **Read-back:** receipts, CI runs, cite-lint output

| id | check | expected | driver | cost | door | prod | staging | evidence | owner |
|---|---|---|---|---|---|---|---|---|---|
| F24.1 | Founder 12-17 "we should always be testing": proofs re-run after every prod deploy and before they age out | Heartbeat (every 15 min) runs prod-smoke; after each deploy the P3 GET set re-runs on the new build_sha; every receipt names the sha. Plan receipt today is for 9f19183 only | CI/API | C1 | n | PARTIAL | NOT RUN | .github/workflows/heartbeat.yml:12; .github/workflows/heartbeat.yml:43 | agent |
| F24.2 | Founder 12-20 "do not play battleship": scope from a mechanical inventory | Inventory of routes, flags, crons, D1 tables, env vars, webhooks at the head: every item named by a case. New this round: POST/DELETE /api/push/device, table mobile_push_tokens, FCM_* env, LOGOUT_PUSH_PURGE_TIMEOUT_MS, Cipher radio, APP_SHELL_CSP. A gate script listing UNCOVERED is not yet built for FocusBro (UNVERIFIED) | code | C0 | n | NOT RUN | NOT RUN | api/src/index.js:129; api/src/push-routes.js:144; api/src/push-routes.js:239; migrations/0021_mobile_push_tokens.sql:3 | agent |
| F24.3 | Founder 12-20 "completed state" copy rule | Public copy (home, guides, /pro/, privacy, store text) in present tense for features that exist; no coming/soon/not-live promises about features. Scan result is a list for the founder to rule on; no replacement wording proposed here | web/code | C0 | n | NOT RUN | NOT RUN | public/index.html:3242; public/privacy.html:1 | agent |
| F24.4 | Founder 12-19 "no more founder card money runs" for the Pro $9.99 purchase/refund proof | F13.3M and F13.8M never use the founder's card or account; use an owned throwaway account and Stripe test mode first; check whether the change is behind an unset flag before calling a money case stale | web/D1 | C5 | y: money, prod write | NOT RUN | NOT RUN | api/src/pro.js:413; api/src/pro.js:186 | founder |
| F24.5 | Founder 12-18 pro bar and 12-18 "ambiguous yes is not a go": every founder batch | Batch sent to the founder has receipts, cite-lint 0 bad, one named action per GO, reply-by date; nothing weak sent; a yes that does not name the action is not a GO for F13.3M, F18.I8, F22.10 | process | C0 | n | NOT RUN | NOT RUN | .github/workflows/ios-release.yml:45 | agent |

### Test data and fixtures (none exist yet; create locally first)

| Fixture | Used by | Setup and cleanup |
|---|---|---|
| Accounts A and B (owned throwaway), one guest G | isolation, F2-F9 | C0: create through the API on a fresh `--persist-to` directory; delete the directory after. Prod: only with a go; delete through /account/delete and read back |
| Coaches C1, C2; client link pending, active, ended | F14, F15 | create through the coach API; end links after |
| Words: due now, +3 min, daily, weekdays, paused, released, kept with note | F5-F9, F23 | create through the API; DST and zone cases use fixed dates |
| Kept history across two zones, above and below card and Index floors | F8.9, F9.3, F23 | local D1 inserts only; never on prod |
| Fake Stripe, Telnyx, Resend and push endpoint | F4, F6, F10-F13 | local stubs; check no live key is loaded |
| Owned mail alias, owned phone, Android and iOS devices | P4-P6 | founder supplies; record last 4 only |
| Titles: HTML, emoji, RTL override, 200/201 chars, distress and idiom phrases | F5, F21 | invented test strings only |

**Receipt notes for rows with a status**

- F1.2 PARTIAL: 2026-12-27 GET (RUN-STATUS-20261227.md R-STATIC): 32/32 sitemap URLs 200; titles and internal links not checked. Earlier 2026-11-07 build b1a1a572: 33/33 (~/.cache/focusbro-test/PUBLIC-REPORT.md)
- F1.3 PARTIAL: 2026-12-27 GET (R-STATIC): robots, sitemap, manifest, assetlinks, security.txt 200; ads.txt 404; /me/ and /coach/ not in sitemap; icons not read. 2026-11-07 b1a1a572 had security.txt and ads.txt 404
- F1.4 PARTIAL: 2026-11-07 public sweep, build b1a1a572 (~/.cache/focusbro-test/PUBLIC-REPORT.md): pages 200; reply window not checked
- F1.5N PARTIAL: 2026-12-27 GET: /nope-x with Accept text/html gives 404 text/html and cache-control no-store; /api/x gives 404 application/json {"error":"Not found"}. Links on the HTML 404 not found by a quick `<a ` count (0): unconfirmed. Last seen FAIL on b1a1a572 (2026-11-07, raw JSON), now fixed for content type
- F1.6 PARTIAL: 2026-12-27 GET /: no Set-Cookie header; no googletagmanager/doubleclick/adsbygoogle/google-analytics string in the body. Network-log check in a browser not run. Last seen PASS on b1a1a572 (2026-11-07)
- F1.10A PARTIAL (last seen FAIL, not re-read on 9f19183): 2026-11-07 public sweep, build b1a1a572 (~/.cache/focusbro-test/PUBLIC-REPORT.md): serious axe findings on home nav (360/390), guides lede link, 404
- F1.S30 PARTIAL (last seen FAIL, not re-read on 9f19183): 2026-11-07 public sweep, build b1a1a572 (~/.cache/focusbro-test/PUBLIC-REPORT.md): tap targets under 44 px on several pages; axe 0 violations on /pro/ and /me/
- F4.X1 PARTIAL: 2026-11-07 public sweep, build b1a1a572 (~/.cache/focusbro-test/PUBLIC-REPORT.md): DNS: SPF, Resend DKIM, DMARC p=none on latwoodtech.com; TLS and brand match not proven
- F9.5N PASS: 2026-12-27 GET /api/me/report signed out: 401 application/json {"error":"Unauthorized"} (also 401 on b1a1a572, 2026-11-07)
- F16.8P PARTIAL: 2026-12-27 GET (R-PRIV): live privacy page now names Google Fonts (the 2026-11-07 b1a1a572 FAIL item); radio host api.groov.nexus not named, see F16.R4
- F17.3 PARTIAL: 2026-11-07 public sweep, build b1a1a572 (~/.cache/focusbro-test/PUBLIC-REPORT.md): offline reload of shell 200 in 3 browsers; /me/ private-data check not run
- F20.4 PARTIAL: 2026-11-07 public sweep, build b1a1a572 (~/.cache/focusbro-test/PUBLIC-REPORT.md): /account/delete 200, needs sign-in; path not exercised
- F22.1 PASS: 2026-12-27 GET /health (R-HEALTH): build_sha 9f19183 = main head, schema 0021 in step, cron age 15 s not stale. (2026-11-07 b1a1a572 earlier)
- F22.3N PARTIAL: 2026-11-07 public sweep, build b1a1a572 (~/.cache/focusbro-test/PUBLIC-REPORT.md): metrics 401 and run-checkins 404 on GET; no wrong-key probe
- F22.6N PARTIAL: 2026-12-27 GET: /sync/data, /sync/devices, /sync/history, /api/gallery all 410 {"error":"Gone"}; /api/billing/portal and /api/billing/tier 404 (matches expected). Earlier 2026-11-07 (b1a1a572) FAIL was /api/gallery 200, now fixed. POST half is F22.16N. Old note: 2026-11-07 public sweep, build b1a1a572 (~/.cache/focusbro-test/PUBLIC-REPORT.md): billing 404 as expected, but /api/gallery answered 200 (expected 410); 410s on sync routes not observed
- F22.12 PARTIAL: 2026-12-27 GET (R-HDR-HOME): enforced baseline CSP plus report-only strict CSP, nosniff, frame deny, referrer seen; HSTS without includeSubDomains (F22.M6); API/404/audio/preflight not re-read. 2026-11-07: CSP report-only
- F22.S15 PARTIAL (stale: tree has changed since 2026-12-02, re-run on 9f19183): repo check, not a prod run: no real secrets in HEAD or history, 2026-12-02 git grep (~/.cache/focusbro-hygiene-20261202/REPORT.md)

**Changes made while merging**

- F1.3: rewritten per standards R1: ads retired
- F1.6: rewritten per standards R4: banner removed
- F2.7N: absorbs S10
- F3.8N: absorbs S12
- F4.1: mail stubbed
- F4.6N: absorbs S13
- F6.13I: corrected per standards: code has a sign-out forget() path
- F11.9N: expected to FAIL: no timestamp age check seen; Telnyx says reject >5 min
- F16.4: absorbs S26
- F18.9F: docs/MOBILE_APP.md disagrees with itself: accept offline.html or the cached shell
- F22.5N: absorbs S11
- F22.12: absorbs F22.X1
- F22.S35: 2026-11-07 code read said branch protection unset; not re-read
- D1-D9, M1-M7: see section 6.

## 3. Run order, time and cost

Planning estimates, not measurements (per case: code 10 min, D1 8, API 5, web/UI 8, device or manual 20, prod GET 3); fixture setup not included.

| Phase | What | Cases | Est. hours | How | Money |
|---|---|---|---|---|---|
| P0 | CI green on the target sha; migrations on empty local D1 | 2 | 0.3 | CI + local | $0 |
| P1 | Free, highest risk: isolation, money rules, safety, check-first leads | 59 | 8.9 | local wrangler dev --local, fakes | $0 |
| P2 | Free, everything else at C0 | 273 | 40.0 | local; CI for heavy suites | $0 |
| P3 | Prod read-only GETs (plus DNS, branch-protection read) | 25 | 1.2 | paced GET from one IP | $0 |
| P4 | One founder batch: devices, prod writes, real mail, consoles, secret, rollback drill, TestFlight dispatch | 42 | 12.5 | founder GO; owned accounts | $0 charges; device time |
| P5 | Pro purchase then full refund on an owned account (not the founder card) | 3 | 0.4 | founder GO | $9.99 charged then refunded; Stripe fee not returned, amount UNVERIFIED |
| P6 | Live SMS, only after 10DLC approval and the flag | 2 | 0.7 | founder GO; owned phone | per-segment carrier fee, amount UNVERIFIED |
| **Total** | | **406** | **64.1** | | |

Order inside P1: (1) F10.X1, F5.X1, F11.X1, F11.X2, F10.X2; (2) isolation and money ids; (3) F21 safety; (4) rest. Stop and file a fix when a P1 case fails; do not carry a cross-account or money failure into P4.

- **P0:** F22.9F, F22.11
- **P1:** F1.S1, F1.S3, F2.7N, F2.8I, F2.X1, F3.8N, F4.9I, F5.12I, F5.X1, F5.S23, F6.13I, F6.14I, F6.X1, F7.11I, F8.6I, F9.6I, F10.7I, F10.8M, F10.X1, F10.X2, F11.10I, F11.X1, F11.X2, F12.8I, F13.4M, F13.5M, F13.6M, F13.7M, F13.14I, F13.X1, F14.8I, F14.9I, F14.15, F14.X1, F14.X2, F15.7I, F15.8M, F20.6I, F20.12P, F20.X1, F20.X4, F21.1, F21.2, F21.3P, F21.4N, F21.5, F21.6A, F23.2P, F6.M3, F6.M5, F6.M7, F6.M12, F20.M1, F18.I3, F18.I7, F22.M2, F22.M6, F24.2, F24.5
- **P2:** F1.7N, F1.8P, F1.9F, F1.10A, F1.11, F1.X1, F1.S4, F1.S30, F1.S31, F2.1, F2.2, F2.3, F2.4, F2.5N, F2.6N, F2.9F, F2.10F, F2.S2, F3.1, F3.2, F3.3, F3.4, F3.5N, F3.6N, F3.7N, F3.9N, F3.10F, F3.11P, F3.12A, F3.X1, F3.X2, F3.X3, F3.X4, F3.S9, F4.1, F4.3, F4.4N, F4.5N, F4.6N, F4.7N, F4.8F, F4.10A, F4.X2, F4.X3, F5.1, F5.2, F5.3, F5.4, F5.5, F5.6, F5.7, F5.8, F5.9, F5.10N, F5.11N, F5.13P, F5.14F, F5.15F, F5.16A, F5.17, F5.X2, F5.X3, F5.X4, F5.X5, F5.X6, F5.S7, F5.S14, F5.S32, F6.3, F6.4, F6.5N, F6.6N, F6.7N, F6.8F, F6.9F, F6.10F, F6.11F, F6.12F, F6.15P, F6.X3, F6.X5, F6.X6, F6.S22, F7.1, F7.3, F7.4, F7.5, F7.6, F7.7, F7.8N, F7.9N, F7.10N, F7.12F, F7.13F, F7.X1, F7.S18, F7.S24, F8.1, F8.2, F8.3N, F8.4N, F8.5, F8.7F, F8.8A, F8.9, F8.S21, F9.1, F9.2, F9.3, F9.4, F9.5N, F9.7F, F9.8A, F10.1, F10.2, F10.3N, F10.4N, F10.5N, F10.6N, F10.9P, F10.10F, F10.12A, F10.X3, F11.1, F11.2, F11.3, F11.4, F11.5, F11.6N, F11.7N, F11.8N, F11.9N, F11.11F, F11.X3, F11.X4, F11.X5, F11.X6, F12.1, F12.2, F12.3N, F12.4N, F12.5N, F12.6N, F12.7N, F13.1, F13.2, F13.9N, F13.10N, F13.11N, F13.12F, F13.13F, F13.15P, F13.16, F13.17A, F13.X2, F13.X3, F13.X4, F13.S25, F14.1, F14.2, F14.3, F14.4, F14.5, F14.6N, F14.7N, F14.10P, F14.11P, F14.12N, F14.13, F14.14A, F15.1, F15.2, F15.3, F15.4N, F15.5N, F15.6N, F15.9F, F15.10A, F16.1, F16.2, F16.4, F16.5, F16.6N, F16.7P, F16.9F, F16.10F, F16.11A, F16.12A, F16.13, F16.14, F16.15, F16.16, F16.17, F16.18, F16.X1, F16.X2, F17.2, F17.3, F17.4P, F17.5F, F18.8N, F18.X1, F18.X2, F18.X3, F18.X7, F18.S19, F18.S29, F19.6, F19.7N, F19.8N, F19.10F, F19.X1, F19.S27, F20.1, F20.2, F20.3, F20.5N, F20.7F, F20.8, F20.9, F20.10P, F20.11P, F20.13P, F20.X2, F20.X3, F20.X5, F20.X6, F20.S5, F20.S6, F22.5N, F22.7N, F22.8F, F22.15N, F22.16N, F22.S8, F22.S15, F22.S16, F22.S17, F22.S20, F22.S33, F22.S34, F22.S36, F23.1, F23.3, F23.4F, F6.M1, F6.M2, F6.M4, F6.M6, F6.M8, F6.M9, F6.M10, F6.M11, F3.M1, F3.M2, F3.M3, F3.M4, F20.M2, F20.M3, F16.R1, F16.R2, F16.R3, F16.R5, F16.R6, F17.U1, F17.U2, F17.U3, F18.I1, F18.I6, F18.I9, F22.M4, F22.M7, F24.3
- **P3:** F1.1, F1.2, F1.3, F1.4, F1.5N, F1.6, F4.X1, F16.3, F16.8P, F20.4, F22.1, F22.2, F22.3N, F22.6N, F22.12, F22.13, F22.S35, F23.5, F20.M4, F16.R4, F1.P1, F22.M1, F22.M3, F22.M5, F24.1
- **P4:** F4.2, F6.1, F6.2, F6.X2, F6.X4, F7.2, F7.14A, F13.X5, F17.1, F18.1, F18.2, F18.3, F18.4, F18.5, F18.6, F18.7, F18.9F, F18.10A, F18.11, F18.12, F18.X4, F18.X5, F18.X6, F18.X8, F19.1, F19.2, F19.3, F19.4, F19.5, F19.9I, F19.11A, F19.12, F19.S28, F22.4, F22.10, F22.14F, F6.M13, F6.M14, F18.I2, F18.I4, F18.I5, F18.I8
- **P5:** F13.3M, F13.8M
- **P6:** F10.11, F11.12

### Full-wave run order (rewritten 2026-12-27 for head 9f19183)

Rules for the wave: heavy suites (full vitest, Playwright, workerd pool) run in CI only on this host; locally one test file at a time under `systemd-run --user --scope -p MemoryMax=4G -p MemorySwapMax=0`; no daily dial or send caps are added to owned-account runners (founder 12-21, feedback_no_test_dial_caps_2026-12-21.md; FocusBro has no dial, SMS outbound stays off); every receipt names the build_sha.

**Wave 0, gate (serial, CI + local, about 1 h):** CI green on 9f19183 (F22.9F, F22.11, F22.M4, F22.M7, F18.I7 guard tests); migrations apply on an empty local D1 (F22.M1, F22.2); cite-lint 0 bad. Stop here if CI is red.

**Wave 1, check-first leads (serial, first, FREE):** F6.M12, F6.M5, F22.M2, F22.M6, F16.R4, then the older leads F10.X1, F5.X1, F11.X1, F11.X2, F10.X2. A failing lead is filed as a defect before Wave 2 starts. A cross-account, consent, money or safety failure stops the run.

**Wave 2, four lanes in parallel (all FREE, no founder):**
- Lane A, API/code, local `wrangler dev --local` with fakes: F1.9F, F1.S1, F1.S3, F2.6N, F2.7N, F2.8I, F2.10F, F3.2, F3.4, F3.5N, F3.6N, F3.7N, F3.8N, F3.9N, F3.10F, F3.11P, F3.X1, F3.X2, F3.X3, F3.X4, F4.4N, F4.5N, F4.6N, F4.7N, F4.8F, F4.X2, F4.X3, F5.4, F5.8, F5.11N, F5.17, F5.X1, F5.X3, F5.X5, F5.S14, F5.S23, F6.3, F6.6N, F6.8F, F6.11F, F6.15P, F6.X1, F6.X5, F6.X6, F6.S22, F7.5, F7.9N, F8.4N, F8.6I, F8.7F, F9.5N, F9.6I, F10.4N, F10.5N, F10.10F, F10.X1, F10.X2, F10.X3, F11.3, F11.6N, F11.9N, F11.X1, F11.X2, F11.X3, F11.X4, F11.X5, F11.X6, F12.6N, F12.7N, F13.6M, F13.10N, F13.11N, F13.12F, F13.13F, F13.16, F13.X1, F13.X2, F13.X3, F13.X4, F13.S25, F14.5, F14.6N, F14.7N, F14.10P, F14.11P, F14.12N, F14.13, F15.4N, F15.5N, F15.6N, F15.8M, F16.6N, F18.X1, F18.X2, F18.X7, F18.S19, F18.S29, F19.6, F19.7N, F19.8N, F19.10F, F19.X1, F19.S27, F20.8, F20.10P, F20.11P, F20.12P, F20.13P, F20.X2, F20.X5, F21.1, F21.2, F21.3P, F21.4N, F21.5, F22.5N, F22.8F, F22.S8, F22.S15, F22.S17, F22.S20, F22.S34, F22.S36, F23.1, F23.4F, F6.M2, F6.M7, F6.M8, F6.M10, F6.M11, F6.M12, F3.M3, F3.M4, F18.I1, F18.I3, F18.I7, F18.I9, F22.M2, F24.2, F24.3
- Lane B, D1 on a fresh `--persist-to` directory, accounts A and B: F1.7N, F1.8P, F2.1, F2.4, F2.5N, F2.X1, F3.1, F3.3, F3.S9, F4.1, F4.3, F4.9I, F5.2, F5.3, F5.5, F5.6, F5.7, F5.9, F5.10N, F5.12I, F5.15F, F5.X2, F5.S7, F6.4, F6.5N, F6.7N, F6.9F, F6.10F, F6.12F, F6.14I, F7.1, F7.3, F7.4, F7.6, F7.7, F7.8N, F7.10N, F7.11I, F7.13F, F7.S18, F7.S24, F8.1, F8.2, F8.3N, F8.5, F8.9, F8.S21, F9.2, F9.3, F10.1, F10.2, F10.6N, F10.7I, F10.8M, F10.9P, F11.1, F11.2, F11.4, F11.5, F11.7N, F11.8N, F11.10I, F11.11F, F12.1, F12.2, F12.3N, F12.4N, F12.5N, F12.8I, F13.2, F13.4M, F13.5M, F13.7M, F13.9N, F13.14I, F13.15P, F14.1, F14.2, F14.3, F14.4, F14.8I, F14.9I, F14.X1, F15.1, F15.2, F15.3, F15.7I, F15.9F, F16.5, F20.1, F20.2, F20.3, F20.5N, F20.6I, F20.7F, F20.9, F20.X4, F20.S5, F22.7N, F22.15N, F22.16N, F23.2P, F23.3, F6.M1, F6.M3, F6.M4, F6.M5, F6.M6, F6.M9, F3.M1, F3.M2, F20.M1, F20.M2, F20.M3
- Lane C, web/UI (Playwright in CI, or a browser on local dev): F1.10A, F1.11, F1.X1, F1.S30, F1.S31, F2.2, F2.3, F2.9F, F2.S2, F3.12A, F4.10A, F5.1, F5.13P, F5.14F, F5.16A, F5.X4, F5.X6, F5.S32, F6.13I, F6.X3, F7.12F, F7.X1, F8.8A, F9.1, F9.4, F9.7F, F9.8A, F10.3N, F10.12A, F13.1, F13.17A, F14.14A, F14.15, F14.X2, F15.10A, F16.1, F16.2, F16.4, F16.7P, F16.9F, F16.10F, F16.11A, F16.12A, F16.13, F16.14, F16.15, F16.16, F16.17, F16.18, F16.X1, F16.X2, F17.2, F17.3, F17.4P, F17.5F, F18.8N, F20.X1, F21.6A, F16.R1, F16.R2, F16.R3, F16.R5, F16.R6, F17.U1, F17.U2, F17.U3, F18.I6
- Lane D, prod GET only, paced from one IP, after Wave 0 (C1): F1.1, F1.2, F1.3, F1.4, F1.5N, F1.6, F4.X1, F13.X5, F16.3, F16.8P, F20.4, F22.1, F22.2, F22.3N, F22.4, F22.6N, F22.12, F22.13, F22.S35, F23.5, F20.M4, F16.R4, F1.P1, F22.M1, F22.M3, F22.M5, F22.M6, F24.1
Order inside each lane: P1 before P2 before P3 ids.

**Wave 3, founder batch (one sitting, owned accounts and devices, needs a named GO per action):** F6.1, F6.2, F6.X2, F6.X4, F7.2, F7.14A, F17.1, F18.1, F18.2, F18.3, F18.4, F18.5, F18.6, F18.7, F18.9F, F18.10A, F18.11, F18.X4, F18.X6, F18.X8, F19.1, F19.2, F19.3, F19.4, F19.5, F19.9I, F19.11A, F19.12, F19.S28, F6.M13, F6.M14, F18.I2, F18.I4, F18.I5. The iOS TestFlight dispatch (F18.I8) is a separate GO naming the sha.

**Wave 4, money and carrier (only on a separate named GO):** F4.2, F10.11, F11.12, F13.3M, F13.8M, F24.4. F13.3M and F13.8M use an owned throwaway account and Stripe test mode first, never the founder card (feedback_no_more_founder_card_money_runs_2026-12-19.md). F10.11 and F11.12 wait for 10DLC approval and the SMS flag.

**Founder-only blockers (nothing in these waves can clear them):**
1. Physical Android and iOS devices and owned accounts (Wave 3).
2. A named GO for each prod write, real mail, rollback drill (F22.10), TestFlight upload (F18.I8), purchase and refund (F13.3M, F13.8M); a bare "yes" is not a GO (feedback_ambiguous_yes_is_not_a_public_go_2026-12-18.md).
3. 10DLC carrier approval and SMS flag (F10.11, F11.12).
4. Stripe, Apple and Play console access (F13.8M, F13.X5, F18.5, F18.11, F18.12, F18.X5, F18.I8).
5. Founder metrics key (F22.4).
6. Wording or policy rulings that the plan does not propose: privacy text for the radio host (F16.R4) and cross-device push (F20.M4), the portfolio brand line (F1.P1), completed-state copy (F24.3), rating-prompt tone (F18.I4), health-word policy (F20.X1).
7. Decision on whether FCM app push ships on Android/iOS (F6.M12, F18.I9) and whether 3 channels per device is acceptable (F6.M14).

## 4. Founder and words blockers

### Founder doors (need a go before running)

| Blocker | Cases |
|---|---|
| 10DLC approval, SMS flag, SMS money | F10.11, F11.12 |
| Real money (purchase, refund) | F10.11, F11.12, F13.3M, F13.8M |
| Real mail send | F4.2, F11.12 |
| Prod write on owned accounts | F4.2, F6.1, F6.2, F7.2, F13.3M, F18.1, F18.3, F18.4, F22.14F |
| Physical devices | F6.1, F6.2, F6.X2, F6.X4, F7.2, F7.14A, F10.11, F11.12, F17.1, F18.1, F18.2, F18.3, F18.4, F18.5, F18.6, F18.7, F18.9F, F18.10A, F18.11, F18.X4, F18.X6, F18.X8, F19.12, F19.1, F19.2, F19.3, F19.4, F19.5, F19.9I, F19.11A, F19.S28 |
| Stripe, Apple, Play consoles | F13.8M, F13.X5, F18.5, F18.11, F18.12, F18.X5 |
| Founder metrics key | F22.4 |
| Deploy (rollback drill) | F22.10 |

Needed from the founder besides a go: two owned throwaway accounts (A, B), two coach accounts (C1, C2), an owned mail alias, an owned phone, Android and iOS devices.

**Added 2026-12-27:** F6.M13, F6.M14, F18.I2, F18.I4, F18.I5 (physical devices); F18.I8 (TestFlight deploy, Apple console); F24.4 (money, never the founder card); F24.5 (named GO rule). Words and decisions added: F16.R4, F20.M4, F1.P1, F24.3, F6.M12, F18.I4.

### Words and decisions (no wording is proposed here; the founder approves any customer text)

| Decision | Cases | Basis |
|---|---|---|
| Is "ADHD" allowed inside the app shell, or only guides, home SEO and coach pages? | F1.S1 | standards L4 |
| Remove companion-script wording from terms | F1.S3 | standards L12 |
| Correct the sync wording in privacy, RETENTION and PII inventory | F20.12P | standards P3 |
| Consumer health data notice and coach-sharing consent text (counsel) | F20.X1, F20.X2, F14.X2 | RCW 19.373, legal fit UNVERIFIED |
| Which plain-language opt-outs count, and what the one confirmation says | F11.X1, F11.X2, F11.X3 | 47 CFR 64.1200 |
| Does register revealing an existing email stay? | F3.5N | cases.md |
| What a coach sees for a distress-titled word; whether a phrase in details or a note is flagged | F14.11P, F21.5 | UNVERIFIED in code |
| Neutral lock-screen text for health-type titles | F6.X4 | App Review 4.5.4 |
| Manual path and owner for export, correction, under-13 and appeal requests | F20.11P, F20.S6, F20.X3 | no export route found |
| Accept a p95 lateness bar (PROPOSED 2 min) and add it to docs/SLO.md? | F22.14F | no source today |
| Coach pricing or gating intent | F15.8M | UNVERIFIED product intent |
| Retention periods for logs and billing records | F20.9 | standards doc conflict |
| Record "no staging" and the stack as accepted exceptions to the platform standard, or plan the gap | F22.S36, F22.S33 | standards O11, O12 |

## 5. Test-safety rules

1. No call, text or mail to anyone but an owned address or number, and only in a phase with a founder go. SMS stays off (`SMS_OUTBOUND_ENABLED` not "1") until P6; do not flip it to test.
2. No prod write, deploy, D1 command with `--remote`, or console change without a go. P3 is GET/HEAD/OPTIONS (and DNS) only, paced; no POSTs (POST halves live in F22.15N and F22.16N, local), no webhook probes, no load beyond the paced level.
3. C0 means `wrangler dev --local` with its own `--persist-to` directory and fake Stripe, Telnyx and Resend. Check no live key is loaded before starting.
4. Never run a full vitest, Playwright or workerd suite on the host; use CI. Locally, one test file at a time under `systemd-run --user --scope -p MemoryMax=4G -p MemorySwapMax=0`, after checking the repo's row in `test-profiles.md` (assume heavy if absent).
5. Isolation cases use only owned accounts A/B and coaches C1/C2. Never read or touch a real customer's row. Delete the test accounts afterwards and note it.
6. Receipts show numbers and emails as last 4 only; never print secrets, tokens, cookies or full word text from a real person. Secret scans report names and lengths.
7. Money: one purchase, one full refund, both recorded. Stop if a second charge appears.
8. Every PASS needs a receipt: case id, date, build_sha from /health, what was read back, and where it is saved (under `~/.cache`, not `/tmp`). Code location or a green mock alone is PARTIAL for a live claim.
9. The tester reports FAIL as found and does not rewrite an expected result to fit; corrections go in the plan with the reason.

## 6. Check defects and how each was fixed

| Defect | How fixed |
|---|---|
| D1 POSTs inside GET-only P3 | F22.3N and F22.6N are now GET only (P3); POST halves are new F22.15N and F22.16N at C0 local (P2). No prod POST planned |
| D2 `api/src/sw.js` does not exist | F7 rows re-cited: F7.2 to public/sw.js:99-119, F7.14A to public/sw.js:92-142, the others to accountability.js handlers |
| D3 F11.1 wrong handler | consent.js:599 (webhook), :236 (keyword), :685 (branch) |
| D4 F19.1 cited skipToday | RoutineActivity.java:44-50 (completeManual) |
| D5 F22.14F unsourced bar | 2 min marked PROPOSED, not pass/fail; added to founder decisions |
| D6 F4.9I said UNVERIFIED in code | cites account-recovery.js:356-366; expectation states the revocation; still a run case |
| D7 F3.6N off by one | 11th per account+IP, 31st per IP, 51st per account |
| D8 coarse "entry point" / "flow range" cites | 121 rows re-cited to handler lines or set UNVERIFIED; a later recheck found wrong or coarse cites still present and 58 more rows were re-cited (fix2.md). A later pass (fix5.md) read the first cited line(s) of all 279 cited rows and re-cited 23; that read judged subject match from the line text, not behaviour. F13.6M now rests on a grep (no refund call); F15.8M UNVERIFIED |
| D9 no per-journey status, bar, read-back, flags, fixtures | each journey has status (with old receipt sha), pass bar or "none found", read-back, flags; shared acceptance/failure/read-back rules; fixture table |
| M1 Follow-Through Index | new journey F23 (F23.1, F23.2P, F23.3, F23.4F, F23.5) |
| M2 guide widgets | F1.11 |
| M3 share a sound mix | F16.13 |
| M4 untested tools | F16.14-F16.18, naming each feature |
| M5 "Your coach" card | F14.15 |
| M6 Android app shortcut | F19.12 (device, founder door) |
| M7 momentum cards | F8.9 |

## 7. Standards trace and outside sources (added 2026-12-27)

Documented rule -> case -> code line. URLs were not re-fetched this round (UNVERIFIED that each page still says what is cited; they are stable canonical pages).

| Rule (source) | Case | Code line |
|---|---|---|
| Device tokens are bearer secrets bound to an authenticated user (FCM HTTP v1, https://firebase.google.com/docs/cloud-messaging/send/v1-api) | F6.M1, F6.M3, F6.M5 | api/src/push-routes.js:179 |
| Broken authentication / session binding (OWASP API Top 10 2023 API2, https://owasp.org/API-Security/editions/2023/en/0xa2-broken-authentication/; ASVS V3, https://owasp.org/www-project-application-security-verification-standard/) | F6.M3, F3.M1, F3.M2, F3.M4 | api/src/push-routes.js:228 |
| Unrestricted resource consumption: cap devices, cap subrequests (API4, https://owasp.org/API-Security/editions/2023/en/0xa4-unrestricted-resource-consumption/) | F6.M2, F6.M4, F6.M10 | api/src/push-routes.js:19 |
| Data minimisation and storage limitation (GDPR Art. 5(1)(c),(e), https://eur-lex.europa.eu/eli/reg/2016/679/oj) | F6.M7, F20.M3 | api/src/checkins-cron.js:85-94 |
| Erasure on request (GDPR Art. 17, same URL) | F20.M1, F20.M2 | api/src/account-delete.js:74 |
| Transparency about processors and third parties (GDPR Art. 13, same URL; Apple privacy guideline 5.1.1, https://developer.apple.com/app-store/review/guidelines/#data-collection-and-storage) | F16.R4, F20.M4, F16.8P | api/src/privacy.js:48 |
| CSP: restrict script, frame, object, base (OWASP ASVS V14.4; MDN https://developer.mozilla.org/en-US/docs/Web/HTTP/CSP) | F22.M3, F22.M4, F22.12 | api/src/index.js:129 |
| HSTS with includeSubDomains (OWASP ASVS V9; MDN https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Strict-Transport-Security) | F22.M6 | api/src/index.js:164 |
| Audio that plays over 3 s needs a control to stop it (WCAG 2.2 SC 1.4.2, https://www.w3.org/WAI/WCAG22/Understanding/audio-control.html) | F16.R1, F16.R5 | public/index.html:2835 |
| Push must not be required for app function (Apple App Review 4.5.4, https://developer.apple.com/app-store/review/guidelines/#push-notifications) | F6.M12, F18.I9 | docs/IOS_LAUNCH.md:24 |
| Export compliance answer in Info.plist (Apple, https://developer.apple.com/documentation/security/complying-with-encryption-export-regulations) | F18.I1 | mobile/ios/App/App/Info.plist:38 |
| Mobile app-to-WebView bridge must be origin-pinned and allowlisted (OWASP MASVS-PLATFORM, https://mas.owasp.org/MASVS/) | F18.I3 | mobile/ios/App/App/FocusNativePolishBridge.swift:58 |
| Founder 12-17 always be testing (feedback_always_be_testing_2026-12-17.md) | F24.1 | .github/workflows/heartbeat.yml:12 |
| Founder 12-20 enumerate coverage from the build (feedback_no_battleship_enumerate_coverage_2026-12-20.md) | F24.2 | api/src/push-routes.js:144 |
| Founder 12-20 completed-state copy (feedback_copy_completed_state_2026-12-20.md) | F24.3 | public/index.html:3242 |
| Founder 12-19 no founder-card money runs (feedback_no_more_founder_card_money_runs_2026-12-19.md) | F24.4 | api/src/pro.js:413 |
| Founder 12-18 pro bar and named GO (feedback_pro_bar_before_founder_sees_it_2026-12-18.md; feedback_ambiguous_yes_is_not_a_public_go_2026-12-18.md) | F24.5 | .github/workflows/ios-release.yml:45 |

Real complaints: none new were searched this round (no web search run); the older external list in this plan's section 6 and `external.md` still stands.
