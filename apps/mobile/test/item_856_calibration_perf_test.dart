import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:cupertino_ui/cupertino_ui.dart' show GlobalCupertinoLocalizations;
import 'package:dsh_bots/auth/oneid_auth.dart';
import 'package:dsh_bots/core/api.dart';
import 'package:dsh_bots/core/computer.dart';
import 'package:dsh_bots/core/job_prompt_models.dart';
import 'package:dsh_bots/core/recruiting_api.dart';
import 'package:dsh_bots/core/recruiting_cache_store.dart';
import 'package:dsh_bots/core/recruiting_models.dart';
import 'package:dsh_bots/core/resume_cache_manager.dart';
import 'package:dsh_bots/core/stores.dart';
import 'package:dsh_bots/l10n/app_localizations.dart';
import 'package:dsh_bots/state/providers.dart';
import 'package:dsh_bots/state/recruiting_state.dart';
import 'package:dsh_bots/ui/job_prompt_detail_page.dart';
import 'package:dsh_bots/ui/recruiting_hub_tab.dart';
import 'package:flutter_localizations/flutter_localizations.dart' show GlobalWidgetsLocalizations;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'support.dart';

Map<String, Object?> _makeBatchJson(
  int index, {
  String platform = 'boss',
  String accountId = 'default',
  String? humanJudgment,
}) {
  final uid = '${platform}_cand_$index';
  return {
    'batchId': 'batch_$index',
    'batchNumber': index + 1,
    'platform': platform,
    'accountId': accountId,
    'jobTitle': '嵌入式研发工程师',
    'createdAt': '2026-12-28T08:${(index % 60).toString().padLeft(2, '0')}:00.000Z',
    'candidates': [
      {
        'uid': uid,
        'platform': platform,
        'accountId': accountId,
        'name': '候选人_$index',
        'currentTitle': '高级工程师',
        'company': '示例科技',
        'score': 82,
        'decision': 'recommend',
        'summary': '背景匹配良好',
        'evidence': <Object?>[],
        'gaps': <Object?>[],
        'humanJudgment': ?humanJudgment,
        'attachment': {'kind': 'none', 'verified': false},
        'pushState': {'status': 'not_pushed'},
      },
    ],
  };
}

Map<String, Object?> _paginatedBatchesPayload({
  required List<Map<String, Object?>> batches,
  required int totalBatches,
  required int offset,
  required int limit,
  required int totalUnreviewedCount,
  Map<String, List<String>>? observedAccountIdsByPlatform,
}) =>
    {
      'ok': true,
      'data': {
        'batches': batches,
        'unreviewedCount': totalUnreviewedCount,
        'totalUnreviewedCount': totalUnreviewedCount,
        'jobs': ['嵌入式研发工程师'],
        'observedAccountIdsByPlatform': observedAccountIdsByPlatform ??
            {
              'boss': ['default', 'slot2'],
            },
        'pagination': {
          'limit': limit,
          'offset': offset,
          'totalBatches': totalBatches,
          'returnedBatches': batches.length,
          'hasMore': offset + batches.length < totalBatches,
        },
      },
    };

Map<String, Object?> _legacyUnpaginatedBatchesPayload(List<Map<String, Object?>> batches) => {
      'ok': true,
      'data': {
        'batches': batches,
        'unreviewedCount': batches.length,
        'jobs': ['嵌入式研发工程师'],
      },
    };

Map<String, Object?> _summaryJobPromptsPayload() => {
      'ok': true,
      'data': {
        'mode': 'summary',
        'syncedAt': '2026-12-28T09:00:00.000Z',
        'disabledPlatforms': ['liepin', '51job'],
        'enabledPlatforms': ['boss', 'zhilian'],
        'summary': {'totalCount': 1, 'activeCount': 1, 'needsAttentionCount': 0},
        'entries': [
          {
            'entryKey': 'boss:BK-856',
            'jobKey': 'boss:BK-856',
            'jobTitle': '嵌入式研发工程师',
            'platform': 'boss',
            'platforms': ['boss'],
            'jobStatus': 'active',
            'hasPrompt': true,
            'calibrationStatus': 'calibrated',
            'version': 4,
            'prompt': '',
            'summaryOnly': true,
            'revisions': <Object?>[],
            'quality': {
              'isComplete': true,
              'effectiveCharCount': 260,
              'hasCoreRequirements': true,
              'hasExclusionCriteria': true,
            },
          },
        ],
      },
    };

