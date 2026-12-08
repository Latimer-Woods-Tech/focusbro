// ════════════════════════════════════════════════════════════
// FOCUSBRO — FIREBASE CLOUD MESSAGING HTTP v1 SENDER (TB-4)
// ════════════════════════════════════════════════════════════
// Cross-device native push delivery for Android and iOS devices registered via
// POST /api/push/device. Uses Web Crypto (RSASSA-PKCS1-v1_5 SHA-256) to mint
// short-lived Google OAuth2 bearer assertions and caches the exchanged access
// token in-isolate until 60 seconds before expiry.
//
// Fail-open when unconfigured: when FCM credentials are absent from env, all
// helpers report unconfigured without throwing so Web Push, local notifications,
// and SMS gates continue unaffected.
// ════════════════════════════════════════════════════════════

import { b64ToBytes, bytesToB64url, PUSH_TIMEOUT_MS } from './webpush.js';

const ENC = new TextEncoder();
const DEC = new TextDecoder();
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const PROJECT_ID_RE = /^[a-zA-Z0-9-]+$/;
const MAX_CACHE_ENTRIES = 8;
export const MAX_FCM_RESPONSE_BYTES = 64 * 1024;

/** In-isolate OAuth2 token cache keyed by projectId:clientEmail. */
const tokenCache = new Map();
/** Coalesces concurrent cold-cache OAuth2 mints per projectId:clientEmail. */
const inflightCache = new Map();

/** Clear cached OAuth2 access tokens (exposed for deterministic tests). */
export function resetFcmTokenCache() {
  tokenCache.clear();
  inflightCache.clear();
}

/**
 * Resolve Google service-account credentials from Worker env bindings.
 * Supports either `env.FCM_SERVICE_ACCOUNT_JSON` or discrete
 * `env.FCM_PROJECT_ID` + `env.FCM_CLIENT_EMAIL` + `env.FCM_PRIVATE_KEY`.
 *
 * @param {object} env
 * @returns {{projectId: string, clientEmail: string, privateKey: string}|null}
 */
export function resolveFcmServiceAccount(env) {
  if (!env || typeof env !== 'object') return null;

  let projectId = '';
  let clientEmail = '';
  let privateKey = '';

  if (typeof env.FCM_SERVICE_ACCOUNT_JSON === 'string' && env.FCM_SERVICE_ACCOUNT_JSON.trim()) {
    try {
      const parsed = JSON.parse(env.FCM_SERVICE_ACCOUNT_JSON);
      projectId = typeof parsed?.project_id === 'string' ? parsed.project_id.trim() : '';
      clientEmail = typeof parsed?.client_email === 'string' ? parsed.client_email.trim() : '';
      privateKey = typeof parsed?.private_key === 'string' ? parsed.private_key : '';
    } catch {
      return null;
    }
  } else if (
    typeof env.FCM_PROJECT_ID === 'string' &&
    typeof env.FCM_CLIENT_EMAIL === 'string' &&
    typeof env.FCM_PRIVATE_KEY === 'string'
  ) {
    projectId = env.FCM_PROJECT_ID.trim();
    clientEmail = env.FCM_CLIENT_EMAIL.trim();
    privateKey = env.FCM_PRIVATE_KEY;
  }

  if (!projectId || !clientEmail || !privateKey.trim()) return null;
  if (!PROJECT_ID_RE.test(projectId)) return null;

  return {
    projectId,
    clientEmail,
    privateKey: privateKey.replace(/\\n/g, '\n'),
  };
}

/** True when valid FCM service-account credentials are present in env. */
export function fcmConfigured(env) {
  return Boolean(resolveFcmServiceAccount(env));
}

/** Return cached unexpired OAuth2 access token synchronously, or null if cold/expired. */
export function peekFcmAccessToken(env, opts = {}) {
  const account = resolveFcmServiceAccount(env);
  if (!account) return null;
  const nowFn = opts.now || Date.now;
  const cacheKey = `${account.projectId}:${account.clientEmail}`;
  const hit = tokenCache.get(cacheKey);
  return hit && nowFn() < hit.expiresAtMs ? hit.token : null;
}

/** Ensure a valid OAuth2 access token is minted and cached for env before D1 token reads. */
export async function ensureFcmAccessToken(env, opts = {}) {
  const account = resolveFcmServiceAccount(env);
  if (!account) return { ok: false, skipped: true, error: 'fcm_not_configured' };
  try {
    const accessToken = await getFcmAccessToken(account, opts);
    return { ok: true, accessToken };
  } catch (err) {
    return { ok: false, error: (err && err.message) || 'fcm_oauth_error' };
  }
}

function pemToPkcs8Bytes(pem) {
  const stripped = pem
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  return b64ToBytes(stripped);
}

