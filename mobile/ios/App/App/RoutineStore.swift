import Foundation
import Combine

/// Validation failures when parsing untrusted morning routine input from the web bridge or disk.
public enum RoutineError: Error, Equatable {
    case hour
    case minute
    case steps
    case step
    case todayListTwice
    case todayListLabel
    case kind
    case label
    case labelLength
    case labelChar
}

/// APP-LOCK1 Mechanism A morning routine model (iOS parity with Android `Routine.java`).
/// Nothing on the iPhone is blocked in Mechanism A: the routine is a calm morning nudge with
/// a native checklist screen and always-available skip and off controls.
public struct Routine: Equatable {

    public enum Kind: String, Equatable {
        case todayList = "today-list"
        case manual = "manual"
    }

    public struct Step: Equatable {
        public let kind: Kind
        /// The person's own words for a manual step (shown only on the native screen); empty for `.todayList`.
        public let label: String

        public init(kind: Kind, label: String) {
            self.kind = kind
            self.label = label
        }
    }

    public static let maxSteps = 3
    public static let maxLabel = 60

    public let hour: Int
    public let minute: Int
    public let steps: [Step]

    private init(hour: Int, minute: Int, steps: [Step]) {
        self.hour = hour
        self.minute = minute
        self.steps = steps
    }

    /// Validate a routine from untrusted input:
    /// - `hour` in `0...23`
    /// - `minute` in `0...59`
    /// - `1...3` steps
    /// - at most one `"today-list"` step (with empty label)
    /// - `"manual"` step labels `1...60` trimmed printable ASCII characters (`0x20...0x7E`)
    public static func of(hour: Int, minute: Int, rawSteps: [(String, String)]) throws -> Routine {
        guard (0...23).contains(hour) else { throw RoutineError.hour }
        guard (0...59).contains(minute) else { throw RoutineError.minute }
        guard !rawSteps.isEmpty && rawSteps.count <= maxSteps else { throw RoutineError.steps }

        var parsed: [Step] = []
        parsed.reserveCapacity(rawSteps.count)
        var seenTodayList = false

        for (rawKind, rawLabel) in rawSteps {
            if rawKind == Kind.todayList.rawValue {
                if seenTodayList { throw RoutineError.todayListTwice }
                if !rawLabel.isEmpty { throw RoutineError.todayListLabel }
                seenTodayList = true
                parsed.append(Step(kind: .todayList, label: ""))
            } else if rawKind == Kind.manual.rawValue {
                let clean = try validateLabel(rawLabel)
                parsed.append(Step(kind: .manual, label: clean))
            } else {
                throw RoutineError.kind
            }
        }

        return Routine(hour: hour, minute: minute, steps: parsed)
    }

    private static func validateLabel(_ raw: String) throws -> String {
        for scalar in raw.unicodeScalars {
            guard (0x20...0x7E).contains(scalar.value) else {
                throw RoutineError.labelChar
            }
        }
        let trimmed = raw.trimmingCharacters(in: CharacterSet(charactersIn: " "))
        guard !trimmed.isEmpty && trimmed.count <= maxLabel else {
            throw RoutineError.labelLength
        }
        return trimmed
    }
}

/// Minimal key-value abstraction backing `RoutineStore` so tests can inject an in-memory map.
public protocol RoutineKeyValueStore: AnyObject {
    func get(_ key: String) -> String?
    func putAll(_ values: [String: String])
    func clear()
}

/// Device-only file-backed store isolated in `Application Support/net.focusbro.app.focuslock/routine.plist`.
///
/// Avoids `UserDefaults` (`cfprefsd` writes asynchronously and enters iCloud/iTunes backups by default).
/// Creates its dedicated `0700` directory synchronously, marks and verifies `isExcludedFromBackup = true`
/// on the directory BEFORE writing any bytes, writes `routine.plist` atomically (`0600`), marks and verifies
/// `isExcludedFromBackup = true` on the file, and fails closed (deleting file + directory) if exclusion fails.
public final class FileBackedRoutineKv: RoutineKeyValueStore {

    public static let suiteName = "net.focusbro.app.focuslock"
    public static let fileName = "routine.plist"

    public let directoryURL: URL
    public let fileURL: URL
    private let lock = NSLock()
    private let excludeFromBackup: (URL) throws -> Void

