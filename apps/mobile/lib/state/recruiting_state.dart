import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../auth/oneid_auth.dart';
import '../core/recruiting_api.dart';
import '../core/recruiting_models.dart';
import '../core/resume_cache_manager.dart';
import '../state/providers.dart';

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

/// Top-level segment inside the Recruiting tab (`校准台` | `知遇`).
enum RecruitingSegment { calibration, zhiyu }

class RecruitingSegmentNotifier extends Notifier<RecruitingSegment> {
  @override
  RecruitingSegment build() => RecruitingSegment.calibration;

  void select(RecruitingSegment seg) => state = seg;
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
    },
  );
});

/// Quick filter chips for Screen 1.
enum RecruitingQuickFilter { all, uncalibrated, onlyOriginal, agreed, rejected }

class RecruitingFilter {
  const RecruitingFilter({
    this.q = '',
    this.jobTitle = '',
    this.platform = '',
    this.sourceChannel = '',
    this.quick = RecruitingQuickFilter.all,
  });

  final String q;
  final String jobTitle;
  final String platform;
  final String sourceChannel;
  final RecruitingQuickFilter quick;

  bool get hasActiveFilters =>
      q.trim().isNotEmpty ||
      jobTitle.isNotEmpty ||
      platform.isNotEmpty ||
      sourceChannel.isNotEmpty ||
      quick != RecruitingQuickFilter.all;

  RecruitingFilter copyWith({
    String? q,
    String? jobTitle,
    String? platform,
    String? sourceChannel,
    RecruitingQuickFilter? quick,
  }) =>
      RecruitingFilter(
        q: q ?? this.q,
        jobTitle: jobTitle ?? this.jobTitle,
        platform: platform ?? this.platform,
        sourceChannel: sourceChannel ?? this.sourceChannel,
        quick: quick ?? this.quick,
      );

  bool matches(RecruitingCandidateCard c) {
    if (jobTitle.isNotEmpty && (c.jobTitle ?? '') != jobTitle) return false;
    if (platform.isNotEmpty && c.platform.toLowerCase() != platform.toLowerCase()) return false;
    if (sourceChannel.isNotEmpty && (c.sourcingChannel ?? '').toLowerCase() != sourceChannel.toLowerCase()) {
      return false;
    }
    switch (quick) {
      case RecruitingQuickFilter.all:
        break;
      case RecruitingQuickFilter.uncalibrated:
        if (!c.isUnreviewed) return false;
      case RecruitingQuickFilter.onlyOriginal:
        if (!c.attachment.hasVerifiedOriginal) return false;
      case RecruitingQuickFilter.agreed:
        if (!c.isAligned && !c.isRescued) return false;
      case RecruitingQuickFilter.rejected:
        if (!c.isRejectedByHuman) return false;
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
    this.unreviewedCount = 0,
    this.loading = false,
    this.loadedOnce = false,
    this.error,
    this.filter = const RecruitingFilter(),
    this.collapsedBatchIds = const {},
    this.reasonDrafts = const {},
  });

  final String computerId;
  final List<RecruitingBatch> batches;
  final List<String> jobs;
  final int unreviewedCount;
  final bool loading;
  final bool loadedOnce;
  final RecruitingApiException? error;
  final RecruitingFilter filter;
  final Set<String> collapsedBatchIds;
  final Map<String, ReasonDraft> reasonDrafts;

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

  RecruitingCandidateCard? findCandidate(String uid) {
    for (final b in batches) {
      for (final c in b.candidates) {
        if (c.uid == uid) return c;
      }
    }
    return null;
  }

