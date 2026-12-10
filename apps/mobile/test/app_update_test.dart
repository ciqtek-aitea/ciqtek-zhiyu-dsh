import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:dsh_bots/auth/auth_link_channel.dart';
import 'package:dsh_bots/auth/oneid_auth.dart';
import 'package:dsh_bots/core/computer.dart';
import 'package:dsh_bots/core/stores.dart';
import 'package:dsh_bots/state/providers.dart';
import 'package:dsh_bots/ui/app.dart';
import 'package:dsh_bots/update/app_update_api.dart';
import 'package:dsh_bots/update/app_update_channel.dart';
import 'package:dsh_bots/update/app_update_dialog.dart';
import 'package:dsh_bots/update/app_update_models.dart';
import 'package:dsh_bots/update/app_update_state.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';
import 'package:pointycastle/digests/sha256.dart';

import 'support.dart';

String _sha256Hex(List<int> data) {
  final digest = SHA256Digest().process(Uint8List.fromList(data));
  final sb = StringBuffer();
  for (final b in digest) {
    sb.write(b.toRadixString(16).padLeft(2, '0'));
  }
  return sb.toString();
}

class _FakeBridge implements AppUpdatePlatformBridge {
  _FakeBridge({
    required this.installed,
    this.canInstall = true,
  });

  InstalledAppVersion? installed;
  bool canInstall;
  int openSettingsCalls = 0;
  final List<String> installedPaths = [];

  @override
  Future<InstalledAppVersion?> getInstalledVersion() async => installed;

  @override
  Future<bool> canRequestPackageInstalls() async => canInstall;

  @override
  Future<void> openInstallPermissionSettings() async {
    openSettingsCalls++;
  }

  @override
  Future<bool> installApk(String filePath) async {
    installedPaths.add(filePath);
    return true;
  }
}

class _FakeStreamingHttpClient extends http.BaseClient {
  _FakeStreamingHttpClient(this._handler);

  final Future<http.StreamedResponse> Function(http.BaseRequest request) _handler;
  final List<http.BaseRequest> requests = [];

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) {
    requests.add(request);
    return _handler(request);
  }
}

class _FakeOneIdAuthApi implements OneIdAuthApi {
  _FakeOneIdAuthApi({required this.user});

  final OneIdUser user;
  final List<String> logoutScopes = [];

  @override
  Future<OneIdPendingLogin> start({required String mode}) async => OneIdPendingLogin(
        loginId: 'l1',
        pollToken: 'p1',
        authorizeUrl: 'https://oneid.example.com/auth',
        mode: mode,
        expiresAt: 9999999999999,
      );

  @override
  Future<OneIdExchangeResult> exchange({required String loginId, required String pollToken}) async =>
      const OneIdExchangeResult(status: 'pending');

  @override
  Future<OneIdMeResult> me(String accessToken) async => OneIdMeResult(ok: true, statusCode: 200, user: user);

  @override
  Future<OneIdRefreshResult> refresh(String refreshToken) async => OneIdRefreshResult(
        ok: true,
        statusCode: 200,
        accessToken: 'refreshed-access',
        refreshToken: 'refreshed-refresh',
        user: user,
      );

  @override
  Future<OneIdZhiyuSsoTicketResult> requestZhiyuSsoTicket({
    required String accessToken,
    String returnTo = '/m/',
  }) async =>
      const OneIdZhiyuSsoTicketResult(ok: false, statusCode: 501, reason: 'zhiyu_sso_not_configured');

  @override
  Future<void> logout({required String scope, String? accessToken, String? refreshToken}) async {
    logoutScopes.add(scope);
  }
}

class _NoopAuthLinks implements AuthLinkSource {
  @override
  Stream<Uri> links() => const Stream<Uri>.empty();
}

http.StreamedResponse _jsonResponse(Map<String, Object?> json, {int statusCode = 200}) {
  final bytes = utf8.encode(jsonEncode(json));
  return http.StreamedResponse(
    Stream<List<int>>.value(bytes),
    statusCode,
    contentLength: bytes.length,
    headers: const {'content-type': 'application/json'},
  );
}

