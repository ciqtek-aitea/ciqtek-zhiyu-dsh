import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../auth/oneid_auth.dart';
import '../core/job_prompt_models.dart';
import '../core/recruiting_api.dart';
import '../core/recruiting_models.dart';
import 'providers.dart';
import 'recruiting_state.dart';

enum JobPromptsStatusFilter {
  all,
  needsAttention,
  calibrating,
  calibrated,
  offline,
}

class JobPromptsFilter {
  const JobPromptsFilter({
    this.q = '',
    this.status = JobPromptsStatusFilter.all,
    this.platform = '',
    this.accountScope = '',
  });

  final String q;
  final JobPromptsStatusFilter status;
  final String platform;
  final String accountScope;

  bool get hasActiveFilters =>
      q.trim().isNotEmpty ||
      status != JobPromptsStatusFilter.all ||
      platform.isNotEmpty ||
      accountScope.isNotEmpty;

  JobPromptsFilter copyWith({
    String? q,
    JobPromptsStatusFilter? status,
    String? platform,
    String? accountScope,
  }) =>
      JobPromptsFilter(
        q: q ?? this.q,
        status: status ?? this.status,
        platform: platform ?? this.platform,
        accountScope: accountScope ?? this.accountScope,
      );

  bool matches(MobileJobPromptEntry e) {
    switch (status) {
      case JobPromptsStatusFilter.all:
        break;
      case JobPromptsStatusFilter.needsAttention:
        if (!e.needsAttention) return false;
      case JobPromptsStatusFilter.calibrating:
        if (e.isOffline || e.isMissingPrompt || e.calibrationStatus != 'calibrating') return false;
      case JobPromptsStatusFilter.calibrated:
        if (e.isOffline || !e.isCalibrated) return false;
      case JobPromptsStatusFilter.offline:
        if (!e.isOffline) return false;
    }

    if (platform.isNotEmpty) {
      final matchesDirect = e.platform == platform;
      final matchesLinked = e.platforms.contains(platform);
      final matchesKw = (e.platformKeywords[platform]?.isNotEmpty ?? false);
      if (!matchesDirect && !matchesLinked && !matchesKw) return false;
    }

    if (accountScope.isNotEmpty) {
      if (!e.isScopedAccount) return false;
      final scopeKey = '${e.platform}:${normalizeRecruitingAccountId(e.accountId)}';
      if (scopeKey != accountScope && normalizeRecruitingAccountId(e.accountId) != accountScope) {
        return false;
      }
    }

    final needle = q.trim().toLowerCase();
    if (needle.isNotEmpty) {
      final kwBlob = e.platformKeywords.values.expand((l) => l).join(' ').toLowerCase();
      final hay = '${e.jobTitle} ${e.accountDisplayName ?? ''} $kwBlob'.toLowerCase();
      if (!hay.contains(needle)) return false;
    }

    return true;
  }
}

class JobPromptsState {
  const JobPromptsState({
    this.computerId = '',
    this.entries = const [],
    this.summary = const MobileJobPromptListSummary(),
    this.disabledPlatforms = const [],
    this.enabledPlatforms = kRecruitingPlatforms,
    this.tenant = const RecruitingTenantInfo(),
    this.configuredAccounts = const {},
    this.filter = const JobPromptsFilter(),
    this.loading = false,
    this.loadingFull = false,
    this.loadedOnce = false,
    this.isSummaryOnly = false,
    this.unsupportedLegacyDesktop = false,
    this.lastSyncedAt,
    this.error,
  });

  final String computerId;
  final List<MobileJobPromptEntry> entries;
  final MobileJobPromptListSummary summary;
  final List<String> disabledPlatforms;
  final List<String> enabledPlatforms;
  final RecruitingTenantInfo tenant;
  final Map<String, List<ConfiguredAccountProjection>> configuredAccounts;
  final JobPromptsFilter filter;
  final bool loading;
  final bool loadingFull;
  final bool loadedOnce;
  final bool isSummaryOnly;
  final bool unsupportedLegacyDesktop;
  final String? lastSyncedAt;
  final RecruitingApiException? error;

  bool isPlatformMultiAccount(String platform) {
    final normPlat = platform.trim().toLowerCase();
    final slots = configuredAccounts[normPlat];
    if (slots != null && slots.length >= 2) return true;
    final seen = <String>{};
    for (final e in entries) {
      if (!e.isScopedAccount || e.platform != normPlat) continue;
      final acc = normalizeRecruitingAccountId(e.accountId);
      seen.add(acc);
      if (!isDefaultRecruitingAccountId(acc) || seen.length >= 2) return true;
    }
    return false;
  }

