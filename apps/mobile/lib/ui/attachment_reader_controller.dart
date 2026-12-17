import 'dart:async';
import 'dart:collection';
import 'dart:typed_data';

import 'package:material_ui/material_ui.dart';

import '../core/pdf_renderer.dart';
import '../core/recruiting_api.dart';
import '../core/recruiting_models.dart';
import '../core/resume_cache_manager.dart';

/// Cached rendered PDF page holding both raw PNG bytes and its [MemoryImage]
/// so eviction deterministically releases decoded RGBA bitmaps from Flutter's [ImageCache].
class CachedPdfPage {
  CachedPdfPage({required this.pageIndex, required this.bytes})
      : imageProvider = MemoryImage(bytes);

  final int pageIndex;
  final Uint8List bytes;
  final MemoryImage imageProvider;

  void evictFromImageCache() {
    try {
      imageProvider.evict();
    } catch (_) {
      // Best-effort eviction (e.g. during teardown).
    }
  }
}

class _QueuedRenderJob {
  _QueuedRenderJob({
    required this.generation,
    required this.path,
    required this.pageIndex,
    required this.completer,
  });

  final int generation;
  final String path;
  final int pageIndex;
  final Completer<CachedPdfPage?> completer;
}

/// Single-active, OOM-safe controller for streaming & rendering one candidate's original attachment.
///
/// Guarantees:
/// - At most ONE native PDF document handle is open at any time.
/// - Rapid candidate switches abort in-flight downloads, increment [generation], evict all cached
///   page bitmaps from [ImageCache], and deterministically `close()` the previous native handle
///   (including compensating `close()` if `open()` resolved after a switch).
/// - Bounded sliding-window LRU cache ([maxCachedPages], default 5) keeps resident bitmap memory
///   capped even on 20+ page PDFs.
/// - Render concurrency throttling ([maxConcurrentRenders], default 2) prevents fast flings from
///   flooding the single-threaded native PDF renderer queue.
class AttachmentReaderController extends ChangeNotifier {
  AttachmentReaderController({
    required this.pdfRenderer,
    this.maxCachedPages = 5,
    this.maxConcurrentRenders = 2,
    this.renderScale = 2.5,
  });

  final PdfPageRenderer pdfRenderer;
  final int maxCachedPages;
  final int maxConcurrentRenders;
  final double renderScale;

  int _generation = 0;
  bool _disposed = false;
  Completer<void>? _abortCompleter;
  String? _openPdfPath;

  RecruitingCandidateCard? _candidate;
  CachedResumeFile? _cachedFile;
  PdfDocumentInfo? _pdfInfo;

  bool _loading = false;
  int _receivedBytes = 0;
  int? _totalBytes;
  String? _errorMessage;
  bool _tooLarge = false;
  bool _fromCache304 = false;
  int _currentPage = 1;
  bool _cancelledByUser = false;

  // Bounded LRU page cache (oldest/furthest evicted with MemoryImage.evict()).
  final LinkedHashMap<int, CachedPdfPage> _pageCache = LinkedHashMap<int, CachedPdfPage>();
  final Map<int, Future<CachedPdfPage?>> _inFlightPages = <int, Future<CachedPdfPage?>>{};
  final Map<int, Object> _pageErrors = <int, Object>{};
  final List<_QueuedRenderJob> _renderQueue = <_QueuedRenderJob>[];
  int _activeRenders = 0;

  int get generation => _generation;
  RecruitingCandidateCard? get candidate => _candidate;
  CachedResumeFile? get cachedFile => _cachedFile;
  PdfDocumentInfo? get pdfInfo => _pdfInfo;
  bool get loading => _loading;
  int get receivedBytes => _receivedBytes;
  int? get totalBytes => _totalBytes;
  String? get errorMessage => _errorMessage;
  bool get tooLarge => _tooLarge;
  bool get fromCache304 => _fromCache304;
  int get currentPage => _currentPage;
  bool get cancelledByUser => _cancelledByUser;

