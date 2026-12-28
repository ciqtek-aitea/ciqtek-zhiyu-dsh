import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/job_prompt_models.dart';
import '../core/recruiting_api.dart';
import '../core/recruiting_models.dart';
import '../l10n/app_localizations.dart';
import '../state/job_prompts_state.dart';
import 'job_prompt_guardrail_dialog.dart';
import 'theme.dart';

/// Result returned from Sheet D when rollback succeeded or encountered a 409 conflict.
class JobPromptHistoryOutcome {
  const JobPromptHistoryOutcome({
    this.restoredResult,
    this.targetVersion,
    this.conflictException,
  });

  final MobileJobPromptSaveResult? restoredResult;
  final int? targetVersion;
  final RecruitingApiException? conflictException;
}

/// Sheet D: 22px rounded BottomSheet for Version History preview & 2-step lossless rollback.
Future<JobPromptHistoryOutcome?> showJobPromptHistorySheet({
  required BuildContext context,
  required MobileJobPromptEntry entry,
  required List<String> enabledPlatforms,
  required bool isOffline,
}) {
  return showModalBottomSheet<JobPromptHistoryOutcome>(
    context: context,
    isScrollControlled: true,
    showDragHandle: true,
    useSafeArea: true,
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(22)),
    ),
    builder: (_) => JobPromptHistorySheet(
      entry: entry,
      enabledPlatforms: enabledPlatforms,
      isOffline: isOffline,
    ),
  );
}

class JobPromptHistorySheet extends ConsumerStatefulWidget {
  const JobPromptHistorySheet({
    super.key,
    required this.entry,
    required this.enabledPlatforms,
    required this.isOffline,
  });

  final MobileJobPromptEntry entry;
  final List<String> enabledPlatforms;
  final bool isOffline;

  @override
  ConsumerState<JobPromptHistorySheet> createState() => _JobPromptHistorySheetState();
}

