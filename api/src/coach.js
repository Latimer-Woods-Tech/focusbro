import { pageHead, pageNav } from './page-shell.js';
// ════════════════════════════════════════════════════════════
// FOCUSBRO — COACH ROSTER  (Contender track, issue #10, Phase A)
// ════════════════════════════════════════════════════════════
// The skeleton coach dashboard: an operator-facing, READ-ONLY view of the
// clients a coach supports and each client's kept-word momentum.
//
// A coach is any user who supports others. The full coach white-label —
// cadence/voice/script config, wholesale billing, the operator hierarchy —
// is Phase C, gated on the @latimer-woods-tech/operator UNBLOCK. This module
// deliberately stops at the skeleton: a consent-respecting roster link and a
// read-only view. It does NOT build a parallel billing or hierarchy system.
//
// CONSENT IS LOAD-BEARING: a coach cannot see a client's commitments or streak
// until the client accepts the invitation. Inviting only creates a `pending`
// link; the coach sees nothing about a person who has not opted in. This is the
// honest skeleton of the real onboarding Phase C will flesh out.
//
// THE DESIGN LAW (non-negotiable): never shame — and it applies to the coach's
// view too. A dashboard is exactly where a client's misses could get tallied
// into a "who's falling behind" list; that would be the guilt engine wearing a
// coach's hat. So this view shows KEPT-WORD momentum only. There is no miss
// count anywhere in the roster, by design — the same law that governs what the
// bro says to a client governs what a coach sees about them. Enforced by
// coach.test.js (banned-word + no-"AI" + no-clinical-claim assertions).
// ════════════════════════════════════════════════════════════

import { describeCadence, formatWhenLocal, STREAK_MILESTONES } from './accountability.js';
import { RETURN_NUDGE_QUIET_DAYS } from './checkins-cron.js';
import { buildWeeklyReport } from './report.js';
import { EVENTS } from './events.js';
import {
  MOMENTUM_WINDOW_DAYS,
  localDayInZone,
  bucketKeptByDay,
  sparklineBars,
  describePeakDay,
  buildMomentum as buildMomentumBlock,
} from './momentum.js';

// Re-exported so existing importers (and coach.test.js) keep their import path
// while the implementations live in the shared ./momentum.js engine.
export { MOMENTUM_WINDOW_DAYS, localDayInZone, bucketKeptByDay, sparklineBars };

/** Roster link states. A coach sees client data only in the `active` state. */
export const COACH_LINK_STATES = ['pending', 'active', 'declined', 'removed'];

const MAX_LABEL = 120;

/** Normalize/validate a coach's private label for a client (optional). */
export function normalizeClientLabel(label) {
  if (typeof label !== 'string') return '';
  return label.trim().slice(0, MAX_LABEL);
}

/** Basic email shape check — good enough to reject obvious junk before a lookup. */
export function looksLikeEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

/**
 * Whether a client has opted in to letting a coach hear their OWN WORDS — the
 * free-text they leave on a kept word. Accepting a coach shares kept-word
 * momentum (aggregate counts) by construction; a client's verbatim note is a
 * further, separate consent, gated by this flag. Default OFF: a missing row, a
 * `shared` of 0, or any read error all mean "do not share the words", so the
 * client's free-text can never leak to a coach by accident.
 * @param {object} env  Worker env (env.DB)
 * @param {string} userId  the client's user id
 * @returns {Promise<boolean>}
 */
export async function getNoteSharingOptIn(env, userId) {
  try {
    const row = await env.DB.prepare(
      `SELECT shared FROM coach_note_consent WHERE user_id = ?`
    ).bind(userId).first();
    return !!(row && Number(row.shared) === 1);
  } catch {
    return false;
  }
}

// ── ROSTER COPY ENGINE ───────────────────────────────────────
// Every string a coach reads about a client is warm and momentum-framed.
// We celebrate kept words; we never surface a failure tally. On a fresh or
// reset streak it reads as an open page, never "this one is slipping."

/** Header subtitle for the dashboard — sets the tone for the whole view. */
export function dashboardIntroCopy() {
  return 'The people you show up for, and the words they’re keeping. Cheer the wins; the rest just means the next one’s ahead.';
}

/** Warm one-line status for a single client, framed by kept-word momentum. */
export function clientStatusLine({ streak } = {}) {
  const cur = Number(streak?.current_streak) || 0;
  const best = Number(streak?.longest_streak) || 0;
  if (cur === 0) {
    return best > 0
      ? 'Open page right now — a strong run already logged and the next one ahead.'
      : 'Just getting started — a clean page to build on.';
  }
  const bestPart = best > cur ? ` (their best is ${best})` : '';
  return `${cur} kept word${cur === 1 ? '' : 's'} in a row${bestPart} — real momentum.`;
}

/** Shown when a coach's roster has no active clients yet. */
export function rosterEmptyCopy() {
  return 'No one on your roster yet. Invite someone you support by their email — they’ll get to accept before you see anything.';
}

/** Status text for an invitation the client hasn’t answered yet. */
export function invitePendingCopy() {
  return 'Invited — waiting for them to accept. No rush, and nothing to see until they do.';
}

/** Confirmation copy after a coach sends an invitation. */
export function inviteSentCopy({ email } = {}) {
  const who = email ? ` to ${email}` : '';
  return `Invitation sent${who}. They choose whether to opt in — you’ll see their kept-word momentum once they accept.`;
}

/**
 * Header copy for the client-rhythm panel. A cadence view shows WHEN a person
 * asked the bro to show up — the shape of their commitment, never a scorecard.
 */
export function rhythmIntroCopy() {
  return 'The rhythm they set for themselves — the times they’ve asked the bro to show up.';
}

/** Shown in the rhythm panel when an active client has no live commitments. */
export function rhythmEmptyCopy() {
  return 'Nothing on the books right now — a clear page, ready for their next word.';
}

/**
 * Warm "next time the bro shows up" line for a single active commitment. The
 * whole product thesis is a companion who shows up ON A SCHEDULE, so a coach
 * should see the CONCRETE next occurrence — "Next up tomorrow at 8:40 AM" — not
 * just the abstract cadence. DESIGN LAW: this reads only an OUTSTANDING (future)
 * check-in — a moment the bro is about to keep — so it is momentum by
 * construction and can never surface a miss. When nothing is scheduled yet (a
 * one-time word already answered, or a rhythm the cron is about to re-arm), it
 * stays warm and forward-looking, never "overdue".
 * @param {object} p { iso, timezone, nowISO }
 * @returns {string}
 */
export function nextCheckinCopy({ iso, timezone, nowISO } = {}) {
  if (iso && !Number.isNaN(Date.parse(iso))) {
    return `Next up ${formatWhenLocal(iso, timezone, nowISO)}`;
  }
  return 'Next check-in lining up.';
}

/**
 * The warm coach-voice "door held open" line for a client whose soonest
 * outstanding check-in time has already passed but is still open. Third-person
 * twin of me.js `listNextCheckinWaitingCopy` — the whole point is that time
 * passing is not failure here, so this is NEVER "late"/"overdue"/a miss.
 * @returns {string}
 */
export function rosterNextCheckinWaitingCopy() {
  return 'Still here whenever they’re ready';
}

/**
 * At-a-glance next-check-in line for a client on the coach ROSTER (not the
 * drill-in rhythm panel). The whole product thesis is a companion who shows up
 * ON A SCHEDULE, so a coach should see the soonest concrete moment the bro will
 * next keep a word for THIS client across their whole roster — not only by
 * opening "View rhythm" one client at a time (R-224). This is the coach-side
 * twin of the person's own at-a-glance next check-in (R-233).
 *
 * DESIGN LAW, by construction: the caller only ever passes an OUTSTANDING
 * check-in (pending/sent/deferred) that belongs to an ACTIVE commitment — a
 * future moment about to be KEPT, never a miss. When that moment has already
 * passed but is still open, this reads as a warm "still here whenever they're
 * ready" (the door held open), NEVER "late"/"overdue". Nothing queued → '' so
 * the at-a-glance card stays clean (the drill-in rhythm view carries per-word
 * detail).
 * @param {object} p { iso, timezone, nowISO }
 * @returns {string} rendered line, or '' when there is nothing outstanding
 */
export function rosterNextCheckinLine({ iso, timezone, nowISO } = {}) {
  if (!iso || Number.isNaN(Date.parse(iso))) return '';
  const now = nowISO && !Number.isNaN(Date.parse(nowISO)) ? Date.parse(nowISO) : Date.now();
  if (Date.parse(iso) <= now) return rosterNextCheckinWaitingCopy();
  return nextCheckinCopy({ iso, timezone, nowISO });
}

/**
 * The next-check-in label for a single active commitment on the coach's
 * client-DETAIL rhythm panel (GET /api/coach/clients/:id → active_commitments,
 * rendered by index.js renderRhythm). The drill-in twin of the person's own
 * per-word detail line (me.js `renderDetail`): the caller passes the soonest
 * OUTSTANDING check-in (pending/sent/deferred/awaiting_time), which — because a
 * slipped, quiet-hours-, or night-deferred delivery is left pending with its
 * `scheduled_for` UNCHANGED (in the past) — CAN already be past. When it is,
 * this reads as the warm "still here whenever they're ready" (the door held
 * open), NEVER a stale past time that would read as the ally having no-showed on
 * that word — exactly the reliability-undermining signal THE DESIGN LAW forbids.
 * A future moment is still named outright; nothing queued falls to
 * nextCheckinCopy's "lining up" line.
 *
 * Reuses rosterNextCheckinWaitingCopy() (the passed-but-open line) and
 * nextCheckinCopy() (the future / nothing-queued lines) verbatim so the coach
 * ROSTER (rosterNextCheckinLine), this DETAIL label, and the person's own detail
 * panel can never diverge on how a held-open check-in reads — one source of
 * truth per THE DESIGN LAW (Contender #10, Phase A). Unlike rosterNextCheckinLine
 * (which returns '' when nothing is queued so the at-a-glance card stays clean),
 * the detail panel keeps the warm "Next check-in lining up." for a commitment the
 * cron is about to re-arm.
 * @param {object} p { iso, timezone, nowISO }
 * @returns {string}
 */
export function detailNextCheckinCopy({ iso, timezone, nowISO } = {}) {
  if (iso && !Number.isNaN(Date.parse(iso))) {
    const now = nowISO && !Number.isNaN(Date.parse(nowISO)) ? Date.parse(nowISO) : Date.now();
    if (Date.parse(iso) <= now) return rosterNextCheckinWaitingCopy();
  }
  return nextCheckinCopy({ iso, timezone, nowISO });
}

// ── RE-ENGAGEMENT CUE (the operator-side twin of the return nudge) ─
// The product already reaches out to a person who has gone quiet across the
// whole app on its own (the return nudge — Wingspan W4 / #40). A human coach
// does the SAME thing by hand between sessions; this gives them the cue to add
// their personal touch at the same moment the automated nudge fires. It rides
// the exact dormancy threshold as the return nudge (RETURN_NUDGE_QUIET_DAYS) so
// the two signals can never drift apart.
//
// DESIGN LAW, by construction: quiet is NEVER a delinquency flag here. The cue
// exists only to open a warm connection — "a good moment to reach out" — and
// names nothing about what wasn't done. A brand-new client with no activity yet
// is a clean page, not a quiet one, and is never flagged (the roster query only
// surfaces clients who WERE here and have since gone quiet).

/** Days of app-wide silence before a coach sees the reach-out cue — the same
 * dormancy line the automated return nudge uses, so they move together. */
export const COACH_REACH_OUT_QUIET_DAYS = RETURN_NUDGE_QUIET_DAYS;

/**
 * The warm coach-voice cue for an active client who has gone quiet across the
 * app for at least COACH_REACH_OUT_QUIET_DAYS. Returns '' below that line (and
 * for missing/garbage input) so a card only ever carries the cue when there is
 * genuinely a quiet stretch to answer — never for a client who is simply new or
 * currently active. Purely an invitation to connect; it says nothing about a
 * gap, a miss, or a lapse, for the coach or the client.
 * @param {object} p { quietDays }
 * @returns {string} the cue, or '' when there is nothing to surface
 */
export function reachOutCueCopy({ quietDays } = {}) {
  const n = Number(quietDays);
  if (!Number.isFinite(n) || n < COACH_REACH_OUT_QUIET_DAYS) return '';
  return 'A quiet stretch lately — a warm moment to reach out and let them know you’re in their corner.';
}

// ── "BACK AND MOVING" CELEBRATION (the positive twin of the reach-out cue) ─
// The reach-out cue (above) is the *worried* half of the operator-side return
// loop: it marks who has gone quiet so a coach can add their personal touch at
// the moment the automated nudge fires. This is its *joyful* half — the coach
// mirror of the person-side nudged-back welcome (`/me/`, R-249): when a client
// the bro reached out to during a quiet stretch has come back and is moving
// again, the roster celebrates it, so the coach reconnects at the good moment,
// not only the worried one.
//
// DESIGN LAW, by construction: this ONLY ever fires on a return, and the copy
// celebrates the return itself — it names no gap, no absence, nothing owed. The
// two cues are exact complements on ONE dormancy line (COACH_REACH_OUT_QUIET_DAYS):
// reach-out marks the currently-quiet; "back" marks the once-quiet-now-active who
// were nudged in between — a client can never carry both at once.

/**
 * The warm coach-voice cue for an active client who was reached out to during a
 * quiet stretch and has since come back and been active again. Returns '' unless
 * the caller passes an explicit `back: true` (the roster query owns the decision;
 * any falsy/garbage input is silent) so a card only ever carries this on a
 * genuine return. Purely a celebration and an invitation to reconnect; it names
 * nothing about the gap that preceded the return.
 * @param {object} p { back }
 * @returns {string} the cue, or '' when there is nothing to celebrate
 */
export function backAfterReachCopy({ back } = {}) {
  if (back !== true) return '';
  return 'Back and moving again — a great moment to tell them you noticed, and that you’re glad they’re here.';
}

