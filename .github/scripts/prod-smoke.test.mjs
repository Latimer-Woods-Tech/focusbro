import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  parseCliArgs,
  PROTECTED_API_ROUTES,
  PUBLIC_HTML_ROUTES,
  runProdSmoke,
} from './prod-smoke.mjs';

function makeHeaders(overrides = {}) {
  const base = {
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'content-security-policy-report-only': "default-src 'self'; frame-ancestors 'none'",
    ...overrides,
  };
  const h = new Headers();
  for (const [k, v] of Object.entries(base)) {
    if (v !== null && v !== undefined) h.set(k, v);
  }
  return h;
}

function makeMockProdFetch(overrides = {}) {
  const calls = [];
  const buildSha = overrides.buildSha ?? 'sha-live-1234567';

  const healthPayload = {
    status: 'ok',
    build_sha: buildSha,
    schema_version: '0011',
    schema_applied: '0011',
    schema_in_step: true,
    cron: {
      last_tick: '2026-12-08T11:30:00.000Z',
      age_seconds: 42,
      stale: false,
      delivery_degraded: false,
      fail_streak: 0,
    },
    ...overrides.health,
  };

  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    calls.push({ pathname: parsed.pathname, method: init.method || 'GET' });

    if (overrides.routes && typeof overrides.routes[parsed.pathname] === 'function') {
      return overrides.routes[parsed.pathname](parsed, init);
    }

    if (parsed.pathname === '/health') {
      return new Response(JSON.stringify(healthPayload), {
        status: 200,
        headers: makeHeaders({ 'content-type': 'application/json' }),
      });
    }

    if (PUBLIC_HTML_ROUTES.includes(parsed.pathname)) {
      const isGuides = parsed.pathname.startsWith('/guides/');
      const headers = makeHeaders({
        'content-type': 'text/html; charset=utf-8',
        ...(isGuides
          ? {
            'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
            'content-security-policy-report-only': null,
          }
          : {}),
      });
      const canonicalHref = `https://focusbro.net${parsed.pathname === '/privacy' ? '/privacy.html' : parsed.pathname === '/terms' ? '/terms.html' : parsed.pathname}`;
      const html = `<!doctype html><html lang="en"><head><title>FocusBro ${parsed.pathname}</title><link rel="canonical" href="${canonicalHref}" /></head><body>ok</body></html>`;
      return new Response(html, { status: 200, headers });
    }

    if (parsed.pathname === '/sw.js') {
      return new Response(`const CACHE = "focusbro-${buildSha}"; self.addEventListener("fetch", () => {});`, {
        status: 200,
        headers: makeHeaders({ 'content-type': 'application/javascript; charset=utf-8' }),
      });
    }

    if (parsed.pathname === '/api/pro/status') {
      return new Response(JSON.stringify({ pro: false, signedIn: false }), {
        status: 200,
        headers: makeHeaders({ 'content-type': 'application/json' }),
      });
    }

    if (PROTECTED_API_ROUTES.includes(parsed.pathname)) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: makeHeaders({ 'content-type': 'application/json' }),
      });
    }

    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
  };

  return { fetchImpl, calls };
}