  /// Account filter chips ONLY when multi-account scoped entries exist (0px hidden in single-account mode).
  List<MobileAccountFilterSlot> accountFilterSlots({bool zh = true}) {
    final activePlat = filter.platform.trim().toLowerCase();
    final counts = <String, int>{};
    for (final e in entries) {
      if (!e.isScopedAccount) continue;
      if (activePlat.isNotEmpty && e.platform != activePlat) continue;
      if (!enabledPlatforms.contains(e.platform)) continue;
      final key = '${e.platform}:${normalizeRecruitingAccountId(e.accountId)}';
      counts[key] = (counts[key] ?? 0) + 1;
    }

    final result = <MobileAccountFilterSlot>[];
    final seen = <String>{};
    for (final plat in enabledPlatforms) {
      if (activePlat.isNotEmpty && plat != activePlat) continue;
      if (!isPlatformMultiAccount(plat)) continue;
      final slots = configuredAccounts[plat] ?? const <ConfiguredAccountProjection>[];
      for (final slot in slots) {
        final key = '$plat:${slot.accountId}';
        if (!seen.add(key)) continue;
        result.add(
          MobileAccountFilterSlot(
            scopeKey: key,
            platform: plat,
            accountId: slot.accountId,
            displayName: slot.effectiveDisplayName(zh: zh),
            fullLabel: formatPlatformAccountCompact(plat, slot.effectiveDisplayName(zh: zh), zh: zh),
            count: counts[key] ?? 0,
            isDefault: slot.isDefault,
            isLoggedOut: slot.isLoggedOut,
          ),
        );
      }
      for (final e in entries) {
        if (!e.isScopedAccount || e.platform != plat) continue;
        final acc = normalizeRecruitingAccountId(e.accountId);
        final key = '$plat:$acc';
        if (!seen.add(key)) continue;
        final displayName = resolveEffectiveRecruitingAccountDisplayName(
          platform: plat,
          accountId: acc,
          accountName: e.accountName,
          accountLabel: e.accountLabel,
          accountDisplayName: e.accountDisplayName,
          configuredAccounts: configuredAccounts,
          zh: zh,
        );
        result.add(
          MobileAccountFilterSlot(
            scopeKey: key,
            platform: plat,
            accountId: acc,
            displayName: displayName,
            fullLabel: formatPlatformAccountCompact(plat, displayName, zh: zh),
            count: counts[key] ?? 0,
            isDefault: isDefaultRecruitingAccountId(acc),
            isLoggedOut: false,
          ),
        );
      }
    }
    return result;
  }

  MobileJobPromptEntry? findByEntryKey(String entryKey) {
    for (final e in entries) {
      if (e.entryKey == entryKey) return e;
    }
    return null;
  }

  MobileJobPromptEntry? findByJobTitle(String? jobTitle, {String? platform, String? accountScope}) {
    final norm = (jobTitle ?? '').trim().replaceAll(RegExp(r'\s+'), ' ').toLowerCase();
    if (norm.isEmpty) return null;
    final matches = [
      for (final e in entries)
        if (e.jobTitle.trim().replaceAll(RegExp(r'\s+'), ' ').toLowerCase() == norm) e,
    ];
    if (matches.isEmpty) return null;
    if (matches.length == 1) return matches.first;
    if (accountScope != null && accountScope.isNotEmpty) {
      for (final m in matches) {
        final key = '${m.platform}:${normalizeRecruitingAccountId(m.accountId)}';
        if (m.isScopedAccount && (key == accountScope || normalizeRecruitingAccountId(m.accountId) == accountScope)) {
          return m;
        }
      }
    }
    if (platform != null && platform.isNotEmpty) {
      for (final m in matches) {
        if (m.platform == platform || m.platforms.contains(platform)) return m;
      }
    }
    return matches.first;
  }

