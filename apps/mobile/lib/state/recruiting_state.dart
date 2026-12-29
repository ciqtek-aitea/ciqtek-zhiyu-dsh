import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../auth/oneid_auth.dart';
import '../core/recruiting_api.dart';
import '../core/recruiting_cache_store.dart';
import '../core/recruiting_models.dart';
import '../core/resume_cache_manager.dart';
import '../state/providers.dart';

export '../core/recruiting_cache_store.dart' show recruitingBatchesCacheStoreProvider;

/// Embedded Zhiyu mobile workbench URL injected at build time via:
/// `--dart-define=ZHIYU_WEB_URL=https://your-zhiyu.example.com/m/`.
/// When empty, derives `https://<AUTH_BASE_URL.host>/m/` if `AUTH_BASE_URL` is configured;
/// otherwise renders a graceful unconfigured fallback (zero hardcoded internal domains).
const String kZhiyuWebUrl = String.fromEnvironment('ZHIYU_WEB_URL', defaultValue: '');

/// Resolves the effective Zhiyu mobile workbench URL from build-time defines.
String resolveZhiyuWebUrl({required String explicitUrl, required String authBaseUrl}) {
  final direct = explicitUrl.trim();
  if (direct.isNotEmpty) return direct;
  final auth = authBaseUrl.trim();
  if (auth.isEmpty) return '';
  final parsed = Uri.tryParse(auth);
  if (parsed == null || parsed.host.isEmpty) return '';
  final scheme = parsed.scheme.toLowerCase() == 'https' ? 'https' : 'https';
  final portPart = parsed.hasPort && parsed.port != 443 ? ':${parsed.port}' : '';
  return '$scheme://${parsed.host}$portPart/m/';
}

/// Configured Zhiyu mobile workbench URL (overridable in tests).
final zhiyuWebUrlProvider = Provider<String>((ref) {
  final authBase = ref.watch(oneIdAuthBaseUrlProvider);
  return resolveZhiyuWebUrl(explicitUrl: kZhiyuWebUrl, authBaseUrl: authBase);
});

/// Top-level segment inside the Recruiting tab (`校准台` | `知遇` | `AI 电话`).
enum RecruitingSegment { calibration, zhiyu, aiPhone }

/// Returns true when [uri] is a Zhiyu screening/batch detail URL (non-home list path)
/// that should activate auto-immersive reading mode (hiding the bottom 5-Tab navigation bar).
bool isZhiyuScreeningDetailUri(Uri? uri, Uri? configuredBase) {
  if (uri == null) return false;
  if (uri.scheme.trim().toLowerCase() != 'https') return false;
  final host = uri.host.trim().toLowerCase();
  if (host.isEmpty) return false;
  if (configuredBase != null) {
    final baseHost = configuredBase.host.trim().toLowerCase();
    if (baseHost.isNotEmpty && host != baseHost) return false;
  }

  final rawPath = uri.path.trim().toLowerCase();
  // Never treat OneID/auth handshake routes as screening detail pages.
  if (rawPath == '/auth' || rawPath.startsWith('/auth/')) return false;

  const detailQueryKeys = {
    'batch',
    'batchid',
    'batch_id',
    'candidate',
    'candidateid',
    'candidate_id',
    'resume',
    'resumeid',
    'resume_id',
  };
  for (final entry in uri.queryParameters.entries) {
    if (detailQueryKeys.contains(entry.key.toLowerCase()) && entry.value.trim().isNotEmpty) {
      return true;
    }
  }

  final normalizedPath = rawPath.replaceFirst(RegExp(r'/+$'), '');
  if (normalizedPath == '/screen' ||
      normalizedPath.startsWith('/screen/') ||
      normalizedPath == '/m/screen' ||
      normalizedPath.startsWith('/m/screen/') ||
      normalizedPath == '/batch' ||
      normalizedPath.startsWith('/batch/') ||
      normalizedPath == '/batches' ||
      normalizedPath.startsWith('/batches/') ||
      normalizedPath == '/m/batch' ||
      normalizedPath.startsWith('/m/batch/') ||
      normalizedPath == '/m/batches' ||
      normalizedPath.startsWith('/m/batches/') ||
      normalizedPath.startsWith('/candidate/') ||
      normalizedPath.startsWith('/m/candidate/') ||
      normalizedPath.startsWith('/review/') ||
      normalizedPath.startsWith('/m/review/')) {
    return true;
  }

  // Any sub-page under `/m/<subpath>` except home/list entry points.
  if (normalizedPath.startsWith('/m/')) {
    final sub = normalizedPath.substring('/m/'.length);
    if (sub.isNotEmpty && sub != 'index.html' && sub != 'home' && sub != 'list') {
      return true;
    }
  }

  final frag = uri.fragment.trim().toLowerCase();
  if (frag.contains('batch=') ||
      frag.contains('batch/') ||
      frag.contains('/screen') ||
      frag.startsWith('screen/') ||
      frag.contains('/candidate') ||
      frag.contains('/review')) {
    return true;
  }

  return false;
}

/// Immersive reading state for the embedded Zhiyu mobile workbench.
class ZhiyuImmersiveState {
  const ZhiyuImmersiveState({
    this.isScreeningDetail = false,
    this.bottomBarRevealedManually = false,
    this.focusFullscreen = false,
  });

  /// True when Zhiyu WebView is on a screening/batch detail URL (`?batch=`, `/screen`, `/batch`, etc.).
  final bool isScreeningDetail;

  /// True when the user explicitly tapped "Show bottom bar" while staying on the current detail URL.
  final bool bottomBarRevealedManually;

  /// True when the user tapped the explicit Focus Fullscreen button (collapses both top & bottom bars).
  final bool focusFullscreen;

  /// Whether the app's bottom 5-Tab navigation bar should be hidden (when on Recruiting → Zhiyu).
  bool get shouldHideBottomBar => focusFullscreen || (isScreeningDetail && !bottomBarRevealedManually);

  /// Whether auto-immersive mode is currently hiding the bottom bar (with the compact top bar visible).
  bool get isAutoImmersiveActive => !focusFullscreen && isScreeningDetail && !bottomBarRevealedManually;

  ZhiyuImmersiveState copyWith({
    bool? isScreeningDetail,
    bool? bottomBarRevealedManually,
    bool? focusFullscreen,
  }) =>
      ZhiyuImmersiveState(
        isScreeningDetail: isScreeningDetail ?? this.isScreeningDetail,
        bottomBarRevealedManually: bottomBarRevealedManually ?? this.bottomBarRevealedManually,
        focusFullscreen: focusFullscreen ?? this.focusFullscreen,
      );
}

class ZhiyuImmersiveNotifier extends Notifier<ZhiyuImmersiveState> {
  String? _lastDetailKey;

  @override
  ZhiyuImmersiveState build() => const ZhiyuImmersiveState();

  void syncFromUrl(Uri? uri, Uri? configuredBase) {
    final isDetail = isZhiyuScreeningDetailUri(uri, configuredBase);
    if (!isDetail) {
      _lastDetailKey = null;
      if (state.isScreeningDetail || state.bottomBarRevealedManually) {
        state = state.copyWith(isScreeningDetail: false, bottomBarRevealedManually: false);
      }
      return;
    }

    final detailKey = '${uri!.path}?${uri.query}#${uri.fragment}';
    if (!state.isScreeningDetail || _lastDetailKey != detailKey) {
      _lastDetailKey = detailKey;
      state = state.copyWith(isScreeningDetail: true, bottomBarRevealedManually: false);
    }
  }

  void revealBottomBar() {
    if (!state.bottomBarRevealedManually || state.focusFullscreen) {
      state = state.copyWith(bottomBarRevealedManually: true, focusFullscreen: false);
    }
  }

  void enterFocusFullscreen() {
    if (!state.focusFullscreen) {
      state = state.copyWith(focusFullscreen: true);
    }
  }

