// ════════════════════════════════════════════════════════════
// FOCUSBRO — CONSENT BY CONSTRUCTION  (Contender #10, Phase A · TCPA)
// ════════════════════════════════════════════════════════════
// The moat is a phone call. The moment we call or text, we are making
// automated outbound contact to a consumer — so TCPA applies ($500–$1,500
// statutory per violation). This module is the law of that contact, built so
// a non-compliant message is impossible to send by construction:
//
//   1. EXPRESS CONSENT — a text/voice check-in cannot be delivered unless the
//      person granted consent for that channel, with the exact clear-language
//      disclosure recorded (what we'll do + STOP + rates). No consent → the
//      delivery cron marks the check-in `skipped`, never sends.
//   2. QUIET HOURS — enforced in the RECIPIENT's local time. A check-in that
//      comes due inside a person's quiet window is HELD (deferred), not dropped,
//      and delivered once the window passes. Never a text in the middle of a
//      night.
//   3. ONE-WORD OPT-OUT — STOP (and the CTIA family) is honored instantly and
//      durably. From the app (POST /api/consent/opt-out) or from an inbound SMS
//      webhook. Once revoked, the cron will not send again until the person
//      texts START / re-grants.
//
// The user CHOOSING their own check-in time is the consent UX gift the founder
// named — the same act that gives their word is the act that invites the call.
//
// DESIGN LAW still governs every word: an opt-out is met with warmth ("you're
// in control, your streak stays safe"), never a guilt trip for leaving. Every
// user-facing string here is scanned by consent.test.js for shame words, the
// banned "AI", and clinical/treatment language.
//
// SYSTEM-OF-RECORD NOTE: this is the DELIVERY-SIDE enforcement copy of consent —
// the app must hold consent state locally to gate every send. The org-wide
// durable consent ledger is the shared CRM/consent schema (Foundry #2001); the
// Phase B integration syncs to it. We do NOT hand-roll a competing CRM here.
// ════════════════════════════════════════════════════════════

import { isProUser } from './pro.js';
import {
  isSmsOutboundEnabled,
  measureSmsSegments,
  fitSingleSegmentSms,
  reserveSmsSegments,
  checkAndRecordReplyLoopGuard,
  SMS_DISPATCH_WINDOW_MS,
  SMS_DISPATCH_SAFETY_MARGIN_MS,
  SMS_MIN_FETCH_BUDGET_MS,
  resolveSmsDispatchClock,
  makeFetchTimeoutController,
  OptOutDrainUnavailableError,
  isOptOutDrainUnavailableError,
  drainInFlightSmsDispatches,
  nextRevokedAtISO,
} from './sms-gate.js';
export {
  SMS_DISPATCH_WINDOW_MS,
  SMS_DISPATCH_SAFETY_MARGIN_MS,
  SMS_MIN_FETCH_BUDGET_MS,
  resolveSmsDispatchClock,
  makeFetchTimeoutController,
  OptOutDrainUnavailableError,
  isOptOutDrainUnavailableError,
  drainInFlightSmsDispatches,
  nextRevokedAtISO,
};

/** How long after the escalation SMS went out a reply still answers its push check-in (FBQ-11c). */
const ESCALATION_REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;
import {
  detectCheckinReply,
  parseSnoozeMinutes,
  isStartHelpReply,
  isProgressReply,
  keptNoteFromReply,
  applyCheckinOutcome,
  rependCheckin,
  clearHeldCheckins,
  parseWhenReply,
  smsKeptReplyCopy,
  smsAmbiguousReplyCopy,
  smsStartHelpCopy,
  smsAskWhenCopy,
  smsRescheduledCopy,
  smsWhenUnclearCopy,
  snoozeConfirmCopy,
  SNOOZE_DEFAULT_MIN,
  START_HELP_MIN,
  pickPersona,
  isDistressSignalingWord,
} from './accountability.js';
import { recordEvent, EVENTS } from './events.js';
import { registerPhoneVerifyRoutes, phoneVerifyCopy, verifyCodeSms, hasVerifiedTextChannel } from './phone-verify.js';

/** Channels that are TCPA-scoped outbound contact. Push is app UX, not a call/text. */
export const CONSENT_CHANNELS = ['text', 'voice'];

/**
 * Version stamp for the consent language. Bump when the disclosure wording
 * changes so a consent record always tells us exactly what the person agreed to.
 */
export const CONSENT_VERSION = '2026-12-08.1';
export const FOLLOWUP_CONSENT_MIN_VERSION = '2026-12-08.1';
export const LEGACY_SCHEDULED_ONLY_VERSION = '2026-07-06.1';
export const LEGACY_SCHEDULED_ONLY_TEXT =
  'FocusBro will text you at the check-in times you choose. Message frequency depends on the check-ins you set. '
  + 'Reply STOP anytime to stop, HELP for help. Msg & data rates may apply.';

export function hasFollowupTextConsent(row) {
  if (!row) return false;
  const ver = typeof row.consent_version === 'string' ? row.consent_version.trim() : '';
  if (ver >= FOLLOWUP_CONSENT_MIN_VERSION) return true;
  const txt = typeof row.consent_text === 'string' ? row.consent_text.toLowerCase() : '';
  return txt.includes('follow-up');
}

/**
 * The escalation ceiling: the hardest rung the ladder is EVER allowed to climb,
 * chosen by the person and never crossed. This is the wedge no rival sells —
 * everyone else jumps straight to a call; here YOU set the limit.
 *   - 'none' → just the nudge; a quiet check-in never gets a text follow-up.
 *   - 'text' → push → one SMS (the default; preserves the existing ladder).
 *   - 'call' → push → SMS → a gentle call. Stored forward-compatibly, but the
 *     cron tops out at SMS until the voice rung (Phase B) ships.
 * Low→high order also encodes "how far up the ladder may climb".
 */
export const CEILING_LEVELS = ['none', 'text', 'call'];
export const DEFAULT_CEILING = 'text';

/**
 * FocusBro Pro (2026-10-01): the text rung of the ladder is a Pro feature. The
 * STORED ceiling is always the person's choice; the EFFECTIVE ceiling for a free
 * person is 'none' (the push nudge alone). The delivery cron enforces it too
 * (runEscalations → is_pro), so this view is display, not the guard.
 * @param {string} ceiling  the stored ceiling
 * @param {boolean} pro
 * @returns {{pro:boolean, effective:string, upgrade?:string}}
 */
export function proCeilingView(ceiling, pro) {
  if (pro || ceiling === 'none') return { pro: Boolean(pro), effective: ceiling };
  return { pro: false, effective: 'none', upgrade: '/pro/' };
}

/**
 * Read a user's chosen escalation ceiling. Defaults to 'text' when unset or on
 * any read error, so a missing preference preserves the current ladder rather
 * than silencing it.
 * @param {object} env  Worker env with a D1-shaped `DB`
 * @param {string} userId
 * @returns {Promise<'none'|'text'|'call'>}
 */
export async function getEscalationCeiling(env, userId) {
  try {
    const row = await env.DB.prepare(
      `SELECT ceiling FROM escalation_prefs WHERE user_id = ?`
    ).bind(userId).first();
    const c = row && row.ceiling;
    return CEILING_LEVELS.includes(c) ? c : DEFAULT_CEILING;
  } catch {
    return DEFAULT_CEILING;
  }
}

/**
 * The exact clear-language disclosure a person agrees to. This string is BOTH
 * shown at capture time AND stored verbatim on the consent record, so we can
 * always prove what was disclosed. Keep it plain, honest, TCPA-clear.
 * @param {string} channel 'text' | 'voice'
 */
export function consentLanguage(channel) {
  if (channel === 'voice') {
    return 'FocusBro will call you at the check-in times you choose. Call frequency depends on the check-ins you set. '
      + 'Say stop on any call, or text STOP, to end calls anytime. Message and data rates may apply.';
  }
  return 'FocusBro will text you at the check-in times you choose, and up to one follow-up text if a push check-in goes unanswered (unless follow-ups are turned off). Message frequency depends on the check-ins you set. '
    + 'Reply STOP anytime to stop, HELP for help. Msg & data rates may apply.';
}

// ── QUIET HOURS ──────────────────────────────────────────────
// Stored as whole local hours [0..23]. A window start==end (or unset) means
// "no quiet hours". A window where start<end is same-day (e.g. 1→6). A window
// where start>end wraps past midnight (e.g. 21→8, the classic overnight quiet).

/** Coerce a quiet-hour value to an integer in [0,23], or null if unusable. */
export function normalizeHour(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  const h = Math.trunc(n);
  if (h < 0 || h > 23) return null;
  return h;
}

/**
 * Resolve the recipient's local hour [0..23] at a given instant.
 * Uses Intl (Workers + Node support IANA time zones); falls back to UTC hour
 * if the zone is unusable. No Node built-ins.
 * @param {string} nowISO  ISO instant
 * @param {string} timezone IANA zone (e.g. 'America/New_York')
 * @returns {number|null}
 */
const MAX_TIMEZONE_LEN = 64;
const INVALID_TZ_COPY = 'I don\u2019t recognise that time zone \u2014 pick one like America/Chicago, or leave it blank for UTC.';

/** True when `tz` is a non-empty, valid IANA timezone accepted by Intl.DateTimeFormat. */
export function isValidIanaTimezone(tz) {
  if (typeof tz !== 'string') return false;
  const trimmed = tz.trim();
  if (!trimmed || trimmed.length > MAX_TIMEZONE_LEN) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export function localHour(nowISO, timezone) {
  const d = new Date(nowISO);
  if (Number.isNaN(d.getTime())) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone || 'UTC', hour: 'numeric', hour12: false,
    }).formatToParts(d);
    const hp = parts.find((p) => p.type === 'hour');
    let hour = hp ? parseInt(hp.value, 10) : d.getUTCHours();
    if (hour === 24) hour = 0; // some ICU builds render midnight as 24 under hour12:false
    return hour;
  } catch {
    return d.getUTCHours();
  }
}

/**
 * Is `nowISO` inside the recipient-local quiet window [start, end)?
 * @returns {boolean} false when no window is set or the instant is unusable.
 */
export function isWithinQuietHours(nowISO, timezone, start, end) {
  const s = normalizeHour(start);
  const e = normalizeHour(end);
  if (s === null || e === null || s === e) return false; // no quiet hours
  const h = localHour(nowISO, timezone);
  if (h === null) return false;
  if (s < e) return h >= s && h < e; // same-day window
  return h >= s || h < e;            // overnight window (wraps midnight)
}

/**
 * The first instant after `nowISO` at which `ok(instantISO)` holds — the end of
 * an hour-based hold (quiet hours, the night guard). Every real UTC offset is a
 * multiple of 15 minutes, so a local hour can only change on a 15-minute UTC
 * boundary: stepping those boundaries finds the exact instant. Searches 26 hours
 * (a full day across a DST shift); null when the hold never ends in that span.
 * @param {string} nowISO
 * @param {(iso: string) => boolean} ok
 * @returns {string|null} ISO-8601 UTC instant
 */
export function nextInstantWhere(nowISO, ok) {
  const step = 15 * 60 * 1000;
  const t = Date.parse(nowISO);
  if (Number.isNaN(t)) return null;
  for (let x = Math.floor(t / step) * step + step; x <= t + 26 * 3600 * 1000; x += step) {
    const iso = new Date(x).toISOString();
    if (ok(iso)) return iso;
  }
  return null;
}

// ── ONE-WORD KEYWORDS (CTIA standard) ────────────────────────

/**
 * Reduce an inbound message to the bare keyword token CTIA matching runs on:
 * trim, then shed any punctuation / emoji / whitespace clinging to EITHER END.
 * A real texter almost never sends a naked "STOP" — it lands as "STOP.",
 * "Stop!", "(stop)", "🛑 STOP" (autocorrect appends the period; a thumb adds
 * the emoji). The raw `^stop$` match rejected every one of those, so the
 * opt-out fell straight through to the two-way check-in reply parser and the
 * person who just told us to stop kept getting texts — a TCPA/R-212 miss AND
 * the sharpest design-LAW break there is: ignoring someone asking us to leave.
 * Edge-stripping ONLY — an interior space is preserved, so a genuinely
 * multi-word message ("please stop texting", "stop the taxes at 3") still
 * fails the one-word match below and is never mistaken for an opt-out; the
 * existing false-positive guard is kept exactly. The interior hyphen of
 * "opt-out" / "opt-in" sits between letters, never at an edge, so it survives.
 */
export function keywordToken(t) {
  return String(t == null ? '' : t)
    .trim()
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .replace(/[^\p{L}\p{N}]+$/u, '');
}

