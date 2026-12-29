import 'dart:async';
import 'dart:convert';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:http/http.dart' as http;
import 'package:url_launcher/url_launcher.dart';
import 'package:webview_flutter/webview_flutter.dart';

import '../core/json.dart';
import '../core/recruiting_cache_store.dart';
import '../core/resume_cache_manager.dart';
import '../core/stores.dart';
import '../state/providers.dart';
import 'auth_link_channel.dart';

/// Optional hook invoked on local/global OneID sign-out to clear embedded WebView cookies & storage.
typedef ZhiyuSessionCleaner = Future<void> Function();

final zhiyuSessionCleanerProvider = Provider<ZhiyuSessionCleaner>(
  (ref) => () async {
    try {
      await WebViewCookieManager().clearCookies();
    } catch (_) {
      // Platform WebView plugin may not be initialized in unit tests.
    }
  },
);

/// Gateway base URL for CIQTEK OneID mobile login gate, injected at build time via:
/// `--dart-define=AUTH_BASE_URL=https://your-gateway.example.com/dshbots-gw`.
/// When empty (default open-source build & upstream tests), the OneID login gate is bypassed.
const String kOneIdAuthBaseUrl = String.fromEnvironment('AUTH_BASE_URL', defaultValue: '');

final oneIdAuthBaseUrlProvider = Provider<String>((ref) => kOneIdAuthBaseUrl.trim());
final oneIdAuthLinkProvider = Provider<AuthLinkSource?>((ref) => platformAuthLink());

typedef OneIdUrlLauncher = Future<bool> Function(Uri url);

final oneIdUrlLauncherProvider = Provider<OneIdUrlLauncher>(
  (ref) => (uri) => launchUrl(uri, mode: LaunchMode.externalApplication),
);

/// Enables in-app WebView OneID login so `oneid.ciqtek.com` SSO cookies populate the app's
/// shared WebView cookie jar (eliminating duplicate login when entering Zhiyu).
/// Override to `false` in tests covering the external system browser fallback flow.
final oneIdUseInAppWebViewProvider = Provider<bool>((ref) => true);

/// Timeout before an in-app silent SSO check falls back cleanly to the interactive login button.
final oneIdSilentTimeoutProvider = Provider<Duration>((ref) => const Duration(seconds: 8));

/// Authenticated CIQTEK OneID employee profile returned by the gateway BFF.
class OneIdUser {
  const OneIdUser({required this.sub, required this.name, this.status = 'active'});

  final String sub;
  final String name;
  final String status;

  Map<String, Object?> toJson() => {'sub': sub, 'name': name, 'status': status};

  static OneIdUser? fromJson(Object? raw) {
    final m = jMap(raw);
    final sub = jStr(m['sub']).trim();
    if (sub.isEmpty) return null;
    final name = jStr(m['name']).trim();
    final status = jStr(m['status']).trim();
    return OneIdUser(sub: sub, name: name.isEmpty ? sub : name, status: status.isEmpty ? 'active' : status);
  }
}

class OneIdPendingLogin {
  const OneIdPendingLogin({
    required this.loginId,
    required this.pollToken,
    required this.authorizeUrl,
    required this.mode,
    required this.expiresAt,
  });

  final String loginId;
  final String pollToken;
  final String authorizeUrl;
  final String mode;
  final int expiresAt;
}

class OneIdExchangeResult {
  const OneIdExchangeResult({
    required this.status,
    this.accessToken,
    this.refreshToken,
    this.user,
    this.reason = '',
  });

  /// One of: `pending`, `authorized`, `login_required`, `expired`, `error`.
  final String status;
  final String? accessToken;
  final String? refreshToken;
  final OneIdUser? user;
  final String reason;
}

class OneIdMeResult {
  const OneIdMeResult({required this.ok, required this.statusCode, this.user, this.reason = ''});

  final bool ok;
  final int statusCode;
  final OneIdUser? user;
  final String reason;
}

class OneIdRefreshResult {
  const OneIdRefreshResult({
    required this.ok,
    required this.statusCode,
    this.accessToken,
    this.refreshToken,
    this.user,
    this.reason = '',
  });

  final bool ok;
  final int statusCode;
  final String? accessToken;
  final String? refreshToken;
  final OneIdUser? user;
  final String reason;
}

class OneIdZhiyuSsoTicketResult {
  const OneIdZhiyuSsoTicketResult({
    required this.ok,
    required this.statusCode,
    this.url,
    this.expiresInSec = 0,
    this.reason = '',
  });

  final bool ok;
  final int statusCode;
  final Uri? url;
  final int expiresInSec;
  final String reason;
}

/// BFF HTTP contract for `services/relay-gateway/src/oneid.mjs`. Overridden in tests.
abstract class OneIdAuthApi {
  Future<OneIdPendingLogin> start({required String mode});
  Future<OneIdExchangeResult> exchange({required String loginId, required String pollToken});
  Future<OneIdMeResult> me(String accessToken);
  Future<OneIdRefreshResult> refresh(String refreshToken);
  Future<OneIdZhiyuSsoTicketResult> requestZhiyuSsoTicket({
    required String accessToken,
    String returnTo = '/m/',
  });
  Future<void> logout({required String scope, String? accessToken, String? refreshToken});
}

