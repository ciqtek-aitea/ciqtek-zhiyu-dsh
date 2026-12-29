import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../auth/oneid_auth.dart';
import '../core/recruiting_api.dart';
import '../core/recruiting_models.dart';
import '../l10n/app_localizations.dart';
import '../state/job_prompts_state.dart';
import '../state/providers.dart';
import '../state/recruiting_state.dart';
import 'candidate_resume_page.dart';
import 'computers_page.dart';
import 'job_prompts_entry_bar.dart';
import 'theme.dart';

/// Screen 1: Calibration Workbench Segment (`校准台`).
///
/// Compact search + job dropdown + single-line horizontal chip rail + reverse-chronological collapsible batch cards
/// + all 4 edge states (401/403 revoked, computer offline -> 1-tap switch to 24x7 Zhiyu, 501 legacy upgrade, empty).
class RecruitingBatchesView extends ConsumerStatefulWidget {
  const RecruitingBatchesView({super.key});

  @override
  ConsumerState<RecruitingBatchesView> createState() => _RecruitingBatchesViewState();
}

class _RecruitingBatchesViewState extends ConsumerState<RecruitingBatchesView> {
  final TextEditingController _searchCtrl = TextEditingController();
  final ScrollController _scrollCtrl = ScrollController();
  bool _offlineSnapshotExpanded = false;

  @override
  void initState() {
    super.initState();
    _scrollCtrl.addListener(_onScroll);
  }

  void _onScroll() {
    if (!_scrollCtrl.hasClients) return;
    final pos = _scrollCtrl.position;
    if (pos.pixels >= pos.maxScrollExtent - 320) {
      final state = ref.read(recruitingBatchesProvider);
      if (state.hasMore && !state.loadingMore && !state.loading) {
        unawaited(ref.read(recruitingBatchesProvider.notifier).loadMore());
      }
    }
  }

