import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/clock.dart';
import '../core/recruiting_api.dart';
import '../core/recruiting_models.dart';
import '../l10n/app_localizations.dart';
import '../state/recruiting_state.dart';

int _pushRequestSeq = 0;

/// Allocates a fresh unique idempotency `requestId` for each new Push-to-Zhiyu confirmation sheet.
String generateZhiyuPushRequestId(String uid) {
  _pushRequestSeq++;
  final ts = appNow().millisecondsSinceEpoch;
  return 'mob-$ts-$_pushRequestSeq-${uid.replaceAll(RegExp(r'[^A-Za-z0-9_-]'), '')}';
}

/// Opens Sheet 2: 22px rounded BottomSheet for Strategy 2 Push-to-Zhiyu human confirmation.
///
/// Returns the created `batchId` if the user taps "在「知遇」查看此批次 →" so the caller can jump to Screen 2.
Future<String?> showZhiyuPushSheet({
  required BuildContext context,
  required RecruitingCandidateCard candidate,
}) {
  return showModalBottomSheet<String>(
    context: context,
    isScrollControlled: true,
    showDragHandle: true,
    useSafeArea: true,
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(22)),
    ),
    builder: (_) => ZhiyuPushSheet(candidate: candidate),
  );
}

class ZhiyuPushSheet extends ConsumerStatefulWidget {
  const ZhiyuPushSheet({super.key, required this.candidate});

  final RecruitingCandidateCard candidate;

  @override
  ConsumerState<ZhiyuPushSheet> createState() => _ZhiyuPushSheetState();
}

class _ZhiyuPushSheetState extends ConsumerState<ZhiyuPushSheet> {
  late final String _requestId;
  late final TextEditingController _titleCtrl;
  late final TextEditingController _noteCtrl;
  final TextEditingController _searchCtrl = TextEditingController();

  Timer? _debounce;
  bool _loadingReviewers = true;
  bool _zhiyuAuthRequired = false;
  String? _reviewerError;
  List<ZhiyuReviewer> _reviewers = const [];
  final Set<String> _selectedReviewerIds = {};

  bool _submitting = false;
  bool _unknownLocked = false;
  String? _submitError;
  String? _successBatchId;

  @override
  void initState() {
    super.initState();
    // Fresh independent requestId per sheet open; reused ONLY on retries inside this same open.
    _requestId = generateZhiyuPushRequestId(widget.candidate.uid);
    final now = appNow();
    final mm = now.month.toString().padLeft(2, '0');
    final dd = now.day.toString().padLeft(2, '0');
    final job = (widget.candidate.jobTitle ?? '').isNotEmpty ? widget.candidate.jobTitle! : '招聘筛选';
    _titleCtrl = TextEditingController(text: '$job · $mm-$dd 手机推荐');
    _noteCtrl = TextEditingController(
      text: widget.candidate.summary.isNotEmpty
          ? '${widget.candidate.name}：${widget.candidate.summary}'
          : widget.candidate.draftReason,
    );
    unawaited(_searchReviewers(''));
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _titleCtrl.dispose();
    _noteCtrl.dispose();
    _searchCtrl.dispose();
    super.dispose();
  }

  void _onSearchChanged(String value) {
    _debounce?.cancel();
    _debounce = Timer(const Duration(milliseconds: 280), () {
      unawaited(_searchReviewers(value));
    });
  }

