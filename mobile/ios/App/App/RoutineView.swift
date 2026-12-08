import SwiftUI
import UIKit
import UserNotifications

/// Schedules or cancels rolling non-repeating daily morning routine notifications on iOS.
///
/// Mechanism A entitlement note:
/// - `App.entitlements` does NOT include `com.apple.developer.family-controls` (Phase 2 promotes
///   to Apple's `FamilyControls` / `ManagedSettings` Screen Time shield only after Apple approves
///   the FamilyControls entitlement on `net.focusbro.app`).
/// - `App.entitlements` already declares `com.apple.developer.usernotifications.time-sensitive`
///   from `#375`; `interruptionLevel` uses `.timeSensitive` only when `hasTimeSensitiveEntitlement`
///   is true and falls back to `.active` otherwise.
public enum RoutineNotificationScheduler {

    public static let notificationIdentifier = RoutineNotificationPlan.identifierPrefix
    public private(set) static var lastSchedulingFailed: Bool = false

    /// Synchronize rolling non-repeating local notifications with `RoutineStore`.
    /// Synchronously removes pending requests in the rolling window first so skipping or completing
    /// all steps before wake time immediately cancels today's pending background notification.
    public static func sync(
        store: RoutineStore,
        now: Date = Date(),
        calendar: Calendar = .current,
        hasTimeSensitiveEntitlement: Bool = true,
        onCompletion: ((Bool) -> Void)? = nil
    ) {
        let center = UNUserNotificationCenter.current()
        let windowIds = RoutineNotificationPlan.windowIdentifiers(now: now, calendar: calendar)
        center.removePendingNotificationRequests(withIdentifiers: windowIds)
        center.removeDeliveredNotifications(withIdentifiers: windowIds)

        let initialPlan = RoutineNotificationPlan.plannedNotifications(
            store: store,
            now: now,
            calendar: calendar
        )
        let initialIds = Set(initialPlan.map { $0.identifier })
        sweepStaleRoutineIdentifiers(center: center, keeping: initialIds)

        guard !initialPlan.isEmpty else {
            lastSchedulingFailed = false
            onCompletion?(true)
            return
        }

        center.getNotificationSettings { settings in
            switch settings.authorizationStatus {
            case .notDetermined:
                center.requestAuthorization(options: [.alert, .sound]) { granted, authError in
                    if let authError = authError {
                        NSLog("[RoutineNotificationScheduler] authorization error: %@", authError.localizedDescription)
                    }
                    guard granted else {
                        DispatchQueue.main.async { onCompletion?(true) }
                        return
                    }
                    rescheduleCurrentPlan(
                        center: center,
                        store: store,
                        calendar: calendar,
                        useTimeSensitive: hasTimeSensitiveEntitlement,
                        onCompletion: onCompletion
                    )
                }
            case .authorized, .provisional, .ephemeral:
                rescheduleCurrentPlan(
                    center: center,
                    store: store,
                    calendar: calendar,
                    useTimeSensitive: hasTimeSensitiveEntitlement,
                    onCompletion: onCompletion
                )
            case .denied:
                // Notifications are optional: the Home Screen quick action and Shortcuts wake-up flow still open RoutineView.
                DispatchQueue.main.async { onCompletion?(true) }
            @unknown default:
                DispatchQueue.main.async { onCompletion?(true) }
            }
        }
    }

    public static func cancel(now: Date = Date(), calendar: Calendar = .current) {
        let center = UNUserNotificationCenter.current()
        let windowIds = RoutineNotificationPlan.windowIdentifiers(now: now, calendar: calendar)
        center.removePendingNotificationRequests(withIdentifiers: windowIds)
        center.removeDeliveredNotifications(withIdentifiers: windowIds)
        sweepStaleRoutineIdentifiers(center: center, keeping: [])
        lastSchedulingFailed = false
    }

