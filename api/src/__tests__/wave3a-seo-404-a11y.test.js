import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import worker from '../index.js';
import servedHtml from '../html.js';
import { scanDesignLaw, findDimmedTextRules, TREATMENT_CLAIM_PATTERNS, AI_BRANDING } from '../design-law.js';

const stmt = {
  bind() { return stmt; },
  first: async () => null,
  all: async () => ({ results: [] }),
  run: async () => ({ success: true }),
};

const baseEnv = {
  JWT_SECRET: 'test-secret',
  BUILD_SHA: 'wave3a-test',
  KV_CACHE: { get: async () => null, put: async () => {} },
  DB: { prepare: () => stmt },
};

function requestWorker(url, init = {}, env = baseEnv) {
  return worker.fetch(new Request(url, init), env, { waitUntil() {} });
}

function relativeLuminance(hex) {
  const channels = [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(hexA, hexB) {
  const [low, high] = [relativeLuminance(hexA), relativeLuminance(hexB)].sort((a, b) => a - b);
  return (high + 0.05) / (low + 0.05);
}

function extractMeta(html, attrName, attrValue) {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const forward = new RegExp(`<meta\\s+[^>]*${attrName}=["']${escaped}["'][^>]*content=["']([^"']+)["'][^>]*>`, 'i');
  const backward = new RegExp(`<meta\\s+[^>]*content=["']([^"']+)["'][^>]*${attrName}=["']${escaped}["'][^>]*>`, 'i');
  const m = html.match(forward) || html.match(backward);
  return m ? m[1] : null;
}

function extractCanonical(html) {
  const forward = /<link\s+[^>]*rel=["']canonical["'][^>]*href=["']([^"']+)["'][^>]*>/i;
  const backward = /<link\s+[^>]*href=["']([^"']+)["'][^>]*rel=["']canonical["'][^>]*>/i;
  const m = html.match(forward) || html.match(backward);
  return m ? m[1] : null;
}

function normalizeAccText(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

describe('#473a — www.focusbro.net canonical host redirect', () => {
  it('redirects https://www.focusbro.net/foo?bar=1 to https://focusbro.net/foo?bar=1 with 301', async () => {
    const res = await requestWorker('https://www.focusbro.net/foo?bar=1');
    expect(res.status).toBe(301);
    expect(res.headers.get('Location')).toBe('https://focusbro.net/foo?bar=1');
  });

  it('redirects http://www.focusbro.net directly to https://focusbro.net in one hop', async () => {
    const res = await requestWorker('http://www.focusbro.net/privacy?utm_source=test');
    expect(res.status).toBe(301);
    expect(res.headers.get('Location')).toBe('https://focusbro.net/privacy?utm_source=test');
  });

  it('does not self-redirect https://focusbro.net requests', async () => {
    const rootRes = await requestWorker('https://focusbro.net/');
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get('Location')).toBeNull();

    const missingRes = await requestWorker('https://focusbro.net/foo', {
      headers: { Accept: 'text/html' },
    });
    expect(missingRes.status).toBe(404);
    expect(missingRes.headers.get('Location')).toBeNull();
  });
});

describe('#472d — calm HTML 404 for browsers and JSON 404 for API/non-HTML callers', () => {
  it('serves a calm, dark-mode-ready, Design-Law-clean HTML5 404 page to browsers without echoing untrusted paths', async () => {
    const res = await requestWorker('https://focusbro.net/nonexistent-page', {
      headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
    });
    expect(res.status).toBe(404);
    expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('Cache-Control')).toBe('no-store');

    const html = await res.text();
    expect(html.toLowerCase()).toContain('<!doctype html>');
    expect(html).toMatch(/<html\s+[^>]*lang="en"/i);
    expect(html).toMatch(/<meta\s+charset="utf-8"/i);
    expect(html).toMatch(/<meta\s+name="viewport"/i);
    expect(html).toContain('<title>Page not found — FocusBro</title>');
    expect(html).toContain('<main');
    expect(html).toContain('@media (prefers-color-scheme: dark)');
    expect(html).toContain('href="/"');
    expect(html).toContain('href="/me/"');
    expect(html).not.toContain('nonexistent-page');

    const styleMatch = html.match(/<style>([\s\S]*?)<\/style>/i);
    expect(styleMatch).toBeTruthy();
    const css = styleMatch[1];
    expect(findDimmedTextRules(css)).toEqual([]);

    const lightBlock = css.slice(0, css.indexOf('@media (prefers-color-scheme: dark)'));
    const darkBlock = css.slice(css.indexOf('@media (prefers-color-scheme: dark)'));
    const token = (block, name) => block.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`))[1];

    expect(contrastRatio(token(lightBlock, 'text'), token(lightBlock, 'bg'))).toBeGreaterThanOrEqual(7);
    expect(contrastRatio(token(lightBlock, 'muted'), token(lightBlock, 'card'))).toBeGreaterThanOrEqual(7);
    expect(contrastRatio(token(lightBlock, 'link'), token(lightBlock, 'card'))).toBeGreaterThanOrEqual(7);

    expect(contrastRatio(token(darkBlock, 'text'), token(darkBlock, 'bg'))).toBeGreaterThanOrEqual(7);
    expect(contrastRatio(token(darkBlock, 'muted'), token(darkBlock, 'card'))).toBeGreaterThanOrEqual(7);
    expect(contrastRatio(token(darkBlock, 'link'), token(darkBlock, 'card'))).toBeGreaterThanOrEqual(7);

    const visibleCopy = [...html.replace(/<style[\s\S]*?<\/style>/gi, '').matchAll(/>([^<>]+)</g)]
      .map((m) => m[1].replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    expect(visibleCopy.length).toBeGreaterThan(2);
    for (const line of visibleCopy) {
      expect(scanDesignLaw(line, { allowAdhd: false }), line).toEqual([]);
    }
  });

  it('never reflects XSS payloads from pathname or query string in HTML 404', async () => {
    const res = await requestWorker('https://focusbro.net/%3Cscript%3Ealert(1)%3C/script%3E?q=%3Cimg%20src=x%20onerror=alert(1)%3E', {
      headers: { Accept: 'text/html' },
    });
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toContain('alert(1)');
    expect(html).not.toContain('onerror');
  });

  it('supports HEAD requests for browser 404 with empty body', async () => {
    const res = await requestWorker('https://focusbro.net/missing-head-page', {
      method: 'HEAD',
      headers: { Accept: 'text/html' },
    });
    expect(res.status).toBe(404);
    expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(await res.text()).toBe('');
  });

  it('preserves JSON {"error":"Not found"} for /api/* (even with Accept: text/html) and non-HTML requests', async () => {
    const apiHtmlAccept = await requestWorker('https://focusbro.net/api/nonexistent', {
      headers: { Accept: 'text/html,application/xhtml+xml' },
    });
    expect(apiHtmlAccept.status).toBe(404);
    expect(apiHtmlAccept.headers.get('Content-Type')).toContain('application/json');
    expect(await apiHtmlAccept.json()).toEqual({ error: 'Not found' });

    const jsonAccept = await requestWorker('https://focusbro.net/nonexistent', {
      headers: { Accept: 'application/json' },
    });
    expect(jsonAccept.status).toBe(404);
    expect(jsonAccept.headers.get('Content-Type')).toContain('application/json');
    expect(await jsonAccept.json()).toEqual({ error: 'Not found' });

    const postHtmlAccept = await requestWorker('https://focusbro.net/nonexistent', {
      method: 'POST',
      headers: { Accept: 'text/html', Origin: 'https://focusbro.net' },
    });
    expect(postHtmlAccept.status).toBe(404);
    expect(await postHtmlAccept.json()).toEqual({ error: 'Not found' });
  });
});

describe('#473a,b,c — canonical tags, Open Graph metadata, and manifest.json shortcuts parity', () => {
  const expectedPages = [
    { routes: ['/'], publicFile: '../../../public/index.html', canonical: 'https://focusbro.net/' },
    { routes: ['/privacy', '/privacy.html'], publicFile: '../../../public/privacy.html', canonical: 'https://focusbro.net/privacy.html' },
    { routes: ['/terms', '/terms.html'], publicFile: '../../../public/terms.html', canonical: 'https://focusbro.net/terms.html' },
    { routes: ['/about', '/about.html'], publicFile: '../../../public/about.html', canonical: 'https://focusbro.net/about.html' },
    { routes: ['/contact', '/contact.html'], publicFile: '../../../public/contact.html', canonical: 'https://focusbro.net/contact.html' },
  ];

  it('serves exact canonical and Open Graph tags on /, /privacy, /terms, /about, /contact and public/*.html', async () => {
    for (const page of expectedPages) {
      const staticHtml = readFileSync(new URL(page.publicFile, import.meta.url), 'utf8');
      const surfaces = [[`file:${page.publicFile}`, staticHtml]];

      for (const route of page.routes) {
        const res = await requestWorker(`https://focusbro.net${route}`, {
          headers: { Accept: 'text/html' },
        });
        expect(res.status, route).toBe(200);
        surfaces.push([`GET ${route}`, await res.text()]);
      }

      for (const [label, html] of surfaces) {
        expect(extractCanonical(html), `${label} canonical`).toBe(page.canonical);
        expect(extractMeta(html, 'property', 'og:url'), `${label} og:url`).toBe(page.canonical);
        expect(extractMeta(html, 'property', 'og:type'), `${label} og:type`).toBe('website');
        expect(extractMeta(html, 'property', 'og:site_name'), `${label} og:site_name`).toBe('FocusBro');

        const ogTitle = extractMeta(html, 'property', 'og:title');
        const ogDesc = extractMeta(html, 'property', 'og:description');
        const metaDesc = extractMeta(html, 'name', 'description');
        expect(ogTitle, `${label} og:title`).toBeTruthy();
        expect(ogDesc, `${label} og:description`).toBeTruthy();
        expect(metaDesc, `${label} meta description`).toBeTruthy();

        expect(scanDesignLaw(ogTitle, { allowAdhd: false }), `${label} og:title law`).toEqual([]);
        expect(scanDesignLaw(ogDesc, { allowAdhd: false }), `${label} og:description law`).toEqual([]);
        for (const pat of [...TREATMENT_CLAIM_PATTERNS, AI_BRANDING]) {
          expect(metaDesc, `${label} description clinical/AI`).not.toMatch(pat);
        }
        if (page.canonical !== 'https://focusbro.net/') {
          expect(scanDesignLaw(metaDesc, { allowAdhd: false }), `${label} description law`).toEqual([]);
        }
      }
    }
  });

  it('keeps #489 non-clinical manifest copy and includes the "Your words" -> "/me/" shortcut in both public and Worker manifest.json', async () => {
    const publicManifest = JSON.parse(readFileSync(new URL('../../../public/manifest.json', import.meta.url), 'utf8'));
    const servedManifest = await (await requestWorker('https://focusbro.net/manifest.json')).json();

    for (const [label, manifest] of [['public/manifest.json', publicManifest], ['GET /manifest.json', servedManifest]]) {
      expect(manifest.name, label).toBe('FocusBro - Focus & Wellness');
      expect(scanDesignLaw(manifest.description, { allowAdhd: false }), label).toEqual([]);
      const urls = manifest.shortcuts.map((s) => s.url);
      expect(urls, label).toContain('/?tool=pomodoro');
      expect(urls, label).toContain('/?tool=breathing');
      expect(urls, label).toContain('/me/');
      const wordsShortcut = manifest.shortcuts.find((s) => s.url === '/me/');
      expect(wordsShortcut.name, label).toBe('Your words');
    }
  });
});

