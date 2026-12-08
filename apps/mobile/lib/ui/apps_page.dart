// The team's apps, as the panel's Apps page: added once with their keys, then connected to the bots that use them.
// Keys read masked and cannot be read back; a field left as the mask keeps what is stored. A chat app's connection
// (pairing people, the code, scheduled reports) has a page of its own.

import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/clock.dart';
import '../core/json.dart';
import '../core/manage.dart';
import '../core/models.dart';
import '../l10n/app_localizations.dart';
import '../state/manage_state.dart';
import '../state/providers.dart' hide openLink;
import 'avatar.dart';
import 'chat_widgets.dart';
import 'manage_widgets.dart';
import 'theme.dart';

/// An app's square: its catalog letters on its colour.
class AppIcon extends StatelessWidget {
  const AppIcon({super.key, required this.entry, required this.name, this.size = 36});

  final AppEntry? entry;
  final String name;
  final double size;

  @override
  Widget build(BuildContext context) {
    final e = entry;
    final text = e != null && e.icon.isNotEmpty ? e.icon : (name.isNotEmpty ? name.characters.first.toUpperCase() : '?');
    return LetterSquare(text: text, color: colorOf(e?.color ?? '', const Color(0xFF64748B)), size: size);
  }
}

/// A chat app's connection in a few words.
String channelStateText(AppLocalizations l, ChannelView c) => switch (c.state) {
      'connected' => c.accountName.isNotEmpty ? l.channelConnected(c.accountName) : l.channelOnline,
      'connecting' => l.channelConnecting,
      'missing' => l.channelMissing,
      'off' => l.channelOff,
      _ => l.channelError,
    };

class AppsPage extends ConsumerWidget {
  const AppsPage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final apps = ref.watch(teamAppsProvider);
    final catalog = ref.watch(catalogProvider).value;
    final s = ref.watch(botsProvider.select((v) => v.state));
    String usedBy(TeamApp a) {
      final bots = botsIn(s, a.usedBy);
      if (bots.isEmpty) return l.usedByNone;
      if (bots.length == 1) return l.usedByOne(bots.single.displayName);
      return l.usedBy(bots.length);
    }

    return Scaffold(
      appBar: AppBar(title: Text(l.appsTitle)),
      floatingActionButton: FloatingActionButton.extended(
        heroTag: 'add-app',
        icon: const Icon(Icons.add),
        label: Text(l.addApp),
        onPressed: () => unawaited(push<void>(context, const AppGalleryPage())),
      ),
      body: ManageList(children: [
        GroupFooter(l.appsSub),
        if (apps.isEmpty) EmptyNote(icon: Icons.widgets_outlined, title: l.noApps, body: l.noTeamApps),
        if (apps.isNotEmpty) ...[
          GroupHeader(l.teamApps(apps.length)),
          Group(indent: 64, children: [
            for (final a in apps)
              ListTile(
                contentPadding: const EdgeInsets.only(left: 16, right: 12),
                leading: AppIcon(entry: catalog?.template(a.template), name: a.name),
                title: Text(a.name, maxLines: 1, overflow: TextOverflow.ellipsis),
                subtitle: Text(
                  a.issue.isNotEmpty ? a.issue : usedBy(a),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(color: a.issue.isNotEmpty ? warnColor(context) : cs.onSurfaceVariant),
                ),
                trailing: Icon(Icons.chevron_right_rounded, color: cs.outlineVariant),
                onTap: catalog == null ? null : () => unawaited(push<void>(context, AppEditPage(appId: a.id))),
              ),
          ]),
          GroupFooter(l.appsNote),
        ],
        const SizedBox(height: 72),
      ]),
    );
  }
}

/// The catalog by category, to add an app from.
class AppGalleryPage extends ConsumerStatefulWidget {
  const AppGalleryPage({super.key});

  @override
  ConsumerState<AppGalleryPage> createState() => _AppGalleryPageState();
}

class _AppGalleryPageState extends ConsumerState<AppGalleryPage> {
  final _filter = TextEditingController();
  String _category = 'featured';

