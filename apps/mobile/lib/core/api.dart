import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:isolate';
import 'dart:typed_data';

import 'package:http/http.dart' as http;
import 'package:http/io_client.dart';

import 'models.dart';

/// Payloads larger than 64 KB are decoded off the UI isolate via `Isolate.run`.
const int kIsolateJsonDecodeThresholdBytes = 65536;

Object? _decodeUtf8JsonBytes(Uint8List bytes) => jsonDecode(utf8.decode(bytes));

/// Decodes UTF-8 JSON bytes off the main isolate whenever [bytes] exceeds [thresholdBytes].
Future<Object?> decodeJsonBytesAsync(
  Uint8List bytes, {
  int thresholdBytes = kIsolateJsonDecodeThresholdBytes,
}) async {
  if (bytes.length > thresholdBytes) {
    return Isolate.run(() => _decodeUtf8JsonBytes(bytes));
  }
  return _decodeUtf8JsonBytes(bytes);
}

/// The route prefix of every Bots route.
const String kRoutePrefix = '/__dsh_bots/';

enum ApiFailure {
  /// 401: a wrong token, or a paired phone removed in the panel.
  unauthorized,

  /// 403: the request looked like a browser's, or the Host is not one the listener serves.
  forbidden,

  /// No connection, refused, timed out.
  unreachable,

  /// Another HTTP status, or an answer that is not JSON.
  badResponse,
}

class ApiException implements Exception {
  const ApiException(this.failure, [this.detail = '', this.status = 0]);

  final ApiFailure failure;
  final String detail;

  /// The HTTP status of a [ApiFailure.badResponse], 0 otherwise.
  final int status;

  @override
  String toString() => 'ApiException(${failure.name}${detail.isEmpty ? '' : ': $detail'})';
}

/// The Bots routes, whatever carries them (an SSH forward or Tailscale). Later screens only use this.
abstract class BotsApi {
  /// `http://host:port`, the root that `avatar.url` paths are relative to.
  Uri get baseUrl;

  /// Headers every request (images included) carries.
  Map<String, String> get headers;

  /// GET `/__dsh_bots/<path>` (query included), decoded JSON.
  Future<Object?> get(String path, {Map<String, String> extraHeaders = const {}});

  /// POST JSON to `/__dsh_bots/<path>`; the answer, `{ ok, … }` or `{ ok: false, reason }`. [timeout] for a large
  /// body (an image).
  Future<Map<String, Object?>> post(String path, Map<String, Object?> body, {Duration? timeout, Map<String, String> extraHeaders = const {}});

  /// PATCH JSON to `/__dsh_bots/<path>`; the answer, `{ ok, … }` or `{ ok: false, reason }`.
  Future<Map<String, Object?>> patch(String path, Map<String, Object?> body, {Duration? timeout, Map<String, String> extraHeaders = const {}}) {
    throw const ApiException(ApiFailure.badResponse, 'PATCH not supported', 405);
  }

  /// PUT JSON to `/__dsh_bots/<path>`; the answer, `{ ok, … }` or `{ ok: false, reason }`.
  Future<Map<String, Object?>> put(String path, Map<String, Object?> body, {Duration? timeout, Map<String, String> extraHeaders = const {}}) {
    throw const ApiException(ApiFailure.badResponse, 'PUT not supported', 405);
  }

  /// GET `/__dsh_bots/<path>` as it comes (an event stream, a file): its status and headers once they arrive, then the
  /// body. Completing [abort] ends it; [extra] are headers of its own (`if-none-match`). 401 and 403 throw as [get]
  /// does; any other status is the caller's to read.
  Future<StreamedAnswer> open(String path, {Future<void>? abort, String accept = '*/*', Map<String, String> extra = const {}});

  /// An absolute URL for a path from the root, such as an avatar's, preserving any gateway subpath in [baseUrl].
  Uri resolve(String rootPath) {
    final cleanBase = baseUrl.toString().replaceAll(RegExp(r'/+$'), '');
    final cleanPath = rootPath.startsWith('/') ? rootPath : '/$rootPath';
    return Uri.parse('$cleanBase$cleanPath');
  }

  void close();
}

