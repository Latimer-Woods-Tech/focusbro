/**
 * FocusBro — Contact reply expectation, dead-route retirement, dead-script
 * removal, dependency hygiene, and email processor truth (#464, #470, #471(d), #471(e)).
 *
 * Law 1 guarantees:
 *   1. `/contact`, `/contact.html`, and `public/contact.html` state `support@focusbro.net`
 *      alongside the 2-business-day reply commitment and pass `scanDesignLaw`.
 *   2. Live web/client surfaces never call retired routes (`/api/gallery`, `/sync/data`,
 *      `/sync/devices`, `/sync/history`, `/privacy/delete`), while `/sync/events` stays live.
 *   3. Retired endpoints return `410` Gone with zero KV, D1, or third-party `fetch` calls.
 *   4. Historical one-off scripts and unserved view assembly modules are removed.
 *   5. `api/package.json` declares no unused `hono` dependency and `api/src/` has zero `hono` imports.
 *   6. Transactional account email uses Resend only, matching all Privacy Policy surfaces.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../index.js';
import servedHtml from '../html.js';
import { sendEmailVerificationEmail, sendPasswordResetEmail } from '../account-recovery.js';
import { scanDesignLaw } from '../design-law.js';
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

export const RETIRED_HTTP_ROUTES = Object.freeze([
  { path: '/api/gallery', pattern: /\/api\/gallery\b/, methods: ['GET'] },
  { path: '/sync/data', pattern: /\/sync\/data\b/, methods: ['GET', 'POST'] },
  { path: '/sync/devices', pattern: /\/sync\/devices\b/, methods: ['GET', 'POST'] },
  { path: '/sync/history', pattern: /\/sync\/history\b/, methods: ['GET'] },
  { path: '/privacy/delete', pattern: /\/privacy\/delete\b/, methods: ['POST'] },
]);

export function findRetiredRouteCallers(sourceText) {
  const s = String(sourceText ?? '');
  const matches = [];
  for (const route of RETIRED_HTTP_ROUTES) {
    if (route.pattern.test(s)) matches.push(route.path);
  }
  return matches;
}

export function validateContactReplyWindow(html) {
  const s = String(html ?? '');
  const errors = [];
  if (!/mailto:support@focusbro\.net/i.test(s) || !/>support@focusbro\.net</i.test(s)) {
    errors.push('missing mailto:support@focusbro.net link');
  }
  if (!/We read every message and reply within (?:2|two) business days\./.test(s)) {
    errors.push('missing reply-window commitment next to support@focusbro.net');
  }
  const plain = s
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  for (const v of scanDesignLaw(plain, { allowAdhd: false })) {
    errors.push(`design-law violation (${v.kind}): ${v.pattern}`);
  }
  return errors;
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

describe('#464 — /contact reply-time commitment and Design Law compliance', () => {
  it('GET /contact, GET /contact.html, and public/contact.html are in parity with calm 2-business-day reply copy', async () => {
    const publicContact = readFileSync(join(ROOT_DIR, 'public/contact.html'), 'utf8');
    const env = makeEnv();
    const resShort = await worker.fetch(new Request('https://focusbro.net/contact'), env, { waitUntil() {} });
    const resHtml = await worker.fetch(new Request('https://focusbro.net/contact.html'), env, { waitUntil() {} });

    expect(resShort.status).toBe(200);
    expect(resHtml.status).toBe(200);
    const shortBody = await resShort.text();
    const htmlBody = await resHtml.text();

    expect(shortBody.trim()).toBe(publicContact.trim());
    expect(htmlBody.trim()).toBe(publicContact.trim());

    for (const [label, surface] of [
      ['public/contact.html', publicContact],
      ['GET /contact', shortBody],
      ['GET /contact.html', htmlBody],
    ]) {
      expect(validateContactReplyWindow(surface), label).toEqual([]);
    }
  });

  it('Law 1 proof-of-rejection: validateContactReplyWindow fails if support email, reply window, or Design Law regresses', () => {
    const valid = '<p><a href="mailto:support@focusbro.net">support@focusbro.net</a>. We read every message and reply within 2 business days.</p>';
    expect(validateContactReplyWindow(valid)).toEqual([]);
    expect(validateContactReplyWindow('<p>Email us anytime.</p>')).toContain('missing mailto:support@focusbro.net link');
    expect(
      validateContactReplyWindow('<p><a href="mailto:support@focusbro.net">support@focusbro.net</a></p>'),
    ).toContain('missing reply-window commitment next to support@focusbro.net');
    expect(
      validateContactReplyWindow(`${valid}<p>Powered by AI therapy.</p>`).some((e) => e.includes('design-law violation')),
    ).toBe(true);
  });
});

describe('#470 + #471(d) — retired HTTP routes, shell caller proof, and dead script removal', () => {
  it('live shell and client surfaces never call retired routes, while keeping /sync/events allowed', () => {
    const liveClientFiles = [
      'public/index.html',
      'public/sw.js',
      'create-html-module.js',
      'api/src/me.js',
      'api/src/coach.js',
      'api/src/pro.js',
      'api/src/report.js',
      'api/src/account-delete.js',
      'api/src/native-bridge.js',
    ];

    for (const rel of liveClientFiles) {
      const content = readFileSync(join(ROOT_DIR, rel), 'utf8');
      expect(findRetiredRouteCallers(content), rel).toEqual([]);
    }
    expect(findRetiredRouteCallers(servedHtml)).toEqual([]);
    expect(findRetiredRouteCallers("fetch('/sync/events', { method: 'POST' });")).toEqual([]);
  });

  it('Law 1 proof-of-rejection: findRetiredRouteCallers fails if any retired route is called from shell code', () => {
    expect(
      findRetiredRouteCallers([
        "fetch('/api/gallery?seed=1');",
        "fetch('/sync/data');",
        "fetch('/sync/devices');",
        "fetch('/sync/history?limit=10');",
        "fetch('/privacy/delete', { method: 'POST' });",
      ].join('\n')),
    ).toEqual(['/api/gallery', '/sync/data', '/sync/devices', '/sync/history', '/privacy/delete']);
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

  it('retired /sync/data, /sync/devices, /sync/history, and POST /privacy/delete return 410 Gone with zero D1 or KV access', async () => {
    const dbPrepare = vi.fn(() => {
      throw new Error('Retired route must not touch D1');
    });
    const env = {
      ...makeEnv(),
      DB: { prepare: dbPrepare },
    };

    for (const route of RETIRED_HTTP_ROUTES.filter((r) => r.path !== '/api/gallery')) {
      for (const method of route.methods) {
        const res = await worker.fetch(
          new Request(`https://focusbro.net${route.path}`, {
            method,
            headers: {
              Origin: 'https://focusbro.net',
              ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
            },
            body: method === 'POST' ? JSON.stringify({ data: { a: 1 } }) : undefined,
          }),
          env,
          { waitUntil() {} },
        );
        expect(res.status, `${method} ${route.path}`).toBe(410);
        expect(res.headers.get('Cache-Control'), `${method} ${route.path}`).toMatch(/\bno-store\b/);
        expect(await res.json()).toEqual({ error: 'Gone' });
      }
    }

    expect(dbPrepare).not.toHaveBeenCalled();
    expect(env.KV_CACHE.get).not.toHaveBeenCalled();
    expect(env.KV_CACHE.put).not.toHaveBeenCalled();
  });

  it('unreferenced legacy scripts and unmounted view modules stay removed while billing.js stays preserved', () => {
    const removedPaths = [
      'build-complete-html.js',
      'test-cloudflare-token.sh',
      'scripts/auto_fix_issues.js',
      'scripts/fix-init-gallery.js',
      'scripts/fix-silent-catches.js',
      'public/components/views',
      'public/js',
    ];
    for (const rel of removedPaths) {
      expect(existsSync(join(ROOT_DIR, rel)), rel).toBe(false);
    }
    expect(existsSync(join(ROOT_DIR, 'api/src/billing.js'))).toBe(true);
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
