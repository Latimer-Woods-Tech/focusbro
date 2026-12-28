/**
 * The native app bridge (/native-bridge.js) and Android App Links.
 *
 * The bridge is a STRING the Worker serves; these tests execute those exact
 * bytes against a stub `window` — once as a plain browser (must do nothing) and
 * once as the Capacitor shell with fake plugins (must schedule check-ins, keep
 * the soundscape alive, and refuse to navigate off-origin).
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import worker from '../index.js';
import { NATIVE_BRIDGE_SCRIPT, MAX_SCHEDULED, RECURRING_LOOKAHEAD, SOUNDSCAPE_NOTIFICATION_ID } from '../native-bridge.js';
import { ASSET_LINKS, ANDROID_PACKAGE, ANDROID_CERT_FINGERPRINTS } from '../assetlinks.js';
import { renderMePage, checkinActionLabels } from '../me.js';

const repo = (p) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const env = { BUILD_SHA: 'abc1234', DB: undefined };
const ctx = { waitUntil() { }, passThroughOnException() { } };
const get = (path) => worker.fetch(new Request(`https://focusbro.net${path}`), env, ctx);
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;

function makeDoc() {
  const listeners = {};
  const media = [];
  return {
    visibilityState: 'visible',
    media,
    documentElement: { attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } },
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    dispatch(t) { (listeners[t] || []).forEach((fn) => fn({ type: t })); },
    querySelectorAll() { return media; },
  };
}

/** Run the served bytes against a stub window. `native` = fake Capacitor shell. */
function boot({ native = true, platform = 'android', commitments = [], status = 200, display = 'granted', exact = 'granted', hasWakeLock = false, confirm = true } = {}) {
  const doc = makeDoc();
  const listeners = {};
  const on = (plugin) => (name, fn) => { listeners[`${plugin}:${name}`] = fn; return Promise.resolve({ remove() { } }); };
  const LN = {
    pending: [],
    scheduled: null,
    createChannel: vi.fn(() => Promise.resolve()),
    checkPermissions: vi.fn(() => Promise.resolve({ display })),
    requestPermissions: vi.fn(() => Promise.resolve({ display })),
    checkExactNotificationSetting: vi.fn(() => Promise.resolve({ exact_alarm: exact })),
    getPending() { return Promise.resolve({ notifications: this.pending }); },
    cancel: vi.fn(function (o) { const ids = o.notifications.map((n) => n.id); this.pending = this.pending.filter((n) => !ids.includes(n.id)); return Promise.resolve(); }),
    schedule: vi.fn(function (o) { this.scheduled = o.notifications; this.pending = o.notifications.map((n) => ({ id: n.id, extra: n.extra })); return Promise.resolve({ notifications: [] }); }),
    addListener: on('LN'),
    registerActionTypes: vi.fn(() => Promise.resolve()),
  };
  const FS = {
    createNotificationChannel: vi.fn(() => Promise.resolve()),
    startForegroundService: vi.fn(() => Promise.resolve()),
    updateForegroundService: vi.fn(() => Promise.resolve()),
    stopForegroundService: vi.fn(() => Promise.resolve()),
    addListener: on('FS'),
  };
  const KA = { keepAwake: vi.fn(() => Promise.resolve()), allowSleep: vi.fn(() => Promise.resolve()) };
  const App = { addListener: on('App') };
  const fetch = vi.fn(() => Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve({ commitments }) }));
  const navigator = hasWakeLock ? { wakeLock: { request: 'native' } } : {};
  const assigned = [];
  const timers = [];
  const win = {
    document: doc,
    navigator,
    fetch,
    console: { warn() { } },
    localStorage: { s: {}, getItem(k) { return this.s[k] ?? null; }, setItem(k, v) { this.s[k] = String(v); } },
    location: { origin: 'https://focusbro.net', assign: (u) => assigned.push(u) },
    URL,
    confirm: vi.fn(() => confirm),
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => { },
    Capacitor: native ? {
      isNativePlatform: () => true,
      getPlatform: () => platform,
      Plugins: { LocalNotifications: LN, ForegroundService: FS, KeepAwake: KA, App },
    } : undefined,
  };
  new Function('window', NATIVE_BRIDGE_SCRIPT)(win);
  return { win, doc, LN, FS, KA, fetch, listeners, assigned, timers };
}

const inHours = (h) => new Date(Date.now() + h * 3600e3).toISOString();

describe('the bridge as served', () => {
  it('is served by the Worker as JavaScript and parses without bundler helpers', async () => {
    const res = await get('/native-bridge.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^application\/javascript/);
    const body = await res.text();
    expect(body).toBe(NATIVE_BRIDGE_SCRIPT);
    expect(body).not.toMatch(/__name\(|__publicField|__esm\(/);
    expect(() => new Function(body)).not.toThrow();
  });

  it('is loaded by the app shell and by /me/ (one isolated tag each)', () => {
    const html = readFileSync(repo('public/index.html'), 'utf8');
    expect(html.match(/<script src="\/native-bridge\.js" defer><\/script>/g)).toHaveLength(1);
    expect(renderMePage()).toContain('<script src="/native-bridge.js" defer></script>');
  });

  it('does nothing at all in a normal browser', () => {
    const { win, fetch, doc } = boot({ native: false });
    expect(win.FocusBroNative).toBeUndefined();
    expect(win.fetch).toBe(fetch); // not wrapped
    expect(doc.documentElement.attrs).toEqual({});
    expect(win.navigator.wakeLock).toBeUndefined();
  });
});

describe('check-in schedule (plan)', () => {
  const { win } = boot();
  const plan = (cs) => win.FocusBroNative.plan(cs, Date.now(), TZ);

  it('schedules an active word at its next check-in on the high-importance channel', () => {
    const at = inHours(2);
    const [n, ...rest] = plan([{ id: 'c1', title: 'Write the intro', status: 'active', next_checkin: at, recurrence: 'none' }]);
    expect(rest).toEqual([]);
    expect(n.channelId).toBe('checkins');
    expect(n.interruptionLevel).toBe('timeSensitive');
    expect(n.title).toBe('Write the intro');
    expect(n.schedule.at.toISOString()).toBe(at);
    expect(n.schedule.allowWhileIdle).toBe(true);
    expect(n.extra).toEqual({ fb: 'checkin', commitmentId: 'c1', url: '/me/?word=c1', occurrenceAt: at });
    expect(n.actionTypeId).toBe('checkin');
    expect(n.id).toBeGreaterThan(0);
    expect(n.id).not.toBe(SOUNDSCAPE_NOTIFICATION_ID);
  });

  it('never schedules a paused / kept word, or a check-in already in the past', () => {
    expect(plan([
      { id: 'a', title: 'x', status: 'paused', next_checkin: inHours(1) },
      { id: 'b', title: 'x', status: 'kept', next_checkin: inHours(1) },
      { id: 'c', title: 'x', status: 'active', next_checkin: inHours(-1), recurrence: 'none' },
      { id: 'd', title: 'x', status: 'active', next_checkin: null, recurrence: 'none' },
    ])).toEqual([]);
  });

  it('pre-schedules a week of a daily word at its local time, after the pending one', () => {
    const next = new Date(); next.setDate(next.getDate() + 1); next.setHours(9, 30, 0, 0);
    const list = plan([{ id: 'd1', title: 'Run', status: 'active', next_checkin: next.toISOString(), recurrence: 'daily', local_time: '09:30', timezone: TZ }]);
    expect(list).toHaveLength(1 + RECURRING_LOOKAHEAD);
    for (const n of list) { expect(n.schedule.at.getHours()).toBe(9); expect(n.schedule.at.getMinutes()).toBe(30); }
    expect(new Set(list.map((n) => n.id)).size).toBe(list.length);
    expect(list[0].schedule.at.getTime()).toBe(next.getTime());
  });

  it('skips weekends for a weekdays word', () => {
    const list = plan([{ id: 'w1', title: 'Standup', status: 'active', next_checkin: null, recurrence: 'weekdays', local_time: '08:00', timezone: TZ }]);
    expect(list.length).toBe(RECURRING_LOOKAHEAD);
    for (const n of list) expect([0, 6]).not.toContain(n.schedule.at.getDay());
  });

  it('trusts only the server time when the word lives in another timezone', () => {
    const other = TZ === 'Pacific/Kiritimati' ? 'America/Adak' : 'Pacific/Kiritimati';
    const list = plan([{ id: 'z', title: 'x', status: 'active', next_checkin: inHours(3), recurrence: 'daily', local_time: '07:00', timezone: other }]);
    expect(list).toHaveLength(1);
  });

  it('stays under the iOS 64-pending ceiling, soonest first', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ id: `m${i}`, title: 't', status: 'active', next_checkin: inHours(i + 1), recurrence: 'daily', local_time: '10:00', timezone: TZ }));
    const list = plan(many);
    expect(list.length).toBe(MAX_SCHEDULED);
    for (let i = 1; i < list.length; i++) expect(list[i].schedule.at.getTime()).toBeGreaterThanOrEqual(list[i - 1].schedule.at.getTime());
  });
});

