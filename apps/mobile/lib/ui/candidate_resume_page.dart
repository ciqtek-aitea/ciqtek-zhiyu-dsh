import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../auth/oneid_auth.dart';
import '../core/clock.dart';
import '../core/pdf_renderer.dart';
import '../core/recruiting_api.dart';
import '../core/recruiting_models.dart';
import '../core/resume_cache_manager.dart';
import '../l10n/app_localizations.dart';
import '../state/providers.dart';
import '../state/recruiting_state.dart';
import 'attachment_reader_controller.dart';
import 'calibration_reason_sheet.dart';
import 'embedded_attachment_reader.dart';
import 'recruiting_batches_view.dart';
import 'resume_attachment_viewer_page.dart';
import 'theme.dart';
import 'zhiyu_push_sheet.dart';

/// Viewing mode inside [CandidateResumePage]:
/// - [attachment]: zero-extra-tap embedded original PDF / image viewer (default when verified original exists)
/// - [textAndAi]: structured online resume + AI screening conclusion & evidence citations
enum CandidateDetailMode { attachment, textAndAi }

/// Whether [att] can be rendered inline inside [CandidateResumePage] with zero extra taps.
bool hasInlineViewableOriginal(CandidateAttachmentInfo att) =>
    att.hasVerifiedOriginal &&
    (att.displayKind == AttachmentDisplayKind.pdf || att.displayKind == AttachmentDisplayKind.image);

/// Smart default view aligned with desktop `resolveSmartDefaultDocMode`.
CandidateDetailMode resolveDefaultMobileDetailMode(CandidateAttachmentInfo att) =>
    hasInlineViewableOriginal(att) ? CandidateDetailMode.attachment : CandidateDetailMode.textAndAi;

/// Screen 3: Candidate Detail & Full Structured Online Resume (Resume-First).
///
/// Pushed as a standalone route (hides bottom tab bar automatically; returning restores exact list scroll offset).
class CandidateResumePage extends ConsumerStatefulWidget {
  const CandidateResumePage({
    super.key,
    required this.initialUid,
    this.initialCard,
  });

  final String initialUid;
  final RecruitingCandidateCard? initialCard;

  @override
  ConsumerState<CandidateResumePage> createState() => _CandidateResumePageState();
}

class _CandidateResumePageState extends ConsumerState<CandidateResumePage> {
  final ScrollController _scrollCtrl = ScrollController();
  late final AttachmentReaderController _readerCtrl;
  late final AppLifecycleListener _lifecycle;
  late String _uid;
  String? _platform;
  String? _accountId;
  late CandidateDetailMode _mode;
  bool _userToggledMode = false;
  bool _privacyCurtain = false;
  List<String> _sessionQueueKeys = const [];
  RecruitingCandidateDetail? _detail;
  bool _loadingDetail = false;
  String? _detailError;
  bool _aiExpanded = false;
  int? _highlightedEvidenceIdx;
  bool _submittingAgree = false;
  int _loadSeq = 0;

  final Map<int, GlobalKey> _citeKeys = {};

  String get _currentAccountKey => _platform != null && _platform!.isNotEmpty
      ? recruitingCandidateAccountKey(_platform!, _uid, _accountId)
      : _uid;

  @override
  void initState() {
    super.initState();
    _uid = widget.initialUid;
    _platform = widget.initialCard?.platform;
    _accountId = widget.initialCard?.accountId;
    _readerCtrl = AttachmentReaderController(
      pdfRenderer: ref.read(pdfPageRendererProvider),
    );
    _lifecycle = AppLifecycleListener(
      onInactive: _showCurtainIfAttachment,
      onHide: _showCurtainIfAttachment,
      onPause: _showCurtainIfAttachment,
      onResume: _onAppResumed,
    );
    // P1-1: Snapshot the active filtered candidate queue by `platform:accountId:uid` on entry
    // so calibrating a candidate never drops them from Prev/Next and same-uid across accounts never collide.
    final listState = ref.read(recruitingBatchesProvider);
    final seedCandidate = listState.findCandidate(_uid, platform: _platform, accountId: _accountId) ?? widget.initialCard;
    if (seedCandidate != null) {
      _platform ??= seedCandidate.platform;
      _accountId ??= seedCandidate.accountId;
    }
    final initialQueue = listState.filteredCandidates.map((c) => c.accountKey).toList();
    if (initialQueue.contains(_currentAccountKey)) {
      _sessionQueueKeys = initialQueue;
    }
    _mode = seedCandidate != null
        ? resolveDefaultMobileDetailMode(seedCandidate.attachment)
        : CandidateDetailMode.textAndAi;
    if (_mode == CandidateDetailMode.attachment && seedCandidate != null) {
      unawaited(_loadAttachmentFor(seedCandidate));
    }
    unawaited(_fetchDetail(_uid, fallback: seedCandidate));
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    _readerCtrl.dispose();
    _scrollCtrl.dispose();
    super.dispose();
  }

  void _showCurtainIfAttachment() {
    if (!mounted || _privacyCurtain || _mode != CandidateDetailMode.attachment) return;
    setState(() => _privacyCurtain = true);
  }

  Future<void> _onAppResumed() async {
    if (!mounted) return;
    final purged = await ref.read(resumeCacheManagerProvider).onAppResumed();
    if (!mounted) return;
    if (_privacyCurtain) {
      setState(() => _privacyCurtain = false);
    }
    if (purged) {
      await _readerCtrl.releaseCurrentDocument(clearCachedFile: true);
      if (!mounted) return;
      final cand = _effectiveCandidate(ref.read(recruitingBatchesProvider));
      if (_mode == CandidateDetailMode.attachment && hasInlineViewableOriginal(cand.attachment)) {
        unawaited(_loadAttachmentFor(cand, forceReload: true));
      }
    }
  }

  Future<void> _loadAttachmentFor(RecruitingCandidateCard cand, {bool forceReload = false}) async {
    final api = ref.read(recruitingApiProvider);
    final actorSub = ref.read(oneIdAuthProvider).user?.sub ?? 'local';
    final computerId = ref.read(computersProvider).value?.activeId ?? 'default';
    await _readerCtrl.loadCandidate(
      candidate: cand,
      api: api,
      actorSub: actorSub,
      computerId: computerId,
      droppedErrorMessage: '连接已断开',
      downloadFailedFallback: '原件加载失败',
      forceReload: forceReload,
    );
  }

  String _watermarkLabel(BuildContext context) {
    final userName =
        ref.watch(oneIdAuthProvider).user?.name ?? AppLocalizations.of(context).viewerWatermarkDefaultUser;
    final now = appNow();
    final y = now.year.toString().padLeft(4, '0');
    final m = now.month.toString().padLeft(2, '0');
    final d = now.day.toString().padLeft(2, '0');
    return '$userName · $y-$m-$d';
  }

  RecruitingCandidateCard _effectiveCandidate(RecruitingBatchesState listState) {
    final fromList = listState.findCandidate(_uid, platform: _platform, accountId: _accountId);
    final fromDetail = _detail?.candidate;
    if (fromDetail != null && fromList != null) {
      // Keep latest human calibration / push / Zhiyu screening state synced from provider.
      return fromDetail.copyWith(
        humanVerdict: fromList.humanVerdict,
        calibrationNote: fromList.calibrationNote,
        pushState: fromList.pushState,
        zhiyuScreening: fromList.zhiyuScreening ?? fromDetail.zhiyuScreening,
        decision: fromList.decision,
      );
    }
    return fromDetail ??
        fromList ??
        widget.initialCard ??
        RecruitingCandidateCard(uid: _uid, name: _uid, platform: _platform ?? 'liepin', accountId: _accountId);
  }

