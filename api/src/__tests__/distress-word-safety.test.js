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
  escalationCopy,
  accountabilityCopySurface,
  registerAccountabilityRoutes,
} from '../accountability.js';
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
      'I can\u2019t go on anymore',
      'cannot go on',
      'I want to die',
      'wanna die tonight',
      'end my life',
      'just want to end it all',
      'kill myself',
      'hurt myself',
      'harm myself',
      'self-harm',
      'self harm',
      'no reason to live',
      'better off dead',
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
});
