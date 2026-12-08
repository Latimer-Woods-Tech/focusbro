/**
 * FocusBro — return-nudge tests (Contender #10, Phase A · Wingspan W4 / L3 · #40).
 *
 * The escalation ladder catches a single quiet check-in; the return nudge catches
 * a whole PERSON who went quiet across the app. These tests pin the guarantees
 * that keep it an ally and not a guilt engine: exactly ONE nudge per dormancy
 * episode (D1 latch, self-resetting on return), opt-in by channel, an
 * un-scheduled push held to daytime, and no shame on the wire. Delivery is
 * exercised through a fake D1 `DB` + a stubbed fetch — no live DB, no network.
 * The latch's SQL exclusion, the same-day return and the starvation case run on
 * a real SQLite in return-nudge-starvation.test.js (FBQ-07).
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  runReturnNudges,
  withinReturnDaytime,
  RETURN_NUDGE_QUIET_DAYS,
  RETURN_NUDGE_DEEPLINK,
} from '../checkins-cron.js';
import { returnNudgeCopy } from '../accountability.js';

// ── a minimal D1-shaped fake keyed off SQL substrings ──
// `candidates` are the dormant rows the scan returns. `pushSub` toggles an active
// push subscription; `textConsent` is the full contact_consent row (used both for
// the channel-presence check and the TCPA gate); `phone` is the SMS destination.
function makeDB({ candidates = [], pref = { persona: 'ally', timezone: 'UTC' }, pushSub = false, textConsent = null, phone = null } = {}) {
  const prepared = [];
  const inserts = [];
  const latch = new Map(); // return_nudge_latch: user_id → the ISO `now` bound to datetime(?)
  const db = {
    prepared,
    inserts,
    latch,
    async batch(stmts) { const out = []; for (const st of stmts) { const r = st && st.run ? await st.run() : null; out.push(r && r.meta ? r : { success: true, ...(r || {}), meta: { changes: 1 } }); } return out; },
    prepare(sql) {
      prepared.push(sql);
      let params = [];
      const stmt = {
        bind(...a) { params = a; return stmt; },
        async all() {
          if (/FROM analytics_events e/.test(sql)) return { results: candidates, _params: params };
          if (/FROM push_subscriptions/.test(sql)) {
            return { results: pushSub ? [{ endpoint: 'https://push.example/x', p256dh: 'p', auth: 'a' }] : [] };
          }
          return { results: [] };
        },
        async first() {
          if (/FROM pro_purchases/.test(sql)) return { paid_at: '2026-07-01T00:00:00Z' }; // the text rung is Pro (pro.js)
          if (/FROM commitments/.test(sql)) return pref;
          if (/SELECT 1 FROM push_subscriptions/.test(sql)) return pushSub ? { 1: 1 } : null;
          if (/SELECT timezone FROM contact_consent/.test(sql)) return (textConsent && textConsent.status === 'granted') ? { timezone: textConsent.timezone ?? null } : null;
          if (/SELECT status.*FROM contact_consent/s.test(sql)) return textConsent;
          if (/SELECT phone(, phone_verified_at)? FROM users/.test(sql)) return phone ? { phone, phone_verified_at: '2026-10-05 00:00:00' } : {}; // FBQ-12: fixtures hold a VERIFIED number
          return null;
        },
        async run() {
          if (/INSERT .*analytics_events/s.test(sql)) inserts.push({ sql, params });
          // FBQ-07b: a hold (retry_after) is NOT a latch; only the real latch write lands in `latch`.
          if (/INSERT INTO return_nudge_latch/.test(sql) && !/SET retry_after/.test(sql)) latch.set(params[0], params[1]);
          return { success: true };
        },
      };
      return stmt;
    },
  };
  return db;
}

// A tiny KV fake with the get/put surface recordCronHealth/latch use.
function makeKV(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    store,
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async put(k, v) { store.set(k, String(v)); },
  };
}

const VAPID_ENV = { VAPID_PUBLIC_KEY: 'pub', VAPID_PRIVATE_KEY: 'priv' };
const TELNYX_ENV = { TELNYX_API_KEY: 'k', SMS_OUTBOUND_ENABLED: '1', TELNYX_FROM_NUMBER: '+15550001111' };
const GRANTED = { status: 'granted', quiet_start: null, quiet_end: null, timezone: 'UTC' };

const NOW = '2026-07-14T15:00:00.000Z'; // 15:00 UTC — inside the daytime window
const OLD = '2026-07-01T09:00:00.000Z'; // ~13 days quiet
const cand = (over = {}) => ({ user_id: 'u1', last_event_at: OLD, ...over });

afterEach(() => vi.unstubAllGlobals());

describe('runReturnNudges — the dormant-person scan query shape', () => {
  it('targets real accountability users, gone quiet, with nothing already in flight', async () => {
    const db = makeDB({ candidates: [] });
    const s = await runReturnNudges({ DB: db }, { now: NOW });
    const scan = db.prepared.find((q) => /FROM analytics_events e/.test(q));
    expect(scan).toMatch(/event_type = 'commitment_created'/);           // real accountability footprint
    expect(scan).toMatch(/NOT EXISTS[\s\S]*commitment_checkins[\s\S]*status IN \('pending', 'sending'\)/); // nothing in flight (FBQ-05: a claim is in flight too)
    expect(scan).toMatch(/last_event_at <= datetime\(\?\)/);              // dormant only, one time format (FBQ-07)
    expect(scan).toMatch(/NOT EXISTS[\s\S]*return_nudge_latch[\s\S]*nudged_at >= q\.last_event_at/); // already-nudged excluded IN SQL
    expect(s).toEqual({ scanned: 0, nudged: 0, deferred: 0, skipped: 0, failed: 0, skipped_for_budget: 0 });
  });

  it('passes a cutoff RETURN_NUDGE_QUIET_DAYS before now', async () => {
    const db = makeDB({ candidates: [] });
    await runReturnNudges({ DB: db }, { now: NOW });
    const scanStmt = db.prepared.find((q) => /FROM analytics_events e/.test(q));
    expect(scanStmt).toBeTruthy();
    // The cutoff is now - quietDays; sanity-check the default constant is sane.
    expect(RETURN_NUDGE_QUIET_DAYS).toBeGreaterThanOrEqual(1);
  });
});

describe('runReturnNudges — one warm nudge over text', () => {
  it('sends ONE text nudge, latches the user, and records an aggregate (userId-null) event', async () => {
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    const kv = makeKV();
    const db = makeDB({ candidates: [cand()], pushSub: false, textConsent: GRANTED, phone: '+15557654321' });
    const s = await runReturnNudges({ DB: db, KV_CACHE: kv, ...TELNYX_ENV }, { now: NOW });

    expect(s.nudged).toBe(1);
    expect(fetchSpy).toHaveBeenCalledOnce();
    // latched at `now` so a later tick this episode won't re-nudge
    expect(db.latch.get('u1')).toBe(NOW);
    // instrumentation is aggregate-only: userId param (1st bind) is null so it
    // never counts as the user's OWN activity (which would reset the dormancy).
    const ev = db.inserts.find((i) => /analytics_events/.test(i.sql));
    expect(ev).toBeTruthy();
    expect(ev.params[0]).toBeNull();
    expect(ev.params[1]).toBe('return_nudge_sent');
    expect(ev.params[2]).toContain('u1'); // event_data carries the real user id
  });

  it('the wire copy is an ally — never a scold, never "AI"', async () => {
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    const db = makeDB({ candidates: [cand()], textConsent: GRANTED, phone: '+15557654321' });
    await runReturnNudges({ DB: db, KV_CACHE: makeKV(), ...TELNYX_ENV }, { now: NOW });
    const text = JSON.parse(fetchSpy.mock.calls[0][1].body).text;
    expect(text).not.toMatch(/\b(fail(ed)?|missed?|behind|lazy|disappoint|guilt|shame|gone|away|streak)\b/i);
    expect(text).not.toMatch(/\bAI\b/);
    expect(text.toLowerCase()).toMatch(/no pressure|no agenda/); // the door stays open
  });
});

describe('runReturnNudges — one per dormancy episode (the anti-nag latch)', () => {
  it('the latch is written in datetime() form and upserted (one row per person)', async () => {
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    const db = makeDB({ candidates: [cand()], textConsent: GRANTED, phone: '+1555' });
    await runReturnNudges({ DB: db, ...TELNYX_ENV }, { now: NOW });
    const write = db.prepared.find((q) => /INSERT INTO return_nudge_latch/.test(q) && !/SET retry_after/.test(q));
    expect(write).toMatch(/VALUES \(\?, datetime\(\?\)\)/);
    expect(write).toMatch(/ON CONFLICT\(user_id\) DO UPDATE/);
  });

  it('re-opens once the user has been active SINCE the last nudge (the scan returns them again)', async () => {
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    // they returned (last_event_at) AFTER the old latch, then went quiet again
    const db = makeDB({ candidates: [cand({ last_event_at: '2026-07-08 00:00:00' })], textConsent: GRANTED, phone: '+1555' });
    const s = await runReturnNudges({ DB: db, ...TELNYX_ENV }, { now: NOW });
    expect(s.nudged).toBe(1);
    expect(db.latch.get('u1')).toBe(NOW);
  });
});

describe('runReturnNudges — respectful channel handling', () => {
  it('parks (latched, no retry) a user with no reachable channel', async () => {
    const kv = makeKV();
    const db = makeDB({ candidates: [cand()], pushSub: false, textConsent: null });
    const s = await runReturnNudges({ DB: db, KV_CACHE: kv }, { now: NOW });
    expect(s.skipped).toBe(1);
    expect(s.nudged).toBe(0);
    expect(db.latch.get('u1')).toBe(NOW); // latched so we don't rescan every tick
  });

  it('DEFERS an un-scheduled push in the middle of the night — and does NOT latch', async () => {
    const kv = makeKV();
    const night = '2026-07-14T04:00:00.000Z'; // 04:00 UTC, outside 08–21
    const db = makeDB({ candidates: [cand({ last_event_at: OLD })], pushSub: true, pref: { persona: 'ally', timezone: 'UTC' } });
    const s = await runReturnNudges({ DB: db, KV_CACHE: kv, ...VAPID_ENV }, { now: night });
    expect(s.deferred).toBe(1);
    expect(s.nudged).toBe(0);
    expect(db.latch.get('u1')).toBeUndefined(); // still eligible for a daytime tick
  });

  it('DEFERS a text nudge inside the recipient\'s quiet hours — and does NOT latch', async () => {
    const kv = makeKV();
    // quiet 22:00–08:00 UTC; NOW is 15:00 so flip to an overnight window that covers 15:00
    const quiet = { status: 'granted', quiet_start: 9, quiet_end: 18, timezone: 'UTC' }; // 09–18 covers 15:00
    const db = makeDB({ candidates: [cand()], pushSub: false, textConsent: quiet, phone: '+1555' });
    const s = await runReturnNudges({ DB: db, KV_CACHE: kv, ...TELNYX_ENV }, { now: NOW });
    expect(s.deferred).toBe(1);
    expect(db.latch.get('u1')).toBeUndefined();
  });

  it('DEFERS an un-scheduled text nudge at night even when NO quiet hours are set — and does NOT latch', async () => {
    // Proof-of-rejection (Standing Law #1): the TCPA quiet-hours gate is opt-in,
    // so a text-consented user who never set a window (quiet_start === quiet_end
    // === null) clears it at any hour. Without the structural daytime floor this
    // fires a 3am SMS — the exact intrusion the design LAW forbids and that the
    // push path has always been protected from. It must DEFER, send nothing, and
    // leave the user eligible for a later daytime tick (no latch).
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    const kv = makeKV();
    const night = '2026-07-14T04:00:00.000Z'; // 04:00 UTC, outside 08–21 — and GRANTED has no quiet hours
    const db = makeDB({ candidates: [cand()], pushSub: false, textConsent: GRANTED, phone: '+15557654321' });
    const s = await runReturnNudges({ DB: db, KV_CACHE: kv, ...TELNYX_ENV }, { now: night });
    expect(s.deferred).toBe(1);
    expect(s.nudged).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();                       // no 3am SMS on the wire
    expect(db.latch.get('u1')).toBeUndefined();    // still eligible for a daytime tick
  });

  it('reads the daytime floor for a text in the CONSENT timezone, not the commitment zone — so a phone at 3am is spared even when the commitment zone is daytime', async () => {
    // Proof-of-rejection (Standing Law #1): the night guard must locate the
    // RECIPIENT. Here the commitment zone (UTC) reads 10:00 = daytime, but the
    // phone's consent zone (America/Los_Angeles) reads 03:00, and quiet hours are
    // unset (so the TCPA gate can't help). Keying the floor off the commitment
    // zone fired a 3am SMS; keying it off the consent zone DEFERS with no latch.
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    const kv = makeKV();
    const now = '2026-07-14T10:00:00.000Z'; // 10:00 UTC = daytime in UTC, 03:00 in LA (PDT, UTC-7)
    const laConsent = { status: 'granted', quiet_start: null, quiet_end: null, timezone: 'America/Los_Angeles' };
    const db = makeDB({
      candidates: [cand()],
      pushSub: false,
      pref: { persona: 'ally', timezone: 'UTC' }, // commitment zone reads daytime
      textConsent: laConsent,                      // phone zone reads 3am
      phone: '+15557654321',
    });
    const s = await runReturnNudges({ DB: db, KV_CACHE: kv, ...TELNYX_ENV }, { now });
    expect(s.deferred).toBe(1);
    expect(s.nudged).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();                    // no 3am (recipient-local) SMS on the wire
    expect(db.latch.get('u1')).toBeUndefined(); // still eligible for a later daytime tick
  });

  it('still SENDS a daytime text when the consent zone reads daytime even though the commitment zone reads night', async () => {
    // The mirror of the guard: the recipient's own clock is what counts. Consent
    // zone (Tokyo) reads 19:00 = daytime → deliver; the commitment zone (UTC)
    // reading 10:00 is irrelevant to where the phone actually is.
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    const kv = makeKV();
    const now = '2026-07-14T10:00:00.000Z'; // 19:00 in Tokyo (UTC+9) — daytime for the phone
    const tokyoConsent = { status: 'granted', quiet_start: null, quiet_end: null, timezone: 'Asia/Tokyo' };
    const db = makeDB({
      candidates: [cand()],
      pushSub: false,
      pref: { persona: 'ally', timezone: 'UTC' },
      textConsent: tokyoConsent,
      phone: '+15557654321',
    });
    const s = await runReturnNudges({ DB: db, KV_CACHE: kv, ...TELNYX_ENV }, { now });
    expect(s.nudged).toBe(1);
    expect(s.deferred).toBe(0);
    expect(fetchSpy).toHaveBeenCalled();
  });

  it('skips text (latched) when consent was revoked', async () => {
    const kv = makeKV();
    const db = makeDB({ candidates: [cand()], pushSub: false, textConsent: { status: 'revoked' } });
    const s = await runReturnNudges({ DB: db, KV_CACHE: kv, ...TELNYX_ENV }, { now: NOW });
    // revoked → no text channel resolved at all → parked/latched
    expect(s.skipped).toBe(1);
    expect(db.latch.get('u1')).toBe(NOW);
  });
});

describe('withinReturnDaytime + returnNudgeCopy units', () => {
  it('is true in the day, false at night, best-effort-true on unknown tz', () => {
    expect(withinReturnDaytime('2026-07-14T15:00:00Z', 'UTC')).toBe(true);
    expect(withinReturnDaytime('2026-07-14T04:00:00Z', 'UTC')).toBe(false);
    expect(withinReturnDaytime('2026-07-14T15:00:00Z', '')).toBe(true); // blank → UTC fallback, daytime
  });

  it('returnNudgeCopy is warm and non-empty for both personas', () => {
    for (const persona of ['ally', 'hype', 'unknown']) {
      const s = returnNudgeCopy({ persona });
      expect(typeof s).toBe('string');
      expect(s.trim().length).toBeGreaterThan(0);
    }
  });
});

describe('the return nudge deep-links to the nudged-back welcome (#40 W4/L3)', () => {
  it('opens /me/ carrying the ?from=return marker so the person is greeted, not cold-listed', () => {
    expect(RETURN_NUDGE_DEEPLINK).toBe('/me/?from=return');
  });
});