  Future<void> _searchReviewers(String query) async {
    final api = ref.read(recruitingApiProvider);
    if (api == null) return;
    setState(() {
      _loadingReviewers = true;
      _zhiyuAuthRequired = false;
      _reviewerError = null;
    });
    try {
      final list = await api.searchZhiyuReviewers(q: query.trim());
      if (!mounted) return;
      setState(() {
        _reviewers = list;
        _loadingReviewers = false;
        _zhiyuAuthRequired = false;
      });
    } on RecruitingApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _loadingReviewers = false;
        if (e.kind == RecruitingErrorKind.zhiyuAuthRequired) {
          _zhiyuAuthRequired = true;
          _reviewerError = e.message;
        } else {
          _reviewerError = e.message.isNotEmpty ? e.message : e.code;
        }
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loadingReviewers = false;
        _reviewerError = '$e';
      });
    }
  }

  Future<void> _confirmPush() async {
    if (_submitting || _unknownLocked || _selectedReviewerIds.isEmpty) return;
    final api = ref.read(recruitingApiProvider);
    final l = AppLocalizations.of(context);
    if (api == null) {
      setState(() => _submitError = l.errDropped);
      return;
    }

    setState(() {
      _submitting = true;
      _submitError = null;
    });

    final cand = widget.candidate;
    final sanitizedUid = cand.uid.replaceAll(RegExp(r'[^A-Za-z0-9._-]'), '-');
    final effectiveRoundId = (cand.roundId != null && cand.roundId!.trim().isNotEmpty)
        ? cand.roundId!.trim()
        : 'mobile-direct-${sanitizedUid.isEmpty ? 'candidate' : sanitizedUid}';

    try {
      final result = await api.pushToZhiyu(
        ZhiyuPushRequest(
          roundId: effectiveRoundId,
          platform: cand.platform,
          candidateUids: [cand.uid],
          reviewerIds: _selectedReviewerIds.toList(),
          confirmedByUser: true,
          requestId: _requestId,
          title: _titleCtrl.text.trim(),
          jobTitle: cand.jobTitle,
          reportMarkdown: _noteCtrl.text.trim(),
        ),
      );
      if (!mounted) return;

      if (result.isUnknownLocked) {
        ref.read(recruitingBatchesProvider.notifier).applyPushState(
              uid: cand.uid,
              pushState: CandidatePushStateInfo(
                status: 'unknown',
                requestId: _requestId,
                lastError: result.message.isNotEmpty ? result.message : l.pushUnknownLockedToast,
              ),
            );
        setState(() {
          _submitting = false;
          _unknownLocked = true;
          _submitError = result.message.isNotEmpty ? result.message : l.pushUnknownLockedToast;
        });
        return;
      }

      // Strategy 2 invariant: ONLY update pushState; NEVER touch humanVerdict or calibrationNote!
      ref.read(recruitingBatchesProvider.notifier).applyPushState(
            uid: cand.uid,
            pushState: CandidatePushStateInfo(
              status: 'succeeded',
              requestId: result.requestId,
              batchId: result.batchId,
            ),
          );
      setState(() {
        _submitting = false;
        _successBatchId = result.batchId ?? result.requestId;
      });
    } on RecruitingApiException catch (e) {
      if (!mounted) return;
      if (e.kind == RecruitingErrorKind.zhiyuAuthRequired) {
        setState(() {
          _submitting = false;
          _zhiyuAuthRequired = true;
          _reviewerError = e.message;
        });
        return;
      }
      if (e.kind == RecruitingErrorKind.pushUnknownLocked || e.exitCode == 4) {
        ref.read(recruitingBatchesProvider.notifier).applyPushState(
              uid: cand.uid,
              pushState: CandidatePushStateInfo(
                status: 'unknown',
                requestId: _requestId,
                lastError: e.message.isNotEmpty ? e.message : l.pushUnknownLockedToast,
              ),
            );
        setState(() {
          _submitting = false;
          _unknownLocked = true;
          _submitError = e.message.isNotEmpty ? e.message : l.pushUnknownLockedToast;
        });
        return;
      }
      setState(() {
        _submitting = false;
        _submitError = e.message.isNotEmpty ? e.message : l.actionFailed;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _submitting = false;
        _submitError = '$e';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final successBg = isDark ? const Color(0x2434D399) : const Color(0xFFE7F7EE);
    final successFg = isDark ? const Color(0xFF6EE7B7) : const Color(0xFF15733D);
    final warnBg = isDark ? const Color(0x26F5A524) : const Color(0xFFFEF4E2);
    final warnFg = isDark ? const Color(0xFFFCD34D) : const Color(0xFF9A5B06);
    final bottomInset = MediaQuery.of(context).viewInsets.bottom;

    // Success Receipt View
    if (_successBatchId != null) {
      return Padding(
        padding: EdgeInsets.fromLTRB(20, 4, 20, 22 + bottomInset),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Center(
              child: Container(
                width: 52,
                height: 52,
                decoration: BoxDecoration(color: successBg, borderRadius: BorderRadius.circular(16)),
                child: Icon(Icons.check_rounded, size: 28, color: successFg),
              ),
            ),
            const SizedBox(height: 14),
            Text(l.pushSuccessTitle, style: tt.titleMedium, textAlign: TextAlign.center),
            const SizedBox(height: 6),
            Text(
              l.pushSuccessBody(widget.candidate.name),
              style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant, height: 1.5),
              textAlign: TextAlign.center,
            ),
            const SizedBox(height: 12),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
              decoration: BoxDecoration(
                color: cs.surfaceContainer,
                borderRadius: BorderRadius.circular(10),
              ),
              child: Text(
                l.pushSuccessBatchLabel(_successBatchId!),
                textAlign: TextAlign.center,
                style: TextStyle(
                  fontSize: 13.5,
                  fontWeight: FontWeight.w700,
                  color: cs.primary,
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
            ),
            const SizedBox(height: 18),
            FilledButton(
              key: const Key('push_open_in_zhiyu_btn'),
              onPressed: () => Navigator.of(context).pop(_successBatchId),
              child: Text(l.pushOpenInZhiyuCta),
            ),
            const SizedBox(height: 8),
            OutlinedButton(
              onPressed: () => Navigator.of(context).pop(),
              child: Text(l.pushContinueCalibrationCta),
            ),
          ],
        ),
      );
    }

    final att = widget.candidate.attachment;
    final maxBodyHeight = MediaQuery.of(context).size.height * 0.72;

    return Padding(
      padding: EdgeInsets.only(bottom: bottomInset),
      child: ConstrainedBox(
        constraints: BoxConstraints(maxHeight: maxBodyHeight),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            // Header
            Padding(
              padding: const EdgeInsets.fromLTRB(18, 0, 10, 10),
              child: Row(
                children: [
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(l.pushSheetTitle, style: tt.titleMedium),
                        const SizedBox(height: 2),
                        Text(
                          l.pushSheetSubtitle,
                          style: TextStyle(fontSize: 11.5, color: cs.onSurfaceVariant),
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
            ),
            Divider(height: 1, color: cs.outlineVariant),

            // Scrollable Body
            Flexible(
              child: SingleChildScrollView(
                padding: const EdgeInsets.fromLTRB(18, 12, 18, 14),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    // Verified SHA-256 Proof Card
                    Container(
                      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                      decoration: BoxDecoration(
                        color: successBg,
                        borderRadius: BorderRadius.circular(12),
                      ),
                      child: Row(
                        children: [
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  l.pushVerifiedOriginalBadge,
                                  style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w700, color: successFg),
                                ),
                                if ((att.filename ?? '').isNotEmpty)
                                  Text(
                                    att.filename!,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(fontSize: 11.5, color: successFg.withValues(alpha: 0.9)),
                                  ),
                              ],
                            ),
                          ),
                          const SizedBox(width: 8),
                          Text(
                            'SHA ${att.shortSha}',
                            style: TextStyle(
                              fontSize: 11,
                              fontWeight: FontWeight.w600,
                              color: successFg,
                              fontFeatures: const [FontFeature.tabularFigures()],
                            ),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(height: 12),

                    // ZHIYU_AUTH_REQUIRED explicit guidance card
                    if (_zhiyuAuthRequired) ...[
                      Container(
                        key: const Key('zhiyu_auth_required_card'),
                        padding: const EdgeInsets.all(14),
                        decoration: BoxDecoration(
                          color: warnBg,
                          borderRadius: BorderRadius.circular(12),
                          border: Border.all(color: warnFg.withValues(alpha: 0.35)),
                        ),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              l.pushAuthRequiredTitle,
                              style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w700, color: warnFg),
                            ),
                            const SizedBox(height: 6),
                            Text(
                              l.pushAuthRequiredBody,
                              style: TextStyle(fontSize: 12.5, height: 1.5, color: warnFg),
                            ),
                            const SizedBox(height: 10),
                            OutlinedButton(
                              onPressed: () => unawaited(_searchReviewers(_searchCtrl.text)),
                              child: Text(l.pushRetryAuthCheck),
                            ),
                          ],
                        ),
                      ),
                    ] else ...[
                      // Editable Batch Title
                      Text(
                        l.pushBatchTitleLabel,
                        style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: cs.onSurfaceVariant),
                      ),
                      const SizedBox(height: 5),
                      TextField(
                        controller: _titleCtrl,
                        enabled: !_submitting && !_unknownLocked,
                        decoration: InputDecoration(fillColor: cs.surfaceContainerLow),
                      ),
                      const SizedBox(height: 12),

                      // Real OneID Reviewer Search & Multi-select
                      Row(
                        children: [
                          Expanded(
                            child: Text(
                              l.pushReviewersLabel,
                              style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: cs.onSurfaceVariant),
                            ),
                          ),
                          Text(
                            l.pushSelectedReviewersCount(_selectedReviewerIds.length),
                            style: TextStyle(
                              fontSize: 11.5,
                              fontWeight: FontWeight.w600,
                              color: cs.primary,
                              fontFeatures: const [FontFeature.tabularFigures()],
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 6),
                      TextField(
                        controller: _searchCtrl,
                        enabled: !_submitting && !_unknownLocked,
                        onChanged: _onSearchChanged,
                        decoration: InputDecoration(
                          hintText: l.pushReviewerSearchHint,
                          prefixIcon: Icon(Icons.search_rounded, size: 18, color: cs.outline),
                          fillColor: cs.surfaceContainerLow,
                        ),
                      ),
                      const SizedBox(height: 8),
                      if (_loadingReviewers)
                        const Padding(
                          padding: EdgeInsets.symmetric(vertical: 14),
                          child: Center(child: SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2))),
                        )
                      else if (_reviewerError != null)
                        Padding(
                          padding: const EdgeInsets.symmetric(vertical: 8),
                          child: Row(
                            children: [
                              Expanded(child: Text(_reviewerError!, style: TextStyle(fontSize: 12.5, color: cs.error))),
                              TextButton(
                                onPressed: () => unawaited(_searchReviewers(_searchCtrl.text)),
                                child: Text(l.retry),
                              ),
                            ],
                          ),
                        )
                      else if (_reviewers.isEmpty)
                        Padding(
                          padding: const EdgeInsets.symmetric(vertical: 10),
                          child: Text(
                            l.pushNoReviewersMatched,
                            style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant),
                            textAlign: TextAlign.center,
                          ),
                        )
                      else
                        Column(
                          children: [
                            for (final r in _reviewers)
                              Padding(
                                padding: const EdgeInsets.only(bottom: 6),
                                child: _ReviewerOptionTile(
                                  reviewer: r,
                                  selected: _selectedReviewerIds.contains(r.userId),
                                  enabled: !_submitting && !_unknownLocked,
                                  onTap: () {
                                    setState(() {
                                      if (_selectedReviewerIds.contains(r.userId)) {
                                        _selectedReviewerIds.remove(r.userId);
                                      } else {
                                        _selectedReviewerIds.add(r.userId);
                                      }
                                    });
                                  },
                                ),
                              ),
                          ],
                        ),
                      const SizedBox(height: 12),

                      // Editable Recommendation Note Preview
                      Text(
                        l.pushRecommendNoteLabel,
                        style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: cs.onSurfaceVariant),
                      ),
                      const SizedBox(height: 5),
                      TextField(
                        controller: _noteCtrl,
                        enabled: !_submitting && !_unknownLocked,
                        minLines: 2,
                        maxLines: 4,
                        decoration: InputDecoration(fillColor: cs.surfaceContainerLow),
                      ),
                    ],

                    if (_submitError != null) ...[
                      const SizedBox(height: 12),
                      Container(
                        key: _unknownLocked ? const Key('push_unknown_locked_banner') : null,
                        padding: const EdgeInsets.all(12),
                        decoration: BoxDecoration(
                          color: _unknownLocked ? warnBg : cs.errorContainer,
                          borderRadius: BorderRadius.circular(10),
                        ),
                        child: Text(
                          _submitError!,
                          style: TextStyle(
                            fontSize: 12.5,
                            color: _unknownLocked ? warnFg : cs.onErrorContainer,
                            fontWeight: _unknownLocked ? FontWeight.w600 : FontWeight.w400,
                          ),
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ),

            // Footer CTA
            Container(
              padding: const EdgeInsets.fromLTRB(18, 10, 18, 18),
              decoration: BoxDecoration(
                color: cs.surfaceContainerLowest,
                border: Border(top: BorderSide(color: cs.outlineVariant, width: 0.5)),
              ),
              child: _zhiyuAuthRequired || _unknownLocked
                  ? OutlinedButton(
                      onPressed: () => Navigator.of(context).maybePop(),
                      child: Text(l.close),
                    )
                  : FilledButton(
                      key: const Key('push_confirm_btn'),
                      onPressed: (_submitting || _selectedReviewerIds.isEmpty) ? null : () => unawaited(_confirmPush()),
                      child: _submitting
                          ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
                          : Text(l.pushConfirmBtn),
                    ),
            ),
          ],
        ),
      ),
    );
  }
}

