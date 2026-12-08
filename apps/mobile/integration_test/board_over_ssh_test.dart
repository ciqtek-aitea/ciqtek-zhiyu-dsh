// The board against a real Harness, through the real screens (same defines as connect_over_ssh_test.dart). The
// computer is expected to have a project "Website" and, in To do, the cards "Write the launch post" and "Pick a
// domain"; the test renames the first, merges it into the second, files "Ship the site" and opens the projects.
// It asks for a screenshot of each screen (see `shot`).
import 'package:dsh_bots/core/board.dart';
import 'package:dsh_bots/ui/board_widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:material_ui/material_ui.dart';

import 'ssh_connect.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('the board: columns, a card renamed and merged, a new card, the projects', (tester) async {
    if (!haveComputer) {
      markTestSkipped('pass SSH_HOST, SSH_USER and SSH_KEY_B64');
      return;
    }
    final l = await connectOverSsh(tester);

    await tester.tap(find.text(l.tabBoard));
    await pumpUntil(tester, find.byType(TabBar));
    await tester.tap(find.descendant(of: find.byType(TabBar), matching: find.text(columnLabel(l, BoardColumn.todo))));
    await pumpUntil(tester, find.text('Write the launch post'));
    await shot(tester, 'board');

    await tester.tap(find.text('Write the launch post'));
    // Filed on the board: its words are its title and description.
    await pumpUntil(tester, find.text(l.cardDescription));
    await shot(tester, 'card');

    await tester.tap(find.byTooltip(l.more).last);
    await tester.pumpAndSettle();
    await tester.tap(find.text(l.needRename));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField).last, 'Write the launch blog post');
    await tester.tap(find.text(l.save));
    await pumpUntil(tester, find.text('Write the launch blog post'));

    await tester.tap(find.byTooltip(l.more).last);
    await tester.pumpAndSettle();
    await tester.tap(find.text(l.needMerge));
    await tester.pumpAndSettle();
    await shot(tester, 'merge-pick');
    await tester.tap(find.text('Pick a domain').last);
    await tester.pumpAndSettle();
    await tester.tap(find.text(l.needMerge).last);
    // The card that took it opens in its place.
    await pumpUntil(tester, find.text(l.needMerged));
    await pumpUntil(tester, find.text('Pick a domain'));
    await shot(tester, 'merged');

    await tester.tap(find.byType(BackButton));
    await tester.pumpAndSettle();
    // "Merged." covers the button until it goes.
    final end = DateTime.now().add(const Duration(seconds: 10));
    while (find.byType(SnackBar).evaluate().isNotEmpty && DateTime.now().isBefore(end)) {
      await tester.pump(const Duration(milliseconds: 250));
    }
    await tester.tap(find.text(l.newCard));
    await tester.pumpAndSettle();
    await tester.enterText(find.widgetWithText(TextField, l.cardTitle), 'Ship the site');
    await tester.pump();
    await shot(tester, 'new-card');
    await tester.tap(find.text(l.cardLater));
    await pumpUntil(tester, find.text('Ship the site'));
    await shot(tester, 'board-after');

    await tester.tap(find.byTooltip(l.more).first);
    await tester.pumpAndSettle();
    await tester.tap(find.text(l.projects));
    await pumpUntil(tester, find.text('Website'));
    await shot(tester, 'projects');
  });
}
