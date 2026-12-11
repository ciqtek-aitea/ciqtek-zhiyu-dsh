import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../auth/oneid_auth.dart';
import '../core/clock.dart';
import '../core/pdf_renderer.dart';
import '../core/recruiting_models.dart';
import '../core/resume_cache_manager.dart';
import '../l10n/app_localizations.dart';
import '../state/providers.dart';
import '../state/recruiting_state.dart';
import 'attachment_reader_controller.dart';
import 'embedded_attachment_reader.dart';

/// Screen 4: Standalone zero-leak original resume viewer (PDF / Image / Word fallback).
///
/// Shares [AttachmentReaderController] and [EmbeddedAttachmentReader] with [CandidateResumePage].
/// Security redlines:
/// - Strictly NO system Share, Save, AirDrop, Download-to-Gallery, or Open-In-External-App buttons.
/// - Streams into private sandbox cache with ETag/304 fast reopen and 30 MiB ceiling.
/// - Renders diagonal employee+date watermark (`IgnorePointer`).
/// - Covers screen immediately with solid privacy curtain on `inactive`/`paused` to block app-switcher snapshots.
class ResumeAttachmentViewerPage extends ConsumerStatefulWidget {
  const ResumeAttachmentViewerPage({
    super.key,
    required this.candidate,
  });

  final RecruitingCandidateCard candidate;

  @override
  ConsumerState<ResumeAttachmentViewerPage> createState() => _ResumeAttachmentViewerPageState();
}

class _ResumeAttachmentViewerPageState extends ConsumerState<ResumeAttachmentViewerPage> {
  final TransformationController _transformCtrl = TransformationController();
  late final AppLifecycleListener _lifecycle;
  late final AttachmentReaderController _readerCtrl;

  int _zoomPercent = 100;
  bool _privacyCurtain = false;

  bool get _isWord => widget.candidate.attachment.displayKind == AttachmentDisplayKind.word;

  @override
  void initState() {
    super.initState();
    _readerCtrl = AttachmentReaderController(
      pdfRenderer: ref.read(pdfPageRendererProvider),
    )..addListener(_onReaderChanged);
    _lifecycle = AppLifecycleListener(
      onInactive: _showCurtain,
      onHide: _showCurtain,
      onPause: _showCurtain,
      onResume: _onResumed,
    );
    unawaited(_startDownload());
  }

  void _onReaderChanged() {
    if (!mounted) return;
    if (_readerCtrl.cancelledByUser) {
      Navigator.of(context).maybePop();
      return;
    }
    setState(() {});
  }

  void _showCurtain() {
    if (!mounted || _privacyCurtain) return;
    setState(() => _privacyCurtain = true);
  }

  Future<void> _onResumed() async {
    if (!mounted) return;
    final purged = await ref.read(resumeCacheManagerProvider).onAppResumed();
    if (!mounted) return;
    setState(() => _privacyCurtain = false);
    if (purged && !_isWord) {
      await _readerCtrl.releaseCurrentDocument(clearCachedFile: true);
      if (mounted) {
        unawaited(_startDownload(forceReload: true));
      }
    }
  }

  Future<void> _startDownload({bool forceReload = false}) async {
    final api = ref.read(recruitingApiProvider);
    final actorSub = ref.read(oneIdAuthProvider).user?.sub ?? 'local';
    final computerId = ref.read(computersProvider).value?.activeId ?? 'default';
    await _readerCtrl.loadCandidate(
      candidate: widget.candidate,
      api: api,
      actorSub: actorSub,
      computerId: computerId,
      droppedErrorMessage: '连接已断开',
      downloadFailedFallback: '原件加载失败',
      forceReload: forceReload,
    );
  }

  void _stepZoom(int delta) {
    final next = (_zoomPercent + delta).clamp(75, 300);
    if (next == _zoomPercent) return;
    setState(() => _zoomPercent = next);
    final s = next / 100.0;
    _transformCtrl.value = Matrix4.diagonal3Values(s, s, 1.0);
  }

