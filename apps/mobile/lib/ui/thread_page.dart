import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/chat_logic.dart';
import '../core/timeline.dart';
import '../l10n/app_localizations.dart';
import '../state/chat_state.dart';
import '../state/providers.dart';
import 'chat_page.dart';
import 'chat_widgets.dart';
import 'composer.dart';
import 'waiting_tab.dart';

/// One thread of a bot's chat (the panel's `ThreadPane`): its root on top, the replies under it, its tasks while they
/// run, and a composer whose messages go into this thread, answering its root or one of its messages. Its new replies
/// count as read while it is open.
class ThreadPage extends ConsumerStatefulWidget {
  const ThreadPage({super.key, required this.botId, required this.rootId, this.quote});

  final String botId;
  final String rootId;
  final Message? quote;

  @override
  ConsumerState<ThreadPage> createState() => _ThreadPageState();
}

class _ThreadPageState extends ConsumerState<ThreadPage> {
  final _text = TextEditingController();
  late Message? _quote = widget.quote;

  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  (String, String) get _key => (widget.botId, widget.rootId);

  Future<bool> _send(String text, List<ChatImage> images, List<String> files) async {
    final l = AppLocalizations.of(context);
    final replyTo = _quote?.id ?? widget.rootId;
    setState(() => _quote = null);
    final r = await ref.read(chatProvider(widget.botId).notifier).send(text, replyTo: replyTo, root: widget.rootId, images: images, files: files);
    if (!mounted) return r.ok;
    if (!r.ok) {
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(r.reason.isNotEmpty ? r.reason : l.sendFailed), backgroundColor: Theme.of(context).colorScheme.error));
    }
    unawaited(ref.read(threadProvider(_key).notifier).reload());
    return r.ok;
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final rootId = widget.rootId;
    final chat = ref.watch(chatProvider(widget.botId));
    final thread = ref.watch(threadProvider(_key));
    final base = threadIndex(chat.items ?? const [], chat.threads);
    final known = base.roots[rootId];
    final fromBase = <Message>[?base.byId[rootId], ...?known?.replies];
    final listed = thread.listed != null && thread.listed!.isNotEmpty ? thread.listed! : fromBase;
    final list = mergeLocal(mergeLocal(listed, fromBase), chat.local);
    final root = list.where((m) => m.id == rootId).firstOrNull ?? base.byId[rootId];
    final seen = <String>{};
    final replies = list.where((m) => inThread(m, rootId) && seen.add(m.id)).toList()..sort((a, b) => a.at.compareTo(b.at));
    final summary = thread.listed != null ? thread.summary : known?.summary;
    final facts = threadFacts(ThreadRoot(null, summary));
    final count = replies.where((m) => !isTraffic(m)).length;
    // Open and loaded: its new replies are read.
    if (thread.listed != null && (thread.summary?.unread ?? 0) > 0) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) unawaited(ref.read(threadProvider(_key).notifier).markSeen());
      });
    }
    final actions = RowActions(
      onReply: (m) => setState(() => _quote = m.id == rootId ? null : m),
      onRetry: (m) => unawaited(ref.read(chatProvider(widget.botId).notifier).retry(m)),
    );
    final rows = <Widget>[
      if (facts.tickets.isNotEmpty)
        Card(
          margin: const EdgeInsets.only(bottom: 8),
          elevation: 0,
          color: cs.surfaceContainerLow,
          child: Column(children: [for (final r in facts.tickets) TaskRowView(row: r, compact: true)]),
        ),
      if (root != null)
        for (final r in chatRows([root])) ChatRowView(row: r, botId: widget.botId, actions: actions),
      Padding(
        padding: const EdgeInsets.symmetric(vertical: 12),
        child: count == 0
            ? Column(children: [
                Divider(color: cs.outlineVariant, height: 1),
                const SizedBox(height: 10),
                Text(l.threadEmpty, textAlign: TextAlign.center, style: TextStyle(fontSize: 12.5, color: cs.outline)),
              ])
            : Row(children: [
                Expanded(child: Divider(color: cs.outlineVariant, height: 1)),
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 10),
                  child: Text(count == 1 ? l.threadReplyOne : l.threadReplies(count), style: TextStyle(fontSize: 12, color: cs.outline)),
                ),
                Expanded(child: Divider(color: cs.outlineVariant, height: 1)),
              ]),
      ),
      for (final (i, r) in chatRows(replies, quoteOf: (m, _) => threadQuote(m, rootId, list), movedIn: (m) => m.movedTo == rootId && m.id != rootId).indexed)
        // The replies' first day goes without saying when it is the root's.
        if (!(i == 0 && r is DayRow && root != null && sameDay(r.at, root.at))) ChatRowView(row: r, botId: widget.botId, actions: actions),
      if (facts.running) WorkingRow(label: l.threadRunning, bot: ref.watch(botsProvider.select((v) => v.state?.bot(widget.botId)))),
    ];
    // A chat reads on white, as messages do.
    final paper = Theme.of(context).colorScheme.surfaceContainerLowest;
    return Scaffold(
      backgroundColor: paper,
      appBar: AppBar(
        backgroundColor: paper,
        shape: Border(bottom: BorderSide(color: Theme.of(context).colorScheme.outlineVariant, width: 0.5)),
        title: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(l.threadWord, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
          if (root != null) Text(excerpt(root.text, 80), maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12, color: cs.outline)),
        ]),
      ),
      body: Column(children: [
        const LinkBanner(),
        Expanded(
          child: thread.listed == null && root == null
              ? Center(child: thread.failed ? Text(l.chatFailed) : const CircularProgressIndicator())
              : ListView(reverse: true, keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag, padding: const EdgeInsets.fromLTRB(12, 8, 12, 12), children: rows.reversed.toList()),
        ),
        Composer(
          controller: _text,
          placeholder: l.threadComposer,
          filesScope: 'bot=${Uri.encodeQueryComponent(widget.botId)}',
          quote: _quote,
          onCancelQuote: () => setState(() => _quote = null),
          onSend: _send,
        ),
      ]),
    );
  }
}