class HttpBotsApi extends BotsApi {
  HttpBotsApi({required this.baseUrl, String? token, http.Client? client, this.timeout = const Duration(seconds: 20)})
      : _token = token, // ignore: prefer_initializing_formals
        _client = client ?? _defaultClient();

  @override
  final Uri baseUrl;
  final String? _token;
  final http.Client _client;
  final Duration timeout;

  static http.Client _defaultClient() {
    final io = HttpClient()
      ..connectionTimeout = const Duration(seconds: 10)
      // Under the plugin's keep-alive (Node's 5 s): a connection it is about to close is not reused.
      ..idleTimeout = const Duration(seconds: 3)
      // Never through a system proxy: the target is the SSH forward on this phone or a Tailscale address.
      ..findProxy = (_) => 'DIRECT';
    return IOClient(io);
  }

  @override
  Map<String, String> get headers => {if (_token != null) 'authorization': 'Bearer $_token'};

  Uri _url(String path) {
    final cleanBase = baseUrl.toString().replaceAll(RegExp(r'/+$'), '');
    final cleanPath = path.startsWith('/') ? path.substring(1) : path;
    return Uri.parse('$cleanBase$kRoutePrefix$cleanPath');
  }

  @override
  Future<Object?> get(String path, {Map<String, String> extraHeaders = const {}}) async {
    Future<http.Response> once() => _client.get(_url(path), headers: {...extraHeaders, ...headers, 'accept': 'application/json'});
    try {
      return await _send(once);
    } on ApiException catch (e) {
      // A connection closed under the request (a kept-alive one the computer had just let go): a GET asks again once,
      // on a new one. A timeout is not asked again.
      if (e.failure != ApiFailure.unreachable || e.detail == 'timed out') rethrow;
      return _send(once);
    }
  }

  @override
  Future<Map<String, Object?>> post(String path, Map<String, Object?> body, {Duration? timeout, Map<String, String> extraHeaders = const {}}) async {
    final answer = await _send(
      () => _client.post(
        _url(path),
        headers: {...extraHeaders, ...headers, 'accept': 'application/json', 'content-type': 'application/json'},
        body: jsonEncode(body),
      ),
      timeout: timeout,
    );
    if (answer is Map) return answer.cast<String, Object?>();
    throw const ApiException(ApiFailure.badResponse, 'not an object');
  }

  @override
  Future<Map<String, Object?>> patch(String path, Map<String, Object?> body, {Duration? timeout, Map<String, String> extraHeaders = const {}}) async {
    final answer = await _send(
      () => _client.patch(
        _url(path),
        headers: {...extraHeaders, ...headers, 'accept': 'application/json', 'content-type': 'application/json'},
        body: jsonEncode(body),
      ),
      timeout: timeout,
    );
    if (answer is Map) return answer.cast<String, Object?>();
    throw const ApiException(ApiFailure.badResponse, 'not an object');
  }

  @override
  Future<Map<String, Object?>> put(String path, Map<String, Object?> body, {Duration? timeout, Map<String, String> extraHeaders = const {}}) async {
    final answer = await _send(
      () => _client.put(
        _url(path),
        headers: {...extraHeaders, ...headers, 'accept': 'application/json', 'content-type': 'application/json'},
        body: jsonEncode(body),
      ),
      timeout: timeout,
    );
    if (answer is Map) return answer.cast<String, Object?>();
    throw const ApiException(ApiFailure.badResponse, 'not an object');
  }

  static String _extractErrorCode(List<int> bytes) {
    if (bytes.isEmpty) return '';
    try {
      final decoded = jsonDecode(utf8.decode(bytes, allowMalformed: true));
      if (decoded is Map) {
        final direct = decoded['code'];
        if (direct is String && direct.isNotEmpty) return direct;
        final err = decoded['error'];
        if (err is Map && err['code'] is String && (err['code'] as String).isNotEmpty) {
          return err['code'] as String;
        }
        final reason = decoded['reason'];
        if (reason is String && reason.isNotEmpty) return reason;
      }
    } catch (_) {
      // Non-JSON error body.
    }
    return '';
  }

