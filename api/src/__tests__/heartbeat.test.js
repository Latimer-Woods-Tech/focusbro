import { describe, expect, it } from 'vitest';
import worker from '../index.js';

// The delivery-loop heartbeat. scheduled() stamps `cron:last_tick` in KV on every
// successful pass; /health reads it back and reports staleness so an external
// monitor can catch a silent outage (the crontab->crons bug ran dead ~5 weeks).
// These tests drive that staleness math deterministically by injecting the tick.
function makeEnv(lastTick, buildSha) {
  const stmt = {
    bind() { return stmt; },
    first: async () => ({ count: 1 }),
    all: async () => ({ results: [] }),
    run: async () => ({ success: true })
  };
  return {
    JWT_SECRET: 'test-secret',
    BUILD_SHA: buildSha,
    KV_CACHE: {
      get: async (k) => (k === 'cron:last_tick' ? lastTick : null),
      put: async () => {}
    },
    DB: { prepare: () => stmt }
  };
}
function health(lastTick, buildSha) {
  return worker.fetch(new Request('https://focusbro.net/health'), makeEnv(lastTick, buildSha), {});
}

describe('delivery-loop heartbeat (/health cron block)', () => {
  it('identifies the exact deployed build and has an explicit local fallback', async () => {
    const deployed = await (await health(null, 'abc123')).json();
    expect(deployed.build_sha).toBe('abc123');
    const local = await (await health(null)).json();
    expect(local.build_sha).toBe('development');
  });

  it('stays 200 for worker liveness whatever the cron state', async () => {
    const res = await health(null);
    expect(res.status).toBe(200);
    const b = await res.json();
    expect(b.status).toBe('ok');
    expect(b.cron).toBeTruthy();
    expect(typeof b.cron.threshold_seconds).toBe('number');
  });

  it('reads STALE when no tick has ever been recorded (never healthy-by-default)', async () => {
    const b = await (await health(null)).json();
    expect(b.cron.last_tick).toBeNull();
    expect(b.cron.age_seconds).toBeNull();
    expect(b.cron.stale).toBe(true);
  });

  it('reads healthy for a recent tick', async () => {
    const recent = new Date(Date.now() - 30 * 1000).toISOString();
    const b = await (await health(recent)).json();
    expect(b.cron.stale).toBe(false);
    expect(b.cron.age_seconds).toBeGreaterThanOrEqual(0);
    expect(b.cron.age_seconds).toBeLessThan(b.cron.threshold_seconds);
  });

  it('reads STALE for a tick older than the threshold', async () => {
    const old = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const b = await (await health(old)).json();
    expect(b.cron.stale).toBe(true);
    expect(b.cron.age_seconds).toBeGreaterThan(b.cron.threshold_seconds);
  });

  it('reads STALE for an unparseable tick value', async () => {
    const b = await (await health('not-a-date')).json();
    expect(b.cron.stale).toBe(true);
    expect(b.cron.age_seconds).toBeNull();
  });
});

describe('#471(c) — token-gated /health detail when HEALTH_DETAIL_TOKEN is configured', () => {
  const TOKEN = 'health-secret-token-0123456789abcdef';

  function makeGatedEnv({
    lastTick = new Date(Date.now() - 30 * 1000).toISOString(),
    failStreak = '0',
    schemaApplied = null,
    detailToken = TOKEN,
  } = {}) {
    const kv = new Map();
    if (lastTick !== null) kv.set('cron:last_tick', lastTick);
    if (failStreak !== null) kv.set('cron:delivery_fail_streak', failStreak);
    if (schemaApplied !== null) kv.set('cron:schema_applied', schemaApplied);
    return {
      JWT_SECRET: 'test-secret',
      BUILD_SHA: 'sha-gated-471c',
      ...(detailToken !== undefined ? { HEALTH_DETAIL_TOKEN: detailToken } : {}),
      KV_CACHE: {
        get: async (k) => (kv.has(k) ? kv.get(k) : null),
        put: async () => {},
      },
      DB: {
        prepare() {
          throw new Error('/health must never access D1');
        },
      },
    };
  }

  it('strips build_sha, schema_version, and cron for unauthenticated or wrong-token callers (200 healthy, 503 degraded)', async () => {
    const healthyEnv = makeGatedEnv();
    for (const headers of [
      {},
      { Authorization: 'Bearer wrong-token' },
      { Authorization: `Bearer ${TOKEN}-extra` },
      { Authorization: `Basic ${TOKEN}` },
      { 'x-health-token': 'wrong-token' },
    ]) {
      const res = await worker.fetch(new Request('https://focusbro.net/health', { headers }), healthyEnv, {});
      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toMatch(/\bno-store\b/);
      const body = await res.json();
      expect(body).toEqual({ status: 'ok', ok: true });
      expect(Object.keys(body)).toEqual(['status', 'ok']);
    }

    // Stale cron -> 503 minimal degraded response with zero detail leak
    const staleEnv = makeGatedEnv({ lastTick: null });
    const staleRes = await worker.fetch(new Request('https://focusbro.net/health'), staleEnv, {});
    expect(staleRes.status).toBe(503);
    expect(await staleRes.json()).toEqual({ status: 'degraded', ok: false });

    // Delivery fail streak at threshold -> 503 minimal degraded response
    const degradedEnv = makeGatedEnv({ failStreak: '3' });
    const degradedRes = await worker.fetch(
      new Request('https://focusbro.net/health', { headers: { Authorization: 'Bearer invalid' } }),
      degradedEnv,
      {},
    );
    expect(degradedRes.status).toBe(503);
    expect(await degradedRes.json()).toEqual({ status: 'degraded', ok: false });

    // Schema drift -> 503 minimal degraded response
    const driftEnv = makeGatedEnv({ schemaApplied: '0001_old.sql' });
    const driftRes = await worker.fetch(new Request('https://focusbro.net/health'), driftEnv, {});
    expect(driftRes.status).toBe(503);
    expect(await driftRes.json()).toEqual({ status: 'degraded', ok: false });
  });

  it('returns full telemetry for valid Authorization: Bearer or x-health-token (200 healthy, 503 degraded)', async () => {
    const healthyEnv = makeGatedEnv();
    for (const headers of [
      { Authorization: `Bearer ${TOKEN}` },
      { 'x-health-token': TOKEN },
    ]) {
      const res = await worker.fetch(new Request('https://focusbro.net/health', { headers }), healthyEnv, {});
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe('ok');
      expect(body.ok).toBe(true);
      expect(body.build_sha).toBe('sha-gated-471c');
      expect(typeof body.schema_version).toBe('string');
      expect(body.cron).toBeTruthy();
      expect(body.cron.stale).toBe(false);
    }

    const staleEnv = makeGatedEnv({ lastTick: null });
    const authedStale = await worker.fetch(
      new Request('https://focusbro.net/health', { headers: { Authorization: `Bearer ${TOKEN}` } }),
      staleEnv,
      {},
    );
    expect(authedStale.status).toBe(503);
    const staleBody = await authedStale.json();
    expect(staleBody.status).toBe('degraded');
    expect(staleBody.ok).toBe(false);
    expect(staleBody.build_sha).toBe('sha-gated-471c');
    expect(staleBody.cron.stale).toBe(true);
  });
});
