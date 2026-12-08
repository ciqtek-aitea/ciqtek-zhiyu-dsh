// Hiring a team from a template against a real Harness, through the real screens (same defines as
// connect_over_ssh_test.dart): the gallery, the Research desk's page, hiring it, and the team on the Teams page.
// The Research desk is not hired yet on the computer. It asks for a screenshot of each screen (see `shot`).
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:material_ui/material_ui.dart';

import 'ssh_connect.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('a team hired from the gallery', (tester) async {
    if (!haveComputer) {
      markTestSkipped('pass SSH_HOST, SSH_USER and SSH_KEY_B64');
      return;
    }
    final l = await connectOverSsh(tester);
    final desk = find.textContaining(RegExp('^(Research desk|研究台)'));

    await tester.tap(find.text(l.tabMore));
    await hold(tester, const Duration(milliseconds: 600));
    await tester.tap(find.text(l.teams));
    await hold(tester, const Duration(milliseconds: 600));
    final hire = find.text(l.hireTeam);
    await tester.ensureVisible(hire);
    await tester.pump();
    await tester.tap(hire);
    await pumpUntil(tester, desk);
    await shot(tester, 'hire-gallery');

    await tester.ensureVisible(desk.first);
    await tester.pump();
    await tester.tap(desk.first);
    await pumpUntil(tester, find.text(l.hire));
    await shot(tester, 'template');
    await tester.tap(find.text(l.hire));
    await pumpUntil(tester, find.byType(AlertDialog), timeout: const Duration(seconds: 150));
    await shot(tester, 'hired');
    await tester.tap(find.text(l.later));
    await pumpUntil(tester, find.text(l.hired));
    await hold(tester, const Duration(seconds: 1)); // the template's page slides away first
    await tester.tap(find.byType(BackButton).last);
    await hold(tester, const Duration(seconds: 1));
    await pumpUntil(tester, desk);
    await pumpUntil(tester, find.text(l.teamLead));
    await shot(tester, 'teams-hired');
  });
}
