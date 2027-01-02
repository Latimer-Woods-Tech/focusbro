/**
 * iPhone 6s (iOS 15.8, WKWebView) device pass 2027-01-02:
 *   P1 landscape: tab bar covered "Give my word" and the step list, labels clipped.
 *   P2 all tabs + Zen: tab bar was see-through, page text rendered through it.
 *   P2 inputs <16px made iOS zoom the page and stay zoomed.
 * Each assertion fails on the pre-fix stylesheet.
 */
import { describe, it, expect } from 'vitest';
import servedHtml from '../html.js';

const css = servedHtml.match(/<style[^>]*>([\s\S]*?)<\/style>/i)[1];

function rulesFor(selector) {
  const esc = selector.replace(/[.]/g, '\\.');
  const re = new RegExp(`(?:^|[\\s}{])${esc}\\s*\\{([^}]*)\\}`, 'g');
  return [...css.matchAll(re)].map((m) => m[1]);
}
function lastDecl(bodies, prop) {
  const vals = bodies.flatMap((b) => [...b.matchAll(new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;}]+)`, 'g'))].map((m) => m[1].trim()));
  return vals[vals.length - 1];
}
function mediaBlocks() {
  // @media blocks with one level of nested rule braces
  return [...css.matchAll(/@media\s*([^{]+)\{((?:[^{}]|\{[^{}]*\})*)\}/g)].map((m) => ({ query: m[1].trim(), body: m[2] }));
}

describe('iOS tab bar: opaque, nothing under it, no input zoom', () => {
  it('(a) tab bar background is opaque on every rule and no backdrop blur is left last', () => {
    const navRules = rulesFor('.app-nav');
    expect(navRules.length).toBeGreaterThan(0);
    for (const body of navRules) {
      for (const m of body.matchAll(/(?:^|[;\s])background(?:-color)?\s*:\s*([^;}]+)/g)) {
        const v = m[1].trim();
        expect(v, `tab bar background "${v}" is see-through`).toMatch(/^var\(--bg(-card|-secondary)?\)$/);
      }
    }
    expect(lastDecl(navRules, 'backdrop-filter')).toBe('none');
  });

  it('(b) scroll content bottom padding covers tab bar height + safe-area-inset-bottom', () => {
    const h = css.match(/--tabbar-h\s*:\s*(\d+)px/);
    expect(h, '--tabbar-h token missing').not.toBeNull();
    expect(Number(h[1])).toBeGreaterThanOrEqual(56);
    const pad = lastDecl(rulesFor('.app-shell'), 'padding-bottom');
    expect(pad).toContain('var(--tabbar-h)');
    expect(pad).toContain('env(safe-area-inset-bottom');
  });

  it('(c) a landscape / short-viewport rule keeps the tab bar from covering content', () => {
    const blk = mediaBlocks().find((m) => /orientation:\s*landscape|max-height/.test(m.query) && /\.app-nav/.test(m.body));
    expect(blk, 'no landscape/short-viewport .app-nav rule').toBeDefined();
    expect(blk.body).toMatch(/--tabbar-h\s*:/);
    expect(blk.body).toMatch(/\.app-shell[^{]*\{[^}]*padding-bottom[^}]*var\(--tabbar-h\)[^}]*env\(safe-area-inset-bottom/);
    expect(blk.body).toMatch(/\.nav-item[^{]*\{[^}]*flex-direction:\s*row/);
  });

  it('(d) form controls are font-size >= 16px on mobile', () => {
    const blk = mediaBlocks().find((m) => /max-width:\s*680px|pointer:\s*coarse/.test(m.query)
      && /(^|[\s,}])input\s*,\s*select\s*,\s*textarea\s*\{[^}]*font-size:\s*16px/.test(m.body));
    expect(blk, 'no mobile input/select/textarea font-size:16px rule').toBeDefined();
  });

  it('(e) input-zoom fix: mobile input/select/textarea font-size parses to >= 16px, and zoom stays enabled', () => {
    // Regression: fails on the pre-fix stylesheet, which had no such rule.
    const blk = mediaBlocks().find((m) => /max-width:\s*680px|pointer:\s*coarse/.test(m.query)
      && /(^|[\s,}])input\s*,\s*select\s*,\s*textarea\s*\{[^}]*font-size:\s*\d+px/.test(m.body));
    expect(blk, 'no mobile rule sets input/select/textarea font-size').toBeDefined();
    const px = Number(blk.body.match(/(?:^|[\s,}])input\s*,\s*select\s*,\s*textarea\s*\{[^}]*font-size:\s*(\d+)px/)[1]);
    expect(px).toBeGreaterThanOrEqual(16);
    // Guard (passes before and after the fix by design): the fix must not disable user zoom.
    const meta = servedHtml.match(/<meta[^>]*name="viewport"[^>]*>/i)[0];
    expect(meta).not.toMatch(/maximum-scale|user-scalable/i);
  });
});
