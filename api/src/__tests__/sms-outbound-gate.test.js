import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runDueCheckins, runEscalations, runReturnNudges } from '../checkins-cron.js';
import { registerConsentRoutes, sendSms, sendOtpSms } from '../consent.js';
import { deleteAccount } from '../account-delete.js';
import { bytesToB64url, b64ToBytes } from '../webpush.js';
import { hashSmsScopeKey, isSmsOutboundEnabled, measureSmsSegments, fitSingleSegmentSms, reserveSmsSegments, checkAndRecordReplyLoopGuard } from '../sms-gate.js';
import { DatabaseSync, makeMigratedD1, makeKV } from './helpers/real-d1.js';

const realSuite = DatabaseSync ? describe : describe.skip;
const DAYTIME = '2026-07-06T16:00:00.000Z';
const TELNYX_BASE = { TELNYX_API_KEY: 'k', TELNYX_FROM_NUMBER: '+15550001111', TELNYX_PUBLIC_KEY: 'pub' };
const telnyxCalls = (spy) => spy.mock.calls.filter(([u]) => String(u).includes('telnyx.com'));

function makeInboundPoster() {
  const handlers = {};
  const router = { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } };
  registerConsentRoutes(router, { getAuthToken: () => null, verifyToken: async () => null, jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }), generateUUID: () => crypto.randomUUID(), verifyInboundSignature: async () => true });
  return (env, id, text) => handlers['POST /api/webhooks/telnyx/inbound'](new Request('https://focusbro.net/api/webhooks/telnyx/inbound', {
    method: 'POST', headers: { 'telnyx-timestamp': '123', 'telnyx-signature-ed25519': 'sig' },
    body: JSON.stringify({ data: { id, event_type: 'message.received', payload: { from: { phone_number: '+15557650001' }, text } } }),
  }), env);
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function realPushKeys() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const [pubRaw, jwk] = [new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)), await crypto.subtle.exportKey('jwk', kp.privateKey)];
  const ua = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  return { env: { VAPID_PUBLIC_KEY: bytesToB64url(pubRaw), VAPID_PRIVATE_KEY: bytesToB64url(b64ToBytes(jwk.d)), JWT_SECRET: 's'.repeat(40) }, sub: { p256dh: bytesToB64url(new Uint8Array(await crypto.subtle.exportKey('raw', ua.publicKey))), auth: bytesToB64url(crypto.getRandomValues(new Uint8Array(16))) } };
}

function parseTomlSections(toml) {
  const sections = new Map([['<root>', []]]);
  let current = '<root>';
  for (const rawLine of toml.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const hdr = line.match(/^\[\[?([^\]]+?)\]\]?$/);
    if (hdr) {
      current = hdr[1].trim();
      if (!sections.has(current)) sections.set(current, []);
      continue;
    }
    sections.get(current).push(line);
  }
  return sections;
}

function findEnabledSmsSections(toml) {
  const enabled = [];
  for (const [name, lines] of parseTomlSections(toml).entries()) {
    if (/\bSMS_OUTBOUND_ENABLED\s*=\s*(?:"1"|'1'|1\b|true\b)/i.test(lines.join('\n'))) {
      enabled.push(name);
    }
  }
  return enabled;
}

