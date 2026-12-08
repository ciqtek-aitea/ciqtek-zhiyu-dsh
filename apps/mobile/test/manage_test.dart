// Phase 3: the bots, teams, apps, schedules, memory, usage and settings the panel manages, here on the phone.
import 'dart:convert';
import 'dart:io';

import 'package:dsh_bots/core/manage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'support.dart';

/// What `GET catalog` says: abilities, models, the computer's zone, what a routing dispatcher goes without.
Map<String, Object?> sampleCatalog() => {
      'templates': [],
      'categories': [],
      'abilities': [
        {'id': 'web', 'name': {'en': 'Web', 'zh': '联网'}, 'description': {'en': 'Search and read pages', 'zh': '搜索、读网页'}, 'tools': ['web_search', 'web_fetch'], 'available': ['web_search', 'web_fetch']},
        {'id': 'shell', 'name': {'en': 'Shell', 'zh': '命令行'}, 'description': {'en': 'Run commands', 'zh': '运行命令'}, 'tools': ['bash'], 'available': ['bash'], 'risky': true},
        {'id': 'agents', 'name': {'en': 'Sub-agents', 'zh': '子代理'}, 'description': {'en': 'Hand parts to helpers', 'zh': '交给助手'}, 'tools': ['agent'], 'available': ['agent']},
        {'id': 'files', 'name': {'en': 'Files', 'zh': '文件'}, 'description': {'en': 'Write files', 'zh': '写文件'}, 'tools': ['write'], 'available': ['write']},
      ],
      'models': [
        {'provider': 'deepseek', 'model': 'deepseek-v4', 'label': 'DeepSeek V4', 'group': 'DeepSeek'},
      ],
      'defaultModel': {'provider': 'deepseek', 'model': 'deepseek-v4'},
      'skills': [],
      'imageGen': false,
      'zone': 'Asia/Shanghai',
      'routerDeny': ['web_search', 'web_fetch', 'bash'],
      'teamDeny': ['agent'],
    };

Catalog catalog() => Catalog.parse(sampleCatalog());

final t0 = DateTime(2026, 12, 5, 9).millisecondsSinceEpoch;

Map<String, Object?> briefing({String status = 'active'}) => {
      'id': 'sc1',
      'title': 'Morning brief',
      'prompt': 'Summarise the news I care about.',
      'status': status,
      'scheduledAt': t0 + 24 * 3600 * 1000,
      'timing': {'kind': 'daily', 'daily': {'time': '09:00:00', 'time_zone': 'Asia/Shanghai'}},
      'describe': 'every day at 09:00',
      'lastDelivery': {'deliveredAt': t0},
      'botId': 'b3',
    };

/// The team's memory: two shared notes, one project, a digest.
Map<String, Object?> teamMemory() => {
      'scope': 'team',
      'notes': [
        {'id': 'n1', 'text': 'Prices are in USD.', 'kind': 'fact', 'source': 'user', 'at': t0, 'updated': t0},
        {'id': 'n2', 'text': 'Reply in Chinese.', 'kind': 'preference', 'pinned': true, 'source': 'tool', 'at': t0, 'updated': t0},
      ],
      'projects': [
        {'id': 'pjabcdefgh', 'key': 'OPC', 'name': 'One-person company', 'count': 3},
      ],
      'today': '2026-12-05',
      'digests': [
        {'date': '2026-12-04', 'text': 'Shipped the site.'},
      ],
      'journal': [],
      'dream': {'lastAt': t0},
      'settings': {'auto': true, 'dream': true, 'dreamTime': '03:00'},
    };

Map<String, Object?> botsSettings() => {
      'settings': {
        'topics': {'idleHours': 6, 'maxContextK': 200},
        'memory': {'auto': true, 'dream': true, 'dreamTime': '03:00'},
        'display': {'botMessages': 'line'},
        'tickets': {'maxWorking': 4, 'stallMinutes': 20, 'archiveHours': 24},
      },
    };

void expectPost(FakeApi api, String path, Map<String, Object?> body) {
  expect(api.posts, isNotEmpty);
  expect(api.posts.last.$1, path);
  expect(api.posts.last.$2, body);
}

/// More, then one of its rows.
Future<void> openMore(WidgetTester tester, String row) async {
  await tester.tap(find.text('More'));
  await settle(tester);
  final r = find.text(row);
  await tester.ensureVisible(r);
  await tester.pump();
  await tester.tap(r);
  await settle(tester);
}

