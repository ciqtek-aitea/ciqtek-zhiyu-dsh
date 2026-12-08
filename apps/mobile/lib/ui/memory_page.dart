// Memory, as the panel's Team memory and a bot's Memory tab: notes kept across conversations (the team's shared ones,
// each project's, each bot's), the nightly digest, and what each bot did lately. Notes are added, changed, pinned,
// given a last day, and removed here.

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
import 'avatar.dart';
import 'chat_widgets.dart';
import 'manage_widgets.dart';
import 'theme.dart';

String _path(String scope) => 'memory?bot=${Uri.encodeQueryComponent(scope)}&${tzQuery()}';

final memoryProvider = FutureProvider.autoDispose.family<MemoryView, String>((ref, scope) async => MemoryView.parse(await ref.watch(readProvider(_path(scope)).future)));

Future<void> _reread(WidgetRef ref, String scope) async {
  ref.invalidate(readProvider(_path(scope)));
  try {
    await ref.read(memoryProvider(scope).future);
  } catch (_) {}
}

String noteKindLabel(AppLocalizations l, String kind) => switch (kind) {
      'preference' => l.notePreference,
      'person' => l.notePerson,
      'project' => l.noteProject,
      'procedure' => l.noteProcedure,
      'lesson' => l.noteLesson,
      _ => l.noteFact,
    };

String noteSourceLabel(AppLocalizations l, String source) => switch (source) {
      'auto' => l.srcAuto,
      'tool' => l.srcTool,
      'user' => l.srcUser,
      'dream' => l.srcDream,
      _ => '',
    };

/// The memory there is: the team's shared notes and digest, each project's notes, each bot's.
class MemoryHomePage extends ConsumerWidget {
  const MemoryHomePage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final team = ref.watch(memoryProvider('team'));
    final s = ref.watch(botsProvider.select((v) => v.state));
    final api = ref.watch(currentLinkProvider)?.api;
    return Scaffold(
      appBar: AppBar(title: Text(l.memory)),
      body: AsyncBody(
        value: team,
        onRetry: () => unawaited(_reread(ref, 'team')),
        data: (m) => ManageList(onRefresh: () => _reread(ref, 'team'), children: [
          GroupHeader(l.teamMemoryTitle),
          Group(children: [
            ValueRow(
              leading: const IconSquare(icon: Icons.groups_rounded, color: Color(0xFF7C5CFF)),
              title: l.teamNotes,
              value: '${m.notes.length}',
              onTap: () => unawaited(push<void>(context, MemoryScopePage(scope: 'team', title: l.teamNotes))),
            ),
            ValueRow(
              leading: const IconSquare(icon: Icons.today_rounded, color: Color(0xFF06B6D4)),
              title: l.digests,
              value: m.digests.isEmpty ? '' : m.digests.first.date,
              onTap: () => unawaited(push<void>(context, const DigestsPage())),
            ),
          ]),
          GroupFooter(l.teamNotesHint),
          GroupHeader(l.projectMemory),
          if (m.projects.isEmpty) GroupFooter(l.projectMemoryNone),
          if (m.projects.isNotEmpty) ...[
            Group(children: [
              for (final p in m.projects)
                ValueRow(
                  title: p.name,
                  subtitle: p.key,
                  value: '${p.count}',
                  onTap: () => unawaited(push<void>(context, MemoryScopePage(scope: p.id, title: '${p.key} · ${p.name}'))),
                ),
            ]),
            GroupFooter(l.projectMemoryHint),
          ],
          GroupHeader(l.botsMemory),
          Group(indent: 64, children: [
            for (final b in s?.bots ?? const <Bot>[])
              ValueRow(
                leading: BotAvatarView(bot: b, api: api, size: 32),
                title: b.displayName,
                value: '${BotProfile(raw: s!.raw[b.id] ?? const {}).memoryNotes}',
                onTap: () => unawaited(push<void>(context, MemoryScopePage(scope: b.id, title: l.memoryOf(b.displayName)))),
              ),
          ]),
        ]),
      ),
    );
  }
}

/// The notes of one scope (a bot, `team`, a project), and for a bot what it did lately.
class MemoryScopePage extends ConsumerWidget {
  const MemoryScopePage({super.key, required this.scope, required this.title});

