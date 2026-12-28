import 'dart:io';

import 'package:dsh_bots/auth/oneid_auth.dart';
import 'package:dsh_bots/core/computer.dart';
import 'package:dsh_bots/core/job_prompt_models.dart';
import 'package:dsh_bots/core/recruiting_api.dart';
import 'package:dsh_bots/core/resume_cache_manager.dart';
import 'package:dsh_bots/core/stores.dart';
import 'package:dsh_bots/l10n/app_localizations.dart';
import 'package:dsh_bots/state/providers.dart';
import 'package:dsh_bots/state/recruiting_state.dart';
import 'package:dsh_bots/ui/job_prompt_detail_page.dart';
import 'package:dsh_bots/ui/job_prompts_entry_bar.dart';
import 'package:dsh_bots/ui/job_prompts_list_page.dart';
import 'package:dsh_bots/ui/theme.dart';
import 'package:cupertino_ui/cupertino_ui.dart' show GlobalCupertinoLocalizations;
import 'package:flutter_localizations/flutter_localizations.dart' show GlobalWidgetsLocalizations;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'support.dart';

const String _kCompletePrompt =
    '【核心岗位要求】\n1. 具备 3 年以上嵌入式软件或实时控制研发经验，精通 C/C++ 与 STM32/RTOS 底层驱动开发，主导过至少 2 个量产仪器或工业控制项目，熟悉 CAN、SPI、I2C、RS485 总线与示波器硬件联调。\n'
    '2. 本科及以上学历，电子信息、自动化或仪器科学与技术相关专业，具备完整原理图阅读与电磁兼容问题排查能力。\n'
    '【明确排除红线】\n排除纯前端/纯应用层开发与无硬件联调经验者；不考虑近 3 年平均在职不足 1 年的候选人。';

const String _kRevisedPrompt =
    '$_kCompletePrompt\n【补充收紧】\n优先具备精密测量与量产治具协同调试经验。';

