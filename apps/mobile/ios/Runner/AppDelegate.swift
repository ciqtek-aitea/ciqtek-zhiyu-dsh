import Flutter
import UIKit
import UserNotifications
import WebKit

/// Bridges `dshbots://oneid?...` OAuth callback URLs from iOS (`AppDelegate` / `SceneDelegate`) to Dart (`dshbots/auth_link`).
final class AuthLinkPlugin: NSObject, FlutterPlugin {
  private static var shared: AuthLinkPlugin?
  private static var pendingLaunchLink: String?
  private var channel: FlutterMethodChannel?
  private var dartListens = false

  static func register(with registrar: FlutterPluginRegistrar) {
    let plugin = AuthLinkPlugin()
    let channel = FlutterMethodChannel(name: "dshbots/auth_link", binaryMessenger: registrar.messenger())
    plugin.channel = channel
    shared = plugin
    registrar.addMethodCallDelegate(plugin, channel: channel)
  }

  static func deliver(url: URL) {
    guard url.scheme?.lowercased() == "dshbots" else { return }
    let raw = url.absoluteString
    DispatchQueue.main.async {
      if let plugin = shared, plugin.dartListens, let channel = plugin.channel {
        channel.invokeMethod("link", arguments: raw)
      } else {
        pendingLaunchLink = raw
      }
    }
  }

  func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    switch call.method {
    case "takeLaunchLink":
      dartListens = true
      let value = AuthLinkPlugin.pendingLaunchLink
      AuthLinkPlugin.pendingLaunchLink = nil
      result(value)
    default:
      result(FlutterMethodNotImplemented)
    }
  }
}

/// Exposes installed app bundle metadata and platform update capabilities to Dart (`dshbots/app_update`).
final class AppUpdatePlugin: NSObject, FlutterPlugin {
  static func register(with registrar: FlutterPluginRegistrar) {
    let plugin = AppUpdatePlugin()
    let channel = FlutterMethodChannel(name: "dshbots/app_update", binaryMessenger: registrar.messenger())
    registrar.addMethodCallDelegate(plugin, channel: channel)
  }

  func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    switch call.method {
    case "getInstalledVersion":
      let info = Bundle.main.infoDictionary
      let versionName = (info?["CFBundleShortVersionString"] as? String) ?? ""
      let rawBuild = (info?["CFBundleVersion"] as? String) ?? ""
      let buildNumber = Int(rawBuild) ?? 0
      let bundleId = Bundle.main.bundleIdentifier ?? ""
      result([
        "versionName": versionName,
        "buildNumber": buildNumber,
        "bundleId": bundleId,
        "platform": "ios",
      ])
    case "canRequestPackageInstalls":
      result(true)
    case "openInstallPermissionSettings":
      result(nil)
    case "installApk":
      result(false)
    case "flushWebViewCookies":
      DispatchQueue.main.async {
        WKWebsiteDataStore.default().httpCookieStore.getAllCookies { _ in
          result(true)
        }
      }
    case "enableWebViewCookies":
      result(true)
    default:
      result(FlutterMethodNotImplemented)
    }
  }
}

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    // Notifications reach PushPlugin through FlutterAppDelegate, which forwards them to plugins.
    UNUserNotificationCenter.current().delegate = self
    if let url = launchOptions?[.url] as? URL {
      AuthLinkPlugin.deliver(url: url)
    }
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  override func application(
    _ app: UIApplication,
    open url: URL,
    options: [UIApplication.OpenURLOptionsKey: Any] = [:]
  ) -> Bool {
    if url.scheme?.lowercased() == "dshbots" {
      AuthLinkPlugin.deliver(url: url)
      return true
    }
    return super.application(app, open: url, options: options)
  }

  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)
    if let registrar = engineBridge.pluginRegistry.registrar(forPlugin: "PushPlugin") {
      PushPlugin.register(with: registrar)
    }
    if let registrar = engineBridge.pluginRegistry.registrar(forPlugin: "AuthLinkPlugin") {
      AuthLinkPlugin.register(with: registrar)
    }
    if let registrar = engineBridge.pluginRegistry.registrar(forPlugin: "PdfRendererPlugin") {
      PdfRendererPlugin.register(with: registrar)
    }
    if let registrar = engineBridge.pluginRegistry.registrar(forPlugin: "AppUpdatePlugin") {
      AppUpdatePlugin.register(with: registrar)
    }
  }
}
