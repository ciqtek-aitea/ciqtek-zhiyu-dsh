// What the phone reads of `state` and `activity` (API.md: State, Bot, TeamView, Activity). Parsing is lenient:
// an unknown or missing field reads as empty, never as an error.

import 'json.dart';
import 'tasks.dart';

String _str(Object? v) => jStr(v);
int _int(Object? v) => jInt(v);
Map<String, Object?> _map(Object? v) => jMap(v);
List<Object?> _list(Object? v) => jList(v);

/// What a Session does right now, while a turn runs.
class Activity {
  const Activity({required this.kind, this.tool = '', this.detail = '', this.startedAt = 0, this.stepAt = 0, this.steps = 0});

  /// `thinking`, `tool` or `writing`.
  final String kind;
  final String tool;
  final String detail;

  /// The turn's start, and the current activity's (Host ms).
  final int startedAt;
  final int stepAt;

  /// Model calls so far in the turn.
  final int steps;

  static Activity? parse(Object? v) {
    final m = _map(v);
    final kind = _str(m['kind']);
    if (kind.isEmpty) return null;
    return Activity(kind: kind, tool: _str(m['tool']), detail: _str(m['detail']), startedAt: jMs(m['startedAt']), stepAt: jMs(m['stepAt']), steps: _int(m['steps']));
  }
}

/// A task whose Session runs now (`taskActivity`): what it does, its bot and title.
class TaskLive {
  const TaskLive({required this.activity, this.botId = '', this.title = ''});

  final Activity activity;
  final String botId;
  final String title;

  /// Every task listed runs, even one whose activity this app cannot read.
  static Map<String, TaskLive> parseAll(Object? v) => {
        for (final e in _map(v).entries)
          e.key: TaskLive(
            activity: Activity.parse(e.value) ?? const Activity(kind: 'thinking'),
            botId: _str(_map(e.value)['botId']),
            title: _str(_map(e.value)['title']),
          ),
      };
}

/// A bot's current topic: when it started, the tasks it opened, its context size.
class BotTopic {
  const BotTopic({this.startedAt = 0, this.tasks = 0, this.context = 0});

  final int startedAt;
  final int tasks;
  final int context;
}

class BotAvatar {
  const BotAvatar({required this.kind, this.url = '', this.text = '', this.color = ''});

  /// `image` or `initials` (old `emoji` rows read as initials).
  final String kind;

  /// For an image: a path from the root, `/__dsh_bots/avatar/<id>?v=…`.
  final String url;

  /// Up to 2 characters that override the derived initials.
  final String text;

  /// `#rrggbb`.
  final String color;

  bool get isImage => kind == 'image' && url.isNotEmpty;

  static BotAvatar parse(Object? v) {
    final m = _map(v);
    return BotAvatar(kind: _str(m['kind']) == 'image' ? 'image' : 'initials', url: _str(m['url']), text: _str(m['text']), color: _str(m['color']));
  }
}

class Bot {
  const Bot({
    required this.id,
    required this.name,
    required this.handle,
    required this.isDispatcher,
    required this.avatar,
    this.bio = '',
    this.team = '',
    this.lead = false,
    this.status = 'idle',
    this.activity,
    this.avatarPending = false,
    this.asking = 0,
    this.initials = '',
    this.sessionId = '',
    this.topic,
  });

  final String id;
  final String name;
  final String handle;
  bool get needsRecruitingStartGuard =>
      RegExp(r'^@?(?:zp|(?:boss|zhilian)(?:-.+)?)$', caseSensitive: false).hasMatch(handle.trim());

  final bool isDispatcher;
  final BotAvatar avatar;
  final String bio;

  /// A team id, or empty.
  final String team;
  final bool lead;

  /// `idle`, `running` or `offline`.
  final String status;
  final Activity? activity;
  final bool avatarPending;

  /// Questions waiting in its home.
  final int asking;

  /// The letters of its initials avatar as the panel draws them (Bots 0.24 sends them; empty before).
  final String initials;

  /// Its home Session, where its own questions wait.
  final String sessionId;
  final BotTopic? topic;

  String get displayName => name.isNotEmpty ? name : '@$handle';

  bool get running => status == 'running' || activity != null;

  Bot withLive(LiveBot live) => _copy(status: live.status, activity: live.activity, avatarPending: live.avatarPending, keepActivity: false);

  Bot asDispatcher() => _copy(isDispatcher: true);

  Bot _copy({bool? isDispatcher, String? status, Activity? activity, bool? avatarPending, bool keepActivity = true}) => Bot(
        id: id,
        name: name,
        handle: handle,
        isDispatcher: isDispatcher ?? this.isDispatcher,
        avatar: avatar,
        bio: bio,
        team: team,
        lead: lead,
        status: status ?? this.status,
        activity: keepActivity ? this.activity : activity,
        avatarPending: avatarPending ?? this.avatarPending,
        asking: asking,
        initials: initials,
        sessionId: sessionId,
        topic: topic,
      );