async function readBoundedResponseJson(res) {
  if (!res) return null;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength) {
          total += value.byteLength;
          if (total > MAX_FCM_RESPONSE_BYTES) {
            await reader.cancel().catch(() => {});
            return null;
          }
          chunks.push(value);
        }
      }
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
    if (total === 0) return null;
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    try {
      return JSON.parse(DEC.decode(merged));
    } catch {
      return null;
    }
  }
  if (typeof res.text === 'function') {
    const txt = await res.text().catch(() => '');
    if (!txt || txt.length > MAX_FCM_RESPONSE_BYTES) return null;
    try { return JSON.parse(txt); } catch { return null; }
  }
  if (typeof res.json === 'function') {
    return await res.json().catch(() => null);
  }
  return null;
}

function cancelResponseBody(body) {
  if (!body || typeof body.cancel !== 'function') return;
  try {
    const p = body.cancel();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch { /* ignore */ }
}

async function fetchJsonWithTimeout(fetchFn, url, init, timeoutMs, { skipBodyOnOk = false } = {}) {
  let timer;
  let activeBody = null;
  const ctl = new AbortController();
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      ctl.abort();
      cancelResponseBody(activeBody);
      resolve({ ok: false, status: 0, json: null, _netErr: 'fcm_timeout' });
    }, timeoutMs);
  });
  const work = (async () => {
    try {
      const res = await fetchFn(url, { ...init, signal: ctl.signal });
      activeBody = res && res.body;
      if (skipBodyOnOk && res && res.ok) {
        clearTimeout(timer);
        cancelResponseBody(activeBody);
        return {
          ok: true,
          status: res.status || 200,
          json: null,
          _netErr: undefined,
        };
      }
      const json = await readBoundedResponseJson(res);
      return {
        ok: Boolean(res && res.ok),
        status: (res && res.status) || 0,
        json,
        _netErr: res && res._netErr,
      };
    } catch (e) {
      return {
        ok: false,
        status: 0,
        json: null,
        _netErr: ctl.signal.aborted ? 'fcm_timeout' : ((e && e.message) || 'fcm_network_error'),
      };
    }
  })();
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Mint (or return cached) Google OAuth2 bearer token for FCM HTTP v1.
 * Cached in-isolate until 60 seconds before expiry.
 *
 * @param {{projectId: string, clientEmail: string, privateKey: string}} serviceAccount
 * @param {object} [opts]
 * @returns {Promise<string>}
 */
export async function getFcmAccessToken(serviceAccount, opts = {}) {
  const nowFn = opts.now || Date.now;
  const cacheKey = `${serviceAccount.projectId}:${serviceAccount.clientEmail}`;

  const hit = tokenCache.get(cacheKey);
  if (hit && nowFn() < hit.expiresAtMs) {
    return hit.token;
  }

  const pending = inflightCache.get(cacheKey);
  if (pending) return pending;

  const mintPromise = mintFcmAccessToken(serviceAccount, cacheKey, opts).finally(() => {
    inflightCache.delete(cacheKey);
  });
  inflightCache.set(cacheKey, mintPromise);
  return mintPromise;
}

