// What the phone reads for managing the team (API.md: Bots, Teams, Skills, Abilities, Apps, Models, Memory, Usage,
// Schedules, Settings, Chat channels). Parsing is lenient, as in models.dart: a missing field reads as empty.

import 'clock.dart';
import 'json.dart';

/// The mask every stored secret reads as; saving it back keeps the stored value.
const String kSecretMask = '••••••••';

/// `{en, zh}` words, read in the person's language (the other one when that is empty).
class Words {
  const Words(this.en, this.zh);

  final String en;
  final String zh;

  String of(String lang) {
    final a = lang == 'zh' ? zh : en;
    return a.isNotEmpty ? a : (lang == 'zh' ? en : zh);
  }

  static Words parse(Object? v) {
    if (v is String) return Words(v, v);
    final m = jMap(v);
    return Words(jStr(m['en']), jStr(m['zh']));
  }
}

class ModelRef {
  const ModelRef({required this.provider, required this.model, this.effort = ''});

  final String provider;
  final String model;
  final String effort;

  static ModelRef? parse(Object? v) {
    final m = jMap(v);
    final model = jStr(m['model']);
    if (model.isEmpty) return null;
    return ModelRef(provider: jStr(m['provider']), model: model, effort: jStr(m['reasoningEffort']));
  }

  Map<String, Object?> toJson() => {'provider': provider, 'model': model, if (effort.isNotEmpty) 'reasoningEffort': effort};

  bool same(String p, String m) => provider == p && model == m;
}

/// One of a bot's skills; [raw] goes back as it came when the list is saved.
class SkillRow {
  const SkillRow({required this.raw});

  final Map<String, Object?> raw;

  String get id => jStr(raw['id']);
  String get name => jStr(raw['name']);
  String get description => jStr(raw['description']);
  String get content => jStr(raw['content']);

  /// `own`, `dsh` or `import`.
  String get source => jStr(raw['source']);
  bool get enabled => raw['enabled'] != false;
  String get origin => jStr(raw['origin']);
  bool get linked => raw['linked'] == true;
  String get dir => jStr(raw['dir']);

  SkillRow withEnabled(bool on) => SkillRow(raw: {...raw, 'enabled': on});
}

/// A chat app's connection for one bot (`state.bots[].channels[appId]`).
class ChannelView {
  const ChannelView({
    required this.kind,
    required this.state,
    this.detail = '',
    this.hint = '',
    this.accountName = '',
    this.paired = const [],
    this.code = '',
    this.codeExpiresAt = 0,
    this.link = '',
    this.invite = '',
    this.scheduleReplies = true,
    this.ignored = 0,
  });

  final String kind;

  /// `connecting`, `connected`, `error`, `off` or `missing`.
  final String state;
  final String detail;
  final String hint;
  final String accountName;
  final List<({String id, String name, int at})> paired;
  final String code;
  final int codeExpiresAt;
  final String link;
  final String invite;
  final bool scheduleReplies;
  final int ignored;

  static ChannelView parse(Object? v) {
    final m = jMap(v);
    final account = jMap(m['account']);
    final code = jMap(m['code']);
    return ChannelView(
      kind: jStr(m['kind']),
      state: jStr(m['state']),
      detail: jStr(m['detail']),
      hint: jStr(m['hint']),
      accountName: jStr(account['username']).isNotEmpty ? '@${jStr(account['username'])}' : jStr(account['name']),
      paired: [
        for (final p in jList(m['paired']))
          if (jStr(jMap(p)['id']).isNotEmpty) (id: jStr(jMap(p)['id']), name: jStr(jMap(p)['name']), at: jMs(jMap(p)['at'])),
      ],
      code: jStr(code['code']),
      codeExpiresAt: jMs(code['expiresAt']),
      link: jStr(m['link']),
      invite: jStr(m['invite']),
      scheduleReplies: m['scheduleReplies'] != false,
      ignored: jInt(jMap(m['ignored'])['count']),
    );
  }
}

/// Everything about a bot its profile shows, from `state.bots[]`.
class BotProfile {
  const BotProfile({required this.raw});

  final Map<String, Object?> raw;

