// A bot's skills, as the panel's Skills tab: each switched on or off, one written by hand, Harness's installed ones
// added by name, ones imported from GitHub, or one the bot writes itself. Folders on the computer are the panel's.

import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/clock.dart';
import '../core/json.dart';
import '../core/manage.dart';
import '../l10n/app_localizations.dart';
import '../state/manage_state.dart';
import '../state/providers.dart';
import 'chat_page.dart';
import 'chat_widgets.dart';
import 'manage_widgets.dart';
import 'theme.dart';

/// At most this many skills on one bot, and this many on at once (`state.limits`).
const kSkillsMax = 200;
const kSkillsOn = 50;

String skillSourceLabel(AppLocalizations l, SkillRow s) => s.linked ? l.srcLocal : switch (s.source) {
      'dsh' => l.srcHarness,
      'import' => l.srcGithub,
      _ => l.srcOwn,
    };

class SkillsPage extends ConsumerStatefulWidget {
  const SkillsPage({super.key, required this.botId});

  final String botId;

  @override
  ConsumerState<SkillsPage> createState() => _SkillsPageState();
}

class _SkillsPageState extends ConsumerState<SkillsPage> {
  String _busy = '';

  Future<String?> _commit(List<SkillRow> next) => saveBot(ref, widget.botId, {'skills': [for (final s in next) s.raw]});

  Future<void> _toggle(BotProfile p, SkillRow s, bool on) async {
    final l = AppLocalizations.of(context);
    if (on && p.skills.where((x) => x.enabled).length >= kSkillsOn) return sayDone(context, l.tooManyOn(kSkillsOn), '');
    setState(() => _busy = s.id.isNotEmpty ? s.id : s.name);
    final why = await _commit([for (final x in p.skills) identical(x.raw, s.raw) ? x.withEnabled(on) : x]);
    if (!mounted) return;
    setState(() => _busy = '');
    if (why != null) sayDone(context, why, '');
  }

  Future<void> _add(BotProfile p) async {
    final l = AppLocalizations.of(context);
    final picked = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      builder: (sheet) => SafeArea(
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          ListTile(leading: const Icon(Icons.layers_outlined), title: Text(l.addFromHarness), subtitle: Text(l.harnessPickerNote), onTap: () => Navigator.pop(sheet, 'harness')),
          ListTile(leading: const Icon(Icons.cloud_download_outlined), title: Text(l.importGithub), subtitle: Text(l.githubNote), onTap: () => Navigator.pop(sheet, 'github')),
          ListTile(leading: const Icon(Icons.auto_fix_high_outlined), title: Text(l.letBotWrite), onTap: () => Navigator.pop(sheet, 'write')),
          ListTile(leading: const Icon(Icons.edit_note_rounded), title: Text(l.newSkill), onTap: () => Navigator.pop(sheet, 'own')),
        ]),
      ),
    );
    if (!mounted || picked == null) return;
    switch (picked) {
      case 'harness':
        await push<void>(context, HarnessSkillsPage(botId: p.id));
      case 'github':
        await push<void>(context, GithubSkillsPage(botId: p.id));
      case 'write':
        await _write(p);
      case 'own':
        await push<void>(context, SkillEditPage(botId: p.id), dialog: true);
    }
  }

  Future<void> _write(BotProfile p) async {
    final l = AppLocalizations.of(context);
    final text = await editText(context, title: l.writeSkillTitle(p.name), initial: '', hint: l.writeSkillPlaceholder, help: l.writeSkillHint, multiline: true);
    if (text == null || text.trim().isEmpty || !mounted) return;
    final why = await ref.read(botsProvider.notifier).act('skills/write', {'botId': p.id, 'text': text.trim()});
    if (!mounted) return;
    sayDone(context, why, l.writeSent(p.name));
    if (why == null) openChat(context, p.id);
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final p = ref.watch(profileProvider(widget.botId));
    if (p == null) return Scaffold(appBar: AppBar(title: Text(l.botSkills)), body: const SizedBox.shrink());
    final skills = p.skills;
    final on = skills.where((x) => x.enabled).length;
    return Scaffold(
      appBar: AppBar(title: Text(l.botSkills)),
      floatingActionButton: FloatingActionButton.extended(heroTag: 'add-skill', icon: const Icon(Icons.add), label: Text(l.addSkill), onPressed: () => unawaited(_add(p))),
      body: ManageList(children: [
        GroupFooter(l.skillsHint(p.name)),
        if (skills.isEmpty) EmptyNote(icon: Icons.extension_outlined, title: l.noSkillsTitle, body: l.noSkillsBody),
        if (skills.isNotEmpty) ...[
          GroupHeader(l.skillsCount(skills.length), trailing: Text(l.skillsOnOf(on, kSkillsOn), style: TextStyle(fontSize: 12.5, color: on >= kSkillsOn ? warnColor(context) : cs.outline))),
          Group(children: [
            for (final s in skills)
              ListTile(
                contentPadding: const EdgeInsets.only(left: 16, right: 4),
                onTap: () => unawaited(push<void>(context, SkillEditPage(botId: p.id, skill: s), dialog: s.source == 'own' && !s.linked)),
                title: Row(children: [
                  Flexible(child: Text(s.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(color: s.enabled ? cs.onSurface : cs.outline))),
                  const SizedBox(width: 6),
                  Tag(skillSourceLabel(l, s), color: cs.outline),
                ]),
                subtitle: Text(s.description.isNotEmpty ? s.description : l.noDescription, maxLines: 2, overflow: TextOverflow.ellipsis),
                trailing: _busy == (s.id.isNotEmpty ? s.id : s.name)
                    ? const Padding(padding: EdgeInsets.all(12), child: kSmallSpinner)
                    : Switch(value: s.enabled, onChanged: _busy.isNotEmpty ? null : (v) => unawaited(_toggle(p, s, v))),
              ),
          ]),
        ],
        const SizedBox(height: 72),
      ]),
    );
  }
}