// ── "JUST WELCOMED BACK" CUE — the operator-roster twin of the reach-out ────
// The bro's return nudge fires automatically the moment an active person has
// been quiet for a stretch (`runReturnNudges` → a RETURN_NUDGE_SENT marker). Off
// the roster that outreach was invisible to the coach: the automated warm hello
// went out and the coach never knew to add their own. This is that signal on the
// operator-backed roster — WHICH of the coach's people the bro just reached out
// to, so the coach can pile their personal touch onto the automated one at the
// good moment. It reads the RETURN_NUDGE_SENT marker only (see the roster query),
// never who did or didn't answer it.
//
// DESIGN LAW, by construction: this fires ONLY on a fresh outreach and the copy
// celebrates the reconnection — it names no quiet stretch, no gap, no count, and
// nothing owed. It returns '' whenever there is no recent outreach, so a card
// carries it only while the moment is live — never as a "this one went quiet"
// prompt. It is the joyful twin of the person-side welcome and sits beside any
// other cue on the card.

/** Trailing window (days) the roster's "just welcomed back" cue looks back over
 * for a RETURN_NUDGE_SENT outreach — matches the roster's other trailing windows. */
export const WELCOMED_BACK_WINDOW_DAYS = 7;

/**
 * The warm coach-voice cue for an active client the bro's return nudge just
 * reached out to (a RETURN_NUDGE_SENT inside {@link WELCOMED_BACK_WINDOW_DAYS}).
 * Returns '' unless the caller passes an explicit `welcomed: true` (the roster
 * query owns the decision; any falsy/garbage input is silent) so a card only
 * ever carries it while the outreach is live. Purely a celebration and an
 * invitation to reconnect; it names nothing about the quiet stretch that
 * preceded the outreach.
 * @param {object} p { welcomed }
 * @returns {string} the cue, or '' when there is no recent outreach to add to
 */
export function coachWelcomedBackCopy({ welcomed } = {}) {
  if (welcomed !== true) return '';
  return 'The bro just reached out with a warm hello to reconnect — a lovely moment to add your own note and let them know you’re in their corner.';
}

// ── KEPT-WORD MILESTONE CUE (the coach twin of the person-side badge) ──────
// The person's own /me/ streak card shows a discrete "you just reached it"
// badge the moment a kept-word run crosses a meaningful count (3/7/14/30/100 —
// R-255, `milestoneCopy`). This is its operator mirror: when a client's current
// kept-word run is EXACTLY at one of those counts, the roster surfaces a warm
// coach-voice cue so the coach can send a word at the moment it lands. It reads
// the streak already loaded for the card — no extra query, no schema change.
//
// DESIGN LAW, by construction: this reads `current_streak` (kept words ONLY),
// fires exactly at a milestone and returns '' everywhere else, and names only
// the count reached and the invitation to celebrate — never a gap, a distance
// to the next milestone, a "not there yet", or anything owed. Between milestones
// the card carries nothing, so it is never a "this one is slipping" prompt. It
// is independent of the reach-out / back-and-moving cues — a milestone is its
// own good news and can sit beside any of them.

/**
 * The warm coach-voice cue for an active client whose CURRENT kept-word run has
 * just crossed a milestone ({@link STREAK_MILESTONES}). Returns '' unless the
 * current streak is exactly a milestone value, so a card only ever carries it at
 * the moment the count lands. Purely a celebration and an invitation to send a
 * word; it names the count reached and nothing about a gap or a distance to go.
 * @param {object} p { streak } — the client streak row ({ current_streak })
 * @returns {string} the cue, or '' when the run is not exactly at a milestone
 */
export function clientMilestoneCopy({ streak } = {}) {
  const cur = Number(streak?.current_streak) || 0;
  if (!STREAK_MILESTONES.includes(cur)) return '';
  return `🎯 ${cur} kept words in a row — a milestone just landed. A great moment to send a word.`;
}

// ── "NEW PERSONAL BEST" CUE (the coach twin of the person-side best-run badge) ─
// The person's own /me/ streak card shows a "you're at your best" badge the moment
// their CURRENT kept-word run becomes the longest they've ever kept going
// (`personalBestCopy`, cur >= 2 && cur === longest). This is its operator mirror:
// when a client is setting a fresh all-time record right now, the roster surfaces a
// warm coach-voice cue so the coach can send a word at the peak — the single
// highest-value moment to reach out. It reads the streak already loaded for the
// card (current + longest) — no extra query, no schema change.
//
// PURELY ADDITIVE, by construction: it fires ONLY when the record run is NOT itself
// on a fixed milestone rung (3/7/14/30/100). Those exact counts are already
// celebrated by `clientMilestoneCopy`, so this cue can never stack a second
// celebration on the same card — it fills only the BETWEEN-milestone records
// (5, 6, 8, 9, 11, …) that the milestone cue leaves silent. The two are exact
// complements: at any all-time-best moment exactly one of them speaks, and every
// such moment is now covered.
//
// DESIGN LAW, by construction: this reads `current_streak` / `longest_streak`
// (kept words ONLY), fires exactly at an all-time-best moment, and names only the
// record reached and the invitation to celebrate — never a gap, a distance to the
// next mark, a "not there yet", or anything owed. It returns '' everywhere else,
// so between records the card carries nothing and it is never a "this one is
// slipping" prompt. Independent of the milestone / return / moving cues — a
// personal best is its own good news and can sit beside any of them.

/**
 * The warm coach-voice cue for an active client whose CURRENT kept-word run is a
 * fresh all-time best ({@link personalBestCopy}'s condition: `cur >= 2 &&
 * cur === longest`) that is NOT already a fixed milestone rung
 * ({@link STREAK_MILESTONES}, celebrated by {@link clientMilestoneCopy}). Returns
 * '' unless that holds, so a card carries it ONLY at a genuine between-milestone
 * record and never doubles up with the milestone cue. Purely a celebration and an
 * invitation to send a word; it names the record reached and nothing about a gap.
 * @param {object} p { streak } — the client streak row ({ current_streak, longest_streak })
 * @returns {string} the cue, or '' when the run is not a between-milestone all-time best
 */
export function clientPersonalBestCopy({ streak } = {}) {
  const cur = Number(streak?.current_streak) || 0;
  const best = Number(streak?.longest_streak) || 0;
  if (cur < 2 || cur !== best) return '';
  if (STREAK_MILESTONES.includes(cur)) return ''; // the milestone cue already owns this moment
  return `🏆 A new personal best — ${cur} kept words in a row, the most they’ve ever strung together. A perfect moment to send a word.`;
}

// ── "SHARES THEIR REFLECTIONS" INDICATOR (client-controlled, opt-in) ─────────
// R-267 lets a client choose to share their OWN WORDS — the free-text they leave
// on a kept word — with their coach (default OFF; the client toggles it from
// /me/, `coach_note_consent`). Once shared, those words already reach the coach
// inside the between-session note (buildClientNote, gated on getNoteSharingOptIn).
// But whether a client has opened their words is otherwise invisible on the
// roster — a coach can only infer it by opening each client's note and noticing
// words are (or aren't) there. This surfaces the client's OWN choice at a glance:
// a warm, momentum-framed cue on the roster card when a client has chosen to let
// the coach hear their voice, so the coach knows to look for it and can honor
// the openness. It reads only the consent flag the roster query already resolves
// — never the words themselves.
//
// DESIGN LAW, by construction: this reflects a client's affirmative, reversible
// choice to open up — never a demand, a tally, or a judgement. It says nothing
// when a client has NOT shared (silence is the neutral default, never framed as
// "they're holding back"); it never quotes or scans the words (they own their
// words); it celebrates the openness and names no count and no gap.

/**
 * The warm roster cue for an active client who has opted in to sharing their own
 * words (their kept-word notes) with the coach. Returns '' unless `shares` is
 * exactly true, so a card carries it ONLY for a client who chose to open up —
 * never for one who has not (that is the neutral default, never surfaced as a
 * withholding). Purely names the client's openness and invites the coach to
 * receive it; no count, no gap, no judgement.
 * @param {object} p { shares } — true iff the client opted in (getNoteSharingOptIn)
 * @returns {string} the cue, or '' when the client has not opted in
 */
export function clientSharesReflectionsCopy({ shares } = {}) {
  if (shares !== true) return '';
  return '💬 They’re sharing their own words with you — you’ll find them in this week’s note.';
}

// ── COACH-VISIBLE WEEKLY SNAPSHOT (the coach-proof report, operator side) ────
// A person can generate a /me/report and copy/paste or mail it to their coach.
// This surfaces the SAME seven-day kept-word summary natively on the coach's
// client view, so a report becomes coach-visible without the person having to
// hand it over by hand — the concrete surface the Phase 3 coach-GTM gate ("≥5
// real coach-visible reports", docs/IMPROVEMENT_PLAN.md L5) needs. The numbers
// come from the SAME pure buildWeeklyReport the person's own report uses, so a
// coach's "this week" count can never drift from what the client sees; only the
// VOICE differs — these two helpers re-frame the report's second-person headline
// and mutual-accountability line into the coach's third person.
//
// DESIGN LAW, by construction: buildWeeklyReport buckets KEPT instants only and
// counts the ally's own showings-up — never a client's misses. A quiet week is a
// clean page here exactly as it is on the person's report, never a shortfall.

/**
 * The coach-voice one-line summary of a client's last seven days of KEPT words —
 * the third-person twin of report.js `reportHeadlineCopy`. Kept-word framed: the
 * count is only ever the wins, and a quiet week reads as a clean page, never a
 * gap. Always non-empty so it can anchor the client-detail "this week" block.
 * @param {object} p { keptThisWeek }
 * @returns {string}
 */
export function clientWeeklyKeptCopy({ keptThisWeek = 0 } = {}) {
  const n = Number(keptThisWeek) || 0;
  if (n <= 0) {
    return 'A quiet week so far — a clean page. Their next kept word lands right here.';
  }
  return `This week: ${n} kept word${n === 1 ? '' : 's'}.`;
}

/**
 * The coach-voice mutual-accountability line — the third-person twin of report.js
 * `showedUpCopy`: how many times FocusBro itself showed up for this client over
 * the last seven days (the check-ins it delivered when it said it would). Counts
 * the ALLY keeping its word, never the client's outcomes, so it can only read as
 * support. Returns '' when the bro has not had a moment to show up yet this week —
 * a quiet page, nothing to celebrate and nothing to apologise for.
 * @param {object} p { showedUp }
 * @returns {string}
 */
export function clientWeeklyShowedUpCopy({ showedUp = 0 } = {}) {
  const n = Number(showedUp) || 0;
  if (n <= 0) return '';
  return `FocusBro showed up for them ${n} time${n === 1 ? '' : 's'} this week — the bro kept its word too.`;
}

/**
 * The coach-voice "actively in it" line — the third-person read of the client's
 * "I'm on it" third answers this week (recorded `commitment_snooze` events,
 * R-278; now surfaced instead of only counted). The snooze is the single
 * most-engaged reply on the two-way channel: the client picked up the check-in
 * and chose to stay with the word rather than resolve it either way. Surfacing
 * it gives a coach the one signal a low kept-count can hide — that a quiet client
 * is still IN it — so a clean-page week never reads as a disengaged one.
 *
 * DESIGN LAW, by construction: a snooze is never a resolution and never a miss
 * (events.js keeps it out of `resolved`), so this line can only ever count
 * lean-ins. It celebrates the client showing up to the conversation; it never
 * tallies, names, or hints at a miss. Returns '' when there are none yet this
 * week — a quiet page, nothing to celebrate and nothing to apologise for, exactly
 * like clientWeeklyShowedUpCopy.
 * @param {object} p { snoozedThisWeek }
 * @returns {string}
 */
export function clientWeeklyEngagedCopy({ snoozedThisWeek = 0 } = {}) {
  const n = Number(snoozedThisWeek) || 0;
  if (n <= 0) return '';
  return `They leaned in ${n} time${n === 1 ? '' : 's'} this week — every “I’m on it” is them staying with it.`;
}

/** Trailing-window (days) the roster's at-a-glance "leaning in" cue looks back over. */
export const ROSTER_ENGAGED_WINDOW_DAYS = 7;

/**
 * The at-a-glance ROSTER twin of `clientWeeklyEngagedCopy` — a NON-numeric,
 * boolean "leaning in" cue for a coach scanning the whole roster to decide who
 * to reach out to. `clientWeeklyEngagedCopy` (the detail view) carries the exact
 * lean-in COUNT; the roster, like every other at-a-glance cue here (reach-out,
 * back-and-moving, shares-reflections), stays non-numeric so the triage glance
 * never drifts from — or contradicts — the exact number on the detail page.
 *
 * The gap it closes: two clients can BOTH read "a clean page, 0 kept words in a
 * row" on the roster, yet one has been answering "I'm on it" all week (engaged,
 * just hasn't resolved) while the other has gone silent. Without this the coach
 * triages them identically and reaches out with the wrong tone. This cue lets a
 * coach tell an engaged-but-unresolved client from a truly-quiet one at a glance
 * — the same signal R-279 added to the detail view, now on the surface where the
 * reach-out decision is actually made.
 *
 * DESIGN LAW, by construction: a snooze is never a resolution and never a miss
 * (events.js keeps it out of `resolved`), so this cue can only ever surface a
 * lean-in — it celebrates the client staying with the word, never tallies,
 * names, or hints at a miss. Returns '' when the client has not leaned in inside
 * the window — a clean card, exactly like the other roster cues.
 * @param {object} p { engaged } — truthy when ≥1 lean-in inside the window
 * @returns {string}
 */
export function clientRosterEngagedCopy({ engaged } = {}) {
  if (engaged !== true) return '';
  return 'Leaning in this week — they’re staying with their words. 💪';
}

