// Teams, as the panel's team gallery and rail: the teams here with their bots and leads, renaming and recolouring a
// team, making one of your own, hiring one from a template, and a new bot.

import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/display.dart';
import '../core/json.dart';
import '../core/manage.dart';
import '../core/models.dart';
import '../l10n/app_localizations.dart';
import '../state/manage_state.dart';
import '../state/providers.dart';
import 'avatar.dart';
import 'chat_page.dart';
import 'chat_widgets.dart';
import 'manage_widgets.dart';
import 'profile_page.dart';
import 'theme.dart';

final teamTemplatesProvider = FutureProvider.autoDispose<List<TeamTemplate>>((ref) async {
  final r = await ref.watch(readProvider('teams').future);
  return [for (final t in jList(r)) ?TeamTemplate.parse(t)];
});

/// A bot's row: its face, name, tags, bio.
class BotRow extends ConsumerWidget {
  const BotRow({super.key, required this.bot, this.onTap, this.trailing});

  final Bot bot;
  final VoidCallback? onTap;
  final Widget? trailing;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final api = ref.watch(currentLinkProvider)?.api;
    return ListTile(
      onTap: onTap,
      contentPadding: const EdgeInsets.only(left: 16, right: 12),
      leading: BotAvatarView(bot: bot, api: api, size: 40),
      title: Row(children: [
        Flexible(child: Text(bot.displayName, maxLines: 1, overflow: TextOverflow.ellipsis)),
        if (bot.isDispatcher) ...[const SizedBox(width: 6), Tag(l.dispatcher, color: cs.primary)],
        if (bot.lead) ...[const SizedBox(width: 6), Tag(l.teamLead, color: warnColor(context))],
      ]),
      subtitle: Text(bot.bio.isNotEmpty ? bot.bio : '@${bot.handle}', maxLines: 1, overflow: TextOverflow.ellipsis),
      trailing: trailing ?? Icon(Icons.chevron_right_rounded, color: cs.outlineVariant),
    );
  }
}

class TeamsPage extends ConsumerWidget {
  const TeamsPage({super.key});