Map<String, Object?> _sampleJobPromptsPayload({
  List<String> disabledPlatforms = const ['liepin', '51job'],
  List<String> enabledPlatforms = const ['boss', 'zhilian'],
}) =>
    {
      'ok': true,
      'data': {
        'syncedAt': '2026-12-28T09:15:00.000Z',
        'disabledPlatforms': disabledPlatforms,
        'enabledPlatforms': enabledPlatforms,
        'tenant': {
          'isExternalTenant': true,
          'brandName': '知遇 AI 招聘',
          'enableBeisen': false,
        },
        'configuredAccounts': {
          'boss': [
            {
              'platform': 'boss',
              'accountId': 'default',
              'accountLabel': '华东主号',
              'displayName': '华东主号',
              'isDefault': true,
              'state': 'ready',
            },
            {
              'platform': 'boss',
              'accountId': 'acc-south',
              'accountLabel': '华南副号',
              'displayName': '华南副号',
              'isDefault': false,
              'state': 'ready',
            },
          ],
        },
        'summary': {
          'totalCount': 3,
          'activeCount': 3,
          'needsAttentionCount': 2,
          'missingCount': 1,
          'incompleteCount': 1,
          'conflictCount': 0,
        },
        'entries': [
          {
            'entryKey': 'boss@default::嵌入式软件工程师',
            'jobKey': 'boss:BK-100',
            'jobTitle': '嵌入式软件工程师',
            'platform': 'boss',
            'isScopedAccount': true,
            'accountId': 'default',
            'accountLabel': '华东主号',
            'accountDisplayName': '华东主号',
            'jobId': 'BK-100',
            'platforms': ['boss'],
            'platformStatus': {'boss': 'active'},
            'jobStatus': 'active',
            'hasPrompt': true,
            'calibrationStatus': 'calibrating',
            'version': 3,
            'updatedAt': '2026-12-28T09:00:00.000Z',
            'prompt': _kCompletePrompt,
            'platformKeywords': {
              'boss': ['STM32', 'RTOS'],
              'zhilian': ['低温 超导 硕士 27届', 'C/C++'],
            },
            'excludedCompanies': ['示例竞品科技'],
            'revisions': [
              {
                'version': 3,
                'prompt': _kCompletePrompt,
                'platformKeywords': {'boss': ['STM32', 'RTOS']},
                'summary': '结合 2 条误报收紧排除红线',
                'feedbackCount': 2,
                'createdAt': '2026-12-28T09:00:00.000Z',
              },
              {
                'version': 1,
                'prompt': '初始完整版本：$_kCompletePrompt',
                'platformKeywords': {'boss': ['STM32']},
                'summary': '初始版本 v1',
                'feedbackCount': 0,
                'createdAt': '2026-12-25T08:00:00.000Z',
              },
            ],
            'autoPushReadOnly': null,
            'quality': {
              'isComplete': true,
              'effectiveCharCount': 230,
              'hasCoreRequirements': true,
              'hasExclusionCriteria': true,
              'missingReasons': [],
            },
            'duplicateConflict': {'hasDuplicates': false, 'hasBlockingConflict': false},
            'feedbackSummary': {
              'totalCount': 2,
              'selectedCount': 2,
              'truncated': false,
              'breakdown': {'zhiyuReject': 1, 'falsePositive': 1, 'falseNegative': 0, 'aligned': 0},
              'fullBreakdown': {'zhiyuReject': 1, 'falsePositive': 1, 'falseNegative': 0, 'aligned': 0},
              'excludedUnattributedCount': 0,
              'ambiguousMultiAccountBlocked': false,
              'items': [
                {
                  'uid': 'u1',
                  'name': '候选人甲',
                  'jobTitle': '嵌入式软件工程师',
                  'jobKey': 'boss:BK-100',
                  'platform': 'boss',
                  'accountId': 'default',
                  'aiDecision': 'recommend',
                  'humanVerdict': 'false_positive',
                  'calibrationNote': '缺硬件量产联调经历',
                  'noteOrigin': 'hr_manual',
                  'source': 'zhiyu_business_reject',
                  'reviewerName': '业务面试官',
                },
                {
                  'uid': 'u2',
                  'name': '候选人乙',
                  'jobTitle': '嵌入式软件工程师',
                  'jobKey': 'boss:BK-100',
                  'platform': 'boss',
                  'accountId': 'default',
                  'aiDecision': 'recommend',
                  'humanVerdict': 'false_positive',
                  'calibrationNote': '偏纯应用层开发',
                  'noteOrigin': 'hr_manual',
                  'source': 'hr_calibration',
                },
              ],
            },
          },
          {
            'entryKey': 'boss@acc-south::嵌入式软件工程师',
            'jobKey': 'boss@acc-south:BK-200',
            'jobTitle': '嵌入式软件工程师',
            'platform': 'boss',
            'isScopedAccount': true,
            'accountId': 'acc-south',
            'accountLabel': '华南副号',
            'accountDisplayName': '华南副号',
            'jobId': 'BK-200',
            'platforms': ['boss'],
            'platformStatus': {'boss': 'active'},
            'jobStatus': 'active',
            'hasPrompt': true,
            'calibrationStatus': 'calibrating',
            'version': 1,
            'prompt': '简短草稿：熟悉嵌入式开发。',
            'quality': {
              'isComplete': false,
              'effectiveCharCount': 12,
              'hasCoreRequirements': true,
              'hasExclusionCriteria': false,
              'missingReasons': ['有效字数不足 200 字', '缺少排除红线'],
            },
            'duplicateConflict': {'hasDuplicates': false, 'hasBlockingConflict': false},
            'feedbackSummary': {'totalCount': 0, 'selectedCount': 0, 'items': []},
          },
          {
            'entryKey': '精密传感研发工程师',
            'jobKey': 'all:title:精密传感研发工程师-11223344',
            'jobTitle': '精密传感研发工程师',
            'platform': 'all',
            'isScopedAccount': false,
            'platforms': ['boss', 'zhilian'],
            'platformStatus': {'boss': 'active', 'zhilian': 'active'},
            'jobStatus': 'active',
            'hasPrompt': false,
            'calibrationStatus': 'draft',
            'version': 0,
            'prompt': '',
            'quality': {
              'isComplete': false,
              'effectiveCharCount': 0,
              'hasCoreRequirements': false,
              'hasExclusionCriteria': false,
              'missingReasons': ['有效字数不足 200 字', '缺少核心要求', '缺少排除红线'],
            },
            'duplicateConflict': {'hasDuplicates': false, 'hasBlockingConflict': false},
            'feedbackSummary': {'totalCount': 0, 'selectedCount': 0, 'items': []},
          },
        ],
      },
    };

