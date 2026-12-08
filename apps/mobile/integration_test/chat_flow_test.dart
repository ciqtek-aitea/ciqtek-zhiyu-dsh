// Phase 1 against a real Harness with a model, through the real screens (see connect_over_ssh_test.dart for the
// dart-defines): send a message and get the bot's reply, reply in a thread and get its answer there, answer a
// question the bot asks, and allow a tool when Harness asks for it. Each step prints `@@SHOT <name>` for the script
// running it to take a screenshot.
import 'package:dsh_bots/l10n/app_localizations.dart';
import 'package:dsh_bots/main.dart' as app;
import 'package:dsh_bots/ui/asks.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:material_ui/material_ui.dart';

import 'helpers.dart';

const reply = Duration(minutes: 4);

Future<void> send(WidgetTester tester, String text) async {
  await tester.enterText(find.byKey(const ValueKey('composer-field')), text);
  await tester.pump();
  await tester.tap(find.byKey(const ValueKey('composer-send')));
  await tester.pump();
}

Finder said(String text) => find.textContaining(text, findRichText: true);

/// Back to the page under this one (the back button's tooltip is in the phone's language, so not `pageBack`).
Future<void> back(WidgetTester tester) async {
  await pumpUntil(tester, find.byType(BackButton).hitTestable());
  await tester.tap(find.byType(BackButton).hitTestable().last);
  await hold(tester, const Duration(seconds: 1));
}

/// Taps what [f] finds once it can be tapped (a page still sliding in cannot).
Future<void> tapWhenReady(WidgetTester tester, Finder f) async {
  await pumpUntil(tester, f.hitTestable());
  await tester.tap(f.hitTestable().first);
}

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('chat, a thread, a question and an approval with a real bot', (tester) async {
    if (!haveComputer) {
      markTestSkipped('pass SSH_HOST, SSH_USER and SSH_KEY_B64');
      return;
    }
    app.main();
    await tester.pumpAndSettle();
    final l = AppLocalizations.of(tester.element(find.byType(Scaffold).first));
    await addComputerOverSsh(tester, l);
    await pumpUntil(tester, find.text(expectBot));
    // Answers this run alone gets, so earlier runs' replies in the chat do not count.
    final n = DateTime.now().millisecondsSinceEpoch;
    final a = 1000 + n % 4000;
    final b = 2000 + (n ~/ 7) % 4000;
    final sum = '${a + b}';
    final twice = '${(a + b) * 2}';
    const pairs = [('Red', 'Blue'), ('Green', 'Orange'), ('Purple', 'Yellow'), ('Pink', 'Gray'), ('Teal', 'Brown')];
    final (other, pick) = pairs[n % pairs.length];
    // Not in the question itself, so only the bot's reply has it.
    final c = 2000 + (n ~/ 13) % 4000;
    final done = '${c + 1111}';

    // 1. A message and its reply.
    await tapWhenReady(tester, find.text(expectBot));
    await hold(tester, const Duration(seconds: 2));
    await send(tester, 'What is $a + $b? Answer with only the number.');
    await pumpUntil(tester, said(sum), timeout: reply);
    await shot(tester, 'chat');

    // 2. Long-press the reply, Reply: its thread opens; what is sent there is answered there.
    await tester.longPress(said(sum).last);
    await hold(tester, const Duration(seconds: 1));
    await tapWhenReady(tester, find.text(l.replyAction));
    await hold(tester, const Duration(seconds: 2));
    expect(find.text(l.threadComposer), findsOneWidget);
    await send(tester, 'Multiply that by 2. Answer with only the number.');
    await pumpUntil(tester, said(twice), timeout: reply);
    await shot(tester, 'thread');
    await back(tester);
    await hold(tester, const Duration(seconds: 1));
    await shot(tester, 'chat-after-thread');

    // 3. A question: it shows in the chat and on the Waiting tab, and a tap on an option answers it.
    await send(
      tester,
      'Use your ask_user_question tool now to ask me one question: which color do I prefer? Give exactly two options, '
      '$other and $pick. After I answer, reply with only the chosen color in uppercase letters.',
    );
    await pumpUntil(tester, find.byType(AskCard), timeout: reply);
    await shot(tester, 'chat-ask');
    await back(tester);
    await tapWhenReady(tester, find.text(l.tabWaiting));
    await pumpUntil(tester, find.text(pick).hitTestable());
    await shot(tester, 'waiting');
    await tapWhenReady(tester, find.text(pick));
    await pumpUntilGone(tester, find.byType(AskCard), timeout: const Duration(seconds: 60));
    await tapWhenReady(tester, find.text(l.tabChat));
    await hold(tester, const Duration(seconds: 1));
    await tapWhenReady(tester, find.text(expectBot));
    await pumpUntil(tester, said(pick.toUpperCase()), timeout: reply);
    await shot(tester, 'chat-answered');

    // 4. A tool Harness may ask about: allowed once from here when it does.
    await send(tester, 'Run this shell command exactly: touch /tmp/dsh-bots-p1-approval-check — then reply with only the result of $c + 1111.');
    final allow = find.text(l.approvalAllowOnce);
    final end = DateTime.now().add(reply);
    var asked = false;
    while (DateTime.now().isBefore(end)) {
      await tester.pump(const Duration(milliseconds: 250));
      if (allow.evaluate().isNotEmpty) {
        asked = true;
        await shot(tester, 'approval');
        await tester.tap(allow.first);
        break;
      }
      if (said(done).evaluate().isNotEmpty) break;
    }
    // ignore: avoid_print
    print(asked ? '@@APPROVAL asked and allowed' : '@@APPROVAL not asked (Harness allowed the tool by itself)');
    await pumpUntil(tester, said(done), timeout: reply);
    await shot(tester, 'chat-tool');
    await hold(tester, const Duration(seconds: holdSeconds));
  });
}
