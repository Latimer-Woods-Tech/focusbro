// ════════════════════════════════════════════════════════════
// FOCUSBRO — WEB PUSH & MOBILE DEVICE PUSH INTAKE
// ════════════════════════════════════════════════════════════
// Mounts browser Web Push subscription routes and authenticated mobile FCM
// device token registration routes on the shared Worker router:
//
//   GET    /vapid/public-key        — browser VAPID public key
//   POST   /notifications/subscribe — upsert browser PushSubscription
//   DELETE /notifications/subscribe — soft-deactivate browser PushSubscription
//   POST   /api/push/device         — upsert Android/iOS FCM token bound to user + session
//   DELETE /api/push/device         — delete mobile FCM token(s) for user / session
// ════════════════════════════════════════════════════════════

import { isAllowedPushEndpoint } from './webpush.js';

/** Max ACTIVE browser subscriptions per user; a newer one retires the oldest (FBQ-08 R2). */
export const MAX_ACTIVE_SUBSCRIPTIONS = 5;
/** Max registered mobile FCM tokens retained per user (3 devices). */
export const MAX_MOBILE_DEVICES_PER_USER = 3;
export const MIN_DEVICE_TOKEN_LEN = 20;
export const MAX_DEVICE_TOKEN_LEN = 4096;
export const ALLOWED_MOBILE_PLATFORMS = Object.freeze(['android', 'ios']);

