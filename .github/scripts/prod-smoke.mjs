#!/usr/bin/env node
/**
 * FocusBro Layer A GET-only production smoke & delivery-cron probe (#465).
 *
 * Node 20+ ESM, zero external dependencies. Safe to run on a 15-30 minute
 * schedule against https://focusbro.net because it issues strictly unauthenticated
 * GET requests and writes zero production rows.
 *
 * Kill-switch: set PROD_SMOKE_OFF=1 to skip ONLY the extended Layer A surface
 * probes (HTML routes, /sw.js, /api/pro/status, 401 boundaries). The /health
 * liveness, schema parity, and cron delivery checks ALWAYS run so PROD_SMOKE_OFF=1
 * can never silence a dead or degraded delivery cron (#74).
 */
import { fileURLToPath } from 'node:url';

export const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

export const PUBLIC_HTML_ROUTES = Object.freeze([
  '/',
  '/pro/',
  '/guides/',
  '/privacy',
  '/terms',
]);

export const PROTECTED_API_ROUTES = Object.freeze([
  '/api/commitments',
  '/api/accountability/kept',
  '/api/internal/metrics',
]);

export function parseCliArgs(argv = [], env = process.env) {
  let baseUrl = env.PROD_SMOKE_URL || 'https://focusbro.net';
  let expectSha = env.EXPECT_BUILD_SHA || '';
  let paceMs = env.PROD_SMOKE_PACE_MS !== undefined ? Number(env.PROD_SMOKE_PACE_MS) : 40;
  let timeoutMs = env.PROD_SMOKE_TIMEOUT_MS !== undefined
    ? Number(env.PROD_SMOKE_TIMEOUT_MS)
    : DEFAULT_FETCH_TIMEOUT_MS;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--url' && argv[i + 1]) {
      baseUrl = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--url=')) {
      baseUrl = arg.slice('--url='.length);
    } else if (arg === '--expect-sha' && argv[i + 1]) {
      expectSha = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--expect-sha=')) {
      expectSha = arg.slice('--expect-sha='.length);
    } else if (arg === '--pace-ms' && argv[i + 1]) {
      paceMs = Number(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--pace-ms=')) {
      paceMs = Number(arg.slice('--pace-ms='.length));
    } else if (arg === '--timeout-ms' && argv[i + 1]) {
      timeoutMs = Number(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--timeout-ms=')) {
      timeoutMs = Number(arg.slice('--timeout-ms='.length));
    }
  }

  return {
    baseUrl: String(baseUrl).replace(/\/+$/, ''),
    expectSha: String(expectSha || '').trim(),
    paceMs: Number.isFinite(paceMs) && paceMs > 0 ? paceMs : 0,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_FETCH_TIMEOUT_MS,
  };
}

function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function validateSecurityHeaders(headers, routeLabel, failures) {
  const hsts = headers.get('strict-transport-security');
  if (!hsts || !hsts.trim()) {
    failures.push(`${routeLabel}: missing strict-transport-security header`);
  }

  const xcto = (headers.get('x-content-type-options') || '').trim().toLowerCase();
  if (xcto !== 'nosniff') {
    failures.push(`${routeLabel}: expected x-content-type-options: nosniff, got ${JSON.stringify(xcto)}`);
  }

  const xfo = headers.get('x-frame-options');
  if (!xfo || !xfo.trim()) {
    failures.push(`${routeLabel}: missing x-frame-options header`);
  }

  const csp = headers.get('content-security-policy');
  const cspRo = headers.get('content-security-policy-report-only');
  if ((!csp || !csp.trim()) && (!cspRo || !cspRo.trim())) {
    failures.push(`${routeLabel}: missing content-security-policy / content-security-policy-report-only header`);
  }
}

