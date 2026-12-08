import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/board.dart';
import '../core/tasks.dart';
import '../l10n/app_localizations.dart';
import '../state/board_state.dart';
import '../state/providers.dart';
import 'board_tab.dart';
import 'chat_page.dart';
import 'waiting_tab.dart';

void openAllTasks(BuildContext context, {String botId = ''}) {
  unawaited(Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => AllTasksPage(botId: botId))));
}

/// Every task (the panel's Tasks page): what needs you, what is moving, what finished lately; one bot's or all.
class AllTasksPage extends ConsumerStatefulWidget {
  const AllTasksPage({super.key, this.botId = ''});

  final String botId;

  @override
  ConsumerState<AllTasksPage> createState() => _AllTasksPageState();
}

class _AllTasksPageState extends ConsumerState<AllTasksPage> {
  late String _bot = widget.botId;
  int _doneShown = kDonePage;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final s = ref.watch(botsProvider.select((v) => v.shown));
    final data = ref.watch(tasksListProvider(_bot));
    final items = [for (final r in data.items ?? const <TicketRow>[]) if (_bot.isEmpty || r.botId == _bot) r];
    // The state's list of what needs you fills in when the page is not loaded yet, or is longer than a page.
    final attention = [for (final r in s?.attentionRows ?? const <TicketRow>[]) if ((_bot.isEmpty || r.botId == _bot) && !items.any((x) => x.id == r.id)) r];
    final all = [...items, ...attention]..sort((a, b) => b.updatedAt.compareTo(a.updatedAt));
    final groups = {for (final g in TaskGroup.values) g: [for (final r in all) if (taskGroupOf(r) == g) r]};
    final bots = s?.bots ?? const [];
    Widget header(String title, int n) => Padding(
          padding: const EdgeInsets.fromLTRB(16, 18, 16, 4),
          child: Text('$title  $n', style: Theme.of(context).textTheme.labelLarge?.copyWith(color: cs.onSurfaceVariant)),
        );
    Widget? body;
    if (data.items == null && all.isEmpty) {
      body = Center(child: data.failed ? Text(l.tasksUnavailable) : const CircularProgressIndicator());
    } else if (all.isEmpty) {
      final name = bots.where((b) => b.id == _bot).firstOrNull?.displayName ?? '';
      body = ListView(padding: const EdgeInsets.all(32), children: [
        Text(_bot.isEmpty ? l.tasksEmptyTitle : l.tasksEmptyBotTitle(name), textAlign: TextAlign.center, style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 16)),
        const SizedBox(height: 8),
        Text(l.tasksEmptyBody, textAlign: TextAlign.center, style: TextStyle(color: cs.onSurfaceVariant)),
      ]);
    }
    final done = groups[TaskGroup.done]!;
    return Scaffold(
      appBar: AppBar(
        title: Text(l.tasks),
        actions: [
          PopupMenuButton<String>(
            tooltip: l.filterBot,
            icon: const Icon(Icons.filter_list),
            initialValue: _bot,
            onSelected: (v) => setState(() => _bot = v),
            itemBuilder: (_) => [
              PopupMenuItem(value: '', child: Text(l.allBots)),
              for (final b in bots) PopupMenuItem(value: b.id, child: Text('${b.displayName} (@${b.handle})')),
            ],
          ),
        ],
      ),
      body: Column(children: [
        const LinkBanner(),
        Expanded(
          child: body ??
              RefreshIndicator(
                onRefresh: () => ref.read(tasksListProvider(_bot).notifier).reload(),
                child: ListView(padding: const EdgeInsets.only(bottom: 32), children: [
                  Padding(padding: const EdgeInsets.fromLTRB(16, 10, 16, 0), child: Text(l.tasksSub, style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant))),
                  for (final (g, title, empty) in [
                    (TaskGroup.needs, l.tasksNeeds, l.tasksNeedsEmpty),
                    (TaskGroup.progress, l.tasksProgress, l.tasksProgressEmpty),
                    (TaskGroup.done, l.tasksDone, l.tasksDoneEmpty),
                  ]) ...[
                    header(title, groups[g]!.length),
                    if (groups[g]!.isEmpty) Padding(padding: const EdgeInsets.fromLTRB(16, 2, 16, 4), child: Text(empty, style: TextStyle(color: cs.outline, fontSize: 13))),
                    for (final r in g == TaskGroup.done ? done.take(_doneShown) : groups[g]!) TaskRowView(key: ValueKey(r.id), row: r),
                    if (g == TaskGroup.done && done.length > _doneShown)
                      Center(child: TextButton(onPressed: () => setState(() => _doneShown += kDonePage), child: Text(l.showMore))),
                  ],
                ]),
              ),
        ),
      ]),
    );
  }
}
