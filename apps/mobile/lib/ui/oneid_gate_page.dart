import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';
import 'package:webview_flutter/webview_flutter.dart';

import '../auth/oneid_auth.dart';
import 'theme.dart';
import 'webview_sso_helper.dart';
import 'zhiyu_embed_view.dart';

/// Returns true when [uri] is the mobile OneID callback deep link (`dshbots://oneid?...`).
bool isOneIdCallbackUri(Uri uri) {
  return uri.scheme.trim().toLowerCase() == 'dshbots' && uri.host.trim().toLowerCase() == 'oneid';
}

/// Strict domain whitelist for the embedded OneID authentication WebView.
///
/// Permits HTTPS navigation only to:
/// - `AUTH_BASE_URL.host` (the relay gateway BFF handling `/auth/oneid/callback`)
/// - [initialUri.host] (the IdP authorize host returned by the gateway)
/// - [kZhiyuAuthAllowedHosts] (`oneid.ciqtek.com` and DingTalk OAuth domains)
bool isAllowedOneIdAuthWebUrl(
  Uri uri, {
  String authBaseUrl = '',
  Uri? initialUri,
}) {
  final scheme = uri.scheme.trim().toLowerCase();
  final host = uri.host.trim().toLowerCase();
  if (host.isEmpty) return false;
  final baseUri = Uri.tryParse(authBaseUrl.trim());
  final baseHost = baseUri?.host.trim().toLowerCase() ?? '';
  if (scheme == 'http') {
    return baseUri != null && baseUri.scheme.toLowerCase() == 'http' && baseHost.isNotEmpty && host == baseHost;
  }
  if (scheme != 'https') return false;
  if (baseHost.isNotEmpty && host == baseHost) return true;
  final initHost = initialUri?.host.trim().toLowerCase() ?? '';
  if (initHost.isNotEmpty && host == initHost) return true;
  if (kZhiyuAuthAllowedHosts.contains(host)) return true;
  return false;
}

/// Controller interface for the in-app OneID auth WebView (overridable in widget tests).
abstract class OneIdWebAuthController {
  Future<void> reload();
  Future<void> loadUrl(Uri uri);
}

typedef OneIdWebAuthBuilder = Widget Function(
  BuildContext context, {
  required Uri initialUri,
  required String authBaseUrl,
  required bool isSilent,
  required void Function(OneIdWebAuthController controller) onControllerReady,
  required void Function(Uri callbackUri) onCallbackUri,
  required void Function(int progress) onProgressChanged,
  required void Function(String description) onLoadError,
});

Widget defaultOneIdWebAuthBuilder(
  BuildContext context, {
  required Uri initialUri,
  required String authBaseUrl,
  required bool isSilent,
  required void Function(OneIdWebAuthController controller) onControllerReady,
  required void Function(Uri callbackUri) onCallbackUri,
  required void Function(int progress) onProgressChanged,
  required void Function(String description) onLoadError,
}) {
  return _RealOneIdWebAuthHost(
    key: ValueKey('${isSilent ? 'silent' : 'interactive'}:${initialUri.toString()}'),
    initialUri: initialUri,
    authBaseUrl: authBaseUrl,
    isSilent: isSilent,
    onControllerReady: onControllerReady,
    onCallbackUri: onCallbackUri,
    onProgressChanged: onProgressChanged,
    onLoadError: onLoadError,
  );
}

/// Overridable in tests to inject a deterministic fake OneID WebView host.
final oneIdWebAuthBuilderProvider = Provider<OneIdWebAuthBuilder>((ref) => defaultOneIdWebAuthBuilder);

class _WebViewOneIdAuthController implements OneIdWebAuthController {
  _WebViewOneIdAuthController(this._controller);
  final WebViewController _controller;

  @override
  Future<void> reload() => _controller.reload();

  @override
  Future<void> loadUrl(Uri uri) => _controller.loadRequest(uri);
}