/// One skill: a skill of its own is edited here (name, when to use it, its instructions); another is shown with where
/// it comes from. Either can be removed.
class SkillEditPage extends ConsumerStatefulWidget {
  const SkillEditPage({super.key, required this.botId, this.skill});

  final String botId;

  /// Null for a new one.
  final SkillRow? skill;

  @override
  ConsumerState<SkillEditPage> createState() => _SkillEditPageState();
}

class _SkillEditPageState extends ConsumerState<SkillEditPage> {
  late final _name = TextEditingController(text: widget.skill?.name ?? '');
  late final _description = TextEditingController(text: widget.skill?.description ?? '');
  late final _content = TextEditingController(text: widget.skill?.content ?? '');
  bool _busy = false;

  bool get _editable => widget.skill == null || (widget.skill!.source == 'own' && !widget.skill!.linked);

  @override
  void initState() {
    super.initState();
    _name.addListener(() => setState(() {}));
  }

  @override
  void dispose() {
    for (final c in [_name, _description, _content]) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> _save() async {
    final l = AppLocalizations.of(context);
    final p = ref.read(profileProvider(widget.botId));
    final name = _name.text.trim();
    if (p == null || name.isEmpty || _busy) return;
    final prev = widget.skill;
    if (p.skills.any((x) => !identical(x.raw, prev?.raw) && x.name.toLowerCase() == name.toLowerCase())) return sayDone(context, l.skillNameTaken(name), '');
    if (prev == null && p.skills.length >= kSkillsMax) return sayDone(context, l.skillsFull(kSkillsMax), '');
    final off = prev == null && p.skills.where((x) => x.enabled).length >= kSkillsOn;
    final item = SkillRow(raw: {
      ...?prev?.raw,
      'id': prev?.id.isNotEmpty == true ? prev!.id : 'skill-${appNow().microsecondsSinceEpoch.toRadixString(36)}',
      'name': name,
      'source': prev?.source.isNotEmpty == true ? prev!.source : 'own',
      'description': _description.text.trim(),
      'content': _content.text,
      'enabled': prev == null ? !off : prev.enabled,
    });
    final next = prev == null ? [...p.skills, item] : [for (final x in p.skills) identical(x.raw, prev.raw) ? item : x];
    setState(() => _busy = true);
    final why = await saveBot(ref, widget.botId, {'skills': [for (final s in next) s.raw]});
    if (!mounted) return;
    setState(() => _busy = false);
    sayDone(context, why, off ? '${l.skillSaved} ${l.offN(1, kSkillsOn)}' : l.skillSaved);
    if (why == null) Navigator.of(context).pop();
  }

  Future<void> _remove() async {
    final l = AppLocalizations.of(context);
    final s = widget.skill;
    final p = ref.read(profileProvider(widget.botId));
    if (s == null || p == null) return;
    if (!await confirmAction(context, title: l.deleteSkillTitle(s.name), body: l.deleteSkillBody, action: l.delete)) return;
    if (!mounted) return;
    setState(() => _busy = true);
    final why = await saveBot(ref, widget.botId, {'skills': [for (final x in p.skills) if (!identical(x.raw, s.raw)) x.raw]});
    if (!mounted) return;
    setState(() => _busy = false);
    sayDone(context, why, l.skillDeleted);
    if (why == null) Navigator.of(context).pop();
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final s = widget.skill;
    if (!_editable && s != null) {
      return Scaffold(
        appBar: AppBar(title: Text(s.name)),
        body: ManageList(children: [
          Group(children: [
            ValueRow(title: l.skillSource, value: skillSourceLabel(l, s), trailing: Text(skillSourceLabel(l, s), style: TextStyle(color: cs.onSurfaceVariant))),
            if (s.origin.isNotEmpty) ValueRow(title: l.skillOrigin, subtitle: s.origin, maxLines: 3, trailing: const SizedBox.shrink()),
            if (s.dir.isNotEmpty) ValueRow(title: l.skillFolder, subtitle: s.dir, maxLines: 3, trailing: const SizedBox.shrink()),
          ]),
          GroupHeader(l.skillDescription),
          Group(children: [Padding(padding: const EdgeInsets.all(16), child: Text(s.description.isNotEmpty ? s.description : l.noDescription))]),
          if (s.content.isNotEmpty) ...[
            GroupHeader(l.skillContent),
            Group(children: [Padding(padding: const EdgeInsets.all(16), child: MarkdownText(s.content))]),
          ],
          const SizedBox(height: 16),
          Group(children: [ValueRow(title: l.removeSkill, danger: true, trailing: _busy ? kSmallSpinner : const SizedBox.shrink(), onTap: _busy ? null : () => unawaited(_remove()))]),
        ]),
      );
    }
    return Scaffold(
      appBar: AppBar(
        title: Text(s == null ? l.newSkill : l.editSkill),
        actions: [TextButton(onPressed: _busy || _name.text.trim().isEmpty ? null : () => unawaited(_save()), child: _busy ? kSmallSpinner : Text(l.save))],
      ),
      body: ListView(padding: const EdgeInsets.fromLTRB(16, 12, 16, 32), children: [
        TextField(controller: _name, autofocus: s == null, maxLength: 64, decoration: InputDecoration(labelText: l.skillName)),
        const SizedBox(height: 8),
        TextField(controller: _description, maxLines: 3, minLines: 1, decoration: InputDecoration(labelText: l.skillDescription, helperText: l.skillDescriptionHint, helperMaxLines: 3)),
        const SizedBox(height: 16),
        TextField(
          controller: _content,
          minLines: 12,
          maxLines: null,
          keyboardType: TextInputType.multiline,
          decoration: InputDecoration(labelText: l.skillContent, alignLabelWithHint: true, hintText: l.skillContentPlaceholder, helperText: l.skillContentHint, helperMaxLines: 3),
        ),
        if (s != null) ...[
          const SizedBox(height: 24),
          OutlinedButton.icon(
            style: OutlinedButton.styleFrom(foregroundColor: cs.error),
            onPressed: _busy ? null : () => unawaited(_remove()),
            icon: const Icon(Icons.delete_outline),
            label: Text(l.removeSkill),
          ),
        ],
      ]),
    );
  }
}

/// Harness's installed skills, ticked to add by name (they stay up to date).
class HarnessSkillsPage extends ConsumerStatefulWidget {
  const HarnessSkillsPage({super.key, required this.botId});

