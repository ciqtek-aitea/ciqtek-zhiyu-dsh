import 'clock.dart';
import 'json.dart';
import 'tasks.dart';
import 'timeline.dart';

/// A card's status (`NeedRow.status`).
const kNeedStatuses = ['todo', 'waiting', 'working', 'failed', 'done', 'stopped'];

/// The board's columns, as the panel has them: To do, In progress, Waiting for you (a question, or it did not get
/// done), Done. Dropped cards fold away under Done.
enum BoardColumn { todo, working, needs, done }

/// A card's column (the panel's `needGroupOf`); null for a dropped one.
BoardColumn? columnOf(NeedRow r) => switch (r.status) {
      'todo' => BoardColumn.todo,
      'waiting' || 'failed' => BoardColumn.needs,
      'done' => BoardColumn.done,
      'stopped' => null,
      _ => BoardColumn.working,
    };

/// A card another one waits for, as its row lists it.
class AfterRef {
  const AfterRef({required this.id, this.title = '', this.status = '', this.ref = ''});

  final String id;
  final String title;
  final String status;
  final String ref;

  /// Will not get done: the card waiting for it does not start by itself.
  bool get stuck => status == 'stopped' || status == 'failed';

  static AfterRef? parse(Object? v) {
    final m = jMap(v);
    final id = jStr(m['id']);
    if (id.isEmpty) return null;
    return AfterRef(id: id, title: jStr(m['title']), status: jStr(m['status']), ref: jStr(m['ref']));
  }
}

/// Where a card lives outside Bots: its GitHub issue.
class IssueLink {
  const IssueLink({required this.ref, this.url = ''});

  final String ref;
  final String url;

  static List<IssueLink> list(Object? v) => [
        for (final x in jList(v))
          if (jMap(x)['kind'] == 'github' && jStr(jMap(x)['ref']).isNotEmpty) IssueLink(ref: jStr(jMap(x)['ref']), url: jStr(jMap(x)['url'])),
      ];
}

/// The latest word on a card: a question waiting for the person first, else the latest report.
class NeedLatest {
  const NeedLatest({required this.status, required this.at, required this.botId, required this.ticket, required this.preview});

  final String status;
  final int at;
  final String botId;
  final String ticket;
  final String preview;

  static NeedLatest? parse(Object? v) {
    final m = jMap(v);
    if (jStr(m['preview']).trim().isEmpty) return null;
    return NeedLatest(status: jStr(m['status']), at: jMs(m['at']), botId: jStr(m['botId']), ticket: jStr(m['ticket']), preview: jStr(m['preview']));
  }
}

/// One card on the board (`NeedRow`).
class NeedRow {
  const NeedRow({
    required this.id,
    required this.title,
    required this.status,
    this.auto = false,
    this.ref = '',
    this.projectId = '',
    this.links = const [],
    this.done = 0,
    this.total = 0,
    this.failed = 0,
    this.stalled = 0,
    this.waiting = const [],
    this.bots = const [],
    this.via = '',
    this.who = '',
    this.asked = '',
    this.latest,
    this.after = const [],
    this.afterStuck = false,
    this.afterError = '',
    this.startWith = '',
    this.createdAt = 0,
    this.updatedAt = 0,
    this.endedAt = 0,
    this.archivedAt = 0,
  });

  final String id;
  final String title;
  final String status;
  final bool auto;

  /// `OPC-12` when it is filed under a project.
  final String ref;
  final String projectId;
  final List<IssueLink> links;
  final int done;
  final int total;
  final int failed;
  final int stalled;

  /// Its tasks asking the person.
  final List<String> waiting;
  final List<String> bots;
  final String via;
  final String who;

  /// The first message (≤ 200).
  final String asked;
  final NeedLatest? latest;
  final List<AfterRef> after;
  final bool afterStuck;
  final String afterError;
  final String startWith;
  final int createdAt;
  final int updatedAt;
  final int endedAt;
  final int archivedAt;

  bool get archived => archivedAt > 0;

