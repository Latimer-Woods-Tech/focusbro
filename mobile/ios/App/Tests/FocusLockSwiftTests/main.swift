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

    // Law 1 P2-2 fail-closed cleanup proof: if backup exclusion throws AFTER routine.plist is written,
    // both routine.plist and its backing directory MUST be removed (removing either removeItem in catch fails this test).
    var sawDirectoryExclusion = false
    var plistExistedBeforeThrow = false
    let failingFileKv = FileBackedRoutineKv(
        baseDirectory: tempBase,
        purgeLegacyUserDefaultsSuite: false,
        excludeFromBackup: { url in
            if url.lastPathComponent == FileBackedRoutineKv.fileName {
                plistExistedBeforeThrow = FileManager.default.fileExists(atPath: url.path)
                throw CocoaError(.fileWriteNoPermission)
            }
            sawDirectoryExclusion = true
        }
    )
    let failingStore = RoutineStore(kv: failingFileKv)
    failingStore.save(routine)
    check(sawDirectoryExclusion && plistExistedBeforeThrow, "routine.plist was written to disk before file backup exclusion threw")
    check(!FileManager.default.fileExists(atPath: failingFileKv.fileURL.path), "fail-closed catch deleted routine.plist after exclusion throw")
    check(!FileManager.default.fileExists(atPath: failingFileKv.directoryURL.path), "fail-closed catch deleted backing directory after exclusion throw")
    check(failingStore.load() == nil, "store reads nil after fail-closed write cleanup")

    // Also verify RoutineStore's injectable excludeFromBackup convenience initializer directly
    let tempBase2 = FileManager.default.temporaryDirectory
        .appendingPathComponent("focuslock-test-store-inject-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tempBase2) }
    let expectedDir2 = tempBase2.appendingPathComponent(RoutineStore.suiteName, isDirectory: true)
    let expectedFile2 = expectedDir2.appendingPathComponent(FileBackedRoutineKv.fileName, isDirectory: false)
    var conveniencePlistExisted = false
    let injectedStore = RoutineStore(
        baseDirectory: tempBase2,
        purgeLegacyUserDefaultsSuite: false,
        excludeFromBackup: { url in
            if url.lastPathComponent == FileBackedRoutineKv.fileName {
                conveniencePlistExisted = FileManager.default.fileExists(atPath: url.path)
                throw CocoaError(.fileWriteUnknown)
            }
        }
    )
    injectedStore.save(routine)
    check(conveniencePlistExisted, "RoutineStore injectable excludeFromBackup ran after plist write")
    check(!FileManager.default.fileExists(atPath: expectedFile2.path), "RoutineStore fail-closed cleanup removed routine.plist")
    check(!FileManager.default.fileExists(atPath: expectedDir2.path), "RoutineStore fail-closed cleanup removed directory")
    check(injectedStore.load() == nil, "RoutineStore reads nil after fail-closed exclusion error")
}

// 3. Early skip before wake time cancels today's pending background notification while keeping tomorrow..N armed
final class FakeNotificationCenterClient: RoutineNotificationCenterClient {
    var pending: [String: PlannedRoutineNotification] = [:]
    var nonRoutinePendingIds: Set<String> = []
    var deliveredIds: Set<String> = []
    var authStatus: RoutineNotificationAuthStatus = .authorized
    var deferFetchPending: Bool = false
    var queuedFetchCallbacks: [([String]) -> Void] = []
    var deferAddPlanned: Bool = false
    var queuedAddCompletions: [() -> Void] = []
    var addCallCount: Int = 0
    var nextAddError: String? = nil

    func removePending(identifiers: [String]) {
        for id in identifiers {
            pending.removeValue(forKey: id)
            nonRoutinePendingIds.remove(id)
        }
    }

    func removeDelivered(identifiers: [String]) {
        for id in identifiers {
            deliveredIds.remove(id)
        }
    }

    func checkAuthorization(completion: @escaping (RoutineNotificationAuthStatus) -> Void) {
        completion(authStatus)
    }

    func requestAuthorization(completion: @escaping (Bool, String?) -> Void) {
        completion(true, nil)
    }