  Future<void> _fetchDetail(String uid, {RecruitingCandidateCard? fallback}) async {
    final api = ref.read(recruitingApiProvider);
    if (api == null) return;
    final seq = ++_loadSeq;
    setState(() {
      _loadingDetail = true;
      _detailError = null;
      _detail = null;
      _aiExpanded = false;
      _highlightedEvidenceIdx = null;
      _citeKeys.clear();
    });
    try {
      final d = await api.getCandidateDetail(
        uid,
        platform: fallback?.platform ?? _platform,
        accountId: fallback?.accountId ?? _accountId,
        fallback: fallback,
      );
      if (!mounted || seq != _loadSeq) return;
      final shouldUpgradeToAttachment =
          !_userToggledMode &&
          _mode != CandidateDetailMode.attachment &&
          hasInlineViewableOriginal(d.candidate.attachment);
      setState(() {
        _detail = d;
        _loadingDetail = false;
        if (shouldUpgradeToAttachment) {
          _mode = CandidateDetailMode.attachment;
        }
      });
      if (shouldUpgradeToAttachment) {
        unawaited(_loadAttachmentFor(d.candidate));
      }
    } on RecruitingApiException catch (e) {
      if (!mounted || seq != _loadSeq) return;
      setState(() {
        _loadingDetail = false;
        _detailError = e.message.isNotEmpty ? e.message : e.code;
      });
    } catch (e) {
      if (!mounted || seq != _loadSeq) return;
      setState(() {
        _loadingDetail = false;
        _detailError = '$e';
      });
    }
  }

  void _switchTo(RecruitingCandidateCard target) {
    final nextMode = resolveDefaultMobileDetailMode(target.attachment);
    setState(() {
      _uid = target.uid;
      _platform = target.platform;
      _accountId = target.accountId;
      _userToggledMode = false;
      _mode = nextMode;
    });
    if (_scrollCtrl.hasClients) _scrollCtrl.jumpTo(0);
    if (nextMode == CandidateDetailMode.attachment) {
      unawaited(_loadAttachmentFor(target));
    } else {
      // Immediately release previous candidate's PDF handle & decoded pages when switching to text-only candidate.
      unawaited(_readerCtrl.releaseCurrentDocument(clearCachedFile: true));
    }
    unawaited(_fetchDetail(target.uid, fallback: target));
  }

  void _setMode(CandidateDetailMode next, RecruitingCandidateCard cand) {
    if (next == CandidateDetailMode.attachment && !hasInlineViewableOriginal(cand.attachment)) {
      return;
    }
    setState(() {
      _userToggledMode = true;
      _mode = next;
    });
    if (next == CandidateDetailMode.attachment) {
      unawaited(_loadAttachmentFor(cand));
    }
  }

