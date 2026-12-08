import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:dartssh2/dartssh2.dart';
import 'package:dsh_bots/core/api.dart';
import 'package:dsh_bots/core/sse.dart';
import 'package:dsh_bots/transport/link.dart';
import 'package:dsh_bots/transport/local_forward.dart';
import 'package:dsh_bots/transport/ssh_link.dart';
import 'package:dsh_bots/transport/tailscale_link.dart';
import 'package:flutter_test/flutter_test.dart';

import 'fake_harness.dart';

/// A forwarded channel whose two ends the test holds: what the "computer" sends goes into [down], what the phone sends
/// comes out of [up]. Like dartssh2's channel, a paused [down] means the computer is told to wait, and [up] is taken
/// only as fast as its listener reads.
class PipeChannel extends SSHSocket {
  final down = StreamController<Uint8List>();
  final up = StreamController<List<int>>();
  final _done = Completer<void>();

  @override
  Stream<Uint8List> get stream => down.stream;

  @override
  StreamSink<List<int>> get sink => up.sink;

  @override
  Future<void> get done => _done.future;

  @override
  Future<void> close() async {
    if (!_done.isCompleted) _done.complete();
  }

  @override
  void destroy() {
    if (!_done.isCompleted) _done.complete();
  }
}

/// A forwarded channel stood in for by a plain TCP connection to the fake phone port.
class SocketChannel extends SSHSocket {
  SocketChannel(this._s);

  final Socket _s;

  @override
  Stream<Uint8List> get stream => _s;

  @override
  StreamSink<List<int>> get sink => _s;

  @override
  Future<void> get done => _s.done;

  @override
  Future<void> close() => _s.close();

  @override
  void destroy() => _s.destroy();
}

