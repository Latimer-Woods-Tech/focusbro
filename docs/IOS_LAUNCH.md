---
verified: "2026-12-27"
verified_by: agent (Vitest iOS contract tests, ios-release-guard harness, project.pbxproj / Info.plist / AppDelegate / PrivacyInfo audit, 6.9-inch screenshot check)
last_updated: "2026-12-27"
---

# FocusBro on the Apple App Store: from build to submission

Bundle ID **`net.focusbro.app`** · Apple Team ID **`22W56AM87W`** · Capacitor 8 iOS shell (`mobile/ios/`) · **v0.1.0 iPhone-only (`TARGETED_DEVICE_FAMILY = 1`)**.

## Locked v0.1.0 scope (Founder-approved 2026-12-27)

- **Device scope:** iPhone-only (`TARGETED_DEVICE_FAMILY = 1`). iPad (`1,2`) deferred to v0.2.0.
- **Rollout:** TestFlight first (48–72h real-iPhone verification of lock-screen audio, Time-Sensitive check-ins, and Morning Routine), then submit that exact build to App Store Review.
- **Monetization:** 100% Free inside iOS with zero purchase UI (`html[data-native-app]` hides `.pro-buy`, `.pro-framing`, and `#medCard`). FocusBro Pro (`$9.99` one-time) remains web-only at `focusbro.net/pro/`.
- **Deferred to v0.2.0:** `metaphysics-vm` custom non-startle check-in earcons & break-bell fade, APNs/FCM cross-device push (`aps-environment`), Universal Links (`apple-app-site-association`), and iPad support.
- **Ready in repo:** `AVAudioSession` `.playback` (`AppDelegate.swift`), `ITSAppUsesNonExemptEncryption = false` (`Info.plist`), `PrivacyInfo.xcprivacy` (in `project.pbxproj` Resources), in-app account deletion (`/account/delete`), `ASC_*` v1 secrets in GCP Secret Manager (`factory-495015`), and 6 Apple-spec `1290×2796` RGB iPhone screenshots in `mobile/store/graphics/ios-6.9/`.

## 1. Five-minute Apple Developer & App Store Connect setup (founder — console only)

1. **Register Bundle ID** (Apple Developer Portal → *Certificates, Identifiers & Profiles → Identifiers → +*):
   - Explicit App ID: `net.focusbro.app`
   - Description: `FocusBro`
   - Capabilities: check **Time Sensitive Notifications** only. (Leave Push Notifications and Associated Domains unchecked for v0.1.0.)
2. **Create App Record** (App Store Connect → *Apps → + → New App*):
   - Platform: **iOS**
   - Name: `FocusBro: Focus & Check-Ins`
   - Primary Language: **English (U.S.)**
   - Bundle ID: `net.focusbro.app`
   - SKU: `net.focusbro.app`
   - User Access: **Full Access**
3. **App Information & Listing:**
   - Subtitle: `Calm ADHD focus & check-ins`
   - Category: Primary **Productivity**, Secondary **Lifestyle**
   - Description: paste `mobile/store/listing/en-US/full_description.txt`
   - Keywords: `adhd,focus,timer,pomodoro,accountability,check-in,reminders,soundscape,breathing,habits`
   - Support URL: `https://focusbro.net/contact.html` (`support@focusbro.net` MX live via Cloudflare Email Routing)
   - Privacy Policy URL: `https://focusbro.net/privacy.html`
   - Age Rating: **4+** (no medical claims, no ads, no social feed)
   - Pricing: **Free** (no In-App Purchases)
4. **App Privacy (Nutrition Labels)** — matches `PrivacyInfo.xcprivacy`:
   - Tracking: **No**
   - Data Linked to You (App Functionality): **Email Address**, **User ID**, **Phone Number** (optional), **Other User Content** (words, check-in notes), **Purchase History**
   - Data Linked to You (Analytics): **Product Interaction** (first-party only)
5. **Screenshots (iPhone 6.9" / 6.7"):** Drag-and-drop all 6 `1290×2796` RGB PNGs from `mobile/store/graphics/ios-6.9/` (regenerable via `node mobile/store/make-ios-screenshots.mjs`).

## 2. Build, sign, and upload to TestFlight (automated via GitHub Actions)

After PR #511 merges to `main` and step 1 is complete, run the dry-run archive first, then upload to TestFlight:

```bash
SHA=$(git rev-parse origin/main)

# 1) Archive-only dry run (verifies automatic Distribution signing)
gh workflow run ios-release.yml -R Latimer-Woods-Tech/focusbro --ref main \
  -f mode=signed -f expected_sha="$SHA" -f skip_upload=true

# 2) Upload directly to TestFlight
gh workflow run ios-release.yml -R Latimer-Woods-Tech/focusbro --ref main \
  -f mode=signed -f expected_sha="$SHA" -f skip_upload=false
```

Because `ITSAppUsesNonExemptEncryption = false` is declared in `Info.plist`, TestFlight clears Export Compliance automatically.

## 3. App Review Information (paste into App Store Connect)

- **Sign-in required:** Uncheck (**No**)
- **Notes for Reviewer:**
  > FocusBro works immediately with no sign-in required: guests can start focus blocks, layer ambient soundscapes / Focus Radio, run breathing & grounding resets, and schedule local Time-Sensitive check-ins. To test cross-device sync or instant in-app account deletion (`/account/delete`), sign in on `/me/` with any email address using a one-time code. `UIBackgroundModes = audio` is used strictly so user-selected focus soundscapes and radio continue playing when the screen locks; Time-Sensitive notifications are used strictly for user-scheduled check-ins and optional morning routine prompts.
