import Foundation
import UserNotifications

/// Runs before a notification is shown: the relay sent only ciphertext (`e`) and which registration it is for (`s`);
/// the keys are in the Keychain group the app shares with this extension. What Bots wrote becomes the notification;
/// `route` (with the computer) tells the app where a tap leads. When it cannot be read, the relay's placeholder
/// ("You have a new notification") is shown.
final class NotificationService: UNNotificationServiceExtension {
    private var handler: ((UNNotificationContent) -> Void)?
    private var content: UNMutableNotificationContent?

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        handler = contentHandler
        let c = (request.content.mutableCopy() as? UNMutableNotificationContent) ?? UNMutableNotificationContent()
        content = c
        var outcome = "ok"
        do {
            let info = request.content.userInfo
            guard let e = info["e"] as? String, let s = info["s"] as? String, let body = Data(base64Encoded: e) else { throw WebPush.Failure.malformed }
            guard let keys = WebPush.keys(id: s) else { throw WebPush.Failure.noKeys }
            let plain = try WebPush.decrypt(body, keys: keys)
            guard let p = (try? JSONSerialization.jsonObject(with: plain)) as? [String: Any] else { throw WebPush.Failure.malformed }
            let text = { (k: String, max: Int) in String(((p[k] as? String) ?? "").prefix(max)) }
            c.title = text("title", 120)
            c.body = text("body", 400)
            if let badge = p["badge"] as? NSNumber { c.badge = badge }
            var route: [String: String] = ["computer": keys.computerId]
            for k in ["kind", "bot", "ask", "task", "msg", "topic"] {
                let v = text(k, 80)
                if !v.isEmpty { route[k] = v }
            }
            // A bot's notifications stack together, per computer.
            let bot = route["bot"] ?? ""
            c.threadIdentifier = bot.isEmpty ? keys.computerId : "\(keys.computerId):\(bot)"
            c.userInfo = ["route": route]
        } catch {
            outcome = "\(error)"
            c.userInfo = [:]
        }
        #if DEBUG
            record(outcome, c)
        #endif
        contentHandler(c)
    }

    override func serviceExtensionTimeWillExpire() {
        if let h = handler, let c = content { h(c) }
    }

    #if DEBUG
        /// Debug builds only: the outcome in the App Group's last-push.json, which tests on the simulator read.
        private func record(_ outcome: String, _ c: UNNotificationContent) {
            guard let dir = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: WebPush.appGroup) else { return }
            let obj: [String: Any] = ["outcome": outcome, "title": c.title, "body": c.body, "badge": c.badge ?? NSNull(), "thread": c.threadIdentifier, "userInfo": c.userInfo]
            if let data = try? JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys]) {
                try? data.write(to: dir.appendingPathComponent("last-push.json"))
            }
        }
    #endif
}