    func fetchPendingIdentifiers(completion: @escaping ([String]) -> Void) {
        let snapshot = Array(pending.keys) + Array(nonRoutinePendingIds)
        if deferFetchPending {
            queuedFetchCallbacks.append { [weak self] _ in
                guard let self = self else { return }
                let liveSnapshot = Array(self.pending.keys) + Array(self.nonRoutinePendingIds)
                completion(liveSnapshot)
            }
        } else {
            completion(snapshot)
        }
    }

    func addPlanned(_ item: PlannedRoutineNotification, useTimeSensitive: Bool, completion: @escaping (String?) -> Void) {
        addCallCount += 1
        if deferAddPlanned {
            queuedAddCompletions.append { [weak self] in
                if let err = self?.nextAddError {
                    completion(err)
                    return
                }
                self?.pending[item.identifier] = item
                completion(nil)
            }
            return
        }
        if let err = nextAddError {
            completion(err)
            return
        }
        pending[item.identifier] = item
        completion(nil)
    }
}

runSuite("Steady-state daily repeating trigger (1 slot, never expires) + early skip at 06:00 queues 4 non-repeating future slots") {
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
    let initialPlan = RoutineNotificationPlan.plannedNotifications(
        store: store,
        now: at0600,
        calendar: utcCalendar
    )
    check(
        initialPlan.count == 1
            && initialPlan.first?.identifier == "net.focusbro.app.focuslock.morning.daily"
            && initialPlan.first?.repeatsDaily == true,
        "before skip at 06:00, uses 1 repeating daily calendar trigger (60 + 1 <= 64, never expires)"
    )

    let coordinator = RoutineNotificationCoordinator()
    let fakeCenter = FakeNotificationCenterClient()
    coordinator.sync(client: fakeCenter, store: store, now: { at0600 }, calendar: utcCalendar)
    check(fakeCenter.pending.keys.sorted() == ["net.focusbro.app.focuslock.morning.daily"], "production coordinator arms .daily trigger")

    let viewModel = RoutineViewModel(
        store: store,
        clock: { "2026-12-08" },
        nowProvider: { at0600 },
        calendar: utcCalendar,
        syncNotifications: { updatedStore in
            coordinator.sync(client: fakeCenter, store: updatedStore, now: { at0600 }, calendar: utcCalendar)
        },
        cancelNotifications: {
            coordinator.cancel(client: fakeCenter, now: at0600, calendar: utcCalendar)
        }
    )
    check(viewModel.isPreWakeWindowed == false, "not pre-wake windowed before skip")

    // User taps "Skip this morning" at 06:00 and backgrounds the app
    viewModel.skipThisMorning()

    check(viewModel.isSkippedToday == true, "viewModel reflects skipped state")
    check(viewModel.isPreWakeWindowed == true, "viewModel enters pre-wake 4-morning window")
    check(!fakeCenter.pending.keys.contains("net.focusbro.app.focuslock.morning.daily"), "coordinator removes .daily so 07:00 today cannot fire in background")
    check(fakeCenter.pending.count == 4, "tomorrow..day+4 (4 non-repeating slots) armed in production coordinator")
    check(
        !fakeCenter.pending.keys.contains("net.focusbro.app.focuslock.morning.2026-12-08")
            && fakeCenter.pending.keys.contains("net.focusbro.app.focuslock.morning.2026-12-09"),
        "today 2026-12-08 omitted while tomorrow 2026-12-09 is armed"
    )

    let clearWindow = RoutineNotificationPlan.windowIdentifiers(now: at0600, calendar: utcCalendar)
    check(
        clearWindow.contains("net.focusbro.app.focuslock.morning")
            && clearWindow.contains("net.focusbro.app.focuslock.morning.daily")
            && clearWindow.contains("net.focusbro.app.focuslock.morning.2026-12-08"),
        "synchronous removal window includes legacy, .daily, and today's dated identifier"
    )
}