  @override
  void dispose() {
    _scrollCtrl.removeListener(_onScroll);
    _searchCtrl.dispose();
    _scrollCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final zh = Localizations.localeOf(context).languageCode == 'zh';
    final conn = ref.watch(connectionProvider);
    final activeComp = ref.watch(computersProvider.select((c) => c.value?.active));
    final state = ref.watch(recruitingBatchesProvider);
    final notifier = ref.read(recruitingBatchesProvider.notifier);

    // Keep search input text synced when switching computers or resetting filters.
    if (_searchCtrl.text != state.filter.q) {
      _searchCtrl.value = TextEditingValue(
        text: state.filter.q,
        selection: TextSelection.collapsed(offset: state.filter.q.length),
      );
    }

    // Priority Edge State 1: 401 / 403 Revoked or OneID expired.
    final err = state.error;
    if (err != null &&
        (err.kind == RecruitingErrorKind.oneIdSessionRequired ||
            err.kind == RecruitingErrorKind.deviceUnauthorized ||
            err.kind == RecruitingErrorKind.forbidden)) {
      return _StateCardScroll(
        icon: Icons.lock_outline_rounded,
        iconBg: cs.errorContainer,
        iconFg: cs.error,
        title: l.recruitingRevokedTitle,
        body: l.recruitingRevokedBody,
        primaryLabel: err.kind == RecruitingErrorKind.oneIdSessionRequired
            ? l.recruitingReauthOneId
            : l.recruitingRepairComputer,
        onPrimary: () {
          if (err.kind == RecruitingErrorKind.oneIdSessionRequired) {
            unawaited(ref.read(oneIdAuthProvider.notifier).handleSessionRevoked());
          } else {
            openComputers(context);
          }
        },
        secondaryLeftLabel: l.recruitingGoZhiyuShort,
        onSecondaryLeft: () => ref.read(recruitingSegmentProvider.notifier).select(RecruitingSegment.zhiyu),
        secondaryRightLabel: l.retry,
        onSecondaryRight: () => unawaited(notifier.refresh()),
      );
    }

    // Priority Edge State 2: HR Computer Offline / Connecting error -> Primary CTA switches to 24x7 Zhiyu!
    // When same-computer same-OneID-epoch cached snapshot exists, allow expanding a read-only cached view below.
    final isOffline = (conn.hasError && !conn.isLoading) ||
        (!conn.isLoading && conn.value == null) ||
        err?.kind == RecruitingErrorKind.unreachable;
    if (isOffline) {
      final compName = activeComp?.name ?? l.computers;
      final isDark = Theme.of(context).brightness == Brightness.dark;
      final warnBg = isDark ? const Color(0x26F5A524) : const Color(0xFFFEF4E2);
      final warnFg = isDark ? const Color(0xFFF5A524) : const Color(0xFFC97A0A);
      final cachedCount = state.batches.fold<int>(0, (sum, b) => sum + b.candidates.length);
      final syncedLabel = _formatShortSyncTime(state.zhiyuLastSyncAt ?? state.lastSyncedAt);
      return _StateCardScroll(
        icon: Icons.desktop_access_disabled_rounded,
        iconBg: warnBg,
        iconFg: warnFg,
        title: l.recruitingOfflineTitle(compName),
        body: syncedLabel != null
            ? '${l.recruitingOfflineBody}\n${l.recruitingOfflineLastSynced(syncedLabel)}'
            : l.recruitingOfflineBody,
        primaryLabel: l.recruitingOfflineGoZhiyuCta,
        onPrimary: () => ref.read(recruitingSegmentProvider.notifier).select(RecruitingSegment.zhiyu),
        secondaryLeftLabel: l.recruitingReconnect,
        onSecondaryLeft: () => unawaited(ref.read(connectionProvider.notifier).reconnect()),
        secondaryRightLabel: l.recruitingSwitchComputer,
        onSecondaryRight: () => openComputers(context),
        footer: cachedCount > 0
            ? Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  const SizedBox(height: 12),
                  OutlinedButton.icon(
                    key: const Key('offline_cached_snapshot_toggle'),
                    onPressed: () => setState(() => _offlineSnapshotExpanded = !_offlineSnapshotExpanded),
                    icon: Icon(
                      _offlineSnapshotExpanded ? Icons.expand_less_rounded : Icons.expand_more_rounded,
                      size: 18,
                    ),
                    label: Text(
                      _offlineSnapshotExpanded
                          ? l.recruitingOfflineCachedSnapshotHide
                          : l.recruitingOfflineCachedSnapshotToggle(cachedCount),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  if (_offlineSnapshotExpanded) ...[
                    const SizedBox(height: 10),
                    for (final batch in state.batches)
                      if (batch.candidates.isNotEmpty)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 10),
                          child: _BatchGroupSection(
                            batch: batch,
                            items: batch.candidates,
                            collapsed: false,
                            zh: zh,
                            configuredAccounts: state.configuredAccounts,
                            multiAccount: state.isPlatformMultiAccount(batch.platform),
                            onToggle: () {},
                            onOpenCandidate: (cand) => _openDetail(context, cand),
                          ),
                        ),
                  ],
                ],
              )
            : null,
      );
    }

    // Priority Edge State 3: Legacy Desktop DSH (501 RECRUITING_MOBILE_BRIDGE_UNAVAILABLE).
    if (err?.kind == RecruitingErrorKind.bridgeUnavailable) {
      final compName = activeComp?.name ?? l.computers;
      return _StateCardScroll(
        icon: Icons.system_update_alt_rounded,
        iconBg: cs.primaryContainer,
        iconFg: cs.primary,
        title: l.recruitingUpgradeTitle,
        body: l.recruitingUpgradeBody(compName),
        primaryLabel: l.recruitingUpgradeGoZhiyuCta,
        onPrimary: () => ref.read(recruitingSegmentProvider.notifier).select(RecruitingSegment.zhiyu),
        secondaryLeftLabel: l.recruitingSwitchComputer,
        onSecondaryLeft: () => openComputers(context),
        secondaryRightLabel: l.retry,
        onSecondaryRight: () => unawaited(notifier.refresh()),
      );
    }

    // Initial connecting or loading spinner.
    if ((conn.isLoading || state.loading) && !state.loadedOnce) {
      return Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const CircularProgressIndicator(),
            const SizedBox(height: 14),
            Text(l.loading, style: Theme.of(context).textTheme.bodyMedium?.copyWith(color: cs.onSurfaceVariant)),
          ],
        ),
      );
    }

    // Generic error when no batches loaded yet.
    if (err != null && state.batches.isEmpty) {
      return _StateCardScroll(
        icon: Icons.error_outline_rounded,
        iconBg: cs.errorContainer,
        iconFg: cs.error,
        title: l.loadFailed,
        body: err.message.isNotEmpty ? err.message : l.errDropped,
        primaryLabel: l.retry,
        onPrimary: () => unawaited(notifier.refresh()),
        secondaryLeftLabel: l.recruitingGoZhiyuShort,
        onSecondaryLeft: () => ref.read(recruitingSegmentProvider.notifier).select(RecruitingSegment.zhiyu),
      );
    }

    final accountSlots = state.accountFilterSlots(zh: zh);
    MobileAccountFilterSlot? selectedAccountSlot;
    if (state.filter.accountScope.isNotEmpty) {
      for (final slot in accountSlots) {
        if (slot.scopeKey == state.filter.accountScope || slot.accountId == state.filter.accountScope) {
          selectedAccountSlot = slot;
          break;
        }
      }
    }

    final filteredBatches = <(RecruitingBatch, List<RecruitingCandidateCard>)>[
      for (final b in state.batches)
        if (b.candidates.where(state.filter.matches).toList() case final matched when matched.isNotEmpty)
          (b, matched),
    ];

    final enabledPlatforms = ref.watch(recruitingEnabledPlatformsProvider);
    // Precompute once per build (O(1) lookup inside ListView.builder instead of O(B*N)).
    final multiAccountByPlatform = <String, bool>{
      for (final (b, _) in filteredBatches) b.platform: state.isPlatformMultiAccount(b.platform),
    };
    final showPaginationFooter = state.hasMore || state.loadingMore;

    return Column(
      children: [
        if (state.refreshingInBackground && state.loadedOnce)
          const LinearProgressIndicator(
            key: Key('recruiting_bg_refresh_bar'),
            minHeight: 2,
          ),
        _FilterHeader(
          searchCtrl: _searchCtrl,
          filter: state.filter,
          jobs: state.jobs,
          enabledPlatforms: enabledPlatforms,
          accountSlots: accountSlots,
          unreviewedCount: state.unreviewedCount,
          isOffline: isOffline,
          zh: zh,
          onChanged: notifier.updateFilter,
          onReset: notifier.resetFilters,
        ),
        Expanded(
          child: RefreshIndicator(
            onRefresh: notifier.refresh,
            child: filteredBatches.isEmpty
                ? ListView(
                    controller: _scrollCtrl,
                    physics: const AlwaysScrollableScrollPhysics(),
                    padding: const EdgeInsets.fromLTRB(16, 18, 16, 28),
                    children: [
                      _EmptyMatchesCard(
                        hasFilters: state.filter.hasActiveFilters,
                        loggedOutSlot: selectedAccountSlot?.isLoggedOut == true ? selectedAccountSlot : null,
                        onReset: notifier.resetFilters,
                        onRefresh: () => unawaited(notifier.refresh()),
                      ),
                    ],
                  )
                : ListView.builder(
                    controller: _scrollCtrl,
                    physics: const AlwaysScrollableScrollPhysics(),
                    padding: const EdgeInsets.fromLTRB(16, 2, 16, 28),
                    itemCount: filteredBatches.length + (showPaginationFooter ? 1 : 0),
                    itemBuilder: (context, idx) {
                      if (idx >= filteredBatches.length) {
                        final remaining = (state.totalBatches - state.batches.length).clamp(0, 99999);
                        return _BatchesPaginationFooter(
                          loadingMore: state.loadingMore,
                          remaining: remaining,
                          onLoadMore: () => unawaited(notifier.loadMore()),
                        );
                      }
                      final (batch, items) = filteredBatches[idx];
                      final collapsed = state.collapsedBatchIds.contains(batch.batchId);
                      return Padding(
                        padding: EdgeInsets.only(bottom: idx == filteredBatches.length - 1 ? 0 : 14),
                        child: _BatchGroupSection(
                          batch: batch,
                          items: items,
                          collapsed: collapsed,
                          zh: zh,
                          configuredAccounts: state.configuredAccounts,
                          multiAccount: multiAccountByPlatform[batch.platform] ?? false,
                          onToggle: () => notifier.toggleBatchCollapsed(batch.batchId),
                          onOpenCandidate: (cand) => _openDetail(context, cand),
                        ),
                      );
                    },
                  ),
          ),
        ),
      ],
    );
  }

  void _openDetail(BuildContext context, RecruitingCandidateCard cand) {
    unawaited(
      Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => CandidateResumePage(initialUid: cand.uid, initialCard: cand),
        ),
      ),
    );
  }

  String? _formatShortSyncTime(String? iso) {
    if (iso == null || iso.trim().isEmpty) return null;
    final dt = DateTime.tryParse(iso)?.toLocal();
    if (dt == null) return null;
    final m = dt.month.toString().padLeft(2, '0');
    final d = dt.day.toString().padLeft(2, '0');
    final h = dt.hour.toString().padLeft(2, '0');
    final min = dt.minute.toString().padLeft(2, '0');
    return '$m-$d $h:$min';
  }
}

