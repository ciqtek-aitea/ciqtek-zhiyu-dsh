import Foundation
import Testing
import UserNotifications

// WebPush.swift and the extension's NotificationService.swift are compiled into this target too: the tests run in the
// app, which has the Keychain group the extension shares.
struct WebPushTests {
  static func data(_ b64u: String) -> Data {
    var s = b64u.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    while s.count % 4 != 0 { s += "=" }
    return Data(base64Encoded: s)!
  }

  // RFC 8291, section 5.
  static let keys = WebPush.Keys(computerId: "c1", d: data("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94"), auth: data("BTBZMqHH6r4Tts7J_aSIgg"))
  static let rfcBody = data("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN")
  // What Bots' lib/push.mjs encrypts for those keys.
  static let botsBody = "yrpSLWIMclxR/y3NxVOG3AAAEABBBBbC5VJ/dUyVHH7LoSyP/1K/L1WBQEoeO78ky/5XgAnwLJ2ml69hD/n/G8v5IXVLWXC5Myo133tnhB2DQilQQNGyPEo1tYR7QbvAJD/5dso38vo6k6askmiptdWZCKADPXP1NTjibOT4VNGIbN349Y4LUbacHzNzX8BTPlgGeB+jb7uOh4i7nDF6X6JAB/P6Hh9quQWL8/2cPXiJU1+7eNtMYz1yFdBF4nc+e1BShVrujDuAtIP+ziyJZ+ZWxa3u11k="

  @Test func decryptsTheRfcExample() throws {
    #expect(String(decoding: try WebPush.decrypt(Self.rfcBody, keys: Self.keys), as: UTF8.self) == "When I grow up, I want to be a watermelon")
    #expect(throws: WebPush.Failure.decryptFailed) { try WebPush.decrypt(Self.rfcBody, keys: WebPush.Keys(computerId: "c1", d: Self.keys.d, auth: Data(count: 16))) }
    #expect(throws: WebPush.Failure.malformed) { try WebPush.decrypt(Self.rfcBody.prefix(50), keys: Self.keys) }
  }

  @Test func keysGoThroughTheSharedKeychain() throws {
    try WebPush.save(id: "test-ep", keys: Self.keys)
    #expect(WebPush.keys(id: "test-ep")?.computerId == "c1")
    WebPush.delete(id: "test-ep")
    #expect(WebPush.keys(id: "test-ep") == nil)
  }

  /// The extension turns what the relay sent into the notification Bots wrote, with where a tap leads.
  @Test func theExtensionShowsWhatBotsWrote() async throws {
    try WebPush.save(id: "ep-1", keys: Self.keys)
    defer { WebPush.delete(id: "ep-1") }
    func deliver(_ info: [String: Any]) async -> UNNotificationContent {
      let c = UNMutableNotificationContent()
      c.title = "You have a new notification"
      c.userInfo = info
      let request = UNNotificationRequest(identifier: UUID().uuidString, content: c, trigger: nil)
      return await withCheckedContinuation { done in NotificationService().didReceive(request) { done.resume(returning: $0) } }
    }
    let shown = await deliver(["e": Self.botsBody, "s": "ep-1"])
    #expect(shown.title == "Atlas 在问你")
    #expect(shown.body == "部署到哪台机器？")
    #expect(shown.badge == 3)
    #expect(shown.threadIdentifier == "c1:atlas")
    #expect(shown.userInfo["route"] as? [String: String] == ["computer": "c1", "kind": "ask", "ask": "ask-1", "bot": "atlas"])
    // Keys this phone no longer has: the placeholder stays.
    let unknown = await deliver(["e": Self.botsBody, "s": "ep-gone"])
    #expect(unknown.title == "You have a new notification")
    #expect(unknown.userInfo.isEmpty)
  }
}