describe('check-in schedule (device sync)', () => {
  it('replaces the device schedule from GET /api/commitments (cookie session)', async () => {
    const b = boot({ commitments: [{ id: 'c1', title: 'Ship it', status: 'active', next_checkin: inHours(1), recurrence: 'none' }] });
    b.LN.pending = [{ id: 42, extra: { fb: 'checkin' } }];
    const res = await b.win.FocusBroNative.sync();
    expect(res).toEqual({ scheduled: 1, exact: true });
    expect(b.fetch).toHaveBeenCalledWith('/api/commitments', expect.objectContaining({ credentials: 'same-origin' }));
    expect(b.LN.cancel).toHaveBeenCalledWith({ notifications: [{ id: 42 }] });
    expect(b.LN.createChannel).toHaveBeenCalledWith(expect.objectContaining({ id: 'checkins', name: 'Check-ins', importance: 5 }));
    expect(b.LN.scheduled).toHaveLength(1);
    expect(b.LN.scheduled[0].isExactNotification).toBe(true);
  });

  it('never echoes distress commitment text onto the public native lock screen (#461)', async () => {
    const b = boot({
      commitments: [
        { id: 'c-dist', title: 'I want to die tomorrow', distress_support: true, status: 'active', next_checkin: inHours(1), recurrence: 'daily', local_time: '09:30', timezone: TZ },
        { id: 'c-norm', title: 'Ship it', status: 'active', next_checkin: inHours(2), recurrence: 'none' },
      ],
    });
    await b.win.FocusBroNative.sync();
    expect(b.LN.scheduled.length).toBeGreaterThanOrEqual(2);
    const distNotes = b.LN.scheduled.filter((n) => n.extra && n.extra.commitmentId === 'c-dist');
    expect(distNotes.length).toBeGreaterThanOrEqual(1);
    for (const n of distNotes) {
      expect(n.title).toBe('Your check-in is ready.');
      expect(n.body).toBe('Tap to check in.');
      expect(JSON.stringify(n)).not.toContain('want to die');
    }
    const normNote = b.LN.scheduled.find((n) => n.extra && n.extra.commitmentId === 'c-norm');
    expect(normNote.title).toBe('Ship it');
  });

  it('clears every scheduled check-in when the person is signed out (401)', async () => {
    const b = boot({ status: 401 });
    b.LN.pending = [{ id: 7, extra: { fb: 'checkin' } }];
    expect(await b.win.FocusBroNative.sync()).toEqual({ cleared: true });
    expect(b.LN.pending).toEqual([]);
    expect(b.LN.schedule).not.toHaveBeenCalled();
  });

  it('schedules nothing when notification permission is denied', async () => {
    const b = boot({ display: 'denied', commitments: [{ id: 'c1', title: 'x', status: 'active', next_checkin: inHours(1) }] });
    expect(await b.win.FocusBroNative.sync()).toEqual({ skipped: 'permission' });
    expect(b.LN.schedule).not.toHaveBeenCalled();
  });

  it('asks for exact alarms once, then schedules inexact instead of reopening Settings', async () => {
    const cs = [{ id: 'c1', title: 'x', status: 'active', next_checkin: inHours(1) }];
    const b = boot({ exact: 'denied', confirm: false, commitments: cs });
    expect((await b.win.FocusBroNative.sync()).exact).toBe(false);
    expect(b.win.confirm).toHaveBeenCalledTimes(1);
    await b.win.FocusBroNative.sync();
    expect(b.win.confirm).toHaveBeenCalledTimes(1);
  });

  it('re-syncs after the page changes a commitment, not after reads', async () => {
    const b = boot();
    const before = b.timers.length;
    await b.win.fetch('/api/commitments/abc/checkin', { method: 'POST' });
    await Promise.resolve();
    expect(b.timers.length).toBe(before + 1);
    await b.win.fetch('/api/commitments');
    await Promise.resolve();
    expect(b.timers.length).toBe(before + 1);
  });

  it('registers the two answers on the notification, in the words the /me/ card uses', () => {
    const b = boot();
    const labels = checkinActionLabels();
    expect(b.LN.registerActionTypes).toHaveBeenCalledWith({
      types: [{
        id: 'checkin', actions: [
          { id: 'kept', title: labels.kept },
          { id: 'not-yet', title: labels.missed },
        ]
      }]
    });
  });

  it('"I did it" on the notification answers through the in-app route and opens nothing', async () => {
    const b = boot();
    b.fetch.mockClear();
    b.listeners['LN:localNotificationActionPerformed']({ actionId: 'kept', notification: { extra: { fb: 'checkin', commitmentId: 'c1', url: '/me/?word=c1' } } });
    await new Promise((r) => setTimeout(r, 0));
    const call = b.fetch.mock.calls.find((c) => String(c[0]).endsWith('/api/commitments/c1/checkin'));
    expect(call, 'POST to the in-app check-in route').toBeTruthy();
    expect(call[1].method).toBe('POST');
    expect(JSON.parse(call[1].body)).toEqual({ outcome: 'kept' });
    expect(b.assigned).toEqual([]);
  });

  it('FBQ-02: each notification carries its occurrence, and "I did it" sends it', async () => {
    const next = new Date(); next.setDate(next.getDate() + 1); next.setHours(9, 30, 0, 0);
    const b = boot();
    const [first, second] = b.win.FocusBroNative.plan([{ id: 'd1', title: 'Run', status: 'active', next_checkin: next.toISOString(), next_checkin_id: 'ci-tue', recurrence: 'daily', local_time: '09:30', timezone: TZ }], Date.now(), TZ);
    // The server's next row is bound by id; a pre-scheduled later day by its instant.
    expect(first.extra).toMatchObject({ checkinId: 'ci-tue', occurrenceAt: next.toISOString() });
    expect(second.extra.checkinId).toBeUndefined();
    expect(second.extra.occurrenceAt).toBe(second.schedule.at.toISOString());
    b.fetch.mockClear();
    for (const n of [first, second]) b.listeners['LN:localNotificationActionPerformed']({ actionId: 'kept', notification: { extra: n.extra } });
    await new Promise((r) => setTimeout(r, 0));
    const bodies = b.fetch.mock.calls.filter((c) => String(c[0]).endsWith('/api/commitments/d1/checkin')).map((c) => JSON.parse(c[1].body));
    expect(bodies).toEqual([
      { outcome: 'kept', checkin_id: 'ci-tue', occurrence_at: next.toISOString() },
      { outcome: 'kept', occurrence_at: second.extra.occurrenceAt },
    ]);
  });

  it('when "I did it" cannot be answered here, it lands on the word instead of swallowing the tap', async () => {
    const b = boot({ status: 500 });
    b.listeners['LN:localNotificationActionPerformed']({ actionId: 'kept', notification: { extra: { fb: 'checkin', commitmentId: 'c1', url: '/me/?word=c1' } } });
    await new Promise((r) => setTimeout(r, 0));
    expect(b.assigned).toEqual(['/me/?word=c1']);
  });

  it('when "I did it" recorded nothing (recorded:false), it lands on the word instead of claiming success', async () => {
    const b = boot();
    b.fetch.mockImplementation(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ recorded: false }) }));
    b.listeners['LN:localNotificationActionPerformed']({ actionId: 'kept', notification: { extra: { fb: 'checkin', commitmentId: 'c1', url: '/me/?word=c1' } } });
    await new Promise((r) => setTimeout(r, 0));
    expect(b.assigned).toEqual(['/me/?word=c1']);
  });

  it('"Not yet" lands on the word with the warm reschedule open', () => {
    const b = boot();
    b.listeners['LN:localNotificationActionPerformed']({ actionId: 'not-yet', notification: { extra: { fb: 'checkin', commitmentId: 'c1', url: '/me/?word=c1' } } });
    expect(b.assigned).toEqual(['/me/?word=c1&answer=not-yet']);
  });

  it('opens the check-in page on tap, and never navigates off-origin', () => {
    const b = boot();
    const tap = b.listeners['LN:localNotificationActionPerformed'];
    tap({ notification: { extra: { fb: 'checkin', url: '/me/' } } });
    tap({ notification: { extra: { fb: 'checkin', url: 'https://evil.example/me/' } } });
    tap({ notification: { extra: { fb: 'checkin', url: '//evil.example/x' } } });
    tap({ notification: { extra: { fb: 'checkin', url: '/\\evil.example/x' } } });
    expect(b.assigned).toEqual(['/me/']);
  });
});