void main() {
  late FakeHarness harness;
  setUp(() async => harness = await FakeHarness.start());
  tearDown(() => harness.close());

  group('HttpBotsApi', () {
    test('sends the token and never a browser header', () async {
      final api = HttpBotsApi(baseUrl: harness.url, token: 'tok');
      final hello = await api.hello();
      expect(hello.apiVersion, 1);
      expect(hello.hostName, 'mac-mini');
      final s = await api.state();
      expect(s.bots.map((b) => b.handle), ['atlas', 'forge', 'ops']);
      expect(s.asks, 2);
      expect(s.attention, 1);
      for (final h in harness.seenHeaders) {
        expect(h['authorization'], 'Bearer tok');
        expect(h.containsKey('origin'), isFalse);
        expect(h.containsKey('sec-fetch-site'), isFalse);
      }
      final r = await api.post('save', {'bot': {'name': 'x'}});
      expect(r['ok'], isTrue);
      expect(r['type'], startsWith('application/json'));
      expect(r['echo'], {'bot': {'name': 'x'}});
      api.close();
    });

    test('401 and 403 are told apart', () async {
      final wrong = HttpBotsApi(baseUrl: harness.url, token: 'nope');
      await expectLater(wrong.get('state'), throwsA(isA<ApiException>().having((e) => e.failure, 'failure', ApiFailure.unauthorized)));
      wrong.close();
      harness.forbidAll = true;
      final api = HttpBotsApi(baseUrl: harness.url, token: 'tok');
      await expectLater(api.get('state'), throwsA(isA<ApiException>().having((e) => e.failure, 'failure', ApiFailure.forbidden)));
      api.close();
    });

    test('nothing listening is unreachable', () async {
      final port = harness.port;
      await harness.close();
      final api = HttpBotsApi(baseUrl: Uri.parse('http://127.0.0.1:$port'), token: 'tok');
      await expectLater(api.get('state'), throwsA(isA<ApiException>().having((e) => e.failure, 'failure', ApiFailure.unreachable)));
      api.close();
      harness = await FakeHarness.start(); // for tearDown
    });

    test('a connection closed under a GET is asked again once; a POST is not sent twice', () async {
      final api = HttpBotsApi(baseUrl: harness.url, token: 'tok');
      harness.dropNext = 1;
      expect((await api.get('state') as Map)['bots'], hasLength(3));
      harness.dropNext = 2;
      await expectLater(api.get('state'), throwsA(isA<ApiException>().having((e) => e.failure, 'failure', ApiFailure.unreachable)));
      harness.dropNext = 1;
      final before = harness.requests.length;
      await expectLater(api.post('save', {'x': 1}), throwsA(isA<ApiException>()));
      expect(harness.requests.length - before, 1);
      api.close();
    });

    test('a pairing claim carries no token', () async {
      final ok = await claimPairing(harness.url, code: 'good', name: 'iPhone');
      expect(ok.ok, isTrue);
      expect(ok.token, 'device-token');
      expect(ok.deviceId, 'dev-1');
      expect(harness.seenHeaders.last.containsKey('authorization'), isFalse);
      expect((await claimPairing(harness.url, code: 'good', name: 'iPhone')).reason, 'invalid', reason: 'a code is used once');
      expect((await claimPairing(harness.url, code: 'old', name: 'iPhone')).reason, 'expired');
    });
  });

  group('LocalForwarder', () {
    test('carries each HTTP connection through its own channel', () async {
      var dials = 0;
      final fwd = await LocalForwarder.start(() async {
        dials++;
        return SocketChannel(await Socket.connect(InternetAddress.loopbackIPv4, harness.port));
      });
      final api = HttpBotsApi(baseUrl: Uri.parse('http://127.0.0.1:${fwd.port}'), token: 'tok');
      final s = await api.state();
      expect(s.bots, hasLength(3));
      // Several at once, each a connection of its own.
      final many = await Future.wait([for (var i = 0; i < 5; i++) api.get('activity')]);
      expect(many, everyElement(isA<Map<String, Object?>>()));
      expect(dials, greaterThanOrEqualTo(1));
      // The plugin sees a loopback Host (the phone's own forward port), which it accepts.
      expect(harness.seenHeaders.first['host'], '127.0.0.1:${fwd.port}');
      api.close();
      await fwd.close();
    });

    test('a channel that cannot open leaves its reason for the error shown', () async {
      final fwd = await LocalForwarder.start(() async => throw SSHChannelOpenError(1, 'administratively prohibited: open failed'));
      final api = HttpBotsApi(baseUrl: Uri.parse('http://127.0.0.1:${fwd.port}'), token: 'tok', timeout: const Duration(seconds: 5));
      await expectLater(api.get('state'), throwsA(isA<ApiException>().having((e) => e.failure, 'failure', ApiFailure.unreachable)));
      expect(forwardFailure(fwd.lastError, 7878).step, ConnectStep.forwardProhibited);
      api.close();
      await fwd.close();
    });

    test('closing it ends open connections', () async {
      final fwd = await LocalForwarder.start(() async => SocketChannel(await Socket.connect(InternetAddress.loopbackIPv4, harness.port)));
      final port = fwd.port;
      await fwd.close();
      await expectLater(Socket.connect(InternetAddress.loopbackIPv4, port), throwsA(isA<SocketException>()));
    });
  });

  group('event stream', () {
    Future<void> readsEvents(Uri base) async {
      final api = HttpBotsApi(baseUrl: base, token: 'tok');
      final abort = Completer<void>();
      final answer = await api.open('events', abort: abort.future, accept: 'text/event-stream');
      expect(answer.status, 200);
      final events = StreamIterator(answer.body.transform(const SseDecoder()));
      expect(await events.moveNext(), isTrue);
      expect(events.current.event, 'hello');
      // Long after the 20 s request timeout would have cut a plain call: the stream has none once it answered.
      await harness.emit('message', {'id': 'p1', 'bots': ['b1']});
      expect(await events.moveNext(), isTrue);
      expect(events.current.event, 'message');
      expect((events.current.json as Map)['bots'], ['b1']);
      await harness.emit('state', {'stamp': 's2', 'version': 2, 'messageCount': 3});
      expect(await events.moveNext(), isTrue);
      expect(events.current.event, 'state');
      abort.complete();
      await events.cancel();
      api.close();
    }

    test('directly', () => readsEvents(harness.url));

    test('through the SSH forward, which holds the channel open', () async {
      final fwd = await LocalForwarder.start(() async => SocketChannel(await Socket.connect(InternetAddress.loopbackIPv4, harness.port)));
      await readsEvents(Uri.parse('http://127.0.0.1:${fwd.port}'));
      await fwd.close();
    });

    test('a Bots without it answers 404', () async {
      harness.eventsMissing = true;
      final api = HttpBotsApi(baseUrl: harness.url, token: 'tok');
      expect((await api.open('events')).status, 404);
      api.close();
    });

    test('a refused token is an error, not a stream', () async {
      final api = HttpBotsApi(baseUrl: harness.url, token: 'nope');
      await expectLater(api.open('events'), throwsA(isA<ApiException>().having((e) => e.failure, 'failure', ApiFailure.unauthorized)));
      api.close();
    });
  });

  group('forward backpressure', () {
    const chunk = 64 * 1024;

    test('computer → phone: a phone that does not read pauses the channel, and nothing is lost', () async {
      final ch = PipeChannel();
      final fwd = await LocalForwarder.start(() async => ch);
      final client = await Socket.connect(InternetAddress.loopbackIPv4, fwd.port);
      // The computer sends as long as the channel is not paused, up to 64 MB.
      var sent = 0;
      var pausedSeen = false;
      final producing = () async {
        while (sent < 64 * 1024 * 1024) {
          if (ch.down.isPaused) {
            pausedSeen = true;
            await Future<void>.delayed(const Duration(milliseconds: 5));
            continue;
          }
          ch.down.add(Uint8List(chunk));
          sent += chunk;
          await Future<void>.delayed(Duration.zero);
        }
      }();
      // The phone reads nothing for a while.
      final reading = Completer<void>();
      var got = 0;
      final sub = client.listen((d) => got += d.length, onDone: reading.complete);
      sub.pause();
      await Future<void>.delayed(const Duration(milliseconds: 500));
      expect(pausedSeen, isTrue, reason: 'the channel was paused');
      expect(sent, lessThan(32 * 1024 * 1024), reason: 'what was sent is held by socket buffers, not piled up in memory');
      final held = sent;
      await Future<void>.delayed(const Duration(milliseconds: 200));
      expect(sent, held, reason: 'nothing more while the phone does not read');
      // Then it reads: everything arrives.
      sub.resume();
      await producing;
      await ch.down.close();
      await reading.future;
      expect(got, sent);
      await fwd.close();
    });

    test('phone → computer: a computer that does not take more holds the phone\'s writes back', () async {
      final ch = PipeChannel();
      var taken = 0;
      final intake = ch.up.stream.listen((d) => taken += d.length);
      intake.pause();
      final fwd = await LocalForwarder.start(() async => ch);
      final client = await Socket.connect(InternetAddress.loopbackIPv4, fwd.port);
      var written = 0;
      final writing = () async {
        while (written < 64 * 1024 * 1024) {
          client.add(Uint8List(chunk));
          await client.flush();
          written += chunk;
        }
        await client.close();
      }();
      await Future<void>.delayed(const Duration(milliseconds: 500));
      expect(taken, 0);
      expect(written, lessThan(32 * 1024 * 1024), reason: 'the phone\'s writes wait on the computer');
      intake.resume();
      await writing;
      await ch.up.done.timeout(const Duration(seconds: 20), onTimeout: () {});
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(taken, written);
      await intake.cancel();
      await fwd.close();
    });
  });

  group('TailscaleLink', () {
    test('connects with the device token', () async {
      harness.token = 'device-token';
      final link = await TailscaleLink.connect(host: '127.0.0.1', port: harness.port, token: 'device-token');
      expect(link.hello.botsVersion, '0.24.0');
      expect(link.isClosed, isFalse);
      await link.close();
      expect(link.isClosed, isTrue);
    });

    test('a removed phone is told to pair again', () async {
      await expectLater(
        TailscaleLink.connect(host: '127.0.0.1', port: harness.port, token: 'revoked'),
        throwsA(isA<ConnectError>().having((e) => e.step, 'step', ConnectStep.unauthorizedDevice)),
      );
    });

    test('an old Bots is told to update', () async {
      harness.apiVersion = 0;
      await expectLater(
        TailscaleLink.connect(host: '127.0.0.1', port: harness.port, token: 'tok'),
        throwsA(isA<ConnectError>().having((e) => e.step, 'step', ConnectStep.botsTooOld)),
      );
    });

    test('an address nobody answers on', () async {
      final port = harness.port;
      await harness.close();
      await expectLater(
        TailscaleLink.connect(host: '127.0.0.1', port: port, token: 'tok'),
        throwsA(isA<ConnectError>().having((e) => e.step, 'step', ConnectStep.tailscaleUnreachable).having((e) => e.args['port'], 'port', '$port')),
      );
      harness = await FakeHarness.start();
    });
  });

  group('SshLink', () {
    test('a host nobody answers on is unreachable', () async {
      final free = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
      final port = free.port;
      await free.close();
      await expectLater(
        SshLink.connect(SshTarget(host: '127.0.0.1', port: port, user: 'me', password: 'x')),
        throwsA(isA<ConnectError>().having((e) => e.step, 'step', ConnectStep.sshUnreachable)),
      );
    });
  });
}
