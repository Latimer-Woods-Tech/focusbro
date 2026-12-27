// ════════════════════════════════════════════════════════════
// FOCUSBRO — SCHEDULED CHECK-IN DELIVERY  (Contender #10, Phase A · R-205)
// ════════════════════════════════════════════════════════════
// "You said you'd start the taxes at 2. Ready?" — delivered on time.
//
// The accountability core (accountability.js) records a commitment and a
// `commitment_checkins` row scheduled_for the moment you said. THIS module is
// the delivery half: a Worker cron that, every minute, finds check-ins whose
// time has come and sends the warm, anti-shame nudge over the user's channel
// (push now, text when a number + provider are configured; voice is Phase B,
// gated). It then marks each row so it's never sent twice.
//
// THE DESIGN LAW carries through: the only copy this cron emits is
// checkinPromptCopy() from the copy engine — an ally saying "I'm here, let's
// go," never a scold. There is no miss counter anywhere in this path.
//
// Pure + testable: runDueCheckins() takes an env with a D1-shaped `DB` and a
// clock, so the scan/status machine is unit-tested without a live database or
// network. Delivery is config-guarded and degrades gracefully — an unconfigured
// channel marks the check-in `skipped`, never crashes, never touches the timer.
// ════════════════════════════════════════════════════════════

import { checkinPromptCopy, checkinReplyHint, escalationCopy, isDistressSignalingWord, nextOccurrenceISO, pickRecurrence, pickPersona, returnNudgeCopy, ON_OPEN_OCCURRENCE_CONFLICT } from './accountability.js';
import { validateCheckinScript, mapCoachPersona } from './coach-onboarding.js';
import { sendWebPush, vapidConfigured } from './webpush.js';
import { signReplyTicket } from './checkin-reply.js';
import { checkinActionLabels } from './me.js';
import { evaluateContactGate, hasRecordedDisclosure, hasRecordedDisclosureSql, FOLLOWUP_CONSENT_MIN_VERSION, hasFollowupTextConsent, isTelnyxOptOutRejection, isValidIanaTimezone, isWithinQuietHours, localHour, makeFetchTimeoutController, nextInstantWhere, revokeCarrierOptOutConsent, resolveSmsDispatchClock, SMS_DISPATCH_WINDOW_MS, SMS_DISPATCH_SAFETY_MARGIN_MS, SMS_MIN_FETCH_BUDGET_MS } from './consent.js';
import { hasVerifiedTextChannel } from './phone-verify.js';
import { recheckDueProRefunds } from './pro.js';
import { isSmsOutboundEnabled, measureSmsSegments, normalizeTypographicGsm7, fitSingleSegmentSms, reserveSmsSegments } from './sms-gate.js';
const SMS_METER = Symbol('tickSmsMeter');
import { generateUUID } from './middleware.js';
import { recordEvent, EVENTS } from './events.js';

export const SAFE_ERROR_CATEGORIES = Object.freeze(new Set([
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError',
  'URIError', 'EvalError', 'AggregateError', 'DOMException',
]));

export function safeErrorCategory(err) {
  const raw = err && typeof err.name === 'string' ? err.name : '';
  return SAFE_ERROR_CATEGORIES.has(raw) ? raw : 'Error';
}

const SAFE_CRON_STAGE_LABELS = Object.freeze(new Set([
  'delivery', 'escalation', 'return_nudge', 'retention_purge',
]));

export function sanitizeStageErrors(stageErrors) {
  if (!Array.isArray(stageErrors)) return [];
  return stageErrors.map((e) => {
    const rawStage = e && typeof e.stage === 'string' ? e.stage : '';
    const rawErr = e && typeof e.error === 'string' ? e.error : '';
    return {
      stage: SAFE_CRON_STAGE_LABELS.has(rawStage) ? rawStage : 'unknown',
      error: SAFE_ERROR_CATEGORIES.has(rawErr) ? rawErr : 'Error',
    };
  });
}

// ════════════════════════════════════════════════════════════
// PER-TICK SUBREQUEST BUDGET  (FBQ-09)
// ════════════════════════════════════════════════════════════
// A scheduled invocation may make at most 1,000 subrequests on the paid plan (50
// on free) and every D1 call and outbound fetch is one. A worst-case tick (100
// deliveries + 50 escalations + 50 return nudges) made ~1,150, and the late stages
// sit in try/catch, so they would have died silently behind a green heartbeat.
// Now every D1 call and send is counted against ONE budget threaded through the
// three stages; a stage that finds its ceiling reached finishes the row in hand
// (a claimed row is never abandoned mid-send) and stops, leaving the rest due for
// the next tick. Ceilings reserve a slice for the late stages so a deliveries
// backlog can never starve them for good: deliveries stop at limit - 2R,
// escalations at limit - R, return nudges at limit (R = 15% of limit).
// A D1 batch() is one subrequest, so it is counted as one.

/** Subrequests one tick may spend: well under the 1,000 cap, leaving room for the heartbeat + summary writes. */
export const TICK_BUDGET = 800;
const STAGE_RESERVE = 0.15;
/** Worst-case calls one row may still make after the budget check passed (claim, lookups, <=5 pushes, writes). */
const ROW_MARGIN = 12;
const BUDGET = Symbol('tickBudget');
const REFUND_CHECKED = Symbol('tickRefundChecked');

/** A fresh tick budget. `hasRoom(stage)`: may that stage still START another row? */
export function makeTickBudget(limit = TICK_BUDGET) {
  const reserve = Math.floor(limit * STAGE_RESERVE);
  const ceilings = { delivery: limit - 2 * reserve, escalation: limit - reserve, return_nudge: limit };
  return {
    limit, used: 0,
    hasRoom(stage) { return this.used + ROW_MARGIN <= ceilings[stage]; },
    summary() { return { limit, used: this.used, exhausted: this.used + ROW_MARGIN > limit }; },
  };
}

/** Count `n` outbound fetches against the tick budget carried on `env` (no-op without one). */
function spendFetch(env, n = 1) {
  const b = env && env[BUDGET];
  if (b) b.used += n;
}

/** `env` with a DB whose every query (and fetch, via spendFetch) counts against `budget`. */
function meterEnv(env, budget) {
  const wrap = (st) => ({
    raw: st,
    bind: (...a) => wrap(st.bind(...a)),
    run: (...a) => { budget.used++; return st.run(...a); },
    first: (...a) => { budget.used++; return st.first(...a); },
    all: (...a) => { budget.used++; return st.all(...a); },
  });
  const DB = { prepare: (sql) => wrap(env.DB.prepare(sql)) };
  if (typeof env.DB.batch === 'function') {
    DB.batch = (list) => { budget.used++; return env.DB.batch(list.map((x) => x.raw || x)); };
  }
  return { ...env, DB, [BUDGET]: budget };
}

/**
 * Keep a recurring commitment's rhythm alive: once its due check-in has left
 * `pending` (sent / skipped / failed), queue the next occurrence if one isn't
 * already scheduled. Idempotent, and a no-op for one-shots or a commitment
 * that is no longer active. This is the delivery-side safety net that
 * complements the in-app resolve path — the chain continues even when a
 * check-in is never answered or no channel is configured yet.
 *
 * @returns {Promise<boolean>} true if a new occurrence was inserted.
 */
export async function materializeNextOccurrence(env, row, nowISO) {
  const nextISO = nextOccurrenceFor(row, nowISO);
  if (!nextISO) return false;
  return changed(await occurrenceInsert(env, row, nextISO, nowISO).run());
}

/** The next occurrence's instant, or null for a one-shot / inactive commitment. */
function nextOccurrenceFor(row, nowISO) {
  if (pickRecurrence(row.recurrence) === 'none') return null;
  if (row.commitment_status && row.commitment_status !== 'active') return null;
  return nextOccurrenceISO({
    recurrence: row.recurrence,
    timezone: row.timezone,
    localTime: row.local_time,
    afterISO: nowISO,
  }) || null;
}

/**
 * The next-occurrence INSERT as ONE statement (FBQ-09: it was a SELECT then an
 * INSERT). The NOT EXISTS is the fast path, the partial unique index (FBQ-05 R4)
 * the guarantee: the app's resolve path inserting the same occurrence in between
 * turns a lost race into a no-op instead of a second nudge. `andWhere` lets a
 * batch condition it on the finishing write having landed.
 */
function occurrenceInsert(env, row, nextISO, nowISO, andWhere = { sql: '', binds: [] }) {
  return env.DB.prepare(
    `INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
     SELECT ?, ?, ?, ?, ?, 'pending'
      WHERE NOT EXISTS (SELECT 1 FROM commitment_checkins
             WHERE commitment_id = ? AND status = 'pending' AND scheduled_for > ?)${andWhere.sql}
     ${ON_OPEN_OCCURRENCE_CONFLICT}`
  ).bind(generateUUID(), row.commitment_id, row.user_id, nextISO, row.channel, row.commitment_id, nowISO, ...andWhere.binds);
}

/** True when a D1 write reports it changed at least one row. */
function changed(res) {
  return !!(res && res.meta && res.meta.changes > 0);
}

/** Max delivery attempts before a check-in is parked as `failed` (transient errors only). */
export const MAX_ATTEMPTS = 3;

/**
 * How long past its scheduled moment a check-in may still go out as a timely
 * nudge. Beyond this the moment has passed: "ready to start the taxes you said
 * you'd do at 2?" arriving this late is a nag about a gone moment — the exact
 * opposite of the on-time ally the design LAW requires — so a stale occurrence
 * is RETIRED without a late send instead of firing it. A one-shot is parked
 * no-shame (never a miss, never a count); a recurring commitment still
 * materializes its next occurrence on-beat, and the silent-miss warm door
 * (R-286/R-288) greets the person warmly on return. Deliberately longer than any
 * overnight quiet-hours deferral (which IS delivered on purpose once its window
 * opens — evaluated before this guard), so this only ever catches an
 * unambiguously-passed moment: a recovered cron outage (the #74 crons death), a
 * stuck consent/quiet-hours gate, or a long provider backlog.
 */
export const MAX_CHECKIN_LATENESS_MIN = 24 * 60;

/**
 * True when a delivery provider's HTTP status describes a PERMANENT failure —
 * one that can never succeed on retry (e.g. Telnyx 400/422 for a mistyped or
 * unreachable number). These are parked `failed` on the first attempt instead
 * of burning the remaining ticks against a send that will never land.
 *
 * Retryable-therefore-NOT-permanent: network/timeout (status 0), any 5xx
 * (server-side, transient), and the two 4xx that are explicitly transient —
 * 408 Request Timeout and 429 Too Many Requests (back off and retry). Anything
 * unknown falls through as transient, so we never fail-fast on a status we
 * can't confidently call permanent.
 *
 * @param {number} status  an HTTP status code (0 for a network error)
 */
export function isPermanentDeliveryError(status) {
  const s = Number(status) || 0;
  if (s === 408 || s === 429) return false;
  return s >= 400 && s < 500;
}

/** Default batch size per cron tick. */
const DEFAULT_LIMIT = 100;

/**
 * Pages one tick may scan (FBQ-06). A row held for quiet hours / the night guard
 * is parked with `next_attempt_at` and drops out of the scan until its hold ends,
 * but the tick that FIRST holds it still spends a batch slot on it. When a full
 * page held rows, the tick scans again (now without them) so a due row queued
 * behind a wall of newly held ones still goes out this tick. Bounded at 2 so a
 * cold tick (every row newly held, ~3 queries each) stays well under the D1
 * per-invocation call cap; a longer wall clears on the following ticks.
 */
const MAX_SCAN_PAGES = 2;

/**
 * Park a held row until its hold ends (FBQ-06): the scan skips it until then, so
 * it costs nothing per tick and never occupies the batch. Conditional on
 * 'pending' so an answer or re-pend that moved it is never overwritten. A null
 * `until` (no end found) leaves the row scannable, as before. Non-fatal.
 */
async function holdUntil(env, checkinId, until) {
  if (!until) return;
  try {
    await env.DB.prepare(
      `UPDATE commitment_checkins SET next_attempt_at = ? WHERE id = ? AND status = 'pending'`
    ).bind(until, checkinId).run();
  } catch (err) {
    console.error('[checkins-cron] hold failed:', safeErrorCategory(err));
  }
}

/**
 * Minutes a claimed check-in stays `sending` before another tick may reclaim it
 * (FBQ-05). A claim is taken per row, right before that row's send, so it only
 * has to outlive ONE row's delivery. 15 minutes is the platform's wall-time cap
 * for a scheduled invocation, so a lease can never expire under a cron tick that
 * is still alive and still sending: an expired lease means the claimer is gone.
 * The cost is that a row whose tick died waits up to 15 minutes, well inside
 * the 24h staleness window (MAX_CHECKIN_LATENESS_MIN).
 * FBQ-08: every push send now has a 5s timeout, so one row's delivery is bounded
 * to seconds; 15 minutes is therefore generous, and deliberately left unchanged
 * (a shorter lease would only add duplicate-send risk for no benefit).
 */
export const SEND_LEASE_MIN = 15;

/**
 * Deliver a single already-loaded check-in row and return the outcome.
 * Does NOT touch the database — the caller applies the status transition.
 *
 * @param {object} env
 * @param {object} row  { checkin_id, commitment_id, user_id, channel, title, persona }
 * @returns {Promise<{ status: 'sent'|'skipped'|'failed', detail: string, deactivate?: string[] }>}
 *   `deactivate` lists push endpoints that returned 404/410 (gone) to be disabled.
 */
export async function deliverCheckin(env, row) {
  // A coached client hears their COACH's configured voice + opening line; a
  // self-directed user is completely unchanged. This is the delivery half of the
  // coach's pen (coach-onboarding.js slice 1 validated + stored it) — the line a
  // coach authored is now the first thing the person actually hears.
  const distress = isDistressSignalingWord(row.title);
  const coach = await resolveCoachCheckin(env, row.user_id);
  const persona = distress ? 'ally' : (coach ? mapCoachPersona(coach.voice_persona) : row.persona);
  const opener = !distress && coach ? safeCoachOpener(coach.script) : '';

  // Seed the nudge on the per-occurrence check-in id so a recurring commitment
  // rotates its wording across days (never the same wallpaper line twice running)
  // while a retry of THIS occurrence always reads identically. Falls back to the
  // commitment id if the row somehow lacks a check-in id.
  const nudge = checkinPromptCopy({
    title: row.title, persona, seed: row.checkin_id ?? row.commitment_id,
  });
  const message = opener ? `${opener}\n\n${nudge}` : nudge;
  const channel = row.channel === 'text' ? 'text' : 'push';

  // Text has no action buttons, so the nudge itself invites the reply — that's
  // what makes the two-way loop (DONE / LATER / HELP ME START) discoverable over
  // SMS. Push carries its own in-app actions, so it stays clean.
  if (channel === 'text') {
    const smsPrefix = buildSmsCheckinPrefix({ opener, title: row.title, persona, seed: row.checkin_id ?? row.commitment_id });
    const smsSuffix = smsReplyStopHint(smsPrefix, checkinReplyHint(persona, { title: row.title }));
    const textOut = await deliverText(env, { ...row, _preserveTypography: Boolean(opener) }, smsPrefix, {
      suffix: smsSuffix,
      nowISO: row._nowISO,
      expectedPhone: row._verifiedPhone || null,
      checkinId: row.checkin_id || null,
      commitmentId: row.commitment_id || null,
      claimLeaseUntil: row._claimLeaseUntil || null,
      latchMode: row._claimLeaseUntil ? 'scheduled' : null,
      clockMs: row._clockMs,
      startedAtMs: row._startedAtMs,
    });
    if (textOut.fallbackToPush) {
      const pushOut = await deliverPush(env, row, message);
      if (pushOut.status === 'sent' || pushOut.status === 'failed') return pushOut;
      if (textOut.unconfiguredWithoutFlag && pushOut.detail === 'push_not_configured') {
        return { ...pushOut, status: 'skipped', detail: 'text_not_configured' };
      }
      return { ...pushOut, status: 'skipped', detail: `${textOut.detail}_${pushOut.detail}` };
    }
    return textOut;
  }
  return deliverPush(env, row, message);
}

