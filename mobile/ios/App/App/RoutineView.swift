import SwiftUI
import UIKit
import UserNotifications

/// Schedules or cancels the single daily morning routine local notification on iOS.
///
/// Mechanism A entitlement note:
/// - `App.entitlements` does NOT include `com.apple.developer.family-controls` (Phase 2 promotes
///   to Apple's `FamilyControls` / `ManagedSettings` Screen Time shield only after Apple approves
///   the FamilyControls entitlement on `net.focusbro.app`).
/// - `App.entitlements` already declares `com.apple.developer.usernotifications.time-sensitive`
///   from `#375`; `interruptionLevel` uses `.timeSensitive` only when `hasTimeSensitiveEntitlement`
///   is true and falls back to `.active` otherwise.
public enum RoutineNotificationScheduler {

    public static let notificationIdentifier = "net.focusbro.app.focuslock.morning"

    /// Check whether `App.entitlements` enables Time Sensitive notifications; defaults to `.active` when false.
    public static func sync(
        store: RoutineStore,
        hasTimeSensitiveEntitlement: Bool = true
    ) {
        let center = UNUserNotificationCenter.current()
        guard let routine = store.load() else {
            cancel()
            return
        }

        center.getNotificationSettings { settings in
            switch settings.authorizationStatus {
            case .notDetermined:
                center.requestAuthorization(options: [.alert, .sound]) { granted, _ in
                    guard granted else { return }
                    scheduleDailyRequest(center: center, routine: routine, useTimeSensitive: hasTimeSensitiveEntitlement)
                }
            case .authorized, .provisional, .ephemeral:
                scheduleDailyRequest(center: center, routine: routine, useTimeSensitive: hasTimeSensitiveEntitlement)
            case .denied:
                // Notifications are optional: the Home Screen quick action and Shortcuts wake-up flow still open RoutineView.
                break
            @unknown default:
                break
            }
        }
    }

    public static func cancel() {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [notificationIdentifier])
        center.removeDeliveredNotifications(withIdentifiers: [notificationIdentifier])
    }

    private static func scheduleDailyRequest(
        center: UNUserNotificationCenter,
        routine: Routine,
        useTimeSensitive: Bool
    ) {
        let content = UNMutableNotificationContent()
        content.title = "Your morning routine"
        content.body = "Open your morning steps when you are ready, or skip this morning."
        content.sound = .default
        content.userInfo = ["focusbroRoute": "routine"]
        if #available(iOS 15.0, *) {
            content.interruptionLevel = useTimeSensitive ? .timeSensitive : .active
        }

        var components = DateComponents()
        components.hour = routine.hour
        components.minute = routine.minute

        let trigger = UNCalendarNotificationTrigger(dateMatching: components, repeats: true)
        let request = UNNotificationRequest(
            identifier: notificationIdentifier,
            content: content,
            trigger: trigger
        )
        center.add(request) { _ in }
    }
}

/// Observable state backing `RoutineView`. All mutations stay device-local in `RoutineStore`.
public final class RoutineViewModel: ObservableObject {

    @Published public private(set) var routine: Routine?
    @Published public private(set) var doneSteps: [Bool] = []
    @Published public private(set) var isSkippedToday: Bool = false
    @Published public var showingShortcutsGuide: Bool = false

    private let store: RoutineStore
    private let clock: () -> String

    public init(
        store: RoutineStore = RoutineStore(),
        clock: @escaping () -> String = { RoutineStore.todayString() }
    ) {
        self.store = store
        self.clock = clock
        reload()
    }

    public func reload() {
        let today = clock()
        let loaded = store.load()
        routine = loaded
        if loaded != nil {
            doneSteps = store.doneToday(today: today)
            isSkippedToday = store.skippedToday(today: today)
        } else {
            doneSteps = []
            isSkippedToday = false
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
        reload()
    }

    public func skipThisMorning() {
        store.skipToday(today: clock())
        reload()
    }

    public func turnRoutineOff() {
        store.disable()
        RoutineNotificationScheduler.cancel()
        reload()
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