  Future<void> _add(BuildContext context) async {
    final l = AppLocalizations.of(context);
    final picked = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      builder: (sheet) => SafeArea(
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          ListTile(leading: const Icon(Icons.storefront_outlined), title: Text(l.hireTeam), subtitle: Text(l.hireTeamHint), onTap: () => Navigator.pop(sheet, 'hire')),
          ListTile(leading: const Icon(Icons.group_add_outlined), title: Text(l.newTeam), onTap: () => Navigator.pop(sheet, 'team')),
          ListTile(leading: const Icon(Icons.person_add_alt_outlined), title: Text(l.newBot), onTap: () => Navigator.pop(sheet, 'bot')),
        ]),
      ),
    );
    if (!context.mounted || picked == null) return;
    switch (picked) {
      case 'hire':
        await push<void>(context, const HirePage());
      case 'team':
        await push<void>(context, const TeamForm(), dialog: true);
      case 'bot':
        await push<void>(context, const NewBotPage(), dialog: true);
    }
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final lang = langOf(context);
    final s = ref.watch(botsProvider.select((v) => v.shown));
    final groups = s == null ? null : groupByTeam(s);
    return Scaffold(
      appBar: AppBar(title: Text(l.teams), actions: [IconButton(tooltip: l.add, icon: const Icon(Icons.add_rounded), onPressed: () => unawaited(_add(context)))]),
      body: s == null
          ? const Center(child: CircularProgressIndicator())
          : ManageList(children: [
              GroupFooter(l.yourTeamsSub),
              if (s.bots.isEmpty) ...[
                EmptyNote(icon: Icons.groups_outlined, title: l.welcomeTitle, body: l.welcomeBody),
                Center(child: FilledButton.icon(onPressed: () => unawaited(push<void>(context, const HirePage())), icon: const Icon(Icons.storefront_outlined), label: Text(l.hireTeam))),
              ],
              if (groups == null && s.bots.isNotEmpty) ...[
                const SizedBox(height: 8),
                Group(indent: 72, children: [for (final b in s.bots) BotRow(bot: b, onTap: () => openProfile(context, b.id))]),
              ],
              for (final g in groups ?? const <BotGroup>[]) ...[
                if (g.id == 'desk')
                  GroupHeader(l.dispatcher)
                else if (g.team == null)
                  GroupHeader(l.noTeam)
                else
                  Padding(
                    padding: const EdgeInsets.fromLTRB(20, 18, 12, 4),
                    child: Row(children: [
                      Container(width: 10, height: 10, decoration: BoxDecoration(color: colorOf(g.team!.color, cs.outline), shape: BoxShape.circle)),
                      const SizedBox(width: 8),
                      Expanded(child: Text(g.team!.name(lang), style: TextStyle(fontSize: 14, fontWeight: FontWeight.w700, color: cs.onSurface))),
                      if (g.team!.custom) Padding(padding: const EdgeInsets.only(right: 4), child: Tag(l.teamOwn, color: cs.outline)),
                      TextButton(onPressed: () => unawaited(push<void>(context, TeamForm(team: g.team), dialog: true)), child: Text(l.edit)),
                    ]),
                  ),
                if (g.team != null && g.team!.tagline(lang).isNotEmpty)
                  Padding(padding: const EdgeInsets.fromLTRB(38, 0, 28, 8), child: Text(g.team!.tagline(lang), style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant))),
                if (g.bots.isEmpty) GroupFooter(l.teamNoBots),
                if (g.bots.isNotEmpty) Group(indent: 72, children: [for (final b in g.bots) BotRow(bot: b, onTap: () => openProfile(context, b.id))]),
              ],
              const SizedBox(height: 16),
              Group(children: [
                ValueRow(leading: const IconSquare(icon: Icons.storefront_rounded, color: Color(0xFF7C5CFF)), title: l.hireTeam, onTap: () => unawaited(push<void>(context, const HirePage()))),
                ValueRow(leading: const IconSquare(icon: Icons.group_add_rounded, color: Color(0xFF3B82F6)), title: l.newTeam, onTap: () => unawaited(push<void>(context, const TeamForm(), dialog: true))),
                ValueRow(leading: const IconSquare(icon: Icons.person_add_alt_1_rounded, color: Color(0xFF10B981)), title: l.newBot, onTap: () => unawaited(push<void>(context, const NewBotPage(), dialog: true))),
              ]),
            ]),
    );
  }
}

/// A team of your own being made ([team] null), or a team being changed: its name, what it does, its colour, its
/// members (when made) and lead; removing one of your own.
class TeamForm extends ConsumerStatefulWidget {
  const TeamForm({super.key, this.team});

  final TeamView? team;

  @override
  ConsumerState<TeamForm> createState() => _TeamFormState();
}

class _TeamFormState extends ConsumerState<TeamForm> {
  late final _name = TextEditingController();
  late final _tagline = TextEditingController();
  late String _color = widget.team?.color.isNotEmpty == true ? widget.team!.color.toLowerCase() : kPalette[1];
  final _members = <String>{};
  late String _lead = widget.team?.lead ?? '';
  bool _busy = false;
  String _error = '';
  bool _primed = false;

  @override
  void dispose() {
    _name.dispose();
    _tagline.dispose();
    super.dispose();
  }

  void _prime(String lang) {
    if (_primed) return;
    _primed = true;
    final t = widget.team;
    if (t == null) return;
    // A hired team shows the name it has; left empty, the template's comes back.
    _name.text = t.name(lang);
    _tagline.text = t.tagline(lang);
  }

