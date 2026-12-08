import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/board.dart';
import '../core/models.dart';
import '../l10n/app_localizations.dart';
import '../state/board_state.dart';
import '../state/providers.dart';
import 'chat_page.dart';
import 'composer.dart';

/// Opens the new card form, filed under [project] to start with.
void openNewCard(BuildContext context, {String project = ''}) {
  unawaited(Navigator.of(context).push(MaterialPageRoute<void>(fullscreenDialog: true, builder: (_) => NewCardPage(project: project))));
}

/// A new card (the panel's `CardForm`): a title, a description, images and files, a project, who takes it, and the card
/// it waits for. Start sends it out now (or once the card it waits for is done); Add to To do keeps it for later.
class NewCardPage extends ConsumerStatefulWidget {
  const NewCardPage({super.key, this.project = ''});

  final String project;

  @override
  ConsumerState<NewCardPage> createState() => _NewCardPageState();
}

class _NewCardPageState extends ConsumerState<NewCardPage> {
  final _title = TextEditingController();
  final _description = TextEditingController();
  final _att = Attachments();
  late String _project = widget.project;
  String _who = '';
  String _after = '';
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    _title.addListener(_changed);
    _att.addListener(_changed);
  }

  @override
  void dispose() {
    _title.dispose();
    _description.dispose();
    _att.dispose();
    super.dispose();
  }

  void _changed() {
    if (mounted) setState(() {});
  }

  bool get _blocked => _busy || _att.uploading || _title.text.trim().isEmpty;

  Future<void> _submit({required bool start}) async {
    if (_blocked) return;
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final rows = ref.read(boardProvider).items ?? const <NeedRow>[];
    final afterCard = rows.where((r) => r.id == _after).firstOrNull;
    setState(() => _busy = true);
    final r = await ref.read(boardProvider.notifier).create(
          title: _title.text.trim(),
          description: _description.text,
          projectId: _project,
          assignee: _who,
          start: start,
          after: _after,
          images: _att.ready,
          files: [..._att.files],
        );
    if (!mounted) return;
    setState(() => _busy = false);
    final messenger = ScaffoldMessenger.maybeOf(context);
    if (r.refused != null) {
      messenger?.showSnackBar(SnackBar(content: Text(r.refused!.isNotEmpty ? r.refused! : l.actionFailed), backgroundColor: cs.error));
      return;
    }
    final text = r.startError.isNotEmpty
        ? l.cardNotStarted(r.startError)
        : (start ? (afterCard != null ? l.cardQueued(afterCard.ref.isNotEmpty ? afterCard.ref : afterCard.title) : l.cardStarted) : l.cardFiled);
    messenger?.showSnackBar(SnackBar(content: Text(text), backgroundColor: r.startError.isNotEmpty ? cs.error : null));
    Navigator.of(context).pop();
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final s = ref.watch(botsProvider.select((v) => v.shown));
    final projects = ref.watch(projectsProvider).items ?? const <Project>[];
    final rows = ref.watch(boardProvider).items ?? const <NeedRow>[];
    final cards = waitable([for (final r in rows) if (r.status != 'done') r], '');
    final front = s?.bot(s.primaryId) ?? s?.bots.where((b) => b.isDispatcher).firstOrNull;
    final mates = [for (final b in s?.bots ?? const <Bot>[]) if (b.id != front?.id) b];
    final afterCard = cards.where((r) => r.id == _after).firstOrNull;
    final scope = 'card=1${_project.isNotEmpty ? '&project=${Uri.encodeQueryComponent(_project)}' : ''}';
    final hint = TextStyle(fontSize: 12, color: cs.outline, height: 1.45);
    return Scaffold(
      appBar: AppBar(title: Text(l.newCard)),
      body: Column(children: [
        const LinkBanner(),
        Expanded(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
            children: [
              TextField(
                controller: _title,
                autofocus: true,
                maxLength: 80,
                textInputAction: TextInputAction.next,
                decoration: InputDecoration(labelText: l.cardTitle, hintText: l.cardTitlePlaceholder, border: const OutlineInputBorder()),
              ),
              const SizedBox(height: 8),
              TextField(
                controller: _description,
                minLines: 4,
                maxLines: 12,
                maxLength: 20000,
                decoration: InputDecoration(labelText: l.cardDescription, hintText: l.cardDescriptionPlaceholder, helperText: l.cardDescriptionHint, helperMaxLines: 3, border: const OutlineInputBorder(), alignLabelWithHint: true),
              ),
              const SizedBox(height: 12),
              Text(l.cardAttachments, style: Theme.of(context).textTheme.titleSmall),
              const SizedBox(height: 2),
              Text(l.cardAttachmentsHint, style: hint),
              AttachmentStrip(att: _att),
              Wrap(spacing: 8, children: [
                OutlinedButton.icon(onPressed: _busy ? null : () => unawaited(_att.pickImages(context, ref, camera: false)), icon: const Icon(Icons.photo_library_outlined, size: 18), label: Text(l.attachPhotos)),
                OutlinedButton.icon(onPressed: _busy ? null : () => unawaited(_att.pickImages(context, ref, camera: true)), icon: const Icon(Icons.photo_camera_outlined, size: 18), label: Text(l.attachCamera)),
                OutlinedButton.icon(onPressed: _busy ? null : () => unawaited(_att.pickFile(context, scope)), icon: const Icon(Icons.description_outlined, size: 18), label: Text(l.attachFile)),
              ]),
              const SizedBox(height: 16),
              DropdownButtonFormField<String>(
                initialValue: projects.any((p) => p.id == _project) ? _project : '',
                decoration: InputDecoration(labelText: l.cardProject, border: const OutlineInputBorder()),
                isExpanded: true,
                items: [
                  DropdownMenuItem(value: '', child: Text(l.noProject)),
                  for (final p in projects) DropdownMenuItem(value: p.id, child: Text('${p.key} · ${p.name}', overflow: TextOverflow.ellipsis)),
                ],
                onChanged: (v) => setState(() => _project = v ?? ''),
              ),
              if (mates.isNotEmpty) ...[
                const SizedBox(height: 12),
                DropdownButtonFormField<String>(
                  initialValue: _who,
                  decoration: InputDecoration(labelText: l.cardAssignee, border: const OutlineInputBorder()),
                  isExpanded: true,
                  items: [
                    DropdownMenuItem(value: '', child: Text(l.cardToDispatcher(front?.displayName ?? l.dispatcher), overflow: TextOverflow.ellipsis)),
                    for (final b in mates) DropdownMenuItem(value: b.id, child: Text('${b.displayName} (@${b.handle})', overflow: TextOverflow.ellipsis)),
                  ],
                  onChanged: (v) => setState(() => _who = v ?? ''),
                ),
              ],
              if (cards.isNotEmpty) ...[
                const SizedBox(height: 12),
                DropdownButtonFormField<String>(
                  initialValue: _after,
                  decoration: InputDecoration(labelText: l.cardAfter, helperText: _after.isNotEmpty ? l.cardAfterHint : null, helperMaxLines: 3, border: const OutlineInputBorder()),
                  isExpanded: true,
                  items: [
                    DropdownMenuItem(value: '', child: Text(l.cardAfterNone)),
                    for (final r in cards) DropdownMenuItem(value: r.id, child: Text(r.label, overflow: TextOverflow.ellipsis)),
                  ],
                  onChanged: (v) => setState(() => _after = v ?? ''),
                ),
              ],
              const SizedBox(height: 12),
              Text(_who.isNotEmpty ? l.cardDirectHint : l.cardDispatcherHint, style: hint),
            ],
          ),
        ),
        SafeArea(
          top: false,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
            child: Row(children: [
              // Waiting for another card is To do already: one button, which says when it starts.
              if (_after.isEmpty) Expanded(child: OutlinedButton(onPressed: _blocked ? null : () => unawaited(_submit(start: false)), child: Text(l.cardLater))),
              if (_after.isEmpty) const SizedBox(width: 10),
              Expanded(
                child: FilledButton(
                  onPressed: _blocked || front == null ? null : () => unawaited(_submit(start: true)),
                  child: _busy
                      ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
                      : Text(afterCard != null ? l.cardStartAfter(afterCard.ref.isNotEmpty ? afterCard.ref : afterCard.title) : l.cardStart, overflow: TextOverflow.ellipsis),
                ),
              ),
            ]),
          ),
        ),
      ]),
    );
  }
}
