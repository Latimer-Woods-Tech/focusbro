/**
 * iPhone 6s device pass 2027-01-02: after a deploy the Capacitor app kept the OLD
 * layout (shell cached 300s by WKWebView, no reload on a new build).
 * (a) shell is revalidated, (b) shell carries its build, (c) a warm page reloads
 * itself when /health reports a different build.
 */
import vm from 'node:vm';
import { describe, it, expect } from 'vitest';
import worker from '../index.js';
import servedHtml from '../html.js';

const SHA = 'abc12345def67890abc12345def67890abc12345';
const env = { BUILD_SHA: SHA };

async function get(path, e = env) {
  return worker.fetch(new Request('https://focusbro.net' + path), e, { waitUntil() {}, passThroughOnException() {} });
}

describe('shell revalidation and build stamp', () => {
  for (const path of ['/', '/index.html']) {
    it(`GET ${path} is revalidated, not cached for minutes`, async () => {
      const res = await get(path);
      expect(res.status).toBe(200);
      const cc = res.headers.get('Cache-Control') || '';
      expect(cc).toMatch(/no-cache|no-store|max-age=0/);
      expect(cc).not.toMatch(/max-age=[1-9]/);
    });
    it(`GET ${path} carries data-build of the deployed sha`, async () => {
      expect(await (await get(path)).text()).toContain('data-build="abc12345"');
    });
  }
  it('no BUILD_SHA stamps dev, never a stale sha', async () => {
    expect(await (await get('/', {})).text()).toContain('data-build="dev"');
  });
});

function mkStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); } };
}

function loadChecker({ build, health, fetchImpl, start = 1_000_000, storage }) {
  const listeners = {};
  let reloads = 0, fetches = 0, now = start;
  const doc = {
    visibilityState: 'visible',
    documentElement: { getAttribute: (k) => (k === 'data-build' ? build : null) },
    addEventListener: (t, fn) => { listeners[t] = fn; },
  };
  const ctx = {
    document: doc,
    sessionStorage: storage || mkStorage(),
    location: { reload: () => { reloads++; } },
    Date: { now: () => now },
    fetch: (url, opts) => {
      fetches++;
      ctx.lastFetch = { url, opts };
      if (fetchImpl) return fetchImpl();
      return Promise.resolve({ ok: true, json: () => Promise.resolve(health) });
    },
  };
  ctx.window = ctx;
  const m = servedHtml.match(/<script id="build-check">([\s\S]*?)<\/script>/);
  expect(m, 'build-check script present in shell').toBeTruthy();
  vm.runInNewContext(m[1], ctx);
  const fire = async () => { listeners.visibilitychange(); await new Promise((r) => setTimeout(r, 0)); };
  return { fire, ctx, doc, stats: () => ({ reloads, fetches }), advance: (ms) => { now += ms; } };
}

describe('build-check on visibilitychange', () => {
  it('reloads when /health build differs, fetching with no-store', async () => {
    const c = loadChecker({ build: 'abc12345', health: { build: 'ffff0000' } });
    await c.fire();
    expect(c.stats().reloads).toBe(1);
    expect(c.ctx.lastFetch.url).toBe('/build-id');
    expect(c.ctx.lastFetch.opts.cache).toBe('no-store');
  });
  it('does not reload when build matches', async () => {
    const c = loadChecker({ build: 'abc12345', health: { build: 'abc12345' } });
    await c.fire();
    expect(c.stats().reloads).toBe(0);
    expect(c.stats().fetches).toBe(1);
  });
  it('does not reload when fetch rejects (offline)', async () => {
    const c = loadChecker({ build: 'abc12345', fetchImpl: () => Promise.reject(new Error('offline')) });
    await c.fire();
    expect(c.stats().reloads).toBe(0);
  });
  it('does not reload when /build-id is not ok or reports dev', async () => {
    const bad = loadChecker({ build: 'abc12345', fetchImpl: () => Promise.resolve({ ok: false, json: () => Promise.resolve({ build: 'ffff0000' }) }) });
    await bad.fire();
    const dev = loadChecker({ build: 'abc12345', health: { build: 'dev' } });
    await dev.fire();
    expect(bad.stats().reloads + dev.stats().reloads).toBe(0);
  });
  it('does nothing when data-build is missing or dev', async () => {
    for (const build of [null, '', 'dev']) {
      const c = loadChecker({ build, health: { build: 'ffff0000' } });
      await c.fire();
      expect(c.stats()).toEqual({ reloads: 0, fetches: 0 });
    }
  });
  it('throttles to one check per 30s', async () => {
    const c = loadChecker({ build: 'abc12345', health: { build: 'abc12345' } });
    await c.fire();
    await c.fire();
    expect(c.stats().fetches).toBe(1);
    c.advance(30_001);
    await c.fire();
    expect(c.stats().fetches).toBe(2);
  });
  it('ignores visibilitychange to hidden', async () => {
    const c = loadChecker({ build: 'abc12345', health: { build: 'ffff0000' } });
    c.doc.visibilityState = 'hidden';
    await c.fire();
    expect(c.stats().fetches).toBe(0);
  });
});

describe('one reload per target build', () => {
  it('after a reload toward X, a later check still seeing X mismatched does not reload', async () => {
    const storage = mkStorage();
    const first = loadChecker({ build: 'abc12345', health: { build: 'ffff0000' }, storage });
    await first.fire();
    expect(first.stats().reloads).toBe(1);
    // the page "reloaded" but the stamp is still stale (permanent mismatch): new page, same session
    const second = loadChecker({ build: 'abc12345', health: { build: 'ffff0000' }, storage });
    await second.fire();
    expect(second.stats().fetches).toBe(1);
    expect(second.stats().reloads).toBe(0);
  });
  it('a newer build Y after X still reloads once', async () => {
    const storage = mkStorage();
    await loadChecker({ build: 'abc12345', health: { build: 'ffff0000' }, storage }).fire();
    const c = loadChecker({ build: 'abc12345', health: { build: 'eeee1111' }, storage });
    await c.fire();
    expect(c.stats().reloads).toBe(1);
  });
  it('does not reload if sessionStorage throws (cannot prove no loop)', async () => {
    const bad = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
    const c = loadChecker({ build: 'abc12345', health: { build: 'ffff0000' }, storage: bad });
    await c.fire();
    expect(c.stats().reloads).toBe(0);
  });
});

describe('GET /build-id', () => {
  it('returns sha8, no-store, even when HEALTH_DETAIL_TOKEN is set', async () => {
    const res = await get('/build-id', { BUILD_SHA: SHA, HEALTH_DETAIL_TOKEN: 'secret-token-value' });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toMatch(/no-store/);
    expect(await res.json()).toEqual({ build: 'abc12345' });
  });
  it('returns dev without a usable BUILD_SHA', async () => {
    expect(await (await get('/build-id', {})).json()).toEqual({ build: 'dev' });
  });
});
