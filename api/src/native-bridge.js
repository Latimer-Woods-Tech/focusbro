/**
 * /native-bridge.js — the web half of the FocusBro native app (mobile/).
 *
 * The app is a Capacitor shell in REMOTE-URL mode: it loads https://focusbro.net
 * itself, so the website IS the app's UI and every web deploy updates it. This
 * script is what lets that website use the phone:
 *
 *   1. Check-in reminders as LOCAL notifications, scheduled on the device for the
 *      exact moment the person chose (high-importance Android channel
 *      "Check-ins"; iOS `timeSensitive`). Source of truth stays the server:
 *      every sync reads GET /api/commitments and REPLACES the device schedule.
 *      Recurring words get their next occurrences pre-scheduled (a week ahead),
 *      so the nudge still arrives if the app is not opened.
 *   2. Background soundscape: when any <audio>/<video> on the page starts
 *      playing, an Android mediaPlayback foreground service (ongoing
 *      notification with a Stop button) keeps the process alive with the screen
 *      off; it stops when playback stops.
 *   3. Keep-awake: if the webview has no Screen Wake Lock API, navigator.wakeLock
 *      is provided by the KeepAwake plugin, so the page's existing
 *      "keep screen awake" code works unchanged.
 *
 * In a normal browser `window.Capacitor` does not exist and this script returns
 * on its first line — the website is unchanged.
 *
 * Shipped as a STRING, never Function.prototype.toString(): the Worker bundler
 * rewrites declarations with its own `__name` helper and reflected source then
 * throws in the browser (learned in production, see guides/scripts.js). Every
 * global is reached through `window` so the tests can run it against a stub.
 */

import {
  checkinActionLabels,
  morningRoutineSavedCopy,
  formatWakeTime,
  formatMorningRoutineStatus,
} from './me.js';

export { formatWakeTime, formatMorningRoutineStatus };

/** Maximum JSON payload size FocusLockChannel.java accepts on focusLockNative. */
export const FOCUS_LOCK_MAX_BYTES = 4096;

/** Maximum routine steps allowed by Routine.java (1..3). */
export const FOCUS_LOCK_MAX_STEPS = 3;

/** Maximum trimmed printable ASCII label length for a manual step in Routine.java. */
export const FOCUS_LOCK_MAX_LABEL = 60;

/** Exhaustive allowlist of operations the web page may send to FocusLockChannel.java. */
export const FOCUS_LOCK_ALLOWED_OPS = Object.freeze(['status', 'setRoutine', 'ticked']);

/** Native-only actions that MUST NEVER be sent from the web page. */
export const FOCUS_LOCK_FORBIDDEN_OPS = Object.freeze(['completeManual', 'skipToday', 'disable']);

const UTF8_ENCODER = new TextEncoder();

function utf8Length(str) {
  return Math.max(str.length, UTF8_ENCODER.encode(str).length);
}

/** True only when window.focusLockNative is injected with a callable postMessage. */
export function hasFocusLockBridge(win) {
  return Boolean(win && win.focusLockNative && typeof win.focusLockNative.postMessage === 'function');
}

/**
 * Match Routine.java manual label rules + 0x20..0x7E printable ASCII bound:
 * every character in raw must be 0x20..0x7E, and trimmed length must be 1..60.
 */
export function isPrintableManualLabel(raw) {
  if (typeof raw !== 'string') return false;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  const trimmed = raw.trim();
  return trimmed.length >= 1 && trimmed.length <= FOCUS_LOCK_MAX_LABEL;
}

/** Parse "HH:MM" (or "H:MM") into { hour: 0..23, minute: 0..59 }, or null. */
export function parseWakeTime(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value == null ? '' : value));
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

/**
 * Validate and normalize an outbound FocusLockChannel message before serialization.
 * Refuses native-only ops (completeManual, skipToday, disable), oversized JSON (>4096 bytes),
 * and any setRoutine shape Routine.of(...) would reject.
 */
export function validateFocusLockPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'invalid-payload' };
  }
  let rawJson;
  try {
    rawJson = JSON.stringify(payload);
  } catch {
    return { ok: false, error: 'invalid-json' };
  }
  if (typeof rawJson !== 'string' || utf8Length(rawJson) > FOCUS_LOCK_MAX_BYTES) {
    return { ok: false, error: 'too-large' };
  }
  const op = payload.op;
  if (typeof op !== 'string' || !FOCUS_LOCK_ALLOWED_OPS.includes(op)) {
    return { ok: false, error: 'forbidden-op' };
  }
  if (op === 'status') {
    const normalized = { op: 'status' };
    return { ok: true, payload: normalized, json: JSON.stringify(normalized) };
  }
  if (op === 'ticked') {
    const normalized = { op: 'ticked' };
    return { ok: true, payload: normalized, json: JSON.stringify(normalized) };
  }
  // op === 'setRoutine'
  const { hour, minute, steps } = payload;
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    return { ok: false, error: 'hour' };
  }
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
    return { ok: false, error: 'minute' };
  }
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > FOCUS_LOCK_MAX_STEPS) {
    return { ok: false, error: 'steps' };
  }
  const normalizedSteps = [];
  let hasTodayList = false;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== 'object') {
      return { ok: false, error: 'step' };
    }
    if (step.kind === 'today-list') {
      if (hasTodayList) return { ok: false, error: 'today-list-twice' };
      if (step.label !== undefined && step.label !== '') {
        return { ok: false, error: 'today-list-label' };
      }
      hasTodayList = true;
      normalizedSteps.push({ kind: 'today-list', label: '' });
    } else if (step.kind === 'manual') {
      if (!isPrintableManualLabel(step.label)) {
        return { ok: false, error: 'manual-label' };
      }
      normalizedSteps.push({ kind: 'manual', label: step.label.trim() });
    } else {
      return { ok: false, error: 'step-kind' };
    }
  }
  const normalized = { op: 'setRoutine', hour, minute, steps: normalizedSteps };
  const json = JSON.stringify(normalized);
  if (utf8Length(json) > FOCUS_LOCK_MAX_BYTES) {
    return { ok: false, error: 'too-large' };
  }
  return { ok: true, payload: normalized, json };
}

function pushFocusLockOp(win, entry) {
  if (!win) return;
  if (!Array.isArray(win.__focusLockOps)) win.__focusLockOps = [];
  win.__focusLockOps.push(typeof entry === 'string' ? { op: entry, spec: null } : entry);
}

