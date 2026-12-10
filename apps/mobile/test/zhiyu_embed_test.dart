import 'dart:io';

import 'package:dsh_bots/auth/oneid_auth.dart';
import 'package:dsh_bots/core/computer.dart';
import 'package:dsh_bots/core/resume_cache_manager.dart';
import 'package:dsh_bots/state/providers.dart';
import 'package:dsh_bots/state/recruiting_state.dart';
import 'package:dsh_bots/transport/link.dart';
import 'package:dsh_bots/ui/app.dart';
import 'package:dsh_bots/ui/webview_sso_helper.dart';
import 'package:dsh_bots/ui/zhiyu_embed_view.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'support.dart';

class _FakeZhiyuHostController implements ZhiyuWebHostController {
  final List<Uri> loaded = [];
  int reloads = 0;
  int goBacks = 0;
  int sessionClears = 0;
  bool canBack = false;

  @override
  Future<bool> canGoBack() async => canBack;

  @override
  Future<void> clearSession() async => sessionClears++;

  @override
  Future<void> goBack() async => goBacks++;

  @override
  Future<void> loadUrl(Uri uri) async => loaded.add(uri);

  @override
  Future<void> reload() async => reloads++;
}

class _FakeOneIdApi implements OneIdAuthApi {
  final List<String> logoutScopes = [];
  final List<({String accessToken, String returnTo})> ssoTicketRequests = [];
  final List<OneIdZhiyuSsoTicketResult> ssoTicketQueue = [];
  OneIdZhiyuSsoTicketResult nextSsoTicket =
      const OneIdZhiyuSsoTicketResult(ok: false, statusCode: 501, reason: 'zhiyu_sso_not_configured');
  OneIdRefreshResult nextRefresh = const OneIdRefreshResult(ok: false, statusCode: 401);
  int refreshCalls = 0;

  @override
  Future<OneIdPendingLogin> start({required String mode}) => throw UnimplementedError();

  @override
  Future<OneIdExchangeResult> exchange({required String loginId, required String pollToken}) => throw UnimplementedError();

  @override
  Future<OneIdMeResult> me(String accessToken) async =>
      const OneIdMeResult(ok: true, statusCode: 200, user: OneIdUser(sub: 'emp-101', name: '张HR'));

  @override
  Future<OneIdRefreshResult> refresh(String refreshToken) async {
    refreshCalls++;
    return nextRefresh;
  }

