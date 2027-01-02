/**
 * startGuest on /me/: the /auth/guest fetch is aborted at the 15 s deadline, a late reply
 * is ignored (no ANONYMOUS / DOM change), and Retry never starts a second creation
 * while one is in flight.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderMePage } from '../me.js';

function extractFunction(source, name) {
  const start = source.indexOf('function ' + name + '(');
  if (start === -1) throw new Error('function ' + name + ' not found in page');
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') { depth--; if (depth === 0) return source.slice(start, i + 1); }
  }
  throw new Error('unbalanced braces extracting ' + name);
}

function harness(fetchImpl) {
  const dom = [];
  const body = extractFunction(renderMePage(), 'startGuest');
  const factory = new Function(
    'fetch', 'el', 'show', 'hide', 'AbortController',
    'var ANONYMOUS = true, GUEST = false;\n' + body +
      '\nreturn { startGuest: startGuest, state: function () { return { ANONYMOUS: ANONYMOUS, GUEST: GUEST }; } };'
  );
  const api = factory(fetchImpl, (id) => id, (n) => dom.push('show:' + n), (n) => dom.push('hide:' + n), AbortController);
  return { ...api, dom };
}

afterEach(() => { vi.useRealTimers(); });

describe('startGuest deadline, late reply and single flight', () => {
  it('aborts the fetch at 15 s and a late reply cannot flip ANONYMOUS or the DOM', async () => {
    vi.useFakeTimers();
    let signal;
    let lateReply;
    const h = harness((url, init) => {
      signal = init.signal;
      return new Promise((resolve) => { lateReply = () => resolve({ ok: true, status: 201, json: () => Promise.resolve({ ok: 1 }) }); });
    });
    const p = h.startGuest().catch((e) => e);
    await vi.advanceTimersByTimeAsync(15001);
    expect(signal.aborted).toBe(true);
    lateReply();
    const err = await p;
    expect(err.name).toBe('TimeoutError');
    expect(h.state().ANONYMOUS).toBe(true);
    expect(h.state().GUEST).toBe(false);
    expect(h.dom).toEqual([]);
  });

  it('Retry while the first guest creation is in flight joins it: one fetch', async () => {
    let calls = 0;
    let finish;
    const h = harness(() => { calls++; return new Promise((r) => { finish = () => r({ ok: true, status: 201, json: () => Promise.resolve({}) }); }); });
    const a = h.startGuest();
    const b = h.startGuest();
    expect(calls).toBe(1);
    finish();
    await Promise.all([a, b]);
    expect(h.state().GUEST).toBe(true);
    const c = h.startGuest();
    finish();
    await c;
    expect(calls).toBe(2);
  });

  it('every Retry sends the same attempt key until one succeeds, then a new one', async () => {
    const keys = [];
    let fail = true;
    const h = harness((url, init) => {
      keys.push(JSON.parse(init.body).attempt_key);
      return Promise.resolve(fail ? { ok: false, status: 503, json: () => Promise.resolve({}) } : { ok: true, status: 201, json: () => Promise.resolve({}) });
    });
    await h.startGuest().catch(() => {});
    await h.startGuest().catch(() => {});
    fail = false;
    await h.startGuest();
    await h.startGuest();
    expect(keys[0]).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).toBe(keys[0]);
    expect(keys[3]).not.toBe(keys[0]);
  });
});
