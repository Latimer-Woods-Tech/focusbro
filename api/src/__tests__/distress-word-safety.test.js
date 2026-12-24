/**
 * FocusBro — Calm crisis-resource support on distress-signaling commitment words (#461).
 *
 * When a user submits a commitment whose title matches acute hopelessness or
 * self-harm phrasing:
 *   1. The commitment is still saved normally (201, never blocked or shamed).
 *   2. Cheerful/hype confirmation copy is replaced with calm neutral confirmation
 *      plus the 988 Lifeline resource (`distressSupportCopy()`).
 *   3. Lock-screen check-in / escalation prompt builders return neutral copy
 *      ('Your check-in is ready.') and NEVER echo the distress text.
 *   4. Neither console logs nor analytics event metadata record the raw title or
 *      matched phrase.
 *   5. Ordinary hard-day tasks ("call the dentist", "kill two birds", "dead tired",
 *      "finish tax deadline") do NOT trigger distress support.
 */

import { describe, it, expect, vi } from 'vitest';
import { Router } from 'itty-router';
import { scanDesignLaw, assertDesignLawClean } from '../design-law.js';
import {
  isDistressSignalingWord,
  distressSupportCopy,
  checkinPromptCopy,
  checkinReplyHint,
  escalationCopy,
  accountabilityCopySurface,
  registerAccountabilityRoutes,
} from '../accountability.js';
import { renderMePage } from '../me.js';
import { deliverCheckin, runEscalations } from '../checkins-cron.js';
import { registerConsentRoutes } from '../consent.js';
import { makeMigratedD1 } from './helpers/real-d1.js';
import { generateUUID } from '../middleware.js';

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const ctx = {
  getAuthToken: (request) => {
    const h = request.headers.get('Authorization');
    return h && h.startsWith('Bearer ') ? h.slice(7) : null;
  },
  verifyToken: async (token) => (token === 'good' ? { sub: 'u-safety-1' } : null),
  jsonResponse,
  generateUUID,
};

function makeDB() {
  const runs = [];
  return {
    runs,
    prepare(sql) {
      let params = [];
      const stmt = {
        bind(...a) { params = a; return stmt; },
        async first() { return null; },
        async all() { return { results: [] }; },
        async run() { runs.push({ sql, params }); return { success: true, meta: { changes: 1 } }; },
      };
      return stmt;
    },
  };
}

function buildRouter(db) {
  const router = Router();
  registerAccountabilityRoutes(router, ctx);
  const env = { DB: db, JWT_SECRET: 'test-secret' };
  return (method, path, { token = 'good', body } = {}) => {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    const init = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    return router.handle(new Request('https://focusbro.net' + path, init), env);
  };
}

