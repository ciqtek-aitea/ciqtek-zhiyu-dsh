import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/api.dart';
import '../core/board.dart';
import '../core/tasks.dart';
import '../core/timeline.dart';
import '../transport/link.dart';
import 'chat_state.dart';
import 'providers.dart';

/// Why an action was refused: the Host's reason, '' when it gave none.
typedef Refusal = String;

/// A route an older Bots does not have answers this (the app then says Bots needs updating).
const kNeedsNewerBots = '\u0000newer-bots';

/// POSTs [path] on [link]: null when it went through, else why not ([kNeedsNewerBots] for a route the Host lacks).
/// [onOk] gets the answer.
Future<Refusal?> postOn(Ref ref, Link? link, String path, Map<String, Object?> body, {void Function(Map<String, Object?> r)? onOk}) async {
  if (link == null) return '';
  try {
    final r = await link.api.post(path, body);
    if (r['ok'] == false) {
      final reason = r['reason'] is String ? r['reason'] as String : '';
      return reason == 'no such route' ? kNeedsNewerBots : reason;
    }
    onOk?.call(r);
    if (ref.mounted) unawaited(ref.read(botsProvider.notifier).refreshState());
    return null;
  } on ApiException catch (e) {
    if (e.status == 404) return kNeedsNewerBots;
    reportCallFailure(ref, link, e);
    return '';
  }
}

/// What the board is filtered by: kept while the app runs, so coming back from a card finds the same list (as the
/// panel keeps it while its page is open).
class BoardFilterNotifier extends Notifier<BoardFilter> {
  @override
  BoardFilter build() {
    // Another computer, another board.
    ref.watch(computersProvider.select((c) => c.value?.activeId));
    return const BoardFilter();
  }

  void set(BoardFilter f) => state = f;
}

final boardFilterProvider = NotifierProvider<BoardFilterNotifier, BoardFilter>(BoardFilterNotifier.new);

class BoardData {
  const BoardData({this.items, this.next, this.failed = false, this.more = false});

  /// The cards of the filter's period, words and archive (the project is picked among them); null until the Host
  /// answers.
  final List<NeedRow>? items;

  /// Where the next page starts; null at the end.
  final int? next;
  final bool failed;

  /// Loading the next page.
  final bool more;

  BoardData copyWith({List<NeedRow>? items, int? next, bool clearNext = false, bool? failed, bool? more}) =>
      BoardData(items: items ?? this.items, next: clearNext ? null : (next ?? this.next), failed: failed ?? this.failed, more: more ?? this.more);
}

/// The board: every card of the filter, read again as the state changes (or every 5 s without the event stream), as
/// the panel polls it.
class BoardNotifier extends Notifier<BoardData> with Reading<BoardData> {
  late BoardFilter _filter;

  /// Pages after the first, loaded when asked for; they go when the list is read again.
  int _pages = 1;

  @override
  BoardData build() {
    // Read again only when what is asked of the Host changes: the project is picked among what came back.
    ref.watch(boardFilterProvider.select((f) => f.path));
    _filter = ref.read(boardFilterProvider);
    _pages = 1;
    startReading(ref.watch(currentLinkProvider));
    return const BoardData();
  }

  @override
  Duration get pollEvery => const Duration(seconds: 5);

  @override
  bool wants(BusEvent e) => e is StateEvent;

  @override
  Future<void> fetch(Link link) async {
    try {
      final page = NeedsPage.parse(await link.api.get(_filter.path));
      if (!ref.mounted || !identical(link, this.link)) return;
      if (page == null) {
        state = state.copyWith(failed: true);
        return;
      }
      // Pages loaded after the first are read again as one longer page.
      var items = page.items;
      var next = page.next;
      if (_pages > 1 && next != null) {
        final rest = NeedsPage.parse(await link.api.get('${_filter.path}&offset=$next&limit=${300 * (_pages - 1)}'));
        if (!ref.mounted || !identical(link, this.link)) return;
        if (rest != null) {
          items = [...items, ...rest.items.where((r) => !items.any((x) => x.id == r.id))];
          next = rest.next;
        }
      }
      state = BoardData(items: items, next: next);
    } on ApiException catch (e) {
      reportCallFailure(ref, link, e);
      if (ref.mounted) state = state.copyWith(failed: true);
    }
  }