void main() {
  group('E-AU-04: version comparison, throttling, dismissal, force gate & open-source mode', () {
    testWidgets('open-source mode (empty AUTH_BASE_URL) disables updater, sends no requests, hides MoreTab row', (tester) async {
      const computer = Computer(id: 'c1', name: 'Demo Mac', kind: ComputerKind.tailscale, host: 'gw.example.com', baseUrl: 'https://gw.example.com/h/c1');
      final store = await storeWith([computer]);
      final fakeHarness = FakeApi(sampleState());
      var httpCalls = 0;
      final client = _FakeStreamingHttpClient((req) async {
        httpCalls++;
        return _jsonResponse({'ok': true, 'available': false});
      });

      await tester.pumpWidget(ProviderScope(
        retry: (_, _) => null,
        overrides: [
          prefsProvider.overrideWithValue(store),
          secretsProvider.overrideWithValue(store),
          connectorProvider.overrideWithValue((c, s) async => FakeLink(fakeHarness)),
          oneIdAuthBaseUrlProvider.overrideWithValue(''),
          appUpdateBridgeProvider.overrideWithValue(
            _FakeBridge(
              installed: const InstalledAppVersion(
                versionName: '1.1.0',
                buildNumber: 6,
                bundleId: 'com.example.dshbots',
                platform: 'android',
              ),
            ),
          ),
          appUpdateApiProvider.overrideWithValue(HttpAppUpdateApi('https://unused.example.com', client: client)),
        ],
        child: const DshBotsApp(),
      ));
      await settle(tester);

      expect(httpCalls, 0);
      expect(find.byType(AppUpdateDialog), findsNothing);

      // Navigate to More tab: "Version & Updates" row must be completely hidden.
      await tester.tap(find.text('More'));
      await settle(tester);
      expect(find.text('Version & Updates'), findsNothing);
      expect(find.text('版本与更新'), findsNothing);

      await tester.pumpWidget(const SizedBox());
    });

    test('6-hour silent throttle, manual bypass, dismissal dedupe, stale cache cleanup & silent error swallowing', () async {
      final tempDir = Directory.systemTemp.createTempSync('dsh_app_update_test_');
      addTearDown(() {
        if (tempDir.existsSync()) tempDir.deleteSync(recursive: true);
      });

      // Seed stale .apk and .part files that startup must silently clean up.
      final updatesDir = Directory('${tempDir.path}${Platform.pathSeparator}$kAppUpdatesDirName')..createSync(recursive: true);
      final staleApk = File('${updatesDir.path}${Platform.pathSeparator}old.apk')..writeAsBytesSync([1, 2, 3]);
      final stalePart = File('${updatesDir.path}${Platform.pathSeparator}broken.apk.part')..writeAsBytesSync([4, 5, 6]);
      expect(staleApk.existsSync(), isTrue);
      expect(stalePart.existsSync(), isTrue);

      final store = MemoryStore();
      var now = DateTime.utc(2026, 12, 10, 8, 0, 0);
      var versionCalls = 0;
      var serverBuild = 7;
      var failNextVersion = false;

      final client = _FakeStreamingHttpClient((req) async {
        versionCalls++;
        if (failNextVersion) {
          failNextVersion = false;
          throw const SocketException('network unreachable');
        }
        return _jsonResponse({
          'ok': true,
          'available': true,
          'platform': 'android',
          'latestVersion': '1.2.$serverBuild',
          'latestBuild': serverBuild,
          'minSupportedBuild': 5,
          'changelog': 'Release build $serverBuild',
          'publishedAt': '2026-12-10T08:00:00.000Z',
          'sizeBytes': 1024 * 1024,
          'sha256': 'a' * 64,
          'iosInstallMode': '',
          'hasDownload': true,
        });
      });

      final container = ProviderContainer(
        overrides: [
          prefsProvider.overrideWithValue(store),
          secretsProvider.overrideWithValue(store),
          oneIdAuthBaseUrlProvider.overrideWithValue('https://gw.example.com/dshbots-gw'),
          appUpdateBridgeProvider.overrideWithValue(
            _FakeBridge(
              installed: const InstalledAppVersion(
                versionName: '1.1.0',
                buildNumber: 6,
                bundleId: 'com.example.dshbots',
                platform: 'android',
              ),
            ),
          ),
          appUpdateApiProvider.overrideWithValue(HttpAppUpdateApi('https://gw.example.com/dshbots-gw', client: client)),
          appUpdateCacheDirProvider.overrideWithValue(() async => tempDir),
          appUpdateClockProvider.overrideWithValue(() => now),
        ],
      );
      addTearDown(container.dispose);

      final notifier = container.read(appUpdateProvider.notifier);

      // 1. First silent check fetches & cleans stale cache files.
      final firstOutcome = await notifier.checkForUpdates(manual: false);
      expect(firstOutcome, AppUpdateCheckOutcome.updateAvailable);
      expect(versionCalls, 1);
      expect(staleApk.existsSync(), isFalse);
      expect(stalePart.existsSync(), isFalse);

      var state = container.read(appUpdateProvider);
      expect(state.hasUpdate, isTrue);
      expect(state.isForceUpdate, isFalse);
      expect(state.shouldAutoPrompt, isTrue);
      expect(await store.read(kAppUpdateLastCheckKey), '${now.millisecondsSinceEpoch}');

      // 2. Two hours later: silent check is throttled.
      now = now.add(const Duration(hours: 2));
      final throttled = await notifier.checkForUpdates(manual: false);
      expect(throttled, AppUpdateCheckOutcome.throttled);
      expect(versionCalls, 1);

      // 3. Manual check bypasses 6-hour throttle.
      final manualOutcome = await notifier.checkForUpdates(manual: true);
      expect(manualOutcome, AppUpdateCheckOutcome.updateAvailable);
      expect(versionCalls, 2);

      // 4. Dismiss optional build 7 -> persists dismissed_build & suppresses auto-prompt while keeping hasUpdate badge.
      await notifier.dismissOptionalUpdate();
      state = container.read(appUpdateProvider);
      expect(await store.read(kAppUpdateDismissedBuildKey), '7');
      expect(state.hasUpdate, isTrue);
      expect(state.shouldAutoPrompt, isFalse);

      // 5. Seven hours later: silent check fires again; build 8 supersedes dismissed build 7 -> shouldAutoPrompt=true.
      now = now.add(const Duration(hours: 7));
      serverBuild = 8;
      final afterThrottle = await notifier.checkForUpdates(manual: false);
      expect(afterThrottle, AppUpdateCheckOutcome.updateAvailable);
      expect(versionCalls, 3);
      expect(container.read(appUpdateProvider).shouldAutoPrompt, isTrue);

      // 6. Seven hours later: silent network error is completely swallowed without setting error phase.
      now = now.add(const Duration(hours: 7));
      failNextVersion = true;
      final silentErr = await notifier.checkForUpdates(manual: false);
      expect(silentErr, AppUpdateCheckOutcome.failed);
      expect(container.read(appUpdateProvider).phase, isNot(AppUpdatePhase.error));
      expect(container.read(appUpdateProvider).errorCode, AppUpdateErrorCode.none);
    });

    testWidgets('optional auto-prompt + MoreTab badge/row + force-update non-dismissible dialog with Sign-Out escape', (tester) async {
      const computer = Computer(id: 'c1', name: 'HR Mac', kind: ComputerKind.tailscale, host: 'gw.example.com', baseUrl: 'https://gw.example.com/h/c1');
      final store = await storeWith([computer]);
      await store.write(OneIdAuthNotifier.accessTokenKey, 'access-ok');
      await store.write(OneIdAuthNotifier.refreshTokenKey, 'refresh-ok');

      final fakeHarness = FakeApi(sampleState());
      final oneIdApi = _FakeOneIdAuthApi(user: const OneIdUser(sub: 'emp-100', name: '王HR'));
      var minSupported = 5;
      var latestBuild = 7;
      var latestVersion = '1.2.0';

      final client = _FakeStreamingHttpClient((req) async {
        return _jsonResponse({
          'ok': true,
          'available': true,
          'platform': 'android',
          'latestVersion': latestVersion,
          'latestBuild': latestBuild,
          'minSupportedBuild': minSupported,
          'changelog': '1. Security fixes\n2. Faster sync',
          'publishedAt': '2026-12-10T08:00:00.000Z',
          'sizeBytes': 41666105,
          'sha256': 'b' * 64,
          'iosInstallMode': '',
          'hasDownload': true,
        });
      });

      final tempDir = Directory.systemTemp.createTempSync('dsh_app_update_ui_');
      addTearDown(() {
        if (tempDir.existsSync()) tempDir.deleteSync(recursive: true);
      });

      await tester.pumpWidget(ProviderScope(
        retry: (_, _) => null,
        overrides: [
          prefsProvider.overrideWithValue(store),
          secretsProvider.overrideWithValue(store),
          connectorProvider.overrideWithValue((c, s) async => FakeLink(fakeHarness)),
          oneIdAuthBaseUrlProvider.overrideWithValue('https://gw.example.com/dshbots-gw'),
          oneIdAuthApiProvider.overrideWithValue(oneIdApi),
          oneIdAuthLinkProvider.overrideWithValue(_NoopAuthLinks()),
          appUpdateBridgeProvider.overrideWithValue(
            _FakeBridge(
              installed: const InstalledAppVersion(
                versionName: '1.1.0',
                buildNumber: 6,
                bundleId: 'com.example.dshbots',
                platform: 'android',
              ),
            ),
          ),
          appUpdateApiProvider.overrideWithValue(HttpAppUpdateApi('https://gw.example.com/dshbots-gw', client: client)),
          appUpdateCacheDirProvider.overrideWithValue(() async => tempDir),
        ],
        child: const DshBotsApp(),
      ));
      await settle(tester);

      // Optional update auto-prompted with "Later" button.
      expect(find.byType(AppUpdateDialog), findsOneWidget);
      expect(find.text('Update available'), findsOneWidget);
      expect(find.text('Later'), findsOneWidget);

      // Tap "Later" -> dialog closes, More tab shows red dot Badge & MoreTab row shows New v1.2.0.
      await tester.tap(find.text('Later'));
      await settle(tester);
      expect(find.byType(AppUpdateDialog), findsNothing);
      expect(await store.read(kAppUpdateDismissedBuildKey), '7');

      await tester.tap(find.text('More'));
      await settle(tester);
      expect(find.text('Version & Updates'), findsOneWidget);
      expect(find.text('New v1.2.0'), findsOneWidget);

      // Now raise minSupportedBuild above currentBuild (6 < 8) and tap "Version & Updates" -> Force Update dialog!
      minSupported = 8;
      latestBuild = 8;
      latestVersion = '2.0.0';
      await tester.tap(find.text('Version & Updates'));
      await settle(tester);

      expect(find.byType(AppUpdateDialog), findsOneWidget);
      expect(find.text('Update required'), findsOneWidget);
      expect(find.text('Later'), findsNothing);
      expect(find.text('Sign out'), findsOneWidget);

      // Verify PopScope(canPop: false) and tapping barrier outside dialog cannot dismiss force update.
      final popScope = tester.widget<PopScope>(find.descendant(of: find.byType(AppUpdateDialog), matching: find.byType(PopScope)));
      expect(popScope.canPop, isFalse);
      await tester.tapAt(const Offset(5, 5));
      await settle(tester);
      expect(find.byType(AppUpdateDialog), findsOneWidget);

      // Escape hatch: tapping "Sign out" logs out locally and closes dialog back to OneID login gate.
      await tester.tap(find.text('Sign out'));
      await settle(tester);
      expect(oneIdApi.logoutScopes, ['local']);
      expect(find.byType(AppUpdateDialog), findsNothing);
      expect(find.text('使用国仪 OneID（钉钉）登录'), findsOneWidget);

      await tester.pumpWidget(const SizedBox());
    });
  });

  group('E-AU-05: Android streaming download, SHA-256 verification, permission guidance & 401 retry', () {
    test('valid APK streams with progress, passes SHA-256, and calls installApk', () async {
      final tempDir = Directory.systemTemp.createTempSync('dsh_apk_ok_');
      addTearDown(() {
        if (tempDir.existsSync()) tempDir.deleteSync(recursive: true);
      });

      final chunk1 = Uint8List.fromList(List<int>.generate(1024, (i) => i % 251));
      final chunk2 = Uint8List.fromList(List<int>.generate(2048, (i) => (i * 7) % 251));
      final fullPayload = <int>[...chunk1, ...chunk2];
      final expectedSha = _sha256Hex(fullPayload);

      final client = _FakeStreamingHttpClient((req) async {
        if (req.url.path.endsWith('/app/version')) {
          return _jsonResponse({
            'ok': true,
            'available': true,
            'platform': 'android',
            'latestVersion': '1.2.0',
            'latestBuild': 7,
            'minSupportedBuild': 5,
            'changelog': 'Android update',
            'sizeBytes': fullPayload.length,
            'sha256': expectedSha,
            'hasDownload': true,
          });
        }
        if (req.url.path.endsWith('/app/update-ticket')) {
          return _jsonResponse({
            'ok': true,
            'mode': 'apk',
            'downloadUrl': 'https://gw.example.com/dshbots-gw/app/download/t1/app-v1.2.0-b7.apk',
            'filename': 'app-v1.2.0-b7.apk',
            'sha256': expectedSha,
            'sizeBytes': fullPayload.length,
            'build': 7,
            'version': '1.2.0',
            'expiresAt': 9999999999999,
          });
        }
        return http.StreamedResponse(
          Stream<List<int>>.fromIterable([chunk1, chunk2]),
          200,
          contentLength: fullPayload.length,
        );
      });

      final bridge = _FakeBridge(
        installed: const InstalledAppVersion(
          versionName: '1.1.0',
          buildNumber: 6,
          bundleId: 'com.example.dshbots',
          platform: 'android',
        ),
        canInstall: true,
      );

      final container = ProviderContainer(
        overrides: [
          prefsProvider.overrideWithValue(MemoryStore()),
          secretsProvider.overrideWithValue(MemoryStore()),
          oneIdAuthBaseUrlProvider.overrideWithValue('https://gw.example.com/dshbots-gw'),
          appUpdateBridgeProvider.overrideWithValue(bridge),
          appUpdateApiProvider.overrideWithValue(HttpAppUpdateApi('https://gw.example.com/dshbots-gw', client: client)),
          appUpdateCacheDirProvider.overrideWithValue(() async => tempDir),
        ],
      );
      addTearDown(container.dispose);

      final observedBytes = <int>[];
      container.listen<AppUpdateState>(appUpdateProvider, (_, next) {
        if (next.phase == AppUpdatePhase.downloading) {
          observedBytes.add(next.downloadedBytes);
        }
      });

      final controller = container.read(appUpdateProvider.notifier);
      await controller.checkForUpdates(manual: true);
      await controller.startUpdate();

      expect(observedBytes, containsAllInOrder([1024, 3072]));
      expect(bridge.installedPaths, hasLength(1));
      final installedFile = File(bridge.installedPaths.single);
      expect(installedFile.existsSync(), isTrue);
      expect(installedFile.readAsBytesSync(), fullPayload);
      expect(File('${installedFile.path}.part').existsSync(), isFalse);
      expect(container.read(appUpdateProvider).phase, AppUpdatePhase.launching);
    });

    test('tampering 1 byte triggers SHA-256 checksum failure, deletes temp file, and never calls installApk', () async {
      final tempDir = Directory.systemTemp.createTempSync('dsh_apk_tamper_');
      addTearDown(() {
        if (tempDir.existsSync()) tempDir.deleteSync(recursive: true);
      });

      final genuine = Uint8List.fromList(List<int>.generate(2048, (i) => i % 256));
      final expectedSha = _sha256Hex(genuine);
      final tampered = Uint8List.fromList(genuine);
      tampered[100] ^= 0x01; // Flip 1 bit in 1 byte.

      final client = _FakeStreamingHttpClient((req) async {
        if (req.url.path.endsWith('/app/version')) {
          return _jsonResponse({
            'ok': true,
            'available': true,
            'platform': 'android',
            'latestVersion': '1.2.0',
            'latestBuild': 7,
            'minSupportedBuild': 5,
            'sizeBytes': genuine.length,
            'sha256': expectedSha,
            'hasDownload': true,
          });
        }
        if (req.url.path.endsWith('/app/update-ticket')) {
          return _jsonResponse({
            'ok': true,
            'mode': 'apk',
            'downloadUrl': 'https://gw.example.com/dshbots-gw/app/download/t2/tampered.apk',
            'filename': 'tampered.apk',
            'sha256': expectedSha,
            'sizeBytes': genuine.length,
            'build': 7,
            'version': '1.2.0',
          });
        }
        return http.StreamedResponse(
          Stream<List<int>>.value(tampered),
          200,
          contentLength: tampered.length,
        );
      });

      final bridge = _FakeBridge(
        installed: const InstalledAppVersion(
          versionName: '1.1.0',
          buildNumber: 6,
          bundleId: 'com.example.dshbots',
          platform: 'android',
        ),
        canInstall: true,
      );

      final container = ProviderContainer(
        overrides: [
          prefsProvider.overrideWithValue(MemoryStore()),
          secretsProvider.overrideWithValue(MemoryStore()),
          oneIdAuthBaseUrlProvider.overrideWithValue('https://gw.example.com/dshbots-gw'),
          appUpdateBridgeProvider.overrideWithValue(bridge),
          appUpdateApiProvider.overrideWithValue(HttpAppUpdateApi('https://gw.example.com/dshbots-gw', client: client)),
          appUpdateCacheDirProvider.overrideWithValue(() async => tempDir),
        ],
      );
      addTearDown(container.dispose);

      final controller = container.read(appUpdateProvider.notifier);
      await controller.checkForUpdates(manual: true);
      await controller.startUpdate();

      final state = container.read(appUpdateProvider);
      expect(state.phase, AppUpdatePhase.error);
      expect(state.errorCode, AppUpdateErrorCode.checksumMismatch);
      expect(state.downloadedApkPath, isNull);
      expect(bridge.installedPaths, isEmpty);

      // Verify neither .part nor .apk remains on disk.
      final updatesDir = Directory('${tempDir.path}${Platform.pathSeparator}$kAppUpdatesDirName');
      final remaining = updatesDir.existsSync() ? updatesDir.listSync() : const [];
      expect(remaining, isEmpty);
    });

    test('missing unknown-sources install permission guides settings and resumes install without re-downloading', () async {
      final tempDir = Directory.systemTemp.createTempSync('dsh_apk_perm_');
      addTearDown(() {
        if (tempDir.existsSync()) tempDir.deleteSync(recursive: true);
      });

      final payload = Uint8List.fromList(List<int>.generate(512, (i) => i % 127));
      final expectedSha = _sha256Hex(payload);
      var downloadCalls = 0;

      final client = _FakeStreamingHttpClient((req) async {
        if (req.url.path.endsWith('/app/version')) {
          return _jsonResponse({
            'ok': true,
            'available': true,
            'platform': 'android',
            'latestVersion': '1.2.0',
            'latestBuild': 7,
            'minSupportedBuild': 5,
            'sizeBytes': payload.length,
            'sha256': expectedSha,
            'hasDownload': true,
          });
        }
        if (req.url.path.endsWith('/app/update-ticket')) {
          return _jsonResponse({
            'ok': true,
            'mode': 'apk',
            'downloadUrl': 'https://gw.example.com/dshbots-gw/app/download/t3/perm.apk',
            'filename': 'perm.apk',
            'sha256': expectedSha,
            'sizeBytes': payload.length,
            'build': 7,
            'version': '1.2.0',
          });
        }
        downloadCalls++;
        return http.StreamedResponse(Stream<List<int>>.value(payload), 200, contentLength: payload.length);
      });

      final bridge = _FakeBridge(
        installed: const InstalledAppVersion(
          versionName: '1.1.0',
          buildNumber: 6,
          bundleId: 'com.example.dshbots',
          platform: 'android',
        ),
        canInstall: false,
      );

      final container = ProviderContainer(
        overrides: [
          prefsProvider.overrideWithValue(MemoryStore()),
          secretsProvider.overrideWithValue(MemoryStore()),
          oneIdAuthBaseUrlProvider.overrideWithValue('https://gw.example.com/dshbots-gw'),
          appUpdateBridgeProvider.overrideWithValue(bridge),
          appUpdateApiProvider.overrideWithValue(HttpAppUpdateApi('https://gw.example.com/dshbots-gw', client: client)),
          appUpdateCacheDirProvider.overrideWithValue(() async => tempDir),
        ],
      );
      addTearDown(container.dispose);

      final controller = container.read(appUpdateProvider.notifier);
      await controller.checkForUpdates(manual: true);
      await controller.startUpdate();

      expect(downloadCalls, 1);
      expect(bridge.installedPaths, isEmpty);
      expect(container.read(appUpdateProvider).needsInstallPermission, isTrue);
      expect(container.read(appUpdateProvider).phase, AppUpdatePhase.readyToInstall);

      await controller.openInstallPermissionSettings();
      expect(bridge.openSettingsCalls, 1);

      // User grants permission and taps "Continue install" -> installs directly without re-downloading.
      bridge.canInstall = true;
      await controller.continueAndroidInstall();
      expect(downloadCalls, 1);
      expect(bridge.installedPaths, hasLength(1));
      expect(container.read(appUpdateProvider).needsInstallPermission, isFalse);
      expect(container.read(appUpdateProvider).phase, AppUpdatePhase.launching);
    });

    test('HttpAppUpdateApi attaches X-OneID-Access and retries once after 401 refresh', () async {
      var token = 'expired-token';
      var refreshCalls = 0;
      final seenTokens = <String?>[];

      final client = _FakeStreamingHttpClient((req) async {
        final hdr = req.headers['X-OneID-Access'] ?? req.headers['x-oneid-access'];
        seenTokens.add(hdr);
        if (hdr == 'expired-token') {
          return _jsonResponse({'ok': false, 'code': 'ONEID_SESSION_REQUIRED'}, statusCode: 401);
        }
        return _jsonResponse({
          'ok': true,
          'available': true,
          'platform': 'android',
          'latestVersion': '1.2.0',
          'latestBuild': 7,
          'minSupportedBuild': 5,
          'hasDownload': true,
        });
      });

      final api = HttpAppUpdateApi(
        'https://gw.example.com/dshbots-gw',
        client: client,
        readOneIdAccessToken: () async => token,
        refreshOneIdSession: () async {
          refreshCalls++;
          token = 'fresh-token';
          return true;
        },
      );

      final info = await api.fetchLatestVersion(platform: 'android');
      expect(refreshCalls, 1);
      expect(seenTokens, ['expired-token', 'fresh-token']);
      expect(info.latestBuild, 7);
    });
  });

  group('E-AU-06: iOS OTA itms-services:// with Safari fallback & TestFlight hot-switch', () {
    testWidgets('iOS OTA launches itms-services:// and exposes Safari fallback button in dialog', (tester) async {
      final launched = <Uri>[];
      const itmsUrl = 'itms-services://?action=download-manifest&url=https%3A%2F%2Fgw.example.com%2Fdshbots-gw%2Fapp%2Fota%2Ft1%2Fmanifest.plist';
      const fallbackUrl = 'https://gw.example.com/dshbots-gw/app/ota/t1/install.html';

      final client = _FakeStreamingHttpClient((req) async {
        if (req.url.path.endsWith('/app/version')) {
          return _jsonResponse({
            'ok': true,
            'available': true,
            'platform': 'ios',
            'latestVersion': '1.2.0',
            'latestBuild': 7,
            'minSupportedBuild': 5,
            'changelog': 'iOS OTA build',
            'sizeBytes': 10888131,
            'iosInstallMode': 'ota',
            'hasDownload': true,
          });
        }
        return _jsonResponse({
          'ok': true,
          'mode': 'ota',
          'manifestUrl': 'https://gw.example.com/dshbots-gw/app/ota/t1/manifest.plist',
          'itmsUrl': itmsUrl,
          'fallbackPageUrl': fallbackUrl,
          'build': 7,
          'version': '1.2.0',
          'expiresAt': 9999999999999,
        });
      });

      const computer = Computer(id: 'c1', name: 'Office Mac', kind: ComputerKind.tailscale, host: 'gw.example.com', baseUrl: 'https://gw.example.com/h/c1');
      final store = await storeWith([computer]);
      final fakeHarness = FakeApi(sampleState());
      final tempDir = Directory.systemTemp.createTempSync('dsh_ios_ota_');
      addTearDown(() {
        if (tempDir.existsSync()) tempDir.deleteSync(recursive: true);
      });

      await tester.pumpWidget(ProviderScope(
        retry: (_, _) => null,
        overrides: [
          prefsProvider.overrideWithValue(store),
          secretsProvider.overrideWithValue(store),
          connectorProvider.overrideWithValue((c, s) async => FakeLink(fakeHarness)),
          oneIdAuthBaseUrlProvider.overrideWithValue(''),
          appUpdateBaseUrlProvider.overrideWithValue('https://gw.example.com/dshbots-gw'),
          appUpdateBridgeProvider.overrideWithValue(
            _FakeBridge(
              installed: const InstalledAppVersion(
                versionName: '1.1.0',
                buildNumber: 6,
                bundleId: 'com.example.dshbots',
                platform: 'ios',
              ),
            ),
          ),
          appUpdateApiProvider.overrideWithValue(HttpAppUpdateApi('https://gw.example.com/dshbots-gw', client: client)),
          appUpdateUrlLauncherProvider.overrideWithValue((uri) async {
            launched.add(uri);
            return true;
          }),
          appUpdateCacheDirProvider.overrideWithValue(() async => tempDir),
        ],
        child: const DshBotsApp(),
      ));
      await settle(tester);

      expect(find.byType(AppUpdateDialog), findsOneWidget);
      await tester.tap(find.text('Update now'));
      await settle(tester);

      expect(launched, hasLength(1));
      expect(launched.first.scheme, 'itms-services');
      expect(launched.first.toString(), itmsUrl);

      // Safari fallback guidance & button appear; tapping opens fallbackPageUrl.
      expect(find.text('Open install page in Safari'), findsOneWidget);
      await tester.tap(find.text('Open install page in Safari'));
      await settle(tester);

      expect(launched, hasLength(2));
      expect(launched.last.toString(), fallbackUrl);

      await tester.pumpWidget(const SizedBox());
    });

    test('iOS TestFlight mode launches external TestFlight URL directly', () async {
      final launched = <Uri>[];
      const tfUrl = 'https://testflight.apple.com/join/AbCdEfGh';

      final client = _FakeStreamingHttpClient((req) async {
        if (req.url.path.endsWith('/app/version')) {
          return _jsonResponse({
            'ok': true,
            'available': true,
            'platform': 'ios',
            'latestVersion': '1.2.0',
            'latestBuild': 7,
            'minSupportedBuild': 5,
            'iosInstallMode': 'testflight',
            'hasDownload': true,
          });
        }
        return _jsonResponse({
          'ok': true,
          'mode': 'testflight',
          'externalUrl': tfUrl,
          'build': 7,
          'version': '1.2.0',
        });
      });

      final tempDir = Directory.systemTemp.createTempSync('dsh_ios_tf_');
      addTearDown(() {
        if (tempDir.existsSync()) tempDir.deleteSync(recursive: true);
      });

      final container = ProviderContainer(
        overrides: [
          prefsProvider.overrideWithValue(MemoryStore()),
          secretsProvider.overrideWithValue(MemoryStore()),
          oneIdAuthBaseUrlProvider.overrideWithValue('https://gw.example.com/dshbots-gw'),
          appUpdateBridgeProvider.overrideWithValue(
            _FakeBridge(
              installed: const InstalledAppVersion(
                versionName: '1.1.0',
                buildNumber: 6,
                bundleId: 'com.example.dshbots',
                platform: 'ios',
              ),
            ),
          ),
          appUpdateApiProvider.overrideWithValue(HttpAppUpdateApi('https://gw.example.com/dshbots-gw', client: client)),
          appUpdateUrlLauncherProvider.overrideWithValue((uri) async {
            launched.add(uri);
            return true;
          }),
          appUpdateCacheDirProvider.overrideWithValue(() async => tempDir),
        ],
      );
      addTearDown(container.dispose);

      final controller = container.read(appUpdateProvider.notifier);
      await controller.checkForUpdates(manual: true);
      await controller.startUpdate();

      expect(launched, hasLength(1));
      expect(launched.single.toString(), tfUrl);
      expect(container.read(appUpdateProvider).phase, AppUpdatePhase.launching);
    });
  });
}
