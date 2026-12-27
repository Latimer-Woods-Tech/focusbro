/**
 * FocusBro — two-way text check-ins (Contender #10, Phase A).
 *
 * A text check-in ("You said you'd start the taxes at 2 — ready?") is only half
 * the loop if you can't answer it. This suite covers the reply half:
 *   - detectCheckinReply reads "done / did it / yep" as KEPT and
 *     "later / not yet / tomorrow" as the no-shame RESCHEDULE, and returns null
 *     (ask, never assume a miss) for anything it can't read.
 *   - applyCheckinOutcome resolves the open check-in, moves the streak the same
 *     way the in-app path does, and re-queues a recurring rhythm.
 *   - the inbound Telnyx webhook wires an SMS reply through to resolution and
 *     texts a warm confirmation back — with STOP/HELP/START still winning first.
 *
 * The design LAW is re-asserted on every reply string: an ally, never a scold,
 * never "AI", never a clinical claim.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { scanDesignLaw } from '../design-law.js';
import { Router } from 'itty-router';
import {
  detectCheckinReply,
  isStartHelpReply,
  isProgressReply,
  applyCheckinOutcome,
  parseWhenReply,
  formatWhenLocal,
  smsKeptReplyCopy,
  smsRescheduleReplyCopy,
  smsAmbiguousReplyCopy,
  smsStartHelpCopy,
  smsAskWhenCopy,
  smsRescheduledCopy,
  smsWhenUnclearCopy,
  snoozeConfirmCopy,
  rescheduleConfirmCopy,
  START_HELP_MIN,
  SNOOZE_DEFAULT_MIN,
} from '../accountability.js';
import { registerConsentRoutes } from '../consent.js';
import { generateUUID } from '../middleware.js';

// ── detectCheckinReply ───────────────────────────────────────
describe('detectCheckinReply — reads a reply the way a friend would', () => {
  it('reads "done" and its family as KEPT', () => {
    for (const t of ['done', 'Done!', 'did it', 'did that', 'finished', 'complete',
                     'completed', 'got it done', 'all done', 'yep', 'yup', 'yeah',
                     'yes', 'nailed it', 'crushed it ✅', 'DONE ✔️']) {
      expect(detectCheckinReply(t), t).toBe('kept');
    }
  });

  it('reads an elongated / variant yes ("yea", "yesss", "yaas", "yah") as KEPT', () => {
    // An excited one-word affirmation is a near-universal "done" on the live
    // two-way moat; the un-stretched forms used to be the only ones that landed,
    // so "yesss"/"yea"/"yah" fell through to "I didn't catch that".
    for (const t of ['yea', 'yeaah', 'yesss', 'yess', 'yaas', 'yasss', 'yah', 'yahh',
                     'yepp', 'yuppp', 'yayyy', 'YESSS!']) {
      expect(detectCheckinReply(t), t).toBe('kept');
    }
  });

  it('does not read a real word that merely starts with a yes-run as KEPT', () => {
    // The elongation runs are anchored on both ends, so ordinary words never trip it.
    for (const t of ['yeast', 'year', 'yesterday', 'yard']) {
      expect(detectCheckinReply(t), t).toBeNull();
    }
    // A negated affirmation is still a reschedule, never misread as kept.
    expect(detectCheckinReply('not yet yea')).toBe('reschedule');
  });

  it('reads "later" and its family as the no-shame RESCHEDULE', () => {
    for (const t of ['later', 'not yet', 'notyet', 'nope', 'tomorrow', 'reschedule',
                     'snooze', 'skip', 'rain check', 'another time', "can't right now",
                     'no can do', "didn't get to it", 'move it', 'push it']) {
      expect(detectCheckinReply(t), t).toBe('reschedule');
    }
  });

  it('never misreads a negated "done" as kept', () => {
    expect(detectCheckinReply('not done')).toBe('reschedule');
    expect(detectCheckinReply("didn't finish")).toBe('reschedule');
  });

  it('reads a grateful completion as KEPT — the warmest reply is never a not-done', () => {
    // A real completion often arrives wrapped in a grateful/emotional negation:
    // "did it, didn't think I could", "nailed it, couldn't have done it without
    // you". The negator belongs to the gratitude, not the task — the person KEPT
    // their word. RESCHEDULE's negation net (couldn't/didn't/can't) ran first and
    // read the warmest, most engaged reply on the live moat as a "not-done",
    // answering it with the cold "when do you want to try again?" AND silently
    // denying the kept-word streak they just earned. These now classify as KEPT.
    for (const t of ["did it, didn't think I could",
                     "done, can't believe I finally finished",
                     "nailed it, couldn't have done it without you",
                     'finished, couldn’t be happier',
                     "done! can't thank you enough",
                     "crushed it, didn't expect that",
                     "got it done, can't wait to tell you"]) {
      expect(detectCheckinReply(t), t).toBe('kept');
    }
  });

  it('keeps a real not-done a reschedule even beside a negation idiom (streak-safe by construction)', () => {
    // The intercept is guarded three ways — clean (un-negated) completion +
    // gratitude idiom + no reschedule-intent word — so a genuine miss can never
    // be inflated into a kept word. A negated completion has no clean occurrence;
    // a reply with no completion word never qualifies; an intent word vetoes.
    expect(detectCheckinReply("not done, didn't think I'd have time")).toBe('reschedule'); // completion negated
    expect(detectCheckinReply("didn't get it done, can't believe the day")).toBe('reschedule'); // completion negated
    expect(detectCheckinReply("couldn't do it, didn't think I'd get time")).toBe('reschedule'); // no completion word
    expect(detectCheckinReply("did it but couldn't finish part 2, tomorrow")).toBe('reschedule'); // intent word vetoes
    // A plain completion with no negation idiom is unaffected — still KEPT.
    expect(detectCheckinReply('did it')).toBe('kept');
    expect(detectCheckinReply('nailed it 🎉')).toBe('kept');
  });

  it('reads "I\'m on it" and the mid-task family as SNOOZE — the third answer', () => {
    // The in-app nudge always offered a snooze beside DONE / LATER; the SMS
    // channel understood only two answers, so an engaged person mid-task got the
    // cold "reply DONE or LATER". These ACTIVELY-doing-it phrasings now read as
    // "check back in a bit" — a snooze, never a resolution, never a miss.
    for (const t of ['on it', "I'm on it", 'im on it', 'working on it',
                     'still working on it', 'still on it', 'still going',
                     'almost there', 'nearly there', 'getting to it',
                     'in the middle of it', 'give me a few', 'gimme a sec',
                     'one sec', 'hang on', 'hold on', 'few more min']) {
      expect(detectCheckinReply(t), t).toBe('snooze');
    }
  });

  it('reads partial progress ("halfway", "made a start", "chipping away") as SNOOZE — the same third answer', () => {
    // Partial progress means "I'm mid-thing, check back" — an engaged person, never
    // done, never a miss. Most of these used to fall through to the cold "I didn't
    // catch that"; the two "…done" spellings tripped KEPT's `done` and were
    // over-credited as a resolved word. Now they all read as the warm snooze.
    for (const t of ['halfway', 'halfway there', 'halfway through', 'half done',
                     'halfway done', 'partway', 'part way', 'part of the way',
                     'made a start', 'made progress', 'making progress',
                     'some progress', 'started', 'just started', 'getting started',
                     'chipping away', 'chipping at it', 'working through it',
                     'in progress', 'underway']) {
      expect(detectCheckinReply(t), t).toBe('snooze');
    }
  });

  it('keeps partial progress from ever becoming a wrong snooze on a negation', () => {
    // RESCHEDULE runs first, so a genuinely negated "haven't started" stays the warm
    // reschedule; a bare "no progress" / "not started" the reschedule net misses
    // falls through to the warm ask — never a mislabeled snooze, never a scold.
    expect(detectCheckinReply("haven't started")).toBe('reschedule');
    expect(detectCheckinReply('no progress')).toBeNull();
    expect(detectCheckinReply('not started')).toBeNull();
    // A real completion still wins even when a progress word rides along.
    expect(detectCheckinReply('started and all done')).toBe('kept');
  });

  it('lets DONE and RESCHEDULE win over a snooze phrase — order and negation are safe', () => {
    // KEPT and RESCHEDULE both run before SNOOZE, so a completion or a negation is
    // never downgraded to "still going".
    expect(detectCheckinReply('on it done')).toBe('kept');       // explicit completion
    expect(detectCheckinReply("can't, still working on it")).toBe('reschedule'); // negation wins
    expect(detectCheckinReply('not on it')).toBeNull();          // bare negation → warm ask, never a wrong snooze
  });

  it('handles bare one-letter answers', () => {
    expect(detectCheckinReply('y')).toBe('kept');
    expect(detectCheckinReply('n')).toBe('reschedule');
    expect(detectCheckinReply('no')).toBe('reschedule');
  });

  it('returns null when it cannot tell — so we ask, never assume a miss', () => {
    // (Note: a message like "call me later about the car" contains "later" and is
    //  read as reschedule — that's acceptable. We only assert the truly ambiguous.)
    expect(detectCheckinReply('')).toBeNull();
    expect(detectCheckinReply('what?')).toBeNull();
    expect(detectCheckinReply('who is this')).toBeNull();
    expect(detectCheckinReply('🤔')).toBeNull();
  });

  it('reads a bare positive emoji as KEPT — a 👍 is a "done" on the live moat', () => {
    for (const t of ['👍', '✅', '✔️', '🙌', '💪', '🎉', '🔥', '💯', '👌',
                     '👍👍', '👍 ', ' ✅']) {
      expect(detectCheckinReply(t), t).toBe('kept');
    }
  });

  it('lets the words win when a positive emoji rides along with them', () => {
    // A textual reschedule signal is never overridden by a trailing 👍.
    expect(detectCheckinReply('not yet 👍')).toBe('reschedule');
    expect(detectCheckinReply('later 🙌')).toBe('reschedule');
    expect(detectCheckinReply("can't 💪")).toBe('reschedule');
    // A textual "done" still reads as kept via the words (independent of emoji).
    expect(detectCheckinReply('did it 🎉')).toBe('kept');
    // A positive emoji beside words we can't classify still counts as done.
    expect(detectCheckinReply('meh 👍')).toBe('kept');
  });

  it('never maps a non-affirmation emoji to a miss — it falls through to the warm ask', () => {
    // Only positive-completion emoji mean "done"; anything else stays ambiguous so
    // the bro asks "when do you want to try again?" instead of assuming a miss.
    expect(detectCheckinReply('🤔')).toBeNull();
    expect(detectCheckinReply('😴')).toBeNull();
    expect(detectCheckinReply('👎')).toBeNull();
  });

  it('meets a self-critical miss with the warm RESCHEDULE, never the cold re-prompt (the design LAW)', () => {
    // The hardest reply on the moat: a person drowning in shame, no reschedule
    // marker word. These used to fall through to `null` — the cold "I didn't
    // catch that, reply DONE or LATER" — the exact scold the LAW forbids. Now
    // each is read as the no-shame reschedule ("when do you want to try again?").
    for (const t of [
      'failed again',
      'i failed',
      'i suck',
      'i suck at this',
      "i'm useless",
      'so useless',
      "i'm the worst",
      "i'm a failure",
      "i'm hopeless",
      'gave up',
      'giving up',
      "what's the point",
      'whats the point',
      'screwed up',
      'messed it up',
      'blew it',
      'total failure',
    ]) {
      expect(detectCheckinReply(t), t).toBe('reschedule');
    }
  });

  it('never lets a self-blame phrase steal a genuine completion, snooze, or plain reschedule', () => {
    // Every higher-priority net returns first — SHAME_MISS can only ever rescue a
    // would-be `null`, never regress an existing read. Streak-safe by construction.
    expect(detectCheckinReply('did it, i suck at this but got it done')).toBe('kept');
    expect(detectCheckinReply("nailed it, didn't think i could, i'm useless usually")).toBe('kept');
    expect(detectCheckinReply("on it, i'm useless at focusing but grinding")).toBe('snooze');
    expect(detectCheckinReply('gave up for now, tomorrow')).toBe('reschedule'); // plain reschedule wins
    expect(detectCheckinReply('halfway, i suck but chipping away')).toBe('snooze');
  });
});

describe('isStartHelpReply — asks for a tiny starting intervention', () => {
  it('reads explicit start-help language without stealing carrier HELP', () => {
    for (const text of [
      'help me start', 'Help me get started', 'get me started',
      "I can't start", "I'm stuck", 'where do I start',
    ]) expect(isStartHelpReply(text), text).toBe(true);
    for (const text of ['HELP', 'info', 'not started', 'started', 'later']) {
      expect(isStartHelpReply(text), text).toBe(false);
    }
  });
});

// ── isProgressReply ──────────────────────────────────────────
// Both a bare "on it" and a "halfway there" classify as SNOOZE (the third
// answer), but only the second REPORTS movement. isProgressReply is what lets
// the snooze confirmation meet real progress by name — "love that you're moving"
// — while a plain hold keeps the generic glad-you're-on-it copy. It's a wording
// tuner only: never reads or writes the streak, a snooze is still not a miss.
describe('isProgressReply — did they actually move the needle, or just say "on it"?', () => {
  it('reads reported progress as progress', () => {
    for (const t of ['halfway', 'halfway there', 'made good progress', 'making progress',
                     'some progress', 'chipping away', 'chipping at it', 'in progress',
                     'underway', 'just started', 'getting started', 'working through it',
                     'still working on it', 'almost there', 'nearly there', 'in the middle',
                     'half done', 'halfway done', 'partly done']) {
      expect(isProgressReply(t), t).toBe(true);
    }
  });

  it('reads a bare hold ("on it", "hang on", "one sec") as NOT progress — generic copy', () => {
    for (const t of ['on it', 'onit', 'getting to it', 'hang on', 'hold on', 'one sec',
                     'give me a few', 'gimme a sec', 'need a minute']) {
      expect(isProgressReply(t), t).toBe(false);
    }
  });

  it('never reads a negation as progress', () => {
    // "no progress" / "not started" report the ABSENCE of movement — never met
    // with "love that you're moving." (These fall through to the warm ask anyway.)
    for (const t of ['no progress', 'not started', "haven't started", 'no movement']) {
      expect(isProgressReply(t), t).toBe(false);
    }
  });

  it('is empty-safe', () => {
    expect(isProgressReply('')).toBe(false);
    expect(isProgressReply(null)).toBe(false);
    expect(isProgressReply(undefined)).toBe(false);
  });

  it('a progress report given WITH a new time still reschedules — and reads as progress', () => {
    // The exact shape the reschedule-confirm progress arm exists for: a person who
    // reports movement AND names a new time in one breath. A reschedule/time word
    // makes detectCheckinReply return 'reschedule' (so the reply reaches the time
    // parse + reschedule confirm, not the snooze branch), while isProgressReply
    // still sees the movement — so the confirm meets it by name. A bare-time reply
    // with no movement stays generic.
    for (const t of ['made good progress, tomorrow 9am', 'chipping away, move it to tomorrow', 'halfway there, push it to 3pm tomorrow']) {
      expect(detectCheckinReply(t), t).toBe('reschedule');
      expect(isProgressReply(t), t).toBe(true);
    }
    expect(isProgressReply('tomorrow 9am')).toBe(false);
  });

  it('reads the active-EXERTION flow phrases as progress — the most engaged reply is moving the needle', () => {
    // R-273 reads the whole flow family as a snooze; the exertion subset
    // ("grinding", "cranking", "on a roll", "in the groove", "beast mode",
    // "plugging away") also REPORTS movement, so the snooze confirm meets it with
    // "love that you're moving." Each is still a snooze upstream AND reads as
    // progress here — the exact pairing that flows the movement copy end-to-end.
    for (const t of ['grinding', 'grinding away', 'cranking', 'cranking away', 'cranking through',
                     'plugging away', 'on a roll', 'in the groove', 'beast mode']) {
      expect(detectCheckinReply(t), t).toBe('snooze');
      expect(isProgressReply(t), t).toBe(true);
    }
  });

  it('keeps the pure focus-STATE flow phrases generic-warm (a snooze, but not "moving")', () => {
    // "in the zone" / "locked in" / "heads down" report a focused STATE, not
    // reported movement — still a warm snooze upstream, but they keep the generic
    // glad-you're-on-it copy, so isProgressReply stays false. A negated exertion
    // phrase is never progress either.
    for (const t of ['in the zone', 'zoned in', 'dialed in', 'locked in', 'heads down',
                     'in the weeds', 'deep in it', 'in the flow', 'flow state']) {
      expect(detectCheckinReply(t), t).toBe('snooze');
      expect(isProgressReply(t), t).toBe(false);
    }
    expect(isProgressReply('not grinding yet')).toBe(false);
    expect(isProgressReply('no roll going')).toBe(false);
  });
});

// ── snoozeConfirmCopy — meets reported progress by name, never a count ────────
describe('snoozeConfirmCopy — glad you’re on it; gladder when you’re moving', () => {
  it('acknowledges movement when progress is reported, on both personas', () => {
    const calm = snoozeConfirmCopy({ persona: 'calm', minutes: 15, progress: true });
    const hype = snoozeConfirmCopy({ persona: 'hype', minutes: 15, progress: true });
    expect(calm.toLowerCase()).toContain('moving');
    expect(hype.toLowerCase()).toContain('moving');
    // Still concrete about the return, still warm, and NEVER a count/scold.
    expect(calm).toContain('15 minutes');
    expect(hype).toContain('15 minutes');
    for (const s of [calm, hype]) {
      expect(s.toLowerCase()).not.toMatch(/\b(missed|behind|fail|should have|only|again)\b/);
      expect(s).not.toMatch(/\bAI\b/);
    }
  });

  it('keeps the generic glad-you’re-on-it copy for a plain hold (no progress)', () => {
    const calm = snoozeConfirmCopy({ persona: 'calm', minutes: 15 });
    const hype = snoozeConfirmCopy({ persona: 'hype', minutes: 15, progress: false });
    expect(calm.toLowerCase()).not.toContain('moving');
    expect(hype.toLowerCase()).not.toContain('moving');
    expect(calm).toContain('15 minutes');
    expect(hype).toContain('15 minutes');
  });
});

// ── rescheduleConfirmCopy — the IN-APP reschedule twin of smsRescheduledCopy ──
// A person who taps "Move it → when?" and answers with a new time AND reported
// movement in the same breath ("made good progress, tomorrow 9am") must be met by
// name on the app exactly as the SMS reschedule now is (R-263). Full channel
// parity: the two reschedule surfaces read reported work identically.
describe('rescheduleConfirmCopy — meets reported progress by name, in-app parity', () => {
  const when = '2026-07-06T19:00:00.000Z';
  for (const persona of ['calm', 'hype']) {
    it(`(${persona}) acknowledges movement when progress is reported, still names the time & protects the streak`, () => {
      const withProgress = rescheduleConfirmCopy({ persona, when, progress: true });
      const generic = rescheduleConfirmCopy({ persona, when, progress: false });
      // Movement reported alongside the new time is met by name — parity with SMS/snooze.
      expect(withProgress.toLowerCase()).toContain('moving');
      expect(generic.toLowerCase()).not.toContain('moving');
      // Still a reschedule: names the new time, keeps the streak/word safe, never scolds.
      for (const s of [withProgress, generic]) {
        expect(s.toLowerCase()).toMatch(/check back|locked in/);
        // The word/streak is safe by construction — calm says it as "your word's
        // still good", hype as "nothing broken". Either assures the chain holds.
        expect(s.toLowerCase()).toMatch(/word|streak|counts|good with me|nothing broken/);
        expect(s.toLowerCase()).not.toMatch(/\b(missed|behind|fail|should have)\b/);
        expect(s).not.toMatch(/\bAI\b/);
      }
    });
  }

  it('a reschedule reply that reports movement is classified reschedule AND reads as progress (the wiring source)', () => {
    // This is what feeds the in-app copy: when_text goes through the same detector
    // and isProgressReply the SMS channel uses, so app parity is exact, not parallel.
    for (const t of ['made good progress, tomorrow 9am', 'chipping away, move it to tomorrow', 'halfway there, push it to 3pm tomorrow']) {
      expect(detectCheckinReply(t), t).toBe('reschedule');
      expect(isProgressReply(t), t).toBe(true);
    }
    // A bare new time reports no movement → generic copy.
    expect(isProgressReply('tomorrow 9am')).toBe(false);
  });
});

// ── DESIGN LAW on the reply copy ─────────────────────────────
describe('copy law — SMS reply strings never shame, never "AI", never clinical', () => {
  const samples = [];
  for (const persona of ['ally', 'hype', 'unknown']) {
    for (const streak of [0, 1, 2, 30]) samples.push(smsKeptReplyCopy({ persona, streak }));
    samples.push(smsRescheduleReplyCopy({ persona }));
    samples.push(smsAmbiguousReplyCopy({ persona }));
    samples.push(smsStartHelpCopy({ persona }));
  }

  it('are all non-empty strings', () => {
    for (const s of samples) { expect(typeof s).toBe('string'); expect(s.trim().length).toBeGreaterThan(0); }
  });
  // One law, one scanner: every SMS reply string is swept through the canonical
  // `scanDesignLaw` (shame + clinical + "AI" branding + consumer-ADHD in a single
  // pass) instead of the hand-rolled lists this block used to carry — which had
  // drifted weaker than the frozen lexicon (no `slipping`, no working `again?!`,
  // no `unrespons`, only `behind again` where the canonical bans the bare `behind`).
  it('obey the one design LAW — no shame / clinical / "AI" / consumer-ADHD', () => {
    for (const s of samples) {
      const violations = scanDesignLaw(s);
      expect(violations, `${s} → ${violations.map((v) => v.kind).join(', ')}`).toEqual([]);
    }
  });
  it('the reschedule reply keeps the door open (a new time, streak safe)', () => {
    for (const persona of ['ally', 'hype']) {
      const s = smsRescheduleReplyCopy({ persona }).toLowerCase();
      expect(s).toMatch(/new time|fresh time|whenever|no problem|all good/);
      expect(s).toMatch(/streak|word|counts?|safe/);
    }
  });
});

// ── applyCheckinOutcome — the shared resolution core ─────────
// A minimal D1-shaped fake that records run() calls and answers first()/all()
// by SQL substring. Streak reads return `streak`; the recurring "is there a
// future pending row?" probe returns `existingPending`.
function makeDB({ streak = null, existingPending = null } = {}) {
  const runs = [];
  const db = {
    runs,
    async batch(stmts) { const out = []; for (const st of stmts) { const r = st && st.run ? await st.run() : null; out.push(r && r.meta ? r : { success: true, ...(r || {}), meta: { changes: 1 } }); } return out; },
    prepare(sql) {
      let params = [];
      const stmt = {
        bind(...a) { params = a; return stmt; },
        async first() {
          if (/FROM accountability_streaks/.test(sql)) return streak;
          if (/FROM commitment_checkins\s+WHERE commitment_id = \? AND status = 'pending'/.test(sql)) return existingPending;
          return null;
        },
        async all() { return { results: [] }; },
        async run() { runs.push({ sql, params }); return { success: true, meta: { changes: 1 } }; },
      };
      return stmt;
    },
  };
  return db;
}

const oneShot = { id: 'cm1', recurrence: 'none', timezone: 'UTC', local_time: null, channel: 'text', persona: 'ally' };
const daily = { id: 'cm2', recurrence: 'daily', timezone: 'America/New_York', local_time: '08:40', channel: 'text', persona: 'ally' };

describe('applyCheckinOutcome — resolves the check-in + moves the streak', () => {
  it('KEPT increments the streak and stamps the exact check-in row', async () => {
    const db = makeDB({ streak: { current_streak: 4, longest_streak: 4, total_kept: 4, last_kept_date: '2026-07-05' } });
    const r = await applyCheckinOutcome({ DB: db }, {
      userId: 'u1', checkin: { id: 'ci1', commitment_id: 'cm1' }, commitment: oneShot,
      outcome: 'kept', nowISO: '2026-07-06T14:00:00.000Z',
    });
    expect(r.streak.current_streak).toBe(5);
    // the specific check-in row was stamped kept
    const upd = db.runs.find((x) => /UPDATE commitment_checkins/.test(x.sql));
    expect(upd.params).toContain('ci1');
    expect(upd.params).toContain('kept');
    // one-shot commitment moved to terminal 'kept'
    const cUpd = db.runs.find((x) => /UPDATE commitments SET status/.test(x.sql));
    expect(cUpd.params).toContain('kept');
    // streak persisted
    expect(db.runs.some((x) => /INSERT INTO accountability_streaks/.test(x.sql))).toBe(true);
  });

  it('a grateful completion reply credits the kept-word streak end-to-end (never rescheduled)', async () => {
    // The real-world impact of the classifier fix, proven through resolution: the
    // reply "did it, didn't think I could" now classifies KEPT, so the streak
    // moves up — where before it read as a reschedule and the earned word was
    // silently denied.
    const outcome = detectCheckinReply("did it, didn't think I could");
    expect(outcome).toBe('kept');
    const db = makeDB({ streak: { current_streak: 4, longest_streak: 4, total_kept: 4, last_kept_date: '2026-07-05' } });
    const r = await applyCheckinOutcome({ DB: db }, {
      userId: 'u1', checkin: { id: 'ci1', commitment_id: 'cm1' }, commitment: oneShot,
      outcome, nowISO: '2026-07-06T14:00:00.000Z',
    });
    expect(r.streak.current_streak).toBe(5); // the word was kept, not denied
    const upd = db.runs.find((x) => /UPDATE commitment_checkins/.test(x.sql));
    expect(upd.params).toContain('kept');
  });

  it('RESCHEDULE protects the streak (never breaks the chain)', async () => {
    const db = makeDB({ streak: { current_streak: 6, longest_streak: 9, total_kept: 20, last_kept_date: '2026-07-05' } });
    const r = await applyCheckinOutcome({ DB: db }, {
      userId: 'u1', checkin: { id: 'ci1', commitment_id: 'cm1' }, commitment: oneShot, outcome: 'reschedule',
    });
    expect(r.streak.current_streak).toBe(6); // unchanged — the no-shame guarantee
    const cUpd = db.runs.find((x) => /UPDATE commitments SET status/.test(x.sql));
    expect(cUpd.params).toContain('rescheduled');
  });

  it('a recurring commitment stays active and re-queues its next occurrence', async () => {
    const db = makeDB({ streak: null, existingPending: null });
    const r = await applyCheckinOutcome({ DB: db }, {
      userId: 'u1', checkin: { id: 'ci9', commitment_id: 'cm2' }, commitment: daily,
      outcome: 'kept', nowISO: '2026-07-06T13:00:00.000Z',
    });
    expect(r.isRecurring).toBe(true);
    // commitment kept 'active' (a rhythm is never "done")
    const cUpd = db.runs.find((x) => /UPDATE commitments SET status/.test(x.sql));
    expect(cUpd.params).toContain('active');
    // next occurrence materialized
    expect(db.runs.some((x) => /INSERT INTO commitment_checkins/.test(x.sql))).toBe(true);
  });

  it('a recurring commitment does NOT double-queue if a future pending row exists', async () => {
    const db = makeDB({ existingPending: { id: 'future' } });
    await applyCheckinOutcome({ DB: db }, {
      userId: 'u1', checkin: { id: 'ci9', commitment_id: 'cm2' }, commitment: daily,
      outcome: 'kept', nowISO: '2026-07-06T13:00:00.000Z',
    });
    expect(db.runs.some((x) => /INSERT INTO commitment_checkins/.test(x.sql))).toBe(false);
  });
});

// ── the inbound webhook, end to end ──────────────────────────
function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

// A fuller fake DB for the webhook: resolves the user, the open check-in, and
// records run()s. `optedOut` controls whether a START re-grant "changes" a row.
function makeWebhookDB({ user = { id: 'u1' }, open = null, optedOut = false, streak = null, duplicate = false, retryFailed = false, failUserLookup = false } = {}) {
  const runs = [];
  const db = {
    runs,
    async batch(stmts) { const out = []; for (const st of stmts) { const r = st && st.run ? await st.run() : null; out.push(r && r.meta ? r : { success: true, ...(r || {}), meta: { changes: 1 } }); } return out; },
    prepare(sql) {
      let params = [];
      const stmt = {
        bind(...a) { params = a; return stmt; },
        async first() {
          // FBQ-12: the verified holder's text consent is granted in these fixtures.
          if (/FROM contact_consent(?:\s+c\s+INNER JOIN users u ON u\.id = c\.user_id)? WHERE (?:c\.)?user_id = \? AND (?:c\.)?channel = 'text' AND (?:c\.)?status = 'granted'/.test(sql)) return { ok: 1 };
          if (/FROM users WHERE phone/.test(sql)) {
            if (failUserLookup) throw new Error('transient D1 failure');
            return user;
          }
          if (/SELECT status FROM webhook_inbox/.test(sql)) {
            return duplicate ? { status: retryFailed ? 'failed' : 'completed' } : null;
          }
          if (/FROM commitment_checkins c\s+JOIN commitments m/.test(sql)) return open;
          if (/FROM accountability_streaks/.test(sql)) return streak;
          if (/FROM commitment_checkins\s+WHERE commitment_id = \? AND status = 'pending'/.test(sql)) return null;
          return null;
        },
        async all() { return { results: /UNION SELECT user_id FROM contact_consent/.test(sql) ? (typeof user !== 'undefined' ? (user ? [{ id: user.id }] : []) : [{ id: 'u1' }]) : [] }; },
        async run() {
          runs.push({ sql, params });
          if (/INSERT INTO webhook_inbox/.test(sql)) {
            return { success: true, meta: { changes: duplicate ? 0 : 1 } };
          }
          if (/event_id = \?\s+AND \(status = 'failed'/.test(sql)) {
            return { success: true, meta: { changes: retryFailed ? 1 : 0 } };
          }
          // START re-grant only "changes" a row when the user was opted out.
          if (/UPDATE contact_consent[\s\S]*status = 'revoked'/.test(sql)) {
            return { success: true, meta: { changes: optedOut ? 1 : 0 } };
          }
          return { success: true, meta: { changes: 1 } };
        },
      };
      return stmt;
    },
  };
  return db;
}

const TELNYX_ENV = {
  TELNYX_API_KEY: 'k', SMS_OUTBOUND_ENABLED: '1',
  TELNYX_FROM_NUMBER: '+15550001111',
  TELNYX_PUBLIC_KEY: 'test-public-key',
};
const openText = { checkin_id: 'ci1', commitment_id: 'cm1', recurrence: 'none', timezone: 'UTC', local_time: null, channel: 'text', persona: 'ally' };

function buildRouter(db, verifyInboundSignature = async () => true) {
  const router = Router();
  registerConsentRoutes(router, {
    getAuthToken: () => null,
    verifyToken: async () => null,
    jsonResponse,
    generateUUID,
    verifyInboundSignature,
  });
  return router;
}

function inbound(text, from = '+15551234567', eventId = 'evt-1') {
  return new Request('https://focusbro.net/api/webhooks/telnyx/inbound', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'telnyx-timestamp': '1785000000',
      'telnyx-signature-ed25519': 'test-signature',
    },
    body: JSON.stringify({ data: { id: eventId, event_type: 'message.received', payload: { from: { phone_number: from }, text } } }),
  });
}

describe('inbound webhook — a text check-in is a real two-way conversation', () => {
  afterEach(() => vi.restoreAllMocks());

  it('fails closed before processing when verification is unavailable or invalid', async () => {
    const db = makeWebhookDB({ open: openText });
    const verify = vi.fn(async () => true);
    const missingConfig = await buildRouter(db, verify).handle(inbound('STOP'), { DB: db });
    expect(missingConfig.status).toBe(503);
    expect(verify).not.toHaveBeenCalled();
    expect(db.runs).toEqual([]);

    const unsigned = new Request('https://focusbro.net/api/webhooks/telnyx/inbound', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"data":{}}',
    });
    const missingSignature = await buildRouter(db, verify).handle(unsigned, { ...TELNYX_ENV, DB: db });
    expect(missingSignature.status).toBe(401);
    expect(verify).not.toHaveBeenCalled();
    expect(db.runs).toEqual([]);

    const invalid = await buildRouter(db, async () => false).handle(inbound('STOP'), { ...TELNYX_ENV, DB: db });
    expect(invalid.status).toBe(401);
    expect(db.runs).toEqual([]);
  });

  it('durably accepts a signed event once and acknowledges a provider retry without side effects', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWebhookDB({ open: openText, duplicate: true });
    const response = await buildRouter(db).handle(inbound('done'), { ...TELNYX_ENV, DB: db });
    expect(await response.json()).toEqual({ ok: true, duplicate: true });
    expect(db.runs.some((x) => /INSERT INTO webhook_inbox/.test(x.sql))).toBe(true);
    expect(db.runs.some((x) => /UPDATE commitment_checkins/.test(x.sql))).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reclaims a failed event when Telnyx retries it', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWebhookDB({ open: openText, duplicate: true, retryFailed: true, streak: { current_streak: 1 } });
    const response = await buildRouter(db).handle(inbound('done', '+15551234567', 'evt-retry'), { ...TELNYX_ENV, DB: db });
    expect((await response.json()).action).toBe('checkin_kept');
    expect(db.runs.some((x) => /status = 'failed'/.test(x.sql) && x.params.includes('evt-retry'))).toBe(true);
  });

  it('"done" resolves the open check-in as KEPT and texts a warm confirmation', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWebhookDB({ open: openText, streak: { current_streak: 2, longest_streak: 2, total_kept: 2 } });
    const res = await buildRouter(db).handle(inbound('done'), { ...TELNYX_ENV, DB: db });
    const body = await res.json();
    expect(body.action).toBe('checkin_kept');
    expect(db.runs.some((x) => /UPDATE commitment_checkins/.test(x.sql) && x.params.includes('kept'))).toBe(true);
    expect(db.runs.some((x) => /UPDATE webhook_inbox SET status = 'completed'/.test(x.sql))).toBe(true);
    // a confirmation SMS went out
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.to).toBe('+15551234567');
    expect(sent.text.toLowerCase()).toMatch(/did the thing|you did/);
  });

  it('marks a transient processing failure and returns 5xx for Telnyx retry', async () => {
    const db = makeWebhookDB({ open: openText, failUserLookup: true });
    const response = await buildRouter(db).handle(inbound('done', '+15551234567', 'evt-failed'), { ...TELNYX_ENV, DB: db });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'webhook processing failed' });
    expect(db.runs.some((x) => /SET status = 'failed'/.test(x.sql) && x.params.includes('evt-failed'))).toBe(true);
  });

  it('"later" ASKS when — right over text, holding the check-in for the answer (never punts to the app)', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWebhookDB({ open: openText });
    const res = await buildRouter(db).handle(inbound('later'), { ...TELNYX_ENV, DB: db });
    expect((await res.json()).action).toBe('reschedule_ask_when');
    // the check-in is parked awaiting a time — NOT resolved, NOT a miss, streak untouched
    expect(db.runs.some((x) => /UPDATE commitment_checkins SET status = 'awaiting_time'/.test(x.sql))).toBe(true);
    expect(db.runs.some((x) => /UPDATE commitments SET status/.test(x.sql))).toBe(false);
    // and the bro asks "when do you want to try again?" on the channel that reached them
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.text.toLowerCase()).toMatch(/when do you want to try again/);
    expect(sent.text.toLowerCase()).not.toMatch(/in the app/);
  });

  it('"help me start" gives one tiny move and checks back in two minutes', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWebhookDB({ open: openText });
    const before = Date.now();
    const res = await buildRouter(db).handle(inbound('help me start'), { ...TELNYX_ENV, DB: db });
    const body = await res.json();

    expect(body.action).toBe('start_help');
    expect(new Date(body.scheduled_for).getTime()).toBeGreaterThanOrEqual(
      before + START_HELP_MIN * 60000,
    );
    const update = db.runs.find((x) =>
      /SET status = 'pending', scheduled_for/.test(x.sql) && x.params.includes('ci1'));
    expect(update).toBeTruthy();
    expect(db.runs.some((x) => x.params.includes('checkin_start_help'))).toBe(true);
    expect(db.runs.some((x) => /UPDATE commitments SET status/.test(x.sql))).toBe(false);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.text.toLowerCase()).toMatch(/first tiny move|two minutes/);
    expect(sent.text).toMatch(/STARTED/);
  });

  it('bare HELP remains the carrier information response', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWebhookDB({ open: openText });
    const res = await buildRouter(db).handle(inbound('HELP'), { ...TELNYX_ENV, DB: db });
    expect((await res.json()).action).toBe('help');
    expect(db.runs.some((x) => /UPDATE commitment_checkins/.test(x.sql))).toBe(false);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.text).toMatch(/STOP/);
  });

  // ── Answering the FRESH nudge directly with a time (R-264) ──
  // A person's most natural reschedule is to answer "Ready?" with a new time, not
  // the literal word LATER. Before R-264 that reply was stranded on the fresh
  // path: a clock/weekday/date detectCheckinReply can't classify hit the "I
  // didn't catch that" copy, and even "tomorrow 9am" cost a redundant "when?"
  // round-trip. These lock the one-step reschedule — same read-back, streak safe.
  it('a bare TIME reply to a fresh nudge ("3pm") reschedules in one step — no "when?" round-trip, no "I didn\'t catch that"', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWebhookDB({ open: openText });
    const res = await buildRouter(db).handle(inbound('3pm'), { ...TELNYX_ENV, DB: db });
    const body = await res.json();
    expect(body.action).toBe('rescheduled');
    expect(typeof body.scheduled_for).toBe('string');
    // re-pended directly at the chosen time — never parked awaiting_time, never ambiguous
    expect(db.runs.some((x) => /UPDATE commitment_checkins\s+SET status = 'pending', scheduled_for/.test(x.sql))).toBe(true);
    expect(db.runs.some((x) => /awaiting_time/.test(x.sql))).toBe(false);
    expect(db.runs.some((x) => x.params.includes('commitment_reschedule'))).toBe(true);
    expect(db.runs.some((x) => x.params.includes('checkin_responded'))).toBe(true);
    // streak is NEVER touched — a reschedule protects the chain by construction
    expect(db.runs.some((x) => /INSERT INTO accountability_streaks|UPDATE commitments SET status/.test(x.sql))).toBe(false);
    // the warm read-back confirmation went out (not the "I didn't catch that" copy)
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    // smsRescheduledCopy rotates per occurrence; assert the invariant every
    // variant carries (word/streak safe — a reschedule protects the chain),
    // which the "I didn't catch that" copy never does.
    expect(sent.text.toLowerCase()).toMatch(/word still counts/);
    expect(sent.text.toLowerCase()).not.toMatch(/did you|reply done|pick a new time/);
  });

  it('a weekday reply to a fresh nudge ("Saturday") reschedules directly', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWebhookDB({ open: openText });
    const res = await buildRouter(db).handle(inbound('Saturday'), { ...TELNYX_ENV, DB: db });
    const body = await res.json();
    expect(body.action).toBe('rescheduled');
    expect(typeof body.scheduled_for).toBe('string');
    expect(db.runs.some((x) => /UPDATE commitment_checkins\s+SET status = 'pending', scheduled_for/.test(x.sql))).toBe(true);
  });

  it('"tomorrow 9am" on a fresh nudge lands directly instead of a redundant "when tomorrow?"', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWebhookDB({ open: openText });
    const res = await buildRouter(db).handle(inbound('tomorrow 9am'), { ...TELNYX_ENV, DB: db });
    const body = await res.json();
    expect(body.action).toBe('rescheduled');
    // one step: rescheduled, NOT parked awaiting a further "when?" answer
    expect(db.runs.some((x) => /awaiting_time/.test(x.sql))).toBe(false);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.text.toLowerCase()).not.toMatch(/when do you want to try again/);
  });

  it('"on it!" on a fresh nudge SNOOZES — re-pends this check-in a few minutes out, streak untouched, warm reply', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWebhookDB({ open: openText });
    const res = await buildRouter(db).handle(inbound('on it!'), { ...TELNYX_ENV, DB: db });
    const body = await res.json();
    expect(body.action).toBe('snoozed');
    expect(typeof body.scheduled_for).toBe('string');
    // the check-in was re-pended (mid-task, not resolved) — never parked awaiting_time
    expect(db.runs.some((x) => /UPDATE commitment_checkins\s+SET status = 'pending', scheduled_for/.test(x.sql))).toBe(true);
    expect(db.runs.some((x) => /awaiting_time/.test(x.sql))).toBe(false);
    // a snooze is NOT a resolution and NOT a miss — the streak/commitment are never touched
    expect(db.runs.some((x) => /INSERT INTO accountability_streaks|UPDATE commitments SET status/.test(x.sql))).toBe(false);
    expect(db.runs.some((x) => /UPDATE commitment_checkins/.test(x.sql) && x.params.includes('kept'))).toBe(false);
    // ...but it IS counted — the "I'm on it" third answer records commitment_snooze
    // on the SMS moat, parity with the in-app and /snooze surfaces.
    const snoozeEvt = db.runs.find((x) => x.params.includes('commitment_snooze'));
    expect(snoozeEvt, 'the SMS snooze records a commitment_snooze').toBeTruthy();
    expect(JSON.parse(snoozeEvt.params[2])).toMatchObject({ commitment_id: 'cm1', is_recurring: false, channel: 'text' });
    // the warm "you got it, I'll swing back" copy went out — never "reply DONE or LATER"
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.text.toLowerCase()).toMatch(/check back|swing back/);
    expect(sent.text.toLowerCase()).not.toMatch(/reply done|did you|when do you want to try again/);
  });

  it('"on it, give me 45 min" SNOOZES for the length they named — not a fixed default', async () => {
    // The engaged person who names their own interval is heard: the bro checks
    // back in 45, not 15. Still a snooze — streak untouched, never a resolution.
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWebhookDB({ open: openText });
    const before = Date.now();
    const res = await buildRouter(db).handle(inbound('on it, give me 45 min'), { ...TELNYX_ENV, DB: db });
    const body = await res.json();
    expect(body.action).toBe('snoozed');
    // re-pended ~45 min out (well past the 15-min default), never a resolution/miss
    expect(new Date(body.scheduled_for).getTime()).toBeGreaterThanOrEqual(before + 44 * 60000);
    expect(db.runs.some((x) => /UPDATE commitment_checkins\s+SET status = 'pending', scheduled_for/.test(x.sql))).toBe(true);
    expect(db.runs.some((x) => /INSERT INTO accountability_streaks|UPDATE commitments SET status/.test(x.sql))).toBe(false);
    // and the confirmation names the length THEY chose
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.text).toContain('45 minutes');
  });

  it('"on it, check back at 3pm" honors the NAMED return time — a reschedule to 3pm, not a silent 15-min default snooze', async () => {
    // The trap: an engaged reply that also names a concrete return TIME classifies
    // as SNOOZE ("on it"), but a clock time is a reschedule TARGET, not a bounded
    // hold — parseSnoozeMinutes returns null for it by construction. The old path
    // then fell to the ~15-min default and re-nudged at :15, on top of someone who
    // is actively working and told us exactly when to come back (the design-LAW
    // nag). Now a named clock/date target with NO stated duration is routed to the
    // direct-time reschedule branch, which honors that exact time. A bare "on it"
    // and a DURATION ("give me 45 min") are still true snoozes (tests above).
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWebhookDB({ open: openText });
    const res = await buildRouter(db).handle(inbound('on it, check back at 3pm'), { ...TELNYX_ENV, DB: db });
    const body = await res.json();
    // routed to the reschedule branch, NOT the default-snooze branch
    expect(body.action).toBe('rescheduled');
    expect(typeof body.scheduled_for).toBe('string');
    // re-pended directly at the chosen time — never parked awaiting_time
    expect(db.runs.some((x) => /UPDATE commitment_checkins\s+SET status = 'pending', scheduled_for/.test(x.sql))).toBe(true);
    expect(db.runs.some((x) => /awaiting_time/.test(x.sql))).toBe(false);
    // the named 3pm was actually honored — the scheduled time lands on the 15:00 UTC
    // clock target (today or, if already past, tomorrow — never-past), which a
    // ~15-min-from-now default snooze would essentially never do
    expect(new Date(body.scheduled_for).getUTCHours()).toBe(15);
    expect(new Date(body.scheduled_for).getUTCMinutes()).toBe(0);
    // recorded as a RESCHEDULE, never a snooze — the person deferred to a set time
    expect(db.runs.some((x) => x.params.includes('commitment_reschedule'))).toBe(true);
    expect(db.runs.some((x) => x.params.includes('commitment_snooze'))).toBe(false);
    // streak is NEVER touched — a reschedule protects the chain by construction
    expect(db.runs.some((x) => /INSERT INTO accountability_streaks|UPDATE commitments SET status/.test(x.sql))).toBe(false);
    // the warm reschedule read-back went out — the invariant every rotated variant
    // carries — not the default-snooze copy and not "I didn't catch that"
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.text.toLowerCase()).toMatch(/word still counts/);
    expect(sent.text.toLowerCase()).not.toMatch(/did you|reply done|when do you want to try again/);
  });

  it('"on it, check back in an hour" while awaiting a time SNOOZES for the stated hour', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const awaiting = { ...openText, checkin_status: 'awaiting_time' };
    const db = makeWebhookDB({ open: awaiting });
    const before = Date.now();
    const res = await buildRouter(db).handle(inbound('actually on it, check back in an hour'), { ...TELNYX_ENV, DB: db });
    const body = await res.json();
    expect(body.action).toBe('snoozed');
    expect(new Date(body.scheduled_for).getTime()).toBeGreaterThanOrEqual(before + 59 * 60000);
    expect(db.runs.some((x) => /INSERT INTO accountability_streaks|UPDATE commitments SET status/.test(x.sql))).toBe(false);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.text).toContain('60 minutes');
  });

  it('a bare "give me 20" (no marker word) SNOOZES for 20 — not misread as 8 pm', async () => {
    // The best-case user answers with the length ALONE — no "on it"/"still
    // working". Before this, the classifier left it null and the flow handed
    // "give me 20" to the time parser, which read it as 20:00 (8 pm) and moved the
    // whole commitment there — a quiet "he didn't get me" from the most engaged
    // reply on the live moat. Now the stated length reads as the warm snooze.
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWebhookDB({ open: openText });
    const before = Date.now();
    const res = await buildRouter(db).handle(inbound('give me 20'), { ...TELNYX_ENV, DB: db });
    const body = await res.json();
    expect(body.action).toBe('snoozed');
    // re-pended ~20 min out — NOT hours away at a misread clock time
    const at = new Date(body.scheduled_for).getTime();
    expect(at).toBeGreaterThanOrEqual(before + 19 * 60000);
    expect(at).toBeLessThan(before + 22 * 60000);
    // a snooze is not a resolution and not a miss — streak/commitment untouched
    expect(db.runs.some((x) => /INSERT INTO accountability_streaks|UPDATE commitments SET status/.test(x.sql))).toBe(false);
    expect(db.runs.some((x) => x.params.includes('commitment_reschedule'))).toBe(false);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.text).toContain('20 minutes');
    expect(sent.text.toLowerCase()).not.toMatch(/reply done|couldn't read/);
  });

  it('a bare "half an hour" while awaiting a time SNOOZES for 30 — never the cold re-ask', async () => {
    // A stated length answering "when?", with no marker word, used to fail the
    // time parse and get "I couldn't read that time." Now it reads as a 30-min hold.
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const awaiting = { ...openText, checkin_status: 'awaiting_time' };
    const db = makeWebhookDB({ open: awaiting });
    const before = Date.now();
    const res = await buildRouter(db).handle(inbound('half an hour'), { ...TELNYX_ENV, DB: db });
    const body = await res.json();
    expect(body.action).toBe('snoozed');
    const at = new Date(body.scheduled_for).getTime();
    expect(at).toBeGreaterThanOrEqual(before + 29 * 60000);
    expect(at).toBeLessThan(before + 32 * 60000);
    expect(db.runs.some((x) => /INSERT INTO accountability_streaks|UPDATE commitments SET status/.test(x.sql))).toBe(false);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.text).toContain('30 minutes');
    expect(sent.text.toLowerCase()).not.toMatch(/try something like|couldn't read/);
  });

  it('a bare "hang tight" on a fresh nudge SNOOZES — the "hold on" family is heard, never the cold ask', async () => {
    // "hang tight" / "bear with me" / "brb" / "a bit longer" are the actively-
    // doing-it third answer said as a plea for room. With no marker word they used
    // to fall through to the cold "I didn't catch that, reply DONE or LATER" on the
    // exact two-way channel that is the live moat. Now they read as the warm snooze.
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWebhookDB({ open: openText });
    const res = await buildRouter(db).handle(inbound('hang tight'), { ...TELNYX_ENV, DB: db });
    const body = await res.json();
    expect(body.action).toBe('snoozed');
    // re-pended (not resolved), never parked awaiting_time, streak/commitment untouched
    expect(db.runs.some((x) => /UPDATE commitment_checkins\s+SET status = 'pending', scheduled_for/.test(x.sql))).toBe(true);
    expect(db.runs.some((x) => /awaiting_time/.test(x.sql))).toBe(false);
    expect(db.runs.some((x) => /INSERT INTO accountability_streaks|UPDATE commitments SET status/.test(x.sql))).toBe(false);
    // a plain hold has no stated length → the default interval, warm copy
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.text).toContain(`${SNOOZE_DEFAULT_MIN} minutes`);
    expect(sent.text.toLowerCase()).toMatch(/check back|swing back/);
    expect(sent.text.toLowerCase()).not.toMatch(/reply done|didn't catch|couldn't read/);
  });

  it('a bare "bear with me" while awaiting a time SNOOZES — never the cold "couldn\'t read that time"', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const awaiting = { ...openText, checkin_status: 'awaiting_time' };
    const db = makeWebhookDB({ open: awaiting });
    const res = await buildRouter(db).handle(inbound('bear with me'), { ...TELNYX_ENV, DB: db });
    const body = await res.json();
    expect(body.action).toBe('snoozed');
    expect(db.runs.some((x) => /INSERT INTO accountability_streaks|UPDATE commitments SET status/.test(x.sql))).toBe(false);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.text).toContain(`${SNOOZE_DEFAULT_MIN} minutes`);
    expect(sent.text.toLowerCase()).not.toMatch(/couldn't read|try something like/);
  });

  it('a bare "in the zone" on a fresh nudge SNOOZES — flow-state slang is heard, never the cold ask', async () => {
    // The MOST engaged reply — the head-down user texting "in the zone" / "locked
    // in" / "grinding" — carries no marker word, number, or done/later word, so it
    // used to fall through to the cold "I didn't catch that, reply DONE or LATER"
    // on the exact two-way channel that is the live moat. Now it reads as the warm
    // snooze at the default interval.
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWebhookDB({ open: openText });
    const res = await buildRouter(db).handle(inbound('in the zone'), { ...TELNYX_ENV, DB: db });
    const body = await res.json();
    expect(body.action).toBe('snoozed');
    // re-pended (not resolved), never parked awaiting_time, streak/commitment untouched
    expect(db.runs.some((x) => /UPDATE commitment_checkins\s+SET status = 'pending', scheduled_for/.test(x.sql))).toBe(true);
    expect(db.runs.some((x) => /awaiting_time/.test(x.sql))).toBe(false);
    expect(db.runs.some((x) => /INSERT INTO accountability_streaks|UPDATE commitments SET status/.test(x.sql))).toBe(false);
    // no length stated → the default interval, warm copy
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.text).toContain(`${SNOOZE_DEFAULT_MIN} minutes`);
    expect(sent.text.toLowerCase()).toMatch(/check back|swing back/);
    expect(sent.text.toLowerCase()).not.toMatch(/reply done|didn't catch|couldn't read/);
  });

  it('a bare "locked in" while awaiting a time SNOOZES — never the cold "couldn\'t read that time"', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const awaiting = { ...openText, checkin_status: 'awaiting_time' };
    const db = makeWebhookDB({ open: awaiting });
    const res = await buildRouter(db).handle(inbound('locked in'), { ...TELNYX_ENV, DB: db });
    const body = await res.json();
    expect(body.action).toBe('snoozed');
    expect(db.runs.some((x) => /INSERT INTO accountability_streaks|UPDATE commitments SET status/.test(x.sql))).toBe(false);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.text).toContain(`${SNOOZE_DEFAULT_MIN} minutes`);
    expect(sent.text.toLowerCase()).not.toMatch(/couldn't read|try something like/);
  });

  it('regression: a bare "in 20 minutes" while awaiting is still a RESCHEDULE — the time parser keeps it', async () => {
    // The new bare-length snooze must not steal an "in ..." target. "in 20
    // minutes" names a time, so it stays a reschedule (commitment_reschedule
    // recorded), exactly as before.
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const awaiting = { ...openText, checkin_status: 'awaiting_time' };
    const db = makeWebhookDB({ open: awaiting });
    const res = await buildRouter(db).handle(inbound('in 20 minutes'), { ...TELNYX_ENV, DB: db });
    const body = await res.json();
    expect(body.action).toBe('rescheduled');
    expect(db.runs.some((x) => x.params.includes('commitment_reschedule'))).toBe(true);
  });

  it('regression: a snooze with no stated length ("on it!") still uses the default', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWebhookDB({ open: openText });
    const res = await buildRouter(db).handle(inbound('on it!'), { ...TELNYX_ENV, DB: db });
    expect((await res.json()).action).toBe('snoozed');
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.text).toContain(`${SNOOZE_DEFAULT_MIN} minutes`);
  });

  it('regression: bare "later" (no time) STILL asks when — the direct path only fires on a real time', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWebhookDB({ open: openText });
    const res = await buildRouter(db).handle(inbound('later'), { ...TELNYX_ENV, DB: db });
    expect((await res.json()).action).toBe('reschedule_ask_when');
    expect(db.runs.some((x) => /UPDATE commitment_checkins SET status = 'awaiting_time'/.test(x.sql))).toBe(true);
    // no direct re-pend happened
    expect(db.runs.some((x) => /SET status = 'pending', scheduled_for/.test(x.sql))).toBe(false);
  });

  it('regression: a truly unreadable fresh reply ("who is this?") STILL leaves it open (never a miss)', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWebhookDB({ open: openText });
    const res = await buildRouter(db).handle(inbound('who is this?'), { ...TELNYX_ENV, DB: db });
    expect((await res.json()).action).toBe('checkin_unclear');
    expect(db.runs.some((x) => /UPDATE commitment_checkins/.test(x.sql))).toBe(false);
  });

  it('a time reply while awaiting → re-arms THIS check-in for that time (streak safe, no app)', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const awaiting = { ...openText, checkin_status: 'awaiting_time', timezone: 'America/New_York', local_time: '08:40' };
    const db = makeWebhookDB({ open: awaiting });
    const res = await buildRouter(db).handle(inbound('in 1 hour'), { ...TELNYX_ENV, DB: db });
    const body = await res.json();
    expect(body.action).toBe('rescheduled');
    expect(typeof body.scheduled_for).toBe('string');
    // the check-in was re-pended (not resolved, streak never read/written)
    expect(db.runs.some((x) => /UPDATE commitment_checkins\s+SET status = 'pending', scheduled_for/.test(x.sql))).toBe(true);
    expect(db.runs.some((x) => /INSERT INTO accountability_streaks|UPDATE commitments SET status/.test(x.sql))).toBe(false);
    expect(db.runs.some((x) => x.params.includes('commitment_reschedule'))).toBe(true);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    // smsRescheduledCopy rotates per occurrence; assert the word/streak-safe
    // invariant every variant carries (a reschedule protects the chain).
    expect(sent.text.toLowerCase()).toMatch(/word still counts/);
  });

  it('a late "done" while awaiting a time is still honored as KEPT', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));
    const awaiting = { ...openText, checkin_status: 'awaiting_time' };
    const db = makeWebhookDB({ open: awaiting, streak: { current_streak: 1, longest_streak: 1, total_kept: 1 } });
    const res = await buildRouter(db).handle(inbound('actually done'), { ...TELNYX_ENV, DB: db });
    expect((await res.json()).action).toBe('checkin_kept');
    expect(db.runs.some((x) => /UPDATE commitment_checkins/.test(x.sql) && x.params.includes('kept'))).toBe(true);
  });

  it('"on it" while awaiting a time SNOOZES — re-pends a few minutes out, never "I couldn\'t read that time", streak safe', async () => {
    // The engaged person who answered "when?" with "actually I'm on it, gimme a
    // few" is the best-case user mid-task, not a reschedule. The fresh nudge
    // already reads this as a snooze; before this fix the awaiting_time path
    // parsed it as a time, failed, and replied with the cold "try something
    // like…" — the coldest answer to the most engaged reply on the live moat.
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const awaiting = { ...openText, checkin_status: 'awaiting_time' };
    const db = makeWebhookDB({ open: awaiting });
    const res = await buildRouter(db).handle(inbound('actually on it, gimme a few'), { ...TELNYX_ENV, DB: db });
    const body = await res.json();
    expect(body.action).toBe('snoozed');
    expect(typeof body.scheduled_for).toBe('string');
    // re-pended a few minutes out (mid-task, not resolved) — never re-asked
    expect(db.runs.some((x) => /UPDATE commitment_checkins\s+SET status = 'pending', scheduled_for/.test(x.sql))).toBe(true);
    // a snooze is NOT a resolution and NOT a miss — streak/commitment never touched
    expect(db.runs.some((x) => /INSERT INTO accountability_streaks|UPDATE commitments SET status/.test(x.sql))).toBe(false);
    expect(db.runs.some((x) => /UPDATE commitment_checkins/.test(x.sql) && x.params.includes('kept'))).toBe(false);
    // the warm "you got it, I'll swing back" copy — never the "I couldn't read that time" copy
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.text.toLowerCase()).toMatch(/check back|swing back|on it/);
    expect(sent.text.toLowerCase()).not.toMatch(/try something like|reply done/);
  });

  it('regression: a plain "later" while awaiting is NOT a snooze — it re-asks for a time (never a wrong snooze)', async () => {
    // detectCheckinReply runs RESCHEDULE before SNOOZE, so a reschedule word
    // answering "when?" must fall through to the warm re-ask, not the snooze.
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const awaiting = { ...openText, checkin_status: 'awaiting_time' };
    const db = makeWebhookDB({ open: awaiting });
    const res = await buildRouter(db).handle(inbound('later'), { ...TELNYX_ENV, DB: db });
    expect((await res.json()).action).toBe('reschedule_when_unclear');
    // no snooze re-pend happened; the check-in stays awaiting a real time
    expect(db.runs.some((x) => /SET status = 'pending', scheduled_for/.test(x.sql))).toBe(false);
  });

  it('FBQ-18: an unsupported unit while awaiting ("in 2 months") re-asks warmly, nothing re-pended', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const awaiting = { ...openText, checkin_status: 'awaiting_time' };
    const db = makeWebhookDB({ open: awaiting });
    const res = await buildRouter(db).handle(inbound('in 2 months'), { ...TELNYX_ENV, DB: db });
    expect((await res.json()).action).toBe('reschedule_when_unclear');
    expect(db.runs.some((x) => /UPDATE commitment_checkins/.test(x.sql))).toBe(false);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.text.toLowerCase()).toMatch(/try something like/);
  });

  it('an unreadable time while awaiting → re-asks warmly, still no miss', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const awaiting = { ...openText, checkin_status: 'awaiting_time' };
    const db = makeWebhookDB({ open: awaiting });
    const res = await buildRouter(db).handle(inbound('ummm idk'), { ...TELNYX_ENV, DB: db });
    expect((await res.json()).action).toBe('reschedule_when_unclear');
    // nothing resolved; the check-in stays awaiting
    expect(db.runs.some((x) => /UPDATE commitment_checkins/.test(x.sql))).toBe(false);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.text.toLowerCase()).toMatch(/try something like/);
  });

  it('a bare "yes" from a NOT-opted-out user answers the check-in (not a re-subscribe)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));
    const db = makeWebhookDB({ open: openText, optedOut: false, streak: null });
    const res = await buildRouter(db).handle(inbound('yes'), { ...TELNYX_ENV, DB: db });
    expect((await res.json()).action).toBe('checkin_kept');
  });

  it('STOP still wins — it opts out and never touches a check-in', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));
    const db = makeWebhookDB({ open: openText });
    const res = await buildRouter(db).handle(inbound('STOP'), { ...TELNYX_ENV, DB: db });
    expect((await res.json()).action).toBe('opted_out');
    expect(db.runs.some((x) => /UPDATE commitment_checkins/.test(x.sql))).toBe(false);
  });

  it('an unreadable reply leaves the check-in OPEN and asks warmly (never a miss)', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWebhookDB({ open: openText });
    const res = await buildRouter(db).handle(inbound('who is this?'), { ...TELNYX_ENV, DB: db });
    expect((await res.json()).action).toBe('checkin_unclear');
    // no resolution was written
    expect(db.runs.some((x) => /UPDATE commitment_checkins/.test(x.sql))).toBe(false);
    // but a gentle clarifying nudge was sent
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.text.toLowerCase()).toMatch(/done|later/);
  });

  it('a reply with no open check-in is acknowledged silently (never text unprompted)', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWebhookDB({ open: null });
    const res = await buildRouter(db).handle(inbound('done'), { ...TELNYX_ENV, DB: db });
    expect((await res.json()).action).toBe('no_open_checkin');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ── parseWhenReply — read a "when do you want to try again?" answer ──
describe('parseWhenReply — natural-language time, DST-correct, never guesses a miss', () => {
  const NOW = '2026-07-06T15:00:00.000Z'; // UTC anchor for the simple cases

  it('reads relative "in ..." forms', () => {
    expect(parseWhenReply('in 30 min', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T15:30:00.000Z');
    expect(parseWhenReply('in 2 hours', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T17:00:00.000Z');
    expect(parseWhenReply('in an hour', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T16:00:00.000Z');
    expect(parseWhenReply('in half an hour', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T15:30:00.000Z');
    expect(parseWhenReply('in 20', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T15:20:00.000Z');
  });

  it('reads relative "in N days / weeks" forms, not as N minutes', () => {
    // Regression: "in 2 days" used to land 2 *minutes* out (no unit → numeric
    // branch), the bro arriving seconds later instead of in two days — a nag.
    expect(parseWhenReply('in 2 days', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T15:00:00.000Z');
    expect(parseWhenReply('in 1 day', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T15:00:00.000Z');
    expect(parseWhenReply('in 3d', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-09T15:00:00.000Z');
    expect(parseWhenReply('in a day', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T15:00:00.000Z');
    expect(parseWhenReply('in a week', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-13T15:00:00.000Z');
    expect(parseWhenReply('in 1 week', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-13T15:00:00.000Z');
    // Two weeks is exactly the 14-day reschedule horizon — still in range.
    expect(parseWhenReply('in 2 weeks', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-20T15:00:00.000Z');
    // Past the horizon → unreadable, falls through to the warm "when again?" ask.
    expect(parseWhenReply('in 3 weeks', { nowISO: NOW, timezone: 'UTC' })).toBeNull();
    expect(parseWhenReply('in 30 days', { nowISO: NOW, timezone: 'UTC' })).toBeNull();
    // Minutes/hours unchanged; a bare number still reads as minutes.
    expect(parseWhenReply('in 45 minutes', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T15:45:00.000Z');
    expect(parseWhenReply('in 5', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T15:05:00.000Z');
  });

  it('reads casual word-quantities "in a couple / a few <unit>" (couple=2, few=3), never as a nag', () => {
    // Regression: "in a couple hours" / "in a few days" — among the most natural
    // ways this audience defers a task ("gimme a couple hours") — used to fall to
    // the cold "I couldn't read that time" re-ask, a quiet "he didn't get me" on
    // the two-way text moat. Now shared with the create-flow parser's couple=2 /
    // few=3 vocabulary.
    expect(parseWhenReply('in a couple hours', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T17:00:00.000Z');
    expect(parseWhenReply('in a couple of hours', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T17:00:00.000Z');
    expect(parseWhenReply('in a few hours', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T18:00:00.000Z');
    expect(parseWhenReply('in a couple minutes', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T15:02:00.000Z');
    expect(parseWhenReply('in a few min', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T15:03:00.000Z');
    expect(parseWhenReply('in a couple days', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T15:00:00.000Z');
    expect(parseWhenReply('in a few days', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-09T15:00:00.000Z');
    // "a couple weeks" = 2 weeks = exactly the 14-day horizon → still in range.
    expect(parseWhenReply('in a couple weeks', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-20T15:00:00.000Z');
    // The optional "a/an" — "in couple hours" reads the same.
    expect(parseWhenReply('in couple hours', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T17:00:00.000Z');
    // Past the horizon → unreadable, falls to the warm re-ask (mirrors "in 3 weeks").
    expect(parseWhenReply('in a few weeks', { nowISO: NOW, timezone: 'UTC' })).toBeNull();
    // A unit is REQUIRED: a bare "in a couple" carries no concrete length, so it
    // must NOT fire ~2 minutes out (a nag) — it stays a warm re-ask.
    expect(parseWhenReply('in a couple', { nowISO: NOW, timezone: 'UTC' })).toBeNull();
    expect(parseWhenReply('in a few', { nowISO: NOW, timezone: 'UTC' })).toBeNull();
  });

  it('reads the texting spellings of "tonight" ("tonite"/"2nite"/"tnite") — the SMS moat gets shorthand', () => {
    // Regression: the tomorrow matcher already read "tmrw"/"tmr", but tonight read
    // only its full spelling — so "2nite"/"tonite", among the most common ways this
    // texting-native audience defers to later today, fell to the cold "I couldn't
    // read that time" re-ask on the two-way text channel that is the moat while
    // voice is gated. Same 20:00 anchor as "tonight".
    expect(parseWhenReply('tonite', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T20:00:00.000Z');
    expect(parseWhenReply('2nite', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T20:00:00.000Z');
    expect(parseWhenReply('tnite', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T20:00:00.000Z');
    // Casual framings a person actually texts, and case-insensitive.
    expect(parseWhenReply('lets do it 2nite', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T20:00:00.000Z');
    expect(parseWhenReply('2NITE', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T20:00:00.000Z');
    // "2nite" carries no clock — the "2" must NOT be read as 2 o'clock (there is no
    // word boundary before "nite"), so it lands at tonight's 20:00, not 02:00.
    expect(parseWhenReply('2nite', { nowISO: NOW, timezone: 'UTC' })).not.toBe('2026-07-07T02:00:00.000Z');
    // Never-past, exactly like "tonight": once 20:00 has passed it rolls to tomorrow
    // night rather than returning a past instant or a null.
    const LATE = '2026-07-06T21:00:00.000Z';
    expect(parseWhenReply('tonite', { nowISO: LATE, timezone: 'UTC' })).toBe('2026-07-07T20:00:00.000Z');
    // Regression guard: the full spelling is unchanged.
    expect(parseWhenReply('tonight', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T20:00:00.000Z');
  });

  it('reads a BARE relative duration ("2 hours", "an hour", "a couple days") as now+duration, not a misread clock', () => {
    // Regression (defect): a person answering "when?" — or giving a first word,
    // which resolves through this same parser (R-226) — routinely drops the "in":
    // "couple hours", "an hour", "2 days". Before this, such a reply didn't fall
    // to the honest re-ask — the clock branch read the COUNT as a wall-clock hour
    // and SILENTLY DROPPED the unit: "2 hours" landed at 02:00 (2 AM), "20 min" at
    // 20:00, "2 days" at 02:00. A WRONG time — the bro showing up at 2 AM when you
    // said "two hours" — is the worst outcome on the two-way text moat, strictly
    // worse than the warm re-ask. A bare duration now reads IDENTICALLY to its
    // "in …" form.
    expect(parseWhenReply('an hour', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T16:00:00.000Z');
    expect(parseWhenReply('2 hours', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T17:00:00.000Z');
    expect(parseWhenReply('3 hrs', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T18:00:00.000Z');
    expect(parseWhenReply('20 minutes', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T15:20:00.000Z');
    expect(parseWhenReply('20 min', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T15:20:00.000Z');
    expect(parseWhenReply('half an hour', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T15:30:00.000Z');
    expect(parseWhenReply('an hour or so', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T16:00:00.000Z');
    // day / week units — these are the ones the SMS snooze net does NOT own
    // (detectCheckinReply never classifies "days"/"weeks" as a hold), so they
    // reach this parser in EVERY path and used to misread the count as a clock.
    expect(parseWhenReply('2 days', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T15:00:00.000Z');
    expect(parseWhenReply('a day', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T15:00:00.000Z');
    expect(parseWhenReply('a week', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-13T15:00:00.000Z');
    // couple=2 / few=3 word-quantities in the bare form too.
    expect(parseWhenReply('couple hours', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T17:00:00.000Z');
    expect(parseWhenReply('a couple hours', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T17:00:00.000Z');
    expect(parseWhenReply('a couple of days', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T15:00:00.000Z');
    expect(parseWhenReply('few days', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-09T15:00:00.000Z');
    // Two weeks is exactly the 14-day reschedule horizon — still in range; past it
    // falls to the warm re-ask, mirroring the "in 3 weeks" case above.
    expect(parseWhenReply('2 weeks', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-20T15:00:00.000Z');
    expect(parseWhenReply('3 weeks', { nowISO: NOW, timezone: 'UTC' })).toBeNull();
    // DST-correct: a duration is an instant offset, zone-agnostic — "2 hours" is
    // +2h in America/New_York (EDT) exactly as in UTC.
    expect(parseWhenReply('2 hours', { nowISO: NOW, timezone: 'America/New_York' })).toBe('2026-07-06T17:00:00.000Z');
  });

  it('does NOT steal a unit-less number or a clock for the bare-duration reading (upgrade-only guard)', () => {
    // The bare-duration branch REQUIRES an explicit duration unit, so a lone
    // number stays a clock exactly as before — the guard that keeps "3" meaning
    // 3 o'clock, never "3 minutes". Removing the unit requirement would turn "3"
    // into a 3-minute nudge and this assertion red first.
    expect(parseWhenReply('3', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T15:00:00.000Z'); // FBQ-18: bare 3 reads PM, never 3 AM
    expect(parseWhenReply('8', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T20:00:00.000Z');
    expect(parseWhenReply('3pm', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T15:00:00.000Z');
    // A duration embedded in a dated/weekday/tomorrow reply is NOT matched by the
    // whole-message bare branch — those keep their own reading.
    expect(parseWhenReply('tomorrow 2', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T14:00:00.000Z');
    // A genuinely vague quantity-less answer still falls to the warm re-ask.
    expect(parseWhenReply('a bit', { nowISO: NOW, timezone: 'UTC' })).toBeNull();
    expect(parseWhenReply('soon', { nowISO: NOW, timezone: 'UTC' })).toBeNull();
  });

  it('reads a HEDGED bare duration ("maybe 2 hours", "like 20 min", "an hour i think") — the hedge never turns it into a misread clock', () => {
    // Regression (defect): this audience rarely answers a bare duration flat — it
    // comes wrapped in uncertainty ("maybe 2 hours", "like 20 minutes", "prob a
    // couple days", "an hour i think"). A leading/trailing hedge word broke the
    // whole-message bare-duration match, so the reply fell PAST it into the clock
    // branch and hit the exact wrong-time bug the bare branch exists to kill: the
    // unit silently dropped, the count read as a wall-clock hour — "like 20
    // minutes" landing at 20:00 (8 PM), "prob 2 days" at 02:00, "2 hours i think"
    // at 02:00. A wrong time is the worst outcome on the two-way text moat. The
    // hedge is now peeled off BOTH ends before matching, so a hedged duration reads
    // IDENTICALLY to its flat form. (Before the fix these were the WRONG clock:
    // "like 20 minutes" → 20:00, "prob 2 days" → 02:00, "2 hours i think" → 02:00.)
    expect(parseWhenReply('maybe 2 hours', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T17:00:00.000Z');
    expect(parseWhenReply('like 20 minutes', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T15:20:00.000Z');
    expect(parseWhenReply('say an hour', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T16:00:00.000Z');
    expect(parseWhenReply('prob 2 days', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T15:00:00.000Z');
    expect(parseWhenReply('perhaps a couple hours', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T17:00:00.000Z');
    expect(parseWhenReply('how about 2 hours', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T17:00:00.000Z');
    expect(parseWhenReply('well 2 hours', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T17:00:00.000Z');
    // trailing hedge, and a hedge peeled from BOTH ends of one reply.
    expect(parseWhenReply('2 hours i think', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T17:00:00.000Z');
    expect(parseWhenReply('an hour maybe', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T16:00:00.000Z');
    expect(parseWhenReply('couple days probably', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T15:00:00.000Z');
    expect(parseWhenReply('maybe an hour or so', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T16:00:00.000Z');
    expect(parseWhenReply('umm 20 min', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T15:20:00.000Z');
  });

  it('a hedge never fabricates a duration, and never steals a hedged clock/weekday (hedged upgrade-only guard)', () => {
    // The hedged reading is STILL gated on an explicit duration unit and a
    // whole-message match, so peeling the hedge can only ever upgrade a real
    // duration — never invent one, never reshape a clock or a date.
    // A hedged bare NUMBER carries no unit → stays the warm re-ask (never a
    // 3-minute nudge), exactly as the un-hedged "maybe 3" would.
    expect(parseWhenReply('maybe 3', { nowISO: NOW, timezone: 'UTC' })).toBeNull();
    // A hedged CLOCK / weekday / tomorrow is read by its OWN branch, unchanged —
    // the hedge peel leaves a value that carries no duration unit, so the
    // bare-duration branch never claims it.
    expect(parseWhenReply('maybe 3pm', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T15:00:00.000Z');
    expect(parseWhenReply('like saturday', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-11T09:00:00.000Z');
    expect(parseWhenReply('maybe tomorrow', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T09:00:00.000Z');
    // A hedge sitting INSIDE the reply is left alone — only the ends are peeled —
    // so a mangled "2 maybe hours" is never silently reshaped into a duration.
    expect(parseWhenReply('2 maybe hours', { nowISO: NOW, timezone: 'UTC' })).toBeNull();
    // A pure hedge with no time at all still falls to the warm re-ask.
    expect(parseWhenReply('idk maybe', { nowISO: NOW, timezone: 'UTC' })).toBeNull();
  });

  it('reads clock times, rolling to tomorrow when already past', () => {
    expect(parseWhenReply('6pm', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T18:00:00.000Z');
    expect(parseWhenReply('18:00', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T18:00:00.000Z');
    // noon already passed at 15:00 → tomorrow noon
    expect(parseWhenReply('noon', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T12:00:00.000Z');
    // ambiguous bare "8": 08:00 today passed, 20:00 today is the soonest future
    expect(parseWhenReply('8', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T20:00:00.000Z');
  });

  it('reads "tomorrow", using the usual check-in time when no clock is given', () => {
    expect(parseWhenReply('tomorrow 9am', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T09:00:00.000Z');
    expect(parseWhenReply('tomorrow', { nowISO: NOW, timezone: 'UTC', defaultTime: '08:40' })).toBe('2026-07-07T08:40:00.000Z');
    expect(parseWhenReply('tomorrow morning', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T09:00:00.000Z');
  });

  it('reads a bare part-of-day today ("this afternoon", "this morning"), rolling to the same part of day tomorrow if it has passed', () => {
    // Early in the day (08:00 UTC) the part of day is still ahead → lands TODAY,
    // instead of falling through to a null "I didn't catch a time" (the bug this
    // pins: a natural reschedule answer going unread on the two-way text moat).
    const MORNING = '2026-07-06T08:00:00.000Z';
    expect(parseWhenReply('this morning', { nowISO: MORNING, timezone: 'UTC' })).toBe('2026-07-06T09:00:00.000Z');
    expect(parseWhenReply('this afternoon', { nowISO: MORNING, timezone: 'UTC' })).toBe('2026-07-06T14:00:00.000Z');
    expect(parseWhenReply('later this afternoon', { nowISO: MORNING, timezone: 'UTC' })).toBe('2026-07-06T14:00:00.000Z');
    // Bare part-of-day (no "this") reads the same way.
    expect(parseWhenReply('afternoon', { nowISO: MORNING, timezone: 'UTC' })).toBe('2026-07-06T14:00:00.000Z');
    // Once that part of day has passed, it rolls to the SAME part of day tomorrow
    // (never-past, mirroring the "tonight" branch) — never a null. NOW is 15:00,
    // so today's afternoon (14:00) and morning (09:00) are both behind us.
    expect(parseWhenReply('this afternoon', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T14:00:00.000Z');
    expect(parseWhenReply('this morning', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T09:00:00.000Z');
    // "this evening"/"tonight" are unchanged — their own branch lands today 20:00.
    expect(parseWhenReply('this evening', { nowISO: MORNING, timezone: 'UTC' })).toBe('2026-07-06T20:00:00.000Z');
    // DST-correct in the recipient zone: this afternoon (14:00 local) in
    // America/New_York (EDT, UTC-4) → 18:00Z.
    expect(parseWhenReply('this afternoon', { nowISO: MORNING, timezone: 'America/New_York' })).toBe('2026-07-06T18:00:00.000Z');
  });

  it('reads "in the morning / in the afternoon / in the evening" as a bare part-of-day, not a hard re-ask', () => {
    // Regression: the "in ..." branch used to hard-return null the moment it found
    // no minute/hour/day/week quantity, so "in the morning" — one of the most
    // natural reschedule answers there is — fell to "I didn't catch a time" even
    // though the part-of-day branch below reads it perfectly. It now falls through.
    const MORNING = '2026-07-06T08:00:00.000Z';
    expect(parseWhenReply('in the morning', { nowISO: MORNING, timezone: 'UTC' })).toBe('2026-07-06T09:00:00.000Z');
    expect(parseWhenReply('in the afternoon', { nowISO: MORNING, timezone: 'UTC' })).toBe('2026-07-06T14:00:00.000Z');
    expect(parseWhenReply('in the evening', { nowISO: MORNING, timezone: 'UTC' })).toBe('2026-07-06T19:00:00.000Z');
    // "in the morning tomorrow" rides the tomorrow branch — one day out, 9am.
    expect(parseWhenReply('in the morning tomorrow', { nowISO: MORNING, timezone: 'UTC' })).toBe('2026-07-07T09:00:00.000Z');
    // Once that part of day has passed (NOW is 15:00), it rolls to the SAME part of
    // day tomorrow — never-past, mirroring the bare "this afternoon" reading.
    expect(parseWhenReply('in the morning', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T09:00:00.000Z');
    expect(parseWhenReply('in the afternoon', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T14:00:00.000Z');
    // DST-correct: "in the afternoon" (14:00 local) in America/New_York (EDT) → 18:00Z.
    expect(parseWhenReply('in the afternoon', { nowISO: MORNING, timezone: 'America/New_York' })).toBe('2026-07-06T18:00:00.000Z');
    // No regression — a real quantity after "in" is unchanged, and a genuinely
    // vague "in ..." with no part of day still falls to the warm re-ask (null).
    expect(parseWhenReply('in an hour', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T16:00:00.000Z');
    expect(parseWhenReply('in a bit', { nowISO: NOW, timezone: 'UTC' })).toBeNull();
    expect(parseWhenReply('in a while', { nowISO: NOW, timezone: 'UTC' })).toBeNull();
  });

  it('reads "day after tomorrow" as two days out, not one (contains "tomorrow" but means +2)', () => {
    // NOW is Monday 2026-07-06 → day-after-tomorrow is Wednesday 2026-07-08.
    expect(parseWhenReply('day after tomorrow', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T09:00:00.000Z');
    expect(parseWhenReply('day after tomorrow', { nowISO: NOW, timezone: 'UTC', defaultTime: '08:40' })).toBe('2026-07-08T08:40:00.000Z');
    // A clock time / part-of-day / abbreviation rides it, same reading as the tomorrow branch.
    expect(parseWhenReply('day after tomorrow 3pm', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T15:00:00.000Z');
    expect(parseWhenReply('the day after tomorrow at 10am', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T10:00:00.000Z');
    expect(parseWhenReply('day after tmrw', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T09:00:00.000Z');
    expect(parseWhenReply('day after tomorrow morning', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T09:00:00.000Z');
    // A plain "tomorrow" is unchanged — still one day out.
    expect(parseWhenReply('tomorrow', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T09:00:00.000Z');
    // DST-correct in the recipient zone: 3pm on Jul 8 in America/New_York (EDT, UTC-4) → 19:00Z.
    expect(parseWhenReply('day after tomorrow 3pm', { nowISO: NOW, timezone: 'America/New_York' })).toBe('2026-07-08T19:00:00.000Z');
  });

  it('reads "end of day" / "eod" / "cob" as a 17:00 anchor that composes with every branch', () => {
    // A concrete, unambiguous reschedule answer ("I'll get to the taxes end of
    // day") that used to fall to the warm re-ask (null) — a quiet "he didn't get
    // me" on the two-way text moat. 17:00 sits distinctly between afternoon
    // (14:00) and evening (19:00). NOW is Monday 2026-07-06 15:00 UTC, so 17:00
    // today is still ahead.
    expect(parseWhenReply('end of day', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T17:00:00.000Z');
    expect(parseWhenReply('eod', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T17:00:00.000Z');
    expect(parseWhenReply('cob', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T17:00:00.000Z');
    expect(parseWhenReply('end of the day', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T17:00:00.000Z');
    expect(parseWhenReply('close of business', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T17:00:00.000Z');
    // Early in the day it still lands TODAY at 17:00, not a null.
    const MORNING = '2026-07-06T08:00:00.000Z';
    expect(parseWhenReply('end of day', { nowISO: MORNING, timezone: 'UTC' })).toBe('2026-07-06T17:00:00.000Z');
    // Once 17:00 has passed it rolls to the SAME anchor tomorrow (never-past),
    // mirroring the other parts of day — never a null.
    const PAST_EOD = '2026-07-06T18:00:00.000Z';
    expect(parseWhenReply('eod', { nowISO: PAST_EOD, timezone: 'UTC' })).toBe('2026-07-07T17:00:00.000Z');
    // Composes with the tomorrow / day-after / weekday branches via the SAME
    // shared part-of-day anchor — no branch-by-branch plumbing.
    expect(parseWhenReply('tomorrow eod', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T17:00:00.000Z');
    expect(parseWhenReply('day after tomorrow end of day', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T17:00:00.000Z');
    expect(parseWhenReply('saturday cob', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-11T17:00:00.000Z');
    // DST-correct in the recipient zone: 17:00 local in America/New_York (EDT,
    // UTC-4) → 21:00Z.
    expect(parseWhenReply('end of day', { nowISO: MORNING, timezone: 'America/New_York' })).toBe('2026-07-06T21:00:00.000Z');
    // No false positive: the tokens only match on word boundaries, so "cob"
    // inside "cobweb" (and no other time) stays the warm re-ask, never a wrong 17:00.
    expect(parseWhenReply('cobweb duty', { nowISO: NOW, timezone: 'UTC' })).toBeNull();
  });

  it('reads "first thing" / "first thing tomorrow" as a 09:00 anchor that composes with every branch', () => {
    // "I'll do it first thing" is one of the most idiomatic ways an ADHD brain
    // defers a task to the next fresh start; left unread it fell to the warm
    // re-ask (null) — the same quiet "he didn't get me" the eod anchor closed.
    // 09:00 = the start of the working day (the same hour as "morning", which
    // "first thing in the morning" literally names, so the two never disagree).
    // NOW is Monday 2026-07-06 15:00 UTC, so 09:00 today is already past → it
    // rolls to the SAME anchor tomorrow (never-past), mirroring every part of day.
    expect(parseWhenReply('first thing', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T09:00:00.000Z');
    // Early in the day it lands TODAY at 09:00, not a null.
    const MORNING = '2026-07-06T08:00:00.000Z';
    expect(parseWhenReply('first thing', { nowISO: MORNING, timezone: 'UTC' })).toBe('2026-07-06T09:00:00.000Z');
    // "first thing in the morning" names the same hour by two matching tokens.
    expect(parseWhenReply('first thing in the morning', { nowISO: MORNING, timezone: 'UTC' })).toBe('2026-07-06T09:00:00.000Z');
    // Composes with the tomorrow / day-after / weekday branches via the SAME
    // shared part-of-day anchor — no branch-by-branch plumbing.
    expect(parseWhenReply('first thing tomorrow', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T09:00:00.000Z');
    expect(parseWhenReply('day after tomorrow first thing', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T09:00:00.000Z');
    expect(parseWhenReply('saturday first thing', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-11T09:00:00.000Z');
    // DST-correct in the recipient zone: 09:00 local in America/New_York (EDT,
    // UTC-4) → 13:00Z.
    expect(parseWhenReply('first thing', { nowISO: MORNING, timezone: 'America/New_York' })).toBe('2026-07-06T13:00:00.000Z');
    // No false positive: the phrase matches only on word boundaries, so "first
    // things first" (no time in it) stays the warm re-ask, never a wrong 09:00.
    expect(parseWhenReply('first things first', { nowISO: NOW, timezone: 'UTC' })).toBeNull();
  });

  it('reads "lunch" / "lunchtime" / "after lunch" as a 13:00 anchor that composes with every branch', () => {
    // "I'll get to it after lunch" is one of the most common casual ways someone
    // reschedules a task to the midday break; left unread it fell to the warm
    // re-ask (null) — the same quiet "he didn't get me" the eod / first-thing
    // anchors closed. 13:00 = the midday break, sitting distinctly between "noon"
    // (12:00) and "afternoon" (14:00). NOW is Monday 2026-07-06 15:00 UTC, so
    // 13:00 today is already past → it rolls to the SAME anchor tomorrow
    // (never-past), mirroring every part of day.
    expect(parseWhenReply('lunch', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T13:00:00.000Z');
    expect(parseWhenReply('lunchtime', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T13:00:00.000Z');
    expect(parseWhenReply('lunch time', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T13:00:00.000Z');
    expect(parseWhenReply('after lunch', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T13:00:00.000Z');
    // Early in the day it lands TODAY at 13:00, not a null.
    const MORNING = '2026-07-06T08:00:00.000Z';
    expect(parseWhenReply('lunch', { nowISO: MORNING, timezone: 'UTC' })).toBe('2026-07-06T13:00:00.000Z');
    // Once 13:00 has passed it rolls to the SAME anchor tomorrow (never-past).
    const PAST_LUNCH = '2026-07-06T14:00:00.000Z';
    expect(parseWhenReply('lunchtime', { nowISO: PAST_LUNCH, timezone: 'UTC' })).toBe('2026-07-07T13:00:00.000Z');
    // Composes with the tomorrow / day-after / weekday branches via the SAME
    // shared part-of-day anchor — no branch-by-branch plumbing.
    expect(parseWhenReply('tomorrow after lunch', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T13:00:00.000Z');
    expect(parseWhenReply('day after tomorrow lunch', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T13:00:00.000Z');
    expect(parseWhenReply('saturday lunchtime', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-11T13:00:00.000Z');
    // "lunch" and "afternoon" are distinct anchors — "afternoon" still reads 14:00,
    // and "lunch" is never read as (nor swallowed by) "afternoon".
    expect(parseWhenReply('afternoon', { nowISO: MORNING, timezone: 'UTC' })).toBe('2026-07-06T14:00:00.000Z');
    // DST-correct in the recipient zone: 13:00 local in America/New_York (EDT,
    // UTC-4) → 17:00Z.
    expect(parseWhenReply('lunch', { nowISO: MORNING, timezone: 'America/New_York' })).toBe('2026-07-06T17:00:00.000Z');
    // No false positive: the token matches only on word boundaries, so "brunch"
    // (which ends in "unch", not a standalone "lunch") stays the warm re-ask.
    expect(parseWhenReply('brunch spot', { nowISO: NOW, timezone: 'UTC' })).toBeNull();
  });

  it('reads "dinner" / "dinnertime" / "after dinner" as an 18:00 anchor that composes with every branch', () => {
    // "I'll get to it after dinner" is one of the most common casual ways someone
    // reschedules a task into the evening; left unread it fell to the warm re-ask
    // (null) — the same quiet "he didn't get me" the eod / first-thing / lunch
    // anchors closed. 18:00 = the evening meal, filling the one remaining gap
    // between "eod"/"cob" (17:00) and "evening" (19:00). NOW is Monday 2026-07-06
    // 15:00 UTC, so 18:00 today is still ahead → it lands TODAY.
    expect(parseWhenReply('dinner', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T18:00:00.000Z');
    expect(parseWhenReply('dinnertime', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T18:00:00.000Z');
    expect(parseWhenReply('dinner time', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T18:00:00.000Z');
    expect(parseWhenReply('after dinner', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T18:00:00.000Z');
    // Once 18:00 has passed it rolls to the SAME anchor tomorrow (never-past).
    const PAST_DINNER = '2026-07-06T19:00:00.000Z';
    expect(parseWhenReply('dinner', { nowISO: PAST_DINNER, timezone: 'UTC' })).toBe('2026-07-07T18:00:00.000Z');
    // Composes with the tomorrow / day-after / weekday branches via the SAME
    // shared part-of-day anchor — no branch-by-branch plumbing.
    expect(parseWhenReply('tomorrow after dinner', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T18:00:00.000Z');
    expect(parseWhenReply('day after tomorrow dinner', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T18:00:00.000Z');
    expect(parseWhenReply('saturday dinnertime', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-11T18:00:00.000Z');
    // Distinct from its neighbours — "eod" still reads 17:00 and "evening" 19:00,
    // and "dinner" is never read as (nor swallowed by) either.
    expect(parseWhenReply('eod', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T17:00:00.000Z');
    expect(parseWhenReply('evening', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T19:00:00.000Z');
    // DST-correct in the recipient zone: 18:00 local in America/New_York (EDT,
    // UTC-4) → 22:00Z.
    const MORNING = '2026-07-06T08:00:00.000Z';
    expect(parseWhenReply('dinner', { nowISO: MORNING, timezone: 'America/New_York' })).toBe('2026-07-06T22:00:00.000Z');
    // No false positive: the token matches only on word boundaries, so "dinnerware"
    // (a real word ending past "dinner") stays the warm re-ask, never a wrong 18:00.
    expect(parseWhenReply('buy dinnerware', { nowISO: NOW, timezone: 'UTC' })).toBeNull();
  });

  it('reads "mid-morning" (10:30) and "mid-afternoon" (15:30) as anchors that compose with every branch', () => {
    // "I'll get to it mid-afternoon" fills the two working-day spans still unread
    // between the existing anchors; left unread they fell to the warm re-ask
    // (null) — the same quiet "he didn't get me" the eod / first-thing / lunch /
    // dinner anchors closed. NOW is Monday 2026-07-06 15:00 UTC, so 10:30 has
    // passed (→ tomorrow) while 15:30 is still ahead (→ today).
    expect(parseWhenReply('mid-morning', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T10:30:00.000Z');
    expect(parseWhenReply('mid morning', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T10:30:00.000Z');
    expect(parseWhenReply('midmorning', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T10:30:00.000Z');
    expect(parseWhenReply('mid-afternoon', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T15:30:00.000Z');
    expect(parseWhenReply('mid afternoon', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T15:30:00.000Z');
    // Composes with the tomorrow / day-after / weekday branches via the SAME
    // shared part-of-day anchor — no branch-by-branch plumbing.
    expect(parseWhenReply('tomorrow mid-afternoon', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T15:30:00.000Z');
    expect(parseWhenReply('day after tomorrow mid-morning', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T10:30:00.000Z');
    expect(parseWhenReply('saturday mid-afternoon', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-11T15:30:00.000Z');
    // Distinct from — and never swallowed by — the bare parents: "morning" still
    // reads 09:00 and "afternoon" 14:00, the "mid-" compound its own half-hour.
    expect(parseWhenReply('morning', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T09:00:00.000Z');
    expect(parseWhenReply('afternoon', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T14:00:00.000Z');
    // DST-correct in the recipient zone: 10:30 local in America/New_York (EDT,
    // UTC-4) → 14:30Z; 15:30 → 19:30Z. Anchored at 04:00 EDT so both land today.
    const MORNING = '2026-07-06T08:00:00.000Z';
    expect(parseWhenReply('mid-morning', { nowISO: MORNING, timezone: 'America/New_York' })).toBe('2026-07-06T14:30:00.000Z');
    expect(parseWhenReply('mid-afternoon', { nowISO: MORNING, timezone: 'America/New_York' })).toBe('2026-07-06T19:30:00.000Z');
    // No false positive: "mid" only anchors when it's the "mid-morning" /
    // "mid-afternoon" compound, so "midterm" (no time in it) stays the warm re-ask.
    expect(parseWhenReply('midterm prep', { nowISO: NOW, timezone: 'UTC' })).toBeNull();
  });

  it('reads a named weekday within the two-week horizon (NOW is Monday 2026-07-06)', () => {
    // Bare weekday = soonest future occurrence at the usual/default time.
    expect(parseWhenReply('tuesday', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T09:00:00.000Z');
    expect(parseWhenReply('sunday', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-12T09:00:00.000Z');
    // Naming today's own weekday rolls to next week when the default time has passed.
    expect(parseWhenReply('monday', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-13T09:00:00.000Z');
    // A clock time rides the weekday, same reading as the tomorrow branch.
    expect(parseWhenReply('mon 5pm', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T17:00:00.000Z');
    expect(parseWhenReply('friday 3pm', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-10T15:00:00.000Z');
    // Part-of-day rides the weekday too.
    expect(parseWhenReply('saturday morning', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-11T09:00:00.000Z');
    // "weekend" reads as Saturday.
    expect(parseWhenReply('this weekend', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-11T09:00:00.000Z');
    // "next X" forces the following week.
    expect(parseWhenReply('next tuesday', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-14T09:00:00.000Z');
    // "at" is stripped, short forms and abbreviations understood.
    expect(parseWhenReply('weds at 2pm', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T14:00:00.000Z');
    expect(parseWhenReply('thurs', { nowISO: NOW, timezone: 'UTC', defaultTime: '08:40' })).toBe('2026-07-09T08:40:00.000Z');
  });

  it('reads the texted shorthand "wknd" and "nxt" (NOW is Monday 2026-07-06)', () => {
    // "wknd" is the SMS-native spelling of "weekend" — same Saturday anchor.
    expect(parseWhenReply('wknd', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-11T09:00:00.000Z');
    expect(parseWhenReply('this wknd', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-11T09:00:00.000Z');
    // A clock time rides the shorthand exactly as it does the full word.
    expect(parseWhenReply('wknd 3pm', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-11T15:00:00.000Z');
    // "nxt" is the texted spelling of "next" — forces the following week's
    // occurrence, matching "next weekend" / "next friday".
    expect(parseWhenReply('nxt wknd', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-18T09:00:00.000Z');
    expect(parseWhenReply('nxt fri', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-17T09:00:00.000Z');
    expect(parseWhenReply('nxt weds at 2pm', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-15T14:00:00.000Z');
  });

  it('reads an explicit calendar date within the horizon (NOW is Monday 2026-07-06 15:00Z)', () => {
    // Month + day, both orders, long and short forms — all at the default time.
    expect(parseWhenReply('jul 8', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T09:00:00.000Z');
    expect(parseWhenReply('july 8th', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T09:00:00.000Z');
    expect(parseWhenReply('8 july', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T09:00:00.000Z');
    // A bare day-of-month (ordinal required) = this month if still future.
    expect(parseWhenReply('the 8th', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T09:00:00.000Z');
    expect(parseWhenReply('on the 20th', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-20T09:00:00.000Z');
    // The usual check-in time is honored when no clock is given.
    expect(parseWhenReply('jul 8', { nowISO: NOW, timezone: 'UTC', defaultTime: '08:40' })).toBe('2026-07-08T08:40:00.000Z');
    // A clock time / part-of-day rides the date, same reading as the other branches.
    expect(parseWhenReply('jul 8 3pm', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T15:00:00.000Z');
    expect(parseWhenReply('the 8th at 2pm', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T14:00:00.000Z');
    expect(parseWhenReply('jul 8 morning', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T09:00:00.000Z');
    // A bare hour is NEVER read as a date — "8" stays the clock branch (20:00 today).
    expect(parseWhenReply('8', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T20:00:00.000Z');
    // A date beyond the 14-day horizon re-asks warmly (never assumes): a past
    // day rolls to next month (out of range) and a past month to next year.
    expect(parseWhenReply('the 3rd', { nowISO: NOW, timezone: 'UTC' })).toBeNull();
    expect(parseWhenReply('jan 20', { nowISO: NOW, timezone: 'UTC' })).toBeNull();
    // A day that overflows its month is dropped, not rolled forward.
    expect(parseWhenReply('feb 30', { nowISO: NOW, timezone: 'UTC' })).toBeNull();
  });

  it('reads a calendar date DST-correctly in the recipient timezone', () => {
    // 3pm on Jul 8 in America/New_York (EDT, UTC-4) → 19:00Z.
    expect(parseWhenReply('jul 8 3pm', { nowISO: NOW, timezone: 'America/New_York' })).toBe('2026-07-08T19:00:00.000Z');
  });

  it('reads a numeric MM/DD date, requiring a separator so a lone number stays a clock (R-260)', () => {
    // Slash and dash, month-first (US), zero-padded forms — the default time.
    expect(parseWhenReply('7/8', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T09:00:00.000Z');
    expect(parseWhenReply('07-08', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T09:00:00.000Z');
    // Spaces around the separator are fine; "7 / 20" is still Jul 20.
    expect(parseWhenReply('7 / 20', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-20T09:00:00.000Z');
    // The usual check-in time is honored when no clock is given.
    expect(parseWhenReply('7/8', { nowISO: NOW, timezone: 'UTC', defaultTime: '08:40' })).toBe('2026-07-08T08:40:00.000Z');
    // A clock time rides the numeric date, same reading as the named-date branch.
    expect(parseWhenReply('7/8 3pm', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T15:00:00.000Z');
    expect(parseWhenReply('7-8 at 2pm', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-08T14:00:00.000Z');
    // DST-correct: 3pm on Jul 8 in America/New_York (EDT, UTC-4) → 19:00Z.
    expect(parseWhenReply('7/8 3pm', { nowISO: NOW, timezone: 'America/New_York' })).toBe('2026-07-08T19:00:00.000Z');
    // GUARD 1 — a lone number (no separator) is still a clock, never a date.
    expect(parseWhenReply('8', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-06T20:00:00.000Z');
    // GUARD 2 — a clock range "3-4pm" (a meridiem right after the pair) is NOT a date.
    expect(parseWhenReply('3-4pm', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T15:00:00.000Z'); // FBQ-18: bare 3 reads PM, never 3 AM
    // UPGRADE-ONLY — an out-of-horizon numeric date (Mar 4) falls through to the
    // clock reading rather than regressing a previously-working reply to a re-ask.
    expect(parseWhenReply('3/4', { nowISO: NOW, timezone: 'UTC' })).toBe('2026-07-07T15:00:00.000Z'); // FBQ-18: bare 3 reads PM, never 3 AM
    // An invalid month (>12) is not a date; it falls through, never asserting a miss.
    expect(parseWhenReply('13/5', { nowISO: NOW, timezone: 'UTC' })).not.toBeNull();
  });

  it('is DST-correct in the recipient timezone', () => {
    // 08:00 EDT (UTC-4). "in 1 hour" → 13:00Z. "3pm" local → 19:00Z same day.
    const now = '2026-07-06T12:00:00.000Z';
    expect(parseWhenReply('in 1 hour', { nowISO: now, timezone: 'America/New_York' })).toBe('2026-07-06T13:00:00.000Z');
    expect(parseWhenReply('3pm', { nowISO: now, timezone: 'America/New_York' })).toBe('2026-07-06T19:00:00.000Z');
  });

  it('returns null for a vague / unreadable answer (caller re-asks, never assumes)', () => {
    for (const t of ['later', 'idk', 'ummm', 'soon', '', 'whenever', 'call me later about the car']) {
      expect(parseWhenReply(t, { nowISO: NOW, timezone: 'UTC' }), t).toBeNull();
    }
  });

  it('refuses an absurd far-future value (>14 days out)', () => {
    expect(parseWhenReply('in 25000 min', { nowISO: NOW, timezone: 'UTC' })).toBeNull();
  });
});

describe('formatWhenLocal — warm, recipient-local confirmation', () => {
  it('says "at H:MM AM/PM" for a same-local-day time', () => {
    expect(formatWhenLocal('2026-07-06T19:00:00.000Z', 'America/New_York', '2026-07-06T12:00:00.000Z')).toBe('at 3:00 PM');
  });
  it('prefixes "tomorrow" across the local day boundary', () => {
    expect(formatWhenLocal('2026-07-07T12:40:00.000Z', 'America/New_York', '2026-07-06T12:00:00.000Z')).toBe('tomorrow at 8:40 AM');
  });
  it('uses a bare weekday within this week (2–6 days out)', () => {
    // Mon 2026-07-06 → Sat 2026-07-11 is 5 days out: one Saturday in the window, unambiguous.
    expect(formatWhenLocal('2026-07-11T13:00:00.000Z', 'America/New_York', '2026-07-06T12:00:00.000Z')).toBe('Sat at 9:00 AM');
  });
  it('names the calendar date for a target 7+ days out so a bare weekday cannot be misheard', () => {
    // Mon 2026-07-06 → Mon 2026-07-20 is 14 days out and shares "Mon" with the nearer 07-13.
    expect(formatWhenLocal('2026-07-20T19:00:00.000Z', 'America/New_York', '2026-07-06T12:00:00.000Z')).toBe('Mon Jul 20 at 3:00 PM');
  });
  it('names the date exactly at the 7-day boundary (same weekday as today)', () => {
    // Mon → Mon, 7 days out: bare "Mon" would read as today, so the date is named.
    expect(formatWhenLocal('2026-07-13T19:00:00.000Z', 'America/New_York', '2026-07-06T12:00:00.000Z')).toBe('Mon Jul 13 at 3:00 PM');
  });
  it('stays recipient-local + DST-correct when naming a far date', () => {
    // America/New_York is EDT (UTC−4) on this date; 19:00Z → 3:00 PM local.
    expect(formatWhenLocal('2026-07-18T19:00:00.000Z', 'America/New_York', '2026-07-06T12:00:00.000Z')).toBe('Sat Jul 18 at 3:00 PM');
  });
});

// ── The design LAW, on the conversational-reschedule copy ──
describe('conversational-reschedule copy obeys the one LAW: never shame', () => {
  // Routed through the canonical `scanDesignLaw` (shame + clinical + "AI" +
  // consumer-ADHD). The old local union carried a DEAD `again\?!` branch — a `\b`
  // after `!` can never be a boundary, so the eye-roll went unguarded — now fixed
  // in the frozen lexicon. The one genuine per-surface extra the canonical list
  // does not carry, `streak (lost|broken)`, is preserved locally.
  const STREAK_SHAME = /\bstreak (lost|broken)\b/i;
  const assertLaw = (s) => {
    const violations = scanDesignLaw(s);
    expect(violations, `${s} → ${violations.map((v) => v.kind).join(', ')}`).toEqual([]);
    expect(STREAK_SHAME.test(s), `${s} matched streak-shame`).toBe(false);
  };
  for (const persona of ['ally', 'hype']) {
    for (const fn of [smsAskWhenCopy, smsWhenUnclearCopy]) {
      it(`${fn.name} (${persona}) is warm, no shame / clinical / "AI"`, () => {
        const s = fn({ persona });
        assertLaw(s);
        expect(s.toLowerCase()).toMatch(/try again|time|check back/);
      });
    }
    it(`smsRescheduledCopy (${persona}) confirms warmly and protects the streak`, () => {
      const s = smsRescheduledCopy({ persona, when: '2026-07-06T19:00:00.000Z', timezone: 'America/New_York', nowISO: '2026-07-06T12:00:00.000Z' });
      assertLaw(s);
      expect(s.toLowerCase()).toMatch(/check back .*3:00 pm/);
      expect(s.toLowerCase()).toMatch(/still counts|streak/);
    });
    it(`smsRescheduledCopy (${persona}) meets reported progress by name, still no shame`, () => {
      const args = { persona, when: '2026-07-06T19:00:00.000Z', timezone: 'America/New_York', nowISO: '2026-07-06T12:00:00.000Z' };
      const withProgress = smsRescheduledCopy({ ...args, progress: true });
      const generic = smsRescheduledCopy({ ...args, progress: false });
      // Movement reported alongside the new time is met by name — parity with snooze.
      expect(withProgress.toLowerCase()).toContain('moving');
      expect(generic.toLowerCase()).not.toContain('moving');
      // Still a reschedule: names the new time, keeps the streak safe, never scolds.
      expect(withProgress.toLowerCase()).toMatch(/check back .*3:00 pm/);
      expect(withProgress.toLowerCase()).toMatch(/still counts|streak/);
      assertLaw(withProgress);
    });
  }

  it('the consolidation closes the drift the old local unions missed', () => {
    // Proof-of-rejection (Standing Law #1): the old hand-rolled `SHAME` union here
    // missed `slipping` and `unresponsive`, and — because its `again\?!` branch was
    // dead — the incredulous "again?!". The canonical scanner catches all three,
    // while the preserved local `streak (lost|broken)` extra still fires.
    expect(scanDesignLaw('you keep slipping').length).toBeGreaterThan(0);
    expect(scanDesignLaw("you've been unresponsive").length).toBeGreaterThan(0);
    expect(scanDesignLaw('late again?!').length).toBeGreaterThan(0);
    expect(STREAK_SHAME.test('your streak lost')).toBe(true);
    // …and the warm reschedule line the LAW protects stays clean through the scanner.
    expect(scanDesignLaw('No problem — when do you want to try again?')).toEqual([]);
  });
});

// ── The invitation copy may only advertise phrasings the parser can read ──
// The ask/re-ask copy is the ONLY thing that tells a person what they can text.
// After teaching parseWhenReply to hear a named weekday (R-258) and a calendar
// date (R-259/260), the copy must actually offer them — and must never advertise
// an example the parser can't parse. This locks the two together so they can't drift.
describe('reschedule invitation copy stays in lock-step with parseWhenReply', () => {
  const nowISO = '2026-07-10T12:00:00.000Z'; // a Friday in NY — "Saturday", "Jul 20", "the 20th" all land ≤14 days out
  const timezone = 'America/New_York';
  const examples = ['3pm', 'tomorrow 9am', 'Saturday', 'Jul 20', 'the 20th'];
  for (const ex of examples) {
    it(`parseWhenReply reads the advertised example "${ex}"`, () => {
      expect(parseWhenReply(ex, { nowISO, timezone })).not.toBeNull();
    });
  }
  for (const persona of ['ally', 'hype']) {
    it(`smsAskWhenCopy (${persona}) advertises a weekday and a date`, () => {
      const s = smsAskWhenCopy({ persona });
      expect(s).toMatch(/Saturday/);
      expect(s).toMatch(/Jul 20/);
    });
    it(`smsWhenUnclearCopy (${persona}) advertises a weekday and a date`, () => {
      const s = smsWhenUnclearCopy({ persona });
      expect(s).toMatch(/Saturday/);
      expect(s).toMatch(/the 20th/);
    });
  }
});

// ── An early reply DURING a wait window is honored, not dropped (R-282) ──────
// "Help me start" re-pends the check-in two minutes out; an "I'm on it" snooze
// re-pends it further out. Both carry status='pending' but keep delivered_at.
// Before R-282 the open-check-in lookup matched only ('sent','awaiting_time'),
// so a STARTED / done / on-it texted INSIDE that window found no open check-in
// and was dropped silently (no_open_checkin) — the coldest answer to the most
// engaged reply, on the exact channel the "help me start" copy literally invites
// it ("Text STARTED when you're moving"). This locks in that a delivered-and-
// re-pended check-in is reachable for a reply, and that a never-delivered future
// occurrence is not.
//
// The mock DB ignores SQL WHERE clauses, so to make these a real proof-of-
// rejection the filter-aware mock returns the delivered-pending open ONLY when
// the query actually carries the `delivered_at IS NOT NULL` arm — exactly what
// the live SQL does. On the pre-R-282 query the row is withheld → the handler
// falls to no_open_checkin → these assertions fail, as they must.
function makeWindowDB({ open, user = { id: 'u1' } } = {}) {
  const runs = [];
  const db = {
    runs,
    async batch(stmts) { const out = []; for (const st of stmts) { const r = st && st.run ? await st.run() : null; out.push(r && r.meta ? r : { success: true, ...(r || {}), meta: { changes: 1 } }); } return out; },
    prepare(sql) {
      let params = [];
      const stmt = {
        bind(...a) { params = a; return stmt; },
        async first() {
          // FBQ-12: the verified holder's text consent is granted in these fixtures.
          if (/FROM contact_consent(?:\s+c\s+INNER JOIN users u ON u\.id = c\.user_id)? WHERE (?:c\.)?user_id = \? AND (?:c\.)?channel = 'text' AND (?:c\.)?status = 'granted'/.test(sql)) return { ok: 1 };
          if (/FROM users WHERE phone/.test(sql)) return user;
          if (/FROM commitment_checkins c\s+JOIN commitments m/.test(sql)) {
            // Simulate the real WHERE: a delivered-pending row is only visible
            // when the query carries the delivered_at arm (R-282). A 'sent' /
            // 'awaiting_time' open is always visible, as it always was.
            if (open && open.checkin_status === 'pending'
                && !/delivered_at IS NOT NULL/.test(sql)) return null;
            return open || null;
          }
          if (/FROM accountability_streaks/.test(sql)) return null;
          if (/FROM commitment_checkins\s+WHERE commitment_id = \? AND status = 'pending'/.test(sql)) return null;
          return null;
        },
        async all() { return { results: /UNION SELECT user_id FROM contact_consent/.test(sql) ? (typeof user !== 'undefined' ? (user ? [{ id: user.id }] : []) : [{ id: 'u1' }]) : [] }; },
        async run() {
          runs.push({ sql, params });
          if (/INSERT INTO webhook_inbox/.test(sql)) return { success: true, meta: { changes: 1 } };
          if (/event_id = \?\s+AND \(status = 'failed'/.test(sql)) return { success: true, meta: { changes: 0 } };
          if (/UPDATE contact_consent[\s\S]*status = 'revoked'/.test(sql)) return { success: true, meta: { changes: 0 } };
          return { success: true, meta: { changes: 1 } };
        },
      };
      return stmt;
    },
  };
  return db;
}

// A check-in that was DELIVERED and then re-pended into a wait window: the
// "help me start" check-back or an "I'm on it" snooze. status='pending', but
// (in the live DB) delivered_at is set — the state the R-282 arm matches.
const windowedText = { ...openText, checkin_status: 'pending' };

describe('a reply inside a "help me start" / snooze wait window is honored (R-282)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('"STARTED" texted inside the help-me-start window lands (snooze), never dropped', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWindowDB({ open: windowedText });
    const res = await buildRouter(db).handle(inbound('STARTED'), { ...TELNYX_ENV, DB: db });
    const body = await res.json();
    // Pre-R-282 the delivered-pending row is withheld → no_open_checkin. Now it's
    // read as the third answer (moving, not done) — a snooze, streak untouched.
    expect(body.action).toBe('snoozed');
    expect(db.runs.some((x) => /INSERT INTO accountability_streaks|UPDATE commitments SET status/.test(x.sql))).toBe(false);
    // and they hear the warm "love that you're moving", never silence
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.text.toLowerCase()).toMatch(/moving|check back|swing back/);
  });

  it('"done" texted inside a snooze window KEEPS the word — an early finisher is never dropped', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWindowDB({ open: windowedText });
    const res = await buildRouter(db).handle(inbound('done, knocked it out'), { ...TELNYX_ENV, DB: db });
    const body = await res.json();
    expect(body.action).toBe('checkin_kept');
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.text.toLowerCase()).toMatch(/you did the thing|your word/);
  });

  it('a truly unprompted text (no delivered-pending, no sent) still stays silent', async () => {
    // The delivered_at arm must not open a channel to text people unprompted:
    // with no open check-in at all, the handler acknowledges silently as before.
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const db = makeWindowDB({ open: null });
    const res = await buildRouter(db).handle(inbound('done'), { ...TELNYX_ENV, DB: db });
    expect((await res.json()).action).toBe('no_open_checkin');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the open-check-in query scopes the pending arm to DELIVERED rows and ranks it last', async () => {
    // SQL-shape lock (the mock cannot execute WHERE/ORDER BY): the pending arm is
    // guarded by delivered_at IS NOT NULL — so a never-delivered future occurrence
    // (delivered_at NULL) is never picked — and pending rows sort AFTER sent/
    // awaiting, so a fresh nudge is never shadowed by a snoozed row scheduled out.
    const seen = [];
    const db = {
      runs: [],
      async batch(stmts) { const out = []; for (const st of stmts) { const r = st && st.run ? await st.run() : null; out.push(r && r.meta ? r : { success: true, ...(r || {}), meta: { changes: 1 } }); } return out; },
    prepare(sql) {
        seen.push(sql);
        const stmt = {
          bind() { return stmt; },
          async first() {
            // FBQ-12: the verified holder's text consent is granted in these fixtures.
            if (/FROM contact_consent(?:\s+c\s+INNER JOIN users u ON u\.id = c\.user_id)? WHERE (?:c\.)?user_id = \? AND (?:c\.)?channel = 'text' AND (?:c\.)?status = 'granted'/.test(sql)) return { ok: 1 };
            if (/FROM users WHERE phone/.test(sql)) return { id: 'u1' };
            return null;
          },
          async all() { return { results: /UNION SELECT user_id FROM contact_consent/.test(sql) ? (typeof user !== 'undefined' ? (user ? [{ id: user.id }] : []) : [{ id: 'u1' }]) : [] }; },
          async run() { return { success: true, meta: { changes: 1 } }; },
        };
        return stmt;
      },
    };
    await buildRouter(db).handle(inbound('done'), { ...TELNYX_ENV, DB: db });
    const q = seen.find((s) => /FROM commitment_checkins c\s+JOIN commitments m/.test(s));
    expect(q).toBeTruthy();
    expect(q).toMatch(/status = 'pending' AND c\.delivered_at IS NOT NULL/);
    expect(q).toMatch(/ORDER BY \(c\.status = 'pending'\) ASC/);
  });
});

// ── A reply never resurrects a word you set down (Contender #10) ──────────────
// release/pause/terminal-resolve cancel a commitment's WAITING check-ins
// (`IN ('pending','deferred','awaiting_time')`) but deliberately leave a nudge
// already DELIVERED (`status='sent'`, `responded_at` NULL) live. Without an
// `m.status='active'` guard on the inbound lookup, a late "done"/"3pm" reply to
// that stray sent row matches it and runs applyCheckinOutcome — re-activating a
// released rhythm + re-arming its next occurrence (or flipping a one-shot
// released→kept) and ringing the bro again on a word the person explicitly set
// down: the guilt-engine the design LAW forbids. This mirrors reconcileStrandedCheckins,
// which already scopes its resolve to active commitments.
//
// The double is guard-faithful: the JOIN lookup returns the row only when the SQL
// does NOT filter it out by `m.status='active'`. So with the guard present + a
// non-active parent → no open row → `no_open_checkin`, nothing written, no SMS.
// Reverting the guard (dropping `m.status = 'active'`) makes the double return the
// row → resolution + confirmation SMS fire → these assertions fail
// (proof-of-rejection, Standing Law 1).
function makeGuardFaithfulDB(open) {
  const runs = [];
  const db = {
    runs,
    async batch(stmts) { const out = []; for (const st of stmts) { const r = st && st.run ? await st.run() : null; out.push(r && r.meta ? r : { success: true, ...(r || {}), meta: { changes: 1 } }); } return out; },
    prepare(sql) {
      let params = [];
      const stmt = {
        bind(...a) { params = a; return stmt; },
        async first() {
          // FBQ-12: the verified holder's text consent is granted in these fixtures.
          if (/FROM contact_consent(?:\s+c\s+INNER JOIN users u ON u\.id = c\.user_id)? WHERE (?:c\.)?user_id = \? AND (?:c\.)?channel = 'text' AND (?:c\.)?status = 'granted'/.test(sql)) return { ok: 1 };
          if (/FROM users WHERE phone/.test(sql)) return { id: 'u1' };
          if (/FROM commitment_checkins c\s+JOIN commitments m/.test(sql)) {
            const guarded = /m\.status\s*=\s*'active'/.test(sql);
            if (guarded && open.commitment_status && open.commitment_status !== 'active') return null;
            return open;
          }
          if (/FROM accountability_streaks/.test(sql)) return null;
          if (/FROM commitment_checkins\s+WHERE commitment_id = \? AND status = 'pending'/.test(sql)) return null;
          return null;
        },
        async all() { return { results: /UNION SELECT user_id FROM contact_consent/.test(sql) ? (typeof user !== 'undefined' ? (user ? [{ id: user.id }] : []) : [{ id: 'u1' }]) : [] }; },
        async run() {
          runs.push({ sql, params });
          if (/INSERT INTO webhook_inbox/.test(sql)) return { success: true, meta: { changes: 1 } };
          return { success: true, meta: { changes: 1 } };
        },
      };
      return stmt;
    },
  };
  return db;
}

describe('inbound reply never resurrects a word the person set down', () => {
  afterEach(() => vi.restoreAllMocks());

  for (const status of ['released', 'paused', 'kept']) {
    it(`a "done" reply to a leftover sent row on a ${status} word resolves nothing (no re-nag)`, async () => {
      const fetchMock = vi.fn(async () => ({ ok: true }));
      vi.stubGlobal('fetch', fetchMock);
      const stray = {
        checkin_id: 'ci-stray', commitment_id: 'cm-stray', commitment_status: status,
        checkin_status: 'sent', recurrence: 'daily', timezone: 'UTC', local_time: null,
        channel: 'text', persona: 'ally',
      };
      const db = makeGuardFaithfulDB(stray);
      const res = await buildRouter(db).handle(inbound('done'), { ...TELNYX_ENV, DB: db });
      expect((await res.json()).action).toBe('no_open_checkin');
      // Nothing resolved, nothing re-pended, no confirmation SMS went out.
      expect(db.runs.some((x) => /UPDATE commitment_checkins/.test(x.sql))).toBe(false);
      expect(db.runs.some((x) => /UPDATE commitments SET status/.test(x.sql))).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  }

  it('an ACTIVE word still resolves a "done" reply (the guard does not over-block)', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const live = {
      checkin_id: 'ci-live', commitment_id: 'cm-live', commitment_status: 'active',
      checkin_status: 'sent', recurrence: 'none', timezone: 'UTC', local_time: null,
      channel: 'text', persona: 'ally',
    };
    const db = makeGuardFaithfulDB(live);
    const res = await buildRouter(db).handle(inbound('done'), { ...TELNYX_ENV, DB: db });
    expect((await res.json()).action).toBe('checkin_kept');
    expect(db.runs.some((x) => /UPDATE commitment_checkins/.test(x.sql) && x.params.includes('kept'))).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