class _ReviewerOptionTile extends StatelessWidget {
  const _ReviewerOptionTile({
    required this.reviewer,
    required this.selected,
    required this.enabled,
    required this.onTap,
  });

  final ZhiyuReviewer reviewer;
  final bool selected;
  final bool enabled;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final deptTitle = [
      if (reviewer.department.isNotEmpty) reviewer.department,
      if (reviewer.title.isNotEmpty) reviewer.title,
    ].join(' · ');

    return Material(
      color: selected ? cs.primaryContainer : cs.surfaceContainerLow,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(12),
        side: BorderSide(color: selected ? cs.primary : cs.outlineVariant),
      ),
      child: InkWell(
        borderRadius: BorderRadius.circular(12),
        onTap: enabled ? onTap : null,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
          child: Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Text(
                          reviewer.name,
                          style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: cs.onSurface),
                        ),
                        if (reviewer.employeeNo.isNotEmpty) ...[
                          const SizedBox(width: 6),
                          Text(
                            reviewer.employeeNo,
                            style: TextStyle(
                              fontSize: 11.5,
                              color: cs.onSurfaceVariant,
                              fontFeatures: const [FontFeature.tabularFigures()],
                            ),
                          ),
                        ],
                      ],
                    ),
                    if (deptTitle.isNotEmpty) ...[
                      const SizedBox(height: 2),
                      Text(
                        deptTitle,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 12, color: cs.onSurfaceVariant),
                      ),
                    ],
                  ],
                ),
              ),
              const SizedBox(width: 8),
              Container(
                width: 20,
                height: 20,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: selected ? cs.primary : Colors.transparent,
                  border: Border.all(color: selected ? cs.primary : cs.outline, width: 1.5),
                ),
                child: selected ? Icon(Icons.check_rounded, size: 13, color: cs.onPrimary) : null,
              ),
            ],
          ),
        ),
      ),
    );
  }
}