  bool get isWord => _candidate?.attachment.displayKind == AttachmentDisplayKind.word;
  bool get isImage => _candidate?.attachment.displayKind == AttachmentDisplayKind.image;
  bool get isPdf => _candidate?.attachment.displayKind == AttachmentDisplayKind.pdf;
  bool get hasRenderableContent =>
      !isWord && !_loading && _errorMessage == null && _cachedFile != null && (isImage || _pdfInfo != null);
  int get totalPages => isImage ? 1 : (_pdfInfo?.pageCount ?? 1);

  /// Exposed for unit/widget tests to assert bounded LRU window size.
  @visibleForTesting
  int get cachedPageCount => _pageCache.length;

  /// Exposed for unit/widget tests to inspect cached page indices.
  @visibleForTesting
  List<int> get cachedPageIndices => _pageCache.keys.toList(growable: false);

  /// Exposed for unit/widget tests to inspect currently open native PDF path.
  @visibleForTesting
  String? get openPdfPath => _openPdfPath;

  void setCurrentPage(int page) {
    final maxPage = totalPages > 0 ? totalPages : 1;
    final clamped = page.clamp(1, maxPage);
    if (clamped == _currentPage) return;
    _currentPage = clamped;
    _evictIfOverCapacity();
    _notifySafe();
  }

  /// Releases all resources for the previous candidate and begins loading [candidate].
  Future<void> loadCandidate({
    required RecruitingCandidateCard candidate,
    required RecruitingApi? api,
    required String actorSub,
    required String computerId,
    required String droppedErrorMessage,
    required String downloadFailedFallback,
    bool forceReload = false,
  }) async {
    if (_disposed) return;

    // Fast path: same candidate & same sha already loaded and valid.
    if (!forceReload &&
        _candidate?.uid == candidate.uid &&
        _candidate?.attachment.sha256 == candidate.attachment.sha256 &&
        hasRenderableContent &&
        _cachedFile!.file.existsSync()) {
      return;
    }

    final gen = ++_generation;
    _abortInFlightDownload();
    _clearRenderQueueAndCache();
    final prevPath = _openPdfPath;
    _openPdfPath = null;
    if (prevPath != null) {
      unawaited(pdfRenderer.close(prevPath));
    }

    _candidate = candidate;
    _cachedFile = null;
    _pdfInfo = null;
    _receivedBytes = 0;
    _totalBytes = candidate.attachment.sizeBytes;
    _errorMessage = null;
    _tooLarge = false;
    _fromCache304 = false;
    _currentPage = 1;
    _cancelledByUser = false;

    if (candidate.attachment.displayKind == AttachmentDisplayKind.word ||
        !candidate.attachment.hasVerifiedOriginal) {
      _loading = false;
      _notifySafe();
      return;
    }

    if (api == null) {
      _loading = false;
      _errorMessage = droppedErrorMessage;
      _notifySafe();
      return;
    }

    final abort = Completer<void>();
    _abortCompleter = abort;
    _loading = true;
    _notifySafe();

    final sha = candidate.attachment.sha256 ?? candidate.uid;
    try {
      final cached = await api.downloadAttachment(
        actorSub: actorSub,
        computerId: computerId,
        uid: candidate.uid,
        fileSha256: sha,
        platform: candidate.platform,
        accountId: candidate.accountId,
        abort: abort.future,
        onProgress: (got, total) {
          if (_disposed || gen != _generation) return;
          _receivedBytes = got;
          if (total != null && total > 0) _totalBytes = total;
          _notifySafe();
        },
      );
      if (_disposed || gen != _generation) return;

      PdfDocumentInfo? pdfInfo;
      if (candidate.attachment.displayKind != AttachmentDisplayKind.image) {
        pdfInfo = await pdfRenderer.open(cached.file.path);
        // Critical race guard: if candidate switched or widget disposed while `open()` was in-flight,
        // immediately close the newly opened native handle so zero FDs/PDFDocuments leak!
        if (_disposed || gen != _generation) {
          unawaited(pdfRenderer.close(cached.file.path));
          return;
        }
        _openPdfPath = cached.file.path;
      }

      _cachedFile = cached;
      _pdfInfo = pdfInfo;
      _fromCache304 = cached.fromCache304;
      _currentPage = 1;
      _loading = false;
      _errorMessage = null;
      _notifySafe();
    } on ResumeCacheCancelledException {
      if (_disposed || gen != _generation) return;
      _loading = false;
      _cancelledByUser = true;
      _notifySafe();
    } on RecruitingApiException catch (e) {
      if (_disposed || gen != _generation) return;
      _loading = false;
      _tooLarge = e.kind == RecruitingErrorKind.attachmentTooLarge;
      _errorMessage = e.message.isNotEmpty ? e.message : downloadFailedFallback;
      _notifySafe();
    } catch (e) {
      if (_disposed || gen != _generation) return;
      _loading = false;
      _errorMessage = '$e';
      _notifySafe();
    }
  }

