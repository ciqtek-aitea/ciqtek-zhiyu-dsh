import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart';
import 'package:material_ui/material_ui.dart';

import '../core/board.dart';
import '../core/clock.dart';
import '../l10n/app_localizations.dart';
import '../state/board_state.dart';
import 'board_widgets.dart';
import 'card_form.dart';
import 'projects_page.dart';
import 'tasks_list_page.dart';

/// Done shows this many, then more on request (the panel's `DONE_PAGE`).
const kDonePage = 20;

/// The board (看板): every request of the person's as a card, by project, in the panel's columns (To do, In progress,
/// Waiting for you, Done; dropped ones folded under Done), narrowed by when a card was filed and by words in it. New
/// card files one; a long press starts a card or marks it done, as dragging does in the panel. Archived cards are a
/// list of their own, restored from there.
class BoardTab extends ConsumerStatefulWidget {
  const BoardTab({super.key});

  @override
  ConsumerState<BoardTab> createState() => _BoardTabState();
}

class _BoardTabState extends ConsumerState<BoardTab> with SingleTickerProviderStateMixin {
  late final TabController _tabs = TabController(length: BoardColumn.values.length, vsync: this, initialIndex: 1);
  final _search = TextEditingController();
  Timer? _typing;
  bool _searching = false;
  int _doneShown = kDonePage;
  bool _showStopped = false;

  @override
  void initState() {
    super.initState();
    _search.text = ref.read(boardFilterProvider).q;
    _searching = _search.text.isNotEmpty;
  }

  @override
  void dispose() {
    _typing?.cancel();
    _tabs.dispose();
    _search.dispose();
    super.dispose();
  }

  BoardFilter get _filter => ref.read(boardFilterProvider);
  void _look(BoardFilter f) => ref.read(boardFilterProvider.notifier).set(f);

  void _typed(String v) {
    _typing?.cancel();
    _typing = Timer(const Duration(milliseconds: 350), () => _look(_filter.copyWith(q: v.trim())));
  }

