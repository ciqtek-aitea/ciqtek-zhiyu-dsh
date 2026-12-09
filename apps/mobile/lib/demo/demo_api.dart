// The demo computer's Bots, answered on the phone from a [DemoWorld]: every read the screens make, a message sent
// (the bot answers that this is a demo), a question answered. Other changes are refused with a word that this is a
// demo. Its event stream says hello at once and tells of what changes, as a real Bots's does.
import 'dart:async';
import 'dart:convert';

import 'package:flutter/services.dart';

import '../core/api.dart';
import '../core/clock.dart';
import '../core/json.dart';
import '../core/models.dart';
import '../transport/link.dart';
import 'demo_world.dart';

class DemoApi extends BotsApi {
  DemoApi(this.world, {this.replyDelay = const Duration(milliseconds: 1600)});

  final DemoWorld world;

  /// How long a bot "thinks" before it answers a message.
  final Duration replyDelay;

  /// GETs this demo had no answer for: a screen read something new (the tests check this stays empty).
  final List<String> unknown = [];

  final _changes = StreamController<String>.broadcast();
  bool _closed = false;

  String t(String en, String zh) => world.t(en, zh);

  String get refusal => t(
        'This is a demo, so changes are not saved. Add your own computer to use it for real.',
        '这是演示，改动不会保存。添加你自己的电脑就能真的用。',
      );

  @override
  Uri get baseUrl => Uri.parse('http://demo.invalid');

  @override
  Map<String, String> get headers => const {};

  // ---- reads

  @override
  Future<Object?> get(String path, {Map<String, String> extraHeaders = const {}}) async {
    final uri = Uri.parse(path);
    final q = uri.queryParameters;
    final p = uri.path;
    final w = world;
    switch (p) {
      case 'state':
        return _state();
      case 'activity':
        return _activity();
      case 'catalog':
        return {...w.catalog, 'zone': w.zone};
      case 'teams':
        return w.templates;
      case 'messages':
        return _messages(q['bot'] ?? '', q['topic'] ?? '');
      case 'needs':
        return {'items': _needs(q), 'next_offset': null};
      case 'projects':
        return {'items': _projects()};
      case 'tickets':
        final bot = q['bot'] ?? '';
        final rows = [for (final x in w.tickets.values) if (bot.isEmpty || x['botId'] == bot) _ticketRow(x)]
          ..sort((a, b) => jMs(b['updatedAt']).compareTo(jMs(a['updatedAt'])));
        return {'items': rows, 'next_offset': null};
      case 'schedules':
        return {'items': w.schedules[q['bot'] ?? ''] ?? const <Object?>[]};
      case 'memory':
        return w.memoryOf(q['bot'] ?? 'team');
      case 'usage':
        return w.usage(q['range'] ?? '7d');
      case 'settings':
        return {'settings': w.settings};
      case 'models/sources':
        return {
          'custom': const <Object?>[],
          'logins': [
            {'id': 'codex', 'name': 'Codex CLI', 'product': 'ChatGPT', 'found': false, 'supported': true},
            {'id': 'claude-code', 'name': 'Claude Code', 'product': 'Claude', 'found': false, 'supported': false, 'reason': 'terms'},
          ],
          'apis': const ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'],
          'writable': true,
        };
      case 'files':
        final words = (q['q'] ?? '').toLowerCase().split(RegExp(r'\s+')).where((x) => x.isNotEmpty);
        const files = ['README.md', 'plan.md', 'pricing.md', 'finance.xlsx', 'app/lib/main.dart', 'app/lib/login.dart', 'app/lib/plans_page.dart', 'server/index.js', 'launch/post-draft.md'];
        return {'ok': true, 'root': '/Users/you/brewlog', 'files': [for (final f in files) if (words.every(f.toLowerCase().contains)) f], 'truncated': false};
    }
    if (p.startsWith('needs/')) {
      final n = _need(Uri.decodeComponent(p.substring(6)));
      if (n != null) return _needView(n);
    }
    if (p.startsWith('tickets/')) {
      final x = w.tickets[Uri.decodeComponent(p.substring(8))];
      if (x != null) return {...x, 'need': _needOfTicket(jStr(x['id']))};
    }
    unknown.add(path);
    throw ApiException(ApiFailure.badResponse, 'HTTP 404 no such route', 404);
  }

