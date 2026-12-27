import Foundation
import WebKit
#if canImport(UIKit)
import UIKit
import MediaPlayer
import StoreKit
#endif

/// Origin-pinned, main-frame-only native iOS polish bridge for FocusBro:
///   1. Haptic feedback (`haptic`: light | medium | success)
///   2. Lock Screen / Control Center Now Playing metadata (`nowPlaying`: title, playing)
///   3. In-app App Store rating prompt (`requestReview`: gated on keptCount >= 3)
///
/// Security contract mirrors `FocusLockBridge`:
/// - Rejects any non-main frame and any origin other than `https://focusbro.net`.
/// - Enforces a strict 1024 UTF-8 byte cap before JSON parsing.
/// - Exposes an explicit 3-op allowlist (`haptic`, `nowPlaying`, `requestReview`).
public final class FocusNativePolishBridge: NSObject, WKScriptMessageHandler {

    public static let objectName = "focusNativePolish"
    public static let origin = "https://focusbro.net"
    public static let maxMessageBytes = 1024
    public static let minKeptForReview = 3
    public static let maxTitleLength = 80

    public enum Command: Equatable {
        case haptic(style: String)
        case nowPlaying(title: String, playing: Bool)
        case requestReview(keptCount: Int)
        case ignored
    }

    public static let injectedScript: String = """
    (function () {
      'use strict';
      if (window.top !== window) return;
      if (!window.location || window.location.origin !== 'https://focusbro.net') return;
      if (window.focusNativePolish) return;
      if (!window.webkit || !window.webkit.messageHandlers || !window.webkit.messageHandlers.focusNativePolish) return;

      var handler = window.webkit.messageHandlers.focusNativePolish;
      var bridge = {
        postMessage: function (payload) {
          var text = typeof payload === 'string' ? payload : JSON.stringify(payload);
          try { handler.postMessage(text); } catch (_) {}
        }
      };

      Object.defineProperty(window, 'focusNativePolish', {
        value: Object.freeze(bridge),
        writable: false,
        configurable: false,
        enumerable: true
      });
    })();
    """

    public static func isAllowedOrigin(
        isMainFrame: Bool,
        scheme: String,
        host: String,
        port: Int
    ) -> Bool {
        guard isMainFrame else { return false }
        guard scheme.lowercased() == "https" else { return false }
        guard host.lowercased() == "focusbro.net" else { return false }
        return port == 0 || port == 443
    }

    public static func parseCommand(_ rawBody: String) -> Command {
        guard rawBody.utf8.count <= maxMessageBytes,
              let data = rawBody.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let op = obj["op"] as? String else {
            return .ignored
        }

        switch op {
        case "haptic":
            let style = (obj["style"] as? String) ?? "light"
            guard style == "light" || style == "medium" || style == "success" else {
                return .ignored
            }
            return .haptic(style: style)

        case "nowPlaying":
            let playing = (obj["playing"] as? Bool) ?? false
            let rawTitle = ((obj["title"] as? String) ?? "Focus Soundscape")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let safeTitle = rawTitle.isEmpty
                ? "Focus Soundscape"
                : String(rawTitle.prefix(maxTitleLength))
            return .nowPlaying(title: safeTitle, playing: playing)

        case "requestReview":
            guard let keptCount = obj["keptCount"] as? Int,
                  keptCount >= minKeptForReview else {
                return .ignored
            }
            return .requestReview(keptCount: keptCount)

        default:
            return .ignored
        }
    }

    public static func install(on webView: WKWebView) -> FocusNativePolishBridge {
        let bridge = FocusNativePolishBridge()
        let controller = webView.configuration.userContentController
        controller.removeScriptMessageHandler(forName: objectName)
        controller.add(bridge, name: objectName)
        let script = WKUserScript(
            source: injectedScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        controller.addUserScript(script)
        return bridge
    }

    public func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        let frame = message.frameInfo
        let secOrigin = frame.securityOrigin
        guard Self.isAllowedOrigin(
            isMainFrame: frame.isMainFrame,
            scheme: secOrigin.`protocol`,
            host: secOrigin.host,
            port: secOrigin.port
        ) else {
            return
        }
        guard let body = message.body as? String else { return }
        let command = Self.parseCommand(body)
        DispatchQueue.main.async {
            Self.execute(command)
        }
    }

    private static func execute(_ command: Command) {
        #if canImport(UIKit)
        switch command {
        case .haptic(let style):
            switch style {
            case "success":
                let gen = UINotificationFeedbackGenerator()
                gen.prepare()
                gen.notificationOccurred(.success)
            case "medium":
                let gen = UIImpactFeedbackGenerator(style: .medium)
                gen.prepare()
                gen.impactOccurred()
            default:
                let gen = UIImpactFeedbackGenerator(style: .light)
                gen.prepare()
                gen.impactOccurred()
            }

        case .nowPlaying(let title, let playing):
            let center = MPNowPlayingInfoCenter.default()
            if playing {
                center.nowPlayingInfo = [
                    MPMediaItemPropertyTitle: title,
                    MPMediaItemPropertyArtist: "FocusBro",
                    MPNowPlayingInfoPropertyPlaybackRate: 1.0,
                ]
            } else {
                center.nowPlayingInfo = nil
            }

        case .requestReview:
            let scenes = UIApplication.shared.connectedScenes
            if let windowScene = scenes.first(where: { $0.activationState == .foregroundActive }) as? UIWindowScene {
                SKStoreReviewController.requestReview(in: windowScene)
            }

        case .ignored:
            break
        }
        #endif
    }
}