/**
 * Whether an active client is MOVING this week — at least one kept word inside
 * the trailing {@link ROSTER_ENGAGED_WINDOW_DAYS} days, read straight off the
 * kept-word momentum block already built for the card. This is the operator
 * dashboard's twin of the Phase-A `engaged_this_week` rung: Phase A reads the
 * two-way "I'm on it" lean-in off the snooze channel; the operator-backed roster
 * has no such channel wired, so it derives live engagement from the momentum it
 * already computes — no extra query, engine-independent.
 *
 * DESIGN LAW, by construction: momentum.js buckets `status='kept'` instants ONLY,
 * so this reads the PRESENCE of wins and nothing else — never a miss, a gap, or a
 * quiet stretch. A client with no kept word in the window is simply not "moving
 * this week": that is the neutral default (a clean, calm card), never surfaced as
 * falling behind. Pure.
 * @param {object} momentum a built momentum block ({ buckets: Array<{count:number}> })
 * @param {object} [p]
 * @param {number} [p.windowDays=ROSTER_ENGAGED_WINDOW_DAYS] trailing days to read
 * @returns {boolean} true iff ≥1 kept word landed inside the window
 */
export function momentumMovingThisWeek(momentum, { windowDays = ROSTER_ENGAGED_WINDOW_DAYS } = {}) {
  const buckets = momentum && Array.isArray(momentum.buckets) ? momentum.buckets : [];
  if (!buckets.length) return false;
  const n = Math.max(1, Math.floor(windowDays) || ROSTER_ENGAGED_WINDOW_DAYS);
  let kept = 0;
  for (const b of buckets.slice(-n)) kept += Number(b && b.count) || 0;
  return kept > 0;
}

/**
 * The at-a-glance ROSTER cue for an active client who is MOVING this week — the
 * operator-dashboard twin of Phase A's `clientRosterEngagedCopy`. Where the
 * Phase-A cue celebrates a lean-in on the two-way channel, this celebrates kept
 * words actually landing this week, read off the momentum the card already
 * carries. Non-numeric like every roster cue, so the glance never drifts from —
 * or contradicts — the exact sparkline beside it. Returns '' unless `moving` is
 * exactly true.
 *
 * DESIGN LAW, by construction: it can only ever name the PRESENCE of kept words —
 * never a count, a distance to go, or a quiet day. A client not moving this week
 * gets '' (a clean card, the neutral default), never a "slowing down" line.
 * @param {object} p { moving } — true iff ≥1 kept word this week (momentumMovingThisWeek)
 * @returns {string} the cue, or '' when there is no kept word this week
 */
export function clientMovingThisWeekCopy({ moving } = {}) {
  if (moving !== true) return '';
  return 'Moving this week — kept words are landing. A lovely moment to cheer them on. 🌱';
}

/**
 * Warm triage weight for ORDERING an active client on the roster — the number
 * that decides how high a card floats, never a number a coach ever sees. The
 * roster is where a coach scans top-down to decide WHO to reach out to, yet
 * every card carried its cue while the ORDER stayed frozen (most-recent-invite
 * first), so the two clients a touch would help most could sit anywhere. This
 * floats them to where the eye lands first, using ONLY the signals already
 * resolved on the entry:
 *   +2  a reach-out cue is live — the client has gone quiet and a warm note
 *       would land now (the exact `reach_out_line` the reach-out cue sets);
 *   +1  a live celebration MOMENT — a kept-word milestone just landed
 *       (`milestone_line`, clientMilestoneCopy) or the client just came back and
 *       is moving again (`back_line`, backAfterReachCopy). Both cues literally
 *       read "a great moment to send a word / reconnect", so — like the reach-out
 *       and leaning-in cues — the card should surface WHILE that moment is live,
 *       not sit frozen at its invite-recency spot where a top-down scan scrolls
 *       past it. Counted once (the two are one warm-moment dimension, and a
 *       returning client's restarted run never also lands on a milestone), so it
 *       can never out-weigh a client who has gone quiet;
 *   +1  the client is leaning in but unresolved this week (`engaged_this_week`)
 *       — reinforce while they are still in it.
 *
 * DESIGN LAW, by construction: every input is an INVITATION to connect — a quiet
 * client to reach, a milestone or a return to celebrate, an engaged one to cheer
 * on — never a miss, never a failure ranking. A calm, clean-page client simply
 * scores 0 and keeps its natural spot;
 * it is never demoted FOR being calm, never annotated, never flagged. The weight
 * is internal only (never serialized), so no visible copy ever tallies anything.
 * @param {object} entry a resolved active roster entry
 * @returns {number} higher = surfaces sooner
 */
export function rosterTriageRank(entry = {}) {
  let rank = 0;
  if (entry && entry.reach_out_line) rank += 2;
  if (entry && (entry.milestone_line || entry.back_line)) rank += 1;
  if (entry && entry.engaged_this_week === true) rank += 1;
  return rank;
}

// ── BETWEEN-SESSION NOTE (the coach's copy/share artifact) ───────────────────
// The weekly snapshot above lets a coach SEE where a client's week stands. This
// turns that same seven-day picture into a ready-to-send, copy-pasteable note a
// coach can drop into a text or email BETWEEN sessions — the leverage artifact
// the whole coach-operator channel is about (issue #10: "the coach gets the
// dashboard and keeps the client"). It reads in the client's own second person,
// so the coach can send it as-is or personalise it first.
//
// DESIGN LAW, by construction: it is built from the SAME kept-word-framed
// buildWeeklyReport as everything else on this surface. It celebrates kept words
// and the ally's showings-up; it never tallies, names, or hints at a miss. A
// quiet week reads as a clean page — an open door, never "you fell behind." No
// "AI", no clinical/treatment claim.

/**
 * The warm, second-person kept-word line at the heart of the between-session
 * note. Kept-word framed: a quiet week is a clean page (an open door), never a
 * shortfall, and the count is only ever the wins. Always a non-empty string.
 * The first character is capitalised so the line stands on its own.
 * @param {object} p { keptThisWeek }
 * @returns {string}
 */
export function clientNoteKeptCopy({ keptThisWeek = 0 } = {}) {
  const n = Number(keptThisWeek) || 0;
  const s = n <= 0
    ? 'a quiet week so far — and that’s a clean page, not a mark against you. Whenever you’re ready for your next word, I’m right here for it.'
    : `you kept ${n} word${n === 1 ? '' : 's'} this week — that’s you showing up for yourself, and it’s really good to see.`;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * A warm "strongest day" callout for the note's momentum shape — the piece the
 * sparkline can't say: WHICH day the window peaked, and how many words were kept
 * then. Second person, in the client's voice, so it can sit straight under the
 * sparkline line in the between-session note. Shown only for a genuine standout
 * (a day with 2+ kept), so a week whose kept days are all singles — or a quiet
 * week — never gets an arbitrary "best day". Anti-shame by construction, the
 * same law as detailPeakDayCopy: it celebrates a high point and never sets it
 * against now — "so far" frames the mark as still open to being beaten, never
 * "you were better before". Returns '' when there is no standout to name.
 * @param {object} p { count, whenPhrase } peak.count and describePeakDay(peak.date)
 * @returns {string}
 */
export function clientNotePeakDayCopy({ count, whenPhrase } = {}) {
  const n = Number(count) || 0;
  const when = typeof whenPhrase === 'string' ? whenPhrase.trim() : '';
  if (n < 2 || !when) return '';
  return `Your strongest day so far: ${when} — ${n} words kept. 🔥`;
}

/**
 * The framing label for the client's OWN WORDS inside the between-session note —
 * the coach reflecting a win back to the client in the client's own voice. This
 * label is the ONLY part scanned by the copy-law battery; the client's note
 * itself is rendered verbatim beside it and is never scanned (they own their
 * words, however they chose to phrase them). Kept-word framed and celebratory by
 * construction: it can only ever introduce a word the client KEPT, never a miss.
 * @returns {string}
 */
export function clientNoteOwnWordsLabelCopy() {
  return 'In your own words, from a word you kept this week';
}

/**
 * Build the plain-text between-session note a coach can copy and send a client.
 * Second person, no markup — ready to paste into a text or email. Assembled
 * purely from a buildWeeklyReport() result (report.js), so its counts can never
 * drift from what the client sees on their own /me/report or the coach sees in
 * the "this week" snapshot.
 *
 * DESIGN LAW: every line here is a kept word, a milestone reached, or the next
 * moment the bro will show up — never a miss. The milestone line rides straight
 * from the report (present only AT a milestone) and the upcoming-word line reads
 * only a future, about-to-be-kept check-in.
 *
 * @param {object} weekly  a buildWeeklyReport() result
 * @param {object} [opts]  { label, peakDayName } roster label (used as a first
 *   name) + the already-resolved describePeakDay() phrase for the momentum peak,
 *   passed from the route so the "today"/"yesterday"/weekday anchor matches the
 *   exact nowISO the buckets were built with.
 * @returns {string}
 */
export function buildClientNote(weekly, { label = '', peakDayName = '' } = {}) {
  const w = (weekly && typeof weekly === 'object') ? weekly : {};
  const name = normalizeClientLabel(label);
  const kept = Number(w.kept_this_week) || 0;

  const lines = [];
  lines.push(`Hi${name ? ' ' + name : ''} — a quick note between our sessions.`);
  lines.push('');
  lines.push(clientNoteKeptCopy({ keptThisWeek: kept }));
  // The client's OWN WORDS, read back to them: the most recent word they kept
  // WITH a note, in their own voice. Present ONLY when the client opted in to
  // sharing their words with a coach (the route resolves the note behind
  // getNoteSharingOptIn and passes it into buildWeeklyReport as `latestNote`,
  // so `kept_note` is null here without consent) — a strictly additive line.
  // DESIGN LAW: buildWeeklyReport derives kept_note from a KEPT-only scan, so
  // this can only ever quote a word the client kept; the words are rendered
  // verbatim, framed by the copy-law-scanned label, never tallied or judged.
  const keptNote = (w.kept_note && typeof w.kept_note === 'object') ? w.kept_note : null;
  const ownWords = keptNote && typeof keptNote.note === 'string' ? keptNote.note.trim() : '';
  if (ownWords) {
    lines.push(`${clientNoteOwnWordsLabelCopy()}: “${ownWords}”`);
  }
  // The week's SHAPE, not just its count: the same kept-per-day sparkline the
  // person sees on /me/report, dropped into the note as plain text so a coach's
  // between-session message carries the momentum picture, not a bare number.
  // Anti-shame by construction — momentum.js buckets KEPT instants only, so a
  // quiet day is the shortest baseline glyph (the absence of a win), never a
  // miss mark; "taller means more words kept" names only the wins. Guarded the
  // same way report.js guards it, so a garbage/empty weekly simply omits it.
  const momentum = (w.momentum && typeof w.momentum === 'object') ? w.momentum : null;
  if (momentum && momentum.sparkline) {
    const days = Number(momentum.days) || MOMENTUM_WINDOW_DAYS;
    lines.push(`Here’s the shape of your last ${days} days — taller means more words kept: ${momentum.sparkline}`);
    // A warm anchor for that shape: WHICH day it peaked, in the same words the
    // detail view uses. Rides on the sparkline (only when there's a shape to
    // name) and is itself gated on a genuine standout, so a flat/quiet window
    // adds nothing — the absence of a callout, never a low-day note.
    const peakLine = clientNotePeakDayCopy({
      count: momentum.peak && momentum.peak.count,
      whenPhrase: peakDayName,
    });
    if (peakLine) lines.push(peakLine);
  }
  // The milestone line is already anti-shame by construction (present only when
  // the current kept-word run is exactly at a milestone; '' otherwise), so a
  // between-milestone week carries nothing rather than a "not there yet" line.
  if (w.milestone) lines.push(w.milestone);
  // The soonest still-open check-in across the client's active rhythms — the
  // concrete next moment the bro shows up. The endpoint feeds this from
  // OUTSTANDING check-ins only (pending/sent/deferred), so it is momentum by
  // construction: a moment about to be kept, never a resolved miss. It may sit
  // slightly in the past but still open, and the copy stays forward-looking
  // ("I’ll be there for it") — never "overdue".
  const rhythms = Array.isArray(w.rhythms) ? w.rhythms : [];
  const upcoming = rhythms
    .filter((r) => r && r.next_checkin && !Number.isNaN(Date.parse(r.next_checkin)))
    .sort((a, b) => Date.parse(a.next_checkin) - Date.parse(b.next_checkin))[0];
  if (upcoming && upcoming.title) {
    const cadence = upcoming.cadence ? ` — ${upcoming.cadence}` : '';
    lines.push(`You’ve got "${upcoming.title}" on the books${cadence}. I’ll be there for it.`);
  }
  lines.push('');
  lines.push('I’m in your corner — talk soon.');
  lines.push('');
  lines.push('— sent with FocusBro (focusbro.net)');
  return lines.join('\n').replace(/\n{3,}/g, '\n\n');
}

// ── WEEKLY HOMECOMING DIGEST (the batched, between-session twin of the cues) ─
// The reach-out cue and "back and moving" celebration above are LIVE, per-client
// signals that live on the roster card. A coach preparing for a between-session
// review also wants the batched roll-up: over the past week, WHICH of the people
// they support went quiet and have come back. This is that digest — one warm,
// glanceable line the coach can carry into the review.
//
// DESIGN LAW, by construction: the digest counts ONLY homecomings — a person who
// was quiet, was reached out to (the automated return nudge), and came home (a
// `return_welcome_shown` marker, the SAME signal the person-side welcome records
// on a genuine return, R-249/R-253). It never counts, names, or hints at who did
// NOT come back. A quiet week is just a quiet week — a clean page, never a
// shortfall. It rides the trailing-week window of the weekly report.

/** The digest's trailing window — the past week, matching the weekly report. */
export const HOMECOMING_DIGEST_WINDOW_DAYS = 7;

/** A display name for a returning client — their label, or a warm fallback that
 * never exposes an email and never reads as anonymous. */
function homecomingClientName(label) {
  return normalizeClientLabel(label) || 'Someone you support';
}

/** Join client display names into a warm human list, capped so the line stays
 * glanceable ("A", "A and B", "A, B, and C", "A, B, and 4 more"). */
function joinClientNames(names) {
  const CAP = 6;
  const shown = names.slice(0, CAP);
  const extra = names.length - shown.length;
  if (extra > 0) return `${shown.join(', ')}, and ${extra} more`;
  if (shown.length === 1) return shown[0];
  if (shown.length === 2) return `${shown[0]} and ${shown[1]}`;
  return `${shown.slice(0, -1).join(', ')}, and ${shown[shown.length - 1]}`;
}

/** Header copy for the digest panel — names the panel as a celebration of returns. */
export function homecomingDigestIntroCopy() {
  return 'Homecomings this week — the people you support who went quiet and have come back.';
}

/**
 * Warm one-line summary of the week's homecomings. Celebration-only: it names
 * how many people came back (and who), and on a week with none reads as a clean,
 * calm page — never a count of who stayed away.
 * @param {object} p { count, names }
 * @returns {string}
 */
export function homecomingDigestSummaryCopy({ count, names = [] } = {}) {
  const n = Number(count) || 0;
  if (n <= 0) {
    return 'No homecomings to note this week — and that’s just a calm week, nothing more. When someone you support comes back, they’ll show up right here.';
  }
  const who = Array.isArray(names)
    ? names.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim())
    : [];
  const list = who.length ? ` — ${joinClientNames(who)}` : '';
  const people = n === 1 ? 'person' : 'people';
  return `${n} ${people} you support came back this week${list}. A great moment to tell them you noticed, and that you’re glad they’re here.`;
}

