import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/clock.dart';
import '../core/recruiting_api.dart';
import '../core/recruiting_models.dart';
import '../l10n/app_localizations.dart';
import '../state/recruiting_state.dart';

int _pushRequestSeq = 0;
const int _kMaxSelectedReviewers = 20;

/// Allocates a fresh unique idempotency `requestId` for each new Push-to-Zhiyu confirmation sheet.
String generateZhiyuPushRequestId(String uid) {
  _pushRequestSeq++;
  final ts = appNow().millisecondsSinceEpoch;
  return 'mob-$ts-$_pushRequestSeq-${uid.replaceAll(RegExp(r'[^A-Za-z0-9_-]'), '')}';
}

String _normalizeJobTitle(String? title) =>
    (title ?? '').trim().replaceAll(RegExp(r'\s+'), ' ').toLowerCase();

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
  late final String _sourceJobTitle;
  late final String _dateTag;
  late final TextEditingController _recommendedJobCtrl;
  late final TextEditingController _titleCtrl;
  late final TextEditingController _noteCtrl;
  final TextEditingController _searchCtrl = TextEditingController();
  final FocusNode _jobFocusNode = FocusNode();

  String? _recommendedJobKey;
  bool _showJobSuggestions = false;
  bool _titleManuallyEdited = false;
  bool _syncingTitleProgrammatically = false;

  Timer? _debounce;
  int _searchSeq = 0;
  bool _loadingReviewers = true;
  bool _zhiyuAuthRequired = false;
  String? _reviewerError;
  String _reviewersSource = 'recent';
  List<ZhiyuReviewer> _reviewers = const [];
  final Map<String, ZhiyuReviewer> _selectedReviewers = <String, ZhiyuReviewer>{};

  bool _submitting = false;
  bool _unknownLocked = false;
  String? _submitError;
  String? _successBatchId;

  bool get _isCrossJob {
    final cleanRec = _recommendedJobCtrl.text.trim();
    if (cleanRec.isEmpty) return false;
    return _normalizeJobTitle(cleanRec) != _normalizeJobTitle(_sourceJobTitle);
  }

  String _buildAutoBatchTitle(String targetJob) {
    final job = targetJob.trim().isNotEmpty
        ? targetJob.trim()
        : (_sourceJobTitle.isNotEmpty ? _sourceJobTitle : '招聘筛选');
    return '$job · $_dateTag 手机推荐';
  }

  @override
  void initState() {
    super.initState();
    // Fresh independent requestId per sheet open; reused ONLY on retries inside this same open.
    _requestId = generateZhiyuPushRequestId(widget.candidate.uid);
    final now = appNow();
    final mm = now.month.toString().padLeft(2, '0');
    final dd = now.day.toString().padLeft(2, '0');
    _dateTag = '$mm-$dd';
    _sourceJobTitle = (widget.candidate.jobTitle ?? '').trim();
    _recommendedJobCtrl = TextEditingController(text: _sourceJobTitle);
    _titleCtrl = TextEditingController(text: _buildAutoBatchTitle(_sourceJobTitle));
    _noteCtrl = TextEditingController(
      text: widget.candidate.summary.isNotEmpty
          ? '${widget.candidate.name}：${widget.candidate.summary}'
          : widget.candidate.draftReason,
    );
    _jobFocusNode.addListener(() {
      if (!mounted) return;
      if (_jobFocusNode.hasFocus && !_showJobSuggestions) {
        setState(() => _showJobSuggestions = true);
      }
    });
    unawaited(_searchReviewers(''));
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _jobFocusNode.dispose();
    _recommendedJobCtrl.dispose();
    _titleCtrl.dispose();
    _noteCtrl.dispose();
    _searchCtrl.dispose();
    super.dispose();
  }

  void _onRecommendedJobChanged(String value, {String? jobKey, bool closeSuggestions = false}) {
    _recommendedJobKey = jobKey?.trim().isNotEmpty == true ? jobKey!.trim() : null;
    if (!_titleManuallyEdited) {
      _syncingTitleProgrammatically = true;
      final nextTitle = _buildAutoBatchTitle(value);
      _titleCtrl.value = TextEditingValue(
        text: nextTitle,
        selection: TextSelection.collapsed(offset: nextTitle.length),
      );
      _syncingTitleProgrammatically = false;
    }
    setState(() {
      if (closeSuggestions) {
        _showJobSuggestions = false;
      } else {
        _showJobSuggestions = true;
      }
    });
  }

  void _resetRecommendedJob() {
    _recommendedJobCtrl.value = TextEditingValue(
      text: _sourceJobTitle,
      selection: TextSelection.collapsed(offset: _sourceJobTitle.length),
    );
    _onRecommendedJobChanged(_sourceJobTitle, jobKey: null, closeSuggestions: true);
  }

  void _onSearchChanged(String value) {
    _debounce?.cancel();
    _debounce = Timer(const Duration(milliseconds: 240), () {
      unawaited(_searchReviewers(value));
    });
  }

  Future<void> _searchReviewers(String query) async {
    final api = ref.read(recruitingApiProvider);
    if (api == null) return;
    final seq = ++_searchSeq;
    setState(() {
      _loadingReviewers = true;
      _zhiyuAuthRequired = false;
      _reviewerError = null;
    });
    try {
      final res = await api.searchZhiyuReviewersWithMeta(q: query.trim());
      if (!mounted || seq != _searchSeq) return;
      setState(() {
        _reviewers = res.reviewers;
        _reviewersSource = res.source;
        _loadingReviewers = false;
        _zhiyuAuthRequired = false;
      });
    } on RecruitingApiException catch (e) {
      if (!mounted || seq != _searchSeq) return;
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
      if (!mounted || seq != _searchSeq) return;
      setState(() {
        _loadingReviewers = false;
        _reviewerError = '$e';
      });
    }
  }

  void _toggleReviewer(ZhiyuReviewer reviewer) {
    setState(() {
      if (_selectedReviewers.containsKey(reviewer.userId)) {
        _selectedReviewers.remove(reviewer.userId);
      } else if (_selectedReviewers.length < _kMaxSelectedReviewers) {
        _selectedReviewers[reviewer.userId] = reviewer;
      }
    });
  }

  void _removeReviewer(String userId) {
    if (!_selectedReviewers.containsKey(userId)) return;
    setState(() => _selectedReviewers.remove(userId));
  }

  List<RecommendedJobOption> _filteredJobSuggestions(List<RecommendedJobOption> all) {
    final dedup = <String, RecommendedJobOption>{};
    for (final opt in all) {
      final norm = _normalizeJobTitle(opt.jobTitle);
      if (norm.isNotEmpty && !dedup.containsKey(norm)) {
        dedup[norm] = opt;
      }
    }
    if (_sourceJobTitle.isNotEmpty) {
      final srcNorm = _normalizeJobTitle(_sourceJobTitle);
      dedup.putIfAbsent(srcNorm, () => RecommendedJobOption(jobTitle: _sourceJobTitle));
    }
    final list = dedup.values.toList(growable: false);
    final q = _normalizeJobTitle(_recommendedJobCtrl.text);
    if (q.isEmpty) return list.take(6).toList(growable: false);
    final matched = list.where((o) => _normalizeJobTitle(o.jobTitle).contains(q)).toList(growable: false);
    if (q == _normalizeJobTitle(_sourceJobTitle) && matched.length <= 1) {
      return list.take(6).toList(growable: false);
    }
    return matched.take(6).toList(growable: false);
  }

  Future<void> _confirmPush() async {
    if (_submitting || _unknownLocked || _selectedReviewers.isEmpty) return;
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
    final effectiveRoundId =
        (cand.roundId != null && cand.roundId!.trim().isNotEmpty) ? cand.roundId!.trim() : null;
    final cleanRecJob = _recommendedJobCtrl.text.trim();
    final crossJob = _isCrossJob;
    final allOpts = ref.read(recruitingBatchesProvider).recommendedJobOptions;
    String? resolvedRecKey = _recommendedJobKey;
    if (crossJob && (resolvedRecKey == null || resolvedRecKey.isEmpty)) {
      for (final opt in allOpts) {
        if (_normalizeJobTitle(opt.jobTitle) == _normalizeJobTitle(cleanRecJob) &&
            (opt.jobKey ?? '').isNotEmpty) {
          resolvedRecKey = opt.jobKey;
          break;
        }
      }
    }

    try {
      final result = await api.pushToZhiyu(
        ZhiyuPushRequest(
          roundId: effectiveRoundId,
          platform: cand.platform,
          candidateUids: [cand.uid],
          reviewerIds: _selectedReviewers.keys.toList(growable: false),
          reviewerProfiles: _selectedReviewers.values.toList(growable: false),
          confirmedByUser: true,
          requestId: _requestId,
          title: _titleCtrl.text.trim(),
          jobTitle: cand.jobTitle,
          recommendedJobTitle: crossJob ? cleanRecJob : null,
          recommendedJobKey: crossJob ? resolvedRecKey : null,
          reportMarkdown: _noteCtrl.text.trim(),
          accountId: cand.accountId,
          accountLabel: cand.accountLabel,
        ),
      );
      if (!mounted) return;

      if (result.isUnknownLocked) {
        ref.read(recruitingBatchesProvider.notifier).applyPushState(
              uid: cand.uid,
              platform: cand.platform,
              accountId: cand.accountId,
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
            platform: cand.platform,
            accountId: cand.accountId,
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
              platform: cand.platform,
              accountId: cand.accountId,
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
    final maxBodyHeight = MediaQuery.of(context).size.height * 0.78;
    final batchesState = ref.watch(recruitingBatchesProvider);
    final allJobOptions = batchesState.recommendedJobOptions.isNotEmpty
        ? batchesState.recommendedJobOptions
        : [for (final j in batchesState.jobs) RecommendedJobOption(jobTitle: j)];
    final jobSuggestions = _filteredJobSuggestions(allJobOptions);
    final isCrossJob = _isCrossJob;
    final selectedList = _selectedReviewers.values.toList(growable: false);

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
                      // A1: Editable Recommended Job Title + Autocomplete Suggestions
                      Row(
                        children: [
                          Expanded(
                            child: Text(
                              l.pushRecommendedJobLabel,
                              style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: cs.onSurfaceVariant),
                            ),
                          ),
                          if (isCrossJob) ...[
                            Container(
                              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                              decoration: BoxDecoration(
                                color: cs.primaryContainer,
                                borderRadius: BorderRadius.circular(6),
                              ),
                              child: Text(
                                l.pushCrossJobBadge,
                                style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w700, color: cs.onPrimaryContainer),
                              ),
                            ),
                            const SizedBox(width: 6),
                            InkWell(
                              key: const Key('push_reset_job_btn'),
                              borderRadius: BorderRadius.circular(6),
                              onTap: (_submitting || _unknownLocked) ? null : _resetRecommendedJob,
                              child: Padding(
                                padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 2),
                                child: Text(
                                  l.pushResetOriginalJob,
                                  style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: cs.primary),
                                ),
                              ),
                            ),
                          ],
                        ],
                      ),
                      const SizedBox(height: 5),
                      TextField(
                        key: const Key('push_recommended_job_field'),
                        controller: _recommendedJobCtrl,
                        focusNode: _jobFocusNode,
                        enabled: !_submitting && !_unknownLocked,
                        onChanged: (v) => _onRecommendedJobChanged(v),
                        decoration: InputDecoration(
                          hintText: l.pushRecommendedJobHint,
                          fillColor: cs.surfaceContainerLow,
                          suffixIcon: IconButton(
                            icon: Icon(
                              _showJobSuggestions ? Icons.keyboard_arrow_up_rounded : Icons.keyboard_arrow_down_rounded,
                              size: 18,
                              color: cs.outline,
                            ),
                            onPressed: (_submitting || _unknownLocked)
                                ? null
                                : () => setState(() => _showJobSuggestions = !_showJobSuggestions),
                          ),
                        ),
                      ),
                      if (_showJobSuggestions && jobSuggestions.isNotEmpty) ...[
                        const SizedBox(height: 6),
                        Container(
                          key: const Key('push_job_suggestions_list'),
                          decoration: BoxDecoration(
                            color: cs.surfaceContainerLowest,
                            borderRadius: BorderRadius.circular(10),
                            border: Border.all(color: cs.outlineVariant),
                          ),
                          child: Column(
                            children: [
                              for (var i = 0; i < jobSuggestions.length; i++) ...[
                                if (i > 0) Divider(height: 1, color: cs.outlineVariant.withValues(alpha: 0.5)),
                                InkWell(
                                  onTap: (_submitting || _unknownLocked)
                                      ? null
                                      : () {
                                          final picked = jobSuggestions[i];
                                          _recommendedJobCtrl.value = TextEditingValue(
                                            text: picked.jobTitle,
                                            selection: TextSelection.collapsed(offset: picked.jobTitle.length),
                                          );
                                          _jobFocusNode.unfocus();
                                          _onRecommendedJobChanged(
                                            picked.jobTitle,
                                            jobKey: picked.jobKey,
                                            closeSuggestions: true,
                                          );
                                        },
                                  child: Padding(
                                    padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 9),
                                    child: Row(
                                      children: [
                                        Expanded(
                                          child: Text(
                                            jobSuggestions[i].jobTitle,
                                            maxLines: 1,
                                            overflow: TextOverflow.ellipsis,
                                            style: TextStyle(fontSize: 13, color: cs.onSurface),
                                          ),
                                        ),
                                        if (jobSuggestions[i].isActive) ...[
                                          const SizedBox(width: 6),
                                          Container(
                                            padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                                            decoration: BoxDecoration(
                                              color: successBg,
                                              borderRadius: BorderRadius.circular(4),
                                            ),
                                            child: Text(
                                              l.pushJobStatusActive,
                                              style: TextStyle(fontSize: 10, fontWeight: FontWeight.w600, color: successFg),
                                            ),
                                          ),
                                        ],
                                      ],
                                    ),
                                  ),
                                ),
                              ],
                            ],
                          ),
                        ),
                      ],
                      if (isCrossJob) ...[
                        const SizedBox(height: 6),
                        Container(
                          key: const Key('push_cross_job_banner'),
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                          decoration: BoxDecoration(
                            color: cs.primaryContainer.withValues(alpha: 0.6),
                            borderRadius: BorderRadius.circular(8),
                          ),
                          child: Text(
                            l.pushCrossJobHint(
                              _sourceJobTitle.isNotEmpty ? _sourceJobTitle : '招聘筛选',
                              _recommendedJobCtrl.text.trim(),
                            ),
                            style: TextStyle(fontSize: 11.5, color: cs.onPrimaryContainer, height: 1.4),
                          ),
                        ),
                      ],
                      const SizedBox(height: 12),

                      // Editable Batch Title (auto-linked unless manually edited)
                      Row(
                        children: [
                          Expanded(
                            child: Text(
                              l.pushBatchTitleLabel,
                              style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: cs.onSurfaceVariant),
                            ),
                          ),
                          if (_titleManuallyEdited)
                            Text(
                              l.pushTitleManualKept,
                              style: TextStyle(fontSize: 11, color: cs.outline),
                            ),
                        ],
                      ),
                      const SizedBox(height: 5),
                      TextField(
                        key: const Key('push_batch_title_field'),
                        controller: _titleCtrl,
                        enabled: !_submitting && !_unknownLocked,
                        onChanged: (_) {
                          if (!_syncingTitleProgrammatically && !_titleManuallyEdited) {
                            setState(() => _titleManuallyEdited = true);
                          }
                        },
                        decoration: InputDecoration(fillColor: cs.surfaceContainerLow),
                      ),
                      const SizedBox(height: 12),

                      // A2: Real OneID Reviewer Multi-Select + Pinned Selected Chips Bar
                      Row(
                        children: [
                          Expanded(
                            child: Text(
                              l.pushReviewersLabel,
                              style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: cs.onSurfaceVariant),
                            ),
                          ),
                          Text(
                            l.pushSelectedReviewersCount(_selectedReviewers.length),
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

                      // Pinned Selected Reviewers Chip Bar (never lost when changing search keyword!)
                      Container(
                        key: const Key('push_selected_reviewers_bar'),
                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                        decoration: BoxDecoration(
                          color: selectedList.isNotEmpty
                              ? cs.primaryContainer.withValues(alpha: 0.45)
                              : cs.surfaceContainerLow,
                          borderRadius: BorderRadius.circular(10),
                          border: Border.all(
                            color: selectedList.isNotEmpty
                                ? cs.primary.withValues(alpha: 0.35)
                                : cs.outlineVariant,
                          ),
                        ),
                        child: selectedList.isEmpty
                            ? Text(
                                l.pushSelectedReviewersEmptyHint,
                                style: TextStyle(fontSize: 11.5, color: cs.onSurfaceVariant),
                              )
                            : Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  if (selectedList.length >= 2)
                                    Padding(
                                      padding: const EdgeInsets.only(bottom: 6),
                                      child: Row(
                                        children: [
                                          Expanded(
                                            child: Text(
                                              l.pushSelectedReviewersCount(selectedList.length),
                                              style: TextStyle(
                                                fontSize: 11.5,
                                                fontWeight: FontWeight.w700,
                                                color: cs.primary,
                                              ),
                                            ),
                                          ),
                                          InkWell(
                                            key: const Key('push_clear_all_reviewers_btn'),
                                            onTap: (_submitting || _unknownLocked)
                                                ? null
                                                : () => setState(() => _selectedReviewers.clear()),
                                            child: Text(
                                              l.pushClearAllReviewers,
                                              style: TextStyle(fontSize: 11.5, color: cs.error, fontWeight: FontWeight.w600),
                                            ),
                                          ),
                                        ],
                                      ),
                                    ),
                                  Wrap(
                                    spacing: 6,
                                    runSpacing: 6,
                                    children: [
                                      for (final r in selectedList)
                                        _SelectedReviewerChip(
                                          key: Key('push_selected_chip_${r.userId}'),
                                          reviewer: r,
                                          enabled: !_submitting && !_unknownLocked,
                                          onRemove: () => _removeReviewer(r.userId),
                                        ),
                                    ],
                                  ),
                                ],
                              ),
                      ),
                      const SizedBox(height: 8),

                      TextField(
                        key: const Key('push_reviewer_search_field'),
                        controller: _searchCtrl,
                        enabled: !_submitting && !_unknownLocked,
                        onChanged: (v) {
                          setState(() {});
                          _onSearchChanged(v);
                        },
                        decoration: InputDecoration(
                          hintText: l.pushReviewerSearchHint,
                          prefixIcon: Icon(Icons.search_rounded, size: 18, color: cs.outline),
                          suffixIcon: _searchCtrl.text.isNotEmpty
                              ? IconButton(
                                  key: const Key('push_clear_reviewer_search_btn'),
                                  icon: Icon(Icons.close_rounded, size: 17, color: cs.outline),
                                  onPressed: (_submitting || _unknownLocked)
                                      ? null
                                      : () {
                                          _searchCtrl.clear();
                                          setState(() {});
                                          unawaited(_searchReviewers(''));
                                        },
                                )
                              : null,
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
                            _searchCtrl.text.trim().isEmpty ? l.pushReviewerSearchGuide : l.pushNoReviewersMatched,
                            style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant),
                            textAlign: TextAlign.center,
                          ),
                        )
                      else
                        Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            if (_searchCtrl.text.trim().isEmpty && _reviewersSource == 'recent')
                              Padding(
                                padding: const EdgeInsets.only(bottom: 6),
                                child: Text(
                                  l.pushRecentReviewersHeader,
                                  style: TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: cs.onSurfaceVariant),
                                ),
                              ),
                            for (final r in _reviewers)
                              Padding(
                                padding: const EdgeInsets.only(bottom: 6),
                                child: _ReviewerOptionTile(
                                  reviewer: r,
                                  selected: _selectedReviewers.containsKey(r.userId),
                                  enabled: !_submitting && !_unknownLocked,
                                  onTap: () => _toggleReviewer(r),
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
                      if (isCrossJob) ...[
                        const SizedBox(height: 4),
                        Text(
                          l.pushCrossJobAutoNoteHint,
                          style: TextStyle(fontSize: 11, color: cs.onSurfaceVariant),
                        ),
                      ],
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
                      onPressed: (_submitting || _selectedReviewers.isEmpty) ? null : () => unawaited(_confirmPush()),
                      child: _submitting
                          ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
                          : Text(
                              _selectedReviewers.length > 1
                                  ? l.pushConfirmBtnWithReviewers(_selectedReviewers.length)
                                  : l.pushConfirmBtn,
                            ),
                    ),
            ),
          ],
        ),
      ),
    );
  }
}

