import 'dart:io';

import 'package:dsh_bots/auth/oneid_auth.dart';
import 'package:dsh_bots/core/api.dart';
import 'package:dsh_bots/core/computer.dart';
import 'package:dsh_bots/core/recruiting_api.dart';
import 'package:dsh_bots/core/resume_cache_manager.dart';
import 'package:dsh_bots/state/providers.dart';
import 'package:dsh_bots/state/recruiting_state.dart';
import 'package:dsh_bots/ui/app.dart';
import 'package:dsh_bots/ui/zhiyu_embed_view.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'support.dart';

Map<String, Object?> _sampleBatchesPayload() => {
      'ok': true,
      'data': {
        'unreviewedCount': 4,
        'jobs': ['高级硬件工程师', 'AI效率经理'],
        'batches': [
          {
            'batchId': 'b12',
            'batchNumber': 12,
            'platform': 'liepin',
            'jobTitle': '高级硬件工程师',
            'roundId': 'r_12',
            'isLatest': true,
            'candidates': [
              {
                'uid': 'lu',
                'name': '陆冰冰',
                'platform': 'liepin',
                'jobTitle': '高级硬件工程师',
                'roundId': 'r_12',
                'sourcingChannel': 'recommend',
                'decision': 'recommend',
                'aiDecision': 'recommend',
                'score': 86,
                'summary': '9 年高速数字硬件全流程，主导 18 层主控板量产。',
                'evidence': [
                  {
                    'claim': '主导 18 层高速主控板全流程量产',
                    'sourceQuote': '独立负责 400G 交换机 18 层高速主控板原理图与 SI/PI 仿真验证。',
                  },
                ],
                'gaps': ['超低噪声模拟前端经验待面试核实'],
                'humanVerdict': 'unreviewed',
                'company': '新华三技术有限公司',
                'currentTitle': '高级硬件开发工程师',
                'experienceYears': '9年',
                'city': '合肥',
                'attachment': {
                  'kind': 'original_attachment',
                  'verified': true,
                  'filename': '陆冰冰_简历.pdf',
                  'mimeType': 'application/pdf',
                  'sizeBytes': 1800000,
                  'sha256': 'e4f91a8c2d079999',
                },
                'pushState': {'status': 'not_pushed', 'requestId': null, 'batchId': null},
              },
              {
                'uid': 'hu',
                'name': '胡先生',
                'platform': 'zhilian',
                'jobTitle': 'AI效率经理',
                'roundId': 'r_11',
                'sourcingChannel': 'search',
                'decision': 'recommend',
                'aiDecision': 'recommend',
                'score': 84,
                'summary': '工业电池智能运维 Agent+RAG 落地。',
                'humanVerdict': 'unreviewed',
                'company': '安徽优旦科技',
                'currentTitle': 'AI应用开发工程师',
                'experienceYears': '5年',
                'attachment': {'kind': 'none', 'verified': false},
                'pushState': {'status': 'not_pushed', 'requestId': null, 'batchId': null},
              },
              {
                'uid': 'liao',
                'name': '廖女士',
                'platform': 'zhilian',
                'jobTitle': 'AI效率经理',
                'roundId': 'r_11',
                'sourcingChannel': 'search',
                'decision': 'reject',
                'aiDecision': 'reject',
                'score': 52,
                'summary': '2027 届应届生，缺全职经历。',
                'humanVerdict': 'unreviewed',
                'company': '安徽大学',
                'currentTitle': '硕士研究生',
                'attachment': {'kind': 'none', 'verified': false},
                'pushState': {'status': 'not_pushed', 'requestId': null, 'batchId': null},
              },
              {
                'uid': 'unrated',
                'name': '赵未评',
                'platform': 'boss',
                'jobTitle': '高级硬件工程师',
                'roundId': null,
                'sourcingChannel': 'im',
                'decision': null,
                'score': null,
                'summary': '',
                'humanVerdict': 'unreviewed',
                'company': '某仪器公司',
                'currentTitle': '硬件工程师',
                'attachment': {
                  'kind': 'original_attachment',
                  'verified': true,
                  'filename': '赵未评_简历.pdf',
                  'mimeType': 'application/pdf',
                  'sizeBytes': 900000,
                  'sha256': 'c702b8e110a98888',
                },
                'pushState': {'status': 'not_pushed', 'requestId': null, 'batchId': null},
              },
            ],
          },
        ],
      },
    };