  @override
  void dispose() {
    _filter.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final lang = langOf(context);
    final catalog = ref.watch(catalogProvider);
    final apps = ref.watch(teamAppsProvider);
    return Scaffold(
      appBar: AppBar(title: Text(l.appGallery)),
      body: AsyncBody(
        value: catalog,
        onRetry: () => ref.invalidate(catalogProvider),
        data: (c) {
          if (c == null) return const SizedBox.shrink();
          final q = _filter.text.trim().toLowerCase();
          final all = c.templates;
          final shown = [
            for (final t in all)
              if (q.isNotEmpty
                  ? '${t.name.en} ${t.name.zh} ${t.description.of(lang)}'.toLowerCase().contains(q)
                  : (_category == 'featured' ? t.featured : (_category == 'all' || t.category == _category)))
                t,
          ];
          final have = {for (final a in apps) a.template};
          return Column(children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
              child: TextField(
                controller: _filter,
                onChanged: (_) => setState(() {}),
                decoration: InputDecoration(prefixIcon: const Icon(Icons.search_rounded), hintText: l.searchApps, isDense: true),
              ),
            ),
            if (q.isEmpty)
              SizedBox(
                height: 40,
                child: ListView(scrollDirection: Axis.horizontal, padding: const EdgeInsets.symmetric(horizontal: 12), children: [
                  for (final (id, name) in [('featured', l.featured), ('all', l.allApps), for (final cat in c.categories) (cat.id, cat.name.of(lang))])
                    Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 4),
                      child: ChoiceChip(label: Text(name), selected: _category == id, onSelected: (_) => setState(() => _category = id)),
                    ),
                ]),
              ),
            Expanded(
              child: ManageList(children: [
                if (shown.isEmpty) GroupFooter(q.isEmpty ? l.noTemplates : l.noAppMatch(q)),
                if (shown.isNotEmpty)
                  Group(indent: 64, children: [
                    for (final t in shown)
                      ListTile(
                        contentPadding: const EdgeInsets.only(left: 16, right: 12),
                        leading: AppIcon(entry: t, name: t.name.of(lang)),
                        title: Row(children: [
                          Flexible(child: Text(t.name.of(lang), maxLines: 1, overflow: TextOverflow.ellipsis)),
                          if (have.contains(t.id)) ...[const SizedBox(width: 6), Tag(l.added, color: okColor(context))],
                        ]),
                        subtitle: Text(t.description.of(lang), maxLines: 2, overflow: TextOverflow.ellipsis),
                        trailing: Icon(Icons.add_circle_outline_rounded, color: cs.primary),
                        onTap: () => unawaited(push<void>(context, AppEditPage(template: t.id), dialog: true)),
                      ),
                  ]),
              ]),
            ),
          ]);
        },
      ),
    );
  }
}

/// An app being added (from [template]) or changed ([appId]): its name, its settings and keys, the bots it is
/// connected to; removing it.
class AppEditPage extends ConsumerStatefulWidget {
  const AppEditPage({super.key, this.appId, this.template});

  final String? appId;
  final String? template;

  @override
  ConsumerState<AppEditPage> createState() => _AppEditPageState();
}

class _AppEditPageState extends ConsumerState<AppEditPage> {
  final _controllers = <String, TextEditingController>{};
  final _hidden = <String>{};
  Set<String>? _bots;
  bool _busy = false;
  String _error = '';
  bool _ready = false;

  TeamApp? get _app {
    final id = widget.appId;
    if (id == null) return null;
    for (final a in ref.read(teamAppsProvider)) {
      if (a.id == id) return a;
    }
    return null;
  }

  TextEditingController _c(String key, String initial) => _controllers.putIfAbsent(key, () => TextEditingController(text: initial));

  @override
  void dispose() {
    for (final c in _controllers.values) {
      c.dispose();
    }
    super.dispose();
  }

  /// The custom app's settings as lines: `KEY=value` for env, `Name: value` for headers.
  static String _lines(Object? v, String sep) => [for (final e in jMap(v).entries) '${e.key}$sep${jStr(e.value)}'].join('\n');

