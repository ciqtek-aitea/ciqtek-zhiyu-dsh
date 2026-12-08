// A bot's profile, as the panel's Profile, Skills and Apps tabs: who it is, its model and team, its skills, abilities
// and apps, its approvals, and making it the dispatcher or removing it. Each change is saved as it is made.

import 'dart:async';
import 'dart:convert';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:image_picker/image_picker.dart';
import 'package:material_ui/material_ui.dart';

import '../core/manage.dart';
import '../core/models.dart';
import '../l10n/app_localizations.dart';
import '../state/manage_state.dart';
import '../state/providers.dart';
import 'apps_page.dart';
import 'avatar.dart';
import 'chat_page.dart';
import 'chat_widgets.dart';
import 'manage_widgets.dart';
import 'memory_page.dart';
import 'schedules_page.dart';
import 'skills_page.dart';
import 'theme.dart';

void openProfile(BuildContext context, String botId) => unawaited(push<void>(context, BotProfilePage(botId: botId)));

/// A team's name in the person's language.
String teamNameOf(BotsState? s, String id, String lang) {
  for (final t in s?.teams ?? const <TeamView>[]) {
    if (t.id == id) return t.name(lang);
  }
  return id;
}

class BotProfilePage extends ConsumerStatefulWidget {
  const BotProfilePage({super.key, required this.botId});

  final String botId;

  @override
  ConsumerState<BotProfilePage> createState() => _BotProfilePageState();
}

class _BotProfilePageState extends ConsumerState<BotProfilePage> {
  /// What is being saved now, so its row shows a spinner: a field's name.
  String _busy = '';

  Future<void> _save(String what, Map<String, Object?> fields, {String? ok}) async {
    final l = AppLocalizations.of(context);
    setState(() => _busy = what);
    final why = await saveBot(ref, widget.botId, fields);
    if (!mounted) return;
    setState(() => _busy = '');
    sayDone(context, why, ok ?? l.saved);
  }

  Future<void> _editName(BotProfile p) async {
    final l = AppLocalizations.of(context);
    final v = await editText(context, title: l.botName, initial: p.name, maxLength: 60);
    if (v != null) await _save('name', {'name': v});
  }

  Future<void> _editHandle(BotProfile p) async {
    final l = AppLocalizations.of(context);
    final v = await editText(context, title: l.botHandle, initial: p.handle, help: l.botHandleHint, maxLength: 32, keyboard: TextInputType.visiblePassword);
    if (v == null || !mounted) return;
    final s = ref.read(botsProvider).state;
    if (!kHandleRe.hasMatch(v)) return sayDone(context, l.botHandleInvalid, '');
    if (s != null && s.bots.any((b) => b.id != p.id && b.handle == v)) return sayDone(context, l.botHandleTaken, '');
    await _save('handle', {'handle': v});
  }

  Future<void> _editBio(BotProfile p) async {
    final l = AppLocalizations.of(context);
    final v = await editText(context, title: l.botBio, initial: p.bio, help: l.botBioHint, hint: l.botBioPlaceholder, maxLength: 300, allowEmpty: true);
    if (v != null) await _save('bio', {'bio': v});
  }

  Future<void> _editPersona(BotProfile p) async {
    final l = AppLocalizations.of(context);
    final v = await editText(context, title: l.botPersona, initial: p.persona, help: l.botPersonaHint, hint: l.botPersonaPlaceholder, multiline: true, maxLength: 20000, allowEmpty: true);
    if (v != null) await _save('persona', {'persona': v});
  }

  Future<void> _pickModel(BotProfile p, Catalog c) async {
    final picked = await push<ModelRef?>(context, ModelPickerPage(catalog: c, current: p.model, routing: p.isDispatcher && (ref.read(botsProvider).state?.routerActive ?? false)));
    if (!mounted || picked == null) return;
    // A pick of the default comes back with no model.
    await _save('model', {'model': picked.model.isEmpty ? null : picked.toJson()});
  }

