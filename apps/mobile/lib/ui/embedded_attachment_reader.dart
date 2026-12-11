import 'dart:async';
import 'dart:io';
import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';

import '../core/pdf_renderer.dart';
import '../core/recruiting_models.dart';
import '../l10n/app_localizations.dart';
import 'attachment_reader_controller.dart';
import 'theme.dart';

/// Shared zero-leak original resume reader surface used by BOTH:
/// - Embedded default attachment mode in [CandidateResumePage] (A3, 0 extra taps)
/// - Standalone dark viewer [ResumeAttachmentViewerPage]
///
/// Security invariants:
/// - Strictly ZERO Share, Save, Export, AirDrop, or Open-in-External-App buttons.
/// - Diagonal employee+date watermark overlay (`IgnorePointer`) whenever original content renders.
class EmbeddedAttachmentReader extends StatefulWidget {
  const EmbeddedAttachmentReader({
    super.key,
    required this.controller,
    required this.candidate,
    required this.watermarkText,
    required this.onRetry,
    required this.onCancelOrFallback,
    this.fallbackActionLabel,
    this.showSecurityStrip = true,
    this.showFloatingControls = true,
    this.transformController,
    this.onZoomPercentChanged,
  });

  final AttachmentReaderController controller;
  final RecruitingCandidateCard candidate;
  final String watermarkText;
  final VoidCallback onRetry;
  final VoidCallback onCancelOrFallback;
  final String? fallbackActionLabel;
  final bool showSecurityStrip;
  final bool showFloatingControls;
  final TransformationController? transformController;
  final ValueChanged<int>? onZoomPercentChanged;

  @override
  State<EmbeddedAttachmentReader> createState() => _EmbeddedAttachmentReaderState();
}

