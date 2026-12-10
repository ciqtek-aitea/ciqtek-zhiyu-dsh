import 'dart:async';
import 'dart:convert';

import 'package:dsh_bots/auth/auth_link_channel.dart';
import 'package:dsh_bots/auth/oneid_auth.dart';
import 'package:dsh_bots/core/computer.dart';
import 'package:dsh_bots/state/providers.dart';
import 'package:dsh_bots/ui/app.dart';
import 'package:dsh_bots/ui/oneid_gate_page.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';

import 'support.dart';

class _FakeAuthLinkSource implements AuthLinkSource {
  final controller = StreamController<Uri>.broadcast();

  @override
  Stream<Uri> links() => controller.stream;

  void emit(String raw) => controller.add(Uri.parse(raw));

  Future<void> close() => controller.close();
}

class _FakeOneIdApi implements OneIdAuthApi {
  final List<String> startModes = [];
  final List<String> logoutScopes = [];
  int meCalls = 0;
  int refreshCalls = 0;
  int exchangeCalls = 0;
  int ssoTicketCalls = 0;
  final List<({String accessToken, String returnTo})> ssoTicketRequests = [];
  Completer<OneIdRefreshResult>? pendingRefresh;
  bool throwOnRefresh = false;
  bool throwOnSsoTicket = false;
  final List<OneIdZhiyuSsoTicketResult> ssoTicketQueue = [];

  OneIdMeResult nextMe = const OneIdMeResult(ok: false, statusCode: 401, reason: 'unauthorized');
  OneIdRefreshResult nextRefresh = const OneIdRefreshResult(ok: false, statusCode: 401, reason: 'unauthorized');
  OneIdExchangeResult nextExchange = const OneIdExchangeResult(status: 'pending');
  OneIdZhiyuSsoTicketResult nextSsoTicket =
      const OneIdZhiyuSsoTicketResult(ok: false, statusCode: 501, reason: 'zhiyu_sso_not_configured');
  int _seq = 0;

  @override
  Future<OneIdPendingLogin> start({required String mode}) async {
    startModes.add(mode);
    _seq++;
    return OneIdPendingLogin(
      loginId: 'login-$_seq',
      pollToken: 'poll-$_seq',
      authorizeUrl: 'https://oneid.example.com/oauth2/authorize?mode=$mode&seq=$_seq',
      mode: mode,
      expiresAt: DateTime.now().millisecondsSinceEpoch + 300000,
    );
  }

  @override
  Future<OneIdExchangeResult> exchange({required String loginId, required String pollToken}) async {
    exchangeCalls++;
    return nextExchange;
  }

  @override
  Future<OneIdMeResult> me(String accessToken) async {
    meCalls++;
    return nextMe;
  }

  @override
  Future<OneIdRefreshResult> refresh(String refreshToken) async {
    refreshCalls++;
    if (throwOnRefresh) {
      throw Exception('socket_closed');
    }
    if (pendingRefresh != null) {
      return pendingRefresh!.future;
    }
    return nextRefresh;
  }

  @override
  Future<OneIdZhiyuSsoTicketResult> requestZhiyuSsoTicket({
    required String accessToken,
    String returnTo = '/m/',
  }) async {
    ssoTicketCalls++;
    ssoTicketRequests.add((accessToken: accessToken, returnTo: returnTo));
    if (throwOnSsoTicket) {
      throw Exception('network_down');
    }
    if (ssoTicketQueue.isNotEmpty) {
      return ssoTicketQueue.removeAt(0);
    }
    return nextSsoTicket;
  }

  @override
  Future<void> logout({required String scope, String? accessToken, String? refreshToken}) async {
    logoutScopes.add(scope);
  }
}

