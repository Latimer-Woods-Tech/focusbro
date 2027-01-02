/**
 * Slice TB-2a (FB-MR-08): /me/ native-only Morning routine card & today-list >=1 unlock bridge.
 *
 * Wire protocol parity with Android FocusLockChannel.java + Routine.java:
 *  - Transport: window.focusLockNative.postMessage(JSON.stringify(payload)) <= 4096 bytes,
 *    replies on window.focusLockNative.onmessage or addEventListener('message', ...).
 *  - Allowed web ops ONLY: 'status', 'setRoutine', 'ticked'.
 *  - Native-only ops ('completeManual', 'skipToday', 'disable') MUST NEVER be sent by web.
 */
import { describe, it, expect, vi } from 'vitest';
import { scanDesignLaw } from '../design-law.js';
import {
  renderMePage,
  meCopySurface,
  morningRoutineHeadingCopy,
  morningRoutineSubcopy,
  morningRoutineTodayListHintCopy,
  morningRoutineSavedCopy,
} from '../me.js';
import {
  FOCUS_LOCK_MAX_BYTES,
  FOCUS_LOCK_MAX_STEPS,
  FOCUS_LOCK_MAX_LABEL,
  FOCUS_LOCK_ALLOWED_OPS,
  FOCUS_LOCK_FORBIDDEN_OPS,
  hasFocusLockBridge,
  isPrintableManualLabel,
  parseWakeTime,
  validateFocusLockPayload,
  postFocusLockMessage,
  emitTodayListTickIfSaved,
  mountMorningRoutineCard,
  NATIVE_BRIDGE_SCRIPT,
} from '../native-bridge.js';

function makeElement(id, tag = 'div', initial = {}) {
  const listeners = {};
  const classSet = new Set(initial.classes || []);
  const attrs = { ...(initial.attrs || {}) };
  return {
    id,
    tagName: tag.toUpperCase(),
    value: initial.value ?? '',
    checked: initial.checked ?? false,
    hidden: Boolean(initial.hidden),
    textContent: initial.textContent ?? '',
    innerHTML: '',
    disabled: false,
    attrs,
    classList: {
      add(...cs) { cs.forEach((c) => classSet.add(c)); },
      remove(...cs) { cs.forEach((c) => classSet.delete(c)); },
      contains(c) { return classSet.has(c); },
    },
    setAttribute(k, v) {
      attrs[k] = String(v);
      if (k === 'hidden') this.hidden = true;
    },
    removeAttribute(k) {
      delete attrs[k];
      if (k === 'hidden') this.hidden = false;
    },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k); },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    dispatch(type, extra = {}) {
      const ev = { type, preventDefault: vi.fn(), target: this, ...extra };
      (listeners[type] || []).forEach((fn) => fn(ev));
      return ev;
    },
  };
}

function makeStorage(backing = new Map()) {
  return {
    getItem(k) { return backing.has(k) ? backing.get(k) : null; },
    setItem(k, v) { backing.set(String(k), String(v)); },
    removeItem(k) { backing.delete(String(k)); },
    clear() { backing.clear(); },
  };
}

function makeRitualDom({ withBridge = true, useAddEventListener = false, localStorage = makeStorage() } = {}) {
  const els = {
    morningRoutineCard: makeElement('morningRoutineCard', 'div', {
      classes: ['card', 'hidden'],
      hidden: true,
      attrs: { hidden: '' },
    }),
    mrStatus: makeElement('mrStatus', 'span'),
    mrTime: makeElement('mrTime', 'input', { value: '07:30' }),
    mrTodayList: makeElement('mrTodayList', 'input', { checked: true }),
    mrTodayHint: makeElement('mrTodayHint', 'p', {
      textContent: 'Add one thing to today\u2019s list to finish this step.',
    }),
    mrManual1: makeElement('mrManual1', 'input', { value: '' }),
    mrManual2: makeElement('mrManual2', 'input', { value: '' }),
    mrForm: makeElement('mrForm', 'form'),
    mrSave: makeElement('mrSave', 'button'),
    mrMsg: makeElement('mrMsg', 'p', { classes: ['ok', 'hidden'] }),
    mrErr: makeElement('mrErr', 'p', { classes: ['err', 'hidden'] }),
  };

  const sent = [];
  const msgListeners = [];
  let focusLockNative;
  if (withBridge === true) {
    focusLockNative = {
      postMessage: vi.fn((raw) => { sent.push(raw); }),
      onmessage: null,
    };
    if (useAddEventListener) {
      focusLockNative.addEventListener = vi.fn((type, fn) => {
        if (type === 'message') msgListeners.push(fn);
      });
    }
  } else if (withBridge === 'broken') {
    focusLockNative = {}; // present object without postMessage
  }

  const win = {
    document: {
      getElementById(id) { return els[id] || null; },
    },
    localStorage,
    focusLockNative,
  };

  function reply(obj) {
    const data = typeof obj === 'string' ? obj : JSON.stringify(obj);
    const ev = { data };
    if (useAddEventListener && msgListeners.length) {
      msgListeners.forEach((fn) => fn(ev));
    }
    if (focusLockNative && typeof focusLockNative.onmessage === 'function') {
      focusLockNative.onmessage(ev);
    }
  }

  return { win, els, sent, reply, focusLockNative };
}