/**
 * A coach's opening line, but ONLY if it still passes the never-shame battery
 * at read time. The line is already validated at the write boundary
 * (coach-onboarding.js), so this is defence in depth: a line that somehow fails
 * validation — an older row, a direct DB write — is dropped and the client gets
 * the warm standard nudge instead. A shaming line can never reach a person, even
 * one stored out-of-band. THE DESIGN LAW, enforced twice.
 * @param {string} script
 * @returns {string} the safe opening line, or '' to fall back to the standard nudge
 */
function safeCoachOpener(script) {
  const v = validateCheckinScript(script);
  return v.ok ? v.value : '';
}

/**
 * Resolve the coach-configured opening line + voice for a client's check-in, or
 * null when this user is not a consented client of a coach who has set up
 * check-ins.
 *
 * CONSENT BY CONSTRUCTION: only an `active` coach_clients link is ever
 * considered — a pending / declined / removed link never lets a coach's voice
 * reach the person. A client linked to more than one coach resolves
 * deterministically to their earliest active link, so the voice never flickers
 * between ticks. One indexed `.first()` lookup (idx_coach_clients_client), so a
 * check-in is never fanned out into a double send. Non-fatal: any error resolves
 * to null and the standard nudge is delivered — the coach layer never breaks a
 * self-directed check-in.
 * @param {object} env
 * @param {string} userId
 * @returns {Promise<{script:string, voice_persona:string}|null>}
 */
async function resolveCoachCheckin(env, userId) {
  try {
    const row = await env.DB.prepare(
      `SELECT kcfg.script AS script, kcfg.voice_persona AS voice_persona
         FROM coach_clients cc
         JOIN coach_operators co ON co.user_id = cc.coach_user_id
         JOIN coach_checkin_config kcfg ON kcfg.operator_id = co.operator_id
        WHERE cc.client_user_id = ? AND cc.status = 'active'
        ORDER BY cc.created_at ASC, cc.id ASC
        LIMIT 1`,
    ).bind(userId).first();
    return row && row.script ? row : null;
  } catch {
    return null;
  }
}

/**
 * The voice a check-in to this user should speak in across the WHOLE ladder — the
 * first nudge, the escalation knock, the return nudge. When they are the consented
 * client of a coach who has set up check-ins, it is the coach's mapped voice; when
 * they are self-directed, it is the fallback (the commitment's own persona). Same
 * consent-by-construction + deterministic single-link resolution as the delivery
 * path (`resolveCoachCheckin`), so a coached client never hears their coach's voice
 * open the conversation and then a stranger's voice finish it. Non-fatal by
 * inheritance: a resolution error falls back to the person's own persona.
 *
 * @param {object} env
 * @param {string} userId
 * @param {string} fallbackPersona  the persona to speak in when there is no coach
 * @returns {Promise<string>} the persona the copy engine should speak in
 */
async function checkinVoice(env, userId, fallbackPersona) {
  const coach = await resolveCoachCheckin(env, userId);
  return coach ? mapCoachPersona(coach.voice_persona) : fallbackPersona;
}

/** Deliver over Web Push to every active subscription the user has. */
async function deliverPush(env, row, message) {
  if (!vapidConfigured(env)) return { status: 'skipped', detail: 'push_not_configured' };

  const subs = await env.DB.prepare(
    `SELECT endpoint, p256dh, auth FROM push_subscriptions
      WHERE user_id = ? AND is_active = 1`
  ).bind(row.user_id).all();
  const list = (subs && subs.results) || [];
  if (list.length === 0) return { status: 'skipped', detail: 'no_subscription' };

  // The notification IS the check-in. Two buttons answer it in place — the two
  // the /me/ card leads with — so keeping a word never requires opening an app.
  // "I did it" resolves through a one-tap ticket (a service worker has no
  // session); "Not yet" lands on the word with the warm reschedule open. And a
  // plain tap lands on the word itself — never the toolkit home.
  const labels = checkinActionLabels();
  const reply = await signReplyTicket(env.JWT_SECRET, row.checkin_id);
  const wordUrl = `/me/?word=${encodeURIComponent(row.commitment_id)}`;
  const payload = {
    title: 'FocusBro',
    body: message,
    tag: `checkin-${row.commitment_id}`,
    actions: [
      { action: 'kept', title: labels.kept },
      { action: 'not-yet', title: labels.missed },
    ],
    data: { type: 'checkin', commitment_id: row.commitment_id, checkin_id: row.checkin_id, url: wordUrl, reply },
  };

  let anySent = false;
  let lastErr = 'push_failed';
  const deactivate = [];
  const suspect = [];
  // FBQ-08 R3: bounded concurrent fan-out; each send carries its own timeout, so
  // one hung endpoint costs at most PUSH_TIMEOUT_MS, not the whole tick.
  const results = await sendAll(env, list, payload);
  results.forEach((r, i) => {
    if (r.ok) anySent = true;
    else {
      lastErr = r.error || lastErr;
      if (r.gone) deactivate.push(list[i].endpoint);
      else if (r.suspect) suspect.push(list[i].endpoint);
    }
  });

  if (anySent) return { status: 'sent', detail: 'push', deactivate, suspect, pushOk: true };
  return { status: 'failed', detail: lastErr, deactivate, suspect };
}

/** Max pushes in flight for one check-in (a user holds at most 5 active subscriptions). */
const PUSH_CONCURRENCY = 5;

/** sendWebPush over `subs`, PUSH_CONCURRENCY at a time, results in input order. */
async function sendAll(env, subs, payload) {
  const out = [];
  spendFetch(env, subs.length);
  for (let i = 0; i < subs.length; i += PUSH_CONCURRENCY) {
    out.push(...await Promise.all(subs.slice(i, i + PUSH_CONCURRENCY).map((s) => sendWebPush(env, s, payload))));
  }
  return out;
}

/**
 * FBQ-08 R5: retire 400/403 subscriptions only with proof the server side works.
 * A 400/403 is what a dead subscription answers, but also what EVERY subscription
 * answers if our VAPID key/subject or encryption is misconfigured, and a mass
 * deactivation of the whole user base is unrecoverable (people would have to
 * re-subscribe). So they are retired only when another push in the same pass
 * succeeded (the config demonstrably works); otherwise they are kept and the
 * condition is logged loudly. 404/410 never wait: those are unambiguous.
 */
async function settleSuspects(env, suspects, anyPushOk) {
  if (!suspects.length) return;
  if (!anyPushOk) {
    console.error(`[checkins-cron] push_vapid_suspect: ${suspects.length} endpoint(s) answered 400/403 and NO push succeeded in this pass — kept active (check VAPID_* config)`);
    return;
  }
  for (const endpoint of suspects) {
    try {
      await env.DB.prepare(`UPDATE push_subscriptions SET is_active = 0 WHERE endpoint = ?`).bind(endpoint).run();
    } catch { /* non-fatal */ }
  }
}

function smsReplyStopHint(prefix, fullHint) {
  const full = String(fullHint || '');
  if (!full) return '';
  if (measureSmsSegments(`${prefix}\n${full}`).segments <= 1) return full;
  const normPrefix = normalizeTypographicGsm7(prefix);
  const normFull = normalizeTypographicGsm7(full);
  if (measureSmsSegments(normPrefix).encoding === 'gsm7' && measureSmsSegments(normFull).encoding === 'gsm7') {
    return (measureSmsSegments(normPrefix).units + 1 + measureSmsSegments(normFull).units <= 160)
      ? normFull : 'Reply DONE, LATER to try again, or HELP ME START. STOP=end';
  }
  return 'Reply DONE or LATER. STOP=end';
}

function truncateTitleForSms(title, maxLen) {
  const raw = String(title || 'the thing');
  if (raw.length <= maxLen) return raw;
  let out = ''; let used = 0;
  for (const ch of raw) { if (used + ch.length > maxLen - 3) break; out += ch; used += ch.length; }
  return out.trimEnd() + '...';
}

function buildSmsCheckinPrefix({ opener, title, persona, seed, isEscalation = false }) {
  const copyFn = isEscalation ? escalationCopy : checkinPromptCopy;
  if (isDistressSignalingWord(title)) return copyFn({ title, persona, seed });
  const fullNudge = copyFn({ title, persona, seed });
  const full = opener ? `${opener}\n\n${fullNudge}` : fullNudge;
  if (measureSmsSegments(full).segments <= 1 && String(title || '').length <= 36) return full;
  const shortNudge = copyFn({ title: truncateTitleForSms(title, opener ? 22 : 36), persona, seed });
  return opener ? `${opener}\n\n${shortNudge}` : shortNudge;
}

async function maybeRecheckDueRefundsOncePerTick(env, budget, nowISO) {
  if (!env || !env.STRIPE_SECRET_KEY || (budget && budget[REFUND_CHECKED])) return;
  if (budget) budget[REFUND_CHECKED] = true;
  await recheckDueProRefunds(env, { nowISO, spendFetch: (n) => spendFetch(env, n) });
}

const TELNYX_FETCH_TIMEOUT_MS = 10_000;

async function buildSmsIdempotencyKey({ kind, checkinId, scheduledFor, from, to, text }) {
  const safeKind = kind === 'escalation' ? 'esc' : 'sched';
  const parts = [
    safeKind,
    String(checkinId || 'anon'),
    String(scheduledFor || ''),
    String(from || '').trim(),
    String(to || '').trim(),
    String(text || ''),
  ];
  const canonical = parts.map((p) => `${p.length}:${p}`).join('|');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  const hex48 = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 48);
  return `fb-${safeKind}-${hex48}`;
}