/**
 * The warm, third-person label under which a returning client's OWN WORDS ride
 * into the homecoming digest — the coach twin of clientNoteOwnWordsLabelCopy().
 * This label is the ONLY part scanned by the copy-law battery; the client's note
 * itself is rendered verbatim beside it and is never scanned (they own their
 * words, however they chose to phrase them). Celebration by construction: it can
 * only ever introduce a word the client KEPT, never a miss.
 * @returns {string}
 */
export function homecomingOwnWordsLabelCopy() {
  return 'In their own words, from a word they kept';
}

/**
 * Assemble the coach-facing weekly homecoming digest from raw marker rows. Each
 * row is one person's most-recent homecoming inside the window:
 * { client_id, label, at }. De-duplicates by person (a person is counted once,
 * however many times they returned this week), newest first. Celebration-only by
 * construction — the assembled shape holds only who came back, never who didn't.
 *
 * When `notesById` carries a returning client's OWN WORDS (their most recent
 * kept-word note, resolved by the route ONLY behind that client's opt-in —
 * R-267 consent, default OFF), that client's entry additionally gets `own_words`
 * (the verbatim note) and `own_words_line` (the note behind the warm label). A
 * client with no shared note is unchanged — the voice is strictly additive, and
 * a returner without it is never framed as holding back. The note is rendered
 * verbatim and never scanned by the copy law (the client owns their words).
 * @param {object} p { rows, days, notesById } — notesById maps client_id → the
 *   verbatim note string (or `{ note }`) for opted-in returners only.
 * @returns {object} { window_days, count, clients, intro, summary }
 */
export function buildHomecomingDigest({ rows = [], days = HOMECOMING_DIGEST_WINDOW_DAYS, notesById = {} } = {}) {
  const span = Number(days) || HOMECOMING_DIGEST_WINDOW_DAYS;
  const notes = (notesById && typeof notesById === 'object') ? notesById : {};
  const seen = new Map();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || !r.client_id) continue;
    const at = typeof r.at === 'string' ? r.at : '';
    const prev = seen.get(r.client_id);
    if (!prev || (at && at > prev.at)) {
      seen.set(r.client_id, { client_id: r.client_id, label: homecomingClientName(r.label), at });
    }
  }
  const clients = Array.from(seen.values())
    .sort((a, b) => (b.at > a.at ? 1 : b.at < a.at ? -1 : 0))
    .map((c) => {
      const raw = notes[c.client_id];
      const words = typeof raw === 'string'
        ? raw.trim()
        : (raw && typeof raw.note === 'string' ? raw.note.trim() : '');
      if (!words) return c;
      return { ...c, own_words: words, own_words_line: `${homecomingOwnWordsLabelCopy()}: “${words}”` };
    });
  const count = clients.length;
  return {
    window_days: span,
    count,
    clients,
    intro: homecomingDigestIntroCopy(),
    summary: homecomingDigestSummaryCopy({ count, names: clients.map((c) => c.label) }),
  };
}

// ── KEPT-WORD MOMENTUM SPARKLINE ─────────────────────────────
// A coach should feel a client's momentum at a glance, not just read a single
// streak number. So the detail view carries a per-day count of KEPT words over
// a recent window — a little sparkline of "words kept per day".
//
// The math lives in ./momentum.js (shared with the person's own /me/ view). The
// coach voice — third-person, "their momentum" — is supplied here. DESIGN LAW,
// by construction: momentum.js reads KEPT instants ONLY, so nothing a coach
// sees here can read as "who's slipping."

/** Header copy for the momentum panel — a momentum chart, framed as such. */
export function momentumIntroCopy() {
  return 'Words kept per day — the shape of their momentum. Quiet days are just quiet; we only ever count the wins.';
}

/**
 * Warm one-line summary of the kept-word window. Momentum-only: it names the
 * total kept and the best single day, and on a quiet window it reads as a fresh
 * page — never a tally of what wasn't done.
 * @param {object} p { total, days, peak }
 * @returns {string}
 */
export function momentumSummaryCopy({ total, days = MOMENTUM_WINDOW_DAYS, peak } = {}) {
  const kept = Number(total) || 0;
  const span = Number(days) || MOMENTUM_WINDOW_DAYS;
  if (kept === 0) {
    return `A clean page over the last ${span} days — every window is a fresh start, and the next kept word lands right here.`;
  }
  const best = Number(peak && peak.count) || 0;
  const bestPart = best > 1 ? ` Their best day: ${best} kept.` : '';
  return `${kept} word${kept === 1 ? '' : 's'} kept over the last ${span} days.${bestPart}`;
}

/**
 * Assemble the coach-facing momentum block from raw kept instants. Thin wrapper
 * over the shared engine that injects the coach (third-person) voice.
 * @param {object} p { timestamps, days, nowISO, timezone }
 * @returns {object} { intro, days, timezone, buckets, total, peak, sparkline, summary }
 */
export function buildMomentum({ timestamps, days = MOMENTUM_WINDOW_DAYS, nowISO, timezone } = {}) {
  return buildMomentumBlock({
    timestamps, days, nowISO, timezone,
    intro: momentumIntroCopy(),
    summary: momentumSummaryCopy,
  });
}

/**
 * The design-LAW copy surface for the WHOLE coach/operator voice.
 *
 * Every coach-facing string this module can render, enumerated in one place so it
 * can be swept through the single `scanDesignLaw` source of truth (design-law.js)
 * exactly like `meCopySurface`, `reportCopySurface`, and the other consumer
 * surfaces — the same bar, no hand-rolled per-surface banned-word list. This is a
 * coach-PITCH surface, so callers sweep it with `allowAdhd: true` (guardrail:
 * "ADHD lives in SEO and the coach pitch, not in a clinical promise"); shame,
 * treatment claims, and "AI" branding are still banned here the same as anywhere.
 *
 * Test-only enumeration: it renders each copy helper on its NON-empty branch
 * (and, where a helper has distinct copy per branch — a milestone count, a
 * momentum peak, a quiet vs. active week — a representative sample of each) so the
 * sweep is not vacuously clean. Every `*Copy` export in this file is referenced
 * below by construction; the design-LAW test pins that completeness so a future
 * coach copy helper cannot ship swept by nothing (Factory Standing Law #1).
 *
 * @returns {string[]} every coach-facing copy string, non-empty branches.
 */
export function coachCopySurface() {
  const strings = [
    dashboardIntroCopy(),
    rosterEmptyCopy(),
    invitePendingCopy(),
    inviteSentCopy({ email: 'coach@example.com' }),
    inviteSentCopy({}),
    rhythmIntroCopy(),
    rhythmEmptyCopy(),
    rosterNextCheckinWaitingCopy(),
    nextCheckinCopy({ iso: '2026-07-11T20:00:00Z', timezone: 'UTC', nowISO: '2026-07-11T12:00:00Z' }),
    nextCheckinCopy({ iso: '2026-07-12T13:40:00Z', timezone: 'UTC', nowISO: '2026-07-11T12:00:00Z' }),
    nextCheckinCopy({ iso: null }),
    // The coach client-DETAIL next-check-in label — its three branches:
    // future→named, passed-but-open→warm waiting line, nothing-queued→lining up.
    detailNextCheckinCopy({ iso: '2026-07-11T20:00:00Z', timezone: 'UTC', nowISO: '2026-07-11T12:00:00Z' }),
    detailNextCheckinCopy({ iso: '2026-07-11T09:00:00Z', timezone: 'UTC', nowISO: '2026-07-11T12:00:00Z' }),
    detailNextCheckinCopy({ iso: null }),
    reachOutCueCopy({ quietDays: COACH_REACH_OUT_QUIET_DAYS }),
    reachOutCueCopy({ quietDays: 30 }),
    backAfterReachCopy({ back: true }),
    coachWelcomedBackCopy({ welcomed: true }),
    clientSharesReflectionsCopy({ shares: true }),
    clientRosterEngagedCopy({ engaged: true }),
    clientMovingThisWeekCopy({ moving: true }),
    clientWeeklyKeptCopy({ keptThisWeek: 0 }),
    clientWeeklyKeptCopy({ keptThisWeek: 4 }),
    clientWeeklyShowedUpCopy({ showedUp: 3 }),
    clientWeeklyEngagedCopy({ snoozedThisWeek: 2 }),
    clientNoteKeptCopy({ keptThisWeek: 0 }),
    clientNoteKeptCopy({ keptThisWeek: 5 }),
    clientNotePeakDayCopy({ count: 4, whenPhrase: 'Wednesday' }),
    clientNoteOwnWordsLabelCopy(),
    homecomingDigestIntroCopy(),
    homecomingDigestSummaryCopy({ count: 0 }),
    homecomingDigestSummaryCopy({ count: 1, names: ['Sam'] }),
    homecomingDigestSummaryCopy({ count: 3, names: ['Sam', 'Ari', 'Jo'] }),
    homecomingOwnWordsLabelCopy(),
    momentumIntroCopy(),
    momentumSummaryCopy({ total: 0, days: MOMENTUM_WINDOW_DAYS }),
    momentumSummaryCopy({ total: 1, days: MOMENTUM_WINDOW_DAYS, peak: { count: 1 } }),
    momentumSummaryCopy({ total: 9, days: MOMENTUM_WINDOW_DAYS, peak: { count: 3 } }),
    // clientStatusLine is a copy helper (roster status voice) though not *Copy-named.
    clientStatusLine({ streak: { current_streak: 0, longest_streak: 0 } }),
    clientStatusLine({ streak: { current_streak: 1, longest_streak: 1 } }),
    clientStatusLine({ streak: { current_streak: 12, longest_streak: 20 } }),
  ];
  // Every milestone rung of the roster celebration cue (returns '' off-milestone).
  for (const cur of STREAK_MILESTONES) {
    strings.push(clientMilestoneCopy({ streak: { current_streak: cur } }));
  }
  // The between-milestone all-time-best cue at a few record counts (returns ''
  // at milestones and when not a fresh best), so a shame word edited into it
  // fails the build.
  for (const cur of [2, 5, 6, 8, 9, 42]) {
    strings.push(clientPersonalBestCopy({ streak: { current_streak: cur, longest_streak: cur } }));
  }
  // Drop the neutral-default '' renders; the sweep only judges what a coach reads.
  return strings.filter((s) => typeof s === 'string' && s.length > 0);
}

// ── ROUTES ───────────────────────────────────────────────────
// Registered from index.js so the module-private helpers (getAuthToken,
// verifyToken, jsonResponse, generateUUID) stay in one scope.

/**
 * Register the coach roster API on an itty-router instance.
 * @param {object} router itty-router instance
 * @param {object} ctx  { getAuthToken, verifyToken, jsonResponse, generateUUID }
 */