  static Map<String, String> _pairs(String text, String sep) {
    final out = <String, String>{};
    for (final line in text.split('\n')) {
      final i = line.indexOf(sep);
      if (i <= 0) continue;
      out[line.substring(0, i).trim()] = line.substring(i + sep.length).trim();
    }
    return out;
  }

  void _prime(AppEntry? entry, TeamApp? app, AppLocalizations l, String lang) {
    if (_ready) return;
    _ready = true;
    _c('_name', app?.name ?? entry?.name.of(lang) ?? '');
    if (app?.custom == true || entry?.custom == true) {
      final config = app?.config ?? const <String, Object?>{};
      _c('command', jStr(config['command']));
      _c('args', jStrings(config['args']).join('\n'));
      _c('env', _lines(config['env'], '='));
      _c('url', jStr(config['url']));
      _c('headers', _lines(config['headers'], ': '));
    }
    for (final f in entry?.fields ?? const <AppField>[]) {
      _c(f.key, app?.values[f.key] ?? (f.defaultValue.contains('{bot}') ? '' : f.defaultValue));
      if (f.kind == 'secret') _hidden.add(f.key);
    }
    _bots = {...?app?.usedBy};
  }

  Future<void> _save(AppEntry entry, TeamApp? app) async {
    final l = AppLocalizations.of(context);
    final custom = entry.custom || (app?.custom ?? false);
    final missing = [
      for (final f in entry.fields)
        if (f.required && (_controllers[f.key]?.text.trim() ?? '').isEmpty) f,
    ];
    if (missing.isNotEmpty) return setState(() => _error = l.fieldsRequired);
    final body = <String, Object?>{
      if (app != null) 'id': app.id else 'template': entry.id,
      'name': _controllers['_name']!.text.trim(),
      if (!custom) 'values': {for (final f in entry.fields) f.key: f.multi ? _controllers[f.key]!.text.trim() : _controllers[f.key]!.text.trim()},
      if (custom)
        'config': entry.id == 'mcp-http' || app?.template == 'mcp-http'
            ? {'url': _controllers['url']!.text.trim(), 'headers': _pairs(_controllers['headers']!.text, ':')}
            : {
                'command': _controllers['command']!.text.trim(),
                'args': [for (final a in _controllers['args']!.text.split('\n')) if (a.trim().isNotEmpty) a.trim()],
                'env': _pairs(_controllers['env']!.text, '='),
              },
    };
    setState(() {
      _busy = true;
      _error = '';
    });
    final (_, why) = await ref.read(botsProvider.notifier).post('apps/save', {'app': body, 'bots': [...?_bots]});
    if (!mounted) return;
    setState(() => _busy = false);
    if (why != null) return setState(() => _error = why.isNotEmpty ? why : l.actionFailed);
    sayDone(context, null, app == null ? l.appAdded(body['name'] as String) : l.appSaved);
    Navigator.of(context).pop();
  }

  Future<void> _remove(TeamApp app) async {
    final l = AppLocalizations.of(context);
    final n = app.usedBy.length;
    if (!await confirmAction(context, title: l.removeAppTitle(app.name), body: n > 0 ? l.removeTeamAppBody(n) : l.removeUnusedAppBody, action: l.remove)) return;
    if (!mounted) return;
    setState(() => _busy = true);
    final why = await ref.read(botsProvider.notifier).act('apps/delete', {'id': app.id});
    if (!mounted) return;
    setState(() => _busy = false);
    sayDone(context, why, l.appRemoved);
    if (why == null) Navigator.of(context).pop();
  }