describe('#472a — #navHome and .app-nav accessible names match visible text across 360px, 390px, and desktop viewports', () => {
  function extractAppNavControls(html) {
    const navMatch = html.match(/<nav class="app-nav"[\s\S]*?<\/nav>/);
    expect(navMatch).toBeTruthy();
    const controls = [];
    for (const m of navMatch[0].matchAll(/<(button|a)\b([^>]*)>([\s\S]*?)<\/\1>/g)) {
      const attrs = m[2];
      const inner = m[3];
      const id = (attrs.match(/\bid="([^"]+)"/) || [])[1] || null;
      const ariaLabel = (attrs.match(/\baria-label="([^"]+)"/) || [])[1] || null;
      controls.push({ tag: m[1], id, ariaLabel, inner });
    }
    return controls;
  }

  function visibleTextAtViewport(innerHtml, widthPx) {
    let chunk = innerHtml
      .replace(/<svg[\s\S]*?<\/svg>/gi, '')
      .replace(/<[^>]*aria-hidden="true"[^>]*>[\s\S]*?<\/[^>]+>/gi, '');
    if (widthPx <= 680) {
      chunk = chunk.replace(/<span class="nav-label-desktop">[\s\S]*?<\/span>/gi, '');
    } else {
      chunk = chunk.replace(/<span class="nav-label-mobile">[\s\S]*?<\/span>/gi, '');
    }
    return chunk.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }

  it('eliminates WCAG 2.5.3 label-content-name-mismatch on #navHome and all visible nav controls at 360px, 390px, and 1280px', () => {
    const rawHtml = readFileSync(new URL('../../../public/index.html', import.meta.url), 'utf8');
    for (const [surfaceName, html] of [['public/index.html', rawHtml], ['api/src/html.js', servedHtml]]) {
      const controls = extractAppNavControls(html);
      const navHome = controls.find((c) => c.id === 'navHome');
      expect(navHome, `${surfaceName} #navHome`).toBeTruthy();

      for (const viewport of [360, 390, 1280]) {
        for (const ctrl of controls) {
          if (viewport <= 680 && ctrl.id === 'themeToggle') continue; // display: none at <=680px
          const visible = visibleTextAtViewport(ctrl.inner, viewport);
          const accessibleName = ctrl.ariaLabel || visible;
          const normVisible = normalizeAccText(visible);
          const normAcc = normalizeAccText(accessibleName);
          expect(normVisible.length, `${surfaceName} ${ctrl.id || ctrl.tag} @${viewport}px visible`).toBeGreaterThan(0);
          expect(
            normAcc.includes(normVisible),
            `${surfaceName} ${ctrl.id || ctrl.tag} @${viewport}px: accessible name "${accessibleName}" must contain visible text "${visible}"`,
          ).toBe(true);
        }
      }
    }
  });
});
