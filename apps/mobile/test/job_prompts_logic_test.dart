import 'dart:io';

import 'package:dsh_bots/auth/oneid_auth.dart';
import 'package:dsh_bots/core/api.dart';
import 'package:dsh_bots/core/computer.dart';
import 'package:dsh_bots/core/job_prompt_handoff.dart';
import 'package:dsh_bots/core/job_prompt_models.dart';
import 'package:dsh_bots/core/job_prompt_quality.dart';
import 'package:dsh_bots/core/line_diff.dart';
import 'package:dsh_bots/core/recruiting_api.dart';
import 'package:dsh_bots/core/resume_cache_manager.dart';
import 'package:dsh_bots/core/stores.dart';
import 'package:dsh_bots/core/zhilian_keywords.dart';
import 'package:dsh_bots/state/job_prompts_state.dart';
import 'package:dsh_bots/state/providers.dart';
import 'package:dsh_bots/state/recruiting_state.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support.dart';

void main() {
  group('GE-11: Zhilian single-short-keyword 1:1 Dart parity', () {
    test('preserves technical compound slash tokens and strips meta noise / generic fillers', () {
      expect(isZhilianCompoundSlashToken('C/C++'), isTrue);
      expect(isZhilianCompoundSlashToken('UI/UX'), isTrue);
      expect(isZhilianCompoundSlashToken('AC/DC'), isTrue);
      expect(isZhilianCompoundSlashToken('I/O'), isTrue);
      expect(isZhilianCompoundSlashToken('TCP/IP'), isTrue);
      expect(isZhilianCompoundSlashToken('CP/MAS'), isTrue);
      expect(isZhilianCompoundSlashToken('低温/超导'), isFalse);

      final audit = inspectZhilianKeywords([
        '低温 超导 硕士 27届',
        'C/C++',
        '核磁/磁场 985 合肥 工程师',
        'STM32',
        '嵌入式方向 研发',
      ]);
      expect(audit.hasIssues, isTrue);
      expect(audit.issues.length, 3);
      expect(audit.cleanedKeywords, ['低温', '超导', 'C/C++', '核磁', '磁场', 'STM32', '嵌入式']);
    });

    test('clean single tokens produce zero issues', () {
      final audit = inspectZhilianKeywords(['STM32', 'C/C++', 'RTOS', 'EtherCAT']);
      expect(audit.hasIssues, isFalse);
      expect(audit.issues, isEmpty);
      expect(audit.cleanedKeywords, ['STM32', 'C/C++', 'RTOS', 'EtherCAT']);
    });

    test('parseKeywordsInput deduplicates case-insensitively across separators', () {
      expect(
        parseKeywordsInput('STM32，stm32、FreeRTOS; CAN\nEtherCAT'),
        ['STM32', 'FreeRTOS', 'CAN', 'EtherCAT'],
      );
    });
  });

  group('Item #803 local quality & short-overwrite parity + LineDiff', () {
    const completePrompt =
        '【核心岗位要求】\n1. 具备 3 年以上嵌入式研发经验，精通 C/C++ 与 STM32/RTOS 底层驱动开发，主导过至少 2 个量产仪器或工业控制项目，熟悉 CAN、SPI、I2C、RS485 总线与示波器硬件联调。\n'
        '2. 本科及以上学历，电子信息、自动化或仪器科学与技术相关专业，具备完整原理图阅读与电磁兼容问题排查能力，沟通协作清晰。\n'
        '【明确排除红线】\n排除纯前端/纯应用层开发与无硬件联调经验者；不考虑近 3 年平均在职不足 1 年的候选人。';

    test('assesses completeness across 200-char, core requirement, and exclusion criteria', () {
      final qOk = assessJobPromptQuality(completePrompt);
      expect(qOk.isComplete, isTrue);
      expect(qOk.effectiveCharCount, greaterThanOrEqualTo(200));

      final qShort = assessJobPromptQuality('核心要求：熟悉 STM32，排除纯前端。');
      expect(qShort.isComplete, isFalse);
      expect(qShort.effectiveCharCount, lessThan(200));

      final qNoExcl = assessJobPromptQuality(
        completePrompt.split('【明确排除红线】').first,
      );
      expect(qNoExcl.isComplete, isFalse);
      expect(qNoExcl.hasExclusionCriteria, isFalse);

      // Adding a structured excluded company satisfies exclusion requirement
      final qWithExclCompany = assessJobPromptQuality(
        completePrompt.split('【明确排除红线】').first,
        excludedCompanies: const ['示例竞品科技'],
      );
      expect(qWithExclCompany.hasExclusionCriteria, isTrue);
    });

    test('checkShortOverwriteOfCompletePrompt blocks short stub clobbering complete prompt', () {
      final blocked = checkShortOverwriteOfCompletePrompt(
        existingPrompt: completePrompt,
        incomingPrompt: '简短草稿：会 STM32 即可，排除纯前端。',
      );
      expect(blocked.blocked, isTrue);

      final allowed = checkShortOverwriteOfCompletePrompt(
        existingPrompt: completePrompt,
        incomingPrompt: '简短草稿：会 STM32 即可，排除纯前端。',
        confirmShrink: true,
      );
      expect(allowed.blocked, isFalse);
    });

    test('computeLineDiff produces accurate add/remove/same statistics', () {
      final lines = computeLineDiff('A\nB\nC', 'A\nB2\nC\nD');
      final stats = summarizeDiffStats(lines);
      expect(stats.unchanged, 2);
      expect(stats.removed, 1);
      expect(stats.added, 2);
    });
  });

  group('GE-12: Neutral @zp handoff command respects enabledPlatforms and zero internal terms', () {
    test('generates tenant-neutral zh and en prefill without disabled platforms or internal terms', () {
      const entry = MobileJobPromptEntry(
        entryKey: 'boss@acc-south::算法工程师',
        jobKey: 'boss@acc-south:BK-9',
        jobTitle: '算法工程师',
        platform: 'boss',
        isScopedAccount: true,
        accountId: 'acc-south',
        accountDisplayName: '华南副号',
        platforms: ['boss'],
        version: 4,
        hasPrompt: true,
        calibrationStatus: 'calibrated',
        quality: JobPromptQualityAssessment(
          isComplete: true,
          effectiveCharCount: 260,
          hasCoreRequirements: true,
          hasExclusionCriteria: true,
        ),
      );

      final zhCmd = buildNeutralBotHandoffCommand(
        entry: entry,
        enabledPlatforms: const ['boss', 'zhilian'],
        zh: true,
      );
      expect(zhCmd, startsWith('@zp '));
      expect(zhCmd, contains('算法工程师'));
      expect(zhCmd, contains('v4'));
      expect(zhCmd, contains('BOSS'));
      expect(zhCmd, isNot(contains('猎聘')));
      expect(zhCmd, isNot(contains('51job')));
      expect(zhCmd, isNot(contains('四平台')));
      expect(zhCmd, isNot(contains('北森')));
      expect(zhCmd, isNot(contains('国仪')));
      expect(zhCmd, isNot(contains('@beisen')));
      expect(zhCmd, isNot(contains('@xs')));

      final enCmd = buildNeutralBotHandoffCommand(
        entry: entry,
        enabledPlatforms: const ['boss', 'zhilian'],
        zh: false,
      );
      expect(enCmd, startsWith('@zp '));
      expect(enCmd, contains('v4'));
      expect(enCmd, isNot(contains('CIQTEK')));
      expect(enCmd, isNot(contains('Beisen')));
    });
  });

  group('GE-09 & GE-13: RecruitingApi 403 non-revocation, legacy downgrade, offline snapshot & purge', () {
    test('403 PLATFORM_DISABLED_ON_DEVICE NEVER purges cache or revokes pairing', () async {
      final tmpDir = await Directory.systemTemp.createTemp('dsh-jp-cache-');
      addTearDown(() => tmpDir.delete(recursive: true));
      final markerFile = File('${tmpDir.path}/keep-me.pdf');
      await markerFile.writeAsString('cached-pdf');

      var revoked = false;
      final fakeApi = _ThrowingForbiddenApi();
      final recruitingApi = RecruitingApi(
        api: fakeApi,
        cacheManager: ResumeCacheManager(tempDirProvider: () async => tmpDir),
        onDeviceUnauthorized: () async => revoked = true,
      );

      await expectLater(
        () => recruitingApi.saveJobPrompt(
          'liepin:L1',
          const MobileJobPromptSaveRequest(
            platform: 'liepin',
            jobTitle: '测试岗',
            prompt: '正文',
          ),
        ),
        throwsA(
          isA<RecruitingApiException>().having((e) => e.kind, 'kind', RecruitingErrorKind.platformDisabled),
        ),
      );
      expect(revoked, isFalse);
      expect(await markerFile.exists(), isTrue);
    });

    test('legacy desktop lacking job_prompts feature degrades cleanly and offline preserves read-only snapshot until computer switch or 401', () async {
      final fakeApi = FakeApi(sampleState());
      fakeApi.gets['recruiting/health'] = () => {
            'ok': true,
            'bridgeVersion': 1,
            'features': ['calibration', 'zhiyu_push'],
            'disabledPlatforms': ['liepin', '51job'],
            'enabledPlatforms': ['boss', 'zhilian'],
          };

      final recruitingApi = RecruitingApi(
        api: fakeApi,
        cacheManager: ResumeCacheManager(
          tempDirProvider: () => Directory.systemTemp.createTemp('dsh-jp-legacy-'),
        ),
      );

      const c1 = Computer(id: 'comp-1', name: 'Office-Mac', kind: ComputerKind.tailscale, host: '127.0.0.1', port: 1);
      const c2 = Computer(id: 'comp-2', name: 'Backup-Mac', kind: ComputerKind.tailscale, host: '127.0.0.1', port: 2);
      var activeId = 'comp-1';
      RecruitingApi? activeApi = recruitingApi;

      final container = ProviderContainer(
        overrides: [
          oneIdAuthProvider.overrideWith(_SignedInOneIdNotifier.new),
          computersProvider.overrideWith(() => _MutableComputersNotifier([c1, c2], () => activeId)),
          recruitingApiProvider.overrideWith((ref) => activeApi),
        ],
      );
      addTearDown(container.dispose);

      // 1. Legacy desktop -> 404 on /job-prompts?mode=summary degrades cleanly via /health fallback
      container.read(jobPromptsProvider);
      await Future<void>.delayed(const Duration(milliseconds: 20));
      final legacyState = container.read(jobPromptsProvider);
      expect(legacyState.unsupportedLegacyDesktop, isTrue);
      expect(legacyState.enabledPlatforms, ['boss', 'zhilian']);
      expect(fakeApi.calls.any((c) => c.contains('job-prompts?mode=summary')), isTrue);
      expect(fakeApi.calls.any((c) => c == 'recruiting/health'), isTrue);

      // 2. Upgraded desktop -> loads entries into in-memory snapshot
      fakeApi.gets['recruiting/health'] = () => {
            'ok': true,
            'bridgeVersion': 1,
            'features': ['calibration', 'job_prompts'],
            'disabledPlatforms': ['liepin', '51job'],
            'enabledPlatforms': ['boss', 'zhilian'],
            'tenant': {'isExternalTenant': true, 'brandName': '知遇 AI 招聘', 'enableBeisen': false},
          };
      fakeApi.gets['recruiting/job-prompts'] = () => {
            'ok': true,
            'data': {
              'syncedAt': '2026-12-28T09:00:00.000Z',
              'disabledPlatforms': ['liepin', '51job'],
              'enabledPlatforms': ['boss', 'zhilian'],
              'tenant': {'isExternalTenant': true, 'brandName': '知遇 AI 招聘', 'enableBeisen': false},
              'summary': {'totalCount': 1, 'activeCount': 1, 'needsAttentionCount': 0},
              'entries': [
                {
                  'entryKey': '硬件工程师',
                  'jobKey': 'all:title:硬件工程师-12345678',
                  'jobTitle': '硬件工程师',
                  'platform': 'all',
                  'platforms': ['boss', 'zhilian'],
                  'jobStatus': 'active',
                  'hasPrompt': true,
                  'calibrationStatus': 'calibrated',
                  'version': 2,
                  'prompt': '完整标准正文',
                  'quality': {
                    'isComplete': true,
                    'effectiveCharCount': 240,
                    'hasCoreRequirements': true,
                    'hasExclusionCriteria': true,
                  },
                },
              ],
            },
          };

      await container.read(jobPromptsProvider.notifier).refresh();
      final loaded = container.read(jobPromptsProvider);
      expect(loaded.unsupportedLegacyDesktop, isFalse);
      expect(loaded.entries.length, 1);
      expect(loaded.tenant.isExternalTenant, isTrue);

      // 3. Computer goes offline -> same-computer snapshot remains readable, writes throw COMPUTER_OFFLINE
      activeApi = null;
      container.invalidate(recruitingApiProvider);
      final offlineState = container.read(jobPromptsProvider);
      expect(offlineState.entries.length, 1);
      await expectLater(
        () => container.read(jobPromptsProvider.notifier).savePrompt(
              jobKey: 'all:title:硬件工程师-12345678',
              req: const MobileJobPromptSaveRequest(
                platform: 'all',
                jobTitle: '硬件工程师',
                prompt: '新修改',
              ),
            ),
        throwsA(isA<RecruitingApiException>().having((e) => e.code, 'code', 'COMPUTER_OFFLINE')),
      );

      // 4. Switch to another computer -> snapshot is immediately purged (zero cross-computer leak!)
      activeId = 'comp-2';
      container.invalidate(computersProvider);
      await container.read(computersProvider.future);
      final switchedState = container.read(jobPromptsProvider);
      expect(switchedState.entries, isEmpty);
      expect(switchedState.lastSyncedAt, isNull);
    });
  });
}

class _ThrowingForbiddenApi extends FakeApi {
  _ThrowingForbiddenApi() : super(sampleState());

  @override
  Future<Map<String, Object?>> put(
    String path,
    Map<String, Object?> body, {
    Duration? timeout,
    Map<String, String> extraHeaders = const {},
  }) async {
    throw const ApiException(ApiFailure.forbidden, 'PLATFORM_DISABLED_ON_DEVICE', 403);
  }
}

class _SignedInOneIdNotifier extends OneIdAuthNotifier {
  @override
  OneIdAuthState build() => const OneIdAuthState(
        status: OneIdAuthStatus.authenticated,
        user: OneIdUser(sub: 'sub-hr-810', name: '测试HR'),
        sessionEpoch: 1,
      );
}

class _MutableComputersNotifier extends ComputersNotifier {
  _MutableComputersNotifier(this._list, this._activeIdGetter);

  final List<Computer> _list;
  final String Function() _activeIdGetter;

  @override
  Future<Computers> build() async => Computers(_list, _activeIdGetter());
}
