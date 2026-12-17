import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/recruiting_api.dart';
import '../core/recruiting_models.dart';
import '../l10n/app_localizations.dart';
import '../state/recruiting_state.dart';

/// Opens Sheet 1: 22px rounded BottomSheet for rapid one-line calibration reason input
/// (Reject / `false_positive` or Rescue / `false_negative`).
Future<CalibrationUpdateResult?> showCalibrationReasonSheet({
  required BuildContext context,
  required RecruitingCandidateCard candidate,
  required bool isRescue,
}) {
  return showModalBottomSheet<CalibrationUpdateResult>(
    context: context,
    isScrollControlled: true,
    showDragHandle: true,
    useSafeArea: true,
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(22)),
    ),
    builder: (_) => CalibrationReasonSheet(candidate: candidate, isRescue: isRescue),
  );
}

class CalibrationReasonSheet extends ConsumerStatefulWidget {
  const CalibrationReasonSheet({
    super.key,
    required this.candidate,
    required this.isRescue,
  });

  final RecruitingCandidateCard candidate;
  final bool isRescue;

  @override
  ConsumerState<CalibrationReasonSheet> createState() => _CalibrationReasonSheetState();
}

class _CalibrationReasonSheetState extends ConsumerState<CalibrationReasonSheet> {
  late final TextEditingController _noteCtrl;
  late Set<String> _selectedChips;
  bool _submitting = false;
  String? _error;

  String get _actionKey => widget.isRescue ? 'false_negative' : 'false_positive';

  @override
  void initState() {
    super.initState();
    final draft = ref.read(recruitingBatchesProvider.notifier).draftFor(
          widget.candidate.uid,
          _actionKey,
          platform: widget.candidate.platform,
          accountId: widget.candidate.accountId,
        );
    _selectedChips = {...draft.chips};
    _noteCtrl = TextEditingController(text: draft.customText);
  }

  @override
  void dispose() {
    _noteCtrl.dispose();
    super.dispose();
  }

  void _persistDraft() {
    ref.read(recruitingBatchesProvider.notifier).saveDraft(
          widget.candidate.uid,
          _actionKey,
          chips: _selectedChips,
          customText: _noteCtrl.text,
          platform: widget.candidate.platform,
          accountId: widget.candidate.accountId,
        );
  }

  List<String> _presetChips(AppLocalizations l) => widget.isRescue
      ? [
          l.reasonRescueTechMatch,
          l.reasonRescueTransferable,
          l.reasonRescueAiMisread,
          l.reasonRescueStrongProjects,
        ]
      : [
          l.reasonRejectIndustry,
          l.reasonRejectExperience,
          l.reasonRejectEducation,
          l.reasonRejectSalary,
          l.reasonRejectLocation,
          l.reasonRejectManagement,
        ];