class _EmbeddedAttachmentReaderState extends State<EmbeddedAttachmentReader>
    with SingleTickerProviderStateMixin {
  final ScrollController _scrollCtrl = ScrollController();
  late final TransformationController _transformCtrl;
  late final bool _ownsTransformCtrl;
  late final AnimationController _zoomAnimCtrl;
  Animation<Matrix4>? _zoomAnim;
  Offset? _doubleTapLocalPosition;
  int _zoomPercent = 100;
  int _lastObservedGeneration = -1;

  @override
  void initState() {
    super.initState();
    _ownsTransformCtrl = widget.transformController == null;
    _transformCtrl = widget.transformController ?? TransformationController();
    _zoomAnimCtrl = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 200),
    )..addListener(() {
        final anim = _zoomAnim;
        if (anim != null) {
          _transformCtrl.value = anim.value;
        }
      });
    _scrollCtrl.addListener(_syncCurrentPageFromScroll);
    _transformCtrl.addListener(_syncZoomFromTransform);
    _lastObservedGeneration = widget.controller.generation;
    widget.controller.addListener(_onControllerChanged);
  }

  @override
  void didUpdateWidget(covariant EmbeddedAttachmentReader oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != widget.controller) {
      oldWidget.controller.removeListener(_onControllerChanged);
      _lastObservedGeneration = widget.controller.generation;
      widget.controller.addListener(_onControllerChanged);
      _resetViewport();
    }
  }

  @override
  void dispose() {
    widget.controller.removeListener(_onControllerChanged);
    _scrollCtrl.removeListener(_syncCurrentPageFromScroll);
    _scrollCtrl.dispose();
    _zoomAnimCtrl.dispose();
    _transformCtrl.removeListener(_syncZoomFromTransform);
    if (_ownsTransformCtrl) {
      _transformCtrl.dispose();
    }
    super.dispose();
  }

  void _onControllerChanged() {
    if (!mounted) return;
    if (widget.controller.generation != _lastObservedGeneration) {
      _lastObservedGeneration = widget.controller.generation;
      _resetViewport();
    }
    setState(() {});
  }

  void _resetViewport() {
    _zoomAnimCtrl.stop();
    _transformCtrl.value = Matrix4.identity();
    _zoomPercent = 100;
    widget.onZoomPercentChanged?.call(100);
    if (_scrollCtrl.hasClients) {
      _scrollCtrl.jumpTo(0);
    }
  }

  void _syncZoomFromTransform() {
    final pct = (_transformCtrl.value.getMaxScaleOnAxis() * 100).round().clamp(75, 400);
    if (pct != _zoomPercent && mounted) {
      setState(() => _zoomPercent = pct);
      widget.onZoomPercentChanged?.call(pct);
    }
  }

  void _syncCurrentPageFromScroll() {
    final info = widget.controller.pdfInfo;
    if (info == null || info.pageCount <= 1 || !_scrollCtrl.hasClients) return;
    final maxScroll = _scrollCtrl.position.maxScrollExtent;
    if (maxScroll <= 0) return;
    final fraction = (_scrollCtrl.offset / maxScroll).clamp(0.0, 1.0);
    final page = (fraction * (info.pageCount - 1)).round() + 1;
    widget.controller.setCurrentPage(page);
  }

  void _stepZoom(int delta) {
    final next = (_zoomPercent + delta).clamp(75, 300);
    if (next == _zoomPercent) return;
    _zoomAnimCtrl.stop();
    setState(() => _zoomPercent = next);
    widget.onZoomPercentChanged?.call(next);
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

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final ctrl = widget.controller;
    final canRender = ctrl.hasRenderableContent;

    return ColoredBox(
      color: const Color(0xFF0B0D11),
      child: Column(
        children: [
          if (widget.showSecurityStrip)
            Container(
              width: double.infinity,
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 5),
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
                      style: const TextStyle(color: Color(0xFFC7D4FF), fontSize: 10.5),
                    ),
                  ),
                  if (ctrl.fromCache304) ...[
                    const SizedBox(width: 6),
                    Text(
                      l.viewerCache304Badge,
                      style: const TextStyle(
                        color: Color(0xFF6EE7B7),
                        fontSize: 10.5,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ] else ...[
                    const SizedBox(width: 6),
                    Text(
                      l.viewerCacheTtlBadge,
                      style: const TextStyle(color: Color(0xFFC7D4FF), fontSize: 10),
                    ),
                  ],
                ],
              ),
            ),
          Expanded(
            child: Stack(
              fit: StackFit.expand,
              children: [
                _buildBody(context, l, ctrl),
                if (canRender)
                  IgnorePointer(
                    child: ResumeDiagonalWatermarkOverlay(
                      key: const Key('resume_watermark_layer'),
                      text: widget.watermarkText,
                    ),
                  ),
                if (canRender && widget.showFloatingControls)
                  Positioned(
                    right: 12,
                    bottom: 12,
                    child: Container(
                      key: const Key('embedded_reader_controls'),
                      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                      decoration: BoxDecoration(
                        color: const Color(0xD8141720),
                        borderRadius: BorderRadius.circular(999),
                        border: Border.all(color: const Color(0x2EFFFFFF)),
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Text(
                            '${ctrl.currentPage}/${ctrl.totalPages}',
                            style: const TextStyle(
                              color: Color(0xFFD1D5DB),
                              fontSize: 11,
                              fontWeight: FontWeight.w600,
                              fontFeatures: [FontFeature.tabularFigures()],
                            ),
                          ),
                          const SizedBox(width: 8),
                          _MiniZoomBtn(
                            key: const Key('viewer_zoom_out'),
                            label: '−',
                            onTap: () => _stepZoom(-25),
                          ),
                          Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 5),
                            child: Text(
                              '$_zoomPercent%',
                              style: const TextStyle(
                                color: Color(0xFFF2F4F8),
                                fontSize: 11,
                                fontWeight: FontWeight.w600,
                                fontFeatures: [FontFeature.tabularFigures()],
                              ),
                            ),
                          ),
                          _MiniZoomBtn(
                            key: const Key('viewer_zoom_in'),
                            label: '+',
                            onTap: () => _stepZoom(25),
                          ),
                        ],
                      ),
                    ),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildBody(BuildContext context, AppLocalizations l, AttachmentReaderController ctrl) {
    final att = widget.candidate.attachment;
    final fallbackLabel = widget.fallbackActionLabel ?? l.viewerBackToOnlineResume;

    if (att.displayKind == AttachmentDisplayKind.word) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: _DarkReaderInfoPanel(
            icon: Icons.description_outlined,
            iconColor: const Color(0xFFF5A524),
            title: l.viewerWordUnsupportedTitle,
            body: l.viewerWordUnsupportedBody(att.filename ?? '', att.formattedSize),
            primaryLabel: fallbackLabel,
            onPrimary: widget.onCancelOrFallback,
          ),
        ),
      );
    }

    if (ctrl.errorMessage != null) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: _DarkReaderInfoPanel(
            icon: Icons.cloud_off_rounded,
            iconColor: const Color(0xFFFF6369),
            title: ctrl.tooLarge ? l.viewerTooLargeTitle : l.viewerDownloadFailed,
            body: ctrl.errorMessage!,
            primaryLabel: ctrl.tooLarge ? fallbackLabel : l.viewerRetryDownload,
            onPrimary: ctrl.tooLarge ? widget.onCancelOrFallback : widget.onRetry,
            secondaryLabel: ctrl.tooLarge ? null : fallbackLabel,
            onSecondary: ctrl.tooLarge ? null : widget.onCancelOrFallback,
          ),
        ),
      );
    }

    if (ctrl.loading || ctrl.cachedFile == null) {
      final total = ctrl.totalBytes;
      final ratio = (total != null && total > 0) ? (ctrl.receivedBytes / total).clamp(0.0, 1.0) : null;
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
                      ? l.viewerStreamingProgress(pct, formatBytesLabel(ctrl.receivedBytes))
                      : formatBytesLabel(ctrl.receivedBytes),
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
                  onPressed: () {
                    ctrl.cancelDownload();
                    widget.onCancelOrFallback();
                  },
                  child: Text(l.viewerCancelDownload),
                ),
              ],
            ),
          ),
        ),
      );
    }

    if (att.displayKind == AttachmentDisplayKind.image) {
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
                  File(ctrl.cachedFile!.file.path),
                  fit: BoxFit.contain,
                  errorBuilder: (_, _, _) => _DarkReaderInfoPanel(
                    icon: Icons.broken_image_outlined,
                    iconColor: const Color(0xFFFF6369),
                    title: l.viewerRenderFailed,
                    body: fallbackLabel,
                    primaryLabel: fallbackLabel,
                    onPrimary: widget.onCancelOrFallback,
                  ),
                ),
              ),
            ),
          ),
        ),
      );
    }

    final info = ctrl.pdfInfo;
    if (info == null) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    }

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
            padding: const EdgeInsets.fromLTRB(8, 10, 8, 56),
            itemCount: info.pageCount,
            itemBuilder: (context, index) {
              final size = index < info.pages.length
                  ? info.pages[index]
                  : const PdfPageSize(width: 595, height: 842);
              return Padding(
                padding: const EdgeInsets.only(bottom: 14),
                child: ClipRRect(
                  borderRadius: BorderRadius.circular(6),
                  child: AspectRatio(
                    aspectRatio: size.aspectRatio.clamp(0.4, 2.2),
                    child: ColoredBox(
                      color: Colors.white,
                      child: _PdfLruPageTile(
                        key: ValueKey('pdf-page-${ctrl.generation}-$index'),
                        controller: ctrl,
                        pageIndex: index,
                        renderFailedLabel: l.viewerRenderFailed,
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

class _PdfLruPageTile extends StatefulWidget {
  const _PdfLruPageTile({
    super.key,
    required this.controller,
    required this.pageIndex,
    required this.renderFailedLabel,
  });

  final AttachmentReaderController controller;
  final int pageIndex;
  final String renderFailedLabel;

  @override
  State<_PdfLruPageTile> createState() => _PdfLruPageTileState();
}

class _PdfLruPageTileState extends State<_PdfLruPageTile> {
  Future<CachedPdfPage?>? _future;

  @override
  void initState() {
    super.initState();
    _ensureRequested();
  }

  @override
  void didUpdateWidget(covariant _PdfLruPageTile oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != widget.controller || oldWidget.pageIndex != widget.pageIndex) {
      _future = null;
      _ensureRequested();
    }
  }

  void _ensureRequested() {
    if (widget.controller.getCachedPage(widget.pageIndex) != null) return;
    _future = widget.controller.requestPage(widget.pageIndex);
  }

  @override
  Widget build(BuildContext context) {
    final cached = widget.controller.getCachedPage(widget.pageIndex);
    if (cached != null) {
      return Image(
        image: cached.imageProvider,
        width: double.infinity,
        fit: BoxFit.fill,
        gaplessPlayback: true,
      );
    }
    _future ??= widget.controller.requestPage(widget.pageIndex);
    return FutureBuilder<CachedPdfPage?>(
      future: _future,
      builder: (context, snap) {
        if (snap.hasError || widget.controller.getPageError(widget.pageIndex) != null) {
          return Center(
            child: Text(
              widget.renderFailedLabel,
              style: const TextStyle(color: Color(0xFF5E6470), fontSize: 13),
            ),
          );
        }
        final page = snap.data ?? widget.controller.getCachedPage(widget.pageIndex);
        if (page == null) {
          return const Center(child: CircularProgressIndicator(strokeWidth: 2));
        }
        return Image(
          image: page.imageProvider,
          width: double.infinity,
          fit: BoxFit.fill,
          gaplessPlayback: true,
        );
      },
    );
  }
}

class _MiniZoomBtn extends StatelessWidget {
  const _MiniZoomBtn({super.key, required this.label, required this.onTap});

  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      borderRadius: BorderRadius.circular(999),
      onTap: onTap,
      child: Container(
        width: 24,
        height: 24,
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color: const Color(0x1EFFFFFF),
          borderRadius: BorderRadius.circular(999),
        ),
        child: Text(
          label,
          style: const TextStyle(color: Colors.white, fontSize: 14, fontWeight: FontWeight.w700),
        ),
      ),
    );
  }
}

class _DarkReaderInfoPanel extends StatelessWidget {
  const _DarkReaderInfoPanel({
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
          Wrap(
            alignment: WrapAlignment.center,
            spacing: 8,
            runSpacing: 8,
            children: [
              FilledButton(onPressed: onPrimary, child: Text(primaryLabel)),
              if (secondaryLabel != null)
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
          ),
        ],
      ),
    );
  }
}

/// Shared diagonal employee+date watermark overlay (`IgnorePointer`).
class ResumeDiagonalWatermarkOverlay extends StatelessWidget {
  const ResumeDiagonalWatermarkOverlay({super.key, required this.text});

  final String text;

  @override
  Widget build(BuildContext context) {
    return CustomPaint(
      painter: _ResumeWatermarkPainter(text),
      child: const SizedBox.expand(),
    );
  }
}

class _ResumeWatermarkPainter extends CustomPainter {
  _ResumeWatermarkPainter(this.text);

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
    const angle = -24 * math.pi / 180;
    const stepX = 185.0;
    const stepY = 120.0;
    for (double y = -size.height * 0.2; y < size.height * 1.3; y += stepY) {
      for (double x = -size.width * 0.3; x < size.width * 1.3; x += stepX) {
        canvas.save();
        canvas.translate(x, y);
        canvas.rotate(angle);
        tp.paint(canvas, Offset.zero);
        canvas.restore();
      }
    }
    canvas.restore();
  }

  @override
  bool shouldRepaint(covariant _ResumeWatermarkPainter oldDelegate) => oldDelegate.text != text;
}

/// Full-screen solid privacy curtain shielding sensitive resume content in app switcher.
class ResumePrivacyCurtainOverlay extends StatelessWidget {
  const ResumePrivacyCurtainOverlay({super.key, required this.label});

  final String label;

  @override
  Widget build(BuildContext context) {
    return ColoredBox(
      color: const Color(0xFF0B0D11),
      child: Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Icon(Icons.shield_outlined, size: 42, color: Color(0xFF6E86FF)),
            const SizedBox(height: 12),
            Text(
              label,
              style: const TextStyle(color: Color(0xFFC7D4FF), fontSize: 14, fontWeight: FontWeight.w600),
            ),
          ],
        ),
      ),
    );
  }
}