  final String scope;
  final String title;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final value = ref.watch(memoryProvider(scope));
    final isBot = scope != 'team' && !RegExp(r'^pj[a-z0-9]{8}$').hasMatch(scope);
    final name = isBot ? (ref.watch(botsProvider.select((v) => v.state?.bot(scope)?.displayName)) ?? '') : '';
    return Scaffold(
      appBar: AppBar(title: Text(title)),
      floatingActionButton: FloatingActionButton.extended(
        heroTag: 'add-note',
        icon: const Icon(Icons.add),
        label: Text(l.addNoteShort),
        onPressed: () => unawaited(push<void>(context, NoteForm(scope: scope), dialog: true)),
      ),
      body: AsyncBody(
        value: value,
        onRetry: () => unawaited(_reread(ref, scope)),
        data: (m) {
          final notes = [...m.notes.where((n) => n.pinned), ...m.notes.where((n) => !n.pinned)];
          return ManageList(onRefresh: () => _reread(ref, scope), children: [
            GroupFooter(scope == 'team' ? l.teamNotesHint : (isBot ? l.memoryHint(name) : l.projectMemoryHint)),
            if (notes.isEmpty) EmptyNote(icon: Icons.psychology_alt_outlined, title: l.noNotes),
            if (notes.isNotEmpty) ...[
              const SizedBox(height: 6),
              Group(children: [for (final n in notes) _NoteRow(note: n, scope: scope, today: m.today)]),
            ],
            if (isBot && m.journal.isNotEmpty) ...[
              GroupHeader(l.recentWork),
              Group(children: [
                for (final j in m.journal.take(30))
                  ListTile(
                    title: Text(j.title.isNotEmpty ? j.title : l.untitledTask, maxLines: 2, overflow: TextOverflow.ellipsis),
                    subtitle: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      if (j.summary.isNotEmpty) Text(j.summary, maxLines: 3, overflow: TextOverflow.ellipsis),
                      Text(fmtAgo(context, j.at), style: TextStyle(fontSize: 12, color: cs.outline)),
                    ]),
                  ),
              ]),
              GroupFooter(l.recentWorkHint),
            ],
            const SizedBox(height: 72),
          ]);
        },
      ),
    );
  }
}

class _NoteRow extends StatelessWidget {
  const _NoteRow({required this.note, required this.scope, required this.today});

  final Note note;
  final String scope;
  final String today;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final n = note;
    final past = n.until.isNotEmpty && today.isNotEmpty && n.until.compareTo(today) < 0;
    return InkWell(
      onTap: () => unawaited(push<void>(context, NoteForm(scope: scope, note: n), dialog: true)),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(n.text, style: TextStyle(fontSize: 15, height: 1.45, color: past ? cs.outline : cs.onSurface)),
          const SizedBox(height: 6),
          Wrap(spacing: 6, runSpacing: 4, crossAxisAlignment: WrapCrossAlignment.center, children: [
            if (n.pinned) Tag(l.pinned, color: cs.primary, icon: Icons.push_pin_rounded),
            Tag(noteKindLabel(l, n.kind), color: cs.outline),
            if (n.until.isNotEmpty) Tag(past ? l.noteExpired(n.until) : l.noteUntil(n.until), color: past ? warnColor(context) : cs.outline),
            if (noteSourceLabel(l, n.source).isNotEmpty) Text(noteSourceLabel(l, n.source), style: TextStyle(fontSize: 11.5, color: cs.outline)),
          ]),
        ]),
      ),
    );
  }
}

/// A note being added or changed: its words, kind, pin and last day; removing it.
class NoteForm extends ConsumerStatefulWidget {
  const NoteForm({super.key, required this.scope, this.note});

  final String scope;
  final Note? note;

  @override
  ConsumerState<NoteForm> createState() => _NoteFormState();
}

