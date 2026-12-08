import 'package:dsh_bots/core/board.dart';
import 'package:dsh_bots/core/tasks.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'support.dart';

final t0 = DateTime(2026, 12, 3, 10).millisecondsSinceEpoch; // a Thursday
const hour = 3600 * 1000;

Map<String, Object?> card(String id, String status, {String title = '', String ref = '', String projectId = '', int at = 0, Map<String, Object?> extra = const {}}) => {
      'id': id,
      'title': title.isEmpty ? 'Card $id' : title,
      'status': status,
      if (ref.isNotEmpty) 'ref': ref,
      if (projectId.isNotEmpty) 'projectId': projectId,
      'done': 0,
      'total': 0,
      'bots': ['b1'],
      'createdAt': at == 0 ? t0 : at,
      'updatedAt': at == 0 ? t0 : at,
      ...extra,
    };

/// A board: one card in each column, one dropped, one under no project; and the projects.
Map<String, Object?> sampleNeeds() => {
      'items': [
        card('ntodo0001', 'todo', title: 'Write the launch post', ref: 'OPC-3', projectId: 'pj1', extra: {
          'after': [
            {'id': 'nwork0001', 'title': 'Ship the site', 'status': 'working', 'ref': 'OPC-2'},
          ],
        }),
        card('nwork0001', 'working', title: 'Ship the site', ref: 'OPC-2', projectId: 'pj1', at: t0 + hour, extra: {
          'done': 1,
          'total': 3,
          'latest': {'status': 'progress', 'at': t0 + hour, 'botId': 'b2', 'ticket': 'tk1', 'preview': 'Deploying now'},
        }),
        card('nwait0001', 'waiting', title: 'Pick a domain', at: t0 + 2 * hour, extra: {
          'waiting': ['tk2'],
          'latest': {'status': 'question', 'at': t0 + 2 * hour, 'botId': 'b2', 'ticket': 'tk2', 'preview': 'Which domain do you like?'},
        }),
        card('nfail0001', 'failed', title: 'Renew the certificate', at: t0 + 3 * hour),
        card('ndone0001', 'done', title: 'Logo', ref: 'OPC-1', projectId: 'pj1', extra: {'endedAt': t0 + 4 * hour}),
        card('nstop0001', 'stopped', title: 'Old idea'),
      ],
      'next_offset': null,
    };

Map<String, Object?> sampleProjects() => {
      'items': [
        {'id': 'pj1', 'key': 'OPC', 'name': 'One-person company', 'brief': 'The company', 'dir': '/work/opc', 'next': 4, 'counts': {'todo': 1}},
      ],
    };

Map<String, Object?> sampleCard() => {
      ...card('nwork0001', 'working', title: 'Ship the site', ref: 'OPC-2', projectId: 'pj1', extra: {'done': 1, 'total': 3, 'via': 'board'}),
      'description': 'Put it on **Vercel**.',
      'asks': [
        {'at': t0, 'text': 'Ship the site\n\nPut it on Vercel.', 'via': 'board'},
        {'at': t0 + hour, 'text': 'Also add a sitemap'},
      ],
      'results': [
        {'at': t0 + 2 * hour, 'botId': 'b2', 'ticket': 'tk1', 'text': 'Staging is up.'},
      ],
      'tickets': [
        {'id': 'tk1', 'title': 'Deploy the site', 'botId': 'b2', 'stage': 'working', 'requester': {'kind': 'user'}, 'createdAt': t0, 'updatedAt': t0 + hour},
      ],
    };