async function deliverText(env, row, message, opts = {}) {
  const clockMs = (opts && typeof opts.clockMs === 'function') ? opts.clockMs : () => Date.now();
  const startedAtMs = (opts && Number.isFinite(opts.startedAtMs)) ? opts.startedAtMs : clockMs();
  if (!isSmsOutboundEnabled(env)) {
    const unconfiguredWithoutFlag = (!env || (!env.TELNYX_API_KEY || !env.TELNYX_FROM_NUMBER)) && (!env || env.SMS_OUTBOUND_ENABLED === undefined);
    return { status: 'skipped', detail: 'sms_outbound_disabled', fallbackToPush: true, unconfiguredWithoutFlag };
  }
  if (!env.TELNYX_API_KEY || !env.TELNYX_FROM_NUMBER) return { status: 'skipped', detail: 'text_not_configured' };
  const expectedPhone = (opts && typeof opts.expectedPhone === 'string' && opts.expectedPhone.trim())
    || (row && typeof row._verifiedPhone === 'string' && row._verifiedPhone.trim())
    || null;
  const user = await env.DB.prepare(`SELECT phone, phone_verified_at FROM users WHERE id = ?`).bind(row.user_id).first();
  const to = user && typeof user.phone === 'string' ? user.phone.trim() : '';
  if (!to) return { status: 'skipped', detail: 'no_phone' };
  if (!hasVerifiedTextChannel(user) || (expectedPhone && to !== expectedPhone)) {
    return { status: 'skipped', detail: 'phone_unverified', fallbackToPush: true };
  }
  const suffix = typeof opts.suffix === 'string' ? opts.suffix : '';
  const outboundText = fitSingleSegmentSms(message, suffix, { separator: suffix ? '\n' : '', normalizeTypographyIfNeeded: true });
  const cap = await reserveSmsSegments(env, { scopeKey: row.user_id || to, secondaryScopeKey: to, segments: 1, nowISO: opts.nowISO });
  if (env && env[BUDGET] && cap.counts) env[BUDGET][SMS_METER] = cap.counts;
  if (!cap.allowed) {
    return cap.reason === 'cap_exhausted'
      ? { status: 'skipped', detail: 'sms_cap_exhausted', fallbackToPush: true }
      : { status: 'failed', detail: 'refused_db_error', permanent: false };
  }

  const checkinId = (opts && typeof opts.checkinId === 'string' && opts.checkinId.trim())
    || (row && typeof row.checkin_id === 'string' && row.checkin_id.trim())
    || null;
  const commitmentId = (opts && typeof opts.commitmentId === 'string' && opts.commitmentId.trim())
    || (row && typeof row.commitment_id === 'string' && row.commitment_id.trim())
    || null;
  const latchMode = (opts && (opts.latchMode === 'scheduled' || opts.latchMode === 'escalation'))
    ? opts.latchMode
    : (!opts.isEscalation && opts.claimLeaseUntil && checkinId ? 'scheduled' : null);
  const claimLeaseUntil = (opts && typeof opts.claimLeaseUntil === 'string' && opts.claimLeaseUntil) || null;
  const escalationClaimUntil = (opts && typeof opts.escalationClaimUntil === 'string' && opts.escalationClaimUntil) || null;
  const claimedScheduledFor = (row && typeof row.scheduled_for === 'string' && row.scheduled_for) ? row.scheduled_for : null;
  const dispatchClockMs = resolveSmsDispatchClock(env, opts);

  const readPostMeterState = () => env.DB.prepare(
    `SELECT u.phone AS phone, u.phone_verified_at AS phone_verified_at,
            c.status AS consent_status, c.phone AS consent_phone,
            c.consent_version AS consent_version, c.consent_text AS consent_text, c.granted_at AS consent_granted_at,
            c.quiet_start AS quiet_start, c.quiet_end AS quiet_end, c.timezone AS consent_timezone,
            EXISTS (
              SELECT 1 FROM sms_send_counters dlk
               WHERE dlk.scope = 'deleting_user'
                 AND dlk.scope_key = u.id
                 AND dlk.updated_at > ?
            ) AS deleting_user,
            CASE WHEN ? IS NULL THEN 'active'
                 ELSE (SELECT m.status FROM commitments m WHERE m.id = ? AND m.user_id = u.id)
            END AS commitment_status,
            CASE WHEN ? IS NULL THEN 'text'
                 ELSE (SELECT m.channel FROM commitments m WHERE m.id = ? AND m.user_id = u.id)
            END AS commitment_channel,
            CASE WHEN ? IS NULL THEN NULL
                 ELSE (SELECT ck.last_error FROM commitment_checkins ck WHERE ck.id = ? AND ck.user_id = u.id)
            END AS checkin_last_error,
            CASE
              WHEN ? = 'scheduled' THEN EXISTS (
                SELECT 1 FROM commitment_checkins ck
                 WHERE ck.id = ? AND ck.user_id = u.id
                   AND ck.status = 'sending' AND ck.lease_until = ? AND ck.responded_at IS NULL
                   AND ck.channel = 'text'
                   AND (? IS NULL OR ck.scheduled_for = ?)
              )
              WHEN ? = 'escalation' THEN EXISTS (
                SELECT 1 FROM commitment_checkins ck
                 WHERE ck.id = ? AND ck.user_id = u.id
                   AND ck.status = 'sent' AND ck.responded_at IS NULL
                   AND COALESCE(ck.escalated_at, '') = '' AND ck.escalation_retry_after = ?
              )
              ELSE 1
            END AS occurrence_ok,
            CASE WHEN ? = 'escalation'
                 THEN COALESCE((SELECT ep.ceiling FROM escalation_prefs ep WHERE ep.user_id = u.id), 'text')
                 ELSE 'text'
            END AS escalation_ceiling,
            CASE WHEN ? IN ('scheduled', 'escalation')
                 THEN EXISTS (SELECT 1 FROM pro_purchases pp WHERE pp.user_id = u.id AND pp.status = 'paid' AND pp.refunded_at IS NULL)
                 ELSE 1
            END AS pro_ok
       FROM users u
       LEFT JOIN contact_consent c ON c.user_id = u.id AND c.channel = 'text'
      WHERE u.id = ?`
  ).bind(
    new Date(dispatchClockMs()).toISOString(),
    commitmentId, commitmentId,
    commitmentId, commitmentId,
    checkinId, checkinId,
    latchMode, checkinId, claimLeaseUntil, claimedScheduledFor, claimedScheduledFor,
    latchMode, checkinId, escalationClaimUntil,
    latchMode,
    latchMode,
    row.user_id,
  ).first();

  const baseNowISO = opts.nowISO || new Date().toISOString();
  const baseNowMs = Date.parse(baseNowISO);
  const currentDeliveryNowISO = () => {
    const elapsed = Math.max(0, clockMs() - startedAtMs);
    return Number.isNaN(baseNowMs) ? new Date().toISOString() : new Date(baseNowMs + elapsed).toISOString();
  };
  const scheduledTz = (row && typeof row.commitment_timezone === 'string' && row.commitment_timezone.trim())
    || (row && typeof row.timezone === 'string' && row.timezone.trim())
    || (row && typeof row._initialGuardTz === 'string' && row._initialGuardTz.trim())
    || 'UTC';

  const evaluateFreshState = (state, evalNowISO) => {
    if (state && Number(state.deleting_user) === 1) {
      return { blocked: { status: 'skipped', detail: 'opted_out', fallbackToPush: false } };
    }
    const stateTo = state && typeof state.phone === 'string' ? state.phone.trim() : '';
    const stateConsentedPhone = state && typeof state.consent_phone === 'string' ? state.consent_phone.trim() : '';
    if (!state || stateTo !== to || !hasVerifiedTextChannel(state) || (expectedPhone && stateTo !== expectedPhone)) {
      return { blocked: { status: 'skipped', detail: 'phone_unverified', fallbackToPush: !opts.isEscalation } };
    }
    if (state.consent_status !== 'granted' || !hasRecordedDisclosure({ granted_at: state.consent_granted_at, consent_version: state.consent_version, consent_text: state.consent_text }) || !stateConsentedPhone || stateConsentedPhone !== stateTo) {
      return {
        blocked: {
          status: 'skipped',
          detail: state.consent_status === 'revoked' ? 'opted_out' : 'no_consent',
          fallbackToPush: !opts.isEscalation,
        },
      };
    }
    const rawSchedCommitmentTz = (row && row.commitment_timezone != null) ? String(row.commitment_timezone).trim() : '';
    const rawSchedRowTz = (row && row.timezone != null) ? String(row.timezone).trim() : '';
    const rawConsentTz = (state.consent_timezone != null) ? String(state.consent_timezone).trim() : '';
    if (
      (rawConsentTz && !isValidIanaTimezone(rawConsentTz))
      || (rawSchedCommitmentTz && !isValidIanaTimezone(rawSchedCommitmentTz))
      || (rawSchedRowTz && !isValidIanaTimezone(rawSchedRowTz))
    ) {
      return { blocked: { status: 'skipped', detail: 'invalid_timezone', fallbackToPush: !opts.isEscalation } };
    }
    if (commitmentId && state.commitment_status !== 'active') {
      return { blocked: { status: 'skipped', detail: 'commitment_inactive' } };
    }
    if (latchMode === 'scheduled') {
      if (state.commitment_channel && state.commitment_channel !== 'text') {
        return { blocked: { status: 'superseded', detail: 'channel_changed' } };
      }
      if (Number(state.pro_ok) !== 1) {
        return { blocked: { status: 'skipped', detail: 'text_is_pro', fallbackToPush: true } };
      }
    }
    if (latchMode === 'escalation') {
      if (!hasFollowupTextConsent(state)) {
        return { blocked: { status: 'skipped', detail: 'no_followup_consent' } };
      }
      if (state.escalation_ceiling === 'none') {
        return { blocked: { status: 'skipped', detail: 'ceiling_none' } };
      }
      if (Number(state.pro_ok) !== 1) {
        return { blocked: { status: 'skipped', detail: 'not_pro' } };
      }
    }
    if (latchMode && Number(state.occurrence_ok) !== 1) {
      return { blocked: { status: 'superseded', detail: 'occurrence_answered_or_lost' } };
    }
    const pinnedConsentTz = rawConsentTz;
    const recipientTz = pinnedConsentTz || scheduledTz;
    const nightOpts = {
      scheduledISO: row && row.scheduled_for,
      scheduledTz,
      recipientTz,
      isEscalation: Boolean(opts && opts.isEscalation),
    };
    if (isBlockedByNightGuard(evalNowISO, nightOpts)) {
      const until = nextInstantWhere(evalNowISO, (iso) => !isBlockedByNightGuard(iso, nightOpts));
      return { blocked: { status: 'deferred', detail: 'quiet_hours', until } };
    }
    if (isWithinQuietHours(evalNowISO, recipientTz, state.quiet_start, state.quiet_end)) {
      const until = nextInstantWhere(evalNowISO, (iso) => !isWithinQuietHours(iso, recipientTz, state.quiet_start, state.quiet_end));
      return { blocked: { status: 'deferred', detail: 'quiet_hours', until } };
    }
    return {
      blocked: null,
      recipientTz,
      nightOpts,
      pinnedQuietStart: state.quiet_start === null || state.quiet_start === undefined ? '' : String(state.quiet_start),
      pinnedQuietEnd: state.quiet_end === null || state.quiet_end === undefined ? '' : String(state.quiet_end),
      pinnedConsentTz,
    };
  };

  const fresh = await readPostMeterState();
  const finalNowISO = currentDeliveryNowISO();
  const checked = evaluateFreshState(fresh, finalNowISO);
  if (checked.blocked) return checked.blocked;

  const { recipientTz, nightOpts, pinnedQuietStart, pinnedQuietEnd, pinnedConsentTz } = checked;
  const fromNumber = String(env.TELNYX_FROM_NUMBER || '').trim();
  const occurrenceStamp = opts.isEscalation
    ? `${(row && row.scheduled_for) || ''}|${(row && row.delivered_at) || ''}`
    : String((row && row.scheduled_for) || '');

  // If a prior uncertain attempt for THIS occurrence + recipient/sender phone persisted a frozen
  // `{ key, from, to, text, scheduledFor, tries }` record in `commitment_checkins.last_error`,
  // reuse BOTH `frozen.text` and `frozen.key` so an intervening `commitment.title` edit (or
  // intervening quiet-hours / dispatch-lease deferral) cannot alter the payload hash and cause a
  // duplicate SMS transmission on retry.
  let effectiveText = outboundText;
  let idempotencyKey = null;
  let priorAttemptMarker = null;
  let priorAttemptTries = 0;
  // Always use the post-claim `checkin_last_error` read from D1 (`fresh`) so an overlapping tick
  // that scanned `row.last_error = null` before an earlier tick timed out cannot ignore or
  // overwrite the earlier tick's frozen `__sms_attempt__:` payload!
  const rawLastError = (checkinId && fresh && 'checkin_last_error' in fresh)
    ? String(fresh.checkin_last_error || '')
    : String((row && row.last_error) || '');
  if (rawLastError.startsWith('__sms_attempt__:')) {
    try {
      const frozen = JSON.parse(rawLastError.slice('__sms_attempt__:'.length));
      if (
        frozen
        && typeof frozen.key === 'string'
        && /^fb-(?:sched|esc)-[0-9a-f]{48}$/.test(frozen.key)
        && typeof frozen.text === 'string'
        && frozen.text.length > 0
        && String(frozen.to || '').trim() === to
        && String(frozen.from || '').trim() === fromNumber
        && String(frozen.scheduledFor || '') === occurrenceStamp
      ) {
        effectiveText = frozen.text;
        idempotencyKey = frozen.key;
        priorAttemptTries = Number.isInteger(frozen.tries) && frozen.tries > 0 ? frozen.tries : 1;
        priorAttemptMarker = rawLastError;
      }
    } catch { /* ignore malformed marker and mint fresh */ }
  }
  if (!idempotencyKey) {
    idempotencyKey = await buildSmsIdempotencyKey({
      kind: opts.isEscalation ? 'escalation' : 'scheduled',
      checkinId: checkinId || commitmentId || `${(row && row.user_id) || 'u'}-${opts.nowISO || ''}`,
      scheduledFor: occurrenceStamp,
      from: fromNumber,
      to,
      text: effectiveText,
    });
  }
  const makeAttemptMarker = (tries) => `__sms_attempt__:${JSON.stringify({
    key: idempotencyKey,
    from: fromNumber,
    to,
    text: effectiveText,
    scheduledFor: occurrenceStamp,
    tries,
  })}`;
  const attemptMarker = priorAttemptMarker || makeAttemptMarker(1);

  let markedInFlight = false;
  let dispatchUntilMs = 0;
  let dispatchNonce = '';
  const clearInflightCounter = async () => {
    if (!dispatchNonce) return;
    const runDelete = () => env.DB.prepare(
      `DELETE FROM sms_send_counters WHERE scope = 'inflight_user' AND (bucket_date = ? OR updated_at <= ?)`
    ).bind(dispatchNonce, new Date(dispatchClockMs()).toISOString()).run();
    try {
      await runDelete();
    } catch {
      try { await runDelete(); } catch { /* expires at dispatchUntilISO */ }
    }
  };

  if (latchMode && checkinId) {
    const followupConsentSql = latchMode === 'escalation'
      ? `\n            AND (COALESCE(c.consent_version, '') >= '${FOLLOWUP_CONSENT_MIN_VERSION}' OR LOWER(COALESCE(c.consent_text, '')) LIKE '%follow-up%')`
      : '';
    const scheduledChannelSql = latchMode === 'scheduled' ? ` AND m.channel = 'text'` : '';
    const dispatchNowMs = dispatchClockMs();
    const dispatchNowISO = new Date(dispatchNowMs).toISOString();
    const consentAndParentExistsSql =
      `AND EXISTS (
         SELECT 1 FROM users u
          INNER JOIN contact_consent c ON c.user_id = u.id AND c.channel = 'text'
          WHERE u.id = ?
            AND u.phone IS NOT NULL AND TRIM(u.phone) = ?
            AND u.phone_verified_at IS NOT NULL
            AND c.status = 'granted'
            AND ${hasRecordedDisclosureSql('c')}
            AND c.phone IS NOT NULL AND TRIM(c.phone) = ?${followupConsentSql}
            AND COALESCE(CAST(c.quiet_start AS TEXT), '') = ?
            AND COALESCE(CAST(c.quiet_end AS TEXT), '') = ?
            AND COALESCE(TRIM(c.timezone), '') = ?
       )
       AND NOT EXISTS (
         SELECT 1 FROM sms_send_counters dlk
          WHERE dlk.scope = 'deleting_user'
            AND dlk.scope_key = commitment_checkins.user_id
            AND dlk.updated_at > ?
       )
       AND EXISTS (SELECT 1 FROM commitments m WHERE m.id = commitment_checkins.commitment_id AND m.status = 'active'${scheduledChannelSql})
       AND EXISTS (SELECT 1 FROM pro_purchases pp WHERE pp.user_id = commitment_checkins.user_id AND pp.status = 'paid' AND pp.refunded_at IS NULL)`;
    const consentBinds = [row.user_id, to, to, pinnedQuietStart, pinnedQuietEnd, pinnedConsentTz, dispatchNowISO];
    dispatchUntilMs = dispatchNowMs + SMS_DISPATCH_WINDOW_MS;
    const dispatchUntilISO = new Date(dispatchUntilMs).toISOString();
    dispatchNonce = `inflight:${crypto.randomUUID()}`;

    let latchOk = false;
    try {
      let insStmt;
      let updStmt;
      if (latchMode === 'scheduled') {
        const whereSql = `WHERE id = ? AND status = 'sending' AND lease_until = ? AND responded_at IS NULL
              AND channel = 'text' AND (? IS NULL OR scheduled_for = ?)
              AND COALESCE(commitment_checkins.last_error, '') = ?
              ${consentAndParentExistsSql}`;
        const whereBinds = [checkinId, claimLeaseUntil, claimedScheduledFor, claimedScheduledFor, rawLastError, ...consentBinds];
        insStmt = env.DB.prepare(
          `INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
           SELECT 'inflight_user', commitment_checkins.user_id, ?, 1, ?
             FROM commitment_checkins
            ${whereSql}
            LIMIT 1`
        ).bind(dispatchNonce, dispatchUntilISO, ...whereBinds);
        updStmt = env.DB.prepare(
          `UPDATE commitment_checkins
              SET last_error = ?
            ${whereSql}`
        ).bind(attemptMarker, ...whereBinds);
      } else {
        const whereSql = `WHERE id = ? AND delivered_at IS ? AND status = 'sent' AND responded_at IS NULL
              AND COALESCE(escalated_at, '') = '' AND escalation_retry_after = ?
              AND COALESCE(commitment_checkins.last_error, '') = ?
              ${consentAndParentExistsSql}
              AND COALESCE((SELECT ep.ceiling FROM escalation_prefs ep WHERE ep.user_id = commitment_checkins.user_id), 'text') != 'none'`;
        const whereBinds = [checkinId, (row && row.delivered_at) ?? null, escalationClaimUntil, rawLastError, ...consentBinds];
        insStmt = env.DB.prepare(
          `INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
           SELECT 'inflight_user', commitment_checkins.user_id, ?, 1, ?
             FROM commitment_checkins
            ${whereSql}
            LIMIT 1`
        ).bind(dispatchNonce, dispatchUntilISO, ...whereBinds);
        updStmt = env.DB.prepare(
          `UPDATE commitment_checkins
              SET last_error = ?
            ${whereSql}`
        ).bind(attemptMarker, ...whereBinds);
      }

      if (typeof env.DB.batch === 'function') {
        const [insRes, updRes] = await env.DB.batch([insStmt, updStmt]);
        latchOk = changed(insRes) && changed(updRes);
        if (!latchOk && changed(insRes)) await clearInflightCounter();
      } else {
        const insRes = await insStmt.run();
        const updRes = changed(insRes) ? await updStmt.run() : null;
        latchOk = changed(insRes) && changed(updRes);
        if (!latchOk && changed(insRes)) await clearInflightCounter();
      }
    } catch {
      dispatchNonce = '';
      return { status: 'failed', detail: 'pre_send_latch_failed', permanent: false };
    }

    if (!latchOk) {
      dispatchNonce = '';
      const afterMissNowISO = currentDeliveryNowISO();
      const afterMiss = await readPostMeterState().catch(() => null);
      if (afterMiss) {
        const rechecked = evaluateFreshState(afterMiss, afterMissNowISO);
        if (rechecked.blocked) return rechecked.blocked;
        if (
          (afterMiss.quiet_start === null || afterMiss.quiet_start === undefined ? '' : String(afterMiss.quiet_start)) !== pinnedQuietStart
          || (afterMiss.quiet_end === null || afterMiss.quiet_end === undefined ? '' : String(afterMiss.quiet_end)) !== pinnedQuietEnd
          || ((afterMiss.consent_timezone && String(afterMiss.consent_timezone).trim()) || '') !== pinnedConsentTz
        ) {
          return { status: 'deferred', detail: 'quiet_hours', until: afterMissNowISO };
        }
      }
      return { status: 'superseded', detail: 'claim_or_commitment_lost' };
    }
    markedInFlight = true;
  }

  try {
    // Distributed serialization, unified `sms_send_counters` ('inflight_user') drain fence & Telnyx Idempotency-Key:
    // `preLatch` above atomically inserts `scope = 'inflight_user'` into `sms_send_counters` (immune to
    // `commitment_checkins` snooze/merge writes) AND freezes `attemptMarker` in `commitment_checkins.last_error`
    // WITHOUT setting `status = 'sent'`, `delivered_at`, or `escalated_at`.
    // Synchronous post-latch clock & dispatch-deadline checks — ZERO awaits between these checks and fetch(...)!
    const postLatchNowISO = currentDeliveryNowISO();
    let postLatchDeferredUntil = null;
    if (isBlockedByNightGuard(postLatchNowISO, nightOpts)) {
      postLatchDeferredUntil = nextInstantWhere(postLatchNowISO, (iso) => !isBlockedByNightGuard(iso, nightOpts));
    } else if (isWithinQuietHours(postLatchNowISO, recipientTz, fresh.quiet_start, fresh.quiet_end)) {
      postLatchDeferredUntil = nextInstantWhere(postLatchNowISO, (iso) => !isWithinQuietHours(iso, recipientTz, fresh.quiet_start, fresh.quiet_end));
    }
    if (postLatchDeferredUntil !== null) {
      let preLatchRollbackChanged = false;
      if (markedInFlight && latchMode === 'scheduled') {
        const runRollback = () => env.DB.prepare(
          `UPDATE commitment_checkins
              SET status = 'pending', delivered_at = NULL, next_attempt_at = ?, last_error = ?, lease_until = NULL
            WHERE id = ? AND status = 'sending' AND lease_until = ? AND responded_at IS NULL`
        ).bind(postLatchDeferredUntil || null, priorAttemptMarker, checkinId, claimLeaseUntil).run();
        try {
          const rb = await runRollback();
          preLatchRollbackChanged = changed(rb);
        } catch {
          try {
            const rbRetry = await runRollback();
            preLatchRollbackChanged = changed(rbRetry);
          } catch { /* remains status='sending' (delivered_at=NULL); lease sweep recovers one-shot & recurring */ }
        }
        return {
          status: 'deferred',
          detail: 'quiet_hours',
          until: postLatchDeferredUntil,
          preLatchRolledBack: true,
          preLatchRollbackChanged,
        };
      }
      if (markedInFlight && latchMode === 'escalation') {
        const runEscRollback = () => env.DB.prepare(
          `UPDATE commitment_checkins
              SET escalation_retry_after = ?, last_error = ?
            WHERE id = ? AND status = 'sent' AND responded_at IS NULL AND COALESCE(escalated_at, '') = ''`
        ).bind(postLatchDeferredUntil || null, priorAttemptMarker, checkinId).run();
        try {
          await runEscRollback();
        } catch {
          try { await runEscRollback(); } catch { /* escalation_retry_after lease expires cleanly */ }
        }
      }
      return {
        status: 'deferred',
        detail: 'quiet_hours',
        until: postLatchDeferredUntil,
        preLatchRolledBack: Boolean(markedInFlight),
        preLatchRollbackChanged,
      };
    }

    let fetchTimeoutMs = TELNYX_FETCH_TIMEOUT_MS;
    if (markedInFlight) {
      // Enforce dispatch-marker deadline synchronously BEFORE calling fetch(...) — ZERO awaits!
      fetchTimeoutMs = dispatchUntilMs - dispatchClockMs() - SMS_DISPATCH_SAFETY_MARGIN_MS;
      if (fetchTimeoutMs < SMS_MIN_FETCH_BUDGET_MS) {
        const restoreOrClearAttempt = () => env.DB.prepare(
          `UPDATE commitment_checkins SET last_error = ? WHERE id = ? AND last_error = ?`
        ).bind(priorAttemptMarker, checkinId, attemptMarker).run();
        try {
          await restoreOrClearAttempt();
        } catch {
          try { await restoreOrClearAttempt(); } catch { /* reconciled on next tick */ }
        }
        return {
          status: 'failed',
          detail: 'dispatch_lease_expired',
          permanent: false,
          preserveAttemptMarker: priorAttemptMarker,
        };
      }
    }

    spendFetch(env);
    const timeoutCtrl = makeFetchTimeoutController(fetchTimeoutMs);
    const fetchInit = {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${env.TELNYX_API_KEY}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({ from: env.TELNYX_FROM_NUMBER, to, text: effectiveText }),
    };
    if (timeoutCtrl.signal) fetchInit.signal = timeoutCtrl.signal;
    let res;
    try {
      res = await fetch('https://api.telnyx.com/v2/messages', fetchInit)
        .catch((e) => ({ ok: false, status: 0, _netErr: (e && e.message) || 'network_error' }));
    } finally {
      timeoutCtrl.clear();
    }

    const status = Number(res.status) || 0;
    if (res.ok) {
      return { status: 'sent', detail: 'text', idempotencyKey };
    }
    const nextAttemptTries = priorAttemptTries + 1;
    const postFetchAttemptMarker = makeAttemptMarker(nextAttemptTries);
    // HTTP 409 Conflict at Telnyx means a duplicate request for this Idempotency-Key is still in flight
    // (NOT yet finalized to 2xx or 4xx); keep retryable without stamping delivered_at / escalated_at.
    if (status === 409) {
      return {
        status: 'failed',
        detail: 'telnyx_idempotency_in_progress',
        permanent: false,
        idempotencyKey,
        attemptMarker: postFetchAttemptMarker,
        uncertainEscalationRetry: nextAttemptTries < MAX_ATTEMPTS,
      };
    }
    if (!res._netErr && status >= 400 && status < 500 && typeof res.text === 'function') {
      const errBody = await res.text().catch(() => '');
      if (isTelnyxOptOutRejection(status, errBody)) {
        await revokeCarrierOptOutConsent(env, { to, userId: row && row.user_id });
        return {
          status: 'skipped',
          detail: 'opted_out',
          carrierOptOut: true,
        };
      }
    }
    const permanent = res._netErr ? false : isPermanentDeliveryError(status);
    const uncertainTransport = Boolean(res._netErr) || status === 408;
    const preserveFrozenAttempt = uncertainTransport || status >= 500 || (!permanent && priorAttemptMarker !== null);
    return {
      status: 'failed',
      detail: (res._netErr || `telnyx_status_${status}`),
      permanent,
      idempotencyKey,
      attemptMarker: preserveFrozenAttempt ? postFetchAttemptMarker : null,
      clearAttemptMarker: permanent,
      uncertainEscalationRetry: (uncertainTransport || status >= 500 || (!permanent && priorAttemptMarker !== null)) && nextAttemptTries < MAX_ATTEMPTS,
    };
  } finally {
    if (markedInFlight) {
      await clearInflightCounter();
    }
  }
}