    public init(
        baseDirectory: URL? = nil,
        purgeLegacyUserDefaultsSuite: Bool = true,
        excludeFromBackup: ((URL) throws -> Void)? = nil
    ) {
        let root: URL
        if let baseDirectory = baseDirectory {
            root = baseDirectory
        } else if let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first {
            root = appSupport
        } else {
            root = FileManager.default.temporaryDirectory
        }
        self.directoryURL = root.appendingPathComponent(Self.suiteName, isDirectory: true)
        self.fileURL = self.directoryURL.appendingPathComponent(Self.fileName, isDirectory: false)
        self.excludeFromBackup = excludeFromBackup ?? Self.enforceExcludedFromBackup
        if purgeLegacyUserDefaultsSuite {
            UserDefaults.standard.removePersistentDomain(forName: Self.suiteName)
        }
    }

    public func get(_ key: String) -> String? {
        lock.lock()
        defer { lock.unlock() }
        return readDictionaryLocked()[key]
    }

    public func putAll(_ values: [String: String]) {
        lock.lock()
        defer { lock.unlock() }
        var current = readDictionaryLocked()
        for (key, value) in values {
            current[key] = value
        }
        writeDictionaryFailClosedLocked(current)
    }

    public func clear() {
        lock.lock()
        defer { lock.unlock() }
        try? FileManager.default.removeItem(at: fileURL)
        try? FileManager.default.removeItem(at: directoryURL)
    }

    private func readDictionaryLocked() -> [String: String] {
        guard let data = try? Data(contentsOf: fileURL),
              let raw = try? PropertyListSerialization.propertyList(from: data, options: [], format: nil),
              let dict = raw as? [String: String] else {
            return [:]
        }
        return dict
    }

    private func writeDictionaryFailClosedLocked(_ dict: [String: String]) {
        do {
            try FileManager.default.createDirectory(
                at: directoryURL,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
            try excludeFromBackup(directoryURL)

            let encoded = try PropertyListSerialization.data(
                fromPropertyList: dict,
                format: .binary,
                options: 0
            )
            try encoded.write(to: fileURL, options: [.atomic])
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: fileURL.path)
            try excludeFromBackup(fileURL)
        } catch {
            // Fail closed: never leave un-excluded routine data on disk if backup exclusion or write fails.
            try? FileManager.default.removeItem(at: fileURL)
            try? FileManager.default.removeItem(at: directoryURL)
        }
    }

    private static func enforceExcludedFromBackup(at url: URL) throws {
        var mutableURL = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try mutableURL.setResourceValues(values)
        let verified = try mutableURL.resourceValues(forKeys: [.isExcludedFromBackupKey])
        guard verified.isExcludedFromBackup == true else {
            throw CocoaError(.fileWriteUnknown)
        }
    }
}

/// Single device-only copy of the routine and today's completion (iOS parity with Android `RoutineStore.java`).
/// Completion is retained for TODAY ONLY (`yyyy-MM-dd`); any earlier or later stored date is dropped on read/write.
/// `"Turn routine off"` (`disable()`) wipes every stored key and deletes the backing file.
/// Tri-state session cookie reconciliation state so an unloaded cold-launch cookie store never triggers a false sign-out wipe,
/// while an anonymous `/me/` visitor before their first word can configure a device routine that binds once signed in and wipes on sign-out.
public enum SessionAuthState: Equatable {
    case loading
    case signedOut
    case signedIn(String)
}

public final class RoutineStore {

    public static let suiteName = FileBackedRoutineKv.suiteName
    static let version = "1"

    private let kv: RoutineKeyValueStore

    public init(kv: RoutineKeyValueStore = FileBackedRoutineKv()) {
        self.kv = kv
    }

    public convenience init(
        baseDirectory: URL? = nil,
        purgeLegacyUserDefaultsSuite: Bool = true,
        excludeFromBackup: ((URL) throws -> Void)?
    ) {
        self.init(
            kv: FileBackedRoutineKv(
                baseDirectory: baseDirectory,
                purgeLegacyUserDefaultsSuite: purgeLegacyUserDefaultsSuite,
                excludeFromBackup: excludeFromBackup
            )
        )
    }

    /// Local calendar date formatted as `YYYY-MM-DD`.
    public static func todayString(now: Date = Date(), calendar: Calendar = .current) -> String {
        let formatter = DateFormatter()
        formatter.calendar = calendar
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = calendar.timeZone
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.string(from: now)
    }