class OneIdApiException implements Exception {
  const OneIdApiException(this.reason, {this.statusCode = 0});

  final String reason;
  final int statusCode;

  @override
  String toString() => 'OneIdApiException($statusCode, $reason)';
}

class HttpOneIdAuthApi implements OneIdAuthApi {
  HttpOneIdAuthApi(String baseUrl, {http.Client? client})
      : _base = baseUrl.replaceAll(RegExp(r'/+$'), ''),
        _client = client ?? http.Client();

  final String _base;
  final http.Client _client;
  static const _timeout = Duration(seconds: 15);

  Uri _uri(String path) => Uri.parse('$_base$path');

  Map<String, Object?> _decode(String body) {
    if (body.isEmpty) return const {};
    try {
      return jMap(jsonDecode(body));
    } on FormatException {
      return const {};
    }
  }

  @override
  Future<OneIdPendingLogin> start({required String mode}) async {
    final res = await _client
        .post(
          _uri('/auth/oneid/start'),
          headers: const {'content-type': 'application/json', 'accept': 'application/json'},
          body: jsonEncode({'mode': mode}),
        )
        .timeout(_timeout);
    final body = _decode(res.body);
    if (res.statusCode != 200 || body['ok'] != true) {
      throw OneIdApiException(jStr(body['reason']).isNotEmpty ? jStr(body['reason']) : 'start_failed', statusCode: res.statusCode);
    }
    final loginId = jStr(body['loginId']);
    final pollToken = jStr(body['pollToken']);
    final authorizeUrl = jStr(body['authorizeUrl']);
    if (loginId.isEmpty || pollToken.isEmpty || authorizeUrl.isEmpty) {
      throw const OneIdApiException('invalid_start_response');
    }
    return OneIdPendingLogin(
      loginId: loginId,
      pollToken: pollToken,
      authorizeUrl: authorizeUrl,
      mode: jStr(body['mode']).isEmpty ? mode : jStr(body['mode']),
      expiresAt: jInt(body['expiresAt']),
    );
  }

  @override
  Future<OneIdExchangeResult> exchange({required String loginId, required String pollToken}) async {
    final res = await _client
        .post(
          _uri('/auth/oneid/exchange'),
          headers: const {'content-type': 'application/json', 'accept': 'application/json'},
          body: jsonEncode({'loginId': loginId, 'pollToken': pollToken}),
        )
        .timeout(_timeout);
    final body = _decode(res.body);
    final status = jStr(body['status']);
    if (res.statusCode == 200 && body['ok'] == true) {
      if (status == 'authorized') {
        final accessToken = jStr(body['accessToken']);
        final refreshToken = jStr(body['refreshToken']);
        final user = OneIdUser.fromJson(body['user']);
        if (accessToken.isEmpty || refreshToken.isEmpty || user == null) {
          return const OneIdExchangeResult(status: 'error', reason: 'invalid_exchange_payload');
        }
        return OneIdExchangeResult(
          status: 'authorized',
          accessToken: accessToken,
          refreshToken: refreshToken,
          user: user,
        );
      }
      return OneIdExchangeResult(status: status.isEmpty ? 'pending' : status);
    }
    if (res.statusCode == 410 || status == 'expired') {
      return OneIdExchangeResult(status: 'expired', reason: jStr(body['reason']).isNotEmpty ? jStr(body['reason']) : 'expired');
    }
    return OneIdExchangeResult(
      status: 'error',
      reason: jStr(body['reason']).isNotEmpty ? jStr(body['reason']) : 'http_${res.statusCode}',
    );
  }

  @override
  Future<OneIdMeResult> me(String accessToken) async {
    final res = await _client
        .get(
          _uri('/auth/me'),
          headers: {'authorization': 'Bearer $accessToken', 'accept': 'application/json'},
        )
        .timeout(_timeout);
    final body = _decode(res.body);
    if (res.statusCode == 200 && body['ok'] == true) {
      final user = OneIdUser.fromJson(body['user']);
      if (user != null) return OneIdMeResult(ok: true, statusCode: 200, user: user);
    }
    return OneIdMeResult(ok: false, statusCode: res.statusCode, reason: jStr(body['reason']));
  }

  @override
  Future<OneIdRefreshResult> refresh(String refreshToken) async {
    final res = await _client
        .post(
          _uri('/auth/refresh'),
          headers: const {'content-type': 'application/json', 'accept': 'application/json'},
          body: jsonEncode({'refreshToken': refreshToken}),
        )
        .timeout(_timeout);
    final body = _decode(res.body);
    if (res.statusCode == 200 && body['ok'] == true) {
      final accessToken = jStr(body['accessToken']);
      final nextRefresh = jStr(body['refreshToken']);
      final user = OneIdUser.fromJson(body['user']);
      if (accessToken.isNotEmpty && nextRefresh.isNotEmpty && user != null) {
        return OneIdRefreshResult(
          ok: true,
          statusCode: 200,
          accessToken: accessToken,
          refreshToken: nextRefresh,
          user: user,
        );
      }
    }
    return OneIdRefreshResult(ok: false, statusCode: res.statusCode, reason: jStr(body['reason']));
  }