  /// The next page of cards.
  Future<void> loadMore() async {
    final link = this.link;
    final next = state.next;
    if (link == null || next == null || state.more) return;
    state = state.copyWith(more: true);
    try {
      final page = NeedsPage.parse(await link.api.get('${_filter.path}&offset=$next'));
      if (!ref.mounted) return;
      if (page == null) {
        state = state.copyWith(more: false);
        return;
      }
      _pages++;
      final items = state.items ?? const <NeedRow>[];
      state = BoardData(items: [...items, ...page.items.where((r) => !items.any((x) => x.id == r.id))], next: page.next);
    } on ApiException catch (e) {
      reportCallFailure(ref, link, e);
      if (ref.mounted) state = state.copyWith(more: false);
    }
  }

  /// Files a card (`needs/create`): the card and why it did not start, or why it was refused.
  Future<({NeedView? card, String startError, Refusal? refused})> create({
    required String title,
    required String description,
    required String projectId,
    required String assignee,
    required bool start,
    String after = '',
    List<ChatImage> images = const [],
    List<String> files = const [],
  }) async {
    NeedView? card;
    var startError = '';
    final refused = await postOn(ref, link, 'needs/create', {
      'title': title,
      'description': description,
      'projectId': projectId,
      'assignee': start ? assignee : '',
      'start': start,
      if (after.isNotEmpty && start) 'after': [after],
      if (images.isNotEmpty) 'images': [for (final i in images) i.id],
      if (files.isNotEmpty) 'files': files,
    }, onOk: (r) {
      card = NeedView.parse(r);
      startError = r['startError'] is String ? r['startError'] as String : '';
    });
    if (refused == null && ref.mounted) unawaited(reload());
    return (card: card, startError: startError, refused: refused);
  }

  /// `needs/<id>/<action>` with no body (`start`, `done`, `unarchive`, …): null when done, else why not.
  Future<Refusal?> act(NeedRow row, String action) async {
    final r = await postOn(ref, link, 'needs/${Uri.encodeComponent(row.id)}/$action', const {});
    if (r == null && ref.mounted) unawaited(reload());
    return r;
  }
}

final boardProvider = NotifierProvider.autoDispose<BoardNotifier, BoardData>(BoardNotifier.new);

class ProjectsData {
  const ProjectsData({this.items, this.failed = false});

  final List<Project>? items;
  final bool failed;
}

/// The projects cards are filed under, read again now and then (the panel every 30 s).
class ProjectsNotifier extends Notifier<ProjectsData> with Reading<ProjectsData> {
  @override
  ProjectsData build() {
    startReading(ref.watch(currentLinkProvider));
    return const ProjectsData();
  }

  @override
  Duration get pollEvery => const Duration(seconds: 30);

  @override
  bool wants(BusEvent e) => false;

  @override
  Future<void> fetch(Link link) async {
    try {
      final r = await link.api.get('projects');
      if (!ref.mounted || !identical(link, this.link)) return;
      state = ProjectsData(items: Project.list(r));
    } on ApiException catch (e) {
      reportCallFailure(ref, link, e);
      if (ref.mounted) state = ProjectsData(items: state.items, failed: true);
    }
  }

  /// `projects/save`: no id makes one. Null when saved, else why not.
  Future<Refusal?> save({String id = '', required String name, required String key, required String dir, required String repo, required String brief}) async {
    final r = await postOn(ref, link, 'projects/save', {
      'project': {if (id.isNotEmpty) 'id': id, 'name': name, 'key': key, 'dir': dir, 'repo': repo, 'brief': brief},
    });
    if (r == null && ref.mounted) unawaited(reload());
    return r;
  }