    /// Save a new routine and reset any prior completion so old ticks never carry over.
    public func save(_ routine: Routine) {
        let existingUid = boundAccount()
        kv.clear()
        var values: [String: String] = [
            "v": Self.version,
            "hh": String(routine.hour),
            "mm": String(routine.minute),
            "n": String(routine.steps.count)
        ]
        if let uid = existingUid {
            values["uid"] = uid
        }
        for (index, step) in routine.steps.enumerated() {
            values["k\(index)"] = step.kind.rawValue
            values["l\(index)"] = step.label
        }
        kv.putAll(values)
    }

    public func boundAccount() -> String? {
        guard let uid = kv.get("uid"), !uid.isEmpty else { return nil }
        return uid
    }

    public func bindAccount(_ accountId: String) {
        let trimmed = accountId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, kv.get("v") == Self.version else { return }
        kv.putAll(["uid": trimmed])
    }

    /// Reconcile device-local routine storage against the live `__Host-focusbro_session` state.
    /// - `.loading`: cold-launch cookie read still in flight -> preserves store (`false`).
    /// - `.signedOut`: wipes any account-bound routine (`boundAccount() != nil`) so Alice's manual labels never persist after sign-out;
    ///   leaves an unbound pre-account device routine intact until an account signs in and binds it.
    /// - `.signedIn(uid)`: wipes if bound to a different account (`existing != uid`); otherwise binds `uid`.
    @discardableResult
    public func reconcileSession(state: SessionAuthState) -> Bool {
        switch state {
        case .loading:
            return false
        case .signedOut:
            if boundAccount() != nil {
                disable()
                return true
            }
            return false
        case .signedIn(let rawId):
            let active = rawId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !active.isEmpty else {
                if boundAccount() != nil {
                    disable()
                    return true
                }
                return false
            }
            if let existing = boundAccount(), existing != active {
                disable()
                return true
            }
            if kv.get("v") == Self.version && boundAccount() == nil {
                kv.putAll(["uid": active])
            }
            return false
        }
    }

    @discardableResult
    public func reconcileSession(activeAccountId: String?) -> Bool {
        if let raw = activeAccountId?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
            return reconcileSession(state: .signedIn(raw))
        }
        if boundAccount() != nil || kv.get("v") != nil {
            disable()
            return true
        }
        return false
    }

    /// Load the active routine, or `nil` when off. Unknown version or corrupt fields clear the store and read as off.
    public func load() -> Routine? {
        guard let storedVersion = kv.get("v") else { return nil }
        guard storedVersion == Self.version,
              let nRaw = kv.get("n"), let count = Int(nRaw),
              let hhRaw = kv.get("hh"), let hour = Int(hhRaw),
              let mmRaw = kv.get("mm"), let minute = Int(mmRaw),
              count >= 1 && count <= Routine.maxSteps else {
            kv.clear()
            return nil
        }
        var rawSteps: [(String, String)] = []
        rawSteps.reserveCapacity(count)
        for index in 0..<count {
            guard let kind = kv.get("k\(index)"), let label = kv.get("l\(index)") else {
                kv.clear()
                return nil
            }
            rawSteps.append((kind, label))
        }
        do {
            return try Routine.of(hour: hour, minute: minute, rawSteps: rawSteps)
        } catch {
            kv.clear()
            return nil
        }
    }

    /// `"Turn routine off"`: deletes the routine and every completion flag.
    public func disable() {
        kv.clear()
    }

    /// Today's completion flags, one per step; drops stale dates first. Empty when off.
    public func doneToday(today: String) -> [Bool] {
        guard let routine = load() else { return [] }
        roll(today: today, stepCount: routine.steps.count)
        return (0..<routine.steps.count).map { index in
            kv.get("d\(index)") == "1"
        }
    }

    public func skippedToday(today: String) -> Bool {
        guard let routine = load() else { return false }
        roll(today: today, stepCount: routine.steps.count)
        return kv.get("skip") == "1"
    }

    /// Web `/me/` reported a dateless today-list tick; the date is stamped natively here.
    @discardableResult
    public func ticked(today: String) -> Bool {
        guard let routine = load() else { return false }
        for (index, step) in routine.steps.enumerated() where step.kind == .todayList {
            return mark(today: today, index: index, stepCount: routine.steps.count)
        }
        return false
    }

    /// Mark a manual step done from the NATIVE SwiftUI screen (never reachable from the web bridge).
    @discardableResult
    public func completeManual(today: String, index: Int) -> Bool {
        guard let routine = load(),
              index >= 0,
              index < routine.steps.count,
              routine.steps[index].kind == .manual else {
            return false
        }
        return mark(today: today, index: index, stepCount: routine.steps.count)
    }

    /// Skip the routine for today from the NATIVE SwiftUI screen (never reachable from the web bridge).
    public func skipToday(today: String) {
        guard let routine = load() else { return }
        roll(today: today, stepCount: routine.steps.count)
        kv.putAll([
            "day": today,
            "skip": "1"
        ])
    }

    private func mark(today: String, index: Int, stepCount: Int) -> Bool {
        roll(today: today, stepCount: stepCount)
        kv.putAll([
            "day": today,
            "d\(index)": "1"
        ])
        return true
    }

    private func roll(today: String, stepCount: Int) {
        guard let storedDay = kv.get("day"), storedDay != today else { return }
        var reset: [String: String] = [
            "day": today,
            "skip": ""
        ]
        for index in 0..<stepCount {
            reset["d\(index)"] = ""
        }
        kv.putAll(reset)
    }
}