  void _jumpToCitation(int index) {
    setState(() => _highlightedEvidenceIdx = index);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final key = _citeKeys[index];
      final ctx = key?.currentContext;
      if (ctx != null) {
        unawaited(
          Scrollable.ensureVisible(
            ctx,
            duration: const Duration(milliseconds: 280),
            curve: Curves.easeOutCubic,
            alignment: 0.35,
          ),
        );
      }
    });
  }

  Future<void> _submitAgree(RecruitingCandidateCard cand) async {
    if (_submittingAgree) return;
    final api = ref.read(recruitingApiProvider);
    final l = AppLocalizations.of(context);
    if (api == null) return;

    setState(() => _submittingAgree = true);
    final zh = Localizations.localeOf(context).languageCode == 'zh';
    final isUnrated = cand.isUnrated;
    final note = isUnrated
        ? (zh ? '人工标记合适' : 'Marked suitable')
        : (cand.isAiRejected ? l.calDefaultAgreeRejectNote : l.calDefaultAgreeNote);
    try {
      await api.calibrateCandidate(
        uid: cand.uid,
        roundId: cand.roundId,
        req: CalibrationUpdateRequest(
          humanVerdict: 'aligned',
          calibrationNote: note,
          decision: isUnrated ? 'recommend' : null,
          aiDecision: isUnrated
              ? 'review'
              : (cand.effectiveAiDecision.isEmpty ? null : cand.effectiveAiDecision),
          platform: cand.platform,
          accountId: cand.accountId,
          batchId: cand.batchId,
        ),
      );
      if (!mounted) return;
      ref.read(recruitingBatchesProvider.notifier).applyCalibration(
            uid: cand.uid,
            platform: cand.platform,
            accountId: cand.accountId,
            humanVerdict: 'aligned',
            calibrationNote: note,
          );
      if (_detail != null) {
        setState(() {
          _detail = _detail!.copyWith(
            candidate: _detail!.candidate.copyWith(humanVerdict: 'aligned', calibrationNote: note),
          );
        });
      }
      ScaffoldMessenger.of(context)
        ..hideCurrentSnackBar()
        ..showSnackBar(
          SnackBar(
            content: Text(
              cand.roundId == null || cand.roundId!.isEmpty
                  ? l.calSyncedLedgerToast
                  : l.calSyncedRoundToast,
            ),
          ),
        );
    } on RecruitingApiException catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
        ..hideCurrentSnackBar()
        ..showSnackBar(SnackBar(content: Text(e.message.isNotEmpty ? e.message : l.actionFailed)));
    } finally {
      if (mounted) setState(() => _submittingAgree = false);
    }
  }

  Future<void> _openReasonSheet(RecruitingCandidateCard cand, {required bool isRescue}) async {
    final result = await showCalibrationReasonSheet(
      context: context,
      candidate: cand,
      isRescue: isRescue,
    );
    if (!mounted || result == null) return;
    if (_detail != null) {
      setState(() {
        _detail = _detail!.copyWith(
          candidate: _detail!.candidate.copyWith(
            humanVerdict: result.humanVerdict,
            calibrationNote: result.calibrationNote,
          ),
        );
      });
    }
  }

  Future<void> _onTapPush(RecruitingCandidateCard cand) async {
    final l = AppLocalizations.of(context);
    if (cand.pushState.isUnknownLocked) {
      final zh = Localizations.localeOf(context).languageCode == 'zh';
      ScaffoldMessenger.of(context)
        ..hideCurrentSnackBar()
        ..showSnackBar(
          SnackBar(
            content: Text(l.pushUnknownLockedToast),
            action: SnackBarAction(
              label: zh ? '去知遇核实' : 'Check Zhiyu',
              onPressed: () {
                ref.read(recruitingSegmentProvider.notifier).select(RecruitingSegment.zhiyu);
                Navigator.of(context).popUntil((r) => r.isFirst);
              },
            ),
          ),
        );
      return;
    }
    if (cand.pushState.isSucceeded) {
      final bid = cand.pushState.batchId ?? '';
      if (bid.isNotEmpty) {
        ref.read(zhiyuTargetBatchProvider.notifier).openBatch(bid);
      } else {
        ref.read(recruitingSegmentProvider.notifier).select(RecruitingSegment.zhiyu);
      }
      Navigator.of(context).popUntil((r) => r.isFirst);
      return;
    }
    if (!cand.attachment.hasVerifiedOriginal) {
      ScaffoldMessenger.of(context)
        ..hideCurrentSnackBar()
        ..showSnackBar(SnackBar(content: Text(l.pushLockedNoOriginalToast)));
      return;
    }

    final jumpBatchId = await showZhiyuPushSheet(context: context, candidate: cand);
    if (!mounted) return;
    if (jumpBatchId != null && jumpBatchId.isNotEmpty) {
      ref.read(zhiyuTargetBatchProvider.notifier).openBatch(jumpBatchId);
      Navigator.of(context).popUntil((r) => r.isFirst);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final zh = Localizations.localeOf(context).languageCode == 'zh';
    final listState = ref.watch(recruitingBatchesProvider);
    final candidates = _sessionQueueKeys.isNotEmpty
        ? [
            for (final key in _sessionQueueKeys)
              if (listState.findCandidateByKey(key) != null) listState.findCandidateByKey(key)!,
          ]
        : listState.filteredCandidates;
    final idx = candidates.indexWhere((c) => c.accountKey == _currentAccountKey || (_platform == null && c.uid == _uid));
    final hasPrev = idx > 0;
    final hasNext = idx >= 0 && idx < candidates.length - 1;
    final cand = _effectiveCandidate(listState);
    final orig = _detail?.originalResume;
    final canViewInlineOriginal = hasInlineViewableOriginal(cand.attachment);
    final showingAttachment = _mode == CandidateDetailMode.attachment && canViewInlineOriginal;

    return Scaffold(
      backgroundColor: cs.surface,
      body: Stack(
        children: [
          Column(
            children: [
              // 50px top bar: Back + N/M + Prev / Next candidate step buttons
              SafeArea(
                bottom: false,
                child: Container(
                  height: 48,
                  padding: const EdgeInsets.symmetric(horizontal: 8),
                  decoration: BoxDecoration(
                    color: cs.surface,
                    border: Border(bottom: BorderSide(color: cs.outlineVariant, width: 0.5)),
                  ),
                  child: Row(
                    children: [
                      Flexible(
                        child: InkWell(
                          borderRadius: BorderRadius.circular(10),
                          onTap: () => Navigator.of(context).maybePop(),
                          child: Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 6),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Icon(Icons.chevron_left_rounded, size: 22, color: cs.primary),
                                Flexible(
                                  child: Text(
                                    l.tabCalibration,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: cs.primary),
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ),
                      ),
                      if (idx >= 0)
                        Padding(
                          padding: const EdgeInsets.symmetric(horizontal: 6),
                          child: Text(
                            '${idx + 1}/${candidates.length}',
                            style: TextStyle(
                              fontSize: 12,
                              fontWeight: FontWeight.w600,
                              color: cs.onSurfaceVariant,
                              fontFeatures: const [FontFeature.tabularFigures()],
                            ),
                          ),
                        ),
                      const Spacer(),
                      _StepButton(
                        key: const Key('detail_prev_btn'),
                        label: l.detailPrevCandidate,
                        enabled: hasPrev,
                        onTap: hasPrev ? () => _switchTo(candidates[idx - 1]) : null,
                      ),
                      const SizedBox(width: 4),
                      _StepButton(
                        key: const Key('detail_next_btn'),
                        label: l.detailNextCandidate,
                        enabled: hasNext,
                        onTap: hasNext ? () => _switchTo(candidates[idx + 1]) : null,
                      ),
                    ],
                  ),
                ),
              ),

              // Compact candidate header + lightweight segmented switcher (附件原件 | 文本与AI)
              Container(
                key: const Key('detail_mode_bar'),
                height: 42,
                padding: const EdgeInsets.symmetric(horizontal: 10),
                decoration: BoxDecoration(
                  color: cs.surface,
                  border: Border(bottom: BorderSide(color: cs.outlineVariant, width: 0.5)),
                ),
                child: Row(
                  children: [
                    Expanded(
                      child: Row(
                        children: [
                          Flexible(
                            flex: 2,
                            child: Text(
                              cand.name,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w700, color: cs.onSurface),
                            ),
                          ),
                          if (cand.score != null || (cand.decision ?? '').isNotEmpty) ...[
                            const SizedBox(width: 5),
                            Flexible(
                              flex: 2,
                              child: RecruitingScorePill(score: cand.score, decision: cand.decision),
                            ),
                          ],
                        ],
                      ),
                    ),
                    const SizedBox(width: 6),
                    if (canViewInlineOriginal)
                      ConstrainedBox(
                        constraints: const BoxConstraints(maxWidth: 168),
                        child: FittedBox(
                          fit: BoxFit.scaleDown,
                          child: Container(
                            padding: const EdgeInsets.all(2),
                            decoration: BoxDecoration(
                              color: cs.surfaceContainerHigh,
                              borderRadius: BorderRadius.circular(999),
                            ),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                _ModeSegmentChip(
                                  key: const Key('detail_tab_attachment'),
                                  label: l.detailTabAttachment,
                                  active: showingAttachment,
                                  onTap: () => _setMode(CandidateDetailMode.attachment, cand),
                                ),
                                const SizedBox(width: 2),
                                _ModeSegmentChip(
                                  key: const Key('detail_tab_text_ai'),
                                  label: l.detailTabTextAi,
                                  active: !showingAttachment,
                                  onTap: () => _setMode(CandidateDetailMode.textAndAi, cand),
                                ),
                              ],
                            ),
                          ),
                        ),
                      )
                    else
                      Container(
                        key: const Key('detail_online_only_badge'),
                        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                        decoration: BoxDecoration(
                          color: cs.surfaceContainer,
                          borderRadius: BorderRadius.circular(999),
                        ),
                        child: Text(
                          l.detailOnlineOnlyTag,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(fontSize: 11, fontWeight: FontWeight.w500, color: cs.onSurfaceVariant),
                        ),
                      ),
                  ],
                ),
              ),

              // Main Surface: Embedded Original Attachment (default when verified PDF/image) OR Online Resume + AI Summary
              Expanded(
                child: showingAttachment
                    ? EmbeddedAttachmentReader(
                        key: ValueKey('embedded-reader-${cand.uid}'),
                        controller: _readerCtrl,
                        candidate: cand,
                        watermarkText: _watermarkLabel(context),
                        fallbackActionLabel: l.detailSwitchToTextAi,
                        showSecurityStrip: true,
                        showFloatingControls: true,
                        onRetry: () => unawaited(_loadAttachmentFor(cand, forceReload: true)),
                        onCancelOrFallback: () => _setMode(CandidateDetailMode.textAndAi, cand),
                      )
                    : ListView(
                        controller: _scrollCtrl,
                        padding: const EdgeInsets.fromLTRB(14, 12, 14, 28),
                        children: [
                          // Identity & Source Hero
                          _IdentityHero(
                            candidate: cand,
                            zh: zh,
                            configuredAccounts: listState.configuredAccounts,
                            multiAccount: listState.isPlatformMultiAccount(cand.platform),
                          ),
                          const SizedBox(height: 12),

                          // Original Attachment Entry Card (switches inline for PDF/image, or opens anti-leak notice for Word)
                          _AttachmentEntryCard(
                            candidate: cand,
                            onOpen: () {
                              if (canViewInlineOriginal) {
                                _setMode(CandidateDetailMode.attachment, cand);
                              } else {
                                unawaited(
                                  Navigator.of(context).push(
                                    MaterialPageRoute<void>(
                                      builder: (_) => ResumeAttachmentViewerPage(candidate: cand),
                                    ),
                                  ),
                                );
                              }
                            },
                          ),
                          const SizedBox(height: 12),

                          // Collapsible AI Screening Conclusion & Evidence Citations Card
                          _AiConclusionCard(
                            candidate: cand,
                            expanded: _aiExpanded,
                            onToggle: () => setState(() => _aiExpanded = !_aiExpanded),
                            onTapCitation: _jumpToCitation,
                          ),
                          const SizedBox(height: 12),

                          // Compact Zhiyu Business Screening Result Card (read-only, strictly NO JD editor)
                          if (cand.pushState.isSucceeded || cand.zhiyuScreening != null) ...[
                            _ZhiyuScreeningResultCard(
                              candidate: cand,
                              syncing: listState.zhiyuSyncing,
                              degradedCode: listState.zhiyuDegradedCode,
                              onRefresh: () {
                                final bid = cand.zhiyuScreening?.batchId ?? cand.pushState.batchId ?? '';
                                unawaited(
                                  ref.read(recruitingBatchesProvider.notifier).syncZhiyuResults(
                                        force: true,
                                        batchIds: bid.isNotEmpty ? [bid] : null,
                                      ),
                                );
                              },
                              onOpenBatch: () {
                                final bid = cand.zhiyuScreening?.batchId ?? cand.pushState.batchId ?? '';
                                if (bid.isNotEmpty) {
                                  ref.read(zhiyuTargetBatchProvider.notifier).openBatch(bid);
                                } else {
                                  ref.read(recruitingSegmentProvider.notifier).select(RecruitingSegment.zhiyu);
                                }
                                Navigator.of(context).popUntil((r) => r.isFirst);
                              },
                            ),
                            const SizedBox(height: 12),
                          ],

                          // Full Structured Online Resume (or plain text graceful degradation)
                          if (_loadingDetail && _detail == null)
                            Card(
                              child: Padding(
                                padding: const EdgeInsets.all(24),
                                child: Row(
                                  mainAxisAlignment: MainAxisAlignment.center,
                                  children: [
                                    const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2)),
                                    const SizedBox(width: 10),
                                    Text(l.loading, style: TextStyle(color: cs.onSurfaceVariant)),
                                  ],
                                ),
                              ),
                            )
                          else if (_detailError != null && _detail == null)
                            Card(
                              child: Padding(
                                padding: const EdgeInsets.all(18),
                                child: Column(
                                  children: [
                                    Text(_detailError!, style: TextStyle(color: cs.error, fontSize: 13)),
                                    const SizedBox(height: 10),
                                    OutlinedButton(
                                      onPressed: () => unawaited(_fetchDetail(_uid, fallback: cand)),
                                      child: Text(l.retry),
                                    ),
                                  ],
                                ),
                              ),
                            )
                          else
                            _OnlineResumeCard(
                              candidate: cand,
                              originalResume: orig,
                              rawResumeText: _detail?.rawResumeText ?? '',
                              evidence: cand.evidence,
                              highlightedEvidenceIdx: _highlightedEvidenceIdx,
                              citeKeys: _citeKeys,
                            ),
                        ],
                      ),
              ),

              // Fixed Bottom Rapid Calibration & Push Dock (always visible in BOTH attachment & text modes)
              _BottomCalibrationDock(
                candidate: cand,
                submittingAgree: _submittingAgree,
                onAgree: () => unawaited(_submitAgree(cand)),
                onReject: () => unawaited(_openReasonSheet(cand, isRescue: false)),
                onRescue: () => unawaited(_openReasonSheet(cand, isRescue: true)),
                onPush: () => unawaited(_onTapPush(cand)),
              ),
            ],
          ),

          // Full-screen solid privacy curtain shielding sensitive original resume in app switcher
          if (_privacyCurtain && showingAttachment)
            Positioned.fill(
              key: const Key('resume_privacy_curtain'),
              child: ResumePrivacyCurtainOverlay(label: l.viewerPrivacyCurtainText),
            ),
        ],
      ),
    );
  }
}

