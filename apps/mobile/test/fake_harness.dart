import 'dart:async';
import 'dart:convert';
import 'dart:io';

/// A stand-in for the plugin's phone port that checks what the contract says it checks: a Bearer token, no browser
/// headers, a Host that is the address it listens on (or loopback). It records every request.
class FakeHarness {
  FakeHarness._(this._server, this.token);

  static Future<FakeHarness> start({String token = 'tok', String bindHost = '127.0.0.1'}) async {
    final server = await HttpServer.bind(bindHost, 0);
    final h = FakeHarness._(server, token);
    server.listen(h._handle);
    return h;
  }

  final HttpServer _server;
  String token;
  final List<HttpRequest> requests = [];
  final List<Map<String, String>> seenHeaders = [];
  final Map<String, String> claimCodes = {'good': 'device-token'};
  int apiVersion = 1;

  /// Answer every request as a refused browser request would be.
  bool forbidAll = false;

  /// Close this many next connections without an answer, as a kept-alive connection closed under a request.
  int dropNext = 0;
  Map<String, Object?> state = {
    'bots': [
      {'id': 'b1', 'name': 'Atlas', 'handle': 'atlas', 'role': 'primary', 'avatar': {'kind': 'initials', 'color': '#4d6bfe'}, 'status': 'idle', 'asking': 0},
      {'id': 'b2', 'name': 'Forge', 'handle': 'forge', 'role': 'bot', 'team': 'opc', 'avatar': {'kind': 'image', 'url': '/__dsh_bots/avatar/b2?v=1', 'color': '#00aa88'}, 'status': 'running', 'activity': {'kind': 'tool', 'tool': 'bash', 'detail': 'npm test'}, 'asking': 2},
      {'id': 'b3', 'name': 'Compass', 'handle': 'ops', 'role': 'bot', 'team': 'opc', 'lead': true, 'avatar': {'kind': 'initials', 'color': '#aa5500'}, 'status': 'idle'},
    ],
    'primaryId': 'b1',
    'teams': [
      {'id': 'opc', 'name': {'en': 'One-person company', 'zh': '一人公司'}, 'color': '#aa5500', 'members': ['b3', 'b2'], 'lead': 'b3'},
    ],
    'version': 7,
    'botsVersion': '0.24.0',
    'asks': [
      {'id': 'ask-1', 'botId': 'b2', 'sessionId': 's2', 'questions': [{'id': 'q1', 'question': 'Which branch?'}]},
      {'id': 'ask-2', 'botId': 'b2', 'sessionId': 's2', 'native': true, 'approval': {'tool': 'bash'}, 'questions': [{'id': 'c1', 'question': 'Run it?'}]},
    ],
    'attention': [
      {'id': 't1', 'title': 'Fix CI', 'botId': 'b2', 'stage': 'failed'},
    ],
    'taskActivity': {},
  };
  Map<String, Object?> activity = {'ok': true, 'at': 1, 'bots': {}, 'taskActivity': {}};

  /// Answer `events` with 404, as a Bots before 0.24 does.
  bool eventsMissing = false;
  final List<HttpResponse> _streams = [];

  /// Event streams open now.
  int get streams => _streams.length;

  /// Sends an event to every open stream.
  Future<void> emit(String event, Object data) async {
    for (final r in [..._streams]) {
      r.write('event: $event\ndata: ${jsonEncode(data)}\n\n');
      await r.flush();
    }
  }

  /// Ends every open stream (the plugin stopping).
  Future<void> endStreams() async {
    for (final r in [..._streams]) {
      _streams.remove(r);
      await r.close();
    }
  }

  int get port => _server.port;
  Uri get url => Uri.parse('http://127.0.0.1:$port');

  Future<void> close() async {
    for (final r in [..._streams]) {
      _streams.remove(r);
      unawaited(r.close().then((_) {}, onError: (Object _) {}));
    }
    await _server.close(force: true);
  }

  Future<void> _handle(HttpRequest req) async {
    requests.add(req);
    final headers = <String, String>{};
    req.headers.forEach((k, v) => headers[k] = v.join(','));
    seenHeaders.add(headers);
    final res = req.response;
    if (dropNext > 0) {
      dropNext--;
      (await res.detachSocket(writeHeaders: false)).destroy();
      return;
    }
    Future<void> send(int status, Object body) async {
      res.statusCode = status;
      res.headers.contentType = ContentType.json;
      res.write(jsonEncode(body));
      await res.close();
    }

    if (forbidAll || headers.containsKey('origin') || headers.containsKey('sec-fetch-site')) return send(403, {'ok': false, 'reason': 'forbidden'});
    final host = (headers['host'] ?? '').replaceAll(RegExp(r':\d+$'), '');
    if (!['127.0.0.1', 'localhost', '[::1]', _server.address.address].contains(host)) return send(403, {'ok': false, 'reason': 'forbidden'});
    final path = req.uri.path;
    if (path == '/__dsh_bots/mobile/claim' && req.method == 'POST') {
      final body = jsonDecode(await utf8.decoder.bind(req).join()) as Map;
      final t = claimCodes.remove(body['code']);
      if (body['code'] == 'old') return send(200, {'ok': false, 'reason': 'expired'});
      if (t == null) return send(200, {'ok': false, 'reason': 'invalid'});
      token = t;
      return send(200, {'ok': true, 'token': t, 'deviceId': 'dev-1'});
    }
    if (headers['authorization'] != 'Bearer $token') return send(401, {'ok': false, 'reason': 'unauthorized'});
    switch (path) {
      case '/__dsh_bots/mobile/hello':
        return send(200, {'ok': true, 'apiVersion': apiVersion, 'botsVersion': '0.24.0', 'host': {'name': 'mac-mini', 'os': 'darwin'}, 'via': 'local'});
      case '/__dsh_bots/state':
        return send(200, state);
      case '/__dsh_bots/activity':
        return send(200, activity);
      case '/__dsh_bots/events':
        if (eventsMissing) return send(404, {'ok': false, 'reason': 'no such route'});
        res.statusCode = 200;
        res.headers.contentType = ContentType('text', 'event-stream', charset: 'utf-8');
        res.bufferOutput = false;
        res.write('event: hello\ndata: ${jsonEncode({'at': 1, 'botsVersion': '0.24.0'})}\n\n');
        await res.flush();
        _streams.add(res);
        unawaited(res.done.then((_) {}, onError: (Object _) {}).whenComplete(() => _streams.remove(res)));
        return;
      case '/__dsh_bots/save':
        final body = jsonDecode(await utf8.decoder.bind(req).join());
        return send(200, {'ok': true, 'echo': body, 'type': headers['content-type']});
      default:
        return send(404, {'ok': false, 'reason': 'no such route'});
    }
  }
}
