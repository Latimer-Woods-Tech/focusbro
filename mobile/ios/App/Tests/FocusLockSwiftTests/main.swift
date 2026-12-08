import Foundation

// Executable Swift unit test suite for iOS APP-LOCK1 Mechanism A (`RoutineStore.swift`, `FocusLockBridge.swift`, `Info.plist`, `App.entitlements`).
// Compiled and executed in CI (`macos-latest` `unsigned` job in `.github/workflows/ios-release.yml`) on every iOS PR.

final class InMemoryKv: RoutineKeyValueStore {
    var map: [String: String] = [:]

    func get(_ key: String) -> String? {
        return map[key]
    }

    func putAll(_ values: [String: String]) {
        for (key, value) in values {
            map[key] = value
        }
    }

    func clear() {
        map.removeAll()
    }
}

var failureCount = 0
var passCount = 0

func check(_ condition: @autoclosure () -> Bool, _ message: String, file: String = #file, line: Int = #line) {
    if condition() {
        passCount += 1
    } else {
        failureCount += 1
        FileHandle.standardError.write(Data("FAIL [\(file):\(line)] \(message)\n".utf8))
    }
}

func runSuite(_ name: String, _ body: () throws -> Void) {
    do {
        try body()
        print("PASS \(name)")
    } catch {
        failureCount += 1
        FileHandle.standardError.write(Data("FAIL \(name) threw unexpected error: \(error)\n".utf8))
    }
}

var utcCalendar = Calendar(identifier: .gregorian)
utcCalendar.timeZone = TimeZone(secondsFromGMT: 0)!

func utcDate(_ year: Int, _ month: Int, _ day: Int, _ hour: Int, _ minute: Int) -> Date {
    let comps = DateComponents(
        calendar: utcCalendar,
        timeZone: utcCalendar.timeZone,
        year: year,
        month: month,
        day: day,
        hour: hour,
        minute: minute,
        second: 0
    )
    return utcCalendar.date(from: comps)!
}

// 1. Routine bounds & validation parity with Android Routine.java
runSuite("Routine.of bounds, ASCII validation, and step limits") {
    let valid = try Routine.of(
        hour: 7,
        minute: 30,
        rawSteps: [("today-list", ""), ("manual", "  Drink a glass of water  ")]
    )
    check(valid.hour == 7 && valid.minute == 30, "expected 07:30")
    check(valid.steps.count == 2, "expected 2 steps")
    check(valid.steps[0].kind == .todayList && valid.steps[0].label.isEmpty, "step 0 today-list")
    check(valid.steps[1].kind == .manual && valid.steps[1].label == "Drink a glass of water", "step 1 trimmed manual label")

    check((try? Routine.of(hour: -1, minute: 0, rawSteps: [("today-list", "")])) == nil, "rejects hour -1")
    check((try? Routine.of(hour: 24, minute: 0, rawSteps: [("today-list", "")])) == nil, "rejects hour 24")
    check((try? Routine.of(hour: 7, minute: 60, rawSteps: [("today-list", "")])) == nil, "rejects minute 60")
    check((try? Routine.of(hour: 7, minute: 0, rawSteps: [])) == nil, "rejects 0 steps")
    check(
        (try? Routine.of(
            hour: 7,
            minute: 0,
            rawSteps: [("manual", "a"), ("manual", "b"), ("manual", "c"), ("manual", "d")]
        )) == nil,
        "rejects >3 steps"
    )
    check(
        (try? Routine.of(hour: 7, minute: 0, rawSteps: [("today-list", ""), ("today-list", "")])) == nil,
        "rejects duplicate today-list"
    )
    check(
        (try? Routine.of(hour: 7, minute: 0, rawSteps: [("today-list", "unexpected")])) == nil,
        "rejects non-empty today-list label"
    )
    check(
        (try? Routine.of(hour: 7, minute: 0, rawSteps: [("manual", "   ")])) == nil,
        "rejects whitespace-only manual label"
    )
    check(
        (try? Routine.of(hour: 7, minute: 0, rawSteps: [("manual", String(repeating: "a", count: 61))])) == nil,
        "rejects >60 char manual label"
    )
    check(
        (try? Routine.of(hour: 7, minute: 0, rawSteps: [("manual", "Stretch 🌅")])) == nil,
        "rejects non-ASCII manual label"
    )
}