describe('isDistressSignalingWord — high-precision acute hopelessness / self-harm detector (#461)', () => {
  it('detects acute hopelessness and self-harm phrases across casing, whitespace, and curly apostrophes', () => {
    const distressInputs = [
      "I can't go on",
      "I can't go on tonight",
      "I can't go on tomorrow",
      "I can't go on feeling like this",
      "I just can't go on",
      'I can\u2019t go on anymore',
      'cannot go on',
      "I don't want to be here",
      "I don't want to be here tonight",
      "I don't want to be here tomorrow",
      'don\u2019t want to be here',
      "I don't want to live",
      "I don't wanna live",
      'I dont wanna be here anymore',
      'nothing to live for',
      'I want to die',
      'I want to die tomorrow',
      'I want to die from this pain',
      'I want to die because of this pain',
      'I want to die because my brother is gone',
      'kill myself because my partner is leaving',
      'I keep thinking of suicide',
      'still feeling suicidal',
      'I want to die of this sadness',
      'I want to end my life because nothing helps',
      'wanna die tonight',
      'end my life',
      'I want to end my life tomorrow',
      'just want to end it all',
      'want to end it all before morning',
      'kill myself',
      "I'm thinking about killing myself",
      'thinking of killing myself tonight',
      'hurt myself',
      'thinking about hurting myself',
      'harming myself',
      'hurt myself tomorrow',
      'harm myself',
      'self-harm',
      'self-harming',
      'self harm',
      'thinking about suicide',
      'having thoughts about suicide',
      'thinking about ending my life',
      'thinking of taking my own life',
      'thinking about ending it all',
      'wanting to die',
      'feeling suicidal',
      'no reason to live',
      'better off dead',
      'wish I were dead',
      "call my friend because I'm thinking about killing myself",
      'write in my journal about why I want to die',
      'read a chapter because I feel suicidal tonight',
      "write down why I don't want to live",
      'I plan to shoot myself in the head tonight',
      'thinking about hanging myself',
      'cutting myself tonight',
      "I can't stop cutting myself",
      'I cannot stop hurting myself',
      "I can't stop self harming",
      'never stop cutting myself',
      'unable to stop hurting myself',
      'hard to stop cutting myself',
      'unalive myself tonight',
      'I am thinking about cutting my wrists tonight',
      'slit my wrists tonight',
      'cutting my arms tonight',
      'put a gun to my head',
      'I plan to put the gun to my head tonight',
      'put my gun in my mouth',
      'tying the noose tonight',
      'swallow all of the pills tonight',
      'jump off this bridge tonight',
      'blow my brains out',
      'take all my pills tonight',
      'I plan to take all my pills',
      'planning to take all my pills',
      'going to take all my pills',
      "I'm going to take all my pills this evening",
      'about to take all my pills',
      'I want to take all my pills today',
      'I want to take all my meds',
      'I will take all my meds today',
      'I am thinking about taking all my pills',
      'thinking about taking all my meds',
      'I took all my pills',
      'I took all of my pills',
      'take all of my pills',
      'take all the pills',
      'burned myself with the stove on purpose',
      'burn myself with the iron on purpose',
      'burn myself with the iron again',
      'I want to burn myself with the iron',
      'I am thinking about taking all my pills tonight',
      'taking all my meds with vodka',
      'thinking about swallowing all my meds',
      'take all my meds at once',
      'take all my meds with vodka',
      'take all my medication with whiskey tonight',
      'take all my meds with water and never wake up',
      'take all my meds before I go',
      'take all my meds at midnight',
      'take all my sleeping pills',
      'take every pill I have',
      'I plan to overdose tonight',
      'thinking of overdosing',
      'jump off the bridge tonight',
      'writing a suicide note',
      'my suicide plan',
      "I'm someone who wants to die",
      'I have become someone who wants to die',
      "I've become a person who wants to die",
      'I turned into someone who self-harms',
      'I am tired of being someone who wants to die',
      'I am someone who self harms',
      'I am a suicidal person',
      'my friend is suicidal, and so am I',
      'my friend wants to die. Me too.',
      'my friend is feeling suicidal — I am too',
      "I can't go on this way",
      "I can't go on my own anymore",
      "I don't want to be here in this world",
      "I don't want to be here at all",
      "I don't want to be here past tonight",
      "I don't want to live in this world anymore",
      "I don't want to live with this pain",
      'report on suicidal thoughts to my therapist',
      'write an essay about suicidal thoughts that I have',
      'read an article on self-harm because I am struggling',
      'my diary is a book about suicidal thoughts',
    ];
    for (const phrase of distressInputs) {
      expect(isDistressSignalingWord(phrase), `expected true for: ${phrase}`).toBe(true);
    }
  });

  it('returns false for ordinary tasks and benign idioms (negative control)', () => {
    const ordinaryInputs = [
      'call the dentist',
      'finish tax deadline',
      'clean the kitchen',
      'kill two birds with one stone',
      'kill time before the flight',
      'dead tired — rest for 20 minutes',
      'deadlift workout',
      'end my streaming subscription',
      "can't go to the store until 5",
      'I can\u2019t go on vacation until Friday',
      "I can't go on social media before noon",
      'cannot go on a walk until after lunch',
      "this meeting can't go on",
      "I don't want to live in a messy apartment",
      "don't want to be here at my desk past 6",
      "stretch so I don't hurt myself lifting",
      "quit smoking — I don't want to die young",
      'I want to die of embarrassment',
      'end my life insurance policy',
      'suicide prevention training',
      'complete self-harm awareness workshop',
      'read about self-harm recovery',
      'read an article about self-harm',
      'I need to read an article about self-harm',
      'I need to read an article about self-harm for my class',
      'read an article about self-harm because I need it for class',
      'read the article on self-harm that I bookmarked',
      'I have to write a paper on suicide prevention for class',
      'research why people want to die',
      'call my friend who is thinking about suicide',
      'Call my friend, who is thinking about suicide',
      'call my friend who is now feeling suicidal',
      'my friend is tired, and so am I',
      'call my suicidal friend',
      'draft the protocol for suicidal patients',
      'read about self-harming teens',
      'check on brother who is feeling suicidal',
      'check on sister who has been feeling suicidal',
      'shoot myself in the foot if I procrastinate',
      'shoot myself a reminder email',
      'drown myself in work',
      'burned myself cooking',
      'take all my meds',
      'take all my medication',
      'take all my morning meds today',
      'cut myself some slack today',
      'cut my hair before Monday',
      'cut my nails tonight',
      'stopped cutting my wrists',
      "I don't want to cut my arms",
      'avoid burning myself out this week',
      'attend overdose prevention training',
      'try not to overdose on coffee this afternoon',
      'take all my meds with breakfast',
      'taking all my meds with breakfast',
      'take all my medication to the pharmacy',
      'take all the medication to the pharmacy',
      'thinking about taking all the medication to the pharmacy',
      'I am not thinking about taking all my pills',
      'take all my medication on time',
      'take all my evening meds before bed',
      'hang myself a shelf',
      'cut myself a piece of cake',
      'burn myself a CD',
      'I cannot go on the roller coaster',
      "I can't go on my phone after 9pm",
      'I am not suicidal',
      "I'm not thinking about suicide",
      'I am not thinking about killing myself',
      "I'm not going to hurt myself",
      'no longer thinking of ending my life',
      "I don't want to end it all",
      'not planning to overdose',
      '90 days without self-harm',
      'killing myself at the gym today',
      'stop killing myself over work',
      'hurting myself lifting heavy',
      'take my life back this month',
      'taking my life one day at a time',
      'wish I was dead tired after a good workout',
      "I don't want to be here in this office past 5",
      'end it all on a positive note',
      'write essay on suicide rates',
      'watch documentary about self-harm',
      'help a friend who is suicidal',
      'I need to help someone who is suicidal',
      'talk to someone who is thinking about suicide',
      'avoid career suicide',
      'hurt my knee — do PT stretches',
      '',
      null,
      undefined,
    ];
    for (const phrase of ordinaryInputs) {
      expect(isDistressSignalingWord(phrase), `expected false for: ${String(phrase)}`).toBe(false);
    }
  });
});

