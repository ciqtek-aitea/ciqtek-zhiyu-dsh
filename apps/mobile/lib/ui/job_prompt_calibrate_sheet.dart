import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/job_prompt_models.dart';
import '../core/job_prompt_quality.dart';
import '../core/line_diff.dart';
import '../core/recruiting_api.dart';
import '../core/recruiting_models.dart';
import '../core/zhilian_keywords.dart';
import '../l10n/app_localizations.dart';
import '../state/job_prompts_state.dart';
import 'theme.dart';

enum JobPromptCalibrateApplyMode { draft, finalize }

/// Returned ONLY when HR explicitly clicks Apply Draft or Apply & Finalize in Sheet C (HITL).
class JobPromptCalibrateDecision {
  const JobPromptCalibrateDecision({
    required this.mode,
    required this.revisedPrompt,
    required this.changeSummary,
    required this.usedFeedbackCount,
    this.mergedKeywords,
    required this.targetSnapshot,
  });

  final JobPromptCalibrateApplyMode mode;
  final String revisedPrompt;
  final List<String> changeSummary;
  final int usedFeedbackCount;
  final Map<String, List<String>>? mergedKeywords;
  final MobileJobPromptTargetSnapshot targetSnapshot;
}

/// Sheet C: 22px near-full-height BottomSheet for HITL AI Calibration & Diff review.
/// Strictly preview-only: NEVER writes disk until user explicitly chooses Apply Draft / Finalize.
Future<JobPromptCalibrateDecision?> showJobPromptCalibrateSheet({
  required BuildContext context,
  required MobileJobPromptEntry entry,
  required String currentDraftPrompt,
  required Map<String, List<String>> currentPlatformKeywords,
  required List<String> enabledPlatforms,
  MobileJobPromptCalibrateResponse? initialPreview,
}) {
  return showModalBottomSheet<JobPromptCalibrateDecision>(
    context: context,
    isScrollControlled: true,
    showDragHandle: true,
    useSafeArea: true,
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(22)),
    ),
    builder: (_) => JobPromptCalibrateSheet(
      entry: entry,
      currentDraftPrompt: currentDraftPrompt,
      currentPlatformKeywords: currentPlatformKeywords,
      enabledPlatforms: enabledPlatforms,
      initialPreview: initialPreview,
    ),
  );
}

class JobPromptCalibrateSheet extends ConsumerStatefulWidget {
  const JobPromptCalibrateSheet({
    super.key,
    required this.entry,
    required this.currentDraftPrompt,
    required this.currentPlatformKeywords,
    required this.enabledPlatforms,
    this.initialPreview,
  });

  final MobileJobPromptEntry entry;
  final String currentDraftPrompt;
  final Map<String, List<String>> currentPlatformKeywords;
  final List<String> enabledPlatforms;
  final MobileJobPromptCalibrateResponse? initialPreview;

  @override
  ConsumerState<JobPromptCalibrateSheet> createState() => _JobPromptCalibrateSheetState();
}

class _JobPromptCalibrateSheetState extends ConsumerState<JobPromptCalibrateSheet> {
  final TextEditingController _extraHintCtrl = TextEditingController();
  late final TextEditingController _finalPromptCtrl;
  late final MobileJobPromptTargetSnapshot _targetSnapshot;

  bool _samplesExpanded = false;
  bool _generating = false;
  bool _editingFinal = false;
  bool _mergeSuggestedKeywords = true;
  String? _error;
  MobileJobPromptCalibrateResponse? _preview;

  @override
  void initState() {
    super.initState();
    _targetSnapshot = widget.entry.toTargetSnapshot();
    _preview = widget.initialPreview;
    _finalPromptCtrl = TextEditingController(text: widget.initialPreview?.revisedPrompt ?? '');
  }

  @override
  void dispose() {
    _extraHintCtrl.dispose();
    _finalPromptCtrl.dispose();
    super.dispose();
  }

