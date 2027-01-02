/**
 * FocusBro /me/ "Give my word": a failed save names the problem (offline, timeout,
 * server error), keeps what the person typed, and offers Retry. Retry resaves.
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

function harness(fetchImpl, { anonymous = false, startGuest = () => Promise.resolve(), entries = null } = {}) {
  const src = renderMePage();
  const mk = (value = '') => ({ value, textContent: '' });
  const nodes = {
    commitMsg: mk(), commitErr: mk(), commitRetry: mk(), commitSubmit: mk(), startAt: mk('in 30 min'),
    repeat: mk('none'), persona: mk('ally'), channel: mk('push'), title: mk('Call the dentist'),
  };
  const el = (id) => nodes[id] || null;
  const shown = (n) => n.shown === true;
  const body = extractFunction(src, 'giveWord');
  const factory = new Function(
    'el', 'fetch', 'authHeaders', 'show', 'hide', 'collectWordEntries', 'ANONYMOUS', 'ATTRIBUTION',
    'startGuest', 'notifyMorningRoutineTicked', 'loadStreak', 'loadList', 'loadKept', 'loadConsent',
    'ensurePush', 'window', 'Intl',
    body + '\nreturn { giveWord };'
  );
  const api = factory(el, fetchImpl, () => ({}), (n) => { if (n) n.shown = true; }, (n) => { if (n) n.shown = false; },
    () => (entries || (nodes.title.value ? [{ title: nodes.title.value }] : [])), anonymous, 'test', startGuest,
    () => {}, () => {}, () => {}, () => {}, () => {}, () => {}, {}, Intl);
  return { api, nodes, shown };
}

const res = (status, json) => ({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(json) });

describe('Give my word failure states', () => {
  it('a network failure says offline, keeps the input, shows Retry', async () => {
    const h = harness(() => Promise.reject(new TypeError('Failed to fetch')));
    await h.api.giveWord();
    expect(h.nodes.commitErr.textContent).toMatch(/offline/i);
    expect(h.nodes.commitErr.textContent).not.toMatch(/Failed to fetch/);
    expect(h.nodes.title.value).toBe('Call the dentist');
    expect(h.shown(h.nodes.commitRetry)).toBe(true);
  });

  it('a 5xx names a server problem, differs from offline, keeps the input, shows Retry', async () => {
    const off = harness(() => Promise.reject(new TypeError('x')));
    await off.api.giveWord();
    const h = harness(() => Promise.resolve(res(503, {})));
    await h.api.giveWord();
    expect(h.nodes.commitErr.textContent).toMatch(/server problem/i);
    expect(h.nodes.commitErr.textContent).not.toBe(off.nodes.commitErr.textContent);
    expect(h.nodes.title.value).toBe('Call the dentist');
    expect(h.shown(h.nodes.commitRetry)).toBe(true);
  });

  it('a timeout says it took too long', async () => {
    const h = harness(() => { const e = new Error('aborted'); e.name = 'AbortError'; return Promise.reject(e); });
    await h.api.giveWord();
    expect(h.nodes.commitErr.textContent).toMatch(/took too long/i);
    expect(h.shown(h.nodes.commitRetry)).toBe(true);
  });

  it('a 4xx keeps the server message and offers no Retry', async () => {
    const h = harness(() => Promise.resolve(res(400, { error: 'Pick a later time.' })));
    await h.api.giveWord();
    expect(h.nodes.commitErr.textContent).toBe('Pick a later time.');
    expect(h.shown(h.nodes.commitRetry)).toBe(false);
  });

  it('Retry after the fault clears saves and clears the error', async () => {
    let n = 0;
    const h = harness(() => (++n === 1 ? Promise.resolve(res(500, {})) : Promise.resolve(res(201, { message: 'Got it' }))));
    await h.api.giveWord();
    expect(h.shown(h.nodes.commitRetry)).toBe(true);
    await h.api.giveWord();
    expect(h.shown(h.nodes.commitRetry)).toBe(false);
    expect(h.shown(h.nodes.commitErr)).toBe(false);
    expect(h.nodes.commitMsg.textContent).toBe('Got it');
  });

  it('the page has a Retry button next to the error', () => {
    expect(renderMePage()).toMatch(/<button type="button" class="hidden" id="commitRetry">Retry<\/button>/);
  });
});

afterEach(() => { vi.useRealTimers(); });
const flushAll = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

describe('Give my word: guest, in-flight, idempotency, deadline', () => {
  it('a failed guest start offline is named and offers Retry', async () => {
    const h = harness(() => Promise.resolve(res(201, {})), {
      anonymous: true, startGuest: () => Promise.reject(new TypeError('Failed to fetch')),
    });
    await h.api.giveWord();
    expect(h.nodes.commitErr.textContent).toMatch(/offline/i);
    expect(h.nodes.commitErr.textContent).not.toMatch(/Failed to fetch/);
    expect(h.shown(h.nodes.commitRetry)).toBe(true);
  });

  it('a guest start 5xx is named as a server problem with Retry', async () => {
    const h = harness(() => Promise.resolve(res(201, {})), {
      anonymous: true, startGuest: () => { const e = new Error('Could not start'); e.status = 503; return Promise.reject(e); },
    });
    await h.api.giveWord();
    expect(h.nodes.commitErr.textContent).toMatch(/server problem/i);
    expect(h.shown(h.nodes.commitRetry)).toBe(true);
  });

  it('while a request is in flight, a second submit or Retry sends nothing and buttons are disabled', async () => {
    let release;
    let calls = 0;
    const h = harness(() => { calls++; return new Promise((r) => { release = () => r(res(201, { message: 'Got it' })); }); });
    const first = h.api.giveWord();
    await flushAll();
    expect(h.nodes.commitSubmit.disabled).toBe(true);
    expect(h.nodes.commitRetry.disabled).toBe(true);
    await h.api.giveWord();
    await h.api.giveWord();
    expect(calls).toBe(1);
    release();
    await first;
    expect(h.nodes.commitSubmit.disabled).toBe(false);
    expect(h.nodes.commitRetry.disabled).toBe(false);
  });

  it('every retry of one submission reuses one idempotency key; a new submission gets a new one', async () => {
    const keys = [];
    let n = 0;
    const h = harness((url, init) => {
      keys.push(JSON.parse(init.body).idempotency_key);
      return Promise.resolve(++n < 3 ? res(503, {}) : res(201, { message: 'Got it' }));
    });
    await h.api.giveWord();
    await h.api.giveWord();
    await h.api.giveWord();
    expect(keys[0]).toBeTruthy();
    expect(new Set(keys).size).toBe(1);
    h.nodes.title.value = 'Call the dentist'; h.nodes.startAt.value = 'in 30 min';
    await h.api.giveWord();
    expect(keys[3]).toBeTruthy();
    expect(keys[3]).not.toBe(keys[0]);
  });

  it('one 15 s deadline covers the body read too, with no AbortController', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('AbortController', undefined);
    const h = harness(() => Promise.resolve({ ok: true, status: 200, json: () => new Promise(() => {}) }));
    const p = h.api.giveWord();
    await vi.advanceTimersByTimeAsync(15001);
    await p;
    vi.unstubAllGlobals();
    expect(h.nodes.commitErr.textContent).toMatch(/took too long/i);
    expect(h.shown(h.nodes.commitRetry)).toBe(true);
    expect(h.nodes.title.value).toBe('Call the dentist');
  });
  it('two slots with the same title get different idempotency keys', async () => {
    const keys = [];
    let n = 0;
    const h = harness((url, init) => { keys.push(JSON.parse(init.body).idempotency_key); return ++n === 1 ? Promise.reject(new TypeError('lost reply')) : Promise.resolve(res(201, { message: 'Got it' })); },
      { entries: [{ id: 'title', title: 'Call the dentist' }, { id: 'title2', title: 'Call the dentist' }] });
    await h.api.giveWord();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[0]).not.toBe(keys[1]);
  });
  it('B commits but its reply is lost, A saves, slots compact: the retry reuses B\'s original key', async () => {
    const sent = [];
    const entries = [{ id: 'title', title: 'Word A' }, { id: 'title2', title: 'Word B' }];
    const h = harness((url, init) => {
      const b = JSON.parse(init.body);
      sent.push({ title: b.title, key: b.idempotency_key });
      return b.title === 'Word B' && sent.length === 2 ? Promise.reject(new TypeError('lost reply')) : Promise.resolve(res(201, { message: 'Got it' }));
    }, { entries });
    h.nodes.title.value = 'Word A';
    h.nodes.title2 = { value: 'Word B', textContent: '' };
    h.nodes.title3 = { value: '', textContent: '' };
    await h.api.giveWord();
    const bFirst = sent.find((x) => x.title === 'Word B');
    expect(bFirst.key).toBeTruthy();
    // compaction moved B into the first slot, so the next read sees B at slot 'title'
    expect(h.nodes.title.value).toBe('Word B');
    entries.length = 0;
    entries.push({ id: 'title', title: h.nodes.title.value });
    await h.api.giveWord();
    const retry = sent[sent.length - 1];
    expect(retry.title).toBe('Word B');
    expect(retry.key).toBe(bFirst.key);
  });
});
