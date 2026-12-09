// A handed-over file is downloaded once and kept: tapped again, the computer is asked whether it changed.
import 'dart:convert';
import 'dart:io';

import 'package:dsh_bots/core/api.dart';
import 'package:dsh_bots/core/timeline.dart';
import 'package:dsh_bots/ui/chat_widgets.dart';
import 'package:flutter_test/flutter_test.dart';

/// A computer serving one file as Bots 0.24.1 does: an ETag, and a 304 when it is what the phone has.
class FileApi extends BotsApi {
  String content = 'v1';
  bool sendsEtag = true;
  bool reachable = true;
  bool gone = false;
  final asked = <Map<String, String>>[];
  int sent = 0;

  String get etag => '"${content.length}-${content.hashCode}"';

  @override
  Uri get baseUrl => Uri.parse('http://127.0.0.1:1');

  @override
  Map<String, String> get headers => const {};

  @override
  Future<Object?> get(String path, {Map<String, String> extraHeaders = const {}}) => throw UnimplementedError();

  @override
  Future<Map<String, Object?>> post(String path, Map<String, Object?> body, {Duration? timeout, Map<String, String> extraHeaders = const {}}) => throw UnimplementedError();

  @override
  Future<StreamedAnswer> open(String path, {Future<void>? abort, String accept = '*/*', Map<String, String> extra = const {}}) async {
    if (!reachable) throw const ApiException(ApiFailure.unreachable, 'timed out');
    asked.add(extra);
    if (gone) return const StreamedAnswer(status: 404, headers: {}, body: Stream<List<int>>.empty());
    if (sendsEtag && extra['if-none-match'] == etag) return StreamedAnswer(status: 304, headers: {'etag': etag}, body: const Stream<List<int>>.empty());
    sent++;
    final bytes = utf8.encode(content);
    return StreamedAnswer(status: 200, headers: {'content-length': '${bytes.length}', if (sendsEtag) 'etag': etag}, body: Stream.value(bytes));
  }

  @override
  void close() {}
}

void main() {
  late Directory root;
  setUp(() => root = Directory.systemTemp.createTempSync('delivered'));
  tearDown(() => root.deleteSync(recursive: true));
  const f = Delivered(path: '/w/out/cover.png', name: 'cover.png', sessionId: 'ticket-t4mra', seq: 95, index: 0);

  test('downloaded once, then kept while it is unchanged; downloaded again once it changed', () async {
    final api = FileApi();
    final first = await downloadDelivered(api, f, root: root);
    expect([await first.readAsString(), api.sent, api.asked.single], ['v1', 1, <String, String>{}]);
    final again = await downloadDelivered(api, f, root: root);
    expect([again.path, await again.readAsString(), api.sent, api.asked.last['if-none-match']], [first.path, 'v1', 1, api.etag]);
    api.content = 'v2, longer';
    expect(await (await downloadDelivered(api, f, root: root)).readAsString(), 'v2, longer');
    expect(api.sent, 2);
    // Out of reach, the copy here is used.
    api.reachable = false;
    expect(await (await downloadDelivered(api, f, root: root)).readAsString(), 'v2, longer');
  });

  test('from a Bots that sends no ETag, downloaded each time; a file gone is forgotten here too', () async {
    final api = FileApi()..sendsEtag = false;
    await downloadDelivered(api, f, root: root);
    await downloadDelivered(api, f, root: root);
    expect(api.sent, 2);
    expect(api.asked.last, isEmpty);
    api.reachable = false;
    await expectLater(downloadDelivered(api, f, root: root), throwsA(isA<ApiException>()));
    api
      ..reachable = true
      ..sendsEtag = true;
    final kept = await downloadDelivered(api, f, root: root);
    api.gone = true;
    await expectLater(downloadDelivered(api, f, root: root), throwsA(isA<DeliveredGone>()));
    expect(kept.parent.existsSync(), isFalse);
  });
}