  @override
  Future<OneIdZhiyuSsoTicketResult> requestZhiyuSsoTicket({
    required String accessToken,
    String returnTo = '/m/',
  }) async {
    final res = await _client
        .post(
          _uri('/auth/zhiyu-sso-ticket'),
          headers: {
            'authorization': 'Bearer $accessToken',
            'content-type': 'application/json',
            'accept': 'application/json',
          },
          body: jsonEncode({'returnTo': returnTo}),
        )
        .timeout(_timeout);
    final body = _decode(res.body);
    if (res.statusCode == 200) {
      final rawUrl = jStr(body['url']).trim();
      final parsed = Uri.tryParse(rawUrl);
      if (parsed != null && parsed.scheme.toLowerCase() == 'https' && parsed.host.isNotEmpty) {
        return OneIdZhiyuSsoTicketResult(
          ok: true,
          statusCode: 200,
          url: parsed,
          expiresInSec: jInt(body['expiresInSec']),
        );
      }
      return const OneIdZhiyuSsoTicketResult(
        ok: false,
        statusCode: 200,
        reason: 'invalid_sso_url',
      );
    }
    final err = jStr(body['error']);
    return OneIdZhiyuSsoTicketResult(
      ok: false,
      statusCode: res.statusCode,
      reason: err.isNotEmpty ? err : jStr(body['reason']),
    );
  }

  @override
  Future<void> logout({required String scope, String? accessToken, String? refreshToken}) async {
    final headers = <String, String>{
      'content-type': 'application/json',
      'accept': 'application/json',
      if (accessToken != null && accessToken.isNotEmpty) 'authorization': 'Bearer $accessToken',
    };
    await _client
        .post(
          _uri('/auth/logout'),
          headers: headers,
          body: jsonEncode({
            'scope': scope,
            if (refreshToken != null && refreshToken.isNotEmpty) 'refreshToken': refreshToken,
          }),
        )
        .timeout(_timeout);
  }
}

final oneIdAuthApiProvider = Provider<OneIdAuthApi?>((ref) {
  final base = ref.watch(oneIdAuthBaseUrlProvider);
  if (base.isEmpty) return null;
  return HttpOneIdAuthApi(base);
});

enum OneIdAuthStatus {
  disabled,
  checking,
  unauthenticated,
  awaitingBrowser,
  authenticated,
  error,
}

/// Outcome of a gateway OneID session refresh attempt.
enum OneIdRefreshOutcome {
  /// Session was refreshed (or already rotated by another concurrent caller); safe to retry the API call.
  refreshed,

  /// Gateway explicitly rejected/revoked the session (401/403); local credentials have been cleared.
  revoked,

  /// Network blip, timeout, or upstream 5xx (`oneid_unavailable`); local credentials remain intact.
  transientError,
}

class OneIdAuthState {
  const OneIdAuthState({
    required this.status,
    this.user,
    this.message = '',
    this.busy = false,
    this.silentAttempted = false,
    this.pendingAuthorizeUrl = '',
    this.pendingMode = '',
    this.usingExternalBrowser = false,
    this.sessionEpoch = 0,
    this.webViewSsoSeeded = false,
  });

  final OneIdAuthStatus status;
  final OneIdUser? user;
  final String message;
  final bool busy;
  final bool silentAttempted;
  final String pendingAuthorizeUrl;
  final String pendingMode;
  final bool usingExternalBrowser;
  final int sessionEpoch;
  final bool webViewSsoSeeded;

  bool get isGateOpen => status == OneIdAuthStatus.disabled || status == OneIdAuthStatus.authenticated;

  bool get isSilentWebViewPending =>
      status == OneIdAuthStatus.checking &&
      pendingAuthorizeUrl.isNotEmpty &&
      pendingMode == 'silent' &&
      !usingExternalBrowser;

  bool get isInteractiveWebViewPending =>
      status == OneIdAuthStatus.awaitingBrowser &&
      pendingAuthorizeUrl.isNotEmpty &&
      !usingExternalBrowser;

  OneIdAuthState copyWith({
    OneIdAuthStatus? status,
    OneIdUser? user,
    bool clearUser = false,
    String? message,
    bool? busy,
    bool? silentAttempted,
    String? pendingAuthorizeUrl,
    String? pendingMode,
    bool? usingExternalBrowser,
    int? sessionEpoch,
    bool? webViewSsoSeeded,
  }) =>
      OneIdAuthState(
        status: status ?? this.status,
        user: clearUser ? null : (user ?? this.user),
        message: message ?? this.message,
        busy: busy ?? this.busy,
        silentAttempted: silentAttempted ?? this.silentAttempted,
        pendingAuthorizeUrl: pendingAuthorizeUrl ?? this.pendingAuthorizeUrl,
        pendingMode: pendingMode ?? this.pendingMode,
        usingExternalBrowser: usingExternalBrowser ?? this.usingExternalBrowser,
        sessionEpoch: sessionEpoch ?? this.sessionEpoch,
        webViewSsoSeeded: webViewSsoSeeded ?? this.webViewSsoSeeded,
      );
}

