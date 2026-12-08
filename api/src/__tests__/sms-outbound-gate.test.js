/** Slice TB-1a (FB-MR-01): SMS_OUTBOUND_ENABLED gate, Push fallback, 1-segment truncator, loop guard & D1 caps. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runDueCheckins, runEscalations, runReturnNudges } from '../checkins-cron.js';
import { registerConsentRoutes, sendSms, sendOtpSms } from '../consent.js';
import { bytesToB64url, b64ToBytes } from '../webpush.js';
import {
  hashSmsScopeKey,
  isSmsOutboundEnabled,
  measureSmsSegments,
  fitSingleSegmentSms,
  reserveSmsSegments,
  checkAndRecordReplyLoopGuard,
} from '../sms-gate.js';
import { DatabaseSync, makeMigratedD1, makeKV } from './helpers/real-d1.js';

const realSuite = DatabaseSync ? describe : describe.skip;
const DAYTIME = '2026-07-06T16:00:00.000Z';
const TELNYX_BASE = { TELNYX_API_KEY: 'k', TELNYX_FROM_NUMBER: '+15550001111', TELNYX_PUBLIC_KEY: 'pub' };
const telnyxCalls = (spy) => spy.mock.calls.filter(([u]) => String(u).includes('telnyx.com'));

function makeInboundPoster() {
  const handlers = {};
  const router = { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } };
  registerConsentRoutes(router, {
    getAuthToken: () => null, verifyToken: async () => null,
    jsonResponse: (body, status = 200) => new Response(JSON.stringify(body), { status }),
    generateUUID: () => crypto.randomUUID(),
    verifyInboundSignature: async () => true,
  });
  return (env, id, text) => handlers['POST /api/webhooks/telnyx/inbound'](new Request('https://focusbro.net/api/webhooks/telnyx/inbound', {
    method: 'POST',
    headers: { 'telnyx-timestamp': '123', 'telnyx-signature-ed25519': 'sig' },
    body: JSON.stringify({ data: { id, event_type: 'message.received', payload: { from: { phone_number: '+15557650001' }, text } } }),
  }), env);
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function realPushKeys() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const ua = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const uaRaw = new Uint8Array(await crypto.subtle.exportKey('raw', ua.publicKey));
  return {
    env: { VAPID_PUBLIC_KEY: bytesToB64url(pubRaw), VAPID_PRIVATE_KEY: bytesToB64url(b64ToBytes(jwk.d)), JWT_SECRET: 's'.repeat(40) },
    sub: { p256dh: bytesToB64url(uaRaw), auth: bytesToB64url(crypto.getRandomValues(new Uint8Array(16))) },
  };
}

describe('wrangler.toml production SMS_OUTBOUND_ENABLED pin', () => {
  it('pins SMS_OUTBOUND_ENABLED = "0" in [env.production].vars and never "1"', () => {
    const toml = readFileSync(fileURLToPath(new URL('../../../wrangler.toml', import.meta.url)), 'utf8');
    const prodSection = toml.split(/^\[env\.production\]/m)[1]?.split(/^\[/m)[0] || '';
    expect(prodSection).toMatch(/SMS_OUTBOUND_ENABLED\s*=\s*"0"/);
    expect(prodSection).not.toMatch(/SMS_OUTBOUND_ENABLED\s*=\s*"1"/);
  });

  it('isSmsOutboundEnabled requires exact string "1"', () => {
    expect(isSmsOutboundEnabled({})).toBe(false);
    expect(isSmsOutboundEnabled({ SMS_OUTBOUND_ENABLED: '0' })).toBe(false);
    expect(isSmsOutboundEnabled({ SMS_OUTBOUND_ENABLED: 'true' })).toBe(false);
    expect(isSmsOutboundEnabled({ SMS_OUTBOUND_ENABLED: true })).toBe(false);
    expect(isSmsOutboundEnabled({ SMS_OUTBOUND_ENABLED: 1 })).toBe(false);
    expect(isSmsOutboundEnabled({ SMS_OUTBOUND_ENABLED: '1' })).toBe(true);
  });

  (DatabaseSync ? it : it.skip)('sendOtpSms works when SMS_OUTBOUND_ENABLED is "0" AND enforces per-phone/user + global 200/day & 2500/mo segment caps', async () => {
    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    const db = makeMigratedD1();
    const env = { ...TELNYX_BASE, DB: db, SMS_OUTBOUND_ENABLED: '0' };
    expect(await sendOtpSms(env, '+15557650001', 'FocusBro: Your code is 123456.', undefined, { scopeKey: 'u-otp', nowISO: DAYTIME })).toBe(true);
    expect(telnyxCalls(spy)).toHaveLength(1);

    // Exhaust global daily (200/day) and monthly (2500/mo) caps: guest OTP sends must fail closed
    db.sqlite.prepare(`UPDATE sms_send_counters SET segments = 200 WHERE scope = 'global' AND scope_key = 'all' AND bucket_date = '2026-07-06'`).run();
    expect(await sendOtpSms(env, '+15557650999', 'FocusBro: Your code is 654321.', undefined, { scopeKey: 'g999', nowISO: DAYTIME })).toBe(false);
    expect(telnyxCalls(spy)).toHaveLength(1);
    db.sqlite.prepare(`UPDATE sms_send_counters SET segments = 1 WHERE scope = 'global' AND scope_key = 'all' AND bucket_date = '2026-07-06'`).run();
    db.sqlite.prepare(`UPDATE sms_send_counters SET segments = 2500 WHERE scope = 'global' AND scope_key = 'all' AND bucket_date = '2026-07'`).run();
    expect(await sendOtpSms(env, '+15557650998', 'FocusBro: Your code is 111222.', undefined, { scopeKey: 'g998', nowISO: DAYTIME })).toBe(false);
    expect(telnyxCalls(spy)).toHaveLength(1);
  });
});

describe('1-segment encoding-aware measurement & truncation', () => {
  it('counts GSM-7 basic chars as 1 septet and extension chars (^ { } \\ [ ~ ] | €) as 2 septets (limit 160)', () => {
    expect(measureSmsSegments('Hello world')).toEqual({ encoding: 'gsm7', units: 11, limit: 160, segments: 1 });
    // 9 extension chars = 18 septets
    expect(measureSmsSegments('^{}\\[~]|€')).toEqual({ encoding: 'gsm7', units: 18, limit: 160, segments: 1 });
    expect(measureSmsSegments('a'.repeat(160))).toMatchObject({ encoding: 'gsm7', units: 160, segments: 1 });
    expect(measureSmsSegments('a'.repeat(161))).toMatchObject({ encoding: 'gsm7', units: 161, segments: 2 });
    // 80 € chars = 160 septets (1 segment); 81 € chars = 162 septets (2 segments)
    expect(measureSmsSegments('€'.repeat(80))).toMatchObject({ encoding: 'gsm7', units: 160, segments: 1 });
    expect(measureSmsSegments('€'.repeat(81))).toMatchObject({ encoding: 'gsm7', units: 162, segments: 2 });
  });

  it('switches to UCS-2 (limit 70 UTF-16 code units) when any non-GSM-7 or emoji char is present', () => {
    expect(measureSmsSegments('Yo 🔥')).toEqual({ encoding: 'ucs2', units: 5, limit: 70, segments: 1 });
    expect(measureSmsSegments('a'.repeat(68) + '🔥')).toMatchObject({ encoding: 'ucs2', units: 70, segments: 1 });
    expect(measureSmsSegments('a'.repeat(69) + '🔥')).toMatchObject({ encoding: 'ucs2', units: 71, segments: 2 });
  });

  it('truncates variable prefix before appending reply/STOP suffix so result is <=1 segment and suffix survives intact', () => {
    const suffix = 'Reply DONE or LATER. STOP to opt out.';
    const longGsmPrefix = 'You said you would finish filing all quarterly state and federal taxes plus bookkeeping receipts today at 2pm sharp without delay';
    const outGsm = fitSingleSegmentSms(longGsmPrefix, suffix);
    expect(measureSmsSegments(outGsm).segments).toBe(1);
    expect(outGsm.endsWith(suffix)).toBe(true);

    const extPrefix = 'Budget €500 [Q1|Q2] ~ ' + '€'.repeat(80);
    const outExt = fitSingleSegmentSms(extPrefix, suffix);
    expect(measureSmsSegments(outExt).segments).toBe(1);
    expect(outExt.endsWith(suffix)).toBe(true);

    const emojiSuffix = 'Reply DONE/LATER. STOP=end';
    const emojiPrefix = '🔥 '.repeat(35) + 'Write the full annual plan';
    const outUcs2 = fitSingleSegmentSms(emojiPrefix, emojiSuffix);
    expect(measureSmsSegments(outUcs2).segments).toBe(1);
    expect(outUcs2.length).toBeLessThanOrEqual(70);
    expect(outUcs2.endsWith(emojiSuffix)).toBe(true);
    // Never leaves an unpaired UTF-16 surrogate
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(outUcs2)).toBe(false);
  });
});

realSuite('SMS_OUTBOUND_ENABLED gate, Push fallback, STOP/HELP compliance & D1 billed-segment caps', () => {
  let db;
  beforeEach(() => {
    db = makeMigratedD1();
    db.sqlite.exec(`INSERT INTO users (id, email, password_hash, phone, phone_verified_at) VALUES ('u1', 'u1@example.com', 'x', '+15557650001', datetime('now'));
      INSERT INTO pro_purchases (id, user_id, stripe_session_id, status, paid_at) VALUES ('pp1', 'u1', 'cs_1', 'paid', '2026-07-01T00:00:00Z');
      INSERT INTO contact_consent (id, user_id, channel, status, phone, timezone, granted_at) VALUES ('cc1', 'u1', 'text', 'granted', '+15557650001', 'UTC', '2026-07-01T00:00:00Z');`);
  });

  it('cron check-in with SMS_OUTBOUND_ENABLED !== "1" makes ZERO Telnyx calls and falls back to Web Push when subscribed', async () => {
    const keys = await realPushKeys();
    db.sqlite.prepare(`INSERT INTO commitments (id, user_id, title, start_at, channel, timezone, status)
      VALUES ('cm1', 'u1', 'open the tax folder', '2026-07-06T15:59:00.000Z', 'text', 'UTC', 'active')`).run();
    db.sqlite.prepare(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
      VALUES ('ci1', 'cm1', 'u1', '2026-07-06T15:59:00.000Z', 'text', 'pending')`).run();
    db.sqlite.prepare(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth)
      VALUES ('ps1', 'u1', 'https://fcm.googleapis.com/fcm/send/sub1', ?, ?)`).run(keys.sub.p256dh, keys.sub.auth);

    for (const badFlag of [undefined, '0', 'true', false]) {
      for (const telnyxCfg of [TELNYX_BASE, {}]) {
        db.sqlite.exec(`UPDATE commitment_checkins SET status = 'pending', delivered_at = NULL, attempts = 0`);
        const spy = vi.fn(async () => ({ ok: true, status: 201 }));
        vi.stubGlobal('fetch', spy);
        const summary = await runDueCheckins({ DB: db, ...telnyxCfg, ...keys.env, SMS_OUTBOUND_ENABLED: badFlag }, { now: DAYTIME });
        expect(telnyxCalls(spy)).toHaveLength(0);
        expect(spy.mock.calls.filter(([u]) => String(u).includes('fcm.googleapis.com'))).toHaveLength(1);
        expect(summary.sent).toBe(1);
      }
    }
  });

  it('escalations and return nudges make ZERO Telnyx calls when SMS_OUTBOUND_ENABLED !== "1"', async () => {
    db.sqlite.prepare(`INSERT INTO commitments (id, user_id, title, start_at, channel, timezone, status)
      VALUES ('cm1', 'u1', 'stretch', '2026-06-20T15:00:00.000Z', 'push', 'UTC', 'active')`).run();
    db.sqlite.prepare(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
      VALUES ('ci1', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z')`).run();
    db.sqlite.prepare(`INSERT INTO analytics_events (user_id, event_type, created_at)
      VALUES ('u1', 'commitment_created', '2026-06-20 15:00:00')`).run();

    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    const esc = await runEscalations({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '0' }, { now: DAYTIME });
    expect(esc.escalated).toBe(0);
    expect(telnyxCalls(spy)).toHaveLength(0);

    db.sqlite.exec(`UPDATE commitment_checkins SET status = 'kept', responded_at = datetime('now')`);
    const ret = await runReturnNudges({ DB: db, KV_CACHE: makeKV(), ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '0' }, { now: DAYTIME });
    expect(ret.nudged).toBe(0);
    expect(telnyxCalls(spy)).toHaveLength(0);
  });

  it('inbound webhook: non-STOP/HELP replies update D1 state and return 200 with ZERO Telnyx fetches when off; STOP & HELP DO send 1-segment confirmation', async () => {
    const postInbound = makeInboundPoster();

    db.sqlite.prepare(`INSERT INTO commitments (id, user_id, title, start_at, channel, timezone, status)
      VALUES ('cm1', 'u1', 'file taxes', '2026-07-06T15:00:00.000Z', 'text', 'UTC', 'active')`).run();
    db.sqlite.prepare(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
      VALUES ('ci1', 'cm1', 'u1', '2026-07-06T15:00:00.000Z', 'text', 'sent', '2026-07-06T15:00:00.000Z')`).run();

    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    const envOff = { DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '0' };

    const rKept = await postInbound(envOff, 'evt_kept', 'DONE');
    expect(rKept.status).toBe(200);
    expect(await rKept.json()).toMatchObject({ ok: true, action: 'checkin_kept' });
    expect(db.sqlite.prepare('SELECT status FROM commitment_checkins WHERE id = ?').get('ci1').status).toBe('kept');
    expect(telnyxCalls(spy)).toHaveLength(0);

    const rHelp = await postInbound(envOff, 'evt_help', 'HELP');
    expect(rHelp.status).toBe(200);
    expect(telnyxCalls(spy)).toHaveLength(1);
    expect(measureSmsSegments(JSON.parse(telnyxCalls(spy)[0][1].body).text).segments).toBe(1);

    const rStop = await postInbound(envOff, 'evt_stop', 'STOP');
    expect(rStop.status).toBe(200);
    expect(telnyxCalls(spy)).toHaveLength(2);
    expect(measureSmsSegments(JSON.parse(telnyxCalls(spy)[1][1].body).text).segments).toBe(1);
    expect(db.sqlite.prepare('SELECT status FROM contact_consent WHERE id = ?').get('cc1').status).toBe('revoked');

    const rStart = await postInbound(envOff, 'evt_start', 'START');
    expect(rStart.status).toBe(200);
    expect(await rStart.json()).toMatchObject({ ok: true, action: 'opted_in' });
    expect(db.sqlite.prepare('SELECT status FROM contact_consent WHERE id = ?').get('cc1').status).toBe('granted');
    expect(telnyxCalls(spy)).toHaveLength(2);
  });

  it('suppresses >=2nd unclear reply for the same open checkin_id and >3 replies per phone per 60m with sms_loop_guard_suppressed', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const postInbound = makeInboundPoster();
    db.sqlite.prepare(`INSERT INTO commitments (id, user_id, title, start_at, channel, timezone, status)
      VALUES ('cm1', 'u1', 'file taxes', '2026-07-06T15:00:00.000Z', 'text', 'UTC', 'active')`).run();
    db.sqlite.prepare(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
      VALUES ('ci1', 'cm1', 'u1', '2026-07-06T15:00:00.000Z', 'text', 'sent', '2026-07-06T15:00:00.000Z')`).run();

    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    const envOn = { DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' };
    const post = (id, text) => postInbound(envOn, id, text);

    expect((await post('e1', 'blargle')).status).toBe(200);
    expect(telnyxCalls(spy)).toHaveLength(1);
    expect((await post('e2', 'wibble')).status).toBe(200);
    expect(telnyxCalls(spy)).toHaveLength(1);
    await post('e3', 'HELP');
    await post('e4', 'HELP');
    expect(telnyxCalls(spy)).toHaveLength(3);
    expect((await post('e5', 'HELP')).status).toBe(200);
    expect(telnyxCalls(spy)).toHaveLength(3);

    const allLogs = [...warnSpy.mock.calls, ...logSpy.mock.calls].flat().join(' ');
    expect(allLogs).toContain('sms_loop_guard_suppressed');

    // Rolling 60m window across boundary rollover (never >3 sends in any trailing 60m interval)
    const p2 = '+15557650099';
    const seq = [
      ['2026-07-06T22:59:00.000Z', true],
      ['2026-07-06T23:58:00.000Z', true],
      ['2026-07-06T23:58:30.000Z', true],
      ['2026-07-07T00:00:01.000Z', true],
      ['2026-07-07T00:00:02.000Z', false],
      ['2026-07-07T00:00:03.000Z', false],
      ['2026-07-07T00:58:31.000Z', true],
    ];
    for (const [ts, want] of seq) {
      expect((await checkAndRecordReplyLoopGuard({ DB: db }, { phone: p2, nowISO: ts })).allowed, ts).toBe(want);
    }
  });

  it('enforces 5/user/day, 60/user/30d, 200/global/day, 2500/global/month and logs cap_warning at 2000/mo', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const env = { DB: db };

    for (let i = 0; i < 5; i++) {
      expect((await reserveSmsSegments(env, { scopeKey: 'u1', segments: 1, nowISO: DAYTIME })).allowed).toBe(true);
    }
    const sixth = await reserveSmsSegments(env, { scopeKey: 'u1', segments: 1, nowISO: DAYTIME });
    expect(sixth.allowed).toBe(false);
    expect(sixth.cap).toBe('user_daily');

    db.sqlite.exec(`DELETE FROM sms_send_counters`);
    for (let d = 1; d <= 12; d++) {
      const iso = `2026-07-${String(d).padStart(2, '0')}T12:00:00.000Z`;
      for (let i = 0; i < 5; i++) {
        expect((await reserveSmsSegments(env, { scopeKey: 'u1', segments: 1, nowISO: iso })).allowed).toBe(true);
      }
    }
    const sixtyFirst = await reserveSmsSegments(env, { scopeKey: 'u1', segments: 1, nowISO: '2026-07-13T12:00:00.000Z' });
    expect(sixtyFirst.allowed).toBe(false);
    expect(sixtyFirst.cap).toBe('user_30d');

    db.sqlite.exec(`DELETE FROM sms_send_counters`);
    db.sqlite.exec(`INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments) VALUES ('global', 'all', '2026-07-06', 200)`);
    const gDay = await reserveSmsSegments(env, { scopeKey: 'u2', segments: 1, nowISO: DAYTIME });
    expect(gDay.allowed).toBe(false);
    expect(gDay.cap).toBe('global_daily');

    db.sqlite.exec(`DELETE FROM sms_send_counters`);
    db.sqlite.exec(`INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments) VALUES ('global', 'all', '2026-07', 1999)`);
    const at2000 = await reserveSmsSegments(env, { scopeKey: 'u2', segments: 1, nowISO: DAYTIME });
    expect(at2000.allowed).toBe(true);
    db.sqlite.exec(`UPDATE sms_send_counters SET segments = 2500 WHERE scope = 'global' AND bucket_date = '2026-07'`);
    const at2501 = await reserveSmsSegments(env, { scopeKey: 'u3', segments: 1, nowISO: DAYTIME });
    expect(at2501.allowed).toBe(false);
    expect(at2501.cap).toBe('global_monthly');

    const logs = [...warnSpy.mock.calls, ...logSpy.mock.calls].flat().join(' ');
    expect(logs).toContain('cap_warning');
    expect(logs).toContain('cap_exhausted');
  });

  it('fails CLOSED with refused_db_error and ZERO Telnyx fetches when DB or DB.batch is missing or throws, and emits sms_meter in runDueCheckins', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);

    expect((await reserveSmsSegments({}, { scopeKey: 'u1', nowISO: DAYTIME })).reason).toBe('refused_db_error');
    expect((await reserveSmsSegments({ DB: { prepare: () => ({}) } }, { scopeKey: 'u1', nowISO: DAYTIME })).reason).toBe('refused_db_error');
    expect((await reserveSmsSegments({ DB: { prepare: () => ({ bind() { return this; } }), batch: async () => { throw new Error('d1_down'); } } }, { scopeKey: 'u1', nowISO: DAYTIME })).reason).toBe('refused_db_error');
    expect(await sendSms({ ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1', DB: { prepare: () => ({ bind() { return this; } }), batch: async () => { throw new Error('d1_down'); } } }, '+15557650001', 'hi')).toBe(false);
    expect(telnyxCalls(spy)).toHaveLength(0);
    expect(errSpy.mock.calls.flat().join(' ')).toContain('refused_db_error');

    // Valid runDueCheckins emits sms_meter structured log and truncates long title to 1 segment preserving reply hint
    const veryLongTitle = 'Complete all 2026 Q1 Q2 Q3 Q4 federal and state estimated tax worksheets and reconcile every bank statement line item';
    db.sqlite.prepare(`INSERT INTO commitments (id, user_id, title, start_at, channel, timezone, status)
      VALUES ('cm1', 'u1', ?, '2026-07-06T15:59:00.000Z', 'text', 'UTC', 'active')`).run(veryLongTitle);
    db.sqlite.prepare(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
      VALUES ('ci1', 'cm1', 'u1', '2026-07-06T15:59:00.000Z', 'text', 'pending')`).run();

    const s = await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(s.sent).toBe(1);
    expect(telnyxCalls(spy)).toHaveLength(1);
    const bodyText = JSON.parse(telnyxCalls(spy)[0][1].body).text;
    expect(measureSmsSegments(bodyText).segments).toBe(1);
    expect(bodyText).toMatch(/Reply DONE/i);
    expect(logSpy.mock.calls.flat().join(' ')).toContain('sms_meter');
  });

  it('falls back to Web Push when scheduled text check-in hits user daily SMS cap', async () => {
    const keys = await realPushKeys();
    db.sqlite.prepare(`INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments) VALUES ('user', ?, '2026-07-06', 5)`).run(await hashSmsScopeKey('u1'));
    db.sqlite.prepare(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth)
      VALUES ('ps1', 'u1', 'https://fcm.googleapis.com/fcm/send/sub1', ?, ?)`).run(keys.sub.p256dh, keys.sub.auth);
    db.sqlite.prepare(`INSERT INTO commitments (id, user_id, title, start_at, channel, timezone, status)
      VALUES ('cm1', 'u1', 'open the tax folder', '2026-07-06T15:59:00.000Z', 'text', 'UTC', 'active')`).run();
    db.sqlite.prepare(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
      VALUES ('ci1', 'cm1', 'u1', '2026-07-06T15:59:00.000Z', 'text', 'pending')`).run();

    const spy = vi.fn(async () => ({ ok: true, status: 201 }));
    vi.stubGlobal('fetch', spy);
    const s = await runDueCheckins({ DB: db, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spy)).toHaveLength(0);
    expect(spy.mock.calls.filter(([u]) => String(u).includes('fcm.googleapis.com'))).toHaveLength(1);
    expect(s.sent).toBe(1);
  });

  it('shares one 5/day cap across scheduled user check-ins and inbound STOP/HELP phone replies (5 scheduled + 3 HELP => 5 total segments, never 8) and 0020 carries -- ROLLBACK:', async () => {
    const migSql = readFileSync(fileURLToPath(new URL('../../../migrations/0020_sms_send_counters.sql', import.meta.url)), 'utf8');
    expect(migSql).toMatch(/^-- ROLLBACK:/m);

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(DAYTIME));
      const postInbound = makeInboundPoster();
      db.sqlite.prepare(`INSERT INTO commitments (id, user_id, title, start_at, channel, timezone, status)
        VALUES ('cm1', 'u1', 'open the tax folder', '2026-07-06T15:59:00.000Z', 'text', 'UTC', 'active')`).run();
      for (let i = 1; i <= 5; i++) {
        db.sqlite.prepare(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
          VALUES (?, 'cm1', 'u1', ?, 'text', 'pending')`).run(`ci_cap_${i}`, `2026-07-06T15:5${i}:00.000Z`);
      }

      const spy = vi.fn(async () => ({ ok: true, status: 200 }));
      vi.stubGlobal('fetch', spy);
      const envOn = { DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' };

      const s = await runDueCheckins(envOn, { now: DAYTIME });
      expect(s.sent).toBe(5);
      expect(telnyxCalls(spy)).toHaveLength(5);

      const post = (id, text) => postInbound(envOn, id, text);

      for (let h = 1; h <= 3; h++) {
        const r = await post(`evt_help_after_5_${h}`, 'HELP');
        expect(r.status).toBe(200);
      }
      // Daily 5-per-user/phone cap already reached by the 5 scheduled texts -> ZERO extra HELP texts!
      expect(telnyxCalls(spy)).toHaveLength(5);

      // STOP still revokes consent in D1 even when the outbound confirmation text is capped at 5/day!
      const rStop = await post('evt_stop_after_5', 'STOP');
      expect(rStop.status).toBe(200);
      expect(db.sqlite.prepare('SELECT status FROM contact_consent WHERE id = ?').get('cc1').status).toBe('revoked');
      expect(telnyxCalls(spy)).toHaveLength(5);
    } finally {
      vi.useRealTimers();
    }
  });
});