    private static func rescheduleCurrentPlan(
        center: UNUserNotificationCenter,
        store: RoutineStore,
        calendar: Calendar,
        useTimeSensitive: Bool,
        onCompletion: ((Bool) -> Void)?
    ) {
        let freshNow = Date()
        let freshWindowIds = RoutineNotificationPlan.windowIdentifiers(now: freshNow, calendar: calendar)
        center.removePendingNotificationRequests(withIdentifiers: freshWindowIds)
        let freshPlan = RoutineNotificationPlan.plannedNotifications(
            store: store,
            now: freshNow,
            calendar: calendar
        )
        guard !freshPlan.isEmpty else {
            DispatchQueue.main.async {
                lastSchedulingFailed = false
                onCompletion?(true)
            }
            return
        }

        center.getPendingNotificationRequests { pending in
            let staleRoutine = pending
                .map { $0.identifier }
                .filter { RoutineNotificationPlan.isRoutineIdentifier($0) }
            if !staleRoutine.isEmpty {
                center.removePendingNotificationRequests(withIdentifiers: staleRoutine)
            }
            let nonRoutineCount = pending.filter { !RoutineNotificationPlan.isRoutineIdentifier($0.identifier) }.count
            let availableSlots = max(0, RoutineNotificationPlan.iosPendingLimit - nonRoutineCount)
            let budgetedPlan = Array(freshPlan.prefix(availableSlots))

            let lock = NSLock()
            var anyFailed = budgetedPlan.count < freshPlan.count
            if anyFailed {
                NSLog(
                    "[RoutineNotificationScheduler] iOS 64-notification ceiling left %d/%d routine slots (%d check-ins pending)",
                    availableSlots,
                    freshPlan.count,
                    nonRoutineCount
                )
            }

            let group = DispatchGroup()
            for item in budgetedPlan {
                let content = UNMutableNotificationContent()
                content.title = "Your morning routine"
                content.body = "Open your morning steps when you are ready, or skip this morning."
                content.sound = .default
                content.userInfo = ["focusbroRoute": "routine"]
                if #available(iOS 15.0, *) {
                    content.interruptionLevel = useTimeSensitive ? .timeSensitive : .active
                }
                let trigger = UNCalendarNotificationTrigger(
                    dateMatching: item.dateComponents,
                    repeats: false
                )
                let request = UNNotificationRequest(
                    identifier: item.identifier,
                    content: content,
                    trigger: trigger
                )
                group.enter()
                center.add(request) { error in
                    if let error = error {
                        NSLog("[RoutineNotificationScheduler] failed to add %@: %@", item.identifier, error.localizedDescription)
                        lock.lock()
                        anyFailed = true
                        lock.unlock()
                    }
                    group.leave()
                }
            }

            group.notify(queue: .main) {
                lock.lock()
                let failed = anyFailed
                lock.unlock()
                lastSchedulingFailed = failed
                onCompletion?(!failed)
            }
        }
    }

    private static func sweepStaleRoutineIdentifiers(
        center: UNUserNotificationCenter,
        keeping desiredIds: Set<String>
    ) {
        center.getPendingNotificationRequests { pending in
            let stalePending = pending
                .map { $0.identifier }
                .filter { RoutineNotificationPlan.isRoutineIdentifier($0) && !desiredIds.contains($0) }
            if !stalePending.isEmpty {
                center.removePendingNotificationRequests(withIdentifiers: stalePending)
            }
        }
        center.getDeliveredNotifications { delivered in
            let staleDelivered = delivered
                .map { $0.request.identifier }
                .filter { RoutineNotificationPlan.isRoutineIdentifier($0) && !desiredIds.contains($0) }
            if !staleDelivered.isEmpty {
                center.removeDeliveredNotifications(withIdentifiers: staleDelivered)
            }
        }
    }
}

extension RoutineViewModel {
    /// Production convenience initializer wiring live `UNUserNotificationCenter` sync and cancellation.
    public convenience init(
        store: RoutineStore = RoutineStore(),
        clock: @escaping () -> String = { RoutineStore.todayString() }
    ) {
        weak var weakSelf: RoutineViewModel?
        self.init(
            store: store,
            clock: clock,
            syncNotifications: { liveStore in
                RoutineNotificationScheduler.sync(store: liveStore) { ok in
                    weakSelf?.recordSchedulingResult(failed: !ok)
                }
            },
            cancelNotifications: {
                RoutineNotificationScheduler.cancel()
            }
        )
        weakSelf = self
        recordSchedulingResult(failed: RoutineNotificationScheduler.lastSchedulingFailed)
    }
}

/// Calm, native morning routine checklist screen (iOS 15+ SwiftUI).
/// Never blocks any app on the phone and always offers one-tap skip and off controls.
public struct RoutineView: View {

    @ObservedObject var viewModel: RoutineViewModel
    let onOpenTodayList: () -> Void
    let onClose: () -> Void

