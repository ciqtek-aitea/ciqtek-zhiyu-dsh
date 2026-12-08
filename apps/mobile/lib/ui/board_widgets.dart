import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/board.dart';
import '../l10n/app_localizations.dart';
import '../state/board_state.dart';
import '../state/providers.dart';
import 'card_page.dart';
import 'chat_widgets.dart';

/// A card's status in the panel's words.
String needStatusLabel(AppLocalizations l, String status) => switch (status) {
      'todo' => l.needStatusTodo,
      'waiting' => l.needStatusWaiting,
      'failed' => l.needStatusFailed,
      'done' => l.needStatusDone,
      'stopped' => l.needStatusStopped,
      _ => l.needStatusWorking,
    };

/// A card's status color, as the panel's `NEED_COLOR`.
Color needColor(BuildContext context, String status) {
  final cs = Theme.of(context).colorScheme;
  return switch (status) {
    'waiting' => warnColor(context),
    'working' => okColor(context),
    'failed' => cs.error,
    'done' => cs.primary,
    _ => cs.outline,
  };
}

/// A column's title in the panel's words.
String columnLabel(AppLocalizations l, BoardColumn c) => switch (c) {
      BoardColumn.todo => l.boardTodo,
      BoardColumn.working => l.needsWorking,
      BoardColumn.needs => l.needsYou,
      BoardColumn.done => l.needsDone,
    };

/// What a column says when it has nothing.
String columnEmpty(AppLocalizations l, BoardColumn c) => switch (c) {
      BoardColumn.todo => l.boardTodoEmpty,
      BoardColumn.working => l.needsWorkingEmpty,
      BoardColumn.needs => l.needsYouEmpty,
      BoardColumn.done => l.needsDoneEmpty,
    };

/// A card's status as a badge; one in progress with several tasks says how many are done.
class NeedChip extends StatelessWidget {
  const NeedChip(this.row, {super.key});

  final NeedRow row;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final label = row.status == 'working' && row.total > 1 ? l.needWorkingOf(row.done, row.total) : needStatusLabel(l, row.status);
    return Tag(label, color: needColor(context, row.status), dot: row.status == 'working');
  }
}

/// A card's reference (`OPC-12`), in the brand's colour.
class CardRefChip extends StatelessWidget {
  const CardRefChip(this.text, {super.key});

  final String text;

  @override
  Widget build(BuildContext context) {
    if (text.isEmpty) return const SizedBox.shrink();
    final cs = Theme.of(context).colorScheme;
    return Text(text, style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: cs.primary, fontFeatures: const [FontFeature.tabularFigures()]));
  }
}

/// Opens a card's page.
void openCard(BuildContext context, String id) {
  unawaited(Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => CardPage(needRef: id))));
}

/// One card on the board: its reference and title, how far it got, who works on it, the latest word. A tap opens it;
/// a long press offers what dragging it does in the panel (start it, mark it done) and archiving.
class BoardCardView extends ConsumerWidget {
  const BoardCardView({super.key, required this.row, this.trailing});

  final NeedRow row;
  final Widget? trailing;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final latest = row.latest;
    final when = row.status == 'done' && row.endedAt > 0 ? l.needDelivered(fmtAgo(context, row.endedAt)) : fmtAgo(context, row.updatedAt);
    final chip = row.status == 'waiting' || row.status == 'failed' || (row.status == 'working' && row.total > 1);
    final s = ref.watch(botsProvider.select((v) => v.shown));
    final faint = TextStyle(fontSize: 12, color: cs.outline);
    final progress = row.status == 'working' && row.total > 1;
    final head = row.ref.isNotEmpty || chip || row.links.isNotEmpty;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 5),
      child: Material(
        color: cs.surfaceContainerLowest,
        borderRadius: BorderRadius.circular(16),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: () => openCard(context, row.id),
          onLongPress: () => unawaited(showCardActions(context, ref, row)),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              // Its reference and state over the title, when it has them; the time at the top right either way.
              if (head) ...[
                Row(children: [
                  if (row.ref.isNotEmpty) ...[CardRefChip(row.ref), const SizedBox(width: 8)],
                  if (chip) ...[NeedChip(row), const SizedBox(width: 6)],
                  for (final link in row.links) ...[Text(link.ref, style: TextStyle(fontSize: 11.5, color: cs.primary)), const SizedBox(width: 6)],
                  const Spacer(),
                  Text(when, style: faint, maxLines: 1, overflow: TextOverflow.ellipsis),
                ]),
                const SizedBox(height: 6),
              ],
              Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Expanded(
                  child: Text(taskTitle(l, row.title), maxLines: 2, overflow: TextOverflow.ellipsis, style: TextStyle(fontWeight: FontWeight.w600, fontSize: 15.5, height: 1.35, color: cs.onSurface)),
                ),
                if (!head) Padding(padding: const EdgeInsets.only(left: 8, top: 2), child: Text(when, style: faint, maxLines: 1)),
              ]),
              if (latest != null)
                Padding(
                  padding: const EdgeInsets.only(top: 6),
                  child: Row(children: [
                    // A delivered card says "done" by its column.
                    if (row.status != 'done') ...[ReportChip(latest.status), const SizedBox(width: 6)],
                    Expanded(child: Text(latest.preview, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 13, color: cs.onSurfaceVariant))),
                  ]),
                ),
              if (row.failed > 0 && row.status != 'failed')
                Padding(padding: const EdgeInsets.only(top: 4), child: Text(l.needSomeFailed(row.failed), style: TextStyle(fontSize: 12.5, color: cs.error))),
              if (row.stalled > 0 && row.status == 'working')
                Padding(padding: const EdgeInsets.only(top: 4), child: Text(l.needSomeStalled(row.stalled), style: TextStyle(fontSize: 12.5, color: warnColor(context)))),
              // A card in To do that waits for others: which, and whether it will start by itself.
              if (row.status == 'todo' && row.after.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(top: 5),
                  child: Row(children: [
                    Icon(Icons.subdirectory_arrow_right_rounded, size: 15, color: row.afterError.isNotEmpty || row.afterStuck ? warnColor(context) : cs.outline),
                    const SizedBox(width: 4),
                    Expanded(
                      child: Text(
                        row.afterError.isNotEmpty
                            ? l.afterFailed(row.afterError)
                            : row.afterStuck
                                ? l.afterStuck(row.after.where((a) => a.stuck).map((a) => a.ref.isNotEmpty ? a.ref : a.title).join(', '))
                                : l.afterWaiting(row.after.map((a) => a.ref.isNotEmpty ? a.ref : a.title).join(', ')),
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 12.5, color: row.afterError.isNotEmpty || row.afterStuck ? warnColor(context) : cs.outline),
                      ),
                    ),
                  ]),
                ),
              if (progress)
                Padding(
                  padding: const EdgeInsets.only(top: 10),
                  child: ClipRRect(
                    borderRadius: BorderRadius.circular(99),
                    child: LinearProgressIndicator(value: row.done / row.total, minHeight: 4, color: okColor(context)),
                  ),
                ),
              if (row.bots.isNotEmpty || trailing != null) ...[
                const SizedBox(height: 10),
                Row(children: [
                  for (final b in row.bots.take(4))
                    Padding(padding: const EdgeInsets.only(right: 4), child: PartyAvatar(party: partyOf(l, s, b), size: 20)),
                  const Spacer(),
                  ?trailing,
                ]),
              ],
            ]),
          ),
        ),
      ),
    );
  }
}

