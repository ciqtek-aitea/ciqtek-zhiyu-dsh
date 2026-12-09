import 'dart:async';
import 'dart:convert';

import 'package:dsh_bots/core/api.dart';
import 'package:dsh_bots/core/stores.dart';
import 'package:dsh_bots/push/push.dart';
import 'package:dsh_bots/push/push_state.dart';
import 'package:dsh_bots/state/providers.dart';
import 'package:dsh_bots/push/webpush.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

/// The computer's side for these tests: GET mobile/push and the subscriptions it got.
class FakeApi extends BotsApi {
  FakeApi({this.relay = 'https://relay.test', this.vapid = 'BVAPID', this.has = true});
  String relay;
  String vapid;
  bool has;
  final posts = <(String, Map<String, Object?>)>[];

  @override
  Uri get baseUrl => Uri.parse('http://127.0.0.1:1');
  @override
  Map<String, String> get headers => const {};
  @override
  Future<Object?> get(String path, {Map<String, String> extraHeaders = const {}}) async {
    if (!has) throw const ApiException(ApiFailure.badResponse, 'HTTP 404, not JSON');
    return {'ok': true, 'vapid': vapid, 'relay': relay, 'phones': []};
  }

  @override
  Future<Map<String, Object?>> post(String path, Map<String, Object?> body, {Duration? timeout, Map<String, String> extraHeaders = const {}}) async {
    posts.add((path, body));
    return {'ok': true};
  }

  @override
  Future<StreamedAnswer> open(String path, {Future<void>? abort, String accept = '*/*', Map<String, String> extra = const {}}) => throw UnimplementedError();

  @override
  void close() {}
}

class FakeNative implements NativePush {
  @override
  String platform = 'ios';
  String perm = 'granted';
  String tok = 'ab' * 32;
  final saved = <String, PushKeys>{};
  @override
  Future<String> permission() async => perm;
  @override
  Future<bool> requestPermission() async => (perm = 'granted') == 'granted';
  @override
  Future<({String token, String env})?> token() async => (token: tok, env: 'sandbox');
  @override
  Future<void> saveKeys(String id, String computerId, PushKeys keys) async => saved[id] = keys;
  @override
  Future<void> deleteKeys(String id) async => saved.remove(id);
  @override
  Future<void> openSettings() async {}
  String? shown;
  @override
  Future<void> showing(String? computerId) async => shown = computerId;
  int badge = 0;
  @override
  Future<void> setBadge(int count) async => badge = count;
  final tapped = StreamController<Map<String, String>>.broadcast();
  @override
  Stream<Map<String, String>> taps() => tapped.stream;
}

