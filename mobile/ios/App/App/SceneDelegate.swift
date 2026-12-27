import UIKit
import SwiftUI
import UserNotifications
import WebKit
import Capacitor

/// Distinct `UIHostingController` subclass so we never stack duplicate routine sheets.
final class RoutineHostingController: UIHostingController<RoutineView> {}

/// Forwards non-routine notifications to Capacitor's `NotificationRouter` while intercepting
/// the device-local morning routine notification (`net.focusbro.app.focuslock.morning`).
final class RoutineNotificationDelegate: NSObject, UNUserNotificationCenterDelegate {

    private weak var forwardingDelegate: UNUserNotificationCenterDelegate?
    private let store: RoutineStore
    private let onOpenRoutine: () -> Void

    init(
        forwardingTo existing: UNUserNotificationCenterDelegate?,
        store: RoutineStore,
        onOpenRoutine: @escaping () -> Void
    ) {
        self.forwardingDelegate = existing
        self.store = store
        self.onOpenRoutine = onOpenRoutine
        super.init()
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        if Self.isRoutineNotification(notification.request) {
            let today = RoutineStore.todayString()
            guard store.load() != nil else {
                completionHandler([])
                return
            }
            RoutineNotificationScheduler.sync(store: store)
            let done = store.doneToday(today: today)
            let allDone = !done.isEmpty && done.allSatisfy { $0 }
            if store.skippedToday(today: today) || allDone {
                completionHandler([])
            } else {
                completionHandler([.banner, .list, .sound])
            }
            return
        }

        if let forward = forwardingDelegate,
           forward.responds(to: #selector(UNUserNotificationCenterDelegate.userNotificationCenter(_:willPresent:withCompletionHandler:))) {
            forward.userNotificationCenter?(center, willPresent: notification, withCompletionHandler: completionHandler)
        } else {
            completionHandler([.banner, .list, .sound])
        }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        if Self.isRoutineNotification(response.notification.request) {
            DispatchQueue.main.async { [onOpenRoutine] in
                onOpenRoutine()
            }
            completionHandler()
            return
        }

        if let forward = forwardingDelegate,
           forward.responds(to: #selector(UNUserNotificationCenterDelegate.userNotificationCenter(_:didReceive:withCompletionHandler:))) {
            forward.userNotificationCenter?(center, didReceive: response, withCompletionHandler: completionHandler)
        } else {
            completionHandler()
        }
    }

    private static func isRoutineNotification(_ request: UNNotificationRequest) -> Bool {
        if RoutineNotificationPlan.isRoutineIdentifier(request.identifier) {
            return true
        }
        if let route = request.content.userInfo["focusbroRoute"] as? String, route == "routine" {
            return true
        }
        return false
    }
}

/// Capacitor bridge view controller subclass that attaches the origin-pinned `FocusLockBridge`
/// and presents the native `RoutineView` sheet from notifications, quick actions, or `focusbro://routine`.
class FocusBroBridgeViewController: CAPBridgeViewController, WKHTTPCookieStoreObserver {

    let routineStore = RoutineStore()
    private var focusLockBridge: FocusLockBridge?
    private var focusNativePolishBridge: FocusNativePolishBridge?
    private var notificationDelegate: RoutineNotificationDelegate?
    private weak var observedCookieStore: WKHTTPCookieStore?
    private var sessionState: SessionAuthState = .loading
    private var pendingRoutinePresentation = false

    deinit {
        observedCookieStore?.remove(self)
    }

    override func capacitorDidLoad() {
        super.capacitorDidLoad()

        if let webView = self.webView {
            let cookieStore = webView.configuration.websiteDataStore.httpCookieStore
            observedCookieStore = cookieStore
            cookieStore.add(self)

            focusLockBridge = FocusLockBridge.install(
                on: webView,
                store: routineStore,
                clock: { RoutineStore.todayString() },
                onChange: { [weak self] in
                    self?.reconcileSessionFromCookieStore(andPresentRoutine: false)
                },
                sessionState: { [weak self] in
                    self?.sessionState ?? .loading
                }
            )
            focusNativePolishBridge = FocusNativePolishBridge.install(on: webView)
        }

        let center = UNUserNotificationCenter.current()
        let existing = center.delegate
        if !(existing is RoutineNotificationDelegate) {
            let wrapper = RoutineNotificationDelegate(
                forwardingTo: existing,
                store: routineStore,
                onOpenRoutine: { [weak self] in
                    self?.requestRoutinePresentation()
                }
            )
            notificationDelegate = wrapper
            center.delegate = wrapper
        }

        reconcileSessionFromCookieStore(andPresentRoutine: false)
    }

    func cookiesDidChange(in cookieStore: WKHTTPCookieStore) {
        reconcileSessionFromCookieStore(andPresentRoutine: false)
    }

    func syncRoutineNotificationsIfEnabled() {
        reconcileSessionFromCookieStore(andPresentRoutine: false)
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if pendingRoutinePresentation {
            pendingRoutinePresentation = false
            reconcileSessionFromCookieStore(andPresentRoutine: true)
        }
    }

