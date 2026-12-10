import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:http/http.dart' as http;
import 'package:pointycastle/digests/sha256.dart';

import '../core/json.dart';
import 'app_update_models.dart';

class AppUpdateApiException implements Exception {
  const AppUpdateApiException(this.code, {this.message = '', this.statusCode = 0});

  final String code;
  final String message;
  final int statusCode;

  @override
  String toString() => 'AppUpdateApiException($statusCode, $code, $message)';
}

class AppUpdateChecksumException implements Exception {
  const AppUpdateChecksumException({required this.expected, required this.actual});

  final String expected;
  final String actual;

  @override
  String toString() => 'AppUpdateChecksumException(expected=$expected, actual=$actual)';
}

class AppUpdateCancelledException implements Exception {
  const AppUpdateCancelledException();
}

/// HTTP contract for `/app/version`, `/app/update-ticket`, and streaming APK downloads.
abstract class AppUpdateApi {
  Future<AppReleaseInfo> fetchLatestVersion({required String platform});
  Future<AppUpdateTicket> requestUpdateTicket({required String platform});
  Future<File> downloadApkWithSha256({
    required String downloadUrl,
    required File targetFile,
    required String expectedSha256,
    void Function(int receivedBytes, int? totalBytes)? onProgress,
    void Function()? onVerifying,
    bool Function()? isCancelled,
  });
}

/// Default HTTP implementation aligned with `services/relay-gateway/src/app-update.mjs`.
///
/// Injects `X-OneID-Access` when signed in via OneID and retries once after refreshing the session on `401`.
/// Streams APK downloads directly to a `.part` file while feeding chunks into `SHA256Digest` so large binaries
/// are never buffered in RAM.
class HttpAppUpdateApi implements AppUpdateApi {
  HttpAppUpdateApi(
    String baseUrl, {
    http.Client? client,
    this.readOneIdAccessToken,
    this.refreshOneIdSession,
    this.refreshOneIdSessionForToken,
  })  : _base = baseUrl.replaceAll(RegExp(r'/+$'), ''),
        _client = client ?? http.Client();

  final String _base;
  final http.Client _client;
  final Future<String?> Function()? readOneIdAccessToken;
  final Future<bool> Function()? refreshOneIdSession;
  final Future<bool> Function({String? failedAccessToken})? refreshOneIdSessionForToken;

  static const Duration _timeout = Duration(seconds: 15);
  static const Duration _downloadConnectTimeout = Duration(seconds: 30);

  Uri _uri(String path) => Uri.parse('$_base$path');

  Future<Map<String, String>> _authHeaders() async {
    final token = (await readOneIdAccessToken?.call())?.trim() ?? '';
    if (token.isEmpty) return const {};
    return {'X-OneID-Access': token};
  }

  Future<http.Response> _withOneIdRetry(
    Future<http.Response> Function(Map<String, String> headers) send,
  ) async {
    var headers = await _authHeaders();
    final usedAccessToken = headers['X-OneID-Access'];
    var res = await send(headers);
    if (res.statusCode == 401 && (refreshOneIdSessionForToken != null || refreshOneIdSession != null)) {
      final refreshed = refreshOneIdSessionForToken != null
          ? await refreshOneIdSessionForToken!(failedAccessToken: usedAccessToken)
          : await refreshOneIdSession!();
      if (refreshed) {
        headers = await _authHeaders();
        res = await send(headers);
      }
    }
    return res;
  }

  Map<String, Object?> _decodeJson(String raw) {
    if (raw.trim().isEmpty) return const {};
    try {
      return jMap(jsonDecode(raw));
    } on FormatException {
      return const {};
    }
  }

  @override
  Future<AppReleaseInfo> fetchLatestVersion({required String platform}) async {
    final cleanPlatform = platform.trim().toLowerCase();
    final qs = Uri(queryParameters: {'platform': cleanPlatform}).query;
    final res = await _withOneIdRetry(
      (auth) => _client
          .get(
            _uri('/app/version?$qs'),
            headers: {
              'Accept': 'application/json',
              ...auth,
            },
          )
          .timeout(_timeout),
    );
    final body = _decodeJson(res.body);
    if (res.statusCode != 200 || body['ok'] == false) {
      final code = jStr(body['code']).isNotEmpty
          ? jStr(body['code'])
          : (jStr(body['reason']).isNotEmpty ? jStr(body['reason']) : 'http_${res.statusCode}');
      throw AppUpdateApiException(code, message: jStr(body['message']), statusCode: res.statusCode);
    }
    return AppReleaseInfo.fromJson(body);
  }

