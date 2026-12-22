// Scheduled tasks, as the panel's Schedules tab: each bot's, or one bot's. Paused, resumed, run now, written and
// timed (once, every so often, daily, weekly, or a cron line) in the computer's time zone.

import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart';
import 'package:material_ui/material_ui.dart';

import '../core/clock.dart';
import '../core/json.dart';
import '../core/manage.dart';
import '../core/models.dart';
import '../l10n/app_localizations.dart';
import '../state/manage_state.dart';
import '../state/providers.dart';
import '../state/recruiting_state.dart';
import 'avatar.dart';
import 'chat_widgets.dart';
import 'manage_widgets.dart';
import 'theme.dart';

/// The scheduled tasks of [bots], read one bot at a time (`schedules?bot=`).
final schedulesProvider = FutureProvider.autoDispose.family<List<Schedule>, String>((ref, botIds) async {
  final ids = botIds.split(',').where((x) => x.isNotEmpty).toList();
  final out = <Schedule>[];
  for (final id in ids) {
    final r = await ref.watch(readProvider('schedules?bot=${Uri.encodeQueryComponent(id)}').future);
    out.addAll([for (final x in jList(jMap(r)['items'])) if (x is Map) Schedule(raw: x.cast<String, Object?>(), botId: id)]);
  }
  return out;
});

String _wd(AppLocalizations l, int d) => switch (d) {
      1 => l.wd1,
      2 => l.wd2,
      3 => l.wd3,
      4 => l.wd4,
      5 => l.wd5,
      6 => l.wd6,
      _ => l.wd7,
    };

/// A timing in words, as the panel's `describeTiming`.
String describeTiming(BuildContext context, Map<String, Object?> t, String fallback) {
  final l = AppLocalizations.of(context);
  String hhmm(Object? x) => hhmmOf(x);
  final daily = jMap(t['daily']);
  final weekly = jMap(t['weekly']);
  final cron = jMap(t['cron']);
  switch (jStr(t['kind'])) {
    case 'daily' when daily.isNotEmpty:
      return l.timingDaily(hhmm(daily['time']), jStr(daily['time_zone']));
    case 'weekly' when weekly.isNotEmpty:
      final days = [for (final d in jList(weekly['weekdays'])) if (d is num) d.toInt()]..sort();
      final label = days.length == 7 ? l.everyDay : (days.join(',') == '1,2,3,4,5' ? l.weekdays : days.map((d) => _wd(l, d)).join(l.listSep));
      return l.timingWeekly(label, hhmm(weekly['time']), jStr(weekly['time_zone']));
    case 'every' when jInt(t['every_seconds']) > 0:
      final s = jInt(t['every_seconds']);
      if (s % 86400 == 0) return l.timingEveryDays(s ~/ 86400);
      if (s % 3600 == 0) return l.timingEveryHours(s ~/ 3600);
      return l.timingEveryMinutes((s / 60).round().clamp(1, 1 << 30));
    case 'cron' when cron.isNotEmpty:
      return l.timingCron(jStr(cron['expression']), jStr(cron['time_zone']));
    case 'at' when jMs(t['at']) > 0:
      return l.timingAt(DateFormat.yMMMd(Localizations.localeOf(context).languageCode).add_Hm().format(DateTime.fromMillisecondsSinceEpoch(jMs(t['at']))));
  }
  return fallback.isNotEmpty ? fallback : l.timingUnknown;
}

/// When something will happen, as the panel's `fmtAgo` says it ahead.
String fmtIn(BuildContext context, int at) {
  final l = AppLocalizations.of(context);
  final a = at - appNow().millisecondsSinceEpoch;
  if (a <= 45000) return l.inMoment;
  if ((a / 60000).round() < 60) return l.inMin((a / 60000).round());
  if ((a / 3600000).round() < 24) return l.inHour((a / 3600000).round());
  return l.inDay((a / 86400000).round());
}

