/**
 * Wave 2A (TB-3 / FB-MR-09): iOS Native Morning Ritual Mechanism A +
 * Apple Shortcuts Wake-Up Guide + Xcode project & signing contract tests.
 *
 * Mirrors Android ManifestContractTest / FocusLockChannelTest / RoutineTest
 * in Vitest so Linux CI guards the iOS Swift implementation, entitlements,
 * privacy manifest, Info.plist quick actions, design-LAW copy, and pbxproj
 * source registration before macos-latest xcodebuild runs.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertDesignLawClean } from '../design-law.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../..');
const IOS_APP_DIR = resolve(REPO_ROOT, 'mobile/ios/App/App');
const PBXPROJ_PATH = resolve(REPO_ROOT, 'mobile/ios/App/App.xcodeproj/project.pbxproj');

function readIosFile(relPath) {
  const full = resolve(IOS_APP_DIR, relPath);
  expect(existsSync(full), `Expected iOS file to exist: ${relPath}`).toBe(true);
  return readFileSync(full, 'utf8');
}

/** Extract standard double-quoted Swift string literals (excluding imports/keys/identifiers where needed). */
function extractSwiftStringLiterals(swiftSource) {
  const withoutComments = swiftSource
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
  const matches = [];
  const re = /"((?:[^"\\]|\\.)*)"/g;
  let m;
  while ((m = re.exec(withoutComments)) !== null) {
    matches.push(m[1]);
  }
  return matches;
}

describe('iOS APP-LOCK1 Mechanism A — entitlements, privacy manifest, and Info.plist', () => {
  it('App.entitlements adds NO unapproved Apple-gated entitlements (FamilyControls/ManagedSettings/DeviceActivity/APS absent)', () => {
    const entitlements = readIosFile('App.entitlements');
    expect(entitlements).toContain('<plist version="1.0">');
    expect(entitlements).not.toContain('com.apple.developer.family-controls');
    expect(entitlements).not.toContain('com.apple.developer.managed-settings');
    expect(entitlements).not.toContain('com.apple.developer.device-activity');
    expect(entitlements).not.toContain('aps-environment');
  });

  it('PrivacyInfo.xcprivacy declares NSPrivacyAccessedAPICategoryUserDefaults with reason CA92.1 and no tracking', () => {
    const privacy = readIosFile('PrivacyInfo.xcprivacy');
    expect(privacy).toContain('<key>NSPrivacyTracking</key>');
    expect(privacy).toContain('<string>NSPrivacyAccessedAPICategoryUserDefaults</string>');
    expect(privacy).toContain('<string>CA92.1</string>');
  });

  it('Info.plist registers Morning routine launcher quick action, focusbro:// URL scheme, and shortcuts:// query scheme', () => {
    const plist = readIosFile('Info.plist');
    expect(plist).toContain('<key>UIApplicationShortcutItems</key>');
    expect(plist).toContain('<string>net.focusbro.app.morning-routine</string>');
    expect(plist).toContain('<string>Morning routine</string>');
    expect(plist).toContain('<key>CFBundleURLTypes</key>');
    expect(plist).toContain('<string>focusbro</string>');
    expect(plist).toContain('<key>LSApplicationQueriesSchemes</key>');
    expect(plist).toContain('<string>shortcuts</string>');
  });
});

describe('iOS APP-LOCK1 Mechanism A — RoutineStore.swift bounds & device-only storage', () => {
  it('enforces Android Routine.java bounds, synchronous file-backed backup exclusion (no async UserDefaults race), YYYY-MM-DD rollover, and full wipe on disable', () => {
    const src = readIosFile('RoutineStore.swift');
    // Dedicated file-backed store in Application Support with fail-closed synchronous backup exclusion (no UserDefaults plist race, no iCloud KVS)
    expect(src).toContain('net.focusbro.app.focuslock');
    expect(src).toContain('class FileBackedRoutineKv');
    expect(src).not.toContain('UserDefaults(suiteName:');
    expect(src).not.toContain('NSUbiquitousKeyValueStore');
    expect(src).toContain('isExcludedFromBackup = true');
    expect(src).toContain('verified.isExcludedFromBackup == true');

    // Exact bounds parity with Android Routine.java
    expect(src).toMatch(/maxSteps\s*=\s*3/);
    expect(src).toMatch(/maxLabel\s*=\s*60/);
    expect(src).toMatch(/0\.\.\.23/);
    expect(src).toMatch(/0\.\.\.59/);
    expect(src).toContain('0x20...0x7E');
    expect(src).toContain('"today-list"');
    expect(src).toContain('"manual"');

    // Today-only completion rollover (YYYY-MM-DD), full delete on disable, & rolling non-repeating notification plan
    expect(src).toContain('yyyy-MM-dd');
    expect(src).toContain('func disable()');
    expect(src).toContain('func completeManual(');
    expect(src).toContain('func skipToday(');
    expect(src).toContain('func ticked(');
    expect(src).toContain('enum RoutineNotificationPlan');
    expect(src).toContain('func plannedNotifications(');
    expect(src).toContain('syncNotifications(store)');
  });
});