  @override
  Future<OneIdZhiyuSsoTicketResult> requestZhiyuSsoTicket({
    required String accessToken,
    String returnTo = '/m/',
  }) async {
    ssoTicketRequests.add((accessToken: accessToken, returnTo: returnTo));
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
  group('Zhiyu URL resolution & strict HTTPS navigation whitelist', () {
    test('resolveZhiyuWebUrl prefers explicit URL, falls back to AUTH_BASE_URL host, else empty', () {
      expect(
        resolveZhiyuWebUrl(explicitUrl: 'https://zhiyu.example.com/m/', authBaseUrl: 'https://gw.example.com/dshbots-gw'),
        'https://zhiyu.example.com/m/',
      );
      expect(
        resolveZhiyuWebUrl(explicitUrl: '', authBaseUrl: 'https://zhiyu.example.com/dshbots-gw'),
        'https://zhiyu.example.com/m/',
      );
      expect(resolveZhiyuWebUrl(explicitUrl: '', authBaseUrl: ''), '');
    });

    test('isAllowedZhiyuNavigationUrl permits only HTTPS configured host, OneID, and DingTalk OAuth domains', () {
      final base = Uri.parse('https://zhiyu.example.com/m/');

      // Allowed HTTPS targets
      expect(isAllowedZhiyuNavigationUrl(Uri.parse('https://zhiyu.example.com/m/?batch=ZY-1'), base), isTrue);
      expect(isAllowedZhiyuNavigationUrl(Uri.parse('https://oneid.ciqtek.com/oauth2/authorize'), base), isTrue);
      expect(isAllowedZhiyuNavigationUrl(Uri.parse('https://login.dingtalk.com/oauth2/auth'), base), isTrue);
      expect(isAllowedZhiyuNavigationUrl(Uri.parse('https://oapi.dingtalk.com/connect/qrconnect'), base), isTrue);
      expect(isAllowedZhiyuNavigationUrl(Uri.parse('https://open.dingtalk.com/sso'), base), isTrue);

      // Blocked: non-HTTPS, external domains, lookalikes, and dangerous schemes
      expect(isAllowedZhiyuNavigationUrl(Uri.parse('http://zhiyu.example.com/m/'), base), isFalse);
      expect(isAllowedZhiyuNavigationUrl(Uri.parse('javascript:alert(1)'), base), isFalse);
      expect(isAllowedZhiyuNavigationUrl(Uri.parse('file:///etc/passwd'), base), isFalse);
      expect(isAllowedZhiyuNavigationUrl(Uri.parse('https://evil.example.com/phish'), base), isFalse);
      expect(isAllowedZhiyuNavigationUrl(Uri.parse('https://oneid.ciqtek.com.evil.com/'), base), isFalse);
      expect(isAllowedZhiyuNavigationUrl(Uri.parse('https://sub.zhiyu.example.com/'), base), isFalse);
    });

    test('isAllowedDingTalkAuthLaunchUri permits only DingTalk SSO app-handoff schemes & safe DingTalk intent://', () {
      expect(isAllowedDingTalkAuthLaunchUri(Uri.parse('dingtalkclient://dingtalkclient/action/open_oauth')), isTrue);
      expect(isAllowedDingTalkAuthLaunchUri(Uri.parse('dingtalk://dingtalkclient/page/link')), isTrue);
      expect(isAllowedDingTalkAuthLaunchUri(Uri.parse('weixin://dl/chat')), isFalse);
      expect(isAllowedDingTalkAuthLaunchUri(Uri.parse('javascript:alert(1)')), isFalse);
      expect(isAllowedDingTalkAuthLaunchUri(Uri.parse('https://login.dingtalk.com/')), isFalse);

      // Valid Android intent:// targeting com.alibaba.android.rimet with dingtalkclient/dingtalk scheme
      final validClientIntent = Uri.parse(
        'intent://dingtalkclient/action/open_oauth?client_id=ding123&redirect_uri=https%3A%2F%2Foneid.ciqtek.com%2Fcb'
        '#Intent;scheme=dingtalkclient;package=com.alibaba.android.rimet;S.browser_fallback_url=https%3A%2F%2Flogin.dingtalk.com;end',
      );
      expect(isAllowedDingTalkAuthLaunchUri(validClientIntent), isTrue);
      final parsedClient = parseAllowedDingTalkIntentUri(validClientIntent);
      expect(parsedClient, isNotNull);
      expect(parsedClient!.scheme, 'dingtalkclient');
      expect(parsedClient.packageName, kDingTalkAndroidPackage);
      expect(
        rewriteDingTalkIntentToSchemeUri(validClientIntent).toString(),
        'dingtalkclient://dingtalkclient/action/open_oauth?client_id=ding123&redirect_uri=https%3A%2F%2Foneid.ciqtek.com%2Fcb',
      );

      final validDingTalkIntent = Uri.parse(
        'intent://dingtalkclient/page/link?url=https%3A%2F%2Ffoo#Intent;scheme=dingtalk;package=COM.ALIBABA.ANDROID.RIMET;end',
      );
      expect(isAllowedDingTalkAuthLaunchUri(validDingTalkIntent), isTrue);
      expect(
        rewriteDingTalkIntentToSchemeUri(validDingTalkIntent).toString(),
        'dingtalk://dingtalkclient/page/link?url=https%3A%2F%2Ffoo',
      );

      final validOmittedSchemeIntent = Uri.parse(
        'intent://dingtalkclient/action/open_oauth?state=abc#Intent;package=com.alibaba.android.rimet;end',
      );
      expect(isAllowedDingTalkAuthLaunchUri(validOmittedSchemeIntent), isTrue);
      expect(
        rewriteDingTalkIntentToSchemeUri(validOmittedSchemeIntent).toString(),
        'dingtalkclient://dingtalkclient/action/open_oauth?state=abc',
      );

      // Blocked malicious/non-DingTalk intent:// URIs
      final blockedIntents = [
        'intent://evil.example.com/phish#Intent;scheme=https;package=com.evil.app;end',
        'intent://dingtalkclient/action/open_oauth#Intent;scheme=dingtalkclient;package=com.evil.app;end',
        'intent://dingtalkclient/action/open_oauth#Intent;scheme=dingtalkclient;end',
        'intent://evil.example.com/phish#Intent;scheme=https;package=com.alibaba.android.rimet;end',
        'intent://dingtalkclient/action/open_oauth#Intent;scheme=dingtalkclient;package=com.alibaba.android.rimet;component=com.alibaba.android.rimet/.InternalActivity;end',
        'intent://dingtalkclient/action/open_oauth#Intent;scheme=dingtalkclient;package=com.alibaba.android.rimet;SEL;package=com.evil.app;end',
        'intent://dingtalkclient/action/open_oauth#Intent;scheme=dingtalkclient;package=com.alibaba.android.rimet;package=com.evil.app;end',
        'intent://dingtalkclient/action/open_oauth#Intent;scheme=dingtalkclient;package=com.alibaba.android.rimet;action=android.intent.action.SEND;end',
        'intent://dingtalkclient/action/open_oauth#Intent;package=com.alibaba.android.rimet;launchFlags=0x00000001;end',
        'intent://dingtalkclient/action/open_oauth',
      ];
      for (final raw in blockedIntents) {
        final uri = Uri.parse(raw);
        expect(isAllowedDingTalkAuthLaunchUri(uri), isFalse, reason: 'Expected blocked: $raw');
        expect(parseAllowedDingTalkIntentUri(uri), isNull, reason: 'Expected null parse: $raw');
        expect(rewriteDingTalkIntentToSchemeUri(uri), isNull, reason: 'Expected null rewrite: $raw');
      }
    });

    test('launchDingTalkAuthUri prefers Android native launcher and falls back safely to normalized scheme URI', () async {
      final validIntent = Uri.parse(
        'intent://dingtalkclient/action/open_oauth?client_id=1#Intent;scheme=dingtalkclient;package=com.alibaba.android.rimet;end',
      );
      final nativeCalls = <String>[];
      final externalCalls = <Uri>[];

      // 1. Android native launcher succeeds -> does not call external url_launcher
      final okNative = await launchDingTalkAuthUri(
        validIntent,
        isAndroidOverride: true,
        nativeAndroidLauncher: (url) async {
          nativeCalls.add(url);
          return true;
        },
        externalUrlLauncher: (uri) async {
          externalCalls.add(uri);
          return true;
        },
      );
      expect(okNative, isTrue);
      expect(nativeCalls, [validIntent.toString()]);
      expect(externalCalls, isEmpty);

      // 2. Android native launcher returns false -> falls back to url_launcher with normalized dingtalkclient:// URI
      nativeCalls.clear();
      final okFallback = await launchDingTalkAuthUri(
        validIntent,
        isAndroidOverride: true,
        nativeAndroidLauncher: (url) async {
          nativeCalls.add(url);
          return false;
        },
        externalUrlLauncher: (uri) async {
          externalCalls.add(uri);
          return true;
        },
      );
      expect(okFallback, isTrue);
      expect(nativeCalls, [
        validIntent.toString(),
        'dingtalkclient://dingtalkclient/action/open_oauth?client_id=1',
      ]);
      expect(externalCalls.map((u) => u.toString()).toList(), [
        'dingtalkclient://dingtalkclient/action/open_oauth?client_id=1',
      ]);

      // 3. Non-Android (iOS) skips Android native channel and launches normalized URI directly
      nativeCalls.clear();
      externalCalls.clear();
      final okIos = await launchDingTalkAuthUri(
        Uri.parse('dingtalk://dingtalkclient/page/link?url=test'),
        isAndroidOverride: false,
        nativeAndroidLauncher: (url) async {
          nativeCalls.add(url);
          return true;
        },
        externalUrlLauncher: (uri) async {
          externalCalls.add(uri);
          return true;
        },
      );
      expect(okIos, isTrue);
      expect(nativeCalls, isEmpty);
      expect(externalCalls.map((u) => u.toString()).toList(), ['dingtalk://dingtalkclient/page/link?url=test']);

      // 4. Disallowed intent:// is strictly rejected without invoking any launcher
      nativeCalls.clear();
      externalCalls.clear();
      final blocked = await launchDingTalkAuthUri(
        Uri.parse('intent://evil.example.com#Intent;scheme=https;package=com.evil.app;end'),
        isAndroidOverride: true,
        nativeAndroidLauncher: (url) async {
          nativeCalls.add(url);
          return true;
        },
        externalUrlLauncher: (uri) async {
          externalCalls.add(uri);
          return true;
        },
      );
      expect(blocked, isFalse);
      expect(nativeCalls, isEmpty);
      expect(externalCalls, isEmpty);
    });
  });

  testWidgets('E-MC-06: desktop offline still allows 1-tap switch to 24x7 Zhiyu and blocks unauthorized links', (tester) async {
    const c = Computer(id: 'c1', name: 'RD Mac', kind: ComputerKind.tailscale, host: 'gw.example.com', port: 443);
    final m = await storeWith([c]);
    final fakeCtrl = _FakeZhiyuHostController();
    void Function(Uri)? triggerBlocked;

    tester.view.physicalSize = const Size(1170, 2532);
    tester.view.devicePixelRatio = 3;
    addTearDown(tester.view.reset);

    await tester.pumpWidget(ProviderScope(
      retry: (_, _) => null,
      overrides: [
        prefsProvider.overrideWithValue(m),
        secretsProvider.overrideWithValue(m),
        connectorProvider.overrideWithValue((computer, store) async {
          throw const ConnectError(ConnectStep.tailscaleUnreachable, {'host': 'gw.example.com', 'port': '443'});
        }),
        zhiyuWebUrlProvider.overrideWithValue('https://zhiyu.example.com/m/'),
        zhiyuWebHostBuilderProvider.overrideWithValue(
          (
            context, {
            required initialUri,
            required configuredBase,
            required onControllerReady,
            required onUrlChanged,
            required onProgressChanged,
            required onBlockedNavigation,
            required onLoadError,
          }) {
            onControllerReady(fakeCtrl);
            triggerBlocked = onBlockedNavigation;
            return Center(child: Text('WEBVIEW:${initialUri.toString()}'));
          },
        ),
      ],
      child: const DshBotsApp(),
    ));
    await settle(tester);

    // Tap Tab 2 (Calibration)
    await tester.tap(find.text('Calibration'));
    await settle(tester);

    // Offline card is displayed with primary CTA to open Zhiyu 24x7
    expect(find.textContaining('RD Mac'), findsWidgets);
    expect(find.text('Open Zhiyu for pushed resumes (24×7)'), findsOneWidget);

    // Tap primary CTA -> switches directly to Zhiyu segment (compact 24x7 dot, no verbose pill or URL bar)
    await tester.tap(find.text('Open Zhiyu for pushed resumes (24×7)'));
    await settle(tester);
    expect(find.byKey(const Key('zhiyu_direct_status_dot')), findsOneWidget);
    expect(find.byTooltip('24×7 Direct'), findsOneWidget);
    expect(find.text('24×7 Direct'), findsNothing);
    expect(find.text('WEBVIEW:https://zhiyu.example.com/m/'), findsOneWidget);

    // Simulate non-whitelisted navigation -> SnackBar warning appears
    triggerBlocked?.call(Uri.parse('https://malicious.example.org/export'));
    await settle(tester);
    expect(find.textContaining('malicious.example.org'), findsOneWidget);

    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('Zhiyu unconfigured URL renders graceful fallback without crashing', (tester) async {
    const c = Computer(id: 'c1', name: 'HR Mac', kind: ComputerKind.tailscale, host: 'gw.example.com', port: 443);
    final m = await storeWith([c]);
    final api = FakeApi(sampleState());
    api.gets['recruiting/batches'] = () => {'ok': true, 'data': {'batches': []}};

    tester.view.physicalSize = const Size(1170, 2532);
    tester.view.devicePixelRatio = 3;
    addTearDown(tester.view.reset);

    await tester.pumpWidget(ProviderScope(
      retry: (_, _) => null,
      overrides: [
        prefsProvider.overrideWithValue(m),
        secretsProvider.overrideWithValue(m),
        connectorProvider.overrideWithValue((computer, store) async => FakeLink(api)),
        zhiyuWebUrlProvider.overrideWithValue(''),
      ],
      child: const DshBotsApp(),
    ));
    await settle(tester);

    await tester.tap(find.text('Calibration'));
    await settle(tester);
    await tester.tap(find.text('Zhiyu'));
    await settle(tester);

    expect(find.text('Zhiyu workbench URL not configured'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('OneID logout wipes both sandbox resume cache and Zhiyu WebView session', (tester) async {
    final tempDir = Directory.systemTemp.createTempSync('dsh_zhiyu_logout_test_');
    addTearDown(() {
      if (tempDir.existsSync()) tempDir.deleteSync(recursive: true);
    });
    final cacheMgr = ResumeCacheManager(tempDirProvider: () async => tempDir);
    // Seed a cached resume file inside recruiting_secure_cache
    final cacheDir = Directory('${tempDir.path}${Platform.pathSeparator}${ResumeCacheManager.cacheDirName}')..createSync(recursive: true);
    File('${cacheDir.path}${Platform.pathSeparator}secret.bin').writeAsBytesSync([1, 2, 3, 4]);
    expect(await cacheMgr.cachedFileCount(), 1);

    var webViewCleared = 0;
    const c = Computer(id: 'c1', name: 'HR Mac', kind: ComputerKind.tailscale, host: 'gw.example.com', port: 443);
    final store = await storeWith([c]);
    await store.write(OneIdAuthNotifier.accessTokenKey, 'active-token');
    await store.write(OneIdAuthNotifier.refreshTokenKey, 'active-refresh');
    final oneIdApi = _FakeOneIdApi();
    final fakeHarness = FakeApi(sampleState());

    await tester.pumpWidget(ProviderScope(
      retry: (_, _) => null,
      overrides: [
        prefsProvider.overrideWithValue(store),
        secretsProvider.overrideWithValue(store),
        connectorProvider.overrideWithValue((computer, s) async => FakeLink(fakeHarness)),
        oneIdAuthBaseUrlProvider.overrideWithValue('https://gw.example.com/dshbots-gw'),
        oneIdAuthApiProvider.overrideWithValue(oneIdApi),
        resumeCacheManagerProvider.overrideWithValue(cacheMgr),
        zhiyuSessionCleanerProvider.overrideWithValue(() async {
          webViewCleared++;
        }),
      ],
      child: const DshBotsApp(),
    ));
    await settle(tester);

    // Trigger global logout via More tab
    await tester.tap(find.text('More'));
    await settle(tester);
    await tester.drag(find.byType(ListView).last, const Offset(0, -300));
    await settle(tester);
    await tester.tap(find.text('全局退出（含 OneID）'));
    await settle(tester);
    await tester.tap(find.widgetWithText(FilledButton, '全局退出'));
    await settle(tester);

    expect(oneIdApi.logoutScopes, ['global']);
    expect(webViewCleared, greaterThanOrEqualTo(1));
    expect(await cacheMgr.cachedFileCount(), 0);

    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('RecruitingHubTab lazy-mounts ZhiyuEmbedView only on Zhiyu segment and keeps it alive afterwards', (tester) async {
    const c = Computer(id: 'c1', name: 'HR Mac', kind: ComputerKind.tailscale, host: 'gw.example.com', port: 443);
    final m = await storeWith([c]);
    final api = FakeApi(sampleState());
    api.gets['recruiting/batches'] = () => {'ok': true, 'data': {'batches': []}};
    final fakeCtrl = _FakeZhiyuHostController();
    var webHostCreateCount = 0;

    tester.view.physicalSize = const Size(1170, 2532);
    tester.view.devicePixelRatio = 3;
    addTearDown(tester.view.reset);

    await tester.pumpWidget(ProviderScope(
      retry: (_, _) => null,
      overrides: [
        prefsProvider.overrideWithValue(m),
        secretsProvider.overrideWithValue(m),
        connectorProvider.overrideWithValue((computer, store) async => FakeLink(api)),
        zhiyuWebUrlProvider.overrideWithValue('https://zhiyu.example.com/m/'),
        zhiyuWebHostBuilderProvider.overrideWithValue(
          (
            context, {
            required initialUri,
            required configuredBase,
            required onControllerReady,
            required onUrlChanged,
            required onProgressChanged,
            required onBlockedNavigation,
            required onLoadError,
          }) {
            return _CountingZhiyuHost(
              onInit: () {
                webHostCreateCount++;
                onControllerReady(fakeCtrl);
              },
              label: 'LAZY_ZHIYU:${initialUri.toString()}',
            );
          },
        ),
      ],
      child: const DshBotsApp(),
    ));
    await settle(tester);

    // 1. Entering Tab 2 (Calibration) MUST NOT mount ZhiyuEmbedView or its WebView!
    await tester.tap(find.text('Calibration'));
    await settle(tester);
    expect(find.byType(ZhiyuEmbedView), findsNothing);
    expect(webHostCreateCount, 0);

    // 2. Switching to Zhiyu mounts ZhiyuEmbedView with isVisible = true.
    await tester.tap(find.text('Zhiyu'));
    await settle(tester);
    expect(find.byType(ZhiyuEmbedView), findsOneWidget);
    expect(tester.widget<ZhiyuEmbedView>(find.byType(ZhiyuEmbedView)).isVisible, isTrue);
    expect(webHostCreateCount, 1);

    // 3. Switching back to Calibration keeps ZhiyuEmbedView alive in IndexedStack with isVisible = false.
    await tester.tap(find.text('Calibration').first);
    await settle(tester);
    final hiddenFinder = find.byType(ZhiyuEmbedView, skipOffstage: false);
    expect(hiddenFinder, findsOneWidget);
    expect(tester.widget<ZhiyuEmbedView>(hiddenFinder).isVisible, isFalse);
    expect(webHostCreateCount, 1);

    // 4. Returning to Zhiyu reuses the already-mounted instance without recreating it.
    await tester.tap(find.text('Zhiyu'));
    await settle(tester);
    expect(tester.widget<ZhiyuEmbedView>(find.byType(ZhiyuEmbedView)).isVisible, isTrue);
    expect(webHostCreateCount, 1);

    await tester.pumpWidget(const SizedBox());
  });

  group('OneID callback JSON error detection & Zhiyu WebView recovery', () {
    test('parseOneIdCallbackJsonError parses Android quoted & raw transaction cookie JSON errors', () {
      const rawJson = '{"error":"invalid_request","error_description":"认证事务 Cookie 为必填参数"}';
      const androidQuoted = '"{\\"error\\":\\"invalid_request\\",\\"error_description\\":\\"认证事务 Cookie 为必填参数\\"}"';

      for (final sample in [rawJson, androidQuoted]) {
        final parsed = parseOneIdCallbackJsonError(sample);
        expect(parsed, isNotNull);
        expect(parsed!.error, 'invalid_request');
        expect(parsed.errorDescription, '认证事务 Cookie 为必填参数');
        expect(parsed.isRecoverableTransactionError, isTrue);
        expect(parsed.displayMessage, contains('认证事务 Cookie 为必填参数'));
        expect(parsed.displayMessage, isNot(contains('{"error"')));
      }

      expect(parseOneIdCallbackJsonError('<html><body>Login</body></html>'), isNull);
      expect(parseOneIdCallbackJsonError('{"ok":true}'), isNull);
      expect(parseOneIdCallbackJsonError(null), isNull);

      expect(
        isOneIdAuthCallbackUri(Uri.parse('https://oneid.ciqtek.com/auth/dingtalk/callback?authCode=123')),
        isTrue,
      );
      expect(
        isOneIdAuthCallbackUri(Uri.parse('https://oneid.ciqtek.com/oauth2/authorize')),
        isFalse,
      );
      expect(
        isOneIdAuthCallbackUri(Uri.parse('https://evil.example.com/auth/dingtalk/callback')),
        isFalse,
      );
    });

    testWidgets('ZhiyuEmbedView shows upgrade SSO tip on auth host, clears after returning, and restarts home on callback error retry', (tester) async {
      const c = Computer(id: 'c1', name: 'HR Mac', kind: ComputerKind.tailscale, host: 'gw.example.com', port: 443);
      final store = await storeWith([c]);
      await store.write(OneIdAuthNotifier.accessTokenKey, 'restored-v120-token');
      await store.write(OneIdAuthNotifier.refreshTokenKey, 'restored-v120-refresh');
      final fakeCtrl = _FakeZhiyuHostController();
      final oneIdApi = _FakeOneIdApi();
      final fakeHarness = FakeApi(sampleState());
      fakeHarness.gets['recruiting/batches'] = () => {'ok': true, 'data': {'batches': []}};

      void Function(Uri)? emitUrlChanged;
      void Function(String)? emitLoadError;

      tester.view.physicalSize = const Size(1170, 2532);
      tester.view.devicePixelRatio = 3;
      addTearDown(tester.view.reset);

      await tester.pumpWidget(ProviderScope(
        retry: (_, _) => null,
        overrides: [
          prefsProvider.overrideWithValue(store),
          secretsProvider.overrideWithValue(store),
          connectorProvider.overrideWithValue((computer, s) async => FakeLink(fakeHarness)),
          oneIdAuthBaseUrlProvider.overrideWithValue('https://gw.example.com/dshbots-gw'),
          oneIdAuthApiProvider.overrideWithValue(oneIdApi),
          oneIdAuthLinkProvider.overrideWithValue(null),
          zhiyuWebUrlProvider.overrideWithValue('https://zhiyu.example.com/m/'),
          zhiyuWebHostBuilderProvider.overrideWithValue(
            (
              context, {
              required initialUri,
              required configuredBase,
              required onControllerReady,
              required onUrlChanged,
              required onProgressChanged,
              required onBlockedNavigation,
              required onLoadError,
            }) {
              onControllerReady(fakeCtrl);
              emitUrlChanged = onUrlChanged;
              emitLoadError = onLoadError;
              return Center(child: Text('ZHIYU_RECOVERY_HOST:${initialUri.toString()}'));
            },
          ),
        ],
        child: const DshBotsApp(),
      ));
      await settle(tester);

      // Navigate to Tab 2 (Calibration) -> Zhiyu segment
      await tester.tap(find.text('Calibration'));
      await settle(tester);
      await tester.tap(find.text('Zhiyu'));
      await settle(tester);

      // 1. Upgraded session has webViewSsoSeeded == false; redirecting to oneid.ciqtek.com shows tip banner.
      emitUrlChanged!(Uri.parse('https://oneid.ciqtek.com/auth/dingtalk/callback?authCode=abc'));
      await settle(tester);
      expect(find.byKey(const Key('zhiyu_webview_sso_tip_banner')), findsOneWidget);

      // 2. Callback JSON error triggers friendly error view; tapping Retry restarts from Zhiyu home URL
      //    (NOT reloading the broken /auth/dingtalk/callback URL!).
      emitLoadError!('国仪 OneID 认证回调异常（认证事务 Cookie 为必填参数），请点击重试重新发起登录。');
      await settle(tester);
      expect(find.textContaining('认证事务 Cookie 为必填参数'), findsOneWidget);
      await tester.tap(find.byType(FilledButton).last);
      await settle(tester);
      expect(fakeCtrl.reloads, 0);
      expect(fakeCtrl.loaded.last.toString(), 'https://zhiyu.example.com/m/');

      // 3. After completing login and returning to zhiyu.example.com/m/, webViewSsoSeeded is recorded.
      emitUrlChanged!(Uri.parse('https://zhiyu.example.com/m/'));
      await settle(tester);
      expect(find.byKey(const Key('zhiyu_webview_sso_tip_banner')), findsNothing);
      expect(await store.read(OneIdAuthNotifier.webViewSsoSeededKey), '1');

      await tester.pumpWidget(const SizedBox());
    });
  });

  group('Zhiyu one-time mobile SSO ticket passthrough & expiry recovery', () {
    test('isZhiyuSessionExpiredAuthUri and formatZhiyuDisplayUrl match spec & mask ticket', () {
      final base = Uri.parse('https://zhiyu.ciqtek.com/m/');
      expect(
        isZhiyuSessionExpiredAuthUri(Uri.parse('https://oneid.ciqtek.com/oauth2/authorize?client_id=zy'), base),
        isTrue,
      );
      expect(
        isZhiyuSessionExpiredAuthUri(Uri.parse('https://zhiyu.ciqtek.com/auth/oneid/start?return_to=%2Fm%2F'), base),
        isTrue,
      );
      expect(
        isZhiyuSessionExpiredAuthUri(Uri.parse('https://oneid.ciqtek.com/auth/dingtalk/callback?code=1'), base),
        isFalse,
      );
      expect(
        isZhiyuSessionExpiredAuthUri(Uri.parse('https://zhiyu.ciqtek.com/auth/oneid/mobile-sso?ticket=a.b'), base),
        isFalse,
      );
      expect(
        isZhiyuSessionExpiredAuthUri(Uri.parse('https://evil.example.com/auth/oneid/start'), base),
        isFalse,
      );
      expect(
        formatZhiyuDisplayUrl(Uri.parse('https://zhiyu.ciqtek.com/auth/oneid/mobile-sso?ticket=secret.sig&return_to=%2Fm%2F')),
        'zhiyu.ciqtek.com/auth/oneid/mobile-sso',
      );
      expect(
        formatZhiyuDisplayUrl(Uri.parse('https://zhiyu.ciqtek.com/m/?batch=ZY-88')),
        'zhiyu.ciqtek.com/m/?batch=ZY-88',
      );
    });

    testWidgets('First-open Zhiyu prefers one-time SSO ticket URL and masks ticket in address pill', (tester) async {
      const c = Computer(id: 'c1', name: 'HR Mac', kind: ComputerKind.tailscale, host: 'gw.example.com', port: 443);
      final store = await storeWith([c]);
      await store.write(OneIdAuthNotifier.accessTokenKey, 'active-token-1');
      await store.write(OneIdAuthNotifier.refreshTokenKey, 'active-refresh-1');

      final ssoUri = Uri.parse(
        'https://zhiyu.example.com/auth/oneid/mobile-sso?ticket=eyJ2IjoxfQ.sig123&return_to=%2Fm%2F',
      );
      final oneIdApi = _FakeOneIdApi()
        ..nextSsoTicket = OneIdZhiyuSsoTicketResult(ok: true, statusCode: 200, url: ssoUri, expiresInSec: 30);
      final fakeCtrl = _FakeZhiyuHostController();
      final fakeHarness = FakeApi(sampleState());
      fakeHarness.gets['recruiting/batches'] = () => {'ok': true, 'data': {'batches': []}};

      Uri? mountedInitialUri;
      void Function(Uri)? emitUrlChanged;

      tester.view.physicalSize = const Size(1170, 2532);
      tester.view.devicePixelRatio = 3;
      addTearDown(tester.view.reset);

      await tester.pumpWidget(ProviderScope(
        retry: (_, _) => null,
        overrides: [
          prefsProvider.overrideWithValue(store),
          secretsProvider.overrideWithValue(store),
          connectorProvider.overrideWithValue((computer, s) async => FakeLink(fakeHarness)),
          oneIdAuthBaseUrlProvider.overrideWithValue('https://gw.example.com/dshbots-gw'),
          oneIdAuthApiProvider.overrideWithValue(oneIdApi),
          oneIdAuthLinkProvider.overrideWithValue(null),
          zhiyuWebUrlProvider.overrideWithValue('https://zhiyu.example.com/m/'),
          zhiyuWebHostBuilderProvider.overrideWithValue(
            (
              context, {
              required initialUri,
              required configuredBase,
              required onControllerReady,
              required onUrlChanged,
              required onProgressChanged,
              required onBlockedNavigation,
              required onLoadError,
            }) {
              mountedInitialUri = initialUri;
              onControllerReady(fakeCtrl);
              emitUrlChanged = onUrlChanged;
              return const Center(child: Text('ZHIYU_SSO_HOST'));
            },
          ),
        ],
        child: const DshBotsApp(),
      ));
      await settle(tester);

      await tester.tap(find.text('Calibration'));
      await settle(tester);
      await tester.tap(find.text('Zhiyu'));
      await settle(tester);

      expect(oneIdApi.ssoTicketRequests.length, 1);
      expect(oneIdApi.ssoTicketRequests.single.accessToken, 'active-token-1');
      expect(oneIdApi.ssoTicketRequests.single.returnTo, '/m/');
      expect(mountedInitialUri, ssoUri);
      // Ticket query string MUST never be shown in the address bar pill.
      expect(find.textContaining('eyJ2IjoxfQ'), findsNothing);

      // Once Zhiyu drops cookie and redirects to /m/, webViewSsoSeeded is recorded.
      emitUrlChanged!(Uri.parse('https://zhiyu.example.com/m/'));
      await settle(tester);
      expect(await store.read(OneIdAuthNotifier.webViewSsoSeededKey), '1');

      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('501 sso-not-configured gracefully falls back to direct /m/ without signing out', (tester) async {
      const c = Computer(id: 'c1', name: 'HR Mac', kind: ComputerKind.tailscale, host: 'gw.example.com', port: 443);
      final store = await storeWith([c]);
      await store.write(OneIdAuthNotifier.accessTokenKey, 'active-token-501');
      await store.write(OneIdAuthNotifier.refreshTokenKey, 'active-refresh-501');

      final oneIdApi = _FakeOneIdApi()
        ..nextSsoTicket = const OneIdZhiyuSsoTicketResult(
          ok: false,
          statusCode: 501,
          reason: 'zhiyu_sso_not_configured',
        );
      final fakeCtrl = _FakeZhiyuHostController();
      final fakeHarness = FakeApi(sampleState());
      fakeHarness.gets['recruiting/batches'] = () => {'ok': true, 'data': {'batches': []}};

      Uri? mountedInitialUri;

      tester.view.physicalSize = const Size(1170, 2532);
      tester.view.devicePixelRatio = 3;
      addTearDown(tester.view.reset);

      await tester.pumpWidget(ProviderScope(
        retry: (_, _) => null,
        overrides: [
          prefsProvider.overrideWithValue(store),
          secretsProvider.overrideWithValue(store),
          connectorProvider.overrideWithValue((computer, s) async => FakeLink(fakeHarness)),
          oneIdAuthBaseUrlProvider.overrideWithValue('https://gw.example.com/dshbots-gw'),
          oneIdAuthApiProvider.overrideWithValue(oneIdApi),
          oneIdAuthLinkProvider.overrideWithValue(null),
          zhiyuWebUrlProvider.overrideWithValue('https://zhiyu.example.com/m/'),
          zhiyuWebHostBuilderProvider.overrideWithValue(
            (
              context, {
              required initialUri,
              required configuredBase,
              required onControllerReady,
              required onUrlChanged,
              required onProgressChanged,
              required onBlockedNavigation,
              required onLoadError,
            }) {
              mountedInitialUri = initialUri;
              onControllerReady(fakeCtrl);
              return const Center(child: Text('ZHIYU_501_FALLBACK'));
            },
          ),
        ],
        child: const DshBotsApp(),
      ));
      await settle(tester);

      await tester.tap(find.text('Calibration'));
      await settle(tester);
      await tester.tap(find.text('Zhiyu'));
      await settle(tester);

      expect(oneIdApi.ssoTicketRequests.length, 1);
      expect(oneIdApi.refreshCalls, 0);
      expect(mountedInitialUri.toString(), 'https://zhiyu.example.com/m/');
      expect(await store.read(OneIdAuthNotifier.accessTokenKey), 'active-token-501');

      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('401 on SSO ticket refreshes session once and retries; expired WebView session auto-renews with 15s anti-loop cooldown', (tester) async {
      const c = Computer(id: 'c1', name: 'HR Mac', kind: ComputerKind.tailscale, host: 'gw.example.com', port: 443);
      final store = await storeWith([c]);
      await store.write(OneIdAuthNotifier.accessTokenKey, 'stale-token-1');
      await store.write(OneIdAuthNotifier.refreshTokenKey, 'valid-refresh-1');

      final ssoUri1 = Uri.parse('https://zhiyu.example.com/auth/oneid/mobile-sso?ticket=t1.s1&return_to=%2Fm%2F');
      final ssoUri2 = Uri.parse('https://zhiyu.example.com/auth/oneid/mobile-sso?ticket=t2.s2&return_to=%2Fm%2F');
      final ssoUri3 = Uri.parse(
        'https://zhiyu.example.com/auth/oneid/mobile-sso?ticket=t3.s3&return_to=%2Fm%2F%3Fbatch%3DZY-9',
      );

      final oneIdApi = _FakeOneIdApi()
        ..nextRefresh = const OneIdRefreshResult(
          ok: true,
          statusCode: 200,
          accessToken: 'refreshed-token-2',
          refreshToken: 'refreshed-refresh-2',
          user: OneIdUser(sub: 'emp-101', name: '张HR'),
        );
      oneIdApi.ssoTicketQueue.addAll([
        const OneIdZhiyuSsoTicketResult(ok: false, statusCode: 401, reason: 'session_expired'),
        OneIdZhiyuSsoTicketResult(ok: true, statusCode: 200, url: ssoUri1, expiresInSec: 30),
        OneIdZhiyuSsoTicketResult(ok: true, statusCode: 200, url: ssoUri2, expiresInSec: 30),
        OneIdZhiyuSsoTicketResult(ok: true, statusCode: 200, url: ssoUri3, expiresInSec: 30),
      ]);

      var fakeNow = DateTime(2026, 12, 10, 12, 0, 0);
      final fakeCtrl = _FakeZhiyuHostController();
      final fakeHarness = FakeApi(sampleState());
      fakeHarness.gets['recruiting/batches'] = () => {'ok': true, 'data': {'batches': []}};

      Uri? mountedInitialUri;
      void Function(Uri)? emitUrlChanged;

      tester.view.physicalSize = const Size(1170, 2532);
      tester.view.devicePixelRatio = 3;
      addTearDown(tester.view.reset);

      await tester.pumpWidget(ProviderScope(
        retry: (_, _) => null,
        overrides: [
          prefsProvider.overrideWithValue(store),
          secretsProvider.overrideWithValue(store),
          connectorProvider.overrideWithValue((computer, s) async => FakeLink(fakeHarness)),
          oneIdAuthBaseUrlProvider.overrideWithValue('https://gw.example.com/dshbots-gw'),
          oneIdAuthApiProvider.overrideWithValue(oneIdApi),
          oneIdAuthLinkProvider.overrideWithValue(null),
          zhiyuClockProvider.overrideWithValue(() => fakeNow),
          zhiyuWebUrlProvider.overrideWithValue('https://zhiyu.example.com/m/'),
          zhiyuWebHostBuilderProvider.overrideWithValue(
            (
              context, {
              required initialUri,
              required configuredBase,
              required onControllerReady,
              required onUrlChanged,
              required onProgressChanged,
              required onBlockedNavigation,
              required onLoadError,
            }) {
              mountedInitialUri = initialUri;
              onControllerReady(fakeCtrl);
              emitUrlChanged = onUrlChanged;
              return const Center(child: Text('ZHIYU_RECOVERY_LOOP_GUARD'));
            },
          ),
        ],
        child: const DshBotsApp(),
      ));
      await settle(tester);

      // 1. Initial open hits 401 -> refreshes token once -> retries with refreshed-token-2 -> mounts ssoUri1!
      await tester.tap(find.text('Calibration'));
      await settle(tester);
      await tester.tap(find.text('Zhiyu'));
      await settle(tester);

      expect(oneIdApi.refreshCalls, 1);
      expect(oneIdApi.ssoTicketRequests.length, 2);
      expect(oneIdApi.ssoTicketRequests[0].accessToken, 'stale-token-1');
      expect(oneIdApi.ssoTicketRequests[1].accessToken, 'refreshed-token-2');
      expect(mountedInitialUri, ssoUri1);

      // 2. Immediate redirect to oneid.ciqtek.com/oauth2/authorize within 15s cooldown MUST NOT loop!
      fakeNow = fakeNow.add(const Duration(seconds: 5));
      emitUrlChanged!(Uri.parse('https://oneid.ciqtek.com/oauth2/authorize?client_id=zy'));
      await settle(tester);
      expect(oneIdApi.ssoTicketRequests.length, 2);
      expect(fakeCtrl.loaded, isEmpty);

      // 3. After >=15s cooldown, session expiry redirect to oneid.ciqtek.com/oauth2/authorize silently recovers!
      fakeNow = fakeNow.add(const Duration(seconds: 15));
      emitUrlChanged!(Uri.parse('https://oneid.ciqtek.com/oauth2/authorize?client_id=zy'));
      await settle(tester);
      expect(oneIdApi.ssoTicketRequests.length, 3);
      expect(fakeCtrl.loaded, [ssoUri2]);

      // 4. Another immediate redirect to /auth/oneid/start within 15s cooldown is suppressed (anti-loop)!
      fakeNow = fakeNow.add(const Duration(seconds: 10));
      emitUrlChanged!(Uri.parse('https://zhiyu.example.com/auth/oneid/start?return_to=%2Fm%2F%3Fbatch%3DZY-9'));
      await settle(tester);
      expect(oneIdApi.ssoTicketRequests.length, 3);
      expect(fakeCtrl.loaded, [ssoUri2]);

      // 5. After another >=15s, /auth/oneid/start recovers and preserves return_to query param!
      fakeNow = fakeNow.add(const Duration(seconds: 10));
      emitUrlChanged!(Uri.parse('https://zhiyu.example.com/auth/oneid/start?return_to=%2Fm%2F%3Fbatch%3DZY-9'));
      await settle(tester);
      expect(oneIdApi.ssoTicketRequests.length, 4);
      expect(oneIdApi.ssoTicketRequests.last.returnTo, '/m/?batch=ZY-9');
      expect(fakeCtrl.loaded, [ssoUri2, ssoUri3]);

      await tester.pumpWidget(const SizedBox());
    });
  });

  group('Zhiyu immersive screening chrome slimming', () {
    test('isZhiyuScreeningDetailUri distinguishes home/auth paths from screening detail URLs', () {
      final base = Uri.parse('https://zhiyu.ciqtek.com/m/');

      // Home & auth routes -> NOT screening detail
      expect(isZhiyuScreeningDetailUri(Uri.parse('https://zhiyu.ciqtek.com/m/'), base), isFalse);
      expect(isZhiyuScreeningDetailUri(Uri.parse('https://zhiyu.ciqtek.com/m'), base), isFalse);
      expect(isZhiyuScreeningDetailUri(Uri.parse('https://zhiyu.ciqtek.com/'), base), isFalse);
      expect(isZhiyuScreeningDetailUri(Uri.parse('https://zhiyu.ciqtek.com/m/?tab=all'), base), isFalse);
      expect(isZhiyuScreeningDetailUri(Uri.parse('https://zhiyu.ciqtek.com/auth/oneid/start?return_to=%2Fm%2F'), base), isFalse);
      expect(
        isZhiyuScreeningDetailUri(
          Uri.parse('https://zhiyu.ciqtek.com/auth/oneid/mobile-sso?ticket=a.b&return_to=%2Fm%2F%3Fbatch%3DZY-1'),
          base,
        ),
        isFalse,
      );
      expect(isZhiyuScreeningDetailUri(Uri.parse('https://oneid.ciqtek.com/oauth2/authorize'), base), isFalse);
      expect(isZhiyuScreeningDetailUri(Uri.parse('https://evil.example.com/m/?batch=ZY-1'), base), isFalse);

      // Screening / batch detail routes -> TRUE
      expect(isZhiyuScreeningDetailUri(Uri.parse('https://zhiyu.ciqtek.com/m/?batch=ZY-20261209-99'), base), isTrue);
      expect(isZhiyuScreeningDetailUri(Uri.parse('https://zhiyu.ciqtek.com/m?batch=ZY-1'), base), isTrue);
      expect(isZhiyuScreeningDetailUri(Uri.parse('https://zhiyu.ciqtek.com/m/screen/123'), base), isTrue);
      expect(isZhiyuScreeningDetailUri(Uri.parse('https://zhiyu.ciqtek.com/screen?id=42'), base), isTrue);
      expect(isZhiyuScreeningDetailUri(Uri.parse('https://zhiyu.ciqtek.com/m/batch/456'), base), isTrue);
      expect(isZhiyuScreeningDetailUri(Uri.parse('https://zhiyu.ciqtek.com/batch/456'), base), isTrue);
      expect(isZhiyuScreeningDetailUri(Uri.parse('https://zhiyu.ciqtek.com/m/#/batch/456'), base), isTrue);
      expect(isZhiyuScreeningDetailUri(Uri.parse('https://zhiyu.ciqtek.com/m/#/screen/456'), base), isTrue);
    });

    testWidgets('Removes fake URL bar, consolidates compact 40px top controls, auto-hides bottom nav on ?batch= & restores on home/calibration', (tester) async {
      const c = Computer(id: 'c1', name: 'HR Mac', kind: ComputerKind.tailscale, host: 'gw.example.com', port: 443);
      final store = await storeWith([c]);
      final api = FakeApi(sampleState());
      api.gets['recruiting/batches'] = () => {'ok': true, 'data': {'batches': []}};
      final fakeCtrl = _FakeZhiyuHostController()..canBack = true;
      void Function(Uri)? emitUrlChanged;

      // Simulate iPhone 390x844 logical (1170x2532 @ 3x) with notch + Home Indicator padding.
      tester.view.physicalSize = const Size(1170, 2532);
      tester.view.devicePixelRatio = 3;
      tester.view.viewPadding = const FakeViewPadding(top: 141, bottom: 102);
      tester.view.padding = const FakeViewPadding(top: 141, bottom: 102);
      addTearDown(tester.view.reset);

      await tester.pumpWidget(ProviderScope(
        retry: (_, _) => null,
        overrides: [
          prefsProvider.overrideWithValue(store),
          secretsProvider.overrideWithValue(store),
          connectorProvider.overrideWithValue((computer, s) async => FakeLink(api)),
          zhiyuWebUrlProvider.overrideWithValue('https://zhiyu.example.com/m/'),
          zhiyuWebHostBuilderProvider.overrideWithValue(
            (
              context, {
              required initialUri,
              required configuredBase,
              required onControllerReady,
              required onUrlChanged,
              required onProgressChanged,
              required onBlockedNavigation,
              required onLoadError,
            }) {
              onControllerReady(fakeCtrl);
              emitUrlChanged = onUrlChanged;
              return const Center(child: Text('ZHIYU_IMMERSIVE_SURFACE'));
            },
          ),
        ],
        child: const DshBotsApp(),
      ));
      await settle(tester);

      // Enter Tab 2 (Calibration)
      await tester.tap(find.text('Calibration'));
      await settle(tester);

      // On Calibration segment: Zhiyu compact icon controls MUST NOT appear.
      expect(find.byKey(const Key('zhiyu_top_back_btn')), findsNothing);
      expect(find.byKey(const Key('zhiyu_top_reload_btn')), findsNothing);
      expect(find.byKey(const Key('zhiyu_top_home_btn')), findsNothing);
      expect(find.byKey(const Key('zhiyu_top_fullscreen_btn')), findsNothing);
      expect(find.byType(NavigationBar), findsOneWidget);

      // Top bar height is compact (38..42px -> 40px)
      final topBarSize = tester.getSize(find.byKey(const Key('recruiting_compact_top_bar')));
      expect(topBarSize.height, inInclusiveRange(38, 42));

      // Switch to Zhiyu segment
      await tester.tap(find.text('Zhiyu'));
      await settle(tester);

      // 1. Fake browser URL bar is completely removed (no lock icon, no displayed URL string).
      expect(find.byIcon(Icons.lock_rounded), findsNothing);
      expect(find.textContaining('zhiyu.example.com/m/'), findsNothing);
      expect(find.text('24×7 Direct'), findsNothing);

      // 2. Compact top-bar controls appear on the right and invoke WebView controller actions.
      expect(find.byKey(const Key('zhiyu_direct_status_dot')), findsOneWidget);
      expect(find.byKey(const Key('zhiyu_top_back_btn')), findsOneWidget);
      expect(find.byKey(const Key('zhiyu_top_reload_btn')), findsOneWidget);
      expect(find.byKey(const Key('zhiyu_top_home_btn')), findsOneWidget);
      expect(find.byKey(const Key('zhiyu_top_fullscreen_btn')), findsOneWidget);
      expect(find.byType(NavigationBar), findsOneWidget);

      await tester.tap(find.byKey(const Key('zhiyu_top_back_btn')));
      await settle(tester);
      expect(fakeCtrl.goBacks, 1);

      await tester.tap(find.byKey(const Key('zhiyu_top_reload_btn')));
      await settle(tester);
      expect(fakeCtrl.reloads, 1);

      // 3. Navigating to `?batch=` auto-hides bottom 5-Tab NavigationBar and shows restore button.
      emitUrlChanged!(Uri.parse('https://zhiyu.example.com/m/?batch=ZY-20261211-01'));
      await settle(tester);
      expect(find.byType(NavigationBar), findsNothing);
      expect(find.byKey(const Key('zhiyu_top_show_bottom_bar_btn')), findsOneWidget);
      expect(find.textContaining('zhiyu.example.com/m/?batch='), findsNothing);

      // 4. Tapping compact restore button reveals bottom bar without leaving detail page;
      //    duplicate onPageFinished URL callback for the same URL does NOT re-hide it.
      await tester.tap(find.byKey(const Key('zhiyu_top_show_bottom_bar_btn')));
      await settle(tester);
      expect(find.byType(NavigationBar), findsOneWidget);
      emitUrlChanged!(Uri.parse('https://zhiyu.example.com/m/?batch=ZY-20261211-01'));
      await settle(tester);
      expect(find.byType(NavigationBar), findsOneWidget);

      // 5. Navigating to another detail route (`/screen/99`) auto-hides bottom bar again.
      emitUrlChanged!(Uri.parse('https://zhiyu.example.com/m/screen/99'));
      await settle(tester);
      expect(find.byType(NavigationBar), findsNothing);

      // 6. Tapping Home button returns to `/m/` and auto-restores bottom bar.
      await tester.tap(find.byKey(const Key('zhiyu_top_home_btn')));
      await settle(tester);
      expect(fakeCtrl.loaded.last.toString(), 'https://zhiyu.example.com/m/');
      expect(find.byType(NavigationBar), findsOneWidget);

      // 7. Entering `/batch/77` hides bottom bar; switching back to Calibration immediately restores it.
      emitUrlChanged!(Uri.parse('https://zhiyu.example.com/batch/77'));
      await settle(tester);
      expect(find.byType(NavigationBar), findsNothing);

      await tester.tap(find.text('Calibration').first);
      await settle(tester);
      expect(find.byType(NavigationBar), findsOneWidget);

      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('Focus fullscreen collapses both top and bottom bars without recreating WebView and restores cleanly on exit', (tester) async {
      const c = Computer(id: 'c1', name: 'HR Mac', kind: ComputerKind.tailscale, host: 'gw.example.com', port: 443);
      final store = await storeWith([c]);
      final api = FakeApi(sampleState());
      api.gets['recruiting/batches'] = () => {'ok': true, 'data': {'batches': []}};
      final fakeCtrl = _FakeZhiyuHostController();
      var webHostCreateCount = 0;

      tester.view.physicalSize = const Size(1170, 2532);
      tester.view.devicePixelRatio = 3;
      tester.view.viewPadding = const FakeViewPadding(top: 141, bottom: 102);
      tester.view.padding = const FakeViewPadding(top: 141, bottom: 102);
      addTearDown(tester.view.reset);

      await tester.pumpWidget(ProviderScope(
        retry: (_, _) => null,
        overrides: [
          prefsProvider.overrideWithValue(store),
          secretsProvider.overrideWithValue(store),
          connectorProvider.overrideWithValue((computer, s) async => FakeLink(api)),
          zhiyuWebUrlProvider.overrideWithValue('https://zhiyu.example.com/m/'),
          zhiyuWebHostBuilderProvider.overrideWithValue(
            (
              context, {
              required initialUri,
              required configuredBase,
              required onControllerReady,
              required onUrlChanged,
              required onProgressChanged,
              required onBlockedNavigation,
              required onLoadError,
            }) {
              return _CountingZhiyuHost(
                onInit: () {
                  webHostCreateCount++;
                  onControllerReady(fakeCtrl);
                },
                label: 'ZHIYU_FULLSCREEN_HOST',
              );
            },
          ),
        ],
        child: const DshBotsApp(),
      ));
      await settle(tester);

      await tester.tap(find.text('Calibration'));
      await settle(tester);
      await tester.tap(find.text('Zhiyu'));
      await settle(tester);

      expect(webHostCreateCount, 1);
      expect(find.byKey(const Key('recruiting_compact_top_bar')), findsOneWidget);
      expect(find.byType(NavigationBar), findsOneWidget);
      expect(find.byKey(const Key('zhiyu_exit_fullscreen_pill')), findsNothing);

      // Tap Focus Fullscreen button -> collapses BOTH top bar and bottom NavigationBar, shows floating exit capsule.
      await tester.tap(find.byKey(const Key('zhiyu_top_fullscreen_btn')));
      await settle(tester);

      expect(find.byKey(const Key('recruiting_compact_top_bar')), findsNothing);
      expect(find.byType(NavigationBar), findsNothing);
      expect(find.byKey(const Key('zhiyu_exit_fullscreen_pill')), findsOneWidget);
      expect(find.text('ZHIYU_FULLSCREEN_HOST'), findsOneWidget);
      expect(webHostCreateCount, 1);

      // Tap floating Exit Fullscreen capsule -> restores top bar and bottom bar without recreating WebView.
      await tester.tap(find.byKey(const Key('zhiyu_exit_fullscreen_pill')));
      await settle(tester);

      expect(find.byKey(const Key('recruiting_compact_top_bar')), findsOneWidget);
      expect(find.byType(NavigationBar), findsOneWidget);
      expect(find.byKey(const Key('zhiyu_exit_fullscreen_pill')), findsNothing);
      expect(webHostCreateCount, 1);

      await tester.pumpWidget(const SizedBox());
    });
  });
}

class _CountingZhiyuHost extends StatefulWidget {
  const _CountingZhiyuHost({required this.onInit, required this.label});
  final VoidCallback onInit;
  final String label;

  @override
  State<_CountingZhiyuHost> createState() => _CountingZhiyuHostState();
}

class _CountingZhiyuHostState extends State<_CountingZhiyuHost> {
  @override
  void initState() {
    super.initState();
    widget.onInit();
  }

  @override
  Widget build(BuildContext context) => Center(child: Text(widget.label));
}
