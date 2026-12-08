import 'package:dsh_bots/core/display.dart';
import 'package:dsh_bots/core/models.dart';
import 'package:dsh_bots/l10n/app_localizations_en.dart';
import 'package:dsh_bots/l10n/app_localizations_zh.dart';
import 'package:flutter_test/flutter_test.dart';

Bot bot(String id, {String team = '', bool lead = false, bool dispatcher = false, String name = ''}) =>
    Bot(id: id, name: name.isEmpty ? id : name, handle: id, isDispatcher: dispatcher, avatar: const BotAvatar(kind: 'initials'), team: team, lead: lead);

void main() {
  test('initials as the panel derives them (Han names keep their characters)', () {
    expect(initialsOf('Data Scout'), 'DS');
    expect(initialsOf('Atlas'), 'AT');
    expect(initialsOf('DataBot'), 'DB');
    expect(initialsOf('a'), 'A');
    expect(initialsOf('  '), '?');
    expect(initialsOf('研究员'), '研究');
    expect(initialsOf('Quill 主编'), 'Q主');
  });

  test('groups: the dispatcher, teams in order, a team of your own with nobody yet, then the rest; leads first', () {
    final s = BotsState(
      bots: [bot('w1', team: 'dev'), bot('atlas', dispatcher: true), bot('free'), bot('w2', team: 'dev', lead: true), bot('c1', team: 'content')],
      teams: const [
        TeamView(id: 'content', nameEn: 'Content', nameZh: '内容'),
        TeamView(id: 'dev', nameEn: 'Dev', nameZh: '研发'),
        TeamView(id: 'mine', nameEn: 'Mine', nameZh: '', custom: true),
      ],
    );
    final g = groupByTeam(s)!;
    expect(g.map((x) => x.id), ['desk', 'dev', 'content', 'mine', '']);
    expect(g[1].bots.map((b) => b.id), ['w2', 'w1']);
    expect(g[1].team!.name('zh'), '研发');
    expect(g[3].bots, isEmpty);
    expect(g[3].team!.name('zh'), 'Mine');
  });

  test('no teams: a flat list', () {
    expect(groupByTeam(BotsState(bots: [bot('a'), bot('b')], teams: const [])), isNull);
  });

  test('activity in words, as the panel says it', () {
    final en = AppLocalizationsEn();
    final zh = AppLocalizationsZh();
    expect(activityLine(en, const Activity(kind: 'thinking')), 'Thinking');
    expect(activityLine(en, const Activity(kind: 'writing')), 'Writing the reply');
    expect(activityLine(en, const Activity(kind: 'tool', tool: 'bash', detail: 'npm test')), 'Running npm test');
    expect(activityLine(en, const Activity(kind: 'tool', tool: 'bash')), 'Running a command');
    expect(activityLine(zh, const Activity(kind: 'tool', tool: 'web_search', detail: 'flutter')), '搜索“flutter”');
    expect(activityLine(en, const Activity(kind: 'tool', tool: 'bot_send_message', detail: '@forge')), 'Handing work to @forge');
    expect(activityLine(en, const Activity(kind: 'tool', tool: 'bot_send_message', detail: '#12')), 'Writing to task 12');
    expect(activityLine(en, const Activity(kind: 'tool', tool: 'bot_send_message')), 'Reporting back');
    expect(activityLine(en, const Activity(kind: 'tool', tool: 'mcp__github__create_issue')), 'Using create_issue');
    expect(activityLine(zh, const Activity(kind: 'tool', tool: 'generate_image')), '画图中');
  });

  group('state and live', () {
    test('parses state and applies the live part', () {
      final s = BotsState.parse({
        'bots': [
          {'id': 'b1', 'name': 'Atlas', 'handle': 'atlas', 'role': 'primary', 'avatar': {'kind': 'emoji', 'color': '#123456'}},
          {'id': 'b2', 'name': 'Forge', 'handle': 'forge', 'status': 'running', 'asking': 3},
          'junk',
        ],
        'teams': [],
        'version': 4,
        'taskActivity': {'t1': {}},
      });
      expect(s.bots, hasLength(2));
      expect(s.bots.first.isDispatcher, isTrue);
      expect(s.bots.first.avatar.kind, 'initials');
      expect(s.bots[1].asking, 3);
      expect(s.busy, isTrue);
      final live = LiveSnapshot.parse({
        'bots': {
          'b2': {'status': 'idle'},
        },
        'taskActivity': {},
      })!;
      final shown = s.withLive(live);
      expect(shown.bots[1].status, 'idle');
      expect(shown.bots[1].asking, 3, reason: 'counts come from state');
      expect(shown.busy, isFalse);
    });

    test('a bot that stops, a task that ends or a finished avatar brings the whole state', () {
      LiveSnapshot snap(Map<String, Object?> bots, [Map<String, Object?> tasks = const {}]) => LiveSnapshot.parse({'bots': bots, 'taskActivity': tasks})!;
      final running = snap({'a': {'status': 'running'}}, {'t': {}});
      expect(snap({'a': {'status': 'idle'}}, {'t': {}}).endsSomethingOf(running), isTrue);
      expect(snap({'a': {'status': 'running'}}).endsSomethingOf(running), isTrue);
      expect(snap({'a': {'status': 'running'}}, {'t': {}}).endsSomethingOf(running), isFalse);
      expect(snap({'a': {'status': 'idle'}}).endsSomethingOf(snap({'a': {'status': 'idle', 'avatarPending': true}})), isTrue);
    });
  });
}
