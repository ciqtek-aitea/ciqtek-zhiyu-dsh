// Bots settings, as the panel's Settings: when a new topic starts, memory work, how messages between bots show, how
// many tasks run at once; and where models come from (endpoints of your own, logins of other agents on the computer).

import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/json.dart';
import '../core/manage.dart';
import '../l10n/app_localizations.dart';
import '../state/manage_state.dart';
import '../state/providers.dart';
import 'chat_widgets.dart';
import 'manage_widgets.dart';
import 'profile_page.dart' show ModelPickerPage;
import 'theme.dart';

final settingsProvider = FutureProvider.autoDispose<BotsSettings>((ref) async => BotsSettings.parse(await ref.watch(readProvider('settings').future)));

final modelSourcesProvider = FutureProvider.autoDispose<ModelSources>((ref) async => ModelSources.parse(await ref.watch(readProvider('models/sources').future)));

class SettingsPage extends ConsumerStatefulWidget {
  const SettingsPage({super.key});

  @override
  ConsumerState<SettingsPage> createState() => _SettingsPageState();
}

class _SettingsPageState extends ConsumerState<SettingsPage> {
  String _busy = '';

  Future<void> _patch(String what, Map<String, Object?> patch) async {
    final l = AppLocalizations.of(context);
    setState(() => _busy = what);
    final why = await ref.read(botsProvider.notifier).act('settings', {'patch': patch});
    if (!mounted) return;
    setState(() => _busy = '');
    ref.invalidate(readProvider('settings'));
    sayDone(context, why, l.settingsSaved);
  }

  Future<void> _number(String what, {required String title, required String help, required num value, required Map<String, Object?> Function(num v) patch, num min = 0, num max = 100000}) async {
    final l = AppLocalizations.of(context);
    final v = await editText(context, title: title, initial: _fmt(value), help: help, keyboard: const TextInputType.numberWithOptions(decimal: true));
    if (v == null || !mounted) return;
    final n = num.tryParse(v.trim());
    if (n == null || n < min || n > max) return sayDone(context, l.numberRange(_fmt(min), _fmt(max)), '');
    await _patch(what, patch(n));
  }

  static String _fmt(num n) => n == n.roundToDouble() ? '${n.round()}' : '$n';

  Future<void> _dreamTime(BotsSettings s) async {
    final parts = s.dreamTime.split(':');
    final t = await showTimePicker(context: context, initialTime: TimeOfDay(hour: int.tryParse(parts.first) ?? 3, minute: int.tryParse(parts.length > 1 ? parts[1] : '0') ?? 0));
    if (t == null || !mounted) return;
    await _patch('dreamTime', {
      'memory': {'dreamTime': '${t.hour.toString().padLeft(2, '0')}:${t.minute.toString().padLeft(2, '0')}'},
    });
  }