/// Manages CIQTEK OneID mobile login gate state strictly separated from paired computers.
class OneIdAuthNotifier extends Notifier<OneIdAuthState> {
  static const accessTokenKey = 'oneid.access_token';
  static const refreshTokenKey = 'oneid.refresh_token';
  static const userKey = 'oneid.user';
  static const webViewSsoSeededKey = 'oneid.webview_sso_seeded';

  StreamSubscription<Uri>? _linkSub;
  OneIdPendingLogin? _pending;
  Timer? _silentTimeoutTimer;
  Future<OneIdRefreshOutcome>? _refreshInFlight;
  bool _bootstrapped = false;
  bool _checkingPending = false;
  bool _pendingCompletedInWebView = false;

  Prefs get _prefs => ref.read(prefsProvider);
  Secrets get _secrets => ref.read(secretsProvider);
  OneIdAuthApi? get _api => ref.read(oneIdAuthApiProvider);

  @override
  OneIdAuthState build() {
    final base = ref.watch(oneIdAuthBaseUrlProvider);
    ref.onDispose(() {
      _cancelSilentTimer();
      unawaited(_linkSub?.cancel());
      _linkSub = null;
    });
    _cancelSilentTimer();
    _pending = null;
    _refreshInFlight = null;
    _bootstrapped = false;
    _checkingPending = false;
    _pendingCompletedInWebView = false;
    if (base.isEmpty) {
      return const OneIdAuthState(status: OneIdAuthStatus.disabled);
    }
    _linkSub = ref.read(oneIdAuthLinkProvider)?.links().listen(_onDeepLink);
    scheduleMicrotask(_bootstrap);
    return const OneIdAuthState(status: OneIdAuthStatus.checking);
  }

  void _cancelSilentTimer() {
    _silentTimeoutTimer?.cancel();
    _silentTimeoutTimer = null;
  }

  Future<void> _saveSession({
    required String accessToken,
    required String refreshToken,
    required OneIdUser user,
  }) async {
    await _secrets.write(accessTokenKey, accessToken);
    await _secrets.write(refreshTokenKey, refreshToken);
    await _secrets.write(userKey, jsonEncode(user.toJson()));
  }

  /// Clears ONLY OneID auth keys. Never deletes paired computers or host device tokens.
  Future<void> _clearOneIdSecrets() async {
    await _secrets.write(accessTokenKey, null);
    await _secrets.write(refreshTokenKey, null);
    await _secrets.write(userKey, null);
    await _prefs.write(webViewSsoSeededKey, null);
  }

  /// Marks that the shared in-app WebView cookie jar has completed a OneID/Zhiyu session.
  Future<void> markWebViewSsoSeeded() async {
    await _prefs.write(webViewSsoSeededKey, '1');
    if (ref.mounted && !state.webViewSsoSeeded) {
      state = state.copyWith(webViewSsoSeeded: true);
    }
  }

  String _humanReason(String reason) => switch (reason) {
        'user_disabled' => '账号已停用或无访问权限，请联系管理员',
        'oneid_unavailable' => '国仪 OneID 服务暂时不可用，请稍后重试',
        'expired' => '本次登录已超时，请重新点击登录',
        'state_replayed' => '登录凭据已失效，请重新登录',
        'oneid_session_expired' || 'refresh_token_replayed' => '登录已过期，请重新使用国仪 OneID 登录',
        _ => reason.isEmpty ? '登录验证未完成，请重试' : '登录失败（$reason），请重试',
      };

  Future<void> _bootstrap() async {
    if (_bootstrapped || !ref.mounted) return;
    _bootstrapped = true;
    await _restoreOrSilent();
  }

  Future<void> retryBootstrap() async {
    if (!ref.mounted || _api == null) return;
    state = state.copyWith(status: OneIdAuthStatus.checking, message: '', busy: false);
    await _restoreOrSilent();
  }