  String _watermarkLabel(BuildContext context) {
    final userName = ref.watch(oneIdAuthProvider).user?.name ?? AppLocalizations.of(context).viewerWatermarkDefaultUser;
    final now = appNow();
    final y = now.year.toString().padLeft(4, '0');
    final m = now.month.toString().padLeft(2, '0');
    final d = now.day.toString().padLeft(2, '0');
    return '$userName · $y-$m-$d';
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    _readerCtrl.removeListener(_onReaderChanged);
    _readerCtrl.dispose();
    _transformCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final att = widget.candidate.attachment;
    final canZoom = _readerCtrl.hasRenderableContent;
    final watermarkText = _watermarkLabel(context);

    return Scaffold(
      backgroundColor: const Color(0xFF0B0D11),
      body: Stack(
        children: [
          SafeArea(
            child: Column(
              children: [
                // Top Bar: Close + Filename / Page Counter + Zoom Controls (ZERO Share / Export / Save buttons!)
                Container(
                  padding: const EdgeInsets.fromLTRB(12, 8, 12, 10),
                  decoration: const BoxDecoration(
                    color: Color(0xF0101218),
                    border: Border(bottom: BorderSide(color: Color(0x18FFFFFF))),
                  ),
                  child: Row(
                    children: [
                      _ViewerIconButton(
                        tooltip: l.close,
                        icon: Icons.close_rounded,
                        onTap: () => Navigator.of(context).maybePop(),
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Text(
                              att.filename ?? widget.candidate.name,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(color: Color(0xFFF2F4F8), fontSize: 13.5, fontWeight: FontWeight.w600),
                            ),
                            const SizedBox(height: 2),
                            Row(
                              children: [
                                Text(
                                  _isWord
                                      ? l.viewerWordProtectLabel
                                      : l.viewerPageIndicator(_readerCtrl.currentPage, _readerCtrl.totalPages),
                                  style: const TextStyle(
                                    color: Color(0xFF9CA3AF),
                                    fontSize: 11,
                                    fontFeatures: [FontFeature.tabularFigures()],
                                  ),
                                ),
                                if (att.formattedSize.isNotEmpty) ...[
                                  const Text(' · ', style: TextStyle(color: Color(0xFF9CA3AF), fontSize: 11)),
                                  Text(att.formattedSize, style: const TextStyle(color: Color(0xFF9CA3AF), fontSize: 11)),
                                ],
                                if (_readerCtrl.fromCache304) ...[
                                  const Text(' · ', style: TextStyle(color: Color(0xFF9CA3AF), fontSize: 11)),
                                  Text(
                                    l.viewerCache304Badge,
                                    style: const TextStyle(color: Color(0xFF6EE7B7), fontSize: 11, fontWeight: FontWeight.w600),
                                  ),
                                ],
                              ],
                            ),
                          ],
                        ),
                      ),
                      if (canZoom) ...[
                        const SizedBox(width: 6),
                        _ViewerTextButton(
                          key: const Key('viewer_zoom_out'),
                          label: '−',
                          onTap: () => _stepZoom(-25),
                        ),
                        const SizedBox(width: 4),
                        SizedBox(
                          width: 38,
                          child: Text(
                            '$_zoomPercent%',
                            textAlign: TextAlign.center,
                            style: const TextStyle(
                              color: Color(0xFFF2F4F8),
                              fontSize: 11.5,
                              fontWeight: FontWeight.w600,
                              fontFeatures: [FontFeature.tabularFigures()],
                            ),
                          ),
                        ),
                        const SizedBox(width: 4),
                        _ViewerTextButton(
                          key: const Key('viewer_zoom_in'),
                          label: '+',
                          onTap: () => _stepZoom(25),
                        ),
                      ],
                    ],
                  ),
                ),

                // Main Reader Surface (shared with CandidateResumePage embedded reader)
                Expanded(
                  child: EmbeddedAttachmentReader(
                    controller: _readerCtrl,
                    candidate: widget.candidate,
                    watermarkText: watermarkText,
                    transformController: _transformCtrl,
                    showSecurityStrip: true,
                    showFloatingControls: false,
                    onZoomPercentChanged: (pct) {
                      if (mounted && pct != _zoomPercent) {
                        setState(() => _zoomPercent = pct);
                      }
                    },
                    onRetry: () => unawaited(_startDownload(forceReload: true)),
                    onCancelOrFallback: () => Navigator.of(context).maybePop(),
                  ),
                ),
              ],
            ),
          ),

          // Solid privacy curtain when app transitions to inactive/paused (app switcher protection)
          if (_privacyCurtain)
            Positioned.fill(
              key: const Key('resume_privacy_curtain'),
              child: ResumePrivacyCurtainOverlay(label: l.viewerPrivacyCurtainText),
            ),
        ],
      ),
    );
  }
}

class _ViewerIconButton extends StatelessWidget {
  const _ViewerIconButton({required this.tooltip, required this.icon, required this.onTap});

  final String tooltip;
  final IconData icon;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Tooltip(
      message: tooltip,
      child: InkWell(
        borderRadius: BorderRadius.circular(8),
        onTap: onTap,
        child: Container(
          width: 32,
          height: 32,
          decoration: BoxDecoration(
            color: const Color(0x1AFFFFFF),
            borderRadius: BorderRadius.circular(8),
          ),
          child: Icon(icon, size: 18, color: Colors.white),
        ),
      ),
    );
  }
}

class _ViewerTextButton extends StatelessWidget {
  const _ViewerTextButton({super.key, required this.label, required this.onTap});

  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      borderRadius: BorderRadius.circular(8),
      onTap: onTap,
      child: Container(
        width: 30,
        height: 30,
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color: const Color(0x1AFFFFFF),
          borderRadius: BorderRadius.circular(8),
        ),
        child: Text(label, style: const TextStyle(color: Colors.white, fontSize: 15, fontWeight: FontWeight.w700)),
      ),
    );
  }
}
