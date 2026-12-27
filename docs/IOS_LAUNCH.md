---
verified: "2026-12-27"
verified_by: agent (Vitest iOS contract tests, ios-release-guard harness, project.pbxproj / Info.plist / AppDelegate / PrivacyInfo audit)
last_updated: "2026-12-27"
---

# FocusBro on the Apple App Store: from build to submission

Bundle ID **`net.focusbro.app`** · Apple Team ID **`22W56AM87W`** · Capacitor 8 iOS shell (`mobile/ios/`).

## What is already wired in this repo

- **Native shell & capabilities:** `mobile/ios/` (SPM), Time-Sensitive local notifications (`App.entitlements`), background audio (`UIBackgroundModes = audio` + `AVAudioSession` `.playback` in `AppDelegate.swift`), native SwiftUI Morning Routine (`RoutineView.swift`, `RoutineStore.swift`, `FocusLockBridge.swift`), `focusbro://routine` URL scheme, Home Screen Quick Action, and `ITSAppUsesNonExemptEncryption = false` in `Info.plist`.
- **Privacy manifest:** `mobile/ios/App/App/PrivacyInfo.xcprivacy` (registered in `project.pbxproj` Resources).
- **App Store policy compliance:**
  - In-app account deletion at `https://focusbro.net/account/delete` (`POST /api/account/delete`) — satisfies Guideline 5.1.1(v).
  - Purchase/upgrade framing (`.pro-buy`, `.pro-framing`) and `#medCard` are hidden whenever `html[data-native-app]` is set — avoids Guideline 3.1.1 IAP conflicts.
  - No third-party social sign-in (email/phone only) — Guideline 4.8 does not apply.
- **CI build & TestFlight upload:** `.github/workflows/ios-release.yml` reads `ASC_KEY_ID`, `ASC_ISSUER_ID`, and `ASC_PRIVATE_KEY` (version 1) from GCP Secret Manager (`factory-495015`) via WIF.

## 1. One-time Apple Developer & App Store Connect setup (founder — console only)

1. **Register Bundle ID** (Apple Developer Portal → *Certificates, Identifiers & Profiles → Identifiers*):
   - Explicit App ID: `net.focusbro.app`
   - Capabilities: enable **Time Sensitive Notifications**. (Do **not** enable Push Notifications until APNs/FCM is shipped.)
2. **Create the App record** in App Store Connect (*Apps → New App*):
   - Platform: **iOS**
   - Name: `FocusBro: Focus & Check-Ins` (30-char limit; 27 chars)
   - Primary Language: **English (U.S.)**
   - Bundle ID: `net.focusbro.app`
   - SKU: `net.focusbro.app`
   - User Access: **Full Access**
3. **App Information & Listing:**
   - Subtitle (30-char max): `Calm ADHD focus & check-ins` (27 chars)
   - Category: Primary **Productivity**, Secondary **Lifestyle**
   - Description: copy from `mobile/store/listing/en-US/full_description.txt`
   - Keywords (100-char max): `adhd,focus,timer,pomodoro,accountability,check-in,reminders,soundscape,breathing,habits`
   - Support URL: `https://focusbro.net/contact.html`
   - Privacy Policy URL: `https://focusbro.net/privacy.html`
   - Age Rating: **4+** (no medical claims, no ads, no UGC social feed)
   - Pricing: **Free** (no In-App Purchases)
4. **App Privacy (Nutrition Labels)** — match `PrivacyInfo.xcprivacy`:
   - Tracking: **No**
   - Data Linked to You (App Functionality): **Email Address**, **User ID**, **Phone Number** (optional), **Other User Content** (words, check-in notes), **Purchase History**
   - Data Linked to You (Analytics): **Product Interaction** (first-party only)
5. **Screenshots:** Upload iPhone 6.9" (1320×2868 or 1290×2796) and iPad 13" (2064×2752 or 2048×2732) screenshots (or set `TARGETED_DEVICE_FAMILY = 1` if shipping iPhone-only first). Base phone captures live in `mobile/store/graphics/phone/`.

## 2. Build, sign, and upload to TestFlight (automated via GitHub Actions)

Once the App ID and App record exist and `main` carries the signing fix, dispatch the signed workflow pinned to `main`'s exact 40-char HEAD SHA:

```bash
SHA=$(git rev-parse origin/main)
gh workflow run ios-release.yml -R Latimer-Woods-Tech/focusbro --ref main \
  -f mode=signed \
  -f expected_sha="$SHA" \
  -f skip_upload=false
```

- Set `skip_upload=true` first to verify archive + automatic Distribution signing without uploading.
- Set `skip_upload=false` to export and upload directly to TestFlight (`method=app-store-connect`, `destination=upload`).
- Because `ITSAppUsesNonExemptEncryption = false` is in `Info.plist`, the build clears Export Compliance automatically.

## 3. App Review notes (paste into App Store Connect → App Review Information)

- **Sign-in required:** No — guests can immediately try focus timers, soundscapes, breathing, grounding, and local check-ins without an account. To test synced words and account deletion, sign in with an email code on `/me/` (or provide a demo account if desired).
- **Background Audio (`UIBackgroundModes: audio`):** Used strictly so user-selected ambient focus soundscapes and Focus Radio continue playing when the screen locks during a focus session.
- **Time-Sensitive Notifications:** Used strictly for user-scheduled accountability check-ins and optional morning routine prompts.