  Future<void> _memoryModel(BotsSettings s, Catalog c) async {
    final l = AppLocalizations.of(context);
    final picked = await push<ModelRef?>(context, ModelPickerPage(catalog: c, current: s.memoryModel, title: l.setMemoryModel, defaultLabel: l.botsOwnModel));
    if (picked == null || !mounted) return;
    await _patch('memoryModel', {
      'memory': {'model': picked.model.isEmpty ? null : picked.toJson()},
    });
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final value = ref.watch(settingsProvider);
    final catalog = ref.watch(catalogProvider).value;
    Widget spin(String what) => _busy == what ? kSmallSpinner : const SizedBox.shrink();
    return Scaffold(
      appBar: AppBar(title: Text(l.settingsTitle)),
      body: AsyncBody(
        value: value,
        onRetry: () => ref.invalidate(readProvider('settings')),
        data: (s) {
          final memoryModel = s.memoryModel == null ? l.botsOwnModel : (catalog?.modelRow(s.memoryModel)?.shown ?? s.memoryModel!.model);
          String level(String v) => switch (v) {
                'short' => l.botMessagesShort,
                'full' => l.botMessagesFull,
                _ => l.botMessagesLine,
              };
          return ManageList(children: [
            GroupHeader(l.setTopics),
            Group(children: [
              ValueRow(
                title: l.setIdle,
                value: s.idleHours == 0 ? l.off : l.hoursN(_fmt(s.idleHours)),
                trailing: _busy == 'idle' ? spin('idle') : null,
                onTap: () => unawaited(_number('idle', title: l.setIdle, help: l.setIdleHint, value: s.idleHours, max: 720, patch: (v) => {'topics': {'idleHours': v}})),
              ),
              ValueRow(
                title: l.setContext,
                value: s.maxContextK == 0 ? l.off : '${_fmt(s.maxContextK)}k',
                trailing: _busy == 'context' ? spin('context') : null,
                onTap: () => unawaited(_number('context', title: l.setContext, help: l.setContextHint, value: s.maxContextK, max: 2000, patch: (v) => {'topics': {'maxContextK': v}})),
              ),
            ]),
            GroupFooter(l.setTopicsHint),
            GroupHeader(l.setMemory),
            Group(children: [
              SwitchRow(title: l.setAuto, subtitle: l.setAutoHint, value: s.memoryAuto, onChanged: _busy.isNotEmpty ? null : (v) => unawaited(_patch('auto', {'memory': {'auto': v}}))),
              ValueRow(title: l.setMemoryModel, value: memoryModel, subtitle: l.setMemoryModelHint, maxLines: 2, trailing: _busy == 'memoryModel' ? spin('memoryModel') : null, onTap: catalog == null ? null : () => unawaited(_memoryModel(s, catalog))),
              SwitchRow(title: l.setDream, subtitle: l.setDreamHint, value: s.dream, onChanged: _busy.isNotEmpty ? null : (v) => unawaited(_patch('dream', {'memory': {'dream': v}}))),
              if (s.dream) ValueRow(title: l.dreamTimeLabel, value: s.dreamTime, trailing: _busy == 'dreamTime' ? spin('dreamTime') : null, onTap: () => unawaited(_dreamTime(s))),
            ]),
            GroupHeader(l.setDisplay),
            Group(children: [
              RadioGroup<String>(
                groupValue: s.botMessages,
                onChanged: (v) => v == null || _busy.isNotEmpty ? null : unawaited(_patch('display', {'display': {'botMessages': v}})),
                child: Column(children: [
                  for (final v in ['line', 'short', 'full']) RadioListTile<String>(value: v, title: Text(level(v))),
                ]),
              ),
            ]),
            GroupFooter(l.setDisplayHint),
            GroupHeader(l.setTasks),
            Group(children: [
              ValueRow(
                title: l.setMaxWorking,
                value: '${s.maxWorking}',
                subtitle: l.setMaxWorkingHint,
                maxLines: 2,
                trailing: _busy == 'maxWorking' ? spin('maxWorking') : null,
                onTap: () => unawaited(_number('maxWorking', title: l.setMaxWorking, help: l.setMaxWorkingHint, value: s.maxWorking, min: 1, max: 32, patch: (v) => {'tickets': {'maxWorking': v.round()}})),
              ),
              ValueRow(
                title: l.setStall,
                value: '${s.stallMinutes}',
                subtitle: l.setStallHint,
                maxLines: 2,
                trailing: _busy == 'stall' ? spin('stall') : null,
                onTap: () => unawaited(_number('stall', title: l.setStall, help: l.setStallHint, value: s.stallMinutes, min: 1, max: 1440, patch: (v) => {'tickets': {'stallMinutes': v.round()}})),
              ),
              ValueRow(
                title: l.setArchive,
                value: '${s.archiveHours}',
                subtitle: l.setArchiveHint,
                maxLines: 2,
                trailing: _busy == 'archive' ? spin('archive') : null,
                onTap: () => unawaited(_number('archive', title: l.setArchive, help: l.setArchiveHint, value: s.archiveHours, max: 720, patch: (v) => {'tickets': {'archiveHours': v.round()}})),
              ),
            ]),
            GroupHeader(l.modelSources),
            Group(children: [
              ValueRow(leading: const IconSquare(icon: Icons.hub_rounded, color: Color(0xFF3B82F6)), title: l.modelSources, onTap: () => unawaited(push<void>(context, const ModelSourcesPage()))),
            ]),
          ]);
        },
      ),
    );
  }
}

/// Endpoints of your own and logins of other agents on the computer: both become Harness model providers.
class ModelSourcesPage extends ConsumerStatefulWidget {
  const ModelSourcesPage({super.key});

  @override
  ConsumerState<ModelSourcesPage> createState() => _ModelSourcesPageState();
}

class _ModelSourcesPageState extends ConsumerState<ModelSourcesPage> {
  String _busy = '';

  Future<void> _refresh() async {
    ref.invalidate(readProvider('models/sources'));
    ref.invalidate(catalogProvider);
    try {
      await ref.read(modelSourcesProvider.future);
    } catch (_) {}
  }