/// Every bot's scheduled tasks ([botId] null), or one bot's.
class SchedulesPage extends ConsumerWidget {
  const SchedulesPage({super.key, this.botId});

  final String? botId;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final s = ref.watch(botsProvider.select((v) => v.state));
    final bots = botId == null ? (s?.bots ?? const <Bot>[]) : [?s?.bot(botId!)];
    final key = bots.map((b) => b.id).join(',');
    final value = ref.watch(schedulesProvider(key));
    final api = ref.watch(currentLinkProvider)?.api;
    final one = botId == null ? null : s?.bot(botId!);
    Future<void> refresh() async {
      for (final b in bots) {
        ref.invalidate(readProvider('schedules?bot=${Uri.encodeQueryComponent(b.id)}'));
      }
      try {
        await ref.read(schedulesProvider(key).future);
      } catch (_) {}
    }

    return Scaffold(
      appBar: AppBar(title: Text(one == null ? l.scheduler : l.schedulesOf(one.displayName))),
      floatingActionButton: bots.isEmpty
          ? null
          : FloatingActionButton.extended(
              heroTag: 'new-schedule',
              icon: const Icon(Icons.add),
              label: Text(l.newSchedule),
              onPressed: () => unawaited(push<void>(context, ScheduleForm(botId: botId, onSaved: refresh), dialog: true)),
            ),
      body: AsyncBody(
        value: value,
        onRetry: () => unawaited(refresh()),
        data: (items) {
          final by = <String, List<Schedule>>{};
          for (final x in items) {
            (by[x.botId] ??= []).add(x);
          }
          return ManageList(onRefresh: refresh, children: [
            if (one != null) GroupFooter(l.schedulesHint(one.displayName)),
            if (items.isEmpty) EmptyNote(icon: Icons.schedule_rounded, title: l.noSchedulesTitle, body: l.noSchedulesBody),
            for (final b in bots)
              if (by[b.id]?.isNotEmpty ?? false) ...[
                if (one == null)
                  Padding(
                    padding: const EdgeInsets.fromLTRB(28, 18, 24, 6),
                    child: Row(children: [
                      BotAvatarView(bot: b, api: api, size: 22),
                      const SizedBox(width: 8),
                      Text(b.displayName, style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: Theme.of(context).colorScheme.onSurfaceVariant)),
                    ]),
                  )
                else
                  const SizedBox(height: 8),
                Group(children: [for (final x in by[b.id]!) _ScheduleRow(item: x, onChanged: refresh)]),
              ],
            const SizedBox(height: 72),
          ]);
        },
      ),
    );
  }
}

class _ScheduleRow extends ConsumerStatefulWidget {
  const _ScheduleRow({required this.item, required this.onChanged});

  final Schedule item;
  final Future<void> Function() onChanged;

  @override
  ConsumerState<_ScheduleRow> createState() => _ScheduleRowState();
}

class _ScheduleRowState extends ConsumerState<_ScheduleRow> {
  bool _busy = false;

  Future<void> _act(String path, Map<String, Object?> body, String ok) async {
    setState(() => _busy = true);
    final bot = ref.read(botsProvider).state?.bot(widget.item.botId);
    final String? why;
    if (path == 'schedules/run' && (bot == null || bot.needsRecruitingStartGuard)) {
      final api = ref.read(recruitingApiProvider);
      final reply = await api?.startAction(path, {...body, 'botId': widget.item.botId});
      why = reply?['ok'] == true ? null : reply?['reason']?.toString() ?? '';
    } else {
      why = await ref.read(botsProvider.notifier).act(path, body);
    }
    if (!mounted) return;
    setState(() => _busy = false);
    sayDone(context, why, ok);
    if (why == null) await widget.onChanged();
  }