  Future<void> _save(BotsState s, String lang) async {
    final l = AppLocalizations.of(context);
    final t = widget.team;
    final name = _name.text.trim();
    if (t == null && name.isEmpty) return setState(() => _error = l.teamNameNeeded);
    if (t == null) {
      // Bots now in another team move to this one: say so first, as the panel does.
      final moving = [for (final b in s.bots) if (_members.contains(b.id) && b.team.isNotEmpty) b];
      if (moving.isNotEmpty &&
          !await confirmAction(
            context,
            title: l.teamMoveTitle(moving.length),
            body: [l.teamMoveBody(name), for (final b in moving) '· ${b.displayName}（${b.lead ? l.teamMoveLeadFrom(teamNameOf(s, b.team, lang)) : l.teamMoveFrom(teamNameOf(s, b.team, lang))}）'].join('\n'),
            action: l.teamMoveConfirm,
            danger: false,
          )) {
        return;
      }
    }
    if (!mounted) return;
    setState(() {
      _busy = true;
      _error = '';
    });
    final notifier = ref.read(botsProvider.notifier);
    String? why;
    if (t == null) {
      (_, why) = await notifier.post('teams/create', {
        'name': name,
        'tagline': _tagline.text.trim(),
        'color': _color,
        'members': [..._members],
        if (_lead.isNotEmpty && _members.contains(_lead)) 'lead': _lead,
      });
    } else {
      (_, why) = await notifier.post('teams/update', {'id': t.id, 'name': name, 'tagline': _tagline.text.trim(), 'color': _color});
      // The lead is a bot's: set on the new one (which clears the others), or cleared on the old one.
      if (why == null && _lead != t.lead) {
        why = _lead.isEmpty ? await saveBot(ref, t.lead, {'lead': false}) : await saveBot(ref, _lead, {'lead': true});
      }
    }
    if (!mounted) return;
    setState(() => _busy = false);
    if (why != null) return setState(() => _error = why!.isNotEmpty ? why : l.actionFailed);
    sayDone(context, null, t == null ? l.teamCreated(name) : l.saved);
    Navigator.of(context).pop();
  }