  @override
  Future<AppUpdateTicket> requestUpdateTicket({required String platform}) async {
    final cleanPlatform = platform.trim().toLowerCase();
    final res = await _withOneIdRetry(
      (auth) => _client
          .post(
            _uri('/app/update-ticket'),
            headers: {
              'Content-Type': 'application/json',
              'Accept': 'application/json',
              ...auth,
            },
            body: jsonEncode({'platform': cleanPlatform}),
          )
          .timeout(_timeout),
    );
    final body = _decodeJson(res.body);
    if (res.statusCode != 200 || body['ok'] == false) {
      final code = jStr(body['code']).isNotEmpty
          ? jStr(body['code'])
          : (jStr(body['reason']).isNotEmpty ? jStr(body['reason']) : 'http_${res.statusCode}');
      throw AppUpdateApiException(code, message: jStr(body['message']), statusCode: res.statusCode);
    }
    final ticket = AppUpdateTicket.fromJson(body);
    if (ticket.mode.isEmpty) {
      throw const AppUpdateApiException('invalid_ticket', message: 'Missing update ticket mode');
    }
    return ticket;
  }

  @override
  Future<File> downloadApkWithSha256({
    required String downloadUrl,
    required File targetFile,
    required String expectedSha256,
    void Function(int receivedBytes, int? totalBytes)? onProgress,
    void Function()? onVerifying,
    bool Function()? isCancelled,
  }) async {
    final normalizedExpected = expectedSha256.trim().toLowerCase();
    if (normalizedExpected.isEmpty) {
      throw const AppUpdateChecksumException(expected: '', actual: '');
    }

    final uri = downloadUrl.startsWith('/') ? _uri(downloadUrl) : Uri.parse(downloadUrl);
    final request = http.Request('GET', uri);
    final streamed = await _client.send(request).timeout(_downloadConnectTimeout);

    if (streamed.statusCode != 200) {
      unawaited(streamed.stream.drain<void>().then((_) {}, onError: (Object _) {}));
      throw AppUpdateApiException('download_http_${streamed.statusCode}', statusCode: streamed.statusCode);
    }

    if (isCancelled?.call() == true) {
      unawaited(streamed.stream.drain<void>().then((_) {}, onError: (Object _) {}));
      throw const AppUpdateCancelledException();
    }

    final totalBytes = streamed.contentLength != null && streamed.contentLength! > 0 ? streamed.contentLength : null;
    if (!targetFile.parent.existsSync()) {
      targetFile.parent.createSync(recursive: true);
    }

    final partFile = File('${targetFile.path}.part');
    _safeDeleteSync(partFile);

    final raf = partFile.openSync(mode: FileMode.write);
    var rafClosed = false;
    final digest = SHA256Digest();
    var received = 0;

    try {
      await for (final chunk in streamed.stream) {
        if (isCancelled?.call() == true) {
          throw const AppUpdateCancelledException();
        }
        if (chunk.isEmpty) continue;
        final bytes = chunk is Uint8List ? chunk : Uint8List.fromList(chunk);
        raf.writeFromSync(bytes);
        digest.update(bytes, 0, bytes.length);
        received += bytes.length;
        onProgress?.call(received, totalBytes);
      }
      raf.closeSync();
      rafClosed = true;

      if (isCancelled?.call() == true) {
        _safeDeleteSync(partFile);
        throw const AppUpdateCancelledException();
      }

      onVerifying?.call();
      final out = Uint8List(digest.digestSize);
      digest.doFinal(out, 0);
      final actualHex = _bytesToHex(out);
      if (actualHex != normalizedExpected) {
        _safeDeleteSync(partFile);
        throw AppUpdateChecksumException(expected: normalizedExpected, actual: actualHex);
      }

      if (targetFile.existsSync()) {
        _safeDeleteSync(targetFile);
      }
      partFile.renameSync(targetFile.path);
      return targetFile;
    } catch (_) {
      if (!rafClosed) {
        try {
          raf.closeSync();
        } catch (_) {}
      }
      _safeDeleteSync(partFile);
      rethrow;
    }
  }

  static String _bytesToHex(Uint8List bytes) {
    final sb = StringBuffer();
    for (final b in bytes) {
      sb.write(b.toRadixString(16).padLeft(2, '0'));
    }
    return sb.toString();
  }

  static void _safeDeleteSync(File file) {
    try {
      if (file.existsSync()) file.deleteSync();
    } catch (_) {}
  }
}