const MAX_KEY_LEN = 256;
const MAX_LABEL_LEN = 100;
const ENC = new TextEncoder();

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', ENC.encode(String(value)));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function parseMobileDeviceToken(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length < MIN_DEVICE_TOKEN_LEN || trimmed.length > MAX_DEVICE_TOKEN_LEN) {
    return null;
  }
  if (/[\s\u0000-\u001f\u007f-\u009f]/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * Register the Web Push and mobile FCM device intake routes on the shared router.
 *
 * @param {import('itty-router').RouterType} router  The mounted main router.
 * @param {object} ctx  Injected module-private helpers from index.js.
 * @param {(request: Request) => string|null} ctx.getAuthToken
 * @param {(token: string, jwtSecret: string, env?: object) => Promise<{sub:string, sid?:string}|null>} ctx.verifyToken
 * @param {(data: unknown, status?: number) => Response} ctx.jsonResponse
 * @param {() => string} ctx.generateUUID
 */
export function registerPushRoutes(router, ctx) {
  const { getAuthToken, verifyToken, jsonResponse, generateUUID } = ctx;

  async function requireUser(request, env) {
    const token = getAuthToken(request);
    if (!token) return { error: jsonResponse({ error: 'Unauthorized' }, 401) };
    const payload = await verifyToken(token, env.JWT_SECRET, env);
    if (!payload || !payload.sub) return { error: jsonResponse({ error: 'Invalid token' }, 401) };
    return {
      userId: payload.sub,
      sessionId: payload.sid || null,
      authToken: token,
    };
  }

  // ── GET /vapid/public-key — the browser needs this to build a subscription ──
  router.get('/vapid/public-key', async (request, env) => {
    const publicKey = env && env.VAPID_PUBLIC_KEY;
    if (!publicKey) return jsonResponse({ error: 'Push notifications not configured' }, 503);
    return jsonResponse({ public_key: publicKey }, 200);
  });

  // ── POST /notifications/subscribe — store (or refresh) a push subscription ──
  router.post('/notifications/subscribe', async (request, env) => {
    const auth = await requireUser(request, env);
    if (auth.error) return auth.error;

    let body;
    try { body = await request.json(); } catch { body = null; }
    const subscription = body && body.subscription;
    const keys = subscription && subscription.keys;
    if (!subscription || !subscription.endpoint || !keys || !keys.p256dh || !keys.auth) {
      return jsonResponse({ error: 'Invalid subscription data' }, 400);
    }
    if (!isAllowedPushEndpoint(subscription.endpoint)
        || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string'
        || keys.p256dh.length > MAX_KEY_LEN || keys.auth.length > MAX_KEY_LEN) {
      return jsonResponse({ error: 'Invalid subscription endpoint' }, 400);
    }
    const label = String((body && body.device_label) || 'Unknown Device').slice(0, MAX_LABEL_LEN);

    const id = generateUUID();
    try {
      await env.DB.prepare(
        `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, device_label, is_active)
         VALUES (?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT(endpoint) DO UPDATE SET
           user_id    = excluded.user_id,
           p256dh     = excluded.p256dh,
           auth       = excluded.auth,
           is_active  = 1,
           created_at = CURRENT_TIMESTAMP`
      ).bind(
        id,
        auth.userId,
        subscription.endpoint,
        keys.p256dh,
        keys.auth,
        label
      ).run();
      await env.DB.prepare(
        `UPDATE push_subscriptions SET is_active = 0
          WHERE user_id = ? AND is_active = 1 AND id NOT IN (
            SELECT id FROM push_subscriptions WHERE user_id = ? AND is_active = 1
             ORDER BY (endpoint = ?) DESC, created_at DESC, rowid DESC LIMIT ${MAX_ACTIVE_SUBSCRIPTIONS})`
      ).bind(auth.userId, auth.userId, subscription.endpoint).run();
    } catch {
      return jsonResponse({ error: 'Failed to save subscription' }, 500);
    }

    return jsonResponse({ success: true, subscription_id: id }, 200);
  });

  // ── DELETE /notifications/subscribe — user-initiated unsubscribe (soft) ──
  router.delete('/notifications/subscribe', async (request, env) => {
    const auth = await requireUser(request, env);
    if (auth.error) return auth.error;

    let body;
    try { body = await request.json(); } catch { body = null; }
    const endpoint = body && body.endpoint;
    if (!endpoint) return jsonResponse({ error: 'Endpoint required' }, 400);

    try {
      await env.DB.prepare(
        `UPDATE push_subscriptions SET is_active = 0 WHERE user_id = ? AND endpoint = ?`
      ).bind(auth.userId, endpoint).run();
    } catch {
      return jsonResponse({ error: 'Failed to unsubscribe' }, 500);
    }

    return jsonResponse({ success: true }, 200);
  });

  // ── POST /api/push/device — register or refresh mobile FCM token ──
  router.post('/api/push/device', async (request, env) => {
    const auth = await requireUser(request, env);
    if (auth.error) return auth.error;

    let body;
    try { body = await request.json(); } catch { body = null; }
    const platform = body && body.platform;
    if (typeof platform !== 'string' || !ALLOWED_MOBILE_PLATFORMS.includes(platform)) {
      return jsonResponse({ error: 'Invalid platform' }, 400);
    }
    const deviceToken = parseMobileDeviceToken(body && body.token);
    if (!deviceToken) {
      return jsonResponse({ error: 'Invalid device token' }, 400);
    }

    const sessionHash = await sha256Hex(auth.authToken);
    const nowISO = new Date().toISOString();

    try {
      const upsertStmt = env.DB.prepare(
        `INSERT INTO mobile_push_tokens (user_id, token, platform, session_hash, created_at, updated_at)
         SELECT ?, ?, ?, ?, datetime(?), datetime(?)
          WHERE EXISTS (
            SELECT 1
              FROM users u
              INNER JOIN sessions s ON s.user_id = u.id
             WHERE u.id = ?
               AND u.is_active = 1
               AND s.token_hash = ?
               AND s.is_active = 1
               AND s.revoked_at IS NULL
               AND (s.expires_at IS NULL OR datetime(s.expires_at) > datetime(?))
          )
         ON CONFLICT(token) DO UPDATE SET
           user_id      = excluded.user_id,
           platform     = excluded.platform,
           session_hash = excluded.session_hash,
           updated_at   = excluded.updated_at
          WHERE EXISTS (
            SELECT 1
              FROM users u
              INNER JOIN sessions s ON s.user_id = u.id
             WHERE u.id = excluded.user_id
               AND u.is_active = 1
               AND s.token_hash = excluded.session_hash
               AND s.is_active = 1
               AND s.revoked_at IS NULL
               AND (s.expires_at IS NULL OR datetime(s.expires_at) > datetime(excluded.updated_at))
          )`
      ).bind(
        auth.userId,
        deviceToken,
        platform,
        sessionHash,
        nowISO,
        nowISO,
        auth.userId,
        sessionHash,
        nowISO
      );

      const trimStmt = env.DB.prepare(
        `DELETE FROM mobile_push_tokens
          WHERE user_id = ?
            AND id NOT IN (
              SELECT id FROM mobile_push_tokens
               WHERE user_id = ?
               ORDER BY (token = ?) DESC, updated_at DESC, id DESC
               LIMIT ${MAX_MOBILE_DEVICES_PER_USER})`
      ).bind(auth.userId, auth.userId, deviceToken);

      let upsertRes;
      if (typeof env.DB.batch === 'function') {
        const batchResults = await env.DB.batch([upsertStmt, trimStmt]);
        upsertRes = Array.isArray(batchResults) ? batchResults[0] : null;
      } else {
        upsertRes = await upsertStmt.run();
        await trimStmt.run();
      }

      const changes = upsertRes && upsertRes.meta && typeof upsertRes.meta.changes === 'number'
        ? upsertRes.meta.changes
        : null;
      if (changes === 0) {
        return jsonResponse({ error: 'Invalid token' }, 401);
      }
    } catch {
      return jsonResponse({ error: 'Failed to register device' }, 500);
    }

    return jsonResponse({ success: true, platform }, 200);
  });

  // ── DELETE /api/push/device — unregister mobile FCM token or current session tokens ──
  router.delete('/api/push/device', async (request, env) => {
    const auth = await requireUser(request, env);
    if (auth.error) return auth.error;

    let body = null;
    try { body = await request.json(); } catch { body = null; }

    try {
      if (body && body.token !== undefined) {
        const deviceToken = parseMobileDeviceToken(body.token);
        if (!deviceToken) {
          return jsonResponse({ error: 'Invalid device token' }, 400);
        }
        await env.DB.prepare(
          `DELETE FROM mobile_push_tokens WHERE user_id = ? AND token = ?`
        ).bind(auth.userId, deviceToken).run();
      } else {
        const tokHash = await sha256Hex(auth.authToken);
        await env.DB.prepare(
          `DELETE FROM mobile_push_tokens WHERE user_id = ? AND session_hash = ?`
        ).bind(auth.userId, tokHash).run();
      }
    } catch {
      return jsonResponse({ error: 'Failed to remove device' }, 500);
    }

    return jsonResponse({ success: true }, 200);
  });
}