  String get id => jStr(raw['id']);
  String get name => jStr(raw['name']);
  String get handle => jStr(raw['handle']);
  String get bio => jStr(raw['bio']);
  String get persona => jStr(raw['persona']);
  bool get isDispatcher => raw['role'] == 'primary';
  String get team => jStr(raw['team']);
  bool get lead => raw['lead'] == true;
  bool get autoApprove => raw['autoApprove'] == true;
  ModelRef? get model => ModelRef.parse(raw['model']);
  List<SkillRow> get skills => [for (final s in jList(raw['skills'])) if (s is Map) SkillRow(raw: s.cast<String, Object?>())];
  List<String> get deny => jStrings(jMap(raw['tools'])['deny']);
  List<String> get routerAllow => jStrings(jMap(raw['tools'])['routerAllow']);
  List<String> get connections => [for (final c in jList(raw['connections'])) if (jStr(jMap(c)['app']).isNotEmpty) jStr(jMap(c)['app'])];
  Map<String, String> get appIssues => {for (final e in jMap(raw['appIssues']).entries) if (jStr(e.value).isNotEmpty) e.key: jStr(e.value)};
  Map<String, ChannelView> get channels => {for (final e in jMap(raw['channels']).entries) e.key: ChannelView.parse(e.value)};
  int get memoryNotes => jInt(raw['memoryNotes']);
  int get usageToday => jInt(raw['usageToday']);
}

/// One of the team's apps (`state.apps[]`), keys masked.
class TeamApp {
  const TeamApp({required this.raw});

  final Map<String, Object?> raw;

  String get id => jStr(raw['id']);
  String get template => jStr(raw['template']);
  String get name => jStr(raw['name']);
  String get serverName => jStr(raw['serverName']);
  Map<String, String> get values => {for (final e in jMap(raw['values']).entries) e.key: jStr(e.value)};
  Map<String, Object?> get config => jMap(raw['config']);

  /// Why it cannot start; empty when it can.
  String get issue => jStr(raw['issue']);
  List<String> get usedBy => jStrings(raw['usedBy']);
  bool get custom => template == 'mcp-stdio' || template == 'mcp-http';
}

class AppField {
  const AppField({required this.key, required this.label, required this.kind, this.required = false, this.placeholder = '', this.defaultValue = '', this.multi = false, this.help = const Words('', '')});

  final String key;
  final Words label;

  /// `secret`, `text` or `path`.
  final String kind;
  final bool required;
  final String placeholder;
  final String defaultValue;
  final bool multi;
  final Words help;

  static AppField? parse(Object? v) {
    final m = jMap(v);
    final key = jStr(m['key']);
    if (key.isEmpty) return null;
    return AppField(
      key: key,
      label: Words.parse(m['label']),
      kind: jStr(m['kind']).isEmpty ? 'text' : jStr(m['kind']),
      required: m['required'] == true,
      placeholder: jStr(m['placeholder']),
      defaultValue: jStr(m['default']),
      multi: m['multi'] == true,
      help: Words.parse(m['help']),
    );
  }
}

/// A catalog app (`catalog.templates[]`).
class AppEntry {
  const AppEntry({
    required this.id,
    required this.name,
    required this.description,
    this.category = '',
    this.icon = '',
    this.color = '',
    this.transport = '',
    this.homepage = '',
    this.keyUrl = '',
    this.featured = false,
    this.custom = false,
    this.fields = const [],
    this.channel = '',
  });

  final String id;
  final Words name;
  final Words description;
  final String category;
  final String icon;
  final String color;
  final String transport;
  final String homepage;
  final String keyUrl;
  final bool featured;
  final bool custom;
  final List<AppField> fields;

  /// For a chat app: `telegram`, `discord`, `feishu`, `slack` or `github`.
  final String channel;

  bool get isChannel => channel.isNotEmpty;

  static AppEntry? parse(Object? v) {
    final m = jMap(v);
    final id = jStr(m['id']);
    if (id.isEmpty) return null;
    return AppEntry(
      id: id,
      name: Words.parse(m['name']),
      description: Words.parse(m['description']),
      category: jStr(m['category']),
      icon: jStr(m['icon']),
      color: jStr(m['color']),
      transport: jStr(m['transport']),
      homepage: jStr(m['homepage']),
      keyUrl: jStr(m['keyUrl']),
      featured: m['featured'] == true,
      custom: m['custom'] == true,
      fields: [for (final f in jList(m['fields'])) ?AppField.parse(f)],
      channel: m['kind'] == 'channel' ? jStr(m['channel']) : '',
    );
  }
}

class Ability {
  const Ability({required this.id, required this.name, required this.description, this.tools = const [], this.available = const [], this.risky = false});

  final String id;
  final Words name;
  final Words description;
  final List<String> tools;

