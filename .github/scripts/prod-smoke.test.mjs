import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_FETCH_TIMEOUT_MS,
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

function validHtmlFor(pathname, { includeTitle = true, includeCanonical = true } = {}) {
  const canonicalPath = pathname === '/privacy'
    ? '/privacy.html'
    : pathname === '/terms'
      ? '/terms.html'
      : pathname;
  const titleTag = includeTitle ? `<title>FocusBro ${pathname}</title>` : '';
  const canonicalTag = includeCanonical
    ? `<link rel="canonical" href="https://focusbro.net${canonicalPath}" />`
    : '';
  return `<!doctype html><html lang="en"><head>${titleTag}${canonicalTag}</head><body>ok</body></html>`;
}

function makeMockProdFetch(overrides = {}) {
  const calls = [];
  const buildSha = overrides.buildSha ?? 'sha-live-1234567';

  const baseCron = {
    last_tick: '2026-12-08T11:30:00.000Z',
    age_seconds: 42,
    threshold_seconds: 600,
    stale: false,
    delivery_degraded: false,
    fail_streak: 0,
    degraded_streak_threshold: 3,
    last_summary: { delivery: { scanned: 2, sent: 2, failed: 0 }, stage_errors: [] },
  };

  const healthPayload = {
    status: 'ok',
    build_sha: buildSha,
    schema_version: '0011',
    schema_applied: '0011',
    schema_in_step: true,
    cron: overrides.health && Object.prototype.hasOwnProperty.call(overrides.health, 'cron')
      ? overrides.health.cron
      : baseCron,
    ...(overrides.health ? { ...overrides.health, cron: undefined } : {}),
  };
  if (overrides.health && Object.prototype.hasOwnProperty.call(overrides.health, 'cron')) {
    healthPayload.cron = overrides.health.cron;
  } else {
    healthPayload.cron = baseCron;
  }

  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const reqHeaders = new Headers(init.headers || {});
    calls.push({
      pathname: parsed.pathname,
      method: init.method || 'GET',
      hasSignal: Boolean(init.signal && typeof init.signal.aborted === 'boolean'),
      authorization: reqHeaders.get('authorization'),
    });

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
      return new Response(validHtmlFor(parsed.pathname), { status: 200, headers });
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
  it('passes against a healthy production fixture using strictly GET requests with per-fetch AbortSignal timeout', async () => {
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
    assert.equal(calls.length, 1 + PUBLIC_HTML_ROUTES.length + 2 + PROTECTED_API_ROUTES.length);
    assert.ok(calls.every((c) => c.method === 'GET'), 'every smoke request is GET-only');
    assert.ok(calls.every((c) => c.hasSignal), 'every fetch request carries an AbortSignal timeout');
    assert.ok(logs.some((line) => line.includes('result=PASS')));
  });

  it('PROD_SMOKE_OFF=1 skips extended Layer A probes when /health is green, and STILL fails when /health is stale or degraded', async () => {
    const green = makeMockProdFetch({ buildSha: 'sha-green' });
    const greenRes = await runProdSmoke({
      baseUrl: 'https://focusbro.net',
      env: { PROD_SMOKE_OFF: '1' },
      fetchImpl: green.fetchImpl,
      log: () => {},
    });
    assert.equal(greenRes.ok, true);
    assert.equal(greenRes.skipped, true);
    assert.equal(green.calls.length, 1);
    assert.equal(green.calls[0].pathname, '/health');

    const stale = makeMockProdFetch({
      health: {
        cron: {
          last_tick: '2026-12-08T09:00:00.000Z',
          age_seconds: 9000,
          threshold_seconds: 600,
          stale: true,
          delivery_degraded: false,
          last_summary: { delivery: { sent: 0, failed: 0 } },
        },
      },
    });
    const staleRes = await runProdSmoke({
      baseUrl: 'https://focusbro.net',
      env: { PROD_SMOKE_OFF: '1' },
      fetchImpl: stale.fetchImpl,
      log: () => {},
    });
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.skipped, true);
    assert.ok(staleRes.failures.some((f) => f.includes('delivery cron is stale')));

    const degraded = makeMockProdFetch({
      health: {
        cron: {
          stale: false,
          delivery_degraded: true,
          fail_streak: 5,
          degraded_streak_threshold: 3,
          last_summary: { delivery: { sent: 0, failed: 5 } },
        },
      },
    });
    const degradedRes = await runProdSmoke({
      baseUrl: 'https://focusbro.net',
      env: { PROD_SMOKE_OFF: '1' },
      fetchImpl: degraded.fetchImpl,
      log: () => {},
    });
    assert.equal(degradedRes.ok, false);
    assert.equal(degradedRes.skipped, true);
    assert.ok(degradedRes.failures.some((f) => f.includes('delivery cron is degraded')));
    assert.ok(degradedRes.failures.some((f) => f.includes('last_summary=')));
  });

  it('parses CLI flags and environment fallbacks including default timeout', () => {
    const parsed = parseCliArgs(
      ['--url', 'https://focusbro.net/', '--expect-sha', 'abc1234', '--pace-ms=0', '--timeout-ms=5000'],
      {},
    );
    assert.deepEqual(parsed, {
      baseUrl: 'https://focusbro.net',
      expectSha: 'abc1234',
      paceMs: 0,
      timeoutMs: 5000,
    });

    const fromEnv = parseCliArgs([], {
      PROD_SMOKE_URL: 'https://focusbro.net',
      EXPECT_BUILD_SHA: 'envsha99',
    });
    assert.equal(fromEnv.expectSha, 'envsha99');
    assert.equal(fromEnv.timeoutMs, DEFAULT_FETCH_TIMEOUT_MS);
  });

  describe('Law 1 single-guard proof-of-rejection (every guard isolated)', () => {
    async function expectSingleFailure(mockOptions, expectedSubstring, smokeOpts = {}) {
      const { fetchImpl } = makeMockProdFetch(mockOptions);
      const result = await runProdSmoke({
        baseUrl: 'https://focusbro.net',
        fetchImpl,
        env: {},
        log: () => {},
        ...smokeOpts,
      });
      assert.equal(result.ok, false, `expected failure containing ${JSON.stringify(expectedSubstring)}`);
      assert.ok(
        result.failures.some((f) => f.includes(expectedSubstring)),
        `expected ${JSON.stringify(expectedSubstring)} in ${JSON.stringify(result.failures)}`,
      );
    }

    it('rejects /health network/timeout failure', async () => {
      await expectSingleFailure({
        routes: {
          '/health': () => { throw new Error('The operation was aborted due to timeout'); },
        },
      }, 'GET /health: fetch failed');
    });

    it('rejects /health HTTP non-200 status', async () => {
      await expectSingleFailure({
        routes: {
          '/health': () => new Response('unavailable', { status: 503 }),
        },
      }, 'GET /health: expected HTTP 200, got 503');
    });

    it('rejects /health malformed JSON payload', async () => {
      await expectSingleFailure({
        routes: {
          '/health': () => new Response('not-json', { status: 200 }),
        },
      }, 'GET /health: invalid JSON payload');
    });

    it('rejects /health status !== "ok" independently', async () => {
      await expectSingleFailure({
        health: { status: 'degraded' },
      }, 'GET /health: expected status === "ok"');
    });

    it('rejects /health schema_in_step !== true independently', async () => {
      await expectSingleFailure({
        health: { schema_in_step: false },
      }, 'GET /health: expected schema_in_step === true, got false');

      await expectSingleFailure({
        health: { schema_in_step: null },
      }, 'GET /health: expected schema_in_step === true, got null');
    });

    it('rejects /health missing cron object independently', async () => {
      await expectSingleFailure({
        health: { cron: null },
      }, 'GET /health: missing cron telemetry block');
    });

    it('(a) rejects stale build_sha mismatch when expectSha is provided', async () => {
      await expectSingleFailure(
        { buildSha: 'stale-sha-000' },
        'build_sha mismatch',
        { expectSha: 'fresh-sha-999' },
      );
    });

    it('(b1) rejects /health cron.stale === true independently and includes last_summary', async () => {
      await expectSingleFailure({
        health: {
          cron: {
            last_tick: '2026-12-08T10:00:00.000Z',
            age_seconds: 5400,
            threshold_seconds: 600,
            stale: true,
            delivery_degraded: false,
            last_summary: { delivery: { scanned: 0, sent: 0 } },
          },
        },
      }, 'delivery cron is stale');
    });

    it('(b2) rejects /health cron.delivery_degraded === true independently and includes last_summary', async () => {
      await expectSingleFailure({
        health: {
          cron: {
            stale: false,
            delivery_degraded: true,
            fail_streak: 4,
            degraded_streak_threshold: 3,
            last_summary: { delivery: { scanned: 3, sent: 0, failed: 3 } },
          },
        },
      }, 'last_summary={"delivery":{"scanned":3,"sent":0,"failed":3}}');
    });

    it('rejects HTML route returning non-200 independently', async () => {
      await expectSingleFailure({
        routes: {
          '/guides/': () => new Response('boom', { status: 500, headers: makeHeaders() }),
        },
      }, 'GET /guides/: expected HTTP 200, got 500');
    });

    it('rejects HTML route missing strict-transport-security independently', async () => {
      await expectSingleFailure({
        routes: {
          '/': () => new Response(validHtmlFor('/'), {
            status: 200,
            headers: makeHeaders({ 'strict-transport-security': null }),
          }),
        },
      }, 'GET /: missing strict-transport-security header');
    });

    it('rejects HTML route missing or wrong x-content-type-options: nosniff independently', async () => {
      await expectSingleFailure({
        routes: {
          '/': () => new Response(validHtmlFor('/'), {
            status: 200,
            headers: makeHeaders({ 'x-content-type-options': null }),
          }),
        },
      }, 'GET /: expected x-content-type-options: nosniff');
    });

    it('rejects HTML route missing x-frame-options independently', async () => {
      await expectSingleFailure({
        routes: {
          '/': () => new Response(validHtmlFor('/'), {
            status: 200,
            headers: makeHeaders({ 'x-frame-options': null }),
          }),
        },
      }, 'GET /: missing x-frame-options header');
    });

    it('(d) rejects HTML route when CSP headers are stripped on / independently', async () => {
      await expectSingleFailure({
        routes: {
          '/': () => new Response(validHtmlFor('/'), {
            status: 200,
            headers: makeHeaders({
              'content-security-policy': null,
              'content-security-policy-report-only': null,
            }),
          }),
        },
      }, 'GET /: missing content-security-policy');
    });

    it('rejects HTML route missing <title> independently', async () => {
      await expectSingleFailure({
        routes: {
          '/privacy': () => new Response(validHtmlFor('/privacy', { includeTitle: false }), {
            status: 200,
            headers: makeHeaders(),
          }),
        },
      }, 'GET /privacy: HTML missing non-empty <title>');
    });

    it('rejects HTML route missing rel="canonical" independently', async () => {
      await expectSingleFailure({
        routes: {
          '/pro/': () => new Response(validHtmlFor('/pro/', { includeCanonical: false }), {
            status: 200,
            headers: makeHeaders(),
          }),
        },
      }, 'GET /pro/: HTML missing rel="canonical" link');
    });

    it('rejects /sw.js returning non-200 or empty body independently', async () => {
      await expectSingleFailure({
        routes: {
          '/sw.js': () => new Response('err', { status: 500, headers: makeHeaders() }),
        },
      }, 'GET /sw.js: expected HTTP 200, got 500');

      await expectSingleFailure({
        routes: {
          '/sw.js': () => new Response('   ', { status: 200, headers: makeHeaders() }),
        },
      }, 'GET /sw.js: empty service worker script');
    });

    it('rejects unauthenticated /api/pro/status returning non-200 or pro !== false independently', async () => {
      await expectSingleFailure({
        routes: {
          '/api/pro/status': () => new Response('err', { status: 500, headers: makeHeaders() }),
        },
      }, 'GET /api/pro/status: expected HTTP 200, got 500');

      await expectSingleFailure({
        routes: {
          '/api/pro/status': () => new Response(JSON.stringify({ pro: true }), {
            status: 200,
            headers: makeHeaders({ 'content-type': 'application/json' }),
          }),
        },
      }, 'GET /api/pro/status: expected unauthenticated { pro: false }');
    });

    for (const protectedRoute of PROTECTED_API_ROUTES) {
      it(`(c) rejects unauthenticated ${protectedRoute} returning HTTP 200 independently`, async () => {
        await expectSingleFailure({
          routes: {
            [protectedRoute]: () => new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: makeHeaders({ 'content-type': 'application/json' }),
            }),
          },
        }, `GET ${protectedRoute} (unauth): expected HTTP 401 or 403, got 200`);
      });
    }

    it('#471(c) sends Authorization: Bearer <HEALTH_DETAIL_TOKEN> ONLY on /health and never leaks it to other probes', async () => {
      const { fetchImpl, calls } = makeMockProdFetch({ buildSha: 'sha-tok' });
      const result = await runProdSmoke({
        baseUrl: 'https://focusbro.net',
        expectSha: 'sha-tok',
        env: { HEALTH_DETAIL_TOKEN: 'secret-health-tok' },
        fetchImpl,
        log: () => {},
      });
      assert.equal(result.ok, true);
      const healthCall = calls.find((c) => c.pathname === '/health');
      assert.equal(healthCall?.authorization, 'Bearer secret-health-tok');
      for (const c of calls.filter((x) => x.pathname !== '/health')) {
        assert.equal(c.authorization, null, `expected no Authorization header on ${c.pathname}`);
      }
    });

    it('#471(c) accepts minimal { status: "ok", ok: true } ONLY when unauthenticated and no expectSha is requested', async () => {
      const minimalHealthy = makeMockProdFetch({
        routes: {
          '/health': () => new Response(JSON.stringify({ status: 'ok', ok: true }), {
            status: 200,
            headers: makeHeaders({ 'content-type': 'application/json' }),
          }),
        },
      });
      const okRes = await runProdSmoke({
        baseUrl: 'https://focusbro.net',
        env: {},
        fetchImpl: minimalHealthy.fetchImpl,
        log: () => {},
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.buildSha, null);

      // Fails closed when HEALTH_DETAIL_TOKEN was configured (e.g. token rejected by Worker)
      await expectSingleFailure({
        routes: {
          '/health': () => new Response(JSON.stringify({ status: 'ok', ok: true }), {
            status: 200,
            headers: makeHeaders({ 'content-type': 'application/json' }),
          }),
        },
      }, 'GET /health: expected schema_in_step === true', {
        env: { HEALTH_DETAIL_TOKEN: 'rejected-token' },
      });

      // Fails closed when expectSha was requested against a minimal response
      await expectSingleFailure({
        routes: {
          '/health': () => new Response(JSON.stringify({ status: 'ok', ok: true }), {
            status: 200,
            headers: makeHeaders({ 'content-type': 'application/json' }),
          }),
        },
      }, 'build_sha mismatch', {
        expectSha: 'sha-expected',
      });

      // Fails closed when minimal /health reports degraded (503 or ok: false)
      await expectSingleFailure({
        routes: {
          '/health': () => new Response(JSON.stringify({ status: 'degraded', ok: false }), {
            status: 503,
            headers: makeHeaders({ 'content-type': 'application/json' }),
          }),
        },
      }, 'GET /health: expected HTTP 200, got 503');
    });
  });
});
