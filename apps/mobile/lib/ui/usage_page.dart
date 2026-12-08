// Usage, as the panel's Usage page: tokens and estimated costs over a window, by bot, model, kind of work, scheduled
// task and task.

import 'dart:async';
import 'dart:math' as math;

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart';
import 'package:material_ui/material_ui.dart';

import '../core/manage.dart';
import '../core/models.dart';
import '../l10n/app_localizations.dart';
import '../state/manage_state.dart';
import '../state/providers.dart';
import 'avatar.dart';
import 'chat_widgets.dart';
import 'manage_widgets.dart';
import 'profile_page.dart' show fmtTokens;
import 'task_page.dart' show fmtCost;
import 'theme.dart';

const kRanges = ['today', '7d', '30d', '90d', 'all'];

String _path(String range) => 'usage?range=$range&${tzQuery()}';

final usageProvider = FutureProvider.autoDispose.family<UsageReport, String>((ref, range) async => UsageReport.parse(await ref.watch(readProvider(_path(range)).future)));

String rangeLabel(AppLocalizations l, String r) => switch (r) {
      'today' => l.rangeToday,
      '7d' => l.range7d,
      '30d' => l.range30d,
      '90d' => l.range90d,
      _ => l.rangeAll,
    };

String workLabel(AppLocalizations l, String kind) => switch (kind) {
      'memory' => l.workMemory,
      'compaction' => l.workCompaction,
      'dream' => l.workDream,
      _ => l.workChat,
    };

class UsagePage extends ConsumerStatefulWidget {
  const UsagePage({super.key});

  @override
  ConsumerState<UsagePage> createState() => _UsagePageState();
}

class _UsagePageState extends ConsumerState<UsagePage> {
  String _range = '7d';

  Future<void> _refresh() async {
    ref.invalidate(readProvider(_path(_range)));
    try {
      await ref.read(usageProvider(_range).future);
    } catch (_) {}
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final value = ref.watch(usageProvider(_range));
    return Scaffold(
      appBar: AppBar(title: Text(l.usage)),
      body: Column(children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
          child: SizedBox(
            width: double.infinity,
            child: SegmentedButton<String>(
              showSelectedIcon: false,
              style: SegmentedButton.styleFrom(visualDensity: VisualDensity.compact, padding: EdgeInsets.zero),
              segments: [for (final r in kRanges) ButtonSegment(value: r, label: Text(rangeLabel(l, r), maxLines: 1))],
              selected: {_range},
              onSelectionChanged: (v) => setState(() => _range = v.first),
            ),
          ),
        ),
        Expanded(
          child: AsyncBody(
            value: value,
            onRetry: () => unawaited(_refresh()),
            data: (r) => _Report(report: r, range: _range, onRefresh: _refresh),
          ),
        ),
      ]),
    );
  }
}

class _Report extends ConsumerWidget {
  const _Report({required this.report, required this.range, required this.onRefresh});

  final UsageReport report;
  final String range;
  final Future<void> Function() onRefresh;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final s = ref.watch(botsProvider.select((v) => v.state));
    final api = ref.watch(currentLinkProvider)?.api;
    final r = report;
    final t = r.totals;
    String delta() {
      if (r.prev.tokens <= 0 || range == 'all') return '';
      final pct = ((t.tokens - r.prev.tokens) / r.prev.tokens * 100).round();
      return l.vsPrev('${pct >= 0 ? '+' : ''}$pct%');
    }