  Future<void> _restoreOrSilent() async {
    final api = _api;
    if (api == null || !ref.mounted) return;
    final accessToken = (await _secrets.read(accessTokenKey) ?? '').trim();
    final refreshToken = (await _secrets.read(refreshTokenKey) ?? '').trim();

    if (accessToken.isNotEmpty) {
      try {
        final me = await api.me(accessToken);
        if (!ref.mounted) return;
        if (me.ok && me.user != null) {
          await _secrets.write(userKey, jsonEncode(me.user!.toJson()));
          final seeded = (await _prefs.read(webViewSsoSeededKey)) == '1';
          if (!ref.mounted) return;
          final nextEpoch = state.status == OneIdAuthStatus.authenticated ? state.sessionEpoch : state.sessionEpoch + 1;
          state = state.copyWith(
            status: OneIdAuthStatus.authenticated,
            user: me.user,
            message: '',
            busy: false,
            sessionEpoch: nextEpoch,
            webViewSsoSeeded: seeded,
          );
          return;
        }
        if (me.statusCode == 403 && me.reason == 'user_disabled') {
          await _clearOneIdSecrets();
          state = state.copyWith(
            status: OneIdAuthStatus.error,
            clearUser: true,
            message: _humanReason('user_disabled'),
            busy: false,
            silentAttempted: true,
          );
          return;
        }
      } catch (_) {
        if (!ref.mounted) return;
        state = state.copyWith(
          status: OneIdAuthStatus.error,
          message: '网络异常，无法校验国仪 OneID 登录状态，请检查网络后重试',
          busy: false,
        );
        return;
      }
    }

    if (refreshToken.isNotEmpty) {
      try {
        final refreshed = await api.refresh(refreshToken);
        if (!ref.mounted) return;
        if (refreshed.ok && refreshed.accessToken != null && refreshed.refreshToken != null && refreshed.user != null) {
          await _saveSession(
            accessToken: refreshed.accessToken!,
            refreshToken: refreshed.refreshToken!,
            user: refreshed.user!,
          );
          final seeded = (await _prefs.read(webViewSsoSeededKey)) == '1';
          if (!ref.mounted) return;
          final nextEpoch = state.status == OneIdAuthStatus.authenticated ? state.sessionEpoch : state.sessionEpoch + 1;
          state = state.copyWith(
            status: OneIdAuthStatus.authenticated,
            user: refreshed.user,
            message: '',
            busy: false,
            sessionEpoch: nextEpoch,
            webViewSsoSeeded: seeded,
          );
          return;
        }
        if (refreshed.statusCode >= 500 || refreshed.statusCode == 429 || refreshed.reason == 'oneid_unavailable') {
          state = state.copyWith(
            status: OneIdAuthStatus.error,
            message: _humanReason('oneid_unavailable'),
            busy: false,
          );
          return;
        }
        await _clearOneIdSecrets();
        if (refreshed.statusCode == 403 && refreshed.reason == 'user_disabled') {
          state = state.copyWith(
            status: OneIdAuthStatus.error,
            clearUser: true,
            message: _humanReason('user_disabled'),
            busy: false,
            silentAttempted: true,
          );
          return;
        }
      } catch (_) {
        if (!ref.mounted) return;
        state = state.copyWith(
          status: OneIdAuthStatus.error,
          message: '网络异常，无法刷新登录态，请检查网络后重试',
          busy: false,
        );
        return;
      }
    }

    if (!state.silentAttempted) {
      await _startLogin(mode: 'silent');
      return;
    }

    state = state.copyWith(status: OneIdAuthStatus.unauthenticated, clearUser: true, message: '', busy: false);
  }

  Future<void> loginInteractive() => _startLogin(mode: 'interactive');

  Future<void> _startLogin({required String mode}) async {
    final api = _api;
    if (api == null || !ref.mounted) return;
    final isSilent = mode == 'silent';
    final useInAppWebView = ref.read(oneIdUseInAppWebViewProvider);
    _cancelSilentTimer();
    _pendingCompletedInWebView = false;
    state = state.copyWith(
      status: isSilent ? OneIdAuthStatus.checking : state.status,
      busy: true,
      message: '',
      silentAttempted: isSilent ? true : state.silentAttempted,
      pendingAuthorizeUrl: '',
      pendingMode: '',
      usingExternalBrowser: false,
    );
    try {
      final pending = await api.start(mode: mode);
      if (!ref.mounted) return;
      _pending = pending;
      final uri = Uri.tryParse(pending.authorizeUrl);
      if (uri == null) {
        _pending = null;
        state = state.copyWith(
          status: OneIdAuthStatus.error,
          busy: false,
          message: '网关返回了无效的登录地址',
          pendingAuthorizeUrl: '',
          pendingMode: '',
          usingExternalBrowser: false,
        );
        return;
      }

      if (useInAppWebView) {
        if (isSilent) {
          final timeout = ref.read(oneIdSilentTimeoutProvider);
          final pendingId = pending.loginId;
          _silentTimeoutTimer = Timer(timeout, () {
            if (!ref.mounted || _pending?.loginId != pendingId) return;
            onSilentWebViewFallback();
          });
          state = state.copyWith(
            status: OneIdAuthStatus.checking,
            busy: false,
            message: '',
            silentAttempted: true,
            pendingAuthorizeUrl: pending.authorizeUrl,
            pendingMode: 'silent',
            usingExternalBrowser: false,
          );
        } else {
          state = state.copyWith(
            status: OneIdAuthStatus.awaitingBrowser,
            busy: false,
            message: '',
            pendingAuthorizeUrl: pending.authorizeUrl,
            pendingMode: 'interactive',
            usingExternalBrowser: false,
          );
        }
        return;
      }

      final launched = await ref.read(oneIdUrlLauncherProvider)(uri);
      if (!ref.mounted) return;
      if (!launched) {
        _pending = null;
        state = state.copyWith(
          status: isSilent ? OneIdAuthStatus.unauthenticated : OneIdAuthStatus.error,
          busy: false,
          message: isSilent ? '' : '无法打开系统浏览器，请重试',
          pendingAuthorizeUrl: '',
          pendingMode: '',
          usingExternalBrowser: false,
        );
        return;
      }
      state = state.copyWith(
        status: OneIdAuthStatus.awaitingBrowser,
        busy: false,
        message: '',
        pendingAuthorizeUrl: pending.authorizeUrl,
        pendingMode: pending.mode,
        usingExternalBrowser: true,
      );
    } on OneIdApiException catch (e) {
      if (!ref.mounted) return;
      _pending = null;
      state = state.copyWith(
        status: isSilent ? OneIdAuthStatus.unauthenticated : OneIdAuthStatus.error,
        busy: false,
        message: isSilent ? '' : _humanReason(e.reason),
        pendingAuthorizeUrl: '',
        pendingMode: '',
        usingExternalBrowser: false,
      );
    } catch (_) {
      if (!ref.mounted) return;
      _pending = null;
      state = state.copyWith(
        status: isSilent ? OneIdAuthStatus.unauthenticated : OneIdAuthStatus.error,
        busy: false,
        message: isSilent ? '' : '无法连接认证网关，请检查网络后重试',
        pendingAuthorizeUrl: '',
        pendingMode: '',
        usingExternalBrowser: false,
      );
    }
  }

