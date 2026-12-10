import 'dart:async';
import 'dart:io';
import 'dart:math' as math;
import 'dart:typed_data';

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
import 'theme.dart';

/// Screen 4: Built-in zero-leak original resume viewer (PDF / Image / Word fallback).
///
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

class _ResumeAttachmentViewerPageState extends ConsumerState<ResumeAttachmentViewerPage>
    with SingleTickerProviderStateMixin {
  final ScrollController _scrollCtrl = ScrollController();
  final TransformationController _transformCtrl = TransformationController();
  late final AnimationController _zoomAnimCtrl;
  Animation<Matrix4>? _zoomAnim;
  Offset? _doubleTapLocalPosition;
  late final AppLifecycleListener _lifecycle;
  late final PdfPageRenderer _pdfRenderer;

  Completer<void>? _abortCompleter;
  CachedResumeFile? _cachedFile;
  PdfDocumentInfo? _pdfInfo;
  final Map<int, Future<Uint8List>> _pageFutures = {};

  bool _loading = false;
  int _receivedBytes = 0;
  int? _totalBytes;
  String? _errorMessage;
  bool _tooLarge = false;
  bool _fromCache304 = false;
  int _currentPage = 1;
  int _zoomPercent = 100;
  bool _privacyCurtain = false;

  bool get _isWord => widget.candidate.attachment.displayKind == AttachmentDisplayKind.word;
  bool get _isImage => widget.candidate.attachment.displayKind == AttachmentDisplayKind.image;

  @override
  void initState() {
    super.initState();
    _pdfRenderer = ref.read(pdfPageRendererProvider);
    _zoomAnimCtrl = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 200),
    )..addListener(() {
        final anim = _zoomAnim;
        if (anim != null) {
          _transformCtrl.value = anim.value;
        }
      });
    _lifecycle = AppLifecycleListener(
      onInactive: _showCurtain,
      onHide: _showCurtain,
      onPause: _showCurtain,
      onResume: _onResumed,
    );
    _scrollCtrl.addListener(_syncCurrentPageFromScroll);
    _transformCtrl.addListener(_syncZoomFromTransform);
    if (!_isWord) {
      unawaited(_startDownload());
    }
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
      await _closePdfHandle();
      setState(() {
        _cachedFile = null;
        _pdfInfo = null;
        _pageFutures.clear();
      });
      unawaited(_startDownload());
    }
  }

  Future<void> _closePdfHandle() async {
    final path = _cachedFile?.file.path;
    if (path != null && _pdfInfo != null) {
      await _pdfRenderer.close(path);
    }
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    if (_abortCompleter != null && !_abortCompleter!.isCompleted) {
      _abortCompleter!.complete();
    }
    unawaited(_closePdfHandle());
    _scrollCtrl.dispose();
    _zoomAnimCtrl.dispose();
    _transformCtrl.removeListener(_syncZoomFromTransform);
    _transformCtrl.dispose();
    super.dispose();
  }

  void _syncZoomFromTransform() {
    final pct = (_transformCtrl.value.getMaxScaleOnAxis() * 100).round().clamp(75, 400);
    if (pct != _zoomPercent && mounted) {
      setState(() => _zoomPercent = pct);
    }
  }

  void _syncCurrentPageFromScroll() {
    final info = _pdfInfo;
    if (info == null || info.pageCount <= 1 || !_scrollCtrl.hasClients) return;
    final maxScroll = _scrollCtrl.position.maxScrollExtent;
    if (maxScroll <= 0) return;
    final fraction = (_scrollCtrl.offset / maxScroll).clamp(0.0, 1.0);
    final page = (fraction * (info.pageCount - 1)).round() + 1;
    if (page != _currentPage && mounted) {
      setState(() => _currentPage = page);
    }
  }

  Future<void> _startDownload() async {
    final api = ref.read(recruitingApiProvider);
    if (api == null) {
      if (mounted) {
        setState(() {
          _loading = false;
          _errorMessage = AppLocalizations.of(context).errDropped;
        });
      }
      return;
    }
    final abort = Completer<void>();
    _abortCompleter = abort;
    setState(() {
      _loading = true;
      _receivedBytes = 0;
      _totalBytes = widget.candidate.attachment.sizeBytes;
      _errorMessage = null;
      _tooLarge = false;
      _fromCache304 = false;
    });

    final actorSub = ref.read(oneIdAuthProvider).user?.sub ?? 'local';
    final computerId = ref.read(computersProvider).value?.activeId ?? 'default';
    final sha = widget.candidate.attachment.sha256 ?? widget.candidate.uid;

    try {
      final cached = await api.downloadAttachment(
        actorSub: actorSub,
        computerId: computerId,
        uid: widget.candidate.uid,
        fileSha256: sha,
        platform: widget.candidate.platform,
        abort: abort.future,
        onProgress: (got, total) {
          if (!mounted) return;
          setState(() {
            _receivedBytes = got;
            if (total != null && total > 0) _totalBytes = total;
          });
        },
      );
      if (!mounted) return;

      PdfDocumentInfo? pdfInfo;
      if (!_isImage) {
        pdfInfo = await ref.read(pdfPageRendererProvider).open(cached.file.path);
      }
      if (!mounted) return;

      setState(() {
        _cachedFile = cached;
        _pdfInfo = pdfInfo;
        _pageFutures.clear();
        _fromCache304 = cached.fromCache304;
        _currentPage = 1;
        _loading = false;
      });
    } on ResumeCacheCancelledException {
      if (mounted) Navigator.of(context).maybePop();
    } on RecruitingApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _tooLarge = e.kind == RecruitingErrorKind.attachmentTooLarge;
        _errorMessage = e.message.isNotEmpty ? e.message : AppLocalizations.of(context).viewerDownloadFailed;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _errorMessage = '$e';
      });
    }
  }

  void _cancelDownload() {
    if (_abortCompleter != null && !_abortCompleter!.isCompleted) {
      _abortCompleter!.complete();
    }
    Navigator.of(context).maybePop();
  }

  void _stepZoom(int delta) {
    final next = (_zoomPercent + delta).clamp(75, 300);
    if (next == _zoomPercent) return;
    _zoomAnimCtrl.stop();
    setState(() => _zoomPercent = next);
    final s = next / 100.0;
    _transformCtrl.value = Matrix4.diagonal3Values(s, s, 1.0);
  }

  void _handleDoubleTap(Size viewportSize) {
    final Matrix4 target;
    if (_zoomPercent > 110) {
      target = Matrix4.identity();
    } else {
      const targetScale = 2.0;
      final tapPos = _doubleTapLocalPosition ?? Offset(viewportSize.width / 2, viewportSize.height / 2);
      final minTx = math.min(0.0, viewportSize.width * (1.0 - targetScale));
      final minTy = math.min(0.0, viewportSize.height * (1.0 - targetScale));
      final tx = (viewportSize.width / 2 - targetScale * tapPos.dx).clamp(minTx, 0.0);
      final ty = (viewportSize.height / 2 - targetScale * tapPos.dy).clamp(minTy, 0.0);
      target = Matrix4.diagonal3Values(targetScale, targetScale, 1.0)..setTranslationRaw(tx, ty, 0.0);
    }
    _zoomAnimCtrl.stop();
    _zoomAnim = Matrix4Tween(
      begin: _transformCtrl.value.clone(),
      end: target,
    ).animate(CurvedAnimation(parent: _zoomAnimCtrl, curve: Curves.easeOutCubic));
    unawaited(_zoomAnimCtrl.forward(from: 0));
  }

  Future<Uint8List> _renderPage(int index) {
    final path = _cachedFile!.file.path;
    return _pageFutures.putIfAbsent(
      index,
      () => ref.read(pdfPageRendererProvider).renderPage(path, index, scale: 2.5),
    );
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
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final att = widget.candidate.attachment;
    final totalPages = _isImage ? 1 : (_pdfInfo?.pageCount ?? 1);
    final canZoom = !_isWord && !_loading && _errorMessage == null && _cachedFile != null;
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
                                  _isWord ? l.viewerWordProtectLabel : l.viewerPageIndicator(_currentPage, totalPages),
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
                                if (_fromCache304) ...[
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

                // Security policy strip
                Container(
                  width: double.infinity,
                  padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 6),
                  decoration: const BoxDecoration(
                    color: Color(0x294D6BFE),
                    border: Border(bottom: BorderSide(color: Color(0x3D6E86FF))),
                  ),
                  child: Row(
                    children: [
                      const Icon(Icons.lock_rounded, size: 12, color: Color(0xFFC7D4FF)),
                      const SizedBox(width: 6),
                      Expanded(
                        child: Text(
                          l.viewerSecurityStrip,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(color: Color(0xFFC7D4FF), fontSize: 11),
                        ),
                      ),
                      const SizedBox(width: 8),
                      Text(
                        l.viewerCacheTtlBadge,
                        style: const TextStyle(color: Color(0xFFC7D4FF), fontSize: 10.5),
                      ),
                    ],
                  ),
                ),

                // Main Reader Surface
                Expanded(
                  child: Stack(
                    fit: StackFit.expand,
                    children: [
                      _buildBody(context, l),
                      if (canZoom)
                        IgnorePointer(
                          child: _DiagonalWatermarkOverlay(
                            key: const Key('resume_watermark_layer'),
                            text: watermarkText,
                          ),
                        ),
                    ],
                  ),
                ),
              ],
            ),
          ),

          // Solid privacy curtain when app transitions to inactive/paused (app switcher protection)
          if (_privacyCurtain)
            Positioned.fill(
              key: const Key('resume_privacy_curtain'),
              child: ColoredBox(
                color: const Color(0xFF0B0D11),
                child: Center(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      const Icon(Icons.shield_outlined, size: 42, color: Color(0xFF6E86FF)),
                      const SizedBox(height: 12),
                      Text(
                        l.viewerPrivacyCurtainText,
                        style: const TextStyle(color: Color(0xFFC7D4FF), fontSize: 14, fontWeight: FontWeight.w600),
                      ),
                    ],
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }

  Widget _buildBody(BuildContext context, AppLocalizations l) {
    final att = widget.candidate.attachment;

    if (_isWord) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: _DarkInfoPanel(
            icon: Icons.description_outlined,
            iconColor: const Color(0xFFF5A524),
            title: l.viewerWordUnsupportedTitle,
            body: l.viewerWordUnsupportedBody(att.filename ?? '', att.formattedSize),
            primaryLabel: l.viewerBackToOnlineResume,
            onPrimary: () => Navigator.of(context).maybePop(),
          ),
        ),
      );
    }

    if (_errorMessage != null) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: _DarkInfoPanel(
            icon: Icons.cloud_off_rounded,
            iconColor: const Color(0xFFFF6369),
            title: _tooLarge ? l.viewerTooLargeTitle : l.viewerDownloadFailed,
            body: _errorMessage!,
            primaryLabel: _tooLarge ? l.viewerBackToOnlineResume : l.viewerRetryDownload,
            onPrimary: _tooLarge ? () => Navigator.of(context).maybePop() : () => unawaited(_startDownload()),
            secondaryLabel: _tooLarge ? null : l.cancel,
            onSecondary: _tooLarge ? null : () => Navigator.of(context).maybePop(),
          ),
        ),
      );
    }

    if (_loading || _cachedFile == null) {
      final total = _totalBytes;
      final ratio = (total != null && total > 0) ? (_receivedBytes / total).clamp(0.0, 1.0) : null;
      final pct = ratio != null ? '${(ratio * 100).round()}%' : '';
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Container(
            padding: const EdgeInsets.all(22),
            decoration: BoxDecoration(
              color: const Color(0x10FFFFFF),
              borderRadius: BorderRadius.circular(16),
              border: Border.all(color: const Color(0x1AFFFFFF)),
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  l.viewerStreamingTitle,
                  style: const TextStyle(color: Color(0xFFF2F4F8), fontSize: 14.5, fontWeight: FontWeight.w600),
                ),
                const SizedBox(height: 14),
                ClipRRect(
                  borderRadius: BorderRadius.circular(999),
                  child: LinearProgressIndicator(
                    value: ratio,
                    minHeight: 6,
                    backgroundColor: const Color(0x24FFFFFF),
                    color: const Color(0xFF6E86FF),
                  ),
                ),
                const SizedBox(height: 10),
                Text(
                  pct.isNotEmpty
                      ? l.viewerStreamingProgress(pct, formatBytesLabel(_receivedBytes))
                      : formatBytesLabel(_receivedBytes),
                  style: const TextStyle(
                    color: Color(0xFF9CA3AF),
                    fontSize: 12,
                    fontFeatures: [FontFeature.tabularFigures()],
                  ),
                ),
                const SizedBox(height: 14),
                OutlinedButton(
                  style: OutlinedButton.styleFrom(
                    foregroundColor: Colors.white,
                    backgroundColor: const Color(0x14FFFFFF),
                    side: const BorderSide(color: Color(0x2EFFFFFF)),
                  ),
                  onPressed: _cancelDownload,
                  child: Text(l.viewerCancelDownload),
                ),
              ],
            ),
          ),
        ),
      );
    }

    if (_isImage) {
      return LayoutBuilder(
        builder: (context, constraints) => GestureDetector(
          key: const Key('viewer_double_tap_surface'),
          onDoubleTapDown: (details) => _doubleTapLocalPosition = details.localPosition,
          onDoubleTap: () => _handleDoubleTap(constraints.biggest),
          child: InteractiveViewer(
            transformationController: _transformCtrl,
            minScale: 0.75,
            maxScale: 4.0,
            child: Center(
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: Image.file(
                  File(_cachedFile!.file.path),
                  fit: BoxFit.contain,
                  errorBuilder: (_, _, _) => _DarkInfoPanel(
                    icon: Icons.broken_image_outlined,
                    iconColor: const Color(0xFFFF6369),
                    title: l.viewerRenderFailed,
                    body: l.viewerBackToOnlineResume,
                    primaryLabel: l.viewerBackToOnlineResume,
                    onPrimary: () => Navigator.of(context).maybePop(),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
    }

    final info = _pdfInfo!;
    return LayoutBuilder(
      builder: (context, constraints) => GestureDetector(
        key: const Key('viewer_double_tap_surface'),
        onDoubleTapDown: (details) => _doubleTapLocalPosition = details.localPosition,
        onDoubleTap: () => _handleDoubleTap(constraints.biggest),
        child: InteractiveViewer(
          transformationController: _transformCtrl,
          minScale: 0.75,
          maxScale: 3.5,
          child: ListView.builder(
            controller: _scrollCtrl,
            padding: const EdgeInsets.fromLTRB(8, 10, 8, 28),
            itemCount: info.pageCount,
            itemBuilder: (context, index) {
              final size = index < info.pages.length ? info.pages[index] : const PdfPageSize(width: 595, height: 842);
              return Padding(
                padding: const EdgeInsets.only(bottom: 14),
                child: ClipRRect(
                  borderRadius: BorderRadius.circular(6),
                  child: AspectRatio(
                    aspectRatio: size.aspectRatio.clamp(0.4, 2.2),
                    child: ColoredBox(
                      color: Colors.white,
                      child: FutureBuilder<Uint8List>(
                        future: _renderPage(index),
                        builder: (context, snap) {
                          if (snap.hasError) {
                            return Center(
                              child: Text(
                                l.viewerRenderFailed,
                                style: const TextStyle(color: Color(0xFF5E6470), fontSize: 13),
                              ),
                            );
                          }
                          final bytes = snap.data;
                          if (bytes == null) {
                            return const Center(child: CircularProgressIndicator(strokeWidth: 2));
                          }
                          return Image.memory(
                            bytes,
                            width: double.infinity,
                            fit: BoxFit.fill,
                            gaplessPlayback: true,
                          );
                        },
                      ),
                    ),
                  ),
                ),
              );
            },
          ),
        ),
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

class _DarkInfoPanel extends StatelessWidget {
  const _DarkInfoPanel({
    required this.icon,
    required this.iconColor,
    required this.title,
    required this.body,
    required this.primaryLabel,
    required this.onPrimary,
    this.secondaryLabel,
    this.onSecondary,
  });

  final IconData icon;
  final Color iconColor;
  final String title;
  final String body;
  final String primaryLabel;
  final VoidCallback onPrimary;
  final String? secondaryLabel;
  final VoidCallback? onSecondary;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.all(22),
      decoration: BoxDecoration(
        color: const Color(0x10FFFFFF),
        borderRadius: BorderRadius.circular(kRadius),
        border: Border.all(color: const Color(0x1AFFFFFF)),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 34, color: iconColor),
          const SizedBox(height: 12),
          Text(
            title,
            textAlign: TextAlign.center,
            style: const TextStyle(color: Color(0xFFF2F4F8), fontSize: 15.5, fontWeight: FontWeight.w700),
          ),
          const SizedBox(height: 8),
          Text(
            body,
            textAlign: TextAlign.center,
            style: const TextStyle(color: Color(0xFF9CA3AF), fontSize: 12.5, height: 1.55),
          ),
          const SizedBox(height: 16),
          Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              FilledButton(onPressed: onPrimary, child: Text(primaryLabel)),
              if (secondaryLabel != null) ...[
                const SizedBox(width: 8),
                OutlinedButton(
                  style: OutlinedButton.styleFrom(
                    foregroundColor: Colors.white,
                    backgroundColor: const Color(0x14FFFFFF),
                    side: const BorderSide(color: Color(0x2EFFFFFF)),
                  ),
                  onPressed: onSecondary,
                  child: Text(secondaryLabel!),
                ),
              ],
            ],
          ),
        ],
      ),
    );
  }
}

class _DiagonalWatermarkOverlay extends StatelessWidget {
  const _DiagonalWatermarkOverlay({super.key, required this.text});

  final String text;

  @override
  Widget build(BuildContext context) {
    return CustomPaint(
      painter: _WatermarkPainter(text),
      child: const SizedBox.expand(),
    );
  }
}

class _WatermarkPainter extends CustomPainter {
  _WatermarkPainter(this.text);

  final String text;

  @override
  void paint(Canvas canvas, Size size) {
    final tp = TextPainter(
      text: TextSpan(
        text: text,
        style: const TextStyle(
          color: Color(0x30788296),
          fontSize: 12,
          fontWeight: FontWeight.w600,
          letterSpacing: 0.6,
        ),
      ),
      textDirection: TextDirection.ltr,
    )..layout();

    canvas.save();
    canvas.clipRect(Offset.zero & size);
    const stepX = 210.0;
    const stepY = 120.0;
    for (double y = -size.height * 0.2; y < size.height * 1.2; y += stepY) {
      for (double x = -size.width * 0.2; x < size.width * 1.2; x += stepX) {
        canvas.save();
        canvas.translate(x, y);
        canvas.rotate(-math.pi / 4);
        tp.paint(canvas, Offset.zero);
        canvas.restore();
      }
    }
    canvas.restore();
  }

  @override
  bool shouldRepaint(covariant _WatermarkPainter oldDelegate) => oldDelegate.text != text;
}