  @override
  Future<StreamedAnswer> open(String path, {Future<void>? abort, String accept = '*/*', Map<String, String> extra = const {}}) async {
    final req = http.AbortableRequest('GET', _url(path), abortTrigger: abort)..headers.addAll({...extra, ...headers, 'accept': accept});
    http.StreamedResponse res;
    try {
      res = await _client.send(req).timeout(timeout);
    } on TimeoutException {
      throw const ApiException(ApiFailure.unreachable, 'timed out');
    } on SocketException catch (e) {
      throw ApiException(ApiFailure.unreachable, e.message);
    } on http.ClientException catch (e) {
      throw ApiException(ApiFailure.unreachable, e.message);
    } on HttpException catch (e) {
      throw ApiException(ApiFailure.unreachable, e.message);
    }
    if (res.statusCode == 401 || res.statusCode == 403) {
      final chunks = <int>[];
      try {
        await for (final c in res.stream.timeout(const Duration(seconds: 3))) {
          chunks.addAll(c);
          if (chunks.length >= 4096) break;
        }
      } catch (_) {}
      final code = _extractErrorCode(chunks);
      throw ApiException(res.statusCode == 401 ? ApiFailure.unauthorized : ApiFailure.forbidden, code, res.statusCode);
    }
    return StreamedAnswer(status: res.statusCode, headers: res.headers, body: res.stream);
  }

  Future<Object?> _send(Future<http.Response> Function() request, {Duration? timeout}) async {
    http.Response res;
    try {
      res = await request().timeout(timeout ?? this.timeout);
    } on TimeoutException {
      throw const ApiException(ApiFailure.unreachable, 'timed out');
    } on SocketException catch (e) {
      throw ApiException(ApiFailure.unreachable, e.message);
    } on http.ClientException catch (e) {
      throw ApiException(ApiFailure.unreachable, e.message);
    } on HttpException catch (e) {
      throw ApiException(ApiFailure.unreachable, e.message);
    }
    if (res.statusCode == 401) throw ApiException(ApiFailure.unauthorized, _extractErrorCode(res.bodyBytes), 401);
    if (res.statusCode == 403) throw ApiException(ApiFailure.forbidden, _extractErrorCode(res.bodyBytes), 403);
    Object? json;
    try {
      json = await decodeJsonBytesAsync(res.bodyBytes);
    } on FormatException {
      throw ApiException(ApiFailure.badResponse, 'HTTP ${res.statusCode}, not JSON', res.statusCode);
    }
    if (res.statusCode >= 400 && !(json is Map && json['ok'] == false)) throw ApiException(ApiFailure.badResponse, 'HTTP ${res.statusCode}', res.statusCode);
    return json;
  }

  @override
  void close() => _client.close();
}

/// The status and headers of a GET read as it comes, and its body.
class StreamedAnswer {
  const StreamedAnswer({required this.status, required this.headers, required this.body});

  final int status;
  final Map<String, String> headers;
  final Stream<List<int>> body;
}

/// Phone-API calls on top of [BotsApi].
extension PhoneRoutes on BotsApi {
  Future<Hello> hello() async {
    final h = Hello.parse(await get('mobile/hello'));
    if (h == null) throw const ApiException(ApiFailure.badResponse, 'mobile/hello');
    return h;
  }

  Future<BotsState> state() async => BotsState.parse(await get('state'));

  Future<LiveSnapshot?> activity() async => LiveSnapshot.parse(await get('activity'));
}

/// The answer to a pairing claim.
class ClaimResult {
  const ClaimResult.ok(this.token, this.deviceId) : reason = '';
  const ClaimResult.failed(this.reason)
      : token = '',
        deviceId = '';

  final String token;
  final String deviceId;

  /// `expired`, `invalid`, `too many tries`, or another reason from the computer.
  final String reason;

  bool get ok => token.isNotEmpty;
}

/// `POST mobile/claim { code, name }`, with no token: a pairing code for this phone's own token.
Future<ClaimResult> claimPairing(Uri baseUrl, {required String code, required String name, http.Client? client}) async {
  final api = HttpBotsApi(baseUrl: baseUrl, client: client);
  try {
    final r = await api.post('mobile/claim', {'code': code, 'name': name});
    final token = r['token'];
    if (r['ok'] == true && token is String && token.isNotEmpty) return ClaimResult.ok(token, r['deviceId'] is String ? r['deviceId'] as String : '');
    return ClaimResult.failed(r['reason'] is String ? r['reason'] as String : 'invalid');
  } finally {
    if (client == null) api.close();
  }
}
