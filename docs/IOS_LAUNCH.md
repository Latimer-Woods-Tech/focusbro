---
verified: "2026-12-27"
verified_by: agent (live App Store Connect API read-back + GitHub Actions signed TestFlight run 52187317439)
last_updated: "2026-12-27"
---

# FocusBro on the Apple App Store: from build to submission

Bundle ID **`net.focusbro.app`** (`5T3Q3YNAKV`) · Apple Team ID **`22W56AM87W`** · App Store Connect App ID **`6826914386`** · **v0.1.0 iPhone-only (`TARGETED_DEVICE_FAMILY = 1`)**.

## Status (2026-12-27)

- [x] **Bundle ID & Capabilities:** `net.focusbro.app` (`5T3Q3YNAKV`) registered on Team `22W56AM87W` with `USERNOTIFICATIONS_TIMESENSITIVE` and `IN_APP_PURCHASE`.
- [x] **Team Device Prerequisite:** Registered iOS device `AL79VZTK77` (`ENABLED`) on Team `22W56AM87W`, unblocking `xcodebuild archive` automatic cloud signing across the org.
- [x] **App Store Connect Draft (`6826914386`, iOS v1.0 `PREPARE_FOR_SUBMISSION`):**
  - Name: `FocusBro: Focus & Check-Ins` · Subtitle: `Calm ADHD focus & check-ins`
  - Categories: `PRODUCTIVITY` (primary), `LIFESTYLE` (secondary) · Copyright: `© 2026 Latimer Woods Tech`
  - Description (`full_description.txt`), keywords, Support URL (`https://focusbro.net/contact.html`), Marketing URL (`https://focusbro.net/`), Privacy Policy URL (`https://focusbro.net/privacy.html`)
  - 6.9"/6.7" iPhone Screenshots (`APP_IPHONE_67`, set `167c76ba-85bf-453e-a144-180a41c14dc2`): all 6 `1290×2796` opaque RGB PNGs uploaded from `mobile/store/graphics/ios-6.9/`
  - App Review Information (`b9f766b7-ffde-4945-9ee7-0cdab1066264`): `demoAccountRequired: false` + reviewer walkthrough note
- [x] **First TestFlight Build Uploaded:** Workflow run [`52187317439`](https://github.com/Latimer-Woods-Tech/focusbro/actions/runs/52187317439) (`main` @ `85c4e4dcf508ee1641e5f49540f47fa38f10a834`) → App Store Connect Build **`6a5d229e-147b-4e59-9906-9aa1b2636c48`** (`v0.1.0`, build `10045`, `ITSAppUsesNonExemptEncryption = false`).
- [ ] **Remaining Founder Steps (One-Way Doors):**
  1. Complete **App Privacy** nutrition labels (match `PrivacyInfo.xcprivacy`: No tracking; Linked for App Functionality: Email, User ID, Phone Number, Other User Content, Purchase History; Linked for Analytics: Product Interaction) and **Age Rating** (**4+**) + **Pricing** (**Free**) in App Store Connect.
  2. Install Build `10045` via **TestFlight** on your iPhone (48–72h live check of lock-screen audio + Now Playing, Time-Sensitive check-ins, haptics, and Morning Routine).
  3. Attach Build `10045` to iOS Version `1.0` and click **Submit for Review**.

## Locked v0.1.0 vs. v0.2.0 Scope

- **v0.1.0 (Shipped to TestFlight):** iPhone-only (`TARGETED_DEVICE_FAMILY = 1`), 100% Free inside iOS (`html[data-native-app]` hides `.pro-buy`, `.pro-framing`, `#medCard`; Pro `$9.99` one-time stays web-only at `focusbro.net/pro/`), Morning Routine Mechanism A + Apple Shortcuts guide, `AVAudioSession .playback`, Lock Screen `MPNowPlayingInfoCenter`, native haptics, foreground-only one-shot 3rd-kept-word `SKStoreReviewController`, and zero-network `offline.html`.
- **v0.2.0 (Deferred):** Apple `FamilyControls` / `ManagedSettings` / `DeviceActivity` hard app-blocking (`TB-5`), native StoreKit 2 IAP (`$4.99/mo` / `$29.99/yr` + Founding Lifetime), `metaphysics-vm` custom `.caf` non-startle earcons & break-bell fade, cross-device APNs/FCM push (`#501`), Universal Links (`apple-app-site-association`), and iPad support.

## Dispatching Future TestFlight Builds

```bash
SHA=$(git rev-parse origin/main)
gh workflow run ios-release.yml -R Latimer-Woods-Tech/focusbro --ref main \
  -f mode=signed -f expected_sha="$SHA" -f skip_upload=false
```
