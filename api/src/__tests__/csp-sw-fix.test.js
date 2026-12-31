import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../index.js';
import swSource from '../sw-source.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../..');

const stmt = { bind() { return stmt; }, first: async () => null, all: async () => ({ results: [] }), run: async () => ({ success: true }) };
const env = { JWT_SECRET: 'test-secret', BUILD_SHA: 'test', KV_CACHE: { get: async () => null, put: async () => {} }, DB: { prepare: () => stmt } };
const get = (path) => worker.fetch(new Request(`https://focusbro.net${path}`), env, { waitUntil() {} });
const directive = (csp, name) => csp.split('; ').find(d => d.startsWith(name + ' ')) || '';

describe('enforced page-shell CSP carries no external font hosts', () => {
  for (const path of ['/pro/', '/guides/']) {
    it(`${path} has no Google Fonts hosts and keeps script-src strict`, async () => {
      const csp = (await get(path)).headers.get('Content-Security-Policy');
      expect(directive(csp, 'style-src')).not.toContain('fonts.googleapis.com');
      expect(directive(csp, 'font-src')).toBe("font-src 'self'");
      expect(directive(csp, 'script-src')).not.toContain("'unsafe-inline'");
    });
  }
});

describe('app shell CSP', () => {
  for (const path of ['/', '/me/']) {
    it(`${path} declares media-src and worker-src`, async () => {
      const csp = (await get(path)).headers.get('Content-Security-Policy');
      expect(csp).toContain("media-src 'self' data: blob:");
      expect(csp).toContain("worker-src 'self'");
    });
  }

  it('deploy.yml CSP smoke check validates all APP_SHELL_CSP headers allow unsafe-inline script-src while Report-Only has strict script-src', async () => {
    const deployWf = readFileSync(resolve(REPO_ROOT, '.github/workflows/deploy.yml'), 'utf8');
    const cspStep = deployWf.slice(deployWf.indexOf('- name: Verify the CSP is strict-enforced'));
    expect(cspStep).not.toContain('if echo "$h" | grep -qi \'^content-security-policy: \'');
    expect(cspStep).not.toContain('head -n1');
    expect(cspStep).toContain('while IFS= read -r line; do');
    expect(cspStep).toContain("script-src [^;]*'unsafe-inline'");
    expect(cspStep).toContain('script-src[[:space:]]');

    const rootRes = await get('/');
    const appCsp = rootRes.headers.get('Content-Security-Policy') || '';
    const appRo = rootRes.headers.get('Content-Security-Policy-Report-Only') || '';
    expect(appCsp).toMatch(/script-src [^;]*'unsafe-inline'/);
    expect(appRo).toMatch(/(?:^|[;\s])script-src\s/);
    expect(appRo).not.toMatch(/script-src [^;]*'unsafe-inline'/);
  });
});

describe('service worker cache rules', () => {
  const m = swSource.match(/const NEVER_CACHE = (\/.*\/);/);
  const re = m && new Function(`return ${m[1]}`)();
  it('never caches signed-in or dynamic paths', () => {
    expect(re).toBeTruthy();
    for (const p of ['/pro/', '/coach/', '/account/delete', '/notifications/subscribe', '/vapid/public-key']) {
      expect(re.test(p), p).toBe(true);
    }
    expect(re.test('/')).toBe(false);
  });
  it('bypasses the HTTP cache for pre-cache and HTML refreshes', () => {
    expect(swSource).toContain("new Request(asset, { cache: 'no-cache' })");
    expect(swSource).toContain("fetch(request, { cache: 'no-cache' })");
  });
});
