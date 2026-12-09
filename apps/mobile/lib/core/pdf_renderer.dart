import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Page dimensions in PDF points (width x height).
class PdfPageSize {
  const PdfPageSize({required this.width, required this.height});

  final double width;
  final double height;

  double get aspectRatio => height > 0 ? width / height : 595.0 / 842.0;
}

/// Metadata returned when opening a local PDF inside the sandbox.
class PdfDocumentInfo {
  const PdfDocumentInfo({required this.pageCount, required this.pages});

  final int pageCount;
  final List<PdfPageSize> pages;
}

/// Platform-native zero-leak PDF page renderer abstraction.
/// Overridden in widget tests so PDF viewer tests run completely offline without native channels.
abstract class PdfPageRenderer {
  Future<PdfDocumentInfo> open(String path);

  /// Renders page [pageIndex] (0-based) to PNG bytes at [scale].
  Future<Uint8List> renderPage(String path, int pageIndex, {double scale = 2.0});

  Future<void> close(String path);
}

/// Default implementation backed by iOS PDFKit (`PdfRendererPlugin.swift`) and
/// Android `android.graphics.pdf.PdfRenderer` (`PdfRendererPlugin.kt`).
class MethodChannelPdfPageRenderer implements PdfPageRenderer {
  MethodChannelPdfPageRenderer({MethodChannel? channel})
      : _channel = channel ?? const MethodChannel('dsh_bots/pdf_renderer');

  final MethodChannel _channel;

  @override
  Future<PdfDocumentInfo> open(String path) async {
    final raw = await _channel.invokeMapMethod<String, Object?>('open', {'path': path});
    if (raw == null) {
      throw PlatformException(code: 'OPEN_FAILED', message: 'Empty PDF metadata');
    }
    final pageCount = (raw['pageCount'] is num) ? (raw['pageCount'] as num).toInt() : 0;
    final rawPages = raw['pages'] is List ? raw['pages'] as List<Object?> : const <Object?>[];
    final pages = <PdfPageSize>[
      for (final p in rawPages)
        if (p is Map)
          PdfPageSize(
            width: p['width'] is num ? (p['width'] as num).toDouble() : 595.0,
            height: p['height'] is num ? (p['height'] as num).toDouble() : 842.0,
          ),
    ];
    final effectiveCount = pageCount > 0 ? pageCount : pages.length;
    if (effectiveCount <= 0) {
      throw PlatformException(code: 'EMPTY_PDF', message: 'PDF has no pages');
    }
    return PdfDocumentInfo(
      pageCount: effectiveCount,
      pages: pages.length == effectiveCount
          ? pages
          : List.generate(effectiveCount, (_) => const PdfPageSize(width: 595.0, height: 842.0)),
    );
  }

  @override
  Future<Uint8List> renderPage(String path, int pageIndex, {double scale = 2.0}) async {
    final bytes = await _channel.invokeMethod<Uint8List>('renderPage', {
      'path': path,
      'pageIndex': pageIndex,
      'scale': scale,
    });
    if (bytes == null || bytes.isEmpty) {
      throw PlatformException(code: 'RENDER_FAILED', message: 'Empty rendered PNG bytes');
    }
    return bytes;
  }

  @override
  Future<void> close(String path) async {
    try {
      await _channel.invokeMethod<void>('close', {'path': path});
    } catch (_) {
      // Best-effort native resource release.
    }
  }
}

final pdfPageRendererProvider = Provider<PdfPageRenderer>((ref) => MethodChannelPdfPageRenderer());