// 2. RoutineStore YYYY-MM-DD rollover & full wipe on disable
runSuite("RoutineStore today-only rollover and full wipe on disable") {
    let kv = InMemoryKv()
    let store = RoutineStore(kv: kv)
    let routine = try Routine.of(
        hour: 7,
        minute: 0,
        rawSteps: [("today-list", ""), ("manual", "Stretch")]
    )
    store.save(routine)

    check(store.doneToday(today: "2026-12-08") == [false, false], "initial steps undone")
    check(store.ticked(today: "2026-12-08") == true, "ticked marks today-list")
    check(store.completeManual(today: "2026-12-08", index: 0) == false, "completeManual refuses today-list step")
    check(store.completeManual(today: "2026-12-08", index: 1) == true, "completeManual marks manual step")
    check(store.doneToday(today: "2026-12-08") == [true, true], "both steps done on 2026-12-08")

    // Next calendar day drops yesterday's completion flags automatically
    check(store.doneToday(today: "2026-12-09") == [false, false], "2026-12-09 rolls over to undone")
    store.skipToday(today: "2026-12-09")
    check(store.skippedToday(today: "2026-12-09") == true, "skipped on 2026-12-09")
    check(store.skippedToday(today: "2026-12-10") == false, "skip resets on 2026-12-10")

    // Turn routine off wipes every stored key
    store.disable()
    check(store.load() == nil, "load is nil after disable")
    check(kv.map.isEmpty, "backing kv map is completely empty after disable")
}

