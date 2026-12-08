/**
 * FB-MR-07 (APP-LOCK1 S0 / Mechanism A) — Android manifest, backup/extraction,
 * origin-pinned WebMessageListener channel, PendingIntent immutability, and
 * ADR-0003 contract tests.
 *
 * Runs in standard Vitest CI (`test.yml`) so security, privacy, and Play-policy
 * invariants for `mobile/android/**` are enforced on every PR even outside the
 * Android Gradle runner.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const ANDROID_MAIN = resolve(REPO_ROOT, 'mobile/android/app/src/main');
const ANDROID_TEST = resolve(REPO_ROOT, 'mobile/android/app/src/test/java/net/focusbro/app/focuslock');
const MANIFEST_PATH = resolve(ANDROID_MAIN, 'AndroidManifest.xml');
const BACKUP_RULES_PATH = resolve(ANDROID_MAIN, 'res/xml/focuslock_backup_rules.xml');
const EXTRACTION_RULES_PATH = resolve(ANDROID_MAIN, 'res/xml/focuslock_extraction_rules.xml');
const SHORTCUTS_PATH = resolve(ANDROID_MAIN, 'res/xml/shortcuts.xml');
const FOCUSLOCK_JAVA_DIR = resolve(ANDROID_MAIN, 'java/net/focusbro/app/focuslock');
const CHANNEL_JAVA_PATH = resolve(FOCUSLOCK_JAVA_DIR, 'FocusLockChannel.java');
const STORE_JAVA_PATH = resolve(FOCUSLOCK_JAVA_DIR, 'RoutineStore.java');
const MAIN_ACTIVITY_PATH = resolve(ANDROID_MAIN, 'java/net/focusbro/app/MainActivity.java');
const ADR_0003_PATH = resolve(REPO_ROOT, 'docs/adr/0003-applock1-mechanism-a-first.md');

const BASELINE_PERMISSIONS = [
  'android.permission.ACCESS_NETWORK_STATE',
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK',
  'android.permission.INTERNET',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.RECEIVE_BOOT_COMPLETED',
  'android.permission.SCHEDULE_EXACT_ALARM',
  'android.permission.WAKE_LOCK',
];

const FORBIDDEN_PERMISSIONS = [
  'android.permission.USE_FULL_SCREEN_INTENT',
  'android.permission.SYSTEM_ALERT_WINDOW',
  'android.permission.PACKAGE_USAGE_STATS',
  'android.permission.BIND_ACCESSIBILITY_SERVICE',
];

function extractUsesPermissions(xml) {
  return [...xml.matchAll(/<uses-permission\b[^>]*\bandroid:name="([^"]+)"/g)]
    .map((m) => m[1])
    .sort();
}

function extractFocusLockComponents(xml) {
  const tags = [];
  const re = /<(activity|receiver|service|provider)\b([^>]*?)\/?>/gs;
  for (const m of xml.matchAll(re)) {
    const [, tag, attrs] = m;
    const nameMatch = /\bandroid:name="([^"]+)"/.exec(attrs);
    if (!nameMatch || !nameMatch[1].includes('focuslock')) continue;
    const exportedMatch = /\bandroid:exported="([^"]+)"/.exec(attrs);
    tags.push({
      tag,
      name: nameMatch[1],
      exported: exportedMatch ? exportedMatch[1] : null,
    });
  }
  return tags;
}

function stripJavaComments(src) {
  return src.replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (match) => (match.startsWith('"') || match.startsWith("'") ? match : ' ')
  );
}

describe('Android APP-LOCK1 Mechanism A contract (FB-MR-07)', () => {
  it('adds zero new <uses-permission> entries and excludes high-risk Play permissions', () => {
    const manifest = readFileSync(MANIFEST_PATH, 'utf8');
    const perms = extractUsesPermissions(manifest);
    expect(perms).toEqual(BASELINE_PERMISSIONS);
    for (const forbidden of FORBIDDEN_PERMISSIONS) {
      expect(perms).not.toContain(forbidden);
      expect(manifest).not.toContain(forbidden);
    }
  });

  it('declares RoutineActivity, RoutineAlarm, and BootReceiver all with android:exported="false"', () => {
    const manifest = readFileSync(MANIFEST_PATH, 'utf8');
    const components = extractFocusLockComponents(manifest);
    expect(components.map((c) => c.name).sort()).toEqual([
      '.focuslock.BootReceiver',
      '.focuslock.RoutineActivity',
      '.focuslock.RoutineAlarm',
    ]);
    for (const component of components) {
      expect(component.exported, `${component.name} must be exported="false"`).toBe('false');
    }
    expect(manifest).toContain('android:name="android.app.shortcuts"');
    expect(manifest).toContain('android:resource="@xml/shortcuts"');
    expect(existsSync(SHORTCUTS_PATH)).toBe(true);
    expect(readFileSync(SHORTCUTS_PATH, 'utf8')).toContain(
      'android:targetClass="net.focusbro.app.focuslock.RoutineActivity"'
    );
  });

  it('excludes the focuslock SharedPreferences store from cloud backup and device transfer', () => {
    const manifest = readFileSync(MANIFEST_PATH, 'utf8');
    expect(manifest).toContain('android:fullBackupContent="@xml/focuslock_backup_rules"');
    expect(manifest).toContain('android:dataExtractionRules="@xml/focuslock_extraction_rules"');

    expect(existsSync(STORE_JAVA_PATH)).toBe(true);
    const storeSrc = stripJavaComments(readFileSync(STORE_JAVA_PATH, 'utf8'));
    expect(storeSrc).toMatch(/PREFS\s*=\s*"focuslock"/);

    expect(existsSync(BACKUP_RULES_PATH)).toBe(true);
    const backupXml = readFileSync(BACKUP_RULES_PATH, 'utf8');
    expect(backupXml).toMatch(
      /<full-backup-content>[\s\S]*?<exclude\s+domain="sharedpref"\s+path="focuslock\.xml"\s*\/>[\s\S]*?<\/full-backup-content>/
    );

    expect(existsSync(EXTRACTION_RULES_PATH)).toBe(true);
    const extractionXml = readFileSync(EXTRACTION_RULES_PATH, 'utf8');
    expect(extractionXml).toMatch(
      /<cloud-backup>[\s\S]*?<exclude\s+domain="sharedpref"\s+path="focuslock\.xml"\s*\/>[\s\S]*?<\/cloud-backup>/
    );
    expect(extractionXml).toMatch(
      /<device-transfer>[\s\S]*?<exclude\s+domain="sharedpref"\s+path="focuslock\.xml"\s*\/>[\s\S]*?<\/device-transfer>/
    );
  });

  it('pins FocusLockChannel to https://focusbro.net main-frame only, caps at 4096 bytes, and refuses native-only ops from the web', () => {
    expect(existsSync(CHANNEL_JAVA_PATH)).toBe(true);
    const channelRaw = readFileSync(CHANNEL_JAVA_PATH, 'utf8');
    const channelCode = stripJavaComments(channelRaw);

    expect(channelCode).toMatch(/ORIGIN\s*=\s*"https:\/\/focusbro\.net"/);
    expect(channelCode).toMatch(/MAX_MESSAGE\s*=\s*4096\b/);
    expect(channelCode).toMatch(/return\s+isMainFrame\s*&&\s*ORIGIN\.equals\(sourceOrigin\)/);
    expect(channelCode).toContain('WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)');
    expect(channelCode).toContain('WebViewCompat.addWebMessageListener');
    expect(channelCode).toContain('Collections.singleton(ORIGIN)');
    expect(channelCode).toMatch(/data\s*==\s*null\s*\|\|\s*data\.length\(\)\s*>\s*MAX_MESSAGE/);
    expect(channelCode).toContain('getBytes(StandardCharsets.UTF_8).length > MAX_MESSAGE');

    // Only status, setRoutine, and ticked are exposed as web switch cases.
    const caseLabels = [...channelCode.matchAll(/\bcase\s+"([^"]+)"\s*:/g)].map((m) => m[1]).sort();
    expect(caseLabels).toEqual(['setRoutine', 'status', 'ticked']);
    for (const nativeOnly of ['completeManual', 'skipToday', 'disable']) {
      expect(caseLabels).not.toContain(nativeOnly);
      expect(channelCode).not.toContain(`store.${nativeOnly}(`);
    }

    // MainActivity registers FocusLockInstaller before super.onCreate so load() precedes page load.
    const appGradle = readFileSync(resolve(REPO_ROOT, 'mobile/android/app/build.gradle'), 'utf8');
    expect(appGradle).toContain('androidx.webkit:webkit:$androidxWebkitVersion');
    const mainActivityCode = stripJavaComments(readFileSync(MAIN_ACTIVITY_PATH, 'utf8'));
    const regIdx = mainActivityCode.indexOf('registerPlugin(FocusLockInstaller.class)');
    const superIdx = mainActivityCode.indexOf('super.onCreate(savedInstanceState)');
    expect(regIdx).toBeGreaterThan(-1);
    expect(regIdx).toBeLessThan(superIdx);

    // JVM test suite explicitly asserts localhost, http, subframe, and native-only rejections.
    const channelTestPath = resolve(ANDROID_TEST, 'FocusLockChannelTest.java');
    expect(existsSync(channelTestPath)).toBe(true);
    const channelTestSrc = readFileSync(channelTestPath, 'utf8');
    expect(channelTestSrc).toContain('FocusLockChannel.accept(false, "https://focusbro.net")');
    expect(channelTestSrc).toContain('FocusLockChannel.accept(true, "https://localhost")');
    expect(channelTestSrc).toContain('FocusLockChannel.accept(true, "http://focusbro.net")');
    for (const nativeOnly of ['"completeManual"', '"skipToday"', '"disable"']) {
      expect(channelTestSrc).toContain(nativeOnly);
    }
  });

  it('exposes no @PluginMethod, addJavascriptInterface, or setFullScreenIntent, and marks every PendingIntent FLAG_IMMUTABLE', () => {
    expect(existsSync(FOCUSLOCK_JAVA_DIR)).toBe(true);
    const javaFiles = readdirSync(FOCUSLOCK_JAVA_DIR).filter((f) => f.endsWith('.java')).sort();
    expect(javaFiles.length).toBeGreaterThanOrEqual(7);

    let pendingIntentCount = 0;
    for (const file of javaFiles) {
      const code = stripJavaComments(readFileSync(resolve(FOCUSLOCK_JAVA_DIR, file), 'utf8'));
      expect(code, `${file} must not declare @PluginMethod`).not.toContain('@PluginMethod');
      expect(code, `${file} must not call addJavascriptInterface`).not.toContain('addJavascriptInterface');
      expect(code, `${file} must not use setFullScreenIntent`).not.toContain('setFullScreenIntent');

      for (const call of code.matchAll(/PendingIntent\.get(?:Activity|Activities|Broadcast|Service|ForegroundService)\s*\(([\s\S]*?)\);/g)) {
        pendingIntentCount++;
        expect(call[1], `${file} PendingIntent must include FLAG_IMMUTABLE`).toContain('FLAG_IMMUTABLE');
      }
    }
    expect(pendingIntentCount).toBeGreaterThanOrEqual(2);
  });

  it('records ADR-0003 for APP-LOCK1 Mechanism A-first with valid local links', () => {
    expect(existsSync(ADR_0003_PATH)).toBe(true);
    const adr = readFileSync(ADR_0003_PATH, 'utf8');
    expect(adr).toMatch(/^#\s+ADR-0003:/m);
    expect(adr).toMatch(/Mechanism A/i);
    expect(adr).toMatch(/zero new.*permission|no new.*permission/i);
    expect(adr).toMatch(/device-only|SharedPreferences/i);
    expect(adr).toMatch(/WebMessageListener/);
    expect(adr).toMatch(/https:\/\/focusbro\.net/);
    expect(adr).toMatch(/skip/i);
    expect(adr).toMatch(/cohort/i);
    expect(adr).toMatch(/Phase 2/i);

    // Every relative markdown link in ADR-0003 must resolve to an existing file.
    for (const m of adr.matchAll(/(?<!!)\[[^\]]*\]\(([^)]+)\)/g)) {
      const raw = m[1].trim().split('#')[0].split('?')[0];
      if (!raw || /^(?:https?:|mailto:|tel:)/i.test(raw)) continue;
      const target = resolve(REPO_ROOT, 'docs/adr', raw);
      expect(existsSync(target), `broken link in ADR-0003: ${raw}`).toBe(true);
    }
  });
});