  /// The tools this Harness has: the ability is off when every one of them is denied.
  final List<String> available;
  final bool risky;

  static Ability? parse(Object? v) {
    final m = jMap(v);
    final id = jStr(m['id']);
    if (id.isEmpty) return null;
    return Ability(id: id, name: Words.parse(m['name']), description: Words.parse(m['description']), tools: jStrings(m['tools']), available: jStrings(m['available']), risky: m['risky'] == true);
  }

  bool onFor(List<String> deny) => available.isEmpty || !available.every(deny.contains);
}

class ModelRow {
  const ModelRow({required this.provider, required this.model, this.label = '', this.group = '', this.name = '', this.efforts = const [], this.defaultEffort = '', this.context = 0});

  final String provider;
  final String model;
  final String label;

  /// The provider's display name.
  final String group;
  final String name;
  final List<({String id, String name})> efforts;
  final String defaultEffort;
  final int context;

  String get shown => label.isNotEmpty ? label : (name.isNotEmpty ? name : model);

  static ModelRow? parse(Object? v) {
    final m = jMap(v);
    final model = jStr(m['model']);
    if (model.isEmpty) return null;
    return ModelRow(
      provider: jStr(m['provider']),
      model: model,
      label: jStr(m['label']),
      group: jStr(m['group']),
      name: jStr(m['name']),
      efforts: [
        for (final e in jList(m['efforts']))
          if (jStr(jMap(e)['id']).isNotEmpty) (id: jStr(jMap(e)['id']), name: jStr(jMap(e)['name']).isNotEmpty ? jStr(jMap(e)['name']) : jStr(jMap(e)['id'])),
      ],
      defaultEffort: jStr(m['defaultEffort']),
      context: jInt(m['context']),
    );
  }
}

/// `GET catalog`: what can be added, picked and switched.
class Catalog {
  const Catalog({
    this.templates = const [],
    this.categories = const [],
    this.abilities = const [],
    this.models = const [],
    this.defaultModel,
    this.skills = const [],
    this.imageGen = false,
    this.zone = '',
    this.routerDeny = const [],
    this.teamDeny = const [],
  });

  final List<AppEntry> templates;
  final List<({String id, Words name})> categories;
  final List<Ability> abilities;
  final List<ModelRow> models;
  final ModelRef? defaultModel;

  /// Installed Harness skills.
  final List<({String name, String description})> skills;
  final bool imageGen;

  /// The computer's IANA time zone.
  final String zone;
  final List<String> routerDeny;

  /// Denied to the dispatcher while the team has more than one bot (sub-agents).
  final List<String> teamDeny;

  AppEntry? template(String id) {
    for (final t in templates) {
      if (t.id == id) return t;
    }
    return null;
  }

  ModelRow? modelRow(ModelRef? r) {
    if (r == null) return null;
    for (final m in models) {
      if (m.same(r)) return m;
    }
    return null;
  }

  static Catalog parse(Object? v) {
    final m = jMap(v);
    return Catalog(
      templates: [for (final t in jList(m['templates'])) ?AppEntry.parse(t)],
      categories: [
        for (final c in jList(m['categories']))
          if (jStr(jMap(c)['id']).isNotEmpty) (id: jStr(jMap(c)['id']), name: Words(jStr(jMap(c)['en']), jStr(jMap(c)['zh']))),
      ],
      abilities: [for (final a in jList(m['abilities'])) ?Ability.parse(a)],
      models: [for (final x in jList(m['models'])) ?ModelRow.parse(x)],
      defaultModel: ModelRef.parse(m['defaultModel']),
      skills: [
        for (final s in jList(m['skills']))
          if (jStr(jMap(s)['name']).isNotEmpty) (name: jStr(jMap(s)['name']), description: jStr(jMap(s)['description'])),
      ],
      imageGen: m['imageGen'] == true,
      zone: jStr(m['zone']),
      routerDeny: jStrings(m['routerDeny']),
      teamDeny: jStrings(m['teamDeny']),
    );
  }
}

extension on ModelRow {
  bool same(ModelRef r) => provider == r.provider && model == r.model;
}

/// A team in the hiring gallery (`GET teams`).
class TeamTemplate {
  const TeamTemplate({required this.id, required this.name, required this.tagline, required this.description, this.color = '', this.lead = '', this.bots = const [], this.desk = const []});

  final String id;
  final Words name;
  final Words tagline;
  final Words description;
  final String color;
  final String lead;
  final List<({String key, String handle, Words name, Words bio, String color, int skills, int apps, List<Words> tasks})> bots;
  final List<Words> desk;