  Future<void> _pickPeriod() async {
    final l = AppLocalizations.of(context);
    final f = _filter;
    final picked = await showModalBottomSheet<BoardPeriod>(
      context: context,
      showDragHandle: true,
      builder: (sheet) => SafeArea(
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Padding(padding: const EdgeInsets.fromLTRB(20, 0, 20, 8), child: Text(l.boardFiled, style: const TextStyle(fontWeight: FontWeight.w600))),
          for (final p in BoardPeriod.values)
            ListTile(
              title: Text(_periodLabel(l, p)),
              trailing: f.period == p ? const Icon(Icons.check) : null,
              onTap: () => Navigator.pop(sheet, p),
            ),
        ]),
      ),
    );
    if (!mounted || picked == null) return;
    if (picked != BoardPeriod.custom) return _look(f.copyWith(period: picked, clearDates: true));
    final now = appNow();
    final range = await showDateRangePicker(
      context: context,
      firstDate: DateTime(2024),
      lastDate: DateTime(now.year + 1, 12, 31),
      initialDateRange: f.from != null && f.to != null ? DateTimeRange(start: f.from!, end: f.to!) : null,
    );
    if (!mounted || range == null) return;
    _look(f.copyWith(period: BoardPeriod.custom, from: range.start, to: range.end));
  }

  String _periodLabel(AppLocalizations l, BoardPeriod p) => switch (p) {
        BoardPeriod.any => l.boardAnyTime,
        BoardPeriod.today => l.boardPeriodToday,
        BoardPeriod.week => l.boardPeriodWeek,
        BoardPeriod.month => l.boardPeriodMonth,
        BoardPeriod.lastMonth => l.boardPeriodLastMonth,
        BoardPeriod.custom => l.boardPeriodCustom,
      };

  String _periodChip(AppLocalizations l, BoardFilter f) {
    if (f.period != BoardPeriod.custom) return _periodLabel(l, f.period);
    final fmt = DateFormat.MMMd(Localizations.localeOf(context).languageCode);
    return l.boardDates(f.from == null ? '…' : fmt.format(f.from!), f.to == null ? '…' : fmt.format(f.to!));
  }

  void _menu(String what) {
    final f = _filter;
    switch (what) {
      case 'tasks':
        openAllTasks(context);
      case 'archived':
        _look(f.copyWith(archived: !f.archived));
      case 'projects':
        openProjects(context);
      case 'period':
        unawaited(_pickPeriod());
    }
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final f = ref.watch(boardFilterProvider);
    final board = ref.watch(boardProvider);
    final projects = ref.watch(projectsProvider).items ?? const <Project>[];
    final all = board.items;
    // A project removed since it was picked filters nothing.
    final project = f.project.isEmpty || f.project == 'none' || projects.any((p) => p.id == f.project) ? f.project : '';
    final items = all == null ? const <NeedRow>[] : [for (final r in all) if (f.copyWith(project: project).shows(r)) r];
    final unfiled = all?.where((r) => r.ref.isEmpty).length ?? 0;

    Widget chip(String id, String label, int n) => Padding(
          padding: const EdgeInsets.only(right: 6),
          child: ChoiceChip(
            label: Text('$label  $n'),
            selected: project == id,
            visualDensity: VisualDensity.compact,
            onSelected: (_) => _look(f.copyWith(project: id)),
          ),
        );

    final menu = PopupMenuButton<String>(
      tooltip: l.more,
      icon: const Icon(Icons.more_horiz_rounded),
      onSelected: _menu,
      itemBuilder: (_) => [
        PopupMenuItem(value: 'period', child: ListTile(dense: true, leading: const Icon(Icons.date_range), title: Text(l.boardFiled))),
        PopupMenuItem(value: 'archived', child: ListTile(dense: true, leading: Icon(f.archived ? Icons.view_kanban_outlined : Icons.inventory_2_outlined), title: Text(f.archived ? l.boardBack : l.boardArchived))),
        PopupMenuItem(value: 'projects', child: ListTile(dense: true, leading: const Icon(Icons.folder_outlined), title: Text(l.projects))),
        PopupMenuItem(value: 'tasks', child: ListTile(dense: true, leading: const Icon(Icons.task_alt), title: Text(l.needsAllTasks))),
      ],
    );

    // One row: what the board is narrowed to (archive, period, project), then search and the menu; or, searching, the
    // words.
    final top = Padding(
      padding: const EdgeInsets.fromLTRB(0, 2, 4, 2),
      child: _searching
          ? Padding(
              padding: const EdgeInsets.only(left: 16),
              child: Row(children: [
                Expanded(
                  child: TextField(
                    controller: _search,
                    autofocus: f.q.isEmpty,
                    textInputAction: TextInputAction.search,
                    onChanged: _typed,
                    onSubmitted: (v) => _look(f.copyWith(q: v.trim())),
                    decoration: InputDecoration(
                      isDense: true,
                      hintText: l.boardSearch,
                      prefixIcon: const Icon(Icons.search, size: 20),
                      contentPadding: const EdgeInsets.symmetric(vertical: 10),
                      border: OutlineInputBorder(borderRadius: BorderRadius.circular(99), borderSide: BorderSide.none),
                      enabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(99), borderSide: BorderSide.none),
                      focusedBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(99), borderSide: BorderSide.none),
                    ),
                  ),
                ),
                TextButton(
                  onPressed: () {
                    _search.clear();
                    setState(() => _searching = false);
                    _look(f.copyWith(q: ''));
                  },
                  child: Text(l.cancel),
                ),
              ]),
            )
          : Row(children: [
              Expanded(
                child: SizedBox(
                  height: 44,
                  child: ListView(
                    scrollDirection: Axis.horizontal,
                    padding: const EdgeInsets.fromLTRB(16, 6, 8, 6),
                    children: [
                      if (f.archived)
                        Padding(
                          padding: const EdgeInsets.only(right: 6),
                          child: InputChip(
                            avatar: const Icon(Icons.inventory_2_outlined, size: 16),
                            label: Text(l.boardArchived),
                            selected: true,
                            visualDensity: VisualDensity.compact,
                            onPressed: () => _look(f.copyWith(archived: false)),
                            onDeleted: () => _look(f.copyWith(archived: false)),
                          ),
                        ),
                      if (f.period != BoardPeriod.any)
                        Padding(
                          padding: const EdgeInsets.only(right: 6),
                          child: InputChip(
                            avatar: const Icon(Icons.date_range, size: 16),
                            label: Text(_periodChip(l, f)),
                            selected: true,
                            visualDensity: VisualDensity.compact,
                            onPressed: () => unawaited(_pickPeriod()),
                            onDeleted: () => _look(f.copyWith(period: BoardPeriod.any, clearDates: true)),
                          ),
                        ),
                      if (f.q.isNotEmpty)
                        Padding(
                          padding: const EdgeInsets.only(right: 6),
                          child: InputChip(
                            avatar: const Icon(Icons.search, size: 16),
                            label: Text(f.q),
                            selected: true,
                            visualDensity: VisualDensity.compact,
                            onPressed: () => setState(() => _searching = true),
                            onDeleted: () {
                              _search.clear();
                              _look(f.copyWith(q: ''));
                            },
                          ),
                        ),
                      if (projects.isNotEmpty) ...[
                        chip('', l.allProjects, all?.length ?? 0),
                        for (final p in projects) chip(p.id, '${p.key} · ${p.name}', all?.where((r) => r.projectId == p.id).length ?? 0),
                        if (unfiled > 0) chip('none', l.noProject, unfiled),
                      ],
                    ],
                  ),
                ),
              ),
              IconButton(tooltip: l.boardSearch, icon: const Icon(Icons.search), onPressed: () => setState(() => _searching = true)),
              menu,
            ]),
    );

    Widget body;
    if (all == null) {
      body = Center(child: board.failed ? Text(l.needsUnavailable, style: TextStyle(color: cs.outline)) : const CircularProgressIndicator());
    } else if (all.isEmpty && projects.isEmpty && !f.filtering && !f.archived) {
      body = ListView(padding: const EdgeInsets.all(32), children: [
        Icon(Icons.track_changes, size: 44, color: cs.outline),
        const SizedBox(height: 12),
        Text(l.needsEmptyTitle, textAlign: TextAlign.center, style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 16)),
        const SizedBox(height: 8),
        Text(l.needsEmptyBody, textAlign: TextAlign.center, style: TextStyle(color: cs.onSurfaceVariant, height: 1.5)),
      ]);
    } else if (f.archived) {
      // Put away by the person: one list, newest change first; Restore puts a card back on the board.
      final rows = [...items]..sort(byNewest);
      body = RefreshIndicator(
        onRefresh: () => ref.read(boardProvider.notifier).reload(),
        child: ListView(physics: const AlwaysScrollableScrollPhysics(), padding: const EdgeInsets.only(bottom: 96), children: [
          _Note(items.isEmpty ? (f.filtering || project.isNotEmpty ? l.boardNoMatches : l.boardArchivedEmpty) : l.boardArchivedCount(items.length)),
          for (final r in rows)
            BoardCardView(
              key: ValueKey(r.id),
              row: r,
              trailing: TextButton(
                style: TextButton.styleFrom(visualDensity: VisualDensity.compact),
                onPressed: () async {
                  final why = await ref.read(boardProvider.notifier).act(r, 'unarchive');
                  if (context.mounted) sayRefusal(context, why, l.cardRestored);
                },
                child: Text(l.cardRestore),
              ),
            ),
          if (board.next != null) _More(board: board),
        ]),
      );
    } else {
      final cols = boardColumns(items);
      final week = weekOf(items);
      final note = f.filtering
          ? (items.isEmpty ? l.boardNoMatches : l.boardMatches(items.length))
          : (week.n > 0 ? l.needsWeek(week.done, week.n, week.waiting, week.working) : '');
      body = Column(children: [
        TabBar(
          controller: _tabs,
          isScrollable: true,
          tabAlignment: TabAlignment.start,
          padding: const EdgeInsets.symmetric(horizontal: 10),
          indicatorPadding: const EdgeInsets.symmetric(vertical: 7),
          tabs: [
            for (final c in BoardColumn.values)
              Tab(
                child: Row(mainAxisSize: MainAxisSize.min, children: [
                  Text(columnLabel(l, c)),
                  const SizedBox(width: 6),
                  _Count(cols.columns[c]!.length, warn: c == BoardColumn.needs && cols.columns[c]!.isNotEmpty),
                ]),
              ),
          ],
        ),
        if (note.isNotEmpty) _Note(note),
        Expanded(
          child: TabBarView(
            controller: _tabs,
            children: [
              for (final c in BoardColumn.values)
                RefreshIndicator(
                  onRefresh: () => ref.read(boardProvider.notifier).reload(),
                  child: _column(context, c, cols.columns[c]!, cols.stopped, board),
                ),
            ],
          ),
        ),
      ]);
    }

    return Scaffold(
      body: Column(children: [top, Expanded(child: body)]),
      floatingActionButton: FloatingActionButton.extended(
        heroTag: 'new-card',
        icon: const Icon(Icons.add_rounded),
        label: Text(l.newCard),
        onPressed: () => openNewCard(context, project: project == 'none' ? '' : project),
      ),
    );
  }

  Widget _column(BuildContext context, BoardColumn c, List<NeedRow> rows, List<NeedRow> stopped, BoardData board) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final shown = c == BoardColumn.done ? rows.take(_doneShown).toList() : rows;
    return ListView(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: const EdgeInsets.only(top: 6, bottom: 96),
      children: [
        if (rows.isEmpty) Padding(padding: const EdgeInsets.fromLTRB(24, 32, 24, 16), child: Text(columnEmpty(l, c), textAlign: TextAlign.center, style: TextStyle(color: cs.outline))),
        for (final r in shown) BoardCardView(key: ValueKey(r.id), row: r),
        if (c == BoardColumn.done && rows.length > _doneShown)
          Center(child: TextButton(onPressed: () => setState(() => _doneShown += kDonePage), child: Text(l.showMore))),
        if (c == BoardColumn.done && stopped.isNotEmpty) ...[
          Center(
            child: TextButton(
              onPressed: () => setState(() => _showStopped = !_showStopped),
              child: Text(_showStopped ? l.needsHideStopped : l.needsShowStopped(stopped.length)),
            ),
          ),
          if (_showStopped)
            for (final r in stopped) BoardCardView(key: ValueKey(r.id), row: r),
        ],
        if (board.next != null) _More(board: board),
      ],
    );
  }
}