  /// Aborts the current download without closing the page (caller decides whether to switch tab or pop).
  void cancelDownload() {
    _cancelledByUser = true;
    _abortInFlightDownload();
    _loading = false;
    _notifySafe();
  }

  /// Releases the current PDF handle & memory cache (e.g. when switching away from attachment or >5m purge).
  Future<void> releaseCurrentDocument({bool clearCachedFile = true}) async {
    _generation++;
    _abortInFlightDownload();
    _clearRenderQueueAndCache();
    final path = _openPdfPath;
    _openPdfPath = null;
    if (clearCachedFile) {
      _cachedFile = null;
      _pdfInfo = null;
    }
    _loading = false;
    if (path != null) {
      await pdfRenderer.close(path);
    }
    _notifySafe();
  }

  /// Returns cached [CachedPdfPage] synchronously if already in the 5-page LRU window.
  CachedPdfPage? getCachedPage(int pageIndex) {
    final hit = _pageCache.remove(pageIndex);
    if (hit != null) {
      // Touch for LRU recency.
      _pageCache[pageIndex] = hit;
    }
    return hit;
  }

  Object? getPageError(int pageIndex) => _pageErrors[pageIndex];

  /// Requests rendering [pageIndex] (0-based) through the bounded concurrency queue & 5-page LRU.
  Future<CachedPdfPage?> requestPage(int pageIndex) {
    final hit = getCachedPage(pageIndex);
    if (hit != null) return SynchronousFuture<CachedPdfPage?>(hit);

    final path = _openPdfPath;
    if (_disposed || path == null || _pdfInfo == null) {
      return SynchronousFuture<CachedPdfPage?>(null);
    }
    if (pageIndex < 0 || pageIndex >= _pdfInfo!.pageCount) {
      return SynchronousFuture<CachedPdfPage?>(null);
    }

    final existing = _inFlightPages[pageIndex];
    if (existing != null) return existing;

    _pageErrors.remove(pageIndex);
    final gen = _generation;
    final completer = Completer<CachedPdfPage?>();
    final future = completer.future;
    _inFlightPages[pageIndex] = future;

    _renderQueue.add(
      _QueuedRenderJob(
        generation: gen,
        path: path,
        pageIndex: pageIndex,
        completer: completer,
      ),
    );
    _pumpRenderQueue();
    return future;
  }