  final String botId;

  @override
  ConsumerState<HarnessSkillsPage> createState() => _HarnessSkillsPageState();
}

class _HarnessSkillsPageState extends ConsumerState<HarnessSkillsPage> {
  final _picked = <String>{};
  final _filter = TextEditingController();
  bool _busy = false;

  @override
  void dispose() {
    _filter.dispose();
    super.dispose();
  }

  Future<void> _addPicked(BotProfile p, List<({String name, String description})> all) async {
    final l = AppLocalizations.of(context);
    final have = {for (final s in p.skills) s.name.toLowerCase()};
    final fresh = [for (final x in all) if (_picked.contains(x.name) && !have.contains(x.name.toLowerCase())) x];
    if (p.skills.length + fresh.length > kSkillsMax) return sayDone(context, l.skillsRoom(kSkillsMax, (kSkillsMax - p.skills.length).clamp(0, kSkillsMax)), '');
    final room = (kSkillsOn - p.skills.where((x) => x.enabled).length).clamp(0, kSkillsOn);
    final add = [
      for (var i = 0; i < fresh.length; i++) SkillRow(raw: {'name': fresh[i].name, 'source': 'dsh', 'enabled': i < room, 'description': fresh[i].description}),
    ];
    final off = add.length - (room < add.length ? room : add.length);
    setState(() => _busy = true);
    final why = await saveBot(ref, widget.botId, {'skills': [for (final s in [...p.skills, ...add]) s.raw]});
    if (!mounted) return;
    setState(() => _busy = false);
    sayDone(context, why, off > 0 ? '${l.addedN(add.length)} ${l.offN(off, kSkillsOn)}' : l.addedN(add.length));
    if (why == null) Navigator.of(context).pop();
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final p = ref.watch(profileProvider(widget.botId));
    final catalog = ref.watch(catalogProvider);
    final all = catalog.value?.skills ?? const [];
    final have = {for (final s in p?.skills ?? const <SkillRow>[]) s.name.toLowerCase()};
    final q = _filter.text.trim().toLowerCase();
    final shown = [for (final s in all) if (q.isEmpty || '${s.name} ${s.description}'.toLowerCase().contains(q)) s];
    return Scaffold(
      appBar: AppBar(
        title: Text(l.harnessPickerTitle),
        actions: [
          TextButton(
            onPressed: _busy || _picked.isEmpty || p == null ? null : () => unawaited(_addPicked(p, all)),
            child: _busy ? kSmallSpinner : Text(_picked.isEmpty ? l.add : l.addN(_picked.length)),
          ),
        ],
      ),
      body: AsyncBody(
        value: catalog,
        onRetry: () => ref.invalidate(catalogProvider),
        data: (_) => ManageList(children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 4, 16, 4),
            child: TextField(
              controller: _filter,
              onChanged: (_) => setState(() {}),
              decoration: InputDecoration(prefixIcon: const Icon(Icons.search_rounded), hintText: l.searchSkills(all.length), isDense: true),
            ),
          ),
          GroupFooter(l.harnessPickerNote),
          if (all.isEmpty) GroupFooter(l.noSharedSkills),
          if (all.isNotEmpty && shown.isEmpty) GroupFooter(l.noSkillMatch),
          if (shown.isNotEmpty)
            Group(children: [
              for (final s in shown)
                CheckboxListTile(
                  value: have.contains(s.name.toLowerCase()) || _picked.contains(s.name),
                  onChanged: have.contains(s.name.toLowerCase()) ? null : (v) => setState(() => v == true ? _picked.add(s.name) : _picked.remove(s.name)),
                  title: Text(s.name),
                  subtitle: Text(
                    have.contains(s.name.toLowerCase()) ? l.nameTaken : (s.description.isNotEmpty ? s.description : l.noDescription),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(color: cs.onSurfaceVariant),
                  ),
                ),
            ]),
        ]),
      ),
    );
  }
}

