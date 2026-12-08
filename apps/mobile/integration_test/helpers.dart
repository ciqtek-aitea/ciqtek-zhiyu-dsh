import 'dart:convert';

import 'package:dsh_bots/l10n/app_localizations.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

const host = String.fromEnvironment('SSH_HOST');
const port = String.fromEnvironment('SSH_PORT', defaultValue: '22');
const user = String.fromEnvironment('SSH_USER');
const keyB64 = String.fromEnvironment('SSH_KEY_B64');
const expectBot = String.fromEnvironment('EXPECT_BOT', defaultValue: 'Atlas');
const holdSeconds = int.fromEnvironment('HOLD_SECONDS');

bool get haveComputer => host.isNotEmpty && keyB64.isNotEmpty;

/// Pumps frames until [f] finds something, or fails after [timeout].
Future<void> pumpUntil(WidgetTester tester, Finder f, {Duration timeout = const Duration(seconds: 40)}) async {
  final end = DateTime.now().add(timeout);
  while (DateTime.now().isBefore(end)) {
    await tester.pump(const Duration(milliseconds: 250));
    if (f.evaluate().isNotEmpty) return;
  }
  throw TestFailure('not found within $timeout: $f');
}

/// Pumps frames until [f] finds nothing, or fails after [timeout].
Future<void> pumpUntilGone(WidgetTester tester, Finder f, {Duration timeout = const Duration(seconds: 40)}) async {
  final end = DateTime.now().add(timeout);
  while (DateTime.now().isBefore(end)) {
    await tester.pump(const Duration(milliseconds: 250));
    if (f.evaluate().isEmpty) return;
  }
  throw TestFailure('still there after $timeout: $f');
}

/// Pumps frames for [d] of real time.
Future<void> hold(WidgetTester tester, Duration d) async {
  final end = DateTime.now().add(d);
  while (DateTime.now().isBefore(end)) {
    await tester.pump(const Duration(milliseconds: 250));
  }
}

/// Asks the script running the test to take a screenshot now (it watches the log for this line), and holds still
/// meanwhile.
Future<void> shot(WidgetTester tester, String name) async {
  await hold(tester, const Duration(seconds: 2));
  // ignore: avoid_print
  print('@@SHOT $name');
  await hold(tester, const Duration(seconds: 3));
}

/// Adds the computer of the dart-defines with an imported key, through the real screens, and connects.
Future<void> addComputerOverSsh(WidgetTester tester, AppLocalizations l) async {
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
  final connect = find.text(l.connectAndSave);
  await tester.ensureVisible(connect);
  await tester.tap(connect);
}