/// One planned local calendar notification for the morning routine:
/// either a single repeating daily trigger (`repeatsDaily == true`, 1 slot total, never expires)
/// or a non-repeating dated trigger (`repeatsDaily == false`, used only when today was skipped/completed before wake time).
public struct PlannedRoutineNotification: Equatable {
    public let identifier: String
    public let year: Int?
    public let month: Int?
    public let day: Int?
    public let hour: Int
    public let minute: Int
    public let repeatsDaily: Bool

    public init(
        identifier: String,
        year: Int?,
        month: Int?,
        day: Int?,
        hour: Int,
        minute: Int,
        repeatsDaily: Bool = false
    ) {
        self.identifier = identifier
        self.year = year
        self.month = month
        self.day = day
        self.hour = hour
        self.minute = minute
        self.repeatsDaily = repeatsDaily
    }

    public static func repeatingDaily(identifier: String, hour: Int, minute: Int) -> PlannedRoutineNotification {
        PlannedRoutineNotification(
            identifier: identifier,
            year: nil,
            month: nil,
            day: nil,
            hour: hour,
            minute: minute,
            repeatsDaily: true
        )
    }

    public var dateComponents: DateComponents {
        if repeatsDaily {
            return DateComponents(hour: hour, minute: minute)
        }
        return DateComponents(year: year, month: month, day: day, hour: hour, minute: minute)
    }
}

/// Cookie snapshot bridged from `WKHTTPCookieStore` so session ownership rules stay pure and unit-testable.
public struct SessionCookieDescriptor: Equatable {
    public let domain: String
    public let name: String
    public let value: String
    public let expiresDate: Date?

    public init(domain: String, name: String, value: String, expiresDate: Date? = nil) {
        self.domain = domain
        self.name = name
        self.value = value
        self.expiresDate = expiresDate
    }
}

/// Validates FocusBro's `HttpOnly` `__Host-focusbro_session` cookie and extracts its JWT `sub` account identifier.
public enum RoutineSessionPolicy {

    public static let sessionCookieName = "__Host-focusbro_session"
    public static let allowedHost = "focusbro.net"

    public static func activeAccountId(
        from cookies: [SessionCookieDescriptor],
        now: Date = Date()
    ) -> String? {
        for cookie in cookies {
            let host = cookie.domain.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
            guard host == allowedHost, cookie.name == sessionCookieName else { continue }
            if let expDate = cookie.expiresDate, expDate <= now { continue }
            let raw = (cookie.value.removingPercentEncoding ?? cookie.value)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !raw.isEmpty else { continue }
            if let subject = decodeJwtSubject(raw, now: now) {
                return subject
            }
        }
        return nil
    }

