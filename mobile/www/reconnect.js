/* Offline page Reconnect helpers. Classic script (no modules) so the WebView loads it
   with zero network. Pure decision + a small probe; offline.html owns the DOM wiring. */
(function (root) {
  var PROBE_URL = 'https://focusbro.net/health';
  var TIMEOUT_MS = 8000;

  // probe result -> what the page should do. Only an explicit ok navigates.
  var BACK_STATUS = 'Connection is back. Tap Reconnect when you are ready.';

  // superseded: an `online` event arrived while this check ran. A failed probe then
  // must not claim "still offline"; an ok probe still navigates (the person tapped).
  function decide(result, superseded) {
    if (result && result.ok === true) {
      return { navigate: true, status: 'Connected. Opening FocusBro…', enableButton: false };
    }
    if (superseded === true) {
      return { navigate: false, status: BACK_STATUS, enableButton: true };
    }
    return {
      navigate: false,
      status: 'Your phone still seems offline. Check your connection, then try again.',
      enableButton: true
    };
  }

  // Resolves {ok:true} or {ok:false, timedOut?}. Never rejects.
  // no-cors: the page runs from the app origin, and any response (opaque or not) proves reachability.
  function probe(fetchFn, timeoutMs) {
    var ms = timeoutMs || TIMEOUT_MS;
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var timedOut = false;
    var timer = setTimeout(function () { timedOut = true; if (ctl) ctl.abort(); }, ms);
    var done;
    try {
      done = Promise.resolve(fetchFn(PROBE_URL, {
        method: 'GET', mode: 'no-cors', cache: 'no-store', signal: ctl ? ctl.signal : undefined
      }));
    } catch (e) {
      done = Promise.reject(e);
    }
    return done.then(
      function () { clearTimeout(timer); return { ok: true }; },
      function () { clearTimeout(timer); return timedOut ? { ok: false, timedOut: true } : { ok: false }; }
    );
  }

  root.FBReconnect = { decide: decide, probe: probe, PROBE_URL: PROBE_URL, BACK_STATUS: BACK_STATUS, TIMEOUT_MS: TIMEOUT_MS };
})(globalThis);
