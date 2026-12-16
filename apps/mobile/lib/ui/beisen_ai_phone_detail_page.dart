import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/recruiting_models.dart';
import '../l10n/app_localizations.dart';
import '../state/recruiting_state.dart';
import 'theme.dart';

/// Standalone pushed detail page for a single Beisen Mavens+ AI Phone call.
///
/// Naturally hides the bottom 5-tab bar via Navigator push, renders the complete AI call summary,
/// highlights `slotMismatch` warnings, and offers ONLY 2 sticky bottom actions (min height 44px):
/// 1. `刷新回读` (read-only / idempotent readback, 0 redials)
/// 2. `去 @beisen 跟进` (navigates to Tab 0 `@beisen` chat with masked prefill, NEVER auto-sends)
///
/// Strictly contains ZERO direct dial / execute / retry-call controls.
class BeisenAiPhoneDetailPage extends ConsumerStatefulWidget {
  const BeisenAiPhoneDetailPage({
    super.key,
    required this.initialItem,
    this.isOfflineSnapshot = false,
  });

  final BeisenPhoneCallItem initialItem;
  final bool isOfflineSnapshot;

  @override
  ConsumerState<BeisenAiPhoneDetailPage> createState() => _BeisenAiPhoneDetailPageState();
}

class _BeisenAiPhoneDetailPageState extends ConsumerState<BeisenAiPhoneDetailPage> {
  late BeisenPhoneCallItem _item;
  BeisenPhoneAuditTrace? _auditTrace;
  bool _loadingReadback = false;
  bool _auditExpanded = false;
  int? _expandedCitationId;

  @override
  void initState() {
    super.initState();
    _item = widget.initialItem;
    if (!widget.isOfflineSnapshot) {
      unawaited(_loadDetailTrace());
    }
  }

  Future<void> _loadDetailTrace() async {
    final api = ref.read(recruitingApiProvider);
    if (api == null) return;
    try {
      final detail = await api.getBeisenPhoneCallDetail(_item.id);
      if (!mounted || detail == null) return;
      setState(() {
        _item = detail.item;
        _auditTrace = detail.auditTrace;
      });
      ref.read(beisenAiPhoneProvider.notifier).upsertCall(detail.item);
    } catch (_) {
      // Keep initial item visible even if audit trace fetch fails.
    }
  }