function validateHtmlDocument(html, routeLabel, failures) {
  if (!/<title>[^<]+<\/title>/i.test(html)) {
    failures.push(`${routeLabel}: HTML missing non-empty <title>`);
  }
  if (!/<link\s+[^>]*rel=["']canonical["'][^>]*>/i.test(html)) {
    failures.push(`${routeLabel}: HTML missing rel="canonical" link`);
  }
}

/**
 * Execute the GET-only Layer A production smoke & cron heartbeat suite.
 *
 * @param {object} [options]
 * @param {string} [options.baseUrl]
 * @param {string} [options.expectSha]
 * @param {string} [options.healthToken]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {Record<string, string | undefined>} [options.env]
 * @param {number} [options.paceMs]
 * @param {number} [options.timeoutMs]
 * @param {(msg: string) => void} [options.log]
 * @returns {Promise<{ ok: boolean, skipped: boolean, checks: number, failures: string[], buildSha: string | null }>}
 */
export async function runProdSmoke(options = {}) {
  const env = options.env ?? process.env;
  const log = options.log ?? console.log;
  const skipExtended = String(env.PROD_SMOKE_OFF || '') === '1';

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('runProdSmoke requires a fetch implementation');
  }

  const baseUrl = String(options.baseUrl || env.PROD_SMOKE_URL || 'https://focusbro.net').replace(/\/+$/, '');
  const expectSha = String(options.expectSha ?? env.EXPECT_BUILD_SHA ?? '').trim();
  const healthToken = String(options.healthToken ?? env.HEALTH_DETAIL_TOKEN ?? '').trim();
  const paceMs = Number.isFinite(options.paceMs) && options.paceMs > 0 ? options.paceMs : 0;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_FETCH_TIMEOUT_MS;

  const failures = [];
  let checks = 0;
  let buildSha = null;

  async function get(path, accept = '*/*', extraHeaders = undefined) {
    if (checks > 0 && paceMs > 0) await sleep(paceMs);
    checks += 1;
    try {
      const response = await fetchImpl(`${baseUrl}${path}`, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Accept: accept,
          'Cache-Control': 'no-cache',
          'User-Agent': 'focusbro-prod-smoke/1.0',
          ...extraHeaders,
        },
      });
      return { response, error: null };
    } catch (err) {
      return { response: null, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // 1. GET /health (ALWAYS executed — PROD_SMOKE_OFF=1 never silences cron/health alarms)
  {
    const healthHeaders = healthToken ? { Authorization: `Bearer ${healthToken}` } : undefined;
    const { response, error } = await get('/health', 'application/json', healthHeaders);
    if (error || !response) {
      failures.push(`GET /health: fetch failed (${error || 'no response'})`);
    } else {
      if (response.status !== 200) {
        failures.push(`GET /health: expected HTTP 200, got ${response.status}`);
      }
      const body = await response.json().catch(() => null);
      if (!body || typeof body !== 'object') {
        if (response.status === 200) {
          failures.push('GET /health: invalid JSON payload');
        }
      } else {
        buildSha = typeof body.build_sha === 'string' ? body.build_sha : null;
        if (body.status !== 'ok') {
          failures.push(`GET /health: expected status === "ok", got ${JSON.stringify(body.status)}`);
        }
        if (Object.prototype.hasOwnProperty.call(body, 'ok') && body.ok !== true) {
          failures.push(`GET /health: expected ok === true, got ${JSON.stringify(body.ok)}`);
        }

        const hasDetailFields = (
          Object.prototype.hasOwnProperty.call(body, 'schema_in_step')
          || Object.prototype.hasOwnProperty.call(body, 'cron')
          || Object.prototype.hasOwnProperty.call(body, 'build_sha')
          || Object.prototype.hasOwnProperty.call(body, 'schema_version')
        );
        const requireDetail = Boolean(healthToken) || Boolean(expectSha) || hasDetailFields;

        if (requireDetail) {
          if (body.schema_in_step !== true) {
            failures.push(`GET /health: expected schema_in_step === true, got ${JSON.stringify(body.schema_in_step)}`);
          }
          if (!body.cron || typeof body.cron !== 'object') {
            failures.push('GET /health: missing cron telemetry block');
          } else {
            const summaryJson = JSON.stringify(body.cron.last_summary ?? null);
            if (body.cron.stale === true) {
              failures.push(
                `GET /health: delivery cron is stale (last_tick=${body.cron.last_tick ?? 'none'}, age_s=${body.cron.age_seconds ?? 'unknown'}, threshold_s=${body.cron.threshold_seconds ?? 'unknown'}, last_summary=${summaryJson})`,
              );
            }
            if (body.cron.delivery_degraded === true) {
              failures.push(
                `GET /health: delivery cron is degraded (fail_streak=${body.cron.fail_streak ?? 'unknown'}, threshold=${body.cron.degraded_streak_threshold ?? 'unknown'}, last_summary=${summaryJson})`,
              );
            }
          }
          if (expectSha && body.build_sha !== expectSha) {
            failures.push(
              `GET /health: build_sha mismatch (expected ${JSON.stringify(expectSha)}, got ${JSON.stringify(body.build_sha)})`,
            );
          }
        }
      }
    }
  }

  if (skipExtended) {
    const ok = failures.length === 0;
    log(
      `[prod-smoke] extended Layer A checks skipped (PROD_SMOKE_OFF=1) result=${ok ? 'PASS' : 'FAIL'} checks=${checks} failures=${failures.length} build_sha=${buildSha ?? 'unknown'}`,
    );
    return { ok, skipped: true, checks, failures, buildSha };
  }

  // 2. Public HTML routes + security headers
  for (const route of PUBLIC_HTML_ROUTES) {
    const label = `GET ${route}`;
    const { response, error } = await get(route, 'text/html');
    if (error || !response) {
      failures.push(`${label}: fetch failed (${error || 'no response'})`);
      continue;
    }
    if (response.status !== 200) {
      failures.push(`${label}: expected HTTP 200, got ${response.status}`);
      continue;
    }
    validateSecurityHeaders(response.headers, label, failures);
    const html = await response.text().catch(() => '');
    validateHtmlDocument(html, label, failures);
  }

  // 3. Service worker (/sw.js) and unauthenticated Pro status (/api/pro/status)
  {
    const { response, error } = await get('/sw.js', 'application/javascript');
    if (error || !response) {
      failures.push(`GET /sw.js: fetch failed (${error || 'no response'})`);
    } else if (response.status !== 200) {
      failures.push(`GET /sw.js: expected HTTP 200, got ${response.status}`);
    } else {
      const swText = await response.text().catch(() => '');
      if (!swText.trim()) {
        failures.push('GET /sw.js: empty service worker script');
      }
    }
  }

  {
    const { response, error } = await get('/api/pro/status', 'application/json');
    if (error || !response) {
      failures.push(`GET /api/pro/status: fetch failed (${error || 'no response'})`);
    } else if (response.status !== 200) {
      failures.push(`GET /api/pro/status: expected HTTP 200, got ${response.status}`);
    } else {
      const body = await response.json().catch(() => null);
      if (!body || body.pro !== false) {
        failures.push(`GET /api/pro/status: expected unauthenticated { pro: false }, got ${JSON.stringify(body)}`);
      }
    }
  }

  // 4. Unauthenticated protected endpoints must return 401 or 403 (never 200)
  for (const route of PROTECTED_API_ROUTES) {
    const label = `GET ${route} (unauth)`;
    const { response, error } = await get(route, 'application/json');
    if (error || !response) {
      failures.push(`${label}: fetch failed (${error || 'no response'})`);
      continue;
    }
    if (response.status !== 401 && response.status !== 403) {
      failures.push(`${label}: expected HTTP 401 or 403, got ${response.status}`);
    }
  }

  const ok = failures.length === 0;
  log(
    `[prod-smoke] result=${ok ? 'PASS' : 'FAIL'} checks=${checks} failures=${failures.length} build_sha=${buildSha ?? 'unknown'}`,
  );

  return { ok, skipped: false, checks, failures, buildSha };
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2), process.env);
  const result = await runProdSmoke({
    baseUrl: args.baseUrl,
    expectSha: args.expectSha,
    paceMs: args.paceMs,
    timeoutMs: args.timeoutMs,
    env: process.env,
  });

  if (!result.ok) {
    for (const failure of result.failures) {
      console.error(`::error::[prod-smoke] ${failure}`);
    }
    process.exit(1);
  }
}

const invokedPath = process.argv[1] ? fileURLToPath(new URL(`file://${process.argv[1]}`)) : '';
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`::error::[prod-smoke] unexpected crash: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