  Map<String, Object?> _state() {
    final w = world;
    final opc = jMap(w.templates.map(jMap).where((x) => x['id'] == 'opc').firstOrNull);
    final rows = [for (final n in w.needs) _needRow(n)];
    return {
      'bots': [for (final id in w.order) w.bots[id]],
      'apps': w.apps,
      'primaryId': DemoWorld.atlas,
      'version': w.version,
      'botsVersion': '0.24.0',
      'dispatcher': 'router',
      'routerActive': false,
      'teams': [
        {
          'id': 'opc',
          'name': opc['name'] ?? {'en': 'One-person company', 'zh': '一人公司'},
          'tagline': opc['tagline'] ?? const <String, Object?>{},
          'color': '#7c5cff',
          'template': 'opc',
          'members': const [DemoWorld.compass, DemoWorld.forge, DemoWorld.echo, DemoWorld.harbor, DemoWorld.ledger],
          'lead': DemoWorld.compass,
        },
      ],
      'asks': w.asks,
      // As the plugin does: a task with a question, a failure or an ask open in it waits for the person.
      'attention': [
        for (final x in w.tickets.values.toList()..sort((a, b) => jMs(b['updatedAt']).compareTo(jMs(a['updatedAt']))))
          if (const {'question', 'failed', 'stalled'}.contains(x['stage']) || x['asking'] == true) _ticketRow(x),
      ],
      'taskActivity': _taskActivity(),
      'needs': {'waiting': rows.where((r) => r['status'] == 'waiting').length, 'working': rows.where((r) => r['status'] == 'working').length},
      'display': jMap(w.settings['display']),
      'at': appNow().millisecondsSinceEpoch,
    };
  }

  Map<String, Object?> _taskActivity() => {
        for (final x in world.tickets.values)
          if (x['activity'] is Map && x['asking'] != true && x['stage'] == 'working') x['id'] as String: {...jMap(x['activity']), 'botId': x['botId'], 'title': x['title']},
      };

  Map<String, Object?> _activity() => {
        'ok': true,
        'at': appNow().millisecondsSinceEpoch,
        'bots': {
          for (final id in world.order)
            id: {'status': world.bots[id]!['status'], if (world.bots[id]!['activity'] is Map) 'activity': world.bots[id]!['activity']},
        },
        'taskActivity': _taskActivity(),
        'answering': const <String, Object?>{},
      };

  Map<String, Object?> _messages(String bot, String topic) {
    final all = [for (final m in world.messages) if (bot.isEmpty || m['chat'] == bot) m]..sort((a, b) => jMs(a['at']).compareTo(jMs(b['at'])));
    if (topic.isNotEmpty) {
      final items = [for (final m in all) if (m['id'] == topic || m['topic'] == topic) m];
      final sum = world.threadOf(topic);
      return {'items': items, 'threads': sum == null ? const <String, Object?>{} : {topic: sum}};
    }
    return {
      'items': all,
      'threads': {
        for (final m in all)
          if (jStr(m['topic']).isEmpty && world.threadOf(jStr(m['id'])) != null) jStr(m['id']): world.threadOf(jStr(m['id'])),
      },
    };
  }

  Map<String, Object?> _ticketRow(Map<String, Object?> x) => {
        for (final k in const ['id', 'title', 'botId', 'stage', 'requester', 'via', 'board', 'asking', 'askingApproval', 'activity', 'createdAt', 'updatedAt', 'lastReport'])
          if (x.containsKey(k) && !(k == 'activity' && x['stage'] != 'working')) k: x[k],
      };

  Map<String, Object?>? _need(String idOrRef) => world.needs.where((n) => n['id'] == idOrRef || n['ref'] == idOrRef).firstOrNull;

  Map<String, Object?>? _needOfTicket(String id) {
    final n = world.needs.where((n) => jStrings(n['tickets']).contains(id)).firstOrNull;
    return n == null ? null : {'id': n['id'], 'title': n['title'], if (jStr(n['ref']).isNotEmpty) 'ref': n['ref']};
  }