void main() {
  group('cards', () {
    test('rows, their columns and the dropped ones apart, newest change first', () {
      final page = NeedsPage.parse(sampleNeeds())!;
      final cols = boardColumns(page.items);
      expect(cols.columns[BoardColumn.todo]!.map((r) => r.id), ['ntodo0001']);
      expect(cols.columns[BoardColumn.working]!.map((r) => r.id), ['nwork0001']);
      expect(cols.columns[BoardColumn.needs]!.map((r) => r.id), ['nfail0001', 'nwait0001'], reason: 'a question and a card not done wait for you');
      expect(cols.columns[BoardColumn.done]!.map((r) => r.id), ['ndone0001']);
      expect(cols.stopped.map((r) => r.id), ['nstop0001']);
      final todo = page.items.first;
      expect((todo.startable, todo.open, todo.after.single.ref), (true, false, 'OPC-2'));
      expect(page.items[1].latest?.preview, 'Deploying now');
      expect(NeedsPage.parse({'oops': 1}), isNull);
    });

    test('a card view: its words after the card itself, what waits, what was delivered, its tasks', () {
      final v = NeedView.parse(sampleCard())!;
      expect(v.yourWords.map((a) => a.text), ['Also add a sitemap'], reason: 'a card filed on the board starts with its own text');
      // Merged: the other card's words come first in time; this card's own still are the ones left out.
      final merged = NeedView.parse({
        ...sampleCard(),
        'asks': [
          {'at': t0 - hour, 'text': 'Buy the domain', 'via': 'board', 'from': 'nother0001'},
          {'at': t0, 'text': 'Ship the site\n\nPut it on Vercel.', 'via': 'board'},
        ],
      })!;
      expect(merged.yourWords.map((a) => a.text), ['Buy the domain']);
      expect(v.results.single.text, 'Staging is up.');
      expect(v.tickets.single.id, 'tk1');
      expect(v.description, contains('Vercel'));
      expect(v.asking, isNull);
      final waiting = NeedView.parse({...card('n', 'waiting', extra: {'waiting': ['tk2'], 'latest': {'status': 'question', 'ticket': 'tk2', 'botId': 'b2', 'preview': 'Which?'}})})!;
      expect(waiting.asking?.ticket, 'tk2');
    });

    test('what a card may wait for: not itself, not dropped, not waited for already', () {
      final rows = NeedsPage.parse(sampleNeeds())!.items;
      expect(waitable(rows, 'ntodo0001', ['nwork0001']).map((r) => r.id), isNot(anyOf(contains('ntodo0001'), contains('nstop0001'), contains('nwork0001'))));
    });

    test('periods as the panel counts them; the filter as a path', () {
      final now = DateTime(2026, 12, 3, 15); // Thursday
      expect(periodRange(BoardPeriod.today, now: now), (DateTime(2026, 12, 3).millisecondsSinceEpoch, DateTime(2026, 12, 4).millisecondsSinceEpoch));
      expect(periodRange(BoardPeriod.week, now: now).$1, DateTime(2026, 11, 30).millisecondsSinceEpoch, reason: 'a week starts on Monday');
      expect(periodRange(BoardPeriod.lastMonth, now: now), (DateTime(2026, 11, 1).millisecondsSinceEpoch, DateTime(2026, 12, 1).millisecondsSinceEpoch));
      expect(periodRange(BoardPeriod.custom, customFrom: DateTime(2026, 12, 5), customTo: DateTime(2026, 12, 1)), (DateTime(2026, 12, 1).millisecondsSinceEpoch, DateTime(2026, 12, 6).millisecondsSinceEpoch), reason: 'the wrong way round, swapped; the last day whole');
      expect(const BoardFilter().path, 'needs?limit=300');
      expect(const BoardFilter(q: 'site map', archived: true).path, 'needs?limit=300&q=site+map&archived=1');
      final rows = NeedsPage.parse(sampleNeeds())!.items;
      expect(rows.where(const BoardFilter(project: 'none').shows).every((r) => r.ref.isEmpty), isTrue);
      expect(rows.where(const BoardFilter(project: 'pj1').shows).length, 3);
    });

    test('tasks group as the panel\'s Tasks page has them', () {
      TicketRow row(String stage, {bool asking = false}) => TicketRow.parse({'id': 't', 'stage': stage, 'asking': asking})!;
      expect(taskGroupOf(row('question')), TaskGroup.needs);
      expect(taskGroupOf(row('working', asking: true)), TaskGroup.needs);
      expect(taskGroupOf(row('stalled')), TaskGroup.needs);
      expect(taskGroupOf(row('queued')), TaskGroup.progress);
      expect(taskGroupOf(row('stopped')), TaskGroup.done);
    });

    test('a task view: its card, its relations, its usage from the runs when the Host gives no total', () {
      final v = TicketView.parse({
        'id': 'tk1',
        'stage': 'done',
        'parentId': 'tk0',
        'children': ['tk2', {'id': 'tk3'}],
        'need': {'id': 'nwork0001', 'title': 'Ship the site', 'ref': 'OPC-2'},
        'runs': [
          {'id': 'r1', 'tokens': 1200, 'calls': 3, 'cost': {'USD': 0.01}},
          {'id': 'r2', 'tokens': 800, 'calls': 2, 'cost': {'USD': 0.02}},
        ],
        'origin': {'via': 'telegram'},
      })!;
      expect((v.parentId, v.need?.ref, v.via), ('tk0', 'OPC-2', 'telegram'));
      expect(v.children, ['tk2', 'tk3']);
      expect((v.usage.tokens, v.usage.calls), (2000, 5));
      expect(v.usage.cost['USD'], closeTo(0.03, 1e-9));
    });
  });

  group('the board', () {
    Future<FakeApi> board(WidgetTester tester) async {
      final api = await openApp(tester);
      api.gets['needs'] = sampleNeeds;
      api.gets['projects'] = sampleProjects;
      api.gets['needs/nwork0001'] = sampleCard;
      api.gets['tickets/tk1'] = () => {'id': 'tk1', 'title': 'Deploy the site', 'botId': 'b2', 'stage': 'working', 'need': {'id': 'nwork0001', 'title': 'Ship the site', 'ref': 'OPC-2'}};
      await tester.tap(find.text('Board'));
      await settle(tester);
      return api;
    }

    testWidgets('columns with their counts; a card says how far it got; project chips filter', (tester) async {
      final api = await board(tester);
      expect(api.calls, contains('needs?limit=300'));
      expect(find.text('Ship the site'), findsOneWidget, reason: 'In progress first');
      expect(find.text('1/3 done'), findsOneWidget);
      expect(find.text('Deploying now'), findsOneWidget);
      // The test font is wider than the row: tap the chip's start.
      final opc = find.text('OPC · One-person company  3');
      await tester.ensureVisible(opc);
      await tester.tapAt(tester.getTopLeft(opc) + const Offset(12, 6));
      await settle(tester);
      // Waiting for you: the question and the card that did not get done.
      final waitingTab = find.descendant(of: find.byType(TabBar), matching: find.text('Waiting for you'));
      await tester.ensureVisible(waitingTab); // past the phone's edge, as on a phone
      await tester.tap(waitingTab);
      await settle(tester);
      expect(find.text('Pick a domain'), findsNothing, reason: 'filtered to OPC');
      await tester.dragUntilVisible(find.text('All  6'), find.byType(ListView).first, const Offset(200, 0));
      await tester.tap(find.text('All  6'));
      await settle(tester);
      expect(find.text('Pick a domain'), findsOneWidget);
      expect(find.text('Renew the certificate'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a long press starts a card in To do, as dragging it does in the panel', (tester) async {
      final api = await board(tester);
      await tester.tap(find.descendant(of: find.byType(TabBar), matching: find.text('To do')));
      await settle(tester);
      expect(find.text('After OPC-2'), findsOneWidget);
      await tester.longPress(find.text('Write the launch post'));
      await settle(tester);
      await tester.tap(find.text('Start'));
      await settle(tester);
      expect(api.posts.last.$1, 'needs/ntodo0001/start');
      expect(find.text('Started.'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a card: its words, what was delivered, its tasks; renamed; merged; an older Bots says it cannot merge', (tester) async {
      final api = await board(tester);
      await tester.tap(find.text('Ship the site'));
      await settle(tester);
      expect(find.text('What you said'), findsOneWidget);
      expect(find.text('Also add a sitemap'), findsOneWidget);
      expect(find.text('What was delivered'), findsOneWidget);
      expect(find.text('Staging is up.'), findsOneWidget);
      await tester.scrollUntilVisible(find.text('Deploy the site'), 200);
      expect(find.text('The tasks behind it (1)'), findsOneWidget);

      await tester.tap(find.byTooltip('More').last);
      await settle(tester);
      await tester.tap(find.text('Rename'));
      await settle(tester);
      await tester.enterText(find.byType(TextField), 'Ship the new site');
      await tester.tap(find.text('Save'));
      await settle(tester);
      expect(api.posts.last, isA<(String, Map<String, Object?>)>().having((p) => p.$1, 'path', 'needs/nwork0001/rename').having((p) => p.$2, 'body', {'title': 'Ship the new site'}));

      // Merge, on a Bots without the route.
      api.answers['needs/nwork0001/merge'] = (_) => {'ok': false, 'reason': 'no such route'};
      await tester.tap(find.byTooltip('More').last);
      await settle(tester);
      await tester.tap(find.text('Merge into another card'));
      await settle(tester);
      await tester.tap(find.text('Pick a domain'));
      await settle(tester);
      await tester.tap(find.text('Merge into another card').last);
      await settle(tester);
      expect(api.posts.last.$2, {'into': 'nwait0001'});
      expect(find.textContaining('newer Bots'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a new card goes to To do; a project is made', (tester) async {
      final api = await board(tester);
      await tester.tap(find.text('New card'));
      await settle(tester);
      await tester.enterText(find.widgetWithText(TextField, 'Title'), 'Plan the launch');
      await tester.pump();
      await tester.tap(find.text('Add to To do'));
      await settle(tester);
      final create = api.posts.where((p) => p.$1 == 'needs/create').single.$2;
      expect(create['title'], 'Plan the launch');
      expect(create['start'], isFalse);
      expect(find.text('Added to To do.'), findsOneWidget);

      await tester.tap(find.byTooltip('More').first);
      await settle(tester);
      await tester.tap(find.text('Projects'));
      await settle(tester);
      expect(find.text('One-person company'), findsOneWidget);
      await tester.tap(find.text('New project'));
      await settle(tester);
      await tester.enterText(find.widgetWithText(TextField, 'Name'), 'Website');
      await tester.pump();
      await tester.tap(find.text('Save'));
      await settle(tester);
      expect(api.posts.last.$1, 'projects/save');
      expect((api.posts.last.$2['project'] as Map)['name'], 'Website');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a task names its card, which opens', (tester) async {
      await board(tester);
      await tester.tap(find.text('Ship the site'));
      await settle(tester);
      await tester.scrollUntilVisible(find.text('Deploy the site'), 200);
      await tester.tap(find.text('Deploy the site'));
      await settle(tester);
      expect(find.textContaining('Its card · OPC-2'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });
  });
}