  /// Its tasks are under way: marking it done closes them, so the panel asks first.
  bool get open => status == 'waiting' || status == 'working' || status == 'failed';

  /// In To do, or dropped: it can be started.
  bool get startable => status == 'todo' || status == 'stopped';

  /// Done or dropped: it can be put away.
  bool get archivable => status == 'done' || status == 'stopped';

  /// `OPC-12 · title`, or the title.
  String get label => ref.isEmpty ? title : '$ref · $title';

  static NeedRow? parse(Object? v) {
    final m = jMap(v);
    final id = jStr(m['id']);
    final status = jStr(m['status']);
    if (id.isEmpty || status.isEmpty) return null;
    return NeedRow(
      id: id,
      title: jStr(m['title']),
      status: status,
      auto: jTrue(m['auto']),
      ref: jStr(m['ref']),
      projectId: jStr(m['projectId']),
      links: IssueLink.list(m['links']),
      done: jInt(m['done']),
      total: jInt(m['total']),
      failed: jInt(m['failed']),
      stalled: jInt(m['stalled']),
      waiting: jStrings(m['waiting']),
      bots: jStrings(m['bots']),
      via: jStr(m['via']),
      who: jStr(m['who']),
      asked: jStr(m['asked']),
      latest: NeedLatest.parse(m['latest']),
      after: [for (final x in jList(m['after'])) ?AfterRef.parse(x)],
      afterStuck: jTrue(m['afterStuck']),
      afterError: jStr(m['afterError']),
      startWith: jStr(m['startWith']),
      createdAt: jMs(m['createdAt']),
      updatedAt: jMs(m['updatedAt']),
      endedAt: jMs(m['endedAt']),
      archivedAt: jMs(m['archivedAt']),
    );
  }
}

/// One of the person's messages about a card.
class NeedAsk {
  const NeedAsk({required this.at, required this.text, this.via = '', this.from = ''});

  final int at;
  final String text;
  final String via;

  /// Moved in from another card by a merge: that card's id (Bots 0.24).
  final String from;
}

/// A report that delivered something for a card.
class NeedResult {
  const NeedResult({required this.at, required this.botId, required this.ticket, required this.text});

  final int at;
  final String botId;
  final String ticket;
  final String text;
}

/// A card with all it holds (`NeedView`): the person's words, its description, what it was filed with, its tasks and
/// what they delivered.
class NeedView {
  const NeedView({
    required this.row,
    this.asks = const [],
    this.description = '',
    this.images = const [],
    this.files = const [],
    this.tickets = const [],
    this.results = const [],
  });

  final NeedRow row;
  final List<NeedAsk> asks;
  final String description;
  final List<ChatImage> images;
  final List<FileRef> files;
  final List<TicketRow> tickets;
  final List<NeedResult> results;

  String get id => row.id;

  /// What the person said about it: a card filed on the board starts with its own text, so its words are what they
  /// added since.
  List<NeedAsk> get yourWords {
    // Filed on the board: the words it was filed with are its title and description, shown above; words merged in
    // from other cards are shown.
    final said = [for (final a in asks) if (a.text.trim().isNotEmpty) a];
    final own = row.via == 'board' ? said.where((a) => a.from.isEmpty).firstOrNull : null;
    return [for (final a in said) if (!identical(a, own)) a];
  }

  /// A question one of its tasks waits on, answered from the task's page.
  NeedLatest? get asking {
    final l = row.latest;
    return l != null && row.waiting.contains(l.ticket) ? l : null;
  }

