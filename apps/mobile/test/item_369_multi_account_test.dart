import 'dart:io';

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

Map<String, Object?> _multiAccountBatchesPayload() => {
      'ok': true,
      'data': {
        'configuredAccounts': {
          'boss': [
            {
              'platform': 'boss',
              'accountId': 'default',
              'accountLabel': '主号',
              'accountName': '陈帆',
              'displayName': '陈帆',
              'isDefault': true,
              'state': 'ready',
              'isLoggedOut': false,
            },
            {
              'platform': 'boss',
              'accountId': 'slot2',
              'accountLabel': '副号2',
              'accountName': null,
              'displayName': '副号2',
              'isDefault': false,
              'state': 'ready',
              'isLoggedOut': false,
            },
            {
              'platform': 'boss',
              'accountId': 'slot3',
              'accountLabel': '副号3',
              'accountName': null,
              'displayName': '副号3',
              'isDefault': false,
              'state': 'logged_out',
              'isLoggedOut': true,
            },
          ],
          'zhilian': [
            {
              'platform': 'zhilian',
              'accountId': 'default',
              'accountLabel': '主账号',
              'accountName': '张敏',
              'displayName': '张敏',
              'isDefault': true,
              'state': 'ready',
              'isLoggedOut': false,
            },
            {
              'platform': 'zhilian',
              'accountId': 'east',
              'accountLabel': '华东副号',
              'accountName': null,
              'displayName': '华东副号',
              'isDefault': false,
              'state': 'ready',
              'isLoggedOut': false,
            },
          ],
          'liepin': [
            {
              'platform': 'liepin',
              'accountId': 'default',
              'accountLabel': '主账号',
              'accountName': '王芳',
              'displayName': '王芳',
              'isDefault': true,
              'state': 'ready',
              'isLoggedOut': false,
            },
          ],
        },
        'jobs': ['硬件工程师', '算法工程师'],
        'batches': [
          {
            'batchId': 'b-boss-default',
            'batchNumber': 2,
            'platform': 'boss',
            'accountId': 'default',
            'accountLabel': '主号',
            'accountName': '陈帆',
            'accountDisplayName': '陈帆',
            'jobTitle': '硬件工程师',
            'roundId': 'r_boss_def',
            'isLatest': true,
            'candidates': [
              {
                'uid': 'cand_lin',
                'name': '林主号',
                'platform': 'boss',
                'accountId': 'default',
                'accountLabel': '主号',
                'accountName': '陈帆',
                'accountDisplayName': '陈帆',
                'jobTitle': '硬件工程师',
                'roundId': 'r_boss_def',
                'decision': 'recommend',
                'aiDecision': 'recommend',
                'score': 91,
                'summary': '10年精密仪器模拟电路量产设计',
                'humanVerdict': 'unreviewed',
                'company': '仪器科技A',
                'currentTitle': '资深硬件工程师',
                'experienceYears': '10年',
                'attachment': {'kind': 'none', 'verified': false},
              },
            ],
          },
          {
            'batchId': 'b-boss-slot2',
            'batchNumber': 1,
            'platform': 'boss',
            'accountId': 'slot2',
            'accountLabel': '副号2',
            'accountDisplayName': '副号2',
            'jobTitle': '硬件工程师',
            'roundId': 'r_boss_slot2',
            'isLatest': false,
            'candidates': [
              {
                'uid': 'cand_lin',
                'name': '林副号',
                'platform': 'boss',
                'accountId': 'slot2',
                'accountLabel': '副号2',
                'accountDisplayName': '副号2',
                'jobTitle': '硬件工程师',
                'roundId': 'r_boss_slot2',
                'decision': 'review',
                'aiDecision': 'review',
                'score': 82,
                'summary': '6年高速PCB与FPGA硬件开发',
                'humanVerdict': 'unreviewed',
                'company': '光电设备B',
                'currentTitle': '硬件研发工程师',
                'experienceYears': '6年',
                'attachment': {'kind': 'none', 'verified': false},
              },
            ],
          },
          {
            'batchId': 'b-lp-default',
            'batchNumber': 1,
            'platform': 'liepin',
            'accountId': 'default',
            'accountName': '王芳',
            'accountDisplayName': '王芳',
            'jobTitle': '算法工程师',
            'roundId': 'r_lp_def',
            'isLatest': false,
            'candidates': [
              {
                'uid': 'lp_cand_1',
                'name': '周猎聘',
                'platform': 'liepin',
                'accountId': 'default',
                'accountName': '王芳',
                'accountDisplayName': '王芳',
                'jobTitle': '算法工程师',
                'roundId': 'r_lp_def',
                'decision': 'recommend',
                'score': 88,
                'summary': '图像重建与信号处理算法专家',
                'humanVerdict': 'unreviewed',
                'company': '量子研究院',
                'currentTitle': '高级算法工程师',
                'experienceYears': '7年',
                'attachment': {'kind': 'none', 'verified': false},
              },
            ],
          },
        ],
      },
    };