/**
 * Find every pending check-in whose time has come and deliver it.
 * Safe under overlapping ticks (FBQ-05): each due row is claimed
 * ('pending' → 'sending' under a lease) before it is sent, so only one tick
 * ever sends it, and the finishing write applies only while the claim still
 * holds, so an answer recorded mid-send is never overwritten.
 *
 *   pending ──claim──▶ sending ──sent / skipped / failed──▶ (terminal)
 *      ▲                  │ └──retryable failure──▶ pending
 *      └──lease expired───┘   (answered mid-send: kept/missed/… stands)
 *
 * @param {object} env  Worker env with a D1-shaped `DB`
 * @param {object} [opts] { now?: ISO string, limit?: number }
 * @returns {Promise<{scanned:number, sent:number, skipped:number, failed:number, retry:number, deferred:number, reclaimed:number, contended:number, superseded:number}>}
 */
export async function runDueCheckins(rawEnv, opts = {}) {
  const clockMs = (opts && typeof opts.clockMs === 'function') ? opts.clockMs : () => Date.now();
  const startedAtMs = clockMs();
  const budget = opts.budget || makeTickBudget();
  const env = meterEnv(rawEnv, budget);
  const now = opts.now || new Date().toISOString();
  const nowMs = Date.parse(now);
  const limit = Number(opts.limit) > 0 ? Number(opts.limit) : DEFAULT_LIMIT;
  const summary = { scanned: 0, sent: 0, skipped: 0, failed: 0, retry: 0, deferred: 0, stale: 0, materialized: 0, reclaimed: 0, contended: 0, superseded: 0, skipped_for_budget: 0 };
  const leaseUntil = new Date((Number.isNaN(nowMs) ? Date.now() : nowMs) + SEND_LEASE_MIN * 60 * 1000).toISOString();
  await maybeRecheckDueRefundsOncePerTick(env, budget, now);

  // FBQ-05 R3: a claim whose lease has passed belongs to an invocation that died
  // mid-send. Return it to the queue so it is not stranded (it may have gone out
  // once; at-least-once beats never). A NULL lease on a 'sending' row is treated
  // as expired for the same reason.
  let hasOrphanRecurring = false;
  try {
    const sweepStmt = env.DB.prepare(
      `UPDATE commitment_checkins
          SET status = 'pending', lease_until = NULL, next_attempt_at = NULL,
              last_error = CASE WHEN last_error LIKE '__sms_attempt__:%' THEN last_error ELSE 'lease_expired' END
        WHERE status = 'sending' AND (lease_until IS NULL OR lease_until < ?)`
    ).bind(now);
    const orphanRecurringWhereSql =
      `WHERE m.status = 'active'
         AND m.recurrence IS NOT NULL AND m.recurrence != '' AND m.recurrence != 'none'
         AND EXISTS (
           SELECT 1 FROM commitment_checkins prev
            WHERE prev.commitment_id = m.id
              AND prev.status IN ('sent', 'skipped', 'failed', 'kept', 'missed', 'rescheduled')
         )
         AND NOT EXISTS (
           SELECT 1 FROM commitment_checkins open_ck
            WHERE open_ck.commitment_id = m.id
              AND (
                open_ck.status IN ('pending', 'sending')
                OR (
                  open_ck.status = 'awaiting_time'
                  AND NOT EXISTS (
                    SELECT 1 FROM commitment_checkins newer
                     WHERE newer.commitment_id = m.id
                       AND newer.id <> open_ck.id
                       AND newer.status IN ('sent', 'skipped', 'failed', 'kept', 'missed', 'rescheduled')
                       AND newer.scheduled_for >= open_ck.scheduled_for
                  )
                )
              )
         )`;
    const orphanProbeStmt = env.DB.prepare(
      `UPDATE commitments SET updated_at = updated_at
        WHERE id IN (
          SELECT m.id FROM commitments m
           ${orphanRecurringWhereSql}
           LIMIT 1
        )`
    );
    if (typeof env.DB.batch === 'function') {
      const [swept, orphanProbe] = await env.DB.batch([sweepStmt, orphanProbeStmt]);
      summary.reclaimed = changed(swept) ? swept.meta.changes : 0;
      hasOrphanRecurring = changed(orphanProbe);
    } else {
      const swept = await sweepStmt.run();
      summary.reclaimed = changed(swept) ? swept.meta.changes : 0;
      hasOrphanRecurring = changed(await orphanProbeStmt.run());
    }
  } catch (err) {
    console.error('[checkins-cron] lease sweep failed:', safeErrorCategory(err));
  }

  // Self-heal active recurring commitments whose prior occurrence reached a terminal/pre-latched
  // state while a post-latch rollback or materialization D1 write failed, so no recurring series stalls.
  if (hasOrphanRecurring) {
    try {
      const orphans = await env.DB.prepare(
        `SELECT m.id AS commitment_id, m.user_id, m.channel, m.recurrence, m.timezone, m.local_time, m.status AS commitment_status
           FROM commitments m
          WHERE m.status = 'active'
            AND m.recurrence IS NOT NULL AND m.recurrence != '' AND m.recurrence != 'none'
            AND EXISTS (
              SELECT 1 FROM commitment_checkins prev
               WHERE prev.commitment_id = m.id
                 AND prev.status IN ('sent', 'skipped', 'failed', 'kept', 'missed', 'rescheduled')
            )
            AND NOT EXISTS (
              SELECT 1 FROM commitment_checkins open_ck
               WHERE open_ck.commitment_id = m.id
                 AND (
                   open_ck.status IN ('pending', 'sending')
                   OR (
                     open_ck.status = 'awaiting_time'
                     AND NOT EXISTS (
                       SELECT 1 FROM commitment_checkins newer
                        WHERE newer.commitment_id = m.id
                          AND newer.id <> open_ck.id
                          AND newer.status IN ('sent', 'skipped', 'failed', 'kept', 'missed', 'rescheduled')
                          AND newer.scheduled_for >= open_ck.scheduled_for
                     )
                   )
                 )
            )
          LIMIT ?`
      ).bind(Math.min(limit, 25)).all();
      for (const orphanRow of (orphans && orphans.results) || []) {
        if (!budget.hasRoom('delivery')) break;
        try {
          if (await materializeNextOccurrence(env, orphanRow, now)) summary.materialized++;
        } catch (err) {
          console.error('[checkins-cron] recurring self-heal failed:', safeErrorCategory(err));
        }
      }
    } catch (err) {
      console.error('[checkins-cron] recurring orphan scan failed:', safeErrorCategory(err));
    }
  }

  // FBQ-06: a held row (next_attempt_at in the future) is outside the scan, and
  // idx_checkins_eligible orders pending rows by the instant they become due, so
  // a held row is not even read until its hold ends. A hold is only ever set on
  // a due row and every re-pend clears it, so the eligible instant is never
  // before scheduled_for; the claim below re-checks scheduled_for regardless.
  const seen = new Set();
  const scanPage = async () => {
    const due = await env.DB.prepare(
    `SELECT c.id AS checkin_id, c.commitment_id, c.user_id, c.channel,
            c.scheduled_for, COALESCE(c.attempts, 0) AS attempts, c.last_error, m.title, m.persona,
            m.recurrence, m.timezone, m.local_time, m.status AS commitment_status,
            EXISTS (SELECT 1 FROM pro_purchases pp
                     WHERE pp.user_id = c.user_id AND pp.status = 'paid' AND pp.refunded_at IS NULL) AS is_pro,
            EXISTS (SELECT 1 FROM users u WHERE u.id = c.user_id
                     AND u.phone_verified_at IS NOT NULL AND TRIM(COALESCE(u.phone, '')) != '') AS phone_ok
       FROM commitment_checkins c
       JOIN commitments m ON m.id = c.commitment_id
      WHERE c.status = 'pending' AND COALESCE(c.next_attempt_at, c.scheduled_for) <= ?
      ORDER BY COALESCE(c.next_attempt_at, c.scheduled_for) ASC
      LIMIT ?`
    ).bind(now, limit).all();
    const fetched = (due && due.results) || [];
    // A row this tick already handled (left pending for a retry) is not re-run.
    return { rows: fetched.filter((r) => !seen.has(r.checkin_id)), full: fetched.length >= limit, held: 0 };
  };

  // FBQ-08 R5: 400/403 endpoints seen this tick, retired at the end only if some
  // push in the same tick succeeded (see settleSuspects).
  let tickPushOk = false;
  const tickSuspects = [];

  let page = { rows: [], full: true, held: -1 };
  for (let pages = 0; ;) {
    // FBQ-09: out of budget → start no new row (the one in hand was finished
    // last iteration); what is left stays 'pending' for the next tick.
    if (!budget.hasRoom('delivery')) { summary.skipped_for_budget = page.rows.length; break; }
    if (!page.rows.length) {
      // Scan again only while the last page was full AND held rows filled it.
      if (!page.full || page.held === 0 || pages >= MAX_SCAN_PAGES) break;
      page = await scanPage();
      pages++;
      if (!page.rows.length) break;
    }
    const scanned = page.rows.shift();
    seen.add(scanned.checkin_id);
    summary.scanned++;

    // PRO (2026-10-01): a text check-in is a FocusBro Pro feature — every SMS
    // costs money. A free person's text check-in is delivered as a PUSH instead
    // (same nudge, same moment). The stored channel is left as the person chose
    // it, so it starts texting the moment Pro is on. With no push subscription
    // the row parks with an explicit reason — never dropped silently, never a
    // text. Decided BEFORE the consent gate, so a free person's phone and
    // consent row are never even read on this path.
    // FBQ-12 (default ruling): a number that has not been verified has NO text
    // channel — the same push fallback applies (hasVerifiedTextChannel's SQL twin).
    const textNotPro = scanned.channel === 'text' && !Number(scanned.is_pro);
    const textUnverified = scanned.channel === 'text' && !textNotPro && !Number(scanned.phone_ok);
    let textPhoneConsentReset = false;
    let row = (textNotPro || textUnverified) ? { ...scanned, channel: 'push' } : scanned;

    // CONSENT BY CONSTRUCTION (TCPA): text/voice cannot send without granted
    // consent, inside recipient quiet hours, or after opt-out. Push is app UX,
    // not TCPA-scoped, so evaluateContactGate returns {allow:true} for it.
    let outcome;
    try {
      const gate = await evaluateContactGate(env, {
        userId: row.user_id, channel: row.channel, nowISO: now,
      });
      if (gate.defer) {
        // Held inside quiet hours: leave the row pending (no attempt bump) and
        // parked until the window ends, when a tick delivers it. Never dropped.
        summary.deferred++;
        page.held++;
        await holdUntil(env, row.checkin_id, gate.until);
        continue;
      }
      if (gate.skip) {
        if (gate.fallbackToPush && row.channel === 'text') {
          textPhoneConsentReset = true;
          row = { ...row, channel: 'push' };
        } else {
          outcome = { status: 'skipped', detail: gate.skip };
        }
      } else if (gate.verifiedPhone) {
        row = { ...row, _verifiedPhone: gate.verifiedPhone };
      }
    } catch (err) {
      outcome = { status: 'failed', detail: (err && err.message) || 'consent_gate_error' };
    }

    // Too old to be a timely nudge? Retire it instead of nagging late (see
    // MAX_CHECKIN_LATENESS_MIN). Checked only AFTER the quiet-hours defer above
    // (a deferred row `continue`s and never reaches here), so a check-in held
    // pending on purpose overnight and delivered when its window opens is never
    // mistaken for stale — only an unambiguously-passed moment (recovered cron
    // outage, stuck gate, provider backlog) lands here. Parked no-shame; the
    // recurring materialize below keeps the rhythm on-beat.
    if (!outcome && !Number.isNaN(nowMs) && row.scheduled_for) {
      const scheduledMs = Date.parse(row.scheduled_for);
      if (!Number.isNaN(scheduledMs) && nowMs - scheduledMs > MAX_CHECKIN_LATENESS_MIN * 60 * 1000) {
        outcome = { status: 'skipped', detail: 'stale' };
      }
    }

    // NIGHT GUARD (R-291, extended to the FIRST rung) — a scheduled text is
    // delivered at the person's CHOSEN local_time on time, so it needs no
    // structural night floor (unlike the UNSCHEDULED escalation / return nudge).
    // But a recovered-cron backlog, a stuck gate, or a provider backlog can slip
    // that delivery hours late — and the ONLY night guards left on this path are
    // the opt-in TCPA quiet-hours gate (a no-op for a text-consented user who
    // never set a window: quiet_start === quiet_end → NO quiet hours) and a 24h
    // staleness cap far too wide to stop a 3am landing. So a check-in the person
    // scheduled for a DAYTIME hour could still buzz at 3am the exact way #335's
    // escalation once could — the trust-breaking intrusion the LAW forbids. When
    // the night landing is purely an artifact of LATENESS (its chosen local hour
    // was daytime, but delivery would land at night NOW), defer to a later
    // daytime tick — leave it pending, no attempt bump, exactly like a
    // quiet-hours defer. A person who deliberately scheduled a NIGHT check-in
    // (scheduled_for's own local hour is at night) is honored, untouched — the
    // guard narrows nothing they chose. Text only: push is silent app UX, not a
    // ring that wakes anyone. Read the SAME recipient clock the TCPA gate uses.
    // Checked AFTER the stale retire above, so a genuinely stale (>24h) night
    // check-in is parked no-shame, not deferred toward forever.
    if (!outcome && row.channel === 'text') {
      const rawRowTz = row.timezone === null || row.timezone === undefined ? '' : String(row.timezone).trim();
      if (rawRowTz && !isValidIanaTimezone(rawRowTz)) {
        row = { ...row, channel: 'push' };
      }
    }
    if (!outcome && row.channel === 'text') {
      const guardTz = await nightGuardTimezone(env, row.user_id, row.timezone);
      row = { ...row, _initialGuardTz: guardTz };
      const schedTz = (row.timezone && String(row.timezone).trim()) || guardTz;
      const nightOpts = {
        scheduledISO: row.scheduled_for,
        scheduledTz: schedTz,
        recipientTz: guardTz,
        isEscalation: false,
      };
      if (isBlockedByNightGuard(now, nightOpts)) {
        summary.deferred++;
        page.held++;
        await holdUntil(env, row.checkin_id, nextInstantWhere(now, (iso) => !isBlockedByNightGuard(iso, nightOpts)));
        continue;
      }
    }

    // FBQ-05 R1: claim the row before sending. Held rows `continue`d above
    // without claiming, so a hold never strands a row as 'sending'. A row with
    // an outcome already (gate skip, stale) sends nothing and is finished below
    // from 'pending'. Losing the claim means another tick (or an answer) got
    // there first: leave the row alone.
    const claimed = !outcome;
    if (claimed) {
      let claim = null;
      try {
        claim = await env.DB.prepare(
          `UPDATE commitment_checkins SET status = 'sending', lease_until = ?, next_attempt_at = NULL
            WHERE id = ? AND status = 'pending' AND scheduled_for <= ?
              AND EXISTS (SELECT 1 FROM commitments m WHERE m.id = commitment_checkins.commitment_id AND m.status = 'active')`
        ).bind(leaseUntil, row.checkin_id, now).run();
      } catch (err) {
        console.error('[checkins-cron] claim failed:', safeErrorCategory(err));
        summary.retry++;
        continue;
      }
      if (!changed(claim)) { summary.contended++; continue; }
    }

    if (!outcome) {
      try {
        outcome = await deliverCheckin(env, {
          ...row,
          _nowISO: now,
          _claimLeaseUntil: claimed ? leaseUntil : null,
          _clockMs: clockMs,
          _startedAtMs: startedAtMs,
        });
      } catch (err) {
        outcome = { status: 'failed', detail: (err && err.message) || 'deliver_error' };
      }
      if (outcome && outcome.detail === 'commitment_inactive') {
        row = { ...row, commitment_status: 'inactive' };
      }
      // Name WHY a free person's text check-in could not be delivered as push.
      if (textNotPro && outcome.status === 'skipped') {
        outcome = { ...outcome, detail: `text_is_pro_${outcome.detail}` };
      }
      if (textUnverified && outcome.status === 'skipped') {
        outcome = { ...outcome, detail: `phone_unverified_${outcome.detail}` };
      }
      if (textPhoneConsentReset && outcome.status === 'skipped') {
        outcome = { ...outcome, detail: `no_consent_${outcome.detail}` };
      }
    }

    if (outcome.status === 'superseded') {
      summary.superseded++;
      continue;
    }

    if (outcome.pushOk) tickPushOk = true;
    if (outcome.suspect && outcome.suspect.length) tickSuspects.push(...outcome.suspect);

    // Disable any subscriptions the push service reported as gone.
    if (outcome.deactivate && outcome.deactivate.length) {
      for (const endpoint of outcome.deactivate) {
        try {
          await env.DB.prepare(
            `UPDATE push_subscriptions SET is_active = 0 WHERE endpoint = ?`
          ).bind(endpoint).run();
        } catch { /* non-fatal */ }
      }
    }

    // FBQ-05 R2: every finishing write applies only while the row is still ours
    // — 'sending' under this tick's lease, or (no claim taken) still 'pending'.
    const ours = claimed
      ? { sql: `status = 'sending' AND lease_until = ?`, binds: [leaseUntil] }
      : { sql: `status = 'pending'`, binds: [] };
    if (outcome.status === 'sent') {
      // Instrument "the bro showed up" — a delivered nudge is the moat's core
      // signal (IMPROVEMENT_PLAN L1). Recorded on the send itself, whatever the
      // row says afterwards. Non-fatal; never aborts the batch.
      try {
        await recordEvent(env, {
          userId: row.user_id, type: EVENTS.CHECKIN_DELIVERED,
          data: { commitment_id: row.commitment_id, channel: outcome.detail === 'push' ? 'push' : (row.channel === 'text' ? 'text' : 'push') },
        });
      } catch { /* non-fatal */ }
    }

    let leftPending = false;
    let batchedNext = false;
    try {
      if (outcome.status === 'sent') {
        const makeSentUpd = () => env.DB.prepare(
          `UPDATE commitment_checkins
              SET status = 'sent', delivered_at = ?, attempts = COALESCE(attempts,0) + 1, last_error = NULL, lease_until = NULL
            WHERE id = ? AND ${ours.sql}`
        ).bind(now, row.checkin_id, ...ours.binds);
        const upd = makeSentUpd();
        // FBQ-09 R2: the finishing write and the next occurrence go in ONE batch
        // (one subrequest, one transaction). The finishing write stays conditional
        // on the lease; the insert only lands if it did. If the batch itself
        // throws (the insert can never be allowed to cost the 'sent' mark: an
        // unmarked row would be re-sent), fall back to the plain write alone.
        const nextISO = nextOccurrenceFor(row, now);
        let res, nextRes = null;
        if (nextISO && env.DB.batch) {
          try {
            [res, nextRes] = await env.DB.batch([upd, occurrenceInsert(env, row, nextISO, now, {
              sql: ` AND EXISTS (SELECT 1 FROM commitment_checkins WHERE id = ? AND status = 'sent' AND delivered_at = ?)`,
              binds: [row.checkin_id, now],
            })]);
            batchedNext = true;
          } catch (err) {
            console.error('[checkins-cron] finish batch failed, writing alone:', safeErrorCategory(err));
          }
        }
        if (!res) {
          try {
            res = await makeSentUpd().run();
          } catch {
            res = await makeSentUpd().run();
          }
        }
        if (changed(nextRes)) summary.materialized++;
        if (changed(res)) { summary.sent++; leftPending = true; } else summary.superseded++;
      } else if (outcome.status === 'deferred') {
        if (outcome.preLatchRolledBack) {
          if (!outcome.preLatchRollbackChanged) summary.superseded++;
          else { summary.deferred++; page.held++; }
        } else {
          const res = await env.DB.prepare(
            `UPDATE commitment_checkins
                SET status = 'pending', next_attempt_at = ?,
                    last_error = CASE WHEN last_error LIKE '__sms_attempt__:%' THEN last_error ELSE NULL END,
                    lease_until = NULL
              WHERE id = ? AND ${ours.sql}`
          ).bind(outcome.until || null, row.checkin_id, ...ours.binds).run();
          if (!changed(res)) summary.superseded++;
          else { summary.deferred++; page.held++; }
        }
      } else if (outcome.status === 'skipped') {
        // Terminal park, no shame, no retry storm: either no channel is available
        // for this user, carrier reported opt-out, or the moment aged out (detail 'stale').
        const nextAttempts = (Number(row.attempts) || 0) + 1;
        const res = await env.DB.prepare(
          `UPDATE commitment_checkins
              SET status = 'skipped', attempts = ?, last_error = ?, delivered_at = NULL, lease_until = NULL
            WHERE id = ? AND ${ours.sql}`
        ).bind(nextAttempts, outcome.detail, row.checkin_id, ...ours.binds).run();
        if (!changed(res)) summary.superseded++;
        else { if (outcome.detail === 'stale') summary.stale++; else summary.skipped++; leftPending = true; }
      } else if (outcome.detail === 'dispatch_lease_expired') {
        summary.retry++;
        const expiredErrVal = outcome.preserveAttemptMarker
          || ((typeof row.last_error === 'string' && row.last_error.startsWith('__sms_attempt__:')) ? row.last_error : 'dispatch_lease_expired');
        await env.DB.prepare(
          `UPDATE commitment_checkins
              SET status = 'pending', last_error = ?, delivered_at = NULL, lease_until = NULL
            WHERE id = ? AND ${ours.sql}`
        ).bind(expiredErrVal, row.checkin_id, ...ours.binds).run();
      } else {
        // Delivery failure: bump attempts. Park as 'failed' once the retry cap
        // is hit — OR immediately when the error is permanent / uncertain SMS transport.
        const nextAttempts = (Number(row.attempts) || 0) + 1;
        const terminal = outcome.permanent === true || nextAttempts >= MAX_ATTEMPTS;
        if (terminal) summary.failed++; else summary.retry++;
        // A retry releases the claim back to 'pending' for the next tick; preserve
        // any frozen `__sms_attempt__:` payload across non-terminal retries unless
        // Telnyx deterministically rejected pre-acceptance (`clearAttemptMarker`).
        const rowPriorAttempt = (!outcome.clearAttemptMarker && typeof row.last_error === 'string' && row.last_error.startsWith('__sms_attempt__:'))
          ? row.last_error
          : null;
        const nextErrorValue = !terminal
          ? (outcome.attemptMarker || outcome.preserveAttemptMarker || rowPriorAttempt || outcome.detail)
          : outcome.detail;
        const preserveD1AttemptSql = (!terminal && !outcome.clearAttemptMarker)
          ? `CASE WHEN ? LIKE '__sms_attempt__:%' THEN ? WHEN last_error LIKE '__sms_attempt__:%' THEN last_error ELSE ? END`
          : `?`;
        const errorBinds = (!terminal && !outcome.clearAttemptMarker)
          ? [nextErrorValue, nextErrorValue, nextErrorValue]
          : [nextErrorValue];
        const res = await env.DB.prepare(
          `UPDATE commitment_checkins
              SET status = ?, attempts = ?, last_error = ${preserveD1AttemptSql}, delivered_at = NULL, lease_until = NULL
            WHERE id = ? AND ${ours.sql}`
        ).bind(terminal ? 'failed' : 'pending', nextAttempts, ...errorBinds, row.checkin_id, ...ours.binds).run();
        if (terminal && changed(res)) leftPending = true;
      }
    } catch (err) {
      console.error('[checkins-cron] status update failed:', safeErrorCategory(err));
    }

    // Once this occurrence is off the pending queue, keep a recurring
    // commitment's rhythm going by queuing the next one (idempotent no-op
    // otherwise). A materialize failure never aborts the batch.
    if (leftPending && !batchedNext) {
      try {
        if (await materializeNextOccurrence(env, row, now)) summary.materialized++;
      } catch (err) {
        console.error('[checkins-cron] materialize failed:', safeErrorCategory(err));
      }
    }
  }

  await settleSuspects(env, tickSuspects, tickPushOk);
  const meterCounts = (budget && budget[SMS_METER]) || null;
  console.log(JSON.stringify({ event: 'sms_meter', outbound_enabled: isSmsOutboundEnabled(rawEnv), ...(meterCounts ? { global_day: meterCounts.global_day, global_month: meterCounts.global_month } : {}), sent: summary.sent, skipped: summary.skipped }));
  return summary;
}

