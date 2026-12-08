import { existsSync, readFileSync } from 'node:fs';
import { describe, it, expect, vi, afterEach } from 'vitest';
import worker, { scrubSentryPii, parseSentryDsn, reportErrorToSentry } from '../index.js';
import servedHtml from '../html.js';
import { privacyPolicyBody } from '../privacy.js';
import { scanDesignLaw } from '../design-law.js';

const stmt = { bind() { return stmt; }, first: async () => null, all: async () => ({ results: [] }), run: async () => ({ success: true }) };
const baseEnv = { JWT_SECRET: 'test-secret', BUILD_SHA: 'sha-tb1b', KV_CACHE: { get: async () => null, put: async () => {} }, DB: { prepare: () => stmt } };
const get = (path, env = baseEnv) => worker.fetch(new Request(`https://focusbro.net${path}`), env, { waitUntil() {} });

const ALLOWED_SECURITY_DOMAINS = new Set(['focusbro.net', 'latwoodtech.com']);
const COPY_BANNED = [
  /\btreat(?:s|ment|ing)?\b/i,
  /\bcure\w*\b/i,
  /\btherapy\b/i,
  /\bdiagnos\w*\b/i,
  /studies show/i,
  /#1/,
  /brains need/i,
  /\bdeficit\b/i,
  /\bADHD\b/i,
  /\bAI\b/,
];

afterEach(() => {
  vi.restoreAllMocks();
});

describe('#457 — Google Fonts privacy disclosure across every privacy surface', () => {
  it('names Google Fonts (fonts.googleapis.com / fonts.gstatic.com), IP/header transmission, and zero tracking cookies in parity', async () => {
    const publicPrivacy = readFileSync(new URL('../../../public/privacy.html', import.meta.url), 'utf8');
    const servedPrivacy = await (await get('/privacy.html')).text();
    const body = privacyPolicyBody();
    const modalStart = servedHtml.indexOf('id="privacyContent"');
    const modal = servedHtml.slice(modalStart, servedHtml.indexOf('id="termsContent"'));

    for (const [label, surface] of [
      ['privacyPolicyBody()', body],
      ['GET /privacy.html', servedPrivacy],
      ['public/privacy.html', publicPrivacy],
      ['in-app #privacyContent modal', modal],
    ]) {
      expect(surface, label).toContain('Google Fonts');
      expect(surface, label).toContain('fonts.googleapis.com');
      expect(surface, label).toContain('fonts.gstatic.com');
      expect(surface, label).toMatch(/IP address/i);
      expect(surface, label).toMatch(/no tracking cookies/i);
      expect(surface, label).toContain('Sentry');
    }
  });
});

describe('#459 — SECURITY.md and GET /.well-known/security.txt', () => {
  it('SECURITY.md uses live verified domains, never latimer-woods-tech.com, and states scope and safe harbor', () => {
    const securityMd = readFileSync(new URL('../../../SECURITY.md', import.meta.url), 'utf8');
    expect(securityMd).not.toMatch(/latimer-woods-tech\.com/i);
    expect(securityMd).toContain('security@focusbro.net');
    expect(securityMd).toContain('focusbro.net');
    expect(securityMd).toContain('net.focusbro.app');
    expect(securityMd).toMatch(/safe harbor/i);

    const emails = [...securityMd.matchAll(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g)];
    expect(emails.length).toBeGreaterThan(0);
    for (const [, domain] of emails) {
      expect(ALLOWED_SECURITY_DOMAINS.has(domain.toLowerCase()), domain).toBe(true);
    }
  });

  it('GET /.well-known/security.txt serves RFC 9116 text/plain with live mail domains and a future Expires timestamp', async () => {
    const res = await get('/.well-known/security.txt');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    const txt = await res.text();

    expect(txt).not.toMatch(/latimer-woods-tech\.com/i);
    expect(txt).toContain('Contact: mailto:security@focusbro.net');
    expect(txt).toContain('Preferred-Languages: en');
    expect(txt).toContain('Canonical: https://focusbro.net/.well-known/security.txt');

    const contacts = [...txt.matchAll(/^Contact:\s*mailto:([^\s@]+@([^\s@]+))$/gm)];
    expect(contacts.length).toBeGreaterThan(0);
    for (const [, , domain] of contacts) {
      expect(ALLOWED_SECURITY_DOMAINS.has(domain.toLowerCase()), domain).toBe(true);
    }

    const expiresMatch = txt.match(/^Expires:\s*(\S+)$/m);
    expect(expiresMatch).toBeTruthy();
    const expiresMs = Date.parse(expiresMatch[1]);
    expect(Number.isFinite(expiresMs)).toBe(true);
    expect(expiresMs).toBeGreaterThan(Date.now());
  });
});