    public init(
        viewModel: RoutineViewModel,
        onOpenTodayList: @escaping () -> Void,
        onClose: @escaping () -> Void
    ) {
        self.viewModel = viewModel
        self.onOpenTodayList = onOpenTodayList
        self.onClose = onClose
    }

    public var body: some View {
        NavigationView {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    if let routine = viewModel.routine {
                        activeRoutineSection(routine: routine)
                    } else {
                        offStateSection
                    }

                    Divider()

                    shortcutsCalloutSection
                }
                .padding(20)
            }
            .navigationTitle("Morning routine")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button("Close") {
                        onClose()
                    }
                }
            }
            .sheet(isPresented: $viewModel.showingShortcutsGuide) {
                ShortcutsWakeUpGuideView(isPresented: $viewModel.showingShortcutsGuide)
            }
        }
        .navigationViewStyle(StackNavigationViewStyle())
    }

    private var offStateSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Morning routine is off")
                .font(.title2.weight(.semibold))

            Text("Set up a morning routine from your word page whenever you want a gentle start. Nothing on your phone is blocked either way.")
                .font(.body)
                .foregroundColor(.secondary)

            Button(action: onOpenTodayList) {
                HStack {
                    Image(systemName: "checklist")
                    Text("Open today's list")
                        .font(.body.weight(.semibold))
                }
                .frame(maxWidth: .infinity, minHeight: 48)
                .background(Color.accentColor)
                .foregroundColor(.white)
                .cornerRadius(12)
            }
        }
    }

    private func activeRoutineSection(routine: Routine) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 6) {
                Text("Your morning routine")
                    .font(.title2.weight(.semibold))

                Text("Daily nudge at \(viewModel.formattedWakeTime)")
                    .font(.subheadline)
                    .foregroundColor(.secondary)
            }

            if viewModel.schedulingFailed {
                statusBanner(
                    icon: "exclamationmark.triangle",
                    text: "Some reminders could not be scheduled on this device."
                )
            }

            if viewModel.isSkippedToday {
                statusBanner(
                    icon: "sun.max",
                    text: "Skipped for this morning. Have a good day — see you tomorrow."
                )
            } else if viewModel.allStepsDoneToday {
                statusBanner(
                    icon: "checkmark.seal.fill",
                    text: "All morning steps done for today. Glad you are here."
                )
            }

            VStack(alignment: .leading, spacing: 12) {
                ForEach(Array(routine.steps.indices), id: \.self) { index in
                    stepRow(index: index, step: routine.steps[index])
                }
            }

            Button(action: onOpenTodayList) {
                HStack {
                    Image(systemName: "arrow.right.circle.fill")
                    Text("Open today's list")
                        .font(.body.weight(.semibold))
                }
                .frame(maxWidth: .infinity, minHeight: 48)
                .background(Color.accentColor)
                .foregroundColor(.white)
                .cornerRadius(12)
            }

            VStack(spacing: 10) {
                Button(action: { viewModel.skipThisMorning() }) {
                    Text("Skip this morning")
                        .font(.body.weight(.medium))
                        .frame(maxWidth: .infinity, minHeight: 48)
                        .background(Color(UIColor.secondarySystemBackground))
                        .foregroundColor(.primary)
                        .cornerRadius(12)
                }

                Button(action: { viewModel.turnRoutineOff() }) {
                    Text("Turn routine off")
                        .font(.body)
                        .frame(maxWidth: .infinity, minHeight: 48)
                        .background(Color(UIColor.secondarySystemBackground))
                        .foregroundColor(.secondary)
                        .cornerRadius(12)
                }
            }
        }
    }

    private func statusBanner(icon: String, text: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: icon)
                .foregroundColor(.accentColor)
            Text(text)
                .font(.subheadline)
                .foregroundColor(.primary)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(UIColor.secondarySystemBackground))
        .cornerRadius(12)
    }

    private func stepRow(index: Int, step: Routine.Step) -> some View {
        let isDone = index < viewModel.doneSteps.count && viewModel.doneSteps[index]
        return VStack(alignment: .leading, spacing: 8) {
            if step.kind == .todayList {
                HStack(alignment: .center, spacing: 12) {
                    Image(systemName: isDone ? "checkmark.circle.fill" : "circle")
                        .font(.title3)
                        .foregroundColor(isDone ? .accentColor : .secondary)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Check in on your today list")
                            .font(.body.weight(.medium))
                        Text(isDone ? "Done for today" : "Save or check off one word on your page")
                            .font(.footnote)
                            .foregroundColor(.secondary)
                    }
                    Spacer()
                }
            } else {
                Button(action: {
                    if !isDone {
                        viewModel.markManualDone(at: index)
                    }
                }) {
                    HStack(alignment: .center, spacing: 12) {
                        Image(systemName: isDone ? "checkmark.square.fill" : "square")
                            .font(.title3)
                            .foregroundColor(isDone ? .accentColor : .secondary)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(step.label)
                                .font(.body.weight(.medium))
                                .foregroundColor(.primary)
                                .multilineTextAlignment(.leading)
                            Text(isDone ? "Done for today" : "Tap to mark done")
                                .font(.footnote)
                                .foregroundColor(.secondary)
                        }
                        Spacer()
                    }
                }
                .disabled(isDone)
                .accessibilityLabel(step.label)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(UIColor.secondarySystemBackground))
        .cornerRadius(12)
    }

    private var shortcutsCalloutSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Wake-up alarm automation (optional)")
                .font(.headline)

            Text("Want FocusBro to open right when your iPhone wake-up alarm stops? Set up a 3-step Apple Shortcuts personal automation.")
                .font(.subheadline)
                .foregroundColor(.secondary)

            Button(action: { viewModel.showingShortcutsGuide = true }) {
                HStack {
                    Image(systemName: "alarm")
                    Text("Apple Shortcuts wake-up guide")
                        .font(.subheadline.weight(.semibold))
                }
                .frame(maxWidth: .infinity, minHeight: 44)
                .background(Color(UIColor.secondarySystemBackground))
                .foregroundColor(.accentColor)
                .cornerRadius(10)
            }
        }
    }
}