  void exitFocusFullscreen() {
    if (state.focusFullscreen) {
      state = state.copyWith(focusFullscreen: false);
    }
  }

  void exitFullscreenIfActive() {
    if (state.focusFullscreen) {
      state = state.copyWith(focusFullscreen: false);
    }
  }
}

final zhiyuImmersiveProvider =
    NotifierProvider<ZhiyuImmersiveNotifier, ZhiyuImmersiveState>(ZhiyuImmersiveNotifier.new);

class RecruitingSegmentNotifier extends Notifier<RecruitingSegment> {
  @override
  RecruitingSegment build() => RecruitingSegment.calibration;

  void select(RecruitingSegment seg) {
    state = seg;
    if (seg != RecruitingSegment.zhiyu) {
      ref.read(zhiyuImmersiveProvider.notifier).exitFullscreenIfActive();
    }
  }
}

final recruitingSegmentProvider =
    NotifierProvider<RecruitingSegmentNotifier, RecruitingSegment>(RecruitingSegmentNotifier.new);

/// Deep-link target batch ID to open in the embedded Zhiyu mobile workbench (`?batch=<batchId>`).
class ZhiyuTargetBatchNotifier extends Notifier<String?> {
  @override
  String? build() => null;

  void openBatch(String batchId) {
    final trimmed = batchId.trim();
    if (trimmed.isEmpty) return;
    state = trimmed;
    ref.read(recruitingSegmentProvider.notifier).select(RecruitingSegment.zhiyu);
  }

  void clear() => state = null;
}

final zhiyuTargetBatchProvider =
    NotifierProvider<ZhiyuTargetBatchNotifier, String?>(ZhiyuTargetBatchNotifier.new);

/// Builds the [RecruitingApi] bound to the currently connected computer link.
/// Null when offline/connecting (note: the Zhiyu segment does NOT depend on this provider!).
final recruitingApiProvider = Provider<RecruitingApi?>((ref) {
  final link = ref.watch(currentLinkProvider);
  if (link == null) return null;
  final cacheManager = ref.watch(resumeCacheManagerProvider);
  final batchesCacheStore = ref.watch(recruitingBatchesCacheStoreProvider);
  final oneId = ref.read(oneIdAuthProvider.notifier);
  return RecruitingApi(
    api: link.api,
    cacheManager: cacheManager,
    readOneIdAccessToken: oneId.readAccessToken,
    refreshOneIdSession: oneId.refreshIfNeeded,
    refreshOneIdSessionWithOutcome: oneId.refreshSession,
    onOneIdSessionExpired: () => oneId.handleSessionRevoked(message: '国仪 OneID 会话已过期，请重新登录'),
    onDeviceUnauthorized: () async {
      await cacheManager.purgeAll();
      await batchesCacheStore.clear();
    },
  );
});

/// Quick filter chips for Screen 1.
enum RecruitingQuickFilter {
  all,
  uncalibrated,
  onlyOriginal,
  agreed,
  rejected,
  zhiyuInterview,
  zhiyuReject,
}

/// Compact account chip option for Screen 1's 30px single-row account filter rail.
class MobileAccountFilterSlot {
  const MobileAccountFilterSlot({
    required this.platform,
    required this.accountId,
    required this.scopeKey,
    required this.displayName,
    required this.fullLabel,
    required this.isDefault,
    required this.isLoggedOut,
    required this.count,
  });

  final String platform;
  final String accountId;

  /// `platform:accountId` scope key stored in [RecruitingFilter.accountScope].
  final String scopeKey;
  final String displayName;
  final String fullLabel;
  final bool isDefault;
  final bool isLoggedOut;
  final int count;
}

class RecruitingFilter {
  const RecruitingFilter({
    this.q = '',
    this.jobTitle = '',
    this.platform = '',
    this.accountScope = '',
    this.sourceChannel = '',
    this.quick = RecruitingQuickFilter.all,
  });

  final String q;
  final String jobTitle;
  final String platform;

  /// Empty for all accounts, or `platform:accountId` (e.g. `boss:slot2`) or bare `accountId`.
  final String accountScope;
  final String sourceChannel;
  final RecruitingQuickFilter quick;

  bool get hasActiveFilters =>
      q.trim().isNotEmpty ||
      jobTitle.isNotEmpty ||
      platform.isNotEmpty ||
      accountScope.isNotEmpty ||
      sourceChannel.isNotEmpty ||
      quick != RecruitingQuickFilter.all;

  RecruitingFilter copyWith({
    String? q,
    String? jobTitle,
    String? platform,
    String? accountScope,
    String? sourceChannel,
    RecruitingQuickFilter? quick,
  }) =>
      RecruitingFilter(
        q: q ?? this.q,
        jobTitle: jobTitle ?? this.jobTitle,
        platform: platform ?? this.platform,
        accountScope: accountScope ?? this.accountScope,
        sourceChannel: sourceChannel ?? this.sourceChannel,
        quick: quick ?? this.quick,
      );

  bool matchesAccountScope(RecruitingCandidateCard c) {
    final scope = accountScope.trim();
    if (scope.isEmpty) return true;
    if (scope.contains(':')) {
      final parts = scope.split(':');
      final plat = parts.first.trim().toLowerCase();
      final acc = normalizeRecruitingAccountId(parts.sublist(1).join(':'));
      return c.platform.toLowerCase() == plat && c.normalizedAccountId == acc;
    }
    return c.normalizedAccountId == normalizeRecruitingAccountId(scope);
  }

  bool matches(RecruitingCandidateCard c, {bool ignoreAccountScope = false}) {
    if (jobTitle.isNotEmpty && (c.jobTitle ?? '') != jobTitle) return false;
    if (platform.isNotEmpty && c.platform.toLowerCase() != platform.toLowerCase()) return false;
    if (!ignoreAccountScope && !matchesAccountScope(c)) return false;
    if (sourceChannel.isNotEmpty && (c.sourcingChannel ?? '').toLowerCase() != sourceChannel.toLowerCase()) {
      return false;
    }
    switch (quick) {
      case RecruitingQuickFilter.all:
        break;
      case RecruitingQuickFilter.uncalibrated:
        if (c.humanJudgment != HumanJudgmentCategory.unreviewed) return false;
      case RecruitingQuickFilter.onlyOriginal:
        if (!c.attachment.hasVerifiedOriginal) return false;
      case RecruitingQuickFilter.agreed:
        if (c.humanJudgment != HumanJudgmentCategory.suitable) return false;
      case RecruitingQuickFilter.rejected:
        if (c.humanJudgment != HumanJudgmentCategory.unsuitable) return false;
      case RecruitingQuickFilter.zhiyuInterview:
        if (c.zhiyuScreening?.aggregatedStatus != 'interview') return false;
      case RecruitingQuickFilter.zhiyuReject:
        if (c.zhiyuScreening?.aggregatedStatus != 'reject') return false;
    }
    final needle = q.trim().toLowerCase();
    if (needle.isNotEmpty) {
      final hay = [
        c.name,
        c.company ?? '',
        c.currentTitle ?? '',
        c.jobTitle ?? '',
        c.summary,
        c.education ?? '',
        c.city ?? '',
        c.accountLabel ?? '',
        c.accountName ?? '',
        c.accountDisplayName ?? '',
      ].join(' ').toLowerCase();
      if (!hay.contains(needle)) return false;
    }
    return true;
  }
}

/// Per-`(uid, action)` calibration reason draft kept while switching or retrying.
class ReasonDraft {
  const ReasonDraft({this.chips = const {}, this.customText = ''});

  final Set<String> chips;
  final String customText;
}

