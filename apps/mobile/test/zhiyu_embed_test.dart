import 'dart:io';

import 'package:dsh_bots/auth/oneid_auth.dart';
import 'package:dsh_bots/core/computer.dart';
import 'package:dsh_bots/core/resume_cache_manager.dart';
import 'package:dsh_bots/state/providers.dart';
import 'package:dsh_bots/state/recruiting_state.dart';
import 'package:dsh_bots/transport/link.dart';
import 'package:dsh_bots/ui/app.dart';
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

  @override
  Future<OneIdPendingLogin> start({required String mode}) => throw UnimplementedError();

  @override
  Future<OneIdExchangeResult> exchange({required String loginId, required String pollToken}) => throw UnimplementedError();

  @override
  Future<OneIdMeResult> me(String accessToken) async =>
      const OneIdMeResult(ok: true, statusCode: 200, user: OneIdUser(sub: 'emp-101', name: '张HR'));

  @override
  Future<OneIdRefreshResult> refresh(String refreshToken) async =>
      const OneIdRefreshResult(ok: false, statusCode: 401);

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

    test('isAllowedDingTalkAuthLaunchUri permits only DingTalk SSO app-handoff schemes', () {
      expect(isAllowedDingTalkAuthLaunchUri(Uri.parse('dingtalkclient://dingtalkclient/action/open_oauth')), isTrue);
      expect(isAllowedDingTalkAuthLaunchUri(Uri.parse('dingtalk://dingtalkclient/page/link')), isTrue);
      expect(isAllowedDingTalkAuthLaunchUri(Uri.parse('weixin://dl/chat')), isFalse);
      expect(isAllowedDingTalkAuthLaunchUri(Uri.parse('javascript:alert(1)')), isFalse);
      expect(isAllowedDingTalkAuthLaunchUri(Uri.parse('https://login.dingtalk.com/')), isFalse);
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

    // Tap primary CTA -> switches directly to Zhiyu segment (24x7 Direct)
    await tester.tap(find.text('Open Zhiyu for pushed resumes (24×7)'));
    await settle(tester);
    expect(find.text('24×7 Direct'), findsOneWidget);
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