  /// Gracefully ends an in-app silent SSO check when it times out or hits a non-interactive error.
  void onSilentWebViewFallback() {
    _cancelSilentTimer();
    if (_pending?.mode != 'silent') return;
    _pending = null;
    if (!ref.mounted) return;
    state = state.copyWith(
      status: OneIdAuthStatus.unauthenticated,
      busy: false,
      message: '',
      silentAttempted: true,
      pendingAuthorizeUrl: '',
      pendingMode: '',
      usingExternalBrowser: false,
    );
  }

  Future<void> reopenPendingBrowser() async {
    final url = _pending?.authorizeUrl ?? '';
    final uri = Uri.tryParse(url);
    if (uri == null) return;
    _cancelSilentTimer();
    _pendingCompletedInWebView = false;
    final launched = await ref.read(oneIdUrlLauncherProvider)(uri);
    if (!ref.mounted) return;
    if (launched) {
      state = state.copyWith(
        status: OneIdAuthStatus.awaitingBrowser,
        usingExternalBrowser: true,
        message: '',
      );
    } else {
      state = state.copyWith(
        message: '无法打开系统浏览器，请在当前页面继续登录或稍后重试',
      );
    }
  }

  void cancelPending() {
    _cancelSilentTimer();
    _pending = null;
    if (!ref.mounted) return;
    state = state.copyWith(
      status: OneIdAuthStatus.unauthenticated,
      busy: false,
      message: '',
      pendingAuthorizeUrl: '',
      pendingMode: '',
      usingExternalBrowser: false,
    );
  }

  void _onDeepLink(Uri uri) => handleCallbackUri(uri, fromInAppWebView: false);

  /// Processes a `dshbots://oneid?status=...` callback intercepted by either the in-app WebView
  /// or an OS deep link returning from the external browser / DingTalk app.
  void handleCallbackUri(Uri uri, {bool fromInAppWebView = false}) {
    if (!ref.mounted) return;
    if (uri.scheme.toLowerCase() != 'dshbots' || uri.host.toLowerCase() != 'oneid') return;
    _cancelSilentTimer();
    _pendingCompletedInWebView = fromInAppWebView && !state.usingExternalBrowser;
    final cbStatus = (uri.queryParameters['status'] ?? '').trim();
    if (cbStatus == 'login_required') {
      _pending = null;
      state = state.copyWith(
        status: OneIdAuthStatus.unauthenticated,
        busy: false,
        message: '',
        silentAttempted: true,
        pendingAuthorizeUrl: '',
        pendingMode: '',
        usingExternalBrowser: false,
      );
      return;
    }
    unawaited(checkPendingLogin());
  }

  void onAppResumed() {
    if (!ref.mounted) return;
    if (state.status == OneIdAuthStatus.awaitingBrowser && _pending != null) {
      unawaited(checkPendingLogin());
    }
  }

