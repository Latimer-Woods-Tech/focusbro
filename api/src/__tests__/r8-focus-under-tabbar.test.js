/**
 * R8-FB-3 (test-leader-vm): keyboard focus must not land under the fixed mobile
 * bottom tab bar (56px + safe area). Source-level CSS text on the home page and
 * the worker-served response; not a render verdict.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import worker from '../index.js';

const stmt = { bind() { return stmt; }, first: async () => null, all: async () => ({ results: [] }), run: async () => ({ success: true }) };
const env = { JWT_SECRET: 'test-secret', BUILD_SHA: 'r8', KV_CACHE: { get: async () => null, put: async () => {} }, DB: { prepare: () => stmt } };
const served = async (f) => (await worker.fetch(new Request(`https://focusbro.net/${f}`), env, { waitUntil() {} })).text();
const home = readFileSync(new URL('../../../public/index.html', import.meta.url), 'utf8');
const FOCUSABLES = ['a', 'button', 'input', 'select', 'textarea', '[tabindex]', 'summary'];

function checks(html) {
  const i = html.indexOf('/* R8 focus under tab bar */');
  expect(i, 'R8 focus CSS block present').toBeGreaterThan(-1);
  const css = html.slice(i, html.indexOf('</style>', i)).replace(/\/\*[\s\S]*?\*\//g, '');
  expect(css).toMatch(/@media\s*\(max-width:\s*680px\)/);
  const pad = css.match(/html\s*\{[^}]*scroll-padding-bottom:\s*calc\(([^;}]*)\)/);
  expect(pad, 'html scroll-padding-bottom').toBeTruthy();
  expect(pad[1]).toMatch(/56px/);
  expect(pad[1]).toMatch(/env\(safe-area-inset-bottom/);
  const m = css.match(/([^{}]+)\{[^}]*scroll-margin-bottom:\s*calc\(([^;}]*)\)/);
  expect(m, 'focusable scroll-margin-bottom').toBeTruthy();
  const sels = m[1].split(',').map((s) => s.trim());
  for (const f of FOCUSABLES) expect(sels, f).toContain(f);
  expect(m[2]).toMatch(/56px/);
  expect(m[2]).toMatch(/env\(safe-area-inset-bottom/);
}

describe('focus not hidden under the fixed bottom tab bar', () => {
  it('public/index.html', () => checks(home));
  it('worker-served /', async () => { checks(await served('')); });
  it('worker-served /index.html', async () => { checks(await served('index.html')); });
  it('bar is still 56px high (the value the padding must cover)', () => {
    expect(home).toMatch(/\.app-nav \{[^}]*height:\s*56px/);
  });
});