describe('iOS APP-LOCK1 Mechanism A — FocusLockBridge.swift security & wire parity', () => {
  it('pins origin strictly to https://focusbro.net main frame, enforces 4096-byte cap, and allows ONLY status/setRoutine/ticked', () => {
    const src = readIosFile('FocusLockBridge.swift');
    expect(src).toContain('static let origin = "https://focusbro.net"');
    expect(src).toContain('static let objectName = "focusLockNative"');
    expect(src).toMatch(/maxMessageBytes\s*=\s*4096/);
    expect(src).toContain('frameInfo.isMainFrame');
    expect(src).toContain('forMainFrameOnly: true');
    expect(src).toContain('window.focusLockNative');
    expect(src).toContain("window.location.origin !== 'https://focusbro.net'");
    expect(src).not.toContain('https://localhost');

    // Wire-compatible message delivery to both onmessage and addEventListener('message', ...)
    expect(src).toContain('addEventListener');
    expect(src).toContain('onmessage');
    expect(src).toContain('postMessage');

    // Allowed web operations ONLY: status, setRoutine, ticked
    expect(src).toContain('case "status":');
    expect(src).toContain('case "setRoutine":');
    expect(src).toContain('case "ticked":');
    expect(src).toContain('"too-large"');
    expect(src).toContain('"unknown-op"');

    // Native-only mutations MUST NOT be exposed as web switch cases or store calls inside FocusLockBridge
    expect(src).not.toMatch(/case\s+"completeManual"/);
    expect(src).not.toMatch(/case\s+"skipToday"/);
    expect(src).not.toMatch(/case\s+"disable"/);
    expect(src).not.toContain('store.completeManual');
    expect(src).not.toContain('store.skipToday');
    expect(src).not.toContain('store.disable');
  });

  it('executes injectedScript cleanly on https://focusbro.net main frame and refuses localhost, http, and subframes', async () => {
    const src = readIosFile('FocusLockBridge.swift');
    const scriptMatch = src.match(/public static let injectedScript: String = """\n([\s\S]*?)\n\s*"""/);
    expect(scriptMatch).not.toBeNull();
    const injectedJs = scriptMatch[1];

    function runShim({ origin, isMainFrame = true, nativeReply = '{"available":true,"on":false}' }) {
      const sentToNative = [];
      const win = {
        location: { origin },
        webkit: {
          messageHandlers: {
            focusLockNative: {
              postMessage(msg) {
                sentToNative.push(msg);
                return Promise.resolve(nativeReply);
              },
            },
          },
        },
      };
      win.top = isMainFrame ? win : {};
      const fn = new Function('window', injectedJs);
      fn(win);
      return { win, sentToNative };
    }

    // Refuses https://localhost, http://focusbro.net, and subframes
    expect(runShim({ origin: 'https://localhost' }).win.focusLockNative).toBeUndefined();
    expect(runShim({ origin: 'http://focusbro.net' }).win.focusLockNative).toBeUndefined();
    expect(runShim({ origin: 'https://focusbro.net', isMainFrame: false }).win.focusLockNative).toBeUndefined();

    // Installs on https://focusbro.net main frame and delivers one shared event object to onmessage + listeners
    const { win, sentToNative } = runShim({ origin: 'https://focusbro.net' });
    expect(typeof win.focusLockNative?.postMessage).toBe('function');

    const received = [];
    win.focusLockNative.onmessage = (ev) => received.push(['onmessage', ev]);
    win.focusLockNative.addEventListener('message', (ev) => received.push(['listener', ev]));

    win.focusLockNative.postMessage('{"op":"status"}');
    await Promise.resolve();
    await Promise.resolve();

    expect(sentToNative).toEqual(['{"op":"status"}']);
    expect(received.length).toBe(2);
    expect(received[0][1].data).toBe('{"available":true,"on":false}');
    expect(received[0][1]).toBe(received[1][1]);
  });
});