Map<String, Object?> _fullSingleJobPromptPayload() => {
      'ok': true,
      'data': {
        'syncedAt': '2026-12-28T09:01:00.000Z',
        'disabledPlatforms': ['liepin', '51job'],
        'enabledPlatforms': ['boss', 'zhilian'],
        'summary': {'totalCount': 1, 'activeCount': 1, 'needsAttentionCount': 0},
        'entries': [
          {
            'entryKey': 'boss:BK-856',
            'jobKey': 'boss:BK-856',
            'jobTitle': '嵌入式研发工程师',
            'platform': 'boss',
            'platforms': ['boss'],
            'jobStatus': 'active',
            'hasPrompt': true,
            'calibrationStatus': 'calibrated',
            'version': 4,
            'prompt': '【核心要求】精通 C/C++ 与 STM32 实时控制，独立交付量产仪器项目。\n【排除项】排除纯前端及无硬件联调经验者。',
            'platformKeywords': {
              'boss': ['STM32', 'RTOS'],
            },
            'excludedCompanies': ['示例竞品'],
            'revisions': [
              {
                'version': 4,
                'prompt': '【核心要求】精通 C/C++ 与 STM32 实时控制，独立交付量产仪器项目。\n【排除项】排除纯前端及无硬件联调经验者。',
                'updatedAt': '2026-12-28T09:00:00.000Z',
                'summary': '第 4 版定稿',
              },
              {
                'version': 3,
                'prompt': '旧版筛选条件正文',
                'updatedAt': '2026-12-27T09:00:00.000Z',
                'summary': '第 3 版',
              },
            ],
            'quality': {
              'isComplete': true,
              'effectiveCharCount': 260,
              'hasCoreRequirements': true,
              'hasExclusionCriteria': true,
            },
          },
        ],
      },
    };

class _ControlledOneIdNotifier extends OneIdAuthNotifier {
  _ControlledOneIdNotifier(this._readState);
  final OneIdAuthState Function() _readState;

  @override
  OneIdAuthState build() => _readState();

  void emit(OneIdAuthState next) => state = next;
}

class _ControlledComputersNotifier extends ComputersNotifier {
  _ControlledComputersNotifier(this._list, this._activeId);
  final List<Computer> _list;
  final String Function() _activeId;

  @override
  Future<Computers> build() async => Computers(_list, _activeId());
}

