import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/chat_logic.dart';
import '../core/display.dart';
import '../core/models.dart';
import '../core/timeline.dart';
import '../l10n/app_localizations.dart';
import '../state/chat_state.dart';
import '../state/providers.dart';
import 'asks.dart';
import 'avatar.dart';
import 'chat_widgets.dart';
import 'composer.dart';
import 'connect_error.dart';
import 'profile_page.dart';
import 'thread_page.dart';

/// Opens a bot's chat, optionally pre-filling the composer with [initialText] (NEVER auto-sends).
void openChat(BuildContext context, String botId, {String? initialText}) {
  unawaited(
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => ChatPage(botId: botId, initialText: initialText),
      ),
    ),
  );
}

/// Opens a thread of a bot's chat; [quote] is the message of it the next reply answers.
void openThread(BuildContext context, String botId, String rootId, {Message? quote}) {
  unawaited(Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => ThreadPage(botId: botId, rootId: rootId, quote: quote))));
}

/// A line over a page while the link is down: connecting again, or why it failed with a retry.
class LinkBanner extends ConsumerWidget {
  const LinkBanner({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final conn = ref.watch(connectionProvider);
    if (!conn.isLoading && !conn.hasError) return const SizedBox.shrink();
    final failed = conn.hasError && !conn.isLoading;
    return Material(
      color: failed ? cs.errorContainer : cs.surfaceContainerHighest,
      child: InkWell(
        onTap: failed ? () => unawaited(ref.read(connectionProvider.notifier).reconnect()) : null,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
          child: Row(children: [
            if (!failed) const SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 2)) else Icon(Icons.error_outline, size: 16, color: cs.onErrorContainer),
            const SizedBox(width: 10),
            Expanded(
              child: Text(
                failed ? connectErrorText(l, conn.error!) : l.connecting,
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(fontSize: 12.5, color: failed ? cs.onErrorContainer : cs.onSurfaceVariant),
              ),
            ),
            if (failed) Text(l.retry, style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w700, color: cs.onErrorContainer)),
          ]),
        ),
      ),
    );
  }
}

/// A chat with one bot: what was said, oldest at the top, with threads folded under their messages, what bots say to
/// each other at the team's level, the bot at work at the end, its questions, and the composer.
class ChatPage extends ConsumerStatefulWidget {
  const ChatPage({super.key, required this.botId, this.initialText});

  final String botId;
  final String? initialText;

  @override
  ConsumerState<ChatPage> createState() => _ChatPageState();
}

class _ChatPageState extends ConsumerState<ChatPage> {
  final _text = TextEditingController();
  bool _topicBusy = false;

  @override
  void initState() {
    super.initState();
    final initial = widget.initialText?.trim() ?? '';
    if (initial.isNotEmpty) {
      _text.text = initial;
      _text.selection = TextSelection.collapsed(offset: initial.length);
    }
  }

  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  String get botId => widget.botId;

