import 'dart:async';
import 'dart:io' show Platform;

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/services.dart' show MethodChannel;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';
import 'package:webview_flutter/webview_flutter.dart';

import '../auth/oneid_auth.dart';
import '../l10n/app_localizations.dart';
import '../state/providers.dart';
import '../state/recruiting_state.dart';
import 'theme.dart';
import 'webview_sso_helper.dart';

/// Trusted authentication hosts allowed inside the embedded Zhiyu WebView.
const Set<String> kZhiyuAuthAllowedHosts = {
  'oneid.ciqtek.com',
  'login.dingtalk.com',
  'oapi.dingtalk.com',
  'open.dingtalk.com',
  'auth.dingtalk.com',
  'passport.dingtalk.com',
  'account.dingtalk.com',
};

/// Official DingTalk Android package name strictly whitelisted for `intent://` handoff.
const String kDingTalkAndroidPackage = 'com.alibaba.android.rimet';

/// Shared native channel (`MainActivity.kt`) providing Android-safe DingTalk URI launch.
const MethodChannel kDingTalkLauncherChannel = MethodChannel('dshbots/app_update');

/// Trusted external app URI schemes allowed ONLY for DingTalk OneID app-to-app SSO handoff.
const Set<String> kZhiyuExternalAuthSchemes = {
  'dingtalk',
  'dingtalkclient',
};

/// Typed extra key prefixes allowed in Android `#Intent;...;end` fragments (e.g. `S.browser_fallback_url`).
final RegExp _kSafeIntentExtraKeyPattern = RegExp(r'^[SBbcdfils]\.[A-Za-z0-9_.-]+$');

/// Validated DingTalk Android `intent://` handoff metadata.
class ParsedDingTalkIntentUri {
  const ParsedDingTalkIntentUri({
    required this.scheme,
    required this.packageName,
    required this.fallbackUri,
  });

  final String scheme;
  final String packageName;
  final Uri fallbackUri;
}

/// Strictly parses and validates an Android `intent://...#Intent;...;end` URI for DingTalk SSO handoff.
///
/// Only allows `intent://` URIs whose `#Intent;...;end` fragment:
/// - specifies `package=com.alibaba.android.rimet` (exact match, case-insensitive/trimmed, no duplicates)
/// - specifies `scheme=dingtalk` or `scheme=dingtalkclient` (or omits `scheme` with zero dangerous directives)
/// - contains no `component`, `SEL`, non-VIEW `action`, non-BROWSABLE/DEFAULT `category`, or unsafe directives.
///
/// Returns `null` for any other `intent://` URI or non-`intent` scheme.
ParsedDingTalkIntentUri? parseAllowedDingTalkIntentUri(Uri uri) {
  if (uri.scheme.trim().toLowerCase() != 'intent') return null;
  final fragment = uri.fragment.trim();
  if (!fragment.startsWith('Intent;') || !fragment.endsWith(';end')) return null;

  final body = fragment.substring('Intent;'.length, fragment.length - ';end'.length);
  if (body.isEmpty) return null;

  String? packageName;
  String? targetScheme;
  bool hasLaunchFlags = false;

  for (final rawSegment in body.split(';')) {
    final segment = rawSegment.trim();
    if (segment.isEmpty) return null;
    if (segment.toUpperCase() == 'SEL') return null;

    final eqIdx = segment.indexOf('=');
    if (eqIdx <= 0) return null;

    final key = segment.substring(0, eqIdx).trim();
    final value = segment.substring(eqIdx + 1).trim();
    if (key.isEmpty || key.contains('%')) return null;

    final lowerKey = key.toLowerCase();
    switch (lowerKey) {
      case 'package':
        if (packageName != null || value.isEmpty || value.contains('%')) return null;
        packageName = value.toLowerCase();
        break;
      case 'scheme':
        if (targetScheme != null || value.isEmpty || value.contains('%')) return null;
        targetScheme = value.toLowerCase();
        break;
      case 'action':
        if (value != 'android.intent.action.VIEW') return null;
        break;
      case 'category':
        if (value != 'android.intent.category.BROWSABLE' &&
            value != 'android.intent.category.DEFAULT') {
          return null;
        }
        break;
      case 'launchflags':
        // Permit only FLAG_ACTIVITY_NEW_TASK (0x10000000); reject any grant/redirection flags.
        final normalizedFlags = value.toLowerCase();
        if (normalizedFlags != '0x10000000' && normalizedFlags != '268435456') {
          return null;
        }
        hasLaunchFlags = true;
        break;
      default:
        // Explicitly reject component, type, clip, sourceBounds, etc.; permit only benign typed extras.
        if (!_kSafeIntentExtraKeyPattern.hasMatch(key)) return null;
        break;
    }
  }

  if (packageName != kDingTalkAndroidPackage) return null;
  if (targetScheme != null) {
    if (!kZhiyuExternalAuthSchemes.contains(targetScheme)) return null;
  } else if (hasLaunchFlags) {
    return null;
  }

  final resolvedScheme = targetScheme ?? 'dingtalkclient';
  final fallbackUri = uri.removeFragment().replace(scheme: resolvedScheme);
  return ParsedDingTalkIntentUri(
    scheme: resolvedScheme,
    packageName: kDingTalkAndroidPackage,
    fallbackUri: fallbackUri,
  );
}