function extractFunction(source, name) {
  const sig = 'function ' + name + '(';
  const start = source.indexOf(sig);
  if (start === -1) throw new Error('function ' + name + ' not found in page');
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error('unbalanced braces extracting ' + name);
}

describe('FB-MR1 §5.5 Block 2 signed copy & Design Law compliance', () => {
  it('matches the exact signed Block 2 heading, subcopy, and today-list unlock hint', () => {
    expect(morningRoutineHeadingCopy()).toBe('Morning routine');
    expect(morningRoutineSubcopy()).toBe(
      'Pick your wake-up time and 1 to 3 quick steps to start your day on your terms. Nothing is locked — you can skip any morning or turn it off anytime.',
    );
    expect(morningRoutineTodayListHintCopy()).toBe(
      'Add one thing to today\u2019s list to finish this step.',
    );
  });

  it('enrolls all Morning routine copy in meCopySurface() and passes scanDesignLaw cleanly', () => {
    const surface = meCopySurface();
    expect(surface).toContain(morningRoutineHeadingCopy());
    expect(surface).toContain(morningRoutineSubcopy());
    expect(surface).toContain(morningRoutineTodayListHintCopy());
    expect(surface).toContain(morningRoutineSavedCopy());
    for (const s of [
      morningRoutineHeadingCopy(),
      morningRoutineSubcopy(),
      morningRoutineTodayListHintCopy(),
      morningRoutineSavedCopy(),
    ]) {
      expect(scanDesignLaw(s, { allowAdhd: false })).toEqual([]);
    }
  });

  it('renders the Morning routine card hidden by default on /me/ with exact Block 2 copy and optional 2nd/3rd word slots', () => {
    const html = renderMePage();
    expect(html).toContain('id="morningRoutineCard"');
    expect(html).toMatch(/id="morningRoutineCard"[^>]*hidden|hidden[^>]*id="morningRoutineCard"/);
    expect(html).toContain(morningRoutineHeadingCopy());
    expect(html).toContain(morningRoutineSubcopy());
    expect(html).toContain(morningRoutineTodayListHintCopy());
    expect(html).toContain('id="title2"');
    expect(html).toContain('id="title3"');
  });
});

describe('1. Desktop / regular web isolation (window.focusLockNative absent)', () => {
  it('keeps the Morning routine card completely hidden and makes zero bridge calls when absent', () => {
    const { win, els } = makeRitualDom({ withBridge: false });
    expect(hasFocusLockBridge(win)).toBe(false);
    const ctrl = mountMorningRoutineCard(win);
    expect(ctrl.active).toBe(false);
    expect(els.morningRoutineCard.hidden).toBe(true);
    expect(els.morningRoutineCard.classList.contains('hidden')).toBe(true);
  });

  it('keeps the card hidden and makes zero calls when focusLockNative lacks postMessage', () => {
    const { win, els } = makeRitualDom({ withBridge: 'broken' });
    expect(hasFocusLockBridge(win)).toBe(false);
    const ctrl = mountMorningRoutineCard(win);
    expect(ctrl.active).toBe(false);
    expect(els.morningRoutineCard.hidden).toBe(true);
    expect(els.morningRoutineCard.classList.contains('hidden')).toBe(true);
    expect(postFocusLockMessage(win, { op: 'status' })).toEqual({ ok: false, error: 'unavailable' });
  });
});