    func requestRoutinePresentation() {
        if !Thread.isMainThread {
            DispatchQueue.main.async { [weak self] in
                self?.requestRoutinePresentation()
            }
            return
        }
        guard isViewLoaded, view.window != nil else {
            pendingRoutinePresentation = true
            return
        }
        reconcileSessionFromCookieStore(andPresentRoutine: true)
    }

    private func reconcileSessionFromCookieStore(andPresentRoutine shouldPresent: Bool) {
        guard let cookieStore = webView?.configuration.websiteDataStore.httpCookieStore else {
            return
        }
        cookieStore.getAllCookies { [weak self] cookies in
            DispatchQueue.main.async {
                guard let self = self else { return }
                let descriptors = cookies.map {
                    SessionCookieDescriptor(
                        domain: $0.domain,
                        name: $0.name,
                        value: $0.value,
                        expiresDate: $0.expiresDate
                    )
                }
                let accountId = RoutineSessionPolicy.activeAccountId(from: descriptors)
                let newState: SessionAuthState = accountId.map { .signedIn($0) } ?? .signedOut
                self.sessionState = newState
                let wiped = self.routineStore.reconcileSession(state: newState)
                if wiped {
                    RoutineNotificationScheduler.cancel()
                    if self.presentedViewController is RoutineHostingController {
                        self.dismiss(animated: true)
                    }
                    if shouldPresent {
                        self.openTodayListFromRoutine()
                    }
                    return
                }
                if self.routineStore.load() != nil {
                    RoutineNotificationScheduler.sync(store: self.routineStore)
                } else {
                    RoutineNotificationScheduler.cancel()
                }
                if shouldPresent {
                    if accountId == nil && self.routineStore.load() == nil {
                        self.openTodayListFromRoutine()
                    } else {
                        self.presentRoutineSheetIfNeeded()
                    }
                }
            }
        }
    }

    private func presentRoutineSheetIfNeeded() {
        if presentedViewController is RoutineHostingController {
            return
        }
        let viewModel = RoutineViewModel(store: routineStore)
        let routineView = RoutineView(
            viewModel: viewModel,
            onOpenTodayList: { [weak self] in
                self?.openTodayListFromRoutine()
            },
            onClose: { [weak self] in
                self?.dismiss(animated: true)
            }
        )
        let hosting = RoutineHostingController(rootView: routineView)
        hosting.modalPresentationStyle = .pageSheet
        if let activePresented = presentedViewController {
            activePresented.dismiss(animated: false) { [weak self] in
                self?.present(hosting, animated: true)
            }
        } else {
            present(hosting, animated: true)
        }
    }

    private func openTodayListFromRoutine() {
        let navigateToMe: () -> Void = { [weak self] in
            guard let webView = self?.webView else { return }
            let currentHost = webView.url?.host?.lowercased()
            let currentPath = webView.url?.path ?? ""
            if currentHost == "focusbro.net" && currentPath.hasPrefix("/me") {
                return
            }
            if let meURL = URL(string: "https://focusbro.net/me/") {
                webView.load(URLRequest(url: meURL))
            }
        }
        if presentedViewController != nil {
            dismiss(animated: true, completion: navigateToMe)
        } else {
            navigateToMe()
        }
    }
}

class SceneDelegate: UIResponder, UIWindowSceneDelegate {

    static let morningRoutineShortcutType = "net.focusbro.app.morning-routine"

    var window: UIWindow?
    private weak var bridgeViewController: FocusBroBridgeViewController?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        let bridgeVC = FocusBroBridgeViewController()
        bridgeViewController = bridgeVC

        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = bridgeVC
        window?.makeKeyAndVisible()

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)

        if let shortcut = connectionOptions.shortcutItem,
           shortcut.type == Self.morningRoutineShortcutType {
            bridgeVC.requestRoutinePresentation()
        }

        if Self.containsRoutineURL(connectionOptions.urlContexts) {
            bridgeVC.requestRoutinePresentation()
        }
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        if Self.containsRoutineURL(URLContexts) {
            bridgeViewController?.requestRoutinePresentation()
        }
        let nonRoutineContexts = URLContexts.filter { !Self.isRoutineURL($0.url) }
        if !nonRoutineContexts.isEmpty {
            SceneDelegateProxy.shared.scene(scene, openURLContexts: nonRoutineContexts)
        }
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }

    func sceneWillEnterForeground(_ scene: UIScene) {
        bridgeViewController?.syncRoutineNotificationsIfEnabled()
    }

    func windowScene(
        _ windowScene: UIWindowScene,
        performActionFor shortcutItem: UIApplicationShortcutItem,
        completionHandler: @escaping (Bool) -> Void
    ) {
        guard shortcutItem.type == Self.morningRoutineShortcutType else {
            completionHandler(false)
            return
        }
        bridgeViewController?.requestRoutinePresentation()
        completionHandler(true)
    }

    private static func containsRoutineURL(_ contexts: Set<UIOpenURLContext>) -> Bool {
        return contexts.contains { isRoutineURL($0.url) }
    }

    static func isRoutineURL(_ url: URL) -> Bool {
        guard url.scheme?.lowercased() == "focusbro" else { return false }
        if url.host?.lowercased() == "routine" { return true }
        return url.path.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "/")) == "routine"
    }
}