class _JobPromptHistorySheetState extends ConsumerState<JobPromptHistorySheet> {
  int? _expandedVersion;
  bool _rollingBack = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    if (widget.entry.revisions.isNotEmpty) {
      _expandedVersion = widget.entry.revisions.first.version;
    }
  }

  Future<void> _confirmAndRollback(JobPromptRevisionItem rev) async {
    if (_rollingBack || widget.isOffline) return;
    final l = AppLocalizations.of(context);
    final nextVersion = (widget.entry.version > 0 ? widget.entry.version : 1) + 1;
    final confirmed = await showJobPromptGuardrailDialog<bool>(
      context: context,
      dialogKey: const Key('history_rollback_confirm_dialog'),
      title: l.jobPromptsHistoryRollbackConfirmTitle(rev.version),
      content: Text(l.jobPromptsHistoryRollbackConfirmBody(rev.version, nextVersion)),
      actions: [
        GuardrailDialogAction<bool>(
          key: const Key('history_rollback_confirm_ok_btn'),
          label: l.jobPromptsHistoryRollbackBtn,
          value: true,
          variant: GuardrailActionVariant.primary,
        ),
        GuardrailDialogAction<bool>(
          label: l.cancel,
          value: false,
          variant: GuardrailActionVariant.secondary,
        ),
      ],
    );
    if (confirmed != true || !mounted) return;

    setState(() {
      _rollingBack = true;
      _error = null;
    });

    try {
      final res = await ref.read(jobPromptsProvider.notifier).rollbackPrompt(
            jobKey: widget.entry.jobKey,
            version: rev.version,
            expectedVersion: widget.entry.version > 0 ? widget.entry.version : null,
          );
      if (!mounted) return;
      Navigator.of(context).pop(
        JobPromptHistoryOutcome(restoredResult: res, targetVersion: rev.version),
      );
    } on RecruitingApiException catch (e) {
      if (!mounted) return;
      if (e.kind == RecruitingErrorKind.promptVersionConflict) {
        Navigator.of(context).pop(JobPromptHistoryOutcome(conflictException: e));
        return;
      }
      setState(() {
        _rollingBack = false;
        _error = e.message.isNotEmpty ? e.message : l.actionFailed;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _rollingBack = false;
        _error = '$e';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final zh = Localizations.localeOf(context).languageCode == 'zh';
    final okBg = isDark ? const Color(0x2434D399) : const Color(0xFFE7F7EE);
    final okFg = isDark ? const Color(0xFF6EE7B7) : const Color(0xFF15733D);
    final revisions = widget.entry.revisions;

    return FractionallySizedBox(
      heightFactor: 0.82,
      child: Column(
        key: const Key('job_prompt_history_sheet'),
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(18, 0, 8, 8),
            child: Row(
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(l.jobPromptsHistoryTitle, style: tt.titleMedium),
                      const SizedBox(height: 2),
                      Text(
                        widget.entry.jobTitle,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant),
                      ),
                    ],
                  ),
                ),
                IconButton(
                  icon: const Icon(Icons.close_rounded),
                  onPressed: _rollingBack ? null : () => Navigator.of(context).maybePop(),
                ),
              ],
            ),
          ),
          const Divider(height: 1),
          if (_error != null)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 10, 16, 0),
              child: Container(
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
                decoration: BoxDecoration(
                  color: cs.errorContainer,
                  borderRadius: BorderRadius.circular(10),
                ),
                child: Text(_error!, style: TextStyle(fontSize: 12.5, color: cs.onErrorContainer)),
              ),
            ),
          Expanded(
            child: revisions.isEmpty
                ? Center(
                    child: Padding(
                      padding: const EdgeInsets.all(24),
                      child: Text(
                        l.jobPromptsHistoryEmpty,
                        textAlign: TextAlign.center,
                        style: TextStyle(fontSize: 13.5, color: cs.onSurfaceVariant),
                      ),
                    ),
                  )
                : ListView.separated(
                    padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
                    itemCount: revisions.length,
                    separatorBuilder: (_, _) => const SizedBox(height: 10),
                    itemBuilder: (context, idx) {
                      final rev = revisions[idx];
                      final isCurrent = rev.version == widget.entry.version;
                      final expanded = _expandedVersion == rev.version;
                      final visibleKwEntries = <MapEntry<String, List<String>>>[
                        for (final p in widget.enabledPlatforms)
                          if ((rev.platformKeywords[p]?.isNotEmpty ?? false))
                            MapEntry(p, rev.platformKeywords[p]!),
                      ];

                      return Material(
                        key: Key('history_rev_card_v${rev.version}'),
                        color: cs.surfaceContainerLow,
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(kRadius),
                          side: BorderSide(
                            color: expanded ? cs.primary.withValues(alpha: 0.45) : cs.outlineVariant,
                          ),
                        ),
                        clipBehavior: Clip.antiAlias,
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            InkWell(
                              onTap: () => setState(() {
                                _expandedVersion = expanded ? null : rev.version;
                              }),
                              child: Padding(
                                padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 11),
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Row(
                                      children: [
                                        Container(
                                          padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                                          decoration: BoxDecoration(
                                            color: cs.primaryContainer,
                                            borderRadius: BorderRadius.circular(6),
                                          ),
                                          child: Text(
                                            'v${rev.version}',
                                            style: TextStyle(
                                              fontSize: 11.5,
                                              fontWeight: FontWeight.w700,
                                              color: cs.onPrimaryContainer,
                                              fontFeatures: const [FontFeature.tabularFigures()],
                                            ),
                                          ),
                                        ),
                                        if (isCurrent) ...[
                                          const SizedBox(width: 6),
                                          Container(
                                            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                                            decoration: BoxDecoration(
                                              color: okBg,
                                              borderRadius: BorderRadius.circular(6),
                                            ),
                                            child: Text(
                                              l.jobPromptsHistoryCurrent,
                                              style: TextStyle(
                                                fontSize: 10.5,
                                                fontWeight: FontWeight.w600,
                                                color: okFg,
                                              ),
                                            ),
                                          ),
                                        ],
                                        const Spacer(),
                                        Text(
                                          _formatTimestamp(rev.createdAt),
                                          style: TextStyle(
                                            fontSize: 11.5,
                                            color: cs.onSurfaceVariant,
                                            fontFeatures: const [FontFeature.tabularFigures()],
                                          ),
                                        ),
                                        const SizedBox(width: 4),
                                        Icon(
                                          expanded
                                              ? Icons.keyboard_arrow_up_rounded
                                              : Icons.keyboard_arrow_down_rounded,
                                          size: 18,
                                          color: cs.onSurfaceVariant,
                                        ),
                                      ],
                                    ),
                                    const SizedBox(height: 6),
                                    Text(
                                      rev.summary.isEmpty ? 'v${rev.version}' : rev.summary,
                                      style: TextStyle(
                                        fontSize: 13.5,
                                        fontWeight: FontWeight.w500,
                                        color: cs.onSurface,
                                      ),
                                    ),
                                    if (rev.feedbackCount > 0) ...[
                                      const SizedBox(height: 3),
                                      Text(
                                        zh ? '基于 ${rev.feedbackCount} 条纠偏样本' : 'Based on ${rev.feedbackCount} notes',
                                        style: TextStyle(fontSize: 11.5, color: cs.onSurfaceVariant),
                                      ),
                                    ],
                                  ],
                                ),
                              ),
                            ),
                            if (expanded) ...[
                              const Divider(height: 1),
                              Padding(
                                padding: const EdgeInsets.fromLTRB(13, 10, 13, 12),
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.stretch,
                                  children: [
                                    Container(
                                      padding: const EdgeInsets.all(11),
                                      decoration: BoxDecoration(
                                        color: cs.surfaceContainerLowest,
                                        borderRadius: BorderRadius.circular(10),
                                        border: Border.all(color: cs.outlineVariant, width: 0.7),
                                      ),
                                      child: SelectableText(
                                        rev.prompt,
                                        style: TextStyle(
                                          fontSize: 13,
                                          height: 1.58,
                                          color: cs.onSurface,
                                        ),
                                      ),
                                    ),
                                    if (visibleKwEntries.isNotEmpty) ...[
                                      const SizedBox(height: 8),
                                      Wrap(
                                        spacing: 6,
                                        runSpacing: 6,
                                        children: [
                                          for (final kwEntry in visibleKwEntries)
                                            Container(
                                              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                                              decoration: BoxDecoration(
                                                color: cs.surfaceContainer,
                                                borderRadius: BorderRadius.circular(8),
                                              ),
                                              child: Text(
                                                '${platformDisplayLabel(kwEntry.key, zh: zh)}: ${kwEntry.value.join('、')}',
                                                style: TextStyle(
                                                  fontSize: 11.5,
                                                  color: cs.onSurfaceVariant,
                                                ),
                                              ),
                                            ),
                                        ],
                                      ),
                                    ],
                                    if (!isCurrent) ...[
                                      const SizedBox(height: 10),
                                      SizedBox(
                                        height: 44,
                                        child: OutlinedButton.icon(
                                          key: Key('history_rollback_btn_v${rev.version}'),
                                          onPressed: (_rollingBack || widget.isOffline)
                                              ? null
                                              : () => unawaited(_confirmAndRollback(rev)),
                                          icon: _rollingBack
                                              ? const SizedBox(
                                                  width: 16,
                                                  height: 16,
                                                  child: CircularProgressIndicator(strokeWidth: 2),
                                                )
                                              : const Icon(Icons.restore_rounded, size: 18),
                                          label: Text(l.jobPromptsHistoryRollbackBtn),
                                        ),
                                      ),
                                    ],
                                  ],
                                ),
                              ),
                            ],
                          ],
                        ),
                      );
                    },
                  ),
          ),
        ],
      ),
    );
  }

  String _formatTimestamp(String iso) {
    final dt = DateTime.tryParse(iso)?.toLocal();
    if (dt == null) return iso;
    final m = dt.month.toString().padLeft(2, '0');
    final d = dt.day.toString().padLeft(2, '0');
    final h = dt.hour.toString().padLeft(2, '0');
    final min = dt.minute.toString().padLeft(2, '0');
    return '$m-$d $h:$min';
  }
}