// 4. Completing all steps before wake time + post-wake restoration of 1-slot infinite daily trigger + Law 1 generation fencing
runSuite("Pre-wake completion, post-wake .daily restoration, and Law 1 delayed-callback opt-out fencing") {
    let kv = InMemoryKv()
    let store = RoutineStore(kv: kv)
    let routine = try Routine.of(
        hour: 7,
        minute: 0,
        rawSteps: [("today-list", ""), ("manual", "Stretch")]
    )
    store.save(routine)

    let coordinator = RoutineNotificationCoordinator()
    let fakeCenter = FakeNotificationCenterClient()
    let at0610 = utcDate(2026, 12, 8, 6, 10)
    coordinator.sync(client: fakeCenter, store: store, now: { at0610 }, calendar: utcCalendar)

    var bridgeOnChangeCalls = 0
    let tickReply = FocusLockBridge.handle(
        "{\"op\":\"ticked\"}",
        store: store,
        clock: { "2026-12-08" },
        onChange: {
            bridgeOnChangeCalls += 1
            coordinator.sync(client: fakeCenter, store: store, now: { at0610 }, calendar: utcCalendar)
        }
    )
    check(tickReply.contains("\"on\":true") && bridgeOnChangeCalls == 1, "FocusLockBridge ticked invokes onChange")
    check(fakeCenter.pending.keys.contains("net.focusbro.app.focuslock.morning.daily"), "1 of 2 steps done still keeps 07:00 .daily reminder armed")

    let at0615 = utcDate(2026, 12, 8, 6, 15)
    let viewModel = RoutineViewModel(
        store: store,
        clock: { "2026-12-08" },
        nowProvider: { at0615 },
        calendar: utcCalendar,
        syncNotifications: { updatedStore in
            coordinator.sync(client: fakeCenter, store: updatedStore, now: { at0615 }, calendar: utcCalendar)
        },
        cancelNotifications: {
            coordinator.cancel(client: fakeCenter, now: at0615, calendar: utcCalendar)
        }
    )
    viewModel.markManualDone(at: 1)
    check(viewModel.allStepsDoneToday == true, "all steps done at 06:15")
    check(!fakeCenter.pending.keys.contains("net.focusbro.app.focuslock.morning.daily") && fakeCenter.pending.count == 4, "pre-wake completion switches to 4 future slots")

    // Reopening at 08:30 (post-wake!) restores the 1-slot infinite repeating daily trigger!
    let sameDay0830 = utcDate(2026, 12, 8, 8, 30)
    coordinator.sync(client: fakeCenter, store: store, now: { sameDay0830 }, calendar: utcCalendar)
    check(
        fakeCenter.pending.keys.sorted() == ["net.focusbro.app.focuslock.morning.daily"],
        "at 08:30 after 07:00 wake time, 1-slot infinite .daily trigger is restored"
    )

    // Law 1 generation-fence proof #1 (STORE REMAINS ENABLED!):
    // Removing `generation == opGen` MUST fail this test even though `store.load() != nil` remains true throughout.
    let baselineAdds = fakeCenter.addCallCount
    fakeCenter.deferFetchPending = true
    coordinator.sync(client: fakeCenter, store: store, now: { sameDay0830 }, calendar: utcCalendar) // opGen A (paused)
    check(fakeCenter.queuedFetchCallbacks.count == 1, "opGen A pending lookup held in flight while store is enabled")
    let staleOpACallback = fakeCenter.queuedFetchCallbacks.removeFirst()
    fakeCenter.deferFetchPending = false
    let updatedRoutine = try Routine.of(hour: 8, minute: 15, rawSteps: [("today-list", "")])
    store.save(updatedRoutine)
    coordinator.sync(client: fakeCenter, store: store, now: { sameDay0830 }, calendar: utcCalendar) // opGen B completes (1 add)
    check(fakeCenter.addCallCount == baselineAdds + 1, "opGen B performed exactly 1 addPlanned")
    staleOpACallback([]) // Resume stale opGen A while store.load() != nil!
    check(
        fakeCenter.addCallCount == baselineAdds + 1
            && fakeCenter.pending["net.focusbro.app.focuslock.morning.daily"]?.hour == 8,
        "stale opGen A is rejected by generation fence even with enabled store (0 extra addPlanned calls)"
    )

    // Law 1 P1 pre-insertion / XPC-in-flight race proof #2:
    // Sync passes generation check and submits addPlanned, pausing IMMEDIATELY before insertion (`deferAddPlanned = true`);
    // user then taps turnRoutineOff() (clearing store + running cancel sweep); finally the in-flight XPC insertion lands ->
    // coordinator's post-insertion completion fence MUST immediately remove the obsolete insertion!
    fakeCenter.deferAddPlanned = true
    coordinator.sync(client: fakeCenter, store: store, now: { sameDay0830 }, calendar: utcCalendar)
    check(fakeCenter.queuedAddCompletions.count == 1, "addPlanned paused mid-flight after passing pre-add check")
    viewModel.turnRoutineOff()
    check(store.load() == nil && fakeCenter.pending.isEmpty, "turnRoutineOff cleared store and ran cancel before XPC add landed")
    let inFlightAdds = fakeCenter.queuedAddCompletions
    fakeCenter.queuedAddCompletions.removeAll()
    fakeCenter.deferAddPlanned = false
    for finishAdd in inFlightAdds { finishAdd() }
    check(fakeCenter.pending.isEmpty, "post-insertion generation fence immediately removes obsolete XPC add after opt-out")

    // Law 1 cancel-sweep generation proof #3: a delayed cancel sweep MUST NOT delete notifications added by a newer sync
    fakeCenter.deferFetchPending = true
    coordinator.cancel(client: fakeCenter, now: sameDay0830, calendar: utcCalendar)
    let delayedCancelSweep = fakeCenter.queuedFetchCallbacks.removeFirst()
    fakeCenter.deferFetchPending = false
    store.save(routine)
    coordinator.sync(client: fakeCenter, store: store, now: { sameDay0830 }, calendar: utcCalendar)
    check(fakeCenter.pending.count == 1, "newer sync re-enabled .daily reminder")
    delayedCancelSweep(["net.focusbro.app.focuslock.morning.daily"])
    check(fakeCenter.pending.count == 1, "stale cancel sweep does not delete reminder from newer sync generation")

    // Law 1 P2-1 enabled-replacement delayed-add race proof #4:
    // Sync A (07:00) submits .morning.daily and pauses in addPlanned; Sync B (08:30, store STILL ENABLED) completes
    // while A is in flight; then A's late XPC add/completion arrives. Coordinator MUST protect and restore B's 08:30
    // .morning.daily trigger (never deleting .morning.daily and never leaving it stuck at 07:00).
    let routine0700 = try Routine.of(hour: 7, minute: 0, rawSteps: [("today-list", "")])
    let routine0830 = try Routine.of(hour: 8, minute: 30, rawSteps: [("today-list", "")])
    store.save(routine0700)
    fakeCenter.deferAddPlanned = true
    coordinator.sync(client: fakeCenter, store: store, now: { sameDay0830 }, calendar: utcCalendar) // Sync A (07:00, paused in addPlanned)
    check(fakeCenter.queuedAddCompletions.count == 1, "Sync A (07:00) addPlanned held in flight")
    let delayedSyncAAdd = fakeCenter.queuedAddCompletions.removeFirst()
    fakeCenter.deferAddPlanned = false

    store.save(routine0830)
    coordinator.sync(client: fakeCenter, store: store, now: { sameDay0830 }, calendar: utcCalendar) // Sync B (08:30, completes immediately)
    check(
        fakeCenter.pending["net.focusbro.app.focuslock.morning.daily"]?.hour == 8
            && fakeCenter.pending["net.focusbro.app.focuslock.morning.daily"]?.minute == 30,
        "Sync B scheduled .morning.daily at 08:30 while Sync A was still in flight"
    )

    delayedSyncAAdd() // Late XPC delivery + completion from superseded Sync A (07:00)
    check(
        fakeCenter.pending.keys.sorted() == ["net.focusbro.app.focuslock.morning.daily"],
        "late Sync A completion must NOT delete Sync B's active .morning.daily notification"
    )
    check(
        fakeCenter.pending["net.focusbro.app.focuslock.morning.daily"]?.hour == 8
            && fakeCenter.pending["net.focusbro.app.focuslock.morning.daily"]?.minute == 30,
        "late Sync A completion restores Sync B's 08:30 .morning.daily trigger rather than leaving stale 07:00"
    )

    // Law 1 P2-1 non-overlapping identifier scrub proof #5:
    // Sync A submits 4 dated pre-wake slots (06:15, skipped today) and pauses in addPlanned; Sync B runs post-wake (08:30)
    // and schedules steady-state .morning.daily; when A's 4 late completions arrive, A's unowned dated slots are scrubbed
    // while B's active .morning.daily remains untouched.
    store.save(routine0830)
    store.skipToday(today: "2026-12-08")
    fakeCenter.deferAddPlanned = true
    coordinator.sync(client: fakeCenter, store: store, now: { at0615 }, calendar: utcCalendar) // Sync A (4 dated slots paused)
    check(fakeCenter.queuedAddCompletions.count == 4, "Sync A queued 4 pre-wake dated addPlanned calls")
    let delayedDatedAdds = fakeCenter.queuedAddCompletions
    fakeCenter.queuedAddCompletions.removeAll()
    fakeCenter.deferAddPlanned = false

    coordinator.sync(client: fakeCenter, store: store, now: { sameDay0830 }, calendar: utcCalendar) // Sync B (post-wake .morning.daily)
    for finishDatedAdd in delayedDatedAdds { finishDatedAdd() }
    check(
        fakeCenter.pending.keys.sorted() == ["net.focusbro.app.focuslock.morning.daily"]
            && fakeCenter.pending["net.focusbro.app.focuslock.morning.daily"]?.hour == 8
            && fakeCenter.pending["net.focusbro.app.focuslock.morning.daily"]?.minute == 30,
        "late dated completions from Sync A are scrubbed while Sync B's active .morning.daily (08:30) stays armed"
    )

    // Law 1 64-notification budget & error flag proof: 62 existing check-ins leave only 2 slots for a 4-slot pre-wake skip
    store.save(routine)
    store.skipToday(today: "2026-12-08")
    for idx in 0..<62 { fakeCenter.nonRoutinePendingIds.insert("checkin-\(idx)") }
    var reportedOk: Bool? = nil
    coordinator.sync(client: fakeCenter, store: store, now: { at0615 }, calendar: utcCalendar) { ok in
        reportedOk = ok
    }
    check(fakeCenter.nonRoutinePendingIds.count == 62, "zero check-in reminders evicted")
    check(fakeCenter.pending.count == 2, "clamped to 2 remaining iOS notification slots (62 + 2 == 64)")
    check(reportedOk == false && coordinator.lastSchedulingFailed == true, "surfaces scheduling failure when 64-slot ceiling truncates plan")
}

