/**
 * Offline page Retry, wired the way offline.html wires it: Retry while offline stays
 * put with the still-offline message; Retry when reachable navigates.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const WWW = resolve(dirname(fileURLToPath(import.meta.url)), '../../../mobile/www');
const html = readFileSync(resolve(WWW, 'offline.html'), 'utf8');
const wiring = html.slice(html.indexOf('var rBtn ='), html.indexOf('var phases'));

function run(fetchImpl) {
  const g = {};
  new Function('globalThis', readFileSync(resolve(WWW, 'reconnect.js'), 'utf8'))(g);
  const btn = { disabled: false, setAttribute() {}, addEventListener(e, f) { if (e === 'click') btn.click = f; } };
  const status = { textContent: '' };
  const els = { reconnectBtn: btn, reconnectStatus: status };
  const win = { FBReconnect: g.FBReconnect, fetch: { bind: () => fetchImpl }, location: { href: '' }, addEventListener() {} };
  new Function('document', 'window', wiring)({ getElementById: (i) => els[i] }, win);
  return { btn, status, win };
}
const tick = () => new Promise((r) => setTimeout(r, 10));

describe('offline page Retry', () => {
  it('labels the button Retry', () => {
    expect(html).toMatch(/id="reconnectBtn"[^>]*>Retry\b/);
  });
  it('while still offline it stays on the page and says so', async () => {
    const r = run(() => Promise.reject(new TypeError('offline')));
    r.btn.click(); await tick();
    expect(r.win.location.href).toBe('');
    expect(r.status.textContent).toMatch(/still seems offline/i);
    expect(r.btn.disabled).toBe(false);
  });
  it('when reachable it navigates', async () => {
    const r = run(() => Promise.resolve({}));
    r.btn.click(); await tick();
    expect(r.win.location.href).toBe('https://focusbro.net/');
  });
});