class RecruitingBatchesState {
  const RecruitingBatchesState({
    this.computerId = '',
    this.batches = const [],
    this.jobs = const [],
    this.recommendedJobOptions = const [],
    this.configuredAccounts = const {},
    this.observedAccounts = const {},
    this.accountSlotCounts = const {},
    this.unreviewedCount = 0,
    this.totalBatches = 0,
    this.hasMore = false,
    this.loadingMore = false,
    this.serverPaginated = false,
    this.loading = false,
    this.loadedOnce = false,
    this.isShowingCachedSnapshot = false,
    this.refreshingInBackground = false,
    this.error,
    this.filter = const RecruitingFilter(),
    this.collapsedBatchIds = const {},
    this.reasonDrafts = const {},
    this.lastSyncedAt,
    this.zhiyuLastSyncAt,
    this.zhiyuSyncing = false,
    this.zhiyuDegradedCode,
    this.zhiyuDegradedMessage,
  });

  final String computerId;
  final List<RecruitingBatch> batches;
  final List<String> jobs;
  final List<RecommendedJobOption> recommendedJobOptions;
  final Map<String, List<ConfiguredAccountProjection>> configuredAccounts;
  final Map<String, Set<String>> observedAccounts;
  final Map<String, int> accountSlotCounts;
  final int unreviewedCount;
  final int totalBatches;
  final bool hasMore;
  final bool loadingMore;
  final bool serverPaginated;
  final bool loading;
  final bool loadedOnce;
  final bool isShowingCachedSnapshot;
  final bool refreshingInBackground;
  final RecruitingApiException? error;
  final RecruitingFilter filter;
  final Set<String> collapsedBatchIds;
  final Map<String, ReasonDraft> reasonDrafts;
  final String? lastSyncedAt;
  final String? zhiyuLastSyncAt;
  final bool zhiyuSyncing;
  final String? zhiyuDegradedCode;
  final String? zhiyuDegradedMessage;

  static Map<String, Set<String>> computeObservedAccounts(
    List<RecruitingBatch> batches, [
    Map<String, Set<String>> serverObserved = const {},
  ]) {
    final map = <String, Set<String>>{
      for (final e in serverObserved.entries) e.key: {...e.value},
    };
    for (final b in batches) {
      final bPlat = b.platform.trim().toLowerCase();
      if (bPlat.isNotEmpty) {
        (map[bPlat] ??= <String>{}).add(b.normalizedAccountId);
      }
      for (final c in b.candidates) {
        final cPlat = c.platform.trim().toLowerCase();
        if (cPlat.isNotEmpty) {
          (map[cPlat] ??= <String>{}).add(c.normalizedAccountId);
        }
      }
    }
    return map;
  }

  /// O(1) when precomputed in [observedAccounts] (eliminates O(B*N) scans inside `ListView.builder`).
  Map<String, Set<String>> get observedAccountIdsByPlatform {
    if (observedAccounts.isNotEmpty || batches.isEmpty) return observedAccounts;
    return computeObservedAccounts(batches);
  }

  bool isPlatformMultiAccount(String platform) {
    final plat = platform.trim().toLowerCase();
    return isMultiAccountPlatformMobile(plat, configuredAccounts, observedAccountIdsByPlatform[plat] ?? const []);
  }

  bool get hasAnyMultiAccount {
    final observed = observedAccountIdsByPlatform;
    for (final plat in {...kRecruitingPlatforms, ...configuredAccounts.keys, ...observed.keys}) {
      if (isMultiAccountPlatformMobile(plat, configuredAccounts, observed[plat] ?? const [])) {
        return true;
      }
    }
    return false;
  }

  /// Config-driven account chip slots for Screen 1's 30px single-row account rail.
  /// Returns empty list (0px hidden) in single-account mode and against legacy desktop hosts.
  List<MobileAccountFilterSlot> accountFilterSlots({bool zh = true}) {
    final observed = observedAccountIdsByPlatform;
    final selectedPlatform = filter.platform.trim().toLowerCase();
    final targetPlatforms = <String>[];
    if (selectedPlatform.isNotEmpty) {
      if (isMultiAccountPlatformMobile(selectedPlatform, configuredAccounts, observed[selectedPlatform] ?? const [])) {
        targetPlatforms.add(selectedPlatform);
      }
    } else {
      final ordered = <String>[
        for (final p in kRecruitingPlatforms) p,
        for (final p in configuredAccounts.keys)
          if (!kRecruitingPlatforms.contains(p)) p,
        for (final p in observed.keys)
          if (!kRecruitingPlatforms.contains(p) && !configuredAccounts.containsKey(p)) p,
      ];
      for (final p in ordered) {
        if (isMultiAccountPlatformMobile(p, configuredAccounts, observed[p] ?? const [])) {
          targetPlatforms.add(p);
        }
      }
    }
    if (targetPlatforms.isEmpty) return const [];

    // Count unique matching candidates (ignoring accountScope) per `(platform, accountId)`.
    final countsBySlot = <String, Set<String>>{};
    final sampleBySlot = <String, RecruitingCandidateCard>{};
    for (final b in batches) {
      for (final c in b.candidates) {
        final slotKey = '${c.platform.toLowerCase()}:${c.normalizedAccountId}';
        sampleBySlot.putIfAbsent(slotKey, () => c);
        if (filter.matches(c, ignoreAccountScope: true)) {
          (countsBySlot[slotKey] ??= <String>{}).add(c.accountKey);
        }
      }
    }

    final useServerSlotCounts = serverPaginated && accountSlotCounts.isNotEmpty;
    final result = <MobileAccountFilterSlot>[];
    for (final plat in targetPlatforms) {
      final seenAccIds = <String>{};
      final configured = configuredAccounts[plat] ?? const [];
      for (final slot in configured) {
        if (!seenAccIds.add(slot.accountId)) continue;
        final scopeKey = '$plat:${slot.accountId}';
        final display = slot.effectiveDisplayName(zh: zh);
        result.add(
          MobileAccountFilterSlot(
            platform: plat,
            accountId: slot.accountId,
            scopeKey: scopeKey,
            displayName: display,
            fullLabel: formatPlatformAccountCompact(plat, display, zh: zh),
            isDefault: slot.isDefault,
            isLoggedOut: slot.isLoggedOut,
            count: useServerSlotCounts ? (accountSlotCounts[scopeKey] ?? 0) : (countsBySlot[scopeKey]?.length ?? 0),
          ),
        );
      }
      for (final accId in observed[plat] ?? const <String>{}) {
        if (!seenAccIds.add(accId)) continue;
        final scopeKey = '$plat:$accId';
        final sample = sampleBySlot[scopeKey];
        final display = resolveEffectiveRecruitingAccountDisplayName(
          platform: plat,
          accountId: accId,
          accountName: sample?.accountName,
          accountLabel: sample?.accountLabel,
          accountDisplayName: sample?.accountDisplayName,
          configuredAccounts: configuredAccounts,
          zh: zh,
        );
        result.add(
          MobileAccountFilterSlot(
            platform: plat,
            accountId: accId,
            scopeKey: scopeKey,
            displayName: display,
            fullLabel: formatPlatformAccountCompact(plat, display, zh: zh),
            isDefault: accId == kDefaultRecruitingAccountId,
            isLoggedOut: false,
            count: useServerSlotCounts ? (accountSlotCounts[scopeKey] ?? 0) : (countsBySlot[scopeKey]?.length ?? 0),
          ),
        );
      }
    }
    return result;
  }

  /// Flattened filtered candidates in batch display order (used for prev/next navigation in detail page).
  List<RecruitingCandidateCard> get filteredCandidates {
    final result = <RecruitingCandidateCard>[];
    for (final b in batches) {
      for (final c in b.candidates) {
        if (filter.matches(c)) result.add(c);
      }
    }
    return result;
  }

  RecruitingCandidateCard? findCandidate(String uid, {String? platform, String? accountId}) {
    final hasScope = (platform != null && platform.trim().isNotEmpty) ||
        (accountId != null && accountId.trim().isNotEmpty);
    if (hasScope) {
      final normPlat = (platform ?? '').trim().toLowerCase();
      final normAcc = accountId != null && accountId.trim().isNotEmpty
          ? normalizeRecruitingAccountId(accountId)
          : null;
      for (final b in batches) {
        for (final c in b.candidates) {
          if (c.uid != uid) continue;
          if (normPlat.isNotEmpty && c.platform.toLowerCase() != normPlat) continue;
          if (normAcc != null && c.normalizedAccountId != normAcc) continue;
          return c;
        }
      }
    }
    for (final b in batches) {
      for (final c in b.candidates) {
        if (c.uid == uid) return c;
      }
    }
    return null;
  }

