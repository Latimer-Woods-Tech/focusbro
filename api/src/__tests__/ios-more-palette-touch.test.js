/**
 * iPad (Capacitor shell) pass 2027-01-02, receipt row 4:
 * tapping the tab bar "More" opened the command palette with the on-screen
 * keyboard already up, keyboard-only hints in the footer, and no close button.
 * Each assertion fails on the pre-fix page.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const html = readFileSync(fileURLToPath(new URL('../../../public/index.html', import.meta.url)), 'utf-8');

function openFn() {
  const m = html.match(/function openCmdPalette\(\)\s*\{([\s\S]*?)\n\}/);
  expect(m, 'openCmdPalette missing').not.toBeNull();
  return m[1];
}
function coarseBlocks() {
  return [...html.matchAll(/@media\s*\(\s*pointer\s*:\s*coarse\s*\)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)].map((m) => m[1]);
}

describe('More palette on touch', () => {
  it('(a) does not auto-focus the search input on coarse pointers', () => {
    const body = openFn();
    expect(body).toMatch(/input\.focus\(\)/);
    // the focus call must be guarded by the coarse-pointer check
    expect(body).toMatch(/if\s*\(\s*!\s*window\.matchMedia\(\s*['"]\(pointer:\s*coarse\)['"]\s*\)\.matches\s*\)\s*input\.focus\(\)/);
  });

  it('(b) has a visible Close button, aria-label Close, at least 44x44, that closes the palette', () => {
    const start = html.indexOf('<div id="cmdPalette"');
    expect(start).toBeGreaterThan(-1);
    const box = html.slice(start, html.indexOf('<script>', start));
    const btn = box.match(/<button[^>]*class="[^"]*cmd-close[^"]*"[^>]*>/);
    expect(btn, 'cmd-close button missing').not.toBeNull();
    expect(btn[0]).toContain('aria-label="Close"');
    expect(btn[0]).toContain('closeCmdPalette()');
    const rule = html.match(/\.cmd-close\s*\{([^}]*)\}/);
    expect(rule, '.cmd-close rule missing').not.toBeNull();
    expect(Number(rule[1].match(/min-width\s*:\s*(\d+)px/)?.[1])).toBeGreaterThanOrEqual(44);
    expect(Number(rule[1].match(/min-height\s*:\s*(\d+)px/)?.[1])).toBeGreaterThanOrEqual(44);
    expect(rule[1]).not.toMatch(/display\s*:\s*none/);
    expect(rule[1]).not.toMatch(/(^|[;\s])opacity\s*:/);
  });

  it('(c) hides the keyboard-hint footer on coarse pointers', () => {
    const hit = coarseBlocks().some((b) => /\.cmd-footer\s*\{[^}]*display\s*:\s*none/.test(b));
    expect(hit, 'no coarse-pointer rule hides .cmd-footer').toBe(true);
  });
});
