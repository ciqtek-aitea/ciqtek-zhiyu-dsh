import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/display.dart';
import '../core/models.dart';
import '../l10n/app_localizations.dart';
import '../state/providers.dart';
import '../transport/link.dart';
import 'avatar.dart';
import 'chat_page.dart';
import 'theme.dart';

/// The bots of the computer in use, grouped by team as in the panel's rail, with what each does now. A tap opens a
/// bot's chat.
class BotsPage extends ConsumerWidget {
  const BotsPage({super.key, required this.link});

  final Link link;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final s = ref.watch(botsProvider).shown;
    if (s == null) return const Center(child: CircularProgressIndicator());
    final lang = Localizations.localeOf(context).languageCode == 'zh' ? 'zh' : 'en';
    final groups = groupByTeam(s);
    final children = <Widget>[];
    if (s.bots.isEmpty) {
      children.add(Padding(padding: const EdgeInsets.all(32), child: Center(child: Text(l.noBots))));
    } else if (groups == null) {
      children.add(const SizedBox(height: 8));
      children.add(Group(indent: 76, children: [for (final b in s.bots) BotTile(bot: b, api: link.api)]));
    } else {
      for (final g in groups) {
        children.add(_GroupHeader(group: g, lang: lang));
        children.add(Group(indent: 76, children: [for (final b in g.bots) BotTile(bot: b, api: link.api)]));
      }
    }
    children.add(Padding(
      padding: const EdgeInsets.fromLTRB(16, 20, 16, 32),
      child: Text(
        l.botsVersion(link.hello.botsVersion.isNotEmpty ? link.hello.botsVersion : s.botsVersion, link.hello.hostName),
        textAlign: TextAlign.center,
        style: Theme.of(context).textTheme.bodySmall?.copyWith(color: Theme.of(context).colorScheme.outline),
      ),
    ));
    return RefreshIndicator(
      onRefresh: () => ref.read(botsProvider.notifier).refreshState(),
      child: ListView(physics: const AlwaysScrollableScrollPhysics(), children: children),
    );
  }
}

class _GroupHeader extends StatelessWidget {
  const _GroupHeader({required this.group, required this.lang});

  final BotGroup group;
  final String lang;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final label = group.isDesk ? l.dispatcher : (group.isOther ? l.otherBots : (group.team?.name(lang) ?? group.id));
    final color = group.team == null ? null : colorOf(group.team!.color, theme.colorScheme.outline);
    return Padding(
      padding: const EdgeInsets.fromLTRB(32, 20, 24, 6),
      child: Row(
        children: [
          if (color != null) ...[
            Container(width: 8, height: 8, decoration: BoxDecoration(color: color, shape: BoxShape.circle)),
            const SizedBox(width: 8),
          ],
          Expanded(
            child: Text(label, style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: theme.colorScheme.onSurfaceVariant)),
          ),
        ],
      ),
    );
  }
}

/// One bot: avatar with its status, name (and the lead tag), handle, what it does now, questions waiting.
class BotTile extends StatelessWidget {
  const BotTile({super.key, required this.bot, required this.api});

  final Bot bot;
  final BotsApi api;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final statusColor = switch (bot.status) {
      'offline' => scheme.outline,
      _ when bot.running => Colors.green,
      _ => scheme.outlineVariant,
    };
    final statusText = switch (bot.status) {
      'offline' => l.statusOffline,
      _ when bot.running => l.statusRunning,
      _ => l.statusIdle,
    };
    final line = bot.activity != null
        ? activityLine(l, bot.activity!)
        : bot.avatarPending
            ? l.avatarDrawing
            : (bot.bio.isNotEmpty ? bot.bio : statusText);
    return ListTile(
      onTap: () => openChat(context, bot.id),
      contentPadding: const EdgeInsets.only(left: 16, right: 12),
      minVerticalPadding: 12,
      horizontalTitleGap: 14,
      leading: Stack(
        clipBehavior: Clip.none,
        children: [
          BotAvatarView(bot: bot, api: api, size: 46),
          Positioned(
            right: -1,
            bottom: -1,
            child: Semantics(
              label: statusText,
              child: Container(
                width: 13,
                height: 13,
                decoration: BoxDecoration(color: statusColor, shape: BoxShape.circle, border: Border.all(color: scheme.surfaceContainerLowest, width: 2.5)),
              ),
            ),
          ),
        ],
      ),
      title: Row(
        children: [
          Flexible(child: Text(bot.name.isNotEmpty ? bot.name : '@${bot.handle}', overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600))),
          if (bot.lead) ...[
            const SizedBox(width: 6),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
              decoration: BoxDecoration(color: scheme.primaryContainer, borderRadius: BorderRadius.circular(99)),
              child: Text(l.teamLead, style: theme.textTheme.labelSmall?.copyWith(color: scheme.onPrimaryContainer, fontWeight: FontWeight.w600)),
            ),
          ],
          const SizedBox(width: 6),
          Flexible(
            child: Text('@${bot.handle}', overflow: TextOverflow.ellipsis, style: theme.textTheme.bodySmall?.copyWith(color: scheme.outline)),
          ),
        ],
      ),
      subtitle: Padding(
        padding: const EdgeInsets.only(top: 2),
        child: Text(
          line,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: TextStyle(fontSize: 13.5, color: bot.running ? scheme.primary : scheme.onSurfaceVariant),
        ),
      ),
      trailing: bot.asking > 0
          ? Tooltip(
              message: l.askingBadge(bot.asking),
              child: Badge.count(count: bot.asking, backgroundColor: scheme.error),
            )
          : Icon(Icons.chevron_right_rounded, color: scheme.outlineVariant),
    );
  }
}