class _FilterHeader extends StatelessWidget {
  const _FilterHeader({
    required this.searchCtrl,
    required this.filter,
    required this.jobs,
    required this.enabledPlatforms,
    required this.accountSlots,
    required this.unreviewedCount,
    required this.isOffline,
    required this.zh,
    required this.onChanged,
    required this.onReset,
  });

  final TextEditingController searchCtrl;
  final RecruitingFilter filter;
  final List<String> jobs;
  final List<String> enabledPlatforms;
  final List<MobileAccountFilterSlot> accountSlots;
  final int unreviewedCount;
  final bool isOffline;
  final bool zh;
  final void Function(RecruitingFilter) onChanged;
  final VoidCallback onReset;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final effectiveJob = jobs.contains(filter.jobTitle) ? filter.jobTitle : '';

    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 10),
      child: Column(
        children: [
          Row(
            children: [
              Expanded(
                child: SizedBox(
                  height: 38,
                  child: TextField(
                    controller: searchCtrl,
                    textInputAction: TextInputAction.search,
                    onChanged: (v) => onChanged(filter.copyWith(q: v)),
                    style: const TextStyle(fontSize: 13.5),
                    decoration: InputDecoration(
                      hintText: l.recruitingSearchHint,
                      contentPadding: const EdgeInsets.symmetric(horizontal: 10, vertical: 0),
                      prefixIcon: Icon(Icons.search_rounded, size: 17, color: cs.outline),
                      prefixIconConstraints: const BoxConstraints(minWidth: 34, minHeight: 34),
                      suffixIcon: filter.q.isNotEmpty
                          ? IconButton(
                              padding: EdgeInsets.zero,
                              constraints: const BoxConstraints(minWidth: 30, minHeight: 30),
                              icon: Icon(Icons.close_rounded, size: 16, color: cs.outline),
                              onPressed: () => onChanged(filter.copyWith(q: '')),
                            )
                          : null,
                    ),
                  ),
                ),
              ),
              const SizedBox(width: 8),
              Container(
                height: 38,
                constraints: const BoxConstraints(maxWidth: 126),
                padding: const EdgeInsets.symmetric(horizontal: 10),
                decoration: BoxDecoration(
                  color: cs.surfaceContainerLowest,
                  borderRadius: BorderRadius.circular(kRadius),
                  border: Border.all(color: cs.outlineVariant),
                ),
                child: DropdownButtonHideUnderline(
                  child: DropdownButton<String>(
                    value: effectiveJob,
                    isDense: true,
                    isExpanded: true,
                    icon: Icon(Icons.keyboard_arrow_down_rounded, size: 16, color: cs.outline),
                    style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                          fontSize: 12.5,
                          fontWeight: FontWeight.w600,
                          color: cs.onSurface,
                        ),
                    dropdownColor: cs.surfaceContainerLowest,
                    items: [
                      DropdownMenuItem<String>(
                        value: '',
                        child: Text(l.recruitingAllJobs, maxLines: 1, overflow: TextOverflow.ellipsis),
                      ),
                      for (final job in jobs)
                        DropdownMenuItem<String>(
                          value: job,
                          child: Text(job, maxLines: 1, overflow: TextOverflow.ellipsis),
                        ),
                    ],
                    onChanged: (v) => onChanged(filter.copyWith(jobTitle: v ?? '')),
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          JobPromptsEntryBar(
            selectedJobTitle: effectiveJob,
            selectedPlatform: filter.platform,
            selectedAccountScope: filter.accountScope,
            isOffline: isOffline,
          ),
          const SizedBox(height: 8),
          // Single-line horizontal chip rail — strictly never wraps on 360px screens!
          SizedBox(
            height: 31,
            child: ListView(
              scrollDirection: Axis.horizontal,
              children: [
                _FilterPill(
                  key: const Key('filter_chip_unreviewed'),
                  label: unreviewedCount > 0
                      ? '${zh ? '未审' : 'Unreviewed'} $unreviewedCount'
                      : (zh ? '未审' : 'Unreviewed'),
                  active: filter.quick == RecruitingQuickFilter.uncalibrated,
                  onTap: () => onChanged(filter.copyWith(
                    quick: filter.quick == RecruitingQuickFilter.uncalibrated
                        ? RecruitingQuickFilter.all
                        : RecruitingQuickFilter.uncalibrated,
                  )),
                ),
                const SizedBox(width: 6),
                _FilterPill(
                  label: l.recruitingFilterOnlyOriginal,
                  active: filter.quick == RecruitingQuickFilter.onlyOriginal,
                  onTap: () => onChanged(filter.copyWith(
                    quick: filter.quick == RecruitingQuickFilter.onlyOriginal
                        ? RecruitingQuickFilter.all
                        : RecruitingQuickFilter.onlyOriginal,
                  )),
                ),
                const SizedBox(width: 6),
                _FilterPill(
                  key: const Key('filter_chip_suitable'),
                  label: zh ? '认同' : 'Suitable',
                  active: filter.quick == RecruitingQuickFilter.agreed,
                  onTap: () => onChanged(filter.copyWith(
                    quick: filter.quick == RecruitingQuickFilter.agreed
                        ? RecruitingQuickFilter.all
                        : RecruitingQuickFilter.agreed,
                  )),
                ),
                const SizedBox(width: 6),
                _FilterPill(
                  key: const Key('filter_chip_unsuitable'),
                  label: zh ? '不合适' : 'Unsuitable',
                  active: filter.quick == RecruitingQuickFilter.rejected,
                  onTap: () => onChanged(filter.copyWith(
                    quick: filter.quick == RecruitingQuickFilter.rejected
                        ? RecruitingQuickFilter.all
                        : RecruitingQuickFilter.rejected,
                  )),
                ),
                const SizedBox(width: 6),
                _FilterPill(
                  key: const Key('filter_chip_zhiyu_interview'),
                  label: l.recruitingZhiyuInterview,
                  active: filter.quick == RecruitingQuickFilter.zhiyuInterview,
                  onTap: () => onChanged(filter.copyWith(
                    quick: filter.quick == RecruitingQuickFilter.zhiyuInterview
                        ? RecruitingQuickFilter.all
                        : RecruitingQuickFilter.zhiyuInterview,
                  )),
                ),
                const SizedBox(width: 6),
                _FilterPill(
                  key: const Key('filter_chip_zhiyu_reject'),
                  label: l.recruitingZhiyuReject,
                  active: filter.quick == RecruitingQuickFilter.zhiyuReject,
                  onTap: () => onChanged(filter.copyWith(
                    quick: filter.quick == RecruitingQuickFilter.zhiyuReject
                        ? RecruitingQuickFilter.all
                        : RecruitingQuickFilter.zhiyuReject,
                  )),
                ),
                _ChipDivider(color: cs.outlineVariant),
                for (final p in enabledPlatforms) ...[
                  _FilterPill(
                    label: platformDisplayLabel(p, zh: zh),
                    active: filter.platform == p,
                    onTap: () {
                      final nextPlat = filter.platform == p ? '' : p;
                      final keepScope = nextPlat.isEmpty ||
                          filter.accountScope.isEmpty ||
                          filter.accountScope.startsWith('$nextPlat:');
                      onChanged(filter.copyWith(
                        platform: nextPlat,
                        accountScope: keepScope ? filter.accountScope : '',
                      ));
                    },
                  ),
                  const SizedBox(width: 6),
                ],
                _ChipDivider(color: cs.outlineVariant),
                for (final src in kSourcingChannels) ...[
                  _FilterPill(
                    label: sourcingChannelLabel(src, zh: zh),
                    active: filter.sourceChannel == src,
                    onTap: () => onChanged(filter.copyWith(sourceChannel: filter.sourceChannel == src ? '' : src)),
                  ),
                  const SizedBox(width: 6),
                ],
                if (filter.hasActiveFilters)
                  _FilterPill(
                    label: l.recruitingResetFiltersShort,
                    active: false,
                    accentOutline: true,
                    onTap: onReset,
                  ),
              ],
            ),
          ),
          // Gemini UI Spec §3.2: 30px single-row horizontally scrollable account chip rail
          // ONLY rendered when multi-account slots exist; strictly 0px hidden in single-account / legacy host mode!
          if (accountSlots.isNotEmpty) ...[
            const SizedBox(height: 6),
            _AccountFilterRow(
              slots: accountSlots,
              activeScope: filter.accountScope,
              singlePlatformMode: filter.platform.isNotEmpty,
              onSelect: (nextScope) => onChanged(filter.copyWith(accountScope: nextScope)),
            ),
          ],
        ],
      ),
    );
  }
}

/// Platform semantic foreground & subtle background hues matching desktop `tokens.css`.
(Color fg, Color bg, Color border) recruitingPlatformAccountColors(BuildContext context, String platform) {
  final isDark = Theme.of(context).brightness == Brightness.dark;
  return switch (platform.trim().toLowerCase()) {
    'boss' => isDark
        ? (const Color(0xFF2DD4BF), const Color(0x1F2DD4BF), const Color(0x522DD4BF))
        : (const Color(0xFF0F766E), const Color(0x140F766E), const Color(0x450F766E)),
    'zhilian' => isDark
        ? (const Color(0xFF60A5FA), const Color(0x1F60A5FA), const Color(0x5260A5FA))
        : (const Color(0xFF1D4ED8), const Color(0x141D4ED8), const Color(0x451D4ED8)),
    'liepin' => isDark
        ? (const Color(0xFFFB923C), const Color(0x1FFB923C), const Color(0x52FB923C))
        : (const Color(0xFFC2410C), const Color(0x14C2410C), const Color(0x45C2410C)),
    '51job' => isDark
        ? (const Color(0xFFA78BFA), const Color(0x1FA78BFA), const Color(0x52A78BFA))
        : (const Color(0xFF6D28D9), const Color(0x146D28D9), const Color(0x456D28D9)),
    _ => (
        Theme.of(context).colorScheme.onSurfaceVariant,
        Theme.of(context).colorScheme.surfaceContainer,
        Theme.of(context).colorScheme.outlineVariant,
      ),
  };
}

class _AccountFilterRow extends StatelessWidget {
  const _AccountFilterRow({
    required this.slots,
    required this.activeScope,
    required this.singlePlatformMode,
    required this.onSelect,
  });

  final List<MobileAccountFilterSlot> slots;
  final String activeScope;
  final bool singlePlatformMode;
  final void Function(String scope) onSelect;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final warnFg = isDark ? const Color(0xFFFBBF24) : const Color(0xFFB45309);
    final warnBg = isDark ? const Color(0x24FBBF24) : const Color(0x1AF59E0B);
    final warnBorder = isDark ? const Color(0x66FBBF24) : const Color(0x66D97706);

    return SizedBox(
      key: const Key('mobile_account_filter_row'),
      height: 30,
      child: ListView(
        scrollDirection: Axis.horizontal,
        children: [
          _FilterPill(
            key: const Key('mobile_account_chip_all'),
            label: l.recruitingAllAccounts,
            active: activeScope.isEmpty,
            onTap: () => onSelect(''),
          ),
          const SizedBox(width: 6),
          for (final slot in slots) ...[
            Builder(
              builder: (ctx) {
                final isActive = activeScope == slot.scopeKey || activeScope == slot.accountId;
                final (platFg, _, _) = recruitingPlatformAccountColors(ctx, slot.platform);
                final labelText = singlePlatformMode ? slot.displayName : slot.fullLabel;
                final dotColor = slot.isLoggedOut
                    ? warnFg
                    : (isActive ? cs.onPrimary : platFg);
                final bgColor = isActive
                    ? (slot.isLoggedOut ? warnBg : cs.primary)
                    : (slot.isLoggedOut ? cs.surfaceContainer : cs.surfaceContainerLowest);
                final borderColor = isActive
                    ? (slot.isLoggedOut ? warnBorder : cs.primary)
                    : (slot.isLoggedOut ? warnBorder : cs.outlineVariant);
                final textColor = isActive
                    ? (slot.isLoggedOut ? warnFg : cs.onPrimary)
                    : (slot.isLoggedOut ? cs.onSurfaceVariant : cs.onSurface);
                final isDashed = (!slot.isDefault || slot.isLoggedOut) && !isActive;

                final inner = InkWell(
                  customBorder: const StadiumBorder(),
                  onTap: () => onSelect(isActive ? '' : slot.scopeKey),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 9),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        _AccountRoleDot(
                          color: dotColor,
                          solid: slot.isDefault && !slot.isLoggedOut,
                        ),
                        const SizedBox(width: 5),
                        Text(
                          labelText,
                          maxLines: 1,
                          softWrap: false,
                          style: TextStyle(
                            fontSize: 11.5,
                            fontWeight: isActive ? FontWeight.w600 : FontWeight.w500,
                            color: textColor,
                          ),
                        ),
                        const SizedBox(width: 4),
                        if (slot.isLoggedOut)
                          Text(
                            l.recruitingAccountLoggedOut,
                            maxLines: 1,
                            softWrap: false,
                            style: TextStyle(
                              fontSize: 10,
                              fontWeight: FontWeight.w600,
                              color: warnFg,
                            ),
                          )
                        else
                          Text(
                            '${slot.count}',
                            maxLines: 1,
                            softWrap: false,
                            style: TextStyle(
                              fontSize: 10.5,
                              color: isActive ? cs.onPrimary.withValues(alpha: 0.85) : cs.onSurfaceVariant,
                              fontFeatures: const [FontFeature.tabularFigures()],
                            ),
                          ),
                      ],
                    ),
                  ),
                );

                return KeyedSubtree(
                  key: Key('mobile_account_chip_${slot.scopeKey}'),
                  child: CustomPaint(
                    foregroundPainter: isDashed
                        ? _DashedRRectPainter(color: borderColor, radius: 15, strokeWidth: 1)
                        : null,
                    child: Material(
                      color: bgColor,
                      shape: StadiumBorder(
                        side: isDashed ? BorderSide.none : BorderSide(color: borderColor),
                      ),
                      child: inner,
                    ),
                  ),
                );
              },
            ),
            const SizedBox(width: 6),
          ],
        ],
      ),
    );
  }
}