  static Bot? parse(Object? v) {
    final m = _map(v);
    final id = _str(m['id']);
    if (id.isEmpty) return null;
    final status = _str(m['status']);
    return Bot(
      id: id,
      name: _str(m['name']),
      handle: _str(m['handle']),
      isDispatcher: m['role'] == 'primary',
      avatar: BotAvatar.parse(m['avatar']),
      bio: _str(m['bio']),
      team: _str(m['team']),
      lead: m['lead'] == true,
      status: status.isEmpty ? 'idle' : status,
      activity: Activity.parse(m['activity']),
      avatarPending: m['avatarPending'] == true,
      asking: _int(m['asking']),
      initials: _str(m['initials']),
      sessionId: _str(m['sessionId']),
      topic: m['topic'] is Map
          ? BotTopic(startedAt: jMs(_map(m['topic'])['startedAt']), tasks: _int(_map(m['topic'])['tasks']), context: _int(_map(m['topic'])['context']))
          : null,
    );
  }
}

class TeamView {
  const TeamView({
    required this.id,
    required this.nameEn,
    required this.nameZh,
    this.color = '',
    this.custom = false,
    this.taglineEn = '',
    this.taglineZh = '',
    this.template = '',
    this.members = const [],
    this.lead = '',
  });

  final String id;
  final String nameEn;
  final String nameZh;
  final String color;

  /// One of your own, not hired from a template.
  final bool custom;
  final String taglineEn;
  final String taglineZh;

  /// The template it was hired from.
  final String template;

  /// Bot ids, the lead first.
  final List<String> members;

  /// The lead's id, or empty.
  final String lead;

  String tagline(String lang) {
    final zh = taglineZh.isNotEmpty ? taglineZh : taglineEn;
    final en = taglineEn.isNotEmpty ? taglineEn : taglineZh;
    return lang == 'zh' ? zh : en;
  }

  String name(String lang) {
    final zh = nameZh.isNotEmpty ? nameZh : nameEn;
    final en = nameEn.isNotEmpty ? nameEn : nameZh;
    final n = lang == 'zh' ? zh : en;
    return n.isEmpty ? id : n;
  }

  static TeamView? parse(Object? v) {
    final m = _map(v);
    final id = _str(m['id']);
    if (id.isEmpty) return null;
    final name = _map(m['name']);
    final tagline = _map(m['tagline']);
    return TeamView(
      id: id,
      nameEn: _str(name['en']),
      nameZh: _str(name['zh']),
      color: _str(m['color']),
      custom: m['custom'] == true,
      taglineEn: _str(tagline['en']),
      taglineZh: _str(tagline['zh']),
      template: _str(m['template']),
      members: jStrings(m['members']),
      lead: _str(m['lead']),
    );
  }
}

/// The part of `state` the phone shows.
class BotsState {
  const BotsState({
    required this.bots,
    required this.teams,
    this.version = 0,
    this.botsVersion = '',
    this.primaryId = '',
    this.askList = const [],
    this.attentionRows = const [],
    this.taskLive = const {},
    this.botMessages = 'line',
    this.at = 0,
    this.raw = const {},
    this.apps = const [],
    this.routerActive = false,
  });

  final List<Bot> bots;

  /// Each bot as `state` sent it, by id: what its profile reads (manage.dart's `BotProfile`).
  final Map<String, Map<String, Object?>> raw;

  /// The team's apps as `state` sent them, keys masked (manage.dart's `TeamApp`).
  final List<Map<String, Object?>> apps;

  /// Router mode in effect: the dispatcher has a teammate.
  final bool routerActive;
  final List<TeamView> teams;

  /// The store's revision.
  final int version;
  final String botsVersion;
  final String primaryId;

  /// Questions and approvals waiting, oldest first (`state.asks`).
  final List<Ask> askList;

  /// Tasks that need a person, newest change first (`state.attention`).
  final List<TicketRow> attentionRows;

  /// Open tasks whose Session runs now (`state.taskActivity`).
  final Map<String, TaskLive> taskLive;

  /// How much of what bots say to each other a chat shows: `line`, `short` or `full`.
  final String botMessages;

  /// The Host's clock when it answered (ms).
  final int at;

  int get asks => askList.length;
  int get attention => attentionRows.length;
  int get tasksRunning => taskLive.length;

  /// What the 待处理 tab counts: tasks that need the person, and questions not already counted with their task.
  int get waiting {
    final tasks = {for (final r in attentionRows) r.id};
    return attentionRows.length + askList.where((a) => a.ticketId.isEmpty || !tasks.contains(a.ticketId)).length;
  }

  /// Whether anything runs now, so the live part is worth polling.
  bool get busy => tasksRunning > 0 || bots.any((b) => b.running || b.avatarPending);

  Bot? bot(String id) {
    for (final b in bots) {
      if (b.id == id) return b;
    }
    return null;
  }

  /// The questions waiting in one conversation (a bot's home or a task's), oldest first.
  List<Ask> asksIn(String sessionId) => sessionId.isEmpty ? const [] : askList.where((a) => a.sessionId == sessionId).toList();