  JobPromptsState copyWith({
    String? computerId,
    List<MobileJobPromptEntry>? entries,
    MobileJobPromptListSummary? summary,
    List<String>? disabledPlatforms,
    List<String>? enabledPlatforms,
    RecruitingTenantInfo? tenant,
    Map<String, List<ConfiguredAccountProjection>>? configuredAccounts,
    JobPromptsFilter? filter,
    bool? loading,
    bool? loadingFull,
    bool? loadedOnce,
    bool? isSummaryOnly,
    bool? unsupportedLegacyDesktop,
    String? lastSyncedAt,
    RecruitingApiException? error,
    bool clearError = false,
  }) =>
      JobPromptsState(
        computerId: computerId ?? this.computerId,
        entries: entries ?? this.entries,
        summary: summary ?? this.summary,
        disabledPlatforms: disabledPlatforms ?? this.disabledPlatforms,
        enabledPlatforms: enabledPlatforms ?? this.enabledPlatforms,
        tenant: tenant ?? this.tenant,
        configuredAccounts: configuredAccounts ?? this.configuredAccounts,
        filter: filter ?? this.filter,
        loading: loading ?? this.loading,
        loadingFull: loadingFull ?? this.loadingFull,
        loadedOnce: loadedOnce ?? this.loadedOnce,
        isSummaryOnly: isSummaryOnly ?? this.isSummaryOnly,
        unsupportedLegacyDesktop: unsupportedLegacyDesktop ?? this.unsupportedLegacyDesktop,
        lastSyncedAt: lastSyncedAt ?? this.lastSyncedAt,
        error: clearError ? null : (error ?? this.error),
      );
}

class JobPromptsNotifier extends Notifier<JobPromptsState> {
  int _generation = 0;

  /// Strictly scoped in-memory read-only snapshot bound to `(computerId, actorSub, sessionEpoch)`.
  /// Immediately purged on computer switch, logout, or 401/403 revocation.
  String _cachedComputerId = '';
  String _cachedActorSub = '';
  int _cachedAuthEpoch = -1;
  List<MobileJobPromptEntry> _cachedEntries = const [];
  MobileJobPromptListSummary _cachedSummary = const MobileJobPromptListSummary();
  List<String> _cachedDisabledPlatforms = const [];
  List<String> _cachedEnabledPlatforms = kRecruitingPlatforms;
  RecruitingTenantInfo _cachedTenant = const RecruitingTenantInfo();
  Map<String, List<ConfiguredAccountProjection>> _cachedConfiguredAccounts = const {};
  String? _cachedSyncedAt;
  bool _cachedIsSummaryOnly = false;
  bool _cachedUnsupportedLegacy = false;

  void _clearCachedSnapshot() {
    _cachedEntries = const [];
    _cachedSummary = const MobileJobPromptListSummary();
    _cachedDisabledPlatforms = const [];
    _cachedEnabledPlatforms = kRecruitingPlatforms;
    _cachedTenant = const RecruitingTenantInfo();
    _cachedConfiguredAccounts = const {};
    _cachedSyncedAt = null;
    _cachedIsSummaryOnly = false;
    _cachedUnsupportedLegacy = false;
  }

  @override
  JobPromptsState build() {
    final activeComputerId = ref.watch(computersProvider.select((c) => c.value?.activeId ?? ''));
    final authBinding = ref.watch(
      oneIdAuthProvider.select((s) => (s.isGateOpen, s.user?.sub ?? '', s.sessionEpoch)),
    );
    final api = ref.watch(recruitingApiProvider);
    _generation++;
    final gen = _generation;

    if (activeComputerId != _cachedComputerId ||
        authBinding.$2 != _cachedActorSub ||
        authBinding.$3 != _cachedAuthEpoch) {
      _cachedComputerId = activeComputerId;
      _cachedActorSub = authBinding.$2;
      _cachedAuthEpoch = authBinding.$3;
      _clearCachedSnapshot();
    }

    if (!authBinding.$1) {
      _clearCachedSnapshot();
      return JobPromptsState(computerId: activeComputerId);
    }

    if (api == null) {
      // Paired computer offline: expose read-only in-memory snapshot for same computer & auth epoch.
      return JobPromptsState(
        computerId: activeComputerId,
        entries: _cachedEntries,
        summary: _cachedSummary,
        disabledPlatforms: _cachedDisabledPlatforms,
        enabledPlatforms: _cachedEnabledPlatforms,
        tenant: _cachedTenant,
        configuredAccounts: _cachedConfiguredAccounts,
        isSummaryOnly: _cachedIsSummaryOnly,
        unsupportedLegacyDesktop: _cachedUnsupportedLegacy,
        lastSyncedAt: _cachedSyncedAt,
        loadedOnce: _cachedSyncedAt != null || _cachedUnsupportedLegacy,
      );
    }

    // Item #856: Request lightweight `?mode=summary` directly (~1.5 KB gzip) without blocking on
    // a serial `/health` pre-call; 404/501 gracefully falls back to `/health` for legacy desktops.
    scheduleMicrotask(() => _load(api, activeComputerId, gen, summaryOnly: true));
    return JobPromptsState(
      computerId: activeComputerId,
      entries: _cachedEntries,
      summary: _cachedSummary,
      disabledPlatforms: _cachedDisabledPlatforms,
      enabledPlatforms: _cachedEnabledPlatforms,
      tenant: _cachedTenant,
      configuredAccounts: _cachedConfiguredAccounts,
      isSummaryOnly: _cachedIsSummaryOnly,
      unsupportedLegacyDesktop: _cachedUnsupportedLegacy,
      lastSyncedAt: _cachedSyncedAt,
      loading: true,
      loadedOnce: _cachedSyncedAt != null || _cachedUnsupportedLegacy,
    );
  }