class _Note extends StatelessWidget {
  const _Note(this.text);

  final String text;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.fromLTRB(20, 2, 20, 4),
        child: Text(text, style: TextStyle(fontSize: 12.5, color: Theme.of(context).colorScheme.outline)),
      );
}

class _Count extends StatelessWidget {
  const _Count(this.n, {this.warn = false});

  final int n;
  final bool warn;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    // In the tab's colour: on the selected pill and off it alike. Waiting for you, when something waits, in red.
    final fg = DefaultTextStyle.of(context).style.color ?? cs.onSurfaceVariant;
    final selected = fg == Theme.of(context).tabBarTheme.labelColor;
    final bg = warn && !selected ? cs.error : fg.withValues(alpha: 0.16);
    return Container(
      constraints: const BoxConstraints(minWidth: 20),
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
      decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(99)),
      child: Text('$n', textAlign: TextAlign.center, style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w700, color: warn && !selected ? cs.onError : fg)),
    );
  }
}

/// The board shows the most recently changed cards: the next page on request.
class _More extends ConsumerWidget {
  const _More({required this.board});

  final BoardData board;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    return Padding(
      padding: const EdgeInsets.all(12),
      child: Column(children: [
        Text(l.boardShowing(board.items?.length ?? 0), style: TextStyle(fontSize: 12.5, color: Theme.of(context).colorScheme.outline)),
        const SizedBox(height: 4),
        board.more
            ? const SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2))
            : OutlinedButton(onPressed: () => unawaited(ref.read(boardProvider.notifier).loadMore()), child: Text(l.boardLoadMore)),
      ]),
    );
  }
}
