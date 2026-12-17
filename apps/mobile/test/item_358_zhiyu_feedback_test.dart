import 'dart:async';

import 'package:dsh_bots/auth/oneid_auth.dart';
import 'package:dsh_bots/core/api.dart';
import 'package:dsh_bots/core/computer.dart';
import 'package:dsh_bots/core/recruiting_models.dart';
import 'package:dsh_bots/state/providers.dart';
import 'package:dsh_bots/state/recruiting_state.dart';
import 'package:dsh_bots/ui/app.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'support.dart';

Map<String, Object?> _zhiyuFeedbackBatchesPayload() => {
      'ok': true,
      'data': {
        'unreviewedCount': 2,
        'zhiyuLastSyncAt': '2026-12-17T07:30:00.000Z',
        'jobs': ['嵌入式软件工程师'],
        'batches': [
          {
            'batchId': 'b-358-1',
            'batchNumber': 1,
            'platform': 'boss',
            'jobTitle': '嵌入式软件工程师',
            'roundId': 'r_358_1',
            'isLatest': true,
            'candidates': [
              {
                'uid': 'cand-int',
                'name': '陈约面',
                'platform': 'boss',
                'jobTitle': '嵌入式软件工程师',
                'roundId': 'r_358_1',
                'decision': 'recommend',
                'aiDecision': 'recommend',
                'score': 92,
                'summary': '9年嵌入式Linux驱动与仪器量产经验',
                'humanVerdict': 'aligned',
                'company': '某精密仪器公司',
                'currentTitle': '资深嵌入式工程师',
                'experienceYears': '9年',
                'attachment': {'kind': 'none', 'verified': false},
                'pushState': {'status': 'succeeded', 'requestId': 'req-1', 'batchId': 'zy-batch-1'},
                'zhiyuScreening': {
                  'batchId': 'zy-batch-1',
                  'aggregatedStatus': 'interview',
                  'reviewerCount': 2,
                  'primaryReviewerName': '张总监',
                  'primaryNote': '架构扎实，联系 13812345678 安排一面',
                  'latestUpdatedAt': '2026-12-17T07:20:00.000Z',
                  'reviewers': [
                    {
                      'reviewerId': 'u-1',
                      'reviewerName': '张总监',
                      'status': 'interview',
                      'note': '架构扎实，联系 13812345678 安排一面',
                      'updatedAt': '2026-12-17T07:20:00.000Z',
                    },
                    {
                      'reviewerId': 'u-2',
                      'reviewerName': '李工',
                      'status': 'hold',
                      'note': '',
                      'updatedAt': '2026-12-17T07:10:00.000Z',
                    },
                  ],
                  'syncedAt': '2026-12-17T07:30:00.000Z',
                },
              },
              {
                'uid': 'cand-rej',
                'name': '赵拒筛',
                'platform': 'zhilian',
                'jobTitle': '嵌入式软件工程师',
                'roundId': 'r_358_1',
                'decision': 'recommend',
                'aiDecision': 'recommend',
                'score': 83,
                'summary': '偏高校实验室原型开发',
                'humanVerdict': 'unreviewed',
                'company': '某高校实验室',
                'currentTitle': '研究助理',
                'experienceYears': '3年',
                'attachment': {'kind': 'none', 'verified': false},
                'pushState': {'status': 'succeeded', 'requestId': 'req-2', 'batchId': 'zy-batch-1'},
                'zhiyuScreening': {
                  'batchId': 'zy-batch-1',
                  'aggregatedStatus': 'reject',
                  'reviewerCount': 1,
                  'primaryReviewerName': '陈明',
                  'primaryNote': '缺工业级量产驱动经验',
                  'latestUpdatedAt': '2026-12-17T07:15:00.000Z',
                  'reviewers': [
                    {
                      'reviewerId': 'u-3',
                      'reviewerName': '陈明',
                      'status': 'reject',
                      'note': '缺工业级量产驱动经验',
                      'updatedAt': '2026-12-17T07:15:00.000Z',
                    },
                  ],
                  'syncedAt': '2026-12-17T07:30:00.000Z',
                },
              },
              {
                'uid': 'cand-hold',
                'name': '周待定',
                'platform': 'boss',
                'jobTitle': '嵌入式软件工程师',
                'roundId': 'r_358_1',
                'decision': 'review',
                'score': 78,
                'summary': 'FPGA与嵌入式混合背景',
                'humanVerdict': 'unreviewed',
                'attachment': {'kind': 'none', 'verified': false},
                'pushState': {'status': 'succeeded', 'requestId': 'req-3', 'batchId': 'zy-batch-1'},
                'zhiyuScreening': {
                  'batchId': 'zy-batch-1',
                  'aggregatedStatus': 'hold',
                  'reviewerCount': 1,
                  'primaryReviewerName': '孙工',
                  'primaryNote': '对比后续候选人再定',
                  'reviewers': [
                    {
                      'reviewerName': '孙工',
                      'status': 'hold',
                      'note': '对比后续候选人再定',
                    },
                  ],
                },
              },
              {
                'uid': 'cand-pend',
                'name': '吴待筛',
                'platform': 'boss',
                'jobTitle': '嵌入式软件工程师',
                'roundId': 'r_358_1',
                'decision': 'recommend',
                'score': 85,
                'summary': '驱动与实时系统经验',
                'humanVerdict': 'aligned',
                'attachment': {'kind': 'none', 'verified': false},
                'pushState': {'status': 'succeeded', 'requestId': 'req-4', 'batchId': 'zy-batch-2'},
                'zhiyuScreening': {
                  'batchId': 'zy-batch-2',
                  'aggregatedStatus': 'pending',
                  'reviewerCount': 0,
                  'reviewers': const [],
                },
              },
            ],
          },
        ],
      },
    };