  RecruitingCandidateCard? findCandidateByKey(String accountKey) {
    for (final b in batches) {
      for (final c in b.candidates) {
        if (c.accountKey == accountKey) return c;
      }
    }
    return null;
  }

  RecruitingBatchesState copyWith({
    String? computerId,
    List<RecruitingBatch>? batches,
    List<String>? jobs,
    List<RecommendedJobOption>? recommendedJobOptions,
    Map<String, List<ConfiguredAccountProjection>>? configuredAccounts,
    Map<String, Set<String>>? observedAccounts,
    Map<String, int>? accountSlotCounts,
    int? unreviewedCount,
    int? totalBatches,
    bool? hasMore,
    bool? loadingMore,
    bool? serverPaginated,
    bool? loading,
    bool? loadedOnce,
    bool? isShowingCachedSnapshot,
    bool? refreshingInBackground,
    RecruitingApiException? error,
    bool clearError = false,
    RecruitingFilter? filter,
    Set<String>? collapsedBatchIds,
    Map<String, ReasonDraft>? reasonDrafts,
    String? lastSyncedAt,
    String? zhiyuLastSyncAt,
    bool? zhiyuSyncing,
    String? zhiyuDegradedCode,
    String? zhiyuDegradedMessage,
    bool clearZhiyuDegraded = false,
  }) =>
      RecruitingBatchesState(
        computerId: computerId ?? this.computerId,
        batches: batches ?? this.batches,
        jobs: jobs ?? this.jobs,
        recommendedJobOptions: recommendedJobOptions ?? this.recommendedJobOptions,
        configuredAccounts: configuredAccounts ?? this.configuredAccounts,
        observedAccounts: observedAccounts ?? this.observedAccounts,
        accountSlotCounts: accountSlotCounts ?? this.accountSlotCounts,
        unreviewedCount: unreviewedCount ?? this.unreviewedCount,
        totalBatches: totalBatches ?? this.totalBatches,
        hasMore: hasMore ?? this.hasMore,
        loadingMore: loadingMore ?? this.loadingMore,
        serverPaginated: serverPaginated ?? this.serverPaginated,
        loading: loading ?? this.loading,
        loadedOnce: loadedOnce ?? this.loadedOnce,
        isShowingCachedSnapshot: isShowingCachedSnapshot ?? this.isShowingCachedSnapshot,
        refreshingInBackground: refreshingInBackground ?? this.refreshingInBackground,
        error: clearError ? null : (error ?? this.error),
        filter: filter ?? this.filter,
        collapsedBatchIds: collapsedBatchIds ?? this.collapsedBatchIds,
        reasonDrafts: reasonDrafts ?? this.reasonDrafts,
        lastSyncedAt: lastSyncedAt ?? this.lastSyncedAt,
        zhiyuLastSyncAt: zhiyuLastSyncAt ?? this.zhiyuLastSyncAt,
        zhiyuSyncing: zhiyuSyncing ?? this.zhiyuSyncing,
        zhiyuDegradedCode: clearZhiyuDegraded ? null : (zhiyuDegradedCode ?? this.zhiyuDegradedCode),
        zhiyuDegradedMessage: clearZhiyuDegraded ? null : (zhiyuDegradedMessage ?? this.zhiyuDegradedMessage),
      );
}

class RecruitingBatchesNotifier extends Notifier<RecruitingBatchesState> {
  static const int kPageSize = 30;
  static const Duration kSearchDebounceDuration = Duration(milliseconds: 250);

  int _generation = 0;
  Timer? _searchDebounce;

  /// In-memory last snapshot scoped strictly to `(computerId, oneIdSub, sessionEpoch)`.
  /// Immediately cleared on computer switch, logout, or OneID sessionEpoch change (zero cross-account leak).
  String _cachedComputerId = '';
  String _cachedActorSub = '';
  int _cachedAuthEpoch = -1;
  List<RecruitingBatch> _cachedBatches = const [];
  List<String> _cachedJobs = const [];
  List<RecommendedJobOption> _cachedRecommendedJobOptions = const [];
  Map<String, List<ConfiguredAccountProjection>> _cachedConfiguredAccounts = const {};
  Map<String, Set<String>> _cachedObservedAccounts = const {};
  Map<String, int> _cachedAccountSlotCounts = const {};
  int _cachedUnreviewedCount = 0;
  int _cachedTotalBatches = 0;
  bool _cachedHasMore = false;
  bool _cachedServerPaginated = false;
  String? _cachedSyncedAt;
  String? _cachedZhiyuLastSyncAt;

  void _clearCachedSnapshot({bool clearDisk = false}) {
    _cachedBatches = const [];
    _cachedJobs = const [];
    _cachedRecommendedJobOptions = const [];
    _cachedConfiguredAccounts = const {};
    _cachedObservedAccounts = const {};
    _cachedAccountSlotCounts = const {};
    _cachedUnreviewedCount = 0;
    _cachedTotalBatches = 0;
    _cachedHasMore = false;
    _cachedServerPaginated = false;
    _cachedSyncedAt = null;
    _cachedZhiyuLastSyncAt = null;
    if (clearDisk) {
      unawaited(ref.read(recruitingBatchesCacheStoreProvider).clear());
    }
  }

  @override
  RecruitingBatchesState build() {
    ref.onDispose(() {
      _searchDebounce?.cancel();
      _searchDebounce = null;
    });
    final activeComputerId = ref.watch(computersProvider.select((c) => c.value?.activeId ?? ''));
    final authBinding = ref.watch(
      oneIdAuthProvider.select((s) => (s.isGateOpen, s.user?.sub ?? '', s.sessionEpoch)),
    );
    final api = ref.watch(recruitingApiProvider);
    final cacheStore = ref.watch(recruitingBatchesCacheStoreProvider);
    _generation++;
    final gen = _generation;
    _searchDebounce?.cancel();
    _searchDebounce = null;

    // Switching active computer or changing OneID account/sessionEpoch immediately purges memory & disk cache.
    // Note: transitioning from initial unloaded `activeComputerId == ''` to the first resolved computer on
    // cold start (with the same OneID identity & sessionEpoch) MUST NOT wipe disk cache before SWR hydration.
    final scopeChanged = activeComputerId != _cachedComputerId ||
        authBinding.$2 != _cachedActorSub ||
        authBinding.$3 != _cachedAuthEpoch;
    final switchedRealComputer = _cachedComputerId.isNotEmpty && activeComputerId != _cachedComputerId;
    final switchedAuthIdentity = (_cachedActorSub.isNotEmpty && authBinding.$2 != _cachedActorSub) ||
        (_cachedAuthEpoch >= 0 && authBinding.$3 != _cachedAuthEpoch);
    if (scopeChanged) {
      _cachedComputerId = activeComputerId;
      _cachedActorSub = authBinding.$2;
      _cachedAuthEpoch = authBinding.$3;
      _clearCachedSnapshot(clearDisk: switchedRealComputer || switchedAuthIdentity);
    }

    if (!authBinding.$1) {
      _clearCachedSnapshot(clearDisk: true);
      return RecruitingBatchesState(computerId: activeComputerId);
    }

    if (api == null) {
      if (_cachedSyncedAt == null && activeComputerId.isNotEmpty) {
        scheduleMicrotask(
          () => _hydrateDiskCache(
            cacheStore: cacheStore,
            computerId: activeComputerId,
            actorSub: authBinding.$2,
            authEpoch: authBinding.$3,
            gen: gen,
            isOnline: false,
          ),
        );
      }
      // Paired computer is offline/connecting: preserve same-computer same-epoch snapshot for read-only view.
      return RecruitingBatchesState(
        computerId: activeComputerId,
        batches: _cachedBatches,
        jobs: _cachedJobs,
        recommendedJobOptions: _cachedRecommendedJobOptions,
        configuredAccounts: _cachedConfiguredAccounts,
        observedAccounts: _cachedObservedAccounts,
        accountSlotCounts: _cachedAccountSlotCounts,
        unreviewedCount: _cachedUnreviewedCount,
        totalBatches: _cachedTotalBatches,
        hasMore: _cachedHasMore,
        serverPaginated: _cachedServerPaginated,
        lastSyncedAt: _cachedSyncedAt,
        zhiyuLastSyncAt: _cachedZhiyuLastSyncAt,
        loadedOnce: _cachedSyncedAt != null,
      );
    }

    final hasRamSnapshot = _cachedSyncedAt != null;
    if (!hasRamSnapshot && activeComputerId.isNotEmpty) {
      scheduleMicrotask(
        () => _hydrateDiskCache(
          cacheStore: cacheStore,
          computerId: activeComputerId,
          actorSub: authBinding.$2,
          authEpoch: authBinding.$3,
          gen: gen,
          isOnline: true,
        ),
      );
    }
    scheduleMicrotask(
      () => _load(
        api,
        activeComputerId,
        authBinding.$2,
        authBinding.$3,
        gen,
        filter: const RecruitingFilter(),
        offset: 0,
      ),
    );
    return RecruitingBatchesState(
      computerId: activeComputerId,
      batches: _cachedBatches,
      jobs: _cachedJobs,
      recommendedJobOptions: _cachedRecommendedJobOptions,
      configuredAccounts: _cachedConfiguredAccounts,
      observedAccounts: _cachedObservedAccounts,
      accountSlotCounts: _cachedAccountSlotCounts,
      unreviewedCount: _cachedUnreviewedCount,
      totalBatches: _cachedTotalBatches,
      hasMore: _cachedHasMore,
      serverPaginated: _cachedServerPaginated,
      lastSyncedAt: _cachedSyncedAt,
      zhiyuLastSyncAt: _cachedZhiyuLastSyncAt,
      loading: !hasRamSnapshot,
      loadedOnce: hasRamSnapshot,
      isShowingCachedSnapshot: hasRamSnapshot,
      refreshingInBackground: hasRamSnapshot,
    );
  }

