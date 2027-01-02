/**
 * The footer shows the REAL deployed build (short git sha from env.BUILD_SHA,
 * which deploy.yml sets to $GITHUB_SHA) and renders nothing without one.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { buildIdHtml, shellHtml } from '../index.js';

const SHA = '8a350ef0123456789abcdef0123456789abcdef0';
const foot = (h) => h.match(/<footer class="footer"[\s\S]*?<\/footer>/)[0];

describe('build id stamping', () => {
  it('stamps the first 8 chars of env.BUILD_SHA into the served footer', () => {
    expect(foot(shellHtml({ BUILD_SHA: SHA }, 'https://focusbro.net/'))).toContain('Build 8a350ef0');
  });
  it('a different sha gives a different marker (value comes from env)', () => {
    const f = foot(shellHtml({ BUILD_SHA: 'deadbeefcafe1234' }, 'https://focusbro.net/'));
    expect(f).toContain('Build deadbeef');
    expect(f).not.toContain('8a350ef0');
  });
  for (const [label, e] of [['unset', {}], ['development', { BUILD_SHA: 'development' }], ['empty', { BUILD_SHA: '' }], ['non-hex', { BUILD_SHA: 'dev-unreleased' }], ['7 hex chars', { BUILD_SHA: '8a350ef' }]]) {
    it(`renders nothing when BUILD_SHA is ${label}`, () => {
      expect(buildIdHtml(e)).toBe('');
      const f = foot(shellHtml(e, 'https://focusbro.net/'));
      expect(f).not.toMatch(/Build /);
      expect(f).not.toMatch(/build-id|BUILD_ID|placeholder|unreleased/i);
    });
  }
  it('source carries the placeholder, not a hard-coded sha', () => {
    const src = readFileSync(new URL('../../../public/index.html', import.meta.url), 'utf8');
    expect(src).toContain('<!--BUILD_ID-->');
  });
  it('deploy.yml passes the commit sha as BUILD_SHA', () => {
    const y = readFileSync(new URL('../../../.github/workflows/deploy.yml', import.meta.url), 'utf8');
    expect(y).toMatch(/--var "BUILD_SHA:\$\{GITHUB_SHA\}"/);
  });
});