class _RealOneIdWebAuthHost extends StatefulWidget {
  const _RealOneIdWebAuthHost({
    super.key,
    required this.initialUri,
    required this.authBaseUrl,
    required this.isSilent,
    required this.onControllerReady,
    required this.onCallbackUri,
    required this.onProgressChanged,
    required this.onLoadError,
  });

  final Uri initialUri;
  final String authBaseUrl;
  final bool isSilent;
  final void Function(OneIdWebAuthController controller) onControllerReady;
  final void Function(Uri callbackUri) onCallbackUri;
  final void Function(int progress) onProgressChanged;
  final void Function(String description) onLoadError;

  @override
  State<_RealOneIdWebAuthHost> createState() => _RealOneIdWebAuthHostState();
}

class _RealOneIdWebAuthHostState extends State<_RealOneIdWebAuthHost> {
  late final WebViewController _controller;
  String? _lastDingTalkLaunchUrl;
  DateTime? _lastDingTalkLaunchAt;
  int _callbackRecoveryCount = 0;
  bool _callbackDelivered = false;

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
      if (widget.isSilent) {
        widget.onLoadError('login_required');
        return;
      }
      if (parsedErr.isRecoverableTransactionError && _callbackRecoveryCount < 1) {
        _callbackRecoveryCount++;
        await configureWebViewCookies(_controller);
        await flushWebViewCookies();
        if (!mounted) return;
        await _controller.loadRequest(widget.initialUri);
        return;
      }
      widget.onLoadError(parsedErr.displayMessage);
    } catch (_) {
      // Ignore JS inspection errors on transient redirects.
    }
  }

  Future<void> _flushAndDeliverCallback(Uri uri) async {
    if (_callbackDelivered) return;
    _callbackDelivered = true;
    await flushWebViewCookies();
    if (!mounted) return;
    widget.onCallbackUri(uri);
  }

  @override
  void initState() {
    super.initState();
    // Uses the default shared WebView cookie jar (`WKWebsiteDataStore.default()` on iOS,
    // `CookieManager.getInstance()` on Android with 3rd-party cookies + flush enabled) so
    // `oneid.ciqtek.com` SSO cookies persist directly into `ZhiyuEmbedView` for 0-prompt sign-in.
    _controller = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..setNavigationDelegate(
        NavigationDelegate(
          onProgress: (p) => widget.onProgressChanged(p),
          onPageFinished: (url) {
            widget.onProgressChanged(100);
            unawaited(flushWebViewCookies());
            final parsed = Uri.tryParse(url);
            if (parsed != null && isOneIdAuthCallbackUri(parsed, authHost: widget.initialUri.host)) {
              unawaited(_inspectCallbackPage(parsed));
            }
          },
          onWebResourceError: (err) {
            final rawUrl = (err.url ?? '').trim();
            final failingUrl = rawUrl.toLowerCase();
            if (failingUrl.startsWith('dshbots:')) {
              return;
            }
            if (failingUrl.startsWith('dingtalk:') ||
                failingUrl.startsWith('dingtalkclient:') ||
                failingUrl.startsWith('intent:')) {
              final uri = Uri.tryParse(rawUrl);
              if (uri != null && isAllowedDingTalkAuthLaunchUri(uri)) {
                if (widget.isSilent) {
                  widget.onLoadError('login_required');
                } else {
                  _launchDingTalkOnce(uri);
                }
              }
              return;
            }
            if (err.isForMainFrame ?? true) {
              widget.onLoadError(err.description);
            }
          },
          onNavigationRequest: (req) {
            final uri = Uri.tryParse(req.url);
            if (uri == null) return NavigationDecision.prevent;
            if (isOneIdCallbackUri(uri)) {
              unawaited(_flushAndDeliverCallback(uri));
              return NavigationDecision.prevent;
            }
            if (isAllowedDingTalkAuthLaunchUri(uri)) {
              if (widget.isSilent) {
                widget.onLoadError('login_required');
              } else {
                _launchDingTalkOnce(uri);
              }
              return NavigationDecision.prevent;
            }
            if (!req.isMainFrame && req.url.trim().toLowerCase() == 'about:blank') {
              return NavigationDecision.navigate;
            }
            if (!isAllowedOneIdAuthWebUrl(uri, authBaseUrl: widget.authBaseUrl, initialUri: widget.initialUri)) {
              if (widget.isSilent && req.isMainFrame) {
                widget.onLoadError('blocked_host');
              }
              return NavigationDecision.prevent;
            }
            return NavigationDecision.navigate;
          },
        ),
      );
    widget.onControllerReady(_WebViewOneIdAuthController(_controller));
    unawaited(_initAndLoad());
  }

  @override
  void dispose() {
    unawaited(flushWebViewCookies());
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return WebViewWidget(controller: _controller);
  }
}