// ════════════════════════════════════════════════════════════
// ESCALATION LADDER  (Wingspan W1 — "a reminder that escalates until you start")
// ════════════════════════════════════════════════════════════
// The ADHD failure mode the research nailed: a push notification is swiped away
// in half a second of reflex. So when a *delivered* push check-in has gone
// quiet, the bro knocks ONCE more on a channel that lands differently — SMS.
//
// Bounded by construction, because an escalation engine is one bad loop away
// from a guilt engine:
//   • exactly ONE escalation per check-in, ever (escalated_at is a one-shot
//     latch, set whatever the outcome — never a retry storm, never hammering);
//   • consent-gated like every text (TCPA gate: granted consent, quiet hours
//     deferral, opt-out respected) — SMS consent IS the opt-in;
//   • only while the commitment is still active and the check-in unanswered;
//   • the copy is escalationCopy(): an ally knocking once more, never a scold.

/** Minutes a delivered push check-in stays quiet before the one SMS follow-up. */
export const ESCALATION_DELAY_MIN = 15;

/**
 * The oldest a quiet push check-in may be and still earn its SMS escalation.
 * The escalation is the second, MORE intrusive knock on the same moment, so the
 * same "a passed moment is gone" logic that retires a late nudge
 * (`MAX_CHECKIN_LATENESS_MIN`, R-290) must bound the escalation too — otherwise a
 * recovered escalation-cron outage (the #74 crons-death class) would fire "still
 * haven't started the taxes you said you'd do at 2?" hours or days after the
 * moment passed: a stale nag, the exact opposite of the on-time ally the design
 * LAW requires. Deliberately mirrors the nudge threshold (independently tunable
 * here should the product later want a tighter escalation window); measured from
 * `delivered_at`, since the escalation's timeliness is relative to when the push
 * that it follows up actually landed.
 */
