/**
 * R8-FB-1 (test-leader-vm): home tap targets and skip link + <main> + 44px nav
 * links on terms/about/contact. Source-level (CSS text / markup), not a render verdict.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import servedHtml from '../html.js';
import worker from '../index.js';

const stmt = { bind() { return stmt; }, first: async () => null, all: async () => ({ results: [] }), run: async () => ({ success: true }) };
const env = { JWT_SECRET: 'test-secret', BUILD_SHA: 'r8', KV_CACHE: { get: async () => null, put: async () => {} }, DB: { prepare: () => stmt } };
const served = async (f) => (await worker.fetch(new Request(`https://focusbro.net/${f}`), env, { waitUntil() {} })).text();
const read = (p) => readFileSync(new URL(`../../../public/${p}`, import.meta.url), 'utf8');
const home = read('index.html');

function r8Css(html) {
  const i = html.indexOf('/* R8 tap targets */');
  expect(i, 'R8 tap-target CSS block present').toBeGreaterThan(-1);
  return html.slice(i, html.indexOf('</style>', i)).replace(/\/\*[\s\S]*?\*\//g, '');
}
const rules = (css) => [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => ({ sel: m[1].split(',').map((s) => s.trim()), body: m[2] }));
function px(sel, prop, css) {
  let v = 0;
  for (const r of rules(css)) if (r.sel.includes(sel)) { const m = r.body.match(new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([\\d.]+)px`)); if (m) v = parseFloat(m[1]); }
  return v;
}

describe('home page tap targets', () => {
  it('.btn min-height 44', () => { expect(px('.btn', 'min-height', r8Css(home))).toBeGreaterThanOrEqual(44); });
  it('.btn-sm is not left below 44 by its own later rule', () => { expect(px('.btn-sm', 'min-height', r8Css(home))).toBeGreaterThanOrEqual(44); });
  it('fidget toolbar buttons are 44px high and wide', () => {
    const css = r8Css(home);
    expect(px('.fidget-toolbar button', 'min-height', css)).toBeGreaterThanOrEqual(44);
    expect(px('.fidget-toolbar button', 'min-width', css)).toBeGreaterThanOrEqual(44);
  });
  it('volume slider hit area is 44px high, thumb 24+', () => {
    const css = r8Css(home);
    const r = rules(css).filter((x) => x.sel.includes('.sound-volume input[type="range"]')).map((x) => x.body).join(';');
    expect(r).toMatch(/background-clip:\s*content-box/);
    const h = +(r.match(/(?:^|[;\s])height:\s*([\d.]+)px/) || [0, 0])[1];
    const pad = +(r.match(/padding:\s*([\d.]+)px/) || [0, 0])[1];
    expect(h + 2 * pad).toBeGreaterThanOrEqual(44);
    expect(px('.sound-volume input[type="range"]::-webkit-slider-thumb', 'width', css)).toBeGreaterThanOrEqual(24);
    expect(px('.sound-volume input[type="range"]::-moz-range-thumb', 'width', css)).toBeGreaterThanOrEqual(24);
  });
  it('no !important background shorthand on the slider resets background-clip (thin track, padded hit area)', () => {
    const all = rules(home.slice(0, home.indexOf('</style>', home.indexOf('/* R8 tap targets */'))))
      .filter((r) => r.sel.includes('.sound-volume input[type="range"]'));
    for (const r of all) expect(r.body, r.sel.join()).not.toMatch(/(?:^|[;\s])background\s*:[^;]*!important/);
  });
  it('served html.js carries the same block (regenerated)', () => { expect(servedHtml).toBe(home); });
});

describe.each(['terms.html', 'about.html', 'contact.html'])('%s', (f) => {
  describe.each([['public file', async () => read(f)], ['served by worker', () => served(f)]])('%s', (_n, load) => {
    it('skip link first, targets #main, same pattern as privacy', async () => {
      const html = await load();
      const body = html.slice(html.indexOf('<body'));
      expect(body.match(/<a\b[^>]*>/)[0]).toMatch(/class="skip"[^>]*href="#main"/);
      expect(body).toMatch(/<a class="skip" href="#main">Skip to main content<\/a>/);
      expect(html).toMatch(/\.skip\{position:absolute;left:-9999px/);
      expect(html).toMatch(/\.skip:focus\{[^}]*min-height:44px/);
    });
    it('exactly one <main id="main"> holding the h1', async () => {
      const body = await load();
      expect((body.match(/<main\b/g) || []).length).toBe(1);
      expect(body).toMatch(/<main id="main">/);
      expect(body.indexOf('<main')).toBeLessThan(body.indexOf('<h1'));
      expect(body.indexOf('<h1')).toBeLessThan(body.indexOf('</main>'));
    });
    it('nav links are 44px targets, scoped to nav', async () => {
      expect(await load()).toMatch(/nav a\s*\{[^}]*min-height:\s*44px/);
    });
    it('no refund wording added', async () => { expect((await load()).toLowerCase()).not.toContain('refund'); });
  });
});