  static BotsState parse(Object? v) {
    final m = _map(v);
    final primary = _str(m['primaryId']);
    final bots = [
      for (final b in _list(m['bots']).map(Bot.parse).whereType<Bot>()) primary.isNotEmpty && b.id == primary && !b.isDispatcher ? b.asDispatcher() : b,
    ];
    final level = _str(_map(m['display'])['botMessages']);
    return BotsState(
      bots: bots,
      teams: _list(m['teams']).map(TeamView.parse).whereType<TeamView>().toList(),
      version: _int(m['version']),
      botsVersion: _str(m['botsVersion']),
      primaryId: primary,
      askList: [for (final a in _list(m['asks'])) ?Ask.parse(a)],
      attentionRows: [for (final r in _list(m['attention'])) ?TicketRow.parse(r)],
      taskLive: TaskLive.parseAll(m['taskActivity']),
      botMessages: level == 'short' || level == 'full' ? level : 'line',
      at: jMs(m['at']),
      raw: {for (final b in _list(m['bots'])) if (b is Map && _str(b['id']).isNotEmpty) _str(b['id']): b.cast<String, Object?>()},
      apps: [for (final a in _list(m['apps'])) if (a is Map) a.cast<String, Object?>()],
      routerActive: m['routerActive'] == true,
    );
  }

  /// [live] applied over the bots it names.
  BotsState withLive(LiveSnapshot? live) {
    if (live == null) return this;
    return BotsState(
      bots: [for (final b in bots) live.bots[b.id] == null ? b : b.withLive(live.bots[b.id]!)],
      teams: teams,
      version: version,
      botsVersion: botsVersion,
      primaryId: primaryId,
      askList: askList,
      attentionRows: attentionRows,
      taskLive: live.tasks,
      botMessages: botMessages,
      at: live.at > at ? live.at : at,
      raw: raw,
      apps: apps,
      routerActive: routerActive,
    );
  }
}

class LiveBot {
  const LiveBot({required this.status, this.activity, this.avatarPending = false});

  final String status;
  final Activity? activity;
  final bool avatarPending;

  bool get running => status == 'running' || activity != null;
}

/// `GET activity`: the live part of `state`, cheap to poll.
class LiveSnapshot {
  const LiveSnapshot({required this.bots, required this.tasks, this.at = 0, this.answering});

  final Map<String, LiveBot> bots;

  /// The panel threads each bot is answering in now, by root id (Bots 0.24); null from an older Bots, which does not
  /// say.
  final Map<String, List<String>>? answering;

  /// Open tasks whose Session runs now, by id.
  final Map<String, TaskLive> tasks;

  /// The Host's clock when it answered (ms).
  final int at;

  bool get busy => tasks.isNotEmpty || bots.values.any((b) => b.running || b.avatarPending);

  static LiveSnapshot? parse(Object? v) {
    final m = _map(v);
    if (m['bots'] is! Map) return null;
    final bots = <String, LiveBot>{};
    _map(m['bots']).forEach((id, x) {
      final b = _map(x);
      final status = _str(b['status']);
      bots[id] = LiveBot(status: status.isEmpty ? 'idle' : status, activity: Activity.parse(b['activity']), avatarPending: b['avatarPending'] == true);
    });
    return LiveSnapshot(
      bots: bots,
      tasks: TaskLive.parseAll(m['taskActivity']),
      at: jMs(m['at']),
      answering: m['answering'] is Map ? {for (final e in _map(m['answering']).entries) e.key: jStrings(e.value)} : null,
    );
  }

  /// The threads that started or stopped being answered between [before] and this, as (bot, root).
  List<(String, String)> answeringChangesFrom(LiveSnapshot? before) {
    final now = answering;
    if (now == null) return const [];
    final was = before?.answering ?? const <String, List<String>>{};
    final out = <(String, String)>[];
    for (final bot in {...now.keys, ...was.keys}) {
      final a = {...?was[bot]};
      final b = {...?now[bot]};
      for (final root in a.difference(b).union(b.difference(a))) {
        out.add((bot, root));
      }
    }
    return out;
  }

  /// Whether going from [before] to this ends something the full state shows (as the panel checks): a bot started or
  /// stopped, a task stopped running, an avatar finished drawing.
  bool endsSomethingOf(LiveSnapshot before) {
    for (final e in bots.entries) {
      final was = before.bots[e.key];
      if (was == null) continue;
      if ((was.status == 'running') != (e.value.status == 'running')) return true;
      if (was.avatarPending && !e.value.avatarPending) return true;
    }
    return before.tasks.keys.any((id) => !tasks.containsKey(id));
  }
}

/// `GET mobile/hello`.
class Hello {
  const Hello({required this.apiVersion, required this.botsVersion, required this.hostName, required this.via});

  final int apiVersion;
  final String botsVersion;
  final String hostName;

  /// `local` or `tailscale`.
  final String via;

  static Hello? parse(Object? v) {
    final m = _map(v);
    if (m['ok'] != true) return null;
    return Hello(apiVersion: _int(m['apiVersion']), botsVersion: _str(m['botsVersion']), hostName: _str(_map(m['host'])['name']), via: _str(m['via']));
  }
}