  Map<String, List<String>> _visibleSuggestedKeywords(MobileJobPromptCalibrateResponse res) {
    final out = <String, List<String>>{};
    for (final p in widget.enabledPlatforms) {
      final list = res.suggestedPlatformKeywords[p];
      if (list != null && list.isNotEmpty) out[p] = list;
    }
    return out;
  }

  Future<void> _generate() async {
    if (_generating) return;
    final l = AppLocalizations.of(context);
    final fb = widget.entry.feedbackSummary;
    final hint = _extraHintCtrl.text.trim();
    if (fb.items.isEmpty && hint.isEmpty) {
      setState(() => _error = l.jobPromptsAiNoInputError);
      return;
    }
    if (fb.ambiguousMultiAccountBlocked) {
      setState(() {
        _error = '该旧版单平台画像下存在多个账号的同名校准样本，请先按具体账号筛选后再生成优化建议。';
      });
      return;
    }

    setState(() {
      _generating = true;
      _error = null;
    });

    try {
      final res = await ref.read(jobPromptsProvider.notifier).calibratePrompt(
            expectedTarget: _targetSnapshot,
            req: MobileJobPromptCalibrateRequest(
              jobKey: widget.entry.jobKey,
              jobTitle: widget.entry.jobTitle,
              platform: widget.entry.platform,
              accountId: widget.entry.isScopedAccount ? widget.entry.accountId : null,
              currentPrompt: widget.currentDraftPrompt,
              currentPlatformKeywords: widget.currentPlatformKeywords,
              feedbackItems: fb.items,
              extraHint: hint.isEmpty ? null : hint,
            ),
          );
      if (!mounted) return;
      if (res == null) {
        setState(() => _generating = false);
        return;
      }
      setState(() {
        _preview = res;
        _finalPromptCtrl.text = res.revisedPrompt;
        _editingFinal = false;
        _mergeSuggestedKeywords = true;
        _generating = false;
      });
    } on RecruitingApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _generating = false;
        _error = e.message.isNotEmpty ? e.message : l.actionFailed;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _generating = false;
        _error = '$e';
      });
    }
  }

  void _apply(JobPromptCalibrateApplyMode mode) {
    final preview = _preview;
    if (preview == null) return;
    final finalText = _finalPromptCtrl.text.trim();
    if (finalText.isEmpty) return;

    final visibleSuggested = _visibleSuggestedKeywords(preview);
    final mergedKws = _mergeSuggestedKeywords && visibleSuggested.isNotEmpty
        ? mergePlatformKeywords(
            widget.currentPlatformKeywords,
            visibleSuggested,
            enabledPlatforms: widget.enabledPlatforms,
          )
        : null;

    Navigator.of(context).pop(
      JobPromptCalibrateDecision(
        mode: mode,
        revisedPrompt: finalText,
        changeSummary: preview.changeSummary,
        usedFeedbackCount: preview.usedFeedbackCount,
        mergedKeywords: mergedKws,
        targetSnapshot: _targetSnapshot,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final zh = Localizations.localeOf(context).languageCode == 'zh';
    final bottomInset = MediaQuery.viewInsetsOf(context).bottom;
    final preview = _preview;

    return Padding(
      padding: EdgeInsets.only(bottom: bottomInset),
      child: FractionallySizedBox(
        heightFactor: 0.92,
        child: Column(
          key: const Key('job_prompt_calibrate_sheet'),
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            // Header with explicit AI badge
            Padding(
              padding: const EdgeInsets.fromLTRB(18, 0, 8, 8),
              child: Row(
                children: [
                  Container(
                    key: const Key('ai_calibrate_explicit_badge'),
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                    decoration: BoxDecoration(
                      color: cs.primaryContainer,
                      borderRadius: BorderRadius.circular(999),
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(Icons.auto_awesome_rounded, size: 12, color: cs.onPrimaryContainer),
                        const SizedBox(width: 4),
                        Text(
                          l.jobPromptsAiBadge,
                          style: TextStyle(
                            fontSize: 11,
                            fontWeight: FontWeight.w700,
                            color: cs.onPrimaryContainer,
                          ),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      l.jobPromptsAiTitle,
                      style: tt.titleMedium,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  IconButton(
                    icon: const Icon(Icons.close_rounded),
                    onPressed: _generating ? null : () => Navigator.of(context).maybePop(),
                  ),
                ],
              ),
            ),
            const Divider(height: 1),
            Expanded(
              child: preview == null
                  ? _buildPreGenerateBody(context, l, cs, isDark, zh)
                  : _buildDiffPreviewBody(context, l, cs, isDark, zh, preview),
            ),
            if (preview == null)
              _buildPreGenerateFooter(context, l, cs)
            else
              _buildHitlDecisionFooter(context, l, cs),
          ],
        ),
      ),
    );
  }

  Widget _buildPreGenerateBody(
    BuildContext context,
    AppLocalizations l,
    ColorScheme cs,
    bool isDark,
    bool zh,
  ) {
    final fb = widget.entry.feedbackSummary;
    final okBg = isDark ? const Color(0x2434D399) : const Color(0xFFE7F7EE);
    final okFg = isDark ? const Color(0xFF6EE7B7) : const Color(0xFF15733D);
    final warnBg = isDark ? const Color(0x26F5A524) : const Color(0xFFFEF4E2);
    final warnFg = isDark ? const Color(0xFFFCD34D) : const Color(0xFF9A5B06);

    return ListView(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 16),
      children: [
        // Scoped feedback card
        Container(
          padding: const EdgeInsets.all(13),
          decoration: BoxDecoration(
            color: cs.surfaceContainerLow,
            borderRadius: BorderRadius.circular(kRadius),
            border: Border.all(color: cs.outlineVariant),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Icon(Icons.shield_outlined, size: 15, color: cs.primary),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      l.jobPromptsAiScopeNote,
                      style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: cs.onSurface),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 8),
              if (fb.totalCount == 0)
                Text(
                  l.jobPromptsAiSampleEmpty,
                  style: TextStyle(fontSize: 12.5, height: 1.45, color: cs.onSurfaceVariant),
                )
              else ...[
                Text(
                  l.jobPromptsAiSampleSummary(fb.totalCount, fb.selectedCount),
                  style: TextStyle(
                    fontSize: 12.5,
                    color: cs.onSurfaceVariant,
                    fontFeatures: const [FontFeature.tabularFigures()],
                  ),
                ),
                const SizedBox(height: 8),
                Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  children: [
                    if (fb.fullBreakdown.zhiyuReject > 0)
                      _CountChip(
                        label: zh
                            ? '知遇驳回 ${fb.fullBreakdown.zhiyuReject}'
                            : 'Zhiyu Reject ${fb.fullBreakdown.zhiyuReject}',
                        bg: cs.errorContainer,
                        fg: cs.onErrorContainer,
                      ),
                    if (fb.fullBreakdown.falsePositive > 0)
                      _CountChip(
                        label: zh
                            ? 'HR 误报 ${fb.fullBreakdown.falsePositive}'
                            : 'False Pos ${fb.fullBreakdown.falsePositive}',
                        bg: warnBg,
                        fg: warnFg,
                      ),
                    if (fb.fullBreakdown.falseNegative > 0)
                      _CountChip(
                        label: zh
                            ? 'HR 漏报 ${fb.fullBreakdown.falseNegative}'
                            : 'False Neg ${fb.fullBreakdown.falseNegative}',
                        bg: cs.primaryContainer,
                        fg: cs.onPrimaryContainer,
                      ),
                    if (fb.fullBreakdown.aligned > 0)
                      _CountChip(
                        label: zh
                            ? 'HR 认同 ${fb.fullBreakdown.aligned}'
                            : 'Aligned ${fb.fullBreakdown.aligned}',
                        bg: okBg,
                        fg: okFg,
                      ),
                  ],
                ),
                const SizedBox(height: 8),
                InkWell(
                  borderRadius: BorderRadius.circular(8),
                  onTap: () => setState(() => _samplesExpanded = !_samplesExpanded),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(vertical: 4),
                    child: Row(
                      children: [
                        Text(
                          _samplesExpanded
                              ? (zh ? '收起样本明细' : 'Hide sample details')
                              : (zh ? '查看送审样本明细 (${fb.items.length})' : 'View sample details (${fb.items.length})'),
                          style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: cs.primary),
                        ),
                        const SizedBox(width: 2),
                        Icon(
                          _samplesExpanded
                              ? Icons.keyboard_arrow_up_rounded
                              : Icons.keyboard_arrow_down_rounded,
                          size: 16,
                          color: cs.primary,
                        ),
                      ],
                    ),
                  ),
                ),
                if (_samplesExpanded) ...[
                  const SizedBox(height: 6),
                  for (final item in fb.items)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 8),
                      child: _FeedbackSampleCard(item: item, zh: zh),
                    ),
                ],
              ],
              if (fb.excludedUnattributedCount > 0) ...[
                const SizedBox(height: 8),
                Text(
                  zh
                      ? '已自动排除 ${fb.excludedUnattributedCount} 条缺少平台/账号归属的样本以防跨账号串入。'
                      : 'Excluded ${fb.excludedUnattributedCount} unattributed samples to prevent cross-account bleed.',
                  style: TextStyle(fontSize: 11.5, color: warnFg),
                ),
              ],
            ],
          ),
        ),
        const SizedBox(height: 14),
        Text(
          l.jobPromptsAiExtraHintLabel,
          style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: cs.onSurface),
        ),
        const SizedBox(height: 6),
        TextField(
          key: const Key('ai_calibrate_extra_hint_input'),
          controller: _extraHintCtrl,
          enabled: !_generating,
          minLines: 2,
          maxLines: 4,
          maxLength: 1000,
          decoration: InputDecoration(
            hintText: l.jobPromptsAiExtraHintPlaceholder,
            fillColor: cs.surfaceContainerLow,
          ),
        ),
        if (_error != null) ...[
          const SizedBox(height: 10),
          Container(
            key: const Key('ai_calibrate_error_banner'),
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: cs.errorContainer,
              borderRadius: BorderRadius.circular(12),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  _error!,
                  style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: cs.onErrorContainer),
                ),
                const SizedBox(height: 4),
                Text(
                  l.jobPromptsAiFailedHint,
                  style: TextStyle(fontSize: 11.5, color: cs.onErrorContainer.withValues(alpha: 0.85)),
                ),
              ],
            ),
          ),
        ],
      ],
    );
  }

  Widget _buildDiffPreviewBody(
    BuildContext context,
    AppLocalizations l,
    ColorScheme cs,
    bool isDark,
    bool zh,
    MobileJobPromptCalibrateResponse preview,
  ) {
    final diffLines = computeLineDiff(widget.currentDraftPrompt, _finalPromptCtrl.text);
    final stats = summarizeDiffStats(diffLines);
    final visibleSuggested = _visibleSuggestedKeywords(preview);
    final addBg = isDark ? const Color(0x2434D399) : const Color(0xFFE7F7EE);
    final addFg = isDark ? const Color(0xFF6EE7B7) : const Color(0xFF15733D);
    final delBg = isDark ? const Color(0xFF3B1719) : const Color(0xFFFDECEC);
    final delFg = isDark ? const Color(0xFFFFB4B6) : const Color(0xFFB4232A);

    return ListView(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 16),
      children: [
        // AI Revision Summary Card
        Container(
          padding: const EdgeInsets.all(13),
          decoration: BoxDecoration(
            color: cs.primaryContainer.withValues(alpha: isDark ? 0.35 : 0.45),
            borderRadius: BorderRadius.circular(kRadius),
            border: Border.all(color: cs.primary.withValues(alpha: 0.35)),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Text(
                      preview.model.isNotEmpty
                          ? '${l.jobPromptsAiBadge} · ${preview.model}'
                          : l.jobPromptsAiBadge,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w700, color: cs.onSurface),
                    ),
                  ),
                  const SizedBox(width: 8),
                  Text(
                    '+${stats.added}',
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w700,
                      color: addFg,
                      fontFeatures: const [FontFeature.tabularFigures()],
                    ),
                  ),
                  Text(' / ', style: TextStyle(fontSize: 12, color: cs.onSurfaceVariant)),
                  Text(
                    '-${stats.removed}',
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w700,
                      color: delFg,
                      fontFeatures: const [FontFeature.tabularFigures()],
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 8),
              for (final point in preview.changeSummary)
                Padding(
                  padding: const EdgeInsets.only(bottom: 4),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text('• ', style: TextStyle(fontSize: 13, color: cs.primary)),
                      Expanded(
                        child: Text(
                          point,
                          style: TextStyle(fontSize: 12.5, height: 1.4, color: cs.onSurface),
                        ),
                      ),
                    ],
                  ),
                ),
            ],
          ),
        ),
        if (visibleSuggested.isNotEmpty) ...[
          const SizedBox(height: 10),
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
            decoration: BoxDecoration(
              color: cs.surfaceContainerLow,
              borderRadius: BorderRadius.circular(kRadius),
              border: Border.all(color: cs.outlineVariant),
            ),
            child: Row(
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        l.jobPromptsAiMergeKeywords,
                        style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: cs.onSurface),
                      ),
                      const SizedBox(height: 3),
                      Text(
                        visibleSuggested.entries
                            .map((e) => '${platformDisplayLabel(e.key, zh: zh)}: ${e.value.join('、')}')
                            .join(' ｜ '),
                        style: TextStyle(fontSize: 11.5, color: cs.onSurfaceVariant),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 8),
                Switch(
                  key: const Key('ai_calibrate_merge_kw_switch'),
                  value: _mergeSuggestedKeywords,
                  onChanged: (v) => setState(() => _mergeSuggestedKeywords = v),
                ),
              ],
            ),
          ),
        ],
        const SizedBox(height: 12),
        // Diff vs Final Edit 2-segment toggle
        Container(
          padding: const EdgeInsets.all(3),
          decoration: BoxDecoration(
            color: cs.surfaceContainerHigh,
            borderRadius: BorderRadius.circular(10),
          ),
          child: Row(
            children: [
              Expanded(
                child: _ModeTabBtn(
                  key: const Key('ai_calibrate_tab_diff'),
                  label: l.jobPromptsAiTabDiff,
                  active: !_editingFinal,
                  onTap: () => setState(() => _editingFinal = false),
                ),
              ),
              const SizedBox(width: 4),
              Expanded(
                child: _ModeTabBtn(
                  key: const Key('ai_calibrate_tab_edit'),
                  label: l.jobPromptsAiTabEdit,
                  active: _editingFinal,
                  onTap: () => setState(() => _editingFinal = true),
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: 10),
        if (_editingFinal)
          TextField(
            key: const Key('ai_calibrate_final_editor'),
            controller: _finalPromptCtrl,
            minLines: 10,
            maxLines: null,
            maxLength: kMaxJobPromptChars,
            style: TextStyle(fontSize: 13.5, height: 1.58, color: cs.onSurface),
            decoration: InputDecoration(fillColor: cs.surfaceContainerLow),
            onChanged: (_) => setState(() {}),
          )
        else
          Container(
            key: const Key('ai_calibrate_diff_view'),
            decoration: BoxDecoration(
              color: cs.surfaceContainerLow,
              borderRadius: BorderRadius.circular(kRadius),
              border: Border.all(color: cs.outlineVariant),
            ),
            clipBehavior: Clip.antiAlias,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                for (final line in diffLines)
                  Container(
                    color: switch (line.type) {
                      DiffLineType.add => addBg,
                      DiffLineType.remove => delBg,
                      DiffLineType.same => Colors.transparent,
                    },
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 3),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        SizedBox(
                          width: 14,
                          child: Text(
                            switch (line.type) {
                              DiffLineType.add => '+',
                              DiffLineType.remove => '-',
                              DiffLineType.same => ' ',
                            },
                            style: TextStyle(
                              fontSize: 13,
                              fontWeight: FontWeight.w700,
                              color: switch (line.type) {
                                DiffLineType.add => addFg,
                                DiffLineType.remove => delFg,
                                DiffLineType.same => cs.outline,
                              },
                            ),
                          ),
                        ),
                        Expanded(
                          child: Text(
                            line.text.isEmpty ? ' ' : line.text,
                            style: TextStyle(
                              fontSize: 13,
                              height: 1.55,
                              color: switch (line.type) {
                                DiffLineType.add => addFg,
                                DiffLineType.remove => delFg,
                                DiffLineType.same => cs.onSurfaceVariant,
                              },
                              decoration: line.type == DiffLineType.remove
                                  ? TextDecoration.lineThrough
                                  : TextDecoration.none,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
              ],
            ),
          ),
      ],
    );
  }

  Widget _buildPreGenerateFooter(BuildContext context, AppLocalizations l, ColorScheme cs) {
    return Container(
      decoration: BoxDecoration(
        color: cs.surfaceContainerLowest,
        border: Border(top: BorderSide(color: cs.outlineVariant, width: 0.5)),
      ),
      child: SafeArea(
        top: false,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 10, 16, 12),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              SizedBox(
                height: 44,
                child: FilledButton.icon(
                  key: const Key('ai_calibrate_generate_btn'),
                  onPressed: _generating ? null : () => unawaited(_generate()),
                  icon: _generating
                      ? const SizedBox(
                          width: 16,
                          height: 16,
                          child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                        )
                      : const Icon(Icons.auto_awesome_rounded, size: 17),
                  label: Text(_generating ? l.jobPromptsAiGenerating : l.jobPromptsAiGenerateBtn),
                ),
              ),
              const SizedBox(height: 6),
              Text(
                l.jobPromptsAiPreviewNotice,
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 11, color: cs.onSurfaceVariant),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildHitlDecisionFooter(BuildContext context, AppLocalizations l, ColorScheme cs) {
    return Container(
      decoration: BoxDecoration(
        color: cs.surfaceContainerLowest,
        border: Border(top: BorderSide(color: cs.outlineVariant, width: 0.5)),
      ),
      child: SafeArea(
        top: false,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(12, 10, 12, 12),
          child: Row(
            children: [
              SizedBox(
                height: 44,
                child: OutlinedButton(
                  key: const Key('ai_calibrate_discard_btn'),
                  style: OutlinedButton.styleFrom(
                    padding: const EdgeInsets.symmetric(horizontal: 12),
                  ),
                  onPressed: () => Navigator.of(context).pop(null),
                  child: Text(
                    l.jobPromptsAiDiscard,
                    maxLines: 1,
                    softWrap: false,
                    style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600),
                  ),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: SizedBox(
                  height: 44,
                  child: OutlinedButton(
                    key: const Key('ai_calibrate_apply_draft_btn'),
                    style: OutlinedButton.styleFrom(
                      padding: const EdgeInsets.symmetric(horizontal: 10),
                    ),
                    onPressed: () => _apply(JobPromptCalibrateApplyMode.draft),
                    child: Text(
                      l.jobPromptsAiApplyDraft,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600),
                    ),
                  ),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: SizedBox(
                  height: 44,
                  child: FilledButton(
                    key: const Key('ai_calibrate_apply_finalize_btn'),
                    style: FilledButton.styleFrom(
                      padding: const EdgeInsets.symmetric(horizontal: 10),
                    ),
                    onPressed: () => _apply(JobPromptCalibrateApplyMode.finalize),
                    child: Text(
                      l.jobPromptsAiApplyFinalize,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600),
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

class _ModeTabBtn extends StatelessWidget {
  const _ModeTabBtn({
    super.key,
    required this.label,
    required this.active,
    required this.onTap,
  });

  final String label;
  final bool active;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Material(
      color: active ? cs.surfaceContainerLowest : Colors.transparent,
      borderRadius: BorderRadius.circular(8),
      child: InkWell(
        borderRadius: BorderRadius.circular(8),
        onTap: onTap,
        child: SizedBox(
          height: 32,
          child: Center(
            child: Text(
              label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: 12.5,
                fontWeight: active ? FontWeight.w600 : FontWeight.w500,
                color: active ? cs.onSurface : cs.onSurfaceVariant,
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _CountChip extends StatelessWidget {
  const _CountChip({required this.label, required this.bg, required this.fg});

  final String label;
  final Color bg;
  final Color fg;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
      decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(999)),
      child: Text(
        label,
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

class _FeedbackSampleCard extends StatelessWidget {
  const _FeedbackSampleCard({required this.item, required this.zh});

  final JobPromptFeedbackItem item;
  final bool zh;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final tagLabel = item.isZhiyuBusinessReject
        ? (zh ? '知遇业务驳回 · ${item.reviewerName ?? '面试官'}' : 'Zhiyu Reject')
        : switch (item.humanVerdict) {
            'false_positive' => zh ? 'HR 校准 · 误报' : 'HR · False Pos',
            'false_negative' => zh ? 'HR 校准 · 漏报' : 'HR · False Neg',
            _ => zh ? 'HR 校准 · 认同' : 'HR · Aligned',
          };
    final primaryNote = item.isZhiyuBusinessReject
        ? (item.calibrationNote.trim().isNotEmpty ? item.calibrationNote.trim() : (zh ? '业务筛选不合适' : 'Rejected'))
        : item.noteOrigin == 'legacy_copied_ai'
            ? (zh ? '旧版快捷操作（未填独立手写理由）' : 'Legacy quick action (no manual note)')
            : (item.calibrationNote.trim().isNotEmpty
                ? item.calibrationNote.trim()
                : (zh ? '未填独立手写理由' : 'No manual note'));

    return Container(
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: cs.surfaceContainerLowest,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: cs.outlineVariant, width: 0.7),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                decoration: BoxDecoration(
                  color: item.isZhiyuBusinessReject ? cs.errorContainer : cs.surfaceContainer,
                  borderRadius: BorderRadius.circular(5),
                ),
                child: Text(
                  tagLabel,
                  style: TextStyle(
                    fontSize: 10.5,
                    fontWeight: FontWeight.w600,
                    color: item.isZhiyuBusinessReject ? cs.onErrorContainer : cs.onSurfaceVariant,
                  ),
                ),
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  item.name ?? item.uid,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: cs.onSurface),
                ),
              ),
            ],
          ),
          const SizedBox(height: 4),
          Text(primaryNote, style: TextStyle(fontSize: 12, color: cs.onSurface)),
          if ((item.aiReason ?? '').trim().isNotEmpty && item.aiReason!.trim() != primaryNote) ...[
            const SizedBox(height: 3),
            Text(
              '${zh ? 'AI 原初筛依据：' : 'AI original reason: '}${item.aiReason!.trim()}',
              style: TextStyle(fontSize: 11, color: cs.onSurfaceVariant),
            ),
          ],
        ],
      ),
    );
  }
}
