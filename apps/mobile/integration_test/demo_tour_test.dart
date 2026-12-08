// A screenshot of each main screen of the demo computer (lib/demo), from the first screen on: for looking at the
// design and for the store's screenshots. Needs no computer. It asks for each screenshot as `shot` does. Run it with
// `--dart-define=CLOCK=09:41` so the times in the app agree with the simulator's status bar (lib/core/clock.dart).
import 'package:dsh_bots/l10n/app_localizations.dart';
import 'package:dsh_bots/main.dart' as app;
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:material_ui/material_ui.dart';

import 'ssh_connect.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('a tour of the demo', (tester) async {
    app.main();
    await tester.pumpAndSettle();
    final l = AppLocalizations.of(tester.element(find.byType(Scaffold).first));
    final zh = l.localeName.startsWith('zh');
    String t(String en, String zhText) => zh ? zhText : en;

    Future<void> open(Finder f) async {
      await tester.ensureVisible(f);
      await tester.pump();
      await tester.tap(f);
      await hold(tester, const Duration(milliseconds: 900));
    }

    Future<void> back() async {
      await tester.tap(find.byType(BackButton).last);
      await hold(tester, const Duration(milliseconds: 900));
    }

    await shot(tester, '00-welcome');
    await open(find.text(l.tryDemo));
    await pumpUntil(tester, find.text('Forge').evaluate().isEmpty ? find.textContaining('Forge') : find.text('Forge'));
    await shot(tester, '01-bots');

    // Atlas: the chat, then the thread about the price.
    await open(find.text('Atlas').first);
    await hold(tester, const Duration(seconds: 2));
    await shot(tester, '02-chat');
    final bar = find.text(l.threadReplies(3));
    if (bar.evaluate().isNotEmpty) {
      await open(bar.first);
      await shot(tester, '03-thread');
      await back();
    }
    await back();

    await open(find.text(l.tabWaiting));
    await shot(tester, '04-waiting');

    await open(find.text(l.tabBoard));
    await shot(tester, '05-board');
    await open(find.textContaining(t('Blank screen after signing in', '登录后白屏')).first);
    await shot(tester, '06-card');
    final task = find.text(t('BL-1 Blank screen after signing in on iOS', 'BL-1 iOS 登录后白屏'));
    if (task.evaluate().isNotEmpty) {
      await open(task.last);
      await hold(tester, const Duration(seconds: 1));
      await shot(tester, '07-task');
      await back();
    }
    await back();

    await open(find.text(l.tabMore));
    await shot(tester, '08-more');
    await open(find.text(l.teams));
    await shot(tester, '09-teams');
    await open(find.textContaining('Forge').first);
    await shot(tester, '10-profile');
    await back();
    await back();
    for (final (title, name) in [(l.scheduler, '11-schedules'), (l.memory, '12-memory'), (l.usage, '13-usage'), (l.appsTitle, '14-apps'), (l.settingsTitle, '15-settings')]) {
      await open(find.text(title));
      await hold(tester, const Duration(seconds: 1));
      await shot(tester, name);
      await back();
    }
  });
}