/// Asks before marking an open card done, as the panel does. True when the person agreed.
Future<bool> confirmCardDone(BuildContext context, NeedRow row) async {
  final l = AppLocalizations.of(context);
  final ok = await showDialog<bool>(
    context: context,
    builder: (d) => AlertDialog(
      title: Text(l.cardDoneTitle(row.title)),
      content: Text(l.cardDoneBody),
      actions: [
        TextButton(onPressed: () => Navigator.pop(d, false), child: Text(l.cancel)),
        FilledButton(onPressed: () => Navigator.pop(d, true), child: Text(l.cardMarkDone)),
      ],
    ),
  );
  return ok ?? false;
}

/// Says how a card action went: [okText], else the Host's reason.
void sayRefusal(BuildContext context, Refusal? r, String okText) {
  final l = AppLocalizations.of(context);
  final cs = Theme.of(context).colorScheme;
  final text = r == null ? okText : (r == kNeedsNewerBots ? l.needMergeUnsupported : (r.isNotEmpty ? r : l.actionFailed));
  // The latest outcome replaces one still on screen, instead of queueing behind it.
  ScaffoldMessenger.maybeOf(context)
    ?..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(text), backgroundColor: r == null ? null : cs.error));
}

/// What a long press on a board card offers: what dragging it to a column does in the panel (start a card in To do or
/// a dropped one; mark one done), and archiving or restoring it.
Future<void> showCardActions(BuildContext context, WidgetRef ref, NeedRow row) async {
  final l = AppLocalizations.of(context);
  final actions = <(String, IconData, String)>[
    if (row.startable && !row.archived) ('start', Icons.play_arrow, l.cardStart),
    if (row.status != 'done' && row.status != 'stopped' && !row.archived) ('done', Icons.check, l.cardMarkDone),
    if (row.archivable && !row.archived) ('archive', Icons.inventory_2_outlined, l.cardArchive),
    if (row.archived) ('unarchive', Icons.unarchive_outlined, l.cardRestore),
  ];
  final picked = await showModalBottomSheet<String>(
    context: context,
    showDragHandle: true,
    builder: (sheet) => SafeArea(
      child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(20, 0, 20, 8),
          child: Text(row.label, maxLines: 2, overflow: TextOverflow.ellipsis, style: const TextStyle(fontWeight: FontWeight.w600)),
        ),
        ListTile(leading: const Icon(Icons.open_in_new), title: Text(l.cardActions), onTap: () => Navigator.pop(sheet, 'open')),
        for (final (a, icon, label) in actions) ListTile(leading: Icon(icon), title: Text(label), onTap: () => Navigator.pop(sheet, a)),
      ]),
    ),
  );
  if (picked == null || !context.mounted) return;
  if (picked == 'open') return openCard(context, row.id);
  if (picked == 'done' && row.open && !await confirmCardDone(context, row)) return;
  if (!context.mounted) return;
  final r = await ref.read(boardProvider.notifier).act(row, picked);
  if (!context.mounted) return;
  sayRefusal(context, r, switch (picked) {
    'start' => l.cardStarted,
    'unarchive' => l.cardRestored,
    'archive' => l.cardArchivedToast,
    _ => l.cardMarkedDone,
  });
}
