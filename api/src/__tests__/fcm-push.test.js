/**
 * TB-4 (FB-MR1 wire-fcm-cross-device-push): Cross-device FCM mobile push intake,
 * RS256 Google OAuth2 bearer minting/caching, privacy-safe generic FCM wake-up
 * payloads (zero commitment text, zero reply ticket), active-session INNER JOIN,
 * password-reset / logout / logout-all / account-delete / retention revocation,
 * 3-device per-user cap, and 50-subrequest tick budget safety.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { createSessionRecord, generateToken, hashPassword } from '../index.js';
import { D1_SCHEMA_VERSION } from '../config.js';
import { deleteAccount } from '../account-delete.js';
import { confirmPasswordReset, createAuthActionToken } from '../account-recovery.js';
import { ROW_MARGIN, makeTickBudget, runDueCheckins, runReturnNudges } from '../checkins-cron.js';
import { scanDesignLaw } from '../design-law.js';
import { MAX_MOBILE_DEVICES_PER_USER } from '../push-routes.js';
import { runRetentionPurge } from '../retention-purge.js';
import { b64ToBytes, bytesToB64url } from '../webpush.js';
import {
  fcmConfigured,
  getFcmAccessToken,
  resetFcmTokenCache,
  sendFcmPush,
} from '../fcm.js';
import { DatabaseSync, makeKV, makeMigratedD1 } from './helpers/real-d1.js';

const suite = DatabaseSync ? describe : describe.skip;
const ORIGIN = 'https://focusbro.net';
const CTX = { waitUntil() {}, passThroughOnException() {} };
const ENC = new TextEncoder();
const DEC = new TextDecoder();

function toPem(derBytes) {
  let bin = '';
  for (let i = 0; i < derBytes.length; i += 1) bin += String.fromCharCode(derBytes[i]);
  const b64 = btoa(bin).replace(/(.{64})/g, '$1\n');
  return `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----\n`;
}

async function makeRsaServiceAccount(projectId = 'focusbro-mobile-test') {
  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify']
  );
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  const pem = toPem(pkcs8);
  const serviceAccount = {
    projectId,
    clientEmail: `fcm-sender@${projectId}.iam.gserviceaccount.com`,
    privateKey: pem,
  };
  const jsonString = JSON.stringify({
    project_id: serviceAccount.projectId,
    client_email: serviceAccount.clientEmail,
    private_key: pem,
  });
  return { serviceAccount, jsonString, publicKey: pair.publicKey };
}

async function makeWebPushFixtures() {
  const vapidPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const vapidPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', vapidPair.publicKey));
  const vapidPrivJwk = await crypto.subtle.exportKey('jwk', vapidPair.privateKey);

  const uaPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const uaPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', uaPair.publicKey));
  const authBytes = crypto.getRandomValues(new Uint8Array(16));

  return {
    VAPID_PUBLIC_KEY: bytesToB64url(vapidPubRaw),
    VAPID_PRIVATE_KEY: vapidPrivJwk.d,
    VAPID_SUBJECT: 'mailto:support@focusbro.net',
    sub: {
      endpoint: 'https://fcm.googleapis.com/fcm/send/browser-sub-1',
      p256dh: bytesToB64url(uaPubRaw),
      auth: bytesToB64url(authBytes),
    },
  };
}

function makeEnv(extra = {}) {
  const DB = makeMigratedD1();
  return {
    DB,
    KV_CACHE: makeKV(),
    JWT_SECRET: 'test-jwt-secret-with-at-least-32-characters-0123456789',
    BUILD_SHA: 'tb4test',
    ...extra,
  };
}

function makeReq(method, urlPath, { cookie, bearer, body, origin = ORIGIN } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    if (origin) headers.Origin = origin;
  } else if (origin && method !== 'GET' && method !== 'HEAD') {
    headers.Origin = origin;
  }
  return new Request(ORIGIN + urlPath, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function createGuestSession(env) {
  const res = await worker.fetch(makeReq('POST', '/auth/guest', { body: {} }), env, CTX);
  expect(res.status).toBe(201);
  const setCookie = res.headers.get('Set-Cookie') || '';
  const cookie = setCookie.split(';')[0];
  const json = await res.json();
  return { cookie, userId: json.user_id };
}

async function registerEmailUser(env, email, password = 'correct-horse-battery') {
  const res = await worker.fetch(
    makeReq('POST', '/auth/register', { body: { email, password } }),
    env,
    CTX
  );
  expect(res.status).toBe(201);
  const cookie = (res.headers.get('Set-Cookie') || '').split(';')[0];
  const json = await res.json();
  return { cookie, userId: json.user_id, email, password };
}

async function loginEmailUser(env, email, password = 'correct-horse-battery') {
  const res = await worker.fetch(
    makeReq('POST', '/auth/login', { body: { email, password } }),
    env,
    CTX
  );
  expect(res.status).toBe(200);
  const cookie = (res.headers.get('Set-Cookie') || '').split(';')[0];
  const json = await res.json();
  return { cookie, userId: json.user_id, sessionId: json.session_id };
}

describe('0021_mobile_push_tokens migration & schema version', () => {
  it('bumps D1_SCHEMA_VERSION to 0021_mobile_push_tokens and documents reversible rollback', () => {
    expect(D1_SCHEMA_VERSION >= '0021_mobile_push_tokens').toBe(true);
    const sql = readFileSync(
      fileURLToPath(new URL('../../../migrations/0021_mobile_push_tokens.sql', import.meta.url)),
      'utf8'
    );
    expect(sql).toMatch(/^-- ROLLBACK:/m);
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS mobile_push_tokens');
    expect(sql).toContain('idx_mobile_push_tokens_user_id');
    expect(sql).toContain('session_id TEXT NOT NULL');
    expect(sql).toContain('idx_mobile_push_tokens_session_id');
  });
});

describe('FCM Web Crypto RS256 OAuth2 token minting & caching (unit)', () => {
  beforeEach(() => {
    resetFcmTokenCache();
  });

  afterEach(() => {
    resetFcmTokenCache();
    vi.restoreAllMocks();
  });

  it('mints a cryptographically valid RS256 JWT assertion, caches until 60s before expiry, and refreshes after', async () => {
    const { serviceAccount, publicKey } = await makeRsaServiceAccount('focusbro-oauth-unit');
    let clockMs = 1_700_000_000_000;
    const assertions = [];
    const mockFetch = vi.fn(async (_url, init) => {
      const params = new URLSearchParams(String(init.body));
      expect(params.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
      assertions.push(params.get('assertion'));
      return new Response(
        JSON.stringify({ access_token: `oauth-tok-${assertions.length}`, expires_in: 3600 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const tok1 = await getFcmAccessToken(serviceAccount, { fetch: mockFetch, now: () => clockMs });
    expect(tok1).toBe('oauth-tok-1');
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const [hB64, pB64, sB64] = assertions[0].split('.');
    const validSig = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      publicKey,
      b64ToBytes(sB64),
      ENC.encode(`${hB64}.${pB64}`)
    );
    expect(validSig).toBe(true);
    const claims = JSON.parse(DEC.decode(b64ToBytes(pB64)));
    expect(claims).toMatchObject({
      iss: serviceAccount.clientEmail,
      aud: 'https://oauth2.googleapis.com/token',
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
    });

    clockMs += 3539 * 1000;
    const tokCached = await getFcmAccessToken(serviceAccount, { fetch: mockFetch, now: () => clockMs });
    expect(tokCached).toBe('oauth-tok-1');
    expect(mockFetch).toHaveBeenCalledTimes(1);

    clockMs += 2 * 1000;
    const tokRefreshed = await getFcmAccessToken(serviceAccount, { fetch: mockFetch, now: () => clockMs });
    expect(tokRefreshed).toBe('oauth-tok-2');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('fails open when FCM env credentials are absent and never forwards reply tickets in data', async () => {
    expect(fcmConfigured({})).toBe(false);
    const res = await sendFcmPush({}, { token: 'a'.repeat(32), platform: 'android' }, { title: 'FocusBro', body: 'Ready?' });
    expect(res).toMatchObject({ ok: false, skipped: true, error: 'fcm_not_configured' });

    const { jsonString } = await makeRsaServiceAccount('focusbro-strip-reply');
    let sentBody = null;
    const mockFetch = vi.fn(async (url, init) => {
      if (String(url).includes('oauth2.googleapis.com')) {
        return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
      }
      sentBody = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ name: 'projects/x/messages/1' }), { status: 200 });
    });
    const okRes = await sendFcmPush(
      { FCM_SERVICE_ACCOUNT_JSON: jsonString },
      { token: 'b'.repeat(32), platform: 'android' },
      { title: 'FocusBro', body: 'Time for your check-in.', data: { url: '/me/', reply: 'secret-ticket' } },
      { fetch: mockFetch }
    );
    expect(okRes).toMatchObject({ ok: true, status: 200, gone: false, unregistered: false });
    expect(sentBody.message.data).toEqual({ url: '/me/' });
    expect(sentBody.message.data).not.toHaveProperty('reply');
  });
});

suite('Cross-device FCM mobile push routes, revocation, privacy, and cron fan-out', () => {
  beforeEach(() => {
    resetFcmTokenCache();
  });

  afterEach(() => {
    resetFcmTokenCache();
    vi.restoreAllMocks();
  });

  it('POST /api/push/device registers Android & iOS tokens bound to immutable sessions.id, caps per-user devices at 3, survives /auth/refresh without touching mobile_push_tokens, and never echoes raw token', async () => {
    expect(MAX_MOBILE_DEVICES_PER_USER).toBe(3);
    const env = makeEnv();
    const { cookie, userId } = await registerEmailUser(env, 'devices-cap@example.com');
    const secondDevice = await loginEmailUser(env, 'devices-cap@example.com');
    const androidToken = 'fcm_android_device_token_00000000000001';
    const iosToken = 'fcm_ios_apns_bridged_token_000000000002';

    const r1 = await worker.fetch(
      makeReq('POST', '/api/push/device', {
        cookie,
        body: { platform: 'android', token: `  ${androidToken}  ` },
      }),
      env,
      CTX
    );
    expect(r1.status).toBe(200);
    const body1 = await r1.text();
    expect(body1).not.toContain(androidToken);
    expect(JSON.parse(body1)).toEqual({ success: true, platform: 'android' });

    const r2 = await worker.fetch(
      makeReq('POST', '/api/push/device', {
        cookie: secondDevice.cookie,
        body: { platform: 'ios', token: iosToken },
      }),
      env,
      CTX
    );
    expect(r2.status).toBe(200);

    const sessionRow = env.DB.sqlite
      .prepare('SELECT id, token_hash FROM sessions WHERE user_id = ? AND id != ? AND is_active = 1')
      .get(userId, secondDevice.sessionId);
    const rows = env.DB.sqlite
      .prepare('SELECT user_id, token, platform, session_id FROM mobile_push_tokens ORDER BY id ASC')
      .all();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      user_id: userId,
      token: androidToken,
      platform: 'android',
      session_id: sessionRow.id,
    });
    expect(rows[1]).toMatchObject({
      user_id: userId,
      token: iosToken,
      platform: 'ios',
      session_id: secondDevice.sessionId,
    });

    // Rotating the session credential via POST /auth/refresh leaves immutable session_id intact without touching mobile_push_tokens
    const refreshRes = await worker.fetch(makeReq('POST', '/auth/refresh', { cookie }), env, CTX);
    expect(refreshRes.status).toBe(200);
    const rotatedCookie = (refreshRes.headers.get('Set-Cookie') || '').split(';')[0];
    const rotatedSession = env.DB.sqlite
      .prepare('SELECT id, token_hash FROM sessions WHERE user_id = ? AND id = ? AND is_active = 1')
      .get(userId, sessionRow.id);
    expect(rotatedSession.id).toBe(sessionRow.id);
    expect(rotatedSession.token_hash).not.toBe(sessionRow.token_hash);
    const afterRefreshSessionIds = env.DB.sqlite
      .prepare('SELECT DISTINCT session_id FROM mobile_push_tokens WHERE user_id = ? ORDER BY id ASC')
      .all(userId)
      .map((r) => r.session_id);
    expect(afterRefreshSessionIds).toEqual([sessionRow.id, secondDevice.sessionId]);

    // Cap per-user tokens at 3 devices across distinct sessions
    let latestCookie = rotatedCookie;
    for (let i = 0; i < 4; i += 1) {
      const dev = await loginEmailUser(env, 'devices-cap@example.com');
      latestCookie = dev.cookie;
      const tok = `fcm_extra_device_token_${String(i).padStart(20, '0')}`;
      const res = await worker.fetch(
        makeReq('POST', '/api/push/device', {
          cookie: dev.cookie,
          body: { platform: 'android', token: tok },
        }),
        env,
        CTX
      );
      expect(res.status).toBe(200);
    }
    const remaining = env.DB.sqlite
      .prepare('SELECT token FROM mobile_push_tokens WHERE user_id = ? ORDER BY id ASC')
      .all(userId)
      .map((r) => r.token);
    expect(remaining).toEqual([
      `fcm_extra_device_token_${String(1).padStart(20, '0')}`,
      `fcm_extra_device_token_${String(2).padStart(20, '0')}`,
      `fcm_extra_device_token_${String(3).padStart(20, '0')}`,
    ]);

    // Explicit DELETE /api/push/device removes a single token
    const latestTok = `fcm_extra_device_token_${String(3).padStart(20, '0')}`;
    const delRes = await worker.fetch(
      makeReq('DELETE', '/api/push/device', { cookie: latestCookie, body: { token: latestTok } }),
      env,
      CTX
    );
    expect(delRes.status).toBe(200);
    expect(
      env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens WHERE token = ?').get(latestTok).n
    ).toBe(0);
  });

  it('rejects unauthenticated requests with 401 and invalid platform/oversize/malformed tokens with 400 without leaking raw token', async () => {
    const env = makeEnv();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const validToken = 'fcm_valid_length_token_1234567890abcdef';

    const unauthPost = await worker.fetch(
      makeReq('POST', '/api/push/device', { body: { platform: 'android', token: validToken } }),
      env,
      CTX
    );
    expect(unauthPost.status).toBe(401);

    const unauthDel = await worker.fetch(
      makeReq('DELETE', '/api/push/device', { body: { token: validToken } }),
      env,
      CTX
    );
    expect(unauthDel.status).toBe(401);

    const { cookie } = await createGuestSession(env);
    const badPayloads = [
      { platform: 'web', token: validToken },
      { platform: 'ANDROID', token: validToken },
      { platform: '', token: validToken },
      { platform: 'android', token: 'too-short-12345' },
      { platform: 'ios', token: 'x'.repeat(4097) },
      { platform: 'android', token: 'has_whitespace_inside_token_0123456789 end' },
      { platform: 'ios', token: 'has_control_char_\u0007_inside_token_012345' },
      {},
    ];

    for (const bad of badPayloads) {
      const res = await worker.fetch(makeReq('POST', '/api/push/device', { cookie, body: bad }), env, CTX);
      expect(res.status).toBe(400);
      const txt = await res.text();
      if (typeof bad.token === 'string' && bad.token.length >= 10) {
        expect(txt).not.toContain(bad.token.slice(0, 20));
      }
    }

    expect(env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens').get().n).toBe(0);
    for (const call of errSpy.mock.calls) {
      expect(JSON.stringify(call)).not.toContain('has_whitespace_inside_token');
    }
  });

  it('checkins-cron sends ONLY a generic privacy-safe wake-up over FCM (zero commitment text, zero reply ticket) alongside E2EE Web Push, and prunes 404/UNREGISTERED tokens', async () => {
    const { jsonString: fcmJson, publicKey: rsaPub } = await makeRsaServiceAccount('focusbro-prod-test');
    const wp = await makeWebPushFixtures();
    const env = makeEnv({
      FCM_SERVICE_ACCOUNT_JSON: fcmJson,
      VAPID_PUBLIC_KEY: wp.VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY: wp.VAPID_PRIVATE_KEY,
      VAPID_SUBJECT: wp.VAPID_SUBJECT,
    });

    const { cookie, userId } = await registerEmailUser(env, 'cron-fanout@example.com');
    const secondDevice = await loginEmailUser(env, 'cron-fanout@example.com');
    const liveAndroid = 'fcm_live_android_token_11111111111111111';
    const staleIos = 'fcm_stale_ios_token_22222222222222222222';

    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', { cookie, body: { platform: 'android', token: liveAndroid } }),
        env,
        CTX
      )).status
    ).toBe(200);
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', { cookie: secondDevice.cookie, body: { platform: 'ios', token: staleIos } }),
        env,
        CTX
      )).status
    ).toBe(200);

    env.DB.sqlite
      .prepare(
        `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, is_active)
         VALUES ('ps-web-1', ?, ?, ?, ?, 1)`
      )
      .run(userId, wp.sub.endpoint, wp.sub.p256dh, wp.sub.auth);

    const now = '2026-12-08T15:00:00.000Z';
    const sensitiveTitle = 'stop panic spiraling about secret medical bill';
    env.DB.sqlite
      .prepare(
        `INSERT INTO commitments (id, user_id, title, persona, start_at, status)
         VALUES ('c-distress-1', ?, ?, 'hype', '2026-12-08T14:55:00.000Z', 'active')`
      )
      .run(userId, sensitiveTitle);
    env.DB.sqlite
      .prepare(
        `INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
         VALUES ('ck-distress-1', 'c-distress-1', ?, '2026-12-08T14:59:00.000Z', 'push', 'pending')`
      )
      .run(userId);

    const calls = { oauth: 0, webpush: 0, fcm: [] };
    let capturedAssertion = '';

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init = {}) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url === 'https://oauth2.googleapis.com/token') {
        calls.oauth += 1;
        capturedAssertion = new URLSearchParams(String(init.body)).get('assertion') || '';
        return new Response(JSON.stringify({ access_token: 'ya29.fcm-access-token', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === wp.sub.endpoint) {
        calls.webpush += 1;
        return new Response('', { status: 201 });
      }
      if (url === 'https://fcm.googleapis.com/v1/projects/focusbro-prod-test/messages:send') {
        expect(init.headers.Authorization).toBe('Bearer ya29.fcm-access-token');
        const parsed = JSON.parse(String(init.body));
        calls.fcm.push(parsed.message);
        if (parsed.message.token === staleIos) {
          return new Response(
            JSON.stringify({
              error: {
                code: 404,
                status: 'NOT_FOUND',
                details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }],
              },
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ name: 'projects/focusbro-prod-test/messages/msg-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const summary = await runDueCheckins(env, { now });
    expect(summary.sent).toBe(1);
    expect(calls.oauth).toBe(1);
    expect(calls.webpush).toBe(1);
    expect(calls.fcm).toHaveLength(2);

    const [h, p, s] = capturedAssertion.split('.');
    expect(
      await crypto.subtle.verify('RSASSA-PKCS1-v1_5', rsaPub, b64ToBytes(s), ENC.encode(`${h}.${p}`))
    ).toBe(true);

    // FCM payload MUST carry zero user commitment text and zero 72h reply bearer ticket
    const liveMsg = calls.fcm.find((m) => m.token === liveAndroid);
    expect(liveMsg.notification).toEqual({
      title: 'FocusBro',
      body: 'Time for your check-in.',
    });
    expect(scanDesignLaw(liveMsg.notification.body)).toEqual([]);
    const serializedFcm = JSON.stringify(liveMsg);
    expect(serializedFcm).not.toContain('panic');
    expect(serializedFcm).not.toContain('medical');
    expect(serializedFcm).not.toContain('c-distress-1');
    expect(serializedFcm).not.toContain('ck-distress-1');
    expect(liveMsg.data).toEqual({ type: 'checkin', url: '/me/' });
    expect(liveMsg.data).not.toHaveProperty('reply');

    // Stale 404/UNREGISTERED token pruned from D1; live token preserved
    const tokensLeft = env.DB.sqlite
      .prepare('SELECT token FROM mobile_push_tokens WHERE user_id = ?')
      .all(userId)
      .map((r) => r.token);
    expect(tokensLeft).toEqual([liveAndroid]);
  });

  it('privacy policy (/privacy.html and public/privacy.html) truthfully discloses Firebase Cloud Messaging generic wake-up alerts in lockstep', async () => {
    const env = makeEnv();
    const res = await worker.fetch(new Request(ORIGIN + '/privacy.html'), env, CTX);
    expect(res.status).toBe(200);
    const servedPrivacy = await res.text();
    const staticPrivacy = readFileSync(
      fileURLToPath(new URL('../../../public/privacy.html', import.meta.url)),
      'utf8'
    );

    for (const doc of [servedPrivacy, staticPrivacy]) {
      expect(doc).toContain('local notifications');
      expect(doc).toContain('Firebase Cloud Messaging');
      expect(doc).toContain('never includes your commitment text');
      expect(doc).not.toContain('not sent through any third-party push service');
    }

    const extractNotifications = (html) => {
      const start = html.indexOf('<h2>Notifications</h2>');
      const end = html.indexOf('<h2>Coaches</h2>');
      expect(start).toBeGreaterThan(0);
      expect(end).toBeGreaterThan(start);
      return html.slice(start, end).trim();
    };
    expect(extractNotifications(servedPrivacy)).toBe(extractNotifications(staticPrivacy));
  });

  it('P1: password reset atomically deletes all mobile_push_tokens for the user in D1', async () => {
    const { jsonString: fcmJson } = await makeRsaServiceAccount('focusbro-pwreset-test');
    const env = makeEnv({ FCM_SERVICE_ACCOUNT_JSON: fcmJson });
    const user = await registerEmailUser(env, 'resetme@example.com');
    const secondLogin = await loginEmailUser(env, 'resetme@example.com');

    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', {
          cookie: user.cookie,
          body: { platform: 'android', token: 'fcm_pwreset_device_111111111111111111' },
        }),
        env,
        CTX
      )).status
    ).toBe(200);
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', {
          cookie: secondLogin.cookie,
          body: { platform: 'ios', token: 'fcm_pwreset_device_222222222222222222' },
        }),
        env,
        CTX
      )).status
    ).toBe(200);
    expect(
      env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens WHERE user_id = ?').get(user.userId).n
    ).toBe(2);

    const resetToken = await createAuthActionToken(env, user.userId, 'password_reset', 900);
    const resetResult = await confirmPasswordReset(env, resetToken, 'brand-new-password-99', hashPassword);
    expect(resetResult).toEqual({ ok: true, userId: user.userId });

    // Table itself MUST be empty immediately after confirmPasswordReset
    expect(
      env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens WHERE user_id = ?').get(user.userId).n
    ).toBe(0);
  });

  it('P3: expired session row in sessions immediately blocks FCM delivery (active-session INNER JOIN) and runRetentionPurge sweeps orphaned mobile_push_tokens', async () => {
    const { jsonString: fcmJson } = await makeRsaServiceAccount('focusbro-expired-test');
    const env = makeEnv({ FCM_SERVICE_ACCOUNT_JSON: fcmJson });
    const { cookie, userId } = await createGuestSession(env);

    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', {
          cookie,
          body: { platform: 'android', token: 'fcm_expired_session_token_111111111111' },
        }),
        env,
        CTX
      )).status
    ).toBe(200);
    expect(
      env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens WHERE user_id = ?').get(userId).n
    ).toBe(1);

    // Expire the session in D1 (before retention purge has run)
    env.DB.sqlite
      .prepare("UPDATE sessions SET expires_at = '2026-12-08 14:00:00' WHERE user_id = ?")
      .run(userId);

    const now = '2026-12-08T15:00:00.000Z';
    env.DB.sqlite
      .prepare(
        `INSERT INTO commitments (id, user_id, title, start_at, status)
         VALUES ('c-exp-1', ?, 'journal 5 min', '2026-12-08T14:55:00.000Z', 'active')`
      )
      .run(userId);
    env.DB.sqlite
      .prepare(
        `INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
         VALUES ('ck-exp-1', 'c-exp-1', ?, '2026-12-08T14:59:00.000Z', 'push', 'pending')`
      )
      .run(userId);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('FCM must not fire for an expired session');
    });

    const summary = await runDueCheckins(env, { now });
    expect(summary.skipped).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Once past SESSION_GRACE (-1 day), runRetentionPurge deletes both the expired session and mobile_push_tokens row
    env.DB.sqlite
      .prepare("UPDATE sessions SET expires_at = datetime('now', '-3 days') WHERE user_id = ?")
      .run(userId);
    const purged = await runRetentionPurge(env);
    expect(purged.sessions).toBe(1);
    expect(purged.mobile_push_tokens).toBe(1);
    expect(env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens').get().n).toBe(0);
  });

  it('P1 + P2: /auth/logout, /auth/logout-all, and /api/account/delete purge mobile_push_tokens and still clear session cookies (200) + block FCM if post-revocation token DELETE throws', async () => {
    const { jsonString: fcmJson } = await makeRsaServiceAccount('focusbro-logout-cookie-safe');
    const env = makeEnv({ FCM_SERVICE_ACCOUNT_JSON: fcmJson });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // Multi-session user A + unrelated user B
    const userA1 = await registerEmailUser(env, 'multi@example.com');
    const userA2 = await loginEmailUser(env, 'multi@example.com');
    const userB = await createGuestSession(env);

    for (const [sess, tok] of [
      [userA1, 'fcm_logout_all_a1_token_11111111111111'],
      [userA2, 'fcm_logout_all_a2_token_22222222222222'],
      [userB, 'fcm_logout_all_b1_token_33333333333333'],
    ]) {
      expect(
        (await worker.fetch(
          makeReq('POST', '/api/push/device', { cookie: sess.cookie, body: { platform: 'android', token: tok } }),
          env,
          CTX
        )).status
      ).toBe(200);
    }
    expect(
      env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens WHERE user_id = ?').get(userA1.userId).n
    ).toBe(2);

    // If D1 fails while purging mobile_push_tokens AFTER session revocation commits, /auth/logout and /auth/logout-all
    // MUST still return 200 with Set-Cookie Max-Age=0, log a scrubbed error, and send zero FCM pushes!
    env.DB.sqlite.exec(
      "CREATE TRIGGER block_mpt_del BEFORE DELETE ON mobile_push_tokens BEGIN SELECT RAISE(ABORT, 'mpt_locked'); END;"
    );
    errSpy.mockClear();
    const blockedLogout = await worker.fetch(
      makeReq('POST', '/auth/logout', { cookie: userA2.cookie, body: {} }),
      env,
      CTX
    );
    expect(blockedLogout.status).toBe(200);
    expect(blockedLogout.headers.get('Set-Cookie')).toMatch(/__Host-focusbro_session=;.*Max-Age=0/);
    expect(errSpy).toHaveBeenCalledWith('[push] logout token purge failed:', 'Error');

    const userA3 = await loginEmailUser(env, 'multi@example.com');
    errSpy.mockClear();
    const blockedLogoutAll = await worker.fetch(
      makeReq('POST', '/auth/logout-all', { cookie: userA3.cookie, body: {} }),
      env,
      CTX
    );
    expect(blockedLogoutAll.status).toBe(200);
    expect(blockedLogoutAll.headers.get('Set-Cookie')).toMatch(/__Host-focusbro_session=;.*Max-Age=0/);
    expect(errSpy).toHaveBeenCalledWith('[push] logout token purge failed:', 'Error');

    // Even before trigger is dropped (2 orphaned rows still in mobile_push_tokens), revoked sessions block 100% of FCM delivery!
    const nowBlocked = '2026-12-08T18:30:00.000Z';
    env.DB.sqlite
      .prepare(
        `INSERT INTO commitments (id, user_id, title, start_at, status)
         VALUES ('c-lo-blk', ?, 'breathe', '2026-12-08T18:20:00.000Z', 'active')`
      )
      .run(userA1.userId);
    env.DB.sqlite
      .prepare(
        `INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
         VALUES ('ck-lo-blk', 'c-lo-blk', ?, '2026-12-08T18:25:00.000Z', 'push', 'pending')`
      )
      .run(userA1.userId);
    const noFcmSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('Revoked session must send zero FCM pushes even when token delete failed');
    });
    const blockedCron = await runDueCheckins(env, { now: nowBlocked });
    expect(blockedCron.skipped).toBe(1);
    expect(noFcmSpy).not.toHaveBeenCalled();
    noFcmSpy.mockRestore();

    env.DB.sqlite.exec('DROP TRIGGER block_mpt_del;');

    // Now with working D1, /auth/logout-all directly deletes ALL mobile_push_tokens rows for userA, leaving userB intact
    const userA4 = await loginEmailUser(env, 'multi@example.com');
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', {
          cookie: userA4.cookie,
          body: { platform: 'ios', token: 'fcm_logout_all_a4_token_44444444444444' },
        }),
        env,
        CTX
      )).status
    ).toBe(200);
    const logoutAllOk = await worker.fetch(
      makeReq('POST', '/auth/logout-all', { cookie: userA4.cookie, body: {} }),
      env,
      CTX
    );
    expect(logoutAllOk.status).toBe(200);
    // Direct table assertion: fails if /auth/logout-all omits DELETE FROM mobile_push_tokens
    expect(
      env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens WHERE user_id = ?').get(userA1.userId).n
    ).toBe(0);
    expect(
      env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens WHERE user_id = ?').get(userB.userId).n
    ).toBe(1);

    // Single-session /auth/logout and /api/account/delete also clear userB / userC tokens
    const logoutB = await worker.fetch(
      makeReq('POST', '/auth/logout', { cookie: userB.cookie, body: {} }),
      env,
      CTX
    );
    expect(logoutB.status).toBe(200);
    expect(
      env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens WHERE user_id = ?').get(userB.userId).n
    ).toBe(0);

    const userC = await createGuestSession(env);
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', {
          cookie: userC.cookie,
          body: { platform: 'ios', token: 'fcm_delete_acct_c1_token_5555555555555' },
        }),
        env,
        CTX
      )).status
    ).toBe(200);
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/account/delete', { cookie: userC.cookie, body: { confirm: 'DELETE' } }),
        env,
        CTX
      )).status
    ).toBe(200);
    expect(env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens').get().n).toBe(0);
  });

  it('P3: cron query enforces LIMIT 3 FCM devices and stays strictly inside a 50-subrequest budget with Web Push + OAuth + FCM + pruning', async () => {
    const { jsonString: fcmJson } = await makeRsaServiceAccount('focusbro-budget-test');
    const wp = await makeWebPushFixtures();
    const env = makeEnv({
      FCM_SERVICE_ACCOUNT_JSON: fcmJson,
      VAPID_PUBLIC_KEY: wp.VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY: wp.VAPID_PRIVATE_KEY,
      VAPID_SUBJECT: wp.VAPID_SUBJECT,
    });

    const user = await registerEmailUser(env, 'budget@example.com');
    // Seed 5 Web Push subscriptions + 5 active sessions & mobile_push_tokens directly in D1 to prove cron LIMIT 3
    for (let i = 0; i < 5; i += 1) {
      env.DB.sqlite
        .prepare(
          `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, is_active)
           VALUES (?, ?, ?, ?, ?, 1)`
        )
        .run(`ps-b-${i}`, user.userId, `https://fcm.googleapis.com/fcm/send/sub-${i}`, wp.sub.p256dh, wp.sub.auth);

      const sessHash = `${String(i).repeat(64)}`;
      const sessId = `sess-b-${i}`;
      env.DB.sqlite
        .prepare(
          `INSERT INTO sessions (id, user_id, token, token_hash, is_active, expires_at)
           VALUES (?, ?, '', ?, 1, datetime('now', '+10 days'))`
        )
        .run(sessId, user.userId, sessHash);
      env.DB.sqlite
        .prepare(
          `INSERT INTO mobile_push_tokens (user_id, token, platform, session_id)
           VALUES (?, ?, 'android', ?)`
        )
        .run(user.userId, `fcm_budget_token_${String(i).padStart(20, '0')}`, sessId);
    }

    const now = '2026-12-08T18:00:00.000Z';
    for (let r = 0; r < 4; r += 1) {
      env.DB.sqlite
        .prepare(
          `INSERT INTO commitments (id, user_id, title, start_at, status)
           VALUES (?, ?, 'walk 10 min', '2026-12-08T17:50:00.000Z', 'active')`
        )
        .run(`c-bud-${r}`, user.userId);
      env.DB.sqlite
        .prepare(
          `INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
           VALUES (?, ?, ?, '2026-12-08T17:55:00.000Z', 'push', 'pending')`
        )
        .run(`ck-bud-${r}`, `c-bud-${r}`, user.userId);
    }

    let fcmCalls = 0;
    let returnUnregistered = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.budget', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes('/messages:send')) {
        fcmCalls += 1;
        if (returnUnregistered) {
          return new Response(
            JSON.stringify({ error: { code: 404, status: 'NOT_FOUND', details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }] } }),
            { status: 404 }
          );
        }
        return new Response(JSON.stringify({ name: 'projects/focusbro-budget-test/messages/1' }), { status: 200 });
      }
      return new Response('', { status: 201 });
    });

    // Single check-in row with 5 active tokens in D1 sends at most 3 FCM requests (LIMIT 3)
    const singleSummary = await runDueCheckins(env, { now, limit: 1 });
    expect(singleSummary.sent).toBe(1);
    expect(fcmCalls).toBe(3);

    // Free-tier 50-subrequest budget: across remaining rows with 5 Web Push + cold OAuth + 3 FCM + stale pruning, budget.used stays <= 50
    resetFcmTokenCache();
    returnUnregistered = true;
    const budget = makeTickBudget(50);
    const budgetSummary = await runDueCheckins(env, { now, budget });
    expect(budgetSummary.sent).toBeGreaterThanOrEqual(1);
    expect(budget.used).toBeLessThanOrEqual(50);
  });

  it('fails open when FCM_SERVICE_ACCOUNT_JSON is unset without breaking Web Push delivery', async () => {
    const wp = await makeWebPushFixtures();
    const env = makeEnv({
      VAPID_PUBLIC_KEY: wp.VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY: wp.VAPID_PRIVATE_KEY,
      VAPID_SUBJECT: wp.VAPID_SUBJECT,
    });

    const { cookie, userId } = await createGuestSession(env);
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', {
          cookie,
          body: { platform: 'android', token: 'fcm_unconfigured_env_token_333333333333' },
        }),
        env,
        CTX
      )).status
    ).toBe(200);

    env.DB.sqlite
      .prepare(
        `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, is_active)
         VALUES ('ps-failopen-1', ?, ?, ?, ?, 1)`
      )
      .run(userId, wp.sub.endpoint, wp.sub.p256dh, wp.sub.auth);

    const now = '2026-12-08T17:00:00.000Z';
    env.DB.sqlite
      .prepare(
        `INSERT INTO commitments (id, user_id, title, start_at, status)
         VALUES ('c-failopen-1', ?, 'draft outline', '2026-12-08T16:55:00.000Z', 'active')`
      )
      .run(userId);
    env.DB.sqlite
      .prepare(
        `INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
         VALUES ('ck-failopen-1', 'c-failopen-1', ?, '2026-12-08T16:59:00.000Z', 'push', 'pending')`
      )
      .run(userId);

    const seenUrls = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      seenUrls.push(url);
      return new Response('', { status: 201 });
    });

    const summary = await runDueCheckins(env, { now });
    expect(summary.sent).toBe(1);
    expect(seenUrls).toEqual([wp.sub.endpoint]);
  });

  it('P1: closes cold-OAuth TOCTOU race when confirmPasswordReset runs in-flight during both runDueCheckins and runReturnNudges', async () => {
    const { jsonString: fcmJson } = await makeRsaServiceAccount('focusbro-race-test');
    const env = makeEnv({ FCM_SERVICE_ACCOUNT_JSON: fcmJson });

    // Case A: due check-in cold-OAuth race
    const userA = await registerEmailUser(env, 'race-checkin@example.com');
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', {
          cookie: userA.cookie,
          body: { platform: 'android', token: 'fcm_race_checkin_token_111111111111111' },
        }),
        env,
        CTX
      )).status
    ).toBe(200);
    const resetTokenA = await createAuthActionToken(env, userA.userId, 'password_reset', 900);

    const nowA = '2026-12-08T19:00:00.000Z';
    env.DB.sqlite
      .prepare(
        `INSERT INTO commitments (id, user_id, title, start_at, status)
         VALUES ('c-race-a', ?, 'deep work block', '2026-12-08T18:50:00.000Z', 'active')`
      )
      .run(userA.userId);
    env.DB.sqlite
      .prepare(
        `INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
         VALUES ('ck-race-a', 'c-race-a', ?, '2026-12-08T18:55:00.000Z', 'push', 'pending')`
      )
      .run(userA.userId);

    resetFcmTokenCache();
    let fcmSendsA = 0;
    let oauthHitsA = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url === 'https://oauth2.googleapis.com/token') {
        oauthHitsA += 1;
        // Password reset commits while Google OAuth HTTP exchange is in-flight!
        const resetRes = await confirmPasswordReset(env, resetTokenA, 'rotated-password-1234', hashPassword);
        expect(resetRes.ok).toBe(true);
        return new Response(JSON.stringify({ access_token: 'ya29.race-a', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes('/messages:send')) {
        fcmSendsA += 1;
        return new Response(JSON.stringify({ name: 'projects/x/messages/1' }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const summaryA = await runDueCheckins(env, { now: nowA });
    expect(oauthHitsA).toBe(1);
    expect(fcmSendsA).toBe(0);
    expect(summaryA.skipped).toBe(1);

    // Case B: return-nudge cold-OAuth race
    vi.restoreAllMocks();
    resetFcmTokenCache();
    const userB = await registerEmailUser(env, 'race-return@example.com');
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', {
          cookie: userB.cookie,
          body: { platform: 'ios', token: 'fcm_race_return_token_2222222222222222' },
        }),
        env,
        CTX
      )).status
    ).toBe(200);
    const resetTokenB = await createAuthActionToken(env, userB.userId, 'password_reset', 900);

    env.DB.sqlite
      .prepare(
        `INSERT INTO commitments (id, user_id, title, start_at, channel, timezone, status)
         VALUES ('c-race-b', ?, 'morning walk', '2026-10-01T15:00:00.000Z', 'push', 'UTC', 'active')`
      )
      .run(userB.userId);
    // Wipe recent events and leave only a dormant commitment_created event 30 days ago
    env.DB.sqlite.prepare('DELETE FROM analytics_events WHERE user_id = ?').run(userB.userId);
    env.DB.sqlite
      .prepare(
        `INSERT INTO analytics_events (user_id, event_type, created_at)
         VALUES (?, 'commitment_created', '2026-10-01 15:00:00')`
      )
      .run(userB.userId);

    let fcmSendsB = 0;
    let oauthHitsB = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url === 'https://oauth2.googleapis.com/token') {
        oauthHitsB += 1;
        const resetRes = await confirmPasswordReset(env, resetTokenB, 'rotated-password-5678', hashPassword);
        expect(resetRes.ok).toBe(true);
        return new Response(JSON.stringify({ access_token: 'ya29.race-b', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes('/messages:send')) {
        fcmSendsB += 1;
        return new Response(JSON.stringify({ name: 'projects/x/messages/2' }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const summaryB = await runReturnNudges(env, { now: '2026-12-08T15:00:00.000Z' });
    expect(oauthHitsB).toBe(1);
    expect(fcmSendsB).toBe(0);
    expect(summaryB.nudged).toBe(0);
  });

  it('P1: immutable session_id binding keeps push tokens active across /auth/refresh and /auth/exchange with zero mobile_push_tokens mutations and survives concurrent refresh during cold-reopen DELETE /api/push/device', async () => {
    const { jsonString: fcmJson } = await makeRsaServiceAccount('focusbro-immutable-sid');
    const env = makeEnv({ FCM_SERVICE_ACCOUNT_JSON: fcmJson });

    // 1. Install BEFORE UPDATE trigger on mobile_push_tokens to prove /auth/refresh and /auth/exchange perform ZERO mobile_push_tokens updates!
    const guest = await createGuestSession(env);
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', {
          cookie: guest.cookie,
          body: { platform: 'android', token: 'fcm_refresh_immutable_sid_111111111111' },
        }),
        env,
        CTX
      )).status
    ).toBe(200);

    const userEx = await registerEmailUser(env, 'exchange-immutable@example.com');
    const legacySid = 'legacy-exchange-sid-1';
    const legacyBearer = await generateToken(userEx.userId, env.JWT_SECRET, legacySid);
    await createSessionRecord(env, legacySid, userEx.userId, legacyBearer);
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', {
          bearer: legacyBearer,
          body: { platform: 'ios', token: 'fcm_exchange_immutable_sid_22222222222' },
        }),
        env,
        CTX
      )).status
    ).toBe(200);

    env.DB.sqlite.exec(
      "CREATE TRIGGER forbid_mpt_upd BEFORE UPDATE ON mobile_push_tokens BEGIN SELECT RAISE(ABORT, 'mpt_must_not_update'); END;"
    );

    const refreshRes = await worker.fetch(makeReq('POST', '/auth/refresh', { cookie: guest.cookie }), env, CTX);
    expect(refreshRes.status).toBe(200);
    const refreshedCookie = (refreshRes.headers.get('Set-Cookie') || '').split(';')[0];
    expect((await worker.fetch(makeReq('GET', '/auth/session', { cookie: refreshedCookie }), env, CTX)).status).toBe(200);

    const exchangeRes = await worker.fetch(makeReq('POST', '/auth/exchange', { bearer: legacyBearer }), env, CTX);
    expect(exchangeRes.status).toBe(200);
    const exchangedCookie = (exchangeRes.headers.get('Set-Cookie') || '').split(';')[0];
    expect((await worker.fetch(makeReq('GET', '/auth/session', { cookie: exchangedCookie }), env, CTX)).status).toBe(200);

    env.DB.sqlite.exec('DROP TRIGGER forbid_mpt_upd;');

    // Both session_id-bound tokens remain active and receive FCM pushes under their rotated credentials!
    const now = '2026-12-08T20:00:00.000Z';
    for (const [idx, uid] of [[1, guest.userId], [2, userEx.userId]]) {
      env.DB.sqlite
        .prepare(
          `INSERT INTO commitments (id, user_id, title, start_at, status)
           VALUES (?, ?, 'read chapter', '2026-12-08T19:50:00.000Z', 'active')`
        )
        .run(`c-imm-${idx}`, uid);
      env.DB.sqlite
        .prepare(
          `INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
           VALUES (?, ?, ?, '2026-12-08T19:55:00.000Z', 'push', 'pending')`
        )
        .run(`ck-imm-${idx}`, `c-imm-${idx}`, uid);
    }

    let deliveredTokens = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init = {}) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.imm', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes('/messages:send')) {
        deliveredTokens.push(JSON.parse(String(init.body)).message.token);
        return new Response(JSON.stringify({ name: 'projects/x/messages/1' }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const cronSummary = await runDueCheckins(env, { now });
    expect(cronSummary.sent).toBe(2);
    expect(deliveredTokens.sort()).toEqual([
      'fcm_exchange_immutable_sid_22222222222',
      'fcm_refresh_immutable_sid_111111111111',
    ]);
    vi.restoreAllMocks();

    // 2. Concurrent /auth/refresh rotating sessions.token_hash AFTER cold-reopen DELETE /api/push/device ({}) authenticates
    // STILL deletes the device row because sessions.id is immutable!
    const origPrepare = env.DB.prepare.bind(env.DB);
    let rotatedMidDelete = false;
    const racingDeleteEnv = {
      ...env,
      DB: {
        ...env.DB,
        prepare(sql) {
          const stmt = origPrepare(sql);
          if (!rotatedMidDelete && sql.includes('DELETE FROM mobile_push_tokens')) {
            rotatedMidDelete = true;
            const origBind = stmt.bind.bind(stmt);
            stmt.bind = (...args) => {
              const bound = origBind(...args);
              const origRun = bound.run.bind(bound);
              bound.run = async () => {
                // Concurrent /auth/refresh rotates sessions.token_hash right before DELETE SQL executes!
                const midRef = await worker.fetch(
                  makeReq('POST', '/auth/refresh', { cookie: refreshedCookie }),
                  env,
                  CTX
                );
                expect(midRef.status).toBe(200);
                return origRun();
              };
              return bound;
            };
          }
          return stmt;
        },
      },
    };

    const coldDeleteRes = await worker.fetch(
      makeReq('DELETE', '/api/push/device', { cookie: refreshedCookie, body: {} }),
      racingDeleteEnv,
      CTX
    );
    expect(coldDeleteRes.status).toBe(200);
    expect(rotatedMidDelete).toBe(true);
    expect(
      env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens WHERE user_id = ?').get(guest.userId).n
    ).toBe(0);
  });

  it('P2: ROW_MARGIN = 24 keeps worst-case 5x410 Web Push + cold OAuth + 3x404 FCM row strictly inside budget.limit', async () => {
    expect(ROW_MARGIN).toBe(24);
    const { jsonString: fcmJson } = await makeRsaServiceAccount('focusbro-worst-margin');
    const wp = await makeWebPushFixtures();
    const env = makeEnv({
      FCM_SERVICE_ACCOUNT_JSON: fcmJson,
      VAPID_PUBLIC_KEY: wp.VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY: wp.VAPID_PRIVATE_KEY,
      VAPID_SUBJECT: wp.VAPID_SUBJECT,
    });

    const user = await registerEmailUser(env, 'worst-margin@example.com');
    for (let i = 0; i < 5; i += 1) {
      env.DB.sqlite
        .prepare(
          `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, is_active)
           VALUES (?, ?, ?, ?, ?, 1)`
        )
        .run(`ps-wm-${i}`, user.userId, `https://fcm.googleapis.com/fcm/send/wm-${i}`, wp.sub.p256dh, wp.sub.auth);
    }
    for (let i = 0; i < 3; i += 1) {
      const sh = `${String(i + 1).repeat(64)}`;
      const sid = `sess-wm-${i}`;
      env.DB.sqlite
        .prepare(
          `INSERT INTO sessions (id, user_id, token, token_hash, is_active, expires_at)
           VALUES (?, ?, '', ?, 1, datetime('now', '+10 days'))`
        )
        .run(sid, user.userId, sh);
      env.DB.sqlite
        .prepare(
          `INSERT INTO mobile_push_tokens (user_id, token, platform, session_id)
           VALUES (?, ?, 'android', ?)`
        )
        .run(user.userId, `fcm_wm_token_${String(i).padStart(25, '0')}`, sid);
    }

    env.DB.sqlite
      .prepare(
        `INSERT INTO commitments (id, user_id, title, start_at, channel, timezone, status)
         VALUES ('c-wm-1', ?, 'stretch', '2026-10-01T15:00:00.000Z', 'push', 'UTC', 'active')`
      )
      .run(user.userId);
    env.DB.sqlite.prepare('DELETE FROM analytics_events WHERE user_id = ?').run(user.userId);
    env.DB.sqlite
      .prepare(
        `INSERT INTO analytics_events (user_id, event_type, created_at)
         VALUES (?, 'commitment_created', '2026-10-01 15:00:00')`
      )
      .run(user.userId);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.wm', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes('/messages:send')) {
        return new Response(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND', details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }] } }), { status: 404 });
      }
      // All 5 Web Push endpoints answer 410 Gone -> triggers 5 deactivation UPDATEs
      return new Response('', { status: 410 });
    });

    // Near-limit guard: at used = 26 on limit = 45 (19 remaining — ROW_MARGIN=16 would have started and overrun 45!), ROW_MARGIN=24 refuses to overrun
    const nearLimitBudget = makeTickBudget(45);
    nearLimitBudget.used = 26;
    const deferredByBudget = await runReturnNudges(env, { now: '2026-12-08T15:00:00.000Z', budget: nearLimitBudget });
    expect(deferredByBudget.skipped_for_budget).toBe(1);
    expect(nearLimitBudget.used).toBeLessThanOrEqual(45);

    // Full worst-case execution starting right at the ROW_MARGIN=24 threshold (used = 21 on limit = 45): finishes <= 45
    resetFcmTokenCache();
    const fitBudget = makeTickBudget(45);
    fitBudget.used = 20;
    const ranWorstCase = await runReturnNudges(env, { now: '2026-12-08T15:00:00.000Z', budget: fitBudget });
    expect(ranWorstCase.scanned).toBe(1);
    expect(fitBudget.used).toBeLessThanOrEqual(45);
  });

  it('P1: sequences FCM D1 lookup AFTER Web Push completes so revocation during Web Push fetch fires zero FCM sends in both runDueCheckins and runReturnNudges', async () => {
    const { serviceAccount, jsonString: fcmJson } = await makeRsaServiceAccount('focusbro-wp-race');
    const wp = await makeWebPushFixtures();
    const env = makeEnv({
      FCM_SERVICE_ACCOUNT_JSON: fcmJson,
      VAPID_PUBLIC_KEY: wp.VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY: wp.VAPID_PRIVATE_KEY,
      VAPID_SUBJECT: wp.VAPID_SUBJECT,
    });

    // Warm the OAuth cache first so even with warm OAuth, Web Push -> FCM sequencing is exercised!
    resetFcmTokenCache();
    await getFcmAccessToken(serviceAccount, {
      fetch: async () => new Response(JSON.stringify({ access_token: 'ya29.warm', expires_in: 3600 }), { status: 200 }),
    });

    // 1. Due check-in with BOTH Web Push subscription and FCM device token
    const userA = await registerEmailUser(env, 'wp-race-checkin@example.com');
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', {
          cookie: userA.cookie,
          body: { platform: 'android', token: 'fcm_wp_race_checkin_tok_11111111111111' },
        }),
        env,
        CTX
      )).status
    ).toBe(200);
    env.DB.sqlite
      .prepare(
        `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, is_active)
         VALUES ('ps-wpr-a', ?, ?, ?, ?, 1)`
      )
      .run(userA.userId, wp.sub.endpoint, wp.sub.p256dh, wp.sub.auth);
    const resetTokA = await createAuthActionToken(env, userA.userId, 'password_reset', 900);

    const nowA = '2026-12-08T21:00:00.000Z';
    env.DB.sqlite
      .prepare(
        `INSERT INTO commitments (id, user_id, title, start_at, status)
         VALUES ('c-wpr-a', ?, 'write summary', '2026-12-08T20:50:00.000Z', 'active')`
      )
      .run(userA.userId);
    env.DB.sqlite
      .prepare(
        `INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
         VALUES ('ck-wpr-a', 'c-wpr-a', ?, '2026-12-08T20:55:00.000Z', 'push', 'pending')`
      )
      .run(userA.userId);

    let fcmHitsA = 0;
    let wpHitsA = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url === wp.sub.endpoint) {
        wpHitsA += 1;
        // User resets password while Web Push HTTP POST is in flight!
        const r = await confirmPasswordReset(env, resetTokA, 'new-password-after-wp-1', hashPassword);
        expect(r.ok).toBe(true);
        return new Response('', { status: 201 });
      }
      if (url.includes('/messages:send')) {
        fcmHitsA += 1;
        return new Response(JSON.stringify({ name: 'projects/x/messages/1' }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const sumA = await runDueCheckins(env, { now: nowA });
    expect(wpHitsA).toBe(1);
    expect(fcmHitsA).toBe(0);
    expect(sumA.sent).toBe(1);

    // 2. Return nudge with BOTH Web Push subscription and FCM device token
    vi.restoreAllMocks();
    const userB = await registerEmailUser(env, 'wp-race-return@example.com');
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', {
          cookie: userB.cookie,
          body: { platform: 'ios', token: 'fcm_wp_race_return_tok_222222222222222' },
        }),
        env,
        CTX
      )).status
    ).toBe(200);
    const epB = 'https://fcm.googleapis.com/fcm/send/browser-sub-wpr-b';
    env.DB.sqlite
      .prepare(
        `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, is_active)
         VALUES ('ps-wpr-b', ?, ?, ?, ?, 1)`
      )
      .run(userB.userId, epB, wp.sub.p256dh, wp.sub.auth);
    const resetTokB = await createAuthActionToken(env, userB.userId, 'password_reset', 900);

    env.DB.sqlite
      .prepare(
        `INSERT INTO commitments (id, user_id, title, start_at, channel, timezone, status)
         VALUES ('c-wpr-b', ?, 'evening stretch', '2026-10-01T15:00:00.000Z', 'push', 'UTC', 'active')`
      )
      .run(userB.userId);
    env.DB.sqlite.prepare('DELETE FROM analytics_events').run();
    env.DB.sqlite
      .prepare(
        `INSERT INTO analytics_events (user_id, event_type, created_at)
         VALUES (?, 'commitment_created', '2026-10-01 15:00:00')`
      )
      .run(userB.userId);

    let fcmHitsB = 0;
    let wpHitsB = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url === epB) {
        wpHitsB += 1;
        const r = await confirmPasswordReset(env, resetTokB, 'new-password-after-wp-2', hashPassword);
        expect(r.ok).toBe(true);
        return new Response('', { status: 201 });
      }
      if (url.includes('/messages:send')) {
        fcmHitsB += 1;
        return new Response(JSON.stringify({ name: 'projects/x/messages/2' }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const sumB = await runReturnNudges(env, { now: '2026-12-08T15:00:00.000Z' });
    expect(wpHitsB).toBe(1);
    expect(fcmHitsB).toBe(0);
    expect(sumB.nudged).toBe(1);
  });

  it('P1 + P3: preserves mobile_push_tokens in D1 on both bare HTTP 404 and bare HTTP 410 without FcmError UNREGISTERED', async () => {
    const { jsonString: fcmJson } = await makeRsaServiceAccount('mistyped-project-id');
    const env = makeEnv({ FCM_SERVICE_ACCOUNT_JSON: fcmJson });
    const { cookie, userId } = await createGuestSession(env);
    const liveToken = 'fcm_project_404_must_survive_token_111111';

    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', {
          cookie,
          body: { platform: 'android', token: liveToken },
        }),
        env,
        CTX
      )).status
    ).toBe(200);

    const now = '2026-12-08T22:00:00.000Z';
    for (const [idx, statusCode, statusText] of [
      [1, 404, 'NOT_FOUND'],
      [2, 410, 'GONE'],
    ]) {
      env.DB.sqlite
        .prepare(
          `INSERT INTO commitments (id, user_id, title, start_at, status)
           VALUES (?, ?, 'plan tomorrow', '2026-12-08T21:50:00.000Z', 'active')`
        )
        .run(`c-proj-${idx}`, userId);
      env.DB.sqlite
        .prepare(
          `INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
           VALUES (?, ?, ?, '2026-12-08T21:55:00.000Z', 'push', 'pending')`
        )
        .run(`ck-proj-${idx}`, `c-proj-${idx}`, userId);

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url === 'https://oauth2.googleapis.com/token') {
          return new Response(JSON.stringify({ access_token: 'ya29.proj404', expires_in: 3600 }), { status: 200 });
        }
        if (url.includes('/messages:send')) {
          return new Response(
            JSON.stringify({ error: { code: statusCode, message: 'Upstream status without FcmError', status: statusText } }),
            { status: statusCode, headers: { 'Content-Type': 'application/json' } }
          );
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      await runDueCheckins(env, { now, limit: 1 });
      vi.restoreAllMocks();
      const countAfter = env.DB.sqlite
        .prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens WHERE user_id = ? AND token = ?')
        .get(userId, liveToken).n;
      expect(countAfter).toBe(1);
    }
  });

  it('P1: advances lookupNowISO by elapsed clockMs so a session expiring mid-flight during Web Push or cold OAuth receives zero FCM sends', async () => {
    const { jsonString: fcmJson } = await makeRsaServiceAccount('focusbro-elapsed-expiry');
    const wp = await makeWebPushFixtures();
    const env = makeEnv({
      FCM_SERVICE_ACCOUNT_JSON: fcmJson,
      VAPID_PUBLIC_KEY: wp.VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY: wp.VAPID_PRIVATE_KEY,
      VAPID_SUBJECT: wp.VAPID_SUBJECT,
    });

    // 1. Due check-in: session expires at now + 2s; Web Push takes 5s -> expired before FCM lookup!
    const userA = await registerEmailUser(env, 'elapsed-checkin@example.com');
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', {
          cookie: userA.cookie,
          body: { platform: 'android', token: 'fcm_elapsed_checkin_tok_11111111111111' },
        }),
        env,
        CTX
      )).status
    ).toBe(200);
    env.DB.sqlite
      .prepare("UPDATE sessions SET expires_at = '2026-12-08 23:00:02' WHERE user_id = ?")
      .run(userA.userId);
    env.DB.sqlite
      .prepare(
        `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, is_active)
         VALUES ('ps-el-a', ?, ?, ?, ?, 1)`
      )
      .run(userA.userId, wp.sub.endpoint, wp.sub.p256dh, wp.sub.auth);

    const baseNowA = '2026-12-08T23:00:00.000Z';
    env.DB.sqlite
      .prepare(
        `INSERT INTO commitments (id, user_id, title, start_at, status)
         VALUES ('c-el-a', ?, 'tidy desk', '2026-12-08T22:55:00.000Z', 'active')`
      )
      .run(userA.userId);
    env.DB.sqlite
      .prepare(
        `INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
         VALUES ('ck-el-a', 'c-el-a', ?, '2026-12-08T22:59:00.000Z', 'push', 'pending')`
      )
      .run(userA.userId);

    let fakeClockA = 1_000_000;
    let fcmSendsA = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url === wp.sub.endpoint) {
        fakeClockA += 5000; // +5s elapsed while Web Push is in-flight (past +2s session expiry!)
        return new Response('', { status: 201 });
      }
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.el-a', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes('/messages:send')) {
        fcmSendsA += 1;
        return new Response(JSON.stringify({ name: 'projects/x/messages/1' }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const sumA = await runDueCheckins(env, { now: baseNowA, clockMs: () => fakeClockA });
    expect(sumA.sent).toBe(1);
    expect(fcmSendsA).toBe(0);

    // 2. Return nudge: session expires at now + 2s; cold OAuth takes 5s -> expired before post-OAuth FCM lookup!
    vi.restoreAllMocks();
    resetFcmTokenCache();
    const userB = await registerEmailUser(env, 'elapsed-return@example.com');
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', {
          cookie: userB.cookie,
          body: { platform: 'ios', token: 'fcm_elapsed_return_tok_222222222222222' },
        }),
        env,
        CTX
      )).status
    ).toBe(200);
    env.DB.sqlite
      .prepare("UPDATE sessions SET expires_at = '2026-12-08 15:00:02' WHERE user_id = ?")
      .run(userB.userId);
    env.DB.sqlite
      .prepare(
        `INSERT INTO commitments (id, user_id, title, start_at, channel, timezone, status)
         VALUES ('c-el-b', ?, 'quiet walk', '2026-10-01T15:00:00.000Z', 'push', 'UTC', 'active')`
      )
      .run(userB.userId);
    env.DB.sqlite.prepare('DELETE FROM analytics_events').run();
    env.DB.sqlite
      .prepare(
        `INSERT INTO analytics_events (user_id, event_type, created_at)
         VALUES (?, 'commitment_created', '2026-10-01 15:00:00')`
      )
      .run(userB.userId);

    let fakeClockB = 2_000_000;
    let fcmSendsB = 0;
    let oauthSendsB = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url === 'https://oauth2.googleapis.com/token') {
        oauthSendsB += 1;
        fakeClockB += 5000; // +5s elapsed while cold OAuth is in-flight (past +2s session expiry!)
        return new Response(JSON.stringify({ access_token: 'ya29.el-b', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes('/messages:send')) {
        fcmSendsB += 1;
        return new Response(JSON.stringify({ name: 'projects/x/messages/2' }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const sumB = await runReturnNudges(env, {
      now: '2026-12-08T15:00:00.000Z',
      clockMs: () => fakeClockB,
    });
    expect(oauthSendsB).toBe(1);
    expect(fcmSendsB).toBe(0);
    expect(sumB.nudged).toBe(0);
  });

  it('P1 + P3: settles HTTP 2xx FCM immediately without body stall/duplicate send, bounds stalled OAuth 200 and non-2xx FCM bodies (< 200ms), and rejects > 64 KiB bodies', async () => {
    const { serviceAccount, jsonString: fcmJson } = await makeRsaServiceAccount('focusbro-stalled-body');

    // 1. Stalled HTTP 200 body on Google OAuth token endpoint MUST fail open within < 200ms
    resetFcmTokenCache();
    const stalledOauthStart = Date.now();
    await expect(
      getFcmAccessToken(serviceAccount, {
        timeoutMs: 25,
        fetch: async () => new Response(new ReadableStream({ start() { /* never closes */ } }), { status: 200 }),
      })
    ).rejects.toThrow(/fcm_timeout/);
    expect(Date.now() - stalledOauthStart).toBeLessThan(200);

    // 2. Stalled HTTP 200 body on FCM messages:send: FCM already accepted the push, so cancel body immediately and return ok:true (never requeue/duplicate!)
    let cancelCalled200 = false;
    const stalled200Start = Date.now();
    const send200Res = await sendFcmPush(
      { FCM_SERVICE_ACCOUNT_JSON: fcmJson },
      { token: 'fcm_stalled_200_device_token_111111111111', platform: 'android' },
      { title: 'FocusBro', body: 'Time for your check-in.', data: { url: '/me/' } },
      {
        accessToken: 'ya29.pre-minted',
        timeoutMs: 25,
        fetch: async () =>
          new Response(
            new ReadableStream({
              start() { /* never closes */ },
              cancel() { cancelCalled200 = true; },
            }),
            { status: 200 }
          ),
      }
    );
    expect(Date.now() - stalled200Start).toBeLessThan(200);
    expect(cancelCalled200).toBe(true);
    expect(send200Res).toEqual({ ok: true, status: 200, gone: false, unregistered: false });

    // Verify through runDueCheckins: stalled 200 FCM body marks check-in sent:1 so next cron tick does NOT send a duplicate
    const env = makeEnv({ FCM_SERVICE_ACCOUNT_JSON: fcmJson });
    const { cookie, userId } = await createGuestSession(env);
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', {
          cookie,
          body: { platform: 'android', token: 'fcm_cron_stalled_200_no_dup_token_111111' },
        }),
        env,
        CTX
      )).status
    ).toBe(200);
    const now = '2026-12-08T23:30:00.000Z';
    env.DB.sqlite
      .prepare(
        `INSERT INTO commitments (id, user_id, title, start_at, status)
         VALUES ('c-nodup', ?, 'stretch', '2026-12-08T23:20:00.000Z', 'active')`
      )
      .run(userId);
    env.DB.sqlite
      .prepare(
        `INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
         VALUES ('ck-nodup', 'c-nodup', ?, '2026-12-08T23:25:00.000Z', 'push', 'pending')`
      )
      .run(userId);

    resetFcmTokenCache();
    let fcmCronHits = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.cron', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes('/messages:send')) {
        fcmCronHits += 1;
        return new Response(new ReadableStream({ start() { /* never closes */ } }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const tick1 = await runDueCheckins(env, { now });
    expect(tick1.sent).toBe(1);
    const tick2 = await runDueCheckins(env, { now: '2026-12-08T23:31:00.000Z' });
    expect(tick2.sent).toBe(0);
    expect(fcmCronHits).toBe(1);
    vi.restoreAllMocks();

    // 3. Stalled non-2xx (404 / 500) body on FCM messages:send times out in < 200ms with ok:false, unregistered:false
    const stalled404Start = Date.now();
    const send404Res = await sendFcmPush(
      { FCM_SERVICE_ACCOUNT_JSON: fcmJson },
      { token: 'fcm_stalled_404_device_token_222222222222', platform: 'ios' },
      { title: 'FocusBro', body: 'Time for your check-in.', data: { url: '/me/' } },
      {
        accessToken: 'ya29.pre-minted',
        timeoutMs: 25,
        fetch: async () => new Response(new ReadableStream({ start() { /* never closes */ } }), { status: 404 }),
      }
    );
    expect(Date.now() - stalled404Start).toBeLessThan(200);
    expect(send404Res).toMatchObject({ ok: false, gone: false, unregistered: false, error: 'fcm_timeout' });

    // 4. P3: Oversized (> 64 KiB) response bodies are rejected by readBoundedResponseJson on both OAuth 200 and non-2xx FCM 404
    const hugePad = 'x'.repeat(70 * 1024);
    resetFcmTokenCache();
    await expect(
      getFcmAccessToken(serviceAccount, {
        fetch: async () =>
          new Response(JSON.stringify({ access_token: 'ya29.oversized', expires_in: 3600, pad: hugePad }), {
            status: 200,
          }),
      })
    ).rejects.toThrow(/fcm_oauth_missing_token/);

    const oversized404 = await sendFcmPush(
      { FCM_SERVICE_ACCOUNT_JSON: fcmJson },
      { token: 'fcm_oversized_404_device_tok_333333333333', platform: 'android' },
      { title: 'FocusBro', body: 'Time for your check-in.', data: { url: '/me/' } },
      {
        accessToken: 'ya29.pre-minted',
        fetch: async () =>
          new Response(
            JSON.stringify({
              error: {
                code: 404,
                status: 'NOT_FOUND',
                pad: hugePad,
                details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }],
              },
            }),
            { status: 404 }
          ),
      }
    );
    expect(oversized404).toMatchObject({ ok: false, status: 404, gone: false, unregistered: false });
  });

  it('P1: atomic INSERT ... SELECT ... WHERE EXISTS rejects mid-flight account deletion or session revocation with 401 and writes 0 rows', async () => {
    const env = makeEnv();
    const victim = await createGuestSession(env);
    const other = await createGuestSession(env);
    const sharedToken = 'fcm_midflight_delete_conflict_token_11111111';

    // Seed an existing row owned by another user to also test the ON CONFLICT(token) DO UPDATE branch!
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', {
          cookie: other.cookie,
          body: { platform: 'ios', token: sharedToken },
        }),
        env,
        CTX
      )).status
    ).toBe(200);

    // Intercept atomic env.DB.batch([upsertStmt, trimStmt]) right after requireUser auth already passed,
    // and delete victim's account before the batch executes!
    const origBatch = env.DB.batch.bind(env.DB);
    let batchCalledCount = 0;
    let intercepted = false;
    const racingEnv = {
      ...env,
      DB: {
        ...env.DB,
        async batch(stmts) {
          batchCalledCount += 1;
          if (!intercepted) {
            intercepted = true;
            await deleteAccount(env, victim.userId);
          }
          return origBatch(stmts);
        },
      },
    };

    // 1. Fresh token insert when account is deleted mid-request -> 401 and 0 rows for victim
    const freshRes = await worker.fetch(
      makeReq('POST', '/api/push/device', {
        cookie: victim.cookie,
        body: { platform: 'android', token: 'fcm_midflight_delete_fresh_token_222222222' },
      }),
      racingEnv,
      CTX
    );
    expect(freshRes.status).toBe(401);
    expect(batchCalledCount).toBe(1); // Proves upsert + trim execute via single atomic env.DB.batch!
    expect(
      env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens WHERE user_id = ?').get(victim.userId).n
    ).toBe(0);

    // 2. Conflict-update token when session is revoked mid-request -> 401 and existing owner untouched
    const victim2 = await createGuestSession(env);
    let conflictIntercepted = false;
    const racingConflictEnv = {
      ...env,
      DB: {
        ...env.DB,
        async batch(stmts) {
          if (!conflictIntercepted) {
            conflictIntercepted = true;
            env.DB.sqlite.prepare('DELETE FROM sessions WHERE user_id = ?').run(victim2.userId);
          }
          return origBatch(stmts);
        },
      },
    };

    const conflictRes = await worker.fetch(
      makeReq('POST', '/api/push/device', {
        cookie: victim2.cookie,
        body: { platform: 'android', token: sharedToken },
      }),
      racingConflictEnv,
      CTX
    );
    expect(conflictRes.status).toBe(401);
    expect(
      env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens WHERE user_id = ?').get(victim2.userId).n
    ).toBe(0);
    expect(
      env.DB.sqlite.prepare('SELECT user_id FROM mobile_push_tokens WHERE token = ?').get(sharedToken).user_id
    ).toBe(other.userId);
  });

  it('P1: POST /auth/logout ignores stalled request body streams (< 200ms) and bounds stalled D1 mobile_push_tokens DELETE promises with LOGOUT_PUSH_PURGE_TIMEOUT_MS', async () => {
    const env = makeEnv();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // 1. Stalled never-closing ReadableStream request body on POST /auth/logout MUST NOT be read!
    const s1 = await createGuestSession(env);
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', {
          cookie: s1.cookie,
          body: { platform: 'android', token: 'fcm_logout_stalled_body_tok_11111111111' },
        }),
        env,
        CTX
      )).status
    ).toBe(200);

    const stalledBodyReq = new Request(ORIGIN + '/auth/logout', {
      method: 'POST',
      headers: {
        Cookie: s1.cookie,
        Origin: ORIGIN,
        'Content-Type': 'application/json',
      },
      body: new ReadableStream({ start() { /* never closes */ } }),
      duplex: 'half',
    });

    const bodyStart = Date.now();
    const logoutRes1 = await worker.fetch(stalledBodyReq, env, CTX);
    expect(Date.now() - bodyStart).toBeLessThan(200);
    expect(logoutRes1.status).toBe(200);
    expect(logoutRes1.headers.get('Set-Cookie')).toMatch(/__Host-focusbro_session=;.*Max-Age=0/);
    expect(
      env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens WHERE user_id = ?').get(s1.userId).n
    ).toBe(0);

    // 2. Stalled D1 DELETE FROM mobile_push_tokens promise resolves 200 + Set-Cookie within LOGOUT_PUSH_PURGE_TIMEOUT_MS (< 200ms)
    const s2 = await createGuestSession(env);
    const origPrepare = env.DB.prepare.bind(env.DB);
    const hungDeleteEnv = {
      ...env,
      LOGOUT_PUSH_PURGE_TIMEOUT_MS: 25,
      DB: {
        ...env.DB,
        prepare(sql) {
          if (sql.includes('DELETE FROM mobile_push_tokens')) {
            return {
              bind() {
                return {
                  run: () => new Promise(() => { /* never resolves */ }),
                };
              },
            };
          }
          return origPrepare(sql);
        },
      },
    };

    errSpy.mockClear();
    const d1Start = Date.now();
    const logoutRes2 = await worker.fetch(
      makeReq('POST', '/auth/logout', { cookie: s2.cookie }),
      hungDeleteEnv,
      CTX
    );
    expect(Date.now() - d1Start).toBeLessThan(200);
    expect(logoutRes2.status).toBe(200);
    expect(logoutRes2.headers.get('Set-Cookie')).toMatch(/__Host-focusbro_session=;.*Max-Age=0/);
    expect(errSpy).toHaveBeenCalledWith('[push] logout token purge failed:', 'Error');
  });

  it('P2: rolls back the 4th device INSERT atomically when the trim DELETE fails inside env.DB.batch', async () => {
    const env = makeEnv();
    const firstDev = await registerEmailUser(env, 'batch-rollback@example.com');
    const devCookies = [firstDev.cookie];
    for (let i = 1; i < 4; i += 1) {
      devCookies.push((await loginEmailUser(env, 'batch-rollback@example.com')).cookie);
    }

    for (let i = 0; i < 3; i += 1) {
      const res = await worker.fetch(
        makeReq('POST', '/api/push/device', {
          cookie: devCookies[i],
          body: { platform: 'android', token: `fcm_batch_rollback_tok_${String(i).padStart(20, '0')}` },
        }),
        env,
        CTX
      );
      expect(res.status).toBe(200);
    }
    expect(
      env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens WHERE user_id = ?').get(firstDev.userId).n
    ).toBe(3);

    env.DB.sqlite.exec(
      "CREATE TRIGGER abort_mpt_trim BEFORE DELETE ON mobile_push_tokens BEGIN SELECT RAISE(ABORT, 'trim_aborted'); END;"
    );

    const fourthRes = await worker.fetch(
      makeReq('POST', '/api/push/device', {
        cookie: devCookies[3],
        body: { platform: 'ios', token: 'fcm_batch_rollback_4th_token_99999999999999' },
      }),
      env,
      CTX
    );
    expect(fourthRes.status).toBe(500);

    // 4th INSERT rolled back atomically with the failed trim DELETE inside DB.batch -> still 3 rows!
    const remaining = env.DB.sqlite
      .prepare('SELECT token FROM mobile_push_tokens WHERE user_id = ? ORDER BY id ASC')
      .all(firstDev.userId)
      .map((r) => r.token);
    expect(remaining).toHaveLength(3);
    expect(remaining).not.toContain('fcm_batch_rollback_4th_token_99999999999999');
  });

  it('P1: re-checks 21:00 local daytime cutoff at lookupNowISO before FCM send and attaches bounded android.ttl + apns-expiration', async () => {
    const { jsonString: fcmJson } = await makeRsaServiceAccount('focusbro-pwreset-test');
    const fcmEnv = makeEnv({ FCM_SERVICE_ACCOUNT_JSON: fcmJson });
    const { cookie, userId } = await createGuestSession(fcmEnv);

    const regRes = await worker.fetch(
      makeReq('POST', '/api/push/device', {
        cookie,
        body: { platform: 'android', token: 'fcm_night_cutoff_ttl_device_token_1234567890' },
      }),
      fcmEnv,
      CTX
    );
    expect(regRes.status).toBe(200);

    // Seed dormant user in America/New_York (EDT = UTC-4 in June), clearing fresh 2026-12 session analytics first
    fcmEnv.DB.sqlite.prepare('DELETE FROM analytics_events WHERE user_id = ?').run(userId);
    const oldActivityISO = '2026-06-01 14:00:00';
    fcmEnv.DB.sqlite
      .prepare(
        `INSERT INTO commitments (id, user_id, title, persona, start_at, timezone, status, created_at, updated_at)
         VALUES (?, ?, ?, 'ally', '2026-06-01T14:00:00.000Z', 'America/New_York', 'active', ?, ?)`
      )
      .run('cmt-night-ttl-1', userId, 'Evening wind down', oldActivityISO, oldActivityISO);
    fcmEnv.DB.sqlite
      .prepare(
        `INSERT INTO analytics_events (user_id, event_type, event_data, created_at)
         VALUES (?, 'commitment_created', '{}', ?)`
      )
      .run(userId, oldActivityISO);

    // (a) Admitted at 20:59:58 EDT (2026-06-16T00:59:58.000Z); clockMs advances +5000ms (to 21:00:03 EDT) during cold OAuth!
    resetFcmTokenCache();
    let clockNowMs = Date.parse('2026-06-16T00:59:58.000Z');
    const fcmBodiesA = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input, init = {}) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url === 'https://oauth2.googleapis.com/token') {
        clockNowMs += 5000; // Crosses 21:00:00 EDT to 21:00:03 EDT while OAuth is in-flight!
        return new Response(
          JSON.stringify({ access_token: 'ya29.night-cutoff-token', expires_in: 3600, token_type: 'Bearer' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('fcm.googleapis.com/v1/projects/') && url.endsWith('/messages:send')) {
        fcmBodiesA.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ name: 'projects/focusbro-test-proj/messages/night-a' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error('Unexpected fetch URL: ' + url);
    });

    try {
      const summaryA = await runReturnNudges(fcmEnv, {
        now: '2026-06-16T00:59:58.000Z',
        clockMs: () => clockNowMs,
      });
      // Zero FCM messages:send calls after crossing 21:00 local cutoff!
      expect(fcmBodiesA).toHaveLength(0);
      expect(summaryA.nudged).toBe(0);
      expect(summaryA.deferred).toBe(1);

      // (b) Admitted on a later daytime evening at 20:45:00 EDT (2026-06-16T24:45 -> 2026-06-17T00:45:00.000Z):
      // Exactly 900s (15m) remain until 21:00:00 EDT -> android.ttl === '900s' and matching apns-expiration!
      const admit2045ISO = '2026-06-17T00:45:00.000Z';
      const admit2045Ms = Date.parse(admit2045ISO);
      const fcmBodiesB = [];
      globalThis.fetch = vi.fn(async (input, init = {}) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url === 'https://oauth2.googleapis.com/token') {
          return new Response(
            JSON.stringify({ access_token: 'ya29.evening-ttl-token', expires_in: 3600, token_type: 'Bearer' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('fcm.googleapis.com/v1/projects/') && url.endsWith('/messages:send')) {
          fcmBodiesB.push(JSON.parse(init.body));
          return new Response(JSON.stringify({ name: 'projects/focusbro-test-proj/messages/night-b' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        throw new Error('Unexpected fetch URL: ' + url);
      });

      const summaryB = await runReturnNudges(fcmEnv, {
        now: admit2045ISO,
        clockMs: () => admit2045Ms,
      });
      expect(summaryB.nudged).toBe(1);
      expect(fcmBodiesB).toHaveLength(1);
      expect(fcmBodiesB[0].message.android).toEqual({
        priority: 'high',
        ttl: '900s',
      });
      expect(fcmBodiesB[0].message.apns).toEqual({
        headers: {
          'apns-priority': '10',
          'apns-expiration': String(Math.floor(admit2045Ms / 1000) + 900),
        },
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('P1 + P2: refreshes clock AFTER final queryMobilePushTokens D1 read (blocking post-21:00 FCM + mid-read expired sessions) and preserves deferred on SMS->Push fallback', async () => {
    const { jsonString: fcmJson } = await makeRsaServiceAccount('focusbro-postquery-clock');
    const fcmEnv = makeEnv({ FCM_SERVICE_ACCOUNT_JSON: fcmJson });
    const { cookie, userId } = await createGuestSession(fcmEnv);

    const regRes = await worker.fetch(
      makeReq('POST', '/api/push/device', {
        cookie,
        body: { platform: 'android', token: 'fcm_postquery_clock_device_token_1234567890' },
      }),
      fcmEnv,
      CTX
    );
    expect(regRes.status).toBe(200);

    fcmEnv.DB.sqlite.prepare('DELETE FROM analytics_events WHERE user_id = ?').run(userId);
    const oldActivityISO = '2026-06-01 14:00:00';
    fcmEnv.DB.sqlite
      .prepare(
        `INSERT INTO commitments (id, user_id, title, persona, start_at, local_time, channel, timezone, status, created_at, updated_at)
         VALUES (?, ?, ?, 'ally', '2026-06-01T14:00:00.000Z', '20:55', 'text', 'America/New_York', 'active', ?, ?)`
      )
      .run('cmt-postquery-1', userId, 'Evening reflection', oldActivityISO, oldActivityISO);
    fcmEnv.DB.sqlite
      .prepare(
        `INSERT INTO analytics_events (user_id, event_type, event_data, created_at)
         VALUES (?, 'commitment_created', '{}', ?)`
      )
      .run(userId, oldActivityISO);

    const origFetch = globalThis.fetch;
    try {
      // (a) runReturnNudges: OAuth finishes at 20:59:58 EDT, then final queryMobilePushTokens D1 read advances clock +5000ms (to 21:00:03 EDT)
      resetFcmTokenCache();
      let clockNowMs = Date.parse('2026-06-16T00:59:58.000Z');
      let oauthDone = false;
      let fcmCallsA = 0;

      globalThis.fetch = vi.fn(async (input) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url === 'https://oauth2.googleapis.com/token') {
          oauthDone = true; // OAuth finishes BEFORE 21:00:00 EDT!
          return new Response(
            JSON.stringify({ access_token: 'ya29.postquery-a', expires_in: 3600, token_type: 'Bearer' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('fcm.googleapis.com/v1/projects/') && url.endsWith('/messages:send')) {
          fcmCallsA += 1;
          return new Response(JSON.stringify({ name: 'projects/p/messages/1' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        throw new Error('Unexpected fetch URL: ' + url);
      });

      const origPrepare = fcmEnv.DB.prepare.bind(fcmEnv.DB);
      const makeSlowFinalReadEnv = (onFinalTokenSelect) => ({
        ...fcmEnv,
        DB: {
          ...fcmEnv.DB,
          prepare(sql) {
            const stmt = origPrepare(sql);
            if (sql.includes('FROM mobile_push_tokens m') && sql.includes('SELECT m.token')) {
              return {
                bind(...args) {
                  const bound = stmt.bind(...args);
                  return {
                    ...bound,
                    async all() {
                      const out = await bound.all();
                      onFinalTokenSelect();
                      return out;
                    },
                  };
                },
              };
            }
            return stmt;
          },
        },
      });

      const envA = makeSlowFinalReadEnv(() => {
        if (oauthDone) clockNowMs += 5000; // Crosses 21:00:00 -> 21:00:03 EDT inside the final D1 SELECT!
      });
      const summaryA = await runReturnNudges(envA, {
        now: '2026-06-16T00:59:58.000Z',
        clockMs: () => clockNowMs,
      });
      expect(oauthDone).toBe(true);
      expect(fcmCallsA).toBe(0);
      expect(summaryA.nudged).toBe(0);
      expect(summaryA.deferred).toBe(1);

      // (b) runDueCheckins SMS -> Push fallback: Pro user + verified phone + granted text consent, SMS outbound disabled -> falls back to deliverPush;
      // clock crosses 21:00:00 EDT inside final queryMobilePushTokens D1 read -> 0 FCM calls AND row is deferred ('pending' + next_attempt_at), NOT skipped!
      fcmEnv.DB.sqlite
        .prepare("UPDATE users SET phone = '+15550109999', phone_verified_at = '2026-06-01T14:00:00.000Z' WHERE id = ?")
        .run(userId);
      const proCols = fcmEnv.DB.sqlite.prepare('PRAGMA table_info(pro_purchases)').all().map((c) => c.name);
      if (proCols.includes('stripe_session_id')) {
        fcmEnv.DB.sqlite
          .prepare("INSERT INTO pro_purchases (id, user_id, stripe_session_id, status) VALUES ('pp-postq-1', ?, 'cs_test_postq_1', 'paid')")
          .run(userId);
      } else {
        fcmEnv.DB.sqlite
          .prepare("INSERT INTO pro_purchases (id, user_id, status) VALUES ('pp-postq-1', ?, 'paid')")
          .run(userId);
      }
      fcmEnv.DB.sqlite
        .prepare(
          "INSERT INTO contact_consent (id, user_id, channel, status, phone, timezone, granted_at) VALUES ('cc-postq-1', ?, 'text', 'granted', '+15550109999', 'America/New_York', '2026-06-01T14:00:00.000Z')"
        )
        .run(userId);
      fcmEnv.DB.sqlite
        .prepare(
          "INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status) VALUES ('ck-postq-sms-1', 'cmt-postquery-1', ?, '2026-06-18T00:55:00.000Z', 'text', 'pending')"
        )
        .run(userId);

      resetFcmTokenCache();
      clockNowMs = Date.parse('2026-06-18T00:59:58.000Z');
      let oauthDoneB = false;
      let fcmCallsB = 0;
      globalThis.fetch = vi.fn(async (input) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url === 'https://oauth2.googleapis.com/token') {
          oauthDoneB = true;
          return new Response(
            JSON.stringify({ access_token: 'ya29.postquery-b', expires_in: 3600, token_type: 'Bearer' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('fcm.googleapis.com/v1/projects/') && url.endsWith('/messages:send')) {
          fcmCallsB += 1;
          return new Response(JSON.stringify({ name: 'projects/p/messages/2' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        throw new Error('Unexpected fetch URL: ' + url);
      });

      const envB = makeSlowFinalReadEnv(() => {
        if (oauthDoneB) clockNowMs += 5000; // Crosses 20:59:58 -> 21:00:03 EDT inside final D1 SELECT!
      });
      const summaryB = await runDueCheckins(envB, {
        now: '2026-06-18T00:59:58.000Z',
        clockMs: () => clockNowMs,
      });
      expect(oauthDoneB).toBe(true);
      expect(fcmCallsB).toBe(0);
      expect(summaryB.deferred).toBe(1);
      expect(summaryB.skipped).toBe(0);
      const ckRow = fcmEnv.DB.sqlite
        .prepare('SELECT status, lease_until, next_attempt_at FROM commitment_checkins WHERE id = ?')
        .get('ck-postq-sms-1');
      expect(ckRow.status).toBe('pending');
      expect(ckRow.lease_until).toBeNull();
      expect(ckRow.next_attempt_at).toBe('2026-06-18T12:00:00.000Z');

      // (c) Daytime check-in where session s.expires_at passes INSIDE the final queryMobilePushTokens D1 read -> 0 FCM sends!
      fcmEnv.DB.sqlite
        .prepare("UPDATE sessions SET expires_at = '2026-06-18T18:00:01.000Z' WHERE user_id = ?")
        .run(userId);
      fcmEnv.DB.sqlite
        .prepare(
          "INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status) VALUES ('ck-postq-exp-1', 'cmt-postquery-1', ?, '2026-06-18T17:55:00.000Z', 'push', 'pending')"
        )
        .run(userId);

      clockNowMs = Date.parse('2026-06-18T18:00:00.000Z'); // 14:00:00 EDT (session valid at SELECT bind time!)
      let fcmCallsC = 0;
      globalThis.fetch = vi.fn(async (input) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url.includes('fcm.googleapis.com/v1/projects/') && url.endsWith('/messages:send')) {
          fcmCallsC += 1;
          return new Response(JSON.stringify({ name: 'projects/p/messages/3' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        throw new Error('Unexpected fetch URL: ' + url);
      });
      const envC = makeSlowFinalReadEnv(() => {
        clockNowMs += 3000; // Advances to 18:00:03.000Z (past s.expires_at = 18:00:01.000Z) inside D1 SELECT!
      });
      const summaryC = await runDueCheckins(envC, {
        now: '2026-06-18T18:00:00.000Z',
        clockMs: () => clockNowMs,
      });
      expect(fcmCallsC).toBe(0);
      expect(summaryC.sent).toBe(0);
      expect(summaryC.skipped).toBe(2);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('P1 (codex-fb-501-a): rotating an FCM token on the same session replaces the prior session-bound token, preserves other devices under the 3-device cap, and revocation leaves 0 active tokens for that session', async () => {
    const env = makeEnv();
    const devA = await registerEmailUser(env, 'rotate-cap@example.com');
    const devB = await loginEmailUser(env, 'rotate-cap@example.com');
    const devC = await loginEmailUser(env, 'rotate-cap@example.com');

    const sessA = env.DB.sqlite
      .prepare('SELECT id FROM sessions WHERE user_id = ? AND id NOT IN (?, ?) AND is_active = 1')
      .get(devA.userId, devB.sessionId, devC.sessionId).id;

    const tokA1 = 'fcm_rotate_devA_initial_token_111111111111';
    const tokB = 'fcm_rotate_devB_live_token_222222222222222';
    const tokC = 'fcm_rotate_devC_live_token_333333333333333';
    const tokA2 = 'fcm_rotate_devA_rotated_token_444444444444';

    for (const [cookie, platform, token] of [
      [devB.cookie, 'ios', tokB],
      [devC.cookie, 'android', tokC],
      [devA.cookie, 'android', tokA1],
    ]) {
      expect(
        (await worker.fetch(
          makeReq('POST', '/api/push/device', { cookie, body: { platform, token } }),
          env,
          CTX
        )).status
      ).toBe(200);
    }

    // Rotate token on Device A (same user_id + session_id) when devB is oldest and devA is newest
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', {
          cookie: devA.cookie,
          body: { platform: 'android', token: tokA2 },
        }),
        env,
        CTX
      )).status
    ).toBe(200);

    // Prior token for session A is removed; Device B (oldest!) & C live tokens are untouched under the 3-device cap
    const allTokens = env.DB.sqlite
      .prepare('SELECT token, session_id FROM mobile_push_tokens WHERE user_id = ? ORDER BY id ASC')
      .all(devA.userId);
    expect(allTokens.map((r) => r.token)).toEqual([tokB, tokC, tokA2]);
    expect(allTokens.filter((r) => r.session_id === sessA).map((r) => r.token)).toEqual([tokA2]);

    // Also verify single-session rotation (< 3 devices) does not leave a 2nd row for the same session
    const singleDev = await registerEmailUser(env, 'rotate-single@example.com');
    const singleTok1 = 'fcm_rotate_single_tok1_1111111111111111';
    const singleTok2 = 'fcm_rotate_single_tok2_2222222222222222';
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', { cookie: singleDev.cookie, body: { platform: 'ios', token: singleTok1 } }),
        env,
        CTX
      )).status
    ).toBe(200);
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', { cookie: singleDev.cookie, body: { platform: 'ios', token: singleTok2 } }),
        env,
        CTX
      )).status
    ).toBe(200);
    expect(
      env.DB.sqlite
        .prepare('SELECT token FROM mobile_push_tokens WHERE user_id = ? ORDER BY id ASC')
        .all(singleDev.userId)
        .map((r) => r.token)
    ).toEqual([singleTok2]);

    // Idempotent re-registration of tokB on session B keeps tokB intact
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', {
          cookie: devB.cookie,
          body: { platform: 'ios', token: tokB },
        }),
        env,
        CTX
      )).status
    ).toBe(200);
    expect(
      env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens WHERE token = ?').get(tokB).n
    ).toBe(1);

    // Revoking Device A's newest token leaves 0 active tokens for session A while preserving B & C
    expect(
      (await worker.fetch(
        makeReq('DELETE', '/api/push/device', {
          cookie: devA.cookie,
          body: { token: tokA2 },
        }),
        env,
        CTX
      )).status
    ).toBe(200);

    expect(
      env.DB.sqlite
        .prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens WHERE user_id = ? AND session_id = ?')
        .get(devA.userId, sessA).n
    ).toBe(0);
    expect(
      env.DB.sqlite
        .prepare('SELECT token FROM mobile_push_tokens WHERE user_id = ? ORDER BY id ASC')
        .all(devA.userId)
        .map((r) => r.token)
    ).toEqual([tokB, tokC]);
  });
});