function shiftFocusLockOp(win) {
  if (!win || !Array.isArray(win.__focusLockOps) || win.__focusLockOps.length === 0) return null;
  const item = win.__focusLockOps.shift();
  return typeof item === 'string' ? { op: item, spec: null } : item;
}

function hasPendingSetRoutine(win) {
  if (!win || !Array.isArray(win.__focusLockOps)) return false;
  return win.__focusLockOps.some((item) => item === 'setRoutine' || (item && item.op === 'setRoutine'));
}

/** Validate and send one JSON message over window.focusLockNative.postMessage. */
export function postFocusLockMessage(win, payload) {
  if (!hasFocusLockBridge(win)) {
    return { ok: false, error: 'unavailable' };
  }
  const checked = validateFocusLockPayload(payload);
  if (!checked.ok) return checked;
  const spec = checked.payload.op === 'setRoutine'
    ? {
      hour: checked.payload.hour,
      minute: checked.payload.minute,
      kinds: checked.payload.steps.map((s) => s.kind),
      manualLabels: checked.payload.steps.filter((s) => s.kind === 'manual').map((s) => s.label),
    }
    : null;
  pushFocusLockOp(win, { op: checked.payload.op, spec });
  try {
    win.focusLockNative.postMessage(checked.json);
    return checked;
  } catch {
    if (Array.isArray(win.__focusLockOps) && win.__focusLockOps.length) win.__focusLockOps.pop();
    return { ok: false, error: 'post-failed' };
  }
}

/**
 * Emit dateless { op: "ticked" } when >= 1 non-empty commitment title was saved (HTTP ok)
 * while window.focusLockNative is available.
 */
export function emitTodayListTickIfSaved(win, titles, responseOk) {
  const list = Array.isArray(titles) ? titles : [titles];
  const nonEmpty = list
    .map((s) => (typeof s === 'string' ? s.trim() : ''))
    .filter(Boolean);
  if (!responseOk || nonEmpty.length < 1 || !hasFocusLockBridge(win)) {
    return { ticked: false, count: nonEmpty.length };
  }
  const res = postFocusLockMessage(win, { op: 'ticked' });
  return { ticked: res.ok, count: nonEmpty.length };
}

/**
 * Mount the native-only Morning routine card on /me/.
 * When window.focusLockNative is absent, keeps the card hidden and makes zero bridge calls.
 */