  Map<String, Object?> _needRow(Map<String, Object?> n) {
    final list = [for (final id in jStrings(n['tickets'])) ?world.tickets[id]];
    final reports = [
      for (final x in list)
        for (final r in jList(x['reports']).map(jMap)) {...r, 'botId': x['botId'], 'ticket': x['id']},
    ]..sort((a, b) => jMs(a['at']).compareTo(jMs(b['at'])));
    final waiting = [for (final x in list) if (x['stage'] == 'question' || x['asking'] == true) jStr(x['id'])];
    final done = list.where((x) => x['stage'] == 'done').length;
    final updated = [jMs(n['createdAt']), for (final x in list) jMs(x['updatedAt'])].reduce((a, b) => a > b ? a : b);
    final latest = reports.isEmpty ? null : reports.last;
    return {
      for (final k in const ['id', 'title', 'ref', 'projectId', 'number', 'after']) if (n.containsKey(k)) k: n[k],
      'status': n['status'],
      'done': done,
      'total': list.length,
      if (waiting.isNotEmpty) 'waiting': waiting,
      'bots': {for (final x in list) jStr(x['botId'])}.toList(),
      if (latest != null) 'latest': {'status': latest['status'], 'at': latest['at'], 'botId': latest['botId'], 'ticket': latest['ticket'], 'preview': _preview(jStr(latest['text']))},
      'createdAt': n['createdAt'],
      'updatedAt': updated,
      if (n['status'] == 'done') 'endedAt': updated,
    };
  }

  Map<String, Object?> _needView(Map<String, Object?> n) {
    final list = [for (final id in jStrings(n['tickets'])) ?world.tickets[id]];
    return {
      ..._needRow(n),
      if (jStr(n['description']).isNotEmpty) 'description': n['description'],
      'asks': n['asks'] ?? const <Object?>[],
      'tickets': [for (final x in list) _ticketRow(x)],
      'results': [
        for (final x in list)
          for (final r in jList(x['reports']).map(jMap))
            if (r['status'] == 'done') {'at': r['at'], 'botId': x['botId'], 'ticket': x['id'], 'text': r['text']},
      ],
    };
  }

  List<Map<String, Object?>> _projects() {
    Map<String, Object?> project(String id, String key, String name, String brief, int next) {
      final counts = <String, int>{'todo': 0, 'working': 0, 'waiting': 0, 'done': 0, 'stopped': 0};
      for (final n in world.needs.where((n) => n['projectId'] == id)) {
        final s = jStr(n['status']);
        counts[s] = (counts[s] ?? 0) + 1;
      }
      return {'id': id, 'key': key, 'name': name, 'brief': brief, 'dir': '', 'next': next, 'counts': counts, 'createdAt': world.ago(days: 12), 'updatedAt': world.ago(hours: 1)};
    }

    return [
      project(DemoWorld.project, 'BL', t('Brewlog 2.0', '豆记 2.0'), t('Offline logging, a yearly plan, and the 2.0 launch.', '离线记录、年付，以及 2.0 的发布。'), 6),
      project('pj-demo-growth', 'GR', t('Growth', '增长'), t('Pricing, posts and what people are saying.', '定价、发帖和用户口碑。'), 2),
    ];
  }

  List<Map<String, Object?>> _needs(Map<String, String> q) {
    final archived = q['archived'] == '1' || q['archived'] == 'true';
    final words = (q['q'] ?? '').toLowerCase().split(RegExp(r'\s+')).where((x) => x.isNotEmpty).toList();
    bool says(Map<String, Object?> n) => words.every('${n['ref'] ?? ''}\n${n['title']}\n${n['description'] ?? ''}'.toLowerCase().contains);
    return archived ? const [] : ([for (final n in world.needs) if (says(n)) _needRow(n)]..sort((a, b) => jMs(b['updatedAt']).compareTo(jMs(a['updatedAt']))));
  }

  static String _preview(String text) {
    final one = text.replaceAll(RegExp(r'\s+'), ' ').trim();
    return one.length <= 160 ? one : '${one.substring(0, 157)}…';
  }

  // ---- changes