  Future<void> _pickTeam(BotProfile p) async {
    final l = AppLocalizations.of(context);
    final s = ref.read(botsProvider).state;
    final lang = langOf(context);
    final picked = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      builder: (sheet) => SafeArea(
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          RadioGroup<String>(
            groupValue: p.team,
            onChanged: (v) => Navigator.pop(sheet, v),
            child: Column(mainAxisSize: MainAxisSize.min, children: [
              RadioListTile<String>(value: '', title: Text(l.noTeam)),
              for (final t in s?.teams ?? const <TeamView>[]) RadioListTile<String>(value: t.id, title: Text(t.name(lang)), secondary: _Dot(t.color)),
            ]),
          ),
        ]),
      ),
    );
    if (picked == null || picked == p.team) return;
    await _save('team', {'team': picked});
  }

  Future<void> _setLead(BotProfile p, bool on) => _save('lead', {'lead': on});

  Future<void> _autoApprove(BotProfile p, bool on) async {
    final l = AppLocalizations.of(context);
    if (on && !await confirmAction(context, title: l.autoApproveSwitch, body: l.autoApproveOn(p.name), action: l.autoApproveTurnOn)) return;
    await _save('autoApprove', {'autoApprove': on});
  }

  Future<void> _makeDispatcher(BotProfile p) async {
    final l = AppLocalizations.of(context);
    if (!await confirmAction(context, title: l.setDispatcherTitle(p.name), body: l.dispatcherHint, action: l.setDispatcher, danger: false)) return;
    if (!mounted) return;
    setState(() => _busy = 'primary');
    final why = await ref.read(botsProvider.notifier).act('primary', {'id': p.id});
    if (!mounted) return;
    setState(() => _busy = '');
    sayDone(context, why, l.nowDispatcher(p.name));
  }

  Future<void> _delete(BotProfile p) async {
    final l = AppLocalizations.of(context);
    if (!await confirmAction(context, title: l.deleteBotTitle(p.name), body: l.deleteBotBody(p.name), action: l.deleteBot)) return;
    if (!mounted) return;
    setState(() => _busy = 'delete');
    final why = await ref.read(botsProvider.notifier).act('delete', {'id': p.id});
    if (!mounted) return;
    setState(() => _busy = '');
    if (why == null) Navigator.of(context).pop();
    sayDone(context, why, l.botDeleted(p.name));
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final lang = langOf(context);
    final p = ref.watch(profileProvider(widget.botId));
    final s = ref.watch(botsProvider.select((v) => v.state));
    final catalog = ref.watch(catalogProvider).value;
    final bot = s?.bot(widget.botId);
    if (p == null || bot == null) {
      return Scaffold(appBar: AppBar(), body: Center(child: s == null ? const CircularProgressIndicator() : Text(l.botGone)));
    }
    final api = ref.watch(currentLinkProvider)?.api;
    final model = catalog?.modelRow(p.model);
    final modelText = p.model == null ? l.modelDefault : (model?.shown ?? p.model!.model);
    final otherLead = p.team.isEmpty ? null : s?.bots.where((b) => b.id != p.id && b.team == p.team && b.lead).firstOrNull;
    final teamName = p.team.isEmpty ? '' : teamNameOf(s, p.team, lang);
    final skillsOn = p.skills.where((x) => x.enabled).length;
    final apps = ref.watch(teamAppsProvider);
    final connected = apps.where((a) => p.connections.contains(a.id)).toList();
    final issues = p.appIssues;
    Widget spin(String what) => _busy == what ? kSmallSpinner : const SizedBox.shrink();
    return Scaffold(
      appBar: AppBar(
        title: Text(p.name.isNotEmpty ? p.name : '@${p.handle}'),
        actions: [IconButton(tooltip: l.openChat, icon: const Icon(Icons.chat_bubble_outline_rounded), onPressed: () => openChat(context, p.id))],
      ),
      body: ManageList(children: [
        // Its face, name and place.
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 8),
          child: Column(children: [
            GestureDetector(
              onTap: () => unawaited(showAvatarSheet(context, ref, p, bot, catalog)),
              child: Stack(children: [
                BotAvatarView(bot: bot, api: api, size: 84),
                Positioned(
                  right: 0,
                  bottom: 0,
                  child: Container(
                    padding: const EdgeInsets.all(5),
                    decoration: BoxDecoration(color: cs.surfaceContainerLowest, shape: BoxShape.circle, border: Border.all(color: cs.outlineVariant)),
                    child: bot.avatarPending ? const SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 2)) : Icon(Icons.edit_rounded, size: 14, color: cs.onSurfaceVariant),
                  ),
                ),
              ]),
            ),
            const SizedBox(height: 10),
            Text(p.name, style: const TextStyle(fontSize: 20, fontWeight: FontWeight.w700)),
            const SizedBox(height: 2),
            Text(
              [
                '@${p.handle}',
                if (p.isDispatcher) l.dispatcher,
                if (teamName.isNotEmpty) p.lead ? l.leadsTeam(teamName) : teamName,
              ].join(' · '),
              style: TextStyle(fontSize: 13, color: cs.onSurfaceVariant),
            ),
            if (bot.avatarPending) Padding(padding: const EdgeInsets.only(top: 6), child: Text(l.avatarDrawing, style: TextStyle(fontSize: 12.5, color: cs.primary))),
          ]),
        ),
        GroupHeader(l.secIdentity),
        Group(children: [
          ValueRow(title: l.botName, value: p.name, trailing: _busy == 'name' ? kSmallSpinner : null, onTap: () => unawaited(_editName(p))),
          ValueRow(title: l.botHandle, value: '@${p.handle}', trailing: _busy == 'handle' ? kSmallSpinner : null, onTap: () => unawaited(_editHandle(p))),
          ValueRow(title: l.botBio, subtitle: p.bio.isEmpty ? l.noBio : p.bio, maxLines: 2, trailing: _busy == 'bio' ? kSmallSpinner : null, onTap: () => unawaited(_editBio(p))),
          ValueRow(
            title: l.botPersona,
            subtitle: p.persona.trim().isEmpty ? l.botPersonaEmpty : p.persona.trim(),
            maxLines: 3,
            trailing: _busy == 'persona' ? kSmallSpinner : null,
            onTap: () => unawaited(_editPersona(p)),
          ),
        ]),
        GroupHeader(l.secWork),
        Group(children: [
          ValueRow(
            title: l.botModel,
            value: modelText,
            subtitle: p.model?.effort.isNotEmpty == true ? l.reasoningIs(p.model!.effort) : null,
            trailing: _busy == 'model' ? kSmallSpinner : null,
            onTap: catalog == null ? null : () => unawaited(_pickModel(p, catalog)),
          ),
          if (!p.isDispatcher) ValueRow(title: l.teamField, value: p.team.isEmpty ? l.noTeam : teamName, trailing: _busy == 'team' ? kSmallSpinner : null, onTap: () => unawaited(_pickTeam(p))),
          if (!p.isDispatcher && p.team.isNotEmpty)
            SwitchRow(
              title: l.leadsTeam(teamName),
              subtitle: p.lead ? l.leadsTeamOn(teamName) : (otherLead != null ? l.leadsTeamOther(otherLead.displayName, teamName) : l.leadsTeamOff(teamName)),
              value: p.lead,
              onChanged: _busy.isNotEmpty ? null : (v) => unawaited(_setLead(p, v)),
            ),
        ]),
        if (p.isDispatcher && (s?.routerActive ?? false)) GroupFooter(l.routerModelHint),
        GroupHeader(l.secAbilities),
        Group(children: [
          ValueRow(
            leading: const IconSquare(icon: Icons.auto_stories_rounded, color: Color(0xFF7C5CFF)),
            title: l.botSkills,
            value: p.skills.isEmpty ? '' : l.skillsOnOf(skillsOn, p.skills.length),
            onTap: () => unawaited(push<void>(context, SkillsPage(botId: p.id))),
          ),
          ValueRow(
            leading: const IconSquare(icon: Icons.handyman_rounded, color: Color(0xFF3B82F6)),
            title: l.abilities,
            onTap: catalog == null ? null : () => unawaited(push<void>(context, AbilitiesPage(botId: p.id))),
          ),
          ValueRow(
            leading: const IconSquare(icon: Icons.widgets_rounded, color: Color(0xFF10B981)),
            title: l.appsTitle,
            value: connected.isEmpty ? l.none : '${connected.length}',
            subtitle: issues.isEmpty ? null : l.appsWithIssues(issues.length),
            onTap: () => unawaited(push<void>(context, ConnectionsPage(botId: p.id))),
          ),
          ValueRow(
            leading: const IconSquare(icon: Icons.schedule_rounded, color: Color(0xFFF59E0B)),
            title: l.scheduler,
            onTap: () => unawaited(push<void>(context, SchedulesPage(botId: p.id))),
          ),
          ValueRow(
            leading: const IconSquare(icon: Icons.psychology_alt_rounded, color: Color(0xFFEC4899)),
            title: l.memory,
            value: p.memoryNotes > 0 ? '${p.memoryNotes}' : '',
            onTap: () => unawaited(push<void>(context, MemoryScopePage(scope: p.id, title: l.memoryOf(p.name)))),
          ),
        ]),
        GroupHeader(l.autoApprove),
        Group(children: [
          SwitchRow(title: l.autoApproveSwitch, value: p.autoApprove, onChanged: _busy.isNotEmpty ? null : (v) => unawaited(_autoApprove(p, v))),
        ]),
        GroupFooter(p.autoApprove ? l.autoApproveOn(p.name) : '${l.autoApproveHint(p.name)} ${l.autoApproveOff}'),
        const SizedBox(height: 12),
        Group(children: [
          if (!p.isDispatcher)
            ValueRow(title: l.setDispatcher, trailing: spin('primary'), onTap: _busy.isNotEmpty ? null : () => unawaited(_makeDispatcher(p))),
          if (!p.isDispatcher) ValueRow(title: l.deleteBot, danger: true, trailing: spin('delete'), onTap: _busy.isNotEmpty ? null : () => unawaited(_delete(p))),
          if (p.isDispatcher) ValueRow(title: l.dispatcher, subtitle: l.dispatcherHint, maxLines: 3, trailing: const SizedBox.shrink()),
        ]),
      ]),
    );
  }
}