  Future<void> _handleRefreshReadback() async {
    if (_loadingReadback || widget.isOfflineSnapshot) return;
    final l = AppLocalizations.of(context);
    final api = ref.read(recruitingApiProvider);
    if (api == null) return;

    setState(() => _loadingReadback = true);
    try {
      final res = await api.readbackBeisenPhoneCall(_item.id, allowFetchResult: true);
      if (!mounted) return;
      setState(() => _item = res.item);
      ref.read(beisenAiPhoneProvider.notifier).upsertCall(res.item);
      unawaited(_loadDetailTrace());

      final msg = res.slotMismatch
          ? l.aiPhoneSlotMismatchTitle
          : (res.source == 'history_cache' ? l.aiPhoneReadbackCacheHit : l.aiPhoneReadbackPulled);
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(msg)));
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(
        SnackBar(
          content: Text(l.aiPhoneReadbackFailed('$e')),
          backgroundColor: Theme.of(context).colorScheme.error,
        ),
      );
    } finally {
      if (mounted) setState(() => _loadingReadback = false);
    }
  }

  void _handleFollowUpBeisen() {
    final prefill = _item.buildBeisenFollowUpPrefill();
    ref.read(pendingChatNavigationProvider.notifier).request(
          botHandle: 'beisen',
          fallbackHandle: 'zp',
          prefillText: prefill,
        );
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final canReadback = !widget.isOfflineSnapshot && ref.watch(recruitingApiProvider) != null;

    final badge = _statusStyle(l, cs, isDark, _item.uiStatus);

    return Scaffold(
      key: const Key('beisen_phone_detail_page'),
      backgroundColor: cs.surface,
      appBar: AppBar(
        toolbarHeight: 48,
        centerTitle: false,
        titleSpacing: 0,
        title: Row(
          children: [
            Flexible(
              child: Text(
                l.aiPhoneDetailTitle,
                style: tt.titleMedium,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ),
            const SizedBox(width: 8),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
              decoration: BoxDecoration(
                color: badge.bg,
                borderRadius: BorderRadius.circular(999),
              ),
              child: Text(
                badge.label,
                style: TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: badge.fg),
              ),
            ),
          ],
        ),
      ),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 24),
        children: [
          // 1. Candidate Identity & Metadata Card
          Card(
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.baseline,
                    textBaseline: TextBaseline.alphabetic,
                    children: [
                      Flexible(
                        child: Text(
                          _item.candidateName,
                          style: tt.titleLarge,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      if (_item.phoneMasked != null && _item.phoneMasked!.isNotEmpty) ...[
                        const SizedBox(width: 8),
                        Text(
                          _item.phoneMasked!,
                          style: tt.bodySmall?.copyWith(
                            color: cs.onSurfaceVariant,
                            fontFamily: 'monospace',
                            fontFeatures: const [FontFeature.tabularFigures()],
                          ),
                        ),
                      ],
                    ],
                  ),
                  const SizedBox(height: 8),
                  Wrap(
                    spacing: 8,
                    runSpacing: 6,
                    crossAxisAlignment: WrapCrossAlignment.center,
                    children: [
                      if (_item.jobTitle != null && _item.jobTitle!.isNotEmpty)
                        Text(
                          _item.jobTitle!,
                          style: tt.bodySmall?.copyWith(color: cs.onSurface, fontWeight: FontWeight.w500),
                        ),
                      Container(
                        padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                        decoration: BoxDecoration(
                          color: cs.surfaceContainerHigh,
                          borderRadius: BorderRadius.circular(6),
                        ),
                        child: Text(
                          _item.scenarioLabel,
                          style: TextStyle(fontSize: 11, color: cs.onSurfaceVariant, fontWeight: FontWeight.w500),
                        ),
                      ),
                      if (_item.shortApplyId.isNotEmpty)
                        Text(
                          'applyId ${_item.shortApplyId}',
                          style: TextStyle(fontSize: 11, fontFamily: 'monospace', color: cs.outline),
                        ),
                    ],
                  ),
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      Icon(Icons.schedule_rounded, size: 14, color: cs.outline),
                      const SizedBox(width: 4),
                      Text(
                        _formatShortTime(_item.calledAt),
                        style: tt.bodySmall?.copyWith(
                          color: cs.onSurfaceVariant,
                          fontFeatures: const [FontFeature.tabularFigures()],
                        ),
                      ),
                      if (_item.uiStatus != 'calling' &&
                          _item.durationLabel != null &&
                          _item.durationLabel!.isNotEmpty) ...[
                        Text(' · ', style: tt.bodySmall?.copyWith(color: cs.outline)),
                        Text(
                          _item.durationLabel!,
                          style: tt.bodySmall?.copyWith(
                            color: cs.onSurfaceVariant,
                            fontFeatures: const [FontFeature.tabularFigures()],
                          ),
                        ),
                      ],
                    ],
                  ),
                ],
              ),
            ),
          ),

          const SizedBox(height: 12),

          // 2. State-Tailored Outcome / Slot Verification Card
          _OutcomeBannerCard(item: _item, l: l, isDark: isDark),

          const SizedBox(height: 12),

          // 3. Full AI Call Summary Card
          Card(
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Wrap(
                    spacing: 8,
                    runSpacing: 6,
                    crossAxisAlignment: WrapCrossAlignment.center,
                    children: [
                      Text(l.aiPhoneSummaryTitle, style: tt.titleSmall),
                      if (_item.pushedToBeisenAt != null && _item.pushedToBeisenAt!.isNotEmpty)
                        Container(
                          padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                          decoration: BoxDecoration(
                            color: isDark ? const Color(0x2234D399) : const Color(0xFFE8F7EE),
                            borderRadius: BorderRadius.circular(999),
                          ),
                          child: Text(
                            l.aiPhonePushedToBeisenBadge,
                            style: TextStyle(
                              fontSize: 10.5,
                              fontWeight: FontWeight.w600,
                              color: isDark ? const Color(0xFF34D399) : const Color(0xFF15803D),
                            ),
                          ),
                        ),
                    ],
                  ),
                  const SizedBox(height: 10),
                  if (_item.summaryText != null && _item.summaryText!.isNotEmpty)
                    SelectableText(
                      _item.summaryText!,
                      style: tt.bodyMedium?.copyWith(height: 1.68, color: cs.onSurface),
                    )
                  else
                    Text(
                      _item.uiStatus == 'calling' ? l.aiPhoneCallingBannerBody : l.aiPhoneSummaryEmpty,
                      style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant, height: 1.55),
                    ),
                  // Conditional Citations: ONLY rendered when real citations exist
                  if (_item.citations.isNotEmpty) ...[
                    const SizedBox(height: 14),
                    Divider(height: 1, color: cs.outlineVariant),
                    const SizedBox(height: 10),
                    Wrap(
                      spacing: 6,
                      runSpacing: 6,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      children: [
                        Text(
                          '${l.aiPhoneCitationsTitle}:',
                          style: tt.labelSmall?.copyWith(color: cs.onSurfaceVariant),
                        ),
                        for (final c in _item.citations)
                          InkWell(
                            borderRadius: BorderRadius.circular(6),
                            onTap: () => setState(
                              () => _expandedCitationId = _expandedCitationId == c.id ? null : c.id,
                            ),
                            child: Container(
                              padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
                              decoration: BoxDecoration(
                                color: _expandedCitationId == c.id ? cs.primary : cs.primaryContainer,
                                borderRadius: BorderRadius.circular(6),
                              ),
                              child: Text(
                                '[${c.id}]',
                                style: TextStyle(
                                  fontSize: 11,
                                  fontFamily: 'monospace',
                                  fontWeight: FontWeight.w600,
                                  color: _expandedCitationId == c.id ? cs.onPrimary : cs.onPrimaryContainer,
                                ),
                              ),
                            ),
                          ),
                      ],
                    ),
                    if (_expandedCitationId != null) ...[
                      const SizedBox(height: 8),
                      Container(
                        width: double.infinity,
                        padding: const EdgeInsets.all(10),
                        decoration: BoxDecoration(
                          color: cs.primaryContainer.withValues(alpha: 0.45),
                          borderRadius: BorderRadius.circular(10),
                        ),
                        child: Text(
                          _item.citations
                              .firstWhere(
                                (c) => c.id == _expandedCitationId,
                                orElse: () => _item.citations.first,
                              )
                              .quote,
                          style: tt.bodySmall?.copyWith(color: cs.onSurface, height: 1.5),
                        ),
                      ),
                    ],
                  ],
                ],
              ),
            ),
          ),

          const SizedBox(height: 12),

          // 4. Collapsible Read-Only Audit Trail
          Card(
            child: Column(
              children: [
                InkWell(
                  borderRadius: BorderRadius.circular(kRadius),
                  onTap: () => setState(() => _auditExpanded = !_auditExpanded),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
                    child: Row(
                      children: [
                        Icon(Icons.verified_user_outlined, size: 16, color: cs.onSurfaceVariant),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            l.aiPhoneAuditTitle,
                            style: tt.labelMedium?.copyWith(color: cs.onSurfaceVariant),
                          ),
                        ),
                        Icon(
                          _auditExpanded ? Icons.expand_less_rounded : Icons.expand_more_rounded,
                          size: 18,
                          color: cs.outline,
                        ),
                      ],
                    ),
                  ),
                ),
                if (_auditExpanded) ...[
                  Divider(height: 1, color: cs.outlineVariant),
                  Padding(
                    padding: const EdgeInsets.fromLTRB(14, 10, 14, 14),
                    child: Column(
                      children: [
                        _AuditRow('operationId', _auditTrace?.operationId ?? _item.operationId ?? '—'),
                        _AuditRow('taskId', _auditTrace?.taskId ?? _item.taskId ?? '—'),
                        _AuditRow('asyncTaskId', _auditTrace?.asyncTaskId ?? _item.asyncTaskId ?? '—'),
                        _AuditRow('readbackSource', _item.readbackSource ?? '—'),
                        _AuditRow('totalDials', '${_item.totalDials} (0 retries / 0 redials)'),
                      ],
                    ),
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
      // Sticky bottom 2-button bar (min height 44px, STRICTLY NO direct dial button!)
      bottomNavigationBar: SafeArea(
        top: false,
        child: Container(
          key: const Key('beisen_phone_detail_bottom_bar'),
          padding: const EdgeInsets.fromLTRB(14, 10, 14, 10),
          decoration: BoxDecoration(
            color: cs.surfaceContainerLowest,
            border: Border(top: BorderSide(color: cs.outlineVariant, width: 0.5)),
          ),
          child: Row(
            children: [
              Expanded(
                child: SizedBox(
                  height: 44,
                  child: OutlinedButton.icon(
                    key: const Key('beisen_phone_detail_readback_btn'),
                    onPressed: canReadback && !_loadingReadback ? () => unawaited(_handleRefreshReadback()) : null,
                    icon: _loadingReadback
                        ? const SizedBox(
                            width: 16,
                            height: 16,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Icon(Icons.refresh_rounded, size: 18),
                    label: Text(
                      l.aiPhoneRefreshReadback,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: SizedBox(
                  height: 44,
                  child: FilledButton.icon(
                    key: const Key('beisen_phone_detail_follow_up_btn'),
                    onPressed: _handleFollowUpBeisen,
                    icon: const Icon(Icons.chat_bubble_outline_rounded, size: 17),
                    label: Text(
                      l.aiPhoneFollowUpBeisen,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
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

class _OutcomeBannerCard extends StatelessWidget {
  const _OutcomeBannerCard({
    required this.item,
    required this.l,
    required this.isDark,
  });

  final BeisenPhoneCallItem item;
  final AppLocalizations l;
  final bool isDark;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    final successFg = isDark ? const Color(0xFF34D399) : const Color(0xFF15803D);
    final successBg = isDark ? const Color(0x2234D399) : const Color(0xFFEAF7EF);
    final warnFg = isDark ? const Color(0xFFFBBF24) : const Color(0xFFB45309);
    final warnBg = isDark ? const Color(0x26F5A524) : const Color(0xFFFEF4E2);

    if (item.uiStatus == 'calling') {
      return Container(
        key: const Key('beisen_phone_outcome_calling'),
        padding: const EdgeInsets.all(14),
        decoration: BoxDecoration(
          color: cs.primaryContainer.withValues(alpha: isDark ? 0.45 : 0.7),
          borderRadius: BorderRadius.circular(kRadius),
          border: Border.all(color: cs.primary.withValues(alpha: 0.3)),
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Icon(Icons.phone_in_talk_rounded, size: 20, color: cs.primary),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(l.aiPhoneCallingBannerTitle, style: tt.titleSmall?.copyWith(color: cs.primary, fontSize: 13.5)),
                  const SizedBox(height: 4),
                  Text(l.aiPhoneCallingBannerBody, style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant)),
                ],
              ),
            ),
          ],
        ),
      );
    }

    if (item.uiStatus == 'unknown') {
      return Container(
        key: const Key('beisen_phone_outcome_unknown'),
        padding: const EdgeInsets.all(14),
        decoration: BoxDecoration(
          color: warnBg,
          borderRadius: BorderRadius.circular(kRadius),
          border: Border.all(color: warnFg.withValues(alpha: 0.35)),
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Icon(Icons.gpp_maybe_rounded, size: 20, color: warnFg),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(l.aiPhoneUnknownBannerTitle, style: tt.titleSmall?.copyWith(color: warnFg, fontSize: 13.5)),
                  const SizedBox(height: 4),
                  Text(l.aiPhoneUnknownBannerBody, style: tt.bodySmall?.copyWith(color: cs.onSurface)),
                ],
              ),
            ),
          ],
        ),
      );
    }

    if (item.uiStatus == 'unreached' || item.uiStatus == 'failed') {
      final isErr = item.uiStatus == 'failed';
      final fg = isErr ? cs.error : warnFg;
      final bg = isErr ? cs.errorContainer : warnBg;
      return Container(
        key: const Key('beisen_phone_outcome_unreached'),
        padding: const EdgeInsets.all(14),
        decoration: BoxDecoration(
          color: bg,
          borderRadius: BorderRadius.circular(kRadius),
          border: Border.all(color: fg.withValues(alpha: 0.3)),
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Icon(isErr ? Icons.error_outline_rounded : Icons.phone_missed_rounded, size: 20, color: fg),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    isErr ? (item.errorMessage ?? l.aiPhoneStatusFailed) : l.aiPhoneUnreachedBannerTitle,
                    style: tt.titleSmall?.copyWith(color: fg, fontSize: 13.5),
                  ),
                  const SizedBox(height: 4),
                  Text(l.aiPhoneUnreachedBannerBody, style: tt.bodySmall?.copyWith(color: cs.onSurface)),
                ],
              ),
            ),
          ],
        ),
      );
    }

    // Connected state: highlight confirmed slot (or amber slotMismatch warning!)
    final isMismatch = item.slotMismatch;
    final fg = isMismatch ? warnFg : successFg;
    final bg = isMismatch ? warnBg : successBg;

    return Container(
      key: isMismatch ? const Key('beisen_phone_outcome_slot_mismatch') : const Key('beisen_phone_outcome_connected'),
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: bg,
        borderRadius: BorderRadius.circular(kRadius),
        border: Border.all(color: fg.withValues(alpha: 0.35)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(
                isMismatch ? Icons.warning_amber_rounded : Icons.event_available_rounded,
                size: 19,
                color: fg,
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  isMismatch
                      ? l.aiPhoneSlotMismatchTitle
                      : (item.selectedSlot ?? item.shortConclusion),
                  style: tt.titleSmall?.copyWith(color: fg, fontSize: 13.5),
                ),
              ),
            ],
          ),
          if (isMismatch && item.selectedSlot != null) ...[
            const SizedBox(height: 6),
            Text(
              '回读选定时段：${item.selectedSlot}',
              style: tt.bodySmall?.copyWith(
                color: cs.onSurface,
                fontWeight: FontWeight.w600,
                fontFeatures: const [FontFeature.tabularFigures()],
              ),
            ),
          ],
          if (item.interviewerName != null || item.templateName != null) ...[
            const SizedBox(height: 6),
            Text(
              [
                if (item.interviewerName != null) '面试官：${item.interviewerName}',
                if (item.templateName != null) '模板：${item.templateName}',
                if (!isMismatch && item.slotVerification.status == 'matched') l.aiPhoneSlotMatchedBadge,
              ].join(' · '),
              style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant),
            ),
          ],
        ],
      ),
    );
  }
}

class _AuditRow extends StatelessWidget {
  const _AuditRow(this.label, this.value);

  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 3),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 112,
            child: Text(label, style: TextStyle(fontSize: 11.5, color: cs.outline)),
          ),
          Expanded(
            child: Text(
              value,
              style: TextStyle(fontSize: 11.5, fontFamily: 'monospace', color: cs.onSurface),
            ),
          ),
        ],
      ),
    );
  }
}

({String label, Color bg, Color fg}) _statusStyle(
  AppLocalizations l,
  ColorScheme cs,
  bool isDark,
  String uiStatus,
) {
  return switch (uiStatus) {
    'calling' => (
        label: l.aiPhoneStatusCalling,
        bg: cs.primaryContainer,
        fg: cs.onPrimaryContainer,
      ),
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
    _ => (
        label: l.aiPhoneStatusFailed,
        bg: cs.errorContainer,
        fg: cs.onErrorContainer,
      ),
  };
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
