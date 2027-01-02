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

function loadChecker({ build, health, fetchImpl, start = 1_000_000 }) {
  const listeners = {};
  let reloads = 0, fetches = 0, now = start;
  const doc = {
    visibilityState: 'visible',
    documentElement: { getAttribute: (k) => (k === 'data-build' ? build : null) },
    addEventListener: (t, fn) => { listeners[t] = fn; },
  };
  const ctx = {
    document: doc,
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
    const c = loadChecker({ build: 'abc12345', health: { build_sha: 'ffff0000aaaa1111' } });
    await c.fire();
    expect(c.stats().reloads).toBe(1);
    expect(c.ctx.lastFetch.url).toBe('/health');
    expect(c.ctx.lastFetch.opts.cache).toBe('no-store');
  });
  it('does not reload when build matches', async () => {
    const c = loadChecker({ build: 'abc12345', health: { build_sha: SHA } });
    await c.fire();
    expect(c.stats().reloads).toBe(0);
    expect(c.stats().fetches).toBe(1);
  });
  it('does not reload when fetch rejects (offline)', async () => {
    const c = loadChecker({ build: 'abc12345', fetchImpl: () => Promise.reject(new Error('offline')) });
    await c.fire();
    expect(c.stats().reloads).toBe(0);
  });
  it('does not reload when /health is not ok or reports development', async () => {
    const bad = loadChecker({ build: 'abc12345', fetchImpl: () => Promise.resolve({ ok: false, json: () => Promise.resolve({ build_sha: 'ffff0000aaaa1111' }) }) });
    await bad.fire();
    const dev = loadChecker({ build: 'abc12345', health: { build_sha: 'development' } });
    await dev.fire();
    expect(bad.stats().reloads + dev.stats().reloads).toBe(0);
  });
  it('does nothing when data-build is missing or dev', async () => {
    for (const build of [null, '', 'dev']) {
      const c = loadChecker({ build, health: { build_sha: 'ffff0000aaaa1111' } });
      await c.fire();
      expect(c.stats()).toEqual({ reloads: 0, fetches: 0 });
    }
  });
  it('throttles to one check per 30s', async () => {
    const c = loadChecker({ build: 'abc12345', health: { build_sha: SHA } });
    await c.fire();
    await c.fire();
    expect(c.stats().fetches).toBe(1);
    c.advance(30_001);
    await c.fire();
    expect(c.stats().fetches).toBe(2);
  });
  it('ignores visibilitychange to hidden', async () => {
    const c = loadChecker({ build: 'abc12345', health: { build_sha: 'ffff0000aaaa1111' } });
    c.doc.visibilityState = 'hidden';
    await c.fire();
    expect(c.stats().fetches).toBe(0);
  });
});