  static TeamTemplate? parse(Object? v) {
    final m = jMap(v);
    final id = jStr(m['id']);
    if (id.isEmpty) return null;
    return TeamTemplate(
      id: id,
      name: Words.parse(m['name']),
      tagline: Words.parse(m['tagline']),
      description: Words.parse(m['description']),
      color: jStr(m['color']),
      lead: jStr(m['lead']),
      bots: [
        for (final b in jList(m['bots']).map(jMap))
          (
            key: jStr(b['key']),
            handle: jStr(b['handle']),
            name: Words.parse(b['name']),
            bio: Words.parse(b['bio']),
            color: jStr(b['color']),
            skills: jList(b['skills']).length,
            apps: jList(b['apps']).length,
            tasks: [for (final t in jList(b['tasks'])) Words.parse(jMap(t)['title'])],
          ),
      ],
      desk: [for (final t in jList(m['desk'])) Words.parse(jMap(t)['title'])],
    );
  }
}

/// A scheduled task: a Harness schedule entry targeting a bot's home.
class Schedule {
  const Schedule({required this.raw, required this.botId});

  final Map<String, Object?> raw;
  final String botId;

  String get id => jStr(raw['id']);
  String get title => jStr(raw['title']);
  String get prompt => jStr(raw['prompt']);

  /// `active`, `paused` or `ended`.
  String get status => jStr(raw['status']);
  bool get active => status == 'active';
  bool get ended => status == 'ended';
  bool get running => raw['executionActive'] == true;
  int get next => jMs(raw['scheduledAt']);
  int get last => jMs(jMap(raw['lastDelivery'])['deliveredAt']);
  Map<String, Object?> get timing => jMap(raw['timing']);

  /// The Host's own words for the timing, when the app cannot word it.
  String get describe => jStr(raw['describe']);
}

/// `HH:mm` of a time as the Host keeps it (`HH:mm:ss`, or `H:mm`); empty for none.
String hhmmOf(Object? t) {
  final m = RegExp(r'^(\d{1,2}):(\d{2})').firstMatch(jStr(t).trim());
  return m == null ? '' : '${m[1]!.padLeft(2, '0')}:${m[2]}';
}

/// What the schedule form edits: one of five ways to time a task.
class TimingForm {
  TimingForm({
    this.mode = 'daily',
    DateTime? at,
    this.everyN = 1,
    this.everyMinutes = false,
    this.time = '09:00',
    List<int>? weekdays,
    this.cron = '0 9 * * 1-5',
    this.zone = '',
  })  : at = at ?? appNow().add(const Duration(hours: 1)),
        weekdays = weekdays ?? [1, 2, 3, 4, 5];

  /// `at`, `every`, `daily`, `weekly` or `cron`.
  String mode;
  DateTime at;
  int everyN;
  bool everyMinutes;

  /// `HH:mm`.
  String time;
  List<int> weekdays;
  String cron;
  String zone;

  static String _hhmm(Object? t) => hhmmOf(t);

  /// The form for [timing] (or a fresh one), as the panel's `formFromTiming`.
  static TimingForm from(Map<String, Object?> timing, String zone) {
    final f = TimingForm(zone: zone);
    final kind = jStr(timing['kind']);
    final daily = jMap(timing['daily']);
    final weekly = jMap(timing['weekly']);
    final cron = jMap(timing['cron']);
    switch (kind) {
      case 'daily' when daily.isNotEmpty:
        f
          ..mode = 'daily'
          ..time = _hhmm(daily['time']).isEmpty ? f.time : _hhmm(daily['time'])
          ..zone = jStr(daily['time_zone']).isEmpty ? zone : jStr(daily['time_zone']);
      case 'weekly' when weekly.isNotEmpty:
        f
          ..mode = 'weekly'
          ..time = _hhmm(weekly['time']).isEmpty ? f.time : _hhmm(weekly['time'])
          ..weekdays = [for (final d in jList(weekly['weekdays'])) if (d is num) d.toInt()]
          ..zone = jStr(weekly['time_zone']).isEmpty ? zone : jStr(weekly['time_zone']);
      case 'every':
        final s = jInt(timing['every_seconds']) > 0 ? jInt(timing['every_seconds']) : 3600;
        f.mode = 'every';
        if (s % 3600 == 0) {
          f.everyN = s ~/ 3600;
        } else {
          f
            ..everyN = (s / 60).round().clamp(1, 1 << 30)
            ..everyMinutes = true;
        }
      case 'cron' when cron.isNotEmpty:
        f
          ..mode = 'cron'
          ..cron = jStr(cron['expression']).isEmpty ? f.cron : jStr(cron['expression'])
          ..zone = jStr(cron['time_zone']).isEmpty ? zone : jStr(cron['time_zone']);
      case 'at':
        final ms = jMs(timing['at']);
        f.mode = 'at';
        if (ms > 0) f.at = DateTime.fromMillisecondsSinceEpoch(ms);
    }
    return f;
  }

