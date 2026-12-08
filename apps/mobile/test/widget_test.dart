import 'dart:async';
import 'dart:convert';

import 'package:dsh_bots/core/computer.dart';
import 'package:dsh_bots/state/providers.dart';
import 'package:dsh_bots/transport/link.dart';
import 'package:dsh_bots/ui/app.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'support.dart';

void main() {
  testWidgets('no computer yet: the two ways to add one', (tester) async {
    final m = await storeWith([]);
    await tester.pumpWidget(ProviderScope(
      retry: (_, _) => null,
      overrides: [prefsProvider.overrideWithValue(m), secretsProvider.overrideWithValue(m)],
      child: const DshBotsApp(),
    ));
    await tester.pumpAndSettle();
    expect(find.text('Over SSH'), findsOneWidget);
    expect(find.text('Tailscale direct'), findsOneWidget);
  });

  testWidgets('the bot list, grouped as in the panel, with what each does and what waits', (tester) async {
    const c = Computer(id: 'c1', name: 'Mac mini', kind: ComputerKind.tailscale, host: '100.1.2.3', port: 7878);
    final m = await storeWith([c]);
    final api = FakeApi(sampleState());
    final link = FakeLink(api);
    await tester.pumpWidget(ProviderScope(
      retry: (_, _) => null,
      overrides: [
        prefsProvider.overrideWithValue(m),
        secretsProvider.overrideWithValue(m),
        connectorProvider.overrideWithValue((computer, store) async => link),
      ],
      child: const DshBotsApp(),
    ));
    await tester.pumpAndSettle();
    expect(find.text('Mac mini'), findsOneWidget);
    expect(find.text('Dispatcher'), findsOneWidget);
    expect(find.text('One-person company'), findsOneWidget);
    expect(find.text('Atlas'), findsOneWidget);
    expect(find.text('Lead'), findsOneWidget);
    expect(find.text('Running npm test'), findsOneWidget);
    // Lead first within its team.
    expect(tester.getTopLeft(find.text('Compass')).dy, lessThan(tester.getTopLeft(find.text('Forge')).dy));
    // Waiting: 2 questions + 1 task, on the tab.
    expect(find.text('3'), findsOneWidget);
    expect(api.calls, contains('state'));
    // Gone from the tree: the polling stops with it.
    await tester.pumpWidget(const SizedBox());
    expect(link.closed, isTrue);
  });

  testWidgets('a failed connection says why and offers a retry', (tester) async {
    const c = Computer(id: 'c1', name: 'Laptop', kind: ComputerKind.ssh, host: '100.1.2.3', user: 'me');
    final m = await storeWith([c]);
    var tries = 0;
    await tester.pumpWidget(ProviderScope(
      retry: (_, _) => null,
      overrides: [
        prefsProvider.overrideWithValue(m),
        secretsProvider.overrideWithValue(m),
        connectorProvider.overrideWithValue((computer, store) async {
          tries++;
          throw const ConnectError(ConnectStep.forwardProhibited, {'port': '7878'});
        }),
      ],
      child: const DshBotsApp(),
    ));
    await tester.pumpAndSettle();
    expect(find.textContaining('127.0.0.1:7878'), findsOneWidget);
    await tester.tap(find.text('Try again'));
    await tester.pumpAndSettle();
    expect(tries, 2);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('a chat with nothing in it yet says so, instead of loading on and on', (tester) async {
    final api = await openApp(tester);
    api.gets['messages'] = () => {'items': [], 'threads': {}};
    await tester.tap(find.text('Atlas'));
    await settle(tester);
    expect(find.byType(CircularProgressIndicator), findsNothing);
    expect(find.text('Say hi to Atlas'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('a chat: who said what, a code block, a thread\'s bar; sending; reply opens the thread', (tester) async {
    final api = await openApp(tester);
    api.gets['messages'] = sampleChat;
    api.answers['send'] = (body) => {
          'ok': true,
          'message': {'id': 'p9', 'from': 'user', 'to': 'b1', 'kind': 'user', 'text': body['text'], 'at': DateTime.now().millisecondsSinceEpoch, 'pending': true},
        };
    await tester.tap(find.text('Atlas'));
    await settle(tester);
    expect(api.calls, contains('messages?limit=200&bot=b1'));
    expect(find.text('How do I run the tests?'), findsOneWidget);
    expect(find.text('npm test'), findsOneWidget, reason: 'the code block, as code');
    expect(find.text('1 reply'), findsOneWidget, reason: 'the thread went on after other messages: its bar shows');
    // The person on the right, the bot on the left.
    expect(tester.getTopRight(find.text('Thanks!')).dx, greaterThan(tester.getTopRight(find.text('Also: they pass now.')).dx));

    await tester.enterText(find.byType(TextField), 'Ship it');
    await tester.pump();
    await tester.tap(find.byTooltip('Send'));
    await settle(tester);
    expect(api.posts.where((p) => p.$1 == 'send').single.$2, {'to': 'b1', 'text': 'Ship it'});
    expect(find.text('Ship it'), findsOneWidget);

    // Long-press a message, Reply: its thread opens.
    await tester.longPress(find.text('Thanks!'));
    await settle(tester);
    await tester.tap(find.text('Reply'));
    await settle(tester);
    expect(find.text('Reply in this thread'), findsOneWidget);
    expect(find.text('No replies yet. Replying here quotes this message'), findsOneWidget);
    await tester.pageBack();
    await settle(tester);
    // The thread's bar opens it too, with its reply.
    await tester.tap(find.text('1 reply'));
    await settle(tester);
    expect(find.text('Also: they pass now.'), findsOneWidget);
    expect(find.text('How do I run the tests?'), findsWidgets);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('with the event stream: no polling; a new message of the bot reloads its chat; activity shows at once', (tester) async {
    const c = Computer(id: 'c1', name: 'Mac mini', kind: ComputerKind.tailscale, host: '100.1.2.3', port: 7878);
    final m = await storeWith([c]);
    final api = FakeApi(sampleState())..events = StreamController<List<int>>();
    api.gets['messages'] = sampleChat;
    tester.view.physicalSize = const Size(1179, 2556);
    tester.view.devicePixelRatio = 3;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(ProviderScope(
      retry: (_, _) => null,
      overrides: [
        prefsProvider.overrideWithValue(m),
        secretsProvider.overrideWithValue(m),
        connectorProvider.overrideWithValue((computer, store) async => FakeLink(api)),
      ],
      child: const DshBotsApp(),
    ));
    await settle(tester);
    api.events!.add(utf8.encode('event: hello\ndata: {"at":1,"botsVersion":"0.24.0"}\n\n'));
    await settle(tester);
    await tester.tap(find.text('Atlas'));
    await settle(tester);
    int count(String p) => api.calls.where((c) => c == p).length;
    final states = count('state');
    final activities = count('activity');
    final chats = count('messages?limit=200&bot=b1');
    // Twelve seconds: polling would have asked for state twice and for activity eight times.
    for (var i = 0; i < 12; i++) {
      await tester.pump(const Duration(seconds: 1));
    }
    expect(count('state'), states);
    expect(count('activity'), activities);
    expect(count('messages?limit=200&bot=b1'), chats, reason: 'nothing runs: no watch either');
    // A message for Atlas: its chat reloads.
    api.events!.add(utf8.encode('event: message\ndata: {"id":"n1","bots":["b1"]}\n\n'));
    await settle(tester);
    expect(count('messages?limit=200&bot=b1'), chats + 1);
    // One for another bot does not.
    api.events!.add(utf8.encode('event: message\ndata: {"id":"n2","bots":["b3"]}\n\n'));
    await settle(tester);
    expect(count('messages?limit=200&bot=b1'), chats + 1);
    // Activity comes in the stream: Atlas works, and the chat shows it (a bot that starts brings the state again,
    // which says so too).
    final bots = [...(api.state['bots'] as List)];
    bots[0] = {...(bots[0] as Map<String, Object?>), 'status': 'running', 'activity': {'kind': 'tool', 'tool': 'bash', 'detail': 'ls'}};
    api.state = {...api.state, 'bots': bots};
    api.events!.add(utf8.encode('event: activity\ndata: {"ok":true,"at":2,"bots":{"b1":{"status":"running","activity":{"kind":"tool","tool":"bash","detail":"ls"}}},"taskActivity":{}}\n\n'));
    await settle(tester);
    expect(find.text('Running ls'), findsWidgets);
    await tester.pumpWidget(const SizedBox());
    expect(api.events!.hasListener, isFalse, reason: 'gone from the tree: the stream is closed');
    unawaited(api.events!.close());
  });

  testWidgets('one failed request is forgiven; two in a row end the link', (tester) async {
    final api = await openApp(tester);
    api.failNext['state'] = 1;
    for (var i = 0; i < 12; i++) {
      await tester.pump(const Duration(seconds: 1));
    }
    expect(find.text('Atlas'), findsOneWidget, reason: 'still connected');
    expect(find.text('Try again'), findsNothing);
    api.failNext['state'] = 2;
    for (var i = 0; i < 12; i++) {
      await tester.pump(const Duration(seconds: 1));
    }
    expect(find.text('Try again'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('waiting: a question answered with a tap, an approval allowed, a failed task retried', (tester) async {
    final api = await openApp(tester);
    await tester.tap(find.text('Waiting for you'));
    await settle(tester);
    expect(find.text('Questions and approvals'), findsOneWidget);
    expect(find.text('Which branch?'), findsOneWidget);
    expect(find.text('Run rm -rf build'), findsOneWidget);
    expect(find.text('Tasks that need you'), findsOneWidget);
    expect(find.text('Ship the release'), findsOneWidget);

    await tester.tap(find.text('main'));
    await settle(tester);
    expect(api.posts.last.$1, 'asks/ask-1/answer');
    expect(api.posts.last.$2, {
      'answers': [
        {'id': 'q1', 'selected': ['main']},
      ],
    });

    await tester.tap(find.text('Allow once'));
    await settle(tester);
    expect(api.posts.last.$1, 'asks/ask-2/answer');
    expect(api.posts.last.$2, {'outcome': 'allowed-once'});

    await tester.tap(find.byIcon(Icons.more_vert));
    await settle(tester);
    await tester.tap(find.text('Retry').last);
    await settle(tester);
    expect(api.posts.last.$1, 'tickets/tfail0001/retry');
    expect(find.text('Task started again.'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
  });

  test('a computer survives a round trip through storage, without its secrets', () async {
    const c = Computer(id: 'x', name: 'n', kind: ComputerKind.ssh, host: 'h', port: 2222, user: 'u', auth: SshAuth.password, dataFolder: '~/d', phonePort: 7900, fingerprint: 'SHA256:abc');
    final json = jsonEncode(c.toJson());
    expect(c.toJson().keys, isNot(anyOf(contains('privateKey'), contains('passphrase'), contains('password'), contains('token'))));
    final back = Computer.fromJson(jsonDecode(json))!;
    expect(back.toJson(), c.toJson());
  });

  testWidgets('a tapped notification opens its page; the icon badge is what Waiting shows', (tester) async {
    final push = FakePush();
    final api = await openApp(tester, push: push);
    api.gets['messages'] = sampleChat;
    await settle(tester);
    expect(push.badge, 3, reason: 'two questions of Forge and the failed task');
    expect(push.shown, 'c1', reason: 'replies from this computer are on screen: no pop-ups for them');
    // A bot's reply: its chat.
    push.tapped.add({'computer': 'c1', 'kind': 'message', 'bot': 'b1', 'msg': 'a2'});
    await settle(tester);
    expect(find.text('How do I run the tests?'), findsOneWidget);
    // A question: back to the tabs, on Waiting.
    push.tapped.add({'computer': 'c1', 'kind': 'ask', 'ask': 'ask-1', 'bot': 'b2'});
    await settle(tester);
    expect(find.text('How do I run the tests?'), findsNothing);
    expect(find.text('Which branch?'), findsOneWidget);
    // A computer this phone no longer has: nothing happens.
    push.tapped.add({'computer': 'gone', 'kind': 'message', 'bot': 'b1'});
    await settle(tester);
    expect(find.text('Which branch?'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
  });
}