void main() {
  testWidgets('F01a: cold start runs 1-shot silent SSO, login_required falls back without loop and blocks HomeShell', (tester) async {
    final store = await storeWith([]);
    final api = _FakeOneIdApi();
    final links = _FakeAuthLinkSource();
    final launched = <Uri>[];
    addTearDown(links.close);

    await tester.pumpWidget(ProviderScope(
      retry: (_, _) => null,
      overrides: [
        prefsProvider.overrideWithValue(store),
        secretsProvider.overrideWithValue(store),
        oneIdAuthBaseUrlProvider.overrideWithValue('https://gw.example.com/dshbots-gw'),
        oneIdAuthApiProvider.overrideWithValue(api),
        oneIdAuthLinkProvider.overrideWithValue(links),
        oneIdUseInAppWebViewProvider.overrideWithValue(false),
        oneIdUrlLauncherProvider.overrideWithValue((uri) async {
          launched.add(uri);
          return true;
        }),
      ],
      child: const DshBotsApp(),
    ));
    await tester.pumpAndSettle();

    // Silent SSO ran once and opened system browser with mode=silent.
    expect(api.startModes, ['silent']);
    expect(launched.single.queryParameters['mode'], 'silent');
    expect(find.text('请在系统浏览器完成 OneID 登录'), findsOneWidget);
    // HomeShell is strictly blocked behind gate.
    expect(find.text('Over SSH'), findsNothing);

    // OneID returns login_required via deep link -> falls back to interactive login button without looping!
    links.emit('dshbots://oneid?status=login_required');
    await tester.pumpAndSettle();
    expect(api.startModes, ['silent']);
    expect(find.text('使用国仪 OneID（钉钉）登录'), findsOneWidget);
    expect(find.text('Over SSH'), findsNothing);

    // Tap interactive login -> launches interactive URL -> deep link ok -> exchange enters HomeShell.
    api.nextExchange = const OneIdExchangeResult(
      status: 'authorized',
      accessToken: 'gw-access-1',
      refreshToken: 'gw-refresh-1',
      user: OneIdUser(sub: 'emp-001', name: '张工'),
    );
    await tester.tap(find.text('使用国仪 OneID（钉钉）登录'));
    await tester.pumpAndSettle();
    expect(api.startModes, ['silent', 'interactive']);
    expect(launched.last.queryParameters['mode'], 'interactive');

    links.emit('dshbots://oneid?status=ok');
    await tester.pumpAndSettle();
    expect(api.exchangeCalls, 1);
    expect(await store.read(OneIdAuthNotifier.accessTokenKey), 'gw-access-1');
    expect(await store.read(OneIdAuthNotifier.refreshTokenKey), 'gw-refresh-1');
    // Now inside WelcomePage with employee identity visible!
    expect(find.text('Over SSH'), findsOneWidget);
    expect(find.text('张工'), findsOneWidget);

    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('F01b: session restore auto-refreshes on 401 and local/global logout preserves paired computers', (tester) async {
    const c = Computer(id: 'c1', name: 'HR Mac', kind: ComputerKind.tailscale, host: 'gw.example.com', baseUrl: 'https://gw.example.com/dshbots-gw/h/hr-alice');
    final store = await storeWith([c]);
    await store.write(Computer.secretKey('c1', 'token'), 'paired-host-token-keep');
    await store.write(OneIdAuthNotifier.accessTokenKey, 'expired-access');
    await store.write(OneIdAuthNotifier.refreshTokenKey, 'valid-refresh');

    final api = _FakeOneIdApi()
      ..nextMe = const OneIdMeResult(ok: false, statusCode: 401, reason: 'unauthorized')
      ..nextRefresh = const OneIdRefreshResult(
        ok: true,
        statusCode: 200,
        accessToken: 'fresh-access-2',
        refreshToken: 'fresh-refresh-2',
        user: OneIdUser(sub: 'emp-002', name: '李经理'),
      );
    final fakeHarness = FakeApi(sampleState());
    final links = _FakeAuthLinkSource();
    addTearDown(links.close);

    await tester.pumpWidget(ProviderScope(
      retry: (_, _) => null,
      overrides: [
        prefsProvider.overrideWithValue(store),
        secretsProvider.overrideWithValue(store),
        connectorProvider.overrideWithValue((computer, s) async => FakeLink(fakeHarness)),
        oneIdAuthBaseUrlProvider.overrideWithValue('https://gw.example.com/dshbots-gw'),
        oneIdAuthApiProvider.overrideWithValue(api),
        oneIdAuthLinkProvider.overrideWithValue(links),
        oneIdUrlLauncherProvider.overrideWithValue((_) async => true),
      ],
      child: const DshBotsApp(),
    ));
    await settle(tester);

    // Restored via /auth/refresh without triggering silent browser login!
    expect(api.meCalls, 1);
    expect(api.refreshCalls, 1);
    expect(api.startModes, isEmpty);
    expect(await store.read(OneIdAuthNotifier.accessTokenKey), 'fresh-access-2');
    expect(find.text('HR Mac'), findsOneWidget);

    // Switch to More tab -> scroll to OneID account card & perform local logout.
    await tester.tap(find.text('More'));
    await settle(tester);
    await tester.drag(find.byType(ListView).last, const Offset(0, -300));
    await settle(tester);
    expect(find.text('李经理'), findsOneWidget);
    await tester.tap(find.text('退出登录（仅本机）'));
    await settle(tester);
    await tester.tap(find.widgetWithText(FilledButton, '退出登录'));
    await settle(tester);

    expect(api.logoutScopes, ['local']);
    expect(await store.read(OneIdAuthNotifier.accessTokenKey), isNull);
    expect(await store.read(OneIdAuthNotifier.refreshTokenKey), isNull);
    // Gate closes again without auto-restarting silent login.
    expect(find.text('使用国仪 OneID（钉钉）登录'), findsOneWidget);
    expect(api.startModes, isEmpty);
    // Paired computer & its device token MUST remain completely untouched!
    expect(await store.read(Computer.secretKey('c1', 'token')), 'paired-host-token-keep');
    expect((await store.read('computers')) ?? '', contains('HR Mac'));

    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('F01d: global logout sends scope=global and preserves paired computers', (tester) async {
    const c = Computer(id: 'c1', name: 'HR Mac', kind: ComputerKind.tailscale, host: 'gw.example.com', baseUrl: 'https://gw.example.com/dshbots-gw/h/hr-alice');
    final store = await storeWith([c]);
    await store.write(Computer.secretKey('c1', 'token'), 'paired-host-token-keep');
    await store.write(OneIdAuthNotifier.accessTokenKey, 'active-access');
    await store.write(OneIdAuthNotifier.refreshTokenKey, 'active-refresh');

    final api = _FakeOneIdApi()
      ..nextMe = const OneIdMeResult(ok: true, statusCode: 200, user: OneIdUser(sub: 'emp-003', name: '王总监'));
    final fakeHarness = FakeApi(sampleState());
    final links = _FakeAuthLinkSource();
    addTearDown(links.close);

    await tester.pumpWidget(ProviderScope(
      retry: (_, _) => null,
      overrides: [
        prefsProvider.overrideWithValue(store),
        secretsProvider.overrideWithValue(store),
        connectorProvider.overrideWithValue((computer, s) async => FakeLink(fakeHarness)),
        oneIdAuthBaseUrlProvider.overrideWithValue('https://gw.example.com/dshbots-gw'),
        oneIdAuthApiProvider.overrideWithValue(api),
        oneIdAuthLinkProvider.overrideWithValue(links),
        oneIdUrlLauncherProvider.overrideWithValue((_) async => true),
      ],
      child: const DshBotsApp(),
    ));
    await settle(tester);

    await tester.tap(find.text('More'));
    await settle(tester);
    await tester.drag(find.byType(ListView).last, const Offset(0, -300));
    await settle(tester);
    await tester.tap(find.text('全局退出（含 OneID）'));
    await settle(tester);
    await tester.tap(find.widgetWithText(FilledButton, '全局退出'));
    await settle(tester);

    expect(api.logoutScopes, ['global']);
    expect(await store.read(OneIdAuthNotifier.accessTokenKey), isNull);
    expect(await store.read(Computer.secretKey('c1', 'token')), 'paired-host-token-keep');
    expect(find.text('使用国仪 OneID（钉钉）登录'), findsOneWidget);

    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('F01c: disabled user (403 user_disabled) is rejected and tokens cleared', (tester) async {
    final store = await storeWith([]);
    await store.write(OneIdAuthNotifier.accessTokenKey, 'revoked-emp-access');
    final api = _FakeOneIdApi()..nextMe = const OneIdMeResult(ok: false, statusCode: 403, reason: 'user_disabled');
    final links = _FakeAuthLinkSource();
    addTearDown(links.close);

    await tester.pumpWidget(ProviderScope(
      retry: (_, _) => null,
      overrides: [
        prefsProvider.overrideWithValue(store),
        secretsProvider.overrideWithValue(store),
        oneIdAuthBaseUrlProvider.overrideWithValue('https://gw.example.com/dshbots-gw'),
        oneIdAuthApiProvider.overrideWithValue(api),
        oneIdAuthLinkProvider.overrideWithValue(links),
        oneIdUrlLauncherProvider.overrideWithValue((_) async => true),
      ],
      child: const DshBotsApp(),
    ));
    await tester.pumpAndSettle();

    expect(find.textContaining('账号已停用或无访问权限'), findsOneWidget);
    expect(await store.read(OneIdAuthNotifier.accessTokenKey), isNull);
    expect(api.startModes, isEmpty);

    await tester.pumpWidget(const SizedBox());
  });

  test('Single-flight refreshIfNeeded deduplicates concurrent 401 refresh calls to prevent refresh_token_replayed', () async {
    final store = await storeWith([]);
    await store.write(OneIdAuthNotifier.accessTokenKey, 'stale-access');
    await store.write(OneIdAuthNotifier.refreshTokenKey, 'shared-refresh-1');

    final refreshCompleter = Completer<OneIdRefreshResult>();
    final api = _FakeOneIdApi()
      ..nextMe = const OneIdMeResult(
        ok: true,
        statusCode: 200,
        user: OneIdUser(sub: 'emp-008', name: '陈工'),
      )
      ..pendingRefresh = refreshCompleter;

    final container = ProviderContainer(
      overrides: [
        prefsProvider.overrideWithValue(store),
        secretsProvider.overrideWithValue(store),
        oneIdAuthBaseUrlProvider.overrideWithValue('https://gw.example.com/dshbots-gw'),
        oneIdAuthApiProvider.overrideWithValue(api),
        oneIdAuthLinkProvider.overrideWithValue(null),
      ],
    );
    addTearDown(container.dispose);

    // Trigger bootstrap and wait until authenticated.
    container.read(oneIdAuthProvider);
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(container.read(oneIdAuthProvider).status, OneIdAuthStatus.authenticated);

    // Fire 5 concurrent refreshIfNeeded() calls simultaneously (simulating parallel 401 responses).
    final notifier = container.read(oneIdAuthProvider.notifier);
    final futures = List.generate(5, (_) => notifier.refreshIfNeeded());
    await Future<void>.delayed(Duration.zero);

    // Exactly ONE /auth/refresh HTTP call must be in flight!
    expect(api.refreshCalls, 1);

    refreshCompleter.complete(
      const OneIdRefreshResult(
        ok: true,
        statusCode: 200,
        accessToken: 'fresh-access-single-flight',
        refreshToken: 'fresh-refresh-single-flight',
        user: OneIdUser(sub: 'emp-008', name: '陈工'),
      ),
    );
    final results = await Future.wait(futures);
    expect(results, [true, true, true, true, true]);
    expect(api.refreshCalls, 1);
    expect(await store.read(OneIdAuthNotifier.accessTokenKey), 'fresh-access-single-flight');
    expect(await store.read(OneIdAuthNotifier.refreshTokenKey), 'fresh-refresh-single-flight');
  });

  testWidgets('In-app WebView OneID login intercepts login_required & ok callbacks without launching external browser', (tester) async {
    final store = await storeWith([]);
    final api = _FakeOneIdApi();
    final links = _FakeAuthLinkSource();
    final externalLaunches = <Uri>[];
    addTearDown(links.close);

    void Function(Uri)? latestCallback;
    bool? latestIsSilent;
    Uri? latestUri;

    await tester.pumpWidget(ProviderScope(
      retry: (_, _) => null,
      overrides: [
        prefsProvider.overrideWithValue(store),
        secretsProvider.overrideWithValue(store),
        oneIdAuthBaseUrlProvider.overrideWithValue('https://gw.example.com/dshbots-gw'),
        oneIdAuthApiProvider.overrideWithValue(api),
        oneIdAuthLinkProvider.overrideWithValue(links),
        oneIdUrlLauncherProvider.overrideWithValue((uri) async {
          externalLaunches.add(uri);
          return true;
        }),
        oneIdWebAuthBuilderProvider.overrideWithValue(
          (
            context, {
            required initialUri,
            required authBaseUrl,
            required isSilent,
            required onControllerReady,
            required onCallbackUri,
            required onProgressChanged,
            required onLoadError,
          }) {
            latestUri = initialUri;
            latestIsSilent = isSilent;
            latestCallback = onCallbackUri;
            return Center(child: Text('ONEID_WEBVIEW:${isSilent ? 'silent' : 'interactive'}'));
          },
        ),
      ],
      child: const DshBotsApp(),
    ));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));

    // 1. Cold start runs silent SSO inside hidden 1x1 WebView — NEVER launches external Safari/Chrome!
    expect(api.startModes, ['silent']);
    expect(externalLaunches, isEmpty);
    expect(latestIsSilent, isTrue);
    expect(latestUri?.queryParameters['mode'], 'silent');
    expect(find.byKey(const Key('oneid_silent_webview_host')), findsOneWidget);

    // 2. Intercepting dshbots://oneid?status=login_required returns cleanly to login button without looping.
    latestCallback!.call(Uri.parse('dshbots://oneid?status=login_required'));
    await tester.pumpAndSettle();
    expect(api.startModes, ['silent']);
    expect(find.byKey(const Key('oneid_silent_webview_host')), findsNothing);
    expect(find.text('使用国仪 OneID（钉钉）登录'), findsOneWidget);

    // 3. Tapping login opens the in-app interactive WebView panel (still zero external browser launch).
    api.nextExchange = const OneIdExchangeResult(
      status: 'authorized',
      accessToken: 'webview-access-1',
      refreshToken: 'webview-refresh-1',
      user: OneIdUser(sub: 'emp-009', name: '赵工'),
    );
    await tester.tap(find.text('使用国仪 OneID（钉钉）登录'));
    await tester.pumpAndSettle();
    expect(api.startModes, ['silent', 'interactive']);
    expect(externalLaunches, isEmpty);
    expect(latestIsSilent, isFalse);
    expect(find.byKey(const Key('oneid_interactive_webview_panel')), findsOneWidget);
    expect(find.byKey(const Key('oneid_fallback_browser_btn')), findsOneWidget);

    // 4. Intercepting dshbots://oneid?status=ok exchanges tokens and enters HomeShell.
    latestCallback!.call(Uri.parse('dshbots://oneid?status=ok'));
    await tester.pumpAndSettle();
    expect(api.exchangeCalls, 1);
    expect(await store.read(OneIdAuthNotifier.accessTokenKey), 'webview-access-1');
    expect(find.text('Over SSH'), findsOneWidget);
    expect(find.text('赵工'), findsOneWidget);

    await tester.pumpWidget(const SizedBox());
  });

  test('isAllowedOneIdAuthWebUrl enforces strict HTTPS whitelist for gateway, IdP, and DingTalk OAuth domains', () {
    final initUri = Uri.parse('https://oneid.ciqtek.com/oauth2/authorize');
    const gw = 'https://zhiyu.ciqtek.com/dshbots-gw';

    expect(isAllowedOneIdAuthWebUrl(Uri.parse('https://zhiyu.ciqtek.com/dshbots-gw/auth/oneid/callback'), authBaseUrl: gw, initialUri: initUri), isTrue);
    expect(isAllowedOneIdAuthWebUrl(Uri.parse('https://oneid.ciqtek.com/login'), authBaseUrl: gw, initialUri: initUri), isTrue);
    expect(isAllowedOneIdAuthWebUrl(Uri.parse('https://login.dingtalk.com/oauth2/auth'), authBaseUrl: gw, initialUri: initUri), isTrue);
    expect(isAllowedOneIdAuthWebUrl(Uri.parse('https://evil.example.com/phish'), authBaseUrl: gw, initialUri: initUri), isFalse);
    expect(isAllowedOneIdAuthWebUrl(Uri.parse('http://oneid.ciqtek.com/login'), authBaseUrl: gw, initialUri: initUri), isFalse);
    expect(isOneIdCallbackUri(Uri.parse('dshbots://oneid?status=ok')), isTrue);
    expect(isOneIdCallbackUri(Uri.parse('dshbots://other?status=ok')), isFalse);
  });

  test('refreshSession skips duplicate /auth/refresh for stale failedAccessToken and preserves session on transient errors', () async {
    final store = await storeWith([]);
    await store.write(OneIdAuthNotifier.accessTokenKey, 'stale-access-1');
    await store.write(OneIdAuthNotifier.refreshTokenKey, 'valid-refresh-1');

    final api = _FakeOneIdApi()
      ..nextMe = const OneIdMeResult(
        ok: true,
        statusCode: 200,
        user: OneIdUser(sub: 'emp-010', name: '林工'),
      )
      ..nextRefresh = const OneIdRefreshResult(
        ok: true,
        statusCode: 200,
        accessToken: 'fresh-access-2',
        refreshToken: 'fresh-refresh-2',
        user: OneIdUser(sub: 'emp-010', name: '林工'),
      );

    final container = ProviderContainer(
      overrides: [
        prefsProvider.overrideWithValue(store),
        secretsProvider.overrideWithValue(store),
        oneIdAuthBaseUrlProvider.overrideWithValue('https://gw.example.com/dshbots-gw'),
        oneIdAuthApiProvider.overrideWithValue(api),
        oneIdAuthLinkProvider.overrideWithValue(null),
      ],
    );
    addTearDown(container.dispose);

    container.read(oneIdAuthProvider);
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(container.read(oneIdAuthProvider).status, OneIdAuthStatus.authenticated);

    final notifier = container.read(oneIdAuthProvider.notifier);

    // 1. First caller rotates stale-access-1 -> fresh-access-2.
    final first = await notifier.refreshSession(failedAccessToken: 'stale-access-1');
    expect(first, OneIdRefreshOutcome.refreshed);
    expect(api.refreshCalls, 1);

    // 2. Late caller arriving with already-rotated stale-access-1 reuses fresh-access-2 without a 2nd /auth/refresh!
    final lateCaller = await notifier.refreshSession(failedAccessToken: 'stale-access-1');
    expect(lateCaller, OneIdRefreshOutcome.refreshed);
    expect(api.refreshCalls, 1);

    // 3. Transient 502 / network failure MUST NOT revoke Keychain tokens or close the gate.
    api.nextRefresh = const OneIdRefreshResult(ok: false, statusCode: 502, reason: 'oneid_unavailable');
    final transient502 = await notifier.refreshSession(failedAccessToken: 'fresh-access-2');
    expect(transient502, OneIdRefreshOutcome.transientError);
    expect(container.read(oneIdAuthProvider).status, OneIdAuthStatus.authenticated);
    expect(await store.read(OneIdAuthNotifier.accessTokenKey), 'fresh-access-2');
    expect(await store.read(OneIdAuthNotifier.refreshTokenKey), 'fresh-refresh-2');

    api.throwOnRefresh = true;
    final transientNet = await notifier.refreshSession(failedAccessToken: 'fresh-access-2');
    expect(transientNet, OneIdRefreshOutcome.transientError);
    expect(container.read(oneIdAuthProvider).status, OneIdAuthStatus.authenticated);
    expect(await store.read(OneIdAuthNotifier.refreshTokenKey), 'fresh-refresh-2');

    // 4. Genuine 403 user_disabled revokes session cleanly as error state.
    api
      ..throwOnRefresh = false
      ..nextRefresh = const OneIdRefreshResult(ok: false, statusCode: 403, reason: 'user_disabled');
    final disabled = await notifier.refreshSession(failedAccessToken: 'fresh-access-2');
    expect(disabled, OneIdRefreshOutcome.revoked);
    expect(container.read(oneIdAuthProvider).status, OneIdAuthStatus.error);
    expect(container.read(oneIdAuthProvider).message, contains('账号已停用'));
    expect(await store.read(OneIdAuthNotifier.accessTokenKey), isNull);
  });

  test('requestZhiyuSsoUrl handles 200, 401 single-flight refresh retry, 501 graceful null, and network errors without sign-out', () async {
    final store = await storeWith([]);
    await store.write(OneIdAuthNotifier.accessTokenKey, 'access-v1');
    await store.write(OneIdAuthNotifier.refreshTokenKey, 'refresh-v1');

    final api = _FakeOneIdApi()
      ..nextMe = const OneIdMeResult(
        ok: true,
        statusCode: 200,
        user: OneIdUser(sub: 'emp-020', name: '周工'),
      )
      ..nextRefresh = const OneIdRefreshResult(
        ok: true,
        statusCode: 200,
        accessToken: 'access-v2',
        refreshToken: 'refresh-v2',
        user: OneIdUser(sub: 'emp-020', name: '周工'),
      );

    final container = ProviderContainer(
      overrides: [
        prefsProvider.overrideWithValue(store),
        secretsProvider.overrideWithValue(store),
        oneIdAuthBaseUrlProvider.overrideWithValue('https://gw.example.com/dshbots-gw'),
        oneIdAuthApiProvider.overrideWithValue(api),
        oneIdAuthLinkProvider.overrideWithValue(null),
      ],
    );
    addTearDown(container.dispose);

    container.read(oneIdAuthProvider);
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(container.read(oneIdAuthProvider).status, OneIdAuthStatus.authenticated);

    final notifier = container.read(oneIdAuthProvider.notifier);

    // 1. 501 (not configured) returns null safely without refresh or logout.
    api.nextSsoTicket = const OneIdZhiyuSsoTicketResult(
      ok: false,
      statusCode: 501,
      reason: 'zhiyu_sso_not_configured',
    );
    expect(await notifier.requestZhiyuSsoUrl(), isNull);
    expect(api.refreshCalls, 0);
    expect(container.read(oneIdAuthProvider).status, OneIdAuthStatus.authenticated);

    // 2. Network exception returns null safely without refresh or logout.
    api.throwOnSsoTicket = true;
    expect(await notifier.requestZhiyuSsoUrl(), isNull);
    expect(api.refreshCalls, 0);
    expect(container.read(oneIdAuthProvider).status, OneIdAuthStatus.authenticated);
    api.throwOnSsoTicket = false;

    // 3. 401 triggers single-flight refreshSession and retries once with refreshed Bearer token.
    final expectedUri = Uri.parse('https://zhiyu.ciqtek.com/auth/oneid/mobile-sso?ticket=abc.def&return_to=%2Fm%2F%3Fbatch%3DZY-1');
    api.ssoTicketQueue.addAll([
      const OneIdZhiyuSsoTicketResult(ok: false, statusCode: 401, reason: 'session_expired'),
      OneIdZhiyuSsoTicketResult(ok: true, statusCode: 200, url: expectedUri, expiresInSec: 30),
    ]);
    final resolved = await notifier.requestZhiyuSsoUrl(returnTo: '/m/?batch=ZY-1');
    expect(resolved, expectedUri);
    expect(api.refreshCalls, 1);
    expect(api.ssoTicketRequests.last.accessToken, 'access-v2');
    expect(api.ssoTicketRequests.last.returnTo, '/m/?batch=ZY-1');
    expect(container.read(oneIdAuthProvider).status, OneIdAuthStatus.authenticated);

    // 4. Unsafe returnTo falls back to /m/ on client side too.
    api.nextSsoTicket = OneIdZhiyuSsoTicketResult(
      ok: true,
      statusCode: 200,
      url: Uri.parse('https://zhiyu.ciqtek.com/auth/oneid/mobile-sso?ticket=t2.s2&return_to=%2Fm%2F'),
      expiresInSec: 30,
    );
    final sanitized = await notifier.requestZhiyuSsoUrl(returnTo: '//evil.example.com');
    expect(sanitized, isNotNull);
    expect(api.ssoTicketRequests.last.returnTo, '/m/');
  });

  test('HttpOneIdAuthApi.requestZhiyuSsoTicket posts Bearer token and parses 200/501/non-HTTPS safely', () async {
    final seenRequests = <http.Request>[];
    final client = MockClient((req) async {
      seenRequests.add(req);
      if (req.headers['authorization'] == 'Bearer ok-token') {
        return http.Response(
          jsonEncode({
            'url': 'https://zhiyu.ciqtek.com/auth/oneid/mobile-sso?ticket=p.s&return_to=%2Fm%2F',
            'expiresInSec': 30,
          }),
          200,
          headers: {'content-type': 'application/json', 'cache-control': 'no-store'},
        );
      }
      if (req.headers['authorization'] == 'Bearer insecure-url') {
        return http.Response(
          jsonEncode({'url': 'http://zhiyu.ciqtek.com/auth/oneid/mobile-sso?ticket=p.s', 'expiresInSec': 30}),
          200,
        );
      }
      return http.Response(jsonEncode({'error': 'zhiyu_sso_not_configured'}), 501);
    });

    final httpApi = HttpOneIdAuthApi('https://gw.example.com/dshbots-gw/', client: client);
    final ok = await httpApi.requestZhiyuSsoTicket(accessToken: 'ok-token', returnTo: '/m/?batch=B1');
    expect(ok.ok, isTrue);
    expect(ok.statusCode, 200);
    expect(ok.expiresInSec, 30);
    expect(ok.url.toString(), 'https://zhiyu.ciqtek.com/auth/oneid/mobile-sso?ticket=p.s&return_to=%2Fm%2F');
    expect(seenRequests.first.method, 'POST');
    expect(seenRequests.first.url.toString(), 'https://gw.example.com/dshbots-gw/auth/zhiyu-sso-ticket');
    expect(jsonDecode(seenRequests.first.body), {'returnTo': '/m/?batch=B1'});

    final notConfigured = await httpApi.requestZhiyuSsoTicket(accessToken: 'other');
    expect(notConfigured.ok, isFalse);
    expect(notConfigured.statusCode, 501);
    expect(notConfigured.reason, 'zhiyu_sso_not_configured');

    final rejectedHttp = await httpApi.requestZhiyuSsoTicket(accessToken: 'insecure-url');
    expect(rejectedHttp.ok, isFalse);
    expect(rejectedHttp.reason, 'invalid_sso_url');
  });
}