  Future<void> _hydrateDiskCache({
    required RecruitingBatchesCacheStore cacheStore,
    required String computerId,
    required String actorSub,
    required int authEpoch,
    required int gen,
    required bool isOnline,
  }) async {
    final snap = await cacheStore.read(
      computerId: computerId,
      actorSub: actorSub,
      authEpoch: authEpoch,
    );
    if (snap == null || !ref.mounted || gen != _generation) return;
    // Do not overwrite fresher network data if it already landed.
    if (state.loadedOnce && !state.isShowingCachedSnapshot) return;
    final res = snap.response;
    final observed = RecruitingBatchesState.computeObservedAccounts(
      res.batches,
      res.observedAccountIdsByPlatform,
    );
    final serverPag = res.pagination != null;
    final hasMore = res.pagination?.hasMore ?? false;
    final totalBatches = res.pagination?.totalBatches ?? res.batches.length;
    _cachedBatches = res.batches;
    _cachedJobs = res.jobs;
    _cachedRecommendedJobOptions = res.recommendedJobOptions;
    _cachedConfiguredAccounts = res.configuredAccounts;
    _cachedObservedAccounts = observed;
    _cachedAccountSlotCounts = res.accountSlotCounts;
    _cachedUnreviewedCount = res.unreviewedCount;
    _cachedTotalBatches = totalBatches;
    _cachedHasMore = hasMore;
    _cachedServerPaginated = serverPag;
    _cachedSyncedAt = snap.savedAt;
    _cachedZhiyuLastSyncAt = res.zhiyuLastSyncAt ?? _cachedZhiyuLastSyncAt;
    state = state.copyWith(
      computerId: computerId,
      batches: res.batches,
      jobs: res.jobs,
      recommendedJobOptions: res.recommendedJobOptions,
      configuredAccounts: res.configuredAccounts,
      observedAccounts: observed,
      accountSlotCounts: res.accountSlotCounts,
      unreviewedCount: res.unreviewedCount,
      totalBatches: totalBatches,
      hasMore: hasMore,
      serverPaginated: serverPag,
      lastSyncedAt: snap.savedAt,
      zhiyuLastSyncAt: res.zhiyuLastSyncAt ?? state.zhiyuLastSyncAt,
      loading: false,
      loadedOnce: true,
      isShowingCachedSnapshot: isOnline,
      refreshingInBackground: isOnline,
    );
  }

  ({
    String? platform,
    String? accountId,
    String? jobTitle,
    String? sourceChannel,
    bool? hasOriginal,
    String? humanFilter,
    String? zhiyuStatus,
    String? q,
  }) _buildServerFilterParams(RecruitingFilter filter) {
    String? platform = filter.platform.trim().isNotEmpty ? filter.platform.trim() : null;
    String? accountId;
    final scope = filter.accountScope.trim();
    if (scope.isNotEmpty) {
      if (scope.contains(':')) {
        final parts = scope.split(':');
        platform ??= parts.first.trim().toLowerCase();
        accountId = parts.sublist(1).join(':').trim();
      } else {
        accountId = scope;
      }
    }
    String? humanFilter;
    bool? hasOriginal;
    String? zhiyuStatus;
    switch (filter.quick) {
      case RecruitingQuickFilter.all:
        break;
      case RecruitingQuickFilter.uncalibrated:
        humanFilter = 'unreviewed';
      case RecruitingQuickFilter.onlyOriginal:
        hasOriginal = true;
      case RecruitingQuickFilter.agreed:
        humanFilter = 'suitable';
      case RecruitingQuickFilter.rejected:
        humanFilter = 'unsuitable';
      case RecruitingQuickFilter.zhiyuInterview:
        zhiyuStatus = 'interview';
      case RecruitingQuickFilter.zhiyuReject:
        zhiyuStatus = 'reject';
    }
    return (
      platform: platform,
      accountId: accountId,
      jobTitle: filter.jobTitle.trim().isNotEmpty ? filter.jobTitle.trim() : null,
      sourceChannel: filter.sourceChannel.trim().isNotEmpty ? filter.sourceChannel.trim() : null,
      hasOriginal: hasOriginal,
      humanFilter: humanFilter,
      zhiyuStatus: zhiyuStatus,
      q: filter.q.trim().isNotEmpty ? filter.q.trim() : null,
    );
  }

