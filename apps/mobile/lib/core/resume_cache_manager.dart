import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:path_provider/path_provider.dart';
import 'package:pointycastle/digests/sha256.dart';

import 'api.dart';

/// Hard upper bound for original resume attachments (30 MiB).
const int kMaxResumeAttachmentBytes = 30 * 1024 * 1024;

/// Maximum time sandbox cached attachments may survive while the app is backgrounded.
const Duration kResumeCacheBackgroundTtl = Duration(minutes: 5);

class ResumeCacheTooLargeException implements Exception {
  const ResumeCacheTooLargeException([this.sizeBytes]);
  final int? sizeBytes;

  @override
  String toString() => 'ResumeCacheTooLargeException($sizeBytes)';
}

class ResumeCacheCancelledException implements Exception {
  const ResumeCacheCancelledException();
}

class CachedResumeFile {
  const CachedResumeFile({
    required this.file,
    required this.etag,
    required this.fromCache304,
    required this.sizeBytes,
    this.contentType = '',
    this.sha256 = '',
  });

  final File file;
  final String? etag;
  final bool fromCache304;
  final int sizeBytes;
  final String contentType;
  final String sha256;
}

/// Zero-leak sandbox cache for original candidate resume attachments (PDF / image).
///
/// Security invariants:
/// - Writes strictly under `getTemporaryDirectory()/recruiting_secure_cache/` (never gallery or public downloads).
/// - Keys isolated by `sha256(actorSub|computerId|uid|fileSha256)` with `.bin` + `.etag` for ETag/304 fast reopen.
/// - Enforces hard 30 MiB ceiling and deletes partial temp files immediately on abort, error, or size violation.
/// - Automatically purges all cached files after >5 minutes in background, on 401/403, or on sign-out.
class ResumeCacheManager {
  ResumeCacheManager({
    Future<Directory> Function()? tempDirProvider,
    DateTime Function()? clock,
    this.backgroundTtl = kResumeCacheBackgroundTtl,
    this.maxBytes = kMaxResumeAttachmentBytes,
  })  : _tempDirProvider = tempDirProvider ?? getTemporaryDirectory,
        _clock = clock ?? DateTime.now;

  static const String cacheDirName = 'recruiting_secure_cache';

  final Future<Directory> Function() _tempDirProvider;
  final DateTime Function() _clock;
  final Duration backgroundTtl;
  final int maxBytes;

  DateTime? _backgroundedAt;
  Timer? _backgroundTimer;

  /// Computes deterministic SHA-256 hex isolation key for `(actorSub, computerId, uid, fileSha256)`.
  static String cacheKey({
    required String actorSub,
    required String computerId,
    required String uid,
    required String fileSha256,
  }) {
    final input = utf8.encode('$actorSub|$computerId|$uid|$fileSha256');
    final digest = SHA256Digest().process(Uint8List.fromList(input));
    final sb = StringBuffer();
    for (final b in digest) {
      sb.write(b.toRadixString(16).padLeft(2, '0'));
    }
    return sb.toString();
  }

  Future<Directory> cacheDirectory() async {
    final base = await _tempDirProvider();
    final dir = Directory('${base.path}${Platform.pathSeparator}$cacheDirName');
    if (!dir.existsSync()) {
      dir.createSync(recursive: true);
    }
    return dir;
  }

  Future<File> _binFile(String key) async {
    final dir = await cacheDirectory();
    return File('${dir.path}${Platform.pathSeparator}$key.bin');
  }

  Future<File> _etagFile(String key) async {
    final dir = await cacheDirectory();
    return File('${dir.path}${Platform.pathSeparator}$key.etag');
  }

  Future<({File file, String? etag})?> readCached(String key) async {
    final bin = await _binFile(key);
    if (!bin.existsSync()) return null;
    final size = bin.lengthSync();
    if (size <= 0 || size > maxBytes) {
      _safeDeleteSync(bin);
      return null;
    }
    final etagFile = await _etagFile(key);
    String? etag;
    if (etagFile.existsSync()) {
      final raw = etagFile.readAsStringSync().trim();
      if (raw.isNotEmpty) etag = raw;
    }
    return (file: bin, etag: etag);
  }