Map<String, Object?> _sampleCandidateDetail(String uid, String name, {String? roundId, String? decision, int? score, bool hasAtt = true}) => {
      'ok': true,
      'data': {
        'profile': {
          'uid': uid,
          'name': name,
          'platform': 'liepin',
          'latestJobTitle': '高级硬件工程师',
          'latestRoundId': roundId,
          'latestDecision': decision,
          'latestAiDecision': decision,
          'latestScore': score,
          'latestSummary': '9 年高速数字硬件全流程，主导 18 层主控板量产。',
          'latestHumanVerdict': 'unreviewed',
          'company': '新华三技术有限公司',
          'currentTitle': '高级硬件开发工程师',
          'experienceYears': '9年',
          'city': '合肥',
          'evaluations': [
            {
              'roundId': roundId ?? '',
              'platform': 'liepin',
              'decision': decision ?? 'recommend',
              'score': score ?? 86,
              'summary': '9 年高速数字硬件全流程，主导 18 层主控板量产。',
              'evidence': [
                {
                  'claim': '主导 18 层高速主控板全流程量产',
                  'sourceQuote': '独立负责 400G 交换机 18 层高速主控板原理图与 SI/PI 仿真验证。',
                },
              ],
              'gaps': ['超低噪声模拟前端经验待面试核实'],
            },
          ],
          'attachment': hasAtt
              ? {
                  'kind': 'original_attachment',
                  'verified': true,
                  'filename': '${name}_简历.pdf',
                  'mimeType': 'application/pdf',
                  'sizeBytes': 1800000,
                  'sha256': 'e4f91a8c2d079999',
                }
              : {'kind': 'none', 'verified': false},
          'pushState': {'status': 'not_pushed', 'requestId': null, 'batchId': null},
        },
        'originalResume': {
          'uid': uid,
          'platform': 'liepin',
          'charCount': 600,
          'fullText': '独立负责 400G 交换机 18 层高速主控板原理图与 SI/PI 仿真验证。',
          'structured': {
            'baseInfo': {'name': name, 'sex': '男', 'age': '32岁', 'city': '合肥', 'workYears': '9年', 'workStatus': '在职'},
            'jobWants': [
              {'titles': ['高级硬件工程师'], 'cities': ['合肥'], 'salary': '34-40K'},
            ],
            'eduExperiences': [
              {'school': '合肥工业大学', 'major': '测控技术与仪器', 'degree': '本科', 'period': '2013.09 - 2017.06', 'isFullTime': true},
            ],
            'workExperiences': [
              {
                'company': '新华三技术有限公司',
                'title': '高级硬件开发工程师',
                'period': '2020.04 - 至今',
                'duty': '独立负责 400G 交换机 18 层高速主控板原理图与 SI/PI 仿真验证。',
              },
            ],
            'projectExperiences': [
              {'name': '400G 核心交换机主控板', 'period': '2022.06 - 2024.11', 'descr': '量产直通率 99.4%。'},
            ],
            'tags': ['18层高速板', 'SI/PI仿真'],
            'selfDescr': '深耕精密硬件研发 9 年。',
          },
        },
      },
    };

class _NoopZhiyuCtrl implements ZhiyuWebHostController {
  final List<Uri> loaded = [];
  @override
  Future<bool> canGoBack() async => false;
  @override
  Future<void> clearSession() async {}
  @override
  Future<void> goBack() async {}
  @override
  Future<void> loadUrl(Uri uri) async => loaded.add(uri);
  @override
  Future<void> reload() async {}
}

