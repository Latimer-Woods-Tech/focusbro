/**
 * Wave 3B — Issue #468 + Slice TB-4 (FB-MR-12 / Factory#3624):
 *  1. #468: Public / non-founder GET /me/ HTML and ME_PAGE_SCRIPT omit
 *     "Acquisition scorecard" copy; founder-authenticated GET /api/internal/metrics
 *     supplies the scorecard heading/subtitle and ME_PAGE_SCRIPT renders it
 *     dynamically ONLY after 200 OK with valid metrics.
 *  2. TB-4: Consented /me/?import_title=...&import_at=... pre-fill handoff
 *     sanitizes & validates query params, formats ISO instants as human-readable
 *     local time while preserving the exact UTC instant for start_at on submit
 *     (cleared if the user edits #startAt), converts 00:00..23:59 HH:MM to
 *     explicit am/pm so small hours (00:00..05:59) parse reliably, scrubs
 *     import_title & import_at via history.replaceState, and NEVER auto-creates
 *     a commitment or mutates D1 on page load.
 */
import { describe, it, expect, vi } from 'vitest';
import worker from '../index.js';
import { scanDesignLaw } from '../design-law.js';
import { CONSENT_VERSION, consentLanguage } from '../consent.js';
import {
  renderMePage,
  ME_PAGE_SCRIPT,
  meCopySurface,
  importPrefillNoteCopy,
  format24hToMeridiem,
  parseMeImportParams,
} from '../me.js';
import { DatabaseSync, makeMigratedD1, makeKV } from './helpers/real-d1.js';

const d1Suite = DatabaseSync ? describe : describe.skip;
const ORIGIN = 'https://focusbro.net';
const FOUNDER_EMAIL = 'founder@example.invalid';
const ctx = { waitUntil() {}, passThroughOnException() {} };

function makeWorkerEnv({ founderUserId, founderEmail = FOUNDER_EMAIL } = {}) {
  const env = {
    DB: makeMigratedD1(),
    KV_CACHE: makeKV(),
    JWT_SECRET: 'test-secret-that-is-long-enough-for-hs256-0123456789',
    API_ORIGIN: ORIGIN,
  };
  if (founderEmail) env.FOUNDER_EMAIL = founderEmail;
  if (founderUserId) env.FOUNDER_USER_ID = founderUserId;
  return env;
}