  /// Streams the attachment or reuses the sandbox cache when the computer answers `304 Not Modified`.
  Future<CachedResumeFile> fetchOrUseCached({
    required String actorSub,
    required String computerId,
    required String uid,
    required String fileSha256,
    required Future<StreamedAnswer> Function(String? ifNoneMatch, Future<void> abort) openStream,
    void Function(int received, int? total)? onProgress,
    Future<void>? abort,
  }) async {
    final key = cacheKey(actorSub: actorSub, computerId: computerId, uid: uid, fileSha256: fileSha256);
    final existing = await readCached(key);
    final abortCompleter = Completer<void>();
    var aborted = false;
    if (abort != null) {
      unawaited(abort.then((_) {
        aborted = true;
        if (!abortCompleter.isCompleted) abortCompleter.complete();
      }));
    }

    final answer = await openStream(existing?.etag, abortCompleter.future);
    if (aborted) throw const ResumeCacheCancelledException();

    if (answer.status == 304 && existing != null && existing.file.existsSync()) {
      unawaited(answer.body.drain<void>().then((_) {}, onError: (Object _) {}));
      final size = existing.file.lengthSync();
      onProgress?.call(size, size);
      return CachedResumeFile(
        file: existing.file,
        etag: answer.headers['etag'] ?? existing.etag,
        fromCache304: true,
        sizeBytes: size,
        contentType: answer.headers['content-type'] ?? '',
        sha256: answer.headers['x-attachment-sha256'] ?? fileSha256,
      );
    }

    if (answer.status == 413) {
      unawaited(answer.body.drain<void>().then((_) {}, onError: (Object _) {}));
      throw const ResumeCacheTooLargeException();
    }

    if (answer.status != 200) {
      unawaited(answer.body.drain<void>().then((_) {}, onError: (Object _) {}));
      throw ApiException(ApiFailure.badResponse, 'HTTP ${answer.status}', answer.status);
    }

    final declaredTotal = int.tryParse(answer.headers['content-length'] ?? '');
    if (declaredTotal != null && declaredTotal > maxBytes) {
      if (!abortCompleter.isCompleted) abortCompleter.complete();
      unawaited(answer.body.drain<void>().then((_) {}, onError: (Object _) {}));
      throw ResumeCacheTooLargeException(declaredTotal);
    }

    final dir = await cacheDirectory();
    final nonce = '${_clock().microsecondsSinceEpoch}';
    final partFile = File('${dir.path}${Platform.pathSeparator}$key.part.$nonce');
    final raf = partFile.openSync(mode: FileMode.write);
    var rafClosed = false;
    var received = 0;

    try {
      await for (final chunk in answer.body) {
        if (aborted) {
          throw const ResumeCacheCancelledException();
        }
        received += chunk.length;
        if (received > maxBytes) {
          if (!abortCompleter.isCompleted) abortCompleter.complete();
          throw ResumeCacheTooLargeException(received);
        }
        raf.writeFromSync(chunk);
        onProgress?.call(received, declaredTotal);
      }
      raf.closeSync();
      rafClosed = true;
      if (aborted) {
        _safeDeleteSync(partFile);
        throw const ResumeCacheCancelledException();
      }
      if (received <= 0) {
        _safeDeleteSync(partFile);
        throw const ApiException(ApiFailure.badResponse, 'Empty attachment response');
      }
      final finalBin = await _binFile(key);
      if (finalBin.existsSync()) {
        _safeDeleteSync(finalBin);
      }
      partFile.renameSync(finalBin.path);
      final etag = (answer.headers['etag'] ?? '').trim();
      final etagFile = await _etagFile(key);
      if (etag.isNotEmpty) {
        etagFile.writeAsStringSync(etag, flush: true);
      } else {
        _safeDeleteSync(etagFile);
      }
      return CachedResumeFile(
        file: finalBin,
        etag: etag.isEmpty ? null : etag,
        fromCache304: false,
        sizeBytes: received,
        contentType: answer.headers['content-type'] ?? '',
        sha256: answer.headers['x-attachment-sha256'] ?? fileSha256,
      );
    } catch (e) {
      if (!rafClosed) {
        try {
          raf.closeSync();
        } catch (_) {}
      }
      _safeDeleteSync(partFile);
      rethrow;
    }
  }

  /// Called when the app leaves foreground (`paused` / `hidden`).
  void onAppBackgrounded() {
    _backgroundedAt ??= _clock();
    _backgroundTimer?.cancel();
    _backgroundTimer = Timer(backgroundTtl, () {
      unawaited(purgeAll());
    });
  }

  /// Called when the app resumes foreground: purges immediately if background duration exceeded [backgroundTtl].
  Future<bool> onAppResumed() async {
    _backgroundTimer?.cancel();
    _backgroundTimer = null;
    final at = _backgroundedAt;
    _backgroundedAt = null;
    if (at != null && _clock().difference(at) >= backgroundTtl) {
      await purgeAll();
      return true;
    }
    return false;
  }

  /// Immediately wipes every cached resume file & ETag in the private sandbox cache directory.
  Future<void> purgeAll() async {
    _backgroundTimer?.cancel();
    _backgroundTimer = null;
    _backgroundedAt = null;
    try {
      final base = await _tempDirProvider();
      final dir = Directory('${base.path}${Platform.pathSeparator}$cacheDirName');
      if (dir.existsSync()) {
        for (final entity in dir.listSync(followLinks: false)) {
          try {
            entity.deleteSync(recursive: true);
          } catch (_) {}
        }
      }
    } catch (_) {
      // Best-effort purge.
    }
  }

  /// Counts files currently stored inside the sandbox cache directory (for diagnostics & tests).
  Future<int> cachedFileCount() async {
    try {
      final base = await _tempDirProvider();
      final dir = Directory('${base.path}${Platform.pathSeparator}$cacheDirName');
      if (!dir.existsSync()) return 0;
      var count = 0;
      for (final entity in dir.listSync(followLinks: false)) {
        if (entity is File) count++;
      }
      return count;
    } catch (_) {
      return 0;
    }
  }

  void dispose() {
    _backgroundTimer?.cancel();
    _backgroundTimer = null;
  }

  static void _safeDeleteSync(File file) {
    try {
      if (file.existsSync()) file.deleteSync();
    } catch (_) {}
  }
}

final resumeCacheManagerProvider = Provider<ResumeCacheManager>((ref) {
  final mgr = ResumeCacheManager();
  ref.onDispose(mgr.dispose);
  return mgr;
});