describe('#465 Layer A — GET-only production smoke probe', () => {
  it('passes against a healthy production fixture using strictly GET requests', async () => {
    const { fetchImpl, calls } = makeMockProdFetch({ buildSha: 'fb6090d' });
    const logs = [];
    const result = await runProdSmoke({
      baseUrl: 'https://focusbro.net/',
      expectSha: 'fb6090d',
      fetchImpl,
      env: {},
      log: (m) => logs.push(m),
    });

    assert.equal(result.ok, true);
    assert.equal(result.skipped, false);
    assert.deepEqual(result.failures, []);
    assert.equal(result.buildSha, 'fb6090d');
    assert.ok(calls.length >= 11);
    assert.ok(calls.every((c) => c.method === 'GET'), 'every smoke request must be GET-only');
    assert.ok(logs.some((line) => line.includes('result=PASS')));
  });

  it('honors PROD_SMOKE_OFF=1 kill-switch without making network calls', async () => {
    let called = false;
    const result = await runProdSmoke({
      baseUrl: 'https://focusbro.net',
      env: { PROD_SMOKE_OFF: '1' },
      fetchImpl: async () => {
        called = true;
        throw new Error('should not fetch');
      },
      log: () => {},
    });

    assert.equal(result.ok, true);
    assert.equal(result.skipped, true);
    assert.equal(called, false);
  });

  it('parses CLI flags and EXPECT_BUILD_SHA environment fallback', () => {
    const parsed = parseCliArgs(
      ['--url', 'https://focusbro.net/', '--expect-sha', 'abc1234', '--pace-ms=0'],
      {},
    );
    assert.deepEqual(parsed, {
      baseUrl: 'https://focusbro.net',
      expectSha: 'abc1234',
      paceMs: 0,
    });

    const fromEnv = parseCliArgs([], {
      PROD_SMOKE_URL: 'https://focusbro.net',
      EXPECT_BUILD_SHA: 'envsha99',
    });
    assert.equal(fromEnv.expectSha, 'envsha99');
  });

  describe('Law 1 proof-of-rejection (#465 a-d)', () => {
    it('(a) fails when /health reports a stale build_sha that does not match expectSha', async () => {
      const { fetchImpl } = makeMockProdFetch({ buildSha: 'stale-sha-000' });
      const result = await runProdSmoke({
        baseUrl: 'https://focusbro.net',
        expectSha: 'fresh-sha-999',
        fetchImpl,
        env: {},
        log: () => {},
      });

      assert.equal(result.ok, false);
      assert.ok(
        result.failures.some((f) => f.includes('build_sha mismatch')),
        `expected build_sha mismatch failure, got: ${JSON.stringify(result.failures)}`,
      );
    });

    it('(b) fails when /health reports cron.stale: true (or delivery_degraded / schema drift)', async () => {
      const staleMock = makeMockProdFetch({
        health: {
          cron: {
            last_tick: '2026-12-08T10:00:00.000Z',
            age_seconds: 5400,
            stale: true,
            delivery_degraded: false,
          },
        },
      });
      const staleRes = await runProdSmoke({
        baseUrl: 'https://focusbro.net',
        fetchImpl: staleMock.fetchImpl,
        env: {},
        log: () => {},
      });
      assert.equal(staleRes.ok, false);
      assert.ok(staleRes.failures.some((f) => f.includes('cron is stale')));

      const degradedMock = makeMockProdFetch({
        health: {
          schema_in_step: false,
          cron: { stale: false, delivery_degraded: true, fail_streak: 4 },
        },
      });
      const degradedRes = await runProdSmoke({
        baseUrl: 'https://focusbro.net',
        fetchImpl: degradedMock.fetchImpl,
        env: {},
        log: () => {},
      });
      assert.equal(degradedRes.ok, false);
      assert.ok(degradedRes.failures.some((f) => f.includes('schema_in_step')));
      assert.ok(degradedRes.failures.some((f) => f.includes('cron is degraded')));
    });

    it('(c) fails immediately when unauthenticated /api/commitments returns HTTP 200', async () => {
      const { fetchImpl } = makeMockProdFetch({
        routes: {
          '/api/commitments': () => new Response(JSON.stringify({ commitments: [] }), {
            status: 200,
            headers: makeHeaders({ 'content-type': 'application/json' }),
          }),
        },
      });
      const result = await runProdSmoke({
        baseUrl: 'https://focusbro.net',
        fetchImpl,
        env: {},
        log: () => {},
      });

      assert.equal(result.ok, false);
      assert.ok(
        result.failures.some((f) => f.includes('GET /api/commitments (unauth): expected HTTP 401 or 403, got 200')),
        `expected auth-boundary failure on /api/commitments, got: ${JSON.stringify(result.failures)}`,
      );
    });

    it('(d) fails when the CSP header is stripped on /', async () => {
      const { fetchImpl } = makeMockProdFetch({
        routes: {
          '/': () => new Response(
            '<!doctype html><html><head><title>FocusBro</title><link rel="canonical" href="https://focusbro.net/" /></head><body>ok</body></html>',
            {
              status: 200,
              headers: makeHeaders({
                'content-type': 'text/html; charset=utf-8',
                'content-security-policy': null,
                'content-security-policy-report-only': null,
              }),
            },
          ),
        },
      });
      const result = await runProdSmoke({
        baseUrl: 'https://focusbro.net',
        fetchImpl,
        env: {},
        log: () => {},
      });

      assert.equal(result.ok, false);
      assert.ok(
        result.failures.some((f) => f.includes('GET /: missing content-security-policy')),
        `expected missing CSP failure on /, got: ${JSON.stringify(result.failures)}`,
      );
    });
  });
});