describe('2. Native /me/ Morning routine card status hydration & setRoutine', () => {
  it('reveals the card, requests { op: "status" } on load, and hydrates wake-up time and steps via onmessage', () => {
    const { win, els, sent, reply } = makeRitualDom({ withBridge: true });
    const ctrl = mountMorningRoutineCard(win);
    expect(ctrl.active).toBe(true);
    expect(els.morningRoutineCard.hidden).toBe(false);
    expect(els.morningRoutineCard.classList.contains('hidden')).toBe(false);
    expect(sent.map((s) => JSON.parse(s))).toEqual([{ op: 'status' }]);

    // Draft a custom manual label locally; status() from FocusLockChannel omits manual labels for privacy.
    els.mrManual1.value = 'Drink water';
    reply({
      available: true,
      on: true,
      hour: 6,
      minute: 45,
      steps: [
        { kind: 'today-list', done: false },
        { kind: 'manual', done: true },
      ],
      skipped: false,
    });

    expect(els.mrTime.value).toBe('06:45');
    expect(els.mrTodayList.checked).toBe(true);
    expect(els.mrManual1.value).toBe('Drink water'); // preserved despite status omitting label!
    expect(els.mrStatus.textContent).toContain('06:45');
    expect(els.mrStatus.textContent).toContain('1 of 2');
  });

  it('supports replies delivered via addEventListener("message", ...) without duplicate side effects', () => {
    const { win, els, reply } = makeRitualDom({ withBridge: true, useAddEventListener: true });
    mountMorningRoutineCard(win);
    reply({
      available: true,
      on: true,
      hour: 8,
      minute: 5,
      steps: [{ kind: 'manual', done: false }],
      skipped: true,
    });
    expect(els.mrTime.value).toBe('08:05');
    expect(els.mrTodayList.checked).toBe(false);
    expect(els.mrStatus.textContent.toLowerCase()).toContain('skipped');
  });

  it('submits a valid setRoutine payload and displays a calm saved state when native replies', () => {
    const { win, els, sent, reply } = makeRitualDom({ withBridge: true });
    mountMorningRoutineCard(win);
    // Drain initial startup { op: 'status' } reply in FIFO order before submitting setRoutine.
    reply({ available: true, on: false });
    sent.length = 0;

    els.mrTime.value = '07:15';
    els.mrTodayList.checked = true;
    els.mrManual1.value = '  Drink a glass of water  ';
    els.mrManual2.value = 'Stretch 2 min';
    els.mrForm.dispatch('submit');

    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0])).toEqual({
      op: 'setRoutine',
      hour: 7,
      minute: 15,
      steps: [
        { kind: 'today-list', label: '' },
        { kind: 'manual', label: 'Drink a glass of water' },
        { kind: 'manual', label: 'Stretch 2 min' },
      ],
    });
    // Saved message waits for the setRoutine reply from native.
    expect(els.mrMsg.classList.contains('hidden')).toBe(true);

    reply({
      available: true,
      on: true,
      hour: 7,
      minute: 15,
      steps: [
        { kind: 'today-list', done: false },
        { kind: 'manual', done: false },
        { kind: 'manual', done: false },
      ],
      skipped: false,
    });
    expect(els.mrMsg.classList.contains('hidden')).toBe(false);
    expect(els.mrMsg.textContent).toBe(morningRoutineSavedCopy());
  });

  it('never writes manual labels to WebView localStorage (backup/transfer leak prevention), scrubs any legacy key, and blocks silent deletion across /me/ reloads', () => {
    function runReloadAndPrivacyScenario(mountFn) {
      const backing = new Map([['fb_mr_manual_labels', '["Legacy leaked label"]']]);
      const sharedStorage = makeStorage(backing);
      const setItemSpy = vi.spyOn(sharedStorage, 'setItem');

      // Session 1: mount scrubs any legacy localStorage cache, and saving "Take medication"
      // writes ZERO bytes to WebView localStorage (preventing Android cloud-backup / transfer leaks).
      const s1 = makeRitualDom({ withBridge: true, localStorage: sharedStorage });
      mountFn(s1.win, s1.els);
      expect([...backing.entries()]).toEqual([]);
      s1.reply({ available: true, on: false });
      s1.sent.length = 0;

      s1.els.mrTime.value = '07:15';
      s1.els.mrTodayList.checked = true;
      s1.els.mrManual1.value = 'Take medication';
      s1.els.mrForm.dispatch('submit');
      s1.reply({
        available: true,
        on: true,
        hour: 7,
        minute: 15,
        steps: [
          { kind: 'today-list', done: false },
          { kind: 'manual', done: false },
        ],
        skipped: false,
      });
      expect(setItemSpy).not.toHaveBeenCalled();
      expect([...backing.entries()]).toEqual([]);

      // Within the same live session, changing wake time preserves the live input cleanly.
      s1.sent.length = 0;
      s1.els.mrTime.value = '06:45';
      s1.els.mrForm.dispatch('submit');
      expect(s1.sent).toHaveLength(1);
      expect(JSON.parse(s1.sent[0])).toEqual({
        op: 'setRoutine',
        hour: 6,
        minute: 45,
        steps: [
          { kind: 'today-list', label: '' },
          { kind: 'manual', label: 'Take medication' },
        ],
      });
      expect(setItemSpy).not.toHaveBeenCalled();
      expect([...backing.entries()]).toEqual([]);

      // Session 2 (reload with blank DOM inputs; native RoutineStore holds 2 manual steps,
      // and status intentionally omits labels for privacy):
      // changing ONLY wake time with blank inputs MUST NOT silently delete the manual steps!
      const s2 = makeRitualDom({ withBridge: true, localStorage: sharedStorage });
      mountFn(s2.win, s2.els);
      s2.reply({
        available: true,
        on: true,
        hour: 6,
        minute: 45,
        steps: [
          { kind: 'today-list', done: false },
          { kind: 'manual', done: false },
          { kind: 'manual', done: false },
        ],
        skipped: false,
      });
      expect(s2.els.mrManual1.value).toBe('');
      s2.sent.length = 0;

      // Tap 1 with 0 typed steps: blocked with replace warning!
      s2.els.mrTime.value = '06:30';
      s2.els.mrForm.dispatch('submit');
      expect(s2.sent).toEqual([]);
      expect(s2.els.mrErr.classList.contains('hidden')).toBe(false);

      // Typing 1 of 2 steps changes the step count, so Tap 2 STILL warns before dropping step 2!
      s2.els.mrManual1.value = 'Take medication';
      s2.els.mrForm.dispatch('submit');
      expect(s2.sent).toEqual([]);
      expect(s2.els.mrErr.classList.contains('hidden')).toBe(false);

      // Re-entering both custom steps saves immediately without losing either step,
      // and still writes ZERO bytes to WebView localStorage.
      s2.els.mrManual2.value = 'Drink water';
      s2.els.mrForm.dispatch('submit');
      expect(s2.sent).toHaveLength(1);
      expect(JSON.parse(s2.sent[0]).steps).toEqual([
        { kind: 'today-list', label: '' },
        { kind: 'manual', label: 'Take medication' },
        { kind: 'manual', label: 'Drink water' },
      ]);
      expect(setItemSpy).not.toHaveBeenCalled();
      expect([...backing.entries()]).toEqual([]);
    }

    runReloadAndPrivacyScenario((win) => mountMorningRoutineCard(win));

    const html = renderMePage();
    const pushOpSrc = extractFunction(html, 'pushFocusLockOp');
    const shiftOpSrc = extractFunction(html, 'shiftFocusLockOp');
    const hasPendingSrc = extractFunction(html, 'hasPendingSetRoutine');
    const initSrc = extractFunction(html, 'initMorningRoutine');
    runReloadAndPrivacyScenario((win, els) => {
      const fn = new Function(
        'window', 'el', 'show', 'hide',
        `${pushOpSrc}\n${shiftOpSrc}\n${hasPendingSrc}\n(${initSrc})();`,
      );
      fn(
        win,
        (id) => els[id] || null,
        (node) => node && node.classList.remove('hidden'),
        (node) => node && node.classList.add('hidden'),
      );
    });
  });

  it('never falsely acknowledges setRoutine on a delayed initial status reply before a setRoutine error or success (both mountMorningRoutineCard and inline /me/ script)', () => {
    function runDelayedStatusScenario(mountFn) {
      const { win, els, sent, reply } = makeRitualDom({ withBridge: true });
      mountFn(win, els);
      // Initial { op: 'status' } was sent, but its reply has NOT arrived yet.
      expect(sent.map((s) => JSON.parse(s))).toEqual([{ op: 'status' }]);

      // User edits wake-up time to 06:45 and submits setRoutine before initial status returns.
      els.mrTime.value = '06:45';
      els.mrTodayList.checked = true;
      els.mrManual1.value = 'Drink water';
      els.mrForm.dispatch('submit');
      expect(sent.map((s) => JSON.parse(s).op)).toEqual(['status', 'setRoutine']);

      // Delayed initial status reply arrives FIRST (even carrying an active routine):
      // MUST NOT show "Saved" and MUST NOT clobber the user's in-flight 06:45 input.
      reply({
        available: true,
        on: true,
        hour: 7,
        minute: 30,
        steps: [{ kind: 'today-list', done: false }],
        skipped: false,
      });
      expect(els.mrMsg.classList.contains('hidden')).toBe(true);
      expect(els.mrTime.value).toBe('06:45');

      // Now the actual setRoutine reply arrives with an error -> shows mrErr, never mrMsg!
      reply({ available: true, error: 'invalid' });
      expect(els.mrMsg.classList.contains('hidden')).toBe(true);
      expect(els.mrErr.classList.contains('hidden')).toBe(false);

      // Submit again; when the matching setRoutine reply arrives, mrMsg shows and mrErr hides.
      els.mrForm.dispatch('submit');
      reply({
        available: true,
        on: true,
        hour: 6,
        minute: 45,
        steps: [
          { kind: 'today-list', done: false },
          { kind: 'manual', done: false },
        ],
        skipped: false,
      });
      expect(els.mrErr.classList.contains('hidden')).toBe(true);
      expect(els.mrMsg.classList.contains('hidden')).toBe(false);
      expect(els.mrMsg.textContent).toBe(morningRoutineSavedCopy());

      // Two rapid consecutive saves with different values (06:45 -> 07:20) before either replies:
      // first reply must NOT clear the second save's spec or show an error when the second reply succeeds!
      els.mrTime.value = '06:45';
      els.mrForm.dispatch('submit');
      els.mrTime.value = '07:20';
      els.mrForm.dispatch('submit');

      // First save's reply arrives while second save is still in flight
      reply({
        available: true,
        on: true,
        hour: 6,
        minute: 45,
        steps: [
          { kind: 'today-list', done: false },
          { kind: 'manual', done: false },
        ],
        skipped: false,
      });
      expect(els.mrTime.value).toBe('07:20'); // second save's input not clobbered
      expect(els.mrErr.classList.contains('hidden')).toBe(true);

      // Second save's reply arrives -> matches 07:20 and displays calm Saved message without error!
      reply({
        available: true,
        on: true,
        hour: 7,
        minute: 20,
        steps: [
          { kind: 'today-list', done: false },
          { kind: 'manual', done: false },
        ],
        skipped: false,
      });
      expect(els.mrTime.value).toBe('07:20');
      expect(els.mrErr.classList.contains('hidden')).toBe(true);
      expect(els.mrMsg.classList.contains('hidden')).toBe(false);
      expect(els.mrMsg.textContent).toBe(morningRoutineSavedCopy());
    }

    // 1. Verify native-bridge.js mountMorningRoutineCard
    runDelayedStatusScenario((win) => mountMorningRoutineCard(win));

    // 2. Verify inline /me/ initMorningRoutine() rendered by renderMePage()
    const html = renderMePage();
    const pushOpSrc = extractFunction(html, 'pushFocusLockOp');
    const shiftOpSrc = extractFunction(html, 'shiftFocusLockOp');
    const hasPendingSrc = extractFunction(html, 'hasPendingSetRoutine');
    const initSrc = extractFunction(html, 'initMorningRoutine');
    runDelayedStatusScenario((win, els) => {
      const fn = new Function(
        'window', 'el', 'show', 'hide',
        `${pushOpSrc}\n${shiftOpSrc}\n${hasPendingSrc}\n(${initSrc})();`,
      );
      fn(
        win,
        (id) => els[id] || null,
        (node) => node && node.classList.remove('hidden'),
        (node) => node && node.classList.add('hidden'),
      );
    });
  });

  it('rejects invalid form inputs client-side without calling postMessage', () => {
    const { win, els, sent } = makeRitualDom({ withBridge: true });
    mountMorningRoutineCard(win);
    sent.length = 0;

    // 0 steps selected (today-list unchecked, both manual inputs empty)
    els.mrTodayList.checked = false;
    els.mrManual1.value = '';
    els.mrManual2.value = '   ';
    els.mrForm.dispatch('submit');
    expect(sent).toEqual([]);
    expect(els.mrErr.classList.contains('hidden')).toBe(false);

    // >60-char manual step even when today-list is checked
    els.mrTodayList.checked = true;
    els.mrManual1.value = 'x'.repeat(61);
    els.mrForm.dispatch('submit');
    expect(sent).toEqual([]);

    // Non-printable control character in manual step
    els.mrManual1.value = 'Drink\x07water';
    els.mrForm.dispatch('submit');
    expect(sent).toEqual([]);
  });
});

