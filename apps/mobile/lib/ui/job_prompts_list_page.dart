import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/job_prompt_models.dart';
import '../core/recruiting_models.dart';
import '../l10n/app_localizations.dart';
import '../state/job_prompts_state.dart';
import '../state/providers.dart';
import '../state/recruiting_state.dart';
import 'job_prompt_detail_page.dart';
import 'recruiting_batches_view.dart';
import 'theme.dart';

/// Screen A: Mobile Job Prompts List Page (Navigator.push hides bottom 5-tab bar).
class JobPromptsListPage extends ConsumerStatefulWidget {
  const JobPromptsListPage({super.key});

  @override
  ConsumerState<JobPromptsListPage> createState() => _JobPromptsListPageState();
}

class _JobPromptsListPageState extends ConsumerState<JobPromptsListPage> {
  final TextEditingController _searchCtrl = TextEditingController();

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) {
        unawaited(ref.read(jobPromptsProvider.notifier).ensureFullLoaded());
      }
    });
  }

  @override
  void dispose() {
    _searchCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final zh = Localizations.localeOf(context).languageCode == 'zh';

    final state = ref.watch(jobPromptsProvider);
    final notifier = ref.read(jobPromptsProvider.notifier);
    final activeComp = ref.watch(computersProvider.select((c) => c.value?.active));
    final api = ref.watch(recruitingApiProvider);
    final isOffline = api == null;

    if (_searchCtrl.text != state.filter.q) {
      _searchCtrl.value = TextEditingValue(
        text: state.filter.q,
        selection: TextSelection.collapsed(offset: state.filter.q.length),
      );
    }

    return Scaffold(
      key: const Key('job_prompts_list_page'),
      backgroundColor: cs.surface,
      appBar: AppBar(
        toolbarHeight: 48,
        centerTitle: true,
        title: Text(l.jobPromptsTitle, style: tt.titleMedium),
        actions: [
          IconButton(
            key: const Key('job_prompts_refresh_btn'),
            tooltip: l.retry,
            icon: state.loading
                ? const SizedBox(
                    width: 18,
                    height: 18,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : const Icon(Icons.refresh_rounded, size: 21),
            onPressed: (state.loading || isOffline) ? null : () => unawaited(notifier.refresh()),
          ),
        ],
      ),
      body: _buildBody(context, l, cs, tt, isDark, zh, state, notifier, activeComp?.name, isOffline),
    );
  }

  Widget _buildBody(
    BuildContext context,
    AppLocalizations l,
    ColorScheme cs,
    TextTheme tt,
    bool isDark,
    bool zh,
    JobPromptsState state,
    JobPromptsNotifier notifier,
    String? compName,
    bool isOffline,
  ) {
    // Edge State 1: Legacy Desktop plugin lacking `job_prompts` feature
    if (state.unsupportedLegacyDesktop) {
      return SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(18, 28, 18, 28),
        child: Card(
          key: const Key('job_prompts_upgrade_card'),
          child: Padding(
            padding: const EdgeInsets.all(22),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Center(
                  child: Container(
                    width: 48,
                    height: 48,
                    decoration: BoxDecoration(
                      color: cs.primaryContainer,
                      borderRadius: BorderRadius.circular(kRadius),
                    ),
                    child: Icon(Icons.system_update_alt_rounded, size: 24, color: cs.primary),
                  ),
                ),
                const SizedBox(height: 12),
                Text(l.jobPromptsUpgradeTitle, style: tt.titleMedium, textAlign: TextAlign.center),
                const SizedBox(height: 8),
                Text(
                  l.jobPromptsUpgradeBody(compName ?? l.computers),
                  style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant, height: 1.55),
                  textAlign: TextAlign.center,
                ),
                const SizedBox(height: 18),
                FilledButton(
                  onPressed: () {
                    ref.read(recruitingSegmentProvider.notifier).select(RecruitingSegment.zhiyu);
                    Navigator.of(context).pop();
                  },
                  child: Text(l.recruitingGoZhiyuShort),
                ),
                const SizedBox(height: 8),
                Row(
                  children: [
                    Expanded(
                      child: OutlinedButton(
                        onPressed: () => Navigator.of(context).maybePop(),
                        child: Text(l.zhiyuNavBack),
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: OutlinedButton(
                        onPressed: isOffline ? null : () => unawaited(notifier.refresh()),
                        child: Text(l.retry),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
      );
    }

    // Loading first time
    if (state.loading && !state.loadedOnce && state.entries.isEmpty) {
      return Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const CircularProgressIndicator(),
            const SizedBox(height: 14),
            Text(l.loading, style: tt.bodyMedium?.copyWith(color: cs.onSurfaceVariant)),
          ],
        ),
      );
    }

    final warnBg = isDark ? const Color(0x26F5A524) : const Color(0xFFFEF4E2);
    final warnFg = isDark ? const Color(0xFFFCD34D) : const Color(0xFF9A5B06);
    final fallbackUpdatedAt = state.entries
        .map((e) => e.updatedAt)
        .whereType<String>()
        .where((s) => s.trim().isNotEmpty)
        .firstOrNull;
    final syncedTime = _formatShortTime(state.lastSyncedAt ?? fallbackUpdatedAt);
    final accountSlots = state.accountFilterSlots(zh: zh);
    final filtered = state.entries.where(state.filter.matches).toList(growable: false);

    return Column(
      children: [
        if (isOffline)
          Container(
            key: const Key('job_prompts_offline_banner'),
            width: double.infinity,
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
            color: warnBg,
            child: Row(
              children: [
                Icon(Icons.cloud_off_rounded, size: 15, color: warnFg),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    syncedTime != null
                        ? l.jobPromptsOfflineBanner(syncedTime)
                        : l.jobPromptsOfflineBannerNoTime,
                    style: TextStyle(fontSize: 12, fontWeight: FontWeight.w500, color: warnFg),
                  ),
                ),
              ],
            ),
          ),
        // Compact Search + Single-row Chips (strictly 360px zero-overflow)
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 10),
          child: Column(
            children: [
              SizedBox(
                height: 38,
                child: TextField(
                  key: const Key('job_prompts_search_input'),
                  controller: _searchCtrl,
                  textInputAction: TextInputAction.search,
                  onChanged: (v) => notifier.updateFilter(state.filter.copyWith(q: v)),
                  style: const TextStyle(fontSize: 13.5),
                  decoration: InputDecoration(
                    hintText: l.jobPromptsSearchHint,
                    contentPadding: const EdgeInsets.symmetric(horizontal: 10, vertical: 0),
                    prefixIcon: Icon(Icons.search_rounded, size: 17, color: cs.outline),
                    prefixIconConstraints: const BoxConstraints(minWidth: 34, minHeight: 34),
                    suffixIcon: state.filter.q.isNotEmpty
                        ? IconButton(
                            padding: EdgeInsets.zero,
                            constraints: const BoxConstraints(minWidth: 30, minHeight: 30),
                            icon: Icon(Icons.close_rounded, size: 16, color: cs.outline),
                            onPressed: () => notifier.updateFilter(state.filter.copyWith(q: '')),
                          )
                        : null,
                  ),
                ),
              ),
              const SizedBox(height: 8),
              // Row 1: Status Chips
              SizedBox(
                height: 30,
                child: ListView(
                  scrollDirection: Axis.horizontal,
                  children: [
                    _PillChip(
                      key: const Key('jp_filter_all'),
                      label: l.jobPromptsFilterAll,
                      active: state.filter.status == JobPromptsStatusFilter.all,
                      onTap: () => notifier.updateFilter(
                        state.filter.copyWith(status: JobPromptsStatusFilter.all),
                      ),
                    ),
                    const SizedBox(width: 6),
                    _PillChip(
                      key: const Key('jp_filter_needs_attention'),
                      label: state.summary.needsAttentionCount > 0
                          ? '${l.jobPromptsFilterNeedsAttention} ${state.summary.needsAttentionCount}'
                          : l.jobPromptsFilterNeedsAttention,
                      active: state.filter.status == JobPromptsStatusFilter.needsAttention,
                      warnAccent: state.summary.needsAttentionCount > 0,
                      onTap: () => notifier.updateFilter(
                        state.filter.copyWith(
                          status: state.filter.status == JobPromptsStatusFilter.needsAttention
                              ? JobPromptsStatusFilter.all
                              : JobPromptsStatusFilter.needsAttention,
                        ),
                      ),
                    ),
                    const SizedBox(width: 6),
                    _PillChip(
                      key: const Key('jp_filter_calibrating'),
                      label: l.jobPromptsFilterCalibrating,
                      active: state.filter.status == JobPromptsStatusFilter.calibrating,
                      onTap: () => notifier.updateFilter(
                        state.filter.copyWith(
                          status: state.filter.status == JobPromptsStatusFilter.calibrating
                              ? JobPromptsStatusFilter.all
                              : JobPromptsStatusFilter.calibrating,
                        ),
                      ),
                    ),
                    const SizedBox(width: 6),
                    _PillChip(
                      key: const Key('jp_filter_calibrated'),
                      label: l.jobPromptsFilterCalibrated,
                      active: state.filter.status == JobPromptsStatusFilter.calibrated,
                      onTap: () => notifier.updateFilter(
                        state.filter.copyWith(
                          status: state.filter.status == JobPromptsStatusFilter.calibrated
                              ? JobPromptsStatusFilter.all
                              : JobPromptsStatusFilter.calibrated,
                        ),
                      ),
                    ),
                    const SizedBox(width: 6),
                    _PillChip(
                      key: const Key('jp_filter_offline'),
                      label: l.jobPromptsFilterOffline,
                      active: state.filter.status == JobPromptsStatusFilter.offline,
                      onTap: () => notifier.updateFilter(
                        state.filter.copyWith(
                          status: state.filter.status == JobPromptsStatusFilter.offline
                              ? JobPromptsStatusFilter.all
                              : JobPromptsStatusFilter.offline,
                        ),
                      ),
                    ),
                    if (state.filter.hasActiveFilters) ...[
                      const SizedBox(width: 6),
                      _PillChip(
                        label: l.recruitingResetFiltersShort,
                        active: false,
                        accentOutline: true,
                        onTap: notifier.resetFilters,
                      ),
                    ],
                  ],
                ),
              ),
              // Row 2: Enabled Platform Chips (disabled platforms physically omitted!)
              if (state.enabledPlatforms.length > 1) ...[
                const SizedBox(height: 6),
                SizedBox(
                  key: const Key('jp_platform_chip_row'),
                  height: 30,
                  child: ListView(
                    scrollDirection: Axis.horizontal,
                    children: [
                      _PillChip(
                        key: const Key('jp_plat_all'),
                        label: l.jobPromptsAllPlatforms,
                        active: state.filter.platform.isEmpty,
                        onTap: () => notifier.updateFilter(
                          state.filter.copyWith(platform: '', accountScope: ''),
                        ),
                      ),
                      const SizedBox(width: 6),
                      for (final p in state.enabledPlatforms) ...[
                        _PillChip(
                          key: Key('jp_plat_$p'),
                          label: platformDisplayLabel(p, zh: zh),
                          active: state.filter.platform == p,
                          onTap: () {
                            final nextPlat = state.filter.platform == p ? '' : p;
                            final keepAcc = nextPlat.isEmpty ||
                                state.filter.accountScope.isEmpty ||
                                state.filter.accountScope.startsWith('$nextPlat:');
                            notifier.updateFilter(
                              state.filter.copyWith(
                                platform: nextPlat,
                                accountScope: keepAcc ? state.filter.accountScope : '',
                              ),
                            );
                          },
                        ),
                        const SizedBox(width: 6),
                      ],
                    ],
                  ),
                ),
              ],
              // Row 3: Multi-account chips (0px hidden in single-account mode!)
              if (accountSlots.isNotEmpty) ...[
                const SizedBox(height: 6),
                SizedBox(
                  key: const Key('jp_account_chip_row'),
                  height: 30,
                  child: ListView(
                    scrollDirection: Axis.horizontal,
                    children: [
                      _PillChip(
                        label: l.recruitingAllAccounts,
                        active: state.filter.accountScope.isEmpty,
                        onTap: () => notifier.updateFilter(state.filter.copyWith(accountScope: '')),
                      ),
                      const SizedBox(width: 6),
                      for (final slot in accountSlots) ...[
                        _PillChip(
                          key: Key('jp_acc_${slot.scopeKey}'),
                          label: state.filter.platform.isNotEmpty
                              ? '${slot.isDefault ? '● ' : '○ '}${slot.displayName} ${slot.count}'
                              : '${slot.isDefault ? '● ' : '○ '}${slot.fullLabel} ${slot.count}',
                          active: state.filter.accountScope == slot.scopeKey,
                          onTap: () => notifier.updateFilter(
                            state.filter.copyWith(
                              accountScope: state.filter.accountScope == slot.scopeKey
                                  ? ''
                                  : slot.scopeKey,
                            ),
                          ),
                        ),
                        const SizedBox(width: 6),
                      ],
                    ],
                  ),
                ),
              ],
            ],
          ),
        ),
        Expanded(
          child: RefreshIndicator(
            onRefresh: isOffline ? () async {} : notifier.refresh,
            child: filtered.isEmpty
                ? ListView(
                    physics: const AlwaysScrollableScrollPhysics(),
                    padding: const EdgeInsets.fromLTRB(16, 18, 16, 28),
                    children: [
                      Card(
                        child: Padding(
                          padding: const EdgeInsets.all(24),
                          child: Column(
                            children: [
                              Icon(Icons.tune_rounded, size: 32, color: cs.outline),
                              const SizedBox(height: 10),
                              Text(l.jobPromptsEmptyTitle, style: tt.titleMedium, textAlign: TextAlign.center),
                              const SizedBox(height: 6),
                              Text(
                                l.jobPromptsEmptyBody,
                                style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant),
                                textAlign: TextAlign.center,
                              ),
                              if (state.filter.hasActiveFilters) ...[
                                const SizedBox(height: 14),
                                FilledButton(
                                  onPressed: notifier.resetFilters,
                                  child: Text(l.recruitingResetFilters),
                                ),
                              ],
                            ],
                          ),
                        ),
                      ),
                    ],
                  )
                : ListView(
                    physics: const AlwaysScrollableScrollPhysics(),
                    padding: const EdgeInsets.fromLTRB(16, 2, 16, 28),
                    children: [
                      Group(
                        margin: EdgeInsets.zero,
                        indent: 14,
                        children: [
                          for (final entry in filtered)
                            _JobPromptListRow(
                              entry: entry,
                              configuredAccounts: state.configuredAccounts,
                              multiAccount: entry.isScopedAccount && state.isPlatformMultiAccount(entry.platform),
                              zh: zh,
                              onTap: () => Navigator.of(context).push(
                                MaterialPageRoute<void>(
                                  builder: (_) => JobPromptDetailPage(
                                    initialEntry: entry,
                                    isOfflineSnapshot: isOffline,
                                    snapshotSyncedAt: state.lastSyncedAt,
                                  ),
                                ),
                              ),
                            ),
                        ],
                      ),
                    ],
                  ),
          ),
        ),
      ],
    );
  }

  String? _formatShortTime(String? iso) {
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

class _JobPromptListRow extends StatelessWidget {
  const _JobPromptListRow({
    required this.entry,
    required this.configuredAccounts,
    required this.multiAccount,
    required this.zh,
    required this.onTap,
  });

  final MobileJobPromptEntry entry;
  final Map<String, List<ConfiguredAccountProjection>> configuredAccounts;
  final bool multiAccount;
  final bool zh;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final okBg = isDark ? const Color(0x2434D399) : const Color(0xFFE7F7EE);
    final okFg = isDark ? const Color(0xFF6EE7B7) : const Color(0xFF15733D);
    final warnBg = isDark ? const Color(0x26F5A524) : const Color(0xFFFEF4E2);
    final warnFg = isDark ? const Color(0xFFFCD34D) : const Color(0xFF9A5B06);

    final (Color stBg, Color stFg, String stLabel) = entry.isMissingPrompt
        ? (cs.errorContainer, cs.onErrorContainer, l.jobPromptsStatusMissing)
        : switch (entry.calibrationStatus) {
            'calibrated' => (okBg, okFg, l.jobPromptsStatusCalibrated),
            'calibrating' => (warnBg, warnFg, l.jobPromptsStatusCalibrating),
            _ => (cs.surfaceContainer, cs.onSurfaceVariant, l.jobPromptsStatusDraft),
          };

    final Color qualityColor;
    final String qualityText;
    if (entry.duplicateConflict.hasBlockingConflict) {
      qualityColor = cs.error;
      qualityText = '⚠ ${l.jobPromptsConflictBadge}';
    } else if (entry.isMissingPrompt) {
      qualityColor = cs.error;
      qualityText = '✕ ${l.jobPromptsQualityMissing}';
    } else if (!entry.quality.isComplete) {
      qualityColor = warnFg;
      final suffix = !entry.quality.hasExclusionCriteria
          ? (zh ? ' · 缺排除红线' : ' · No exclusions')
          : (!entry.quality.hasCoreRequirements
              ? (zh ? ' · 缺核心要求' : ' · No core reqs')
              : '');
      qualityText = '⚠ ${l.jobPromptsQualityIncomplete(entry.quality.effectiveCharCount)}$suffix';
    } else {
      qualityColor = okFg;
      qualityText = '✓ ${l.jobPromptsQualityOk(entry.quality.effectiveCharCount)}';
    }

    final lifeLabel = switch (entry.jobStatus) {
      'active' => l.jobPromptsLifecycleActive,
      'offline' => l.jobPromptsLifecycleOffline,
      _ => l.jobPromptsLifecycleUnknown,
    };

    return InkWell(
      key: Key('jp_row_${entry.entryKey}'),
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 13),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            // Line 1: Job Title + Status Pill + Version
            Row(
              children: [
                Expanded(
                  child: Row(
                    children: [
                      Flexible(
                        child: Text(
                          entry.jobTitle,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 15,
                            fontWeight: FontWeight.w600,
                            color: entry.isOffline ? cs.onSurfaceVariant : cs.onSurface,
                          ),
                        ),
                      ),
                      if (entry.shortJobIdSuffix.isNotEmpty) ...[
                        const SizedBox(width: 5),
                        Text(
                          entry.shortJobIdSuffix,
                          style: TextStyle(
                            fontSize: 11,
                            color: cs.outline,
                            fontFeatures: const [FontFeature.tabularFigures()],
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
                const SizedBox(width: 6),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                  decoration: BoxDecoration(color: stBg, borderRadius: BorderRadius.circular(6)),
                  child: Text(
                    stLabel,
                    style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w600, color: stFg),
                  ),
                ),
                if (entry.version > 0) ...[
                  const SizedBox(width: 5),
                  Text(
                    'v${entry.version}',
                    style: TextStyle(
                      fontSize: 11,
                      fontWeight: FontWeight.w600,
                      color: cs.onSurfaceVariant,
                      fontFeatures: const [FontFeature.tabularFigures()],
                    ),
                  ),
                ],
              ],
            ),
            const SizedBox(height: 5),
            // Line 2: Item #803 Completeness Diagnostics
            Text(
              qualityText,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: 12.5,
                fontWeight: FontWeight.w500,
                color: qualityColor,
                fontFeatures: const [FontFeature.tabularFigures()],
              ),
            ),
            const SizedBox(height: 6),
            // Line 3: Account/Platform badge + Lifecycle + Read-only AutoPush + AI Feedback tag
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Expanded(
                  child: Wrap(
                    spacing: 5,
                    runSpacing: 4,
                    children: [
                      if (entry.isScopedAccount && entry.platform != 'all')
                        MobileAccountBadge(
                          platform: entry.platform,
                          accountId: entry.accountId,
                          accountLabel: entry.accountLabel,
                          accountName: entry.accountName,
                          accountDisplayName: entry.accountDisplayName,
                          configuredAccounts: configuredAccounts,
                          multiAccount: multiAccount,
                          zh: zh,
                          compact: true,
                        )
                      else if (entry.platforms.isNotEmpty)
                        _SmallMetaBadge(
                          label: entry.platforms.map((p) => platformDisplayLabel(p, zh: zh)).join(' · '),
                        ),
                      _SmallMetaBadge(label: lifeLabel, outlined: true),
                      if (entry.autoPushReadOnly?.enabled == true)
                        _SmallMetaBadge(
                          label: l.jobPromptsAutoPushBadge,
                          bg: cs.primaryContainer,
                          fg: cs.onPrimaryContainer,
                        ),
                    ],
                  ),
                ),
                if (entry.feedbackSummary.totalCount > 0) ...[
                  const SizedBox(width: 6),
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                    decoration: BoxDecoration(
                      color: cs.primaryContainer,
                      borderRadius: BorderRadius.circular(6),
                    ),
                    child: Text(
                      l.jobPromptsFeedbackReadyTag(entry.feedbackSummary.totalCount),
                      style: TextStyle(
                        fontSize: 10.5,
                        fontWeight: FontWeight.w600,
                        color: cs.onPrimaryContainer,
                        fontFeatures: const [FontFeature.tabularFigures()],
                      ),
                    ),
                  ),
                ],
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class _SmallMetaBadge extends StatelessWidget {
  const _SmallMetaBadge({required this.label, this.outlined = false, this.bg, this.fg});

  final String label;
  final bool outlined;
  final Color? bg;
  final Color? fg;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(
        color: bg ?? (outlined ? Colors.transparent : cs.surfaceContainer),
        borderRadius: BorderRadius.circular(5),
        border: outlined ? Border.all(color: cs.outlineVariant) : null,
      ),
      child: Text(
        label,
        style: TextStyle(
          fontSize: 10.5,
          fontWeight: FontWeight.w500,
          color: fg ?? cs.onSurfaceVariant,
        ),
      ),
    );
  }
}

class _PillChip extends StatelessWidget {
  const _PillChip({
    super.key,
    required this.label,
    required this.active,
    required this.onTap,
    this.accentOutline = false,
    this.warnAccent = false,
  });

  final String label;
  final bool active;
  final VoidCallback onTap;
  final bool accentOutline;
  final bool warnAccent;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final warnFg = isDark ? const Color(0xFFFCD34D) : const Color(0xFF9A5B06);
    final warnBg = isDark ? const Color(0x26F5A524) : const Color(0xFFFEF4E2);
    final warnBorder = isDark ? const Color(0x66F5A524) : const Color(0x66C97A0A);

    final bg = active
        ? cs.primary
        : (warnAccent ? warnBg : cs.surfaceContainerLowest);
    final border = active
        ? cs.primary
        : (accentOutline ? cs.primary : (warnAccent ? warnBorder : cs.outlineVariant));
    final fg = active
        ? cs.onPrimary
        : (accentOutline ? cs.primary : (warnAccent ? warnFg : cs.onSurfaceVariant));

    return Material(
      color: bg,
      shape: StadiumBorder(side: BorderSide(color: border)),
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
                color: fg,
                fontFeatures: const [FontFeature.tabularFigures()],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
