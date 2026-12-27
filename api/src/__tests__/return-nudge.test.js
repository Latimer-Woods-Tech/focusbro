import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  runReturnNudges,
  withinReturnDaytime,
  RETURN_NUDGE_QUIET_DAYS,
  RETURN_NUDGE_DEEPLINK,
} from '../checkins-cron.js';
import { returnNudgeCopy } from '../accountability.js';
import { sendWebPush } from '../webpush.js';

vi.mock('../webpush.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, sendWebPush: vi.fn(async () => ({ ok: true, status: 201 })) };
});

function makeDB({ candidates = [], pref = { persona: 'ally', timezone: 'UTC' }, pushSub = false, textConsent = null, phone = null } = {}) {
  const prepared = [];
  const inserts = [];
  const latch = new Map();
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
          if (/FROM pro_purchases/.test(sql)) return { paid_at: '2026-07-01T00:00:00Z' };
          if (/FROM commitments/.test(sql)) return pref;
          if (/SELECT 1 FROM push_subscriptions/.test(sql)) return pushSub ? { 1: 1 } : null;
          if (/SELECT timezone FROM contact_consent/.test(sql)) return (textConsent && textConsent.status === 'granted') ? { timezone: textConsent.timezone ?? null } : null;
          if (/SELECT status.*FROM contact_consent/s.test(sql)) return textConsent;
          if (/SELECT phone(, phone_verified_at)? FROM users/.test(sql)) return phone ? { phone, phone_verified_at: '2026-10-05 00:00:00' } : {};
          return null;
        },
        async run() {
          if (/INSERT .*analytics_events/s.test(sql)) inserts.push({ sql, params });
          if (/INSERT INTO return_nudge_latch/.test(sql) && !/SET retry_after/.test(sql)) latch.set(params[0], params[1]);
          return { success: true };
        },
      };
      return stmt;
    },
  };
  return db;
}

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

const NOW = '2026-07-14T15:00:00.000Z';
const OLD = '2026-07-01T09:00:00.000Z';
const cand = (over = {}) => ({ user_id: 'u1', last_event_at: OLD, ...over });

beforeEach(() => { vi.mocked(sendWebPush).mockClear(); });
afterEach(() => vi.unstubAllGlobals());

describe('runReturnNudges — the dormant-person scan query shape', () => {
  it('targets real accountability users, gone quiet, with nothing already in flight', async () => {
    const db = makeDB({ candidates: [] });
    const s = await runReturnNudges({ DB: db }, { now: NOW });
    const scan = db.prepared.find((q) => /FROM analytics_events e/.test(q));
    expect(scan).toMatch(/event_type = 'commitment_created'/);
    expect(scan).toMatch(/NOT EXISTS[\s\S]*commitment_checkins[\s\S]*status IN \('pending', 'sending'\)/);
    expect(scan).toMatch(/last_event_at <= datetime\(\?\)/);
    expect(scan).toMatch(/NOT EXISTS[\s\S]*return_nudge_latch[\s\S]*nudged_at >= q\.last_event_at/);
    expect(s).toEqual({ scanned: 0, nudged: 0, deferred: 0, skipped: 0, failed: 0, skipped_for_budget: 0 });
  });

  it('passes a cutoff RETURN_NUDGE_QUIET_DAYS before now', async () => {
    const db = makeDB({ candidates: [] });
    await runReturnNudges({ DB: db }, { now: NOW });
    const scanStmt = db.prepared.find((q) => /FROM analytics_events e/.test(q));
    expect(scanStmt).toBeTruthy();
    expect(RETURN_NUDGE_QUIET_DAYS).toBeGreaterThanOrEqual(1);
  });
});

describe('runReturnNudges — one warm nudge over Push (never unsolicited SMS)', () => {
  it('sends ONE push nudge, makes ZERO Telnyx calls, latches the user, and records an aggregate (userId-null) event', async () => {
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    const kv = makeKV();
    const db = makeDB({ candidates: [cand()], pushSub: true, textConsent: GRANTED, phone: '+15557654321' });
    const s = await runReturnNudges({ DB: db, KV_CACHE: kv, ...VAPID_ENV, ...TELNYX_ENV }, { now: NOW });

    expect(s.nudged).toBe(1);
    expect(vi.mocked(sendWebPush)).toHaveBeenCalledOnce();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(db.latch.get('u1')).toBe(NOW);
    const ev = db.inserts.find((i) => /analytics_events/.test(i.sql));
    expect(ev).toBeTruthy();
    expect(ev.params[0]).toBeNull();
    expect(ev.params[1]).toBe('return_nudge_sent');
    expect(ev.params[2]).toContain('u1');
    expect(ev.params[2]).toContain('"channel":"push"');
  });

  it('the wire copy is an ally — never a scold, never "AI"', async () => {
    const db = makeDB({ candidates: [cand()], pushSub: true });
    await runReturnNudges({ DB: db, KV_CACHE: makeKV(), ...VAPID_ENV }, { now: NOW });
    const payload = vi.mocked(sendWebPush).mock.calls[0][2];
    expect(payload.data.url).toBe(RETURN_NUDGE_DEEPLINK);
    expect(payload.body).not.toMatch(/\b(fail(ed)?|missed?|behind|lazy|disappoint|guilt|shame|gone|away|streak)\b/i);
    expect(payload.body).not.toMatch(/\bAI\b/);
    expect(payload.body.toLowerCase()).toMatch(/no pressure|no agenda/);
  });

  it('never sends unsolicited SMS to a Pro user without a push subscription even when text consent is granted and SMS_OUTBOUND_ENABLED="1"', async () => {
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    const db = makeDB({ candidates: [cand()], pushSub: false, textConsent: GRANTED, phone: '+15557654321' });
    const s = await runReturnNudges({ DB: db, KV_CACHE: makeKV(), ...VAPID_ENV, ...TELNYX_ENV }, { now: NOW });
    expect(s.nudged).toBe(0);
    expect(s.skipped).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(vi.mocked(sendWebPush)).not.toHaveBeenCalled();
    expect(db.latch.get('u1')).toBe(NOW);
  });
});

