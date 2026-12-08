import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/board.dart';
import '../l10n/app_localizations.dart';
import '../state/board_state.dart';
import 'board_widgets.dart';
import 'chat_page.dart';

void openProjects(BuildContext context) {
  unawaited(Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const ProjectsPage())));
}

/// The projects cards are filed under (the panel's `ProjectsModal`): list, add, change and remove them.
class ProjectsPage extends ConsumerWidget {
  const ProjectsPage({super.key});

  Future<void> _remove(BuildContext context, WidgetRef ref, Project p) async {
    final l = AppLocalizations.of(context);
    final ok = await showDialog<bool>(
      context: context,
      builder: (d) => AlertDialog(
        title: Text(l.projectRemoveTitle(p.name)),
        content: Text(l.projectRemoveBody),
        actions: [
          TextButton(onPressed: () => Navigator.pop(d, false), child: Text(l.cancel)),
          FilledButton(style: FilledButton.styleFrom(backgroundColor: Theme.of(d).colorScheme.error), onPressed: () => Navigator.pop(d, true), child: Text(l.projectRemove)),
        ],
      ),
    );
    if (ok != true || !context.mounted) return;
    final (cards, why) = await ref.read(projectsProvider.notifier).remove(p.id);
    if (context.mounted) sayRefusal(context, why, l.projectRemoved(cards));
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final data = ref.watch(projectsProvider);
    final items = data.items;
    return Scaffold(
      appBar: AppBar(title: Text(l.projects)),
      floatingActionButton: FloatingActionButton.extended(
        heroTag: 'new-project',
        icon: const Icon(Icons.add),
        label: Text(l.projectNew),
        onPressed: () => unawaited(Navigator.of(context).push(MaterialPageRoute<void>(fullscreenDialog: true, builder: (_) => const ProjectForm()))),
      ),
      body: Column(children: [
        const LinkBanner(),
        Expanded(
          child: items == null
              ? Center(child: data.failed ? Text(l.actionFailed) : const CircularProgressIndicator())
              : ListView(padding: const EdgeInsets.only(bottom: 96), children: [
                  Padding(padding: const EdgeInsets.fromLTRB(16, 12, 16, 8), child: Text(l.projectsIntro, style: TextStyle(fontSize: 13, color: cs.onSurfaceVariant, height: 1.5))),
                  if (items.isEmpty) Padding(padding: const EdgeInsets.all(16), child: Text(l.projectsEmpty, style: TextStyle(color: cs.outline))),
                  for (final p in items)
                    ListTile(
                      leading: CardRefChip(p.key),
                      title: Text(p.name, maxLines: 1, overflow: TextOverflow.ellipsis),
                      subtitle: Text([p.dir.isNotEmpty ? p.dir : l.projectNoDir, if (p.repo.isNotEmpty) 'GitHub ${p.repo}'].join(' · '), maxLines: 2, overflow: TextOverflow.ellipsis),
                      onTap: () => unawaited(Navigator.of(context).push(MaterialPageRoute<void>(fullscreenDialog: true, builder: (_) => ProjectForm(project: p)))),
                      trailing: IconButton(tooltip: l.projectRemove, icon: const Icon(Icons.delete_outline), onPressed: () => unawaited(_remove(context, ref, p))),
                    ),
                ]),
        ),
      ]),
    );
  }
}

/// A new project, or one being changed: name, key, folder, GitHub repository, brief. The folder is typed: choosing one
/// takes the computer's folder dialog, which only the panel has.
class ProjectForm extends ConsumerStatefulWidget {
  const ProjectForm({super.key, this.project});

  final Project? project;

  @override
  ConsumerState<ProjectForm> createState() => _ProjectFormState();
}

class _ProjectFormState extends ConsumerState<ProjectForm> {
  late final _name = TextEditingController(text: widget.project?.name ?? '');
  late final _key = TextEditingController(text: widget.project?.key ?? '');
  late final _dir = TextEditingController(text: widget.project?.dir ?? '');
  late final _repo = TextEditingController(text: widget.project?.repo ?? '');
  late final _brief = TextEditingController(text: widget.project?.brief ?? '');
  String _error = '';
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    _name.addListener(() => setState(() {}));
  }

  @override
  void dispose() {
    for (final c in [_name, _key, _dir, _repo, _brief]) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> _save() async {
    if (_busy || _name.text.trim().isEmpty) return;
    final l = AppLocalizations.of(context);
    setState(() {
      _busy = true;
      _error = '';
    });
    final why = await ref.read(projectsProvider.notifier).save(
          id: widget.project?.id ?? '',
          name: _name.text.trim(),
          key: _key.text.trim().toUpperCase(),
          dir: _dir.text.trim(),
          repo: _repo.text.trim(),
          brief: _brief.text,
        );
    if (!mounted) return;
    setState(() => _busy = false);
    if (why != null) {
      setState(() => _error = why.isNotEmpty ? why : l.actionFailed);
      return;
    }
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(l.projectSaved)));
    Navigator.of(context).pop();
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final p = widget.project;
    InputDecoration deco(String label, {String? hint, String? helper}) =>
        InputDecoration(labelText: label, hintText: hint, helperText: helper, helperMaxLines: 4, border: const OutlineInputBorder(), alignLabelWithHint: true);
    return Scaffold(
      appBar: AppBar(
        title: Text(p == null ? l.projectNew : l.projectEditTitle(p.key)),
        actions: [
          TextButton(
            onPressed: _busy || _name.text.trim().isEmpty ? null : () => unawaited(_save()),
            child: _busy ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2)) : Text(l.save),
          ),
        ],
      ),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(16, 16, 16, 32),
        children: [
          TextField(controller: _name, maxLength: 60, autofocus: p == null, decoration: deco(l.projectName)),
          const SizedBox(height: 8),
          TextField(
            controller: _key,
            maxLength: 6,
            textCapitalization: TextCapitalization.characters,
            autocorrect: false,
            decoration: deco(l.projectKey, hint: l.projectKeyAuto, helper: l.projectKeyHint),
          ),
          const SizedBox(height: 12),
          TextField(controller: _dir, autocorrect: false, decoration: deco(l.projectDir, hint: '~/code/app', helper: '${l.projectDirHint}\n${l.projectDirPhone}')),
          const SizedBox(height: 12),
          TextField(controller: _repo, autocorrect: false, decoration: deco(l.projectRepo, hint: l.projectRepoPlaceholder, helper: l.projectRepoHint)),
          const SizedBox(height: 12),
          TextField(controller: _brief, minLines: 5, maxLines: 14, maxLength: 4000, decoration: deco(l.projectBrief, hint: l.projectBriefPlaceholder, helper: l.projectBriefHint)),
          if (_error.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 8), child: Text(_error, style: TextStyle(color: cs.error))),
        ],
      ),
    );
  }
}
