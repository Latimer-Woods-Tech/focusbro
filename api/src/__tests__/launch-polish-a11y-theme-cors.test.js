import { describe, it, expect } from 'vitest';
import {
  getCorsHeaders,
  corsHeaders,
  handleCORS,
  jsonResponse,
  errorResponse,
  successResponse,
  withCorsHeaders,
} from '../middleware.js';
import { pageShellStyle } from '../page-shell.js';
import { SHELL_CSS, guides, renderGuidePage, renderGuidesIndex } from '../guides/index.js';
import { renderFollowThroughPage, SAMPLE_FIGURES } from '../guides/follow-through.js';
import { renderReportPage } from '../report.js';
import { renderCoachPage } from '../coach.js';

function relativeLuminance(hex) {
  const clean = hex.replace('#', '');
  const full = clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean;
  const channels = [0, 2, 4]
    .map((i) => parseInt(full.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(hexA, hexB) {
  const [hi, lo] = [relativeLuminance(hexA), relativeLuminance(hexB)].sort((a, b) => b - a);
  return (hi + 0.05) / (lo + 0.05);
}

function extractInlineScript(html) {
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  if (!match) throw new Error('No inline <script> found in page HTML');
  return match[1];
}

function makeMiniDom(ids) {
  const elements = new Map();
  const makeEl = (id = '') => {
    const classes = new Set(
      ['signin', 'report', 'app', 'pro-preview', 'err', 'loadErr', 'signinErr', 'inviteMsg', 's-run-wrap', 'kept-note', 'milestone'].includes(id)
        ? ['hidden']
        : []
    );
    const listeners = {};
    const children = [];
    const node = {
      id,
      textContent: '',
      innerHTML: '',
      value: '',
      style: {},
      title: '',
      className: '',
      parentNode: { classList: { add() {}, remove() {} } },
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c),
        toggle: (c, force) => {
          if (force === undefined) {
            if (classes.has(c)) classes.delete(c); else classes.add(c);
          } else if (force) {
            classes.add(c);
          } else {
            classes.delete(c);
          }
        },
      },
      addEventListener: (evt, fn) => {
        listeners[evt] = listeners[evt] || [];
        listeners[evt].push(fn);
      },
      appendChild: (child) => { children.push(child); return child; },
      querySelector: () => null,
      setAttribute() {},
      getAttribute: () => null,
    };
    return node;
  };

  for (const id of ids) elements.set(id, makeEl(id));

  const document = {
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, makeEl(id));
      return elements.get(id);
    },
    querySelectorAll: () => [],
    createElement: (tag) => makeEl(tag),
    createTextNode: (txt) => ({ textContent: txt }),
  };
  return { document, elements };
}