export function mountMorningRoutineCard(win) {
  const doc = win && win.document;
  const byId = (id) => (doc && typeof doc.getElementById === 'function' ? doc.getElementById(id) : null);
  const card = byId('morningRoutineCard');
  const show = (node) => { if (node && node.classList) node.classList.remove('hidden'); };
  const hide = (node) => { if (node && node.classList) node.classList.add('hidden'); };

  if (!hasFocusLockBridge(win) || !card) {
    if (card) {
      card.hidden = true;
      if (typeof card.setAttribute === 'function') card.setAttribute('hidden', '');
      hide(card);
    }
    return { active: false };
  }

  card.hidden = false;
  if (typeof card.removeAttribute === 'function') card.removeAttribute('hidden');
  show(card);

  const statusEl = byId('mrStatus');
  const timeEl = byId('mrTime');
  const todayEl = byId('mrTodayList');
  const m1El = byId('mrManual1');
  const m2El = byId('mrManual2');
  const formEl = byId('mrForm');
  const msgEl = byId('mrMsg');
  const errEl = byId('mrErr');

  let unhydratedManualCount = 0;
  let confirmedReplaceForCount = -1;
  let lastEvent = null;

  try {
    if (win && win.localStorage && typeof win.localStorage.removeItem === 'function') {
      win.localStorage.removeItem('fb_mr_manual_labels');
    }
  } catch { /* storage unavailable */ }

  const matchesPendingSave = (msg, spec) => {
    if (!msg || !spec || msg.on !== true) return false;
    if (msg.hour !== spec.hour || msg.minute !== spec.minute) return false;
    if (!Array.isArray(msg.steps) || msg.steps.length !== spec.kinds.length) return false;
    return spec.kinds.every((kind, i) => msg.steps[i] && msg.steps[i].kind === kind);
  };

  const onMessage = (ev) => {
    if (ev && typeof ev === 'object') {
      if (lastEvent === ev) return;
      lastEvent = ev;
    }
    const raw = ev && ev.data;
    let msg;
    try {
      msg = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    const replyEntry = shiftFocusLockOp(win);
    const replyOp = replyEntry && replyEntry.op;
    const replySpec = replyEntry && replyEntry.spec;
    const stillSaving = hasPendingSetRoutine(win);
    if (msg.error) {
      if (!stillSaving && (replyOp === 'setRoutine' || !replyOp)) {
        hide(msgEl);
        if (errEl) {
          errEl.textContent = 'Could not update your morning routine right now — try again.';
          show(errEl);
        }
      }
      return;
    }
    if (statusEl) statusEl.textContent = formatMorningRoutineStatus(msg);
    if (!stillSaving) {
      if (!msg.on) {
        unhydratedManualCount = 0;
        confirmedReplaceForCount = -1;
      }
      if (
        timeEl &&
        Number.isInteger(msg.hour) &&
        Number.isInteger(msg.minute) &&
        msg.hour >= 0 &&
        msg.hour <= 23 &&
        msg.minute >= 0 &&
        msg.minute <= 59
      ) {
        timeEl.value = formatWakeTime(msg.hour, msg.minute);
      }
      if (Array.isArray(msg.steps)) {
        if (todayEl) {
          todayEl.checked = msg.steps.some((s) => s && s.kind === 'today-list');
        }
        const nativeManualCount = msg.steps.filter((s) => s && s.kind === 'manual').length;
        if (nativeManualCount === 0) {
          unhydratedManualCount = 0;
          confirmedReplaceForCount = -1;
        } else {
          const existingManual = [m1El, m2El].filter((el) => el && isPrintableManualLabel(el.value)).length;
          if (existingManual >= nativeManualCount) {
            unhydratedManualCount = 0;
            confirmedReplaceForCount = -1;
          } else {
            unhydratedManualCount = nativeManualCount;
            confirmedReplaceForCount = -1;
          }
        }
      }
    }
    if (replyOp === 'setRoutine' && !stillSaving) {
      if (matchesPendingSave(msg, replySpec)) {
        unhydratedManualCount = 0;
        confirmedReplaceForCount = -1;
        hide(errEl);
        if (msgEl) {
          msgEl.textContent = morningRoutineSavedCopy();
          show(msgEl);
        }
      } else {
        hide(msgEl);
        if (errEl) {
          errEl.textContent = 'Could not update your morning routine right now — try again.';
          show(errEl);
        }
      }
    }
  };

  const bridge = win.focusLockNative;
  if (typeof bridge.addEventListener === 'function') {
    bridge.addEventListener('message', onMessage);
  }
  bridge.onmessage = onMessage;

  if (formEl && typeof formEl.addEventListener === 'function') {
    formEl.addEventListener('submit', (ev) => {
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      hide(msgEl);
      hide(errEl);
      const parsed = parseWakeTime(timeEl ? timeEl.value : '');
      if (!parsed) {
        if (errEl) {
          errEl.textContent = 'Pick a wake-up time between 00:00 and 23:59.';
          show(errEl);
        }
        return;
      }
      const steps = [];
      const manualLabels = [];
      if (todayEl && todayEl.checked) {
        steps.push({ kind: 'today-list', label: '' });
      }
      for (const input of [m1El, m2El]) {
        const raw = input && typeof input.value === 'string' ? input.value : '';
        if (/^ *$/.test(raw)) continue;
        if (!isPrintableManualLabel(raw)) {
          if (errEl) {
            errEl.textContent = 'Keep each custom step between 1 and 60 printable characters.';
            show(errEl);
          }
          return;
        }
        const trimmed = raw.trim();
        steps.push({ kind: 'manual', label: trimmed });
        manualLabels.push(trimmed);
      }
      if (steps.length < 1 || steps.length > FOCUS_LOCK_MAX_STEPS) {
        if (errEl) {
          errEl.textContent = 'Pick 1 to 3 steps for your morning routine.';
          show(errEl);
        }
        return;
      }
      if (unhydratedManualCount > 0 && manualLabels.length < unhydratedManualCount && confirmedReplaceForCount !== manualLabels.length) {
        confirmedReplaceForCount = manualLabels.length;
        if (errEl) {
          errEl.textContent = 'Your routine on this phone has custom steps not shown above — re-enter them, or save again to replace them.';
          show(errEl);
        }
        return;
      }
      confirmedReplaceForCount = -1;
      const res = postFocusLockMessage(win, {
        op: 'setRoutine',
        hour: parsed.hour,
        minute: parsed.minute,
        steps,
      });
      if (!res.ok) {
        if (errEl) {
          errEl.textContent = 'Could not update your morning routine right now — try again.';
          show(errEl);
        }
      }
    });
  }

  postFocusLockMessage(win, { op: 'status' });
  return { active: true };
}

/** Notification id of the soundscape foreground service (outside the check-in id range). */
export const SOUNDSCAPE_NOTIFICATION_ID = 7001;

/** How many future occurrences of a recurring word are pre-scheduled on the device. */
export const RECURRING_LOOKAHEAD = 7;

/** iOS keeps at most 64 pending local notifications per app; stay under it. */
export const MAX_SCHEDULED = 60;

// The two answers on the notification — the same two the /me/ card leads with,
// in the same words (parity with the web push, #386). One source for the labels.
const LABELS = checkinActionLabels();

export const NATIVE_BRIDGE_SCRIPT = `(function () {
  'use strict';
  var w = window;
  var C = w.Capacitor;
  if (!C || typeof C.isNativePlatform !== 'function' || !C.isNativePlatform()) return;
  if (w.FocusBroNative) return;

  var d = w.document;
  var P = C.Plugins || {};
  var platform = typeof C.getPlatform === 'function' ? C.getPlatform() : 'native';
  var LN = P.LocalNotifications, PN = P.PushNotifications, FS = P.ForegroundService, KA = P.KeepAwake, AppP = P.App;
  var currentPushToken = null, lastRegisteredToken = null, origFetch = typeof w.fetch === 'function' ? w.fetch : null;
  var CHANNEL_ID = 'checkins';
  var ACTION_TYPE = 'checkin';
  var SOUND_CHANNEL_ID = 'soundscape';
  var SOUND_ID = ${SOUNDSCAPE_NOTIFICATION_ID};
  var LOOKAHEAD = ${RECURRING_LOOKAHEAD};
  var MAX = ${MAX_SCHEDULED};
  var EXACT_ASKED_KEY = 'focusbro_native_exact_asked';
  var PAUSE_GRACE_MS = 20 * 60 * 1000;

  try { d.documentElement.setAttribute('data-native-app', platform); } catch (e) {}

  function lsGet(k) { try { return w.localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { w.localStorage.setItem(k, v); } catch (e) {} }
  function warn(msg, e) { try { w.console.warn('[native] ' + msg, e && e.message ? e.message : e); } catch (x) {} }

  // ── Check-in schedule (pure) ───────────────────────────────────────────────
  // Positive 31-bit id from a string; never collides with the soundscape id.
  function hashId(s) {
    var h = 0;
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    h = h & 0x7fffffff;
    if (h === 0 || h === SOUND_ID) h = h + 1;
    return h;
  }

  function parseHM(v) {
    var m = /^(\\d{1,2}):(\\d{2})$/.exec(String(v || ''));
    if (!m) return null;
    var hh = +m[1], mm = +m[2];
    if (hh > 23 || mm > 59) return null;
    return { h: hh, m: mm };
  }

  function clip(s, n) { s = String(s == null ? '' : s).trim(); return s.length > n ? s.slice(0, n - 1) + '\\u2026' : s; }

  // FBQ-02: each notification carries the occurrence it was scheduled for, so
  // its answer resolves THAT row, never a later day's. The server's next row is
  // bound by its id (checkinId); a later day pre-scheduled here has no row yet,
  // so it is bound by its own instant (occurrenceAt, matched to that local day).
  function notification(c, atMs, slot, checkinId) {
    var isDistress = Boolean(c && c.distress_support);
    var title = isDistress ? 'Your check-in is ready.' : (clip(c.title, 60) || 'Your check-in');
    var body = isDistress ? 'Tap to check in.' : 'This is the moment you picked. Tap to tell me how it went.';
    var extra = { fb: 'checkin', commitmentId: String(c.id), url: '/me/?word=' + encodeURIComponent(String(c.id)), occurrenceAt: new Date(atMs).toISOString() };
    if (checkinId) extra.checkinId = String(checkinId);
    return {
      id: hashId(String(c.id) + ':' + slot),
      title: title,
      body: body,
      channelId: CHANNEL_ID,
      smallIcon: 'ic_stat_focusbro',
      iconColor: '#14b8a6',
      interruptionLevel: 'timeSensitive',
      autoCancel: true,
      actionTypeId: ACTION_TYPE,
      schedule: { at: new Date(atMs), allowWhileIdle: true },
      // A tap lands on THIS word, never the toolkit (the web push does the same).
      extra: extra
    };
  }

  // commitments: rows from GET /api/commitments. Returns notification specs,
  // soonest first, capped at MAX. Only ACTIVE words with a FUTURE check-in are
  // scheduled — an already-past check-in is the page's "still here" door, never
  // a late buzz.
  function plan(commitments, nowMs, deviceTz) {
    var out = [];
    (commitments || []).forEach(function (c) {
      if (!c || c.status !== 'active' || !c.id) return;
      var next = c.next_checkin ? Date.parse(c.next_checkin) : NaN;
      if (isFinite(next) && next > nowMs) out.push(notification(c, next, 'next', c.next_checkin_id));
      var rec = c.recurrence;
      var hm = parseHM(c.local_time);
      // Pre-schedule the following occurrences of a recurring word, in local
      // wall-clock time (DST-correct via Date). Only when the word's timezone is
      // the phone's — otherwise the server's next_checkin is the only truth.
      if ((rec === 'daily' || rec === 'weekdays') && hm && (!c.timezone || c.timezone === deviceTz)) {
        // From the day AFTER the pending check-in (that one is scheduled above),
        // or from TODAY when there is no future pending one.
        var hasNext = isFinite(next) && next > nowMs;
        var base = new Date(hasNext ? next : nowMs);
        var added = 0;
        for (var i = hasNext ? 1 : 0; i <= LOOKAHEAD * 2 && added < LOOKAHEAD; i++) {
          var t = new Date(base.getFullYear(), base.getMonth(), base.getDate() + i, hm.h, hm.m, 0, 0);
          var dow = t.getDay();
          if (rec === 'weekdays' && (dow === 0 || dow === 6)) continue;
          if (t.getTime() <= nowMs) continue;
          out.push(notification(c, t.getTime(), 'r' + t.getFullYear() + '-' + (t.getMonth() + 1) + '-' + t.getDate()));
          added++;
        }
      }
    });
    out.sort(function (a, b) { return a.schedule.at.getTime() - b.schedule.at.getTime(); });
    var seen = {};
    return out.filter(function (n) { if (seen[n.id]) return false; seen[n.id] = 1; return true; }).slice(0, MAX);
  }

  // ── Check-in schedule (device) ─────────────────────────────────────────────
  var channelReady = null;
  function ensureChannel() {
    if (!LN || platform !== 'android' || typeof LN.createChannel !== 'function') return Promise.resolve();
    if (!channelReady) {
      channelReady = LN.createChannel({
        id: CHANNEL_ID, name: 'Check-ins',
        description: 'The nudge at the moment you said',
        importance: 5, visibility: 1, vibration: true, lights: true, lightColor: '#14b8a6'
      }).catch(function (e) { channelReady = null; warn('channel', e); });
    }
    return channelReady;
  }

  function cancelOurs() {
    if (!LN) return Promise.resolve();
    return LN.getPending().then(function (res) {
      var ours = ((res && res.notifications) || []).filter(function (n) {
        // Older Android builds of the plugin drop extra on pending reads; every
        // local notification this app schedules is a check-in, so no extra = ours.
        return !n.extra || n.extra.fb === 'checkin';
      }).map(function (n) { return { id: n.id }; });
      return ours.length ? LN.cancel({ notifications: ours }) : null;
    });
  }

  function ensurePermission() {
    return LN.checkPermissions().then(function (s) {
      if (s && s.display === 'granted') return true;
      if (s && s.display === 'denied') return false;
      return LN.requestPermissions().then(function (r) { return !!(r && r.display === 'granted'); });
    });
  }

  // Exact alarms (Android 12+): without one a check-in can land minutes late
  // inside a doze window. The plugin opens the "Alarms & reminders" screen when
  // asked to schedule an exact alarm it may not use — so ask ONCE, with a
  // reason, and after that schedule inexact rather than bounce the person into
  // Settings on every launch.
  function exactMode() {
    if (platform !== 'android' || typeof LN.checkExactNotificationSetting !== 'function') return Promise.resolve(true);
    return LN.checkExactNotificationSetting().then(function (s) {
      if (s && s.exact_alarm === 'granted') return true;
      if (lsGet(EXACT_ASKED_KEY)) return false;
      lsSet(EXACT_ASKED_KEY, '1');
      var ok = false;
      try { ok = w.confirm('To reach you at the exact minute you chose, FocusBro needs "Alarms & reminders". Turn it on in the next screen?'); } catch (e) { ok = false; }
      return ok;
    }).catch(function () { return false; });
  }

  var syncing = false, again = false;
  function sync() {
    syncPushRegistration();
    if (!LN) return Promise.resolve({ skipped: 'no-plugin' });
    if (syncing) { again = true; return Promise.resolve({ skipped: 'in-flight' }); }
    syncing = true;
    var headers = { Accept: 'application/json' };
    var legacy = lsGet('focusbro_token');
    if (legacy) headers.Authorization = 'Bearer ' + legacy;
    var tz = '';
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) {}
    return w.fetch('/api/commitments', { credentials: 'same-origin', cache: 'no-store', headers: headers })
      .then(function (r) {
        // Signed out: nothing of theirs should still buzz on this phone.
        if (r.status === 401) { currentPushToken = null; lastRegisteredToken = null; lastAttemptedPushToken = null; rotatedPriorPending = 0; pushRevokeEpoch += 1; clearPendingRegister({ ok: false, skipped: 'revoked' }); lsDel(PUSH_REG_KEY); return cancelOurs().then(function () { return { cleared: true }; }); }
        if (!r.ok) return { skipped: 'http-' + r.status };
        return r.json().then(function (data) {
          var list = plan((data && data.commitments) || [], Date.now(), tz);
          if (!list.length) return cancelOurs().then(function () { return { scheduled: 0 }; });
          return ensurePermission().then(function (granted) {
            if (!granted) return { skipped: 'permission' };
            return ensureChannel().then(exactMode).then(function (exact) {
              list.forEach(function (n) { n.isExactNotification = exact; });
              return cancelOurs().then(function () { return LN.schedule({ notifications: list }); })
                .then(function () { return { scheduled: list.length, exact: exact }; });
            });
          });
        });
      })
      .catch(function (e) { warn('sync', e); return { skipped: 'error' }; })
      .then(function (res) {
        syncing = false;
        if (again) { again = false; later(); }
        return res;
      });
  }

  var timer = null;
  function later() { if (timer) w.clearTimeout(timer); timer = w.setTimeout(function () { timer = null; sync(); }, 400); }

  // ── Cross-device FCM device token consumer (/api/push/device) ──────────────
  // mobile/package.json intentionally omits @capacitor/push-notifications and iOS
  // aps-environment in Phase 1 Mechanism A per docs/MOBILE_APP.md (zero permission creep).
  var PUSH_REG_KEY = 'fb_push_reg', unregistering = null, registerInFlight = null, registerAbortController = null, pushRevokeEpoch = 0, rotatedPriorPending = 0, lastAttemptedPushToken = null;
  var inFlightRegister = null, activeRegisterToken = null, activeRegisterPromise = null, pendingRegisterToken = null, pendingRegisterPromise = null, pendingRegisterResolve = null;
  function clearPendingRegister(res) {
    pendingRegisterToken = null;
    if (pendingRegisterResolve) {
      var resolve = pendingRegisterResolve;
      pendingRegisterResolve = null;
      pendingRegisterPromise = null;
      resolve(res || { ok: false, skipped: 'revoked' });
    }
  }
  function lsDel(k) {
    try {
      if (w.localStorage && typeof w.localStorage.removeItem === 'function') w.localStorage.removeItem(k);
      else if (w.localStorage && w.localStorage.s) delete w.localStorage.s[k];
    } catch (e) {}
  }
  function getPushRegFlag() { return lsGet(PUSH_REG_KEY) === '1'; }
  function setPushRegFlag(on) { if (on) lsSet(PUSH_REG_KEY, '1'); else lsDel(PUSH_REG_KEY); }
  function makeAbortController() {
    if (typeof w.AbortController === 'function') return new w.AbortController();
    if (typeof AbortController === 'function') return new AbortController();
    return null;
  }
  function pushTimeoutMs() {
    return Number(w.__FOCUSBRO_PUSH_TIMEOUT_MS) > 0 ? Number(w.__FOCUSBRO_PUSH_TIMEOUT_MS) : 5000;
  }
  function isMobilePushPlatform() { return platform === 'android' || platform === 'ios'; }
  function validPushToken(raw) {
    if (typeof raw !== 'string') return null;
    var t = raw.trim();
    if (t.length < 20 || t.length > 4096 || /[\\s\\u0000-\\u001f\\u007f-\\u009f]/.test(t)) return null;
    return t;
  }
  function pushHeaders() {
    var h = { 'Content-Type': 'application/json', Accept: 'application/json' };
    var legacy = lsGet('focusbro_token');
    if (legacy) h.Authorization = 'Bearer ' + legacy;
    return h;
  }
  function unregisterPriorPushToken(priorTok) {
    if (!priorTok || !isMobilePushPlatform() || !origFetch) return Promise.resolve(false);
    rotatedPriorPending += 1;
    var ctl = makeAbortController();
    var timerId = null;
    var reqOpts = {
      method: 'DELETE', credentials: 'same-origin', headers: pushHeaders(),
      body: JSON.stringify({ token: priorTok })
    };
    if (ctl) reqOpts.signal = ctl.signal;
    var timeoutPromise = new Promise(function (resolve) {
      timerId = setTimeout(function () {
        if (ctl) { try { ctl.abort(); } catch (e) {} }
        resolve({ _timedOut: true });
      }, pushTimeoutMs());
    });
    var fetchPromise = origFetch.call(w, '/api/push/device', reqOpts).then(
      function (r) { return r; },
      function () { return null; }
    );
    return Promise.race([fetchPromise, timeoutPromise]).then(function (r) {
      clearTimeout(timerId);
      if (r && !r._timedOut && (r.ok || r.status === 401)) {
        if (rotatedPriorPending > 0) rotatedPriorPending -= 1;
        return true;
      }
      return false;
    });
  }
  function executeRegisterPushDevice(tok) {
    var myEpoch = pushRevokeEpoch;
    return PN.checkPermissions().then(function (perm) {
      if (!perm || perm.receive !== 'granted') {
        var hadRegistered = Boolean(lastRegisteredToken || getPushRegFlag() || registerInFlight);
        currentPushToken = null;
        clearPendingRegister({ ok: false, skipped: 'permission' });
        if (hadRegistered) return unregisterPushDevice().then(function () { return { ok: false, skipped: 'permission' }; });
        return { ok: false, skipped: 'permission' };
      }
      if (myEpoch !== pushRevokeEpoch) {
        if (!pendingRegisterToken && currentPushToken === tok) currentPushToken = null;
        return { ok: false, skipped: 'revoked' };
      }
      var hadPriorReg = Boolean(lastRegisteredToken || getPushRegFlag());
      var priorTok = null;
      if (lastRegisteredToken && lastRegisteredToken !== tok) {
        priorTok = lastRegisteredToken;
      } else if (lastAttemptedPushToken && lastAttemptedPushToken !== tok && (registerInFlight || getPushRegFlag())) {
        priorTok = lastAttemptedPushToken;
      }
      if (!pendingRegisterToken) currentPushToken = tok;
      lastAttemptedPushToken = tok;
      setPushRegFlag(true);
      var ctl = makeAbortController();
      registerAbortController = ctl;
      var postOpts = {
        method: 'POST', credentials: 'same-origin', headers: pushHeaders(),
        body: JSON.stringify({ platform: platform, token: tok })
      };
      if (ctl) postOpts.signal = ctl.signal;
      var thisPost;
      thisPost = origFetch.call(w, '/api/push/device', postOpts).then(function (r) {
        if (registerInFlight === thisPost) { registerInFlight = null; registerAbortController = null; }
        if (myEpoch !== pushRevokeEpoch) return { ok: false, skipped: 'revoked' };
        if (r && r.status === 401) {
          lastRegisteredToken = null;
          if (lastAttemptedPushToken === tok) lastAttemptedPushToken = null;
          if (currentPushToken === tok) currentPushToken = null;
          rotatedPriorPending = 0;
          setPushRegFlag(false);
          return { ok: false, status: 401 };
        }
        if (r && r.status === 400) {
          if (lastAttemptedPushToken === tok) lastAttemptedPushToken = lastRegisteredToken;
          if (currentPushToken === tok) currentPushToken = lastRegisteredToken;
          if (!hadPriorReg) setPushRegFlag(false);
          return { ok: false, status: 400 };
        }
        if (r && r.ok) {
          lastRegisteredToken = tok;
          setPushRegFlag(true);
          if (priorTok && priorTok !== tok) unregisterPriorPushToken(priorTok);
          return { ok: true, platform: platform };
        }
        return { ok: false, status: r ? r.status : 0 };
      }, function () {
        if (registerInFlight === thisPost) { registerInFlight = null; registerAbortController = null; }
        return { ok: false, skipped: 'error' };
      });
      registerInFlight = thisPost;
      return thisPost;
    }, function () {
      if (!pendingRegisterToken && currentPushToken === tok) currentPushToken = null;
      return { ok: false, skipped: 'permission-error' };
    });
  }
  function drainPendingRegister() {
    if (!pendingRegisterToken) {
      inFlightRegister = null;
      activeRegisterToken = null;
      activeRegisterPromise = null;
      return Promise.resolve();
    }
    var nextTok = pendingRegisterToken;
    var nextResolve = pendingRegisterResolve;
    pendingRegisterToken = null;
    pendingRegisterResolve = null;
    pendingRegisterPromise = null;
    activeRegisterToken = nextTok;
    var nextPromise = executeRegisterPushDevice(nextTok);
    activeRegisterPromise = nextPromise;
    return nextPromise.then(function (res) {
      if (nextResolve) nextResolve(res);
      return drainPendingRegister();
    });
  }
  function registerPushDevice(rawToken) {
    if (!isMobilePushPlatform() || !origFetch || !PN || typeof PN.checkPermissions !== 'function') {
      currentPushToken = null;
      return Promise.resolve({ ok: false, skipped: 'unavailable' });
    }
    var tok = validPushToken(rawToken);
    if (!tok) return Promise.resolve({ ok: false, skipped: 'invalid' });
    currentPushToken = tok;
    if (inFlightRegister) {
      if (!pendingRegisterToken && activeRegisterToken === tok && activeRegisterPromise) {
        return activeRegisterPromise;
      }
      pendingRegisterToken = tok;
      if (!pendingRegisterPromise) {
        pendingRegisterPromise = new Promise(function (resolve) {
          pendingRegisterResolve = resolve;
        });
      }
      return pendingRegisterPromise;
    }
    activeRegisterToken = tok;
    var firstPromise = executeRegisterPushDevice(tok);
    activeRegisterPromise = firstPromise;
    inFlightRegister = firstPromise.then(function () {
      return drainPendingRegister();
    });
    return firstPromise;
  }
  function unregisterPushDevice() {
    if (unregistering) return unregistering;
    pushRevokeEpoch += 1;
    clearPendingRegister({ ok: false, skipped: 'revoked' });
    var inFlightPost = registerInFlight;
    var inFlightCtl = registerAbortController;
    var wasInFlight = Boolean(inFlightRegister || registerAbortController);
    var priorTok = lastRegisteredToken;
    var tok = currentPushToken || lastRegisteredToken;
    currentPushToken = null;
    if (!isMobilePushPlatform() || !origFetch) {
      lastRegisteredToken = null;
      setPushRegFlag(false);
      return Promise.resolve({ ok: false, skipped: 'unavailable' });
    }
    var timeoutMs = pushTimeoutMs();
    var postSettled = true;
    var waitPost = Promise.resolve();
    if (inFlightPost) {
      setPushRegFlag(true);
      if (inFlightCtl) { try { inFlightCtl.abort(); } catch (e) {} }
      waitPost = new Promise(function (resolve) {
        var waitTimer = setTimeout(function () {
          postSettled = false;
          resolve();
        }, timeoutMs);
        inFlightPost.then(function () {
          clearTimeout(waitTimer);
          resolve();
        }, function () {
          clearTimeout(waitTimer);
          resolve();
        });
      });
    }
    unregistering = waitPost.then(function () {
      if (!postSettled) {
        unregistering = null;
        setPushRegFlag(true);
        if (tok && !lastRegisteredToken) lastRegisteredToken = tok;
        return { ok: false, skipped: 'post-timeout' };
      }
      var ctl = makeAbortController();
      var timerId = null;
      var sendSessionWide = Boolean(
        wasInFlight ||
        (priorTok && tok && priorTok !== tok) ||
        rotatedPriorPending > 0
      );
      var reqOpts = {
        method: 'DELETE', credentials: 'same-origin', headers: pushHeaders(),
        body: JSON.stringify((tok && !sendSessionWide) ? { token: tok } : {})
      };
      if (ctl) reqOpts.signal = ctl.signal;
      var timeoutPromise = new Promise(function (resolve) {
        timerId = setTimeout(function () {
          if (ctl) { try { ctl.abort(); } catch (e) {} }
          resolve({ _timedOut: true });
        }, timeoutMs);
      });
      var fetchPromise = origFetch.call(w, '/api/push/device', reqOpts).then(
        function (r) { return r; },
        function () { return null; }
      );
      return Promise.race([fetchPromise, timeoutPromise]).then(function (r) {
        clearTimeout(timerId);
        unregistering = null;
        if (r && !r._timedOut && (r.ok || r.status === 401)) {
          if (lastRegisteredToken === tok || sendSessionWide) lastRegisteredToken = null;
          if (lastAttemptedPushToken === tok || sendSessionWide) lastAttemptedPushToken = null;
          rotatedPriorPending = 0;
          setPushRegFlag(false);
          return { ok: true };
        }
        if (tok && !lastRegisteredToken) lastRegisteredToken = tok;
        return { ok: false, status: (r && r.status) || 0 };
      });
    });
    return unregistering;
  }
  function syncPushRegistration() {
    if (!PN || !isMobilePushPlatform() || typeof PN.checkPermissions !== 'function') return Promise.resolve();
    return PN.checkPermissions().then(function (perm) {
      if (!perm || perm.receive !== 'granted') {
        if (currentPushToken || lastRegisteredToken || getPushRegFlag()) return unregisterPushDevice();
        return;
      }
      var targetTok = pendingRegisterToken || currentPushToken;
      if (inFlightRegister && pendingRegisterToken) {
        return pendingRegisterPromise || inFlightRegister;
      }
      if (targetTok && targetTok !== lastRegisteredToken) {
        return registerPushDevice(targetTok);
      }
      if (!targetTok && typeof PN.register === 'function') {
        return PN.register();
      }
    }, function () {});
  }
  function clearDeviceState() {
    if (currentPushToken || lastRegisteredToken || getPushRegFlag()) {
      unregisterPushDevice();
    }
    lsDel(PUSH_REG_KEY);
    return cancelOurs();
  }
  function onPushTokenEvent(ev) {
    var detail = ev && ev.detail;
    var tok = typeof detail === 'string' ? detail : (detail && detail.token);
    if (tok) registerPushDevice(tok);
  }
  if (typeof w.addEventListener === 'function') w.addEventListener('focusbro:push-token', onPushTokenEvent);
  if (d && typeof d.addEventListener === 'function') d.addEventListener('focusbro:push-token', onPushTokenEvent);
  if (PN && isMobilePushPlatform()) {
    if (typeof PN.addListener === 'function') {
      PN.addListener('registration', function (ev) { var t = ev && (ev.value || ev.token); if (t) registerPushDevice(t); });
      PN.addListener('registrationError', function (e) { warn('push registration', e); });
    }
    // Never request push permission automatically at startup (preserves Mechanism A zero-permission boot);
    // syncPushRegistration checks existing OS permission and unregisters on cold reopen if permission was revoked.
    syncPushRegistration();
  }

  // Re-sync after the page changes a commitment (create / check in / snooze /
  // pause / edit …) and unregister mobile push before /auth/logout clears session.
  if (origFetch) {
    w.fetch = function (input, init) {
      var args = arguments;
      var url = '';
      var method = 'GET';
      try {
        url = typeof input === 'string' ? input : (input && input.url) || '';
        method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      } catch (e) {}
      if (method === 'POST' && /\\/auth\\/logout(?:-all)?(\\/|$|\\?)/.test(url)) {
        currentPushToken = null;
        lastRegisteredToken = null;
        lastAttemptedPushToken = null;
        rotatedPriorPending = 0;
        pushRevokeEpoch += 1;
        clearPendingRegister({ ok: false, skipped: 'revoked' });
        lsDel(PUSH_REG_KEY);
      }
      var p = origFetch.apply(w, args);
      if (method !== 'GET' && /\\/api\\/commitments(\\/|$|\\?)/.test(url)) {
        p.then(function () { later(); }, function () {});
      }
      return p;
    };
  }

  // Tapping a check-in opens the page where it is answered. Same-origin only:
  // resolve and compare the ORIGIN (a prefix test misses '/\\\\evil' spellings).
  function openSafe(url) {
    try {
      var u = new w.URL(String(url || '/me/'), w.location.origin);
      if (u.origin !== w.location.origin) return;
      w.location.assign(u.pathname + u.search + u.hash);
    } catch (e) {}
  }
  // The buttons on the check-in notification. Registered once per boot; an
  // older plugin without registerActionTypes simply shows a plain notification.
  if (LN && typeof LN.registerActionTypes === 'function') {
    LN.registerActionTypes({ types: [{ id: ACTION_TYPE, actions: [
      { id: 'kept', title: ${JSON.stringify(LABELS.kept)} },
      { id: 'not-yet', title: ${JSON.stringify(LABELS.missed)} }
    ] }] }).catch(function (e) { warn('action types', e); });
  }
  if (LN && typeof LN.addListener === 'function') {
    LN.addListener('localNotificationActionPerformed', function (ev) {
      var n = ev && ev.notification;
      if (!n || !n.extra || n.extra.fb !== 'checkin') return;
      var url = n.extra.url || '/me/';
      var id = n.extra.commitmentId;
      if (ev.actionId === 'kept' && id) {
        // "I did it" on the notification itself: the webview holds the session,
        // so the in-app route answers it — same path, same ledger, same copy as
        // the card's button — and the fetch wrapper above re-plans the schedule.
        // If it cannot be answered here (offline, signed out), or the server
        // wrote nothing (recorded:false — FBQ-01), land on the word.
        // The occurrence rides along (FBQ-02); a notification scheduled by an
        // older script carries neither and keeps the soonest-due behaviour.
        var answer = { outcome: 'kept' };
        if (n.extra.checkinId) answer.checkin_id = n.extra.checkinId;
        if (n.extra.occurrenceAt) answer.occurrence_at = n.extra.occurrenceAt;
        w.fetch('/api/commitments/' + encodeURIComponent(id) + '/checkin', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(answer)
        }).then(function (r) {
          if (!r || !r.ok) return openSafe(url);
          return r.json().then(function (j) {
            if (j && j.recorded === false) { openSafe(url); return; }
            var keptTotal = j && j.streak && typeof j.streak.total_kept === 'number' ? j.streak.total_kept : 1;
            if (w.FocusBroNative && typeof w.FocusBroNative.onWordKept === 'function') w.FocusBroNative.onWordKept(keptTotal);
          }, function (e) { warn('checkin answer', e); });
        }, function () { openSafe(url); });
        return;
      }
      if (ev.actionId === 'not-yet') {
        // The person's answer, honored on /me/ exactly as the card's own "Not yet".
        openSafe(url + (url.indexOf('?') >= 0 ? '&' : '?') + 'answer=not-yet');
        return;
      }
      openSafe(url);
    });
  }

  // ── Background soundscape (Android foreground service) ─────────────────────
  var fgsOn = false, stopTimer = null, soundChannel = null;
  function mediaPlaying() {
    var els = d.querySelectorAll('audio, video');
    for (var i = 0; i < els.length; i++) { if (!els[i].paused && !els[i].ended) return true; }
    return false;
  }
  function fgsOptions(body) {
    return {
      id: SOUND_ID, title: 'Soundscape', body: body,
      smallIcon: 'ic_stat_focusbro', silent: true,
      notificationChannelId: SOUND_CHANNEL_ID,
      serviceType: 2, // ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
      buttons: [{ id: 1, title: 'Stop' }]
    };
  }
  function ensureSoundChannel() {
    if (!soundChannel) {
      soundChannel = FS.createNotificationChannel({
        id: SOUND_CHANNEL_ID, name: 'Soundscape',
        description: 'Shows while your soundscape plays with the screen off', importance: 2
      }).catch(function (e) { soundChannel = null; warn('sound channel', e); });
    }
    return soundChannel;
  }
  function fgsStart() {
    if (stopTimer) { w.clearTimeout(stopTimer); stopTimer = null; }
    var opts = fgsOptions('Playing — keeps going with the screen off.');
    return ensureSoundChannel().then(function () {
      var call = fgsOn && typeof FS.updateForegroundService === 'function' ? FS.updateForegroundService(opts) : FS.startForegroundService(opts);
      fgsOn = true;
      return call;
    }).catch(function (e) { warn('fgs start', e); });
  }
  function fgsStop() {
    if (stopTimer) { w.clearTimeout(stopTimer); stopTimer = null; }
    if (!fgsOn) return Promise.resolve();
    fgsOn = false;
    return FS.stopForegroundService().catch(function (e) { warn('fgs stop', e); });
  }
  function onMediaStop() {
    if (!fgsOn || mediaPlaying()) return;
    // Visible: the person stopped it themselves — clear the notification now.
    // Hidden: likely a Pomodoro break; the bell brings the mix back with the
    // next block, so keep the process alive for a grace period.
    if (d.visibilityState === 'visible') { fgsStop(); return; }
    if (typeof FS.updateForegroundService === 'function') {
      FS.updateForegroundService(fgsOptions('Paused — resumes with your next focus block.')).catch(function () {});
    }
    if (!stopTimer) stopTimer = w.setTimeout(function () { stopTimer = null; if (!mediaPlaying()) fgsStop(); }, PAUSE_GRACE_MS);
  }
  if (FS && platform === 'android') {
    d.addEventListener('playing', function () { fgsStart(); }, true);
    ['pause', 'ended', 'emptied'].forEach(function (t) { d.addEventListener(t, onMediaStop, true); });
    if (typeof FS.addListener === 'function') {
      FS.addListener('buttonClicked', function (ev) {
        if (!ev || ev.buttonId !== 1) return;
        try { if (typeof w.stopAllSounds === 'function') w.stopAllSounds(); } catch (e) {}
        var els = d.querySelectorAll('audio, video');
        for (var i = 0; i < els.length; i++) { try { els[i].pause(); } catch (e) {} }
        fgsStop();
      });
    }
  }

  // ── iOS native polish: Lock Screen Now Playing, haptics, and 3rd-word review ─
  function sendIosPolish(payload) {
    try {
      if (platform === 'ios' && w.focusNativePolish && typeof w.focusNativePolish.postMessage === 'function') {
        w.focusNativePolish.postMessage(JSON.stringify(payload));
        return true;
      }
    } catch (e) {}
    return false;
  }

  // ── Keep-awake: Screen Wake Lock API backed by the KeepAwake plugin ────────
  var nav = w.navigator;
  if (KA && nav && !('wakeLock' in nav)) {
    try {
      Object.defineProperty(nav, 'wakeLock', {
        configurable: true,
        value: {
          request: function () {
            return KA.keepAwake().then(function () {
              var listeners = [];
              var sentinel = {
                type: 'screen', released: false, onrelease: null,
                addEventListener: function (t, fn) { if (t === 'release' && typeof fn === 'function') listeners.push(fn); },
                removeEventListener: function (t, fn) { listeners = listeners.filter(function (f) { return f !== fn; }); },
                release: function () {
                  if (sentinel.released) return Promise.resolve();
                  sentinel.released = true;
                  var ev = { type: 'release', target: sentinel };
                  listeners.concat(sentinel.onrelease ? [sentinel.onrelease] : []).forEach(function (fn) { try { fn(ev); } catch (e) {} });
                  return KA.allowSleep();
                }
              };
              return sentinel;
            });
          }
        }
      });
    } catch (e) { warn('wakeLock', e); }
  }

  // ── Wiring ─────────────────────────────────────────────────────────────────
  if (AppP && typeof AppP.addListener === 'function') AppP.addListener('resume', function () { syncPushRegistration(); later(); });
  d.addEventListener('visibilitychange', function () { if (d.visibilityState === 'visible') { syncPushRegistration(); later(); } });

  // clear(): sign-out empties this phone's schedule at once (/sw-client.js forget),
  // not at the next resume's 401 — the next person on the phone gets no buzz of theirs.
  var REVIEW_ASKED_KEY = 'fb_ios_review_requested';
  var reviewAskedMem = false;
  w.FocusBroNative = {
    platform: platform, sync: sync, plan: plan, hashId: hashId, clear: clearDeviceState,
    registerPushDevice: registerPushDevice, unregisterPushDevice: unregisterPushDevice,
    haptic: function (style) { sendIosPolish({ op: 'haptic', style: style || 'light' }); },
    setNowPlaying: function (title, playing) {
      sendIosPolish({ op: 'nowPlaying', title: playing ? (title || 'Focus Soundscape') : '', playing: Boolean(playing) });
    },
    onWordKept: function (keptCount) {
      sendIosPolish({ op: 'haptic', style: 'success' });
      if (typeof keptCount === 'number' && keptCount >= 3 && d.visibilityState === 'visible') {
        var alreadyAsked = reviewAskedMem;
        if (!alreadyAsked) {
          try { alreadyAsked = Boolean(w.localStorage && w.localStorage.getItem(REVIEW_ASKED_KEY)); } catch (e) {}
        }
        if (!alreadyAsked && sendIosPolish({ op: 'requestReview', keptCount: keptCount })) {
          reviewAskedMem = true;
          try { if (w.localStorage) w.localStorage.setItem(REVIEW_ASKED_KEY, '1'); } catch (e) {}
        }
      }
    }
  };
  later();
})();
`;