describe('iOS APP-LOCK1 Mechanism A — RoutineView.swift calm UI, Shortcuts guide, notifications & Design Law', () => {
  it('provides always-available skip and turn-off controls, today-list dismiss action, Shortcuts wake-up walkthrough, and clean Design-Law copy', () => {
    const src = readIosFile('RoutineView.swift');
    expect(src).toContain('struct RoutineView: View');
    expect(src).toContain('struct ShortcutsWakeUpGuideView: View');
    expect(src).toContain('Skip this morning');
    expect(src).toContain('Turn routine off');
    expect(src).toContain("Open today's list");
    expect(src).toContain('When My Wake-Up Alarm Goes Off');
    expect(src).toContain('Open FocusBro');

    // Local notification scheduling uses 1-slot repeating daily steady-state + 4-slot pre-wake skip window (<=64 iOS cap) via RoutineNotificationCoordinator & Phase 2 FamilyControls note
    expect(src).toContain('UNUserNotificationCenter');
    expect(src).toContain('UNCalendarNotificationTrigger');
    expect(src).toContain('repeats: item.repeatsDaily');
    expect(src).toContain('RoutineNotificationCoordinator');
    expect(src).toContain('FamilyControls');

    // Executable Swift unit test harness exists and is wired into macos-latest unsigned CI
    const swiftTestPath = resolve(REPO_ROOT, 'mobile/ios/App/Tests/FocusLockSwiftTests/main.swift');
    expect(existsSync(swiftTestPath)).toBe(true);
    const wfPath = resolve(REPO_ROOT, '.github/workflows/ios-release.yml');
    expect(readFileSync(wfPath, 'utf8')).toContain('Tests/FocusLockSwiftTests/main.swift');

    // Every string literal in RoutineView.swift must pass the FocusBro Design Law (zero shame, zero "AI", zero clinical claims)
    const literals = extractSwiftStringLiterals(src);
    expect(literals.length).toBeGreaterThan(10);
    assertDesignLawClean(literals, { label: 'RoutineView.swift literals' });
  });
});

describe('iOS APP-LOCK1 Mechanism A — SceneDelegate & Xcode project.pbxproj registration', () => {
  it('wires FocusBroBridgeViewController, FocusLockBridge, and RoutineView presentation in SceneDelegate.swift', () => {
    const sceneSrc = readIosFile('SceneDelegate.swift');
    expect(sceneSrc).toContain('class FocusBroBridgeViewController: CAPBridgeViewController');
    expect(sceneSrc).toContain('override func capacitorDidLoad()');
    expect(sceneSrc).toContain('FocusLockBridge');
    expect(sceneSrc).toContain('UIHostingController');
    expect(sceneSrc).toContain('RoutineView');
    expect(sceneSrc).toContain('net.focusbro.app.morning-routine');
  });

  it('registers RoutineStore.swift, FocusLockBridge.swift, and RoutineView.swift in all four required project.pbxproj sections', () => {
    expect(existsSync(PBXPROJ_PATH)).toBe(true);
    const pbx = readFileSync(PBXPROJ_PATH, 'utf8');

    const buildFileSection = pbx.split('/* Begin PBXBuildFile section */')[1]?.split('/* End PBXBuildFile section */')[0] ?? '';
    const fileRefSection = pbx.split('/* Begin PBXFileReference section */')[1]?.split('/* End PBXFileReference section */')[0] ?? '';
    const groupSection = pbx.split('/* Begin PBXGroup section */')[1]?.split('/* End PBXGroup section */')[0] ?? '';
    const sourcesSection = pbx.split('/* Begin PBXSourcesBuildPhase section */')[1]?.split('/* End PBXSourcesBuildPhase section */')[0] ?? '';

    for (const file of ['RoutineStore.swift', 'FocusLockBridge.swift', 'RoutineView.swift']) {
      expect(buildFileSection, `${file} in PBXBuildFile`).toMatch(
        new RegExp(`[0-9A-F]{24} /\\* ${file.replace('.', '\\.')} in Sources \\*/ = \\{isa = PBXBuildFile; fileRef = [0-9A-F]{24} /\\* ${file.replace('.', '\\.')} \\*/; \\};`),
      );
      expect(fileRefSection, `${file} in PBXFileReference`).toMatch(
        new RegExp(`[0-9A-F]{24} /\\* ${file.replace('.', '\\.')} \\*/ = \\{isa = PBXFileReference; lastKnownFileType = sourcecode\\.swift; path = ${file.replace('.', '\\.')}; sourceTree = "<group>"; \\};`),
      );
      expect(groupSection, `${file} in PBXGroup`).toMatch(
        new RegExp(`[0-9A-F]{24} /\\* ${file.replace('.', '\\.')} \\*/,`),
      );
      expect(sourcesSection, `${file} in PBXSourcesBuildPhase`).toMatch(
        new RegExp(`[0-9A-F]{24} /\\* ${file.replace('.', '\\.')} in Sources \\*/,`),
      );
    }
  });
});