  static NeedView? parse(Object? v) {
    final row = NeedRow.parse(v);
    if (row == null) return null;
    final m = jMap(v);
    return NeedView(
      row: row,
      asks: [
        for (final a in jList(m['asks']))
          if (a is Map) NeedAsk(at: jMs(a['at']), text: jStr(a['text']), via: jStr(a['via']), from: jStr(a['from'])),
      ],
      description: jStr(m['description']),
      images: ChatImage.list(m['images']),
      files: [
        for (final f in jList(m['files']))
          if (jStr(jMap(f)['path']).isNotEmpty)
            FileRef(path: jStr(jMap(f)['path']), name: jStr(jMap(f)['name']).isNotEmpty ? jStr(jMap(f)['name']) : jStr(jMap(f)['path']).split('/').last),
      ],
      tickets: [for (final t in jList(m['tickets'])) ?TicketRow.parse(t)],
      results: [
        for (final r in jList(m['results']))
          if (r is Map && jStr(r['text']).trim().isNotEmpty) NeedResult(at: jMs(r['at']), botId: jStr(r['botId']), ticket: jStr(r['ticket']), text: jStr(r['text'])),
      ],
    );
  }
}

/// `GET needs`: a page of cards, newest change first.
class NeedsPage {
  const NeedsPage(this.items, this.next);

  final List<NeedRow> items;

  /// Where the next page starts; null at the end.
  final int? next;

  static NeedsPage? parse(Object? v) {
    final m = jMap(v);
    if (m['items'] is! List) return null;
    final next = m['next_offset'];
    return NeedsPage([for (final x in jList(m['items'])) ?NeedRow.parse(x)], next is num ? next.toInt() : null);
  }
}

/// A project cards are filed under (`ProjectView`).
class Project {
  const Project({
    required this.id,
    required this.key,
    required this.name,
    this.brief = '',
    this.dir = '',
    this.repo = '',
    this.next = 1,
    this.counts = const {},
  });

  final String id;
  final String key;
  final String name;
  final String brief;
  final String dir;
  final String repo;
  final int next;

  /// Its cards by status (`todo`, `working`, `waiting` with `failed`, `done`, `stopped`).
  final Map<String, int> counts;

  static Project? parse(Object? v) {
    final m = jMap(v);
    final id = jStr(m['id']);
    final key = jStr(m['key']);
    if (id.isEmpty || key.isEmpty) return null;
    return Project(
      id: id,
      key: key,
      name: jStr(m['name']),
      brief: jStr(m['brief']),
      dir: jStr(m['dir']),
      repo: jStr(m['repo']),
      next: jInt(m['next']),
      counts: {for (final e in jMap(m['counts']).entries) e.key: jInt(e.value)},
    );
  }

  static List<Project> list(Object? v) => [for (final x in jList(jMap(v)['items'])) ?Project.parse(x)];
}

/// The periods the board filters by, when a card was filed.
enum BoardPeriod { any, today, week, month, lastMonth, custom }

/// The days [period] covers, `(from, to)` in ms: `to` is the start of the day after the last one, so the last day counts
/// whole; 0 leaves that end open. A week starts on Monday. `custom` takes [customFrom] and [customTo] (either may be
/// null; the wrong way round, they are swapped). As the panel's `periodRange`.
(int, int) periodRange(BoardPeriod period, {DateTime? customFrom, DateTime? customTo, DateTime? now}) {
  final at = now ?? appNow();
  int day(int y, int m, int d) => DateTime(y, m, d).millisecondsSinceEpoch;
  switch (period) {
    case BoardPeriod.any:
      return (0, 0);
    case BoardPeriod.today:
      return (day(at.year, at.month, at.day), day(at.year, at.month, at.day + 1));
    case BoardPeriod.week:
      final monday = at.day - (at.weekday - 1);
      return (day(at.year, at.month, monday), day(at.year, at.month, monday + 7));
    case BoardPeriod.month:
      return (day(at.year, at.month, 1), day(at.year, at.month + 1, 1));
    case BoardPeriod.lastMonth:
      return (day(at.year, at.month - 1, 1), day(at.year, at.month, 1));
    case BoardPeriod.custom:
      var a = customFrom;
      var b = customTo;
      if (a != null && b != null && a.isAfter(b)) (a, b) = (b, a);
      return (a == null ? 0 : day(a.year, a.month, a.day), b == null ? 0 : day(b.year, b.month, b.day + 1));
  }
}

