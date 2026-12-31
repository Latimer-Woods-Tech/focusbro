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

describe('#457 / SKIN-WAVE3 — typeface disclosure across every privacy surface (no Google Fonts)', () => {
  it('states fonts are on-device (no Google Fonts), plus IP logging, zero tracking cookies and Sentry, in parity', async () => {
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
      expect(surface, label).toContain('typefaces already on your device');
      expect(surface, label).not.toContain('fonts.googleapis.com');
      expect(surface, label).not.toContain('fonts.gstatic.com');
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
    const dirty = `Auth failed for alice.smith+test@focusbro.net phone +15551234567 bare 4155550177 us11 14155550166 paren (555) 123-4567 tight=(555)123-4567 ukIntl +44 20 7946 0958 ukDom 07911 123456 token Bearer secret_tok_99 jwt ${jwt}`;
    const clean = scrubSentryPii(dirty);
    expect(clean).not.toContain('alice.smith');
    expect(clean).not.toContain('+15551234567');
    expect(clean).not.toContain('5551234567');
    expect(clean).not.toContain('4155550177');
    expect(clean).not.toContain('14155550166');
    expect(clean).not.toContain('(555) 123-4567');
    expect(clean).not.toContain('123-4567');
    expect(scrubSentryPii('(555) 123-4567')).toBe('[REDACTED_PHONE]');
    expect(scrubSentryPii('Twilio error for (415) 555-0100')).toBe('Twilio error for [REDACTED_PHONE]');
    expect(scrubSentryPii('US 11-digit hyphen 1555-123-4567 and 1(555)123-4567')).toBe('US 11-digit hyphen [REDACTED_PHONE] and [REDACTED_PHONE]');
    expect(scrubSentryPii('order 12345 on v1.2.3')).toBe('order 12345 on v1.2.3');
    expect(clean).not.toContain('7946 0958');
    expect(clean).not.toContain('07911 123456');
    expect(clean).not.toContain('123456');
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
    const err = new Error('SMS failed for bob@example.com at +14155550199 bare10 4155550188 bare11 14155550166 usHyphen 1555-123-4567 usParen1 1(555)987-6543 paren (415) 555-0100 ukIntl +44 20 7946 0958 ukDom 07911 654321 with Bearer my_secret_token');
    const req = new Request('https://focusbro.net/api/commitments/cm_secret_42/edit?token=secret&title=take+meds', {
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
    expect(payloads[0].body).not.toContain('4155550188');
    expect(payloads[0].body).not.toContain('14155550166');
    expect(payloads[0].body).not.toContain('1555-123-4567');
    expect(payloads[0].body).not.toContain('123-4567');
    expect(payloads[0].body).not.toContain('1(555)987-6543');
    expect(payloads[0].body).not.toContain('987-6543');
    const sentryEvent = JSON.parse(payloads[0].body.trim().split('\n')[2]);
    const excVal = sentryEvent.exception.values[0].value;
    const stackFn = sentryEvent.exception.values[0].stacktrace.frames[0].function;
    expect(excVal).toContain('usHyphen [REDACTED_PHONE] usParen1 [REDACTED_PHONE] paren [REDACTED_PHONE]');
    expect(excVal).not.toContain('1555-123-4567');
    expect(excVal).not.toContain('1(555)987-6543');
    expect(excVal).not.toContain('(415) 555-0100');
    expect(stackFn).toContain('usHyphen [REDACTED_PHONE] usParen1 [REDACTED_PHONE] paren [REDACTED_PHONE]');
    expect(stackFn).not.toContain('1555-123-4567');
    expect(payloads[0].body).not.toContain('(415) 555-0100');
    expect(payloads[0].body).not.toContain('555-0100');
    expect(payloads[0].body).not.toContain('+44 20 7946 0958');
    expect(payloads[0].body).not.toContain('7946 0958');
    expect(payloads[0].body).not.toContain('07911 654321');
    expect(payloads[0].body).not.toContain('654321');
    expect(payloads[0].body).not.toContain('my_secret_token');
    expect(payloads[0].body).not.toContain('take my private meds');
    expect(payloads[0].body).not.toContain('token=secret');
    expect(payloads[0].body).not.toContain('cm_secret_42');
    expect(payloads[0].body).toContain('/api/commitments/:id/edit');

    fetchSpy.mockRejectedValueOnce(new Error('Sentry down'));
    await expect(reportErrorToSentry(new Error('still safe'), { SENTRY_DSN: dsn }, null)).resolves.toBe(false);
  });

  it('scheduled() catch reports unhandled cron failure to Sentry when SENTRY_DSN is set, never throws, and never logs err.message to console.error regardless of DSN', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    const brokenEnv = {
      JWT_SECRET: 'test-secret',
      SENTRY_DSN: 'https://pubKey123@o42.ingest.sentry.io/98765',
      DB: { prepare: () => { throw new Error('D1 offline for user@focusbro.net private_note_secret'); } },
    };
    await expect(worker.scheduled({}, brokenEnv, { waitUntil() {} })).resolves.toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][1].body).not.toContain('user@focusbro.net');
    expect(fetchSpy.mock.calls[0][1].body).toContain('[REDACTED_EMAIL]');

    const noDsnEnv = {
      JWT_SECRET: 'test-secret',
      DB: { prepare: () => { throw new Error('D1 offline without DSN private_note_secret'); } },
    };
    await expect(worker.scheduled({}, noDsnEnv, { waitUntil() {} })).resolves.toBeUndefined();

    const allConsoleErr = errSpy.mock.calls.flat().map(String).join(' ');
    expect(allConsoleErr).not.toContain('private_note_secret');
    expect(allConsoleErr).not.toContain('D1 offline');
    expect(allConsoleErr).not.toContain('user@focusbro.net');
  });

  it('scheduled() secondary stage failure (retention_purge) logs fixed stage label, continues heartbeat, and leaks zero raw message/phone markers to console with DSN set or unset', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));

    const makeSecondaryFailEnv = (dsn) => {
      const kvStore = new Map();
      const makeOkStmt = () => {
        const s = {
          bind: () => s,
          first: async () => null,
          all: async () => ({ results: [] }),
          run: async () => ({ success: true, meta: { changes: 0 } }),
        };
        return s;
      };
      return {
        kvStore,
        env: {
          JWT_SECRET: 'test-secret',
          ...(dsn ? { SENTRY_DSN: dsn } : {}),
          KV_CACHE: {
            get: async (k) => (kvStore.has(k) ? kvStore.get(k) : null),
            put: async (k, v) => { kvStore.set(k, v); },
          },
          DB: {
            prepare(sql) {
              if (/DELETE FROM sessions|sessions/i.test(String(sql))) {
                const purgeErr = new Error('Retention purge failed for 4155550122 +44 20 7946 0958 private_purge_marker');
                purgeErr.name = 'CustomPurgeName_4155550133_private_purge_name_marker';
                throw purgeErr;
              }
              return makeOkStmt();
            },
          },
        },
      };
    };

    const withDsn = makeSecondaryFailEnv('https://pubKey123@o42.ingest.sentry.io/98765');
    await expect(worker.scheduled({}, withDsn.env, { waitUntil() {} })).resolves.toBeUndefined();

    const withoutDsn = makeSecondaryFailEnv('');
    await expect(worker.scheduled({}, withoutDsn.env, { waitUntil() {} })).resolves.toBeUndefined();

    // Heartbeat continued on both runs, serialized /health maps stage_errors[].error to closed category 'Error',
    // and zero name or message markers leak to KV, /health, or console
    for (const run of [withDsn, withoutDsn]) {
      expect(run.kvStore.size).toBeGreaterThan(0);
      const kvDump = [...run.kvStore.values()].join(' ');
      expect(kvDump).toContain('retention_purge');
      expect(kvDump).not.toContain('private_purge_marker');
      expect(kvDump).not.toContain('private_purge_name_marker');
      expect(kvDump).not.toContain('4155550122');
      expect(kvDump).not.toContain('4155550133');

      const healthRes = await worker.fetch(new Request('https://focusbro.net/health'), run.env, { waitUntil() {} });
      expect(healthRes.status).toBe(200);
      const healthText = await healthRes.text();
      expect(healthText).not.toContain('private_purge_marker');
      expect(healthText).not.toContain('private_purge_name_marker');
      expect(healthText).not.toContain('4155550122');
      expect(healthText).not.toContain('4155550133');
      const healthJson = JSON.parse(healthText);
      expect(healthJson.cron.last_summary.stage_errors).toEqual([{ stage: 'retention_purge', error: 'Error' }]);
    }

    const everyConsoleArg = [...errSpy.mock.calls, ...logSpy.mock.calls].flat().map(String).join(' ');
    expect(everyConsoleArg).toContain('[cron] retention_purge failed:');
    expect(everyConsoleArg).not.toContain('private_purge_marker');
    expect(everyConsoleArg).not.toContain('private_purge_name_marker');
    expect(everyConsoleArg).not.toContain('4155550122');
    expect(everyConsoleArg).not.toContain('4155550133');
    expect(everyConsoleArg).not.toContain('7946 0958');
    expect(everyConsoleArg).not.toContain('Retention purge failed');
  });

  it('top-level fetch() catch templates dynamic pathnames, never logs err.message to console.error regardless of DSN, and returns 500 JSON', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    const makeThrowingEnv = (dsn) => {
      let threw = false;
      return new Proxy(
        { JWT_SECRET: 'test-secret', ...(dsn ? { SENTRY_DSN: dsn } : {}) },
        {
          get(target, prop) {
            if (prop === 'ENV' && !threw) {
              threw = true;
              throw new Error('Uncaught crash for eve@focusbro.net 4155550100 private_fetch_detail');
            }
            return target[prop];
          },
        }
      );
    };
    const res = await worker.fetch(new Request('https://focusbro.net/coach/invite/secret_invite_tok_777?secret=do_not_leak', { headers: { Origin: 'https://www.focusbro.net' } }), makeThrowingEnv('https://pubKey123@o42.ingest.sentry.io/98765'), { waitUntil() {} });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const sentBody = fetchSpy.mock.calls[0][1].body;
    expect(sentBody).not.toContain('eve@focusbro.net');
    expect(sentBody).not.toContain('4155550100');
    expect(sentBody).not.toContain('do_not_leak');
    expect(sentBody).not.toContain('secret_invite_tok_777');
    expect(sentBody).toContain('/coach/invite/:id');
    expect(sentBody).toContain('[REDACTED_EMAIL]');
    expect(sentBody).toContain('[REDACTED_PHONE]');

    const resNoDsn = await worker.fetch(new Request('https://focusbro.net/coach/invite/secret_invite_tok_888', { headers: { Origin: 'https://www.focusbro.net' } }), makeThrowingEnv(''), { waitUntil() {} });
    expect(resNoDsn.status).toBe(500);
    const fetchErrLines = errSpy.mock.calls.flat().join(' ');
    expect(fetchErrLines).not.toContain('private_fetch_detail');
    expect(fetchErrLines).not.toContain('Uncaught crash');
    expect(fetchErrLines).not.toContain('secret_invite_tok');
  });

  it('POST /auth/login 500 logs fixed [AUTH] Login error label and zero phone or private-text markers across every console argument with DSN set and unset', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));

    for (const dsn of ['https://pubKey123@o42.ingest.sentry.io/98765', '']) {
      const loginEnv = {
        JWT_SECRET: 'test-secret',
        ...(dsn ? { SENTRY_DSN: dsn } : {}),
        KV_CACHE: { get: async () => null, put: async () => {} },
        DB: {
          prepare() {
            const loginErr = new Error('D1 login crash 14155550166 +44 20 7946 0958 07911 654321 private_login_secret');
            loginErr.name = 'CustomLoginName_07911_999888_private_login_name_secret';
            throw loginErr;
          },
        },
      };
      const res = await worker.fetch(new Request('https://focusbro.net/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'alice@focusbro.net', password: 'Password123!' }),
      }), loginEnv, { waitUntil() {} });
      expect(res.status).toBe(500);
    }

    const allArgs = [...errSpy.mock.calls, ...logSpy.mock.calls, ...warnSpy.mock.calls].flat().map(String).join(' ');
    expect(allArgs).toContain('[AUTH] Login error:');
    expect(allArgs).not.toContain('14155550166');
    expect(allArgs).not.toContain('7946 0958');
    expect(allArgs).not.toContain('07911 654321');
    expect(allArgs).not.toContain('654321');
    expect(allArgs).not.toContain('999888');
    expect(allArgs).not.toContain('private_login_secret');
    expect(allArgs).not.toContain('private_login_name_secret');
    expect(allArgs).not.toContain('alice@focusbro.net');
  });

  it('GET /health filters pre-existing legacy KV cron:last_summary stage_errors before cron runs, preserving stage and heartbeat', async () => {
    const nowISO = new Date().toISOString();
    const kvStore = new Map([
      ['cron:last_tick', nowISO],
      ['cron:stage_error_streak', '1'],
      ['cron:last_summary', JSON.stringify({
        at: nowISO,
        delivery: { scanned: 1, sent: 1, failed: 0, retry: 0 },
        stage_errors: [{
          stage: 'retention_purge',
          error: 'LegacyUnfilteredName_alice@focusbro.net_4155550144_legacy_kv_marker',
        }],
      })],
    ]);
    const legacyEnv = {
      JWT_SECRET: 'test-secret',
      BUILD_SHA: 'sha-legacy-read',
      KV_CACHE: {
        get: async (k) => (kvStore.has(k) ? kvStore.get(k) : null),
        put: async (k, v) => { kvStore.set(k, v); },
      },
      DB: { prepare: () => stmt },
    };

    const res = await worker.fetch(new Request('https://focusbro.net/health'), legacyEnv, { waitUntil() {} });
    expect(res.status).toBe(200);
    const rawText = await res.text();
    expect(rawText).not.toContain('legacy_kv_marker');
    expect(rawText).not.toContain('LegacyUnfilteredName');
    expect(rawText).not.toContain('alice@focusbro.net');
    expect(rawText).not.toContain('4155550144');

    const body = JSON.parse(rawText);
    expect(body.cron.last_tick).toBe(nowISO);
    expect(body.cron.stale).toBe(false);
    expect(body.cron.stage_error_streak).toBe(1);
    expect(body.cron.last_summary.stage_errors).toEqual([{ stage: 'retention_purge', error: 'Error' }]);
  });
});
