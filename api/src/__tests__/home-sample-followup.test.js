/**
 * Empty state of the "Your words" home card: a first-time visitor sees the core
 * loop (give a word -> get a follow-up) as a clearly labelled Sample plus a
 * three-step "How it works". The sample is static markup, never saved data, and
 * is hidden once the user has real entries.
 */
import { describe, it, expect } from 'vitest';
import servedHtml from '../html.js';

const card = () => {
  const m = servedHtml.match(/<section class="card" id="homePromise"[\s\S]*?<\/section>/);
  return m ? m[0] : '';
};

describe('home empty state', () => {
  it('shows a labelled Sample follow-up message', () => {
    const m = card().match(/<div[^>]*id="homeSample"[^>]*>([\s\S]*?)<\/div>\s*<div class="home-start"/);
    expect(m, 'homeSample node missing').toBeTruthy();
    expect(m[1]).toMatch(/Sample/);
    expect(m[1]).toMatch(/You said you(?:&rsquo;|')d /);
    expect(m[1]).toMatch(/I did it/);
    expect(m[1]).toMatch(/Not yet/);
    expect(m[1]).not.toMatch(/DONE|LATER|HELP ME START|\btext(s|ing)?\b|\bSMS\b/i);
  });

  it('shows a How it works list of exactly 3 steps', () => {
    const m = card().match(/How it works[\s\S]*?<ol[^>]*>([\s\S]*?)<\/ol>/);
    expect(m, 'how-it-works list missing').toBeTruthy();
    expect((m[1].match(/<li\b/g) || []).length).toBe(3);
    expect(m[1]).toMatch(/I did it/);
    expect(m[1]).toMatch(/Not yet/);
    expect(m[1]).not.toMatch(/DONE|LATER|HELP ME START|\btext(s|ing)?\b|\bSMS\b/i);
  });

  it('hides the sample once real entries exist, and leaves it when none', async () => {
    const src = servedHtml.match(/function loadHomeWords\(\) \{[\s\S]*?\n\}\n(?=function fmtCheckin)/);
    expect(src).toBeTruthy();
    const run = async (commitments) => {
      const mk = () => ({ hidden: false, textContent: '', appendChild() {}, className: '', style: {} });
      const els = { homeWords: mk(), homeSample: mk() };
      const document = { getElementById: (id) => els[id] || null, createElement: mk };
      const fetch = async () => ({ ok: true, json: async () => ({ commitments }) });
      const fn = new Function('document', 'fetch', 'fmtCheckin', src[0] + '\nreturn loadHomeWords;')(document, fetch, () => 'soon');
      fn();
      await new Promise((r) => setTimeout(r, 0));
      return els.homeSample.hidden;
    };
    expect(await run([])).toBe(false);
    expect(await run([{ id: 'a', title: 'call mum', status: 'active' }])).toBe(true);
    for (const status of ['kept', 'released', 'paused']) {
      expect(await run([{ id: 'b', title: 'call mum', status }]), status).toBe(true);
    }
  });
});
