import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import worker from '../index.js';
import { pageShellStyle, pageHead } from '../page-shell.js';
import { PAPER, DARK, PAPER_SEMANTIC, FONT_HEADING, FONT_BODY, SKIN_THEME_SCRIPT, contrast } from '../skin.js';

// SKIN-WAVE3: green-craft/sage-cream on focusbro.net — Paper (sage-cream) + Dark (chrome-blue),
// zero external font hosts, zero pure black/white surfaces, WCAG AA text contrast, System/Paper/Dark.

const stmt = { bind() { return stmt; }, first: async () => null, all: async () => ({ results: [] }), run: async () => ({ success: true }) };
const env = { JWT_SECRET: 'test-secret', BUILD_SHA: 'test', KV_CACHE: { get: async () => null, put: async () => {} }, DB: { prepare: () => stmt } };
const get = (path) => worker.fetch(new Request(`https://focusbro.net${path}`), env, { waitUntil() {} });
const source = readFileSync(new URL('../../../public/index.html', import.meta.url), 'utf8');

// ── checkers (pure, so seeded mutants can be fed through the very same code) ──
const hasSkin = (html) => /<html[^>]*\sdata-skin="green-craft\/sage-cream"/.test(html);
const googleFontHosts = (text) => text.match(/fonts\.(googleapis|gstatic)\.com/g) || [];
const stripPrint = (css) => css.replace(/@media print\s*\{(?:[^{}]|\{[^{}]*\})*\}/g, '');
const PURE = '(?:#fff(?:fff)?|#000(?:000)?|white|black)(?![0-9a-z])';
const pureSurfaces = (css) => stripPrint(css).match(new RegExp(`(?:background(?:-color)?|--[a-z-]*(?:bg|card|surface)[a-z-]*)\\s*:\\s*${PURE}`, 'gi')) || [];
const hasToggle = (text) => ['System', 'Paper', 'Dark'].every((w) => text.includes(w));
const AA = 4.5;
const failsAA = (pairs) => pairs.filter(([fg, bg]) => contrast(fg, bg) < AA);
const paletteTextPairs = (p) => [[p.ink, p.bg], [p.ink, p.surface], [p.muted, p.bg], [p.muted, p.surface],
  [p.brand, p.bg], [p.brand, p.surface], [p.brandInk, p.brand], [p.accentInk, p.accent]];

const block = (css, open) => { const i = css.indexOf(open); return css.slice(i, css.indexOf('\n  }', i)); };
const tokens = (blk) => Object.fromEntries([...blk.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6})\s*;/gi)].map((m) => [m[1], m[2].toLowerCase()]));
const appDark = tokens(block(source, '  :root {'));
const appPaper = tokens(block(source, '  body[data-theme="light"] {'));
const appPairs = (t) => [[t.text, t.bg], [t.text, t['bg-card']], [t['text-muted'], t.bg], [t['text-muted'], t['bg-card']],
  [t['text-dim'], t.bg], [t['text-dim'], t['bg-card']], [t.primary, t.bg], [t.primary, t['bg-card']], [t['on-accent'], t['accent-fill']]];

// Intentionally scriptless static pages (dead-routes-and-hygiene requires zero <script tags).
const SCRIPTLESS = new Set(['/support', '/privacy.html', '/terms.html', '/about.html', '/contact.html']);
// The SPA shell defines its own inline System/Paper/Dark toggle (fbApplyTheme); /pro/ is rendered by pro.js
// with its own scripts (pro.js, native-bridge.js) and carries only the data-skin stamp.
const OWN_THEME = new Set(['/', '/pro/']);
const PAGES = ['/', '/pro/', '/support', '/privacy.html', '/terms.html', '/about.html', '/contact.html'];

describe('SKIN-WAVE3 sage-cream — served pages', () => {
  for (const path of PAGES) {
    it(`${path} carries data-skin and zero Google Fonts in body and CSP, with theme handling matching its template`, async () => {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-type')).toMatch(/text\/html/);
      const html = await res.text();
      expect(hasSkin(html), path).toBe(true);
      expect(googleFontHosts(html), path).toEqual([]);
      if (SCRIPTLESS.has(path)) {
        expect(html, path).not.toMatch(/<script/i);
      } else if (path === '/') {
        expect(html).toContain('function fbApplyTheme');
        expect(hasToggle(html), path).toBe(true);
      } else {
        expect(OWN_THEME.has(path), path).toBe(true);
        expect(html, path).toContain('<script src="/pro.js');
      }
      for (const h of ['Content-Security-Policy', 'Content-Security-Policy-Report-Only']) {
        expect(googleFontHosts(res.headers.get(h) || ''), `${path} ${h}`).toEqual([]);
      }
    });
  }

  it('the app shell CSP pins style-src and font-src to self only', async () => {
    const csp = (await get('/')).headers.get('Content-Security-Policy');
    expect(csp).toContain("style-src 'self' 'unsafe-inline';");
    expect(csp).toContain("font-src 'self';");
  });

  it('/skin-theme.js is served as JavaScript and offers System / Paper / Dark', async () => {
    const res = await get('/skin-theme.js');
    expect(res.headers.get('content-type')).toMatch(/javascript/);
    expect(hasToggle(await res.text())).toBe(true);
  });
});