describe('3. Wire validation parity with Routine.java + FocusLockChannel.java', () => {
  it('enforces exact protocol constants', () => {
    expect(FOCUS_LOCK_MAX_BYTES).toBe(4096);
    expect(FOCUS_LOCK_MAX_STEPS).toBe(3);
    expect(FOCUS_LOCK_MAX_LABEL).toBe(60);
    expect(FOCUS_LOCK_ALLOWED_OPS).toEqual(['status', 'setRoutine', 'ticked']);
    expect(FOCUS_LOCK_FORBIDDEN_OPS).toEqual(['completeManual', 'skipToday', 'disable']);
  });

  it('accepts boundary valid values (00:00, 23:59, 1..60 printable ASCII chars, 1..3 steps)', () => {
    expect(parseWakeTime('00:00')).toEqual({ hour: 0, minute: 0 });
    expect(parseWakeTime('23:59')).toEqual({ hour: 23, minute: 59 });
    expect(isPrintableManualLabel('A')).toBe(true);
    expect(isPrintableManualLabel('~'.repeat(60))).toBe(true);

    const res = validateFocusLockPayload({
      op: 'setRoutine',
      hour: 0,
      minute: 59,
      steps: [
        { kind: 'today-list', label: '' },
        { kind: 'manual', label: 'A' },
        { kind: 'manual', label: 'B'.repeat(60) },
      ],
    });
    expect(res.ok).toBe(true);
  });

  it('rejects out-of-range hour/minute, 0 steps, >3 steps, duplicate today-list, and non-empty today-list label', () => {
    const validStep = [{ kind: 'today-list', label: '' }];
    expect(validateFocusLockPayload({ op: 'setRoutine', hour: -1, minute: 0, steps: validStep }).ok).toBe(false);
    expect(validateFocusLockPayload({ op: 'setRoutine', hour: 24, minute: 0, steps: validStep }).ok).toBe(false);
    expect(validateFocusLockPayload({ op: 'setRoutine', hour: 7.5, minute: 0, steps: validStep }).ok).toBe(false);
    expect(validateFocusLockPayload({ op: 'setRoutine', hour: 7, minute: -1, steps: validStep }).ok).toBe(false);
    expect(validateFocusLockPayload({ op: 'setRoutine', hour: 7, minute: 60, steps: validStep }).ok).toBe(false);
    expect(validateFocusLockPayload({ op: 'setRoutine', hour: 7, minute: 30, steps: [] }).ok).toBe(false);
    expect(validateFocusLockPayload({
      op: 'setRoutine',
      hour: 7,
      minute: 30,
      steps: [
        { kind: 'today-list', label: '' },
        { kind: 'manual', label: 'One' },
        { kind: 'manual', label: 'Two' },
        { kind: 'manual', label: 'Three' },
      ],
    }).ok).toBe(false);
    expect(validateFocusLockPayload({
      op: 'setRoutine',
      hour: 7,
      minute: 30,
      steps: [
        { kind: 'today-list', label: '' },
        { kind: 'today-list', label: '' },
      ],
    }).ok).toBe(false);
    expect(validateFocusLockPayload({
      op: 'setRoutine',
      hour: 7,
      minute: 30,
      steps: [{ kind: 'today-list', label: 'not empty' }],
    }).ok).toBe(false);
  });

  it('rejects empty, >60-char, control-char, and non-ASCII manual labels', () => {
    for (const bad of ['', '   ', 'a'.repeat(61), 'hi\n', 'hi\tthere', 'nul\x00byte', 'del\x7fchar', 'emoji 🚀']) {
      expect(isPrintableManualLabel(bad), `expected false for ${JSON.stringify(bad)}`).toBe(false);
      expect(validateFocusLockPayload({
        op: 'setRoutine',
        hour: 7,
        minute: 30,
        steps: [{ kind: 'manual', label: bad }],
      }).ok).toBe(false);
    }
  });

  it('rejects payloads > 4096 bytes before calling postMessage', () => {
    const { win, sent } = makeRitualDom({ withBridge: true });
    const huge = {
      op: 'setRoutine',
      hour: 7,
      minute: 30,
      steps: [{ kind: 'today-list', label: '' }],
      padding: 'x'.repeat(4200),
    };
    const res = postFocusLockMessage(win, huge);
    expect(res).toEqual({ ok: false, error: 'too-large' });
    expect(sent).toEqual([]);
  });

  it('forbids native-only ops (completeManual, skipToday, disable) and never ships them in web code', () => {
    const { win, sent } = makeRitualDom({ withBridge: true });
    for (const op of ['completeManual', 'skipToday', 'disable', 'turnOff', '']) {
      const res = postFocusLockMessage(win, { op });
      expect(res.ok, `op ${op} must be rejected`).toBe(false);
    }
    expect(sent).toEqual([]);

    const meHtml = renderMePage();
    for (const forbidden of FOCUS_LOCK_FORBIDDEN_OPS) {
      const opLiteral = new RegExp(`["']${forbidden}["']`);
      expect(meHtml).not.toMatch(opLiteral);
      expect(NATIVE_BRIDGE_SCRIPT).not.toMatch(opLiteral);
    }
  });
});