  Widget _field(AppField f, String lang, AppLocalizations l) {
    final c = _c(f.key, '');
    final secret = f.kind == 'secret';
    final help = [f.help.of(lang), if (f.kind == 'path') l.pathHint].where((x) => x.isNotEmpty).join(' ');
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 6, 16, 6),
      child: TextField(
        controller: c,
        obscureText: secret && _hidden.contains(f.key),
        autocorrect: false,
        enableSuggestions: !secret,
        minLines: f.multi ? 3 : 1,
        maxLines: f.multi ? 8 : 1,
        onTap: () {
          // A masked key is replaced as a whole: the mask is not a value to edit.
          if (secret && c.text == kSecretMask) c.clear();
        },
        decoration: InputDecoration(
          labelText: '${f.label.of(lang)}${f.required ? ' *' : ''}',
          hintText: f.placeholder.isNotEmpty ? f.placeholder : null,
          helperText: help.isEmpty ? null : help,
          helperMaxLines: 4,
          suffixIcon: secret
              ? IconButton(
                  tooltip: _hidden.contains(f.key) ? l.showSecret : l.hideSecret,
                  icon: Icon(_hidden.contains(f.key) ? Icons.visibility_outlined : Icons.visibility_off_outlined),
                  onPressed: () => setState(() => _hidden.contains(f.key) ? _hidden.remove(f.key) : _hidden.add(f.key)),
                )
              : null,
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final lang = langOf(context);
    final catalog = ref.watch(catalogProvider).value;
    ref.watch(teamAppsProvider);
    final app = _app;
    final entry = catalog?.template(app?.template ?? widget.template ?? '');
    if (catalog == null || entry == null || (widget.appId != null && app == null)) {
      return Scaffold(appBar: AppBar(), body: Center(child: catalog == null ? const CircularProgressIndicator() : Text(l.appGone)));
    }
    _prime(entry, app, l, lang);
    final s = ref.watch(botsProvider.select((v) => v.state));
    final bots = s?.bots ?? const <Bot>[];
    final custom = entry.custom || (app?.custom ?? false);
    final http = entry.id == 'mcp-http' || app?.template == 'mcp-http';
    final api = ref.watch(currentLinkProvider)?.api;
    return Scaffold(
      appBar: AppBar(
        title: Text(app == null ? l.addNamedApp(entry.name.of(lang)) : app.name),
        actions: [TextButton(onPressed: _busy ? null : () => unawaited(_save(entry, app)), child: _busy ? kSmallSpinner : Text(app == null ? l.add : l.save))],
      ),
      body: ManageList(children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
          child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            AppIcon(entry: entry, name: entry.name.of(lang), size: 44),
            const SizedBox(width: 12),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(entry.description.of(lang), style: TextStyle(fontSize: 13.5, height: 1.45, color: cs.onSurfaceVariant)),
                Wrap(spacing: 4, children: [
                  if (entry.keyUrl.isNotEmpty) TextButton(onPressed: () => unawaited(openLink(entry.keyUrl)), child: Text(l.getKey)),
                  if (entry.homepage.isNotEmpty) TextButton(onPressed: () => unawaited(openLink(entry.homepage)), child: Text(l.docs)),
                ]),
              ]),
            ),
          ]),
        ),
        if (_error.isNotEmpty) Padding(padding: const EdgeInsets.fromLTRB(20, 0, 20, 8), child: Text(_error, style: TextStyle(color: cs.error))),
        GroupHeader(l.appSettings),
        Group(dividers: false, children: [
          const SizedBox(height: 6),
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 6, 16, 6),
            child: TextField(controller: _c('_name', ''), decoration: InputDecoration(labelText: l.appName, helperText: l.appNameHint, helperMaxLines: 3)),
          ),
          if (!custom) ...[for (final f in entry.fields) _field(f, lang, l)],
          if (custom && !http) ...[
            Padding(padding: const EdgeInsets.fromLTRB(16, 6, 16, 6), child: TextField(controller: _c('command', ''), autocorrect: false, decoration: InputDecoration(labelText: l.appCommand, hintText: 'npx'))),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 6, 16, 6),
              child: TextField(controller: _c('args', ''), autocorrect: false, minLines: 2, maxLines: 8, decoration: InputDecoration(labelText: l.appArgs, helperText: l.onePerLine)),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 6, 16, 6),
              child: TextField(controller: _c('env', ''), autocorrect: false, minLines: 2, maxLines: 8, decoration: InputDecoration(labelText: l.appEnv, hintText: 'API_KEY=…', helperText: l.appEnvHint, helperMaxLines: 3)),
            ),
          ],
          if (custom && http) ...[
            Padding(padding: const EdgeInsets.fromLTRB(16, 6, 16, 6), child: TextField(controller: _c('url', ''), autocorrect: false, keyboardType: TextInputType.url, decoration: const InputDecoration(labelText: 'URL', hintText: 'https://…'))),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 6, 16, 6),
              child: TextField(controller: _c('headers', ''), autocorrect: false, minLines: 2, maxLines: 8, decoration: InputDecoration(labelText: l.appHeaders, hintText: 'Authorization: Bearer …', helperText: l.appEnvHint, helperMaxLines: 3)),
            ),
          ],
          if (!custom && entry.fields.isEmpty) Padding(padding: const EdgeInsets.all(16), child: Text(l.noSettings, style: TextStyle(color: cs.onSurfaceVariant))),
          const SizedBox(height: 6),
        ]),
        GroupHeader(entry.isChannel ? l.connectToOneBot : l.connectToBots),
        Group(indent: 64, children: [
          for (final b in bots)
            if (entry.isChannel)
              RadioGroup<String>(
                groupValue: _bots!.firstOrNull ?? '',
                onChanged: (v) => setState(() => _bots = v == null || v.isEmpty ? <String>{} : {v}),
                child: RadioListTile<String>(
                  value: b.id,
                  secondary: BotAvatarView(bot: b, api: api, size: 32),
                  title: Text(b.displayName),
                  subtitle: b.isDispatcher ? Text(l.dispatcher) : null,
                  toggleable: true,
                ),
              )
            else
              CheckboxListTile(
                value: _bots!.contains(b.id),
                onChanged: (v) => setState(() => v == true ? _bots!.add(b.id) : _bots!.remove(b.id)),
                secondary: BotAvatarView(bot: b, api: api, size: 32),
                title: Text(b.displayName),
                subtitle: b.isDispatcher ? Text(l.dispatcher) : null,
              ),
        ]),
        GroupFooter(entry.isChannel ? (entry.channel == 'github' ? l.channelHowGithub : l.channelHow(entry.name.of(lang))) : l.connectToBotsHint),
        if (app != null && app.issue.isNotEmpty) ...[
          const SizedBox(height: 8),
          Padding(padding: const EdgeInsets.symmetric(horizontal: 32), child: Text(app.issue, style: TextStyle(color: warnColor(context)))),
        ],
        if (app != null) ...[
          const SizedBox(height: 16),
          Group(children: [ValueRow(title: l.removeApp, danger: true, onTap: _busy ? null : () => unawaited(_remove(app)), trailing: const SizedBox.shrink())]),
        ],
      ]),
    );
  }
}

