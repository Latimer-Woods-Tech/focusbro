/**
 * FocusBro — Dead-route retirement, dependency hygiene, and email processor truth
 * (#470, #471(d), #471(e)).
 *
 * Law 1 guarantees:
 *   1. Live shell (`public/index.html`, `api/src/html.js`) and `create-html-module.js`
 *      never call `/api/gallery` (proof-of-rejection helper fails if re-introduced).
 *   2. `GET /api/gallery` returns `410` Gone with zero KV or external Pexels/Unsplash
 *      `fetch` calls across rapid unauthenticated bursts.
 *   3. `api/package.json` declares no unused `hono` dependency and `api/src/` has zero
 *      `hono` imports.
 *   4. Transactional account email (`api/src/account-recovery.js`) uses Resend only —
 *      never SendGrid — matching `api/src/privacy.js`, `public/privacy.html`, and the
 *      in-app `#privacyContent` modal 100%.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../index.js';
import servedHtml from '../html.js';
import { sendEmailVerificationEmail, sendPasswordResetEmail } from '../account-recovery.js';
import { privacyPolicyBody } from '../privacy.js';

const ROOT_DIR = fileURLToPath(new URL('../../../', import.meta.url));
const API_SRC_DIR = fileURLToPath(new URL('../', import.meta.url));

function collectJsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectJsFiles(full));
    else if (entry.name.endsWith('.js') && entry.name !== 'html.js') out.push(full);
  }
  return out;
}

export function findRetiredRouteCallers(sourceText) {
  const s = String(sourceText ?? '');
  const matches = [];
  if (/\/api\/gallery\b/.test(s)) matches.push('/api/gallery');
  return matches;
}

const stmt = {
  bind() { return stmt; },
  first: async () => null,
  all: async () => ({ results: [] }),
  run: async () => ({ success: true }),
};

function makeEnv() {
  return {
    JWT_SECRET: 'test-secret',
    BUILD_SHA: 'hygiene-test',
    KV_CACHE: {
      get: vi.fn(async () => null),
      put: vi.fn(async () => {}),
    },
    DB: { prepare: () => stmt },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('#470 + #471(d) — /api/gallery retirement and zero third-party fan-out', () => {
  it('public/index.html, served api/src/html.js, and create-html-module.js never call /api/gallery', () => {
    const publicHtml = readFileSync(join(ROOT_DIR, 'public/index.html'), 'utf8');
    const buildScript = readFileSync(join(ROOT_DIR, 'create-html-module.js'), 'utf8');

    expect(findRetiredRouteCallers(publicHtml)).toEqual([]);
    expect(findRetiredRouteCallers(servedHtml)).toEqual([]);
    expect(findRetiredRouteCallers(buildScript)).toEqual([]);
  });

  it('Law 1 proof-of-rejection: findRetiredRouteCallers fails if /api/gallery is called from shell code', () => {
    expect(findRetiredRouteCallers("const r = await fetch('/api/gallery?seed=1&category=focus');")).toEqual([
      '/api/gallery',
    ]);
  });

  it('GET /api/gallery returns 410 Gone and performs zero external fetch or KV calls under 15 rapid requests', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('Unexpected outbound fetch from retired /api/gallery');
    });
    const env = makeEnv();

    for (let i = 0; i < 15; i += 1) {
      const res = await worker.fetch(
        new Request(`https://focusbro.net/api/gallery?seed=${i}&category=random&limit=12`),
        env,
        { waitUntil() {} },
      );
      expect(res.status).toBe(410);
      expect(await res.json()).toEqual({ error: 'Gone' });
    }

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(env.KV_CACHE.get).not.toHaveBeenCalled();
    expect(env.KV_CACHE.put).not.toHaveBeenCalled();
  });
});

describe('#470 — api/package.json and api/src/ carry no unused direct hono dependency', () => {
  it('api/package.json does not declare hono and no runtime module imports hono', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT_DIR, 'api/package.json'), 'utf8'));
    expect(pkg.dependencies?.hono).toBeUndefined();
    expect(pkg.devDependencies?.hono).toBeUndefined();

    for (const file of collectJsFiles(API_SRC_DIR)) {
      const src = readFileSync(file, 'utf8');
      expect(src, file).not.toMatch(/from\s+['"]hono(?:\/[^'"]*)?['"]|require\(\s*['"]hono/);
    }
  });
});

describe('#471(e) — transactional email code and every Privacy Policy surface agree on Resend only', () => {
  it('account-recovery ignores legacy SENDGRID_API_KEY and never calls api.sendgrid.com', async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 202 }));
    const legacyOnlyEnv = {
      SENDGRID_API_KEY: 'SG.legacy_unused_key',
      AUTH_EMAIL_FROM: 'support@latwoodtech.com',
      API_ORIGIN: 'https://focusbro.net',
    };

    await expect(
      sendPasswordResetEmail(legacyOnlyEnv, 'person@example.com', 'reset-tok', fetchSpy),
    ).resolves.toEqual({ delivered: false, reason: 'not_configured' });
    await expect(
      sendEmailVerificationEmail(legacyOnlyEnv, 'person@example.com', 'verify-tok', fetchSpy),
    ).resolves.toEqual({ delivered: false, reason: 'not_configured' });
    expect(fetchSpy).not.toHaveBeenCalled();

    for (const file of collectJsFiles(API_SRC_DIR)) {
      const src = readFileSync(file, 'utf8');
      expect(src, file).not.toMatch(/api\.sendgrid\.com|SENDGRID_API_KEY/i);
    }
  });

  it('api/src/privacy.js, public/privacy.html, and in-app #privacyContent name Resend and never SendGrid', () => {
    const publicPrivacy = readFileSync(join(ROOT_DIR, 'public/privacy.html'), 'utf8');
    const body = privacyPolicyBody();
    const modalStart = servedHtml.indexOf('id="privacyContent"');
    const modal = servedHtml.slice(modalStart, servedHtml.indexOf('id="termsContent"'));

    for (const [label, surface] of [
      ['privacyPolicyBody()', body],
      ['public/privacy.html', publicPrivacy],
      ['in-app #privacyContent modal', modal],
    ]) {
      expect(surface, label).toContain('Resend');
      expect(surface, label).not.toMatch(/SendGrid/i);
    }
  });
});