class _Dot extends StatelessWidget {
  const _Dot(this.hex);

  final String hex;

  @override
  Widget build(BuildContext context) => Container(width: 12, height: 12, decoration: BoxDecoration(color: colorOf(hex, Theme.of(context).colorScheme.outline), shape: BoxShape.circle));
}

// --- the avatar ---------------------------------------------------------------------------

/// What a tap on the avatar offers: a picture from the phone, one drawn by AI, letters, a colour.
Future<void> showAvatarSheet(BuildContext context, WidgetRef ref, BotProfile p, Bot bot, Catalog? catalog) async {
  final l = AppLocalizations.of(context);
  final picked = await showModalBottomSheet<String>(
    context: context,
    showDragHandle: true,
    builder: (sheet) => SafeArea(
      child: Column(mainAxisSize: MainAxisSize.min, children: [
        ListTile(leading: const Icon(Icons.photo_library_outlined), title: Text(l.avatarFromPhotos), onTap: () => Navigator.pop(sheet, 'photo')),
        ListTile(
          leading: const Icon(Icons.auto_awesome_outlined),
          title: Text(l.avatarGenerate),
          subtitle: catalog?.imageGen == true ? null : Text(l.imageGenMissing),
          enabled: catalog?.imageGen == true,
          onTap: () => Navigator.pop(sheet, 'ai'),
        ),
        ListTile(leading: const Icon(Icons.text_fields_rounded), title: Text(l.avatarLetters), onTap: () => Navigator.pop(sheet, 'letters')),
        Padding(
          padding: const EdgeInsets.fromLTRB(20, 8, 20, 16),
          child: Wrap(spacing: 10, runSpacing: 10, children: [
            for (final c in kPalette)
              InkWell(
                customBorder: const CircleBorder(),
                onTap: () => Navigator.pop(sheet, 'color:$c'),
                child: Container(
                  width: 34,
                  height: 34,
                  decoration: BoxDecoration(
                    color: colorOf(c, Colors.grey),
                    shape: BoxShape.circle,
                    border: bot.avatar.color.toLowerCase() == c ? Border.all(color: Theme.of(sheet).colorScheme.onSurface, width: 2.5) : null,
                  ),
                ),
              ),
          ]),
        ),
      ]),
    ),
  );
  if (picked == null || !context.mounted) return;
  final notifier = ref.read(botsProvider.notifier);
  if (picked == 'photo') {
    final x = await ImagePicker().pickImage(source: ImageSource.gallery, maxWidth: 768, maxHeight: 768, imageQuality: 88);
    if (x == null || !context.mounted) return;
    final bytes = await x.readAsBytes();
    if (bytes.length > 2 * 1024 * 1024) {
      if (context.mounted) sayDone(context, l.avatarSize, '');
      return;
    }
    final name = x.name.toLowerCase();
    final type = name.endsWith('.png') ? 'image/png' : name.endsWith('.webp') ? 'image/webp' : name.endsWith('.gif') ? 'image/gif' : 'image/jpeg';
    final (_, why) = await notifier.post('avatar', {'id': p.id, 'dataUrl': 'data:$type;base64,${base64Encode(bytes)}'}, timeout: const Duration(seconds: 60));
    if (context.mounted) sayDone(context, why, l.avatarSaved);
  } else if (picked == 'ai') {
    final style = await editText(context, title: l.avatarGenerate, initial: '', hint: l.generateStylePlaceholder, help: l.generateStyleHint, allowEmpty: true);
    if (style == null && !context.mounted) return;
    if (!context.mounted) return;
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(l.generatingAvatar)));
    final (_, why) = await notifier.post('avatar/generate', {'id': p.id, if ((style ?? '').trim().isNotEmpty) 'style': style!.trim()}, timeout: const Duration(seconds: 150));
    if (context.mounted) sayDone(context, why == null ? null : l.avatarGenFailed(why.isEmpty ? l.actionFailed : why), l.avatarGenerated);
  } else if (picked == 'letters') {
    final v = await editText(context, title: l.avatarLetters, initial: bot.avatar.text, help: l.avatarLettersHint(bot.initials.isNotEmpty ? bot.initials : '–'), maxLength: 2, allowEmpty: true);
    if (v == null || !context.mounted) return;
    final why = bot.avatar.isImage ? await notifier.act('avatar/clear', {'id': p.id}) : null;
    final color = bot.avatar.color.isNotEmpty ? bot.avatar.color : kPalette.first;
    final why2 = why ?? await saveBot(ref, p.id, {'avatar': {'kind': 'initials', 'color': color, if (v.trim().isNotEmpty) 'text': v.trim()}});
    if (context.mounted) sayDone(context, why2, l.avatarSaved);
  } else if (picked.startsWith('color:')) {
    final color = picked.substring(6);
    final avatar = bot.avatar.isImage
        ? {'kind': 'image', 'url': bot.avatar.url, 'color': color}
        : {'kind': 'initials', 'color': color, if (bot.avatar.text.isNotEmpty) 'text': bot.avatar.text};
    final why = await saveBot(ref, p.id, {'avatar': avatar});
    if (context.mounted) sayDone(context, why, l.avatarSaved);
  }
}