class _ModeSegmentChip extends StatelessWidget {
  const _ModeSegmentChip({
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
      borderRadius: BorderRadius.circular(999),
      child: InkWell(
        borderRadius: BorderRadius.circular(999),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
          child: Text(
            label,
            maxLines: 1,
            softWrap: false,
            style: TextStyle(
              fontSize: 11.5,
              fontWeight: active ? FontWeight.w700 : FontWeight.w500,
              color: active ? cs.primary : cs.onSurfaceVariant,
            ),
          ),
        ),
      ),
    );
  }
}

class _StepButton extends StatelessWidget {
  const _StepButton({super.key, required this.label, required this.enabled, this.onTap});

  final String label;
  final bool enabled;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Opacity(
      opacity: enabled ? 1.0 : 0.38,
      child: Material(
        color: cs.surfaceContainerLowest,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(8),
          side: BorderSide(color: cs.outlineVariant),
        ),
        child: InkWell(
          borderRadius: BorderRadius.circular(8),
          onTap: enabled ? onTap : null,
          child: Container(
            height: 30,
            padding: const EdgeInsets.symmetric(horizontal: 7),
            alignment: Alignment.center,
            child: Text(label, style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: cs.onSurface)),
          ),
        ),
      ),
    );
  }
}

class _IdentityHero extends StatelessWidget {
  const _IdentityHero({
    required this.candidate,
    required this.zh,
    required this.configuredAccounts,
    required this.multiAccount,
  });

  final RecruitingCandidateCard candidate;
  final bool zh;
  final Map<String, List<ConfiguredAccountProjection>> configuredAccounts;
  final bool multiAccount;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final src = sourcingChannelLabel(candidate.sourcingChannel, zh: zh);
    final directSuffix = (candidate.roundId == null || candidate.roundId!.isEmpty) ? '（${l.recruitingDirectTag}）' : '';

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            Flexible(
              child: Text(
                candidate.name,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(fontSize: 21, fontWeight: FontWeight.w700, color: cs.onSurface),
              ),
            ),
            if (candidate.score != null || (candidate.decision ?? '').isNotEmpty) ...[
              const SizedBox(width: 8),
              RecruitingScorePill(score: candidate.score, decision: candidate.decision),
            ],
            const Spacer(),
            const SizedBox(width: 6),
            RecruitingStatusBadge(candidate: candidate),
          ],
        ),
        const SizedBox(height: 6),
        Wrap(
          spacing: 6,
          runSpacing: 4,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            if ((candidate.jobTitle ?? '').isNotEmpty)
              Text(
                candidate.jobTitle!,
                style: TextStyle(fontSize: 13, color: cs.onSurfaceVariant),
              ),
            MobileAccountBadge(
              key: const Key('detail_account_badge'),
              platform: candidate.platform,
              accountId: candidate.accountId,
              accountLabel: candidate.accountLabel,
              accountName: candidate.accountName,
              accountDisplayName: candidate.accountDisplayName,
              configuredAccounts: configuredAccounts,
              multiAccount: multiAccount,
              zh: zh,
            ),
            if (src.isNotEmpty)
              Text(
                '· $src',
                style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant),
              ),
            if (directSuffix.isNotEmpty)
              Text(
                directSuffix,
                style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant),
              ),
          ],
        ),
        if (candidate.calibrationNote.isNotEmpty) ...[
          const SizedBox(height: 7),
          Container(
            width: double.infinity,
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
            decoration: BoxDecoration(
              color: cs.primaryContainer,
              borderRadius: BorderRadius.circular(9),
            ),
            child: Text(
              l.detailCalibrationNoteLabel(candidate.calibrationNote),
              style: TextStyle(fontSize: 12, color: cs.onPrimaryContainer),
            ),
          ),
        ],
      ],
    );
  }
}

class _AttachmentEntryCard extends StatelessWidget {
  const _AttachmentEntryCard({required this.candidate, required this.onOpen});

  final RecruitingCandidateCard candidate;
  final VoidCallback onOpen;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final att = candidate.attachment;

    if (!att.hasVerifiedOriginal) {
      return Container(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
        decoration: BoxDecoration(
          color: cs.surfaceContainer,
          borderRadius: BorderRadius.circular(10),
        ),
        child: Row(
          children: [
            Icon(Icons.info_outline_rounded, size: 15, color: cs.onSurfaceVariant),
            const SizedBox(width: 7),
            Expanded(
              child: Text(
                l.detailNoOriginalCaption,
                style: TextStyle(fontSize: 12, color: cs.onSurfaceVariant, height: 1.4),
              ),
            ),
          ],
        ),
      );
    }

    final isWord = att.displayKind == AttachmentDisplayKind.word;
    final bg = isWord
        ? (isDark ? const Color(0x26F5A524) : const Color(0xFFFEF4E2))
        : cs.primaryContainer;
    final fg = isWord
        ? (isDark ? const Color(0xFFFCD34D) : const Color(0xFF9A5B06))
        : cs.onPrimaryContainer;
    final badgeBg = isWord
        ? (isDark ? const Color(0xFFF5A524) : const Color(0xFFC97A0A))
        : cs.primary;
    final badgeText = switch (att.displayKind) {
      AttachmentDisplayKind.pdf => 'PDF',
      AttachmentDisplayKind.image => 'IMG',
      AttachmentDisplayKind.word => 'DOC',
      AttachmentDisplayKind.none => 'FILE',
    };
    final shaColor = isDark ? const Color(0xFF34D399) : const Color(0xFF1F9D55);

