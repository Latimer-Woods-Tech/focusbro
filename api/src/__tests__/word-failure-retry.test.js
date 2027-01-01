/**
 * FocusBro /me/ "Give my word": a failed save names the problem (offline, timeout,
 * server error), keeps what the person typed, and offers Retry. Retry resaves.
 */
import { describe, it, expect } from 'vitest';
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
  const src = renderMePage();
  const mk = (value = '') => ({ value, textContent: '' });
  const nodes = {
    commitMsg: mk(), commitErr: mk(), commitRetry: mk(), startAt: mk('in 30 min'),
    repeat: mk('none'), persona: mk('ally'), channel: mk('push'), title: mk('Call the dentist'),
  };
  const el = (id) => nodes[id] || null;
  const shown = (n) => n.shown === true;
  // Older pages have no wordFailure: stub it so the pre-fix giveWord runs and the
  // assertions (not a ReferenceError) fail.
  const names = src.includes('function wordFailure(') ? ['wordFailure', 'giveWord'] : ['giveWord'];
  const body = names.map((n) => extractFunction(src, n)).join('\n');
  const factory = new Function(
    'el', 'fetch', 'authHeaders', 'show', 'hide', 'collectWordEntries', 'ANONYMOUS', 'ATTRIBUTION',
    'startGuest', 'notifyMorningRoutineTicked', 'loadStreak', 'loadList', 'loadKept', 'loadConsent',
    'ensurePush', 'window', 'Intl',
    body + '\nreturn { giveWord };'
  );
  const api = factory(el, fetchImpl, () => ({}), (n) => { n.shown = true; }, (n) => { n.shown = false; },
    () => (nodes.title.value ? [{ title: nodes.title.value }] : []), false, 'test', () => Promise.resolve(),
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