  /// `projects/delete`: how many cards are under no project now, or why it was refused.
  Future<(int, Refusal?)> remove(String id) async {
    var cards = 0;
    final r = await postOn(ref, link, 'projects/delete', {'id': id}, onOk: (a) => cards = a['cards'] is num ? (a['cards'] as num).toInt() : 0);
    if (r == null && ref.mounted) unawaited(reload());
    return (cards, r);
  }
}

final projectsProvider = NotifierProvider.autoDispose<ProjectsNotifier, ProjectsData>(ProjectsNotifier.new);

class NeedData {
  const NeedData({this.view, this.failed = false, this.loaded = false});

  final NeedView? view;
  final bool failed;
  final bool loaded;
}

/// One card, read again as the state changes (the panel every 5 s).
class NeedNotifier extends Notifier<NeedData> with Reading<NeedData> {
  NeedNotifier(this.ref_);

  /// Its id or reference.
  final String ref_;

  @override
  NeedData build() {
    startReading(ref.watch(currentLinkProvider));
    return const NeedData();
  }

  @override
  Duration get pollEvery => const Duration(seconds: 5);

  @override
  bool wants(BusEvent e) => e is StateEvent;

  @override
  Future<void> fetch(Link link) async {
    try {
      final v = NeedView.parse(await link.api.get('needs/${Uri.encodeComponent(ref_)}'));
      if (!ref.mounted || !identical(link, this.link)) return;
      state = NeedData(view: v ?? state.view, failed: v == null, loaded: true);
    } on ApiException catch (e) {
      if (e.status != 404 && e.status != 400) reportCallFailure(ref, link, e);
      if (ref.mounted) state = NeedData(view: state.view, failed: true, loaded: true);
    }
  }

  /// `needs/<id>/<action>`. Null when done, else why not. The card that answers (another one, after a merge) is
  /// passed to [onView].
  Future<Refusal?> post(String action, Map<String, Object?> body, {void Function(NeedView v)? onView}) async {
    final id = state.view?.id ?? ref_;
    final r = await postOn(ref, link, 'needs/${Uri.encodeComponent(id)}/$action', body, onOk: (a) {
      final v = NeedView.parse(a);
      if (v == null || !ref.mounted) return;
      if (v.id == id) state = NeedData(view: v, loaded: true);
      onView?.call(v);
    });
    if (r == null && ref.mounted) unawaited(reload());
    return r;
  }

  /// `needs/<id>/save` with only [fields].
  Future<Refusal?> save(Map<String, Object?> fields) => post('save', fields);
}

final needProvider = NotifierProvider.autoDispose.family<NeedNotifier, NeedData, String>(NeedNotifier.new);

class TasksData {
  const TasksData({this.items, this.failed = false});

  /// The newest 200 tasks (the Host's page limit): open ones are touched often, so they are near the top.
  final List<TicketRow>? items;
  final bool failed;
}

/// Every task, or one bot's ([botId], '' for all), as the panel's Tasks page lists them.
class TasksListNotifier extends Notifier<TasksData> with Reading<TasksData> {
  TasksListNotifier(this.botId);

  final String botId;

  @override
  TasksData build() {
    startReading(ref.watch(currentLinkProvider));
    return const TasksData();
  }

  @override
  Duration get pollEvery => const Duration(seconds: 5);

  @override
  bool wants(BusEvent e) => e is StateEvent;

  @override
  Future<void> fetch(Link link) async {
    try {
      final page = TicketsPage.parse(await link.api.get('tickets?limit=200${botId.isEmpty ? '' : '&bot=${Uri.encodeQueryComponent(botId)}'}'));
      if (!ref.mounted || !identical(link, this.link)) return;
      state = TasksData(items: page?.items ?? state.items, failed: page == null);
    } on ApiException catch (e) {
      reportCallFailure(ref, link, e);
      if (ref.mounted) state = TasksData(items: state.items, failed: true);
    }
  }
}

final tasksListProvider = NotifierProvider.autoDispose.family<TasksListNotifier, TasksData, String>(TasksListNotifier.new);
