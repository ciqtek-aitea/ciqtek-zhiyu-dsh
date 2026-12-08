import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/computer.dart';
import '../l10n/app_localizations.dart';
import '../push/push_sheet.dart';
import '../state/providers.dart';
import 'add_ssh_page.dart';
import 'pair_page.dart';

void openComputers(BuildContext context) => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const ComputersPage()));

/// The two ways to add a computer, as cards, and the demo.
List<Widget> addComputerChoices(BuildContext context) {
  final l = AppLocalizations.of(context);
  return [
    Card(
      child: ListTile(
        leading: const Icon(Icons.terminal),
        title: Text(l.addViaSsh),
        subtitle: Text(l.addViaSshHint),
        onTap: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const AddSshPage())),
      ),
    ),
    Card(
      child: ListTile(
        leading: const Icon(Icons.qr_code_scanner),
        title: Text(l.addViaTailscale),
        subtitle: Text(l.addViaTailscaleHint),
        onTap: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const PairPage())),
      ),
    ),
    const TryDemoCard(),
  ];
}

/// Opens the demo computer (lib/demo), added the first time; hidden once it is in the list.
class TryDemoCard extends ConsumerWidget {
  const TryDemoCard({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final list = ref.watch(computersProvider).value?.list ?? const <Computer>[];
    if (list.any((c) => c.kind == ComputerKind.demo)) return const SizedBox.shrink();
    return Card(
      child: ListTile(
        leading: const Icon(Icons.auto_awesome_outlined),
        title: Text(l.tryDemo),
        subtitle: Text(l.tryDemoHint),
        onTap: () async {
          await ref.read(computersProvider.notifier).add(Computer(id: newComputerId(), name: l.demoComputer, kind: ComputerKind.demo));
          if (context.mounted) Navigator.of(context).popUntil((r) => r.isFirst);
        },
      ),
    );
  }
}

class ComputersPage extends ConsumerWidget {
  const ComputersPage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final computers = ref.watch(computersProvider).value;
    final list = computers?.list ?? const <Computer>[];
    final activeId = computers?.active?.id;
    return Scaffold(
      appBar: AppBar(title: Text(l.computers)),
      body: ListView(
        padding: const EdgeInsets.symmetric(vertical: 8),
        children: [
          for (final c in list)
            ListTile(
              leading: Icon(switch (c.kind) {
                ComputerKind.ssh => Icons.terminal,
                ComputerKind.tailscale => Icons.lan_outlined,
                ComputerKind.demo => Icons.auto_awesome_outlined,
              }),
              title: Text(c.name),
              subtitle: Text(switch (c.kind) {
                ComputerKind.ssh => '${c.user}@${c.host}${c.port == 22 ? '' : ':${c.port}'}',
                ComputerKind.tailscale => '${c.host} · ${l.addViaTailscale}',
                ComputerKind.demo => l.demoComputerHint,
              }),
              selected: c.id == activeId,
              onTap: () async {
                await ref.read(computersProvider.notifier).use(c.id);
                if (context.mounted) Navigator.of(context).pop();
              },
              trailing: PopupMenuButton<String>(
                onSelected: (v) async {
                  if (v == 'notifications') {
                    await showPushSheet(context, c);
                  } else if (v == 'edit') {
                    await Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => AddSshPage(existing: c)));
                  } else if (v == 'remove') {
                    final ok = await showDialog<bool>(
                      context: context,
                      builder: (ctx) => AlertDialog(
                        content: Text(l.removeComputerConfirm(c.name)),
                        actions: [
                          TextButton(onPressed: () => Navigator.pop(ctx, false), child: Text(l.cancel)),
                          TextButton(onPressed: () => Navigator.pop(ctx, true), child: Text(l.remove)),
                        ],
                      ),
                    );
                    if (ok == true) await ref.read(computersProvider.notifier).remove(c.id);
                  }
                },
                itemBuilder: (_) => [
                  if (c.kind != ComputerKind.demo) PopupMenuItem(value: 'notifications', child: Text(l.notifications)),
                  if (c.kind == ComputerKind.ssh) PopupMenuItem(value: 'edit', child: Text(l.edit)),
                  PopupMenuItem(value: 'remove', child: Text(l.remove)),
                ],
              ),
            ),
          if (list.isNotEmpty) const Divider(height: 32),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16),
            child: Text(l.addComputer, style: Theme.of(context).textTheme.titleSmall),
          ),
          Padding(padding: const EdgeInsets.all(8), child: Column(children: addComputerChoices(context))),
        ],
      ),
    );
  }
}