describe('4. >=1 today-list commitment save emits dateless { op: "ticked" }', () => {
  it('emitTodayListTickIfSaved emits dateless { op: "ticked" } only on ok response with >=1 non-empty title', () => {
    const { win, sent } = makeRitualDom({ withBridge: true });

    // Empty / whitespace-only -> never emits
    expect(emitTodayListTickIfSaved(win, ['   ', ''], true)).toEqual({ ticked: false, count: 0 });
    expect(sent).toEqual([]);

    // Failed HTTP save -> never emits
    expect(emitTodayListTickIfSaved(win, ['Start the taxes'], false)).toEqual({ ticked: false, count: 1 });
    expect(sent).toEqual([]);

    // >= 1 non-empty commitment saved -> emits dateless { op: 'ticked' }
    expect(emitTodayListTickIfSaved(win, ['Start the taxes'], true)).toEqual({ ticked: true, count: 1 });
    expect(sent.map((s) => JSON.parse(s))).toEqual([{ op: 'ticked' }]);
    expect(Object.keys(JSON.parse(sent[0]))).toEqual(['op']);
  });

  it('real /me/ giveWord() flow emits { op: "ticked" } on >=1 saved commitment (single or multi-slot) and never on empty/failed saves', async () => {
    const html = renderMePage();
    const collectEntriesSrc = extractFunction(html, 'collectWordEntries');
    const collectSrc = extractFunction(html, 'collectWordTitles');
    const pushOpSrc = extractFunction(html, 'pushFocusLockOp');
    const notifySrc = extractFunction(html, 'notifyMorningRoutineTicked');
    const giveWordSrc = extractFunction(html, 'giveWord');

    function harness({ withBridge = true, httpOk = true, responses = null, titles = ['Start the taxes', '', ''], when = 'in 30 min' } = {}) {
      const sent = [];
      const fetches = [];
      const dom = {
        title: makeElement('title', 'input', { value: titles[0] ?? '' }),
        title2: makeElement('title2', 'input', { value: titles[1] ?? '' }),
        title3: makeElement('title3', 'input', { value: titles[2] ?? '' }),
        startAt: makeElement('startAt', 'input', { value: when }),
        persona: makeElement('persona', 'select', { value: 'ally' }),
        channel: makeElement('channel', 'select', { value: 'text' }),
        repeat: makeElement('repeat', 'select', { value: 'none' }),
        commitMsg: makeElement('commitMsg', 'p', { classes: ['hidden'] }),
        commitErr: makeElement('commitErr', 'p', { classes: ['hidden'] }),
        carryNote: makeElement('carryNote', 'p', { classes: ['hidden'] }),
      };
      const win = withBridge
        ? { focusLockNative: { postMessage: (s) => sent.push(JSON.parse(s)) } }
        : {};
      let callIdx = 0;
      const fakeFetch = vi.fn((url, init) => {
        fetches.push({ url, body: JSON.parse(init.body) });
        const stepSpec = Array.isArray(responses) ? responses[callIdx] : null;
        callIdx += 1;
        if (stepSpec && typeof stepSpec.customPromise === 'object' && stepSpec.customPromise !== null) {
          return stepSpec.customPromise;
        }
        if (stepSpec && stepSpec.reject) {
          return Promise.reject(
            stepSpec.reject instanceof Error ? stepSpec.reject : new Error(String(stepSpec.reject)),
          );
        }
        const ok = stepSpec ? Boolean(stepSpec.ok) : httpOk;
        const body = stepSpec && stepSpec.body
          ? stepSpec.body
          : (ok ? { message: 'Got it' } : { error: 'Server error' });
        return Promise.resolve({
          ok,
          status: ok ? 201 : 500,
          json: () => Promise.resolve(body),
        });
      });

      const submitForm = () => {
        // Enforce browser native HTML5 `required` constraint on #title + #startAt!
        if (!dom.title.value.trim() || !dom.startAt.value.trim()) {
          return Promise.reject(new Error('Native HTML5 required validation blocked form submit'));
        }
        return invoke();
      };

      const invoke = () => {
        const run = new Function(
          'window', 'el', 'show', 'hide', 'fetch', 'authHeaders',
          'ANONYMOUS', 'startGuest', 'ATTRIBUTION',
          'loadStreak', 'loadList', 'loadKept', 'loadConsent', 'ensurePush',
          `${collectEntriesSrc}\n${collectSrc}\n${pushOpSrc}\n${notifySrc}\n${giveWordSrc}\nreturn giveWord();`,
        );
        return run(
          win,
          (id) => dom[id] || null,
          (node) => node && node.classList.remove('hidden'),
          (node) => node && node.classList.add('hidden'),
          fakeFetch,
          () => ({ 'Content-Type': 'application/json' }),
          false,
          () => Promise.resolve(),
          {},
          () => {},
          () => {},
          () => {},
          () => {},
          () => {},
        );
      };
      return { promise: invoke(), invoke, submitForm, sent, fetches, dom, setResponses: (next) => { responses = next; callIdx = 0; } };
    }

    // 1. Single commitment save -> 1 POST + 1 dateless { op: 'ticked' }
    const one = harness({ titles: ['Start the taxes', '', ''] });
    await one.promise;
    expect(one.fetches).toHaveLength(1);
    expect(one.fetches[0].body.title).toBe('Start the taxes');
    expect(one.sent).toEqual([{ op: 'ticked' }]);
    expect(one.dom.title.value).toBe('');

    // 2. Quick 2nd/3rd commitment slots -> 2 POSTs + 1 { op: 'ticked' }
    const two = harness({ titles: ['Drink water', 'Open tax folder', '   '] });
    await two.promise;
    expect(two.fetches.map((f) => f.body.title)).toEqual(['Drink water', 'Open tax folder']);
    expect(two.sent).toEqual([{ op: 'ticked' }]);
    expect(two.dom.title2.value).toBe('');

    // 3. Whitespace-only input -> 0 POSTs + 0 bridge calls
    const blank = harness({ titles: ['   ', '\t', ''] });
    await blank.promise;
    expect(blank.fetches).toEqual([]);
    expect(blank.sent).toEqual([]);
    expect(blank.dom.commitErr.textContent.length).toBeGreaterThan(0);

    // 4. Failed POST /api/commitments -> 0 bridge calls
    const failed = harness({ titles: ['Start the taxes', '', ''], httpOk: false });
    await failed.promise;
    expect(failed.fetches).toHaveLength(1);
    expect(failed.sent).toEqual([]);

    // 5. Desktop / regular web (no focusLockNative) -> saves commitment, 0 bridge calls
    const desktop = harness({ withBridge: false, titles: ['Start the taxes', '', ''] });
    await desktop.promise;
    expect(desktop.fetches).toHaveLength(1);
    expect(desktop.sent).toEqual([]);

    // 6. Partial multi-slot HTTP 500 (item A returns 201, item B returns 500):
    // emits { op: 'ticked' } immediately because >=1 item (A) saved, while compacting
    // unsaved item B upward into #title (satisfying browser HTML5 `required` on #title!),
    // clearing #title2, preserving #startAt, showing commitErr, and submitting ONLY B on retry.
    const partial = harness({
      titles: ['Drink water', 'Open tax folder', ''],
      responses: [
        { ok: true, body: { message: 'Got it' } },
        { ok: false, body: { error: 'Temporary D1 failure' } },
      ],
    });
    await partial.promise;
    expect(partial.fetches.map((f) => f.body.title)).toEqual(['Drink water', 'Open tax folder']);
    expect(partial.dom.title.value).toBe('Open tax folder'); // compacted into required #title!
    expect(partial.dom.title2.value).toBe(''); // cleared after compaction
    expect(partial.dom.startAt.value).toBe('in 30 min'); // whenText preserved for retry!
    expect(partial.dom.commitErr.classList.contains('hidden')).toBe(false);
    expect(partial.dom.commitErr.textContent).toContain('Temporary D1 failure');
    expect(partial.dom.commitMsg.classList.contains('hidden')).toBe(true);
    expect(partial.sent).toEqual([{ op: 'ticked' }]); // >=1 saved immediately emits ticked!

    // Retry via HTML5 required-checked form submission submits ONLY unsaved slot B
    partial.setResponses([{ ok: true, body: { message: 'Got it' } }]);
    await partial.submitForm();
    expect(partial.fetches).toHaveLength(3);
    expect(partial.fetches[2].body.title).toBe('Open tax folder');
    expect(partial.dom.title.value).toBe('');
    expect(partial.dom.title2.value).toBe('');
    expect(partial.dom.startAt.value).toBe('');
    expect(partial.dom.commitMsg.classList.contains('hidden')).toBe(false);
    expect(partial.sent).toEqual([{ op: 'ticked' }, { op: 'ticked' }]);

    // 7. Partial multi-slot network rejection (item A returns 201, item B's fetch() rejects):
    // emits ticked for saved item A, removes A, and compacts B into #title so retry never duplicates A!
    const netPartial = harness({
      titles: ['Take vitamins', 'Call accountant', ''],
      responses: [
        { ok: true, body: { message: 'Got it' } },
        { reject: new TypeError('Failed to fetch') },
      ],
    });
    await netPartial.promise;
    expect(netPartial.fetches.map((f) => f.body.title)).toEqual(['Take vitamins', 'Call accountant']);
    expect(netPartial.dom.title.value).toBe('Call accountant');
    expect(netPartial.dom.title2.value).toBe('');
    expect(netPartial.dom.commitErr.classList.contains('hidden')).toBe(false);
    expect(netPartial.dom.commitErr.textContent).toMatch(/offline/i);
    expect(netPartial.sent).toEqual([{ op: 'ticked' }]);

    netPartial.setResponses([{ ok: true, body: { message: 'Got it' } }]);
    await netPartial.submitForm();
    expect(netPartial.fetches.map((f) => f.body.title)).toEqual([
      'Take vitamins',
      'Call accountant',
      'Call accountant',
    ]);
    expect(netPartial.dom.title.value).toBe('');
    expect(netPartial.sent).toEqual([{ op: 'ticked' }, { op: 'ticked' }]);

    // 8. Hung/pending 2nd POST (item A returns 201, item B hangs indefinitely):
    // { op: 'ticked' } MUST emit immediately as soon as item A saves without waiting
    // for item B to settle, and must NOT emit a second tick when item B later settles.
    let resolveSecond;
    const secondPending = new Promise((resolve) => { resolveSecond = resolve; });
    const hung = harness({
      titles: ['Drink water', 'Slow network task', ''],
      responses: [
        { ok: true, body: { message: 'Got it' } },
        { customPromise: secondPending },
      ],
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(hung.fetches.map((f) => f.body.title)).toEqual(['Drink water', 'Slow network task']);
    expect(hung.sent).toEqual([{ op: 'ticked' }]);

    resolveSecond({ ok: true, status: 201, json: () => Promise.resolve({ message: 'Got it' }) });
    await hung.promise;
    expect(hung.sent).toEqual([{ op: 'ticked' }]);
  });
});
