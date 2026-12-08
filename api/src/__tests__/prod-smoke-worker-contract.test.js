/**
 * FocusBro — In-process contract test proving `.github/scripts/prod-smoke.mjs`
 * passes against the real Worker (`api/src/index.js`) with zero drift AND
 * runs the full `.github/scripts/prod-smoke.test.mjs` single-guard rejection
 * battery inside `test.yml` PR CI (#465).
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import worker from '../index.js';
import { D1_SCHEMA_VERSION } from '../config.js';
import { CRON_HEALTH_KEYS } from '../checkins-cron.js';
import { runProdSmoke } from '../../../.github/scripts/prod-smoke.mjs';

const PROD_SMOKE_NODE_TEST_PATH = fileURLToPath(
  new URL('../../../.github/scripts/prod-smoke.test.mjs', import.meta.url),
);

const stmt = {
  bind() { return stmt; },
  first: async () => null,
  all: async () => ({ results: [] }),
  run: async () => ({ success: true }),
};

describe('#465 Layer A — prod-smoke.mjs contract against real Worker routes and single-guard rejection battery', () => {
  it('passes every health, HTML, canonical, security-header, sw.js, pro-status, and 401 boundary check against worker.fetch', async () => {
    const nowIso = new Date().toISOString();
    const kv = new Map([
      [CRON_HEALTH_KEYS.lastTick, nowIso],
      [CRON_HEALTH_KEYS.failStreak, '0'],
      [CRON_HEALTH_KEYS.schemaApplied, `${D1_SCHEMA_VERSION}.sql`],
    ]);
    const env = {
      JWT_SECRET: 'test-secret-that-is-long-enough-for-hs256-0123456789',
      FOUNDER_EMAIL: 'founder@focusbro.net',
      BUILD_SHA: 'contract-sha-465',
      KV_CACHE: {
        get: async (k) => (kv.has(k) ? kv.get(k) : null),
        put: async (k, v) => { kv.set(k, v); },
      },
      DB: { prepare: () => stmt },
    };

    const result = await runProdSmoke({
      baseUrl: 'https://focusbro.net',
      expectSha: 'contract-sha-465',
      env: {},
      log: () => {},
      fetchImpl: (url, init) => worker.fetch(new Request(url, init), env, { waitUntil() {} }),
    });

    expect(result.failures).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.buildSha).toBe('contract-sha-465');
  });

  it('executes the complete node:test single-guard rejection suite in PR CI', () => {
    const output = execFileSync(process.execPath, ['--test', PROD_SMOKE_NODE_TEST_PATH], {
      encoding: 'utf8',
    });
    expect(output).toContain('fail 0');
  });
});
