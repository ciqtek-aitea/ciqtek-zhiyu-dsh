// A screenshot of each main screen against a real Harness (same defines as connect_over_ssh_test.dart; see `shot`):
// for looking at the design, before and after a change. It changes nothing on the computer.
import 'package:dsh_bots/core/board.dart';
import 'package:dsh_bots/ui/board_widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:material_ui/material_ui.dart';

import 'ssh_connect.dart';

/// Leaves the page on top, whatever its button looks like.
Future<void> back(WidgetTester tester) async {
  await tester.state<NavigatorState>(find.byType(Navigator).first).maybePop();
}

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('a tour of the screens', (tester) async {
    if (!haveComputer) {
      markTestSkipped('pass SSH_HOST, SSH_USER and SSH_KEY_B64');
      return;
    }
    final l = await connectOverSsh(tester);
    await shot(tester, '1-bots');

    await tester.tap(find.text(expectBot).first);
    await hold(tester, const Duration(milliseconds: 600));
    // Its messages come over the link first.
    final end = DateTime.now().add(const Duration(seconds: 15));
    while (find.byType(CircularProgressIndicator).evaluate().isNotEmpty && DateTime.now().isBefore(end)) {
      await tester.pump(const Duration(milliseconds: 250));
    }
    await shot(tester, '2-chat');
    await back(tester);
    await hold(tester, const Duration(milliseconds: 1200));

    await tester.tap(find.text(l.tabWaiting).last);
    await hold(tester, const Duration(seconds: 2));
    await shot(tester, '3-waiting');

    await tester.tap(find.text(l.tabBoard));
    await pumpUntil(tester, find.byType(TabBar));
    await tester.tap(find.descendant(of: find.byType(TabBar), matching: find.text(columnLabel(l, BoardColumn.todo))));
    await hold(tester, const Duration(seconds: 1));
    await shot(tester, '4-board');

    await tester.tap(find.text('Pick a domain'));
    await pumpUntil(tester, find.text(l.cardDescription));
    await shot(tester, '5-card');
    await back(tester);
    await hold(tester, const Duration(milliseconds: 1200));

    await tester.tap(find.text(l.newCard));
    await hold(tester, const Duration(milliseconds: 1200));
    await shot(tester, '6-new-card');
    await back(tester);
    await hold(tester, const Duration(milliseconds: 1200));

    await tester.tap(find.text(l.tabMore));
    await hold(tester, const Duration(milliseconds: 1200));
    await shot(tester, '7-more');
  });
}