Future<(FakeApi, _NoopZhiyuCtrl)> _pumpRecruitingApp(
  WidgetTester tester, {
  Size logicalSize = const Size(390, 844),
  Map<String, Object?> Function()? batchesResponder,
}) async {
  const c = Computer(id: 'c1', name: '传感 Neo', kind: ComputerKind.tailscale, host: 'gw.example.com', port: 443);
  final m = await storeWith([c]);
  final api = FakeApi(sampleState());
  api.gets['recruiting/batches'] = batchesResponder ?? _sampleBatchesPayload;
  api.gets['recruiting/talent-pool/lu'] = () => _sampleCandidateDetail('lu', '陆冰冰', roundId: 'r_12', decision: 'recommend', score: 86);
  api.gets['recruiting/talent-pool/hu'] = () => _sampleCandidateDetail('hu', '胡先生', roundId: 'r_11', decision: 'recommend', score: 84, hasAtt: false);
  api.gets['recruiting/talent-pool/liao'] = () => _sampleCandidateDetail('liao', '廖女士', roundId: 'r_11', decision: 'reject', score: 52, hasAtt: false);
  api.gets['recruiting/talent-pool/unrated'] = () => _sampleCandidateDetail('unrated', '赵未评', roundId: null, decision: null, score: null, hasAtt: true);

  final zhiyuCtrl = _NoopZhiyuCtrl();

  tester.view.physicalSize = Size(logicalSize.width * 3, logicalSize.height * 3);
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
          onControllerReady(zhiyuCtrl);
          return Center(child: Text('ZHIYU_HOST:${initialUri.toString()}'));
        },
      ),
    ],
    child: const DshBotsApp(),
  ));
  await settle(tester);

  // Switch to Tab 2 (Calibration)
  await tester.tap(find.text('Calibration'));
  await settle(tester);
  return (api, zhiyuCtrl);
}

