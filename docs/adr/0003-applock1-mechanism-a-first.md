---
last_updated: "2026-12-08"
---

# ADR-0003: Ship APP-LOCK1 Mechanism A first (zero-permission native morning routine)

- **Status:** Accepted
- **Date:** 2026-12-08
- **Deciders:** Founder and implementation agent

## Context

FocusBro users asked for a morning routine on Android that nudges them toward
their first intentional steps of the day (for example, ticking one item on their
today list and completing one or two offline habits) before slipping into
reactive phone scrolling.

Two broad native mechanisms exist on Android:

1. **Mechanism A (nudge-only native routine, zero new permissions):** an
   ordinary scheduled notification and an offline native routine screen
   reachable at any time via a launcher shortcut, with an always-available
   "Skip today" and "Turn routine off" control, and nothing on the phone
   ever blocked or intercepted.
2. **Mechanism B / Phase 2 (app-shielding or device intervention):** intercepting
   other apps or taking over the screen via `BIND_ACCESSIBILITY_SERVICE`,
   `PACKAGE_USAGE_STATS`, `SYSTEM_ALERT_WINDOW`, or `USE_FULL_SCREEN_INTENT`.

Shipping app-shielding before cohort validation carries disproportionate product,
privacy, security, and Google Play policy risk:

- Google Play restricts `AccessibilityService`, `PACKAGE_USAGE_STATS`,
  `SYSTEM_ALERT_WINDOW`, and `USE_FULL_SCREEN_INTENT` (Android 14+) to narrowly
  justified core-functionality declarations with prominent disclosure review;
- observing foreground package transitions creates sensitive behavioral data
  that FocusBro does not need to prove whether a morning ritual helps; and
- Capacitor's default generic plugin bridge accepts `https://localhost` alongside
  the remote origin and falls back to `addJavascriptInterface` if listener setup
  fails, which is too wide a trust boundary for native routine state.

## Decision

Ship **Mechanism A first** (`APP-LOCK1` S0) in [mobile/android](../../mobile/android)
and gate any Phase 2 app-shielding work behind real cohort evidence:

1. **Zero new Android permissions:** keep [AndroidManifest.xml](../../mobile/android/app/src/main/AndroidManifest.xml)
   at its exact existing baseline permissions. Do not request
   `USE_FULL_SCREEN_INTENT`, `SYSTEM_ALERT_WINDOW`, `PACKAGE_USAGE_STATS`, or
   `BIND_ACCESSIBILITY_SERVICE`. Every `focuslock` manifest component
   (`RoutineActivity`, `RoutineAlarm`, `BootReceiver`) is `android:exported="false"`,
   and every `PendingIntent` uses `FLAG_IMMUTABLE`.
2. **Device-only, today-only storage:** store the routine definition (1–3 steps,
   at most one `today-list` step, manual step labels 1–60 printable characters)
   and today's completion state in a single app-private `SharedPreferences`
   file (`focuslock`) via [RoutineStore.java](../../mobile/android/app/src/main/java/net/focusbro/app/focuslock/RoutineStore.java).
   Exclude `focuslock.xml` from both cloud backup
   ([focuslock_backup_rules.xml](../../mobile/android/app/src/main/res/xml/focuslock_backup_rules.xml))
   and Android 12+ cloud/device-transfer extraction
   ([focuslock_extraction_rules.xml](../../mobile/android/app/src/main/res/xml/focuslock_extraction_rules.xml)).
   Roll completion state on any local date change (forward or backward) so only
   today's completion is retained, and delete the entire store when turned off.
3. **Origin-pinned `WebMessageListener` channel:** expose web access exclusively
   through [FocusLockChannel.java](../../mobile/android/app/src/main/java/net/focusbro/app/focuslock/FocusLockChannel.java),
   registered via `WebViewCompat.addWebMessageListener` for the exact origin
   `https://focusbro.net` in the main frame only, with a 4096-byte message cap.
   Declare zero `@PluginMethod` routes on [FocusLockInstaller.java](../../mobile/android/app/src/main/java/net/focusbro/app/focuslock/FocusLockInstaller.java)
   and never call `addJavascriptInterface`; if `WEB_MESSAGE_LISTENER` is
   unsupported or throws, fail closed with no web bridge. Limit web operations
   to `status`, `setRoutine`, and a dateless `ticked` signal (date stamped
   natively; manual step labels are never echoed back to the web page).
4. **Always-available native skip and off:** keep `completeManual`, `skipToday`,
   and `disable` native-only inside [RoutineActivity.java](../../mobile/android/app/src/main/java/net/focusbro/app/focuslock/RoutineActivity.java),
   which works offline with zero WebView dependency and is always reachable via
   the static launcher shortcut ([shortcuts.xml](../../mobile/android/app/src/main/res/xml/shortcuts.xml))
   even when notification or exact-alarm permissions are denied.
5. **Cohort gate before Phase 2 app-shielding:** do not build or request
   permissions for Phase 2 app-shielding unless Mechanism A cohort usage
   demonstrates sustained morning-routine adoption and a clear unmet need for
   harder friction, followed by a dedicated privacy, security, Google Play
   policy review, and founder sign-off in a superseding ADR.

## Consequences

- **Positive:** zero Play Console sensitive-permission declarations or policy
  blockers; zero cross-app surveillance data; routine data never leaves the
  device via cloud backup, device transfer, or FocusBro servers.
- **Positive:** the user can never be locked out of their phone or trapped by a
  broken WebView/network state — nothing is blocked, and native "Skip today" and
  "Turn routine off" work offline from the app icon long-press shortcut.
- **Cost:** Mechanism A relies on voluntary follow-through from an ordinary
  notification and `/me` morning ritual card rather than blocking distracting
  apps.
- **Risk accepted:** WebViews lacking `WEB_MESSAGE_LISTENER` receive no web
  configuration bridge (fail closed), leaving the native screen showing that the
  routine is off rather than falling back to an unauthenticated JS bridge.

## Verification

- Vitest contract suite ([android-applock1-contract.test.js](../../api/src/__tests__/android-applock1-contract.test.js))
  verifies zero new manifest permissions, `android:exported="false"` on every
  `focuslock` component, cloud-backup and device-transfer exclusion rules,
  `https://focusbro.net` main-frame origin pinning, 4096-byte cap, rejection of
  `completeManual` / `skipToday` / `disable` on the web channel, absence of
  `@PluginMethod` / `addJavascriptInterface` / `setFullScreenIntent`, and
  `FLAG_IMMUTABLE` on every `PendingIntent`.
- Android JVM unit tests (`RoutineTest`, `RoutineStoreTest`,
  `FocusLockChannelTest`, `ManifestContractTest`) verify routine bounds,
  clock-change/day-rollover expiry, store wipe on off, origin/frame rejection
  (`https://localhost`, `http://`, subframes), and manifest/source contracts.
- Unsigned Android PR build (`android-release.yml` `unsigned` job) compiles
  `mobile/android` on pull requests touching `mobile/**`.