  Future<void> _menu() async {
    final l = AppLocalizations.of(context);
    final x = widget.item;
    final picked = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      builder: (sheet) => SafeArea(
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          Padding(padding: const EdgeInsets.fromLTRB(20, 0, 20, 8), child: Text(x.title.isNotEmpty ? x.title : l.untitled, style: const TextStyle(fontWeight: FontWeight.w600))),
          ListTile(leading: const Icon(Icons.play_arrow_rounded), title: Text(l.runNow), onTap: () => Navigator.pop(sheet, 'run')),
          ListTile(leading: const Icon(Icons.edit_outlined), title: Text(l.edit), onTap: () => Navigator.pop(sheet, 'edit')),
          ListTile(leading: Icon(Icons.delete_outline, color: Theme.of(sheet).colorScheme.error), title: Text(l.delete, style: TextStyle(color: Theme.of(sheet).colorScheme.error)), onTap: () => Navigator.pop(sheet, 'delete')),
        ]),
      ),
    );
    if (!mounted || picked == null) return;
    switch (picked) {
      case 'run':
        await _act('schedules/run', {'id': x.id}, l.ranNow);
      case 'edit':
        await push<void>(context, ScheduleForm(botId: x.botId, item: x, onSaved: widget.onChanged), dialog: true);
      case 'delete':
        if (await confirmAction(context, title: l.deleteScheduleTitle(x.title.isNotEmpty ? x.title : l.untitled), body: l.deleteScheduleBody, action: l.delete)) {
          await _act('schedules/delete', {'id': x.id}, l.scheduleDeleted);
        }
    }
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final x = widget.item;
    final when = [
      if (x.active && x.next > 0) l.nextRun(fmtIn(context, x.next)),
      x.last > 0 ? l.lastRun(fmtAgo(context, x.last)) : l.neverRun,
    ].join(' · ');
    return InkWell(
      onTap: () => unawaited(_menu()),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 12, 8, 12),
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Row(children: [
                Flexible(
                  child: Text(x.title.isNotEmpty ? x.title : l.untitled, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600, color: x.active ? cs.onSurface : cs.outline)),
                ),
                if (x.running) ...[const SizedBox(width: 6), Tag(l.runningNow, color: cs.primary, dot: true)],
                if (!x.active) ...[const SizedBox(width: 6), Tag(x.ended ? l.taskStatusEnded : l.taskStatusPaused, color: cs.outline)],
              ]),
              const SizedBox(height: 3),
              Text(describeTiming(context, x.timing, x.describe), style: TextStyle(fontSize: 13.5, color: cs.onSurfaceVariant)),
              const SizedBox(height: 2),
              Text(when, style: TextStyle(fontSize: 12, color: cs.outline)),
              if (x.prompt.isNotEmpty) ...[
                const SizedBox(height: 6),
                Text(x.prompt, maxLines: 2, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 13, height: 1.4, color: cs.onSurfaceVariant)),
              ],
            ]),
          ),
          if (_busy)
            const Padding(padding: EdgeInsets.all(14), child: kSmallSpinner)
          else if (!x.ended)
            Switch(value: x.active, onChanged: (v) => unawaited(_act('schedules/toggle', {'id': x.id, 'active': v}, v ? l.resumed : l.paused))),
        ]),
      ),
    );
  }
}

/// A new scheduled task, or one being changed: which bot, its title, the instruction it sends, when.
class ScheduleForm extends ConsumerStatefulWidget {
  const ScheduleForm({super.key, this.botId, this.item, required this.onSaved});

  /// The bot it belongs to; null lets the person pick one.
  final String? botId;
  final Schedule? item;
  final Future<void> Function() onSaved;

  @override
  ConsumerState<ScheduleForm> createState() => _ScheduleFormState();
}

class _ScheduleFormState extends ConsumerState<ScheduleForm> {
  late final _title = TextEditingController(text: widget.item?.title ?? '');
  late final _prompt = TextEditingController(text: widget.item?.prompt ?? '');
  late final _cron = TextEditingController();
  late String _bot = widget.botId ?? '';
  TimingForm? _form;
  bool _busy = false;
  String _error = '';