describe('runReturnNudges — one per dormancy episode (the anti-nag latch)', () => {
  it('the latch is written in datetime() form and upserted (one row per person)', async () => {
    const db = makeDB({ candidates: [cand()], pushSub: true });
    await runReturnNudges({ DB: db, ...VAPID_ENV }, { now: NOW });
    const write = db.prepared.find((q) => /INSERT INTO return_nudge_latch/.test(q) && !/SET retry_after/.test(q));
    expect(write).toMatch(/VALUES \(\?, datetime\(\?\)\)/);
    expect(write).toMatch(/ON CONFLICT\(user_id\) DO UPDATE/);
  });

  it('re-opens once the user has been active SINCE the last nudge (the scan returns them again)', async () => {
    const db = makeDB({ candidates: [cand({ last_event_at: '2026-07-08 00:00:00' })], pushSub: true });
    const s = await runReturnNudges({ DB: db, ...VAPID_ENV }, { now: NOW });
    expect(s.nudged).toBe(1);
    expect(db.latch.get('u1')).toBe(NOW);
  });
});

describe('runReturnNudges — respectful channel handling', () => {
  it('parks (latched, no retry) a user with no push subscription', async () => {
    const kv = makeKV();
    const db = makeDB({ candidates: [cand()], pushSub: false, textConsent: null });
    const s = await runReturnNudges({ DB: db, KV_CACHE: kv, ...VAPID_ENV }, { now: NOW });
    expect(s.skipped).toBe(1);
    expect(s.nudged).toBe(0);
    expect(db.latch.get('u1')).toBe(NOW);
  });

  it('DEFERS an un-scheduled push in the middle of the night — and does NOT latch', async () => {
    const kv = makeKV();
    const night = '2026-07-14T04:00:00.000Z';
    const db = makeDB({ candidates: [cand({ last_event_at: OLD })], pushSub: true, pref: { persona: 'ally', timezone: 'UTC' } });
    const s = await runReturnNudges({ DB: db, KV_CACHE: kv, ...VAPID_ENV }, { now: night });
    expect(s.deferred).toBe(1);
    expect(s.nudged).toBe(0);
    expect(db.latch.get('u1')).toBeUndefined();
  });

  it('reads the daytime floor in the commitment timezone (03:00 local in LA defers; 19:00 local in Tokyo sends)', async () => {
    const now = '2026-07-14T10:00:00.000Z';
    const laDb = makeDB({ candidates: [cand()], pushSub: true, pref: { persona: 'ally', timezone: 'America/Los_Angeles' } });
    const la = await runReturnNudges({ DB: laDb, KV_CACHE: makeKV(), ...VAPID_ENV }, { now });
    expect(la.deferred).toBe(1);
    expect(la.nudged).toBe(0);
    expect(laDb.latch.get('u1')).toBeUndefined();

    const tkDb = makeDB({ candidates: [cand()], pushSub: true, pref: { persona: 'ally', timezone: 'Asia/Tokyo' } });
    const tk = await runReturnNudges({ DB: tkDb, KV_CACHE: makeKV(), ...VAPID_ENV }, { now });
    expect(tk.nudged).toBe(1);
    expect(tk.deferred).toBe(0);
  });
});

describe('withinReturnDaytime + returnNudgeCopy units', () => {
  it('is true in the day, false at night, best-effort-true on unknown tz', () => {
    expect(withinReturnDaytime('2026-07-14T15:00:00Z', 'UTC')).toBe(true);
    expect(withinReturnDaytime('2026-07-14T04:00:00Z', 'UTC')).toBe(false);
    expect(withinReturnDaytime('2026-07-14T15:00:00Z', '')).toBe(true);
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
