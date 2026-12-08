import 'dart:io';
import 'dart:math';

import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/clock.dart';
import '../core/computer.dart';
import '../core/discovery.dart';
import '../core/ssh_keys.dart';
import '../l10n/app_localizations.dart';
import '../state/providers.dart';
import '../transport/link.dart';
import '../transport/ssh_link.dart';
import 'connect_error.dart';

String newComputerId() {
  final r = Random.secure();
  return '${appNow().millisecondsSinceEpoch.toRadixString(36)}-${List.generate(6, (_) => r.nextInt(36).toRadixString(36)).join()}';
}

/// This phone's name for the panel and key comments: the host name when the system gives one.
String phoneName() {
  try {
    final h = Platform.localHostname.trim();
    if (h.isNotEmpty && h != 'localhost') return h.replaceAll(RegExp(r'\.local$'), '');
  } catch (_) {
    // Fall back below.
  }
  return Platform.isIOS ? 'iPhone' : 'Android';
}

/// Add (or edit) a computer reached over SSH.
class AddSshPage extends ConsumerStatefulWidget {
  const AddSshPage({super.key, this.existing});

  final Computer? existing;

  @override
  ConsumerState<AddSshPage> createState() => _AddSshPageState();
}

class _AddSshPageState extends ConsumerState<AddSshPage> {
  final _form = GlobalKey<FormState>();
  late final _name = TextEditingController(text: widget.existing?.name ?? '');
  late final _host = TextEditingController(text: widget.existing?.host ?? '');
  late final _port = TextEditingController(text: '${widget.existing?.port ?? 22}');
  late final _user = TextEditingController(text: widget.existing?.user ?? '');
  final _privateKey = TextEditingController();
  final _passphrase = TextEditingController();
  final _password = TextEditingController();
  late final _dataFolder = TextEditingController(text: widget.existing?.dataFolder ?? kDefaultDataFolder);
  late final _phonePort = TextEditingController(text: '${widget.existing?.phonePort ?? kDefaultPhonePort}');
  late SshAuth _auth = widget.existing?.auth ?? SshAuth.generated;
  String? _generatedPem;
  final String _phone = phoneName();
  bool _busy = false;
  Object? _error;

  @override
  void initState() {
    super.initState();
    _loadSecrets();
    for (final c in [_dataFolder, _phonePort]) {
      c.addListener(() => setState(() {}));
    }
  }

  Future<void> _loadSecrets() async {
    final e = widget.existing;
    if (e != null) {
      final s = await secretsOf(e, ref.read(computerStoreProvider));
      if (!mounted) return;
      setState(() {
        if (e.auth == SshAuth.generated) _generatedPem = s['privateKey'];
        if (e.auth == SshAuth.imported) _privateKey.text = s['privateKey'] ?? '';
        _passphrase.text = s['passphrase'] ?? '';
        _password.text = s['password'] ?? '';
      });
    }
    if (_generatedPem == null) {
      final pem = generateEd25519Pem('DSH Bots ($_phone)');
      if (mounted) setState(() => _generatedPem = pem);
    }
  }

  @override
  void dispose() {
    for (final c in [_name, _host, _port, _user, _privateKey, _passphrase, _password, _dataFolder, _phonePort]) {
      c.dispose();
    }
    super.dispose();
  }

  int? _portOf(TextEditingController c) {
    final n = int.tryParse(c.text.trim());
    return n != null && n >= 1 && n <= 65535 ? n : null;
  }

  String? _restrictedLine() {
    final pem = _generatedPem;
    if (pem == null) return null;
    final folder = _dataFolder.text.trim().isEmpty ? kDefaultDataFolder : _dataFolder.text.trim();
    if (!isSafeDataFolder(folder)) return null;
    final pair = readKeyPairs(pem).first;
    return restrictedAuthorizedKeysLine(
      publicKey: publicKeyLine(pair, 'DSH Bots ($_phone)'),
      phonePort: _portOf(_phonePort) ?? kDefaultPhonePort,
      dataFolder: folder,
    );
  }

