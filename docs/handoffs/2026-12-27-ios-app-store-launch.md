# Session Closeout — FocusBro Apple App Store Launch (`2026-12-27`)

- **Repo:** `Latimer-Woods-Tech/focusbro`
- **Target:** Apple App Store / TestFlight (`net.focusbro.app`, App ID `6826914386`, Team `22W56AM87W`)
- **Production Receipt:** TestFlight Build **`6a5d229e-147b-4e59-9906-9aa1b2636c48`** (`v0.1.0`, build `10045`) uploaded via [run `52187317439`](https://github.com/Latimer-Woods-Tech/focusbro/actions/runs/52187317439) on `main` @ `85c4e4dcf508ee1641e5f49540f47fa38f10a834`.

## Merged PRs
1. **PR #511** (`01c087c`) — `fix(mobile): ready FocusBro iOS for App Store archive signing, background audio, and export compliance`
   - Removed stale project-level `CODE_SIGN_IDENTITY = "iPhone Developer"` from `project.pbxproj`, set `TARGETED_DEVICE_FAMILY = 1` (iPhone-only v0.1.0), added `AVAudioSession .playback` in `AppDelegate.swift`, declared `ITSAppUsesNonExemptEncryption = false` in `Info.plist`, generated 6 opaque RGB `1290×2796` screenshots (`mobile/store/make-ios-screenshots.mjs`), and added `docs/IOS_LAUNCH.md`.
   - Law 7 (Codex): `VERDICT mobile-ios #511 c62d3c4a828a PASS clip-fixed`.
2. **PR #512** (`68db1bb`) — `feat(mobile): add iOS Now Playing, haptics, 3rd-word review bridge, and offline reset tools`
   - Added origin-pinned `FocusNativePolishBridge.swift` (Lock Screen `MPNowPlayingInfoCenter`, native haptics, foreground-only one-shot 3rd-kept-word `SKStoreReviewController`), wired `updateMediaSession()` in `public/index.html` (+ rebuilt `html.js` & `sw-source.js`) and `resolve()` in `api/src/me.js` (gated against `recorded: false`), and upgraded `mobile/www/offline.html` (deadline-based 25-min timer + 4-4-4-4 box breathing + ARIA live regions + `<main>` landmark).
   - Law 7 (Codex): `VERDICT mobile-ios #512 67be20631e98 PASS preset-sync-fixed`.

## Apple Developer & App Store Connect Receipts
- **Bundle ID:** `net.focusbro.app` (`5T3Q3YNAKV`) — `USERNOTIFICATIONS_TIMESENSITIVE` + `IN_APP_PURCHASE` enabled.
- **Registered Device:** `AL79VZTK77` (`ENABLED`, Team `22W56AM87W`) — unblocks `xcodebuild archive` automatic cloud signing for FocusBro, SELF:PRIME, and future iOS apps.
- **Draft Metadata Populated (unsubmitted `PREPARE_FOR_SUBMISSION`):**
  - App Info Localization (`7c874dff-1fca-4e0c-a5dc-4d17a00941c4`): Title, Subtitle, Privacy Policy URL.
  - Version Localization (`12d58fce-0a80-48da-8d6c-d65e5579071c`): Description, Keywords, Promotional Text, Support & Marketing URLs.
  - Categories (`78f8c632-b2ae-40a3-8509-ed3860bd12b0`): `PRODUCTIVITY` / `LIFESTYLE`.
  - Screenshot Set (`167c76ba-85bf-453e-a144-180a41c14dc2`, `APP_IPHONE_67`): 6/6 opaque RGB `1290×2796` PNGs uploaded.
  - App Review Detail (`b9f766b7-ffde-4945-9ee7-0cdab1066264`): `demoAccountRequired: false` + guest/account-deletion/audio/notification notes.

## Remaining Founder Actions
1. Finish console-only **App Privacy** nutrition labels (mirroring `PrivacyInfo.xcprivacy`), **Age Rating (4+)**, and **Pricing (Free)** in App Store Connect.
2. Test Build `10045` on iPhone via **TestFlight** (48–72h real-device verification of lock-screen soundscapes/radio, Time-Sensitive check-ins, haptics, and Morning Routine).
3. Attach Build `10045` to iOS v1.0 and submit for **App Store Review**.
4. *(Parallel / v0.2.0):* Submit Apple `FamilyControls` (Distribution) entitlement request for Phase 2 hard app-blocking (`TB-5`); decide StoreKit 2 IAP rollout (`$4.99/mo` / `$29.99/yr` + Founding Lifetime) and `metaphysics-vm` custom `.caf` earcons.