describe('#460 — non-clinical sleepTips, binaural tones framing, and manifest copy law', () => {
  function extractSleepTips(html) {
    const m = html.match(/const sleepTips = \[([\s\S]*?)\];/);
    expect(m).toBeTruthy();
    return [...m[1].matchAll(/"((?:\\"|[^"])+)"/g)].map((x) => x[1]);
  }

  it('public/index.html and served html.js are in sync and sleepTips carry zero clinical/unsourced claims', () => {
    const rawHtml = readFileSync(new URL('../../../public/index.html', import.meta.url), 'utf8');
    const publicTips = extractSleepTips(rawHtml);
    const servedTips = extractSleepTips(servedHtml);
    expect(publicTips.length).toBe(10);
    expect(servedTips).toEqual(publicTips);

    for (const tip of servedTips) {
      const plain = tip.replace(/<[^>]+>/g, '');
      for (const pat of COPY_BANNED) {
        expect(plain, `"${plain}" matched ${pat}`).not.toMatch(pat);
      }
      expect(scanDesignLaw(plain, { allowAdhd: false }), plain).toEqual([]);
    }
  });

  it('reframes Brainwave Tuning away from shifting brain states into steady binaural/ambient tones', () => {
    expect(servedHtml).not.toContain('Brainwave Tuning');
    expect(servedHtml).not.toContain('shift your focus state');
    expect(servedHtml).toMatch(/Binaural Tones/);
  });

  it('public/manifest.json and served /manifest.json carry no ADHD or clinical claims', async () => {
    const publicManifestRaw = readFileSync(new URL('../../../public/manifest.json', import.meta.url), 'utf8');
    const publicManifest = JSON.parse(publicManifestRaw);
    const servedManifest = await (await get('/manifest.json')).json();

    for (const [label, m] of [['public/manifest.json', publicManifest], ['GET /manifest.json', servedManifest]]) {
      for (const text of [m.name, m.short_name, m.description]) {
        for (const pat of COPY_BANNED) {
          expect(text, `${label}: "${text}" matched ${pat}`).not.toMatch(pat);
        }
        expect(scanDesignLaw(text, { allowAdhd: false }), `${label}: ${text}`).toEqual([]);
      }
    }
  });
});

describe('FB-MR-05 — docs/SLO.md and minimal PII-scrubbed Sentry error reporting', () => {
  it('docs/SLO.md defines 99.9% HTTP availability, <=10m cron freshness, error budget, and rollback triggers', () => {
    const sloUrl = new URL('../../../docs/SLO.md', import.meta.url);
    expect(existsSync(sloUrl)).toBe(true);
    const slo = readFileSync(sloUrl, 'utf8');
    expect(slo).toContain('99.9%');
    expect(slo).toContain('/health');
    expect(slo).toContain('10');
    expect(slo).toContain('cron.stale');
    expect(slo).toMatch(/error budget/i);
    expect(slo).toMatch(/rollback/i);
  });

  it('scrubSentryPii redacts emails, E.164/US phones, JWTs, and Bearer tokens', () => {
    expect(typeof scrubSentryPii).toBe('function');
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const dirty = `Auth failed for alice.smith+test@focusbro.net phone +15551234567 token Bearer secret_tok_99 jwt ${jwt}`;
    const clean = scrubSentryPii(dirty);
    expect(clean).not.toContain('alice.smith');
    expect(clean).not.toContain('+15551234567');
    expect(clean).not.toContain('5551234567');
    expect(clean).not.toContain('secret_tok_99');
    expect(clean).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(clean).toContain('[REDACTED_EMAIL]');
    expect(clean).toContain('[REDACTED_PHONE]');
    expect(clean).toContain('Bearer [REDACTED_TOKEN]');
    expect(clean).toContain('[REDACTED_JWT]');
  });

  it('reportErrorToSentry fails open silently when SENTRY_DSN is unset or invalid', async () => {
    expect(typeof parseSentryDsn).toBe('function');
    expect(parseSentryDsn('')).toBeNull();
    expect(parseSentryDsn('not-a-url')).toBeNull();

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(reportErrorToSentry(new Error('boom'), {}, null)).resolves.toBe(false);
    await expect(reportErrorToSentry(new Error('boom'), { SENTRY_DSN: 'invalid-dsn' }, null)).resolves.toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reportErrorToSentry sends a PII-scrubbed envelope via ctx.waitUntil and swallows fetch failures', async () => {
    const payloads = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      payloads.push({ url: String(url), body: init.body });
      return new Response('{}', { status: 200 });
    });
    const waited = [];
    const ctx = { waitUntil: (p) => waited.push(p) };
    const dsn = 'https://pubKey123@o42.ingest.sentry.io/98765';
    const err = new Error('SMS failed for bob@example.com at +14155550199 with Bearer my_secret_token');
    const req = new Request('https://focusbro.net/api/commitments?token=secret&title=take+meds', {
      method: 'POST',
      body: JSON.stringify({ title: 'take my private meds at 8am' }),
    });

    await reportErrorToSentry(err, { SENTRY_DSN: dsn, BUILD_SHA: 'sha-123' }, ctx, { source: 'fetch', request: req });
    await Promise.all(waited);

    expect(waited.length).toBe(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(payloads[0].url).toBe('https://o42.ingest.sentry.io/api/98765/envelope/?sentry_key=pubKey123&sentry_version=7');
    expect(payloads[0].body).not.toContain('bob@example.com');
    expect(payloads[0].body).not.toContain('+14155550199');
    expect(payloads[0].body).not.toContain('my_secret_token');
    expect(payloads[0].body).not.toContain('take my private meds');
    expect(payloads[0].body).not.toContain('token=secret');
    expect(payloads[0].body).toContain('/api/commitments');

    fetchSpy.mockRejectedValueOnce(new Error('Sentry down'));
    await expect(reportErrorToSentry(new Error('still safe'), { SENTRY_DSN: dsn }, null)).resolves.toBe(false);
  });

  it('scheduled() catch reports unhandled cron failure to Sentry when SENTRY_DSN is set and never throws', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    const brokenEnv = {
      JWT_SECRET: 'test-secret',
      SENTRY_DSN: 'https://pubKey123@o42.ingest.sentry.io/98765',
      DB: { prepare: () => { throw new Error('D1 offline for user@focusbro.net'); } },
    };
    await expect(worker.scheduled({}, brokenEnv, { waitUntil() {} })).resolves.toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][1].body).not.toContain('user@focusbro.net');
    expect(fetchSpy.mock.calls[0][1].body).toContain('[REDACTED_EMAIL]');
  });

  it('top-level fetch() catch reports unhandled errors to Sentry with PII scrubbed and returns 500 JSON', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    const throwingEnv = new Proxy(
      { JWT_SECRET: 'test-secret', SENTRY_DSN: 'https://pubKey123@o42.ingest.sentry.io/98765' },
      {
        get(target, prop) {
          if (prop === 'HOME_PROMISE_FIRST') throw new Error('Uncaught crash for eve@focusbro.net +14155550100');
          return target[prop];
        },
      }
    );
    const res = await worker.fetch(new Request('https://focusbro.net/?secret=do_not_leak'), throwingEnv, { waitUntil() {} });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const sentBody = fetchSpy.mock.calls[0][1].body;
    expect(sentBody).not.toContain('eve@focusbro.net');
    expect(sentBody).not.toContain('+14155550100');
    expect(sentBody).not.toContain('do_not_leak');
    expect(sentBody).toContain('[REDACTED_EMAIL]');
    expect(sentBody).toContain('[REDACTED_PHONE]');
  });
});