class _AccountRoleDot extends StatelessWidget {
  const _AccountRoleDot({required this.color, required this.solid});
  final Color color;
  final bool solid;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: 5.5,
      height: 5.5,
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        color: solid ? color : Colors.transparent,
        border: solid ? null : Border.all(color: color, width: 1.3),
      ),
    );
  }
}

class _DashedRRectPainter extends CustomPainter {
  const _DashedRRectPainter({
    required this.color,
    required this.radius,
    this.strokeWidth = 1.0,
  });

  final Color color;
  final double radius;
  final double strokeWidth;

  @override
  void paint(Canvas canvas, Size size) {
    final rect = Offset.zero & size;
    final rrect = RRect.fromRectAndRadius(rect.deflate(strokeWidth / 2), Radius.circular(radius));
    final path = Path()..addRRect(rrect);
    final paint = Paint()
      ..color = color
      ..strokeWidth = strokeWidth
      ..style = PaintingStyle.stroke;

    const dashLen = 3.5;
    const gapLen = 2.5;
    for (final metric in path.computeMetrics()) {
      double distance = 0;
      while (distance < metric.length) {
        final next = (distance + dashLen).clamp(0.0, metric.length);
        canvas.drawPath(metric.extractPath(distance, next), paint);
        distance += dashLen + gapLen;
      }
    }
  }