describe('wrangler.toml production SMS_OUTBOUND_ENABLED pin (FOCUSBRO-SMS-LIVE1 / #443 MNO_PROVISIONED)', () => {
  it('pins SMS_OUTBOUND_ENABLED = "1" only in [env.production] and never in top-level [vars] or any other [env.*] section', () => {
    const toml = readFileSync(fileURLToPath(new URL('../../../wrangler.toml', import.meta.url)), 'utf8');
    const sections = parseTomlSections(toml);
    const prodLines = [...(sections.get('env.production') || []), ...(sections.get('env.production.vars') || [])].join('\n');
    expect(prodLines).toMatch(/\bSMS_OUTBOUND_ENABLED\s*=\s*"1"/);
    expect(prodLines).not.toMatch(/\bSMS_OUTBOUND_ENABLED\s*=\s*"0"/);
    const enabled = findEnabledSmsSections(toml);
    expect(enabled.length).toBeGreaterThan(0);
    expect(enabled.every((s) => s === 'env.production' || s === 'env.production.vars')).toBe(true);
    // Proof-of-rejection on the section scanner for top-level [vars] and non-prod [env.*]
    expect(findEnabledSmsSections('[vars]\nSMS_OUTBOUND_ENABLED = "1"\n[env.production]\nvars = { SMS_OUTBOUND_ENABLED = "1" }')).toEqual(['vars', 'env.production']);
    expect(findEnabledSmsSections('[env.development]\nvars = { SMS_OUTBOUND_ENABLED = "1" }')).toEqual(['env.development']);
  });

  it('isSmsOutboundEnabled requires exact string "1"', () => {
    for (const v of [undefined, '0', 'true', true, 1]) expect(isSmsOutboundEnabled({ SMS_OUTBOUND_ENABLED: v })).toBe(false);
    expect(isSmsOutboundEnabled({})).toBe(false);
    expect(isSmsOutboundEnabled({ SMS_OUTBOUND_ENABLED: '1' })).toBe(true);
  });

  (DatabaseSync ? it : it.skip)('sendOtpSms works when off AND enforces global 200/day & 2500/mo segment caps', async () => {
    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    const db = makeMigratedD1();
    const env = { ...TELNYX_BASE, DB: db, SMS_OUTBOUND_ENABLED: '0' };
    expect(await sendOtpSms(env, '+15557650001', 'FocusBro: Your code is 123456.', undefined, { scopeKey: 'u-otp', nowISO: DAYTIME })).toBe(true);
    expect(telnyxCalls(spy)).toHaveLength(1);
    db.sqlite.exec(`UPDATE sms_send_counters SET segments = 200 WHERE scope = 'global' AND bucket_date = '2026-07-06'`);
    expect(await sendOtpSms(env, '+15557650999', 'FocusBro: Your code is 654321.', undefined, { scopeKey: 'g999', nowISO: DAYTIME })).toBe(false);
    expect(telnyxCalls(spy)).toHaveLength(1);
    db.sqlite.exec(`UPDATE sms_send_counters SET segments = 1 WHERE scope = 'global' AND bucket_date = '2026-07-06'; UPDATE sms_send_counters SET segments = 2500 WHERE scope = 'global' AND bucket_date = '2026-07'`);
    expect(await sendOtpSms(env, '+15557650998', 'FocusBro: Your code is 111222.', undefined, { scopeKey: 'g998', nowISO: DAYTIME })).toBe(false);
    expect(telnyxCalls(spy)).toHaveLength(1);
  });
});

describe('1-segment encoding-aware measurement & truncation', () => {
  it('counts GSM-7 basic as 1 septet, extension as 2 septets (limit 160), and UCS-2 as 70 units', () => {
    expect(measureSmsSegments('Hello world')).toEqual({ encoding: 'gsm7', units: 11, limit: 160, segments: 1 });
    expect(measureSmsSegments('^{}\\[~]|€')).toEqual({ encoding: 'gsm7', units: 18, limit: 160, segments: 1 });
    expect(measureSmsSegments('a'.repeat(160))).toMatchObject({ encoding: 'gsm7', units: 160, segments: 1 });
    expect(measureSmsSegments('a'.repeat(161))).toMatchObject({ encoding: 'gsm7', units: 161, segments: 2 });
    expect(measureSmsSegments('€'.repeat(80))).toMatchObject({ encoding: 'gsm7', units: 160, segments: 1 });
    expect(measureSmsSegments('€'.repeat(81))).toMatchObject({ encoding: 'gsm7', units: 162, segments: 2 });
    expect(measureSmsSegments('Yo 🔥')).toEqual({ encoding: 'ucs2', units: 5, limit: 70, segments: 1 });
    expect(measureSmsSegments('a'.repeat(68) + '🔥')).toMatchObject({ encoding: 'ucs2', units: 70, segments: 1 });
    expect(measureSmsSegments('a'.repeat(69) + '🔥')).toMatchObject({ encoding: 'ucs2', units: 71, segments: 2 });
  });

  it('truncates variable prefix before appending reply/STOP suffix into <=1 segment', () => {
    const suffix = 'Reply DONE or LATER. STOP to opt out.';
    const outGsm = fitSingleSegmentSms('You said you would finish filing all quarterly state and federal taxes plus bookkeeping receipts today at 2pm sharp without delay', suffix);
    expect(measureSmsSegments(outGsm).segments).toBe(1);
    expect(outGsm.endsWith(suffix)).toBe(true);
    const outExt = fitSingleSegmentSms('Budget €500 [Q1|Q2] ~ ' + '€'.repeat(80), suffix);
    expect(measureSmsSegments(outExt).segments).toBe(1);
    expect(outExt.endsWith(suffix)).toBe(true);
    const emojiSuffix = 'Reply DONE/LATER. STOP=end';
    const outUcs2 = fitSingleSegmentSms('🔥 '.repeat(35) + 'Write the full annual plan', emojiSuffix);
    expect(measureSmsSegments(outUcs2).segments).toBe(1);
    expect(outUcs2.length).toBeLessThanOrEqual(70);
    expect(outUcs2.endsWith(emojiSuffix)).toBe(true);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(outUcs2)).toBe(false);
  });
});

