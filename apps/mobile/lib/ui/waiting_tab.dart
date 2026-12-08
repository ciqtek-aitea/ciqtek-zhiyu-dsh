import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/display.dart';
import '../core/tasks.dart';
import '../l10n/app_localizations.dart';
import '../state/providers.dart';
import 'asks.dart';
import 'avatar.dart';
import 'chat_widgets.dart';
import 'theme.dart';

/// What waits for the person: questions and approvals (answered here), then the tasks that need them (failed, stuck,
/// waiting on an answer), each with what the panel offers for it.
class WaitingTab extends ConsumerWidget {
  const WaitingTab({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final s = ref.watch(botsProvider.select((v) => v.shown));
    if (s == null) return const Center(child: CircularProgressIndicator());
    final asks = s.askList;
    final rows = s.attentionRows;
    Widget header(String text) => GroupHeader(text);
    return RefreshIndicator(
      onRefresh: () => ref.read(botsProvider.notifier).refreshState(),
      child: asks.isEmpty && rows.isEmpty
          ? ListView(physics: const AlwaysScrollableScrollPhysics(), children: [
              const SizedBox(height: 140),
              Center(
                child: Container(
                  width: 72,
                  height: 72,
                  decoration: BoxDecoration(color: okColor(context).withValues(alpha: 0.12), shape: BoxShape.circle),
                  child: Icon(Icons.check_rounded, size: 36, color: okColor(context)),
                ),
              ),
              const SizedBox(height: 16),
              Text(l.needsYouEmpty, textAlign: TextAlign.center, style: TextStyle(fontSize: 15, color: cs.onSurfaceVariant)),
            ])
          : ListView(
              physics: const AlwaysScrollableScrollPhysics(),
              padding: const EdgeInsets.only(bottom: 24),
              children: [
                if (asks.isNotEmpty) header(l.asksSection),
                for (final a in asks) Padding(padding: const EdgeInsets.symmetric(horizontal: 16), child: AskCard(key: ValueKey(a.id), ask: a, showTask: true)),
                if (rows.isNotEmpty) ...[
                  header(l.tasksNeeds),
                  Group(indent: 64, children: [for (final r in rows) TaskRowView(row: r)]),
                ],
              ],
            ),
    );
  }
}

/// Asks before stopping or closing a task, as the panel does. True when the person agreed.
Future<bool> confirmTaskAction(BuildContext context, String action, String title, String botName) async {
  final l = AppLocalizations.of(context);
  final stop = action == 'stop';
  final ok = await showDialog<bool>(
    context: context,
    builder: (dialog) => AlertDialog(
      title: Text(stop ? l.taskStopTitle(title) : l.taskCloseTitle(title)),
      content: Text(stop ? l.taskStopBody(botName) : l.taskCloseBody(botName)),
      actions: [
        TextButton(onPressed: () => Navigator.pop(dialog, false), child: Text(l.cancel)),
        FilledButton(
          style: stop ? FilledButton.styleFrom(backgroundColor: Theme.of(dialog).colorScheme.error) : null,
          onPressed: () => Navigator.pop(dialog, true),
          child: Text(stop ? l.taskStop : l.taskClose),
        ),
      ],
    ),
  );
  return ok ?? false;
}

/// Retries, stops or closes a task (`tickets/<id>/<action>`), asking first for a stop or a close, and says how it went.
Future<void> runTaskAction(BuildContext context, WidgetRef ref, TicketRow row, String action) async {
  final l = AppLocalizations.of(context);
  final messenger = ScaffoldMessenger.maybeOf(context);
  final cs = Theme.of(context).colorScheme;
  final name = ref.read(botsProvider).state?.bot(row.botId)?.displayName ?? row.botId;
  if (action != 'retry' && !await confirmTaskAction(context, action, taskTitle(l, row.title), name)) return;
  final reason = await ref.read(botsProvider.notifier).act('tickets/${Uri.encodeComponent(row.id)}/$action', const {});
  final done = switch (action) {
    'retry' => l.taskDidRetry,
    'stop' => l.taskDidStop,
    _ => l.taskDidClose,
  };
  messenger?.showSnackBar(SnackBar(
    content: Text(reason == null ? done : (reason.isNotEmpty ? reason : l.actionFailed)),
    backgroundColor: reason == null ? null : cs.error,
  ));
}

/// One task in a list: its bot, title and stage, who asked and when, then its last report or what it does now; a
/// tap opens it, the menu retries, stops or closes it.
class TaskRowView extends ConsumerWidget {
  const TaskRowView({super.key, required this.row, this.compact = false});

  final TicketRow row;
  final bool compact;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final s = ref.watch(botsProvider.select((v) => v.shown));
    final bot = s?.bot(row.botId);
    final live = s?.taskLive[row.id]?.activity ?? row.activity;
    final requester = row.requesterBot.isEmpty ? l.askedByYou : l.askedBy(s?.bot(row.requesterBot)?.displayName ?? row.requesterBot);
    final meta = [bot?.displayName ?? row.botId, requester, fmtAgo(context, row.updatedAt)].where((x) => x.isNotEmpty).join(' · ');
    final last = live != null ? activityLine(l, live) : row.lastReportPreview;
    final actions = <(String, String)>[
      if (row.canRetry) ('retry', l.taskRetry),
      if (row.open) ('close', l.taskClose),
      if (row.open) ('stop', l.taskStop),
    ];
    return InkWell(
      onTap: () => openTask(context, row.id),
      child: Padding(
        padding: EdgeInsets.fromLTRB(16, compact ? 6 : 10, 4, compact ? 6 : 10),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (bot != null) Padding(padding: const EdgeInsets.only(top: 2), child: BotAvatarView(bot: bot, api: ref.watch(currentLinkProvider)?.api, size: compact ? 24 : 36)),
            const SizedBox(width: 12),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                // The chip takes at most half the line, so a long label cannot push the title out.
                LayoutBuilder(
                  builder: (context, c) => Row(children: [
                    Expanded(child: Text(taskTitle(l, row.title), maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 14.5))),
                    const SizedBox(width: 6),
                    ConstrainedBox(constraints: BoxConstraints(maxWidth: c.maxWidth / 2), child: TaskChip(row)),
                  ]),
                ),
                if (!compact) Padding(padding: const EdgeInsets.only(top: 2), child: Text(meta, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12, color: cs.outline))),
                if (last.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(top: 3),
                    child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      if (live == null && row.lastReportStatus.isNotEmpty) ...[ReportChip(row.lastReportStatus), const SizedBox(width: 6)],
                      Expanded(
                        child: Text(last, maxLines: compact ? 1 : 2, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 13, color: live != null ? cs.primary : cs.onSurfaceVariant)),
                      ),
                    ]),
                  ),
              ]),
            ),
            if (actions.isNotEmpty && !compact)
              PopupMenuButton<String>(
                tooltip: l.more,
                icon: Icon(Icons.more_vert, color: cs.outline),
                onSelected: (a) => unawaited(runTaskAction(context, ref, row, a)),
                itemBuilder: (_) => [for (final (a, label) in actions) PopupMenuItem(value: a, child: Text(label))],
              )
            else
              const SizedBox(width: 12),
          ],
        ),
      ),
    );
  }
}