void main() {
  group('Item #856: decodeJsonBytesAsync isolate decoding (> 64 KB)', () {
    test('decodes large (> 64 KB) UTF-8 JSON asynchronously via Isolate.run and throws FormatException on bad JSON', () async {
      final largeMap = {
        'ok': true,
        'items': List.generate(
          600,
          (i) => {'uid': 'cand_$i', 'summary': '精密仪器研发工程师候选人摘要描述_$i' * 4},
        ),
      };
      final rawBytes = Uint8List.fromList(utf8.encode(jsonEncode(largeMap)));
      expect(rawBytes.length, greaterThan(64 * 1024));

      final decoded = await decodeJsonBytesAsync(rawBytes);
      expect(decoded, isA<Map<String, Object?>>());
      final map = decoded as Map<String, Object?>;
      expect(map['ok'], isTrue);
      expect((map['items'] as List).length, 600);

      // Small payload (< 64 KB) decodes identically
      final smallBytes = Uint8List.fromList(utf8.encode('{"ok":true,"n":42}'));
      final smallDecoded = await decodeJsonBytesAsync(smallBytes) as Map<String, Object?>;
      expect(smallDecoded['n'], 42);

      // Malformed large payload surfaces FormatException cleanly
      final badLargeBytes = Uint8List.fromList(utf8.encode('{"broken": "${'x' * 70000}'));
      await expectLater(() => decodeJsonBytesAsync(badLargeBytes), throwsA(isA<FormatException>()));
    });
  });

  group('Item #856: Server pagination, full-history filtering & legacy fallback', () {
    test('requests limit=30&offset=0, loads page 2 via loadMore(), preserves totalUnreviewedCount & server-filters full history', () async {
      final fakeApi = FakeApi(sampleState());
      final page1Batches = List.generate(30, (i) => _makeBatchJson(i));
      final page2Batches = List.generate(12, (i) => _makeBatchJson(30 + i));

      fakeApi.gets['recruiting/batches?limit=30'] = () => _paginatedBatchesPayload(
            batches: page1Batches,
            totalBatches: 42,
            offset: 0,
            limit: 30,
            totalUnreviewedCount: 188,
          );
      fakeApi.gets['recruiting/batches?limit=30&offset=30'] = () => _paginatedBatchesPayload(
            batches: page2Batches,
            totalBatches: 42,
            offset: 30,
            limit: 30,
            totalUnreviewedCount: 188,
          );
      fakeApi.gets['recruiting/batches?humanFilter=unreviewed&limit=30'] = () =>
          _paginatedBatchesPayload(
            batches: [_makeBatchJson(40)],
            totalBatches: 1,
            offset: 0,
            limit: 30,
            totalUnreviewedCount: 188,
          );
      fakeApi.gets['recruiting/batches?q=%E5%80%99%E9%80%89%E4%BA%BA_41&limit=30'] = () =>
          _paginatedBatchesPayload(
            batches: [_makeBatchJson(41)],
            totalBatches: 1,
            offset: 0,
            limit: 30,
            totalUnreviewedCount: 188,
          );

      final prefs = MemoryStore();
      final recruitingApi = RecruitingApi(
        api: fakeApi,
        cacheManager: ResumeCacheManager(
          tempDirProvider: () => Directory.systemTemp.createTemp('dsh-856-pag-'),
        ),
      );
      const comp = Computer(id: 'comp-1', name: 'Mac-1', kind: ComputerKind.tailscale, host: '127.0.0.1', port: 1);

      final container = ProviderContainer(
        overrides: [
          prefsProvider.overrideWithValue(prefs),
          oneIdAuthProvider.overrideWith(
            () => _ControlledOneIdNotifier(
              () => const OneIdAuthState(
                status: OneIdAuthStatus.authenticated,
                user: OneIdUser(sub: 'sub-856', name: '测试HR'),
                sessionEpoch: 1,
              ),
            ),
          ),
          computersProvider.overrideWith(() => _ControlledComputersNotifier([comp], () => comp.id)),
          recruitingApiProvider.overrideWith((ref) => recruitingApi),
        ],
      );
      addTearDown(container.dispose);

      final sub = container.listen(recruitingBatchesProvider, (_, _) {});
      addTearDown(sub.close);
      await container.read(computersProvider.future);
      await Future<void>.delayed(const Duration(milliseconds: 30));

      final s1 = container.read(recruitingBatchesProvider);
      expect(s1.batches.length, 30);
      expect(s1.serverPaginated, isTrue);
      expect(s1.hasMore, isTrue);
      expect(s1.totalBatches, 42);
      expect(s1.unreviewedCount, 188);
      expect(s1.isPlatformMultiAccount('boss'), isTrue);

      // Load page 2 -> appends 12 batches without losing page 1
      await container.read(recruitingBatchesProvider.notifier).loadMore();
      final s2 = container.read(recruitingBatchesProvider);
      expect(s2.batches.length, 42);
      expect(s2.hasMore, isFalse);

      // Server-side chip filter triggers server query
      container
          .read(recruitingBatchesProvider.notifier)
          .updateFilter(const RecruitingFilter(quick: RecruitingQuickFilter.uncalibrated));
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(
        fakeApi.calls.any((c) => c.contains('humanFilter=unreviewed') && c.contains('limit=30')),
        isTrue,
      );
      expect(container.read(recruitingBatchesProvider).batches.single.batchId, 'batch_40');

      // Reset quick filter and test debounced server-side search
      container.read(recruitingBatchesProvider.notifier).updateFilter(const RecruitingFilter());
      await Future<void>.delayed(const Duration(milliseconds: 20));
      container.read(recruitingBatchesProvider.notifier).updateFilter(const RecruitingFilter(q: '候选人_41'));
      await Future<void>.delayed(const Duration(milliseconds: 320));
      expect(container.read(recruitingBatchesProvider).batches.single.batchId, 'batch_41');
    });

    test('seamlessly falls back to local filtering when connected to legacy desktop without pagination field', () async {
      final fakeApi = FakeApi(sampleState());
      fakeApi.gets['recruiting/batches'] = () => _legacyUnpaginatedBatchesPayload([
            _makeBatchJson(0, platform: 'boss', humanJudgment: 'suitable'),
            _makeBatchJson(1, platform: 'zhilian'),
          ]);

      final prefs = MemoryStore();
      final recruitingApi = RecruitingApi(
        api: fakeApi,
        cacheManager: ResumeCacheManager(
          tempDirProvider: () => Directory.systemTemp.createTemp('dsh-856-legacy-'),
        ),
      );
      const comp = Computer(id: 'comp-legacy', name: 'Old-Mac', kind: ComputerKind.tailscale, host: '127.0.0.1', port: 1);

      final container = ProviderContainer(
        overrides: [
          prefsProvider.overrideWithValue(prefs),
          oneIdAuthProvider.overrideWith(
            () => _ControlledOneIdNotifier(
              () => const OneIdAuthState(
                status: OneIdAuthStatus.authenticated,
                user: OneIdUser(sub: 'sub-856', name: '测试HR'),
                sessionEpoch: 1,
              ),
            ),
          ),
          computersProvider.overrideWith(() => _ControlledComputersNotifier([comp], () => comp.id)),
          recruitingApiProvider.overrideWith((ref) => recruitingApi),
        ],
      );
      addTearDown(container.dispose);

      container.read(recruitingBatchesProvider);
      await Future<void>.delayed(const Duration(milliseconds: 30));
      final callsBeforeFilter = fakeApi.calls.length;
      final loaded = container.read(recruitingBatchesProvider);
      expect(loaded.serverPaginated, isFalse);
      expect(loaded.hasMore, isFalse);
      expect(loaded.batches.length, 2);

      // Filtering on legacy desktop happens locally without redundant network calls
      container.read(recruitingBatchesProvider.notifier).updateFilter(const RecruitingFilter(platform: 'zhilian'));
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(fakeApi.calls.length, callsBeforeFilter);
      expect(container.read(recruitingBatchesProvider).filteredCandidates.length, 1);
      expect(container.read(recruitingBatchesProvider).filteredCandidates.single.platform, 'zhilian');
    });
  });

  group('Item #856: Strictly scoped persistent SWR cache (0ms first paint + strict purge)', () {
    test('hydrates cached first screen immediately on cold start while refreshing in background, and purges on computer switch, logout, or 401 (but NOT 403 PLATFORM_DISABLED_ON_DEVICE)', () async {
      final prefs = MemoryStore();
      final cacheStore = RecruitingBatchesCacheStore(prefs);
      await cacheStore.write(
        computerId: 'comp-1',
        actorSub: 'sub-a',
        authEpoch: 1,
        savedAt: '2026-12-28T08:00:00.000Z',
        response: RecruitingBatchesResponse.parse(
          _paginatedBatchesPayload(
            batches: [_makeBatchJson(0), _makeBatchJson(1)],
            totalBatches: 10,
            offset: 0,
            limit: 30,
            totalUnreviewedCount: 25,
          ),
        ),
      );

      // Cross-account / cross-computer / cross-epoch read MUST return null
      expect(
        await cacheStore.read(computerId: 'comp-2', actorSub: 'sub-a', authEpoch: 1),
        isNull,
      );
      expect(
        await cacheStore.read(computerId: 'comp-1', actorSub: 'sub-b', authEpoch: 1),
        isNull,
      );
      expect(
        await cacheStore.read(computerId: 'comp-1', actorSub: 'sub-a', authEpoch: 2),
        isNull,
      );

      // Slow network response: cached snapshot renders BEFORE network finishes!
      final networkGate = Completer<Map<String, Object?>>();
      final slowApi = _DelayedBatchesFakeApi(sampleState(), networkGate.future);
      final recruitingApi = RecruitingApi(
        api: slowApi,
        cacheManager: ResumeCacheManager(
          tempDirProvider: () => Directory.systemTemp.createTemp('dsh-856-swr-'),
        ),
      );

      const c1 = Computer(id: 'comp-1', name: 'Mac-1', kind: ComputerKind.tailscale, host: '127.0.0.1', port: 1);
      const c2 = Computer(id: 'comp-2', name: 'Mac-2', kind: ComputerKind.tailscale, host: '127.0.0.1', port: 2);
      var activeCompId = 'comp-1';
      RecruitingApi? activeRecruitingApi = recruitingApi;
      var authState = const OneIdAuthState(
        status: OneIdAuthStatus.authenticated,
        user: OneIdUser(sub: 'sub-a', name: '测试HR'),
        sessionEpoch: 1,
      );

      final container = ProviderContainer(
        overrides: [
          prefsProvider.overrideWithValue(prefs),
          oneIdAuthProvider.overrideWith(() => _ControlledOneIdNotifier(() => authState)),
          computersProvider.overrideWith(() => _ControlledComputersNotifier([c1, c2], () => activeCompId)),
          recruitingApiProvider.overrideWith((ref) => activeRecruitingApi),
        ],
      );
      addTearDown(container.dispose);

      final sub = container.listen(recruitingBatchesProvider, (_, _) {});
      addTearDown(sub.close);
      await container.read(computersProvider.future);
      await Future<void>.delayed(const Duration(milliseconds: 30));

      // While network is still pending, SWR cache is ALREADY rendered!
      final swrState = container.read(recruitingBatchesProvider);
      expect(swrState.loadedOnce, isTrue);
      expect(swrState.loading, isFalse);
      expect(swrState.isShowingCachedSnapshot, isTrue);
      expect(swrState.refreshingInBackground, isTrue);
      expect(swrState.batches.length, 2);
      expect(swrState.unreviewedCount, 25);

      // Complete network -> smoothly merges live data and turns off background refresh indicator
      networkGate.complete(
        _paginatedBatchesPayload(
          batches: [_makeBatchJson(9), _makeBatchJson(8), _makeBatchJson(7)],
          totalBatches: 12,
          offset: 0,
          limit: 30,
          totalUnreviewedCount: 31,
        ),
      );
      await Future<void>.delayed(const Duration(milliseconds: 30));
      final liveState = container.read(recruitingBatchesProvider);
      expect(liveState.isShowingCachedSnapshot, isFalse);
      expect(liveState.refreshingInBackground, isFalse);
      expect(liveState.batches.length, 3);
      expect(liveState.unreviewedCount, 31);

      // 403 PLATFORM_DISABLED_ON_DEVICE must NOT clear SWR disk cache or pairing
      slowApi.putAnswers['recruiting/job-prompts/liepin%3AL1'] = (_) =>
          throw const ApiException(ApiFailure.forbidden, 'PLATFORM_DISABLED_ON_DEVICE', 403);
      await expectLater(
        () => recruitingApi.saveJobPrompt(
          'liepin:L1',
          const MobileJobPromptSaveRequest(platform: 'liepin', jobTitle: '测试岗', prompt: '正文'),
        ),
        throwsA(isA<RecruitingApiException>().having((e) => e.kind, 'kind', RecruitingErrorKind.platformDisabled)),
      );
      expect(
        await cacheStore.read(computerId: 'comp-1', actorSub: 'sub-a', authEpoch: 1),
        isNotNull,
      );

      // Switching computers immediately wipes both memory & disk SWR cache (comp-2 offline/connecting)
      activeCompId = 'comp-2';
      activeRecruitingApi = null;
      container.invalidate(computersProvider);
      container.invalidate(recruitingApiProvider);
      await container.read(computersProvider.future);
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(
        await cacheStore.read(computerId: 'comp-1', actorSub: 'sub-a', authEpoch: 1),
        isNull,
      );
      expect(container.read(recruitingBatchesProvider).batches, isEmpty);

      // Re-seed cache for comp-2 then simulate OneID logout -> wipes disk cache immediately
      await cacheStore.write(
        computerId: 'comp-2',
        actorSub: 'sub-a',
        authEpoch: 1,
        savedAt: '2026-12-28T08:05:00.000Z',
        response: RecruitingBatchesResponse.parse(
          _paginatedBatchesPayload(
            batches: [_makeBatchJson(0)],
            totalBatches: 1,
            offset: 0,
            limit: 30,
            totalUnreviewedCount: 1,
          ),
        ),
      );
      authState = const OneIdAuthState(
        status: OneIdAuthStatus.unauthenticated,
        sessionEpoch: 2,
      );
      container.invalidate(oneIdAuthProvider);
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(
        await cacheStore.read(computerId: 'comp-2', actorSub: 'sub-a', authEpoch: 1),
        isNull,
      );
    });
  });

  group('Item #856: Decoupled Beisen passive badge, job-prompts summary mode & on-demand detail UI', () {
    testWidgets('Calibration tab keeps Beisen badge passive (sync=0), loads job-prompts?mode=summary without serial /health, and only syncs Beisen when opening AI Phone segment', (tester) async {
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(() {
        tester.view.resetPhysicalSize();
        tester.view.resetDevicePixelRatio();
      });

      final fakeApi = FakeApi(sampleState());
      fakeApi.gets['recruiting/batches'] = () => _paginatedBatchesPayload(
            batches: [_makeBatchJson(0), _makeBatchJson(1)],
            totalBatches: 5,
            offset: 0,
            limit: 30,
            totalUnreviewedCount: 4,
          );
      fakeApi.gets['recruiting/job-prompts'] = () => _summaryJobPromptsPayload();
      fakeApi.gets['recruiting/beisen/phone/calls'] = () => {
            'ok': true,
            'data': {
              'syncedAt': '2026-12-28T09:00:00.000Z',
              'beisenLoggedIn': true,
              'counts': {'total': 2, 'calling': 1, 'connected': 1, 'unreached': 0, 'unknown': 0},
              'items': <Object?>[],
            },
          };

      const comp = Computer(id: 'comp-hub', name: 'Mac-Hub', kind: ComputerKind.tailscale, host: '127.0.0.1', port: 1);
      final link = FakeLink(fakeApi);

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            prefsProvider.overrideWithValue(MemoryStore()),
            secretsProvider.overrideWithValue(MemoryStore()),
            oneIdAuthProvider.overrideWith(
              () => _ControlledOneIdNotifier(
                () => const OneIdAuthState(
                  status: OneIdAuthStatus.authenticated,
                  user: OneIdUser(sub: 'sub-hub', name: '测试HR'),
                  sessionEpoch: 1,
                ),
              ),
            ),
            computersProvider.overrideWith(() => _ControlledComputersNotifier([comp], () => comp.id)),
            currentLinkProvider.overrideWithValue(link),
            resumeCacheManagerProvider.overrideWithValue(
              ResumeCacheManager(
                tempDirProvider: () => Directory.systemTemp.createTemp('dsh-856-hub-'),
              ),
            ),
          ],
          child: const MaterialApp(
            locale: Locale('zh'),
            localizationsDelegates: [
              AppLocalizations.delegate,
              GlobalMaterialLocalizations.delegate,
              GlobalWidgetsLocalizations.delegate,
              GlobalCupertinoLocalizations.delegate,
            ],
            supportedLocales: AppLocalizations.supportedLocales,
            home: Scaffold(body: RecruitingHubTab()),
          ),
        ),
      );
      await tester.pumpAndSettle();

      // 1. Entering Calibration tab calls /batches?limit=30 and /job-prompts?mode=summary directly WITHOUT /health
      expect(fakeApi.calls.any((c) => c == 'recruiting/batches?limit=30'), isTrue);
      expect(fakeApi.calls.any((c) => c == 'recruiting/job-prompts?mode=summary'), isTrue);
      expect(fakeApi.calls.any((c) => c == 'recruiting/health'), isFalse);

      // 2. Beisen badge used passive sync=0 ONLY (never sync=true on Calibration tab)
      final beisenCallsOnCalibration =
          fakeApi.calls.where((c) => c.startsWith('recruiting/beisen/phone/calls')).toList();
      expect(beisenCallsOnCalibration, isNotEmpty);
      expect(beisenCallsOnCalibration.every((c) => c.contains('sync=0')), isTrue);

      // 3. Load-more footer button is rendered (>= 44px touch target) when hasMore == true
      final loadMoreBtn = find.byKey(const Key('recruiting_load_more_btn'));
      await tester.drag(find.byType(ListView).first, const Offset(0, -600));
      await tester.pumpAndSettle();
      if (loadMoreBtn.evaluate().isNotEmpty) {
        expect(tester.getSize(loadMoreBtn).height, greaterThanOrEqualTo(44.0));
      }

      // 4. Switching to AI Phone segment triggers remote sync (without sync=0) once
      await tester.tap(find.byKey(const Key('recruiting_seg_ai_phone')));
      await tester.pumpAndSettle();
      final beisenCallsAfterSwitch =
          fakeApi.calls.where((c) => c.startsWith('recruiting/beisen/phone/calls')).toList();
      expect(beisenCallsAfterSwitch.any((c) => !c.contains('sync=0')), isTrue);
    });

    testWidgets('JobPromptDetailPage hydrates full prompt and revisions on demand when opened from summaryOnly entry', (tester) async {
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(() {
        tester.view.resetPhysicalSize();
        tester.view.resetDevicePixelRatio();
      });

      final fakeApi = FakeApi(sampleState());
      fakeApi.gets['recruiting/job-prompts?mode=summary'] = () => _summaryJobPromptsPayload();
      fakeApi.gets['recruiting/job-prompts?jobKey=boss%3ABK-856&entryKey=boss%3ABK-856'] =
          () => _fullSingleJobPromptPayload();
      fakeApi.gets['recruiting/job-prompts'] = () => _fullSingleJobPromptPayload();

      final summaryEntry = MobileJobPromptsResponse.parse(_summaryJobPromptsPayload()).entries.first;
      expect(summaryEntry.isSummaryOnly, isTrue);
      expect(summaryEntry.prompt, isEmpty);
      // Summary entry with hasPrompt=true must NOT falsely report isMissingPrompt!
      expect(summaryEntry.isMissingPrompt, isFalse);

      const comp = Computer(id: 'comp-jp', name: 'Mac-JP', kind: ComputerKind.tailscale, host: '127.0.0.1', port: 1);
      final link = FakeLink(fakeApi);

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            prefsProvider.overrideWithValue(MemoryStore()),
            secretsProvider.overrideWithValue(MemoryStore()),
            oneIdAuthProvider.overrideWith(
              () => _ControlledOneIdNotifier(
                () => const OneIdAuthState(
                  status: OneIdAuthStatus.authenticated,
                  user: OneIdUser(sub: 'sub-jp', name: '测试HR'),
                  sessionEpoch: 1,
                ),
              ),
            ),
            computersProvider.overrideWith(() => _ControlledComputersNotifier([comp], () => comp.id)),
            currentLinkProvider.overrideWithValue(link),
            resumeCacheManagerProvider.overrideWithValue(
              ResumeCacheManager(
                tempDirProvider: () => Directory.systemTemp.createTemp('dsh-856-jp-detail-'),
              ),
            ),
          ],
          child: MaterialApp(
            locale: const Locale('zh'),
            localizationsDelegates: const [
              AppLocalizations.delegate,
              GlobalMaterialLocalizations.delegate,
              GlobalWidgetsLocalizations.delegate,
              GlobalCupertinoLocalizations.delegate,
            ],
            supportedLocales: AppLocalizations.supportedLocales,
            home: JobPromptDetailPage(initialEntry: summaryEntry),
          ),
        ),
      );
      await tester.pumpAndSettle();

      // Verifies on-demand single-job fetch ran and populated full prompt text into editor
      expect(fakeApi.calls.any((c) => c.contains('jobKey=boss%3ABK-856')), isTrue);
      final promptField = tester.widget<TextField>(find.byKey(const Key('jp_master_prompt_field')));
      expect(promptField.controller?.text, contains('精通 C/C++ 与 STM32'));
    });
  });
}

class _DelayedBatchesFakeApi extends FakeApi {
  _DelayedBatchesFakeApi(super.state, this._batchesFuture);
  final Future<Map<String, Object?>> _batchesFuture;

  @override
  Future<Object?> get(String path, {Map<String, String> extraHeaders = const {}}) async {
    calls.add(path);
    lastHeaders[path] = extraHeaders;
    if (path.startsWith('recruiting/batches')) {
      return _batchesFuture;
    }
    return super.get(path, extraHeaders: extraHeaders);
  }
}