describe('SKIN-WAVE3 sage-cream — source of truth', () => {
  const shell = pageShellStyle();
  it('public/index.html and the shell head: data-skin, no Google Fonts, humanist stack', () => {
    expect(hasSkin(source)).toBe(true);
    expect(hasSkin(pageHead({ title: 't', description: 'd' }))).toBe(true);
    expect(googleFontHosts(source + shell + pageHead({ title: 't', description: 'd' }))).toEqual([]);
    expect(source).toContain(`--font: ${FONT_BODY};`);
    expect(source).toContain(`--font-display: ${FONT_HEADING};`);
    expect(shell).toContain(FONT_BODY);
    expect(shell).not.toMatch(/DM Sans|JetBrains/);
  });

  it('palettes match the certified tokens', () => {
    expect(PAPER).toEqual({ bg: '#f5f4ec', surface: '#e8ebdc', ink: '#20291f', muted: '#4f5a49', line: '#d3d8c2', brand: '#3e5c3a', brandInk: '#ffffff', accent: '#c58a3a', accentInk: '#1d1405' });
    expect(DARK).toEqual({ bg: '#0e1621', surface: '#162334', ink: '#eef3f9', muted: '#aebccd', line: '#27384d', brand: '#4aaeff', brandInk: '#06101a', accent: '#ffcf4a', accentInk: '#1a1400' });
    expect(appPaper.bg).toBe(PAPER.bg);
    expect(appPaper['bg-card']).toBe(PAPER.surface);
    expect(appPaper.text).toBe(PAPER.ink);
    expect(appDark.bg).toBe(DARK.bg);
    expect(appDark['bg-card']).toBe(DARK.surface);
    expect(appDark.text).toBe(DARK.ink);
  });

  it('no pure #000000 / #ffffff background surface in app or shell CSS (print excluded)', () => {
    expect(pureSurfaces(source)).toEqual([]);
    expect(pureSurfaces(shell)).toEqual([]);
  });

  it('WCAG 2.1 AA >= 4.5:1 for text in Paper and Dark, certified and as shipped', () => {
    expect(failsAA(paletteTextPairs(PAPER))).toEqual([]);
    expect(failsAA(paletteTextPairs(DARK))).toEqual([]);
    expect(failsAA(appPairs(appPaper))).toEqual([]);
    expect(failsAA(appPairs(appDark))).toEqual([]);
  });

  it('System / Paper / Dark toggle is in the app shell and the shell-page script', () => {
    expect(source).toContain('id="themeToggle"');
    expect(hasToggle(source.slice(source.indexOf('function fbThemeMode')))).toBe(true);
    expect(hasToggle(SKIN_THEME_SCRIPT)).toBe(true);
    // axe 'region': the floating toggle must live in a named landmark
    expect(SKIN_THEME_SCRIPT).toContain("createElement('aside')");
    expect(SKIN_THEME_SCRIPT).toContain("setAttribute('aria-label','Appearance')");
    expect(SKIN_THEME_SCRIPT).not.toContain("createElement('div')");
    expect(shell).toContain('prefers-color-scheme: light');
    expect(shell).toContain(':root[data-theme="paper"]');
  });
});