Widget _wrapApp({
  required Widget child,
  required FakeApi fakeApi,
  bool online = true,
  Brightness brightness = Brightness.light,
  Locale locale = const Locale('zh'),
  double bottomViewInset = 0,
}) {
  final recApi = online
      ? RecruitingApi(
          api: fakeApi,
          cacheManager: ResumeCacheManager(
            tempDirProvider: () => Directory.systemTemp.createTemp('dsh-jp-ui-'),
          ),
        )
      : null;
  const comp = Computer(id: 'comp-ui', name: 'Office-Mac', kind: ComputerKind.tailscale, host: '127.0.0.1', port: 1);
  return ProviderScope(
    key: UniqueKey(),
    overrides: [
      oneIdAuthProvider.overrideWith(_UiSignedInOneId.new),
      computersProvider.overrideWith(() => _UiComputersNotifier(comp)),
      recruitingApiProvider.overrideWith((ref) => recApi),
    ],
    child: MaterialApp(
      debugShowCheckedModeBanner: false,
      theme: appTheme(Brightness.light),
      darkTheme: appTheme(Brightness.dark),
      themeMode: brightness == Brightness.dark ? ThemeMode.dark : ThemeMode.light,
      locale: locale,
      localizationsDelegates: const [
        AppLocalizations.delegate,
        GlobalMaterialLocalizations.delegate,
        GlobalWidgetsLocalizations.delegate,
        GlobalCupertinoLocalizations.delegate,
      ],
      supportedLocales: AppLocalizations.supportedLocales,
      home: Builder(
        builder: (context) {
          if (bottomViewInset <= 0) return child;
          final mq = MediaQuery.of(context);
          return MediaQuery(
            data: mq.copyWith(viewInsets: EdgeInsets.only(bottom: bottomViewInset)),
            child: child,
          );
        },
      ),
    ),
  );
}