  Future<void> _load(
    RecruitingApi api,
    String computerId,
    String actorSub,
    int authEpoch,
    int gen, {
    required RecruitingFilter filter,
    int offset = 0,
    bool append = false,
  }) async {
    if (!ref.mounted || gen != _generation) return;
    try {
      final fp = _buildServerFilterParams(filter);
      final res = await api.listBatches(
        platform: fp.platform,
        accountId: fp.accountId,
        jobTitle: fp.jobTitle,
        sourceChannel: fp.sourceChannel,
        hasOriginal: fp.hasOriginal,
        humanFilter: fp.humanFilter,
        zhiyuStatus: fp.zhiyuStatus,
        q: fp.q,
        limit: kPageSize,
        offset: offset,
      );
      if (!ref.mounted || gen != _generation) return;
      final nowIso = DateTime.now().toIso8601String();
      final mergedBatches = append
          ? [
              ...state.batches,
              for (final b in res.batches)
                if (!state.batches.any((existing) => existing.batchId == b.batchId)) b,
            ]
          : res.batches;
      final serverPag = res.pagination != null;
      final hasMore = res.pagination?.hasMore ?? false;
      final totalBatches = res.pagination?.totalBatches ?? mergedBatches.length;
      final observed = RecruitingBatchesState.computeObservedAccounts(
        mergedBatches,
        res.observedAccountIdsByPlatform.isNotEmpty
            ? res.observedAccountIdsByPlatform
            : state.observedAccounts,
      );
      if (!append && !filter.hasActiveFilters) {
        _cachedBatches = mergedBatches;
        _cachedJobs = res.jobs;
        _cachedRecommendedJobOptions = res.recommendedJobOptions;
        _cachedConfiguredAccounts = res.configuredAccounts;
        _cachedObservedAccounts = observed;
        _cachedAccountSlotCounts = res.accountSlotCounts;
        _cachedUnreviewedCount = res.unreviewedCount;
        _cachedTotalBatches = totalBatches;
        _cachedHasMore = hasMore;
        _cachedServerPaginated = serverPag;
        _cachedSyncedAt = nowIso;
        _cachedZhiyuLastSyncAt = res.zhiyuLastSyncAt ?? _cachedZhiyuLastSyncAt;
        unawaited(
          ref.read(recruitingBatchesCacheStoreProvider).write(
                computerId: computerId,
                actorSub: actorSub,
                authEpoch: authEpoch,
                response: res,
                savedAt: nowIso,
              ),
        );
      }
      state = state.copyWith(
        computerId: computerId,
        batches: mergedBatches,
        jobs: res.jobs,
        recommendedJobOptions: res.recommendedJobOptions,
        configuredAccounts: res.configuredAccounts,
        observedAccounts: observed,
        accountSlotCounts: res.accountSlotCounts,
        unreviewedCount: res.unreviewedCount,
        totalBatches: totalBatches,
        hasMore: hasMore,
        loadingMore: false,
        serverPaginated: serverPag,
        lastSyncedAt: nowIso,
        zhiyuLastSyncAt: res.zhiyuLastSyncAt,
        zhiyuDegradedCode: res.zhiyuDegradedCode,
        zhiyuDegradedMessage: res.zhiyuDegradedMessage,
        clearZhiyuDegraded: res.zhiyuDegradedCode == null,
        loading: false,
        loadedOnce: true,
        isShowingCachedSnapshot: false,
        refreshingInBackground: false,
        clearError: true,
      );
    } on RecruitingApiException catch (e) {
      if (!ref.mounted || gen != _generation) return;
      if (e.kind == RecruitingErrorKind.oneIdSessionRequired ||
          e.kind == RecruitingErrorKind.deviceUnauthorized ||
          e.kind == RecruitingErrorKind.forbidden) {
        _clearCachedSnapshot(clearDisk: true);
        state = RecruitingBatchesState(
          computerId: computerId,
          loading: false,
          loadedOnce: true,
          error: e,
        );
        return;
      }
      state = state.copyWith(
        computerId: computerId,
        loading: false,
        loadingMore: false,
        loadedOnce: true,
        refreshingInBackground: false,
        error: append ? null : e,
      );
    } catch (e) {
      if (!ref.mounted || gen != _generation) return;
      state = state.copyWith(
        computerId: computerId,
        loading: false,
        loadingMore: false,
        loadedOnce: true,
        refreshingInBackground: false,
        error: append ? null : RecruitingApiException(kind: RecruitingErrorKind.other, message: '$e'),
      );
    }
  }

  Future<ZhiyuSyncResultsResponse?> syncZhiyuResults({
    bool force = true,
    String? jobTitle,
    List<String>? batchIds,
  }) async {
    final api = ref.read(recruitingApiProvider);
    if (api == null) return null;
    final computerId = ref.read(computersProvider).value?.activeId ?? '';
    state = state.copyWith(zhiyuSyncing: true);
    try {
      final res = await api.syncZhiyuResults(
        force: force,
        jobTitle: jobTitle,
        batchIds: batchIds,
      );
      if (!ref.mounted) return res;
      if (res.unsupported) {
        state = state.copyWith(zhiyuSyncing: false);
        return res;
      }
      state = state.copyWith(
        zhiyuSyncing: false,
        zhiyuLastSyncAt: res.lastSyncAt ?? state.zhiyuLastSyncAt,
        zhiyuDegradedCode: res.degraded ? res.degradedCode : null,
        zhiyuDegradedMessage: res.degraded ? res.degradedMessage : null,
        clearZhiyuDegraded: !res.degraded,
      );
      if (!res.degraded) {
        _generation++;
        final auth = ref.read(oneIdAuthProvider);
        await _load(
          api,
          computerId,
          auth.user?.sub ?? '',
          auth.sessionEpoch,
          _generation,
          filter: state.filter,
          offset: 0,
        );
      }
      return res;
    } on RecruitingApiException catch (e) {
      if (!ref.mounted) return null;
      state = state.copyWith(
        zhiyuSyncing: false,
        zhiyuDegradedCode: e.code.isEmpty ? 'ZHIYU_NETWORK_ERROR' : e.code,
        zhiyuDegradedMessage: e.message,
      );
      return null;
    } catch (_) {
      if (!ref.mounted) return null;
      state = state.copyWith(zhiyuSyncing: false);
      return null;
    }
  }

  Future<void> refresh() async {
    final api = ref.read(recruitingApiProvider);
    if (api == null) return;
    final computerId = ref.read(computersProvider).value?.activeId ?? '';
    final auth = ref.read(oneIdAuthProvider);
    _searchDebounce?.cancel();
    _generation++;
    final gen = _generation;
    state = state.copyWith(
      loading: !state.loadedOnce,
      refreshingInBackground: state.loadedOnce,
      clearError: true,
    );
    await _load(
      api,
      computerId,
      auth.user?.sub ?? '',
      auth.sessionEpoch,
      gen,
      filter: state.filter,
      offset: 0,
    );
  }

  Future<void> loadMore() async {
    if (!state.hasMore || state.loadingMore || state.loading) return;
    final api = ref.read(recruitingApiProvider);
    if (api == null) return;
    final computerId = ref.read(computersProvider).value?.activeId ?? '';
    final auth = ref.read(oneIdAuthProvider);
    final gen = _generation;
    state = state.copyWith(loadingMore: true);
    await _load(
      api,
      computerId,
      auth.user?.sub ?? '',
      auth.sessionEpoch,
      gen,
      filter: state.filter,
      offset: state.batches.length,
      append: true,
    );
  }

  void _triggerServerFilterFetch(RecruitingFilter next, {bool debounce = false}) {
    if (!state.serverPaginated) return;
    final api = ref.read(recruitingApiProvider);
    if (api == null) return;
    _searchDebounce?.cancel();
    void run() {
      if (!ref.mounted) return;
      final activeApi = ref.read(recruitingApiProvider);
      if (activeApi == null) return;
      final computerId = ref.read(computersProvider).value?.activeId ?? '';
      final auth = ref.read(oneIdAuthProvider);
      _generation++;
      final gen = _generation;
      state = state.copyWith(refreshingInBackground: true, clearError: true);
      unawaited(
        _load(
          activeApi,
          computerId,
          auth.user?.sub ?? '',
          auth.sessionEpoch,
          gen,
          filter: next,
          offset: 0,
        ),
      );
    }

    if (debounce) {
      _searchDebounce = Timer(kSearchDebounceDuration, run);
    } else {
      run();
    }
  }

  void updateFilter(RecruitingFilter next) {
    final prev = state.filter;
    state = state.copyWith(filter: next);
    if (!state.serverPaginated) return;
    final onlyQueryChanged = next.q != prev.q &&
        next.jobTitle == prev.jobTitle &&
        next.platform == prev.platform &&
        next.accountScope == prev.accountScope &&
        next.sourceChannel == prev.sourceChannel &&
        next.quick == prev.quick;
    _triggerServerFilterFetch(next, debounce: onlyQueryChanged);
  }

  void resetFilters() {
    const empty = RecruitingFilter();
    state = state.copyWith(filter: empty);
    _triggerServerFilterFetch(empty, debounce: false);
  }