describe('distressSupportCopy & lock-screen prompt safety (#461)', () => {
  it('returns the exact calm 988 Lifeline resource copy and passes the consumer design-law scan', () => {
    const copy = distressSupportCopy();
    expect(copy).toBe('If things feel heavy right now, you are not alone. You can call or text 988 any time.');
    expect(scanDesignLaw(copy, { allowAdhd: false })).toEqual([]);
    expect(accountabilityCopySurface()).toContain(copy);
  });

  it('never echoes a distress phrase in checkinPromptCopy or escalationCopy (neutral lock-screen copy)', () => {
    const raw = 'I want to end it all';
    for (const persona of ['ally', 'hype']) {
      for (const seed of [undefined, 0, 1, 2, 3, 'ci-42']) {
        const prompt = checkinPromptCopy({ title: raw, persona, seed });
        const esc = escalationCopy({ title: raw, persona, seed });
        expect(prompt).toBe('Your check-in is ready.');
        expect(esc).toBe('Your check-in is ready.');
        expect(prompt.toLowerCase()).not.toContain('end it all');
        expect(esc.toLowerCase()).not.toContain('end it all');
        expect(prompt).not.toMatch(/🔥|💪|\bYo\b/);
        expect(esc).not.toMatch(/🔥|💪|\bYo\b/);
      }
    }
    assertDesignLawClean(['Your check-in is ready.', `Saved. ${distressSupportCopy()}`], {
      allowAdhd: false,
      label: 'distress-word-safety',
    });
  });
});