/// Top-level authentication gate: blocks access to [child] until CIQTEK OneID login succeeds.
/// Passes straight through when `AUTH_BASE_URL` is unset (`OneIdAuthStatus.disabled`).
class OneIdAuthGate extends ConsumerStatefulWidget {
  const OneIdAuthGate({super.key, required this.child});

  final Widget child;

  @override
  ConsumerState<OneIdAuthGate> createState() => _OneIdAuthGateState();
}

class _OneIdAuthGateState extends ConsumerState<OneIdAuthGate> {
  late final AppLifecycleListener _lifecycle;

  @override
  void initState() {
    super.initState();
    _lifecycle = AppLifecycleListener(
      onResume: () => ref.read(oneIdAuthProvider.notifier).onAppResumed(),
    );
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final auth = ref.watch(oneIdAuthProvider);
    if (auth.isGateOpen) return widget.child;
    return OneIdLoginPage(auth: auth);
  }
}

/// Minimal native CIQTEK OneID login gate screen matching DSH Bots' visual language.
class OneIdLoginPage extends ConsumerStatefulWidget {
  const OneIdLoginPage({super.key, required this.auth});

  final OneIdAuthState auth;

  @override
  ConsumerState<OneIdLoginPage> createState() => _OneIdLoginPageState();
}

class _OneIdLoginPageState extends ConsumerState<OneIdLoginPage> {
  OneIdWebAuthController? _webCtrl;
  int _webProgress = 0;
  String? _webError;
  String _lastWebUrl = '';