/** Standard opt-out keywords — honored instantly and durably. */
export function isStopKeyword(t) {
  return /^(stop|stopall|unsubscribe|cancel|end|quit|optout|opt-out)$/i.test(keywordToken(t));
}
/** Standard opt-in / resume keywords (unambiguous compliance tokens only — never conversational 'yes'). */
export function isStartKeyword(t) {
  return /^(start|unstop|optin|opt-in)$/i.test(keywordToken(t));
}
/** Standard help keyword. */
export function isHelpKeyword(t) {
  return /^(help|info)$/i.test(keywordToken(t));
}

// ── PHONE ────────────────────────────────────────────────────

/**
 * Normalize a phone to a loose E.164 form, or null if it can't be one.
 * We don't validate the carrier — just that it's plausibly dialable.
 */
function parseInboundEventTimeISO(event, payload) {
  const rawCandidate = (event && event.occurred_at !== undefined && event.occurred_at !== null)
    ? event.occurred_at
    : (payload && payload.received_at);
  if (typeof rawCandidate !== 'string') return null;
  const trimmed = rawCandidate.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/i.test(trimmed)) {
    return null;
  }
  const msTruncated = trimmed.replace(/(\.\d{3})\d+(Z|[+-]\d{2}:\d{2})$/i, '$1$2');
  const epochMs = Date.parse(msTruncated);
  if (!Number.isFinite(epochMs)) return null;
  return new Date(epochMs).toISOString();
}

export function normalizePhone(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const hadPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/[^\d]/g, '');
  if (digits.length < 8 || digits.length > 15) return null;
  return (hadPlus ? '+' : '+') + digits; // always store with a leading +
}

// ── COPY ENGINE (design LAW: warm, never shame; no "AI"; no clinical) ─────

/** Leaving is never failing. Warmth on the way out, an open door back in. */
export function optOutConfirmCopy() {
  return "You're all set — I won't text you anymore. Your word and your streak stay safe with me. "
    + 'Text START whenever you want me back.';
}
/** Coming back is easy and celebrated. */
export function optInConfirmCopy() {
  return 'FocusBro text check-ins are on. I will text at the times you choose; message frequency varies. Msg & data rates may apply. Reply STOP to stop or HELP for help.';
}
/** HELP reply — plain, honest, the controls in one line. */
export function helpReplyCopy() {
  return 'FocusBro check-ins: I text you at the times you pick. Text STOP to stop, START to resume. Help: support@focusbro.net. Msg & data rates may apply.';
}
/** Confirmation after granting consent in the app. */
export function consentSavedCopy() {
  return "You're set — I'll reach out only at the times you choose, and STOP always works. You're in control.";
}

/**
 * Copy for the /me/ text-consent panel. Kept here (not inline in me.js) so the
 * design-LAW scan in consent.test.js sees every visible string.
 */
export function consentPanelCopy() {
  return {
    heading: 'Text check-ins',
    intro: 'Want your nudges by text? Add a number, set your quiet hours, and give the word — you choose when I reach out.',
    phoneLabel: 'Mobile number',
    quietHeading: 'Quiet hours',
    quietHint: 'During quiet hours I hold a text and send it once the window passes — never in the middle of your night.',
    quietStartLabel: 'Quiet from',
    quietEndLabel: 'Quiet until',
    agreeLabel: consentLanguage('text'),
    saveButton: 'Save & turn on texts',
    optOutButton: 'Stop texts',
    savedOk: consentSavedCopy(),
    optedOut: 'Texts are off. Your streak is untouched — turn them back on whenever you like.',
    needAgree: 'Just check the box so I know you want me to text you — that keeps everything above board.',
    needPhone: 'Add a mobile number and I can text your check-ins.',
  };
}

/** Every user-facing string this module can emit — the design-LAW scan surface. */
export function consentCopySurface() {
  const p = consentPanelCopy();
  return [
    consentLanguage('text'),
    consentLanguage('voice'),
    optOutConfirmCopy(),
    optInConfirmCopy(),
    helpReplyCopy(),
    consentSavedCopy(),
    p.heading, p.intro, p.phoneLabel, p.quietHeading, p.quietHint,
    p.quietStartLabel, p.quietEndLabel, p.agreeLabel, p.saveButton,
    p.optOutButton, p.savedOk, p.optedOut, p.needAgree, p.needPhone,
    ...Object.values(phoneVerifyCopy()), verifyCodeSms('123456'),
  ];
}

// ── DELIVERY GATE (consumed by the check-in cron) ────────────

/**
 * Decide whether a text/voice check-in may be delivered right now.
 *
 * @param {object} env  Worker env with a D1-shaped `DB`
 * @param {object} args { userId, channel, nowISO }
 * @returns {Promise<{allow:true} | {skip:'no_consent'|'opted_out'|'phone_unverified'} | {defer:'quiet_hours', until:string|null}>}
 *   - push (and anything not in CONSENT_CHANNELS) is never gated → {allow:true}
 *   - no granted consent → {skip:'no_consent'} (terminal, no shame)
 *   - consent revoked (opted out) → {skip:'opted_out'}
 *   - inside recipient quiet hours → {defer:'quiet_hours'} (hold, retry later)
 */
// ── RECORDED-DISCLOSURE PREDICATE (one definition, SQL + JS) ──
// A consent counts as "recorded" only with a grant timestamp AND a non-blank disclosure text
// AND a non-blank version. SQLite's one-argument TRIM strips spaces only, so blankness is
// decided by trimming the full ASCII whitespace set explicitly.
const DISCLOSURE_WHITESPACE_SQL = `' ' || char(9) || char(10) || char(11) || char(12) || char(13)`;
const isBlankDisclosureSql = (expr) => `(LENGTH(TRIM(COALESCE(${expr}, ''), ${DISCLOSURE_WHITESPACE_SQL})) = 0)`;
/** SQL fragment: the (optionally aliased) contact_consent row has a recorded disclosure. */
export function hasRecordedDisclosureSql(alias = '') {
  const p = alias ? `${alias}.` : '';
  return `(${p}granted_at IS NOT NULL AND NOT ${isBlankDisclosureSql(`${p}consent_version`)} AND NOT ${isBlankDisclosureSql(`${p}consent_text`)})`;
}
const hasNonBlankDisclosureValue = (v) => /[^ \t\n\v\f\r]/.test(v === null || v === undefined ? '' : String(v));
/** JS twin of hasRecordedDisclosureSql for a row with granted_at / consent_version / consent_text. */
export function hasRecordedDisclosure(row) {
  return Boolean(row && row.granted_at && hasNonBlankDisclosureValue(row.consent_version) && hasNonBlankDisclosureValue(row.consent_text));
}

const INBOX_PROCESSING_LEASE_SECONDS = 120;

export async function evaluateContactGate(env, { userId, channel, nowISO, requireFollowupDisclosure = false } = {}) {
  if (!CONSENT_CHANNELS.includes(channel)) return { allow: true };

  const row = await env.DB.prepare(
    `SELECT status, phone, revoke_source, quiet_start, quiet_end, timezone, consent_version, consent_text, granted_at
       FROM contact_consent WHERE user_id = ? AND channel = ?`
  ).bind(userId, channel).first();

  if (!row) return { skip: 'no_consent' };
  if (row.status === 'revoked') {
    return row.revoke_source === 'phone_changed'
      ? { skip: 'no_consent', fallbackToPush: true }
      : { skip: 'opted_out' };
  }
  if (row.status !== 'granted') return { skip: 'no_consent' };
  // A grant with no recorded disclosure (STOP tombstone promoted, hand-written row) is never sendable.
  if (!hasRecordedDisclosure(row)) return { skip: 'no_consent' };
  if (requireFollowupDisclosure && !hasFollowupTextConsent(row)) {
    return { skip: 'no_followup_consent' };
  }

  // FBQ-12: consent alone is not enough — the number must be VERIFIED (a code
  // sent to it was confirmed). Unverified = no text channel; callers fall back
  // to push or skip with this reason. Never throws on a missing user row.
  const who = await env.DB.prepare(`SELECT phone, phone_verified_at FROM users WHERE id = ?`).bind(userId).first();
  if (!hasVerifiedTextChannel(who)) return { skip: 'phone_unverified' };
  const verifiedPhone = String(who.phone).trim();
  const consentedPhone = row.phone && typeof row.phone === 'string' ? row.phone.trim() : '';
  if (!consentedPhone || consentedPhone !== verifiedPhone) {
    return { skip: 'no_consent', fallbackToPush: true };
  }

  const rawTimezone = row.timezone === null || row.timezone === undefined ? '' : String(row.timezone).trim();
  if (rawTimezone && !isValidIanaTimezone(rawTimezone)) {
    return { skip: 'invalid_timezone', fallbackToPush: true };
  }

  if (isWithinQuietHours(nowISO, rawTimezone || 'UTC', row.quiet_start, row.quiet_end)) {
    // `until`: the instant the window ends, so the cron can park the row until then (FBQ-06).
    const until = nextInstantWhere(nowISO, (iso) => !isWithinQuietHours(iso, row.timezone, row.quiet_start, row.quiet_end));
    return { defer: 'quiet_hours', until };
  }
  const allowed = { allow: true };
  Object.defineProperty(allowed, 'verifiedPhone', { value: verifiedPhone, enumerable: false });
  return allowed;
}

// ── TELNYX INBOUND SIGNATURE (Ed25519) ───────────────────────