  Future<void> checkPendingLogin() async {
    final api = _api;
    final pending = _pending;
    if (api == null || pending == null || _checkingPending || !ref.mounted) return;
    _checkingPending = true;
    state = state.copyWith(busy: true, message: '');
    try {
      final r = await api.exchange(loginId: pending.loginId, pollToken: pending.pollToken);
      if (!ref.mounted) return;
      switch (r.status) {
        case 'authorized':
          _cancelSilentTimer();
          _pending = null;
          final seededInWebView = _pendingCompletedInWebView;
          _pendingCompletedInWebView = false;
          if (r.accessToken != null && r.refreshToken != null && r.user != null) {
            await _saveSession(accessToken: r.accessToken!, refreshToken: r.refreshToken!, user: r.user!);
            await _prefs.write(webViewSsoSeededKey, seededInWebView ? '1' : null);
            if (!ref.mounted) return;
            state = state.copyWith(
              status: OneIdAuthStatus.authenticated,
              user: r.user,
              busy: false,
              message: '',
              pendingAuthorizeUrl: '',
              pendingMode: '',
              usingExternalBrowser: false,
              sessionEpoch: state.sessionEpoch + 1,
              webViewSsoSeeded: seededInWebView,
            );
          } else {
            state = state.copyWith(
              status: OneIdAuthStatus.error,
              busy: false,
              message: _humanReason('invalid_exchange_payload'),
              pendingAuthorizeUrl: '',
              pendingMode: '',
              usingExternalBrowser: false,
            );
          }
        case 'login_required':
          _cancelSilentTimer();
          _pending = null;
          state = state.copyWith(
            status: OneIdAuthStatus.unauthenticated,
            busy: false,
            message: '',
            silentAttempted: true,
            pendingAuthorizeUrl: '',
            pendingMode: '',
            usingExternalBrowser: false,
          );
        case 'pending':
          state = state.copyWith(status: OneIdAuthStatus.awaitingBrowser, busy: false);
        case 'expired':
          _cancelSilentTimer();
          _pending = null;
          state = state.copyWith(
            status: OneIdAuthStatus.error,
            busy: false,
            message: _humanReason('expired'),
            pendingAuthorizeUrl: '',
            pendingMode: '',
            usingExternalBrowser: false,
          );
        default:
          _cancelSilentTimer();
          _pending = null;
          state = state.copyWith(
            status: OneIdAuthStatus.error,
            busy: false,
            message: _humanReason(r.reason),
            pendingAuthorizeUrl: '',
            pendingMode: '',
            usingExternalBrowser: false,
          );
      }
    } catch (_) {
      if (!ref.mounted) return;
      state = state.copyWith(
        status: OneIdAuthStatus.awaitingBrowser,
        busy: false,
        message: '暂未获取到登录结果，请确认已在浏览器完成登录后重试',
      );
    } finally {
      _checkingPending = false;
    }
  }

  /// Reads the current gateway OneID access token (empty/null when disabled or signed out).
  Future<String?> readAccessToken() async {
    if (state.status != OneIdAuthStatus.authenticated) return null;
    final token = (await _secrets.read(accessTokenKey) ?? '').trim();
    return token.isEmpty ? null : token;
  }

  String _sanitizeZhiyuReturnTo(String raw) {
    final trimmed = raw.trim();
    if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith(r'/\')) {
      return '/m/';
    }
    if (trimmed.length > 2048 || RegExp(r'[\x00-\x1F\x7F]').hasMatch(trimmed)) {
      return '/m/';
    }
    return trimmed;
  }

