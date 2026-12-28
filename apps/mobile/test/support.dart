// The fakes and helpers the widget tests share: a Bots that answers from fixtures, its link, the app on a phone's
// screen.
import 'dart:async';

import 'package:dsh_bots/core/api.dart';
import 'package:dsh_bots/core/computer.dart';
import 'package:dsh_bots/core/models.dart';
import 'package:dsh_bots/core/stores.dart';
import 'package:dsh_bots/push/push.dart';
import 'package:dsh_bots/push/push_state.dart';
import 'package:dsh_bots/push/webpush.dart';
import 'package:dsh_bots/state/providers.dart';
import 'package:dsh_bots/transport/link.dart';
import 'package:dsh_bots/ui/app.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

class FakeApi extends BotsApi {
  FakeApi(this.state);

  Map<String, Object?> state;
  final calls = <String>[];

  /// Answers to other GETs, by path (query included) or by path without its query.
  final Map<String, Object? Function()> gets = {};

  /// POSTs made, in order, and how to answer them by path (else `{ok: true}`).
  final posts = <(String, Map<String, Object?>)>[];
  final Map<String, Map<String, Object?> Function(Map<String, Object?> body)> answers = {};

  /// PATCHes made, in order, and how to answer them by path (else `{ok: true}`).
  final patches = <(String, Map<String, Object?>)>[];
  final Map<String, Map<String, Object?> Function(Map<String, Object?> body)> patchAnswers = {};

  /// PUTs made, in order, and how to answer them by path (else `{ok: true}`).
  final puts = <(String, Map<String, Object?>)>[];
  final Map<String, Map<String, Object?> Function(Map<String, Object?> body)> putAnswers = {};

  /// Extra headers recorded per call.
  final lastHeaders = <String, Map<String, String>>{};

  /// The event stream: null answers 404 (a Bots without it), so the app polls.
  StreamController<List<int>>? events;

  @override
  Uri get baseUrl => Uri.parse('http://127.0.0.1:1');

  @override
  Map<String, String> get headers => const {'authorization': 'Bearer t'};

  /// GETs to fail as unreachable, by path, and how many times.
  final Map<String, int> failNext = {};

  @override
  Future<Object?> get(String path, {Map<String, String> extraHeaders = const {}}) async {
    calls.add(path);
    lastHeaders[path] = extraHeaders;
    if ((failNext[path] ?? 0) > 0) {
      failNext[path] = failNext[path]! - 1;
      throw const ApiException(ApiFailure.unreachable, 'connection closed');
    }
    if (path == 'state') return state;
    if (path == 'activity') return {'ok': true, 'bots': {}, 'taskActivity': {}};
    final answer = gets[path] ?? gets[path.split('?').first];
    if (answer != null) return answer();
    throw const ApiException(ApiFailure.badResponse, 'no such route', 404);
  }

  @override
  Future<Map<String, Object?>> post(String path, Map<String, Object?> body, {Duration? timeout, Map<String, String> extraHeaders = const {}}) async {
    posts.add((path, body));
    lastHeaders[path] = extraHeaders;
    return answers[path]?.call(body) ?? {'ok': true};
  }

  @override
  Future<Map<String, Object?>> patch(String path, Map<String, Object?> body, {Duration? timeout, Map<String, String> extraHeaders = const {}}) async {
    patches.add((path, body));
    lastHeaders[path] = extraHeaders;
    return patchAnswers[path]?.call(body) ?? {'ok': true};
  }

  @override
  Future<Map<String, Object?>> put(String path, Map<String, Object?> body, {Duration? timeout, Map<String, String> extraHeaders = const {}}) async {
    puts.add((path, body));
    lastHeaders[path] = extraHeaders;
    return putAnswers[path]?.call(body) ?? {'ok': true};
  }

  @override
  Future<StreamedAnswer> open(String path, {Future<void>? abort, String accept = '*/*', Map<String, String> extra = const {}}) async {
    calls.add(path);
    final e = events;
    if (path != 'events' || e == null) return StreamedAnswer(status: 404, headers: const {}, body: Stream<List<int>>.empty());
    return StreamedAnswer(status: 200, headers: const {'content-type': 'text/event-stream'}, body: e.stream);
  }

  @override
  void close() {}
}

class FakeLink implements Link {
  FakeLink(this.api);

  @override
  final FakeApi api;
  @override
  Hello get hello => const Hello(apiVersion: 1, botsVersion: '0.24.0', hostName: 'mac-mini', via: 'tailscale');
  @override
  Future<void> get done => Completer<void>().future;
  bool closed = false;
  @override
  bool get isClosed => closed;
  @override
  Future<void> close() async => closed = true;
}