  @override
  bool shouldRepaint(covariant _DashedRRectPainter oldDelegate) =>
      oldDelegate.color != color || oldDelegate.radius != radius || oldDelegate.strokeWidth != strokeWidth;
}

/// Unified primary (`●` solid) vs secondary (`○` dashed) vs single-account clean badge
/// shared by Screen 1 batch headers, 3-line candidate cards, and Screen 3 detail subtitle.
class MobileAccountBadge extends StatelessWidget {
  const MobileAccountBadge({
    super.key,
    required this.platform,
    this.accountId,
    this.accountLabel,
    this.accountName,
    this.accountDisplayName,
    this.configuredAccounts = const {},
    required this.multiAccount,
    this.zh = true,
    this.compact = false,
  });

  final String platform;
  final String? accountId;
  final String? accountLabel;
  final String? accountName;
  final String? accountDisplayName;
  final Map<String, List<ConfiguredAccountProjection>> configuredAccounts;
  final bool multiAccount;
  final bool zh;
  final bool compact;

  @override
  Widget build(BuildContext context) {
    final platShort = platformDisplayLabel(platform, zh: zh);
    if (!multiAccount) {
      return _MiniTag(label: platShort);
    }

    final normAcc = normalizeRecruitingAccountId(accountId);
    final isSecondary = !isDefaultRecruitingAccountId(normAcc);
    ConfiguredAccountProjection? slot;
    final slots = configuredAccounts[platform.trim().toLowerCase()];
    if (slots != null) {
      for (final s in slots) {
        if (s.accountId == normAcc) {
          slot = s;
          break;
        }
      }
    }
    final isLoggedOut = slot?.isLoggedOut == true;
    final displayName = resolveEffectiveRecruitingAccountDisplayName(
      platform: platform,
      accountId: normAcc,
      accountName: accountName,
      accountLabel: accountLabel,
      accountDisplayName: accountDisplayName,
      configuredAccounts: configuredAccounts,
      zh: zh,
    );
    final label = formatPlatformAccountCompact(platform, displayName, zh: zh);
    final (platFg, platBg, platBorder) = recruitingPlatformAccountColors(context, platform);
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final warnFg = isDark ? const Color(0xFFFBBF24) : const Color(0xFFB45309);
    final dotColor = isLoggedOut ? warnFg : platFg;
    final isDashed = isSecondary || isLoggedOut;
    final radius = 5.0;

    return Semantics(
      label: label,
      child: CustomPaint(
        foregroundPainter: isDashed
            ? _DashedRRectPainter(color: isLoggedOut ? warnFg.withValues(alpha: 0.7) : platBorder, radius: radius)
            : null,
        child: Container(
          constraints: BoxConstraints(maxWidth: compact ? 132 : 168),
          padding: EdgeInsets.symmetric(horizontal: compact ? 5 : 6, vertical: 2),
          decoration: BoxDecoration(
            color: isSecondary ? Colors.transparent : platBg,
            borderRadius: BorderRadius.circular(radius),
            border: isDashed ? null : Border.all(color: platBorder, width: 1),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              _AccountRoleDot(color: dotColor, solid: !isSecondary && !isLoggedOut),
              const SizedBox(width: 4),
              Flexible(
                child: Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: compact ? 10.5 : 11,
                    fontWeight: FontWeight.w600,
                    color: platFg,
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _ChipDivider extends StatelessWidget {
  const _ChipDivider({required this.color});
  final Color color;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 7),
        child: Container(width: 1, color: color),
      );
}

class _FilterPill extends StatelessWidget {
  const _FilterPill({
    super.key,
    required this.label,
    required this.active,
    required this.onTap,
    this.accentOutline = false,
  });

  final String label;
  final bool active;
  final VoidCallback onTap;
  final bool accentOutline;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Material(
      color: active ? cs.primary : cs.surfaceContainerLowest,
      shape: StadiumBorder(
        side: BorderSide(
          color: active ? cs.primary : (accentOutline ? cs.primary : cs.outlineVariant),
        ),
      ),
      child: InkWell(
        customBorder: const StadiumBorder(),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 11),
          child: Center(
            child: Text(
              label,
              maxLines: 1,
              softWrap: false,
              style: TextStyle(
                fontSize: 12,
                fontWeight: active ? FontWeight.w600 : FontWeight.w500,
                color: active ? cs.onPrimary : (accentOutline ? cs.primary : cs.onSurfaceVariant),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _BatchGroupSection extends StatelessWidget {
  const _BatchGroupSection({
    required this.batch,
    required this.items,
    required this.collapsed,
    required this.zh,
    required this.configuredAccounts,
    required this.multiAccount,
    required this.onToggle,
    required this.onOpenCandidate,
  });

  final RecruitingBatch batch;
  final List<RecruitingCandidateCard> items;
  final bool collapsed;
  final bool zh;
  final Map<String, List<ConfiguredAccountProjection>> configuredAccounts;
  final bool multiAccount;
  final VoidCallback onToggle;
  final void Function(RecruitingCandidateCard) onOpenCandidate;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final numTag = batch.batchNumber > 0 ? '#${batch.batchNumber}' : l.recruitingDirectBatchTag;
    final title = (batch.jobTitle ?? '').isNotEmpty ? batch.jobTitle! : platformDisplayLabel(batch.platform, zh: zh);

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        InkWell(
          borderRadius: BorderRadius.circular(8),
          onTap: onToggle,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 4),
            child: Row(
              children: [
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                  decoration: BoxDecoration(
                    color: cs.surfaceContainerHigh,
                    borderRadius: BorderRadius.circular(6),
                  ),
                  child: Text(
                    numTag,
                    style: TextStyle(
                      fontSize: 11,
                      fontWeight: FontWeight.w700,
                      color: cs.onSurfaceVariant,
                      fontFeatures: const [FontFeature.tabularFigures()],
                    ),
                  ),
                ),
                if (multiAccount) ...[
                  const SizedBox(width: 5),
                  MobileAccountBadge(
                    key: Key('batch_account_badge_${batch.batchId}'),
                    platform: batch.platform,
                    accountId: batch.accountId,
                    accountLabel: batch.accountLabel,
                    accountName: batch.accountName,
                    accountDisplayName: batch.accountDisplayName,
                    configuredAccounts: configuredAccounts,
                    multiAccount: true,
                    zh: zh,
                    compact: true,
                  ),
                ],
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: cs.onSurface),
                  ),
                ),
                const SizedBox(width: 6),
                Text(
                  l.recruitingBatchCount(items.length),
                  style: TextStyle(fontSize: 11.5, color: cs.onSurfaceVariant),
                ),
                const SizedBox(width: 2),
                Icon(
                  collapsed ? Icons.keyboard_arrow_right_rounded : Icons.keyboard_arrow_down_rounded,
                  size: 16,
                  color: cs.onSurfaceVariant,
                ),
              ],
            ),
          ),
        ),
        if (!collapsed) ...[
          const SizedBox(height: 6),
          Group(
            margin: EdgeInsets.zero,
            indent: 14,
            children: [
              for (final c in items)
                _CandidateListRow(
                  candidate: c,
                  zh: zh,
                  configuredAccounts: configuredAccounts,
                  multiAccount: multiAccount,
                  onTap: () => onOpenCandidate(c),
                ),
            ],
          ),
        ],
      ],
    );
  }
}

/// 3-line restrained candidate card matching Gemini Spec §3.1.
class _CandidateListRow extends StatelessWidget {
  const _CandidateListRow({
    required this.candidate,
    required this.zh,
    required this.configuredAccounts,
    required this.multiAccount,
    required this.onTap,
  });

