/**
 * TB-4 (FB-MR1 wire-fcm-cross-device-push): Cross-device FCM mobile push intake,
 * RS256 Google OAuth2 bearer minting/caching, cron fan-out alongside Web Push,
 * distress-word copy safety, stale token pruning, and session/account revocation.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../index.js';
import { D1_SCHEMA_VERSION } from '../config.js';
import { runDueCheckins } from '../checkins-cron.js';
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

describe('0021_mobile_push_tokens migration & schema version', () => {
  it('bumps D1_SCHEMA_VERSION to 0021_mobile_push_tokens and documents reversible rollback', () => {
    expect(D1_SCHEMA_VERSION).toBe('0021_mobile_push_tokens');
    const sql = readFileSync(
      fileURLToPath(new URL('../../../migrations/0021_mobile_push_tokens.sql', import.meta.url)),
      'utf8'
    );
    expect(sql).toMatch(/^-- ROLLBACK:/m);
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS mobile_push_tokens');
    expect(sql).toContain('idx_mobile_push_tokens_user_id');
    expect(sql).toContain('idx_mobile_push_tokens_session_hash');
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

    // Verify RS256 signature with Web Crypto subtle.verify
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

    // Cached 1s before the (3600 - 60)s refresh boundary
    clockMs += 3539 * 1000;
    const tokCached = await getFcmAccessToken(serviceAccount, { fetch: mockFetch, now: () => clockMs });
    expect(tokCached).toBe('oauth-tok-1');
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Refreshes at/past 60s before expiry
    clockMs += 2 * 1000;
    const tokRefreshed = await getFcmAccessToken(serviceAccount, { fetch: mockFetch, now: () => clockMs });
    expect(tokRefreshed).toBe('oauth-tok-2');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('fails open when FCM env credentials are absent', async () => {
    expect(fcmConfigured({})).toBe(false);
    const res = await sendFcmPush({}, { token: 'a'.repeat(32), platform: 'android' }, { title: 'FocusBro', body: 'Ready?' });
    expect(res).toMatchObject({ ok: false, skipped: true, error: 'fcm_not_configured' });
  });
});

suite('Cross-device FCM mobile push routes, revocation, and cron fan-out', () => {
  beforeEach(() => {
    resetFcmTokenCache();
  });

  afterEach(() => {
    resetFcmTokenCache();
    vi.restoreAllMocks();
  });

  it('POST /api/push/device registers Android & iOS tokens, hashes session binding, caps per-user devices at 10, and never echoes raw token', async () => {
    const env = makeEnv();
    const { cookie, userId } = await createGuestSession(env);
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
        cookie,
        body: { platform: 'ios', token: iosToken },
      }),
      env,
      CTX
    );
    expect(r2.status).toBe(200);

    const rows = env.DB.sqlite
      .prepare('SELECT user_id, token, platform, session_hash FROM mobile_push_tokens ORDER BY id ASC')
      .all();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ user_id: userId, token: androidToken, platform: 'android' });
    expect(rows[1]).toMatchObject({ user_id: userId, token: iosToken, platform: 'ios' });
    // Session hash is a 64-hex SHA-256 digest, never the raw cookie JWT
    expect(rows[0].session_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(cookie).not.toContain(rows[0].session_hash);

    // Cap per-user tokens at 10 devices
    for (let i = 0; i < 11; i += 1) {
      const tok = `fcm_extra_device_token_${String(i).padStart(20, '0')}`;
      const res = await worker.fetch(
        makeReq('POST', '/api/push/device', { cookie, body: { platform: 'android', token: tok } }),
        env,
        CTX
      );
      expect(res.status).toBe(200);
    }
    const remaining = env.DB.sqlite
      .prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens WHERE user_id = ?')
      .get(userId);
    expect(remaining.n).toBe(10);

    // Explicit DELETE /api/push/device removes a single token
    const latestTok = `fcm_extra_device_token_${String(10).padStart(20, '0')}`;
    const delRes = await worker.fetch(
      makeReq('DELETE', '/api/push/device', { cookie, body: { token: latestTok } }),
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

    // Unauthenticated POST & DELETE -> 401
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

  it('checkins-cron delivers FCM HTTP v1 alongside Web Push, respects distress-word calm copy, and prunes 404/UNREGISTERED tokens', async () => {
    const { jsonString: fcmJson, publicKey: rsaPub } = await makeRsaServiceAccount('focusbro-prod-test');
    const wp = await makeWebPushFixtures();
    const env = makeEnv({
      FCM_SERVICE_ACCOUNT_JSON: fcmJson,
      VAPID_PUBLIC_KEY: wp.VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY: wp.VAPID_PRIVATE_KEY,
      VAPID_SUBJECT: wp.VAPID_SUBJECT,
    });

    const { cookie, userId } = await createGuestSession(env);
    const liveAndroid = 'fcm_live_android_token_11111111111111111';
    const staleIos = 'fcm_stale_ios_token_22222222222222222222';

    // Register mobile devices through the real Worker route
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', { cookie, body: { platform: 'android', token: liveAndroid } }),
        env,
        CTX
      )).status
    ).toBe(200);
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', { cookie, body: { platform: 'ios', token: staleIos } }),
        env,
        CTX
      )).status
    ).toBe(200);

    // Also register a browser Web Push subscription for the same user
    env.DB.sqlite
      .prepare(
        `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, is_active)
         VALUES ('ps-web-1', ?, ?, ?, ?, 1)`
      )
      .run(userId, wp.sub.endpoint, wp.sub.p256dh, wp.sub.auth);

    // Seed a due check-in with a distress-signaling word + hype persona to verify distress safety
    const now = '2026-12-08T15:00:00.000Z';
    env.DB.sqlite
      .prepare(
        `INSERT INTO commitments (id, user_id, title, persona, start_at, status)
         VALUES ('c-distress-1', ?, 'stop panic spiraling', 'hype', '2026-12-08T14:55:00.000Z', 'active')`
      )
      .run(userId);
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
    expect(calls.oauth).toBe(1); // OAuth token minted once and reused across both FCM sends
    expect(calls.webpush).toBe(1);
    expect(calls.fcm).toHaveLength(2);

    // Cryptographically verify RS256 assertion minted during cron execution
    const [h, p, s] = capturedAssertion.split('.');
    expect(
      await crypto.subtle.verify('RSASSA-PKCS1-v1_5', rsaPub, b64ToBytes(s), ENC.encode(`${h}.${p}`))
    ).toBe(true);

    // Distress-word safety & deep-link check on FCM payload
    const liveMsg = calls.fcm.find((m) => m.token === liveAndroid);
    expect(liveMsg.notification.title).toBe('FocusBro');
    expect(liveMsg.notification.body).not.toMatch(/crush|beast|let's gooo|hype|fire/i);
    expect(liveMsg.data).toMatchObject({
      type: 'checkin',
      commitment_id: 'c-distress-1',
      checkin_id: 'ck-distress-1',
      url: '/me/?word=c-distress-1',
    });

    // Stale 404/UNREGISTERED token pruned from D1; live token preserved
    const tokensLeft = env.DB.sqlite
      .prepare('SELECT token FROM mobile_push_tokens WHERE user_id = ?')
      .all(userId)
      .map((r) => r.token);
    expect(tokensLeft).toEqual([liveAndroid]);
  });

  it('negative (revoked-session-clears-push-token-v1): sign-out and /api/account/delete purge mobile_push_tokens so subsequent cron sends zero FCM requests', async () => {
    const { jsonString: fcmJson } = await makeRsaServiceAccount('focusbro-revoke-test');
    const env = makeEnv({ FCM_SERVICE_ACCOUNT_JSON: fcmJson });

    // Session 1 registers a mobile push token, then signs out via POST /auth/logout
    const s1 = await createGuestSession(env);
    const tok1 = 'fcm_revoked_session_token_11111111111111';
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', { cookie: s1.cookie, body: { platform: 'android', token: tok1 } }),
        env,
        CTX
      )).status
    ).toBe(200);
    expect(
      env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens WHERE user_id = ?').get(s1.userId).n
    ).toBe(1);

    const logoutRes = await worker.fetch(makeReq('POST', '/auth/logout', { cookie: s1.cookie, body: {} }), env, CTX);
    expect(logoutRes.status).toBe(200);
    expect(
      env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens WHERE user_id = ?').get(s1.userId).n
    ).toBe(0);

    // Session 2 registers a mobile push token, then deletes account via POST /api/account/delete
    const s2 = await createGuestSession(env);
    const tok2 = 'fcm_deleted_account_token_22222222222222';
    expect(
      (await worker.fetch(
        makeReq('POST', '/api/push/device', { cookie: s2.cookie, body: { platform: 'ios', token: tok2 } }),
        env,
        CTX
      )).status
    ).toBe(200);
    const delAcctRes = await worker.fetch(
      makeReq('POST', '/api/account/delete', { cookie: s2.cookie, body: { confirm: 'DELETE' } }),
      env,
      CTX
    );
    expect(delAcctRes.status).toBe(200);
    expect(env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM mobile_push_tokens').get().n).toBe(0);

    // Seed a due check-in for s1 (signed out) and confirm cron makes ZERO FCM/OAuth requests
    const now = '2026-12-08T16:00:00.000Z';
    env.DB.sqlite
      .prepare(
        `INSERT INTO commitments (id, user_id, title, start_at, status)
         VALUES ('c-after-logout', ?, 'read 10 pages', '2026-12-08T15:55:00.000Z', 'active')`
      )
      .run(s1.userId);
    env.DB.sqlite
      .prepare(
        `INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
         VALUES ('ck-after-logout', 'c-after-logout', ?, '2026-12-08T15:59:00.000Z', 'push', 'pending')`
      )
      .run(s1.userId);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('fetch should not be called after session revocation');
    });

    const summary = await runDueCheckins(env, { now });
    expect(summary.skipped).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fails open when FCM_SERVICE_ACCOUNT_JSON is unset without breaking Web Push delivery', async () => {
    const wp = await makeWebPushFixtures();
    const env = makeEnv({
      VAPID_PUBLIC_KEY: wp.VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY: wp.VAPID_PRIVATE_KEY,
      VAPID_SUBJECT: wp.VAPID_SUBJECT,
      // Intentionally omit FCM_SERVICE_ACCOUNT_JSON and FCM_* bindings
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
});