  @override
  Future<Map<String, Object?>> post(String path, Map<String, Object?> body, {Duration? timeout, Map<String, String> extraHeaders = const {}}) async {
    if (path == 'send') return _send(body);
    if (path == 'threads/seen') return {'ok': true};
    final answer = RegExp(r'^asks/([^/]+)/answer$').firstMatch(path);
    if (answer != null) return _answer(Uri.decodeComponent(answer[1]!), body);
    return {'ok': false, 'reason': refusal};
  }

  @override
  Future<Map<String, Object?>> patch(String path, Map<String, Object?> body, {Duration? timeout, Map<String, String> extraHeaders = const {}}) async {
    return {'ok': false, 'reason': refusal};
  }

  Map<String, Object?> _send(Map<String, Object?> body) {
    final w = world;
    final to = jStr(body['to']);
    final bot = w.bots[to];
    final text = jStr(body['text']).trim();
    if (bot == null || text.isEmpty) return {'ok': false, 'reason': refusal};
    final reply = jStr(body['replyTo']);
    final root = reply.isEmpty ? '' : (jStr(w.messages.where((m) => m['id'] == reply).firstOrNull?['topic']).isNotEmpty ? jStr(w.messages.firstWhere((m) => m['id'] == reply)['topic']) : reply);
    final now = appNow().millisecondsSinceEpoch;
    final mine = <String, Object?>{
      'id': w.newId('msg'),
      'from': 'user',
      'to': to,
      'chat': to,
      'kind': 'user',
      'text': text,
      'at': now,
      if (root.isNotEmpty) 'topic': root,
    };
    w.messages.add(mine);
    w.version++;
    _tell('message', {'id': mine['id'], 'bots': [to], if (root.isNotEmpty) 'topic': root});
    // The bot thinks a moment, then says this is a demo.
    bot['status'] = 'running';
    bot['activity'] = {'kind': 'thinking', 'startedAt': now, 'stepAt': now, 'steps': 0};
    _tell('activity', _activity());
    Timer(replyDelay, () {
      if (_closed) return;
      final name = jStr(bot['name']).split(' ').first;
      final answer = <String, Object?>{
        'id': w.newId('msg'),
        'from': to,
        'to': 'user',
        'chat': to,
        'kind': 'dm',
        'text': t(
          'This is a demo, so nothing really runs here. Add your own computer and $name will do it for real: it works on your files, with your tools, and reports back right here.',
          '这是演示，这里不会真的去做。添加你自己的电脑后，$name 会真的去办：在你的电脑上、用你的工具干活，做完在这里向你汇报。',
        ),
        'at': appNow().millisecondsSinceEpoch,
        if (root.isNotEmpty) 'topic': root,
      };
      w.messages.add(answer);
      _settle(to);
      w.version++;
      _tell('activity', _activity());
      _tell('message', {'id': answer['id'], 'bots': [to], if (root.isNotEmpty) 'topic': root});
      _tell('state', {'stamp': '${w.version}'});
    });
    return {'ok': true, 'message': {...mine, 'pending': false}};
  }

  /// Back to what the bot was doing before it answered: its task's activity, or idle.
  void _settle(String botId) {
    final bot = world.bots[botId]!;
    final busy = world.tickets.values.where((x) => x['botId'] == botId && x['stage'] == 'working' && x['activity'] is Map && x['asking'] != true).firstOrNull;
    bot['status'] = busy == null ? 'idle' : 'running';
    if (busy == null) {
      bot.remove('activity');
    } else {
      bot['activity'] = busy['activity'];
    }
  }