  @override
  void dispose() {
    for (final c in [_title, _prompt, _cron]) {
      c.dispose();
    }
    super.dispose();
  }

  TimingForm _timing(String zone) {
    final f = _form ??= TimingForm.from(widget.item?.timing ?? const {}, zone);
    if (f.zone.isEmpty) f.zone = zone;
    if (_cron.text.isEmpty) _cron.text = f.cron;
    return f;
  }

  String _err(AppLocalizations l, String code) => switch (code) {
        'errAt' => l.errAt,
        'errEvery' => l.errEvery,
        'errWeekdays' => l.errWeekdays,
        'errCron' => l.errCron,
        _ => l.errTime,
      };

  Future<void> _save(TimingForm f) async {
    final l = AppLocalizations.of(context);
    if (_title.text.trim().isEmpty || _prompt.text.trim().isEmpty) return setState(() => _error = l.errTitlePrompt);
    if (_bot.isEmpty) return setState(() => _error = l.pickBot);
    f.cron = _cron.text;
    final (timing, code) = f.build();
    if (timing == null) return setState(() => _error = _err(l, code));
    setState(() {
      _busy = true;
      _error = '';
    });
    final why = await ref.read(botsProvider.notifier).act('schedules/save', {
      'botId': _bot,
      if (widget.item != null) 'id': widget.item!.id,
      'title': _title.text.trim(),
      'prompt': _prompt.text.trim(),
      'timing': timing,
    });
    if (!mounted) return;
    setState(() => _busy = false);
    if (why != null) return setState(() => _error = why.isNotEmpty ? why : l.actionFailed);
    sayDone(context, null, widget.item == null ? l.scheduleCreated : l.scheduleUpdated);
    unawaited(widget.onSaved());
    Navigator.of(context).pop();
  }

  Future<void> _pickTime(TimingForm f) async {
    final parts = f.time.split(':');
    final t = await showTimePicker(context: context, initialTime: TimeOfDay(hour: int.tryParse(parts.first) ?? 9, minute: int.tryParse(parts.last) ?? 0));
    if (t != null) setState(() => f.time = '${t.hour.toString().padLeft(2, '0')}:${t.minute.toString().padLeft(2, '0')}');
  }