    return Material(
      color: bg,
      borderRadius: BorderRadius.circular(kRadius),
      child: InkWell(
        borderRadius: BorderRadius.circular(kRadius),
        onTap: onOpen,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 12),
          child: Row(
            children: [
              Container(
                width: 38,
                height: 38,
                alignment: Alignment.center,
                decoration: BoxDecoration(color: badgeBg, borderRadius: BorderRadius.circular(10)),
                child: Text(
                  badgeText,
                  style: const TextStyle(color: Colors.white, fontSize: 11, fontWeight: FontWeight.w700),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      att.filename ?? l.detailOriginalFileFallback,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: fg),
                    ),
                    const SizedBox(height: 2),
                    Wrap(
                      spacing: 6,
                      runSpacing: 2,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      children: [
                        if (att.formattedSize.isNotEmpty)
                          Text(att.formattedSize, style: TextStyle(fontSize: 11.5, color: cs.onSurfaceVariant)),
                        Text(
                          l.detailShaVerified,
                          style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: shaColor),
                        ),
                        if (att.shortSha.isNotEmpty)
                          Text(
                            att.shortSha,
                            style: TextStyle(
                              fontSize: 10.5,
                              color: cs.onSurfaceVariant,
                              fontFeatures: const [FontFeature.tabularFigures()],
                            ),
                          ),
                      ],
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 6),
              Text(
                isWord ? l.detailWordNoticeCta : l.detailViewOriginalCta,
                style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: isWord ? fg : cs.primary),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _AiConclusionCard extends StatelessWidget {
  const _AiConclusionCard({
    required this.candidate,
    required this.expanded,
    required this.onToggle,
    required this.onTapCitation,
  });

  final RecruitingCandidateCard candidate;
  final bool expanded;
  final VoidCallback onToggle;
  final void Function(int index) onTapCitation;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final warnBg = isDark ? const Color(0x26F5A524) : const Color(0xFFFEF4E2);
    final warnFg = isDark ? const Color(0xFFFCD34D) : const Color(0xFF9A5B06);
    final hasDetails = candidate.evidence.isNotEmpty || candidate.gaps.isNotEmpty || (candidate.sourceEvidence ?? '').isNotEmpty;

    return Card(
      clipBehavior: Clip.antiAlias,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          InkWell(
            onTap: hasDetails ? onToggle : null,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Icon(Icons.auto_awesome_rounded, size: 15, color: cs.primary),
                      const SizedBox(width: 6),
                      Expanded(
                        child: Text(
                          l.detailAiSectionTitle,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: cs.primary),
                        ),
                      ),
                      if (hasDetails) ...[
                        const SizedBox(width: 6),
                        Text(
                          expanded ? l.detailCollapseEvidence : l.detailExpandEvidence(candidate.evidence.length),
                          style: TextStyle(fontSize: 11.5, color: cs.onSurfaceVariant),
                        ),
                      ],
                    ],
                  ),
                  const SizedBox(height: 6),
                  Text(
                    candidate.summary.isNotEmpty ? candidate.summary : l.detailNoAiSummary,
                    style: TextStyle(fontSize: 13.5, height: 1.5, color: cs.onSurface),
                  ),
                ],
              ),
            ),
          ),
          if (expanded && hasDetails) ...[
            Divider(height: 1, color: cs.outlineVariant),
            Padding(
              padding: const EdgeInsets.fromLTRB(14, 11, 14, 13),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  for (var i = 0; i < candidate.evidence.length; i++) ...[
                    Container(
                      margin: const EdgeInsets.only(bottom: 8),
                      padding: const EdgeInsets.all(10),
                      decoration: BoxDecoration(
                        color: cs.surfaceContainerLow,
                        borderRadius: BorderRadius.circular(10),
                        border: Border.all(color: cs.outlineVariant),
                      ),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Row(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              InkWell(
                                borderRadius: BorderRadius.circular(5),
                                onTap: () => onTapCitation(i),
                                child: Container(
                                  padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                                  decoration: BoxDecoration(
                                    color: cs.primaryContainer,
                                    borderRadius: BorderRadius.circular(5),
                                  ),
                                  child: Text(
                                    '[${i + 1}]',
                                    style: TextStyle(
                                      fontSize: 11,
                                      fontWeight: FontWeight.w700,
                                      color: cs.onPrimaryContainer,
                                      fontFeatures: const [FontFeature.tabularFigures()],
                                    ),
                                  ),
                                ),
                              ),
                              const SizedBox(width: 7),
                              Expanded(
                                child: Text(
                                  candidate.evidence[i].claim,
                                  style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: cs.onSurface),
                                ),
                              ),
                            ],
                          ),
                          if (candidate.evidence[i].sourceQuote.isNotEmpty) ...[
                            const SizedBox(height: 5),
                            Container(
                              padding: const EdgeInsets.only(left: 8),
                              decoration: BoxDecoration(
                                border: Border(left: BorderSide(color: cs.primary, width: 2)),
                              ),
                              child: Text(
                                '“${candidate.evidence[i].sourceQuote}”',
                                style: TextStyle(fontSize: 12, color: cs.onSurfaceVariant, height: 1.45),
                              ),
                            ),
                          ],
                        ],
                      ),
                    ),
                  ],
                  for (final gap in candidate.gaps)
                    Container(
                      margin: const EdgeInsets.only(bottom: 6),
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                      decoration: BoxDecoration(color: warnBg, borderRadius: BorderRadius.circular(8)),
                      child: Text(l.detailGapPrefix(gap), style: TextStyle(fontSize: 12, color: warnFg)),
                    ),
                  if ((candidate.sourceEvidence ?? '').isNotEmpty)
                    Container(
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                      decoration: BoxDecoration(color: cs.surfaceContainer, borderRadius: BorderRadius.circular(8)),
                      child: Text(
                        candidate.sourceEvidence!,
                        style: TextStyle(fontSize: 11.5, color: cs.onSurfaceVariant),
                      ),
                    ),
                ],
              ),
            ),
          ],
        ],
      ),
    );
  }
}

class _ZhiyuScreeningResultCard extends StatelessWidget {
  const _ZhiyuScreeningResultCard({
    required this.candidate,
    required this.syncing,
    required this.degradedCode,
    required this.onRefresh,
    required this.onOpenBatch,
  });

  final RecruitingCandidateCard candidate;
  final bool syncing;
  final String? degradedCode;
  final VoidCallback onRefresh;
  final VoidCallback onOpenBatch;