  Future<void> _delete(TeamView t, int n, String lang) async {
    final l = AppLocalizations.of(context);
    if (!await confirmAction(context, title: l.deleteTeamTitle(t.name(lang)), body: l.deleteTeamBody(n), action: l.deleteTeam)) return;
    if (!mounted) return;
    setState(() => _busy = true);
    final why = await ref.read(botsProvider.notifier).act('teams/delete', {'id': t.id});
    if (!mounted) return;
    setState(() => _busy = false);
    sayDone(context, why, l.teamDeleted(t.name(lang)));
    if (why == null) Navigator.of(context).pop();
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final lang = langOf(context);
    _prime(lang);
    final s = ref.watch(botsProvider.select((v) => v.state));
    if (s == null) return Scaffold(appBar: AppBar(), body: const Center(child: CircularProgressIndicator()));
    final t = widget.team;
    final members = t == null ? [for (final b in s.bots) if (_members.contains(b.id)) b] : [for (final b in s.bots) if (b.team == t.id) b];
    final candidates = [for (final b in s.bots) if (!b.isDispatcher) b];
    return Scaffold(
      appBar: AppBar(
        title: Text(t == null ? l.newTeamTitle : l.editTeamTitle(t.name(lang))),
        actions: [TextButton(onPressed: _busy ? null : () => unawaited(_save(s, lang)), child: _busy ? kSmallSpinner : Text(t == null ? l.createTeam : l.save))],
      ),
      body: ManageList(children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
          child: TextField(
            controller: _name,
            autofocus: t == null,
            maxLength: 60,
            decoration: InputDecoration(labelText: l.teamName, hintText: l.teamNamePlaceholder, helperText: t != null && !t.custom ? l.teamTemplateNameHint : null, helperMaxLines: 2),
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 4, 16, 0),
          child: TextField(controller: _tagline, maxLines: 3, minLines: 1, maxLength: 200, decoration: InputDecoration(labelText: l.teamDescription, helperText: l.teamDescriptionHint, helperMaxLines: 3)),
        ),
        GroupHeader(l.teamColor),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 24),
          child: Wrap(spacing: 10, runSpacing: 10, children: [
            for (final c in kPalette)
              InkWell(
                customBorder: const CircleBorder(),
                onTap: () => setState(() => _color = c),
                child: Container(
                  width: 32,
                  height: 32,
                  decoration: BoxDecoration(color: colorOf(c, Colors.grey), shape: BoxShape.circle, border: _color == c ? Border.all(color: cs.onSurface, width: 2.5) : null),
                ),
              ),
          ]),
        ),
        if (t == null) ...[
          GroupHeader(l.teamMembers),
          Group(indent: 72, children: [
            for (final b in candidates)
              CheckboxListTile(
                value: _members.contains(b.id),
                onChanged: (v) => setState(() {
                  v == true ? _members.add(b.id) : _members.remove(b.id);
                  if (!_members.contains(_lead)) _lead = '';
                }),
                secondary: BotAvatarView(bot: b, api: ref.watch(currentLinkProvider)?.api, size: 36),
                title: Text(b.displayName),
                subtitle: b.team.isEmpty ? null : Text(b.lead ? l.teamMemberMovesLead : l.teamMemberMoves, style: TextStyle(color: warnColor(context))),
              ),
          ]),
          GroupFooter(l.teamMembersHint),
        ],
        if (members.isNotEmpty) ...[
          GroupHeader(l.teamLeadPick),
          Group(children: [
            RadioGroup<String>(
              groupValue: _lead,
              onChanged: (v) => setState(() => _lead = v ?? ''),
              child: Column(children: [
                RadioListTile<String>(value: '', title: Text(l.teamNoLead)),
                for (final b in members) RadioListTile<String>(value: b.id, title: Text(b.displayName)),
              ]),
            ),
          ]),
          GroupFooter(l.teamLeadPickHint),
        ],
        if (_error.isNotEmpty) Padding(padding: const EdgeInsets.fromLTRB(32, 12, 32, 0), child: Text(_error, style: TextStyle(color: cs.error))),
        if (t != null && t.custom) ...[
          const SizedBox(height: 16),
          Group(children: [ValueRow(title: l.deleteTeam, danger: true, onTap: _busy ? null : () => unawaited(_delete(t, members.length, lang)), trailing: const SizedBox.shrink())]),
        ],
      ]),
    );
  }
}

/// The team templates to hire from.
class HirePage extends ConsumerWidget {
  const HirePage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final lang = langOf(context);
    final value = ref.watch(teamTemplatesProvider);
    final hired = {for (final t in ref.watch(botsProvider.select((v) => v.state?.teams)) ?? const <TeamView>[]) t.template.isNotEmpty ? t.template : t.id};
    return Scaffold(
      appBar: AppBar(title: Text(l.hireTeam)),
      body: AsyncBody(
        value: value,
        onRetry: () => ref.invalidate(readProvider('teams')),
        data: (list) => ManageList(children: [
          GroupFooter(l.hireTeamHint),
          for (final t in list)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 10, 16, 0),
              child: Material(
                color: cs.surfaceContainerLowest,
                borderRadius: BorderRadius.circular(16),
                clipBehavior: Clip.antiAlias,
                child: InkWell(
                  onTap: () => unawaited(push<void>(context, TemplatePage(template: t))),
                  child: Padding(
                    padding: const EdgeInsets.all(16),
                    child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      Row(children: [
                        Container(width: 12, height: 12, decoration: BoxDecoration(color: colorOf(t.color, cs.primary), shape: BoxShape.circle)),
                        const SizedBox(width: 8),
                        Expanded(child: Text(t.name.of(lang), style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700))),
                        if (hired.contains(t.id)) Tag(l.hired, color: okColor(context)),
                      ]),
                      const SizedBox(height: 6),
                      Text(t.tagline.of(lang), style: TextStyle(fontSize: 14, color: cs.onSurfaceVariant, height: 1.4)),
                      const SizedBox(height: 10),
                      Wrap(spacing: 6, runSpacing: 6, children: [
                        for (final b in t.bots)
                          Tag(b.key == t.lead ? '${b.name.of(lang)} · ${l.teamLead}' : b.name.of(lang), color: colorOf(b.color, cs.primary)),
                      ]),
                    ]),
                  ),
                ),
              ),
            ),
        ]),
      ),
    );
  }
}