  Future<void> _login(String id, bool on, String product) async {
    final l = AppLocalizations.of(context);
    setState(() => _busy = id);
    final why = await ref.read(botsProvider.notifier).act(on ? 'models/login/connect' : 'models/login/disconnect', {'id': id});
    if (!mounted) return;
    setState(() => _busy = '');
    sayDone(context, why, on ? l.loginReady(product) : l.saved);
    unawaited(_refresh());
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final value = ref.watch(modelSourcesProvider);
    return Scaffold(
      appBar: AppBar(title: Text(l.sourcesTitle)),
      body: AsyncBody(
        value: value,
        onRetry: () => unawaited(_refresh()),
        data: (m) => ManageList(onRefresh: _refresh, children: [
          GroupFooter(l.sourcesIntro),
          if (!m.writable) Padding(padding: const EdgeInsets.fromLTRB(32, 8, 32, 0), child: Text(l.notWritable, style: TextStyle(color: warnColor(context)))),
          GroupHeader(l.endpoints, trailing: m.writable ? TextButton(onPressed: () => unawaited(push<void>(context, EndpointForm(apis: m.apis, onSaved: _refresh), dialog: true)), child: Text(l.addEndpoint)) : null),
          Group(children: [
            if (m.custom.isEmpty) Padding(padding: const EdgeInsets.all(16), child: Text(l.noEndpoints, style: TextStyle(color: cs.onSurfaceVariant))),
            for (final e in m.custom)
              ValueRow(
                title: e.name,
                subtitle: [e.baseUrl, l.nModels(e.models.length), e.keyConfigured ? l.keySet : l.keyMissing].join(' · '),
                maxLines: 2,
                onTap: m.writable ? () => unawaited(push<void>(context, EndpointForm(apis: m.apis, endpoint: e, onSaved: _refresh), dialog: true)) : null,
              ),
          ]),
          GroupHeader(l.logins),
          Group(children: [
            for (final x in m.logins)
              ListTile(
                title: Text('${x.name} · ${x.product}'),
                subtitle: Text(
                  !x.found
                      ? l.loginNotFound
                      : !x.supported
                          ? switch (x.reason) {
                              'terms' => l.loginReasonTerms,
                              'signin' => l.loginReasonSignin,
                              _ => l.loginReasonHarness,
                            }
                          : x.connected
                              ? l.loginConnected(x.name)
                              : (x.account.isNotEmpty ? x.account : l.loginsHint),
                ),
                trailing: !(x.found && x.supported)
                    ? null
                    : _busy == x.id
                        ? kSmallSpinner
                        : x.connected
                            ? TextButton(onPressed: _busy.isNotEmpty ? null : () => unawaited(_login(x.id, false, x.product)), child: Text(l.disconnect))
                            : FilledButton(onPressed: _busy.isNotEmpty || !m.writable ? null : () => unawaited(_login(x.id, true, x.product)), child: Text(l.useLogin)),
              ),
          ]),
          GroupFooter(l.loginsHint),
        ]),
      ),
    );
  }
}

/// An endpoint of your own being added or changed: its name, API, base URL, key (kept when left empty) and models,
/// which can be fetched from it.
class EndpointForm extends ConsumerStatefulWidget {
  const EndpointForm({super.key, required this.apis, this.endpoint, required this.onSaved});

  final List<String> apis;
  final ({String route, String name, String api, String baseUrl, List<String> models, bool keyConfigured})? endpoint;
  final Future<void> Function() onSaved;

  @override
  ConsumerState<EndpointForm> createState() => _EndpointFormState();
}

class _EndpointFormState extends ConsumerState<EndpointForm> {
  late final _name = TextEditingController(text: widget.endpoint?.name ?? '');
  late final _base = TextEditingController(text: widget.endpoint?.baseUrl ?? '');
  late final _key = TextEditingController();
  late final _models = TextEditingController(text: widget.endpoint?.models.join('\n') ?? '');
  late String _api = widget.endpoint?.api ?? (widget.apis.isNotEmpty ? widget.apis.first : 'openai-completions');
  String _busy = '';
  String _note = '';
  bool _noteBad = false;

