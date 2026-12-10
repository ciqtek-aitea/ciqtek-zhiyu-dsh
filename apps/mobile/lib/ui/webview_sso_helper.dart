import 'dart:convert';
import 'dart:io' show Platform;

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/services.dart' show MethodChannel;
import 'package:webview_flutter/webview_flutter.dart';
import 'package:webview_flutter_android/webview_flutter_android.dart';

/// Shared native channel (`MainActivity.kt` / `AppDelegate.swift`) providing WebView cookie sync hooks.
const MethodChannel kWebViewCookieChannel = MethodChannel('dshbots/app_update');

/// Parsed OAuth/OneID callback JSON error returned directly in a WebView page body, e.g.:
/// `{"error":"invalid_request","error_description":"认证事务 Cookie 为必填参数"}`.
class OneIdCallbackJsonError {
  const OneIdCallbackJsonError({
    required this.error,
    required this.errorDescription,
  });

  final String error;
  final String errorDescription;

  /// True when the IdP rejected the DingTalk/OIDC callback due to a missing/expired transaction cookie or state.
  bool get isRecoverableTransactionError {
    final err = error.toLowerCase();
    final desc = errorDescription.toLowerCase();
    if (desc.contains('cookie') ||
        desc.contains('认证事务') ||
        desc.contains('事务') ||
        desc.contains('state')) {
      return true;
    }
    return err == 'invalid_request' || err == 'invalid_state';
  }

  /// Friendly Chinese message suitable for UI presentation (never exposes raw JSON payloads).
  String get displayMessage {
    if (errorDescription.isNotEmpty) {
      return '国仪 OneID 认证回调异常（$errorDescription），请点击重试重新发起登录。';
    }
    return '国仪 OneID 认证回调异常（$error），请点击重试重新发起登录。';
  }
}

/// Returns true when [uri] is an IdP authentication callback endpoint (e.g.
/// `https://oneid.ciqtek.com/auth/dingtalk/callback?...` or `/oauth2/callback`).
bool isOneIdAuthCallbackUri(Uri uri, {String authHost = 'oneid.ciqtek.com'}) {
  final scheme = uri.scheme.trim().toLowerCase();
  if (scheme != 'https' && scheme != 'http') return false;
  final host = uri.host.trim().toLowerCase();
  final expectedHost = authHost.trim().toLowerCase();
  if (host.isEmpty) return false;
  final hostMatches = host == expectedHost || host == 'oneid.ciqtek.com';
  if (!hostMatches) return false;
  final path = uri.path.trim().toLowerCase();
  return path.contains('/callback');
}

/// Parses a raw page body returned by `runJavaScriptReturningResult` (or plain text) and returns
/// a [OneIdCallbackJsonError] when the page body is a raw OAuth error JSON object.
OneIdCallbackJsonError? parseOneIdCallbackJsonError(Object? rawResult) {
  if (rawResult == null) return null;
  var text = rawResult is String ? rawResult.trim() : rawResult.toString().trim();
  if (text.isEmpty) return null;

  // Android WebView's `evaluateJavascript` wraps string results in JSON quotes (e.g. `"{\"error\":...}"`).
  if (text.startsWith('"') && text.endsWith('"')) {
    try {
      final unwrapped = jsonDecode(text);
      if (unwrapped is String) {
        text = unwrapped.trim();
      }
    } catch (_) {
      // Keep original text if not a JSON-encoded string.
    }
  }

  if (!text.startsWith('{') || !text.endsWith('}')) return null;

  try {
    final decoded = jsonDecode(text);
    if (decoded is! Map) return null;
    final error = (decoded['error'] ?? '').toString().trim();
    if (error.isEmpty) return null;
    final desc = (decoded['error_description'] ?? decoded['message'] ?? decoded['reason'] ?? '').toString().trim();
    return OneIdCallbackJsonError(error: error, errorDescription: desc);
  } catch (_) {
    return null;
  }
}

/// Enables first-party and third-party cookies on [controller] BEFORE its first `loadRequest`.
///
/// On Android, `webview_flutter_android` defaults `setAcceptThirdPartyCookies` to `false`, which
/// causes Chromium WebView to drop/withhold cross-site OAuth transaction cookies during the
/// `zhiyu.ciqtek.com -> oneid.ciqtek.com -> login.dingtalk.com -> oneid.ciqtek.com/auth/dingtalk/callback`
/// flow (producing `{"error":"invalid_request","error_description":"认证事务 Cookie 为必填参数"}`).
Future<void> configureWebViewCookies(WebViewController controller) async {
  try {
    final platform = controller.platform;
    if (platform is AndroidWebViewController) {
      final cookieManager = AndroidWebViewCookieManager(
        const PlatformWebViewCookieManagerCreationParams(),
      );
      await cookieManager.setAcceptThirdPartyCookies(platform, true);
    }
  } catch (_) {
    // Platform WebView plugin may be absent in unit/widget tests.
  }
  if (!kIsWeb && (Platform.isAndroid || Platform.isIOS)) {
    try {
      await kWebViewCookieChannel.invokeMethod<bool>('enableWebViewCookies');
    } catch (_) {
      // Best-effort native CookieManager.setAcceptCookie(true).
    }
  }
}

/// Flushes WebView cookies to persistent storage / shared process store.
///
/// - Android: calls `CookieManager.getInstance().flush()` so newly-set OAuth transaction & SSO
///   cookies survive app-switching to DingTalk and immediate WebView teardown.
/// - iOS: issues a `WKWebsiteDataStore.default().httpCookieStore.getAllCookies` barrier so pending
///   `Set-Cookie` writes commit into the shared store before `_RealOneIdWebAuthHost` unmounts.
Future<void> flushWebViewCookies() async {
  if (kIsWeb || (!Platform.isAndroid && !Platform.isIOS)) return;
  try {
    await kWebViewCookieChannel.invokeMethod<bool>('flushWebViewCookies');
  } catch (_) {
    // Ignore when native channel is unavailable (tests / desktop).
  }
}