Map<String, Object?> _legacySingleAccountBatchesPayload() => {
      'ok': true,
      'data': {
        'jobs': ['硬件工程师'],
        'batches': [
          {
            'batchId': 'b-legacy-1',
            'batchNumber': 1,
            'platform': 'boss',
            'jobTitle': '硬件工程师',
            'roundId': 'r_legacy',
            'isLatest': true,
            'candidates': [
              {
                'uid': 'legacy_uid_1',
                'name': '旧版候选人',
                'platform': 'boss',
                'jobTitle': '硬件工程师',
                'roundId': 'r_legacy',
                'decision': 'recommend',
                'score': 86,
                'summary': '来自未升级桌面端（无 configuredAccounts 字段）的简历',
                'humanVerdict': 'unreviewed',
                'company': '老版本公司',
                'currentTitle': '硬件工程师',
                'experienceYears': '5年',
                'attachment': {'kind': 'none', 'verified': false},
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
        user: OneIdUser(sub: 'hr-sub-369', name: '张HR'),
        sessionEpoch: 1,
      );

  void signOutAndBumpEpoch() {
    state = OneIdAuthState(
      status: OneIdAuthStatus.unauthenticated,
      sessionEpoch: state.sessionEpoch + 1,
    );
  }
}

void main() {
  test('E-369-07: pubspec.yaml version is >= 1.2.10+17', () {
    final pubspec = File('pubspec.yaml').readAsStringSync();
    final match = RegExp(r'^version:\s*(\d+)\.(\d+)\.(\d+)\+(\d+)\s*$', multiLine: true).firstMatch(pubspec);
    expect(match, isNotNull);
    final major = int.parse(match!.group(1)!);
    final minor = int.parse(match.group(2)!);
    final patch = int.parse(match.group(3)!);
    final build = int.parse(match.group(4)!);
    expect(build, greaterThanOrEqualTo(17));
    expect(major * 1000000 + minor * 1000 + patch, greaterThanOrEqualTo(1 * 1000000 + 2 * 1000 + 10));
  });

  test(
    'E-369-07: tolerant configuredAccounts parsing, placeholder filtering, homonym disambiguation, and legacy host fallback',
    () {
      // Placeholder accountName falls back to accountLabel > default("主账号")/accountId
      expect(
        resolveBaseRecruitingAccountDisplayName(
          accountId: 'slot2',
          accountName: 'BOSS直聘账号',
          accountLabel: '副号2',
        ),
        '副号2',
      );
      expect(
        resolveBaseRecruitingAccountDisplayName(
          accountId: 'default',
          accountName: 'BOSS直聘账号 (default)',
          accountLabel: null,
        ),
        '主账号',
      );
      expect(
        resolveBaseRecruitingAccountDisplayName(
          accountId: 'slot9',
          accountName: null,
          accountLabel: null,
        ),
        'slot9',
      );

      // Same-platform homonym disambiguation
      final parsed = parseConfiguredAccountsMap({
        'boss': [
          {
            'platform': 'boss',
            'accountId': 'default',
            'accountLabel': '主号',
            'accountName': '陈帆',
            'isDefault': true,
            'state': 'ready',
          },
          {
            'platform': 'boss',
            'accountId': 'slot2',
            'accountLabel': '副号2',
            'accountName': '陈帆',
            'isDefault': false,
            'state': 'ready',
          },
        ],
      });
      expect(parsed['boss']!.map((s) => s.displayName).toList(), ['陈帆(主号)', '陈帆(副号2)']);

      // Multi-account response counts same-uid across 2 accounts as 2 unique candidates
      final multiRes = RecruitingBatchesResponse.parse(_multiAccountBatchesPayload());
      expect(multiRes.totalUniqueCandidates, 3);
      expect(multiRes.unreviewedCount, 3);
      expect(multiRes.configuredAccounts['boss'], hasLength(3));
      expect(multiRes.configuredAccounts['boss']![2].isLoggedOut, isTrue);

      // Legacy desktop host lacking configuredAccounts & accountId degrades gracefully
      final legacyRes = RecruitingBatchesResponse.parse(_legacySingleAccountBatchesPayload());
      expect(legacyRes.configuredAccounts, isEmpty);
      expect(legacyRes.batches.single.normalizedAccountId, 'default');
      expect(legacyRes.batches.single.candidates.single.normalizedAccountId, 'default');
      final legacyState = RecruitingBatchesState(
        batches: legacyRes.batches,
        configuredAccounts: legacyRes.configuredAccounts,
      );
      expect(legacyState.hasAnyMultiAccount, isFalse);
      expect(legacyState.accountFilterSlots(), isEmpty);

      // CalibrationUpdateRequest & ZhiyuPushRequest serialize accountId
      const calReq = CalibrationUpdateRequest(
        humanVerdict: 'aligned',
        calibrationNote: 'ok',
        platform: 'boss',
        accountId: 'slot2',
      );
      expect(calReq.toJson()['accountId'], 'slot2');

      const pushReq = ZhiyuPushRequest(
        platform: 'boss',
        candidateUids: ['cand_lin'],
        reviewerIds: ['u-1'],
        confirmedByUser: true,
        requestId: 'req-1',
        accountId: 'slot2',
        accountLabel: '副号2',
      );
      expect(pushReq.toJson()['accountId'], 'slot2');
      expect(pushReq.toJson()['accountLabel'], '副号2');
    },
  );

  test('E-369-07: RecruitingBatchesNotifier isolates same-uid calibration, pushState, and drafts by platform:accountId:uid', () async {
    final res = RecruitingBatchesResponse.parse(_multiAccountBatchesPayload());
    final container = ProviderContainer();
    addTearDown(container.dispose);

    final notifier = container.read(recruitingBatchesProvider.notifier);
    // Seed state directly via update/apply paths after simulating loaded batches
    notifier.state = RecruitingBatchesState(
      batches: res.batches,
      configuredAccounts: res.configuredAccounts,
      unreviewedCount: res.unreviewedCount,
      loadedOnce: true,
    );

    // Calibrate ONLY boss:slot2:cand_lin
    notifier.applyCalibration(
      uid: 'cand_lin',
      platform: 'boss',
      accountId: 'slot2',
      humanVerdict: 'aligned',
      calibrationNote: '副号合适',
    );
    final defCand = container.read(recruitingBatchesProvider).findCandidate('cand_lin', platform: 'boss', accountId: 'default')!;
    final slot2Cand = container.read(recruitingBatchesProvider).findCandidate('cand_lin', platform: 'boss', accountId: 'slot2')!;
    expect(defCand.humanVerdict, 'unreviewed');
    expect(slot2Cand.humanVerdict, 'aligned');
    expect(slot2Cand.calibrationNote, '副号合适');
    expect(container.read(recruitingBatchesProvider).unreviewedCount, 2);

    // Push ONLY boss:default:cand_lin
    notifier.applyPushState(
      uid: 'cand_lin',
      platform: 'boss',
      accountId: 'default',
      pushState: const CandidatePushStateInfo(status: 'succeeded', requestId: 'req-def', batchId: 'zy-def'),
    );
    expect(
      container.read(recruitingBatchesProvider).findCandidate('cand_lin', platform: 'boss', accountId: 'default')!.pushState.isSucceeded,
      isTrue,
    );
    expect(
      container.read(recruitingBatchesProvider).findCandidate('cand_lin', platform: 'boss', accountId: 'slot2')!.pushState.isSucceeded,
      isFalse,
    );

    // Reason drafts stay isolated per account slot
    notifier.saveDraft('cand_lin', 'false_positive', chips: {'薪资偏高'}, customText: '主号备注', platform: 'boss', accountId: 'default');
    notifier.saveDraft('cand_lin', 'false_positive', chips: {'学历不符'}, customText: '副号备注', platform: 'boss', accountId: 'slot2');
    expect(notifier.draftFor('cand_lin', 'false_positive', platform: 'boss', accountId: 'default').customText, '主号备注');
    expect(notifier.draftFor('cand_lin', 'false_positive', platform: 'boss', accountId: 'slot2').customText, '副号备注');
  });

  testWidgets(
    'E-369-08: 360x800 1.0x & 1.15x renders 30px multi-account chips (incl. 0-item & logged-out), primary/secondary badges, detail isolation, and 0 RenderFlex overflows',
    (tester) async {
      const comp = Computer(
        id: 'c-369',
        name: 'HR-Mac',
        kind: ComputerKind.tailscale,
        host: 'gw.example.com',
        port: 443,
      );
      final store = await storeWith([comp]);
      final api = FakeApi(sampleState());
      api.gets['recruiting/batches'] = _multiAccountBatchesPayload;
      api.gets['recruiting/talent-pool/cand_lin'] = () => {
            'ok': true,
            'data': {
              'profile': {
                'uid': 'cand_lin',
                'name': '林副号',
                'platform': 'boss',
                'accountId': 'slot2',
                'accountLabel': '副号2',
                'accountDisplayName': '副号2',
                'jobTitle': '硬件工程师',
                'latestDecision': 'review',
                'latestScore': 82,
                'latestSummary': '6年高速PCB与FPGA硬件开发',
                'latestHumanVerdict': 'unreviewed',
              },
              'rawResumeText': '高速PCB与FPGA精密硬件量产经验。',
            },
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

        // Open Tab 2 (Calibration) — 3-segment capsule stays intact
        await tester.tap(find.byIcon(Icons.how_to_reg_outlined));
        await settle(tester);
        expect(find.text('校准台'), findsWidgets);
        expect(find.text('知遇'), findsWidgets);
        expect(find.text('AI 电话'), findsWidgets);

        // 30px single-row account filter strip renders with 0-item Zhilian slot, primary, secondary, and logged-out BOSS slots
        final accountRail = find.byKey(const Key('mobile_account_filter_row'));
        expect(accountRail, findsOneWidget);
        expect(find.byKey(const Key('mobile_account_chip_all')), findsOneWidget);
        expect(find.byKey(const Key('mobile_account_chip_zhilian:east')), findsOneWidget);

        // Both same-uid candidates render independently with distinct account badges
        expect(find.text('林主号'), findsOneWidget);
        expect(find.text('林副号'), findsOneWidget);
        expect(find.byKey(const Key('batch_account_badge_b-boss-default')), findsOneWidget);
        expect(find.byKey(const Key('batch_account_badge_b-boss-slot2')), findsOneWidget);
        expect(find.byKey(const Key('cand_account_badge_boss:default:cand_lin')), findsOneWidget);
        expect(find.byKey(const Key('cand_account_badge_boss:slot2:cand_lin')), findsOneWidget);
        // Single-account Liepin batch has NO redundant batch account badge
        expect(find.byKey(const Key('batch_account_badge_b-lp-default')), findsNothing);

        // Scroll horizontal 30px rail to BOSS·陈帆 & BOSS·副号2 chips and filter strictly to 林副号
        await tester.drag(accountRail, const Offset(-320, 0));
        await settle(tester);
        expect(find.byKey(const Key('mobile_account_chip_boss:default')), findsOneWidget);
        final slot2Chip = find.byKey(const Key('mobile_account_chip_boss:slot2'));
        await tester.ensureVisible(slot2Chip);
        await settle(tester);
        await tester.tap(slot2Chip);
        await settle(tester);
        expect(find.text('林副号'), findsOneWidget);
        expect(find.text('林主号'), findsNothing);

        // Open 林副号 detail page -> shows BOSS·副号2 badge cleanly in subtitle
        await tester.tap(find.text('林副号'));
        await settle(tester);
        expect(find.byKey(const Key('detail_account_badge')), findsOneWidget);
        expect(find.text('BOSS·副号2'), findsWidgets);

        // Pop back to list and scroll to logged-out slot -> renders Chinese logged-out guidance card
        await tester.tap(find.byIcon(Icons.chevron_left_rounded));
        await settle(tester);
        await tester.drag(accountRail, const Offset(-360, 0));
        await settle(tester);
        final slot3Chip = find.byKey(const Key('mobile_account_chip_boss:slot3'));
        await tester.ensureVisible(slot3Chip);
        await settle(tester);
        await tester.tap(slot3Chip);
        await settle(tester);
        expect(find.text('BOSS·副号3 尚未登录'), findsOneWidget);
      }

      expect(overflowErrors, isEmpty, reason: 'Expected 0 RenderFlex overflows on 360x800 at 1.0x & 1.15x');
      await tester.pumpWidget(const SizedBox());
    },
  );

  testWidgets(
    'E-369-08: single-account / legacy host hides account filter row completely (0px) and offline snapshot purges on OneID sign-out',
    (tester) async {
      const comp = Computer(
        id: 'c-legacy',
        name: 'Legacy-Mac',
        kind: ComputerKind.tailscale,
        host: 'legacy.example.com',
        port: 443,
      );
      final store = await storeWith([comp]);
      final api = FakeApi(sampleState());
      api.gets['recruiting/batches'] = _legacySingleAccountBatchesPayload;
      var offline = false;

      tester.view.physicalSize = const Size(360 * 3, 800 * 3);
      tester.view.devicePixelRatio = 3;
      tester.platformDispatcher.localeTestValue = const Locale('zh');
      tester.platformDispatcher.localesTestValue = const [Locale('zh')];
      addTearDown(tester.view.reset);
      addTearDown(tester.platformDispatcher.clearLocaleTestValue);
      addTearDown(tester.platformDispatcher.clearLocalesTestValue);

      final authNotifier = _TestOneIdAuthNotifier();
      await tester.pumpWidget(
        ProviderScope(
          retry: (_, _) => null,
          overrides: [
            prefsProvider.overrideWithValue(store),
            secretsProvider.overrideWithValue(store),
            oneIdAuthProvider.overrideWith(() => authNotifier),
            connectorProvider.overrideWithValue((c, s) async {
              if (offline) throw const ApiException(ApiFailure.unreachable, 'offline');
              return FakeLink(api);
            }),
            zhiyuWebUrlProvider.overrideWithValue('https://zhiyu.example.com/m/'),
          ],
          child: const MediaQuery(
            data: MediaQueryData(size: Size(360, 800)),
            child: DshBotsApp(),
          ),
        ),
      );
      await settle(tester);

      await tester.tap(find.byIcon(Icons.how_to_reg_outlined));
      await settle(tester);

      // Strictly 0px hidden in single-account / legacy desktop mode
      expect(find.byKey(const Key('mobile_account_filter_row')), findsNothing);
      expect(find.byKey(const Key('batch_account_badge_b-legacy-1')), findsNothing);
      expect(find.text('旧版候选人'), findsOneWidget);

      // Go offline -> cached snapshot stays expandable for same OneID epoch
      offline = true;
      final container = ProviderScope.containerOf(tester.element(find.byType(DshBotsApp)));
      await container.read(connectionProvider.notifier).reconnect();
      await settle(tester);
      expect(find.byKey(const Key('offline_cached_snapshot_toggle')), findsOneWidget);

      // Sign out OneID -> cached snapshot is immediately purged (0 leak)
      authNotifier.signOutAndBumpEpoch();
      await settle(tester);
      expect(container.read(recruitingBatchesProvider).batches, isEmpty);
      expect(container.read(recruitingBatchesProvider).configuredAccounts, isEmpty);

      await tester.pumpWidget(const SizedBox());
    },
  );
}