  Future<void> _pickAt(TimingForm f) async {
    final now = appNow();
    final d = await showDatePicker(context: context, initialDate: f.at.isBefore(now) ? now : f.at, firstDate: DateTime(now.year, now.month, now.day), lastDate: now.add(const Duration(days: 730)));
    if (d == null || !mounted) return;
    final t = await showTimePicker(context: context, initialTime: TimeOfDay.fromDateTime(f.at));
    if (t == null) return;
    setState(() => f.at = DateTime(d.year, d.month, d.day, t.hour, t.minute));
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final zone = ref.watch(catalogProvider).value?.zone ?? '';
    final f = _timing(zone);
    final s = ref.watch(botsProvider.select((v) => v.state));
    final api = ref.watch(currentLinkProvider)?.api;
    final locale = Localizations.localeOf(context).languageCode;
    final modes = [('daily', l.modeDaily), ('weekly', l.modeWeekly), ('every', l.modeEvery), ('at', l.modeAt), ('cron', l.modeCron)];
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.item == null ? l.newSchedule : l.editSchedule),
        actions: [TextButton(onPressed: _busy ? null : () => unawaited(_save(f)), child: _busy ? kSmallSpinner : Text(l.save))],
      ),
      body: ManageList(children: [
        if (widget.botId == null) ...[
          GroupHeader(l.scheduleBot),
          SizedBox(
            height: 92,
            child: ListView(scrollDirection: Axis.horizontal, padding: const EdgeInsets.symmetric(horizontal: 12), children: [
              for (final b in s?.bots ?? const <Bot>[])
                InkWell(
                  borderRadius: BorderRadius.circular(12),
                  onTap: () => setState(() => _bot = b.id),
                  child: Container(
                    width: 76,
                    padding: const EdgeInsets.symmetric(vertical: 8),
                    decoration: BoxDecoration(borderRadius: BorderRadius.circular(12), color: _bot == b.id ? cs.primaryContainer : null),
                    child: Column(children: [
                      BotAvatarView(bot: b, api: api, size: 44),
                      const SizedBox(height: 6),
                      Text(b.displayName, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12, fontWeight: _bot == b.id ? FontWeight.w700 : FontWeight.w500)),
                    ]),
                  ),
                ),
            ]),
          ),
        ],
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 0),
          child: TextField(controller: _title, maxLength: 120, decoration: InputDecoration(labelText: l.taskTitleLabel, hintText: l.taskTitlePlaceholder)),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 4, 16, 0),
          child: TextField(
            controller: _prompt,
            minLines: 4,
            maxLines: 12,
            decoration: InputDecoration(labelText: l.taskPrompt, alignLabelWithHint: true, hintText: l.taskPromptPlaceholder, helperText: l.taskPromptHint, helperMaxLines: 3),
          ),
        ),
        GroupHeader(l.when),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12),
          child: Wrap(spacing: 6, runSpacing: 6, children: [
            for (final (id, name) in modes) ChoiceChip(label: Text(name), selected: f.mode == id, onSelected: (_) => setState(() => f.mode = id)),
          ]),
        ),
        const SizedBox(height: 10),
        Group(children: [
          if (f.mode == 'daily' || f.mode == 'weekly') ValueRow(title: l.atTime, value: f.time, onTap: () => unawaited(_pickTime(f))),
          if (f.mode == 'weekly')
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
              child: Wrap(spacing: 6, runSpacing: 6, children: [
                for (var d = 1; d <= 7; d++)
                  FilterChip(
                    label: Text(_wd(l, d)),
                    selected: f.weekdays.contains(d),
                    onSelected: (on) => setState(() => on ? f.weekdays.add(d) : f.weekdays.remove(d)),
                  ),
              ]),
            ),
          if (f.mode == 'every')
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 12, 8),
              child: Row(children: [
                Text(l.every, style: const TextStyle(fontSize: 16)),
                const Spacer(),
                IconButton(onPressed: f.everyN <= 1 ? null : () => setState(() => f.everyN--), icon: const Icon(Icons.remove_circle_outline)),
                SizedBox(width: 36, child: Text('${f.everyN}', textAlign: TextAlign.center, style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w600))),
                IconButton(onPressed: () => setState(() => f.everyN++), icon: const Icon(Icons.add_circle_outline)),
                const SizedBox(width: 4),
                SegmentedButton<bool>(
                  showSelectedIcon: false,
                  segments: [ButtonSegment(value: true, label: Text(l.minutes)), ButtonSegment(value: false, label: Text(l.hours))],
                  selected: {f.everyMinutes},
                  onSelectionChanged: (v) => setState(() => f.everyMinutes = v.first),
                ),
              ]),
            ),
          if (f.mode == 'at') ValueRow(title: l.onceAt, value: DateFormat.yMMMd(locale).add_Hm().format(f.at), onTap: () => unawaited(_pickAt(f))),
          if (f.mode == 'cron')
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 10, 16, 10),
              child: TextField(controller: _cron, autocorrect: false, style: const TextStyle(fontFamily: 'monospace'), decoration: InputDecoration(labelText: l.cronExpr, helperText: l.cronHint)),
            ),
          if (f.mode != 'at' && f.mode != 'every') ValueRow(title: l.timeZone, value: f.zone.isNotEmpty ? f.zone : '–', trailing: Text(f.zone, style: TextStyle(color: cs.onSurfaceVariant))),
        ]),
        if (_error.isNotEmpty) Padding(padding: const EdgeInsets.fromLTRB(32, 12, 32, 0), child: Text(_error, style: TextStyle(color: cs.error))),
      ]),
    );
  }
}