void main() {
  test('decrypts RFC 8291’s example', () {
    final keys = PushKeys(privateKey: unb64u('q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94'), auth: unb64u('BTBZMqHH6r4Tts7J_aSIgg'));
    expect(b64u(keys.publicKey), 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4');
    final body = unb64u('DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
    expect(utf8.decode(decryptWebPush(body, keys)), 'When I grow up, I want to be a watermelon');
    // Another phone's keys cannot open it.
    expect(() => decryptWebPush(body, PushKeys.generate()), throwsA(isA<WebPushException>()));
    expect(() => decryptWebPush(body.sublist(0, 50), keys), throwsA(isA<WebPushException>()));
  });

  test('keys made here are valid and read back', () {
    final k = PushKeys.generate();
    expect(k.publicKey.length, 65);
    expect(k.publicKey[0], 4);
    expect(k.auth.length, 16);
    final back = PushKeys.fromJson(jsonDecode(jsonEncode(k.toJson())))!;
    expect(back.publicKey, k.publicKey);
    expect(PushKeys.generate().privateKey, isNot(k.privateKey));
  });

  test('the payload Bots sends', () {
    final m = PushMessage.parse(utf8.encode('{"title":"Atlas 在问你","body":"部署到哪台？","kind":"ask","ask":"ask-1","bot":"atlas","badge":2}'))!;
    expect(m.title, 'Atlas 在问你');
    expect(m.badge, 2);
    expect(m.route, {'kind': 'ask', 'bot': 'atlas', 'ask': 'ask-1'});
    expect(PushMessage.parse(utf8.encode('not json')), isNull);
  });

  group('registrar', () {
    late List<http.Request> calls;
    late int putStatus;
    late MockClient relay;
    setUp(() {
      calls = [];
      putStatus = 200;
      var n = 0;
      relay = MockClient((req) async {
        calls.add(req);
        if (req.url.host == 'down.test') throw http.ClientException('connection refused');
        if (req.method == 'POST') {
          n++;
          return http.Response(jsonEncode({'id': 'ep$n', 'secret': 'sec$n', 'endpoint': '${req.url.origin}/w/ep$n'}), 201);
        }
        if (req.method == 'PUT') return http.Response(jsonEncode({'id': 'x'}), putStatus);
        return http.Response('', 204);
      });
    });

    test('registers once, then subscribes on the computer at each connection', () async {
      final native = FakeNative();
      final r = PushRegistrar(native: native, secrets: MemoryStore(), client: relay);
      final api = FakeApi();
      final reg = (await r.enable('c1', api, name: 'iPhone', lang: 'zh'))!;
      expect(reg.endpoint, 'https://relay.test/w/ep1');
      expect(calls.single.method, 'POST');
      expect(jsonDecode(calls.single.body), {'platform': 'ios', 'token': 'ab' * 32, 'env': 'sandbox', 'vapid': 'BVAPID'});
      expect(native.saved.keys, ['ep1']);
      final (path, body) = api.posts.single;
      expect(path, 'mobile/push/subscribe');
      expect(body['endpoint'], 'https://relay.test/w/ep1');
      expect((body['keys'] as Map)['p256dh'], b64u(native.saved['ep1']!.publicKey));
      expect(body['lang'], 'zh');
      // Next connection: nothing new at the relay.
      await r.enable('c1', api, name: 'iPhone', lang: 'zh');
      expect(calls.length, 1);
      expect(api.posts.length, 2);
      // A new device token: updated at the relay.
      native.tok = 'cd' * 32;
      await r.enable('c1', api, name: 'iPhone', lang: 'zh');
      expect(calls.last.method, 'PUT');
      expect(calls.last.headers['authorization'], 'Bearer sec1');
      expect((await r.registration('c1'))!.token, 'cd' * 32);
    });

    test('the relay forgot it: registers again; the computer moved to another relay: the old one is dropped', () async {
      final native = FakeNative();
      final r = PushRegistrar(native: native, secrets: MemoryStore(), client: relay);
      final api = FakeApi();
      await r.enable('c1', api, name: 'iPhone', lang: 'en');
      native.tok = 'ef' * 32;
      putStatus = 404;
      final again = (await r.enable('c1', api, name: 'iPhone', lang: 'en'))!;
      expect(again.id, 'ep2');
      expect(native.saved.keys, ['ep2']);
      api.relay = 'https://other.test';
      final moved = (await r.enable('c1', api, name: 'iPhone', lang: 'en'))!;
      expect(moved.relay, 'https://other.test');
      expect(calls.any((c) => c.method == 'DELETE' && c.url.toString() == 'https://relay.test/v1/endpoints/ep2'), isTrue);
    });

    test('no permission, an older Bots, and turning it off', () async {
      final native = FakeNative()..perm = 'denied';
      final r = PushRegistrar(native: native, secrets: MemoryStore(), client: relay);
      final api = FakeApi();
      await expectLater(r.enable('c1', api, name: 'p', lang: 'en'), throwsA(isA<PushException>().having((e) => e.code, 'code', 'permission')));
      native.perm = 'default';
      expect(await r.enable('c1', api, name: 'p', lang: 'en', ask: true), isNotNull);
      expect(await r.enable('c2', FakeApi(has: false), name: 'p', lang: 'en'), isNull);
      await r.disable('c1', api: api);
      expect(api.posts.last.$1, 'mobile/push/unsubscribe');
      expect(calls.last.method, 'DELETE');
      expect(await r.registration('c1'), isNull);
      expect(native.saved, isEmpty);
    });

    test('per computer: on after connecting, kinds, off, and forgotten with the computer', () async {
      final native = FakeNative();
      final store = MemoryStore();
      final registrar = PushRegistrar(native: native, secrets: store, client: relay);
      final c = ProviderContainer(overrides: [
        prefsProvider.overrideWithValue(store),
        secretsProvider.overrideWithValue(store),
        nativePushProvider.overrideWithValue(native),
        pushRegistrarProvider.overrideWithValue(registrar),
      ]);
      addTearDown(c.dispose);
      final push = c.read(pushProvider.notifier);
      final api = FakeApi();
      await push.sync('c1', api);
      expect(c.read(pushProvider)['c1']!.outcome, 'on');
      expect(api.posts.single.$2['kinds'], kPushKinds);
      // Fewer kinds: kept, and sent at the next connection.
      await push.setKinds('c1', ['asks']);
      await push.sync('c1', api);
      expect(api.posts.last.$2['kinds'], ['asks']);
      // Off (not connected now): forgotten by the relay, and not subscribed again.
      await push.setOn('c1', false);
      expect(c.read(pushProvider)['c1']!.outcome, 'off');
      expect(calls.last.method, 'DELETE');
      await push.sync('c1', api);
      expect(api.posts.length, 2);
      // On again: at the next connection.
      await push.setOn('c1', true);
      expect(c.read(pushProvider)['c1']!.outcome, 'later');
      await push.sync('c1', api);
      expect(c.read(pushProvider)['c1']!.outcome, 'on');
      expect(native.saved.length, 1);
      // An older Bots, a relay that is down.
      await push.sync('c2', FakeApi(has: false));
      expect(c.read(pushProvider)['c2']!.outcome, 'unsupported');
      await push.sync('c3', FakeApi(relay: 'https://down.test'));
      expect(c.read(pushProvider)['c3']!.outcome, 'relay');
      // Removing the computer drops its registration and settings.
      await push.forget('c1');
      expect(await registrar.registration('c1'), isNull);
      expect(native.saved, isEmpty);
      expect(store.values.keys.where((k) => k.contains('c1')), isEmpty);
    });
  });
}
