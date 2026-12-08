import Flutter
import UIKit
import UserNotifications

/// The app's side of notifications on iOS (`dshbots/push`): permission, the APNs device token, the keys the
/// Notification Service Extension decrypts with (WebPush.swift), the badge, and where a tapped notification leads.
/// Dart: lib/push/native_push.dart.
final class PushPlugin: NSObject, FlutterPlugin {
    private var channel: FlutterMethodChannel?
    private var tokenWaiters: [FlutterResult] = []
    private var token: Data?
    /// A tap that opened the app before Dart asked for it.
    private var launchRoute: [String: String]?
    private var dartListens = false
    /// The computer the app is open on and connected to: its bots' replies are already on screen.
    private var showing: String?

    static func register(with registrar: FlutterPluginRegistrar) {
        let plugin = PushPlugin()
        let channel = FlutterMethodChannel(name: "dshbots/push", binaryMessenger: registrar.messenger())
        plugin.channel = channel
        registrar.addMethodCallDelegate(plugin, channel: channel)
        registrar.addApplicationDelegate(plugin)
    }

    /// Development builds (Xcode, the simulator) get tokens for Apple's sandbox, TestFlight and the App Store for
    /// production; the relay tries the other when Apple says a token is bad.
    private var env: String {
        #if targetEnvironment(simulator)
            return "sandbox"
        #else
            guard let path = Bundle.main.path(forResource: "embedded", ofType: "mobileprovision"),
                  let text = try? String(contentsOfFile: path, encoding: .isoLatin1) else { return "production" }
            return text.range(of: "<key>aps-environment</key>\\s*<string>development</string>", options: .regularExpression) != nil ? "sandbox" : "production"
        #endif
    }

    func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
        let args = call.arguments as? [String: Any] ?? [:]
        switch call.method {
        case "permission":
            UNUserNotificationCenter.current().getNotificationSettings { s in
                let v: String
                switch s.authorizationStatus {
                case .notDetermined: v = "default"
                case .denied: v = "denied"
                default: v = "granted"
                }
                DispatchQueue.main.async { result(v) }
            }
        case "requestPermission":
            // `provisional`: no prompt, delivered quietly (automated tests).
            var options: UNAuthorizationOptions = [.alert, .badge, .sound]
            if args["provisional"] as? Bool == true { options.insert(.provisional) }
            UNUserNotificationCenter.current().requestAuthorization(options: options) { granted, _ in
                DispatchQueue.main.async { result(granted) }
            }
        case "token":
            if let t = token { return result(["token": hex(t), "env": env]) }
            tokenWaiters.append(result)
            UIApplication.shared.registerForRemoteNotifications()
            DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [weak self] in
                guard let self, !self.tokenWaiters.isEmpty else { return }
                let waiting = self.tokenWaiters
                self.tokenWaiters = []
                waiting.forEach { $0(FlutterError(code: "token", message: "no device token from Apple within 20 s", details: nil)) }
            }
        case "saveKeys":
            guard let id = args["id"] as? String, let computer = args["computerId"] as? String,
                  let d = unb64u(args["d"] as? String), let auth = unb64u(args["auth"] as? String) else {
                return result(FlutterError(code: "args", message: "id, computerId, d and auth", details: nil))
            }
            do {
                try WebPush.save(id: id, keys: WebPush.Keys(computerId: computer, d: d, auth: auth))
                result(nil)
            } catch {
                result(FlutterError(code: "keychain", message: "\(error)", details: nil))
            }
        case "deleteKeys":
            if let id = args["id"] as? String { WebPush.delete(id: id) }
            result(nil)
        case "openSettings":
            let url = URL(string: UIApplication.openNotificationSettingsURLString) ?? URL(string: UIApplication.openSettingsURLString)!
            UIApplication.shared.open(url)
            result(nil)
        case "showing":
            showing = args["computer"] as? String
            result(nil)
        case "setBadge":
            UNUserNotificationCenter.current().setBadgeCount((args["count"] as? Int) ?? 0)
            result(nil)
        case "takeLaunchRoute":
            dartListens = true
            result(launchRoute)
            launchRoute = nil
        default:
            result(FlutterMethodNotImplemented)
        }
    }

    // MARK: the app delegate's calls, forwarded by FlutterAppDelegate

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        token = deviceToken
        let waiting = tokenWaiters
        tokenWaiters = []
        waiting.forEach { $0(["token": hex(deviceToken), "env": env]) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        let waiting = tokenWaiters
        tokenWaiters = []
        waiting.forEach { $0(FlutterError(code: "token", message: error.localizedDescription, details: nil)) }
    }

    /// While the app is open, a notification still shows as a banner (it may be about another computer), except a
    /// bot's reply on the computer the app is showing.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        let route = notification.request.content.userInfo["route"] as? [String: String]
        if let route, route["kind"] == "message", route["computer"] != nil, route["computer"] == showing {
            return completionHandler([.list, .badge])
        }
        completionHandler([.banner, .list, .sound, .badge])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        if let route = response.notification.request.content.userInfo["route"] as? [String: String] {
            if dartListens, let channel { channel.invokeMethod("tap", arguments: route) } else { launchRoute = route }
        }
        completionHandler()
    }

    private func hex(_ d: Data) -> String { d.map { String(format: "%02x", $0) }.joined() }

    private func unb64u(_ s: String?) -> Data? {
        guard var t = s?.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/") else { return nil }
        while t.count % 4 != 0 { t += "=" }
        return Data(base64Encoded: t)
    }
}