  void toggleBatchCollapsed(String batchId) {
    final next = {...state.collapsedBatchIds};
    if (next.contains(batchId)) {
      next.remove(batchId);
    } else {
      next.add(batchId);
    }
    state = state.copyWith(collapsedBatchIds: next);
  }

  static String _draftKey(String uid, String action, {String? platform, String? accountId}) {
    final scope = (platform != null && platform.trim().isNotEmpty)
        ? recruitingCandidateAccountKey(platform, uid, accountId)
        : (accountId != null && accountId.trim().isNotEmpty
            ? '${normalizeRecruitingAccountId(accountId)}:$uid'
            : uid);
    return '$scope|$action';
  }

  ReasonDraft draftFor(String uid, String action, {String? platform, String? accountId}) =>
      state.reasonDrafts[_draftKey(uid, action, platform: platform, accountId: accountId)] ??
      state.reasonDrafts[_draftKey(uid, action)] ??
      const ReasonDraft();

  void saveDraft(
    String uid,
    String action, {
    required Set<String> chips,
    required String customText,
    String? platform,
    String? accountId,
  }) {
    final next = {
      ...state.reasonDrafts,
      _draftKey(uid, action, platform: platform, accountId: accountId):
          ReasonDraft(chips: {...chips}, customText: customText),
    };
    state = state.copyWith(reasonDrafts: next);
  }

  void clearDraft(String uid, String action, {String? platform, String? accountId}) {
    final scopedKey = _draftKey(uid, action, platform: platform, accountId: accountId);
    final bareKey = _draftKey(uid, action);
    if (!state.reasonDrafts.containsKey(scopedKey) && !state.reasonDrafts.containsKey(bareKey)) return;
    final next = {...state.reasonDrafts}
      ..remove(scopedKey)
      ..remove(bareKey);
    state = state.copyWith(reasonDrafts: next);
  }

  static bool _matchesCandidateIdentity(
    RecruitingCandidateCard c, {
    required String uid,
    String? platform,
    String? accountId,
  }) {
    if (c.uid != uid) return false;
    if (platform != null && platform.trim().isNotEmpty && c.platform.toLowerCase() != platform.trim().toLowerCase()) {
      return false;
    }
    if (accountId != null &&
        accountId.trim().isNotEmpty &&
        c.normalizedAccountId != normalizeRecruitingAccountId(accountId)) {
      return false;
    }
    return true;
  }

  /// Syncs a completed calibration write back into matching candidate cards scoped by `(platform, accountId, uid)`.
  void applyCalibration({
    required String uid,
    required String humanVerdict,
    required String calibrationNote,
    String? decision,
    String? platform,
    String? accountId,
  }) {
    final hasExact = state.batches.any(
      (b) => b.candidates.any((c) => _matchesCandidateIdentity(c, uid: uid, platform: platform, accountId: accountId)),
    );
    final nextBatches = [
      for (final b in state.batches)
        b.copyWith(
          candidates: [
            for (final c in b.candidates)
              if (hasExact
                  ? _matchesCandidateIdentity(c, uid: uid, platform: platform, accountId: accountId)
                  : c.uid == uid)
                c.copyWith(
                  humanVerdict: humanVerdict,
                  calibrationNote: calibrationNote,
                  decision: decision ?? c.decision,
                )
              else
                c,
          ],
        ),
    ];
    state = state.copyWith(
      batches: nextBatches,
      unreviewedCount: _countUnreviewed(nextBatches),
    );
  }

  /// Syncs a Zhiyu push transaction update WITHOUT ever altering `humanVerdict` or `calibrationNote`.
  void applyPushState({
    required String uid,
    required CandidatePushStateInfo pushState,
    String? platform,
    String? accountId,
  }) {
    final hasExact = state.batches.any(
      (b) => b.candidates.any((c) => _matchesCandidateIdentity(c, uid: uid, platform: platform, accountId: accountId)),
    );
    final nextBatches = [
      for (final b in state.batches)
        b.copyWith(
          candidates: [
            for (final c in b.candidates)
              if (hasExact
                  ? _matchesCandidateIdentity(c, uid: uid, platform: platform, accountId: accountId)
                  : c.uid == uid)
                c.copyWith(pushState: pushState)
              else
                c,
          ],
        ),
    ];
    state = state.copyWith(batches: nextBatches);
  }

  static int _countUnreviewed(List<RecruitingBatch> batches) {
    final seen = <String>{};
    var count = 0;
    for (final b in batches) {
      for (final c in b.candidates) {
        if (seen.add(c.accountKey) && c.isUnreviewed) count++;
      }
    }
    return count;
  }
}

final recruitingBatchesProvider =
    NotifierProvider<RecruitingBatchesNotifier, RecruitingBatchesState>(RecruitingBatchesNotifier.new);

/// Uncalibrated candidate badge count displayed on the bottom Recruiting tab & top segment pill.
final recruitingUnreviewedCountProvider = Provider<int>((ref) {
  return ref.watch(recruitingBatchesProvider.select((s) => s.unreviewedCount));
});

// ============================================================================
// Item #347: Beisen AI Phone Mobile State & Safe `@beisen` Chat Navigation
// ============================================================================

enum BeisenPhoneFilterStatus { all, calling, connected, unreached }

class BeisenAiPhoneState {
  const BeisenAiPhoneState({
    this.computerId = '',
    this.items = const [],
    this.counts = const BeisenPhoneCounts(),
    this.filter = BeisenPhoneFilterStatus.all,
    this.withinCallingWindow = true,
    this.currentAsiaShanghaiTime = '',
    this.beisenLoggedIn = true,
    this.lastSyncedAt,
    this.degradedReason,
    this.loading = false,
    this.loadedOnce = false,
    this.error,
  });

  final String computerId;
  final List<BeisenPhoneCallItem> items;
  final BeisenPhoneCounts counts;
  final BeisenPhoneFilterStatus filter;
  final bool withinCallingWindow;
  final String currentAsiaShanghaiTime;
  final bool beisenLoggedIn;
  final String? lastSyncedAt;
  final String? degradedReason;
  final bool loading;
  final bool loadedOnce;
  final RecruitingApiException? error;

  List<BeisenPhoneCallItem> get filteredItems {
    if (filter == BeisenPhoneFilterStatus.all) return items;
    return [
      for (final item in items)
        if (_matchesFilter(item, filter)) item,
    ];
  }

  static bool _matchesFilter(BeisenPhoneCallItem item, BeisenPhoneFilterStatus f) => switch (f) {
        BeisenPhoneFilterStatus.all => true,
        BeisenPhoneFilterStatus.calling => item.uiStatus == 'calling',
        BeisenPhoneFilterStatus.connected => item.uiStatus == 'connected',
        BeisenPhoneFilterStatus.unreached =>
          item.uiStatus == 'unreached' || item.uiStatus == 'unknown' || item.uiStatus == 'failed',
      };

  BeisenAiPhoneState copyWith({
    String? computerId,
    List<BeisenPhoneCallItem>? items,
    BeisenPhoneCounts? counts,
    BeisenPhoneFilterStatus? filter,
    bool? withinCallingWindow,
    String? currentAsiaShanghaiTime,
    bool? beisenLoggedIn,
    String? lastSyncedAt,
    String? degradedReason,
    bool clearDegradedReason = false,
    bool? loading,
    bool? loadedOnce,
    RecruitingApiException? error,
    bool clearError = false,
  }) =>
      BeisenAiPhoneState(
        computerId: computerId ?? this.computerId,
        items: items ?? this.items,
        counts: counts ?? this.counts,
        filter: filter ?? this.filter,
        withinCallingWindow: withinCallingWindow ?? this.withinCallingWindow,
        currentAsiaShanghaiTime: currentAsiaShanghaiTime ?? this.currentAsiaShanghaiTime,
        beisenLoggedIn: beisenLoggedIn ?? this.beisenLoggedIn,
        lastSyncedAt: lastSyncedAt ?? this.lastSyncedAt,
        degradedReason: clearDegradedReason ? null : (degradedReason ?? this.degradedReason),
        loading: loading ?? this.loading,
        loadedOnce: loadedOnce ?? this.loadedOnce,
        error: clearError ? null : (error ?? this.error),
      );
}

