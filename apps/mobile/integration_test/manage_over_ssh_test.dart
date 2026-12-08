// Managing the team against a real Harness, through the real screens (same defines as connect_over_ssh_test.dart):
// a new bot from a preset, its bio, an ability, a weekly schedule paused and deleted, a team of its own, a shared
// note, usage, a setting, the app gallery. A fresh Harness with Atlas alone is expected; what it makes stays there.
// It asks for a screenshot of each screen (see `shot`).
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:material_ui/material_ui.dart';

import 'ssh_connect.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('teams, a new bot, its profile, schedules, memory, usage, settings, apps', (tester) async {
    if (!haveComputer) {
      markTestSkipped('pass SSH_HOST, SSH_USER and SSH_KEY_B64');
      return;
    }
    final l = await connectOverSsh(tester);

    /// A note at the bottom covers the lower rows until it goes.
    Future<void> noteGone() async {
      final end = DateTime.now().add(const Duration(seconds: 10));
      while (find.byType(SnackBar).evaluate().isNotEmpty && DateTime.now().isBefore(end)) {
        await tester.pump(const Duration(milliseconds: 250));
      }
    }

    Future<void> tapText(String text, {bool last = false}) async {
      final f = last ? find.text(text).last : find.text(text).first;
      await tester.ensureVisible(f);
      await tester.pump();
      await tester.tap(f);
      await hold(tester, const Duration(milliseconds: 600));
    }

    Future<void> back() async {
      await tester.tap(find.byType(BackButton).last);
      await hold(tester, const Duration(milliseconds: 600));
    }

    await tester.tap(find.text(l.tabMore));
    await hold(tester, const Duration(milliseconds: 600));
    await shot(tester, 'more');

    // Teams, and a new bot from the Coder preset.
    await tapText(l.teams);
    await pumpUntil(tester, find.text(l.newBot));
    await shot(tester, 'teams');
    await tapText(l.newBot);
    await tapText(l.personaCoder);
    await tester.enterText(find.byType(TextField).first, 'Data Scout');
    await tester.pump();
    await pumpUntil(tester, find.text('data-scout'));
    await shot(tester, 'new-bot');
    await tester.tap(find.text(l.createBot));
    await pumpUntil(tester, find.text(l.secIdentity));
    await pumpUntil(tester, find.text(l.personaBioCoder));
    await noteGone();
    await shot(tester, 'profile');

    // Its bio.
    await tapText(l.botBio);
    await tester.enterText(find.byType(TextField), 'Finds and checks numbers.');
    await tester.pump();
    await tester.tap(find.text(l.save));
    await pumpUntil(tester, find.text('Finds and checks numbers.'));
    await noteGone();

    // An ability off.
    await tapText(l.abilities, last: true);
    await pumpUntil(tester, find.text(l.abilitiesHint('Data Scout')));
    await pumpUntil(tester, find.byType(SwitchListTile));
    await shot(tester, 'abilities');
    bool firstOn() => tester.widget<SwitchListTile>(find.byType(SwitchListTile).first).value;
    final wasOn = firstOn();
    await tester.tap(find.byType(SwitchListTile).first);
    final end = DateTime.now().add(const Duration(seconds: 20));
    while (firstOn() == wasOn && DateTime.now().isBefore(end)) {
      await tester.pump(const Duration(milliseconds: 250));
    }
    expect(firstOn(), !wasOn, reason: 'the ability switched and saved');
    await shot(tester, 'abilities-after');
    await back();

    // A weekly schedule: made, paused, deleted.
    await tapText(l.scheduler);
    await pumpUntil(tester, find.text(l.noSchedulesTitle));
    await tester.tap(find.text(l.newSchedule));
    await hold(tester, const Duration(milliseconds: 600));
    await tester.enterText(find.byType(TextField).at(0), 'Weekly numbers');
    await tester.enterText(find.byType(TextField).at(1), 'Check last week’s numbers and send me a short summary.');
    await tester.pump();
    await tapText(l.modeWeekly);
    await shot(tester, 'schedule-form');
    await tester.tap(find.text(l.save));
    await pumpUntil(tester, find.text('Weekly numbers'));
    await pumpUntil(tester, find.textContaining(l.weekdays));
    await noteGone();
    await shot(tester, 'schedules');
    await tester.tap(find.byType(Switch));
    await pumpUntil(tester, find.text(l.taskStatusPaused));
    await noteGone();
    await tapText('Weekly numbers');
    await tapText(l.delete, last: true);
    await tester.tap(find.text(l.delete).last);
    await pumpUntil(tester, find.text(l.noSchedulesTitle));
    await noteGone();
    await back();
    await back();

    // A team of its own, the new bot its lead.
    await pumpUntil(tester, find.text(l.newTeam));
    await tapText(l.newTeam);
    await tester.enterText(find.byType(TextField).first, 'Research');
    await tester.pump();
    await tapText('Data Scout');
    await tapText('Data Scout', last: true);
    await shot(tester, 'new-team');
    await tester.tap(find.text(l.createTeam));
    await pumpUntil(tester, find.text('Research'));
    await pumpUntil(tester, find.text(l.teamLead));
    await noteGone();
    await shot(tester, 'teams-after');
    await back();

    // A shared note, added and removed.
    await tapText(l.memory);
    await pumpUntil(tester, find.text(l.teamNotes));
    await shot(tester, 'memory');
    await tapText(l.teamNotes);
    await pumpUntil(tester, find.text(l.addNoteShort));
    await tester.tap(find.text(l.addNoteShort));
    await hold(tester, const Duration(milliseconds: 600));
    await tester.enterText(find.byType(TextField), 'Numbers are reported in USD.');
    await tester.pump();
    await tapText(l.notePreference);
    await tester.tap(find.text(l.save));
    await pumpUntil(tester, find.text('Numbers are reported in USD.'));
    await noteGone();
    await shot(tester, 'notes');
    await tapText('Numbers are reported in USD.');
    await tapText(l.deleteNote);
    await tester.tap(find.text(l.delete).last);
    await pumpUntil(tester, find.text(l.noNotes));
    await noteGone();
    await back();
    await back();

    // Usage: a fresh Harness has made no calls.
    await tapText(l.usage);
    await pumpUntil(tester, find.text(l.tileTokens));
    await shot(tester, 'usage');
    await tapText(l.range30d);
    await hold(tester, const Duration(seconds: 1));
    await back();

    // A setting switched and back.
    await tapText(l.settingsTitle);
    await pumpUntil(tester, find.text(l.setDream));
    await shot(tester, 'settings');
    await tapText(l.setDream);
    await pumpUntil(tester, find.text(l.settingsSaved));
    await noteGone();
    await tapText(l.setDream);
    await pumpUntil(tester, find.text(l.settingsSaved));
    await noteGone();
    await tapText(l.modelSources, last: true);
    await pumpUntil(tester, find.text(l.endpoints));
    await shot(tester, 'model-sources');
    await back();
    await back();

    // The app gallery.
    await tapText(l.appsTitle);
    await pumpUntil(tester, find.text(l.addApp));
    await tester.tap(find.text(l.addApp));
    await pumpUntil(tester, find.text(l.featured));
    await hold(tester, const Duration(seconds: 1));
    await shot(tester, 'app-gallery');
  });
}