/// A chat app's connection for one bot: whether it is online, the people paired with it, a pairing code for one more,
/// scheduled reports, reconnecting.
class ChannelPage extends ConsumerStatefulWidget {
  const ChannelPage({super.key, required this.botId, required this.appId});

  final String botId;
  final String appId;

  @override
  ConsumerState<ChannelPage> createState() => _ChannelPageState();
}

class _ChannelPageState extends ConsumerState<ChannelPage> {
  bool _busy = false;

  Future<void> _post(String path, Map<String, Object?> extra, String ok) async {
    setState(() => _busy = true);
    final why = await ref.read(botsProvider.notifier).act(path, {'botId': widget.botId, 'appId': widget.appId, ...extra});
    if (!mounted) return;
    setState(() => _busy = false);
    sayDone(context, why, ok);
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final p = ref.watch(profileProvider(widget.botId));
    final c = p?.channels[widget.appId];
    final app = ref.watch(teamAppsProvider).where((a) => a.id == widget.appId).firstOrNull;
    if (p == null || c == null) return Scaffold(appBar: AppBar(), body: Center(child: Text(l.appGone)));
    final appName = channelName(l, c.kind);
    final online = c.state == 'connected';
    final handle = c.accountName.isNotEmpty ? c.accountName : p.name;
    final step = switch (c.kind) {
      'telegram' => l.pairStepTelegram(handle),
      'discord' => l.pairStepDiscord(handle),
      'feishu' => l.pairStepFeishu(handle),
      'slack' => l.pairStepSlack,
      _ => l.pairStep(appName, handle),
    };
    final codeLive = c.code.isNotEmpty && c.codeExpiresAt > appNow().millisecondsSinceEpoch;
    return Scaffold(
      appBar: AppBar(title: Text(app?.name ?? appName)),
      body: ManageList(children: [
        Group(children: [
          ValueRow(
            leading: Icon(Icons.circle, size: 12, color: online ? okColor(context) : (c.state == 'connecting' ? warnColor(context) : cs.error)),
            title: channelStateText(l, c),
            subtitle: c.detail.isNotEmpty ? c.detail : null,
            maxLines: 4,
            trailing: const SizedBox.shrink(),
          ),
          ValueRow(title: l.reconnect, trailing: _busy ? kSmallSpinner : null, onTap: _busy ? null : () => unawaited(_post('channels/reconnect', {}, l.reconnecting))),
        ]),
        if (c.kind != 'github') ...[
          GroupHeader(l.pairedPeople(c.paired.length)),
          Group(children: [
            if (c.paired.isEmpty) Padding(padding: const EdgeInsets.all(16), child: Text(l.nobodyPaired(appName), style: TextStyle(color: cs.onSurfaceVariant))),
            for (final (i, person) in c.paired.indexed)
              ListTile(
                title: Text(person.name.isNotEmpty ? person.name : person.id),
                subtitle: Text([if (i == 0) l.pairedFirst, if (person.at > 0) l.pairedSince(fmtAgo(context, person.at))].join(' · ')),
                trailing: IconButton(
                  tooltip: l.remove,
                  icon: const Icon(Icons.person_remove_outlined),
                  onPressed: _busy
                      ? null
                      : () async {
                          if (!await confirmAction(context, title: l.unpairTitle(person.name), action: l.remove)) return;
                          await _post('channels/unpair', {'userId': person.id}, l.unpaired(person.name));
                        },
                ),
              ),
          ]),
          GroupHeader(c.paired.isEmpty ? l.pairSomeone : l.pairAnother),
          Group(children: [
            if (!online) Padding(padding: const EdgeInsets.all(16), child: Text(l.pairWhenConnected, style: TextStyle(color: cs.onSurfaceVariant))),
            if (online && codeLive) ...[
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 14, 16, 4),
                child: Row(children: [
                  Expanded(child: SelectableText(c.code, style: const TextStyle(fontSize: 26, fontWeight: FontWeight.w700, letterSpacing: 2, fontFeatures: [FontFeature.tabularFigures()]))),
                  IconButton(
                    tooltip: l.copy,
                    icon: const Icon(Icons.copy_rounded),
                    onPressed: () {
                      unawaited(Clipboard.setData(ClipboardData(text: c.code)));
                      sayDone(context, null, l.copied);
                    },
                  ),
                ]),
              ),
              Padding(padding: const EdgeInsets.fromLTRB(16, 0, 16, 8), child: Text('$step ${l.codeExpires(fmtAgo(context, c.codeExpiresAt))}', style: TextStyle(fontSize: 13, color: cs.onSurfaceVariant))),
              if (c.link.isNotEmpty) ValueRow(title: l.openIn(appName), onTap: () => unawaited(openLink(c.link))),
              ValueRow(title: l.newCode, onTap: _busy ? null : () => unawaited(_post('channels/code', {}, l.newCodeMade))),
            ],
            if (online && !codeLive) ValueRow(title: l.pairCode, trailing: _busy ? kSmallSpinner : null, onTap: _busy ? null : () => unawaited(_post('channels/code', {}, l.newCodeMade))),
            if (c.invite.isNotEmpty) ValueRow(title: l.inviteDiscord, maxLines: 2, onTap: () => unawaited(openLink(c.invite))),
          ]),
          GroupFooter(l.channelPrivate),
        ],
        const SizedBox(height: 8),
        Group(children: [
          SwitchRow(
            title: l.channelSchedules(appName, c.paired.firstOrNull?.name ?? l.you),
            value: c.scheduleReplies,
            onChanged: _busy ? null : (v) => unawaited(_post('channels/options', {'scheduleReplies': v}, l.saved)),
          ),
        ]),
        if (c.ignored > 0) GroupFooter(l.channelIgnoredN(c.ignored)),
      ]),
    );
  }
}