class _SelectedReviewerChip extends StatelessWidget {
  const _SelectedReviewerChip({
    super.key,
    required this.reviewer,
    required this.enabled,
    required this.onRemove,
  });

  final ZhiyuReviewer reviewer;
  final bool enabled;
  final VoidCallback onRemove;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final meta = [
      if (reviewer.department.isNotEmpty) reviewer.department,
      if (reviewer.employeeNo.isNotEmpty) reviewer.employeeNo,
    ].join(' · ');

    return Container(
      padding: const EdgeInsets.fromLTRB(9, 4, 4, 4),
      decoration: BoxDecoration(
        color: cs.surfaceContainerLowest,
        borderRadius: BorderRadius.circular(999),
        border: Border.all(color: cs.primary.withValues(alpha: 0.45)),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(
            reviewer.name,
            style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: cs.onSurface),
          ),
          if (meta.isNotEmpty) ...[
            const SizedBox(width: 4),
            ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 140),
              child: Text(
                meta,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(fontSize: 11, color: cs.onSurfaceVariant),
              ),
            ),
          ],
          const SizedBox(width: 2),
          InkWell(
            key: Key('push_remove_reviewer_${reviewer.userId}'),
            borderRadius: BorderRadius.circular(999),
            onTap: enabled ? onRemove : null,
            child: Padding(
              padding: const EdgeInsets.all(2),
              child: Icon(Icons.close_rounded, size: 14, color: cs.onSurfaceVariant),
            ),
          ),
        ],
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