  Future<void> _load(
    RecruitingApi api,
    String computerId,
    int gen, {
    bool summaryOnly = true,
  }) async {
    if (!ref.mounted || gen != _generation) return;
    try {
      final res = await api.listJobPrompts(summaryOnly: summaryOnly);
      if (!ref.mounted || gen != _generation) return;
      final nowIso = res.syncedAt ?? DateTime.now().toIso8601String();
      // Preserve any already-fetched full entries when a summary refresh runs.
      final mergedEntries = summaryOnly
          ? [
              for (final incoming in res.entries)
                if (incoming.isSummaryOnly)
                  _reuseFullIfUnchanged(incoming)
                else
                  incoming,
            ]
          : res.entries;
      final effectiveSummaryOnly = mergedEntries.any((e) => e.isSummaryOnly);
      _cachedUnsupportedLegacy = false;
      _cachedEntries = mergedEntries;
      _cachedSummary = res.summary;
      _cachedDisabledPlatforms = res.disabledPlatforms;
      _cachedEnabledPlatforms = res.enabledPlatforms;
      _cachedTenant = res.tenant;
      _cachedConfiguredAccounts = res.configuredAccounts;
      _cachedSyncedAt = nowIso;
      _cachedIsSummaryOnly = effectiveSummaryOnly;

      state = state.copyWith(
        computerId: computerId,
        entries: mergedEntries,
        summary: res.summary,
        disabledPlatforms: res.disabledPlatforms,
        enabledPlatforms: res.enabledPlatforms,
        tenant: res.tenant,
        configuredAccounts: res.configuredAccounts,
        isSummaryOnly: effectiveSummaryOnly,
        unsupportedLegacyDesktop: false,
        lastSyncedAt: nowIso,
        loading: false,
        loadingFull: false,
        loadedOnce: true,
        clearError: true,
      );
    } on RecruitingApiException catch (e) {
      if (!ref.mounted || gen != _generation) return;
      if (e.kind == RecruitingErrorKind.oneIdSessionRequired ||
          e.kind == RecruitingErrorKind.deviceUnauthorized ||
          e.kind == RecruitingErrorKind.forbidden) {
        _clearCachedSnapshot();
        state = JobPromptsState(
          computerId: computerId,
          loading: false,
          loadedOnce: true,
          error: e,
        );
        return;
      }
      if (e.kind == RecruitingErrorKind.jobPromptsUnsupported ||
          e.kind == RecruitingErrorKind.bridgeUnavailable) {
        // Legacy desktop fallback: read `/health` once so disabledPlatforms & tenant remain accurate.
        List<String> disabled = _cachedDisabledPlatforms;
        List<String> enabled = _cachedEnabledPlatforms;
        RecruitingTenantInfo tenant = _cachedTenant;
        try {
          final caps = await api.getHealthCapabilities();
          if (!ref.mounted || gen != _generation) return;
          disabled = caps.disabledPlatforms;
          enabled = caps.enabledPlatforms;
          tenant = caps.tenant;
        } catch (_) {
          // Keep existing defaults when legacy desktop health also fails.
        }
        _cachedUnsupportedLegacy = true;
        _cachedEntries = const [];
        _cachedSummary = const MobileJobPromptListSummary();
        _cachedDisabledPlatforms = disabled;
        _cachedEnabledPlatforms = enabled;
        _cachedTenant = tenant;
        _cachedIsSummaryOnly = false;
        state = state.copyWith(
          computerId: computerId,
          entries: const [],
          summary: const MobileJobPromptListSummary(),
          disabledPlatforms: disabled,
          enabledPlatforms: enabled,
          tenant: tenant,
          isSummaryOnly: false,
          unsupportedLegacyDesktop: true,
          loading: false,
          loadingFull: false,
          loadedOnce: true,
          clearError: true,
        );
        return;
      }
      state = state.copyWith(
        computerId: computerId,
        loading: false,
        loadingFull: false,
        loadedOnce: true,
        error: e,
      );
    } catch (e) {
      if (!ref.mounted || gen != _generation) return;
      state = state.copyWith(
        computerId: computerId,
        loading: false,
        loadingFull: false,
        loadedOnce: true,
        error: RecruitingApiException(kind: RecruitingErrorKind.other, message: '$e'),
      );
    }
  }