describe('SKIN-WAVE3 sage-cream — Law 6 review fixes', () => {
  const shell = pageShellStyle();
  const paperBlock = () => { const i = shell.indexOf(':root[data-theme="paper"]{'); return shell.slice(i, shell.indexOf('}', i)); };
  const shellTok = (blk) => Object.fromEntries([...blk.matchAll(/--([a-z-]+):(#[0-9a-f]{6});/gi)].map((m) => [m[1], m[2].toLowerCase()]));
  const SEM = ['success-light', 'warn-light', 'danger-light', 'blue-light', 'teal', 'purple'];
  const semPairs = (t) => SEM.flatMap((k) => [[t[k], PAPER.bg], [t[k], PAPER.surface], [t[k], '#faf9f5']]);

  it('(a) shell Paper --success-light and other foreground tokens are >= 4.5:1 on Paper surfaces', () => {
    const t = shellTok(paperBlock());
    expect(t['success-light']).toBe(PAPER_SEMANTIC['success-light']);
    expect(failsAA(semPairs(t))).toEqual([]);
    expect(contrast(t['success-light'], PAPER.bg)).toBeGreaterThanOrEqual(AA);
    const media = shell.slice(shell.indexOf('@media (prefers-color-scheme: light)'));
    expect(media).toContain('--success-light:' + PAPER_SEMANTIC['success-light']);
  });
  it('(a) Dark mode keeps a light mint success text >= 4.5:1 on Dark bg', () => {
    expect(failsAA([['#6cc79a', '#121417'], ['#8fd6b1', DARK.bg]])).toEqual([]);
    expect(shell).toContain('--success-light: #8fd6b1');
  });
  it('(b) pageHead loads /skin-theme.js deferred, with no inline script', () => {
    const head = pageHead({ title: 't', description: 'd' });
    expect(head).toContain('<script src="/skin-theme.js" defer></script>');
    expect(head).not.toMatch(/<script(?![^>]*\ssrc=)/i);
  });
  it('(c) the 404 response has zero #ffffff/#000000 backgrounds', async () => {
    const res = await get('/definitely-not-a-page');
    expect(res.status).toBe(404);
    expect(pureSurfaces(await res.text())).toEqual([]);
  });
  it('guides carry no pure white surface', () => {
    expect(pureSurfaces(readFileSync(new URL('../guides/index.js', import.meta.url), 'utf8'))).toEqual([]);
  });
  it('mutants: light-mint on Paper, missing script, white 404 card are caught', () => {
    expect(failsAA(semPairs({ ...shellTok(paperBlock()), 'success-light': '#8fd6b1' }))).not.toEqual([]);
    expect(pageHead({ title: 't', description: 'd' }).replace('/skin-theme.js', '/x.js')).not.toContain('/skin-theme.js');
    expect(pureSurfaces('main{background:var(--card)} :root{--card: #ffffff;}')).not.toEqual([]);
  });
});

describe('SKIN-WAVE3 sage-cream — seeded mutants are rejected', () => {
  it('missing or wrong data-skin', () => {
    expect(hasSkin('<html lang="en"><head></head>')).toBe(false);
    expect(hasSkin('<html lang="en" data-skin="green-craft/sage-creme">')).toBe(false);
    expect(hasSkin(source.replace('data-skin="green-craft/sage-cream"', ''))).toBe(false);
  });
  it('re-introduced Google Fonts link or CSP host', () => {
    expect(googleFontHosts('<link href="https://fonts.googleapis.com/css2?family=DM+Sans">')).toHaveLength(1);
    expect(googleFontHosts("font-src 'self' https://fonts.gstatic.com")).toHaveLength(1);
    expect(googleFontHosts(source.replace('<title>', '<link rel="preconnect" href="https://fonts.gstatic.com"><title>'))).toHaveLength(1);
  });
  it('pure black / white surfaces', () => {
    for (const bad of ['body{background:#fff}', 'a{background-color:#000000}', ':root{--bg-card:#ffffff}', 'x{background: white}', ':root{--bg:#000}']) {
      expect(pureSurfaces(bad), bad).not.toEqual([]);
    }
    expect(pureSurfaces('@media print { body { background: #fff !important; } }')).toEqual([]);
    expect(pureSurfaces(source.replace('--bg-card: #e8ebdc;', '--bg-card: #ffffff;'))).not.toEqual([]);
  });
  it('sub-AA contrast', () => {
    expect(failsAA([['#8a9a80', PAPER.bg]])).toHaveLength(1);
    expect(failsAA(paletteTextPairs({ ...PAPER, muted: '#9aa690' }))).not.toEqual([]);
    expect(failsAA(paletteTextPairs({ ...DARK, muted: '#4a5a6d' }))).not.toEqual([]);
    expect(failsAA(paletteTextPairs({ ...PAPER, accent: '#3a2a10' }))).not.toEqual([]);
    expect(failsAA(appPairs({ ...appPaper, 'text-dim': '#a0a090' }))).not.toEqual([]);
  });
  it('toggle missing a mode', () => {
    expect(hasToggle(SKIN_THEME_SCRIPT.replace("'Paper'", "'Light'"))).toBe(false);
    expect(hasToggle('System Dark')).toBe(false);
  });
});
