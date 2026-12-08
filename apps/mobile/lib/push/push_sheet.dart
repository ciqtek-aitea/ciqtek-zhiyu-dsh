import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/computer.dart';
import '../l10n/app_localizations.dart';
import '../state/manage_state.dart';
import '../state/providers.dart';
import '../ui/apps_page.dart';
import 'push.dart';
import 'push_state.dart';

/// A computer's notifications: on or off, which kinds, how it went, and a test.
Future<void> showPushSheet(BuildContext context, Computer c) =>
    showModalBottomSheet<void>(context: context, showDragHandle: true, isScrollControlled: true, builder: (_) => PushSheet(computer: c));

class PushSheet extends ConsumerStatefulWidget {
  const PushSheet({super.key, required this.computer});
  final Computer computer;

  @override
  ConsumerState<PushSheet> createState() => _PushSheetState();
}

class _PushSheetState extends ConsumerState<PushSheet> {
  bool _busy = false;
  String _test = '';

  String get _id => widget.computer.id;

  @override
  void initState() {
    super.initState();
    ref.read(pushProvider.notifier).load(_id);
  }

  Future<void> _run(Future<void> Function() f) async {
    setState(() => _busy = true);
    try {
      await f();
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  String _outcome(AppLocalizations l, PushState s) => switch (s.on ? s.outcome : 'off') {
    'on' => l.pushOn,
    'off' => l.pushOff,
    'later' => l.pushLater,
    'permission' => l.pushPermission,
    'token' => l.pushToken,
    'nogms' => l.pushNoGms,
    'relay' => l.pushRelay,
    'computer' => l.pushComputer,
    'unsupported' => l.pushUnsupported,
    'error' => l.pushError,
    _ => '',
  };

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final s = ref.watch(pushProvider)[_id] ?? const PushState();
    final push = ref.read(pushProvider.notifier);
    final connected = ref.watch(computersProvider).value?.active?.id == _id && ref.watch(connectionProvider).value != null;
    final kindNames = {'asks': l.pushKindAsks, 'tasks': l.pushKindTasks, 'messages': l.pushKindMessages};
    final outcome = _outcome(l, s);
    return SafeArea(
      child: SingleChildScrollView(
        padding: const EdgeInsets.only(bottom: 16),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(24, 0, 24, 8),
              child: Text('${l.notifications} · ${widget.computer.name}', style: theme.textTheme.titleMedium),
            ),
            SwitchListTile(
              key: const Key('push-on'),
              title: Text(l.pushReceive),
              subtitle: outcome.isEmpty ? null : Text(outcome),
              value: s.on,
              onChanged: _busy ? null : (v) => _run(() => push.setOn(_id, v)),
            ),
            // Feishu reaches the phones FCM cannot: once Bots is connected to it, questions and reports go there.
            if (s.on && s.outcome == 'nogms' && connected)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                child: Align(
                  alignment: Alignment.centerLeft,
                  child: TextButton(
                    onPressed: () {
                      final app = ref.read(teamAppsProvider).where((a) => a.template == 'feishu-chat').firstOrNull;
                      unawaited(Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => app == null ? const AppEditPage(template: 'feishu-chat') : AppEditPage(appId: app.id))));
                    },
                    child: Text(l.pushUseFeishu),
                  ),
                ),
              ),
            if (s.on && s.outcome == 'permission')
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                child: Align(alignment: Alignment.centerLeft, child: TextButton(onPressed: push.openSettings, child: Text(l.pushOpenSettings))),
              ),
            if (s.on) ...[
              for (final k in kPushKinds)
                CheckboxListTile(
                  key: Key('push-kind-$k'),
                  title: Text(kindNames[k] ?? k),
                  value: s.kinds.contains(k),
                  onChanged: _busy
                      ? null
                      : (v) {
                          final next = [for (final x in kPushKinds) if (x == k ? v == true : s.kinds.contains(x)) x];
                          _run(() => push.setKinds(_id, next));
                        },
                ),
              Padding(
                padding: const EdgeInsets.fromLTRB(24, 4, 24, 8),
                child: Text(l.pushKindsHint, style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant)),
              ),
              if (s.outcome == 'on' && connected)
                ListTile(
                  leading: const Icon(Icons.notifications_active_outlined),
                  title: Text(l.pushTest),
                  subtitle: _test.isEmpty ? null : Text(_test),
                  enabled: !_busy,
                  onTap: () => _run(() async {
                    final ok = await push.test(_id);
                    if (mounted) setState(() => _test = ok ? l.pushTestSent : l.pushTestFailed);
                  }),
                ),
            ],
          ],
        ),
      ),
    );
  }
}