// 2b. Real on-disk FileBackedRoutineKv synchronous write + backup-exclusion read-back + wipe on disable
runSuite("FileBackedRoutineKv enforces synchronous isExcludedFromBackup=true on first save and deletes file on disable") {
    let tempBase = FileManager.default.temporaryDirectory
        .appendingPathComponent("focuslock-test-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tempBase) }

    let fileKv = FileBackedRoutineKv(baseDirectory: tempBase, purgeLegacyUserDefaultsSuite: false)
    let store = RoutineStore(kv: fileKv)
    let routine = try Routine.of(
        hour: 6,
        minute: 45,
        rawSteps: [("today-list", ""), ("manual", "Drink water")]
    )

    // First save on a brand-new directory must synchronously create and exclude BOTH directory and file from backups
    store.save(routine)
    check(FileManager.default.fileExists(atPath: fileKv.directoryURL.path), "backing directory exists on first save")
    check(FileManager.default.fileExists(atPath: fileKv.fileURL.path), "backing plist file exists synchronously on first save")

    let dirValues = try fileKv.directoryURL.resourceValues(forKeys: [.isExcludedFromBackupKey])
    let fileValues = try fileKv.fileURL.resourceValues(forKeys: [.isExcludedFromBackupKey])
    check(dirValues.isExcludedFromBackup == true, "directory isExcludedFromBackup verified true on first save")
    check(fileValues.isExcludedFromBackup == true, "routine.plist isExcludedFromBackup verified true on first save")

    // Re-opening from disk reads back the exact routine and completion state
    store.ticked(today: "2026-12-08")
    let reopened = RoutineStore(kv: FileBackedRoutineKv(baseDirectory: tempBase, purgeLegacyUserDefaultsSuite: false))
    check(reopened.load() == routine, "reopened store loads saved routine from disk")
    check(reopened.doneToday(today: "2026-12-08") == [true, false], "reopened store preserves today's tick")

    // disable() deletes the backing file and directory completely from disk
    reopened.disable()
    check(!FileManager.default.fileExists(atPath: fileKv.fileURL.path), "routine.plist deleted from disk on disable")
    check(!FileManager.default.fileExists(atPath: fileKv.directoryURL.path), "backing directory deleted from disk on disable")
}

// 3. Early skip before wake time cancels today's pending background notification while keeping tomorrow..N armed
runSuite("Early skip at 06:00 cancels today's 07:00 pending background notification") {
    let kv = InMemoryKv()
    let store = RoutineStore(kv: kv)
    let routine = try Routine.of(
        hour: 7,
        minute: 0,
        rawSteps: [("today-list", ""), ("manual", "Drink water")]
    )
    store.save(routine)

    let at0600 = utcDate(2026, 12, 8, 6, 0)
    check(
        RoutineNotificationPlan.rollingWindowDays == 4
            && RoutineNotificationPlan.checkinReservedBudget + RoutineNotificationPlan.rollingWindowDays <= RoutineNotificationPlan.iosPendingLimit,
        "rollingWindowDays (4) + 60 check-ins stays strictly within iOS 64-notification ceiling"
    )
    var scheduled = RoutineNotificationPlan.plannedNotifications(
        store: store,
        now: at0600,
        calendar: utcCalendar,
        daysAhead: 30
    )
    check(scheduled.count == 4, "before skip at 06:00, daysAhead:30 is clamped to 4 upcoming mornings (<= 64 total pending cap)")
    check(
        scheduled.first?.identifier == "net.focusbro.app.focuslock.morning.2026-12-08",
        "before skip at 06:00, today's 07:00 notification is armed"
    )

    var syncCalls = 0
    var cancelCalls = 0
    let viewModel = RoutineViewModel(
        store: store,
        clock: { "2026-12-08" },
        syncNotifications: { updatedStore in
            syncCalls += 1
            scheduled = RoutineNotificationPlan.plannedNotifications(
                store: updatedStore,
                now: at0600,
                calendar: utcCalendar,
                daysAhead: 30
            )
        },
        cancelNotifications: {
            cancelCalls += 1
            scheduled = []
        }
    )

    // User taps "Skip this morning" at 06:00 and backgrounds the app
    viewModel.skipThisMorning()

    check(viewModel.isSkippedToday == true, "viewModel reflects skipped state")
    check(syncCalls == 1, "skipThisMorning triggers immediate notification resync")
    check(cancelCalls == 0, "skipThisMorning resyncs future days rather than disabling routine")
    check(scheduled.count == 3, "today is removed while tomorrow..day+3 remain armed (3 slots)")
    check(
        !scheduled.contains(where: { $0.identifier == "net.focusbro.app.focuslock.morning.2026-12-08" }),
        "today's 2026-12-08 07:00 notification is omitted so iOS will not deliver it in background"
    )
    check(
        scheduled.first?.identifier == "net.focusbro.app.focuslock.morning.2026-12-09",
        "tomorrow's 2026-12-09 07:00 notification remains armed"
    )

    let clearWindow = RoutineNotificationPlan.windowIdentifiers(now: at0600, calendar: utcCalendar)
    check(
        clearWindow.contains("net.focusbro.app.focuslock.morning")
            && clearWindow.contains("net.focusbro.app.focuslock.morning.2026-12-08"),
        "synchronous removal window includes both legacy identifier and today's dated identifier"
    )
}

// 4. Completing all steps before wake time (web ticked + native manual step) also cancels today's pending notification
runSuite("Completing all steps before 07:00 cancels today's pending notification; post-wake omits today") {
    let kv = InMemoryKv()
    let store = RoutineStore(kv: kv)
    let routine = try Routine.of(
        hour: 7,
        minute: 0,
        rawSteps: [("today-list", ""), ("manual", "Stretch")]
    )
    store.save(routine)

    let at0610 = utcDate(2026, 12, 8, 6, 10)
    var scheduled = RoutineNotificationPlan.plannedNotifications(
        store: store,
        now: at0610,
        calendar: utcCalendar,
        daysAhead: 7
    )
    var bridgeOnChangeCalls = 0

    // Step 1 of 2 completed from /me/ over FocusLockBridge
    let tickReply = FocusLockBridge.handle(
        "{\"op\":\"ticked\"}",
        store: store,
        clock: { "2026-12-08" },
        onChange: {
            bridgeOnChangeCalls += 1
            scheduled = RoutineNotificationPlan.plannedNotifications(
                store: store,
                now: at0610,
                calendar: utcCalendar,
                daysAhead: 7
            )
        }
    )
    check(tickReply.contains("\"on\":true"), "ticked returns active status")
    check(bridgeOnChangeCalls == 1, "FocusLockBridge ticked invokes onChange to resync notifications")
    check(
        scheduled.first?.identifier == "net.focusbro.app.focuslock.morning.2026-12-08",
        "1 of 2 steps done still keeps 07:00 reminder armed"
    )

    // Step 2 of 2 completed natively at 06:15
    let at0615 = utcDate(2026, 12, 8, 6, 15)
    let viewModel = RoutineViewModel(
        store: store,
        clock: { "2026-12-08" },
        syncNotifications: { updatedStore in
            scheduled = RoutineNotificationPlan.plannedNotifications(
                store: updatedStore,
                now: at0615,
                calendar: utcCalendar,
                daysAhead: 7
            )
        },
        cancelNotifications: {
            scheduled = []
        }
    )
    viewModel.markManualDone(at: 1)
    check(viewModel.allStepsDoneToday == true, "all steps done at 06:15")
    check(
        scheduled.first?.identifier == "net.focusbro.app.focuslock.morning.2026-12-09",
        "once all steps are done at 06:15, today's 07:00 notification is cancelled"
    )

    // Post-wake time on a fresh day omits today's already-passed 07:00 slot
    let nextDay0830 = utcDate(2026, 12, 9, 8, 30)
    let afterWakePlan = RoutineNotificationPlan.plannedNotifications(
        store: store,
        now: nextDay0830,
        calendar: utcCalendar,
        daysAhead: 7
    )
    check(
        afterWakePlan.first?.identifier == "net.focusbro.app.focuslock.morning.2026-12-10",
        "at 08:30 after 07:00 wake time, today is omitted and tomorrow 2026-12-10 is first"
    )

    // Turning routine off clears store, resets schedulingFailed, and cancels all notifications
    viewModel.recordSchedulingResult(failed: true)
    check(viewModel.schedulingFailed == true, "RoutineViewModel surfaces scheduling errors")
    viewModel.turnRoutineOff()
    check(viewModel.schedulingFailed == false, "turnRoutineOff clears schedulingFailed banner")
    check(store.load() == nil && scheduled.isEmpty, "turnRoutineOff wipes store and clears scheduled notifications")
}

// 4b. Session cookie ownership & sign-out wipe (prevents cross-user leakage of manual labels via Quick Action)
runSuite("RoutineSessionPolicy & reconcileSession wipe manual labels on sign-out or account switch") {
    func fakeJwt(sub: String, expEpoch: Int) -> String {
        let header = Data("{\"alg\":\"HS256\"}".utf8).base64EncodedString()
        let payload = Data("{\"sub\":\"\(sub)\",\"exp\":\(expEpoch)}".utf8)
            .base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return "\(header).\(payload).sig"
    }

    let now = utcDate(2026, 12, 8, 8, 0)
    let futureExp = Int(now.timeIntervalSince1970) + 3600
    let pastExp = Int(now.timeIntervalSince1970) - 60

    let aliceCookies = [
        SessionCookieDescriptor(
            domain: "focusbro.net",
            name: "__Host-focusbro_session",
            value: fakeJwt(sub: "user-alice", expEpoch: futureExp)
        )
    ]
    let bobCookies = [
        SessionCookieDescriptor(
            domain: "focusbro.net",
            name: "__Host-focusbro_session",
            value: fakeJwt(sub: "user-bob", expEpoch: futureExp)
        )
    ]
    let expiredCookies = [
        SessionCookieDescriptor(
            domain: "focusbro.net",
            name: "__Host-focusbro_session",
            value: fakeJwt(sub: "user-alice", expEpoch: pastExp)
        )
    ]

    check(RoutineSessionPolicy.activeAccountId(from: aliceCookies, now: now) == "user-alice", "extracts Alice sub from valid __Host-focusbro_session")
    check(RoutineSessionPolicy.activeAccountId(from: [], now: now) == nil, "returns nil when cookie is cleared on sign-out")
    check(RoutineSessionPolicy.activeAccountId(from: expiredCookies, now: now) == nil, "returns nil when JWT exp has passed")

    let tempBase = FileManager.default.temporaryDirectory
        .appendingPathComponent("focuslock-session-test-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tempBase) }
    let fileKv = FileBackedRoutineKv(baseDirectory: tempBase, purgeLegacyUserDefaultsSuite: false)
    let store = RoutineStore(kv: fileKv)

    var activeAccount: String? = "user-alice"
    let setReply = FocusLockBridge.handle(
        "{\"op\":\"setRoutine\",\"hour\":7,\"minute\":0,\"steps\":[{\"kind\":\"today-list\"},{\"kind\":\"manual\",\"label\":\"Take morning medication\"}]}",
        store: store,
        clock: { "2026-12-08" },
        activeAccountId: { activeAccount }
    )
    check(setReply.contains("\"on\":true"), "Alice saves routine while signed in")
    check(store.boundAccount() == "user-alice", "routine bound to user-alice")
    check(store.reconcileSession(activeAccountId: "user-alice") == false && store.load() != nil, "same user preserves routine")

    // Alice signs out -> cookie cleared -> reconcileSession wipes routine.plist from disk
    activeAccount = nil
    check(store.reconcileSession(activeAccountId: nil) == true, "sign-out triggers wipe")
    check(store.load() == nil && !FileManager.default.fileExists(atPath: fileKv.fileURL.path), "Alice's manual labels deleted from disk on sign-out")
    let signedOutStatus = FocusLockBridge.handle(
        "{\"op\":\"status\"}",
        store: store,
        clock: { "2026-12-08" },
        activeAccountId: { activeAccount }
    )
    check(signedOutStatus == "{\"available\":true,\"on\":false}", "signed-out status reports off")
    let signedOutSet = FocusLockBridge.handle(
        "{\"op\":\"setRoutine\",\"hour\":7,\"minute\":0,\"steps\":[{\"kind\":\"today-list\"}]}",
        store: store,
        clock: { "2026-12-08" },
        activeAccountId: { activeAccount }
    )
    check(signedOutSet == "{\"available\":true,\"error\":\"signed-out\"}", "signed-out setRoutine refused")

    // Alice saves again, then Bob's session replaces Alice's without an intermediate empty state -> wiped
    activeAccount = "user-alice"
    _ = FocusLockBridge.handle(
        "{\"op\":\"setRoutine\",\"hour\":7,\"minute\":0,\"steps\":[{\"kind\":\"manual\",\"label\":\"Alice private step\"}]}",
        store: store,
        clock: { "2026-12-08" },
        activeAccountId: { activeAccount }
    )
    check(store.load()?.steps.first?.label == "Alice private step", "Alice routine saved")
    let bobId = RoutineSessionPolicy.activeAccountId(from: bobCookies, now: now)
    check(store.reconcileSession(activeAccountId: bobId) == true && store.load() == nil, "account switch to user-bob wipes Alice's routine")
}

// 5. FocusLockBridge security: origin/main-frame pinning, 4096 UTF-8 byte cap (including multibyte CJK), strict ints, and blocked native ops
runSuite("FocusLockBridge origin pinning, UTF-8 byte cap, boolean rejection, and op allowlist") {
    check(FocusLockBridge.accept(isMainFrame: true, sourceOrigin: "https://focusbro.net") == true, "accepts https://focusbro.net main frame")
    check(FocusLockBridge.accept(isMainFrame: false, sourceOrigin: "https://focusbro.net") == false, "rejects subframe")
    check(FocusLockBridge.accept(isMainFrame: true, sourceOrigin: "https://localhost") == false, "rejects https://localhost")
    check(FocusLockBridge.accept(isMainFrame: true, sourceOrigin: "capacitor://localhost") == false, "rejects capacitor://localhost")
    check(FocusLockBridge.accept(isMainFrame: true, sourceOrigin: "http://focusbro.net") == false, "rejects http://")
    check(FocusLockBridge.accept(isMainFrame: true, sourceOrigin: "https://sub.focusbro.net") == false, "rejects subdomain")
    check(FocusLockBridge.accept(isMainFrame: true, sourceOrigin: "https://focusbro.net:8443") == false, "rejects non-default port")
    check(FocusLockBridge.originString(protocol: "HTTPS", host: "FocusBro.NET", port: 0) == "https://focusbro.net", "normalizes default port 0")
    check(FocusLockBridge.originString(protocol: "https", host: "focusbro.net", port: 8443) == "https://focusbro.net:8443", "preserves explicit port")

    let store = RoutineStore(kv: InMemoryKv())

    // 2,000 CJK characters = 2,000 UTF-16 code units (<4096) but 6,000 UTF-8 bytes (>4096) -> MUST reject as too-large
    let multibytePayload = "{\"op\":\"status\",\"pad\":\"" + String(repeating: "晨", count: 2000) + "\"}"
    check(multibytePayload.utf16.count < 4096 && multibytePayload.utf8.count > 4096, "CJK test payload exceeds 4096 UTF-8 bytes only")
    let oversizeReply = FocusLockBridge.handle(multibytePayload, store: store, clock: { "2026-12-08" })
    check(oversizeReply == "{\"available\":true,\"error\":\"too-large\"}", "rejects >4096 UTF-8 byte multibyte payload")

    // Bridged JSON booleans (`true`/`false`) must not coerce to NSNumber 1/0 for hour/minute
    let boolHourReply = FocusLockBridge.handle(
        "{\"op\":\"setRoutine\",\"hour\":true,\"minute\":0,\"steps\":[{\"kind\":\"today-list\"}]}",
        store: store,
        clock: { "2026-12-08" }
    )
    check(boolHourReply == "{\"available\":true,\"error\":\"invalid\"}", "rejects boolean hour")

    // Valid setRoutine round-trips cleanly
    let setReply = FocusLockBridge.handle(
        "{\"op\":\"setRoutine\",\"hour\":6,\"minute\":45,\"steps\":[{\"kind\":\"today-list\"},{\"kind\":\"manual\",\"label\":\"Make tea\"}]}",
        store: store,
        clock: { "2026-12-08" }
    )
    check(setReply.contains("\"on\":true") && setReply.contains("\"hour\":6") && setReply.contains("\"minute\":45"), "setRoutine saves valid routine")

    // Native-only mutations are unreachable from web messages
    for forbiddenOp in ["skipToday", "completeManual", "disable"] {
        let reply = FocusLockBridge.handle("{\"op\":\"\(forbiddenOp)\"}", store: store, clock: { "2026-12-08" })
        check(reply == "{\"available\":true,\"error\":\"unknown-op\"}", "web bridge blocks \(forbiddenOp)")
    }
}

// 6. Info.plist & App.entitlements binary/XML plist verification
runSuite("Info.plist declares LSApplicationQueriesSchemes=[shortcuts] and App.entitlements has zero unapproved entitlements") {
    let cwd = URL(fileURLWithPath: FileManager.default.currentDirectoryPath, isDirectory: true)
    let infoPlistURL = cwd.appendingPathComponent("App/Info.plist")
    let infoData = try Data(contentsOf: infoPlistURL)
    let rawPlist = try PropertyListSerialization.propertyList(from: infoData, options: [], format: nil)
    guard let plist = rawPlist as? [String: Any] else {
        check(false, "App/Info.plist did not deserialize as dictionary")
        return
    }

    let queriedSchemes = plist["LSApplicationQueriesSchemes"] as? [String] ?? []
    check(
        queriedSchemes.contains("shortcuts"),
        "Info.plist LSApplicationQueriesSchemes must declare 'shortcuts' so canOpenURL(shortcuts://) succeeds on iOS"
    )

    let shortcutItems = plist["UIApplicationShortcutItems"] as? [[String: Any]] ?? []
    check(
        shortcutItems.contains(where: { ($0["UIApplicationShortcutItemType"] as? String) == "net.focusbro.app.morning-routine" }),
        "Info.plist registers Morning routine quick action"
    )

    let urlTypes = plist["CFBundleURLTypes"] as? [[String: Any]] ?? []
    let schemes = urlTypes.flatMap { $0["CFBundleURLSchemes"] as? [String] ?? [] }
    check(schemes.contains("focusbro"), "Info.plist registers focusbro:// URL scheme")

    let entitlementsURL = cwd.appendingPathComponent("App/App.entitlements")
    let entData = try Data(contentsOf: entitlementsURL)
    let rawEnt = try PropertyListSerialization.propertyList(from: entData, options: [], format: nil)
    guard let entitlements = rawEnt as? [String: Any] else {
        check(false, "App/App.entitlements did not deserialize as dictionary")
        return
    }
    check(entitlements["com.apple.developer.family-controls"] == nil, "FamilyControls absent in Mechanism A")
    check(entitlements["com.apple.developer.managed-settings"] == nil, "ManagedSettings absent in Mechanism A")
    check(entitlements["com.apple.developer.device-activity"] == nil, "DeviceActivity absent in Mechanism A")
    check(entitlements["aps-environment"] == nil, "aps-environment absent in Mechanism A")
}

if failureCount > 0 {
    FileHandle.standardError.write(Data("FocusLockSwiftTests FAILED (\(failureCount) failures, \(passCount) assertions passed)\n".utf8))
    exit(1)
}
print("ALL PASS (\(passCount) Swift assertions)")