  Future<void> _submit({required bool skipReason}) async {
    if (_submitting) return;
    final api = ref.read(recruitingApiProvider);
    final l = AppLocalizations.of(context);
    if (api == null) {
      setState(() => _error = l.errDropped);
      return;
    }

    final parts = <String>[
      if (!skipReason) ..._selectedChips,
      if (!skipReason && _noteCtrl.text.trim().isNotEmpty) _noteCtrl.text.trim(),
    ];
    final note = parts.isNotEmpty
        ? parts.join('；')
        : (widget.isRescue ? l.calDefaultRescueNote : l.calDefaultRejectNote);
    final humanVerdict = widget.isRescue ? 'false_negative' : 'false_positive';

    setState(() {
      _submitting = true;
      _error = null;
    });

    try {
      final res = await api.calibrateCandidate(
        uid: widget.candidate.uid,
        roundId: widget.candidate.roundId,
        req: CalibrationUpdateRequest(
          humanVerdict: humanVerdict,
          calibrationNote: note,
          decision: widget.isRescue ? 'recommend' : 'reject',
          aiDecision: widget.candidate.isUnrated
              ? 'review'
              : (widget.candidate.effectiveAiDecision.isEmpty ? null : widget.candidate.effectiveAiDecision),
          platform: widget.candidate.platform,
          accountId: widget.candidate.accountId,
          batchId: widget.candidate.batchId,
        ),
      );
      if (!mounted) return;
      final notifier = ref.read(recruitingBatchesProvider.notifier);
      notifier.applyCalibration(
        uid: widget.candidate.uid,
        platform: widget.candidate.platform,
        accountId: widget.candidate.accountId,
        humanVerdict: humanVerdict,
        calibrationNote: note,
      );
      notifier.clearDraft(
        widget.candidate.uid,
        _actionKey,
        platform: widget.candidate.platform,
        accountId: widget.candidate.accountId,
      );
      Navigator.of(context).pop(res);
    } on RecruitingApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _submitting = false;
        _error = e.message.isNotEmpty ? e.message : l.actionFailed;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _submitting = false;
        _error = '$e';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    final chips = _presetChips(l);
    final bottomInset = MediaQuery.of(context).viewInsets.bottom;

    return Padding(
      padding: EdgeInsets.only(bottom: bottomInset),
      child: SingleChildScrollView(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(18, 0, 18, 22),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          widget.isRescue
                              ? l.reasonSheetTitleRescue(widget.candidate.name)
                              : l.reasonSheetTitleReject(widget.candidate.name),
                          style: tt.titleMedium,
                        ),
                        const SizedBox(height: 2),
                        Text(
                          widget.candidate.roundId == null || widget.candidate.roundId!.isEmpty
                              ? l.reasonSheetSubLedger
                              : l.reasonSheetSubRound,
                          style: TextStyle(fontSize: 12, color: cs.onSurfaceVariant),
                        ),
                      ],
                    ),
                  ),
                  IconButton(
                    icon: const Icon(Icons.close_rounded),
                    onPressed: _submitting ? null : () => Navigator.of(context).maybePop(),
                  ),
                ],
              ),
              const SizedBox(height: 12),
              Text(
                l.reasonQuickChipsLabel,
                style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: cs.onSurfaceVariant),
              ),
              const SizedBox(height: 8),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  for (final chip in chips)
                    FilterChip(
                      label: Text(chip, style: const TextStyle(fontSize: 13)),
                      selected: _selectedChips.contains(chip),
                      selectedColor: cs.primaryContainer,
                      backgroundColor: cs.surfaceContainer,
                      side: BorderSide(
                        color: _selectedChips.contains(chip) ? cs.primary : cs.outlineVariant,
                      ),
                      labelStyle: TextStyle(
                        color: _selectedChips.contains(chip) ? cs.onPrimaryContainer : cs.onSurface,
                        fontWeight: _selectedChips.contains(chip) ? FontWeight.w600 : FontWeight.w500,
                      ),
                      onSelected: _submitting
                          ? null
                          : (sel) {
                              setState(() {
                                if (sel) {
                                  _selectedChips.add(chip);
                                } else {
                                  _selectedChips.remove(chip);
                                }
                              });
                              _persistDraft();
                            },
                    ),
                ],
              ),
              const SizedBox(height: 14),
              Text(
                l.reasonCustomLabel,
                style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: cs.onSurfaceVariant),
              ),
              const SizedBox(height: 6),
              TextField(
                controller: _noteCtrl,
                enabled: !_submitting,
                maxLines: 3,
                minLines: 2,
                onChanged: (_) => _persistDraft(),
                decoration: InputDecoration(
                  hintText: l.reasonCustomPlaceholder,
                  fillColor: cs.surfaceContainerLow,
                ),
              ),
              if (_error != null) ...[
                const SizedBox(height: 10),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
                  decoration: BoxDecoration(
                    color: cs.errorContainer,
                    borderRadius: BorderRadius.circular(10),
                  ),
                  child: Text(_error!, style: TextStyle(fontSize: 12.5, color: cs.onErrorContainer)),
                ),
              ],
              const SizedBox(height: 16),
              FilledButton(
                key: const Key('reason_save_btn'),
                onPressed: _submitting ? null : () => unawaited(_submit(skipReason: false)),
                child: _submitting
                    ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
                    : Text(l.reasonSaveSyncBtn),
              ),
              const SizedBox(height: 8),
              OutlinedButton(
                key: const Key('reason_skip_btn'),
                onPressed: _submitting ? null : () => unawaited(_submit(skipReason: true)),
                child: Text(l.reasonSubmitWithoutNoteBtn),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
