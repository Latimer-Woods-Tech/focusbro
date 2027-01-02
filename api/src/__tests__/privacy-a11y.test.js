import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { renderPrivacyPage } from '../privacy.js';

// /privacy is served by renderPrivacyPage (api/src/privacy.js); public/privacy.html is the static twin.
const served = { worker: renderPrivacyPage(), static: readFileSync(new URL('../../../public/privacy.html', import.meta.url), 'utf-8') };

for (const [name, html] of Object.entries(served)) {
  describe(`privacy a11y (${name})`, () => {
    it('has a skip link targeting the single <main> id', () => {
      const m = html.match(/<a\b[^>]*class="skip"[^>]*href="#([^"]+)"/i);
      expect(m, 'skip link').toBeTruthy();
      const mains = html.match(/<main\b[^>]*>/gi) || [];
      expect(mains).toHaveLength(1);
      expect(mains[0]).toContain(`id="${m[1]}"`);
    });
    it('standalone nav links get 44px targets; inline text links keep inline layout', () => {
      const css = (html.match(/<style>([\s\S]*?)<\/style>/i) || [])[1] || '';
      const rules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => [m[1].trim(), m[2]]);
      const big = rules.filter(([, body]) => /min-height:\s*44px/.test(body)).map(([sel]) => sel);
      expect(big.length).toBeGreaterThan(0);
      for (const sel of big.filter((x) => x !== '.skip:focus')) {
        for (const part of sel.split(',').map((x) => x.trim())) {
          expect(part, 'selector must be scoped to nav').toMatch(/^nav\s+a$/);
        }
      }
      expect(rules.some(([sel, body]) => /^nav\s+a$/.test(sel) && /display:\s*inline-(?:block|flex)/.test(body))).toBe(true);
    });
    it('focused skip link is hidden until focus and reaches a 44px target', () => {
      const css = (html.match(/<style>([\s\S]*?)<\/style>/i) || [])[1] || '';
      const rules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => [m[1].trim(), m[2]]);
      const base = rules.find(([sel]) => sel === '.skip');
      const focus = rules.find(([sel]) => sel === '.skip:focus');
      expect(base?.[1]).toMatch(/left:\s*-9999px/);
      expect(focus?.[1]).toMatch(/min-height:\s*44px/);
      expect(focus?.[1]).toMatch(/display:\s*inline-(?:block|flex)/);
    });
  });
}