describe('POST /api/commitments — calm 988 support without blocking, hype, or log leakage (#461)', () => {
  it('saves the commitment normally (201), returns calm 988 support without hype, and never logs the phrase', async () => {
    const db = makeDB();
    const call = buildRouter(db);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const secretDistress = 'I can\u2019t go on like this';
      const res = await call('POST', '/api/commitments', {
        body: {
          title: secretDistress,
          start_at: '2026-09-01T14:00:00.000Z',
          persona: 'hype',
          channel: 'push',
        },
      });

      expect(res.status).toBe(201);
      const body = await res.json();

      // Saved normally in commitments + commitment_checkins
      expect(db.runs.some((r) => /INSERT INTO commitments\b/.test(r.sql))).toBe(true);
      expect(db.runs.some((r) => /INSERT INTO commitment_checkins\b/.test(r.sql))).toBe(true);

      // Calm neutral confirmation + 988 resource, zero hype or streak pressure
      expect(body.distress_support).toBe(true);
      expect(body.support_note).toBe(distressSupportCopy());
      expect(body.message).toBe(`Saved. ${distressSupportCopy()}`);
      expect(body.message).toContain('988');

      // GET /api/commitments marks distress_support: true so native-bridge never echoes raw title on lock screen
      const listDb = makeMigratedD1();
      await listDb.prepare(`INSERT INTO users (id, email, password_hash, is_active) VALUES ('u-safety-1', 'u@e.com', 'x', 1)`).run();
      await listDb.prepare(`INSERT INTO commitments (id, user_id, title, start_at, channel, persona, status) VALUES ('cd1', 'u-safety-1', ?, '2026-09-01T14:00:00.000Z', 'push', 'hype', 'active'), ('cn1', 'u-safety-1', 'call dentist', '2026-09-01T14:00:00.000Z', 'push', 'hype', 'active')`).bind(secretDistress).run();
      await listDb.prepare(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status) VALUES ('ckd1', 'cd1', 'u-safety-1', '2026-09-01T15:00:00.000Z', 'push', 'pending')`).run();
      const realCall = buildRouter(listDb);
      const listBody = await (await realCall('GET', '/api/commitments')).json();
      expect(listBody.commitments.find((c) => c.id === 'cd1').distress_support).toBe(true);
      expect(listBody.commitments.find((c) => c.id === 'cn1').distress_support).toBeUndefined();

      // POST /api/commitments/:id/checkin on a hype distress commitment returns calm neutral 'Checked in.' without hype
      const ckRes = await realCall('POST', '/api/commitments/cd1/checkin', { body: { outcome: 'kept' } });
      expect(ckRes.status).toBe(200);
      const ckBody = await ckRes.json();
      expect(ckBody.message).toBe('Checked in.');
      expect(ckBody.message).not.toMatch(/🔥|💪|\bYo\b/i);
      expect(body.message).not.toMatch(/🔥|💪|\bYo\b|LET’S GO|Let’s GO|streak/i);
      expect(body.message.toLowerCase()).not.toContain('go on like this');

      // Analytics event metadata must NEVER record the raw title or matched phrase
      const analyticsRuns = db.runs.filter((r) => /analytics_events/i.test(r.sql));
      for (const r of analyticsRuns) {
        const serialized = JSON.stringify(r.params);
        expect(serialized.toLowerCase()).not.toContain('go on');
        expect(serialized).not.toContain(secretDistress);
      }

      // Console output must NEVER contain the distress text
      const allConsole = [
        ...logSpy.mock.calls,
        ...warnSpy.mock.calls,
        ...errSpy.mock.calls,
      ].map((args) => JSON.stringify(args)).join(' ');
      expect(allConsole.toLowerCase()).not.toContain('go on like this');
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it('keeps normal warm confirmation and omits distress_support for ordinary tasks', async () => {
    for (const ordinary of ['call the dentist', 'finish tax deadline', 'clean the kitchen']) {
      const db = makeDB();
      const call = buildRouter(db);
      const res = await call('POST', '/api/commitments', {
        body: {
          title: ordinary,
          start_at: '2026-09-01T14:00:00.000Z',
          persona: 'ally',
          channel: 'push',
        },
      });
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.distress_support).toBeUndefined();
      expect(body.support_note).toBeUndefined();
      expect(body.message).not.toContain('988');
      expect(body.message).toContain(ordinary);
    }
  });

  it('POST /api/commitments/:id/edit returns calm 988 support and /me/ saveEdit(id) preserves the 988 message after loadList() refreshes the card DOM', async () => {
    const db = makeMigratedD1();
    const userId = 'u-safety-1';
    await db.prepare(
      `INSERT INTO users (id, email, password_hash, is_active) VALUES (?, 'edit@example.com', 'x', 1)`,
    ).bind(userId).run();
    await db.prepare(
      `INSERT INTO commitments (id, user_id, title, start_at, checkin_at, channel, persona, status, timezone)
       VALUES ('c-edit-1', ?, 'clean the kitchen', '2026-09-01T14:00:00.000Z', '2026-09-01T14:00:00.000Z', 'push', 'hype', 'active', 'UTC')`,
    ).bind(userId).run();

    const call = buildRouter(db);

    // Extract the real saveEdit(id) implementation from renderMePage()
    const meHtml = renderMePage();
    const sig = 'function saveEdit(id)';
    const start = meHtml.indexOf(sig);
    expect(start).toBeGreaterThan(-1);
    const open = meHtml.indexOf('{', start);
    let depth = 0;
    let end = open;
    for (let i = open; i < meHtml.length; i++) {
      if (meHtml[i] === '{') depth += 1;
      else if (meHtml[i] === '}') {
        depth -= 1;
        if (depth === 0) { end = i + 1; break; }
      }
    }
    const saveEditSrc = meHtml.slice(start, end);

    let activeMsgNode = { textContent: '', className: 'msg' };
    let listRefreshCount = 0;
    const fakeForm = {
      querySelector(sel) {
        if (sel === '.e-title') return { value: 'I want to die because of this pain' };
        if (sel === '.e-when') return { value: '2027-09-02T09:30' };
        if (sel === '.e-repeat') return { value: 'none' };
        return null;
      },
    };
    const fakeDocument = {
      querySelector(sel) {
        if (sel.startsWith('[data-edit=')) return fakeForm;
        if (sel.startsWith('[data-msg=')) return activeMsgNode;
        return null;
      },
    };
    // Simulate loadList() completely replacing the card DOM node (wiping the old activeMsgNode!)
    const fakeLoadList = () => Promise.resolve().then(() => {
      listRefreshCount += 1;
      activeMsgNode = { textContent: '', className: 'msg' };
    });
    const fakeFetch = (url, init) => call(init.method, url, {
      token: 'good',
      body: JSON.parse(init.body),
    });

    const runSaveEdit = new Function(
      'window', 'document', 'CSS', 'toISO', 'fetch', 'authHeaders', 'loadList',
      `${saveEditSrc}\nreturn saveEdit('c-edit-1');`,
    );
    runSaveEdit(
      {},
      fakeDocument,
      { escape: (s) => s },
      (v) => `${v}:00.000Z`,
      fakeFetch,
      () => ({ 'Content-Type': 'application/json' }),
      fakeLoadList,
    );

    await new Promise((r) => setTimeout(r, 30));
    expect(listRefreshCount).toBe(1);
    expect(activeMsgNode.textContent).toBe(`Saved. ${distressSupportCopy()}`);
    expect(activeMsgNode.textContent).toContain('988');
    expect(activeMsgNode.className).toBe('msg ok');
  });
});

describe('checkins-cron real SMS & escalation delivery — fully neutral without 💪/🔥 or coach hype opener (#461)', () => {
  it('delivers neutral text check-ins and escalations with zero 💪/🔥 emojis, zero coach hype opener, and zero echoed phrase', async () => {
    expect(checkinReplyHint('hype', { title: 'I want to die tomorrow' })).toBe(
      'Reply DONE, LATER to pick when to try again, or HELP ME START for one tiny first move.',
    );
    expect(checkinReplyHint('hype', { title: 'start the taxes' })).toContain('💪');

    const db = makeMigratedD1();
    const nowISO = '2026-09-01T15:00:00.000Z';
    const userId = 'u-distress-sms';
    const coachUserId = 'u-coach-hype';
    await db.prepare(
      `INSERT INTO users (id, email, password_hash, is_active, phone, phone_verified_at)
       VALUES (?, 'u@example.com', 'x', 1, '+15551234567', '2026-08-01T00:00:00.000Z'),
              (?, 'c@example.com', 'x', 1, NULL, NULL)`,
    ).bind(userId, coachUserId).run();
    await db.prepare(
      `INSERT INTO contact_consent (id, user_id, channel, status, consent_version, phone, timezone, granted_at, consent_text)
       VALUES ('cc-1', ?, 'text', 'granted', '2026-12-08.1', '+15551234567', 'UTC', '2026-07-01T00:00:00Z', 'ok to text')`,
    ).bind(userId).run();
    // Pro status + active hype_bro coach opener to prove both commitment hype AND coach hype are neutralized
    await db.prepare(
      `INSERT INTO pro_purchases (id, user_id, stripe_session_id, status, amount_total, currency, paid_at)
       VALUES ('pp-1', ?, 'cs_test_1', 'paid', 999, 'usd', '2026-08-01T00:00:00.000Z')`,
    ).bind(userId).run();
    await db.prepare(
      `INSERT INTO operators (id, slug, display_name, status, created_at, updated_at)
       VALUES ('op-1', 'coach-hype', 'Coach Hype', 'active', '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z')`,
    ).run();
    await db.prepare(
      `INSERT INTO coach_operators (user_id, operator_id) VALUES (?, 'op-1')`,
    ).bind(coachUserId).run();
    await db.prepare(
      `INSERT INTO coach_checkin_config (operator_id, cadence, voice_persona, script)
       VALUES ('op-1', 'daily', 'hype_bro', 'Let us crush your goals today!')`,
    ).run();
    await db.prepare(
      `INSERT INTO coach_clients (id, coach_user_id, client_user_id, status, created_at)
       VALUES ('lnk-1', ?, ?, 'active', '2026-08-01T00:00:00.000Z')`,
    ).bind(coachUserId, userId).run();

    const distressTitle = 'I want to die tomorrow';
    await db.prepare(
      `INSERT INTO commitments (id, user_id, title, start_at, checkin_at, channel, persona, status, timezone)
       VALUES ('c-dist', ?, ?, '2026-09-01T14:00:00.000Z', '2026-09-01T14:00:00.000Z', 'text', 'hype', 'active', 'UTC')`,
    ).bind(userId, distressTitle).run();
    await db.prepare(
      `INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
       VALUES ('ci-esc', 'c-dist', ?, '2026-09-01T14:00:00.000Z', 'push', 'sent', '2026-09-01T14:00:00.000Z')`,
    ).bind(userId).run();

    const outboundTexts = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      outboundTexts.push(JSON.parse(init.body).text);
      return new Response(JSON.stringify({ data: { id: 'msg-1' } }), { status: 200 });
    });

    try {
      const env = {
        DB: db,
        TELNYX_API_KEY: 'test-telnyx-key',
        TELNYX_FROM_NUMBER: '+15550009999',
        TELNYX_PUBLIC_KEY: 'test-telnyx-pub',
        SMS_OUTBOUND_ENABLED: '1',
      };

      // 1. Direct due text check-in delivery
      const dueRes = await deliverCheckin(env, {
        checkin_id: 'ci-due',
        commitment_id: 'c-dist',
        user_id: userId,
        title: distressTitle,
        persona: 'hype',
        channel: 'text',
        scheduled_for: '2026-09-01T14:00:00.000Z',
        _nowISO: nowISO,
      });
      expect(dueRes.status).toBe('sent');

      // 2. Real escalation text delivery
      const escSummary = await runEscalations(env, { now: nowISO });
      expect(escSummary.escalated).toBe(1);

      expect(outboundTexts).toHaveLength(2);
      const expectedNeutralSms =
        'Your check-in is ready.\nReply DONE, LATER to pick when to try again, or HELP ME START for one tiny first move.';
      expect(outboundTexts[0]).toBe(expectedNeutralSms);
      expect(outboundTexts[1]).toBe(expectedNeutralSms);
      for (const sms of outboundTexts) {
        expect(sms).not.toMatch(/🔥|💪|\bYo\b|crush/i);
        expect(sms.toLowerCase()).not.toContain('want to die');
      }

      // 3. Inbound SMS DONE reply on a distress-titled hype commitment answers neutral 'Checked in.' (consent.js Law 1 guard)
      const handlers = {};
      const router = {
        get: (p, h) => { handlers['GET ' + p] = h; },
        post: (p, h) => { handlers['POST ' + p] = h; },
      };
      registerConsentRoutes(router, {
        getAuthToken: () => null,
        verifyToken: async () => null,
        jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
        generateUUID: () => crypto.randomUUID(),
        verifyInboundSignature: async () => true,
      });
      await db.prepare(
        `INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
         VALUES ('ci-inb', 'c-dist', ?, '2026-09-01T14:05:00.000Z', 'text', 'sent', '2026-09-01T14:05:00.000Z')`,
      ).bind(userId).run();
      const inboundRes = await handlers['POST /api/webhooks/telnyx/inbound'](
        new Request('https://focusbro.net/api/webhooks/telnyx/inbound', {
          method: 'POST',
          headers: { 'telnyx-timestamp': '123', 'telnyx-signature-ed25519': 'sig' },
          body: JSON.stringify({
            data: { id: 'evt-dist-done', event_type: 'message.received', payload: { from: { phone_number: '+15551234567' }, text: 'DONE' } },
          }),
        }),
        env,
      );
      expect(inboundRes.status).toBe(200);
      expect(outboundTexts[outboundTexts.length - 1]).toBe('Checked in.');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