export const MAX_ESCALATION_LATENESS_MIN = MAX_CHECKIN_LATENESS_MIN;

/**
 * Hold a deferred escalation candidate out of the scan until `until` (FBQ-07c).
 * Writes only `escalation_retry_after`, never the `escalated_at` latch, so the
 * row is still escalated exactly once, later. Conditional on `escalated_at IS
 * NULL`. A null `until` holds nothing. Best-effort, like the other holds.
 */
async function holdEscalation(env, checkinId, until) {
  if (!until) return;
  try {
    await env.DB.prepare(
      `UPDATE commitment_checkins SET escalation_retry_after = ? WHERE id = ? AND escalated_at IS NULL`
    ).bind(until, checkinId).run();
  } catch (err) {
    console.error('[checkins-cron] escalation hold failed:', safeErrorCategory(err));
  }
}

/** Max escalations examined per cron tick. */
const ESCALATION_LIMIT = 50;

/**
 * Find delivered-but-quiet push check-ins past the escalation delay and send
 * each user the ONE warm SMS follow-up. Idempotent: every examined row leaves
 * with `escalated_at` set (except quiet-hours deferrals, which stay eligible
 * for a later tick), so no check-in is ever escalated twice.
 *
 * @param {object} env  Worker env with a D1-shaped `DB`
 * @param {object} [opts] { now?: ISO string, limit?: number }
 * @returns {Promise<{scanned:number, escalated:number, deferred:number, skipped:number, failed:number}>}
 */
export async function runEscalations(rawEnv, opts = {}) {
  const clockMs = (opts && typeof opts.clockMs === 'function') ? opts.clockMs : () => Date.now();
  const startedAtMs = clockMs();
  const budget = opts.budget || makeTickBudget();
  const env = meterEnv(rawEnv, budget);
  const now = opts.now || new Date().toISOString();
  const limit = Number(opts.limit) > 0 ? Number(opts.limit) : ESCALATION_LIMIT;
  const summary = { scanned: 0, escalated: 0, deferred: 0, skipped: 0, failed: 0, skipped_for_budget: 0 };
  await maybeRecheckDueRefundsOncePerTick(env, budget, now);

  const cutoff = new Date(new Date(now).getTime() - ESCALATION_DELAY_MIN * 60 * 1000).toISOString();
  // The far edge of the window: a push that has been quiet longer than this has
  // aged out — knocking now would nag about a gone moment (see
  // MAX_ESCALATION_LATENESS_MIN). It simply falls out of the scan and is never
  // escalated (it only gets older, so it can never re-enter the window), which
  // is the same silent, no-shame retirement a stale nudge gets — no latch or
  // failure count needed.
  const staleCutoff = new Date(new Date(now).getTime() - MAX_ESCALATION_LATENESS_MIN * 60 * 1000).toISOString();

  const quiet = await env.DB.prepare(
    `SELECT c.id AS checkin_id, c.commitment_id, c.user_id, c.scheduled_for, c.delivered_at, c.last_error,
            m.title, m.persona, m.timezone AS commitment_timezone,
            COALESCE(ep.ceiling, 'text') AS ceiling,
            EXISTS (SELECT 1 FROM pro_purchases pp
                     WHERE pp.user_id = c.user_id AND pp.status = 'paid' AND pp.refunded_at IS NULL) AS is_pro
       FROM commitment_checkins c
       JOIN commitments m ON m.id = c.commitment_id
       LEFT JOIN escalation_prefs ep ON ep.user_id = c.user_id
      WHERE c.status = 'sent' AND c.channel = 'push'
        AND c.responded_at IS NULL AND c.escalated_at IS NULL
        AND c.delivered_at <= ?
        AND c.delivered_at >= ?
        AND (c.escalation_retry_after IS NULL OR c.escalation_retry_after <= ?)
        AND m.status = 'active'
      ORDER BY c.delivered_at ASC
      LIMIT ?`
  ).bind(cutoff, staleCutoff, now, limit).all();

  const rows = (quiet && quiet.results) || [];
  for (const row of rows) {
    // FBQ-09: stop before a new row when the stage's budget ceiling is reached; the rest stay eligible.
    if (!budget.hasRoom('escalation')) { summary.skipped_for_budget = rows.length - summary.scanned; break; }
    summary.scanned++;

    let outcome = null;
    let claimedBeforeSend = false;
    const rawCommitmentTz = row.commitment_timezone === null || row.commitment_timezone === undefined
      ? ''
      : String(row.commitment_timezone).trim();
    if (row.ceiling === 'none') {
      outcome = { status: 'skipped', detail: 'ceiling_none' };
    } else if (!Number(row.is_pro)) {
      outcome = { status: 'skipped', detail: 'not_pro' };
    } else if (rawCommitmentTz && !isValidIanaTimezone(rawCommitmentTz)) {
      outcome = { status: 'skipped', detail: 'invalid_timezone' };
    } else {
      const guardTz = await nightGuardTimezone(env, row.user_id, row.commitment_timezone);
      if (guardTz && !isValidIanaTimezone(String(guardTz).trim())) {
        outcome = { status: 'skipped', detail: 'invalid_timezone' };
      } else if (!withinUnscheduledDaytime(now, guardTz)) {
        await holdEscalation(env, row.checkin_id, nextInstantWhere(now, (iso) => withinUnscheduledDaytime(iso, guardTz)));
        summary.deferred++; continue;
      }

      let gate = outcome ? { skip: outcome.detail } : null;
      if (!gate) {
        try {
          gate = await evaluateContactGate(env, { userId: row.user_id, channel: 'text', nowISO: now, requireFollowupDisclosure: true });
        } catch (err) {
          gate = { skip: (err && err.message) || 'consent_gate_error' };
        }
      }
      if (gate.defer) { await holdEscalation(env, row.checkin_id, gate.until); summary.deferred++; continue; }

      if (gate.skip) {
        outcome = { status: 'skipped', detail: gate.skip };
      } else {
        // Claim the row under an expiring escalation_retry_after lease BEFORE any outbound Telnyx send
        // (never writing permanent escalated_at before fetch succeeds, so pre-fetch failures recover
        // while overlapping ticks cannot double-send and retries deduplicate via Telnyx Idempotency-Key).
        const nowParsedMs = Date.parse(now);
        const escClaimUntil = new Date((Number.isNaN(nowParsedMs) ? Date.now() : nowParsedMs) + SEND_LEASE_MIN * 60 * 1000).toISOString();
        let claim = null;
        try {
          claim = await env.DB.prepare(
            `UPDATE commitment_checkins SET escalation_retry_after = ? WHERE id = ? AND delivered_at IS ? AND status = 'sent' AND responded_at IS NULL AND COALESCE(escalated_at, '') = '' AND (escalation_retry_after IS NULL OR escalation_retry_after <= ?) AND EXISTS (SELECT 1 FROM commitments m WHERE m.id = commitment_checkins.commitment_id AND m.status = 'active') AND COALESCE((SELECT ep.ceiling FROM escalation_prefs ep WHERE ep.user_id = commitment_checkins.user_id), 'text') != 'none' AND EXISTS (SELECT 1 FROM pro_purchases pp WHERE pp.user_id = commitment_checkins.user_id AND pp.status = 'paid' AND pp.refunded_at IS NULL) AND EXISTS (SELECT 1 FROM contact_consent cc WHERE cc.user_id = commitment_checkins.user_id AND cc.channel = 'text' AND cc.status = 'granted' AND (COALESCE(cc.consent_version, '') >= '${FOLLOWUP_CONSENT_MIN_VERSION}' OR LOWER(COALESCE(cc.consent_text, '')) LIKE '%follow-up%'))`
          ).bind(escClaimUntil, row.checkin_id, row.delivered_at ?? null, now).run();
        } catch (err) {
          console.error('[checkins-cron] escalation claim failed:', safeErrorCategory(err));
          summary.failed++;
          continue;
        }
        if (!changed(claim)) continue;
        claimedBeforeSend = true;

        try {
          const distress = isDistressSignalingWord(row.title);
          const persona = distress ? 'ally' : await checkinVoice(env, row.user_id, row.persona);
          const escPrefix = buildSmsCheckinPrefix({ opener: '', title: row.title, persona, seed: row.checkin_id ?? row.commitment_id, isEscalation: true });
          const escSuffix = smsReplyStopHint(escPrefix, checkinReplyHint(persona, { title: row.title }));
          outcome = await deliverText(env, row, escPrefix, {
            suffix: escSuffix,
            nowISO: now,
            expectedPhone: gate.verifiedPhone || null,
            checkinId: row.checkin_id || null,
            commitmentId: row.commitment_id || null,
            escalationClaimUntil: escClaimUntil,
            latchMode: 'escalation',
            isEscalation: true,
            clockMs,
            startedAtMs,
          });
        } catch (err) {
          outcome = { status: 'failed', detail: (err && err.message) || 'escalation_error' };
        }
        if (outcome && outcome.status === 'deferred') {
          if (!outcome.preLatchRolledBack) {
            try {
              await env.DB.prepare(
                `UPDATE commitment_checkins SET escalation_retry_after = ?, last_error = CASE WHEN last_error LIKE '__sms_attempt__:%' THEN last_error ELSE NULL END WHERE id = ? AND delivered_at IS ? AND status = 'sent' AND responded_at IS NULL AND COALESCE(escalated_at, '') = ''`
              ).bind(outcome.until || null, row.checkin_id, row.delivered_at ?? null).run();
            } catch (err) {
              console.error('[checkins-cron] escalation unclaim failed:', safeErrorCategory(err));
            }
          }
          summary.deferred++;
          continue;
        }
        if (outcome && outcome.status === 'superseded') {
          try {
            await env.DB.prepare(
              `UPDATE commitment_checkins
                  SET escalation_retry_after = NULL
                WHERE id = ? AND delivered_at IS ? AND status = 'sent' AND responded_at IS NULL
                  AND COALESCE(escalated_at, '') = '' AND escalation_retry_after = ?`
            ).bind(row.checkin_id, row.delivered_at ?? null, escClaimUntil).run();
          } catch (err) {
            console.error('[checkins-cron] escalation superseded unclaim failed:', safeErrorCategory(err));
          }
          summary.skipped++;
          continue;
        }
        if (
          outcome
          && (
            outcome.detail === 'pre_send_latch_failed'
            || outcome.detail === 'dispatch_lease_expired'
            || outcome.uncertainEscalationRetry === true
          )
        ) {
          const rowPriorEscAttempt = (!outcome.clearAttemptMarker && typeof row.last_error === 'string' && row.last_error.startsWith('__sms_attempt__:'))
            ? row.last_error
            : null;
          const retryErrorValue = outcome.attemptMarker
            || outcome.preserveAttemptMarker
            || rowPriorEscAttempt
            || outcome.detail;
          const nextEscRetryISO = outcome.uncertainEscalationRetry
            ? new Date((Number.isNaN(nowParsedMs) ? Date.now() : nowParsedMs) + 60_000).toISOString()
            : null;
          try {
            const escErrSql = !outcome.clearAttemptMarker
              ? `CASE WHEN ? LIKE '__sms_attempt__:%' THEN ? WHEN last_error LIKE '__sms_attempt__:%' THEN last_error ELSE ? END`
              : `?`;
            const escErrBinds = !outcome.clearAttemptMarker
              ? [retryErrorValue, retryErrorValue, retryErrorValue]
              : [retryErrorValue];
            await env.DB.prepare(
              `UPDATE commitment_checkins SET escalation_retry_after = ?, last_error = ${escErrSql} WHERE id = ? AND delivered_at IS ? AND status = 'sent' AND responded_at IS NULL AND COALESCE(escalated_at, '') = ''`
            ).bind(nextEscRetryISO, ...escErrBinds, row.checkin_id, row.delivered_at ?? null).run();
          } catch { /* lease expires naturally */ }
          summary.failed++;
          continue;
        }
      }
    }

    const writeFinalEscLatch = () => env.DB.prepare(
      `UPDATE commitment_checkins SET escalated_at = ?, escalation_sent_at = ?, escalation_retry_after = NULL, last_error = NULL WHERE id = ? AND delivered_at IS ? AND status = 'sent' AND responded_at IS NULL AND COALESCE(escalated_at, '') = ''`
    ).bind(now, outcome.status === 'sent' ? now : null, row.checkin_id, row.delivered_at ?? null).run();
    try {
      await writeFinalEscLatch();
    } catch (err) {
      try {
        await writeFinalEscLatch();
      } catch {
        console.error('[checkins-cron] escalation latch failed:', safeErrorCategory(err));
      }
    }
    void claimedBeforeSend;

    if (outcome.status === 'sent') {
      summary.escalated++;
      // The moat's second signal: the bro knocked twice. Non-fatal, never aborts.
      await recordEvent(env, {
        userId: row.user_id, type: EVENTS.CHECKIN_ESCALATED,
        data: { commitment_id: row.commitment_id, from: 'push', to: 'text' },
      });
    } else if (outcome.status === 'skipped' || outcome.status === 'superseded') {
      summary.skipped++;
    } else {
      summary.failed++;
    }
  }

  return summary;
}