/** base64 → Uint8Array without Buffer. */
function b64ToBytes(b64) {
  const bin = atob(String(b64 || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Verify a Telnyx inbound webhook signature (Ed25519 over `${timestamp}|${rawBody}`).
 * Returns true/false. Any crypto error → false (fail closed when a key is set).
 * @param {string} publicKeyB64 Telnyx Ed25519 public key (base64, raw 32 bytes)
 */
export async function verifyTelnyxSignature(publicKeyB64, rawBody, timestamp, signatureB64) {
  try {
    if (!publicKeyB64 || !signatureB64 || !timestamp) return false;
    const key = await crypto.subtle.importKey(
      'raw', b64ToBytes(publicKeyB64), { name: 'Ed25519' }, false, ['verify']
    );
    const data = new TextEncoder().encode(`${timestamp}|${rawBody}`);
    return await crypto.subtle.verify('Ed25519', key, b64ToBytes(signatureB64), data);
  } catch {
    return false;
  }
}

/**
 * Send a one-off SMS via Telnyx. Guarded + fail-safe: with no Telnyx config it
 * no-ops (returns false), and any transport error is swallowed — a reply that
 * fails to send must NEVER break the state change it is confirming (the check-in
 * is already resolved; the confirmation text is best-effort). Used to answer an
 * inbound reply so a text check-in is a real two-way conversation.
 * @returns {Promise<boolean>} true if the carrier accepted the message
 */
/**
 * True when a Telnyx 4xx HTTP response reports an upstream carrier / 10DLC opt-out
 * rejection (`40300` / `40310` or unsubscribed/opted-out error detail).
 */
export function isTelnyxOptOutRejection(status, rawBody) {
  const s = Number(status) || 0;
  if (s < 400 || s >= 500 || !rawBody) return false;
  const text = typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody);
  try {
    const parsed = typeof rawBody === 'object' ? rawBody : JSON.parse(text);
    const errors = parsed && Array.isArray(parsed.errors) ? parsed.errors : [];
    for (const err of errors) {
      const code = err && err.code != null ? String(err.code).trim() : '';
      if (code === '40300' || code === '40310') return true;
      const msg = `${(err && err.title) || ''} ${(err && err.detail) || ''}`;
      if (/\b(?:unsubscribed|opted[\s-]*out)\b/i.test(msg)) return true;
    }
  } catch {
    if (/"code"\s*:\s*"?(?:40300|40310)"?/.test(text)) return true;
  }
  return false;
}

/**
 * Best-effort convergence when Telnyx rejects an outbound SMS with `40300`/`40310`
 * because the recipient texted `STOP` at the carrier gateway ahead of webhook delivery.
 */
export async function revokeCarrierOptOutConsent(env, { to, userId = null } = {}) {
  const trimmedTo = typeof to === 'string' ? to.trim() : '';
  if (!env || !env.DB || !trimmedTo) return;
  try {
    let prevRevokedAt = null;
    if (userId) {
      const existing = await env.DB.prepare(
        `SELECT revoked_at FROM contact_consent WHERE user_id = ? AND channel = 'text'`,
      ).bind(userId).first();
      prevRevokedAt = existing && existing.revoked_at ? existing.revoked_at : null;
    }
    const revokedAt = nextRevokedAtISO(env, prevRevokedAt);
    if (userId) {
      await env.DB.prepare(
        `UPDATE contact_consent
            SET status = 'revoked',
                revoked_at = CASE WHEN COALESCE(revoked_at, '') > ?3 THEN revoked_at ELSE ?3 END,
                revoke_source = CASE
                  WHEN revoke_source = 'phone_changed' OR phone IS NULL OR TRIM(phone) = ''
                  THEN 'phone_changed'
                  ELSE 'carrier_opt_out'
                END,
                updated_at = datetime('now')
          WHERE user_id = ?1 AND channel = 'text' AND status = 'granted'
            AND phone IS NOT NULL AND TRIM(phone) = ?2`
      ).bind(userId, trimmedTo, revokedAt).run();
    } else {
      await env.DB.prepare(
        `UPDATE contact_consent
            SET status = 'revoked',
                revoked_at = CASE WHEN COALESCE(revoked_at, '') > ?2 THEN revoked_at ELSE ?2 END,
                revoke_source = CASE
                  WHEN revoke_source = 'phone_changed' OR phone IS NULL OR TRIM(phone) = ''
                  THEN 'phone_changed'
                  ELSE 'carrier_opt_out'
                END,
                updated_at = datetime('now')
          WHERE channel = 'text' AND status = 'granted'
            AND phone IS NOT NULL AND TRIM(phone) = ?1`
      ).bind(trimmedTo, revokedAt).run();
    }
  } catch { /* best-effort D1 convergence */ }
}

export async function sendSms(env, to, text, fromOverride, opts = {}) {
  try {
    if (!env || !env.TELNYX_API_KEY || !(fromOverride || env.TELNYX_FROM_NUMBER)) return false;
    if (!to || !text) return false;

    const isOtp = opts && opts.bypassOutboundGate === 'otp';
    if (!isOtp && !(opts && opts.allowWhenOutboundOff === true) && !isSmsOutboundEnabled(env)) return false;
    const outboundText = isOtp ? String(text) : fitSingleSegmentSms(text, (opts && typeof opts.suffix === 'string') ? opts.suffix : '', { normalizeTypographyIfNeeded: true });
    if (!isOtp && opts && opts.inboundLoopGuard) {
      const loop = await checkAndRecordReplyLoopGuard(env, { phone: to, checkinId: opts.checkinId || null, isUnclear: Boolean(opts.isUnclear), nowISO: opts.nowISO });
      if (!loop.allowed) return false;
    }
    const cap = await reserveSmsSegments(env, { scopeKey: (opts && opts.scopeKey) || to, secondaryScopeKey: to, segments: isOtp ? Math.max(1, measureSmsSegments(outboundText).segments) : 1, nowISO: opts && opts.nowISO });
    if (!cap.allowed) return false;

    const dispatchClockMs = resolveSmsDispatchClock(env, opts);
    const dispatchNowMs = dispatchClockMs();
    const dispatchNowISO = new Date(dispatchNowMs).toISOString();
    let dispatchUntilMs = 0;
    let dispatchNonce = null;
    const trimmedTo = String(to).trim();
    const consentUserId = (opts && opts.userId)
      || (opts && opts.scopeKey && String(opts.scopeKey).trim() !== trimmedTo ? String(opts.scopeKey).trim() : null);

    if (isOtp && consentUserId) {
      dispatchUntilMs = dispatchNowMs + SMS_DISPATCH_WINDOW_MS;
      const dispatchUntilISO = new Date(dispatchUntilMs).toISOString();
      dispatchNonce = `inflight:${crypto.randomUUID()}`;
      const ins = await env.DB.prepare(
        `INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
         SELECT 'inflight_user', u.id, ?, 1, ?
           FROM users u
          WHERE u.id = ?
            AND NOT EXISTS (
              SELECT 1 FROM sms_send_counters dlk
               WHERE dlk.scope = 'deleting_user'
                 AND dlk.scope_key = u.id
                 AND dlk.updated_at > ?
            )
          LIMIT 1`
      ).bind(dispatchNonce, dispatchUntilISO, consentUserId, dispatchNowISO).run();
      if (!(ins && ins.meta && ins.meta.changes > 0)) return false;
    } else if (!isOtp && opts && opts.confirmGuard && Array.isArray(opts.confirmGuard.holderIds) && opts.confirmGuard.holderIds.length) {
      // Opt-out confirmation: statutory, so it needs no granted consent, but it must not
      // be sent once a holder's text consent for this number has been restored.
      const g = opts.confirmGuard;
      dispatchUntilMs = dispatchNowMs + SMS_DISPATCH_WINDOW_MS;
      const dispatchUntilISO = new Date(dispatchUntilMs).toISOString();
      dispatchNonce = `inflight:${crypto.randomUUID()}`;
      // Keyed on the inbound PHONE at insert time, never on a holder set captured earlier:
      // the number may have moved to another account while the drain waited.
      const contradictionSql = `SELECT 1
          WHERE EXISTS (
            SELECT 1 FROM contact_consent cc
             WHERE cc.channel = 'text' AND cc.phone IS NOT NULL AND TRIM(cc.phone) = ?
               AND (cc.status <> 'revoked' OR (? <> '' AND cc.revoked_at > ?))
          )
          OR EXISTS (
            SELECT 1 FROM users vu
             INNER JOIN contact_consent vc ON vc.user_id = vu.id AND vc.channel = 'text'
             WHERE vu.phone IS NOT NULL AND TRIM(vu.phone) = ? AND vu.phone_verified_at IS NOT NULL
               AND vc.status = 'granted'
          )`;
      const contradictionBinds = [g.phone, g.token || '', g.token || '', g.phone];
      const ins = await env.DB.prepare(
        `INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
         SELECT 'inflight_user', u.id, ?, 1, ?
           FROM users u
          WHERE u.id = ?
            AND NOT EXISTS (
              SELECT 1 FROM sms_send_counters dlk
               WHERE dlk.scope = 'deleting_user'
                 AND dlk.scope_key = u.id
                 AND dlk.updated_at > ?
            )
            AND NOT EXISTS (${contradictionSql})
          LIMIT 1`
      ).bind(dispatchNonce, dispatchUntilISO, g.holderIds[0], dispatchNowISO, ...contradictionBinds).run();
      if (!(ins && ins.meta && ins.meta.changes > 0)) {
        try {
          const why = await env.DB.prepare(`${contradictionSql} LIMIT 1`).bind(...contradictionBinds).first();
          if (why) g.superseded = true;
        } catch { /* label only; the send is already refused */ }
        dispatchNonce = null;
        return false;
      }
    } else if (!isOtp && !(opts && opts.allowWhenOutboundOff === true)) {
      dispatchUntilMs = dispatchNowMs + SMS_DISPATCH_WINDOW_MS;
      const dispatchUntilISO = new Date(dispatchUntilMs).toISOString();
      dispatchNonce = `inflight:${crypto.randomUUID()}`;
      const ins = await env.DB.prepare(
        `INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
         SELECT 'inflight_user', u.id, ?, 1, ?
           FROM users u
          INNER JOIN contact_consent c ON c.user_id = u.id AND c.channel = 'text'
          WHERE u.phone IS NOT NULL AND TRIM(u.phone) = ?
            AND u.phone_verified_at IS NOT NULL
            AND c.status = 'granted'
            AND c.phone IS NOT NULL AND TRIM(c.phone) = ?
            AND (? IS NULL OR u.id = ?)
            AND NOT EXISTS (
              SELECT 1 FROM sms_send_counters dlk
               WHERE dlk.scope = 'deleting_user'
                 AND dlk.scope_key = u.id
                 AND dlk.updated_at > ?
            )
          LIMIT 1`
      ).bind(dispatchNonce, dispatchUntilISO, trimmedTo, trimmedTo, consentUserId, consentUserId, dispatchNowISO).run();
      if (!(ins && ins.meta && ins.meta.changes > 0)) return false;
    }

    try {
      let fetchTimeoutMs = 10_000;
      if (dispatchNonce) {
        // Synchronous remaining-budget check — ZERO awaits between D1 latch return and fetch(...)!
        fetchTimeoutMs = dispatchUntilMs - dispatchClockMs() - SMS_DISPATCH_SAFETY_MARGIN_MS;
        if (fetchTimeoutMs < SMS_MIN_FETCH_BUDGET_MS) {
          return false;
        }
      }
      const timeoutCtrl = makeFetchTimeoutController(fetchTimeoutMs);
      const fetchInit = {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${env.TELNYX_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ from: fromOverride || env.TELNYX_FROM_NUMBER, to, text: outboundText }),
      };
      if (timeoutCtrl.signal) fetchInit.signal = timeoutCtrl.signal;
      let res;
      try {
        res = await fetch('https://api.telnyx.com/v2/messages', fetchInit).catch(() => ({ ok: false }));
      } finally {
        timeoutCtrl.clear();
      }
      if (res && res.ok) return true;
      const status = Number(res && res.status) || 0;
      if (!isOtp && status >= 400 && status < 500 && res && typeof res.text === 'function') {
        const errBody = await res.text().catch(() => '');
        if (isTelnyxOptOutRejection(status, errBody)) {
          await revokeCarrierOptOutConsent(env, { to, userId: consentUserId });
        }
      }
      return false;
    } finally {
      if (dispatchNonce) {
        const clearInflight = () => env.DB.prepare(
          `DELETE FROM sms_send_counters WHERE scope = 'inflight_user' AND (bucket_date = ? OR updated_at <= ?)`
        ).bind(dispatchNonce, new Date(dispatchClockMs()).toISOString()).run();
        try {
          await clearInflight();
        } catch {
          try { await clearInflight(); } catch { /* expires at dispatchUntilISO */ }
        }
      }
    }
  } catch (err) {
    console.error('[consent] sendSms error:', err && err.message);
    return false;
  }
}

/** Verification OTP sender used by phone-verify.js so OTP stays independent of campaign SMS gate. */
export async function sendOtpSms(env, to, text, fromOverride, opts = {}) {
  return sendSms(env, to, text, fromOverride, { ...opts, bypassOutboundGate: 'otp' });
}

// ── ROUTES ───────────────────────────────────────────────────

/**
 * Register the consent API on an itty-router instance.
 * @param {object} router  itty-router instance
 * @param {object} ctx  Route dependencies. `verifyInboundSignature` is injectable
 * for route tests; production always uses `verifyTelnyxSignature`.
 */
export function registerConsentRoutes(router, ctx) {
  const {
    getAuthToken,
    verifyToken,
    jsonResponse,
    generateUUID,
    verifyInboundSignature = verifyTelnyxSignature,
    sendVerificationSms = sendOtpSms, // FBQ-12: injectable so tests/local runs never reach the carrier
  } = ctx;

  async function requireUser(request, env) {
    const token = getAuthToken(request);
    if (!token) return { error: jsonResponse({ error: 'Unauthorized' }, 401) };
    const payload = await verifyToken(token, env.JWT_SECRET, env);
    if (!payload) return { error: jsonResponse({ error: 'Invalid token' }, 401) };
    return { userId: payload.sub };
  }

  // ── GET my contact-consent state (per channel) ──
  router.get('/api/consent', async (request, env) => {
    try {
      const auth = await requireUser(request, env);
      if (auth.error) return auth.error;

      const rows = await env.DB.prepare(
        `SELECT channel, status, consent_version, consent_text, phone, quiet_start, quiet_end, timezone, granted_at, revoked_at
           FROM contact_consent WHERE user_id = ?`
      ).bind(auth.userId).all();

      const user = await env.DB.prepare(`SELECT phone, phone_verified_at FROM users WHERE id = ?`).bind(auth.userId).first();
      const channels = {};
      let textFollowupOk = false;
      let textNeedsFollowupReconsent = false;
      for (const r of (rows && rows.results) || []) {
        const { consent_text: _omitConsentText, ...publicChannel } = r;
        void _omitConsentText;
        if (r.channel === 'text') {
          const channelFollowupOk = r.status === 'granted' && hasFollowupTextConsent(r);
          if (r.status === 'granted') {
            textFollowupOk = channelFollowupOk;
            textNeedsFollowupReconsent = !textFollowupOk;
          }
          publicChannel.followup_consent_granted = channelFollowupOk;
        }
        channels[r.channel] = publicChannel;
      }

      return jsonResponse({
        channels,
        phone_present: !!(user && user.phone),
        phone_verified: hasVerifiedTextChannel(user),
        consent_version: CONSENT_VERSION,
        followup_consent_granted: textFollowupOk,
        needs_followup_reconsent: textNeedsFollowupReconsent,
        disclosure: { text: consentLanguage('text') },
      }, 200);
    } catch (err) {
      console.error('[consent] get error:', err && err.message);
      return jsonResponse({ error: 'Could not load your check-in settings.' }, 500);
    }
  });

  // ── GRANT consent for a channel (express, with recorded language) ──
  router.post('/api/consent', async (request, env) => {
    try {
      const auth = await requireUser(request, env);
      if (auth.error) return auth.error;

      let body;
      try { body = await request.json(); } catch { body = null; }
      if (!body || typeof body !== 'object') return jsonResponse({ error: 'Tell me how to reach you.' }, 400);

      const channel = typeof body.channel === 'string' ? body.channel.toLowerCase() : 'text';
      if (!CONSENT_CHANNELS.includes(channel)) {
        return jsonResponse({ error: `Channel must be one of: ${CONSENT_CHANNELS.join(', ')}.` }, 400);
      }
      if (channel === 'voice') {
        // Voice contact rides Phase B (the voice engine + its own consent flow); not grantable yet.
        return jsonResponse({ error: 'Voice check-ins are coming soon — for now, text works great.' }, 400);
      }
      // Express consent is affirmative and explicit — the box must be checked.
      if (body.agree !== true) {
        return jsonResponse({ error: consentPanelCopy().needAgree }, 400);
      }

      const phone = normalizePhone(body.phone);
      if (!phone) return jsonResponse({ error: consentPanelCopy().needPhone }, 400);

      const quietStart = normalizeHour(body.quiet_start);
      const quietEnd = normalizeHour(body.quiet_end);
      let timezone = 'UTC';
      if (body.timezone !== undefined && body.timezone !== null) {
        if (typeof body.timezone !== 'string') {
          return jsonResponse({ error: INVALID_TZ_COPY }, 400);
        }
        const trimmedTz = body.timezone.trim();
        if (trimmedTz) {
          if (!isValidIanaTimezone(trimmedTz)) {
            return jsonResponse({ error: INVALID_TZ_COPY }, 400);
          }
          timezone = trimmedTz;
        }
      }
      let explicitVersionProvided = false;
      let targetVersion = LEGACY_SCHEDULED_ONLY_VERSION;
      let targetConsentText = LEGACY_SCHEDULED_ONLY_TEXT;
      if (body.consent_version !== undefined && body.consent_version !== null) {
        if (typeof body.consent_version !== 'string') {
          return jsonResponse({ error: 'Unrecognized consent disclosure version — refresh the page and try again.' }, 400);
        }
        if (body.consent_version === CONSENT_VERSION) {
          explicitVersionProvided = true;
          targetVersion = CONSENT_VERSION;
          targetConsentText = consentLanguage(channel);
        } else if (body.consent_version === LEGACY_SCHEDULED_ONLY_VERSION) {
          explicitVersionProvided = true;
          targetVersion = LEGACY_SCHEDULED_ONLY_VERSION;
          targetConsentText = LEGACY_SCHEDULED_ONLY_TEXT;
        } else {
          return jsonResponse({ error: 'Unrecognized consent disclosure version — refresh the page and try again.' }, 400);
        }
      }
      if (body.fresh_assent !== undefined && typeof body.fresh_assent !== 'boolean') {
        return jsonResponse({ error: 'Tell me clearly whether you are turning text check-ins on.' }, 400);
      }
      let assentNonce = null;
      if (body.assent_nonce !== undefined && body.assent_nonce !== null) {
        if (typeof body.assent_nonce !== 'string' || !/^[A-Za-z0-9_:-]{4,128}$/.test(body.assent_nonce)) {
          return jsonResponse({ error: 'Invalid consent token — refresh the page and try again.' }, 400);
        }
        if (body.fresh_assent === true) {
          assentNonce = body.assent_nonce;
        }
      }
      let hasExpectedRevokedAt = 0;
      let expectedRevokedAtStr = '';
      if (body.expected_revoked_at !== undefined) {
        if (
          body.expected_revoked_at !== null
          && (typeof body.expected_revoked_at !== 'string' || body.expected_revoked_at.length > 64)
        ) {
          return jsonResponse({ error: 'Invalid consent state token — refresh the page and try again.' }, 400);
        }
        hasExpectedRevokedAt = 1;
        expectedRevokedAtStr = body.expected_revoked_at === null ? '' : body.expected_revoked_at.trim();
      }
      const isPrecheckedSettingsSave = body.fresh_assent === false;
      const consentClockMs = resolveSmsDispatchClock(env);
      const lockCheckISO = new Date(consentClockMs()).toISOString();
      const entryGuard = await env.DB.prepare(
        `SELECT
           EXISTS (
             SELECT 1 FROM sms_send_counters
              WHERE scope = 'deleting_user' AND scope_key = ?1 AND updated_at > ?2
           ) AS locked,
           COALESCE((
             SELECT segments FROM sms_send_counters
              WHERE scope = 'opt_out_fence' AND scope_key = ?1 AND bucket_date = ?3
           ), 0) AS opt_out_seq`
      ).bind(auth.userId, lockCheckISO, channel).first();
      if (entryGuard && entryGuard.locked) {
        return jsonResponse({ error: 'Account deletion is in progress.' }, 409);
      }
      const entryOptOutSeq = Number((entryGuard && entryGuard.opt_out_seq) || 0);
      const readCurrentRevokedAt = async () => {
        const cur = await env.DB.prepare(
          `SELECT status, revoked_at FROM contact_consent WHERE user_id = ? AND channel = ?`
        ).bind(auth.userId, channel).first();
        return (cur && cur.status === 'revoked' && cur.revoked_at) ? cur.revoked_at : null;
      };
      const now = new Date().toISOString();

      if (isPrecheckedSettingsSave) {
        // A pre-checked settings save (fresh_assent === false) may update quiet hours
        // and timezone ONLY while consent is STILL actively granted on this exact phone
        // (and already holds follow-up consent when targetVersion >= FOLLOWUP_CONSENT_MIN_VERSION).
        // Never undo an opt-out or switch numbers from a stale pre-checked tab.
        const followupGuardSql = targetVersion >= FOLLOWUP_CONSENT_MIN_VERSION
          ? ` AND (COALESCE(consent_version, '') >= '${FOLLOWUP_CONSENT_MIN_VERSION}' OR LOWER(COALESCE(consent_text, '')) LIKE '%follow-up%')`
          : '';
        const upd = await env.DB.prepare(
          `UPDATE contact_consent
              SET quiet_start = ?, quiet_end = ?, timezone = ?, updated_at = datetime('now')
            WHERE user_id = ? AND channel = ? AND status = 'granted'
              AND phone IS NOT NULL AND TRIM(phone) = ?${followupGuardSql}
              AND NOT EXISTS (
                SELECT 1 FROM sms_send_counters dlk
                 WHERE dlk.scope = 'deleting_user'
                   AND dlk.scope_key = contact_consent.user_id
                   AND dlk.updated_at > ?
              )`
        ).bind(quietStart, quietEnd, timezone, auth.userId, channel, phone, lockCheckISO).run();
        if (!(upd && upd.meta && upd.meta.changes > 0)) {
          const lockedAfter = await env.DB.prepare(
            `SELECT 1 AS locked FROM sms_send_counters WHERE scope = 'deleting_user' AND scope_key = ? AND updated_at > ? LIMIT 1`
          ).bind(auth.userId, new Date(consentClockMs()).toISOString()).first();
          if (lockedAfter && lockedAfter.locked) {
            return jsonResponse({ error: 'Account deletion is in progress.' }, 409);
          }
          return jsonResponse({
            error: 'Text check-ins were turned off — check the box to turn them back on.',
            needs_fresh_assent: true,
            revoked_at: await readCurrentRevokedAt(),
          }, 409);
        }
      } else {
        // Store the phone on the user and upsert the consent record in one atomic batch.
        // A CHANGED number is unverified until a code sent to it is confirmed (FBQ-12).
        // When body.consent_version is omitted (e.g. a pre-deploy tab showing the old
        // scheduled-only wording), never silently upgrade to follow-up consent; preserve
        // existing follow-up consent only when already granted on this exact phone.
        // Transitioning an existing 'revoked' row back to 'granted' requires ALL THREE:
        //   1. explicit body.fresh_assent === true,
        //   2. a non-empty single-use body.assent_nonce, AND
        //   3. body.expected_revoked_at matching the current contact_consent.revoked_at
        //      (plus no intervening opt_out_fence increment since the request entered).
        const id = generateUUID();
        const explicitFlag = explicitVersionProvided ? 1 : 0;
        const freshFlag = body.fresh_assent === true ? 1 : 0;
        const updateUserStmt = env.DB.prepare(
          `UPDATE users
              SET phone_verified_at = CASE WHEN phone = ?1 THEN phone_verified_at ELSE NULL END,
                  phone = ?1,
                  updated_at = datetime('now')
            WHERE id = ?2
              AND (?6 IS NULL OR NOT EXISTS (
                SELECT 1 FROM sms_send_counters ank
                 WHERE ank.scope = 'assent_nonce' AND ank.scope_key = users.id AND ank.bucket_date = ?6
              ))
              AND COALESCE((
                SELECT oof.segments FROM sms_send_counters oof
                 WHERE oof.scope = 'opt_out_fence' AND oof.scope_key = users.id AND oof.bucket_date = ?4
              ), 0) = ?9
              AND NOT EXISTS (
                SELECT 1 FROM contact_consent cc
                 WHERE cc.user_id = users.id AND cc.channel = ?4 AND cc.status != 'granted'
                   AND NOT (
                     ?3 = 1
                     AND ?6 IS NOT NULL
                     AND ?7 = 1
                     AND COALESCE(cc.revoked_at, '') = ?8
                   )
              )
              AND NOT EXISTS (
                SELECT 1 FROM sms_send_counters dlk
                 WHERE dlk.scope = 'deleting_user' AND dlk.scope_key = users.id AND dlk.updated_at > ?5
              )`,
        ).bind(
          phone,
          auth.userId,
          freshFlag,
          channel,
          lockCheckISO,
          assentNonce,
          hasExpectedRevokedAt,
          expectedRevokedAtStr,
          entryOptOutSeq,
        );
        const upsertConsentStmt = env.DB.prepare(
          `INSERT INTO contact_consent
             (id, user_id, channel, status, consent_text, consent_version, phone,
              quiet_start, quiet_end, timezone, granted_at, revoked_at, revoke_source, updated_at)
           SELECT ?1, ?2, ?3, 'granted', ?4, ?5, ?6, ?7, ?8, ?9, ?10, NULL, NULL, datetime('now')
            WHERE (?14 IS NULL OR NOT EXISTS (
              SELECT 1 FROM sms_send_counters ank
               WHERE ank.scope = 'assent_nonce' AND ank.scope_key = ?2 AND ank.bucket_date = ?14
            ))
              AND COALESCE((
                SELECT oof.segments FROM sms_send_counters oof
                 WHERE oof.scope = 'opt_out_fence' AND oof.scope_key = ?2 AND oof.bucket_date = ?3
              ), 0) = ?17
              AND NOT EXISTS (
                SELECT 1 FROM sms_send_counters dlk
                 WHERE dlk.scope = 'deleting_user' AND dlk.scope_key = ?2 AND dlk.updated_at > ?12
              )
           ON CONFLICT(user_id, channel) DO UPDATE SET
             status = 'granted',
             consent_text = CASE
               WHEN ?11 = 0
                 AND contact_consent.status = 'granted'
                 AND contact_consent.phone IS NOT NULL
                 AND TRIM(contact_consent.phone) = TRIM(excluded.phone)
                 AND (
                   COALESCE(contact_consent.consent_version, '') >= '${FOLLOWUP_CONSENT_MIN_VERSION}'
                   OR LOWER(COALESCE(contact_consent.consent_text, '')) LIKE '%follow-up%'
                 )
               THEN contact_consent.consent_text
               ELSE excluded.consent_text
             END,
             consent_version = CASE
               WHEN ?11 = 0
                 AND contact_consent.status = 'granted'
                 AND contact_consent.phone IS NOT NULL
                 AND TRIM(contact_consent.phone) = TRIM(excluded.phone)
                 AND (
                   COALESCE(contact_consent.consent_version, '') >= '${FOLLOWUP_CONSENT_MIN_VERSION}'
                   OR LOWER(COALESCE(contact_consent.consent_text, '')) LIKE '%follow-up%'
                 )
               THEN contact_consent.consent_version
               ELSE excluded.consent_version
             END,
             phone = excluded.phone,
             quiet_start = excluded.quiet_start,
             quiet_end = excluded.quiet_end,
             timezone = excluded.timezone,
             granted_at = excluded.granted_at,
             revoked_at = NULL,
             revoke_source = NULL,
             updated_at = datetime('now')
           WHERE (?14 IS NULL OR NOT EXISTS (
             SELECT 1 FROM sms_send_counters ank
              WHERE ank.scope = 'assent_nonce' AND ank.scope_key = contact_consent.user_id AND ank.bucket_date = ?14
           ))
             AND COALESCE((
               SELECT oof.segments FROM sms_send_counters oof
                WHERE oof.scope = 'opt_out_fence'
                  AND oof.scope_key = contact_consent.user_id
                  AND oof.bucket_date = contact_consent.channel
             ), 0) = ?17
             AND (
               contact_consent.status = 'granted'
               OR (
                 ?13 = 1
                 AND ?14 IS NOT NULL
                 AND ?15 = 1
                 AND COALESCE(contact_consent.revoked_at, '') = ?16
               )
             )
             AND NOT EXISTS (
               SELECT 1 FROM sms_send_counters dlk
                WHERE dlk.scope = 'deleting_user' AND dlk.scope_key = contact_consent.user_id AND dlk.updated_at > ?12
             )`
        ).bind(
          id,
          auth.userId,
          channel,
          targetConsentText,
          targetVersion,
          phone,
          quietStart,
          quietEnd,
          timezone,
          now,
          explicitFlag,
          lockCheckISO,
          freshFlag,
          assentNonce,
          hasExpectedRevokedAt,
          expectedRevokedAtStr,
          entryOptOutSeq,
        );
        const batchStmts = [updateUserStmt, upsertConsentStmt];
        if (assentNonce) {
          batchStmts.push(
            env.DB.prepare(
              `INSERT OR IGNORE INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
               SELECT 'assent_nonce', ?1, ?2, 1, ?3
                WHERE NOT EXISTS (
                  SELECT 1 FROM sms_send_counters dlk
                   WHERE dlk.scope = 'deleting_user' AND dlk.scope_key = ?1 AND dlk.updated_at > ?3
                )`
            ).bind(auth.userId, assentNonce, lockCheckISO),
          );
        }
        let upsertRes;
        if (typeof env.DB.batch === 'function') {
          [, upsertRes] = await env.DB.batch(batchStmts);
        } else {
          for (let sIdx = 0; sIdx < batchStmts.length; sIdx++) {
            const r = await batchStmts[sIdx].run();
            if (sIdx === 1) upsertRes = r;
          }
        }
        if (!(upsertRes && upsertRes.meta && upsertRes.meta.changes > 0)) {
          const lockedAfter = await env.DB.prepare(
            `SELECT 1 AS locked FROM sms_send_counters WHERE scope = 'deleting_user' AND scope_key = ? AND updated_at > ? LIMIT 1`
          ).bind(auth.userId, new Date(consentClockMs()).toISOString()).first();
          if (lockedAfter && lockedAfter.locked) {
            return jsonResponse({ error: 'Account deletion is in progress.' }, 409);
          }
          return jsonResponse({
            error: 'Text check-ins were turned off — check the box to turn them back on.',
            needs_fresh_assent: true,
            revoked_at: await readCurrentRevokedAt(),
          }, 409);
        }
      }
      const savedConsent = await env.DB.prepare(
        `SELECT status, consent_version, consent_text FROM contact_consent WHERE user_id = ? AND channel = ?`
      ).bind(auth.userId, channel).first();
      const effectiveVersion = (savedConsent && savedConsent.consent_version) || targetVersion;
      const followupGranted = savedConsent
        ? (savedConsent.status === 'granted' && hasFollowupTextConsent(savedConsent))
        : (targetVersion >= FOLLOWUP_CONSENT_MIN_VERSION);
      const mine = await env.DB.prepare(`SELECT phone, phone_verified_at FROM users WHERE id = ?`).bind(auth.userId).first();
      const verified = hasVerifiedTextChannel(mine);
      // New quiet hours / timezone: release any hold computed under the old ones
      // so the next tick re-evaluates against what was just saved (FBQ-06).
      await clearHeldCheckins(env, auth.userId);
      await drainInFlightSmsDispatches(env, auth.userId);

      return jsonResponse({
        ok: true,
        channel,
        status: 'granted',
        revoked_at: null,
        consent_version: effectiveVersion,
        followup_consent_granted: followupGranted,
        quiet_hours: (quietStart !== null && quietEnd !== null && quietStart !== quietEnd)
          ? { start: quietStart, end: quietEnd, timezone } : null,
        message: consentSavedCopy(),
        phone_verified: verified,
        needs_verification: !verified,
        verify_message: verified ? null : phoneVerifyCopy().prompt,
      }, 200);
    } catch (err) {
      if (isOptOutDrainUnavailableError(err)) {
        return jsonResponse({ ok: false, error: 'opt_out_drain_unavailable', committed: true }, 503);
      }
      console.error('[consent] grant error:', err && err.message);
      return jsonResponse({ error: 'Could not save that just now — try again in a moment.' }, 500);
    }
  });

  registerPhoneVerifyRoutes(router, {
    jsonResponse,
    requireUser,
    normalizePhone,
    sendSms: sendVerificationSms,
    drainInFlightSmsDispatches,
  });

  // ── OPT OUT (durable revoke) from the app ──
  router.post('/api/consent/opt-out', async (request, env) => {
    let optOutRevokedAt = null;
    try {
      const auth = await requireUser(request, env);
      if (auth.error) return auth.error;

      let body;
      try { body = await request.json(); } catch { body = {}; }
      const channel = typeof (body && body.channel) === 'string' ? body.channel.toLowerCase() : 'text';
      if (!CONSENT_CHANNELS.includes(channel)) {
        return jsonResponse({ error: `Channel must be one of: ${CONSENT_CHANNELS.join(', ')}.` }, 400);
      }

      optOutRevokedAt = await revokeConsent(env, { userId: auth.userId, channel, source: 'user' });
      await drainInFlightSmsDispatches(env, auth.userId);
      return jsonResponse({ ok: true, channel, status: 'revoked', revoked_at: optOutRevokedAt, message: optOutConfirmCopy() }, 200);
    } catch (err) {
      if (isOptOutDrainUnavailableError(err)) {
        return jsonResponse({ ok: false, error: 'opt_out_drain_unavailable', revoked: true, revoked_at: optOutRevokedAt }, 503);
      }
      console.error('[consent] opt-out error:', err && err.message);
      return jsonResponse({ error: 'Could not update that just now — try again in a moment.' }, 500);
    }
  });

  // ── INBOUND SMS webhook (STOP / START / HELP over the carrier) ──
  // TCPA one-word opt-out honored instantly + durably. Fail closed before any
  // lookup or state transition: an unsigned request can never reach a person's
  // contact state, even when production verification configuration is missing.
  router.post('/api/webhooks/telnyx/inbound', async (request, env) => {
    let inboxEventId = null;
    try {
      const raw = await request.text();

      if (!env || !env.TELNYX_PUBLIC_KEY) {
        console.error('[consent] inbound webhook verification is not configured');
        return jsonResponse({ error: 'webhook unavailable' }, 503);
      }
      const ts = request.headers.get('telnyx-timestamp') || '';
      const sig = request.headers.get('telnyx-signature-ed25519') || '';
      if (!ts || !sig) return jsonResponse({ error: 'bad signature' }, 401);
      const ok = await verifyInboundSignature(env.TELNYX_PUBLIC_KEY, raw, ts, sig);
      if (!ok) return jsonResponse({ error: 'bad signature' }, 401);

      let evt;
      try { evt = JSON.parse(raw); } catch { evt = null; }
      const event = evt && evt.data;
      const eventId = event && typeof event.id === 'string' ? event.id : '';
      const eventType = event && typeof event.event_type === 'string' ? event.event_type : '';
      if (!eventId || eventType !== 'message.received') {
        return jsonResponse({ error: 'invalid event' }, 400);
      }
      inboxEventId = eventId;

      // Telnyx may retry the same signed event. Persist its provider event ID
      // before any consent, check-in, analytics, or SMS side effect; a duplicate
      // gets a successful acknowledgement and cannot process twice.
      const receipt = await env.DB.prepare(
        `INSERT INTO webhook_inbox
           (provider, event_id, event_type, occurred_at, raw_payload, signature_ed25519, signed_timestamp)
         VALUES ('telnyx', ?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider, event_id) DO NOTHING`
      ).bind(eventId, eventType, event.occurred_at || null, raw, sig, ts).run();
      if (!(receipt && receipt.meta && receipt.meta.changes)) {
        // A provider retry may be the recovery path for an event we explicitly
        // recorded as failed, OR for a receipt stranded in 'processing' by a worker that died
        // (D1 outage failing both the work and the failure write). A processing row is
        // reclaimable only once its own processing_started_at is older than the lease; a fresh
        // one (another worker genuinely mid-flight) and completed rows stay duplicate acks.
        const reclaim = await env.DB.prepare(
          `UPDATE webhook_inbox
              SET status = 'processing', processing_started_at = CURRENT_TIMESTAMP,
                  failed_at = NULL,
                  last_error = CASE WHEN last_error LIKE '%revoke_committed:%' THEN last_error ELSE NULL END
            WHERE provider = 'telnyx' AND event_id = ?
              AND (status = 'failed'
                   OR (status = 'processing'
                       AND (processing_started_at IS NULL OR processing_started_at < datetime('now', '-${INBOX_PROCESSING_LEASE_SECONDS} seconds'))))`
        ).bind(eventId).run();
        if (!(reclaim && reclaim.meta && reclaim.meta.changes)) {
          // Only a genuinely completed receipt gets HTTP 200 duplicate. A fresh
          // 'processing' row (another worker mid-flight OR a worker that died
          // during a D1 outage where both work and the failure-status write
          // failed) must return 503 so Telnyx retries until completion or lease
          // expiry instead of dropping STOP permanently.
          const existing = await env.DB.prepare(
            `SELECT status FROM webhook_inbox WHERE provider = 'telnyx' AND event_id = ?`
          ).bind(eventId).first();
          if (existing && existing.status === 'completed') {
            return jsonResponse({ ok: true, duplicate: true }, 200);
          }
          return jsonResponse({ ok: false, error: 'webhook_in_progress' }, 503);
        }
      } else {
        await env.DB.prepare(
          `UPDATE webhook_inbox SET status = 'processing', processing_started_at = CURRENT_TIMESTAMP
            WHERE provider = 'telnyx' AND event_id = ?`
        ).bind(eventId).run();
      }

      const finish = async (body, status = 200) => {
        await env.DB.prepare(
          `UPDATE webhook_inbox SET status = 'completed', completed_at = CURRENT_TIMESTAMP, last_error = NULL
            WHERE provider = 'telnyx' AND event_id = ?`
        ).bind(eventId).run();
        return jsonResponse(body, status);
      };

      const payload = event.payload;
      const from = payload && payload.from && payload.from.phone_number;
      const text = payload && typeof payload.text === 'string' ? payload.text : '';
      const phone = normalizePhone(from);
      if (!phone) return finish({ ok: true, ignored: 'no_from' });

      // FBQ-12: the sender is never "whoever `.first()` returns". STOP revokes
      // EVERY account holding the number (verified or not — a number someone typed
      // in for us still must stop); everything else resolves only through the one
      // account whose number is VERIFIED (partial unique index) and whose text
      // consent is currently granted.
      const holders = await env.DB.prepare(
        `SELECT id FROM users WHERE phone = ?1
         UNION SELECT user_id FROM contact_consent WHERE phone = ?1 AND channel = 'text'`,
      ).bind(phone).all();
      if (!((holders && holders.results) || []).length) return finish({ ok: true, ignored: 'unknown_number' });

      const user = await env.DB.prepare(
        `SELECT id FROM users WHERE phone = ? AND phone_verified_at IS NOT NULL`,
      ).bind(phone).first();
      const inboundNowISO = new Date().toISOString();
      const complianceScopeKey = (user && user.id) || phone;

      // ── Compliance keywords first (STOP always wins; HELP is informational) ──
      if (isStopKeyword(text)) {
        // A reclaimed retry whose revoke step already committed (recorded in the inbox
        // row's last_error as `revoke_committed:<max revoked_at token>`) must never
        // revoke again: that would clobber a later re-consent and re-stamp revoked_at.
        // Fail closed: this read is NOT swallowed. If it throws, the outer handler marks
        // the row failed WITHOUT touching a revoke_committed marker, and nothing is revoked.
        const inboxRow = await env.DB.prepare(
          `SELECT last_error FROM webhook_inbox WHERE provider = 'telnyx' AND event_id = ?`,
        ).bind(eventId).first();
        const markerMatch = inboxRow && typeof inboxRow.last_error === 'string' ? inboxRow.last_error.match(/revoke_committed:(\S*)/) : null;
        const isReplay = Boolean(markerMatch);
        let committedToken = isReplay ? markerMatch[1] : '';
        if (!isReplay) {
          // The revoke upserts and the replay marker for this event commit in ONE batch,
          // so no failure can leave a committed revoke without its marker (or vice versa).
          const prepared = [];
          for (const h of holders.results) {
            const p = await prepareRevoke(env, { userId: h.id, channel: 'text', source: 'sms', inboundPhone: phone });
            prepared.push(p);
            if (p.revokedAt > committedToken) committedToken = p.revokedAt;
          }
          const markerStmt = env.DB.prepare(
            `UPDATE webhook_inbox SET last_error = ? WHERE provider = 'telnyx' AND event_id = ? AND status = 'processing'`,
          ).bind(`revoke_committed:${committedToken}`, eventId);
          // Phone-keyed sweep in the same batch: every still-granted text row for this number,
          // and every row of a user whose VERIFIED phone is this number, is revoked in SQL, so a
          // holder that appeared after the lookup above is not missed. Fences first (they select
          // the not-yet-revoked rows), then the monotonic revoke.
          const sweepWhere = `channel = 'text' AND status <> 'revoked'
              AND ((phone IS NOT NULL AND TRIM(phone) = ?2)
                   OR user_id IN (SELECT id FROM users WHERE phone IS NOT NULL AND TRIM(phone) = ?2 AND phone_verified_at IS NOT NULL))`;
          const sweepFenceStmt = env.DB.prepare(
            `INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
             SELECT 'opt_out_fence', user_id, 'text', 1, ?1 FROM contact_consent WHERE ${sweepWhere}
             ON CONFLICT(scope, scope_key, bucket_date) DO UPDATE
               SET segments = sms_send_counters.segments + 1, updated_at = excluded.updated_at`,
          ).bind(committedToken, phone);
          const sweepStmt = env.DB.prepare(
            `UPDATE contact_consent
                SET status = 'revoked',
                    revoked_at = CASE WHEN COALESCE(revoked_at, '') > ?1 THEN revoked_at ELSE ?1 END,
                    revoke_source = CASE
                      WHEN revoke_source = 'phone_changed' OR phone IS NULL OR TRIM(phone) = '' THEN 'phone_changed'
                      ELSE 'sms'
                    END,
                    updated_at = datetime('now')
              WHERE ${sweepWhere}`,
          ).bind(committedToken, phone);
          const stmts = [...prepared.map((p) => p.mainStmt), ...prepared.map((p) => p.fenceStmt), sweepFenceStmt, sweepStmt, markerStmt];
          if (typeof env.DB.batch === 'function') {
            await env.DB.batch(stmts);
          } else {
            for (const st of stmts) await st.run();
          }
        }
        // Include every holder swept in SQL (including any account that verified
        // this number after the initial lookup and before the revoke batch) so its
        // in-flight SMS dispatch marker is drained before STOP confirmation.
        const postSweepHolders = await env.DB.prepare(
          `SELECT id FROM users WHERE phone = ?1
           UNION SELECT user_id AS id FROM contact_consent WHERE phone = ?1 AND channel = 'text'
           UNION SELECT scope_key AS id FROM sms_send_counters
             WHERE scope = 'opt_out_fence' AND bucket_date = 'text' AND ?2 <> '' AND updated_at = ?2`,
        ).bind(phone, committedToken || '').all();
        const holderIds = Array.from(new Set([
          ...holders.results.map((h) => h.id),
          ...(((postSweepHolders && postSweepHolders.results) || []).map((h) => h.id)),
        ]));
        try {
          for (const hid of holderIds) {
            await drainInFlightSmsDispatches(env, hid);
          }
        } catch (drainErr) {
          if (isOptOutDrainUnavailableError(drainErr)) {
            if (inboxEventId && env && env.DB) {
              try {
                await env.DB.prepare(
                  `UPDATE webhook_inbox
                      SET status = 'failed', failed_at = CURRENT_TIMESTAMP, last_error = ?
                    WHERE provider = 'telnyx' AND event_id = ?`
                ).bind(`opt_out_drain_unavailable|revoke_committed:${committedToken}`, inboxEventId).run();
              } catch (recordError) {
                console.error('[consent] webhook drain failure recording error:', recordError && recordError.message);
              }
            }
            return jsonResponse({ ok: false, error: 'opt_out_drain_unavailable', action: 'opted_out' }, 503);
          }
          throw drainErr;
        }
        if (isReplay) {
          // Re-read before confirming (errors propagate: marker is preserved, nothing re-revoked).
          for (const hid of holderIds) {
            const cur = await env.DB.prepare(
              `SELECT status, revoked_at, phone FROM contact_consent WHERE user_id = ? AND channel = 'text'`,
            ).bind(hid).first();
            const curPhone = cur && typeof cur.phone === 'string' ? cur.phone.trim() : '';
            if (cur && (!curPhone || curPhone === phone)
              && (cur.status !== 'revoked' || (committedToken && String(cur.revoked_at || '') > committedToken))) {
              return finish({ ok: true, ignored: 'stop_superseded' });
            }
          }
        }
        // The confirmation itself is registered atomically only while no holder's text
        // consent row for this number has been restored (or, on replay, re-revoked later).
        const confirmGuard = { holderIds, phone, token: committedToken, superseded: false };
        await sendSms(env, phone, optOutConfirmCopy(), undefined, { allowWhenOutboundOff: true, inboundLoopGuard: true, scopeKey: complianceScopeKey, nowISO: inboundNowISO, confirmGuard });
        if (confirmGuard.superseded) return finish({ ok: true, ignored: 'stop_superseded' });
        return finish({ ok: true, action: 'opted_out' });
      }
      if (isHelpKeyword(text)) {
        await sendSms(env, phone, helpReplyCopy(), undefined, { allowWhenOutboundOff: true, inboundLoopGuard: true, scopeKey: complianceScopeKey, nowISO: inboundNowISO });
        return finish({ ok: true, action: 'help' });
      }
      if (!user) return finish({ ok: true, ignored: 'unverified_number' });
      // START only means "resume" when the person is actually opted out AND the
      // Telnyx event timestamp is strictly later (at millisecond resolution) than
      // the row's current `revoked_at` token — preventing a delayed START webhook
      // from silently undoing a newer STOP or web opt-out.
      if (isStartKeyword(text)) {
        const startEventISO = parseInboundEventTimeISO(event, payload);
        if (!startEventISO) {
          return finish({ ok: true, ignored: 'start_before_revocation' });
        }
        const startLockISO = new Date(resolveSmsDispatchClock(env)()).toISOString();
        const res = await env.DB.prepare(
          `UPDATE contact_consent
              SET status = 'granted', revoked_at = NULL, revoke_source = NULL, updated_at = datetime('now')
            WHERE user_id = ?1 AND channel = 'text' AND status = 'revoked'
              AND COALESCE(revoke_source, '') != 'phone_changed'
              AND phone IS NOT NULL AND TRIM(phone) = ?2
              AND revoked_at IS NOT NULL
              AND ${hasRecordedDisclosureSql()}
              AND (
                CASE
                  WHEN TRIM(revoked_at) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]*Z'
                    AND strftime('%Y-%m-%dT%H:%M:%fZ', SUBSTR(TRIM(revoked_at), 1, 23) || 'Z') = (SUBSTR(TRIM(revoked_at), 1, 23) || 'Z')
                  THEN SUBSTR(TRIM(revoked_at), 1, 23) || 'Z'
                  ELSE strftime('%Y-%m-%dT%H:%M:%fZ', TRIM(revoked_at))
                END
              ) < ?3
              AND NOT EXISTS (
                SELECT 1 FROM sms_send_counters dlk
                 WHERE dlk.scope = 'deleting_user'
                   AND dlk.scope_key = contact_consent.user_id
                   AND dlk.updated_at > ?4
              )`
        ).bind(user.id, phone, startEventISO, startLockISO).run();
        if (res && res.meta && res.meta.changes) {
          await sendSms(env, phone, optInConfirmCopy(), undefined, { inboundLoopGuard: true, scopeKey: user.id, nowISO: inboundNowISO });
          return finish({ ok: true, action: 'opted_in' });
        }
        const curConsent = await env.DB.prepare(
          `SELECT status, revoke_source, phone, granted_at, consent_text, consent_version FROM contact_consent WHERE user_id = ? AND channel = 'text'`
        ).bind(user.id).first();
        if (
          curConsent
          && curConsent.status === 'revoked'
          && String(curConsent.revoke_source || '') !== 'phone_changed'
          && typeof curConsent.phone === 'string'
          && curConsent.phone.trim() === phone
        ) {
          const delLocked = await env.DB.prepare(
            `SELECT 1 AS locked FROM sms_send_counters WHERE scope = 'deleting_user' AND scope_key = ? AND updated_at > ? LIMIT 1`
          ).bind(user.id, startLockISO).first();
          if (!(delLocked && delLocked.locked)) {
            // A STOP tombstone (no recorded disclosure) is never promotable by START:
            // the person must opt in through the app, where the disclosure is shown.
            if (!hasRecordedDisclosure(curConsent)) {
              return finish({ ok: true, ignored: 'no_prior_consent' });
            }
            return finish({ ok: true, ignored: 'start_before_revocation' });
          }
        }
        // not opted out (or phone_changed / deleting_user) → fall through
      }

      // A reply resolves nothing unless the sender phone is still verified on this account AND holds granted text consent.
      const trimmedPhone = String(phone).trim();
      const consented = await env.DB.prepare(
        `SELECT 1 AS ok FROM contact_consent c INNER JOIN users u ON u.id = c.user_id WHERE c.user_id = ? AND c.channel = 'text' AND c.status = 'granted' AND c.phone IS NOT NULL AND TRIM(c.phone) = ? AND u.phone IS NOT NULL AND TRIM(u.phone) = ? AND u.phone_verified_at IS NOT NULL LIMIT 1`,
      ).bind(user.id, trimmedPhone, trimmedPhone).first();
      if (!consented) return finish({ ok: true, ignored: 'no_active_consent' });

      // ── Two-way check-in reply: resolve the person's open text check-in ──
      // A text check-in is only half the loop if you can't answer it. Find the
      // single open text check-in that is currently awaiting the person's word —
      // whether it was just delivered ('sent'), is mid-"when do you want to try
      // again?" conversation ('awaiting_time'), or was DELIVERED and then re-pended
      // into a short wait window (a "help me start" check-back, or an "I'm on it"
      // snooze) — those carry `status = 'pending'` but keep their `delivered_at`.
      // Without the delivered-pending arm, the most engaged reply on the live moat
      // met silence: the "help me start" copy literally says "Text STARTED when
      // you're moving," yet a STARTED / done / on-it texted inside those two minutes
      // found no open check-in and was dropped (no_open_checkin) — the same cold
      // gap the recent two-way work has been closing, one channel at a time. The
      // `delivered_at IS NOT NULL` guard is exact: a never-yet-delivered future
      // occurrence is materialized with `delivered_at` NULL and only ever reaches
      // 'sent' on delivery, so this arm matches ONLY a delivered-then-re-pended
      // check-in — never a future one. The `status='pending'` rows rank LAST in the
      // order (sent/awaiting first, then newest), so a fresh nudge is never
      // shadowed by a snoozed row scheduled further out. STOP/START/HELP are handled
      // above, so they never land here.
      //
      // `m.status = 'active'` is load-bearing under the design LAW. Setting a word
      // DOWN (release), pausing a rhythm, and the terminal resolves all cancel a
      // commitment's *waiting* rows — but their cancel scan is
      // `IN ('pending','deferred','awaiting_time')`, so a nudge already DELIVERED
      // (status='sent', responded_at NULL) is deliberately left live. Without this
      // guard a late "done"/"3pm" reply to that stray sent row would match it and
      // run applyCheckinOutcome — resurrecting a released word (re-activating the
      // rhythm + re-arming the next occurrence, or moving a one-shot released→kept)
      // and ringing the bro again on a word the person explicitly set down: the
      // exact guilt-engine the LAW forbids. Parity with reconcileStrandedCheckins,
      // which already scopes its resolve to `m.status='active'`. A non-active parent
      // falls through to `no_open_checkin` (silent ack — never text unprompted).
      //
      // FBQ-11: the escalation IS a text about a PUSH check-in (the paid follow-up
      // to an unanswered push) and says "Reply DONE / LATER / HELP ME START".
      // Matching only `channel = 'text'` dropped every reply to it as
      // `no_open_checkin`. A push row is answerable by text exactly when an
      // escalation SMS was actually SENT (`escalation_sent_at`, FBQ-11b — the
      // `escalated_at` latch is also written for skipped/failed escalations, so it
      // proves nothing was texted) and that text is under 24h old (FBQ-11c: a reply
      // days later is not an answer to that knock; 24h = MAX_CHECKIN_LATENESS_MIN,
      // the window the cron already uses to retire a stale moment). A plain push
      // row was never texted, so a stray "yes" must not credit it. TEXT rows are
      // deliberately not age-bounded: the person was sent that exact message, and
      // the newest-first order means an older row only matches when nothing newer
      // is open; the stranded-row reconcile already closes long-silent ones on
      // return. One row, newest escalation first, `id`
      // as the final tiebreak; `c.user_id` (from the sender's number) keeps
      // ownership strict. An in-app answer already set `responded_at`, so it is
      // not open and cannot credit twice.
      const open = await env.DB.prepare(
        `SELECT c.id AS checkin_id, c.commitment_id, c.status AS checkin_status,
                m.title, m.recurrence, m.timezone, m.local_time, m.channel, m.persona
           FROM commitment_checkins c
           JOIN commitments m ON m.id = c.commitment_id
          WHERE c.user_id = ? AND c.responded_at IS NULL
            AND ( c.channel = 'text'
                  OR (c.channel = 'push' AND c.escalation_sent_at IS NOT NULL AND c.escalation_sent_at >= ?) )
            AND m.status = 'active'
            AND ( c.status IN ('sending', 'sent', 'awaiting_time')
                  OR (c.status = 'pending' AND c.delivered_at IS NOT NULL) )
          ORDER BY (c.status = 'pending') ASC,
                   COALESCE(c.escalation_sent_at, c.scheduled_for) DESC, c.id DESC LIMIT 1`
      ).bind(user.id, new Date(Date.now() - ESCALATION_REPLY_WINDOW_MS).toISOString()).first();

      if (!open) {
        // Nothing to answer — acknowledge silently (never text unprompted).
        return finish({ ok: true, action: 'no_open_checkin' });
      }

      const isDistress = isDistressSignalingWord(open.title);
      const persona = isDistress ? 'ally' : pickPersona(open.persona);
      const nowISO = new Date().toISOString();
      const commitment = {
        id: open.commitment_id,
        recurrence: open.recurrence,
        timezone: open.timezone,
        local_time: open.local_time,
        channel: open.channel,
        persona: open.persona,
      };

      // Any inbound message answering an open check-in is a response—even
      // "on it", "help me start", or words we need to clarify. Record that fact
      // once here instead of inferring engagement from a final outcome.
      await recordEvent(env, {
        userId: user.id,
        type: EVENTS.CHECKIN_RESPONDED,
        data: { commitment_id: open.commitment_id, channel: 'text' },
      });

      // ── "Help me start": a tiny intervention, then a promised check-back ──
      // Bare HELP remains the carrier-mandated information response above. A
      // specific starting request keeps the word open, re-pends this check-in
      // for two minutes, and gives one tiny move right here over text.
      if (isStartHelpReply(text)) {
        const checkBackAt = new Date(Date.now() + START_HELP_MIN * 60000).toISOString();
        if ((await rependCheckin(env, { checkinId: open.checkin_id, userId: user.id, scheduledFor: checkBackAt, requireVerifiedSmsPhone: trimmedPhone })) === 'none') {
          return finish({ ok: true, ignored: 'no_active_consent' });
        }
        await recordEvent(env, {
          userId: user.id,
          type: EVENTS.CHECKIN_START_HELP,
          data: { commitment_id: open.commitment_id },
        });
        await sendSms(env, phone, smsStartHelpCopy({ persona }), undefined, { inboundLoopGuard: true, checkinId: open.checkin_id, scopeKey: user.id, nowISO });
        return finish({
          ok: true, action: 'start_help', scheduled_for: checkBackAt,
        });
      }

      const resolveKept = async () => {
        const result = await applyCheckinOutcome(env, {
          userId: user.id,
          checkin: { id: open.checkin_id, commitment_id: open.commitment_id },
          // Keep the person's OWN words as the note when their "done" carried
          // them ("done, finally filed the taxes 🎉"), so the kept-word history
          // reads back in their voice, not a robotic label. A wordless emoji
          // "done" falls back to the neutral provenance note. `text` is the raw
          // inbound body in scope at both call sites.
          commitment, outcome: 'kept', note: keptNoteFromReply(text), requireVerifiedSmsPhone: trimmedPhone,
        });
        if (result && result.aborted) return finish({ ok: true, ignored: 'no_active_consent' });
        await sendSms(env, phone, isDistress ? 'Checked in.' : smsKeptReplyCopy({ persona, streak: result.streak.current_streak }), undefined, { inboundLoopGuard: true, checkinId: open.checkin_id, scopeKey: user.id, nowISO });
        return finish({ ok: true, action: 'checkin_kept' });
      };

      // ── Mid-conversation: we already asked "when?", so read this as a time ──
      // A late "done" is still honored (they did it after all); an "I'm on it"
      // mid-task is honored as a snooze — the engaged person never meets "I
      // couldn't read that time" on the exact channel the moat is built on;
      // otherwise parse a concrete time and re-arm THIS check-in for it — never a
      // miss, never punt to the app.
      if (open.checkin_status === 'awaiting_time') {
        const awaitingReply = detectCheckinReply(text);
        if (awaitingReply === 'kept') return await resolveKept();
        // "I'm on it — gimme a few" AFTER we asked "when?" is still the best-case
        // user: actively doing the thing, not rescheduling. The fresh-nudge path
        // already reads this warmly as a snooze; without this, the awaiting_time
        // path parsed it as a time, failed, and replied "I couldn't read that
        // time" — the coldest answer to the most engaged reply. Mirror the
        // fresh-nudge snooze exactly: re-pend a few minutes out, reset attempts,
        // never touch the streak (a snooze is not a resolution and not a miss). A
        // reschedule word ("later" again) is NOT a snooze — detectCheckinReply
        // runs RESCHEDULE before SNOOZE, so it returns 'reschedule' and falls
        // through to the time parse below, which warmly re-asks for a time.
        if (awaitingReply === 'snooze') {
          // Check back WHEN they said ("gimme 20", "in an hour"), not at a fixed
          // default; no named interval keeps the default. Clamped, streak-safe.
          const minutes = parseSnoozeMinutes(text) ?? SNOOZE_DEFAULT_MIN;
          const snoozedUntil = new Date(Date.now() + minutes * 60000).toISOString();
          if ((await rependCheckin(env, { checkinId: open.checkin_id, userId: user.id, scheduledFor: snoozedUntil, requireVerifiedSmsPhone: trimmedPhone })) === 'none') {
            return finish({ ok: true, ignored: 'no_active_consent' });
          }
          await recordEvent(env, {
            userId: user.id,
            type: EVENTS.COMMITMENT_SNOOZE,
            data: {
              commitment_id: open.commitment_id,
              is_recurring: open.recurrence === 'daily' || open.recurrence === 'weekdays',
              channel: 'text',
            },
          });
          await sendSms(env, phone, snoozeConfirmCopy({ persona, minutes, progress: isProgressReply(text) }), undefined, { inboundLoopGuard: true, checkinId: open.checkin_id, scopeKey: user.id, nowISO });
          return finish({ ok: true, action: 'snoozed', scheduled_for: snoozedUntil });
        }
        const whenISO = parseWhenReply(text, {
          nowISO, timezone: open.timezone, defaultTime: open.local_time,
        });
        if (!whenISO) {
          await sendSms(env, phone, smsWhenUnclearCopy({ persona }), undefined, { inboundLoopGuard: true, checkinId: open.checkin_id, isUnclear: true, scopeKey: user.id, nowISO });
          return finish({ ok: true, action: 'reschedule_when_unclear' });
        }
        // Re-pend this check-in at the chosen time. The streak is NEVER touched —
        // a reschedule protects the chain by construction. The next recurring
        // occurrence was already materialized at delivery, so the rhythm holds.
        if ((await rependCheckin(env, { checkinId: open.checkin_id, userId: user.id, scheduledFor: whenISO, requireVerifiedSmsPhone: trimmedPhone })) === 'none') {
          return finish({ ok: true, ignored: 'no_active_consent' });
        }
        await recordEvent(env, {
          userId: user.id,
          type: EVENTS.COMMITMENT_RESCHEDULE,
          data: {
            commitment_id: open.commitment_id,
            is_recurring: open.recurrence === 'daily' || open.recurrence === 'weekdays',
            channel: 'text',
          },
        });
        // If they reported movement in the same breath as the new time ("made good
        // progress, tomorrow 9am"), meet it by name — parity with the snooze path,
        // which already acknowledges progress. Still a reschedule: streak untouched.
        await sendSms(env, phone, smsRescheduledCopy({ persona, when: whenISO, timezone: open.timezone, nowISO, progress: isProgressReply(text), seed: open.checkin_id }), undefined, { inboundLoopGuard: true, checkinId: open.checkin_id, scopeKey: user.id, nowISO });
        return finish({ ok: true, action: 'rescheduled', scheduled_for: whenISO });
      }

      // ── Fresh reply to a delivered nudge ──
      const reply = detectCheckinReply(text);

      if (reply === 'kept') return await resolveKept();

      // ── "I'm on it" over text: the third answer, mid-task ──
      // The in-app nudge has always had a snooze button beside DONE / LATER; the
      // SMS channel — the live moat — did not, so an engaged person mid-task who
      // texts "on it!" / "still working on it" got the generic "reply DONE or
      // LATER" instead of the warm "you got it, I'll swing back." That is the
      // BEST-case user (actively doing the thing) meeting the coldest reply. Mirror
      // the in-app snooze exactly: re-pend THIS check-in a few minutes out, reset
      // its attempts, and never touch the kept-word streak — a snooze is not a
      // resolution and not a miss, by construction. On the next return they can
      // still say DONE or LATER. Runs before the direct-time/ambiguous fallbacks.
      if (reply === 'snooze') {
        // An engaged reply that also names a concrete return TIME ("on it — check
        // back at 3pm", "still working, come back at 4") is not a bounded hold: the
        // person told us exactly when to return. `parseSnoozeMinutes` returns null
        // for a clock time by construction (a clock time is "a reschedule TARGET,
        // never a hold length"), so the old path silently DROPPED the 3pm and fell to
        // the default ~15-min snooze — re-nudging on top of someone who is actively
        // working and just told us when to come back, the exact nag the design LAW
        // forbids. When a clock/date target is present AND no bounded duration was
        // stated, let it fall through to the direct-time reschedule branch below,
        // which re-pends this check-in to that exact time and names it back. A bare
        // "on it" or a DURATION ("give me 20", "in an hour") is a true, bounded snooze
        // and stays here. The duration guard is load-bearing: `parseWhenReply`
        // misreads a bare "give me 20" as 20:00, so `statedMinutes == null` — not mere
        // `parseWhenReply` truthiness — is what isolates a real named clock target.
        const statedMinutes = parseSnoozeMinutes(text);
        const snoozeTargetISO = parseWhenReply(text, {
          nowISO, timezone: open.timezone, defaultTime: open.local_time,
        });
        const namesReturnTime = Boolean(snoozeTargetISO) && statedMinutes == null;
        if (!namesReturnTime) {
          // Honor a stated hold-length ("on it, give me 20", "still working, check
          // back in an hour"); no named interval keeps the default. Clamped, streak-safe.
          const minutes = statedMinutes ?? SNOOZE_DEFAULT_MIN;
          const snoozedUntil = new Date(Date.now() + minutes * 60000).toISOString();
          if ((await rependCheckin(env, { checkinId: open.checkin_id, userId: user.id, scheduledFor: snoozedUntil, requireVerifiedSmsPhone: trimmedPhone })) === 'none') {
            return finish({ ok: true, ignored: 'no_active_consent' });
          }
          await recordEvent(env, {
            userId: user.id,
            type: EVENTS.COMMITMENT_SNOOZE,
            data: {
              commitment_id: open.commitment_id,
              is_recurring: open.recurrence === 'daily' || open.recurrence === 'weekdays',
              channel: 'text',
            },
          });
          await sendSms(env, phone, snoozeConfirmCopy({ persona, minutes, progress: isProgressReply(text) }), undefined, { inboundLoopGuard: true, checkinId: open.checkin_id, scopeKey: user.id, nowISO });
          return finish({ ok: true, action: 'snoozed', scheduled_for: snoozedUntil });
        }
        // else: an "on it, at 3pm"-style engaged reply that named a concrete return
        // time — fall through to the direct-time reschedule branch below, which honors
        // that exact time (streak untouched, a reschedule protects the chain).
      }

      // ── Answered directly with a new TIME? Reschedule in one step ──
      // The most natural way to reschedule is to answer the nudge with a concrete
      // time — "3pm", "Saturday", "tomorrow 9am", "Jul 20" — not the literal word
      // LATER. The widened parser (R-258→R-263) already reads all of it, but this
      // fresh-nudge path never called it: such a reply was either re-asked (the
      // "when?" round-trip throwing away the time they just gave) or — for a
      // phrasing detectCheckinReply can't classify, like a bare "3pm" — met with
      // "I didn't catch that", which reads as the bro not listening on the exact
      // two-way interaction the moat is built on. Honor it here, one step, exactly
      // like the awaiting-time branch: re-pend THIS check-in and read the new time
      // back. The nudge is itself a "Ready?" prompt, so a time in reply to it is
      // unambiguously a reschedule; the streak is NEVER touched — a reschedule
      // protects the chain. Runs before the ambiguous/ask-when fallbacks so a
      // "tomorrow 9am" lands directly instead of being re-asked "when tomorrow?".
      const directWhenISO = parseWhenReply(text, {
        nowISO, timezone: open.timezone, defaultTime: open.local_time,
      });
      if (directWhenISO) {
        if ((await rependCheckin(env, { checkinId: open.checkin_id, userId: user.id, scheduledFor: directWhenISO, requireVerifiedSmsPhone: trimmedPhone })) === 'none') {
          return finish({ ok: true, ignored: 'no_active_consent' });
        }
        await recordEvent(env, {
          userId: user.id,
          type: EVENTS.COMMITMENT_RESCHEDULE,
          data: {
            commitment_id: open.commitment_id,
            is_recurring: open.recurrence === 'daily' || open.recurrence === 'weekdays',
            channel: 'text',
          },
        });
        // Same as the awaiting-time branch: a time given with reported progress
        // ("chipping away, make it 3pm") is met by name. Still a reschedule.
        await sendSms(env, phone, smsRescheduledCopy({ persona, when: directWhenISO, timezone: open.timezone, nowISO, progress: isProgressReply(text), seed: open.checkin_id }), undefined, { inboundLoopGuard: true, checkinId: open.checkin_id, scopeKey: user.id, nowISO });
        return finish({ ok: true, action: 'rescheduled', scheduled_for: directWhenISO });
      }

      if (reply === null) {
        // Not DONE, not LATER, and no concrete time — ask, warmly. NEVER assume a
        // miss from a message we didn't understand; leave the check-in open.
        await sendSms(env, phone, smsAmbiguousReplyCopy({ persona }), undefined, { inboundLoopGuard: true, checkinId: open.checkin_id, isUnclear: true, scopeKey: user.id, nowISO });
        return finish({ ok: true, action: 'checkin_unclear' });
      }

      // "later" / "not yet" with no time attached → don't punt to the app. Ask
      // when, right here over text, and hold this check-in in 'awaiting_time' for
      // the person's next reply. The design LAW's literal promise: "no problem —
      // when do you want to try again?"
      //
      // Park the SPECIFIC open row we already resolved (`open`), guarded only on it
      // still being unanswered — the exact condition the open lookup required at
      // selection. The old `AND status = 'sent'` guard was too narrow: the open
      // lookup validly matches a delivered-then-re-pended check-in too (a "help me
      // start" or snooze re-pend carries `status='pending'` with `delivered_at`
      // set), so a "later" reply to one of those left the UPDATE matching zero rows
      // — the check-in stayed 'pending' at its near-future time, the promised
      // "when?" holding state never took effect, and `runDueCheckins` re-delivered
      // the nudge minutes later, nagging the person on the very moment they just
      // deferred (a design-LAW brush). `responded_at IS NULL` transitions both a
      // fresh 'sent' row and a delivered-'pending' one, matching the sibling
      // re-pend branches (which all key on `id` alone), and is a stronger optimistic
      // guard than the old one — a concurrently-resolved row is correctly skipped.
      // An 'awaiting_time' row never reaches here (handled above); a 'deferred' row
      // is never selected by the inbound open lookup — so this can only ever match
      // the intended open, unresponded occurrence.
      const parked = await env.DB.prepare(
        `UPDATE commitment_checkins SET status = 'awaiting_time'
          WHERE id = ? AND user_id = ? AND responded_at IS NULL
            AND EXISTS (SELECT 1 FROM users u INNER JOIN contact_consent c ON c.user_id = u.id AND c.channel = 'text' WHERE u.id = ? AND c.status = 'granted' AND c.phone IS NOT NULL AND TRIM(c.phone) = ? AND u.phone IS NOT NULL AND TRIM(u.phone) = ? AND u.phone_verified_at IS NOT NULL)`
      ).bind(open.checkin_id, user.id, user.id, trimmedPhone, trimmedPhone).run();
      if (!(parked && parked.meta && parked.meta.changes > 0)) {
        return finish({ ok: true, ignored: 'no_active_consent' });
      }
      await sendSms(env, phone, smsAskWhenCopy({ persona }), undefined, { inboundLoopGuard: true, checkinId: open.checkin_id, scopeKey: user.id, nowISO });
      return finish({ ok: true, action: 'reschedule_ask_when' });
    } catch (err) {
      console.error('[consent] inbound webhook error:', err && err.message);
      if (inboxEventId && env && env.DB) {
        try {
          await env.DB.prepare(
            `UPDATE webhook_inbox
                SET status = 'failed', failed_at = CURRENT_TIMESTAMP,
                    last_error = CASE WHEN last_error LIKE '%revoke_committed:%' THEN last_error ELSE ? END
              WHERE provider = 'telnyx' AND event_id = ?`
          ).bind(String((err && err.message) || 'processing failed').slice(0, 500), inboxEventId).run();
        } catch (recordError) {
          console.error('[consent] webhook failure recording error:', recordError && recordError.message);
        }
      }
      // A persisted processing failure is retryable by Telnyx; never hide it
      // behind a 200 that would strand the event in the inbox.
      return jsonResponse({ error: 'webhook processing failed' }, 500);
    }
  });

  // ── GET the escalation ceiling (how far up the ladder may ever climb) ──
  router.get('/api/escalation', async (request, env) => {
    try {
      const auth = await requireUser(request, env);
      if (auth.error) return auth.error;
      const ceiling = await getEscalationCeiling(env, auth.userId);
      const pro = await isProUser(env, auth.userId);
      return jsonResponse({ ceiling, levels: CEILING_LEVELS, ...proCeilingView(ceiling, pro) }, 200);
    } catch (err) {
      console.error('[escalation] get error:', err && err.message);
      return jsonResponse({ error: 'Could not load your nudge settings.' }, 500);
    }
  });

  // ── SET the escalation ceiling ──
  // The person is always in control: this caps the ladder and the cron never
  // climbs past it. 'call' is accepted forward-compatibly (the voice rung,
  // Phase B) even though the ladder tops out at SMS until voice ships.
  router.post('/api/escalation', async (request, env) => {
    try {
      const auth = await requireUser(request, env);
      if (auth.error) return auth.error;
      let body;
      try { body = await request.json(); } catch { body = null; }
      const ceiling = body && typeof body.ceiling === 'string' ? body.ceiling.toLowerCase() : null;
      if (!CEILING_LEVELS.includes(ceiling)) {
        return jsonResponse({ error: `Ceiling must be one of: ${CEILING_LEVELS.join(', ')}.` }, 400);
      }
      await env.DB.prepare(
        `INSERT INTO escalation_prefs (user_id, ceiling, updated_at)
              VALUES (?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(user_id) DO UPDATE SET ceiling = excluded.ceiling, updated_at = CURRENT_TIMESTAMP`
      ).bind(auth.userId, ceiling).run();
      if (ceiling === 'none') {
        await drainInFlightSmsDispatches(env, auth.userId);
      }
      // Stored as chosen; a free person's text rung is shown as Pro and does
      // nothing until Pro is on (the cron enforces the same rule).
      const pro = await isProUser(env, auth.userId);
      return jsonResponse({ ok: true, ceiling, ...proCeilingView(ceiling, pro) }, 200);
    } catch (err) {
      if (isOptOutDrainUnavailableError(err)) {
        return jsonResponse({ ok: false, error: 'opt_out_drain_unavailable', committed: true }, 503);
      }
      console.error('[escalation] set error:', err && err.message);
      return jsonResponse({ error: 'Could not save that just now — try again.' }, 500);
    }
  });

  /** Durably revoke a channel's consent with a unique `revoked_at` state token. */
  async function prepareRevoke(env, { userId, channel, source, inboundPhone = null }) {
    const trimmedInbound = inboundPhone && typeof inboundPhone === 'string' ? inboundPhone.trim() : null;
    let existing = null;
    try {
      existing = await env.DB.prepare(
        `SELECT id, phone, revoked_at FROM contact_consent WHERE user_id = ? AND channel = ?`,
      ).bind(userId, channel).first();
    } catch {
      existing = null;
    }
    const revokedAt = nextRevokedAtISO(env, existing && existing.revoked_at);
    const rowId = typeof generateUUID === 'function' ? generateUUID() : crypto.randomUUID();

    let mainStmt;
    if (source === 'sms' && trimmedInbound) {
      mainStmt = env.DB.prepare(
        `INSERT INTO contact_consent
           (id, user_id, channel, status, consent_text, consent_version, phone, granted_at, revoked_at, revoke_source, updated_at)
         VALUES (?1, ?2, ?3, 'revoked', '', '', ?4, NULL, ?5, ?6, datetime('now'))
         ON CONFLICT(user_id, channel) DO UPDATE SET
           status = 'revoked',
           revoked_at = CASE WHEN COALESCE(contact_consent.revoked_at, '') > excluded.revoked_at THEN contact_consent.revoked_at ELSE excluded.revoked_at END,
           revoke_source = CASE
             WHEN contact_consent.revoke_source = 'phone_changed'
               OR contact_consent.phone IS NULL OR TRIM(contact_consent.phone) = ''
             THEN 'phone_changed'
             ELSE ?6
           END,
           updated_at = datetime('now')
         WHERE (contact_consent.phone IS NULL OR TRIM(contact_consent.phone) = '' OR TRIM(contact_consent.phone) = ?4)`
      ).bind(rowId, userId, channel, trimmedInbound, revokedAt, source || 'sms');
    } else {
      mainStmt = env.DB.prepare(
        `INSERT INTO contact_consent
           (id, user_id, channel, status, consent_text, consent_version, phone, granted_at, revoked_at, revoke_source, updated_at)
         VALUES (
           ?1,
           ?2,
           ?3,
           'revoked',
           '',
           '',
           (SELECT CASE WHEN phone IS NOT NULL AND TRIM(phone) != '' THEN TRIM(phone) ELSE NULL END FROM users WHERE id = ?2),
           NULL,
           ?4,
           ?5,
           datetime('now')
         )
         ON CONFLICT(user_id, channel) DO UPDATE SET
           status = 'revoked',
           revoked_at = CASE WHEN COALESCE(contact_consent.revoked_at, '') > excluded.revoked_at THEN contact_consent.revoked_at ELSE excluded.revoked_at END,
           revoke_source = CASE
             WHEN contact_consent.revoke_source = 'phone_changed' THEN 'phone_changed'
             ELSE ?5
           END,
           updated_at = datetime('now')`
      ).bind(rowId, userId, channel, revokedAt, source || 'user');
    }

    const fenceStmt = env.DB.prepare(
      `INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
       VALUES ('opt_out_fence', ?1, ?2, 1, ?3)
       ON CONFLICT(scope, scope_key, bucket_date) DO UPDATE
         SET segments = sms_send_counters.segments + 1,
             updated_at = excluded.updated_at`,
    ).bind(userId, channel, revokedAt);
    return { revokedAt, mainStmt, fenceStmt };
  }

  /** Durably revoke a channel's consent with a unique `revoked_at` state token. */
  async function revokeConsent(env, args) {
    const { revokedAt, mainStmt, fenceStmt } = await prepareRevoke(env, args);
    await mainStmt.run();
    try { await fenceStmt.run(); } catch { /* minimal mock DBs without sms_send_counters */ }
    return revokedAt;
  }
}