/// One template: what the team does, its bots and their routines; hiring it.
class TemplatePage extends ConsumerStatefulWidget {
  const TemplatePage({super.key, required this.template});

  final TeamTemplate template;

  @override
  ConsumerState<TemplatePage> createState() => _TemplatePageState();
}

class _TemplatePageState extends ConsumerState<TemplatePage> {
  bool _busy = false;

  Future<void> _hire() async {
    final l = AppLocalizations.of(context);
    final lang = langOf(context);
    final t = widget.template;
    setState(() => _busy = true);
    final (r, why) = await ref.read(botsProvider.notifier).post('teams/hire', {'id': t.id, 'lang': langCode(lang)}, timeout: const Duration(seconds: 120));
    if (!mounted) return;
    setState(() => _busy = false);
    if (why != null) return sayDone(context, why, '');
    final skipped = [for (final x in jList(r['skipped']).map(jMap)) '${jStr(x['bot'])}: ${jStr(x['name'])}${jStr(x['reason']).isNotEmpty ? ' (${jStr(x['reason'])})' : ''}'];
    final dispatcher = jStr(r['dispatcherId']);
    final kickoff = jStr(r['kickoff']);
    final send = await showDialog<bool>(
      context: context,
      builder: (d) => AlertDialog(
        title: Text(l.hiredTitle(t.name.of(lang))),
        content: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(kickoff.isNotEmpty ? l.kickoffOffer : l.hiredBody),
            if (kickoff.isNotEmpty) ...[
              const SizedBox(height: 10),
              Container(
                padding: const EdgeInsets.all(10),
                decoration: BoxDecoration(color: Theme.of(d).colorScheme.surfaceContainer, borderRadius: BorderRadius.circular(10)),
                child: Text(kickoff, style: const TextStyle(fontSize: 13.5, height: 1.45)),
              ),
            ],
            if (skipped.isNotEmpty) ...[
              const SizedBox(height: 10),
              Text(l.hireSkipped(skipped.length), style: TextStyle(color: warnColor(d), fontWeight: FontWeight.w600)),
              for (final x in skipped) Text('· $x', style: const TextStyle(fontSize: 12.5)),
            ],
          ]),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(d, false), child: Text(kickoff.isNotEmpty ? l.later : l.close)),
          if (kickoff.isNotEmpty && dispatcher.isNotEmpty) FilledButton(onPressed: () => Navigator.pop(d, true), child: Text(l.sendKickoff)),
        ],
      ),
    );
    if (!mounted) return;
    if (send == true) {
      final why = await ref.read(botsProvider.notifier).act('send', {'to': dispatcher, 'text': kickoff});
      if (!mounted) return;
      if (why != null) return sayDone(context, why, '');
      Navigator.of(context).popUntil((r) => r.isFirst);
      openChat(context, dispatcher);
    } else {
      Navigator.of(context).pop();
    }
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final lang = langOf(context);
    final t = widget.template;
    return Scaffold(
      appBar: AppBar(title: Text(t.name.of(lang))),
      bottomNavigationBar: SafeArea(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
          child: FilledButton(
            onPressed: _busy ? null : () => unawaited(_hire()),
            child: _busy ? Row(mainAxisSize: MainAxisSize.min, children: [const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white)), const SizedBox(width: 10), Text(l.hiring)]) : Text(l.hire),
          ),
        ),
      ),
      body: ManageList(children: [
        Padding(padding: const EdgeInsets.fromLTRB(20, 8, 20, 4), child: Text(t.description.of(lang), style: TextStyle(fontSize: 14.5, height: 1.5, color: cs.onSurface))),
        GroupHeader(l.teamMembers),
        Group(children: [
          for (final b in t.bots)
            ListTile(
              leading: CircleAvatar(backgroundColor: colorOf(b.color, cs.primary), child: Text(b.name.of(lang).characters.take(1).toString(), style: const TextStyle(color: Colors.white, fontWeight: FontWeight.w700))),
              title: Row(children: [
                Flexible(child: Text(b.name.of(lang))),
                if (b.key == t.lead) ...[const SizedBox(width: 6), Tag(l.teamLead, color: warnColor(context))],
              ]),
              subtitle: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(b.bio.of(lang)),
                if (b.tasks.isNotEmpty) Text(l.routines(b.tasks.map((x) => x.of(lang)).join(l.listSep)), style: TextStyle(color: cs.outline)),
              ]),
            ),
        ]),
        if (t.desk.isNotEmpty) ...[
          GroupHeader(l.deskTasks),
          Group(children: [for (final d in t.desk) ListTile(leading: const Icon(Icons.schedule_rounded), title: Text(d.of(lang)))]),
          GroupFooter(l.deskTasksHint),
        ],
        GroupFooter(l.hireNote),
      ]),
    );
  }
}