describe('background soundscape + keep-awake', () => {
  it('starts a mediaPlayback foreground service while media plays and stops it when the person stops', async () => {
    const b = boot();
    const el = { paused: false, ended: false, pause() { this.paused = true; } };
    b.doc.media.push(el);
    b.doc.dispatch('playing');
    await new Promise((r) => setTimeout(r, 0));
    expect(b.FS.startForegroundService).toHaveBeenCalledWith(expect.objectContaining({ serviceType: 2, id: SOUNDSCAPE_NOTIFICATION_ID, notificationChannelId: 'soundscape' }));
    el.paused = true;
    b.doc.dispatch('pause');
    expect(b.FS.stopForegroundService).toHaveBeenCalledTimes(1);
  });

  it('keeps the service through a background pause (a Pomodoro break) and lets the Stop button end it', async () => {
    const b = boot();
    const el = { paused: false, ended: false, pause() { this.paused = true; } };
    b.doc.media.push(el);
    b.doc.dispatch('playing');
    await new Promise((r) => setTimeout(r, 0));
    b.doc.visibilityState = 'hidden';
    el.paused = true;
    b.doc.dispatch('pause');
    expect(b.FS.stopForegroundService).not.toHaveBeenCalled();
    expect(b.FS.updateForegroundService).toHaveBeenCalled();
    el.paused = false;
    b.win.stopAllSounds = vi.fn();
    b.listeners['FS:buttonClicked']({ buttonId: 1 });
    expect(b.win.stopAllSounds).toHaveBeenCalled();
    expect(el.paused).toBe(true);
    expect(b.FS.stopForegroundService).toHaveBeenCalledTimes(1);
  });

  it('backs navigator.wakeLock with KeepAwake only when the webview lacks it', async () => {
    const b = boot();
    const lock = await b.win.navigator.wakeLock.request('screen');
    expect(b.KA.keepAwake).toHaveBeenCalled();
    const onRelease = vi.fn();
    lock.addEventListener('release', onRelease);
    await lock.release();
    expect(onRelease).toHaveBeenCalled();
    expect(b.KA.allowSleep).toHaveBeenCalled();
    expect(boot({ hasWakeLock: true }).win.navigator.wakeLock.request).toBe('native');
  });

  it('marks the document as running inside the app', () => {
    expect(boot().doc.documentElement.attrs['data-native-app']).toBe('android');
  });

  it('on iOS, FocusBroNative.onWordKept fires success haptic, never poisons localStorage when bridge is absent, and gates review one-shot', () => {
    const b = boot({ platform: 'ios' });
    // Older iOS binary without focusNativePolish must NOT persist fb_ios_review_requested
    b.win.FocusBroNative.onWordKept(3);
    expect(b.win.localStorage.getItem('fb_ios_review_requested')).toBeNull();

    // A throwing postMessage must NOT persist fb_ios_review_requested either
    b.win.focusNativePolish = { postMessage: () => { throw new Error('WK delivery failed'); } };
    b.win.FocusBroNative.onWordKept(3);
    expect(b.win.localStorage.getItem('fb_ios_review_requested')).toBeNull();

    const sent = [];
    b.win.focusNativePolish = { postMessage: (msg) => sent.push(JSON.parse(msg)) };

    b.win.FocusBroNative.onWordKept(2);
    expect(sent).toEqual([{ op: 'haptic', style: 'success' }]);

    // Background keep (visibilityState !== 'visible') must NOT consume the one-shot review gate
    sent.length = 0;
    b.doc.visibilityState = 'hidden';
    b.win.FocusBroNative.onWordKept(3);
    expect(sent).toEqual([{ op: 'haptic', style: 'success' }]);
    expect(b.win.localStorage.getItem('fb_ios_review_requested')).toBeNull();

    sent.length = 0;
    b.doc.visibilityState = 'visible';
    b.win.FocusBroNative.onWordKept(3);
    expect(sent).toEqual([
      { op: 'haptic', style: 'success' },
      { op: 'requestReview', keptCount: 3 },
    ]);
    expect(b.win.localStorage.getItem('fb_ios_review_requested')).toBe('1');

    // One-shot gate: keptCount > 3 fires haptic only and never re-requests review (even if storage fails)
    sent.length = 0;
    b.win.localStorage.getItem = () => { throw new Error('storage disabled'); };
    b.win.FocusBroNative.onWordKept(4);
    expect(sent).toEqual([{ op: 'haptic', style: 'success' }]);

    // Logical Now Playing updates pass exact mix label and clear on pause/stop
    sent.length = 0;
    b.win.FocusBroNative.setNowPlaying('Rainy café', true);
    b.win.FocusBroNative.setNowPlaying('Rainy café', false);
    expect(sent).toEqual([
      { op: 'nowPlaying', title: 'Rainy café', playing: true },
      { op: 'nowPlaying', title: '', playing: false },
    ]);
  });

  it('/me/ resolve() triggers FocusBroNative.onWordKept ONLY for ok kept responses when recorded !== false', async () => {
    const html = renderMePage();
    const fnMatch = html.match(/function resolve\(id, outcome, extra\) \{[\s\S]*?\n  \}/);
    expect(fnMatch, 'resolve() found in renderMePage()').not.toBeNull();

    const runResolve = async (outcome, fetchResp) => {
      const onWordKept = vi.fn();
      const stubWin = {
        CSS: { escape: (s) => s },
        setTimeout: () => {},
        FocusBroNative: { onWordKept },
      };
      const stubDoc = { querySelector: () => null };
      const stubFetch = vi.fn(() => Promise.resolve({
        ok: fetchResp.ok,
        json: () => Promise.resolve(fetchResp.body),
      }));
      const fn = new Function(
        'window', 'document', 'CSS', 'fetch', 'authHeaders', 'loadStreak', 'loadKept', 'loadList',
        `${fnMatch[0]}\nreturn resolve;`
      )(stubWin, stubDoc, stubWin.CSS, stubFetch, () => ({}), () => {}, () => {}, () => {});
      fn('w1', outcome);
      await new Promise((r) => setTimeout(r, 0));
      return onWordKept;
    };

    const kept3 = await runResolve('kept', { ok: true, body: { recorded: true, streak: { total_kept: 3 } } });
    expect(kept3).toHaveBeenCalledTimes(1);
    expect(kept3).toHaveBeenCalledWith(3);

    const recordedFalse = await runResolve('kept', { ok: true, body: { recorded: false, streak: { total_kept: 3 } } });
    expect(recordedFalse).not.toHaveBeenCalled();

    const notYet = await runResolve('not_yet', { ok: true, body: { recorded: true, streak: { total_kept: 3 } } });
    expect(notYet).not.toHaveBeenCalled();

    const failed = await runResolve('kept', { ok: false, body: { error: 'boom' } });
    expect(failed).not.toHaveBeenCalled();
  });
});