async function registerAccount(env, email) {
  const ipOctet = Math.floor(Math.random() * 200) + 10;
  const res = await worker.fetch(
    new Request(`${ORIGIN}/auth/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': `198.51.100.${ipOctet}`,
      },
      body: JSON.stringify({ email, password: 'correct-horse-battery' }),
    }),
    env,
    ctx,
  );
  expect(res.status).toBe(201);
  const body = await res.json();
  const cookie = (res.headers.get('Set-Cookie') || '').split(';')[0];
  return { userId: body.user_id, cookie };
}

function makeMockElement(id, tag = 'div', initial = {}) {
  const listeners = {};
  const classSet = new Set(initial.classes || []);
  const attrs = { ...(initial.attrs || {}) };
  let textVal = initial.textContent ?? '';
  let htmlVal = initial.innerHTML ?? '';
  return {
    id,
    tagName: tag.toUpperCase(),
    value: initial.value ?? '',
    checked: Boolean(initial.checked),
    hidden: Boolean(initial.hidden),
    options: initial.options || [],
    style: {},
    attrs,
    get textContent() {
      return textVal;
    },
    set textContent(v) {
      textVal = String(v ?? '');
      htmlVal = '';
    },
    get innerHTML() {
      return htmlVal;
    },
    set innerHTML(v) {
      htmlVal = String(v ?? '');
    },
    classList: {
      add(...cs) {
        cs.forEach((c) => classSet.add(c));
      },
      remove(...cs) {
        cs.forEach((c) => classSet.delete(c));
      },
      contains(c) {
        return classSet.has(c);
      },
    },
    setAttribute(k, v) {
      attrs[k] = String(v);
      if (k === 'hidden') this.hidden = true;
    },
    removeAttribute(k) {
      delete attrs[k];
      if (k === 'hidden') this.hidden = false;
    },
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
    },
    hasAttribute(k) {
      return Object.prototype.hasOwnProperty.call(attrs, k);
    },
    addEventListener(type, fn) {
      (listeners[type] = listeners[type] || []).push(fn);
    },
    dispatch(type, extra = {}) {
      const ev = { type, preventDefault: vi.fn(), target: this, ...extra };
      (listeners[type] || []).forEach((fn) => fn(ev));
      return ev;
    },
    focus: vi.fn(),
    scrollIntoView: vi.fn(),
    querySelector() {
      return null;
    },
    appendChild: vi.fn(),
  };
}

function makeStorage(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    getItem(k) {
      return store.has(k) ? store.get(k) : null;
    },
    setItem(k, v) {
      store.set(String(k), String(v));
    },
    removeItem(k) {
      store.delete(String(k));
    },
  };
}

function makeZonedIntl(timezone) {
  function ZonedDateTimeFormat(locales, options) {
    const effectiveOpts = {
      ...(options || {}),
      timeZone: (options && options.timeZone) || timezone,
    };
    const real = new Intl.DateTimeFormat(locales, effectiveOpts);
    return {
      format: (d) => real.format(d),
      formatToParts: (d) => real.formatToParts(d),
      resolvedOptions: () => ({ ...real.resolvedOptions(), timeZone: timezone }),
    };
  }
  return { ...Intl, DateTimeFormat: ZonedDateTimeFormat };
}

async function flushAsync() {
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function bootMePageScript({
  search = '',
  hash = '',
  timezone = 'UTC',
  session = { authenticated: false },
  metricsStatus = 401,
  metricsBody = { error: 'Unauthorized' },
  sessionSeed = {},
  workerEnv = null,
  cookie = '',
} = {}) {
  const els = {
    signin: makeMockElement('signin', 'div', { classes: ['card', 'hidden'] }),
    signinTitle: makeMockElement('signinTitle', 'h2'),
    signinForm: makeMockElement('signinForm', 'form'),
    signinSubmit: makeMockElement('signinSubmit', 'button'),
    signinErr: makeMockElement('signinErr', 'p', { classes: ['err', 'hidden'] }),
    toggleMode: makeMockElement('toggleMode', 'button'),
    email: makeMockElement('email', 'input'),
    password: makeMockElement('password', 'input'),
    app: makeMockElement('app', 'div', { classes: ['hidden'] }),
    signout: makeMockElement('signout', 'a'),
    anonNote: makeMockElement('anonNote', 'p', { classes: ['muted', 'hidden'] }),
    signinLink: makeMockElement('signinLink', 'a'),
    firstRun: makeMockElement('firstRun', 'div', { classes: ['card', 'firstrun', 'hidden'] }),
    reentry: makeMockElement('reentry', 'div', { classes: ['card', 'firstrun', 'hidden'] }),
    returnWelcome: makeMockElement('returnWelcome', 'div', { classes: ['card', 'firstrun', 'hidden'] }),
    seedRow: makeMockElement('seedRow', 'div'),
    streakNum: makeMockElement('streakNum', 'div'),
    streakMsg: makeMockElement('streakMsg', 'div'),
    streakBest: makeMockElement('streakBest', 'div', { classes: ['hidden'] }),
    streakMilestone: makeMockElement('streakMilestone', 'div', { classes: ['hidden'] }),
    streakLandmark: makeMockElement('streakLandmark', 'div', { classes: ['hidden'] }),
    streakRecord: makeMockElement('streakRecord', 'div', { classes: ['hidden'] }),
    morningRoutineCard: makeMockElement('morningRoutineCard', 'div', {
      classes: ['card', 'hidden'],
      hidden: true,
      attrs: { hidden: '' },
    }),
    carryNote: makeMockElement('carryNote', 'p', { classes: ['next-step', 'hidden'] }),
    importNote: makeMockElement('importNote', 'p', { classes: ['next-step', 'hidden'] }),
    commitForm: makeMockElement('commitForm', 'form'),
    title: makeMockElement('title', 'input'),
    title2: makeMockElement('title2', 'input'),
    title3: makeMockElement('title3', 'input'),
    startAt: makeMockElement('startAt', 'input'),
    persona: makeMockElement('persona', 'select', { value: 'ally' }),
    channel: makeMockElement('channel', 'select', { value: 'push' }),
    channelPro: makeMockElement('channelPro', 'p', { classes: ['hidden'] }),
    repeat: makeMockElement('repeat', 'select', { value: 'none' }),
    commitMsg: makeMockElement('commitMsg', 'p', { classes: ['ok', 'hidden'] }),
    commitErr: makeMockElement('commitErr', 'p', { classes: ['err', 'hidden'] }),
    list: makeMockElement('list', 'div'),
    momentumCard: makeMockElement('momentumCard', 'div', { classes: ['card', 'hidden'] }),
    momentum: makeMockElement('momentum', 'div'),
    latestNote: makeMockElement('latestNote', 'p', { classes: ['hidden'] }),
    powerHoursCard: makeMockElement('powerHoursCard', 'div', { classes: ['card', 'hidden'] }),
    powerHours: makeMockElement('powerHours', 'p'),
    bestDayCard: makeMockElement('bestDayCard', 'div', { classes: ['card', 'hidden'] }),
    bestDay: makeMockElement('bestDay', 'p'),
    keepingSinceCard: makeMockElement('keepingSinceCard', 'div', { classes: ['card', 'hidden'] }),
    keepingSince: makeMockElement('keepingSince', 'p'),
    showedUpDaysCard: makeMockElement('showedUpDaysCard', 'div', { classes: ['card', 'hidden'] }),
    showedUpDays: makeMockElement('showedUpDays', 'p'),
    powerDayCard: makeMockElement('powerDayCard', 'div', { classes: ['card', 'hidden'] }),
    powerDay: makeMockElement('powerDay', 'p'),
    typicalDayCard: makeMockElement('typicalDayCard', 'div', { classes: ['card', 'hidden'] }),
    typicalDay: makeMockElement('typicalDay', 'p'),
    bestWeekCard: makeMockElement('bestWeekCard', 'div', { classes: ['card', 'hidden'] }),
    bestWeek: makeMockElement('bestWeek', 'p'),
    keptList: makeMockElement('keptList', 'div'),
    keptMsg: makeMockElement('keptMsg', 'p'),
    ceiling: makeMockElement('ceiling', 'select', { value: 'text' }),
    ceilingDesc: makeMockElement('ceilingDesc', 'p'),
    ceilingPro: makeMockElement('ceilingPro', 'p', { classes: ['hidden'] }),
    ceilingMsg: makeMockElement('ceilingMsg', 'p', { classes: ['hidden'] }),
    coachCard: makeMockElement('coachCard', 'div', { classes: ['card', 'hidden'] }),
    coachRows: makeMockElement('coachRows', 'div'),
    coachMsg: makeMockElement('coachMsg', 'p', { classes: ['hidden'] }),
    noteSharing: makeMockElement('noteSharing', 'input'),
    noteSharingMsg: makeMockElement('noteSharingMsg', 'p', { classes: ['hidden'] }),
    claimCard: makeMockElement('claimCard', 'div', { classes: ['card', 'hidden'] }),
    claimForm: makeMockElement('claimForm', 'form'),
    claimEmail: makeMockElement('claimEmail', 'input'),
    claimPassword: makeMockElement('claimPassword', 'input'),
    claimErr: makeMockElement('claimErr', 'p', { classes: ['hidden'] }),
    claimMsg: makeMockElement('claimMsg', 'p', { classes: ['hidden'] }),
    consentCard: makeMockElement('consentCard', 'div', { classes: ['card'] }),
    consentForm: makeMockElement('consentForm', 'form'),
    phone: makeMockElement('phone', 'input'),
    quietStart: makeMockElement('quietStart', 'select'),
    quietEnd: makeMockElement('quietEnd', 'select'),
    agree: makeMockElement('agree', 'input'),
    consentMsg: makeMockElement('consentMsg', 'p', { classes: ['hidden'] }),
    consentErr: makeMockElement('consentErr', 'p', { classes: ['hidden'] }),
    verifyBox: makeMockElement('verifyBox', 'div', { classes: ['hidden'] }),
    verifySend: makeMockElement('verifySend', 'button'),
    verifyCode: makeMockElement('verifyCode', 'input'),
    verifyConfirm: makeMockElement('verifyConfirm', 'button'),
    consentOptOut: makeMockElement('consentOptOut', 'button'),
    founderMetrics: makeMockElement('founderMetrics', 'div', {
      classes: ['card', 'hidden'],
      hidden: true,
      attrs: { hidden: '' },
    }),
  };

  let activeCookie = cookie;
  let inFlight = 0;
  const fetchCalls = [];
  const fetchMock = vi.fn(async (url, init = {}) => {
    inFlight++;
    try {
      const method = (init.method || 'GET').toUpperCase();
      fetchCalls.push({ url: String(url), method, body: init.body });

      if (workerEnv) {
        const headers = new Headers(init.headers || {});
        if (activeCookie && !headers.has('Cookie')) headers.set('Cookie', activeCookie);
        if (method !== 'GET' && !headers.has('Origin')) headers.set('Origin', ORIGIN);
        if (!headers.has('CF-Connecting-IP')) headers.set('CF-Connecting-IP', '198.51.100.42');
        const fullUrl = String(url).startsWith('http') ? String(url) : `${ORIGIN}${url}`;
        const res = await worker.fetch(
          new Request(fullUrl, { method, headers, body: init.body }),
          workerEnv,
          ctx,
        );
        const setCookie = res.headers.get('Set-Cookie');
        if (setCookie) activeCookie = setCookie.split(';')[0];
        return res;
      }

    const path = String(url);
    if (path.startsWith('/auth/session')) {
      return { ok: true, status: 200, json: async () => session };
    }
    if (path.startsWith('/api/internal/metrics')) {
      return {
        ok: metricsStatus >= 200 && metricsStatus < 300,
        status: metricsStatus,
        json: async () => metricsBody,
      };
    }
    if (path.startsWith('/api/commitments')) {
      return { ok: true, status: 200, json: async () => ({ commitments: [] }) };
    }
    if (path.startsWith('/api/accountability/streak')) {
      return { ok: true, status: 200, json: async () => ({ streak: { total_kept: 0 } }) };
    }
    if (path.startsWith('/api/accountability/kept')) {
      return { ok: true, status: 200, json: async () => ({ kept: [] }) };
    }
    if (path.startsWith('/api/accountability/homecoming')) {
      return { ok: true, status: 200, json: async () => ({ homecoming: false }) };
    }
    if (path.startsWith('/api/escalation')) {
      return { ok: true, status: 200, json: async () => ({ ceiling: 'text', pro: false }) };
    }
    if (path.startsWith('/api/consent')) {
      return { ok: true, status: 200, json: async () => ({ channels: {} }) };
    }
    if (path.startsWith('/api/coach/')) {
      return { ok: true, status: 200, json: async () => ({ links: [], invitations: [], shared: false }) };
    }
      return { ok: false, status: 404, json: async () => ({ error: 'Not found' }) };
    } finally {
      inFlight--;
    }
  });

  const location = {
    pathname: '/me/',
    search,
    hash,
    href: `${ORIGIN}/me/${search}${hash}`,
  };
  const history = {
    replaceState: vi.fn((_state, _title, nextUrl) => {
      if (typeof nextUrl === 'string') {
        const parsed = new URL(nextUrl, ORIGIN);
        location.pathname = parsed.pathname;
        location.search = parsed.search;
        location.hash = parsed.hash;
        location.href = parsed.href;
      }
    }),
  };
  const localStorage = makeStorage();
  const sessionStorage = makeStorage(sessionSeed);
  const doc = {
    documentElement: { hasAttribute: () => false },
    getElementById(id) {
      return els[id] || null;
    },
    createElement(tag) {
      return makeMockElement('', tag);
    },
    createTextNode(t) {
      return { textContent: String(t) };
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    addEventListener: vi.fn(),
  };
  const win = {
    document: doc,
    location,
    history,
    localStorage,
    sessionStorage,
    CSS: { escape: (s) => String(s) },
    setTimeout: () => 0,
    confirm: () => false,
  };
  const zonedIntl = makeZonedIntl(timezone);

  const runner = new Function(
    'window',
    'document',
    'location',
    'history',
    'localStorage',
    'sessionStorage',
    'fetch',
    'setTimeout',
    'Intl',
    ME_PAGE_SCRIPT,
  );
  runner(win, doc, location, history, localStorage, sessionStorage, fetchMock, () => 0, zonedIntl);

  for (let round = 0; round < 80; round++) {
    await flushAsync();
    if (inFlight === 0) {
      await flushAsync();
      if (inFlight === 0) break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }

  return { els, fetchCalls, history, location };
}

describe('Issue #468 — omit founder "Acquisition scorecard" markup for non-founders on /me/', () => {
  it('ships zero "Acquisition scorecard" or scorecard subtitle text in renderMePage() and ME_PAGE_SCRIPT', () => {
    const html = renderMePage();
    expect(html.toLowerCase()).not.toContain('acquisition scorecard');
    expect(html.toLowerCase()).not.toContain('which messages create accountability');
    expect(ME_PAGE_SCRIPT.toLowerCase()).not.toContain('acquisition scorecard');
    expect(ME_PAGE_SCRIPT).not.toContain("['Acquisition'");
  });

  d1Suite('GET /me/ HTTP response omits scorecard for non-founders while founder /api/internal/metrics supplies it', () => {
    it('delivers zero "Acquisition scorecard" text to signed-out and non-founder accounts, and renders it from founder /api/internal/metrics', async () => {
      const env = makeWorkerEnv();
      const founderUser = await registerAccount(env, FOUNDER_EMAIL);
      env.DB.sqlite
        .prepare("UPDATE users SET email_verified_at = datetime('now') WHERE id = ?")
        .run(founderUser.userId);
      env.FOUNDER_USER_ID = founderUser.userId;

      const signedOutRes = await worker.fetch(new Request(`${ORIGIN}/me/`), env, ctx);
      expect(signedOutRes.status).toBe(200);
      const signedOutHtml = await signedOutRes.text();
      expect(signedOutHtml.toLowerCase()).not.toContain('acquisition scorecard');

      const member = await registerAccount(env, 'member@example.invalid');
      env.DB.sqlite
        .prepare("UPDATE users SET email_verified_at = datetime('now') WHERE id = ?")
        .run(member.userId);

      const memberMeRes = await worker.fetch(
        new Request(`${ORIGIN}/me/`, { headers: { Cookie: member.cookie } }),
        env,
        ctx,
      );
      expect(memberMeRes.status).toBe(200);
      const memberHtml = await memberMeRes.text();
      expect(memberHtml.toLowerCase()).not.toContain('acquisition scorecard');

      const metricsDenied = await worker.fetch(
        new Request(`${ORIGIN}/api/internal/metrics`, { headers: { Cookie: member.cookie } }),
        env,
        ctx,
      );
      expect(metricsDenied.status).toBe(401);

      // End-to-end founder session against real Worker /api/internal/metrics:
      const founderDom = await bootMePageScript({
        workerEnv: env,
        cookie: founderUser.cookie,
      });
      await vi.waitFor(() => {
        expect(founderDom.els.founderMetrics.hidden).toBe(false);
      });
      expect(founderDom.els.founderMetrics.classList.contains('hidden')).toBe(false);
      expect(founderDom.els.founderMetrics.innerHTML).toContain('<h2>Acquisition scorecard</h2>');
    });
  });

  it('keeps #founderMetrics empty and hidden for signed-out and non-founder sessions in ME_PAGE_SCRIPT', async () => {
    const anon = await bootMePageScript({ session: { authenticated: false } });
    expect(anon.els.founderMetrics.innerHTML).toBe('');
    expect(anon.els.founderMetrics.hidden).toBe(true);
    expect(anon.els.founderMetrics.classList.contains('hidden')).toBe(true);
    expect(anon.fetchCalls.some((c) => c.url.includes('/api/internal/metrics'))).toBe(false);

    const nonFounder = await bootMePageScript({
      session: { authenticated: true, guest: false, founder: false },
    });
    expect(nonFounder.els.founderMetrics.innerHTML).toBe('');
    expect(nonFounder.els.founderMetrics.hidden).toBe(true);
    expect(nonFounder.els.founderMetrics.classList.contains('hidden')).toBe(true);
    expect(nonFounder.fetchCalls.some((c) => c.url.includes('/api/internal/metrics'))).toBe(false);
  });

  it('renders the Acquisition scorecard dynamically in ME_PAGE_SCRIPT when /api/internal/metrics returns 200 OK', async () => {
    const founder = await bootMePageScript({
      session: { authenticated: true, guest: false, founder: true },
      metricsStatus: 200,
      metricsBody: {
        ok: true,
        title: 'Acquisition scorecard',
        subtitle: 'Which messages create accountability that lasts—not just traffic.',
        metrics: {
          totals: { commitments_created: 14, checkins_delivered: 11 },
          kept_word_rate: 0.8,
          retention: { d1: { rate: 0.5 }, d7: { rate: 0.3 } },
          decision: {
            commitments: { median_per_user: 3 },
            delivery: { rate: 0.9, delivered: 9, attempted: 10, by_channel: [{ channel: 'push', rate: 0.9 }] },
            response: { rate: 0.7, responded: 7, recipients: 10 },
            reschedule_recovery: { rate: 0.5, recovered: 1, rescheduled: 2 },
          },
          acquisition: [
            {
              attribution: { source: 'athena', campaign: 'import-bridge' },
              landing_visits: 25,
              commitments_created: 14,
              activation_rate: 0.56,
              checkins_delivered: 11,
              kept_word_rate: 0.8,
              retention: { d1: { rate: 0.5 }, d7: { rate: 0.3 } },
            },
          ],
        },
      },
    });

    expect(founder.els.founderMetrics.hidden).toBe(false);
    expect(founder.els.founderMetrics.classList.contains('hidden')).toBe(false);
    expect(founder.els.founderMetrics.innerHTML).toContain('<h2>Acquisition scorecard</h2>');
    expect(founder.els.founderMetrics.innerHTML).toContain('14 words');
    expect(founder.els.founderMetrics.innerHTML).toContain('athena / import-bridge');
  });
});

describe('TB-4 (FB-MR-12) — parseMeImportParams, format24hToMeridiem, & Design Law copy', () => {
  const NOW = Date.parse('2026-12-08T12:00:00.000Z');

  it('enrolls calm confirmation copy in meCopySurface() and passes scanDesignLaw cleanly', () => {
    const copy = importPrefillNoteCopy();
    expect(copy.length).toBeGreaterThan(10);
    expect(meCopySurface()).toContain(copy);
    expect(scanDesignLaw(copy, { allowAdhd: false })).toEqual([]);
  });

  it('converts all 24h HH:MM times (including 00:00..05:59) into explicit am/pm strings', () => {
    expect(format24hToMeridiem('00:00')).toBe('12:00am');
    expect(format24hToMeridiem('00:30')).toBe('12:30am');
    expect(format24hToMeridiem('05:30')).toBe('5:30am');
    expect(format24hToMeridiem('05:59')).toBe('5:59am');
    expect(format24hToMeridiem('09:45')).toBe('9:45am');
    expect(format24hToMeridiem('12:00')).toBe('12:00pm');
    expect(format24hToMeridiem('13:30')).toBe('1:30pm');
    expect(format24hToMeridiem('23:59')).toBe('11:59pm');
    expect(format24hToMeridiem('24:00')).toBeNull();
  });

  it('sanitizes control chars, collapses whitespace, trims, and enforces 1..140 char bounds on import_title', () => {
    const dirty = `  Review${String.fromCharCode(0)}   AWS${String.fromCharCode(7, 31)}   IAM${String.fromCharCode(127)}  `;
    expect(parseMeImportParams({ import_title: dirty }, { nowMs: NOW })).toEqual({
      title: 'Review AWS IAM',
      at: null,
    });

    const max140 = 'x'.repeat(140);
    expect(parseMeImportParams(`?import_title=${max140}`, { nowMs: NOW })).toEqual({
      title: max140,
      at: null,
    });

    expect(parseMeImportParams('', { nowMs: NOW })).toBeNull();
    expect(parseMeImportParams('?import_title=', { nowMs: NOW })).toBeNull();
    expect(parseMeImportParams('?import_title=%20%20%00%7F%1F', { nowMs: NOW })).toBeNull();
    expect(parseMeImportParams(`?import_title=${'x'.repeat(141)}`, { nowMs: NOW })).toBeNull();
  });

  it('accepts valid future ISO-8601 ([now + 1 min, now + 365 days]) and 24-hour HH:MM, ignoring invalid/past import_at', () => {
    expect(
      parseMeImportParams('?import_title=Review+AWS+IAM&import_at=09:45', { nowMs: NOW }),
    ).toEqual({ title: 'Review AWS IAM', at: '09:45' });

    expect(
      parseMeImportParams('?import_title=Review+AWS+IAM&import_at=00:00', { nowMs: NOW }),
    ).toEqual({ title: 'Review AWS IAM', at: '00:00' });

    expect(
      parseMeImportParams('?import_title=Review+AWS+IAM&import_at=23:59', { nowMs: NOW }),
    ).toEqual({ title: 'Review AWS IAM', at: '23:59' });

    const validFutureIso = new Date(NOW + 2 * 60 * 60 * 1000).toISOString();
    expect(
      parseMeImportParams(
        `?import_title=Review+AWS+IAM&import_at=${encodeURIComponent(validFutureIso)}`,
        { nowMs: NOW },
      ),
    ).toEqual({ title: 'Review AWS IAM', at: validFutureIso });

    const pastIso = new Date(NOW - 5 * 60 * 1000).toISOString();
    const tooSoonIso = new Date(NOW + 30 * 1000).toISOString();
    const tooFarIso = new Date(NOW + 366 * 24 * 60 * 60 * 1000).toISOString();

    for (const badAt of [pastIso, tooSoonIso, tooFarIso, '24:00', '12:60', '9:30', 'not-a-date', '2026-02-30T10:00:00Z']) {
      expect(
        parseMeImportParams(
          `?import_title=Review+AWS+IAM&import_at=${encodeURIComponent(badAt)}`,
          { nowMs: NOW },
        ),
      ).toEqual({ title: 'Review AWS IAM', at: null });
    }
  });
});

describe('TB-4 positive, negative, & real-D1 end-to-end scheduling accuracy', () => {
  it('pre-fills title and meridiem startAt, shows calm confirmation note, and scrubs import_title/import_at via history.replaceState', async () => {
    const { els, history, location, fetchCalls } = await bootMePageScript({
      search: '?import_title=Review+AWS+IAM&import_at=14%3A30&source=athena',
      session: { authenticated: true, guest: false, founder: false },
    });

    expect(els.title.value).toBe('Review AWS IAM');
    expect(els.startAt.value).toBe('2:30pm');
    expect(els.importNote.classList.contains('hidden')).toBe(false);
    expect(els.importNote.textContent).toBe(importPrefillNoteCopy());
    expect(history.replaceState).toHaveBeenCalledTimes(1);
    expect(history.replaceState).toHaveBeenCalledWith(null, '', '/me/?source=athena');
    expect(location.search).toBe('?source=athena');

    expect(fetchCalls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  it('never auto-submits on page load even if a stale focusbro_word_handoff token exists in sessionStorage', async () => {
    const { els, fetchCalls } = await bootMePageScript({
      search: '?import_title=Review+AWS+IAM&import_at=14%3A30',
      session: { authenticated: false },
      sessionSeed: {
        focusbro_word_handoff: JSON.stringify({ t: 'Review AWS IAM', ts: Date.now() }),
      },
    });

    expect(els.title.value).toBe('Review AWS IAM');
    expect(els.startAt.value).toBe('2:30pm');
    expect(fetchCalls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  it('rejects oversize (>140 chars) and empty import_title cleanly and never executes HTML payloads', async () => {
    const oversize = await bootMePageScript({
      search: `?import_title=${'a'.repeat(141)}&import_at=14%3A30`,
      session: { authenticated: false },
    });
    expect(oversize.els.title.value).toBe('');
    expect(oversize.els.startAt.value).toBe('');
    expect(oversize.els.importNote.classList.contains('hidden')).toBe(true);
    expect(oversize.history.replaceState).toHaveBeenCalledWith(null, '', '/me/');

    const empty = await bootMePageScript({
      search: '?import_title=%20%20%00%07',
      session: { authenticated: false },
    });
    expect(empty.els.title.value).toBe('');
    expect(empty.els.importNote.classList.contains('hidden')).toBe(true);

    const xssPayload = `<script>alert(1)</script>${String.fromCharCode(0, 7)}`;
    const xss = await bootMePageScript({
      search: `?import_title=${encodeURIComponent(xssPayload)}&import_at=past-value`,
      session: { authenticated: false },
    });
    expect(xss.els.title.value).toBe('<script>alert(1)</script>');
    expect(xss.els.title.innerHTML).toBe('');
    expect(xss.els.startAt.value).toBe('');
    expect(xss.els.importNote.innerHTML).toBe('');
    expect(xss.els.importNote.textContent).toBe(importPrefillNoteCopy());
  });

  d1Suite('End-to-end real-D1 scheduling: ISO instants (in America/New_York), user edits, direct ISO input, and 05:30 small-hours HH:MM', () => {
    it('saves exact UTC start_at for ISO import_at in America/New_York, clears bound ISO on edit, accepts direct ISO input, and schedules 05:30 reliably', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z')); // 07:00 EST in America/New_York
      try {
        const env = makeWorkerEnv();
        const member = await registerAccount(env, 'e2e-import@example.invalid');

        // 1) ISO import_at = 2026-12-08T18:00:00.000Z in America/New_York (1:00 PM EST)
        const iso1 = '2026-12-08T18:00:00.000Z';
        const page1 = await bootMePageScript({
          search: `?import_title=Review+AWS+IAM&import_at=${encodeURIComponent(iso1)}`,
          timezone: 'America/New_York',
          workerEnv: env,
          cookie: member.cookie,
        });
        expect(page1.els.title.value).toBe('Review AWS IAM');
        // Human-readable local EST display in #startAt (not raw ISO)
        expect(page1.els.startAt.value).not.toContain('T18:00');
        expect(page1.els.startAt.value).toMatch(/1:00\s*PM/i);

        page1.els.commitForm.dispatch('submit');
        await flushAsync();

        const row1 = env.DB.sqlite
          .prepare('SELECT title, start_at, timezone FROM commitments WHERE title = ?')
          .get('Review AWS IAM');
        expect(row1).toEqual({
          title: 'Review AWS IAM',
          start_at: '2026-12-08T18:00:00.000Z',
          timezone: 'America/New_York',
        });

        // 2) ISO import_at = 2026-12-09T14:30:00.000Z in America/New_York (9:30 AM EST)
        const iso2 = '2026-12-09T14:30:00.000Z';
        const page2 = await bootMePageScript({
          search: `?import_title=Rotate+deploy+keys&import_at=${encodeURIComponent(iso2)}`,
          timezone: 'America/New_York',
          workerEnv: env,
          cookie: member.cookie,
        });
        expect(page2.els.startAt.value).toMatch(/9:30\s*AM/i);

        page2.els.commitForm.dispatch('submit');
        await flushAsync();

        const row2 = env.DB.sqlite
          .prepare('SELECT title, start_at FROM commitments WHERE title = ?')
          .get('Rotate deploy keys');
        expect(row2).toEqual({
          title: 'Rotate deploy keys',
          start_at: '2026-12-09T14:30:00.000Z',
        });

        // 3) User edits #startAt after ISO pre-fill -> bound ISO instant clears and edited time wins
        const page3 = await bootMePageScript({
          search: `?import_title=Edited+time+check&import_at=${encodeURIComponent(iso2)}`,
          timezone: 'America/New_York',
          workerEnv: env,
          cookie: member.cookie,
        });
        page3.els.startAt.value = '3pm'; // 3:00 PM EST on 2026-12-08 = 20:00:00.000Z
        page3.els.startAt.dispatch('input');
        page3.els.commitForm.dispatch('submit');
        await flushAsync();

        const row3 = env.DB.sqlite
          .prepare('SELECT start_at FROM commitments WHERE title = ?')
          .get('Edited time check');
        expect(row3.start_at).toBe('2026-12-08T20:00:00.000Z');

        // 4) Direct ISO-8601 instant typed into #startAt -> sent as start_at instead of when_text
        page3.els.title.value = 'Direct ISO paste';
        page3.els.startAt.value = '2026-12-09T14:30:00Z';
        page3.els.commitForm.dispatch('submit');
        await flushAsync();

        const row4 = env.DB.sqlite
          .prepare('SELECT start_at FROM commitments WHERE title = ?')
          .get('Direct ISO paste');
        expect(row4.start_at).toBe('2026-12-09T14:30:00.000Z');

        // 5) Small-hours 24h HH:MM import_at = 05:30 in America/New_York (07:00 EST now -> rolls to tomorrow 05:30 EST = 10:30Z)
        const page5 = await bootMePageScript({
          search: '?import_title=Early+stretching&import_at=05%3A30',
          timezone: 'America/New_York',
          workerEnv: env,
          cookie: member.cookie,
        });
        expect(page5.els.startAt.value).toBe('5:30am');

        page5.els.commitForm.dispatch('submit');
        await flushAsync();

        const row5 = env.DB.sqlite
          .prepare('SELECT title, start_at FROM commitments WHERE title = ?')
          .get('Early stretching');
        expect(row5).toEqual({
          title: 'Early stretching',
          start_at: '2026-12-09T10:30:00.000Z',
        });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  d1Suite('GET /me/?import_title=...&import_at=... writes 0 rows to migrated D1', () => {
    it('writes 0 rows to commitments and commitment_checkins for both signed-out and signed-in requests', async () => {
      const env = makeWorkerEnv();
      const futureIso = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
      const importUrl = `${ORIGIN}/me/?import_title=Review+AWS+IAM&import_at=${encodeURIComponent(futureIso)}`;

      const anonRes = await worker.fetch(new Request(importUrl), env, ctx);
      expect(anonRes.status).toBe(200);

      const commitmentsAfterAnon = env.DB.sqlite
        .prepare('SELECT COUNT(*) AS n FROM commitments')
        .get().n;
      const checkinsAfterAnon = env.DB.sqlite
        .prepare('SELECT COUNT(*) AS n FROM commitment_checkins')
        .get().n;
      const usersAfterAnon = env.DB.sqlite
        .prepare('SELECT COUNT(*) AS n FROM users')
        .get().n;
      expect(commitmentsAfterAnon).toBe(0);
      expect(checkinsAfterAnon).toBe(0);
      expect(usersAfterAnon).toBe(0);

      const member = await registerAccount(env, 'import-reader@example.invalid');
      const authedRes = await worker.fetch(
        new Request(importUrl, { headers: { Cookie: member.cookie } }),
        env,
        ctx,
      );
      expect(authedRes.status).toBe(200);

      const commitmentsAfterAuthed = env.DB.sqlite
        .prepare('SELECT COUNT(*) AS n FROM commitments')
        .get().n;
      const checkinsAfterAuthed = env.DB.sqlite
        .prepare('SELECT COUNT(*) AS n FROM commitment_checkins')
        .get().n;
      expect(commitmentsAfterAuthed).toBe(0);
      expect(checkinsAfterAuthed).toBe(0);
    });
  });

  d1Suite('GET /me/ legacy vs follow-up consent checkbox & explicit versioned assent', () => {
    it('leaves #agree unchecked for legacy 2026-07-06.1 consent, refuses unconsented submit, and sends consent_version=CONSENT_VERSION once affirmatively checked', async () => {
      const env = makeWorkerEnv();
      const member = await registerAccount(env, 'legacy-consent@example.invalid');
      env.DB.sqlite
        .prepare(
          `UPDATE users SET phone = '+15557650099', phone_verified_at = '2026-07-06T00:00:00.000Z' WHERE id = ?`,
        )
        .run(member.userId);
      env.DB.sqlite
        .prepare(
          `INSERT INTO contact_consent
             (id, user_id, channel, status, consent_text, consent_version, phone, quiet_start, quiet_end, timezone, granted_at)
           VALUES ('cc_legacy_me', ?, 'text', 'granted',
             'FocusBro will text you at the check-in times you choose. Message frequency depends on the check-ins you set. Reply STOP anytime to stop, HELP for help. Msg & data rates may apply.',
             '2026-07-06.1', '+15557650099', 22, 7, 'America/New_York', '2026-07-06T00:00:00.000Z')`,
        )
        .run(member.userId);

      // 1) Legacy 2026-07-06.1 user loads /me/ -> quiet hours populate, but #agree MUST NOT be pre-checked!
      const pageLegacy = await bootMePageScript({
        timezone: 'America/New_York',
        workerEnv: env,
        cookie: member.cookie,
      });
      await flushAsync();
      expect(pageLegacy.els.quietStart.value).toBe('22');
      expect(pageLegacy.els.quietEnd.value).toBe('7');
      expect(pageLegacy.els.agree.checked).toBe(false);

      // 2) Clicking Save without affirmatively checking #agree does NOT submit POST /api/consent
      pageLegacy.els.phone.value = '+15557650099';
      pageLegacy.els.quietStart.value = '23';
      pageLegacy.els.consentForm.dispatch('submit');
      await flushAsync();
      const postCallsBeforeCheck = pageLegacy.fetchCalls.filter(
        (c) => c.method === 'POST' && c.url === '/api/consent',
      );
      expect(postCallsBeforeCheck).toHaveLength(0);
      expect(
        env.DB.sqlite
          .prepare(`SELECT consent_version, quiet_start FROM contact_consent WHERE user_id = ? AND channel = 'text'`)
          .get(member.userId),
      ).toEqual({ consent_version: '2026-07-06.1', quiet_start: 22 });

      // 3) User affirmatively checks #agree next to the follow-up disclosure and clicks Save -> sends consent_version: CONSENT_VERSION
      pageLegacy.els.agree.checked = true;
      pageLegacy.els.agree.dispatch('change');
      pageLegacy.els.consentForm.dispatch('submit');
      await flushAsync();
      const postCallsAfterCheck = pageLegacy.fetchCalls.filter(
        (c) => c.method === 'POST' && c.url === '/api/consent',
      );
      expect(postCallsAfterCheck).toHaveLength(1);
      expect(JSON.parse(postCallsAfterCheck[0].body)).toMatchObject({
        channel: 'text',
        agree: true,
        consent_version: CONSENT_VERSION,
        phone: '+15557650099',
        quiet_start: 23,
        quiet_end: 7,
      });
      expect(
        env.DB.sqlite
          .prepare(`SELECT consent_version, consent_text, quiet_start FROM contact_consent WHERE user_id = ? AND channel = 'text'`)
          .get(member.userId),
      ).toEqual({
        consent_version: CONSENT_VERSION,
        consent_text: consentLanguage('text'),
        quiet_start: 23,
      });

      // 4) Reloading /me/ AFTER explicit follow-up assent now pre-checks #agree
      const pageUpgraded = await bootMePageScript({
        timezone: 'America/New_York',
        workerEnv: env,
        cookie: member.cookie,
      });
      await flushAsync();
      expect(pageUpgraded.els.agree.checked).toBe(true);
    });

    it('unchecks #agree and requires a fresh affirmative click whenever #phone changes from the consented phone', async () => {
      const env = makeWorkerEnv();
      const member = await registerAccount(env, 'phone-switch@example.invalid');
      env.DB.sqlite
        .prepare(
          `UPDATE users SET phone = '+15550001111', phone_verified_at = '2026-07-06T00:00:00.000Z' WHERE id = ?`,
        )
        .run(member.userId);
      env.DB.sqlite
        .prepare(
          `INSERT INTO contact_consent
             (id, user_id, channel, status, consent_text, consent_version, phone, quiet_start, quiet_end, timezone, granted_at)
           VALUES ('cc_switch_me', ?, 'text', 'granted', ?, ?, '+15550001111', 22, 7, 'America/New_York', '2026-12-08T00:00:00.000Z')`,
        )
        .run(member.userId, consentLanguage('text'), CONSENT_VERSION);

      const page = await bootMePageScript({
        timezone: 'America/New_York',
        workerEnv: env,
        cookie: member.cookie,
      });
      await flushAsync();
      // Pre-checked for consented phone A (+15550001111)
      expect(page.els.agree.checked).toBe(true);

      // Re-formatting the SAME phone A (+1 (555) 000-1111) keeps #agree checked
      page.els.phone.value = '+1 (555) 000-1111';
      page.els.phone.dispatch('input');
      expect(page.els.agree.checked).toBe(true);

      // Entering a DIFFERENT phone B (+15550002222) immediately unchecks #agree!
      page.els.phone.value = '+15550002222';
      page.els.phone.dispatch('input');
      expect(page.els.agree.checked).toBe(false);

      // Submitting without clicking #agree shows needAgree and makes ZERO POST /api/consent calls
      page.els.consentForm.dispatch('submit');
      await flushAsync();
      expect(page.els.consentErr.classList.contains('hidden')).toBe(false);
      expect(page.fetchCalls.filter((c) => c.method === 'POST' && c.url === '/api/consent')).toHaveLength(0);

      // Even if autofill mutates #phone without 'input' after a pre-check, submit guard rejects without fresh click
      const pageAutofill = await bootMePageScript({
        timezone: 'America/New_York',
        workerEnv: env,
        cookie: member.cookie,
      });
      await flushAsync();
      expect(pageAutofill.els.agree.checked).toBe(true);
      pageAutofill.els.phone.value = '+15550002222'; // silent mutation without 'input'
      pageAutofill.els.consentForm.dispatch('submit');
      await flushAsync();
      expect(pageAutofill.els.agree.checked).toBe(false);
      expect(pageAutofill.els.consentErr.classList.contains('hidden')).toBe(false);
      expect(pageAutofill.fetchCalls.filter((c) => c.method === 'POST' && c.url === '/api/consent')).toHaveLength(0);

      // User clicks #agree for B (+15550002222), then switches to C (+15550003333) -> unchecks again!
      page.els.agree.checked = true;
      page.els.agree.dispatch('change');
      page.els.phone.value = '+15550003333';
      page.els.phone.dispatch('input');
      expect(page.els.agree.checked).toBe(false);

      // User clicks #agree affirmatively for B (+15550002222) and submits -> succeeds for B!
      page.els.phone.value = '+15550002222';
      page.els.phone.dispatch('input');
      page.els.agree.checked = true;
      page.els.agree.dispatch('change');
      page.els.consentForm.dispatch('submit');
      await flushAsync();

      const postCalls = page.fetchCalls.filter((c) => c.method === 'POST' && c.url === '/api/consent');
      expect(postCalls).toHaveLength(1);
      expect(JSON.parse(postCalls[0].body)).toMatchObject({
        channel: 'text',
        agree: true,
        consent_version: CONSENT_VERSION,
        phone: '+15550002222',
      });
      expect(
        env.DB.sqlite
          .prepare(`SELECT phone, consent_version FROM contact_consent WHERE user_id = ? AND channel = 'text'`)
          .get(member.userId),
      ).toEqual({
        phone: '+15550002222',
        consent_version: CONSENT_VERSION,
      });
    });

    it('never shows opt-out confirmation on HTTP 503 (drain unavailable) or HTTP 500 (revoke write failure), and reverts ceiling selector on HTTP 500', async () => {
      // (a) HTTP 503 on POST /api/consent/opt-out (revoked in D1, but in-flight dispatch drain failed closed):
      // #consentMsg MUST stay hidden (no premature "Texts are off") while #consentErr shows the error!
      const env503 = makeWorkerEnv();
      const member503 = await registerAccount(env503, 'optout-503@example.invalid');
      env503.DB.sqlite
        .prepare(`UPDATE users SET phone = '+15550004444', phone_verified_at = '2026-07-06T00:00:00.000Z' WHERE id = ?`)
        .run(member503.userId);
      env503.DB.sqlite
        .prepare(
          `INSERT INTO contact_consent
             (id, user_id, channel, status, consent_text, consent_version, phone, granted_at)
           VALUES ('cc_503_me', ?, 'text', 'granted', ?, ?, '+15550004444', '2026-12-08T00:00:00.000Z')`,
        )
        .run(member503.userId, consentLanguage('text'), CONSENT_VERSION);

      const page503 = await bootMePageScript({
        workerEnv: env503,
        cookie: member503.cookie,
      });
      await flushAsync();
      expect(page503.els.agree.checked).toBe(true);

      // Inject active inflight_user marker + D1 marker-read outage so POST /api/consent/opt-out returns 503!
      const simMs = Date.now();
      env503.__smsClockMs = () => simMs;
      env503.DB.sqlite
        .prepare(
          `INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
           VALUES ('inflight_user', ?, 'inflight:me-optout-503', 1, ?)`,
        )
        .run(member503.userId, new Date(simMs + 10_000).toISOString());
      const realDb503 = env503.DB;
      env503.DB = {
        prepare(sql) {
          if (/FROM sms_send_counters[\s\S]*'inflight_user'/i.test(sql)) {
            return { bind() { return { async first() { throw new Error('d1_drain_read_down'); } }; } };
          }
          return realDb503.prepare(sql);
        },
        batch: (stmts) => realDb503.batch(stmts),
      };

      page503.els.consentOptOut.dispatch('click');
      await new Promise((r) => setTimeout(r, 380));
      await flushAsync();
      expect(page503.els.consentMsg.classList.contains('hidden')).toBe(true);
      expect(page503.els.consentMsg.textContent).toBe('');
      expect(page503.els.consentErr.classList.contains('hidden')).toBe(false);
      expect(page503.els.consentErr.textContent).toContain('opt_out_drain_unavailable');
      expect(page503.els.agree.checked).toBe(false);

      // (b) HTTP 500 on POST /api/consent/opt-out (revoke D1 write failed -> consent remains 'granted'!):
      // #consentMsg MUST stay hidden, #consentErr displays the error, and #agree.checked MUST remain true!
      const env500 = makeWorkerEnv();
      const member500 = await registerAccount(env500, 'optout-500@example.invalid');
      env500.DB.sqlite
        .prepare(`UPDATE users SET phone = '+15550005555', phone_verified_at = '2026-07-06T00:00:00.000Z' WHERE id = ?`)
        .run(member500.userId);
      env500.DB.sqlite
        .prepare(
          `INSERT INTO contact_consent
             (id, user_id, channel, status, consent_text, consent_version, phone, granted_at)
           VALUES ('cc_500_me', ?, 'text', 'granted', ?, ?, '+15550005555', '2026-12-08T00:00:00.000Z')`,
        )
        .run(member500.userId, consentLanguage('text'), CONSENT_VERSION);

      const page500 = await bootMePageScript({
        workerEnv: env500,
        cookie: member500.cookie,
      });
      await flushAsync();
      expect(page500.els.agree.checked).toBe(true);

      const realDb500 = env500.DB;
      env500.DB = {
        prepare(sql) {
          if (/(?:UPDATE|INSERT INTO) contact_consent[\s\S]*'revoked'/i.test(sql) || /INSERT INTO escalation_prefs/i.test(sql)) {
            return { bind() { return { async run() { throw new Error('d1_write_down'); } }; } };
          }
          return realDb500.prepare(sql);
        },
        batch: (stmts) => realDb500.batch(stmts),
      };

      page500.els.consentOptOut.dispatch('click');
      await flushAsync();
      expect(page500.els.consentMsg.classList.contains('hidden')).toBe(true);
      expect(page500.els.consentMsg.textContent).toBe('');
      expect(page500.els.consentErr.classList.contains('hidden')).toBe(false);
      expect(page500.els.agree.checked).toBe(true);

      // (c) HTTP 500 on POST /api/escalation reverts #ceiling back to saved value ('text') and marks #ceilingMsg as 'err'
      expect(page500.els.ceiling.value).toBe('text');
      page500.els.ceiling.value = 'none';
      page500.els.ceiling.dispatch('change');
      await flushAsync();
      expect(page500.els.ceilingMsg.className).toBe('err');
      expect(page500.els.ceiling.value).toBe('text');
    });

    it('never binds #agree to an empty #phone: checking #agree while #phone is empty unchecks on typing and blocks silent autofill submit', async () => {
      const env = makeWorkerEnv();
      const member = await registerAccount(env, 'empty-phone-bind@example.invalid');

      // (a) Brand-new user with empty #phone checks #agree first, then types +15550003333 -> #agree immediately unchecks!
      const pageTyping = await bootMePageScript({
        workerEnv: env,
        cookie: member.cookie,
      });
      await flushAsync();
      expect(pageTyping.els.phone.value).toBe('');
      expect(pageTyping.els.agree.checked).toBe(false);

      pageTyping.els.agree.checked = true;
      pageTyping.els.agree.dispatch('change');
      expect(pageTyping.els.agree.checked).toBe(true);

      pageTyping.els.phone.value = '+15550003333';
      pageTyping.els.phone.dispatch('input');
      expect(pageTyping.els.agree.checked).toBe(false);

      pageTyping.els.consentForm.dispatch('submit');
      await flushAsync();
      expect(pageTyping.els.consentErr.classList.contains('hidden')).toBe(false);
      expect(pageTyping.fetchCalls.filter((c) => c.method === 'POST' && c.url === '/api/consent')).toHaveLength(0);

      // (b) Even if silent autofill populates #phone WITHOUT firing 'input' after #agree was checked on empty #phone, submit unchecks #agree and refuses!
      const pageSilent = await bootMePageScript({
        workerEnv: env,
        cookie: member.cookie,
      });
      await flushAsync();
      pageSilent.els.agree.checked = true;
      pageSilent.els.agree.dispatch('change');
      pageSilent.els.phone.value = '+15550003333'; // no 'input' event
      pageSilent.els.consentForm.dispatch('submit');
      await flushAsync();
      expect(pageSilent.els.agree.checked).toBe(false);
      expect(pageSilent.els.consentErr.classList.contains('hidden')).toBe(false);
      expect(pageSilent.fetchCalls.filter((c) => c.method === 'POST' && c.url === '/api/consent')).toHaveLength(0);

      // (c) Clicking #agree AFTER #phone holds +15550003333 binds to +15550003333 and submits cleanly
      pageSilent.els.agree.checked = true;
      pageSilent.els.agree.dispatch('change');
      pageSilent.els.consentForm.dispatch('submit');
      await flushAsync();
      expect(pageSilent.fetchCalls.filter((c) => c.method === 'POST' && c.url === '/api/consent')).toHaveLength(1);
    });

    it('prevents a stale pre-checked second tab from silently undoing an opt-out (HTTP 409 needs_fresh_assent) until #agree is freshly clicked', async () => {
      const env = makeWorkerEnv();
      const member = await registerAccount(env, 'two-tab-optout@example.invalid');
      env.DB.sqlite
        .prepare(`UPDATE users SET phone = '+15550007777', phone_verified_at = '2026-07-06T00:00:00.000Z' WHERE id = ?`)
        .run(member.userId);
      env.DB.sqlite
        .prepare(
          `INSERT INTO contact_consent
             (id, user_id, channel, status, consent_text, consent_version, phone, quiet_start, quiet_end, timezone, granted_at)
           VALUES ('cc_twotab', ?, 'text', 'granted', ?, ?, '+15550007777', 22, 7, 'America/New_York', '2026-12-08T00:00:00.000Z')`,
        )
        .run(member.userId, consentLanguage('text'), CONSENT_VERSION);

      // Boot Tab 1 and Tab 2 while consent is granted (#agree pre-checked in both tabs)
      const tab1 = await bootMePageScript({
        timezone: 'America/New_York',
        workerEnv: env,
        cookie: member.cookie,
      });
      const tab2 = await bootMePageScript({
        timezone: 'America/New_York',
        workerEnv: env,
        cookie: member.cookie,
      });
      await flushAsync();
      expect(tab1.els.agree.checked).toBe(true);
      expect(tab2.els.agree.checked).toBe(true);

      // Tab 1 opts out -> D1 contact_consent.status becomes 'revoked'
      tab1.els.consentOptOut.dispatch('click');
      await flushAsync();
      expect(
        env.DB.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = ? AND channel = 'text'`).get(member.userId).status,
      ).toBe('revoked');

      // Tab 2 (still showing pre-checked #agree) edits quiet hours and clicks Save WITHOUT touching #agree:
      // sends fresh_assent: false -> server rejects with 409, D1 stays 'revoked', and Tab 2 unchecks #agree + shows #consentErr!
      tab2.els.quietStart.value = '23';
      tab2.els.consentForm.dispatch('submit');
      await flushAsync();

      const tab2FirstPosts = tab2.fetchCalls.filter((c) => c.method === 'POST' && c.url === '/api/consent');
      expect(tab2FirstPosts).toHaveLength(1);
      expect(JSON.parse(tab2FirstPosts[0].body).fresh_assent).toBe(false);
      expect(
        env.DB.sqlite.prepare(`SELECT status, quiet_start FROM contact_consent WHERE user_id = ? AND channel = 'text'`).get(member.userId),
      ).toEqual({ status: 'revoked', quiet_start: 22 });
      expect(tab2.els.agree.checked).toBe(false);
      expect(tab2.els.consentMsg.classList.contains('hidden')).toBe(true);
      expect(tab2.els.consentErr.classList.contains('hidden')).toBe(false);

      // User in Tab 2 consciously re-checks #agree and clicks Save -> sends fresh_assent: true and re-grants!
      tab2.els.agree.checked = true;
      tab2.els.agree.dispatch('change');
      tab2.els.consentForm.dispatch('submit');
      await flushAsync();

      const tab2AllPosts = tab2.fetchCalls.filter((c) => c.method === 'POST' && c.url === '/api/consent');
      expect(tab2AllPosts).toHaveLength(2);
      expect(JSON.parse(tab2AllPosts[1].body).fresh_assent).toBe(true);
      expect(
        env.DB.sqlite.prepare(`SELECT status, quiet_start FROM contact_consent WHERE user_id = ? AND channel = 'text'`).get(member.userId),
      ).toEqual({ status: 'granted', quiet_start: 23 });
    });

    it('consumes _freshUserAssent when POST /api/consent commits and returns 503 so an intervening STOP cannot be undone by retrying Save without re-checking #agree', async () => {
      const env = makeWorkerEnv();
      const member = await registerAccount(env, 'grant-503-stop@example.invalid');
      env.DB.sqlite
        .prepare(`UPDATE users SET phone = '+15550008888', phone_verified_at = '2026-07-06T00:00:00.000Z' WHERE id = ?`)
        .run(member.userId);

      const page = await bootMePageScript({
        timezone: 'America/New_York',
        workerEnv: env,
        cookie: member.cookie,
      });
      await flushAsync();

      // 1) User enters phone, checks #agree affirmatively, and clicks Save while D1 drain marker read is down -> grant commits in D1, response is 503!
      const simMs = Date.now();
      env.__smsClockMs = () => simMs;
      env.DB.sqlite
        .prepare(
          `INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
           VALUES ('inflight_user', ?, 'inflight:grant-503', 1, ?)`,
        )
        .run(member.userId, new Date(simMs + 10_000).toISOString());

      const realDb = env.DB;
      env.DB = {
        prepare(sql) {
          if (/FROM sms_send_counters[\s\S]*'inflight_user'/i.test(sql)) {
            return { bind() { return { async first() { throw new Error('d1_grant_drain_down'); } }; } };
          }
          return realDb.prepare(sql);
        },
        batch: (stmts) => realDb.batch(stmts),
      };

      page.els.phone.value = '+15550008888';
      page.els.phone.dispatch('input');
      page.els.agree.checked = true;
      page.els.agree.dispatch('change');
      page.els.consentForm.dispatch('submit');
      await new Promise((r) => setTimeout(r, 380));
      await flushAsync();

      // Grant committed in D1, while UI showed 503 error
      expect(
        realDb.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = ? AND channel = 'text'`).get(member.userId).status,
      ).toBe('granted');
      expect(page.els.consentErr.classList.contains('hidden')).toBe(false);

      // 2) Restore healthy D1, clear inflight marker, and simulate user texting STOP (revoking consent in D1)!
      env.DB = realDb;
      realDb.sqlite.exec(`DELETE FROM sms_send_counters WHERE scope = 'inflight_user'`);
      realDb.sqlite
        .prepare(`UPDATE contact_consent SET status = 'revoked', revoke_source = 'sms', revoked_at = datetime('now') WHERE user_id = ? AND channel = 'text'`)
        .run(member.userId);

      // 3) User retries clicking Save in the SAME tab WITHOUT touching #agree:
      // MUST send fresh_assent: false -> server returns 409 needs_fresh_assent -> #agree unchecks and D1 stays 'revoked'!
      page.els.consentForm.dispatch('submit');
      await flushAsync();

      const postCalls = page.fetchCalls.filter((c) => c.method === 'POST' && c.url === '/api/consent');
      expect(postCalls).toHaveLength(2);
      expect(JSON.parse(postCalls[0].body).fresh_assent).toBe(true);
      expect(JSON.parse(postCalls[1].body).fresh_assent).toBe(false);
      expect(page.els.agree.checked).toBe(false);
      expect(
        realDb.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = ? AND channel = 'text'`).get(member.userId).status,
      ).toBe('revoked');
    });

    it('blocks rapid double-submit on #consentForm (_consentSaveInFlight + synchronous assent consumption) so a second submit before response 1 resolves cannot undo an intervening STOP', async () => {
      const env = makeWorkerEnv();
      const member = await registerAccount(env, 'double-submit@example.invalid');
      env.DB.sqlite
        .prepare(`UPDATE users SET phone = '+15550009999', phone_verified_at = '2026-07-06T00:00:00.000Z' WHERE id = ?`)
        .run(member.userId);

      // Pause the 1st POST /api/consent AFTER D1 commits 'granted' (inside drainInFlightSmsDispatches)
      let notifyFirstGrantCommitted;
      const firstGrantCommitted = new Promise((r) => { notifyFirstGrantCommitted = r; });
      let releaseFirstGrantDrain;
      const firstGrantDrainBarrier = new Promise((r) => { releaseFirstGrantDrain = r; });

      const realDb = env.DB;
      let drainCalls = 0;
      env.DB = {
        prepare(sql) {
          const stmt = realDb.prepare(sql);
          if (/FROM sms_send_counters[\s\S]*'inflight_user'/i.test(sql)) {
            return {
              bind(...args) {
                const bound = stmt.bind(...args);
                return {
                  ...bound,
                  async first() {
                    drainCalls++;
                    if (drainCalls === 1) {
                      notifyFirstGrantCommitted();
                      await firstGrantDrainBarrier;
                    }
                    return bound.first();
                  },
                };
              },
            };
          }
          return stmt;
        },
        batch: (stmts) => realDb.batch(stmts),
      };

      const page = await bootMePageScript({
        timezone: 'America/New_York',
        workerEnv: env,
        cookie: member.cookie,
      });
      await flushAsync();

      page.els.phone.value = '+15550009999';
      page.els.phone.dispatch('input');
      page.els.agree.checked = true;
      page.els.agree.dispatch('change');

      // User double-clicks Save (two submit events before the 1st fetch resolves!)
      page.els.consentForm.dispatch('submit');
      page.els.consentForm.dispatch('submit');

      await firstGrantCommitted;
      // Only ONE POST /api/consent request was dispatched!
      const inFlightPosts = page.fetchCalls.filter((c) => c.method === 'POST' && c.url === '/api/consent');
      expect(inFlightPosts).toHaveLength(1);
      expect(JSON.parse(inFlightPosts[0].body).fresh_assent).toBe(true);
      expect(JSON.parse(inFlightPosts[0].body).assent_nonce).toMatch(/^asnt_/);

      // Intervening STOP arrives while 1st response is still returning, then 1st response finishes
      realDb.sqlite
        .prepare(`UPDATE contact_consent SET status = 'revoked', revoke_source = 'sms', revoked_at = datetime('now') WHERE user_id = ? AND channel = 'text'`)
        .run(member.userId);
      releaseFirstGrantDrain();
      await flushAsync();

      // Still only 1 POST /api/consent was sent, and D1 remains 'revoked'!
      expect(page.fetchCalls.filter((c) => c.method === 'POST' && c.url === '/api/consent')).toHaveLength(1);
      expect(
        realDb.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = ? AND channel = 'text'`).get(member.userId).status,
      ).toBe('revoked');
    });

    it('binds /me/ fresh Save to observed revoked_at so a delayed first Save paused before D1 batch returns 409 on intervening opt-out until #agree is re-checked', async () => {
      const env = makeWorkerEnv();
      const member = await registerAccount(env, 'delayed-first-save@example.invalid');
      env.DB.sqlite
        .prepare(`UPDATE users SET phone = '+15550006666', phone_verified_at = '2026-07-06T00:00:00.000Z' WHERE id = ?`)
        .run(member.userId);

      let notifyBatchPaused;
      const batchPaused = new Promise((r) => { notifyBatchPaused = r; });
      let releaseBatch;
      const batchBarrier = new Promise((r) => { releaseBatch = r; });
      let pauseOnce = true;
      const realDb = env.DB;
      env.DB = {
        prepare: (sql) => realDb.prepare(sql),
        async batch(stmts) {
          if (pauseOnce) {
            pauseOnce = false;
            notifyBatchPaused();
            await batchBarrier;
          }
          return realDb.batch(stmts);
        },
      };

      const page = await bootMePageScript({
        timezone: 'America/New_York',
        workerEnv: env,
        cookie: member.cookie,
      });
      await flushAsync();

      page.els.phone.value = '+15550006666';
      page.els.phone.dispatch('input');
      page.els.agree.checked = true;
      page.els.agree.dispatch('change');
      page.els.consentForm.dispatch('submit');

      await batchPaused;

      // Intervening STOP commits a revoked contact_consent row before the delayed Save's D1 batch runs!
      const stopRevAt = '2026-12-08T19:10:00.123456789Z';
      realDb.sqlite
        .prepare(
          `INSERT INTO contact_consent (id, user_id, channel, status, consent_text, consent_version, phone, revoked_at, revoke_source)
           VALUES ('cc_stop_during_save', ?, 'text', 'revoked', '', '', '+15550006666', ?, 'sms')`,
        )
        .run(member.userId, stopRevAt);

      releaseBatch();
      await flushAsync();

      // Delayed Save failed with 409, unchecked #agree, showed #consentErr, and kept D1 'revoked'
      const postsAfter409 = page.fetchCalls.filter((c) => c.method === 'POST' && c.url === '/api/consent');
      expect(postsAfter409).toHaveLength(1);
      expect(JSON.parse(postsAfter409[0].body)).toMatchObject({
        fresh_assent: true,
        expected_revoked_at: null,
      });
      expect(page.els.agree.checked).toBe(false);
      expect(page.els.consentErr.classList.contains('hidden')).toBe(false);
      expect(
        realDb.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = ? AND channel = 'text'`).get(member.userId).status,
      ).toBe('revoked');

      // User consciously re-checks #agree after seeing the opt-out notice and clicks Save -> carries expected_revoked_at: stopRevAt and succeeds!
      page.els.agree.checked = true;
      page.els.agree.dispatch('change');
      page.els.consentForm.dispatch('submit');
      await flushAsync();

      const allPosts = page.fetchCalls.filter((c) => c.method === 'POST' && c.url === '/api/consent');
      expect(allPosts).toHaveLength(2);
      expect(JSON.parse(allPosts[1].body)).toMatchObject({
        fresh_assent: true,
        expected_revoked_at: stopRevAt,
      });
      expect(
        realDb.sqlite.prepare(`SELECT status, revoked_at FROM contact_consent WHERE user_id = ? AND channel = 'text'`).get(member.userId),
      ).toEqual({ status: 'granted', revoked_at: null });
    });
  });
});