/// Skills read from a GitHub repository (`owner/repo[/path]` or a URL), ticked to import with their files.
class GithubSkillsPage extends ConsumerStatefulWidget {
  const GithubSkillsPage({super.key, required this.botId});

  final String botId;

  @override
  ConsumerState<GithubSkillsPage> createState() => _GithubSkillsPageState();
}

class _GithubSkillsPageState extends ConsumerState<GithubSkillsPage> {
  final _repo = TextEditingController(text: 'anthropics/skills');
  bool _reading = false;
  bool _importing = false;
  String _error = '';
  ({String owner, String repo, String ref, List<({String name, String description, String path, int files})> skills})? _found;
  final _picked = <String>{};

  @override
  void dispose() {
    _repo.dispose();
    super.dispose();
  }

  Future<void> _read() async {
    final l = AppLocalizations.of(context);
    final repo = _repo.text.trim();
    if (repo.isEmpty || _reading) return;
    setState(() {
      _reading = true;
      _error = '';
      _found = null;
      _picked.clear();
    });
    final (r, why) = await ref.read(botsProvider.notifier).post('skills/github', {'repo': repo}, timeout: const Duration(seconds: 60));
    if (!mounted) return;
    setState(() {
      _reading = false;
      if (why != null) {
        _error = why.isNotEmpty ? why : l.githubFailed;
        return;
      }
      _found = (
        owner: jStr(r['owner']),
        repo: jStr(r['repo']),
        ref: jStr(r['ref']),
        skills: [
          for (final s in jList(r['skills']).map(jMap))
            (name: jStr(s['name']), description: jStr(s['description']), path: jStr(s['path']), files: jInt(s['files'])),
        ],
      );
    });
  }

