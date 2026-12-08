import Foundation
import WebKit

/// Origin-pinned, main-frame-only WebKit bridge for APP-LOCK1 Mechanism A (iOS parity with Android `FocusLockChannel.java`).
///
/// Security contract:
/// - Rejects any non-main frame (`!frameInfo.isMainFrame`) and any origin other than `"https://focusbro.net"`
///   (rejects `capacitor://`, loopback origins, `http://`, subdomains, and non-default ports).
/// - Enforces a strict 4096 UTF-8 byte cap before JSON parsing.
/// - Exposes ONLY `status`, `setRoutine`, and `ticked` to web messages; native-only operations
///   are never reachable from web JavaScript.
public final class FocusLockBridge: NSObject, WKScriptMessageHandlerWithReply {

    public static let objectName = "focusLockNative"
    public static let origin = "https://focusbro.net"
    public static let maxMessageBytes = 4096

    /// Main-frame user script injecting `window.focusLockNative` ONLY when `window.location.origin === 'https://focusbro.net'`.
    /// Delivers JSON string replies to both `window.focusLockNative.onmessage` and `addEventListener('message', ...)`.
    public static let injectedScript: String = """
    (function () {
      'use strict';
      if (window.top !== window) return;
      if (!window.location || window.location.origin !== 'https://focusbro.net') return;
      if (window.focusLockNative) return;
      if (!window.webkit || !window.webkit.messageHandlers || !window.webkit.messageHandlers.focusLockNative) return;

      var handler = window.webkit.messageHandlers.focusLockNative;
      var onmessageHandler = null;
      var listeners = [];

      function dispatchReply(reply) {
        if (typeof reply !== 'string' || reply.length === 0) return;
        var event = { type: 'message', data: reply };
        if (typeof onmessageHandler === 'function') {
          try { onmessageHandler(event); } catch (_) {}
        }
        var snapshot = listeners.slice();
        for (var i = 0; i < snapshot.length; i++) {
          try { snapshot[i](event); } catch (_) {}
        }
      }

      var bridge = {};
      Object.defineProperty(bridge, 'onmessage', {
        enumerable: true,
        configurable: false,
        get: function () { return onmessageHandler; },
        set: function (fn) { onmessageHandler = typeof fn === 'function' ? fn : null; }
      });
      bridge.addEventListener = function (type, listener) {
        if (type !== 'message' || typeof listener !== 'function') return;
        if (listeners.indexOf(listener) === -1) listeners.push(listener);
      };
      bridge.removeEventListener = function (type, listener) {
        if (type !== 'message' || typeof listener !== 'function') return;
        var idx = listeners.indexOf(listener);
        if (idx !== -1) listeners.splice(idx, 1);
      };
      bridge.postMessage = function (payload) {
        var text = typeof payload === 'string' ? payload : String(payload);
        Promise.resolve(handler.postMessage(text)).then(dispatchReply, function () {});
      };

      Object.defineProperty(window, 'focusLockNative', {
        value: Object.freeze(bridge),
        writable: false,
        configurable: false,
        enumerable: true
      });
    })();
    """

    private let store: RoutineStore
    private let clock: () -> String
    private let onChange: (() -> Void)?
    private let sessionState: (() -> SessionAuthState)?

    public init(
        store: RoutineStore,
        clock: @escaping () -> String = { RoutineStore.todayString() },
        onChange: (() -> Void)? = nil,
        sessionState: (() -> SessionAuthState)? = nil
    ) {
        self.store = store
        self.clock = clock
        self.onChange = onChange
        self.sessionState = sessionState
        super.init()
    }

    /// Reconstruct the normalized origin string from `WKSecurityOrigin` components (`port == 0` means default port).
    public static func originString(protocol proto: String, host: String, port: Int) -> String {
        let p = proto.lowercased()
        let h = host.lowercased()
        guard !p.isEmpty && !h.isEmpty else { return "" }
        if port == 0 {
            return "\(p)://\(h)"
        }
        return "\(p)://\(h):\(port)"
    }

    /// True ONLY for a main-frame message from `https://focusbro.net` (exact string match).
    public static func accept(isMainFrame: Bool, sourceOrigin: String?) -> Bool {
        return isMainFrame && sourceOrigin == Self.origin
    }

    /// Validate a live `WKFrameInfo` from WebKit before touching any message payload.
    public static func accept(frameInfo: WKFrameInfo) -> Bool {
        guard frameInfo.isMainFrame else { return false }
        let sec = frameInfo.securityOrigin
        let normalized = originString(protocol: sec.`protocol`, host: sec.host, port: sec.port)
        return accept(isMainFrame: frameInfo.isMainFrame, sourceOrigin: normalized)
    }

    /// Attach `FocusLockBridge` and its main-frame-only user script to the Capacitor `WKWebView`.
    @discardableResult
    public static func install(
        on webView: WKWebView,
        store: RoutineStore,
        clock: @escaping () -> String = { RoutineStore.todayString() },
        onChange: (() -> Void)? = nil,
        sessionState: (() -> SessionAuthState)? = nil
    ) -> FocusLockBridge {
        let bridge = FocusLockBridge(
            store: store,
            clock: clock,
            onChange: onChange,
            sessionState: sessionState
        )
        let controller = webView.configuration.userContentController
        controller.removeScriptMessageHandler(forName: Self.objectName, contentWorld: .page)
        controller.addScriptMessageHandler(bridge, contentWorld: .page, name: Self.objectName)
        let userScript = WKUserScript(
            source: Self.injectedScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        controller.addUserScript(userScript)
        return bridge
    }

    public func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        let sec = message.frameInfo.securityOrigin
        let normalizedOrigin = Self.originString(protocol: sec.`protocol`, host: sec.host, port: sec.port)
        let reply = Self.processIncomingMessage(
            messageName: message.name,
            isMainFrame: message.frameInfo.isMainFrame,
            sourceOrigin: normalizedOrigin,
            body: message.body,
            store: store,
            clock: clock,
            onChange: onChange,
            sessionState: sessionState
        )
        replyHandler(reply, nil)
    }