Map<String, Object?> sampleState() => {
      'bots': [
        {'id': 'b1', 'name': 'Atlas', 'handle': 'atlas', 'role': 'primary', 'avatar': {'kind': 'initials', 'color': '#4d6bfe'}},
        {'id': 'b2', 'name': 'Forge', 'handle': 'forge', 'team': 'opc', 'avatar': {'kind': 'initials', 'color': '#00aa88'}, 'status': 'running', 'activity': {'kind': 'tool', 'tool': 'bash', 'detail': 'npm test'}, 'asking': 2},
        {'id': 'b3', 'name': 'Compass', 'handle': 'ops', 'team': 'opc', 'lead': true, 'avatar': {'kind': 'initials', 'color': '#aa5500'}},
      ],
      'primaryId': 'b1',
      'teams': [
        {'id': 'opc', 'name': {'en': 'One-person company', 'zh': '一人公司'}, 'color': '#aa5500'},
      ],
      'asks': [
        {'id': 'ask-1', 'botId': 'b2', 'sessionId': 's-forge', 'at': 1, 'questions': [
          {'id': 'q1', 'question': 'Which branch?', 'options': [{'label': 'main'}, {'label': 'dev'}]},
        ]},
        {'id': 'ask-2', 'botId': 'b2', 'sessionId': 's-forge', 'at': 2, 'native': true, 'approval': {'tool': 'bash', 'display': {'en': 'Run rm -rf build', 'zh': '运行 rm -rf build'}}, 'questions': [
          {'id': 'call-1', 'question': 'Run rm -rf build'},
        ]},
      ],
      'attention': [
        {'id': 'tfail0001', 'title': 'Ship the release', 'botId': 'b3', 'stage': 'failed', 'requester': {'kind': 'user'}, 'createdAt': 1, 'updatedAt': 2, 'lastReport': {'status': 'blocked', 'preview': 'npm publish failed'}},
      ],
    };

/// Atlas's chat: a question and its answer, then a thread under the first message that went on later.
Map<String, Object?> sampleChat() {
  final t = DateTime(2026, 12, 5, 9).millisecondsSinceEpoch;
  const m = 60 * 1000;
  return {
    'items': [
      {'id': 'u1', 'from': 'user', 'to': 'b1', 'kind': 'user', 'text': 'How do I run the tests?', 'at': t},
      {'id': 'a1', 'from': 'b1', 'to': 'user', 'kind': 'dm', 'text': 'Run this:\n\n```sh\nnpm test\n```', 'at': t + m},
      {'id': 'u2', 'from': 'user', 'to': 'b1', 'kind': 'user', 'text': 'Thanks!', 'at': t + 2 * m},
      {'id': 'a2', 'from': 'b1', 'to': 'user', 'kind': 'dm', 'text': 'Also: they pass now.', 'topic': 'u1', 'at': t + 3 * m},
    ],
    'threads': {
      'u1': {'count': 1, 'lastAt': t + 3 * m, 'last': {'from': 'b1', 'text': 'Also: they pass now.'}},
    },
  };
}

/// The platform's notifications, for the app: taps to send it, and the badge it set.
class FakePush implements NativePush {
  final tapped = StreamController<Map<String, String>>.broadcast();
  int? badge;
  String? shown;
  @override
  String get platform => 'ios';
  @override
  Future<String> permission() async => 'denied';
  @override
  Future<bool> requestPermission() async => false;
  @override
  Future<({String token, String env})?> token() async => null;
  @override
  Future<void> saveKeys(String id, String computerId, PushKeys keys) async {}
  @override
  Future<void> deleteKeys(String id) async {}
  @override
  Future<void> openSettings() async {}
  @override
  Future<void> showing(String? computerId) async => shown = computerId;
  @override
  Future<void> setBadge(int count) async => badge = count;
  @override
  Stream<Map<String, String>> taps() => tapped.stream;
}

Future<FakeApi> openApp(WidgetTester tester, {NativePush? push}) async {
  const c = Computer(id: 'c1', name: 'Mac mini', kind: ComputerKind.tailscale, host: '100.1.2.3', port: 7878);
  final m = await storeWith([c]);
  final api = FakeApi(sampleState());
  // A phone's screen.
  tester.view.physicalSize = const Size(1179, 2556);
  tester.view.devicePixelRatio = 3;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(ProviderScope(
    retry: (_, _) => null,
    overrides: [
      prefsProvider.overrideWithValue(m),
      secretsProvider.overrideWithValue(m),
      connectorProvider.overrideWithValue((computer, store) async => FakeLink(api)),
      if (push != null) nativePushProvider.overrideWithValue(push),
    ],
    child: const DshBotsApp(),
  ));
  await tester.pumpAndSettle();
  return api;
}

/// Lets pages load without waiting for animations that never end (a spinner, the working clock).
Future<void> settle(WidgetTester tester) async {
  for (var i = 0; i < 6; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

Future<MemoryStore> storeWith(List<Computer> list) async {
  final m = MemoryStore();
  await ComputerStore(m, m).save(Computers(list, list.isEmpty ? '' : list.first.id));
  return m;
}