  @override
  void dispose() {
    for (final c in [_name, _base, _key, _models]) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> _fetch() async {
    final l = AppLocalizations.of(context);
    setState(() {
      _busy = 'fetch';
      _note = l.fetching;
      _noteBad = false;
    });
    final (r, why) = await ref.read(botsProvider.notifier).post('models/custom/test', {
      'api': _api,
      'baseURL': _base.text.trim(),
      if (_key.text.trim().isNotEmpty) 'key': _key.text.trim(),
      if (widget.endpoint != null) 'route': widget.endpoint!.route,
    }, timeout: const Duration(seconds: 45));
    if (!mounted) return;
    final ids = [for (final m in jList(r['models'])) if (jStr(jMap(m)['id']).isNotEmpty) jStr(jMap(m)['id'])];
    setState(() {
      _busy = '';
      _noteBad = why != null;
      _note = why != null ? (why.isNotEmpty ? why : l.actionFailed) : l.fetchedN(ids.length);
      if (why == null && ids.isNotEmpty) {
        final have = _models.text.split('\n').map((x) => x.trim()).where((x) => x.isNotEmpty).toSet();
        _models.text = [...have, ...ids.where((x) => !have.contains(x))].join('\n');
      }
    });
  }

  Future<void> _save() async {
    final l = AppLocalizations.of(context);
    final models = [for (final x in _models.text.split('\n')) if (x.trim().isNotEmpty) x.trim()];
    if (_name.text.trim().isEmpty || _base.text.trim().isEmpty) return setState(() => _note = l.fieldsRequired);
    setState(() => _busy = 'save');
    final why = await ref.read(botsProvider.notifier).act('models/custom/save', {
      if (widget.endpoint != null) 'route': widget.endpoint!.route,
      'name': _name.text.trim(),
      'api': _api,
      'baseURL': _base.text.trim(),
      if (_key.text.trim().isNotEmpty) 'key': _key.text.trim(),
      'models': models,
    });
    if (!mounted) return;
    setState(() => _busy = '');
    if (why != null) {
      return setState(() {
        _note = why.isNotEmpty ? why : l.actionFailed;
        _noteBad = true;
      });
    }
    sayDone(context, null, l.epSaved);
    unawaited(widget.onSaved());
    Navigator.of(context).pop();
  }

  Future<void> _remove() async {
    final l = AppLocalizations.of(context);
    final e = widget.endpoint;
    if (e == null) return;
    if (!await confirmAction(context, title: l.removeEndpointTitle(e.name), body: l.epRemoveConfirm, action: l.remove)) return;
    if (!mounted) return;
    setState(() => _busy = 'remove');
    final why = await ref.read(botsProvider.notifier).act('models/custom/delete', {'route': e.route});
    if (!mounted) return;
    setState(() => _busy = '');
    sayDone(context, why, l.epRemoved);
    if (why == null) {
      unawaited(widget.onSaved());
      Navigator.of(context).pop();
    }
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final e = widget.endpoint;
    final apis = {...widget.apis, _api}.toList();
    return Scaffold(
      appBar: AppBar(
        title: Text(e == null ? l.addEndpoint : l.editEndpoint),
        actions: [TextButton(onPressed: _busy.isNotEmpty ? null : () => unawaited(_save()), child: _busy == 'save' ? kSmallSpinner : Text(l.save))],
      ),
      body: ListView(padding: const EdgeInsets.fromLTRB(16, 12, 16, 32), children: [
        TextField(controller: _name, decoration: InputDecoration(labelText: l.epName)),
        const SizedBox(height: 12),
        DropdownButtonFormField<String>(
          initialValue: _api,
          decoration: InputDecoration(labelText: l.epApi),
          items: [for (final a in apis) DropdownMenuItem(value: a, child: Text(a))],
          onChanged: (v) => setState(() => _api = v ?? _api),
        ),
        const SizedBox(height: 12),
        TextField(controller: _base, autocorrect: false, keyboardType: TextInputType.url, decoration: InputDecoration(labelText: l.epBase, hintText: 'https://api.example.com/v1')),
        const SizedBox(height: 12),
        TextField(
          controller: _key,
          autocorrect: false,
          enableSuggestions: false,
          obscureText: true,
          decoration: InputDecoration(labelText: l.epKey, hintText: e?.keyConfigured == true ? l.epKeyKeep : null, helperText: l.epKeyHint, helperMaxLines: 3),
        ),
        const SizedBox(height: 12),
        TextField(
          controller: _models,
          autocorrect: false,
          minLines: 4,
          maxLines: 14,
          decoration: InputDecoration(labelText: l.epModels, alignLabelWithHint: true, helperText: l.epModelsHint, helperMaxLines: 3),
        ),
        const SizedBox(height: 8),
        Align(
          alignment: Alignment.centerLeft,
          child: OutlinedButton.icon(
            onPressed: _busy.isNotEmpty || _base.text.trim().isEmpty ? null : () => unawaited(_fetch()),
            icon: _busy == 'fetch' ? kSmallSpinner : const Icon(Icons.download_rounded),
            label: Text(l.fetchModels),
          ),
        ),
        if (_note.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 8), child: Text(_note, style: TextStyle(color: _noteBad ? cs.error : cs.onSurfaceVariant))),
        if (e != null) ...[
          const SizedBox(height: 24),
          OutlinedButton.icon(
            style: OutlinedButton.styleFrom(foregroundColor: cs.error),
            onPressed: _busy.isNotEmpty ? null : () => unawaited(_remove()),
            icon: const Icon(Icons.delete_outline),
            label: Text(l.removeEndpoint),
          ),
        ],
      ]),
    );
  }
}