async function mintFcmAccessToken(serviceAccount, cacheKey, opts) {
  const nowFn = opts.now || Date.now;
  const fetchFn = opts.fetch || fetch;
  const timeoutMs = opts.timeoutMs || PUSH_TIMEOUT_MS;

  const issuedAt = Math.floor(nowFn() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const claims = {
    iss: serviceAccount.clientEmail,
    scope: FCM_SCOPE,
    aud: GOOGLE_TOKEN_URL,
    iat: issuedAt,
    exp: issuedAt + 3600,
  };
  const signingInput = `${bytesToB64url(ENC.encode(JSON.stringify(header)))}.${bytesToB64url(ENC.encode(JSON.stringify(claims)))}`;

  const signingKey = await crypto.subtle.importKey(
    'pkcs8',
    pemToPkcs8Bytes(serviceAccount.privateKey),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    signingKey,
    ENC.encode(signingInput)
  );
  const assertion = `${signingInput}.${bytesToB64url(new Uint8Array(sigBuf))}`;

  if (typeof opts.onSubrequest === 'function') opts.onSubrequest();
  const res = await fetchJsonWithTimeout(
    fetchFn,
    GOOGLE_TOKEN_URL,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${assertion}`,
    },
    timeoutMs
  );

  if (!res.ok) {
    throw new Error(res._netErr || `fcm_oauth_status_${res.status || 0}`);
  }

  const json = res.json;
  if (!json || typeof json.access_token !== 'string' || !json.access_token) {
    throw new Error('fcm_oauth_missing_token');
  }

  const expiresIn = Number(json.expires_in) > 0 ? Number(json.expires_in) : 3600;
  const expiresAtMs = nowFn() + Math.max(0, expiresIn - 60) * 1000;
  if (!tokenCache.has(cacheKey) && tokenCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = tokenCache.keys().next().value;
    if (oldestKey !== undefined) tokenCache.delete(oldestKey);
  }
  tokenCache.set(cacheKey, { token: json.access_token, expiresAtMs });
  return json.access_token;
}

/**
 * Send one FCM HTTP v1 notification message to a registered mobile device token.
 *
 * @param {object} env
 * @param {{token: string, platform?: string}|string} device
 * @param {{title?: string, body?: string, tag?: string, data?: Record<string, unknown>}} payload
 * @param {object} [opts]
 * @returns {Promise<{ok: boolean, status: number, gone?: boolean, skipped?: boolean, name?: string, error?: string}>}
 */
export const DEFAULT_FCM_TTL_SECONDS = 3600;

/**
 * Build an FCM HTTP v1 message envelope with bounded Android TTL and APNs expiration.
 *
 * @param {string} deviceToken
 * @param {{title?: string, body?: string, tag?: string, data?: Record<string, unknown>}} payload
 * @param {{ttlSeconds?: number, nowMs?: number, now?: () => number}} [opts]
 */
export function buildFcmV1Message(deviceToken, payload, opts = {}) {
  const stringData = {};
  if (payload && payload.data && typeof payload.data === 'object') {
    for (const [k, v] of Object.entries(payload.data)) {
      if (k === 'reply') continue;
      if (v !== undefined && v !== null) stringData[k] = String(v);
    }
  }
  if (payload && payload.tag && stringData.tag === undefined) {
    stringData.tag = String(payload.tag);
  }

  const rawTtl = opts.ttlSeconds !== undefined ? Number(opts.ttlSeconds) : DEFAULT_FCM_TTL_SECONDS;
  const ttlSeconds = Number.isFinite(rawTtl) && rawTtl >= 0 ? Math.floor(rawTtl) : DEFAULT_FCM_TTL_SECONDS;
  const rawNowMs = opts.nowMs !== undefined
    ? Number(opts.nowMs)
    : (typeof opts.now === 'function' ? Number(opts.now()) : Date.now());
  const nowMs = Number.isFinite(rawNowMs) ? rawNowMs : Date.now();

  return {
    token: deviceToken,
    notification: {
      title: String((payload && payload.title) || 'FocusBro'),
      body: String((payload && payload.body) || ''),
    },
    data: stringData,
    android: {
      priority: 'high',
      ttl: `${ttlSeconds}s`,
    },
    apns: {
      headers: {
        'apns-priority': '10',
        'apns-expiration': String(Math.floor(nowMs / 1000) + ttlSeconds),
      },
    },
  };
}

export async function sendFcmPush(env, device, payload, opts = {}) {
  const account = resolveFcmServiceAccount(env);
  if (!account) {
    return { ok: false, skipped: true, status: 0, gone: false, error: 'fcm_not_configured' };
  }

  const deviceToken = typeof device === 'string' ? device : (device && device.token);
  if (typeof deviceToken !== 'string' || !deviceToken) {
    return { ok: false, status: 0, gone: false, error: 'invalid_device_token' };
  }

  const fetchFn = opts.fetch || fetch;
  const timeoutMs = opts.timeoutMs || PUSH_TIMEOUT_MS;

  try {
    const accessToken = (typeof opts.accessToken === 'string' && opts.accessToken)
      ? opts.accessToken
      : await getFcmAccessToken(account, opts);
    const message = buildFcmV1Message(deviceToken, payload, opts);

    if (typeof opts.onSubrequest === 'function') opts.onSubrequest();
    const url = `https://fcm.googleapis.com/v1/projects/${account.projectId}/messages:send`;
    const res = await fetchJsonWithTimeout(
      fetchFn,
      url,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ message }),
      },
      timeoutMs,
      { skipBodyOnOk: true }
    );

    if (res.ok) {
      return {
        ok: true,
        status: res.status || 200,
        gone: false,
        unregistered: false,
      };
    }

    const errJson = res.json;
    const details = Array.isArray(errJson?.error?.details) ? errJson.error.details : [];
    const unregistered = details.some(
      (d) =>
        d &&
        typeof d['@type'] === 'string' &&
        (d['@type'] === 'type.googleapis.com/google.firebase.fcm.v1.FcmError' || d['@type'].endsWith('/FcmError')) &&
        d.errorCode === 'UNREGISTERED'
    );

    return {
      ok: false,
      status: res.status || 0,
      gone: unregistered,
      unregistered,
      error: unregistered ? 'fcm_unregistered' : (res._netErr || `fcm_status_${res.status || 0}`),
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      gone: false,
      unregistered: false,
      error: (err && err.message) || 'fcm_send_error',
    };
  }
}