/// Optional 3-step walkthrough showing how to link Apple's native Wake-Up Alarm trigger in Shortcuts to FocusBro.
/// (Phase 2 promotes optional app shielding to Apple's `FamilyControls` framework once Apple approves that entitlement.)
public struct ShortcutsWakeUpGuideView: View {

    @Binding var isPresented: Bool

    public init(isPresented: Binding<Bool>) {
        self._isPresented = isPresented
    }

    public var body: some View {
        NavigationView {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    Text("Open FocusBro with your wake-up alarm")
                        .font(.title3.weight(.semibold))

                    Text("Apple Shortcuts can open your morning steps automatically the moment your alarm goes off — completely on your iPhone, with nothing shared.")
                        .font(.body)
                        .foregroundColor(.secondary)

                    guideStep(
                        number: "1",
                        title: "Create a Personal Automation",
                        detail: "Open the Apple Shortcuts app, tap the Automation tab, and tap New Automation."
                    )

                    guideStep(
                        number: "2",
                        title: "When My Wake-Up Alarm Goes Off",
                        detail: "Choose Alarm, pick When My Wake-Up Alarm Goes Off (or Is Stopped), and select Run Immediately."
                    )

                    guideStep(
                        number: "3",
                        title: "Open FocusBro",
                        detail: "Add the Open URLs action set to focusbro://routine (or Open App -> Open FocusBro) and tap Done."
                    )

                    if let shortcutsURL = URL(string: "shortcuts://"),
                       UIApplication.shared.canOpenURL(shortcutsURL) {
                        Button(action: {
                            UIApplication.shared.open(shortcutsURL, options: [:], completionHandler: nil)
                        }) {
                            HStack {
                                Image(systemName: "arrow.up.forward.app")
                                Text("Open Apple Shortcuts")
                                    .font(.body.weight(.semibold))
                            }
                            .frame(maxWidth: .infinity, minHeight: 48)
                            .background(Color.accentColor)
                            .foregroundColor(.white)
                            .cornerRadius(12)
                        }
                    }
                }
                .padding(20)
            }
            .navigationTitle("Wake-up guide")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button("Done") {
                        isPresented = false
                    }
                }
            }
        }
        .navigationViewStyle(StackNavigationViewStyle())
    }

    private func guideStep(number: String, title: String, detail: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Text(number)
                .font(.headline)
                .frame(width: 28, height: 28)
                .background(Color.accentColor)
                .foregroundColor(.white)
                .cornerRadius(14)

            VStack(alignment: .leading, spacing: 4) {
                Text(title)
                    .font(.headline)
                Text(detail)
                    .font(.subheadline)
                    .foregroundColor(.secondary)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(UIColor.secondarySystemBackground))
        .cornerRadius(12)
    }
}