  Computer _computer() {
    final e = widget.existing;
    final host = _host.text.trim();
    final port = _portOf(_port) ?? 22;
    return Computer(
      id: e?.id ?? newComputerId(),
      name: _name.text.trim().isEmpty ? host : _name.text.trim(),
      kind: ComputerKind.ssh,
      host: host,
      port: port,
      user: _user.text.trim(),
      auth: _auth,
      dataFolder: _dataFolder.text.trim().isEmpty ? kDefaultDataFolder : _dataFolder.text.trim(),
      phonePort: _portOf(_phonePort) ?? kDefaultPhonePort,
      // A new address is a new host key.
      fingerprint: e != null && e.host == host && e.port == port ? e.fingerprint : '',
    );
  }

  Map<String, String?> _secrets() => {
        'privateKey': switch (_auth) {
          SshAuth.generated => _generatedPem,
          SshAuth.imported => _privateKey.text.trim(),
          SshAuth.password => null,
        },
        'passphrase': _auth == SshAuth.imported ? _passphrase.text : null,
        'password': _auth == SshAuth.password ? _password.text : null,
        'token': null,
      };

  Future<void> _submit({bool anyway = false}) async {
    if (!_form.currentState!.validate()) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    var c = _computer();
    final secrets = _secrets();
    if (!anyway) {
      try {
        final link = await ref.read(linkOpenerProvider)(c, secrets);
        if (link is SshLink && c.fingerprint.isEmpty) c = c.copyWith(fingerprint: link.fingerprint);
        await link.close();
      } catch (e) {
        if (mounted) {
          setState(() {
            _busy = false;
            _error = e is ConnectError ? e : ConnectError(ConnectStep.other, {'detail': '$e'}, e);
          });
        }
        return;
      }
    }
    await ref.read(computersProvider.notifier).add(c, secrets: secrets);
    if (mounted) Navigator.of(context).popUntil((r) => r.isFirst);
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final theme = Theme.of(context);
    String? required(String? v) => v == null || v.trim().isEmpty ? l.fieldRequired : null;
    String? port(String? v) {
      final n = int.tryParse(v?.trim() ?? '');
      return n != null && n >= 1 && n <= 65535 ? null : l.fieldBadPort;
    }

    final line = _restrictedLine();
    return Scaffold(
      appBar: AppBar(title: Text(widget.existing == null ? l.newComputer : l.editComputer)),
      body: Form(
        key: _form,
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: [
            TextFormField(controller: _name, decoration: InputDecoration(labelText: l.computerName, hintText: l.computerNameHint)),
            const SizedBox(height: 12),
            TextFormField(
              controller: _host,
              decoration: InputDecoration(labelText: l.sshHost, hintText: l.sshHostHint),
              keyboardType: TextInputType.url,
              autocorrect: false,
              validator: required,
            ),
            const SizedBox(height: 12),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Expanded(
                  flex: 2,
                  child: TextFormField(controller: _user, decoration: InputDecoration(labelText: l.sshUser), autocorrect: false, validator: required),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: TextFormField(controller: _port, decoration: InputDecoration(labelText: l.sshPort), keyboardType: TextInputType.number, validator: port),
                ),
              ],
            ),
            const SizedBox(height: 20),
            Text(l.authMethod, style: theme.textTheme.titleSmall),
            const SizedBox(height: 8),
            SegmentedButton<SshAuth>(
              segments: [
                ButtonSegment(value: SshAuth.generated, label: Text(l.authGenerated, textAlign: TextAlign.center)),
                ButtonSegment(value: SshAuth.imported, label: Text(l.authImported, textAlign: TextAlign.center)),
                ButtonSegment(value: SshAuth.password, label: Text(l.authPassword, textAlign: TextAlign.center)),
              ],
              selected: {_auth},
              showSelectedIcon: false,
              onSelectionChanged: (s) => setState(() => _auth = s.first),
            ),
            const SizedBox(height: 8),
            Text(l.authRestrictedNote, style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant)),
            const SizedBox(height: 12),
            if (_auth == SshAuth.generated) _KeyLine(line: line),
            if (_auth == SshAuth.imported) ...[
              TextFormField(
                controller: _privateKey,
                decoration: InputDecoration(labelText: l.privateKey, hintText: '-----BEGIN OPENSSH PRIVATE KEY-----', alignLabelWithHint: true),
                minLines: 3,
                maxLines: 8,
                autocorrect: false,
                enableSuggestions: false,
                style: const TextStyle(fontFamily: 'monospace', fontSize: 12),
                validator: (v) {
                  if (v == null || v.trim().isEmpty) return l.fieldRequired;
                  try {
                    readKeyPairs(v, _passphrase.text);
                    return null;
                  } catch (_) {
                    return l.fieldBadKey;
                  }
                },
              ),
              const SizedBox(height: 12),
              TextFormField(controller: _passphrase, decoration: InputDecoration(labelText: l.passphrase), obscureText: true, autocorrect: false),
            ],
            if (_auth == SshAuth.password)
              TextFormField(controller: _password, decoration: InputDecoration(labelText: l.password), obscureText: true, autocorrect: false, validator: required),
            const SizedBox(height: 8),
            ExpansionTile(
              title: Text(l.advanced),
              tilePadding: EdgeInsets.zero,
              childrenPadding: const EdgeInsets.only(bottom: 8),
              children: [
                TextFormField(
                  controller: _dataFolder,
                  decoration: InputDecoration(labelText: l.dataFolder, helperText: l.dataFolderHelp, helperMaxLines: 3),
                  autocorrect: false,
                  validator: (v) => v == null || v.trim().isEmpty || isSafeDataFolder(v) ? null : l.fieldBadFolder,
                ),
                const SizedBox(height: 12),
                TextFormField(
                  controller: _phonePort,
                  decoration: InputDecoration(labelText: l.phonePort, helperText: l.phonePortHelp, helperMaxLines: 3),
                  keyboardType: TextInputType.number,
                  validator: port,
                ),
              ],
            ),
            if (_error != null) ...[
              const SizedBox(height: 8),
              Text(connectErrorText(l, _error!), style: TextStyle(color: theme.colorScheme.error)),
            ],
            const SizedBox(height: 16),
            FilledButton(
              onPressed: _busy || (_auth == SshAuth.generated && _generatedPem == null) ? null : () => _submit(),
              child: _busy
                  ? Row(mainAxisSize: MainAxisSize.min, children: [const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2)), const SizedBox(width: 10), Text(l.connecting)])
                  : Text(l.connectAndSave),
            ),
            if (_error != null && !_busy) TextButton(onPressed: () => _submit(anyway: true), child: Text(l.saveAnyway)),
          ],
        ),
      ),
    );
  }
}

