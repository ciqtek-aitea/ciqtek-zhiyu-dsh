import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';
import 'package:webview_flutter/webview_flutter.dart';

import '../auth/oneid_auth.dart';
import '../l10n/app_localizations.dart';
import '../state/providers.dart';
import '../state/recruiting_state.dart';
import 'theme.dart';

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

/// Trusted external app URI schemes allowed ONLY for DingTalk OneID app-to-app SSO handoff.
const Set<String> kZhiyuExternalAuthSchemes = {
  'dingtalk',
  'dingtalkclient',
};

/// Returns true when [uri] is a DingTalk SSO app-handoff deep link (`dingtalk://` or `dingtalkclient://`).
bool isAllowedDingTalkAuthLaunchUri(Uri uri) {
  return kZhiyuExternalAuthSchemes.contains(uri.scheme.trim().toLowerCase());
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
    this.isVisible = true,
  });

  final Uri initialUri;
  final Uri configuredBase;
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
            final parsed = Uri.tryParse(url);
            if (parsed != null) widget.onUrlChanged(parsed);
          },
          onWebResourceError: (err) {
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
                unawaited(
                  launchUrl(uri, mode: LaunchMode.externalApplication).catchError((_) => false),
                );
              }
              return NavigationDecision.prevent;
            }
            if (uri == null || !isAllowedZhiyuNavigationUrl(uri, widget.configuredBase)) {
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
    unawaited(_controller.loadRequest(widget.initialUri));
  }

  @override
  void dispose() {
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
  int _progress = 0;
  String? _loadError;
  String? _activeBatchBanner;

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
    final shownUri = _currentUri ?? initialUri;
    final urlDisplay = '${shownUri.host}${shownUri.path}${shownUri.hasQuery ? '?${shownUri.query}' : ''}';
    final builder = ref.watch(zhiyuWebHostBuilderProvider);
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
          child: _loadError != null
              ? _ZhiyuLoadErrorView(
                  message: _loadError!,
                  onRetry: () {
                    setState(() => _loadError = null);
                    unawaited(_hostController?.reload());
                  },
                )
              : identical(builder, defaultZhiyuWebHostBuilder)
                  ? _RealZhiyuWebHost(
                      initialUri: initialUri,
                      configuredBase: configuredBase,
                      isVisible: widget.isVisible,
                      onControllerReady: (ctrl) {
                        _hostController = ctrl;
                        _activeZhiyuHostController = ctrl;
                      },
                      onUrlChanged: (url) {
                        if (!mounted) return;
                        setState(() => _currentUri = url);
                      },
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
                      initialUri: initialUri,
                      configuredBase: configuredBase,
                      onControllerReady: (ctrl) {
                        _hostController = ctrl;
                        _activeZhiyuHostController = ctrl;
                      },
                      onUrlChanged: (url) {
                        if (!mounted) return;
                        setState(() => _currentUri = url);
                      },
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