  String _formatTime(String? iso) {
    if (iso == null || iso.trim().isEmpty) return '';
    final dt = DateTime.tryParse(iso)?.toLocal();
    if (dt == null) return '';
    final m = dt.month.toString().padLeft(2, '0');
    final d = dt.day.toString().padLeft(2, '0');
    final h = dt.hour.toString().padLeft(2, '0');
    final min = dt.minute.toString().padLeft(2, '0');
    return '$m-$d $h:$min';
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final snap = candidate.zhiyuScreening;
    final status = snap?.aggregatedStatus ?? 'pending';
    final (bg, fg, statusLabel) = zhiyuScreeningBadgeStyle(context, status);
    final reviewers = snap?.reviewers ?? const <ZhiyuReviewerFeedback>[];

    return Card(
      key: const Key('zhiyu_screening_result_card'),
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(kRadius)),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 10, 10, 12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Expanded(
                  child: Row(
                    children: [
                      Flexible(
                        child: Text(
                          l.recruitingZhiyuCardTitle,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: cs.onSurface),
                        ),
                      ),
                      const SizedBox(width: 8),
                      Flexible(
                        flex: 0,
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                          decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(6)),
                          child: Text(
                            statusLabel,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: fg),
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
                SizedBox(
                  width: 44,
                  height: 44,
                  child: IconButton(
                    key: const Key('zhiyu_card_refresh_btn'),
                    tooltip: l.recruitingZhiyuRefreshTooltip,
                    onPressed: syncing ? null : onRefresh,
                    icon: syncing
                        ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                        : Icon(Icons.refresh_rounded, size: 19, color: cs.onSurfaceVariant),
                  ),
                ),
              ],
            ),
            if (degradedCode != null && degradedCode!.isNotEmpty) ...[
              Container(
                margin: const EdgeInsets.only(bottom: 8, right: 4),
                padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                decoration: BoxDecoration(
                  color: Theme.of(context).brightness == Brightness.dark
                      ? const Color(0x24FBBF24)
                      : const Color(0x1AB45309),
                  borderRadius: BorderRadius.circular(8),
                ),
                child: Text(
                  degradedCode == 'ZHIYU_AUTH_REQUIRED'
                      ? l.recruitingZhiyuDegradedAuth
                      : l.recruitingZhiyuDegradedOffline,
                  style: TextStyle(
                    fontSize: 11.5,
                    color: Theme.of(context).brightness == Brightness.dark
                        ? const Color(0xFFFBBF24)
                        : const Color(0xFFB45309),
                  ),
                ),
              ),
            ],
            if (reviewers.isEmpty)
              Padding(
                padding: const EdgeInsets.only(right: 4, bottom: 4),
                child: Text(
                  (snap?.primaryNote ?? '').isNotEmpty
                      ? snap!.primaryNote!
                      : (status == 'pending' ? l.recruitingZhiyuPendingHint : l.recruitingZhiyuNoNote),
                  style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant, height: 1.45),
                ),
              )
            else
              Column(
                children: [
                  for (var i = 0; i < reviewers.length; i++) ...[
                    if (i > 0) Divider(height: 14, color: cs.outlineVariant.withValues(alpha: 0.5)),
                    _buildReviewerRow(context, reviewers[i], l, cs),
                  ],
                ],
              ),
            const SizedBox(height: 8),
            Align(
              alignment: Alignment.centerLeft,
              child: TextButton.icon(
                key: const Key('zhiyu_card_open_batch_btn'),
                style: TextButton.styleFrom(
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                  minimumSize: const Size(44, 36),
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                onPressed: onOpenBatch,
                icon: const Icon(Icons.open_in_new_rounded, size: 14),
                label: Text(
                  l.recruitingZhiyuOpenBatch,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildReviewerRow(
    BuildContext context,
    ZhiyuReviewerFeedback rev,
    AppLocalizations l,
    ColorScheme cs,
  ) {
    final (rBg, rFg, rLabel) = zhiyuScreeningBadgeStyle(context, rev.status);
    final timeStr = _formatTime(rev.updatedAt);
    final noteText = (rev.note ?? '').trim();
    return Padding(
      padding: const EdgeInsets.only(right: 4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Flexible(
                child: Text(
                  rev.reviewerName,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: cs.onSurface),
                ),
              ),
              const SizedBox(width: 6),
              Flexible(
                flex: 0,
                child: Container(
                  padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
                  decoration: BoxDecoration(color: rBg, borderRadius: BorderRadius.circular(5)),
                  child: Text(
                    rLabel,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w600, color: rFg),
                  ),
                ),
              ),
              const Spacer(),
              if (timeStr.isNotEmpty)
                Text(
                  timeStr,
                  maxLines: 1,
                  style: TextStyle(
                    fontSize: 11,
                    color: cs.onSurfaceVariant,
                    fontFeatures: const [FontFeature.tabularFigures()],
                  ),
                ),
            ],
          ),
          const SizedBox(height: 4),
          Text(
            noteText.isNotEmpty ? noteText : l.recruitingZhiyuNoNote,
            style: TextStyle(
              fontSize: 12.5,
              color: noteText.isNotEmpty ? cs.onSurface : cs.onSurfaceVariant,
              height: 1.45,
            ),
          ),
        ],
      ),
    );
  }
}

class _OnlineResumeCard extends StatelessWidget {
  const _OnlineResumeCard({
    required this.candidate,
    required this.originalResume,
    required this.rawResumeText,
    required this.evidence,
    required this.highlightedEvidenceIdx,
    required this.citeKeys,
  });

  final RecruitingCandidateCard candidate;
  final ArchivedOriginalResume? originalResume;
  final String rawResumeText;
  final List<CandidateEvidence> evidence;
  final int? highlightedEvidenceIdx;
  final Map<int, GlobalKey> citeKeys;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final structured = originalResume?.structured;
    final hasStructured = structured != null && structured.hasStructuredSections;

    final base = structured?.baseInfo;
    final profileParts = <String>[
      if ((base?.sex ?? '').isNotEmpty) base!.sex!,
      if ((base?.age ?? '').isNotEmpty) base!.age!,
      if ((base?.workYears ?? candidate.experienceYears ?? '').isNotEmpty)
        (base?.workYears ?? candidate.experienceYears!),
    ];
    final cityStatus = <String>[
      if ((base?.city ?? candidate.city ?? '').isNotEmpty) (base?.city ?? candidate.city!),
      if ((base?.workStatus ?? '').isNotEmpty) base!.workStatus!,
    ];
    final companyText = base?.company ?? candidate.company ?? l.detailNotProvided;
    final titleSalary = <String>[
      if ((base?.title ?? candidate.currentTitle ?? '').isNotEmpty) (base?.title ?? candidate.currentTitle!),
      if ((base?.salary ?? candidate.salary ?? '').isNotEmpty) (base?.salary ?? candidate.salary!),
    ];

    return Card(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(15, 15, 15, 16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            _ResumeSectionHeader(
              title: l.resumeSectionBasic,
              trailing: hasStructured ? l.resumeStructuredBadge : l.resumePlainTextBadge,
            ),
            const SizedBox(height: 8),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Expanded(
                  child: _KvCell(
                    label: l.resumeFieldProfile,
                    value: profileParts.isEmpty ? l.detailNotProvided : profileParts.join(' · '),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: _KvCell(
                    label: l.resumeFieldCityStatus,
                    value: cityStatus.isEmpty ? l.detailNotProvided : cityStatus.join(' · '),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 8),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Expanded(child: _KvCell(label: l.resumeFieldCompany, value: companyText)),
                const SizedBox(width: 12),
                Expanded(
                  child: _KvCell(
                    label: l.resumeFieldTitleSalary,
                    value: titleSalary.isEmpty ? l.detailNotProvided : titleSalary.join(' · '),
                  ),
                ),
              ],
            ),
            if (structured != null && (structured.jobWants.isNotEmpty || (structured.intentionSummary ?? '').isNotEmpty)) ...[
              const SizedBox(height: 10),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                decoration: BoxDecoration(
                  color: cs.surfaceContainerLow,
                  borderRadius: BorderRadius.circular(9),
                ),
                child: Text(
                  '${l.resumeFieldJobWant}${structured.intentionSummary ?? structured.jobWants.map((w) => w.formattedLine).where((s) => s.isNotEmpty).join('；')}',
                  style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant, height: 1.45),
                ),
              ),
            ],