  void _pumpRenderQueue() {
    while (!_disposed && _activeRenders < maxConcurrentRenders && _renderQueue.isNotEmpty) {
      // Prioritize page closest to current viewport page.
      final centerIdx = (_currentPage - 1).clamp(0, (_pdfInfo?.pageCount ?? 1) - 1);
      var bestIdx = 0;
      var bestDist = (_renderQueue[0].pageIndex - centerIdx).abs();
      for (var i = 1; i < _renderQueue.length; i++) {
        final d = (_renderQueue[i].pageIndex - centerIdx).abs();
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      final job = _renderQueue.removeAt(bestIdx);
      if (job.generation != _generation || job.path != _openPdfPath) {
        _inFlightPages.remove(job.pageIndex);
        if (!job.completer.isCompleted) job.completer.complete(null);
        continue;
      }

      _activeRenders++;
      unawaited(_runRenderJob(job));
    }
  }

  Future<void> _runRenderJob(_QueuedRenderJob job) async {
    try {
      final bytes = await pdfRenderer.renderPage(
        job.path,
        job.pageIndex,
        scale: renderScale,
      );
      if (_disposed || job.generation != _generation || job.path != _openPdfPath) {
        if (!job.completer.isCompleted) job.completer.complete(null);
        return;
      }
      final page = CachedPdfPage(pageIndex: job.pageIndex, bytes: bytes);
      _pageCache.remove(job.pageIndex)?.evictFromImageCache();
      _pageCache[job.pageIndex] = page;
      _evictIfOverCapacity();
      if (!job.completer.isCompleted) job.completer.complete(page);
      _notifySafe();
    } catch (e) {
      if (!_disposed && job.generation == _generation && job.path == _openPdfPath) {
        _pageErrors[job.pageIndex] = e;
        if (!job.completer.isCompleted) job.completer.completeError(e);
        _notifySafe();
      } else if (!job.completer.isCompleted) {
        job.completer.complete(null);
      }
    } finally {
      if (job.generation == _generation) {
        _inFlightPages.remove(job.pageIndex);
      }
      _activeRenders = (_activeRenders - 1).clamp(0, maxConcurrentRenders);
      _pumpRenderQueue();
    }
  }

  void _evictIfOverCapacity() {
    if (_pageCache.length <= maxCachedPages) return;
    final centerIdx = _currentPage - 1;
    while (_pageCache.length > maxCachedPages) {
      // Evict the page furthest from current viewport page (ties broken by LRU insertion order).
      int? victimKey;
      var maxDist = -1;
      for (final key in _pageCache.keys) {
        final dist = (key - centerIdx).abs();
        if (dist > maxDist) {
          maxDist = dist;
          victimKey = key;
        }
      }
      if (victimKey == null) break;
      final removed = _pageCache.remove(victimKey);
      removed?.evictFromImageCache();
    }
  }

  void _clearRenderQueueAndCache() {
    for (final job in _renderQueue) {
      if (!job.completer.isCompleted) job.completer.complete(null);
    }
    _renderQueue.clear();
    _inFlightPages.clear();
    _pageErrors.clear();
    for (final entry in _pageCache.values) {
      entry.evictFromImageCache();
    }
    _pageCache.clear();
  }

  void _abortInFlightDownload() {
    if (_abortCompleter != null && !_abortCompleter!.isCompleted) {
      _abortCompleter!.complete();
    }
    _abortCompleter = null;
  }

  void _notifySafe() {
    if (!_disposed) {
      notifyListeners();
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _generation++;
    _abortInFlightDownload();
    _clearRenderQueueAndCache();
    final path = _openPdfPath;
    _openPdfPath = null;
    if (path != null) {
      unawaited(pdfRenderer.close(path));
    }
    super.dispose();
  }
}

/// Minimal synchronous future wrapper avoiding extra microtask ticks on LRU hits.
class SynchronousFuture<T> implements Future<T> {
  SynchronousFuture(this._value);
  final T _value;

  @override
  Stream<T> asStream() => Stream<T>.value(_value);

  @override
  Future<T> catchError(Function onError, {bool Function(Object error)? test}) => this;

  @override
  Future<R> then<R>(FutureOr<R> Function(T value) onValue, {Function? onError}) {
    final result = onValue(_value);
    if (result is Future<R>) return result;
    return SynchronousFuture<R>(result);
  }

  @override
  Future<T> timeout(Duration timeLimit, {FutureOr<T> Function()? onTimeout}) => this;

  @override
  Future<T> whenComplete(FutureOr<void> Function() action) {
    final result = action();
    if (result is Future) return result.then((_) => _value);
    return this;
  }
}