/// The restricted authorized_keys line of the key made here, as a Terminal command and as the bare line.
class _KeyLine extends StatelessWidget {
  const _KeyLine({required this.line});

  final String? line;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final line = this.line;
    if (line == null) return const Padding(padding: EdgeInsets.all(16), child: Center(child: CircularProgressIndicator()));
    Widget block(String text) => Container(
          width: double.infinity,
          padding: const EdgeInsets.all(10),
          decoration: BoxDecoration(color: theme.colorScheme.surfaceContainerHighest, borderRadius: BorderRadius.circular(8)),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Expanded(child: SelectableText(text, style: const TextStyle(fontFamily: 'monospace', fontSize: 11.5))),
              IconButton(
                tooltip: l.copy,
                icon: const Icon(Icons.copy, size: 18),
                onPressed: () async {
                  await Clipboard.setData(ClipboardData(text: text));
                  if (context.mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(l.copied), duration: const Duration(seconds: 1)));
                },
              ),
            ],
          ),
        );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(l.generatedKeyTitle, style: theme.textTheme.titleSmall),
        const SizedBox(height: 6),
        Text(l.generatedKeyCommand, style: theme.textTheme.bodySmall),
        const SizedBox(height: 6),
        block(appendToAuthorizedKeysCommand(line)),
        const SizedBox(height: 10),
        Text(l.generatedKeyLine, style: theme.textTheme.bodySmall),
        const SizedBox(height: 6),
        block(line),
      ],
    );
  }
}