void main() {
  group('GE-15: 360x780 & 390x844 Light/Dark zh/en zero-overflow & >=44px touch targets', () {
    for (final spec in [
      (name: '360x780 Light zh', size: const Size(360, 780), brightness: Brightness.light, locale: const Locale('zh')),
      (name: '360x780 Dark en', size: const Size(360, 780), brightness: Brightness.dark, locale: const Locale('en')),
      (name: '390x844 Light zh', size: const Size(390, 844), brightness: Brightness.light, locale: const Locale('zh')),
      (name: '390x844 Dark zh', size: const Size(390, 844), brightness: Brightness.dark, locale: const Locale('zh')),
    ]) {
      testWidgets('renders EntryBar, Screen A list (Group B hidden), and Screen B detail cleanly on ${spec.name}', (tester) async {
        tester.view.physicalSize = spec.size;
        tester.view.devicePixelRatio = 1.0;
        addTearDown(() {
          tester.view.resetPhysicalSize();
          tester.view.resetDevicePixelRatio();
        });

        final fakeApi = FakeApi(sampleState());
        fakeApi.gets['recruiting/health'] = () => {
              'ok': true,
              'bridgeVersion': 1,
              'features': ['calibration', 'job_prompts'],
              'disabledPlatforms': ['liepin', '51job'],
              'enabledPlatforms': ['boss', 'zhilian'],
              'tenant': {'isExternalTenant': true, 'brandName': '知遇 AI 招聘', 'enableBeisen': false},
            };
        fakeApi.gets['recruiting/job-prompts'] = () => _sampleJobPromptsPayload();

        await tester.pumpWidget(
          _wrapApp(
            brightness: spec.brightness,
            locale: spec.locale,
            fakeApi: fakeApi,
            child: const Scaffold(
              body: SafeArea(
                child: Padding(
                  padding: EdgeInsets.all(16),
                  child: JobPromptsEntryBar(
                    selectedJobTitle: '',
                    selectedPlatform: '',
                    selectedAccountScope: '',
                    isOffline: false,
                  ),
                ),
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();
        expect(find.byKey(const Key('job_prompts_entry_bar')), findsOneWidget);

        // Tap entry bar -> Screen A List
        await tester.tap(find.byKey(const Key('job_prompts_entry_bar')));
        await tester.pumpAndSettle();
        expect(find.byKey(const Key('job_prompts_list_page')), findsOneWidget);

        // Group B disabled platforms (liepin / 51job) MUST NOT appear!
        expect(find.byKey(const Key('jp_plat_boss')), findsOneWidget);
        expect(find.byKey(const Key('jp_plat_zhilian')), findsOneWidget);
        expect(find.byKey(const Key('jp_plat_liepin')), findsNothing);
        expect(find.byKey(const Key('jp_plat_51job')), findsNothing);

        // Tap first job row -> Screen B Detail
        await tester.tap(find.byKey(const Key('jp_row_boss@default::嵌入式软件工程师')));
        await tester.pumpAndSettle();
        expect(find.byKey(const Key('job_prompt_detail_page')), findsOneWidget);

        // Verify all 3 bottom Dock buttons have height >= 44px!
        for (final k in const [
          Key('jp_dock_ai_btn'),
          Key('jp_dock_save_btn'),
          Key('jp_dock_primary_btn'),
        ]) {
          final size = tester.getSize(find.byKey(k));
          expect(size.height, greaterThanOrEqualTo(44.0));
        }
        expect(tester.takeException(), isNull);
      });
    }
  });

  group('Core Interactive Flows: Zhilian split, Keyboard avoidance, HITL Diff, 409 conflict, Rollback, Legacy & Offline', () {
    testWidgets('Zhilian 1-tap split cleans multi-word noise and keyboard viewInsets=300 causes zero overflow', (tester) async {
      tester.view.physicalSize = const Size(360, 780);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(() {
        tester.view.resetPhysicalSize();
        tester.view.resetDevicePixelRatio();
      });

      final fakeApi = FakeApi(sampleState());
      fakeApi.gets['recruiting/health'] = () => {
            'ok': true,
            'bridgeVersion': 1,
            'features': ['calibration', 'job_prompts'],
            'disabledPlatforms': ['liepin', '51job'],
            'enabledPlatforms': ['boss', 'zhilian'],
          };
      fakeApi.gets['recruiting/job-prompts'] = () => _sampleJobPromptsPayload();
      final parsed = MobileJobPromptsResponse.parse(_sampleJobPromptsPayload());
      final entry = parsed.entries.first;

      await tester.pumpWidget(
        _wrapApp(
          bottomViewInset: 300,
          fakeApi: fakeApi,
          child: JobPromptDetailPage(initialEntry: entry),
        ),
      );
      await tester.pumpAndSettle();

      // Scroll down to Zhilian audit banner inside the page ListView and tap 1-tap split
      final listScrollable = find.descendant(
        of: find.byKey(const Key('jp_detail_scroll')),
        matching: find.byType(Scrollable),
      ).first;
      await tester.scrollUntilVisible(
        find.byKey(const Key('jp_zhilian_clean_btn')),
        200,
        scrollable: listScrollable,
      );
      await tester.ensureVisible(find.byKey(const Key('jp_zhilian_clean_btn')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('jp_zhilian_audit_banner')), findsOneWidget);
      expect(find.textContaining('低温 超导 硕士 27届'), findsWidgets);
      expect(tester.getSize(find.byKey(const Key('jp_zhilian_clean_btn'))).height, greaterThanOrEqualTo(44.0));
      await tester.tap(find.byKey(const Key('jp_zhilian_clean_btn')));
      await tester.pumpAndSettle();

      // Audit banner disappears once split into clean single short tokens
      expect(find.byKey(const Key('jp_zhilian_audit_banner')), findsNothing);
      final zhilianField = tester.widget<TextField>(find.byKey(const Key('jp_kw_input_zhilian')));
      expect(zhilianField.controller?.text, '低温、超导、C/C++');
      expect(tester.takeException(), isNull);
    });

    testWidgets('HITL AI Diff Sheet shows explicit AI badge, never writes on discard, and triggers 409 conflict dialog on save conflict', (tester) async {
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(() {
        tester.view.resetPhysicalSize();
        tester.view.resetDevicePixelRatio();
      });

      final fakeApi = FakeApi(sampleState());
      fakeApi.gets['recruiting/health'] = () => {
            'ok': true,
            'bridgeVersion': 1,
            'features': ['calibration', 'job_prompts'],
            'disabledPlatforms': ['liepin', '51job'],
            'enabledPlatforms': ['boss', 'zhilian'],
          };
      fakeApi.gets['recruiting/job-prompts'] = () => _sampleJobPromptsPayload();
      fakeApi.answers['recruiting/job-prompts/calibrate'] = (_) => {
            'ok': true,
            'data': {
              'revisedPrompt': _kRevisedPrompt,
              'changeSummary': ['收紧硬件量产交付经验', '补充治具协同调试加分项'],
              'suggestedPlatformKeywords': {'boss': ['硬件量产']},
              'usedFeedbackCount': 2,
              'provider': 'mock',
              'model': 'mock-calibrator',
              'jobKey': 'boss:BK-100',
              'jobTitle': '嵌入式软件工程师',
            },
          };
      fakeApi.putAnswers['recruiting/job-prompts/boss%3ABK-100'] = (_) => {
            'ok': false,
            'error': {
              'code': 'JOB_PROMPT_VERSION_CONFLICT',
              'message': '版本冲突',
              'details': {'expectedVersion': 3, 'currentVersion': 4},
            },
          };

      final parsed = MobileJobPromptsResponse.parse(_sampleJobPromptsPayload());
      final entry = parsed.entries.first;

      await tester.pumpWidget(
        _wrapApp(
          fakeApi: fakeApi,
          child: JobPromptDetailPage(initialEntry: entry),
        ),
      );
      await tester.pumpAndSettle();

      // Open Sheet C AI Calibrate
      await tester.tap(find.byKey(const Key('jp_dock_ai_btn')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('job_prompt_calibrate_sheet')), findsOneWidget);
      expect(find.byKey(const Key('ai_calibrate_explicit_badge')), findsOneWidget);

      // Generate Diff preview (must NOT write disk / PUT)
      await tester.tap(find.byKey(const Key('ai_calibrate_generate_btn')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('ai_calibrate_diff_view')), findsOneWidget);
      expect(fakeApi.puts, isEmpty);

      // Apply Draft -> triggers PUT -> receives 409 conflict -> shows 22px conflict dialog with 3 >=44px buttons including explicit Cancel!
      await tester.tap(find.byKey(const Key('ai_calibrate_apply_draft_btn')));
      await tester.pumpAndSettle();
      expect(fakeApi.puts.length, 1);
      expect(find.byKey(const Key('jp_conflict_409_dialog')), findsOneWidget);
      expect(find.byKey(const Key('jp_conflict_load_latest_btn')), findsOneWidget);
      expect(find.byKey(const Key('jp_conflict_overwrite_btn')), findsOneWidget);
      expect(find.byKey(const Key('jp_conflict_cancel_btn')), findsOneWidget);
      for (final btnKey in const [
        Key('jp_conflict_load_latest_btn'),
        Key('jp_conflict_overwrite_btn'),
        Key('jp_conflict_cancel_btn'),
      ]) {
        expect(tester.getSize(find.byKey(btnKey)).height, greaterThanOrEqualTo(44.0));
      }
      await tester.tap(find.byKey(const Key('jp_conflict_cancel_btn')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('jp_conflict_409_dialog')), findsNothing);
    });

    testWidgets('History Sheet opens, expands v1, confirms 22px rollback dialog, and calls rollback API', (tester) async {
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(() {
        tester.view.resetPhysicalSize();
        tester.view.resetDevicePixelRatio();
      });

      final fakeApi = FakeApi(sampleState());
      fakeApi.gets['recruiting/health'] = () => {
            'ok': true,
            'bridgeVersion': 1,
            'features': ['calibration', 'job_prompts'],
            'disabledPlatforms': ['liepin', '51job'],
            'enabledPlatforms': ['boss', 'zhilian'],
          };
      fakeApi.gets['recruiting/job-prompts'] = () => _sampleJobPromptsPayload();
      fakeApi.answers['recruiting/job-prompts/boss%3ABK-100/rollback'] = (_) => {
            'ok': true,
            'data': {
              'item': {'version': 4, 'calibrationStatus': 'calibrating'},
              'quality': {
                'isComplete': true,
                'effectiveCharCount': 230,
                'hasCoreRequirements': true,
                'hasExclusionCriteria': true,
              },
            },
          };

      final parsed = MobileJobPromptsResponse.parse(_sampleJobPromptsPayload());
      final entry = parsed.entries.first;

      await tester.pumpWidget(
        _wrapApp(
          fakeApi: fakeApi,
          child: JobPromptDetailPage(initialEntry: entry),
        ),
      );
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('jp_detail_history_btn')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('job_prompt_history_sheet')), findsOneWidget);

      await tester.tap(find.byKey(const Key('history_rev_card_v1')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('history_rollback_btn_v1')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('history_rollback_confirm_dialog')), findsOneWidget);

      await tester.tap(find.byKey(const Key('history_rollback_confirm_ok_btn')));
      await tester.pumpAndSettle();
      expect(fakeApi.posts.any((p) => p.$1.endsWith('/rollback') && p.$2['version'] == 1), isTrue);
    });

    testWidgets('Legacy desktop shows upgrade card & Offline detail disables all write controls', (tester) async {
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(() {
        tester.view.resetPhysicalSize();
        tester.view.resetDevicePixelRatio();
      });

      final fakeApi = FakeApi(sampleState());
      fakeApi.gets['recruiting/health'] = () => {
            'ok': true,
            'bridgeVersion': 1,
            'features': ['calibration'],
          };

      await tester.pumpWidget(
        _wrapApp(
          fakeApi: fakeApi,
          child: const JobPromptsListPage(),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('job_prompts_upgrade_card')), findsOneWidget);

      // Offline read-only detail view disables AI/Save/Finalize buttons, shows last sync time, and never leaks disabled platforms
      final parsed = MobileJobPromptsResponse.parse(_sampleJobPromptsPayload());
      await tester.pumpWidget(
        _wrapApp(
          fakeApi: fakeApi, online: false,
          child: JobPromptDetailPage(
            initialEntry: parsed.entries.first,
            isOfflineSnapshot: true,
            snapshotSyncedAt: '2026-12-28T09:15:00.000Z',
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('jp_detail_offline_banner')), findsOneWidget);
      expect(find.textContaining('上次同步'), findsOneWidget);
      expect(find.byKey(const Key('jp_kw_section_liepin')), findsNothing);
      expect(find.byKey(const Key('jp_kw_section_51job')), findsNothing);
      expect(tester.widget<OutlinedButton>(find.byKey(const Key('jp_dock_ai_btn'))).onPressed, isNull);
      expect(tester.widget<OutlinedButton>(find.byKey(const Key('jp_dock_save_btn'))).onPressed, isNull);
      expect(tester.widget<FilledButton>(find.byKey(const Key('jp_dock_primary_btn'))).onPressed, isNull);
    });
  });
}

class _UiSignedInOneId extends OneIdAuthNotifier {
  @override
  OneIdAuthState build() => const OneIdAuthState(
        status: OneIdAuthStatus.authenticated,
        user: OneIdUser(sub: 'sub-ui', name: '测试HR'),
        sessionEpoch: 1,
      );
}

class _UiComputersNotifier extends ComputersNotifier {
  _UiComputersNotifier(this._comp);
  final Computer _comp;

  @override
  Future<Computers> build() async => Computers([_comp], _comp.id);
}
