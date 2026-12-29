import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../auth/oneid_auth.dart';
import '../core/recruiting_api.dart';
import '../core/recruiting_models.dart';
import '../l10n/app_localizations.dart';
import '../state/providers.dart';
import '../state/recruiting_state.dart';
import 'beisen_ai_phone_detail_page.dart';
import 'computers_page.dart';
import 'theme.dart';

/// Mobile Tab 2 -> `AI 电话` segment (STRICTLY read-only + idempotent readback; ZERO dial buttons!).
///
/// Covers all 4 edge states (401/403 revoked, computer offline graceful degradation with `lastSyncedAt`
/// and 1-tap `去「知遇」查看（24×7 可用）`, 501 legacy desktop upgrade, empty) + online 3-cell KPI bar,
/// filter chips, pull-to-refresh, and iOS Group rounded `14px` 3-line cards.
class BeisenAiPhoneView extends ConsumerStatefulWidget {
  const BeisenAiPhoneView({super.key});

  @override
  ConsumerState<BeisenAiPhoneView> createState() => _BeisenAiPhoneViewState();
}

class _BeisenAiPhoneViewState extends ConsumerState<BeisenAiPhoneView> {
  bool _showOfflineCached = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) {
        unawaited(ref.read(beisenAiPhoneProvider.notifier).ensureRemoteSynced());
      }
    });
  }

  void _openDetail(BeisenPhoneCallItem item, {bool isOfflineSnapshot = false}) {
    unawaited(
      Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => BeisenAiPhoneDetailPage(
            initialItem: item,
            isOfflineSnapshot: isOfflineSnapshot,
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final conn = ref.watch(connectionProvider);
    final activeComp = ref.watch(computersProvider.select((c) => c.value?.active));
    final state = ref.watch(beisenAiPhoneProvider);
    final notifier = ref.read(beisenAiPhoneProvider.notifier);

    final err = state.error;

    // Edge State 1: 401/403 revoked or OneID session expired
    if (err != null &&
        (err.kind == RecruitingErrorKind.oneIdSessionRequired ||
            err.kind == RecruitingErrorKind.deviceUnauthorized ||
            err.kind == RecruitingErrorKind.forbidden)) {
      return _PhoneEdgeCardScroll(
        cardKey: const Key('beisen_phone_revoked_card'),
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

    // Edge State 2: Paired Computer Offline -> Graceful Degradation Card + 1-tap switch to 24x7 Zhiyu!
    final isOffline = (conn.hasError && !conn.isLoading) ||
        (!conn.isLoading && conn.value == null) ||
        err?.kind == RecruitingErrorKind.unreachable;
    if (isOffline) {
      final compName = activeComp?.name ?? l.computers;
      final warnBg = isDark ? const Color(0x26F5A524) : const Color(0xFFFEF4E2);
      final warnFg = isDark ? const Color(0xFFF5A524) : const Color(0xFFC97A0A);
      final syncLine = state.lastSyncedAt != null && state.lastSyncedAt!.isNotEmpty
          ? l.aiPhoneOfflineLastSynced(_formatShortTime(state.lastSyncedAt!))
          : l.aiPhoneOfflineNeverSynced;

      return SingleChildScrollView(
        key: const Key('beisen_phone_offline_card'),
        padding: const EdgeInsets.fromLTRB(16, 20, 16, 28),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Card(
              child: Padding(
                padding: const EdgeInsets.all(20),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Center(
                      child: Container(
                        width: 48,
                        height: 48,
                        decoration: BoxDecoration(color: warnBg, borderRadius: BorderRadius.circular(kRadius)),
                        child: Icon(Icons.desktop_access_disabled_rounded, size: 24, color: warnFg),
                      ),
                    ),
                    const SizedBox(height: 12),
                    Text(l.aiPhoneOfflineTitle(compName), style: tt.titleMedium, textAlign: TextAlign.center),
                    const SizedBox(height: 6),
                    Text(
                      syncLine,
                      style: tt.labelSmall?.copyWith(
                        color: cs.onSurfaceVariant,
                        fontFeatures: const [FontFeature.tabularFigures()],
                      ),
                      textAlign: TextAlign.center,
                    ),
                    const SizedBox(height: 8),
                    Text(
                      l.aiPhoneOfflineBody,
                      style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant, height: 1.55),
                      textAlign: TextAlign.center,
                    ),
                    const SizedBox(height: 18),
                    SizedBox(
                      height: 44,
                      child: FilledButton(
                        key: const Key('beisen_phone_offline_go_zhiyu_btn'),
                        onPressed: () => ref.read(recruitingSegmentProvider.notifier).select(RecruitingSegment.zhiyu),
                        child: Text(l.aiPhoneOfflineGoZhiyuCta, textAlign: TextAlign.center),
                      ),
                    ),
                    const SizedBox(height: 8),
                    SizedBox(
                      height: 44,
                      child: OutlinedButton(
                        key: const Key('beisen_phone_offline_retry_btn'),
                        onPressed: () => unawaited(ref.read(connectionProvider.notifier).reconnect()),
                        child: Text(l.aiPhoneOfflineRetryCta),
                      ),
                    ),
                  ],
                ),
              ),
            ),
            if (state.items.isNotEmpty) ...[
              const SizedBox(height: 12),
              Card(
                child: Column(
                  children: [
                    InkWell(
                      borderRadius: BorderRadius.circular(kRadius),
                      onTap: () => setState(() => _showOfflineCached = !_showOfflineCached),
                      child: Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
                        child: Row(
                          children: [
                            Icon(Icons.history_rounded, size: 17, color: cs.onSurfaceVariant),
                            const SizedBox(width: 8),
                            Expanded(
                              child: Text(
                                l.aiPhoneOfflineCachedHeader(state.items.length),
                                style: tt.labelMedium?.copyWith(color: cs.onSurfaceVariant),
                              ),
                            ),
                            Icon(
                              _showOfflineCached ? Icons.expand_less_rounded : Icons.expand_more_rounded,
                              size: 18,
                              color: cs.outline,
                            ),
                          ],
                        ),
                      ),
                    ),
                    if (_showOfflineCached) ...[
                      Divider(height: 1, color: cs.outlineVariant),
                      for (var i = 0; i < state.items.length; i++) ...[
                        if (i > 0) Divider(height: 1, indent: 14, color: cs.outlineVariant),
                        _BeisenPhoneCallRow(
                          item: state.items[i],
                          onTap: () => _openDetail(state.items[i], isOfflineSnapshot: true),
                        ),
                      ],
                    ],
                  ],
                ),
              ),
            ],
          ],
        ),
      );
    }

    // Edge State 3: Legacy desktop DSH without mobile phone readback bridge (501 or 404 route)
    if (err?.kind == RecruitingErrorKind.bridgeUnavailable || err?.kind == RecruitingErrorKind.notFound) {
      final compName = activeComp?.name ?? l.computers;
      return _PhoneEdgeCardScroll(
        cardKey: const Key('beisen_phone_upgrade_card'),
        icon: Icons.system_update_alt_rounded,
        iconBg: cs.primaryContainer,
        iconFg: cs.primary,
        title: l.aiPhoneUpgradeTitle,
        body: l.aiPhoneUpgradeBody(compName),
        primaryLabel: l.aiPhoneOfflineGoZhiyuCta,
        onPrimary: () => ref.read(recruitingSegmentProvider.notifier).select(RecruitingSegment.zhiyu),
        secondaryLeftLabel: l.recruitingSwitchComputer,
        onSecondaryLeft: () => openComputers(context),
        secondaryRightLabel: l.retry,
        onSecondaryRight: () => unawaited(notifier.refresh()),
      );
    }

    // Initial loading spinner
    if ((conn.isLoading || state.loading) && !state.loadedOnce) {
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

    final filtered = state.filteredItems;

    return RefreshIndicator(
      onRefresh: () => notifier.refresh(sync: true, forceSync: true),
      child: ListView(
        key: const Key('beisen_phone_list_view'),
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(12, 10, 12, 24),
        children: [
          // 1. Compact 3-cell tappable KPI strip (`tabular-nums`)
          Row(
            children: [
              Expanded(
                child: _KpiCell(
                  cellKey: const Key('beisen_phone_kpi_calling'),
                  label: l.aiPhoneKpiCalling,
                  value: state.counts.calling,
                  active: state.filter == BeisenPhoneFilterStatus.calling,
                  accentColor: cs.primary,
                  onTap: () => notifier.setFilter(
                    state.filter == BeisenPhoneFilterStatus.calling
                        ? BeisenPhoneFilterStatus.all
                        : BeisenPhoneFilterStatus.calling,
                  ),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: _KpiCell(
                  cellKey: const Key('beisen_phone_kpi_connected'),
                  label: l.aiPhoneKpiConnected,
                  value: state.counts.connected,
                  active: state.filter == BeisenPhoneFilterStatus.connected,
                  accentColor: isDark ? const Color(0xFF34D399) : const Color(0xFF15803D),
                  onTap: () => notifier.setFilter(
                    state.filter == BeisenPhoneFilterStatus.connected
                        ? BeisenPhoneFilterStatus.all
                        : BeisenPhoneFilterStatus.connected,
                  ),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: _KpiCell(
                  cellKey: const Key('beisen_phone_kpi_unreached'),
                  label: l.aiPhoneKpiUnreached,
                  value: state.counts.unreachedOrUnknown,
                  active: state.filter == BeisenPhoneFilterStatus.unreached,
                  accentColor: isDark ? const Color(0xFFFBBF24) : const Color(0xFFB45309),
                  onTap: () => notifier.setFilter(
                    state.filter == BeisenPhoneFilterStatus.unreached
                        ? BeisenPhoneFilterStatus.all
                        : BeisenPhoneFilterStatus.unreached,
                  ),
                ),
              ),
            ],
          ),

          const SizedBox(height: 10),

          // 2. Single-row horizontal filter chips + compact 09-21 window badge
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(
              children: [
                _FilterChipPill(
                  chipKey: const Key('beisen_phone_chip_all'),
                  label: l.aiPhoneFilterAll,
                  selected: state.filter == BeisenPhoneFilterStatus.all,
                  onTap: () => notifier.setFilter(BeisenPhoneFilterStatus.all),
                ),
                const SizedBox(width: 6),
                _FilterChipPill(
                  chipKey: const Key('beisen_phone_chip_calling'),
                  label: l.aiPhoneFilterCalling,
                  selected: state.filter == BeisenPhoneFilterStatus.calling,
                  onTap: () => notifier.setFilter(BeisenPhoneFilterStatus.calling),
                ),
                const SizedBox(width: 6),
                _FilterChipPill(
                  chipKey: const Key('beisen_phone_chip_connected'),
                  label: l.aiPhoneFilterConnected,
                  selected: state.filter == BeisenPhoneFilterStatus.connected,
                  onTap: () => notifier.setFilter(BeisenPhoneFilterStatus.connected),
                ),
                const SizedBox(width: 6),
                _FilterChipPill(
                  chipKey: const Key('beisen_phone_chip_unreached'),
                  label: l.aiPhoneFilterUnreached,
                  selected: state.filter == BeisenPhoneFilterStatus.unreached,
                  onTap: () => notifier.setFilter(BeisenPhoneFilterStatus.unreached),
                ),
                const SizedBox(width: 8),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 5),
                  decoration: BoxDecoration(
                    color: state.withinCallingWindow
                        ? (isDark ? const Color(0x2234D399) : const Color(0xFFEAF7EF))
                        : (isDark ? const Color(0x26F5A524) : const Color(0xFFFEF4E2)),
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: Text(
                    state.withinCallingWindow ? l.aiPhoneWindowIn : l.aiPhoneWindowOut,
                    style: TextStyle(
                      fontSize: 11,
                      fontWeight: FontWeight.w500,
                      color: state.withinCallingWindow
                          ? (isDark ? const Color(0xFF34D399) : const Color(0xFF15803D))
                          : (isDark ? const Color(0xFFFBBF24) : const Color(0xFFB45309)),
                    ),
                  ),
                ),
              ],
            ),
          ),

          if (state.degradedReason != null && state.degradedReason!.isNotEmpty) ...[
            const SizedBox(height: 10),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              decoration: BoxDecoration(
                color: isDark ? const Color(0x26F5A524) : const Color(0xFFFEF4E2),
                borderRadius: BorderRadius.circular(10),
              ),
              child: Text(
                state.degradedReason!,
                style: tt.bodySmall?.copyWith(
                  color: isDark ? const Color(0xFFFBBF24) : const Color(0xFFB45309),
                ),
              ),
            ),
          ],

          const SizedBox(height: 10),

          // 3. iOS Group Rounded 14px Card List (or Empty State)
          if (filtered.isEmpty)
            Card(
              key: const Key('beisen_phone_empty_card'),
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 32),
                child: Column(
                  children: [
                    Icon(Icons.phone_in_talk_outlined, size: 32, color: cs.outline),
                    const SizedBox(height: 10),
                    Text(l.aiPhoneEmptyTitle, style: tt.titleSmall, textAlign: TextAlign.center),
                    const SizedBox(height: 6),
                    Text(
                      l.aiPhoneEmptyBody,
                      style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant, height: 1.5),
                      textAlign: TextAlign.center,
                    ),
                  ],
                ),
              ),
            )
          else
            Card(
              clipBehavior: Clip.antiAlias,
              child: Column(
                children: [
                  for (var i = 0; i < filtered.length; i++) ...[
                    if (i > 0) Divider(height: 1, indent: 14, color: cs.outlineVariant),
                    _BeisenPhoneCallRow(
                      item: filtered[i],
                      onTap: () => _openDetail(filtered[i]),
                    ),
                  ],
                ],
              ),
            ),
        ],
      ),
    );
  }
}