  /// Exchanges the current gateway OneID session for a 30-second one-time Zhiyu mobile SSO URL.
  ///
  /// - On `401`, reuses single-flight [refreshSession] and retries once with the rotated access token.
  /// - On `501` (not configured / open-source mode), `403`, unauthenticated state, or any network/parse
  ///   error, returns `null` safely and NEVER signs the user out.
  Future<Uri?> requestZhiyuSsoUrl({String returnTo = '/m/'}) async {
    final api = _api;
    if (api == null || !ref.mounted || state.status != OneIdAuthStatus.authenticated) {
      return null;
    }
    final safeReturnTo = _sanitizeZhiyuReturnTo(returnTo);
    final accessToken = await readAccessToken();
    if (accessToken == null || !ref.mounted) return null;

    try {
      final first = await api.requestZhiyuSsoTicket(
        accessToken: accessToken,
        returnTo: safeReturnTo,
      );
      if (!ref.mounted) return null;
      if (first.ok && first.url != null) {
        return first.url;
      }
      if (first.statusCode == 401) {
        final outcome = await refreshSession(failedAccessToken: accessToken);
        if (!ref.mounted || outcome != OneIdRefreshOutcome.refreshed) {
          return null;
        }
        final freshAccess = await readAccessToken();
        if (freshAccess == null || !ref.mounted) return null;
        final retried = await api.requestZhiyuSsoTicket(
          accessToken: freshAccess,
          returnTo: safeReturnTo,
        );
        if (!ref.mounted) return null;
        if (retried.ok && retried.url != null) {
          return retried.url;
        }
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  /// Attempts a single-flight refresh-token exchange when a protected API returns `401 ONEID_SESSION_REQUIRED`.
  ///
  /// - Concurrent callers reuse the in-flight request to prevent `refresh_token_replayed` revocations.
  /// - If [failedAccessToken] was already rotated by a just-completed refresh, returns
  ///   [OneIdRefreshOutcome.refreshed] immediately without issuing a duplicate `/auth/refresh`.
  /// - Transient network/5xx errors return [OneIdRefreshOutcome.transientError] WITHOUT clearing local tokens.
  Future<OneIdRefreshOutcome> refreshSession({String? failedAccessToken}) {
    final inFlight = _refreshInFlight;
    if (inFlight != null) return inFlight;
    final completer = Completer<OneIdRefreshOutcome>();
    final future = completer.future;
    _refreshInFlight = future;
    unawaited(
      _doRefreshSession(failedAccessToken: failedAccessToken).then(
        (outcome) {
          if (identical(_refreshInFlight, future)) _refreshInFlight = null;
          if (!completer.isCompleted) completer.complete(outcome);
        },
        onError: (Object _, StackTrace _) {
          if (identical(_refreshInFlight, future)) _refreshInFlight = null;
          if (!completer.isCompleted) completer.complete(OneIdRefreshOutcome.transientError);
        },
      ),
    );
    return future;
  }

  /// Convenience boolean wrapper around [refreshSession].
  Future<bool> refreshIfNeeded({String? failedAccessToken}) async =>
      (await refreshSession(failedAccessToken: failedAccessToken)) == OneIdRefreshOutcome.refreshed;

  Future<OneIdRefreshOutcome> _doRefreshSession({String? failedAccessToken}) async {
    final api = _api;
    if (api == null || !ref.mounted) return OneIdRefreshOutcome.revoked;

    final failed = (failedAccessToken ?? '').trim();
    if (failed.isNotEmpty && state.status == OneIdAuthStatus.authenticated) {
      final currentAccess = (await _secrets.read(accessTokenKey) ?? '').trim();
      if (currentAccess.isNotEmpty && currentAccess != failed) {
        return OneIdRefreshOutcome.refreshed;
      }
    }

    final refreshToken = (await _secrets.read(refreshTokenKey) ?? '').trim();
    if (refreshToken.isEmpty) {
      await handleSessionRevoked();
      return OneIdRefreshOutcome.revoked;
    }
    try {
      final refreshed = await api.refresh(refreshToken);
      if (!ref.mounted) return OneIdRefreshOutcome.transientError;
      if (refreshed.ok &&
          refreshed.accessToken != null &&
          refreshed.refreshToken != null &&
          refreshed.user != null) {
        await _saveSession(
          accessToken: refreshed.accessToken!,
          refreshToken: refreshed.refreshToken!,
          user: refreshed.user!,
        );
        state = state.copyWith(
          status: OneIdAuthStatus.authenticated,
          user: refreshed.user,
          message: '',
          busy: false,
        );
        return OneIdRefreshOutcome.refreshed;
      }
      final isTransient = refreshed.statusCode == 0 ||
          refreshed.statusCode >= 500 ||
          refreshed.statusCode == 429 ||
          refreshed.reason == 'oneid_unavailable';
      if (isTransient) {
        return OneIdRefreshOutcome.transientError;
      }
      final disabled = refreshed.statusCode == 403 && refreshed.reason == 'user_disabled';
      await handleSessionRevoked(
        message: disabled ? _humanReason('user_disabled') : _humanReason('oneid_session_expired'),
        asError: disabled,
      );
      return OneIdRefreshOutcome.revoked;
    } catch (_) {
      return OneIdRefreshOutcome.transientError;
    }
  }

  /// Immediately clears OneID secrets, wipes sandbox resume cache & WebView session, and closes the login gate.
  Future<void> handleSessionRevoked({String message = '', bool asError = false}) async {
    _cancelSilentTimer();
    _pendingCompletedInWebView = false;
    await _clearOneIdSecrets();
    await _purgeSensitiveCaches();
    _pending = null;
    if (!ref.mounted) return;
    if (state.status == OneIdAuthStatus.disabled) return;
    state = OneIdAuthState(
      status: asError ? OneIdAuthStatus.error : OneIdAuthStatus.unauthenticated,
      message: message,
      silentAttempted: true,
      sessionEpoch: state.sessionEpoch + 1,
      webViewSsoSeeded: false,
    );
  }

  Future<void> _purgeSensitiveCaches() async {
    try {
      await ref.read(resumeCacheManagerProvider).purgeAll();
    } catch (_) {}
    try {
      await ref.read(recruitingBatchesCacheStoreProvider).clear();
    } catch (_) {}
    try {
      await ref.read(zhiyuSessionCleanerProvider)();
    } catch (_) {}
  }

  /// Signs out locally (`global: false`) or globally (`global: true`).
  /// Strictly preserves paired computers and host device tokens, while wiping resume cache & Zhiyu WebView cookies.
  Future<void> logout({required bool global}) async {
    final api = _api;
    if (api == null || !ref.mounted) return;
    _cancelSilentTimer();
    _pendingCompletedInWebView = false;
    state = state.copyWith(busy: true, message: '');
    final accessToken = await _secrets.read(accessTokenKey);
    final refreshToken = await _secrets.read(refreshTokenKey);
    try {
      await api.logout(scope: global ? 'global' : 'local', accessToken: accessToken, refreshToken: refreshToken);
    } catch (_) {
      // Best-effort remote revoke; always complete local sign-out cleanly.
    }
    await _clearOneIdSecrets();
    _pending = null;
    if (ref.mounted) {
      state = OneIdAuthState(
        status: OneIdAuthStatus.unauthenticated,
        silentAttempted: true,
        sessionEpoch: state.sessionEpoch + 1,
        webViewSsoSeeded: false,
      );
    }
    await _purgeSensitiveCaches();
  }
}

final oneIdAuthProvider = NotifierProvider<OneIdAuthNotifier, OneIdAuthState>(OneIdAuthNotifier.new);