  /// The API timing, or the name of what is missing (`errAt`, `errEvery`, `errTime`, `errWeekdays`, `errCron`), as the
  /// panel's `buildTiming`.
  (Map<String, Object?>?, String) build() {
    final tz = zone.trim();
    final ok = RegExp(r'^\d{1,2}:\d{2}$').hasMatch(time);
    final t = ok ? '${time.padLeft(5, '0')}:00' : null;
    switch (mode) {
      case 'at':
        return ({'kind': 'at', 'at': at.toUtc().toIso8601String()}, '');
      case 'every':
        final seconds = everyN * (everyMinutes ? 60 : 3600);
        if (everyN <= 0 || seconds < 60) return (null, 'errEvery');
        return ({'kind': 'every', 'every_seconds': seconds}, '');
      case 'daily':
        if (t == null) return (null, 'errTime');
        return ({'kind': 'daily', 'daily': {'time': t, 'time_zone': tz}}, '');
      case 'weekly':
        if (t == null) return (null, 'errTime');
        final days = {...weekdays.where((d) => d >= 1 && d <= 7)}.toList()..sort();
        if (days.isEmpty) return (null, 'errWeekdays');
        return ({'kind': 'weekly', 'weekly': {'time': t, 'time_zone': tz, 'weekdays': days}}, '');
      case 'cron':
        final expression = cron.trim().replaceAll(RegExp(r'\s+'), ' ');
        if (expression.split(' ').length != 5) return (null, 'errCron');
        return ({'kind': 'cron', 'cron': {'expression': expression, 'time_zone': tz}}, '');
    }
    return (null, 'errTime');
  }
}

class Note {
  const Note({required this.id, required this.text, this.kind = 'fact', this.pinned = false, this.until = '', this.source = '', this.at = 0, this.updated = 0});

  final String id;
  final String text;

  /// `fact`, `preference`, `person`, `project`, `procedure` or `lesson`.
  final String kind;
  final bool pinned;

  /// Its last day, `YYYY-MM-DD`; empty when it has none.
  final String until;

  /// `auto`, `tool`, `user` or `dream`.
  final String source;
  final int at;
  final int updated;

  static Note? parse(Object? v) {
    final m = jMap(v);
    final id = jStr(m['id']);
    if (id.isEmpty) return null;
    return Note(
      id: id,
      text: jStr(m['text']),
      kind: jStr(m['kind']).isEmpty ? 'fact' : jStr(m['kind']),
      pinned: m['pinned'] == true,
      until: jStr(m['until']),
      source: jStr(m['source']),
      at: jMs(m['at']),
      updated: jMs(m['updated']),
    );
  }
}

const kNoteKinds = ['fact', 'preference', 'person', 'project', 'procedure', 'lesson'];

/// `GET memory?bot=<scope>`: a bot's, the team's or a project's.
class MemoryView {
  const MemoryView({
    required this.scope,
    this.notes = const [],
    this.journal = const [],
    this.digests = const [],
    this.projects = const [],
    this.project,
    this.dreamAt = 0,
    this.dreamOn = true,
    this.dreamTime = '',
    this.today = '',
    this.model = '',
  });

  final String scope;
  final List<Note> notes;
  final List<({String id, int at, String title, String summary})> journal;
  final List<({String date, String text})> digests;

  /// The team's view lists the projects with notes.
  final List<({String id, String key, String name, int count})> projects;

  /// A project's view names it.
  final ({String id, String key, String name})? project;
  final int dreamAt;
  final bool dreamOn;
  final String dreamTime;

  /// The computer's date, `YYYY-MM-DD`.
  final String today;
  final String model;