class _KpiCell extends StatelessWidget {
  const _KpiCell({
    required this.cellKey,
    required this.label,
    required this.value,
    required this.active,
    required this.accentColor,
    required this.onTap,
  });

  final Key cellKey;
  final String label;
  final int value;
  final bool active;
  final Color accentColor;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Material(
      key: cellKey,
      color: active ? accentColor.withValues(alpha: 0.12) : cs.surfaceContainerLowest,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(12),
        side: BorderSide(
          color: active ? accentColor.withValues(alpha: 0.65) : cs.outlineVariant,
          width: active ? 1.2 : 0.6,
        ),
      ),
      child: InkWell(
        borderRadius: BorderRadius.circular(12),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(fontSize: 11, color: active ? accentColor : cs.onSurfaceVariant),
              ),
              const SizedBox(height: 2),
              Text(
                '$value',
                style: TextStyle(
                  fontSize: 17,
                  fontWeight: FontWeight.w700,
                  color: active ? accentColor : cs.onSurface,
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _FilterChipPill extends StatelessWidget {
  const _FilterChipPill({
    required this.chipKey,
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final Key chipKey;
  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Material(
      key: chipKey,
      color: selected ? cs.primaryContainer : cs.surfaceContainerLowest,
      shape: StadiumBorder(
        side: BorderSide(color: selected ? cs.primary.withValues(alpha: 0.45) : cs.outlineVariant, width: 0.7),
      ),
      child: InkWell(
        customBorder: const StadiumBorder(),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 5),
          child: Text(
            label,
            style: TextStyle(
              fontSize: 12,
              fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
              color: selected ? cs.onPrimaryContainer : cs.onSurfaceVariant,
            ),
          ),
        ),
      ),
    );
  }
}

class _BeisenPhoneCallRow extends StatelessWidget {
  const _BeisenPhoneCallRow({
    required this.item,
    required this.onTap,
  });

  final BeisenPhoneCallItem item;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final badge = _rowStatusBadge(l, cs, isDark, item.uiStatus);
    final excerpt = _rowExcerpt(item);

    return InkWell(
      key: Key('beisen_phone_row_${item.id}'),
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            // Line 1: Name + Masked Phone + Semantic Status Pill
            Row(
              children: [
                Expanded(
                  child: Row(
                    children: [
                      Flexible(
                        child: Text(
                          item.candidateName,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600, color: cs.onSurface),
                        ),
                      ),
                      if (item.phoneMasked != null && item.phoneMasked!.isNotEmpty) ...[
                        const SizedBox(width: 6),
                        Text(
                          item.phoneMasked!,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 11.5,
                            fontFamily: 'monospace',
                            color: cs.outline,
                            fontFeatures: const [FontFeature.tabularFigures()],
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
                const SizedBox(width: 8),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2.5),
                  decoration: BoxDecoration(color: badge.bg, borderRadius: BorderRadius.circular(999)),
                  child: Text(
                    badge.label,
                    style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w600, color: badge.fg),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 4),
            // Line 2: Job Title + Scenario Pill
            Row(
              children: [
                Expanded(
                  child: Text(
                    item.jobTitle ?? '北森在档申请',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant),
                  ),
                ),
                const SizedBox(width: 8),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
                  decoration: BoxDecoration(
                    color: cs.surfaceContainerHigh,
                    borderRadius: BorderRadius.circular(5),
                  ),
                  child: Text(
                    item.scenarioLabel,
                    style: TextStyle(fontSize: 10.5, color: cs.onSurfaceVariant),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 5),
            // Line 3: 1-line Conclusion Excerpt + Call Time
            Row(
              children: [
                Expanded(
                  child: Text(
                    excerpt,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: item.slotMismatch ? FontWeight.w600 : FontWeight.w400,
                      color: item.slotMismatch
                          ? (isDark ? const Color(0xFFFBBF24) : const Color(0xFFB45309))
                          : (item.uiStatus == 'connected' ? cs.onSurface : cs.outline),
                    ),
                  ),
                ),
                const SizedBox(width: 8),
                Text(
                  _formatShortTime(item.calledAt),
                  style: TextStyle(
                    fontSize: 11,
                    color: cs.outline,
                    fontFeatures: const [FontFeature.tabularFigures()],
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class _PhoneEdgeCardScroll extends StatelessWidget {
  const _PhoneEdgeCardScroll({
    required this.cardKey,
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
  });

  final Key cardKey;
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

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    return SingleChildScrollView(
      key: cardKey,
      padding: const EdgeInsets.fromLTRB(18, 28, 18, 28),
      child: Card(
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
              SizedBox(
                height: 44,
                child: FilledButton(
                  onPressed: onPrimary,
                  child: Text(primaryLabel, textAlign: TextAlign.center),
                ),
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
    );
  }
}

({String label, Color bg, Color fg}) _rowStatusBadge(
  AppLocalizations l,
  ColorScheme cs,
  bool isDark,
  String uiStatus,
) {
  return switch (uiStatus) {
    'calling' => (label: l.aiPhoneStatusCalling, bg: cs.primaryContainer, fg: cs.onPrimaryContainer),
    'connected' => (
        label: l.aiPhoneStatusConnected,
        bg: isDark ? const Color(0x2634D399) : const Color(0xFFE6F6EC),
        fg: isDark ? const Color(0xFF34D399) : const Color(0xFF15803D),
      ),
    'unreached' => (
        label: l.aiPhoneStatusUnreached,
        bg: isDark ? const Color(0x26F5A524) : const Color(0xFFFEF4E2),
        fg: isDark ? const Color(0xFFFBBF24) : const Color(0xFFB45309),
      ),
    'unknown' => (
        label: l.aiPhoneStatusUnknown,
        bg: isDark ? const Color(0x26F5A524) : const Color(0xFFFEF4E2),
        fg: isDark ? const Color(0xFFFBBF24) : const Color(0xFFB45309),
      ),
    _ => (label: l.aiPhoneStatusFailed, bg: cs.errorContainer, fg: cs.onErrorContainer),
  };
}

String _rowExcerpt(BeisenPhoneCallItem item) {
  if (item.uiStatus == 'calling') return '后台只读轮询中 · 12s（0 重拨）';
  if (item.uiStatus == 'unknown') return '状态待核实 · 已锁死防重拨';
  if (item.uiStatus == 'unreached') return '未接通 · 0 自动重拨';
  if (item.uiStatus == 'failed') return item.errorMessage ?? '外呼异常 · 0 自动重试';
  if (item.slotMismatch && item.selectedSlot != null) return '⚠️ 时段待核实 · ${item.selectedSlot}';
  if (item.selectedSlot != null && item.selectedSlot!.isNotEmpty) return '已选 ${item.selectedSlot}';
  if (item.shortConclusion.isNotEmpty) return item.shortConclusion;
  return '已接通 · 点击查看详情';
}

String _formatShortTime(String iso) {
  final dt = DateTime.tryParse(iso)?.toLocal();
  if (dt == null) return iso;
  final mm = dt.month.toString().padLeft(2, '0');
  final dd = dt.day.toString().padLeft(2, '0');
  final hh = dt.hour.toString().padLeft(2, '0');
  final mi = dt.minute.toString().padLeft(2, '0');
  return '$mm/$dd $hh:$mi';
}