// --- the model ---------------------------------------------------------------------------

/// Picks a bot's model: Harness's default, or one of the catalog's, grouped by provider; then its reasoning effort when
/// it has some. Pops with the pick (an empty model for the default), or null when left.
class ModelPickerPage extends StatefulWidget {
  const ModelPickerPage({super.key, required this.catalog, required this.current, this.routing = false, this.title, this.defaultLabel});

  final Catalog catalog;
  final ModelRef? current;

  /// A routing dispatcher: say a light model is enough.
  final bool routing;
  final String? title;

  /// What the first choice says (the default model, or "each bot's own model" for memory work).
  final String? defaultLabel;

  @override
  State<ModelPickerPage> createState() => _ModelPickerPageState();
}

class _ModelPickerPageState extends State<ModelPickerPage> {
  late ModelRef? _pick = widget.current;
  final _filter = TextEditingController();

  @override
  void dispose() {
    _filter.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final c = widget.catalog;
    final q = _filter.text.trim().toLowerCase();
    final rows = [for (final m in c.models) if (q.isEmpty || '${m.shown} ${m.model} ${m.group}'.toLowerCase().contains(q)) m];
    final groups = <String, List<ModelRow>>{};
    for (final m in rows) {
      (groups[m.group.isNotEmpty ? m.group : m.provider] ??= []).add(m);
    }
    final chosen = c.modelRow(_pick);
    final changed = _pick?.provider != widget.current?.provider || _pick?.model != widget.current?.model || _pick?.effort != widget.current?.effort;
    final known = _pick == null || chosen != null;
    Widget tile(ModelRow m) {
      final on = _pick?.provider == m.provider && _pick?.model == m.model;
      return ListTile(
        title: Text(m.shown, maxLines: 1, overflow: TextOverflow.ellipsis),
        subtitle: m.context > 0 ? Text(l.modelContext(fmtTokens(m.context))) : null,
        trailing: on ? Icon(Icons.check_rounded, color: cs.primary) : null,
        onTap: () => setState(() => _pick = ModelRef(provider: m.provider, model: m.model)),
      );
    }

    return Scaffold(
      appBar: AppBar(
        title: Text(widget.title ?? l.botModel),
        actions: [
          TextButton(
            onPressed: changed ? () => Navigator.pop(context, _pick ?? const ModelRef(provider: '', model: '')) : null,
            child: Text(l.save),
          ),
        ],
      ),
      body: ManageList(children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 4, 16, 4),
          child: TextField(
            controller: _filter,
            onChanged: (_) => setState(() {}),
            decoration: InputDecoration(prefixIcon: const Icon(Icons.search_rounded), hintText: l.filterModels, isDense: true),
          ),
        ),
        if (widget.routing) GroupFooter(l.routerModelHint),
        if (chosen != null && chosen.efforts.isNotEmpty) ...[
          GroupHeader(l.reasoning),
          Group(children: [
            RadioGroup<String>(
              groupValue: _pick?.effort ?? '',
              onChanged: (v) => setState(() => _pick = ModelRef(provider: _pick!.provider, model: _pick!.model, effort: v ?? '')),
              child: Column(children: [
                RadioListTile<String>(value: '', title: Text(chosen.defaultEffort.isNotEmpty ? '${l.effortDefault} (${chosen.defaultEffort})' : l.effortDefault)),
                for (final e in chosen.efforts) RadioListTile<String>(value: e.id, title: Text(e.name)),
              ]),
            ),
          ]),
        ],
        const SizedBox(height: 8),
        Group(children: [
          ListTile(
            title: Text(widget.defaultLabel ?? (c.defaultModel != null ? l.modelDefaultIs(c.defaultModel!.model) : l.modelDefault)),
            trailing: _pick == null ? Icon(Icons.check_rounded, color: cs.primary) : null,
            onTap: () => setState(() => _pick = null),
          ),
          if (!known)
            ListTile(
              title: Text('${_pick!.provider} · ${_pick!.model}'),
              subtitle: Text(l.modelNotListed),
              trailing: Icon(Icons.check_rounded, color: cs.primary),
            ),
        ]),
        for (final g in groups.entries) ...[
          GroupHeader(g.key),
          Group(children: [for (final m in g.value) tile(m)]),
        ],
        if (c.models.isEmpty) GroupFooter(l.noModels),
      ]),
    );
  }
}