/// Rewrites a validated DingTalk `intent://` URI to its canonical `dingtalk://` / `dingtalkclient://`
/// fallback URI (and passes already-allowed `dingtalk://` / `dingtalkclient://` URIs through unchanged).
///
/// Returns `null` for any disallowed or malformed URI.
Uri? rewriteDingTalkIntentToSchemeUri(Uri uri) {
  final scheme = uri.scheme.trim().toLowerCase();
  if (kZhiyuExternalAuthSchemes.contains(scheme)) return uri;
  return parseAllowedDingTalkIntentUri(uri)?.fallbackUri;
}

/// Returns true when [uri] is an allowed DingTalk SSO app-handoff deep link (`dingtalk://`,
/// `dingtalkclient://`, or a strictly validated `intent://` targeting `com.alibaba.android.rimet`).
bool isAllowedDingTalkAuthLaunchUri(Uri uri) {
  final scheme = uri.scheme.trim().toLowerCase();
  if (kZhiyuExternalAuthSchemes.contains(scheme)) return true;
  return parseAllowedDingTalkIntentUri(uri) != null;
}

/// Launches a strictly validated DingTalk SSO app-handoff URI.
///
/// On Android, prefers the native `dshbots/app_update` MethodChannel (`launchDingTalkUri`) so
/// `intent://` and package-scoped `dingtalk(client)://` intents open DingTalk reliably on Android 11+.
/// Falls back to `url_launcher` with the canonical `dingtalk(client)://` URI on non-Android platforms
/// or if the native launch returns `false`.
Future<bool> launchDingTalkAuthUri(
  Uri uri, {
  bool? isAndroidOverride,
  Future<bool> Function(String url)? nativeAndroidLauncher,
  Future<bool> Function(Uri normalizedUri)? externalUrlLauncher,
}) async {
  final normalizedUri = rewriteDingTalkIntentToSchemeUri(uri);
  if (normalizedUri == null) return false;

  final isAndroid = isAndroidOverride ?? (!kIsWeb && Platform.isAndroid);
  if (isAndroid) {
    Future<bool> invokeNative(String rawUrl) async {
      if (nativeAndroidLauncher != null) {
        return nativeAndroidLauncher(rawUrl);
      }
      final launched = await kDingTalkLauncherChannel.invokeMethod<bool>(
        'launchDingTalkUri',
        <String, Object?>{'url': rawUrl},
      );
      return launched == true;
    }

    try {
      if (await invokeNative(uri.toString())) return true;
    } catch (_) {
      // Fall back below if native channel is unavailable.
    }
    if (uri.scheme.trim().toLowerCase() == 'intent' && normalizedUri.toString() != uri.toString()) {
      try {
        if (await invokeNative(normalizedUri.toString())) return true;
      } catch (_) {
        // Fall back to url_launcher below.
      }
    }
  }

  try {
    if (externalUrlLauncher != null) {
      return await externalUrlLauncher(normalizedUri);
    }
    return await launchUrl(normalizedUri, mode: LaunchMode.externalApplication);
  } catch (_) {
    return false;
  }
}

/// Strict HTTPS domain whitelist for the embedded Zhiyu mobile workbench WebView.
///
/// Only permits `https` URLs whose exact host matches:
/// - [configuredBase.host] (the configured Zhiyu workbench host)
/// - `oneid.ciqtek.com`
/// - DingTalk OAuth login domains (`login.dingtalk.com`, `oapi.dingtalk.com`, `open.dingtalk.com`)
/// - any explicit [extraAllowedHosts]
bool isAllowedZhiyuNavigationUrl(
  Uri uri,
  Uri configuredBase, {
  Set<String> extraAllowedHosts = const {},
}) {
  if (uri.scheme.toLowerCase() != 'https') return false;
  final host = uri.host.trim().toLowerCase();
  if (host.isEmpty) return false;
  final configuredHost = configuredBase.host.trim().toLowerCase();
  if (configuredHost.isNotEmpty && host == configuredHost) return true;
  if (kZhiyuAuthAllowedHosts.contains(host)) return true;
  for (final extra in extraAllowedHosts) {
    if (extra.trim().toLowerCase() == host) return true;
  }
  return false;
}

/// Builds the Zhiyu mobile workbench URI, optionally targeting `?batch=<batchId>`.
Uri buildZhiyuTargetUri(Uri base, {String? batchId}) {
  final bid = (batchId ?? '').trim();
  if (bid.isEmpty) return base;
  final nextParams = Map<String, String>.from(base.queryParameters)..['batch'] = bid;
  return base.replace(queryParameters: nextParams);
}