  MobileJobPromptEntry _reuseFullIfUnchanged(MobileJobPromptEntry summaryEntry) {
    for (final existing in _cachedEntries) {
      if (!existing.isSummaryOnly &&
          existing.entryKey == summaryEntry.entryKey &&
          existing.version == summaryEntry.version &&
          existing.updatedAt == summaryEntry.updatedAt) {
        return existing;
      }
    }
    return summaryEntry;
  }

  /// On-demand full upgrade when opening the Job Prompts management list page.
  Future<void> ensureFullLoaded() async {
    if (!state.isSummaryOnly || state.loadingFull || state.unsupportedLegacyDesktop) return;
    final api = ref.read(recruitingApiProvider);
    if (api == null) return;
    final computerId = ref.read(computersProvider).value?.activeId ?? '';
    _generation++;
    final gen = _generation;
    state = state.copyWith(loadingFull: true);
    await _load(api, computerId, gen, summaryOnly: false);
  }

  /// On-demand single-job full fetch (complete `prompt`, `revisions`, `platformKeywords`, `feedbackSummary.items`)
  /// when opening `JobPromptDetailPage` directly from a summary entry.
  Future<MobileJobPromptEntry?> loadEntryDetail(String jobKey, {String? entryKey}) async {
    final existing = (entryKey != null ? state.findByEntryKey(entryKey) : null) ??
        state.entries.where((e) => e.jobKey == jobKey).firstOrNull;
    if (existing != null && !existing.isSummaryOnly) return existing;
    final api = ref.read(recruitingApiProvider);
    if (api == null) return existing;
    final gen = _generation;
    final res = await api.listJobPrompts(
      summaryOnly: false,
      jobKey: jobKey,
      entryKey: entryKey,
    );
    if (!ref.mounted || gen != _generation) return null;
    final matched = res.entries.where((e) =>
            (entryKey != null && e.entryKey == entryKey) || e.jobKey == jobKey).firstOrNull ??
        res.entries.firstOrNull;
    if (matched != null) {
      applyUpdatedEntry(matched);
      return matched;
    }
    return existing;
  }

  Future<void> refresh({bool summaryOnly = false}) async {
    final api = ref.read(recruitingApiProvider);
    if (api == null) return;
    final computerId = ref.read(computersProvider).value?.activeId ?? '';
    _generation++;
    final gen = _generation;
    state = state.copyWith(loading: true, clearError: true);
    await _load(api, computerId, gen, summaryOnly: summaryOnly);
  }

  void updateFilter(JobPromptsFilter next) {
    state = state.copyWith(filter: next);
  }

  void resetFilters() {
    state = state.copyWith(filter: const JobPromptsFilter());
  }