// 4b. Tri-state SessionAuthState (cold-launch .loading safe, anonymous /me/ safe, sign-out & account-switch wipe)
runSuite("RoutineSessionPolicy & SessionAuthState preserve cold-launch/anonymous state and wipe account-bound labels on sign-out or switch") {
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

    let aliceCookies = [SessionCookieDescriptor(domain: "focusbro.net", name: "__Host-focusbro_session", value: fakeJwt(sub: "user-alice", expEpoch: futureExp))]
    let bobCookies = [SessionCookieDescriptor(domain: "focusbro.net", name: "__Host-focusbro_session", value: fakeJwt(sub: "user-bob", expEpoch: futureExp))]
    let expiredCookies = [SessionCookieDescriptor(domain: "focusbro.net", name: "__Host-focusbro_session", value: fakeJwt(sub: "user-alice", expEpoch: pastExp))]

    check(RoutineSessionPolicy.activeAccountId(from: aliceCookies, now: now) == "user-alice", "extracts Alice sub")
    check(RoutineSessionPolicy.activeAccountId(from: [], now: now) == nil, "nil when signed out")
    check(RoutineSessionPolicy.activeAccountId(from: expiredCookies, now: now) == nil, "nil when expired")

    let tempBase = FileManager.default.temporaryDirectory
        .appendingPathComponent("focuslock-session-test-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tempBase) }
    let fileKv = FileBackedRoutineKv(baseDirectory: tempBase, purgeLegacyUserDefaultsSuite: false)
    let store = RoutineStore(kv: fileKv)

    // 1. Anonymous visitor on /me/ before first word (.signedOut, boundAccount == nil) CAN save a routine
    var currentState: SessionAuthState = .signedOut
    let anonReply = FocusLockBridge.handle(
        "{\"op\":\"setRoutine\",\"hour\":7,\"minute\":0,\"steps\":[{\"kind\":\"today-list\"},{\"kind\":\"manual\",\"label\":\"Take morning medication\"}]}",
        store: store,
        clock: { "2026-12-08" },
        sessionState: { currentState }
    )
    check(anonReply.contains("\"on\":true") && store.boundAccount() == nil, "anonymous /me/ visitor saves routine cleanly")

    // 2. Alice signs in (or saves first word minting guest session) -> routine binds to user-alice
    currentState = .signedIn("user-alice")
    check(store.reconcileSession(state: currentState) == false && store.boundAccount() == "user-alice", "binds to user-alice on sign-in")

    // 3. Cold-launch .loading before getAllCookies returns NEVER wipes Alice's saved routine
    currentState = .loading
    let coldStatus = FocusLockBridge.handle(
        "{\"op\":\"status\"}",
        store: store,
        clock: { "2026-12-08" },
        sessionState: { currentState }
    )
    check(coldStatus.contains("\"on\":true") && store.load() != nil, "cold-launch .loading state preserves Alice's routine")

    // 4. Alice signs out (.signedOut while boundAccount == user-alice) -> wipes routine.plist from disk
    currentState = .signedOut
    check(store.reconcileSession(state: currentState) == true, "sign-out wipes account-bound routine")
    check(store.load() == nil && !FileManager.default.fileExists(atPath: fileKv.fileURL.path), "Alice's manual labels deleted from disk on sign-out")

    // 5. Alice saves while signed in, then Bob signs in -> wipes Alice's routine
    currentState = .signedIn("user-alice")
    _ = FocusLockBridge.handle(
        "{\"op\":\"setRoutine\",\"hour\":7,\"minute\":0,\"steps\":[{\"kind\":\"manual\",\"label\":\"Alice private step\"}]}",
        store: store,
        clock: { "2026-12-08" },
        sessionState: { currentState }
    )
    check(store.boundAccount() == "user-alice", "bound to user-alice")
    let bobId = RoutineSessionPolicy.activeAccountId(from: bobCookies, now: now)!
    check(store.reconcileSession(state: .signedIn(bobId)) == true && store.load() == nil, "account switch to user-bob wipes Alice's routine")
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

    // Law 1 entry-point test on processIncomingMessage (used directly by userContentController(_:didReceive:replyHandler:))
    check(
        FocusLockBridge.processIncomingMessage(
            messageName: "focusLockNative",
            isMainFrame: false,
            sourceOrigin: "https://focusbro.net",
            body: "{\"op\":\"status\"}",
            store: store,
            clock: { "2026-12-08" }
        ) == nil,
        "processIncomingMessage rejects subframe messages with nil"
    )
    check(
        FocusLockBridge.processIncomingMessage(
            messageName: "focusLockNative",
            isMainFrame: true,
            sourceOrigin: "https://evil.example",
            body: "{\"op\":\"status\"}",
            store: store,
            clock: { "2026-12-08" }
        ) == nil,
        "processIncomingMessage rejects cross-origin messages with nil"
    )
    check(
        FocusLockBridge.processIncomingMessage(
            messageName: "focusLockNative",
            isMainFrame: true,
            sourceOrigin: "https://focusbro.net",
            body: "{\"op\":\"status\"}",
            store: store,
            clock: { "2026-12-08" }
        )?.contains("\"on\":true") == true,
        "processIncomingMessage accepts valid https://focusbro.net main-frame message"
    )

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

    check(
        (plist["ITSAppUsesNonExemptEncryption"] as? Bool) == false,
        "Info.plist declares ITSAppUsesNonExemptEncryption = false for App Store export compliance"
    )
    let backgroundModes = plist["UIBackgroundModes"] as? [String] ?? []
    check(backgroundModes.contains("audio"), "Info.plist declares UIBackgroundModes audio")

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