class BeisenAiPhoneNotifier extends Notifier<BeisenAiPhoneState> {
  int _generation = 0;

  /// In-memory last snapshot per computerId so offline degradation shows cached timestamp & read-only list.
  /// Strictly cleared whenever switching active computer or changing OneID auth session epoch.
  String _cachedComputerId = '';
  int _cachedAuthEpoch = -1;
  bool _remoteSyncedOnce = false;
  List<BeisenPhoneCallItem> _cachedItems = const [];
  BeisenPhoneCounts _cachedCounts = const BeisenPhoneCounts();
  String? _cachedSyncedAt;

  @override
  BeisenAiPhoneState build() {
    final activeComputerId = ref.watch(computersProvider.select((c) => c.value?.activeId ?? ''));
    final authBinding = ref.watch(oneIdAuthProvider.select((a) => (a.isGateOpen, a.sessionEpoch)));
    final api = ref.watch(recruitingApiProvider);
    _generation++;
    final gen = _generation;

    // Switching computer or OneID session immediately purges any cached snapshot to prevent cross-account bleed.
    if (activeComputerId != _cachedComputerId || authBinding.$2 != _cachedAuthEpoch) {
      _cachedComputerId = activeComputerId;
      _cachedAuthEpoch = authBinding.$2;
      _remoteSyncedOnce = false;
      _cachedItems = const [];
      _cachedCounts = const BeisenPhoneCounts();
      _cachedSyncedAt = null;
    }

    if (!authBinding.$1) {
      _remoteSyncedOnce = false;
      return BeisenAiPhoneState(computerId: activeComputerId);
    }

    if (api == null) {
      // Paired computer is offline/connecting: preserve same-computer same-epoch in-memory snapshot for graceful offline UI.
      return BeisenAiPhoneState(
        computerId: activeComputerId,
        items: _cachedItems,
        counts: _cachedCounts,
        lastSyncedAt: _cachedSyncedAt,
        loadedOnce: _cachedSyncedAt != null,
      );
    }

    // Item #856: Passive badge read uses fast local ledger (`sync=false`, <3ms) so entering
    // Calibration NEVER triggers 15 sequential Beisen remote HTTPS calls. Remote sync happens
    // only when switching to the AI Phone segment (`ensureRemoteSynced`) or pull-to-refresh.
    scheduleMicrotask(() => _load(api, activeComputerId, gen, sync: false));
    return BeisenAiPhoneState(
      computerId: activeComputerId,
      items: _cachedItems,
      counts: _cachedCounts,
      lastSyncedAt: _cachedSyncedAt,
      loading: true,
      loadedOnce: _cachedSyncedAt != null,
    );
  }

  Future<void> _load(
    RecruitingApi api,
    String computerId,
    int gen, {
    bool sync = true,
    bool forceSync = false,
  }) async {
    if (!ref.mounted || gen != _generation) return;
    try {
      final res = await api.listBeisenPhoneCalls(sync: sync, forceSync: forceSync);
      if (!ref.mounted || gen != _generation) return;
      final syncedAt = res.syncedAt.isNotEmpty ? res.syncedAt : DateTime.now().toIso8601String();
      _cachedItems = res.items;
      _cachedCounts = res.counts;
      _cachedSyncedAt = syncedAt;
      state = state.copyWith(
        computerId: computerId,
        items: res.items,
        counts: res.counts,
        withinCallingWindow: res.withinCallingWindow,
        currentAsiaShanghaiTime: res.currentAsiaShanghaiTime,
        beisenLoggedIn: res.beisenLoggedIn,
        lastSyncedAt: syncedAt,
        degradedReason: res.degradedReason,
        clearDegradedReason: res.degradedReason == null,
        loading: false,
        loadedOnce: true,
        clearError: true,
      );
    } on RecruitingApiException catch (e) {
      if (!ref.mounted || gen != _generation) return;
      state = state.copyWith(
        computerId: computerId,
        loading: false,
        loadedOnce: true,
        error: e,
      );
    } catch (e) {
      if (!ref.mounted || gen != _generation) return;
      state = state.copyWith(
        computerId: computerId,
        loading: false,
        loadedOnce: true,
        error: RecruitingApiException(kind: RecruitingErrorKind.other, message: '$e'),
      );
    }
  }

  /// Triggers a remote Beisen sync once the user explicitly opens the AI Phone segment.
  Future<void> ensureRemoteSynced() async {
    if (_remoteSyncedOnce) return;
    final api = ref.read(recruitingApiProvider);
    if (api == null) return;
    _remoteSyncedOnce = true;
    await refresh(sync: true, forceSync: false);
  }

  Future<void> refresh({bool sync = true, bool forceSync = false}) async {
    final api = ref.read(recruitingApiProvider);
    if (api == null) return;
    final computerId = ref.read(computersProvider).value?.activeId ?? '';
    if (sync) _remoteSyncedOnce = true;
    _generation++;
    final gen = _generation;
    state = state.copyWith(loading: true, clearError: true);
    await _load(api, computerId, gen, sync: sync, forceSync: forceSync);
  }

  void setFilter(BeisenPhoneFilterStatus next) {
    if (state.filter == next) return;
    state = state.copyWith(filter: next);
  }

  /// Updates a single call item in-place after manual readback refresh (0 redials).
  void upsertCall(BeisenPhoneCallItem updated) {
    final nextItems = [
      for (final item in state.items)
        if (item.id == updated.id) updated else item,
    ];
    if (!nextItems.any((i) => i.id == updated.id)) {
      nextItems.insert(0, updated);
    }
    var calling = 0;
    var connected = 0;
    var unreached = 0;
    var unknown = 0;
    for (final item in nextItems) {
      switch (item.uiStatus) {
        case 'calling':
          calling++;
        case 'connected':
          connected++;
        case 'unreached':
          unreached++;
        case 'unknown':
        case 'failed':
          unknown++;
      }
    }
    final nextCounts = BeisenPhoneCounts(
      all: nextItems.length,
      calling: calling,
      connected: connected,
      unreached: unreached,
      unknown: unknown,
    );
    _cachedItems = nextItems;
    _cachedCounts = nextCounts;
    state = state.copyWith(items: nextItems, counts: nextCounts);
  }
}

final beisenAiPhoneProvider =
    NotifierProvider<BeisenAiPhoneNotifier, BeisenAiPhoneState>(BeisenAiPhoneNotifier.new);

/// Active calling count badge displayed on the `AI 电话 [M]` segment pill.
final beisenPhoneCallingCountProvider = Provider<int>((ref) {
  return ref.watch(beisenAiPhoneProvider.select((s) => s.counts.calling));
});

/// Pending cross-tab navigation into Tab 0 chat with strictly masked prefill (NEVER auto-sent).
class PendingChatNavigation {
  const PendingChatNavigation({
    required this.botHandle,
    required this.prefillText,
    this.fallbackHandle = 'zp',
    this.missingBotMessage,
  });

  final String botHandle;
  final String prefillText;
  final String fallbackHandle;
  final String? missingBotMessage;
}

class PendingChatNavigationNotifier extends Notifier<PendingChatNavigation?> {
  @override
  PendingChatNavigation? build() => null;

  void request({
    required String botHandle,
    required String prefillText,
    String fallbackHandle = 'zp',
    String? missingBotMessage,
  }) {
    state = PendingChatNavigation(
      botHandle: botHandle.trim().toLowerCase(),
      prefillText: maskMobilePhoneText(prefillText),
      fallbackHandle: fallbackHandle.trim().toLowerCase(),
      missingBotMessage: missingBotMessage,
    );
  }

  void clear() => state = null;
}

final pendingChatNavigationProvider =
    NotifierProvider<PendingChatNavigationNotifier, PendingChatNavigation?>(
  PendingChatNavigationNotifier.new,
);