  /// Replaces a single entry in-place after save/rollback and recomputes summary counters.
  void applyUpdatedEntry(MobileJobPromptEntry updated) {
    final idx = state.entries.indexWhere(
      (e) => e.entryKey == updated.entryKey || e.jobKey == updated.jobKey,
    );
    final nextEntries = [...state.entries];
    if (idx >= 0) {
      nextEntries[idx] = updated;
    } else {
      nextEntries.insert(0, updated);
    }
    var activeCount = 0;
    var missingCount = 0;
    var incompleteCount = 0;
    var conflictCount = 0;
    var needsAttentionCount = 0;
    for (final e in nextEntries) {
      if (!e.isOffline) {
        activeCount++;
        final missing = e.isMissingPrompt;
        final incomplete = !missing && !e.quality.isComplete;
        final conflict = e.duplicateConflict.hasBlockingConflict;
        if (missing) missingCount++;
        if (incomplete) incompleteCount++;
        if (conflict) conflictCount++;
        if (missing || incomplete || conflict) needsAttentionCount++;
      }
    }
    final nextSummary = MobileJobPromptListSummary(
      totalCount: nextEntries.length,
      activeCount: activeCount,
      needsAttentionCount: needsAttentionCount,
      missingCount: missingCount,
      incompleteCount: incompleteCount,
      conflictCount: conflictCount,
    );
    final nowIso = DateTime.now().toIso8601String();
    final stillSummaryOnly = nextEntries.any((e) => e.isSummaryOnly);
    _cachedEntries = nextEntries;
    _cachedSummary = nextSummary;
    _cachedSyncedAt = nowIso;
    _cachedIsSummaryOnly = stillSummaryOnly;
    state = state.copyWith(
      entries: nextEntries,
      summary: nextSummary,
      isSummaryOnly: stillSummaryOnly,
      lastSyncedAt: nowIso,
    );
  }

  /// Saves or finalizes a job prompt with strict async generation guard.
  Future<MobileJobPromptSaveResult> savePrompt({
    required String jobKey,
    required MobileJobPromptSaveRequest req,
  }) async {
    final api = ref.read(recruitingApiProvider);
    if (api == null) {
      throw const RecruitingApiException(
        kind: RecruitingErrorKind.unreachable,
        code: 'COMPUTER_OFFLINE',
        message: '电脑当前未在线，仅可只读浏览，无法保存修改',
      );
    }
    final gen = _generation;
    final res = await api.saveJobPrompt(jobKey, req);
    if (ref.mounted && gen == _generation) {
      if (res.entry != null) {
        applyUpdatedEntry(res.entry!);
      } else {
        unawaited(refresh());
      }
    }
    return res;
  }

  /// Lossless rollback with optimistic concurrency guard.
  Future<MobileJobPromptSaveResult> rollbackPrompt({
    required String jobKey,
    required int version,
    int? expectedVersion,
  }) async {
    final api = ref.read(recruitingApiProvider);
    if (api == null) {
      throw const RecruitingApiException(
        kind: RecruitingErrorKind.unreachable,
        code: 'COMPUTER_OFFLINE',
        message: '电脑当前未在线，仅可只读浏览，无法回滚版本',
      );
    }
    final gen = _generation;
    final res = await api.rollbackJobPrompt(
      jobKey,
      version: version,
      expectedVersion: expectedVersion,
    );
    if (ref.mounted && gen == _generation) {
      if (res.entry != null) {
        applyUpdatedEntry(res.entry!);
      } else {
        unawaited(refresh());
      }
    }
    return res;
  }

  /// HITL preview-only AI calibration (NEVER writes disk); verifies target snapshot on return.
  Future<MobileJobPromptCalibrateResponse?> calibratePrompt({
    required MobileJobPromptTargetSnapshot expectedTarget,
    required MobileJobPromptCalibrateRequest req,
  }) async {
    final api = ref.read(recruitingApiProvider);
    if (api == null) {
      throw const RecruitingApiException(
        kind: RecruitingErrorKind.unreachable,
        code: 'COMPUTER_OFFLINE',
        message: '电脑当前未在线，暂无法调用 AI 纠偏优化',
      );
    }
    final gen = _generation;
    final res = await api.calibrateJobPrompt(req);
    if (!ref.mounted || gen != _generation) return null;
    if (!expectedTarget.isCompatibleWithCalibrateResponse(res)) {
      throw const RecruitingApiException(
        kind: RecruitingErrorKind.feedbackScopeMismatch,
        code: 'FEEDBACK_JOB_MISMATCH',
        message: '模型返回的岗位标识与当前目标岗位不一致，已自动拦截以防跨岗污染',
        status: 400,
      );
    }
    return res;
  }
}

final jobPromptsProvider = NotifierProvider<JobPromptsNotifier, JobPromptsState>(
  JobPromptsNotifier.new,
);

/// Enabled recruiting platforms projected from desktop health/job-prompts (respects disabledPlatforms).
final recruitingEnabledPlatformsProvider = Provider<List<String>>((ref) {
  return ref.watch(jobPromptsProvider.select((s) => s.enabledPlatforms));
});