// ════════════════════════════════════════════════════════════
// DELIVERY-LOOP SLO SIGNALS  (Contender #10, Phase A · reliability-as-SLO)
// ════════════════════════════════════════════════════════════
// R-242 (#78) gave the loop a LIVENESS signal — `cron:last_tick` + /health
// `stale` + the off-platform heartbeat.yml probe — so a total cron death (the
// #74 crontab→crons outage) can't run dead unnoticed again. But liveness is not
// enough: a cron that ticks every minute while EVERY send errors (a bad D1
// migration, Telnyx 500s, a push-key regression) would stamp a fresh `last_tick`
// and read perfectly healthy — the moat silently dead behind a green /health.
// That is the next silent-failure class, and this closes it: a CORRECTNESS
// signal that reports the loop degraded when deliveries keep failing.

/**
 * True when a delivery pass actually failed to deliver — i.e. a send/DB attempt
 * errored (parked `failed`, or will `retry`). Deliberately NOT counted as a
 * failure: `deferred` (held for quiet hours — a healthy, correct hold) and
 * `skipped` (no channel / no consent — a terminal, correct park). Only a real
 * send error moves this true, so the degraded signal can never be tripped by
 * the normal anti-shame / TCPA guard paths.
 * @param {{failed?:number, retry?:number}} summary  a runDueCheckins() summary
 */
export function isDeliveryFailingTick(summary = {}) {
  return (Number(summary.failed) || 0) > 0 || (Number(summary.retry) || 0) > 0;
}

/** Consecutive delivery-failing ticks before /health reports the loop degraded.
 *  Ticks are ~1/min, so 3 filters a single transient blip (one Telnyx 500) from
 *  a sustained outage without waiting long — degraded fires within ~3 minutes. */
export const DELIVERY_DEGRADED_STREAK = 3;

/** KV keys for the delivery-loop SLO signals. */
export const CRON_HEALTH_KEYS = Object.freeze({
  lastTick: 'cron:last_tick',
  failStreak: 'cron:delivery_fail_streak',
  lastSummary: 'cron:last_summary',
  // the newest APPLIED migration, read from d1_migrations on the tick (the
  // cron already touches D1) so /health can report it without touching D1
  schemaApplied: 'cron:schema_applied',
  // consecutive ticks where a stage threw inside its try/catch (FBQ-09). Separate
  // from failStreak: that one means "sends are failing" and drives delivery_degraded.
  stageErrorStreak: 'cron:stage_error_streak',
});

/**
 * Persist the delivery-loop SLO signals after a scheduled pass. Two distinct
 * signals, by design: LIVENESS (`cron:last_tick`, kept byte-compatible with
 * R-242 so /health `stale` + heartbeat.yml keep working) and CORRECTNESS (a
 * rolling `cron:delivery_fail_streak` + the last summary for at-a-glance
 * debugging). Best-effort per key — a KV blip on one signal never masks another
 * or aborts the caller. Returns the new fail streak (for logging/tests).
 * @returns {Promise<number>} the fail streak after this tick
 */
export async function recordCronHealth(env, { nowISO, delivery = {}, escalation = {}, returnNudges = null, budget = null, stageErrors = [], schemaApplied = null } = {}) {
  const kv = env && env.KV_CACHE;
  const now = nowISO || new Date().toISOString();
  let streak = 0;
  if (!kv) return streak;
  // LIVENESS — the loop ran (whatever the per-send outcomes).
  try { await kv.put(CRON_HEALTH_KEYS.lastTick, now); } catch { /* best-effort */ }
  // CORRECTNESS — bump the streak on a delivery-failing tick, reset otherwise.
  try {
    const prev = Number(await kv.get(CRON_HEALTH_KEYS.failStreak)) || 0;
    streak = isDeliveryFailingTick(delivery) ? prev + 1 : 0;
    await kv.put(CRON_HEALTH_KEYS.failStreak, String(streak));
  } catch { /* best-effort */ }
  try {
    // FBQ-09: what the tick did NOT do is part of the summary (budget, per-stage
    // skipped_for_budget inside each stage object, stage_errors), so /health shows it.
    const safeStageErrors = sanitizeStageErrors(stageErrors);
    await kv.put(CRON_HEALTH_KEYS.lastSummary, JSON.stringify({
      at: now, delivery, escalation, return_nudges: returnNudges, budget, stage_errors: safeStageErrors,
    }));
  } catch { /* best-effort */ }
  // STAGE ERRORS get their OWN streak. fail_streak means "deliveries are failing"
  // and feeds delivery_degraded, which pages; a bug in the escalation SQL is not a
  // failed delivery, and folding it in would raise a false delivery outage and
  // change what the existing signal means. It must still be visible: a tick whose
  // stage threw bumps this streak, a clean tick resets it.
  try {
    const prev = Number(await kv.get(CRON_HEALTH_KEYS.stageErrorStreak)) || 0;
    await kv.put(CRON_HEALTH_KEYS.stageErrorStreak, String(stageErrors && stageErrors.length ? prev + 1 : 0));
  } catch { /* best-effort */ }
  if (schemaApplied) { try { await kv.put(CRON_HEALTH_KEYS.schemaApplied, String(schemaApplied)); } catch { /* best-effort */ } }
  return streak;
}

/**
 * Read the delivery-loop SLO signals back for /health. All staleness/degraded
 * math lives here so the route stays declarative. Every read is best-effort:
 * a missing/blipped signal reads as the SAFE value — `stale` (never
 * healthy-by-default) and `delivery_degraded:false` (a monitoring blip must not
 * fabricate an outage the deliveries didn't have).
 * @returns {Promise<object>} the /health `cron` block
 */
export async function readCronHealth(env, { nowMs, staleSeconds } = {}) {
  const kv = env && env.KV_CACHE;
  const at = typeof nowMs === 'number' ? nowMs : Date.now();
  let lastTick = null, failStreak = 0, stageErrorStreak = 0, lastSummary = null, schemaApplied = null;
  try { lastTick = kv ? await kv.get(CRON_HEALTH_KEYS.lastTick) : null; } catch { /* best-effort */ }
  try { schemaApplied = kv ? (await kv.get(CRON_HEALTH_KEYS.schemaApplied)) || null : null; } catch { /* best-effort */ }
  try { failStreak = kv ? (Number(await kv.get(CRON_HEALTH_KEYS.failStreak)) || 0) : 0; } catch { /* best-effort */ }
  try { stageErrorStreak = kv ? (Number(await kv.get(CRON_HEALTH_KEYS.stageErrorStreak)) || 0) : 0; } catch { /* best-effort */ }
  try {
    const raw = kv ? await kv.get(CRON_HEALTH_KEYS.lastSummary) : null;
    const parsedSummary = raw ? JSON.parse(raw) : null;
    if (parsedSummary && typeof parsedSummary === 'object') {
      lastSummary = {
        ...parsedSummary,
        ...(Object.prototype.hasOwnProperty.call(parsedSummary, 'stage_errors')
          ? { stage_errors: sanitizeStageErrors(parsedSummary.stage_errors) }
          : {}),
      };
    } else {
      lastSummary = null;
    }
  } catch { lastSummary = null; }
  const parsed = lastTick ? Date.parse(lastTick) : NaN;
  const ageSeconds = Number.isNaN(parsed) ? null : Math.round((at - parsed) / 1000);
  const threshold = Number(staleSeconds) > 0 ? Number(staleSeconds) : 600;
  const stale = ageSeconds == null ? true : ageSeconds > threshold;
  return {
    last_tick: lastTick,
    age_seconds: ageSeconds,
    stale,
    threshold_seconds: threshold,
    fail_streak: failStreak,
    delivery_degraded: failStreak >= DELIVERY_DEGRADED_STREAK,
    degraded_streak_threshold: DELIVERY_DEGRADED_STREAK,
    stage_error_streak: stageErrorStreak,
    last_summary: lastSummary,
    schema_applied: schemaApplied,
  };
}

// ════════════════════════════════════════════════════════════
// RETURN NUDGE  (Wingspan W4 / L3 · focusbro#40 — the ladder applied to RETURNING)
// ════════════════════════════════════════════════════════════
// The escalation ladder (W1 above) catches a *single* check-in that went quiet.
// This catches a whole PERSON who went quiet: someone who has given words before
// but has now drifted off the app entirely, with nothing already scheduled to
// bring them back. The bro reaches out ONCE — warm, no agenda — to hold the door
// open. This is the single most shame-prone moment in the product (every
// abandoned to-do app was a "you disappeared" machine), so the LAW is enforced by
// construction here as hard as anywhere:
//   • exactly ONE nudge per dormancy EPISODE — a per-user D1 latch
//     (return_nudge_latch) holds the last nudge time; a user is eligible again
//     only once they've been active SINCE it (their last real event advances
//     past the latch), so a persistently-dormant person is never nudged twice.
//     Never a daily drip, never a nag. The scan excludes latched people IN SQL
//     (FBQ-07): a JS skip let 50 already-nudged people fill every batch forever.
//   • opt-in by channel: push is already subscribed (app UX, not TCPA-scoped);
//     text passes the same TCPA gate as every text (consent + quiet hours + opt-out).
//   • an un-scheduled push must never buzz at 3am, so push is held to a sane local
//     daytime window (a quiet-hours defer leaves the user eligible for a later tick).
//   • only users with a real accountability footprint (a `commitment_created`
//     event) and NOTHING already in flight (no pending check-in) — so the nudge
//     never stacks on top of the check-in / escalation ladder.
//   • the copy is returnNudgeCopy(): an ally glad you exist, never a tally.
//
// Instrumentation note: a sent nudge is recorded with userId=NULL (the real user
// in event_data) on purpose — recording it as the user's OWN activity would reset
// the very dormancy this detects, and would inflate active-user/retention counts.

/** Days of total app silence before the one gentle return nudge. */
export const RETURN_NUDGE_QUIET_DAYS = 3;

/** Max dormant users examined per cron tick. */
const RETURN_NUDGE_LIMIT = 50;

/** Local-hour window (inclusive start, exclusive end) an un-scheduled push may land in. */
export const RETURN_NUDGE_DAY_START = 8;
export const RETURN_NUDGE_DAY_END = 21;

/**
 * The retired (pre-FBQ-07) per-user KV latch key. The latch now lives in D1
 * (return_nudge_latch); account deletion still clears any legacy KV entry.
 */
export function returnNudgeKey(userId) {
  return `returnnudge:${userId}`;
}

/**
 * The deep-link a tapped return nudge opens. The `?from=return` marker lets /me/
 * greet a nudged-back person with a specifically warm "glad you're here" welcome
 * (closing the outreach loop), instead of the generic re-entry door — the design
 * LAW at the re-engagement moment. See me.js `applyReturnWelcome`.
 */
export const RETURN_NUDGE_DEEPLINK = '/me/?from=return';

/**
 * True when the local hour at `nowISO` in `timezone` is inside the daytime
 * window. An unknown/blank timezone falls back to UTC rather than blocking — a
 * best-effort courtesy, not a hard gate (text still has its own quiet-hours gate).
 */