  static MemoryView parse(Object? v) {
    final m = jMap(v);
    final settings = jMap(m['settings']);
    final project = jMap(m['project']);
    final model = jMap(m['model']);
    return MemoryView(
      scope: jStr(m['scope']),
      notes: [for (final n in jList(m['notes'])) ?Note.parse(n)],
      journal: [
        for (final j in jList(m['journal']).map(jMap))
          (id: jStr(j['id']), at: jMs(j['at']), title: jStr(j['title']), summary: jStr(j['summary'])),
      ],
      digests: [for (final d in jList(m['digests']).map(jMap)) if (jStr(d['text']).isNotEmpty) (date: jStr(d['date']), text: jStr(d['text']))],
      projects: [
        for (final p in jList(m['projects']).map(jMap))
          if (jStr(p['id']).isNotEmpty) (id: jStr(p['id']), key: jStr(p['key']), name: jStr(p['name']), count: jInt(p['count'])),
      ],
      project: project.isEmpty ? null : (id: jStr(project['id']), key: jStr(project['key']), name: jStr(project['name'])),
      dreamAt: jMs(jMap(m['dream'])['lastAt']),
      dreamOn: settings['dream'] != false,
      dreamTime: jStr(settings['dreamTime']),
      today: jStr(m['today']),
      model: m['model'] is String ? jStr(m['model']) : jStr(model['model']),
    );
  }
}

/// Tokens and costs of a part of the usage (`Totals`).
class Totals {
  const Totals({this.tokens = 0, this.input = 0, this.output = 0, this.cacheRead = 0, this.calls = 0, this.tasks = 0, this.cost = const {}, this.unpriced = 0, this.cacheRate = 0});

  final int tokens;
  final int input;
  final int output;
  final int cacheRead;
  final int calls;
  final int tasks;
  final Map<String, double> cost;
  final int unpriced;

  /// The share of input read from cache, 0–1.
  final double cacheRate;

  static Map<String, double> costOf(Object? v) => {
        for (final e in jMap(v).entries)
          if (e.value is num && (e.value as num) > 0) e.key: (e.value as num).toDouble(),
      };

  static Totals parse(Object? v) {
    final m = jMap(v);
    final rate = m['cacheRate'];
    return Totals(
      tokens: jInt(m['tokens']),
      input: jInt(m['input']),
      output: jInt(m['output']),
      cacheRead: jInt(m['cacheRead']),
      calls: jInt(m['calls']),
      tasks: jInt(m['tasks']),
      cost: costOf(m['cost']),
      unpriced: jInt(m['unpriced']),
      cacheRate: rate is num ? (rate > 1 ? rate / 100 : rate.toDouble()) : 0,
    );
  }
}

/// `GET usage`.
class UsageReport {
  const UsageReport({
    required this.totals,
    required this.prev,
    this.bucket = 0,
    this.series = const [],
    this.bots = const [],
    this.models = const [],
    this.kinds = const [],
    this.schedules = const [],
    this.tickets = const [],
    this.runs = const [],
  });

  final Totals totals;
  final Totals prev;

  /// How long one bar of [series] is (ms).
  final int bucket;
  final List<({int t, int tokens, Map<String, int> byBot})> series;
  final List<({String bot, Totals totals})> bots;
  final List<({String model, String provider, bool priced, Totals totals})> models;
  final List<({String kind, Totals totals})> kinds;
  final List<({String id, String title, String bot, int runs, int tokens, Map<String, double> cost})> schedules;

  /// The window's calls by task, most tokens first.
  final List<({String id, String bot, String title, int runs, Totals totals})> tickets;

  /// Runs, running first then newest.
  final List<({String id, String bot, String trigger, String title, int start, int end, String status, int tokens, Map<String, double> cost, String ticket})> runs;

