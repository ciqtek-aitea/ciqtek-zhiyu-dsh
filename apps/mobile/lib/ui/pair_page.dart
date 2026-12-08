import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_scanner/mobile_scanner.dart';

import '../core/api.dart';
import '../core/computer.dart';
import '../core/pair_link.dart';
import '../l10n/app_localizations.dart';
import '../state/providers.dart';
import '../transport/link.dart';
import '../transport/tailscale_link.dart';
import 'add_ssh_page.dart';
import 'connect_error.dart';

/// What a refused claim means, as words.
String claimFailureText(AppLocalizations l, String reason) => switch (reason) {
      'expired' => l.pairExpired,
      'too many tries' => l.pairTooMany,
      'invalid' => l.pairInvalid,
      _ => l.errOther(reason),
    };

/// Pair this phone with a computer's Tailscale listener: scan the panel's code (or paste its link), then claim.
class PairPage extends ConsumerStatefulWidget {
  const PairPage({super.key, this.scan = true});

  /// Off in tests, where there is no camera.
  final bool scan;

  @override
  ConsumerState<PairPage> createState() => _PairPageState();
}

class _PairPageState extends ConsumerState<PairPage> {
  final _paste = TextEditingController();
  late final _phone = TextEditingController(text: phoneName());
  MobileScannerController? _scanner;
  PairLink? _link;
  bool _busy = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    if (widget.scan) _scanner = MobileScannerController(formats: const [BarcodeFormat.qrCode]);
  }

  @override
  void dispose() {
    _scanner?.dispose();
    _paste.dispose();
    _phone.dispose();
    super.dispose();
  }

  void _take(String text) {
    final link = PairLink.parse(text);
    setState(() {
      _link = link;
      _error = link == null && text.trim().isNotEmpty ? AppLocalizations.of(context).badLink : null;
    });
    if (link != null) _scanner?.stop();
  }

  Future<void> _pair() async {
    final link = _link;
    if (link == null) return;
    final l = AppLocalizations.of(context);
    setState(() {
      _busy = true;
      _error = null;
    });
    String? error;
    try {
      final r = await claimPairing(TailscaleLink.baseUrl(link.host, link.port, explicitBaseUrl: link.baseUrl), code: link.code, name: _phone.text.trim().isEmpty ? phoneName() : _phone.text.trim());
      if (r.ok) {
        final c = Computer(id: newComputerId(), name: link.name, kind: ComputerKind.tailscale, host: link.host, port: link.port, deviceId: r.deviceId, baseUrl: link.baseUrl);
        await ref.read(computersProvider.notifier).add(c, secrets: {'token': r.token});
        if (mounted) Navigator.of(context).popUntil((route) => route.isFirst);
        return;
      }
      error = claimFailureText(l, r.reason);
    } on ApiException catch (e) {
      error = connectErrorText(
        l,
        e.failure == ApiFailure.unreachable
            ? ConnectError(ConnectStep.tailscaleUnreachable, {'host': link.host, 'port': '${link.port}'})
            : linkFailure(e, paired: true),
      );
    }
    if (mounted) {
      setState(() {
        _busy = false;
        _error = error;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final link = _link;
    return Scaffold(
      appBar: AppBar(title: Text(l.pairTitle)),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          if (_scanner != null && link == null) ...[
            Text(l.scanCode, style: theme.textTheme.bodyMedium),
            const SizedBox(height: 8),
            ClipRRect(
              borderRadius: BorderRadius.circular(12),
              child: AspectRatio(
                aspectRatio: 1,
                child: MobileScanner(
                  controller: _scanner,
                  onDetect: (capture) {
                    for (final b in capture.barcodes) {
                      final v = b.rawValue;
                      if (v != null && PairLink.parse(v) != null) {
                        _paste.text = v;
                        _take(v);
                        return;
                      }
                    }
                  },
                  errorBuilder: (context, _) => ColoredBox(
                    color: theme.colorScheme.surfaceContainerHighest,
                    child: Center(child: Padding(padding: const EdgeInsets.all(24), child: Text(l.cameraUnavailable, textAlign: TextAlign.center))),
                  ),
                ),
              ),
            ),
            const SizedBox(height: 16),
          ],
          TextField(
            controller: _paste,
            decoration: InputDecoration(labelText: l.pasteLink, hintText: 'dshbots://pair?…'),
            autocorrect: false,
            onChanged: _take,
          ),
          if (link != null) ...[
            const SizedBox(height: 16),
            Text(l.pairWith(link.name, link.targetLabel), style: theme.textTheme.titleSmall),
            const SizedBox(height: 12),
            TextField(controller: _phone, decoration: InputDecoration(labelText: l.phoneName, helperText: l.phoneNameHelp)),
            const SizedBox(height: 16),
            FilledButton(onPressed: _busy ? null : _pair, child: Text(_busy ? l.connecting : l.pair)),
          ],
          if (_error != null) ...[
            const SizedBox(height: 12),
            Text(_error!, style: TextStyle(color: theme.colorScheme.error)),
          ],
        ],
      ),
    );
  }
}