            if (hasStructured) ...[
              if (structured.eduExperiences.isNotEmpty) ...[
                const SizedBox(height: 16),
                _ResumeSectionHeader(title: l.resumeSectionEducation, trailing: '${structured.eduExperiences.length}'),
                for (var i = 0; i < structured.eduExperiences.length; i++)
                  _EduBlock(item: structured.eduExperiences[i], showDivider: i > 0),
              ],
              if (structured.workExperiences.isNotEmpty) ...[
                const SizedBox(height: 16),
                _ResumeSectionHeader(title: l.resumeSectionWork, trailing: l.resumeFullTextHint),
                for (var i = 0; i < structured.workExperiences.length; i++)
                  _WorkBlock(
                    item: structured.workExperiences[i],
                    showDivider: i > 0,
                    evidence: evidence,
                    highlightedIdx: highlightedEvidenceIdx,
                    citeKeys: citeKeys,
                  ),
              ],
              if (structured.projectExperiences.isNotEmpty) ...[
                const SizedBox(height: 16),
                _ResumeSectionHeader(title: l.resumeSectionProjects),
                for (var i = 0; i < structured.projectExperiences.length; i++)
                  _ProjectBlock(
                    item: structured.projectExperiences[i],
                    showDivider: i > 0,
                    evidence: evidence,
                    highlightedIdx: highlightedEvidenceIdx,
                    citeKeys: citeKeys,
                  ),
              ],
              if (structured.tags.isNotEmpty ||
                  structured.languages.isNotEmpty ||
                  structured.credentialNames.isNotEmpty ||
                  (structured.selfDescr ?? '').isNotEmpty ||
                  (structured.additionalInfo ?? '').isNotEmpty) ...[
                const SizedBox(height: 16),
                _ResumeSectionHeader(title: l.resumeSectionSkillsSelf),
                const SizedBox(height: 8),
                if (structured.tags.isNotEmpty || structured.languages.isNotEmpty || structured.credentialNames.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 8),
                    child: Wrap(
                      spacing: 6,
                      runSpacing: 6,
                      children: [
                        for (final sk in [...structured.tags, ...structured.languages, ...structured.credentialNames])
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 3),
                            decoration: BoxDecoration(
                              color: cs.surfaceContainer,
                              borderRadius: BorderRadius.circular(999),
                            ),
                            child: Text(sk, style: TextStyle(fontSize: 12, color: cs.onSurfaceVariant)),
                          ),
                      ],
                    ),
                  ),
                if ((structured.selfDescr ?? '').isNotEmpty)
                  _HighlightableResumeText(
                    text: structured.selfDescr!,
                    evidence: evidence,
                    highlightedIdx: highlightedEvidenceIdx,
                    citeKeys: citeKeys,
                  ),
                if ((structured.additionalInfo ?? '').isNotEmpty) ...[
                  const SizedBox(height: 8),
                  _HighlightableResumeText(
                    text: structured.additionalInfo!,
                    evidence: evidence,
                    highlightedIdx: highlightedEvidenceIdx,
                    citeKeys: citeKeys,
                  ),
                ],
              ],
            ] else if (originalResume != null && originalResume!.sections.isNotEmpty) ...[
              for (final sec in originalResume!.sections) ...[
                const SizedBox(height: 14),
                _ResumeSectionHeader(title: sec.title),
                const SizedBox(height: 6),
                _HighlightableResumeText(
                  text: sec.text,
                  evidence: evidence,
                  highlightedIdx: highlightedEvidenceIdx,
                  citeKeys: citeKeys,
                ),
              ],
            ] else ...[
              const SizedBox(height: 14),
              _ResumeSectionHeader(title: l.resumeSectionRawText),
              const SizedBox(height: 6),
              _HighlightableResumeText(
                text: rawResumeText.isNotEmpty
                    ? rawResumeText
                    : (candidate.summary.isNotEmpty ? candidate.summary : l.resumeNoOnlineContent),
                evidence: evidence,
                highlightedIdx: highlightedEvidenceIdx,
                citeKeys: citeKeys,
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class _ResumeSectionHeader extends StatelessWidget {
  const _ResumeSectionHeader({required this.title, this.trailing});

  final String title;
  final String? trailing;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Container(
      padding: const EdgeInsets.only(bottom: 7),
      decoration: BoxDecoration(border: Border(bottom: BorderSide(color: cs.outlineVariant))),
      child: Row(
        children: [
          Expanded(
            child: Text(
              title,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w700, color: cs.onSurface),
            ),
          ),
          if (trailing != null && trailing!.isNotEmpty) ...[
            const SizedBox(width: 8),
            Flexible(
              flex: 0,
              child: Text(
                trailing!,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(fontSize: 11, color: cs.outline),
              ),
            ),
          ],
        ],
      ),
    );
  }
}

class _KvCell extends StatelessWidget {
  const _KvCell({required this.label, required this.value});
  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(label, style: TextStyle(fontSize: 11.5, color: cs.outline)),
        const SizedBox(height: 2),
        Text(value, style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: cs.onSurface)),
      ],
    );
  }
}

class _EduBlock extends StatelessWidget {
  const _EduBlock({required this.item, required this.showDivider});
  final OriginalResumeEduItem item;
  final bool showDivider;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final detail = [
      if ((item.major ?? '').isNotEmpty) item.major!,
      if ((item.degree ?? '').isNotEmpty) item.degree!,
      if (item.isFullTime == true) '统招',
    ].join(' · ');

    return Container(
      margin: EdgeInsets.only(top: showDivider ? 11 : 8),
      padding: EdgeInsets.only(top: showDivider ? 11 : 0),
      decoration: showDivider ? BoxDecoration(border: Border(top: BorderSide(color: cs.outlineVariant, width: 0.5))) : null,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(item.school, style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600, color: cs.onSurface)),
          const SizedBox(height: 3),
          Row(
            children: [
              Expanded(child: Text(detail, style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant))),
              if ((item.period ?? '').isNotEmpty)
                Text(
                  item.period!,
                  style: TextStyle(
                    fontSize: 12,
                    color: cs.onSurfaceVariant,
                    fontFeatures: const [FontFeature.tabularFigures()],
                  ),
                ),
            ],
          ),
        ],
      ),
    );
  }
}

class _WorkBlock extends StatelessWidget {
  const _WorkBlock({
    required this.item,
    required this.showDivider,
    required this.evidence,
    required this.highlightedIdx,
    required this.citeKeys,
  });

  final OriginalResumeWorkItem item;
  final bool showDivider;
  final List<CandidateEvidence> evidence;
  final int? highlightedIdx;
  final Map<int, GlobalKey> citeKeys;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Container(
      margin: EdgeInsets.only(top: showDivider ? 12 : 8),
      padding: EdgeInsets.only(top: showDivider ? 12 : 0),
      decoration: showDivider ? BoxDecoration(border: Border(top: BorderSide(color: cs.outlineVariant, width: 0.5))) : null,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(item.company, style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600, color: cs.onSurface)),
          const SizedBox(height: 3),
          Row(
            children: [
              Expanded(
                child: Text(item.title ?? '', style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant)),
              ),
              if ((item.period ?? '').isNotEmpty)
                Text(
                  item.period!,
                  style: TextStyle(
                    fontSize: 12,
                    color: cs.onSurfaceVariant,
                    fontFeatures: const [FontFeature.tabularFigures()],
                  ),
                ),
            ],
          ),
          if (item.duty.isNotEmpty) ...[
            const SizedBox(height: 5),
            _HighlightableResumeText(
              text: item.duty,
              evidence: evidence,
              highlightedIdx: highlightedIdx,
              citeKeys: citeKeys,
            ),
          ],
        ],
      ),
    );
  }
}

class _ProjectBlock extends StatelessWidget {
  const _ProjectBlock({
    required this.item,
    required this.showDivider,
    required this.evidence,
    required this.highlightedIdx,
    required this.citeKeys,
  });

  final OriginalResumeProjectItem item;
  final bool showDivider;
  final List<CandidateEvidence> evidence;
  final int? highlightedIdx;
  final Map<int, GlobalKey> citeKeys;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final bodyParts = <String>[
      if (item.descr.isNotEmpty) item.descr,
      if ((item.duty ?? '').isNotEmpty) item.duty!,
      if ((item.achievement ?? '').isNotEmpty) item.achievement!,
    ];
    return Container(
      margin: EdgeInsets.only(top: showDivider ? 12 : 8),
      padding: EdgeInsets.only(top: showDivider ? 12 : 0),
      decoration: showDivider ? BoxDecoration(border: Border(top: BorderSide(color: cs.outlineVariant, width: 0.5))) : null,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(item.name, style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600, color: cs.onSurface)),
          if ((item.role ?? '').isNotEmpty || (item.period ?? '').isNotEmpty) ...[
            const SizedBox(height: 3),
            Row(
              children: [
                Expanded(child: Text(item.role ?? item.company ?? '', style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant))),
                if ((item.period ?? '').isNotEmpty)
                  Text(
                    item.period!,
                    style: TextStyle(
                      fontSize: 12,
                      color: cs.onSurfaceVariant,
                      fontFeatures: const [FontFeature.tabularFigures()],
                    ),
                  ),
              ],
            ),
          ],
          if (bodyParts.isNotEmpty) ...[
            const SizedBox(height: 5),
            _HighlightableResumeText(
              text: bodyParts.join('\n'),
              evidence: evidence,
              highlightedIdx: highlightedIdx,
              citeKeys: citeKeys,
            ),
          ],
        ],
      ),
    );
  }
}