  static UsageReport parse(Object? v) {
    final m = jMap(v);
    return UsageReport(
      totals: Totals.parse(m['totals']),
      prev: Totals.parse(m['prev']),
      bucket: jInt(jMap(m['range'])['bucket']),
      series: [
        for (final s in jList(m['series']).map(jMap))
          (t: jMs(s['t']), tokens: jInt(s['tokens']), byBot: {for (final e in jMap(s['byBot']).entries) e.key: jInt(e.value)}),
      ],
      bots: [for (final b in jList(m['bots']).map(jMap)) (bot: jStr(b['bot']), totals: Totals.parse(b))],
      models: [for (final x in jList(m['models']).map(jMap)) (model: jStr(x['model']), provider: jStr(x['provider']), priced: x['priced'] != false, totals: Totals.parse(x))],
      kinds: [for (final k in jList(m['kinds']).map(jMap)) (kind: jStr(k['kind']), totals: Totals.parse(k))],
      schedules: [
        for (final s in jList(m['schedules']).map(jMap))
          (id: jStr(s['id']), title: jStr(s['title']), bot: jStr(s['bot']), runs: jInt(s['runs']), tokens: jInt(s['tokens']), cost: Totals.costOf(s['cost'])),
      ],
      tickets: [
        for (final t in jList(m['tickets']).map(jMap))
          (id: jStr(t['id']), bot: jStr(t['bot']), title: jStr(t['title']), runs: jInt(t['runs']), totals: Totals.parse(t)),
      ],
      runs: [
        for (final r in jList(m['tasks']).map(jMap))
          (
            id: jStr(r['id']),
            bot: jStr(r['bot']),
            trigger: jStr(r['trigger']),
            title: jStr(r['title']),
            start: jMs(r['start']),
            end: jMs(r['end']),
            status: jStr(r['status']),
            tokens: jInt(r['tokens']),
            cost: Totals.costOf(r['cost']),
            ticket: jStr(r['ticket']),
          ),
      ],
    );
  }
}

/// `GET settings`: the parts the phone changes.
class BotsSettings {
  const BotsSettings({
    this.idleHours = 0,
    this.maxContextK = 0,
    this.memoryAuto = true,
    this.memoryModel,
    this.dream = true,
    this.dreamTime = '03:00',
    this.botMessages = 'line',
    this.maxWorking = 4,
    this.stallMinutes = 20,
    this.archiveHours = 24,
  });

  final num idleHours;
  final num maxContextK;
  final bool memoryAuto;

  /// Null: each bot's own model.
  final ModelRef? memoryModel;
  final bool dream;
  final String dreamTime;
  final String botMessages;
  final int maxWorking;
  final int stallMinutes;
  final int archiveHours;

  static BotsSettings parse(Object? v) {
    final s = jMap(jMap(v)['settings']);
    final topics = jMap(s['topics']);
    final memory = jMap(s['memory']);
    final tickets = jMap(s['tickets']);
    final level = jStr(jMap(s['display'])['botMessages']);
    num n(Object? x, num or) => x is num ? x : or;
    return BotsSettings(
      idleHours: n(topics['idleHours'], 0),
      maxContextK: n(topics['maxContextK'], 0),
      memoryAuto: memory['auto'] != false,
      memoryModel: ModelRef.parse(memory['model']),
      dream: memory['dream'] != false,
      dreamTime: jStr(memory['dreamTime']).isEmpty ? '03:00' : jStr(memory['dreamTime']),
      botMessages: level == 'short' || level == 'full' ? level : 'line',
      maxWorking: n(tickets['maxWorking'], 4).toInt(),
      stallMinutes: n(tickets['stallMinutes'], 20).toInt(),
      archiveHours: n(tickets['archiveHours'], 24).toInt(),
    );
  }
}

/// `GET models/sources`: endpoints of your own and logins of other agents on the computer.
class ModelSources {
  const ModelSources({this.custom = const [], this.logins = const [], this.apis = const [], this.writable = true});

  final List<({String route, String name, String api, String baseUrl, List<String> models, bool keyConfigured})> custom;
  final List<({String id, String name, String product, bool found, bool supported, bool connected, String account, String reason})> logins;
  final List<String> apis;
  final bool writable;

  static ModelSources parse(Object? v) {
    final m = jMap(v);
    return ModelSources(
      custom: [
        for (final e in jList(m['custom']).map(jMap))
          (
            route: jStr(e['route']),
            name: jStr(e['name']),
            api: jStr(e['api']),
            baseUrl: jStr(e['baseURL']),
            models: [for (final x in jList(e['models'])) if (jStr(jMap(x)['id']).isNotEmpty) jStr(jMap(x)['id']) else if (x is String) x],
            keyConfigured: e['keyConfigured'] == true,
          ),
      ],
      logins: [
        for (final e in jList(m['logins']).map(jMap))
          (
            id: jStr(e['id']),
            name: jStr(e['name']),
            product: jStr(e['product']),
            found: e['found'] == true,
            supported: e['supported'] == true,
            connected: e['connected'] == true,
            account: jStr(e['account']),
            reason: jStr(e['reason']),
          ),
      ],
      apis: jStrings(m['apis']),
      writable: m['writable'] != false,
    );
  }
}