  RecruitingBatchesState copyWith({
    String? computerId,
    List<RecruitingBatch>? batches,
    List<String>? jobs,
    int? unreviewedCount,
    bool? loading,
    bool? loadedOnce,
    RecruitingApiException? error,
    bool clearError = false,
    RecruitingFilter? filter,
    Set<String>? collapsedBatchIds,
    Map<String, ReasonDraft>? reasonDrafts,
  }) =>
      RecruitingBatchesState(
        computerId: computerId ?? this.computerId,
        batches: batches ?? this.batches,
        jobs: jobs ?? this.jobs,
        unreviewedCount: unreviewedCount ?? this.unreviewedCount,
        loading: loading ?? this.loading,
        loadedOnce: loadedOnce ?? this.loadedOnce,
        error: clearError ? null : (error ?? this.error),
        filter: filter ?? this.filter,
        collapsedBatchIds: collapsedBatchIds ?? this.collapsedBatchIds,
        reasonDrafts: reasonDrafts ?? this.reasonDrafts,
      );
}

class RecruitingBatchesNotifier extends Notifier<RecruitingBatchesState> {
  int _generation = 0;

  @override
  RecruitingBatchesState build() {
    final activeComputerId = ref.watch(computersProvider.select((c) => c.value?.activeId ?? ''));
    final authBinding = ref.watch(
      oneIdAuthProvider.select((s) => (s.isGateOpen, s.user?.sub ?? '', s.sessionEpoch)),
    );
    final api = ref.watch(recruitingApiProvider);
    _generation++;
    final gen = _generation;

    // Switching active computer or changing OneID auth session/epoch immediately wipes stale
    // batches, filters, drafts, and stale 401 ONEID_SESSION_REQUIRED errors.
    if (!authBinding.$1 || api == null) {
      return RecruitingBatchesState(computerId: activeComputerId);
    }
    scheduleMicrotask(() => _load(api, activeComputerId, gen));
    return RecruitingBatchesState(computerId: activeComputerId, loading: true);
  }

  Future<void> _load(RecruitingApi api, String computerId, int gen) async {
    if (!ref.mounted || gen != _generation) return;
    try {
      final res = await api.listBatches();
      if (!ref.mounted || gen != _generation) return;
      state = state.copyWith(
        computerId: computerId,
        batches: res.batches,
        jobs: res.jobs,
        unreviewedCount: res.unreviewedCount,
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

  Future<void> refresh() async {
    final api = ref.read(recruitingApiProvider);
    if (api == null) return;
    final computerId = ref.read(computersProvider).value?.activeId ?? '';
    _generation++;
    final gen = _generation;
    state = state.copyWith(loading: true, clearError: true);
    await _load(api, computerId, gen);
  }

  void updateFilter(RecruitingFilter next) {
    state = state.copyWith(filter: next);
  }

  void resetFilters() {
    state = state.copyWith(filter: const RecruitingFilter());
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

  static String _draftKey(String uid, String action) => '$uid|$action';

  ReasonDraft draftFor(String uid, String action) =>
      state.reasonDrafts[_draftKey(uid, action)] ?? const ReasonDraft();

  void saveDraft(String uid, String action, {required Set<String> chips, required String customText}) {
    final next = {...state.reasonDrafts, _draftKey(uid, action): ReasonDraft(chips: {...chips}, customText: customText)};
    state = state.copyWith(reasonDrafts: next);
  }

  void clearDraft(String uid, String action) {
    final key = _draftKey(uid, action);
    if (!state.reasonDrafts.containsKey(key)) return;
    final next = {...state.reasonDrafts}..remove(key);
    state = state.copyWith(reasonDrafts: next);
  }

  /// Syncs a completed calibration write back into all matching candidate cards across batches.
  void applyCalibration({
    required String uid,
    required String humanVerdict,
    required String calibrationNote,
    String? decision,
  }) {
    final nextBatches = [
      for (final b in state.batches)
        b.copyWith(
          candidates: [
            for (final c in b.candidates)
              if (c.uid == uid)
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
  }) {
    final nextBatches = [
      for (final b in state.batches)
        b.copyWith(
          candidates: [
            for (final c in b.candidates)
              if (c.uid == uid) c.copyWith(pushState: pushState) else c,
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
        if (seen.add(c.uid) && c.isUnreviewed) count++;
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