describe('#471(b) — per-request dynamic CORS without Access-Control-Allow-Origin: null', () => {
  it('echoes allowed production origins with Vary: Origin', () => {
    for (const origin of ['https://focusbro.net', 'https://www.focusbro.net']) {
      const req = new Request('https://focusbro.net/api/commitments', {
        headers: { Origin: origin },
      });
      const headers = getCorsHeaders(req, { ENV: 'production' });
      expect(headers['Access-Control-Allow-Origin']).toBe(origin);
      expect(headers.Vary).toBe('Origin');

      const res = jsonResponse({ ok: true }, 200, req, { ENV: 'production' });
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe(origin);
      expect(res.headers.get('Vary')).toContain('Origin');
      expect(res.headers.get('Cache-Control')).toContain('no-store');
    }
  });

  it('never allows unowned focusbro.app / www.focusbro.app or hostile origins and never emits literal "null"', () => {
    for (const badOrigin of [
      'https://focusbro.app',
      'https://www.focusbro.app',
      'https://evil.example',
      'null',
    ]) {
      const req = new Request('https://focusbro.net/api/commitments', {
        headers: { Origin: badOrigin },
      });
      const headers = corsHeaders(req, { ENV: 'development' });
      expect(headers['Access-Control-Allow-Origin']).toBeUndefined();

      const res = jsonResponse({ ok: true }, 200, req, { ENV: 'development' });
      expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
      expect(res.headers.get('Access-Control-Allow-Origin')).not.toBe('null');
    }
  });

  it('omits Access-Control-Allow-Origin cleanly when Origin is absent and preserves 0-arg/1-arg callers', () => {
    expect(corsHeaders()['Access-Control-Allow-Origin']).toBeUndefined();

    const noOriginReq = new Request('https://focusbro.net/health');
    expect(getCorsHeaders(noOriginReq)['Access-Control-Allow-Origin']).toBeUndefined();

    for (const res of [
      jsonResponse({ ok: true }),
      jsonResponse({ error: 'Unauthorized' }, 401),
      errorResponse('Bad input', 400),
      successResponse({ saved: true }, 200),
    ]) {
      expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
    }
  });

  it('allows localhost:8787 and 127.0.0.1:8787 only when env.ENV === "development"', () => {
    for (const devOrigin of ['http://localhost:8787', 'http://127.0.0.1:8787']) {
      const req = new Request('http://localhost:8787/api/commitments', {
        headers: { Origin: devOrigin },
      });
      expect(getCorsHeaders(req, { ENV: 'production' })['Access-Control-Allow-Origin']).toBeUndefined();
      expect(getCorsHeaders(req)['Access-Control-Allow-Origin']).toBeUndefined();

      const devHeaders = getCorsHeaders(req, { ENV: 'development' });
      expect(devHeaders['Access-Control-Allow-Origin']).toBe(devOrigin);
      expect(devHeaders.Vary).toBe('Origin');
    }

    const wrongPort = new Request('http://localhost:8787/api/commitments', {
      headers: { Origin: 'http://localhost:3000' },
    });
    expect(getCorsHeaders(wrongPort, { ENV: 'development' })['Access-Control-Allow-Origin']).toBeUndefined();
  });

  it('computes OPTIONS preflight and withCorsHeaders per request without emitting "null" or "*"', () => {
    const allowedPreflight = handleCORS(
      new Request('https://focusbro.net/api/commitments', {
        method: 'OPTIONS',
        headers: { Origin: 'https://www.focusbro.net' },
      })
    );
    expect(allowedPreflight.status).toBe(204);
    expect(allowedPreflight.headers.get('Access-Control-Allow-Origin')).toBe('https://www.focusbro.net');
    expect(allowedPreflight.headers.get('Vary')).toContain('Origin');

    const deniedPreflight = handleCORS(
      new Request('https://focusbro.net/api/commitments', {
        method: 'OPTIONS',
        headers: { Origin: 'https://focusbro.app' },
      })
    );
    expect(deniedPreflight.headers.get('Access-Control-Allow-Origin')).toBeNull();

    const wrapped = withCorsHeaders(
      new Response('{}', { headers: { 'Access-Control-Allow-Origin': 'null', Vary: 'Accept-Encoding' } }),
      new Request('https://focusbro.net/api/x', { headers: { Origin: 'https://focusbro.net' } })
    );
    expect(wrapped.headers.get('Access-Control-Allow-Origin')).toBe('https://focusbro.net');
    expect(wrapped.headers.get('Vary')).toContain('Accept-Encoding');
    expect(wrapped.headers.get('Vary')).toContain('Origin');

    // Non-/api/public/* routes MUST strip wildcard '*' even if an upstream response set it.
    const strippedWildcard = withCorsHeaders(
      new Response('{}', { headers: { 'Access-Control-Allow-Origin': '*' } }),
      new Request('https://focusbro.net/api/commitments', { headers: { Origin: 'https://evil.example' } })
    );
    expect(strippedWildcard.headers.get('Access-Control-Allow-Origin')).toBeNull();

    // Intentional anonymous public figures under /api/public/* keep '*'.
    const keptPublicWildcard = withCorsHeaders(
      new Response('{}', { headers: { 'Access-Control-Allow-Origin': '*' } }),
      new Request('https://focusbro.net/api/public/follow-through.json', { headers: { Origin: 'https://evil.example' } })
    );
    expect(keptPublicWildcard.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  it('always includes Origin in Vary on absent or denied Origin so cacheable /guides/ responses cannot poison later allowed CORS requests', async () => {
    // 1. Direct navigation (absent Origin) on a cacheable page carrying Vary: User-Agent
    const unprimedGuide = withCorsHeaders(
      new Response('<html>guide</html>', {
        headers: { 'Cache-Control': 'public, max-age=300', Vary: 'User-Agent' },
      }),
      new Request('https://focusbro.net/guides/')
    );
    expect(unprimedGuide.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(unprimedGuide.headers.get('Vary')).toBe('User-Agent, Origin');

    // 2. Denied cross-origin request on the same cacheable page also varies on Origin
    const deniedGuide = withCorsHeaders(
      new Response('<html>guide</html>', {
        headers: { 'Cache-Control': 'public, max-age=300', Vary: 'User-Agent' },
      }),
      new Request('https://focusbro.net/guides/', { headers: { Origin: 'https://evil.example' } })
    );
    expect(deniedGuide.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(deniedGuide.headers.get('Vary')).toBe('User-Agent, Origin');

    // 3. Subsequent allowed www.focusbro.net CORS request gets ACAO + Vary: User-Agent, Origin
    const allowedGuide = withCorsHeaders(
      new Response('<html>guide</html>', {
        headers: { 'Cache-Control': 'public, max-age=300', Vary: 'User-Agent' },
      }),
      new Request('https://focusbro.net/guides/', { headers: { Origin: 'https://www.focusbro.net' } })
    );
    expect(allowedGuide.headers.get('Access-Control-Allow-Origin')).toBe('https://www.focusbro.net');
    expect(allowedGuide.headers.get('Vary')).toBe('User-Agent, Origin');

    // 4. Denied OPTIONS preflight and absent-Origin JSON responses also include Vary: Origin
    expect(getCorsHeaders(new Request('https://focusbro.net/health')).Vary).toBe('Origin');
    expect(
      handleCORS(
        new Request('https://focusbro.net/api/commitments', {
          method: 'OPTIONS',
          headers: { Origin: 'https://evil.example' },
        })
      ).headers.get('Vary')
    ).toBe('Origin');

    // 5. End-to-end live Worker fetch on cacheable /guides/ without Origin, then with www.focusbro.net
    const { default: worker } = await import('../index.js');
    const navRes = await worker.fetch(new Request('https://focusbro.net/guides/'), { ENV: 'production' });
    expect(navRes.status).toBe(200);
    expect(navRes.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(navRes.headers.get('Vary')).toContain('User-Agent');
    expect(navRes.headers.get('Vary')).toContain('Origin');

    const corsRes = await worker.fetch(
      new Request('https://focusbro.net/guides/', { headers: { Origin: 'https://www.focusbro.net' } }),
      { ENV: 'production' }
    );
    expect(corsRes.status).toBe(200);
    expect(corsRes.headers.get('Access-Control-Allow-Origin')).toBe('https://www.focusbro.net');
    expect(corsRes.headers.get('Vary')).toContain('User-Agent');
    expect(corsRes.headers.get('Vary')).toContain('Origin');
  });
});

describe('#472(b) & #472(c) — link underlines and >=24px WCAG 2.5.8 target sizes', () => {
  it('underlines inline prose and .lede links on /guides/ while keeping card and CTA links un-underlined', () => {
    expect(SHELL_CSS).toMatch(/\.lede a[^{]*\{[^}]*text-decoration:\s*underline/);
    expect(SHELL_CSS).toMatch(/p a[^{]*\{[^}]*text-decoration:\s*underline/);
    expect(SHELL_CSS).toMatch(/text-underline-offset:\s*[2-4]px/);
    expect(SHELL_CSS).toMatch(/a\.card[^{]*\{[^}]*text-decoration:\s*none/);
    expect(SHELL_CSS).toMatch(/a\.app-cta[^{]*\{[^}]*text-decoration:\s*none/);

    const indexHtml = renderGuidesIndex(guides);
    const articleHtml = renderGuidePage(guides[0]);
    const indexMethodologyHtml = renderFollowThroughPage(SAMPLE_FIGURES);
    for (const html of [indexHtml, articleHtml, indexMethodologyHtml]) {
      expect(html).toContain('text-underline-offset:');
    }
  });

  it('enforces >= 28x28px (>= 24x24px WCAG 2.5.8) tap targets on page-shell and /guides/ nav/footer/action links', () => {
    const shell = pageShellStyle();
    expect(shell).toMatch(/\.pagenav a\s*\{[^}]*display:\s*inline-flex/);
    expect(shell).toMatch(/\.pagenav a\s*\{[^}]*align-items:\s*center/);
    const navMinW = Number((shell.match(/\.pagenav a\s*\{[^}]*min-width:\s*(\d+)px/) || [])[1] || 0);
    const navMinH = Number((shell.match(/\.pagenav a\s*\{[^}]*min-height:\s*(\d+)px/) || [])[1] || 0);
    expect(navMinW).toBeGreaterThanOrEqual(28);
    expect(navMinH).toBeGreaterThanOrEqual(28);

    expect(shell).toMatch(/\.footnote a[^{]*\{[^}]*min-height:\s*(2[4-9]|[3-9]\d)px/);
    expect(shell).toMatch(/\.footnote a[^{]*\{[^}]*min-width:\s*(2[4-9]|[3-9]\d)px/);
    expect(shell).toMatch(/\.actions a[^{]*\{[^}]*min-height:\s*(2[4-9]|[3-9]\d)px/);

    expect(SHELL_CSS).toMatch(/header\.site a,\s*footer\.site a[^{]*\{[^}]*display:\s*inline-flex/);
    expect(SHELL_CSS).toMatch(/header\.site a,\s*footer\.site a[^{]*\{[^}]*align-items:\s*center/);
    const guideMinW = Number((SHELL_CSS.match(/header\.site a,\s*footer\.site a[^{]*\{[^}]*min-width:\s*(\d+)px/) || [])[1] || 0);
    const guideMinH = Number((SHELL_CSS.match(/header\.site a,\s*footer\.site a[^{]*\{[^}]*min-height:\s*(\d+)px/) || [])[1] || 0);
    expect(guideMinW).toBeGreaterThanOrEqual(28);
    expect(guideMinH).toBeGreaterThanOrEqual(28);
  });
});

describe('#474 — /guides/ prefers-color-scheme: dark tokens (WCAG AA >= 4.5:1) and @media print', () => {
  it('defines light and prefers-color-scheme: dark tokens on /guides/ with >= 4.5:1 AA contrast', () => {
    expect(SHELL_CSS).toContain('@media (prefers-color-scheme: dark)');

    const lightBlock = (SHELL_CSS.match(/:root\s*\{([^}]+)\}/) || [])[1] || '';
    const darkMedia = (SHELL_CSS.match(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([^}]+)\}/) || [])[1] || '';
    expect(lightBlock).toBeTruthy();
    expect(darkMedia).toBeTruthy();

    const readVar = (css, name) => {
      const m = css.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{3,6})`));
      if (!m) throw new Error(`Missing --${name} in CSS block`);
      return m[1];
    };

    for (const [label, block] of [['light', lightBlock], ['dark', darkMedia]]) {
      const bg = readVar(block, 'guide-bg');
      const surface = readVar(block, 'guide-surface');
      const text = readVar(block, 'guide-text');
      const muted = readVar(block, 'guide-text-muted');
      const link = readVar(block, 'guide-link');
      const ctaBg = readVar(block, 'guide-cta-bg');
      const ctaFg = readVar(block, 'guide-cta-fg');

      expect(contrastRatio(text, bg), `${label} text on bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(text, surface), `${label} text on surface`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(muted, bg), `${label} muted on bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(muted, surface), `${label} muted on surface`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(link, bg), `${label} link on bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(link, surface), `${label} link on surface`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(ctaFg, ctaBg), `${label} cta fg on cta bg`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('includes @media print rules hiding nav and interactive CTA chrome in both page-shell and /guides/', () => {
    const shell = pageShellStyle();
    expect(shell).toContain('@media print');
    const shellPrint = shell.slice(shell.indexOf('@media print'));
    expect(shellPrint).toMatch(/\.pagenav[^{]*\{[^}]*display:\s*none/);
    expect(shellPrint).toMatch(/\.actions[^{]*\{[^}]*display:\s*none/);
    expect(shellPrint).toContain('#fff');
    expect(shellPrint).toContain('#000');

    expect(SHELL_CSS).toContain('@media print');
    const guidePrint = SHELL_CSS.slice(SHELL_CSS.indexOf('@media print'));
    expect(guidePrint).toMatch(/header\.site[^{]*\{[^}]*display:\s*none/);
    expect(guidePrint).toMatch(/nav[^{]*\{[^}]*display:\s*none/);
    expect(guidePrint).toMatch(/\.app-cta[^{]*\{[^}]*display:\s*none/);
    expect(guidePrint).toContain('#fff');
    expect(guidePrint).toContain('#000');
  });
});

describe('#472(e) — signed-out /me/report and /coach/ zero-401 console hygiene', () => {
  it('/me/report renders calm signed-out state without firing a 401 /api/me/report request', async () => {
    const html = renderReportPage();
    const script = extractInlineScript(html);
    const { document, elements } = makeMiniDom([
      'intro', 'signin', 'report', 'headline', 's-week', 's-run-wrap', 's-run', 's-total',
      'spark', 'momentum-summary', 'kept-note', 'showed-up', 'milestone', 'rhythms-intro',
      'rhythms', 'next-step', 'report-actions', 'action-note', 'pro-preview', 'pro-preview-copy',
      'err', 'copy', 'share', 'download',
    ]);

    const calls = [];
    const fakeFetch = async (url) => {
      calls.push(url);
      if (url === '/auth/session?probe=1') {
        return new Response(JSON.stringify({ authenticated: false }), { status: 200 });
      }
      if (url === '/api/me/report') {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const storage = { getItem: () => null, removeItem() {} };
    const run = new Function('document', 'window', 'localStorage', 'navigator', 'fetch', script);
    run(document, { location: { href: '' } }, storage, {}, fakeFetch);

    await new Promise((r) => setTimeout(r, 20));
    expect(calls).not.toContain('/api/me/report');
    expect(elements.get('signin').classList.contains('hidden')).toBe(false);
    expect(elements.get('report').classList.contains('hidden')).toBe(true);
  });

  it('/me/report still loads /api/me/report when authenticated', async () => {
    const html = renderReportPage();
    const script = extractInlineScript(html);
    const { document, elements } = makeMiniDom([
      'intro', 'signin', 'report', 'headline', 's-week', 's-run-wrap', 's-run', 's-total',
      'spark', 'momentum-summary', 'kept-note', 'showed-up', 'milestone', 'rhythms-intro',
      'rhythms', 'next-step', 'report-actions', 'action-note', 'pro-preview', 'pro-preview-copy',
      'err', 'copy', 'share', 'download',
    ]);

    const calls = [];
    const fakeFetch = async (url) => {
      calls.push(url);
      if (url === '/auth/session?probe=1') {
        return new Response(JSON.stringify({ authenticated: true }), { status: 200 });
      }
      if (url === '/api/me/report') {
        return new Response(JSON.stringify({
          preview: true,
          report: { intro: 'Your week', headline: 'You kept 3 words.', kept_this_week: 3, pro_preview: 'Full in Pro' },
          text: '',
        }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const storage = { getItem: () => null, removeItem() {} };
    const run = new Function('document', 'window', 'localStorage', 'navigator', 'fetch', script);
    run(document, { location: { href: '' } }, storage, {}, fakeFetch);

    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toContain('/api/me/report');
    expect(elements.get('report').classList.contains('hidden')).toBe(false);
    expect(elements.get('signin').classList.contains('hidden')).toBe(true);
  });

  it('/me/report surfaces an actionable retry error (#err) instead of #signin on transient 5xx or network probe failures', async () => {
    const html = renderReportPage();
    const script = extractInlineScript(html);

    for (const failureMode of ['http503', 'network']) {
      const { document, elements } = makeMiniDom([
        'intro', 'signin', 'report', 'headline', 's-week', 's-run-wrap', 's-run', 's-total',
        'spark', 'momentum-summary', 'kept-note', 'showed-up', 'milestone', 'rhythms-intro',
        'rhythms', 'next-step', 'report-actions', 'action-note', 'pro-preview', 'pro-preview-copy',
        'err', 'copy', 'share', 'download',
      ]);
      const fakeFetch = async () => {
        if (failureMode === 'network') throw new TypeError('Failed to fetch');
        return new Response(JSON.stringify({ error: 'Session check temporarily unavailable' }), { status: 503 });
      };
      const storage = { getItem: () => null, removeItem() {} };
      const run = new Function('document', 'window', 'localStorage', 'navigator', 'fetch', script);
      run(document, { location: { href: '' } }, storage, {}, fakeFetch);

      await new Promise((r) => setTimeout(r, 20));
      expect(elements.get('signin').classList.contains('hidden')).toBe(true);
      expect(elements.get('err').classList.contains('hidden')).toBe(false);
      expect(elements.get('err').textContent).toContain('Try again in a moment');
    }
  });

  it('live Worker /coach/ serves renderCoachPage() as its single source of truth with zero 401 requests when signed out (both empty storage and expired legacy token)', async () => {
    const { default: worker } = await import('../index.js');
    const env = {
      BUILD_SHA: 'test',
      JWT_SECRET: 'test-jwt-secret-32-chars-minimum-ok',
      KV_CACHE: { get: async () => null, put: async () => {} },
      DB: { prepare() { return { bind() { return this; }, first: async () => null, all: async () => ({ results: [] }), run: async () => ({ success: true, meta: { changes: 0 } }) }; } },
    };
    const servedRes = await worker.fetch(new Request('https://focusbro.net/coach/'), { ...env, ENV: 'production' }, {});
    expect(servedRes.status).toBe(200);
    const html = await servedRes.text();
    expect(html).toBe(renderCoachPage());
    const script = extractInlineScript(html);

    async function runCoachBoot(initialToken, customFetch = null) {
      const { document, elements } = makeMiniDom([
        'intro', 'loadErr', 'loadErrMsg', 'retryLoad', 'signin', 'signinForm', 'email', 'password', 'signinErr',
        'app', 'inviteForm', 'inviteEmail', 'inviteLabel', 'inviteMsg',
        'digest', 'roster', 'signout',
      ]);
      const calls = [];
      const statuses = [];
      let storedToken = initialToken;
      const storage = {
        getItem: (k) => (k === 'focusbro_token' ? storedToken : null),
        removeItem: (k) => { if (k === 'focusbro_token') storedToken = null; },
      };
      const liveFetch = async (url, init = {}) => {
        calls.push(url);
        if (customFetch) {
          const res = await customFetch(url, init);
          statuses.push(res.status);
          return res;
        }
        const res = await worker.fetch(new Request(`https://focusbro.net${url}`, init), { ...env, ENV: 'production' }, {});
        statuses.push(res.status);
        return res;
      };
      const run = new Function('document', 'window', 'localStorage', 'navigator', 'fetch', script);
      run(document, { location: { href: '' } }, storage, {}, liveFetch);
      await new Promise((r) => setTimeout(r, 25));
      return { calls, statuses, elements, getStoredToken: () => storedToken };
    }

    // 1. Empty localStorage -> quiet /auth/session?probe=1 (200), zero 401s
    const emptyBoot = await runCoachBoot(null);
    expect(emptyBoot.statuses).not.toContain(401);
    expect(emptyBoot.calls).toEqual(['/auth/session?probe=1']);
    expect(emptyBoot.elements.get('signin').classList.contains('hidden')).toBe(false);
    expect(emptyBoot.elements.get('app').classList.contains('hidden')).toBe(true);

    // 2. Expired/stale legacy focusbro_token in localStorage -> quiet /auth/exchange?probe=1 (200)
    // followed by /auth/session?probe=1 (200), clearing stale token with ZERO 401s!
    const staleBoot = await runCoachBoot('expired.legacy.jwt');
    expect(staleBoot.statuses).not.toContain(401);
    expect(staleBoot.calls).toEqual(['/auth/exchange?probe=1', '/auth/session?probe=1']);
    expect(staleBoot.getStoredToken()).toBeNull();
    expect(staleBoot.elements.get('signin').classList.contains('hidden')).toBe(false);
    expect(staleBoot.elements.get('app').classList.contains('hidden')).toBe(true);

    // 3. Transient 503 on /auth/session?probe=1 or /auth/exchange?probe=1 shows #loadErr (retry UI),
    // keeps #signin hidden, and preserves localStorage token during outage!
    const transientProbe = await runCoachBoot(
      null,
      async () => new Response(JSON.stringify({ error: 'D1 unavailable' }), { status: 503 }),
    );
    expect(transientProbe.elements.get('loadErr').classList.contains('hidden')).toBe(false);
    expect(transientProbe.elements.get('signin').classList.contains('hidden')).toBe(true);

    const transientExchange = await runCoachBoot(
      'valid.legacy.jwt',
      async () => new Response(JSON.stringify({ error: 'D1 unavailable' }), { status: 503 }),
    );
    expect(transientExchange.elements.get('loadErr').classList.contains('hidden')).toBe(false);
    expect(transientExchange.elements.get('signin').classList.contains('hidden')).toBe(true);
    expect(transientExchange.getStoredToken()).toBe('valid.legacy.jwt');

    // 4. Direct POST /auth/exchange without ?probe=1 still returns 401 for existing API callers
    const directExchange = await worker.fetch(
      new Request('https://focusbro.net/auth/exchange', {
        method: 'POST',
        headers: { Authorization: 'Bearer expired.legacy.jwt' },
      }),
      { ...env, ENV: 'production' },
      {},
    );
    expect(directExchange.status).toBe(401);
  });

  it('live Worker routes (/health, /api/commitments, and /coach/) enforce per-request CORS without null and use ?probe=1', async () => {
    const { default: worker } = await import('../index.js');
    const env = {
      BUILD_SHA: 'test',
      KV_CACHE: { get: async () => null, put: async () => {} },
      DB: { prepare() { return { bind() { return this; }, first: async () => null, all: async () => ({ results: [] }), run: async () => ({ success: true }) }; } },
    };

    const hostileRes = await worker.fetch(
      new Request('https://focusbro.net/health', { headers: { Origin: 'https://evil.example' } }),
      env,
      {},
    );
    expect(hostileRes.headers.get('Access-Control-Allow-Origin')).toBeNull();

    const allowedRes = await worker.fetch(
      new Request('https://focusbro.net/health', { headers: { Origin: 'https://www.focusbro.net' } }),
      env,
      {},
    );
    expect(allowedRes.headers.get('Access-Control-Allow-Origin')).toBe('https://www.focusbro.net');
    expect(allowedRes.headers.get('Vary') || '').toContain('Origin');

    // ENV=development passes runtimeEnv to both GET and OPTIONS so localhost:8787 works locally while prod rejects it.
    const prodLocalRes = await worker.fetch(
      new Request('https://focusbro.net/health', { headers: { Origin: 'http://localhost:8787' } }),
      { ...env, ENV: 'production' },
      {},
    );
    expect(prodLocalRes.headers.get('Access-Control-Allow-Origin')).toBeNull();

    const devGetRes = await worker.fetch(
      new Request('http://localhost:8787/health', { headers: { Origin: 'http://localhost:8787' } }),
      { ...env, ENV: 'development' },
      {},
    );
    expect(devGetRes.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:8787');
    expect(devGetRes.headers.get('Vary') || '').toContain('Origin');

    const devOptRes = await worker.fetch(
      new Request('http://localhost:8787/api/commitments', { method: 'OPTIONS', headers: { Origin: 'http://localhost:8787' } }),
      { ...env, ENV: 'development' },
      {},
    );
    expect(devOptRes.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:8787');
    expect(devOptRes.headers.get('Vary') || '').toContain('Origin');

    const coachRes = await worker.fetch(new Request('https://focusbro.net/coach/'), env, {});
    expect(coachRes.status).toBe(200);
    const coachHtml = await coachRes.text();
    expect(coachHtml).toContain("fetch('/auth/session?probe=1'");
    expect(coachHtml).not.toContain("fetch('/auth/session',");
  });
});
