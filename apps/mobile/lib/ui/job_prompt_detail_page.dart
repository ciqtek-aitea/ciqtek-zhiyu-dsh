import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/job_prompt_handoff.dart';
import '../core/job_prompt_models.dart';
import '../core/job_prompt_quality.dart';
import '../core/recruiting_api.dart';
import '../core/recruiting_models.dart';
import '../core/zhilian_keywords.dart';
import '../l10n/app_localizations.dart';
import '../state/job_prompts_state.dart';
import '../state/recruiting_state.dart';
import 'job_prompt_calibrate_sheet.dart';
import 'job_prompt_guardrail_dialog.dart';
import 'job_prompt_history_sheet.dart';
import 'recruiting_batches_view.dart';
import 'theme.dart';

/// Screen B: Job Prompt Detail & Editor Page (Navigator.push hides bottom 5-tab bar).
/// Implements Item #803 real-time completeness self-check, anti-short-overwrite guard,
/// Zhilian single-short-keyword 1-tap split, HITL AI Diff, version rollback, 409 conflict
/// dialog, unsaved-leave PopScope guard, and neutral @zp handoff (NEVER auto-sent).
class JobPromptDetailPage extends ConsumerStatefulWidget {
  const JobPromptDetailPage({
    super.key,
    required this.initialEntry,
    this.isOfflineSnapshot = false,
    this.snapshotSyncedAt,
  });

  final MobileJobPromptEntry initialEntry;
  final bool isOfflineSnapshot;
  final String? snapshotSyncedAt;

  @override
  ConsumerState<JobPromptDetailPage> createState() => _JobPromptDetailPageState();
}

class _JobPromptDetailPageState extends ConsumerState<JobPromptDetailPage> {
  late MobileJobPromptEntry _entry;
  late final TextEditingController _promptCtrl;
  final Map<String, TextEditingController> _kwCtrls = <String, TextEditingController>{};
  final TextEditingController _exclCtrl = TextEditingController();
  late List<String> _excludedCompanies;

  bool _keywordsExpanded = false;
  bool _excludedExpanded = false;
  bool _loadingDetail = false;
  bool _saving = false;
  bool _allowPopOnce = false;