/// One ability's switch on a bot's profile, worked out as the panel does (client.js: `abilityOn`, `toggleAbility`,
/// `toggleRouterAbility`). A dispatcher in router mode goes without [Catalog.routerDeny] unless allowed back
/// (`routerAllow`); in a team it never has [Catalog.teamDeny] (sub-agents).
class AbilitySwitch {
  AbilitySwitch._(this.ability, this.on, this.teamOff, this.gated, this.blocked);

  final Ability ability;
  final bool on;

  /// The dispatcher of a team never has it.
  final bool teamOff;

  /// Its tools a routing dispatcher goes without unless allowed back.
  final List<String> gated;

  /// Those of [gated] not allowed back.
  final List<String> blocked;

  /// Every tool it has is gated: it is switched through `routerAllow` alone.
  bool get whole => gated.isNotEmpty && gated.length == ability.available.length;

  /// Whether [deny] and [routerAllow] leave each ability on, for a bot that [routing] (a dispatcher with teammates) and
  /// is the [dispatcher]. Only the abilities this Harness has a tool of, as the panel lists them: one with none has
  /// nothing to switch.
  static List<AbilitySwitch> all(Catalog c, {required List<String> deny, required List<String> routerAllow, required bool dispatcher, required bool routing}) {
    final routerDeny = routing ? c.routerDeny.toSet() : <String>{};
    final teamDeny = dispatcher ? c.teamDeny.toSet() : <String>{};
    final allow = routerAllow.toSet();
    final inEffect = {...deny, if (routing) ...routerDeny.where((x) => !allow.contains(x))};
    return [
      for (final ab in c.abilities.where((ab) => ab.available.isNotEmpty))
        () {
          final teamOff = ab.available.isNotEmpty && ab.available.every(teamDeny.contains);
          final gated = teamOff ? <String>[] : ab.available.where(routerDeny.contains).toList();
          return AbilitySwitch._(ab, !teamOff && ab.onFor(inEffect.toList()), teamOff, gated, gated.where((x) => !allow.contains(x)).toList());
        }(),
    ];
  }

  /// The deny list after switching an ability: its tools leave the list, and come back (all of them) when it goes off.
  static List<String> toggled(List<String> deny, Ability ab, bool on) {
    final tools = {...ab.tools, ...ab.available};
    final next = {...deny.where((x) => !tools.contains(x))};
    if (!on) next.addAll(ab.available);
    return next.toList()..sort();
  }

  /// The bot's tool lists after switching this ability [on] or off.
  ({List<String> deny, List<String> routerAllow}) switched(List<String> deny, List<String> routerAllow, bool on) {
    if (gated.isEmpty) return (deny: toggled(deny, ability, on), routerAllow: routerAllow);
    final allow = {...routerAllow};
    if (on) {
      if (whole) allow.addAll(gated);
      return (deny: toggled(deny, ability, true), routerAllow: allow.toList()..sort());
    }
    allow.removeAll([...ability.tools, ...gated]);
    return (deny: whole ? deny : toggled(deny, ability, false), routerAllow: allow.toList()..sort());
  }
}

/// A handle as the panel makes one from a name (`autoHandle`): its Latin letters and digits joined by hyphens, a free
/// one among [taken]. A name with no Latin letters gets `bot` (the panel tries pinyin initials first, which Dart has no
/// table for); an empty name gets nothing.
String autoHandle(String name, Iterable<String> taken) {
  var base = name.toLowerCase().replaceAll(RegExp(r'[^a-z0-9]+'), '-').replaceAll(RegExp(r'^-+|-+$'), '');
  if (base.length > 32) base = base.substring(0, 32).replaceAll(RegExp(r'-+$'), '');
  if (base.isEmpty && name.trim().isNotEmpty) base = 'bot';
  if (base.isEmpty) return '';
  final used = taken.toSet();
  var out = base;
  for (var i = 2; used.contains(out); i++) {
    out = '$base-$i';
  }
  return out;
}

final RegExp kHandleRe = RegExp(r'^[a-z0-9][a-z0-9-]{0,31}$');

/// The panel's palette for avatars and teams.
const kPalette = ['#7c5cff', '#3b82f6', '#06b6d4', '#10b981', '#84cc16', '#f59e0b', '#f97316', '#ef4444', '#ec4899', '#64748b'];

/// The persona presets a new bot starts from, with their colours.
const kPersonas = [
  ('researcher', '#3b82f6'),
  ('coder', '#10b981'),
  ('writer', '#ec4899'),
  ('analyst', '#f59e0b'),
  ('ops', '#64748b'),
  ('custom', '#7c5cff'),
];