  Map<String, Object?> _answer(String id, Map<String, Object?> body) {
    final w = world;
    final ask = w.asks.where((a) => a['id'] == id).firstOrNull;
    if (ask == null) return {'ok': false, 'reason': t('That question was already answered.', '这个问题已经回答过了。')};
    w.asks.remove(ask);
    final botId = jStr(ask['botId']);
    final bot = w.bots[botId]!;
    bot['asking'] = 0;
    final ticket = w.tickets[jStr(ask['ticketId'])];
    final now = appNow().millisecondsSinceEpoch;
    String said;
    if (ask['approval'] is Map) {
      final allowed = body['outcome'] != 'rejected';
      said = allowed
          ? t('Sent: the three replies are out. Two customers asked about yearly plans; I noted it for Echo.', '发出去了：3 封回复都已发送。有两位客户问到年付，我记下来转给 Echo 了。')
          : t('Not sent. The drafts are kept; tell me what to change.', '没有发。草稿留着，告诉我要改哪里。');
    } else {
      final picked = [for (final a in jList(body['answers']).map(jMap)) ...jStrings(a['selected']), for (final a in jList(body['answers']).map(jMap)) jStr(a['custom'])].where((x) => x.isNotEmpty).join(', ');
      said = t('Launch day: $picked. The plan is updated and the team knows.', '发布日定在$picked。计划已经更新，团队都知道了。');
    }
    if (ticket != null) {
      ticket
        ..['stage'] = 'done'
        ..remove('asking')
        ..remove('askingApproval')
        ..remove('activity')
        ..['updatedAt'] = now
        ..['ended'] = {'at': now, 'outcome': 'done', 'by': 'bot'}
        ..['running'] = false;
      (ticket['reports'] as List).add({'at': now, 'status': 'done', 'text': said});
      ticket['lastReport'] = {'status': 'done', 'preview': _preview(said)};
      for (final n in w.needs.where((n) => jStrings(n['tickets']).contains(ticket['id']))) {
        n['status'] = 'done';
      }
      final counts = jMap(bot['tickets']);
      for (final k in const ['question', 'working']) {
        if (jInt(counts[k]) > 0) {
          counts[k] = jInt(counts[k]) - 1;
          break;
        }
      }
      bot['tickets'] = counts;
    }
    final m = <String, Object?>{
      'id': w.newId('msg'),
      'from': botId,
      'to': 'user',
      'chat': DemoWorld.atlas,
      'kind': 'reply',
      'text': said,
      'at': now,
      'ticket': ?ticket?['id'],
      'status': 'done',
    };
    w.messages.add(m);
    w.version++;
    scheduleMicrotask(() {
      _tell('message', {'id': m['id'], 'bots': [DemoWorld.atlas, botId]});
      _tell('state', {'stamp': '${w.version}'});
    });
    return {'ok': true};
  }

  // ---- the event stream

  void _tell(String event, Object? data) {
    if (!_closed) _changes.add('event: $event\ndata: ${jsonEncode(data)}\n\n');
  }

  @override
  Future<StreamedAnswer> open(String path, {Future<void>? abort, String accept = '*/*', Map<String, String> extra = const {}}) async {
    if (path != 'events') return StreamedAnswer(status: 404, headers: const {}, body: const Stream<List<int>>.empty());
    final out = StreamController<List<int>>();
    final sub = _changes.stream.listen((s) => out.add(utf8.encode(s)));
    out.add(utf8.encode('event: hello\ndata: {"v":1}\n\n'));
    unawaited(abort?.then((_) async {
      await sub.cancel();
      await out.close();
    }));
    out.onCancel = sub.cancel;
    return StreamedAnswer(status: 200, headers: const {'content-type': 'text/event-stream'}, body: out.stream);
  }

  @override
  void close() {
    _closed = true;
    unawaited(_changes.close());
  }
}

/// A link to the demo computer: nothing to connect to, never drops.
class DemoLink implements Link {
  DemoLink(this.api);

  /// The demo in the phone's language ([zh]), its gallery and templates read from the app's assets.
  static Future<DemoLink> open({required bool zh, AssetBundle? bundle}) async {
    final b = bundle ?? rootBundle;
    final catalog = jMap(jsonDecode(await b.loadString('assets/demo/catalog.json')));
    final templates = jList(jsonDecode(await b.loadString('assets/demo/teams.json')));
    return DemoLink(DemoApi(DemoWorld(zh: zh, catalog: catalog, templates: templates)));
  }

  @override
  final DemoApi api;

  final _done = Completer<void>();

  @override
  Hello get hello => Hello(apiVersion: 1, botsVersion: '0.24.0', hostName: api.t('Demo computer', '演示电脑'), via: 'demo');

  @override
  Future<void> get done => _done.future;

  @override
  bool get isClosed => _done.isCompleted;

  @override
  Future<void> close() async {
    api.close();
    if (!_done.isCompleted) _done.complete();
  }
}