export function registerCoachRoutes(router, ctx) {
  const { getAuthToken, verifyToken, jsonResponse, generateUUID } = ctx;

  async function requireUser(request, env) {
    const token = getAuthToken(request);
    if (!token) return { error: jsonResponse({ error: 'Unauthorized' }, 401) };
    const payload = await verifyToken(token, env.JWT_SECRET, env);
    if (!payload) return { error: jsonResponse({ error: 'Invalid token' }, 401) };
    return { userId: payload.sub };
  }

  async function loadStreakFor(env, userId) {
    const row = await env.DB.prepare(
      `SELECT current_streak, longest_streak, total_kept, last_kept_date
         FROM accountability_streaks WHERE user_id = ?`
    ).bind(userId).first();
    return row || { current_streak: 0, longest_streak: 0, total_kept: 0, last_kept_date: null };
  }

  // ── COACH: invite an existing user (by email) onto my roster ──
  // Creates a `pending` link only. The coach sees NOTHING about the person
  // until they accept — consent is the gate, not a formality.
  router.post('/api/coach/clients', async (request, env) => {
    try {
      const auth = await requireUser(request, env);
      if (auth.error) return auth.error;

      let body;
      try { body = await request.json(); } catch { body = null; }
      const email = body && typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      if (!looksLikeEmail(email)) {
        return jsonResponse({ error: 'Enter the email of the person you support.' }, 400);
      }
      const label = normalizeClientLabel(body && body.label);

      // ENUMERATION GUARD: every outcome below answers the SAME way (202 and
      // the same body, no link id), so a coach cannot tell from the response
      // whether the email has an account, is already linked, or was re-opened.
      // The only thing that differs is what is written.
      const uniform = () => jsonResponse({ message: inviteSentCopy({ email }), status: 'pending' }, 202);

      const client = await env.DB.prepare(
        'SELECT id FROM users WHERE email = ? AND is_active = 1'
      ).bind(email).first();
      // No account: nothing is written; the invitation stays unclaimable until
      // that person signs up.
      if (!client) return uniform();
      if (client.id === auth.userId) {
        return jsonResponse({ error: 'You’re already on your own side — invite someone you support.' }, 400);
      }

      // Idempotent: reuse an existing link unless it was removed/declined.
      const existing = await env.DB.prepare(
        'SELECT id, status FROM coach_clients WHERE coach_user_id = ? AND client_user_id = ?'
      ).bind(auth.userId, client.id).first();

      if (existing && (existing.status === 'pending' || existing.status === 'active')) return uniform();

      if (existing) {
        await env.DB.prepare(
          `UPDATE coach_clients
              SET status = 'pending', client_label = ?, invited_at = datetime('now'),
                  responded_at = NULL, updated_at = datetime('now')
            WHERE id = ?`
        ).bind(label, existing.id).run();
        return uniform();
      }

      const id = generateUUID();
      await env.DB.prepare(
        `INSERT INTO coach_clients
           (id, coach_user_id, client_user_id, client_label, status, invited_at)
         VALUES (?, ?, ?, ?, 'pending', datetime('now'))`
      ).bind(id, auth.userId, client.id, label).run();

      return uniform();
    } catch (err) {
      console.error('[coach] invite error:', err && err.message);
      return jsonResponse({ error: 'Could not send that invitation. Try again in a moment.' }, 500);
    }
  });

  // ── COACH: my roster (pending + active) with kept-word momentum ──
  // Active clients carry a streak summary + active-commitment count. Pending
  // links carry nothing but their state — no data before consent.
  router.get('/api/coach/clients', async (request, env) => {
    try {
      const auth = await requireUser(request, env);
      if (auth.error) return auth.error;

      const links = await env.DB.prepare(
        `SELECT cc.id AS link_id, cc.client_user_id, cc.client_label, cc.status,
                cc.invited_at, cc.responded_at, u.email AS client_email
           FROM coach_clients cc
           JOIN users u ON u.id = cc.client_user_id
          WHERE cc.coach_user_id = ? AND cc.status IN ('pending','active')
          ORDER BY (cc.status = 'active') DESC, cc.invited_at DESC
          LIMIT 200`
      ).bind(auth.userId).all();

      const roster = [];
      for (const link of (links && links.results) || []) {
        const entry = {
          link_id: link.link_id,
          client_id: link.client_user_id,
          label: link.client_label || '',
          email: link.client_email,
          status: link.status,
          invited_at: link.invited_at,
        };
        if (link.status === 'active') {
          const streak = await loadStreakFor(env, link.client_user_id);
          const active = await env.DB.prepare(
            `SELECT COUNT(*) AS n FROM commitments WHERE user_id = ? AND status = 'active'`
          ).bind(link.client_user_id).first();
          entry.streak = {
            current_streak: Number(streak.current_streak) || 0,
            longest_streak: Number(streak.longest_streak) || 0,
            total_kept: Number(streak.total_kept) || 0,
          };
          entry.active_commitments = Number(active && active.n) || 0;
          entry.status_line = clientStatusLine({ streak });
          // Coach twin of the person-side kept-word milestone badge (R-255): a
          // warm cue exactly when this client's current run lands on a milestone
          // count. Reads the streak already loaded above — no extra query. ''
          // between milestones, so it is never a nag.
          entry.milestone_line = clientMilestoneCopy({ streak });
          // Coach twin of the person-side "you're at your best" badge: a warm cue
          // exactly when this client's current run is a fresh all-time best that
          // isn't already a milestone rung (those are owned by milestone_line
          // above). Reads the same already-loaded streak — no extra query. ''
          // between records and at milestones, so the two cues never double up.
          entry.personal_best_line = clientPersonalBestCopy({ streak });
        } else {
          entry.status_line = invitePendingCopy();
        }
        roster.push(entry);
      }

      // The weekly homecoming digest starts empty (also the correct answer for a
      // coach with no active clients — no one to have come home) and is filled in
      // below once we know the active-client set.
      let homecomingDigest = buildHomecomingDigest({ rows: [] });

      // At-a-glance next check-in per active client — the soonest concrete
      // moment the bro next shows up for them — so a coach sees it across the
      // whole roster, not only by opening "View rhythm" per client (R-224). ONE
      // grouped query over all active clients (no N+1 across the roster): the
      // JOIN pins each outstanding check-in to an ACTIVE commitment, so a stray
      // row on a released word never leaks in, and MIN() picks the soonest. The
      // bare `timezone` follows that MIN row (SQLite min/max bare-column rule),
      // so the moment is formatted in its OWN commitment's zone. Momentum-only
      // by construction: pending/sent/deferred/awaiting_time is a future moment
      // about to be KEPT — never a miss (awaiting_time = the bro asked "when?"
      // over text and is holding the door, still an outstanding moment to show).
      const activeIds = roster.filter((e) => e.status === 'active').map((e) => e.client_id);
      if (activeIds.length) {
        const placeholders = activeIds.map(() => '?').join(', ');
        const nextRows = await env.DB.prepare(
          `SELECT c.user_id AS client_id, MIN(cc.scheduled_for) AS next_for, c.timezone AS timezone
             FROM commitment_checkins cc
             JOIN commitments c ON c.id = cc.commitment_id
            WHERE c.user_id IN (${placeholders})
              AND c.status = 'active'
              AND cc.status IN ('pending', 'sent', 'deferred', 'awaiting_time')
            GROUP BY c.user_id`
        ).bind(...activeIds).all();
        const nextByClient = {};
        for (const r of (nextRows && nextRows.results) || []) {
          nextByClient[r.client_id] = { iso: r.next_for, timezone: r.timezone || 'UTC' };
        }
        const nowISO = new Date().toISOString();
        for (const entry of roster) {
          if (entry.status !== 'active') continue;
          const n = nextByClient[entry.client_id];
          entry.next_checkin = (n && n.iso) || null;
          entry.next_checkin_line = rosterNextCheckinLine({
            iso: n && n.iso, timezone: n && n.timezone, nowISO,
          });
        }

        // Re-engagement cue: the operator-side twin of the return nudge. Which
        // active clients have gone quiet across the whole app (their most recent
        // first-party event is older than the SAME dormancy line the automated
        // return nudge uses) — so a coach knows the exact moment a personal note
        // would land. ONE grouped query (no N+1). We compare on the calendar-day
        // prefix (`substr(created_at,1,10)`), the format-agnostic pattern
        // events.js already uses for cohorts, so mixed ISO/space timestamps sort
        // correctly. A client with NO events never appears here — a clean page,
        // never flagged. DESIGN LAW: quiet is only ever an invitation to
        // connect; the query surfaces WHO to reach, the copy never names a miss.
        const cutoffMs = Date.parse(nowISO) - COACH_REACH_OUT_QUIET_DAYS * 24 * 60 * 60 * 1000;
        const cutoffDay = new Date(cutoffMs).toISOString().slice(0, 10);
        const quietRows = await env.DB.prepare(
          `SELECT user_id AS client_id
             FROM analytics_events
            WHERE user_id IN (${placeholders})
            GROUP BY user_id
           HAVING substr(MAX(created_at), 1, 10) <= ?`
        ).bind(...activeIds, cutoffDay).all();
        const quietSet = new Set();
        for (const r of (quietRows && quietRows.results) || []) quietSet.add(r.client_id);
        for (const entry of roster) {
          if (entry.status !== 'active') continue;
          // quietDays is day-granular and only needs to clear the threshold to
          // show the cue (the copy itself is non-numeric — never a countdown).
          entry.reach_out_line = quietSet.has(entry.client_id)
            ? reachOutCueCopy({ quietDays: COACH_REACH_OUT_QUIET_DAYS })
            : '';
        }

        // "Back and moving" celebration: the positive twin of the reach-out cue.
        // Which active clients were reached out to by the automated return nudge
        // during a quiet stretch (a return_nudge_sent whose day is on/before the
        // SAME cutoff) and have since come back and been active again (their most
        // recent event is AFTER that cutoff day). ONE grouped query, no N+1: a
        // per-client last-activity day joined to a per-client last-nudge day. The
        // nudge event carries the client id in its JSON payload (userId is NULL so
        // it never counts as the client's own activity — events.js), so we read it
        // via json_extract. Non-fatal by construction: a celebration must never be
        // able to take down the roster, so a failure here just yields no cue.
        // DESIGN LAW: this fires ONLY on a genuine return; the copy celebrates the
        // return and names nothing about the gap. Exact complement of reach-out on
        // the one cutoffDay line — currently-active here (`last_day > cutoffDay`)
        // vs currently-quiet there (`<= cutoffDay`) — so no client is ever both.
        let backSet = new Set();
        try {
          const backRows = await env.DB.prepare(
            `SELECT act.client_id AS client_id
               FROM (
                 SELECT user_id AS client_id, substr(MAX(created_at), 1, 10) AS last_day
                   FROM analytics_events
                  WHERE user_id IN (${placeholders})
                  GROUP BY user_id
               ) act
               JOIN (
                 SELECT json_extract(event_data, '$.user_id') AS uid,
                        substr(MAX(created_at), 1, 10) AS nudge_day
                   FROM analytics_events
                  WHERE event_type = 'return_nudge_sent'
                    AND json_extract(event_data, '$.user_id') IN (${placeholders})
                  GROUP BY uid
               ) nud ON nud.uid = act.client_id
              WHERE act.last_day > ?
                AND nud.nudge_day <= ?`
          ).bind(...activeIds, ...activeIds, cutoffDay, cutoffDay).all();
          for (const r of (backRows && backRows.results) || []) backSet.add(r.client_id);
        } catch (err) {
          console.warn('[coach] back-after-reach query failed:', err && err.message);
          backSet = new Set();
        }
        for (const entry of roster) {
          if (entry.status !== 'active') continue;
          // Exact complement in code, too: never celebrate a return for a client
          // the same pass marks as currently quiet (the SQL already guarantees it).
          entry.back_line = (!quietSet.has(entry.client_id) && backSet.has(entry.client_id))
            ? backAfterReachCopy({ back: true })
            : '';
        }

        // "Shares their reflections" indicator: which active clients have opted
        // in to sharing their OWN WORDS with the coach (R-267 consent; default
        // OFF). ONE grouped query over the active set (no N+1), reading only the
        // client-controlled consent flag — never the words themselves. Non-fatal
        // by construction: an at-a-glance indicator must never take down the
        // roster, so any failure (or a missing consent table) just yields no cue.
        // DESIGN LAW: this reflects a client's affirmative, reversible choice to
        // open up; a client who has not shared is simply absent here — a clean
        // card, never flagged as withholding.
        let sharesSet = new Set();
        try {
          const shareRows = await env.DB.prepare(
            `SELECT user_id AS client_id
               FROM coach_note_consent
              WHERE user_id IN (${placeholders})
                AND shared = 1`
          ).bind(...activeIds).all();
          for (const r of (shareRows && shareRows.results) || []) sharesSet.add(r.client_id);
        } catch (err) {
          console.warn('[coach] shares-reflections query failed:', err && err.message);
          sharesSet = new Set();
        }
        for (const entry of roster) {
          if (entry.status !== 'active') continue;
          const shares = sharesSet.has(entry.client_id);
          entry.shares_reflections = shares;
          entry.shares_reflections_line = clientSharesReflectionsCopy({ shares });
        }

        // At-a-glance "leaning in" cue: the roster twin of the detail view's
        // exact lean-in count (R-279). Which active clients have answered "I'm on
        // it" — a `commitment_snooze` event (R-278) — inside the trailing week.
        // ONE grouped query over the active set (no N+1). We compare on the
        // calendar-day prefix (`substr(created_at,1,10)`), the format-agnostic
        // pattern the reach-out / homecoming cues already use, so mixed ISO/space
        // timestamps sort correctly and this stays consistent with the other
        // day-granular roster cues. Non-fatal by construction: an at-a-glance
        // indicator must never take down the roster, so any failure just yields
        // no cue. DESIGN LAW: a snooze is never a resolution and never a miss, so
        // this can only surface a lean-in — a quiet page here is a clean page,
        // never a shortfall. Kept BOOLEAN on purpose (the detail carries the
        // number) so the roster glance can never drift from the detail count.
        let engagedSet = new Set();
        try {
          const engagedCutoffDay = new Date(
            Date.parse(nowISO) - ROSTER_ENGAGED_WINDOW_DAYS * 24 * 60 * 60 * 1000
          ).toISOString().slice(0, 10);
          const engagedRows = await env.DB.prepare(
            `SELECT user_id AS client_id
               FROM analytics_events
              WHERE user_id IN (${placeholders})
                AND event_type = ?
                AND substr(created_at, 1, 10) >= ?
              GROUP BY user_id`
          ).bind(...activeIds, EVENTS.COMMITMENT_SNOOZE, engagedCutoffDay).all();
          for (const r of (engagedRows && engagedRows.results) || []) engagedSet.add(r.client_id);
        } catch (err) {
          console.warn('[coach] roster engaged query failed:', err && err.message);
          engagedSet = new Set();
        }
        for (const entry of roster) {
          if (entry.status !== 'active') continue;
          const engaged = engagedSet.has(entry.client_id);
          entry.engaged_this_week = engaged;
          entry.engaged_line = clientRosterEngagedCopy({ engaged });
        }

        // Weekly homecoming digest: the batched, between-session twin of the
        // live reach-out / back-and-moving cues above. Which active clients came
        // HOME this week — a `return_welcome_shown` marker (the SAME signal /me/
        // records on a genuine return, R-249/R-253; the row's user_id is the
        // person's own id) inside the trailing week. ONE grouped query, newest
        // marker per person (no N+1). We compare on the calendar-day prefix
        // (`substr(created_at,1,10)`), the format-agnostic pattern events.js uses,
        // so mixed ISO/space timestamps sort correctly. Non-fatal by construction:
        // a celebration must never be able to take down the roster, so any failure
        // just yields an empty digest. DESIGN LAW: the digest holds only who came
        // back this week, never who stayed away.
        try {
          const weekCutoffDay = new Date(
            Date.parse(nowISO) - HOMECOMING_DIGEST_WINDOW_DAYS * 24 * 60 * 60 * 1000
          ).toISOString().slice(0, 10);
          const homeRows = await env.DB.prepare(
            `SELECT user_id AS client_id, MAX(created_at) AS at
               FROM analytics_events
              WHERE event_type = 'return_welcome_shown'
                AND user_id IN (${placeholders})
                AND substr(created_at, 1, 10) >= ?
              GROUP BY user_id`
          ).bind(...activeIds, weekCutoffDay).all();
          const labelById = new Map(roster.map((e) => [e.client_id, e.label]));
          const homeInput = ((homeRows && homeRows.results) || []).map((r) => ({
            client_id: r.client_id,
            label: labelById.get(r.client_id) || '',
            at: r.at,
          }));

          // Carry each returning client's OWN WORDS into the digest — but ONLY
          // for a client who has opted in to sharing them (R-267 consent, default
          // OFF). We reuse the `sharesSet` the roster already resolved above, so
          // there is no re-query and the gate FAILS CLOSED by construction: a
          // returner absent from `sharesSet` never has their words looked up.
          // ONE grouped query over just the opted-in returners (no N+1), newest
          // kept-with-a-note per person inside the SAME trailing week the digest
          // spans, so a coach's between-session prep carries this week's voice.
          // Non-fatal: any failure just yields the digest without words. DESIGN
          // LAW: KEPT-only + non-empty note → the line can only ever be a word
          // the client kept, rendered verbatim (never scanned — they own it),
          // and it is strictly additive (no consent / no note → simply absent).
          let notesById = {};
          const shareHomeIds = homeInput.map((r) => r.client_id).filter((id) => sharesSet.has(id));
          if (shareHomeIds.length) {
            try {
              const notePh = shareHomeIds.map(() => '?').join(', ');
              const noteRows = await env.DB.prepare(
                `SELECT k.user_id AS client_id, k.note AS note
                   FROM commitment_checkins k
                  WHERE k.user_id IN (${notePh})
                    AND k.status = 'kept'
                    AND k.note IS NOT NULL AND TRIM(k.note) <> ''
                    AND substr(k.responded_at, 1, 10) >= ?
                  ORDER BY k.responded_at DESC
                  LIMIT 500`
              ).bind(...shareHomeIds, weekCutoffDay).all();
              for (const r of (noteRows && noteRows.results) || []) {
                if (notesById[r.client_id]) continue; // first row per client is the newest
                const n = typeof r.note === 'string' ? r.note.trim() : '';
                if (n) notesById[r.client_id] = n;
              }
            } catch (err) {
              console.warn('[coach] homecoming own-words query failed:', err && err.message);
              notesById = {};
            }
          }
          homecomingDigest = buildHomecomingDigest({ rows: homeInput, notesById });
        } catch (err) {
          console.warn('[coach] homecoming digest query failed:', err && err.message);
          homecomingDigest = buildHomecomingDigest({ rows: [] });
        }
      }

      // Warm triage ordering: float the active clients a coach's touch helps
      // most right now (a quiet client a note would reach; a leaning-in client to
      // reinforce) to the top of the ACTIVE set, so a top-down scan lands on them
      // first instead of on whoever was invited most recently. Uses ONLY the cues
      // already resolved on each entry (rosterTriageRank) — no extra query, no new
      // data. Pure reorder of the same objects, run once after every cue is set.
      // Stable within equal rank (decorate-sort-undecorate preserves the SQL's
      // most-recent-first order); PENDING links keep their place after every
      // active client (they carry no data, so no triage). DESIGN LAW: the order is
      // an invitation map, never a failure ranking — a clean-page client scores 0
      // and holds its spot, never sunk for being calm, never flagged.
      if (roster.filter((e) => e.status === 'active').length > 1) {
        const decorated = roster.map((entry, i) => ({ entry, i }));
        decorated.sort((a, b) => {
          const aActive = a.entry.status === 'active';
          const bActive = b.entry.status === 'active';
          if (aActive !== bActive) return aActive ? -1 : 1; // active before pending
          if (aActive && bActive) {
            const d = rosterTriageRank(b.entry) - rosterTriageRank(a.entry);
            if (d !== 0) return d; // higher triage weight surfaces sooner
          }
          return a.i - b.i; // stable tiebreak — preserves the SQL order
        });
        roster.length = 0;
        for (const d of decorated) roster.push(d.entry);
      }

      return jsonResponse({
        intro: dashboardIntroCopy(),
        roster,
        homecoming_digest: homecomingDigest,
        empty_message: roster.length ? null : rosterEmptyCopy(),
      }, 200);
    } catch (err) {
      console.error('[coach] roster error:', err && err.message);
      return jsonResponse({ error: 'Could not load your roster.' }, 500);
    }
  });

  // ── COACH: read-only detail for one ACTIVE client ──
  // Active commitments + kept-word streak only. No miss list, ever.
  router.get('/api/coach/clients/:clientId', async (request, env) => {
    try {
      const auth = await requireUser(request, env);
      if (auth.error) return auth.error;
      const clientId = request.params.clientId;

      const link = await env.DB.prepare(
        `SELECT client_label, status FROM coach_clients
          WHERE coach_user_id = ? AND client_user_id = ?`
      ).bind(auth.userId, clientId).first();
      if (!link || link.status !== 'active') {
        // Same 404 whether the link is missing or not yet accepted — no leak.
        return jsonResponse({ error: 'Not found' }, 404);
      }

      const streak = await loadStreakFor(env, clientId);
      const commitments = await env.DB.prepare(
        `SELECT id, title, start_at, checkin_at, status, recurrence, local_time, timezone
           FROM commitments
          WHERE user_id = ? AND status = 'active'
          ORDER BY start_at ASC
          LIMIT 100`
      ).bind(clientId).all();

      // The soonest OUTSTANDING check-in per active commitment — the concrete
      // next moment the bro will show up. One grouped query (not N per row).
      // Momentum-only by construction: an outstanding check-in is a future
      // moment about to be KEPT (pending/sent/deferred/awaiting_time), never a
      // miss (awaiting_time = a text nudge answered "later", the bro holding the
      // door for a time — still an outstanding moment to surface, not a gap).
      const nextRows = await env.DB.prepare(
        `SELECT commitment_id, MIN(scheduled_for) AS next_for
           FROM commitment_checkins
          WHERE user_id = ? AND status IN ('pending', 'sent', 'deferred', 'awaiting_time')
          GROUP BY commitment_id`
      ).bind(clientId).all();
      const nextByCommitment = {};
      for (const r of (nextRows && nextRows.results) || []) {
        nextByCommitment[r.commitment_id] = r.next_for;
      }
      const nowISO = new Date().toISOString();

      // ── Kept-word momentum sparkline (per-day KEPT count over a recent window) ──
      // A representative timezone for day boundaries: the client's most recently
      // touched commitment zone, falling back to UTC. Fetch a slightly wider raw
      // window than the axis (tz offsets can shift an instant across midnight),
      // then bucketKeptByDay trims to the last N local days. DESIGN LAW: reads
      // status='kept' ONLY — a quiet day is a short bar, never a surfaced miss.
      const tzRow = await env.DB.prepare(
        `SELECT timezone FROM commitments
          WHERE user_id = ? AND timezone IS NOT NULL AND timezone <> ''
          ORDER BY updated_at DESC LIMIT 1`
      ).bind(clientId).first();
      const momentumTz = (tzRow && tzRow.timezone) || 'UTC';
      const windowCutoffISO = new Date(Date.parse(nowISO) - (MOMENTUM_WINDOW_DAYS + 2) * 86400000).toISOString();
      const keptRows = await env.DB.prepare(
        `SELECT responded_at FROM commitment_checkins
          WHERE user_id = ? AND status = 'kept' AND responded_at IS NOT NULL AND responded_at >= ?
          ORDER BY responded_at ASC
          LIMIT 1000`
      ).bind(clientId, windowCutoffISO).all();
      const keptTimestamps = ((keptRows && keptRows.results) || []).map((r) => r.responded_at);
      const momentum = buildMomentum({
        timestamps: keptTimestamps, days: MOMENTUM_WINDOW_DAYS, nowISO, timezone: momentumTz,
      });

      // Surface each commitment's self-set cadence (the rhythm) AND the concrete
      // next check-in, read-only. This is when they asked to be met and when the
      // bro shows up next — never a miss list.
      const activeCommitments = ((commitments && commitments.results) || []).map((c) => {
        const nextCheckin = nextByCommitment[c.id] || null;
        return {
          title: c.title,
          start_at: c.start_at,
          checkin_at: c.checkin_at,
          status: c.status,
          recurrence: c.recurrence || 'none',
          local_time: c.local_time || null,
          timezone: c.timezone || 'UTC',
          cadence: describeCadence({ recurrence: c.recurrence, localTime: c.local_time }),
          next_checkin: nextCheckin,
          // A passed-but-open outstanding check-in (a slipped / quiet-hours- /
          // night-deferred delivery left pending with `scheduled_for` in the
          // past — see the MIN(scheduled_for) query above) must read as the warm
          // "still here", never a stale "Next up <time already gone>" that reads
          // as the ally no-showing. detailNextCheckinCopy branches passed→warm /
          // future→named / none→lining-up, matching the roster and the person's
          // own detail panel (one source of truth). THE DESIGN LAW.
          next_checkin_label: detailNextCheckinCopy({ iso: nextCheckin, timezone: c.timezone || 'UTC', nowISO }),
        };
      });

      // ── Coach-visible WEEKLY snapshot ──
      // The seven-day kept-word summary from the person's own /me/report, made
      // coach-visible natively here (Phase 3 GTM gate: "≥5 real coach-visible
      // reports"). The ally's showings-up: first-party 'checkin_delivered' events
      // for THIS client over the same wide raw window buildWeeklyReport trims to
      // the trailing 7 local days. A support signal, never a miss series.
      const deliveredRows = await env.DB.prepare(
        `SELECT created_at FROM analytics_events
          WHERE user_id = ? AND event_type = ? AND created_at >= ?
          ORDER BY created_at ASC
          LIMIT 1000`
      ).bind(clientId, EVENTS.CHECKIN_DELIVERED, windowCutoffISO).all();
      const deliveredTimestamps = ((deliveredRows && deliveredRows.results) || []).map((r) => r.created_at);

      // The client's OWN engagement on the same axis: their "I'm on it" third
      // answers — recorded `commitment_snooze` events (R-278), read here for the
      // first time. Same wide raw window as the kept + delivered reads;
      // buildWeeklyReport buckets to the trailing 7 local days. DESIGN LAW: a
      // snooze is never a resolution and never a miss (kept OUT of `resolved`),
      // so this can only surface a lean-in — the signal that a quiet client is
      // still actively in it, never a shortfall.
      const snoozedRows = await env.DB.prepare(
        `SELECT created_at FROM analytics_events
          WHERE user_id = ? AND event_type = ? AND created_at >= ?
          ORDER BY created_at ASC
          LIMIT 1000`
      ).bind(clientId, EVENTS.COMMITMENT_SNOOZE, windowCutoffISO).all();
      const snoozedTimestamps = ((snoozedRows && snoozedRows.results) || []).map((r) => r.created_at);

      // The client's OWN WORDS ride the between-session note ONLY when the client
      // has opted in to sharing them (default OFF — getNoteSharingOptIn). The
      // coach link shares kept-word MOMENTUM by construction; the client's
      // free-text is a further, separate consent. Without opt-in this stays null
      // and the note is unchanged. The scan is KEPT-only and DESC, so `latestNote`
      // is the most recent word the client kept WITH a note — never a miss.
      let latestNote = null;
      if (await getNoteSharingOptIn(env, clientId)) {
        const noteRows = await env.DB.prepare(
          `SELECT k.responded_at AS kept_at, c.title AS title, k.note AS note
             FROM commitment_checkins k
             JOIN commitments c ON c.id = k.commitment_id
            WHERE k.user_id = ? AND k.status = 'kept'
            ORDER BY k.responded_at DESC
            LIMIT 50`
        ).bind(clientId).all();
        for (const r of (noteRows && noteRows.results) || []) {
          const n = typeof r.note === 'string' ? r.note.trim() : '';
          if (n) { latestNote = { note: n, title: r.title, kept_at: r.kept_at }; break; }
        }
      }

      // Built from the SAME pure buildWeeklyReport the person's report uses, so a
      // coach's "this week" count can never drift from what the client sees. We
      // consume only the kept-word counts + window and re-voice them for the coach
      // (clientWeekly*Copy); the person-voiced headline / next-step stay on
      // /me/report. DESIGN LAW: buildWeeklyReport is kept-word-framed by
      // construction, so this surface carries no miss, for the coach or the client.
      const weekly = buildWeeklyReport({
        streak,
        keptTimestamps,
        deliveredTimestamps,
        snoozedTimestamps,
        rhythms: activeCommitments.map((c) => ({
          title: c.title, recurrence: c.recurrence, local_time: c.local_time,
          timezone: c.timezone, next_checkin: c.next_checkin,
        })),
        latestNote,
        timezone: momentumTz,
        nowISO,
      });
      const week = {
        kept_this_week: weekly.kept_this_week,
        showed_up_this_week: weekly.showed_up_this_week,
        since: weekly.window && weekly.window.since,
        until: weekly.window && weekly.window.until,
        summary_line: clientWeeklyKeptCopy({ keptThisWeek: weekly.kept_this_week }),
        showed_up_line: clientWeeklyShowedUpCopy({ showedUp: weekly.showed_up_this_week }),
        engaged_this_week: weekly.snoozed_this_week,
        engaged_line: clientWeeklyEngagedCopy({ snoozedThisWeek: weekly.snoozed_this_week }),
      };

      // A ready-to-send between-session note built from the SAME weekly picture,
      // so the coach can copy it straight into a text or email (issue #10, the
      // coach-operator leverage artifact). Kept-word framed by construction.
      // Resolve the peak-day phrase here, where nowISO/momentumTz are in scope,
      // so "today"/"yesterday"/weekday agrees exactly with the bars the note
      // carries (same trick as the per-word detail route). buildClientNote gates
      // it on a 2+ standout, so a flat week simply omits the callout.
      const peakDayName = describePeakDay(
        weekly.momentum && weekly.momentum.peak && weekly.momentum.peak.date,
        { nowISO, timezone: momentumTz }
      );
      const noteText = buildClientNote(weekly, { label: link.client_label, peakDayName });

      return jsonResponse({
        client_id: clientId,
        label: link.client_label || '',
        streak: {
          current_streak: Number(streak.current_streak) || 0,
          longest_streak: Number(streak.longest_streak) || 0,
          total_kept: Number(streak.total_kept) || 0,
        },
        status_line: clientStatusLine({ streak }),
        week,
        note_text: noteText,
        momentum,
        rhythm_intro: rhythmIntroCopy(),
        rhythm_empty: activeCommitments.length ? null : rhythmEmptyCopy(),
        active_commitments: activeCommitments,
      }, 200);
    } catch (err) {
      console.error('[coach] client detail error:', err && err.message);
      return jsonResponse({ error: 'Could not load that client.' }, 500);
    }
  });

  // ── COACH: remove a link from my roster (soft) ──
  router.delete('/api/coach/clients/:clientId', async (request, env) => {
    try {
      const auth = await requireUser(request, env);
      if (auth.error) return auth.error;
      const clientId = request.params.clientId;
      await env.DB.prepare(
        `UPDATE coach_clients SET status = 'removed', updated_at = datetime('now')
          WHERE coach_user_id = ? AND client_user_id = ?`
      ).bind(auth.userId, clientId).run();
      return jsonResponse({ ok: true }, 200);
    } catch (err) {
      console.error('[coach] remove error:', err && err.message);
      return jsonResponse({ error: 'Could not update your roster.' }, 500);
    }
  });

  // ── CLIENT side: invitations awaiting my answer ──
  router.get('/api/coach/invitations', async (request, env) => {
    try {
      const auth = await requireUser(request, env);
      if (auth.error) return auth.error;
      const rows = await env.DB.prepare(
        `SELECT cc.id AS link_id, cc.invited_at, u.email AS coach_email
           FROM coach_clients cc
           JOIN users u ON u.id = cc.coach_user_id
          WHERE cc.client_user_id = ? AND cc.status = 'pending'
          ORDER BY cc.invited_at DESC
          LIMIT 100`
      ).bind(auth.userId).all();
      return jsonResponse({ invitations: (rows && rows.results) || [] }, 200);
    } catch (err) {
      console.error('[coach] invitations error:', err && err.message);
      return jsonResponse({ error: 'Could not load your invitations.' }, 500);
    }
  });

  // ── CLIENT side: accept / decline an invitation (consent gate) ──
  router.post('/api/coach/invitations/:id/accept', async (request, env) => {
    return respondToInvite(request, env, 'active');
  });
  router.post('/api/coach/invitations/:id/decline', async (request, env) => {
    return respondToInvite(request, env, 'declined');
  });

  async function respondToInvite(request, env, nextStatus) {
    try {
      const auth = await requireUser(request, env);
      if (auth.error) return auth.error;
      const id = request.params.id;
      // Only the invited client may answer, and only a pending invite.
      const link = await env.DB.prepare(
        `SELECT id FROM coach_clients
          WHERE id = ? AND client_user_id = ? AND status = 'pending'`
      ).bind(id, auth.userId).first();
      if (!link) return jsonResponse({ error: 'Not found' }, 404);
      await env.DB.prepare(
        `UPDATE coach_clients SET status = ?, responded_at = datetime('now'), updated_at = datetime('now')
          WHERE id = ?`
      ).bind(nextStatus, id).run();
      return jsonResponse({ ok: true, status: nextStatus }, 200);
    } catch (err) {
      console.error('[coach] respond error:', err && err.message);
      return jsonResponse({ error: 'Could not update that invitation.' }, 500);
    }
  }

  // ── CLIENT side: the coaches I am currently sharing with ──
  // Only what the client already saw on the invitation (the coach's email).
  router.get('/api/coach/links', async (request, env) => {
    try {
      const auth = await requireUser(request, env);
      if (auth.error) return auth.error;
      const rows = await env.DB.prepare(
        `SELECT cc.id AS link_id, cc.responded_at, u.email AS coach_email
           FROM coach_clients cc
           JOIN users u ON u.id = cc.coach_user_id
          WHERE cc.client_user_id = ? AND cc.status = 'active'
          ORDER BY cc.created_at ASC, cc.id ASC
          LIMIT 20`
      ).bind(auth.userId).all();
      return jsonResponse({ links: (rows && rows.results) || [] }, 200);
    } catch (err) {
      console.error('[coach] links error:', err && err.message);
      return jsonResponse({ error: 'Could not load that just now.' }, 500);
    }
  });

  // ── CLIENT side: stop sharing with a coach (withdraw consent, any time) ──
  // Only the client's OWN link (another person's id is a 404). Ending an
  // already-ended link is a quiet 200. Once 'removed', every coach read and
  // resolveCoachCheckin (status = 'active') stops matching; own-words sharing
  // is switched off when no active coach link remains.
  router.delete('/api/coach/links/:id', async (request, env) => {
    try {
      const auth = await requireUser(request, env);
      if (auth.error) return auth.error;
      const link = await env.DB.prepare(
        'SELECT id, status FROM coach_clients WHERE id = ? AND client_user_id = ?'
      ).bind(request.params.id, auth.userId).first();
      if (!link) return jsonResponse({ error: 'Not found' }, 404);
      if (link.status === 'active') {
        await env.DB.prepare(
          `UPDATE coach_clients SET status = 'removed', updated_at = datetime('now')
            WHERE id = ? AND client_user_id = ? AND status = 'active'`
        ).bind(link.id, auth.userId).run();
        await env.DB.prepare(
          `UPDATE coach_note_consent SET shared = 0, updated_at = CURRENT_TIMESTAMP
            WHERE user_id = ?
              AND NOT EXISTS (SELECT 1 FROM coach_clients WHERE client_user_id = ? AND status = 'active')`
        ).bind(auth.userId, auth.userId).run();
      }
      return jsonResponse({ ok: true, status: 'removed' }, 200);
    } catch (err) {
      console.error('[coach] unlink error:', err && err.message);
      return jsonResponse({ error: 'Could not stop sharing just now — try again.' }, 500);
    }
  });

  // ── CLIENT side: read whether my own words may ride a coach note ──
  // Client-scoped: a person controls the sharing of THEIR free-text, and only
  // ever reads/writes their own row. Default OFF when no row exists yet.
  router.get('/api/coach/note-consent', async (request, env) => {
    try {
      const auth = await requireUser(request, env);
      if (auth.error) return auth.error;
      const shared = await getNoteSharingOptIn(env, auth.userId);
      return jsonResponse({ shared }, 200);
    } catch (err) {
      console.error('[coach] note-consent get error:', err && err.message);
      return jsonResponse({ error: 'Could not load that setting.' }, 500);
    }
  });

  // ── CLIENT side: turn own-words sharing on or off (own row only) ──
  router.post('/api/coach/note-consent', async (request, env) => {
    try {
      const auth = await requireUser(request, env);
      if (auth.error) return auth.error;
      let body;
      try { body = await request.json(); } catch { body = null; }
      if (!body || typeof body.shared !== 'boolean') {
        return jsonResponse({ error: 'shared must be true or false.' }, 400);
      }
      const shared = body.shared ? 1 : 0;
      await env.DB.prepare(
        `INSERT INTO coach_note_consent (user_id, shared, updated_at)
              VALUES (?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(user_id) DO UPDATE SET shared = excluded.shared, updated_at = CURRENT_TIMESTAMP`
      ).bind(auth.userId, shared).run();
      return jsonResponse({ ok: true, shared: body.shared }, 200);
    } catch (err) {
      console.error('[coach] note-consent set error:', err && err.message);
      return jsonResponse({ error: 'Could not save that just now — try again.' }, 500);
    }
  });
}