/// A new bot: a preset to start from, its name and handle, what it is good at, its team.
class NewBotPage extends ConsumerStatefulWidget {
  const NewBotPage({super.key});

  @override
  ConsumerState<NewBotPage> createState() => _NewBotPageState();
}

class _NewBotPageState extends ConsumerState<NewBotPage> {
  final _name = TextEditingController();
  final _handle = TextEditingController();
  final _bio = TextEditingController();
  String _persona = 'researcher';
  String _team = '';
  bool _handleTouched = false;
  bool _bioTouched = false;
  bool _busy = false;
  String _error = '';

  bool _bioPrimed = false;

  @override
  void initState() {
    super.initState();
    _name.addListener(_onName);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (!_bioPrimed) {
      _bioPrimed = true;
      _bio.text = _presetBio(AppLocalizations.of(context), _persona);
    }
  }

  /// The handle follows the name until the person types one.
  void _onName() {
    if (!_handleTouched) {
      final taken = ref.read(botsProvider).state?.bots.map((b) => b.handle) ?? const <String>[];
      _handle.text = autoHandle(_name.text.trim(), taken);
    }
    setState(() {});
  }

  @override
  void dispose() {
    for (final c in [_name, _handle, _bio]) {
      c.dispose();
    }
    super.dispose();
  }

  String _presetName(AppLocalizations l, String id) => switch (id) {
        'researcher' => l.personaResearcher,
        'coder' => l.personaCoder,
        'writer' => l.personaWriter,
        'analyst' => l.personaAnalyst,
        'ops' => l.personaOps,
        _ => l.personaCustom,
      };

  String _presetBio(AppLocalizations l, String id) => switch (id) {
        'researcher' => l.personaBioResearcher,
        'coder' => l.personaBioCoder,
        'writer' => l.personaBioWriter,
        'analyst' => l.personaBioAnalyst,
        'ops' => l.personaBioOps,
        _ => '',
      };

  String _presetText(AppLocalizations l, String id, String name) => switch (id) {
        'researcher' => l.personaTextResearcher(name),
        'coder' => l.personaTextCoder(name),
        'writer' => l.personaTextWriter(name),
        'analyst' => l.personaTextAnalyst(name),
        'ops' => l.personaTextOps(name),
        _ => l.personaTextCustom(name),
      };