  final RecruitingCandidateCard candidate;
  final bool zh;
  final Map<String, List<ConfiguredAccountProjection>> configuredAccounts;
  final bool multiAccount;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final line2Parts = <String>[
      if ((candidate.company ?? '').isNotEmpty) candidate.company!,
      if ((candidate.currentTitle ?? '').isNotEmpty) candidate.currentTitle!,
      if ((candidate.experienceYears ?? '').isNotEmpty) candidate.experienceYears!,
      if ((candidate.city ?? '').isNotEmpty) candidate.city!,
    ];
    final line2 = line2Parts.isNotEmpty
        ? line2Parts.join(' · ')
        : (candidate.summary.isNotEmpty ? candidate.summary : l.recruitingNoBasicSummary);
    final srcLabel = sourcingChannelLabel(candidate.sourcingChannel, zh: zh);

    return InkWell(
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 13),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            // Row 1: Name + AI Score/Decision pill (never fake score) + Calibration/Push status badge
            Row(
              children: [
                Expanded(
                  child: Row(
                    children: [
                      Flexible(
                        child: Text(
                          candidate.name,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: cs.onSurface),
                        ),
                      ),
                      if (candidate.score != null || (candidate.decision ?? '').isNotEmpty) ...[
                        const SizedBox(width: 6),
                        Flexible(
                          flex: 0,
                          child: RecruitingScorePill(score: candidate.score, decision: candidate.decision),
                        ),
                      ],
                    ],
                  ),
                ),
                const SizedBox(width: 6),
                Flexible(
                  flex: 0,
                  child: RecruitingStatusBadge(candidate: candidate),
                ),
              ],
            ),
            const SizedBox(height: 5),
            // Row 2: Company · Title · Years
            Text(
              line2,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 13, color: cs.onSurfaceVariant),
            ),
            const SizedBox(height: 6),
            // Row 3: Platform tag · Source tag · Attachment tag
            Row(
              children: [
                Expanded(
                  child: Wrap(
                    spacing: 5,
                    runSpacing: 4,
                    children: [
                      MobileAccountBadge(
                        key: Key('cand_account_badge_${candidate.accountKey}'),
                        platform: candidate.platform,
                        accountId: candidate.accountId,
                        accountLabel: candidate.accountLabel,
                        accountName: candidate.accountName,
                        accountDisplayName: candidate.accountDisplayName,
                        configuredAccounts: configuredAccounts,
                        multiAccount: multiAccount,
                        zh: zh,
                      ),
                      if (srcLabel.isNotEmpty) _MiniTag(label: srcLabel, outlined: true),
                      if (candidate.roundId == null || candidate.roundId!.isEmpty)
                        _MiniTag(label: l.recruitingDirectTag, outlined: true),
                    ],
                  ),
                ),
                const SizedBox(width: 6),
                _AttachmentMiniTag(attachment: candidate.attachment),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class _MiniTag extends StatelessWidget {
  const _MiniTag({required this.label, this.outlined = false});
  final String label;
  final bool outlined;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(
        color: outlined ? Colors.transparent : cs.surfaceContainer,
        borderRadius: BorderRadius.circular(5),
        border: outlined ? Border.all(color: cs.outlineVariant) : null,
      ),
      child: Text(label, style: TextStyle(fontSize: 11, fontWeight: FontWeight.w500, color: cs.onSurfaceVariant)),
    );
  }
}