  @override
  void initState() {
    super.initState();
    _entry = widget.initialEntry;
    _promptCtrl = TextEditingController(text: _entry.prompt);
    _excludedCompanies = [..._entry.excludedCompanies];
    for (final p in kRecruitingPlatforms) {
      _kwCtrls[p] = TextEditingController(
        text: (_entry.platformKeywords[p] ?? const <String>[]).join('、'),
      );
    }
    _keywordsExpanded = _entry.platformKeywords.isNotEmpty;
    _excludedExpanded = _excludedCompanies.isNotEmpty;
    if (_entry.isSummaryOnly && !widget.isOfflineSnapshot) {
      _loadingDetail = true;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) unawaited(_loadFullEntryDetail());
      });
    }
  }

  Future<void> _loadFullEntryDetail() async {
    try {
      final full = await ref.read(jobPromptsProvider.notifier).loadEntryDetail(
            _entry.jobKey,
            entryKey: _entry.entryKey,
          );
      if (!mounted) return;
      setState(() {
        _loadingDetail = false;
        if (full != null) {
          _syncFromEntry(full);
          _keywordsExpanded = _entry.platformKeywords.isNotEmpty;
          _excludedExpanded = _excludedCompanies.isNotEmpty;
        }
      });
    } catch (_) {
      if (!mounted) return;
      setState(() => _loadingDetail = false);
    }
  }

  @override
  void dispose() {
    _promptCtrl.dispose();
    _exclCtrl.dispose();
    for (final c in _kwCtrls.values) {
      c.dispose();
    }
    super.dispose();
  }

  List<String> _enabledPlatforms() {
    final list = ref.read(jobPromptsProvider).enabledPlatforms;
    return list.isNotEmpty ? list : kRecruitingPlatforms;
  }

  Map<String, List<String>> _currentKeywordsMap(List<String> enabledPlatforms) {
    final out = <String, List<String>>{};
    for (final p in enabledPlatforms) {
      final parsed = parseKeywordsInput(_kwCtrls[p]?.text ?? '');
      if (parsed.isNotEmpty) out[p] = parsed;
    }
    return out;
  }

  bool _isDirtyFor(List<String> enabledPlatforms) {
    if (_promptCtrl.text != _entry.prompt) return true;
    final normExclNow = normalizeExcludedCompanies(_excludedCompanies);
    final normExclSaved = normalizeExcludedCompanies(_entry.excludedCompanies);
    if (normExclNow.length != normExclSaved.length) return true;
    for (var i = 0; i < normExclNow.length; i++) {
      if (normExclNow[i].toLowerCase() != normExclSaved[i].toLowerCase()) return true;
    }
    final nowKw = _currentKeywordsMap(enabledPlatforms);
    for (final p in enabledPlatforms) {
      final a = nowKw[p] ?? const <String>[];
      final b = _entry.platformKeywords[p] ?? const <String>[];
      if (a.length != b.length) return true;
      for (var i = 0; i < a.length; i++) {
        if (a[i].toLowerCase() != b[i].toLowerCase()) return true;
      }
    }
    return false;
  }

  void _syncFromEntry(MobileJobPromptEntry updated) {
    _entry = updated;
    _promptCtrl.text = updated.prompt;
    _excludedCompanies = [...updated.excludedCompanies];
    for (final p in kRecruitingPlatforms) {
      _kwCtrls[p]?.text = (updated.platformKeywords[p] ?? const <String>[]).join('、');
    }
  }

  void _addExcludedCompany() {
    final raw = _exclCtrl.text.trim();
    if (raw.length < 2) return;
    final next = normalizeExcludedCompanies([..._excludedCompanies, raw]);
    setState(() {
      _excludedCompanies = next;
      _exclCtrl.clear();
    });
  }

  Future<void> _handlePopAttempt(bool isOffline, List<String> enabledPlatforms) async {
    if (_saving) return;
    if (isOffline || !_isDirtyFor(enabledPlatforms)) {
      if (mounted) Navigator.of(context).pop();
      return;
    }
    final l = AppLocalizations.of(context);
    final choice = await showJobPromptGuardrailDialog<String>(
      context: context,
      dialogKey: const Key('jp_unsaved_leave_dialog'),
      title: l.jobPromptsLeaveTitle,
      content: Text(l.jobPromptsLeaveBody),
      actions: [
        GuardrailDialogAction<String>(
          key: const Key('jp_leave_save_btn'),
          label: l.jobPromptsLeaveSave,
          value: 'save',
          variant: GuardrailActionVariant.primary,
        ),
        GuardrailDialogAction<String>(
          key: const Key('jp_leave_continue_btn'),
          label: l.jobPromptsLeaveContinue,
          value: 'continue',
          variant: GuardrailActionVariant.secondary,
        ),
        GuardrailDialogAction<String>(
          key: const Key('jp_leave_discard_btn'),
          label: l.jobPromptsLeaveDiscard,
          value: 'discard',
          variant: GuardrailActionVariant.destructiveTertiary,
        ),
      ],
    );
    if (!mounted) return;
    if (choice == 'discard') {
      setState(() => _allowPopOnce = true);
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) Navigator.of(context).pop();
      });
    } else if (choice == 'save') {
      final ok = await _executeSave(finalize: false);
      if (ok && mounted) {
        setState(() => _allowPopOnce = true);
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted) Navigator.of(context).pop();
        });
      }
    }
  }

  Future<bool> _executeSave({
    required bool finalize,
    String? overridePrompt,
    Map<String, List<String>>? overrideKeywords,
    String? revisionSummary,
    int? feedbackCount,
    bool confirmShrink = false,
    bool forceOverwrite = false,
  }) async {
    if (_saving) return false;
    final l = AppLocalizations.of(context);
    final zh = Localizations.localeOf(context).languageCode == 'zh';
    final enabledPlatforms = _enabledPlatforms();
    final promptText = (overridePrompt ?? _promptCtrl.text).trim();
    final excluded = normalizeExcludedCompanies(_excludedCompanies);
    final kws = overrideKeywords ?? _currentKeywordsMap(enabledPlatforms);

    if (promptText.isEmpty) {
      _showIncompleteDialog([l.jobPromptsQualityGateMissing]);
      return false;
    }

    // Client-side pre-check for immediate feedback on finalize (server remains authoritative!)
    if (finalize) {
      final q = assessJobPromptQuality(promptText, excludedCompanies: excluded, zh: zh);
      if (!q.isComplete) {
        await _showIncompleteDialog(q.missingReasons);
        return false;
      }
    }

    final targetStatus = finalize
        ? 'calibrated'
        : (_entry.calibrationStatus == 'calibrated' ? 'calibrated' : 'calibrating');

    setState(() => _saving = true);
    try {
      final result = await ref.read(jobPromptsProvider.notifier).savePrompt(
            jobKey: _entry.jobKey,
            req: MobileJobPromptSaveRequest(
              platform: _entry.platform,
              accountId: _entry.isScopedAccount ? _entry.accountId : null,
              accountLabel: _entry.isScopedAccount ? _entry.accountLabel : null,
              accountName: _entry.isScopedAccount ? _entry.accountName : null,
              jobId: _entry.isScopedAccount ? _entry.jobId : null,
              jobTitle: _entry.jobTitle,
              prompt: promptText,
              platformKeywords: kws,
              excludedCompanies: excluded,
              calibrationStatus: targetStatus,
              revisionSummary: revisionSummary,
              feedbackCount: feedbackCount,
              expectedVersion: forceOverwrite ? null : _entry.version,
              confirmShrink: confirmShrink ? true : null,
            ),
          );
      if (!mounted) return true;
      setState(() {
        _saving = false;
        if (result.entry != null) {
          _syncFromEntry(result.entry!);
        } else {
          _promptCtrl.text = promptText;
        }
      });

      if (finalize) {
        await _showFinalizeSuccessDialog(result.version);
      } else {
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(
          SnackBar(content: Text(l.jobPromptsSavedToast(result.version))),
        );
      }
      return true;
    } on RecruitingApiException catch (e) {
      if (!mounted) return false;
      setState(() => _saving = false);
      if (e.kind == RecruitingErrorKind.promptIncomplete) {
        final rawReasons = e.details?['missingReasons'];
        final reasons = rawReasons is List
            ? rawReasons.map((r) => '$r').where((s) => s.trim().isNotEmpty).toList()
            : [e.message];
        await _showIncompleteDialog(reasons);
        return false;
      }
      if (e.kind == RecruitingErrorKind.promptShortOverwriteBlocked) {
        final existingChars = (e.details?['existingEffectiveChars'] as num?)?.toInt() ??
            countEffectivePromptChars(_entry.prompt);
        final incomingChars = (e.details?['incomingEffectiveChars'] as num?)?.toInt() ??
            countEffectivePromptChars(promptText);
        final confirmed = await _showShrinkDialog(existingChars, incomingChars);
        if (confirmed && mounted) {
          return _executeSave(
            finalize: finalize,
            overridePrompt: promptText,
            overrideKeywords: kws,
            revisionSummary: revisionSummary,
            feedbackCount: feedbackCount,
            confirmShrink: true,
            forceOverwrite: forceOverwrite,
          );
        }
        return false;
      }
      if (e.kind == RecruitingErrorKind.promptVersionConflict) {
        final currentVer = (e.details?['currentVersion'] as num?)?.toInt() ?? (_entry.version + 1);
        final action = await _showConflictDialog(currentVer, _entry.version);
        if (!mounted) return false;
        if (action == 'load') {
          await Clipboard.setData(ClipboardData(text: promptText));
          await ref.read(jobPromptsProvider.notifier).refresh();
          if (!mounted) return false;
          final refreshed = ref.read(jobPromptsProvider).findByEntryKey(_entry.entryKey);
          if (refreshed != null) {
            setState(() => _syncFromEntry(refreshed));
          }
          return false;
        }
        if (action == 'overwrite') {
          return _executeSave(
            finalize: finalize,
            overridePrompt: promptText,
            overrideKeywords: kws,
            revisionSummary: revisionSummary,
            feedbackCount: feedbackCount,
            confirmShrink: confirmShrink,
            forceOverwrite: true,
          );
        }
        return false;
      }
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(
        SnackBar(
          content: Text(e.message.isNotEmpty ? e.message : l.actionFailed),
          backgroundColor: Theme.of(context).colorScheme.error,
        ),
      );
      return false;
    } catch (e) {
      if (!mounted) return false;
      setState(() => _saving = false);
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(
        SnackBar(
          content: Text('$e'),
          backgroundColor: Theme.of(context).colorScheme.error,
        ),
      );
      return false;
    }
  }

  Future<void> _openAiCalibrate() async {
    if (_saving) return;
    final enabledPlatforms = _enabledPlatforms();
    final decision = await showJobPromptCalibrateSheet(
      context: context,
      entry: _entry,
      currentDraftPrompt: _promptCtrl.text,
      currentPlatformKeywords: _currentKeywordsMap(enabledPlatforms),
      enabledPlatforms: enabledPlatforms,
    );
    if (decision == null || !mounted) return;
    // Re-verify target snapshot before saving HITL Diff decision
    if (!decision.targetSnapshot.matches(_entry.toTargetSnapshot())) {
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(
        const SnackBar(content: Text('目标岗位或基准版本已变更，已阻断旧 Diff 应用，请重新生成。')),
      );
      return;
    }
    final summary = decision.changeSummary.take(2).join('；');
    await _executeSave(
      finalize: decision.mode == JobPromptCalibrateApplyMode.finalize,
      overridePrompt: decision.revisedPrompt,
      overrideKeywords: decision.mergedKeywords,
      revisionSummary: summary.isNotEmpty ? summary : null,
      feedbackCount: decision.usedFeedbackCount,
    );
  }

  Future<void> _openHistory(bool isOffline) async {
    final l = AppLocalizations.of(context);
    final outcome = await showJobPromptHistorySheet(
      context: context,
      entry: _entry,
      enabledPlatforms: _enabledPlatforms(),
      isOffline: isOffline,
    );
    if (outcome == null || !mounted) return;
    if (outcome.conflictException != null) {
      final currentVer =
          (outcome.conflictException!.details?['currentVersion'] as num?)?.toInt() ?? (_entry.version + 1);
      final action = await _showConflictDialog(currentVer, _entry.version);
      if (action == 'load' && mounted) {
        await ref.read(jobPromptsProvider.notifier).refresh();
        if (!mounted) return;
        final refreshed = ref.read(jobPromptsProvider).findByEntryKey(_entry.entryKey);
        if (refreshed != null) setState(() => _syncFromEntry(refreshed));
      }
      return;
    }
    if (outcome.restoredResult != null) {
      setState(() {
        if (outcome.restoredResult!.entry != null) {
          _syncFromEntry(outcome.restoredResult!.entry!);
        }
      });
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(
        SnackBar(
          content: Text(
            l.jobPromptsRolledBackToast(
              outcome.targetVersion ?? 1,
              outcome.restoredResult!.version,
            ),
          ),
        ),
      );
    }
  }

  void _handoffToZp() {
    final l = AppLocalizations.of(context);
    final zh = Localizations.localeOf(context).languageCode == 'zh';
    final prefill = buildNeutralBotHandoffCommand(
      entry: _entry,
      enabledPlatforms: _enabledPlatforms(),
      zh: zh,
    );
    ref.read(pendingChatNavigationProvider.notifier).request(
          botHandle: 'zp',
          fallbackHandle: 'zp',
          prefillText: prefill,
          missingBotMessage: l.jobPromptsZpMissingFallback,
        );
  }

  Future<void> _showIncompleteDialog(List<String> reasons) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    return showJobPromptGuardrailDialog<void>(
      context: context,
      dialogKey: const Key('jp_incomplete_dialog'),
      title: l.jobPromptsIncompleteTitle,
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          for (final r in reasons)
            Padding(
              padding: const EdgeInsets.only(bottom: 6),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Icon(Icons.error_outline_rounded, size: 16, color: cs.error),
                  const SizedBox(width: 6),
                  Expanded(child: Text(r, style: const TextStyle(fontSize: 13.5, height: 1.4))),
                ],
              ),
            ),
        ],
      ),
      actions: [
        GuardrailDialogAction<void>(
          label: l.jobPromptsIncompleteReturn,
          value: null,
          variant: GuardrailActionVariant.primary,
        ),
      ],
    );
  }

  Future<bool> _showShrinkDialog(int existingChars, int incomingChars) async {
    final l = AppLocalizations.of(context);
    final res = await showJobPromptGuardrailDialog<bool>(
      context: context,
      dialogKey: const Key('jp_shrink_guard_dialog'),
      title: l.jobPromptsShrinkTitle,
      content: Text(l.jobPromptsShrinkBody(existingChars, incomingChars)),
      actions: [
        GuardrailDialogAction<bool>(
          label: l.jobPromptsShrinkKeepEditing,
          value: false,
          variant: GuardrailActionVariant.primary,
        ),
        GuardrailDialogAction<bool>(
          key: const Key('jp_shrink_confirm_btn'),
          label: l.jobPromptsShrinkConfirm,
          value: true,
          variant: GuardrailActionVariant.destructiveSecondary,
        ),
      ],
    );
    return res == true;
  }

  Future<String?> _showConflictDialog(int currentVer, int expectedVer) {
    final l = AppLocalizations.of(context);
    return showJobPromptGuardrailDialog<String?>(
      context: context,
      dialogKey: const Key('jp_conflict_409_dialog'),
      title: l.jobPromptsConflictTitle(currentVer),
      content: Text(l.jobPromptsConflictBody(currentVer, expectedVer)),
      actions: [
        GuardrailDialogAction<String?>(
          key: const Key('jp_conflict_load_latest_btn'),
          label: l.jobPromptsConflictLoadLatest(currentVer),
          value: 'load',
          variant: GuardrailActionVariant.primary,
        ),
        GuardrailDialogAction<String?>(
          key: const Key('jp_conflict_overwrite_btn'),
          label: l.jobPromptsConflictOverwrite(currentVer),
          value: 'overwrite',
          variant: GuardrailActionVariant.secondary,
        ),
        GuardrailDialogAction<String?>(
          key: const Key('jp_conflict_cancel_btn'),
          label: l.cancel,
          value: null,
          variant: GuardrailActionVariant.tertiary,
        ),
      ],
    );
  }

  Future<void> _showFinalizeSuccessDialog(int version) async {
    final l = AppLocalizations.of(context);
    final goZp = await showJobPromptGuardrailDialog<bool>(
      context: context,
      dialogKey: const Key('jp_finalize_success_dialog'),
      title: l.jobPromptsFinalizeSuccessTitle(version),
      content: Text(l.jobPromptsFinalizeSuccessBody),
      actions: [
        GuardrailDialogAction<bool>(
          key: const Key('jp_finalize_go_zp_btn'),
          label: l.jobPromptsFinalizeGoZp,
          value: true,
          variant: GuardrailActionVariant.primary,
        ),
        GuardrailDialogAction<bool>(
          label: l.jobPromptsFinalizeStay,
          value: false,
          variant: GuardrailActionVariant.secondary,
        ),
      ],
    );
    if (goZp == true && mounted) {
      _handoffToZp();
    }
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final zh = Localizations.localeOf(context).languageCode == 'zh';

    final listState = ref.watch(jobPromptsProvider);
    final isOffline = widget.isOfflineSnapshot || ref.watch(recruitingApiProvider) == null;
    final enabledPlatforms = listState.loadedOnce && listState.enabledPlatforms.isNotEmpty
        ? listState.enabledPlatforms
        : (_entry.platforms.isNotEmpty ? _entry.platforms : kRecruitingPlatforms);
    final dirty = _isDirtyFor(enabledPlatforms);
    final liveQuality = assessJobPromptQuality(
      _promptCtrl.text,
      excludedCompanies: _excludedCompanies,
      zh: zh,
    );
    final keyboardVisible = MediaQuery.viewInsetsOf(context).bottom > 0;

    final okBg = isDark ? const Color(0x2434D399) : const Color(0xFFE7F7EE);
    final okFg = isDark ? const Color(0xFF6EE7B7) : const Color(0xFF15733D);
    final warnBg = isDark ? const Color(0x26F5A524) : const Color(0xFFFEF4E2);
    final warnFg = isDark ? const Color(0xFFFCD34D) : const Color(0xFF9A5B06);

    final configuredKwPlatforms = enabledPlatforms
        .where((p) => parseKeywordsInput(_kwCtrls[p]?.text ?? '').isNotEmpty)
        .length;
    final zhilianOpen = enabledPlatforms.contains('zhilian');
    final zhilianAudit = zhilianOpen
        ? inspectZhilianKeywords(parseKeywordsInput(_kwCtrls['zhilian']?.text ?? ''))
        : null;

    final showHandoffPrimary = _entry.isCalibrated && !dirty;
    final effectiveSyncedAt = widget.snapshotSyncedAt ?? listState.lastSyncedAt ?? _entry.updatedAt;
    final syncedTime = (effectiveSyncedAt != null && effectiveSyncedAt.trim().isNotEmpty)
        ? _formatTimestamp(effectiveSyncedAt)
        : null;
    final disabledFg = isDark ? const Color(0xFF8B92A0) : cs.onSurface.withValues(alpha: 0.44);
    final disabledBg = isDark ? const Color(0xFF1F2229) : cs.surfaceContainerLow;
    final disabledBorder = isDark ? const Color(0xFF363A45) : cs.outlineVariant;
    final aiDisabled = isOffline || _saving || _loadingDetail;
    final saveDisabled = isOffline || _saving || _loadingDetail || !dirty;
    final primaryDisabled = isOffline || _saving || _loadingDetail;

    return PopScope(
      canPop: _allowPopOnce || isOffline || !dirty,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop) {
          unawaited(_handlePopAttempt(isOffline, enabledPlatforms));
        }
      },
      child: Scaffold(
        key: const Key('job_prompt_detail_page'),
        backgroundColor: cs.surface,
        appBar: AppBar(
          toolbarHeight: 48,
          centerTitle: false,
          titleSpacing: 0,
          title: Text(
            _entry.jobTitle,
            style: tt.titleMedium,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
          actions: [
            TextButton.icon(
              key: const Key('jp_detail_history_btn'),
              onPressed: () => unawaited(_openHistory(isOffline)),
              icon: const Icon(Icons.history_rounded, size: 17),
              label: Text(
                _entry.version > 0 ? '${l.jobPromptsHistoryBtn} v${_entry.version}' : l.jobPromptsHistoryBtn,
                style: const TextStyle(
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                  fontFeatures: [FontFeature.tabularFigures()],
                ),
              ),
            ),
          ],
        ),
        body: _loadingDetail
            ? Center(
                key: const Key('jp_detail_loading'),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    const CircularProgressIndicator(),
                    const SizedBox(height: 14),
                    Text(
                      l.jobPromptsLoadingDetail,
                      style: tt.bodyMedium?.copyWith(color: cs.onSurfaceVariant),
                    ),
                  ],
                ),
              )
            : Column(
          children: [
            if (isOffline)
              Container(
                key: const Key('jp_detail_offline_banner'),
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
            Expanded(
              child: ListView(
                key: const Key('jp_detail_scroll'),
                padding: const EdgeInsets.fromLTRB(16, 10, 16, 20),
                children: [
                  // 1. Metadata strip
                  Wrap(
                    spacing: 6,
                    runSpacing: 6,
                    crossAxisAlignment: WrapCrossAlignment.center,
                    children: [
                      if (_entry.isScopedAccount && _entry.platform != 'all')
                        MobileAccountBadge(
                          platform: _entry.platform,
                          accountId: _entry.accountId,
                          accountLabel: _entry.accountLabel,
                          accountName: _entry.accountName,
                          accountDisplayName: _entry.accountDisplayName,
                          configuredAccounts: listState.configuredAccounts,
                          multiAccount: listState.isPlatformMultiAccount(_entry.platform),
                          zh: zh,
                        )
                      else if (_entry.platforms.isNotEmpty)
                        _DetailTag(
                          label: _entry.platforms.map((p) => platformDisplayLabel(p, zh: zh)).join(' · '),
                        ),
                      _DetailTag(
                        label: switch (_entry.jobStatus) {
                          'active' => l.jobPromptsLifecycleActive,
                          'offline' => l.jobPromptsLifecycleOffline,
                          _ => l.jobPromptsLifecycleUnknown,
                        },
                        outlined: true,
                      ),
                      _DetailTag(
                        label: _entry.isMissingPrompt
                            ? l.jobPromptsStatusMissing
                            : switch (_entry.calibrationStatus) {
                                'calibrated' => l.jobPromptsStatusCalibrated,
                                'calibrating' => l.jobPromptsStatusCalibrating,
                                _ => l.jobPromptsStatusDraft,
                              },
                        bg: _entry.isMissingPrompt
                            ? cs.errorContainer
                            : (_entry.isCalibrated ? okBg : warnBg),
                        fg: _entry.isMissingPrompt
                            ? cs.onErrorContainer
                            : (_entry.isCalibrated ? okFg : warnFg),
                      ),
                      if ((_entry.updatedAt ?? '').isNotEmpty)
                        Text(
                          _formatTimestamp(_entry.updatedAt!),
                          style: TextStyle(
                            fontSize: 11.5,
                            color: cs.onSurfaceVariant,
                            fontFeatures: const [FontFeature.tabularFigures()],
                          ),
                        ),
                    ],
                  ),
                  if (_entry.autoPushReadOnly?.enabled == true) ...[
                    const SizedBox(height: 8),
                    Container(
                      key: const Key('jp_autopush_readonly_banner'),
                      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                      decoration: BoxDecoration(
                        color: cs.primaryContainer.withValues(alpha: isDark ? 0.35 : 0.65),
                        borderRadius: BorderRadius.circular(11),
                      ),
                      child: Row(
                        children: [
                          Icon(Icons.bolt_rounded, size: 15, color: cs.onPrimaryContainer),
                          const SizedBox(width: 6),
                          Expanded(
                            child: Text(
                              l.jobPromptsAutoPushReadOnlyBanner(_entry.autoPushReadOnly!.reviewerCount),
                              style: TextStyle(
                                fontSize: 12,
                                fontWeight: FontWeight.w500,
                                color: cs.onPrimaryContainer,
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                  if (_entry.duplicateConflict.hasBlockingConflict) ...[
                    const SizedBox(height: 8),
                    Container(
                      key: const Key('jp_duplicate_conflict_banner'),
                      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                      decoration: BoxDecoration(
                        color: cs.errorContainer,
                        borderRadius: BorderRadius.circular(11),
                      ),
                      child: Row(
                        children: [
                          Icon(Icons.warning_amber_rounded, size: 16, color: cs.onErrorContainer),
                          const SizedBox(width: 6),
                          Expanded(
                            child: Text(
                              _entry.duplicateConflict.warningMessage ?? l.jobPromptsConflictBadge,
                              style: TextStyle(fontSize: 12, color: cs.onErrorContainer),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                  const SizedBox(height: 10),

                  // 2. Sticky/top Item #803 Live Completeness Self-Check Card
                  Container(
                    key: const Key('jp_quality_gate_card'),
                    padding: const EdgeInsets.all(12),
                    decoration: BoxDecoration(
                      color: cs.surfaceContainerLowest,
                      borderRadius: BorderRadius.circular(kRadius),
                      border: Border.all(
                        color: liveQuality.isComplete
                            ? okFg.withValues(alpha: 0.35)
                            : (_promptCtrl.text.trim().isEmpty
                                ? cs.error.withValues(alpha: 0.45)
                                : warnFg.withValues(alpha: 0.4)),
                      ),
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            Icon(
                              liveQuality.isComplete
                                  ? Icons.check_circle_rounded
                                  : (_promptCtrl.text.trim().isEmpty
                                      ? Icons.cancel_rounded
                                      : Icons.info_rounded),
                              size: 16,
                              color: liveQuality.isComplete
                                  ? okFg
                                  : (_promptCtrl.text.trim().isEmpty ? cs.error : warnFg),
                            ),
                            const SizedBox(width: 6),
                            Expanded(
                              child: Text(
                                liveQuality.isComplete
                                    ? l.jobPromptsQualityGateReady
                                    : (_promptCtrl.text.trim().isEmpty
                                        ? l.jobPromptsQualityGateMissing
                                        : l.jobPromptsQualityGateIncomplete),
                                style: TextStyle(
                                  fontSize: 13,
                                  fontWeight: FontWeight.w600,
                                  color: liveQuality.isComplete
                                      ? okFg
                                      : (_promptCtrl.text.trim().isEmpty ? cs.error : warnFg),
                                ),
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 8),
                        Wrap(
                          spacing: 6,
                          runSpacing: 6,
                          children: [
                            _CheckPill(
                              ok: liveQuality.effectiveCharCount >= kMinCompleteJobPromptChars,
                              label: l.jobPromptsCheckChars(liveQuality.effectiveCharCount),
                            ),
                            _CheckPill(
                              ok: liveQuality.hasCoreRequirements,
                              label: l.jobPromptsCheckCore,
                            ),
                            _CheckPill(
                              ok: liveQuality.hasExclusionCriteria,
                              label: l.jobPromptsCheckExcl,
                            ),
                          ],
                        ),
                        if (liveQuality.missingReasons.isNotEmpty) ...[
                          const SizedBox(height: 6),
                          Text(
                            liveQuality.missingReasons.join('；'),
                            style: TextStyle(fontSize: 11.5, height: 1.4, color: cs.onSurfaceVariant),
                          ),
                        ],
                      ],
                    ),
                  ),
                  const SizedBox(height: 12),

                  // 3. Master Screening Criteria Editor Card
                  Card(
                    child: Padding(
                      padding: const EdgeInsets.all(14),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          Row(
                            children: [
                              Expanded(
                                child: Text(
                                  l.jobPromptsPromptSectionTitle,
                                  style: tt.titleSmall,
                                ),
                              ),
                              Text(
                                '${_promptCtrl.text.length} / $kMaxJobPromptChars',
                                style: TextStyle(
                                  fontSize: 11.5,
                                  color: cs.onSurfaceVariant,
                                  fontFeatures: const [FontFeature.tabularFigures()],
                                ),
                              ),
                              if (keyboardVisible) ...[
                                const SizedBox(width: 8),
                                InkWell(
                                  borderRadius: BorderRadius.circular(6),
                                  onTap: () => FocusScope.of(context).unfocus(),
                                  child: Padding(
                                    padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                                    child: Text(
                                      l.jobPromptsHideKeyboard,
                                      style: TextStyle(
                                        fontSize: 12,
                                        fontWeight: FontWeight.w600,
                                        color: cs.primary,
                                      ),
                                    ),
                                  ),
                                ),
                              ],
                            ],
                          ),
                          const SizedBox(height: 10),
                          TextField(
                            key: const Key('jp_master_prompt_field'),
                            controller: _promptCtrl,
                            readOnly: isOffline || _saving,
                            minLines: 8,
                            maxLines: null,
                            maxLength: kMaxJobPromptChars,
                            onChanged: (_) => setState(() {}),
                            style: TextStyle(fontSize: 14, height: 1.62, color: cs.onSurface),
                            decoration: InputDecoration(
                              hintText: l.jobPromptsPromptPlaceholder,
                              fillColor: cs.surfaceContainerLow,
                              counterText: '',
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                  const SizedBox(height: 12),

                  // 4. Collapsible Enabled Platform Search Keywords Card (strictly hides disabledPlatforms!)
                  Card(
                    key: const Key('jp_keywords_card'),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        InkWell(
                          borderRadius: BorderRadius.circular(kRadius),
                          onTap: () => setState(() => _keywordsExpanded = !_keywordsExpanded),
                          child: Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 13),
                            child: Row(
                              children: [
                                Expanded(
                                  child: Text(l.jobPromptsKeywordsSectionTitle, style: tt.titleSmall),
                                ),
                                Text(
                                  l.jobPromptsKeywordsConfiguredCount(
                                    configuredKwPlatforms,
                                    enabledPlatforms.length,
                                  ),
                                  style: TextStyle(
                                    fontSize: 12,
                                    color: cs.onSurfaceVariant,
                                    fontFeatures: const [FontFeature.tabularFigures()],
                                  ),
                                ),
                                const SizedBox(width: 4),
                                Icon(
                                  _keywordsExpanded
                                      ? Icons.keyboard_arrow_up_rounded
                                      : Icons.keyboard_arrow_down_rounded,
                                  size: 18,
                                  color: cs.onSurfaceVariant,
                                ),
                              ],
                            ),
                          ),
                        ),
                        if (_keywordsExpanded) ...[
                          const Divider(height: 1),
                          Padding(
                            padding: const EdgeInsets.fromLTRB(14, 12, 14, 14),
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.stretch,
                              children: [
                                for (var i = 0; i < enabledPlatforms.length; i++) ...[
                                  if (i > 0) const SizedBox(height: 12),
                                  _buildPlatformKeywordField(
                                    context,
                                    platform: enabledPlatforms[i],
                                    l: l,
                                    cs: cs,
                                    zh: zh,
                                    isOffline: isOffline,
                                    warnBg: warnBg,
                                    warnFg: warnFg,
                                    zhilianAudit: enabledPlatforms[i] == 'zhilian' ? zhilianAudit : null,
                                  ),
                                ],
                              ],
                            ),
                          ),
                        ],
                      ],
                    ),
                  ),
                  const SizedBox(height: 12),

                  // 5. Collapsible Excluded Companies Card (Optional)
                  Card(
                    key: const Key('jp_excluded_card'),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        InkWell(
                          borderRadius: BorderRadius.circular(kRadius),
                          onTap: () => setState(() => _excludedExpanded = !_excludedExpanded),
                          child: Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 13),
                            child: Row(
                              children: [
                                Expanded(
                                  child: Text(l.jobPromptsExcludedTitle, style: tt.titleSmall),
                                ),
                                Text(
                                  l.jobPromptsExcludedCount(_excludedCompanies.length),
                                  style: TextStyle(
                                    fontSize: 12,
                                    color: cs.onSurfaceVariant,
                                    fontFeatures: const [FontFeature.tabularFigures()],
                                  ),
                                ),
                                const SizedBox(width: 4),
                                Icon(
                                  _excludedExpanded
                                      ? Icons.keyboard_arrow_up_rounded
                                      : Icons.keyboard_arrow_down_rounded,
                                  size: 18,
                                  color: cs.onSurfaceVariant,
                                ),
                              ],
                            ),
                          ),
                        ),
                        if (_excludedExpanded) ...[
                          const Divider(height: 1),
                          Padding(
                            padding: const EdgeInsets.fromLTRB(14, 10, 14, 14),
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.stretch,
                              children: [
                                if (_excludedCompanies.isNotEmpty) ...[
                                  Wrap(
                                    spacing: 6,
                                    runSpacing: 6,
                                    children: [
                                      for (final comp in _excludedCompanies)
                                        InputChip(
                                          label: Text(comp, style: const TextStyle(fontSize: 12.5)),
                                          backgroundColor: cs.surfaceContainer,
                                          onDeleted: (isOffline || _saving)
                                              ? null
                                              : () => setState(() {
                                                    _excludedCompanies.remove(comp);
                                                  }),
                                        ),
                                    ],
                                  ),
                                  const SizedBox(height: 10),
                                ],
                                if (!isOffline)
                                  Row(
                                    children: [
                                      Expanded(
                                        child: SizedBox(
                                          height: 40,
                                          child: TextField(
                                            key: const Key('jp_excluded_input'),
                                            controller: _exclCtrl,
                                            enabled: !_saving,
                                            onSubmitted: (_) => _addExcludedCompany(),
                                            style: const TextStyle(fontSize: 13),
                                            decoration: InputDecoration(
                                              hintText: l.jobPromptsExcludedHint,
                                              contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 0),
                                              fillColor: cs.surfaceContainerLow,
                                            ),
                                          ),
                                        ),
                                      ),
                                      const SizedBox(width: 8),
                                      SizedBox(
                                        height: 40,
                                        child: OutlinedButton(
                                          key: const Key('jp_excluded_add_btn'),
                                          onPressed: _saving ? null : _addExcludedCompany,
                                          child: Text(l.jobPromptsExcludedAdd),
                                        ),
                                      ),
                                    ],
                                  ),
                              ],
                            ),
                          ),
                        ],
                      ],
                    ),
                  ),
                ],
              ),
            ),

            // 6. Sticky Bottom 3-Button Dock (>=44px touch targets, 360px safe)
            Container(
              decoration: BoxDecoration(
                color: cs.surfaceContainerLowest,
                border: Border(top: BorderSide(color: cs.outlineVariant, width: 0.5)),
              ),
              child: SafeArea(
                top: false,
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(12, 8, 12, 10),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      if (isOffline)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 6),
                          child: Text(
                            l.jobPromptsOfflineDockNote,
                            textAlign: TextAlign.center,
                            style: TextStyle(fontSize: 11.5, color: cs.onSurfaceVariant),
                          ),
                        ),
                      Row(
                        children: [
                          Expanded(
                            flex: 10,
                            child: SizedBox(
                              height: 44,
                              child: OutlinedButton(
                                key: const Key('jp_dock_ai_btn'),
                                style: OutlinedButton.styleFrom(
                                  padding: const EdgeInsets.symmetric(horizontal: 8),
                                  disabledForegroundColor: disabledFg,
                                  disabledBackgroundColor: disabledBg,
                                  side: BorderSide(
                                    color: aiDisabled ? disabledBorder : cs.outlineVariant,
                                  ),
                                ),
                                onPressed: aiDisabled ? null : () => unawaited(_openAiCalibrate()),
                                child: FittedBox(
                                  fit: BoxFit.scaleDown,
                                  child: Row(
                                    mainAxisSize: MainAxisSize.min,
                                    children: [
                                      Text(
                                        l.jobPromptsDockAiRefine,
                                        maxLines: 1,
                                        style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600),
                                      ),
                                      if (_entry.feedbackSummary.totalCount > 0) ...[
                                        const SizedBox(width: 4),
                                        Container(
                                          key: const Key('jp_dock_ai_count_badge'),
                                          padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                                          decoration: BoxDecoration(
                                            color: aiDisabled
                                                ? (isDark ? const Color(0xFF2B2F38) : cs.surfaceContainerHighest)
                                                : cs.primaryContainer,
                                            borderRadius: BorderRadius.circular(999),
                                          ),
                                          child: Text(
                                            '${_entry.feedbackSummary.totalCount}',
                                            style: TextStyle(
                                              fontSize: 10.5,
                                              fontWeight: FontWeight.w700,
                                              color: aiDisabled ? disabledFg : cs.onPrimaryContainer,
                                              fontFeatures: const [FontFeature.tabularFigures()],
                                            ),
                                          ),
                                        ),
                                      ],
                                    ],
                                  ),
                                ),
                              ),
                            ),
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            flex: 9,
                            child: SizedBox(
                              height: 44,
                              child: OutlinedButton(
                                key: const Key('jp_dock_save_btn'),
                                style: OutlinedButton.styleFrom(
                                  padding: const EdgeInsets.symmetric(horizontal: 8),
                                  disabledForegroundColor: disabledFg,
                                  disabledBackgroundColor: disabledBg,
                                  side: BorderSide(
                                    color: saveDisabled ? disabledBorder : cs.primary,
                                  ),
                                ),
                                onPressed: saveDisabled
                                    ? null
                                    : () => unawaited(_executeSave(finalize: false)),
                                child: _saving
                                    ? const SizedBox(
                                        width: 16,
                                        height: 16,
                                        child: CircularProgressIndicator(strokeWidth: 2),
                                      )
                                    : Text(
                                        l.jobPromptsDockSave,
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                        style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600),
                                      ),
                              ),
                            ),
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            flex: 11,
                            child: SizedBox(
                              height: 44,
                              child: FilledButton(
                                key: const Key('jp_dock_primary_btn'),
                                style: FilledButton.styleFrom(
                                  padding: const EdgeInsets.symmetric(horizontal: 10),
                                  disabledForegroundColor: disabledFg,
                                  disabledBackgroundColor:
                                      isDark ? const Color(0xFF262A33) : cs.surfaceContainerHighest,
                                ),
                                onPressed: primaryDisabled
                                    ? null
                                    : (showHandoffPrimary
                                        ? _handoffToZp
                                        : () => unawaited(_executeSave(finalize: true))),
                                child: Text(
                                  showHandoffPrimary
                                      ? l.jobPromptsDockHandoff
                                      : l.jobPromptsDockFinalize,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600),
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
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildPlatformKeywordField(
    BuildContext context, {
    required String platform,
    required AppLocalizations l,
    required ColorScheme cs,
    required bool zh,
    required bool isOffline,
    required Color warnBg,
    required Color warnFg,
    ZhilianKeywordAuditResult? zhilianAudit,
  }) {
    final (platFg, _, _) = recruitingPlatformAccountColors(context, platform);
    final ctrl = _kwCtrls[platform]!;
    final parsedCount = parseKeywordsInput(ctrl.text).length;
    final platState = _entry.platformStatus[platform];

    return Column(
      key: Key('jp_kw_section_$platform'),
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            Container(
              width: 7,
              height: 7,
              decoration: BoxDecoration(color: platFg, shape: BoxShape.circle),
            ),
            const SizedBox(width: 6),
            Text(
              platformDisplayLabel(platform, zh: zh),
              style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: cs.onSurface),
            ),
            if (platState != null) ...[
              const SizedBox(width: 6),
              _DetailTag(
                label: platState == 'active'
                    ? l.jobPromptsLifecycleActive
                    : (platState == 'offline'
                        ? l.jobPromptsLifecycleOffline
                        : (zh ? '已关联' : 'Linked')),
                outlined: true,
              ),
            ],
            const Spacer(),
            Text(
              '$parsedCount/$kMaxKeywordsPerPlatform',
              style: TextStyle(
                fontSize: 11.5,
                color: cs.onSurfaceVariant,
                fontFeatures: const [FontFeature.tabularFigures()],
              ),
            ),
          ],
        ),
        const SizedBox(height: 6),
        TextField(
          key: Key('jp_kw_input_$platform'),
          controller: ctrl,
          readOnly: isOffline || _saving,
          minLines: 1,
          maxLines: 3,
          onChanged: (_) => setState(() {}),
          style: TextStyle(fontSize: 13, color: cs.onSurface),
          decoration: InputDecoration(
            hintText: platform == 'zhilian' ? l.jobPromptsZhilianHint : l.jobPromptsKeywordsHint,
            contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
            fillColor: cs.surfaceContainerLow,
          ),
        ),
        if (zhilianAudit != null && zhilianAudit.hasIssues) ...[
          const SizedBox(height: 8),
          Container(
            key: const Key('jp_zhilian_audit_banner'),
            padding: const EdgeInsets.all(10),
            decoration: BoxDecoration(
              color: warnBg,
              borderRadius: BorderRadius.circular(12),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Icon(Icons.warning_amber_rounded, size: 15, color: warnFg),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Builder(
                        builder: (context) {
                          final flagged = zhilianAudit.issues
                              .map((i) => '「${i.original}」')
                              .take(3)
                              .join(zh ? '、' : ', ');
                          final suffix = zhilianAudit.issues.length > 3
                              ? (zh ? ' 等' : '…')
                              : '';
                          final baseWarn = l.jobPromptsZhilianWarn(zhilianAudit.issues.length);
                          final detailText = flagged.isNotEmpty
                              ? (zh
                                  ? '$baseWarn（检出：$flagged$suffix）'
                                  : '$baseWarn (Flagged: $flagged$suffix)')
                              : baseWarn;
                          return Text(
                            detailText,
                            style: TextStyle(fontSize: 12, height: 1.45, color: warnFg),
                          );
                        },
                      ),
                    ),
                  ],
                ),
                if (zhilianAudit.cleanedKeywords.isNotEmpty && !isOffline) ...[
                  const SizedBox(height: 8),
                  SizedBox(
                    height: 44,
                    child: OutlinedButton(
                      key: const Key('jp_zhilian_clean_btn'),
                      style: OutlinedButton.styleFrom(
                        minimumSize: const Size.fromHeight(44),
                        foregroundColor: warnFg,
                        backgroundColor: Theme.of(context).brightness == Brightness.dark
                            ? const Color(0x1AF5A524)
                            : cs.surfaceContainerLowest,
                        side: BorderSide(color: warnFg.withValues(alpha: 0.45)),
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(kRadius),
                        ),
                      ),
                      onPressed: () {
                        setState(() {
                          ctrl.text = zhilianAudit.cleanedKeywords.join('、');
                        });
                      },
                      child: Text(
                        l.jobPromptsZhilianCleanBtn(zhilianAudit.cleanedKeywords.length),
                        style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600),
                      ),
                    ),
                  ),
                ],
              ],
            ),
          ),
        ],
      ],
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

class _CheckPill extends StatelessWidget {
  const _CheckPill({required this.ok, required this.label});

  final bool ok;
  final String label;

  @override
  Widget build(BuildContext context) {
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final bg = ok
        ? (isDark ? const Color(0x2434D399) : const Color(0xFFE7F7EE))
        : (isDark ? const Color(0x26F5A524) : const Color(0xFFFEF4E2));
    final fg = ok
        ? (isDark ? const Color(0xFF6EE7B7) : const Color(0xFF15733D))
        : (isDark ? const Color(0xFFFCD34D) : const Color(0xFF9A5B06));
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
      decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(999)),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(ok ? Icons.check_rounded : Icons.priority_high_rounded, size: 12, color: fg),
          const SizedBox(width: 3),
          Text(
            label,
            style: TextStyle(
              fontSize: 11,
              fontWeight: FontWeight.w600,
              color: fg,
              fontFeatures: const [FontFeature.tabularFigures()],
            ),
          ),
        ],
      ),
    );
  }
}

class _DetailTag extends StatelessWidget {
  const _DetailTag({required this.label, this.outlined = false, this.bg, this.fg});

  final String label;
  final bool outlined;
  final Color? bg;
  final Color? fg;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2.5),
      decoration: BoxDecoration(
        color: bg ?? (outlined ? Colors.transparent : cs.surfaceContainer),
        borderRadius: BorderRadius.circular(6),
        border: outlined ? Border.all(color: cs.outlineVariant) : null,
      ),
      child: Text(
        label,
        style: TextStyle(
          fontSize: 11,
          fontWeight: FontWeight.w600,
          color: fg ?? cs.onSurfaceVariant,
        ),
      ),
    );
  }
}