class _TestOneIdAuthNotifier extends OneIdAuthNotifier {
  @override
  OneIdAuthState build() => const OneIdAuthState(
        status: OneIdAuthStatus.authenticated,
        user: OneIdUser(sub: 'hr-sub-1', name: '张HR'),
        sessionEpoch: 1,
      );

  void bumpSessionEpochAndSignOut() {
    state = OneIdAuthState(
      status: OneIdAuthStatus.unauthenticated,
      sessionEpoch: state.sessionEpoch + 1,
    );
  }
}

void main() {
  test('defensively parses CandidateZhiyuScreening (null on legacy host & masks raw phones)', () {
    expect(CandidateZhiyuScreening.parse(null), isNull);
    expect(CandidateZhiyuScreening.parse(const {}), isNull);
    final parsed = CandidateZhiyuScreening.parse({
      'batchId': 'zy-1',
      'aggregatedStatus': 'interview',
      'primaryReviewerName': '张总监',
      'primaryNote': '请拨打 13812345678 联系',
      'reviewers': [
        {'reviewerName': '张总监', 'status': 'interview', 'note': '手机 13900139000 可沟通'},
      ],
    })!;
    expect(parsed.aggregatedStatus, 'interview');
    expect(parsed.primaryNote, contains('138****5678'));
    expect(parsed.primaryNote, isNot(contains('13812345678')));
    expect(parsed.reviewers.first.note, contains('139****9000'));
    expect(parsed.reviewers.first.note, isNot(contains('13900139000')));
  });

  testWidgets(
    'E-358-08: 360x800 1.0x & 1.15x renders 4-state Zhiyu pills, quick filters, and detail Zhiyu card with multi-reviewers + refresh and 0 RenderFlex overflows',
    (tester) async {
      const comp = Computer(
        id: 'c-358',
        name: 'HR-Mac',
        kind: ComputerKind.tailscale,
        host: 'gw.example.com',
        port: 443,
      );
      final store = await storeWith([comp]);
      final api = FakeApi(sampleState());
      var syncCalls = 0;
      api.gets['recruiting/batches'] = _zhiyuFeedbackBatchesPayload;
      api.gets['recruiting/talent-pool/cand-int'] = () => {
            'ok': true,
            'data': {
              'profile': {
                'uid': 'cand-int',
                'name': '陈约面',
                'platform': 'boss',
                'jobTitle': '嵌入式软件工程师',
                'latestDecision': 'recommend',
                'latestScore': 92,
                'latestSummary': '9年嵌入式Linux驱动与仪器量产经验',
                'latestHumanVerdict': 'aligned',
                'latestPushState': {'status': 'succeeded', 'requestId': 'req-1', 'batchId': 'zy-batch-1'},
              },
              'zhiyuScreening': (_zhiyuFeedbackBatchesPayload()['data'] as Map)['batches'][0]['candidates'][0]['zhiyuScreening'],
              'rawResumeText': '嵌入式Linux驱动开发与精密仪器量产交付经历。',
            },
          };
      api.answers['recruiting/zhiyu/sync-results'] = (body) {
        syncCalls++;
        return {
          'ok': true,
          'data': {
            'synced': true,
            'skippedByTtl': false,
            'degraded': false,
            'degradedError': null,
            'lastSyncAt': '2026-12-17T07:35:00.000Z',
            'updatedCandidates': 1,
          },
        };
      };

      tester.view.physicalSize = const Size(360 * 3, 800 * 3);
      tester.view.devicePixelRatio = 3;
      addTearDown(tester.view.reset);

      final overflowErrors = <FlutterErrorDetails>[];
      final oldHandler = FlutterError.onError;
      FlutterError.onError = (details) {
        if (details.exceptionAsString().contains('overflowed')) {
          overflowErrors.add(details);
        } else {
          oldHandler?.call(details);
        }
      };
      addTearDown(() => FlutterError.onError = oldHandler);
      addTearDown(tester.platformDispatcher.clearLocaleTestValue);
      addTearDown(tester.platformDispatcher.clearLocalesTestValue);

      for (final scale in [1.0, 1.15]) {
        await tester.pumpWidget(const SizedBox());
        await tester.pump();
        tester.platformDispatcher.localeTestValue = const Locale('zh');
        tester.platformDispatcher.localesTestValue = const [Locale('zh')];

        await tester.pumpWidget(
          ProviderScope(
            retry: (_, _) => null,
            overrides: [
              prefsProvider.overrideWithValue(store),
              secretsProvider.overrideWithValue(store),
              connectorProvider.overrideWithValue((c, s) async => FakeLink(api)),
              zhiyuWebUrlProvider.overrideWithValue('https://zhiyu.example.com/m/'),
            ],
            child: MediaQuery(
              data: MediaQueryData(
                size: const Size(360, 800),
                textScaler: TextScaler.linear(scale),
              ),
              child: const DshBotsApp(),
            ),
          ),
        );
        await settle(tester);

        // Open Tab 2 (Calibration)
        await tester.tap(find.byIcon(Icons.how_to_reg_outlined));
        await settle(tester);

        // All 4 semantic Zhiyu badges render
        expect(find.text('知遇·约面'), findsWidgets);
        expect(find.text('知遇·不合适'), findsWidgets);
        expect(find.text('知遇·待定'), findsOneWidget);
        expect(find.text('知遇·待筛'), findsOneWidget);

        // Tap Zhiyu Reject quick filter chip -> only 赵拒筛 remains
        final rejChip = find.byKey(const Key('filter_chip_zhiyu_reject'));
        await tester.drag(find.byKey(const Key('filter_chip_unsuitable')), const Offset(-220, 0));
        await settle(tester);
        await tester.tap(rejChip);
        await settle(tester);
        expect(find.text('赵拒筛'), findsOneWidget);
        expect(find.text('陈约面'), findsNothing);

        // Untoggle reject chip -> back to all
        await tester.tap(rejChip);
        await settle(tester);
        expect(find.text('陈约面'), findsOneWidget);

        // Open detail page for 陈约面 -> verify _ZhiyuScreeningResultCard with multi-reviewers + empty note + refresh
        await tester.tap(find.text('陈约面'));
        await settle(tester);
        expect(find.byKey(const Key('zhiyu_screening_result_card')), findsOneWidget);
        expect(find.text('张总监'), findsOneWidget);
        expect(find.textContaining('138****5678'), findsOneWidget);
        expect(find.textContaining('13812345678'), findsNothing);
        expect(find.text('李工'), findsOneWidget);
        expect(find.text('暂未填写评语'), findsOneWidget);
        expect(find.byKey(const Key('zhiyu_card_open_batch_btn')), findsOneWidget);

        // Tap refresh button -> invokes POST recruiting/zhiyu/sync-results
        final callsBefore = syncCalls;
        await tester.tap(find.byKey(const Key('zhiyu_card_refresh_btn')));
        await settle(tester);
        expect(syncCalls, greaterThan(callsBefore));
      }

      expect(overflowErrors, isEmpty, reason: 'Expected 0 RenderFlex overflows on 360x800 at 1.0x & 1.15x');
      await tester.pumpWidget(const SizedBox());
    },
  );

  testWidgets(
    'E-358-08: offline cached snapshot expands for same computer & immediately purges on computer switch or OneID sessionEpoch change',
    (tester) async {
      const compA = Computer(
        id: 'comp-a',
        name: 'HR-Mac-A',
        kind: ComputerKind.tailscale,
        host: 'a.example.com',
        port: 443,
      );
      const compB = Computer(
        id: 'comp-b',
        name: 'HR-Mac-B',
        kind: ComputerKind.tailscale,
        host: 'b.example.com',
        port: 443,
      );
      final store = await storeWith([compA, compB]);
      final api = FakeApi(sampleState());
      api.gets['recruiting/batches'] = _zhiyuFeedbackBatchesPayload;
      var failConnect = false;

      tester.view.physicalSize = const Size(360 * 3, 800 * 3);
      tester.view.devicePixelRatio = 3;
      tester.platformDispatcher.localeTestValue = const Locale('zh');
      tester.platformDispatcher.localesTestValue = const [Locale('zh')];
      addTearDown(tester.view.reset);
      addTearDown(tester.platformDispatcher.clearLocaleTestValue);
      addTearDown(tester.platformDispatcher.clearLocalesTestValue);

      final authNotifier = _TestOneIdAuthNotifier();
      final container = ProviderContainer(
        retry: (_, _) => null,
        overrides: [
          prefsProvider.overrideWithValue(store),
          secretsProvider.overrideWithValue(store),
          oneIdAuthProvider.overrideWith(() => authNotifier),
          connectorProvider.overrideWithValue((c, s) async {
            if (failConnect) {
              throw const ApiException(ApiFailure.unreachable, 'host offline');
            }
            return FakeLink(api);
          }),
          zhiyuWebUrlProvider.overrideWithValue('https://zhiyu.example.com/m/'),
        ],
      );
      addTearDown(container.dispose);

      await tester.pumpWidget(
        UncontrolledProviderScope(
          container: container,
          child: const DshBotsApp(),
        ),
      );
      await settle(tester);

      // Load Tab 2 online on comp-a so in-memory snapshot is captured
      await tester.tap(find.byIcon(Icons.how_to_reg_outlined));
      await settle(tester);
      expect(find.text('陈约面'), findsOneWidget);

      // Now comp-a goes offline -> offline card appears WITH expandable cached snapshot
      failConnect = true;
      unawaited(container.read(connectionProvider.notifier).reconnect());
      await settle(tester);

      expect(find.byKey(const Key('offline_cached_snapshot_toggle')), findsOneWidget);
      await tester.tap(find.byKey(const Key('offline_cached_snapshot_toggle')));
      await settle(tester);
      expect(find.text('陈约面'), findsOneWidget);
      expect(find.text('知遇·约面'), findsWidgets);

      // Switch to comp-b while offline -> cached snapshot from comp-a MUST be purged immediately (0 cross-computer leak!)
      unawaited(container.read(computersProvider.notifier).use('comp-b'));
      await settle(tester);
      expect(find.byKey(const Key('offline_cached_snapshot_toggle')), findsNothing);
      expect(find.text('陈约面'), findsNothing);

      // Also verify OneID sessionEpoch change purges snapshot on same computer
      failConnect = false;
      unawaited(container.read(computersProvider.notifier).use('comp-a'));
      await settle(tester);
      expect(container.read(recruitingBatchesProvider).batches, isNotEmpty);

      failConnect = true;
      authNotifier.bumpSessionEpochAndSignOut();
      await settle(tester);
      expect(container.read(recruitingBatchesProvider).batches, isEmpty);

      await tester.pumpWidget(const SizedBox());
    },
  );
}