    /// Entry point executed by `userContentController(_:didReceive:replyHandler:)` — directly unit-tested for Law 1 frame/origin rejection.
    public static func processIncomingMessage(
        messageName: String,
        isMainFrame: Bool,
        sourceOrigin: String?,
        body: Any?,
        store: RoutineStore,
        clock: () -> String,
        onChange: (() -> Void)? = nil,
        sessionState: (() -> SessionAuthState)? = nil
    ) -> String? {
        guard messageName == Self.objectName, Self.accept(isMainFrame: isMainFrame, sourceOrigin: sourceOrigin) else {
            return nil
        }
        guard let rawBody = body as? String else {
            return errorJSON("invalid")
        }
        return handle(
            rawBody,
            store: store,
            clock: clock,
            onChange: onChange,
            sessionState: sessionState
        )
    }

    /// Handle one origin- and frame-verified JSON message string from `https://focusbro.net`.
    public static func handle(
        _ data: String?,
        store: RoutineStore,
        clock: () -> String,
        onChange: (() -> Void)? = nil,
        sessionState: (() -> SessionAuthState)? = nil
    ) -> String {
        guard let data = data else { return errorJSON("invalid") }
        guard data.utf8.count <= Self.maxMessageBytes else { return errorJSON("too-large") }

        guard let rawObject = try? JSONSerialization.jsonObject(with: Data(data.utf8), options: []),
              let req = rawObject as? [String: Any] else {
            return errorJSON("invalid")
        }

        if let stateProvider = sessionState {
            let currentState = stateProvider()
            if store.reconcileSession(state: currentState) {
                onChange?()
            }
        }

        let op = req["op"] as? String ?? ""
        switch op {
        case "status":
            return statusJSON(store: store, today: clock())

        case "setRoutine":
            guard let hour = strictInt(req["hour"]),
                  let minute = strictInt(req["minute"]),
                  let rawStepsArray = req["steps"] as? [Any],
                  !rawStepsArray.isEmpty,
                  rawStepsArray.count <= Routine.maxSteps else {
                return errorJSON("invalid")
            }
            var parsedSteps: [(String, String)] = []
            parsedSteps.reserveCapacity(rawStepsArray.count)
            for item in rawStepsArray {
                guard let dict = item as? [String: Any],
                      let kind = dict["kind"] as? String else {
                    return errorJSON("invalid")
                }
                let labelValue: String
                if let explicit = dict["label"] {
                    guard let str = explicit as? String else {
                        return errorJSON("invalid")
                    }
                    labelValue = str
                } else {
                    labelValue = ""
                }
                parsedSteps.append((kind, labelValue))
            }
            do {
                let routine = try Routine.of(hour: hour, minute: minute, rawSteps: parsedSteps)
                store.save(routine)
                if case .signedIn(let accountId)? = sessionState?() {
                    store.bindAccount(accountId)
                }
                onChange?()
                return statusJSON(store: store, today: clock())
            } catch {
                return errorJSON("invalid")
            }

        case "ticked":
            if store.ticked(today: clock()) {
                onChange?()
            }
            return statusJSON(store: store, today: clock())

        default:
            // Native-only actions are never exposed over the web bridge.
            return errorJSON("unknown-op")
        }
    }

    private static func strictInt(_ value: Any?) -> Int? {
        guard let number = value as? NSNumber else { return nil }
        let objcType = String(cString: number.objCType)
        // Reject bridged JSON booleans (`true`/`false`).
        if objcType == "c" || objcType == "B" { return nil }
        let doubleVal = number.doubleValue
        guard doubleVal.isFinite, doubleVal == Double(number.intValue) else { return nil }
        return number.intValue
    }

    private static func statusJSON(store: RoutineStore, today: String) -> String {
        guard let routine = store.load() else {
            return "{\"available\":true,\"on\":false}"
        }
        let done = store.doneToday(today: today)
        let skipped = store.skippedToday(today: today)
        var stepsPayload: [[String: Any]] = []
        stepsPayload.reserveCapacity(routine.steps.count)
        for (index, step) in routine.steps.enumerated() {
            stepsPayload.append([
                "kind": step.kind.rawValue,
                "done": index < done.count ? done[index] : false
            ])
        }
        let payload: [String: Any] = [
            "available": true,
            "on": true,
            "hour": routine.hour,
            "minute": routine.minute,
            "steps": stepsPayload,
            "skipped": skipped
        ]
        guard let jsonData = try? JSONSerialization.data(withJSONObject: payload, options: []),
              let jsonString = String(data: jsonData, encoding: .utf8) else {
            return "{\"available\":true,\"on\":false}"
        }
        return jsonString
    }

    private static func errorJSON(_ reason: String) -> String {
        return "{\"available\":true,\"error\":\"\(reason)\"}"
    }
}