void main() {
  testWidgets('360px narrow screen renders batches, chips, and candidate detail with zero overflow and no fake score for unrated', (tester) async {
    await _pumpRecruitingApp(tester, logicalSize: const Size(360, 780));

    expect(tester.takeException(), isNull);
    expect(find.text('陆冰冰'), findsOneWidget);
    expect(find.text('赵未评'), findsOneWidget);
    // Unrated candidate must NOT show a fake "0" score pill
    expect(find.textContaining('0 '), findsNothing);

    // Filter chip: Has original -> hides 胡先生 and 廖女士
    await tester.tap(find.text('Has original'));
    await settle(tester);
    expect(find.text('陆冰冰'), findsOneWidget);
    expect(find.text('赵未评'), findsOneWidget);
    expect(find.text('胡先生'), findsNothing);

    // Open detail on 360px screen -> zero overflow & structured online resume visible
    await tester.tap(find.text('陆冰冰'));
    await settle(tester);
    expect(tester.takeException(), isNull);
    expect(find.text('合肥工业大学'), findsOneWidget);
    expect(find.text('新华三技术有限公司'), findsWidgets);

    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('Calibration routes roundId != null to rounds PATCH, roundId == null to talent-pool PATCH, and switches AI-reject buttons to Agree AI / Rescue', (tester) async {
    final (api, _) = await _pumpRecruitingApp(tester);

    // 1. roundId != null & AI reject (廖女士) -> bottom dock shows "✓ Agree AI" and "↺ Rescue"
    await tester.tap(find.text('廖女士'));
    await settle(tester);
    expect(find.text('✓ Agree AI'), findsOneWidget);
    expect(find.text('↺ Rescue'), findsOneWidget);

    // Tap Rescue -> opens reason sheet -> pick chip + save -> routes to PATCH recruiting/rounds/r_11/candidates/liao
    await tester.tap(find.byKey(const Key('dock_rescue_btn')));
    await settle(tester);
    await tester.tap(find.text('Strong core tech match'));
    await settle(tester);
    await tester.tap(find.byKey(const Key('reason_save_btn')));
    await settle(tester);

    expect(api.patches.last.$1, 'recruiting/rounds/r_11/candidates/liao');
    expect(api.patches.last.$2['humanVerdict'], 'false_negative');
    expect(api.patches.last.$2['calibrationNote'], contains('Strong core tech match'));

    // Back to list and open roundId == null candidate (赵未评)
    await tester.tap(find.text('Calibration'));
    await settle(tester);
    await tester.tap(find.text('赵未评'));
    await settle(tester);

    // Tap Agree -> routes to PATCH recruiting/talent-pool/unrated/calibration
    await tester.tap(find.byKey(const Key('dock_agree_btn')));
    await settle(tester);
    expect(api.patches.last.$1, 'recruiting/talent-pool/unrated/calibration');
    expect(api.patches.last.$2['humanVerdict'], 'aligned');

    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('Strategy 2 push gates: locked without original, ZHIYU_AUTH_REQUIRED guide, push decouples from humanVerdict & deep-links to Zhiyu batch, exit code 4 locks', (tester) async {
    final (api, zhiyuCtrl) = await _pumpRecruitingApp(tester);

    // 1. Candidate without original attachment (胡先生): Push button is locked and never opens sheet
    await tester.tap(find.text('胡先生'));
    await settle(tester);
    expect(find.text('🔒 Push Zhiyu'), findsOneWidget);
    await tester.tap(find.byKey(const Key('dock_push_btn')));
    await settle(tester);
    expect(find.text('Push to Zhiyu (confirm)'), findsNothing);
    expect(find.textContaining('Strategy 2 gate'), findsWidgets);

    // Wait for floating SnackBar to clear before navigating to next candidate
    await tester.pump(const Duration(seconds: 5));
    await settle(tester);

    // Back to list -> open 陆冰冰 (verified PDF original, humanVerdict = unreviewed)
    await tester.tap(find.text('Calibration'));
    await settle(tester);
    await tester.tap(find.text('陆冰冰'));
    await settle(tester);

    // 2. First open: backend returns ZHIYU_AUTH_REQUIRED -> shows explicit guidance card (NOT empty reviewer list)
    api.gets['recruiting/zhiyu/reviewers'] = () => {
          'ok': false,
          'error': {'code': 'ZHIYU_AUTH_REQUIRED', 'message': 'Desktop Zhiyu auth required'},
        };
    await tester.tap(find.byKey(const Key('dock_push_btn')));
    await settle(tester);
    expect(find.byKey(const Key('zhiyu_auth_required_card')), findsOneWidget);
    expect(find.textContaining('ZHIYU_AUTH_REQUIRED'), findsOneWidget);

    // 3. After desktop auth completes -> retry loads real OneID reviewers with dept/empNo
    api.gets['recruiting/zhiyu/reviewers'] = () => {
          'ok': true,
          'data': {
            'reviewers': [
              {'userId': 'u_cq0182', 'name': '王磊', 'department': '量子计算研发部', 'title': '高级研发经理', 'employeeNo': 'CQ0182'},
              {'userId': 'u_cq0429', 'name': '王磊', 'department': '供应链质量部', 'title': '质量总监', 'employeeNo': 'CQ0429'},
            ],
          },
        };
    await tester.tap(find.text('Retry authorization check'));
    await settle(tester);
    expect(find.text('CQ0182'), findsOneWidget);
    expect(find.text('CQ0429'), findsOneWidget);

    // Select reviewer + confirm push
    api.answers['recruiting/zhiyu/push'] = (body) => {
          'ok': true,
          'data': {
            'status': 'succeeded',
            'batchId': 'ZY-20261209-99',
            'requestId': body['requestId'],
          },
        };
    await tester.tap(find.text('CQ0182'));
    await settle(tester);
    await tester.tap(find.byKey(const Key('push_confirm_btn')));
    await settle(tester);

    final pushPost = api.posts.lastWhere((p) => p.$1 == 'recruiting/zhiyu/push');
    final firstRequestId = pushPost.$2['requestId'] as String;
    expect(firstRequestId, isNotEmpty);
    expect(pushPost.$2['confirmedByUser'], isTrue);
    expect(pushPost.$2['reviewerIds'], ['u_cq0182']);

    // Verify humanVerdict was NOT overwritten by push success!
    final container = ProviderScope.containerOf(tester.element(find.byType(Scaffold).first));
    final luAfterPush = container.read(recruitingBatchesProvider).findCandidate('lu')!;
    expect(luAfterPush.humanVerdict, 'unreviewed');
    expect(luAfterPush.pushState.isSucceeded, isTrue);
    expect(luAfterPush.pushState.batchId, 'ZY-20261209-99');

    // Receipt shows batch ID and 1-tap button jumps straight to Zhiyu segment with ?batch=ZY-20261209-99!
    expect(find.textContaining('ZY-20261209-99'), findsOneWidget);
    await tester.tap(find.byKey(const Key('push_open_in_zhiyu_btn')));
    await settle(tester);
    expect(find.byKey(const Key('zhiyu_direct_status_dot')), findsOneWidget);
    expect(find.text('24×7 Direct'), findsNothing);
    // Deep-link ?batch= auto-hides the bottom 5-Tab NavigationBar for immersive screening.
    expect(find.byType(NavigationBar), findsNothing);
    expect(zhiyuCtrl.loaded.any((u) => u.queryParameters['batch'] == 'ZY-20261209-99') ||
        find.textContaining('ZHIYU_HOST:https://zhiyu.example.com/m/?batch=ZY-20261209-99').evaluate().isNotEmpty, isTrue);

    // 4. Switch back to Calibration -> bottom bar auto-restores -> open 赵未评 (roundId == null, verified PDF) -> exit code 4 locks permanently & uses distinct requestId!
    await tester.tap(find.text('Calibration').first);
    await settle(tester);
    expect(find.byType(NavigationBar), findsOneWidget);
    await tester.tap(find.text('赵未评'));
    await settle(tester);
    api.answers['recruiting/zhiyu/push'] = (body) => {
          'ok': false,
          'error': {
            'code': 'PUSH_RESULT_UNKNOWN',
            'message': 'Exit code 4 unknown',
            'exitCode': 4,
            'requestId': body['requestId'],
          },
        };
    await tester.tap(find.byKey(const Key('dock_push_btn')));
    await settle(tester);
    await tester.tap(find.text('CQ0182'));
    await settle(tester);
    await tester.tap(find.byKey(const Key('push_confirm_btn')));
    await settle(tester);

    final secondRequestId = api.posts.lastWhere((p) => p.$1 == 'recruiting/zhiyu/push').$2['requestId'] as String;
    expect(secondRequestId, isNot(firstRequestId));
    expect(find.byKey(const Key('push_unknown_locked_banner')), findsOneWidget);
    expect(find.byKey(const Key('push_confirm_btn')), findsNothing);
    final zhaoAfter = container.read(recruitingBatchesProvider).findCandidate('unrated')!;
    expect(zhaoAfter.pushState.isUnknownLocked, isTrue);

    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('501 RECRUITING_MOBILE_BRIDGE_UNAVAILABLE displays friendly upgrade prompt', (tester) async {
    await _pumpRecruitingApp(
      tester,
      batchesResponder: () => throw const ApiException(ApiFailure.badResponse, 'RECRUITING_MOBILE_BRIDGE_UNAVAILABLE', 501),
    );

    expect(find.text('Update desktop DSH'), findsOneWidget);
    expect(find.text('Open Zhiyu batches'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
  });

  test('HTTP 401 ZHIYU_AUTH_REQUIRED maps to zhiyuAuthRequired without triggering deviceUnauthorized or cache purge', () async {
    final fakeApi = FakeApi(const {})
      ..gets['recruiting/zhiyu/reviewers'] = () => throw const ApiException(ApiFailure.unauthorized, 'ZHIYU_AUTH_REQUIRED', 401);
    var deviceUnauthorizedCalls = 0;
    final tmpDir = await Directory.systemTemp.createTemp('dsh-rec-401-');
    addTearDown(() => tmpDir.delete(recursive: true));
    final cacheSubDir = Directory('${tmpDir.path}/${ResumeCacheManager.cacheDirName}')..createSync(recursive: true);
    final sentinel = File('${cacheSubDir.path}/sentinel.bin')..writeAsBytesSync([1, 2, 3]);
    final cache = ResumeCacheManager(tempDirProvider: () async => tmpDir);
    final recApi = RecruitingApi(
      api: fakeApi,
      cacheManager: cache,
      onDeviceUnauthorized: () async => deviceUnauthorizedCalls++,
    );

    await expectLater(
      recApi.searchZhiyuReviewers(q: '朱鹏'),
      throwsA(
        isA<RecruitingApiException>()
            .having((e) => e.kind, 'kind', RecruitingErrorKind.zhiyuAuthRequired)
            .having((e) => e.code, 'code', 'ZHIYU_AUTH_REQUIRED'),
      ),
    );
    expect(deviceUnauthorizedCalls, 0);
    expect(sentinel.existsSync(), isTrue);
  });

  test('Transient refresh failure on 401 ONEID_SESSION_REQUIRED preserves OneID session and resume cache', () async {
    final fakeApi = FakeApi(const {})
      ..gets['recruiting/batches'] = () => throw const ApiException(ApiFailure.unauthorized, 'ONEID_SESSION_REQUIRED', 401);
    var expiredCalls = 0;
    String? seenFailedToken;
    final tmpDir = await Directory.systemTemp.createTemp('dsh-rec-transient-');
    addTearDown(() => tmpDir.delete(recursive: true));
    final cacheSubDir = Directory('${tmpDir.path}/${ResumeCacheManager.cacheDirName}')..createSync(recursive: true);
    final sentinel = File('${cacheSubDir.path}/keep.bin')..writeAsBytesSync([9, 8, 7]);
    final cache = ResumeCacheManager(tempDirProvider: () async => tmpDir);

    final recApi = RecruitingApi(
      api: fakeApi,
      cacheManager: cache,
      readOneIdAccessToken: () async => 'expiring-token-1',
      refreshOneIdSessionWithOutcome: ({String? failedAccessToken}) async {
        seenFailedToken = failedAccessToken;
        return OneIdRefreshOutcome.transientError;
      },
      onOneIdSessionExpired: () async => expiredCalls++,
    );

    await expectLater(
      recApi.listBatches(),
      throwsA(
        isA<RecruitingApiException>()
            .having((e) => e.kind, 'kind', RecruitingErrorKind.unreachable)
            .having((e) => e.code, 'code', 'ONEID_REFRESH_UNAVAILABLE'),
      ),
    );
    expect(seenFailedToken, 'expiring-token-1');
    expect(expiredCalls, 0);
    expect(sentinel.existsSync(), isTrue);
  });

  test('RecruitingBatchesNotifier clears stale ONEID_SESSION_REQUIRED error and reloads after fresh OneID login', () async {
    const c = Computer(id: 'c1', name: 'HR Mac', kind: ComputerKind.tailscale, host: 'gw.example.com', port: 443);
    final store = await storeWith([c]);
    await store.write(OneIdAuthNotifier.accessTokenKey, 'expired-token-1');
    await store.write(OneIdAuthNotifier.refreshTokenKey, 'expired-refresh-1');

    var batchesCallCount = 0;
    final fakeHarness = FakeApi(sampleState());
    fakeHarness.gets['recruiting/batches'] = () {
      batchesCallCount++;
      if (batchesCallCount == 1) {
        throw const ApiException(ApiFailure.unauthorized, 'ONEID_SESSION_REQUIRED', 401);
      }
      return _sampleBatchesPayload();
    };

    final oneIdApi = _TestOneIdAuthApi();
    final container = ProviderContainer(
      overrides: [
        prefsProvider.overrideWithValue(store),
        secretsProvider.overrideWithValue(store),
        connectorProvider.overrideWithValue((computer, s) async => FakeLink(fakeHarness)),
        oneIdAuthBaseUrlProvider.overrideWithValue('https://gw.example.com/dshbots-gw'),
        oneIdAuthApiProvider.overrideWithValue(oneIdApi),
        oneIdAuthLinkProvider.overrideWithValue(null),
      ],
    );
    addTearDown(container.dispose);

    // 1. Initial OneID restore succeeds, connection opens, RecruitingBatchesNotifier hits 401 ONEID_SESSION_REQUIRED
    // and refresh fails (401) -> gate closes cleanly.
    container.read(oneIdAuthProvider);
    await container.read(connectionProvider.future);
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(container.read(oneIdAuthProvider).status, OneIdAuthStatus.authenticated);

    // Keep recruitingBatchesProvider observed just like RecruitingBatchesView does.
    final batchesSub = container.listen(recruitingBatchesProvider, (_, _) {});
    addTearDown(batchesSub.close);
    await Future<void>.delayed(const Duration(milliseconds: 50));
    expect(container.read(oneIdAuthProvider).status, OneIdAuthStatus.unauthenticated);

    // 2. User completes fresh OneID login on home screen while connectionProvider stays connected.
    await container.read(oneIdAuthProvider.notifier).loginInteractive();
    oneIdApi.nextExchange = const OneIdExchangeResult(
      status: 'authorized',
      accessToken: 'fresh-token-2',
      refreshToken: 'fresh-refresh-2',
      user: OneIdUser(sub: 'emp-001', name: '张HR'),
    );
    container.read(oneIdAuthProvider.notifier).handleCallbackUri(
          Uri.parse('dshbots://oneid?status=ok'),
          fromInAppWebView: true,
        );
    await Future<void>.delayed(const Duration(milliseconds: 60));

    // 3. RecruitingBatchesNotifier MUST rebuild on the new sessionEpoch, clear stale error, and load batches!
    expect(container.read(oneIdAuthProvider).status, OneIdAuthStatus.authenticated);
    final batchesState = container.read(recruitingBatchesProvider);
    expect(batchesState.error, isNull);
    expect(batchesState.batches, isNotEmpty);
    expect(batchesCallCount, 2);
  });
}

class _TestOneIdAuthApi implements OneIdAuthApi {
  OneIdExchangeResult nextExchange = const OneIdExchangeResult(status: 'pending');

  @override
  Future<OneIdPendingLogin> start({required String mode}) async => OneIdPendingLogin(
        loginId: 'login-1',
        pollToken: 'poll-1',
        authorizeUrl: 'https://oneid.ciqtek.com/oauth2/authorize?mode=$mode',
        mode: mode,
        expiresAt: DateTime.now().millisecondsSinceEpoch + 300000,
      );

  @override
  Future<OneIdExchangeResult> exchange({required String loginId, required String pollToken}) async => nextExchange;

  @override
  Future<OneIdMeResult> me(String accessToken) async =>
      const OneIdMeResult(ok: true, statusCode: 200, user: OneIdUser(sub: 'emp-001', name: '张HR'));

  @override
  Future<OneIdRefreshResult> refresh(String refreshToken) async =>
      const OneIdRefreshResult(ok: false, statusCode: 401, reason: 'oneid_session_expired');

  @override
  Future<OneIdZhiyuSsoTicketResult> requestZhiyuSsoTicket({
    required String accessToken,
    String returnTo = '/m/',
  }) async =>
      const OneIdZhiyuSsoTicketResult(ok: false, statusCode: 501, reason: 'zhiyu_sso_not_configured');

  @override
  Future<void> logout({required String scope, String? accessToken, String? refreshToken}) async {}
}