/**
 * Render the /coach/ dashboard shell with quiet signed-out session bootstrap (#472e).
 * When no legacy token exists in localStorage, probes /auth/session?probe=1
 * (200 { authenticated: false }) and shows #signin directly without a 401.
 * @returns {string} full HTML document
 */
export function renderCoachPage() {
  const page = `${pageHead({ title: "Coach dashboard — FocusBro", description: "A read-only view of the people you support and the words they're keeping.", maxWidth: 880 })}
<body>
${pageNav([{ href: '/', label: 'Home' }, { href: '/me/', label: 'Your word' }, { href: '/about.html', label: 'About' }])}
<main>
<h1>Coach dashboard</h1>
<p class="intro" id="intro">The people you show up for, and the words they&rsquo;re keeping.</p>
<style>
  .between-note { margin: 12px 0; padding: 12px 14px; background: var(--bg-card-hover); border: 1px solid var(--border); border-radius: 10px; }
  .between-note .note-title { margin-bottom: 6px; text-transform: uppercase; letter-spacing: .04em; }
  .between-note .note-body { white-space: pre-wrap; word-break: break-word; font-family: inherit; font-size: 14px; line-height: 1.5; margin: 0 0 10px; }
  .between-note .note-copy { padding: 6px 12px; font-size: 14px; }
  .between-note .note-share { padding: 6px 12px; font-size: 14px; }
  .between-note .note-status { margin-left: 8px; }
  .digest-voice { margin: 10px 0 0; padding: 8px 12px; border-left: 3px solid var(--border); background: var(--bg-card-hover); border-radius: 0 8px 8px 0; }
  .digest-voice .digest-voice-who { display: block; font-weight: 600; font-size: 13px; }
  .digest-voice .digest-voice-words { display: block; font-size: 14px; line-height: 1.5; word-break: break-word; }
</style>

<div id="loadErr" class="card hidden">
  <p class="err" id="loadErrMsg">Could not load your coach dashboard just now. Try again in a moment.</p>
  <button type="button" id="retryLoad">Try again</button>
</div>

<div id="signin" class="card hidden">
  <p class="muted">Sign in to see your roster.</p>
  <form id="signinForm">
    <input id="email" type="email" placeholder="you@example.com" autocomplete="username" required />
    <input id="password" type="password" placeholder="password" autocomplete="current-password" required />
    <button type="submit">Sign in</button>
  </form>
  <p class="err hidden" id="signinErr"></p>
</div>

<div id="app" class="hidden">
  <div class="card">
    <strong>Invite someone you support</strong>
    <p class="muted">They accept before you see anything &mdash; consent comes first.</p>
    <form id="inviteForm">
      <input id="inviteEmail" type="email" placeholder="their@email.com" required />
      <input id="inviteLabel" type="text" placeholder="a name for you (optional)" />
      <button type="submit">Send invitation</button>
    </form>
    <p class="err hidden" id="inviteMsg"></p>
  </div>
  <div id="digest"></div>
  <div id="roster"></div>
  <p class="muted"><a href="#" id="signout">Sign out</a></p>
</div>

<p class="footnote">
  This is the early skeleton of the coach view. Voice check-ins and the full
  white-label workspace (cadence, scripts, billing) are on the way. What you see
  here is kept-word momentum only &mdash; we count the words people keep, never
  the ones they don&rsquo;t, for you or for them.
</p>

</main>
<script>
(function () {
  var TOKEN_KEY = 'focusbro_token';
  var el = function (id) { return document.getElementById(id); };
  var show = function (n) { n.classList.remove('hidden'); };
  var hide = function (n) { n.classList.add('hidden'); };
  var esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  };
  var token = function () { try { return localStorage.getItem(TOKEN_KEY); } catch (e) { return null; } };
  var authHeaders = function () {
    var headers = { 'Content-Type': 'application/json' };
    var legacyToken = token();
    if (legacyToken) headers.Authorization = 'Bearer ' + legacyToken;
    return headers;
  };

  // The weekly homecoming digest — the batched, between-session twin of the
  // per-client reach-out / back-and-moving cues. It celebrates who came HOME this
  // week and, on a quiet week, reads as a clean page. Shown whenever the app is
  // loaded so a coach always knows where to look; it never names an absence.
  function renderDigest(dg) {
    var host = el('digest');
    if (!host) { return; }
    if (!dg || !dg.summary) { host.innerHTML = ''; return; }
    // A returning client's OWN WORDS, carried into the digest ONLY when that
    // client chose to share them (R-267 consent; the server sets own_words_line
    // only once the opt-in is on). Strictly additive: a returner without shared
    // words simply has no voice line — never an empty quote, never framed as
    // withholding. The words are escaped and read back verbatim (they own them).
    var voices = '';
    var clients = (dg && dg.clients) || [];
    for (var i = 0; i < clients.length; i++) {
      var c = clients[i];
      if (c && c.own_words_line) {
        voices += '<blockquote class="digest-voice">'
          + '<span class="digest-voice-who">' + esc(c.label || 'Someone you support') + '</span>'
          + '<span class="digest-voice-words">' + esc(c.own_words_line) + '</span>'
          + '</blockquote>';
      }
    }
    host.innerHTML = '<div class="card digest">'
      + '<strong>' + esc(dg.intro || 'Homecomings this week') + '</strong>'
      + '<p class="digest-summary">' + esc(dg.summary) + '</p>'
      + voices
      + '</div>';
  }

  function render(data) {
    if (data && data.intro) { el('intro').textContent = data.intro; }
    renderDigest(data && data.homecoming_digest);
    var roster = (data && data.roster) || [];
    var host = el('roster');
    if (!roster.length) {
      host.innerHTML = '<div class="card muted">' + esc((data && data.empty_message) || 'No one on your roster yet.') + '</div>';
      return;
    }
    var html = '';
    for (var i = 0; i < roster.length; i++) {
      var c = roster[i];
      var name = c.label || c.email || 'A client';
      if (c.status === 'active' && c.streak) {
        // The soonest concrete moment the bro next shows up for this client,
        // right on the roster card (not only inside "View rhythm"). A moment
        // that's passed but still open reads amber + warm, never as "late".
        var nextLine = '';
        if (c.next_checkin_line) {
          var nt = c.next_checkin ? new Date(c.next_checkin).getTime() : NaN;
          var waitCls = (!isNaN(nt) && nt <= Date.now()) ? ' waiting' : '';
          nextLine = '<div class="roster-next' + waitCls + '">' + esc(c.next_checkin_line) + '</div>';
        }
        // The re-engagement cue: shown only when the server marks this client as
        // having gone quiet across the app — the coach-side twin of the return
        // nudge. A warm invitation to reach out, never a delinquency flag.
        var reachLine = c.reach_out_line
          ? '<div class="roster-reach">' + esc(c.reach_out_line) + '</div>'
          : '';
        // The positive twin of the reach-out cue: shown only when the server
        // marks this client as back-and-moving after the bro reached out during a
        // quiet stretch — the coach-side mirror of the nudged-back welcome. A
        // celebration, never a flag; it and the reach-out cue are complements and
        // never appear together.
        var backLine = c.back_line
          ? '<div class="roster-back">' + esc(c.back_line) + '</div>'
          : '';
        // The coach twin of the person-side kept-word milestone badge (R-255):
        // shown only when the server marks this client's current run as exactly
        // at a milestone count — a celebration and an invitation to send a word,
        // never a flag. Independent of the reach-out / back cues; may sit beside
        // them.
        var milestoneLine = c.milestone_line
          ? '<div class="roster-milestone">' + esc(c.milestone_line) + '</div>'
          : '';
        // The client's OWN CHOICE to share their words with the coach (R-267
        // consent, default OFF): shown only when the server marks this client as
        // having opted in — a warm cue that they've opened their voice, so the
        // coach knows to look for it in this week's note. Absent for a client who
        // has not shared (the neutral default, never framed as withholding).
        var sharesLine = c.shares_reflections_line
          ? '<div class="roster-shares">' + esc(c.shares_reflections_line) + '</div>'
          : '';
        // The at-a-glance "leaning in" cue: shown only when the server marks this
        // client as having answered "I'm on it" (a snooze / lean-in) inside the
        // trailing week — the roster twin of the detail view's exact lean-in count
        // (R-279). It lets a coach tell an engaged-but-unresolved client from a
        // truly-quiet one before deciding who to reach out to. A celebration of
        // staying with the word, never a flag; absent for a client who hasn't
        // leaned in (a clean card, never framed as a shortfall).
        var engagedLine = c.engaged_line
          ? '<div class="roster-engaged">' + esc(c.engaged_line) + '</div>'
          : '';
        html += '<div class="card">'
          + '<div class="client">'
          +   '<div><div class="name">' + esc(name) + '</div>'
          +     '<div class="line">' + esc(c.status_line || '') + '</div>'
          +     '<div class="muted">' + esc(c.active_commitments || 0) + ' active commitment' + ((c.active_commitments === 1) ? '' : 's')
          +       ' &middot; <a href="#" class="rhythm-toggle" data-id="' + esc(c.client_id) + '">View rhythm</a></div>'
          +     nextLine + reachLine + backLine + milestoneLine + sharesLine + engagedLine + '</div>'
          +   '<div class="streak">' + esc(c.streak.total_kept || 0) + '<small>words kept</small></div>'
          + '</div>'
          + '<div class="rhythm hidden" id="rhythm-' + esc(c.client_id) + '"></div>'
          + '</div>';
      } else {
        html += '<div class="card client pending">'
          + '<div><div class="name">' + esc(name) + '</div>'
          + '<div class="line">' + esc(c.status_line || 'Invited.') + '</div></div>'
          + '<div class="muted">pending</div></div>';
      }
    }
    host.innerHTML = html;
  }

  // Kept-word momentum sparkline — bars scaled to the busiest day. A quiet day
  // is a short grey bar (the absence of a win), never a surfaced miss.
  function momentumHtml(m) {
    if (!m || !m.buckets || !m.buckets.length) return '';
    var max = 0, i;
    for (i = 0; i < m.buckets.length; i++) { if (m.buckets[i].count > max) max = m.buckets[i].count; }
    var label = (m.sparkline ? m.sparkline + ' — ' : '') + (m.summary || '');
    var bars = '';
    for (i = 0; i < m.buckets.length; i++) {
      var b = m.buckets[i];
      var pct = max > 0 ? Math.max(7, Math.round((b.count / max) * 100)) : 7;
      var cls = b.count > 0 ? 'spark-bar' : 'spark-bar zero';
      var title = esc(b.date) + ': ' + esc(b.count) + ' kept';
      bars += '<div class="' + cls + '" style="height:' + pct + '%" title="' + title + '"></div>';
    }
    return '<div class="momentum">'
      + '<div class="muted momentum-intro">' + esc(m.intro || '') + '</div>'
      + '<div class="spark" role="img" aria-label="' + esc(label) + '">' + bars + '</div>'
      + '<div class="momentum-summary">' + esc(m.summary || '') + '</div>'
      + '</div>';
  }

  // The coach-visible weekly snapshot — the seven-day kept-word summary the
  // person sees on their own /me/report, re-voiced for the coach. Kept-word only,
  // never a miss; the "showed up" line is present only when the bro rang at least
  // once this week. Always shown (even with no active rhythms) so a coach opening
  // a client always sees where their week stands.
  function weekHtml(w) {
    if (!w) return '';
    var html = '<div class="week-snapshot"><div class="muted week-title">This week</div>'
      + '<div class="week-summary">' + esc(w.summary_line || '') + '</div>';
    if (w.showed_up_line) {
      html += '<div class="muted week-showed-up">' + esc(w.showed_up_line) + '</div>';
    }
    return html + '</div>';
  }

  // The ready-to-send between-session note the coach can copy into a text or
  // email. The body is set as textContent (never innerHTML) so its newlines
  // survive and nothing in it can inject markup.
  function noteHtml(noteText) {
    if (!noteText) return '';
    return '<div class="between-note">'
      + '<div class="muted note-title">Between-session note</div>'
      + '<pre class="note-body"></pre>'
      + '<button type="button" class="note-copy">Copy this note</button> '
      + '<button type="button" class="note-share">Share note</button> '
      + '<span class="muted note-status" aria-live="polite"></span>'
      + '</div>';
  }

  function wireNote(panel, noteText) {
    if (!noteText) return;
    var body = panel.querySelector('.note-body');
    if (body) body.textContent = noteText;
    var btn = panel.querySelector('.note-copy');
    var status = panel.querySelector('.note-status');
    if (btn) {
      btn.addEventListener('click', function () {
        var done = function () { if (status) status.textContent = 'Copied — paste it into a text or email.'; };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(noteText).then(done, function () {
            if (status) status.textContent = 'Select the note above and copy it manually.';
          });
        } else if (status) {
          status.textContent = 'Select the note above and copy it manually.';
        }
      });
    }
    // Sending the note. On a phone the native share sheet (navigator.share) is
    // the right home for this — it reaches text, WhatsApp, or email, which is
    // exactly how a coach does a between-session touch. Where Web Share isn't
    // available (most desktop browsers) it degrades to a pre-filled mailto: with
    // the note as the body — the coach twin of /me/report's "Share with coach".
    // No recipient is set either way (the coach fills in their client), so the
    // client's contact never enters the payload.
    var share = panel.querySelector('.note-share');
    if (share) {
      var subjectText = 'A quick note between our sessions';
      var sendByEmail = function () {
        var subject = encodeURIComponent(subjectText);
        var body = encodeURIComponent(noteText);
        window.location.href = 'mailto:?subject=' + subject + '&body=' + body;
        if (status) status.textContent = 'Opening your email — the note is ready to send.';
      };
      share.addEventListener('click', function () {
        var data = { title: subjectText, text: noteText };
        if (navigator.share && (!navigator.canShare || navigator.canShare(data))) {
          navigator.share(data).then(function () {
            if (status) status.textContent = 'Shared — the note is on its way.';
          }, function (err) {
            // A cancelled share sheet is not a failure — say nothing and leave the
            // note in place. Only a genuine Web Share error degrades to email.
            if (err && err.name === 'AbortError') { if (status) status.textContent = ''; return; }
            sendByEmail();
          });
        } else {
          sendByEmail();
        }
      });
    }
  }

  function renderRhythm(panel, d) {
    var week = weekHtml(d && d.week);
    var note = noteHtml(d && d.note_text);
    var momentum = momentumHtml(d && d.momentum);
    var items = (d && d.active_commitments) || [];
    if (!items.length) {
      panel.innerHTML = week + note + momentum + '<div class="muted">' + esc((d && d.rhythm_empty) || 'Nothing on the books right now.') + '</div>';
      wireNote(panel, d && d.note_text);
      return;
    }
    var out = week + note + momentum + '<div class="muted rhythm-intro">' + esc((d && d.rhythm_intro) || '') + '</div>';
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var tzRaw = (it.timezone && it.timezone !== 'UTC') ? ' (' + it.timezone + ')' : '';
      out += '<div class="rhythm-row"><span class="rhythm-title">' + esc(it.title) + '</span>'
        + '<span class="rhythm-cadence">' + esc((it.cadence || 'One-time') + tzRaw) + '</span></div>';
      if (it.next_checkin_label) {
        out += '<div class="rhythm-next">' + esc(it.next_checkin_label) + '</div>';
      }
    }
    panel.innerHTML = out;
    wireNote(panel, d && d.note_text);
  }

  // The roster host is a stable node; delegate rhythm toggles so it survives
  // re-renders. A toggle fetches the client's read-only cadence on demand.
  el('roster').addEventListener('click', function (ev) {
    var a = ev.target && ev.target.closest ? ev.target.closest('.rhythm-toggle') : null;
    if (!a) return;
    ev.preventDefault();
    var id = a.getAttribute('data-id');
    var panel = document.getElementById('rhythm-' + id);
    if (!panel) return;
    if (!panel.classList.contains('hidden')) { hide(panel); a.textContent = 'View rhythm'; return; }
    a.textContent = 'Loading…';
    fetch('/api/coach/clients/' + encodeURIComponent(id), { headers: authHeaders(), cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (data) { renderRhythm(panel, data); show(panel); a.textContent = 'Hide rhythm'; })
      .catch(function () { panel.innerHTML = '<div class="muted">Could not load their rhythm just now.</div>'; show(panel); a.textContent = 'View rhythm'; });
  });

  function showLoadError() {
    hide(el('signin'));
    hide(el('app'));
    if (el('loadErr')) show(el('loadErr'));
  }

  function loadRoster() {
    fetch('/api/coach/clients', { headers: authHeaders(), cache: 'no-store' })
      .then(function (r) {
        if (r.status === 401) { throw new Error('unauthorized'); }
        if (!r.ok) { throw new Error('transient'); }
        return r.json();
      })
      .then(function (data) {
        if (el('loadErr')) hide(el('loadErr'));
        hide(el('signin'));
        show(el('app'));
        render(data);
      })
      .catch(function (err) {
        if (err && err.message === 'unauthorized') {
          try { localStorage.removeItem(TOKEN_KEY); } catch (e) {}
          if (el('loadErr')) hide(el('loadErr'));
          show(el('signin'));
          hide(el('app'));
          return;
        }
        showLoadError();
      });
  }

  el('signinForm').addEventListener('submit', function (ev) {
    ev.preventDefault();
    hide(el('signinErr'));
    fetch('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: el('email').value.trim(), password: el('password').value })
    })
      .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, b: b }; }); })
      .then(function (res) {
        if (!res.ok) { throw new Error(res.b.error || 'Sign in failed'); }
        try { localStorage.removeItem(TOKEN_KEY); } catch (e) {}
        loadRoster();
      })
      .catch(function (e) { var n = el('signinErr'); n.textContent = e.message || 'Sign in failed'; show(n); });
  });

  el('inviteForm').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var n = el('inviteMsg');
    hide(n);
    fetch('/api/coach/clients', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ email: el('inviteEmail').value.trim(), label: el('inviteLabel').value.trim() })
    })
      .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, b: b }; }); })
      .then(function (res) {
        n.textContent = res.b.message || res.b.error || 'Invitation sent.';
        n.className = res.ok ? 'muted' : 'err';
        show(n);
        el('inviteEmail').value = ''; el('inviteLabel').value = '';
        if (res.ok) { loadRoster(); }
      })
      .catch(function () { n.textContent = 'Could not send that invitation.'; n.className = 'err'; show(n); });
  });

  el('signout').addEventListener('click', function (ev) {
    ev.preventDefault();
    var legacyToken = token();
    var headers = {};
    if (legacyToken) headers.Authorization = 'Bearer ' + legacyToken;
    (window.FocusBroSW ? window.FocusBroSW.forget(headers) : Promise.resolve()).then(function () {
      return fetch('/auth/logout', { method: 'POST', headers: headers });
    }).catch(function () {
      // Local sign-out remains available if the network is temporarily down.
    }).then(function () {
      try { localStorage.removeItem(TOKEN_KEY); } catch (e) {}
      show(el('signin')); hide(el('app'));
    });
  });

  function probeCookieSession() {
    fetch('/auth/session?probe=1', { cache: 'no-store' }).then(function (response) {
      if (!response || !response.ok) throw new Error('probe_failed');
      return response.json();
    }).then(function (sess) {
      if (el('loadErr')) hide(el('loadErr'));
      if (sess && sess.authenticated) loadRoster(); else show(el('signin'));
    }).catch(function () { showLoadError(); });
  }

  function restoreCoachSession() {
    var legacyToken = token();
    if (legacyToken) {
      fetch('/auth/exchange?probe=1', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + legacyToken }
      }).then(function (response) {
        if (!response || !response.ok) throw new Error('exchange_failed');
        return response.json();
      }).then(function (data) {
        try { localStorage.removeItem(TOKEN_KEY); } catch (e) {}
        if (el('loadErr')) hide(el('loadErr'));
        if (data && data.success) loadRoster(); else probeCookieSession();
      }).catch(function () {
        showLoadError();
      });
      return;
    }
    probeCookieSession();
  }

  if (el('retryLoad')) {
    el('retryLoad').addEventListener('click', function () {
      hide(el('loadErr'));
      restoreCoachSession();
    });
  }

  restoreCoachSession();
})();
</script>
<script src="/sw-client.js" data-forget-only defer></script>
</body></html>`;
  return page;
}