describe('iOS App Store readiness — automatic signing, export compliance, and background audio', () => {
  it('project.pbxproj has no explicit CODE_SIGN_IDENTITY and targets iPhone-only (TARGETED_DEVICE_FAMILY = 1) for v0.1.0', () => {
    const pbx = readFileSync(PBXPROJ_PATH, 'utf8');
    expect(pbx).toContain('CODE_SIGN_STYLE = Automatic;');
    expect(pbx).not.toMatch(/CODE_SIGN_IDENTITY\s*=/);
    expect(pbx).toContain('TARGETED_DEVICE_FAMILY = 1;');
    expect(pbx).not.toContain('TARGETED_DEVICE_FAMILY = "1,2"');
    expect(pbx).toContain('PrivacyInfo.xcprivacy in Resources');
  });

  it('ios-release.yml isolates unsigned archive in zero-OIDC job before signed -exportArchive job', () => {
    const wf = readFileSync(resolve(REPO_ROOT, '.github/workflows/ios-release.yml'), 'utf8');
    const archiveIdxStart = wf.indexOf('\n  archive:');
    const signedIdxStart = wf.indexOf('\n  signed:');
    expect(archiveIdxStart).toBeGreaterThan(-1);
    expect(signedIdxStart).toBeGreaterThan(archiveIdxStart);

    const archiveJob = wf.slice(archiveIdxStart, signedIdxStart);
    const signedJob = wf.slice(signedIdxStart);

    // Zero-OIDC archive job builds unsigned .xcarchive + ad-hoc entitlements and uploads tarred artifact
    expect(archiveJob).toContain('contents: read');
    expect(archiveJob).not.toContain('id-token: write');
    expect(archiveJob).not.toContain('google-github-actions/');
    expect(archiveJob).not.toContain('gcloud secrets');
    expect(archiveJob).toContain('npm ci --ignore-scripts');
    expect(archiveJob).toContain('CODE_SIGNING_ALLOWED=NO');
    expect(archiveJob).toContain('CODE_SIGNING_REQUIRED=NO');
    expect(archiveJob).toContain('codesign --force --sign - --entitlements App/App.entitlements');
    expect(archiveJob).toContain('tar -cf "$RUNNER_TEMP/FocusBro.xcarchive.tar"');
    expect(archiveJob).toContain('actions/upload-artifact@');

    // Credentialed signed job has zero npm ci / Swift package resolution / xcodebuild archive
    expect(signedJob).toContain('needs: [guard-tests, archive]');
    expect(signedJob).toContain('id-token: write');
    expect(signedJob).not.toContain('npm ci');
    expect(signedJob).not.toContain('cap sync');
    expect(signedJob).not.toContain('CODE_SIGNING_ALLOWED=NO');
    expect(signedJob).not.toMatch(/xcodebuild\b[^\n]*\barchive\b/);
    expect(signedJob).toContain('actions/download-artifact@');
    expect(signedJob).toContain('tar -xf "$RUNNER_TEMP/FocusBro.xcarchive.tar"');
    expect(signedJob).toContain('xcodebuild -exportArchive');
    expect(signedJob).toContain('Add :method string app-store-connect');
    expect(signedJob).toContain('Add :destination string $DEST');

    const dlIdx = signedJob.indexOf('actions/download-artifact@');
    const extractIdx = signedJob.indexOf('tar -xf "$RUNNER_TEMP/FocusBro.xcarchive.tar"');
    const wifIdx = signedJob.indexOf('google-github-actions/auth@');
    const ascKeyIdx = signedJob.indexOf('gcloud secrets versions access');
    const exportIdx = signedJob.indexOf('xcodebuild -exportArchive');
    expect(dlIdx).toBeGreaterThan(-1);
    expect(extractIdx).toBeGreaterThan(dlIdx);
    expect(wifIdx).toBeGreaterThan(extractIdx);
    expect(ascKeyIdx).toBeGreaterThan(wifIdx);
    expect(exportIdx).toBeGreaterThan(ascKeyIdx);
  });

  it('Info.plist declares ITSAppUsesNonExemptEncryption = false so TestFlight builds clear export compliance automatically', () => {
    const plist = readIosFile('Info.plist');
    expect(plist).toMatch(/<key>ITSAppUsesNonExemptEncryption<\/key>\s*<false\s*\/>/);
  });

  it('AppDelegate.swift configures AVAudioSession category .playback to back UIBackgroundModes audio', () => {
    const plist = readIosFile('Info.plist');
    expect(plist).toContain('<key>UIBackgroundModes</key>');
    expect(plist).toContain('<string>audio</string>');

    const appDelegate = readIosFile('AppDelegate.swift');
    expect(appDelegate).toContain('import AVFoundation');
    expect(appDelegate).toContain('AVAudioSession.sharedInstance()');
    expect(appDelegate).toMatch(/setCategory\(\s*\.playback/);
  });

  it('make-ios-screenshots.mjs bounds headline/subtitle lengths so no 1290px slide clips', () => {
    const src = readFileSync(resolve(REPO_ROOT, 'mobile/store/make-ios-screenshots.mjs'), 'utf8');
    expect(src).toContain('MAX_HEADLINE_CHARS = 26');
    expect(src).toContain('MAX_SUB_CHARS = 48');
    for (const m of src.matchAll(/headline:\s*'([^']+)'/g)) {
      expect(m[1].length, `headline too long: ${m[1]}`).toBeLessThanOrEqual(26);
    }
    for (const m of src.matchAll(/sub:\s*'([^']+)'/g)) {
      expect(m[1].length, `sub too long: ${m[1]}`).toBeLessThanOrEqual(48);
    }
  });

  it('FocusNativePolishBridge.swift is origin-pinned, registered in pbxproj, wired in SceneDelegate, and gates SKStoreReviewController on keptCount >= 3', () => {
    const src = readIosFile('FocusNativePolishBridge.swift');
    expect(src).toContain('public static let origin = "https://focusbro.net"');
    expect(src).toContain('public static let maxMessageBytes = 1024');
    expect(src).toContain('public static let minKeptForReview = 3');
    expect(src).toContain('MPNowPlayingInfoCenter.default()');
    expect(src).toContain('UIImpactFeedbackGenerator');
    expect(src).toContain('UINotificationFeedbackGenerator');
    expect(src).toContain('SKStoreReviewController.requestReview');

    const sceneSrc = readIosFile('SceneDelegate.swift');
    expect(sceneSrc).toContain('FocusNativePolishBridge.install(on: webView)');

    const pbx = readFileSync(PBXPROJ_PATH, 'utf8');
    expect(pbx).toContain('FocusNativePolishBridge.swift in Sources');
    expect(pbx).toContain('path = FocusNativePolishBridge.swift;');

    const meSrc = readFileSync(resolve(REPO_ROOT, 'api/src/me.js'), 'utf8');
    expect(meSrc).toContain('window.FocusBroNative.onWordKept');
    expect(meSrc).toContain('res.b.streak.total_kept');

    const indexSrc = readFileSync(resolve(REPO_ROOT, 'public/index.html'), 'utf8');
    expect(indexSrc).toContain('window.FocusBroNative.setNowPlaying');
    const toggleFn = indexSrc.match(/function toggleSound\(name, btn\) \{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(toggleFn.indexOf('clearPresetHighlight()')).toBeGreaterThan(-1);
    expect(toggleFn.indexOf('clearPresetHighlight()')).toBeLessThan(toggleFn.indexOf('updateMediaSession()'));
  });

  it('mobile/www/offline.html provides a zero-network 25-minute focus timer and 4-4-4-4 box breathing reset', () => {
    const offline = readFileSync(resolve(REPO_ROOT, 'mobile/www/offline.html'), 'utf8');
    expect(offline).toContain('25:00');
    expect(offline).toContain('Box Breathing');
    expect(offline).toContain('safe-area-inset-bottom');
    expect(offline).toContain('role="timer"');
    expect(offline).toContain('role="status" aria-live="polite"');
    expect(offline).not.toMatch(/https?:\/\/(?!focusbro\.net)/);
  });
});
