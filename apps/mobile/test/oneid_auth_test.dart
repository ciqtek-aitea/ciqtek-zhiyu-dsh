import 'dart:async';

import 'package:dsh_bots/auth/auth_link_channel.dart';
import 'package:dsh_bots/auth/oneid_auth.dart';
import 'package:dsh_bots/core/computer.dart';
import 'package:dsh_bots/state/providers.dart';
import 'package:dsh_bots/ui/app.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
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

  OneIdMeResult nextMe = const OneIdMeResult(ok: false, statusCode: 401, reason: 'unauthorized');
  OneIdRefreshResult nextRefresh = const OneIdRefreshResult(ok: false, statusCode: 401, reason: 'unauthorized');
  OneIdExchangeResult nextExchange = const OneIdExchangeResult(status: 'pending');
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
    return nextRefresh;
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
}
