/**
 * FocusBro — Onboarding documentation truth & Law 1 proof-of-rejection (#469).
 *
 * Ensures CLAUDE.md and PRODUCT_PRINCIPLES.md stay aligned with the live
 * promise-first check-in product, website-only $9.99 Pro boundary, --env production
 * Wrangler D1 safety rule, deploy/smoke/runner locations, Design Law
 * (api/src/design-law.js), and strict no-shame / anti-shame contract.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const CLAUDE_MD_URL = new URL('../../../CLAUDE.md', import.meta.url);
const PRODUCT_PRINCIPLES_URL = new URL('../../../PRODUCT_PRINCIPLES.md', import.meta.url);

export function validateOnboardingDocs({ claudeMd, productPrinciplesMd }) {
  const errors = [];
  const claude = String(claudeMd ?? '');
  const principles = String(productPrinciplesMd ?? '');

  // Stale toolkit-era claims banned from CLAUDE.md (#469)
  if (/14\s+(?:built-in\s+)?wellness\s+tools/i.test(claude)) {
    errors.push('CLAUDE.md still contains stale "14 wellness tools" framing');
  }
  if (/\bEnterprise\b/.test(claude)) {
    errors.push('CLAUDE.md still references non-existent "Enterprise" tier');
  }

  // Required live product & operational facts in CLAUDE.md
  if (!/\/me\//.test(claude) || !/check-in/i.test(claude)) {
    errors.push('CLAUDE.md must describe the live /me/ commitment and check-in product');
  }
  if (!/\$9\.99/.test(claude) || !/one-time/i.test(claude)) {
    errors.push('CLAUDE.md must document FocusBro Pro as a $9.99 one-time website-only purchase');
  }
  if (!/SMS_OUTBOUND_ENABLED/.test(claude)) {
    errors.push('CLAUDE.md must note SMS_OUTBOUND_ENABLED default-off gate');
  }
  if (!/wrangler\s+d1\b[^\n]*--env\s+production/i.test(claude)) {
    errors.push('CLAUDE.md must document passing --env production to Wrangler D1 commands');
  }
  if (!/\.github\/workflows\/deploy\.yml/.test(claude)) {
    errors.push('CLAUDE.md must reference .github/workflows/deploy.yml');
  }
  if (!/\.github\/workflows\/heartbeat\.yml/.test(claude) || !/\.github\/scripts\/prod-smoke\.mjs/.test(claude)) {
    errors.push('CLAUDE.md must reference .github/workflows/heartbeat.yml and .github/scripts/prod-smoke.mjs');
  }
  if (!/\bfocusbro\.v1\b/.test(claude)) {
    errors.push('CLAUDE.md must reference the Factory runner profile focusbro.v1');
  }

  // Required Design Law & anti-shame contract in PRODUCT_PRINCIPLES.md
  if (!/api\/src\/design-law\.js/.test(principles)) {
    errors.push('PRODUCT_PRINCIPLES.md must explicitly name api/src/design-law.js');
  }
  if (!/\bno-shame\b|\banti-shame\b/i.test(principles)) {
    errors.push('PRODUCT_PRINCIPLES.md must explicitly state the no-shame / anti-shame rule');
  }
  if (!/streak-shaming/i.test(principles)) {
    errors.push('PRODUCT_PRINCIPLES.md must forbid streak-shaming');
  }
  if (!/dark-pattern/i.test(principles)) {
    errors.push('PRODUCT_PRINCIPLES.md must forbid dark-pattern lockouts');
  }
  if (!/\b988\b|crisis/i.test(principles) || !/distress/i.test(principles)) {
    errors.push('PRODUCT_PRINCIPLES.md must document calm crisis support on distress words');
  }

  return errors;
}

describe('#469 — CLAUDE.md and PRODUCT_PRINCIPLES.md match the live product and Design Law', () => {
  const claudeMd = readFileSync(CLAUDE_MD_URL, 'utf8');
  const productPrinciplesMd = readFileSync(PRODUCT_PRINCIPLES_URL, 'utf8');

  it('CLAUDE.md and PRODUCT_PRINCIPLES.md pass every onboarding-truth invariant', () => {
    expect(claudeMd).not.toMatch(/14 wellness tools/i);
    expect(claudeMd).not.toMatch(/14\s+built-in\s+wellness\s+tools/i);
    expect(claudeMd).not.toMatch(/\bEnterprise\b/);
    expect(claudeMd).toMatch(/wrangler\s+d1\b[^\n]*--env\s+production/);
    expect(productPrinciplesMd).toContain('api/src/design-law.js');
    expect(productPrinciplesMd).toMatch(/No-Shame \/ Anti-Shame Rule/i);
    expect(validateOnboardingDocs({ claudeMd, productPrinciplesMd })).toEqual([]);
  });

  describe('Law 1 proof-of-rejection', () => {
    it('fails if "14 wellness tools" is re-introduced into CLAUDE.md', () => {
      const regressed = `${claudeMd}\nFocusBro ships with 14 wellness tools.\n`;
      const errors = validateOnboardingDocs({ claudeMd: regressed, productPrinciplesMd });
      expect(errors.some((e) => e.includes('14 wellness tools'))).toBe(true);
    });

    it('fails if "Enterprise" tier is re-introduced into CLAUDE.md', () => {
      const regressed = `${claudeMd}\nAvailable for Pro and Enterprise teams.\n`;
      const errors = validateOnboardingDocs({ claudeMd: regressed, productPrinciplesMd });
      expect(errors.some((e) => e.includes('Enterprise'))).toBe(true);
    });

    it('fails if --env production D1 guidance is removed from CLAUDE.md', () => {
      const regressed = claudeMd.replace(/--env\s+production/g, '');
      const errors = validateOnboardingDocs({ claudeMd: regressed, productPrinciplesMd });
      expect(errors.some((e) => e.includes('--env production'))).toBe(true);
    });

    it('fails if api/src/design-law.js or the no-shame rule is removed from PRODUCT_PRINCIPLES.md', () => {
      const strippedLaw = productPrinciplesMd.replace(/api\/src\/design-law\.js/g, 'lexicon');
      expect(
        validateOnboardingDocs({ claudeMd, productPrinciplesMd: strippedLaw })
          .some((e) => e.includes('api/src/design-law.js')),
      ).toBe(true);

      const strippedNoShame = productPrinciplesMd.replace(/no-shame|anti-shame/gi, 'tone');
      expect(
        validateOnboardingDocs({ claudeMd, productPrinciplesMd: strippedNoShame })
          .some((e) => e.includes('no-shame')),
      ).toBe(true);
    });
  });
});
