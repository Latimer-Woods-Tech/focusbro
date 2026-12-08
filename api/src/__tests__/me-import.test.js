/**
 * Wave 3B — Issue #468 + Slice TB-4 (FB-MR-12 / Factory#3624):
 *  1. #468: Public / non-founder GET /me/ HTML omits "Acquisition scorecard"
 *     static markup; ME_PAGE_SCRIPT renders the scorecard dynamically ONLY after
 *     founder-only /api/internal/metrics returns 200 OK with valid metrics.
 *  2. TB-4: Consented /me/?import_title=...&import_at=... pre-fill handoff
 *     sanitizes & validates query params, pre-fills form inputs via .value,
 *     shows calm Design-Law-clean confirmation copy via .textContent, scrubs
 *     import_title & import_at via history.replaceState, and NEVER auto-creates
 *     a commitment or mutates D1 on page load.
 */
import { describe, it, expect, vi } from 'vitest';
import worker from '../index.js';
import { scanDesignLaw } from '../design-law.js';
import {
  renderMePage,
  ME_PAGE_SCRIPT,
  meCopySurface,
  importPrefillNoteCopy,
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

async function bootMePageScript({
  search = '',
  hash = '',
  session = { authenticated: false },
  metricsStatus = 401,
  metricsBody = { error: 'Unauthorized' },
  sessionSeed = {},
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

  const fetchCalls = [];
  const fetchMock = vi.fn(async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    fetchCalls.push({ url: String(url), method, body: init.body });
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

  const runner = new Function(
    'window',
    'document',
    'location',
    'history',
    'localStorage',
    'sessionStorage',
    'fetch',
    'setTimeout',
    ME_PAGE_SCRIPT,
  );
  runner(win, doc, location, history, localStorage, sessionStorage, fetchMock, () => 0);

  // Flush full microtask queue from probeSession() + loadFounderMetrics().
  await new Promise((resolve) => setTimeout(resolve, 0));

  return { els, fetchCalls, history, location };
}

describe('Issue #468 — omit founder "Acquisition scorecard" markup for non-founders on /me/', () => {
  it('renderMePage() contains zero "Acquisition scorecard" text in static HTML', () => {
    const html = renderMePage();
    expect(html.toLowerCase()).not.toContain('acquisition scorecard');
  });

  d1Suite('GET /me/ HTTP response omits "Acquisition scorecard" for signed-out and non-founder sessions', () => {
    it('delivers zero "Acquisition scorecard" text to signed-out visitors and verified non-founder accounts', async () => {
      const env = makeWorkerEnv({ founderUserId: 'founder-pinned-user-id' });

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

      const metricsRes = await worker.fetch(
        new Request(`${ORIGIN}/api/internal/metrics`, { headers: { Cookie: member.cookie } }),
        env,
        ctx,
      );
      expect(metricsRes.status).toBe(401);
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

describe('TB-4 (FB-MR-12) — parseMeImportParams & Design Law copy', () => {
  const NOW = Date.parse('2026-12-08T12:00:00.000Z');

  it('enrolls calm confirmation copy in meCopySurface() and passes scanDesignLaw cleanly', () => {
    const copy = importPrefillNoteCopy();
    expect(copy.length).toBeGreaterThan(10);
    expect(meCopySurface()).toContain(copy);
    expect(scanDesignLaw(copy, { allowAdhd: false })).toEqual([]);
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

    // Past, < 1 min ahead, > 365 days ahead, or malformed HH:MM are ignored without discarding valid title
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

describe('TB-4 positive & negative — ME_PAGE_SCRIPT pre-fill, URL scrub, XSS safety, and zero auto-write', () => {
  it('pre-fills title and startAt, shows calm confirmation note, and scrubs import_title/import_at via history.replaceState', async () => {
    const { els, history, location, fetchCalls } = await bootMePageScript({
      search: '?import_title=Review+AWS+IAM&import_at=14%3A30&source=athena',
      session: { authenticated: true, guest: false, founder: false },
    });

    expect(els.title.value).toBe('Review AWS IAM');
    expect(els.startAt.value).toBe('14:30');
    expect(els.importNote.classList.contains('hidden')).toBe(false);
    expect(els.importNote.textContent).toBe(importPrefillNoteCopy());
    expect(history.replaceState).toHaveBeenCalledTimes(1);
    expect(history.replaceState).toHaveBeenCalledWith(null, '', '/me/?source=athena');
    expect(location.search).toBe('?source=athena');

    // Never auto-submits POST /api/commitments on page load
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
    expect(els.startAt.value).toBe('14:30');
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
});