/// Cooldown window between automatic Zhiyu one-time SSO recovery attempts to prevent redirect loops.
const Duration kZhiyuSsoRecoveryCooldown = Duration(seconds: 15);

/// Clock provider for Zhiyu SSO recovery cooldown (overridable in unit/widget tests).
final zhiyuClockProvider = Provider<DateTime Function()>((ref) => DateTime.now);

/// Extracts a safe relative `returnTo` path (e.g. `/m/` or `/m/?batch=ZY-1`) from a Zhiyu target URI.
String buildZhiyuReturnToPath(Uri targetUri) {
  final path = targetUri.path.isEmpty ? '/m/' : targetUri.path;
  final full = targetUri.hasQuery ? '$path?${targetUri.query}' : path;
  if (!full.startsWith('/') ||
      full.startsWith('//') ||
      full.startsWith(r'/\') ||
      full.length > 2048 ||
      RegExp(r'[\x00-\x1F\x7F]').hasMatch(full)) {
    return '/m/';
  }
  return full;
}

/// Returns true when the embedded Zhiyu WebView redirected to an OneID login entry URL
/// indicating that the Zhiyu web session is missing or naturally expired:
/// - `https://oneid.ciqtek.com/oauth2/authorize`
/// - `https://<configuredBase.host>/auth/oneid/start`
bool isZhiyuSessionExpiredAuthUri(Uri uri, Uri configuredBase) {
  if (uri.scheme.trim().toLowerCase() != 'https') return false;
  final host = uri.host.trim().toLowerCase();
  final path = uri.path.trim().toLowerCase();
  if (host == 'oneid.ciqtek.com' &&
      (path == '/oauth2/authorize' || path.startsWith('/oauth2/authorize/'))) {
    return true;
  }
  final configuredHost = configuredBase.host.trim().toLowerCase();
  if (configuredHost.isNotEmpty &&
      host == configuredHost &&
      (path == '/auth/oneid/start' || path.startsWith('/auth/oneid/start/'))) {
    return true;
  }
  return false;
}

/// Formats a URI for the top address pill without ever exposing one-time SSO `ticket`/`token`/`code` query params.
String formatZhiyuDisplayUrl(Uri uri) {
  if (!uri.hasQuery) return '${uri.host}${uri.path}';
  final hasSensitiveParam = uri.queryParameters.keys.any((k) {
    final lower = k.toLowerCase();
    return lower == 'ticket' || lower == 'token' || lower == 'code';
  });
  if (hasSensitiveParam) {
    return '${uri.host}${uri.path}';
  }
  return '${uri.host}${uri.path}?${uri.query}';
}

/// Controller interface for the embedded Zhiyu web surface (implemented by [WebViewZhiyuHostController]
/// in production and overridable in widget tests).
abstract class ZhiyuWebHostController {
  Future<void> loadUrl(Uri uri);
  Future<bool> canGoBack();
  Future<void> goBack();
  Future<void> reload();
  Future<void> clearSession();
}

typedef ZhiyuWebHostBuilder = Widget Function(
  BuildContext context, {
  required Uri initialUri,
  required Uri configuredBase,
  required void Function(ZhiyuWebHostController controller) onControllerReady,
  required void Function(Uri url) onUrlChanged,
  required void Function(int progress) onProgressChanged,
  required void Function(Uri blockedUri) onBlockedNavigation,
  required void Function(String description) onLoadError,
});

/// Default production WebView host powered by `webview_flutter`.
Widget defaultZhiyuWebHostBuilder(
  BuildContext context, {
  required Uri initialUri,
  required Uri configuredBase,
  required void Function(ZhiyuWebHostController controller) onControllerReady,
  required void Function(Uri url) onUrlChanged,
  required void Function(int progress) onProgressChanged,
  required void Function(Uri blockedUri) onBlockedNavigation,
  required void Function(String description) onLoadError,
}) {
  return _RealZhiyuWebHost(
    initialUri: initialUri,
    configuredBase: configuredBase,
    onControllerReady: onControllerReady,
    onUrlChanged: onUrlChanged,
    onProgressChanged: onProgressChanged,
    onBlockedNavigation: onBlockedNavigation,
    onLoadError: onLoadError,
  );
}

/// Overridable in tests to inject a deterministic fake WebView host.
final zhiyuWebHostBuilderProvider = Provider<ZhiyuWebHostBuilder>((ref) => defaultZhiyuWebHostBuilder);

/// Active controller reference so global/local OneID logout can also clear WebView storage immediately.
ZhiyuWebHostController? _activeZhiyuHostController;

/// Clears embedded Zhiyu WebView cookies and local storage (invoked on OneID sign-out).
Future<void> clearZhiyuWebViewSession() async {
  try {
    await _activeZhiyuHostController?.clearSession();
  } catch (_) {}
  try {
    await WebViewCookieManager().clearCookies();
  } catch (_) {
    // Platform plugin unavailable in unit tests.
  }
}

class _WebViewZhiyuHostController implements ZhiyuWebHostController {
  _WebViewZhiyuHostController(this._controller);
  final WebViewController _controller;

  @override
  Future<void> loadUrl(Uri uri) => _controller.loadRequest(uri);

  @override
  Future<bool> canGoBack() => _controller.canGoBack();

  @override
  Future<void> goBack() => _controller.goBack();

  @override
  Future<void> reload() => _controller.reload();

  @override
  Future<void> clearSession() async {
    try {
      await _controller.clearLocalStorage();
    } catch (_) {}
    try {
      await _controller.clearCache();
    } catch (_) {}
    try {
      await WebViewCookieManager().clearCookies();
    } catch (_) {}
  }
}

class _RealZhiyuWebHost extends StatefulWidget {
  const _RealZhiyuWebHost({
    required this.initialUri,
    required this.configuredBase,
    required this.onControllerReady,
    required this.onUrlChanged,
    required this.onProgressChanged,
    required this.onBlockedNavigation,
    required this.onLoadError,
    this.fallbackUri,
    this.extraAllowedHosts = const {},
    this.isVisible = true,
  });

  final Uri initialUri;
  final Uri? fallbackUri;
  final Uri configuredBase;
  final Set<String> extraAllowedHosts;
  final bool isVisible;
  final void Function(ZhiyuWebHostController controller) onControllerReady;
  final void Function(Uri url) onUrlChanged;
  final void Function(int progress) onProgressChanged;
  final void Function(Uri blockedUri) onBlockedNavigation;
  final void Function(String description) onLoadError;

  @override
  State<_RealZhiyuWebHost> createState() => _RealZhiyuWebHostState();
}

class _RealZhiyuWebHostState extends State<_RealZhiyuWebHost> {
  late final WebViewController _controller;
  late final _WebViewZhiyuHostController _adapter;
  String? _lastDingTalkLaunchUrl;
  DateTime? _lastDingTalkLaunchAt;
  int _callbackRecoveryCount = 0;

  void _launchDingTalkOnce(Uri uri) {
    final raw = uri.toString();
    final now = DateTime.now();
    if (_lastDingTalkLaunchUrl == raw &&
        _lastDingTalkLaunchAt != null &&
        now.difference(_lastDingTalkLaunchAt!) < const Duration(milliseconds: 800)) {
      return;
    }
    _lastDingTalkLaunchUrl = raw;
    _lastDingTalkLaunchAt = now;
    unawaited(_flushAndLaunchDingTalk(uri));
  }

  Future<void> _flushAndLaunchDingTalk(Uri uri) async {
    await flushWebViewCookies();
    await launchDingTalkAuthUri(uri);
  }

  Future<void> _initAndLoad() async {
    await configureWebViewCookies(_controller);
    if (!mounted) return;
    await _controller.loadRequest(widget.initialUri);
  }

  Future<void> _inspectCallbackPage(Uri uri) async {
    if (!mounted) return;
    try {
      final raw = await _controller.runJavaScriptReturningResult(
        'document.body ? document.body.innerText : ""',
      );
      if (!mounted) return;
      final parsedErr = parseOneIdCallbackJsonError(raw);
      if (parsedErr == null) return;
      if (parsedErr.isRecoverableTransactionError && _callbackRecoveryCount < 1) {
        _callbackRecoveryCount++;
        await configureWebViewCookies(_controller);
        await flushWebViewCookies();
        if (!mounted) return;
        await _controller.loadRequest(widget.fallbackUri ?? widget.initialUri);
        return;
      }
      widget.onLoadError(parsedErr.displayMessage);
    } catch (_) {
      // Ignore JS inspection errors during transient navigations.
    }
  }

  @override
  void initState() {
    super.initState();
    _controller = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..setNavigationDelegate(
        NavigationDelegate(
          onProgress: (p) => widget.onProgressChanged(p),
          onPageStarted: (url) {
            final parsed = Uri.tryParse(url);
            if (parsed != null) widget.onUrlChanged(parsed);
          },
          onPageFinished: (url) {
            widget.onProgressChanged(100);
            unawaited(flushWebViewCookies());
            final parsed = Uri.tryParse(url);
            if (parsed != null) {
              widget.onUrlChanged(parsed);
              if (parsed.host.trim().toLowerCase() == widget.configuredBase.host.trim().toLowerCase()) {
                _callbackRecoveryCount = 0;
              } else if (isOneIdAuthCallbackUri(parsed)) {
                unawaited(_inspectCallbackPage(parsed));
              }
            }
          },
          onWebResourceError: (err) {
            final rawUrl = (err.url ?? '').trim();
            final failingUrl = rawUrl.toLowerCase();
            if (failingUrl.startsWith('dingtalk:') ||
                failingUrl.startsWith('dingtalkclient:') ||
                failingUrl.startsWith('intent:')) {
              final uri = Uri.tryParse(rawUrl);
              if (widget.isVisible && uri != null && isAllowedDingTalkAuthLaunchUri(uri)) {
                _launchDingTalkOnce(uri);
              }
              return;
            }
            if (err.isForMainFrame ?? true) {
              widget.onLoadError(err.description);
            }
          },
          onNavigationRequest: (req) {
            final uri = Uri.tryParse(req.url);
            if (uri != null && isAllowedDingTalkAuthLaunchUri(uri)) {
              // Hand off DingTalk OAuth app-login deep link externally ONLY when the Zhiyu
              // WebView is actively visible; prevents background WebViews from hijacking foreground UX.
              if (widget.isVisible) {
                _launchDingTalkOnce(uri);
              }
              return NavigationDecision.prevent;
            }
            if (!req.isMainFrame && req.url.trim().toLowerCase() == 'about:blank') {
              return NavigationDecision.navigate;
            }
            if (uri == null ||
                !isAllowedZhiyuNavigationUrl(
                  uri,
                  widget.configuredBase,
                  extraAllowedHosts: widget.extraAllowedHosts,
                )) {
              if (uri != null) widget.onBlockedNavigation(uri);
              return NavigationDecision.prevent;
            }
            return NavigationDecision.navigate;
          },
        ),
      );
    _adapter = _WebViewZhiyuHostController(_controller);
    _activeZhiyuHostController = _adapter;
    widget.onControllerReady(_adapter);
    unawaited(_initAndLoad());
  }

  @override
  void dispose() {
    unawaited(flushWebViewCookies());
    if (identical(_activeZhiyuHostController, _adapter)) {
      _activeZhiyuHostController = null;
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return WebViewWidget(controller: _controller);
  }
}

/// Screen 2: Embedded Zhiyu Mobile Workbench (24x7 direct HTTPS access, completely independent of HR desktop connection).
class ZhiyuEmbedView extends ConsumerStatefulWidget {
  const ZhiyuEmbedView({super.key, this.isVisible = true});

  final bool isVisible;

  @override
  ConsumerState<ZhiyuEmbedView> createState() => _ZhiyuEmbedViewState();
}

class _ZhiyuEmbedViewState extends ConsumerState<ZhiyuEmbedView> {
  ZhiyuWebHostController? _hostController;
  Uri? _currentUri;
  Uri? _resolvedInitialUri;
  Uri? _fallbackHomeUri;
  Set<String> _extraAllowedHosts = const {};
  int _progress = 0;
  String? _loadError;
  String? _activeBatchBanner;
  bool _sawAuthHost = false;
  bool _resolvingInitialSso = false;
  bool _ssoExchangeInFlight = false;
  bool _usedMobileSso = false;
  DateTime? _lastSsoAttemptAt;

  @override
  void initState() {
    super.initState();
    final rawUrl = ref.read(zhiyuWebUrlProvider);
    final configuredBase = Uri.tryParse(rawUrl);
    if (rawUrl.isEmpty || configuredBase == null || configuredBase.host.isEmpty) {
      return;
    }
    final initialBatch = ref.read(zhiyuTargetBatchProvider);
    if (initialBatch != null && initialBatch.isNotEmpty) {
      _activeBatchBanner = initialBatch;
    }
    final targetUri = buildZhiyuTargetUri(configuredBase, batchId: initialBatch);
    _fallbackHomeUri = targetUri;

    final oneIdAuth = ref.read(oneIdAuthProvider);
    if (oneIdAuth.status == OneIdAuthStatus.authenticated) {
      _resolvingInitialSso = true;
      unawaited(_resolveInitialSsoUri(targetUri, configuredBase));
    } else {
      _resolvedInitialUri = targetUri;
    }
  }

  Future<void> _resolveInitialSsoUri(Uri targetUri, Uri configuredBase) async {
    final now = ref.read(zhiyuClockProvider)();
    _lastSsoAttemptAt = now;
    _ssoExchangeInFlight = true;
    Uri? ssoUri;
    try {
      final returnTo = buildZhiyuReturnToPath(targetUri);
      ssoUri = await ref.read(oneIdAuthProvider.notifier).requestZhiyuSsoUrl(returnTo: returnTo);
    } catch (_) {
      ssoUri = null;
    } finally {
      _ssoExchangeInFlight = false;
    }
    if (!mounted) return;
    final useSso = ssoUri != null && ssoUri.scheme.toLowerCase() == 'https' && ssoUri.host.isNotEmpty;
    setState(() {
      _resolvingInitialSso = false;
      if (useSso) {
        _usedMobileSso = true;
        _resolvedInitialUri = ssoUri;
        final ssoHost = ssoUri!.host.trim().toLowerCase();
        if (ssoHost != configuredBase.host.trim().toLowerCase()) {
          _extraAllowedHosts = {..._extraAllowedHosts, ssoHost};
        }
      } else {
        _resolvedInitialUri = targetUri;
      }
    });
  }

  String _resolveRecoveryReturnTo(Uri triggerUri, Uri defaultTargetUri) {
    final fromQuery =
        (triggerUri.queryParameters['return_to'] ?? triggerUri.queryParameters['returnTo'] ?? '').trim();
    if (fromQuery.startsWith('/') &&
        !fromQuery.startsWith('//') &&
        !fromQuery.startsWith(r'/\') &&
        fromQuery.length <= 2048 &&
        !RegExp(r'[\x00-\x1F\x7F]').hasMatch(fromQuery)) {
      return fromQuery;
    }
    return buildZhiyuReturnToPath(defaultTargetUri);
  }

  Future<void> _maybeRecoverExpiredSession(
    Uri triggerUri,
    Uri configuredBase,
    Uri defaultTargetUri,
  ) async {
    if (_ssoExchangeInFlight || !mounted) return;
    if (ref.read(oneIdAuthProvider).status != OneIdAuthStatus.authenticated) return;

    final now = ref.read(zhiyuClockProvider)();
    if (_lastSsoAttemptAt != null && now.difference(_lastSsoAttemptAt!) < kZhiyuSsoRecoveryCooldown) {
      return;
    }

    _lastSsoAttemptAt = now;
    _ssoExchangeInFlight = true;
    Uri? ssoUri;
    try {
      final returnTo = _resolveRecoveryReturnTo(triggerUri, defaultTargetUri);
      ssoUri = await ref.read(oneIdAuthProvider.notifier).requestZhiyuSsoUrl(returnTo: returnTo);
    } catch (_) {
      ssoUri = null;
    } finally {
      _ssoExchangeInFlight = false;
    }
    if (!mounted || ssoUri == null) return;
    if (ssoUri.scheme.toLowerCase() != 'https' || ssoUri.host.isEmpty) return;

    final ssoHost = ssoUri.host.trim().toLowerCase();
    if (ssoHost != configuredBase.host.trim().toLowerCase() && !_extraAllowedHosts.contains(ssoHost)) {
      setState(() {
        _extraAllowedHosts = {..._extraAllowedHosts, ssoHost};
      });
    }
    _usedMobileSso = true;
    await _hostController?.loadUrl(ssoUri);
  }

  void _handleUrlChanged(Uri url, Uri configuredBase, Uri defaultTargetUri) {
    if (!mounted) return;
    final hostLower = url.host.trim().toLowerCase();
    final configuredHost = configuredBase.host.trim().toLowerCase();
    final pathLower = url.path.trim().toLowerCase();

    if (isZhiyuSessionExpiredAuthUri(url, configuredBase)) {
      unawaited(_maybeRecoverExpiredSession(url, configuredBase, defaultTargetUri));
    }

    if (kZhiyuAuthAllowedHosts.contains(hostLower)) {
      _sawAuthHost = true;
    } else if ((_sawAuthHost || _usedMobileSso) &&
        hostLower == configuredHost &&
        !pathLower.startsWith('/auth/')) {
      _sawAuthHost = false;
      _usedMobileSso = false;
      if (ref.read(oneIdAuthProvider).status == OneIdAuthStatus.authenticated &&
          !ref.read(oneIdAuthProvider).webViewSsoSeeded) {
        unawaited(ref.read(oneIdAuthProvider.notifier).markWebViewSsoSeeded());
      }
    }
    setState(() => _currentUri = url);
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final rawUrl = ref.watch(zhiyuWebUrlProvider);
    final configuredBase = Uri.tryParse(rawUrl);
    final conn = ref.watch(connectionProvider);
    final desktopOffline = conn.hasError && !conn.isLoading;

    // React to deep-link batch navigation emitted after a successful Push-to-Zhiyu.
    ref.listen<String?>(zhiyuTargetBatchProvider, (prev, next) {
      if (next == null || next.isEmpty || configuredBase == null) return;
      final target = buildZhiyuTargetUri(configuredBase, batchId: next);
      setState(() {
        _activeBatchBanner = next;
        _currentUri = target;
        _loadError = null;
      });
      unawaited(_hostController?.loadUrl(target));
    });

    // Wire logout cleanup hook cleanly if not already overridden by tests.
    ref.listen<OneIdAuthState>(oneIdAuthProvider, (prev, next) {
      if (prev?.status == OneIdAuthStatus.authenticated && next.status != OneIdAuthStatus.authenticated) {
        unawaited(clearZhiyuWebViewSession());
      }
    });

    if (rawUrl.isEmpty || configuredBase == null || configuredBase.host.isEmpty) {
      return _ZhiyuUnconfiguredView(l: l);
    }

    final initialBatch = ref.read(zhiyuTargetBatchProvider);
    final initialUri = buildZhiyuTargetUri(configuredBase, batchId: initialBatch);
    if (initialBatch != null && initialBatch.isNotEmpty && _activeBatchBanner == null) {
      _activeBatchBanner = initialBatch;
    }
    final fallbackHomeUri = _fallbackHomeUri ?? initialUri;
    final effectiveInitialUri = _resolvedInitialUri ?? initialUri;
    final shownUri = _currentUri ?? fallbackHomeUri;
    final urlDisplay = formatZhiyuDisplayUrl(shownUri);
    final builder = ref.watch(zhiyuWebHostBuilderProvider);
    final oneIdAuth = ref.watch(oneIdAuthProvider);
    final onAuthHost = kZhiyuAuthAllowedHosts.contains(shownUri.host.trim().toLowerCase());
    final showFirstWebViewSsoTip = onAuthHost &&
        oneIdAuth.status == OneIdAuthStatus.authenticated &&
        !oneIdAuth.webViewSsoSeeded;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final successColor = isDark ? const Color(0xFF34D399) : const Color(0xFF1F9D55);
    final successBg = isDark ? const Color(0x2434D399) : const Color(0xFFE7F7EE);
    final successFg = isDark ? const Color(0xFF6EE7B7) : const Color(0xFF15733D);

    return Column(
      children: [
        // 38px light container bar: Back / Reload / Home / Whitelist Lock Pill
        Container(
          height: 38,
          padding: const EdgeInsets.symmetric(horizontal: 10),
          decoration: BoxDecoration(
            color: cs.surfaceContainerLowest,
            border: Border(
              top: BorderSide(color: cs.outlineVariant, width: 0.5),
              bottom: BorderSide(color: cs.outlineVariant, width: 0.5),
            ),
          ),
          child: Row(
            children: [
              _MiniBarButton(
                icon: Icons.chevron_left_rounded,
                tooltip: l.zhiyuNavBack,
                onTap: () async {
                  final ctrl = _hostController;
                  if (ctrl != null && await ctrl.canGoBack()) {
                    await ctrl.goBack();
                  } else if (_activeBatchBanner != null) {
                    ref.read(zhiyuTargetBatchProvider.notifier).clear();
                    setState(() {
                      _activeBatchBanner = null;
                      _currentUri = configuredBase;
                    });
                    await ctrl?.loadUrl(configuredBase);
                  }
                },
              ),
              _MiniBarButton(
                icon: Icons.refresh_rounded,
                tooltip: l.zhiyuNavReload,
                onTap: () {
                  setState(() => _loadError = null);
                  unawaited(_hostController?.reload());
                },
              ),
              _MiniBarButton(
                icon: Icons.home_outlined,
                tooltip: l.zhiyuNavHome,
                onTap: () {
                  ref.read(zhiyuTargetBatchProvider.notifier).clear();
                  setState(() {
                    _activeBatchBanner = null;
                    _loadError = null;
                    _currentUri = configuredBase;
                  });
                  unawaited(_hostController?.loadUrl(configuredBase));
                },
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Container(
                  height: 26,
                  padding: const EdgeInsets.symmetric(horizontal: 9),
                  decoration: BoxDecoration(
                    color: cs.surfaceContainer,
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: Row(
                    children: [
                      Icon(Icons.lock_rounded, size: 12, color: successColor),
                      const SizedBox(width: 5),
                      Expanded(
                        child: Text(
                          urlDisplay,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 11.5,
                            color: cs.onSurfaceVariant,
                            fontFeatures: const [FontFeature.tabularFigures()],
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ],
          ),
        ),
        if (_progress > 0 && _progress < 100)
          LinearProgressIndicator(value: _progress / 100.0, minHeight: 2),
        if (_activeBatchBanner != null)
          Container(
            width: double.infinity,
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
            color: successBg,
            child: Row(
              children: [
                Icon(Icons.check_circle_outline_rounded, size: 16, color: successFg),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    l.zhiyuDeepLinkBanner(_activeBatchBanner!),
                    style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: successFg),
                  ),
                ),
                InkWell(
                  onTap: () {
                    ref.read(zhiyuTargetBatchProvider.notifier).clear();
                    setState(() => _activeBatchBanner = null);
                  },
                  child: Icon(Icons.close_rounded, size: 16, color: successFg),
                ),
              ],
            ),
          ),
        if (showFirstWebViewSsoTip)
          Container(
            key: const Key('zhiyu_webview_sso_tip_banner'),
            width: double.infinity,
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 7),
            color: cs.primaryContainer.withValues(alpha: 0.7),
            child: Row(
              children: [
                Icon(Icons.info_outline_rounded, size: 15, color: cs.onPrimaryContainer),
                const SizedBox(width: 7),
                Expanded(
                  child: Text(
                    '升级或系统浏览器登录后需在此完成一次知遇会话确认，后续将自动免登。',
                    style: TextStyle(fontSize: 11.5, color: cs.onPrimaryContainer),
                  ),
                ),
              ],
            ),
          ),
        if (desktopOffline)
          Container(
            width: double.infinity,
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 6),
            color: successBg.withValues(alpha: 0.75),
            child: Text(
              l.zhiyuDesktopOfflineNotice,
              style: TextStyle(fontSize: 11.5, color: successFg),
            ),
          ),
        Expanded(
          child: Stack(
            fit: StackFit.expand,
            children: [
              if (_resolvingInitialSso)
                const Center(
                  key: Key('zhiyu_sso_loading'),
                  child: CircularProgressIndicator(),
                )
              else
                identical(builder, defaultZhiyuWebHostBuilder)
                    ? _RealZhiyuWebHost(
                        initialUri: effectiveInitialUri,
                        fallbackUri: fallbackHomeUri,
                        configuredBase: configuredBase,
                        extraAllowedHosts: _extraAllowedHosts,
                        isVisible: widget.isVisible,
                        onControllerReady: (ctrl) {
                          _hostController = ctrl;
                          _activeZhiyuHostController = ctrl;
                        },
                        onUrlChanged: (url) => _handleUrlChanged(url, configuredBase, fallbackHomeUri),
                        onProgressChanged: (p) {
                          if (!mounted) return;
                          setState(() => _progress = p);
                        },
                        onBlockedNavigation: (blockedUri) {
                          if (!mounted) return;
                          ScaffoldMessenger.of(context)
                            ..hideCurrentSnackBar()
                            ..showSnackBar(
                              SnackBar(
                                content: Text(
                                  l.zhiyuBlockedExternal(blockedUri.host.isEmpty ? blockedUri.scheme : blockedUri.host),
                                ),
                              ),
                            );
                        },
                        onLoadError: (desc) {
                          if (!mounted) return;
                          setState(() => _loadError = desc);
                        },
                      )
                    : builder(
                        context,
                        initialUri: effectiveInitialUri,
                        configuredBase: configuredBase,
                        onControllerReady: (ctrl) {
                          _hostController = ctrl;
                          _activeZhiyuHostController = ctrl;
                        },
                        onUrlChanged: (url) => _handleUrlChanged(url, configuredBase, fallbackHomeUri),
                        onProgressChanged: (p) {
                          if (!mounted) return;
                          setState(() => _progress = p);
                        },
                        onBlockedNavigation: (blockedUri) {
                          if (!mounted) return;
                          ScaffoldMessenger.of(context)
                            ..hideCurrentSnackBar()
                            ..showSnackBar(
                              SnackBar(
                                content: Text(
                                  l.zhiyuBlockedExternal(blockedUri.host.isEmpty ? blockedUri.scheme : blockedUri.host),
                                ),
                              ),
                            );
                        },
                        onLoadError: (desc) {
                          if (!mounted) return;
                          setState(() => _loadError = desc);
                        },
                      ),
              if (_loadError != null)
                ColoredBox(
                  color: cs.surface,
                  child: _ZhiyuLoadErrorView(
                    message: _loadError!,
                    onRetry: () {
                      final restartFromHome = _currentUri == null ||
                          isOneIdAuthCallbackUri(_currentUri!) ||
                          _currentUri!.path.trim().toLowerCase().contains('/auth/oneid/mobile-sso');
                      setState(() {
                        _loadError = null;
                        if (restartFromHome) _currentUri = fallbackHomeUri;
                      });
                      if (restartFromHome) {
                        unawaited(_hostController?.loadUrl(fallbackHomeUri));
                      } else {
                        unawaited(_hostController?.reload());
                      }
                    },
                  ),
                ),
            ],
          ),
        ),
      ],
    );
  }
}

class _MiniBarButton extends StatelessWidget {
  const _MiniBarButton({required this.icon, required this.tooltip, required this.onTap});

  final IconData icon;
  final String tooltip;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Tooltip(
      message: tooltip,
      child: InkWell(
        borderRadius: BorderRadius.circular(8),
        onTap: onTap,
        child: SizedBox(
          width: 30,
          height: 30,
          child: Icon(icon, size: 18, color: cs.onSurfaceVariant),
        ),
      ),
    );
  }
}

class _ZhiyuUnconfiguredView extends StatelessWidget {
  const _ZhiyuUnconfiguredView({required this.l});
  final AppLocalizations l;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(20),
        child: Card(
          child: Padding(
            padding: const EdgeInsets.all(24),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Container(
                  width: 48,
                  height: 48,
                  decoration: BoxDecoration(
                    color: cs.primaryContainer,
                    borderRadius: BorderRadius.circular(kRadius),
                  ),
                  child: Icon(Icons.public_off_rounded, color: cs.primary, size: 24),
                ),
                const SizedBox(height: 12),
                Text(l.zhiyuNotConfiguredTitle, style: tt.titleMedium, textAlign: TextAlign.center),
                const SizedBox(height: 8),
                Text(
                  l.zhiyuNotConfiguredBody,
                  style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant),
                  textAlign: TextAlign.center,
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _ZhiyuLoadErrorView extends StatelessWidget {
  const _ZhiyuLoadErrorView({required this.message, required this.onRetry});

  final String message;
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(20),
        child: Card(
          child: Padding(
            padding: const EdgeInsets.all(22),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(Icons.wifi_off_rounded, size: 36, color: cs.error),
                const SizedBox(height: 12),
                Text(l.zhiyuLoadFailedTitle, style: tt.titleMedium, textAlign: TextAlign.center),
                const SizedBox(height: 6),
                Text(
                  message,
                  style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant),
                  textAlign: TextAlign.center,
                ),
                const SizedBox(height: 14),
                FilledButton(onPressed: onRetry, child: Text(l.retry)),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