  Future<void> _import() async {
    final l = AppLocalizations.of(context);
    final f = _found;
    if (f == null || _picked.isEmpty || _importing) return;
    setState(() => _importing = true);
    final items = [
      for (final s in f.skills)
        if (_picked.contains(s.path)) {'repo': '${f.owner}/${f.repo}', if (f.ref.isNotEmpty) 'ref': f.ref, 'path': s.path},
    ];
    final (r, why) = await ref.read(botsProvider.notifier).post('skills/import', {'botId': widget.botId, 'items': items}, timeout: const Duration(seconds: 120));
    if (!mounted) return;
    setState(() => _importing = false);
    if (why != null) return sayDone(context, why.isNotEmpty ? why : l.importFailed, '');
    final added = jList(r['added']).length;
    final updated = jList(r['updated']).length;
    final off = jList(r['off']).length;
    final skipped = jList(r['skipped']).length;
    sayDone(context, null, [
      l.importedN(added),
      if (updated > 0) l.updatedN(updated),
      if (skipped > 0) l.skippedN(skipped),
      if (off > 0) l.offN(off, kSkillsOn),
    ].join(' '));
    Navigator.of(context).pop();
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final have = {for (final s in ref.watch(profileProvider(widget.botId))?.skills ?? const <SkillRow>[]) s.name.toLowerCase()};
    final f = _found;
    return Scaffold(
      appBar: AppBar(
        title: Text(l.githubPickerTitle),
        actions: [
          TextButton(
            onPressed: _importing || _picked.isEmpty ? null : () => unawaited(_import()),
            child: _importing ? kSmallSpinner : Text(_picked.isEmpty ? l.importAction : l.importN(_picked.length)),
          ),
        ],
      ),
      body: ManageList(children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
          child: Row(children: [
            Expanded(
              child: TextField(
                controller: _repo,
                autocorrect: false,
                keyboardType: TextInputType.url,
                textInputAction: TextInputAction.search,
                onSubmitted: (_) => unawaited(_read()),
                decoration: InputDecoration(hintText: 'owner/repo', isDense: true),
              ),
            ),
            const SizedBox(width: 8),
            FilledButton(onPressed: _reading ? null : () => unawaited(_read()), child: _reading ? kSmallSpinner : Text(l.browse)),
          ]),
        ),
        GroupFooter(l.githubNote),
        if (_error.isNotEmpty) Padding(padding: const EdgeInsets.fromLTRB(32, 8, 32, 0), child: Text(_error, style: TextStyle(color: cs.error))),
        if (f != null) ...[
          GroupHeader(l.foundSkills(f.skills.length)),
          Group(children: [
            for (final s in f.skills)
              CheckboxListTile(
                value: _picked.contains(s.path),
                onChanged: (v) => setState(() => v == true ? _picked.add(s.path) : _picked.remove(s.path)),
                title: Text(s.name),
                subtitle: Text(
                  [if (have.contains(s.name.toLowerCase())) l.reimport, if (s.description.isNotEmpty) s.description, l.nFiles(s.files)].join(' · '),
                  maxLines: 3,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
          ]),
        ],
      ]),
    );
  }
}