/// Tokens in a short form: 950, 12.5k, 1.2M.
String fmtTokens(num n) {
  if (n >= 1e9) return '${(n / 1e9).toStringAsFixed(n >= 1e10 ? 0 : 1)}B';
  if (n >= 1e6) return '${(n / 1e6).toStringAsFixed(n >= 1e7 ? 0 : 1)}M';
  if (n >= 1e3) return '${(n / 1e3).toStringAsFixed(n >= 1e4 ? 0 : 1)}k';
  return '${n.round()}';
}

// --- abilities ---------------------------------------------------------------------------

/// The abilities of a bot: Harness's built-in tools by what they do, each switched on or off (and, for a routing
/// dispatcher, allowed back).
class AbilitiesPage extends ConsumerStatefulWidget {
  const AbilitiesPage({super.key, required this.botId});

  final String botId;

  @override
  ConsumerState<AbilitiesPage> createState() => _AbilitiesPageState();
}

class _AbilitiesPageState extends ConsumerState<AbilitiesPage> {
  String _busy = '';

  Future<void> _set(BotProfile p, ({List<String> deny, List<String> routerAllow}) t, String id) async {
    final l = AppLocalizations.of(context);
    setState(() => _busy = id);
    final why = await saveBot(ref, p.id, {
      'tools': {'deny': t.deny, 'routerAllow': t.routerAllow},
    });
    if (!mounted) return;
    setState(() => _busy = '');
    if (why != null) sayDone(context, why, l.saved);
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final lang = langOf(context);
    final p = ref.watch(profileProvider(widget.botId));
    final catalog = ref.watch(catalogProvider).value;
    final routerActive = ref.watch(botsProvider.select((v) => v.state?.routerActive ?? false));
    if (p == null || catalog == null) return Scaffold(appBar: AppBar(title: Text(l.abilities)), body: const Center(child: CircularProgressIndicator()));
    final routing = p.isDispatcher && routerActive;
    final switches = AbilitySwitch.all(catalog, deny: p.deny, routerAllow: p.routerAllow, dispatcher: p.isDispatcher, routing: routing);
    return Scaffold(
      appBar: AppBar(title: Text(l.abilities)),
      body: ManageList(children: [
        GroupFooter(routing ? l.abilitiesRouterHint(p.name) : l.abilitiesHint(p.name)),
        const SizedBox(height: 6),
        if (switches.isEmpty) GroupFooter(l.noTools),
        Group(children: [
          for (final a in switches)
            SwitchListTile(
              value: a.on,
              onChanged: a.teamOff || _busy.isNotEmpty ? null : (v) => unawaited(_set(p, a.switched(p.deny, p.routerAllow, v), a.ability.id)),
              contentPadding: const EdgeInsets.only(left: 16, right: 12),
              title: Row(children: [
                Flexible(child: Text(a.ability.name.of(lang), style: const TextStyle(fontSize: 16))),
                if (a.ability.risky) ...[const SizedBox(width: 6), Tag(l.risky, color: warnColor(context))],
                if (a.teamOff) ...[const SizedBox(width: 6), Tag(l.teamOff, color: cs.outline)],
                if (a.gated.isNotEmpty) ...[
                  const SizedBox(width: 6),
                  Tag(a.blocked.isEmpty ? l.routerAllowed : (a.whole ? l.routerOff : l.routerPartOff), color: a.blocked.isEmpty ? cs.primary : cs.outline),
                ],
                if (_busy == a.ability.id) ...[const SizedBox(width: 8), kSmallSpinner],
              ]),
              subtitle: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(a.ability.description.of(lang)),
                if (a.teamOff) Text(l.teamOffHint, style: TextStyle(color: cs.outline)),
                if (a.gated.isNotEmpty && a.blocked.isNotEmpty && !a.whole && a.on)
                  TextButton(
                    style: TextButton.styleFrom(padding: EdgeInsets.zero, minimumSize: const Size(0, 32), tapTargetSize: MaterialTapTargetSize.shrinkWrap),
                    onPressed: _busy.isNotEmpty ? null : () => unawaited(_set(p, (deny: p.deny, routerAllow: ({...p.routerAllow, ...a.blocked}.toList()..sort())), a.ability.id)),
                    child: Text(l.routerAllowBack),
                  ),
              ]),
            ),
        ]),
      ]),
    );
  }
}