/// What the board is filtered by.
class BoardFilter {
  const BoardFilter({this.project = '', this.period = BoardPeriod.any, this.from, this.to, this.q = '', this.archived = false});

  /// A project's id, `none` for cards under no project, '' for all.
  final String project;
  final BoardPeriod period;
  final DateTime? from;
  final DateTime? to;
  final String q;

  /// The cards put away, instead of the board.
  final bool archived;

  bool get filtering => period != BoardPeriod.any || q.isNotEmpty;

  /// `GET needs` for it; the project is picked among what comes back, as the panel does.
  String get path {
    final (f, t) = periodRange(period, customFrom: from, customTo: to);
    return 'needs?limit=300${f > 0 ? '&from=$f' : ''}${t > 0 ? '&to=$t' : ''}${q.isNotEmpty ? '&q=${Uri.encodeQueryComponent(q)}' : ''}${archived ? '&archived=1' : ''}';
  }

  bool shows(NeedRow r) => project.isEmpty || (project == 'none' ? r.ref.isEmpty : r.projectId == project);

  BoardFilter copyWith({String? project, BoardPeriod? period, DateTime? from, DateTime? to, String? q, bool? archived, bool clearDates = false}) => BoardFilter(
        project: project ?? this.project,
        period: period ?? this.period,
        from: clearDates ? null : (from ?? this.from),
        to: clearDates ? null : (to ?? this.to),
        q: q ?? this.q,
        archived: archived ?? this.archived,
      );
}

/// Cards another card may wait for: not itself, not dropped, not waited for already.
List<NeedRow> waitable(List<NeedRow> rows, String self, [List<String> taken = const []]) =>
    [for (final r in rows) if (r.id != self && r.status != 'stopped' && !taken.contains(r.id)) r];

/// Newest change first.
int byNewest(NeedRow a, NeedRow b) => b.updatedAt.compareTo(a.updatedAt);

/// The board's columns of [rows], each newest change first, and the dropped cards apart.
({Map<BoardColumn, List<NeedRow>> columns, List<NeedRow> stopped}) boardColumns(List<NeedRow> rows) {
  final columns = {for (final c in BoardColumn.values) c: <NeedRow>[]};
  final stopped = <NeedRow>[];
  for (final r in rows) {
    final c = columnOf(r);
    if (c == null) {
      stopped.add(r);
    } else {
      columns[c]!.add(r);
    }
  }
  for (final l in columns.values) {
    l.sort(byNewest);
  }
  stopped.sort(byNewest);
  return (columns: columns, stopped: stopped);
}

/// This week as the person counts it: what they asked for since, and where it stands.
({int n, int done, int working, int waiting}) weekOf(List<NeedRow> rows, {DateTime? now}) {
  final since = (now ?? appNow()).millisecondsSinceEpoch - 7 * 86400000;
  final week = [for (final r in rows) if (r.createdAt >= since) r];
  return (
    n: week.length,
    done: week.where((r) => r.status == 'done').length,
    working: week.where((r) => r.status == 'working').length,
    waiting: week.where((r) => columnOf(r) == BoardColumn.needs).length,
  );
}

/// The task list's groups (the panel's Tasks page): what needs the person, what is moving, what finished.
enum TaskGroup { needs, progress, done }

TaskGroup taskGroupOf(TicketRow r) => r.asking || const ['question', 'failed', 'stalled'].contains(r.stage)
    ? TaskGroup.needs
    : (kFinished.contains(r.stage) ? TaskGroup.done : TaskGroup.progress);

/// `GET tickets`: a page of tasks, latest change first.
class TicketsPage {
  const TicketsPage(this.items, this.next);

  final List<TicketRow> items;
  final int? next;

  static TicketsPage? parse(Object? v) {
    final m = jMap(v);
    if (m['items'] is! List) return null;
    final next = m['next_offset'];
    return TicketsPage([for (final x in jList(m['items'])) ?TicketRow.parse(x)], next is num ? next.toInt() : null);
  }
}