  void _say(String text, {bool error = false}) {
    final cs = Theme.of(context).colorScheme;
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(text), backgroundColor: error ? cs.error : null));
  }

  Future<void> _newTopic(Bot bot) async {
    final l = AppLocalizations.of(context);
    setState(() => _topicBusy = true);
    final reason = await ref.read(chatProvider(botId).notifier).newTopic();
    if (!mounted) return;
    setState(() => _topicBusy = false);
    if (reason == null) {
      _say(l.newTopicDone(bot.displayName));
    } else {
      _say(reason.isNotEmpty ? reason : l.actionFailed, error: true);
    }
  }

  Future<bool> _send(String text, List<ChatImage> images, List<String> files) async {
    final l = AppLocalizations.of(context);
    final r = await ref.read(chatProvider(botId).notifier).send(text, images: images, files: files);
    if (!r.ok && mounted) _say(r.reason.isNotEmpty ? r.reason : l.sendFailed, error: true);
    return r.ok;
  }

  /// Reply on a message: its thread opens, answering it (a message inside a thread: that thread, quoting it).
  void _reply(Message m) {
    final root = threadOf(m);
    openThread(context, botId, root.isNotEmpty ? root : m.id, quote: root.isNotEmpty && root != m.id ? m : null);
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final view = ref.watch(botsProvider);
    final s = view.shown;
    final bot = s?.bot(botId);
    final chat = ref.watch(chatProvider(botId));
    final items = chat.items;
    final index = threadIndex(items ?? const [], chat.threads);
    final rows = items == null ? const <ChatRow>[] : chatRows(items, fold: index, quoteOf: (m, prev) => chatQuote(m, prev, index));
    final running = bot?.running ?? false;
    final work = chatWork(index, botId, s?.taskLive.keys.toSet() ?? const {});
    final working = running || work.answering || work.ownTask.isNotEmpty;
    final actions = RowActions(
      onReply: _reply,
      onQuoteTap: (m) => openThread(context, botId, threadOf(m).isNotEmpty ? threadOf(m) : m.id),
      onRetry: (m) => unawaited(ref.read(chatProvider(botId).notifier).retry(m)),
    );
    final api = ref.watch(currentLinkProvider)?.api;
    Widget body;
    if (items == null) {
      body = chat.failed
          ? Center(
              child: Column(mainAxisSize: MainAxisSize.min, children: [
                Text(l.chatFailed),
                const SizedBox(height: 8),
                TextButton(onPressed: () => unawaited(ref.read(chatProvider(botId).notifier).reload()), child: Text(l.retry)),
              ]),
            )
          : const Center(child: CircularProgressIndicator());
    } else if (rows.isEmpty && !working) {
      body = bot == null ? const SizedBox.shrink() : _ChatEmpty(bot: bot, primary: bot.isDispatcher || bot.id == s?.primaryId, onPick: (t) => _text.text = t);
    } else {
      final extra = working ? 1 : 0;
      body = ListView.builder(
        reverse: true,
        keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
        padding: const EdgeInsets.fromLTRB(12, 8, 12, 12),
        itemCount: rows.length + extra,
        itemBuilder: (context, i) {
          if (working && i == 0) {
            return WorkingRow(
              key: const ValueKey('working'),
              bot: bot,
              activity: running ? bot?.activity : s?.taskLive[work.ownTask]?.activity,
            );
          }
          final r = rows[rows.length - 1 - (i - extra)];
          return ChatRowView(
            key: switch (r) {
              MessageRow() => ValueKey('m${r.m.id}'),
              ThreadBarRow() => ValueKey('t${r.m.id}'),
              _ => null,
            },
            row: r,
            botId: botId,
            actions: actions,
            onOpenThread: (root) => openThread(context, botId, root),
          );
        },
      );
    }
    // A chat reads on white, as messages do.
    final paper = Theme.of(context).colorScheme.surfaceContainerLowest;
    return Scaffold(
      backgroundColor: paper,
      appBar: AppBar(
        backgroundColor: paper,
        shape: Border(bottom: BorderSide(color: Theme.of(context).colorScheme.outlineVariant, width: 0.5)),
        titleSpacing: 0,
        title: bot == null
            ? null
            // Tapping who it is opens the bot's profile, as a chat app's header does.
            : InkWell(
                key: const ValueKey('chat-header'),
                borderRadius: BorderRadius.circular(10),
                onTap: () => openProfile(context, bot.id),
                child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: 4),
                  child: Row(children: [
                    BotAvatarView(bot: bot, api: api, size: 34),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                        Text(bot.displayName, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
                        Text(
                          bot.activity != null ? activityLine(l, bot.activity!) : '@${bot.handle}',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(fontSize: 12, color: bot.running ? cs.primary : cs.outline),
                        ),
                      ]),
                    ),
                  ]),
                ),
              ),
        actions: [
          IconButton(
            tooltip: l.newTopic,
            icon: _topicBusy ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2)) : const Icon(Icons.add_comment_outlined),
            onPressed: bot == null || running || _topicBusy || bot.sessionId.isEmpty ? null : () => unawaited(_newTopic(bot)),
          ),
        ],
      ),
      body: Column(children: [
        const LinkBanner(),
        Expanded(child: body),
        if (bot != null) AskCards(sessionId: bot.sessionId),
        Composer(
          controller: _text,
          placeholder: l.composer(bot?.handle ?? ''),
          filesScope: 'bot=${Uri.encodeQueryComponent(botId)}',
          onSend: _send,
        ),
      ]),
    );
  }
}

/// A first chat: the bot's bio and three opening messages to start from.
class _ChatEmpty extends ConsumerWidget {
  const _ChatEmpty({required this.bot, required this.primary, required this.onPick});

  final Bot bot;
  final bool primary;
  final void Function(String text) onPick;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final picks = primary ? [l.suggestP1, l.suggestP2, l.suggestP3] : [l.suggestB1, l.suggestB2, l.suggestB3];
    return ListView(
      keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
      padding: const EdgeInsets.fromLTRB(20, 40, 20, 20),
      children: [
        Center(child: BotAvatarView(bot: bot, api: ref.watch(currentLinkProvider)?.api, size: 56)),
        const SizedBox(height: 12),
        Text(l.chatEmptyTitle(bot.displayName), textAlign: TextAlign.center, style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 16)),
        const SizedBox(height: 6),
        Text(bot.bio.isNotEmpty ? bot.bio : l.chatEmptyBody, textAlign: TextAlign.center, style: TextStyle(fontSize: 13.5, color: cs.onSurfaceVariant, height: 1.5)),
        const SizedBox(height: 16),
        for (final p in picks)
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: OutlinedButton(
              style: OutlinedButton.styleFrom(alignment: Alignment.centerLeft, padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12)),
              onPressed: () => onPick(p),
              child: Text(p, style: const TextStyle(fontSize: 13.5)),
            ),
          ),
      ],
    );
  }
}