  Future<void> _create(BotsState s) async {
    final l = AppLocalizations.of(context);
    final name = _name.text.trim();
    final handle = _handle.text.trim();
    if (name.isEmpty) return setState(() => _error = l.botNameNeeded);
    if (!kHandleRe.hasMatch(handle)) return setState(() => _error = l.botHandleInvalid);
    if (s.bots.any((b) => b.handle == handle)) return setState(() => _error = l.botHandleTaken);
    final color = kPersonas.firstWhere((p) => p.$1 == _persona).$2;
    final bio = _bio.text.trim();
    setState(() {
      _busy = true;
      _error = '';
    });
    final (r, why) = await ref.read(botsProvider.notifier).post('save', {
      'bot': {
        'name': name,
        'handle': handle,
        'bio': bio,
        'persona': _presetText(l, _persona, name),
        'avatar': {'kind': 'initials', 'color': color},
        if (_team.isNotEmpty) 'team': _team,
      },
    });
    if (!mounted) return;
    setState(() => _busy = false);
    if (why != null) return setState(() => _error = why.isNotEmpty ? why : l.actionFailed);
    sayDone(context, null, l.botCreated(name));
    final id = jStr(jMap(r['bot'])['id']);
    Navigator.of(context).pop();
    if (id.isNotEmpty) openProfile(context, id);
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final lang = langOf(context);
    final s = ref.watch(botsProvider.select((v) => v.state));
    if (s == null) return Scaffold(appBar: AppBar(), body: const Center(child: CircularProgressIndicator()));
    return Scaffold(
      appBar: AppBar(
        title: Text(l.newBot),
        actions: [TextButton(onPressed: _busy || _name.text.trim().isEmpty ? null : () => unawaited(_create(s)), child: _busy ? kSmallSpinner : Text(l.createBot))],
      ),
      body: ManageList(children: [
        GroupHeader(l.startFrom),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12),
          child: Wrap(spacing: 6, runSpacing: 6, children: [
            for (final (id, color) in kPersonas)
              ChoiceChip(
                avatar: CircleAvatar(radius: 6, backgroundColor: colorOf(color, cs.primary)),
                label: Text(_presetName(l, id)),
                selected: _persona == id,
                onSelected: (_) => setState(() {
                  _persona = id;
                  if (!_bioTouched) _bio.text = _presetBio(l, id);
                }),
              ),
          ]),
        ),
        Padding(padding: const EdgeInsets.fromLTRB(16, 16, 16, 0), child: TextField(controller: _name, autofocus: true, maxLength: 60, decoration: InputDecoration(labelText: l.botName, hintText: l.botNamePlaceholder))),
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 4, 16, 0),
          child: TextField(
            controller: _handle,
            autocorrect: false,
            maxLength: 32,
            keyboardType: TextInputType.visiblePassword,
            onChanged: (_) => setState(() => _handleTouched = true),
            decoration: InputDecoration(labelText: l.botHandle, prefixText: '@', helperText: l.botHandleHint, helperMaxLines: 2),
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 4, 16, 0),
          child: TextField(
            controller: _bio,
            maxLength: 300,
            maxLines: 3,
            minLines: 1,
            onChanged: (_) => _bioTouched = true,
            decoration: InputDecoration(labelText: l.botBio, hintText: l.botBioPlaceholder, helperText: l.botBioHint, helperMaxLines: 2),
          ),
        ),
        if (s.teams.isNotEmpty) ...[
          GroupHeader(l.teamField),
          Group(children: [
            RadioGroup<String>(
              groupValue: _team,
              onChanged: (v) => setState(() => _team = v ?? ''),
              child: Column(children: [
                RadioListTile<String>(value: '', title: Text(l.noTeam)),
                for (final t in s.teams) RadioListTile<String>(value: t.id, title: Text(t.name(lang))),
              ]),
            ),
          ]),
        ],
        GroupFooter(l.newBotHint),
        if (_error.isNotEmpty) Padding(padding: const EdgeInsets.fromLTRB(32, 8, 32, 0), child: Text(_error, style: TextStyle(color: cs.error))),
      ]),
    );
  }
}