/// Renders resume prose and highlights any matching AI evidence quote when tapped.
class _HighlightableResumeText extends StatelessWidget {
  const _HighlightableResumeText({
    required this.text,
    required this.evidence,
    required this.highlightedIdx,
    required this.citeKeys,
  });

  final String text;
  final List<CandidateEvidence> evidence;
  final int? highlightedIdx;
  final Map<int, GlobalKey> citeKeys;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final baseStyle = TextStyle(fontSize: 14, height: 1.65, color: cs.onSurface);

    // Find first matching evidence quote inside this paragraph.
    int? matchedIdx;
    int matchStart = -1;
    String matchQuote = '';
    for (var i = 0; i < evidence.length; i++) {
      final q = evidence[i].sourceQuote.trim();
      if (q.length < 4) continue;
      final pos = text.indexOf(q);
      if (pos >= 0) {
        // Prefer currently selected evidence index if multiple match the same paragraph.
        if (matchedIdx == null || i == highlightedIdx) {
          matchedIdx = i;
          matchStart = pos;
          matchQuote = q;
          if (i == highlightedIdx) break;
        }
      }
    }

    if (matchedIdx == null || matchStart < 0) {
      return Text(text, style: baseStyle);
    }

    final key = citeKeys.putIfAbsent(matchedIdx, () => GlobalKey());
    final active = highlightedIdx == matchedIdx;
    final highlightBg = active
        ? (isDark ? const Color(0x3D6E86FF) : const Color(0x294D6BFE))
        : Colors.transparent;

    return Container(
      key: key,
      decoration: active
          ? BoxDecoration(
              color: highlightBg,
              borderRadius: BorderRadius.circular(6),
              border: Border.all(color: cs.primary.withValues(alpha: 0.45)),
            )
          : null,
      padding: active ? const EdgeInsets.symmetric(horizontal: 4, vertical: 2) : EdgeInsets.zero,
      child: Text.rich(
        TextSpan(
          style: baseStyle,
          children: [
            if (matchStart > 0) TextSpan(text: text.substring(0, matchStart)),
            TextSpan(
              text: matchQuote,
              style: active ? baseStyle.copyWith(fontWeight: FontWeight.w600, color: cs.onSurface) : baseStyle,
            ),
            if (matchStart + matchQuote.length < text.length)
              TextSpan(text: text.substring(matchStart + matchQuote.length)),
          ],
        ),
      ),
    );
  }
}

class _BottomCalibrationDock extends StatelessWidget {
  const _BottomCalibrationDock({
    required this.candidate,
    required this.submittingAgree,
    required this.onAgree,
    required this.onReject,
    required this.onRescue,
    required this.onPush,
  });

  final RecruitingCandidateCard candidate;
  final bool submittingAgree;
  final VoidCallback onAgree;
  final VoidCallback onReject;
  final VoidCallback onRescue;
  final VoidCallback onPush;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final successBg = isDark ? const Color(0x2434D399) : const Color(0xFFE7F7EE);
    final successFg = isDark ? const Color(0xFF6EE7B7) : const Color(0xFF15733D);
    final warnBg = isDark ? const Color(0x26F5A524) : const Color(0xFFFEF4E2);
    final warnFg = isDark ? const Color(0xFFFCD34D) : const Color(0xFF9A5B06);

    final zh = Localizations.localeOf(context).languageCode == 'zh';
    final isUnrated = candidate.isUnrated;
    final isAiReject = candidate.isAiRejected;
    final agreeActive = candidate.isAligned;
    final rejectActive = candidate.isRejectedByHuman;
    final rescueActive = candidate.isRescued;

    Color pushBg;
    Color pushFg;
    String pushLabel;
    if (candidate.pushState.isUnknownLocked) {
      pushBg = warnBg;
      pushFg = warnFg;
      pushLabel = l.dockPushUnknown;
    } else if (candidate.pushState.isAutoPushed) {
      pushBg = successBg;
      pushFg = successFg;
      pushLabel = zh ? '已自动推知遇' : 'Auto-pushed';
    } else if (candidate.pushState.isSucceeded) {
      pushBg = successBg;
      pushFg = successFg;
      pushLabel = l.dockPushOpenBatch;
    } else if (candidate.pushState.isAutoPushFailed && candidate.attachment.hasVerifiedOriginal) {
      pushBg = warnBg;
      pushFg = warnFg;
      pushLabel = zh ? '自动推失败·重试' : 'Retry push';
    } else if (candidate.attachment.hasVerifiedOriginal) {
      pushBg = cs.primary;
      pushFg = cs.onPrimary;
      pushLabel = l.dockPushReady;
    } else {
      pushBg = cs.surfaceContainerHigh;
      pushFg = cs.outline;
      pushLabel = l.dockPushLocked;
    }

    return Container(
      decoration: BoxDecoration(
        color: cs.surfaceContainerLowest,
        border: Border(top: BorderSide(color: cs.outlineVariant, width: 0.5)),
      ),
      child: SafeArea(
        top: false,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
          child: Row(
            children: [
              Expanded(
                flex: 10,
                child: _DockActionButton(
                  key: const Key('dock_agree_btn'),
                  label: isUnrated
                      ? (zh ? '✓ 合适' : '✓ Suitable')
                      : (isAiReject ? l.dockAgreeAi : l.dockAgree),
                  background: agreeActive ? successBg : cs.surfaceContainer,
                  foreground: agreeActive ? successFg : cs.onSurface,
                  borderColor: agreeActive ? successFg.withValues(alpha: 0.35) : cs.outlineVariant,
                  busy: submittingAgree,
                  onTap: onAgree,
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                flex: 10,
                child: isAiReject
                    ? _DockActionButton(
                        key: const Key('dock_rescue_btn'),
                        label: l.dockRescue,
                        background: rescueActive ? cs.primaryContainer : cs.surfaceContainer,
                        foreground: rescueActive ? cs.onPrimaryContainer : cs.onSurface,
                        borderColor: rescueActive ? cs.primary.withValues(alpha: 0.35) : cs.outlineVariant,
                        onTap: onRescue,
                      )
                    : _DockActionButton(
                        key: const Key('dock_reject_btn'),
                        label: l.dockReject,
                        background: rejectActive ? cs.errorContainer : cs.surfaceContainer,
                        foreground: rejectActive ? cs.onErrorContainer : cs.onSurface,
                        borderColor: rejectActive ? cs.error.withValues(alpha: 0.35) : cs.outlineVariant,
                        onTap: onReject,
                      ),
              ),
              const SizedBox(width: 8),
              Expanded(
                flex: 12,
                child: _DockActionButton(
                  key: const Key('dock_push_btn'),
                  label: pushLabel,
                  background: pushBg,
                  foreground: pushFg,
                  onTap: onPush,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _DockActionButton extends StatelessWidget {
  const _DockActionButton({
    super.key,
    required this.label,
    required this.background,
    required this.foreground,
    required this.onTap,
    this.borderColor,
    this.busy = false,
  });

  final String label;
  final Color background;
  final Color foreground;
  final Color? borderColor;
  final bool busy;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Material(
      color: background,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(kRadius),
        side: borderColor != null ? BorderSide(color: borderColor!) : BorderSide.none,
      ),
      child: InkWell(
        borderRadius: BorderRadius.circular(kRadius),
        onTap: busy ? null : onTap,
        child: Container(
          height: 44,
          padding: const EdgeInsets.symmetric(horizontal: 6),
          alignment: Alignment.center,
          child: busy
              ? SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2, color: foreground))
              : Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: foreground),
                ),
        ),
      ),
    );
  }
}