void main() {
  group('timing', () {
    test('a daily and a weekly timing read into the form and back, weekdays in order and once each', () {
      final daily = TimingForm.from({'kind': 'daily', 'daily': {'time': '08:30:00', 'time_zone': 'Europe/Paris'}}, 'Asia/Shanghai');
      expect((daily.mode, daily.time, daily.zone), ('daily', '08:30', 'Europe/Paris'));
      expect(daily.build().$1, {'kind': 'daily', 'daily': {'time': '08:30:00', 'time_zone': 'Europe/Paris'}});

      final weekly = TimingForm.from({'kind': 'weekly', 'weekly': {'time': '7:05:00', 'weekdays': [5, 1, 1]}}, 'Asia/Shanghai');
      expect(weekly.zone, 'Asia/Shanghai', reason: 'a timing with no zone takes the computer’s');
      expect(weekly.time, '07:05');
      expect(weekly.build().$1, {'kind': 'weekly', 'weekly': {'time': '07:05:00', 'time_zone': 'Asia/Shanghai', 'weekdays': [1, 5]}});
    });

    test('every so often: whole hours stay hours, the rest are minutes', () {
      final hours = TimingForm.from({'kind': 'every', 'every_seconds': 7200}, '');
      expect((hours.everyN, hours.everyMinutes), (2, false));
      final minutes = TimingForm.from({'kind': 'every', 'every_seconds': 5400}, '');
      expect((minutes.everyN, minutes.everyMinutes), (90, true));
      expect(minutes.build().$1, {'kind': 'every', 'every_seconds': 5400});
    });

    test('once, at a moment, goes out in UTC', () {
      final f = TimingForm(mode: 'at', at: DateTime.utc(2026, 12, 24, 18));
      expect(f.build().$1, {'kind': 'at', 'at': '2026-12-24T18:00:00.000Z'});
    });

    test('what is missing is named', () {
      expect(TimingForm(mode: 'weekly', weekdays: []).build(), (null, 'errWeekdays'));
      expect(TimingForm(mode: 'daily', time: 'nine').build(), (null, 'errTime'));
      expect(TimingForm(mode: 'cron', cron: '0 9 * *').build(), (null, 'errCron'));
      expect(TimingForm(mode: 'every', everyN: 0).build(), (null, 'errEvery'));
      expect(TimingForm(mode: 'cron', cron: ' 0  9 * * 1-5 ', zone: 'UTC').build().$1, {'kind': 'cron', 'cron': {'expression': '0 9 * * 1-5', 'time_zone': 'UTC'}});
    });
  });

  group('abilities', () {
    test('a routing dispatcher goes without the web and the shell until they are allowed back, and never has sub-agents', () {
      final s = AbilitySwitch.all(catalog(), deny: const [], routerAllow: const [], dispatcher: true, routing: true);
      final by = {for (final a in s) a.ability.id: a};
      expect(by['web']!.on, false);
      expect(by['web']!.whole, true);
      expect(by['shell']!.on, false);
      expect(by['agents']!.teamOff, true);
      expect(by['agents']!.on, false);
      expect(by['files']!.on, true);
      // Switching the web on allows its tools back; the deny list is left alone.
      final on = by['web']!.switched(const [], const [], true);
      expect(on.routerAllow, ['web_fetch', 'web_search']);
      expect(on.deny, isEmpty);
      // And off again takes them back out.
      final again = AbilitySwitch.all(catalog(), deny: const [], routerAllow: on.routerAllow, dispatcher: true, routing: true).firstWhere((a) => a.ability.id == 'web');
      expect(again.on, true);
      expect(again.switched(const [], on.routerAllow, false).routerAllow, isEmpty);
    });

    test('an ability this Harness has no tool of is not listed, as in the panel', () {
      final c = Catalog.parse({
        ...sampleCatalog(),
        'abilities': [
          {'id': 'web', 'name': 'Web', 'tools': ['web_search'], 'available': []},
          {'id': 'files', 'name': 'Files', 'tools': ['write'], 'available': ['write']},
        ],
      });
      expect(AbilitySwitch.all(c, deny: const [], routerAllow: const [], dispatcher: false, routing: false).map((a) => a.ability.id), ['files']);
    });

    test('any other bot: an ability is off when every tool of it is denied', () {
      final s = AbilitySwitch.all(catalog(), deny: const ['bash'], routerAllow: const [], dispatcher: false, routing: false);
      final shell = s.firstWhere((a) => a.ability.id == 'shell');
      expect(shell.on, false);
      expect(shell.gated, isEmpty);
      expect(shell.switched(const ['bash', 'other'], const [], true).deny, ['other']);
      final web = s.firstWhere((a) => a.ability.id == 'web');
      expect(web.switched(const [], const [], false).deny, ['web_fetch', 'web_search']);
      expect(s.firstWhere((a) => a.ability.id == 'agents').on, true, reason: 'only the dispatcher goes without sub-agents');
    });
  });

  test('a handle from a name: Latin letters and digits joined, a free one, `bot` for a name with none', () {
    expect(autoHandle('Data Scout', const []), 'data-scout');
    expect(autoHandle('Data Scout', const ['data-scout']), 'data-scout-2');
    expect(autoHandle('Data Scout', const ['data-scout', 'data-scout-2']), 'data-scout-3');
    expect(autoHandle('小研', const []), 'bot');
    expect(autoHandle('小研', const ['bot']), 'bot-2');
    expect(autoHandle('   ', const []), '');
    expect(autoHandle('A' * 40, const []).length, 32);
    expect(kHandleRe.hasMatch('data-scout'), true);
    expect(kHandleRe.hasMatch('-x'), false);
  });

  test('a usage report as the plugin makes it', () {
    final r = UsageReport.parse(jsonDecode(File('test/fixtures/usage_7d.json').readAsStringSync()));
    expect(r.totals.tokens, 934500);
    expect(r.totals.calls, 4);
    expect(r.totals.tasks, 2);
    expect(r.totals.cost['USD'], closeTo(0.187, 1e-9));
    expect(r.totals.unpriced, 55000);
    expect(r.totals.cacheRate, closeTo(0.706, 0.001));
    expect(r.prev.tokens, 310000);
    expect(r.bucket, 86400000);
    expect(r.series.length, 7);
    expect(r.bots.map((b) => b.bot), ['b2', 'b1', 'b3']);
    expect(r.models.firstWhere((m) => m.model == 'qwen-local').priced, false);
    expect(r.kinds.map((k) => k.kind), containsAll(['chat', 'memory']));
    expect(r.schedules.single.title, 'Morning brief');
    expect(r.tickets.single.title, 'Deploy the site');
    expect(r.tickets.single.runs, 1);
  });

  group('on the phone', () {
    testWidgets('More leads to the teams; a bot’s profile renames it and switches an ability off', (tester) async {
      final api = await openApp(tester);
      api.gets['catalog'] = sampleCatalog;
      await openMore(tester, 'Teams');
      expect(find.text('One-person company'), findsOneWidget);
      expect(find.text('Lead'), findsWidgets, reason: 'Compass leads the team');
      await tester.tap(find.text('Forge'));
      await settle(tester);

      await tester.tap(find.text('Name'));
      await settle(tester);
      await tester.enterText(find.byType(TextField), 'Forge Two');
      await tester.pump(); // Save turns on once the text changed
      await tester.tap(find.text('Save'));
      await settle(tester);
      expect(api.posts.last.$1, 'save');
      expect(api.posts.last.$2, {'bot': {'id': 'b2', 'name': 'Forge Two'}});

      // The saved note sits over the lower rows until it goes.
      await tester.pump(const Duration(seconds: 5));
      await settle(tester);
      final abilities = find.text('Abilities');
      await tester.ensureVisible(abilities);
      await tester.pump(); // laid out where it scrolled to, before the tap
      await tester.tap(abilities);
      await settle(tester);
      expect(find.text('Use with care'), findsOneWidget, reason: 'the shell is risky');
      await tester.tap(find.text('Web'));
      await settle(tester);
      final body = api.posts.last.$2['bot'] as Map;
      expect(body['id'], 'b2');
      expect((body['tools'] as Map)['deny'], ['web_fetch', 'web_search']);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a new bot: its handle follows the name, a preset gives its bio, persona and colour', (tester) async {
      final api = await openApp(tester);
      api.answers['save'] = (_) => {'ok': true, 'bot': {'id': 'b4'}};
      await openMore(tester, 'Teams');
      final add = find.text('New bot');
      await tester.ensureVisible(add);
      await tester.pump();
      await tester.tap(add);
      await settle(tester);
      await tester.tap(find.text('Coder'));
      await settle(tester);
      await tester.enterText(find.byType(TextField).first, 'Data Scout');
      await settle(tester);
      expect(find.text('data-scout'), findsOneWidget);
      await tester.tap(find.text('Create bot'));
      await settle(tester);
      final (path, body) = api.posts.firstWhere((p) => p.$1 == 'save');
      expect(path, 'save');
      final bot = body['bot'] as Map;
      expect(bot['name'], 'Data Scout');
      expect(bot['handle'], 'data-scout');
      expect(bot['bio'], 'Writes, reviews and fixes code.');
      expect(bot['persona'], startsWith('You are Data Scout, a pragmatic senior engineer.'));
      expect(bot['avatar'], {'kind': 'initials', 'color': '#10b981'});
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('schedules: each bot’s, paused with a switch, a new one timed daily in the computer’s zone', (tester) async {
      final api = await openApp(tester);
      api.gets['catalog'] = sampleCatalog;
      api.gets['schedules'] = () => {'items': []};
      api.gets['schedules?bot=b3'] = () => {'items': [briefing()]};
      await openMore(tester, 'Schedule');
      expect(api.calls, containsAll(['schedules?bot=b1', 'schedules?bot=b2', 'schedules?bot=b3']));
      expect(find.text('Morning brief'), findsOneWidget);
      expect(find.text('Every day 09:00 (Asia/Shanghai)'), findsOneWidget);
      await tester.tap(find.byType(Switch));
      await settle(tester);
      expectPost(api, 'schedules/toggle', {'id': 'sc1', 'active': false});

      await tester.tap(find.text('New schedule'));
      await settle(tester);
      await tester.tap(find.text('Atlas').last);
      await tester.enterText(find.byType(TextField).at(0), 'Weekly report');
      await tester.enterText(find.byType(TextField).at(1), 'Write up the week.');
      await settle(tester);
      await tester.tap(find.text('Save'));
      await settle(tester);
      expect(api.posts.last.$1, 'schedules/save');
      expect(api.posts.last.$2, {
        'botId': 'b1',
        'title': 'Weekly report',
        'prompt': 'Write up the week.',
        'timing': {'kind': 'daily', 'daily': {'time': '09:00:00', 'time_zone': 'Asia/Shanghai'}},
      });
      expect(find.text('Schedule created.'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('memory: the team’s shared notes, a pinned one first; a new note saved with its kind', (tester) async {
      final api = await openApp(tester);
      api.gets['memory'] = teamMemory;
      await openMore(tester, 'Memory');
      expect(find.text('Shared notes'), findsOneWidget);
      expect(find.text('OPC · One-person company'), findsNothing);
      expect(find.text('One-person company'), findsOneWidget, reason: 'the project, with its notes');
      await tester.tap(find.text('Shared notes'));
      await settle(tester);
      final pinned = tester.getTopLeft(find.text('Reply in Chinese.')).dy;
      expect(pinned, lessThan(tester.getTopLeft(find.text('Prices are in USD.')).dy));
      expect(find.text('Pinned'), findsOneWidget);

      await tester.tap(find.text('Add note'));
      await settle(tester);
      await tester.enterText(find.byType(TextField), 'Invoices go out on the 1st.');
      await tester.tap(find.text('How-to'));
      await settle(tester);
      await tester.tap(find.text('Save'));
      await settle(tester);
      expectPost(api, 'memory/put', {
        'scope': 'team',
        'note': {'text': 'Invoices go out on the 1st.', 'kind': 'procedure', 'pinned': false, 'until': ''},
      });
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('usage: totals, by bot and task; another window read on a tap', (tester) async {
      final api = await openApp(tester);
      final report = jsonDecode(File('test/fixtures/usage_7d.json').readAsStringSync()) as Map<String, Object?>;
      api.gets['usage'] = () => report;
      await openMore(tester, 'Usage');
      expect(api.calls.where((c) => c.startsWith('usage?range=7d&tz=')), isNotEmpty);
      expect(find.text(r'$0.187'), findsWidgets);
      expect(find.textContaining('+201% vs the period before'), findsOneWidget);
      await tester.scrollUntilVisible(find.text('Deploy the site'), 300);
      expect(find.text('Morning brief'), findsOneWidget);
      await tester.tap(find.text('30 days'));
      await settle(tester);
      expect(api.calls.where((c) => c.startsWith('usage?range=30d&tz=')), isNotEmpty);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('settings: consolidation switched off, how many tasks run at once', (tester) async {
      final api = await openApp(tester);
      api.gets['settings'] = botsSettings;
      api.gets['catalog'] = sampleCatalog;
      await openMore(tester, 'Bots settings');
      final dream = find.text('Consolidate every day');
      await tester.ensureVisible(dream);
      await tester.pump();
      await tester.tap(dream);
      await settle(tester);
      expectPost(api, 'settings', {
        'patch': {'memory': {'dream': false}},
      });
      final working = find.text('Tasks worked on at once');
      await tester.scrollUntilVisible(working, 200);
      await tester.tap(working);
      await settle(tester);
      await tester.enterText(find.byType(TextField), '6');
      await tester.pump();
      await tester.tap(find.text('Save'));
      await settle(tester);
      expectPost(api, 'settings', {
        'patch': {'tickets': {'maxWorking': 6}},
      });
      await tester.pumpWidget(const SizedBox());
    });
  });
}