    public static func decodeJwtSubject(_ token: String, now: Date = Date()) -> String? {
        let parts = token.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3, !parts[0].isEmpty, !parts[1].isEmpty, !parts[2].isEmpty else {
            return nil
        }
        var b64 = String(parts[1])
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let rem = b64.count % 4
        if rem > 0 {
            b64.append(String(repeating: "=", count: 4 - rem))
        }
        guard let data = Data(base64Encoded: b64),
              let raw = try? JSONSerialization.jsonObject(with: data, options: []),
              let obj = raw as? [String: Any],
              let sub = (obj["sub"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !sub.isEmpty else {
            return nil
        }
        if let expNum = obj["exp"] as? NSNumber, expNum.doubleValue <= now.timeIntervalSince1970 {
            return nil
        }
        return sub
    }
}

/// Deterministic morning routine notification planner respecting iOS's 64-pending-notification limit (`60` check-ins + `<=4` routine slots):
/// - Steady state (whenever today is not suppressed before wake time, OR today's wake time has already passed):
///   schedules **1 single repeating daily calendar trigger** (`repeatsDaily: true`, 1 slot total, never expires).
/// - Pre-wake suppression window (`now < today's hour:minute` AND today is skipped or all steps done):
///   cancels the repeating daily trigger so today does not fire in the background, and queues `4` non-repeating slots (`tomorrow..today+4`);
///   as soon as FocusBro runs at or after wake time, `sync` restores the 1-slot repeating daily trigger.
public enum RoutineNotificationPlan {

    public static let identifierPrefix = "net.focusbro.app.focuslock.morning"
    public static let dailyRepeatingIdentifier = "net.focusbro.app.focuslock.morning.daily"
    public static let iosPendingLimit = 64
    public static let checkinReservedBudget = 60
    public static let rollingWindowDays = 4

    public static func isRoutineIdentifier(_ identifier: String) -> Bool {
        return identifier == identifierPrefix
            || identifier == dailyRepeatingIdentifier
            || identifier.hasPrefix("\(identifierPrefix).")
    }

    /// Deterministic set of identifiers around `now` (including legacy prefix and `.daily`) for synchronous removal.
    public static func windowIdentifiers(
        now: Date = Date(),
        calendar: Calendar = .current,
        pastDays: Int = 2,
        futureDays: Int = 45
    ) -> [String] {
        var ids: [String] = [identifierPrefix, dailyRepeatingIdentifier]
        let startOfToday = calendar.startOfDay(for: now)
        guard pastDays >= 0, futureDays >= 0 else { return ids }
        for offset in (-pastDays)...futureDays {
            guard let dayDate = calendar.date(byAdding: .day, value: offset, to: startOfToday) else {
                continue
            }
            let comps = calendar.dateComponents([.year, .month, .day], from: dayDate)
            if let year = comps.year, let month = comps.month, let day = comps.day {
                ids.append(String(format: "%@.%04d-%02d-%02d", identifierPrefix, year, month, day))
            }
        }
        return ids
    }

    public static func isPreWakeSuppressedWindow(
        store: RoutineStore,
        now: Date = Date(),
        calendar: Calendar = .current
    ) -> Bool {
        guard let routine = store.load() else { return false }
        let todayKey = RoutineStore.todayString(now: now, calendar: calendar)
        let done = store.doneToday(today: todayKey)
        let allDoneToday = !done.isEmpty && done.allSatisfy { $0 }
        let suppressToday = store.skippedToday(today: todayKey) || allDoneToday
        guard suppressToday else { return false }
        let startOfToday = calendar.startOfDay(for: now)
        let comps = calendar.dateComponents([.year, .month, .day], from: startOfToday)
        var fireComps = DateComponents()
        fireComps.year = comps.year
        fireComps.month = comps.month
        fireComps.day = comps.day
        fireComps.hour = routine.hour
        fireComps.minute = routine.minute
        fireComps.second = 0
        guard let todayFire = calendar.date(from: fireComps) else { return false }
        return todayFire > now
    }

    public static func plannedNotifications(
        store: RoutineStore,
        now: Date = Date(),
        calendar: Calendar = .current,
        daysAhead: Int = rollingWindowDays
    ) -> [PlannedRoutineNotification] {
        guard let routine = store.load(), daysAhead > 0 else { return [] }
        if !isPreWakeSuppressedWindow(store: store, now: now, calendar: calendar) {
            return [
                PlannedRoutineNotification.repeatingDaily(
                    identifier: dailyRepeatingIdentifier,
                    hour: routine.hour,
                    minute: routine.minute
                )
            ]
        }

        let boundedFutureDays = min(daysAhead, rollingWindowDays)
        let startOfToday = calendar.startOfDay(for: now)
        var planned: [PlannedRoutineNotification] = []
        planned.reserveCapacity(boundedFutureDays)

        for offset in 1...boundedFutureDays {
            guard let dayStart = calendar.date(byAdding: .day, value: offset, to: startOfToday) else {
                continue
            }
            let comps = calendar.dateComponents([.year, .month, .day], from: dayStart)
            guard let year = comps.year, let month = comps.month, let day = comps.day else {
                continue
            }
            let identifier = String(format: "%@.%04d-%02d-%02d", identifierPrefix, year, month, day)
            planned.append(
                PlannedRoutineNotification(
                    identifier: identifier,
                    year: year,
                    month: month,
                    day: day,
                    hour: routine.hour,
                    minute: routine.minute,
                    repeatsDaily: false
                )
            )
        }
        return planned
    }
}

public enum RoutineNotificationAuthStatus: Equatable {
    case notDetermined
    case authorized
    case denied
}

/// Abstract notification center seam so production `RoutineNotificationCoordinator` cancellation and generation-fencing
/// are executable and mutation-tested in `FocusLockSwiftTests` (Law 1).
public protocol RoutineNotificationCenterClient: AnyObject {
    func removePending(identifiers: [String])
    func removeDelivered(identifiers: [String])
    func checkAuthorization(completion: @escaping (RoutineNotificationAuthStatus) -> Void)
    func requestAuthorization(completion: @escaping (Bool, String?) -> Void)
    func fetchPendingIdentifiers(completion: @escaping ([String]) -> Void)
    func addPlanned(_ item: PlannedRoutineNotification, useTimeSensitive: Bool, completion: @escaping (String?) -> Void)
}

/// Generation-serialized notification scheduler engine.
/// Holds `NSRecursiveLock` across generation checks and notification submission/removal AND scrubs any post-insertion
/// XPC completion whose generation was superseded, eliminating TOCTOU races between background callbacks and opt-out.
public final class RoutineNotificationCoordinator {

    private struct ActivePlannedEntry: Equatable {
        let item: PlannedRoutineNotification
        let useTimeSensitive: Bool
    }

    private let lock = NSRecursiveLock()
    private var generation: UInt64 = 0
    private var activePlanByIdentifier: [String: ActivePlannedEntry] = [:]
    public private(set) var lastSchedulingFailed: Bool = false

    public init() {}

    public func currentGeneration() -> UInt64 {
        lock.lock()
        defer { lock.unlock() }
        return generation
    }

    private func setLastFailed(_ failed: Bool) {
        lock.lock()
        lastSchedulingFailed = failed
        lock.unlock()
    }

    public func cancel(
        client: RoutineNotificationCenterClient,
        now: Date = Date(),
        calendar: Calendar = .current
    ) {
        let cancelGen: UInt64
        lock.lock()
        generation &+= 1
        cancelGen = generation
        activePlanByIdentifier.removeAll()
        lastSchedulingFailed = false
        let windowIds = RoutineNotificationPlan.windowIdentifiers(now: now, calendar: calendar)
        client.removePending(identifiers: windowIds)
        client.removeDelivered(identifiers: windowIds)
        lock.unlock()

        client.fetchPendingIdentifiers { [weak self] pendingIds in
            guard let self = self else { return }
            self.lock.lock()
            defer { self.lock.unlock() }
            guard self.generation == cancelGen else { return }
            let stale = pendingIds.filter { RoutineNotificationPlan.isRoutineIdentifier($0) }
            if !stale.isEmpty {
                client.removePending(identifiers: stale)
                client.removeDelivered(identifiers: stale)
            }
        }
    }

    public func sync(
        client: RoutineNotificationCenterClient,
        store: RoutineStore,
        now: @escaping () -> Date = { Date() },
        calendar: Calendar = .current,
        hasTimeSensitiveEntitlement: Bool = true,
        onCompletion: ((Bool) -> Void)? = nil
    ) {
        let opGen: UInt64
        let hasRoutine: Bool
        lock.lock()
        generation &+= 1
        opGen = generation
        activePlanByIdentifier.removeAll()
        let snapshotNow = now()
        let windowIds = RoutineNotificationPlan.windowIdentifiers(now: snapshotNow, calendar: calendar)
        client.removePending(identifiers: windowIds)
        client.removeDelivered(identifiers: windowIds)
        hasRoutine = store.load() != nil
        if !hasRoutine {
            lastSchedulingFailed = false
        }
        lock.unlock()

        guard hasRoutine else {
            onCompletion?(true)
            return
        }

        client.checkAuthorization { [weak self] status in
            guard let self = self, self.currentGeneration() == opGen, store.load() != nil else {
                onCompletion?(true)
                return
            }
            switch status {
            case .notDetermined:
                client.requestAuthorization { [weak self] granted, _ in
                    guard let self = self, self.currentGeneration() == opGen, store.load() != nil else {
                        onCompletion?(true)
                        return
                    }
                    guard granted else {
                        self.setLastFailed(false)
                        onCompletion?(true)
                        return
                    }
                    self.scheduleAuthorized(
                        opGen: opGen,
                        client: client,
                        store: store,
                        now: now,
                        calendar: calendar,
                        useTimeSensitive: hasTimeSensitiveEntitlement,
                        onCompletion: onCompletion
                    )
                }
            case .authorized:
                self.scheduleAuthorized(
                    opGen: opGen,
                    client: client,
                    store: store,
                    now: now,
                    calendar: calendar,
                    useTimeSensitive: hasTimeSensitiveEntitlement,
                    onCompletion: onCompletion
                )
            case .denied:
                self.setLastFailed(false)
                onCompletion?(true)
            }
        }
    }

    private func scheduleAuthorized(
        opGen: UInt64,
        client: RoutineNotificationCenterClient,
        store: RoutineStore,
        now: @escaping () -> Date,
        calendar: Calendar,
        useTimeSensitive: Bool,
        onCompletion: ((Bool) -> Void)?
    ) {
        client.fetchPendingIdentifiers { [weak self] pendingIds in
            guard let self = self else {
                onCompletion?(true)
                return
            }

            self.lock.lock()
            guard self.generation == opGen, store.load() != nil else {
                self.lock.unlock()
                onCompletion?(true)
                return
            }

            let freshNow = now()
            let freshWindowIds = RoutineNotificationPlan.windowIdentifiers(now: freshNow, calendar: calendar)
            let staleRoutine = pendingIds.filter { RoutineNotificationPlan.isRoutineIdentifier($0) }
            client.removePending(identifiers: Array(Set(freshWindowIds + staleRoutine)))

            let freshPlan = RoutineNotificationPlan.plannedNotifications(
                store: store,
                now: freshNow,
                calendar: calendar
            )
            guard !freshPlan.isEmpty else {
                self.lastSchedulingFailed = false
                self.lock.unlock()
                onCompletion?(true)
                return
            }

            let nonRoutineCount = pendingIds.filter { !RoutineNotificationPlan.isRoutineIdentifier($0) }.count
            let availableSlots = max(0, RoutineNotificationPlan.iosPendingLimit - nonRoutineCount)
            let budgetedPlan = Array(freshPlan.prefix(availableSlots))

            var anyFailed = budgetedPlan.count < freshPlan.count
            var remaining = budgetedPlan.count
            if remaining == 0 {
                self.activePlanByIdentifier.removeAll()
                self.lastSchedulingFailed = anyFailed
                self.lock.unlock()
                onCompletion?(!anyFailed)
                return
            }

            var nextActive: [String: ActivePlannedEntry] = [:]
            nextActive.reserveCapacity(budgetedPlan.count)
            for planned in budgetedPlan {
                nextActive[planned.identifier] = ActivePlannedEntry(
                    item: planned,
                    useTimeSensitive: useTimeSensitive
                )
            }
            self.activePlanByIdentifier = nextActive

            let stateLock = NSLock()
            for item in budgetedPlan {
                guard self.generation == opGen, store.load() != nil else {
                    if store.load() == nil {
                        self.activePlanByIdentifier.removeAll()
                    }
                    self.lock.unlock()
                    onCompletion?(true)
                    return
                }
                client.addPlanned(item, useTimeSensitive: useTimeSensitive) { [weak self] errMsg in
                    if let self = self {
                        self.lock.lock()
                        if self.generation != opGen || store.load() == nil {
                            self.reconcileSupersededCompletionLocked(
                                identifier: item.identifier,
                                targetGen: opGen,
                                client: client,
                                store: store
                            )
                        }
                        self.lock.unlock()
                    }

                    stateLock.lock()
                    if errMsg != nil {
                        anyFailed = true
                    }
                    remaining -= 1
                    let done = remaining == 0
                    let failed = anyFailed
                    stateLock.unlock()

                    if done {
                        if let self = self {
                            self.lock.lock()
                            if self.generation == opGen {
                                self.lastSchedulingFailed = failed
                            }
                            self.lock.unlock()
                        }
                        onCompletion?(!failed)
                    }
                }
            }
            self.lock.unlock()
        }
    }

    /// Reconciles an in-flight `addPlanned` completion whose generation was superseded:
    /// - If the routine is disabled (`store.load() == nil`) or the active generation does not own `identifier`,
    ///   scrubs `identifier` from pending and delivered notifications.
    /// - If a newer active generation owns `identifier` (e.g. `.morning.daily` replaced with an updated wake time),
    ///   re-applies the active generation's request instead of deleting it so the newer schedule is never lost or overwritten.
    private func reconcileSupersededCompletionLocked(
        identifier: String,
        targetGen: UInt64,
        client: RoutineNotificationCenterClient,
        store: RoutineStore
    ) {
        guard store.load() != nil else {
            activePlanByIdentifier.removeAll()
            client.removePending(identifiers: [identifier])
            client.removeDelivered(identifiers: [identifier])
            return
        }
        guard generation != targetGen else { return }
        if let active = activePlanByIdentifier[identifier] {
            let activeGen = generation
            client.addPlanned(active.item, useTimeSensitive: active.useTimeSensitive) { [weak self] repairErr in
                guard let self = self else { return }
                self.lock.lock()
                defer { self.lock.unlock() }
                if self.generation == activeGen && store.load() != nil {
                    if repairErr != nil {
                        self.lastSchedulingFailed = true
                    }
                } else {
                    self.reconcileSupersededCompletionLocked(
                        identifier: active.item.identifier,
                        targetGen: activeGen,
                        client: client,
                        store: store
                    )
                }
            }
        } else {
            client.removePending(identifiers: [identifier])
            client.removeDelivered(identifiers: [identifier])
        }
    }
}

/// Observable state backing `RoutineView`. All mutations stay device-local in `RoutineStore`
/// and immediately resynchronize pending local notifications so background delivery respects skips and completions.
public final class RoutineViewModel: ObservableObject {

    @Published public private(set) var routine: Routine?
    @Published public private(set) var doneSteps: [Bool] = []
    @Published public private(set) var isSkippedToday: Bool = false
    @Published public private(set) var isPreWakeWindowed: Bool = false
    @Published public private(set) var schedulingFailed: Bool = false
    @Published public var showingShortcutsGuide: Bool = false

    private let store: RoutineStore
    private let clock: () -> String
    private let nowProvider: () -> Date
    private let calendar: Calendar
    private let syncNotifications: (RoutineStore) -> Void
    private let cancelNotifications: () -> Void

    public init(
        store: RoutineStore,
        clock: @escaping () -> String,
        nowProvider: @escaping () -> Date = { Date() },
        calendar: Calendar = .current,
        syncNotifications: @escaping (RoutineStore) -> Void,
        cancelNotifications: @escaping () -> Void
    ) {
        self.store = store
        self.clock = clock
        self.nowProvider = nowProvider
        self.calendar = calendar
        self.syncNotifications = syncNotifications
        self.cancelNotifications = cancelNotifications
        reload()
    }

    public func reload() {
        let today = clock()
        let loaded = store.load()
        routine = loaded
        if loaded != nil {
            doneSteps = store.doneToday(today: today)
            isSkippedToday = store.skippedToday(today: today)
            isPreWakeWindowed = RoutineNotificationPlan.isPreWakeSuppressedWindow(
                store: store,
                now: nowProvider(),
                calendar: calendar
            )
        } else {
            doneSteps = []
            isSkippedToday = false
            isPreWakeWindowed = false
        }
    }

    public var formattedWakeTime: String {
        guard let routine = routine else { return "" }
        return String(format: "%02d:%02d", routine.hour, routine.minute)
    }

    public var allStepsDoneToday: Bool {
        return !doneSteps.isEmpty && doneSteps.allSatisfy { $0 }
    }

    public func markManualDone(at index: Int) {
        guard store.completeManual(today: clock(), index: index) else { return }
        syncNotifications(store)
        reload()
    }

    public func skipThisMorning() {
        store.skipToday(today: clock())
        syncNotifications(store)
        reload()
    }

    public func recordSchedulingResult(failed: Bool) {
        schedulingFailed = failed
    }

    public func turnRoutineOff() {
        store.disable()
        schedulingFailed = false
        cancelNotifications()
        reload()
    }
}