// --- apps it uses ----------------------------------------------------------------------------

/// The team's apps, each switched on or off for this bot; a chat app's connection opens from its row.
class ConnectionsPage extends ConsumerStatefulWidget {
  const ConnectionsPage({super.key, required this.botId});

  final String botId;

  @override
  ConsumerState<ConnectionsPage> createState() => _ConnectionsPageState();
}

class _ConnectionsPageState extends ConsumerState<ConnectionsPage> {
  String _busy = '';

  Future<void> _connect(BotProfile p, TeamApp a, bool on) async {
    final l = AppLocalizations.of(context);
    setState(() => _busy = a.id);
    final (r, why) = await ref.read(botsProvider.notifier).post('apps/connect', {'botId': p.id, 'appId': a.id, if (!on) 'on': false});
    if (!mounted) return;
    setState(() => _busy = '');
    if (why != null && r['code'] == 'taken') {
      final other = ref.read(botsProvider).state?.bot(jStrOf(r['botId']));
      return sayDone(context, l.appTaken(other?.displayName ?? ''), '');
    }
    if (why != null && r['code'] == 'full') return sayDone(context, l.appsFull, '');
    sayDone(context, why, on ? l.appConnected(a.name) : l.appDisconnected(a.name));
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final lang = langOf(context);
    final p = ref.watch(profileProvider(widget.botId));
    final apps = ref.watch(teamAppsProvider);
    final catalog = ref.watch(catalogProvider).value;
    if (p == null) return Scaffold(appBar: AppBar(title: Text(l.appsTitle)), body: const SizedBox.shrink());
    final issues = p.appIssues;
    final channels = p.channels;
    return Scaffold(
      appBar: AppBar(title: Text(l.appsTitle)),
      body: ManageList(children: [
        GroupFooter(l.connectionsHint(p.name)),
        const SizedBox(height: 6),
        if (apps.isEmpty) EmptyNote(icon: Icons.widgets_outlined, title: l.noApps, body: l.appsSub),
        if (apps.isNotEmpty)
          Group(indent: 64, children: [
            for (final a in apps)
              () {
                final entry = catalog?.template(a.template);
                final on = p.connections.contains(a.id);
                final ch = channels[a.id];
                final issue = issues[a.id] ?? '';
                return SwitchListTile(
                  value: on,
                  onChanged: _busy.isNotEmpty ? null : (v) => unawaited(_connect(p, a, v)),
                  contentPadding: const EdgeInsets.only(left: 16, right: 12),
                  secondary: AppIcon(entry: entry, name: a.name),
                  title: Text(a.name, maxLines: 1, overflow: TextOverflow.ellipsis),
                  subtitle: Text(
                    [
                      if (on && issue.isNotEmpty) issue,
                      if (on && ch != null) channelStateText(l, ch),
                      if (!(on && (issue.isNotEmpty || ch != null))) entry?.description.of(lang) ?? a.serverName,
                    ].join(' · '),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(color: on && issue.isNotEmpty ? warnColor(context) : cs.onSurfaceVariant),
                  ),
                );
              }(),
          ]),
        if (channels.isNotEmpty) ...[
          GroupHeader(l.chatChannels),
          Group(children: [
            for (final e in channels.entries)
              ValueRow(
                title: apps.where((a) => a.id == e.key).firstOrNull?.name ?? channelName(l, e.value.kind),
                value: channelStateText(l, e.value),
                onTap: () => unawaited(push<void>(context, ChannelPage(botId: p.id, appId: e.key))),
              ),
          ]),
        ],
        const SizedBox(height: 12),
        Group(children: [
          ValueRow(title: l.manageApps, onTap: () => unawaited(push<void>(context, const AppsPage()))),
        ]),
      ]),
    );
  }
}

String jStrOf(Object? v) => v is String ? v : '';
