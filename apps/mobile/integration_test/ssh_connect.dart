// Shared by the tests that run against a real Harness: add the computer over SSH through the real screens.
import 'dart:convert';
import 'dart:io';

import 'package:dsh_bots/l10n/app_localizations.dart';
import 'package:dsh_bots/main.dart' as app;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

const host = String.fromEnvironment('SSH_HOST');
const port = String.fromEnvironment('SSH_PORT', defaultValue: '22');
const user = String.fromEnvironment('SSH_USER');
const keyB64 = String.fromEnvironment('SSH_KEY_B64');
const expectBot = String.fromEnvironment('EXPECT_BOT', defaultValue: 'Atlas');
const holdSeconds = int.fromEnvironment('HOLD_SECONDS');

bool get haveComputer => host.isNotEmpty && keyB64.isNotEmpty;

Future<void> pumpUntil(WidgetTester tester, Finder f, {Duration timeout = const Duration(seconds: 40)}) async {
  final end = DateTime.now().add(timeout);
  while (DateTime.now().isBefore(end)) {
    await tester.pump(const Duration(milliseconds: 250));
    if (f.evaluate().isNotEmpty) return;
  }
  throw TestFailure('not found within $timeout: $f');
}

/// Keeps the screen as it is for [d] of real time, frames going on.
Future<void> hold(WidgetTester tester, Duration d) async {
  final end = DateTime.now().add(d);
  while (DateTime.now().isBefore(end)) {
    await tester.pump(const Duration(milliseconds: 250));
  }
}

/// Asks for a screenshot named [name]: a file `shot-<name>` in the app's temporary folder, which whoever runs the test
/// (on a simulator: `simctl get_app_container … data`, then `tmp/`) takes the screenshot for and deletes. Waits for
/// that, at most 15 s.
Future<void> shot(WidgetTester tester, String name) async {
  await hold(tester, const Duration(milliseconds: 800));
  final f = File('${Directory.systemTemp.path}/shot-$name')..writeAsStringSync(name);
  final end = DateTime.now().add(const Duration(seconds: 15));
  while (f.existsSync() && DateTime.now().isBefore(end)) {
    await tester.pump(const Duration(milliseconds: 200));
  }
}

/// Starts the app, adds the computer with an imported key, connects, and waits for the bot list. The app's strings.
Future<AppLocalizations> connectOverSsh(WidgetTester tester) async {
  app.main();
  await tester.pumpAndSettle();
  final l = AppLocalizations.of(tester.element(find.byType(Scaffold).first));

  await tester.tap(find.text(l.addViaSsh));
  await tester.pumpAndSettle();
  final fields = find.byType(TextFormField);
  await tester.enterText(fields.at(0), 'Test Mac');
  await tester.enterText(fields.at(1), host);
  await tester.enterText(fields.at(2), user);
  await tester.enterText(fields.at(3), port);
  await tester.tap(find.text(l.authImported));
  await tester.pumpAndSettle();
  await tester.enterText(find.byType(TextFormField).at(4), utf8.decode(base64.decode(keyB64)));
  await tester.pumpAndSettle();
  // The form is a lazy list: the button is built only once scrolled to.
  final connect = find.text(l.connectAndSave);
  await tester.scrollUntilVisible(connect, 200, scrollable: find.byType(Scrollable).first);
  await tester.tap(connect);

  await pumpUntil(tester, find.text(expectBot));
  return l;
}
