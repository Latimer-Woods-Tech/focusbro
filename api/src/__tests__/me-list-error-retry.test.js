/**
 * FocusBro — /me/ commitments list must not fail silently.
 * loadList() used to end in `.catch(function () {})`: a 5xx, offline or
 * non-OK response left a blank list with no message. It now shows a named
 * error with a Retry button in an aria-live region; a successful retry clears it.
 * Write actions (pause shown here) show a message when a non-OK reply has none.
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
  const nodes = { listErr: { innerHTML: '' }, listRetry: null };
  const log = { rendered: null, signin: 0 };
  const el = (id) => {
    if (id === 'listRetry') {
      return /id="listRetry"/.test(nodes.listErr.innerHTML)
        ? { addEventListener: (_e, fn) => { nodes.listRetry = fn; } } : null;
    }
    return nodes[id] || null;
  };
  // Older pages have no showListError/clearListError: stub them so the
  // pre-fix loadList runs and the assertions (not a ReferenceError) fail.
  const names = ['loadList', 'pause', 'resolve', 'snooze'];
  if (src.includes('function showListError(')) names.unshift('showListError', 'clearListError');
  const body = names.map((n) => extractFunction(src, n)).join('\n');
  const factory = new Function(
    'el', 'fetch', 'authHeaders', 'loadStreak', 'loadKept', 'renderList', 'updateFirstRun', 'landOnWord', 'toSignin', 'document', 'window',
    body + '\nreturn { loadList, pause, resolve, snooze };'
  );
  const msgHost = { textContent: '', className: '' };
  const api = factory(el, fetchImpl, () => ({}), () => {}, () => {}, (c) => { log.rendered = c; }, () => {}, () => {},
    () => { log.signin++; }, { querySelector: () => msgHost }, {});
  return { api, nodes, log, msgHost };
}

const res = (status, json) => ({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(json) });
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('/me/ commitments list load failure', () => {
  it('shows a named error and a Retry button on a 5xx, and Retry recovers', async () => {
    let calls = 0;
    const h = harness(() => (++calls === 1
      ? Promise.resolve(res(503, {}))
      : Promise.resolve(res(200, { commitments: [{ id: 'a' }] }))));
    await h.api.loadList();
    expect(h.nodes.listErr.innerHTML).toContain('Could not load your commitments just now');
    expect(h.nodes.listErr.innerHTML).toMatch(/<button type="button" id="listRetry">Retry<\/button>/);
    expect(h.log.rendered).toBeNull();
    h.nodes.listRetry();
    await flush();
    expect(h.log.rendered).toEqual([{ id: 'a' }]);
    expect(h.nodes.listErr.innerHTML).toBe('');
  });

  it('shows the error on a network failure', async () => {
    const h = harness(() => Promise.reject(new Error('offline')));
    await h.api.loadList();
    expect(h.nodes.listErr.innerHTML).toContain('Retry');
  });

  it('routes a 401 to the existing sign-in path, not the generic error', async () => {
    const h = harness(() => Promise.resolve(res(401, {})));
    await h.api.loadList();
    expect(h.log.signin).toBe(1);
    expect(h.nodes.listErr.innerHTML).toBe('');
  });

  it('the page has a polite live region for the error', () => {
    expect(renderMePage()).toContain('<div id="listErr" aria-live="polite"></div>');
  });

  it('a write action that fails with an empty body now says so', async () => {
    const h = harness(() => Promise.resolve(res(502, {})));
    h.api.pause('abc');
    await flush();
    expect(h.msgHost.textContent).toBe('Could not pause that just now — try again.');
    expect(h.msgHost.className).toBe('msg err');
  });

  it('a check-in that fails with an empty body now says so', async () => {
    const h = harness(() => Promise.resolve(res(500, {})));
    h.api.resolve('abc', 'kept');
    await flush();
    expect(h.msgHost.textContent).toBe('Could not check in just now — try again.');
    expect(h.msgHost.className).toBe('msg err');
  });

  it('a snooze that fails with an empty body now says so', async () => {
    const h = harness(() => Promise.resolve(res(500, {})));
    h.api.snooze('abc');
    await flush();
    expect(h.msgHost.textContent).toBe('Could not snooze just now — try again.');
    expect(h.msgHost.className).toBe('msg err');
  });
});
