/**
 * Physical-Android 4-device lab sweep regression tests (2026-12-08):
 *   1. `<link rel="manifest" href="/manifest.json">` was absent from `<head>` on `/`
 *      and shared `pageHead` surfaces (`/me/`, `/me/report`, `/coach/`), suppressing
 *      Chrome Android standalone PWA installation despite `/manifest.json` serving 200.
 *   2. `.btn-sm` (`30.5px` height) and `.footer a` (`15.5px` height) on `/` plus
 *      `.muted a` (`17.1px` height) and `input[type="checkbox"]` (`16px` width) on `/me/`
 *      rendered `< 32px` touch targets on 360px/384px mobile viewports.
 */
import { describe, it, expect } from 'vitest';
import worker from '../index.js';
import servedHtml from '../html.js';
import { pageHead, pageShellStyle } from '../page-shell.js';

const stmt = { bind() { return stmt; }, first: async () => null, all: async () => ({ results: [] }), run: async () => ({ success: true }) };
const env = { JWT_SECRET: 'test-secret', BUILD_SHA: 'test', KV_CACHE: { get: async () => null, put: async () => {} }, DB: { prepare: () => stmt } };
const get = (path, headers = {}) => worker.fetch(new Request(`https://focusbro.net${path}`, { headers }), env, { waitUntil() {} });

describe('PWA manifest link wiring & asset resolution', () => {
  it('wires <link rel="manifest" href="/manifest.json"> on / and resolves every declared manifest icon', async () => {
    const homeRes = await get('/', { Accept: 'text/html' });
    expect(homeRes.status).toBe(200);
    const html = await homeRes.text();
    const match = html.match(/<link\s+rel="manifest"\s+href="([^"]+)"\s*\/?>/i);
    expect(match, 'missing <link rel="manifest"> on /').not.toBeNull();
    expect(match[1]).toBe('/manifest.json');

    const manifestRes = await get(match[1]);
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get('Content-Type')).toContain('application/manifest+json');
    const manifest = await manifestRes.json();
    expect(manifest.display).toBe('standalone');
    expect(manifest.start_url).toBe('/');
    expect(manifest.short_name).toBe('FocusBro');
    expect(manifest.icons.length).toBeGreaterThanOrEqual(2);

    for (const icon of manifest.icons) {
      const iconRes = await get(icon.src);
      expect(iconRes.status, `manifest icon ${icon.src} failed`).toBe(200);
    }
  });

  it('wires <link rel="manifest" href="/manifest.json"> and apple-touch-icon in shared pageHead surfaces (/me/, /me/report, /coach/)', async () => {
    const head = pageHead({ title: 'Test', description: 'Test' });
    expect(head).toContain('<link rel="manifest" href="/manifest.json">');
    expect(head).toContain('<link rel="apple-touch-icon" href="/icon-192.png">');

    for (const path of ['/me/', '/me/report', '/coach/']) {
      const res = await get(path, { Accept: 'text/html' });
      expect(res.status, path).toBe(200);
      const body = await res.text();
      expect(body, `${path} missing manifest link`).toContain('<link rel="manifest" href="/manifest.json">');
    }
  });
});

describe('Mobile >= 32px touch-target floors on / and /me/', () => {
  it('enforces >= 36x36px min dimensions on .btn-sm and .footer a in served / HTML', () => {
    const btnSmRules = [...servedHtml.matchAll(/\.btn-sm\s*\{([^}]+)\}/g)].map((m) => m[1]);
    expect(btnSmRules.length).toBeGreaterThan(0);
    const activeBtnSm = btnSmRules.at(-1);
    const btnMinH = Number((activeBtnSm.match(/min-height:\s*(\d+)px/) || [])[1] || 0);
    const btnMinW = Number((activeBtnSm.match(/min-width:\s*(\d+)px/) || [])[1] || 0);
    expect(btnMinH).toBeGreaterThanOrEqual(36);
    expect(btnMinW).toBeGreaterThanOrEqual(36);

    const footerARules = [...servedHtml.matchAll(/\.footer a\s*\{([^}]+)\}/g)].map((m) => m[1]);
    expect(footerARules.length).toBeGreaterThan(0);
    const activeFooterA = footerARules.at(-1);
    expect(activeFooterA).toMatch(/display:\s*inline-flex/);
    expect(activeFooterA).toMatch(/align-items:\s*center/);
    const footMinH = Number((activeFooterA.match(/min-height:\s*(\d+)px/) || [])[1] || 0);
    const footMinW = Number((activeFooterA.match(/min-width:\s*(\d+)px/) || [])[1] || 0);
    expect(footMinH).toBeGreaterThanOrEqual(36);
    expect(footMinW).toBeGreaterThanOrEqual(36);
  });

  it('enforces >= 32x32px min dimensions on .footnote a, .muted a, and input[type="checkbox"] in pageShellStyle', () => {
    const shell = pageShellStyle();
    const mutedMatch = shell.match(/\.actions a[^{]*\.muted a\s*\{([^}]+)\}/);
    expect(mutedMatch, '.muted a tap-target rule missing').not.toBeNull();
    expect(Number((mutedMatch[1].match(/min-height:\s*(\d+)px/) || [])[1] || 0)).toBeGreaterThanOrEqual(36);
    expect(Number((mutedMatch[1].match(/min-width:\s*(\d+)px/) || [])[1] || 0)).toBeGreaterThanOrEqual(36);

    const cbMatch = shell.match(/input\[type="checkbox"\]\s*\{([^}]+)\}/);
    expect(cbMatch, 'checkbox tap-target rule missing').not.toBeNull();
    expect(Number((cbMatch[1].match(/min-width:\s*(\d+)px/) || [])[1] || 0)).toBeGreaterThanOrEqual(32);
    expect(Number((cbMatch[1].match(/min-height:\s*(\d+)px/) || [])[1] || 0)).toBeGreaterThanOrEqual(32);
  });
});
