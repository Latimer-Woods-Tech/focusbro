/**
 * Footer and privacy nav use real separators (not "|" text) and the header
 * status pills explain themselves.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import worker from '../index.js';
import servedHtml from '../html.js';

const stmt = { bind() { return stmt; }, first: async () => null, all: async () => ({ results: [] }), run: async () => ({ success: true }) };
const env = { JWT_SECRET: 'test-secret', BUILD_SHA: 'abcdef0123456789', KV_CACHE: { get: async () => null, put: async () => {} }, DB: { prepare: () => stmt } };

function textNodes(fragment) {
  return fragment.replace(/<(script|style)[\s\S]*?<\/\1>/g, '').split(/<[^>]+>/).map((t) => t.replace(/&nbsp;/g, ' ').trim()).filter(Boolean);
}
const pipeResidue = (fragment) => textNodes(fragment).filter((t) => t.includes('|'));
function footer(html) { const m = html.match(/<footer class="footer"[\s\S]*?<\/footer>/); expect(m, 'footer present').toBeTruthy(); return m[0]; }
function nav(html) { const m = html.match(/<nav[\s\S]*?<\/nav>/); expect(m, 'nav present').toBeTruthy(); return m[0]; }
const get = async (path) => (await worker.fetch(new Request(`https://focusbro.net${path}`), env, { waitUntil() {} })).text();

describe('footer separators are not text', () => {
  it('source footer has no "|" text and keeps its links and notice wording', () => {
    const f = footer(readFileSync(new URL('../../../public/index.html', import.meta.url), 'utf8'));
    expect(pipeResidue(f)).toEqual([]);
    for (const h of ['/about.html', '/guides/', '/me/', '/privacy.html', '/terms.html', '/contact.html', '/account/delete']) expect(f).toContain(`href="${h}"`);
    expect(f).toContain('Local data stays in your browser by default. No ads, no tracking cookies.');
  });
  it('served / footer has no "|" text', async () => {
    expect(pipeResidue(footer(await get('/')))).toEqual([]);
    expect(pipeResidue(footer(servedHtml))).toEqual([]);
  });
  it('served /privacy.html nav has no "|" text and keeps its links', async () => {
    const html = await get('/privacy.html');
    expect(pipeResidue(nav(html))).toEqual([]);
    expect(nav(html)).toContain('href="/terms.html"');
    const pub = readFileSync(new URL('../../../public/privacy.html', import.meta.url), 'utf8');
    expect(pipeResidue(nav(pub))).toEqual([]);
  });
});

describe('header status pills explain themselves', () => {
  it('Zen button has an explanatory aria-label and title', () => {
    const m = servedHtml.match(/<button class="zen-btn"[^>]*>/);
    expect(m).toBeTruthy();
    expect(m[0]).toMatch(/aria-label="[^"]*Zen[^"]*hide[^"]*"/i);
    expect(m[0]).toMatch(/title="/);
  });
  for (const id of ['awakePill', 'presencePill']) {
    it(`${id} has a title and an in-DOM explanation`, () => {
      const start = servedHtml.indexOf(`id="${id}"`);
      expect(start).toBeGreaterThan(0);
      expect(servedHtml.slice(start - 120, start + 400)).toMatch(/title="[^"]{12,}"/);
      expect(servedHtml.slice(start, start + 700)).toMatch(/<span class="sr-only">[^<]{12,}<\/span>/);
    });
  }

  it('the keep-awake explanation does not promise the screen is kept on (wake lock can be unsupported or denied)', () => {
    const start = servedHtml.indexOf('id="awakePill"');
    const block = servedHtml.slice(start - 120, start + 900);
    const title = block.match(/title="([^"]*)"/)[1];
    const sr = block.match(/<span class="sr-only">([^<]*)<\/span>/)[1];
    for (const t of [title, sr]) {
      expect(t).toMatch(/trying to keep/i);
      expect(t).not.toMatch(/is keeping your screen|is kept on|kept on,/i);
    }
  });

  it('Zen label says what Zen hides (incl. the top row with Pomodoro and Tasks), not "everything except"', () => {
    const btn = servedHtml.match(/<button class="zen-btn"[^>]*>/)[0];
    const label = btn.match(/aria-label="([^"]*)"/)[1];
    const title = btn.match(/title="([^"]*)"/)[1];
    for (const t of [label, title]) {
      expect(t).not.toMatch(/except Pomodoro|except the Pomodoro/i);
      expect(t).toMatch(/hides?/i);
      expect(t).toMatch(/sidebar/i);
      expect(t).toMatch(/top row/i);
    }
    const js = servedHtml.match(/function toggleZen\(\) \{[\s\S]*?\n\}/)[0];
    expect(js).not.toMatch(/except Pomodoro/i);
    expect(js).toMatch(/aria-label/);
  });

  it('Focus pill is a plain label: no status dot, no claim of live state', () => {
    const start = servedHtml.indexOf('id="presencePill"');
    const block = servedHtml.slice(start, servedHtml.indexOf('id="offlinePill"'));
    expect(block).not.toMatch(/status-dot/);
    expect(block).not.toMatch(/protection (is )?active|session .{0,20}active/i);
    expect(block).toMatch(/does not show/i);
    expect(servedHtml).not.toMatch(/#presencePill \.status-dot/);
  });
});