describe('cross-device mobile push registration consumer (/api/push/device)', () => {
  function bootWithPush({ receive = 'granted', platform = 'android', withPlugin = true, initialStorage = {}, initialDeleteStatus = 200, initialPostStatus = 200 } = {}) {
    const base = boot({ native: false });
    const doc = makeDoc();
    const listeners = {};
    const on = (plugin) => (name, fn) => { listeners[`${plugin}:${name}`] = fn; return Promise.resolve({ remove() {} }); };
    const LN = {
      pending: [],
      createChannel: vi.fn(() => Promise.resolve()),
      checkPermissions: vi.fn(() => Promise.resolve({ display: 'granted' })),
      requestPermissions: vi.fn(() => Promise.resolve({ display: 'granted' })),
      checkExactNotificationSetting: vi.fn(() => Promise.resolve({ exact_alarm: 'granted' })),
      getPending: () => Promise.resolve({ notifications: [] }),
      cancel: vi.fn(() => Promise.resolve()),
      schedule: vi.fn(() => Promise.resolve({ notifications: [] })),
      addListener: on('LN'),
      registerActionTypes: vi.fn(() => Promise.resolve()),
    };
    let currentReceive = receive;
    const PN = {
      setReceive(next) { currentReceive = next; },
      checkPermissions: vi.fn(() => Promise.resolve({ receive: currentReceive })),
      requestPermissions: vi.fn(() => Promise.resolve({ receive: currentReceive })),
      register: vi.fn(() => Promise.resolve()),
      addListener: on('PN'),
    };
    const App = { addListener: on('App') };
    const calls = [];
    const signals = [];
    const pendingPosts = [];
    let holdPostPush = false;
    let stallDeletePush = false;
    let failPostPush = false;
    let postPushStatus = initialPostStatus;
    let deletePushStatus = initialDeleteStatus;
    let commitmentsStatus = 200;
    const fetch = vi.fn((input, init = {}) => {
      const url = typeof input === 'string' ? input : input.url;
      const method = (init && init.method) || 'GET';
      calls.push({
        url,
        method,
        body: init && init.body ? JSON.parse(init.body) : null,
      });
      signals.push({ url, method, signal: (init && init.signal) || null });
      if (method === 'POST' && url === '/api/push/device') {
        if (holdPostPush) {
          return new Promise((resolve, reject) => {
            pendingPosts.push({
              resolve,
              reject,
              signal: (init && init.signal) || null,
              body: init && init.body ? JSON.parse(init.body) : null,
            });
          });
        }
        if (failPostPush) return Promise.reject(new Error('network_drop_after_commit'));
        return Promise.resolve({ ok: postPushStatus >= 200 && postPushStatus < 300, status: postPushStatus, json: () => Promise.resolve({}) });
      }
      if (method === 'DELETE' && url === '/api/push/device') {
        if (stallDeletePush) return new Promise(() => { /* never resolves */ });
        if (deletePushStatus === 0) return Promise.reject(new Error('offline'));
        return Promise.resolve({ ok: deletePushStatus >= 200 && deletePushStatus < 300, status: deletePushStatus, json: () => Promise.resolve({}) });
      }
      if (url === '/api/commitments') {
        return Promise.resolve({ ok: commitmentsStatus >= 200 && commitmentsStatus < 300, status: commitmentsStatus, json: () => Promise.resolve({ commitments: [] }) });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ commitments: [] }) });
    });
    const winListeners = {};
    const localStorage = {
      s: { ...initialStorage },
      getItem(k) { return this.s[k] ?? null; },
      setItem(k, v) { this.s[k] = String(v); },
      removeItem(k) { delete this.s[k]; },
    };
    const win = {
      ...base.win,
      document: doc,
      localStorage,
      fetch,
      addEventListener(t, fn) { (winListeners[t] = winListeners[t] || []).push(fn); },
      dispatchWin(t, detail) { (winListeners[t] || []).forEach((fn) => fn({ type: t, detail })); },
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => platform,
        Plugins: withPlugin ? { LocalNotifications: LN, PushNotifications: PN, App } : { LocalNotifications: LN, App },
      },
    };
    new Function('window', NATIVE_BRIDGE_SCRIPT)(win);
    return {
      win,
      doc,
      LN,
      PN,
      App,
      fetch,
      calls,
      signals,
      pendingPosts,
      listeners,
      setHoldPostPush(v) { holdPostPush = v; },
      setStallDeletePush(v) { stallDeletePush = v; },
      setFailPostPush(v) { failPostPush = v; },
      setPostPushStatus(v) { postPushStatus = v; },
      setDeletePushStatus(s) { deletePushStatus = s; },
      setCommitmentsStatus(s) { commitmentsStatus = s; },
    };
  }

  it('gracefully no-ops without requesting permissions when PushNotifications is absent or ungranted (Mechanism A safety)', async () => {
    const noPlugin = bootWithPush({ withPlugin: false });
    await noPlugin.win.FocusBroNative.clear();
    expect(noPlugin.calls).toEqual([]);

    const ungranted = bootWithPush({ receive: 'prompt' });
    await new Promise((r) => setTimeout(r, 0));
    expect(ungranted.PN.requestPermissions).not.toHaveBeenCalled();
    expect(ungranted.PN.register).not.toHaveBeenCalled();
    expect(ungranted.calls).toEqual([]);
  });

  it('registers token via POST /api/push/device on PushNotifications registration or focusbro:push-token and unregisters via DELETE /api/push/device on sign-out', async () => {
    const b = bootWithPush({ receive: 'granted', platform: 'ios' });
    await new Promise((r) => setTimeout(r, 0));
    expect(b.PN.checkPermissions).toHaveBeenCalledTimes(1);
    expect(b.PN.requestPermissions).not.toHaveBeenCalled();
    expect(b.PN.register).toHaveBeenCalledTimes(1);

    const iosTok = 'fcm_native_bridge_ios_token_1234567890abcdef';
    b.listeners['PN:registration']({ value: iosTok });
    await new Promise((r) => setTimeout(r, 0));

    expect(b.calls).toContainEqual({
      url: '/api/push/device',
      method: 'POST',
      body: { platform: 'ios', token: iosTok },
    });

    // Custom event also updates device token
    const rotatedTok = 'fcm_native_bridge_ios_rotated_0987654321fedcba';
    b.win.dispatchWin('focusbro:push-token', { token: rotatedTok });
    await new Promise((r) => setTimeout(r, 0));
    expect(b.calls).toContainEqual({
      url: '/api/push/device',
      method: 'POST',
      body: { platform: 'ios', token: rotatedTok },
    });

    // Explicit clear() (FocusBroSW.forget) fires DELETE /api/push/device without blocking
    b.calls.length = 0;
    await b.win.FocusBroNative.clear();
    expect(b.calls).toContainEqual({
      url: '/api/push/device',
      method: 'DELETE',
      body: { token: rotatedTok },
    });
  });

  it('P1: checks OS permission on resume / visibilitychange before cached-token short-circuit and fires DELETE /api/push/device if permission was revoked', async () => {
    const b = bootWithPush({ receive: 'granted', platform: 'android' });
    await new Promise((r) => setTimeout(r, 0));

    const androidTok = 'fcm_resume_revoke_android_token_1234567890';
    b.listeners['PN:registration']({ value: androidTok });
    await new Promise((r) => setTimeout(r, 0));
    expect(b.calls).toContainEqual({
      url: '/api/push/device',
      method: 'POST',
      body: { platform: 'android', token: androidTok },
    });

    // User revokes notification permission in OS Settings while app was backgrounded, then resumes app
    b.calls.length = 0;
    b.PN.setReceive('denied');
    b.listeners['App:resume']();
    await new Promise((r) => setTimeout(r, 0));

    expect(b.calls).toContainEqual({
      url: '/api/push/device',
      method: 'DELETE',
      body: { token: androidTok },
    });

    // Repeat via visibilitychange after re-granting and revoking again
    b.PN.setReceive('granted');
    b.listeners['PN:registration']({ value: androidTok });
    await new Promise((r) => setTimeout(r, 0));
    b.calls.length = 0;
    b.PN.setReceive('denied');
    b.doc.visibilityState = 'visible';
    b.doc.dispatch('visibilitychange');
    await new Promise((r) => setTimeout(r, 0));

    expect(b.calls).toContainEqual({
      url: '/api/push/device',
      method: 'DELETE',
      body: { token: androidTok },
    });
  });

  it('P1: never awaits or blocks POST /auth/logout or /auth/logout-all on a stalled DELETE /api/push/device', async () => {
    const b = bootWithPush({ receive: 'granted', platform: 'ios' });
    await new Promise((r) => setTimeout(r, 0));
    b.listeners['PN:registration']({ value: 'fcm_stalled_delete_logout_token_1234567890' });
    await new Promise((r) => setTimeout(r, 0));

    b.calls.length = 0;
    b.setStallDeletePush(true);

    // Even when FocusBroNative.clear() is called alongside logout and DELETE /api/push/device hangs forever, both resolve immediately!
    const start = Date.now();
    await b.win.FocusBroNative.clear();
    const logoutRes = await b.win.fetch('/auth/logout', { method: 'POST' });
    const logoutAllRes = await b.win.fetch('/auth/logout-all', { method: 'POST' });
    expect(Date.now() - start).toBeLessThan(150);
    expect(logoutRes.ok).toBe(true);
    expect(logoutAllRes.ok).toBe(true);
    expect(b.calls.some((c) => c.method === 'POST' && c.url === '/auth/logout')).toBe(true);
    expect(b.calls.some((c) => c.method === 'POST' && c.url === '/auth/logout-all')).toBe(true);
  });

  it('P1: retains lastRegisteredToken when DELETE /api/push/device fails (500/offline) and retries on next resume/sync() even when /api/commitments returns 500', async () => {
    const b = bootWithPush({ receive: 'granted', platform: 'android' });
    await new Promise((r) => setTimeout(r, 0));

    const tok = 'fcm_retry_revoke_android_token_1234567890';
    b.listeners['PN:registration']({ value: tok });
    await new Promise((r) => setTimeout(r, 0));
    expect(b.calls).toContainEqual({
      url: '/api/push/device',
      method: 'POST',
      body: { platform: 'android', token: tok },
    });

    // OS permission flips to denied while both /api/commitments (500) and DELETE /api/push/device (500) fail on first sync()/resume
    b.calls.length = 0;
    b.PN.setReceive('denied');
    b.setCommitmentsStatus(500);
    b.setDeletePushStatus(500);
    await b.win.FocusBroNative.sync();
    await new Promise((r) => setTimeout(r, 0));

    const firstDeletes = b.calls.filter((c) => c.method === 'DELETE' && c.url === '/api/push/device');
    expect(firstDeletes).toHaveLength(1);
    expect(firstDeletes[0].body).toEqual({ token: tok });

    // Second resume while /api/commitments STILL returns 500, but DELETE /api/push/device now succeeds (200) -> MUST retry and succeed!
    b.calls.length = 0;
    b.setDeletePushStatus(200);
    await b.win.FocusBroNative.sync();
    await new Promise((r) => setTimeout(r, 0));

    const secondDeletes = b.calls.filter((c) => c.method === 'DELETE' && c.url === '/api/push/device');
    expect(secondDeletes).toHaveLength(1);
    expect(secondDeletes[0].body).toEqual({ token: tok });

    // Third resume after 200 success -> token cleared, zero further DELETE retries
    b.calls.length = 0;
    await b.win.FocusBroNative.sync();
    await new Promise((r) => setTimeout(r, 0));
    expect(b.calls.filter((c) => c.method === 'DELETE' && c.url === '/api/push/device')).toHaveLength(0);
  });

  it('P1: cold WebView reopen (in-memory lastRegisteredToken === null) with fb_push_reg==="1" and denied OS permission fires DELETE /api/push/device, retains flag on 500, and clears on 200 without ever storing raw token', async () => {
    // 1. Verify successful registration writes ONLY boolean marker '1', never raw token
    const reg = bootWithPush({ receive: 'granted', platform: 'android' });
    await new Promise((r) => setTimeout(r, 0));
    const secretTok = 'fcm_cold_reopen_secret_token_1234567890abcdef';
    reg.listeners['PN:registration']({ value: secretTok });
    await new Promise((r) => setTimeout(r, 0));
    expect(reg.win.localStorage.getItem('fb_push_reg')).toBe('1');
    expect(JSON.stringify(reg.win.localStorage.s)).not.toContain(secretTok);

    // 2. Cold WebView reopen with fresh JS memory (lastRegisteredToken is null), fb_push_reg='1', and OS permission now 'denied'
    // First boot attempt fails DELETE with 500 -> fb_push_reg MUST stay '1' for retry, then succeeds on next sync()!
    const coldFail = bootWithPush({
      receive: 'denied',
      platform: 'android',
      initialStorage: { fb_push_reg: '1' },
      initialDeleteStatus: 500,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(coldFail.calls.filter((c) => c.method === 'DELETE' && c.url === '/api/push/device')).toHaveLength(1);
    expect(coldFail.win.localStorage.getItem('fb_push_reg')).toBe('1');

    coldFail.calls.length = 0;
    coldFail.setDeletePushStatus(200);
    await coldFail.win.FocusBroNative.sync();
    await new Promise((r) => setTimeout(r, 0));
    expect(coldFail.calls.filter((c) => c.method === 'DELETE' && c.url === '/api/push/device')).toHaveLength(1);
    expect(coldFail.win.localStorage.getItem('fb_push_reg')).toBeNull();

    // 3. Fresh cold WebView reopen where DELETE succeeds (200) -> fires DELETE /api/push/device with {} on boot and clears fb_push_reg!
    const coldOk = bootWithPush({
      receive: 'denied',
      platform: 'android',
      initialStorage: { fb_push_reg: '1' },
    });
    await new Promise((r) => setTimeout(r, 0));
    const bootDeletes = coldOk.calls.filter((c) => c.method === 'DELETE' && c.url === '/api/push/device');
    expect(bootDeletes).toHaveLength(1);
    expect(bootDeletes[0].body).toEqual({});
    expect(coldOk.win.localStorage.getItem('fb_push_reg')).toBeNull();
  });

  it('P1: bounds hung DELETE /api/push/device with AbortController timeout so subsequent resume retries and clears fb_push_reg', async () => {
    const b = bootWithPush({
      receive: 'denied',
      platform: 'android',
      initialStorage: { fb_push_reg: '1' },
    });
    // Re-boot a fresh window with __FOCUSBRO_PUSH_TIMEOUT_MS = 25 and stalled DELETE on boot
    const doc = b.doc;
    b.win.__FOCUSBRO_PUSH_TIMEOUT_MS = 25;
    b.win.localStorage.setItem('fb_push_reg', '1');
    b.calls.length = 0;
    b.setStallDeletePush(true);

    // Trigger first resume: DELETE hangs forever -> times out after ~25ms, aborts signal, keeps fb_push_reg='1', and clears in-flight lock
    b.listeners['App:resume']();
    await new Promise((r) => setTimeout(r, 0));
    const hungDeletes = b.signals.filter((c) => c.method === 'DELETE' && c.url === '/api/push/device');
    const hungSig = hungDeletes[hungDeletes.length - 1].signal;
    expect(b.calls.filter((c) => c.method === 'DELETE' && c.url === '/api/push/device')).toHaveLength(1);
    expect(hungSig).toBeTruthy();
    expect(hungSig.aborted).toBe(false);
    await new Promise((r) => setTimeout(r, 45));
    expect(hungSig.aborted).toBe(true);
    expect(b.win.localStorage.getItem('fb_push_reg')).toBe('1');

    // Also test pre-POST fb_push_reg persistence when POST response is lost mid-flight:
    const lostPost = bootWithPush({ receive: 'granted', platform: 'android' });
    lostPost.setFailPostPush(true);
    const lostTok = 'fcm_lost_response_after_d1_commit_1234567890';
    lostPost.listeners['PN:registration']({ value: lostTok });
    await new Promise((r) => setTimeout(r, 0));
    expect(lostPost.calls.filter((c) => c.method === 'POST' && c.url === '/api/push/device')).toHaveLength(1);
    expect(lostPost.win.localStorage.getItem('fb_push_reg')).toBe('1');
    expect(JSON.stringify(lostPost.win.localStorage.s)).not.toContain(lostTok);

    const reopenAfterLostPost = bootWithPush({
      receive: 'denied',
      platform: 'android',
      initialStorage: { ...lostPost.win.localStorage.s },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(reopenAfterLostPost.calls.filter((c) => c.method === 'DELETE' && c.url === '/api/push/device')).toHaveLength(1);
    expect(reopenAfterLostPost.win.localStorage.getItem('fb_push_reg')).toBeNull();

    // Deterministic 400 / 401 on fresh registration clears pre-POST fb_push_reg marker:
    for (const status of [400, 401]) {
      const rejected = bootWithPush({ receive: 'granted', platform: 'android', initialPostStatus: status });
      rejected.listeners['PN:registration']({ value: 'fcm_rejected_fresh_post_token_1234567890123' });
      await new Promise((r) => setTimeout(r, 0));
      expect(rejected.win.localStorage.getItem('fb_push_reg')).toBeNull();
    }

    // Network recovers on second resume -> retries DELETE /api/push/device and clears fb_push_reg!
    b.calls.length = 0;
    b.setStallDeletePush(false);
    void doc;
    b.listeners['App:resume']();
    await new Promise((r) => setTimeout(r, 10));
    expect(b.calls.filter((c) => c.method === 'DELETE' && c.url === '/api/push/device')).toHaveLength(1);
    expect(b.win.localStorage.getItem('fb_push_reg')).toBeNull();
  });

  it('refuses POST /api/push/device on delayed registration or focusbro:push-token when checkPermissions is denied or PushNotifications is missing', async () => {
    const denied = bootWithPush({ receive: 'denied', platform: 'android' });
    await new Promise((r) => setTimeout(r, 0));
    denied.calls.length = 0;

    // Fire both a delayed PushNotifications registration event and a focusbro:push-token event on an authenticated session
    denied.listeners['PN:registration']({ value: 'fcm_denied_delayed_reg_token_111111111111' });
    denied.win.dispatchWin('focusbro:push-token', { token: 'fcm_denied_custom_evt_token_222222222222' });
    await denied.win.FocusBroNative.sync();
    await new Promise((r) => setTimeout(r, 0));

    expect(denied.calls.filter((c) => c.method === 'POST' && c.url === '/api/push/device')).toEqual([]);

    // Without PushNotifications plugin present, focusbro:push-token also makes zero POST /api/push/device calls
    const noPlugin = bootWithPush({ withPlugin: false, platform: 'android' });
    noPlugin.win.dispatchWin('focusbro:push-token', { token: 'fcm_no_plugin_custom_token_3333333333333' });
    await new Promise((r) => setTimeout(r, 0));
    expect(noPlugin.calls.filter((c) => c.url === '/api/push/device')).toEqual([]);
  });

  it('P1: serializes overlapping POST /api/push/device and DELETE /api/push/device on permission revocation', async () => {
    // Scenario A: POST is in-flight when OS permission flips to denied -> DELETE waits until POST settles!
    const b = bootWithPush({ receive: 'granted', platform: 'android' });
    b.setHoldPostPush(true);
    const tok = 'fcm_overlap_inflight_post_token_1234567890';
    b.listeners['PN:registration']({ value: tok });
    await new Promise((r) => setTimeout(r, 0));

    expect(b.pendingPosts).toHaveLength(1);
    expect(b.win.localStorage.getItem('fb_push_reg')).toBe('1');

    // User revokes OS push permission while POST is still committing on the server
    b.PN.setReceive('denied');
    b.listeners['App:resume']();
    await new Promise((r) => setTimeout(r, 0));

    // In-flight POST signal is aborted, fb_push_reg stays '1', and DELETE has NOT fired before POST settles!
    expect(b.pendingPosts[0].signal).toBeTruthy();
    expect(b.pendingPosts[0].signal.aborted).toBe(true);
    expect(b.win.localStorage.getItem('fb_push_reg')).toBe('1');
    expect(b.calls.filter((c) => c.method === 'DELETE' && c.url === '/api/push/device')).toHaveLength(0);

    // Server finishes D1 commit and returns 200 for the in-flight POST -> ONLY NOW does DELETE execute and clear fb_push_reg!
    b.pendingPosts[0].resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
    await new Promise((r) => setTimeout(r, 10));

    const pushCalls = b.calls.filter((c) => c.url === '/api/push/device').map((c) => c.method);
    expect(pushCalls).toEqual(['POST', 'DELETE']);
    expect(b.win.localStorage.getItem('fb_push_reg')).toBeNull();

    // Scenario B: In-flight POST ignores AbortSignal and WebView closes after timeout -> fb_push_reg stays '1' for cold reopen!
    const hungPost = bootWithPush({ receive: 'granted', platform: 'android' });
    hungPost.win.__FOCUSBRO_PUSH_TIMEOUT_MS = 25;
    hungPost.setHoldPostPush(true);
    hungPost.listeners['PN:registration']({ value: 'fcm_hung_post_before_close_token_1234567890' });
    await new Promise((r) => setTimeout(r, 0));
    expect(hungPost.pendingPosts).toHaveLength(1);

    hungPost.PN.setReceive('denied');
    hungPost.listeners['App:resume']();
    await new Promise((r) => setTimeout(r, 45));
    expect(hungPost.win.localStorage.getItem('fb_push_reg')).toBe('1');

    const coldReopen = bootWithPush({
      receive: 'denied',
      platform: 'android',
      initialStorage: { ...hungPost.win.localStorage.s },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(coldReopen.calls.filter((c) => c.method === 'DELETE' && c.url === '/api/push/device')).toHaveLength(1);
    expect(coldReopen.win.localStorage.getItem('fb_push_reg')).toBeNull();
  });

  it('P1 (codex-fb-501-a): rotating FCM token on the same device unregisters the prior token alongside registering the new token, preserves prior token if new POST fails, and falls back to session-wide DELETE if prior DELETE failed', async () => {
    // 1. Normal rotation: registers tok1, rotates to tok2 -> DELETE tok1 alongside POST tok2; duplicate tok2 does not DELETE; revocation deletes tok2
    const b = bootWithPush({ receive: 'granted', platform: 'android' });
    await new Promise((r) => setTimeout(r, 0));

    const tok1 = 'fcm_rotation_bridge_tok1_1111111111111111';
    const tok2 = 'fcm_rotation_bridge_tok2_2222222222222222';

    b.listeners['PN:registration']({ value: tok1 });
    await new Promise((r) => setTimeout(r, 0));
    expect(b.calls).toEqual([
      { url: '/api/push/device', method: 'POST', body: { platform: 'android', token: tok1 } },
    ]);

    b.calls.length = 0;
    b.listeners['PN:registration']({ value: tok2 });
    await new Promise((r) => setTimeout(r, 0));
    expect(b.calls).toContainEqual({
      url: '/api/push/device',
      method: 'POST',
      body: { platform: 'android', token: tok2 },
    });
    expect(b.calls).toContainEqual({
      url: '/api/push/device',
      method: 'DELETE',
      body: { token: tok1 },
    });

    // Re-delivering identical tok2 must NOT unregister tok2
    b.calls.length = 0;
    b.listeners['PN:registration']({ value: tok2 });
    await new Promise((r) => setTimeout(r, 0));
    expect(b.calls.filter((c) => c.method === 'DELETE')).toEqual([]);

    // Permission revocation deletes tok2 (leaving 0 active tokens for this device/session)
    b.calls.length = 0;
    b.PN.setReceive('denied');
    b.listeners['App:resume']();
    await new Promise((r) => setTimeout(r, 0));
    expect(b.calls).toEqual([
      { url: '/api/push/device', method: 'DELETE', body: { token: tok2 } },
    ]);

    // 2. Failed rotation POST (500) must NOT delete prior live token tokA; subsequent revocation sends session-wide {}
    const failRot = bootWithPush({ receive: 'granted', platform: 'ios' });
    await new Promise((r) => setTimeout(r, 0));
    const tokA = 'fcm_rotation_fail_tokA_333333333333333333';
    const tokB = 'fcm_rotation_fail_tokB_444444444444444444';

    failRot.listeners['PN:registration']({ value: tokA });
    await new Promise((r) => setTimeout(r, 0));

    failRot.calls.length = 0;
    failRot.setPostPushStatus(500);
    failRot.listeners['PN:registration']({ value: tokB });
    await new Promise((r) => setTimeout(r, 0));
    expect(failRot.calls).toEqual([
      { url: '/api/push/device', method: 'POST', body: { platform: 'ios', token: tokB } },
    ]);

    failRot.calls.length = 0;
    failRot.PN.setReceive('denied');
    failRot.listeners['App:resume']();
    await new Promise((r) => setTimeout(r, 0));
    expect(failRot.calls).toEqual([
      { url: '/api/push/device', method: 'DELETE', body: {} },
    ]);

    // 3. If prior-token DELETE fails (500) during rotation, clear() falls back to session-wide DELETE {}
    const failDel = bootWithPush({ receive: 'granted', platform: 'android' });
    await new Promise((r) => setTimeout(r, 0));
    const tokX = 'fcm_rotation_del500_tokX_5555555555555555';
    const tokY = 'fcm_rotation_del500_tokY_6666666666666666';

    failDel.listeners['PN:registration']({ value: tokX });
    await new Promise((r) => setTimeout(r, 0));

    failDel.calls.length = 0;
    failDel.setDeletePushStatus(500);
    failDel.listeners['PN:registration']({ value: tokY });
    await new Promise((r) => setTimeout(r, 0));
    expect(failDel.calls).toContainEqual({
      url: '/api/push/device',
      method: 'DELETE',
      body: { token: tokX },
    });

    failDel.calls.length = 0;
    failDel.setDeletePushStatus(200);
    await failDel.win.FocusBroNative.clear();
    expect(failDel.calls).toEqual([
      { url: '/api/push/device', method: 'DELETE', body: {} },
    ]);
  });

  it('P1 (codex-fb-501-b): serializes overlapping FCM token registrations with single-flight coalescing so tok3 always commits last and is never overwritten by stale tok2', async () => {
    const b = bootWithPush({ receive: 'granted', platform: 'android' });
    await new Promise((r) => setTimeout(r, 0));

    const tok1 = 'fcm_serial_tok1_11111111111111111111111';
    const tok2 = 'fcm_serial_tok2_22222222222222222222222';
    const tok3 = 'fcm_serial_tok3_33333333333333333333333';
    const tok4 = 'fcm_serial_tok4_44444444444444444444444';

    // Track simulated server-side session token state (like D1 replaceSessionStmt: last POST wins)
    let serverToken = null;
    b.listeners['PN:registration']({ value: tok1 });
    await new Promise((r) => setTimeout(r, 0));
    serverToken = tok1;

    // 1. Overlapping tok2 -> tok3 -> tok4 while tok2 POST is still in-flight on the wire
    b.calls.length = 0;
    b.setHoldPostPush(true);

    const p2 = b.win.FocusBroNative.registerPushDevice(tok2);
    await new Promise((r) => setTimeout(r, 0));
    expect(b.pendingPosts).toHaveLength(1);
    expect(b.pendingPosts[0].body.token).toBe(tok2);

    const p3 = b.win.FocusBroNative.registerPushDevice(tok3);
    const p4 = b.win.FocusBroNative.registerPushDevice(tok4);
    await new Promise((r) => setTimeout(r, 10));

    // Must NOT abort already-sent tok2 POST and must NOT issue tok3/tok4 POST until tok2 settles!
    expect(b.pendingPosts[0].signal.aborted).toBe(false);
    expect(b.pendingPosts).toHaveLength(1);

    // Server commits tok2 and returns 200 -> only NOW does single-flight queue drain latest coalesced token (tok4, skipping tok3)!
    serverToken = b.pendingPosts[0].body.token;
    b.pendingPosts[0].resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
    await expect(p2).resolves.toEqual({ ok: true, platform: 'android' });
    await new Promise((r) => setTimeout(r, 10));

    expect(b.pendingPosts).toHaveLength(2);
    expect(b.pendingPosts[1].body.token).toBe(tok4);
    expect(b.calls.filter((c) => c.method === 'POST').map((c) => c.body.token)).toEqual([tok2, tok4]);

    // Server commits tok4 -> tok4 is strictly last on the server and both p3/p4 resolve!
    serverToken = b.pendingPosts[1].body.token;
    b.pendingPosts[1].resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
    await expect(p3).resolves.toEqual({ ok: true, platform: 'android' });
    await expect(p4).resolves.toEqual({ ok: true, platform: 'android' });
    await new Promise((r) => setTimeout(r, 10));

    expect(serverToken).toBe(tok4);
    expect(b.calls.filter((c) => c.method === 'DELETE' && c.body.token === tok4)).toEqual([]);

    // 2. Overlapping tokA (fails 500) -> tokB: tokB waits for tokA to settle and still commits tokB
    b.calls.length = 0;
    b.pendingPosts.length = 0;
    const tokA = 'fcm_serial_fail_tokA_555555555555555555';
    const tokB = 'fcm_serial_ok_tokB_66666666666666666666';

    const pA = b.win.FocusBroNative.registerPushDevice(tokA);
    await new Promise((r) => setTimeout(r, 0));
    expect(b.pendingPosts).toHaveLength(1);
    const pB = b.win.FocusBroNative.registerPushDevice(tokB);
    await new Promise((r) => setTimeout(r, 10));
    expect(b.pendingPosts).toHaveLength(1);

    b.pendingPosts[0].resolve({ ok: false, status: 500, json: () => Promise.resolve({}) });
    await expect(pA).resolves.toEqual({ ok: false, status: 500 });
    await new Promise((r) => setTimeout(r, 10));

    expect(b.pendingPosts).toHaveLength(2);
    expect(b.pendingPosts[1].body.token).toBe(tokB);
    serverToken = b.pendingPosts[1].body.token;
    b.pendingPosts[1].resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
    await expect(pB).resolves.toEqual({ ok: true, platform: 'android' });
    expect(serverToken).toBe(tokB);

    // 3. Overlapping tokX -> tokY cancelled if OS permission is revoked before tokX settles
    b.calls.length = 0;
    b.pendingPosts.length = 0;
    const tokX = 'fcm_serial_revoke_tokX_7777777777777777';
    const tokY = 'fcm_serial_revoke_tokY_8888888888888888';

    const pX = b.win.FocusBroNative.registerPushDevice(tokX);
    await new Promise((r) => setTimeout(r, 0));
    expect(b.pendingPosts).toHaveLength(1);
    const pY = b.win.FocusBroNative.registerPushDevice(tokY);

    b.PN.setReceive('denied');
    b.listeners['App:resume']();
    await new Promise((r) => setTimeout(r, 0));
    expect(b.pendingPosts[0].signal.aborted).toBe(true);

    b.pendingPosts[0].resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
    await pX;
    await pY;
    await new Promise((r) => setTimeout(r, 10));

    expect(b.pendingPosts).toHaveLength(1);
    expect(b.calls.filter((c) => c.method === 'POST').map((c) => c.body.token)).toEqual([tokX]);
    expect(b.calls.some((c) => c.method === 'DELETE')).toBe(true);
  });

  it('P1 (codex-fb-501-c): preserves queued newer FCM token B across App:resume sync while token A is in-flight so POST order is strictly [A, B] and B commits', async () => {
    const b = bootWithPush({ receive: 'granted', platform: 'android' });
    await new Promise((r) => setTimeout(r, 0));

    const tokA = 'fcm_resume_active_tokA_11111111111111111';
    const tokB = 'fcm_resume_queued_tokB_22222222222222222';
    let serverToken = null;

    b.calls.length = 0;
    b.setHoldPostPush(true);

    // 1. Token A starts registering and its POST is in-flight on the wire
    const pA = b.win.FocusBroNative.registerPushDevice(tokA);
    await new Promise((r) => setTimeout(r, 0));
    expect(b.pendingPosts).toHaveLength(1);
    expect(b.pendingPosts[0].body.token).toBe(tokA);

    // 2. Newer token B arrives while A is still in-flight (queued behind inFlightRegister)
    const pB = b.win.FocusBroNative.registerPushDevice(tokB);
    await new Promise((r) => setTimeout(r, 0));
    expect(b.pendingPosts).toHaveLength(1);

    // 3. App:resume fires syncPushRegistration() while A is active and B is queued
    b.listeners['App:resume']();
    await new Promise((r) => setTimeout(r, 10));

    // Must not spawn an extra POST or overwrite queued B with stale A
    expect(b.pendingPosts).toHaveLength(1);

    // 4. Server commits A -> drainPendingRegister must POST B (never stale A)
    serverToken = b.pendingPosts[0].body.token;
    b.pendingPosts[0].resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
    await expect(pA).resolves.toEqual({ ok: true, platform: 'android' });
    await new Promise((r) => setTimeout(r, 10));

    expect(b.pendingPosts).toHaveLength(2);
    expect(b.pendingPosts[1].body.token).toBe(tokB);
    expect(b.calls.filter((c) => c.method === 'POST' && c.url === '/api/push/device').map((c) => c.body.token)).toEqual([tokA, tokB]);

    // 5. Server commits B -> B is strictly last on the server and pB resolves
    serverToken = b.pendingPosts[1].body.token;
    b.pendingPosts[1].resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
    await expect(pB).resolves.toEqual({ ok: true, platform: 'android' });
    await new Promise((r) => setTimeout(r, 10));

    expect(serverToken).toBe(tokB);
    expect(b.calls.filter((c) => c.method === 'DELETE' && c.body.token === tokB)).toEqual([]);
  });

  it('P1 (codex-fb-501-d): on fresh install (no prior lastRegisteredToken), revoking permission while POST A is in-flight and B is queued sends session-wide DELETE {} instead of { token: B }', async () => {
    const b = bootWithPush({ receive: 'granted', platform: 'android' });
    await new Promise((r) => setTimeout(r, 0));

    const tokA = 'fcm_fresh_inflight_tokA_111111111111111';
    const tokB = 'fcm_fresh_queued_tokB_22222222222222222';

    b.calls.length = 0;
    b.setHoldPostPush(true);

    // 1. Fresh install: no prior lastRegisteredToken; POST A starts and stays in-flight
    const pA = b.win.FocusBroNative.registerPushDevice(tokA);
    await new Promise((r) => setTimeout(r, 0));
    expect(b.pendingPosts).toHaveLength(1);
    expect(b.pendingPosts[0].body.token).toBe(tokA);

    // 2. Newer token B is queued while A is still in-flight
    const pB = b.win.FocusBroNative.registerPushDevice(tokB);
    await new Promise((r) => setTimeout(r, 0));
    expect(b.pendingPosts).toHaveLength(1);

    // 3. Permission is revoked before A settles -> aborts A and cancels B
    b.PN.setReceive('denied');
    b.listeners['App:resume']();
    await new Promise((r) => setTimeout(r, 0));
    expect(b.pendingPosts[0].signal.aborted).toBe(true);
    expect(b.calls.filter((c) => c.method === 'DELETE' && c.url === '/api/push/device')).toHaveLength(0);

    // 4. Server committed A despite client abort -> DELETE /api/push/device must send {} (session-wide), never { token: B }
    b.pendingPosts[0].resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
    await expect(pA).resolves.toEqual({ ok: false, skipped: 'revoked' });
    await expect(pB).resolves.toEqual({ ok: false, skipped: 'revoked' });
    await new Promise((r) => setTimeout(r, 10));

    expect(b.calls.filter((c) => c.method === 'POST' && c.url === '/api/push/device').map((c) => c.body.token)).toEqual([tokA]);
    const deletes = b.calls.filter((c) => c.method === 'DELETE' && c.url === '/api/push/device');
    expect(deletes).toHaveLength(1);
    expect(deletes[0].body).toEqual({});
    expect(b.win.localStorage.getItem('fb_push_reg')).toBeNull();
  });
});

describe('Android App Links', () => {
  it('serves assetlinks.json for net.focusbro.app with the upload-key fingerprint', async () => {
    const res = await get('/.well-known/assetlinks.json');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(await res.json()).toEqual(ASSET_LINKS);
    expect(ANDROID_CERT_FINGERPRINTS.length).toBeGreaterThan(0); // an empty list verifies nothing, silently
    for (const fp of ANDROID_CERT_FINGERPRINTS) expect(fp).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    // Both the upload key (CI / Firebase builds) and the Play App Signing key
    // (Play installs) — drop either and that half of installs opens links in the browser.
    expect(ANDROID_CERT_FINGERPRINTS).toContain('74:D3:5D:4A:79:4D:4B:A9:20:2C:14:63:0E:8D:28:76:97:85:4A:03:80:D3:0D:37:F4:70:F2:0D:1C:37:A6:E5');
    expect(ANDROID_CERT_FINGERPRINTS).toContain('A5:D4:46:EE:9A:89:39:23:EA:79:66:0E:7F:51:74:92:38:30:96:9F:3A:5C:52:8B:9C:95:EE:DE:46:66:F8:D3');
  });

  it('agrees with the native project: same package, and the manifest claims only /me', () => {
    const cap = JSON.parse(readFileSync(repo('mobile/capacitor.config.json'), 'utf8'));
    expect(cap.appId).toBe(ANDROID_PACKAGE);
    expect(cap.server.url).toBe('https://focusbro.net');
    expect(cap.server.allowNavigation).toEqual(['focusbro.net']);
    const manifest = readFileSync(repo('mobile/android/app/src/main/AndroidManifest.xml'), 'utf8');
    const filter = manifest.match(/<intent-filter android:autoVerify="true">[\s\S]*?<\/intent-filter>/g);
    expect(filter).toHaveLength(1);
    expect(filter[0]).toContain('android:host="focusbro.net"');
    const paths = [...filter[0].matchAll(/android:(path|pathPrefix|pathPattern)="([^"]+)"/g)].map((m) => `${m[1]}=${m[2]}`);
    expect(paths).toEqual(['path=/me', 'pathPrefix=/me/']);
    expect(manifest).toContain('android:foregroundServiceType="mediaPlayback"');
    expect(manifest).toContain('android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK');
    const gradle = readFileSync(repo('mobile/android/app/build.gradle'), 'utf8');
    expect(gradle).toContain(`applicationId "${ANDROID_PACKAGE}"`);
  });
});