class _AttachmentMiniTag extends StatelessWidget {
  const _AttachmentMiniTag({required this.attachment});
  final CandidateAttachmentInfo attachment;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final warnColor = isDark ? const Color(0xFFF5A524) : const Color(0xFFC97A0A);

    return switch (attachment.displayKind) {
      AttachmentDisplayKind.pdf => Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.picture_as_pdf_rounded, size: 12, color: cs.primary),
            const SizedBox(width: 3),
            Text(l.recruitingAttPdf, style: TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: cs.primary)),
          ],
        ),
      AttachmentDisplayKind.image => Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.image_outlined, size: 12, color: cs.primary),
            const SizedBox(width: 3),
            Text(l.recruitingAttImage, style: TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: cs.primary)),
          ],
        ),
      AttachmentDisplayKind.word => Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.description_outlined, size: 12, color: warnColor),
            const SizedBox(width: 3),
            Text(l.recruitingAttWord, style: TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: warnColor)),
          ],
        ),
      AttachmentDisplayKind.none => Text(
          l.recruitingAttOnlineOnly,
          style: TextStyle(fontSize: 11, fontWeight: FontWeight.w500, color: cs.outline),
        ),
    };
  }
}

/// Shared AI score + decision pill used across Screen 1 and Screen 3.
class RecruitingScorePill extends StatelessWidget {
  const RecruitingScorePill({super.key, required this.score, required this.decision});

  final int? score;
  final String? decision;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final d = (decision ?? '').toLowerCase();
    final (Color bg, Color fg, String verdictText) = switch (d) {
      'recommend' => (
          isDark ? const Color(0x2434D399) : const Color(0xFFE7F7EE),
          isDark ? const Color(0xFF6EE7B7) : const Color(0xFF15733D),
          l.recruitingDecisionRecommend,
        ),
      'review' => (
          isDark ? const Color(0x26F5A524) : const Color(0xFFFEF4E2),
          isDark ? const Color(0xFFFCD34D) : const Color(0xFF9A5B06),
          l.recruitingDecisionReview,
        ),
      'reject' => (
          cs.surfaceContainerHigh,
          cs.onSurfaceVariant,
          l.recruitingDecisionReject,
        ),
      _ => (
          cs.surfaceContainer,
          cs.onSurfaceVariant,
          l.recruitingDecisionUnrated,
        ),
    };
    final label = score != null ? '$score $verdictText' : verdictText;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
      decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(999)),
      child: Text(
        label,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(
          fontSize: 11,
          fontWeight: FontWeight.w600,
          color: fg,
          fontFeatures: const [FontFeature.tabularFigures()],
        ),
      ),
    );
  }
}

/// Shared Calibration / Push status badge used across Screen 1 and Screen 3.
class RecruitingStatusBadge extends StatelessWidget {
  const RecruitingStatusBadge({super.key, required this.candidate});

  final RecruitingCandidateCard candidate;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final isDark = Theme.of(context).brightness == Brightness.dark;

    final zh = Localizations.localeOf(context).languageCode == 'zh';
    final zy = candidate.zhiyuScreening;
    Color bg;
    Color fg;
    String text;
    if (candidate.pushState.isUnknownLocked) {
      bg = isDark ? const Color(0x26F5A524) : const Color(0xFFFEF4E2);
      fg = isDark ? const Color(0xFFFCD34D) : const Color(0xFF9A5B06);
      text = l.recruitingBadgeUnknownLocked;
    } else if (zy != null) {
      (bg, fg, text) = zhiyuScreeningBadgeStyle(context, zy.aggregatedStatus);
    } else if (candidate.pushState.isAutoPushed) {
      bg = isDark ? const Color(0x2434D399) : const Color(0xFFE7F7EE);
      fg = isDark ? const Color(0xFF6EE7B7) : const Color(0xFF15733D);
      text = zh ? '已自动推知遇' : 'Auto-pushed';
    } else if (candidate.pushState.isSucceeded) {
      bg = cs.primaryContainer;
      fg = cs.onPrimaryContainer;
      text = l.recruitingBadgePushed;
    } else if (candidate.pushState.isAutoPushFailed) {
      bg = cs.errorContainer;
      fg = cs.onErrorContainer;
      text = zh ? '自动推失败' : 'Auto-push failed';
    } else if (candidate.isAligned) {
      bg = isDark ? const Color(0x2434D399) : const Color(0xFFE7F7EE);
      fg = isDark ? const Color(0xFF6EE7B7) : const Color(0xFF15733D);
      text = l.recruitingBadgeAgreed;
    } else if (candidate.isRejectedByHuman) {
      bg = cs.errorContainer;
      fg = cs.onErrorContainer;
      text = l.recruitingBadgeRejected;
    } else if (candidate.isRescued) {
      bg = cs.primaryContainer;
      fg = cs.onPrimaryContainer;
      text = l.recruitingBadgeRescued;
    } else {
      bg = cs.surfaceContainer;
      fg = cs.onSurfaceVariant;
      text = l.recruitingBadgeUncalibrated;
    }

    return Container(
      constraints: const BoxConstraints(maxWidth: 118),
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(6)),
      child: Text(
        text,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w600, color: fg),
      ),
    );
  }
}

