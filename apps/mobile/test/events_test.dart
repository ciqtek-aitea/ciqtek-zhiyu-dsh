import 'dart:async';
import 'dart:convert';

import 'package:dsh_bots/core/api.dart';
import 'package:dsh_bots/core/sse.dart';
import 'package:dsh_bots/state/event_stream.dart';
import 'package:flutter_test/flutter_test.dart';

/// Decodes [chunks] (each a list of bytes) as one stream.
Future<List<SseEvent>> decode(List<List<int>> chunks) => Stream<List<int>>.fromIterable(chunks).transform(const SseDecoder()).toList();

List<int> b(String s) => utf8.encode(s);

/// Splits [bytes] into pieces of [n] bytes, cutting through lines and multi-byte characters.
List<List<int>> pieces(List<int> bytes, int n) => [for (var i = 0; i < bytes.length; i += n) bytes.sublist(i, i + n > bytes.length ? bytes.length : i + n)];

void main() {
  group('SseDecoder', () {
    const body = 'event: hello\ndata: {"at":1,"botsVersion":"0.24.0"}\n\n'
        ': ping\n\n'
        'event: message\ndata: {"id":"p1","bots":["b1"],"topic":"写好了"}\n\n'
        'event: state\ndata: {"stamp":"abc","version":3,"messageCount":9}\n\n';

    test('events of the plugin, comments left out', () async {
      final events = await decode([b(body)]);
      expect(events.map((e) => e.event), ['hello', 'message', 'state']);
      expect((events[1].json as Map)['topic'], '写好了');
      expect((events[2].json as Map)['stamp'], 'abc');
    });

    test('the same events however the bytes are split, through lines and characters', () async {
      final bytes = b(body);
      for (final n in [1, 2, 3, 5, 7, 64]) {
        final events = await decode(pieces(bytes, n));
        expect(events.map((e) => e.event), ['hello', 'message', 'state'], reason: 'pieces of $n');
        expect((events[1].json as Map)['topic'], '写好了', reason: 'pieces of $n');
      }
    });

    test('CRLF and CR end lines too; data lines join; one leading space is dropped', () async {
      final events = await decode([b('event: a\r\ndata:  x\r\ndata:y\r\n\r\nevent:b\rdata\r\r')]);
      expect(events.map((e) => e.event), ['a', 'b']);
      expect(events[0].data, ' x\ny');
      expect(events[1].data, '');
    });

    test('a CRLF split between chunks is one line end', () async {
      final events = await decode([b('data: 1\r'), b('\n'), b('\r'), b('\ndata: 2\n\n')]);
      expect(events.map((e) => e.data), ['1', '2']);
    });

    test('no data is no event; an unnamed one is a message; one cut off at the end is dropped', () async {
      final events = await decode([b('event: x\n\nid: 7\ndata: hi\n\nevent: y\ndata: half')]);
      expect(events, hasLength(1));
      expect(events.single.event, 'message');
      expect(events.single.id, '7');
    });

    test('data that is not JSON reads as null, not as an error', () async {
      final events = await decode([b('event: state\ndata: {oops\n\n')]);
      expect(events.single.json, isNull);
    });
  });

  group('EventStream', () {
    // Fast backoff, a short "healthy" time.
    Duration quick(int _) => const Duration(milliseconds: 5);

    StreamedAnswer ok(Stream<List<int>> body) => StreamedAnswer(status: 200, headers: const {}, body: body);

    test('hello means streaming; every event goes on', () async {
      final body = StreamController<List<int>>();
      final modes = <LiveMode>[];
      final events = <String>[];
      final s = EventStream(open: (_) async => ok(body.stream), onEvent: (e) => events.add(e.event), onMode: modes.add, onFatal: (_) => fail('no fatal'), backoff: quick);
      s.start();
      body.add(b('event: hello\ndata: {}\n\nevent: activity\ndata: {"bots":{}}\n\n'));
      await pumpEventQueue();
      expect(modes, [LiveMode.streaming]);
      expect(events, ['hello', 'activity']);
      s.stop();
      await body.close();
    });

    test('a Bots without the route (404) polls for good', () async {
      var opened = 0;
      final modes = <LiveMode>[];
      final s = EventStream(
        open: (_) async {
          opened++;
          return StreamedAnswer(status: 404, headers: const {}, body: Stream.value(b('{"ok":false}')));
        },
        onEvent: (_) {},
        onMode: modes.add,
        onFatal: (_) {},
        backoff: quick,
      );
      s.start();
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(modes, [LiveMode.polling]);
      expect(opened, 1, reason: 'not tried again');
      s.stop();
    });

    test('two failures in a row poll meanwhile; it keeps trying, and a stream that says hello stops the polling', () async {
      var opened = 0;
      final modes = <LiveMode>[];
      final good = StreamController<List<int>>();
      final s = EventStream(
        open: (_) async {
          opened++;
          if (opened == 1) throw const ApiException(ApiFailure.unreachable, 'refused');
          if (opened == 2) return ok(Stream.value(b('event: hello\ndata: {}\n\n'))); // says hello, then ends at once
          if (opened == 3) throw const ApiException(ApiFailure.unreachable, 'refused');
          return ok(good.stream);
        },
        onEvent: (_) {},
        onMode: modes.add,
        onFatal: (_) {},
        backoff: quick,
        healthyAfter: const Duration(seconds: 30),
      );
      s.start();
      await Future<void>.delayed(const Duration(milliseconds: 100));
      good.add(b('event: hello\ndata: {}\n\n'));
      await pumpEventQueue();
      // 1 failed; 2 said hello (streaming) and ended (2nd failure in a row: it was not up long enough to count as
      // healthy); 3 failed (3rd); 4 says hello.
      expect(modes, [LiveMode.streaming, LiveMode.polling, LiveMode.streaming]);
      expect(opened, 4);
      s.stop();
      await good.close();
    });

    test('a stream that stayed up long enough forgives the failures before it', () async {
      var opened = 0;
      final first = StreamController<List<int>>();
      final modes = <LiveMode>[];
      final s = EventStream(
        open: (_) async {
          opened++;
          if (opened == 1) throw const ApiException(ApiFailure.unreachable);
          if (opened == 2) return ok(first.stream);
          return ok(const Stream<List<int>>.empty());
        },
        onEvent: (_) {},
        onMode: modes.add,
        onFatal: (_) {},
        backoff: (_) => const Duration(milliseconds: 5),
        healthyAfter: const Duration(milliseconds: 20),
      );
      s.start();
      await Future<void>.delayed(const Duration(milliseconds: 30));
      first.add(b('event: hello\ndata: {}\n\n'));
      await Future<void>.delayed(const Duration(milliseconds: 40));
      expect(s.failures, 0);
      // It drops: one failure, not two, so no polling yet.
      await first.close();
      await Future<void>.delayed(const Duration(milliseconds: 2));
      expect(modes, [LiveMode.streaming]);
      s.stop();
    });

    test('a refused token ends it as the link failing', () async {
      ApiException? fatal;
      var opened = 0;
      final s = EventStream(
        open: (_) async {
          opened++;
          throw const ApiException(ApiFailure.unauthorized);
        },
        onEvent: (_) {},
        onMode: (_) {},
        onFatal: (e) => fatal = e,
        backoff: quick,
      );
      s.start();
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(fatal?.failure, ApiFailure.unauthorized);
      expect(opened, 1);
    });

    test('stop ends the stream it holds and opens no other', () async {
      Future<void>? abort;
      var opened = 0;
      final body = StreamController<List<int>>();
      final s = EventStream(
        open: (a) async {
          opened++;
          abort = a;
          return ok(body.stream);
        },
        onEvent: (_) {},
        onMode: (_) {},
        onFatal: (_) {},
        backoff: quick,
      );
      s.start();
      await pumpEventQueue();
      s.stop();
      var aborted = false;
      unawaited(abort!.then((_) => aborted = true));
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(aborted, isTrue);
      expect(opened, 1);
      await body.close();
    });
  });
}