export function withinReturnDaytime(nowISO, timezone) {
  const h = localHour(nowISO, (typeof timezone === 'string' && timezone.trim()) ? timezone.trim() : 'UTC');
  if (h === null) return true;
  return h >= RETURN_NUDGE_DAY_START && h < RETURN_NUDGE_DAY_END;
}

/**
 * The escalation ladder's night guard reuses the SAME structural daytime window
 * as the return nudge. Both are UNSCHEDULED outreach the person did not ask for
 * at this instant (unlike a scheduled check-in at their chosen local_time), so
 * both must be held out of the middle of the night BY CONSTRUCTION — never left
 * to the opt-in TCPA quiet-hours gate alone. An alias, not a second copy, so the
 * two guards can never drift apart.
 */
export const withinUnscheduledDaytime = withinReturnDaytime;

function nightAnchorKey(iso, tz) {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const zone = (typeof tz === 'string' && tz.trim()) ? tz.trim() : 'UTC';
  const h = localHour(iso, zone);
  if (h === null || (h >= RETURN_NUDGE_DAY_START && h < RETURN_NUDGE_DAY_END)) return null;
  const anchorDate = new Date(h < RETURN_NUDGE_DAY_START ? ms - 12 * 3600 * 1000 : ms);
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(anchorDate);
  } catch {
    return anchorDate.toISOString().slice(0, 10);
  }
}

function isSameNightWindow(scheduledISO, nowISO, tz) {
  const schedMs = Date.parse(scheduledISO);
  const nowMs = Date.parse(nowISO);
  if (Number.isNaN(schedMs) || Number.isNaN(nowMs)) return false;
  const delta = nowMs - schedMs;
  if (delta < -60 * 1000 || delta > 12 * 3600 * 1000) return false;
  const a = nightAnchorKey(scheduledISO, tz);
  const b = nightAnchorKey(nowISO, tz);
  return Boolean(a && b && a === b);
}

function isBlockedInZoneNight(nowISO, scheduledISO, tz, isEscalation) {
  const zone = (typeof tz === 'string' && tz.trim()) ? tz.trim() : 'UTC';
  if (withinUnscheduledDaytime(nowISO, zone)) return false;
  if (isEscalation || !scheduledISO) return true;
  return !(!withinUnscheduledDaytime(scheduledISO, zone) && isSameNightWindow(scheduledISO, nowISO, zone));
}

function isBlockedByNightGuard(nowISO, { scheduledISO = null, scheduledTz = 'UTC', recipientTz = 'UTC', isEscalation = false } = {}) {
  const rTz = (typeof recipientTz === 'string' && recipientTz.trim()) ? recipientTz.trim() : 'UTC';
  const sTz = (typeof scheduledTz === 'string' && scheduledTz.trim()) ? scheduledTz.trim() : rTz;
  if (isBlockedInZoneNight(nowISO, scheduledISO, rTz, isEscalation)) return true;
  if (!isEscalation && rTz !== sTz && isBlockedInZoneNight(nowISO, scheduledISO, sTz, false)) return true;
  if (!withinUnscheduledDaytime(nowISO, rTz)) {
    if (isEscalation || !scheduledISO || withinUnscheduledDaytime(scheduledISO, sTz)) return true;
  }
  return false;
}

/**
 * The timezone whose civil clock every night guard reads — the SAME clock the
 * TCPA quiet-hours gate uses, so the structural and legal night guards can never
 * disagree on what "night" is. The user's granted text-consent row wins (that IS
 * the phone's jurisdiction); fall back to the commitment's own zone, then UTC.
 * Best-effort: any DB error falls back to the commitment zone. One source for
 * both the escalation guard and the late-check-in guard so they never drift.
 * @param {object} env
 * @param {string} userId
 * @param {string} [commitmentTz]
 * @returns {Promise<string>}
 */
async function nightGuardTimezone(env, userId, commitmentTz) {
  try {
    const tzRow = await env.DB.prepare(
      `SELECT timezone FROM contact_consent WHERE user_id = ? AND channel = 'text' AND status = 'granted' LIMIT 1`,
    ).bind(userId).first();
    return (tzRow && tzRow.timezone) || commitmentTz || 'UTC';
  } catch {
    return commitmentTz || 'UTC';
  }
}

/**
 * Per-user latch write. datetime(?) stores the same 'YYYY-MM-DD HH:MM:SS' text
 * as analytics_events.created_at, so a return later the same UTC day compares
 * as later (FBQ-07 R2). Best-effort: a D1 blip never aborts the pass.
 */
async function latchReturnNudge(env, userId, nowISO) {
  try {
    await env.DB.prepare(
      `INSERT INTO return_nudge_latch (user_id, nudged_at) VALUES (?, datetime(?))
       ON CONFLICT(user_id) DO UPDATE SET nudged_at = excluded.nudged_at, retry_after = NULL`
    ).bind(userId, nowISO).run();
  } catch { /* best-effort */ }
}

/**
 * Hold a deferred return-nudge candidate out of the scan until `until` (FBQ-07b).
 * Writes only `retry_after`; a person never nudged gets a sentinel `nudged_at`
 * that can never satisfy the latch test, so the hold is NOT a latch and the
 * exactly-once-per-dormancy guarantee is untouched. A null `until` holds nothing
 * (the person stays scannable, as before). Best-effort, like the latch.
 */
async function holdReturnNudge(env, userId, until) {
  if (!until) return;
  try {
    await env.DB.prepare(
      `INSERT INTO return_nudge_latch (user_id, nudged_at, retry_after) VALUES (?, '1970-01-01 00:00:00', datetime(?))
       ON CONFLICT(user_id) DO UPDATE SET retry_after = excluded.retry_after`
    ).bind(userId, until).run();
  } catch { /* best-effort */ }
}

/** Deliver the return nudge over Web Push to every active subscription. */
async function deliverReturnPush(env, userId, message) {
  if (!vapidConfigured(env)) return { status: 'skipped', detail: 'push_not_configured' };
  const subs = await env.DB.prepare(
    `SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ? AND is_active = 1`
  ).bind(userId).all();
  const list = (subs && subs.results) || [];
  if (list.length === 0) return { status: 'skipped', detail: 'no_subscription' };

  const payload = {
    title: 'FocusBro',
    body: message,
    tag: 'return-nudge',
    data: { type: 'return_nudge', url: RETURN_NUDGE_DEEPLINK },
  };
  let anySent = false;
  let lastErr = 'push_failed';
  const suspects = [];
  const results = await sendAll(env, list, payload);
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.ok) anySent = true;
    else {
      lastErr = r.error || lastErr;
      if (r.suspect) suspects.push(list[i].endpoint);
      if (r.gone) {
        try {
          await env.DB.prepare(`UPDATE push_subscriptions SET is_active = 0 WHERE endpoint = ?`).bind(list[i].endpoint).run();
        } catch { /* non-fatal */ }
      }
    }
  }
  await settleSuspects(env, suspects, anySent);
  return anySent ? { status: 'sent', detail: 'push' } : { status: 'failed', detail: lastErr };
}

/**
 * Find people who have gone quiet across the whole app and send each ONE warm
 * return nudge. Idempotent per dormancy episode via the D1 latch; degrades
 * gracefully (no channel / no consent → parked, never crashes, never touches the
 * timer). Pure-ish: takes an env with a D1-shaped `DB` plus a clock, so the whole machine is unit-tested without a live DB or network.
 *
 * @param {object} env  Worker env with a D1-shaped `DB`
 * @param {object} [opts] { now?: ISO, limit?: number, quietDays?: number }
 * @returns {Promise<{scanned:number, nudged:number, deferred:number, skipped:number, failed:number}>}
 */
export async function runReturnNudges(rawEnv, opts = {}) {
  const budget = opts.budget || makeTickBudget();
  const env = meterEnv(rawEnv, budget);
  const now = opts.now || new Date().toISOString();
  const limit = Number(opts.limit) > 0 ? Number(opts.limit) : RETURN_NUDGE_LIMIT;
  const quietDays = Number(opts.quietDays) > 0 ? Number(opts.quietDays) : RETURN_NUDGE_QUIET_DAYS;
  const summary = { scanned: 0, nudged: 0, deferred: 0, skipped: 0, failed: 0, skipped_for_budget: 0 };

  const cutoff = new Date(new Date(now).getTime() - quietDays * 24 * 60 * 60 * 1000).toISOString();

  // Dormant candidates: a real accountability user (has a commitment_created
  // event) whose most-recent event is older than the cutoff, with NOTHING
  // pending to reach them (so we never stack on the check-in / escalation ladder),
  // and NOT already nudged this episode (latch at/after their last event; their
  // return advances last_event_at past it and re-opens eligibility).
  // Cost (FBQ-07 R3): the people with a word come from idx_analytics_type_time,
  // then ONE index seek each for their latest event on idx_analytics_user_time —
  // linear in people, not quadratic in events. Every time is compared as
  // datetime() text, the format analytics_events.created_at is written in.
  const due = await env.DB.prepare(
    `WITH people AS (
       SELECT DISTINCT c.user_id AS user_id FROM analytics_events c
        WHERE c.event_type = 'commitment_created' AND c.user_id IS NOT NULL
     ), quiet AS (
       SELECT p.user_id AS user_id,
              (SELECT MAX(e.created_at) FROM analytics_events e WHERE e.user_id = p.user_id) AS last_event_at
         FROM people p
     )
     SELECT q.user_id AS user_id, q.last_event_at AS last_event_at
       FROM quiet q
      WHERE q.last_event_at <= datetime(?)
        AND NOT EXISTS (SELECT 1 FROM commitment_checkins ck
                     WHERE ck.user_id = q.user_id AND ck.status IN ('pending', 'sending'))
        AND NOT EXISTS (SELECT 1 FROM return_nudge_latch rn
                     WHERE rn.user_id = q.user_id
                       AND (rn.nudged_at >= q.last_event_at OR rn.retry_after > datetime(?)))
      ORDER BY q.last_event_at ASC
      LIMIT ?`
  ).bind(cutoff, now, limit).all();

  const rows = (due && due.results) || [];

  for (const row of rows) {
    if (!budget.hasRoom('return_nudge')) { summary.skipped_for_budget = rows.length - summary.scanned; break; }
    summary.scanned++;
    const userId = row.user_id;

    // Tone + local time come from their most recent commitment.
    const pref = await env.DB.prepare(
      `SELECT persona, timezone FROM commitments WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`
    ).bind(userId).first();
    // A coached client hears their coach's voice welcoming them back — and, on
    // this fresh re-entry after days of silence, their coach's authored opening
    // LINE too. The return nudge is a natural re-entry greeting (unlike the
    // mid-conversation escalation knock, which stays voice-only — an opener there
    // would be redundant). Resolved once: the coach lends BOTH their voice and
    // their opener, or the person keeps their own tone with no opener. A
    // self-directed user is byte-for-byte unchanged. The stored line is
    // re-validated at read (safeCoachOpener) exactly as the first-nudge delivery
    // path does, so a shaming line planted out-of-band can never reach a
    // returning person — THE DESIGN LAW, enforced twice.
    const coach = await resolveCoachCheckin(env, userId);
    const persona = coach ? mapCoachPersona(coach.voice_persona) : pickPersona(pref && pref.persona);
    const opener = coach ? safeCoachOpener(coach.script) : '';
    const timezone = (pref && pref.timezone) || 'UTC';

    // Dormant return nudges deliver over Push only (never unsolicited outbound SMS:
    // the 10DLC/TCPA opt-in disclosure covers scheduled check-ins at chosen times
    // plus one follow-up on an unanswered check-in, never multi-day dormancy texts).
    const sub = await env.DB.prepare(
      `SELECT 1 FROM push_subscriptions WHERE user_id = ? AND is_active = 1 LIMIT 1`
    ).bind(userId).first();
    const channel = sub ? 'push' : null;

    if (!channel) {
      // Latch so we don't rescan every tick; resets naturally on their return.
      summary.skipped++;
      await latchReturnNudge(env, userId, now);
      continue;
    }

    // Seed the return copy on this dormancy EPISODE: the user id + the activity
    // timestamp that anchors it (`last_event_at`). Stable while they stay quiet
    // (one nudge per episode reads consistently), but different next episode
    // (their return advances `last_event_at`), so a repeat-returner never meets
    // the identical welcome-back line — the re-entry greeting sheds wallpaper
    // decay the same way the nudge and knock already do down the ladder.
    const nudge = returnNudgeCopy({ persona, seed: `${userId}:${row.last_event_at}` });
    const message = opener ? `${opener}\n\n${nudge}` : nudge;
    let outcome;
    // An UNSCHEDULED return outreach must never land in the middle of the night —
    // on ANY channel. This is the one moment the person didn't ask for (unlike a
    // scheduled check-in at their chosen local_time), so a 3am buzz is exactly the
    // trust-breaking intrusion the design LAW forbids. Push has always had this
    // structural floor; a text at 3am is even more intrusive, and the TCPA
    // quiet-hours gate below cannot be the only night guard because it is opt-in
    // (a text-consented user who never set a window has s === e → no quiet hours).
    // So gate BOTH channels on the daytime window first; outside it, defer without
    // latching (eligible for a later daytime tick). Text still passes its own TCPA
    // quiet-hours gate below as an additional, user-configurable narrowing.
    //
    // The night guard has to read the clock that actually locates the RECIPIENT.
    // For push that's the person's commitment timezone (a device they carry). For
    // text it's the phone's jurisdiction on the consent row — the SAME zone the
    // TCPA quiet-hours gate below uses — so the structural floor and the legal one
    // can never disagree on "night". Using the commitment zone for a text let a
    // consent-tz-3am SMS through whenever the two zones differed and quiet hours
    // were unset. Consent tz missing → fall back to the commitment zone (then UTC
    // inside withinReturnDaytime).
    if (!withinReturnDaytime(now, timezone)) {
      // FBQ-07b: hold until the daytime window opens, so a night full of deferred people never fills the batch.
      await holdReturnNudge(env, userId, nextInstantWhere(now, (iso) => withinReturnDaytime(iso, timezone)));
      summary.deferred++; continue;
    }
    try {
      outcome = await deliverReturnPush(env, userId, message);
    } catch (err) {
      outcome = { status: 'failed', detail: (err && err.message) || 'return_push_error' };
    }

    // Latch on any terminal outcome (sent / skipped / failed): one attempt per
    // episode, no retry storm. A defer already `continue`d above without latching.
    await latchReturnNudge(env, userId, now);

    if (outcome.status === 'sent') {
      summary.nudged++;
      // Aggregate-only signal — userId NULL so it never counts as the user's own
      // activity (that would reset the dormancy this very pass detects).
      await recordEvent(env, {
        userId: null, type: EVENTS.RETURN_NUDGE_SENT, data: { user_id: userId, channel },
      });
    } else if (outcome.status === 'skipped' || outcome.status === 'superseded') {
      summary.skipped++;
    } else {
      summary.failed++;
    }
  }

  return summary;
}