function seedCm(db, { title = 'open the tax folder', ch = 'text', status = 'pending', delivered = null, id = 'ci1', start = '2026-07-06T15:59:00.000Z', sched = start } = {}) {
  db.sqlite.prepare(`INSERT INTO commitments (id, user_id, title, start_at, channel, timezone, status) VALUES ('cm1', 'u1', ?, ?, ?, 'UTC', 'active')`).run(title, start, ch);
  db.sqlite.prepare(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at) VALUES (?, 'cm1', 'u1', ?, ?, ?, ?)`).run(id, sched, ch, status, delivered);
}

realSuite('SMS_OUTBOUND_ENABLED gate, Push fallback, STOP/HELP & D1 caps', () => {
  let db;
  beforeEach(() => {
    db = makeMigratedD1();
    db.sqlite.exec(`INSERT INTO users (id, email, password_hash, phone, phone_verified_at) VALUES ('u1', 'u1@example.com', 'x', '+15557650001', datetime('now'));
      INSERT INTO pro_purchases (id, user_id, stripe_session_id, status, paid_at) VALUES ('pp1', 'u1', 'cs_1', 'paid', '2026-07-01T00:00:00Z');
      INSERT INTO contact_consent (id, user_id, channel, status, phone, timezone, granted_at) VALUES ('cc1', 'u1', 'text', 'granted', '+15557650001', 'UTC', '2026-07-01T00:00:00Z');`);
  });

  it('cron check-in with SMS_OUTBOUND_ENABLED !== "1" makes ZERO Telnyx calls and falls back to Push', async () => {
    const keys = await realPushKeys();
    seedCm(db);
    db.sqlite.prepare(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES ('ps1', 'u1', 'https://fcm.googleapis.com/fcm/send/sub1', ?, ?)`).run(keys.sub.p256dh, keys.sub.auth);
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

  it('escalations and return nudges make ZERO Telnyx calls when off', async () => {
    seedCm(db, { title: 'stretch', ch: 'push', status: 'sent', start: '2026-06-20T15:00:00.000Z', sched: '2026-07-06T15:30:00.000Z', delivered: '2026-07-06T15:30:00.000Z' });
    db.sqlite.exec(`INSERT INTO analytics_events (user_id, event_type, created_at) VALUES ('u1', 'commitment_created', '2026-06-20 15:00:00')`);
    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    expect((await runEscalations({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '0' }, { now: DAYTIME })).escalated).toBe(0);
    expect(telnyxCalls(spy)).toHaveLength(0);
    db.sqlite.exec(`UPDATE commitment_checkins SET status = 'kept', responded_at = datetime('now')`);
    expect((await runReturnNudges({ DB: db, KV_CACHE: makeKV(), ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '0' }, { now: DAYTIME })).nudged).toBe(0);
    expect(telnyxCalls(spy)).toHaveLength(0);
  });

  it('inbound webhook: non-STOP/HELP replies update D1 with ZERO Telnyx calls when off; STOP & HELP send 1-segment confirmation', async () => {
    const postInbound = makeInboundPoster();
    seedCm(db, { title: 'file taxes', status: 'sent', start: '2026-07-06T15:00:00.000Z', delivered: '2026-07-06T15:00:00.000Z' });
    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    const envOff = { DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '0' };
    const rKept = await postInbound(envOff, 'evt_kept', 'DONE');
    expect(rKept.status).toBe(200);
    expect(await rKept.json()).toMatchObject({ ok: true, action: 'checkin_kept' });
    expect(db.sqlite.prepare('SELECT status FROM commitment_checkins WHERE id = ?').get('ci1').status).toBe('kept');
    expect(telnyxCalls(spy)).toHaveLength(0);
    expect((await postInbound(envOff, 'evt_help', 'HELP')).status).toBe(200);
    expect(telnyxCalls(spy)).toHaveLength(1);
    expect(measureSmsSegments(JSON.parse(telnyxCalls(spy)[0][1].body).text).segments).toBe(1);
    expect((await postInbound(envOff, 'evt_stop', 'STOP')).status).toBe(200);
    expect(telnyxCalls(spy)).toHaveLength(2);
    expect(measureSmsSegments(JSON.parse(telnyxCalls(spy)[1][1].body).text).segments).toBe(1);
    expect(db.sqlite.prepare('SELECT status FROM contact_consent WHERE id = ?').get('cc1').status).toBe('revoked');
    const rStart = await postInbound(envOff, 'evt_start', 'START');
    expect(rStart.status).toBe(200);
    expect(await rStart.json()).toMatchObject({ ok: true, action: 'opted_in' });
    expect(db.sqlite.prepare('SELECT status FROM contact_consent WHERE id = ?').get('cc1').status).toBe('granted');
    expect(telnyxCalls(spy)).toHaveLength(2);
  });

  it('suppresses >=2nd unclear reply per checkin_id and >3 replies per phone per rolling 60m', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const postInbound = makeInboundPoster();
    seedCm(db, { title: 'file taxes', status: 'sent', start: '2026-07-06T15:00:00.000Z', delivered: '2026-07-06T15:00:00.000Z' });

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

    for (const [ts, want] of [['2026-07-06T22:59:00.000Z', true], ['2026-07-06T23:58:00.000Z', true], ['2026-07-06T23:58:30.000Z', true], ['2026-07-07T00:00:01.000Z', true], ['2026-07-07T00:00:02.000Z', false], ['2026-07-07T00:00:03.000Z', false], ['2026-07-07T00:58:31.000Z', true]]) {
      expect((await checkAndRecordReplyLoopGuard({ DB: db }, { phone: '+15557650099', nowISO: ts })).allowed, ts).toBe(want);
    }
  });

  it('enforces 5/user/day, 60/user/30d, 200/global/day, 2500/global/month and logs cap_warning at 2000/mo', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const env = { DB: db };
    for (let i = 0; i < 5; i++) expect((await reserveSmsSegments(env, { scopeKey: 'u1', segments: 1, nowISO: DAYTIME })).allowed).toBe(true);
    expect(await reserveSmsSegments(env, { scopeKey: 'u1', segments: 1, nowISO: DAYTIME })).toMatchObject({ allowed: false, cap: 'user_daily' });
    db.sqlite.exec(`DELETE FROM sms_send_counters`);
    for (let d = 1; d <= 12; d++) {
      const iso = `2026-07-${String(d).padStart(2, '0')}T12:00:00.000Z`;
      for (let i = 0; i < 5; i++) expect((await reserveSmsSegments(env, { scopeKey: 'u1', segments: 1, nowISO: iso })).allowed).toBe(true);
    }
    expect(await reserveSmsSegments(env, { scopeKey: 'u1', segments: 1, nowISO: '2026-07-13T12:00:00.000Z' })).toMatchObject({ allowed: false, cap: 'user_30d' });
    db.sqlite.exec(`DELETE FROM sms_send_counters; INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments) VALUES ('global', 'all', '2026-07-06', 200)`);
    expect(await reserveSmsSegments(env, { scopeKey: 'u2', segments: 1, nowISO: DAYTIME })).toMatchObject({ allowed: false, cap: 'global_daily' });
    db.sqlite.exec(`DELETE FROM sms_send_counters; INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments) VALUES ('global', 'all', '2026-07', 1999)`);
    expect((await reserveSmsSegments(env, { scopeKey: 'u2', segments: 1, nowISO: DAYTIME })).allowed).toBe(true);
    db.sqlite.exec(`UPDATE sms_send_counters SET segments = 2500 WHERE scope = 'global' AND bucket_date = '2026-07'`);
    expect(await reserveSmsSegments(env, { scopeKey: 'u3', segments: 1, nowISO: DAYTIME })).toMatchObject({ allowed: false, cap: 'global_monthly' });
    const logs = [...warnSpy.mock.calls, ...logSpy.mock.calls].flat().join(' ');
    expect(logs).toContain('cap_warning');
    expect(logs).toContain('cap_exhausted');
  });

  it('fails CLOSED with refused_db_error and ZERO Telnyx fetches when DB throws, and emits sms_meter', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    const deadDb = { prepare: () => ({ bind() { return this; } }), batch: async () => { throw new Error('d1_down'); } };
    expect((await reserveSmsSegments({}, { scopeKey: 'u1', nowISO: DAYTIME })).reason).toBe('refused_db_error');
    expect((await reserveSmsSegments({ DB: { prepare: () => ({}) } }, { scopeKey: 'u1', nowISO: DAYTIME })).reason).toBe('refused_db_error');
    expect((await reserveSmsSegments({ DB: deadDb }, { scopeKey: 'u1', nowISO: DAYTIME })).reason).toBe('refused_db_error');
    expect(await sendSms({ ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1', DB: deadDb }, '+15557650001', 'hi')).toBe(false);
    expect(telnyxCalls(spy)).toHaveLength(0);
    expect(errSpy.mock.calls.flat().join(' ')).toContain('refused_db_error');
    seedCm(db, { title: 'Complete all 2026 Q1 Q2 Q3 Q4 federal and state estimated tax worksheets and reconcile every bank statement line item' });
    expect((await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME })).sent).toBe(1);
    expect(telnyxCalls(spy)).toHaveLength(1);
    const bodyText = JSON.parse(telnyxCalls(spy)[0][1].body).text;
    expect(measureSmsSegments(bodyText).segments).toBe(1);
    expect(bodyText).toMatch(/Reply DONE/i);
    expect(logSpy.mock.calls.flat().join(' ')).toContain('sms_meter');
  });

  it('falls back to Web Push when scheduled text check-in hits user daily SMS cap', async () => {
    const keys = await realPushKeys();
    db.sqlite.prepare(`INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments) VALUES ('user', ?, '2026-07-06', 5)`).run(await hashSmsScopeKey('u1', keys.env));
    db.sqlite.prepare(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES ('ps1', 'u1', 'https://fcm.googleapis.com/fcm/send/sub1', ?, ?)`).run(keys.sub.p256dh, keys.sub.auth);
    seedCm(db);
    const spy = vi.fn(async () => ({ ok: true, status: 201 }));
    vi.stubGlobal('fetch', spy);
    const s = await runDueCheckins({ DB: db, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spy)).toHaveLength(0);
    expect(spy.mock.calls.filter(([u]) => String(u).includes('fcm.googleapis.com'))).toHaveLength(1);
    expect(s.sent).toBe(1);
  });

  it('shares one 5/day cap across scheduled check-ins and STOP/HELP replies (5 + 3 HELP => 5 total) and 0020 carries -- ROLLBACK:', async () => {
    expect(readFileSync(fileURLToPath(new URL('../../../migrations/0020_sms_send_counters.sql', import.meta.url)), 'utf8')).toMatch(/^-- ROLLBACK:/m);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(DAYTIME));
      const postInbound = makeInboundPoster();
      db.sqlite.exec(`INSERT INTO commitments (id, user_id, title, start_at, channel, timezone, status) VALUES ('cm1', 'u1', 'open the tax folder', '2026-07-06T15:59:00.000Z', 'text', 'UTC', 'active')`);
      for (let i = 1; i <= 5; i++) db.sqlite.prepare(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status) VALUES (?, 'cm1', 'u1', ?, 'text', 'pending')`).run(`ci_cap_${i}`, `2026-07-06T15:5${i}:00.000Z`);
      const spy = vi.fn(async () => ({ ok: true, status: 200 }));
      vi.stubGlobal('fetch', spy);
      const envOn = { DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' };
      expect((await runDueCheckins(envOn, { now: DAYTIME })).sent).toBe(5);
      expect(telnyxCalls(spy)).toHaveLength(5);
      for (let h = 1; h <= 3; h++) expect((await postInbound(envOn, `evt_h_${h}`, 'HELP')).status).toBe(200);
      expect(telnyxCalls(spy)).toHaveLength(5);
      expect((await postInbound(envOn, 'evt_stop_after_5', 'STOP')).status).toBe(200);
      expect(db.sqlite.prepare('SELECT status FROM contact_consent WHERE id = ?').get('cc1').status).toBe('revoked');
      expect(telnyxCalls(spy)).toHaveLength(5);
    } finally { vi.useRealTimers(); }
  });

  it('uses HMAC-keyed hashes, keeps unclear guard on open check-ins >48h, sweeps closed/stale rows, and fails closed + erases on account deletion', async () => {
    const env = { DB: db, JWT_SECRET: 'secret-pepper-for-hmac-0123456789' };
    expect(await hashSmsScopeKey('+15557650001', env)).not.toBe(await hashSmsScopeKey('+15557650001'));
    expect(await hashSmsScopeKey('+15557650001', env)).not.toBe(await hashSmsScopeKey('+15557650001', { JWT_SECRET: 'other-secret' }));
    db.sqlite.exec(`INSERT INTO sms_reply_guard (guard_key, count, window_start, updated_at) VALUES ('unclear:deadbeef', 1, '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z'), ('phone:deadbeef:old', 1, '2026-07-06T10:00:00.000Z', '2026-07-06T10:00:00.000Z');
      INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments) VALUES ('user', 'stale_key', '2026-05-01', 3);`);
    seedCm(db, { title: 't', status: 'sent', id: 'ci_del_1', start: '2026-07-06T15:00:00.000Z' });

    expect((await reserveSmsSegments(env, { scopeKey: 'u1', secondaryScopeKey: '+15557650001', segments: 1, nowISO: DAYTIME })).allowed).toBe(true);
    expect((await reserveSmsSegments(env, { scopeKey: 'u_other', secondaryScopeKey: '+15559998888', segments: 1, nowISO: DAYTIME })).allowed).toBe(true);
    expect((await checkAndRecordReplyLoopGuard(env, { phone: '+15557650001', checkinId: 'ci_del_1', isUnclear: true, nowISO: DAYTIME })).allowed).toBe(true);
    // 49 hours later, ci_del_1 is STILL open (responded_at IS NULL, commitment active): 2nd unclear reply MUST still be blocked
    expect(await checkAndRecordReplyLoopGuard(env, { phone: '+15557650001', checkinId: 'ci_del_1', isUnclear: true, nowISO: '2026-07-08T17:30:00.000Z' })).toMatchObject({ allowed: false, reason: 'unclear_checkin_limit' });
    expect((await checkAndRecordReplyLoopGuard(env, { phone: '+15559998888', nowISO: '2026-07-08T17:30:00.000Z' })).allowed).toBe(true);

    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_reply_guard WHERE guard_key IN ('unclear:deadbeef', 'phone:deadbeef:old')`).get().n).toBe(0);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_send_counters WHERE scope_key = 'stale_key'`).get().n).toBe(0);

    // Lookup failure during deleteAccount MUST throw (never report deleted:true while leaving guard rows)
    const brokenDb = {
      prepare: (sql) => {
        if (/SELECT id FROM commitment_checkins/i.test(sql)) return { bind: () => ({ all: async () => { throw new Error('d1_lookup_boom'); } }) };
        return db.prepare(sql);
      },
      batch: (s) => db.batch(s),
    };
    await expect(deleteAccount({ ...env, DB: brokenDb }, 'u1')).rejects.toThrow('d1_lookup_boom');
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_reply_guard WHERE guard_key = 'unclear:ci_del_1'`).get().n).toBe(1);

    await deleteAccount(env, 'u1');
    const [uHash, pHash] = await Promise.all(['u1', '+15557650001'].map((v) => hashSmsScopeKey(v, env)));
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_send_counters WHERE scope_key IN (?, ?)`).get(uHash, pHash).n).toBe(0);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_reply_guard WHERE guard_key LIKE ? OR guard_key = 'unclear:ci_del_1'`).get(`phone:${pHash}:%`).n).toBe(0);
    expect(db.sqlite.prepare(`SELECT segments FROM sms_send_counters WHERE scope = 'global' AND bucket_date = '2026-07-06'`).get().segments).toBe(2);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_reply_guard`).get().n).toBe(1);
  });

  it('P1: verifying a different phone B does NOT carry over phone A SMS opt-in; falls back to Push until B explicitly opts in', async () => {
    const keys = await realPushKeys();
    db.sqlite.prepare(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES ('ps1', 'u1', 'https://fcm.googleapis.com/fcm/send/sub1', ?, ?)`).run(keys.sub.p256dh, keys.sub.auth);
    const handlers = {};
    let lastOtp = null;
    const router = { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } };
    registerConsentRoutes(router, {
      getAuthToken: () => 'tok',
      verifyToken: async () => ({ sub: 'u1' }),
      jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
      generateUUID: () => crypto.randomUUID(),
      sendVerificationSms: async (_env, _phone, msg) => {
        const m = String(msg).match(/\b(\d{6})\b/);
        lastOtp = m ? m[1] : null;
        return true;
      },
    });
    const envOn = { DB: db, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' };

    // User previously opted in & verified +15557650001. Now verifies a DIFFERENT phone +15557650002 without submitting /api/consent for +15557650002.
    const rCode = await handlers['POST /api/consent/phone/code'](new Request('https://focusbro.net/api/consent/phone/code', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: '+15557650002' }),
    }), envOn);
    expect(rCode.status).toBe(200);
    expect(lastOtp).toMatch(/^\d{6}$/);
    const rVer = await handlers['POST /api/consent/phone/verify'](new Request('https://focusbro.net/api/consent/phone/verify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: lastOtp }),
    }), envOn);
    expect(rVer.status).toBe(200);

    seedCm(db, { id: 'ci_new_phone' });
    const spy = vi.fn(async () => ({ ok: true, status: 201 }));
    vi.stubGlobal('fetch', spy);
    const s1 = await runDueCheckins(envOn, { now: DAYTIME });
    expect(telnyxCalls(spy)).toHaveLength(0);
    expect(spy.mock.calls.filter(([u]) => String(u).includes('fcm.googleapis.com'))).toHaveLength(1);
    expect(s1.sent).toBe(1);

    // Escalation on a push check-in also sends ZERO SMS to +15557650002 without fresh consent.
    db.sqlite.exec(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at) VALUES ('ci_esc_np', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z')`);
    const esc1 = await runEscalations(envOn, { now: DAYTIME });
    expect(esc1.escalated).toBe(0);
    expect(telnyxCalls(spy)).toHaveLength(0);

    // Once user explicitly submits SMS opt-in for +15557650002, SMS check-ins go to +15557650002.
    const rOptIn = await handlers['POST /api/consent'](new Request('https://focusbro.net/api/consent', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'text', phone: '+15557650002', agree: true, timezone: 'UTC' }),
    }), envOn);
    expect(rOptIn.status).toBe(200);
    expect(await rOptIn.json()).toMatchObject({ ok: true, phone_verified: true, status: 'granted' });

    db.sqlite.exec(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status) VALUES ('ci_after_optin', 'cm1', 'u1', '2026-07-06T15:59:00.000Z', 'text', 'pending')`);
    const spy2 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy2);
    const s2 = await runDueCheckins(envOn, { now: DAYTIME });
    expect(s2.sent).toBe(1);
    expect(telnyxCalls(spy2)).toHaveLength(1);
    expect(JSON.parse(telnyxCalls(spy2)[0][1].body).to).toBe('+15557650002');

    // Consent-first-then-verify on a third phone +15557650003 preserves consent on +15557650003.
    await handlers['POST /api/consent'](new Request('https://focusbro.net/api/consent', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'text', phone: '+15557650003', agree: true, timezone: 'UTC' }),
    }), envOn);
    await handlers['POST /api/consent/phone/code'](new Request('https://focusbro.net/api/consent/phone/code', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: '+15557650003' }),
    }), envOn);
    await handlers['POST /api/consent/phone/verify'](new Request('https://focusbro.net/api/consent/phone/verify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: lastOtp }),
    }), envOn);
    expect(db.sqlite.prepare(`SELECT status, phone FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get()).toEqual({
      status: 'granted', phone: '+15557650003',
    });
  });

  it('P1: eliminates TOCTOU when users.phone changes to unverified after evaluateContactGate passes', async () => {
    const keys = await realPushKeys();
    db.sqlite.prepare(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES ('ps1', 'u1', 'https://fcm.googleapis.com/fcm/send/sub1', ?, ?)`).run(keys.sub.p256dh, keys.sub.auth);
    seedCm(db, { id: 'ci_race' });

    let gatePhoneReads = 0;
    const racingDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/SELECT phone.*FROM users WHERE id = \?/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async first() {
                  const res = await bound.first();
                  gatePhoneReads++;
                  if (gatePhoneReads === 1) {
                    // Concurrent request mutates users.phone to unverified right after evaluateContactGate succeeds!
                    db.sqlite.exec(`UPDATE users SET phone = '+15557659999', phone_verified_at = NULL WHERE id = 'u1'`);
                  }
                  return res;
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };

    const spy = vi.fn(async () => ({ ok: true, status: 201 }));
    vi.stubGlobal('fetch', spy);
    const summary = await runDueCheckins({ DB: racingDb, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spy)).toHaveLength(0);
    expect(spy.mock.calls.filter(([u]) => String(u).includes('fcm.googleapis.com'))).toHaveLength(1);
    expect(summary.sent).toBe(1);

    // Same TOCTOU protection on runEscalations: zero Telnyx calls when phone becomes unverified mid-pass.
    db.sqlite.exec(`UPDATE users SET phone = '+15557650001', phone_verified_at = datetime('now') WHERE id = 'u1';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at) VALUES ('ci_esc_race', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z');`);
    gatePhoneReads = 0;
    const escSpy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', escSpy);
    const esc = await runEscalations({ DB: racingDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(escSpy)).toHaveLength(0);
    expect(esc.escalated).toBe(0);
    expect(esc.skipped).toBe(1);
  });

  it('P1: dormant runReturnNudges is Push-only and sends ZERO Telnyx SMS even when SMS_OUTBOUND_ENABLED === "1"', async () => {
    seedCm(db, { title: 'stretch', ch: 'push', status: 'kept', start: '2026-06-20T15:00:00.000Z', sched: '2026-06-20T15:30:00.000Z', delivered: '2026-06-20T15:30:00.000Z' });
    db.sqlite.exec(`UPDATE commitment_checkins SET responded_at = '2026-06-20T15:35:00.000Z';
      INSERT INTO analytics_events (user_id, event_type, created_at) VALUES ('u1', 'commitment_created', '2026-06-20 15:00:00');`);
    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    const noPush = await runReturnNudges({ DB: db, KV_CACHE: makeKV(), ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spy)).toHaveLength(0);
    expect(noPush).toMatchObject({ scanned: 1, nudged: 0, skipped: 1 });
  });
});
