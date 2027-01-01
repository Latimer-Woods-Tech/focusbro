/**
 * Offline page Reconnect: checks the connection, says when still offline.
 * The pure decision lives in mobile/www/reconnect.js (a classic script that
 * offline.html loads), evaluated here the same way a WebView would.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const WWW = resolve(dirname(fileURLToPath(import.meta.url)), '../../../mobile/www');
const load = () => {
  const g = {};
  new Function('globalThis', readFileSync(resolve(WWW, 'reconnect.js'), 'utf8'))(g);
  return g.FBReconnect;
};

describe('offline Reconnect decision', () => {
  it('probe ok: navigate', () => {
    const d = load().decide({ ok: true });
    expect(d.navigate).toBe(true);
    expect(d.enableButton).toBe(false);
  });
  it('probe fail: stay, say still offline, re-enable the button', () => {
    const d = load().decide({ ok: false });
    expect(d.navigate).toBe(false);
    expect(d.enableButton).toBe(true);
    expect(d.status).toMatch(/still seems offline/i);
    expect(d.status).toMatch(/try again/i);
  });
  it('timeout: stay, say still offline, re-enable the button', () => {
    const d = load().decide({ ok: false, timedOut: true });
    expect(d.navigate).toBe(false);
    expect(d.enableButton).toBe(true);
    expect(d.status).toMatch(/still seems offline/i);
  });
  it('garbage or missing probe result never navigates', () => {
    expect(load().decide(undefined).navigate).toBe(false);
    expect(load().decide({}).navigate).toBe(false);
  });
  it('probe: fetch reject and abort resolve to not-ok; 8s cap; no-store', async () => {
    const R = load();
    expect(R.TIMEOUT_MS).toBeLessThanOrEqual(8000);
    let init;
    const ok = await R.probe(async (u, i) => { init = i; return {}; });
    expect(ok.ok).toBe(true);
    expect(init.cache).toBe('no-store');
    expect((await R.probe(async () => { throw new TypeError('offline'); })).ok).toBe(false);
    const slow = await R.probe((u, i) => new Promise((_, rej) => i.signal.addEventListener('abort', () => rej(new Error('abort')))), 20);
    expect(slow).toEqual({ ok: false, timedOut: true });
  });
  it('offline.html wires it: destination unchanged, aria-disabled, polite status', () => {
    const html = readFileSync(resolve(WWW, 'offline.html'), 'utf8');
    expect(html).toContain('src="reconnect.js"');
    expect(html).toContain("'https://focusbro.net/'");
    expect(html).toContain('aria-disabled');
    expect(html).toMatch(/id="reconnectStatus"[^>]*aria-live="polite"/);
    expect(html).toContain('Reconnect to FocusBro');
  });
});