/// Shared 4-state semantic style matching Gemini UI Spec §2.1 & §2.2.
(Color bg, Color fg, String label) zhiyuScreeningBadgeStyle(BuildContext context, String status) {
  final l = AppLocalizations.of(context);
  final isDark = Theme.of(context).brightness == Brightness.dark;
  return switch (status) {
    'interview' => (
        isDark ? const Color(0x2134D399) : const Color(0x1715803D),
        isDark ? const Color(0xFF34D399) : const Color(0xFF15803D),
        l.recruitingZhiyuInterview,
      ),
    'reject' => (
        isDark ? const Color(0x24F87171) : const Color(0x17C81E1E),
        isDark ? const Color(0xFFF87171) : const Color(0xFFC81E1E),
        l.recruitingZhiyuReject,
      ),
    'hold' => (
        isDark ? const Color(0x24FBBF24) : const Color(0x1AB45309),
        isDark ? const Color(0xFFFBBF24) : const Color(0xFFB45309),
        l.recruitingZhiyuHold,
      ),
    _ => (
        isDark ? const Color(0x249CA3AF) : const Color(0x145F6675),
        isDark ? const Color(0xFF9CA3AF) : const Color(0xFF5F6675),
        l.recruitingZhiyuPending,
      ),
  };
}

class _BatchesPaginationFooter extends StatelessWidget {
  const _BatchesPaginationFooter({
    required this.loadingMore,
    required this.remaining,
    required this.onLoadMore,
  });

  final bool loadingMore;
  final int remaining;
  final VoidCallback onLoadMore;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    if (loadingMore) {
      return Padding(
        key: const Key('recruiting_loading_more_indicator'),
        padding: const EdgeInsets.symmetric(vertical: 16),
        child: Row(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            const SizedBox(
              width: 16,
              height: 16,
              child: CircularProgressIndicator(strokeWidth: 2),
            ),
            const SizedBox(width: 8),
            Text(
              l.recruitingLoadingMore,
              style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant),
            ),
          ],
        ),
      );
    }
    return Padding(
      padding: const EdgeInsets.only(top: 12, bottom: 8),
      child: SizedBox(
        height: 44,
        child: OutlinedButton(
          key: const Key('recruiting_load_more_btn'),
          onPressed: onLoadMore,
          child: Text(
            l.recruitingLoadMoreBatches(remaining),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ),
      ),
    );
  }
}

class _EmptyMatchesCard extends StatelessWidget {
  const _EmptyMatchesCard({
    required this.hasFilters,
    this.loggedOutSlot,
    required this.onReset,
    required this.onRefresh,
  });

  final bool hasFilters;
  final MobileAccountFilterSlot? loggedOutSlot;
  final VoidCallback onReset;
  final VoidCallback onRefresh;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final warnBg = isDark ? const Color(0x26F5A524) : const Color(0xFFFEF4E2);
    final warnFg = isDark ? const Color(0xFFF5A524) : const Color(0xFFC97A0A);
    final isLoggedOut = loggedOutSlot != null;
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          children: [
            Container(
              width: 48,
              height: 48,
              decoration: BoxDecoration(
                color: isLoggedOut ? warnBg : cs.primaryContainer,
                borderRadius: BorderRadius.circular(kRadius),
              ),
              child: Icon(
                isLoggedOut ? Icons.qr_code_scanner_rounded : Icons.search_off_rounded,
                color: isLoggedOut ? warnFg : cs.primary,
                size: 24,
              ),
            ),
            const SizedBox(height: 12),
            Text(
              isLoggedOut
                  ? l.recruitingAccountLoggedOutEmptyTitle(loggedOutSlot!.fullLabel)
                  : (hasFilters ? l.recruitingEmptyFilterTitle : l.recruitingEmptyBatchesTitle),
              style: tt.titleMedium,
              textAlign: TextAlign.center,
            ),
            const SizedBox(height: 6),
            Text(
              isLoggedOut
                  ? l.recruitingAccountLoggedOutEmptyBody
                  : (hasFilters ? l.recruitingEmptyFilterBody : l.recruitingEmptyBatchesBody),
              style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant),
              textAlign: TextAlign.center,
            ),
            const SizedBox(height: 16),
            Row(
              children: [
                if (hasFilters) ...[
                  Expanded(
                    child: FilledButton(onPressed: onReset, child: Text(l.recruitingResetFilters)),
                  ),
                  const SizedBox(width: 8),
                ],
                Expanded(
                  child: OutlinedButton(onPressed: onRefresh, child: Text(l.recruitingRefreshBatches)),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class _StateCardScroll extends StatelessWidget {
  const _StateCardScroll({
    required this.icon,
    required this.iconBg,
    required this.iconFg,
    required this.title,
    required this.body,
    required this.primaryLabel,
    required this.onPrimary,
    this.secondaryLeftLabel,
    this.onSecondaryLeft,
    this.secondaryRightLabel,
    this.onSecondaryRight,
    this.footer,
  });

  final IconData icon;
  final Color iconBg;
  final Color iconFg;
  final String title;
  final String body;
  final String primaryLabel;
  final VoidCallback onPrimary;
  final String? secondaryLeftLabel;
  final VoidCallback? onSecondaryLeft;
  final String? secondaryRightLabel;
  final VoidCallback? onSecondaryRight;
  final Widget? footer;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    return SingleChildScrollView(
      padding: const EdgeInsets.fromLTRB(18, 28, 18, 28),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Card(
            child: Padding(
              padding: const EdgeInsets.all(22),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Center(
                    child: Container(
                      width: 48,
                      height: 48,
                      decoration: BoxDecoration(color: iconBg, borderRadius: BorderRadius.circular(kRadius)),
                      child: Icon(icon, size: 24, color: iconFg),
                    ),
                  ),
                  const SizedBox(height: 12),
                  Text(title, style: tt.titleMedium, textAlign: TextAlign.center),
                  const SizedBox(height: 8),
                  Text(
                    body,
                    style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant, height: 1.55),
                    textAlign: TextAlign.center,
                  ),
                  const SizedBox(height: 18),
                  FilledButton(
                    onPressed: onPrimary,
                    child: Text(primaryLabel, textAlign: TextAlign.center),
                  ),
                  if (secondaryLeftLabel != null || secondaryRightLabel != null) ...[
                    const SizedBox(height: 8),
                    Row(
                      children: [
                        if (secondaryLeftLabel != null)
                          Expanded(
                            child: OutlinedButton(onPressed: onSecondaryLeft, child: Text(secondaryLeftLabel!)),
                          ),
                        if (secondaryLeftLabel != null && secondaryRightLabel != null) const SizedBox(width: 8),
                        if (secondaryRightLabel != null)
                          Expanded(
                            child: OutlinedButton(onPressed: onSecondaryRight, child: Text(secondaryRightLabel!)),
                          ),
                      ],
                    ),
                  ],
                ],
              ),
            ),
          ),
          ?footer,
        ],
      ),
    );
  }
}