class _NoteFormState extends ConsumerState<NoteForm> {
  late final _text = TextEditingController(text: widget.note?.text ?? '');
  late String _kind = widget.note?.kind ?? 'fact';
  late bool _pinned = widget.note?.pinned ?? false;
  late String _until = widget.note?.until ?? '';
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    _text.addListener(() => setState(() {}));
  }

  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    final l = AppLocalizations.of(context);
    final n = widget.note;
    if (_text.text.trim().isEmpty || _busy) return;
    setState(() => _busy = true);
    final why = await ref.read(botsProvider.notifier).act('memory/put', {
      'scope': widget.scope,
      'note': {if (n != null) 'id': n.id, 'text': _text.text.trim(), 'kind': _kind, 'pinned': _pinned, 'until': _until},
    });
    if (!mounted) return;
    setState(() => _busy = false);
    sayDone(context, why, l.noteSaved);
    if (why == null) {
      unawaited(_reread(ref, widget.scope));
      if (widget.scope != 'team') ref.invalidate(readProvider(_path('team')));
      Navigator.of(context).pop();
    }
  }

  Future<void> _remove() async {
    final l = AppLocalizations.of(context);
    final n = widget.note;
    if (n == null) return;
    if (!await confirmAction(context, title: l.deleteNoteTitle, body: n.text, action: l.delete)) return;
    if (!mounted) return;
    setState(() => _busy = true);
    final why = await ref.read(botsProvider.notifier).act('memory/delete', {'scope': widget.scope, 'id': n.id});
    if (!mounted) return;
    setState(() => _busy = false);
    sayDone(context, why, l.noteDeleted);
    if (why == null) {
      unawaited(_reread(ref, widget.scope));
      Navigator.of(context).pop();
    }
  }

  Future<void> _pickUntil() async {
    final now = appNow();
    final init = DateTime.tryParse(_until) ?? now.add(const Duration(days: 7));
    final d = await showDatePicker(context: context, initialDate: init.isBefore(now) ? now : init, firstDate: DateTime(now.year, now.month, now.day), lastDate: now.add(const Duration(days: 3650)));
    if (d != null) setState(() => _until = DateFormat('yyyy-MM-dd').format(d));
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final n = widget.note;
    return Scaffold(
      appBar: AppBar(
        title: Text(n == null ? l.addNoteShort : l.editNote),
        actions: [TextButton(onPressed: _busy || _text.text.trim().isEmpty ? null : () => unawaited(_save()), child: _busy ? kSmallSpinner : Text(l.save))],
      ),
      body: ManageList(children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
          child: TextField(controller: _text, autofocus: n == null, minLines: 4, maxLines: 12, maxLength: 2000, decoration: InputDecoration(hintText: l.addNote)),
        ),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12),
          child: Wrap(spacing: 6, runSpacing: 6, children: [
            for (final k in kNoteKinds) ChoiceChip(label: Text(noteKindLabel(l, k)), selected: _kind == k, onSelected: (_) => setState(() => _kind = k)),
          ]),
        ),
        const SizedBox(height: 12),
        Group(children: [
          SwitchRow(title: l.pin, subtitle: l.pinHint, value: _pinned, onChanged: (v) => setState(() => _pinned = v)),
          ValueRow(
            title: l.untilLabel,
            value: _until.isEmpty ? l.none : _until,
            onTap: () => unawaited(_pickUntil()),
            trailing: _until.isEmpty
                ? null
                : IconButton(tooltip: l.clear, icon: Icon(Icons.close_rounded, color: cs.outline), onPressed: () => setState(() => _until = '')),
          ),
        ]),
        if (n != null) ...[
          GroupFooter([if (noteSourceLabel(l, n.source).isNotEmpty) noteSourceLabel(l, n.source), if (n.updated > 0) fmtAgo(context, n.updated)].join(' · ')),
          const SizedBox(height: 12),
          Group(children: [ValueRow(title: l.deleteNote, danger: true, onTap: _busy ? null : () => unawaited(_remove()), trailing: const SizedBox.shrink())]),
        ],
      ]),
    );
  }
}

/// The team's daily digests, newest first, and the nightly tidy-up.
class DigestsPage extends ConsumerStatefulWidget {
  const DigestsPage({super.key});

  @override
  ConsumerState<DigestsPage> createState() => _DigestsPageState();
}

class _DigestsPageState extends ConsumerState<DigestsPage> {
  bool _dreaming = false;

  Future<void> _dream() async {
    final l = AppLocalizations.of(context);
    setState(() => _dreaming = true);
    final (r, why) = await ref.read(botsProvider.notifier).post('memory/dream', {}, timeout: const Duration(minutes: 10));
    if (!mounted) return;
    setState(() => _dreaming = false);
    final result = jMap(r['result']);
    final errors = jList(result['errors']);
    final bots = jList(result['bots']).length;
    final digest = jStr(result['digest']).isNotEmpty || result['digest'] == true;
    if (why == null && errors.isNotEmpty) {
      sayDone(context, l.dreamPartly(errors.map((e) => e is String ? e : jStr(jMap(e)['reason'])).where((x) => x.isNotEmpty).join('; ')), '');
    } else {
      sayDone(context, why, l.dreamDone(bots, digest ? l.dreamDigest : ''));
    }
    unawaited(_reread(ref, 'team'));
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final value = ref.watch(memoryProvider('team'));
    return Scaffold(
      appBar: AppBar(title: Text(l.digests)),
      body: AsyncBody(
        value: value,
        onRetry: () => unawaited(_reread(ref, 'team')),
        data: (m) => ManageList(onRefresh: () => _reread(ref, 'team'), children: [
          GroupFooter(l.digestsHint),
          Group(children: [
            ValueRow(
              title: l.dreamNow,
              subtitle: !m.dreamOn
                  ? l.dreamOff
                  : (m.dreamAt > 0 ? '${l.lastDream(fmtAgo(context, m.dreamAt))} · ${l.dreamDaily(m.dreamTime)}' : l.neverDreamed(m.dreamTime)),
              trailing: _dreaming ? kSmallSpinner : null,
              onTap: _dreaming ? null : () => unawaited(_dream()),
            ),
          ]),
          if (_dreaming) GroupFooter(l.dreaming),
          if (m.digests.isEmpty) EmptyNote(icon: Icons.today_outlined, title: l.noDigests),
          for (final d in m.digests) ...[
            GroupHeader(d.date),
            Group(children: [Padding(padding: const EdgeInsets.fromLTRB(16, 12, 16, 12), child: MarkdownText(d.text))]),
          ],
        ]),
      ),
    );
  }
}
