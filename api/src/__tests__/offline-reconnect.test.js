/**
 * Offline page Reconnect: checks the connection, says when still offline.
 * The pure decision lives in mobile/www/reconnect.js (a classic script that
 * offline.html loads), evaluated here the same way a WebView would.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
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
    expect(slow).toEqual({ ok: false, timedOut: true, reason: 'timeout' });
  });
  it('online during a check: the back status is shown and the button stays usable', () => {
    const R = load();
    expect(R.BACK_STATUS).toBe('Connection is back. Tap Reconnect when you are ready.');
  });
  it('superseded failed probe keeps the back status, never says still offline, re-enables', () => {
    const R = load();
    for (const res of [{ ok: false }, { ok: false, timedOut: true }]) {
      const d = R.decide(res, true);
      expect(d.navigate).toBe(false);
      expect(d.enableButton).toBe(true);
      expect(d.status).toBe(R.BACK_STATUS);
      expect(d.status).not.toMatch(/still seems offline/i);
    }
  });
  it('superseded ok probe still navigates (the person tapped Reconnect)', () => {
    expect(load().decide({ ok: true }, true).navigate).toBe(true);
  });
  it('offline.html does not suppress the online status while checking and marks the check superseded', () => {
    const html = readFileSync(resolve(WWW, 'offline.html'), 'utf8');
    expect(html).not.toMatch(/if \(!checking\) rStatus/);
    expect(html).toContain('superseded = true');
    expect(html).toContain('FBReconnect.BACK_STATUS');
  });
  it('offline.html wires it: destination unchanged, aria-disabled, polite status', () => {
    const html = readFileSync(resolve(WWW, 'offline.html'), 'utf8');
    expect(html).toContain('src="reconnect.js"');
    expect(html).toContain("'https://focusbro.net/'");
    expect(html).toContain('aria-disabled');
    expect(html).toMatch(/id="reconnectStatus"[^>]*aria-live="polite"/);
    expect(html).toContain('Reconnect to FocusBro');
  });

  describe('probe timeout is a hard cap', () => {
    afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

    it('(a) a fetch that never settles, with no AbortController, times out at 8 s', async () => {
      vi.useFakeTimers();
      vi.stubGlobal('AbortController', undefined);
      const R = load();
      let out;
      R.probe(() => new Promise(() => {})).then((r) => { out = r; });
      await vi.advanceTimersByTimeAsync(7999);
      expect(out).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(out).toEqual({ ok: false, timedOut: true, reason: 'timeout' });
      expect(R.decide(out).navigate).toBe(false);
    });

    it('(b) a fetch that resolves after the timeout is ignored: no navigation', async () => {
      vi.useFakeTimers();
      const R = load();
      let late;
      let out;
      R.probe(() => new Promise((res) => { late = res; })).then((r) => { out = r; });
      await vi.advanceTimersByTimeAsync(8000);
      late({});
      await vi.advanceTimersByTimeAsync(1);
      expect(out).toEqual({ ok: false, timedOut: true, reason: 'timeout' });
      expect(R.decide(out).navigate).toBe(false);
    });

    it('(c) a fetch that resolves before 8 s is still ok', async () => {
      vi.useFakeTimers();
      const R = load();
      let out;
      R.probe(() => new Promise((res) => setTimeout(() => res({}), 3000))).then((r) => { out = r; });
      await vi.advanceTimersByTimeAsync(3000);
      expect(out).toEqual({ ok: true });
      await vi.advanceTimersByTimeAsync(10000);
      expect(out).toEqual({ ok: true });
    });
  });
});