  @override
  void didUpdateWidget(covariant OneIdLoginPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.auth.pendingAuthorizeUrl != _lastWebUrl) {
      _lastWebUrl = widget.auth.pendingAuthorizeUrl;
      _webProgress = 0;
      _webError = null;
      _webCtrl = null;
    }
  }

  @override
  Widget build(BuildContext context) {
    final auth = widget.auth;
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    final notifier = ref.read(oneIdAuthProvider.notifier);
    final authBaseUrl = ref.watch(oneIdAuthBaseUrlProvider);
    final webAuthBuilder = ref.watch(oneIdWebAuthBuilderProvider);

    // Interactive in-app WebView login panel (shares the app's WebView cookie jar with Zhiyu).
    if (auth.isInteractiveWebViewPending) {
      final authorizeUri = Uri.tryParse(auth.pendingAuthorizeUrl);
      if (authorizeUri != null) {
        return Scaffold(
          key: const Key('oneid_interactive_webview_panel'),
          body: SafeArea(
            child: Column(
              children: [
                Container(
                  height: 48,
                  padding: const EdgeInsets.symmetric(horizontal: 6),
                  decoration: BoxDecoration(
                    color: cs.surface,
                    border: Border(bottom: BorderSide(color: cs.outlineVariant, width: 0.5)),
                  ),
                  child: Row(
                    children: [
                      TextButton(
                        onPressed: auth.busy ? null : notifier.cancelPending,
                        child: const Text('取消'),
                      ),
                      const SizedBox(width: 4),
                      Expanded(
                        child: Row(
                          mainAxisAlignment: MainAxisAlignment.center,
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Icon(Icons.lock_rounded, size: 14, color: cs.primary),
                            const SizedBox(width: 5),
                            Flexible(
                              child: Text(
                                '国仪 OneID 登录',
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: tt.titleSmall?.copyWith(fontWeight: FontWeight.w600),
                              ),
                            ),
                          ],
                        ),
                      ),
                      IconButton(
                        tooltip: '刷新',
                        icon: const Icon(Icons.refresh_rounded, size: 20),
                        onPressed: auth.busy
                            ? null
                            : () {
                                setState(() => _webError = null);
                                unawaited(_webCtrl?.reload());
                              },
                      ),
                      TextButton(
                        key: const Key('oneid_fallback_browser_btn'),
                        onPressed: auth.busy ? null : () => unawaited(notifier.reopenPendingBrowser()),
                        child: const Text('改用系统浏览器', style: TextStyle(fontSize: 12.5)),
                      ),
                    ],
                  ),
                ),
                if (auth.busy || (_webProgress > 0 && _webProgress < 100))
                  LinearProgressIndicator(
                    value: auth.busy ? null : _webProgress / 100.0,
                    minHeight: 2,
                  ),
                if (auth.message.isNotEmpty)
                  Container(
                    width: double.infinity,
                    padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
                    color: cs.errorContainer.withValues(alpha: 0.8),
                    child: Text(
                      auth.message,
                      style: tt.bodySmall?.copyWith(color: cs.onErrorContainer),
                    ),
                  ),
                Expanded(
                  child: Stack(
                    fit: StackFit.expand,
                    children: [
                      webAuthBuilder(
                        context,
                        initialUri: authorizeUri,
                        authBaseUrl: authBaseUrl,
                        isSilent: false,
                        onControllerReady: (ctrl) => _webCtrl = ctrl,
                        onCallbackUri: (uri) => notifier.handleCallbackUri(uri, fromInAppWebView: true),
                        onProgressChanged: (p) {
                          if (!mounted) return;
                          setState(() => _webProgress = p);
                        },
                        onLoadError: (desc) {
                          if (!mounted) return;
                          setState(() => _webError = desc);
                        },
                      ),
                      if (_webError != null)
                        ColoredBox(
                          color: cs.surface,
                          child: Center(
                            child: Padding(
                              padding: const EdgeInsets.all(24),
                              child: Card(
                                child: Padding(
                                  padding: const EdgeInsets.all(20),
                                  child: Column(
                                    mainAxisSize: MainAxisSize.min,
                                    children: [
                                      Icon(Icons.wifi_off_rounded, size: 34, color: cs.error),
                                      const SizedBox(height: 10),
                                      Text('登录页面加载失败', style: tt.titleMedium),
                                      const SizedBox(height: 6),
                                      Text(
                                        _webError!,
                                        textAlign: TextAlign.center,
                                        style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant),
                                      ),
                                      const SizedBox(height: 14),
                                      Row(
                                        mainAxisAlignment: MainAxisAlignment.center,
                                        children: [
                                          FilledButton(
                                            onPressed: () {
                                              setState(() => _webError = null);
                                              unawaited(_webCtrl?.loadUrl(authorizeUri));
                                            },
                                            child: const Text('重试'),
                                          ),
                                          const SizedBox(width: 8),
                                          OutlinedButton(
                                            onPressed: () => unawaited(notifier.reopenPendingBrowser()),
                                            child: const Text('改用系统浏览器'),
                                          ),
                                        ],
                                      ),
                                    ],
                                  ),
                                ),
                              ),
                            ),
                          ),
                        ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        );
      }
    }

    final silentUri = auth.isSilentWebViewPending ? Uri.tryParse(auth.pendingAuthorizeUrl) : null;

    return Scaffold(
      body: SafeArea(
        child: Stack(
          children: [
            Center(
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 400),
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 28, vertical: 24),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Center(
                        child: Container(
                          width: 68,
                          height: 68,
                          decoration: BoxDecoration(
                            color: cs.primaryContainer,
                            borderRadius: BorderRadius.circular(20),
                          ),
                          child: Icon(Icons.verified_user_rounded, size: 36, color: cs.onPrimaryContainer),
                        ),
                      ),
                      const SizedBox(height: 20),
                      Text('DSH Bots', textAlign: TextAlign.center, style: tt.headlineMedium?.copyWith(fontWeight: FontWeight.w700)),
                      const SizedBox(height: 6),
                      Text(
                        '国仪量子 OneID 统一身份认证',
                        textAlign: TextAlign.center,
                        style: tt.bodyMedium?.copyWith(color: cs.onSurfaceVariant),
                      ),
                      const SizedBox(height: 28),
                      if (auth.status == OneIdAuthStatus.checking) ...[
                        const Center(child: CircularProgressIndicator()),
                        const SizedBox(height: 16),
                        Text(
                          '正在验证国仪 OneID 登录状态…',
                          textAlign: TextAlign.center,
                          style: tt.bodyMedium?.copyWith(color: cs.onSurfaceVariant),
                        ),
                      ] else if (auth.status == OneIdAuthStatus.awaitingBrowser) ...[
                        Card(
                          child: Padding(
                            padding: const EdgeInsets.all(18),
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.stretch,
                              children: [
                                Row(
                                  children: [
                                    if (auth.busy)
                                      const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
                                    else
                                      Icon(Icons.open_in_browser_rounded, color: cs.primary),
                                    const SizedBox(width: 10),
                                    Expanded(
                                      child: Text('请在系统浏览器完成 OneID 登录', style: tt.titleSmall?.copyWith(fontWeight: FontWeight.w600)),
                                    ),
                                  ],
                                ),
                                const SizedBox(height: 8),
                                Text(
                                  '完成钉钉/OneID 授权后将自动返回 DSH Bots；如未自动跳转，可手动切回并点击下方按钮。',
                                  style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant),
                                ),
                                if (auth.message.isNotEmpty) ...[
                                  const SizedBox(height: 10),
                                  Text(auth.message, style: tt.bodySmall?.copyWith(color: cs.error)),
                                ],
                                const SizedBox(height: 16),
                                FilledButton(
                                  onPressed: auth.busy ? null : () => unawaited(notifier.checkPendingLogin()),
                                  child: const Text('我已完成登录'),
                                ),
                                const SizedBox(height: 8),
                                OutlinedButton(
                                  onPressed: auth.busy ? null : () => unawaited(notifier.reopenPendingBrowser()),
                                  child: const Text('重新打开登录页'),
                                ),
                                TextButton(
                                  onPressed: auth.busy ? null : notifier.cancelPending,
                                  child: const Text('取消'),
                                ),
                              ],
                            ),
                          ),
                        ),
                      ] else ...[
                        if (auth.message.isNotEmpty) ...[
                          Container(
                            padding: const EdgeInsets.all(14),
                            decoration: BoxDecoration(
                              color: cs.errorContainer.withValues(alpha: 0.7),
                              borderRadius: BorderRadius.circular(14),
                            ),
                            child: Row(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Icon(Icons.error_outline_rounded, size: 20, color: cs.onErrorContainer),
                                const SizedBox(width: 10),
                                Expanded(
                                  child: Text(auth.message, style: tt.bodySmall?.copyWith(color: cs.onErrorContainer)),
                                ),
                              ],
                            ),
                          ),
                          const SizedBox(height: 16),
                        ],
                        FilledButton.icon(
                          onPressed: auth.busy ? null : () => unawaited(notifier.loginInteractive()),
                          icon: auth.busy
                              ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
                              : const Icon(Icons.login_rounded),
                          label: const Padding(
                            padding: EdgeInsets.symmetric(vertical: 12),
                            child: Text('使用国仪 OneID（钉钉）登录'),
                          ),
                        ),
                        if (auth.status == OneIdAuthStatus.error) ...[
                          const SizedBox(height: 8),
                          TextButton(
                            onPressed: auth.busy ? null : () => unawaited(notifier.retryBootstrap()),
                            child: const Text('重新检查当前登录态'),
                          ),
                        ],
                      ],
                      const SizedBox(height: 24),
                      Text(
                        '仅限国仪量子在职员工使用 · 已配对电脑仅保存在本机',
                        textAlign: TextAlign.center,
                        style: tt.bodySmall?.copyWith(color: cs.outline),
                      ),
                    ],
                  ),
                ),
              ),
            ),
            // Hidden 1x1 in-app WebView for silent SSO check (never pops open external Safari/Chrome).
            if (silentUri != null)
              Positioned(
                key: const Key('oneid_silent_webview_host'),
                left: 0,
                top: 0,
                width: 1,
                height: 1,
                child: IgnorePointer(
                  child: Opacity(
                    opacity: 0.0,
                    child: webAuthBuilder(
                      context,
                      initialUri: silentUri,
                      authBaseUrl: authBaseUrl,
                      isSilent: true,
                      onControllerReady: (_) {},
                      onCallbackUri: (uri) => notifier.handleCallbackUri(uri, fromInAppWebView: true),
                      onProgressChanged: (_) {},
                      onLoadError: (_) => notifier.onSilentWebViewFallback(),
                    ),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

/// Account card shown in MoreTab (and WelcomePage) when OneID login gate is active.
class OneIdAccountSection extends ConsumerWidget {
  const OneIdAccountSection({super.key});

  Future<void> _confirmLogout(BuildContext context, WidgetRef ref, {required bool global}) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(global ? '全局退出国仪 OneID' : '退出当前登录'),
        content: Text(
          global
              ? '将退出本机登录并注销国仪 OneID 全局会话，下次需要重新认证。已配对的电脑不会被删除。'
              : '将清除本机的 OneID 登录态，下次打开需重新登录。已配对的电脑不会被删除。',
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(ctx, true), child: Text(global ? '全局退出' : '退出登录')),
        ],
      ),
    );
    if (confirmed == true) {
      await ref.read(oneIdAuthProvider.notifier).logout(global: global);
    }
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final auth = ref.watch(oneIdAuthProvider);
    final user = auth.user;
    if (auth.status != OneIdAuthStatus.authenticated || user == null) return const SizedBox.shrink();
    final cs = Theme.of(context).colorScheme;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const GroupHeader('国仪 OneID 账号'),
        Group(children: [
          ListTile(
            leading: Container(
              width: 34,
              height: 34,
              decoration: BoxDecoration(color: cs.primaryContainer, borderRadius: BorderRadius.circular(10)),
              child: Icon(Icons.person_rounded, size: 20, color: cs.onPrimaryContainer),
            ),
            title: Text(user.name, style: const TextStyle(fontWeight: FontWeight.w600)),
            subtitle: Text('OneID · ${user.sub}', maxLines: 1, overflow: TextOverflow.ellipsis),
          ),
          ListTile(
            leading: Icon(Icons.logout_rounded, color: cs.onSurfaceVariant),
            title: const Text('退出登录（仅本机）'),
            enabled: !auth.busy,
            onTap: () => unawaited(_confirmLogout(context, ref, global: false)),
          ),
          ListTile(
            leading: Icon(Icons.public_off_rounded, color: cs.error),
            title: Text('全局退出（含 OneID）', style: TextStyle(color: cs.error)),
            enabled: !auth.busy,
            onTap: () => unawaited(_confirmLogout(context, ref, global: true)),
          ),
        ]),
        const SizedBox(height: 16),
      ],
    );
  }
}