    String botName(String id) => s?.bot(id)?.displayName ?? l.removedBot;
    final maxBot = r.bots.fold<int>(1, (m, b) => math.max(m, b.totals.tokens));
    return ManageList(onRefresh: onRefresh, children: [
      Padding(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 4),
        // Tiles side by side are as tall as each other.
        child: IntrinsicHeight(
          child: Row(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Expanded(child: _Tile(label: l.tileTokens, value: fmtTokens(t.tokens), note: [delta(), if (t.cacheRate > 0) l.tileCacheRate((t.cacheRate * 100).round())].where((x) => x.isNotEmpty).join(' · '))),
          const SizedBox(width: 10),
          Expanded(
            child: _Tile(
              label: l.tileCost,
              value: t.cost.isEmpty ? '–' : fmtCost(t.cost),
              note: t.unpriced > 0 ? l.tileUnpriced(fmtTokens(t.unpriced)) : l.tileInOut(fmtTokens(t.input), fmtTokens(t.output)),
            ),
          ),
          ]),
        ),
      ),
      Padding(
        padding: const EdgeInsets.fromLTRB(16, 6, 16, 4),
        child: Row(children: [
          Expanded(child: _Tile(label: l.tileRuns, value: '${t.tasks}')),
          const SizedBox(width: 10),
          Expanded(child: _Tile(label: l.tileCalls, value: '${t.calls}')),
        ]),
      ),
      if (t.tokens == 0) EmptyNote(icon: Icons.insights_rounded, title: l.noUsage),
      if (t.tokens > 0 && r.series.length > 1) ...[
        GroupHeader(l.usageChart),
        Group(children: [Padding(padding: const EdgeInsets.fromLTRB(12, 14, 12, 10), child: _Bars(series: r.series, bucket: r.bucket, colors: {for (final b in s?.bots ?? const <Bot>[]) b.id: colorOf(b.avatar.color, cs.primary)}))]),
      ],
      if (r.bots.isNotEmpty) ...[
        GroupHeader(l.byBot),
        Group(indent: 64, children: [
          for (final b in r.bots)
            ListTile(
              leading: s?.bot(b.bot) == null ? const CircleAvatar(radius: 16, child: Icon(Icons.person_off_outlined, size: 16)) : BotAvatarView(bot: s!.bot(b.bot)!, api: api, size: 32),
              title: Row(children: [
                Expanded(child: Text(botName(b.bot), maxLines: 1, overflow: TextOverflow.ellipsis)),
                Text(fmtTokens(b.totals.tokens), style: const TextStyle(fontWeight: FontWeight.w600, fontFeatures: [FontFeature.tabularFigures()])),
              ]),
              subtitle: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                const SizedBox(height: 4),
                ClipRRect(borderRadius: BorderRadius.circular(99), child: LinearProgressIndicator(value: b.totals.tokens / maxBot, minHeight: 4)),
                const SizedBox(height: 4),
                Text([l.runsN(b.totals.tasks), if (b.totals.cost.isNotEmpty) fmtCost(b.totals.cost)].join(' · ')),
              ]),
            ),
        ]),
      ],
      if (r.models.isNotEmpty) ...[
        GroupHeader(l.byModel),
        Group(children: [
          for (final m in r.models)
            ListTile(
              title: Text(m.model, maxLines: 1, overflow: TextOverflow.ellipsis),
              subtitle: Text([m.provider, l.callsN(m.totals.calls), if (!m.priced) l.priceNone].where((x) => x.isNotEmpty).join(' · ')),
              trailing: _Amount(tokens: m.totals.tokens, cost: m.totals.cost),
            ),
        ]),
      ],
      if (r.kinds.length > 1) ...[
        GroupHeader(l.byKind),
        Group(children: [
          for (final k in r.kinds) ListTile(title: Text(workLabel(l, k.kind)), subtitle: Text(l.callsN(k.totals.calls)), trailing: _Amount(tokens: k.totals.tokens, cost: k.totals.cost)),
        ]),
      ],
      if (r.schedules.isNotEmpty) ...[
        GroupHeader(l.bySchedule),
        Group(children: [
          for (final x in r.schedules)
            ListTile(
              title: Text(x.title.isNotEmpty ? x.title : l.untitled, maxLines: 1, overflow: TextOverflow.ellipsis),
              subtitle: Text('${botName(x.bot)} · ${l.runsN(x.runs)}'),
              trailing: _Amount(tokens: x.tokens, cost: x.cost),
            ),
        ]),
      ],
      if (r.tickets.isNotEmpty) ...[
        GroupHeader(l.byTask),
        Group(children: [
          for (final x in r.tickets.take(30))
            ListTile(
              title: Text(taskTitle(l, x.title), maxLines: 2, overflow: TextOverflow.ellipsis),
              subtitle: Text('${botName(x.bot)} · ${l.runsN(x.runs)}'),
              trailing: _Amount(tokens: x.totals.tokens, cost: x.totals.cost),
              onTap: x.id.isEmpty ? null : () => openTask(context, x.id),
            ),
        ]),
      ],
      GroupFooter(l.usageSub),
    ]);
  }
}

