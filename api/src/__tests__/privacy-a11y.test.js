import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { renderPrivacyPage } from '../privacy.js';

// /privacy is served by renderPrivacyPage (api/src/privacy.js); public/privacy.html is the static twin.
const served = { worker: renderPrivacyPage(), static: readFileSync('public/privacy.html', 'utf-8') };

for (const [name, html] of Object.entries(served)) {
  describe(`privacy a11y (${name})`, () => {
    it('has a skip link targeting the single <main> id', () => {
      const m = html.match(/<a\b[^>]*class="skip"[^>]*href="#([^"]+)"/i);
      expect(m, 'skip link').toBeTruthy();
      const mains = html.match(/<main\b[^>]*>/gi) || [];
      expect(mains).toHaveLength(1);
      expect(mains[0]).toContain(`id="${m[1]}"`);
    });
    it('link tap targets are at least 44px', () => {
      const css = (html.match(/<style>([\s\S]*?)<\/style>/i) || [])[1] || '';
      const rules = (css.match(/(?:^|[}\s])a\s*\{[^}]*\}/g) || []).join(' ');
      expect(rules).toMatch(/min-height:\s*44px/);
      expect(rules).toMatch(/display:\s*inline-(?:block|flex)/);
    });
  });
}