class _Tile extends StatelessWidget {
  const _Tile({required this.label, required this.value, this.note = ''});

  final String label;
  final String value;
  final String note;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Container(
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
      decoration: BoxDecoration(color: cs.surfaceContainerLowest, borderRadius: BorderRadius.circular(kRadius)),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text(label, style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant)),
        const SizedBox(height: 4),
        FittedBox(fit: BoxFit.scaleDown, alignment: Alignment.centerLeft, child: Text(value, style: const TextStyle(fontSize: 22, fontWeight: FontWeight.w700))),
        if (note.isNotEmpty) ...[const SizedBox(height: 2), Text(note, maxLines: 2, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 11.5, color: cs.outline))],
      ]),
    );
  }
}

class _Amount extends StatelessWidget {
  const _Amount({required this.tokens, required this.cost});

  final int tokens;
  final Map<String, double> cost;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Column(mainAxisAlignment: MainAxisAlignment.center, crossAxisAlignment: CrossAxisAlignment.end, children: [
      Text(fmtTokens(tokens), style: const TextStyle(fontWeight: FontWeight.w600, fontFeatures: [FontFeature.tabularFigures()])),
      if (cost.isNotEmpty) Text(fmtCost(cost), style: TextStyle(fontSize: 12, color: cs.onSurfaceVariant)),
    ]);
  }
}

/// Tokens over the window, one bar a bucket, stacked by bot in each bot's colour.
class _Bars extends StatelessWidget {
  const _Bars({required this.series, required this.bucket, required this.colors});

  final List<({int t, int tokens, Map<String, int> byBot})> series;
  final int bucket;
  final Map<String, Color> colors;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final locale = Localizations.localeOf(context).languageCode;
    final top = series.fold<int>(1, (m, x) => math.max(m, x.tokens));
    final hourly = bucket > 0 && bucket < 86400000;
    String label(int t) => t <= 0 ? '' : (hourly ? DateFormat.H(locale).format(DateTime.fromMillisecondsSinceEpoch(t)) : DateFormat.Md(locale).format(DateTime.fromMillisecondsSinceEpoch(t)));
    final every = (series.length / 6).ceil().clamp(1, 1000);
    return Column(children: [
      SizedBox(
        height: 120,
        child: Row(crossAxisAlignment: CrossAxisAlignment.end, children: [
          for (final x in series)
            Expanded(
              child: Padding(
                padding: EdgeInsets.symmetric(horizontal: series.length > 40 ? 0.5 : 1.5),
                child: Tooltip(
                  message: '${label(x.t)} · ${fmtTokens(x.tokens)}',
                  child: Column(mainAxisAlignment: MainAxisAlignment.end, children: [
                    if (x.tokens == 0)
                      Container(height: 2, color: cs.surfaceContainerHigh)
                    else
                      ClipRRect(
                        borderRadius: const BorderRadius.vertical(top: Radius.circular(3)),
                        child: Column(children: [
                          for (final e in (x.byBot.entries.toList()..sort((a, b) => b.value.compareTo(a.value))))
                            if (e.value > 0) Container(height: 116 * e.value / top, color: colors[e.key] ?? cs.outline),
                          if (x.byBot.isEmpty) Container(height: math.max(1.0, 116 * x.tokens / top), color: cs.primary),
                        ]),
                      ),
                  ]),
                ),
              ),
            ),
        ]),
      ),
      const SizedBox(height: 6),
      Row(children: [
        for (final (i, x) in series.indexed)
          Expanded(child: Text(i % every == 0 ? label(x.t) : '', maxLines: 1, overflow: TextOverflow.visible, softWrap: false, style: TextStyle(fontSize: 10, color: cs.outline))),
      ]),
    ]);
  }
}
